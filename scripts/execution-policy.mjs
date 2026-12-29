import { validateCandidateConfig } from "./candidate-verification.mjs";
import { validateInputs } from "./worktree-environment.mjs";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { estimateMagpieCostUsd, requiredCommandKinds } from "./workflow-guards.mjs";

// Only the host supplies grants. No caller-supplied config paths, shell strings or URLs.
export function loadPolicy(env = process.env) {
  const policy = JSON.parse(env.SUBAGENT_POLICY_JSON || "{}");
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) throw Error("Invalid Hub policy");
  if (policy.projects !== undefined && !Array.isArray(policy.projects)) throw Error("Invalid projects");
  for (const project of policy.projects ?? []) {
    if (project.verificationAliases !== undefined) {
      const aliases = project.verificationAliases;
      if (!aliases || typeof aliases !== "object" || Array.isArray(aliases)) throw Error("Invalid verificationAliases");
      for (const [key, cmd] of Object.entries(aliases)) {
        if (!/^(npm|pnpm|yarn|bun) run [\w:.-]+$/.test(key) || typeof cmd !== "string" ||
            !/^[\w./:@= -]{1,1024}$/.test(cmd) || Object.hasOwn(aliases, cmd))
          throw Error("Use a named npm script and an independent verification command");
        requiredCommandKinds([cmd, "npm test"]);
      }
    }
    if (project.candidateVerification) validateCandidateConfig(project.candidateVerification);
    if (project.worktreeInputs !== undefined) validateInputs(project.worktreeInputs);
    if (!["required", "all", undefined].includes(project.worktreeInputMode)) throw Error("Invalid worktreeInputMode");
    for (const set of project.worktreeInputSets ?? []) {
      validateInputs([set.when]);
      validateInputs(set.include);
      if (set.include.some(name => !project.worktreeInputs?.some(p => p === name || name.startsWith(p + "/"))))
        throw Error("Input sets require a matching worktreeInputs grant");
    }
    if (!path.isAbsolute(project.cwd) || (project.extraWriteRoots !== undefined &&
        (!Array.isArray(project.extraWriteRoots) || !project.extraWriteRoots.every(r => path.isAbsolute(r))))) {
      throw Error("Project grants require absolute paths");
    }
  }
  for (const key of ["dailyUsd", "taskUsd"]) {
    if (policy[key] !== undefined && (!Number.isFinite(policy[key]) || policy[key] < 0)) throw Error("Invalid " + key);
  }
  return policy;
}

function directory(value) {
  if (!path.isAbsolute(value) || !fs.statSync(value).isDirectory()) throw Error("Existing absolute directory required");
  const real = fs.realpathSync.native(value);
  if (real === path.parse(real).root) throw Error("Drive root refused");
  for (let current = path.resolve(value); current !== path.dirname(current); current = path.dirname(current)) {
    if (fs.lstatSync(current).isSymbolicLink()) throw Error("Redirected grant refused");
  }
  return real;
}

export function projectGrant(policy, cwd) {
  const actual = fs.realpathSync.native(cwd);
  return policy.projects?.find(p => fs.existsSync(p.cwd) && !path.relative(actual, directory(p.cwd)));
}

export function deniesRelay(policy, cwd) {
  return !!policy.denyRelay || !!policy.projects?.some(p => {
    if (!p.denyRelay) return false;
    if (!cwd) return true;
    const base = fs.existsSync(p.cwd) ? fs.realpathSync.native(p.cwd) : path.resolve(p.cwd);
    const rel = path.relative(base, fs.existsSync(cwd) ? fs.realpathSync.native(cwd) : path.resolve(cwd));
    return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
  });
}
export function combineDataPolicy(...policies) {
  if (policies.includes("local-only")) return "local-only";
  return policies.includes("no-relay") ? "no-relay" : null;
}

export function enforceDataPolicy(dataPolicy, channel) {
  if (dataPolicy === "local-only" && channel !== "local") {
    throw Error("Local-only data requires local execution.");
  }
  if (dataPolicy === "no-relay" && !["local", "subscription"].includes(channel)) {
    throw Error("This task forbids relay/custom processing.");
  }
}

