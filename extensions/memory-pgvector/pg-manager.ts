/**
 * PostgreSQL connection pool manager for memory-pgvector.
 *
 * Uses node-postgres (pg) with pgvector type support.
 * Manages connection lifecycle, health checks, and graceful shutdown.
 */

import pg from "pg";
import { types } from "pg";
import type { PgConnectionConfig } from "./config.js";

// pgvector: register vector type (OID 16384 or auto-detect)
// We register a custom type parser that returns the raw string so pgvector
// can parse it. The actual parsing is done in search logic.
const VECTOR_OID_QUERY = `
  SELECT t.oid
  FROM pg_type t
  JOIN pg_namespace n ON t.typnamespace = n.oid
  WHERE t.typname = 'vector' AND n.nspname = 'pg_catalog'
  LIMIT 1
`;

export class PgManager {
  private pool: pg.Pool | null = null;
  private initPromise: Promise<void> | null = null;
  private vectorOid: number | null = null;
  private _isReady = false;

  constructor(private readonly config: PgConnectionConfig) {}

  get isReady(): boolean {
    return this._isReady && this.pool !== null;
  }

  /**
   * Initialize the connection pool and register the pgvector type.
   * Retries on failure by resetting the promise.
   */
  async ensureInitialized(): Promise<void> {
    if (this._isReady && this.pool) {
      return;
    }
    if (this.initPromise) {
      return this.initPromise;
    }
    this.initPromise = this.doInitialize().catch((err) => {
      // Reset so next call can retry
      this.initPromise = null;
      throw err;
    });
    return this.initPromise;
  }

  private async doInitialize(): Promise<void> {
    const poolConfig: pg.PoolConfig = {
      host: this.config.host,
      port: this.config.port,
      database: this.config.database,
      user: this.config.user,
      password: this.config.password,
      max: this.config.poolMax,
      idleTimeoutMillis: this.config.poolIdleTimeoutMs,
      ssl: this.config.ssl ? { rejectUnauthorized: false } : undefined,
    };

    this.pool = new pg.Pool(poolConfig);

    // Handle pool-level errors (e.g. idle client disconnect)
    this.pool.on("error", (err: Error) => {
      // Log but don't throw — the pool will create new clients as needed
      console.error(`[memory-pgvector] pool error: ${err.message}`);
    });

    // Test connectivity
    const client = await this.pool.connect();
    try {
      await client.query("SELECT 1");
      await client.query("CREATE EXTENSION IF NOT EXISTS vector");
      // vectorscale is optional — may not be installed on the system.
      // In autocommit mode (no explicit BEGIN) each statement is its own
      // transaction, so a failed CREATE EXTENSION does NOT poison the
      // connection. Plain try/catch is sufficient.
      try {
        await client.query("CREATE EXTENSION IF NOT EXISTS vectorscale SCHEMA public");
      } catch {
        // vectorscale not installed — skip
      }

      // Register vector type parser
      const oidResult = await client.query(VECTOR_OID_QUERY);
      if (oidResult.rows.length > 0) {
        this.vectorOid = Number(oidResult.rows[0].oid);
        types.setTypeParser(this.vectorOid as unknown as number, (val: string) => val);
      }
    } finally {
      client.release();
    }

    this._isReady = true;
  }

  /**
   * Get a client from the pool. Caller must release it after use.
   */
  async getClient(): Promise<pg.PoolClient> {
    await this.ensureInitialized();
    return this.pool!.connect();
  }

  /**
   * Execute a query with automatic client management.
   */
  async query(text: string, params?: unknown[]): Promise<pg.QueryResult> {
    await this.ensureInitialized();
    return this.pool!.query(text, params);
  }

  /**
   * Execute multiple queries in a transaction.
   */
  async transaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.getClient();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Check if pgvector extension is available.
   */
  async probeVectorExtension(): Promise<{ available: boolean; error?: string }> {
    try {
      await this.ensureInitialized();
      const result = await this.query(
        "SELECT extversion FROM pg_extension WHERE extname = 'vector'",
      );
      return {
        available: result.rows.length > 0,
      };
    } catch (err) {
      return {
        available: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Check if pgvectorscale extension is available.
   */
  async probeVectorScaleExtension(): Promise<{ available: boolean; error?: string }> {
    try {
      await this.ensureInitialized();
      const result = await this.query(
        "SELECT extversion FROM pg_extension WHERE extname = 'vectorscale'",
      );
      return {
        available: result.rows.length > 0,
      };
    } catch (err) {
      return {
        available: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Get pool statistics.
   */
  get poolStats(): { totalCount: number; idleCount: number; waitingCount: number } {
    if (!this.pool) {
      return { totalCount: 0, idleCount: 0, waitingCount: 0 };
    }
    return {
      totalCount: this.pool.totalCount,
      idleCount: this.pool.idleCount,
      waitingCount: this.pool.waitingCount,
    };
  }

  /**
   * Close the pool and release all connections.
   */
  async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
      this._isReady = false;
      this.initPromise = null;
    }
  }
}
