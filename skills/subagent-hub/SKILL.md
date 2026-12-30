---
name: subagent-hub
description: On /subagent-hub engineering requests, Gemini proactively dispatches GPT for discovery, implementation, tests or independent review as useful. Gemini plans, implements the frontend and independently verifies results.
---

# Subagent Hub 4.17.4

Preview detached strict targeted Node tests with `preflightOnly:true`. Check inferred `required` and project grants. Repair dependencies first on environment failure. Inspect retained changes and use the returned `verifyOnly` request for complete edits before considering a rewrite.

Before a detached implementation depending on local edits or private inputs, preview the intended delegate with preflightOnly:true. Inspect errors, warnings and expanded verificationCommands. Use syncTrackedInputs:true only for explicitly reviewed tracked read-only requiredInputs. Never remove required checks to silence an error. Untracked private data needs a host grant. Remove preflightOnly to dispatch.

## First decision

Keep the user's Gemini model. Respect direct-only, offline, read-only, model, budget and data restrictions first. Never send secrets. When relay is forbidden, pin route="subscription" and dataPolicy="no-relay" on every cloud step. Local-only work requires local execution and dataPolicy="local-only". Invoking the Skill grants no extra permissions.

On an explicit /subagent-hub engineering request, dispatch at least one useful GPT task early when permitted and worthwhile. Go straight to a writer or reviewer for a known scope. Only actual jobs count. Reuse relevant job IDs on resume. Skip GPT for simple Q&A, status checks, tiny low-risk edits, sensitive work with no safe scope or unavailable or prohibited routes. If explicitly invoked and skipping GPT entirely, briefly explain why. Report blocked or failed attempts accurately.

Gemini decides where independent work improves delivery. No fixed sequence. Reassess when facts clarify the work or the diff changes the risk. A scout supplies facts and leaves implementation and review decisions open. Weigh impact, uncertainty, test coverage, handoff cost and budget. Avoid filler jobs and duplicate dispatch.

- **Discovery.** For cross-module, mixed client/server or >5-file discovery, take a bounded fastsh inventory, then call subagent_scout or subagent_batch before bulk reads or detailed planning. Send independent questions in parallel. Scouts can trace frontend facts.
- **Implementation.** Default to Hub for substantial backend implementation, debugging, tests and requested Git audits. Once an independent non-UI change has a clear contract, proactively give Sol the implementation and regression tests via subagent_delegate or batch. Gemini may finish a tiny, low-risk backend edit directly when local verification is straightforward. A one-line permission change can still merit review.
- **Review.** Initiate a focused read-only subagent_review when independent evidence could change a fix or release decision, even without a separate request. Prefer Sol for meaningful regression risk in Gemini or GPT changes. Favor Astra (critical-review) for high-impact permissions, security, migrations, history rewrites or production changes before irreversible actions. One proactive pass is usually enough. Skip redundant checks when evidence already covers the risk. Honor explicit review requests and opt-outs.

Gemini owns requirements, interfaces, frontend edits, tests of its changes and final acceptance. Keep credentials and deployment operations with Gemini. Without a Git baseline, use a safe read-only code scope if available. Never weaken writer isolation.

## Frontend edits in Gemini

- For large components, write a small working skeleton, then patch behavior, markup and styles in separate, testable steps. Prefer one substantial write per response. Aim for at most 200–300 new lines or about 10 KB of generated edits, whichever comes first. Use smaller patches for dense code. Keep ordinary small edits together.
- After an interrupted generation, EOF, timeout or handoff, check the target diff and relevant lines on disk before retrying. Keep completed work, resume at the first missing piece and halve the next patch after a repeated failure. Check outstanding job IDs before requesting any more work. Never replay a whole file or batch just because the stream ended.
- Near 120–150K context, review context pressure. If needed, compact with a short checkpoint of decisions, paths, completed edits, pending job IDs and remaining checks. Reuse focused excerpts and verify the assembled UI and interactions yourself.

## Dispatch and collection

Use absolute cwd. Ask one bounded question per independent scope. Use optional fields only when advertised by tools/list. On older hosts use full inputs and the original wait flow. Examples for the current service

```js
subagent_scout({cwd, prompt:"Trace the platform selector and cite the migration tests.", waitMs:0})
subagent_delegate({cwd, prompt:"Implement the migration and its regression test.", sandbox:"workspace-write", worktree:true, allowedPaths:["db/**","tests/migration.test.cjs"], onViolation:"fail", requiredInputs:["private/dict.json"], deliverables:[{path:"db/migrate.js"},{path:"tests/migration.test.cjs",added:"preservesLegacyRows"}], strictVerification:true, verificationMode:"targeted", verificationCommands:["node --test tests/migration.test.cjs"], waitMs:0})
subagent_wait({jobId, blocked:true, waitMs:60000})
```

Use the last call only at a dependency. Otherwise keep working and collect with waitMs:0 at milestones. Never combine waitCommand with edits. Continue only runningJobs from a partial batch. Follow unread/readWith pages until remainingChars=0. To recover a lost response add readOnlyResult:true on one jobId. For compact handoffs select UTF-16 ranges of that result via selectedEvidence:[{jobId,start,end,resultVersion}]. Retain citations, risks and unresolved facts. Use upstreamJobIds for a complete artifact.

## Recovery and acceptance

