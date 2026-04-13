/**
 * Hybrid search implementation for memory-pgvector.
 *
 * Combines pgvector vector similarity search with PostgreSQL
 * full-text search (tsvector/tsquery) for comprehensive results.
 * Supports MMR re-ranking and temporal decay.
 */

import type { PgManager } from "./pg-manager.js";
import type { SearchConfig } from "./config.js";
import { escapeIdent } from "./utils.js";

// ============================================================================
// Types
// ============================================================================

export type VectorSearchResult = {
  id: number;
  path: string;
  startLine: number;
  endLine: number;
  source: string;
  snippet: string;
  vectorScore: number;
};

export type TextSearchResult = {
  id: number;
  path: string;
  startLine: number;
  endLine: number;
  source: string;
  snippet: string;
  textScore: number;
};

export type MergedResult = {
  path: string;
  startLine: number;
  endLine: number;
  score: number;
  snippet: string;
  source: string;
};

// ============================================================================
// Vector search
// ============================================================================

export async function vectorSearch(
  pg: PgManager,
  schema: string,
  embedding: number[],
  limit: number,
): Promise<VectorSearchResult[]> {
  const embeddingStr = `[${embedding.join(",")}]`;

  const result = await pg.query(
    `
    SELECT
      id, path, source, start_line, end_line,
      text,
      1 - (embedding <=> $1::vector) as similarity
    FROM ${escapeIdent(schema)}.memory_chunks
    ORDER BY embedding <=> $1::vector
    LIMIT $2
    `,
    [embeddingStr, limit],
  );

  return result.rows.map((row: Record<string, unknown>) => ({
    id: row.id as number,
    path: row.path as string,
    startLine: row.start_line as number,
    endLine: row.end_line as number,
    source: row.source as string,
    snippet: truncateSnippet(row.text as string, 300),
    vectorScore: Number(row.similarity),
  }));
}

// ============================================================================
// Full-text search
// ============================================================================

export function buildTsQuery(raw: string): string | null {
  const tokens =
    raw
      .match(/[\p{L}\p{N}_]+/gu)
      ?.map((t) => t.trim())
      .filter(Boolean) ?? [];
  if (tokens.length === 0) {
    return null;
  }
  // Use plainto_tsquery for safe user input handling
  // Or websearch_to_tsquery for natural language queries
  return tokens.join(" & ");
}

export async function textSearch(
  pg: PgManager,
  schema: string,
  query: string,
  limit: number,
): Promise<TextSearchResult[]> {
  const tsQuery = buildTsQuery(query);
  if (!tsQuery) {
    return [];
  }

  const result = await pg.query(
    `
    SELECT
      id, path, source, start_line, end_line,
      text,
      ts_rank(tsv, query) as rank
    FROM ${escapeIdent(schema)}.memory_chunks, plainto_tsquery('english', $1) query
    WHERE tsv @@ query
    ORDER BY rank DESC
    LIMIT $2
    `,
    [query, limit],
  );

  return result.rows.map((row: Record<string, unknown>) => ({
    id: row.id as number,
    path: row.path as string,
    startLine: row.start_line as number,
    endLine: row.end_line as number,
    source: row.source as string,
    snippet: truncateSnippet(row.text as string, 300),
    textScore: normalizeTsRank(Number(row.rank)),
  }));
}

/**
 * Normalize ts_rank to a 0-1 range.
 * ts_rank returns positive values where higher = better match.
 * We use sigmoid-like normalization to map to (0, 1).
 */
function normalizeTsRank(rank: number): number {
  if (!Number.isFinite(rank) || rank <= 0) {
    return 0;
  }
  // Sigmoid-based normalization: higher rank → higher score
  // At rank=0: 0, at rank=1: ~0.46, at rank=5: ~0.82, at rank=10: ~0.91
  return 1 - 1 / (1 + rank);
}

// ============================================================================
// Hybrid merge
// ============================================================================

