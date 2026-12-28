# Audit and acceptance

The selected Gemini model initiates independent review on request or when a second assessment would materially reduce risk within the user's scope. Honor opt-outs, budget, route and data restrictions. Usually one focused proactive pass suffices. Never chain a review to every scout or edit, retry to generate findings or start a repair loop. Gemini owns final decisions. No review verdict authorizes edits or integration.

Target a concrete uncertainty in the actual candidate, including Gemini-authored changes. Prefer Sol medium for ordinary regressions and critical-review (Astra medium) for high-impact risks while the decision is still reversible. A tiny change to an access check can warrant more scrutiny than a large mechanical rename. Reuse evidence that still covers the candidate.

For a history rewrite, check the affected refs and local retention directly before pushing. A single commit diff cannot establish that all historical objects were removed. If history may contain secrets, keep raw inspection local. Use a read-only reviewer on a safe scope such as a sanitized verification script or redacted evidence, and report limits. Keep credentials, pushes and deployments with Gemini.

## Evidence

For each Confirmed Bug, require file:line, full reachable trigger in a supported environment, why actual guards fail, violated expectation and observed or logically necessary impact, plus a minimal reproduction, failing test or sufficient static proof. Try to invalidate the finding using callers, types, validation, state transitions, lifecycle and recovery. Do not require production incidents or executable tests for a complete proof. Do not treat a merely unsupported internal call as a defect. Check whether real inputs can reach it.

## Decisions

- P0 catastrophic impact or P1 core failure merits immediate assessment. Block affected delivery where appropriate. Normally fix P2 localized defects in scope. Weigh P3 against complexity and compatibility. Only accepted Confirmed Bugs qualify for a separate, authorized fix.
- Potential Risk requires credible evidence, a missing check and meaningful impact. Verify consequential uncertainty first. Hardening Suggestion is optional and limited to two items. Neither authorizes changes. Omit False Positive unless resolving a dispute.
- Record a short disposition for each material issue. Use module/symbol, cause and invariant as the key, independent of shifting line numbers. Combine duplicates. Carry accepted risks, rejected claims and verified fixes forward as prior decisions. Reopen only with material changes and explain why.

## Convergence

1. Initial review covers the agreed change. Zero findings is valid. State coverage, relevant unverified areas and remaining risks. An execution failure or missing required coverage is incomplete, never a pass.
2. After an accepted fix, verify the original trigger, modified paths, direct regressions and relevant tests only. Pass the same revision boundary, plus for example `"auditContext":{"round":2,"focus":"parser fallback and its direct callers","prior":"B17 parser/empty input/default invariant. Fix applied, verify fallback. B18 accepted risk, unchanged."}`. Use the correct current diff or snapshot. Pass this object on subagent_review, a strict delegate or the relevant batch step. Prior decisions are supplied by Gemini, not inferred from other conversations.
3. Stop when covered. Only Gemini may choose another pass for an important unresolved issue or changed evidence. Include a specific `reason` from round 3. Widen only when the change affects a shared contract, public API, data structure or similarly broad dependency. Explain the added scope. Preserve blockers when stopping. Never repeat a review merely to exhaust a budget or reach a round count.
