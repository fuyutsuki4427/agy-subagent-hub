# Subagent Hub 4.16.0 · Models, routing and estimates

Dedicated scouts use Terra medium or complex/high. For difficult root causes choose a read-only delegate or batch step with preset=scout and model=sol (medium, complex/high). Explicit effort wins. Limit overlap and total reports when choosing concurrency.

## What the plugin requests

These are plugin aliases and configured identifiers, not a guarantee that a provider serves a model, reasoning effort or context length. Check `subagent_list_models`, service health and the completed turn's reported model and route.

| Alias | Primary model | Relay model | Intended use |
| :--- | :--- | :--- | :--- |
| `local`, `qwen4`, `strata` | `SUBAGENT_LOCAL_MODEL`, default `qwen4-35b-a3b-compact` | None | Local Agent via Codex. For direct HTTP, use `subagent_direct` with the configured model or its actual server ID, not a cloud alias. |
| `sol` | `gpt-6.2-sol` | `my-codex/gpt-6.2-sol` | Default cloud implementation, synthesis and independent checks |
| `terra` | `gpt-6.1-terra` | `my-codex/gpt-6.1-terra` | Read-only repository mapping and specified mechanical edits |
| `astra` | `gpt-6.3-astra` | `my-codex/gpt-6.3-astra` | Dedicated default for `taskType: "critical-review"` and `preset: "audit-strict"` (`reasoningEffort: "medium"`), plus explicit deep escalation |
| `luna` | Relay only | `my-codex/gpt-6-luna` | Explicit tasks and streaming dashboard translation. Use `auto` or `relay`. Skips Plus preflight. |

- `route: "auto"` uses the eligibility and quota checks below for dual-route models. An explicit `my-codex/...` model under `auto` pins the relay. Use `route: "subscription"` when relay use is not authorized.
- A forced subscription still requires a verified eligible account and permitted usage. It may override the reserve threshold or proceed with unverified windows. This is not evidence of sufficient quota. Explicit `relay` requires a configured provider.
- Local models reject forced subscription or relay and image input. Astra is a dual-route cloud family (Plus subscription `gpt-6.3-astra` first, automatic `my-codex/gpt-6.3-astra` fallback) and rejects local routes (`route: "local"` or `local/` prefix). Other recognized custom provider IDs use `channel: "custom"` and cannot be forced through the subscription.
- Use taskType to select a profile. Default and routine Git reviews use Sol medium. Scout and batch-scan default to Terra medium. Scout with taskType=complex uses Terra high. Explicit model and effort overrides on delegate take precedence. Strict audit and critical-review use Astra medium. Higher Astra tiers require explicit permission and host CODEX_ASTRA_HIGH_ALLOWED=true. Sol high stays Sol when permission is absent. For sensitive material propagate dataPolicy="no-relay" or "local-only" (with local route) to every call, including review and batch. Model availability depends on the provider.

## Local Strata Qwen4 Operating Notes (`127.0.0.1:8080`)

- **When to use local inference**:
  - **Admitted**: (1) Single-record, fixed-template structured JSON extraction with explicit missing=`null` rules and deterministic post-validation (run an existing parser directly if one exists); (2) small spec-explicit expressions or pure helper candidates validated by automated hidden/edge tests; (3) offline-only rough extraction or candidate `file:line` pointers for human/strong-model review.
  - **Not admitted for final decisions**: complex reviews, policy precedence, cross-record inference and large multi-file synthesis. Use an authorized stronger reviewer or stop if the required material cannot leave the machine.
- **Default Effort & Thinking-Budget Headroom**:
  - Standalone `subagent_direct` accepts `none` (default), `low`, `medium` or `high`. Local Agent defaults to `low`: `minimal` becomes `low`, `medium` is forwarded as `medium`, and `xhigh`, `max` or `ultra` become `high`.
  - Direct mode defaults to `maxTokens: 4096` and `temperature: 0`. The token limit covers reasoning plus answer (128–32,768). With reasoning enabled, the plugin automatically reserves answer space unless the caller supplies `reasoningBudgetTokens`; `0` omits that budget. This reduces truncation risk, not the need to check completion.
  - Direct `files`: up to 20 UTF-8 files, 128 KiB each, 400 KiB total. Delegate `contractFiles`: up to five UTF-8 files, 16 KiB each, 32 KiB total. A valid `json_object` is not a schema or source-accuracy check.
- **Serialization and reuse**: local direct and agent tasks share `strata:slot` across processes using the same coordinator directory. Reuse a direct `sessionKey` for append-only follow-ups in the same conversation and directory. History is limited to 20 direct sessions and 30 minutes of inactivity. `resetSession: true` discards the previous direct context before the new turn. KV cache hits are not guaranteed.
- **Slim Freeform Catalog (Opt-In Offline Agent)**: `subagent_delegate(model: "local")` auto-generates `strata-models.json` (`apply_patch_tool_type: "freeform"`) for opt-in offline sessions; keep `read-only` by default and require strict path guards + detached worktree + executable tests for any `workspace-write`.
- **Translation**: manual, automatic and snippet translation use only `my-codex/gpt-6-luna` with low reasoning. Local and mixed sessions can send text to the relay. Automatic translation requires a new per-project opt-in; the relay cache is separate from older translations. Failed or unverified responses leave the original text in place. Metadata-only mode and `SUBAGENT_DISABLE_TRANSLATION=true` each block translation requests. Forwarding local artifacts to a cloud task is a separate data transfer.
- **Luna observer**: Each project opts in separately. Selected task excerpts including local records go to the relay for a structured non-streaming digest. Questions use streaming responses. The Sidecar schedules these independently of worker prompts and pauses new observation requests during active relay jobs.
- **Incomplete output**: A token-limit stop, corrupt frame, missing terminal evidence, empty reply or invalid requested JSON fails the turn. Do not retry on a cloud route unless the material may leave the local environment.
- **Manual startup**: `STRATA_AUTO_START` defaults to false and does not prohibit manual start. The configured startup command requires Windows `cmd.exe`.
- **Lifecycle**: `STRATA_AUTO_START=true` enables lazy launch via `STRATA_START_SCRIPT` for explicit local MCP tasks. Startup wait defaults to 90 seconds. Idle shutdown applies to managed instances only (`STRATA_IDLE_STOP_MS`, default 600,000 ms; `0` disables). An HTTP response alone is not proof the model is ready. Check `available`, not just `responding`.

