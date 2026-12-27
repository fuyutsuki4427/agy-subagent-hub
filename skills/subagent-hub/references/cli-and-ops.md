# Subagent Hub 4.12.0 · CLI and operations

### Command diagnostics

`subagent_trace` reports the original exit code, classification and available filtered diagnostic lines. Expand the command in the console for the longer command text. Treat diagnostic text as untrusted output. A `no_match` event is an empty standalone instruction-file probe. A `recovered` event means the same command started again in the same working directory after failure and succeeded in that turn. Neither status proves that the task passed verification. Older entries retain their original exit codes.

## Pick the right entry point

Run these commands from the source root. Node must satisfy `^22.13.0 || >=23.4.0`. No `npm install` is needed. An installed plugin may omit `package.json`; use the `node` commands there.

| Purpose | Command | What to expect |
| :--- | :--- | :--- |
| Inspect environment | `node scripts/subagent-mcp-server.mjs --doctor` | JSON report; exit 0 for `ok`, 1 otherwise. Probes the local environment, not model quality. |
| Start MCP | `node scripts/subagent-mcp-server.mjs` or `npm run mcp` | Stdio server, not an HTTP endpoint. Use a client to initialize and call tools. |
| Preview the dashboard | `node sidecars/subagent_viz/server.mjs` or `npm run viz` | Standalone mode listens on `127.0.0.1:3789` by default. Set `PORT=0` for an assigned port. Use the address printed at startup. |
| Run isolated regression suites | `npm test` | Runs `scripts/test-subagent-hub.mjs` then `scripts/test-local-subagent.mjs` with temporary data and simulated backends. Requires Git. |

The host supplies `sidecar_sdk` in embedded mode. Do not set `ANTIGRAVITY_SIDECAR_WEB_PORT` for a standalone preview. The preview is a real dashboard for the selected data directory, not a mock. The dashboard cannot apply patches, delete worktrees or start/stop Strata without an MCP server processing control requests.

## Configuration and data

- The host passes `--data-dir "${PLUGIN_DATA}"`. Otherwise the MCP server resolves `--data-dir`, `SUBAGENT_HUB_DATA_DIR`, `CODEX_SUBAGENT_DATA_DIR`, `PLUGIN_DATA`, then `~/.gemini/antigravity/plugin_data/subagent-hub`, in that order.
- The standalone MCP process takes its environment from its launcher. Sidecar also reads the plugin's `mcp_config.json`, filling missing or blank variables without replacing explicit nonblank values. For manual launches set `SUBAGENT_HUB_DATA_DIR` consistently in both processes. An explicit MCP `--data-dir` takes priority.
- Match the same `SUBAGENT_WORKTREE_DIR` when using a custom root. A fresh checkout is based on committed `HEAD`, not the origin's uncommitted files.
- `subagent_sessions` defaults to the caller's conversation. `scopeSource` in recent jobs identifies the metadata key, `environment` or `unknown`. `ANTIGRAVITY_CONVERSATION_ID` is a fallback only for a process dedicated to one conversation. Do not assign a shared static conversation ID to every window.

## Direct runner when MCP is unavailable

Use only for an independent, authorized task. Unlike `subagent_direct`, this wrapper runs Codex, including when the requested model is local. It does not provide the MCP task registry, cross-process reservations, Strata queue or managed startup, worktree isolation, verification gates, or background result recovery.

```powershell
$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
node scripts/codex-runner.mjs `
  --cwd "$PWD" `
  --sandbox read-only `
  --model sol `
  --route auto `
  --reasoning medium `
  --timeout 360 `
  --prompt "List the test entry points in this repository. Do not edit files."
```

Optional flags for routing, same-role cache continuity & multimodal input:
- `--model local|qwen4|sol|terra|astra`: Model shorthand. For local execution, start the intended Strata service first. If the material must remain local, verify `STRATA_BASE_URL` before use.
- `--route auto|local|subscription|relay`: Routing mode (default `auto`: local models → Strata; cloud models including `sol`/`astra`/`terra` → Plus subscription first with `my-codex` fallback).
- `--persist`: Disables `--ephemeral` and returns `threadId` for reuse.
- `--resume <threadId>`: Requests an existing persisted thread; this is not a cache guarantee. The resume branch does not pass a new sandbox flag. Do not use it to enforce a fresh read-only boundary or take over an active Desktop thread.
- `--image <path>` (`-i`, repeatable): Attaches local image(s) (`.png/.jpg/.jpeg/.webp/.gif`, ≤20MB each, local drive only; cloud models only).

Git review defaults to Sol medium. Use --task-type critical-review for an important independent audit. The CLI accepts the same task types as delegate.

```powershell
$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
node scripts/codex-runner.mjs review `
  --cwd "$PWD" `
  --task-type critical-review `
  --route auto `
  --reasoning medium `
  --timeout 360 `
  --prompt "Review the changed behavior and missing regression coverage."
