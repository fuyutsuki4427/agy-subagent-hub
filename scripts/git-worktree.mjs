import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { assertUsableCwd, normalizeCwdKey } from "./local-path-guard.mjs";
import { isSafeArtifactId } from "./state-store.mjs";
import { isOutsideRelativePath } from "./workflow-guards.mjs";

const execFileAsync = promisify(execFile);
const MAX_DIFF_STAT_CHARS = 4_000;
const MAX_CHANGED_FILES = 80;
const MAX_HASH_BYTES = 2 * 1024 * 1024;
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const STRIPPED_GIT_ENV_KEYS = [
  "GIT_DIR",
  "GIT_COMMON_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
];

export function sanitizedGitEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of STRIPPED_GIT_ENV_KEYS) {
    delete env[key];
  }
  return { ...env, ...extra };
}

function runGitCapture(cwd, args, { timeoutMs = 5_000, optionalLocks = true, extraEnv = {} } = {}) {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "core.fsmonitor=false", "-c", "diff.external=", ...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        env: sanitizedGitEnv({ ...(optionalLocks ? { GIT_OPTIONAL_LOCKS: "0" } : {}), ...extraEnv }),
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          err,
          code: typeof err?.code === "number" ? err.code : err?.code ?? 0,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      }
    );
  });
}

export function runGitBuffer(cwd, args, { inputBuffer = null, timeoutMs = 30_000, extraEnv = {} } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      ["-c", "core.fsmonitor=false", "-c", "diff.external=", ...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        encoding: "buffer",
        windowsHide: true,
        env: sanitizedGitEnv(extraEnv),
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          err,
          code: typeof err?.code === "number" ? err.code : err?.code ?? 0,
          stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ""),
          stderr: Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr ?? ""),
        });
      }
    );
    if (inputBuffer && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(inputBuffer);
    } else if (child.stdin) {
      child.stdin.end();
    }
  });
}

async function runGitStrict(repoRoot, args, { timeoutMs = 60_000 } = {}) {
  const { stdout } = await execFileAsync(
    "git",
    ["-C", repoRoot, "-c", "core.fsmonitor=false", ...args],
    {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      env: sanitizedGitEnv(),
    }
  );
  return String(stdout ?? "");
}

function parsePorcelainZ(raw) {
  const files = [];
  if (!raw) return files;
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const rawCode = entry.slice(0, 2);
    const status = rawCode.trim() || "M";
    const relPath = entry.slice(3);
    let oldPath = null;
    if (rawCode.includes("R") || rawCode.includes("C")) {
      oldPath = tokens[i + 1] ?? null;
      i += 1;
    }
    files.push({ status, path: relPath, ...(oldPath ? { oldPath } : {}) });
  }
  return files;
}

function parseNameStatusZ(raw) {
  const files = [];
  if (!raw) return files;
  const tokens = raw.split("\0").filter((t) => t.length > 0);
  for (let i = 0; i < tokens.length; i += 1) {
    const code = tokens[i];
    if (/^[RC]\d*$/.test(code)) {
      const oldPath = tokens[i + 1] ?? null;
      const nextPath = tokens[i + 2] ?? tokens[i + 1];
      if (nextPath) {
        files.push({ status: code[0], path: nextPath, ...(oldPath && oldPath !== nextPath ? { oldPath } : {}) });
      }
      i += 2;
    } else {
      const filePath = tokens[i + 1];
      if (filePath) files.push({ status: code, path: filePath });
      i += 1;
    }
  }
  return files;
}

function parseRawDiffZ(raw) {
  const tokens = raw.split("\0");
  const files = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const meta = tokens[i];
    if (!meta.startsWith(":")) continue;
    const [oldMode, mode, , hash, status] = meta.slice(1).split(" ");
    if (!status) continue;
    const firstPath = tokens[++i];
    const renamedOrCopied = /^[RC]/.test(status);
    const filePath = renamedOrCopied ? tokens[++i] : firstPath;
    if (filePath) files.push({ path: filePath, oldPath: renamedOrCopied ? firstPath : null, status, oldMode, mode, hash });
  }
  return files;
}

/**
 * Parse `git diff --cached --raw -z` (or `git ls-files --stage -z` when unborn HEAD) into a map
 * of exact repo-relative path -> `{ mode, hash }` so index-only changes (`MM`) and submodule
 * gitlinks (`160000`) are accurately detected.
 */
async function captureStagedIndexMap(repoRoot, hasHead) {
  const map = new Map();
  if (hasHead) {
    const res = await runGitCapture(repoRoot, [
      "diff",
      "--cached",
      "--raw",
      "--no-ext-diff",
      "--no-textconv",
      "-z",
    ]);
    if (!res.ok) return null;
    for (const item of parseRawDiffZ(res.stdout)) {
      map.set(item.path, { mode: item.mode === "000000" ? item.oldMode : item.mode, hash: item.hash, oldPath: item.oldPath });
    }
    return map;
  }

  const res = await runGitCapture(repoRoot, ["ls-files", "--stage", "-z"]);
  if (!res.ok) return null;
  for (const entry of res.stdout.split("\0")) {
    if (!entry) continue;
    const tabIdx = entry.indexOf("\t");
    if (tabIdx <= 0) continue;
    const header = entry.slice(0, tabIdx).split(/\s+/);
    const filePath = entry.slice(tabIdx + 1);
    if (header.length >= 2 && filePath) {
      map.set(filePath, { mode: header[0], hash: header[1], oldPath: null });
    }
  }
  return map;
}

/**
 * Probe whether `cwd` is inside a Git repository, distinguishing confirmed non-repo
 * from actual Git execution failures (missing git binary, timeouts, permissions).
 */
async function probeGitRepo(cwd) {
  if (!cwd || !fs.existsSync(cwd)) {
    throw new Error(`codex-subagent: directory does not exist: ${cwd}`);
  }
  const res = await runGitCapture(cwd, ["rev-parse", "--show-toplevel"]);
  if (res.ok && res.stdout.trim()) {
    return { isRepo: true, repoRoot: assertUsableCwd(res.stdout.trim(), "git repo root") };
  }
  if (/not a git repository/i.test(res.stderr)) {
    return { isRepo: false, repoRoot: null };
  }
  const detail = res.stderr.trim() || res.err?.message || `git exited with ${String(res.code)}`;
  throw new Error(`codex-subagent: git repository probe failed (${detail})`);
}