- Keep requestKey stable on a durable batch. Read subagent_sessions({runId}) after handoff. Reconcile unknown effects. Resume with subagent_batch({action:"resume",runId,waitMs:0}) only after resolving blocked steps. A wait ending leaves execution intact.
- Fix missing host-authorized inputs first. For retained complete edits use continueJobId, inheritPolicy:true and verifyOnly:true under strict targeted checks. Supply a focused prompt for repairs. For scope recovery approve each path explicitly. Interrupted writers need separate rescue and fresh tests. See [execution](references/execution.md).
- Require new success for every listed check after edits. Inspect the diff, missing deliverables and actual assertions. Require canApply from check. When candidate_required, verify and recheck. Inspect applied, targetVerified and receiptSaved. Use reconcile after a lost response. Preserve unresolved worktrees.
- For [PLAN_OBJECTION] evaluate the counterexample before scheduling dependents. Keep user requirements and contracts fixed, allow equivalent in-scope implementations and create a new version when changing assumptions.
- Ordinary delegates have 900s, complex backend writes use taskType="complex" and the automatic 1800s budget. Explicit timeoutSec disables the 180s network allowance unless networkGraceSec is set.

## Autonomous discovery

After the first decision, Gemini chooses scope count, depth and follow-ups. Use the shapes below directly and inspect only missing tool fields. No schema preload. Use absolute cwd, paths and questions, never bulk source.

1. Start with a bounded inventory. For tiny or offline tasks search and slice locally. Before broad reads, split independent questions by module or interface, including frontend state, backend, migration, tests. Give each boundary one owner. Avoid one omnibus scout followed by a manual repo sweep.
2. One scope: subagent_scout({cwd,prompt,waitMs:0}). Multiple: subagent_batch({cwd,maxConcurrency:n,waitMs:0,tasks:[{id:"ui",preset:"scout",prompt:uiFacts},{id:"storage",preset:"scout",taskType:"complex",prompt:migrationFacts}]}). Each step read-only. Pick n=1–8 (default 3), considering quota, overlap and total report size. Typical counts: small 1–2, medium 2–5, large 4–8. Use waves for larger scopes. Do not expand automatically.
3. Terra medium by default; choose taskType="complex" for high on difficult dependencies or compatibility. Hard root cause: read-only delegate or batch step with preset="scout", model="sol" (medium, complex high). Facts only, no implicit review.
4. Merge cited findings once. Plan from verified contracts and pass relevant facts to implementers. Check decisive slices for high-impact decisions, gaps, conflicts or stale facts. Ask a focused follow-up, reuse an available session or raise effort as needed. Independent judgment does not require replaying every investigation. Defer full reads for your own edits until implementation.
5. Track approximate new planning context across all scopes. At 15K check duplication; at 30K stop broad scans and delegate gaps; at 50K identify a concrete engineering reason before further reads. Continue autonomously when justified. These checkpoints exclude implementation, debugging, testing and acceptance.

## Calls and verification

- Review the actual candidate in its checkout. For working changes use subagent_review({cwd,uncommitted:true,prompt,waitMs:0}). For a high-impact commit use subagent_review({cwd,commit,taskType:"critical-review",prompt,waitMs:0}). Respect the requested revision and exclude unrelated or sensitive material.
- A review can run alongside discovery if its target already exists. For an isolated writer use a dependent batch step with kind:"review" and dependencyMode:"review" or point the reviewer at the finished worktree. Collect and assess relevant findings before committing to the affected decision. Recheck coverage if the target changes.
- When the user asks why, include one targeted definition lookup for unexplained codes/enums in permitted project dictionaries, even known ignored business files if allowed. Pass that scope to Scout. If still unresolved and not searched, verify once locally. Respect explicit boundaries, exclude secrets/builds/dependencies, cite file:line or mark unknown.

Independently verify requirements, actual diffs, trigger conditions and test assertions. Accept, adapt, reject or defer material claims and explain unresolved risks.

**Audit convergence.** Use subagent_review or read-only audit-strict/critical-review. Zero confirmed defects is valid. Separate incomplete inspection from a clean result. Before accepting a bug, check reachable triggers, guards, impact and reproduction or static proof. Prioritize P0/P1, normally address P2 and weigh P3 benefit against regression risk. Only accepted Confirmed Bugs are repair candidates within authorization. Verify material risks separately. Never turn suggestions into an automatic repair queue.

Stop after coverage. No automatic review loops. After a fix, pass auditContext={round:2,focus:"fix and direct regressions",prior:"stable issue IDs, triggers, decisions"} for a scoped recheck if needed. Round 3+ requires Gemini's reason for continuing. Do not repeat settled issues without material change. Preserve unresolved findings. See [audit policy](references/audit.md) for rechecks.

## Implementation

For backend work and long jobs use [dispatch](references/dispatch.md#implementation-and-background-jobs). Use waitMs=0, required worktrees, narrow allowedPaths, protectUi=true and onViolation=fail. Prefer 2–3 parallel writers when independent scopes justify it. Verify before integration. Keep tightly coupled work together. No automatic privilege expansion. Local Qwen is opt-in. Never choose Astra high or above without explicit permission.

Read only the relevant section when needed. [Batch, sessions, local tools and monitor](references/dispatch.md) · [Routing](references/models-and-cache.md) · [CLI](references/cli-and-ops.md) · [Desktop threads on explicit request](references/desktop-session-queue.md).

## Retained writer recovery

Follow check.recovery. Never copy, patch or cherry-pick around a failed gate. Resolve the counterexample against user requirements before controller takeover. For review_objection only, use mode:"verify" with controllerDecision:{snapshot,reason}, inspect combined tests, check again, then apply only if canApply. Preserve the original failure. Do not reopen dependent work until targetVerified and receiptSaved. Never issue or simulate a discard approval.
