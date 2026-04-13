/**
 * Memory file sync for memory-pgvector.
 *
 * Handles file discovery, chunking, embedding generation,
 * and synchronization with PostgreSQL.
 */

import fs from "node:fs/promises";
import path from "node:path";
import type { PgManager } from "./pg-manager.js";
import type { EmbeddingBridge } from "./embedding-bridge.js";
import { hashText, escapeIdent } from "./utils.js";
import type { SyncConfig } from "./config.js";

// ============================================================================
// Types
// ============================================================================

export type MemoryFileEntry = {
  path: string;
  absPath: string;
  mtimeMs: number;
  size: number;
  hash: string;
};

export type MemoryChunk = {
  startLine: number;
  endLine: number;
  text: string;
  hash: string;
};

export type SyncProgress = {
  completed: number;
  total: number;
  label?: string;
};

// ============================================================================
// File discovery
// ============================================================================

async function walkDir(dir: string, files: string[]): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      await walkDir(full, files);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(full);
    }
  }
}

export async function listMemoryFiles(
  workspaceDir: string,
  extraPaths?: string[],
): Promise<string[]> {
  const result: string[] = [];

  const addFile = async (absPath: string) => {
    try {
      const stat = await fs.lstat(absPath);
      if (stat.isSymbolicLink() || !stat.isFile() || !absPath.endsWith(".md")) return;
      result.push(absPath);
    } catch {}
  };

  await addFile(path.join(workspaceDir, "MEMORY.md"));
  await addFile(path.join(workspaceDir, "memory.md"));

  try {
    const dirStat = await fs.lstat(path.join(workspaceDir, "memory"));
    if (!dirStat.isSymbolicLink() && dirStat.isDirectory()) {
      await walkDir(path.join(workspaceDir, "memory"), result);
    }
  } catch {}

  if (extraPaths?.length) {
    for (const inputPath of extraPaths) {
      const resolved = path.isAbsolute(inputPath)
        ? inputPath
        : path.resolve(workspaceDir, inputPath);
      try {
        const stat = await fs.lstat(resolved);
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) {
          await walkDir(resolved, result);
        } else if (stat.isFile() && resolved.endsWith(".md")) {
          result.push(resolved);
        }
      } catch {}
    }
  }

  // Deduplicate
  const seen = new Set<string>();
  return result.filter((p) => {
    if (seen.has(p)) return false;
    seen.add(p);
    return true;
  });
}

// ============================================================================
// File entry building
// ============================================================================

export async function buildFileEntry(
  absPath: string,
  workspaceDir: string,
): Promise<MemoryFileEntry | null> {
  try {
    const stat = await fs.stat(absPath);
    const content = await fs.readFile(absPath, "utf-8");
    return {
      path: path.relative(workspaceDir, absPath).replace(/\\/g, "/"),
      absPath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      hash: hashText(content),
    };
  } catch {
    return null;
  }
}

// ============================================================================
// Chunking
// ============================================================================

export function chunkMarkdown(
  content: string,
  chunking: { tokens: number; overlap: number },
): MemoryChunk[] {
  const lines = content.split("\n");
  if (lines.length === 0) return [];

  const maxChars = Math.max(32, chunking.tokens * 4);
  const overlapChars = Math.max(0, chunking.overlap * 4);
  const chunks: MemoryChunk[] = [];

  let current: Array<{ line: string; lineNo: number }> = [];
  let currentChars = 0;

  const flush = () => {
    if (current.length === 0) return;
    const first = current[0]!;
    const last = current[current.length - 1]!;
    const text = current.map((e) => e.line).join("\n");
    chunks.push({
      startLine: first.lineNo,
      endLine: last.lineNo,
      text,
      hash: hashText(text),
    });
  };

  const carryOverlap = () => {
    if (overlapChars <= 0 || current.length === 0) {
      current = [];
      currentChars = 0;
      return;
    }
    let acc = 0;
    const kept: typeof current = [];
    for (let i = current.length - 1; i >= 0; i--) {
      const entry = current[i]!;
      acc += entry.line.length + 1;
      kept.unshift(entry);
      if (acc >= overlapChars) break;
    }
    current = kept;
    currentChars = kept.reduce((sum, e) => sum + e.line.length + 1, 0);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const lineNo = i + 1;

    const segments: string[] =
      line.length === 0
        ? [""]
        : Array.from({ length: Math.ceil(line.length / maxChars) }, (_, j) =>
            line.slice(j * maxChars, (j + 1) * maxChars),
          );

    for (const segment of segments) {
      const lineSize = segment.length + 1;
      if (currentChars + lineSize > maxChars && current.length > 0) {
        flush();
        carryOverlap();
      }
      current.push({ line: segment, lineNo });
      currentChars += lineSize;
    }
  }
  flush();
  return chunks;
}

// ============================================================================
// Sync logic
// ============================================================================

