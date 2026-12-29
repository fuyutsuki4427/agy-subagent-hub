import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { createCodexVizCollector } from "../sidecars/subagent_viz/data-collector.mjs";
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
        'const read = p => require("node:fs").readFileSync(p, "utf8").trim();\n' + 'require("node:test")("contract", () => { ' + assertion + "; });\n");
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

  await test("Host rule and Skill keep the explicit GPT dispatch decision ahead of bulk reads", async () => {
    const read = file => fs.readFileSync(new URL("../" + file, import.meta.url), "utf8");
    const rules = read("rules/subagent-hub.md");
    const skill = read("skills/subagent-hub/SKILL.md");
    assert.match(rules, /^---\r?\ntrigger: always_on/);
    assert.equal(JSON.parse(read("package.json")).version, HUB_VERSION);
    assert.ok(skill.includes("# Subagent Hub " + HUB_VERSION));
    assert.match(JSON.parse(read("plugin.json")).description, /\/subagent-hub.*dispatch GPT/i);
    for (const entry of [rules, skill.split(/^## Frontend/m)[0]]) {
      assert.match(entry, /\/subagent-hub.*dispatch at least one useful GPT task/i);
      assert.match(entry, /cross-module.*mixed client\/server.*>5-file.*subagent_scout.*subagent_batch.*before bulk reads/i);
      assert.match(entry, /Default to Hub.*backend implementation.*debugging.*tests.*requested Git audits/i);
      assert.match(entry, /direct-only.*offline.*read-only/i);
      assert.match(entry, /skipping GPT.*explain why/i);
    }
    assert.doesNotMatch(skill, /Gemini chooses whether|No minimum or automatic expansion/);
  });

  await test("Skill Scout example returns a read-only GPT job and a collectable result", async () => {
    const skill = fs.readFileSync(new URL("../skills/subagent-hub/SKILL.md", import.meta.url), "utf8");
    const example = skill.match(/^subagent_scout\(\{cwd, prompt:("[^"]+"), waitMs:(\d+)\}\)$/m);
    assert.ok(example, "Keep a runnable single-scope example");
    const { cwd, store, start } = await fixture("skill-scout");
    const client = await start();
    try {
      const { tools } = await client.call("tools/list", {});
      const scout = tools.find(t => t.name === "subagent_scout");
      assert.match(scout.description, /before bulk reads/);
      const args = { cwd, prompt: JSON.parse(example[1]), waitMs: Number(example[2]) };
      assert.equal(args.waitMs, 0);
      const reply = await client.callTool(scout.name, args);
      const { jobId } = JSON.parse(reply.content[0].text);
      assert.ok(jobId);
      const job = store.getJob(jobId);
      assert.equal(job.sandbox, "read-only");
      assert.equal(job.requestedModel, "terra");
      const result = await client.callTool("subagent_wait", { jobId, blocked: true, waitMs: 60000 });
      assert.equal(result.isError, false, result.content[0].text);
      assert.equal(store.getJob(jobId).status, "completed");
      assert.equal(store.loadJobs().length, 1, "A scout must not spawn writers or reviews");
    } finally { await client.close(); }
  });

  await test("Gemini can choose a scoped writer, an independent review or a tiny direct edit", async () => {
    const read = file => fs.readFileSync(new URL("../" + file, import.meta.url), "utf8");
    const skill = read("skills/subagent-hub/SKILL.md");
    for (const entry of [read("rules/subagent-hub.md"), skill.split(/^## Frontend/m)[0]]) {
      assert.match(entry, /Gemini decides.*No fixed sequence/i);
      assert.match(entry, /Sol.*subagent_delegate.*tiny, low-risk backend edit directly/i);
      assert.match(entry, /read-only subagent_review.*without a separate request.*Sol.*Astra.*critical-review/i);
      assert.match(entry, /one proactive pass.*opt-outs/i);
    }
    const refs = ["dispatch", "audit"].map(name => read("skills/subagent-hub/references/" + name + ".md"));
    const { start } = await fixture("routing-help");
    for (const verbose of ["0", "1"]) {
      const client = await start({ SUBAGENT_VERBOSE_TOOLS: verbose });
      try {
        const { tools } = await client.call("tools/list", {});
        const help = name => tools.find(t => t.name === name).description;
        assert.match(help("subagent_delegate"), /tiny low-risk/);
        assert.match(help("subagent_review"), /risk.*critical-review.*Astra/);
        assert.doesNotMatch([skill, ...refs, ...tools.map(t => t.description)].join("\n"),
          /review only on request|requested Git audit only|reserve review calls for requested audits|no automatic audits/i);
      } finally { await client.close(); }
    }
  });

  await test("Direct Sol writer stays isolated until Gemini chooses an independent Astra review of its worktree", async () => {
    const { cwd, start, store } = await fixture("optional-review");
    const client = await start();
    const runJob = async (name, args) => {
      const reply = await client.callTool(name, { ...args, waitMs: 0 });
      assert.ok(!reply.isError, reply.content[0].text);
      const { jobId } = JSON.parse(reply.content[0].text);
      const result = await client.callTool("subagent_wait", { jobId, blocked: true, waitMs: 60000 });
      assert.ok(!result.isError, result.content[0].text);
      return store.getJob(jobId);
    };
    try {
      const writer = await runJob("subagent_delegate", { cwd, ...targeted, prompt: "[CHECK-GOOD]" });
      assert.equal(store.loadJobs().length, 1, "No prerequisite scout or automatic review");
      assert.match(writer.model, /-sol$/);
      assert.equal(writer.sandbox, "workspace-write");
      const readApp = root => fs.readFileSync(path.join(root, "app.txt"), "utf8").trim();
      assert.equal(readApp(writer.worktreePath), "v2");
      const review = await runJob("subagent_review", {
        cwd: writer.worktreePath, uncommitted: true, taskType: "critical-review", prompt: "Check compatibility with spec.txt",
      });
      assert.equal(review.sandbox, "read-only");
      assert.match(review.model, /-astra$/);
      assert.equal(normalizeCwdKey(review.cwd), normalizeCwdKey(writer.worktreePath));
      assert.equal(readApp(writer.worktreePath), "v2");
      assert.equal(readApp(cwd), "v1");
      assert.equal(store.loadJobs().length, 2, "No automatic repair or repeated review");
    } finally { await client.close(); }
  });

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

  await test("Inherit exact writer policy after dependency repair and retest six files in two trees", async () => {
    const { cwd, run, store, start } = await fixture("retry-inputs");
    const required = ["node_modules/lib/index.js", "private/dict.json"];
    for (const name of required) fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, required[0]), "module.exports = 42");
    fs.writeFileSync(path.join(cwd, required[1]), "42");
    fs.appendFileSync(path.join(cwd, "critical.test.cjs"), 'assert.equal(require("lib"), require("./private/dict.json"));\n');
    run("commit", "-qam", "dependency");
    const client = await start();
    const fixed = await start({ SUBAGENT_POLICY_JSON: JSON.stringify({ projects: [{ cwd, worktreeInputs: required }] }) });
    try {
      for (const part of ["front", "back"]) {
        const files = ["app.txt", part + ".txt", part + ".test.txt"];
        const result = await client.callTool("subagent_delegate", {
          ...targeted, cwd, allowedPaths: files, contractFiles: ["spec.txt"], prompt: "[CHECK-GOOD] [FILES-" + part + "]",
        });
        const id = result.content[0].text.match(/Job: ([\da-f-]+)/)[1];
        const old = store.getJob(id);
        assert.ok(!old.ok && old.continuationPolicy, result.content[0].text);
        const resume = { continueJobId: id, inheritPolicy: true, verifyOnly: true, prompt: "[CHECK-RECHECK]" };
        const changed = await fixed.callTool("subagent_delegate", { ...resume, verificationCommands: ["node --test smoke.test.cjs"] });
        assert.match(changed.content[0].text, /verificationCommands/);
        fs.writeFileSync(path.join(cwd, "spec.txt"), "different\n");
        const conflict = await fixed.callTool("subagent_delegate", resume);
        assert.match(conflict.content[0].text, /contract/i);
        fs.writeFileSync(path.join(cwd, "spec.txt"), "v2\n");
        const read = () => files.map(name => fs.readFileSync(path.join(old.worktreePath, name), "utf8"));
        const bytes = read();
        const retest = await fixed.callTool("subagent_delegate", resume);
        assert.equal(retest.isError, false, retest.content[0].text);
        const updated = store.getJob(retest.content[0].text.match(/Job: ([\da-f-]+)/)[1]);
        assert.equal(updated.worktreePath, old.worktreePath);
        assert.equal(updated.environment.changed, true);
        assert.deepEqual(read(), bytes);
        assert.ok(updated.verificationSignal.required.every(r => r.state === "passed"));
      }
    } finally { await Promise.all([client.close(), fixed.close()]); }
  });

  await test("Preflight aggregates problems before launch, overlays stay out of the patch and drift blocks integration", async () => {
    const { cwd, start, store } = await fixture("tracked-input");
    fs.writeFileSync(path.join(cwd,"spec.txt")," v2 \n");
    const client = await start();
    try {
      const args = { ...targeted,cwd,prompt:"[CHECK-GOOD]",requiredInputs:["spec.txt"] };
      const preview = await client.callTool("subagent_delegate",{...args,preflightOnly:true,
        requiredInputs:["spec.txt","private/dictionary.json"],verificationCommands:["npm run calculator","npm test"]});
      const report = JSON.parse(preview.content[0].text);
      assert.equal(report.ready,false);
      assert.equal(report.errors.length,3);
      const result = await client.callTool("subagent_delegate",{...args,syncTrackedInputs:true});
      assert.equal(result.isError,false,result.content[0].text);
      const jobId = result.content[0].text.match(/Job: ([\da-f-]+)/)[1];
      const record = store.getJob(jobId);
      assert.ok(record.environment.tracked[0].synced);
      assert.deepEqual(record.changedFiles.map(f=>f.path),["app.txt"]);
      fs.writeFileSync(path.join(cwd,"spec.txt"),"v3\n");
      const check = await client.callTool("subagent_worktree_integrate",{jobId,mode:"check"});
      assert.ok(check.structuredContent.blockers.some(b=>b.code==="input_drift"));
    } finally { await client.close(); }
  });

  await test("Discard grants expire on ignored-file drift and cannot be replayed", async () => {
    const { cwd, start, store, dataDir } = await fixture("discard-proof");
    const { grantDiscard, discardIdentity } = await import("./discard-approval.mjs");
    const client = await start();
    try {
      const result = await client.callTool("subagent_delegate",{...targeted,cwd,prompt:"[CHECK-RED]"});
      const jobId = result.content[0].text.match(/Job: ([\da-f-]+)/)[1];
      const writer = store.getJob(jobId);
      const drop = () => client.callTool("subagent_worktree_cleanup",{jobId,force:true});
      const dir = path.join(writer.worktreePath,"private");
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir,"temp"),"old");
      grantDiscard(dataDir, await discardIdentity(writer));
      fs.writeFileSync(path.join(dir,"temp"),"new");
      assert.match((await drop()).content[0].text,/approval required/);
      fs.writeFileSync(path.join(dir,"temp"),"old");
      assert.match((await drop()).content[0].text,/approval required/);
      grantDiscard(dataDir, await discardIdentity(writer));
      assert.equal(JSON.parse((await drop()).content[0].text).removed,true);
    } finally { await client.close(); }
  });

  await test("Controller takeover binds objection, full delivery, candidate and target without rewriting failure", async () => {
    for (const variant of ["GOOD","RED","MISSING","STRICT"]) {
      const { cwd, start, store } = await fixture("takeover-" + variant);
      const project = { cwd, candidateVerification:{tests:["critical.test.cjs"],smoke:["smoke.test.cjs"]} };
      const client = await start({SUBAGENT_POLICY_JSON:JSON.stringify({projects:[project]})});
      try {
        const result = await client.callTool("subagent_delegate",{...targeted,cwd,
          strictVerification:variant==="STRICT",
          deliverables:[{path:"app.txt",added:variant==="MISSING"?"missing":"v2"}],
          prompt:"[MOCK_OBJECTION] [CHECK-" + (variant==="RED"?"RED":"GOOD") + "]"});
        const jobId = result.content[0].text.match(/Job: ([\da-f-]+)/)[1];
        const integrate = (mode,extra) => client.callTool("subagent_worktree_integrate",{jobId,mode,...extra});
        const check = (await integrate("check")).structuredContent;
        assert.equal(check.canApply,false);
        assert.equal((await integrate("apply")).isError,true);
        const verify = snapshot => integrate("verify",{controllerDecision:{snapshot,reason:"Checked the input mismatch against the current target"},waitMs:30000});
        assert.equal((await verify("0".repeat(64))).isError,true);
        const verified = await verify(check.snapshot);
        assert.equal(!verified.isError,variant==="GOOD",variant+" "+verified.content[0].text);
        assert.equal((await integrate("check")).structuredContent.canApply,variant==="GOOD");
        assert.equal(store.getJob(jobId).status,"failed");
        if (variant==="GOOD") {
          assert.equal(check.recovery.action,"review_objection");
          const applied = (await integrate("apply")).structuredContent;
          assert.ok(applied.targetVerified && applied.receiptSaved);
          assert.equal(applied.candidate.controllerDecision.snapshot,check.snapshot);
        } else assert.equal((await integrate("apply")).isError,true);
        assert.equal(fs.readFileSync(path.join(cwd,"app.txt"),"utf8").trim(),variant==="GOOD"?"v2":"v1");
      } finally { await client.close(); }
    }
  });

  await test("Candidate matrix applies only GOOD and BENIGN and detects target DRIFT using real Node tests", async () => {
    for (const variant of ["GOOD", "RED", "MIXED", "MISSING", "LATE", "DRIFT", "CONFLICT", "BENIGN"]) {
      const { cwd, run, start, store } = await fixture("candidate-" + variant);
      const project = { cwd, candidateVerification: { tests: ["critical.test.cjs", "smoke.test.cjs"],
        smoke: ["critical.test.cjs"], paths: ["app.txt"], always: variant !== "GOOD" } };
      const client = await start({ SUBAGENT_POLICY_JSON: JSON.stringify({ projects: [project] }) });
      try {
        const original = await client.callTool("subagent_delegate", { ...targeted, cwd,
          prompt: "[CHECK-" + (["DRIFT", "CONFLICT", "BENIGN"].includes(variant) ? "GOOD" : variant) + "]" });
        const jobId = original.content[0].text.match(/Job: ([\da-f-]+)/)[1];
        const integrate = (mode, extra) => client.callTool("subagent_worktree_integrate", { jobId, mode, ...extra });
        if (variant === "DRIFT") fs.writeFileSync(path.join(cwd, "spec.txt"), "v3\n");
        if (variant === "CONFLICT") fs.writeFileSync(path.join(cwd, "app.txt"), "other edits\n");
        if (variant === "BENIGN") {
          fs.writeFileSync(path.join(cwd, "spec.txt"), " v2 \n");
          run("add", "spec.txt");
          fs.writeFileSync(path.join(cwd, "untracked.txt"), "keep");
        }
        const before = run("status", "--porcelain");
        const index = run("ls-files", "--stage");
        const content = fs.readFileSync(path.join(cwd, "app.txt"), "utf8");
        for (let i = 0; i < 2; i++) {
          const check = await integrate("check");
          assert.equal(check.structuredContent?.canApply, false, variant + check.content[0].text);
          if (variant === "GOOD") assert.ok(check.structuredContent.risks.includes("shared_contract"));
        }
        assert.equal(store.getJob(jobId).candidate, null);
        const verified = await integrate("verify", { waitMs: 30000 });
        const allowed = ["GOOD", "BENIGN"].includes(variant);
        assert.equal(!verified.isError, allowed, variant + verified.content[0].text);
        if (variant === "DRIFT") assert.match(verified.content[0].text, /candidate_failed/);
        const final = await integrate("check");
        assert.equal(final.structuredContent.canApply, allowed, variant);
        const result = await integrate("apply");
        assert.equal(!result.isError, allowed, variant + result.content[0].text);
        assert.equal(run("ls-files", "--stage"), index);
        assert.equal(fs.readFileSync(path.join(cwd, "app.txt"), "utf8"), allowed ? "v2\n" : content);
        if (allowed) {
          assert.equal(result.structuredContent.targetVerified, true);
          execFileSync(process.execPath, ["--test", ...project.candidateVerification.tests], { cwd, windowsHide: true });
        } else assert.equal(run("status", "--porcelain"), before);
        if (variant === "BENIGN") assert.equal(fs.readFileSync(path.join(cwd, "untracked.txt"), "utf8"), "keep");
      } finally { await client.close(); }
    }
  });

  await test("Diamond candidate catches incompatible consumers, repairs the contract and applies the common root once", async () => {
    const { cwd, start, run } = await fixture("diamond-candidate");
    fs.writeFileSync(path.join(cwd, "combined.test.cjs"), [
      'const read = file => require("node:fs").readFileSync(file,"utf8").trim();',
      'require("node:test")("contract",()=>require("node:assert").equal(read("diamond-join.txt"),read("spec.txt")));',
    ].join("\n"));
    run("add", ".");
    run("commit", "-qm", "joint test");
    const tests = ["combined.test.cjs"];
    const client = await start({ SUBAGENT_POLICY_JSON: JSON.stringify({ projects: [{ cwd, candidateVerification: { tests, smoke: tests } }] }) });
    try {
      const tasks = ["root","left","right","join"].map((id, i) => ({
        id, prompt: "[DIAMOND_" + id.toUpperCase() + "]", sandbox: "workspace-write", worktree: true,
        ...(i ? { dependsOn: i === 3 ? ["left","right"] : ["root"], dependencyMode: "snapshot" } : {}),
      }));
      const batch = await client.callTool("subagent_batch", { cwd, tasks, waitMs: 90000 });
      assert.equal(batch.isError, false, batch.content[0].text);
      const jobId = batch.structuredContent.tasks.at(-1).jobId;
      const integrate = mode => client.callTool("subagent_worktree_integrate", { mode, jobId, waitMs: 30000 });
      assert.match((await integrate("verify")).content[0].text, /candidate_failed/);
      assert.equal((await integrate("apply")).isError, true);
      fs.writeFileSync(path.join(cwd, "spec.txt"), "A|A-B|A-C");
      const fixed = await integrate("verify");
      assert.equal(fixed.isError, false, fixed.content[0].text);
      const again = await integrate("verify");
      assert.equal(again.structuredContent.candidate.verifiedAt, fixed.structuredContent.candidate.verifiedAt);
      const applied = await integrate("apply");
      assert.equal(applied.structuredContent.targetVerified, true);
      assert.equal(fs.readFileSync(path.join(cwd, "diamond-root.txt"), "utf8"), "A");
      assert.equal((await integrate("apply")).isError, true);
    } finally { await client.close(); }
  });

  await test("Candidate rejects mutation, timeout and expiry, and preserves an applied target when smoke fails", async () => {
    const { cwd, start, store, run } = await fixture("candidate-failures");
    const test = "probe.test.cjs";
    const smoke = "reject.test.cjs";
    const write = body => fs.writeFileSync(path.join(cwd, test), 'require("node:test")("probe",async()=>{' + body + '});');
    write('require("node:fs").writeFileSync("app.txt","unexpected");');
    fs.writeFileSync(path.join(cwd, smoke), 'require("node:test")("smoke",()=>{ throw Error("failed target"); });');
    run("add", ".");
    run("commit", "-qm", "test controls");
    const candidateVerification = { tests: [test], always: true, smoke: [smoke], timeoutMs: 2500 };
    const client = await start({ SUBAGENT_POLICY_JSON: JSON.stringify({ projects: [{ cwd, candidateVerification }] }) });
    try {
      const writer = await client.callTool("subagent_delegate", { cwd, ...targeted, prompt: "[CHECK-GOOD]" });
      const jobId = writer.content[0].text.match(/Job: ([\da-f-]+)/)[1];
      const integrate = (mode, extra) => client.callTool("subagent_worktree_integrate", { jobId, mode, waitMs: 30000, ...extra });
      assert.match((await integrate("verify")).content[0].text, /candidate_failed/);
      write("await new Promise(r => setTimeout(r, 10000));");
      const job = JSON.parse((await integrate("verify", { waitMs: 0 })).content[0].text);
      assert.equal(job.status, "running");
      assert.ok(!(await client.callTool("subagent_sessions", {})).isError);
      const timed = await client.callTool("subagent_wait", { jobId: job.jobId, waitMs: 30000 });
      assert.match(timed.content[0].text, /timeout/);
      write('require("node:fs").writeFileSync(require("node:os").tmpdir()+"/cache","ok");');
      const ok = await integrate("verify");
      assert.equal(ok.isError, false, ok.content[0].text);
      fs.writeFileSync(path.join(cwd, "contract.json"), "{}");
      assert.match((await integrate("apply")).content[0].text, /mode=verify/);
      assert.equal((await integrate("verify")).isError, false);
      const applied = await integrate("apply", { cleanupAfter: true });
      assert.equal(applied.structuredContent.applied, true);
      assert.equal(applied.structuredContent.receiptSaved, true);
      assert.equal(applied.structuredContent.targetVerified, false);
      assert.equal(applied.structuredContent.cleanedUp, false);
      assert.ok(fs.existsSync(store.getJob(jobId).worktreePath));
      assert.equal(fs.readFileSync(path.join(cwd, "app.txt"), "utf8"), "v2\n");
      assert.equal((await integrate("apply")).isError, true);
    } finally { await client.close(); }
  });

  await test("Commit candidate rehearses a cherry-pick in its own checkout and verifies the actual target", async () => {
    const { cwd, start, store, run } = await fixture("candidate-commit");
    const tests = ["critical.test.cjs"];
    const candidateVerification = { tests, always: true, smoke: tests };
    const client = await start({ SUBAGENT_POLICY_JSON: JSON.stringify({ projects: [{ cwd, candidateVerification }] }) });
    try {
      const response = await client.callTool("subagent_delegate", {
        cwd, sandbox: "workspace-write", worktree: true, prompt: "[CHECK-GOOD]",
      });
      const jobId = response.content[0].text.match(/Job: ([\da-f-]+)/)[1];
      const tree = store.getJob(jobId).worktreePath;
      git(["commit", "-qam", "picked"], { cwd: tree });
      const before = run("rev-parse", "HEAD");
      const verified = await client.callTool("subagent_worktree_integrate", { jobId, mode: "verify", targetMode: "cherry-pick", waitMs: 30000 });
      assert.equal(verified.isError, false, verified.content[0].text);
      assert.equal(before, run("rev-parse", "HEAD"));
      assert.equal((await client.callTool("subagent_worktree_integrate", { jobId, mode: "apply" })).isError, true);
      const picked = await client.callTool("subagent_worktree_integrate", { jobId, mode: "cherry-pick" });
      assert.equal(picked.structuredContent?.targetVerified, true, picked.content[0].text);
      assert.equal(run("rev-list", "--count", "HEAD").trim(), "2");
    } finally { await client.close(); }
  });

  await test("Read-only replay survives a lost response without moving the claim or long-page cursor", async () => {
    const { cwd, start, store } = await fixture("read-only-replay");
    const owner = { conversationId: "trusted-A" };
    const first = await start();
    const dispatch = { cwd, prompt: "stable result" };
    const done = await first.callTool("subagent_delegate", dispatch, owner);
    const jobId = done.content[0].text.match(/Job: ([\da-f-]+)/)[1];
    const long = await first.callTool("subagent_scout", { cwd, prompt: "中文🚀".repeat(3000), waitMs: 30000 }, owner);
    const page = JSON.parse(long.content[0].text);
    const local = await first.callTool("subagent_delegate", dispatch);
    const anonymous = local.content[0].text.match(/Job: ([\da-f-]+)/)[1];
    assert.equal((await first.callTool("subagent_wait", { jobId: anonymous, readOnlyResult: true })).isError, false);
    await first.close();
    const peer = await start();
    const wait = (args, meta = owner) => peer.callTool("subagent_wait", args, meta);
    try {
      const query = { jobId, readOnlyResult: true };
      const a = await wait(query);
      const b = await wait(query);
      assert.equal(a.content[0].text, done.content[0].text);
      assert.equal(a.structuredContent.resultVersion, b.structuredContent.resultVersion);
      assert.match((await wait({ jobId })).content[0].text, /already claimed/);
      assert.equal((await wait(query, { conversationId: "trusted-B" })).isError, true);
      assert.equal((await wait({ ...query, cancel: true })).isError, true);
      assert.equal((await wait({ ...query, jobIds: [jobId] })).isError, true);
      store.patchJobsByPredicate(j => j.jobId === anonymous, j => { j.observedConversationId = owner.conversationId; });
      assert.equal((await wait({ jobId: anonymous, readOnlyResult: true }, {})).isError, true);
      assert.equal((await wait({ jobId: anonymous, readOnlyResult: true })).isError, true);
      const unread = () => store.loadJobs().find(j => j.jobId === page.jobId).unread;
      const before = unread();
      const next = await wait({ ...page.readWith, readOnlyResult: true });
      const more = JSON.parse(next.content[0].text);
      assert.equal(more.offset, page.nextOffset);
      assert.equal(more.readWith.readOnlyResult, true);
      assert.deepEqual(unread(), before);
      assert.ok(!(await wait(page.readWith)).isError);
      assert.notDeepEqual(unread(), before);
    } finally { await peer.close(); }
  });

  await test("Durable request keys elect one owner across two MCPs, distinguish revisions and prune only released refs", async () => {
    const { cwd, start, store } = await fixture("run-idempotent");
    const a = await start(), b = await start();
    const meta = { conversationId: "run-owner" };
    const batch = (client, args) => client.callTool("subagent_batch", args, meta);
    const request = { cwd, requestKey: "create", waitMs: 0, tasks: [{ id: "a", prompt: "[SLOW] inspect" }] };
    try {
      const both = await Promise.all([batch(a, request), batch(b, request)]);
      assert.ok(both.every(r => !r.isError), JSON.stringify(both));
      const { runId, jobIds } = both[0].structuredContent;
      assert.ok(runId);
      assert.equal(both[1].structuredContent.runId, runId);
      assert.deepEqual(both[1].structuredContent.jobIds, jobIds);
      assert.equal((await batch(b, { ...request, tasks: [{ id: "a", prompt: "different" }] })).isError, true);
      const done = await a.callTool("subagent_wait", { jobId: jobIds[0], waitMs: 20000 }, meta);
      assert.equal(!!done.isError, false, done.content[0].text);
      assert.equal(store.loadJobs().length, 1);
      const replay = await batch(b, request);
      assert.equal(replay.structuredContent.runId, runId);
      const next = await batch(b, { ...request, version: 2, parentRunId: runId });
      assert.notEqual(next.structuredContent.runId, runId);
      assert.deepEqual(next.structuredContent.jobIds, jobIds);
      const old = "2025-01-01T00:00:00.000Z";
      store.patchJobsByPredicate(j => j.jobId === jobIds[0], j => { j.finishedAt = old; });
      for (let i = 0; i < 90; i++) {
        store.upsertJob({ jobId: "filler" + i, status: "completed", updatedAt: new Date(Date.now() + i + 1000).toISOString() });
        store.saveJobArtifact({ jobId: "filler" + i, finalMessage: "ok" });
      }
      store.recoverOrphanedJobs();
      assert.ok(store.getJob(jobIds[0]) && store.getJobArtifact(jobIds[0]));
      for (const id of [runId, next.structuredContent.runId]) assert.ok(!(await batch(b, { action: "close", runId: id })).isError);
      store.recoverOrphanedJobs();
      assert.ok(store.wasPruned(jobIds[0]));
    } finally { await Promise.all([a.close(), b.close()]); }
  });

  await test("Interrupted A-B-C preserves graph edges, requires reconciliation and runs only pending generations", async () => {
    const { cwd, start, store } = await fixture("graph-restart");
    const meta = { conversationId: "graph-owner" };
    const first = await start();
    const result = await first.callTool("subagent_batch", {
      cwd, requestKey: "restart", waitMs: 0, tasks: [
        { id: "a", prompt: "first" },
        { id: "b", prompt: "[SLOW] second", dependsOn: ["a"] },
        { id: "c", prompt: "last", dependsOn: ["b"] },
      ],
    }, meta);
    const { runId, jobIds } = result.structuredContent;
    for (let i = 0; i < 150 && !store.getJob(jobIds[1])?.attempts?.length; i++) await new Promise(r => setTimeout(r, 50));
    assert.ok(store.getJob(jobIds[1])?.attempts?.length);
    await first.crash();
    const peer = await start();
    try {
      const session = await peer.callTool("subagent_sessions", { runId }, meta);
      const run = JSON.parse(session.content[0].text).runs[0];
      assert.deepEqual(run.steps.map(s => s.state), ["completed", "reconcile", "waiting_dependencies"]);
      assert.deepEqual(run.steps[2].dependsOn, ["b"]);
      const resume = { action: "resume", runId, waitMs: 0 };
      const unsafe = await peer.callTool("subagent_batch", resume, meta);
      assert.equal(unsafe.isError, true);
      const different = await peer.callTool("subagent_batch", resume, { conversationId: "stranger" });
      assert.equal(different.isError, true);
      const resumed = await peer.callTool("subagent_batch", { ...resume, retryReadOnly: ["b"] }, meta);
      assert.equal(!!resumed.isError, false, resumed.content[0].text);
      const ids = resumed.structuredContent.jobIds;
      assert.equal(ids[0], jobIds[0]);
      assert.notEqual(ids[1], jobIds[1]);
      assert.notEqual(ids[2], jobIds[2]);
      const done = await peer.callTool("subagent_wait", { jobIds: ids, mode: "all", waitMs: 30000 }, meta);
      assert.equal(!!done.isError, false, done.content[0].text);
      const latest = store.getRun(runId);
      assert.deepEqual(latest.steps.map(s => s.generation), [1, 2, 2]);
      assert.equal(latest.state, "completed");
      assert.equal(store.getJob(jobIds[1]).status, "interrupted");
      const stale = { ...store.getJob(jobIds[1]), ok: true, status: "completed" };
      assert.throws(() => store.upsertJob(stale), /generation/);
    } finally { await peer.close(); }
  });

  await test("Rescue verifies a new generation, rejects unsafe interrupted edits and reconciles integration exactly once", async () => {
    const { cwd, store, start, run } = await fixture("rescue");
    const host = { conversationId: "recovery-owner" };
    const first = await start({ SUBAGENT_POLICY_JSON: JSON.stringify({ projects: [{ cwd, networkAccess: true }] }) });
    const ids = [];
    for (const variant of ["valid", "outside", "ignored", "external"]) {
      const response = await first.callTool("subagent_delegate", {
        ...targeted, cwd, waitMs: 0, prompt: "[PARTIAL_BEFORE_HANG] [SILENT_HANG]",
        strictVerification: variant === "valid" || variant === "outside",
        deliverables: variant === "valid" || variant === "ignored" ? targeted.deliverables : undefined,
        ...(variant === "external" ? { networkAccess: true } : {}),
      }, host);
      ids.push(JSON.parse(response.content[0].text).jobId);
    }
    for (let i = 0; i < 200; i++) {
      if (ids.every(id => {
        const dir = store.getJob(id)?.worktreePath;
        return dir && fs.readFileSync(path.join(dir, "app.txt"), "utf8") === "partial";
      })) break;
      await new Promise(r => setTimeout(r, 50));
    }
    await first.crash();
    const a = await start(), b = await start();
    try {
      fs.writeFileSync(path.join(store.getJob(ids[1]).worktreePath, "outside.txt"), "preserve");
      const ignored = path.join(store.getJob(ids[2]).worktreePath, "private");
      fs.mkdirSync(ignored);
      fs.writeFileSync(path.join(ignored, "input"), "unknown");
      const rescue = id => a.callTool("subagent_delegate", {
        continueJobId: id, rescue: true, inheritPolicy: true, prompt: "[CHECK-GOOD]", waitMs: 20000,
      }, host);
      for (const id of ids.slice(1)) assert.equal((await rescue(id)).isError, true);
      const saved = await rescue(ids[0]);
      assert.equal(saved.isError, false, saved.content[0].text);
      const jobId = saved.content[0].text.match(/Job: ([\da-f-]+)/)[1];
      assert.equal(store.getJob(jobId).continuedFrom, ids[0]);
      assert.equal(store.getJob(ids[0]).status, "interrupted");
      const args = { jobId, mode: "apply", operationId: "apply-once" };
      const apply = client => client.callTool("subagent_worktree_integrate", args, host);
      const results = await Promise.all([apply(a), apply(b)]);
      assert.ok(results.some(r => r.structuredContent?.applied), JSON.stringify(results));
      const again = await apply(b);
      assert.equal(again.structuredContent?.reconciliation, "applied", again.content[0].text);
      assert.equal(again.structuredContent.duplicate, true);
      assert.equal(run("diff", "--numstat").trim(), "1\t1\tapp.txt");
      fs.writeFileSync(path.join(cwd, "app.txt"), "later");
      const stale = await apply(b);
      assert.equal(stale.structuredContent.reconciliation, "target_changed");
      assert.equal(fs.readFileSync(path.join(cwd, "app.txt"), "utf8"), "later");
    } finally { await Promise.all([a.close(), b.close()]); }
  });

  await test("Plan metadata omits prompts, scopes handoffs, respects cancellation and failFast", async () => {
    const { cwd, start, store } = await fixture("run-policy");
    const env = { SUBAGENT_STORE_PROMPTS: "false" };
    const client = await start(env);
    try {
      for (const failFast of [true, false]) {
        const batch = await client.callTool("subagent_batch", {
          cwd, requestKey: "policy-" + failFast, failFast, waitMs: 30000,
          tasks: [{ id: "limited", prompt: "[USAGE_LIMIT_ON_SUBSCRIPTION]", route: "subscription" },
            { id: "other", prompt: "[SLOW] private-step-input" }, { id: "tail", prompt: "last", dependsOn: ["limited"] }],
        });
        const { runId } = batch.structuredContent;
        const row = store.getRun(runId, true);
        assert.equal(row.plan, null);
        assert.ok(!JSON.stringify(row).includes("private-step-input"));
        assert.equal(row.steps[1].state, failFast ? "cancelled" : "completed");
        assert.equal(row.steps[2].launched, false);
        const resume = await client.callTool("subagent_batch", { action: "resume", runId });
        assert.match(resume.content[0].text, /inputs unavailable/);
        const peer = await start({ ...env, SUBAGENT_POLICY_JSON: JSON.stringify({ projects: [{ cwd, handoffIds: [runId] }] }) });
        try {
          assert.ok(!(await peer.callTool("subagent_sessions", { runId })).isError);
        } finally { await peer.close(); }
      }
    } finally { await client.close(); }
  });

  await test("Background examples return before completion and evidence ranges retain cited risks with smaller handoffs", async () => {
    const { cwd, start, store } = await fixture("evidence");
    const client = await start();
    try {
      const reports = [];
      for (let i = 0; i < 3; i++) {
        const response = await client.callTool("subagent_scout", { cwd, prompt: "[SLOW] facts " + i + " [MOCK_EVIDENCE]", waitMs: 0 });
        const { jobId } = JSON.parse(response.content[0].text);
        reports.push(jobId);
        assert.equal(store.getJob(jobId).status, "running");
      }
      await client.callTool("subagent_wait", { jobIds: reports, mode: "all", blocked: true, waitMs: 20000 });
      const selections = [];
      for (const jobId of reports) {
        const page = await client.callTool("subagent_wait", { jobId, readOnlyResult: true });
        const output = JSON.parse(page.content[0].text).output;
        const start = output.indexOf("FACT src/store:17");
        assert.ok(start >= 0);
        selections.push({ jobId, start, end: start + 17, resultVersion: page.structuredContent.resultVersion });
      }
      for (const n of [0,1,3]) {
        const ask = args => client.callTool("subagent_delegate", { cwd, prompt: "compare", ...args });
        const full = await ask({ upstreamJobIds: reports.slice(0,n) });
        const part = await ask({ selectedEvidence: selections.slice(0,n) });
        assert.equal(part.isError, false, part.content[0].text);
        const selected = JSON.parse(part.content[0].text.split("\n").at(-1)).echo;
        const whole = JSON.parse(full.content[0].text.split("\n").at(-1)).echo;
        assert.equal(selected.split("FACT src/store:17").length - 1, n);
        assert.equal(selected.split("RISK stable id unresolved").length - 1, n);
        if (n) {
          assert.ok(Buffer.byteLength(selected) < Buffer.byteLength(whole));
          assert.match(selected, /omitted/);
        }
        console.log("Evidence fixture sources / full bytes / selected bytes", n, Buffer.byteLength(whole), Buffer.byteLength(selected));
      }
      const stale = await client.callTool("subagent_delegate", { cwd, prompt: "compare",
        selectedEvidence: [{ ...selections[0], resultVersion: "old" }] });
      assert.match(stale.content[0].text, /version changed/);
    } finally { await client.close(); }
  });

  await test("Reproducible plan objections pause successors without escalating or stopping unrelated steps", async () => {
    const { cwd, start, store } = await fixture("objection");
    const client = await start();
    try {
      const result = await client.callTool("subagent_batch", { cwd, requestKey: "wrong-index", waitMs: 20000,
        tasks: [
          { id: "premise", prompt: "[MOCK_OBJECTION]", autoEscalate: true },
          { id: "consumer", prompt: "use premise", dependsOn: ["premise"] },
          { id: "equivalent", prompt: "Use an equivalent implementation within scope" },
        ] });
      const { tasks, runId } = result.structuredContent;
      assert.ok(!tasks[0].ok && !tasks[1].ok && tasks[2].ok);
      const premise = store.getJob(tasks[0].jobId);
      assert.equal(premise.attempts.length, 1);
      assert.equal(premise.failureKind, "decision_required");
      assert.equal(store.getRun(runId).steps[1].launched, false);
      const state = JSON.parse((await client.callTool("subagent_sessions", { runId })).content[0].text).runs[0];
      assert.match(state.next, /裁决/);
      assert.equal(state.acceptance, null);
    } finally { await client.close(); }
  });

  await test("Compact and full tools handle legacy Scout waits and current immediate examples", async () => {
    const { cwd, start, store } = await fixture("wait-shapes");
    const compact = await start(), verbose = await start({ SUBAGENT_VERBOSE_TOOLS: "1" });
    try {
      const tools = (await compact.call("tools/list", {})).tools;
      assert.ok(Buffer.byteLength(JSON.stringify(tools)) <= 24173 * 1.1);
      for (const tool of tools) {
        const other = (await verbose.call("tools/list", {})).tools.find(t => t.name === tool.name);
        assert.deepEqual(Object.keys(tool.inputSchema.properties ?? {}), Object.keys(other.inputSchema.properties ?? {}));
      }
      for (let i = 0; i < 11; i++) {
        const client = i % 2 ? verbose : compact;
        const result = await client.callTool("subagent_scout", { cwd, prompt: "inventory " + i, waitMs: 60000 });
        assert.match(result.content[0].text, /Job: /);
      }
      const running = await compact.callTool("subagent_scout", { cwd, prompt: "[SLOW] background", waitMs: 0 });
      const { jobId } = JSON.parse(running.content[0].text);
      assert.equal(store.getJob(jobId).status, "running");
      const response = await compact.callTool("subagent_wait", { jobId, waitMs: 60000, blocked: true });
      assert.equal(response.isError, false);
    } finally { await Promise.all([compact.close(), verbose.close()]); }
  });

  await test("Shared workflow cards distinguish execution, application and acceptance and deduplicate cost", async () => {
    const { cwd, store, dataDir, start } = await fixture("cards");
    const record = { jobId: "a", cwd, startedAt: new Date(0).toISOString(), finishedAt: new Date(1000).toISOString(),
      status: "completed", ok: true, prompt: "sensitive prompt", sandbox: "workspace-write",
      dataPolicy: "no-relay", candidate: { ok: true, key: "k" }, runId: null,
      attempts: [{ start: 0, end: 500, model: "sol", route: "relay", ledgerId: "same", estimatedCostUsd: 0.12 },
        { start: 500, end: 1000, model: "sol", route: "subscription", estimate: { estimated5hPct: 7, estimatedWeeklyPct: 1.5 } }] };
    store.upsertJob(record);
    store.saveOperation({ id: "operation", writer: "a", phase: "target_review", root: cwd, key: "key", after: {},
      patch: "fixture", targetCheck: { ok: false } });
    const later = { ...record, jobId: "b", startedAt: new Date(500).toISOString(), finishedAt: new Date(1500).toISOString(),
      attempts: [record.attempts[0], { start: 500, end: 1000, model: "unknown", route: "relay", ledgerId: "pending" }] };
    store.upsertJob(later);
    const { summarizeAttempts } = await import("./workflow-view.mjs");
    const stats = summarizeAttempts([record, later, record]);
    assert.equal(stats.activeMs, 1500);
    assert.equal(stats.taskMs, 2000);
    assert.equal(stats.unknownRelay, 1);
    assert.equal(stats.relayEstimateUsd, 0.12);
    assert.equal(stats.controllerTokens, null);
    const collector = createCodexVizCollector({ SUBAGENT_HUB_DATA_DIR: dataDir, SUBAGENT_HISTORY_MODE: "metadata",
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(dataDir,"sidecar_data","sample","data") });
    const panel = collector.collect();
    assert.doesNotMatch(JSON.stringify(panel), /sensitive prompt/);
    const client = await start();
    try {
      const receipt = await client.callTool("subagent_sessions", {});
      const jobs = JSON.parse(receipt.content[0].text).recentJobs;
      const a = jobs.find(j => j.jobId === "a").workflow;
      assert.equal(a.applied, true);
      assert.equal(a.targetVerified, false);
      assert.equal(a.next, "目标复核失败");
      assert.equal(jobs.find(j => j.jobId === "b").workflow.next, "核对业务条件");
      assert.equal(panel.jobs.find(j => j.jobId === "a").workflow.label, a.label);
      assert.equal(fs.existsSync(path.join(dataDir, "execution.sqlite")), false);
    } finally { await client.close(); }
  });

  await test("A revision reuses independent facts but rechecks every consumer of a fresh writer", async () => {
    const { cwd, start } = await fixture("recheck-consumers");
    const client = await start();
    try {
      const request = {
        cwd, requestKey: "review-revision", waitMs: 30000,
        tasks: [
          { id: "review", kind: "review", dependsOn: ["writer"], dependencyMode: "review" },
          { id: "writer", prompt: "[EDIT_FILE]", sandbox: "workspace-write", worktree: true },
          { id: "facts", prompt: "unchanged facts" },
        ],
      };
      const first = await client.callTool("subagent_batch", request);
      assert.equal(!!first.isError, false, first.content[0].text);
      const second = await client.callTool("subagent_batch", {
        ...request, parentRunId: first.structuredContent.runId, version: 2,
      });
      assert.equal(!!second.isError, false, second.content[0].text);
      const oldIds = first.structuredContent.tasks.map(t => t.jobId);
      const newIds = second.structuredContent.tasks.map(t => t.jobId);
      assert.notEqual(newIds[1], oldIds[1]);
      assert.equal(newIds[2], oldIds[2]);
      assert.notEqual(newIds[0], oldIds[0]);
    } finally { await client.close(); }
  });
}
