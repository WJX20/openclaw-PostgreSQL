// ============================================================================
// Types
// ============================================================================

type PluginConfigUiHint = {
  label?: string;
  help?: string;
  tags?: string[];
  advanced?: boolean;
  sensitive?: boolean;
  placeholder?: string;
};

export type PgConnectionConfig = {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl: boolean;
  schema: string;
  poolMax: number;
  poolIdleTimeoutMs: number;
};

export type EmbeddingConfig = {
  apiKey: string;
  model: string;
  baseUrl?: string;
  dimensions?: number;
};

export type SearchConfig = {
  hybrid: boolean;
  vectorWeight: number;
  textWeight: number;
  maxResults: number;
  minScore: number;
  mmrEnabled: boolean;
  mmrLambda: number;
  temporalDecayEnabled: boolean;
  temporalDecayHalfLifeDays: number;
};

export type SyncConfig = {
  watch: boolean;
  debounceMs: number;
  chunkTokens: number;
  chunkOverlap: number;
};

export type SummaryConfig = {
  model: string;
  maxTokens: number;
  enabled: boolean;
};

export type PgVectorMemoryConfig = {
  connection: PgConnectionConfig;
  embedding: EmbeddingConfig;
  search: SearchConfig;
  sync: SyncConfig;
  summary: SummaryConfig;
  autoCapture: boolean;
  autoRecall: boolean;
  captureMaxChars: number;
};

// ============================================================================
// Constants
// ============================================================================

export const DEFAULT_CAPTURE_MAX_CHARS = 500;

const EMBEDDING_DIMENSIONS: Record<string, number> = {
  "text-embedding-3-small": 1536,
  "text-embedding-3-large": 3072,
  "text-embedding-ada-002": 1536,
};

const MEMORY_CATEGORIES = ["preference", "fact", "decision", "entity", "other"] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];
export { MEMORY_CATEGORIES };

// ============================================================================
// Helpers
// ============================================================================

function resolveEnvVars(value: string): string {
  return value.replace(/\$\{([^}]+)\}/g, (_, envVar: string) => {
    const envValue = process.env[envVar];
    if (!envValue) {
      throw new Error(`Environment variable ${envVar} is not set`);
    }
    return envValue;
  });
}

function vectorDimsForModel(model: string): number {
  const dims = EMBEDDING_DIMENSIONS[model];
  if (!dims) {
    throw new Error(
      `Unsupported embedding model: ${model}. Specify dimensions manually or use one of: ${Object.keys(EMBEDDING_DIMENSIONS).join(", ")}`,
    );
  }
  return dims;
}

function assertAllowedKeys(value: Record<string, unknown>, allowed: string[], label: string) {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length === 0) {
    return;
  }
  throw new Error(`${label} has unknown keys: ${unknown.join(", ")}`);
}

