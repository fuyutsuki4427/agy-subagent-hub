import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { budgetStatus, executionAccess, loadPolicy, maintain, reserveRelay } from "./execution-policy.mjs";

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-policy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("Relay reservations survive concurrent callers and missing usage", t => {
  const root = temp(t);
  const policy = { dailyUsd: 0.2, taskUsd: 0.1 };
  const model = "my-codex/gpt-6.2-sol";
  const a = reserveRelay(policy, root, model);
  const b = reserveRelay(policy, root, model);
  assert.throws(() => reserveRelay(policy, root, model), /budget/);
  a.finish({ input_tokens: 100, output_tokens: 100 });
  b.finish(null);
  assert.ok(budgetStatus(policy, root).estimatedAndHeldUsd < 0.2);
  assert.ok(budgetStatus(policy, root).estimatedAndHeldUsd >= 0.1);
  assert.throws(() => reserveRelay(policy, root, model, 0.1), /budget/);
  assert.throws(() => reserveRelay(policy, root, "unknown"), /unpriced/);
  assert.throws(() => loadPolicy({ SUBAGENT_POLICY_JSON: '{"taskUsd":-1}' }));
});

test("Project grants are exact. Relay denial covers descendants", t => {
  const root = temp(t);
  const child = path.join(root, "nested");
  fs.mkdirSync(child);
  const policy = { projects: [{ cwd: root, networkAccess: true, denyRelay: true }] };
  const args = { sandbox: "workspace-write", networkAccess: true };
  assert.throws(() => executionAccess(policy, child, args, "subscription"));
  assert.throws(() => executionAccess(policy, child, {}, "relay"));
  assert.throws(() => executionAccess(policy, root, args, "local"));
  assert.throws(() => executionAccess(policy, root, { ...args, sandbox: "read-only" }, "subscription"));
  assert.equal(executionAccess(policy, root, args, "subscription").networkAccess, true);
});

test("One-shot maintenance checks digest and version, rolls back, retains backup", async t => {
  const root = temp(t);
  const target = path.join(root, "test-node.exe");
  fs.writeFileSync(target, "original");
  const bytes = fs.readFileSync(process.execPath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const entry = { url: "https://example.invalid/node", target, sha256, expectedVersion: process.version };
  const policy = { maintenance: {
    mismatch: { ...entry, sha256: "0".repeat(64) },
    rollback: { ...entry, expectedVersion: "other" },
    install: entry,
  } };
  const run = name => maintain(policy, root, name, new AbortController().signal,
    async () => ({ ok: true, body: [bytes] }));
  await assert.rejects(run("mismatch"), /SHA-256/);
  await assert.rejects(run("rollback"), /Version verification/);
  assert.equal(fs.readFileSync(target, "utf8"), "original");
  const receipt = await run("install");
  assert.equal(receipt.version, process.version);
  assert.equal(fs.readFileSync(receipt.backup, "utf8"), "original");
  await assert.rejects(run("install"), /UNIQUE/);
});
