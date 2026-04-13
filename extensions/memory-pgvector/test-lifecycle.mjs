/**
 * Simulate the exact plugin lifecycle: init → schema → recall (search).
 * This reproduces the ROLLBACK TO SAVEPOINT bug if present.
 */
import pg from "pg";
import OpenAI from "openai";

const PG_CONFIG = {
  host: "localhost", port: 5432, database: "openclaw",
  user: "postgres", password: "postgres",
};
const DIMS = 1024;
const EMB = {
  apiKey: "735ba256f96a420ea53a12e91ec53df3.ZgQ4KsS1oepJM4uB",
  model: "embedding-3",
  baseUrl: "https://open.bigmodel.cn/api/paas/v4",
};

async function main() {
  console.log("=== Plugin lifecycle test ===\n");

  // Phase 1: Simulate doInitialize (what pg-manager does)
  console.log("[init] Connecting + extensions...");
  const pool = new pg.Pool(PG_CONFIG);
  const initClient = await pool.connect();
  try {
    await initClient.query("SELECT 1");
    await initClient.query("CREATE EXTENSION IF NOT EXISTS vector");
    // This is the exact code path that was failing
    try {
      await initClient.query("CREATE EXTENSION IF NOT EXISTS vectorscale SCHEMA public");
    } catch {
      // expected: vectorscale not installed
    }
    console.log("  OK: extensions loaded");
  } finally {
    initClient.release();
  }

  // Phase 2: Simulate ensureSchema (what pg-schema does)
  console.log("\n[schema] Phase 1 — tables + meta...");
  const schemaClient = await pool.connect();
  try {
    await schemaClient.query("BEGIN");
    await schemaClient.query(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    const ver = await schemaClient.query("SELECT value FROM meta WHERE key = 'schema_version'");
    if (ver.rows.length === 0) {
      await schemaClient.query(`CREATE TABLE IF NOT EXISTS memory_chunks (
        id SERIAL PRIMARY KEY, path TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'memory',
        start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, hash TEXT NOT NULL,
        text TEXT NOT NULL, embedding vector(${DIMS}), model TEXT,
        agent_id TEXT NOT NULL DEFAULT 'default', updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await schemaClient.query(`ALTER TABLE memory_chunks ADD COLUMN IF NOT EXISTS tsv tsvector
        GENERATED ALWAYS AS (to_tsvector('english', text)) STORED`);
      await schemaClient.query(`CREATE INDEX IF NOT EXISTS idx_chunks_fts ON memory_chunks USING gin(tsv)`);
      await schemaClient.query("INSERT INTO meta (key, value) VALUES ('schema_version', '1')");
    }
    await schemaClient.query("COMMIT");
    console.log("  OK: schema committed");
  } catch (err) {
    await schemaClient.query("ROLLBACK");
    throw err;
  } finally {
    schemaClient.release();
  }

  // Phase 2b: Vector index (separate transaction with SAVEPOINT)
  console.log("\n[schema] Phase 2 — vector index with SAVEPOINT...");
  const idxClient = await pool.connect();
  try {
    await idxClient.query("BEGIN");
    const existing = await idxClient.query(
      "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_chunks_embedding'"
    );
    if (existing.rows.length === 0) {
      let created = false;
      try {
        await idxClient.query("SAVEPOINT sp_diskann");
        await idxClient.query(`CREATE INDEX idx_chunks_embedding ON memory_chunks
          USING diskann (embedding vector_cosine_ops)`);
        await idxClient.query("RELEASE SAVEPOINT sp_diskann");
        created = true;
        console.log("  Created: diskann");
      } catch {
        await idxClient.query("ROLLBACK TO SAVEPOINT sp_diskann");
        console.log("  DiskANN unavailable, trying HNSW...");
      }
      if (!created) {
        try {
          await idxClient.query("SAVEPOINT sp_hnsw");
          await idxClient.query(`CREATE INDEX idx_chunks_embedding ON memory_chunks
            USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64)`);
          await idxClient.query("RELEASE SAVEPOINT sp_hnsw");
          console.log("  Created: hnsw");
        } catch {
          await idxClient.query("ROLLBACK TO SAVEPOINT sp_hnsw");
          console.log("  No vector index (brute-force)");
        }
      }
    } else {
      console.log("  Already exists, skipped");
    }
    await idxClient.query("COMMIT");
  } catch (err) {
    await idxClient.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    idxClient.release();
  }

  // Phase 3: Simulate recall (what the hook does — plain query, no transaction)
  console.log("\n[recall] Simulating auto-recall...");
  const openai = new OpenAI({ apiKey: EMB.apiKey, baseURL: EMB.baseUrl });
  const emb = await openai.embeddings.create({
    model: EMB.model, input: "recall test", dimensions: DIMS, encoding_format: "float",
  });
  const vec = emb.data[0].embedding;
  const vecStr = `[${vec.join(",")}]`;

  // This is the exact query hybridSearch → vectorSearch runs (NO transaction, NO savepoint)
  const searchResult = await pool.query(
    `SELECT id, path, text, 1 - (embedding <=> $1::vector) as similarity
     FROM memory_chunks ORDER BY embedding <=> $1::vector LIMIT 3`,
    [vecStr]
  );
  console.log("  OK: recall query succeeded, results:", searchResult.rows.length);

  await pool.end();
  console.log("\n=== Lifecycle test passed! ===");
}

main().catch(err => {
  console.error("\nFAILED:", err.message || err);
  process.exit(1);
});