function optionalString(value: unknown, envResolve = false): string | undefined {
  if (typeof value !== "string" || value.length === 0) {
    return undefined;
  }
  return envResolve ? resolveEnvVars(value) : value;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

// ============================================================================
// Config Schema
// ============================================================================

export const pgVectorConfigSchema = {
  parse(value: unknown): PgVectorMemoryConfig {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("memory-pgvector: config is required and must be an object");
    }
    const cfg = value as Record<string, unknown>;
    assertAllowedKeys(
      cfg,
      ["connection", "embedding", "search", "sync", "summary", "autoCapture", "autoRecall", "captureMaxChars"],
      "memory-pgvector config",
    );

    // --- Connection ---
    const rawConn = cfg.connection as Record<string, unknown> | undefined;
    if (!rawConn) {
      throw new Error("memory-pgvector: connection config is required");
    }
    assertAllowedKeys(
      rawConn,
      ["host", "port", "database", "user", "password", "ssl", "schema", "poolMax", "poolIdleTimeoutMs"],
      "connection config",
    );
    if (typeof rawConn.host !== "string" || rawConn.host.length === 0) {
      throw new Error("memory-pgvector: connection.host is required");
    }
    if (typeof rawConn.database !== "string" || rawConn.database.length === 0) {
      throw new Error("memory-pgvector: connection.database is required");
    }
    if (typeof rawConn.user !== "string" || rawConn.user.length === 0) {
      throw new Error("memory-pgvector: connection.user is required");
    }
    const connection: PgConnectionConfig = {
      host: rawConn.host as string,
      port: typeof rawConn.port === "number" ? rawConn.port : 5432,
      database: rawConn.database as string,
      user: rawConn.user as string,
      password: optionalString(rawConn.password, true) ?? "",
      ssl: rawConn.ssl === true,
      schema: typeof rawConn.schema === "string" ? rawConn.schema : "public",
      poolMax: typeof rawConn.poolMax === "number" ? rawConn.poolMax : 10,
      poolIdleTimeoutMs:
        typeof rawConn.poolIdleTimeoutMs === "number" ? rawConn.poolIdleTimeoutMs : 30000,
    };

    // --- Embedding ---
    const rawEmb = cfg.embedding as Record<string, unknown> | undefined;
    if (!rawEmb || typeof rawEmb.apiKey !== "string") {
      throw new Error("memory-pgvector: embedding.apiKey is required");
    }
    assertAllowedKeys(rawEmb, ["apiKey", "model", "baseUrl", "dimensions"], "embedding config");
    const model = typeof rawEmb.model === "string" ? rawEmb.model : "text-embedding-3-small";
    const dimensions =
      typeof rawEmb.dimensions === "number" ? rawEmb.dimensions : vectorDimsForModel(model);
    const embedding: EmbeddingConfig = {
      apiKey: resolveEnvVars(rawEmb.apiKey),
      model,
      baseUrl: optionalString(rawEmb.baseUrl, true),
      dimensions,
    };

    // --- Search ---
    const rawSearch = cfg.search as Record<string, unknown> | undefined;
    const search: SearchConfig = {
      hybrid: rawSearch?.hybrid !== false,
      vectorWeight: optionalNumber(rawSearch?.vectorWeight) ?? 0.7,
      textWeight: optionalNumber(rawSearch?.textWeight) ?? 0.3,
      maxResults: optionalNumber(rawSearch?.maxResults) ?? 20,
      minScore: optionalNumber(rawSearch?.minScore) ?? 0,
      mmrEnabled: rawSearch?.mmrEnabled === true,
      mmrLambda: optionalNumber(rawSearch?.mmrLambda) ?? 0.7,
      temporalDecayEnabled: rawSearch?.temporalDecayEnabled === true,
      temporalDecayHalfLifeDays: optionalNumber(rawSearch?.temporalDecayHalfLifeDays) ?? 30,
    };

    // --- Sync ---
    const rawSync = cfg.sync as Record<string, unknown> | undefined;
    const sync: SyncConfig = {
      watch: rawSync?.watch !== false,
      debounceMs: optionalNumber(rawSync?.debounceMs) ?? 5000,
      chunkTokens: optionalNumber(rawSync?.chunkTokens) ?? 96,
      chunkOverlap: optionalNumber(rawSync?.chunkOverlap) ?? 20,
    };

    // --- Auto capture/recall ---
    const autoCapture = cfg.autoCapture === true;
    const autoRecall = cfg.autoRecall !== false;
    const captureMaxChars =
      typeof cfg.captureMaxChars === "number"
        ? Math.max(100, Math.min(10_000, Math.floor(cfg.captureMaxChars)))
        : DEFAULT_CAPTURE_MAX_CHARS;

    // --- Summary ---
    const rawSummary = cfg.summary as Record<string, unknown> | undefined;
    const summary: SummaryConfig = {
      model: typeof rawSummary?.model === "string" && rawSummary.model.length > 0
        ? rawSummary.model
        : "glm-4-flash",
      maxTokens: typeof rawSummary?.maxTokens === "number"
        ? Math.max(50, Math.min(2000, Math.floor(rawSummary.maxTokens)))
        : 500,
      enabled: autoCapture && rawSummary?.enabled !== false,
    };

    return { connection, embedding, search, sync, summary, autoCapture, autoRecall, captureMaxChars };
  },

  uiHints: {
    "connection.host": {
      label: "Host",
      placeholder: "localhost",
      help: "PostgreSQL server hostname",
    } satisfies PluginConfigUiHint,
    "connection.port": {
      label: "Port",
      placeholder: "5432",
      help: "PostgreSQL server port",
    } satisfies PluginConfigUiHint,
    "connection.database": {
      label: "Database",
      placeholder: "openclaw",
      help: "PostgreSQL database name",
    } satisfies PluginConfigUiHint,
    "connection.user": {
      label: "User",
      placeholder: "openclaw",
      help: "PostgreSQL user",
    } satisfies PluginConfigUiHint,
    "connection.password": {
      label: "Password",
      sensitive: true,
      help: "PostgreSQL password (or use ${PG_PASSWORD})",
    } satisfies PluginConfigUiHint,
    "connection.ssl": {
      label: "SSL",
      help: "Enable SSL for the connection",
      advanced: true,
    } satisfies PluginConfigUiHint,
    "embedding.apiKey": {
      label: "OpenAI API Key",
      sensitive: true,
      placeholder: "sk-proj-...",
      help: "API key for OpenAI embeddings (or use ${OPENAI_API_KEY})",
    } satisfies PluginConfigUiHint,
    "embedding.model": {
      label: "Embedding Model",
      placeholder: "text-embedding-3-small",
      help: "OpenAI embedding model to use",
    } satisfies PluginConfigUiHint,
    "embedding.baseUrl": {
      label: "Base URL",
      placeholder: "https://api.openai.com/v1",
      help: "Base URL for compatible providers",
      advanced: true,
    } satisfies PluginConfigUiHint,
    "embedding.dimensions": {
      label: "Dimensions",
      placeholder: "1536",
      help: "Vector dimensions (auto-detected for known models)",
      advanced: true,
    } satisfies PluginConfigUiHint,
    "search.hybrid": {
      label: "Hybrid Search",
      help: "Combine vector and full-text search",
    } satisfies PluginConfigUiHint,
    "search.vectorWeight": {
      label: "Vector Weight",
      placeholder: "0.7",
      help: "Weight for vector search in hybrid mode",
      advanced: true,
    } satisfies PluginConfigUiHint,
    "search.textWeight": {
      label: "Text Weight",
      placeholder: "0.3",
      help: "Weight for text search in hybrid mode",
      advanced: true,
    } satisfies PluginConfigUiHint,
    "autoCapture": {
      label: "Auto-Capture",
      help: "Automatically capture important info from conversations",
    } satisfies PluginConfigUiHint,
    "autoRecall": {
      label: "Auto-Recall",
      help: "Automatically inject relevant memories into context",
    } satisfies PluginConfigUiHint,
  } satisfies Record<string, PluginConfigUiHint>,
};
