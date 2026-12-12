# Existing Desktop threads · explicit opt-in only

This is a separate CLI workflow, not a `subagent-hub` tool. Use it **only** when the user explicitly asks to send a message to an existing Desktop thread. For an ordinary follow-up to a Hub task, use its `sessionKey` or `jobId` instead.

1. **Confirm the destination.** Prefer the user-selected thread UUID. If the exact name is ambiguous, ask which thread they mean. Never substitute the most recently active conversation.
2. **Check the installed CLI.** Run `codex queue --help` first. The locally checked `codex-cli 0.177.1` accepts a session UUID or exact name for `--thread` and requires `--message`. If the command is unavailable, stop rather than starting a second writer.
3. **Respect the target's settings.** The target thread controls model, tools and permissions. This path does not apply Hub routing, quota reservations, worktree isolation, scope checks or local-only guarantees. Do not forward restricted content to an unapproved destination.
4. **Queue once.** Use an argument array, e.g. `codex queue --thread <thread-uuid> --message <text>`, with message text passed as one argument. Do not concatenate untrusted text into shell code. A successful queue operation is not proof that a turn started or finished. The optional `--resume` asks the CLI to attempt a resume after queueing; that attempt may fail with a warning even if queueing succeeds.
5. **Verify the reply separately.** Prefer the target conversation's own UI. If inspecting a local transcript is appropriate, limit access to that thread, record the position before sending, and correlate the new user message with its own terminal turn. Do not mistake an earlier turn finishing for the queued reply. On cancellation, ambiguity or timeout, report the last confirmed state and do not send a duplicate.

Never edit Desktop state or transcript files. `subagent_wait` and `scripts/wait-job.mjs` accept Hub job IDs, not Desktop thread IDs.
