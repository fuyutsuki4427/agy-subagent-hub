import { createHash, randomUUID } from "node:crypto";

export const runSchema = `
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, cwd TEXT NOT NULL, version INTEGER NOT NULL,
    request_key TEXT, digest TEXT NOT NULL, plan TEXT, state TEXT NOT NULL,
    lease_pid INTEGER, lease_owner TEXT, created INTEGER, updated INTEGER,
    metadata TEXT NOT NULL, UNIQUE(owner, cwd, version, request_key)
  );
  CREATE TABLE IF NOT EXISTS run_steps (
    run_id TEXT, step_id TEXT, job_id TEXT NOT NULL, generation INTEGER NOT NULL, state TEXT NOT NULL,
    launched INTEGER NOT NULL DEFAULT 0, deadline INTEGER NOT NULL, depends TEXT NOT NULL,
    digest TEXT NOT NULL, history TEXT NOT NULL, PRIMARY KEY(run_id, step_id)
  );
  CREATE INDEX IF NOT EXISTS idx_run_job ON run_steps(job_id);
  CREATE TABLE IF NOT EXISTS run_refs (run_id TEXT, job_id TEXT, PRIMARY KEY(run_id, job_id));
  CREATE INDEX IF NOT EXISTS idx_run_refs_job ON run_refs(job_id);
  CREATE TABLE IF NOT EXISTS integration_ops (
    id TEXT PRIMARY KEY, worktree TEXT NOT NULL, writer TEXT NOT NULL, target TEXT NOT NULL,
    phase TEXT NOT NULL, updated INTEGER NOT NULL, data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_integrations ON integration_ops(worktree, updated);
  INSERT OR IGNORE INTO meta VALUES ('run_schema','1');
`;

export function stableDigest(value) {
  const json = JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
  return createHash("sha256").update(json).digest("hex");
}

function readRun(db, id, includePlan = false) {
  const row = db.prepare(`SELECT id,owner,cwd,version,digest,state,lease_pid,lease_owner,created,updated,metadata
    ${includePlan ? ",plan" : ""} FROM runs WHERE id=?`).get(id);
  if (!row) return null;
  const steps = db.prepare("SELECT * FROM run_steps WHERE run_id=? ORDER BY rowid").all(id).map(step => ({
    id: step.step_id, jobId: step.job_id, generation: step.generation, state: step.state,
    launched: !!step.launched, deadline: step.deadline, dependsOn: JSON.parse(step.depends),
    history: JSON.parse(step.history), digest: step.digest,
  }));
  return { runId: row.id, owner: row.owner, cwd: row.cwd, version: row.version,
    digest: row.digest, state: row.state, leasePid: row.lease_pid, leaseOwner: row.lease_owner,
    created: row.created, updated: row.updated, ...JSON.parse(row.metadata), steps,
    ...(includePlan ? { plan: JSON.parse(row.plan) } : {}) };
}

function finishRun(db, id) {
  const active = db.prepare("SELECT 1 FROM run_steps WHERE run_id=? AND state IN ('running','queued','waiting_dependencies','leased')").get(id);
  if (active) return;
  const failed = db.prepare("SELECT 1 FROM run_steps WHERE run_id=? AND state!='completed'").get(id);
  const row = db.prepare("SELECT metadata FROM runs WHERE id=?").get(id);
  const state = failed ? "blocked" : "completed";
  db.prepare("UPDATE runs SET state=?, lease_pid=NULL, lease_owner=NULL, updated=? WHERE id=?").run(state, Date.now(), id);
  if (!JSON.parse(row.metadata).durable) releaseRefs(db, id);
}

function releaseRefs(db, id) {
  db.prepare("DELETE FROM run_refs WHERE run_id=?").run(id);
  db.prepare("UPDATE runs SET plan=NULL,metadata=json_set(metadata,'$.inputsRetained',json('false')) WHERE id=?").run(id);
}

