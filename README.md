# AGY Subagent Hub (`subagent-hub` v3.1)

<p align="center">
  <img src="assets/logo.svg" alt="AGY Subagent Hub Logo" width="96" height="96" />
</p>

Multi-backend subagent orchestration plugin for **Antigravity**: lets Gemini act as the frontstage architect, planner, and dispatcher while routing execution, parallel DAG batches, Git reviews, and offline local inference across **Cloud OpenAI Codex** (ChatGPT Plus subscription-first with automatic relay fallback) and **Local Strata Qwen4** (`$0` offline, 1-slot serial).

Zero external npm dependencies — built purely on Node.js built-in modules (including `node:sqlite`).

---

## 核心特性 / Features

- **4 级智能调度矩阵**：
  - **Tier 0A · Local Direct (`subagent_direct`)**：直连本地 OpenAI 兼容服务（默认 Strata `qwen4-35b-a3b-compact`，`$0` 离线，默认 `reasoningEffort: "none"`），适合固定模板 JSON 提取、可测试纯函数片段、被动 UI 翻译等低校验成本任务。
  - **Tier 0B · Local Agent (`model: "local"`)**：显式开启的本地离线沙箱子代理，严格遵守本地数据边界，禁止向云端回退。
  - **Tier 1 · Cloud Primary (`sol`)**：默认优先消耗 ChatGPT Plus 订阅额度（带跨进程 SQLite 额度预占与安全水位保留），不足或触发限流时自动切至 relay 通道（默认前缀 `my-codex/`）。
  - **Tier 2 · Cloud Scout & Batch (`terra`)**：低权重并行只读仓库侦察（`preset: "scout"`）与确定性批量改动。
  - **Tier 3 · Cloud Escalation (`astra`)**：顽固问题深度升级通道（严格限定 relay，不占用 Plus 订阅额度）。
- **DAG 并行编排与零拷贝工件传递**：通过 `subagent_batch` 一次下发 1–12 个并行或有向无环依赖（`dependsOn`）任务，上游输出和 diff 统计通过 `hub-state.sqlite` 的 `job_artifacts`（`upstreamJobIds`）零拷贝注入下游。
- **独立 Git Worktree 隔离与安全合入**：多写入任务自动分配独立 detached Git worktree；提供 `subagent_worktree_integrate`（`check` / `apply` / `cherry-pick`）做临时索引冲突预检、互斥锁原子合入与未合入提交防误删保护。
- **UI 与路径写范围守卫**：支持 `protectUi`、`allowUiPaths`、`allowedPaths`、`forbiddenPaths`、`contractFiles` 及 `onViolation: "warn" | "revert" | "fail"`。
- **三角色可视化调度台 (`sidecars/subagent_viz`) + MCP App 伴侣卡 (`subagent_open_monitor`)**：
  - `Gemini` ⇄ `GPT` ⇄ `Qwen4` 三角色群聊流与 14 套状态表情
  - 并发瀑布图、实时 Trace 时间线、Token/缓存命中率统计、Plus/Strata 状态控制与一键 Worktree 冲突检查/合入
  - 本地路由任务严格阻断云端翻译回退，保护本地敏感数据边界

---

## 目录结构 / Project Layout

