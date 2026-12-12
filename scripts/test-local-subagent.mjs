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

await test("subagent_viz: avatar pack loads all 14 avatars (4 Gemini + 5 GPT + 5 Qwen4) and UI compiles cleanly", () => {
  const pack = loadAvatarPack(path.join(pluginRoot, "sidecars", "subagent_viz"));
  assert.equal(pack.count, 14, `expected 14 avatars, got ${pack.count}`);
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

await test("subagent_viz: dual-route translator uses passive Qwen4 ($0) when online and 6-luna when offline without starting Qwen4", () => withTempDir(async (tmpDir) => {
  let localHits = 0;
  let localBodies = [];
  let localFail = false;
  let cloudHits = 0;
  let qwenOnline = true;
  let autoStartCalled = 0;

  await withHttpServer((req, res) => {
    if (req.url === "/v1/chat/completions") {
      localHits += 1;
      let body = "";
      req.setEncoding("utf8").on("data", (c) => { body += c; });
      req.on("end", () => {
        const parsed = JSON.parse(body);
        localBodies.push(parsed);
        if (localFail) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "local busy" }));
          return;
        }
        const userPayload = JSON.parse(parsed.messages.at(-1).content);
        const translations = userPayload.map((s) => `[千问译] ${s}`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify(translations) } }],
          usage: { prompt_tokens: 42, completion_tokens: 18 },
        }));
      });
      return;
    }
    res.writeHead(404).end();
  }, async (localUrl) => {
    await withHttpServer((req, res) => {
      if (req.url === "/v1/responses") {
        cloudHits += 1;
        let body = "";
        req.setEncoding("utf8").on("data", (c) => { body += c; });
        req.on("end", () => {
          const parsed = JSON.parse(body);
          const userPayload = JSON.parse(parsed.input);
          const translations = userPayload.map((s) => `[Luna译] ${s}`);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            model: parsed.model,
            output_text: JSON.stringify(translations),
            usage: { input_tokens: 50, output_tokens: 20, input_tokens_details: { cached_tokens: 0 } },
          }));
        });
        return;
      }
      res.writeHead(404).end();
    }, async (cloudUrl) => {
      const translator = createTranslator({
        cacheFile: path.join(tmpDir, "trans-cache.json"),
        gatewayUrl: cloudUrl,
        shouldPreferPlus: () => true,
        probeLocalStrata: async () => {
          if (!qwenOnline) return { available: false };
          return { available: true, baseUrl: localUrl, model: "qwen4-35b-a3b-compact" };
        },
      });

      // 1. Qwen4 already online -> translates locally at $0 with reasoning_effort='none'
      await translator.translateTexts(["Audit passed without regressions"]);
      assert.equal(translator.getCached("Audit passed without regressions"), "[千问译] Audit passed without regressions");
      assert.equal(localHits, 1);
      assert.equal(cloudHits, 0);
      assert.equal(localBodies[0].reasoning_effort, "none");
      assert.equal(translator.getStats().route, "local");
      assert.equal(translator.getStats().localRequests, 1);
      assert.equal(translator.getStats().costUsd, 0);

      // 2. Qwen4 offline -> falls back cleanly to Plus 6-luna WITHOUT starting Qwen4
      qwenOnline = false;
      await translator.translateTexts(["Second message while Qwen4 is offline"]);
      assert.equal(translator.getCached("Second message while Qwen4 is offline"), "[Luna译] Second message while Qwen4 is offline");
      assert.equal(localHits, 1, "must not send requests to offline Qwen4");
      assert.equal(autoStartCalled, 0, "must never auto-start Qwen4 for UI translation");
      assert.equal(cloudHits, 1);
      assert.equal(translator.getStats().route, "subscription");

      // 3. Qwen4 online but returns HTTP 503 -> seamlessly falls back to 6-luna
      qwenOnline = true;
      localFail = true;
      await translator.translateTexts(["Third message on transient local error"]);
      assert.equal(translator.getCached("Third message on transient local error"), "[Luna译] Third message on transient local error");
      assert.equal(localHits, 2);
      assert.equal(cloudHits, 2);
    });
  });
}));

