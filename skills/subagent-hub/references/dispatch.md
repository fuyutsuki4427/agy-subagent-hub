# Advanced dispatch

For high-risk work pass highRisk=true. When check returns candidate_required, run subagent_worktree_integrate with the same jobId, mode="verify", waitMs=0. Set targetMode="cherry-pick" for committed revisions. Collect the verification job via wait, recheck canApply, then apply the matching operation. If applied=true inspect targetVerified before cleanup and retain evidence for outstanding acceptance.

## Parallel investigation

Follow the Skill's first decision before bulk reads. Gemini owns scope, concurrency, reasoning effort and follow-ups. Use a focused question per step and reuse prior evidence. Example for a medium change with relay excluded

~~~json
{
  "cwd": "E:/example",
  "maxConcurrency": 4,
  "dataPolicy": "no-relay",
  "waitMs": 0,
  "tasks": [
    {"id":"storage","preset":"scout","route":"subscription","taskType":"complex","prompt":"Trace schema migration and old database invariants in db/. Cite tests."},
    {"id":"render","preset":"scout","route":"subscription","prompt":"Map render entry points, binding lookup and warning conditions in renderer/."},
    {"id":"ui","preset":"scout","route":"subscription","prompt":"Trace client state and event flow in components/. Facts only."},
    {"id":"api","preset":"scout","route":"subscription","prompt":"Map wire fields and validation at the IPC boundary. Cite both declarations."}
  ]
}
~~~

Assign one owner per shared contract. Keep reports short, usually 800–1500 tokens or less. Check each status and keep useful partial results. Follow up only on missing decisions. A timed-out wait leaves the job running. A failed or incomplete scout is not evidence of absence. Avoid duplicate submissions. Use a named delegate session only if one exists for that scope; otherwise send a narrow new question. For difficult root causes use a Sol scout with medium or complex/high effort. A scout stays factual. Gemini can commission a separate review of a concrete change when risk warrants.

## Implementation and background jobs

**Prefer parallel delivery.** Before dispatch, identify independent backend modules and tests. For background implementation, when at least two can proceed from the same base and quota permits, use one subagent_batch with 2–3 concurrent steps, waitMs=0 and separate required worktrees for writers. Give each step a short contract, exclusive write paths and an acceptance check. Gemini can do independent frontend work while they run. Keep small or tightly coupled changes together. A single writer can take the whole scoped change. Never duplicate work or relax permissions to increase concurrency.

For a large backend, freeze interfaces first. Split independent implementations by module. Assign shared entry points to one later owner. Use dependsOn plus dependencyMode=snapshot to compose code and run one integrated build/test pass before acceptance. Use context only for text. Avoid running a full cold build on every branch. Inspect failures before retrying and reuse successful outputs. See [audit and acceptance](audit.md).

1. For missing facts use fastsh first or a read-only scout. Gemini sets steps, paths, constraints and acceptance tests. Send Sol the plan once with absolute cwd. Choose verificationMode before dispatch. Use auto for routine build/test/fix, targeted with verificationCommands for bounded checks, static for source inspection or deferred for Gemini-run checks. Return evidence, blockers and plan changes to Gemini.
2. Set taskType and omit model/effort. routine = lookup, setup, builds, small edits or Git (Sol low). batch-scan = parallel facts (Terra medium). document = simple docs (Terra medium). standard = development, debugging, technical docs and normal reviews (Sol medium, default). complex outside scout = difficult engineering (Sol high). critical-review or audit-strict = Astra medium. Never select Astra high or higher tiers without an explicit user request.
   Use route=auto only if relay is allowed. Otherwise pin subscription or stay offline. For fresh ordinary Sol tasks set autoEscalate=true for at most one technical step. Return unresolved issues to Gemini. Local Qwen is opt-in for narrow verified extraction or offline work only.