async function probeHeadCommit(repoRoot) {
  const res = await runGitCapture(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  if (res.ok && res.stdout.trim()) {
    return { hasHead: true, commit: res.stdout.trim() };
  }
  if (/needed a single revision|not a valid object name|unknown revision/i.test(res.stderr)) {
    return { hasHead: false, commit: null };
  }
  const detail = res.stderr.trim() || res.err?.message || `git exited with ${String(res.code)}`;
  throw new Error(`codex-subagent: git HEAD probe failed (${detail})`);
}

/**
 * Resolve the Git repository top-level directory for `cwd`, or null if not inside a Git repo.
 */
export async function resolveGitRepoRoot(cwd) {
  try {
    const probed = await probeGitRepo(cwd);
    return probed.isRepo ? probed.repoRoot : null;
  } catch {
    return null;
  }
}

function computeFileFingerprint(absPath) {
  let st;
  try {
    st = fs.lstatSync(absPath, { bigint: true });
  } catch {
    return null;
  }
  if (st.isDirectory()) return null;
  let digest = null;
  if (st.isFile() && st.size <= BigInt(MAX_HASH_BYTES)) {
    try {
      const buf = fs.readFileSync(absPath);
      if (buf.length <= MAX_HASH_BYTES) {
        digest = createHash("sha1").update(buf).digest("hex");
      }
    } catch {
      digest = null;
    }
  }
  return `${st.mtimeNs}:${st.size}:${digest ?? "unhashed"}`;
}

function captureIgnoredEntries(repoRoot, relPath, snapshot) {
  const { entries, ignoredPaths, ignoredDirs } = snapshot;
  if (/(?:^|\/)(?:\.git|node_modules)(?:\/|$)/i.test(relPath)) {
    if (relPath.endsWith("/")) ignoredDirs.add(relPath);
    return;
  }
  if (!relPath.endsWith("/")) {
    ignoredPaths.add(relPath);
    entries.set(relPath, { status: "!!", rawCode: "!!", fingerprint: computeFileFingerprint(path.join(repoRoot, relPath)) });
    return;
  }
  const absPath = path.join(repoRoot, relPath);
  try {
    const st = fs.lstatSync(absPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return;
    for (const child of fs.readdirSync(absPath, { withFileTypes: true })) {
      captureIgnoredEntries(repoRoot, `${relPath}${child.name}${child.isDirectory() ? "/" : ""}`, snapshot);
    }
  } catch {
    // Preserve files in a directory that could not be enumerated at baseline.
    ignoredDirs.add(relPath);
  }
}

/**
 * Capture a pre-turn Git workspace snapshot (HEAD + per-path status & content fingerprint)
 * so non-worktree delta audits accurately isolate files touched during this turn even on a dirty workspace.
 */
export async function captureGitSnapshot(cwd) {
  const repoRoot = await resolveGitRepoRoot(cwd);
  if (!repoRoot) return null;

  let head = null;
  try {
    const probed = await probeHeadCommit(repoRoot);
    head = probed.hasHead ? probed.commit : null;
  } catch {
    return null;
  }

  const [statusRes, stagedMap] = await Promise.all([
    runGitCapture(repoRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"]),
    captureStagedIndexMap(repoRoot, Boolean(head)),
  ]);
  if (!statusRes.ok || stagedMap === null) return null;

  const entries = new Map();
  const ignoredPaths = new Set();
  const ignoredDirs = new Set();
  const snapshot = { repoRoot, head, entries, ignoredPaths, ignoredDirs };
  const tokens = statusRes.stdout.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const rawCode = entry.slice(0, 2);
    const relPath = entry.slice(3);
    if (rawCode === "!!") {
      captureIgnoredEntries(repoRoot, relPath, snapshot);
      continue;
    }
    const status = rawCode.trim() || rawCode;
    let oldPath = null;
    if (rawCode.includes("R") || rawCode.includes("C")) {
      oldPath = tokens[i + 1] ?? null;
      i += 1;
    }
    const staged = stagedMap.get(relPath) ?? null;
    const prev = entries.get(relPath);
    if (prev && prev.rawCode !== "??" && prev.rawCode !== "!!" && rawCode === "??") {
      entries.set(relPath, {
        ...prev,
        rawCode: `${prev.rawCode}+??`,
        fingerprint: computeFileFingerprint(path.join(repoRoot, relPath)),
        untrackedOverlay: true,
      });
      continue;
    }
    entries.set(relPath, {
      status,
      rawCode,
      ...(oldPath ? { oldPath } : {}),
      fingerprint: computeFileFingerprint(path.join(repoRoot, relPath)),
      stagedHash: staged?.hash ?? null,
      stagedMode: staged?.mode ?? null,
    });
  }

  return snapshot;
}

function diffSnapshots(beforeSnapshot, afterSnapshot) {
  const allChanged = [];
  const seen = new Set();
  const pushEntry = (item) => {
    const key = `${item.path}\0${item.oldPath ?? ""}\0${item.status}`;
    if (seen.has(key)) return;
    seen.add(key);
    allChanged.push(item);
  };

  const afterPaths = [...afterSnapshot.entries.keys()].sort();
  for (const relPath of afterPaths) {
    const afterEntry = afterSnapshot.entries.get(relPath);
    const beforeEntry = beforeSnapshot.entries.get(relPath);
    if (
      !beforeEntry ||
      beforeEntry.rawCode !== afterEntry.rawCode ||
      beforeEntry.fingerprint !== afterEntry.fingerprint ||
      beforeEntry.stagedHash !== afterEntry.stagedHash ||
      beforeEntry.stagedMode !== afterEntry.stagedMode ||
      (beforeEntry.oldPath ?? null) !== (afterEntry.oldPath ?? null)
    ) {
      pushEntry({
        status: afterEntry.status,
        path: relPath,
        ...(afterEntry.oldPath ? { oldPath: afterEntry.oldPath } : {}),
        ...(afterEntry.stagedMode ? { mode: afterEntry.stagedMode } : {}),
      });
    }
  }

  const beforePaths = [...beforeSnapshot.entries.keys()].sort();
  for (const relPath of beforePaths) {
    if (!afterSnapshot.entries.has(relPath)) {
      pushEntry({ status: "reverted_or_committed", path: relPath });
    }
  }

  return allChanged;
}

/**
 * Capture a unified frozen git diff --stat and changed-files snapshot for `cwd`.
 * - Whenever `beforeSnapshot` is provided (both direct writes AND detached worktrees), computes the exact
 *   turn-isolated `allTurnChangedFiles` (uncapped, including staged-index deltas and new commits) so
 *   scope enforcement & revert operate ONLY on this turn's edits (never clobbering Turn 1 in reused worktrees).
 * - Returns both `allChangedFiles` / `allTurnChangedFiles` (uncapped for enforcement) and `changedFiles`
 *   (capped at MAX_CHANGED_FILES for display/persistence).
 */
export async function collectFrozenGitDiff(cwd, base, { beforeSnapshot } = {}) {
  if (beforeSnapshot) {
    const afterSnapshot = await captureGitSnapshot(cwd);
    if (!afterSnapshot) return null;

    const allTurnChanged = diffSnapshots(beforeSnapshot, afterSnapshot);
    const seenPaths = new Map(allTurnChanged.map((item) => [item.path, item]));

    const headBefore = beforeSnapshot.head;
    const headAfter = afterSnapshot.head;
    if ((headBefore && !headAfter) || normalizeCwdKey(beforeSnapshot.repoRoot) !== normalizeCwdKey(afterSnapshot.repoRoot)) return null;
    if (headAfter && headBefore !== headAfter) {
      const diffFrom = headBefore || EMPTY_TREE_SHA;
      const committedRes = await runGitCapture(afterSnapshot.repoRoot, [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--raw",
        "-z",
        diffFrom,
        headAfter,
        "--",
      ]);
      if (!committedRes.ok) return null;
      for (const item of parseRawDiffZ(committedRes.stdout)) {
        const committed = {
          path: item.path,
          ...(item.oldPath ? { oldPath: item.oldPath } : {}),
          status: "committed",
          originalStatus: item.status,
          mode: item.mode === "000000" ? item.oldMode : item.mode,
          committedInTurn: true,
        };
        const existing = seenPaths.get(committed.path);
        if (!existing) {
          seenPaths.set(committed.path, committed);
          allTurnChanged.push(committed);
        } else {
          existing.committedInTurn = true;
          existing.originalStatus = committed.originalStatus;
          existing.mode ??= committed.mode;
          if (committed.oldPath && existing.oldPath !== committed.oldPath) {
            allTurnChanged.push(committed);
          }
        }
      }
    }

    // Exclude ignored outputs from the display quota only. Keep the full enforcement list.
    const visible = allTurnChanged.filter(f => f.status !== "!!");
    const ignoredCount = allTurnChanged.length - visible.length;
    const displayFiles = visible.slice(0, MAX_CHANGED_FILES);
    const isUntracked = (f) => f.status === "??" || f.status === "!!";
    const trackedPaths = displayFiles.filter((f) => !isUntracked(f)).map((f) => f.path);
    const untracked = visible.filter(isUntracked);

    let diffStat = "";
    const diffBaseRef = base || headBefore || "--cached";
    if (trackedPaths.length > 0) {
      const diffArgs = [
        "--literal-pathspecs",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--stat",
        diffBaseRef,
        "--",
        ...trackedPaths,
      ];
      const statRes = await runGitCapture(afterSnapshot.repoRoot, diffArgs);
      if (statRes.ok) {
        diffStat = statRes.stdout.trim();
      }
    }
    if (untracked.length > 0) {
      const untrackedLine = `Untracked files (${untracked.length}): ${untracked
        .slice(0, 15)
        .map((u) => u.path)
        .join(", ")}${untracked.length > 15 ? ", ..." : ""}`;
      diffStat = diffStat ? `${diffStat}\n${untrackedLine}` : untrackedLine;
    }
    if (ignoredCount) diffStat = ("Ignored files (audit only): " + ignoredCount + "\n" + diffStat).trim();
    if (diffStat.length > MAX_DIFF_STAT_CHARS) {
      diffStat = `${diffStat.slice(0, MAX_DIFF_STAT_CHARS)}\n... [truncated]`;
    }

    return {
      repoRoot: afterSnapshot.repoRoot,
      headBefore,
      headAfter,
      snapshotBased: true,
      diffStat,
      changedFiles: displayFiles,
      allChangedFiles: allTurnChanged,
    };
  }

  const repoRoot = await resolveGitRepoRoot(cwd);
  if (!repoRoot) return null;

  let hasHead = false;
  try {
    hasHead = (await probeHeadCommit(repoRoot)).hasHead;
  } catch {
    return null;
  }
  const diffRef = base || (hasHead ? "HEAD" : EMPTY_TREE_SHA);

  const [statusRes, statRes, nameStatusRes] = await Promise.all([
    runGitCapture(repoRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
    runGitCapture(repoRoot, ["diff", "--no-ext-diff", "--no-textconv", "--stat", diffRef]),
    runGitCapture(repoRoot, ["diff", "--no-ext-diff", "--no-textconv", "--name-status", "-z", diffRef]),
  ]);

  if (!statusRes.ok && !statRes.ok && !nameStatusRes.ok) return null;

  const tracked = nameStatusRes.ok ? parseNameStatusZ(nameStatusRes.stdout) : [];
  const untracked = statusRes.ok
    ? parsePorcelainZ(statusRes.stdout).filter((f) => f.status === "??")
    : [];

  const seen = new Set(tracked.map((f) => f.path));
  const allChanged = [...tracked];
  for (const uf of untracked) {
    if (!seen.has(uf.path)) {
      seen.add(uf.path);
      allChanged.push(uf);
    }
  }

  let diffStat = (statRes.ok ? statRes.stdout : "").trim();
  if (untracked.length > 0) {
    const untrackedLine = `Untracked files (${untracked.length}): ${untracked
      .slice(0, 15)
      .map((u) => u.path)
      .join(", ")}${untracked.length > 15 ? ", ..." : ""}`;
    diffStat = diffStat ? `${diffStat}\n${untrackedLine}` : untrackedLine;
  }
  if (diffStat.length > MAX_DIFF_STAT_CHARS) {
    diffStat = `${diffStat.slice(0, MAX_DIFF_STAT_CHARS)}\n... [truncated]`;
  }

  return {
    repoRoot,
    diffStat,
    changedFiles: allChanged.slice(0, MAX_CHANGED_FILES),
    allChangedFiles: allChanged,
  };
}

/**
 * Discover configured repository filter drivers (`filter.*.smudge|process|clean`) so checkout
 * never executes untrusted repository filter binaries outside the Codex sandbox.
 */
export async function collectFilterDisableFlags(repoRoot) {
  const res = await runGitCapture(repoRoot, [
    "config",
    "--name-only",
    "--get-regexp",
    "^filter\\..*\\.(smudge|process|clean)$",
  ]);
  const flags = [
    "-c",
    "filter.lfs.smudge=",
    "-c",
    "filter.lfs.process=",
    "-c",
    "filter.lfs.clean=",
  ];
  if (!res.ok || !res.stdout.trim()) return flags;
  const seen = new Set(["filter.lfs.smudge", "filter.lfs.process", "filter.lfs.clean"]);
  for (const line of res.stdout.split(/\r?\n/)) {
    const key = line.trim();
    if (!key || seen.has(key) || !/^[A-Za-z0-9._-]+$/.test(key)) continue;
    seen.add(key);
    flags.push("-c", `${key}=`);
  }
  return flags;
}

export function resolveWorktreesRoot(dataDir, env = process.env) {
  const configured = typeof env?.SUBAGENT_WORKTREE_DIR === "string" ? env.SUBAGENT_WORKTREE_DIR.trim() : "";
  if (!configured) return path.resolve(dataDir, "worktrees");

  const customRoot = path.resolve(configured);
  const isUnsafeRoot = (value) => {
    const win = path.win32.normalize(value);
    const posix = path.posix.normalize(value);
    if ((path.win32.isAbsolute(win) && win === path.win32.parse(win).root) || posix === "/") return true;
    if (/^[a-z]:$/i.test(win) || /^(?:\\\\|\/\/)/.test(value)) return true;
    if (/^[a-z]:\\(?:windows|program files(?: \(x86\))?|programdata)(?:\\|$)/i.test(win)) return true;
    if (/^\/(?:etc|usr|system|bin|sbin|boot|dev|proc|sys|lib(?:64)?)(?:\/|$)/i.test(posix)) return true;
    return [env.SystemRoot, env.windir, env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramW6432]
      .filter(Boolean)
      .some((dir) => path.win32.isAbsolute(dir) && !isOutsideRelativePath(path.win32.relative(dir, win)));
  };
  const rejectUnsafe = (value) => {
    if (isUnsafeRoot(value)) throw new Error(`codex-subagent: unsafe SUBAGENT_WORKTREE_DIR: ${configured}`);
  };
  rejectUnsafe(configured);
  rejectUnsafe(customRoot);
  let ancestor = customRoot;
  for (;;) {
    try {
      fs.lstatSync(ancestor);
      break;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        return path.resolve(dataDir, "worktrees");
      }
      ancestor = parent;
    }
  }
  const canonicalParent = assertUsableCwd(ancestor, "SUBAGENT_WORKTREE_DIR");
  rejectUnsafe(path.resolve(canonicalParent, path.relative(ancestor, customRoot)));
  return customRoot;
}

export function isDirectChildOfWorktreesDir(worktreePath, dataDir, env = process.env) {
  const candidate = path.resolve(worktreePath);
  const parentKey = normalizeCwdKey(path.dirname(candidate));
  if (!isSafeArtifactId(path.basename(candidate))) return false;
  const primaryParentKey = normalizeCwdKey(resolveWorktreesRoot(dataDir, env));
  if (parentKey === primaryParentKey) return true;
  // Also allow legacy `<dataDir>/worktrees` for cleanup of pre-existing worktrees
  const legacyParentKey = normalizeCwdKey(path.resolve(dataDir, "worktrees"));
  return parentKey === legacyParentKey;
}

/**
 * Verify a saved worktree path still resolves canonically inside `<dataDir>/worktrees`
 * (rejecting junctions/symlinks redirected elsewhere) and is registered with Git.
 */
export async function assertManagedWorktreeValid({ worktreePath, originRepoRoot, dataDir }) {
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    throw new Error(`codex-subagent: detached worktree no longer exists: ${String(worktreePath)}`);
  }
  const canonical = assertUsableCwd(worktreePath, "worktree");
  if (!isDirectChildOfWorktreesDir(canonical, dataDir)) {
    throw new Error(`codex-subagent: worktree resolved outside managed directory: ${canonical}`);
  }
  if (originRepoRoot) {
    const listed = await runGitCapture(originRepoRoot, ["worktree", "list", "--porcelain", "-z"]);
    if (!listed.ok) {
      throw new Error(`codex-subagent: could not verify worktree registration for ${canonical}`);
    }
    const targetKey = normalizeCwdKey(canonical);
    const registered = listed.stdout
      .split("\0")
      .some((line) => line.startsWith("worktree ") && normalizeCwdKey(line.slice("worktree ".length)) === targetKey);
    if (!registered) {
      throw new Error(`codex-subagent: directory is not a registered Git worktree: ${canonical}`);
    }
  }
  return canonical;
}

/**
 * Map a requested subdirectory under `originRepoRoot` into the corresponding directory
 * inside `worktreePath`, ensuring it stays strictly within `worktreePath`.
 */
export function resolveSubdirInWorktree(requestedCwd, originRepoRoot, worktreePath) {
  if (!requestedCwd || !originRepoRoot || !worktreePath) return worktreePath;
  const rel = path.relative(originRepoRoot, requestedCwd);
  if (!rel || rel === "." || isOutsideRelativePath(rel)) {
    return worktreePath;
  }
  const candidate = path.resolve(worktreePath, rel);
  const wtKey = normalizeCwdKey(worktreePath);
  const candKey = normalizeCwdKey(candidate);
  const sep = process.platform === "win32" ? "\\" : "/";
  if (candKey !== wtKey && !candKey.startsWith(wtKey + sep)) {
    return worktreePath;
  }
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) {
    return worktreePath;
  }
  return assertUsableCwd(candidate, "worktree subdir");
}

