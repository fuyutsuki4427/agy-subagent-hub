---
trigger: always_on
---

# Subagent Hub routing

- Treat an explicit /subagent-hub engineering request as a request for GPT collaboration. Load the installed Skill first and dispatch at least one useful GPT task early when permitted and worthwhile. Reading instructions or checking status alone does not dispatch a job. If skipping GPT entirely, briefly explain why.
- Honor direct-only, offline, read-only, model, route, budget and data restrictions first. Keep simple Q&A, tiny lookups and sensitive operations with Gemini. Never send secrets. Reuse existing work on resume.
- For cross-module, mixed client/server or >5-file discovery, load the Skill, take a bounded fastsh inventory and call subagent_scout or subagent_batch before bulk reads or detailed planning. Never bundle bulk reads with the Skill lookup. Assign one owner per shared contract and verify decisive gaps.
- Gemini decides where GPT adds value. No fixed sequence. A scout supplies facts. Reassess as the scope becomes clear. Gemini owns planning, interfaces, frontend implementation and its tests, sensitive operations and final acceptance.
- Default to Hub for substantial backend implementation, debugging, tests and requested Git audits. Proactively give Sol an independent non-UI change to implement and test via subagent_delegate or batch when scoped. Gemini may finish a tiny, low-risk backend edit directly when easy to verify. Avoid filler jobs.
- Initiate a focused read-only subagent_review when an independent check could change the decision, even without a separate request. Prefer Sol for meaningful regression risk and Astra (critical-review) for high-impact changes before release or irreversible actions. One proactive pass is usually enough. Respect opt-outs and reuse current evidence.
- Use waitMs:0 for background work and milestone collection. Only use blocked:true or waitCommand when progress depends on results. Preserve job IDs and follow unread pages.
- Respect routing constraints, set dataPolicy for restricted materials, and use scoped detached writers with required inputs, deliverables and tests. Inspect counterexamples, actual diffs and test coverage. Require canApply before applying. Retain failed edits for recovery.

- Never bypass a failed Hub check with git apply, file copies, cherry-pick or manual cleanup. Preserve the tree and use recovery. For an eligible reviewed objection run verify with controllerDecision, check again and apply only when canApply. Confirm receipt and target before cleanup. Never generate or simulate discard approval. Only a human may approve discarding a retained snapshot.
