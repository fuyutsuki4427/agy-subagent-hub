import { normalizeCwdKey } from "./local-path-guard.mjs";
import { recoveryRequest } from "./continuation.mjs";

export function orderWriters(records) {
  return records.sort((a, b) => {
    const delta = Date.parse(b.startedAt) - Date.parse(a.startedAt);
    if (delta) return delta;
    if (a.continuedFrom === b.jobId) return -1;
    if (b.continuedFrom === a.jobId) return 1;
    return 0;
  });
}

export function writerBlockers(writers, target, jobId, mode) {
  const [latest] = writers;
  if (!latest) return [{ code: "writer_unknown", reason: "No recorded writer. Inspect the retained worktree." }];
  const blockers = [];
  if (!latest.originRepoRoot || !latest.worktreeBase || latest.kind !== "delegate" ||
      normalizeCwdKey(latest.originRepoRoot) !== normalizeCwdKey(target.originRepoRoot) ||
      latest.worktreeBase !== target.worktreeBase || !Number.isFinite(Date.parse(latest.startedAt)) ||
      writers.slice(1).some(w => w.startedAt === latest.startedAt && latest.continuedFrom !== w.jobId)) {
    blockers.push({ code: "writer_ambiguous", reason: "Writer order, origin or base is uncertain. Inspect the retained worktree." });
  }
  if (jobId && jobId !== latest.jobId) {
    blockers.push({ code: "stale_writer", reason: "Check the latest worktree writer: " + latest.jobId });
  }
  if (latest.status !== "completed" || latest.ok !== true) {
    blockers.push({ code: "writer_not_successful",
      reason: "Latest writer is " + latest.status + " without a successful outcome. Retain edits for recovery." });
  }
  if (mode === "cherry-pick" && writers.some(writer => writer.snapshotSources?.length)) {
    blockers.push({ code: "composition", reason: "Composed snapshots require apply so parent changes are included." });
  }
  return blockers;
}

export function integrationRecovery(writer, blockers, result, eligible) {
  const codes = new Set(blockers.map(b => b.code));
  const preserve = { preserveWorktree: true, noManualApply: true };
  if (codes.size === 1 && codes.has("candidate_required"))
    return { ...preserve, action: "verify", hint: "Verify the combined candidate, then check again." };
  const stable = writer?.outputSnapshot && result.sourceStable && writer.outputSnapshot === result.snapshot;
  if (eligible && stable && [...codes].every(code => ["delivery","writer_not_successful"].includes(code)))
    return { ...preserve, action:"review_objection", snapshot:result.snapshot,
      hint:"Review counterexample, full diff and deliverables. Use verify with controllerDecision only if resolved." };
  if (stable && writer.continuationPolicy && !writer.scopeRecovery &&
      [...codes].every(code => ["writer_not_successful","delivery","verification","environment"].includes(code))) {
    const request = recoveryRequest(writer);
    if (request?.verifyOnly)
      return { ...preserve, action: "verify_only", continueJobId: writer.jobId, request,
        hint: "Check retained edits and repair missing inputs first. Run subagent_delegate with request to retest unchanged edits." };
    return { ...preserve, action:"continue", continueJobId:writer.jobId,
      hint:"Repair missing inputs or delivery, then continue the retained writer with the original policy." };
  }
  return { ...preserve, action:"inspect", hint:"Resolve blockers and recheck. Do not apply a manual patch or force cleanup." };
}
