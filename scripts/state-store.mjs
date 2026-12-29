import { readDiagnostic } from "./command-diagnostics.mjs";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRunStore, runSchema, updateStep, recoverRuns } from "./run-store.mjs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const MAX_HISTORY_JOBS = 50;
export const MAX_TRACE_EVENTS = 200;
const RESULT_RETENTION_MS = 24 * 60 * 60_000;
const COMPLETION_SIGNAL_TTL_MS = 35 * 60_000;
const SIGNAL_SWEEP_INTERVAL_MS = 60_000;
const UNREADABLE_LEASE_GRACE_MS = 3_000;
const STALE_CONTROL_CLAIM_MS = 45_000;
const LOCK_WAIT_TIMEOUT_MS = 5_000;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export const SERVER_INSTANCE_ID = `inst_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, Math.max(1, ms));
}

export function isSafeArtifactId(id) {
  return typeof id === "string" && SAFE_ID_RE.test(id);
}

export function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function isOwnerAlive(ownerPid, ownerInstanceId) {
  if (ownerInstanceId && ownerInstanceId === SERVER_INSTANCE_ID) return true;
  // If another instance had our exact current PID, the OS reused that PID after it died
  if (ownerPid === process.pid && ownerInstanceId && ownerInstanceId !== SERVER_INSTANCE_ID) {
    return false;
  }
  return isPidAlive(ownerPid);
}

export function resolveDataDir({ argv = process.argv, env = process.env } = {}) {
  let fromArg;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--data-dir" && i + 1 < argv.length) {
      fromArg = argv[i + 1];
      break;
    }
    if (arg.startsWith("--data-dir=")) {
      fromArg = arg.slice("--data-dir=".length);
      break;
    }
  }
  const raw =
    (typeof fromArg === "string" && fromArg.trim()) ||
    (typeof env.SUBAGENT_HUB_DATA_DIR === "string" && env.SUBAGENT_HUB_DATA_DIR.trim()) ||
    (typeof env.CODEX_SUBAGENT_DATA_DIR === "string" && env.CODEX_SUBAGENT_DATA_DIR.trim()) ||
    (typeof env.PLUGIN_DATA === "string" && env.PLUGIN_DATA.trim()) ||
    path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "subagent-hub");
  return path.resolve(raw);
}

export function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(value, null, 2), { encoding: "utf8", flag: "wx" });
    const deadline = Date.now() + 1_500;
    for (;;) {
      try {
        fs.renameSync(tempPath, filePath);
        return;
      } catch (err) {
        if (!["EBUSY", "EPERM", "EACCES"].includes(err?.code) || Date.now() >= deadline) {
          throw err;
        }
        sleepSync(10);
      }
    }
  } finally {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {}
  }
}

export function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function parseLockRecord(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      return {
        pid: Number(parsed.pid),
        instanceId: typeof parsed.instanceId === "string" ? parsed.instanceId : null,
        createdAt: Number(parsed.createdAt),
      };
    }
  } catch {
    const pid = Number(String(raw ?? "").trim());
    if (Number.isSafeInteger(pid) && pid > 0) {
      return { pid, instanceId: null, createdAt: NaN };
    }
  }
  return null;
}

function tryOpenLock(lockPath) {
  let fd;
  try {
    fd = fs.openSync(lockPath, "wx");
  } catch (err) {
    if (err?.code === "EEXIST") return undefined;
    throw err;
  }
  try {
    const payload = JSON.stringify({
      pid: process.pid,
      instanceId: SERVER_INSTANCE_ID,
      createdAt: Date.now(),
    });
    fs.writeFileSync(fd, payload, "utf8");
    return fd;
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {}
    throw err;
  }
}

function releaseLock(lockPath, fd) {
  try {
    fs.closeSync(fd);
  } catch {}
  try {
    fs.unlinkSync(lockPath);
  } catch {}
}

function staleLockSignature(lockPath) {
  try {
    const stat = fs.statSync(lockPath, { bigint: true });
    const ageMs = Date.now() - Number(stat.mtimeMs);
    const raw = fs.readFileSync(lockPath, "utf8");
    const rec = parseLockRecord(raw);
    if (!rec && ageMs > UNREADABLE_LEASE_GRACE_MS) {
      return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:corrupt`;
    }
    if (rec && Number.isSafeInteger(rec.pid) && rec.pid > 0 && !isOwnerAlive(rec.pid, rec.instanceId)) {
      return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${rec.instanceId ?? rec.pid}`;
    }
    return null;
  } catch {
    return null;
  }
}

function reclaimStaleLock(lockPath, depth = 0) {
  if (depth > 3) return;
  const sig = staleLockSignature(lockPath);
  if (!sig) return;
  const guardPath = `${lockPath}.reap`;
  const guardFd = tryOpenLock(guardPath);
  if (guardFd === undefined) {
    if (staleLockSignature(guardPath)) {
      reclaimStaleLock(guardPath, depth + 1);
    }
    return;
  }
  try {
    if (staleLockSignature(lockPath) === sig) {
      try {
        fs.unlinkSync(lockPath);
      } catch {}
    }
  } finally {
    releaseLock(guardPath, guardFd);
  }
}

export function withFileLock(lockPath, fn) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
  let fd = tryOpenLock(lockPath);
  while (fd === undefined) {
    reclaimStaleLock(lockPath);
    if (Date.now() >= deadline) {
      throw new Error(`subagent-hub: timed out acquiring lock ${path.basename(lockPath)}`);
    }
    sleepSync(8 + Math.floor(Math.random() * 12));
    fd = tryOpenLock(lockPath);
  }
  try {
    return fn();
  } finally {
    releaseLock(lockPath, fd);
  }
}

function sanitizeTraceEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  return {
    ts: typeof entry.ts === "string" ? entry.ts : new Date().toISOString(),
    type: typeof entry.type === "string" ? entry.type : "event",
    ...(entry.type === "cmd" && entry.diagnostic ? { diagnostic: readDiagnostic(entry.diagnostic) } : {}),
    text: typeof entry.text === "string" ? entry.text.slice(0, 1_200) : "",
  };
}

function sanitizePersistedJob(raw) {
  if (!raw || typeof raw !== "object" || !isSafeArtifactId(raw.jobId)) return null;
  const trace = Array.isArray(raw.trace)
    ? raw.trace.map(sanitizeTraceEntry).filter(Boolean).slice(-MAX_TRACE_EVENTS)
    : [];
  const scopeViolations = Array.isArray(raw.scopeViolations) ? raw.scopeViolations.slice(0, 40) : [];
  const scopeViolationsTotal =
    Number.isInteger(raw.scopeViolationsTotal) && raw.scopeViolationsTotal >= 0
      ? raw.scopeViolationsTotal
      : Number.isInteger(raw.scopeViolationsCount) && raw.scopeViolationsCount >= 0
        ? raw.scopeViolationsCount
        : scopeViolations.length;
  return {
    jobId: raw.jobId,
    hubVersion: typeof raw.hubVersion === "string" ? raw.hubVersion : null,
    dataPolicy: raw.dataPolicy ?? null,
    recordVersion: Number.isInteger(raw.recordVersion) ? raw.recordVersion : null,
    requestedModel: typeof raw.requestedModel === "string" ? raw.requestedModel : null,
    runId: typeof raw.runId === "string" ? raw.runId : null,
    generation: Number.isSafeInteger(raw.generation) ? raw.generation : null,
    dispatched: raw.dispatched === true,
    dependsOn: Array.isArray(raw.dependsOn) ? raw.dependsOn : [],
    batchId: typeof raw.batchId === "string" && raw.batchId ? raw.batchId : null,
    stepId: typeof raw.stepId === "string" ? raw.stepId : null,
    queuedAt: typeof raw.queuedAt === "string" ? raw.queuedAt : null,
    deadlineAt: Number.isFinite(raw.deadlineAt) ? raw.deadlineAt : null,
    network: raw.network ?? null,
    continuationPolicy: typeof raw.continuationPolicy === "string" ? raw.continuationPolicy : null,
    continuationScope: raw.continuationScope ?? null,
    executionContract: raw.executionContract ?? null,
    highRisk: raw.highRisk === true,
    controllerReviewable: raw.controllerReviewable === true,
    candidate: raw.candidate ?? null,
    targetCheck: raw.targetCheck ?? null,
    scopeRecovery: raw.scopeRecovery ?? null,
    continuedFrom: typeof raw.continuedFrom === "string" ? raw.continuedFrom : null,
    timings: raw.timings ?? null,
    phase: typeof raw.phase === "string" ? raw.phase : null,
    strictVerification: raw.strictVerification === true,
    scopePolicy: raw.scopePolicy ?? null,
    failureKind: typeof raw.failureKind === "string" ? raw.failureKind : undefined,
    environment: raw.environment && typeof raw.environment === "object" ? raw.environment : undefined,
    verifyOnly: raw.verifyOnly === true,
    delivery: raw.delivery && typeof raw.delivery === "object" ? raw.delivery : null,
    verificationMode: typeof raw.verificationMode === "string" ? raw.verificationMode : undefined,
    attempts: Array.isArray(raw.attempts) ? raw.attempts.slice(0, 3)
      .filter(a => a && typeof a.model === "string" && typeof a.route === "string")
      .map(({ start, end, model, route, status, tokens, effort, reason, usage, ledgerId, estimate, estimatedCostUsd }) =>
        ({ start, end, model, route, status, tokens, effort, reason, usage, ledgerId, estimate, estimatedCostUsd })) : undefined,
    outputSnapshot: typeof raw.outputSnapshot === "string" ? raw.outputSnapshot : null,
    snapshotSources: Array.isArray(raw.snapshotSources) ? raw.snapshotSources.slice(0, 12) : [],
    seedTree: typeof raw.seedTree === "string" ? raw.seedTree : null,
    observedConversationId: typeof raw.observedConversationId === "string" ? raw.observedConversationId : null,
    scopeSource: raw.scopeSource || (raw.conversationId ? "host" : "unknown"),
    kind: typeof raw.kind === "string" ? raw.kind : "delegate",
    status: typeof raw.status === "string" ? raw.status : "failed",
    ok: raw.ok === true,
    ownerPid: Number.isSafeInteger(raw.ownerPid) ? raw.ownerPid : null,
    ownerInstanceId: typeof raw.ownerInstanceId === "string" && raw.ownerInstanceId ? raw.ownerInstanceId : null,
    conversationId: typeof raw.conversationId === "string" && raw.conversationId ? raw.conversationId : null,
    sessionKey: typeof raw.sessionKey === "string" && raw.sessionKey ? raw.sessionKey : null,
    threadId: typeof raw.threadId === "string" && raw.threadId ? raw.threadId : null,
    model: typeof raw.model === "string" ? raw.model : null,
    route: typeof raw.route === "string" && raw.route ? raw.route : null,
    mode: typeof raw.mode === "string" && raw.mode ? raw.mode : null,
    routeReason: typeof raw.routeReason === "string" && raw.routeReason ? raw.routeReason : null,
    routeEstimate: raw.routeEstimate && typeof raw.routeEstimate === "object" ? raw.routeEstimate : null,
    quotaUsage: raw.quotaUsage && typeof raw.quotaUsage === "object" ? raw.quotaUsage : null,
    tokenUsage: raw.tokenUsage && typeof raw.tokenUsage === "object" ? raw.tokenUsage : null,
    reasoningEffort: typeof raw.reasoningEffort === "string" ? raw.reasoningEffort : null,
    sandbox: typeof raw.sandbox === "string" ? raw.sandbox : "read-only",
    cwd: typeof raw.cwd === "string" ? raw.cwd : null,
    repoRoot: typeof raw.repoRoot === "string" && raw.repoRoot ? raw.repoRoot : null,
    worktreePath: typeof raw.worktreePath === "string" && raw.worktreePath ? raw.worktreePath : null,
    originRepoRoot: typeof raw.originRepoRoot === "string" && raw.originRepoRoot ? raw.originRepoRoot : null,
    originCwd: typeof raw.originCwd === "string" && raw.originCwd ? raw.originCwd : null,
    worktreeBase: typeof raw.worktreeBase === "string" && raw.worktreeBase ? raw.worktreeBase : null,
    upstreamJobIds: Array.isArray(raw.upstreamJobIds) ? raw.upstreamJobIds.slice(0, 16) : [],
    startedAt: typeof raw.startedAt === "string" ? raw.startedAt : new Date().toISOString(),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    finishedAt: typeof raw.finishedAt === "string" ? raw.finishedAt : null,
    durationMs: typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) ? raw.durationMs : null,
    diffStat: typeof raw.diffStat === "string" ? raw.diffStat.slice(0, 4_000) : "",
    changedFiles: Array.isArray(raw.changedFiles) ? raw.changedFiles.slice(0, 80) : [],
    preset: typeof raw.preset === "string" && raw.preset ? raw.preset : "default",
    estimatedCostUsd:
      typeof raw.estimatedCostUsd === "number" && Number.isFinite(raw.estimatedCostUsd)
        ? raw.estimatedCostUsd
        : null,
    scopeViolations,
    scopeViolationsTotal,
    scopeViolationsCount: scopeViolationsTotal,
    verificationSignal:
      raw.verificationSignal && typeof raw.verificationSignal === "object" ? raw.verificationSignal : null,
    prompt: typeof raw.prompt === "string" && raw.prompt ? raw.prompt.slice(0, 16_000) : null,
    error: typeof raw.error === "string" && raw.error ? raw.error.slice(0, 1_200) : null,
    liveThinkingSummary:
      typeof raw.liveThinkingSummary === "string" && raw.liveThinkingSummary
        ? raw.liveThinkingSummary.slice(0, 1_200)
        : null,
    trace,
  };
}

function sanitizePersistedSession(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.threadId !== "string" || !raw.threadId.trim()) return null;
  return {
    sessionKey: typeof raw.sessionKey === "string" && raw.sessionKey ? raw.sessionKey : null,
    threadId: raw.threadId.trim(),
    cwd: typeof raw.cwd === "string" ? raw.cwd : "",
    model: typeof raw.model === "string" && raw.model ? raw.model : null,
    route: typeof raw.route === "string" && raw.route ? raw.route : null,
    requestedModel: typeof raw.requestedModel === "string" ? raw.requestedModel : null,
    dataPolicy: raw.dataPolicy ?? null,
    requestedRoute: typeof raw.requestedRoute === "string" ? raw.requestedRoute : null,
    routeReason: typeof raw.routeReason === "string" ? raw.routeReason : null,
    sandbox: typeof raw.sandbox === "string" ? raw.sandbox : "read-only",
    lastUsedAt: typeof raw.lastUsedAt === "string" ? raw.lastUsedAt : new Date().toISOString(),
    used: typeof raw.used === "number" && Number.isFinite(raw.used) ? raw.used : null,
    contextWindow: typeof raw.contextWindow === "number" && Number.isFinite(raw.contextWindow) ? raw.contextWindow : null,
    conversationId: typeof raw.conversationId === "string" && raw.conversationId ? raw.conversationId : null,
    worktreePath: typeof raw.worktreePath === "string" && raw.worktreePath ? raw.worktreePath : null,
    originRepoRoot: typeof raw.originRepoRoot === "string" && raw.originRepoRoot ? raw.originRepoRoot : null,
    originCwd: typeof raw.originCwd === "string" && raw.originCwd ? raw.originCwd : null,
    worktreeBase: typeof raw.worktreeBase === "string" && raw.worktreeBase ? raw.worktreeBase : null,
    worktreeCleaned: Boolean(raw.worktreeCleaned),
  };
}

// Track initialized schema paths so subsequent short-lived connections skip DDL while never holding NTFS handles open
const INITIALIZED_DB_PATHS = new Set();

const COORDINATOR_SCHEMA_SQL = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  BEGIN IMMEDIATE;

  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS jobs (
    job_id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    route TEXT,
    owner_pid INTEGER,
    owner_instance_id TEXT,
    worktree_path TEXT,
    updated_at_ms INTEGER NOT NULL,
    data_json TEXT NOT NULL,
    result_json TEXT,
    result_claimed INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_jobs_updated ON jobs(updated_at_ms DESC);
  CREATE INDEX IF NOT EXISTS idx_jobs_status_route ON jobs(status, route);

  CREATE TABLE IF NOT EXISTS result_pages (
    job_id TEXT PRIMARY KEY, cursor INTEGER NOT NULL, total INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    thread_id TEXT PRIMARY KEY,
    session_key TEXT,
    conversation_id TEXT,
    worktree_path TEXT,
    updated_at_ms INTEGER NOT NULL,
    data_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_key ON sessions(session_key);

  CREATE TABLE IF NOT EXISTS direct_sessions (
    session_key TEXT PRIMARY KEY,
    conversation_id TEXT,
    cwd TEXT,
    model TEXT,
    updated_at_ms INTEGER NOT NULL,
    data_json TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS strata_runtime (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    data_json TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS scope_audits (
    job_id TEXT PRIMARY KEY,
    data_json TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS prune_scope_audit AFTER DELETE ON jobs
  BEGIN
    DELETE FROM scope_audits WHERE job_id = OLD.job_id;
  END;

  CREATE TABLE IF NOT EXISTS job_artifacts (
    job_id TEXT PRIMARY KEY,
    conversation_id TEXT,
    created_at_ms INTEGER NOT NULL,
    data_json TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS worktree_integrations (
    worktree_key TEXT PRIMARY KEY,
    job_id TEXT,
    session_key TEXT,
    integrated_at TEXT NOT NULL,
    data_json TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS pruned_jobs (
    job_id TEXT PRIMARY KEY,
    pruned_at_ms INTEGER NOT NULL
  );
  ${runSchema}
  COMMIT;
`;

function withCoordinatorDb(dbPath, fn) {
  const existed = fs.existsSync(dbPath);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    if (!existed || !INITIALIZED_DB_PATHS.has(dbPath)) {
      // Concurrent first opens can collide at the journal-mode switch before
      // busy_timeout becomes effective. Only retry the idempotent schema transaction.
      const until = Date.now() + 5000;
      for (;;) {
        try {
          db.exec(COORDINATOR_SCHEMA_SQL);
          INITIALIZED_DB_PATHS.add(dbPath);
          break;
        } catch (error) {
          try { db.exec("ROLLBACK"); } catch {}
          if (![5, 6].includes(error.errcode & 255) || Date.now() >= until) throw error;
          sleepSync(25);
        }
      }
    }
    const tx = (txFn) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const res = txFn();
        db.exec("COMMIT");
        return res;
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {}
        throw err;
      }
    };
    return fn(db, tx);
  } finally {
    try {
      db.close();
    } catch {}
  }
}

