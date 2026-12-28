import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_DIRECT_REASONING_EFFORT,
  MAX_DIRECT_FILE_BYTES,
  MAX_DIRECT_TOTAL_BYTES,
  buildLocalProviderOverrides,
  createLocalSlotQueue,
  createStrataLifecycleManager,
  ensureLocalInstructionsFile,
  ensureLocalModelCatalog,
  loadDirectContextFiles,
  normalizeLocalReasoningEffort,
  probeStrataHealth,
  resolveStrataConfig,
  resolveLocalReasoningBudgetTokens,
  runLocalDirectTurn,
  stopStrataServer,
} from "./local-strata.mjs";
import {
  decideTaskRoute,
  formatRouteHeaderLine,
  inferChannelFromModelId,
  isLocalModel,
  parseModelRequest,
} from "./routing-policy.mjs";
import { isDirectChildOfWorktreesDir, resolveWorktreesRoot } from "./git-worktree.mjs";
import { isAllowedStandaloneRequest, loadAvatarPack, loadPluginEnvDefaults } from "../sidecars/subagent_viz/server.mjs";
import { createCodexVizCollector } from "../sidecars/subagent_viz/data-collector.mjs";
import { createTranslator } from "../sidecars/subagent_viz/translator.mjs";
import { buildUiHtml } from "../sidecars/subagent_viz/ui.mjs";
import vm from "node:vm";
import { createStateStore } from "./state-store.mjs";
import { createQuotaCache } from "./quota-cache.mjs";
import { probeLocalGateway } from "./codex-app-client.mjs";
import { buildMonitorAppHtml } from "./mcp-app-ui.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");

let passed = 0;
const testFilter = process.argv[2];
async function test(name, fn) {
  if (testFilter && !name.includes(testFilter)) return;
  await fn();
  passed += 1;
  console.log(`  [PASS] ${name}`);
}

