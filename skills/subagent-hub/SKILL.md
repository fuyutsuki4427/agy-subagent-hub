---
name: subagent-hub
description: >-
  Subagent Hub v3.2.0 for Gemini 4: dispatch cloud Codex and local Strata Qwen4 tasks, coordinate DAGs, automatically hand off successful outputs, compose detached Git snapshots, verify test evidence, review code, and manage worktrees and sessions in the Antigravity dispatch console.
---

# Subagent Hub (Gemini Orchestrator → Local Qwen4 / Cloud Sol · Terra · Astra · v3.2.0)

Gemini 4 owns user communication, frontend work and final acceptance. For frontend-only requests, work directly without dispatching Hub jobs. Gemini designs, implements, debugs, tests and visually verifies the frontend, including client state, API bindings, interactions and styling. Keep this ownership even when quota is low.

For non-frontend work that may use cloud processing, give Sol the goal, constraints and acceptance checks in one assignment. Let Sol investigate, plan, implement, build, test and fix routine failures within the authorized scope. Request a short report with changes, test evidence, remaining risks and blockers. Escalate persistent technical problems and independent audits to Astra. Return decisions about requirements, permissions and final acceptance to Gemini. Pass the intended absolute `cwd`; an omitted `cwd` can refer to the server's launch directory.

Load only the relevant reference: [models and quota](references/models-and-cache.md), [CLI and operations](references/cli-and-ops.md), or [existing Desktop thread](references/desktop-session-queue.md). The Desktop path requires an explicit request; it is not a Hub session.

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
| **Tier 2 · Cloud Scout & Batch (`terra`)** | `subagent_batch` / `subagent_delegate(model: "terra", sandbox: "read-only", preset: "scout", reasoningEffort: "low"\|"medium")` | Plus subscription with relay fallback | Parallel factual `file:line` inventories, references and impact analysis; isolated mechanical edits only with a precise spec | Keep small lookups in `fastsh`; leave ambiguous decisions and root-cause work to Gemini 4 / `sol` / `astra`. |
| **Tier 3 · Cloud Audit & Escalation (`astra`)** | `subagent_review` / `subagent_delegate(preset: "audit-strict")` (default `gpt-6.3-astra`, `reasoningEffort: "medium"`) or explicit `model: "astra"` | Eligible subscription first (`gpt-6.3-astra`), otherwise configured relay (`my-codex/gpt-6.3-astra`) | Dedicated code review & strict audits (default `medium`), plus stubborn root-cause bugs or deep architectural knots (`high`/`xhigh`) | Use `preset: "audit-strict"` on a read-only **delegate**, not on `subagent_review`. Raise effort above `medium` only when warranted; check `subagent_quota` for large batches. |

## Dispatch, wait and integrate

1. **Dispatch**: the default `waitMs` is 15,000 (maximum 150,000). Use `waitMs: 0` for background dispatch. If still running, save the returned `jobId` or `jobIds` and `waitCommand`. A disconnected RPC does not cancel already-started work. Use `subagent_wait({ jobId, cancel: true })` to request cancellation, then confirm termination. `steer` requires a single active, steerable job on its owning MCP instance.
2. **DAG**: `subagent_batch` accepts 1–12 tasks. Use unique step IDs (1–64 letters, digits, `_` or `-`); `dependsOn` takes these IDs, not job UUIDs. `maxConcurrency` is 1–8 (default 3). `failFast` defaults to false; failed dependencies stop descendants. Enabling it requests cancellation of other tasks, not rollback.
   - `worktree: true` and multi-writer defaults require isolation. Use `worktreePolicy: "required"` for a single writer as well. Do not opt into `preferred` (direct fallback without Git/HEAD) or `off` (no new checkout) without authorization. Start from a committed base. Strict path checks and strict verification require a usable baseline.
   - `dependsOn` and `upstreamJobIds` copy successful, complete artifacts into model context (12 upstream IDs and 512 KiB total). This costs input tokens and is not independent verification. Do not forward local-only material to a cloud task.
   - `dependencyMode: "context"` transfers text, not code. For `A + B → build → review`, use isolated writers A and B, a `workspace-write` build node with `dependsOn: ["A","B"], dependencyMode: "snapshot"` and a read-only `kind: "review"` node with `dependsOn: ["build"], dependencyMode: "review"`. Use one repository and base commit; resolve conflicts explicitly. Only integrate the composed build snapshot.
   - Select `strictVerification: true` for test-gated writers. Require the actual tests to pass, and a same-command red→green pair for `preset: "tdd-hardening"`. Inspect the commands, assertions and scope manually. A completed task or review is not an acceptance decision.
   - Use `waitCommand` as returned. Exit 0 means the wait condition was met, not that the jobs succeeded; exit 2 ends only that wait. Claim via `subagent_wait`, checking `isError`, `hasErrors` and individual statuses. Repeat only with IDs from `runningJobs`. A synchronous reply already claims its results. For `paged:true`, use the supplied `readWith` or `subagent_wait({jobId, resultOffset: nextOffset})` until `nextOffset` is null. Concatenate `output` without adding separators before parsing.