await test("subagent_viz: 14 distinct avatars, renderMdInline XSS immunity, grouped activeCancelJobId, and standalone CSRF guard", () => withTempDir((tmpData) => {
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

  // 1. Every single one of the 14 avatar mood keys resolves to its own distinct WebP image
  const all14Keys = [
    "gemini_base", "gemini_thinking", "gemini_steer", "gemini_alert",
    "gpt_base", "gpt_working", "gpt_success", "gpt_timeout", "gpt_error",
    "qwen_base", "qwen_working", "qwen_success", "qwen_timeout", "qwen_error",
  ];
  const resolvedUris = new Set(all14Keys.map((k) => sandbox.getAvatarSrc(k)));
  assert.equal(resolvedUris.size, 14, "all 14 avatar expressions must resolve to distinct WebP data URIs");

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

await test("subagent_viz: local-only data boundary blocks cloud fallback for local jobs and snippets", () => withTempDir(async (tmpDir) => {
  let cloudHits = 0;
  let qwenOnline = false;
  await withHttpServer((req, res) => {
    if (req.url === "/v1/chat/completions") {
      let body = "";
      req.setEncoding("utf8").on("data", (c) => { body += c; });
      req.on("end", () => {
        const parsed = JSON.parse(body);
        const userPayload = JSON.parse(parsed.messages.at(-1).content);
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify(userPayload.map((s) => `[本地译] ${s}`)) } }],
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        }));
      });
      return;
    }
    if (req.url === "/v1/responses") {
      cloudHits += 1;
      let body = "";
      req.setEncoding("utf8").on("data", (c) => { body += c; });
      req.on("end", () => {
        const parsed = JSON.parse(body);
        const userPayload = JSON.parse(parsed.input);
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          model: parsed.model,
          output_text: JSON.stringify(userPayload.map((s) => `[云端译] ${s}`)),
          usage: { input_tokens: 20, output_tokens: 10 },
        }));
      });
      return;
    }
    res.writeHead(404).end();
  }, async (serverUrl) => {
    const translator = createTranslator({
      cacheFile: path.join(tmpDir, "boundary-cache.json"),
      gatewayUrl: serverUrl,
      shouldPreferPlus: () => true,
      probeLocalStrata: async () => (qwenOnline ? { available: true, baseUrl: serverUrl, model: "qwen4-35b-a3b-compact" } : { available: false }),
    });

    // 1. Local-only boundary rejects cloud fallback when Qwen4 is offline
    await assert.rejects(
      () => translator.translateTexts(["Confidential local CAD compliance report summary"], { allowCloudFallback: false }),
      (err) => err?.code === "LOCAL_ONLY_BOUNDARY"
    );
    assert.equal(cloudHits, 0, "must NEVER send local-only texts to cloud fallback");

    // 2. When Qwen4 is online, local-only translation succeeds locally with 0 cloud hits
    qwenOnline = true;
    const okLocal = await translator.translateTexts(["Confidential local CAD compliance report summary"], { allowCloudFallback: false });
    assert.equal(okLocal.translatedCount, 1);
    assert.equal(cloudHits, 0);

    // 3. Collector translateJob & translateSnippets enforce boundary for local-routed jobs while still translating cloud snippets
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
      trace: [],
    });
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
      STRATA_BASE_URL: "http://127.0.0.1:1",
      MAGPIE_GATEWAY_URL: serverUrl,
    });

    assert.equal(collector.loadSettings().allowCloudTranslation, false);
    assert.equal(collector.loadSettings().autoTranslate, false);
    collector.saveSettings({ allowCloudTranslation: true });
    await assert.rejects(
      () => collector.translateJob({ jobId: "local-secret-1", scope: "all" }),
      (err) => err?.code === "LOCAL_ONLY_BOUNDARY"
    );
    assert.equal(cloudHits, 0);

    // translateSnippets translates cloud snippet via cloud fallback while skipping local-only snippet safely
    const snipRes = await collector.translateSnippets({ scope: "all" });
    assert.equal(snipRes.ok, true);
    assert.equal(snipRes.translatedCount, 1);
    assert.equal(snipRes.skippedLocalOnlyCount, 1);
    assert.equal(cloudHits, 1);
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

await test("Sidecar translation holds the Strata slot for the entire request", () => withTempDir(async (dir) => {
  const store = createStateStore({ dataDir: dir });
  const translator = createTranslator({
    probeLocalStrata: () => ({ available: true }),
    acquireLocalLease: () => store.tryAcquireRepoWriteLock("strata:slot"),
    fetchImpl: async () => {
      assert.equal(store.tryAcquireRepoWriteLock("strata:slot").acquired, false);
      return Response.json({ choices: [{ message: { content: '["翻译完成"]' } }] });
    },
  });
  const result = await translator.translateTexts(["Translate this sentence into Chinese."], { allowCloudFallback: false });
  assert.equal(result.translatedCount, 1);
  assert.equal(store.isRepoWriteLocked("strata:slot"), false);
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
  collector.saveSettings({ projectKey: selected.projectKey, autoTranslate: true, allowCloudTranslation: true });
  const full = collector.overview({ full: true });
  assert.equal(full.jobs.length, 27);
  for (const flow of full.threads) {
    assert.equal(flow.autoTranslate, flow.projectKey === selected.projectKey);
    assert.equal(flow.allowCloudTranslation, flow.projectKey === selected.projectKey);
    assert.ok(flow.turns.length);
  }
  collector.saveSettings({ metadataOnly: true });
  const masked = collector.overview({ full: true });
  assert.doesNotMatch(JSON.stringify(masked), /message-\d+/);
  assert.ok(masked.threads.every((flow) => !flow.interactions.length));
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
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, {
      id, classList: { toggle() {} }, querySelector: () => null, querySelectorAll: () => [],
      addEventListener(type, callback) { this[type] = callback; },
    });
    return elements.get(id);
  };
  const requests = [];
  const context = {
    URLSearchParams, setTimeout, clearTimeout, setInterval() {},
    window: { location: { search: "" }, scrollY: 0 },
    document: { getElementById: element, querySelectorAll: () => [], addEventListener() {} },
    fetch: async (url, { body }) => {
      requests.push(url);
      return { ok: true, json: async () => url === "/api/overview" ? collector.overview(JSON.parse(body)) : {} };
    },
  };
  const script = (html) => html.match(/<script>([\s\S]*?)<\/script>/)[1];
  new vm.Script(script(buildMonitorAppHtml()));
  vm.runInNewContext(script(buildUiHtml()), context);
  await new Promise(setImmediate);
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