```text
agy-subagent-hub/
├── plugin.json                        # Antigravity 插件清单
├── mcp_config.json                    # MCP Server 默认配置（无本机硬编码路径）
├── mcp_config.example.json            # 完整可选环境变量配置模板
├── package.json                       # Node ESM 元数据与测试脚本（零外部依赖）
├── assets/
│   └── logo.svg
├── scripts/
│   ├── subagent-mcp-server.mjs        # 主 MCP Server（12 个工具 + SQLite WAL 协调）
│   ├── codex-app-client.mjs           # Codex app-server 客户端、额度与网关探测
│   ├── codex-runner.mjs               # Codex CLI / 沙箱环境封装与回退执行器
│   ├── codex-wire.mjs                 # Codex JSON-RPC / 协议解析
│   ├── routing-policy.mjs             # Plus 优先路由、额度估算与 Astra/本地边界策略
│   ├── quota-cache.mjs                # 跨进程额度缓存与预占
│   ├── local-strata.mjs               # 本地 Strata Qwen4 生命周期、直连推理与 1-slot 队列
│   ├── git-worktree.mjs               # Detached Git Worktree 隔离、预检与原子合入
│   ├── workflow-guards.mjs            # UI/路径写范围守卫、契约文件与验证信号检测
│   ├── local-path-guard.mjs           # 路径规范化与 UNC/设备/越界路径拦截
│   ├── state-store.mjs                # SQLite WAL 状态库、会话、工件与进程锁
│   ├── subprocess-utils.mjs           # 子进程管理与超时/取消控制
│   ├── mcp-app-ui.mjs                 # 内联 MCP App 监控卡 UI
│   ├── wait-job.mjs                   # 零 Token 阻塞等待脚本
│   ├── test-subagent-hub.mjs          # 核心 Hub 单元测试套件（33 项）
│   └── test-local-subagent.mjs        # 本地 Strata / 边界 / 调度台测试套件（28 项）
├── sidecars/
│   └── subagent_viz/                  # 三角色可视化调度台 Sidecar Web UI
│       ├── sidecar.json
│       ├── server.mjs
│       ├── data-collector.mjs
│       ├── translator.mjs
│       ├── ui.mjs
│       └── assets/avatars/*.webp
└── skills/
    └── subagent-hub/                  # Antigravity Skill 定义与运维参考文档
        ├── SKILL.md
        └── references/
```

---

## 环境要求 / Prerequisites

- **Node.js >= 22.5.0**（需要内置 `node:sqlite`，推荐 Node.js 24 LTS；无需 `npm install`）
- **Git**（用于 diff 审计与 detached worktree 隔离）
- **OpenAI Codex CLI**（云端路由需要；自动从 `CODEX_EXE_PATH`、`~/.codex/config.toml` 或系统路径解析）
- **可选：本地 Strata Qwen4 服务**（默认 `http://127.0.0.1:8080`，用于 `$0` 离线直连与本地翻译）
- **可选：本地 Relay / Gateway**（默认检测 `http://127.0.0.1:3425`，并在 `~/.codex/config.toml` 中配置对应 `my-codex` provider）

---

## 安装与配置 / Installation

### 1. 安装为 Antigravity 插件

将本仓库克隆到 Antigravity 插件目录：

```bash
git clone https://github.com/fuyutsuki4427/agy-subagent-hub.git ~/.gemini/config/plugins/subagent-hub
```

Windows PowerShell 示例：

```powershell
git clone https://github.com/fuyutsuki4427/agy-subagent-hub.git "$HOME\.gemini\config\plugins\subagent-hub"
```

在 Antigravity 中启用 `subagent-hub` 插件并重载 MCP / Sidecar 即可使用。

### 2. 按需配置环境变量