/**
 * Create a detached Git worktree pinned to the exact recorded HEAD commit inside
 * `<dataDir>/worktrees/<worktreeId>`, with repository hooks and smudge/process filters disabled.
 */
export async function createDetachedWorktree({ cwd, dataDir, worktreeId, empty = false }) {
  if (!isSafeArtifactId(worktreeId)) {
    throw new Error(`codex-subagent: invalid worktreeId "${String(worktreeId)}"`);
  }
  const probed = await probeGitRepo(cwd);
  if (!probed.isRepo) {
    return { created: false, reason: "Skipped detached worktree (cwd is not a Git repository)." };
  }
  const head = await probeHeadCommit(probed.repoRoot);
  if (!head.hasHead) {
    return { created: false, reason: "Skipped detached worktree (repository has no HEAD commit yet)." };
  }

  const worktreesDir = resolveWorktreesRoot(dataDir);
  const disabledHooksDir = path.resolve(dataDir, ".disabled-hooks");
  fs.mkdirSync(worktreesDir, { recursive: true });
  fs.mkdirSync(disabledHooksDir, { recursive: true });

  const targetPath = path.join(worktreesDir, worktreeId);
  if (fs.existsSync(targetPath)) {
    throw new Error(`codex-subagent: worktree path already exists: ${targetPath}`);
  }

  const filterFlags = await collectFilterDisableFlags(probed.repoRoot);
  await runGitStrict(probed.repoRoot, [
    "-c",
    `core.hooksPath=${disabledHooksDir}`,
    ...filterFlags,
    "worktree",
    "add",
    "--detach",
    ...(empty ? ["--no-checkout"] : []),
    targetPath,
    head.commit,
  ]);
  const canonicalWorktree = assertUsableCwd(targetPath, "worktree");
  const effectiveCwd = resolveSubdirInWorktree(cwd, probed.repoRoot, canonicalWorktree);
  return {
    created: true,
    worktreePath: canonicalWorktree,
    effectiveCwd,
    originRepoRoot: probed.repoRoot,
    worktreeBase: head.commit,
  };
}

/**
 * Safely remove a managed detached Git worktree (hooks disabled).
 */
