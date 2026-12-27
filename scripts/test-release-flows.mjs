import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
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

  await test("Astra authorization, fresh replacement reservation and restricted handoffs across MCP instances", async () => {
    const { cwd, start, store } = await fixture("route-attempts");
    const env = { CODEX_SUBSCRIPTION_SOL_UPGRADE_TO_ASTRA: "true" };
    const denied = await start({ ...env, CODEX_ASTRA_HIGH_ALLOWED: "false" });
    const approved = await start(env);
    const dispatch = { cwd, model: "sol", prompt: "[MOCK_BLOCK]", autoEscalate: true };
    const idOf = result => result.content[0].text.match(/Job: ([\da-f-]+)/)?.[1];
    try {
      for (const tool of ["subagent_quota", "subagent_review", "subagent_delegate"]) {
        const high = await denied.callTool(tool, { cwd, model: "astra", reasoningEffort: "high", prompt: "approval" });
        assert.match(high.content[0].text, /Astra authorization/);
      }
      const implicit = await denied.callTool("subagent_quota", { cwd, taskType: "complex" });
      assert.equal(implicit.structuredContent.model, "gpt-6.2-sol");
      assert.match(implicit.structuredContent.modelSelection, /kept_sol/);
      const blocked = await denied.callTool("subagent_delegate", dispatch);
      assert.match(blocked.content[0].text, /Astra authorization/);
      assert.equal(store.getJob(idOf(blocked)).attempts.length, 1);
      const asyncJob = await approved.callTool("subagent_delegate", { ...dispatch, waitMs: 0, prompt: "[SLOW] [MOCK_BLOCK]" });
      const { jobId } = JSON.parse(asyncJob.content[0].text);
      for (let i = 0; i < 150 && store.getJob(jobId)?.attempts?.length !== 2; i++) {
        await new Promise(r => setTimeout(r, 50));
      }
      const peer = await denied.callTool("subagent_quota", { cwd, model: "sol", forceRefresh: true });
      assert.equal(peer.structuredContent.quota.inFlight5hPct, 8.4);
      const tight = await start({ ...env, MOCK_PRIMARY_USED: "77" });
      try {
        const concurrent = await tight.callTool("subagent_quota", { cwd, model: "sol", forceRefresh: true });
        assert.equal(concurrent.structuredContent.channel, "relay");
        assert.equal(concurrent.structuredContent.quota.inFlightWeeklyPct, 1.8);
      } finally { await tight.close(); }
      const result = await approved.callTool("subagent_wait", { jobId, waitMs: 20000 });
      assert.equal(result.isError, false, result.content[0].text);
      store.patchJobsByPredicate(j => j.jobId === jobId, j => { j.observedConversationId = "observed"; });
      const attempts = store.getJob(jobId).attempts;
      assert.deepEqual(attempts.map(a => [a.effort, a.estimate.estimated5hPct, a.estimate.estimatedWeeklyPct]),
        [["medium", 5.4, 1.2], ["high", 8.4, 1.8]]);
      assert.ok(attempts.every(a => a.usage.inputTokens > 0 && a.end >= a.start && a.reason));
      const restricted = await denied.callTool("subagent_delegate", { cwd, prompt: "private", dataPolicy: "no-relay" });
      const upstreamJobIds = [jobId, idOf(restricted)];
      assert.equal(store.getJobArtifact(upstreamJobIds[1]).dataPolicy, "no-relay");
      for (const tool of ["subagent_review", "subagent_delegate"]) {
        const refused = await approved.callTool(tool, { cwd, prompt: "review", upstreamJobIds, route: "relay" });
        assert.match(refused.content[0].text, /forbids relay/);
      }
      const local = await denied.callTool("subagent_delegate", { cwd, prompt: "private", dataPolicy: "local-only" });
      assert.match(local.content[0].text, /Local-only/);
      const review = await approved.callTool("subagent_review", { cwd, route: "relay" });
      assert.equal(review.isError, false, review.content[0].text);
      const saved = store.getJob(idOf(review)).attempts[0];
      assert.ok(saved.ledgerId && saved.usage && saved.estimatedCostUsd > 0);
    } finally {
      await Promise.all([approved.close(), denied.close()]);
    }
  });

  await test("Standalone review CLI records the same Plus decision and sends exec --json", async () => {
    const { cwd, dataDir, store } = await fixture("cli");
    fs.writeFileSync(path.join(cwd, "app-server"),
      'process.argv.push("--mock-app-server"); import(' + JSON.stringify(new URL("./test-subagent-hub.mjs", import.meta.url).href) + ');');
    fs.writeFileSync(path.join(cwd, "exec"), [
      'const fs = require("node:fs");',
      'fs.writeFileSync("argv.json", JSON.stringify(process.argv.slice(2)));',
      'process.stdin.resume();',
      'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"Recorded"}}));',
      'console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:110,output_tokens:10}}));',
    ].join("\n"));
    const runner = fileURLToPath(new URL("./codex-runner.mjs", import.meta.url));
    const args = [runner, "review", "--cwd", cwd, "--model", "sol", "--route", "subscription", "--prompt", "Review"];
    const env = { ...process.env, ...mockEnv, TMP: cwd, TEMP: cwd, TMPDIR: cwd, SUBAGENT_HUB_DATA_DIR: dataDir,
      CODEX_EXE_PATH: process.execPath, CODEX_SUBSCRIPTION_SOL_UPGRADE_TO_ASTRA: "true", CODEX_ASTRA_HIGH_ALLOWED: "false" };
    const raw = execFileSync(process.execPath, args, { cwd, env, timeout: 20000, encoding: "utf8", windowsHide: true });
    const res = JSON.parse(raw);
    assert.equal(res.routing.model, "gpt-6.3-astra");
    assert.ok(JSON.parse(fs.readFileSync(path.join(cwd, "argv.json"))).includes("--json"));
    const record = store.getJob(res.routing.jobId);
    assert.equal(record.attempts[0].usage.inputTokens, 110);
    assert.equal(record.attempts[0].usage.cachedInputTokens, null);
    assert.equal(store.getCrossProcessSubscriptionReservation().activeJobs, 0);
  });
}