async function withTempDir(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-local-test-"));
  try {
    return await run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withHttpServer(handler, run) {
  const server = http.createServer(handler);
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    return await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
  }
}

function sse(content, finishReason = "stop") {
  return `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: finishReason }] })}\n\ndata: [DONE]\n\n`;
}

async function withMcpServer(dir, baseUrl, run) {
  const child = spawn(process.execPath, [path.join(__dirname, "subagent-mcp-server.mjs"), "--data-dir", dir], {
    cwd: dir,
    env: {
      ...process.env,
      SUBAGENT_HUB_DATA_DIR: dir,
      SUBAGENT_WORKTREE_DIR: path.join(dir, "worktrees"),
      CODEX_HOME: path.join(dir, "codex-home"),
      STRATA_BASE_URL: baseUrl,
      STRATA_AUTO_START: "false",
      MAGPIE_GATEWAY_URL: baseUrl,
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  child.on("error", (error) => { stderr += error.message; });
  child.stdin.on("error", (error) => { stderr += error.message; });
  const lines = createInterface({ input: child.stdout });
  const messages = lines[Symbol.asyncIterator]();
  let seq = 0;

  const exchange = async (line, id) => {
    let timer;
    const reply = async () => {
      for (;;) {
        const { value, done } = await messages.next();
        if (done) assert.fail(`MCP server closed before replying to ${id}: ${stderr}`);
        const frame = JSON.parse(value);
        if (Object.hasOwn(frame, "id")) {
          assert.equal(frame.jsonrpc, "2.0");
          assert.equal(frame.id, id);
          return frame;
        }
      }
    };
    try {
      child.stdin.write(line + "\n");
      return await Promise.race([
        reply(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`MCP reply ${id} timed out: ${stderr}`)), 6000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const call = async (method, params) => {
    const id = ++seq;
    const frame = await exchange(JSON.stringify({ jsonrpc: "2.0", id, method, params }), id);
    assert.equal(frame.error, undefined, JSON.stringify(frame.error));
    return frame.result;
  };
  const tool = (name, args, conversationId) => call("tools/call", {
    name,
    arguments: args,
    _meta: { "com.google.antigravity/conversationId": conversationId },
  });

  try {
    await run({ call, exchange, tool });
  } finally {
    lines.close();
    child.stdin.end();
    const killTimer = setTimeout(() => child.kill(), 4000);
    try {
      await closed;
    } finally {
      clearTimeout(killTimer);
    }
  }
}

console.log("=== Running subagent-hub unit tests ===");

await test("routing-policy: local aliases resolve to local channel ($0) and bypass quota", () => {
  for (const alias of ["local", "qwen", "qwen4", "strata", "qwen4-35b-a3b-compact", "strata/qwen4-35b-a3b-compact"]) {
    assert.equal(isLocalModel(alias), true, `expected isLocalModel(${alias})`);
    const spec = parseModelRequest(alias);
    assert.equal(spec.isLocal, true);
    assert.equal(spec.explicitChannel, "local");
    assert.equal(inferChannelFromModelId(alias), "local");
  }

  const decision = decideTaskRoute({
    model: "local",
    route: "auto",
    reasoningEffort: "low",
    quota: null,
  });
  assert.equal(decision.channel, "local");
  assert.equal(decision.model, "qwen4-35b-a3b-compact");
  assert.equal(decision.estimate, null);
  assert.match(formatRouteHeaderLine(decision), /local-agent.*Local \(\$0\)/);
});

await test("routing-policy: local route rejects images fail-closed and rejects subscription/relay conflict", () => {
  assert.throws(
    () => decideTaskRoute({ model: "local", imagesCount: 1 }),
    /does not support image inputs/i
  );
  assert.throws(
    () => decideTaskRoute({ model: "qwen4", route: "subscription" }),
    /cannot run on route="subscription"/i
  );
});

await test("local-strata: createLocalSlotQueue enforces strict 1-slot FIFO serialization", async () => {
  const queue = createLocalSlotQueue();
  const order = [];
  const l1 = await queue.acquire({ jobId: "j1" });
  order.push("start:j1");
  assert.equal(queue.getStatus().busy, true);
  assert.equal(queue.getStatus().queuedCount, 0);

  const p2 = queue.acquire({ jobId: "j2" }).then((lease) => {
    order.push("start:j2");
    return lease;
  });
  const p3 = queue.acquire({ jobId: "j3" }).then((lease) => {
    order.push("start:j3");
    return lease;
  });
  assert.equal(queue.getStatus().queuedCount, 2);

  l1.release();
  const l2 = await p2;
  assert.deepEqual(order, ["start:j1", "start:j2"]);
  l2.release();
  const l3 = await p3;
  assert.deepEqual(order, ["start:j1", "start:j2", "start:j3"]);
  l3.release();
  assert.equal(queue.getStatus().busy, false);
});

await test("local-strata: ensureLocalModelCatalog + buildLocalProviderOverrides emit valid Codex catalog", () => {
  return withTempDir((tmpDir) => {
    const catalogPath = ensureLocalModelCatalog(tmpDir, "qwen4-35b-a3b-compact", 524288);
    assert.equal(fs.existsSync(catalogPath), true);
    const parsed = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
    assert.equal(parsed.models.length, 1);
    assert.equal(parsed.models[0].slug, "qwen4-35b-a3b-compact");
    assert.equal(parsed.models[0].context_window, 524288);
    assert.equal(parsed.models[0].apply_patch_tool_type, "freeform");
    assert.equal(parsed.models[0].support_verbosity, false);
    assert.equal(parsed.models[0].prefer_websockets, false);

    const instPath = ensureLocalInstructionsFile(tmpDir);
    assert.equal(fs.existsSync(instPath), true);
    const flags = buildLocalProviderOverrides({
      baseUrl: "http://127.0.0.1:8080",
      instructionsPath: instPath,
      catalogPath,
      contextWindow: 524288,
    });
    assert.ok(flags.includes('model_provider="strata"'));
    assert.ok(flags.some((f) => f.includes('http://127.0.0.1:8080/v1')));
    assert.ok(flags.includes("model_context_window=524288"));
    assert.ok(flags.some((f) => f.includes("model_instructions_file=")));
    assert.ok(flags.some((f) => f.includes("model_catalog_json=")));
  });
});

await test("local-strata: normalizeLocalReasoningEffort clamps xhigh/ultra to high", () => {
  assert.equal(normalizeLocalReasoningEffort("none"), "none");
  assert.equal(normalizeLocalReasoningEffort("minimal"), "low");
  assert.equal(normalizeLocalReasoningEffort("xhigh"), "high");
  assert.equal(normalizeLocalReasoningEffort("ultra"), "high");
  assert.equal(normalizeLocalReasoningEffort(undefined), "low");
});

await test("local-strata: runLocalDirectTurn parses SSE stream and preserves append-only messages", async () => {
  const receivedBodies = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      receivedBodies.push(body);
      const isSecond = body.messages.length > 2;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "think" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: isSecond ? "turn2-ok" : "turn1-ok" }, finish_reason: "stop" }] })}\n\n`);
      res.write(
        `data: ${JSON.stringify({
          choices: [],
          usage: {
            prompt_tokens: isSecond ? 120 : 100,
            completion_tokens: 10,
            prompt_tokens_details: { cached_tokens: isSecond ? 105 : 0 },
            completion_tokens_details: { reasoning_tokens: 3 },
          },
          timings: { prompt_per_second: 800, predicted_per_second: 48.5, draft_n: 10, draft_n_accepted: 8 },
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const r1 = await runLocalDirectTurn({ prompt: "hello", baseUrl, reasoningEffort: "low" });
    assert.equal(r1.ok, true);
    assert.equal(r1.finalMessage, "turn1-ok");
    assert.equal(r1.timings.mtpAcceptPct, 80);

    const r2 = await runLocalDirectTurn({
      prompt: "follow-up",
      priorMessages: r1.messages,
      baseUrl,
      reasoningEffort: "none",
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.finalMessage, "turn2-ok");
    assert.equal(r2.usage.cached_input_tokens, 105);
    assert.equal(receivedBodies[1].messages.length, 4);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

await test("git-worktree: SUBAGENT_WORKTREE_DIR override and sensitive path rejection", () => withTempDir((dir) => {
  const dataDir = path.join(dir, "data");
  const customRoot = path.join(dir, "custom", "worktrees");
  const env = { SUBAGENT_WORKTREE_DIR: customRoot };
  assert.equal(resolveWorktreesRoot(dataDir, env), customRoot);
  assert.equal(isDirectChildOfWorktreesDir(path.join(customRoot, "wt_abc123"), dataDir, env), true);
  assert.equal(isDirectChildOfWorktreesDir(path.join(dataDir, "worktrees", "wt_legacy"), dataDir, env), true);
  assert.equal(isDirectChildOfWorktreesDir(path.join(dir, "other", "wt_abc123"), dataDir, env), false);
  assert.equal(isDirectChildOfWorktreesDir(path.join(customRoot, "nested", "wt_abc123"), dataDir, env), false);
  for (const unsafe of ["C:\\", "C:\\Windows\\Temp\\worktrees", "C:\\Program Files\\worktrees", "/etc/worktrees", "\\\\server\\share\\worktrees"]) {
    assert.throws(() => resolveWorktreesRoot(dataDir, { SUBAGENT_WORKTREE_DIR: unsafe }), /unsafe SUBAGENT_WORKTREE_DIR/);
  }
  assert.equal(fs.existsSync(customRoot), false);
}));

await test("direct context files reject UNC, byte overflow, and invalid UTF-8", () => withTempDir((dir) => {
  assert.throws(() => loadDirectContextFiles(["\\\\server\\share\\secret.txt", "unused.txt"], dir), /relative path or a full local file path/);
  assert.throws(() => loadDirectContextFiles(["//server/share/secret.txt"], dir), /relative path or a full local file path/);
  fs.writeFileSync(path.join(dir, "invalid.txt"), Buffer.from([0xc3, 0x28]));
  assert.throws(() => loadDirectContextFiles(["invalid.txt"], dir), /not valid UTF-8/);

  fs.writeFileSync(path.join(dir, "oversize.txt"), Buffer.alloc(MAX_DIRECT_FILE_BYTES + 1, 0x61));
  assert.throws(() => loadDirectContextFiles(["oversize.txt"], dir), new RegExp(`exceeds ${MAX_DIRECT_FILE_BYTES} bytes`));

  const files = ["a.txt", "b.txt", "c.txt", "d.txt"];
  const lastSize = MAX_DIRECT_TOTAL_BYTES - 3 * MAX_DIRECT_FILE_BYTES;
  for (const file of files.slice(0, -1)) {
    fs.writeFileSync(path.join(dir, file), Buffer.alloc(MAX_DIRECT_FILE_BYTES, 0x61));
  }
  const lastFile = path.join(dir, files.at(-1));
  fs.writeFileSync(lastFile, Buffer.alloc(lastSize, 0x62));
  const loaded = loadDirectContextFiles(files, dir);
  assert.deepEqual(loaded.map(({ path: name }) => name), files);
  assert.equal(loaded.reduce((sum, { bytes }) => sum + bytes, 0), MAX_DIRECT_TOTAL_BYTES);
  fs.appendFileSync(lastFile, "b", "utf8");
  assert.throws(() => loadDirectContextFiles(files, dir), new RegExp(`total files payload exceeds ${MAX_DIRECT_TOTAL_BYTES} bytes`));
}));

await test("direct SSE ignores non-object frames and rejects empty streams and invalid JSON", async () => {
  const responses = [
    "data: null\n\ndata: 42\n\ndata: []\n\ndata: {\"choices\":[null]}\n\n" + sse("answer"),
    "data: [DONE]\n\n",
    sse("partial answer", "length"),
    sse("{unfinished", "length"),
    sse("[]"),
    sse('{"ok":true}'),
  ];
  await withHttpServer((req, res) => {
    req.resume();
    res.writeHead(200, { "Content-Type": "text/event-stream" }).end(responses.shift());
  }, async (baseUrl) => {
    const turn = (responseFormat) => runLocalDirectTurn({ prompt: "fixture", baseUrl, responseFormat, timeoutMs: 2000 });
    const result = await turn("text");
    assert.equal(result.ok, true);
    assert.equal(result.finalMessage, "answer");

    const empty = await turn("text");
    assert.equal(empty.ok, false);
    assert.match(empty.errors.join(" "), /empty stream/i);

    const truncated = await turn("text");
    assert.equal(truncated.ok, false);
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.finishReason, "length");
    assert.equal(truncated.finalMessage, "partial answer");

    const incompleteJson = await turn("json_object");
    assert.equal(incompleteJson.ok, false);
    assert.equal(incompleteJson.truncated, true);
    assert.match(incompleteJson.errors.join(" "), /invalid JSON object/);

    const array = await turn("json_object");
    assert.equal(array.ok, false);
    assert.match(array.errors.join(" "), /expected a JSON object/);
    assert.equal((await turn("json_object")).ok, true);
    assert.deepEqual(responses, []);
  });
});

await test("direct SSE fails when only a finish frame or reasoning arrives", async () => {
  const responses = [
    sse(undefined),
    'data: {"choices":[{"delta":{"reasoning_content":"thinking"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  ];
  await withHttpServer((req, res) => {
    req.resume();
    res.writeHead(200, { "Content-Type": "text/event-stream" }).end(responses.shift());
  }, async (baseUrl) => {
    for (const label of ["finish frame", "reasoning"]) {
      const result = await runLocalDirectTurn({ prompt: "fixture", baseUrl, timeoutMs: 2000 });
      assert.equal(result.ok, false, `${label} cannot complete a turn without an answer`);
      assert.match(result.errors.join(" "), /no answer/i);
    }
  });
});

await test("stopStrataServer leaves external processes alone without a managed PID", async () => {
  const baseUrl = "http://127.0.0.1:1";
  const calls = [];
  const result = await stopStrataServer({
    baseUrl,
    force: false,
    execFn: async () => { calls.push("execute"); },
    probeFn: async () => {
      calls.push("probe");
      return { available: true };
    },
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(result, { ok: true, stopped: false, baseUrl, reason: "no_managed_pid" });
});

await test("repo write lease release preserves foreign owners and different job IDs", () => withTempDir((dir) => {
  const store = createStateStore({ dataDir: dir });
  for (const replacement of [{ instanceId: "other-instance" }, { jobId: "other-job" }]) {
    const lease = store.tryAcquireRepoWriteLock(dir, { jobId: "owner-job", cwd: dir });
    assert.equal(lease.acquired, true);
    const readLock = () => JSON.parse(fs.readFileSync(lease.lockPath, "utf8"));
    const expected = { ...readLock(), ...replacement };
    fs.writeFileSync(lease.lockPath, JSON.stringify(expected), "utf8");
    lease.release();
    assert.deepEqual(readLock(), expected);
    fs.unlinkSync(lease.lockPath);
  }
}));

await test("repo write lease release preserves a replacement lease for the same job", () => withTempDir((dir) => {
  const store = createStateStore({ dataDir: dir });
  const options = { jobId: "same-job", cwd: dir };
  const original = store.tryAcquireRepoWriteLock(dir, options);
  assert.equal(original.acquired, true);
  fs.unlinkSync(original.lockPath);

  const replacement = store.tryAcquireRepoWriteLock(dir, options);
  assert.equal(replacement.acquired, true);
  original.release();
  assert.equal(fs.existsSync(replacement.lockPath), true, "an obsolete lease must preserve the replacement");
  assert.equal(store.tryAcquireRepoWriteLock(dir, options).acquired, false);
  replacement.updateJobId("assigned-job");
  assert.equal(JSON.parse(fs.readFileSync(replacement.lockPath, "utf8")).jobId, "assigned-job");
  replacement.release();
  assert.equal(fs.existsSync(replacement.lockPath), false, "the current lease still releases its own lock");
}));

await test("quota invalidate supersedes old in-flight refreshes in memory and on disk", () => withTempDir(async (dir) => {
  const requests = [];
  const cache = createQuotaCache({
    dataDir: dir,
    fetcher: () => new Promise((resolve) => requests.push(resolve)),
  });
  const old = cache.getForPreflight();
  await Promise.resolve();
  cache.invalidate();
  const intermediate = cache.getForPreflight();
  await Promise.resolve();
  cache.invalidate();
  const current = cache.getForPreflight();
  await Promise.resolve();
  assert.equal(requests.length, 3);

  requests[1]({ available: true, accountType: "stale" });
  await Promise.resolve();
  assert.equal(cache.getCached(), null);
  assert.equal(fs.existsSync(cache.cachePath), false);

  const expected = { available: true, accountType: "chatgpt", planType: "plus" };
  requests[2](expected);
  assert.equal((await current).planType, "plus");
  requests[0]({ available: true, accountType: "stale", planType: "free" });
  for (const result of [await old, await intermediate, cache.getCached(), JSON.parse(fs.readFileSync(cache.cachePath, "utf8"))]) {
    assert.equal(result.planType, "plus");
  }
  assert.equal(cache.getCached().stale, false);
}));

await test("stdio MCP returns parse errors, negotiates versions, and strictly validates arguments", () => withTempDir((dir) =>
  withHttpServer((_req, res) => res.writeHead(503).end(), (baseUrl) => withMcpServer(dir, baseUrl, async (mcp) => {
    const malformed = await mcp.exchange('{"jsonrpc":"2.0",', null);
    assert.equal(malformed.error.code, -32700);
    assert.match(malformed.error.message, /parse error/i);
    const negotiated = await mcp.call("initialize", { protocolVersion: "2099-01-01" });
    assert.deepEqual(negotiated.serverInfo, {
      name: "subagent-hub",
      version: JSON.parse(fs.readFileSync(path.join(pluginRoot, "plugin.json"), "utf8")).version,
    });
    assert.equal(negotiated.protocolVersion, "2025-11-25");
    assert.equal((await mcp.call("initialize", { protocolVersion: "2024-11-05" })).protocolVersion, "2024-11-05");

    const extra = await mcp.tool("subagent_list_models", { unexpected: true });
    assert.equal(extra.isError, true);
    assert.match(extra.content[0].text, /subagent_list_models contains an unsupported field "unexpected"/);
    const force = await mcp.tool("subagent_worktree_cleanup", { jobId: "fixture", force: "false" });
    assert.equal(force.isError, true);
    assert.match(force.content[0].text, /subagent_worktree_cleanup\.force must be of type boolean/);
  }))
));

await test("stdio MCP direct hands off async results and protects conversation history", () => withTempDir(async (dir) => {
  const calls = [];
  const { promise: allowHandoff, resolve: releaseHandoff } = Promise.withResolvers();
  try {
    await withHttpServer((req, res) => {
      if (req.url === "/health") return res.end('{"status":"ok"}');
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") return res.writeHead(404).end();
      let body = "";
      req.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
      req.on("end", async () => {
        const { messages } = JSON.parse(body);
        calls.push(messages);
        const prompt = messages.at(-1).content;
        if (prompt === "first question") await allowHandoff;
        res.writeHead(200, { "Content-Type": "text/event-stream" }).end(sse(`reply to ${prompt}`));
      });
    }, (baseUrl) => withMcpServer(dir, baseUrl, async (mcp) => {
      await mcp.call("initialize", { protocolVersion: "2025-11-25" });
      const direct = (prompt, conversation, options = {}) => mcp.tool("subagent_direct", {
        prompt, cwd: dir, sessionKey: "direct-history", timeoutSec: 4, waitMs: 4000, ...options,
      }, conversation);

      const handedOff = await direct("first question", "owner", { waitMs: 0 });
      const running = JSON.parse(handedOff.content[0].text);
      assert.equal(running.status, "running");
      assert.equal(running.kind, "direct");
      assert.match(running.jobId, /^[0-9a-f-]+$/);
      releaseHandoff();
      const claimed = await mcp.tool("subagent_wait", { jobId: running.jobId, waitMs: 4000 }, "owner");
      assert.equal(claimed.isError, false, claimed.content[0].text);
      assert.match(claimed.content[0].text, /reply to first question/);

      const blocked = await direct("foreign reset", "other-conversation", { resetSession: true });
      assert.equal(blocked.isError, true);
      assert.match(blocked.content[0].text, /different conversation/);
      assert.equal(calls.length, 1, "cross-conversation reset must fail before inference");

      const followup = await direct("second question", "owner");
      assert.equal(followup.isError, false, followup.content[0].text);
      assert.deepEqual(calls[1].slice(0, -1), [...calls[0], { role: "assistant", content: "reply to first question" }]);
      assert.equal(calls[1].at(-1).content, "second question");
    }));
  } finally {
    releaseHandoff();
  }
}));

await test("stdio MCP direct returns specific timeout and failure details", () => withTempDir((dir) => {
  let stalled = false;
  return withHttpServer((req, res) => {
    if (req.url === "/health") return res.end('{"status":"ok"}');
    let body = "";
    req.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const prompt = JSON.parse(body).messages.at(-1).content;
      if (prompt === "HTTP failure") return res.writeHead(503).end("model unavailable in fixture");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (prompt === "empty stream") return res.end("data: [DONE]\n\n");
      stalled = true;
      res.write("data: null\n\n");
    });
  }, (baseUrl) => withMcpServer(dir, baseUrl, async (mcp) => {
    await mcp.call("initialize", { protocolVersion: "2025-11-25" });
    for (const [prompt, timeoutSec, expected] of [
      ["empty stream", 2, /empty stream/i],
      ["HTTP failure", 2, /HTTP 503: model unavailable in fixture/],
      ["stalled stream", 1, /timed out/i],
    ]) {
      const result = await mcp.tool("subagent_direct", { prompt, cwd: dir, timeoutSec, waitMs: 4000 });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, expected);
      assert.doesNotMatch(result.content[0].text, /\(empty response\)/);
    }
    assert.equal(stalled, true);
  }));
}));

await test("subagent_viz: avatar pack loads all 15 avatars (4 Gemini + 5 GPT + 5 Qwen4 + Luna) and UI compiles cleanly", () => {
  const pack = loadAvatarPack(path.join(pluginRoot, "sidecars", "subagent_viz"));
  assert.equal(pack.count, 15, `expected 15 avatars, got ${pack.count}`);
  for (const key of ["qwen_base", "qwen_working", "qwen_success", "qwen_timeout", "qwen_error"]) {
    assert.ok(pack.avatars[key]?.startsWith("data:image/webp;base64,"), `missing ${key}`);
  }
  const html = buildUiHtml();
  assert.ok(html.includes("qwen_base"));
  assert.ok(html.includes("Qwen4 本地子代理"));
  assert.ok(html.includes("Subagent Hub 调度台"));
  assert.ok(html.includes("data-strata-action"));
  assert.ok(html.includes("释放显存"));
});

await test("local-strata: lifecycle manager lazy-starts when offline and auto-stops after idle TTL", async () => {
  let running = false;
  let starts = 0;
  let stops = 0;
  const mgr = createStrataLifecycleManager({
    config: {
      baseUrl: "http://127.0.0.1:8080",
      startScript: "dummy.cmd",
      autoStart: true,
      idleStopMs: 80,
      startTimeoutMs: 5000,
    },
    probeFn: async () => ({ available: running, model: "qwen4-35b-a3b-compact", maxContext: 524288 }),
    startFn: async () => {
      starts += 1;
      running = true;
      return { available: true, started: true, pid: 99999, bootMs: 120, model: "qwen4-35b-a3b-compact", maxContext: 524288 };
    },
    stopFn: async () => {
      stops += 1;
      running = false;
      return { ok: true, stopped: true };
    },
  });

  const ready = await mgr.ensureReady();
  assert.equal(ready.available, true);
  assert.equal(ready.autoStarted, true);
  assert.equal(starts, 1);
  assert.equal(mgr.getStatus().managed, true);

  mgr.beginTask();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(stops, 0, "must not auto-stop while a task is active");

  mgr.endTask();
  assert.ok(mgr.getStatus().idleRemainingMs > 0);
  await new Promise((r) => setTimeout(r, 180));
  assert.equal(stops, 1, "should auto-stop after idle TTL expires");
  assert.equal(running, false);
  assert.equal(mgr.getStatus().managed, false);
});

await test("local-strata: ownership guard preserves externally started Strata unless force=true", async () => {
  let running = true;
  let stops = 0;
  const mgr = createStrataLifecycleManager({
    config: {
      baseUrl: "http://127.0.0.1:8080",
      startScript: "dummy.cmd",
      autoStart: true,
      idleStopMs: 60,
      startTimeoutMs: 5000,
    },
    probeFn: async () => ({ available: running, model: "qwen4-35b-a3b-compact", maxContext: 524288 }),
    startFn: async () => {
      throw new Error("should not call startFn when already running");
    },
    stopFn: async () => {
      stops += 1;
      running = false;
      return { ok: true, stopped: true };
    },
  });

  const ready = await mgr.ensureReady();
  assert.equal(ready.autoStarted, false);
  assert.equal(mgr.getStatus().managed, false);
  mgr.beginTask();
  mgr.endTask();
  await new Promise((r) => setTimeout(r, 140));
  assert.equal(stops, 0, "external Strata instance must NEVER be auto-stopped");

  const safeStop = await mgr.stop({ force: false });
  assert.equal(safeStop.stopped, false);
  assert.equal(safeStop.reason, "external_instance_preserved");

  const manualForceStop = await mgr.stop({ reason: "manual_control", force: true });
  assert.equal(manualForceStop.stopped, true);
  assert.equal(stops, 1);
});

await test("subagent_viz: collector ingests local direct jobs with $0 cost", () => withTempDir((tmpData) => {
  const store = createStateStore({ dataDir: tmpData });
  const now = new Date().toISOString();
  store.upsertJob({
    jobId: "local-direct-1",
    kind: "direct",
    mode: "direct",
    status: "completed",
    ok: true,
    model: "qwen4-35b-a3b-compact",
    route: "local",
    routeReason: "local_strata_direct",
    reasoningEffort: "none",
    sandbox: "read-only",
    cwd: tmpData,
    startedAt: now,
    updatedAt: now,
    finishedAt: now,
    durationMs: 410,
    estimatedCostUsd: 0,
    tokenUsage: {
      inputTokens: 5896,
      cachedInputTokens: 5866,
      uncachedInputTokens: 30,
      outputTokens: 5,
      reasoningOutputTokens: 0,
      contextWindow: 524288,
    },
    trace: [],
  });
  const collector = createCodexVizCollector({
    SUBAGENT_HUB_DATA_DIR: tmpData,
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(tmpData, "sidecar_data", "subagent-hub", "subagent_viz", "data"),
    CODEX_HOME: path.join(tmpData, "codex-home"),
  });
  const snap = collector.collect({ scope: "all" });
  const job = snap.jobs.find((j) => j.jobId === "local-direct-1");
  assert.ok(job, "expected local-direct-1 in collector snapshot");
  assert.equal(job.route, "local");
  assert.equal(job.mode, "direct");
  assert.equal(job.cost.actualUsd, 0);
  assert.equal(job.tokenUsage.cachedInputTokens, 5866);
}));

await test("Sidecar translation never inherits legacy automatic consent or sends when disabled", () => withTempDir(async (dir) => {
  const store = createStateStore({ dataDir: dir });
  store.upsertJob({
    jobId: "offline", conversationId: "sample", kind: "direct", model: "qwen4", route: "local",
    cwd: dir, prompt: "Check a private document offline", startedAt: new Date().toISOString(), status: "completed", ok: true,
  });
  let requests = 0;
  await withHttpServer((_req, res) => {
    requests += 1;
    res.writeHead(503).end();
  }, async (serverUrl) => {
    const sidecarDir = path.join(dir, "sidecar_data");
    const env = {
      SUBAGENT_HUB_DATA_DIR: dir, ANTIGRAVITY_EXECUTABLE_DATA_DIR: sidecarDir, CODEX_HOME: dir,
      MAGPIE_GATEWAY_URL: serverUrl, STRATA_BASE_URL: serverUrl,
    };
    const collector = createCodexVizCollector(env);
    const { projectKey, id } = collector.collect().threads[0];
    fs.mkdirSync(sidecarDir, { recursive: true });
    fs.writeFileSync(path.join(sidecarDir, "settings.json"), JSON.stringify({
      translationView: "bilingual", autoTranslate: true, allowCloudTranslation: false,
      projects: { [projectKey]: { autoTranslate: true, allowCloudTranslation: true } },
    }));
    assert.equal(collector.loadSettings().translationView, "bilingual");
    assert.equal(collector.loadSettings().subscriptionSolUpgradeToAstra, true);
    collector.saveSettings({ subscriptionSolUpgradeToAstra: true });
    assert.equal(collector.loadSettings().subscriptionSolUpgradeToAstra, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "routing-settings.json"), "utf8")).subscriptionSolUpgradeToAstra, true);
    collector.saveSettings({ subscriptionSolUpgradeToAstra: false });
    assert.equal(collector.loadSettings().subscriptionSolUpgradeToAstra, false);
    assert.equal(collector.collect().threads[0].autoTranslate, false);
    assert.equal((await collector.translateJob({ flowId: id, automatic: true })).skipped, true);
    collector.saveSettings({ projectKey, autoTranslate: true });
    assert.equal(collector.collect().threads[0].autoTranslate, true);
    collector.saveSettings({ translationView: "en" });
    assert.equal((await collector.translateJob({ flowId: id, automatic: true })).skipped, true);
    collector.saveSettings({ translationView: "zh" });
    for (const override of [{ SUBAGENT_DISABLE_TRANSLATION: "true" }, { SUBAGENT_HISTORY_MODE: "metadata" }]) {
      const locked = createCodexVizCollector({ ...env, ...override });
      locked.saveSettings({ metadataOnly: false, translationDisabled: false, projectKey, autoTranslate: true });
      assert.equal(locked.collect().threads[0].autoTranslate, false);
      await assert.rejects(locked.translateJob({ flowId: id }), /禁止|仅元数据/);
      await assert.rejects(locked.translateSnippets({ flowIds: [id] }), /禁止|仅元数据/);
    }
    assert.equal(requests, 0);
  });
}));

await test("subagent_viz: 15 distinct avatars, renderMdInline XSS immunity, grouped activeCancelJobId, and standalone CSRF guard", () => withTempDir((tmpData) => {
  const html = buildUiHtml();
  const pack = loadAvatarPack(path.join(pluginRoot, "sidecars", "subagent_viz"));

  // Extract esc, renderMdInline, and getAvatarSrc from inline script and execute in isolated VM
  const escMatch = html.match(/function esc\(str\)\s*\{[\s\S]*?\n    \}/);
  const mdMatch = html.match(/function renderMdInline\(raw\)\s*\{[\s\S]*?\n    \}/);
  const avMatch = html.match(/function getAvatarSrc\(key\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(escMatch && mdMatch && avMatch, "expected esc, renderMdInline, and getAvatarSrc in UI HTML");

  const sandbox = { state: { avatars: pack.avatars } };
  vm.createContext(sandbox);
  vm.runInContext(`${escMatch[0]}\n${mdMatch[0]}\n${avMatch[0]}`, sandbox);

  // 1. Every single one of the 15 avatar mood keys resolves to its own distinct WebP image
  const all15Keys = [
    "luna_base", "gemini_base", "gemini_thinking", "gemini_steer", "gemini_alert",
    "gpt_base", "gpt_working", "gpt_success", "gpt_timeout", "gpt_error",
    "qwen_base", "qwen_working", "qwen_success", "qwen_timeout", "qwen_error",
  ];
  const resolvedUris = new Set(all15Keys.map((k) => sandbox.getAvatarSrc(k)));
  assert.equal(resolvedUris.size, 15, "all 15 avatar expressions must resolve to distinct WebP data URIs");
  sandbox.state.data = { meta: { settings: { avatarExpressions: false } } };
  for (const key of all15Keys) {
    assert.equal(sandbox.getAvatarSrc(key), pack.avatars[key.split("_")[0] + "_base"]);
  }

  // 2. renderMdInline blocks backtick attribute-breakout XSS and URL emphasis mangling
  const xssAttempt = '[click](https://a.com/`x" onclick="alert(1)`/**bold**)';
  const renderedXss = sandbox.renderMdInline(xssAttempt);
  assert.doesNotMatch(renderedXss, /"\s+onclick="/i, "must never allow attribute breakout from inline code inside href");
  assert.doesNotMatch(renderedXss, /href="[^"]*<(?:code|strong)/i, "must never inject HTML tags inside href attribute");
  assert.equal(sandbox.renderMdInline("[bad](javascript:alert(1))"), "bad");
  const safeRichLink = sandbox.renderMdInline("[**bold** `code`](https://example.com/a_b)");
  assert.match(safeRichLink, /^<a class="md-link" href="https:\/\/example\.com\/a_b"[^>]*><strong>bold<\/strong> <code class="md-code">code<\/code><\/a>$/);

  // 3. Grouped conversation flow targets the running job for cancellation even when a later job already completed
  const store = createStateStore({ dataDir: tmpData });
  store.upsertJob({
    jobId: "job-running-older",
    conversationId: "conv-group-1",
    kind: "delegate",
    status: "running",
    ok: null,
    ownerPid: process.pid,
    model: "gpt-6.2-sol",
    route: "subscription",
    sandbox: "read-only",
    cwd: tmpData,
    startedAt: "2026-12-08T00:00:01.000Z",
    updatedAt: "2026-12-08T00:00:05.000Z",
    trace: [],
  });
  store.upsertJob({
    jobId: "job-done-newer",
    conversationId: "conv-group-1",
    kind: "delegate",
    status: "completed",
    ok: true,
    model: "gpt-6.1-terra",
    route: "subscription",
    sandbox: "workspace-write",
    cwd: tmpData,
    worktreePath: path.join(tmpData, "wt-1"),
    startedAt: "2026-12-08T00:00:02.000Z",
    updatedAt: "2026-12-08T00:00:04.000Z",
    finishedAt: "2026-12-08T00:00:04.000Z",
    durationMs: 2000,
    trace: [],
  });
  const collector = createCodexVizCollector({
    SUBAGENT_HUB_DATA_DIR: tmpData,
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(tmpData, "sidecar_data"),
    CODEX_HOME: path.join(tmpData, "codex-home"),
  });
  const snap = collector.collect({ scope: "all" });
  const flow = snap.threads.find((t) => t.id === "conv:conv-group-1");
  assert.ok(flow);
  assert.equal(flow.status, "running");
  assert.equal(flow.activeCancelJobId, "job-running-older");
  assert.deepEqual(flow.runningJobIds, ["job-running-older"]);
  assert.equal(flow.activeWorktreeJobId, "job-done-newer");

  // 4. Standalone CSRF / Origin guard rejects missing token and cross-origin requests
  const tok = "secret-standalone-token";
  assert.equal(isAllowedStandaloneRequest({ headers: {} }, tok), false);
  assert.equal(isAllowedStandaloneRequest({ headers: { "x-sidecar-token": "wrong" } }, tok), false);
  assert.equal(isAllowedStandaloneRequest({ headers: { "x-sidecar-token": tok, origin: "https://evil.example" } }, tok), false);
  assert.equal(isAllowedStandaloneRequest({ headers: { "x-sidecar-token": tok, "sec-fetch-site": "cross-site" } }, tok), false);
  assert.equal(isAllowedStandaloneRequest({ headers: { "x-sidecar-token": tok, origin: "http://127.0.0.1:3789", "sec-fetch-site": "same-origin" } }, tok), true);
}));

await test("git-worktree & routing-policy: missing drive root falls back without hanging and Astra/custom-provider guards fail closed", () => withTempDir((tmpData) => {
  // Find an unused drive letter on Windows (or nonexistent mount on POSIX)
  let missingRoot = "/nonexistent-mount-subagent/wt";
  if (process.platform === "win32") {
    for (const letter of ["Z", "Y", "X", "W", "V", "Q", "B"]) {
      if (!fs.existsSync(`${letter}:\\`)) {
        missingRoot = `${letter}:\\nonexistent-subagent\\worktrees`;
        break;
      }
    }
  }
  const t0 = Date.now();
  const fallbackWt = resolveWorktreesRoot(tmpData, { SUBAGENT_WORKTREE_DIR: missingRoot });
  assert.ok(Date.now() - t0 < 500, "resolveWorktreesRoot must terminate immediately on missing drive roots");
  assert.equal(fallbackWt, path.resolve(tmpData, "worktrees"));

  // Astra + route='local' must throw fail-closed instead of routing Astra to local Qwen4
  assert.throws(
    () => decideTaskRoute({ model: "astra", route: "local" }),
    /Astra .* cannot use route="local"/i
  );
  assert.throws(
    () => decideTaskRoute({ model: "my-provider/gpt-6.3-astra", route: "subscription" }),
    /custom provider model .* cannot run on Plus subscription/i
  );
  assert.throws(
    () => parseModelRequest("local/gpt-6.3-astra"),
    /Astra .* cannot use a local\/strata provider prefix/i
  );
  assert.equal(isLocalModel("local/gpt-6.3-astra"), false);
  assert.equal(isLocalModel("local/gpt-6.2-astra"), false);

  // Third-party custom provider containing 'qwen4-' must NOT be hijacked to local 127.0.0.1:8080
  const thirdPartyQwen = parseModelRequest("openrouter/qwen4-35b-a3b-compact");
  assert.equal(thirdPartyQwen.family, "custom");
  assert.equal(thirdPartyQwen.explicitChannel, "custom");
  assert.equal(isLocalModel("openrouter/qwen4-35b-a3b-compact"), false);
}));

await test("local-strata: reasoningBudgetTokens reserves answer headroom for thinking and stays omitted for effort='none'", () => {
  assert.equal(DEFAULT_DIRECT_REASONING_EFFORT, "none");
  assert.equal(resolveLocalReasoningBudgetTokens({ reasoningEffort: "none", maxTokens: 384 }), null);
  // Auto headroom reserves answer space so thinking cannot exhaust max_tokens
  const b384 = resolveLocalReasoningBudgetTokens({ reasoningEffort: "low", maxTokens: 384 });
  assert.ok(b384 >= 64 && b384 <= 288, `expected safe headroom inside 384, got ${b384}`);
  const b4096 = resolveLocalReasoningBudgetTokens({ reasoningEffort: "low", maxTokens: 4096 });
  assert.equal(b4096, 3584);
  // Explicit 0 disables budget; explicit positive clamps below maxTokens
  assert.equal(resolveLocalReasoningBudgetTokens({ reasoningEffort: "low", maxTokens: 1024, reasoningBudgetTokens: 0 }), 0);
  assert.equal(resolveLocalReasoningBudgetTokens({ reasoningEffort: "low", maxTokens: 1024, reasoningBudgetTokens: 512 }), 512);
  assert.equal(resolveLocalReasoningBudgetTokens({ reasoningEffort: "low", maxTokens: 384, reasoningBudgetTokens: 999 }), 352);
  assert.throws(
    () => resolveLocalReasoningBudgetTokens({ reasoningEffort: "low", maxTokens: 1024, reasoningBudgetTokens: -5 }),
    /non-negative integer/i
  );
});

await test("local-strata: runLocalDirectTurn surfaces mid-stream SSE error frames and forwards reasoning_budget_tokens", async () => {
  const receivedBodies = [];
  const sseResponses = [
    `data: ${JSON.stringify({ error: { type: "structured_output_failed", code: "structured_output_failed", message: "structured output was incomplete (finish_reason=length); increase the output budget" } })}\n\ndata: [DONE]\n\n`,
    sse('{"ok":true}'),
    sse('{"ok":true}'),
  ];
  await withHttpServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (c) => { body += c; });
    req.on("end", () => {
      receivedBodies.push(JSON.parse(body));
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(sseResponses.shift());
    });
  }, async (baseUrl) => {
    const failed = await runLocalDirectTurn({
      prompt: "extract json",
      baseUrl,
      reasoningEffort: "low",
      maxTokens: 384,
      responseFormat: "json_object",
      timeoutMs: 2000,
    });
    assert.equal(failed.ok, false);
    assert.match(failed.errors.join(" "), /structured_output_failed/i);
    assert.match(failed.errors.join(" "), /finish_reason=length/i);
    assert.doesNotMatch(failed.errors.join(" "), /empty stream/i);
    assert.equal(receivedBodies[0].reasoning_effort, "low");
    assert.equal(receivedBodies[0].reasoning_budget_tokens, 250);

    // Default effort='none' omits reasoning_budget_tokens
    const defaultTurn = await runLocalDirectTurn({
      prompt: "extract json",
      baseUrl,
      responseFormat: "json_object",
      timeoutMs: 2000,
    });
    assert.equal(defaultTurn.ok, true);
    assert.equal(receivedBodies[1].reasoning_effort, "none");
    assert.equal(Object.hasOwn(receivedBodies[1], "reasoning_budget_tokens"), false);

    // Explicit reasoningBudgetTokens=0 disables budget
    const disabledBudget = await runLocalDirectTurn({
      prompt: "extract json",
      baseUrl,
      reasoningEffort: "low",
      reasoningBudgetTokens: 0,
      maxTokens: 512,
      responseFormat: "json_object",
      timeoutMs: 2000,
    });
    assert.equal(disabledBudget.ok, true);
    assert.equal(receivedBodies[2].reasoning_budget_tokens, 0);
  });
});

await test("Sidecar translation uses relay Luna for local, Plus, mixed and filtered snippet requests", () => withTempDir(async (tmpDir) => {
  const calls = [];
  const paths = [];
  await withHttpServer((req, res) => {
    paths.push(req.url);
    if (req.url === "/v1/responses") {
      let body = "";
      req.setEncoding("utf8").on("data", (c) => { body += c; });
      req.on("end", () => {
        const parsed = JSON.parse(body);
        calls.push(parsed);
        const userPayload = JSON.parse(parsed.input);
        res.writeHead(200, {
          "Content-Type": "application/json",
          "x-magpie-provider": "my-codex",
          "x-magpie-model": parsed.model,
        }).end(JSON.stringify({
          model: "gpt-6-luna",
          output_text: JSON.stringify(userPayload.map((s) => `[云端译] ${s}`)),
          usage: { input_tokens: 20, output_tokens: 10 },
        }));
      });
      return;
    }
    res.writeHead(404).end();
  }, async (serverUrl) => {
    const dataDir = path.join(tmpDir, "hub-data");
    const store = createStateStore({ dataDir });
    const now = new Date().toISOString();
    store.upsertJob({
      jobId: "local-secret-1",
      conversationId: "conv-local-only",
      kind: "direct",
      mode: "direct",
      status: "completed",
      ok: true,
      model: "qwen4-35b-a3b-compact",
      route: "local",
      prompt: "Analyze confidential offline PLM export failure log",
      cwd: tmpDir,
      startedAt: now,
      updatedAt: now,
      finishedAt: now,
      durationMs: 400,
      trace: [
        { type: "commentary", text: "Checking the spreadsheet for missing fields", ts: now },
        ...["failed", "recovered", "no_match"].map(state => ({
          type: "cmd", ts: now, text: "completed: [exit=1] $ preview",
          diagnostic: { state, command: "private command fixture", summary: "error: private diagnostic fixture" },
        })),
        { type: "cmd", ts: now, text: "completed: [exit=2] $ legacy" },
      ],
    });
    store.saveJobArtifact({ jobId: "local-secret-1", finalMessage: "There are no missing fields" });
    store.upsertJob({
      jobId: "cloud-public-1",
      conversationId: "conv-cloud-only",
      kind: "delegate",
      status: "completed",
      ok: true,
      model: "gpt-6.2-sol",
      route: "subscription",
      prompt: "Refactor public helper utility module for unit tests",
      cwd: tmpDir,
      startedAt: now,
      updatedAt: now,
      finishedAt: now,
      durationMs: 900,
      trace: [],
    });

    const writeConvTranscript = (convId, toolName, jobId, promptText) => {
      const logDir = path.join(tmpDir, "brain", convId, ".system_generated", "logs");
      fs.mkdirSync(logDir, { recursive: true });
      const steps = [
        {
          type: "PLANNER_RESPONSE",
          created_at: now,
          tool_calls: [{ name: toolName, args: { prompt: promptText, cwd: tmpDir } }],
        },
        {
          type: "GENERIC",
          created_at: now,
          content: JSON.stringify({ jobId, status: "running" }),
        },
      ];
      fs.writeFileSync(path.join(logDir, "transcript.jsonl"), steps.map((s) => JSON.stringify(s)).join("\n"), "utf8");
    };
    writeConvTranscript("conv-local-only", "subagent_direct", "local-secret-1", "Analyze confidential offline PLM export failure log");
    writeConvTranscript("conv-cloud-only", "subagent_delegate", "cloud-public-1", "Refactor public helper utility module for unit tests");

    const collector = createCodexVizCollector({
      SUBAGENT_HUB_DATA_DIR: dataDir,
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(tmpDir, "sidecar_data", "subagent-hub", "subagent_viz", "data"),
      CODEX_HOME: path.join(tmpDir, "codex-home"),
      STRATA_BASE_URL: serverUrl,
      MAGPIE_GATEWAY_URL: serverUrl,
    });

    assert.equal(collector.loadSettings().autoTranslate, false);
    const snippets = await collector.translateSnippets({ flowIds: ["conv:conv-local-only"] });
    assert.equal(snippets.translatedCount, 1);
    assert.deepEqual(JSON.parse(calls[0].input), ["Analyze confidential offline PLM export failure log"]);
    assert.equal((await collector.translateSnippets({ flowIds: [] })).translatedCount, 0);
    const snapshot = collector.collect();
    const { projectKey, processSteps } = snapshot.threads.find((flow) => flow.hasLocal);
    assert.equal(snapshot.traceStats.cmdFailed, 2);
    assert.equal(snapshot.traceStats.cmdRecovered, 1);
    assert.equal(snapshot.traceStats.cmdNoMatch, 1);
    assert.equal(processSteps.find(step => step.kind === "cmd").diagnostic.summary, "error: private diagnostic fixture");
    collector.saveSettings({ projectKey, autoTranslate: true });
    const local = await collector.translateJob({ jobId: "local-secret-1", automatic: true });
    assert.equal(local.stats.route, "relay");
    assert.match(calls.map((call) => call.input).join(" "), /Checking the spreadsheet for missing fields/);
    assert.match(calls.map((call) => call.input).join(" "), /There are no missing fields/);
    assert.doesNotMatch(JSON.stringify(calls), /private (command|diagnostic) fixture/);
    await collector.translateJob({ jobId: "cloud-public-1" });
    assert.match(calls.at(-1).input, /Refactor public helper/);
    for (const [jobId, route, model] of [["local", "local", "qwen4"], ["relay", "relay", "my-codex/gpt-6.3-astra"]]) {
      store.upsertJob({
        jobId, route, model, cwd: tmpDir, conversationId: "mixed", status: "completed", ok: true,
        startedAt: now, prompt: `Perform the ${route} task in a mixed conversation`,
      });
    }
    const mixed = collector.collect().threads.find((flow) => flow.conversationId === "mixed");
    assert.ok(mixed.hasLocal && mixed.hasCloud && mixed.autoTranslate);
    assert.equal((await collector.translateJob({ flowId: mixed.id, jobId: "relay" })).jobId, "relay");
    assert.match(calls.at(-1).input, /Perform the relay task/);
    assert.doesNotMatch(calls.at(-1).input, /Perform the local task/);
    await assert.rejects(collector.translateJob({ flowId: mixed.id, jobId: "cloud-public-1" }), /所选任务/);
    await collector.translateJob({ flowId: mixed.id, automatic: true });
    assert.match(calls.at(-1).input, /Perform the local task/);
    assert.doesNotMatch(calls.at(-1).input, /Perform the relay task/);
    assert.ok(paths.every((url) => url === "/v1/responses"));
    assert.ok(calls.every((call) => call.stream === true && call.model === "my-codex/gpt-6-luna" && call.reasoning.effort === "low"));
    assert.ok(collector.collect().threads.every((flow) => flow.promptZh?.startsWith("[云端译]")));
    collector.saveSettings({ alwaysObserver: true, autoTranslate: true });
    const sent = calls.length;
    for (const dataPolicy of ["local-only", "no-relay"]) {
      store.patchJobsByPredicate(j => j.jobId === "local", j => {
        j.dataPolicy = dataPolicy;
        j.prompt = "Keep this revised task private even when translation is on";
      });
      const flow = collector.collect().threads.find(f => f.id === mixed.id);
      assert.equal(flow.relayBlocked, true);
      assert.equal(flow.observerEnabled, false);
      assert.throws(() => collector.observe({ action: "digest", flowId: flow.id, projectKey }), /禁止/);
      await assert.rejects(collector.translateJob({ flowId: flow.id }), /forbids/);
      assert.equal((await collector.translateSnippets({ flowIds: [flow.id] })).translatedCount, 0);
      assert.equal(calls.length, sent);
    }
  });
}));

await test("stdio MCP direct defaults to reasoningEffort='none', forwards reasoningBudgetTokens, and surfaces SSE stream errors", () => withTempDir((dir) => {
  const bodies = [];
  return withHttpServer((req, res) => {
    if (req.url === "/health") return res.end('{"status":"ok"}');
    let body = "";
    req.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      bodies.push(parsed);
      const prompt = parsed.messages.at(-1).content;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (prompt === "trigger-structured-error") {
        return res.end(`data: ${JSON.stringify({ error: { type: "structured_output_failed", code: "structured_output_failed", message: "structured output was incomplete (finish_reason=length)" } })}\n\ndata: [DONE]\n\n`);
      }
      res.end(sse('{"ok":true}'));
    });
  }, (baseUrl) => withMcpServer(dir, baseUrl, async (mcp) => {
    await mcp.call("initialize", { protocolVersion: "2025-11-25" });

    const def = await mcp.tool("subagent_direct", {
      prompt: "default-none-check",
      cwd: dir,
      responseFormat: "json_object",
      waitMs: 4000,
    });
    assert.equal(def.isError, false, def.content[0].text);
    assert.equal(bodies[0].reasoning_effort, "none");
    assert.equal(Object.hasOwn(bodies[0], "reasoning_budget_tokens"), false);

    const errTurn = await mcp.tool("subagent_direct", {
      prompt: "trigger-structured-error",
      cwd: dir,
      reasoningEffort: "low",
      reasoningBudgetTokens: 256,
      maxTokens: 512,
      responseFormat: "json_object",
      waitMs: 4000,
    });
    assert.equal(errTurn.isError, true);
    assert.equal(bodies[1].reasoning_effort, "low");
    assert.equal(bodies[1].reasoning_budget_tokens, 256);
    assert.match(errTurn.content[0].text, /structured_output_failed/);
    assert.doesNotMatch(errTurn.content[0].text, /empty stream/i);
  }));
}));

