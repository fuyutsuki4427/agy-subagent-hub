# AGY Subagent Hub (`subagent-hub` v4.17.4)

<p align="center">
  <img src="assets/logo.svg" alt="AGY Subagent Hub Logo" width="96" height="96" />
</p>

**Subagent Hub** 是 Antigravity 的子代理调度插件。Gemini 负责需求沟通、详细实施方案、前端开发与测试和最终验收，Hub 负责调度 Codex 与本地 Strata、传递任务结果、隔离 Git 工作树，并在调度台展示进度。

[安装与配置](#安装与配置--installation) · [第一次使用](#第一次使用) · [多任务示例](#有代码依赖的批次) · [等待与续读](#等待认领与续读) · [运行测试](#运行测试--running-tests) · [操作手册](skills/subagent-hub/references/cli-and-ops.md)

## 4.17.4 隔离工作树的 Node.js 测试预检

隔离写任务开启 `strictVerification:true` 并指定 `targeted` 测试时，Hub 会识别当前目录的 `node --test`、`npm test`、Jest、Vitest 等命令。若 `package.json` 声明了非可选的直接依赖或开发依赖，Hub 会检查原目录中的依赖清单，并将 `node_modules` 加入本轮必需输入。用 `preflightOnly:true` 可预览 `required` 和缺失项。

项目已授权 `worktreeInputs:["node_modules"]` 时，按需模式也会准备临时副本。缺少授权或依赖时，任务在调用模型前停止。只需部分文件的测试可显式声明 `requiredInputs` 中的 `node_modules/...` 路径，按原有精确授权准备。子目录测试请在对应项目目录派发。

遇到环境失败，先修复依赖并检查保留的改动。严格定向测试且交付检查没有缺项时，可从失败回执或 `subagent_worktree_integrate(mode:"check")` 的 `recovery.request` 取得 `verifyOnly:true` 复验参数。复验复用原工作树和测试命令，改动漂移会阻止验收。

## 4.17.3 Windows 沙箱启动与任务状态

Windows 宿主缺少 HTTP_PROXY、HTTPS_PROXY、ALL_PROXY 时，Hub 会核对当前用户启用的系统代理和 Codex 沙箱登记的端口。仅当系统代理为单一的 `127.0.0.1:端口` 且与登记的唯一端口相同时，才为本次 Codex 命令环境补充 HTTP_PROXY。显式设置任一代理变量（包括空值）即可跳过自动补充。

如果整轮命令都返回 `exit=-1` 且没有成功的文件变更或其他有效工具执行，Hub 将任务标记为失败。仅列出 MCP 资源或模板无法证明读到了文件。遇到 `[Failure: sandbox]` 时，先检查 Codex 沙箱日志中的初始化错误和代理端口，再重试任务。

## 4.17.2 子代理轮次结束后的压缩

Hub 在启动 Codex 时单独设置 `model_post_turn_compact_threshold_percent`。一次性任务（含独立审查）设为 0，关闭轮次结束后的压缩。持久化会话（含续接和分支）设为 80，回复结束时上下文占用达到可用窗口的 80% 即可触发压缩。该设置覆盖用户全局阈值，保留原有自动压缩限制和手动压缩功能。

## 4.17.1 调度台诊断与恢复建议

任务时间线按任务、类型、命令和诊断内容合并重复记录，分别展示命令失败、重跑成功、网络事件和告警。可选查询未命中沿用独立统计。旧版空错误仅作提示，原始轨迹仍可查看。摘要最多展示八组，优先显示错误。任务结论保留原始状态，组合验证、补丁应用与目标复核分别显示。

## 4.17.0 主控接管与清理保护

对于只因方案异议暂停的独立写任务，先用 `mode:"check"` 读取恢复建议。核实反例、交付清单和范围后，以 `mode:"verify",controllerDecision:{snapshot,reason}` 提交当前快照和裁决依据。仅允许明确范围和交付清单完整、未启用严格验证且已配置宿主候选测试与冒烟测试的任务。组合验收在独立副本执行，原任务仍为失败。重新 check 通过才可 apply，目标复核通过后再清理。未配置项目验证时保留工作树续接，不得手工粘贴补丁绕过检查。

未合入、有忽略文件或待复核的工作树，即使传入 `force:true` 也需用户在插件目录交互式运行 `node scripts/approve-discard.mjs JOB_ID [DATA_DIR]`，核对路径与快照后输入确认。该授权限当前快照一次，五分钟过期。审批命令本身不会清理。

## 4.16.0 派单前输入与验证预检

使用 `subagent_delegate({cwd,sandbox:"workspace-write",worktree:true,preflightOnly:true,requiredInputs:["src/fields.json"]})` 预览依赖、未提交差异和验证命令，无需启动模型。预览以 HEAD 为准，实际启动会再次核对隔离目录。核实后可加 `syncTrackedInputs:true` 仅临时同步清单内已跟踪的普通文件，合计比较上限 64 MiB。不要把待修改的文件列为只读输入。忽略的输入仍需单独授权。

宿主可在项目策略中声明 `"verificationAliases":{"npm run calculator":"cargo build --release --locked --manifest-path calculator/Cargo.toml --target-dir calculator/target"}`。严格验证执行并核对展开后的独立命令，仍须至少一条测试。

## 4.15.4 执行诊断修正

识别 PowerShell 换行编码设置后的独立测试。审查轨迹保留脱敏诊断，配置告警单独显示。忽略文件单独计数，范围检查仍检查完整清单。生成的等待命令在确认任务仍运行时返回 running。

## 4.15.3 任务用量与 Luna 翻译

- 展开需求后，任务状态左侧显示 5 小时订阅额度或中转估算费用。单任务实测显示为 `5h 1.2%`，仅有派单预估时显示为 `5h ≈1.2%`。技术详情中的账户变化可能包含并发用量。
- 中转费按各次尝试的模型、输入、缓存和输出计算。在「数据统计」修改中转倍率并应用，历史任务也会按新倍率显示。混合路线分开显示两项，用量或单价缺失显示「—」。本地任务不显示云端用量。
- Luna 优先沿段落拆分长译文。单批连续 90 秒没有新译文或总计超过 4 分钟时停止，保留原文。单个任务的错误不影响其他任务自动翻译，点击「重试翻译」仅重试所选任务的待译内容。

## 4.15.2 由 Gemini 主动选择写入与独立审核

Gemini 根据任务边界、风险、已有证据、交接成本和预算决定如何协作。目标明确时可以直接派写入或审核。侦察只提供事实，拿到结果后仍可继续委派。各类任务没有固定顺序或数量要求，显式调用时沿用下方的早期派单原则和例外。

- 后端逻辑、调试、回归测试等有明确交付范围时，优先让 Sol 在隔离工作树中实现并验证。Gemini 负责前端、接口、敏感操作与最终验收。超小、低风险、容易就地验证的后端改动可直接完成。
- 即使用户没有单独提出审核，Gemini 也可主动对实际改动发起只读复核。普通回归风险优先用 Sol。涉及权限、安全、数据迁移、历史重写或生产发布等高影响决策时，优先在不可逆操作前请 Astra 核对关键风险。小改动也可能影响权限边界。
- 通常只主动复核一轮。已有证据充分时可跳过，明确要求的审核仍按指定范围执行。遵守用户限制和数据策略，敏感材料留在本地，审核意见由 Gemini 独立裁决。工具不会自行追加任务、修复、合入或发布。

## 4.15.1 显式调用时主动派单

- 对明确使用 `/subagent-hub` 的工程需求，Gemini 先读 Skill，在权限和额度允许时尽早给 GPT 派至少一项有用的工作。续接优先复用已有任务。读 Skill、查额度和打开调度台都不算派单。
- 跨模块、前后端联动或预计超过 5 个文件的调查，先小范围定位，再派只读 Scout，然后才详细规划或批量读代码。实质性后端开发、调试、测试和用户要求的 Git 审查默认交给 Hub。Gemini 负责前端实现、相应测试和最终验收。
- 简单问答、极小修改、仅查状态、离线限制、敏感操作或没有可用通道时可以跳过 GPT，显式调用时简述原因。部署与开发混合的需求，可把安全的代码调查交给 GPT，凭据和服务器操作留在主控端。继续遵守只读、数据用途、通道、费用和工作树限制。
- 这些规则指导宿主选择工具。核验时查看当前需求对应的 GPT 任务编号、模型和状态。插件无法强制拦截宿主的直接读写，也不会因加载 Skill 自动发起推理。

## 4.15.0 后台派单、证据摘选与需求进度

- 独立调查、审查和隔离写任务显式传 `waitMs:0`。完成后按原编号领取，确实在等待依赖时再用 `blocked:true`。旧客户端显式设置的派单等待时间继续生效。
- 完整工件使用 `upstreamJobIds`。要精确传递原文，用 `readOnlyResult:true` 取得正文与 `resultVersion`，再传 `selectedEvidence:[{jobId,start,end,resultVersion}]`。区间采用原始结果文本的 UTF-16 偏移，左闭右开。最多 24 段、12 个来源。回执标出省略范围并附带显式风险或未决行。保留完整分页供复核。
- 执行者发现接口、权限或数据前提有可复现反例时，用 `[PLAN_OBJECTION]` 开头列出触发条件、影响和最小替代。受影响的依赖暂停，主控裁决后提交新版本。范围内的等价实现可以继续。
- `subagent_sessions({runId})` 与调度台使用同一套进度字段。任务结束、候选通过、实际应用、目标复核与主控或用户验收独立显示。关闭需求时可显式记录 `acceptance` 为 `controller_accepted`、`pending_host` 或 `user_accepted`。并行活跃时间按区间并集计算，任务累计时间单列。中转账目按保留编号去重，订阅用量分窗口展示。

## 4.14.0 需求接手、结果重读与应用对账

- `subagent_wait({jobId,readOnlyResult:true})` 重读已保存的同一版结果，可带 resultOffset，保持原领取状态与连续游标。普通领取仍是一次性的。
- 长任务使用 `subagent_batch({cwd,requestKey:"release-7",version:1,criteria:["..."],waitMs:0,tasks:[...]})`。同一项目、所有者和版本复用请求键时，相同内容返回原编号，改参会报冲突。显式新版本可用 parentRunId 复用仍有效的只读步骤。未提供请求键的批次继续允许重复。
- 用 `subagent_sessions({includeRuns:true})` 或 `{runId}` 盘点依赖图。重启后核对 reconcile 步骤，`subagent_batch({action:"resume",runId,retryReadOnly:["inspect"],replacements:{"fix":"新续接任务号"}})` 仅继续可执行步骤。等待前驱的旧句柄保留未启动事实。恢复任务受原截止时间和当前授权约束。关闭提示留存时，需要新版本补充原始输入。无可信会话 ID 时，仅本连接及宿主在对应项目 `handoffIds` 中明确列出的编号可接手。
- 中断树先复查原进程、路径和输入。确认现场后用 `subagent_delegate({continueJobId,inheritPolicy:true,rescue:true,prompt:"补齐并重新验证",waitMs:0})`。旧任务保留 interrupted，新的任务必须通过作用域、交付、验证及合入条件。外部写入等未决副作用需先人工核对。
- apply 或 cherry-pick 可指定稳定 operationId。Git 写入之前落库，重发时核对目标内容、索引和提交。用原 jobId 及 `mode:"reconcile"` 查询并补齐可证明的回执。目标变化或无法确定时停下检查，避免重复应用。完成验收后用 `subagent_batch({action:"close",runId})` 释放活跃引用。

## 4.13.0 最小依赖、原树续接与组合验证

宿主通过 `SUBAGENT_POLICY_JSON.projects` 按项目选择输入和验证。授权示例

```json
{
  "projects": [{
    "cwd": "E:/example",
    "worktreeInputs": ["node_modules", "private/dict.json"],
    "worktreeInputMode": "required",
    "worktreeInputSets": [{"when":"node_modules/lib/index.js","include":["node_modules/lib/package.json"]}],
    "candidateVerification": {
      "tests": ["tests/contract.test.cjs"],
      "smoke": ["tests/smoke.test.cjs"],
      "paths": ["src/shared", "migrations"],
      "timeoutMs": 60000
    }
  }]
}
```

- 旧项目默认按授权复制。按需模式只准备 `requiredInputs` 及其获权集合。依赖和测试路径相对项目 cwd，共享路径相对仓库。目录只允许显式选择 node_modules。回执记录文件数、字节、用时和输入摘要。
- `subagent_delegate({continueJobId, inheritPolicy:true, verifyOnly:true, waitMs:0})` 在原树重新跑严格指定的测试。继续补改时传新的 prompt 并去掉 verifyOnly。合同内容或验证顺序改变要按新版本处理。关闭提示留存时请提交原参数。
- 启用项目验证后，多来源快照、严格任务目标漂移和共享路径变更需要组合验证。设置 `always:true` 强制全量验证。委派时显式 `highRisk:true` 也强制验证，缺项目配置时停在待验。工具 `subagent_worktree_integrate` 的 `check` 只检查，`verify` 返回可通过 wait 领取的任务，默认目标为 apply。验证提交型路径传 `targetMode:"cherry-pick"`。在 check 确认 canApply 后使用匹配的操作。
- 仅为可信项目指定 Node 测试文件。使用当前 Node 运行，独立临时缓存、最小环境、文件权限、限时与输出上限。先在包含实际索引、未提交和未跟踪内容的受管副本上演练，再核对补丁身份。部分暂存重叠、链接、子模块与无法复现的目录需人工处理。实际目标冒烟由 smoke 指定。若出现 `applied:true` 且 `targetVerified:false`，保留现场并核实目标。

## 4.12.0 实际模型授权、额度与数据用途

订阅 Sol 默认可升级到 Astra medium。Astra high 及以上需要宿主设置 `CODEX_ASTRA_HIGH_ALLOWED=true`。未授权的复杂任务保留 Sol high，明确指定的 Astra 高档请求会提示授权。技术重试会刷新额度，在共享锁内重新预占。使用 `subagent_sessions` 查看实际模型、分次用量及关联账本。窗口变化属于账户观察值。

`route` 指定执行渠道。要求整项任务禁止中转时加 `dataPolicy:"no-relay"`，仅本地任务用 `route:"local", dataPolicy:"local-only"`。CLI 对应 `--data-policy`。限制随会话、工件和批次传递，同时约束翻译和 Luna 观察。

## 4.11.1 中断保护与指定测试验收

普通合入只接受该工作树可唯一确定、已成功完成的最新写任务。检查、直接应用与 cherry-pick 在锁内核对同一条件。结果中 `latestWriterId` 标明当前写任务，`verificationScope` 表示源版本或手动验收。失败时保留工作树。旧句柄和不明确的历史请先核对最近记录。

严格 targeted 任务至少需要一条可识别的独立测试。每条指定命令必须在本次尝试、最近一次编辑之后、正确目录内有成功证据。构建和检查单独计项，错误、缺失、已知零用例与过期证据均阻止合入。测试通过仍须核对主仓组合后的业务结果。

## 4.11.0 工作树依赖、复验与合入检查

### 让隔离工作树具备测试条件

项目如果依赖 Git 忽略的本地文件，在单次委派或批次的写步骤中声明 `requiredInputs`。路径相对该任务的 `cwd`。使用 `worktree:true` 和 `worktreePolicy:"required"`。Hub 在启动模型前检查这些路径，缺失时报告 `[Environment preflight]`。未触发 Node.js 依赖推断且未声明必需输入时，仅在原目录存在的 `node_modules` 会产生提示。

~~~json
{
  "cwd": "F:/example",
  "sandbox": "workspace-write",
  "worktree": true,
  "prompt": "拆分存储模块，保持接口兼容并运行指定测试",
  "allowedPaths": ["server/store.ts", "server/storeSchema.ts"],
  "requiredInputs": ["node_modules/three", "private/dictionary.json"],
  "deliverables": [{"path": "server/storeSchema.ts", "added": "initStoreSchema"}],
  "strictVerification": true,
  "verificationMode": "targeted",
  "verificationCommands": ["node --test tests/*.test.ts"],
  "waitMs": 0
}
~~~

**默认不复制任何文件。** `requiredInputs` 只检查存在性。允许模型读取的非敏感测试资源可由宿主按项目配置。在宿主环境变量 `SUBAGENT_POLICY_JSON` 的原有 `projects` 数组中合并对应项，保留现有授权。下面是配置值示例，插件不会自动写入。

~~~json
{"projects":[{"cwd":"F:/example","worktreeInputs":["node_modules","private/dictionary.json"]}]}
~~~

- `worktreeInputs` 仅在工作目录精确匹配的隔离写任务中生效。每轮独立复制最多 24 个指定文件或名为 `node_modules` 的目录，合计最多 1 GiB、60,000 个条目、64 层。源和目标均须被 Git 忽略且不含已跟踪文件。禁止覆盖、通配符、符号链接和目录联接。不会联网安装或执行初始化脚本。
- 只授权可交给所选模型和路由的内容。避免凭据、生产数据和整份私有目录。必要时为该项目设置 `denyRelay:true`。副本按普通工作区文件处理，任务结束后检查并清理。输入被改动、加入暂存区或清理失败时必须检查，不能直接合入。异常终止后可能保留副本。
- 通过 `subagent_quota({cwd,includePolicy:true})` 查看生效的项目授权。配置变更后需重新加载服务。更多示例见[执行策略](skills/subagent-hub/references/execution.md)。

### 失败后怎么接着做

| 结果 | 下一步 |
|---|---|
| `environment` | 核对依赖诊断。派发前缺项且未写入时修正环境再派发。已保留改动时优先原地复验。 |
| `test_failed` | 检查测试输出和代码，修复后按原约束续接。测试退出失败本身不能证明代码存在缺陷。 |
| `delivery` | 核对缺失的文件、符号、测试或写入者声明。续接时保留交付清单。 |
| `verification` | 补充可识别的测试成功证据。 |
| `scope`、`input_integrity`、`snapshot_changed` | 先检查越界、临时输入或快照变化，保留现场。 |

若回执给出 `continueJobId`，在单次 `subagent_delegate` 中沿用原始工作目录、范围、`requiredInputs`、验证命令和权限配置。改动已完成且仅需重新验证时，加上 `verifyOnly:true`，提示词改为仅复验。此模式要求严格的 `targeted` 验证和可识别的单条测试命令，检查每条命令的新成功记录和工作树指纹。复验仍会调用一次子代理，沿用写任务沙箱。代码需要修改时使用普通续接。

`subagent_worktree_integrate` 的 `check` 返回 `clean`、`canApply` 和 `blockers`。`clean` 只代表 Git 补丁状态。只有 `canApply:true` 才进入人工或主模型验收后的 `apply`。提交合入时再次检查门禁。MCP 离线时调度台只做 Git 预检，无法确认合入资格。

### 并行调查与续读

两个及以上全部为 Scout 的批次省略 `waitMs` 时立即返回任务编号。显式指定的派单等待时间仍有效。先做独立工作，再用 `waitMs:0` 领取。对运行中的 Scout 或写任务，`subagent_wait` 超过 5 秒需传 `blocked:true`。批次的 `unread` 列出待续读项。使用 `readWith` 续读，直到 `remainingChars` 为零。`subagent_sessions` 和调度台会显示尚未连续领取的内容量。跳页或重复读取不会跳过缺口。

## 4.10.0 后台等待、交付检查与会话归属

- 后台写任务以 `waitMs:0` 派发。先做独立工作，在阶段节点用 `waitMs:0` 领取结果。若 `subagent_wait` 包含运行中的写任务，超过 5 秒的等待默认立即返回进度。确实需要阻塞时传 `{"jobId":"…","blocked":true,"waitMs":60000}`。取消、续读和中途指导沿用原策略。外部 `waitCommand` 仍会阻塞调用方，只在没有独立工作时执行。
- 在单次委派或批次的写任务里设置 `deliverables`，例如 `[{"path":"src/db.rs","added":"fn migrate_platforms"},{"path":"tests/db.rs","added":"fn migrates_legacy_platforms"}]`。每项检查仓库相对路径及新增的非空文本，可用 `added` 指定新增行必须包含的字面量。最多 24 项，使用正斜线和干净的 Git 基线。删除、只有旧代码、无法读取或超过检查上限的差异均不能充当新增证据。用例名称只能定位改动，仍需审查断言并通过 `strictVerification:true` 检查测试执行。
- 缺项、写入者声明 `[UNDELIVERED]`，或明确要求新增测试而答复声明未添加时，任务会以 `[Incomplete delivery]` 失败，阻止应用和下游复用。自然语言识别限于常见中英文表述。按回执检查工作树，符合续接条件时原样保留清单及顺序，补齐后重新验证。共享目录写入不会自动撤销。
- 优先使用宿主 MCP 元数据中的会话或 Cascade 标识。默认 `plugin_data` 布局下若缺失，插件在派单后异步查找最近一分钟更新的宿主日志，最多尝试三次，每份仅检查末尾 512 KiB。仅按原始派单回执中的任务编号匹配，冲突不归属。匹配结果以 `observedConversationId` 单独保存在本机，供调度台和 `subagent_sessions` 展示，标为 `transcript`。它不参与任务授权，也不能替代宿主提供的会话隔离。可设置 `SUBAGENT_RECEIPTS=false` 关闭此回填。

## 4.9.1 目录范围与越界恢复

- 派单前，Hub 在实际执行目录中检查 `allowedPaths` 和 `forbiddenPaths`。已存在的普通目录（例如 `src-tauri/src/continuous_capture`）自动按 `/**` 匹配。新目录请显式写 `dir/**`。普通文件仍精确匹配，目录识别不跟随符号链接，也不扩展 `allowUiPaths`。续接沿用首次确定的范围。
- 独立临时工作树因 `onViolation: "fail"` 失败时，Hub 仍回滚越界文件。若结果同时显示 `[Scope recovery]` 和 `continueJobId`，已回滚的普通文件可恢复。先对照原需求核实每个文件，再把提示中的文件按原顺序追加到原 `allowedPaths`，单独调用 `subagent_delegate`。保留原 cwd、禁写规则、验证与权限配置。禁止用通配符替代清单。续接会检查工作树指纹，恢复改动后需重新审查和测试。
- 恢复限于白名单遗漏导致的新增或修改，合计最多 8 MiB，追加后的清单仍须符合范围限制。禁写命中、共享目录、持久会话、组合快照、工作树中有忽略文件或暂存冲突等情形不提供该入口。生成的 Tauri schema 仍单独处理。Git 对象由工作树私有引用保留，清理工作树后不再提供恢复。待恢复时普通清理会被拒绝，确认放弃才可用 `force: true`。

## 调度台全局设置

调度台顶部的三个开关会在重新打开后保留。

- **表情差分**默认开启。关闭后，任务列表、对话和大图预览统一使用各角色的默认头像，Luna 也保持默认表情。
- **始终自动翻译**默认关闭。开启后，各项目当前选中任务的待译内容会发送至 Luna 中转站。原文模式和追踪页仍暂停自动翻译。
- **始终开启 Luna 观察**默认关闭。开启后，Luna 会自动观察当前选中的需求，解说风格仍按项目保存。

后两个开关分别需要再次点击确认，适用于所有项目（含本地任务）。开启时覆盖对应的项目开关，关闭后恢复各项目原有选择。仅元数据模式、禁止翻译外发或项目禁止中转时，两项功能均不外发。

## 4.9.0 需求任务树与 Luna 观察

- 在交互流里选择需求和子任务，切换协作摘要、气泡对话、执行轨迹。系统记录合并展示轮询和工作树操作，技术详情保留具体操作目标。协作战报汇总整项需求的分工、耗时和用量。
- 按用户发言时间与项目归组，单独跳过 `/compact`。缺少时间线时沿用批次、会话或线程分组。子代理执行结果与 Gemini 自述分开显示，接手和交付来自本地对后续发言的识别，展开原文可以复核。
- 点击 **开启观察** 可按项目启用 Luna 并选择专业、轻松、趣味或可爱。可爱风格适用于观察解说和问答，遇到异常时会直接说明问题。点击 Luna 头像可查看大图。该开关独立于自动翻译。中转站会收到所选需求标题、任务提示与回复节选、最近操作、错误和 Gemini 跟进摘要（含本地任务）。仅元数据、禁用翻译外发或项目禁用中转时同时关闭观察与问答。
- 自动观察在交互流可见时按需运行，执行中的同一需求至少间隔 45 秒，结束时可立即更新。结构化分析用非流式 JSON 生成中文名称、阶段分组、进度、异常解读和复盘。每次取最近 12 个任务，问答额外包含选中任务。独立问答用 SSE，点击回答内的任务引用可定位原记录。
- 观察与翻译共用调度台内的单并发 Luna 队列。工作任务占用中转时暂缓新观察和问答。独立摘要缓存 `luna-observer-v1.json` 保留最近 160 份，问答仅在内存中短暂保存。观察结果只在面板使用。

## 4.8.1 Luna 流式翻译与固定中转

- Luna 派单、审查、会话续接和 CLI 统一使用 `my-codex/gpt-6-luna`，跳过 Plus 额度查询。支持 `auto` 和 `relay`，显式指定 `subscription` 或 `local` 时提示路由冲突。项目中转权限和预算继续生效。
- 手动翻译、自动翻译和批量摘要都通过 `/v1/responses` 请求 SSE 流。收到 `response.completed` 后校验整批译文再写入缓存。流中断时保留原文，支持手动重试。

## 4.8.0 网络恢复与超时接续

- 普通委派默认 900 秒。写入任务设置 `taskType:"complex"`，或启用严格验证且提示词至少 6000 字符时，默认 1800 秒。主动指定 `timeoutSec` 优先。
- 云端委派检测到 Codex 重连、传输中断或切换 HTTPS 等事件后，按事件到恢复进度之间的时间补偿。每次最多 30 秒，累计最多 180 秒。显式指定 `timeoutSec` 时默认零补偿，可另传 `networkGraceSec`（0–180 秒）。空闲超时、取消和费用限制独立生效。静默、普通慢命令和等待脚本退出不会触发补偿。
- 调度台展示所选操作的剩余时间、连接异常、重连次数和补偿。只读 Plus 审查在尚无操作和输出、确认传输失败且至少剩余 30 秒时，等待 2 秒后在原通道重试一次，共用原时限。网络故障本身不会触发付费切换。
- 写入失败或超时后，若结果包含 `[Retained worktree]`，先检查现有更改。在单次 `subagent_delegate` 中传 `continueJobId`、原工作目录、原范围与验证配置，并说明尚未完成的目标。Hub 锁定原工作树，检查最后一次写入记录和快照后启动新一轮。独立临时任务可用，持久会话沿用原会话机制。接续不继承成功测试证据。不要先清理工作树。
- 严格验证中 Cargo 失败且没有有效成功测试时，已安全回滚并复查的两个标准 Tauri Schema 单独记入构建记录，保留测试失败和原始审计。显式禁止、直接编辑、未还原文件仍受范围限制。

## 4.7.0 GPT 子代理命令诊断

调度台在气泡和执行轨迹中保留退出码。展开失败命令可以查看命令内容和可用的错误摘要。统计页将非零退出分为三类。

| 状态 | 判定条件 |
| --- | --- |
| 未匹配 | 单独运行受支持的 `rg --files -g AGENTS.md` 探测，退出码为 1 且确认输出为空 |
| 重跑成功 | 同一轮内，原命令失败后，在同一目录重新启动完全相同的命令并返回 0 |
| 其他非零退出 | 其余情况，包括混合脚本、证据不足的探测、旧版记录和没有成功重跑的失败命令 |

分类只影响展示和统计。Hub 不会因此重试命令或放宽测试、范围和交付检查。Windows 上的 GPT 子代理会收到单独执行可选搜索、区分退出码和处理路径的提示。

新记录对失败命令做敏感信息过滤，最多保留 16,384 个字符，超长时保留首尾。错误摘要最多取 3 行、640 个字符，只摘录可识别的诊断行。没有可用输出时不生成摘要。过滤无法识别所有凭据，请勿在命令中直接填写密钥。历史记录不会回填。

## 4.6.2 Gemini 前端分步编辑

大组件先写骨架再局部补全，单轮建议控制在 200–300 行或约 10 KB 以内。断流和接手时先检查磁盘差异，再补缺失片段。上下文接近 12–15 万时评估压缩。宿主自动重试仍由 Antigravity 控制。

## 4.6.1 PowerShell 测试识别

修复 Windows 命令记录中环境变量赋值与测试命令分行时漏计测试证据的问题。支持 LF、CRLF 和 RTK 包装，仍会排除测试后串联其他命令的结果。

## 4.6.0 自主并行调查

显式使用插件时，Gemini 根据需求、额度和已有证据决定调查数量、范围、并发、思考强度与补查次数。优先复用已有调查，前端与后端都可以只读定位。架构、接口、前端实现和最终验收仍由反重力模型选择器选定的 Gemini 负责。

- 简单查找可以直接完成。小型任务可用 1–2 个 Scout，中型 2–5 个，大型 4–8 个，超大任务分批。数量仅供参考。Batch 每批最多 12 步，同时运行上限由 maxConcurrency 控制，默认 3，可设 1–8。详见[四路只读调查示例](skills/subagent-hub/references/dispatch.md#parallel-investigation)。
- 按独立问题划分，例如旧库迁移、渲染、前端状态、接口。每个共享边界只交给一个调查者。普通调查用 Terra medium，复杂依赖用 Terra high。疑难根因可在委派或批次中指定 preset=scout 和 model=sol，默认从 low 调整为 medium，complex 为 high，显式指定强度优先。专用 subagent_scout 继续使用 Terra。
- 复用有出处的证据，对高影响决策、冲突和缺口核对关键行或按需补查。准备亲自修改的文件可在实施时再完整读取。调查不触发审计。失败或未覆盖的部分保留未知。
- 规划阶段新增上下文约 15K 时检查重复，30K 时停止广泛扫描，50K 时明确继续读取的工程理由。可以自主继续，无需额外审批。编码、调试、测试和验收单独考虑。宿主原生工具不受 MCP 强制拦截。

## 4.5.1 短任务读取和审计统计

- 技能首页给出常用参数，按需查看单个工具定义。后台开发和长任务流程见 [dispatch](skills/subagent-hub/references/dispatch.md)。
- 用户要求解释未识别的状态、枚举或错误码时，在授权范围内对项目字典或配置做一次精确补查。仅在允许时检查已知被忽略的业务文件，跳过敏感文件、构建产物和依赖。明确的目录限制优先，无法证实就保留未知。
- 有独立工作时以 `waitMs:0` 派发调查。在真正依赖结果时使用 `subagent_wait({jobIds,mode:"all",blocked:true,waitMs:60000})`，之后只等待剩余任务。
- 普通 Git 审计从最终执行结果保存输入、缓存、输出和推理 Token，与报告口径一致。推理量属于输出的一部分。未提供用量时保留未知，旧记录不回填。缓存和真实消耗需在宿主中实测。

## 4.5.0 审计证据与收敛

用户显式调用 Hub 后，普通 Git 审查、重要审查、严格审计、批量审查和 CLI 使用[同一套规则](scripts/audit-policy.mjs)。普通审查仍为 Sol medium，重要审查仍为 Astra medium。审计只读，修复单独派单。Gemini 沿用反重力模型选择器里的模型，独立决定是否采纳、调整、驳回或暂缓，不凭 GPT 结论直接修改或合入。

- **先反证再认定**。确认缺陷需要代码位置、完整可达路径、真实环境条件、保护机制失效证据、预期与实际影响，以及复现步骤、失败测试或充分静态证明。排除不可达假设、单纯风格偏好及已被保护机制阻断的路径。
- **分类独立于严重度**。仅采纳的 Confirmed Bug 进入授权范围内的修复候选。P0/P1 优先，P2 通常处理，P3 权衡收益和回归风险。Potential Risk 优先核实高影响项，Hardening Suggestion 最多两项，False Positive 默认不展示。
- **允许零缺陷**。覆盖完成即可停止。执行失败或必要范围未覆盖时标明未完成，不能当作通过。不按轮数或问题数量追补。
- **按需复审**。第 2 轮起必须携带 `focus` 和 `prior`，仅检查原触发路径、修复和直接回归。第 3 轮起还需 Gemini 提供 `reason`。默认不追加轮次，停止时保留未解决的重要问题。以模块或符号、根因和违反的约束识别同一问题。跨轮由 Gemini 带回已有裁决，只有实质变化才重开。插件不从其他会话自动抓取历史，也不自动审批或修复。
- [复审示例与裁决说明](skills/subagent-hub/references/audit.md) 适用于 `subagent_review`、`audit-strict`、`critical-review` 和批量步骤。`auditContext` 不传时按首轮处理，轮次和既往裁决由调用方提供。

## 4.4.0 低成本只读侦察与独立验收

Gemini 始终沿用用户在 Antigravity 模型选择器里的选择。跨模块、前后端联动或预计涉及超过 5 个文件时，先用 fastsh 做小范围定位。在允许上云时，详细规划与整批读取源码前先派只读侦察。简单查找直接用 fastsh。离线或用户要求自行处理时用定向检索和代码切片。

| 场景 | 调用 | 默认模型和强度 |
|---|---|---|
| 单范围调查 | `subagent_scout` 传绝对 `cwd`、`prompt` | GPT-6.1 Terra medium |
| 隐式依赖、复杂兼容性 | 增加 `taskType: "complex"` | GPT-6.1 Terra high |
| 多范围调查 | `subagent_batch` 每步设 `preset: "scout"`、`sandbox: "read-only"` | Terra medium，复杂步骤单独设 complex |

例如，调用 `subagent_scout` 调查数据库兼容性时可以传入以下参数。

```json
{
  "cwd": "E:/example",
  "prompt": "追踪旧版数据库的打开和迁移路径，列出关键文件行号、测试和缺失证据。",
  "taskType": "complex",
  "route": "subscription",
  "dataPolicy": "no-relay",
  "waitMs": 0
}
```

- 专用入口固定 Terra 只读。默认 auto 允许 Plus 不足时回退到中转，整条任务禁止中转时同时指定 subscription 和 no-relay。沿用普通任务的 jobId 和等待机制。
- 每份 Scout 报告通常控制在 800–1500 Token 或更短，复杂证据可适当放宽，回传正文每页最多 4000 个 UTF-16 代码单元。单次返回用 `jobId` 与 `nextOffset` 作为 `subagent_wait` 的 `jobId` 与 `resultOffset`，批量返回可直接用各条 `readWith`。用 `readWith` 检查并领取余页。普通 `batch-scan` 只选择档位，强制只读和分页须选 Scout。
- 发现阶段新增输入约 15K 时复核范围，约 30K 时停止广泛读取。两者是给宿主的操作建议，Hub 无法拦截宿主原生读文件操作。
- **Gemini 独立验收**。对 GPT 实现和审计意见，核对原始需求、实际差异、相关代码、触发条件和测试证据。逐项决定采纳、调整、驳回或待验证，说明重要分歧和剩余风险。禁止仅凭 GPT 结论合入或修改代码。
- [常驻规则模板](rules/subagent-hub.md) 供部署时合并到 `~/.gemini/config/rules/subagent-hub.md`，保留已有用户约束。仅更新仓库不会改变正在运行的宿主。

## 4.3.1 并发派单、构建隔离与分段等待

- Gemini 先确定接口和验收条件，优先把独立后端模块交给 2–3 个并发步骤。每个写入任务使用独立工作树，安排一个后续步骤用 `dependencyMode: "snapshot"` 合并代码并统一验证。共享文件由单个步骤负责。小任务、强依赖任务和额度紧张时保持串行。
- 多任务 `subagent_wait` 默认改为 `any`，需要全部结束时显式传 `mode: "all"`。后台批次首次等待任一任务完成。每次只对 `runningJobs` 继续等待。生成的等待命令默认最多等待 150 秒，退出码 2 后以 `waitMs: 0` 查询原任务。分段等待不会延长执行预算，也不能保证 Gemini 缓存命中。
- 写入任务在 auto 或 targeted 验证下根据工作目录的 Cargo、Go、Python 项目标记或指定命令隔离缓存，支持 `src-tauri/Cargo.toml`。npm 和 Gradle 仅在指定验证命令涉及该工具且未带 `--offline` 时自动隔离。显式数组覆盖推断，空数组关闭。
- 独立工作树中，成功执行 Cargo test、check 或 build 后，Hub 只对 Tauri 已跟踪且基线干净的 `gen/schemas/{desktop,windows}-schema.json` 做特殊处理。需由原有回滚流程恢复并复查通过。显式禁止、直接编辑记录、提交、恢复失败和其他越界仍按原策略处理。不能用 `.gitignore` 绕过检查。
- 返回结果仅展示有限的回滚样本。完整路径和动作按 job_id 存入本机 `hub-state.sqlite` 的 `scope_audits` 表，随任务记录删除。

## 委派预算与验证

`subagent_delegate` 的 run 操作和 `subagent_batch` 中的 delegate 步骤支持以下选项。按功能边界分工，参考 [Skill 中的工作量与时间预算表](skills/subagent-hub/references/dispatch.md#budgets-and-verification)。

| 参数 | 用法 |
|---|---|
| `verificationMode` | 默认 `auto`。选 `static` 只检查源码和差异，选 `deferred` 将验证交给 Gemini，选 `targeted` 指定验证命令。 |
| `verificationCommands` | 仅用于 targeted，传入 1～8 条单行命令，每条最多 1024 个字符。 |
| `isolateCaches` | 工作区写入任务可指定工具列表，省略时自动判断。每个任务使用独立的临时目录，任务结束尝试清理。 |
| `budgetReminders` | 预算至少 300 秒时默认开启，可显式开关。剩余 30%、15%、5% 时尝试通过 steer 提醒优先完成核心修改、停止额外排障、汇总交付。 |

例如，Go 后端只运行指定测试时，可在委派参数中加入以下字段。

```json
{
  "sandbox": "workspace-write",
  "verificationMode": "targeted",
  "verificationCommands": ["go test ./..."],
  "isolateCaches": ["go"],
  "timeoutSec": 900
}
```

验证模式通过提示词引导模型，无法阻止任意命令执行。严格验证仍要求成功的测试证据，只兼容 auto 和 targeted。TDD 预设只兼容 auto。静态检查或延后验证后，由 Gemini 在验收前补齐测试。提醒可能延迟或失败，不延长截止时间。

缓存选项分别设置 go（GOCACHE、GOTMPDIR）、gradle（GRADLE_USER_HOME）、cargo（CARGO_TARGET_DIR）、python（PYTHONPYCACHEPREFIX）、npm（npm_config_cache）。插件仅为所选工具增加任务临时目录的写权限，不开启网络。启用时跳过热进程复用。缓存隔离不覆盖所有构建产物，例如 Gradle 项目目录的 .gradle。冷缓存可能需要重新下载依赖，进程异常退出可能留下临时文件。

调用 `subagent_sessions({"throughputOnly":true})` 查看当前会话保留的委派记录。按模型、路由、执行状态和峰值并发分组，速率为输出 token 总数除以样本耗时之和，包含启动和工具执行时间。新记录按尝试分别统计，旧记录按整个任务估算。并发只计算可见记录的时间重叠，包含其他模型。缺少正数用量的已结束样本单独计数。小样本无法证明限流。

## 4.1.1 超时修复

委派与上下文压缩沿用任务的截止时间，修复了内部默认值将两者分别限制在 600 秒和 300 秒的问题。初始化和重试仍计入总预算，空闲超时独立生效。

## 4.1.0 任务分档

Gemini 按调查或实施需要选择 `taskType`，无需重复填写模型和思考强度。单任务、批量步骤、审查、额度预检和 CLI 的 `--task-type` 使用相同分类。简单文件定位优先使用 fastsh。

| taskType | 执行档位 | 任务 |
|---|---|---|
| routine | Sol low | 简单调查、安装、配置、小改动、编译、Git 操作 |
| batch-scan | Terra medium | 批量并行检索 |
| document | Terra medium | 简单文档整理 |
| standard（默认） | Sol medium | 调用链、开发、测试编写、排错、技术文档、普通审查 |
| complex | Sol high | 复杂重构、算法、并发和顽固故障 |
| critical-review | Astra medium | 重要独立审查、安全与发布审计 |

普通审查默认 Sol medium。保留 `preset: "audit-strict"` 的 Astra medium。`preset: "scout"` 默认 Terra medium，配合 complex 使用 Terra high。显式模型、已有会话模型和手动强度优先。Astra high 及更高档位仅按用户明确要求选择。Luna 翻译保持 low。本地任务保持独立。

开启 `autoEscalate` 后，每个符合条件的 Sol 任务最多前进一步。Sol low → Sol medium → Sol high → Astra medium。严格隔离测试修复和技术阻塞共用一次机会。保持当前通道、截止时间和预算，详情见[执行策略](skills/subagent-hub/references/execution.md)。

## 4.0.0 升级要点

- Gemini 编写详细实施方案、接口约定和验收标准。Sol 按方案负责非前端调查、实现、构建与排错。遇到需要改变方案的情况交回 Gemini。
- 支持隔离工作树内的测试修复。扩权任务不自动重放。当前升级规则见上表。
- 默认只读或工作区写入。可信项目可按次申请联网下载、安装依赖或增写指定目录。主机二进制升级使用一次性授权、哈希核验、同目录备份和版本检查。按项目禁用中转并配置单任务和每日估算预算。详见[权限与费用配置](skills/subagent-hub/references/execution.md)。
- 主说明只保留高频规则。MCP 默认精简长描述，保留所有参数与校验。设置 `SUBAGENT_VERBOSE_TOOLS=1` 可恢复完整描述。调用 `subagent_quota` 时传 `brief:true` 获取摘要，传 `cwd` 和 `includePolicy:true` 查看授权与维护记录。

## 3.2.0 升级要点

| 变化 | 对调用方的影响 |
| :--- | :--- |
| 工作树隔离失败时停止 | `worktree:true` 不再降级为原目录写入。未提交首版的仓库请先建立 `HEAD`。 |
| 代码依赖与文本交接分开 | `context` 传文本，`snapshot` 合成代码，`review` 审查指定的上游工作树。任务完成不代表通过验收。 |
| 等待与结果认领分开 | `waitCommand` 不领取结果。超大结果按 `nextOffset` 续读；已经领取的普通结果不能重复领取。 |
| 调度台翻译固定使用中转站 Luna | 自动翻译默认关闭，可按项目或全局确认开启。当前会话没有匹配项时不会自动显示全部历史。 |
| 运行环境 | 对照下方 Node 版本要求。升级时同步整个 scripts 目录，包括委派策略和吞吐统计模块。 |

---

## 核心特性 / Features

- **4 级智能调度矩阵**：
  - **Tier 0A · Local Direct (`subagent_direct`)**：通过 HTTP 调用 Strata（默认 `qwen4-35b-a3b-compact`、`reasoningEffort:"none"`），不启动 Codex 工具执行器。适合有原文可查的固定模板提取、可用测试验证的表达式候选。
  - **Tier 0B · Local Agent (`subagent_delegate` + `model:"local"`)**：通过 Codex 执行器接入 Strata，按需使用工具；不自动回退至云模型。与直连共用单个推理槽位，面板翻译不占用该槽位。
  - **Tier 1 · Cloud Primary (`sol`)**：`auto` 先检查订阅资格、两个额度窗口和并发预占；不满足时改走 `my-codex` 中转。运行中触发限额时只对满足重试条件的任务回退，详见[路由与估算](skills/subagent-hub/references/models-and-cache.md)。
  - **Tier 2 · Cloud Scout & Batch (`terra`)**：低权重并行只读仓库侦察（`preset: "scout"`）与确定性批量改动。
  - **Tier 3 · Cloud Audit & Escalation (`astra`)**：专用审计默认通道（`critical-review` 与 `preset: "audit-strict"` 默认 `gpt-6.3-astra` + `medium` 思考强度）及顽固问题升级通道，支持 Plus 订阅优先并在额度不足时自动回退至 `my-codex/gpt-6.3-astra` 中转。
- **DAG 并行编排与自动交接**：`subagent_batch` 支持 1–12 个任务。`dependsOn` 等待上游成功，`upstreamJobIds` 引用已完成的工件。文本交接会占用下游输入上下文，代码状态交接另用 `dependencyMode`。
- **Git 工作树隔离**：多写者批次默认要求独立工作树。`subagent_worktree_integrate` 提供 `check` / `apply` / `cherry-pick`，分别返回合入、回执、清理状态。工作树从提交创建，不包含主仓未提交的改动。
- **前端由 Gemini 独立完成**。设计、组件、交互、状态管理、客户端接口接入、调试、测试和视觉验收均由 Gemini 执行。可派 Scout 只读定位前端事实，纯前端开发由 Gemini 执行。混合任务先约定接口，前后端混写的文件留给 Gemini。允许上云的非前端任务默认交给 Sol 按 Gemini 的详细实施方案调查、实现、测试和修复，疑难问题先由 Sol high 处理，重要独立审查交给 Astra medium，最后由 Gemini 验收。
- **写入范围**。单任务和批量任务的 `workspace-write` 默认开启 `protectUi`，覆盖常见 UI 文件及 `frontend/`、`front-end/` 等目录。Gemini 派单时应同时指定后端 `allowedPaths`、项目特有的前端 `forbiddenPaths`、独立工作树和 `onViolation: "fail"`。直接调用 MCP 省略违规策略时仍为 `warn`。检查基于 Git 差异，无法拦截所有写入。兼容参数 `protectUi: false` 和 `allowUiPaths` 仍可显式调整范围。
- **三角色可视化调度台 (`sidecars/subagent_viz`) + MCP App 伴侣卡 (`subagent_open_monitor`)**：
  - `Gemini` ⇄ `GPT` ⇄ `Qwen4` 三角色群聊流与 14 套状态表情
  - 并发瀑布图、执行轨迹、Token 与缓存统计。操作前先选择具体节点，核对工作目录和基准提交；预检和合入是两个动作
  - 手动翻译、自动翻译和批量译摘要统一请求 `my-codex/gpt-6-luna`，不切换到 Plus 或 Qwen4。中转站不可用时保留原文，可手动重试，不影响任务执行。

---

## 目录结构 / Project Layout

```text
agy-subagent-hub/
├── plugin.json                        # Antigravity 插件清单
├── mcp_config.json                    # MCP Server 默认配置（无本机硬编码路径）
├── mcp_config.example.json            # 常用环境变量示例，路径需按本机替换
├── package.json                       # Node ESM 元数据与测试脚本（零外部依赖）
├── assets/
│   └── logo.svg
├── scripts/
│   ├── worktree-environment.mjs       # 隔离工作树输入检查、按授权准备和清理
│   ├── execution-policy.mjs           # 项目授权、中转预算与主机升级
│   ├── delegate-policy.mjs            # 验证指引、临时缓存与时间提醒
│   ├── throughput.mjs                 # 委派吞吐与并发统计
│   ├── subagent-mcp-server.mjs        # 主 MCP Server（14 个常规工具 + 4 个 App 专用工具）
│   ├── job-protocol.mjs               # 会话租约、任务句柄、快照来源、等待预算及分页
│   ├── command-diagnostics.mjs        # 命令脱敏、空查询识别和重跑跟踪
│   ├── network-recovery.mjs           # 网络事件识别、时间补偿和审查重试条件
│   ├── version.mjs                    # 统一读取 plugin.json 版本
│   ├── codex-app-client.mjs           # Codex app-server 客户端、额度与网关探测
│   ├── codex-runner.mjs               # Codex CLI / 沙箱环境封装与回退执行器
│   ├── codex-wire.mjs                 # Codex JSON-RPC / 协议解析
│   ├── routing-policy.mjs             # Plus 优先路由、额度估算与 Astra/本地边界策略
│   ├── quota-cache.mjs                # 额度缓存与刷新；并发预占查询由 state-store 提供
│   ├── local-strata.mjs               # 本地 Strata Qwen4 生命周期、直连推理与 1-slot 队列
│   ├── git-worktree.mjs               # Detached Git Worktree 隔离、指纹、快照合成与合入
│   ├── workflow-guards.mjs            # UI/路径写范围守卫、契约文件与验证信号检测
│   ├── local-path-guard.mjs           # 路径规范化与 UNC/设备/越界路径拦截
│   ├── state-store.mjs                # SQLite WAL 状态库、会话、工件与进程锁
│   ├── subprocess-utils.mjs           # 子进程管理与超时/取消控制
│   ├── mcp-app-ui.mjs                 # 内联 MCP App 监控卡 UI
│   ├── wait-job.mjs                   # 等完成信号，必要时只读查询 SQLite，不领取正文
│   ├── test-subagent-hub.mjs          # Hub、真实 Git、模拟 app-server 与多进程测试
│   └── test-local-subagent.mjs        # 本地 Strata / 交接 / 调度台测试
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

- **Node.js `^22.13.0 || >=23.4.0`**（无额外启动参数即可加载 `node:sqlite`；本版主要在 Windows + Node 24 上验证；无需 `npm install`）
- **Git**（用于 diff 审计与 detached worktree 隔离）
- **Codex CLI**（云端、本地 Agent 和 Git 审查需要；纯 `subagent_direct` 不需要。可用 `CODEX_EXE_PATH` 指定可执行文件）
- **Sidecar SDK**（嵌入反重力时由宿主提供 `sidecar_sdk`；MCP 主服务、独立预览和测试不需要安装此包）
- **可选：本地 Strata Qwen4 服务**（默认 `http://127.0.0.1:8080`，用于 `$0` 离线直连与本地代理）
- **可选：本地 Relay / Gateway**（默认检测 `http://127.0.0.1:3425`，并在 `~/.codex/config.toml` 中配置对应 `my-codex` provider）

---

## 安装与配置 / Installation

### 1. 安装为 Antigravity 插件

**首次安装**：把包含目标版本 `plugin.json` 的完整目录放入 `~/.gemini/config/plugins/subagent-hub`，避免解压成两层 `subagent-hub/subagent-hub`。使用 Git 时，下列命令取得的是远端默认分支，不保证等于本地开发版。安装后检查清单中的版本。

```bash
git clone https://github.com/fuyutsuki4427/agy-subagent-hub.git ~/.gemini/config/plugins/subagent-hub
```

Windows PowerShell 示例：

```powershell
git clone https://github.com/fuyutsuki4427/agy-subagent-hub.git "$HOME\.gemini\config\plugins\subagent-hub"
```

**升级已有安装**：等在途任务结束，备份插件和数据目录，更新程序、资源与 Skill，保留本机 `mcp_config.json`。不要把旧工作树或数据库复制进插件源码目录。启用插件并重载 MCP 和 Sidecar；若不能分别重载，重启反重力。`plugin.json` 显示的是磁盘版本，MCP `initialize` 返回的 `serverInfo.version` 才是该进程加载的版本。

### 2. 按需配置环境变量

参考 [mcp_config.example.json](mcp_config.example.json)，只把需要的字段填入已装插件 `mcp_config.json` 的 `mcpServers.subagent-hub.env`。示例路径是占位符，不能原样使用。下表描述仓库默认值，不代表某台机器的实际覆盖值。

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `SUBAGENT_WORKTREE_DIR` | `<PLUGIN_DATA>/worktrees` | 自定义 detached Git worktree 存放目录（如放到非系统盘） |
| `SUBAGENT_HUB_DATA_DIR` | 见下方 | 手动启动时指定协调数据目录。MCP 显式传入的 `--data-dir` 优先 |
| `SUBAGENT_EXTRA_PATH` / `CODEX_EXTRA_PATH` | *(空)* | 注入到 Windows 沙箱子代理 `PATH` 中的额外 CLI 工具目录（分号分隔） |
| `SUBAGENT_STORE_PROMPTS` | `true` | 设为 `false` 后不再把新调度提示词写到任务记录的 `prompt` 字段；不清除历史、上下文、结果或宿主日志 |
| `SUBAGENT_HISTORY_MODE` | `full` | `metadata` 锁定调度台仅元数据视图；只影响展示和面板导出，不改变 MCP 存储策略 |
| `SUBAGENT_DISABLE_TRANSLATION` | `false` | `true` 禁止调度台外发翻译请求（含手动、自动及批量摘要），不改变主任务路由或清除缓存 |
| `ANTIGRAVITY_CONVERSATION_ID` | *(空)* | 宿主未传会话元数据时的备用标识；只适用于按对话独立启动的进程，切勿跨窗口写死同一个值 |
| `CODEX_EXE_PATH` | 自动探测 | 显式指定 `codex` 可执行文件路径 |
| `CODEX_DEFAULT_WAIT_MS` | `15000` | MCP 工具默认等待毫秒数，超时返回 `jobId` 与 `waitCommand` 避免 RPC 超时 |
| `SUBAGENT_WAIT_SLICE_SEC` | `150` | 生成的等待命令每次最多等待的秒数。设为 0 恢复按剩余执行预算等待 |
| `CODEX_DEFAULT_IDLE_TIMEOUT_SEC` | `300` | 委派任务无活动超时，`0` 禁用空闲超时，不取消任务总时限 |
| `CODEX_WARM_IDLE_MS` | `180000` | 常驻热启动 worker 空闲保活时间（ms） |
| `STRATA_BASE_URL` | `http://127.0.0.1:8080` | 本地 Strata OpenAI 兼容服务地址 |
| `SUBAGENT_LOCAL_MODEL` | `qwen4-35b-a3b-compact` | 本地推理模型 ID |
| `STRATA_START_SCRIPT` | *(空)* | 本地启动脚本，当前自动/手动拉起依赖 Windows `cmd.exe`；其他系统可自行启动 HTTP 服务 |
| `STRATA_AUTO_START` | `false` | 显式本地任务是否按需拉起服务；不阻止面板手动启动，探活和翻译不会拉起模型 |
| `STRATA_START_TIMEOUT_MS` | `90000` | 启动等待预算，最小有效值 `5000` |
| `STRATA_IDLE_STOP_MS` | `600000` | 托管拉起的本地服务空闲自动停止时间（ms，用于释放显存） |
| `MAGPIE_GATEWAY_URL` | `http://127.0.0.1:3425` | 本地网关地址。翻译使用 `/v1/responses`，要求 `x-magpie-provider: my-codex` 且 `x-magpie-model` 或响应 `model` 确认 Luna；缺失或冲突时拒收译文 |
| `CODEX_SUBSCRIPTION_ALLOWED_PLANS` | `plus` | 允许走官方订阅通道的 ChatGPT 计划列表（逗号分隔） |
| `CODEX_QUOTA_RESERVE_5H_PCT` | `10` | 5 小时额度安全保留水位（%） |
| `CODEX_QUOTA_RESERVE_WEEKLY_PCT` | `5` | 周额度安全保留水位（%） |
| `CODEX_QUOTA_ESTIMATE_SCALE` | `1.0` | 调整任务预估权重，不改变服务端额度 |
| `CODEX_QUOTA_PREFLIGHT_MAX_AGE_MS` | `30000` | 派单前允许复用的额度缓存时长 |
| `CODEX_SUBSCRIPTION_SOL_UPGRADE_TO_ASTRA` | `true` | 订阅路线的 Sol 是否升级为 GPT-6.3 Astra。中转路线仍保持 GPT-6.2 Sol。面板开关会写入共享路由设置 |
| `CODEX_PRICE_MULTIPLIER` | `0.15` | Relay 通道估算费用倍率 |
| `PORT` | `3789` | 独立预览监听 `127.0.0.1`；`0` 由系统分配端口 |
| `SUBAGENT_VIZ_TOKEN` | 随机生成 | 独立预览页面使用的 API 请求校验值，不用于把调度台开放到公网 |

MCP 协调目录按 `--data-dir` → `SUBAGENT_HUB_DATA_DIR` → `CODEX_SUBAGENT_DATA_DIR` → `PLUGIN_DATA` → `~/.gemini/antigravity/plugin_data/subagent-hub` 选择。宿主清单默认传 `--data-dir "${PLUGIN_DATA}"`。**独立启动时**，`npm run mcp` 不自动加载插件清单，`npm run viz` 则会用清单补齐未设置的环境变量。两端要查看同一批任务，需指向同一个数据目录。

## 第一次使用

先在反重力调用 `subagent_sessions`，参数为 `{}`。它只查询任务、会话和队列，不发起模型推理。需要核对云端额度时再调用 `subagent_quota`；它是预估，不是预订额度。

下面是一次本地 `subagent_direct` 的**工具参数**。需要已经就绪的 Strata，或者已配置并开启按需启动。返回内容仍须与输入逐字段核对。

```json
{
  "prompt": "只返回 JSON 对象，字段为 part 和 quantity。原文：part=AX-7。缺失字段填 null，不推断。",
  "responseFormat": "json_object",
  "reasoningEffort": "none",
  "waitMs": 0
}
```

如果返回 `status:"running"`，保存 `jobId`，按下方的等待流程取回结果。`json_object` 检查顶层是否为对象，不会自动判断 `quantity` 是否应该为 `null`。

### 独立预览与排查

在项目根目录执行 `npm run viz`，按终端输出的回环地址打开面板。`npm run mcp` 是 stdio 服务，需要 MCP 客户端，不是网页。需要诊断环境时可运行 `node scripts/subagent-mcp-server.mjs --doctor`；它会探测运行环境，不能代替真实模型验收。更多说明见[命令行与运维](skills/subagent-hub/references/cli-and-ops.md)。

---

## 提供的 MCP 工具 / MCP Tools

- `subagent_direct`：本地 Strata Qwen4 直连快通道
- `subagent_scout` 用于规划前的只读仓库调查和证据定位。
- `subagent_delegate`：单任务沙箱子代理（`local` / `sol` / `terra` / `astra`）
- `subagent_batch`：多任务并行与 `dependsOn` DAG 编排器
- `subagent_wait`：单任务/多任务等待、结果认领、引导（`steer`）或取消（`cancel`）
- `subagent_worktree_integrate`：Detached Git Worktree 冲突预检与合入
- `subagent_worktree_cleanup`：安全清理托管 worktree（默认阻止丢失未合入提交）
- `subagent_review`：非交互式 Git Diff 审查
- `subagent_maintenance` 仅执行宿主预先批准的二进制更新，参数为 `ticket`。
- `subagent_quota`：Plus 额度、可选本地网关与 Strata 实时状态查询及预检估算
- `subagent_trace`：分页查看任务执行时间线
- `subagent_sessions`：查看活跃/历史任务、持久会话与本地队列状态
- `subagent_list_models`：查询可用模型列表与简写映射
- `subagent_open_monitor`：打开伴侣状态卡并链接至 `sidecar://subagent-hub/subagent_viz/`

另有 4 个 App 专用工具：`subagent_app_telemetry`、`subagent_app_health`、`subagent_app_quota` 和 `subagent_app_control`。Sidecar 脱离 MCP 时可查看历史及预检冲突，但不会自行合入、清理工作树或启停 Strata。

### 任务和会话标识

| 标识 | 用在哪里 |
| :--- | :--- |
| `id` / `dependsOn` | 仅在一次批次内给步骤命名并声明依赖，名称为 1–64 个英文字母、数字、下划线或连字符 |
| `jobId` | 某次任务的等待、引导、取消、轨迹、工件引用与工作树操作 |
| `sessionKey` | 同一角色的多轮委派。`subagent_delegate` 支持 `run`、`compact`、`fork`、`close`；`fork` 另需 `targetSessionKey`。同一会话被占用时等上一轮结束 |
| 直连 `sessionKey` | `subagent_direct` 的独立消息历史，不是 Codex 线程。最多 20 个会话、空闲期限 30 分钟；`resetSession:true` 在新请求前重置历史 |

[精简调度规则](skills/subagent-hub/SKILL.md)与[高级调度参考](skills/subagent-hub/references/dispatch.md)分开加载。仅当用户明确要求联系已有的桌面会话时，才使用[桌面线程排队说明](skills/subagent-hub/references/desktop-session-queue.md)；该流程不产生 Hub 的 `jobId`。

## 有代码依赖的批次

在已有首个提交的项目中调用 `subagent_batch`。把 `cwd` 替换为目标仓库的绝对路径；省略时使用 MCP 进程的工作目录，不一定是编辑器当前项目。以下示例针对本项目，会启动模型任务，在独立工作树中改文档、补用例，再合成两份改动运行测试，最后只读审查合成结果。

```json
{
  "cwd": "C:/work/agy-subagent-hub",
  "maxConcurrency": 2,
  "waitMs": 0,
  "tasks": [
    {"id":"docs","sandbox":"workspace-write","worktree":true,"allowedPaths":["README.md"],"onViolation":"fail","prompt":"只在 README.md 补充本项目运行测试的常见问题。"},
    {"id":"tests","sandbox":"workspace-write","worktree":true,"allowedPaths":["scripts/test-local-subagent.mjs"],"onViolation":"fail","prompt":"只在 scripts/test-local-subagent.mjs 增加本地流终止条件的边界测试。"},
    {"id":"build","sandbox":"workspace-write","dependsOn":["docs","tests"],"dependencyMode":"snapshot","strictVerification":true,"prompt":"确认两个上游文件的更改均存在，不修改源码，单独执行 npm test 并报告结果。"},
    {"id":"review","kind":"review","dependsOn":["build"],"dependencyMode":"review","prompt":"核对合成后的文件和测试覆盖，列出仍未验证的情况。"}
  ]
}
```

批次容纳 1–12 个任务，`maxConcurrency` 为 1–8，默认 3；`failFast` 默认 `false`，依赖失败时跳过下游，独立节点可继续。设为 `true` 会请求中止其余节点，不会撤销已执行的写入。`dependsOn` 填批内步骤 `id`；`upstreamJobIds` 填已完成任务的 `jobId`，二者不能混用标识。

- `context` 仅把上游输出、路径清单、差异统计及验证信号复制到提示词，不会同步代码。显式与依赖上游合计最多 12 个，序列化工件总计不超过 512 KiB。缺失、失败、截断、无法验证的工件不满足依赖。`direct` 的 `length`、损坏数据帧和缺少终止证据均为失败。
- `snapshot` 仅用于隔离写者。来自同仓、同一提交的工作树在新工作树中合成；上游指纹变化、暂存歧义或补丁冲突即停止。`review` 要求一个有效上游工作树；多个独立写者先合成再审查。有代码父节点时写者和审查分别默认使用这两种模式，其他情形默认 `context`。手工 `upstreamJobIds` 本身不指定工作目录。
- Git 审查统一使用包含明确范围和审计规则的只读执行，支持未提交改动、`base` 或 `commit`。`base` 与 `commit` 互斥。
### 等待、认领与续读

1. 写任务和 Scout 长等待需显式传 `blocked:true`，详见上方 4.11.0 说明。`waitMs` 控制本次调用等待多久（并行纯 Scout 批次默认 0，其他调用默认 15,000 毫秒，最大 150,000 毫秒）；`timeoutSec` 控制任务执行预算（委派默认 900 秒，直连与审查默认 300 秒）。等待结束不等于任务超时。排队时间还可能拉长批次总耗时。
2. `waitCommand` 等待完成信号，并在需要时只读查询 SQLite。生成的命令使用 `--slice`，已到等待时限且确认仍在运行时也返回 `0` 和 `status:running`。退出码 `0` **不表示执行成功**；`2` 表示等待超时。它不领取正文，也不取消任务。
3. 调用 `subagent_wait` 传 `jobId` 或 `jobIds`（最多 16 个）。`mode:"any"` 等至少一个结束，`"all"` 在等待预算内等全部结束。检查每个结果及 `hasErrors`；下一次只传 `runningJobs` 中的 `jobId`。同步调用已经返回的结果也算已认领。
4. 结果回包以 512 KiB 为预算，与上游工件的大小限制相互独立。批量项标记 `paged:true` 时，把 `readWith` 直接作为 `subagent_wait` 参数；若单任务已返回第一页，则从 `nextOffset` 继续。按偏移量拼接 `output`。当 `remainingChars` 大于零时按 `readWith` 补齐缺口，再解析完整结果。偏移量是 UTF-16 位置，不是字节数。
5. `steer` 限一个支持引导的活动任务，需在持有该任务的 MCP 实例发起。停止后台任务需显式 `cancel:true`。`cancelling` 表示尚在收尾，不能据此判定已停止或写入已撤销。

### 验收与合入

- `worktree:true` 等价于 `worktreePolicy:"required"`，无 Git 或无 HEAD 时不会降级。明确传 `preferred` 才允许缺少 Git 基线时回到原目录；`off` 不申请新工作树。单写者未要求隔离时仍直接写入。严格范围策略和严格验证要求可审计的 Git 基线。范围检查是事后审计，不是文件系统权限沙箱。
- `strictVerification:true` 要求有效成功测试证据且无越界；`preset:"tdd-hardening"` 另要求同一目录同一命令先失败后通过。普通模式仅提供信号。**任务完成不等于通过验收**，应独立核对测试内容、输出和提交范围。
- 验收后只对 `build` 的 `jobId` 做 `mode:"check"`，确认 `canApply:true` 后再 `mode:"apply", cleanupAfter:false`，不要把各个父节点重复合入。检查 `applied`、`receiptSaved`、`cleanupStatus` 和主仓实际差异。已经 `applied:true` 时不要因后续失败而重放。`cherry-pick` 仅用于干净的提交型工作树及干净的目标，不能代替合成快照的 `apply`。暂存与未暂存重叠时先人工整理；空补丁、忽略文件、源变化等情况不自动清理。另行清理时 `force:true` 会丢弃未交付的内容，必须先明确确认。

---

## 运行测试 / Running Tests

```bash
npm test
```

也可以用 `npm run test:hub`、`npm run test:local` 分开运行，或直接调用以下脚本：

```bash
node scripts/test-subagent-hub.mjs
node scripts/test-local-subagent.mjs
```

4.6.0 在 Windows / Node.js 24.14.1 下通过 Hub 65 项、Local 与 Sidecar 38 项和执行策略 3 项，共 **106 项**。用例使用临时 Git 仓、独立 SQLite、模拟 app-server 和 HTTP/SSE 服务。面板脚本在模拟 DOM 中验证。实际宿主、真实云端推理、账单和本地显存释放需单独验收。

---

## 隐私与安全设计 / Privacy & Security

- 不要把本机配置、认证信息、翻译缓存、导出文件或运行态数据库提交到仓库。`mcp_config.json` 是已跟踪文件，升级、提交与打包前需检查本机差异。
- 协调数据存放在 `--data-dir`（默认 `~/.gemini/antigravity/plugin_data/subagent-hub`）。`hub-state.sqlite` 包含任务提示词（默认最多 16,000 个字符）、结果、工件、执行轨迹及持久会话。保留最近 50 条普通终态、活工作树关联记录及运行任务；超出条数的未领取结果至少保留 24 小时、已领取结果至少保留 35 分钟（自完成计）。工件与任务关联保留，另保留近期及最近 80 条工件。这不是定时销毁承诺。请妥善保管本地目录及备份。
- Sidecar 独立保存翻译缓存与偏好。完整视图会从宿主记录及本机线程元数据回填；仅元数据视图不加载这些正文，仍可见路径、任务标识、状态及统计等。当前会话无匹配时保持为空，可显式查看全部历史。
- 交互流每页 60 组，按需读取所选组的回复，瀑布图最多展示 24 项。**“导出范围”按当前对话或全部历史导出，不限于当前页、项目筛选或仅有改动的任务。** 分享前检查范围和正文。面板导出不是数据库备份。
- `auto` 路由要求两个额度窗口的有效值，按订阅任务统一预占；自动回退不会永久固定新会话的路由。旧会话如只存实际模型，显式指定 `model:"sol",route:"auto"` 恢复意图。账户窗口变化不等于单任务消耗，缺失的线程用量不摊入每轮，展示金额为估算而非账单。
- 对 `~/.codex/` 目录下的配置文件与状态文件仅做只读读取，从不直接修改用户本地 Codex 配置。
- **本地执行不代表翻译也离线。** 本地、云端、混合会话的面板翻译都会通过中转站发送待译提示词、对话和部分过程说明。批量译摘要只取当前页前 20 个会话的提示词摘要，每条最多 120 个字符。未开启自动翻译时，含本地任务的会话需要再次点击确认外发。
- 自动翻译只处理当前选中的会话。从旧翻译模型升级后须按项目或全局重新确认开启。旧版混合来源的译文和统计保留在旧缓存文件，不会混入 Luna 缓存。仅元数据视图禁用翻译。
- 仅限本机处理的资料请设 `SUBAGENT_DISABLE_TRANSLATION=true` 并重启调度台，也不要通过 `dependsOn` / `upstreamJobIds` 把本地结果交给云端任务。

---

## License

[MIT](LICENSE)
