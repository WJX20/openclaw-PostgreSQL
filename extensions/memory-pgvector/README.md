# memory-pgvector 插件

OpenClaw 的长期记忆插件，基于 **PostgreSQL + pgvector + pgvectorscale**，提供向量语义搜索和全文搜索的混合检索能力。

---

## 它做什么

### 核心功能

| 功能 | 说明 |
|------|------|
| **记忆存储** | 将对话内容生成结构化摘要，同时写入 MD 文件（人类可读）和 PG 数据库（向量可搜索） |
| **混合搜索** | 同时使用向量相似度搜索和 PostgreSQL 全文搜索，加权合并结果 |
| **自动捕获** | 对话结束时（agent_end）和 token 溢出压缩前（before_compaction）自动保存记忆 |
| **自动召回** | 每次新对话开始前，自动检索相关记忆注入上下文 |
| **文件同步** | 监控 workspace 下 `MEMORY.md` 和 `memory/` 目录的 MD 文件，增量同步到 PG |
| **LLM 摘要** | 调用 LLM 对原始对话生成结构化 Markdown 摘要，而非存储扁平原始文本 |

### 提供的工具

| 工具名 | 说明 |
|--------|------|
| `memory_recall` | 搜索记忆，支持向量 + 全文混合搜索 |
| `memory_store` | 手动存储一条记忆 |
| `memory_forget` | 按 ID 或搜索匹配删除记忆 |

### 提供的 CLI 命令

| 命令 | 说明 |
|------|------|
| `pgmem sync` | 手动触发文件同步（`--force` 全量重同步） |
| `pgmem stats` | 显示数据库统计 |
| `pgmem search <query>` | 命令行搜索测试 |

---

## 架构原理

### 数据流

```
用户对话
  │
  ├── agent_end 触发 ─────────────────┐
  ├── before_compaction 触发 ─────────┤（token 溢出时）
  │                                   │
  │         ┌─────────────────────────┘
  │         ▼
  │   提取 user + assistant 消息
  │         │
  │         ▼
  │   SummaryBridge.summarize()  ←── LLM 生成结构化 Markdown 摘要
  │   SummaryBridge.generateSlug() ← LLM 生成文件名 slug
  │         │
  │         ├─► 写 MD 文件:  memory/YYYY-MM-DD-slug.md
  │         │
  │         └─► chunkMarkdown() 分块
  │              │
  │              ├─► emb.embedBatch() 生成向量（每批最多 64 条）
  │              │
  │              └─► INSERT INTO memory_chunks（path、行号、向量、原文）
  │
  ├── memory_store（手动存储）
  │       └─► 同上流程：写 MD + 分块 + 向量化 + 写 PG
  │
  └── before_agent_start 触发（自动召回）
          │
          ▼
      emb.embed(用户消息) → hybridSearch() → 注入相关记忆到上下文
```

### 搜索流程

```
用户查询
    │
    ├─► 向量搜索（cosine distance，pgvector）
    │     1 - (embedding <=> query_vector) → 相似度分数
    │
    ├─► 全文搜索（tsvector + GIN 索引）
    │     ts_rank(tsv, query) → 归一化到 0-1
    │
    └─► 加权合并
          score = vectorWeight * vectorScore + textWeight * textScore
          │
          ├─► 时间衰减（可选，从文件路径解析日期）
          │     score *= exp(-λ × ageDays)
          │
          ├─► MMR 去重（可选，Jaccard 相似度）
          │
          └─► 过滤 minScore → 返回 top-N 结果
```

### 数据库 Schema

```
meta                     # 版本管理
  ├─ key (TEXT PK)
  └─ value (TEXT)

memory_files             # 文件记录
  ├─ id (SERIAL PK)
  ├─ path (TEXT)         # 相对路径，如 "memory/2026-04-10-api-design.md"
  ├─ source (TEXT)       # "memory"
  ├─ hash (TEXT)         # 文件内容 SHA-256
  ├─ mtime / size
  └─ UNIQUE(agent_id, path, source)

memory_chunks            # 分块 + 向量
  ├─ id (SERIAL PK)
  ├─ file_id (FK → memory_files)
  ├─ path (TEXT)         # 与文件对应
  ├─ start_line / end_line  # 在源文件中的行号
  ├─ hash (TEXT)         # 块内容 SHA-256
  ├─ text (TEXT)         # 原文
  ├─ embedding (vector)  # 向量，维度由配置决定
  ├─ tsv (tsvector)      # 自动生成的全文索引列
  └─ model / agent_id / updated_at

embedding_cache          # 向量缓存（避免重复计算）
  └─ UNIQUE(provider, model, hash)

向量索引（自动选择最佳可用方案）:
  1. pgvectorscale DiskANN（推荐，高性能）
  2. pgvector HNSW（次选）
  3. 暴力扫描（兜底）
```

---

## 环境要求

### 必需

