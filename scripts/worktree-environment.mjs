import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runGitBuffer } from "./git-worktree.mjs";
import { classifyTestCommand } from "./workflow-guards.mjs";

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

const nodeTestTools = new Set(["node", "npm", "pnpm", "yarn", "bun", "npx", "pnpx", "bunx",
  "vitest", "jest", "mocha", "ava", "tap", "playwright", "cypress"]);

// Infer inputs at preparation time so a retained job keeps its original execution contract.
function verificationInputs(root, origin, required, { strictVerification, verificationCommands }) {
  validateInputs(required);
  if (!strictVerification || !Array.isArray(verificationCommands) ||
      required.some(name => name.startsWith("node_modules/"))) return required;
  const needsNode = verificationCommands.some(command => {
    if (typeof command !== "string") return false;
    const test = classifyTestCommand(command);
    return !test.ambiguousChained && !test.subCwd && nodeTestTools.has(test.bin);
  });
  if (!needsNode || !inspect(root, "package.json")?.isFile()) return required;
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8").replace(/^\uFEFF/, ""));
  const packages = { ...manifest.dependencies, ...manifest.devDependencies };
  for (const name of Object.keys(manifest.optionalDependencies ?? {})) delete packages[name];
  const names = Object.keys(packages);
  if (!names.length) return required;
  const missing = names.filter(name => {
    if (!/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) || !name.split("/").every(safePart))
      throw Error("Invalid dependency name in package.json");
    return !inspect(origin, "node_modules/" + name + "/package.json")?.isFile();
  });
  if (missing.length) throw Error("Restore dependencies in the original checkout's node_modules before retrying: " +
    missing.slice(0, 10).join(", "));
  return required.includes("node_modules") ? required : [...required, "node_modules"];
}

