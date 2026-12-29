import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "timed_out", "interrupted", "expired"]);
const TRANSIENT_FS_ERRORS = new Set(["ENOENT", "EBUSY", "EPERM", "EACCES"]);
const SAFE_JOB_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_SIGNAL_BYTES = 256 * 1024;

function validateJobId(raw) {
  const id = String(raw ?? "").trim();
  if (!SAFE_JOB_ID_RE.test(id)) {
    throw new Error(`Invalid jobId: ${JSON.stringify(raw)}`);
  }
  return id;
}

function readOptions() {
  const { values } = parseArgs({
    options: {
      "data-dir": { type: "string" },
      job: { type: "string" },
      jobs: { type: "string" },
      mode: { type: "string", default: "all" },
      slice: { type: "boolean" },
      timeout: { type: "string", default: "900" },
    },
  });

  const dataDir = values["data-dir"]?.trim();
  const singleJob = values.job;
  const multiJobs = values.jobs;
  const mode = values.mode ?? "all";
  const timeoutSec = Number(values.timeout ?? "900");
  const timeoutMs = timeoutSec * 1000;

  if (!dataDir) {
    throw new Error("--data-dir is required");
  }
  if ((singleJob === undefined) === (multiJobs === undefined)) {
    throw new Error("Specify exactly one of --job <id> or --jobs <id1,id2,...>");
  }
  if (!["any", "all"].includes(mode)) {
    throw new Error(`Invalid --mode "${mode}" (expected "any" or "all")`);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new Error(`Invalid --timeout "${values.timeout}"`);
  }

  const jobIds =
    singleJob !== undefined
      ? [validateJobId(singleJob)]
      : multiJobs
          .split(",")
          .map((part) => validateJobId(part))
          .filter(Boolean);

  if (jobIds.length === 0) {
    throw new Error("At least one jobId is required");
  }
  if (new Set(jobIds).size !== jobIds.length) {
    throw new Error("Duplicate jobId in --jobs");
  }

  return {
    dataDir: path.resolve(dataDir),
    jobIds,
    single: singleJob !== undefined,
    mode,
    timeoutMs, slice: values.slice,
  };
}

function isValidSignalPayload(parsed, expectedJobId) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  if (parsed.jobId !== expectedJobId) return false;
  if (typeof parsed.status !== "string" || !TERMINAL_STATUSES.has(parsed.status)) return false;
  if (typeof parsed.ok !== "boolean") return false;
  if (parsed.status === "completed" && parsed.ok !== true) return false;
  if (parsed.status !== "completed" && parsed.ok !== false) return false;
  if (typeof parsed.finishedAt !== "string" || !Number.isFinite(Date.parse(parsed.finishedAt))) return false;
  return true;
}

function readSignal(signalsDir, jobId) {
  const filePath = path.join(signalsDir, `${jobId}.json`);
  try {
    const stat = fs.statSync(filePath, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size <= 0 || stat.size > MAX_SIGNAL_BYTES) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return isValidSignalPayload(parsed, jobId) ? parsed : null;
  } catch (err) {
    if (err instanceof SyntaxError || TRANSIENT_FS_ERRORS.has(err?.code)) {
      return null;
    }
    throw err;
  }
}

async function waitForSignals({ dataDir, jobIds, single, mode, timeoutMs, slice }) {
  const signalsDir = path.join(dataDir, "signals");
  const watchedNames = new Set(jobIds.map((id) => `${id}.json`));
  // Memoize validated completions so later signal pruning cannot erase already-observed completions
  const observed = new Map();
  const running = new Set();
  const readCoordinator = () => {
    running.clear();
    const dbPath = path.join(dataDir, "hub-state.sqlite");
    if (!fs.existsSync(dbPath)) return;
    let database;
    try {
      database = new DatabaseSync(dbPath, { readOnly: true });
      const job = database.prepare("SELECT status, json_extract(data_json, '$.finishedAt') AS finished, json_extract(data_json, '$.ok') AS ok FROM jobs WHERE job_id=?");
      const pruned = database.prepare("SELECT pruned_at_ms FROM pruned_jobs WHERE job_id=?");
      for (const jobId of jobIds) {
        if (observed.has(jobId)) continue;
        const row = job.get(jobId);
        if (row?.status === "running") running.add(jobId);
        else if (row) {
          const record = { jobId, status: row.status, finishedAt: row.finished, ok: Boolean(row.ok), source: "sqlite" };
          if (isValidSignalPayload(record, jobId)) observed.set(jobId, record);
        } else if (!row) {
          const expired = pruned.get(jobId);
          if (expired) observed.set(jobId, { jobId, status: "expired", ok: false, finishedAt: new Date(expired.pruned_at_ms).toISOString() });
        }
      }
    } catch {
    } finally {
      database?.close();
    }
  };

  const evaluate = (expired = false) => {
    const completed = [];
    const pending = [];
    for (const id of jobIds) {
      let sig = observed.get(id);
      if (!sig) {
        sig = readSignal(signalsDir, id);
        if (sig) observed.set(id, sig);
      }
      if (sig) completed.push(sig);
      else pending.push(id);
    }
    if (single && completed.length > 0) return completed[0];
    if (!single && mode === "all" && pending.length === 0) return { mode, completed, pending };
    if (!single && mode === "any" && completed.length > 0) return { mode, completed, pending };
    if (expired && slice && pending.length && pending.every(id => running.has(id))) {
      return { status: "running", waitSliceEnded: true, mode, completed, pending, next: "subagent_wait" };
    }
    return null;
  };

  const immediate = evaluate();
  if (immediate) return immediate;
  readCoordinator();
  const persisted = evaluate();
  if (persisted) return persisted;

  fs.mkdirSync(signalsDir, { recursive: true });

  return new Promise((resolve, reject) => {
    let watcher;
    let fallbackTimer;
    let deadlineTimer;
    let settled = false;

    const finish = (result, err) => {
      if (settled) return;
      settled = true;
      try {
        watcher?.close();
      } catch {}
      clearInterval(fallbackTimer);
      clearTimeout(deadlineTimer);
      if (err) reject(err);
      else resolve(result);
    };

    const check = (expired = false) => {
      try {
        const res = evaluate(expired);
        if (res || expired) finish(res);
      } catch (err) {
        finish(null, err);
      }
    };

    try {
      watcher = fs.watch(signalsDir, (_eventType, filename) => {
        if (!filename || watchedNames.has(String(filename))) {
          check(false);
        }
      });
      watcher.on("error", () => {
        try {
          watcher?.close();
        } catch {}
      });
    } catch {
      // Fallback interval handles environments where fs.watch is unavailable
    }

    fallbackTimer = setInterval(() => {
      readCoordinator();
      check(false);
    }, 5_000);
    deadlineTimer = setTimeout(() => {
      readCoordinator();
      check(true);
    }, timeoutMs);
    check(false);
  });
}

try {
  const opts = readOptions();
  const outcome = await waitForSignals(opts);
  if (outcome) {
    console.log(JSON.stringify(outcome, null, 2));
  } else {
    console.error(`Timed out waiting for job(s): ${opts.jobIds.join(", ")} after ${Math.round(opts.timeoutMs / 1000)}s. This only ends the wait; work may still be running. Check subagent_wait before retrying.`);
    process.exitCode = 2;
  }
} catch (err) {
  console.error(err?.message || String(err));
  console.error(
    "Usage: node scripts/wait-job.mjs --data-dir <dir> (--job <jobId> | --jobs <id1,id2,...> [--mode any|all]) [--timeout <sec>] [--slice]"
  );
  process.exitCode = 1;
}
