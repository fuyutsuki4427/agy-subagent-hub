# Execution policy · 4.17.4

Strict targeted Node tests in the task cwd infer `node_modules` when package.json has non-optional dependencies or devDependencies. Preview with `preflightOnly:true`. Full copies require a project grant even in required mode. Explicit `node_modules/...` requiredInputs select a narrower plan. For retained environment failures, inspect the diff and pass the check result's `recovery.request` to `subagent_delegate` after repairing inputs.

For a retained writer use continueJobId with inheritPolicy=true and a new instruction. Only verify unchanged, complete edits with strict targeted tests via verifyOnly=true. Repair missing host inputs first. Check contract changes and inspect scope or input-integrity failures before continuing. In worktreeInputMode=required declare exact requiredInputs covered by the project's grant.

## Dispatch

Dispatch discovery scouts before detailed planning. Gemini writes the plan and acceptance criteria before delegating implementation. Keep frontend files and mixed client/server files with Gemini. Send only relevant parts of the plan and ask for a concise result. Use `subagent_quota({brief:true})` for a short estimate, or pass `cwd` and `includePolicy:true` for grants, tickets, recent maintenance history and estimated relay costs. Do not fetch full history on each turn.

- L0 uses the default read-only sandbox for investigation. L1 uses workspace-write for project changes. Use a detached worktree, backend allowedPaths, protectUi and onViolation=fail. Verify the Git delta before integrating.
- L2 requires an exact trusted project cwd and workspace-write. Request only needed options in delegate or an individual batch delegate step. `networkAccess:true` permits network operations such as dependency downloads. `extraWriteRoots` lists existing absolute directories in the grant. L2 never auto-replays. Git scope audits do not cover external paths, installed software, ignored outputs or network side effects. Check those separately. Local Strata and read-only jobs cannot request L2.
- L3 uses `subagent_maintenance({ticket:"approved-name"})` for a specific preapproved binary replacement. Never manufacture approval, edit the host policy from a worker or pass arbitrary commands. Check the target's own maintenance requirements first. Stop if a required backup, host-only script or verification step is outside this tool's capabilities.

## Detached test inputs

Before dispatch, check the test entry points and Git ignore rules. Declare known local dependencies with `requiredInputs` on an isolated writer. For example, use `["node_modules/three","private/dictionary.json"]` with `worktree:true`. Missing paths stop the job before model execution. The declaration grants no access. If needed, inspect `subagent_quota({cwd,includePolicy:true})`.

The host may authorize `worktreeInputs` under the exact project cwd. Every detached writer for that cwd receives temporary copies of those files or node_modules trees. Supply only data approved for all permitted models and routes. Both checkouts must ignore them. No scripts, links, overwrites, tracked entries or arbitrary directory grants. Limits are 24 paths, 60,000 entries, 64 levels and 1 GiB per turn. Inspect modified or leftover inputs before any cleanup.

For `environment` failures, inspect diagnostics before considering code changes. With a retained job and repaired host inputs, send one `subagent_delegate` using the same settings, `continueJobId` and a verification prompt. Set `verifyOnly:true` only for complete edits with strict targeted test commands. Each recognized test needs fresh success in the same cwd. The writer sandbox still applies. Edits, missing test evidence and snapshot drift block acceptance. Keep `requiredInputs` and all original delivery and verification settings unchanged. For `test_failed` inspect the failing assertion and for `delivery` inspect missing deliverables. Use ordinary continuation when changes are required.

## Failure handling

For fresh ordinary Sol tasks use autoEscalate=true. Sessions, extended grants and output schemas are excluded. Only one step is available per job on its current channel, under the original deadline and budget. Sol low advances to Sol medium, Sol medium to Sol high, Sol high to Astra medium. A technical blocker requires read-only access or a verified clean baseline. A test failure explicitly reported as a code defect with [TEST_REPAIR] can instead use the same step for a scoped repair in a new strict detached worktree. Do not escalate permission, network, quota or missing dependency errors. Return unresolved issues to Gemini. Routine subagent_review uses Sol medium. Select critical-review for independent Astra medium review.

## Host configuration

Only an operator should edit the installed MCP server's env. Set `SUBAGENT_POLICY_JSON` to a JSON **string** containing the desired subset of this example, then reload MCP and Sidecar. Keep it outside the task workspace. Supply the same environment and data directory to any standalone CLI. Use `SUBAGENT_VERBOSE_TOOLS=1` to restore long tool descriptions.

```json
{
  "projects": [
    {"cwd":"E:/example","networkAccess":true,"extraWriteRoots":["E:/cache/example"]},
    {"cwd":"E:/private","denyRelay":true,"worktreeInputs":["node_modules","private/dictionary.json"]}
  ],
  "taskUsd":0.50,
  "dailyUsd":3,
  "maintenance":{
    "approved-name":{
      "target":"E:/tools/example.exe",
      "url":"https://example.invalid/versioned-release.exe",
      "sha256":"replace-with-64-lowercase-hex-characters-from-a-trusted-source",
      "expectedVersion":"example 1.2.3",
      "doctor":true
    }
  }
}
```

Maintenance requires an existing regular file, a pinned SHA-256, an HTTPS asset up to 128 MiB, and exact stdout for --version. Optional doctor checks exit status. A same-directory backup is retained on success. Ordinary verification failures restore the old file. Inspect the audit and backup manually after an interruption or failed rollback. The same ticket, target and digest cannot be replayed in the same data directory, including after failure. Remove consumed grants. Do not authorize a target writable by untrusted jobs.

Relay limits are **estimates** using the configured pricing multiplier. Omitted limits are unlimited. Zero blocks new relay usage. SQLite reserves up to the task limit or remaining daily budget before dispatch. With only a daily limit, a single job can temporarily hold all remaining funds. A missing usage report keeps its hold through the local day. Delegate token updates can cancel a running job. Review, compaction, standalone CLI and Luna translation settle after the call. The final bill can exceed an estimate. Use provider-side limits for a hard ceiling. Batch steps are separate jobs. The ledger follows the data directory.

Global or project `denyRelay:true` blocks relay and custom model routes and protected Sidecar translations. The project check follows cwd and known project origins. Do not forward sensitive artifacts, prompts or session history to another project. Subscription inference also sends data off-machine. Use local execution and disable translation for fully offline work.
