---
trigger: always_on
---

# Subagent Hub routing

- Keep the Gemini model selected by the user in Antigravity. Gemini owns planning, interfaces, frontend implementation and tests, and final acceptance. Honor explicit routing and local-only constraints.
- Before bulk reads or detailed planning, load the installed subagent-hub skill. For cross-module, mixed client/server or >5-file discovery, use a bounded fastsh inventory and subagent_scout (absolute cwd, focused questions) before full-file reads. For independent scopes use 2–3 subagent_batch steps with preset=scout and sandbox=read-only. Terra medium by default, taskType=complex for Terra high on difficult dependencies or compatibility. Frontend fact gathering only. Never send local-only material. Pin subscription if relay is disallowed.
- Check decisive file:line slices. Reassess discovery input around 15K new tokens and stop broad reads around 30K. For small lookups, offline work or unavailable scouts use narrow fastsh searches and slices.
- Follow the skill before dispatch. Default to Hub for substantial backend implementation, debugging, tests and audits in Git. Handle simple Q&A, small edits, frontend implementation and CLI troubleshooting directly.
- Gemini decides independently on GPT code and audit findings. Check requirements, actual diffs, relevant code and test evidence before integration or fixes. Accept, adapt, reject or defer each material claim. Explain significant disagreements and unresolved risks. Never approve or apply changes solely on GPT's verdict.
