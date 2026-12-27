---
trigger: always_on
---

# Subagent Hub routing

- Keep the Gemini model selected by the user in Antigravity. Gemini owns planning, interfaces, frontend implementation and tests, and final acceptance. Honor explicit routing and local-only constraints.
- Before bulk reads or detailed planning, load the installed subagent-hub skill. For cross-module, mixed client/server or >5-file discovery, use a bounded fastsh inventory and subagent_scout (absolute cwd, focused questions) before full-file reads. Gemini chooses scope count, effort and follow-ups. For independent questions use subagent_batch with preset=scout, sandbox=read-only and maxConcurrency=1–8 as quota permits. Terra medium by default, taskType=complex for Terra high on difficult dependencies or compatibility. Frontend fact gathering only. Never send local-only material. Pin subscription if relay is disallowed.
- Reuse cited facts; check decisive slices and delegate gaps. Review duplication at 15K new planning tokens, stop broad reads around 30K and justify continued discovery at 50K. Implementation and acceptance remain independent. For small lookups, offline work or unavailable scouts use narrow fastsh searches and slices.
- Follow the skill before dispatch. Default to Hub for substantial backend implementation, debugging, tests and audits in Git. Handle simple Q&A, small edits, frontend implementation and CLI troubleshooting directly.
- Dispatch parallel scouts and writers with waitMs:0. Follow unread/readWith pages. Declare requiredInputs for ignored test dependencies and deliverables for required files, symbols and new tests. Continue independent work without polling. Never combine edits with waitCommand or long waits. Collect at milestones with waitMs:0. Use blocked:true only when progress depends on the result. Keep retained worktrees for continuation. Require canApply:true before apply.
- Gemini decides independently on GPT code and audit findings. Check requirements, actual diffs, relevant code and test evidence before integration or fixes. Accept, adapt, reject or defer each material claim. Explain significant disagreements and unresolved risks. Never approve or apply changes solely on GPT's verdict.
