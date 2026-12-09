# CLI Fallback, Windows Encoding & Operational Safety

## Option B: Direct Runner Script (Fallback when MCP is unavailable)

Run via `run_command`:

```powershell
node "<PLUGIN_ROOT>/scripts/codex-runner.mjs" `
  --cwd "<workspace_path>" `
  --sandbox read-only `
  --model sol `
  --route auto `
  --reasoning high `
  --timeout 360 `
  --prompt "<clear self-contained task>"
```

Optional flags for routing, same-role cache continuity & multimodal input:
- `--model local|qwen4|sol|terra|astra`: Model shorthand (`local`/`qwen4` routes offline `$0` to local Strata `qwen4-35b-a3b-compact`; `sol` defaults to Plus subscription first with `my-codex` relay fallback).
- `--route auto|local|subscription|relay`: Routing mode (default `auto`: local models → Strata; cloud models → Plus subscription first with `my-codex` fallback; Astra strictly relay-only).
- `--persist`: Disables `--ephemeral` and returns `threadId` for reuse.
- `--resume <threadId>`: Continues the same persisted thread within the cache TTL.
- `--image <path>` (`-i`, repeatable): Attaches local image(s) (`.png/.jpg/.jpeg/.webp/.gif`, ≤20MB each, local drive only; cloud models only).

For Git repository reviews:

```powershell
node "<PLUGIN_ROOT>/scripts/codex-runner.mjs" review `
  --cwd "<repo_path>" `
  --model sol `
  --route auto `
  --reasoning high `
  --timeout 360 `
  --prompt "<optional review focus>"
```

## Windows Encoding & Escaping

- Prefer MCP tools (`subagent_direct`, `subagent_delegate`, `subagent_review`) so prompts pass cleanly over UTF-8 JSON/stdin without shell escaping issues.
- If invoking CLI directly from PowerShell with Chinese/non-ASCII text, set UTF-8 first:
  ```powershell
  [Console]::InputEncoding  = [System.Text.UTF8Encoding]::new($false)
  [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  $OutputEncoding           = [System.Text.UTF8Encoding]::new($false)
  ```

## Safety, Path Resolution & MCP Reload

- **Read-Only State Files**: Never manually edit SQLite databases or JSONL files under `~/.codex` (such as `session_index.jsonl` or `sessions/.../rollout-*.jsonl`). Only read them; all message sends must go through `codex.exe`, `codex-runner.mjs`, or `subagent-hub` MCP tools.
- **CLI Path Resolution**: Resolve `codex.exe` through `codex-runner.mjs`, `CODEX_CLI_PATH` in `~/.codex/config.toml`, or the `OpenAI.Codex_*` package filter.
- **Custom Worktree Directory**: Managed detached worktrees default to `<PLUGIN_DATA>/worktrees` and can be redirected off the system drive by setting `SUBAGENT_WORKTREE_DIR` (e.g. `D:\.subagent-worktrees`). Use `subagent_worktree_integrate` (`mode: "check"` then `"apply"` with `cleanupAfter: true`) to safely merge changes back before cleanup.
- **SQLite WAL Coordinator (`hub-state.sqlite`)**: Shared cross-process job state, result recovery, Plus in-flight quota reservations, `subagent_direct` sessions, upstream artifacts, and Strata lifecycle ownership are coordinated in `<SUBAGENT_HUB_DATA_DIR>/hub-state.sqlite` (`node:sqlite` WAL mode). Default MCP `CODEX_DEFAULT_WAIT_MS` is `15000` (15s) so long tasks return `waitCommand` quickly without blocking MCP RPC timeouts.
- **MCP Reload After Script Edits**: After editing `scripts/*.mjs`, reload/restart the `subagent-hub` MCP server in Antigravity so the resident Node process drops stale in-memory modules.
