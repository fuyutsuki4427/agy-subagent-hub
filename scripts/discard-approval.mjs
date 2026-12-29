import fs from "node:fs";
import path from "node:path";
import { worktreeCheckpoint } from "./git-worktree.mjs";

// This grant lives outside the checkout. No MCP argument can issue one.
function ticket(dataDir, id) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw Error("Invalid discard job");
  return path.join(dataDir, "discard-" + id + ".json");
}

export async function discardIdentity(writer) {
  if (!writer?.worktreePath || writer.status === "running") throw Error("No idle writer to discard");
  const checkpoint = await worktreeCheckpoint(writer.worktreePath, { includeIgnored: true });
  return { id: writer.jobId, path: writer.worktreePath, snapshot: checkpoint.fingerprint };
}

export function grantDiscard(dataDir, identity) {
  const file = ticket(dataDir, identity.id);
  const temp = file + "." + process.pid + ".tmp";
  fs.writeFileSync(temp, JSON.stringify({ ...identity, until: Date.now() + 300_000 }), { flag: "wx", mode: 0o600 });
  fs.renameSync(temp, file);
}

export async function requireDiscardApproval(dataDir, writer, receipt, operation) {
  if (!writer) throw Error("No recorded writer. Retain the tree for inspection.");
  const state = await worktreeCheckpoint(writer.worktreePath);
  const integrated = receipt?.snapshot === state.fingerprint && operation?.writer === writer.jobId &&
    receipt.operationId === operation.id && ["complete", "retained"].includes(operation.phase);
  if (!state.hasIgnored && !writer.scopeRecovery &&
      (integrated || (!state.dirty && state.headCommit === writer.worktreeBase && !operation))) return;
  const file = ticket(dataDir, writer.jobId);
  const info = fs.lstatSync(file, { throwIfNoEntry:false });
  if (info?.isFile() && info.size < 4096) {
    const grant = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.unlinkSync(file);
    if (grant.id === writer.jobId && grant.path === writer.worktreePath &&
        Number.isSafeInteger(grant.until) && grant.until > Date.now() && grant.until <= Date.now() + 300_000 &&
        grant.snapshot === (await discardIdentity(writer)).snapshot) return;
  }
  throw Error("Discard approval required. Preserve the worktree. Only the user can approve the current snapshot in a local terminal with node scripts/approve-discard.mjs " + writer.jobId);
}