export async function removeDetachedWorktree({ originRepoRoot, worktreePath, dataDir, force = false }) {
  if (!originRepoRoot || !worktreePath) {
    throw new Error("codex-subagent: originRepoRoot and worktreePath are required for worktree cleanup");
  }
  if (!isDirectChildOfWorktreesDir(worktreePath, dataDir)) {
    throw new Error(`codex-subagent: refusing to remove worktree outside managed directory: ${worktreePath}`);
  }
  if (!force && fs.existsSync(worktreePath) && (await worktreeCheckpoint(worktreePath)).hasIgnored) {
    throw new Error("Worktree contains ignored files not covered by Git integration. Inspect them before using force.");
  }
  const disabledHooksDir = path.resolve(dataDir, ".disabled-hooks");
  fs.mkdirSync(disabledHooksDir, { recursive: true });

  try {
    await runGitStrict(originRepoRoot, [
      "-c",
      `core.hooksPath=${disabledHooksDir}`,
      "worktree",
      "remove",
      ...(force ? ["--force"] : []),
      worktreePath,
    ]);
    return { removed: true, worktreePath };
  } catch (err) {
    if (!fs.existsSync(worktreePath)) {
      const listed = await runGitCapture(originRepoRoot, ["worktree", "list", "--porcelain", "-z"]);
      if (listed.ok) {
        const targetKey = normalizeCwdKey(worktreePath);
        const stillRegistered = listed.stdout
          .split("\0")
          .some((line) => line.startsWith("worktree ") && normalizeCwdKey(line.slice("worktree ".length)) === targetKey);
        if (!stillRegistered) {
          return { removed: true, worktreePath, alreadyRemoved: true };
        }
      }
    }
    const detail = err?.stderr?.trim() || err?.message || String(err);
    throw new Error(`codex-subagent: failed to remove worktree (${detail})`);
  }
}

/**
 * Inspect uncommitted files AND committed revisions (`worktreeBase..HEAD`) inside a detached worktree
 * so callers and `subagent_worktree_cleanup` never lose committed worktree work silently.
 */
export async function inspectWorktreeChanges({ worktreePath, worktreeBase = null }) {
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    return {
      exists: false,
      worktreePath: worktreePath || null,
      headCommit: null,
      baseCommit: worktreeBase || null,
      dirtyFiles: [],
      unmergedCommits: [],
      unmergedCommitCount: 0,
      hasDirtyFiles: false,
      hasUnmergedCommits: false,
      hasChanges: false,
      diffStat: "",
      changedFiles: [],
    };
  }
  const wtRoot = assertUsableCwd(worktreePath, "worktree");
  let head = { hasHead: false, commit: null };
  let inspectionFailed = false;
  let inspectionError = null;
  try {
    head = await probeHeadCommit(wtRoot);
  } catch (err) {
    inspectionFailed = true;
    inspectionError = err?.message || String(err);
  }
  if (worktreeBase && !head.hasHead) {
    inspectionFailed = true;
    inspectionError = inspectionError || "Unable to resolve detached worktree HEAD commit";
  }
  const statusRes = await runGitCapture(wtRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (!statusRes.ok) {
    inspectionFailed = true;
    inspectionError = inspectionError || (statusRes.stderr || "git status failed in worktree").trim();
  }
  const dirtyFiles = statusRes.ok ? parsePorcelainZ(statusRes.stdout) : [];
  const unmergedCommits = [];
  let unmergedCommitCount = 0;
  if (worktreeBase && head.hasHead && head.commit && head.commit !== worktreeBase) {
    const countRes = await runGitCapture(wtRoot, ["rev-list", "--count", `${worktreeBase}..${head.commit}`, "--"]);
    if (!countRes.ok) {
      inspectionFailed = true;
      inspectionError = inspectionError || (countRes.stderr || "git rev-list --count failed").trim();
    } else {
      unmergedCommitCount = Math.max(0, Number.parseInt(countRes.stdout.trim(), 10) || 0);
    }
    if (unmergedCommitCount > 0) {
      const logRes = await runGitCapture(wtRoot, [
        "log",
        "-n",
        "25",
        "--reverse",
        "--format=%H%x1f%s",
        `${worktreeBase}..${head.commit}`,
        "--",
      ]);
      if (logRes.ok && logRes.stdout.trim()) {
        for (const line of logRes.stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const sepIdx = trimmed.indexOf("\x1f");
          if (sepIdx > 0) {
            unmergedCommits.push({
              sha: trimmed.slice(0, sepIdx),
              subject: trimmed.slice(sepIdx + 1, sepIdx + 121),
            });
          } else {
            unmergedCommits.push({ sha: trimmed, subject: "" });
          }
        }
      }
    }
  }
  const frozen = await collectFrozenGitDiff(wtRoot, worktreeBase || (head.hasHead ? head.commit : null));
  const changedFiles = frozen?.changedFiles ?? [];
  const allChangedCount = frozen?.allChangedFiles?.length ?? changedFiles.length;
  const hasChanges = dirtyFiles.length > 0 || unmergedCommitCount > 0 || allChangedCount > 0;
  return {
    exists: true,
    worktreePath: wtRoot,
    headCommit: head.hasHead ? head.commit : null,
    baseCommit: worktreeBase || null,
    inspectionFailed,
    ...(inspectionError ? { inspectionError } : {}),
    dirtyFiles,
    unmergedCommits,
    unmergedCommitCount,
    hasDirtyFiles: dirtyFiles.length > 0,
    hasUnmergedCommits: unmergedCommitCount > 0,
    hasChanges,
    diffStat: frozen?.diffStat ?? "",
    changedFiles,
  };
}

// Only inspect actual Git changes. A pre-existing dirty file is not a reliable
// baseline for added lines. Continuations instead use their original clean base.
export async function missingDeliverables(items, before, changes, continuationBase) {
  const missing = [];
  const seen = new Map();
  const paths = new Map(changes?.filter(f => f.status !== "!!").map(f => [f.path, f.status]));
  async function addedLines(file) {
    const root = before.repoRoot;
    const absolute = path.join(root, file);
    try {
      const stat = fs.lstatSync(absolute);
      if (!stat.isFile() || fs.realpathSync(absolute) !== path.join(fs.realpathSync(root), file)) return null;
      if (paths.get(file) === "??") {
        if (stat.size > 2 * 1024 * 1024) return null;
        const text = fs.readFileSync(absolute, "utf8");
        return text.includes("\0") ? null : text;
      }
      const diff = await runGitCapture(root, ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv",
        "--no-renames", "-U0", continuationBase || before.head, "--", file]);
      if (!diff.ok) return null;
      const lines = diff.stdout.split("\n");
      const hunk = lines.findIndex(line => line.startsWith("@@ "));
      return hunk === -1 ? null : lines.slice(hunk).filter(line => line.startsWith("+")).map(line => line.slice(1)).join("\n");
    } catch { return null; }
  }
  for (const item of items) {
    const file = item.path;
    if (!seen.has(file)) {
      const eligible = before?.head && paths.has(file) && (continuationBase || !before.entries.has(file));
      seen.set(file, eligible ? await addedLines(file) : null);
    }
    const added = seen.get(file);
    if (!added?.trim() || (item.added && !added.includes(item.added))) missing.push(item);
  }
  return missing;
}

export async function worktreeCheckpoint(worktreePath, { includeIgnored = false } = {}) {
  const [head, status, index] = await Promise.all([
    probeHeadCommit(worktreePath),
    runGitCapture(worktreePath, ["status", "--porcelain=v1", "--no-renames", "-z", "--untracked-files=all", includeIgnored ? "--ignored=traditional" : "--ignored=matching"]),
    runGitBuffer(worktreePath, ["ls-files", "--stage", "-z"]),
  ]);
  if (!head.commit || !status.ok || !index.ok) throw new Error("Could not verify worktree HEAD, index and file state");
  const digest = createHash("sha256").update(head.commit).update(index.stdout).update(status.stdout);
  const staged = new Set();
  const unstaged = new Set();
  let hasIgnored = false;
  for (const entry of status.stdout.split("\0").filter(Boolean)) {
    const name = entry.slice(3);
    const flags = entry.slice(0, 2);
    if (flags === "!!") {
      hasIgnored = true;
      if (includeIgnored) {
        const file = path.join(worktreePath,name);
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || path.relative(worktreePath, fs.realpathSync.native(file)) !== path.normalize(name))
          throw Error("Inspect non-regular ignored entries manually before discard");
        digest.update(JSON.stringify([name,stat.size,stat.mode]));
        for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
      }
      continue;
    }
    if (flags.includes("U") || flags === "AA" || flags === "DD") throw new Error("Resolve unmerged index entries first");
    if (flags[0] !== " " && flags[0] !== "?") staged.add(name);
    if (flags[1] !== " ") unstaged.add(name);
    if (flags.includes("D")) continue;
    const fullPath = path.join(worktreePath, name);
    const stat = fs.lstatSync(fullPath);
    if (!stat.isFile()) throw new Error(`Cannot snapshot non-regular worktree entry: ${name}`);
    digest.update(JSON.stringify([name, stat.size, stat.mode]));
    for await (const chunk of fs.createReadStream(fullPath)) digest.update(chunk);
  }
  const overlap = [...staged].filter((name) => unstaged.has(name));
  return { fingerprint: digest.digest("hex"), headCommit: head.commit, overlap, hasIgnored, dirty: staged.size + unstaged.size > 0 };
}