await test("subagent_viz: loadPluginEnvDefaults merges mcp_config.json env without overriding explicit env or placeholders", () => withTempDir((dir) => {
  fs.writeFileSync(
    path.join(dir, "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        "subagent-hub": {
          env: {
            SUBAGENT_WORKTREE_DIR: "/custom/worktrees",
            STRATA_START_SCRIPT: "/custom/start-server.cmd",
            STRATA_BASE_URL: "http://127.0.0.1:8080",
            IGNORED_PLACEHOLDER: "${PLUGIN_DATA}/ignored",
          },
        },
      },
    }),
    "utf8"
  );
  const merged = loadPluginEnvDefaults(dir, {
    STRATA_BASE_URL: "http://127.0.0.1:9999",
    SUBAGENT_WORKTREE_DIR: "",
  });
  assert.equal(merged.SUBAGENT_WORKTREE_DIR, "/custom/worktrees");
  assert.equal(merged.STRATA_START_SCRIPT, "/custom/start-server.cmd");
  assert.equal(merged.STRATA_BASE_URL, "http://127.0.0.1:9999");
  assert.equal(merged.IGNORED_PLACEHOLDER, undefined);
}));

await test("DAG waits survive promotion, failures stop dependencies, incomplete streams are unusable", () => withTempDir(async (dir) => {
  const received = [];
  await withHttpServer((req, res) => {
    if (req.method === "GET") return res.end('{"status":"ok"}');
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const prompt = JSON.parse(body).messages.at(-1).content;
      received.push(prompt);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (prompt === "first") return setTimeout(() => res.end(sse("parent")), 180);
      if (prompt === "cut") return res.end(sse("partial", "length"));
      if (prompt === "unknown-stop") return res.end(sse("partial", "server_overloaded"));
      if (prompt === "eof") return res.end('data: {"choices":[{"delta":{"content":"prefix"}}]}\n\n');
      if (prompt === "malformed") return res.end("data: {not-json}\n\n" + sse("suffix"));
      res.end(sse("child"));
    });
  }, (url) => withMcpServer(dir, url, async (mcp) => {
    const launch = (prompt, waitMs) => mcp.tool("subagent_batch", {
      waitMs, tasks: [{ id: "A", kind: "direct", prompt }, { id: "B", kind: "direct", prompt: "follow", dependsOn: ["A"] }],
    });
    const jobs = (await launch("first", 0)).structuredContent.jobIds;
    const result = await mcp.tool("subagent_wait", { jobId: jobs[1], waitMs: 2200 });
    assert.match(result.content[0].text, /child/);
    assert.match(received[1], /parent/);
    const cut = await launch("cut", 2000);
    assert.equal(cut.isError, true);
    assert.equal(cut.structuredContent.failedCount, 2);
    assert.equal(received.length, 3);
    const invalid = await mcp.tool("subagent_direct", { prompt: "ignored", upstreamJobIds: [cut.structuredContent.jobIds[0]] });
    assert.equal(invalid.isError, true);
    for (const prompt of ["eof", "malformed", "unknown-stop"]) {
      const reply = await mcp.tool("subagent_direct", { prompt });
      assert.equal(reply.isError, true);
    }
    const cancelled = (await launch("first", 0)).structuredContent;
    const stop = await mcp.tool("subagent_wait", { jobId: cancelled.jobIds[1], cancel: true });
    assert.equal(JSON.parse(stop.content[0].text).status, "cancelled");
    await mcp.tool("subagent_wait", { jobId: cancelled.jobIds[0], waitMs: 2000 });
  }));
}));