// Called from the same SQLite transaction that commits the job. A prior generation cannot
// update its replacement or publish a second result after a successful takeover.
export function updateStep(db, job) {
  if (!job.runId || !job.stepId) return;
  const step = db.prepare("SELECT * FROM run_steps WHERE run_id=? AND step_id=?").get(job.runId, job.stepId);
  if (!step || step.generation !== job.generation || step.job_id !== job.jobId)
    throw Error("Obsolete run generation");
  const running = job.status === "running";
  const state = job.status === "interrupted" ? "reconcile" : running ? (job.dispatched ? "running" : step.state) :
    job.status === "completed" && !job.ok ? "failed" : job.status;
  if (!["waiting_dependencies","queued","leased","running"].includes(step.state)) {
    if (state === step.state) return;
    throw Error("Step is already terminal");
  }
  const changed = db.prepare(`UPDATE runs SET updated=? WHERE id=? AND state='running' AND lease_owner=?`)
    .run(Date.now(), job.runId, job.ownerInstanceId);
  if (!changed.changes) throw Error("Run lease lost");
  db.prepare("UPDATE run_steps SET state=?,launched=MAX(launched,?) WHERE run_id=? AND step_id=?")
    .run(state, job.dispatched ? 1 : 0, job.runId, job.stepId);
  if (!running) finishRun(db, job.runId);
}

export function recoverRuns(db, alive) {
  for (const run of db.prepare("SELECT id,lease_pid,lease_owner FROM runs WHERE state='running'").all()) {
    if (alive(run.lease_pid, run.lease_owner)) continue;
    // A started turn may have external effects even when it did not return a result.
    db.prepare(`UPDATE run_steps SET state=CASE WHEN launched=1 OR EXISTS
      (SELECT 1 FROM jobs WHERE job_id=run_steps.job_id AND worktree_path IS NOT NULL)
      THEN 'reconcile' WHEN depends='[]' THEN 'queued' ELSE 'waiting_dependencies' END
      WHERE run_id=? AND state IN ('running','leased')`).run(run.id);
    db.prepare("UPDATE runs SET state='paused',lease_pid=NULL,lease_owner=NULL,updated=? WHERE id=?")
      .run(Date.now(), run.id);
  }
}

