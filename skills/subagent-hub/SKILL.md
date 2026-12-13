---
name: subagent-hub
description: Gemini plans and verifies. Delegate non-frontend work to Codex or local Strata via Subagent Hub.
---

# Subagent Hub 4.2

Gemini alone owns requirements, the detailed implementation plan, SPEC, interface decisions, every frontend task (including client logic, tests and mixed files), and final acceptance. For frontend-only requests work directly. Never delegate planning or frontend work, even under quota pressure.

1. For missing facts use fastsh first or a read-only scout. Gemini sets steps, paths, constraints and acceptance tests. Send Sol the plan once with absolute cwd. Choose verificationMode before dispatch. Use auto for routine build/test/fix, targeted with verificationCommands for bounded checks, static for source inspection or deferred for Gemini-run checks. Return evidence, blockers and plan changes to Gemini.
2. Set taskType and omit model/effort. routine = lookup, setup, builds, small edits or Git (Sol low). batch-scan = parallel facts (Terra low). document = simple docs (Terra medium). standard = development, debugging, technical docs and normal reviews (Sol medium, default). complex = difficult engineering (Sol high). critical-review or audit-strict = Astra medium. Never select Astra high or higher tiers without an explicit user request.
   Use route=auto only if relay is allowed. Otherwise pin subscription or stay offline. For fresh ordinary Sol tasks set autoEscalate=true for at most one technical step. Return unresolved issues to Gemini. Local Qwen is opt-in for narrow verified extraction or offline work only.
3. Writers use sandbox=workspace-write, worktreePolicy=required, narrow backend allowedPaths, protectUi=true and onViolation=fail. Use forbiddenPaths for client folders. Require a Git baseline. Never silently widen access. For trusted installs or maintenance read [permissions](references/execution.md).
4. Use subagent_quota with brief=true only when needed. For running jobs execute waitCommand then subagent_wait with waitMs=0. Avoid repeated polling and rereading logs. Check scope, diff and test evidence before subagent_worktree_integrate check then apply. Keep the worktree until verified.
5. Size tasks by feature and expected output. Allow time for setup and tests. Delegate timeoutSec defaults to 900. For large jobs, sandbox cache issues or repeated timeouts read [budgets and verification](references/dispatch.md#budgets-and-verification). Keep parallelism and splitting under Gemini's control.

Read only the relevant section when needed. [Batch, sessions, local tools and monitor](references/dispatch.md) · [Routing](references/models-and-cache.md) · [CLI](references/cli-and-ops.md) · [Desktop threads on explicit request](references/desktop-session-queue.md).