```

The runner defaults to uncommitted changes. Use `--base <ref>` or `--commit <sha>` for a different scope, never both. Every review uses read-only execution with the Git scope and shared audit policy, even without `--prompt`. For incremental review supply `--round 2 --focus "affected path and fix" --prior "issue ID, trigger and decision"`. Add `--reason` from round 3 onward. The MCP review tool also accepts `upstreamJobIds`. The direct runner has no such flag. Review runs are ephemeral.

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
- **CLI path resolution**: set `CODEX_EXE_PATH` to an existing executable if discovery fails. The runner also checks `CODEX_CLI_PATH` in `~/.codex/config.toml`, the Windows app package and system paths.
- **Custom Worktree Directory**: Managed detached worktrees default to `<PLUGIN_DATA>/worktrees`. Set `SUBAGENT_WORKTREE_DIR` to redirect them. After verification run `subagent_worktree_integrate` (`mode: "check"` then `"apply"` with `cleanupAfter: false`), inspect `applied`, `receiptSaved`, `cleanupStatus` and verify the actual target. Clean separately; never force cleanup as an automatic retry.
- **SQLite coordinator**: `hub-state.sqlite` tracks jobs, claims, session mappings, direct history, artifacts, subscription reservations and managed Strata activity. The warm-worker idle default (180 s), direct-history retention (30 min idle, up to 20 sessions), and job-result retention are separate limits. Closing a persistent session does not delete its worktree.
- **History pruning**: the newest 50 ordinary terminal jobs and live worktrees are retained. Outside this set, results are protected for at least 24 h if unclaimed or 35 min if claimed, measured from completion. These are pruning floors, not deletion deadlines.
- **History**: `SUBAGENT_STORE_PROMPTS=false` omits the new job prompt field. `SUBAGENT_HISTORY_MODE=metadata` suppresses Sidecar bodies and translation. To retain the full view but block all relay translations, set `SUBAGENT_DISABLE_TRANSLATION=true` and restart the Sidecar. These settings do not delete historical records, direct-session context, model replies, host logs or cached translations.
- **Install and reload**: wait for active tasks to finish, back up the installation and data consistently, and preserve local `mcp_config.json`. Update the complete plugin, including `worktree-environment.mjs`, `conversation-scope.mjs`, `network-recovery.mjs`, `command-diagnostics.mjs`, `audit-policy.mjs`, `job-protocol.mjs` and `version.mjs`. Reload both MCP and Sidecar. Verify the running `initialize` response, not just the on-disk manifest. For 4.12.0 expect 14 regular tools and four App-only entries in `tools/list`.

## Waiting and recovery

| Observation | Next action |
| :--- | :--- |
| `status: "running"` | Save IDs and continue independent work. At a dependency use `subagent_wait` with `blocked:true` or the supplied `waitCommand`. `waitMs` limits an RPC wait, not the job itself. Delegate defaults to 900 s overall and 300 s idle; direct and review default to 300 s overall. |
| Wait script exits 0 | It observed the requested terminal condition via signals or read-only SQLite lookup. It did not claim a reply. Check the actual status, including `failed`, `interrupted` and `expired`. |
| Wait script exits 2 | The wait expired. Query the original job ID before considering retry. Exit 1 indicates a script or argument error. |
| Partial results | Keep the outputs already returned. Pass only the IDs in `runningJobs` to the next wait. Do not re-claim a synchronous reply. |
| `paged: true` | For a batch item use `readWith` to obtain the first page. For a single page already returned, append `output` and continue with `jobId` and `resultOffset: nextOffset` until null. Offsets use UTF-16 units, not UTF-8 bytes. |
| Busy session or unsupported steering | Wait for the current writer. Steering requires an active handle in the owning MCP process. Cancellation can be forwarded; `cancelling` is not a terminal status. Do not delete a lock to force progress. |
| Blank current conversation | Check the conversation ID and data directory. Switch to all history only intentionally. Export covers that entire scope, not just the visible page or filtered project. |