export function createRunStore(access, instanceId) {
  const write = fn => access((db, tx) => tx(() => fn(db)));
  const getRun = (id, withPlan = false) => access(db => readRun(db, id, withPlan));
  const listRuns = (limit = 20) => access(db => db.prepare("SELECT id FROM runs ORDER BY updated DESC LIMIT ?")
    .all(limit).map(({ id }) => readRun(db, id)));
  const pin = (db, run, job) => db.prepare("INSERT OR IGNORE INTO run_refs VALUES (?,?)").run(run, job);

  function createRun({ runId, cwd, owner, version, requestKey, digest, plan, metadata, steps }) {
    return write(db => {
      if (requestKey) {
        const prior = db.prepare("SELECT id,digest FROM runs WHERE owner=? AND cwd=? AND version=? AND request_key=?")
          .get(owner, cwd, version, requestKey);
        if (prior) {
          if (prior.digest !== digest) throw Error("Request key conflict. Use a new requirement version.");
          return { duplicate: true, run: readRun(db, prior.id) };
        }
      }
      const now = Date.now();
      db.prepare("DELETE FROM run_steps WHERE run_id IN (SELECT id FROM runs WHERE request_key IS NULL AND plan IS NULL AND updated < ? AND state IN ('completed','blocked','closed'))")
        .run(now - 7 * 86400000);
      db.prepare("DELETE FROM runs WHERE request_key IS NULL AND plan IS NULL AND updated < ? AND state IN ('completed','blocked','closed') AND id NOT IN (SELECT run_id FROM run_steps)")
        .run(now - 7 * 86400000);
      db.prepare("INSERT INTO runs VALUES (?,?,?,?,?,?,?,'running',?,?,?,?,?)")
        .run(runId, owner, cwd, version, requestKey ?? null, digest, plan && JSON.stringify(plan),
          process.pid, instanceId, now, now, JSON.stringify(metadata));
      const add = db.prepare("INSERT INTO run_steps VALUES (?,?,?,1,?,0,?,?,?, '[]')");
      for (const s of steps) {
        add.run(runId, s.id, s.jobId, s.reused ? "completed" : s.dependsOn.length ? "waiting_dependencies" : "queued",
          s.deadline, JSON.stringify(s.dependsOn), s.digest);
        for (const id of [s.jobId, ...s.refs]) pin(db, runId, id);
      }
      finishRun(db, runId);
      return { run: readRun(db, runId) };
    });
  }

  function resumeRun(run, replacements, retry) {
    return write(db => {
      const latest = readRun(db, run.runId);
      if (latest.updated !== run.updated || !["paused", "blocked"].includes(latest.state))
        throw Error("Run is active, closed or changed. Refresh before resuming.");
      db.prepare("UPDATE runs SET state='running',lease_pid=?,lease_owner=?,updated=? WHERE id=?")
        .run(process.pid, instanceId, Date.now(), run.runId);
      for (const s of latest.steps) {
        if (s.state === "completed") continue;
        const completed = replacements.get(s.id);
        if (!completed && !retry.has(s.id)) throw Error("Reconcile step " + s.id + " before resuming");
        const id = completed || randomUUID();
        const state = completed ? "completed" : s.dependsOn.length ? "waiting_dependencies" : "queued";
        db.prepare(`UPDATE run_steps SET generation=generation+1,job_id=?,launched=0,state=?,history=?
          WHERE run_id=? AND step_id=?`).run(id, state, JSON.stringify([...s.history, s.jobId]), run.runId, s.id);
        pin(db, run.runId, id);
      }
      finishRun(db, run.runId);
      return readRun(db, run.runId);
    });
  }

  function claimStep(id, step) {
    write(db => {
      const result = db.prepare(`UPDATE run_steps SET state='leased' WHERE run_id=? AND job_id=? AND generation=?
        AND state IN ('waiting_dependencies','queued') AND EXISTS
        (SELECT 1 FROM runs WHERE id=? AND lease_owner=? AND state='running')`)
        .run(id, step.jobId, step.generation, id, instanceId);
      if (!result.changes) throw Error("Step already claimed or lease lost");
    });
  }

  function closeRun(id, acceptance) {
    return write(db => {
      const run = readRun(db, id);
      if (!run || run.state === "running") throw Error("Wait for running steps before closure");
      if (acceptance && run.state !== "completed") throw Error("Only completed runs can be accepted");
      db.prepare("UPDATE runs SET state='closed',metadata=json_set(metadata,'$.acceptance',?),updated=? WHERE id=?")
        .run(acceptance ?? null, Date.now(), id);
      releaseRefs(db, id);
      return readRun(db, id);
    });
  }

  const recentOperations = () => access(db => db.prepare(
    "SELECT data FROM integration_ops ORDER BY updated DESC LIMIT 100").all().reverse().map(readOperation));
  const readOperation = row => row ? JSON.parse(row.data) : null;
  const getOperation = id => access(db => readOperation(db.prepare("SELECT data FROM integration_ops WHERE id=?").get(id)));
  const lastOperation = key => access(db => readOperation(db.prepare(
    "SELECT data FROM integration_ops WHERE worktree=? ORDER BY updated DESC, rowid DESC LIMIT 1").get(key)));
  function saveOperation(op) {
    write(db => {
      const result = db.prepare(`INSERT INTO integration_ops VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET phase=excluded.phase, updated=excluded.updated, data=excluded.data
        WHERE worktree=excluded.worktree AND writer=excluded.writer AND target=excluded.target
          AND json_extract(data,'$.patch')=json_extract(excluded.data,'$.patch')`)
        .run(op.id, op.key, op.writer, op.root, op.phase, Date.now(), JSON.stringify(op));
      if (!result.changes) throw Error("Operation identifier already used by another integration");
    });
    return op;
  }

  return { createRun, getRun, listRuns, resumeRun, claimStep, closeRun, getOperation, lastOperation, saveOperation, recentOperations };
}
