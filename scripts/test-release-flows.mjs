import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createStateStore } from "./state-store.mjs";
import { normalizeCwdKey } from "./local-path-guard.mjs";
import { orderWriters, writerBlockers } from "./integration-policy.mjs";
import { createVerificationTracker, verificationPassed, requiredCommandKinds } from "./workflow-guards.mjs";
import { reportedTestCount } from "./verification-report.mjs";
import { HUB_VERSION } from "./version.mjs";

const targeted = {
  sandbox: "workspace-write", worktree: true, onViolation: "fail", allowedPaths: ["app.txt"],
  strictVerification: true, verificationMode: "targeted",
  verificationCommands: ["node --test critical.test.cjs", "node --test smoke.test.cjs"],
  deliverables: [{ path: "app.txt", added: "v2" }],
};

// Shared by the upgrade tests. Each case has a private data directory and Git repository.
export async function testReleaseFlows({ test, createMcpClient, mockEnv, git, integrationRoot }) {
  async function fixture(name) {
    const cwd = path.join(integrationRoot, name);
    const dataDir = path.join(integrationRoot, name + "-data");
    fs.mkdirSync(cwd);
    fs.mkdirSync(dataDir);
    const run = (...args) => git(args, { cwd, windowsHide: true, stdio: "pipe", encoding: "utf8" });
    run("init", "-q");
    run("config", "user.name", "Fixture");
    run("config", "user.email", "test@example.invalid");
    fs.writeFileSync(path.join(cwd, "app.txt"), "v1\n");
    fs.writeFileSync(path.join(cwd, "spec.txt"), "v2\n");
    fs.writeFileSync(path.join(cwd, ".gitignore"), "node_modules/\nprivate/\n");
    for (const [file, assertion] of [
      ["critical", 'assert.equal(read("app.txt"), read("spec.txt"))'],
      ["smoke", 'assert.ok(read("app.txt"))'],
    ]) {
      fs.writeFileSync(path.join(cwd, file + ".test.cjs"),
        'const assert = require("node:assert/strict");\n' +
        'const read = p => require("node:fs").readFileSync(p, "utf8").trim();\n' + assertion + ";\n");
    }
    run("add", ".");
    run("commit", "-qm", "base");
    const start = async (overrides = {}) => {
      const client = createMcpClient({ ...mockEnv, SUBAGENT_HUB_DATA_DIR: dataDir, ...overrides }, ["--data-dir", dataDir]);
      await client.call("initialize", { protocolVersion: "2025-06-18" });
      return client;
    };
    return { cwd, dataDir, run, start, store: createStateStore({ dataDir }) };
  }

  await test("Job provenance survives reload, metadata updates and partial result reads across MCP instances", async () => {
    const { cwd, dataDir, start, store } = await fixture("provenance");
    const original = await start();
    const peer = await start({ SUBAGENT_VERBOSE_TOOLS: "1" });
    try {
      const minimal = await original.call("tools/list", {});
      const verbose = await peer.call("tools/list", {});
      assert.equal(minimal.tools.length, 18);
      assert.deepEqual(minimal.tools.map(t => t.name), verbose.tools.map(t => t.name));
      assert.ok(JSON.stringify(minimal.tools).length < JSON.stringify(verbose.tools).length);
      const response = await original.callTool("subagent_scout", { cwd, prompt: "input".repeat(1700), waitMs: 20000 });
      const { jobId, readWith } = JSON.parse(response.content[0].text);
      assert.ok(readWith);
      store.patchJobsByPredicate(j => j.jobId === jobId, j => { j.observedConversationId = "display"; });
      const record = createStateStore({ dataDir }).getJob(jobId);
      assert.equal(record.hubVersion, HUB_VERSION);
      assert.equal(record.recordVersion, 1);
      assert.equal(record.requestedModel, "terra");
      assert.equal(record.observedConversationId, "display");
      assert.equal(record.conversationId, null);
      const next = await peer.callTool("subagent_wait", readWith);
      assert.equal(next.isError, false, next.content[0].text);
      store.upsertJob({ jobId: "legacy", status: "completed", ok: true });
      assert.equal(store.getJob("legacy").hubVersion, null);
      assert.equal(store.getJob("legacy").requestedModel, null);
    } finally {
      await Promise.all([original.close(), peer.close()]);
    }
  });

  await test("Integration rejects unsuccessful, stale, ambiguous and mismatched writers", () => {
    const target = { originRepoRoot: integrationRoot, worktreeBase: "base" };
    const writer = { ...target, kind: "delegate", jobId: "a", status: "completed", ok: true, startedAt: new Date().toISOString() };
    const blocked = rows => writerBlockers(orderWriters(rows), target, "a", "apply").map(b => b.code);
    assert.deepEqual(blocked([writer]), []);
    assert.deepEqual(blocked([]), ["writer_unknown"]);
    for (const status of ["failed", "timed_out", "interrupted", "cancelled", "running", "completed"]) {
      assert.deepEqual(blocked([{ ...writer, status, ok: false }]), ["writer_not_successful"]);
    }
    const later = { ...writer, jobId: "b" };
    assert.ok(blocked([writer, later]).includes("writer_ambiguous"));
    assert.deepEqual(blocked([writer, { ...later, continuedFrom: "a" }]), ["stale_writer"]);
    assert.deepEqual(blocked([{ ...writer, worktreeBase: "another" }]), ["writer_ambiguous"]);
  });

  await test("Four interrupted writer combinations preserve partial edits and cannot apply through either integration mode", async () => {
    const { cwd, run, start, store } = await fixture("interrupted");
    const ids = [];
    const client = await start();
    const head = run("rev-parse", "HEAD");
    const index = run("ls-files", "--stage");
    try {
      for (const strictVerification of [false, true]) {
        for (const manifest of [false, true]) {
          const response = await client.callTool("subagent_delegate", {
            cwd, worktree: true, sandbox: "workspace-write", strictVerification, waitMs: 0,
            prompt: "[PARTIAL_BEFORE_HANG] [SILENT_HANG]", route: "subscription",
            ...(manifest ? { deliverables: [{ path: "app.txt" }] } : {}),
          });
          ids.push(JSON.parse(response.content[0].text).jobId);
        }
      }
      const started = () => ids.every(id => {
        const dir = store.getJob(id)?.worktreePath;
        return dir && fs.readFileSync(path.join(dir, "app.txt"), "utf8") === "partial";
      });
      for (let attempt = 0; attempt < 100 && !started(); attempt++) await new Promise(r => setTimeout(r, 50));
      assert.ok(started());
    } finally { await client.crash(); }
    const peer = await start();
    try {
      for (const jobId of ids) {
        const job = store.getJob(jobId);
        assert.equal(job.status, "interrupted");
        const check = await peer.callTool("subagent_worktree_integrate", { jobId, mode: "check" });
        assert.equal(check.structuredContent?.clean, true, check.content[0].text);
        assert.equal(check.structuredContent.canApply, false);
        assert.ok(check.structuredContent.blockers.some(b => b.code === "writer_not_successful"));
        for (const mode of ["apply", "cherry-pick"]) {
          const rejected = await peer.callTool("subagent_worktree_integrate", { jobId, mode, cleanupAfter: true });
          assert.equal(rejected.isError, true);
          assert.match(rejected.content[0].text, /interrupted/);
        }
        assert.equal(fs.readFileSync(path.join(job.worktreePath, "app.txt"), "utf8"), "partial");
        assert.equal(store.getWorktreeIntegration(normalizeCwdKey(job.worktreePath)), null);
      }
      assert.equal(run("rev-parse", "HEAD"), head);
      assert.equal(run("ls-files", "--stage"), index);
      assert.equal(run("status", "--porcelain"), "");
    } finally { await peer.close(); }
  });

  await test("Targeted verification binds every required test to cwd, attempt, edit and exact arguments", () => {
    const commands = ["node --test A.cjs", "npm run build", "npm test"];
    const tracker = createVerificationTracker({ commands, cwd: integrationRoot });
    tracker.startAttempt();
    const run = (index, extras) => tracker.recordCommandCompletion({ command: commands[index], outcome: "exit=0", ...extras });
    const valid = () => verificationPassed({ verificationMode: "targeted", verificationSignal: tracker.snapshot() });
    assert.throws(() => requiredCommandKinds(["npm test && exit 0"]), /standalone/);
    assert.throws(() => requiredCommandKinds(["npm run build"]), /recognized test/);
    run(0, { command: "node --test a.cjs" });
    run(0, { cwd: path.dirname(integrationRoot) });
    run(1);
    run(2);
    assert.ok(!valid());
    run(0, { itemId: "x" });
    run(0, { itemId: "x" });
    assert.equal(tracker.snapshot().commandsRun, 5);
    assert.ok(valid());
    run(0, { outcome: "exit=1" });
    run(2);
    assert.ok(!valid());
    run(0);
    assert.ok(valid());
    for (const outcome of ["exit=130", "cancelled", "unknown"]) {
      run(0, { outcome });
      run(2);
      assert.ok(!valid());
    }
    run(0, { testCount: reportedTestCount("ℹ tests 0\n") });
    run(2);
    assert.ok(!valid());
    run(0);
    tracker.recordEdit();
    run(2);
    assert.ok(!valid());
    run(0);
    run(1);
    assert.ok(valid());
    tracker.startAttempt();
    assert.ok(!valid());
    assert.equal(verificationPassed({ verificationMode: "targeted", verificationSignal: { lastTestPassed: true } }), false);
  });

  await test("Real Node tests on strict writers reject MIXED, MISSING, RED and LATE before integration", async () => {
    const { cwd, start, store } = await fixture("strict-gates");
    const client = await start();
    const peer = await start();
    try {
      for (const scenario of ["MIXED", "MISSING", "RED", "LATE", "GOOD"]) {
        const task = { ...targeted, prompt: "[CHECK-" + scenario + "]", cwd, waitMs: 20000 };
        const result = await client.callTool("subagent_delegate", task);
        const jobId = result.content[0].text.match(/Job: ([\da-f-]+)/)[1];
        const j = store.getJob(jobId);
        assert.equal(j.ok, scenario === "GOOD", result.content[0].text);
        if (!j.ok) assert.ok(j.continuationPolicy);
        assert.equal(j.verificationSignal.required.length, 2);
        const check = await peer.callTool("subagent_worktree_integrate", { jobId });
        assert.equal(check.structuredContent.canApply, j.ok);
        if (!j.ok) {
          const apply = await peer.callTool("subagent_worktree_integrate", { jobId, mode: "apply" });
          assert.equal(apply.isError, true);
          assert.equal(fs.readFileSync(path.join(cwd, "app.txt"), "utf8"), "v1\n");
        }
      }
    } finally { await Promise.all([client.close(), peer.close()]); }
  });
}