const UPSERT_JOB_SQL = `
  INSERT INTO jobs (job_id, status, route, owner_pid, owner_instance_id, worktree_path, updated_at_ms, data_json, result_json, result_claimed)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, (SELECT result_json FROM jobs WHERE job_id = ?)), COALESCE((SELECT result_claimed FROM jobs WHERE job_id = ?), 0))
  ON CONFLICT(job_id) DO UPDATE SET
    status = excluded.status,
    route = excluded.route,
    owner_pid = excluded.owner_pid,
    owner_instance_id = excluded.owner_instance_id,
    worktree_path = excluded.worktree_path,
    updated_at_ms = excluded.updated_at_ms,
    data_json = excluded.data_json,
    result_json = COALESCE(jobs.result_json, excluded.result_json)
`;

export function createStateStore({ dataDir }) {
  const rootDir = path.resolve(dataDir);
  const dbPath = path.join(rootDir, "hub-state.sqlite");
  const signalsDir = path.join(rootDir, "signals");
  const worktreesDir = path.join(rootDir, "worktrees");
  const controlsDir = path.join(rootDir, "controls");
  const repoLocksDir = path.join(rootDir, "repo-locks");
  const legacySessionsFile = path.join(rootDir, "sessions.json");
  const legacyJobsFile = path.join(rootDir, "jobs.json");

  fs.mkdirSync(signalsDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });
  fs.mkdirSync(controlsDir, { recursive: true });
  fs.mkdirSync(repoLocksDir, { recursive: true });

  let lastSignalSweepAt = -Infinity;
  let lastPruneAt = -Infinity;

  // One-time import of pre-existing jobs.json / sessions.json if present on disk
  const migrateLegacyIfNeeded = () => {
    if (!fs.existsSync(legacySessionsFile) && !fs.existsSync(legacyJobsFile)) return;
    try {
      withCoordinatorDb(dbPath, (db, tx) => {
        const stmtGetMeta = db.prepare("SELECT value FROM meta WHERE key = ?");
        if (stmtGetMeta.get("migrated_v31")) return;
        tx(() => {
          if (stmtGetMeta.get("migrated_v31")) return;
          if (fs.existsSync(legacySessionsFile)) {
            const rawSessions = readJsonSafe(legacySessionsFile, []);
            if (Array.isArray(rawSessions)) {
              const stmtInsertSession = db.prepare(
                "INSERT OR REPLACE INTO sessions(thread_id, session_key, conversation_id, worktree_path, updated_at_ms, data_json) VALUES (?, ?, ?, ?, ?, ?)"
              );
              for (const raw of rawSessions) {
                const s = sanitizePersistedSession(raw);
                if (!s) continue;
                const ts = Date.parse(s.lastUsedAt) || Date.now();
                stmtInsertSession.run(s.threadId, s.sessionKey, s.conversationId, s.worktreePath, ts, JSON.stringify(s));
              }
            }
          }
          if (fs.existsSync(legacyJobsFile)) {
            const rawJobs = readJsonSafe(legacyJobsFile, []);
            if (Array.isArray(rawJobs)) {
              const stmtUpsertJob = db.prepare(UPSERT_JOB_SQL);
              for (const raw of rawJobs) {
                const j = sanitizePersistedJob(raw);
                if (!j) continue;
                const ts = Date.parse(j.updatedAt || j.startedAt) || Date.now();
                stmtUpsertJob.run(
                  j.jobId,
                  j.status,
                  j.route,
                  j.ownerPid,
                  j.ownerInstanceId,
                  j.worktreePath,
                  ts,
                  JSON.stringify(j),
                  null,
                  j.jobId,
                  j.jobId
                );
              }
            }
          }
          db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run("migrated_v31", new Date().toISOString());
        });
      });
    } catch {}
  };
  migrateLegacyIfNeeded();

  const signalPathFor = (jobId) => {
    if (!isSafeArtifactId(jobId)) {
      throw new Error(`subagent-hub: invalid jobId for signal file: ${String(jobId)}`);
    }
    return path.join(signalsDir, `${jobId}.json`);
  };

  const sweepCompletionSignals = () => {
    const now = Date.now();
    if (now - lastSignalSweepAt < SIGNAL_SWEEP_INTERVAL_MS) return;
    lastSignalSweepAt = now;
    try {
      for (const name of fs.readdirSync(signalsDir)) {
        if (!name.endsWith(".json") || !isSafeArtifactId(name.slice(0, -5))) continue;
        const file = path.join(signalsDir, name);
        try {
          const stat = fs.lstatSync(file);
          if (stat.isFile() && now - stat.mtimeMs >= COMPLETION_SIGNAL_TTL_MS) fs.unlinkSync(file);
        } catch {}
      }
    } catch {}
  };

  const writeCompletionSignal = (record) => {
    if (!record || !isSafeArtifactId(record.jobId)) return;
    const isCompleted = record.status === "completed";
    const payload = {
      jobId: record.jobId,
      ...(record.batchId ? { batchId: record.batchId } : {}),
      kind: record.kind ?? "delegate",
      status: record.status,
      ok: isCompleted ? Boolean(record.ok) : false,
      ...(record.sessionKey ? { sessionKey: record.sessionKey } : {}),
      ...(record.threadId ? { threadId: record.threadId } : {}),
      ...(record.worktreePath ? { worktreePath: record.worktreePath } : {}),
      finishedAt: record.finishedAt ?? new Date().toISOString(),
      durationMs: record.durationMs ?? null,
      diffStat: (record.diffStat ?? "").slice(0, 4_000),
      traceCount: Array.isArray(record.trace) ? record.trace.length : 0,
      error: record.error ? String(record.error).slice(0, 1_200) : null,
    };
    writeJsonAtomic(signalPathFor(record.jobId), payload);
    sweepCompletionSignals();
  };

  const loadSessionsFromDb = (db) => {
    const rows = db.prepare("SELECT data_json FROM sessions ORDER BY updated_at_ms ASC").all();
    const out = [];
    for (const row of rows) {
      try {
        const clean = sanitizePersistedSession(JSON.parse(row.data_json));
        if (clean) out.push(clean);
      } catch {}
    }
    return out;
  };

  const loadSessions = () => {
    if (!fs.existsSync(dbPath)) return [];
    return withCoordinatorDb(dbPath, (db) => loadSessionsFromDb(db));
  };

  const saveSessions = (records) => {
    const clean = (Array.isArray(records) ? records : []).map(sanitizePersistedSession).filter(Boolean);
    withCoordinatorDb(dbPath, (db, tx) => {
      const stmtClear = db.prepare("DELETE FROM sessions");
      const stmtInsert = db.prepare(
        "INSERT OR REPLACE INTO sessions(thread_id, session_key, conversation_id, worktree_path, updated_at_ms, data_json) VALUES (?, ?, ?, ?, ?, ?)"
      );
      tx(() => {
        stmtClear.run();
        for (const s of clean) {
          const ts = Date.parse(s.lastUsedAt) || Date.now();
          stmtInsert.run(s.threadId, s.sessionKey, s.conversationId, s.worktreePath, ts, JSON.stringify(s));
        }
      });
    });
    return clean;
  };

  const mutateSessions = (mutator) => {
    return withCoordinatorDb(dbPath, (db, tx) => {
      const stmtClear = db.prepare("DELETE FROM sessions");
      const stmtInsert = db.prepare(
        "INSERT OR REPLACE INTO sessions(thread_id, session_key, conversation_id, worktree_path, updated_at_ms, data_json) VALUES (?, ?, ?, ?, ?, ?)"
      );
      return tx(() => {
        const current = loadSessionsFromDb(db);
        const next = mutator(current);
        const clean = (Array.isArray(next) ? next : current).map(sanitizePersistedSession).filter(Boolean);
        stmtClear.run();
        for (const s of clean) {
          const ts = Date.parse(s.lastUsedAt) || Date.now();
          stmtInsert.run(s.threadId, s.sessionKey, s.conversationId, s.worktreePath, ts, JSON.stringify(s));
        }
        return clean;
      });
    });
  };

  const pruneJobsInDb = (db, force = false) => {
    const now = Date.now();
    if (!force && now - lastPruneAt < 15_000) return;
    lastPruneAt = now;
    const rows = db.prepare("SELECT job_id, data_json, result_claimed, result_json IS NOT NULL AS has_result FROM jobs ORDER BY updated_at_ms DESC").all();
    if (rows.length <= MAX_HISTORY_JOBS) return;
    const pinned = new Set(db.prepare("SELECT DISTINCT job_id FROM run_refs").all().map(r => r.job_id));
    const removeJob = db.prepare("DELETE FROM jobs WHERE job_id = ?");
    const removeCursor = db.prepare("DELETE FROM result_pages WHERE job_id = ?");
    const deleteJob = id => { removeCursor.run(id); removeJob.run(id); };
    const stmtRecordPruned = db.prepare("INSERT OR REPLACE INTO pruned_jobs(job_id, pruned_at_ms) VALUES (?, ?)");
    const stmtUpsert = db.prepare(UPSERT_JOB_SQL);
    let terminalKept = 0;
    for (const row of rows) {
      let item;
      try {
        item = sanitizePersistedJob(JSON.parse(row.data_json));
      } catch {
        deleteJob(row.job_id);
        stmtRecordPruned.run(row.job_id, now);
        continue;
      }
      if (!item) {
        deleteJob(row.job_id);
        stmtRecordPruned.run(row.job_id, now);
        continue;
      }
      const keepActive = item.status === "running" && isOwnerAlive(item.ownerPid, item.ownerInstanceId);
      if (keepActive || pinned.has(item.jobId)) continue;

      let hasLiveWorktree = Boolean(item.worktreePath);
      if (hasLiveWorktree && !fs.existsSync(item.worktreePath)) {
        item.worktreePath = null;
        hasLiveWorktree = false;
        const ts = Date.parse(item.updatedAt || item.startedAt) || now;
        stmtUpsert.run(
          item.jobId,
          item.status,
          item.route,
          item.ownerPid,
          item.ownerInstanceId,
          null,
          ts,
          JSON.stringify(item),
          null,
          item.jobId,
          item.jobId
        );
      }
      if (hasLiveWorktree) continue;
      if (terminalKept < MAX_HISTORY_JOBS) {
        terminalKept += 1;
        continue;
      }
      const age = now - (Date.parse(item.finishedAt || item.updatedAt) || 0);
      if (row.has_result && age < (row.result_claimed ? COMPLETION_SIGNAL_TTL_MS : RESULT_RETENTION_MS)) continue;
      deleteJob(item.jobId);
      stmtRecordPruned.run(item.jobId, now);
    }
    db.prepare(
      "DELETE FROM pruned_jobs WHERE job_id NOT IN (SELECT job_id FROM pruned_jobs ORDER BY pruned_at_ms DESC LIMIT 2000)"
    ).run();
  };

  const loadJobs = () => {
    const byId = new Map();
    const prunedIds = new Set();
    if (fs.existsSync(dbPath)) {
      withCoordinatorDb(dbPath, (db) => {
        const rows = db.prepare("SELECT job_id, data_json, result_json IS NOT NULL AND result_claimed = 0 AS unclaimed, cursor, total FROM jobs LEFT JOIN result_pages USING(job_id) ORDER BY updated_at_ms DESC").all();
        for (const row of rows) {
          try {
            const clean = sanitizePersistedJob(JSON.parse(row.data_json));
            if (clean) byId.set(clean.jobId, { ...clean, unclaimed: Boolean(row.unclaimed),
              ...(row.cursor < row.total ? { unread: { remainingChars: row.total - row.cursor,
                readWith: { jobId: clean.jobId, resultOffset: row.cursor } } } : {}) });
          } catch {}
        }
        for (const pRow of db.prepare("SELECT job_id FROM pruned_jobs").all()) {
          prunedIds.add(pRow.job_id);
        }
      });
    }
    // Merge any external/test-seeded jobs.json rows not yet in SQLite and not already pruned
    if (fs.existsSync(legacyJobsFile)) {
      const legacy = readJsonSafe(legacyJobsFile, []);
      if (Array.isArray(legacy)) {
        for (const raw of legacy) {
          const clean = sanitizePersistedJob(raw);
          if (clean && !byId.has(clean.jobId) && !prunedIds.has(clean.jobId)) {
            byId.set(clean.jobId, clean);
          }
        }
      }
    }
    return [...byId.values()].sort(
      (a, b) => (Date.parse(b.updatedAt || b.startedAt) || 0) - (Date.parse(a.updatedAt || a.startedAt) || 0)
    );
  };

  const getJob = (jobId) => {
    if (!isSafeArtifactId(jobId)) return null;
    let wasPruned = false;
    if (fs.existsSync(dbPath)) {
      const outcome = withCoordinatorDb(dbPath, (db) => {
        const row = db.prepare("SELECT job_id, data_json FROM jobs WHERE job_id = ?").get(jobId);
        if (row) return { row, pruned: false };
        const pRow = db.prepare("SELECT job_id FROM pruned_jobs WHERE job_id = ?").get(jobId);
        return { row: null, pruned: Boolean(pRow) };
      });
      if (outcome.row) {
        try {
          return sanitizePersistedJob(JSON.parse(outcome.row.data_json));
        } catch {}
      }
      wasPruned = outcome.pruned;
    }
    if (!wasPruned && fs.existsSync(legacyJobsFile)) {
      const legacy = readJsonSafe(legacyJobsFile, []);
      if (Array.isArray(legacy)) {
        const found = legacy.find((j) => j && j.jobId === jobId);
        if (found) return sanitizePersistedJob(found);
      }
    }
    return null;
  };

  const wasPruned = (jobId) => fs.existsSync(dbPath) && withCoordinatorDb(dbPath, (db) =>
    Boolean(db.prepare("SELECT 1 FROM pruned_jobs WHERE job_id = ?").get(jobId))
  );

  const upsertJob = (jobRecord, { emitSignal = false, resultPayload = undefined, scopeAudit } = {}) => {
    const clean = sanitizePersistedJob(jobRecord);
    if (!clean) return null;
    const ts = Date.parse(clean.updatedAt || clean.startedAt) || Date.now();
    const encodedResult = resultPayload == null ? null : JSON.stringify(resultPayload);
    withCoordinatorDb(dbPath, (db, tx) => {
      const stmtUpsert = db.prepare(UPSERT_JOB_SQL);
      const stmtClearPruned = db.prepare("DELETE FROM pruned_jobs WHERE job_id = ?");
      tx(() => {
        updateStep(db, clean);
        stmtClearPruned.run(clean.jobId);
        stmtUpsert.run(
          clean.jobId,
          clean.status,
          clean.route,
          clean.ownerPid,
          clean.ownerInstanceId,
          clean.worktreePath,
          ts,
          JSON.stringify(clean),
          encodedResult,
          clean.jobId,
          clean.jobId
        );
        if (scopeAudit) {
          db.prepare("INSERT OR REPLACE INTO scope_audits VALUES (?, ?)").run(clean.jobId, JSON.stringify(scopeAudit));
        }
        pruneJobsInDb(db, false);
      });
    });
    if (emitSignal) {
      try {
        writeCompletionSignal(clean);
      } catch (error) {
        process.stderr.write(`[subagent-hub] result saved but completion signal for ${clean.jobId} failed: ${error.message}\n`);
      }
    }
    return clean;
  };

  const saveJobResult = (jobId, resultPayload, { claimed = false } = {}) => {
    if (!isSafeArtifactId(jobId) || !resultPayload) return false;
    const encoded = JSON.stringify(resultPayload);
    withCoordinatorDb(dbPath, (db) => {
      db.prepare("UPDATE jobs SET result_json = COALESCE(result_json, ?), result_claimed = MAX(result_claimed, ?) WHERE job_id = ?").run(encoded, claimed ? 1 : 0, jobId);
    });
    return true;
  };

  const getPersistedJobResult = (jobId, { claim = false } = {}) => {
    if (!isSafeArtifactId(jobId) || !fs.existsSync(dbPath)) return null;
    return withCoordinatorDb(dbPath, (db, tx) =>
      (claim ? tx : read => read())(() => {
        const row = db
          .prepare("SELECT job_id, data_json, result_json, result_claimed FROM jobs WHERE job_id = ?")
          .get(jobId);
        if (!row || !row.result_json) return null;
        let job = null;
        let result = null;
        try {
          job = sanitizePersistedJob(JSON.parse(row.data_json));
          result = JSON.parse(row.result_json);
        } catch {
          return null;
        }
        const alreadyClaimed = Boolean(row.result_claimed);
        if (claim && !alreadyClaimed) {
          db.prepare("UPDATE jobs SET result_claimed = 1 WHERE job_id = ? AND result_claimed = 0").run(jobId);
        }
        return {
          job,
          result,
          alreadyClaimed,
          paged: row.result_claimed === 2,
        };
      })
    );
  };

  const markPaged = (jobId, offset, end, total) => withCoordinatorDb(dbPath, (db, tx) => tx(() => {
    const saved = db.prepare("UPDATE jobs SET result_claimed = 2 WHERE job_id = ? AND result_claimed > 0 AND result_json IS NOT NULL").run(jobId);
    if (!saved.changes) throw new Error(`Cannot page ${jobId}: result was not durably claimed`);
    // Advance only the contiguous prefix. Skips and replayed pages cannot hide gaps.
    db.prepare("INSERT OR IGNORE INTO result_pages(job_id,cursor,total) VALUES (?,0,?)").run(jobId, total);
    db.prepare("UPDATE result_pages SET cursor = ? WHERE job_id = ? AND cursor >= ? AND cursor < ?").run(end, jobId, offset, end);
    const row = db.prepare("SELECT cursor FROM result_pages WHERE job_id = ?").get(jobId);
    return row.cursor;
  }));

  const patchJobsByPredicate = (predicate, mutator) => {
    if (!fs.existsSync(dbPath)) return [];
    const updated = [];
    withCoordinatorDb(dbPath, (db, tx) => {
      const stmtUpsert = db.prepare(UPSERT_JOB_SQL);
      tx(() => {
        const rows = db.prepare("SELECT job_id, data_json FROM jobs ORDER BY updated_at_ms DESC").all();
        const nowIso = new Date().toISOString();
        const nowMs = Date.now();
        for (const row of rows) {
          let item;
          try {
            item = sanitizePersistedJob(JSON.parse(row.data_json));
          } catch {
            continue;
          }
          if (!item || !predicate(item)) continue;
          mutator(item);
          item.updatedAt = nowIso;
          const clean = sanitizePersistedJob(item);
          if (!clean) continue;
          stmtUpsert.run(
            clean.jobId,
            clean.status,
            clean.route,
            clean.ownerPid,
            clean.ownerInstanceId,
            clean.worktreePath,
            nowMs,
            JSON.stringify(clean),
            null,
            clean.jobId,
            clean.jobId
          );
          updated.push(clean);
        }
        if (updated.length > 0) pruneJobsInDb(db, false);
      });
    });
    return updated;
  };

  const recoverOrphanedJobs = () => {
    if (!fs.existsSync(dbPath)) {
      sweepCompletionSignals();
      return [];
    }
    const recovered = [];
    const signalsToWrite = [];
    withCoordinatorDb(dbPath, (db, tx) => {
      const stmtUpsert = db.prepare(UPSERT_JOB_SQL);
      tx(() => {
        recoverRuns(db, isOwnerAlive);
        const runningRows = db.prepare("SELECT job_id, data_json FROM jobs WHERE status = 'running'").all();
        const now = new Date().toISOString();
        const nowMs = Date.now();
        for (const row of runningRows) {
          let item;
          try {
            item = sanitizePersistedJob(JSON.parse(row.data_json));
          } catch {
            continue;
          }
          if (!item || item.status !== "running") continue;
          if (isOwnerAlive(item.ownerPid, item.ownerInstanceId)) continue;
          const step = item.runId && db.prepare("SELECT state FROM run_steps WHERE run_id=? AND job_id=?")
            .get(item.runId, item.jobId);
          const pending = step && ["queued","waiting_dependencies"].includes(step.state);
          item.status = pending ? "paused" : "interrupted";
          item.ok = false;
          item.finishedAt = now;
          item.updatedAt = now;
          item.error = pending ? "Not dispatched. Resume the paused run " + item.runId :
            "Previous subagent-hub MCP server process exited before job completed.";
          item.trace.push({ ts: now, type: "lifecycle", text: item.error });
          if (item.trace.length > MAX_TRACE_EVENTS) {
            item.trace = item.trace.slice(-MAX_TRACE_EVENTS);
          }
          const interruptedResult = JSON.stringify({
            isError: true,
            content: [{ type: "text", text: `[Job: ${item.jobId} | Status: ${item.status}]\n${item.error}` }],
          });
          stmtUpsert.run(
            item.jobId,
            item.status,
            item.route,
            item.ownerPid,
            item.ownerInstanceId,
            item.worktreePath,
            nowMs,
            JSON.stringify(item),
            interruptedResult,
            item.jobId,
            item.jobId
          );
          recovered.push(item);
          signalsToWrite.push(item);
        }
        pruneJobsInDb(db, true);
        const allRows = db.prepare("SELECT job_id, data_json FROM jobs ORDER BY updated_at_ms DESC").all();
        for (const row of allRows) {
          let item;
          try {
            item = sanitizePersistedJob(JSON.parse(row.data_json));
          } catch {
            continue;
          }
          if (!item || item.status === "running") continue;
          const finishedAt = Date.parse(item.finishedAt ?? item.updatedAt);
          if (Date.now() - finishedAt < COMPLETION_SIGNAL_TTL_MS && !fs.existsSync(signalPathFor(item.jobId))) {
            signalsToWrite.push(item);
          }
        }
      });
    });
    for (const item of signalsToWrite) {
      try {
        writeCompletionSignal(item);
      } catch {}
    }
    sweepCompletionSignals();
    return recovered;
  };

  const getCrossProcessSubscriptionReservation = (excludeJobId = null, sampledAtMs) => {
    if (!fs.existsSync(dbPath)) {
      return { activeJobs: 0, estimated5hPct: 0, estimatedWeeklyPct: 0 };
    }
    let activeJobs = 0;
    let estimated5hPct = 0;
    let estimatedWeeklyPct = 0;
    let pending5hPct = 0;
    let pendingWeeklyPct = 0;
    withCoordinatorDb(dbPath, (db) => {
      const rows = db.prepare(`SELECT owner_pid, owner_instance_id,
        json_extract(data_json, '$.routeEstimate.estimated5hPct') AS five_hour,
        json_extract(data_json, '$.routeEstimate.estimatedWeeklyPct') AS weekly
        FROM jobs WHERE status = 'running' AND route = 'subscription' AND job_id IS NOT ?`).all(excludeJobId);
      for (const row of rows) {
        if (row.owner_pid && !isOwnerAlive(row.owner_pid, row.owner_instance_id)) continue;
        activeJobs += 1;
        estimated5hPct += Number(row.five_hour || 0);
        estimatedWeeklyPct += Number(row.weekly || 0);
      }
      // A peer may still hold a quota snapshot taken before an earlier attempt ended.
      if (Number.isFinite(sampledAtMs)) {
        const pending = db.prepare(`SELECT a.value AS sample FROM jobs j, json_each(j.data_json,'$.attempts') a
          WHERE j.updated_at_ms >= ? AND json_extract(a.value,'$.route')='subscription'
          AND json_extract(a.value,'$.end') > ? AND (j.status!='running' OR j.job_id IS ?
            OR a.key < json_array_length(j.data_json,'$.attempts') - 1)`).all(sampledAtMs, sampledAtMs, excludeJobId);
        for (const row of pending) {
          const estimate = JSON.parse(row.sample).estimate;
          pending5hPct += estimate?.estimated5hPct ?? 0;
          pendingWeeklyPct += estimate?.estimatedWeeklyPct ?? 0;
        }
      }
    });
    return {
      activeJobs,
      ...(pending5hPct ? { pending5hPct, pendingWeeklyPct } : {}),
      estimated5hPct: Math.round((estimated5hPct + pending5hPct) * 10) / 10,
      estimatedWeeklyPct: Math.round((estimatedWeeklyPct + pendingWeeklyPct) * 10) / 10,
    };
  };

  // Direct session persistence (Strata fast-path append-only history across restarts & windows)
  const getDirectSession = (sessionKey) => {
    if (typeof sessionKey !== "string" || !sessionKey.trim() || !fs.existsSync(dbPath)) return null;
    const row = withCoordinatorDb(dbPath, (db) =>
      db.prepare("SELECT data_json FROM direct_sessions WHERE session_key = ?").get(sessionKey.trim())
    );
    if (!row) return null;
    try {
      return JSON.parse(row.data_json);
    } catch {
      return null;
    }
  };

  const upsertDirectSession = (record, { maxSessions = 24, ttlMs = 30 * 60 * 1000 } = {}) => {
    if (!record || typeof record.sessionKey !== "string" || !record.sessionKey.trim()) return null;
    const now = Date.now();
    const clean = {
      sessionKey: record.sessionKey.trim(),
      conversationId: record.conversationId ?? null,
      cwd: record.cwd ?? null,
      model: record.model ?? null,
      lastUsedAt: record.lastUsedAt ?? now,
      dataPolicy: record.dataPolicy ?? null,
      turnCount: Number(record.turnCount || Math.floor((record.messages?.length || 0) / 2)) || 1,
      approxChars: Array.isArray(record.messages)
        ? record.messages.reduce((sum, m) => sum + String(m?.content ?? "").length, 0)
        : 0,
      messages: Array.isArray(record.messages) ? record.messages : [],
    };
    withCoordinatorDb(dbPath, (db, tx) => {
      const stmtUpsert = db.prepare(
        "INSERT OR REPLACE INTO direct_sessions(session_key, conversation_id, cwd, model, updated_at_ms, data_json) VALUES (?, ?, ?, ?, ?, ?)"
      );
      const stmtList = db.prepare("SELECT session_key, updated_at_ms FROM direct_sessions ORDER BY updated_at_ms DESC");
      const stmtDel = db.prepare("DELETE FROM direct_sessions WHERE session_key = ?");
      tx(() => {
        stmtUpsert.run(
          clean.sessionKey,
          clean.conversationId,
          clean.cwd,
          clean.model,
          clean.lastUsedAt,
          JSON.stringify(clean)
        );
        const rows = stmtList.all();
        rows.forEach((r, idx) => {
          if (now - Number(r.updated_at_ms || 0) >= ttlMs || idx >= maxSessions) {
            stmtDel.run(r.session_key);
          }
        });
      });
    });
    return clean;
  };

  const deleteDirectSession = (sessionKey) => {
    if (typeof sessionKey !== "string" || !sessionKey.trim() || !fs.existsSync(dbPath)) return false;
    return withCoordinatorDb(dbPath, (db) => {
      const res = db.prepare("DELETE FROM direct_sessions WHERE session_key = ?").run(sessionKey.trim());
      return Number(res?.changes || 0) > 0;
    });
  };

  const listDirectSessions = ({ ttlMs = 30 * 60 * 1000 } = {}) => {
    if (!fs.existsSync(dbPath)) return [];
    const now = Date.now();
    const out = [];
    withCoordinatorDb(dbPath, (db) => {
      const stmtDel = db.prepare("DELETE FROM direct_sessions WHERE session_key = ?");
      const rows = db.prepare("SELECT session_key, updated_at_ms, data_json FROM direct_sessions ORDER BY updated_at_ms DESC").all();
      for (const row of rows) {
        if (now - Number(row.updated_at_ms || 0) >= ttlMs) {
          try {
            stmtDel.run(row.session_key);
          } catch {}
          continue;
        }
        try {
          const parsed = JSON.parse(row.data_json);
          const { messages: _messages, ...summary } = parsed;
          out.push(summary);
        } catch {}
      }
    });
    return out;
  };

  // Shared cross-process Strata runtime ownership & idle TTL metadata
  const getStrataRuntime = () => {
    if (!fs.existsSync(dbPath)) return null;
    const row = withCoordinatorDb(dbPath, (db) =>
      db.prepare("SELECT data_json FROM strata_runtime WHERE id = 1").get()
    );
    if (!row) return null;
    try {
      return JSON.parse(row.data_json);
    } catch {
      return null;
    }
  };

  const setStrataRuntime = (patch) => {
    return withCoordinatorDb(dbPath, (db, tx) =>
      tx(() => {
        const row = db.prepare("SELECT data_json FROM strata_runtime WHERE id = 1").get();
        let cur = {};
        if (row) {
          try {
            cur = JSON.parse(row.data_json) || {};
          } catch {}
        }
        const next = patch === null ? {} : { ...cur, ...patch, updatedAt: Date.now() };
        db.prepare("INSERT OR REPLACE INTO strata_runtime(id, data_json) VALUES (1, ?)").run(JSON.stringify(next));
        return next;
      })
    );
  };

  // Inter-agent handoff artifacts (`upstreamJobIds`)
  const saveJobArtifact = (artifact) => {
    if (!artifact || !isSafeArtifactId(artifact.jobId)) return null;
    const now = Date.now();
    const payload = {
      jobId: artifact.jobId,
      conversationId: artifact.conversationId ?? null,
      kind: artifact.kind ?? "delegate",
      model: artifact.model ?? null,
      route: artifact.route ?? null,
      cwd: artifact.cwd ?? null,
      worktreePath: artifact.worktreePath ?? null,
      worktreeBase: artifact.worktreeBase ?? null,
      diffStat: typeof artifact.diffStat === "string" ? artifact.diffStat : "",
      changedFiles: Array.isArray(artifact.changedFiles) ? artifact.changedFiles : [],
      dataPolicy: artifact.dataPolicy ?? null,
      finalMessage: typeof artifact.finalMessage === "string" ? artifact.finalMessage : "",
      complete: artifact.complete !== false,
      usableAsInput: artifact.usableAsInput !== false,
      outputChars: String(artifact.finalMessage ?? "").length,
      changedFilesTotal: artifact.changedFilesTotal ?? artifact.changedFiles?.length ?? 0,
      sha256:
        artifact.sha256 ||
        createHash("sha256")
          .update(String(artifact.finalMessage ?? "") + "\0" + String(artifact.diffStat ?? "") + "\0" + JSON.stringify(artifact.changedFiles ?? []), "utf8")
          .digest("hex"),
      verificationSignal: artifact.verificationSignal ?? null,
      scopeViolationsTotal: Number(artifact.scopeViolationsTotal || 0),
      createdAt: new Date(now).toISOString(),
    };
    withCoordinatorDb(dbPath, (db, tx) => {
      tx(() => {
        db.prepare("INSERT OR REPLACE INTO job_artifacts(job_id, conversation_id, created_at_ms, data_json) VALUES (?, ?, ?, ?)").run(
          payload.jobId,
          payload.conversationId,
          now,
          JSON.stringify(payload)
        );
        db.prepare(
          "DELETE FROM job_artifacts WHERE created_at_ms < ? AND job_id NOT IN (SELECT job_id FROM jobs) AND job_id NOT IN (SELECT job_id FROM run_refs) AND job_id NOT IN (SELECT job_id FROM job_artifacts ORDER BY created_at_ms DESC LIMIT 80)"
        ).run(now - RESULT_RETENTION_MS);
      });
    });
    return payload;
  };

  const getJobArtifact = (jobId) => {
    if (!isSafeArtifactId(jobId) || !fs.existsSync(dbPath)) return null;
    const row = withCoordinatorDb(dbPath, (db) =>
      db.prepare("SELECT data_json FROM job_artifacts WHERE job_id = ?").get(jobId)
    );
    if (!row) return null;
    try {
      return JSON.parse(row.data_json);
    } catch {
      return null;
    }
  };

  const loadJobArtifacts = (jobIds) => {
    const map = new Map();
    if (!fs.existsSync(dbPath) || jobIds?.length === 0) return map;
    withCoordinatorDb(dbPath, (db) => {
      const rows = jobIds
        ? db.prepare("SELECT job_id, data_json FROM job_artifacts WHERE job_id IN (SELECT value FROM json_each(?))").all(JSON.stringify(jobIds))
        : db.prepare("SELECT job_id, data_json FROM job_artifacts").all();
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.data_json);
          if (parsed && typeof parsed === "object" && row.job_id) map.set(row.job_id, parsed);
        } catch {}
      }
    });
    return map;
  };

  const loadJobResults = (jobIds) => {
    const map = new Map();
    if (!fs.existsSync(dbPath) || jobIds?.length === 0) return map;
    withCoordinatorDb(dbPath, (db) => {
      const rows = jobIds
        ? db.prepare("SELECT job_id, result_json FROM jobs WHERE result_json IS NOT NULL AND job_id IN (SELECT value FROM json_each(?))").all(JSON.stringify(jobIds))
        : db.prepare("SELECT job_id, result_json FROM jobs WHERE result_json IS NOT NULL").all();
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.result_json);
          if (parsed && typeof parsed === "object" && row.job_id) map.set(row.job_id, parsed);
        } catch {}
      }
    });
    return map;
  };

  // Worktree integration receipts (protects unintegrated detached commits against accidental cleanup)
  const recordWorktreeIntegration = ({ worktreeKey, worktreePath, operationId = null, jobId = null, sessionKey = null, targetRepoRoot, mode, headCommit, snapshot = null }) => {
    if (!worktreeKey) return null;
    const integratedAt = new Date().toISOString();
    const payload = {
      worktreeKey,
      operationId,
      worktreePath: worktreePath ?? null,
      jobId,
      sessionKey,
      targetRepoRoot: targetRepoRoot ?? null,
      mode: mode ?? "apply",
      headCommit: headCommit ?? null,
      snapshot,
      integratedAt,
    };
    withCoordinatorDb(dbPath, (db) => {
      db.prepare(
        "INSERT OR REPLACE INTO worktree_integrations(worktree_key, job_id, session_key, integrated_at, data_json) VALUES (?, ?, ?, ?, ?)"
      ).run(worktreeKey, jobId, sessionKey, integratedAt, JSON.stringify(payload));
    });
    return payload;
  };

  const getWorktreeIntegration = (worktreeKey) => {
    if (!worktreeKey || !fs.existsSync(dbPath)) return null;
    const row = withCoordinatorDb(dbPath, (db) =>
      db.prepare("SELECT data_json FROM worktree_integrations WHERE worktree_key = ?").get(worktreeKey)
    );
    if (!row) return null;
    try {
      return JSON.parse(row.data_json);
    } catch {
      return null;
    }
  };

  const controlReqPath = (reqId) => {
    if (!isSafeArtifactId(reqId)) throw new Error(`subagent-hub: invalid control reqId: ${String(reqId)}`);
    return path.join(controlsDir, `${reqId}.req.json`);
  };

  const controlAckPath = (reqId) => {
    if (!isSafeArtifactId(reqId)) throw new Error(`subagent-hub: invalid control reqId: ${String(reqId)}`);
    return path.join(controlsDir, `${reqId}.ack.json`);
  };

  const enqueueControlRequest = ({ action, payload = {}, targetPid = null, targetInstanceId = null }) => {
    const reqId = `ctl_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const record = {
      reqId,
      action: String(action || ""),
      payload: payload && typeof payload === "object" ? payload : {},
      targetPid: Number.isSafeInteger(targetPid) ? targetPid : null,
      targetInstanceId: typeof targetInstanceId === "string" && targetInstanceId ? targetInstanceId : null,
      createdAt: new Date().toISOString(),
    };
    writeJsonAtomic(controlReqPath(reqId), record);
    return { reqId, reqPath: controlReqPath(reqId), ackPath: controlAckPath(reqId) };
  };

  const writeControlAck = (reqId, result) => {
    if (!isSafeArtifactId(reqId)) return;
    writeJsonAtomic(controlAckPath(reqId), {
      reqId,
      ...(result && typeof result === "object" ? result : { ok: false, error: "Invalid ack result" }),
      ackedAt: new Date().toISOString(),
      ackedByPid: process.pid,
      ackedByInstanceId: SERVER_INSTANCE_ID,
    });
  };

  const readControlAck = (reqId) => {
    if (!isSafeArtifactId(reqId)) return null;
    const ack = readJsonSafe(controlAckPath(reqId), null);
    return ack && typeof ack === "object" && ack.reqId === reqId ? ack : null;
  };

  const cleanupOldControls = (maxAgeMs = 5 * 60 * 1000) => {
    try {
      const now = Date.now();
      for (const name of fs.readdirSync(controlsDir)) {
        const full = path.join(controlsDir, name);
        try {
          const st = fs.statSync(full);
          if (name.endsWith(".claim")) {
            const claimMatch = /^(.+)\.req\.json\.(\d+)\.claim$/.exec(name);
            const claimPid = claimMatch ? Number(claimMatch[2]) : null;
            if ((claimPid && !isPidAlive(claimPid)) || now - st.mtimeMs > STALE_CONTROL_CLAIM_MS) {
              const req = readJsonSafe(full, null);
              if (req?.reqId && !fs.existsSync(controlAckPath(req.reqId))) {
                writeControlAck(req.reqId, {
                  ok: false,
                  error: "MCP server owning control claim exited before completing request.",
                });
              }
              fs.rmSync(full, { force: true });
              continue;
            }
          }
          if (now - st.mtimeMs > maxAgeMs) fs.rmSync(full, { force: true });
        } catch {}
      }
    } catch {}
  };

  const repoLockPathFor = (repoKey) => {
    const digest = createHash("sha1").update(String(repoKey || "")).digest("hex").slice(0, 24);
    return path.join(repoLocksDir, `${digest}.lock`);
  };

  /**
   * Fail-fast cross-process repository / slot / session write lock keyed by normalized canonical key.
   * Automatically reclaims locks left behind by dead MCP server processes OR empty/corrupted crash files.
   */
  const tryAcquireRepoWriteLock = (repoKey, { jobId = "pending", cwd = "" } = {}) => {
    const lockPath = repoLockPathFor(repoKey);
    const leaseId = randomUUID();
    const writeMeta = (currentJobId) => ({
      pid: process.pid,
      instanceId: SERVER_INSTANCE_ID,
      leaseId,
      jobId: currentJobId,
      repoKey,
      cwd,
      createdAt: Date.now(),
    });
    const tryCreate = () => {
      const payload = JSON.stringify(writeMeta(jobId));
      const tmpPath = `${lockPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      fs.writeFileSync(tmpPath, payload, "utf8");
      try {
        // Atomic hard-link publication: lockPath never exists on disk as a 0-byte file
        fs.linkSync(tmpPath, lockPath);
        return true;
      } catch (err) {
        if (err?.code === "EEXIST") return null;
        if (err?.code === "ENOSYS" || err?.code === "EXDEV" || err?.code === "EPERM") {
          let fd;
          try {
            fd = fs.openSync(lockPath, "wx");
          } catch (wxErr) {
            if (wxErr?.code === "EEXIST") return null;
            throw wxErr;
          }
          try {
            fs.writeFileSync(fd, payload, "utf8");
            fs.closeSync(fd);
            return true;
          } catch (writeErr) {
            try {
              fs.closeSync(fd);
            } catch {}
            try {
              fs.rmSync(lockPath, { force: true });
            } catch {}
            throw writeErr;
          }
        }
        throw err;
      } finally {
        try {
          fs.rmSync(tmpPath, { force: true });
        } catch {}
      }
    };

    const isReclaimableLease = (p) => {
      const cur = readJsonSafe(p, null);
      if (cur && Number.isSafeInteger(cur.pid) && cur.pid > 0) {
        return !isOwnerAlive(cur.pid, cur.instanceId);
      }
      try {
        const st = fs.statSync(p);
        return Date.now() - st.mtimeMs >= UNREADABLE_LEASE_GRACE_MS;
      } catch {
        return false;
      }
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (tryCreate()) {
        let currentJobId = jobId;
        let released = false;
        const ownsLock = (cur) =>
          cur &&
          cur.pid === process.pid &&
          cur.instanceId === SERVER_INSTANCE_ID &&
          cur.leaseId === leaseId &&
          cur.jobId === currentJobId;
        return {
          acquired: true,
          lockPath,
          leaseId,
          updateJobId(nextJobId) {
            if (released || !nextJobId) return;
            try {
              if (!ownsLock(readJsonSafe(lockPath, null))) return;
              writeJsonAtomic(lockPath, writeMeta(nextJobId));
              currentJobId = nextJobId;
            } catch {}
          },
          release() {
            if (released) return;
            released = true;
            try {
              const cur = readJsonSafe(lockPath, null);
              if (ownsLock(cur)) {
                fs.rmSync(lockPath, { force: true });
              }
            } catch {}
          },
        };
      }
      if (isReclaimableLease(lockPath)) {
        withFileLock(`${lockPath}.reaper`, () => {
          if (isReclaimableLease(lockPath)) {
            fs.rmSync(lockPath, { force: true });
          }
        });
        continue;
      }
      const existing = readJsonSafe(lockPath, null);
      return {
        acquired: false,
        holder: existing || { jobId: "unknown", pid: null },
      };
    }
    const existing = readJsonSafe(lockPath, null);
    return { acquired: false, holder: existing || { jobId: "unknown", pid: null } };
  };

  const tryAcquireSessionLock = (sessionScopeKey, meta = {}) =>
    tryAcquireRepoWriteLock(`session:${sessionScopeKey}`, meta);

  const withRoutingLock = async (fn, signal) => {
    const lockPath = path.join(repoLocksDir, "plus-routing.lock");
    fs.mkdirSync(repoLocksDir, { recursive: true });
    const until = Date.now() + LOCK_WAIT_TIMEOUT_MS;
    for (;;) {
      signal?.throwIfAborted();
      const descriptor = tryOpenLock(lockPath);
      if (descriptor !== undefined) {
        try {
          return fn();
        } finally {
          releaseLock(lockPath, descriptor);
        }
      }
      reclaimStaleLock(lockPath);
      if (Date.now() >= until) throw new Error("subagent-hub: timed out acquiring lock plus-routing.lock");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };

  const isRepoWriteLocked = (repoKey) => {
    const lockPath = repoLockPathFor(repoKey);
    if (!fs.existsSync(lockPath)) return false;
    const cur = readJsonSafe(lockPath, null);
    if (cur && Number.isSafeInteger(cur.pid) && cur.pid > 0) {
      return isOwnerAlive(cur.pid, cur.instanceId);
    }
    return false;
  };

  return {
    ...createRunStore(fn => withCoordinatorDb(dbPath, fn), SERVER_INSTANCE_ID),
    dataDir: rootDir,
    dbPath,
    signalsDir,
    worktreesDir,
    controlsDir,
    repoLocksDir,
    signalPathFor,
    controlReqPath,
    controlAckPath,
    enqueueControlRequest,
    writeControlAck,
    readControlAck,
    cleanupOldControls,
    tryAcquireRepoWriteLock,
    tryAcquireSessionLock,
    withRoutingLock,
    wasPruned,
    isRepoWriteLocked,
    loadSessions,
    saveSessions,
    mutateSessions,
    loadJobs,
    getJob,
    // Atomic metadata patch: do not replay a stale status, claim or worktree state.
    recordReceipt(jobId, observed) {
      return withCoordinatorDb(dbPath, db => db.prepare(
        "UPDATE jobs SET data_json = json_set(data_json, '$.observedConversationId', ?) " +
        "WHERE job_id = ? AND json_extract(data_json, '$.conversationId') IS NULL " +
        "AND json_extract(data_json, '$.observedConversationId') IS NULL"
      ).run(observed, jobId).changes);
    },
    upsertJob,
    saveJobResult,
    getPersistedJobResult,
    markPaged,
    patchJobsByPredicate,
    recoverOrphanedJobs,
    writeCompletionSignal,
    getCrossProcessSubscriptionReservation,
    getDirectSession,
    upsertDirectSession,
    deleteDirectSession,
    listDirectSessions,
    getStrataRuntime,
    setStrataRuntime,
    saveJobArtifact,
    getJobArtifact,
    loadJobArtifacts,
    loadJobResults,
    recordWorktreeIntegration,
    getWorktreeIntegration,
  };
}