3. **Safe Worktree Integration (`subagent_worktree_integrate`)**: Before cleaning up a `worktree: true` task, inspect and integrate its edits back into `originRepoRoot`:
   - `subagent_worktree_integrate({ jobId, mode: "check" })`: Non-destructively verifies binary/3-way patch applicability using a temporary `GIT_INDEX_FILE`.
   - After approval, use `subagent_worktree_integrate({ jobId, mode: "apply", cleanupAfter: false })`. Use `"cherry-pick"` only for committed-only changes and a clean target. If `applied` is true, never replay solely because `receiptSaved` is false or `cleanupStatus` reports a problem.
   - Check the actual target diff and tests before requesting separate cleanup. An empty patch does not prove delivery. Reconcile divergent staged and working versions, ignored files and later edits first. Never force-discard uncommitted or unintegrated work without explicit user authorization.
4. **Local Strata Qwen4 Discipline (`127.0.0.1:8080`)**:
   - **Check verification cost first**: require bounded input, an explicit schema/spec and a deterministic check. If a reviewer must re-read the whole document, skip the local extraction step. Never send local-only input or outputs to another provider without permission.
   - **Startup and idle release**: `STRATA_AUTO_START` defaults to false. Explicit local tasks start the configured Windows script only if opted in. Manual start is independent of auto-start. Translation never starts the service. Only managed instances are eligible for idle shutdown (default 10 min).
   - **Effort and budget**: `subagent_direct` accepts `none`, `low`, `medium` or `high`, default `none`. Other efforts reserve answer space unless `reasoningBudgetTokens: 0` disables that budget. A token-limit stop, missing terminal evidence, invalid requested JSON or empty answer fails the turn. Do not increase effort automatically or treat valid JSON as factually correct.
   - **One shared slot**: local direct and agent tasks share `strata:slot` in one coordinator directory. Dashboard translation never acquires this slot. A direct `sessionKey` reuses message history, not a Codex thread or a guaranteed KV cache. Do not dispatch duplicate jobs while the first is queued.

## Gemini + Subagent 4-Step Relay Workflow

1. **Step 1 — Split mixed work at the API boundary**: Gemini defines the interface and owns the client. Delegate server logic and server tests separately. Keep files that mix client and server code with Gemini. Ask workers to report interface gaps without patching the client.
2. **Step 2 — Recon, Digestion & Contract Distillation (`SPEC.md` + `contractFiles`)**:
   - For large multi-module repos where cloud processing is allowed, use parallel read-only `terra` tasks (`preset: "scout"`) to map `file:line` anchors, call chains and existing tests; hand off small factual reports via `upstreamJobIds` / `dependsOn` or inspect their outputs directly.
   - Keep `SPEC.md` distillation, policy/clause precedence, and final architectural/security judgment with **Gemini 4** or **Cloud `sol`**. Use `subagent_direct` (`\$0`, `reasoningEffort: "none"`) only for deterministic-checked fixed-template extraction or offline rough pointers.
   - Lock schemas, invariants, and `Accepted Requirements` in `SPEC.md` via `contractFiles: ["SPEC.md"]`.
