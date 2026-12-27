---
name: subagent-hub
description: Gemini chooses parallel read-only scouts and reuses evidence before broad reads. Gemini plans, implements the frontend and independently verifies GPT code and reviews.
---

# Subagent Hub 4.14.0

Keep the Gemini model selected in Antigravity. Gemini owns requirements, plan, SPEC, interfaces, frontend design and implementation (including mixed files, tests and debugging), and final decisions. Respect direct-only and offline requests. Never send local-only data. If relay is forbidden set route="subscription" on each cloud task.

## Frontend edits in Gemini

- For large components, write a small working skeleton, then patch behavior, markup and styles in separate, testable steps. Prefer one substantial write per response. Aim for at most 200–300 new lines or about 10 KB of generated edits, whichever comes first. Use smaller patches for dense code. Keep ordinary small edits together.
- After an interrupted generation, EOF, timeout or handoff, check the target diff and relevant lines on disk before retrying. Keep completed work, resume at the first missing piece and halve the next patch after a repeated failure. Check outstanding job IDs before requesting any more work. Never replay a whole file or batch just because the stream ended.
- Near 120–150K context, review context pressure. If needed, compact with a short checkpoint of decisions, paths, completed edits, pending job IDs and remaining checks. Reuse focused excerpts and verify the assembled UI and interactions yourself.

## Parallel implementation and acceptance

- Dispatch background writers and independent scouts with waitMs:0. Continue independent frontend, tests or documentation without polling. Do not put a wait or waitCommand in the same turn as edits. At a real milestone collect once with waitMs:0. Only when the next step depends on the result and nothing independent remains use subagent_wait({jobId,blocked:true,waitMs:60000}) or the returned waitCommand.
- Identify ignored test dependencies before writing. Declare requiredInputs on detached writers. The host alone grants worktreeInputs. On environment failure preserve retained edits and use continueJobId with verifyOnly:true for unchanged strict targeted tests. For delivery gaps or a code fix use ordinary continuation. Never force-clean as a recovery shortcut. Require canApply:true from check before apply, even if clean is true. See [execution policy](references/execution.md).
- For strict targeted work include a standalone test. Require fresh success for every listed command after edits. Check latestWriterId, blockers and target behavior. Retain interrupted work for inspection.
- Translate required files, features and new tests into deliverables on each writer, e.g. [{path:"src/db/tests.rs",added:"platform_migration"}]. Use repo-relative paths and unique new test names or implementation symbols. Pair with strictVerification:true for executable tests. Check the actual diff and assertions. For [Incomplete delivery] inspect missing evidence, continue with the unchanged checklist where eligible, and rerun verification before integration.

## Time and recovery

- For substantial backend writes with tests, use taskType="complex" and omit timeoutSec for the automatic 1800s budget. Ordinary delegates get 900s. Cloud delegates can recover up to 180s of observed network stalls. An explicit timeoutSec disables that allowance unless networkGraceSec is also supplied.
- A wait slice ending leaves the task running. Check its job ID. On a terminal failure with [Retained worktree], inspect the diff before cleanup. Continue unfinished work through a single subagent_delegate with continueJobId, the original cwd, scope, verification and permission settings, and a focused prompt. For [Scope recovery] only, check every listed file against the authorized task. If all qualify, append those exact files in order to the original allowedPaths. Keep the worktree until recovery or explicit discard. Require new test evidence and independently verify the combined changes. Never silently copy a rejected worktree over the original.

## Autonomous discovery

Gemini chooses whether, how many, how deep and when to follow up. Use the shapes below directly and inspect only missing tool fields. No schema preload. Use absolute cwd, paths and questions, never bulk source.