await test("Large batch replies page complete Unicode results without resetting claims", () => withTempDir(async (dir) => {
  const long = "中文🙂".repeat(54000);
  await withHttpServer((req, res) => {
    req.resume();
    res.end(req.method === "GET" ? '{"status":"ok"}' : sse(long));
  }, (url) => withMcpServer(dir, url, async (mcp) => {
    const batch = await mcp.tool("subagent_batch", { tasks: [{ id: "big", kind: "direct", prompt: "big" }], waitMs: 4000 });
    assert.ok(Buffer.byteLength(JSON.stringify(batch)) < 512 * 1024);
    const entry = batch.structuredContent.tasks[0];
    assert.equal(entry.paged, true);
    let offset = 0;
    let output = "";
    while (offset !== null) {
      const reply = await mcp.tool("subagent_wait", { jobId: entry.jobId, resultOffset: offset });
      const page = JSON.parse(reply.content[0].text);
      assert.equal(page.offset, offset);
      assert.doesNotMatch(page.output, /\uFFFD/);
      output += page.output;
      offset = page.nextOffset;
    }
    assert.ok(output.endsWith(long));
    assert.equal((await mcp.tool("subagent_wait", { jobId: entry.jobId })).isError, true);
  }));
}));

await test("Strata health rejects HTML, manual start works with auto-start off and transient failure retains ownership", async () => {
  await withHttpServer((request, response) => {
    if (request.url === "/v1/models") response.writeHead(503);
    response.end('{"status":"ok","loaded":false}');
  }, async (baseUrl) => {
    const gateway = await probeLocalGateway(baseUrl);
    assert.equal(gateway.responding, true);
    assert.equal(gateway.reachable, false);
    const loading = await probeStrataHealth({ baseUrl });
    assert.equal(loading.responding, true);
    assert.equal(loading.available, false);
  });
  await withHttpServer((_req, res) => res.end("<html>loading</html>"), async (baseUrl) => {
    assert.equal((await probeStrataHealth({ baseUrl })).available, false);
  });
  const config = { ...resolveStrataConfig({}), idleStopMs: 0 };
  assert.equal(config.autoStart, false);
  let starts = 0;
  const manager = createStrataLifecycleManager({
    config, probeFn: async () => ({ available: false }),
    startFn: async () => ({ available: true, started: Boolean(++starts), pid: process.pid }),
    stopFn: async () => ({ ok: true, stopped: true }),
  });
  await assert.rejects(manager.ensureReady(), /disabled/);
  assert.equal((await manager.ensureReady({ manual: true })).available, true);
  await manager.reconcile();
  assert.equal(manager.getStatus().managed, true);
  assert.equal(starts, 1);
  await manager.shutdown();
});

