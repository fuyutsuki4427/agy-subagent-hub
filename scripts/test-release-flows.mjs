import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createStateStore } from "./state-store.mjs";
import { HUB_VERSION } from "./version.mjs";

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
}