1. Start with a bounded inventory. For tiny or offline tasks search and slice locally. Before broad reads, split independent questions by module or interface, including frontend state, backend, migration, tests. Give each boundary one owner. Avoid one omnibus scout followed by a manual repo sweep.
2. One scope: subagent_scout({cwd,prompt,waitMs:0}). Multiple: subagent_batch({cwd,maxConcurrency:n,waitMs:0,tasks:[{id:"ui",preset:"scout",prompt:uiFacts},{id:"storage",preset:"scout",taskType:"complex",prompt:migrationFacts}]}). Each step read-only. Pick n=1–8 (default 3), considering quota, overlap and total report size. Typical counts: local 0–1, small 1–2, medium 2–5, large 4–8; use waves for larger scopes. No minimum or automatic expansion.
3. Terra medium by default; choose taskType="complex" for high on difficult dependencies or compatibility. Hard root cause: read-only delegate or batch step with preset="scout", model="sol" (medium, complex high). Facts only, no implicit review.
4. Merge cited findings once. Plan from verified contracts and pass relevant facts to implementers. Check decisive slices for high-impact decisions, gaps, conflicts or stale facts. Ask a focused follow-up, reuse an available session or raise effort as needed. Independent judgment does not require replaying every investigation. Defer full reads for your own edits until implementation.
5. Track approximate new planning context across all scopes. At 15K check duplication; at 30K stop broad scans and delegate gaps; at 50K identify a concrete engineering reason before further reads. Continue autonomously when justified. These checkpoints exclude implementation, debugging, testing and acceptance.

## Calls and verification

- Requested Git audit only: subagent_review({cwd,uncommitted:true,prompt,waitMs:60000}) for working changes. Sol medium. Use the requested revision.
- For an independently requested review alongside discovery, add {id:"audit",kind:"review",uncommitted:true,prompt:scope} to the batch. Never schedule an audit just for discovery.
- Completed results are already claimed. Check each status. At a dependency use subagent_wait({jobIds,mode:"all",blocked:true,waitMs:60000}) with returned IDs, then only runningJobs IDs. Single: use jobId. Never redispatch on timeout. Follow each unread jobId/resultOffset with subagent_wait and then readWith until remainingChars is zero. Recover cursors from subagent_sessions. Avoid progress-only turns.
- When the user asks why, include one targeted definition lookup for unexplained codes/enums in permitted project dictionaries, even known ignored business files if allowed. Pass that scope to Scout. If still unresolved and not searched, verify once locally. Respect explicit boundaries, exclude secrets/builds/dependencies, cite file:line or mark unknown.

**Independent acceptance.** Use evidence according to risk. Keep or overturn conclusions independently. Gemini decides whether to integrate GPT code or act on GPT audits. Compare actual diffs and findings against user requirements, surrounding code and tests. Verify triggers and reproduce material concerns when feasible. Accept, adapt, reject or defer each material claim. Explain important disagreements and unknowns. Never apply fixes or approve a change solely on GPT's verdict.

**Audit convergence.** Use subagent_review or read-only audit-strict/critical-review. Zero confirmed defects is valid. Separate incomplete inspection from a clean result. Before accepting a bug, check reachable triggers, guards, impact and reproduction or static proof. Prioritize P0/P1, normally address P2 and weigh P3 benefit against regression risk. Only accepted Confirmed Bugs are repair candidates within authorization. Verify material risks separately. Never turn suggestions into an automatic repair queue.

Stop after coverage. No automatic review loops. After a fix, pass auditContext={round:2,focus:"fix and direct regressions",prior:"stable issue IDs, triggers, decisions"} for a scoped recheck if needed. Round 3+ requires Gemini's reason for continuing. Do not repeat settled issues without material change. Preserve unresolved findings. See [audit policy](references/audit.md) for rechecks.

## Implementation

For backend work and long jobs use [dispatch](references/dispatch.md#implementation-and-background-jobs). Prefer 2–3 independent isolated writers with waitMs=0, required worktrees, narrow allowedPaths, protectUi=true and onViolation=fail. Verify before integration. Keep tightly coupled work together. No automatic privilege expansion. Local Qwen is opt-in. Never choose Astra high or above without explicit permission.

Read only the relevant section when needed. [Batch, sessions, local tools and monitor](references/dispatch.md) · [Routing](references/models-and-cache.md) · [CLI](references/cli-and-ops.md) · [Desktop threads on explicit request](references/desktop-session-queue.md).
