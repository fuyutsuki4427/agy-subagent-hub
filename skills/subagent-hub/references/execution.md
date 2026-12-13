# Execution policy · 4.0

## Dispatch

Gemini writes the detailed plan and acceptance criteria before delegating. Keep frontend files and mixed client/server files with Gemini. Send only relevant parts of the plan and ask for a concise result. Use `subagent_quota({brief:true})` for a short estimate, or pass `cwd` and `includePolicy:true` for grants, tickets, recent maintenance history and estimated relay costs. Do not fetch full history on each turn.

- L0 uses the default read-only sandbox for investigation. L1 uses workspace-write for project changes. Use a detached worktree, backend allowedPaths, protectUi and onViolation=fail. Verify the Git delta before integrating.
- L2 requires an exact trusted project cwd and workspace-write. Request only needed options in delegate or an individual batch delegate step. `networkAccess:true` permits network operations such as dependency downloads. `extraWriteRoots` lists existing absolute directories in the grant. L2 never auto-replays. Git scope audits do not cover external paths, installed software, ignored outputs or network side effects. Check those separately. Local Strata and read-only jobs cannot request L2.
- L3 uses `subagent_maintenance({ticket:"approved-name"})` for a specific preapproved binary replacement. Never manufacture approval, edit the host policy from a worker or pass arbitrary commands. Check the target's own maintenance requirements first. Stop if a required backup, host-only script or verification step is outside this tool's capabilities.

## Failure handling

Use `autoEscalate:true` for an ordinary fresh Sol assignment without a session, extended access or output schema. On a strict writer with a new isolated worktree, an observed failing final test can trigger one repair pass from the current checkout after scope checks. A leading `[NEEDS_ASTRA]` requests one high-effort Astra attempt on the same channel if read-only or verified unchanged. All attempts share the original deadline. A dirty checkout requires inspection. Never automatically repeat an install or bypass authorization. Use `subagent_review` for independent Astra review.

## Host configuration

Only an operator should edit the installed MCP server's env. Set `SUBAGENT_POLICY_JSON` to a JSON **string** containing the desired subset of this example, then reload MCP and Sidecar. Keep it outside the task workspace. Supply the same environment and data directory to any standalone CLI. Use `SUBAGENT_VERBOSE_TOOLS=1` to restore long tool descriptions.

```json
{
  "projects": [
    {"cwd":"E:/example","networkAccess":true,"extraWriteRoots":["E:/cache/example"]},
    {"cwd":"E:/private","denyRelay":true}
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
