# pi-agent-custom

> 本地 / 私有化单机部署的通用 Agent 后端底座（Headless Agent Runtime）与前后端分离工作台。  
> **脑手分离 · 懒加载 Docker 沙箱 · 单文件 SQLite WAL 断点续跑 · REST + SSE 事件流 · `assistant-ui` 工作台**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.19-brightgreen)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-blue)](https://www.typescriptlang.org/)
[![Docker](https://img.shields.io/badge/Docker-Sandbox-2496ED)](https://www.docker.com/)

---

## 核心设计亮点

- **脑手分离（Brain / Hand Decoupling）**：决策内核（Node.js + `@earendil-works/pi-durable` + `@earendil-works/pi-ai`）与执行环境（Docker 容器 + Go 静态二进制 `tool-server`）彻底解耦，各自独立演进与管理生命周期。
- **毫秒级建会话 & 工具触发式懒加载**：`POST /v1/sessions` 仅落库与建目录，**0 容器启动**；纯对话和 Brain 内置工具全程不启容器；仅首次调用沙箱工具时通过 Singleflight 合并并发拉起隔离容器。
- **跨平台零网络通信**：Go 静态二进制 `tool-server`（无 libc 依赖，支持 `linux/amd64` 与 `linux/arm64`）以只读方式挂载进任意镜像，统一通过 `docker exec -i tool-server bridge` 的 stdio JSON-RPC 通信，**在默认 `networking: none` 断网模式下 macOS 与 Linux 无缝运行**。
- **存算分离 & 两级闲时回收**：默认闲置 60s 执行 `docker pause`，15 分钟执行 `docker rm -f`，同时 `/workspace` 与 `/home/agent` 持久保留在宿主机目录；服务崩溃重启后自动 `resume()` 恢复未完成推理、接管活跃容器并清理孤儿容器。
- **内容寻址沙箱模板（Environment）**：声明式支持 `apt` / `cargo` / `gem` / `go` / `npm` / `pip` 与 `init_script` 分层构建，`image_hash` 命中直接复用本地镜像缓存；环境变量运行时动态注入不重打镜像。
- **三类工具混合编排 & 人工介入（HITL）**：
  - **Brain 内置工具**：可插拔 `web_search`（Tavily / Brave / Exa / Serper / SearXNG / `custom_http` + 降级/缓存/限流）、`web_fetch`（DNS + IP SSRF 阻断 + HTML 转 Markdown）、`todo_write`、远程 HTTP MCP（支持 Vault AES-256-GCM 凭证注入）、`delegate_agent`（Coordinator 多 Agent 子线程协作）。
  - **Sandbox 容器工具**：`bash`、`read`、`write`、`edit`、`grep`、`glob`、`list_dir`、容器内 stdio MCP（发布 Agent 时缓存工具清单）、`run_skill`。
  - **Custom Tool & 高危审批门禁**：基于 `pi-durable` Signal 持久停车，重启后收到 `user.custom_tool_result` 或 `user.tool_confirmation` 依然可恢复推理。
  - **大输出外置**：`afterTool` Hook 超过阈值（默认 8KB / 200 行）时由 Brain 直接写入宿主机 `.harness/artifacts/<tool_call_id>.log`（不启动容器）。
- **前后端分离工作台（`web/`）**：基于 **React 19 + TypeScript + Vite + Tailwind CSS v4 + `@assistant-ui/react`** 构建，提供流式对话、Thinking 折叠、Tool Call 卡片、高危审批与 Custom Tool 回调表单、右侧 `/workspace` 宿主机文件浏览预览、沙箱模板与构建日志、Agent 版本管理以及全局用量/Vault 看板。

---

## 系统架构

```mermaid
flowchart TB
    subgraph Web["前端工作台 web/ (React 19 + assistant-ui + Nginx)"]
        UI["Chat Workbench / HITL Cards / Workspace Explorer / Control Plane"]
    end

    subgraph Brain["Harness Server (Node.js / TypeScript)"]
        GW["Hono REST API + SSE Gateway (Bearer Auth / after_seq / Last-Event-ID)"]
        Core["pi-durable Runtime (单 Harness, 事务化 Checkpoint & Signal)"]
        Proj["Event Projector (持久事件带 seq, 流式 delta 不落库)"]
        Model["Model Tier Router (pi-ai: DeepSeek-V4.1-Flash lite/pro/max)"]
        Store[("单文件 SQLite WAL: pi_ 表 + 控制面表")]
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
    GW <--> Core
    Core <--> Store
    Core --> Proj --> Store
    Core --> Model
    Core -- "Brain 工具 / Custom Tool / Remote MCP" --> Core
    Core -- "Sandbox 工具 / stdio MCP" --> Mgr
    Mgr --> Builder
    Mgr -- "docker exec -i tool-server bridge (stdio JSON-RPC)" --> TS
    TS <--> Vol
```

---

## 快速开始

### 方式一：Docker Compose 一键部署（推荐）

前提：本机已安装并启动 Docker（包含 Docker Compose v2）。

```bash
git clone https://github.com/Yetee0812/pi-agent-custom.git
cd pi-agent-custom

# 1. 配置模型 API Key（默认 DeepSeek-V4.1-Flash，亦支持 OpenAI / Anthropic / Google / 自定义兼容网关）
cp .env.example .env
# 编辑 .env 填入 DEEPSEEK_API_KEY（及可选的 DEEPSEEK_BASE_URL / DEEPSEEK_MODEL_ID）

# 2. 交叉编译 Go tool-server 静态二进制（通过 Docker 编译，无需本机安装 Go）
npm run build:tool-server

# 3. 构建并启动前后端容器
docker compose up -d --build
```

启动完成后：
- **前端工作台**：http://127.0.0.1:3000
- **后端 REST / SSE API**：http://127.0.0.1:8787
- **首次登录 API Key**：启动时自动生成并以 `0600` 权限写入 `./data/config.json` 的 `server.api_key` 字段，打开前端后填入即可连接。

### 方式二：本地源码开发

前提：Node.js >= 22.19（使用内置 `node:sqlite`）、Docker。

```bash
# 后端依赖与 Go tool-server 编译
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
| `TAVILY_API_KEY` / `BRAVE_API_KEY` / `EXA_API_KEY` / `SERPER_API_KEY` | 可选，`web_search` 搜索引擎凭证 |

### 2. 运行时主配置（`./data/config.json`）

Schema 定义见 [harness/src/config/schema.ts](./harness/src/config/schema.ts)，支持配置：
- `models`：默认 Provider/Model、分档思考深度映射（`lite`/`pro`/`max`）
- `compaction`：分层压缩软上限（默认 `200000` tokens、`window_ratio_cap: 0.8`、`keep_recent_tokens: 24000`，支持 `per_model` 覆盖）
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
| **Tool Providers** | `GET /v1/tools/providers` | 查询底座已启用的内置工具与搜索 Provider |
| **Files** | `POST /v1/files`、`GET /v1/files/:id`、`DELETE /v1/files/:id` | 文件上传托管（支持多会话挂载） |
| **Vaults** | `POST /v1/vaults`、`POST /v1/vaults/:id/credentials` | AES-256-GCM 凭证保险箱（只写不回显） |
| **Sessions** | `POST/GET /v1/sessions`、`GET /v1/sessions/:id`、`POST /v1/sessions/:id/archive`、`DELETE /v1/sessions/:id` | 毫秒级会话创建、归档与删除 |
| **Workspace** | `GET /v1/sessions/:id/workspace/tree`、`GET /v1/sessions/:id/workspace/content` | 宿主机侧工作区目录浏览与安全下载（默认隐藏 `.harness/`） |
| **Events & SSE** | `POST /v1/sessions/:id/events`、`GET /v1/sessions/:id/events`、`GET /v1/sessions/:id/events/stream` | 上行事件（`user.message`/`interrupt`/`custom_tool_result`/`tool_confirmation`）与 `after_seq`/`Last-Event-ID` SSE 断线续传 |
| **Usage** | `GET /v1/usage` | 全局分模型 Token 与估算费用统计 |

---

## 目录结构

```text
.
├── harness/                  # 主后端 Brain（Node.js + TypeScript + Hono + SQLite WAL）
│   ├── src/
│   │   ├── config/           # config.json Schema 与自动初始化（0600 权限）
│   │   ├── store/            # 单 SQLite WAL 数据库、控制面 Repository、Vault AES-256-GCM
│   │   ├── models/           # pi-ai 模型分档路由、DeepSeek-V4.1-Flash、Compaction 策略
│   │   ├── sandbox/          # Docker CLI、EnvironmentBuilder、JSON-RPC Bridge、LazySandboxManager
│   │   ├── tools/            # web_search/web_fetch/todo_write、扩展沙箱工具、Custom Tool、Hooks、MCP、Skills、Coordinator
│   │   ├── runtime/          # EventBus、EventProjector、宿主机工作区安全浏览、HarnessRuntimeService
│   │   ├── server/           # Hono REST API 与 SSE 断线重连网关
│   │   └── cli/              # 服务端入口与开发者验证 CLI
│   ├── test/                 # unit / integration / e2e 测试套件
│   ├── package.json          # 主后端独立依赖与脚本
│   └── Dockerfile            # 后端多阶段构建（Go + TS + Node 24 Alpine + docker-cli）
├── web/                      # 前端工作台（React 19 + TypeScript + Vite + Tailwind v4 + assistant-ui）
│   ├── src/api/              # REST 客户端与 fetch SSE 断线续传封装
│   ├── src/store/            # Zustand 高频流式状态管理
│   ├── src/components/       # assistant-ui 对话工作台、HITL 卡片、工作区文件树、控制面管理页
│   ├── Dockerfile            # 前端多阶段构建（Nginx）
│   └── nginx.conf            # SPA 回退 + SSE 零缓冲反代
├── memory-service/           # 长期记忆微服务（Python 3.12 + FastAPI + graphiti-core[falkordb]）
│   ├── app/                  # 配置、6 大领域 Pydantic 本体、Graphiti 客户端与内部 REST 接口
│   ├── tests/                # pytest 单元测试
│   ├── pyproject.toml        # Python 独立依赖定义
│   └── Dockerfile            # Python 3.12 非 root 运行镜像
├── tool-server/              # Go 静态二进制源码（daemon + bridge、PTY、-pgid 清理、pathguard）
├── skills/                   # 领域 Skill 模板目录
├── scripts/
│   └── build-tool-server.sh  # Docker 交叉编译 linux/amd64 & linux/arm64 静态二进制
├── data/                     # 统一持久化数据目录（harness.sqlite / workspaces / files / falkordb）
├── package.json              # 根编排脚本入口（转发到 harness / web / memory-service）
└── docker-compose.yml        # 多服务容器编排（falkordb / memory-service / harness / web）
```

---

## 测试与验证

```bash
# 主后端类型检查、编译与全套测试（含单元测试、集成测试与真实 Docker E2E 测试）
npm run typecheck:harness
npm run build:harness
npm run test:harness

# 前端类型检查与生产构建
npm run typecheck:web
npm run build:web

# 记忆微服务单元测试
npm run test:memory
```

---

## 安全基线

- 服务默认仅绑定 `127.0.0.1` + Bearer API Key 鉴权；`config.json` 与 `.env` 均保持 `0600` 权限且被 `.gitignore` 忽略。
- 所有沙箱容器强制 `--init`、`--cap-drop=ALL`、`--security-opt=no-new-privileges`、非 root 运行（`uid=1000` 或宿主机非零 UID），**禁止挂载 `docker.sock` 与宿主机敏感目录**，默认 `networking: none`。
- `tool-server` 与宿主机工作区下载接口均在解析符号链接后校验路径边界，防止路径穿越逃逸；`web_fetch` 在 Brain 侧解析 DNS 并阻断私网/回环/元数据 IP，防 SSRF。

---

## License

[MIT](./LICENSE) © [Yetee0812](https://github.com/Yetee0812)