// Copies exist only for one locked turn. No links into the original, no package manager
// or repository setup scripts, no overwrite and no recursive deletion of worker files.
export async function prepareInputs({ origin, target, inputs = [], required = [], mode = "all", sets = [],
  syncTrackedInputs = false, verification = {}, signal }) {
  const started = Date.now();
  validateInputs(inputs);
  const targetRoot = fs.realpathSync.native(target);
  const checkRoot = () => {
    if (fs.lstatSync(target).isSymbolicLink() || path.relative(targetRoot, fs.realpathSync.native(target)))
      throw Error("Redirected worktree input destination refused");
  };
  checkRoot();
  const manifestRoot = syncTrackedInputs && required.includes("package.json") ? origin : target;
  required = verificationInputs(manifestRoot, origin, required, verification);
  validateInputs(required);
  if (required.includes("node_modules") && !inputs.includes("node_modules") && !inspect(target, "node_modules"))
    throw Error('Missing required worktree inputs: node_modules. Add "node_modules" to host worktreeInputs for ' +
      origin + ' and reload the Hub, then retry. For scoped dependencies declare exact authorized requiredInputs.');
  const { records, overlays } = await trackedPlan(origin, target, required, syncTrackedInputs, signal);
  const applied = [];
  const files = [];
  const dirs = new Set();
  let count = 0, bytes = 0;
  const cleanup = async () => {
    checkRoot();
    let retained = 0;
    for (const item of applied) {
      try {
        const index = await runGitBuffer(target, ["--literal-pathspecs","diff","--cached","--quiet","HEAD","--",item.name]);
        const head = await runGitBuffer(target, ["rev-parse","HEAD"]);
        checkRoot();
        const stat = inspect(target, item.name);
        if (!head.ok || !head.stdout.equals(item.head) || !index.ok || !stat?.isFile() || stat.nlink !== 1 ||
            stamp(stat) !== item.stamp || !fs.readFileSync(item.file).equals(item.desired)) {
          retained++;
          continue;
        }
        fs.writeFileSync(item.file, item.original);
      } catch { retained++; }
    }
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
    if (overlays.length) {
      const head = await runGitBuffer(target, ["rev-parse","HEAD"]);
      if (!head.ok) throw Error("Missing worktree base");
      checkRoot();
      for (const item of overlays) {
        const stat = inspect(target, item.name);
        if (!stat?.isFile() || stat.nlink !== 1 || stamp(stat) !== item.initial)
          throw Error("Input changed during preparation: " + item.name);
        fs.writeFileSync(item.file, item.desired);
        applied.push({ ...item, head: head.stdout, stamp: stamp(inspect(target, item.name)) });
      }
    }
    await assertTrackedInputs(target, records);
    await assertTrackedInputs(origin, records);
    const missing = required.filter(name => !inspect(target, name));
    if (missing.length) throw Error("Missing required worktree inputs: " + missing.join(", "));
    const warnings = [];
    if (fs.existsSync(path.join(target, "package.json")) && !fs.existsSync(path.join(target, "node_modules")) &&
        fs.existsSync(path.join(origin, "node_modules"))) warnings.push("node_modules present only in original checkout");
    const fingerprint = await inputFingerprint(target, inputs, signal);
    if (inputs.length && fingerprint !== await inputFingerprint(origin, inputs, signal))
      throw Error("Authorized dependencies changed during preparation. Retry with stable inputs.");
    return { cleanup, report: { mode, inputs, required, tracked: records, files: files.length, bytes, fingerprint,
      durationMs: Date.now() - started, warnings } };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

// A tracked input is a read-only overlay. It must never enter the worker patch.
const hashBytes = data => createHash("sha256").update(data).digest("hex");

async function trackedFiles(root, names) {
  if (!names.length) return new Set();
  const result = await runGitBuffer(root, ["--literal-pathspecs","ls-tree","-z","HEAD","--",...names]);
  if (!result.ok) throw Error("Cannot inspect tracked inputs at HEAD");
  return new Set(result.stdout.toString().split("\0").filter(line => /^100(644|755) blob /.test(line))
    .map(line => line.slice(line.indexOf("\t") + 1)));
}

async function trackedPlan(origin, target, required, sync, signal) {
  const records = [], stale = [], overlays = [];
  if (!required.length) return { records, overlays };
  const candidates = required.filter(name => inspect(target, name)?.isFile());
  const tracked = await trackedFiles(target, candidates);
  const requiredTracked = await trackedFiles(origin, required);
  for (const name of requiredTracked) {
    if (!tracked.has(name)) throw Error("Missing required tracked baseline: " + name);
  }
  const originTracked = requiredTracked;
  let total = 0;
  for (const name of candidates) {
    if (!tracked.has(name)) continue;
    signal?.throwIfAborted();
    const from = inspect(origin, name), to = inspect(target, name);
    if (!originTracked.has(name) || !from?.isFile()) throw Error("Missing tracked input in origin: " + name);
    total += from.size + to.size;
    if (total > 64 * 1024 * 1024) throw Error("Tracked input comparison exceeds 64 MiB");
    const file = path.join(target, name);
    const original = fs.readFileSync(file), desired = fs.readFileSync(path.join(origin, name));
    const digest = hashBytes(desired);
    const changed = !desired.equals(original);
    records.push({ name, digest, synced: changed });
    if (!changed) continue;
    if (!sync) { stale.push(name); continue; }
    const status = await runGitBuffer(target, ["--literal-pathspecs","status","--porcelain","-z","--",name]);
    if (!status.ok || status.stdout.length || to.nlink !== 1 || path.relative(origin,target) === "")
      throw Error("Refusing to overwrite existing worktree changes: " + name);
    overlays.push({ name, file, original, desired, initial: stamp(to) });
  }
  if (stale.length) throw Error("Stale tracked inputs: " + stale.join(", ") +
    ". Inspect local edits and set syncTrackedInputs:true for temporary read-only copies, or commit the baseline.");
  return { records, overlays };
}

export async function assertTrackedInputs(origin, records = []) {
  for (const { name, digest } of records) {
    validateInputs([name]);
    const stat = inspect(origin, name);
    if (!stat?.isFile() || stat.size > 64 * 1024 * 1024 ||
        hashBytes(fs.readFileSync(path.join(origin, name))) !== digest)
      throw Error("Tracked input changed since verification: " + name + ". Re-run with the current baseline.");
  }
}

export async function previewEnvironment(origin, grant, args) {
  let required = args.requiredInputs ?? [];
  const errors = [], warnings = [], stale = [], missing = [];
  try {
    required = verificationInputs(origin, origin, required, args);
    validateInputs(required);
  } catch (error) {
    return { missing, stale, errors: [error.message], warnings };
  }
  const inputs = selectedInputs(grant, required);
  const base = await runGitBuffer(origin, ["rev-parse","--verify","HEAD"]);
  if (!base.ok) errors.push("Detached writers require a Git repository with a HEAD commit.");
  const tracked = base.ok ? await trackedFiles(origin, required) : new Set();
  for (const name of new Set([...required, ...inputs])) {
    const stat = inspect(origin, name);
    if (!stat) { missing.push(name); continue; }
    if (tracked.has(name)) {
      const r = await runGitBuffer(origin, ["--literal-pathspecs","diff","--quiet","HEAD","--",name]);
      if (r.code === 1) stale.push(name);
      else if (!r.ok) errors.push("Cannot compare " + name + " with HEAD");
    } else if (!inputs.some(base => name === base || name.startsWith(base + "/"))) {
      missing.push(name);
    }
  }
  if (inputs.length && !missing.length) {
    try {
      const entries = inputs.map(name => ({ name, dir: inspect(origin, name).isDirectory() }));
      if (entries.some(e => e.dir && path.posix.basename(e.name) !== "node_modules"))
        throw Error("Use exact files or node_modules only");
      await ignored(origin, entries);
    } catch (error) { errors.push(error.message); }
  }
  if (missing.length) errors.push("Missing or unauthorized inputs: " + missing.join(", ") + ". Check host worktreeInputs.");
  if (stale.length && !args.syncTrackedInputs) errors.push("Stale tracked inputs: " + stale.join(", ") + ". Review and opt in to syncTrackedInputs or commit first.");
  if (fs.existsSync(path.join(origin,"node_modules")) && !inputs.includes("node_modules"))
    warnings.push("node_modules is not copied in full. Declare exact dependencies.");
  return { required, missing, stale, errors, warnings };
}
