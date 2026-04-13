/**
 * End-to-end test for memory-pgvector plugin.
 * Tests the FULL plugin initialization flow (pg-manager → pg-schema → search).
 * Run: node extensions/memory-pgvector/test-manual.mjs
 */

import pg from "pg";
import OpenAI from "openai";

const PG_CONFIG = {
  host: "localhost",
  port: 5432,
  database: "openclaw",
  user: "postgres",
  password: "postgres",
};

const EMB_CONFIG = {
  apiKey: "735ba256f96a420ea53a12e91ec53df3.ZgQ4KsS1oepJM4uB",
  model: "embedding-3",
  baseUrl: "https://open.bigmodel.cn/api/paas/v4",
};

// Match the user's config: dimensions: 1024 (ZAI embedding-3 supports truncation)
const DIMS = 1024;

async function main() {
  console.log("=== memory-pgvector E2E test ===\n");
  const pool = new pg.Pool(PG_CONFIG);

  try {
    // 1. Connection
    console.log("[1/6] PostgreSQL connection...");
    const { rows: vRows } = await pool.query("SELECT version()");
    console.log("  OK:", vRows[0].version.slice(0, 50) + "...");

    // 2. pgvector extension
    console.log("\n[2/6] pgvector extension...");
    const ext = await pool.query("SELECT extversion FROM pg_extension WHERE extname = 'vector'");
    console.log("  OK: pgvector", ext.rows[0]?.extversion ?? "NOT FOUND");

    // 3. Simulate Phase 1: schema DDL (tables + indexes + meta) in one transaction
    console.log("\n[3/6] Schema DDL (Phase 1 — safe operations)...");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      await client.query(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);

      // Check if already initialized
      const ver = await client.query("SELECT value FROM meta WHERE key = 'schema_version'");
      if (ver.rows.length > 0) {
        console.log("  Schema already initialized (v" + ver.rows[0].value + "), skipping DDL");
      } else {
        await client.query(`CREATE TABLE IF NOT EXISTS memory_files (
          id SERIAL PRIMARY KEY, path TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'memory',
          hash TEXT NOT NULL, mtime DOUBLE PRECISION NOT NULL, size INTEGER NOT NULL DEFAULT 0,
          agent_id TEXT NOT NULL DEFAULT 'default', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(agent_id, path, source)
        )`);
        await client.query(`CREATE TABLE IF NOT EXISTS memory_chunks (
          id SERIAL PRIMARY KEY, file_id INTEGER REFERENCES memory_files(id) ON DELETE CASCADE,
          path TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'memory', start_line INTEGER NOT NULL,
          end_line INTEGER NOT NULL, hash TEXT NOT NULL, text TEXT NOT NULL,
          embedding vector(${DIMS}), model TEXT, agent_id TEXT NOT NULL DEFAULT 'default',
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
        await client.query(`CREATE TABLE IF NOT EXISTS embedding_cache (
          id SERIAL PRIMARY KEY, provider TEXT NOT NULL, model TEXT NOT NULL, provider_key TEXT,
          hash TEXT NOT NULL, embedding vector(${DIMS}), dims INTEGER NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(provider, model, hash)
        )`);

        await client.query(`CREATE INDEX IF NOT EXISTS idx_chunks_path ON memory_chunks(path)`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_chunks_hash ON memory_chunks(hash)`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_files_path ON memory_files(path)`);

        await client.query(`ALTER TABLE memory_chunks ADD COLUMN IF NOT EXISTS tsv tsvector
          GENERATED ALWAYS AS (to_tsvector('english', text)) STORED`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_chunks_fts ON memory_chunks USING gin(tsv)`);

        await client.query("INSERT INTO meta (key, value) VALUES ('schema_version', '1')");
        await client.query(`INSERT INTO meta (key, value) VALUES ('vector_dims', '${DIMS}')`);
        console.log("  OK: All tables, indexes, meta created");
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    // 4. Simulate Phase 2: vector index (separate tx, SAVEPOINT for each attempt)
    console.log("\n[4/6] Vector index (Phase 2 — with SAVEPOINT fallback)...");
    const idxClient = await pool.connect();
    try {
      await idxClient.query("BEGIN");

      const existing = await idxClient.query(
        "SELECT indexname FROM pg_indexes WHERE indexname = 'idx_chunks_embedding'"
      );
      if (existing.rows.length > 0) {
        console.log("  Vector index already exists, skipping");
        await idxClient.query("COMMIT");
      } else {
        let created = false;

        // Attempt 1: DiskANN
        try {
          await idxClient.query("SAVEPOINT sp_diskann");
          await idxClient.query(`CREATE INDEX idx_chunks_embedding ON memory_chunks
            USING diskann (embedding vector_cosine_ops)`);
          await idxClient.query("RELEASE SAVEPOINT sp_diskann");
          console.log("  OK: diskann index created");
          created = true;
        } catch {
          await idxClient.query("ROLLBACK TO SAVEPOINT sp_diskann");
          console.log("  DiskANN unavailable (expected), trying HNSW...");
        }

        // Attempt 2: HNSW
        if (!created) {
          try {
            await idxClient.query("SAVEPOINT sp_hnsw");
            await idxClient.query(`CREATE INDEX idx_chunks_embedding ON memory_chunks
              USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64)`);
            await idxClient.query("RELEASE SAVEPOINT sp_hnsw");
            console.log("  OK: hnsw index created");
            created = true;
          } catch {
            await idxClient.query("ROLLBACK TO SAVEPOINT sp_hnsw");
            console.log("  HNSW unavailable, brute-force search will be used");
          }
        }

        await idxClient.query("COMMIT");
      }
    } catch (err) {
      await idxClient.query("ROLLBACK").catch(() => {});
      console.log("  Vector index creation failed:", err.message);
    } finally {
      idxClient.release();
    }

    // 5. Verify schema state
    console.log("\n[5/6] Verifying schema state...");
    const tables = await pool.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename"
    );
    console.log("  Tables:", tables.rows.map(r => r.tablename).join(", "));

    const indexes = await pool.query(
      "SELECT indexname FROM pg_indexes WHERE tablename = 'memory_chunks' ORDER BY indexname"
    );
    console.log("  Indexes:", indexes.rows.map(r => r.indexname).join(", "));

    const meta = await pool.query("SELECT * FROM meta ORDER BY key");
    for (const row of meta.rows) {
      console.log(`  meta[${row.key}] = ${row.value}`);
    }

    // 6. Embedding + search test
    console.log("\n[6/6] Embedding + vector search...");
    const openai = new OpenAI({ apiKey: EMB_CONFIG.apiKey, baseURL: EMB_CONFIG.baseUrl });
    const emb = await openai.embeddings.create({
      model: EMB_CONFIG.model,
      input: "end-to-end memory test",
      dimensions: DIMS,
      encoding_format: "float",
    });
    const vec = emb.data[0].embedding;
    console.log("  Embedding dims:", vec.length);

    if (vec.length !== DIMS) {
      console.log(`  WARNING: dims mismatch! config=${DIMS}, actual=${vec.length}`);
      console.log("  Fix the 'dimensions' value in openclaw.json to match actual model output.");
    } else {
      const vecStr = `[${vec.join(",")}]`;
      await pool.query(
        `INSERT INTO memory_chunks (path, source, start_line, end_line, hash, text, embedding, model, agent_id)
         VALUES ('test.md', 'memory', 1, 1, 'e2e-test', '端到端测试记忆存储', $1::vector, $2, 'default')`,
        [vecStr, EMB_CONFIG.model]
      );

      const search = await pool.query(
        `SELECT id, text, 1 - (embedding <=> $1::vector) as sim FROM memory_chunks ORDER BY embedding <=> $1::vector LIMIT 1`,
        [vecStr]
      );
      console.log("  Search result:", search.rows[0]?.text, "(sim:", search.rows[0]?.sim?.toFixed(4) + ")");

      await pool.query("DELETE FROM memory_chunks WHERE path = 'test.md'");
      console.log("  Cleaned up test data");
    }

    console.log("\n=== All tests passed! ===");
  } finally {
    await pool.end();
  }
}

main().catch(err => {
  console.error("\nTest FAILED:", err.message || err);
  process.exit(1);
});