await test("Sidecar translation is independent of the Strata slot", () => withTempDir(async (dir) => {
  const store = createStateStore({ dataDir: dir });
  const lease = store.tryAcquireRepoWriteLock("strata:slot");
  assert.ok(lease.acquired);
  const translator = createTranslator({
    probeLocalStrata: () => assert.fail("must not probe Qwen4"),
    acquireLocalLease: () => assert.fail("must not acquire Strata slot"),
    shouldPreferPlus: () => assert.fail("must not check Plus quota"),
    fetchImpl: async (_url, { body }) => {
      assert.equal(JSON.parse(body).model, "my-codex/gpt-6-luna");
      return Response.json({ model: "my-codex/gpt-6-luna", output_text: '["翻译完成"]' },
        { headers: { "x-magpie-provider": "my-codex" } });
    },
  });
  try {
    const result = await translator.translateTexts(["Translate this sentence into Chinese."]);
    assert.equal(result.translatedCount, 1);
    assert.equal(store.isRepoWriteLocked("strata:slot"), true);
  } finally {
    lease.release();
  }
}));

await test("Sidecar keeps empty conversations empty, summarizes parallel failures and avoids repeat bodies", () => withTempDir((dir) => {
  const store = createStateStore({ dataDir: dir });
  const stamp = (seconds) => new Date(1_700_000_000_000 + seconds * 1000).toISOString();
  for (const [jobId, start, end, ok] of [["one", 0, 9, false], ["two", 1, 4, true]]) {
    store.upsertJob({
      jobId, status: ok ? "completed" : "failed", ok, model: "sol", route: "subscription", conversationId: "demo",
      batchId: "dual", startedAt: stamp(start), finishedAt: stamp(end), updatedAt: stamp(end), durationMs: (end - start) * 1000,
      quotaUsage: { measured: true, used5hPct: 1, usedWeeklyPct: 1 }, prompt: "synthetic task",
    });
  }
  const collector = createCodexVizCollector({
    SUBAGENT_HUB_DATA_DIR: dir, ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(dir, "sidecar_data"), CODEX_HOME: dir,
  });
  assert.equal(collector.collect({ scope: "current", conversationId: "missing" }).summary.totalJobs, 0);
  const snapshot = collector.overview();
  const flow = snapshot.threads[0];
  assert.equal(flow.status, "partial_failure");
  assert.equal(flow.ok, false);
  assert.equal(flow.durationMs, 9000);
  assert.equal(flow.computeMs, 12000);
  assert.equal(flow.quotaUsage, null);
  assert.equal(collector.overview({ revision: snapshot.meta.revision }).unchanged, true);
  collector.saveSettings({ metadataOnly: true });
  assert.equal(collector.collect().threads[0].prompt, null);
}));