export async function integrateDetachedWorktree(options) {
  const canonical = await assertManagedWorktreeValid(options);
  const checkpoint = await worktreeCheckpoint(canonical);
  const mode = options.mode ?? "check";
  if (checkpoint.overlap.length) {
    return { ok: false, clean: false, mode, error: `Staged and unstaged versions overlap; preserve and reconcile them first: ${checkpoint.overlap.slice(0, 10).join(", ")}` };
  }
  if (options.expectedSnapshot && checkpoint.fingerprint !== options.expectedSnapshot) {
    return { ok: false, clean: false, mode, error: "Worktree changed since verification; re-run verification before integration." };
  }
  const result = await runIntegration({ ...options, worktreePath: canonical, checkpoint });
  if (!result.ok) return result;
  const after = await worktreeCheckpoint(canonical).catch(() => null);
  const sourceStable = after?.fingerprint === checkpoint.fingerprint;
  return {
    ...result,
    snapshot: checkpoint.fingerprint,
    sourceStable,
    applied: mode !== "check" && !result.noop,
    cleanupEligible: mode !== "check" && sourceStable && !result.noop && !checkpoint.hasIgnored &&
      !(checkpoint.dirty && result.unmergedCommits?.length),
    ...(!sourceStable ? { warning: "Source changed during integration; retained worktree for inspection." } : {}),
  };
}

async function captureWorktreeTree(worktreePath, dataDir, files = null) {
  const canonicalWorktree = path.resolve(worktreePath);
  const gitIndexProbe = await runGitCapture(canonicalWorktree, ["rev-parse", "--git-path", "index"]);
  const rawIndexPath = gitIndexProbe.ok ? gitIndexProbe.stdout.trim() : "";
  const resolvedIndexPath = rawIndexPath ? path.resolve(canonicalWorktree, rawIndexPath) : "";
  if (!resolvedIndexPath) throw new Error("Cannot locate the worktree index while capturing seed tree");
  const tempIndexPath = path.join(path.resolve(dataDir), `.tmp-seed-idx-${process.pid}-${randomUUID().slice(0, 8)}`);
  try {
    const extraEnv = { GIT_INDEX_FILE: tempIndexPath };
    if (files) {
      const base = await runGitBuffer(canonicalWorktree, ["read-tree", "HEAD"], { extraEnv });
      if (!base.ok) throw Error("Cannot initialize recovery index");
    } else {
      fs.copyFileSync(resolvedIndexPath, tempIndexPath);
    }
    const disabledHooksDir = path.resolve(dataDir, ".disabled-hooks");
    fs.mkdirSync(disabledHooksDir, { recursive: true });
    const wtFilterFlags = await collectFilterDisableFlags(canonicalWorktree);
    const wtSafetyFlags = ["-c", `core.hooksPath=${disabledHooksDir}`, ...wtFilterFlags];
    const addRes = await runGitBuffer(canonicalWorktree,
      [...wtSafetyFlags, "--literal-pathspecs", "add", "-A", "--", ...(files ?? [])], { extraEnv });
    if (!addRes.ok) {
      throw new Error(`Failed to stage seeded worktree tree: ${addRes.stderr.trim().slice(0, 500)}`);
    }
    const treeRes = await runGitCapture(canonicalWorktree, ["write-tree"], {
      extraEnv: { GIT_INDEX_FILE: tempIndexPath },
    });
    if (!treeRes.ok || !treeRes.stdout.trim()) {
      throw new Error(`Failed to capture seeded worktree tree: ${(treeRes.stderr || "").trim().slice(0, 500)}`);
    }
    return treeRes.stdout.trim();
  } finally {
    try {
      fs.rmSync(tempIndexPath, { force: true });
    } catch {}
  }
}

// Keep the rejected bytes out of the live diff. A private ref lives only as long
// as this linked worktree, including across process restarts and Git GC.
export async function saveScopeRecovery(root, dataDir, jobId, files) {
  const key = normalizeCwdKey(root);
  let bytes = 0;
  for (const file of files) {
    const check = verifyParentAncestorsInsideRepo(root, key, file);
    if (!check.ok) throw Error(check.reason);
    const stat = fs.lstatSync(check.targetAbs);
    if (!stat.isFile() || (bytes += stat.size) > 8 * 1024 * 1024) throw Error("Expected regular files up to 8 MiB total");
  }
  const checkpoint = await worktreeCheckpoint(root);
  if (checkpoint.overlap.length || checkpoint.hasIgnored) throw Error("Ignored or overlapping edits");
  const tree = await captureWorktreeTree(root, dataDir, files);
  if ((await worktreeCheckpoint(root)).fingerprint !== checkpoint.fingerprint) throw Error("Unstable recovery snapshot");
  const pin = await runGitBuffer(root, ["update-ref", "refs/worktree/hub-recovery/" + jobId, tree]);
  if (!pin.ok) throw Error("Could not retain recovery tree");
  return { tree, files };
}

export async function restoreScopeRecovery(root, { tree, files }, fingerprint) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree)) throw Error("Invalid recovery tree");
  const diff = ["--literal-pathspecs", "diff", "--no-renames", "--no-ext-diff", "--no-textconv"];
  const refs = ["HEAD", tree, "--", ...files];
  const names = await runGitBuffer(root, [...diff, "--name-only", "-z", ...refs]);
  const changed = names.stdout.toString().split("\0").filter(Boolean);
  if (!names.ok || changed.length !== files.length || changed.some(file => !files.includes(file)))
    throw Error("Recovery file list mismatch");
  const patch = await runGitBuffer(root, [...diff, "--src-prefix=a/", "--dst-prefix=b/", "--binary", "--full-index", ...refs]);
  if (!patch.ok || !patch.stdout.length || (await worktreeCheckpoint(root)).fingerprint !== fingerprint)
    throw Error("Recovery snapshot unavailable or worktree changed");
  const result = await runGitBuffer(root, ["apply", "--binary", "--whitespace=nowarn", "-"], { inputBuffer: patch.stdout });
  if (!result.ok) throw Error("Recovery patch did not apply cleanly");
}

export async function seedWorktree({ target, sources, steps = null, dataDir }) {
  const planSteps = Array.isArray(steps)
    ? steps
    : (Array.isArray(sources) ? sources : []).map((source) => ({ source, incremental: false }));
  const seen = new Set();
  for (const step of planSteps) {
    const source = step.source;
    const key = normalizeCwdKey(source.worktreePath);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!source.originRepoRoot || normalizeCwdKey(source.originRepoRoot) !== normalizeCwdKey(target.originRepoRoot) ||
        !source.worktreeBase || source.worktreeBase !== target.worktreeBase) {
      throw new Error("Snapshot dependencies require the same repository and base commit");
    }
    await assertManagedWorktreeValid({ ...source, dataDir });
    const before = await worktreeCheckpoint(source.worktreePath);
    if (!source.outputSnapshot || before.fingerprint !== source.outputSnapshot || before.overlap.length) {
      throw new Error(`Upstream snapshot ${source.jobId} changed, is ambiguous, or has no recorded fingerprint`);
    }
    const diffBase = step.incremental && source.seedTree ? source.seedTree : null;
    const snapshot = await runIntegration({ ...source, mode: "snapshot", dataDir, checkpoint: before, diffBase });
    const after = await worktreeCheckpoint(source.worktreePath);
    if (!snapshot.ok || after.fingerprint !== before.fingerprint) throw new Error(snapshot.error || "Upstream changed during snapshot");
    if (snapshot.noop) continue;
    const applied = await runGitBuffer(target.worktreePath, ["apply", "--binary", "-"], { inputBuffer: snapshot.patchBuffer });
    if (!applied.ok) throw new Error(`Conflicting upstream snapshot ${source.jobId}: ${applied.stderr.slice(0, 500)}`);
  }
  const seedTree = await captureWorktreeTree(target.worktreePath, dataDir);
  return { seedTree };
}

