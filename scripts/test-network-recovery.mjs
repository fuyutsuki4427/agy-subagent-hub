import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { createNetworkBudget, canRetryReview, delegateSeconds, graceSeconds, networkReason } from "./network-recovery.mjs";
import { buildUiHtml } from "../sidecars/subagent_viz/ui.mjs";

test("Complex writes receive more time without overriding explicit or read-only limits", () => {
  const task = { sandbox: "workspace-write", taskType: "complex" };
  assert.equal(delegateSeconds(task), 1800);
  assert.equal(delegateSeconds({ ...task, sandbox: "read-only" }), 900);
  assert.equal(delegateSeconds({ ...task, timeoutSec: 12 }), 12);
  assert.equal(delegateSeconds({ sandbox: "workspace-write", strictVerification: true, prompt: "a".repeat(6000) }), 1800);
  assert.equal(graceSeconds(task), 180);
  assert.equal(graceSeconds({ ...task, timeoutSec: 900 }), 0);
  assert.equal(graceSeconds({ timeoutSec: 900, networkGraceSec: 80 }), 80);
});

test("Observed stalls share a bounded allowance and never count arbitrary inactivity", () => {
  let now = 0;
  const budget = createNetworkBudget(900000, 45000, () => {}, () => now);
  const error = { type: "error", message: "Reconnecting... 1/5 (workspace routing discovery failed)" };
  budget.observe({ type: "activity", kind: "commandExecution", detail: error.message });
  budget.observe({ type: "error", message: "quota exceeded" });
  now = 200000;
  assert.equal(budget.deadline(), 900000);
  budget.observe(error);
  now += 12000;
  budget.observe(error);
  now += 5000;
  budget.observe({ type: "heartbeat", phase: "streaming" });
  assert.equal(budget.snapshot().reconnects, 2);
  assert.equal(budget.deadline(), 917000);
  now += 20000;
  assert.equal(budget.deadline(), 917000);
  budget.observe(error);
  now += 90000;
  assert.equal(budget.deadline(), 945000);
  budget.close();
  assert.equal(budget.snapshot().reconnecting, false);
  const single = createNetworkBudget(900000, 180000, () => {}, () => now);
  single.observe(error);
  now += 60000;
  assert.equal(single.deadline(), 930000);
  now = 931000;
  single.observe(error);
  assert.equal(single.snapshot().count, 1);
});

test("Only untouched subscription reviews with a terminal transport failure qualify", () => {
  const base = { errors: ["workspace routing discovery failed"] };
  assert.equal(canRetryReview(base, 31000, "subscription"), true);
  assert.equal(canRetryReview(base, 29000, "subscription"), false);
  for (const route of ["relay", "local"]) assert.equal(canRetryReview(base, 60000, route), false);
  for (const override of [
    { ok: true }, { timedOut: true }, { aborted: true }, { actionCount: 1 }, { finalMessage: "partial" },
    { usage: { output_tokens: 1 } }, { failure: { category: "access-policy" } },
    { errors: ["Reconnecting... 1/5", "failed to compile"] },
    { errors: ["401 unauthorized", ...base.errors] }, { errors: ["quota exceeded"] },
  ]) assert.equal(canRetryReview({ ...base, ...override }, 60000, "subscription"), false);
  assert.equal(networkReason("Falling back from WebSockets to HTTPS transport."), "https_fallback");
});

test("Console shows time left, live credit and retry indicators for the selected turn", () => {
  const html = buildUiHtml();
  const ctx = vm.createContext({ esc: String, fmtDur: ms => String(ms) });
  vm.runInContext(html.slice(html.indexOf("function networkInfo"), html.indexOf("function commandBadge")), ctx);
  const network = { baseDeadlineAt: 100000, windowStart: 2000, reconnecting: true,
    capMs: 30000, bankedMs: 0, count: 2, reconnects: 1, reason: "routing" };
  const line = ctx.networkInfo({ status: "running", network }, 5000);
  assert.match(line, /剩余 98000.*正在重连.*路由发现失败.*重连 1 次.*已补偿 3000/);
  assert.doesNotMatch(ctx.networkInfo({ status: "failed", network }), /剩余|正在重连/);
});
