import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { collectFilterDisableFlags, runGitBuffer, worktreeCheckpoint } from "./git-worktree.mjs";
import { patchId } from "./candidate-verification.mjs";

async function git(root, args, extraEnv, inputBuffer) {
  const out = await runGitBuffer(root, args, { extraEnv, inputBuffer });
  if (!out.ok) throw Error("Cannot reconcile Git target: " + out.stderr.slice(0, 300));
  return out.stdout;
}

// Materialize the prospective tree with a private index AND object store. Uncommitted
// user files never become staged entries or permanent objects in the original repository.
export async function targetFacts(root, dataDir, change) {
  const before = await worktreeCheckpoint(root);
  const index = await git(root, ["ls-files", "--stage", "-z"]);
  const objects = (await git(root, ["rev-parse", "--git-path", "objects"])).toString().trim();
  const dir = fs.mkdtempSync(path.join(dataDir, "intent-"));
  const extra = { GIT_INDEX_FILE: path.join(dir, "index"), GIT_OBJECT_DIRECTORY: dir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.resolve(root, objects) };
  try {
    await git(root, ["read-tree", "HEAD"], extra);
    const flags = await collectFilterDisableFlags(root);
    await git(root, ["-c", "core.hooksPath=" + dir, ...flags, "add", "-A", "--"], extra);
    const tree = async () => (await git(root, ["write-tree"], extra)).toString().trim();
    const facts = { head: before.headCommit, fingerprint: before.fingerprint, tree: await tree(),
      index: createHash("sha256").update(index).digest("hex") };
    if (change) {
      const patch = change.patch ?? await git(root, ["diff", "--binary", "--full-index", "--no-ext-diff",
        "--no-textconv", change.base, change.head, "--"]);
      if (change.head) facts.commits = Number(await git(root, ["rev-list", "--count", change.base + ".." + change.head]));
      try {
        await git(root, ["apply", "--cached", "--binary", "-"], extra, patch);
        facts.expected = await tree();
      } catch (error) {
        // Cherry-pick may need a semantic merge. Keep an ambiguous crash for explicit reconciliation.
        if (!change.head) throw error;
      }
      if (before.fingerprint !== (await worktreeCheckpoint(root)).fingerprint) throw Error("Target changed before apply");
    }
    return facts;
  } finally {
    fs.rmSync(dir, { force: true, recursive: true });
  }
}

export async function inspectIntent(op, dataDir) {
  const current = await targetFacts(op.root, dataDir);
  const prior = op.before;
  if (op.after) return current.fingerprint === op.after.fingerprint ? "applied" : "target_changed";
  if (current.fingerprint === prior.fingerprint) return "not_applied";
  if (!prior.expected || current.tree !== prior.expected || prior.tree === current.tree) return "uncertain";
  if (op.mode === "apply")
    return current.index === prior.index && current.head === prior.head ? "applied" : "uncertain";
  const base = await git(op.root, ["merge-base", prior.head, current.head]);
  const count = await git(op.root, ["rev-list", "--count", "--first-parent", prior.head + ".." + current.head]);
  const tree = await git(op.root, ["rev-parse", "HEAD^{tree}"]);
  return base.toString().trim() === prior.head && Number(count) === prior.commits &&
    tree.toString().trim() === prior.expected && !(await worktreeCheckpoint(op.root)).dirty ? "applied" : "uncertain";
}

export async function createIntent({ change, previous, job, snapshot, mode, candidate, root, key, dataDir, id }) {
  const before = await targetFacts(root, dataDir, change);
  const patch = patchId(change);
  if (previous) {
    if (previous.snapshot !== snapshot || previous.mode !== mode || previous.patch !== patch ||
        previous.before.fingerprint !== before.fingerprint || previous.candidate !== candidate?.key)
      throw Error("Unresolved operation changed. Inspect the original operation before retrying.");
    return previous;
  }
  return { id: id || randomUUID(), phase: "prepared", writer: job.jobId, root, key, mode, snapshot, patch,
    path: job.worktreePath, owner: job.conversationId, candidate: candidate?.key, before, created: Date.now() };
}
