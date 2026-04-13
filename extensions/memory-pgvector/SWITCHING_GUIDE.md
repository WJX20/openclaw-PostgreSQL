# OpenClaw 记忆存储切换教程

## 概述

OpenClaw 使用**插件槽位（Plugin Slot）机制**管理记忆存储后端。通过 `plugins.slots.memory` 配置项，你可以在不同的记忆存储引擎之间切换，同一时刻只有一个记忆提供者处于活跃状态。

### 可用的记忆存储引擎

| 引擎 | ID | 存储方式 | 适用场景 |
|------|-----|---------|---------|
| **Memory Core** | `memory-core` | SQLite + 文件 | 轻量本地使用，零配置 |
| **LanceDB** | `memory-lancedb` | LanceDB 向量库 | 单机向量搜索，无需外部数据库 |
| **PG Vector** | `memory-pgvector` | PostgreSQL + pgvector | 生产环境，高并发，大规模数据 |

---

## 架构说明

```
openclaw.json
  └─ plugins.slots.memory = "memory-pgvector"   ← 切换这一行
       │
       ├─ "memory-core"      → SQLite 文件存储（默认）
       ├─ "memory-lancedb"   → LanceDB 向量存储
       └─ "memory-pgvector"  → PostgreSQL + pgvector
```

**核心规则：**
- `plugins.slots.memory` 指定激活的记忆引擎 ID
- 未被选中的记忆插件会自动禁用
- 所有记忆引擎提供统一的工具接口（`memory_recall` / `memory_store` / `memory_forget`）
- `hooks.internal.entries.session-memory` 与记忆引擎独立，负责会话归档

---

## 一、默认引擎：Memory Core

### 工作方式
- 使用 SQLite 存储记忆数据
- 读取 `MEMORY.md` 和 `memory/*.md` 文件
- 支持向量搜索和全文搜索的混合检索
- 无需任何外部服务

### 配置

```jsonc
// openclaw.json — 默认配置（无需手动设置）
{
  "plugins": {
    "slots": {
      "memory": "memory-core"     // 可省略，这是默认值
    }
  }
}
```

### 特点
- 零配置，开箱即用
- 数据存储在 `~/.openclaw/` 目录下
- 适合个人使用和小规模数据
- 不支持多实例共享

---

## 二、切换到 LanceDB

### 适用场景
- 需要向量语义搜索能力
- 不想搭建外部数据库
- 单机部署

### 前提条件
- OpenAI API Key（或兼容的 Embedding API）

### 配置步骤

**1. 安装依赖**

```bash
cd extensions/memory-lancedb
pnpm install
```

**2. 修改 `~/.openclaw/openclaw.json`**

```jsonc
{
  "plugins": {
    "load": {
      "paths": [
        "D:\\AI\\openclaw-2026.3.2\\openclaw\\extensions\\memory-lancedb"
      ]
    },
    "slots": {
      "memory": "memory-lancedb"         // ← 切换到 LanceDB
    },
    "entries": {
      "memory-lancedb": {
        "enabled": true,
        "config": {
          "embedding": {
            "apiKey": "${OPENAI_API_KEY}",    // OpenAI API Key
            "model": "text-embedding-3-small"
          },
          "dbPath": "~/.openclaw/memory/lancedb",
          "autoCapture": true,
          "autoRecall": true
        }
      }
    }
  }
}
```

**3. 设置环境变量**

```bash
# 方式 A：在 .env 文件中
echo 'OPENAI_API_KEY=sk-proj-...' >> ~/.openclaw/.env

# 方式 B：系统环境变量
export OPENAI_API_KEY="sk-proj-..."
```

**4. 重启 OpenClaw**

```bash
pnpm dev
```

### 验证

```bash
# OpenClaw CLI 中执行
memory search "测试查询"
```

---

## 三、切换到 PG Vector（PostgreSQL + pgvector）

### 适用场景
- 生产环境部署
- 多实例/多 Agent 共享记忆
- 需要高并发和大规模数据
- 需要混合搜索（向量 + 全文）

