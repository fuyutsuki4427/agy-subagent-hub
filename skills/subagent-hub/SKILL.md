---
name: subagent-hub
description: Before large repo reads, use read-only Terra scouts. Gemini plans, implements the frontend and independently verifies GPT code and reviews.
---

# Subagent Hub 4.5.1

Keep the Gemini model selected in Antigravity. Gemini owns requirements, plan, SPEC, interfaces, all frontend work (including mixed files, tests and debugging), and final decisions. Respect direct-only and offline requests. Never send local-only data. If relay is forbidden set route="subscription" on each cloud task.

## Short read-only work

Use the call shapes below directly. Avoid preloading tool schemas, reference files, quota or sessions. If needed inspect only the selected tool's missing fields. Use absolute cwd. Send focused questions and paths, never source dumps.

- Before broad reads (>5 files, cross-module or client/server), take a bounded inventory and use subagent_scout({cwd,prompt,waitMs:60000}). Terra medium, taskType="complex" for difficult dependencies (high). Frontend facts only. Use narrow local searches/slices for small or offline lookups. Reassess at ~15K new discovery tokens, stop broad reads around 30K.
- Requested Git audit only: subagent_review({cwd,uncommitted:true,prompt,waitMs:60000}) for working changes. Sol medium. Use the requested revision.
- For 2–3 independent checks use one subagent_batch({cwd,waitMs:60000,tasks:[{id:"facts",preset:"scout",prompt:question},{id:"audit",kind:"review",uncommitted:true,prompt:scope}]}). Include only requested steps. No automatic audit.
- Completed results are already claimed. Check each status. For a running short batch use subagent_wait({jobIds,mode:"all",waitMs:60000}) with returned IDs, then only runningJobs IDs. Single: use jobId. Never redispatch on timeout. Read further pages only if needed via readWith or resultOffset=nextOffset. Avoid progress-only turns.
- When the user asks why, include one targeted definition lookup for unexplained codes/enums in permitted project dictionaries, even known ignored business files if allowed. Pass that scope to Scout. If still unresolved and not searched, verify once locally. Respect explicit boundaries, exclude secrets/builds/dependencies, cite file:line or mark unknown.

**Independent acceptance.** Gemini decides whether to integrate GPT code or act on GPT audits. Compare actual diffs and findings against user requirements, surrounding code and tests. Verify triggers and reproduce material concerns when feasible. Accept, adapt, reject or defer each material claim. Explain important disagreements and unknowns. Never apply fixes or approve a change solely on GPT's verdict.

**Audit convergence.** Use subagent_review or read-only audit-strict/critical-review. Zero confirmed defects is valid. Separate incomplete inspection from a clean result. Before accepting a bug, check reachable triggers, guards, impact and reproduction or static proof. Prioritize P0/P1, normally address P2 and weigh P3 benefit against regression risk. Only accepted Confirmed Bugs are repair candidates within authorization. Verify material risks separately. Never turn suggestions into an automatic repair queue.

Stop after coverage. No automatic review loops. After a fix, pass auditContext={round:2,focus:"fix and direct regressions",prior:"stable issue IDs, triggers, decisions"} for a scoped recheck if needed. Round 3+ requires Gemini's reason for continuing. Do not repeat settled issues without material change. Preserve unresolved findings. See [audit policy](references/audit.md) for rechecks.

## Implementation

For backend work and long jobs use [dispatch](references/dispatch.md#implementation-and-background-jobs). Prefer 2–3 independent isolated writers with waitMs=0, required worktrees, narrow allowedPaths, protectUi=true and onViolation=fail. Verify before integration. Keep tightly coupled work together. No automatic privilege expansion. Local Qwen is opt-in. Never choose Astra high or above without explicit permission.

Read only the relevant section when needed. [Batch, sessions, local tools and monitor](references/dispatch.md) · [Routing](references/models-and-cache.md) · [CLI](references/cli-and-ops.md) · [Desktop threads on explicit request](references/desktop-session-queue.md).
