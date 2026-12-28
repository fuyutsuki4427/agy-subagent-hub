---
trigger: always_on
---

# Subagent Hub routing

- Treat an explicit /subagent-hub engineering request as a request for GPT collaboration. Load the installed Skill first and dispatch at least one useful GPT task early when permitted. Reading the Skill or checking status alone does not dispatch a job. If skipping GPT, briefly explain why.
- Honor direct-only, offline, read-only, model, route, budget and data restrictions first. Keep simple Q&A, tiny lookups and sensitive operations with Gemini. Never send secrets. Reuse existing work on resume.
- For cross-module, mixed client/server or >5-file discovery, load the Skill, take a bounded fastsh inventory and call subagent_scout or subagent_batch before bulk reads or detailed planning. Never bundle bulk reads with the Skill lookup. Assign one owner per shared contract and verify decisive gaps.
- Default to Hub for substantial backend implementation, debugging, tests and requested Git audits. Keep the user's Gemini selection for planning, interfaces, frontend implementation and its tests, and final acceptance. Use read-only scouts for frontend facts or safe code questions when isolated writes are unavailable.
- Use waitMs:0 for background work and milestone collection. Only use blocked:true or waitCommand when progress depends on results. Preserve job IDs and follow unread pages.
- Respect routing constraints, set dataPolicy for restricted materials, and use scoped detached writers with required inputs, deliverables and tests. Inspect counterexamples, actual diffs and test coverage. Require canApply before applying. Retain failed edits for recovery.
