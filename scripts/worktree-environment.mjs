import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runGitBuffer } from "./git-worktree.mjs";

const MAX_BYTES = 1024 ** 3;
const MAX_ENTRIES = 60_000;

function safePart(part) {
  return part && !/[\x00-\x1f<>:"\\|?*]|[. ]$/.test(part) &&
    !/^(?:\.git|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part);
}

export function validateInputs(inputs) {
  if (!Array.isArray(inputs) || inputs.length > 24 || inputs.some(name =>
    typeof name !== "string" || name.length > 240 || !name.split("/").every(safePart) || name.startsWith("-"))) {
    throw Error("Expected up to 24 literal worktree input paths relative to the project cwd");
  }
  const names = inputs.map(n => n.toLowerCase());
  if (names.some((n, i) => names.some((other, j) => i !== j && (n === other || n.startsWith(other + "/")))))
    throw Error("Duplicate or overlapping worktree inputs");
}

// Inspect each parent before descending, including on cleanup. Never traverse junctions.
function inspect(root, rel) {
  let current = root;
  let stat;
  for (const part of rel.split("/")) {
    current = path.join(current, part);
    stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile()))
      throw Error("Redirected or special worktree input refused: " + rel);
  }
  return stat;
}

async function ignored(root, entries) {
  const args = entries.map(({ name, dir }) => name + (dir ? "/" : ""));
  const [ignored, tracked] = await Promise.all([
    runGitBuffer(root, ["check-ignore", "-z", "--stdin"], { inputBuffer: Buffer.from(args.join("\0") + "\0") }),
    runGitBuffer(root, ["--literal-pathspecs", "ls-files", "-z", "--", ...args]),
  ]);
  if (!ignored.ok || !tracked.ok || tracked.stdout.length || !args.every(a => ignored.stdout.toString().split("\0").includes(a)))
    throw Error("Worktree inputs must be ignored, with no tracked files, in both checkouts");
}

const stamp = stat => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");

export async function inputFingerprint(root, names, signal) {
  const hash = createHash("sha256");
  let count = 0, size = 0;
  async function visit(rel) {
    signal?.throwIfAborted();
    if (++count > MAX_ENTRIES || rel.split("/").length > 64) throw Error("Worktree input tree is too large");
    const stat = inspect(root, rel);
    if (!stat) throw Error("Missing authorized project input: " + rel);
    hash.update(JSON.stringify([rel, stat.isDirectory() ? "directory" : stat.size]));
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(path.join(root, rel)).sort()) {
        if (!safePart(child)) throw Error("Unsupported worktree input entry under " + rel);
        await visit(rel + "/" + child);
      }
      return;
    }
    size += stat.size;
    if (size > MAX_BYTES) throw Error("Worktree inputs exceed 1 GiB");
    for await (const buf of fs.createReadStream(path.join(root, rel), { signal })) hash.update(buf);
  }
  validateInputs(names);
  for (const name of [...names].sort()) await visit(name);
  return hash.digest("hex");
}

export function selectedInputs(grant, required = []) {
  const allowed = grant?.worktreeInputs ?? [];
  if (grant?.worktreeInputMode !== "required") return allowed;
  const selected = new Set(required);
  for (const { when, include } of grant.worktreeInputSets ?? []) {
    if (required.includes(when)) for (const name of include) selected.add(name);
  }
  return [...selected].filter(name => allowed.some(base => name === base || name.startsWith(base + "/")));
}

