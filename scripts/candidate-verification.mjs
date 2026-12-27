import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  createDetachedWorktree, integrateDetachedWorktree, removeDetachedWorktree, runGitBuffer,
  worktreeCheckpoint, resolveSubdirInWorktree,
} from "./git-worktree.mjs";
import { validateInputs, prepareInputs, inputFingerprint, selectedInputs } from "./worktree-environment.mjs";
import { reportedTestCount } from "./verification-report.mjs";

const exec = promisify(execFile);
const digest = input => createHash("sha256").update(input).digest("hex");
export const patchId = ({ patch, head, base }) => digest(patch ?? JSON.stringify([head, base]));

export function validateCandidateConfig(config) {
  if (!config?.tests?.length) throw Error("candidateVerification requires host-approved Node test files");
  for (const files of [config.tests, config.smoke ?? [], config.paths ?? [], config.requiredInputs ?? []]) validateInputs(files);
  if ([...config.tests, ...(config.smoke ?? [])].some(p => !/\.[cm]?js$/i.test(p)))
    throw Error("Candidate tests must be literal Node JavaScript files.");
  if (config.timeoutMs !== undefined && (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 100 || config.timeoutMs > 300000))
    throw Error("Invalid candidate timeoutMs");
}

async function git(root, args, inputBuffer) {
  const r = await runGitBuffer(root, args, { inputBuffer });
  if (!r.ok) throw Error("Candidate Git view unavailable: " + r.stderr.slice(0, 300));
  return r.stdout;
}