### 前提条件
- PostgreSQL 14+（推荐 15+）
- pgvector 扩展已安装
- Embedding API Key

### 配置步骤

**1. 安装 pgvector**

```bash
# 方式 A：下载 Windows 预编译版本
# 访问 https://github.com/andreiramani/pgvector_pgsql_windows/releases
# 下载对应 PostgreSQL 版本的 zip 文件

# 解压后复制文件：
#   lib/vector.dll       → C:\Program Files\PostgreSQL\15\lib\
#   share/extension/*    → C:\Program Files\PostgreSQL\15\share\extension\

# 方式 B：Linux (Ubuntu/Debian)
sudo apt install postgresql-15-pgvector
```

**2. 创建数据库并启用扩展**

```sql
-- 连接 PostgreSQL
psql -U postgres

-- 创建数据库
CREATE DATABASE openclaw;

-- 连接到数据库
\c openclaw

-- 启用 pgvector 扩展
CREATE EXTENSION IF NOT EXISTS vector;
```

**3. 安装插件依赖**

```bash
cd extensions/memory-pgvector
pnpm install
```

**4. 修改 `~/.openclaw/openclaw.json`**

```jsonc
{
  "plugins": {
    "load": {
      "paths": [
        "D:\\AI\\openclaw-2026.3.2\\openclaw\\extensions\\memory-pgvector"
      ]
    },
    "slots": {
      "memory": "memory-pgvector"         // ← 切换到 PG Vector
    },
    "entries": {
      "memory-pgvector": {
        "enabled": true,
        "config": {
          "connection": {
            "host": "localhost",
            "port": 5432,
            "database": "openclaw",
            "user": "postgres",
            "password": "${PG_PASSWORD}",
            "schema": "public"
          },
          "embedding": {
            "apiKey": "${OPENAI_API_KEY}",
            "model": "text-embedding-3-small"
          },
          "search": {
            "hybrid": true,
            "vectorWeight": 0.7,
            "textWeight": 0.3,
            "maxResults": 20
          },
          "autoCapture": true,
          "autoRecall": true
        }
      }
    }
  }
}
```

**5. 设置环境变量**

```bash
# 在 ~/.openclaw/.env 或系统环境变量中
export PG_PASSWORD="your-postgres-password"
export OPENAI_API_KEY="sk-proj-..."
```

**6. 重启 OpenClaw**

```bash
pnpm dev
```

### 验证

```bash
# 使用 CLI 命令
pgmem stats     # 查看数据库统计
pgmem sync      # 手动同步文件
pgmem search "测试查询"  # 搜索记忆
```

### 使用 ZAI（智谱）作为 Embedding 提供者

如果使用智谱 GLM 的 Embedding API，配置如下：

```jsonc
{
  "embedding": {
    "apiKey": "your-zai-api-key",
    "model": "embedding-3",
    "baseUrl": "https://open.bigmodel.cn/api/paas/v4",
    "dimensions": 2048
  }
}
```

> **注意：** ZAI `embedding-3` 模型输出 2048 维向量。OpenAI SDK v6 会自动添加
> `encoding_format: "base64"` 参数，这会导致维度解析异常。已在 embedding-bridge.ts
> 中通过显式设置 `encoding_format: "float"` 修复。

---

## 四、对比表

| 特性 | Memory Core | LanceDB | PG Vector |
|------|-------------|---------|-----------|
| **存储** | SQLite 文件 | LanceDB 文件 | PostgreSQL 数据库 |
| **向量搜索** | SQLite-vec | LanceDB IVF/PQ | pgvector HNSW/DiskANN |
| **全文搜索** | FTS5 | 无 | tsvector + GIN |
| **混合搜索** | 有 | 无 | 有（加权融合） |
| **外部依赖** | 无 | 无 | PostgreSQL + pgvector |
| **Embedding API** | 可选 | 必须 | 必须 |
| **多实例共享** | 不支持 | 不支持 | 支持 |
| **MMR 重排序** | 支持 | 不支持 | 支持 |
| **时间衰减** | 支持 | 不支持 | 支持 |
| **自动捕获** | 无 | 支持 | 支持 |
| **自动回忆** | 无 | 支持 | 支持 |
| **数据规模** | < 10万条 | < 100万条 | 无限制 |
| **CLI 命令** | `memory` | — | `pgmem` |

