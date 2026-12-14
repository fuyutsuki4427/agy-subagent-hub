---
name: subagent-hub
description: Gemini plans and verifies. Delegate non-frontend work to Codex or local Strata via Subagent Hub.
---

# Subagent Hub 4.3

Gemini alone owns requirements, the detailed implementation plan, SPEC, interface decisions, every frontend task (including client logic, tests and mixed files), and final acceptance. For frontend-only requests work directly. Never delegate planning or frontend work, even under quota pressure.

**Prefer parallel delivery.** Before dispatch, identify independent backend modules, tests and factual checks. When at least two can proceed from the same base and quota permits, use one subagent_batch with 2–3 concurrent steps, waitMs=0 and separate required worktrees for writers. Give each step a short contract, exclusive write paths and an acceptance check. Gemini can do independent frontend work while they run. Keep small or tightly coupled changes together. Never duplicate work or relax permissions to increase concurrency.

For a large backend, freeze interfaces first. Split independent implementations by module. Assign shared entry points to one later owner. Use dependsOn plus dependencyMode=snapshot to compose code and run one integrated build/test pass before acceptance. Use context only for text. Avoid running a full cold build on every branch. Inspect failures before retrying and reuse successful outputs. See [dispatch](references/dispatch.md).

1. For missing facts use fastsh first or a read-only scout. Gemini sets steps, paths, constraints and acceptance tests. Send Sol the plan once with absolute cwd. Choose verificationMode before dispatch. Use auto for routine build/test/fix, targeted with verificationCommands for bounded checks, static for source inspection or deferred for Gemini-run checks. Return evidence, blockers and plan changes to Gemini.
2. Set taskType and omit model/effort. routine = lookup, setup, builds, small edits or Git (Sol low). batch-scan = parallel facts (Terra low). document = simple docs (Terra medium). standard = development, debugging, technical docs and normal reviews (Sol medium, default). complex = difficult engineering (Sol high). critical-review or audit-strict = Astra medium. Never select Astra high or higher tiers without an explicit user request.
   Use route=auto only if relay is allowed. Otherwise pin subscription or stay offline. For fresh ordinary Sol tasks set autoEscalate=true for at most one technical step. Return unresolved issues to Gemini. Local Qwen is opt-in for narrow verified extraction or offline work only.
3. Writers use sandbox=workspace-write, worktreePolicy=required, narrow backend allowedPaths, protectUi=true and onViolation=fail. Use forbiddenPaths for client folders. Require a Git baseline. Never silently widen access. For trusted installs or maintenance read [permissions](references/execution.md).
4. Use subagent_quota with brief=true only when needed. Execute waitCommand when idle. Exit 0 or 2 means call subagent_wait with waitMs=0. Exit 2 only ends a wait slice. Collect ready results with mode=any and continue only with runningJobs using the new waitCommand. Never resubmit on a wait timeout. Check scope, diff and test evidence before subagent_worktree_integrate check then apply. Keep the worktree until verified.
5. Size tasks by feature and expected output. Allow time for setup and tests. Delegate timeoutSec defaults to 900. For large jobs, sandbox cache issues or repeated timeouts read [budgets and verification](references/dispatch.md#budgets-and-verification). Keep parallelism and splitting under Gemini's control.

Read only the relevant section when needed. [Batch, sessions, local tools and monitor](references/dispatch.md) · [Routing](references/models-and-cache.md) · [CLI](references/cli-and-ops.md) · [Desktop threads on explicit request](references/desktop-session-queue.md).