// Copies exist only for one locked turn. No links into the original, no package manager
// or repository setup scripts, no overwrite and no recursive deletion of worker files.
export async function prepareInputs({ origin, target, inputs = [], required = [], mode = "all", sets = [], signal }) {
  const started = Date.now();
  validateInputs(inputs);
  validateInputs(required);
  const targetRoot = fs.realpathSync.native(target);
  const checkRoot = () => {
    if (fs.lstatSync(target).isSymbolicLink() || path.relative(targetRoot, fs.realpathSync.native(target)))
      throw Error("Redirected worktree input destination refused");
  };
  checkRoot();
  const files = [];
  const dirs = new Set();
  let count = 0, bytes = 0;
  const cleanup = async () => {
    checkRoot();
    let retained = 0;
    if (entries.length && files.length) {
      try { await ignored(target, entries); } catch { retained++; }
    }
    for (const [rel, initial] of files) {
      try {
        const stat = inspect(target, rel);
        if (!stat || stamp(stat) !== initial) { retained++; continue; }
        fs.unlinkSync(path.join(target, rel));
      } catch { retained++; }
      if (++count % 128 === 0) {
        await new Promise(resolve => setImmediate(resolve));
        checkRoot();
      }
    }
    for (const rel of [...dirs].reverse()) {
      try {
        if (inspect(target, rel)?.isDirectory()) fs.rmdirSync(path.join(target, rel));
      } catch {
        retained++;
      }
    }
    if (retained) throw Object.assign(Error("Worktree input changed or cleanup failed. Inspect retained files before retrying."),
      { code: "INPUT_INTEGRITY" });
  };

  function mkdir(rel) {
    if (!rel || dirs.has(rel)) return;
    const existing = inspect(target, rel);
    if (existing?.isDirectory()) return;
    if (existing) throw Error("Worktree input parent is not a directory: " + rel);
    mkdir(rel.split("/").slice(0, -1).join("/"));
    fs.mkdirSync(path.join(target, rel));
    dirs.add(rel);
  }

  async function copy(rel) {
    signal?.throwIfAborted();
    if (++count > MAX_ENTRIES || rel.split("/").length > 64) throw Error("Worktree input tree is too large");
    const src = path.join(origin, rel);
    const dest = path.join(target, rel);
    const stat = inspect(origin, rel);
    if (!stat || inspect(target, rel)) throw Error("Missing source or occupied worktree input: " + rel);
    if (stat.isDirectory()) {
      mkdir(rel);
      for (const child of fs.readdirSync(src)) {
        if (!safePart(child)) throw Error("Unsupported worktree input entry under " + rel);
        await copy(rel + "/" + child);
      }
    } else {
      bytes += stat.size;
      if (bytes > MAX_BYTES) throw Error("Worktree inputs exceed 1 GiB");
      mkdir(rel.split("/").slice(0, -1).join("/"));
      fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
      files.push([rel, stamp(fs.lstatSync(dest))]);
    }
    if (count % 128 === 0) {
      await new Promise(resolve => setImmediate(resolve));
      checkRoot();
    }
  }

  signal?.throwIfAborted();
  if (mode === "required") {
    const missing = required.filter(name => !inspect(target, name));
    inputs = selectedInputs({ worktreeInputs: inputs, worktreeInputMode: mode, worktreeInputSets: sets }, required)
      .filter(name => !inspect(target, name));
    validateInputs(inputs);
    const denied = missing.filter(name => !inputs.some(base => name === base || name.startsWith(base + "/")));
    if (denied.length) throw Error("Missing required worktree inputs (not authorized): " + denied.join(", "));
  }
  const entries = inputs.map(name => {
    const stat = inspect(origin, name);
    if (!stat) throw Error("Missing authorized project input: " + name);
    if (stat.isDirectory() && path.posix.basename(name) !== "node_modules")
      throw Error("Use exact files or a node_modules directory: " + name);
    return { name, dir: stat.isDirectory() };
  });
  if (entries.length) await Promise.all([ignored(origin, entries), ignored(target, entries)]);
  try {
    checkRoot();
    for (const { name } of entries) await copy(name);
    const missing = required.filter(name => !inspect(target, name));
    if (missing.length) throw Error("Missing required worktree inputs: " + missing.join(", "));
    const warnings = [];
    if (fs.existsSync(path.join(target, "package.json")) && !fs.existsSync(path.join(target, "node_modules")) &&
        fs.existsSync(path.join(origin, "node_modules"))) warnings.push("node_modules present only in original checkout");
    const fingerprint = await inputFingerprint(target, inputs, signal);
    return { cleanup, report: { mode, inputs, required, files: files.length, bytes, fingerprint,
      durationMs: Date.now() - started, warnings } };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