// Preserve the index separately from the actual bytes. A checkout of HEAD loses both dirty
// contracts and untracked project files. Never follow a link into another directory.
async function view(root, copyTo) {
  const [index, others] = await Promise.all([
    git(root, ["ls-files", "-s", "-z"]), git(root, ["ls-files", "-o", "--exclude-standard", "-z"]),
  ]);
  const entries = index.toString().split("\0").filter(Boolean);
  const files = new Set(others.toString().split("\0").filter(Boolean));
  for (const line of entries) {
    if (!/^100(?:644|755) [a-f0-9]+ 0\t/.test(line)) throw Error("Resolve links, submodules or index conflicts first");
    files.add(line.slice(line.indexOf("\t") + 1));
  }
  if (copyTo) await git(copyTo, ["update-index", "-z", "--index-info"], index);
  const hash = createHash("sha256").update(index);
  let bytes = 0;
  if (files.size > 60000) throw Error("Candidate exceeds 60000 entries. Verify manually.");
  for (const file of [...files].sort()) {
    if (path.isAbsolute(file) || file.split("/").some(p => !p || /^\.{1,2}$|^\.git$|[:\\]/i.test(p)))
      throw Error("Unsupported candidate path");
    const source = path.join(root, file);
    let current = root;
    for (const part of file.split("/")) {
      current = path.join(current, part);
      if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error("Redirected candidate path " + file);
    }
    const stat = fs.lstatSync(source, { throwIfNoEntry: false });
    hash.update(JSON.stringify([file, stat?.size ?? null, stat?.mode]));
    if (!stat) continue;
    if (!stat.isFile() || (bytes += stat.size) > 1024 ** 3) throw Error("Candidate requires regular files under 1 GiB");
    if (copyTo) {
      const dest = path.join(copyTo, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
    }
    for await (const buf of fs.createReadStream(source)) hash.update(buf);
  }
  return hash.digest("hex");
}

export async function candidatePlan(writer, grant, mode) {
  const config = grant.candidateVerification;
  const cwd = writer.originCwd || writer.originRepoRoot;
  const required = [...new Set([...(writer.environment?.required ?? []), ...(config.requiredInputs ?? [])])];
  const inputs = selectedInputs(grant, required);
  const [target, source, env] = await Promise.all([
    worktreeCheckpoint(writer.originRepoRoot), worktreeCheckpoint(writer.worktreePath), inputFingerprint(cwd, inputs),
  ]);
  if (target.overlap.length || source.overlap.length) throw Error("Resolve partially staged files before candidate verification.");
  const key = digest(JSON.stringify([mode, writer.jobId, writer.worktreeBase, writer.executionContract?.digest,
    source.fingerprint, target.fingerprint, env, config, process.version]));
  return { key, mode, source: source.fingerprint, target: target.fingerprint, env, required, cwd };
}

export async function runApprovedTests(root, cwd, files, timeout, signal) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-verify-"));
  const env = { TEMP: temp, TMP: temp, TMPDIR: temp, HOME: temp, USERPROFILE: temp, PATH: path.dirname(process.execPath) };
  if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
  const started = Date.now();
  const results = [];
  try {
    for (const file of files) {
      signal?.throwIfAborted();
      const remaining = timeout - (Date.now() - started);
      if (remaining < 1) throw Error("Candidate checks timed out");
      const args = ["--permission", "--allow-fs-read=" + root, "--allow-fs-read=" + temp,
        "--allow-fs-write=" + temp, "--test", "--experimental-test-isolation=none", "--test-reporter=tap", "./" + file];
      const result = await exec(process.execPath, args, { cwd, env, timeout: remaining, signal,
        maxBuffer: 256 * 1024, windowsHide: true, killSignal: "SIGKILL" }).catch(error => error);
      const count = reportedTestCount(result.stdout);
      const passed = Number(result.stdout?.match(/^# pass (\d+)/m)?.[1]);
      const ok = !(result instanceof Error) && count > 0 && passed > 0;
      results.push({ file, ok, count, exitCode: ok ? 0 : result.code ?? null,
        ...(!ok ? { error: result.killed ? "timeout or cancelled" :
          String(result.stderr || result.stdout || result.message || "No passing tests").slice(-900) } : {}) });
      if (!ok) break;
    }
    return { ok: results.length === files.length && results.every(r => r.ok), results, ms: Date.now() - started };
  } finally {
    fs.rmSync(temp, { force: true, recursive: true });
  }
}

export async function verifyCandidate(writer, grant, plan, dataDir, signal) {
  const config = grant.candidateVerification;
  const root = writer.originRepoRoot;
  const scratch = await createDetachedWorktree({ cwd: root, dataDir, worktreeId: "verify-" + randomUUID(), empty: true });
  if (!scratch.created) throw Error("Cannot allocate verification worktree");
  const copy = scratch.worktreePath;
  let inputs, patch;
  try {
    const original = await view(root, copy);
    if (original !== await view(copy)) throw Error("Target bytes or staged entries cannot be mirrored exactly");
    const integrated = await integrateDetachedWorktree({ ...writer, dataDir, rehearsal: copy, mode: plan.mode,
      expectedSnapshot: plan.source, beforeWrite: data => { patch = patchId(data); } });
    if (!integrated.ok || !integrated.applied || !integrated.sourceStable)
      throw Error(integrated.error || "Candidate patch is empty or no longer stable");
    const cwd = resolveSubdirInWorktree(plan.cwd, root, copy);
    inputs = await prepareInputs({ origin: plan.cwd, target: cwd, inputs: grant.worktreeInputs,
      mode: grant.worktreeInputMode, sets: grant.worktreeInputSets, required: plan.required, signal });
    const expected = await view(copy);
    const tests = await runApprovedTests(copy, cwd, config.tests, config.timeoutMs ?? 60000, signal);
    if (expected !== await view(copy)) throw Error("Candidate files changed during testing");
    const current = await candidatePlan(writer, grant, plan.mode);
    if (plan.key !== current.key || original !== await view(root)) throw Error("Candidate expired during verification");
    return { key: plan.key, patch, original, expected, mode: plan.mode, ...tests, verifiedAt: new Date().toISOString() };
  } finally {
    try { await inputs?.cleanup(); }
    finally {
      const removed = await removeDetachedWorktree({ ...scratch, dataDir, force: true });
      if (!removed.removed) throw Error("Candidate cleanup failed. Inspect " + copy);
    }
  }
}

export async function assertCandidateCurrent(writer, grant, evidence, data) {
  const plan = await candidatePlan(writer, grant, evidence.mode);
  if (evidence.key !== plan.key || evidence.patch !== patchId(data) || evidence.original !== await view(writer.originRepoRoot))
    throw Error("Candidate target, inputs or patch changed before application. Verify again.");
}

export async function confirmTarget(writer, grant, evidence) {
  const root = writer.originRepoRoot;
  const config = grant.candidateVerification;
  if (evidence.expected !== await view(root)) return { ok: false, error: "Applied target differs from the candidate." };
  if (!config.smoke?.length) return { ok: false, pending: true, error: "Perform target acceptance before cleanup." };
  const tests = await runApprovedTests(root, writer.originCwd ?? root, config.smoke, config.timeoutMs ?? 60000);
  if (evidence.expected !== await view(root)) return { ok: false, error: "Target changed during confirmation." };
  return tests;
}