3. **Step 3 — Scoped Execution, DAG Fan-Out & Verification**:
    - For each writer, including batch steps, use `sandbox: "workspace-write"`, `worktreePolicy: "required"`, narrow backend `allowedPaths`, `protectUi: true` and `onViolation: "fail"`. Exclude project-specific client paths with `forbiddenPaths`. Do not use `allowUiPaths` to delegate frontend work. Scope checks audit Git changes after execution. A shared directory is not automatically restored.
   - Parallel / staged pipeline: `subagent_batch` + `subagent_wait({ jobIds, mode: "all" | "any" })`.
   - When `status: "running"` is returned, run the provided `waitCommand` and then claim via `subagent_wait(..., waitMs: 0)`. Do not substitute a fixed 600s timeout for a multi-stage batch.
   - Inspect the exact checkout with `subagent_review`. Custom prompts or upstream artifacts use a read-only execution with explicit Git scope; unprompted range reviews use the native review command.
   - After independent verification use `subagent_worktree_integrate({ jobId, mode: "check" })` → `mode: "apply", cleanupAfter: false`.
4. **Step 4 — Plain-Language Acceptance Reflow (Gemini Only)**: Verify `[Route: ...]`, `[GitDiffStat]`, `[ScopeViolation]`, `[VerificationSignal]`, and `[Tokens: ...]`, then report concisely to the user.

## Primary MCP Tools (`subagent-hub` v3.2.0)

- `subagent_direct`: HTTP request to Strata (`prompt`, `systemPrompt`, `files`, `upstreamJobIds`, `cwd`, `model`, `reasoningEffort`, `reasoningBudgetTokens`, `maxTokens`, `temperature`, `responseFormat`, `sessionKey`, `resetSession`, `waitMs`, `timeoutSec`). Pass the local server's model ID if overriding its default. Do not pass `route` or `sandbox`.
- `subagent_delegate`: sandboxed task with `worktreePolicy`, `strictVerification`, path guards, `contractFiles`, `upstreamJobIds`, `preset`, `route`, `reasoningEffort`, `images` (cloud only), `outputSchema`, `timeoutSec` and `idleTimeoutSec`. For a persistent `sessionKey`, `action` can be `run`, `compact`, `fork` (requires `targetSessionKey`) or `close`. A busy key must not be used concurrently.
- `subagent_batch`: one DAG with `tasks`, `maxConcurrency`, `failFast`, shared `contractFiles` and `waitMs`. Set `dependencyMode` on the child task. Task schemas differ from standalone tools: do not pass session actions, images or `outputSchema` as task fields.
- `subagent_wait`: use `jobId` for one task, `jobIds` for 1–16 tasks with `mode: "any" | "all"`, or `jobId` plus `resultOffset` for an already paged result.
- `subagent_worktree_integrate`: Conflict-check and integrate detached Git worktree edits (`jobId` or `sessionKey`, `mode: "check" | "apply" | "cherry-pick"`, `cleanupAfter`).
- `subagent_worktree_cleanup`: Remove a managed detached Git worktree (`jobId` or `sessionKey`, `force`; blocks accidental loss of unintegrated commits when `force: false`).
- `subagent_review`: Non-interactive Git diff review (dedicated audit default: `astra` → `gpt-6.3-astra` Plus-first / `my-codex/gpt-6.3-astra` fallback, `reasoningEffort: "medium"`; also accepts `"sol"`, `"terra"`, `"local"`, supports `upstreamJobIds`, `uncommitted`, `base`, `commit`).
- `subagent_quota`: Live Plus 5h/weekly quota (with cross-process SQLite reservation) + Magpie gateway + passive Local Strata health probe & preflight estimator.
- `subagent_trace`: Paginated chronological execution trace (`jobId`, `types`, `offset`, `limit`).
- `subagent_sessions`: Active/recent jobs, persistent sessions, persisted `directSessions`, warm workers, and local 1-slot queue state.
- `subagent_list_models`: List available Codex models and plugin routing shorthands.
- `subagent_open_monitor`: open the companion status card and link to [子代理调度台](sidecar://subagent-hub/subagent_viz/). The four `subagent_app_*` endpoints are UI-only, not general dispatch tools.
