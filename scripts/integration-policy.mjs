import { normalizeCwdKey } from "./local-path-guard.mjs";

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