async function runIntegration({
  worktreePath,
  originRepoRoot,
  worktreeBase = null,
  dataDir,
  mode = "check",
  checkpoint,
  diffBase = null,
  rehearsal = null,
  beforeWrite,
}) {
  if (!["check", "apply", "cherry-pick", "snapshot"].includes(mode)) {
    throw new Error(`subagent-hub: unsupported worktree integration mode "${String(mode)}" (expected check, apply, or cherry-pick)`);
  }
  if (!dataDir) {
    throw new Error("subagent-hub: dataDir is required for integrateDetachedWorktree");
  }
  const canonicalWorktree = await assertManagedWorktreeValid({ worktreePath, originRepoRoot, dataDir });
  const canonicalOrigin = rehearsal
    ? await assertManagedWorktreeValid({ worktreePath: rehearsal, originRepoRoot, dataDir })
    : assertUsableCwd(originRepoRoot, "originRepoRoot");
  const inspection = await inspectWorktreeChanges({ worktreePath: canonicalWorktree, worktreeBase });
  if (inspection.inspectionFailed) {
    return {
      ok: false,
      mode,
      noop: false,
      clean: false,
      error: `Worktree state inspection failed: ${inspection.inspectionError || "unknown git error"}`,
    };
  }
  if (!diffBase && !inspection.hasChanges) {
    return {
      ok: true,
      mode,
      noop: true,
      clean: true,
      headCommit: inspection.headCommit,
      baseCommit: worktreeBase || null,
      changedFiles: [],
      unmergedCommits: [],
      diffStat: "",
      message: "Detached worktree has no changes relative to its base commit.",
    };
  }

  const disabledHooksDir = path.resolve(dataDir, ".disabled-hooks");
  fs.mkdirSync(disabledHooksDir, { recursive: true });
  const originFilterFlags = await collectFilterDisableFlags(canonicalOrigin);
  const originSafetyFlags = ["-c", `core.hooksPath=${disabledHooksDir}`, ...originFilterFlags];

  if (mode === "cherry-pick") {
    if (!worktreeBase || inspection.unmergedCommits.length === 0) {
      return {
        ok: false,
        mode,
        noop: false,
        clean: false,
        headCommit: inspection.headCommit,
        baseCommit: worktreeBase || null,
        changedFiles: inspection.changedFiles,
        unmergedCommits: [],
        diffStat: inspection.diffStat,
        error: "Worktree has no committed revisions beyond worktreeBase to cherry-pick. Use mode='apply' to integrate uncommitted edits.",
      };
    }
    if (inspection.hasDirtyFiles) {
      return {
        ok: false,
        mode,
        noop: false,
        clean: false,
        headCommit: inspection.headCommit,
        baseCommit: worktreeBase,
        changedFiles: inspection.changedFiles,
        unmergedCommits: inspection.unmergedCommits,
        diffStat: inspection.diffStat,
        error: `Worktree has ${inspection.dirtyFiles.length} uncommitted file(s); use mode='apply' or commit dirty files first so they are not omitted.`,
      };
    }
    // Refuse to run cherry-pick if target repo already has an active sequencer/merge/rebase state,
    // so failure handling never aborts a pre-existing user operation.
    const [cpHead, mergeHead, revertHead, rebaseMergePath, rebaseApplyPath, sequencer] = await Promise.all([
      runGitCapture(canonicalOrigin, ["rev-parse", "--verify", "-q", "CHERRY_PICK_HEAD"]),
      runGitCapture(canonicalOrigin, ["rev-parse", "--verify", "-q", "MERGE_HEAD"]),
      runGitCapture(canonicalOrigin, ["rev-parse", "--verify", "-q", "REVERT_HEAD"]),
      runGitCapture(canonicalOrigin, ["rev-parse", "--git-path", "rebase-merge"]),
      runGitCapture(canonicalOrigin, ["rev-parse", "--git-path", "rebase-apply"]),
      runGitCapture(canonicalOrigin, ["rev-parse", "--git-path", "sequencer"]),
    ]);
    const hasActiveRebase =
      (rebaseMergePath.ok && rebaseMergePath.stdout.trim() && fs.existsSync(path.resolve(canonicalOrigin, rebaseMergePath.stdout.trim()))) ||
      (rebaseApplyPath.ok && rebaseApplyPath.stdout.trim() && fs.existsSync(path.resolve(canonicalOrigin, rebaseApplyPath.stdout.trim())));
    if (cpHead.ok || mergeHead.ok || revertHead.ok || hasActiveRebase || !sequencer.ok ||
        fs.existsSync(path.resolve(canonicalOrigin, sequencer.stdout.trim()))) {
      return {
        ok: false,
        mode,
        noop: false,
        clean: false,
        headCommit: inspection.headCommit,
        baseCommit: worktreeBase,
        changedFiles: inspection.changedFiles,
        unmergedCommits: inspection.unmergedCommits,
        diffStat: inspection.diffStat,
        error: "Target repository already has an in-progress cherry-pick, merge, revert, or rebase; resolve or abort it first.",
      };
    }
    const originStatus = await runGitCapture(canonicalOrigin, ["status", "--porcelain", "-z"]);
    if (!originStatus.ok || originStatus.stdout) {
      return { ok: false, mode, clean: false, error: "Cherry-pick requires a clean target worktree and index." };
    }
    if ((await worktreeCheckpoint(canonicalWorktree)).fingerprint !== checkpoint.fingerprint) {
      throw new Error("Worktree changed during cherry-pick preparation");
    }
    await beforeWrite?.({ head: inspection.headCommit, base: worktreeBase });
    const cpRes = await runGitCapture(
      canonicalOrigin,
      [...originSafetyFlags, ...(rehearsal ? ["-c", "commit.gpgSign=false"] : []), "cherry-pick", `${worktreeBase}..${inspection.headCommit}`, "--"],
      { timeoutMs: 30_000, optionalLocks: false }
    );
    if (!cpRes.ok) {
      const rollback = await runGitCapture(canonicalOrigin, [...originSafetyFlags, "cherry-pick", "--abort"], { optionalLocks: false });
      return {
        ok: false,
        mode,
        noop: false,
        clean: false,
        rollbackConfirmed: rollback.ok,
        headCommit: inspection.headCommit,
        baseCommit: worktreeBase,
        changedFiles: inspection.changedFiles,
        unmergedCommits: inspection.unmergedCommits,
        diffStat: inspection.diffStat,
        error: (cpRes.stderr || cpRes.stdout || "git cherry-pick conflict").trim().slice(0, 1_200),
      };
    }
    return {
      ok: true,
      mode,
      noop: false,
      clean: true,
      headCommit: inspection.headCommit,
      baseCommit: worktreeBase,
      changedFiles: inspection.changedFiles,
      unmergedCommits: inspection.unmergedCommits,
      diffStat: inspection.diffStat,
    };
  }

  // Snapshot the full worktree state (commits + staged + unstaged + untracked) using an isolated temporary GIT_INDEX_FILE
  const baseRef = diffBase || worktreeBase || inspection.headCommit || EMPTY_TREE_SHA;
  const gitIndexProbe = await runGitCapture(canonicalWorktree, ["rev-parse", "--git-path", "index"]);
  const rawIndexPath = gitIndexProbe.ok ? gitIndexProbe.stdout.trim() : "";
  const resolvedIndexPath = rawIndexPath ? path.resolve(canonicalWorktree, rawIndexPath) : "";
  const tempIndexPath = path.join(path.resolve(dataDir), `.tmp-wt-idx-${process.pid}-${randomUUID().slice(0, 8)}`);

  let patchBuffer;
  try {
    if (!resolvedIndexPath) throw new Error("Cannot locate the worktree index");
    fs.copyFileSync(resolvedIndexPath, tempIndexPath);
    const wtFilterFlags = await collectFilterDisableFlags(canonicalWorktree);
    const wtSafetyFlags = ["-c", `core.hooksPath=${disabledHooksDir}`, ...wtFilterFlags];
    const addRes = await runGitBuffer(canonicalWorktree, [...wtSafetyFlags, "add", "-A"], {
      extraEnv: { GIT_INDEX_FILE: tempIndexPath },
    });
    if (!addRes.ok) {
      return {
        ok: false,
        mode,
        noop: false,
        clean: false,
        error: `Failed to prepare worktree index snapshot: ${addRes.stderr.trim().slice(0, 800)}`,
      };
    }

    const rawDiffRes = await runGitBuffer(
      canonicalWorktree,
      ["diff", "--cached", "--raw", "--no-ext-diff", "--no-textconv", "-z", baseRef, "--"],
      { extraEnv: { GIT_INDEX_FILE: tempIndexPath } }
    );
    if (!rawDiffRes.ok) {
      return {
        ok: false,
        mode,
        noop: false,
        clean: false,
        error: `Failed to inspect worktree diff entries: ${rawDiffRes.stderr.trim().slice(0, 800)}`,
      };
    }
    for (const entry of parseRawDiffZ(rawDiffRes.stdout.toString("utf8"))) {
      if (entry.mode === "160000" || entry.oldMode === "160000") {
        return {
          ok: false,
          mode,
          noop: false,
          clean: false,
          error: `Refusing automatic integration of submodule gitlink entry: ${entry.path}`,
        };
      }
      if (entry.mode === "120000" || entry.oldMode === "120000") {
        return {
          ok: false,
          mode,
          noop: false,
          clean: false,
          error: `Refusing automatic integration of symbolic link entry: ${entry.path}`,
        };
      }
    }

    const diffRes = await runGitBuffer(
      canonicalWorktree,
      ["diff", "--cached", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", baseRef, "--"],
      { extraEnv: { GIT_INDEX_FILE: tempIndexPath } }
    );
    if (!diffRes.ok) {
      return {
        ok: false,
        mode,
        noop: false,
        clean: false,
        error: `Failed to generate binary patch from worktree: ${diffRes.stderr.trim().slice(0, 800)}`,
      };
    }
    patchBuffer = diffRes.stdout;
  } finally {
    try {
      fs.rmSync(tempIndexPath, { force: true });
    } catch {}
  }

  if ((await worktreeCheckpoint(canonicalWorktree)).fingerprint !== checkpoint.fingerprint) {
    throw new Error("Worktree changed while preparing the patch; retry after edits have stopped.");
  }
  if (!patchBuffer || patchBuffer.length === 0) {
    return {
      ok: true,
      mode,
      noop: true,
      clean: true,
      headCommit: inspection.headCommit,
      baseCommit: baseRef,
      changedFiles: [],
      unmergedCommits: inspection.unmergedCommits,
      diffStat: "",
      message: "Generated patch is empty (changes cancelled out relative to base).",
    };
  }

  if (mode === "snapshot") return { ok: true, patchBuffer };
  const directCheck = await runGitBuffer(
    canonicalOrigin,
    [...originSafetyFlags, "apply", "--check", "--binary", "-"],
    { inputBuffer: patchBuffer }
  );
  let checkOk = directCheck.ok;
  let useThreeWay = false;
  let checkErr = directCheck.stderr.trim();
  let effectiveApplyBuffer = patchBuffer;
  if (!checkOk) {
    // Perform 3-way merge strictly inside an isolated temporary GIT_INDEX_FILE against origin HEAD,
    // then rebase into a plain atomic patch so `git apply --3way` NEVER writes conflict markers into canonicalOrigin!
    let originHead = { hasHead: false, commit: null };
    try {
      originHead = await probeHeadCommit(canonicalOrigin);
    } catch {}
    if (originHead.hasHead && originHead.commit) {
      const tempOriginIdx = path.join(path.resolve(dataDir), `.tmp-orig-idx-${process.pid}-${randomUUID().slice(0, 8)}`);
      try {
        const readTreeRes = await runGitBuffer(
          canonicalOrigin,
          [...originSafetyFlags, "read-tree", originHead.commit],
          { extraEnv: { GIT_INDEX_FILE: tempOriginIdx } }
        );
        if (readTreeRes.ok) {
          const cached3Way = await runGitBuffer(
            canonicalOrigin,
            [...originSafetyFlags, "apply", "--3way", "--cached", "--binary", "-"],
            { extraEnv: { GIT_INDEX_FILE: tempOriginIdx }, inputBuffer: patchBuffer }
          );
          const unmergedCheck = cached3Way.ok
            ? await runGitCapture(canonicalOrigin, ["ls-files", "-u"], { extraEnv: { GIT_INDEX_FILE: tempOriginIdx } })
            : { ok: false, stdout: "conflict" };
          if (cached3Way.ok && unmergedCheck.ok && !unmergedCheck.stdout.trim()) {
            const rebasedDiff = await runGitBuffer(
              canonicalOrigin,
              ["diff", "--cached", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", originHead.commit, "--"],
              { extraEnv: { GIT_INDEX_FILE: tempOriginIdx } }
            );
            if (rebasedDiff.ok) {
              if (rebasedDiff.stdout.length === 0) {
                return {
                  ok: true,
                  mode,
                  noop: true,
                  clean: true,
                  threeWayRequired: true,
                  headCommit: inspection.headCommit,
                  baseCommit: baseRef,
                  changedFiles: [],
                  unmergedCommits: inspection.unmergedCommits,
                  diffStat: "",
                  message: "Worktree changes are already present in target repository HEAD.",
                };
              }
              const atomicCheck = await runGitBuffer(
                canonicalOrigin,
                [...originSafetyFlags, "apply", "--check", "--binary", "-"],
                { inputBuffer: rebasedDiff.stdout }
              );
              if (atomicCheck.ok) {
                checkOk = true;
                useThreeWay = true;
                checkErr = "";
                effectiveApplyBuffer = rebasedDiff.stdout;
              } else {
                checkErr = (atomicCheck.stderr || directCheck.stderr || "Rebased 3-way patch conflicts with uncommitted working tree changes").trim();
              }
            } else {
              checkErr = (rebasedDiff.stderr || "Failed to generate rebased 3-way patch").trim();
            }
          } else {
            checkErr = (cached3Way.stderr || directCheck.stderr || "Patch cannot be applied cleanly to target repository").trim();
          }
        }
      } finally {
        try {
          fs.rmSync(tempOriginIdx, { force: true });
        } catch {}
      }
    } else {
      checkErr = (directCheck.stderr || "Patch cannot be applied cleanly to target repository").trim();
    }
  }

  if (mode === "check") {
    return {
      ok: checkOk,
      mode,
      noop: false,
      clean: checkOk,
      threeWayRequired: useThreeWay,
      headCommit: inspection.headCommit,
      baseCommit: baseRef,
      changedFiles: inspection.changedFiles,
      unmergedCommits: inspection.unmergedCommits,
      diffStat: inspection.diffStat,
      ...(checkErr ? { error: checkErr.slice(0, 1_200) } : {}),
    };
  }

  if (!checkOk) {
    return {
      ok: false,
      mode,
      noop: false,
      clean: false,
      headCommit: inspection.headCommit,
      baseCommit: baseRef,
      changedFiles: inspection.changedFiles,
      unmergedCommits: inspection.unmergedCommits,
      diffStat: inspection.diffStat,
      error: checkErr.slice(0, 1_200),
    };
  }

  if ((await worktreeCheckpoint(canonicalWorktree)).fingerprint !== checkpoint.fingerprint) {
    throw new Error("Worktree changed after conflict checks; refusing to apply.");
  }
  await beforeWrite?.({ patch: effectiveApplyBuffer });
  const applyRes = await runGitBuffer(
    canonicalOrigin,
    [...originSafetyFlags, "apply", "--binary", "-"],
    { inputBuffer: effectiveApplyBuffer }
  );
  if (!applyRes.ok) {
    return {
      ok: false,
      mode,
      noop: false,
      clean: false,
      headCommit: inspection.headCommit,
      baseCommit: baseRef,
      changedFiles: inspection.changedFiles,
      unmergedCommits: inspection.unmergedCommits,
      diffStat: inspection.diffStat,
      error: (applyRes.stderr || "git apply failed").trim().slice(0, 1_200),
    };
  }

  const verified = await runGitBuffer(canonicalOrigin, [...originSafetyFlags, "apply", "--reverse", "--check", "--binary", "-"], {
    inputBuffer: effectiveApplyBuffer,
  });
  if (!verified.ok) {
    return { ok: false, applied: true, clean: false, mode, error: "Patch applied but target verification failed; retained worktree. Inspect before retrying." };
  }
  return {
    ok: true,
    mode,
    noop: false,
    clean: true,
    threeWayUsed: useThreeWay,
    headCommit: inspection.headCommit,
    baseCommit: baseRef,
    changedFiles: inspection.changedFiles,
    unmergedCommits: inspection.unmergedCommits,
    diffStat: inspection.diffStat,
  };
}

function wasIgnoredBeforeTurn(beforeSnapshot, relPath) {
  if (!beforeSnapshot) return false;
  const norm = process.platform === "win32" ? relPath.toLowerCase() : relPath;
  if (beforeSnapshot.ignoredPaths) {
    for (const p of beforeSnapshot.ignoredPaths) {
      if ((process.platform === "win32" ? p.toLowerCase() : p) === norm) return true;
    }
  }
  if (beforeSnapshot.ignoredDirs) {
    for (const dir of beforeSnapshot.ignoredDirs) {
      const dNorm = process.platform === "win32" ? dir.toLowerCase() : dir;
      if (norm.startsWith(dNorm)) return true;
    }
  }
  return false;
}

/**
 * Walk every ancestor directory segment from `canonicalRoot` to the parent of `relPath` via `lstatSync`,
 * refusing any symlink/junction ancestor and verifying parent `realpath` remains strictly within `canonicalRoot`.
 */
function verifyParentAncestorsInsideRepo(canonicalRoot, rootKey, relPath) {
  const sep = process.platform === "win32" ? "\\" : "/";
  const segments = relPath.split("/");
  if (segments.length === 0 || segments.some((s) => s === "" || s === "." || s === "..")) {
    return { ok: false, reason: "invalid_relative_path" };
  }
  let cursor = canonicalRoot;
  // Walk all parent directories (exclude final leaf segment)
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = path.join(cursor, segments[i]);
    let st;
    try {
      st = fs.lstatSync(cursor);
    } catch (err) {
      if (err?.code === "ENOENT") return { ok: false, reason: "parent_missing" };
      return { ok: false, reason: `parent_stat_failed: ${err?.code || err?.message}` };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, reason: "ancestor_symlink_refused" };
    }
  }
  try {
    const realParent = fs.realpathSync.native(cursor);
    const parentKey = normalizeCwdKey(realParent);
    if (parentKey !== rootKey && !parentKey.startsWith(rootKey + sep)) {
      return { ok: false, reason: "ancestor_outside_repo_root" };
    }
    return { ok: true, targetAbs: path.join(realParent, segments.at(-1)) };
  } catch (err) {
    return { ok: false, reason: `parent_realpath_failed: ${err?.code || err?.message}` };
  }
}

