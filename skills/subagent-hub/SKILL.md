---
name: subagent-hub
description: Gemini chooses parallel read-only scouts and reuses evidence before broad reads. Gemini plans, implements the frontend and independently verifies GPT code and reviews.
---

# Subagent Hub 4.15.0

Keep the user's Gemini model. Gemini owns requirements, interfaces, frontend work, tests of its changes and final acceptance. Forbid relay across all uses with route="subscription" and dataPolicy="no-relay". Local-only work requires local execution and dataPolicy="local-only". Use optional fields only when advertised by tools/list. On older hosts use full inputs and the original wait flow.

## Frontend edits in Gemini

- For large components, write a small working skeleton, then patch behavior, markup and styles in separate, testable steps. Prefer one substantial write per response. Aim for at most 200–300 new lines or about 10 KB of generated edits, whichever comes first. Use smaller patches for dense code. Keep ordinary small edits together.
- After an interrupted generation, EOF, timeout or handoff, check the target diff and relevant lines on disk before retrying. Keep completed work, resume at the first missing piece and halve the next patch after a repeated failure. Check outstanding job IDs before requesting any more work. Never replay a whole file or batch just because the stream ended.
- Near 120–150K context, review context pressure. If needed, compact with a short checkpoint of decisions, paths, completed edits, pending job IDs and remaining checks. Reuse focused excerpts and verify the assembled UI and interactions yourself.

## Dispatch and collection

Use absolute cwd. Ask one bounded question per independent scope. Examples for the current service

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

Gemini chooses whether, how many, how deep and when to follow up. Use the shapes below directly and inspect only missing tool fields. No schema preload. Use absolute cwd, paths and questions, never bulk source.

1. Start with a bounded inventory. For tiny or offline tasks search and slice locally. Before broad reads, split independent questions by module or interface, including frontend state, backend, migration, tests. Give each boundary one owner. Avoid one omnibus scout followed by a manual repo sweep.
2. One scope: subagent_scout({cwd,prompt,waitMs:0}). Multiple: subagent_batch({cwd,maxConcurrency:n,waitMs:0,tasks:[{id:"ui",preset:"scout",prompt:uiFacts},{id:"storage",preset:"scout",taskType:"complex",prompt:migrationFacts}]}). Each step read-only. Pick n=1–8 (default 3), considering quota, overlap and total report size. Typical counts: local 0–1, small 1–2, medium 2–5, large 4–8; use waves for larger scopes. No minimum or automatic expansion.
3. Terra medium by default; choose taskType="complex" for high on difficult dependencies or compatibility. Hard root cause: read-only delegate or batch step with preset="scout", model="sol" (medium, complex high). Facts only, no implicit review.
4. Merge cited findings once. Plan from verified contracts and pass relevant facts to implementers. Check decisive slices for high-impact decisions, gaps, conflicts or stale facts. Ask a focused follow-up, reuse an available session or raise effort as needed. Independent judgment does not require replaying every investigation. Defer full reads for your own edits until implementation.
5. Track approximate new planning context across all scopes. At 15K check duplication; at 30K stop broad scans and delegate gaps; at 50K identify a concrete engineering reason before further reads. Continue autonomously when justified. These checkpoints exclude implementation, debugging, testing and acceptance.

## Calls and verification

- Requested Git audit only: subagent_review({cwd,uncommitted:true,prompt,waitMs:0}) for working changes. Sol medium. Use the requested revision.
- For an independently requested review alongside discovery, add {id:"audit",kind:"review",uncommitted:true,prompt:scope} to the batch. Never schedule an audit just for discovery.
- When the user asks why, include one targeted definition lookup for unexplained codes/enums in permitted project dictionaries, even known ignored business files if allowed. Pass that scope to Scout. If still unresolved and not searched, verify once locally. Respect explicit boundaries, exclude secrets/builds/dependencies, cite file:line or mark unknown.

Independently verify requirements, actual diffs, trigger conditions and test assertions. Accept, adapt, reject or defer material claims and explain unresolved risks.

**Audit convergence.** Use subagent_review or read-only audit-strict/critical-review. Zero confirmed defects is valid. Separate incomplete inspection from a clean result. Before accepting a bug, check reachable triggers, guards, impact and reproduction or static proof. Prioritize P0/P1, normally address P2 and weigh P3 benefit against regression risk. Only accepted Confirmed Bugs are repair candidates within authorization. Verify material risks separately. Never turn suggestions into an automatic repair queue.

Stop after coverage. No automatic review loops. After a fix, pass auditContext={round:2,focus:"fix and direct regressions",prior:"stable issue IDs, triggers, decisions"} for a scoped recheck if needed. Round 3+ requires Gemini's reason for continuing. Do not repeat settled issues without material change. Preserve unresolved findings. See [audit policy](references/audit.md) for rechecks.

## Implementation

For backend work and long jobs use [dispatch](references/dispatch.md#implementation-and-background-jobs). Prefer 2–3 independent isolated writers with waitMs=0, required worktrees, narrow allowedPaths, protectUi=true and onViolation=fail. Verify before integration. Keep tightly coupled work together. No automatic privilege expansion. Local Qwen is opt-in. Never choose Astra high or above without explicit permission.

Read only the relevant section when needed. [Batch, sessions, local tools and monitor](references/dispatch.md) · [Routing](references/models-and-cache.md) · [CLI](references/cli-and-ops.md) · [Desktop threads on explicit request](references/desktop-session-queue.md).
