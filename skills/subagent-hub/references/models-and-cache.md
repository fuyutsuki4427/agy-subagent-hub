# Local Strata & Cloud Plus-First Routing, Pricing & Cache Reference

## Multi-Backend Routing Matrix (Local Strata Qwen4 + ChatGPT Plus + `my-codex` Relay)

| Shorthand | Primary Channel & Model | Fallback Channel & Model | Supported Reasoning Efforts | Policy |
| :--- | :--- | :--- | :--- | :--- |
| `local` / `qwen4` / `strata` | Local Strata `qwen4-35b-a3b-compact` (512k, `$0` offline, 1-slot) | — (fail-closed offline) | `none, low, high` (`medium` maps to `high` in Qwen4; `xhigh/max/ultra` clamped to `high`) | **Narrow local `$0` tier**: Direct fast-path via `subagent_direct` (default `none`) for deterministic-checked fixed-template JSON extraction, small test-verified expressions/helpers, passive translation, and offline candidate pointers; `subagent_delegate(model: "local")` is opt-in offline-only (never default for coding or security reviews); lazy auto-start + 10m idle auto-stop |
| `sol` *(cloud default)* | Plus Subscription `gpt-6.2-sol` (500k) | `my-codex/gpt-6.2-sol` (512k) | `low, medium, high, xhigh, max, ultra` | **Cloud primary default**: Plus first when active & quota suffices; auto-fallback to `my-codex` |
| `terra` | Plus Subscription `gpt-6.1-terra` (500k) | `my-codex/gpt-6.1-terra` (512k) | `low, medium, high, xhigh, max, ultra` (`none` on relay) | **Cloud scout & batch tier**: Plus first (`0.55×` weight) → auto `my-codex` fallback (`1/4` Sol rate); read-only parallel codebase recon (`preset: "scout"`, `low`/`medium`) or zero-ambiguity mechanical batches |
| `astra` | — | `my-codex/gpt-6.2-astra` (512k) | `low, medium, high, xhigh, max, ultra` | **Relay escalation**: fallback when `sol` remains stuck (4× Sol relay cost) |
| `luna` | Plus Subscription `gpt-6-luna` (272k) | `my-codex/gpt-6-luna` (512k) | `low, medium, high, xhigh, max` (`none` on relay) | **Retired from auto-routing** (explicit user override only) |

Any other provider-prefixed model exposed by Magpie (e.g. `deepseek/deepseek-flash`) passes through verbatim as `channel: "custom"`.

## Local Strata Qwen4 Operating Notes (`127.0.0.1:8080`)

- **Empirical Admission Boundary (Qwen4-35B-A3B-Compact · 3B Active MoE)**:
  - **Admitted**: (1) Single-record, fixed-template structured JSON extraction with explicit missing=`null` rules and deterministic post-validation (run an existing parser directly if one exists); (2) small spec-explicit expressions or pure helper candidates validated by automated hidden/edge tests; (3) passive `subagent_viz` UI translation (`reasoningEffort: "none"`); (4) offline-only rough extraction or candidate `file:line` pointers for human/strong-model review.
  - **Not Admitted (Route to Gemini 4 / Cloud `sol`)**: Security audits and final code reviews (measured misses on textbook path-traversal vulnerabilities even at `low`), policy/clause precedence/revocation/conflict adjudication, cross-batch record inference, and large multi-file codebase digestion (prone to 120s+ timeouts and high verification rework).
- **Default Effort & Thinking-Budget Headroom**:
  - `subagent_direct` defaults to `reasoningEffort: "none"` (3–8× faster and higher pass rate than `low` on fixed extraction, translation, and small pure functions).
  - Qwen4's native template levels are `none/off`, `low`, `high`, `xhigh` (Strata maps `"medium"` directly to `"high"`).
  - When `reasoningEffort !== "none"`, `local-strata.mjs` automatically computes `reasoning_budget_tokens` to reserve answer headroom inside `maxTokens` (preventing mid-thought `length` truncation / `structured_output_failed`), and surfaces Strata mid-stream SSE `error` objects verbatim instead of reporting empty streams. Pass `reasoningBudgetTokens: 0` only to explicitly disable Strata's budget.
  - On failed/mismatched local outputs, escalate directly to Gemini 4 or Cloud `sol` with original source material — do not auto-retry by bumping Qwen4 effort.
- **1-Slot Serialization & Prefix Reuse**: Local jobs serialize on the 1-slot queue (`strata:slot`). Keep follow-ups append-only on the same `sessionKey` to preserve history in `hub-state.sqlite` across MCP restarts (note: prefix KV reuse is best-effort and not guaranteed under all `json_object` or multi-file workloads).
- **Slim Freeform Catalog (Opt-In Offline Agent)**: `subagent_delegate(model: "local")` auto-generates `strata-models.json` (`apply_patch_tool_type: "freeform"`) for opt-in offline sessions; keep `read-only` by default and require strict path guards + detached worktree + executable tests for any `workspace-write`.
- **Passive Sidecar Translation & Local Data Boundary**: `subagent_viz` passively probes `127.0.0.1:8080/health` (skipping when `strata:slot` is busy): when Local Qwen4 is already running & idle, translations run locally at `$0` (`reasoning_effort: "none"`). For cloud jobs, offline/busy Strata falls back to `gpt-6-luna` without auto-starting Qwen4. **For local-routed (`route: "local"`) jobs and snippets, cloud fallback is strictly blocked** so offline/sensitive text never leaves the machine.
- **Lifecycle**: `STRATA_AUTO_START=true` lazy-starts the script configured in `STRATA_START_SCRIPT` on explicit local tasks and persists managed PID/timestamps in `hub-state.sqlite`, auto-stopping only its own managed process tree after `STRATA_IDLE_STOP_MS` (default `600000` ms = 10 min) of idle time.