export function executionAccess(policy, cwd, args, channel) {
  enforceDataPolicy(args.dataPolicy, channel);
  const grant = projectGrant(policy, cwd);
  if (["relay", "custom"].includes(channel) && (deniesRelay(policy, cwd) ||
      (channel === "custom" && (policy.dailyUsd != null || policy.taskUsd != null)))) {
    throw Error("Project policy forbids relay/custom routing");
  }
  if (!args.networkAccess && !args.extraWriteRoots?.length) return null;
  if (!grant || args.sandbox !== "workspace-write" || !["subscription", "relay"].includes(channel)
      || (args.action && args.action !== "run")) throw Error("Trusted cloud workspace-write grant required");
  if (args.networkAccess && grant.networkAccess !== true) throw Error("Network access not granted");
  const roots = [...new Set((args.extraWriteRoots || []).map(directory))];
  for (const root of roots) {
    if (!grant.extraWriteRoots?.some(r => !path.relative(directory(r), root))) throw Error("External root not granted");
  }
  return { networkAccess: args.networkAccess === true, roots };
}

function dbAt(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, "execution.sqlite"));
  db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS ledger (id TEXT PRIMARY KEY, day TEXT, amount REAL, status TEXT); CREATE INDEX IF NOT EXISTS ledger_day ON ledger(day)");
  return db;
}
function today() {
  return new Date().toLocaleDateString("sv-SE");
}
function total(db, day) {
  return db.prepare("SELECT coalesce(sum(amount),0) AS usd FROM ledger WHERE day=?").get(day).usd;
}
export function policyReport(policy, dataDir, cwd) {
  const grant = projectGrant(policy, cwd);
  const db = dbAt(dataDir);
  try {
    const audit = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='maintenance'").get()
      ? db.prepare("SELECT target,state,at,backup FROM maintenance ORDER BY at DESC LIMIT 10").all() : [];
    return { worktreeInputs: grant?.worktreeInputs ?? [], networkAccess: !!grant?.networkAccess, extraWriteRoots: grant?.extraWriteRoots ?? [],
      denyRelay: deniesRelay(policy, cwd), tickets: Object.keys(policy.maintenance ?? {}), audit };
  } finally { db.close(); }
}
export function relaySpending(dataDir) {
  const file = path.join(dataDir, "execution.sqlite");
  if (!fs.existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=1000");
    const sources = db.prepare("SELECT 1 FROM sqlite_master WHERE name='ledger_sources'").get();
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='ledger'").get()) return null;
    const groups = sources ? db.prepare(`SELECT COALESCE(s.source,'legacy') AS source,l.status,
      COUNT(*) AS requests, SUM(l.amount) AS usd FROM ledger l LEFT JOIN ledger_sources s USING(id)
      WHERE l.day=? GROUP BY s.source, l.status`) :
      db.prepare("SELECT 'legacy' AS source,status,COUNT(*) AS requests,SUM(amount) AS usd FROM ledger WHERE day=? GROUP BY status");
    const day = today();
    return { day, groups: groups.all(day) };
  } finally { db.close(); }
}

export function budgetStatus(policy, dataDir) {
  const db = dbAt(dataDir);
  try {
    return { day: today(), estimatedAndHeldUsd: total(db, today()), dailyUsd: policy.dailyUsd ?? null,
      taskUsd: policy.taskUsd ?? null, denyRelay: !!policy.denyRelay };
  } finally { db.close(); }
}