/**
 * Safely revert out-of-scope file modifications introduced during THIS turn.
 * - Requires a valid `beforeSnapshot` baseline before any destructive revert (never blindly deletes when
 *   baseline capture failed, and preserves Turn 1 edits in reused detached worktrees).
 * - Preserves pre-existing dirty user edits AND pre-existing `.gitignore`d files (`preexisting_dirty_preserved`
 *   / `preexisting_ignored_preserved`).
 * - Carries exact unmodified Git pathnames (no whitespace trimming or POSIX backslash rewriting).
 * - Walks every ancestor segment with `lstatSync` to block symlink/junction escapes before unlinking.
 * - Detects dangling symlinks via `lstatSync` and skips commits, renames, copies, and submodule gitlinks.
 */
export async function revertScopedViolations({
  repoRoot,
  violations = [],
  worktreeBase = null,
  beforeSnapshot = null,
  dataDir = null,
}) {
  const reverted = [];
  const skipped = [];
  if (!repoRoot || !Array.isArray(violations) || violations.length === 0) {
    return { reverted, skipped };
  }

  if (!beforeSnapshot) {
    for (const v of violations) {
      skipped.push({ path: String(v?.path ?? "(empty)"), reason: "missing_preturn_baseline" });
    }
    return { reverted, skipped };
  }

  const canonicalRoot = assertUsableCwd(repoRoot, "revert repo root");
  const rootKey = normalizeCwdKey(canonicalRoot);
  if (!beforeSnapshot.repoRoot || normalizeCwdKey(beforeSnapshot.repoRoot) !== rootKey) {
    return { reverted, skipped: violations.map((v) => ({ path: String(v?.path ?? "(empty)"), reason: "baseline_repo_mismatch" })) };
  }
  // A base commit without a managed, detached linked worktree does not establish ownership.
  let exclusive = false;
  if (worktreeBase && dataDir && isDirectChildOfWorktreesDir(canonicalRoot, dataDir)) {
    const listed = await runGitCapture(canonicalRoot, ["worktree", "list", "--porcelain", "-z"]);
    exclusive = listed.ok && listed.stdout.split("\0\0").slice(1).some((record) => {
      const [location, ...fields] = record.split("\0");
      return location.startsWith("worktree ") && fields.includes("detached") &&
        normalizeCwdKey(location.slice("worktree ".length)) === rootKey;
    });
  }
  if (!exclusive) {
    for (const v of violations) {
      const relPath = String(v?.path ?? "(empty)");
      const reason = wasIgnoredBeforeTurn(beforeSnapshot, relPath) ? "preexisting_ignored_preserved" : "skippedSharedWorkspace";
      skipped.push({ path: relPath, reason });
    }
    return { reverted, skipped, skippedSharedWorkspace: true };
  }
  const filterFlags = await collectFilterDisableFlags(canonicalRoot);
  const hookFlags = [];
  if (dataDir) {
    const disabledHooksDir = path.resolve(dataDir, ".disabled-hooks");
    fs.mkdirSync(disabledHooksDir, { recursive: true });
    hookFlags.push("-c", `core.hooksPath=${disabledHooksDir}`);
  }

  const checkoutRef = beforeSnapshot.head || worktreeBase || null;
  const beforeEntryExact = new Set(beforeSnapshot.entries ? beforeSnapshot.entries.keys() : []);

  for (const v of violations) {
    // Use exact unmodified Git pathname (never `.trim()` or rewrite backslashes on POSIX)
    const relPath = typeof v?.path === "string" ? v.path : "";
    if (!relPath || path.isAbsolute(relPath) || relPath.includes("\0") || /(?:^|\/)(?:\.\.|\.git)(?:\/|$)/i.test(relPath) ||
        (process.platform === "win32" && /[\\:]/.test(relPath))) {
      skipped.push({ path: relPath || "(empty)", reason: "invalid_relative_path" });
      continue;
    }
    const status = String(v?.status ?? "M");

    if (status === "committed" || status === "reverted_or_committed" || v?.committedInTurn) {
      skipped.push({ path: relPath, reason: `cannot_safely_revert_${status}` });
      continue;
    }
    if (/[RC]/.test(status) || /^[RC]/.test(v?.originalStatus ?? "")) {
      skipped.push({ path: relPath, reason: "cannot_safely_revert_rename_or_copy" });
      continue;
    }
    if (v?.mode === "160000") {
      skipped.push({ path: relPath, reason: "cannot_safely_revert_submodule" });
      continue;
    }

    // Critical safety invariant: never overwrite a file that was already dirty at the start of THIS turn
    // (protects both direct-workspace user edits AND Turn 1 edits inside a reused detached worktree).
    if (beforeEntryExact.has(relPath) && !wasIgnoredBeforeTurn(beforeSnapshot, relPath)) {
      skipped.push({ path: relPath, reason: "preexisting_dirty_preserved" });
      continue;
    }

    const ancestorCheck = verifyParentAncestorsInsideRepo(canonicalRoot, rootKey, relPath);
    if (!ancestorCheck.ok) {
      skipped.push({ path: relPath, reason: ancestorCheck.reason });
      continue;
    }
    const candidateAbs = ancestorCheck.targetAbs;

    // Never delete a file that already existed on disk as an ignored file before this turn!
    if (wasIgnoredBeforeTurn(beforeSnapshot, relPath)) {
      if (status.startsWith("A")) {
        // Safely unstage the force-added ignored file without touching disk bytes
        const resetArgs = checkoutRef
          ? ["--literal-pathspecs", "reset", "-q", "HEAD", "--", relPath]
          : ["--literal-pathspecs", "rm", "-f", "--cached", "--", relPath];
        await runGitCapture(canonicalRoot, resetArgs, { optionalLocks: false });
      }
      skipped.push({ path: relPath, reason: "preexisting_ignored_preserved" });
      continue;
    }

    if (status === "??" || status === "!!" || status.startsWith("A")) {
      // Newly created untracked (or newly staged/added) file during this turn
      let targetAbs = candidateAbs;
      if (status.startsWith("A")) {
        const resetArgs = checkoutRef
          ? ["--literal-pathspecs", "reset", "-q", "HEAD", "--", relPath]
          : ["--literal-pathspecs", "rm", "-f", "--cached", "--", relPath];
        const resetRes = await runGitCapture(canonicalRoot, resetArgs, { optionalLocks: false });
        if (!resetRes.ok) {
          skipped.push({
            path: relPath,
            reason: `git_reset_failed: ${(resetRes.stderr || resetRes.err?.message || "unknown").trim().slice(0, 120)}`,
          });
          continue;
        }
        const postResetCheck = verifyParentAncestorsInsideRepo(canonicalRoot, rootKey, relPath);
        if (!postResetCheck.ok) {
          skipped.push({ path: relPath, reason: postResetCheck.reason });
          continue;
        }
        targetAbs = postResetCheck.targetAbs;
      }
      let lst;
      try {
        lst = fs.lstatSync(targetAbs);
      } catch (err) {
        if (err?.code === "ENOENT") {
          reverted.push({ path: relPath, action: "already_absent" });
        } else {
          skipped.push({ path: relPath, reason: `lstat_failed: ${err?.code || err?.message}` });
        }
        continue;
      }
      try {
        if (lst.isSymbolicLink()) {
          // Safe because all parent ancestors were verified non-symlink inside canonicalRoot;
          // unlinks the symlink itself (including dangling symlinks!) without following target.
          fs.unlinkSync(targetAbs);
          reverted.push({ path: relPath, action: "deleted_new_symlink" });
        } else if (lst.isFile()) {
          fs.unlinkSync(targetAbs);
          reverted.push({ path: relPath, action: "deleted_new_file" });
        } else {
          skipped.push({ path: relPath, reason: "non_file_entry" });
        }
      } catch (err) {
        skipped.push({ path: relPath, reason: `delete_failed: ${err?.message || err}` });
      }
      continue;
    }

    // Refuse checkout if working tree entry is a directory/submodule gitlink
    try {
      const lst = fs.lstatSync(candidateAbs);
      if (lst.isDirectory()) {
        skipped.push({ path: relPath, reason: "cannot_safely_revert_submodule_or_dir" });
        continue;
      }
    } catch {}

    if (!checkoutRef) {
      skipped.push({ path: relPath, reason: "no_base_head_commit" });
      continue;
    }

    const res = await runGitCapture(
      canonicalRoot,
      [
        ...hookFlags,
        ...filterFlags,
        "--literal-pathspecs",
        "checkout",
        checkoutRef,
        "--",
        relPath,
      ],
      { timeoutMs: 15_000, optionalLocks: false }
    );
    if (res.ok) {
      reverted.push({ path: relPath, action: "restored_from_base" });
    } else {
      skipped.push({
        path: relPath,
        reason: `git_checkout_failed: ${(res.stderr || res.err?.message || "unknown").trim().slice(0, 160)}`,
      });
    }
  }

  return { reverted, skipped };
}