await test("Sidecar projects isolate translation preferences, selections load details, exports include all jobs", () => withTempDir((dir) => {
  const store = createStateStore({ dataDir: dir });
  for (let index = 0; index < 27; index++) {
    store.upsertJob({
      jobId: `flow-${index}`, status: "completed", ok: true, prompt: `message-${index}`,
      model: "sol", route: "subscription", cwd: path.join(dir, `project-${index % 2}`),
      conversationId: `conversation-${index}`, startedAt: new Date(Date.now() - index * 1000).toISOString(),
    });
  }
  const collector = createCodexVizCollector({
    SUBAGENT_HUB_DATA_DIR: dir, ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(dir, "sidecar_data"), CODEX_HOME: dir,
  });
  const initial = collector.overview();
  assert.equal(initial.jobs.length, 24);
  assert.equal(initial.summary.totalJobs, 27);
  const selected = initial.threads.find((flow) => flow.summaryOnly);
  assert.ok(selected.projectKey);
  const next = collector.overview({ revision: initial.meta.revision, selectedFlowId: selected.id });
  assert.ok(next.threads.find((flow) => flow.id === selected.id).turns.length);
  collector.saveSettings({ projectKey: selected.projectKey, autoTranslate: true });
  const full = collector.overview({ full: true });
  assert.equal(full.jobs.length, 27);
  for (const flow of full.threads) {
    assert.equal(flow.autoTranslate, flow.projectKey === selected.projectKey);
    assert.equal(Object.hasOwn(flow, "allowCloudTranslation"), false);
    assert.ok(flow.turns.length);
  }
  collector.saveSettings({ metadataOnly: true });
  const masked = collector.overview({ full: true });
  assert.doesNotMatch(JSON.stringify(masked), /message-\d+/);
  assert.ok(masked.threads.every((flow) => !flow.interactions.length));
}));