// Reserve before sending. On a crash or unknown usage keep the hold until the next local day.
export function reserveRelay(policy, dataDir, model, spent = 0, reference = {}) {
  if (policy.denyRelay) throw Error("Relay disabled by host");
  const day = today();
  const id = randomUUID();
  const cap = policy.taskUsd ?? policy.dailyUsd;
  const db = dbAt(dataDir);
  let hold;
  try {
    db.exec("BEGIN IMMEDIATE");
    const available = policy.dailyUsd == null ? Infinity : policy.dailyUsd - total(db, day);
    hold = cap == null ? 0 : Math.min(cap - spent, available);
    if (cap != null && (hold <= 1e-8 || estimateMagpieCostUsd(model, {}) == null)) throw Error("Relay budget exhausted or model unpriced");
    db.prepare("INSERT INTO ledger VALUES (?,?,?,'held')").run(id, day, hold);
    db.exec("CREATE TABLE IF NOT EXISTS ledger_sources (id TEXT PRIMARY KEY, job_id TEXT, attempt INTEGER, model TEXT, source TEXT)");
    db.prepare("INSERT INTO ledger_sources VALUES (?,?,?,?,?)")
      .run(id, reference.jobId ?? null, reference.attempt ?? null, model, reference.source ?? "standalone");
    db.exec("COMMIT");
  } finally { db.close(); }
  return {
    id,
    limit: cap == null ? Infinity : hold,
    finish(usage) {
      const cost = usage && Number.isFinite(usage.input_tokens) && Number.isFinite(usage.output_tokens)
        ? estimateMagpieCostUsd(model, usage) : null;
      if (cost == null) return hold;
      const ledger = dbAt(dataDir);
      try {
        const saved = ledger.prepare("UPDATE ledger SET amount=?,status='settled' WHERE id=? AND status='held'").run(cost, id);
        return saved.changes ? cost : 0;
      } finally { ledger.close(); }
    },
  };
}

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
export async function maintain(policy, dataDir, name, signal, fetchAsset = fetch) {
  if (!Object.hasOwn(policy.maintenance ?? {}, name)) throw Error("No host approval for maintenance request");
  const item = policy.maintenance[name];
  const { target, sha256, url, expectedVersion } = item;
  if (!/^[a-f0-9]{64}$/.test(sha256) || !expectedVersion || new URL(url).protocol !== "https:"
      || !path.isAbsolute(target) || !fs.lstatSync(target).isFile() || fs.lstatSync(target).nlink !== 1) {
    throw Error("Invalid maintenance grant");
  }
  const dir = directory(path.dirname(target));
  const fingerprint = digest(JSON.stringify([name, target, sha256]));
  const db = dbAt(dataDir);
  const backup = target + "." + randomUUID() + ".bak";
  const stage = target + "." + randomUUID() + ".tmp";
  let moved = false, installed = false, staged = false;
  try {
    db.exec("CREATE TABLE IF NOT EXISTS maintenance (fingerprint TEXT PRIMARY KEY, target TEXT, state TEXT, backup TEXT, at TEXT); CREATE UNIQUE INDEX IF NOT EXISTS active_target ON maintenance(target COLLATE NOCASE) WHERE state='running'");
    db.prepare("INSERT INTO maintenance VALUES (?,?,'running',?,?)").run(fingerprint, target, backup, new Date().toISOString());
    try {
      const original = digest(fs.readFileSync(target));
      const response = await fetchAsset(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]) });
      if (!response.ok || (response.url && new URL(response.url).protocol !== "https:")) throw Error("HTTPS download failed");
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 128 * 1024 * 1024) throw Error("Asset exceeds 128 MiB");
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      if (digest(bytes) !== sha256) throw Error("SHA-256 mismatch");
      signal.throwIfAborted();
      fs.writeFileSync(stage, bytes, { flag: "wx", mode: 0o755 });
      staged = true;
      if (directory(dir) !== dir || !fs.lstatSync(target).isFile() || digest(fs.readFileSync(target)) !== original) throw Error("Target changed");
      fs.renameSync(target, backup);
      moved = true;
      fs.renameSync(stage, target);
      installed = true;
      if (digest(fs.readFileSync(target)) !== sha256) throw Error("Installed checksum mismatch");
      const version = execFileSync(target, ["--version"], { cwd: dir, windowsHide: true, timeout: 15000, encoding: "utf8" }).trim();
      if (version !== expectedVersion) throw Error("Version verification failed");
      if (item.doctor === true) execFileSync(target, ["doctor"], { cwd: dir, windowsHide: true, timeout: 30000 });
      signal.throwIfAborted();
      db.prepare("UPDATE maintenance SET state='verified' WHERE fingerprint=?").run(fingerprint);
      return { version, backup, sha256 };
    } catch (error) {
      if (installed) fs.renameSync(target, stage);
      if (moved) fs.renameSync(backup, target);
      db.prepare("UPDATE maintenance SET state=? WHERE fingerprint=?").run(moved ? "rolled-back" : "failed", fingerprint);
      throw error;
    }
  } finally {
    db.close();
    if (staged && fs.existsSync(stage)) fs.unlinkSync(stage);
  }
}