## Pre-Dispatch Quota Estimation & Safety Reserves (Cloud Routes)

Before launching a subscription-eligible task, `subagent-hub` checks `account/read` + `account/rateLimits/read`:

1. **Plus Eligibility Gate**: Requires `account.type === "chatgpt"` and `planType === "plus"` (configurable via `CODEX_SUBSCRIPTION_ALLOWED_PLANS`, default `plus`). If expired/downgraded to Free or API-key mode, OpenAI shorthand/default tasks route through `my-codex` relay (explicit custom-provider models continue to pass through as `channel: "custom"`).
2. **Safety Reserve Buffers (Balanced Default)**:
   - `CODEX_QUOTA_RESERVE_5H_PCT` = `10` (keep ≥ 10% of 5h window)
   - `CODEX_QUOTA_RESERVE_WEEKLY_PCT` = `5` (keep ≥ 5% of weekly window)
   - `CODEX_QUOTA_ESTIMATE_SCALE` = `1.0` (global multiplier for task consumption estimates)
   - `CODEX_QUOTA_PREFLIGHT_MAX_AGE_MS` = `30000` (max cache age before preflight refreshes live quota)
3. **Estimated 5h Consumption Model** *(weekly estimate ≈ `0.22×` of 5h estimate, min `0.5%`)*:
   - Model weights: `sol = 1.0`, `terra = 0.55`, `luna = 0.25`.
   - Base 5h % by `reasoningEffort` (standard `read-only` `sol`): `none/minimal = 1.5%`, `low = 2.5%`, `medium = 4.5%`, `high = 7.0%`, `xhigh = 12.0%`, `max = 16.0%`, `ultra = 20.0%`.
   - Mode multipliers: `compact = 0.35×`, `scout = 0.75×`, `audit-strict = 0.95×`, `read-only/review = 1.0×`, `workspace-write = 1.35×`, `tdd-hardening = 1.65×`.
   - Plus incremental adjustments for large prompts/contract files (`> 6k` chars), existing session context (`> 50k` tokens), attached images (`+0.8% × modelWeight` each), and **in-flight concurrent subscription jobs** currently running.
4. **Decision Condition**: Subscription is used iff `effectiveRemaining5h >= estimated5h + reserve5h` AND `effectiveRemainingWeekly >= estimatedWeekly + reserveWeekly` AND `ordinaryUsageAllowed`. Otherwise, the task routes directly to `my-codex`.
5. **Mid-Turn Rate-Limit Failover**: Under `route: "auto"`, if a Plus turn hits `usageLimitExceeded`, quota cache is refreshed immediately. For `read-only` tasks (or `workspace-write` tasks with a verified unchanged workspace), the server auto-retries once on `my-codex`.

## Magpie Relay Pricing (`0.15×` Effective Multiplier, Applies to Relay Runs Only)

- **Local Strata & Plus Subscription Runs**: Reported as `Billing: Local ($0)` or `Billing: Plus ($0)` (`estimatedCostUsd: 0`).
- **Effective Relay Unit Cost at `0.15×` (per 1M tokens, input / cached / output+reasoning)**:
  - `my-codex/gpt-6.2-sol`: `$0.30 / $0.015 / $1.50` (1× list: `$2.00 / $0.10 / $10.00`)
  - `my-codex/gpt-6.2-astra`: `$1.20 / $0.06 / $6.00` (1× list: `$8.00 / $0.40 / $40.00`)
  - `my-codex/gpt-6.1-terra`: `$0.075 / $0.00375 / $0.375` (1× list: `$0.50 / $0.025 / $2.50`)
  - `my-codex/gpt-6-luna`: `$0.015 / $0.0015 / $0.075` (1× list: `$0.10 / $0.01 / $0.50`)
- Override multiplier via `CODEX_PRICE_MULTIPLIER` (default `0.15`).

## Telemetry Guardrails

Inspect `[Route: ...]` and `[Tokens: ... | Context: ...]` returned by `subagent_direct` / `subagent_delegate` / `subagent_review`:
- `cache_hit_ratio` (`cached / input`): Target `> 70%` on multi-turn runs; `< 50%` flags prefix instability or over-fragmentation.
- `reasoning_share` (`reasoning / output`): `> 80%` on a `< 300`-line audit signals `xhigh` overkill—step down to `high` (or `"low"`/`"none"` on local Qwen4).
- **Context Window Occupancy (`Context: used/window (pct%)`)**: When utilization reaches `>= 80%`, `[CONTEXT_WARNING]` is emitted automatically—run `subagent_delegate` with `action: "compact"` on that `sessionKey` (or start fresh).