async function mountSidecarUi(handleRequest) {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, {
      id, classList: { toggle() {} }, querySelector: () => null, querySelectorAll: () => [],
      addEventListener(type, callback) { this[type] = callback; },
    });
    return elements.get(id);
  };
  const context = {
    URLSearchParams, setTimeout() {}, clearTimeout() {}, setInterval() {},
    window: { location: { search: "" }, scrollY: 0 },
    document: { getElementById: element, querySelectorAll: () => [], addEventListener() {} },
    fetch: async (url, { body }) => {
      const response = await handleRequest(url, JSON.parse(body || "{}"));
      return { ok: true, json: async () => response };
    },
  };
  const script = (html) => html.match(/<script>([\s\S]*?)<\/script>/)[1];
  new vm.Script(script(buildMonitorAppHtml()));
  vm.runInNewContext(script(buildUiHtml()), context);
  await new Promise(setImmediate);
  return element;
}

await test("Task rows isolate 5h estimates and reprice all relay attempts with the dashboard multiplier", () => withTempDir(async (dir) => {
  const store = createStateStore({ dataDir: dir });
  const collector = createCodexVizCollector({
    SUBAGENT_HUB_DATA_DIR: dir, ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(dir, "sidecar_data"), CODEX_HOME: dir,
  });
  const usage = { inputTokens: 100000, cachedInputTokens: 50000, outputTokens: 10000 };
  const relay = { route: "relay", model: "sol", usage, estimatedCostUsd: 999 };
  const put = (jobId, props) => store.upsertJob({ jobId, conversationId: "demo", model: "sol", route: "subscription",
    status: "completed", ok: true, startedAt: new Date().toISOString(), prompt: jobId, ...props });
  put("quota", { quotaUsage: { basis: "per_job", measured: true, used5hPct: 0 } });
  put("estimate", { routeEstimate: { estimated5hPct: 5.4 }, quotaUsage: { basis: "account_window", used5hPct: 4 } });
  put("mixed", { route: "relay", attempts: [{ route: "subscription", model: "sol", estimate: { estimated5hPct: 2 } }, relay, relay] });
  put("missing", { route: "relay", attempts: [relay, { ...relay, usage: null }] });
  put("legacy", { route: "relay", tokenUsage: usage });
  put("unknown", { route: "relay", model: "unknown-price", tokenUsage: usage });
  put("local", { route: "local" });
  collector.saveSettings({ multiplier: 0.5 });
  const rows = () => Object.fromEntries(collector.overview().threads[0].turns.map(t => [t.jobId, t.taskUsage]));
  const data = rows();
  assert.deepEqual(data.quota.plus, { measured: true, pct: 0 });
  assert.deepEqual(data.estimate.plus, { measured: false, pct: 5.4 });
  assert.equal(data.mixed.plus.pct, 2);
  assert.equal(data.missing.relay.usd, null);
  assert.equal(data.unknown.relay.usd, null);
  assert.deepEqual(data.local, {});
  assert.ok(Math.abs(data.legacy.relay.usd - 0.1025) < 1e-8);
  assert.ok(Math.abs(data.mixed.relay.usd - 0.205) < 1e-8);
  const element = await mountSidecarUi((url, request) => url === "/api/overview" ? collector.overview(request) : {});
  const html = element("main").innerHTML;
  assert.doesNotMatch(html, /未知路线/);
  assert.match(html, /5h ≈5.4%/);
  assert.match(html, /同期账户使用了 4%，可能包含其他任务/);
  assert.match(html, /5h 0%/);
  assert.match(html, /面板倍率 ×0.5">≈\$0.205/);
  assert.match(html, /中转 —/);
  collector.saveSettings({ multiplier: 0 });
  assert.equal(rows().mixed.relay.usd, 0);
}));

await test("A translation timeout stays with its task and does not block siblings or cause automatic retries", () => withTempDir(async (dir) => {
  const store = createStateStore({ dataDir: dir });
  for (const [index, jobId] of ["first", "second"].entries()) {
    store.upsertJob({
      jobId, cwd: dir, model: "sol", route: "subscription", conversationId: "demo",
      status: "completed", ok: true, startedAt: new Date(1700000000000 + index * 1000).toISOString(),
      prompt: "Translate this report for " + jobId,
    });
  }
  const collector = createCodexVizCollector({
    SUBAGENT_HUB_DATA_DIR: dir, ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(dir, "sidecar_data"), CODEX_HOME: dir,
  });
  collector.saveSettings({ alwaysAutoTranslate: true });
  const calls = [];
  const element = await mountSidecarUi((url, request) => {
    if (url === "/api/overview") return collector.overview(request);
    if (url === "/api/translate") {
      calls.push([request.jobId, request.manual]);
      return request.manual ? { ok: true } : { ok: false, error: "timeout-" + request.jobId };
    }
    return {};
  });
  const select = async value => {
    element("job-target").change({ target: { value } });
    element("refresh-btn").click();
    await new Promise(setImmediate);
  };
  assert.match(element("main").innerHTML, /timeout-second/);
  await select("first");
  assert.match(element("main").innerHTML, /timeout-first/);
  assert.doesNotMatch(element("main").innerHTML, /timeout-second/);
  await select("second");
  element("translate-job-btn").click();
  await new Promise(setImmediate);
  assert.doesNotMatch(element("main").innerHTML, /timeout-second/);
  assert.deepEqual(calls, [["second", false], ["first", false], ["second", true]]);
}));

await test("Sidecar translation UI confirms local transfers, clears automatic errors and supports retry", () => withTempDir(async (dir) => {
  const store = createStateStore({ dataDir: dir });
  store.upsertJob({
    jobId: "local", kind: "direct", cwd: dir, model: "qwen4", route: "local", conversationId: "demo",
    status: "completed", ok: true, startedAt: new Date().toISOString(), prompt: "Translate a sample report",
  });
  const collector = createCodexVizCollector({
    SUBAGENT_HUB_DATA_DIR: dir, ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(dir, "sidecar_data"), CODEX_HOME: dir,
  });
  const attempts = [];
  const element = await mountSidecarUi((url, request) => {
    if (url === "/api/overview") return collector.overview(request);
    if (url === "/api/settings") return collector.saveSettings(request);
    if (url === "/api/translate") {
      attempts.push(request);
      return { ok: false, error: "HTTP 503" };
    }
    return {};
  });
  const click = async (button) => {
    element(button).click();
    await new Promise(setImmediate);
  };
  assert.match(element("main").innerHTML, /GPT-6 Luna · 中转站/);
  assert.doesNotMatch(element("main").innerHTML, /toggle-cloud-trans|仅本地翻译/);
  await click("toggle-auto-trans");
  assert.equal(attempts.length, 0);
  await click("toggle-auto-trans");
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].manual, false);
  assert.match(element("main").innerHTML, /已保留原文：HTTP 503/);
  assert.match(element("main").innerHTML, /Translate a sample report/);
  await click("toggle-auto-trans");
  assert.doesNotMatch(element("main").innerHTML, /HTTP 503/);
  await click("translate-job-btn");
  assert.equal(attempts.length, 1);
  await click("translate-job-btn");
  assert.equal(attempts[1].manual, true);
  assert.equal(attempts[1].jobId, "local");
  assert.match(element("main").innerHTML, /重试翻译/);
  await click("translate-snippets-btn");
  assert.equal(attempts.length, 2);
  await click("translate-snippets-btn");
  assert.deepEqual(attempts[2].flowIds, ["conv:demo"]);
  await click("toggle-avatarExpressions");
  assert.equal(collector.loadSettings().avatarExpressions, false);
  for (const key of ["alwaysAutoTranslate", "alwaysObserver"]) {
    await click("toggle-" + key);
    assert.equal(collector.loadSettings()[key], false);
    await click("toggle-" + key);
    assert.equal(collector.loadSettings()[key], true);
    assert.match(element("main").innerHTML, key === "alwaysObserver" ? /全局观察已开/ : /全局自动翻译已开/);
    if (key === "alwaysObserver") {
      assert.match(element("main").innerHTML, /data-av-key="luna_base"/);
      assert.match(element("main").innerHTML, /<option>可爱<\/option>/);
      element("luna-style").change({ target: { value: "可爱" } });
      await new Promise(setImmediate);
      assert.equal(collector.overview().threads[0].style, "可爱");
    }
    await click("toggle-" + key);
    assert.equal(collector.loadSettings()[key], false);
  }
}));