| 组件 | 版本要求 | 说明 |
|------|----------|------|
| PostgreSQL | >= 15 | 数据库 |
| pgvector 扩展 | >= 0.7.0 | 向量存储和搜索 |
| OpenAI 兼容 API | - | 用于生成 embedding 和 LLM 摘要 |

### 可选

| 组件 | 说明 |
|------|------|
| pgvectorscale | 高性能 DiskANN 向量索引（没有则降级为 HNSW 或暴力搜索） |

---

## 环境配置

### 1. 安装 PostgreSQL

**Windows:**
```bash
# 下载安装 PostgreSQL 15+
# https://www.enterprisedb.com/downloads/postgres-postgresql-downloads

# 或使用 scoop
scoop install postgresql
```

**Linux (Ubuntu/Debian):**
```bash
sudo apt install postgresql-15 postgresql-server-dev-15
sudo systemctl enable postgresql
sudo systemctl start postgresql
```

**Docker:**
```bash
docker run -d \
  --name openclaw-pg \
  -e POSTGRES_USER=openclaw \
  -e POSTGRES_PASSWORD=openclaw \
  -e POSTGRES_DB=openclaw \
  -p 5432:5432 \
  pgvector/pgvector:pg17
```

### 2. 安装 pgvector 扩展

**从源码编译（Linux）:**
```bash
git clone --branch v0.8.0 https://github.com/pgvector/pgvector.git
cd pgvector
make
sudo make install
```

**Windows 预编译:**

