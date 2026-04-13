/**
 * PostgreSQL schema management for memory-pgvector.
 *
 * Handles table creation, index setup, and schema migrations.
 * Supports both pgvector (IVFFlat/HNSW) and pgvectorscale (DiskANN) indexes.
 */

import type { PgManager } from "./pg-manager.js";
import { escapeIdent } from "./utils.js";

// ============================================================================
// Schema constants
// ============================================================================

const SCHEMA_VERSION = "1";

// ============================================================================
// Schema creation
// ============================================================================

export async function ensureSchema(pg: PgManager, schema: string, vectorDims: number): Promise<void> {
  // Validate vectorDims to prevent SQL injection in DDL
  if (!Number.isInteger(vectorDims) || vectorDims <= 0 || vectorDims > 10000) {
    throw new Error(`Invalid vector dimensions: ${vectorDims}. Must be a positive integer <= 10000.`);
  }

  // ---- Phase 1: tables + indexes + meta (safe DDL, no risky operations) ----
  await pg.transaction(async (client) => {
    await client.query(`SET search_path TO ${client.escapeIdentifier(schema)}, public`);

    // --- meta table ---
    await client.query(`
      CREATE TABLE IF NOT EXISTS meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);

    // Check if schema is already initialized
    const versionResult = await client.query(
      "SELECT value FROM meta WHERE key = 'schema_version'",
    );
    if (versionResult.rows.length > 0) {
      // Schema already exists — run migrations if needed
      await runMigrations(client, versionResult.rows[0].value as string, vectorDims);
      return;
    }

    // --- files table ---
    await client.query(`
      CREATE TABLE IF NOT EXISTS memory_files (
        id         SERIAL PRIMARY KEY,
        path       TEXT NOT NULL,
        source     TEXT NOT NULL DEFAULT 'memory',
        hash       TEXT NOT NULL,
        mtime      DOUBLE PRECISION NOT NULL,
        size       INTEGER NOT NULL DEFAULT 0,
        agent_id   TEXT NOT NULL DEFAULT 'default',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(agent_id, path, source)
      )
    `);

    // --- chunks table ---
    await client.query(`
      CREATE TABLE IF NOT EXISTS memory_chunks (
        id         SERIAL PRIMARY KEY,
        file_id    INTEGER REFERENCES memory_files(id) ON DELETE CASCADE,
        path       TEXT NOT NULL,
        source     TEXT NOT NULL DEFAULT 'memory',
        start_line INTEGER NOT NULL,
        end_line   INTEGER NOT NULL,
        hash       TEXT NOT NULL,
        text       TEXT NOT NULL,
        embedding  vector(${vectorDims}),
        model      TEXT,
        agent_id   TEXT NOT NULL DEFAULT 'default',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // --- embedding cache ---
    await client.query(`
      CREATE TABLE IF NOT EXISTS embedding_cache (
        id          SERIAL PRIMARY KEY,
        provider    TEXT NOT NULL,
        model       TEXT NOT NULL,
        provider_key TEXT,
        hash        TEXT NOT NULL,
        embedding   vector(${vectorDims}),
        dims        INTEGER NOT NULL,
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(provider, model, hash)
      )
    `);

    // --- Standard indexes ---
    await client.query(`CREATE INDEX IF NOT EXISTS idx_chunks_path ON memory_chunks(path)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_chunks_source ON memory_chunks(source)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_chunks_agent_id ON memory_chunks(agent_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_chunks_hash ON memory_chunks(hash)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_files_path ON memory_files(path)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_embedding_cache_updated_at ON embedding_cache(updated_at)`);

    // --- Full-text search (GIN index on tsvector) ---
    await client.query(`
      ALTER TABLE memory_chunks ADD COLUMN IF NOT EXISTS tsv tsvector
        GENERATED ALWAYS AS (to_tsvector('english', text)) STORED
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_chunks_fts ON memory_chunks USING gin(tsv)`);

    // Record schema version — commit before attempting vector index
    await client.query(
      "INSERT INTO meta (key, value) VALUES ('schema_version', $1)",
      [SCHEMA_VERSION],
    );
    await client.query(
      "INSERT INTO meta (key, value) VALUES ('vector_dims', $1)",
      [String(vectorDims)],
    );
  });

  // ---- Phase 2: vector index (runs AFTER commit, isolated from schema DDL) ----
  // Uses SAVEPOINT so a failure doesn't abort the transaction.
  await ensureVectorIndex(pg, schema, vectorDims);
}

// ============================================================================
// Vector index
// ============================================================================

/**
 * Create the vector index in a SEPARATE transaction with SAVEPOINT isolation.
 * Each index type attempt is wrapped in a SAVEPOINT so a failure does not
 * abort the outer transaction. Runs AFTER the main schema DDL has committed.
 */
async function ensureVectorIndex(pg: PgManager, schema: string, vectorDims: number): Promise<void> {
  const indexName = "idx_chunks_embedding";

  // Check if index already exists (read-only, no transaction needed)
  const existing = await pg.query(
    "SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname = $2",
    [schema, indexName],
  );
  if (existing.rows.length > 0) {
    return;
  }

  // Use a dedicated transaction with SAVEPOINT for each attempt
  const client = await pg.getClient();
  try {
    await client.query("BEGIN");
    await client.query(`SET search_path TO ${client.escapeIdentifier(schema)}, public`);

    // Attempt 1: pgvectorscale DiskANN
    try {
      await client.query("SAVEPOINT sp_diskann");
      await client.query(`
        CREATE INDEX ${indexName} ON memory_chunks
        USING diskann (embedding vector_cosine_ops)
        WITH (num_neighbors = 50, search_list_size = 100)
      `);
      await client.query("RELEASE SAVEPOINT sp_diskann");
      await client.query("COMMIT");
      console.log("[memory-pgvector] vector index created: diskann");
      return;
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT sp_diskann");
    }

    // Attempt 2: pgvector HNSW
    try {
      await client.query("SAVEPOINT sp_hnsw");
      const m = vectorDims > 768 ? 32 : 16;
      await client.query(`
        CREATE INDEX ${indexName} ON memory_chunks
        USING hnsw (embedding vector_cosine_ops)
        WITH (m = ${m}, ef_construction = 64)
      `);
      await client.query("RELEASE SAVEPOINT sp_hnsw");
      await client.query("COMMIT");
      console.log("[memory-pgvector] vector index created: hnsw");
      return;
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT sp_hnsw");
    }

    // All attempts failed — commit anyway (no index, brute-force search)
    await client.query("COMMIT");
    console.warn("[memory-pgvector] Could not create vector index — search will use brute force");
  } catch {
    await client.query("ROLLBACK").catch(() => {});
  } finally {
    client.release();
  }
}

// ============================================================================
// Migrations
// ============================================================================

async function runMigrations(
  client: { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> },
  currentVersion: string,
  _vectorDims: number,
): Promise<void> {
  if (currentVersion === SCHEMA_VERSION) {
    return;
  }

  // Future migrations go here
  // e.g. if (currentVersion < "2") { ... migrateToV2(client); }

  await client.query(
    "UPDATE meta SET value = $1 WHERE key = 'schema_version'",
    [SCHEMA_VERSION],
  );
}

// ============================================================================
// Schema stats
// ============================================================================

export async function getSchemaStats(
  pg: PgManager,
  schema: string,
): Promise<{
  files: number;
  chunks: number;
  cachedEmbeddings: number;
  vectorIndexType: string | null;
}> {
  const stats = {
    files: 0,
    chunks: 0,
    cachedEmbeddings: 0,
    vectorIndexType: null as string | null,
  };

  try {
    const fileCount = await pg.query(
      `SELECT COUNT(*) as count FROM ${pgEscapeIdent(schema)}.memory_files`,
    );
    stats.files = Number(fileCount.rows[0]?.count ?? 0);

    const chunkCount = await pg.query(
      `SELECT COUNT(*) as count FROM ${pgEscapeIdent(schema)}.memory_chunks`,
    );
    stats.chunks = Number(chunkCount.rows[0]?.count ?? 0);

    const cacheCount = await pg.query(
      `SELECT COUNT(*) as count FROM ${pgEscapeIdent(schema)}.embedding_cache`,
    );
    stats.cachedEmbeddings = Number(cacheCount.rows[0]?.count ?? 0);

    // Check vector index type
    const indexInfo = await pg.query(
      `SELECT indexname, indexdef FROM pg_indexes
       WHERE tablename = 'memory_chunks' AND indexname = 'idx_chunks_embedding'`,
    );
    if (indexInfo.rows.length > 0) {
      const def = String(indexInfo.rows[0]?.indexdef ?? "");
      if (def.includes("diskann")) {
        stats.vectorIndexType = "diskann";
      } else if (def.includes("hnsw")) {
        stats.vectorIndexType = "hnsw";
      } else if (def.includes("ivfflat")) {
        stats.vectorIndexType = "ivfflat";
      }
    }
  } catch {
    // Schema may not exist yet
  }

  return stats;
}

function pgEscapeIdent(ident: string): string {
  return escapeIdent(ident);
}