export async function hybridSearch(
  pg: PgManager,
  schema: string,
  embedding: number[],
  query: string,
  config: SearchConfig,
): Promise<MergedResult[]> {
  const fetchLimit = config.maxResults * 3; // Over-fetch for better merging

  const [vectorResults, textResults] = await Promise.all([
    vectorSearch(pg, schema, embedding, fetchLimit),
    config.hybrid ? textSearch(pg, schema, query, fetchLimit) : Promise.resolve([]),
  ]);

  // Merge by id
  const byId = new Map<
    number,
    {
      path: string;
      startLine: number;
      endLine: number;
      source: string;
      snippet: string;
      vectorScore: number;
      textScore: number;
    }
  >();

  for (const r of vectorResults) {
    byId.set(r.id, {
      path: r.path,
      startLine: r.startLine,
      endLine: r.endLine,
      source: r.source,
      snippet: r.snippet,
      vectorScore: r.vectorScore,
      textScore: 0,
    });
  }

  for (const r of textResults) {
    const existing = byId.get(r.id);
    if (existing) {
      existing.textScore = r.textScore;
      if (r.snippet.length > existing.snippet.length) {
        existing.snippet = r.snippet;
      }
    } else {
      byId.set(r.id, {
        path: r.path,
        startLine: r.startLine,
        endLine: r.endLine,
        source: r.source,
        snippet: r.snippet,
        vectorScore: 0,
        textScore: r.textScore,
      });
    }
  }

  // Weighted score combination
  let merged: MergedResult[] = Array.from(byId.values()).map((entry) => ({
    path: entry.path,
    startLine: entry.startLine,
    endLine: entry.endLine,
    source: entry.source,
    snippet: entry.snippet,
    score: config.vectorWeight * entry.vectorScore + config.textWeight * entry.textScore,
  }));

  // Sort by score descending
  merged.sort((a, b) => b.score - a.score);

  // Apply temporal decay if enabled
  if (config.temporalDecayEnabled) {
    merged = await applyTemporalDecay(merged, config.temporalDecayHalfLifeDays);
    merged.sort((a, b) => b.score - a.score);
  }

  // Apply MMR re-ranking if enabled
  if (config.mmrEnabled) {
    merged = applyMMR(merged, config.mmrLambda);
  }

  // Filter by minScore and limit
  return merged
    .filter((r) => r.score >= config.minScore)
    .slice(0, config.maxResults);
}

// ============================================================================
// Temporal decay
// ============================================================================

async function applyTemporalDecay(
  results: MergedResult[],
  halfLifeDays: number,
): Promise<MergedResult[]> {
  const lambda = Math.LN2 / halfLifeDays;
  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  const datedPathRe = /(?:^|\/)memory\/(\d{4})-(\d{2})-(\d{2})\.md$/;

  return results.map((r) => {
    // Parse date from path for daily notes
    const match = datedPathRe.exec(r.path.replaceAll("\\", "/"));
    if (match) {
      const date = new Date(
        Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
      );
      const ageDays = Math.max(0, (now - date.getTime()) / dayMs);
      const decay = Math.exp(-lambda * ageDays);
      return { ...r, score: r.score * decay };
    }
    // Evergreen files (MEMORY.md) don't decay
    if (r.path === "MEMORY.md" || r.path === "memory.md") {
      return r;
    }
    return r;
  });
}

// ============================================================================
// MMR re-ranking
// ============================================================================

function applyMMR(results: MergedResult[], lambda: number): MergedResult[] {
  if (results.length <= 1) {
    return results;
  }

  const tokenize = (text: string): Set<string> => {
    const tokens = text.toLowerCase().match(/[a-z0-9_\u4e00-\u9fff]+/g) ?? [];
    return new Set(tokens);
  };

  const jaccard = (a: Set<string>, b: Set<string>): number => {
    if (a.size === 0 && b.size === 0) return 1;
    if (a.size === 0 || b.size === 0) return 0;
    let intersection = 0;
    for (const t of a) {
      if (b.has(t)) intersection++;
    }
    return intersection / (a.size + b.size - intersection);
  };

  // Pre-tokenize
  const tokenMap = new Map<string, Set<string>>();
  for (const r of results) {
    tokenMap.set(`${r.path}:${r.startLine}`, tokenize(r.snippet));
  }

  // Normalize scores
  const scores = results.map((r) => r.score);
  const maxScore = Math.max(...scores);
  const minScore = Math.min(...scores);
  const range = maxScore - minScore;
  const normalize = (s: number) => (range === 0 ? 1 : (s - minScore) / range);

  const selected: MergedResult[] = [];
  const remaining = [...results];

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestMMR = -Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const candidate = remaining[i];
      const relevance = normalize(candidate.score);
      const candidateKey = `${candidate.path}:${candidate.startLine}`;
      const candidateTokens = tokenMap.get(candidateKey) ?? new Set();

      let maxSim = 0;
      for (const sel of selected) {
        const selKey = `${sel.path}:${sel.startLine}`;
        const sim = jaccard(candidateTokens, tokenMap.get(selKey) ?? new Set());
        if (sim > maxSim) maxSim = sim;
      }

      const mmrScore = lambda * relevance - (1 - lambda) * maxSim;
      if (mmrScore > bestMMR) {
        bestMMR = mmrScore;
        bestIdx = i;
      }
    }

    selected.push(remaining.splice(bestIdx, 1)[0]);
  }

  return selected;
}

// ============================================================================
// Helpers
// ============================================================================

function truncateSnippet(text: string, maxLen: number): string {
  if (text.length <= maxLen) {
    return text;
  }
  return text.slice(0, maxLen) + "...";
}