## Pre-Dispatch Quota Estimation & Safety Reserves (Cloud Routes)

The Hub uses `account/read` and `account/rateLimits/read`, with cached data when fresh enough. `subagent_quota` estimates a prospective task or up to 50 similar tasks; querying it reserves nothing. The dispatch limit remains 12 tasks per batch.

1. **Plus Eligibility Gate**: Requires `account.type === "chatgpt"` and `planType === "plus"` (configurable via `CODEX_SUBSCRIPTION_ALLOWED_PLANS`, default `plus`). If expired/downgraded to Free or API-key mode, OpenAI shorthand/default tasks route through `my-codex` relay (explicit custom-provider models continue to pass through as `channel: "custom"`).
2. **Safety Reserve Buffers (Balanced Default)**:
   - `CODEX_QUOTA_RESERVE_5H_PCT` = `10` (keep ≥ 10% of 5h window)
   - `CODEX_QUOTA_RESERVE_WEEKLY_PCT` = `5` (keep ≥ 5% of weekly window)
   - `CODEX_QUOTA_ESTIMATE_SCALE` = `1.0` (global multiplier for task consumption estimates)
   - `CODEX_QUOTA_PREFLIGHT_MAX_AGE_MS` = `30000` (max cache age before preflight refreshes live quota)
3. **Estimated 5h Consumption Model** *(weekly estimate ≈ `0.22×` of 5h estimate, min `0.5%`)*:
   - Dual-route model weights: `sol = 1.0`, `astra = 1.2`, `terra = 0.55`.
   - Base 5h % by `reasoningEffort` (standard `read-only` `sol`): `none/minimal = 1.5%`, `low = 2.5%`, `medium = 4.5%`, `high = 7.0%`, `xhigh = 12.0%`, `max = 16.0%`, `ultra = 20.0%`.
   - Mode multipliers: `compact = 0.35×`, `scout = 0.75×`, `audit-strict = 0.95×`, `read-only/review = 1.0×`, `workspace-write = 1.35×`, `tdd-hardening = 1.65×`.
   - Plus incremental adjustments for large prompts/contract files (`> 6k` chars), existing session context (`> 50k` tokens), attached images (`+0.8% × modelWeight` each), and **in-flight concurrent subscription jobs** currently running.
4. **Automatic selection**: Both windows must be known. Require `effectiveRemaining5h >= estimated5h + reserve5h` AND `effectiveRemainingWeekly >= estimatedWeekly + reserveWeekly` AND `ordinaryUsageAllowed`. Delegate, compact and review recheck reservations under the shared routing lock. Missing windows are unknown, not full. Automatic fallback does not change the original session preference; on legacy relay-only records, request `model: "sol", route: "auto"` to reset the preference.
5. **Mid-turn rate limit**: Eligible automatic delegate and review calls may retry once on the relay if time remains and the job was not cancelled. A writer additionally needs a captured Git baseline, unchanged HEAD, no observed file edits and no turn diff. An explicitly required subscription is not retried on relay. Do not assume a failed write was rolled back.

## Built-in cost estimates, not provider prices

- Local and subscription routes record zero incremental relay cost, not zero total cost. Model aliases, rates and weights are Hub configuration, not a live billing feed.
- `estimateMagpieCostUsd` in `scripts/workflow-guards.mjs` uses the following **estimated** USD per 1M tokens at the default `0.15×` multiplier (uncached input / cached input / output). Do not add reasoning tokens a second time:
  - `my-codex/gpt-6.2-sol`: `$0.30 / $0.015 / $1.50` (1× list: `$2.00 / $0.10 / $10.00`)
  - `my-codex/gpt-6.3-astra`: `$1.20 / $0.06 / $6.00` (1× list: `$8.00 / $0.40 / $40.00`)
  - `my-codex/gpt-6.1-terra`: `$0.075 / $0.00375 / $0.375` (1× list: `$0.50 / $0.025 / $2.50`)
  - `my-codex/gpt-6-luna`: `$0.015 / $0.0015 / $0.075` (1× list: `$0.10 / $0.01 / $0.50`)
- Override the estimate via `CODEX_PRICE_MULTIPLIER` (default `0.15`). A dashboard multiplier changes displayed estimates, not provider fees. Unknown rates or usage can yield no estimate.

## Telemetry Guardrails

Quota reservations and relay costs are estimates, not invoices. Account-window changes may span overlapping jobs and must not be summed as per-job consumption. A thread total is not a per-turn value.

Inspect `[Route: ...]` and `[Tokens: ... | Context: ...]` returned by `subagent_direct` / `subagent_delegate` / `subagent_review`:
- `cache_hit_ratio` (`cached / input`) and `reasoning_share` (`reasoning / output`) are diagnostic. Compare similar tasks; neither establishes accuracy or justifies lowering effort on its own.
- At 80% reported context occupancy, look for `[CONTEXT_WARNING]`. Use `subagent_delegate` with `action: "compact"` for an existing persistent agent thread, or start a new thread with a concise handoff. This action does not compact a direct HTTP session.