默认的 `mcp_config.json` 不含任何本机私有路径，可直接开箱运行。如需自定义 Worktree 盘符、本地 Strata 自动拉起脚本或额外沙箱 CLI 目录，可参考 [mcp_config.example.json](mcp_config.example.json) 在本地 `mcp_config.json` 的 `env` 中配置：

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `SUBAGENT_WORKTREE_DIR` | `<PLUGIN_DATA>/worktrees` | 自定义 detached Git worktree 存放目录（如放到非系统盘） |
| `SUBAGENT_EXTRA_PATH` / `CODEX_EXTRA_PATH` | *(空)* | 注入到 Windows 沙箱子代理 `PATH` 中的额外 CLI 工具目录（分号分隔） |
| `CODEX_EXE_PATH` | 自动探测 | 显式指定 `codex` 可执行文件路径 |
| `CODEX_DEFAULT_WAIT_MS` | `15000` | MCP 工具默认等待毫秒数，超时返回 `jobId` 与 `waitCommand` 避免 RPC 超时 |
| `CODEX_WARM_IDLE_MS` | `180000` | 常驻热启动 worker 空闲保活时间（ms） |
| `STRATA_BASE_URL` | `http://127.0.0.1:8080` | 本地 Strata OpenAI 兼容服务地址 |
| `SUBAGENT_LOCAL_MODEL` | `qwen4-35b-a3b-compact` | 本地推理模型 ID |
| `STRATA_START_SCRIPT` | *(空)* | 本地 Strata 启动脚本路径（启用 `STRATA_AUTO_START=true` 时需要） |
| `STRATA_AUTO_START` | `false` | 显式本地任务触发时是否自动拉起 `STRATA_START_SCRIPT` |
| `STRATA_IDLE_STOP_MS` | `600000` | 托管拉起的本地服务空闲自动停止时间（ms，用于释放显存） |
| `MAGPIE_GATEWAY_URL` | `http://127.0.0.1:3425` | 可选本地 OpenAI 兼容网关探活/翻译地址 |
| `CODEX_SUBSCRIPTION_ALLOWED_PLANS` | `plus` | 允许走官方订阅通道的 ChatGPT 计划列表（逗号分隔） |
| `CODEX_QUOTA_RESERVE_5H_PCT` | `10` | 5 小时额度安全保留水位（%） |
| `CODEX_QUOTA_RESERVE_WEEKLY_PCT` | `5` | 周额度安全保留水位（%） |
| `CODEX_PRICE_MULTIPLIER` | `0.15` | Relay 通道估算费用倍率 |
| `SUBAGENT_VIZ_TOKEN` | 随机生成 | 独立启动 `sidecars/subagent_viz/server.mjs` 时的访问认证 Token |

---

## 提供的 MCP 工具 / MCP Tools

- `subagent_direct`：本地 Strata Qwen4 直连快通道
- `subagent_delegate`：单任务沙箱子代理（`local` / `sol` / `terra` / `astra`）
- `subagent_batch`：多任务并行与 `dependsOn` DAG 编排器
- `subagent_wait`：单任务/多任务等待、结果认领、引导（`steer`）或取消（`cancel`）
- `subagent_worktree_integrate`：Detached Git Worktree 冲突预检与原子合入
- `subagent_worktree_cleanup`：安全清理托管 worktree（默认阻止丢失未合入提交）
- `subagent_review`：非交互式 Git Diff 审查
- `subagent_quota`：Plus 额度、可选本地网关与 Strata 实时状态查询及预检估算
- `subagent_trace`：分页查看任务执行时间线
- `subagent_sessions`：查看活跃/历史任务、持久会话与本地队列状态
- `subagent_list_models`：查询可用模型列表与简写映射
- `subagent_open_monitor`：打开伴侣状态卡并链接至 `sidecar://subagent-hub/subagent_viz/`

---

## 运行测试 / Running Tests

```bash
npm test
```

或分别运行两套单元测试：

```bash
node scripts/test-subagent-hub.mjs
node scripts/test-local-subagent.mjs
```

---

## 隐私与安全设计 / Privacy & Security

- 本仓库**不包含**任何 API Key、认证文件、用户目录路径或运行态 SQLite 数据库。
- 所有运行态状态（任务记录、会话历史、额度缓存、工件）均保存在 `--data-dir` 指定的隔离目录（默认 `~/.gemini/antigravity/plugin_data/subagent-hub`）中。
- 对 `~/.codex/` 目录下的配置文件与状态文件仅做只读读取，从不直接修改用户本地 Codex 配置。
- 标记为本地路由（`route: "local"`）的任务及片段在 Sidecar 翻译中会严格阻断云端回退，确保离线数据不外流。

---

## License

[MIT](LICENSE)