从 [pgvector Releases](https://github.com/pgvector/pgvector/releases) 下载对应 PostgreSQL 版本的 DLL，将文件放到：

```
lib/postgresql/vector.dll          → PostgreSQL 的 lib 目录
share/extension/vector*.sql        → PostgreSQL 的 share/extension 目录
share/extension/vector*.control    → 同上
```

**验证安装:**
```sql
-- 连接到 PostgreSQL 后执行
CREATE EXTENSION vector;
SELECT extversion FROM pg_extension WHERE extname = 'vector';
-- 应返回版本号，如 "0.8.0"
```

### 3. 安装 pgvectorscale（可选，推荐）

```bash
# 从源码编译
git clone https://github.com/timescale/pgvectorscale.git
cd pgvectorscale
make
sudo make install
```

```sql
CREATE EXTENSION vectorscale;
```

> 如果不安装，插件会自动降级使用 pgvector 的 HNSW 索引。

### 4. 创建数据库和用户

```sql
-- 以 postgres 超级用户执行
CREATE USER openclaw WITH PASSWORD 'your_password';
CREATE DATABASE openclaw OWNER openclaw;
GRANT ALL PRIVILEGES ON DATABASE openclaw TO openclaw;

-- 连接到 openclaw 数据库
\c openclaw
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS vectorscale;  -- 可选
```

---

## 插件配置

在 `~/.openclaw/openclaw.json` 中添加：

```json
{
  "plugins": {
    "memory-pgvector": {
      "enabled": true,
      "config": {
        "connection": {
          "host": "localhost",
          "port": 5432,
          "database": "openclaw",
          "user": "openclaw",
          "password": "${PG_PASSWORD}"
        },
        "embedding": {
          "apiKey": "${OPENAI_API_KEY}",
          "model": "text-embedding-3-small",
          "baseUrl": "https://api.openai.com/v1"
        },
        "summary": {
          "model": "glm-4-flash",
          "maxTokens": 500,
          "enabled": true
        },
        "autoCapture": true,
        "autoRecall": true,
        "sync": {
          "watch": true,
          "chunkTokens": 96,
          "chunkOverlap": 20
        },
        "search": {
          "hybrid": true,
          "vectorWeight": 0.7,
          "textWeight": 0.3,
          "maxResults": 20,
          "mmrEnabled": false,
          "temporalDecayEnabled": false,
          "temporalDecayHalfLifeDays": 30
        }
      }
    }
  }
}
```

### 配置项详解

#### connection — 数据库连接

| 字段 | 默认值 | 说明 |
|------|--------|------|
| `host` | 必填 | PostgreSQL 主机 |
| `port` | `5432` | 端口 |
| `database` | 必填 | 数据库名 |
| `user` | 必填 | 用户名 |
| `password` | `""` | 密码，支持 `${ENV_VAR}` 环境变量 |
| `ssl` | `false` | 是否启用 SSL |
| `schema` | `"public"` | PG schema |
| `poolMax` | `10` | 连接池最大连接数 |
| `poolIdleTimeoutMs` | `30000` | 空闲连接超时（毫秒） |

#### embedding — 向量化配置

| 字段 | 默认值 | 说明 |
|------|--------|------|
| `apiKey` | 必填 | OpenAI 兼容 API Key，支持 `${ENV_VAR}` |
| `model` | `"text-embedding-3-small"` | embedding 模型 |
| `baseUrl` | 可选 | API 基础 URL（支持自定义兼容服务） |
| `dimensions` | 自动检测 | 向量维度（已知模型自动推断） |

#### summary — LLM 摘要配置

| 字段 | 默认值 | 说明 |
|------|--------|------|
| `model` | `"glm-4-flash"` | 用于生成摘要和文件名 slug 的模型 |
| `maxTokens` | `500` | 摘要最大 token 数 |
| `enabled` | `true`（autoCapture=true 时） | 是否启用 LLM 摘要 |

> `summary` 复用 `embedding` 的 `apiKey` 和 `baseUrl`，只需指定模型名。

#### 搜索配置

| 字段 | 默认值 | 说明 |
|------|--------|------|
| `hybrid` | `true` | 是否启用混合搜索（向量 + 全文） |
| `vectorWeight` | `0.7` | 向量搜索权重 |
| `textWeight` | `0.3` | 全文搜索权重 |
| `maxResults` | `20` | 最大返回结果数 |
| `mmrEnabled` | `false` | MMR 去重 |
| `mmrLambda` | `0.7` | MMR 相关性 vs 多样性权重 |
| `temporalDecayEnabled` | `false` | 时间衰减（旧记忆降权） |
| `temporalDecayHalfLifeDays` | `30` | 衰减半衰期（天） |

#### 同步配置

| 字段 | 默认值 | 说明 |
|------|--------|------|
| `watch` | `true` | 是否监控文件变化自动同步 |
| `debounceMs` | `5000` | 文件变更防抖间隔（毫秒） |
| `chunkTokens` | `96` | 每个 chunk 的 token 数 |
| `chunkOverlap` | `20` | chunk 之间的重叠 token 数 |

---

## 文件结构

```
extensions/memory-pgvector/
├── config.ts              # 类型定义、配置解析、默认值
├── embedding-bridge.ts    # OpenAI 兼容 embedding 客户端，支持批量（自动分批≤64）
├── summary-bridge.ts      # LLM 摘要生成器（summarize + generateSlug）
├── pg-manager.ts          # PostgreSQL 连接池管理、事务、生命周期
├── pg-schema.ts           # Schema 创建、向量索引（DiskANN → HNSW → 暴力）
├── pg-search.ts           # 混合搜索：向量 + 全文 + MMR + 时间衰减
├── pg-sync.ts             # 文件发现、Markdown 分块、增量同步
├── index.ts               # 插件入口：工具注册、生命周期钩子、CLI 命令
├── utils.ts               # SHA-256 哈希、SQL 标识符转义
├── openclaw.plugin.json   # 插件清单和配置 Schema
└── package.json           # 依赖：pg、openai、@sinclair/typebox
```

---

## 使用示例

### 自动捕获（无需操作）

正常聊天即可。对话结束时或 token 溢出压缩前，插件会自动：
1. 调用 LLM 生成摘要
2. 保存到 `~/.openclaw/workspace/memory/YYYY-MM-DD-slug.md`
3. 分块向量化后写入 PG

### 手动存储

在对话中说类似"记住这个"或直接调用 `memory_store` 工具。

### 搜索记忆

```bash
# CLI
openclaw pgmem search "之前讨论的数据库配置"

# 或在对话中直接问，auto-recall 会自动注入相关记忆
```

### 查看数据库

```sql
-- 查看最近存储的记忆
SELECT path, start_line, end_line, LEFT(text, 100) as preview
FROM memory_chunks
ORDER BY id DESC LIMIT 10;

-- 查看统计
SELECT
  (SELECT COUNT(*) FROM memory_files) as files,
  (SELECT COUNT(*) FROM memory_chunks) as chunks;

-- 查看向量索引类型
SELECT indexname, indexdef FROM pg_indexes
WHERE tablename = 'memory_chunks' AND indexname = 'idx_chunks_embedding';
```

---

## 与 session-memory 的关系

OpenClaw 内置的 `session-memory` hook 在 `/new` `/reset` 时将原始对话写入 MD 文件。如果你启用了 `memory-pgvector` 的 `autoCapture`，建议关闭 `session-memory` 避免冲突：

```json
{
  "hooks": {
    "internal": {
      "entries": {
        "session-memory": { "enabled": false }
      }
    }
  }
}
```

---

## 常见问题

### 初始化报错 `input数组最大不得超过64条`

`embedBatch` 会自动分批（每批 ≤ 64），此问题已在最新版本修复。

### 搜索不到结果

1. 确认 `autoCapture: true` 且已发生过对话
2. 检查 `memory/` 目录下是否有生成的 MD 文件
3. 用 SQL 检查 `memory_chunks` 表是否有数据
4. 降低 `minScore` 阈值（默认 0）

### 向量索引创建失败

检查 pgvector 和 pgvectorscale 是否正确安装。没有向量索引时搜索仍可工作（暴力扫描），但数据量大时性能会下降。

### ZAI API 兼容

`embedding.baseUrl` 和 `summary` 复用同一个 API Key 和 Base URL。ZAI API（如智谱）兼容 OpenAI 接口，配置 `baseUrl` 即可。
