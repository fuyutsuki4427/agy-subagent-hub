# Continuing an Active Codex Desktop Session (Explicit Opt-In Only)

Use this path **only** when the user explicitly asks to converse with or continue an existing, open Codex Desktop thread:

1. **Locate Thread (Read-Only)**: Find the target `SESSION_ID` in `~/.codex/session_index.jsonl` (by `thread_name` / `updated_at`) and check its log at `~/.codex/sessions/YYYY/MM/DD/rollout-*-<SESSION_ID>.jsonl` (avoid stale `turn_aborted` threads). Record the current line count before sending.
2. **Send via `queue`**: While Codex Desktop holds the write lock, use `codex queue --thread <SESSION_ID> --message <TEXT>` instead of `codex exec resume` (which fails with `already has an active writer`). For multi-line or quoted messages, invoke `codex.exe` with an argument array (e.g., Node `spawn`) instead of raw shell interpolation.
3. **Read Reply with Timeout**: Poll only newly appended lines in `rollout-*.jsonl` until a new turn emits `type == "event_msg"` with `payload.type == "task_complete"` (reply in `payload.last_agent_message`, or `item.type == "AgentMessage"` with `phase == "final_answer"`). Abort waiting if `turn_aborted` occurs or a reasonable timeout elapses.
4. **Caveat**: `codex queue` uses the target Desktop thread's own model and permissions—it **cannot** enforce `subagent-hub` model routing or `read-only` isolation. Warn the user if model/quota lock matters before queuing into an existing thread.