export async function syncMemoryFiles(
  pg: PgManager,
  schema: string,
  embeddings: EmbeddingBridge,
  workspaceDir: string,
  syncConfig: SyncConfig,
  extraPaths: string[] = [],
  agentId = "default",
  progress?: (update: SyncProgress) => void,
): Promise<{ added: number; updated: number; removed: number; unchanged: number }> {
  const stats = { added: 0, updated: 0, removed: 0, unchanged: 0 };

  // Discover files
  const absPaths = await listMemoryFiles(workspaceDir, extraPaths);
  const fileEntries: MemoryFileEntry[] = [];

  for (const absPath of absPaths) {
    const entry = await buildFileEntry(absPath, workspaceDir);
    if (entry) fileEntries.push(entry);
  }

  progress?.({ completed: 0, total: fileEntries.length, label: "Scanning files" });

  // Get existing files from DB
  const existingResult = await pg.query(
    `SELECT path, hash FROM ${escapeIdent(schema)}.memory_files WHERE agent_id = $1`,
    [agentId],
  );
  const existingByPath = new Map<string, string>();
  for (const row of existingResult.rows) {
    existingByPath.set(row.path, row.hash);
  }

  // Determine changes
  const toAdd: MemoryFileEntry[] = [];
  const toUpdate: MemoryFileEntry[] = [];
  const toRemovePaths: string[] = [];

  for (const entry of fileEntries) {
    const existingHash = existingByPath.get(entry.path);
    if (!existingHash) {
      toAdd.push(entry);
    } else if (existingHash !== entry.hash) {
      toUpdate.push(entry);
    } else {
      stats.unchanged++;
    }
    existingByPath.delete(entry.path);
  }

  // Remaining in existingByPath are deleted files
  for (const [deletedPath] of existingByPath) {
    toRemovePaths.push(deletedPath);
  }

  // Remove deleted files
  if (toRemovePaths.length > 0) {
    await pg.transaction(async (client) => {
      for (const filePath of toRemovePaths) {
        await client.query(
          `DELETE FROM ${escapeIdent(schema)}.memory_chunks WHERE path = $1 AND agent_id = $2`,
          [filePath, agentId],
        );
        await client.query(
          `DELETE FROM ${escapeIdent(schema)}.memory_files WHERE path = $1 AND agent_id = $2`,
          [filePath, agentId],
        );
      }
    });
    stats.removed = toRemovePaths.length;
  }

  // Process additions and updates
  const toProcess = [...toAdd, ...toUpdate];
  for (let i = 0; i < toProcess.length; i++) {
    const entry = toProcess[i]!;
    progress?.({
      completed: i,
      total: toProcess.length,
      label: `Processing ${entry.path}`,
    });

    const content = await fs.readFile(entry.absPath, "utf-8");
    const chunks = chunkMarkdown(content, {
      tokens: syncConfig.chunkTokens,
      overlap: syncConfig.chunkOverlap,
    });

    if (chunks.length === 0) continue;

    // Generate embeddings in batch
    const texts = chunks.map((c) => c.text);
    const vectors = await embeddings.embedBatch(texts);

    await pg.transaction(async (client) => {
      // Upsert file record
      await client.query(
        `INSERT INTO ${escapeIdent(schema)}.memory_files (path, source, hash, mtime, size, agent_id, updated_at)
         VALUES ($1, 'memory', $2, $3, $4, $5, NOW())
         ON CONFLICT (agent_id, path, source) DO UPDATE SET
           hash = EXCLUDED.hash, mtime = EXCLUDED.mtime, size = EXCLUDED.size, updated_at = NOW()`,
        [entry.path, entry.hash, entry.mtimeMs, entry.size, agentId],
      );

      // Get file_id
      const fileResult = await client.query(
        `SELECT id FROM ${escapeIdent(schema)}.memory_files WHERE path = $1 AND agent_id = $2`,
        [entry.path, agentId],
      );
      const fileId = fileResult.rows[0]?.id;

      // Delete old chunks
      await client.query(
        `DELETE FROM ${escapeIdent(schema)}.memory_chunks WHERE path = $1 AND agent_id = $2`,
        [entry.path, agentId],
      );

      // Insert new chunks with embeddings
      for (let j = 0; j < chunks.length; j++) {
        const chunk = chunks[j]!;
        const vector = vectors[j]!;
        const vectorStr = `[${vector.join(",")}]`;

        await client.query(
          `INSERT INTO ${escapeIdent(schema)}.memory_chunks
           (file_id, path, source, start_line, end_line, hash, text, embedding, model, agent_id, updated_at)
           VALUES ($1, $2, 'memory', $3, $4, $5, $6, $7::vector, $8, $9, NOW())`,
          [
            fileId,
            entry.path,
            chunk.startLine,
            chunk.endLine,
            chunk.hash,
            chunk.text,
            vectorStr,
            embeddings.model,
            agentId,
          ],
        );
      }
    });

    if (toAdd.includes(entry)) {
      stats.added++;
    } else {
      stats.updated++;
    }
  }

  progress?.({
    completed: fileEntries.length,
    total: fileEntries.length,
    label: "Sync complete",
  });

  return stats;
}
