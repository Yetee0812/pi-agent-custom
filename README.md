# pi-agent-custom

> 本地 / 私有化单机部署的通用 Agent 后端底座（Headless Agent Runtime）、双引擎家庭长期记忆系统与前后端分离工作台。  
> **脑手分离 · 懒加载 Docker 沙箱 · 单文件 SQLite WAL 断点续跑 · 双引擎长期记忆（SQLite + Graphiti/FalkorDB）· REST + SSE 事件流 · `assistant-ui` + Cytoscape.js 工作台**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.19-brightgreen)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-blue)](https://www.typescriptlang.org/)
[![Python](https://img.shields.io/badge/Python-3.12-3776AB)](https://www.python.org/)
[![Docker](https://img.shields.io/badge/Docker-Sandbox-2496ED)](https://www.docker.com/)

---

## 核心设计亮点

- **脑手分离（Brain / Hand Decoupling）**：决策内核（Node.js + `@earendil-works/pi-durable` + `@earendil-works/pi-ai`）与执行环境（Docker 容器 + Go 静态二进制 `tool-server`）彻底解耦，各自独立演进与管理生命周期。
- **毫秒级建会话 & 工具触发式懒加载**：`POST /v1/sessions` 仅落库与建目录，**0 容器启动**；纯对话和 Brain 内置工具全程不启容器；仅首次调用沙箱工具时通过 Singleflight 合并并发拉起隔离容器。
- **跨平台零网络通信**：Go 静态二进制 `tool-server`（无 libc 依赖，支持 `linux/amd64` 与 `linux/arm64`）以只读方式挂载进任意镜像，统一通过 `docker exec -i tool-server bridge` 的 stdio JSON-RPC 通信，**在默认 `networking: none` 断网模式下 macOS 与 Linux 无缝运行**。
- **存算分离 & 两级闲时回收**：默认闲置 60s 执行 `docker pause`，15 分钟执行 `docker rm -f`，同时 `/workspace` 与 `/home/agent` 持久保留在宿主机目录；服务崩溃重启后自动 `resume()` 恢复未完成推理、接管活跃容器并清理孤儿容器。
- **双引擎长期记忆系统 v2（SQLite 权威账本 + Graphiti/FalkorDB 知识图谱）**：
  - **层 1 · 主 Agent 对话内自主写入（白天 0 后台空闲蒸馏）**：默认挂载全部 7 个零容器 `memory_*` 工具（`memory_recall`、`memory_member_dossier`、`memory_metrics_query`、`memory_reminders_list`、`memory_remember`、`memory_propose`、`memory_export_markdown`）与 KV-Cache 友好的 `family_context` 注入段；L0 日常偏好直通图谱支持一键撤回，L1 医疗/红线/资产/指标/提醒走人工确认卡与服务端指纹防重（自动拦截 `pending` 重复项与 90 天冷却期内的 `rejected` 已拒项）。
  - **层 2 · 关键节点 Scribe 后台小 Agent**：上下文压缩（双分支零阻塞）、归档前、删除前（可勾选跳过）及手动触发时，向 SQLite `memory_scribe_jobs` 持久化入队区间 `[from..to]`；由 0 容器后台小 Agent 通过 `conv.entries()` 读取原始未压缩历史、经 0-Token 预筛后先查后写（Mem0 Retrieve-before-Write）。
  - **层 3 · Dreaming 离线睡眠巩固**：每日本地 03:00 定时触发（支持休眠唤醒补跑与 SQLite 心跳单飞锁），执行 Step 0 未整理静默会话兜底、L0 跨会话去重合并（`merged_into_id` 保留撤回链）、过期临时状态衰减、`core_summary` 保鲜以及 SQL 确定性异常指标趋势预警。
  - **事务出箱（Transactional Outbox）**：SQLite 写盘与 `memory_sync_outbox` 同事务提交，后台 Worker 异步推给 `memory-service`（Graphiti + FalkorDB）并在离线/失败时指数退避重试；内置 FalkorDB 属性清洗防复杂类型报错。
- **上下文压缩与短期记忆硬化**：`beforeCompact` Hook 采用轻量模型生成结构化摘要，自动保留 `working_todos` 与 `.harness/artifacts/` 外置文件索引，同时异步入队 Scribe 沉淀长期记忆，零阻塞主对话。
- **三类工具混合编排 & 人工介入（HITL）**：
  - **Brain 零容器工具**：7 个 `memory_*` 工具、可插拔 `web_search`（Tavily / Brave / Exa / Serper / SearXNG / `custom_http` + 降级/缓存/限流）、`web_fetch`（DNS + IP SSRF 阻断 + HTML 转 Markdown）、`todo_write`、远程 HTTP MCP（支持 Vault AES-256-GCM 凭证注入）、`delegate_agent`（Coordinator 多 Agent 子线程协作）。
  - **Sandbox 容器工具**：`bash`、`read`、`write`、`edit`、`grep`、`glob`、`list_dir`、容器内 stdio MCP（发布 Agent 时缓存工具清单）、`run_skill`。
  - **Custom Tool & 高危审批门禁**：基于 `pi-durable` Signal 持久停车，重启后收到 `user.custom_tool_result` 或 `user.tool_confirmation` 依然可恢复推理。
  - **大输出外置**：`afterTool` Hook 超过阈值（默认 8KB / 200 行）时由 Brain 直接写入宿主机 `.harness/artifacts/<tool_call_id>.log`（不启动容器）。
- **前后端分离工作台（`web/`）**：基于 **React 19 + TypeScript + Vite + Tailwind CSS v4 + `@assistant-ui/react` + Cytoscape.js** 构建，提供流式对话、Thinking 折叠、Tool Call 卡片、高危审批与记忆确认卡、**家庭记忆中心（收件箱 / 成员档案与亲属关系 / 指标曲线 / 到期提醒 / Cytoscape.js 交互式知识图谱画布 / Dreaming 控制台）**、右侧 `/workspace` 宿主机文件浏览预览、沙箱模板与构建日志、Agent 版本管理以及全局用量/Vault 看板。

---

## 系统架构与核心流程图

### 1. 总体多服务系统架构

```mermaid
flowchart TB
    subgraph Web["前端工作台 web/ (React 19 + assistant-ui + Cytoscape.js + Nginx)"]
        UI["Chat Workbench / HITL Cards / Workspace Explorer"]
        MemUI["家庭记忆中心 (收件箱 / 档案 / 指标 / 知识图谱画布 / Dreaming 控制台)"]
    end

    subgraph Brain["Harness Server (Node.js / TypeScript)"]
        GW["Hono REST API + SSE Gateway (Bearer Auth / after_seq / Last-Event-ID)"]
        Core["pi-durable Runtime (单 Harness · 事务 Checkpoint · Signal · Compaction Hook)"]
        Proj["Event Projector (持久事件带 seq, 流式 delta 不落库)"]
        Model["Model Tier Router (pi-ai: lite / pro / max)"]
        MemEngine["Long-Term Memory Engine (7 Tools / Scribe Runner / Dreaming / Outbox Worker)"]
        Store[("单文件 SQLite WAL: pi_ 表 + 控制面表 + memory_* 账本 & 队列")]
    end

    subgraph MemSvc["长期记忆微服务 memory-service (Python 3.12 + FastAPI)"]
        Graphiti["Graphiti Core (实体抽取 / Embedding 消歧 / 双时间边 / 8 类家庭本体)"]
        Falkor[("FalkorDB 知识图谱数据库")]
    end

    subgraph Sandbox["Lazy Sandbox Gateway"]
        Builder["Environment Builder (image_hash 镜像缓存)"]
        Mgr["LazySandboxManager (Singleflight / Pause / Destroy / 孤儿回收)"]
    end

    subgraph Hand["Docker Sandbox (每活跃会话独立非 root 隔离容器)"]
        TS["Go tool-server (ro 挂载静态二进制: PTY / -pgid 清理 / pathguard)"]
        Vol[("持久化卷: /workspace & /home/agent")]
    end

    UI -- "Nginx 反代 /v1/* (proxy_buffering off)" --> GW
    MemUI -- "REST + SSE" --> GW
    GW <--> Core
    Core <--> Store
    Core --> Proj --> Store
    Core --> Model
    Core <--> MemEngine
    MemEngine <--> Store
    MemEngine -- "Outbox 异步同步 & 混合检索 (HTTP + Bearer)" --> Graphiti
    Graphiti <--> Falkor
    Core -- "Sandbox 工具 / stdio MCP" --> Mgr
    Mgr --> Builder
    Mgr -- "docker exec -i tool-server bridge (stdio JSON-RPC)" --> TS
    TS <--> Vol
```

### 2. 家庭长期记忆 v2 三层数据流

```mermaid
flowchart TB
    subgraph Layer1["层 1：主 Agent 对话内自主写入（白天 0 后台空闲蒸馏）"]
        MainAgent["主 Agent (可见原图/PDF + family_context 协议)"]
        MainAgent -- "日常偏好 / 琐事 (L0)" --> Remember["memory_remember<br/>幂等键 + 直通 Graphiti + 一键撤回"]
        MainAgent -- "医疗 / 指标 / 资产 / 提醒 (L1)" --> Propose["memory_propose<br/>服务端指纹防重 (拦截 pending / rejected)"]
    end

    subgraph Layer2["层 2：关键节点 Scribe 小 Agent（SQLite 持久化队列 · 0 容器）"]
        TriggerC["上下文压缩 (beforeCompact)"] --> Branch1["分支 1：工作记忆摘要<br/>(保留 working_todos & artifacts 索引)"]
        TriggerC --> JobQueue[("memory_scribe_jobs<br/>区间 [from..to] + UNIQUE 幂等")]
        Archive["归档会话 (archive)"] --> JobQueue
        Delete["删除会话 (delete, 默认勾选)"] --> JobQueue
        Manual["手动点击「提取记忆」"] --> JobQueue
        JobQueue --> PreFilter{"0-Token 预筛<br/>Agent 启用记忆 & 含新用户发言?"}
        PreFilter -- "是" --> ScribeLoop["Memory Scribe 小 Agent<br/>6 个零容器记忆工具 + 4 大领域 Skill<br/>conv.entries() 读原始历史 + 归属映射"]
    end

    subgraph Store["双引擎存储与事务出箱"]
        SQLite[("SQLite WAL 权威账本<br/>entities / facts / metrics / reminders / proposals")]
        Outbox["memory_sync_outbox Worker<br/>指数退避重试 + FalkorDB 属性清洗"]
        Graph[("Graphiti + FalkorDB 知识图谱")]
    end

    Remember --> SQLite
    Remember --> Graph
    Propose --> SQLite
    ScribeLoop --> SQLite
    ScribeLoop --> Graph
    SQLite -- "批准提案 / 撤回 L0" --> Outbox --> Graph

    subgraph Layer3["层 3：Dreaming 离线睡眠巩固（每日 03:00 + 休眠补跑 + 单飞锁）"]
        Dream0["Step 0：静默 idle 会话兜底<br/>入队 memory_scribe_jobs"]
        Dream1["Step 1–3：Mem0 式全库巩固<br/>• L0 合并 (merged_into_id) & 临时衰减<br/>• core_summary 保鲜<br/>• 异常指标趋势预警 & 规律归纳"]
        Dream0 --> JobQueue
        Dream0 --> Dream1
        Dream1 <--> SQLite
        Dream1 <--> Graph
        Dream1 -- "审计报告" --> Audit["memory_dreaming_runs"]
        Dream1 -- "L1 洞察 / 复查提醒 (origin=dreaming)" --> Propose
    end
```

---

## 核心业务时序图

### 1. 对话执行、懒加载沙箱、人工审批与 Outbox 入图时序

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户 (Web UI)
    participant GW as Harness API / SSE
    participant Core as pi-durable Runtime
    participant LLM as 主模型 (pi-ai)
    participant Sandbox as LazySandbox + tool-server
    participant DB as SQLite WAL
    participant Outbox as Outbox Worker
    participant Graphiti as memory-service (Graphiti/FalkorDB)

    User->>GW: POST /v1/sessions/:id/events (user.message + 附件 file_id)
    GW->>Core: conv.submit(input)
    GW-->>User: 202 Accepted (SSE 流持续推送事件)

    Core->>DB: 加载 family_context (成员/红线/近期提醒)
    Core->>LLM: 发起推理 (含 7 个 memory_* + 沙箱工具)

    opt 零容器 Brain 记忆工具调用 (0 容器启动)
        LLM-->>Core: toolCall: memory_recall / memory_remember / memory_propose
        Core->>DB: 检索 FTS5/账本 或 写入 L0/L1 提案 (指纹去重 + toolCallId 幂等)
        Core->>Graphiti: memory_recall 混合检索 / L0 直写 (离线自动降级走 Outbox)
        Core-->>User: SSE 推送 memory.auto_saved / memory.proposals_created
    end

    opt 首次调用沙箱工具 (懒加载容器)
        LLM-->>Core: toolCall: bash / read / write / edit
        Core->>Sandbox: Singleflight 确保容器就绪 (docker run / unpause)
        Core->>Sandbox: docker exec -i tool-server bridge (stdio JSON-RPC)
        Sandbox-->>Core: 执行结果 (超大输出由 Brain 外置到 .harness/artifacts/)
    end

    LLM-->>Core: 最终自然语言回复
    Core-->>User: SSE 推送 agent.message & session.status_idle (0 后台空闲蒸馏)

    opt 用户审核 L1 记忆确认卡
        User->>GW: POST /v1/memory/proposals/batch-resolve (approve)
        GW->>DB: 单事务写入正式表 (facts/metrics/reminders) + 写 memory_sync_outbox
        GW-->>User: 200 OK (秒级返回，不阻塞)
        Outbox->>Graphiti: 后台异步 POST /v1/episodes (LLM 实体/边抽取 + Embedding 消歧)
        Graphiti-->>Outbox: 200 OK (落盘 FalkorDB，前端 Cytoscape 画布刷新可见)
    end
```

### 2. 上下文压缩双分支 + Scribe 后台收尾时序

```mermaid
sequenceDiagram
    autonumber
    participant Core as pi-durable CompactionTask
    participant Hook as beforeCompact Hook
    participant LiteLLM as 轻量摘要模型
    participant DB as SQLite (memory_scribe_jobs)
    participant Scribe as MemoryScribeRunner (0 容器)
    participant UI as 全局记忆收件箱 (Web UI)

    Core->>Hook: beforeCompact(entries, messages, firstKept)

    par 分支 2：持久化入队 (< 10ms，零阻塞)
        Hook->>DB: 计算 maxCompactedEntryId (< firstKept, 排除旧摘要 head)
        Hook->>DB: INSERT OR IGNORE memory_scribe_jobs [cursor+1 .. maxCompactedEntryId]
        Hook--)Scribe: 异步唤醒 MemoryScribeRunner (不 await)
    and 分支 1：工作记忆压缩摘要
        Hook->>LiteLLM: 生成结构化摘要 (注入 working_todos + .harness/artifacts/ 索引)
        LiteLLM-->>Hook: 返回摘要文本
        Hook-->>Core: { kind: "summary", summary } (主对话快速恢复)
    end

    Note over Scribe: 后台按单会话串行 + 全局并发上限消费队列
    Scribe->>DB: conv.entries(minEntryId..maxEntryId) 读取完整原始历史
    Scribe->>Scribe: 0-Token 预筛 (Agent 启用记忆? 含有效用户发言? 主 Agent 未全写?)
    opt 通过预筛
        Scribe->>DB: 创建后台 ownerless 对话并记录 scribe_conversation_id → origin_session_id
        Scribe->>Scribe: 加载 4 大领域 Skill + 6 个记忆工具，先查 dossier/recall 再分批写入
        Scribe->>DB: 写入提案/自动日志 (origin='scribe'，走指纹防重) & 推进游标
        Scribe-->>UI: 推送新提案到会话卡片或全局收件箱 (原会话已删时不写孤儿 events)
    end
```

---

## 快速开始

### 方式一：Docker Compose 一键部署（推荐）

前提：本机已安装并启动 Docker（包含 Docker Compose v2）。

```bash
git clone https://github.com/Yetee0812/pi-agent-custom.git
cd pi-agent-custom

# 1. 配置模型与长期记忆环境变量（默认 DeepSeek，亦支持 OpenAI / Anthropic / Google / 自定义兼容网关）
cp .env.example .env
# 编辑 .env 填入 DEEPSEEK_API_KEY；若启用长期记忆图谱，设置 HARNESS_MEMORY_ENABLED=true 及 Embedding/Graphiti Key

# 2. 交叉编译 Go tool-server 静态二进制（通过 Docker 编译，无需本机安装 Go）
npm run build:tool-server

# 3. 构建并启动全部服务容器（falkordb + memory-service + harness + web）
docker compose up -d --build
```

启动完成后：
- **前端工作台**：http://127.0.0.1:3000
- **后端 REST / SSE API**：http://127.0.0.1:8787
- **记忆图谱微服务（内部/本机）**：http://127.0.0.1:8100
- **首次登录 API Key**：启动时自动生成并以 `0600` 权限写入 `./data/config.json` 的 `server.api_key` 字段，打开前端后填入即可连接。

### 方式二：本地源码开发

前提：Node.js >= 22.19（使用内置 `node:sqlite`）、Docker、可选 Python 3.12 + `uv`。

```bash
# 安装前后端依赖并编译 Go tool-server
npm run install:all
npm run build:tool-server

# 启动后端（默认监听 127.0.0.1:8787）
export DEEPSEEK_API_KEY="your-api-key"
npm run dev:harness

# 另开终端启动前端热更新（监听 127.0.0.1:5173，自动代理 /v1/* 到 8787）
npm run dev:web

# （可选）另开终端启动 Python 记忆微服务（监听 127.0.0.1:8100）
npm run dev:memory
```

也可使用内置的最小开发者 CLI 直接测试：

```bash
npm run cli -- --prompt "列出 /workspace 下的文件"
npm run cli -- --interactive
```

---

## 配置说明

### 1. 环境变量（`.env`）

参考 [.env.example](./.env.example)：

| 变量 | 说明 |
| --- | --- |
| `HARNESS_API_KEY` | 可选，留空则首次启动自动生成写入 `./data/config.json` |
| `HARNESS_PORT` / `HARNESS_WEB_PORT` | 宿主机监听端口（默认后端 `8787`、前端 `3000`，仅绑定 `127.0.0.1`） |
| `DEEPSEEK_API_KEY` | DeepSeek API Key |
| `DEEPSEEK_BASE_URL` | 可选，自定义 OpenAI 兼容网关地址 |
| `DEEPSEEK_MODEL_ID` | 可选，网关侧模型 ID（官方默认 `deepseek-flash`，常见网关为 `deepseek-v4.1-flash`） |
| `HARNESS_MEMORY_ENABLED` | 是否开启长期记忆系统（默认 `false`，Docker Compose 启用图谱需设为 `true`） |
| `MEMORY_SERVICE_PORT` / `MEMORY_SERVICE_TOKEN` | 记忆微服务端口（默认 `8100`）与内部鉴权 Token |
| `FALKORDB_PASSWORD` / `FALKORDB_DATABASE` | FalkorDB 密码与图库名（默认 `family_main`） |
| `GRAPHITI_LLM_*` / `GRAPHITI_EMBEDDING_*` | Graphiti 建图所用的 LLM 与 Embedding 模型配置（默认复用 `DEEPSEEK_*` / `OPENAI_API_KEY`） |
| `TAVILY_API_KEY` / `BRAVE_API_KEY` / `EXA_API_KEY` / `SERPER_API_KEY` | 可选，`web_search` 搜索引擎凭证 |

### 2. 运行时主配置（`./data/config.json`）

Schema 定义见 [harness/src/config/schema.ts](./harness/src/config/schema.ts)，支持配置：
- `models`：默认 Provider/Model、分档思考深度映射（`lite`/`pro`/`max`）
- `compaction`：分层压缩软上限（默认 `200000` tokens、`window_ratio_cap: 0.8`、`keep_recent_tokens: 24000`，支持 `per_model` 覆盖与轻量摘要模型配置）
- `memory`：长期记忆总开关、`request_timeout_ms`（默认 `90000`ms）、`scribe_on_compact` / `scribe_on_archive` / `scribe_model_tier` / `scribe_max_turns`、`rejected_cooldown_days`（默认 90 天）、`auto_commit_l0`、`dreaming_enabled` / `dreaming_hour_local`（默认 `3` 点） / `dreaming_model_tier`
- `sandbox`：`idle_pause_sec`（60s）、`idle_destroy_sec`（900s）、`max_running_sandboxes`（10）、默认资源配额
- `offloading`：超大工具输出外置阈值（默认 8KB / 200 行）
- `tools.web_search` / `tools.web_fetch`：搜索引擎多 Provider 注册、降级链、缓存 TTL、单会话限流与 SSRF 私网白名单

---

## 核心 API 概览

所有 `/v1/*` 接口均需携带 `Authorization: Bearer <HARNESS_API_KEY>`。

| 模块 | 端点 | 说明 |
| --- | --- | --- |
| **Environments** | `POST/GET /v1/environments`、`GET /v1/environments/:id`、`POST /v1/environments/:id/versions`、`POST /v1/environments/:id/build`、`GET /v1/environments/:id/builds/:build_id/logs`、`POST /v1/environments/:id/archive` | 沙箱模板版本管理、预构建与构建日志 |
| **Agents** | `POST/GET /v1/agents`、`GET /v1/agents/:id`、`POST /v1/agents/:id/versions` | 不可变 Agent 版本管理、工具校验与 MCP 清单缓存 |
| **Tool Providers** | `GET /v1/tools/providers` | 查询底座已启用的内置工具（含 7 个 `memory_*` 工具）与搜索 Provider |
| **Files** | `POST /v1/files`、`GET /v1/files/:id`、`DELETE /v1/files/:id` | 文件上传托管（支持多会话挂载与体检报告/保单原件溯源） |
| **Vaults** | `POST /v1/vaults`、`POST /v1/vaults/:id/credentials` | AES-256-GCM 凭证保险箱（只写不回显） |
| **Sessions** | `POST/GET /v1/sessions`、`GET /v1/sessions/:id`、`POST /v1/sessions/:id/compact`、`POST /v1/sessions/:id/archive?flush_memory=true\|false`、`DELETE /v1/sessions/:id?flush_memory=true\|false` | 毫秒级会话创建、手动压缩、归档与删除前 Scribe 收尾 |
| **Workspace** | `GET /v1/sessions/:id/workspace/tree`、`GET /v1/sessions/:id/workspace/content` | 宿主机侧工作区目录浏览与安全下载（默认隐藏 `.harness/`） |
| **Events & SSE** | `POST /v1/sessions/:id/events`、`GET /v1/sessions/:id/events`、`GET /v1/sessions/:id/events/stream` | 上行事件（`user.message`/`interrupt`/`custom_tool_result`/`tool_confirmation`）与 `after_seq`/`Last-Event-ID` SSE 断线续传 |
| **Long-Term Memory** | `GET /v1/memory/overview`、`GET/POST /v1/memory/entities`、`GET /v1/memory/entities/:id/dossier`、`GET/POST /v1/memory/metrics`、`GET/POST/PATCH /v1/memory/reminders`、`GET /v1/memory/proposals`、`POST /v1/memory/proposals/:id/resolve`、`POST /v1/memory/proposals/batch-resolve`、`GET /v1/memory/auto-logs`、`POST /v1/memory/auto-logs/:id/revert` | 家庭档案、双时间事实、指标趋势、到期提醒、确认卡审批与 L0 一键撤回 |
| **Scribe / Dreaming / Graph** | `POST /v1/sessions/:id/scribe`（兼容 `/distill`）、`POST /v1/memory/dreaming/run`、`GET /v1/memory/dreaming/runs`、`GET /v1/memory/graph/overview`、`GET /v1/memory/export/:entity_id`、`POST /v1/memory/admin/rebuild` | 手动 Scribe 提取、Dreaming 睡眠巩固、Cytoscape 图谱数据、Markdown 导出与图谱灾备重建 |
| **Usage** | `GET /v1/usage` | 全局分模型与工具（含 `memory.scribe` / `compaction.summary`）Token 与估算费用统计 |

---

## 目录结构

```text
.
├── harness/                  # 主后端 Brain（Node.js + TypeScript + Hono + SQLite WAL）
│   ├── src/
│   │   ├── config/           # config.json Schema 与自动初始化（0600 权限）
│   │   ├── store/            # 单 SQLite WAL 数据库、控制面与记忆 Repository、Vault AES-256-GCM
│   │   ├── models/           # pi-ai 模型分档路由、DeepSeek-V4.1-Flash、Compaction 策略
│   │   ├── memory/           # context-section / scribe-agent / dreaming / outbox / client / exporter
│   │   ├── sandbox/          # Docker CLI、EnvironmentBuilder、JSON-RPC Bridge、LazySandboxManager
│   │   ├── tools/            # family-memory (7 Tools)、web_search/web_fetch/todo_write、沙箱工具、Custom Tool、Hooks、MCP、Skills、Coordinator
│   │   ├── runtime/          # EventBus、EventProjector、compaction-hook、宿主机工作区安全浏览、HarnessRuntimeService
│   │   ├── server/           # Hono REST API 与 SSE 断线重连网关
│   │   └── cli/              # 服务端入口与开发者验证 CLI
│   ├── test/                 # unit / integration / e2e 测试套件
│   ├── package.json          # 主后端独立依赖与脚本
│   └── Dockerfile            # 后端多阶段构建（Go + TS + Node 24 Alpine + docker-cli + skills）
├── web/                      # 前端工作台（React 19 + TypeScript + Vite + Tailwind v4 + assistant-ui + Cytoscape.js）
│   ├── src/api/              # REST 客户端与 fetch SSE 断线续传封装
│   ├── src/store/            # Zustand 高频流式状态管理
│   ├── src/components/       # 对话工作台、HITL 卡片、MemoryHubPage、KnowledgeGraphCanvas、MemoryProposalCard、MetricsChart、控制面管理页
│   ├── Dockerfile            # 前端多阶段构建（Nginx）
│   └── nginx.conf            # SPA 回退 + SSE 零缓冲反代
├── memory-service/           # 长期记忆微服务（Python 3.12 + FastAPI + graphiti-core[falkordb]）
│   ├── app/                  # 配置、8 类家庭领域 Pydantic 本体、Graphiti 客户端（含 FalkorDB 属性清洗）与内部 REST 接口
│   ├── tests/                # pytest 单元测试
│   ├── pyproject.toml        # Python 独立依赖定义
│   └── Dockerfile            # Python 3.12 非 root 运行镜像
├── tool-server/              # Go 静态二进制源码（daemon + bridge、PTY、-pgid 清理、pathguard）
├── skills/                   # 4 大领域 Skill 模板（family-health / assets / kids / home）
├── docs/plans/               # 架构演进设计方案文档
├── scripts/
│   └── build-tool-server.sh  # Docker 交叉编译 linux/amd64 & linux/arm64 静态二进制
├── data/                     # 统一持久化数据目录（harness.sqlite / workspaces / files / falkordb）
├── package.json              # 根编排脚本入口（转发到 harness / web / memory-service）
└── docker-compose.yml        # 多服务容器编排（falkordb / memory-service / harness / web）
```

---

## 测试与验证

```bash
# 前后端全量类型检查
npm run typecheck:all

# 主后端编译与全套测试（含单元测试、v2 记忆集成测试、Runtime API 集成测试与真实 Docker E2E 测试）
npm run build:harness
npm run test:harness

# 前端生产构建
npm run build:web

# 记忆微服务单元测试
npm run test:memory
```

---

## 安全基线

- 服务默认仅绑定 `127.0.0.1` + Bearer API Key 鉴权；`config.json` 与 `.env` 均保持 `0600` 权限且被 `.gitignore` 忽略。
- 所有沙箱容器强制 `--init`、`--cap-drop=ALL`、`--security-opt=no-new-privileges`、非 root 运行（`uid=1000` 或宿主机非零 UID），**禁止挂载 `docker.sock` 与宿主机敏感目录**，默认 `networking: none`。
- `tool-server` 与宿主机工作区下载接口均在解析符号链接后校验路径边界，防止路径穿越逃逸；`web_fetch` 在 Brain 侧解析 DNS 并阻断私网/回环/元数据 IP，防 SSRF。
- 长期记忆高危红线（医疗健康、保单资产、成员变更、指标预警）强制经由 L1 人工确认卡审核落库，证件/银行卡/保单号仅允许脱敏保留后 4 位。

---

## License

[MIT](./LICENSE) © [Yetee0812](https://github.com/Yetee0812)