---

## 五、切换操作速查

### 从 Memory Core 切换到 PG Vector

```jsonc
// 只需修改 openclaw.json 中的 slots 和 entries
{
  "plugins": {
    "load": {
      "paths": [
        "D:\\AI\\openclaw-2026.3.2\\openclaw\\extensions\\memory-pgvector"
      ]
    },
    "slots": {
      "memory": "memory-pgvector"     // 改这一行
    },
    "entries": {
      "memory-pgvector": {            // 加这个配置块
        "enabled": true,
        "config": { /* ... */ }
      }
    }
  }
}
```

### 从 PG Vector 切回 Memory Core

```jsonc
{
  "plugins": {
    "slots": {
      "memory": "memory-core"         // 改这一行
    }
  }
  // 移除 memory-pgvector 的 paths 和 entries 即可
}
```

### 完全禁用记忆功能

```jsonc
{
  "plugins": {
    "slots": {
      "memory": null                   // 设为 null
    }
  }
}
```

---

## 六、数据迁移

### Memory Core → PG Vector

Memory Core 的记忆数据以 Markdown 文件存储在 workspace 目录下。切换到 PG Vector 后，插件会在启动时自动扫描并同步这些文件：

1. 切换配置到 `memory-pgvector`
2. 启动 OpenClaw，插件自动执行初始同步
3. `MEMORY.md` 和 `memory/*.md` 的内容会被分块、生成 Embedding、写入 PostgreSQL

同步范围：
- `MEMORY.md` — 主记忆文件
- `memory/*.md` — 记忆目录下所有 Markdown
- `memory/YYYY-MM-DD-*.md` — 每日会话记录

### PG Vector → Memory Core

PG Vector 中的数据不会自动回写到文件。需要手动处理：

1. 导出 PG 中的记忆数据：
   ```bash
   psql -U postgres -d openclaw -c \
     "COPY (SELECT text FROM memory_chunks ORDER BY path, start_line) TO STDOUT" \
     > /tmp/memories.txt
   ```
2. 手动整理到 `MEMORY.md` 或 `memory/` 目录
3. 切换配置到 `memory-core`

---

## 七、环境变量参考

| 变量 | 用途 | 用于 |
|------|------|------|
| `OPENAI_API_KEY` | OpenAI Embedding API | LanceDB / PG Vector |
| `PG_PASSWORD` | PostgreSQL 密码 | PG Vector |
| `PGHOST` | PostgreSQL 主机 | PG Vector（可选） |
| `PGPORT` | PostgreSQL 端口 | PG Vector（可选） |
| `ZAI_API_KEY` | 智谱 API Key | PG Vector（使用 ZAI 时） |

配置中可使用 `${VAR_NAME}` 语法引用环境变量：

```jsonc
{
  "password": "${PG_PASSWORD}",
  "apiKey": "${OPENAI_API_KEY}"
}
```

---

## 八、故障排查

### 插件未加载

```
[memory-pgvector] Could not create vector index
```
→ pgvector 扩展未安装，参考第三节步骤 1 安装

### Embedding 报错

```
Memory search error: Request failed with status code 401
```
→ API Key 无效或过期，检查 `embedding.apiKey` 配置

### 维度不匹配

```
error: expected 2048 dimensions, not 512
```
→ OpenAI SDK v6 的 base64 编码兼容问题，确认 `encoding_format: "float"` 已在 embedding-bridge.ts 中设置

### 连接失败

```
Memory search error: connect ECONNREFUSED 127.0.0.1:5432
```
→ PostgreSQL 未运行，执行 `pg_ctl start` 或检查服务状态

### 插件冲突

```
memory slot set to "memory-pgvector"
```
→ 正常日志，表示其他记忆插件因 slot 选择被自动禁用