3. Writers use sandbox=workspace-write, worktreePolicy=required, narrow backend allowedPaths, protectUi=true and onViolation=fail. Use forbiddenPaths for client folders. Require a Git baseline. Never silently widen access. For trusted installs or maintenance read [permissions](execution.md).
4. Use subagent_quota with brief=true only when needed. While independent work remains, keep working. Never bundle waits with edits. Collect once at a milestone using waitMs=0. At a real dependency use blocked=true for long writer or scout waits or execute waitCommand when idle. Exit 0 or 2 means call subagent_wait with waitMs=0. Exit 2 only ends a wait slice. Collect ready results with mode=any and continue only with runningJobs using the new waitCommand. Never resubmit on a wait timeout. Check scope, diff and test evidence before subagent_worktree_integrate check then apply. Keep the worktree until verified.
5. Size tasks by feature and expected output. Allow time for setup and tests. For large jobs, sandbox cache issues or repeated timeouts read [budgets and verification](#budgets-and-verification). Keep parallelism and splitting under Gemini's control.

## Primary Visual Command Center (`subagent_viz` Sidecar)

- **Primary panel**: [子代理调度台](sidecar://subagent-hub/subagent_viz/) — inspect batch status, select a job, then verify its path and base before any mutation. The Sidecar cannot integrate, clean or start/stop Strata without MCP. Translation always uses `my-codex/gpt-6-luna`, including for local and mixed groups. Automatic translation is opt-in per project. Set `SUBAGENT_DISABLE_TRANSLATION=true` to prevent translation requests for offline-only work.
- **History**: an empty current conversation is not a request for all history. The flow list pages 60 groups at a time; the waterfall shows up to 24 jobs. Export includes the full chosen conversation/history scope, even with a project filter applied.
- **Lightweight Companion Card**: `subagent_open_monitor` (`ui://subagent-hub/monitor.html`) provides an inline MCP App status/control summary card and links directly to the Sidecar command center.

## Choose a backend

| Tier | Tool & Parameters | Billing / Limits | Best-Fit Tasks | Hard Guardrails |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 0A · Local direct** | `subagent_direct` with `reasoningEffort: "none"` | Strata HTTP, one shared slot | Single-record extraction with `null` for missing fields, small testable expressions, offline candidate locations | Prefer a deterministic parser if available. Verify the original source and run tests. No images, tool execution, final reviews or policy adjudication. |
| **Tier 0B · Local Agent Sandbox (Opt-In Offline Only)** | `subagent_delegate(model: "local", sandbox: "read-only" \| "workspace-write", reasoningEffort: "low")` | **Local `\$0`** · Offline · 1-slot serial · Freeform `apply_patch` | **Opt-in offline-only** exploration or tightly scoped local-only mechanical edits when data cannot leave the machine | **Do NOT use as a routine coding, refactor, or Plus-saving backend.** Small-expression accuracy does not generalize to autonomous multi-file edits. Keep `read-only` unless offline policy mandates local writes; any `workspace-write` requires strict `allowedPaths`/`protectUi: true` + `worktree: true` + independent executable tests. No parallel fan-out; no images. |
| **Tier 1 · Cloud primary (`sol`)** | `subagent_delegate` with `model: "sol", route: "auto"` | Eligible subscription first, otherwise configured relay | Multi-file implementation, concurrency, independent checks and multimodal input | Check `subagent_quota` for large batches. Do not authorize an unapproved relay by assuming `auto` means subscription only. |
| **Tier 2 · Cloud Scout & Batch (`terra`)** | `subagent_batch` / `subagent_scout` / `subagent_delegate(sandbox: "read-only", preset: "scout")` | Plus subscription with relay fallback | Parallel factual `file:line` inventories, references and impact analysis; isolated mechanical edits only with a precise spec | Keep small lookups in `fastsh`; Gemini owns decisions and the detailed implementation plan. Sol or Astra may investigate root causes. |
| **Tier 3 · Astra** | critical-review or audit-strict | Subscription first with approved relay fallback | Important reviews and strict audits | Automatic ceiling medium. Higher effort only by explicit user request. |

## Dispatch, wait and integrate

1. **Dispatch**: Batches of two or more scouts alone default to zero wait. Other calls default to 15,000 ms (maximum 150,000). Set an explicit inline wait only at a dependency. Use `waitMs: 0` for background dispatch. If still running, save the returned `jobId` or `jobIds` and `waitCommand`. A disconnected RPC does not cancel already-started work. Use `subagent_wait({ jobId, cancel: true })` to request cancellation, then confirm termination. `steer` requires a single active, steerable job on its owning MCP instance.
2. **DAG**: `subagent_batch` accepts 1–12 tasks. Use unique step IDs (1–64 letters, digits, `_` or `-`); `dependsOn` takes these IDs, not job UUIDs. `maxConcurrency` is 1–8 (default 3). `failFast` defaults to false; failed dependencies stop descendants. Enabling it requests cancellation of other tasks, not rollback.
   - `worktree: true` and multi-writer defaults require isolation. Use `worktreePolicy: "required"` for a single writer as well. Do not opt into `preferred` (direct fallback without Git/HEAD) or `off` (no new checkout) without authorization. Start from a committed base. Strict path checks and strict verification require a usable baseline.
   - `dependsOn` and `upstreamJobIds` copy successful, complete artifacts into model context (12 upstream IDs and 512 KiB total). This costs input tokens and is not independent verification. Do not forward local-only material to a cloud task.
   - `dependencyMode: "context"` transfers text, not code. For `A + B → build → review`, use isolated writers A and B, a `workspace-write` build node with `dependsOn: ["A","B"], dependencyMode: "snapshot"` and a read-only `kind: "review"` node with `dependsOn: ["build"], dependencyMode: "review"`. Use one repository and base commit; resolve conflicts explicitly. Only integrate the composed build snapshot.
   - Select `strictVerification: true` for test-gated writers. Require the actual tests to pass, and a same-command red→green pair for `preset: "tdd-hardening"`. Inspect the commands, assertions and scope manually. A completed task or review is not an acceptance decision.
   - When blocked, use `waitCommand` as returned. Generated --slice waits return exit 0 for ready results or confirmed running jobs. Check status and collect either way; exit 2 ends only that wait. Claim via `subagent_wait`, checking `isError`, `hasErrors` and individual statuses. Repeat only with IDs from `runningJobs`. A synchronous reply already claims its results. For `paged:true`, use the supplied `readWith` or `subagent_wait({jobId, resultOffset: nextOffset})` until `remainingChars` reaches zero. A skipped page leaves a gap. Resume from `readWith` in the reply or `recentJobs[].unread` in `subagent_sessions`. Concatenate `output` without adding separators before parsing.
3. **Safe Worktree Integration (`subagent_worktree_integrate`)**: Before cleaning up a `worktree: true` task, inspect and integrate its edits back into `originRepoRoot`:
   - `subagent_worktree_integrate({ jobId, mode: "check" })`: Checks patch applicability, scope recovery, delivery, verification, snapshot and target availability. Require `canApply:true`. Inspect `blockers` on failure. A clean patch may still be blocked.
   - After approval, use `subagent_worktree_integrate({ jobId, mode: "apply", cleanupAfter: false })`. Use `"cherry-pick"` only for committed-only changes and a clean target. If `applied` is true, never replay solely because `receiptSaved` is false or `cleanupStatus` reports a problem.
   - Check the actual target diff and tests before requesting separate cleanup. An empty patch does not prove delivery. Reconcile divergent staged and working versions, ignored files and later edits first. Never force-discard uncommitted or unintegrated work without explicit user authorization.
4. **Local Strata Qwen4 Discipline (`127.0.0.1:8080`)**:
   - **Check verification cost first**: require bounded input, an explicit schema/spec and a deterministic check. If a reviewer must re-read the whole document, skip the local extraction step. Never send local-only input or outputs to another provider without permission.
   - **Startup and idle release**: `STRATA_AUTO_START` defaults to false. Explicit local tasks start the configured Windows script only if opted in. Manual start is independent of auto-start. Translation never starts the service. Only managed instances are eligible for idle shutdown (default 10 min).
   - **Effort and budget**: `subagent_direct` accepts `none`, `low`, `medium` or `high`, default `none`. Other efforts reserve answer space unless `reasoningBudgetTokens: 0` disables that budget. A token-limit stop, missing terminal evidence, invalid requested JSON or empty answer fails the turn. Do not increase effort automatically or treat valid JSON as factually correct.
   - **One shared slot**: local direct and agent tasks share `strata:slot` in one coordinator directory. Dashboard translation never acquires this slot. A direct `sessionKey` reuses message history, not a Codex thread or a guaranteed KV cache. Do not dispatch duplicate jobs while the first is queued.

## Example for a large mixed project

Adapt this example to the work. Skip unnecessary handoffs. For broad discovery, scout large repositories with focused read-only questions. Frontend facts are allowed. Use fastsh slices for decisive lines and leave frontend work to the selected Gemini model.

1. **Step 1 — Split mixed work at the API boundary**: Gemini defines the interface and owns the client. Give Sol a coherent backend change with its tests when the handoff pays off. Gemini can handle a tiny low-risk fix directly. Keep files that mix client and server code with Gemini. Ask workers to report interface gaps without patching the client.
2. **Step 2 — Recon, Digestion & Contract Distillation (`SPEC.md` + `contractFiles`)**:
   - For large multi-module repos where cloud processing is allowed, use parallel read-only `terra` tasks (`preset: "scout"`) to map `file:line` anchors, call chains and existing tests; hand off small factual reports via `upstreamJobIds` / `dependsOn` or inspect their outputs directly.
   - Keep `SPEC.md` distillation, policy/clause precedence, and final architectural/security judgment with **Gemini** exclusively. Use `subagent_direct` (`\$0`, `reasoningEffort: "none"`) only for deterministic-checked fixed-template extraction or offline rough pointers.
   - Lock schemas, invariants, and `Accepted Requirements` in `SPEC.md` via `contractFiles: ["SPEC.md"]`.
3. **Step 3 — Scoped Execution, DAG Fan-Out & Verification**:
    - For each writer, including batch steps, use `sandbox: "workspace-write"`, `worktreePolicy: "required"`, narrow backend `allowedPaths`, `protectUi: true` and `onViolation: "fail"`. Exclude project-specific client paths with `forbiddenPaths`. Do not use `allowUiPaths` to delegate frontend work. Scope checks audit Git changes after execution. A shared directory is not automatically restored.
   - Parallel / staged pipeline: `subagent_batch` + `subagent_wait({ jobIds, mode: "all" | "any" })`.
   - Only once blocked on long background jobs returning `status: "running"`, run the provided `waitCommand` and then claim via `subagent_wait(..., waitMs: 0)`. Do not substitute a fixed 600s timeout for a multi-stage batch.
   - When independent review is useful, inspect the exact checkout with `subagent_review`. All reviews use read-only execution with explicit scope and the [shared audit policy](audit.md). Pass auditContext on each recheck, including batch steps.
   - After independent verification use `subagent_worktree_integrate({ jobId, mode: "check" })` → `mode: "apply", cleanupAfter: false`.
4. **Step 4 — Plain-Language Acceptance Reflow (Gemini Only)**: Verify `[Route: ...]`, `[GitDiffStat]`, `[ScopeViolation]`, `[VerificationSignal]`, and `[Tokens: ...]`, then report concisely to the user.

## Budgets and verification

Apply these options to `subagent_delegate` runs or individual delegate steps in `subagent_batch`. Group related changes and tests by feature. Split at independent boundaries when that reduces review and context cost. File counts alone are a poor estimate.

Prefer automatic budgets. A delegate gets 900s, or 1800s for a workspace writer with taskType="complex" or strictVerification and a prompt of at least 6000 characters. Cloud delegates get up to 180s of additional time for observed transport events, capped at 30s per event. Explicit timeoutSec disables this grace unless networkGraceSec (0–180) is given. Idle timeout and cancellation still apply. Read-only subscription reviews can retry one untouched transport failure within their existing deadline.

To continue an eligible failed or timed-out ephemeral writer, keep its worktree. Call subagent_delegate individually with continueJobId, sandbox="workspace-write", original cwd, the same scope lists in order, contracts, preset, verification and execution permissions. Include the original goal and remaining checks in the new prompt. Only the latest unchanged snapshot qualifies. Never combine this option with persistent sessions or a snapshot DAG. If refused, inspect the worktree and cause before proceeding.

Existing directories in allowedPaths and forbiddenPaths are recursive. Spell new directories as dir/**. For [Scope recovery] only, inspect every rolled-back path against the authorized plan. If all are in scope, append exactly the reported files in order to the original allowedPaths and keep everything else unchanged. Avoid directory globs for this retry. The Hub restores those files inside the retained worktree. Review the full diff and rerun tests before integration. Do not force cleanup unless discarding the recovery is intended.

| Expected output tokens | Starting timeoutSec |
|---|---|
| Up to 5k | 300 |
| 5–12k | 600 |
| 12–20k | 900 |
| 20–30k | 1200–1800 |
| Over 30k | Consider separate deliverables |

These are estimates. Allow for setup, reasoning, tools, tests and retries. Use `subagent_sessions({throughputOnly:true})` to calibrate against retained visible delegates. Compare like models, routes and outcomes. Peak overlap includes other models and tool time. Tiny samples and overlapping tasks cannot prove throttling. Never automatically reduce concurrency on this signal.

- Map each required change to an entry in `deliverables` (1–24, workspace-write). Example: `[{"path":"src/db.rs","added":"fn migrate_platforms"},{"path":"tests/db.rs","added":"fn migrates_legacy_platforms"}]`. Paths are repository-relative using /, case-sensitive. Each file needs nonempty added text and each optional literal must appear on an added line. Choose clean files and unique symbols. Verify coverage and assertions separately. Keep the same ordered list when continuing after failure. Inspect [Incomplete delivery] even when commands passed.
- `verificationMode` guides the worker by prompt. Strict targeted jobs additionally require separate successes for all listed commands in the current checkout after edits. Include a recognized test. `auto` keeps ordinary checks. `targeted` requires `verificationCommands` with 1–8 exact single-line commands. Include a real test for `strictVerification`. Use `auto` for `tdd-hardening`.
- For Android with inaccessible shared caches, select `static` for source/diff inspection or `deferred` to write code and tests only. Omit strict verification in both modes. Do not request compiler workarounds. Gemini runs the outstanding checks independently before acceptance. The prompt cannot enforce a command allowlist.
- For trusted workspace writers choose only needed temporary caches, e.g. `isolateCaches:["go"]`. Options are go, gradle, cargo, python and npm. Each job gets a fresh writable temp directory and a cold worker. Never store deliverables there. Gradle user home isolation can require downloads. For Gradle project caches use an explicit external project-cache-dir under that temporary home if appropriate. Respect network policy.
- At 30%, 15% and 5% remaining, Hub attempts to steer the worker toward completion. Enabled by default for budgets of 300s or more. Set `budgetReminders:false` to disable. Steering can fail or arrive late. The deadline and verification gates still apply.

## Parallel backend example

For a Rust application, Gemini defines the DTOs and IPC contract. If these are missing from the base, prepare a shared foundation first. Give database and parser modules to separate Sol writers on the same base with exclusive paths. Run isolated unit tests where possible. If a branch cannot compile alone, mark its checks deferred. Compose both outputs in a snapshot node that owns shared registration files and runs the complete offline tests with strict verification. Review and integrate the combined snapshot once. Reduce concurrency for shared hardware, limited quota, or competing builds. Never send a partial branch to final acceptance.

Generated wait commands default to 150-second slices to leave headroom under the observed 180-second host timeout. A slice ending leaves execution and queue deadlines alone. Use mode=any for early collection and mode=all for explicit barriers. Do not send dummy prompts to refresh caches.

For auto/targeted writers the Hub infers Cargo, Go and Python caches from manifests or targeted commands. npm and Gradle isolation is inferred only for targeted commands without --offline. An explicit isolateCaches array replaces inference, including [] to disable it. Keep the supplied environment. Do not widen allowedPaths to cover build trees. In an isolated Tauri checkout, the Hub can restore two tracked generated schemas after successful Cargo verification. Explicit deny rules still win.

### Independent acceptance

Gemini retains the decision on every proposed integration and review finding. Check the actual patch, scope, compatibility, relevant tests and failure paths. For an audit claim, locate the cited code in the intended revision and check the trigger and impact. A passing report alone cannot prove acceptance. A severity label alone cannot justify a fix. Accept supported changes, adapt partial ones, reject false positives and flag missing evidence. Explain consequential choices and remaining risks to the user.

## Primary MCP Tools (`subagent-hub` v4.17.2)

- `subagent_scout`: supply absolute `cwd`, `prompt` and optionally `route`, `waitMs`, `taskType` (standard → Terra medium, complex → Terra high). For parallel scans use `preset: "scout"` on each read-only delegate step. Use `subagent_wait` on each unread jobId/resultOffset, then readWith until remainingChars reaches zero.
- `subagent_direct`: HTTP request to Strata (`prompt`, `systemPrompt`, `files`, `upstreamJobIds`, `cwd`, `model`, `reasoningEffort`, `reasoningBudgetTokens`, `maxTokens`, `temperature`, `responseFormat`, `sessionKey`, `resetSession`, `waitMs`, `timeoutSec`). Pass the local server's model ID if overriding its default. Do not pass `route` or `sandbox`.
- `subagent_delegate`: sandboxed task with `worktreePolicy`, `strictVerification`, path guards, `contractFiles`, `upstreamJobIds`, `preset`, `route`, `reasoningEffort`, `images` (cloud only), `outputSchema`, `timeoutSec` and `idleTimeoutSec`. For a persistent `sessionKey`, `action` can be `run`, `compact`, `fork` (requires `targetSessionKey`) or `close`. A busy key must not be used concurrently.
- `subagent_batch`: one DAG with `tasks`, `maxConcurrency`, `failFast`, shared `contractFiles` and `waitMs`. Set `dependencyMode` on the child task. Task schemas differ from standalone tools: do not pass session actions, images or `outputSchema` as task fields.
- `subagent_wait`: use `jobId` for one task, `jobIds` for 1–16 tasks with `mode: "any" | "all"`, or `jobId` plus `resultOffset` for an already paged result.
- `subagent_worktree_integrate`: Conflict-check and integrate detached Git worktree edits (`jobId` or `sessionKey`, `mode: "check" | "apply" | "cherry-pick"`, `cleanupAfter`).
- `subagent_worktree_cleanup`: Remove a managed detached Git worktree (`jobId` or `sessionKey`, `force`; blocks accidental loss of unintegrated commits when `force: false`).
- `subagent_review` defaults to Sol medium. Pass `taskType: "critical-review"` for Astra medium. Supports auditContext, upstreamJobIds, uncommitted, base and commit.
- `subagent_quota`: Live Plus 5h/weekly quota (with cross-process SQLite reservation) + Magpie gateway + passive Local Strata health probe & preflight estimator.
- `subagent_trace`: Paginated chronological execution trace (`jobId`, `types`, `offset`, `limit`).
- `subagent_sessions`: Active/recent jobs, persistent sessions, persisted `directSessions`, warm workers, and local 1-slot queue state.
- `subagent_list_models`: List available Codex models and plugin routing shorthands.
- `subagent_open_monitor`: open the companion status card and link to [子代理调度台](sidecar://subagent-hub/subagent_viz/). The four `subagent_app_*` endpoints are UI-only, not general dispatch tools.

- `subagent_maintenance`: apply a host-approved update ticket once. See [execution policy](execution.md).