await test("Sidecar runtime reselects filtered details and ties mutation buttons to one job", () => withTempDir(async (dir) => {
  const store = createStateStore({ dataDir: dir });
  for (const [jobId, project, status] of [["live", "first", "running"], ["writer", "first", "failed"], ["other", "second", "completed"]]) {
    store.upsertJob({
      jobId, cwd: path.join(dir, project), model: "sol", route: "subscription", ownerPid: process.pid,
      conversationId: project, status, ok: status === "completed", startedAt: new Date().toISOString(),
      prompt: `detail for ${jobId}`, worktreePath: jobId === "writer" ? path.join(dir, "tree") : null,
      worktreeBase: "fedcba987654321", changedFiles: jobId === "writer" ? [{ path: "app.txt", status: "M" }] : [],
    });
  }
  const collector = createCodexVizCollector({
    SUBAGENT_HUB_DATA_DIR: dir, ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(dir, "sidecar_data"), CODEX_HOME: dir,
  });
  const requests = [];
  const element = await mountSidecarUi((url, request) => {
    requests.push(url);
    return url === "/api/overview" ? collector.overview(request) : {};
  });
  assert.match(element("main").innerHTML, /data-cancel-job="live"/);
  assert.doesNotMatch(element("main").innerHTML, /data-integrate-wt-apply=/);
  element("job-target").change({ target: { value: "writer" } });
  assert.match(element("main").innerHTML, /data-integrate-wt-apply="writer"/);
  assert.doesNotMatch(element("main").innerHTML, /data-cancel-job=/);
  assert.match(element("main").innerHTML, /fedcba9876/);
  element("project-filter-select").value = "second";
  element("project-filter-select").change();
  await new Promise(setImmediate);
  assert.match(element("main").innerHTML, /任务详情 · other/);
  assert.doesNotMatch(element("main").innerHTML, /data-integrate-wt-apply=/);
  element("changed-only-toggle").click();
  await new Promise(setImmediate);
  assert.match(element("main").innerHTML, /清除筛选/);
  assert.ok(requests.every((url) => ["/api/avatars", "/api/overview"].includes(url)));
}));

await test("Sidecar pages across projects and lazily backfills replies on selection", () => withTempDir((dir) => {
  const records = Array.from({ length: 65 }, (_, index) => ({
    jobId: `dispatch-${index}`, conversationId: `group-${index}`, status: "completed", ok: true,
    model: "sol", cwd: path.join(dir, index === 64 ? "other" : "first"),
    startedAt: new Date(1_700_000_000_000 - index * 1000).toISOString(),
    updatedAt: new Date(1_700_000_000_500 - index * 1000).toISOString(),
  }));
  fs.writeFileSync(path.join(dir, "jobs.json"), JSON.stringify(records));
  const store = createStateStore({ dataDir: dir });
  store.saveJobArtifact({ jobId: "dispatch-64", finalMessage: "last-page-answer" });
  const collector = createCodexVizCollector({
    SUBAGENT_HUB_DATA_DIR: dir, ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(dir, "sidecar_data"), CODEX_HOME: dir,
  });
  const first = collector.overview();
  assert.equal(first.threads.length, 60);
  assert.equal(first.pageInfo.pages, 2);
  const next = collector.overview({ revision: first.meta.revision, page: 1 });
  assert.equal(next.threads.length, 5);
  assert.doesNotMatch(JSON.stringify(next), /last-page-answer/);
  const detail = collector.overview({ revision: next.meta.revision, page: 1, selectedFlowId: "conv:group-64" });
  assert.match(JSON.stringify(detail.threads.at(-1).interactions), /last-page-answer/);
  const filtered = collector.overview({ revision: detail.meta.revision, project: "other" });
  assert.equal(filtered.pageInfo.matches, 1);
  assert.equal(filtered.threads[0].jobId, "dispatch-64");
}));

assert.ok(passed, `No tests matched ${JSON.stringify(testFilter)}`);
console.log(`ALL_UNIT_TESTS_PASSED: ${passed}/${passed}`);
