import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { mock } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { waitBudgetSec } from "./job-protocol.mjs";
import { matchReceipts, resolveConversationScope } from "./conversation-scope.mjs";
import { declaredOmission, scopeSample, buildTools, createBuildCache, scheduleReminders, verificationInstructions } from "./delegate-policy.mjs";
import { summarizeThroughput } from "./throughput.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createCodexVizCollector, extractParentFollowups } from "../sidecars/subagent_viz/data-collector.mjs";
import { buildTranslationBatches, createTranslator, hashText } from "../sidecars/subagent_viz/translator.mjs";
import {
  buildMergedTelemetry,
  createSessionRegistry,
  createWarmPool,
  startAppServerTurn,
  startCompactTurn,
  validateSessionKey,
} from "./codex-app-client.mjs";
import {
  ALLOWED_REASONING_EFFORTS,
  normalizeModel,
  normalizeReasoningEffort,
  parseJsonlEvents,
  planReview,
  sandboxProxyOverride,
} from "./codex-runner.mjs";
import {
  captureGitSnapshot,
  collectFrozenGitDiff,
  createDetachedWorktree,
  removeDetachedWorktree,
  revertScopedViolations,
  sanitizedGitEnv,
} from "./git-worktree.mjs";
import {
  assertUsableCwd,
  validateLocalContractFiles,
  validateLocalImages,
  validateOutputSchema,
} from "./local-path-guard.mjs";
import { createQuotaCache } from "./quota-cache.mjs";
import {
  ASTRA_RELAY_MODEL,
  ASTRA_SUBSCRIPTION_MODEL,
  DEFAULT_AUDIT_MODEL,
  DEFAULT_AUDIT_REASONING_EFFORT,
  DEFAULT_RELAY_MODEL,
  DEFAULT_SUBSCRIPTION_MODEL,
  decideTaskRoute,
  estimateTaskQuotaCost,
  isAstraModel,
  isAuditTask,
  resolveRoutingConfig,
} from "./routing-policy.mjs";
import { grantDiscard, discardIdentity } from "./discard-approval.mjs";
import { createStateStore } from "./state-store.mjs";
import {
  cleanDiagnosticText,
  createStderrTailBuffer,
  spawnSubprocess,
} from "./subprocess-utils.mjs";
import {
  analyzeTraceVerification,
  buildScopePolicy,
  classifyTestCommand,
  composeGuardedPrompt,
  createVerificationTracker,
  estimateMagpieCostUsd,
  evaluatePathScope,
  formatEstimatedCost,
  isCargoBuild,
  isOutsideRelativePath,
  loadContractFiles,
  matchGlobPattern,
  normalizePreset,
  toRelativeScopePath,
  validatePathPatterns,
} from "./workflow-guards.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_PATH = path.join(__dirname, "subagent-mcp-server.mjs");
const WAIT_SCRIPT_PATH = path.join(__dirname, "wait-job.mjs");

// Keep the legacy routing expectations explicit. The product default is enabled.
process.env.CODEX_SUBSCRIPTION_SOL_UPGRADE_TO_ASTRA = "false";

// ============================================================================
// Mock app-server mode (invoked by MCP integration tests via CODEX_APP_SERVER_ARGV_JSON)
// ============================================================================
if (process.argv.includes("--mock-app-server")) {
  let buf = "";
  let turnSeq = 0;
  let threadCounter = 0;
  const threads = new Map(); // threadId -> { model, sandbox, approvalPolicy, cwd, history, cumIn, cumCached, cumOut }
  const activeTimers = new Map(); // turnId -> { finish, steeredText, timer }

  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

  const handleMsg = (msg) => {
    const { id, method, params } = msg;
    if (method === "initialize") {
      send({ jsonrpc: "2.0", id, result: { userAgent: "mock-codex/0.171.0", codexHome: os.tmpdir() } });
      return;
    }
    if (method === "initialized") return;

    if (method === "account/read") {
      const accountType = process.env.MOCK_ACCOUNT_TYPE || "chatgpt";
      const planType = process.env.MOCK_PLAN_TYPE === "null" ? null : (process.env.MOCK_PLAN_TYPE || "plus");
      send({ jsonrpc: "2.0", id, result: { account: { type: accountType, planType } } });
      return;
    }

    if (method === "model/list") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          data: [
            {
              id: "my-codex/gpt-6.2-sol",
              displayName: "GPT-6.2 Sol",
              description: "Mock primary default",
              defaultReasoningEffort: "high",
              supportedReasoningEfforts: [{ effort: "medium" }, { effort: "high" }, { effort: "xhigh" }],
              isDefault: true,
            },
            {
              id: "my-codex/gpt-6.3-astra",
              displayName: "GPT-6.3 Astra",
              description: "Mock audit & escalation model",
              defaultReasoningEffort: "medium",
              supportedReasoningEfforts: [{ effort: "medium" }, { effort: "high" }, { effort: "xhigh" }, { effort: "ultra" }],
              isDefault: false,
            },
          ],
        },
      });
      return;
    }

    if (method === "account/rateLimits/read") {
      const planType = process.env.MOCK_PLAN_TYPE === "null" ? null : (process.env.MOCK_PLAN_TYPE || "plus");
      const primaryUsed = Number(process.env.MOCK_PRIMARY_USED ?? 25);
      const secondaryUsed = Number(process.env.MOCK_SECONDARY_USED ?? 40);
      const ordinaryAllowed = process.env.MOCK_ORDINARY_ALLOWED !== "false";
      send({
        jsonrpc: "2.0",
        id,
        result: {
          ordinaryUsageAllowed: ordinaryAllowed,
          rateLimits: {
            planType,
            primary: { usedPercent: primaryUsed, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
            secondary: { usedPercent: secondaryUsed, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400 },
          },
          rateLimitResetCredits: { availableCount: 2 },
        },
      });
      return;
    }

    if (["thread/start", "thread/resume", "thread/fork"].includes(method)) {
      const expected = method === "thread/start" && params.ephemeral ? 0 : 80;
      const key = "model_post_turn_compact_threshold_percent=";
      const index = process.argv.findLastIndex(arg => arg.startsWith(key));
      assert.equal(process.argv[index - 1], "-c");
      assert.equal(process.argv[index], key + expected);
    }

    if (method === "thread/start") {
      const procTag = String((process.pid * 2654435761) >>> 0).slice(0, 4).padStart(4, "0");
      const tid = `00000000-${procTag}-4000-8000-${String(++threadCounter).padStart(12, "0")}`;
      const sandboxObj =
        params.sandbox === "workspace-write"
          ? { type: "workspaceWrite", writableRoots: [], networkAccess: false }
          : { type: "readOnly", networkAccess: false };
      threads.set(tid, {
        model: params.model,
        sandbox: sandboxObj,
        approvalPolicy: params.approvalPolicy ?? "never",
        cwd: params.cwd,
        cumIn: 0,
        cumCached: 0,
        cumOut: 0,
        archived: false,
      });
      send({
        jsonrpc: "2.0",
        id,
        result: {
          thread: { id: tid, ephemeral: Boolean(params.ephemeral), cwd: params.cwd, archived: false },
          model: params.model,
          sandbox: sandboxObj,
          approvalPolicy: params.approvalPolicy ?? "never",
        },
      });
      return;
    }

    if (method === "thread/read") {
      const t = threads.get(params.threadId) ?? { cwd: process.cwd(), archived: false };
      send({
        jsonrpc: "2.0",
        id,
        result: { thread: { id: params.threadId, cwd: t.cwd, archived: Boolean(t.archived) } },
      });
      return;
    }

    if (method === "thread/resume") {
      const sandboxObj =
        params.sandbox === "workspace-write"
          ? { type: "workspaceWrite", writableRoots: [], networkAccess: false }
          : { type: "readOnly", networkAccess: false };
      const existing = threads.get(params.threadId) ?? { cumIn: 0, cumCached: 0, cumOut: 0, archived: false };
      existing.model = params.model;
      existing.sandbox = sandboxObj;
      existing.approvalPolicy = params.approvalPolicy ?? "never";
      existing.cwd = params.cwd;
      threads.set(params.threadId, existing);
      send({
        jsonrpc: "2.0",
        id,
        result: {
          thread: { id: params.threadId, ephemeral: false, cwd: params.cwd, archived: false },
          model: params.model,
          sandbox: sandboxObj,
          approvalPolicy: params.approvalPolicy ?? "never",
        },
      });
      return;
    }

    if (method === "thread/fork") {
      const newId = `11111111-1111-4000-8000-${String(++threadCounter).padStart(12, "0")}`;
      const sandboxObj =
        params.sandbox === "workspace-write"
          ? { type: "workspaceWrite", writableRoots: [], networkAccess: false }
          : { type: "readOnly", networkAccess: false };
      threads.set(newId, {
        model: params.model,
        sandbox: sandboxObj,
        approvalPolicy: params.approvalPolicy ?? "never",
        cwd: params.cwd,
        cumIn: 0,
        cumCached: 0,
        cumOut: 0,
        archived: false,
      });
      send({
        jsonrpc: "2.0",
        id,
        result: {
          thread: { id: newId, ephemeral: false, cwd: params.cwd, archived: false },
          model: params.model,
          sandbox: sandboxObj,
          approvalPolicy: params.approvalPolicy ?? "never",
        },
      });
      return;
    }

    if (method === "thread/archive") {
      const t = threads.get(params.threadId);
      if (t) t.archived = true;
      send({ jsonrpc: "2.0", id, result: { archived: true } });
      return;
    }

    if (method === "thread/compact/start") {
      const turnId = `compact_turn_${++turnSeq}`;
      send({ jsonrpc: "2.0", id, result: {} });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: params.threadId, turn: { id: turnId } } });
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "thread/compacted", params: { threadId: params.threadId, turnId } });
        send({
          jsonrpc: "2.0",
          method: "thread/tokenUsage/updated",
          params: {
            threadId: params.threadId,
            turnId,
            tokenUsage: {
              total: { totalTokens: 5000, inputTokens: 4800, cachedInputTokens: 3000, cacheWriteInputTokens: 0, outputTokens: 200, reasoningOutputTokens: 50 },
              last: { totalTokens: 5000, inputTokens: 4800, cachedInputTokens: 3000, cacheWriteInputTokens: 0, outputTokens: 200, reasoningOutputTokens: 50 },
              modelContextWindow: 100000,
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: { threadId: params.threadId, turn: { id: turnId, status: "completed", items: [] } },
        });
      }, 40);
      return;
    }

    if (method === "turn/start") {
      const turnId = `turn_${++turnSeq}`;
      const textInput = params.input.find((b) => b.type === "text")?.text ?? "";
      const imageCount = params.input.filter((b) => b.type === "localImage").length;
      const t = threads.get(params.threadId) ?? { cumIn: 0, cumCached: 0, cumOut: 0, sandbox: { type: "readOnly" } };

      // Simulate early notification before turn/start response (tests replay ordering!)
      send({
        jsonrpc: "2.0",
        method: "item/started",
        params: { threadId: params.threadId, turnId, item: { id: "cmd_1", type: "commandExecution", command: "rg foo" } },
      });
      send({ jsonrpc: "2.0", id, result: { turn: { id: turnId, status: "inProgress" } } });

      if (textInput.includes("[PARTIAL_BEFORE_HANG]")) {
        fs.writeFileSync(path.join(t.cwd, "app.txt"), "partial", "utf8");
      }
      if (textInput.includes("[RECONNECT]")) {
        setTimeout(() => send({ jsonrpc: "2.0", method: "error", params: {
          threadId: params.threadId, turnId, willRetry: true, error: { message: "Reconnecting... 1/5 (workspace routing discovery failed)" },
        }}), 100);
      }
      if (textInput.includes("[ROUTING_DOWN]")) {
        send({ jsonrpc: "2.0", method: "turn/completed", params: {
          threadId: params.threadId, turn: { id: turnId, status: "failed", items: [],
            error: { message: "workspace routing discovery failed", codexErrorInfo: { httpConnectionFailed: {} } } },
        }});
        return;
      }

      // Simulate unattended approval request if requested
      if (textInput.includes("[ASK_APPROVAL]")) {
        send({
          jsonrpc: "2.0",
          id: `srv_req_${turnSeq}`,
          method: "item/commandExecution/requestApproval",
          params: { threadId: params.threadId, turnId, itemId: "cmd_1", availableDecisions: ["accept", "decline"] },
        });
      }

      const isSilentHang = textInput.includes("[SILENT_HANG]");
      const isHeartbeatStream = textInput.includes("[HEARTBEAT_STREAM]");
      const slowMs = isSilentHang ? 10000 : isHeartbeatStream ? 650 : textInput.includes("[SLOW]") ? 1800 : 50;
      const highContext = textInput.includes("[HIGH_CONTEXT]");

      const finish = (status, steeredText = null) => {
        const cur = activeTimers.get(turnId);
        if (cur?.hbInterval) clearInterval(cur.hbInterval);
        activeTimers.delete(turnId);

        // Simulate official Plus subscription hitting mid-turn usageLimitExceeded
        const activeModel = String(params.model || t.model || "");
        if (textInput.includes("[USAGE_LIMIT_ON_SUBSCRIPTION]") && !activeModel.startsWith("my-codex/")) {
          if (textInput.includes("[EDIT_BEFORE_LIMIT]") && t.cwd) {
            fs.writeFileSync(path.join(t.cwd, "partial-before-limit.txt"), "mutated-before-limit\n", "utf8");
            send({
              jsonrpc: "2.0",
              method: "item/completed",
              params: {
                threadId: params.threadId,
                turnId,
                item: {
                  id: "patch_limit_1",
                  type: "fileChange",
                  status: "completed",
                  changes: [{ path: "partial-before-limit.txt", kind: { type: "create" } }],
                },
              },
            });
          }
          send({
            jsonrpc: "2.0",
            method: "turn/completed",
            params: {
              threadId: params.threadId,
              turn: {
                id: turnId,
                status: "failed",
                error: {
                  codexErrorInfo: "usageLimitExceeded",
                  message: "You have hit your ChatGPT Plus Codex usage limit.",
                },
                items: [],
              },
            },
          });
          return;
        }

        t.cumIn += 1000;
        t.cumCached += 800;
        t.cumOut += 100;
        const ctxUsed = highContext ? 85000 : 12000;
        const check = textInput.match(/\[CHECK-(MIXED|RED|GOOD|MISSING|LATE|RECHECK)\]/)?.[1];
        if (check) {
          let itemNumber = 0;
          const emit = item => send({ jsonrpc: "2.0", method: "item/completed", params: {
            threadId: params.threadId, turnId,
            item: { id: "check_" + ++itemNumber, status: "completed", ...item },
          }});
          const edit = value => {
            fs.writeFileSync(path.join(t.cwd, "app.txt"), value + "\n");
            emit({ type: "fileChange", changes: [{ path: "app.txt", kind: { type: "update" } }] });
          };
          const run = file => {
            const env = { ...process.env };
            delete env.NODE_TEST_CONTEXT;
            const { status, stdout } = spawnSync(process.execPath, ["--test", file], {
              cwd: t.cwd, windowsHide: true, env, encoding: "utf8",
            });
            emit({ type: "commandExecution", command: "node --test " + file, cwd: t.cwd, exitCode: status, aggregatedOutput: stdout });
          };
          if (check !== "RECHECK") edit(["MIXED", "MISSING", "RED"].includes(check) ? "v2-wrong" : "v2");
          const moduleName = textInput.match(/\[FILES-(front|back)\]/)?.[1];
          if (moduleName) for (const suffix of [".txt", ".test.txt"]) {
            fs.writeFileSync(path.join(t.cwd, moduleName + suffix), "component " + moduleName);
          }
          if (check !== "MISSING") run("critical.test.cjs");
          if (check !== "RED") run("smoke.test.cjs");
          if (check === "LATE") edit("v2-late");
        }
        if (textInput.includes("[EDIT_FILE]") && t.cwd) {
          fs.writeFileSync(path.join(t.cwd, "app.txt"), "edited-by-mock-codex\n", "utf8");
          send({
            jsonrpc: "2.0",
            method: "item/completed",
            params: {
              threadId: params.threadId,
              turnId,
              item: {
                id: "patch_1",
                type: "fileChange",
                status: "completed",
                changes: [{ path: "app.txt", kind: { type: "update" } }],
              },
            },
          });
        }
        if (textInput.includes("[NODE_INPUTS]") ||
            (textInput.includes("Verification only.") && textInput.includes("node --test tests/*.test.ts"))) {
          const ready = ["node_modules/three/index.js", "private/dictionary.json"].every(file => fs.existsSync(path.join(t.cwd, file)));
          if (textInput.includes("[MUTATE_VERIFY]")) fs.appendFileSync(path.join(t.cwd, "app.txt"), "unexpected");
          send({ jsonrpc: "2.0", method: "item/completed", params: {
            threadId: params.threadId, turnId, item: { id: "node_test", type: "commandExecution",
              command: "node --test tests/*.test.ts", exitCode: ready ? 0 : 1, status: "completed",
              aggregatedOutput: ready ? "43 passed" : "Error: ENOENT: no such file or directory, open 'private/dictionary.json'" },
          }});
        }
        if (textInput.includes("[CAPTURE_EDIT]")) {
          for (const file of ["commit.rs", "store.rs", "tests.rs"]) {
            fs.writeFileSync(path.join(t.cwd, "src-tauri/src/continuous_capture", file), "edited " + file + "\n");
          }
        }
        if (textInput.includes("[BUILD_TAURI]")) {
          const out = process.env.CARGO_TARGET_DIR || path.join(t.cwd, "src-tauri/target");
          fs.mkdirSync(out, { recursive: true });
          fs.writeFileSync(path.join(out, "cache.bin"), "build");
          for (const name of ["desktop", "windows"]) {
            fs.writeFileSync(path.join(t.cwd, "src-tauri/gen/schemas", name + "-schema.json"), "{}");
          }
          send({ jsonrpc: "2.0", method: "item/completed", params: {
            threadId: params.threadId, turnId, item: { id: "cargo_test", type: "commandExecution",
              command: "cargo test --offline", exitCode: textInput.includes("[RED_CARGO]") ? 1 : 0, status: "completed" },
          }});
        }
        if (textInput.includes("[EDIT_CARD_ONLY]") && t.cwd) {
          fs.mkdirSync(path.join(t.cwd, "src", "components"), { recursive: true });
          fs.writeFileSync(path.join(t.cwd, "src", "components", "Card.tsx"), "export const Card = () => 'turn1-work';\n", "utf8");
        }
        if (textInput.includes("[FORCE_STAGE_IGNORED]") && t.cwd) {
          execFileSync("git", ["add", "-f", "ignored.css"], { cwd: t.cwd, windowsHide: true, stdio: "ignore" });
        }
        if (textInput.includes("[EDIT_UI_AND_LOGIC]") && t.cwd) {
          fs.mkdirSync(path.join(t.cwd, "src", "server"), { recursive: true });
          fs.mkdirSync(path.join(t.cwd, "src", "components"), { recursive: true });
          fs.mkdirSync(path.join(t.cwd, "src", "styles"), { recursive: true });
          fs.writeFileSync(path.join(t.cwd, "src", "server", "api.js"), "export const ok = true;\n", "utf8");
          fs.writeFileSync(path.join(t.cwd, "src", "components", "Card.tsx"), "export const Card = () => 'ugly-table';\n", "utf8");
          fs.writeFileSync(path.join(t.cwd, "src", "styles", "injected.css"), "body { color: red; }\n", "utf8");
          if (fs.existsSync(path.join(t.cwd, "src", "components", "DirtyUser.tsx"))) {
            fs.writeFileSync(path.join(t.cwd, "src", "components", "DirtyUser.tsx"), "subagent-touched-dirty-user-ui\n", "utf8");
          }
          send({
            jsonrpc: "2.0",
            method: "turn/diff/updated",
            params: {
              threadId: params.threadId,
              turnId,
              diff: [
                "diff --git a/src/server/api.js b/src/server/api.js",
                "+++ b/src/server/api.js",
                "diff --git a/src/components/Card.tsx b/src/components/Card.tsx",
                "+++ b/src/components/Card.tsx",
              ].join("\n"),
            },
          });
        }
        if (textInput.includes("[RUN_RED_GREEN_TESTS]") || textInput.includes("[MOCK_REPAIR]")) {
          send({
            jsonrpc: "2.0",
            method: "item/completed",
            params: {
              threadId: params.threadId,
              turnId,
              item: {
                id: "cmd_red",
                aggregatedOutput: "error: render assertion failed\nAuthorization: Bearer should-never-persist",
                type: "commandExecution",
                command: "node --test tests/render.test.mjs",
                exitCode: 1,
                status: "completed",
              },
            },
          });
          send({ jsonrpc: "2.0", method: "item/started", params: {
            threadId: params.threadId, turnId, item: { id: "cmd_green", type: "commandExecution", command: "node --test tests/render.test.mjs" },
          }});
          if (!textInput.includes("[MOCK_REPAIR]") || textInput.includes("Repair pass:")) send({
            jsonrpc: "2.0",
            method: "item/completed",
            params: {
              threadId: params.threadId,
              turnId,
              item: {
                id: "cmd_green",
                type: "commandExecution",
                command: "node --test tests/render.test.mjs",
                exitCode: 0,
                status: "completed",
              },
            },
          });
        }
        if (textInput.includes("[SANDBOX_BLOCKED]")) {
          send({ jsonrpc: "2.0", method: "item/completed", params: {
            threadId: params.threadId, turnId,
            item: { id: "resources", type: "mcpToolCall", tool: "list_mcp_resources", status: "completed" },
          }});
        }
        send({
          jsonrpc: "2.0",
          method: "item/completed",
          params: {
            threadId: params.threadId,
            turnId,
            item: { id: "cmd_1", type: "commandExecution", command: "rg foo",
              exitCode: textInput.includes("[SANDBOX_BLOCKED]") ? -1 : 0, status: "completed" },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "thread/tokenUsage/updated",
          params: {
            threadId: params.threadId,
            turnId,
            tokenUsage: {
              total: {
                totalTokens: t.cumIn + t.cumOut,
                inputTokens: t.cumIn,
                cachedInputTokens: t.cumCached,
                cacheWriteInputTokens: 0,
                outputTokens: t.cumOut,
                reasoningOutputTokens: 20,
              },
              last: {
                totalTokens: ctxUsed,
                inputTokens: 1000,
                cachedInputTokens: 800,
                cacheWriteInputTokens: 0,
                outputTokens: 100,
                reasoningOutputTokens: 20,
              },
              modelContextWindow: 100000,
            },
          },
        });
        if (textInput.endsWith("[SNAPSHOT_PRODUCER]")) fs.writeFileSync(path.join(t.cwd, "snapshot-only.txt"), "parent");
        if (textInput.endsWith("[SNAPSHOT_OTHER]")) fs.writeFileSync(path.join(t.cwd, "second-only.txt"), "other");
        if (textInput.endsWith("[SNAPSHOT_CONSUMER]")) {
          const fromParents = ["snapshot-only.txt", "second-only.txt"].map((filename) =>
            fs.readFileSync(path.join(t.cwd, filename), "utf8")).join("+");
          fs.writeFileSync(path.join(t.cwd, "derived.txt"), fromParents);
        }
        if (textInput.endsWith("[DIAMOND_ROOT]")) fs.writeFileSync(path.join(t.cwd, "diamond-root.txt"), "A");
        if (textInput.endsWith("[DIAMOND_LEFT]")) {
          const rootVal = fs.readFileSync(path.join(t.cwd, "diamond-root.txt"), "utf8");
          fs.writeFileSync(path.join(t.cwd, "diamond-left.txt"), `${rootVal}-B`);
        }
        if (textInput.endsWith("[DIAMOND_RIGHT]")) {
          const rootVal = fs.readFileSync(path.join(t.cwd, "diamond-root.txt"), "utf8");
          fs.writeFileSync(path.join(t.cwd, "diamond-right.txt"), `${rootVal}-C`);
        }
        if (textInput.endsWith("[DIAMOND_JOIN]")) {
          const joined = ["diamond-root.txt", "diamond-left.txt", "diamond-right.txt"]
            .map((filename) => fs.readFileSync(path.join(t.cwd, filename), "utf8"))
            .join("|");
          fs.writeFileSync(path.join(t.cwd, "diamond-join.txt"), joined);
        }
        if (textInput.includes("[ADD_TEST]")) fs.writeFileSync(path.join(t.cwd, "app.test.js"), "test('platformMigration', () => {});\n");
        const reply = textInput.includes("[MOCK_OBJECTION]")
          ? "[PLAN_OBJECTION] Reorder rows: index 1 targets the wrong platform. Use stable id instead."
          : textInput.endsWith("[MOCK_EVIDENCE]") ? "FACT src/store:17\n" + "detail ".repeat(1600) + "\nRISK stable id unresolved"
          : textInput.includes("[UNDELIVERED_INPUTS]") ? "[UNDELIVERED] Missing dependencies"
          : textInput.includes("[OMIT_TESTS]") ? "108 passed. Dedicated new platform-specific test cases were not added beyond the updated compatibility fixtures."
          : textInput.includes("[MOCK_REPAIR]") && !textInput.includes("Repair pass:") && !textInput.includes("[MISSING_DEP]")
          ? "[TEST_REPAIR] assertion failed"
          : textInput.includes("[MOCK_BLOCK]") && !textInput.includes("Resolve this blocker")
          ? "[TECHNICAL_BLOCKER] test evidence" : JSON.stringify({
          reviewedFile: textInput.endsWith("[SNAPSHOT_REVIEW]")
            ? fs.readFileSync(path.join(t.cwd, "derived.txt"), "utf8")
            : textInput.endsWith("[DIAMOND_JOIN]")
              ? fs.readFileSync(path.join(t.cwd, "diamond-join.txt"), "utf8")
              : null,
          echo: textInput,
          ...(textInput.includes("[CACHE_CHECK]") ? {
            goCache: process.env.GOCACHE, goTmp: process.env.GOTMPDIR,
            cacheExists: fs.existsSync(process.env.GOCACHE) && fs.existsSync(process.env.GOTMPDIR),
          } : {}),
          steered: steeredText,
          images: imageCount,
          sandbox: params.sandboxPolicy?.type ?? t.sandbox?.type,
          networkAccess: params.sandboxPolicy?.networkAccess,
          writableRoots: params.sandboxPolicy?.writableRoots ?? [],
          cwd: t.cwd,
          hasSchema: Boolean(params.outputSchema),
          effort: params.effort,
        });
        send({
          jsonrpc: "2.0",
          method: "item/completed",
          params: {
            threadId: params.threadId,
            turnId,
            item: { id: `msg_${turnSeq}`, type: "agentMessage", phase: "final_answer", text: reply },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: { threadId: params.threadId, turn: { id: turnId, status, items: [] } },
        });
      };

      const entry = { steeredText: null, finish, hbInterval: null };
      if (isHeartbeatStream) {
        entry.hbInterval = setInterval(() => {
          send({
            jsonrpc: "2.0",
            method: "item/reasoning/summaryTextDelta",
            params: { threadId: params.threadId, turnId, delta: "." },
          });
        }, 120);
      }
      if (slowMs > 200 && !isSilentHang && !isHeartbeatStream) {
        send({
          jsonrpc: "2.0",
          method: "turn/plan/updated",
          params: { threadId: params.threadId, turnId, explanation: "Inspecting", plan: [{ step: "Read code", status: "in_progress" }] },
        });
        send({
          jsonrpc: "2.0",
          method: "turn/diff/updated",
          params: { threadId: params.threadId, turnId, diff: "diff --git a/foo.js b/foo.js\n+++ b/foo.js\n" },
        });
      }
      entry.timer = setTimeout(() => finish("completed", entry.steeredText), slowMs);
      activeTimers.set(turnId, entry);
      return;
    }

    if (method === "turn/steer") {
      const entry = activeTimers.get(params.expectedTurnId);
      if (!entry) {
        send({ jsonrpc: "2.0", id, error: { code: -32600, message: "activeTurnNotSteerable" } });
        return;
      }
      entry.steeredText = params.input.find((b) => b.type === "text")?.text ?? "";
      send({ jsonrpc: "2.0", id, result: { turnId: params.expectedTurnId } });
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => entry.finish("completed", entry.steeredText), 60);
      return;
    }

    if (method === "turn/interrupt") {
      const entry = activeTimers.get(params.turnId);
      send({ jsonrpc: "2.0", id, result: {} });
      if (entry) {
        clearTimeout(entry.timer);
        if (entry.hbInterval) clearInterval(entry.hbInterval);
        entry.finish("interrupted", entry.steeredText);
      }
      return;
    }
  };

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      handleMsg(JSON.parse(line));
    }
  });
  process.stdin.on("end", () => process.exit(0));
  process.stdin.resume();
} else {
  // ==========================================================================
  // Main Test Runner
  // ==========================================================================
  const results = [];

  const match = process.argv.find(arg => arg.startsWith("--match="))?.slice(8);
  async function test(name, fn) {
    if (match && !new RegExp(match, "i").test(name)) return;
    const t0 = Date.now();
    try {
      await fn();
      results.push({ name, ok: true, ms: Date.now() - t0 });
      console.log(`  PASS  ${name} (${Date.now() - t0}ms)`);
    } catch (err) {
      results.push({ name, ok: false, ms: Date.now() - t0, err });
      console.error(`  FAIL  ${name}: ${err?.stack || err}`);
    }
  }

  function createMcpClient(extraEnv, extraArgs) {
    const child = spawn(process.execPath, [SERVER_PATH, ...extraArgs], {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: extraEnv.SUBAGENT_HUB_DATA_DIR,
      env: sanitizedGitEnv(extraEnv),
      windowsHide: true,
    });
    let buf = "";
    let seq = 0;
    const pending = new Map();
    const notifications = [];
    let stderr = "";

    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(`RPC error ${msg.error.code}: ${msg.error.message}`));
          else p.resolve(msg.result);
        } else if (msg.method) {
          notifications.push(msg);
        }
      }
    });

    const callWithId = (method, params) => {
      const id = ++seq;
      const promise = new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
      return { id, promise };
    };

    const call = (method, params) => callWithId(method, params).promise;

    const notify = (method, params) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    };

    const callTool = (name, args = {}, meta) =>
      call("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) });

    const closed = new Promise((resolve) => child.once("close", resolve));
    const close = async () => {
      child.stdin.end();
      const killTimer = setTimeout(() => child.kill(), 4000);
      try {
        await closed;
      } finally {
        clearTimeout(killTimer);
      }
    };

    const crash = async () => {
      child.kill();
      await closed;
    };
    return { call, callWithId, notify, callTool, notifications, getStderr: () => stderr, close, crash };
  }

  // --- Unit Tests ---
  console.log("\n[1/2] Unit Tests");

  function plannerStep(content, tool_calls = []) {
    return { type: "PLANNER_RESPONSE", content, tool_calls };
  }

  function followupsAfterResult(steps, options) {
    return extractParentFollowups(
      [{ type: "GENERIC" }, ...steps].map((step, lineIdx) => ({ step, lineIdx })),
      0,
      { terminalAction: "completed", ...options },
    );
  }

  await test("Scheme B keeps the first review and last acceptance", () => {
    const tools = [{ name: "run_command" }];
    const created_at = "2026-12-07T01:00:00Z";
    const followups = followupsAfterResult([
      { ...plannerStep("  开始复核  ", tools), created_at },
      plannerStep("等待本地验证"),
      plannerStep("继续复核", tools),
      plannerStep("  验收通过  "),
    ]);
    const meta = { terminalAction: "completed", source: "transcript_followup" };
    assert.deepEqual(followups, [
      { ts: created_at, role: "parent", action: "parent_ack", label: "签收复核", text: "开始复核", meta },
      { ts: null, role: "parent", action: "parent_accept", label: "验收结论", text: "验收通过", meta },
    ]);
  });

  await test("Scheme B stops at user input, the next Codex dispatch, and the scan limit", () => {
    const acceptance = plannerStep("当前轮次验收完成");
    const later = plannerStep("下一轮的验收");
    assert.deepEqual(
      followupsAfterResult([acceptance, { type: "USER_INPUT" }, later]).map((it) => it.text),
      [acceptance.content],
    );
    const transition = plannerStep("复核完毕，转入下一轮", [{
      name: "call_mcp_tool",
      args: { ServerName: "subagent-hub", ToolName: JSON.stringify("subagent_delegate") },
    }]);
    for (const dispatch of [transition, plannerStep(transition.content, [{ name: "subagent_review" }])]) {
      assert.deepEqual(
        followupsAfterResult([acceptance, dispatch, later]).map(({ action, text }) => [action, text]),
        [["parent_ack", transition.content], ["parent_accept", acceptance.content]],
      );
    }
    assert.deepEqual(
      followupsAfterResult([acceptance, later], { maxScanSteps: 1 }).map((it) => it.text),
      [acceptance.content],
    );
  });

  await test("Scheme B labels timed-out and failed turns", () => {
    for (const [terminalAction, labels] of [
      ["timed_out", ["超时接管", "超时验收"]],
      ["failed", ["异常排查", "异常结案"]],
    ]) {
      const followups = followupsAfterResult([
        plannerStep("开始处理", [{ name: "run_command" }]),
        plannerStep("处理结束"),
      ], { terminalAction });
      assert.deepEqual(followups.map((it) => it.label), labels);
      assert.deepEqual(followups.map((it) => it.meta.terminalAction), [terminalAction, terminalAction]);
    }
  });

  function withTranscriptCollector(run) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-followup-test-"));
    const logDir = path.join(dir, "brain", "test-conversation", ".system_generated", "logs");
    const dataDir = path.join(dir, "plugin-data");
    try {
      fs.mkdirSync(logDir, { recursive: true });
      fs.mkdirSync(dataDir);
      const collector = createCodexVizCollector({
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(dir, "sidecar_data", "subagent-hub", "subagent_viz", "data"),
        SUBAGENT_HUB_DATA_DIR: dataDir,
        CODEX_HOME: path.join(dir, "subagent-home"),
      });
      const writeTranscript = (name, steps) => {
        fs.writeFileSync(path.join(logDir, name), steps.map((step) => step && JSON.stringify(step)).join("\n"), "utf8");
      };
      run({ collector, writeTranscript, jobsFile: path.join(dataDir, "jobs.json"), dir, dataDir });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  await test("Scheme B recovers full transcript text and attaches it once", () => withTranscriptCollector(({
    collector, writeTranscript,
  }) => {
    const jobId = "completed-job";
    const result = { type: "GENERIC", content: JSON.stringify({ jobId, status: "completed", output: "Done" }) };
    const tools = [{ name: "run_command" }];
    const ack = { ...plannerStep("截断的复核", tools), step_index: 40, truncated_fields: ["content"] };
    const accept = { ...plannerStep("截断的验收"), step_index: 50, truncated_fields: ["content"] };
    const fullText = "The review and acceptance findings agree.";
    const created_at = "2026-12-07T01:01:00Z";
    const wait = { name: "subagent_wait", args: { jobId } };
    writeTranscript("transcript.jsonl", [
      plannerStep("", [{ name: "subagent_delegate" }, wait]),
      null,
      result,
      result,
      ack,
      accept,
      { type: "USER_INPUT" },
      plannerStep("", [wait]),
      result,
      plannerStep("重复领取后的验收"),
    ]);
    writeTranscript("transcript_full.jsonl", [
      { ...ack, content: `  ${fullText}  ` },
      { ...accept, content: fullText, created_at },
    ]);
    const [{ interactions, hasUntranslated }] = collector.collect().jobs;
    assert.equal(hasUntranslated, false);
    const followups = interactions.filter((it) => it.meta?.source === "transcript_followup");
    assert.deepEqual(followups, [{
      ts: created_at,
      role: "parent",
      action: "parent_accept",
      label: "验收结论",
      text: fullText,
      meta: { terminalAction: "completed", source: "transcript_followup" },
    }]);
    assert.deepEqual(interactions.map((it) => it.action), [
      "dispatch", "completed", "parent_accept", "wait", "completed", "wait", "completed",
    ]);
  }));

  await test("Dashboard honors stored receipt scope and rejects conflicting transcript association", () => withTranscriptCollector(({
    collector, writeTranscript, jobsFile,
  }) => {
    const jobId = "receipted-job";
    writeTranscript("transcript.jsonl", [
      plannerStep("", [{ name: "subagent_wait", args: { jobId } }]),
      { type: "GENERIC", content: JSON.stringify({ jobId, status: "completed", output: "wrong conversation" }) },
    ]);
    fs.writeFileSync(jobsFile, JSON.stringify([{ jobId, status: "completed", ok: true, observedConversationId: "actual" }]));
    assert.equal(collector.collect({ scope: "current", conversationId: "test-conversation" }).jobs.length, 0);
    const [job] = collector.collect({ scope: "current", conversationId: "actual" }).jobs;
    assert.equal(job.conversationId, "actual");
    assert.equal(job.scopeSource, "transcript");
    assert.doesNotMatch(JSON.stringify(collector.collect().jobs), /wrong conversation/);
  }));

  await test("Persisted job backfills leave cached transcript interactions intact", () => withTranscriptCollector(({
    collector, writeTranscript, jobsFile,
  }) => {
    const jobId = "running-job";
    writeTranscript("transcript.jsonl", [
      plannerStep("", [{ name: "subagent_delegate" }]),
      { type: "GENERIC", content: JSON.stringify({ jobId, status: "running" }) },
    ]);
    const [{ interactions: original }] = collector.collect().jobs;
    fs.writeFileSync(jobsFile, JSON.stringify([{ jobId, status: "completed", ok: true }]), "utf8");
    const [{ interactions: merged }] = collector.collect().jobs;
    assert.deepEqual(merged.map((it) => it.action), ["dispatch", "completed"]);
    assert.notEqual(merged[0], original[0]);
    fs.unlinkSync(jobsFile);
    const [{ interactions: cached }] = collector.collect().jobs;
    assert.deepEqual(cached.map((it) => it.action), ["dispatch"]);
  }));

  await test("Data collector resolves spilled step output.txt and extracts GPT reply + Gemini acceptance", () => withTranscriptCollector(({
    collector, writeTranscript, dir,
  }) => {
    const jobId = "spilled-wait-job";
    const stepDir = path.join(dir, "brain", "test-conversation", ".system_generated", "steps", "58");
    fs.mkdirSync(stepDir, { recursive: true });
    const outputFile = path.join(stepDir, "output.txt");
    fs.writeFileSync(
      outputFile,
      `[Model: gpt-6.2-sol | Reasoning: high | Sandbox: read-only | Duration: 191.1s | Exit: 0 | Job: ${jobId}]\n` +
        `[Route: subscription (plus)]\n` +
        `[Tokens: input=1000, uncached=200, cached=800, output=150, reasoning=30 | Context: 1200/475000]\n\n` +
        `## 结论\n\n这是从落盘 output.txt 恢复的完整审计正文。`,
      "utf8",
    );
    const outsideFile = path.join(dir, "outside-secret.txt");
    fs.writeFileSync(
      outsideFile,
      `[Model: gpt-6.2-sol | Reasoning: high | Sandbox: read-only | Duration: 5.0s | Exit: 0 | Job: outside-job]\n\nSECRET`,
      "utf8",
    );
    writeTranscript("transcript.jsonl", [
      plannerStep("", [{
        name: "call_mcp_tool",
        args: {
          ServerName: JSON.stringify("subagent-hub_subagent-hub"),
          ToolName: JSON.stringify("subagent_delegate"),
          Arguments: JSON.stringify({ prompt: "Audit forwarded phishing email", model: "sol" }),
        },
      }]),
      { type: "GENERIC", content: `Created At: 2026-12-09\n${JSON.stringify({ jobId, status: "running", model: "gpt-6.2-sol" })}` },
      plannerStep("", [{
        name: "call_mcp_tool",
        args: {
          ServerName: JSON.stringify("subagent-hub_subagent-hub"),
          ToolName: JSON.stringify("subagent_wait"),
          Arguments: JSON.stringify({ jobId, waitMs: 0 }),
        },
      }]),
      {
        type: "GENERIC",
        content: `Created At: 2026-12-09\nThe output was large and was saved to: ${pathToFileURL(outputFile).href}`,
      },
      plannerStep("", [{ name: "read_file" }]),
      { type: "GENERIC", content: "read ok" },
      plannerStep("主控已完成最终复核与验收。"),
      { type: "USER_INPUT" },
      plannerStep("", [{
        name: "call_mcp_tool",
        args: {
          ServerName: JSON.stringify("subagent-hub_subagent-hub"),
          ToolName: JSON.stringify("subagent_wait"),
          Arguments: JSON.stringify({ jobId: "outside-job", waitMs: 0 }),
        },
      }]),
      {
        type: "GENERIC",
        content: `The output was large and was saved to: ${pathToFileURL(outsideFile).href}`,
      },
    ]);
    const collected = collector.collect();
    const job = collected.jobs.find((j) => j.jobId === jobId);
    assert.ok(job);
    assert.equal(job.status, "completed");
    assert.equal(job.durationMs, 191100);
    assert.deepEqual(job.interactions.map((it) => it.action), ["dispatch", "wait", "completed", "parent_accept"]);
    assert.equal(job.interactions[1].text, "等待结束 · 总耗时 191s");
    assert.match(job.interactions[2].text, /从落盘 output\.txt 恢复的完整审计正文/);
    assert.equal(job.interactions[3].text, "主控已完成最终复核与验收。");
    const outsideJob = collected.jobs.find((j) => j.jobId === "outside-job");
    assert.ok(outsideJob);
    assert.equal(outsideJob.interactions.some((it) => it.text.includes("SECRET")), false);
  }));

  await test("Data collector parses subagent_batch and multi-job subagent_wait without duplicating acceptance", () => withTranscriptCollector(({
    collector, writeTranscript, dir,
  }) => {
    const jobA = "batch-job-a";
    const jobB = "batch-job-b";
    const stepDir = path.join(dir, "brain", "test-conversation", ".system_generated", "steps", "42");
    fs.mkdirSync(stepDir, { recursive: true });
    const waitOutputFile = path.join(stepDir, "output.txt");
    fs.writeFileSync(
      waitOutputFile,
      JSON.stringify({
        status: "completed",
        mode: "all",
        totalCount: 2,
        completedCount: 2,
        runningCount: 0,
        hasErrors: false,
        results: [
          {
            jobId: jobA,
            status: "completed",
            ok: true,
            isError: false,
            model: "gpt-6.1-terra",
            route: "subscription",
            output: `[Model: gpt-6.1-terra | Reasoning: medium | Sandbox: read-only | Duration: 69.5s | Exit: 0 | Job: ${jobA}]\n\nTask A 诊断报告正文`,
          },
          {
            jobId: jobB,
            status: "completed",
            ok: true,
            isError: false,
            model: "gpt-6.2-sol",
            route: "subscription",
            output: `[Model: gpt-6.2-sol | Reasoning: high | Sandbox: read-only | Duration: 170.3s | Exit: 0 | Job: ${jobB}]\n\nTask B 安全复核结论`,
          },
        ],
        runningJobs: [],
      }),
      "utf8",
    );
    writeTranscript("transcript.jsonl", [
      plannerStep("", [{
        name: "call_mcp_tool",
        args: {
          ServerName: JSON.stringify("subagent-hub_subagent-hub"),
          ToolName: JSON.stringify("subagent_batch"),
          Arguments: JSON.stringify({
            cwd: "C:\\scratch",
            tasks: [
              { id: "scout-a", kind: "delegate", model: "terra", prompt: "Inspect hardware and disk usage" },
              { id: "audit-b", kind: "delegate", model: "sol", dependsOn: ["scout-a"], prompt: "Perform final safety audit" },
            ],
          }),
        },
      }]),
      {
        type: "GENERIC",
        content: JSON.stringify({
          status: "running",
          batchId: "batch_test_1",
          jobIds: [jobA, jobB],
          tasks: [
            { id: "scout-a", jobId: jobA, kind: "delegate", status: "running" },
            { id: "audit-b", jobId: jobB, kind: "delegate", status: "running" },
          ],
        }),
      },
      plannerStep("", [{
        name: "call_mcp_tool",
        args: {
          ServerName: JSON.stringify("subagent-hub_subagent-hub"),
          ToolName: JSON.stringify("subagent_wait"),
          Arguments: JSON.stringify({ jobIds: [jobA, jobB], mode: "all", waitMs: 0 }),
        },
      }]),
      {
        type: "GENERIC",
        content: `The output was large and was saved to: ${pathToFileURL(waitOutputFile).href}`,
      },
      plannerStep("批次全部验收完成并生成报告。"),
    ]);
    const collected = collector.collect();
    assert.equal(collected.threads.length, 1);
    const [thread] = collected.threads;
    assert.equal(thread.id, "conv:test-conversation");
    assert.equal(thread.turnCount, 2);
    const dispatches = thread.interactions.filter((it) => it.action === "dispatch");
    assert.deepEqual(dispatches.map((it) => it.text), [
      "Inspect hardware and disk usage",
      "Perform final safety audit",
    ]);
    const replies = thread.interactions.filter((it) => it.role === "codex" && it.action === "completed");
    assert.deepEqual(replies.map((it) => it.text), ["Task A 诊断报告正文", "Task B 安全复核结论"]);
    const accepts = thread.interactions.filter((it) => it.action === "parent_accept");
    assert.equal(accepts.length, 1);
    assert.equal(accepts[0].text, "批次全部验收完成并生成报告。");
    assert.equal(accepts[0].turnJobId, jobB);
  }));

  await test("Data collector backfills prompt and final reply from SQLite job_artifacts and result_json", () => withTranscriptCollector(({
    collector, dataDir,
  }) => {
    const store = createStateStore({ dataDir });
    store.upsertJob(
      {
        jobId: "sqlite-artifact-job",
        kind: "delegate",
        status: "completed",
        ok: true,
        model: "gpt-6.2-sol",
        cwd: "C:\\workspace",
        prompt: "Persisted prompt from SQLite job record",
        durationMs: 42_000,
      },
      { emitSignal: false },
    );
    store.saveJobArtifact({
      jobId: "sqlite-artifact-job",
      kind: "delegate",
      model: "gpt-6.2-sol",
      finalMessage: "Persisted finalMessage from job_artifacts",
    });
    store.upsertJob(
      {
        jobId: "sqlite-result-only-job",
        kind: "delegate",
        status: "completed",
        ok: true,
        model: "gpt-6.2-sol",
        cwd: "C:\\workspace",
        prompt: "Prompt with result_json fallback",
        durationMs: 18_000,
      },
      {
        emitSignal: false,
        resultPayload: {
          isError: false,
          content: [
            {
              type: "text",
              text: "[Model: gpt-6.2-sol | Reasoning: high | Sandbox: read-only | Duration: 18.0s | Exit: 0]\n\nRecovered summary from result_json",
            },
          ],
        },
      },
    );
    const collected = collector.collect();
    const artJob = collected.jobs.find((j) => j.jobId === "sqlite-artifact-job");
    assert.ok(artJob);
    assert.equal(artJob.interactions[0].text, "Persisted prompt from SQLite job record");
    assert.equal(artJob.interactions[1].text, "Persisted finalMessage from job_artifacts");
    const resJob = collected.jobs.find((j) => j.jobId === "sqlite-result-only-job");
    assert.ok(resJob);
    assert.equal(resJob.interactions[0].text, "Prompt with result_json fallback");
    assert.equal(resJob.interactions[1].text, "Recovered summary from result_json");
  }));

  const translationRelay = "my-codex/gpt-6-luna";

  async function withTranslationCache(run) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-translation-test-"));
    const cacheFile = path.join(dir, "translation-cache.json");
    try {
      await run(cacheFile, () => JSON.parse(fs.readFileSync(cacheFile, "utf8")));
    } finally {
      fs.rmSync(cacheFile, { force: true });
      fs.rmdirSync(dir);
    }
  }

  function translationResponse(translations, provider = "my-codex") {
    return Response.json({
      model: translationRelay,
      output_text: typeof translations === "string" ? translations : JSON.stringify(translations),
      usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 20 }, output_tokens: 30 },
    }, provider ? { headers: { "x-magpie-provider": provider } } : undefined);
  }

  await test("Translation batches honor item and character budgets, including oversized items", () => {
    const items = [10, 10, 10, 10, 10, 3490, 12, 5000, 12].map((length) => ({
      stripped: "x".repeat(length),
    }));
    const batches = buildTranslationBatches(items);
    assert.deepEqual(batches.map((batch) => batch.map((item) => item.stripped.length)), [
      [10, 10, 10, 10], [10, 3490], [12], [5000], [12],
    ]);
    assert.equal(batches[3][0], items[7]);
    assert.deepEqual(buildTranslationBatches(items.slice(0, 4), { maxItems: 3, maxChars: 20 }), [
      items.slice(0, 2), items.slice(2, 4),
    ]);
  });

  await test("Translation uses only relay Luna and reuses only verified relay cache entries", () => withTranslationCache(async (cacheFile, readCache) => {
    const cached = "This sentence already has a translation.";
    const fresh = "This sentence needs a new translation.";
    fs.writeFileSync(cacheFile, JSON.stringify({
      entries: { [hashText(cached)]: { zh: "已有译文" } },
      stats: { requests: 3, model: translationRelay, route: "relay", lastError: "旧错误" },
    }), "utf8");
    const calls = [];
    const translator = createTranslator({
      cacheFile,
      fetchImpl: async (url, { body, signal, redirect }) => {
        assert.equal(new URL(url).pathname, "/v1/responses");
        assert.ok(signal instanceof AbortSignal);
        assert.equal(redirect, "error");
        calls.push(JSON.parse(body));
        return translationResponse(["重新翻译", "新译文"]);
      },
    });
    assert.equal(translator.getCached(cached), null);
    assert.equal(translator.getStats().lastError, null);
    const { results, cachedCount, stats } = await translator.translateTexts([cached, fresh, cached]);
    assert.equal(cachedCount, 0);
    assert.deepEqual(results, { [hashText(cached)]: "重新翻译", [hashText(fresh)]: "新译文" });
    assert.deepEqual(calls.map(({ model }) => model), [translationRelay]);
    assert.equal(calls[0].stream, true);
    assert.deepEqual(JSON.parse(calls[0].input), [cached, fresh]);
    assert.deepEqual(calls[0].reasoning, { effort: "low" });
    assert.equal(stats.requests, 1);
    assert.equal(stats.model, translationRelay);
    assert.equal(stats.route, "relay");
    assert.equal(stats.costUsd, 0.0000232);
    const reopened = createTranslator({ cacheFile, fetchImpl: () => assert.fail("unexpected network request") });
    assert.equal((await reopened.translateTexts([fresh, cached])).cachedCount, 2);
    assert.equal(readCache().stats.cacheHits, 2);
    assert.equal(readCache().stats.relayRequests, 1);
  }));

  await test("Translation rate limits and timeouts fail without retries or cache pollution", () => withTranslationCache(async (cacheFile, readCache) => {
    const calls = [];
    const texts = ["This log entry needs a translation.", "Another log entry needs a translation."];
    const translator = createTranslator({
      cacheFile,
      fetchImpl: async (_url, { body }) => {
        calls.push(JSON.parse(body).model);
        if (calls.length === 1) return new Response("Too many requests", { status: 429 });
        if (calls.length === 2) throw new DOMException("Deadline exceeded", "TimeoutError");
        return translationResponse(["中转译文", "另一条译文"]);
      },
    });
    await assert.rejects(translator.translateTexts(texts), /HTTP 429/);
    await assert.rejects(translator.translateTexts(texts), { name: "TimeoutError" });
    assert.deepEqual(calls, [translationRelay, translationRelay]);
    assert.deepEqual(readCache().entries, {});
    const { stats } = await translator.translateTexts(texts);
    assert.equal(stats.lastError, null);
    assert.equal(stats.relayRequests, 1);
    assert.equal(stats.costUsd, 0.0000232);
    assert.deepEqual(calls, [translationRelay, translationRelay, translationRelay]);
  }));

  await test("Translation rejects unverified routes, contradictory model reports and broken replies", () => withTranslationCache(async (cacheFile) => {
    const text = "Never cache an invalid translation.";
    const headers = { "x-magpie-provider": "my-codex" };
    for (const response of [
      translationResponse(["错用订阅"], "codex"),
      translationResponse(["缺少渠道"], null),
      Response.json({ output_text: '["缺少模型"]' }, { headers }),
      Response.json({ model: "codex/gpt-6-luna", output_text: '["错误渠道"]' }, { headers }),
      Response.json({ model: translationRelay, output_text: '["错误模型"]' },
        { headers: { ...headers, "x-magpie-model": "my-codex/gpt-6.3-astra" } }),
      translationResponse([null]),
      translationResponse([" "]),
      translationResponse(""),
      translationResponse("Invalid output"),
    ]) {
      const translator = createTranslator({ cacheFile, fetchImpl: async () => response });
      await assert.rejects(translator.translateTexts([text]), /中转站|网关/);
      assert.equal(translator.getCached(text), null);
    }
  }));

  await test("Translation persists partial batches and coalesces in-flight callers", () => withTranslationCache(async (cacheFile, readCache) => {
    const texts = Array.from({ length: 7 }, (_, i) => `Translate technical log entry ${i}.`);
    const translated = Array.from({ length: 5 }, (_, i) => `日志条目 ${i}`);
    const calls = [];
    const translator = createTranslator({
      cacheFile,
      fetchImpl: async (_url, { body }) => {
        const { model, input } = JSON.parse(body);
        const inputs = JSON.parse(input);
        calls.push([model, inputs]);
        if (inputs[0] === texts[0]) return translationResponse(translated.slice(0, 4));
        if (inputs.length > 1) {
          assert.equal(readCache().entries[hashText(texts[3])].zh, translated[3]);
          return translationResponse(["条数不符"]);
        }
        if (inputs[0] === texts[4]) return translationResponse([translated[4]]);
        assert.equal(readCache().entries[hashText(texts[4])].zh, translated[4]);
        return new Response("Later item failed", { status: 503 });
      },
    });
    const initial = translator.translateTexts(texts);
    const overlapping = translator.translateTexts(texts);
    await assert.rejects(initial, /HTTP 503/);
    const expected = Object.fromEntries(translated.map((zh, i) => [hashText(texts[i]), zh]));
    assert.deepEqual((await overlapping).results, expected);
    const saved = readCache();
    assert.deepEqual(Object.fromEntries(Object.entries(saved.entries).map(([key, { zh }]) => [key, zh])), expected);
    assert.equal(saved.stats.relayRequests, 3);
    assert.match(saved.stats.lastError, /HTTP 503/);
    assert.deepEqual(calls, [
      [translationRelay, texts.slice(0, 4)],
      [translationRelay, texts.slice(4)],
      [translationRelay, [texts[4]]],
      [translationRelay, [texts[5]]],
    ]);
  }));

  await test("Translation splits malformed batch output into single requests", () => withTranslationCache(async (cacheFile, readCache) => {
    const texts = ["Translate this first log line.", "Translate this second log line."];
    const calls = [];
    const translator = createTranslator({
      cacheFile,
      fetchImpl: async (_url, { body }) => {
        const { input } = JSON.parse(body);
        calls.push(JSON.parse(input));
        if (calls.length === 1) return translationResponse("Malformed batch output");
        if (calls.length === 2) return translationResponse(["第一行"]);
        assert.equal(readCache().entries[hashText(texts[0])].zh, "第一行");
        return translationResponse(["第二行"]);
      },
    });
    const { results, translatedCount } = await translator.translateTexts(texts);
    assert.deepEqual(calls, [texts, [texts[0]], [texts[1]]]);
    assert.deepEqual(results, { [hashText(texts[0])]: "第一行", [hashText(texts[1])]: "第二行" });
    assert.equal(translatedCount, 2);
  }));

  await test("Luna SSE decodes split UTF-8, waits for completion and records usage once", async () => {
    const frames = [
      ": keep-alive",
      'data: {"type":"response.created","response":{"model":"gpt-6-luna"}}',
      'event: response.output_text.delta\r\ndata: {"delta":"[\\"译"}',
      'data: {"type":"response.output_text.delta","delta":"文\\"]"}',
      'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":10,"output_tokens":3}}}',
      "data: [DONE]",
    ];
    const bytes = new TextEncoder().encode(frames.join("\r\n\r\n") + "\r\n\r\n");
    const translator = createTranslator({
      fetchImpl: async (_url, { body, headers }) => {
        assert.equal(JSON.parse(body).stream, true);
        assert.equal(headers.Accept, "text/event-stream");
        return new Response(new ReadableStream({
          start(controller) {
            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
            controller.close();
          },
        }), { headers: { "content-type": "text/event-stream", "x-magpie-provider": "my-codex" } });
      },
    });
    const text = "This sentence needs a streamed translation.";
    const { stats } = await translator.translateTexts([text]);
    assert.equal(translator.getCached(text), "译文");
    assert.equal(stats.requests, 1);
    assert.equal(stats.promptTokens, 10);
    assert.equal(stats.completionTokens, 3);
  });

  await test("Luna allows progressing translations past the idle interval but bounds stalls and total time", async () => {
    const text = "Review all files in this change.";
    for (const mode of ["progress", "idle", "deadline"]) {
      const translator = createTranslator({
        translationIdleMs: 200, translationLimitMs: mode === "deadline" ? 260 : 2000,
        fetchImpl: async (_url, { signal }) => new Response(new ReadableStream({
          start(controller) {
            const emit = frame => controller.enqueue(new TextEncoder().encode(frame + "\n\n"));
            const parts = ['["', "审", "查", "完成", '"]'];
            const timer = setInterval(() => {
              if (mode === "idle") return emit(": keepalive");
              if (parts.length) return emit("data: " + JSON.stringify({ type: "response.output_text.delta", delta: parts.shift() }));
              clearInterval(timer);
              emit('data: {"type":"response.completed","response":{"status":"completed"}}');
              controller.close();
            }, 60);
            signal.addEventListener("abort", () => { clearInterval(timer); controller.error(signal.reason); }, { once: true });
          },
        }), { headers: { "x-magpie-provider": "my-codex", "x-magpie-model": translationRelay } }),
      });
      if (mode === "progress") {
        await translator.translateTexts([text]);
        assert.equal(translator.getCached(text), "审查完成");
      } else {
        await assert.rejects(translator.translateTexts([text]), mode === "idle" ? /未返回新译文/ : /总时限/);
        assert.equal(translator.getCached(text), null);
      }
    }
  });

  await test("Long reviews split at paragraphs, restore code and never cache partial translations", async () => {
    const paragraph = "Review the changed files. ".repeat(70).trim();
    const code = "```js\nconst a = 1;\n```";
    const source = [paragraph, code, paragraph].join("\n\n");
    const calls = [];
    const translator = createTranslator({ fetchImpl: async (_url, { body }) => {
      const [part] = JSON.parse(JSON.parse(body).input);
      calls.push(part);
      if (calls.length === 2) return new Response("", { status: 503 });
      return translationResponse([part.replace(paragraph, "已检查")]);
    } });
    await assert.rejects(translator.translateTexts([source]), /HTTP 503/);
    assert.equal(translator.getCached(source), null);
    await translator.translateTexts([source]);
    assert.equal(translator.getCached(source), ["已检查", code, "已检查"].join("\n\n"));
    assert.ok(calls.every(part => part.length <= 2400 && !part.includes("const a")));
  });

  await test("Luna rejects incomplete and conflicting streams even after valid translation text", async () => {
    const text = "This translation must be verified.";
    const delta = 'data: {"type":"response.output_text.delta","delta":"[\\"部分译文\\"]"}\n\n';
    const headers = { "content-type": "text/event-stream", "x-magpie-provider": "my-codex", "x-magpie-model": translationRelay };
    for (const tail of ["", "[DONE]", "{", '{"type":"error"}', '{"type":"response.failed"}',
      '{"type":"response.incomplete"}', '{"type":"response.completed","response":{"model":"gpt-6.2-sol"}}']) {
      const translator = createTranslator({
        fetchImpl: async () => new Response(delta + (tail ? "data: " + tail + "\n\n" : ""), { headers }),
      });
      await assert.rejects(translator.translateTexts([text]), /中转站|网关/);
      assert.equal(translator.getCached(text), null);
    }
  });

  await test("Luna aliases bypass subscription eligibility and quota estimation", () => {
    const quota = { get planType() { throw Error("unexpected subscription check"); } };
    for (const model of ["luna", "6luna", "6-luna", "gpt-6-luna", "openai/gpt-6-luna", "codex/luna", translationRelay]) {
      assert.equal(normalizeModel(model), translationRelay);
      for (const route of ["auto", "relay"]) {
        const decision = decideTaskRoute({ model, route, quota });
        assert.equal(decision.channel, "relay");
        assert.equal(decision.model, translationRelay);
        assert.equal(decision.estimate, null);
      }
    }
    for (const route of ["subscription", "local"]) {
      assert.throws(() => decideTaskRoute({ model: "luna", route, quota }), /relay-only/);
    }
    assert.throws(() => decideTaskRoute({ model: "local/gpt-6-luna" }), /relay-only/);
  });

  await test("Model aliases & all 8 reasoning efforts", async () => {
    assert.equal(normalizeModel("sol"), "gpt-6.2-sol");
    assert.equal(normalizeModel("sol", { targetRoute: "relay" }), "my-codex/gpt-6.2-sol");
    assert.equal(normalizeModel("luna"), "my-codex/gpt-6-luna");
    assert.equal(normalizeModel("luna", { targetRoute: "relay" }), "my-codex/gpt-6-luna");
    assert.equal(normalizeModel("terra"), "gpt-6.1-terra");
    assert.equal(normalizeModel("terra", { targetRoute: "relay" }), "my-codex/gpt-6.1-terra");
    // Astra is a dual-route 6.3-astra family (Plus subscription first, my-codex relay fallback); legacy 6.2/6 aliases upgrade to 6.3-astra
    assert.equal(normalizeModel("astra"), "gpt-6.3-astra");
    assert.equal(normalizeModel("gpt-6.3-astra"), "gpt-6.3-astra");
    assert.equal(normalizeModel("gpt-6.2-astra"), "gpt-6.3-astra");
    assert.equal(normalizeModel("codex/gpt-6.3-astra"), "gpt-6.3-astra");
    assert.equal(normalizeModel("codex/gpt-6.2-astra"), "gpt-6.3-astra");
    assert.equal(normalizeModel("astra", { targetRoute: "subscription" }), "gpt-6.3-astra");
    assert.equal(normalizeModel("astra", { targetRoute: "relay" }), "my-codex/gpt-6.3-astra");
    assert.equal(normalizeModel("my-codex/gpt-6.3-astra"), "my-codex/gpt-6.3-astra");
    assert.equal(normalizeModel("my-codex/gpt-6.3-astra", { targetRoute: "subscription" }), "gpt-6.3-astra");
    assert.equal(normalizeModel("my-codex/gpt-6.2-astra"), "my-codex/gpt-6.3-astra");
    assert.equal(normalizeModel("my-codex/gpt-6.2-sol"), "my-codex/gpt-6.2-sol");
    assert.equal(normalizeModel("my-codex/gpt-6.2-sol", { targetRoute: "subscription" }), "gpt-6.2-sol");
    assert.equal(normalizeModel("my-codex/gpt-6.2-sol", { targetRoute: "relay" }), "my-codex/gpt-6.2-sol");
    assert.equal(normalizeModel("custom/foo"), "custom/foo");
    assert.throws(() => normalizeModel("bad\nmodel"));

    assert.equal(DEFAULT_AUDIT_MODEL, "gpt-6.3-astra");
    assert.equal(DEFAULT_AUDIT_REASONING_EFFORT, "medium");
    assert.equal(isAuditTask({ kind: "review" }), true);
    assert.equal(isAuditTask({ kind: "delegate", preset: "audit-strict" }), true);
    assert.equal(isAuditTask({ kind: "delegate", preset: "default" }), false);
    assert.equal(normalizeReasoningEffort(undefined, DEFAULT_AUDIT_REASONING_EFFORT), "medium");

    for (const effort of ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]) {
      assert.equal(ALLOWED_REASONING_EFFORTS.has(effort), true);
      assert.equal(normalizeReasoningEffort(effort.toUpperCase()), effort);
    }
    assert.throws(() => normalizeReasoningEffort("bogus"));
  });

  await test("v2.4 Routing Policy: Plus-first, 5h/weekly estimation, in-flight reservation, non-Plus relay-only, 6.3-Astra dual-route & cache downgrade", async () => {
    const cfg = resolveRoutingConfig({
      CODEX_SUBSCRIPTION_SOL_UPGRADE_TO_ASTRA: "false",
      CODEX_QUOTA_RESERVE_5H_PCT: "10",
      CODEX_QUOTA_RESERVE_WEEKLY_PCT: "5",
      CODEX_QUOTA_ESTIMATE_SCALE: "1.0",
    });

    // 1. Astra dual-route (6.3-astra Plus-first + my-codex relay fallback, legacy 6.2/6 aliases upgraded)
    assert.equal(isAstraModel("astra"), true);
    assert.equal(isAstraModel("gpt-6.3-astra"), true);
    assert.equal(isAstraModel("gpt-6.2-astra"), true);
    assert.equal(isAstraModel("codex/gpt-6-astra"), true);

    const plusHealthyQuota = {
      available: true,
      mode: "chatgpt_official",
      accountType: "chatgpt",
      planType: "plus",
      ordinaryUsageAllowed: true,
      primary: { usedPercent: 20, remainingPercent: 80, windowMinutes: 300 },
      secondary: { usedPercent: 10, remainingPercent: 90, windowMinutes: 10080 },
    };

    const astraAuto = decideTaskRoute({ model: "gpt-6.2-astra", reasoningEffort: "medium", quota: plusHealthyQuota, config: cfg });
    assert.equal(astraAuto.channel, "subscription");
    assert.equal(astraAuto.model, ASTRA_SUBSCRIPTION_MODEL);
    assert.equal(astraAuto.fallbackRelayModel, ASTRA_RELAY_MODEL);
    assert.equal(astraAuto.reason, "plus_subscription_sufficient");
    assert.equal(astraAuto.sufficientForSubscription, true);
    assert.ok(astraAuto.estimate && astraAuto.estimate.estimated5hPct > 0);

    const astraExplicitSub = decideTaskRoute({ model: "astra", route: "subscription", reasoningEffort: "medium", quota: plusHealthyQuota, config: cfg });
    assert.equal(astraExplicitSub.channel, "subscription");
    assert.equal(astraExplicitSub.model, ASTRA_SUBSCRIPTION_MODEL);
    assert.equal(astraExplicitSub.reason, "explicit_route_subscription");

    const astraExplicitRelay = decideTaskRoute({ model: "astra", route: "relay", reasoningEffort: "medium", quota: plusHealthyQuota, config: cfg });
    assert.equal(astraExplicitRelay.channel, "relay");
    assert.equal(astraExplicitRelay.model, ASTRA_RELAY_MODEL);
    assert.equal(astraExplicitRelay.reason, "explicit_route_relay");

    const astraPinnedRelay = decideTaskRoute({ model: "my-codex/gpt-6.3-astra", route: "auto", reasoningEffort: "medium", quota: plusHealthyQuota, config: cfg });
    assert.equal(astraPinnedRelay.channel, "relay");
    assert.equal(astraPinnedRelay.model, ASTRA_RELAY_MODEL);
    assert.equal(astraPinnedRelay.reason, "explicit_relay_model");

    const astraLowQuota = decideTaskRoute({
      model: "astra",
      reasoningEffort: "high",
      quota: { ...plusHealthyQuota, primary: { usedPercent: 88, remainingPercent: 12, windowMinutes: 300 } },
      config: { ...cfg, allowAstraHigh: true },
    });
    assert.equal(astraLowQuota.channel, "relay");
    assert.equal(astraLowQuota.model, ASTRA_RELAY_MODEL);
    assert.equal(astraLowQuota.reason, "insufficient_5h_quota");

    // 2. Plus healthy -> subscription-first
    const solHealthy = decideTaskRoute({
      model: "sol",
      reasoningEffort: "high",
      sandbox: "read-only",
      quota: plusHealthyQuota,
      config: cfg,
    });
    assert.equal(solHealthy.channel, "subscription");
    assert.equal(solHealthy.model, DEFAULT_SUBSCRIPTION_MODEL);
    assert.equal(solHealthy.sufficientForSubscription, true);
    assert.equal(solHealthy.reason, "plus_subscription_sufficient");

    const upgradedCfg = resolveRoutingConfig({
      CODEX_ASTRA_HIGH_ALLOWED: "true",
      CODEX_SUBSCRIPTION_SOL_UPGRADE_TO_ASTRA: "true",
      CODEX_QUOTA_RESERVE_5H_PCT: "10",
      CODEX_QUOTA_RESERVE_WEEKLY_PCT: "5",
    });
    const upgradedSol = decideTaskRoute({
      model: "sol", reasoningEffort: "high", quota: plusHealthyQuota, config: upgradedCfg,
    });
    assert.equal(upgradedSol.channel, "subscription");
    assert.equal(upgradedSol.model, ASTRA_SUBSCRIPTION_MODEL);
    assert.equal(upgradedSol.fallbackRelayModel, DEFAULT_RELAY_MODEL);
    assert.ok(upgradedSol.estimate.estimated5hPct > solHealthy.estimate.estimated5hPct);
    const upgradedSolRelay = decideTaskRoute({
      model: "sol", route: "relay", reasoningEffort: "high", quota: plusHealthyQuota, config: upgradedCfg,
    });
    assert.equal(upgradedSolRelay.channel, "relay");
    assert.equal(upgradedSolRelay.model, DEFAULT_RELAY_MODEL);
    const explicitUpgradedSubscription = decideTaskRoute({
      model: "gpt-6.2-sol", route: "subscription", reasoningEffort: "medium", quota: plusHealthyQuota, config: upgradedCfg,
    });
    assert.equal(explicitUpgradedSubscription.model, ASTRA_SUBSCRIPTION_MODEL);

    // 3. 5h quota low -> heavy sol falls back to relay, light terra still fits on Plus
    const low5hQuota = {
      ...plusHealthyQuota,
      primary: { usedPercent: 85, remainingPercent: 15, windowMinutes: 300 },
    };
    const solLow5h = decideTaskRoute({
      model: "sol",
      reasoningEffort: "high",
      sandbox: "read-only",
      quota: low5hQuota,
      config: cfg,
    });
    assert.equal(solLow5h.channel, "relay");
    assert.equal(solLow5h.model, DEFAULT_RELAY_MODEL);
    assert.equal(solLow5h.reason, "insufficient_5h_quota");
    assert.equal(solLow5h.sufficientForSubscription, false);

    const terraLow5h = decideTaskRoute({
      model: "terra",
      reasoningEffort: "low",
      sandbox: "read-only",
      quota: low5hQuota,
      config: cfg,
    });
    assert.equal(terraLow5h.channel, "subscription");
    assert.equal(terraLow5h.model, "gpt-6.1-terra");

    const terraScoutEst = decideTaskRoute({
      model: "terra",
      reasoningEffort: "medium",
      sandbox: "read-only",
      preset: "scout",
      quota: plusHealthyQuota,
      config: cfg,
    });
    const terraDefaultEst = decideTaskRoute({
      model: "terra",
      reasoningEffort: "medium",
      sandbox: "read-only",
      preset: "default",
      quota: plusHealthyQuota,
      config: cfg,
    });
    assert.equal(terraScoutEst.channel, "subscription");
    assert.equal(terraScoutEst.model, "gpt-6.1-terra");
    assert.equal(terraScoutEst.estimate.factors.modeMultiplier, 0.75);
    assert.ok(
      terraScoutEst.estimate.estimated5hPct < terraDefaultEst.estimate.estimated5hPct,
      `Expected scout preset (${terraScoutEst.estimate.estimated5hPct}%) to cost less than default (${terraDefaultEst.estimate.estimated5hPct}%)`
    );

    // 4. Weekly quota low -> falls back to relay even when 5h is 100%
    const lowWeeklyQuota = {
      ...plusHealthyQuota,
      primary: { usedPercent: 0, remainingPercent: 100, windowMinutes: 300 },
      secondary: { usedPercent: 94, remainingPercent: 6, windowMinutes: 10080 },
    };
    const solLowWeekly = decideTaskRoute({
      model: "sol",
      reasoningEffort: "high",
      sandbox: "workspace-write",
      quota: lowWeeklyQuota,
      config: cfg,
    });
    assert.equal(solLowWeekly.channel, "relay");
    assert.equal(solLowWeekly.reason, "insufficient_weekly_quota");

    // 5. In-flight parallel reservation prevents over-committing 5h window
    const tight5hQuota = {
      ...plusHealthyQuota,
      primary: { usedPercent: 75, remainingPercent: 25, windowMinutes: 300 },
    };
    const withInFlight = decideTaskRoute({
      model: "sol",
      reasoningEffort: "high",
      sandbox: "read-only",
      quota: tight5hQuota,
      inFlightReservation: { activeJobs: 2, estimated5hPct: 14, estimatedWeeklyPct: 3 },
      config: cfg,
    });
    assert.equal(withInFlight.channel, "relay");
    assert.equal(withInFlight.reason, "insufficient_5h_quota");
    assert.equal(withInFlight.quota.effectiveRemaining5hPct, 11);

    // 6. Batch taskCount pre-estimation
    const batchEst = estimateTaskQuotaCost({ family: "sol", reasoningEffort: "high", sandbox: "read-only", taskCount: 5 }, cfg);
    assert.equal(batchEst.estimated5hPct, 35);
    assert.ok(batchEst.estimatedWeeklyPct >= 7);

    // 7. Non-Plus account (free / expired / api-key) -> strictly relay-only
    const freeQuota = {
      ...plusHealthyQuota,
      planType: "free",
      primary: { usedPercent: 0, remainingPercent: 100, windowMinutes: 300 },
      secondary: { usedPercent: 0, remainingPercent: 100, windowMinutes: 10080 },
    };
    const freeDecision = decideTaskRoute({ model: "sol", quota: freeQuota, config: cfg });
    assert.equal(freeDecision.channel, "relay");
    assert.equal(freeDecision.model, DEFAULT_RELAY_MODEL);
    assert.equal(freeDecision.reason, "not_plus_subscription");
    assert.throws(
      () => decideTaskRoute({ model: "sol", route: "subscription", quota: freeQuota, config: cfg }),
      /not an active Plus subscription/
    );

    // 8. Quota cache downgrade & invalidate behavior
    const tmpQuotaDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-qdown-"));
    try {
      let state = {
        available: true,
        mode: "chatgpt_official",
        accountType: "chatgpt",
        planType: "plus",
        primary: { usedPercent: 10, remainingPercent: 90 },
      };
      const qc = createQuotaCache({ dataDir: tmpQuotaDir, ttlMs: 60_000, fetcher: async () => ({ ...state }) });
      const q1 = await qc.getForPreflight({ maxAgeMs: 30_000 });
      assert.equal(q1.planType, "plus");
      // Downgrade to non-Plus API key (available=false, mode=magpie_or_api_key)
      state = { available: false, mode: "magpie_or_api_key", accountType: "api_key", planType: null, primary: null };
      qc.invalidate();
      const q2 = await qc.getForPreflight({ maxAgeMs: 30_000 });
      assert.equal(q2.planType, null);
      assert.equal(q2.mode, "magpie_or_api_key");
      assert.equal(qc.getCached().mode, "magpie_or_api_key");
    } finally {
      fs.rmSync(tmpQuotaDir, { recursive: true, force: true });
    }
  });

  await test("Merged telemetry: cache hit, reasoning share, and >=80% context warning", async () => {
    const tLow = buildMergedTelemetry({
      input_tokens: 1000,
      cached_input_tokens: 800,
      output_tokens: 100,
      reasoning_output_tokens: 20,
      context_used: 12000,
      context_window: 100000,
    });
    assert.equal(tLow.uncached_input_tokens, 200);
    assert.equal(tLow.cache_hit_ratio, 0.8);
    assert.equal(tLow.reasoning_share, 0.2);
    assert.equal(tLow.context_utilization_pct, 12);
    assert.equal(tLow.context_warning, null);

    const tHigh = buildMergedTelemetry({
      input_tokens: 1000,
      cached_input_tokens: 500,
      output_tokens: 100,
      reasoning_output_tokens: 85,
      context_used: 85000,
      context_window: 100000,
    });
    assert.equal(tHigh.context_utilization_pct, 85);
    assert.match(tHigh.context_warning, /\[CONTEXT_WARNING\]/);
  });

  await test("Local path & image guard security checks", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-guard-"));
    const pngPath = path.join(tmpDir, "sample.png");
    const txtPath = path.join(tmpDir, "note.txt");
    fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
    fs.writeFileSync(txtPath, "hello");
    try {
      const canonicalDir = assertUsableCwd(tmpDir);
      assert.ok(canonicalDir.length > 0);
      const imgs = validateLocalImages(["sample.png"], canonicalDir);
      assert.equal(imgs.length, 1);
      assert.throws(() => validateLocalImages(["note.txt"], canonicalDir), /unsupported extension/);
      assert.throws(() => validateLocalImages(["https://example.com/a.png"], canonicalDir), /not a URL/);
      assert.throws(() => validateLocalImages(["data:image/png;base64,AAAA"], canonicalDir), /not a URL/);
      if (process.platform === "win32") {
        assert.throws(() => validateLocalImages(["\\\\server\\share\\a.png"], canonicalDir), /UNC\/device/);
        assert.throws(() => assertUsableCwd("\\\\server\\share"), /absolute local path/);
      }
      assert.ok(validateOutputSchema({ type: "object" }));
      assert.throws(() => validateOutputSchema("not-an-object"));
      assert.throws(() => validateSessionKey("bad key with spaces"));
      assert.equal(validateSessionKey("audit:mod-1.v2"), "audit:mod-1.v2");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test("Stderr tail redaction & Windows process-tree termination without pipe hang", async () => {
    assert.equal(cleanDiagnosticText("\x1b[31mError\x1b[0m\nAuthorization: Bearer secret123\nok"), "Error\n[redacted]\nok");
    const tail = createStderrTailBuffer(64);
    tail.append("a".repeat(100) + "\nfinal-line");
    assert.match(tail.text(), /final-line/);

    // Spawn a child that spawns a grandchild holding stdout open, then terminate!
    const child = spawnSubprocess({
      argv: [
        process.execPath,
        "-e",
        "const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 30000)'], { stdio: 'inherit' }); setTimeout(()=>{}, 30000);",
      ],
      cwd: os.tmpdir(),
      graceMs: 1000,
    });
    await new Promise((r) => setTimeout(r, 150));
    child.terminate();
    const t0 = Date.now();
    await child.done;
    assert.ok(Date.now() - t0 < 5000, "Process tree teardown should not hang on grandchild handles");
  });

  for (const [start, fallback] of [[startAppServerTurn, 600_000], [startCompactTurn, 300_000]]) {
    await test(`${start.name} respects the job deadline and explicit limits`, async () => {
      // Observe the actual hard timer without waiting minutes for it to fire.
      for (const [budget, timeoutMs, expected] of [
        [900_000, undefined, 900_000],
        [1_800_000, 750_000, 750_000],
        [120_000, 750_000, 120_000],
        [undefined, undefined, fallback],
      ]) {
        const timer = mock.method(globalThis, "setTimeout");
        const now = Date.now();
        try {
          const handle = await start({
            prompt: "deadline check",
            threadId: "11111111-1111-4000-8000-000000000001",
            customArgv: [process.execPath, __filename, "--mock-app-server"],
            deadlineAt: budget === undefined ? undefined : now + budget,
            timeoutMs,
          });
          const result = await handle.result;
          assert.ok(result.ok, result.errors?.join(" "));
          const longest = Math.max(...timer.mock.calls.map(call => call.arguments[1]));
          const elapsed = Date.now() - now;
          assert.ok(longest >= expected - elapsed && longest <= expected,
            `expected ${expected}ms less setup time, got ${longest}ms`);
        } finally {
          timer.mock.restore();
        }
      }
    });
  }

  await test("Warm pool & session registry lifecycle", async () => {
    const reg = createSessionRegistry();
    const lock = reg.lock({ sessionKey: "s1" });
    assert.throws(() => reg.lock({ sessionKey: "s1" }), /active run/);
    lock.release();

    const pool = createWarmPool({ idleMs: 60_000 });
    let disposed = false;
    const fakeWorker = {
      hasExited: () => false,
      disposeProcess: async () => {
        disposed = true;
      },
    };
    assert.equal(pool.park("t1", fakeWorker, "sig-a"), true);
    assert.equal(pool.hasWarm("t1"), true);
    // Mismatched signature evicts & disposes
    const acquired = await pool.acquire("t1", "sig-b");
    assert.equal(acquired, null);
    assert.equal(disposed, true);
    await pool.disposeAll();
  });

  await test("SWR Quota Cache: disk hydration, fresh hit, stale-while-revalidate, and force refresh", async () => {
    const tmpQuotaDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-quota-test-"));
    try {
      let fetchCalls = 0;
      const cache1 = createQuotaCache({
        dataDir: tmpQuotaDir,
        ttlMs: 80,
        fetcher: async () => {
          fetchCalls += 1;
          return {
            available: true,
            mode: "chatgpt_official",
            primary: { usedPercent: 10 * fetchCalls, remainingPercent: 100 - 10 * fetchCalls, windowMinutes: 300 },
            secondary: null,
            fetchedAt: Math.floor(Date.now() / 1000),
          };
        },
      });
      const r1 = await cache1.get();
      assert.equal(r1.available, true);
      assert.equal(r1.cached, false);
      assert.equal(fetchCalls, 1);

      // Fresh cache hit (no extra fetch)
      const r2 = await cache1.get();
      assert.equal(r2.cached, true);
      assert.equal(r2.stale, false);
      assert.equal(fetchCalls, 1);

      // Wait until stale -> returns stale immediately and refreshes in background
      await new Promise((r) => setTimeout(r, 110));
      const r3 = await cache1.get();
      assert.equal(r3.cached, true);
      assert.equal(r3.stale, true);
      assert.equal(r3.refreshing, true);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(fetchCalls, 2);

      // Cold start hydrates from disk immediately
      const cache2 = createQuotaCache({
        dataDir: tmpQuotaDir,
        ttlMs: 60_000,
        fetcher: async () => {
          throw new Error("should not fetch on warm disk hydration");
        },
      });
      const hydrated = cache2.getCached();
      assert.equal(hydrated?.available, true);
      assert.equal(hydrated?.primary?.usedPercent, 20);
    } finally {
      fs.rmSync(tmpQuotaDir, { recursive: true, force: true });
    }
  });

  await test("v2.3 Workflow Guards: glob scope, UI protection, contract loading, TDD trace verification & Magpie cost", () => {
    // 1. Glob matcher accuracy + ReDoS immunity
    assert.equal(matchGlobPattern("src/components/Card.tsx", "**/*.tsx"), true);
    assert.equal(matchGlobPattern("Card.tsx", "**/*.tsx"), true);
    assert.equal(matchGlobPattern("src/styles/app.css", "**/styles/**"), true);
    assert.equal(matchGlobPattern("src/server/api.js", "src/server/**"), true);
    assert.equal(matchGlobPattern("src/server/api.js", "**/*.tsx"), false);
    assert.equal(matchGlobPattern("src/ui/button.js", "src/ui/"), true);
    const stressStart = Date.now();
    assert.equal(
      matchGlobPattern("a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/b.txt", "**/**/**/**/**/a/**/a/**/c.txt"),
      false
    );
    assert.ok(Date.now() - stressStart < 100, "Glob matcher must remain linear-time without ReDoS");

    // 2. Pattern validation rejects traversal & absolute paths
    assert.throws(() => validatePathPatterns(["../secret.txt"], "forbiddenPaths"), /parent traversal/);
    assert.throws(() => validatePathPatterns(["/etc/passwd"], "allowedPaths"), /relative path/);
    assert.throws(() => validatePathPatterns(["C:\\Windows\\system.ini"], "allowedPaths"), /relative path/);
    assert.equal(normalizePreset("scout"), "scout");
    assert.equal(normalizePreset("SCOUT"), "scout");
    assert.throws(() => normalizePreset("unknown-preset"), /unsupported preset/);

    // 3. Scope precedence (forbidden overrides allowed) + subdir prefixing
    const policy = buildScopePolicy({
      protectUi: true,
      allowedPaths: ["src/**"],
      forbiddenPaths: ["src/server/frozen.js"],
      cwdRelPrefix: "packages/web",
    });
    const violations = evaluatePathScope(
      [
        { status: "M", path: "packages/web/src/server/api.js" },
        { status: "M", path: "packages/web/src/server/frozen.js" },
        { status: "M", path: "packages/web/src/components/Card.tsx" },
        { status: "M", path: "packages/other/util.js" },
      ],
      policy
    );
    assert.equal(violations.length, 3);
    assert.equal(violations.find((v) => v.path.endsWith("frozen.js"))?.reason, "forbidden");
    assert.equal(violations.find((v) => v.path.endsWith("Card.tsx"))?.reason, "forbidden");
    assert.equal(violations.find((v) => v.path.endsWith("util.js"))?.reason, "outside_allowed");

    // 4. Contract file loading & security checks
    const tmpSpecDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-spec-test-"));
    try {
      const specPath = path.join(tmpSpecDir, "SPEC.md");
      fs.writeFileSync(specPath, "# SPEC\nfield: remainingCredits\n", "utf8");
      const binPath = path.join(tmpSpecDir, "bin.dat");
      fs.writeFileSync(binPath, Buffer.from([0x00, 0x01, 0x02]));
      const loaded = loadContractFiles(["SPEC.md"], tmpSpecDir);
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0].label, "SPEC.md");
      assert.match(loaded[0].sha256, /^[0-9a-f]{12}$/);
      assert.throws(() => loadContractFiles(["bin.dat"], tmpSpecDir), /binary/);
      assert.throws(() => validateLocalContractFiles(["https://example.com/SPEC.md"], tmpSpecDir), /not a URL/);

      // Static-to-dynamic prompt ordering: Contract -> Scope Redline -> Preset -> User Prompt
      const composed = composeGuardedPrompt("Implement submitRenderJob", {
        contractEntries: loaded,
        scopePolicy: buildScopePolicy({ protectUi: true }),
        preset: "tdd-hardening",
        sandbox: "workspace-write",
      });
      const idxContract = composed.indexOf("[CONTRACT LOCK");
      const idxScope = composed.indexOf("[WRITE SCOPE & UI PROTECTION REDLINE]");
      const idxPreset = composed.indexOf("[WORKFLOW PRESET: TDD-HARDENING");
      const idxPrompt = composed.indexOf("Implement submitRenderJob");
      assert.ok(idxContract >= 0 && idxContract < idxScope && idxScope < idxPreset && idxPreset < idxPrompt);

      const scoutComposed = composeGuardedPrompt("Map auth entry points", {
        contractEntries: loaded,
        scopePolicy: buildScopePolicy({ protectUi: true }),
        preset: "scout",
        sandbox: "read-only",
      });
      const idxScoutContract = scoutComposed.indexOf("[CONTRACT LOCK");
      assert.match(scoutComposed, /one bounded exact definition search/);
      assert.match(scoutComposed, /Respect explicit path limits/);
      const idxScoutPreset = scoutComposed.indexOf("[WORKFLOW PRESET: SCOUT — READ-ONLY FACT-GATHERING RECON]");
      const idxScoutPrompt = scoutComposed.indexOf("Map auth entry points");
      assert.equal(scoutComposed.indexOf("[WRITE SCOPE & UI PROTECTION REDLINE]"), -1);
      assert.ok(idxScoutContract >= 0 && idxScoutContract < idxScoutPreset && idxScoutPreset < idxScoutPrompt);
    } finally {
      fs.rmSync(tmpSpecDir, { recursive: true, force: true });
    }

    // 5. Trace verification signal (Red -> Green & missing-test warning)
    const sigRedGreen = analyzeTraceVerification(
      [
        { type: "cmd", text: "completed: [exit=0] $ rg remainingCredits" },
        { type: "cmd", text: "completed: [exit=1] $ node --test tests/render.test.mjs" },
        { type: "cmd", text: "completed: [exit=0] $ node --test tests/render.test.mjs" },
      ],
      { preset: "tdd-hardening" }
    );
    assert.equal(sigRedGreen.commandsRun, 3);
    assert.equal(sigRedGreen.testCommandsRun, 2);
    assert.equal(sigRedGreen.failedTestCommands, 1);
    assert.equal(sigRedGreen.passedTestCommands, 1);
    assert.equal(sigRedGreen.redToGreenObserved, true);
    assert.equal(sigRedGreen.warning, null);

    const sigNoTests = analyzeTraceVerification(
      [{ type: "cmd", text: "completed: [exit=0] $ rg foo" }],
      { preset: "tdd-hardening" }
    );
    assert.equal(sigNoTests.testCommandsRun, 0);
    assert.match(sigNoTests.warning ?? "", /0 test commands/);

    // 6. Magpie 0.15x cost estimation
    // 6.2-sol at 0.15x: uncached 200k * $0.30/1M = $0.06, cached 800k * $0.015/1M = $0.012, out 10k * $1.50/1M = $0.015 => $0.087
    const solCost = estimateMagpieCostUsd(
      "my-codex/gpt-6.2-sol",
      { input_tokens: 1_000_000, cached_input_tokens: 800_000, output_tokens: 10_000 },
      { multiplier: 0.15 }
    );
    assert.equal(solCost, 0.087);
    assert.equal(formatEstimatedCost(solCost), "~$0.0870");
    // 6.3-astra at 0.15x: uncached 100k * $1.20/1M = $0.12, cached 500k * $0.06/1M = $0.03, out 10k * $6.00/1M = $0.06 => $0.21
    const astraCost = estimateMagpieCostUsd(
      "my-codex/gpt-6.3-astra",
      { input_tokens: 600_000, cached_input_tokens: 500_000, output_tokens: 10_000 },
      { multiplier: 0.15 }
    );
    assert.equal(astraCost, 0.21);
    assert.equal(formatEstimatedCost(astraCost), "~$0.2100");
    assert.equal(estimateMagpieCostUsd("custom/unknown-model", { input_tokens: 1000, output_tokens: 100 }), null);
    // P2-2: Small positive cost displays as <$0.0001 instead of ~$0.0000
    const tinyLuna = estimateMagpieCostUsd("my-codex/gpt-6-luna", { input_tokens: 0, output_tokens: 100 }, { multiplier: 0.15 });
    assert.ok(tinyLuna > 0 && tinyLuna < 0.0001);
    assert.equal(formatEstimatedCost(tinyLuna), "<$0.0001");

    // 7. Audit regression checks (P0-3 exact path, P1-2 rename source, P1-4 ..api & cwd rebasing, P1-8 strict cmd classifier, P2-1 fatal UTF-8)
    assert.equal(isOutsideRelativePath("..api"), false);
    assert.equal(isOutsideRelativePath(".."), true);
    assert.equal(isOutsideRelativePath("../outside"), true);
    const rebased = toRelativeScopePath("src/private.ts", {
      repoRoot: path.join(os.tmpdir(), "repo"),
      cwd: path.join(os.tmpdir(), "repo", "packages", "api"),
      coordinateSpace: "cwd",
    });
    assert.equal(rebased, "packages/api/src/private.ts");

    const frontendFiles = [
      "frontend/src/state.ts", "packages/front-end/tests/login.spec.js", "src/server/api.ts",
    ].map(path => ({ status: "M", path }));
    assert.deepEqual(
      evaluatePathScope(frontendFiles, buildScopePolicy({ protectUi: true })).map(v => v.path),
      frontendFiles.slice(0, 2).map(f => f.path)
    );
    assert.deepEqual(evaluatePathScope(frontendFiles, buildScopePolicy({ protectUi: false })), []);

    const exactLeadSpace = evaluatePathScope(
      [{ status: "??", path: " keep.css" }],
      buildScopePolicy({ protectUi: true })
    );
    assert.equal(exactLeadSpace.length, 1);
    assert.equal(exactLeadSpace[0].path, " keep.css", "Exact Git pathname with leading whitespace must not be trimmed");

    // allowUiPaths must ONLY carve out from active protectUi, never widen allowedPaths when protectUi=false or for non-UI files
    const noUiWiden = evaluatePathScope(
      [{ status: "M", path: "notes.txt" }],
      buildScopePolicy({ protectUi: false, allowedPaths: ["src/**"], allowUiPaths: ["notes.txt"] })
    );
    assert.equal(noUiWiden.length, 1);
    assert.equal(noUiWiden[0].reason, "outside_allowed");

    const renameViol = evaluatePathScope(
      [{ status: "R", path: "src/server/moved.js", oldPath: "src/components/Card.tsx" }],
      buildScopePolicy({ protectUi: true })
    );
    assert.equal(renameViol.length, 1);
    assert.equal(renameViol[0].oldPath, "src/components/Card.tsx");
    assert.equal(renameViol[0].violatedSide, "rename_source");

    assert.equal(classifyTestCommand("echo pytest").isTest, false);
    assert.equal(classifyTestCommand("rg pytest src/").isTest, false);
    const chainedInfo = classifyTestCommand("pytest tests/ && echo ok");
    assert.equal(chainedInfo.isTest, true);
    assert.equal(chainedInfo.ambiguousChained, true);

    // Mismatched test commands must NOT claim Red -> Green
    const trackerMismatch = createVerificationTracker({ preset: "tdd-hardening" });
    trackerMismatch.recordTraceText("completed: [exit=1] $ node --test a.test.mjs", "/repo");
    trackerMismatch.recordTraceText("completed: [exit=0] $ node --test b.test.mjs", "/repo");
    const mismatchSig = trackerMismatch.snapshot();
    assert.equal(mismatchSig.redToGreenObserved, false);
    assert.match(mismatchSig.warning ?? "", /Red -> Green/);

    // Invalid UTF-8 bytes in contract file must be rejected fatally
    const tmpBadUtf8 = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-utf8-test-"));
    try {
      fs.writeFileSync(path.join(tmpBadUtf8, "BAD.md"), Buffer.from([0x61, 0xff, 0xfe, 0x62]));
      assert.throws(() => loadContractFiles(["BAD.md"], tmpBadUtf8), /not valid UTF-8/);
    } finally {
      fs.rmSync(tmpBadUtf8, { recursive: true, force: true });
    }
  });

  // --- Mock MCP Server Integration Tests ---
  console.log("\n[2/2] Mock MCP Server Integration Tests");

  await test("All Git selectors and strict audits share the same evidence rules", () => {
    const marker = "[HUB AUDIT";
    const strict = composeGuardedPrompt("focus", { preset: "audit-strict" });
    assert.ok(strict.includes(marker));
    assert.ok(!composeGuardedPrompt("ordinary work").includes(marker));
    for (const [options, target] of [[{}, "untracked"], [{ base: "main" }, "main"], [{ commit: "cafe123" }, "cafe123"]]) {
      for (const prompt of [undefined, "extra focus"]) {
        const { instructions } = planReview({ ...options, prompt });
        assert.ok(instructions.includes(target));
        if (prompt) assert.ok(instructions.includes(prompt));
        for (const rule of ["Confirmed Bug", "Potential Risk", "False Positive", "Hardening Suggestion",
          "INCOMPLETE", "Zero findings", "Gemini independently", "Try to disprove", "static proof"]) {
          assert.ok(instructions.includes(rule) && strict.includes(rule), rule);
        }
      }
    }
    assert.throws(() => planReview({ commit: "HEAD", base: "main" }), /both/);
  });

  await test("Only definite test exits count on absolute Windows shells and RTK wrappers", () => {
    for (const command of [
      String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe -Command "npm test"`,
      String.raw`"C:\Program Files\PowerShell\7\pwsh.exe" -Command "rtk npm test"`,
      ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "-Command", "rtk proxy cargo test"],
      "rtk proxy cargo test",
    ]) {
      assert.equal(classifyTestCommand(command).isTest, true);
    }
    assert.equal(classifyTestCommand("npm run check").isTest, false);
    const tracker = createVerificationTracker({ preset: "tdd-hardening" });
    for (const outcome of ["cancelled", "completed", "exit=130", "exit=0"]) tracker.recordCommandCompletion({ command: "npm test", outcome });
    assert.equal(tracker.snapshot().redToGreenObserved, false);
    assert.equal(tracker.snapshot().testCommandsRun, 1);
    tracker.recordEdit();
    assert.equal(tracker.snapshot().lastTestPassed, null);
  });

  await test("PowerShell environment lines preserve Cargo test evidence and reject trailing commands", () => {
    const cargo = "rtk cargo test --manifest-path src-tauri/Cargo.toml";
    const offline = "$env:CARGO_NET_OFFLINE = 'true'";
    // Preserve the mixed quoting recorded in the Windows commandExecution trace.
    const recorded = String.raw`"C:\Users\Administrator\AppData\Local\Microsoft\WindowsApps\pwsh.exe" -Command '$env:CARGO_NET_OFFLINE = '"'true'
${cargo}"`;
    for (const command of [
      recorded,
      `${offline}\n${cargo}`,
      ["pwsh.exe", "-Command", `${offline}\r\n$env:RUST_BACKTRACE = 1; ${cargo}`],
      `pwsh -Command "${offline}; ${cargo}"`,
    ]) {
      assert.equal(isCargoBuild(command), true, String(command));
      const tracker = createVerificationTracker();
      for (const outcome of ["exit=1", "exit=0", "exit=0"]) tracker.recordCommandCompletion({ command, outcome });
      assert.equal(tracker.snapshot().failedTestCommands, 1);
      assert.equal(tracker.snapshot().passedTestCommands, 2);
    }
    for (const command of [
      `${offline}\n${cargo}\nWrite-Output ok`,
      recorded.replace(cargo, `${cargo}; echo ok`),
      `${offline}\nWrite-Output ok\n${cargo}`,
    ]) {
      assert.equal(isCargoBuild(command), false);
      const tracker = createVerificationTracker();
      tracker.recordCommandCompletion({ command, outcome: "exit=0" });
      assert.equal(tracker.snapshot().passedTestCommands, 0);
    }
  });

  await test("Quota auto route never interprets an unknown window as sufficient", () => {
    const unknown = decideTaskRoute({ model: "sol", quota: null });
    assert.equal(unknown.channel, "relay");
    assert.equal(unknown.reason, "subscription_probe_unavailable");
    for (const fields of [{ primary: { remainingPercent: 85 } }, { secondary: { remainingPercent: 85 } }, { primary: {}, secondary: {} }]) {
      const decision = decideTaskRoute({ model: "sol", quota: { available: true, accountType: "chatgpt", planType: "plus", ...fields } });
      assert.equal(decision.channel, "relay");
      assert.equal(decision.reason, "quota_unavailable");
    }
  });

  await test("Unclaimed results survive pruning; a late save cannot undo a claim; artifacts preserve the tail", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-prune-"));
    try {
      const store = createStateStore({ dataDir: dir });
      const result = { content: [{ type: "text", text: "original" }] };
      for (let index = 0; index < 55; index++) {
        const stamp = new Date(Date.now() - (60 - index) * 1000).toISOString();
        store.upsertJob({ jobId: `fresh-${index}`, status: "completed", ok: true, updatedAt: stamp, finishedAt: stamp }, { resultPayload: result });
      }
      const old = new Date(Date.now() - 48 * 3600_000).toISOString();
      store.upsertJob({ jobId: "old", status: "completed", ok: true, updatedAt: old, finishedAt: old }, { resultPayload: result });
      store.recoverOrphanedJobs();
      assert.equal(store.wasPruned("old"), true);
      assert.equal(store.getPersistedJobResult("fresh-0", { claim: true }).alreadyClaimed, false);
      store.saveJobResult("fresh-0", { content: [] }, { claimed: false });
      store.upsertJob(store.getJob("fresh-0"), { resultPayload: { content: [] } });
      const saved = store.getPersistedJobResult("fresh-0");
      assert.equal(saved.alreadyClaimed, true);
      assert.deepEqual(saved.result, result);
      store.saveJobArtifact({
        jobId: "fresh-0", finalMessage: "a".repeat(24_000) + "TAIL", diffStat: "a".repeat(4000) + "END-STAT",
        changedFiles: [...Array.from({ length: 80 }, (_, index) => ({ path: `file-${index}` })), { path: "proof.txt" }],
      });
      const composed = composeGuardedPrompt("review", { upstreamArtifacts: [store.getJobArtifact("fresh-0")] });
      assert.match(composed, /TAIL/);
      assert.match(composed, /END-STAT/);
      assert.match(composed, /proof\.txt/);
      assert.doesNotMatch(composed, /VERIFIED HANDOFF/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const integrationRoot = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-hub-integration-"));
  const tmpImgDir = path.join(integrationRoot, "images");
  const tmpDataDir = path.join(integrationRoot, "data");
  async function discardFixture(jobId) {
    const writer = createStateStore({ dataDir: tmpDataDir }).getJob(jobId);
    grantDiscard(tmpDataDir, await discardIdentity(writer));
    return client.callTool("subagent_worktree_cleanup", { jobId, force: true });
  }
  const tmpGitDir = path.join(integrationRoot, "git");
  const offlineServer = http.createServer((_req, res) => res.writeHead(503).end());
  let client;
  try {
    for (const dir of [tmpImgDir, tmpDataDir, tmpGitDir]) fs.mkdirSync(dir);
    await new Promise((resolve, reject) => {
      offlineServer.once("error", reject);
      offlineServer.listen(0, "127.0.0.1", resolve);
    });
    const offlineUrl = `http://127.0.0.1:${offlineServer.address().port}`;
    const gitEnv = {
      GIT_CONFIG_COUNT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_SYSTEM: path.join(integrationRoot, "git-system"),
      GIT_CONFIG_GLOBAL: path.join(integrationRoot, "git-global"),
      GIT_TEMPLATE_DIR: path.join(integrationRoot, "git-template"),
    };
    fs.mkdirSync(gitEnv.GIT_TEMPLATE_DIR);
    const git = (args, options = {}) => execFileSync("git", args, {
      cwd: tmpGitDir,
      windowsHide: true,
      stdio: "ignore",
      env: sanitizedGitEnv(gitEnv),
      ...options,
    });
    const testPng = path.join(tmpImgDir, "ui.png");
    fs.writeFileSync(testPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));

    // Initialize temp git repo with 1 commit for frozen diff & worktree tests
    git(["init"]);
    if (process.platform === "win32") git(["config", "core.longpaths", "true"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test User"]);
    fs.writeFileSync(path.join(tmpGitDir, "app.txt"), "initial-content\n", "utf8");
    git(["add", "app.txt"]);
    git(["commit", "-m", "initial commit"]);

    const mockEnv = {
      CODEX_ASTRA_HIGH_ALLOWED: "true",
      ...gitEnv,
      SUBAGENT_HUB_DATA_DIR: tmpDataDir,
      SUBAGENT_WORKTREE_DIR: path.join(integrationRoot, "worktrees"),
      CODEX_HOME: path.join(integrationRoot, "codex-home"),
      STRATA_BASE_URL: offlineUrl,
      STRATA_AUTO_START: "false",
      MAGPIE_GATEWAY_URL: offlineUrl,
      CODEX_APP_SERVER_ARGV_JSON: JSON.stringify([process.execPath, __filename, "--mock-app-server"]),
      CODEX_WARM_IDLE_MS: "60000",
      CODEX_DEFAULT_WAIT_MS: "20000",
    };
    client = createMcpClient(mockEnv, ["--data-dir", tmpDataDir]);

    await test("Only original, unambiguous dispatch receipts attribute a job", async () => {
      const brain = path.join(integrationRoot, "receipt-test");
      const id = "00000000-1111-2222-3333-444444444444";
      const first = "10000000-1111-2222-3333-444444444444";
      const second = "20000000-1111-2222-3333-444444444444";
      const write = (conv, tool) => {
        const dir = path.join(brain, conv, ".system_generated", "logs");
        fs.mkdirSync(dir, { recursive: true });
        const call = { name: "call_mcp_tool", args: { ServerName: '"subagent-hub_subagent-hub"', ToolName: JSON.stringify(tool) } };
        fs.writeFileSync(path.join(dir, "transcript.jsonl"), [
          plannerStep(id, [{ name: "read_file" }, call]), { type: "GENERIC", content: id },
          { type: "GENERIC", content: "Duration: 30s\n" + JSON.stringify({ jobIds: [id] }) },
        ].map(row => JSON.stringify(row)).join("\n"));
      };
      write(first, "subagent_batch");
      write(second, "subagent_wait");
      assert.equal((await matchReceipts(brain, new Set([id]), 0)).get(id), first);
      write(second, "subagent_batch");
      assert.equal((await matchReceipts(brain, new Set([id]), 0)).get(id), null);
      assert.equal(resolveConversationScope({ cascade_id: first, sessionId: "shared" }).conversationId, first);
      assert.equal(resolveConversationScope({ "com.google.antigravity": { conversationId: second } }).conversationId, second);
      assert.equal(resolveConversationScope({ progressToken: first }, {}).conversationId, null);
    });

    await test("Missing host scope: persist receipt attribution without granting access", async () => {
      const root = path.join(integrationRoot, "host");
      const dir = path.join(root, "plugin_data", "subagent-hub");
      const conv = "30000000-1111-2222-3333-444444444444";
      const logDir = path.join(root, "brain", conv, ".system_generated", "logs");
      fs.mkdirSync(logDir, { recursive: true });
      const host = createMcpClient({ ...mockEnv, ANTIGRAVITY_CONVERSATION_ID: "", SUBAGENT_RECEIPTS: "true" }, ["--data-dir", dir]);
      try {
        const response = await host.callTool("subagent_delegate", { cwd: tmpGitDir, prompt: "receipt", waitMs: 0 });
        const { jobId } = JSON.parse(response.content[0].text);
        const call = { name: "call_mcp_tool", args: { ServerName: "subagent-hub", ToolName: "subagent_delegate" } };
        fs.writeFileSync(path.join(logDir, "transcript.jsonl"), JSON.stringify(plannerStep("", [call])) + "\n" +
          JSON.stringify({ type: "GENERIC", content: response.content[0].text }));
        let recent;
        for (let n = 0; n < 30; n++) {
          await new Promise(r => setTimeout(r, 100));
          recent = JSON.parse((await host.callTool("subagent_sessions")).content[0].text).recentJobs.find(j => j.jobId === jobId);
          if (recent?.conversationId) break;
        }
        assert.equal(recent?.conversationId, conv);
        assert.equal(recent.scopeSource, "transcript");
        assert.equal((await host.callTool("subagent_wait", { jobId }, { conversation_id: conv })).isError, true);
        assert.equal((await host.callTool("subagent_wait", { jobId })).isError, false);
      } finally { await host.close(); }
    });

    await test("Windows shell proxy requires matching active loopback settings and no inherited override", () => {
      const settings = "    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:8192\r\n";
      assert.equal(sandboxProxyOverride({}, [8192], settings), 'shell_environment_policy.set.HTTP_PROXY="http://127.0.0.1:8192"');
      for (const ports of [[], [8193], [8192, 8193], null])
        assert.equal(sandboxProxyOverride({}, ports, settings), undefined);
      for (const env of [{ https_proxy: "" }, { ALL_PROXY: "custom" }, { Http_Proxy: "custom" }])
        assert.equal(sandboxProxyOverride(env, [8192], settings), undefined);
      for (const value of ["localhost:8192", "remote:8192", "127.0.0.1:8192;other"])
        assert.equal(sandboxProxyOverride({}, [8192], settings.replace("127.0.0.1:8192", value)), undefined);
      assert.equal(sandboxProxyOverride({}, [8192], settings.replace("0x1", "0x0")), undefined);
    });

    await test("CLI detects failed launches while preserving recovered commands and ordinary nonzero exits", () => {
      const events = (...codes) => parseJsonlEvents(codes.map(exit_code =>
        JSON.stringify({ type: "item.completed", item: { type: "command_execution", exit_code } })).join("\n"));
      assert.equal(events(-1, -1).failure.sandboxFailure, true);
      for (const result of [events(), events(1), events(-1, 0), events(0, -1)]) assert.equal(result.failure, undefined);
    });

    await test("Scout fails when all launches fail despite resource discovery and a final answer", async () => {
      const result = await client.callTool("subagent_delegate", {
        cwd: tmpGitDir, prompt: "[SANDBOX_BLOCKED] trace app.txt", preset: "scout", waitMs: 20000,
      });
      assert.equal(result.isError, true, result.content[0].text);
      assert.match(result.content[0].text, /All command attempts returned exit=-1/);
      assert.match(result.content[0].text, /\[Failure: sandbox\]/);
    });

    await test("Async writers yield to independent work, then allow blocking collection", async () => {
      const meta = { "com.google.antigravity/cascadeId": "writer-A" };
      const run = await client.callTool("subagent_delegate", {
        cwd: tmpGitDir, prompt: "[SLOW] work", sandbox: "workspace-write", worktree: true, waitMs: 0,
      }, meta);
      const { jobId, message } = JSON.parse(run.content[0].text);
      assert.match(message, /independent work/);
      const wrong = await client.callTool("subagent_wait", { jobId, waitMs: 0 }, { cascadeId: "writer-B" });
      assert.equal(wrong.isError, true);
      for (const args of [{ jobId }, { jobIds: [jobId], mode: "all" }]) {
        const check = await client.callTool("subagent_wait", { ...args, waitMs: 60000 }, meta);
        const pending = JSON.parse(check.content[0].text);
        assert.equal(pending.status, "running");
        assert.match(pending.message, /blocked:true/);
      }
      const done = await client.callTool("subagent_wait", { jobId, blocked: true, waitMs: 60000 }, meta);
      assert.match(done.content[0].text, /Exit: 0/);
      await client.callTool("subagent_worktree_cleanup", { jobId, force: true }, meta);
    });

    await test("Delivery gate catches missing tests, rejects weakening and checks the continued snapshot", async () => {
      assert.ok(declaredOmission("新增平台专项测试", "未添加平台测试"));
      assert.equal(declaredOmission("Run existing tests", "No new tests were added"), null);
      assert.equal(declaredOmission("Add tests", "All new tests passed"), null);
      assert.equal(declaredOmission("Do not add tests", "No tests were added"), null);
      assert.ok(declaredOmission("implement feature", "[UNDELIVERED] missing API"));
      const task = { cwd: tmpGitDir, sandbox: "workspace-write", worktree: true, waitMs: 20000, prompt: "[EDIT_FILE] Add thorough unit tests" };
      const legacy = await client.callTool("subagent_delegate", { ...task, prompt: task.prompt + " [OMIT_TESTS]" });
      assert.equal(legacy.isError, true);
      assert.match(legacy.content[0].text, /missing requested tests/);
      const legacyId = legacy.content[0].text.match(/continueJobId=([\w-]+)/)[1];
      await client.callTool("subagent_worktree_cleanup", { jobId: legacyId, force: true });
      const deliverables = [{ path: "app.txt", added: "edited-by-mock" }, { path: "app.test.js", added: "platformMigration" }];
      const failed = await client.callTool("subagent_delegate", { ...task, deliverables });
      assert.equal(failed.isError, true, failed.content[0].text);
      assert.match(failed.content[0].text, /Missing change evidence: .*app.test.js/);
      const id = failed.content[0].text.match(/continueJobId=([\w-]+)/)[1];
      const check = await client.callTool("subagent_worktree_integrate", { jobId: id, mode: "check" });
      assert.equal(check.structuredContent.clean, true);
      assert.equal(check.structuredContent.canApply, false);
      assert.equal(check.structuredContent.failureKind, "delivery");
      assert.equal(check.structuredContent.blockers[0].code, "delivery");
      const apply = await client.callTool("subagent_worktree_integrate", { jobId: id, mode: "apply" });
      assert.match(apply.content[0].text, /Incomplete delivery/);
      const retry = { ...task, continueJobId: id, prompt: "[ADD_TEST] finish" };
      assert.equal((await client.callTool("subagent_delegate", retry)).isError, true);
      const done = await client.callTool("subagent_delegate", { ...retry, deliverables });
      assert.equal(done.isError, false, done.content[0].text);
      const jobId = done.content[0].text.match(/Job: ([\w-]+)/)[1];
      fs.appendFileSync(path.join(done.content[0].text.match(/Worktree: ([^\]\n]+)/)[1], "app.txt"), "external edit");
      const changed = await client.callTool("subagent_worktree_integrate", { jobId, mode: "check" });
      assert.equal(changed.structuredContent.canApply, false);
      assert.equal(changed.structuredContent.blockers[0].code, "snapshot");
      const stale = await client.callTool("subagent_worktree_integrate", { jobId, mode: "apply" });
      assert.equal(stale.isError, true);
      await client.callTool("subagent_worktree_cleanup", { jobId, force: true });
      const mixed = await client.callTool("subagent_batch", { cwd: tmpGitDir, waitMs: 20000, tasks: [
        { id: "edit", prompt: "[EDIT_FILE]", sandbox: "workspace-write", worktree: true, deliverables },
        { id: "consumer", dependsOn: ["edit"], prompt: "must not run" },
      ] });
      const [edit, consumer] = JSON.parse(mixed.content[0].text).tasks;
      assert.equal(edit.ok, false);
      assert.equal(consumer.status, "failed");
      assert.match(JSON.stringify(consumer), /Skipped task/);
      await client.callTool("subagent_worktree_cleanup", { jobId: edit.jobId, force: true });
      const bad = await client.callTool("subagent_batch", { cwd: tmpGitDir, tasks: [
        { id: "bad", prompt: "skip", sandbox: "workspace-write", deliverables: [{ path: "../secret" }] },
      ] });
      assert.match(bad.content[0].text, /Invalid deliverable/);
    });

    await test("Bound scope samples, override cache policy and slice waits independently", () => {
      const sample = scopeSample(Array(6564).fill("x".repeat(400)), x => x);
      assert.ok(sample.length < 2000 && sample.includes("scope_audits"));
      assert.deepEqual(buildTools({ isolateCaches: [] }, tmpGitDir, "workspace-write"), []);
      assert.deepEqual(buildTools({ verificationCommands: ["cargo test"] }, tmpGitDir, "read-only"), []);
      const old = process.env.SUBAGENT_WAIT_SLICE_SEC;
      try {
        delete process.env.SUBAGENT_WAIT_SLICE_SEC;
        assert.equal(waitBudgetSec([{}]), 150);
        assert.equal(waitBudgetSec([{}, {}]), 150);
        assert.equal(waitBudgetSec([{ deadlineAt: Date.now() - 1000 }]), 31);
        process.env.SUBAGENT_WAIT_SLICE_SEC = "invalid";
        assert.equal(waitBudgetSec([{}]), 150);
        process.env.SUBAGENT_WAIT_SLICE_SEC = "0";
        assert.equal(waitBudgetSec([{}]), 930);
        process.env.SUBAGENT_WAIT_SLICE_SEC = "90";
        assert.equal(waitBudgetSec([{}, {}]), 90);
      } finally {
        if (old === undefined) delete process.env.SUBAGENT_WAIT_SLICE_SEC;
        else process.env.SUBAGENT_WAIT_SLICE_SEC = old;
      }
    });

    await test("Isolated Cargo output, restored Tauri schemas, deny rules and audit retention", async () => {
      const cwd = path.join(integrationRoot, "tauri");
      const dir = path.join(cwd, "src-tauri");
      const capture = "src-tauri/src/continuous_capture";
      fs.mkdirSync(path.join(cwd, capture), { recursive: true });
      for (const file of ["commit.rs", "store.rs"]) fs.writeFileSync(path.join(cwd, capture, file), "old\n");
      fs.mkdirSync(path.join(dir, "gen/schemas"), { recursive: true });
      for (const file of ["Cargo.toml", "build.rs", "tauri.conf.json", "gen/schemas/desktop-schema.json", "gen/schemas/windows-schema.json"]) {
        fs.writeFileSync(path.join(dir, file), "baseline");
      }
      fs.writeFileSync(path.join(cwd, ".gitignore"), "src-tauri/target/\n");
      git(["init"], { cwd });
      git(["add", "."], { cwd });
      git(["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "base"], { cwd });
      const task = { cwd, prompt: "[BUILD_TAURI] [EDIT_FILE]", model: "sol", worktree: true,
        sandbox: "workspace-write", strictVerification: true, allowedPaths: ["app.txt"], onViolation: "fail", waitMs: 15000 };
      const edit = { ...task, prompt: "[BUILD_TAURI] [CAPTURE_EDIT]" };
      const scoped = buildScopePolicy({ cwd: dir, cwdRelPrefix: "src-tauri", protectUi: true,
        allowedPaths: ["src/continuous_capture", "missing", "build.rs"] });
      assert.deepEqual(scoped.rawAllowed, ["src/continuous_capture/**", "missing", "build.rs"]);
      assert.deepEqual(evaluatePathScope([capture + "/sub/ok.rs", capture + "/bad.vue",
        "src-tauri/missing/new.rs", "src-tauri/src/continuous_capture_extra/file.rs"], scoped)
        .map(v => v.reason), ["forbidden", "outside_allowed", "outside_allowed"]);
      const directory = await client.callTool("subagent_delegate", { ...edit, allowedPaths: [capture] });
      assert.equal(directory.isError, false, directory.content[0].text);
      assert.match(directory.content[0].text, /continuous_capture\/\*\*/);
      const forbidden = await client.callTool("subagent_delegate", { ...edit, allowedPaths: ["src-tauri/src"], forbiddenPaths: [capture] });
      assert.equal(forbidden.isError, true);
      assert.doesNotMatch(forbidden.content[0].text, /continueJobId=/);
      const rejected = await client.callTool("subagent_delegate", edit);
      const details = rejected.content[0].text;
      assert.equal(rejected.isError, true);
      assert.match(details, /\[Scope recovery\]/, details);
      const files = JSON.parse(details.match(/in order to original allowedPaths: (\[.*?\])/)[1]);
      assert.deepEqual([...files].sort(), ["commit.rs", "store.rs", "tests.rs"].map(name => capture + "/" + name));
      const checkout = details.match(/Worktree: ([^\]\n]+)/)[1];
      const status = cwd => git(["status", "--porcelain"], { cwd, stdio: "pipe", encoding: "utf8" }).trim();
      assert.equal(status(checkout), "");
      const retry = { ...task, prompt: "[BUILD_TAURI] verify restored files", continueJobId: details.match(/continueJobId=([\w-]+)/)[1],
        allowedPaths: [...task.allowedPaths, ...files] };
      const cleanup = await client.callTool("subagent_worktree_cleanup", { jobId: retry.continueJobId });
      assert.match(cleanup.content[0].text, /Pending scope recovery/);
      for (const change of [{ allowedPaths: [capture + "/**"] }, { strictVerification: false }, { allowedPaths: task.allowedPaths }]) {
        const refused = await client.callTool("subagent_delegate", { ...retry, ...change });
        assert.match(refused.content[0].text, /matching original cwd/);
      }
      const restored = await client.callTool("subagent_delegate", retry);
      assert.equal(restored.isError, false, restored.content[0].text);
      for (const name of files) {
        assert.equal(fs.readFileSync(path.join(checkout, name), "utf8").trim(), "edited " + path.basename(name));
      }
      assert.equal(status(cwd), "");
      const mixed = await client.callTool("subagent_delegate", { ...edit, prompt: edit.prompt + " [EDIT_FILE]" });
      const mixedText = mixed.content[0].text;
      assert.match(mixedText, /\[Scope recovery\]/);
      const mixedDir = mixedText.match(/Worktree: ([^\]\n]+)/)[1];
      assert.equal(status(mixedDir), "?? app.txt");
      fs.writeFileSync(path.join(mixedDir, "app.txt"), "changed externally");
      const changed = await client.callTool("subagent_delegate", { ...retry,
        continueJobId: mixedText.match(/continueJobId=([\w-]+)/)[1] });
      assert.match(changed.content[0].text, /worktree changed/i);
      assert.equal(status(mixedDir), "?? app.txt");
      const result = await client.callTool("subagent_delegate", task);
      const msg = result.content[0].text;
      assert.equal(result.isError, false, msg);
      assert.match(msg, /Restored and rechecked 2/);
      const work = JSON.parse(msg.split("\n").at(-1)).cwd;
      assert.equal(fs.readFileSync(path.join(work, "src-tauri/gen/schemas/desktop-schema.json"), "utf8"), "baseline");
      assert.ok(!fs.existsSync(path.join(work, "src-tauri/target/cache.bin")));
      const db = new DatabaseSync(path.join(tmpDataDir, "hub-state.sqlite"), { readOnly: true });
      try {
        const audit = JSON.parse(db.prepare("SELECT data_json FROM scope_audits WHERE job_id=?").get(msg.match(/Job: ([\w-]+)/)[1]).data_json);
        assert.equal(audit.reverted.length, 2);
      } finally { db.close(); }
      const timeout = await client.callTool("subagent_delegate", { ...task, prompt: "[PARTIAL_BEFORE_HANG] [SILENT_HANG]",
        timeoutSec: 3, budgetReminders: false });
      const timeoutText = timeout.content[0].text;
      assert.match(timeoutText, /TIMED OUT/);
      const retained = timeoutText.match(/continueJobId=([\w-]+)/)?.[1];
      assert.ok(retained, timeoutText);
      const partial = path.join(timeoutText.match(/Worktree: ([^\]\n]+)/)[1], "app.txt");
      assert.equal(fs.readFileSync(partial, "utf8"), "partial");
      fs.writeFileSync(partial, "external edit");
      const dirty = await client.callTool("subagent_delegate", { ...task, continueJobId: retained });
      assert.match(dirty.content[0].text, /worktree changed/i);
      assert.equal(fs.readFileSync(partial, "utf8"), "external edit");
      const red = await client.callTool("subagent_delegate", { ...task, prompt: task.prompt + " [RED_CARGO]" });
      const redText = red.content[0].text;
      assert.equal(red.isError, true, redText);
      assert.match(redText, /Restored and rechecked 2/);
      assert.match(redText, /failed=1/);
      assert.match(redText, /Failure: test_failed/);
      assert.doesNotMatch(redText, /Scope violation gate/);
      const continueJobId = redText.match(/continueJobId=([\w-]+)/)?.[1];
      assert.ok(continueJobId, redText);
      const resume = { ...task, continueJobId, prompt: "[BUILD_TAURI] finish and verify" };
      const weak = await client.callTool("subagent_delegate", { ...resume, strictVerification: false });
      assert.match(weak.content[0].text, /matching original cwd/);
      const resumed = await client.callTool("subagent_delegate", resume);
      assert.equal(resumed.isError, false, resumed.content[0].text);
      const resumedData = JSON.parse(resumed.content[0].text.split("\n").at(-1));
      assert.match(resumedData.echo, /partial edits already on disk/);
      assert.equal(fs.readFileSync(path.join(resumedData.cwd, "app.txt"), "utf8").trim(), "edited-by-mock-codex");
      const stale = await client.callTool("subagent_delegate", resume);
      assert.match(stale.content[0].text, /latest unchanged/);
      for (const extra of [{ forbiddenPaths: ["src-tauri/gen/**"] }, { isolateCaches: [] }, { allowedPaths: ["other.txt"] }]) {
        const denied = await client.callTool("subagent_delegate", { ...task, ...extra });
        assert.equal(denied.isError, true, denied.content[0].text);
        assert.match(denied.content[0].text, /Scope violation gate/);
      }
    });

    await test("Cache directories are unique, outside the project and independently disposable", async () => {
      const a = createBuildCache(["go", "gradle", "python", "cargo", "npm"], [tmpGitDir]);
      const b = createBuildCache(["go"], [tmpGitDir]);
      try {
        assert.equal(Object.values(a.env).filter(Boolean).length, 6);
        assert.notEqual(a.root, b.root);
        assert.throws(() => createBuildCache(["go"], [os.tmpdir()]), /inside the project/);
        await a.cleanup();
        assert.ok(fs.existsSync(b.env.GOCACHE));
      } finally {
        await Promise.all([a.cleanup(), b.cleanup()]);
      }
    });

    await test("Throughput distinguishes peak overlap, missing usage, routes and attempts", () => {
      const span = (start, end, tokens, route = "subscription") =>
        ({ start, end, tokens, model: "sol", route, status: "completed" });
      const report = summarizeThroughput([{ kind: "delegate", status: "interrupted",
        attempts: [{ start: 0, status: "running" }] }, { kind: "delegate", attempts: [
        span(0, 5000, 100), span(1000, 2000, 20), span(3000, 4000, null),
        span(5000, 6000, 25), span(6000, 7000, 40, "relay"),
      ] }, { kind: "delegate", startedAt: new Date(7000).toISOString(), finishedAt: new Date(8000).toISOString(),
        model: "sol", route: "subscription", tokenUsage: { outputTokens: 10 }, status: "timed_out" }]);
      assert.equal(report.missingUsage, 1);
      assert.deepEqual(report.groups.map(g => [g.source, g.peak, g.samples, g.tokensPerSec]), [
        ["attempt", 2, 2, 20], ["attempt", 1, 1, 25], ["attempt", 1, 1, 40], ["job", 1, 1, 10],
      ]);
    });

    await test("Reminder thresholds survive retries and rejected steer without changing deadlines", async () => {
      const sent = new Set(), messages = [];
      const controller = new AbortController();
      for (const left of [29, 28, 14, 4, 3]) {
        const stop = scheduleReminders({
          deadlineAt: Date.now() + left * 1000, budgetMs: 100_000, sent, signal: controller.signal,
          steer: async text => { messages.push(text); throw Error("not steerable"); }, log: () => {},
        });
        await Promise.resolve();
        stop();
      }
      assert.deepEqual([...sent], [30, 15, 5]);
      assert.equal(messages.length, 3);
      assert.match(messages.at(-1), /Wrap up/);
    });

    await test("Delegate validation, cache environment, actual budget steer and persisted stats", async () => {
      const base = { cwd: tmpGitDir, prompt: "[CACHE_CHECK]", sandbox: "workspace-write", model: "sol" };
      for (const options of [
        { verificationMode: "targeted" }, { verificationCommands: ["go test"] },
        { verificationMode: "static", strictVerification: true },
        { verificationMode: "deferred", preset: "tdd-hardening" },
        { isolateCaches: ["go"], sandbox: "read-only" },
      ]) {
        const bad = await client.callTool("subagent_delegate", { ...base, ...options });
        assert.equal(bad.isError, true, JSON.stringify(options));
      }
      assert.match(verificationInstructions({ verificationMode: "deferred" }), /Leave all verification/);
      const result = await client.callTool("subagent_delegate", { ...base, isolateCaches: ["go"],
        verificationMode: "targeted", verificationCommands: ["go test ./..."] });
      assert.equal(result.isError, false, result.content[0].text);
      const echo = JSON.parse(result.content[0].text.split("\n").at(-1));
      assert.match(echo.echo, /go test/);
      assert.equal(echo.cacheExists, true);
      assert.equal(echo.networkAccess, false);
      assert.ok(echo.writableRoots.includes(path.dirname(echo.goCache)));
      assert.equal(path.dirname(echo.goCache), path.dirname(echo.goTmp));
      assert.equal(fs.existsSync(path.dirname(echo.goCache)), false);
      const steered = await client.callTool("subagent_delegate", { cwd: tmpGitDir, prompt: "[SILENT_HANG]",
        timeoutSec: 3, budgetReminders: true, verificationMode: "static", waitMs: 5000 });
      assert.equal(steered.isError, false, steered.content[0].text);
      const reply = JSON.parse(steered.content[0].text.split("\n").at(-1));
      assert.match(reply.steered, /Time budget/);
      assert.match(reply.echo, /Do not build/);
      const stats = await client.callTool("subagent_sessions", { throughputOnly: true });
      assert.ok(JSON.parse(stats.content[0].text).groups.some(g => g.source === "attempt" && g.tokensPerSec > 0));
    });

    await test("Network grace extends a live delegate only on evidence; read-only subscription retries once", async () => {
      const args = { cwd: tmpGitDir, route: "subscription", model: "sol", waitMs: 10000 };
      const invalid = await client.callTool("subagent_delegate", { ...args, prompt: "probe", networkGraceSec: 181 });
      assert.equal(invalid.isError, true);
      const result = await client.callTool("subagent_delegate", { ...args, prompt: "[SLOW] [RECONNECT]",
        timeoutSec: 1.5, networkGraceSec: 2, budgetReminders: false });
      assert.equal(result.isError, false, result.content[0].text);
      const review = await client.callTool("subagent_review", { ...args, prompt: "[ROUTING_DOWN]", uncommitted: true, timeoutSec: 45 });
      const text = review.content[0].text;
      assert.equal(review.isError, true, text);
      const jobId = text.match(/Job: ([\w-]+)/)?.[1];
      assert.ok(jobId, text);
      const trace = await client.callTool("subagent_trace", { jobId, types: ["network"] });
      assert.equal(trace.content[0].text.match(/retrying read-only review/g)?.length, 1, trace.content[0].text);
    });

    await test("Batch validates every verification plan before launch and forwards options", async () => {
      const task = { id: "one", prompt: "inspect", verificationMode: "deferred" };
      const invalid = await client.callTool("subagent_batch", { cwd: tmpGitDir, tasks: [
        task, { id: "two", prompt: "inspect", verificationMode: "targeted" },
      ] });
      assert.match(invalid.content[0].text, /verificationCommands/);
      const result = await client.callTool("subagent_batch", { cwd: tmpGitDir, tasks: [task], waitMs: 5000 });
      assert.match(JSON.stringify(result), /Leave all verification/);
    });

    await test("Host grants, blocked relay, compact schemas and single-step escalation", async () => {
      const grant = { projects: [{ cwd: tmpGitDir, networkAccess: true, extraWriteRoots: [tmpDataDir] }], dailyUsd: 0 };
      const peer = createMcpClient({ ...mockEnv, SUBAGENT_POLICY_JSON: JSON.stringify(grant) }, ["--data-dir", tmpDataDir]);
      try {
        await peer.call("initialize", { protocolVersion: "2024-11-05" });
        const base = { cwd: tmpGitDir, prompt: "inspect", sandbox: "workspace-write", networkAccess: true };
        const denied = await client.callTool("subagent_delegate", base);
        assert.equal(denied.isError, true);
        const granted = await peer.callTool("subagent_delegate", { ...base, extraWriteRoots: [tmpDataDir] });
        assert.equal(granted.isError, false, granted.content[0].text);
        const echo = JSON.parse(granted.content[0].text.split("\n").at(-1));
        assert.equal(echo.networkAccess, true);
        assert.ok(echo.writableRoots.includes(fs.realpathSync.native(tmpDataDir)));
        const noReplay = await peer.callTool("subagent_delegate", {
          ...base, prompt: "[USAGE_LIMIT_ON_SUBSCRIPTION]", model: "sol",
        });
        assert.equal(noReplay.isError, true);
        assert.match(noReplay.content[0].text, /no extended access/);
        const refused = await peer.callTool("subagent_delegate", { ...base, extraWriteRoots: [integrationRoot] });
        assert.equal(refused.isError, true);
        const blocked = await peer.callTool("subagent_review", { cwd: tmpGitDir, route: "relay" });
        assert.match(blocked.content[0].text, /budget exhausted/);
        const upgrade = await peer.callTool("subagent_delegate", { cwd: tmpGitDir, model: "sol", prompt: "[MOCK_BLOCK]", autoEscalate: true });
        assert.match(upgrade.content[0].text, /Model: gpt-6\.2-sol \| Reasoning: high/);
        for (const [taskType, expected] of [["routine", "gpt-6.2-sol | Reasoning: medium"], ["complex", "gpt-6.3-astra | Reasoning: medium"]]) {
          const result = await peer.callTool("subagent_delegate", { cwd: tmpGitDir, taskType, prompt: "[MOCK_BLOCK]", autoEscalate: true });
          assert.ok(result.content[0].text.includes(expected), result.content[0].text);
        }
        const paidRetry = await peer.callTool("subagent_delegate", {
          cwd: tmpGitDir, model: "sol", prompt: "[USAGE_LIMIT_ON_SUBSCRIPTION]",
        });
        assert.match(paidRetry.content[0].text, /budget exhausted/);
        const repaired = await peer.callTool("subagent_delegate", {
          cwd: tmpGitDir, model: "sol", prompt: "[MOCK_REPAIR]", sandbox: "workspace-write",
          worktree: true, autoEscalate: true, strictVerification: true, onViolation: "fail",
        });
        assert.equal(repaired.isError, false, repaired.content[0].text);
        assert.match(repaired.content[0].text, /Repair pass:/);
        assert.match(repaired.content[0].text, /Reasoning: high/);
        const repairedId = /Job: ([0-9a-f-]+)/.exec(repaired.content[0].text)[1];
        await peer.callTool("subagent_worktree_cleanup", { jobId: repairedId });
        const missingDep = await peer.callTool("subagent_delegate", {
          cwd: tmpGitDir, prompt: "[MOCK_REPAIR] [MISSING_DEP]", sandbox: "workspace-write",
          worktree: true, autoEscalate: true, strictVerification: true, onViolation: "fail",
        });
        assert.equal(missingDep.isError, true);
        assert.doesNotMatch(missingDep.content[0].text, /Repair pass:/);
        const report = await peer.callTool("subagent_quota", { cwd: tmpGitDir, includePolicy: true });
        assert.equal(report.structuredContent.executionPolicy.networkAccess, true);
        const brief = await peer.callTool("subagent_quota", { brief: true });
        assert.match(brief.content[0].text, /"dailyUsd":0/);
        assert.equal(brief.structuredContent, undefined);
        const deniedTicket = await peer.callTool("subagent_maintenance", { ticket: "unapproved" });
        assert.match(deniedTicket.content[0].text, /No host approval/);
      } finally { await peer.close(); }
    });

    await test("Missing ignored inputs block before inference, then retained work verifies against authorized copies", async () => {
      const cwd = path.join(integrationRoot, "node-inputs");
      fs.mkdirSync(cwd);
      const run = (...args) => git(args, { cwd });
      run("init");
      fs.writeFileSync(path.join(cwd, ".gitignore"), "node_modules/\nprivate/\n");
      fs.writeFileSync(path.join(cwd, "app.txt"), "original\n");
      fs.writeFileSync(path.join(cwd, "package.json"), "{}");
      run("add", ".");
      run("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "baseline");
      for (const name of ["node_modules/three/index.js", "private/dictionary.json"]) {
        fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
        fs.writeFileSync(path.join(cwd, name), "{}");
      }
      const worktreeInputs = ["node_modules", "private/dictionary.json"];
      const task = { cwd, sandbox: "workspace-write", worktree: true, waitMs: 20000,
        prompt: "[NODE_INPUTS] [EDIT_FILE] [UNDELIVERED_INPUTS]", allowedPaths: ["app.txt"],
        verificationMode: "targeted", verificationCommands: ["node --test tests/*.test.ts"],
        strictVerification: true, deliverables: [{ path: "app.txt", added: "edited-by-mock" }] };
      const preflight = await client.callTool("subagent_delegate", { ...task, requiredInputs: worktreeInputs });
      assert.match(preflight.content[0].text, /Environment preflight.*Missing required/);
      const failed = await client.callTool("subagent_delegate", task);
      const message = failed.content[0].text;
      assert.match(message, /Failure: environment/);
      const recovery = JSON.parse(message.match(/\[Recovery verify_only\] (.+)/)[1]);
      assert.equal(recovery.verifyOnly, true);
      const continueJobId = message.match(/continueJobId=([\w-]+)/)[1];
      const work = message.match(/Worktree: ([^\]\n]+)/)[1];
      const check = await client.callTool("subagent_worktree_integrate", { jobId: continueJobId, mode: "check" });
      assert.equal(check.structuredContent.clean, true);
      assert.equal(check.structuredContent.canApply, false);
      assert.equal(check.structuredContent.recovery.action, "verify_only");
      assert.equal(check.structuredContent.recovery.preserveWorktree, true);
      assert.deepEqual(check.structuredContent.recovery.request, recovery);
      assert.deepEqual(check.structuredContent.blockers.map(b => b.code), ["environment", "delivery", "verification", "writer_not_successful"]);
      const peer = createMcpClient({ ...mockEnv, SUBAGENT_POLICY_JSON: JSON.stringify({ projects: [{ cwd, worktreeInputs }] }) },
        ["--data-dir", tmpDataDir]);
      try {
        await peer.call("initialize", { protocolVersion: "2024-11-05" });
        const retry = { ...task, prompt: "[NODE_INPUTS] retest", verifyOnly: true, continueJobId };
        const mismatch = await peer.callTool("subagent_delegate", { ...retry, verificationCommands: ["npm test"] });
        assert.equal(mismatch.isError, true);
        const result = await peer.callTool("subagent_delegate", { ...recovery, waitMs: 20000 });
        assert.equal(result.isError, false, result.content[0].text);
        assert.ok(result.content[0].text.includes(work));
        for (const name of worktreeInputs) assert.equal(fs.existsSync(path.join(work, name)), false);
        const jobId = result.content[0].text.match(/Job: ([\w-]+)/)[1];
        const ready = await peer.callTool("subagent_worktree_integrate", { jobId, mode: "check" });
        assert.equal(ready.structuredContent?.canApply, true, ready.content[0].text);
        const applied = await peer.callTool("subagent_worktree_integrate", { jobId, mode: "apply", cleanupAfter: true });
        assert.equal(applied.structuredContent?.cleanedUp, true, applied.content[0].text);
        assert.match(fs.readFileSync(path.join(cwd, "app.txt"), "utf8"), /edited-by-mock/);
        assert.equal(fs.readFileSync(path.join(cwd, "private/dictionary.json"), "utf8"), "{}");
        const another = await client.callTool("subagent_delegate", task);
        const changed = await peer.callTool("subagent_delegate", { ...retry, prompt: "[NODE_INPUTS] [MUTATE_VERIFY]",
          continueJobId: another.content[0].text.match(/continueJobId=([\w-]+)/)[1] });
        assert.match(changed.content[0].text, /Failure: snapshot_changed/);
        assert.doesNotMatch(changed.content[0].text, /continueJobId=/);
        fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ dependencies: { three: "1" } }));
        fs.writeFileSync(path.join(cwd, "node_modules/three/package.json"), "{}");
        run("add", "package.json");
        run("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "Declare dependency");
        const blocked = await client.callTool("subagent_delegate", task);
        assert.match(blocked.content[0].text, /Environment preflight.*node_modules.*worktreeInputs/);
        assert.doesNotMatch(blocked.content[0].text, /Actions:|Retained worktree/);
        const authorized = await peer.callTool("subagent_delegate", { ...task, prompt: "[NODE_INPUTS] [EDIT_FILE]" });
        assert.equal(authorized.isError, false, authorized.content[0].text);
        const authorizedTree = authorized.content[0].text.match(/Worktree: ([^\]\n]+)/)[1];
        assert.ok(!fs.existsSync(path.join(authorizedTree, "node_modules")));
      } finally { await peer.close(); }
    });

    const runWaitScript = (args) =>
      new Promise((resolve) => {
        const proc = spawn(process.execPath, [WAIT_SCRIPT_PATH, ...args], {
          stdio: ["ignore", "pipe", "pipe"],
          cwd: integrationRoot,
          env: sanitizedGitEnv(mockEnv),
          windowsHide: true,
        });
        let stdout = "";
        let stderr = "";
        proc.stdout.on("data", (d) => (stdout += d.toString("utf8")));
        proc.stderr.on("data", (d) => (stderr += d.toString("utf8")));
        proc.once("exit", (code) => resolve({ code, stdout, stderr }));
      });

    await test("MCP initialize, tools/list (annotations + app-only), & MCP App resources", async () => {
      const init = await client.call("initialize", { protocolVersion: "2024-11-05" });
      assert.equal(init.protocolVersion, "2024-11-05");
      assert.equal(init.serverInfo.name, "subagent-hub");
      assert.equal(init.serverInfo.version, JSON.parse(fs.readFileSync(path.join(__dirname, "..", "plugin.json"), "utf8")).version);
      assert.ok(init.capabilities?.resources, "Server must advertise resources capability for MCP Apps");
      const fallback = await client.call("initialize", { protocolVersion: "2099-01-01" });
      assert.equal(fallback.protocolVersion, "2025-11-25");

      const listed = await client.call("tools/list", {});
      const byName = new Map(listed.tools.map((t) => [t.name, t]));
      const names = [...byName.keys()].sort();
      assert.deepEqual(names, [
        "subagent_app_control",
        "subagent_app_health",
        "subagent_app_quota",
        "subagent_app_telemetry",
        "subagent_batch",
        "subagent_delegate",
        "subagent_direct",
        "subagent_list_models",
        "subagent_maintenance",
        "subagent_open_monitor",
        "subagent_quota",
        "subagent_review",
        "subagent_scout",
        "subagent_sessions",
        "subagent_trace",
        "subagent_wait",
        "subagent_worktree_cleanup",
        "subagent_worktree_integrate",
      ]);

      // Every tool must carry standard MCP annotations
      for (const tool of listed.tools) {
        assert.ok(tool.annotations && typeof tool.annotations.readOnlyHint === "boolean", `Missing annotations on ${tool.name}`);
        assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
      }
      assert.equal(byName.get("subagent_quota").annotations.readOnlyHint, true);
      assert.equal(byName.get("subagent_sessions").annotations.readOnlyHint, true);
      assert.equal(byName.get("subagent_worktree_cleanup").annotations.destructiveHint, true);
      assert.deepEqual(byName.get("subagent_app_telemetry")._meta?.ui?.visibility, ["app"]);
      assert.equal(byName.get("subagent_open_monitor")._meta?.ui?.resourceUri, "ui://subagent-hub/monitor.html");

      // MCP App resource listing & reading
      const resList = await client.call("resources/list", {});
      assert.equal(resList.resources.length, 1);
      assert.equal(resList.resources[0].uri, "ui://subagent-hub/monitor.html");
      assert.equal(resList.resources[0].mimeType, "text/html;profile=mcp-app");
      const resRead = await client.call("resources/read", { uri: "ui://subagent-hub/monitor.html" });
      assert.match(resRead.contents[0].text, /ui\/initialize/);
      assert.match(resRead.contents[0].text, /com\.google\.antigravity\/toggle-aux-pane/);

      const badArgs = await client.callTool("subagent_list_models", { unsupported: true });
      assert.equal(badArgs.isError, true);
      assert.match(badArgs.content[0].text, /unsupported field "unsupported"/);
    });

    await test("Ephemeral delegate with images, outputSchema, approval decline & context warning", async () => {
      const preflight = await client.callTool("subagent_quota", { model: "luna", forceRefresh: true });
      assert.equal(preflight.structuredContent.channel, "relay");
      assert.equal(preflight.structuredContent.model, translationRelay);
      assert.match(preflight.content[0].text, /Plus: skipped/);
      const res = await client.callTool("subagent_delegate", {
        prompt: "[ASK_APPROVAL] [HIGH_CONTEXT] Check screenshot",
        cwd: tmpImgDir,
        model: "luna",
        reasoningEffort: "ultra",
        images: ["ui.png"],
        outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
      });
      assert.equal(res.isError, false);
      const text = res.content[0].text;
      assert.match(text, /Model: my-codex\/gpt-6-luna/);
      assert.match(text, /\[Route: relay \(my-codex\) \| Reason: luna_relay_only/);
      assert.doesNotMatch(text, /Billing: Plus/);
      assert.match(text, /Reasoning: ultra/);
      assert.match(text, /80\.0% hit/);
      assert.match(text, /Context: 85000\/100000 \(85%\)/);
      assert.match(text, /\[CONTEXT_WARNING\]/);
      assert.doesNotMatch(text, /Thread:/); // ephemeral should not expose Thread
      const jsonLine = text.split("\n").at(-1);
      const payload = JSON.parse(jsonLine);
      assert.equal(payload.images, 1);
      assert.equal(payload.hasSchema, true);
      assert.equal(payload.sandbox, "readOnly");
    });

    await test("Persistent sessionKey: warm worker reuse + sandbox switch read-only -> workspace-write", async () => {
      const r1 = await client.callTool("subagent_delegate", {
        prompt: "Turn 1 read-only",
        cwd: tmpImgDir,
        sessionKey: "work-1",
        sandbox: "read-only",
        model: "sol",
        reasoningEffort: "high",
      });
      assert.equal(r1.isError, false);
      assert.match(r1.content[0].text, /Session: work-1/);
      assert.match(r1.content[0].text, /Thread: 00000000-/);
      assert.doesNotMatch(r1.content[0].text, /\| Warm\]/);

      // Check subagent_sessions reports warm worker
      const sessRes = await client.callTool("subagent_sessions", {});
      const sessJson = JSON.parse(sessRes.content[0].text);
      assert.equal(sessJson.warmWorkers, 1);
      assert.equal(sessJson.sessions[0].warm, true);

      // Turn 2 same config -> MUST reuse warm worker!
      const r2 = await client.callTool("subagent_delegate", {
        prompt: "Turn 2 warm",
        cwd: tmpImgDir,
        sessionKey: "work-1",
        sandbox: "read-only",
        reasoningEffort: "high",
      });
      assert.equal(r2.isError, false);
      assert.match(r2.content[0].text, /\| Warm\]/);

      // Turn 3 switch sandbox -> evicts warm worker, resumes in workspace-write!
      const r3 = await client.callTool("subagent_delegate", {
        prompt: "Turn 3 edit",
        cwd: tmpImgDir,
        sessionKey: "work-1",
        sandbox: "workspace-write",
        reasoningEffort: "high",
      });
      assert.equal(r3.isError, false);
      assert.match(r3.content[0].text, /Sandbox: workspace-write/);
      assert.doesNotMatch(r3.content[0].text, /\| Warm\]/);
      const payload = JSON.parse(r3.content[0].text.split("\n").at(-1));
      assert.equal(payload.sandbox, "workspaceWrite");
    });

    await test("waitMs background job + live telemetry + mid-turn steer + notifications/progress", async () => {
      const rRunning = await client.callTool(
        "subagent_delegate",
        {
          prompt: "[SLOW] Long exploration",
          cwd: tmpImgDir,
          model: "luna",
          reasoningEffort: "medium",
          waitMs: 1000,
        },
        { progressToken: "pt-1" }
      );
      assert.equal(rRunning.isError ?? false, false);
      const running = JSON.parse(rRunning.content[0].text);
      assert.equal(running.status, "running");
      assert.ok(running.jobId);
      assert.equal(running.telemetry.plan.steps[0].step, "Read code");
      assert.deepEqual(running.telemetry.diffSummary.files, ["foo.js"]);

      // Steer mid-turn!
      const rFinal = await client.callTool("subagent_wait", {
        jobId: running.jobId,
        steer: "Focus on bar.js instead",
        waitMs: 5000,
      });
      assert.equal(rFinal.isError, false);
      const payload = JSON.parse(rFinal.content[0].text.split("\n").at(-1));
      assert.equal(payload.steered, "Focus on bar.js instead");
      assert.ok(client.notifications.some((n) => n.method === "notifications/progress" && n.params.progressToken === "pt-1"));
    });

    await test("waitMs background job + cancel: true", async () => {
      const rRunning = await client.callTool("subagent_delegate", {
        prompt: "[SLOW] To be cancelled",
        cwd: tmpImgDir,
        model: "luna",
        reasoningEffort: "low",
        waitMs: 1000,
      });
      const running = JSON.parse(rRunning.content[0].text);
      assert.equal(running.status, "running");

      const rCancel = await client.callTool("subagent_wait", {
        jobId: running.jobId,
        cancel: true,
      });
      assert.equal(JSON.parse(rCancel.content[0].text).status, "cancelled");
    });

    await test("Session compact, fork, and close", async () => {
      const rCompact = await client.callTool("subagent_delegate", {
        action: "compact",
        cwd: tmpImgDir,
        sessionKey: "work-1",
      });
      assert.equal(rCompact.isError, false);
      const compactJson = JSON.parse(rCompact.content[0].text);
      assert.equal(compactJson.compacted, true);

      const rFork = await client.callTool("subagent_delegate", {
        action: "fork",
        cwd: tmpImgDir,
        sessionKey: "work-1",
        targetSessionKey: "work-1-branch",
        sandbox: "read-only",
      });
      assert.equal(rFork.isError ?? false, false);
      const forkJson = JSON.parse(rFork.content[0].text);
      assert.equal(forkJson.targetSessionKey, "work-1-branch");
      assert.ok(forkJson.threadId);

      const rClose1 = await client.callTool("subagent_delegate", {
        action: "close",
        cwd: tmpImgDir,
        sessionKey: "work-1",
      });
      assert.equal(JSON.parse(rClose1.content[0].text).archived, true);

      const rClose2 = await client.callTool("subagent_delegate", {
        action: "close",
        cwd: tmpImgDir,
        sessionKey: "work-1-branch",
      });
      assert.equal(JSON.parse(rClose2.content[0].text).archived, true);
    });

    await test("Event-driven wait-job.mjs: waitMs=0 parallel dispatch + --jobs --mode all + timeout exit 2", async () => {
      const j1Res = await client.callTool("subagent_delegate", {
        prompt: "Fast parallel job 1",
        cwd: tmpImgDir,
        model: "luna",
        reasoningEffort: "low",
        waitMs: 0,
      });
      const j2Res = await client.callTool("subagent_delegate", {
        prompt: "Fast parallel job 2",
        cwd: tmpImgDir,
        model: "luna",
        reasoningEffort: "low",
        waitMs: 0,
      });
      const j1 = JSON.parse(j1Res.content[0].text);
      const j2 = JSON.parse(j2Res.content[0].text);
      assert.equal(j1.status, "running");
      assert.equal(j2.status, "running");
      assert.match(j1.waitCommand, /wait-job\.mjs.*--slice/);

      const waitedAll = await runWaitScript([
        "--data-dir",
        tmpDataDir,
        "--jobs",
        `${j1.jobId},${j2.jobId}`,
        "--mode",
        "all",
        "--timeout",
        "10",
      ]);
      assert.equal(waitedAll.code, 0, waitedAll.stderr);
      const parsedAll = JSON.parse(waitedAll.stdout);
      assert.equal(parsedAll.mode, "all");
      assert.equal(parsedAll.completed.length, 2);
      assert.equal(parsedAll.pending.length, 0);
      fs.rmSync(path.join(tmpDataDir, "signals", `${j1.jobId}.json`), { force: true });
      const recovered = await runWaitScript(["--data-dir", tmpDataDir, "--job", j1.jobId, "--timeout", "1"]);
      assert.equal(recovered.code, 0, recovered.stderr);
      assert.equal(JSON.parse(recovered.stdout).source, "sqlite");

      // Claim finished outputs immediately with waitMs: 0
      const c1 = await client.callTool("subagent_wait", { jobId: j1.jobId, waitMs: 0 });
      const c2 = await client.callTool("subagent_wait", { jobId: j2.jobId, waitMs: 0 });
      assert.equal(c1.isError, false);
      assert.equal(c2.isError, false);
      assert.match(c1.content[0].text, /Fast parallel job 1/);
      assert.match(c2.content[0].text, /Fast parallel job 2/);

      // Timeout returns exit code 2 for non-existent signal
      const timed = await runWaitScript([
        "--data-dir",
        tmpDataDir,
        "--job",
        "nonexistent-job-timeout",
        "--timeout",
        "0.2",
      ]);
      assert.equal(timed.code, 2);
    });

    await test("Detached Git worktree isolation, frozen git diff --stat, subagent_trace pagination, and safe cleanup", async () => {
      // 1. Read-only skips worktree creation cleanly
      const roRes = await client.callTool("subagent_delegate", {
        prompt: "Read only audit",
        cwd: tmpGitDir,
        sandbox: "read-only",
        worktree: true,
        model: "luna",
        reasoningEffort: "low",
      });
      assert.equal(roRes.isError, false);
      assert.match(roRes.content[0].text, /\[Worktree\] Skipped detached worktree \(read-only sandbox\)/);

      // 2. workspace-write + worktree=true edits inside detached worktree without touching main repo!
      const wtRes = await client.callTool("subagent_delegate", {
        prompt: "[EDIT_FILE] Update app.txt in isolated worktree",
        cwd: tmpGitDir,
        sandbox: "workspace-write",
        worktree: true,
        model: "luna",
        reasoningEffort: "low",
      });
      assert.equal(wtRes.isError, false, wtRes.content[0].text);
      const wtText = wtRes.content[0].text;
      assert.match(wtText, /\[GitDiffStat\]/);
      assert.match(wtText, /app\.txt/);
      const jobMatch = /Job: ([0-9a-f-]+)/.exec(wtText);
      const wtMatch = /Worktree: ([^|\]]+)/.exec(wtText);
      assert.ok(jobMatch, `Expected Job header in:\n${wtText}`);
      assert.ok(wtMatch, `Expected Worktree header in:\n${wtText}`);
      const wtJobId = jobMatch[1];
      const wtPath = wtMatch[1].trim();

      // Main repo MUST remain untouched!
      assert.equal(fs.readFileSync(path.join(tmpGitDir, "app.txt"), "utf8"), "initial-content\n");
      // Detached worktree MUST contain the edit & writableRoots must include worktree path!
      assert.equal(fs.readFileSync(path.join(wtPath, "app.txt"), "utf8"), "edited-by-mock-codex\n");
      const payload = JSON.parse(wtText.split("\n").at(-1));
      assert.ok(payload.writableRoots.length === 1);

      // 3. subagent_trace works AFTER job completion/claim with type filter & pagination!
      const tracePage1 = await client.callTool("subagent_trace", {
        jobId: wtJobId,
        types: ["cmd", "patch", "worktree"],
        offset: 0,
        limit: 2,
      });
      assert.equal(tracePage1.isError ?? false, false);
      assert.match(tracePage1.content[0].text, /nextOffset: 2/);
      const traceAll = await client.callTool("subagent_trace", {
        jobId: wtJobId,
        types: ["cmd", "patch", "worktree"],
        offset: 0,
        limit: 20,
      });
      assert.match(traceAll.content[0].text, /\[worktree\] created detached worktree/);
      assert.match(traceAll.content[0].text, /\[patch\] completed: completed: update app\.txt/);
      assert.match(traceAll.content[0].text, /\[cmd\] completed: \[exit=0\] \$ rg foo/);

      // 4. subagent_worktree_cleanup refuses dirty worktree without force=true
      const dirtyCleanup = await client.callTool("subagent_worktree_cleanup", { jobId: wtJobId });
      assert.equal(dirtyCleanup.isError, true);
      assert.equal(fs.existsSync(wtPath), true);

      // 5. Force alone cannot discard an unaccepted snapshot.
      const rejected = await client.callTool("subagent_worktree_cleanup", {jobId:wtJobId,force:true});
      assert.match(rejected.content[0].text,/Discard approval required/);
      assert.ok(fs.existsSync(wtPath));
      const forcedCleanup = await discardFixture(wtJobId);
      assert.equal(forcedCleanup.isError ?? false, false, forcedCleanup.content[0].text);
      assert.equal(JSON.parse(forcedCleanup.content[0].text).removed, true);
      assert.equal(fs.existsSync(wtPath), false);

      // 6. Persistent sessionKey + worktree=true: Turn 2 resumes in same worktree when caller passes original repo cwd,
      //    and subagent_worktree_cleanup(sessionKey) evicts warm worker before removing worktree!
      const sWt1 = await client.callTool("subagent_delegate", {
        prompt: "Turn 1 in session worktree",
        cwd: tmpGitDir,
        sessionKey: "wt-sess-1",
        sandbox: "workspace-write",
        worktree: true,
        model: "luna",
        reasoningEffort: "low",
      });
      assert.equal(sWt1.isError, false, sWt1.content[0].text);
      const sWt1Match = /Worktree: ([^|\]]+)/.exec(sWt1.content[0].text);
      assert.ok(sWt1Match);
      const sWtPath = sWt1Match[1].trim();

      const sWt2 = await client.callTool("subagent_delegate", {
        prompt: "Turn 2 warm resume in same worktree",
        cwd: tmpGitDir,
        sessionKey: "wt-sess-1",
        sandbox: "workspace-write",
        model: "luna",
        reasoningEffort: "low",
      });
      assert.equal(sWt2.isError, false, sWt2.content[0].text);
      assert.match(sWt2.content[0].text, /\| Warm\]/);
      const sWt2Payload = JSON.parse(sWt2.content[0].text.split("\n").at(-1));
      assert.equal(sWt2Payload.cwd.toLowerCase(), sWtPath.toLowerCase());

      // Cleanup by sessionKey (clean worktree -> no force needed, must evict warm worker first!)
      const sWtCleanup = await client.callTool("subagent_worktree_cleanup", { sessionKey: "wt-sess-1" });
      assert.equal(sWtCleanup.isError ?? false, false, sWtCleanup.content[0].text);
      assert.equal(JSON.parse(sWtCleanup.content[0].text).removed, true);
      assert.equal(fs.existsSync(sWtPath), false);

      // Close session cleanly
      const sWtClose = await client.callTool("subagent_delegate", {
        action: "close",
        cwd: tmpGitDir,
        sessionKey: "wt-sess-1",
      });
      assert.equal(JSON.parse(sWtClose.content[0].text).archived, true);

      // 7. Subdirectory cwd mapping, disabled post-checkout hook, cleaned-session write guard, & mismatched cleanup check
      const subDir = path.join(tmpGitDir, "sub");
      const hooksDir = path.join(tmpGitDir, ".test-hooks");
      const hookMarker = path.join(tmpGitDir, "hook-ran.marker");
      fs.mkdirSync(subDir, { recursive: true });
      fs.mkdirSync(hooksDir, { recursive: true });
      fs.writeFileSync(path.join(subDir, "keep.txt"), "sub\n", "utf8");
      fs.writeFileSync(
        path.join(hooksDir, "post-checkout"),
        `#!/bin/sh\necho ran > "${hookMarker.replace(/\\/g, "/")}"\n`,
        { encoding: "utf8", mode: 0o755 }
      );
      git(["add", "sub/keep.txt"], { cwd: tmpGitDir, windowsHide: true, stdio: "ignore" });
      git(["commit", "-m", "add sub"], { cwd: tmpGitDir, windowsHide: true, stdio: "ignore" });
      git(["config", "core.hooksPath", hooksDir], { cwd: tmpGitDir, windowsHide: true, stdio: "ignore" });

      const subWt1 = await client.callTool("subagent_delegate", {
        prompt: "Turn 1 in repo subdir",
        cwd: subDir,
        sessionKey: "wt-sub-1",
        sandbox: "workspace-write",
        worktree: true,
        model: "luna",
        reasoningEffort: "low",
      });
      assert.equal(subWt1.isError, false, subWt1.content[0].text);
      // post-checkout hook MUST NOT have executed!
      assert.equal(fs.existsSync(hookMarker), false, "post-checkout hook must be disabled during worktree creation");
      const subPayload1 = JSON.parse(subWt1.content[0].text.split("\n").at(-1));
      assert.equal(path.basename(subPayload1.cwd), "sub");

      // Resume passing original <repo>/sub must succeed and stay in <worktree>/sub
      const subWt2 = await client.callTool("subagent_delegate", {
        prompt: "Turn 2 in repo subdir",
        cwd: subDir,
        sessionKey: "wt-sub-1",
        sandbox: "workspace-write",
        model: "luna",
        reasoningEffort: "low",
      });
      assert.equal(subWt2.isError, false, subWt2.content[0].text);
      assert.match(subWt2.content[0].text, /\| Warm\]/);

      // Cleanup wt-sub-1, then verify writing again without worktree: true is rejected (no silent fallback to main repo!)
      const subClean = await client.callTool("subagent_worktree_cleanup", { sessionKey: "wt-sub-1" });
      assert.equal(JSON.parse(subClean.content[0].text).removed, true);
      const blockedFallback = await client.callTool("subagent_delegate", {
        prompt: "Should not silently write to main repo",
        cwd: subDir,
        sessionKey: "wt-sub-1",
        sandbox: "workspace-write",
        model: "luna",
        reasoningEffort: "low",
      });
      assert.equal(blockedFallback.isError, true);
      assert.match(blockedFallback.content[0].text, /already cleaned up/);
      await client.callTool("subagent_delegate", { action: "close", cwd: subDir, sessionKey: "wt-sub-1" });
    });

    await test("Security & race hardening: cross-server isolation, atomic sessions, cancel already-settled, signal validation", async () => {
      // Create persistent session in conv-A on server 1
      const rA = await client.callTool(
        "subagent_delegate",
        {
          prompt: "Persist me in conv-A",
          cwd: tmpImgDir,
          sessionKey: "persisted-conv-a",
          sandbox: "read-only",
          model: "luna",
          reasoningEffort: "low",
        },
        { "com.google.antigravity/conversationId": "conv-A" }
      );
      assert.equal(rA.isError, false);
      const jobMatch = /Job: ([0-9a-f-]+)/.exec(rA.content[0].text);
      const threadMatch = /Thread: ([0-9a-f-]+)/.exec(rA.content[0].text);
      assert.ok(jobMatch && threadMatch);
      const convAJobId = jobMatch[1];
      const convAThreadId = threadMatch[1];

      // Start concurrent server 2 against same dataDir BEFORE server 1 creates another session
      const client2 = createMcpClient(mockEnv, ["--data-dir", tmpDataDir]);
      try {
        await client2.call("initialize", { protocolVersion: "2024-11-05" });

        // Server 2 scoped as conv-B MUST NOT resume conv-A's threadId OR an unknown threadId!
        const hijackRes = await client2.callTool(
          "subagent_delegate",
          {
            prompt: "Hijack attempt",
            cwd: tmpImgDir,
            resumeThreadId: convAThreadId,
            sandbox: "read-only",
            model: "luna",
            reasoningEffort: "low",
          },
          { "com.google.antigravity/conversationId": "conv-B" }
        );
        assert.equal(hijackRes.isError, true);
        assert.match(hijackRes.content[0].text, /different conversation/);

        const unknownRes = await client2.callTool(
          "subagent_delegate",
          {
            prompt: "Unknown thread resume attempt",
            cwd: tmpImgDir,
            resumeThreadId: "99999999-9999-4999-8999-999999999999",
            sandbox: "read-only",
            model: "luna",
            reasoningEffort: "low",
          },
          { "com.google.antigravity/conversationId": "conv-B" }
        );
        assert.equal(unknownRes.isError, true);
        assert.match(unknownRes.content[0].text, /no ownership record/);

        // Concurrent servers creating distinct sessions must preserve BOTH on disk!
        const rS1 = await client.callTool("subagent_delegate", {
          prompt: "From server 1",
          cwd: tmpImgDir,
          sessionKey: "concurrent-s1",
          sandbox: "read-only",
          model: "luna",
          reasoningEffort: "low",
        });
        assert.equal(rS1.isError, false);
        const rS2 = await client2.callTool("subagent_delegate", {
          prompt: "From server 2",
          cwd: tmpImgDir,
          sessionKey: "concurrent-s2",
          sandbox: "read-only",
          model: "luna",
          reasoningEffort: "low",
        });
        assert.equal(rS2.isError, false);

        const sessBoth = JSON.parse((await client2.callTool("subagent_sessions", { allConversations: true })).content[0].text);
        const keys = new Set(sessBoth.sessions.map((s) => s.sessionKey));
        assert.equal(keys.has("concurrent-s1"), true, "server 1 session must not be clobbered by server 2");
        assert.equal(keys.has("concurrent-s2"), true, "server 2 session must be saved");

        // Cancel on already-settled job must NOT misreport as cancelled or drop its output
        const quickAsync = await client2.callTool("subagent_delegate", {
          prompt: "Quick job to finish before cancel",
          cwd: tmpImgDir,
          model: "luna",
          reasoningEffort: "low",
          waitMs: 0,
        });
        const quickJobId = JSON.parse(quickAsync.content[0].text).jobId;
        const waitedQuick = await runWaitScript(["--data-dir", tmpDataDir, "--job", quickJobId, "--timeout", "10"]);
        assert.equal(waitedQuick.code, 0);
        const cancelLate = await client2.callTool("subagent_wait", { jobId: quickJobId, cancel: true });
        assert.equal(JSON.parse(cancelLate.content[0].text).status, "already_settled");
        const claimAfterLateCancel = await client2.callTool("subagent_wait", { jobId: quickJobId, waitMs: 0 });
        assert.equal(claimAfterLateCancel.isError, false);
        assert.match(claimAfterLateCancel.content[0].text, /Quick job to finish before cancel/);

        // wait-job.mjs rejects inconsistent signal payload (status=completed with ok=false)
        fs.writeFileSync(
          path.join(tmpDataDir, "signals", "bad-sig-1.json"),
          JSON.stringify({ jobId: "bad-sig-1", status: "completed", ok: false, finishedAt: new Date().toISOString() }),
          "utf8"
        );
        const badSigWait = await runWaitScript(["--data-dir", tmpDataDir, "--job", "bad-sig-1", "--timeout", "0.2"]);
        assert.equal(badSigWait.code, 2);

        // Persisted trace survived & conv-B still blocked
        const traceBlocked = await client2.callTool(
          "subagent_trace",
          { jobId: convAJobId },
          { "com.google.antigravity/conversationId": "conv-B" }
        );
        assert.equal(traceBlocked.isError, true);
        assert.match(traceBlocked.content[0].text, /different conversation/);
      } finally {
        await client2.close();
      }

      // Orphan recovery + missing terminal signal reconciliation on startup
      const store = createStateStore({ dataDir: tmpDataDir });
      store.upsertJob({
        jobId: "orphan-dead-pid-job",
        kind: "delegate",
        status: "running",
        ok: false,
        ownerPid: 99999999,
        cwd: tmpImgDir,
        model: "my-codex/gpt-6-luna",
        sandbox: "read-only",
        trace: [],
      });
      store.upsertJob({
        jobId: "missing-signal-terminal-job",
        kind: "delegate",
        status: "completed",
        ok: true,
        finishedAt: new Date().toISOString(),
        cwd: tmpImgDir,
        model: "my-codex/gpt-6-luna",
        sandbox: "read-only",
        trace: [],
      });
      // Ensure signal file is missing before server 3 boots
      fs.rmSync(path.join(tmpDataDir, "signals", "missing-signal-terminal-job.json"), { force: true });

      const client3 = createMcpClient(mockEnv, ["--data-dir", tmpDataDir]);
      try {
        await client3.call("initialize", { protocolVersion: "2024-11-05" });
        const orphanWait = await runWaitScript(["--data-dir", tmpDataDir, "--job", "orphan-dead-pid-job", "--timeout", "2"]);
        assert.equal(orphanWait.code, 0);
        assert.equal(JSON.parse(orphanWait.stdout).status, "interrupted");

        const reconciledWait = await runWaitScript([
          "--data-dir",
          tmpDataDir,
          "--job",
          "missing-signal-terminal-job",
          "--timeout",
          "2",
        ]);
        assert.equal(reconciledWait.code, 0);
        assert.equal(JSON.parse(reconciledWait.stdout).status, "completed");
      } finally {
        await client3.close();
      }
    });

    await test("v2.2 Upgrades: idle timeout auto-extension vs silence timeout, dirty-workspace fingerprint Git delta, repo write mutex, --doctor, model/list, quota & control channel", async () => {
      // 1. Idle silence timeout kills stuck turn quickly even with large hard cap
      const silentRes = await client.callTool("subagent_delegate", {
        prompt: "[SILENT_HANG] Simulate wedged backend",
        cwd: tmpImgDir,
        model: "luna",
        reasoningEffort: "low",
        idleTimeoutSec: 0.25,
        timeoutSec: 8,
        waitMs: 5000,
      });
      assert.equal(silentRes.isError, true);
      assert.match(silentRes.content[0].text, /TIMED OUT/);
      assert.match(silentRes.content[0].text, /without progress/);

      // 2. Heartbeat streaming auto-extends idle timeout past 0.3s and completes cleanly!
      const streamRes = await client.callTool("subagent_delegate", {
        prompt: "[HEARTBEAT_STREAM] Active streaming past idle window",
        cwd: tmpImgDir,
        model: "luna",
        reasoningEffort: "low",
        idleTimeoutSec: 0.3,
        timeoutSec: 5,
        waitMs: 5000,
      });
      assert.equal(streamRes.isError, false, streamRes.content[0].text);

      // 3. Pre/post Git fingerprint snapshot excludes pre-existing dirty tracked & untracked files
      const preTracked = path.join(tmpGitDir, "preexisting.txt");
      const preUntracked = path.join(tmpGitDir, "dirty-old.tmp");
      fs.writeFileSync(preTracked, "v1\n", "utf8");
      git(["add", "preexisting.txt"], { cwd: tmpGitDir, windowsHide: true, stdio: "ignore" });
      git(["commit", "-m", "add preexisting"], { cwd: tmpGitDir, windowsHide: true, stdio: "ignore" });
      fs.writeFileSync(preTracked, "user-local-uncommitted-edit\n", "utf8");
      fs.writeFileSync(preUntracked, "old-untracked\n", "utf8");

      const deltaRes = await client.callTool("subagent_delegate", {
        prompt: "[EDIT_FILE] Modify only app.txt on dirty workspace",
        cwd: tmpGitDir,
        sandbox: "workspace-write",
        model: "luna",
        reasoningEffort: "low",
      });
      assert.equal(deltaRes.isError, false, deltaRes.content[0].text);
      const deltaText = deltaRes.content[0].text;
      assert.match(deltaText, /\[GitDiffStat\]/);
      assert.match(deltaText, /app\.txt/);
      assert.doesNotMatch(deltaText, /preexisting\.txt/, "Pre-existing dirty tracked file must be excluded from turn delta");
      assert.doesNotMatch(deltaText, /dirty-old\.tmp/, "Pre-existing untracked file must be excluded from turn delta");
      // Reset app.txt cleanly
      git(["checkout", "--", "app.txt"], { cwd: tmpGitDir, windowsHide: true, stdio: "ignore" });

      // 4. Non-worktree repo write mutex blocks concurrent direct writer on same repo (including subdir), while worktree=true succeeds!
      const slowWrite = await client.callTool("subagent_delegate", {
        prompt: "[SLOW] Hold direct repo write lock",
        cwd: tmpGitDir,
        sandbox: "workspace-write",
        model: "luna",
        reasoningEffort: "low",
        waitMs: 0,
      });
      const slowWriteJson = JSON.parse(slowWrite.content[0].text);
      assert.equal(slowWriteJson.status, "running");

      fs.mkdirSync(path.join(tmpGitDir, "sub"), { recursive: true });
      const collidingWrite = await client.callTool("subagent_delegate", {
        prompt: "Should be rejected by repo write mutex",
        cwd: path.join(tmpGitDir, "sub"),
        sandbox: "workspace-write",
        model: "luna",
        reasoningEffort: "low",
      });
      assert.equal(collidingWrite.isError, true);
      assert.match(collidingWrite.content[0].text, /already has an active non-worktree workspace-write job/);
      assert.match(collidingWrite.content[0].text, /worktree: true/);

      // Cross-process repo write mutex: a second MCP server instance against same dataDir must ALSO be blocked!
      const peerClient = createMcpClient(mockEnv, ["--data-dir", tmpDataDir]);
      try {
        await peerClient.call("initialize", { protocolVersion: "2024-11-05" });
        const crossColliding = await peerClient.callTool("subagent_delegate", {
          prompt: "Cross-process direct write should be rejected",
          cwd: tmpGitDir,
          sandbox: "workspace-write",
          model: "luna",
          reasoningEffort: "low",
        });
        assert.equal(crossColliding.isError, true);
        assert.match(crossColliding.content[0].text, /already has an active non-worktree workspace-write job/);
      } finally {
        await peerClient.close();
      }

      // Cancel the slow writer via the Sidecar file-based control channel!
      const ctlStore = createStateStore({ dataDir: tmpDataDir });
      const { reqId } = ctlStore.enqueueControlRequest({
        action: "cancel_job",
        payload: { jobId: slowWriteJson.jobId },
      });
      let ack = null;
      const ackDeadline = Date.now() + 4000;
      while (Date.now() < ackDeadline) {
        ack = ctlStore.readControlAck(reqId);
        if (ack) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(ack && ack.ok, `Expected cancel_job control ack, got ${JSON.stringify(ack)}`);

      // 5. subagent_list_models, subagent_app_health, subagent_app_quota, and CLI --doctor
      const modelsRes = await client.callTool("subagent_list_models", {});
      assert.equal(modelsRes.isError ?? false, false);
      assert.equal(modelsRes.structuredContent.models.length, 2);
      assert.equal(modelsRes.structuredContent.shorthands.length, 4);

      const quotaRes = await client.callTool("subagent_app_quota", { force: true });
      assert.equal(quotaRes.isError ?? false, false);
      assert.equal(quotaRes.structuredContent.primary.remainingPercent, 75);
      assert.equal(quotaRes.structuredContent.secondary.remainingPercent, 60);

      const healthRes = await client.callTool("subagent_app_health", {});
      assert.equal(healthRes.isError ?? false, false);
      assert.equal(healthRes.structuredContent.ok, true);
      assert.equal(healthRes.structuredContent.modelCount, 2);

      const doctorOut = execFileSync(process.execPath, [SERVER_PATH, "--doctor", "--data-dir", tmpDataDir], {
        env: sanitizedGitEnv(mockEnv),
        cwd: integrationRoot,
        encoding: "utf8",
        windowsHide: true,
      });
      const doctorJson = JSON.parse(doctorOut);
      assert.equal(doctorJson.ok, true);
      assert.equal(doctorJson.modelCount, 2);
    });

    await test("Workflow guards: shared-workspace reporting, detached rollback, contract files, and TDD evidence", async () => {
      // Seed tracked UI & dirty UI files in tmpGitDir
      fs.mkdirSync(path.join(tmpGitDir, "src", "components"), { recursive: true });
      const cardPath = path.join(tmpGitDir, "src", "components", "Card.tsx");
      const dirtyUiPath = path.join(tmpGitDir, "src", "components", "DirtyUser.tsx");
      fs.writeFileSync(cardPath, "export const Card = () => 'clean-gemini-ui';\n", "utf8");
      fs.writeFileSync(dirtyUiPath, "export const DirtyUser = () => 'v1';\n", "utf8");
      git(["add", "src/components/Card.tsx", "src/components/DirtyUser.tsx"], {
        cwd: tmpGitDir,
        windowsHide: true,
        stdio: "ignore",
      });
      git(["commit", "-m", "add ui components"], { cwd: tmpGitDir, windowsHide: true, stdio: "ignore" });
      // User has uncommitted local edits on DirtyUser.tsx before Codex runs
      fs.writeFileSync(dirtyUiPath, "export const DirtyUser = () => 'user-wip-edit';\n", "utf8");

      // Uncommitted SPEC.md in main workspace (must still be injected even with worktree: true!)
      fs.writeFileSync(path.join(tmpGitDir, "SPEC.md"), "# SPEC\nremainingCredits: number\n", "utf8");

      // 1. tdd-hardening rejects read-only sandbox fail-closed; scout rejects workspace-write fail-closed
      const badPreset = await client.callTool("subagent_delegate", {
        prompt: "Audit only",
        cwd: tmpGitDir,
        sandbox: "read-only",
        preset: "tdd-hardening",
        model: "sol",
        reasoningEffort: "low",
      });
      assert.equal(badPreset.isError, true);
      assert.match(badPreset.content[0].text, /requires sandbox: 'workspace-write'/);

      const badScoutPreset = await client.callTool("subagent_delegate", {
        prompt: "Try writing as scout",
        cwd: tmpGitDir,
        sandbox: "workspace-write",
        preset: "scout",
        model: "terra",
        reasoningEffort: "low",
      });
      assert.equal(badScoutPreset.isError, true);
      assert.match(badScoutPreset.content[0].text, /requires sandbox: 'read-only'/);

      const terraScoutRes = await client.callTool("subagent_delegate", {
        prompt: "Map auth module entry points",
        cwd: tmpGitDir,
        sandbox: "read-only",
        preset: "scout",
        model: "terra",
        route: "relay",
        reasoningEffort: "low",
      });
      assert.equal(terraScoutRes.isError ?? false, false, terraScoutRes.content[0].text);
      const terraScoutText = terraScoutRes.content[0].text;
      assert.match(terraScoutText, /Model: my-codex\/gpt-6\.1-terra/);
      assert.match(terraScoutText, /Preset: scout/);
      const terraScoutPayload = JSON.parse(terraScoutText.split("\n").at(-1));
      assert.match(terraScoutPayload.echo, /\[WORKFLOW PRESET: SCOUT — READ-ONLY FACT-GATHERING RECON\]/);

      // 2. contractFiles + worktree: true + tdd-hardening Red->Green + Magpie cost estimate (explicit relay route)
      const wtSpecRes = await client.callTool("subagent_delegate", {
        prompt: "[RUN_RED_GREEN_TESTS] Implement backend per SPEC",
        cwd: tmpGitDir,
        sandbox: "workspace-write",
        worktree: true,
        contractFiles: ["SPEC.md"],
        preset: "tdd-hardening",
        protectUi: true,
        model: "sol",
        route: "relay",
        reasoningEffort: "low",
      });
      assert.equal(wtSpecRes.isError, false, wtSpecRes.content[0].text);
      const wtText = wtSpecRes.content[0].text;
      assert.match(wtText, /Model: my-codex\/gpt-6\.2-sol/);
      assert.match(wtText, /\[Route: relay \(my-codex\)/);
      assert.match(wtText, /Preset: tdd-hardening/);
      assert.match(wtText, /\[ContractLock\] SPEC\.md@[0-9a-f]{12}/);
      assert.match(wtText, /Est: ~\$0\.0002/);
      assert.match(wtText, /\[VerificationSignal: commands=3, testCmds=2, passed=1, failed=1, redToGreen=yes\]/);
      assert.doesNotMatch(wtText, /\[VerificationWarning\]/);
      const wtPayload = JSON.parse(wtText.split("\n").at(-1));
      assert.match(wtPayload.echo, /remainingCredits: number/);
      assert.match(wtPayload.echo, /UI PROTECTION ACTIVE/);
      assert.match(wtPayload.echo, /TDD-HARDENING/);
      const wtJobId = /Job: ([0-9a-f-]+)/.exec(wtText)?.[1];
      assert.ok(wtJobId);
      const diagnosticTrace = await client.callTool("subagent_trace", { jobId: wtJobId, types: ["cmd"] });
      assert.match(diagnosticTrace.content[0].text, /\[recovered\] error: render assertion failed/);
      assert.doesNotMatch(diagnosticTrace.content[0].text, /should-never-persist/);
      if (process.platform === "win32") assert.match(wtPayload.echo, /optional rg lookups/);
      const wtClean = await discardFixture(wtJobId);
      assert.equal(wtClean.isError ?? false, false);

      // 3. tdd-hardening without test commands emits VerificationWarning
      const noTestRes = await client.callTool("subagent_delegate", {
        prompt: "Skip running tests",
        cwd: tmpGitDir,
        sandbox: "workspace-write",
        preset: "tdd-hardening",
        model: "sol",
        reasoningEffort: "low",
      });
      assert.equal(noTestRes.isError, false);
      assert.match(noTestRes.content[0].text, /\[VerificationWarning\] tdd-hardening completed with 0 test commands/);

      // 4. Omitted protectUi still flags mid-turn & post-turn violations.
      const warnRes = await client.callTool("subagent_delegate", {
        prompt: "[EDIT_UI_AND_LOGIC] Touch UI and backend",
        cwd: tmpGitDir,
        sandbox: "workspace-write",
        onViolation: "warn",
        model: "sol",
        reasoningEffort: "low",
      });
      assert.equal(warnRes.isError, false, warnRes.content[0].text);
      const warnText = warnRes.content[0].text;
      assert.match(warnText, /\[ScopeViolation\]/);
      assert.match(warnText, /src\/components\/Card\.tsx/);
      assert.match(warnText, /src\/styles\/injected\.css/);
      const warnJobId = /Job: ([0-9a-f-]+)/.exec(warnText)?.[1];
      const warnTrace = await client.callTool("subagent_trace", { jobId: warnJobId, types: ["scope_violation"] });
      assert.match(warnTrace.content[0].text, /mid-turn out-of-scope edit detected/);
      assert.match(warnTrace.content[0].text, /post-turn scope violation/);

      // Reset files before testing onViolation: "revert"
      git(["checkout", "--", "src/components/Card.tsx"], { cwd: tmpGitDir, windowsHide: true, stdio: "ignore" });
      fs.writeFileSync(dirtyUiPath, "export const DirtyUser = () => 'user-wip-edit';\n", "utf8");
      fs.rmSync(path.join(tmpGitDir, "src", "styles", "injected.css"), { force: true });
      fs.rmSync(path.join(tmpGitDir, "src", "server", "api.js"), { force: true });

      // Shared workspaces report every violation without rolling back any file.
      const revertRes = await client.callTool("subagent_delegate", {
        prompt: "[EDIT_UI_AND_LOGIC] Touch UI and backend with auto-revert",
        cwd: tmpGitDir,
        sandbox: "workspace-write",
        protectUi: true,
        onViolation: "revert",
        model: "sol",
        reasoningEffort: "low",
      });
      assert.equal(revertRes.isError, false, revertRes.content[0].text);
      const revertText = revertRes.content[0].text;
      assert.match(revertText, /\[ScopeViolation\]/);
      assert.doesNotMatch(revertText, /^Reverted /m);
      assert.match(revertText, /^Unreverted \(3\):/m);
      for (const name of ["Card.tsx", "DirtyUser.tsx", "injected.css"]) {
        assert.ok(revertText.includes(`${name} (skippedSharedWorkspace)`));
      }
      assert.equal(
        fs.readFileSync(cardPath, "utf8").replace(/\r\n/g, "\n"),
        "export const Card = () => 'ugly-table';\n"
      );
      assert.equal(fs.readFileSync(dirtyUiPath, "utf8"), "subagent-touched-dirty-user-ui\n");
      assert.equal(fs.readFileSync(path.join(tmpGitDir, "src", "styles", "injected.css"), "utf8"), "body { color: red; }\n");
      assert.equal(fs.existsSync(path.join(tmpGitDir, "src", "server", "api.js")), true);

      const detached = await client.callTool("subagent_delegate", {
        prompt: "[EDIT_UI_AND_LOGIC] Test scoped rollback in isolation",
        cwd: tmpGitDir,
        sandbox: "workspace-write",
        worktree: true,
        protectUi: true,
        onViolation: "revert",
        model: "sol",
        reasoningEffort: "low",
      });
      const detachedText = detached.content[0].text;
      assert.equal(detached.isError, false, detachedText);
      assert.match(detachedText, /^Reverted \(3\):/m);
      const detachedCwd = JSON.parse(detachedText.split("\n").at(-1)).cwd;
      assert.equal(
        fs.readFileSync(path.join(detachedCwd, "src", "components", "Card.tsx"), "utf8").replace(/\r\n/g, "\n"),
        "export const Card = () => 'clean-gemini-ui';\n"
      );
      assert.equal(fs.existsSync(path.join(detachedCwd, "src", "styles", "injected.css")), false);
      assert.equal(fs.existsSync(path.join(detachedCwd, "src", "server", "api.js")), true);
      const detachedJobId = /Job: ([0-9a-f-]+)/.exec(detachedText)?.[1];
      assert.ok(detachedJobId);
      const detachedCleanup = await discardFixture(detachedJobId);
      assert.equal(detachedCleanup.isError ?? false, false, detachedCleanup.content[0].text);

      // 6. subagent_sessions exposes preset, estimatedCostUsd, and scopeViolationsCount in recentJobs
      const sessPayload = JSON.parse((await client.callTool("subagent_sessions", { allConversations: true })).content[0].text);
      const revJobRec = sessPayload.recentJobs.find((j) => j.scopeViolationsCount >= 3);
      assert.ok(revJobRec, "Expected recent job record with scopeViolationsCount");
      assert.equal(typeof revJobRec.estimatedCostUsd, "number");

      // 7. P0-1 regression: Turn 2 in reused detached worktree with protectUi+revert must NOT erase Turn 1 edits
      const wtT1 = await client.callTool("subagent_delegate", {
        prompt: "[EDIT_CARD_ONLY] Turn 1 edits Card.tsx intentionally",
        cwd: tmpGitDir,
        sessionKey: "wt-reuse-guard",
        sandbox: "workspace-write",
        worktree: true,
        model: "sol",
        reasoningEffort: "low",
      });
      assert.equal(wtT1.isError, false, wtT1.content[0].text);
      const wtDirMatch = /Worktree: ([^|\]]+)/.exec(wtT1.content[0].text);
      assert.ok(wtDirMatch);
      const reusedWtDir = wtDirMatch[1].trim();
      const wtCardPath = path.join(reusedWtDir, "src", "components", "Card.tsx");
      assert.equal(fs.readFileSync(wtCardPath, "utf8").replace(/\r\n/g, "\n"), "export const Card = () => 'turn1-work';\n");

      const wtT2 = await client.callTool("subagent_delegate", {
        prompt: "Turn 2 read-and-no-ui-edit with protectUi+revert enabled",
        cwd: tmpGitDir,
        sessionKey: "wt-reuse-guard",
        sandbox: "workspace-write",
        protectUi: true,
        onViolation: "revert",
        model: "sol",
        reasoningEffort: "low",
      });
      assert.equal(wtT2.isError, false, wtT2.content[0].text);
      assert.doesNotMatch(wtT2.content[0].text, /\[ScopeViolation\]/);
      assert.equal(
        fs.readFileSync(wtCardPath, "utf8").replace(/\r\n/g, "\n"),
        "export const Card = () => 'turn1-work';\n",
        "Turn 2 must preserve Turn 1 work in reused detached worktree"
      );
      await client.callTool("subagent_delegate", { action: "close", cwd: tmpGitDir, sessionKey: "wt-reuse-guard" });
      await client.callTool("subagent_worktree_cleanup", { sessionKey: "wt-reuse-guard", force: true });

      // 8. P0-2 regression: force-staging a pre-existing ignored file must NOT delete user file on revert
      fs.writeFileSync(path.join(tmpGitDir, ".gitignore"), "ignored.css\n", "utf8");
      git(["add", ".gitignore"], { cwd: tmpGitDir, windowsHide: true, stdio: "ignore" });
      git(["commit", "-m", "add gitignore"], { cwd: tmpGitDir, windowsHide: true, stdio: "ignore" });
      const ignoredCssPath = path.join(tmpGitDir, "ignored.css");
      fs.writeFileSync(ignoredCssPath, "/* user secret local css */\n", "utf8");

      const ignoredRes = await client.callTool("subagent_delegate", {
        prompt: "[FORCE_STAGE_IGNORED] Force stage ignored.css",
        cwd: tmpGitDir,
        sandbox: "workspace-write",
        protectUi: true,
        onViolation: "revert",
        model: "sol",
        reasoningEffort: "low",
      });
      assert.equal(ignoredRes.isError, false, ignoredRes.content[0].text);
      assert.match(ignoredRes.content[0].text, /ignored\.css \(skippedSharedWorkspace\)/);
      assert.equal(git(["diff", "--cached", "--name-only", "--", "ignored.css"], { encoding: "utf8", stdio: "pipe" }).trim(), "ignored.css");
      assert.equal(
        fs.readFileSync(ignoredCssPath, "utf8"),
        "/* user secret local css */\n",
        "Pre-existing ignored file must remain intact on disk"
      );
    });

    await test("v2.4 Upgrades: Plus-first routing, subagent_quota preflight & in-flight reservation, 5h/weekly fallback, non-Plus relay-only, 6.3-Astra dual-route, audit defaults & smart failover", async () => {
      // 1. Default sol uses Plus subscription (gpt-6.2-sol) when Plus has 75% 5h / 60% weekly
      const subRes = await client.callTool("subagent_delegate", {
        prompt: "Audit module on Plus subscription",
        cwd: tmpGitDir,
        sandbox: "read-only",
        model: "sol",
        reasoningEffort: "high",
      });
      assert.equal(subRes.isError, false, subRes.content[0].text);
      assert.match(subRes.content[0].text, /Model: gpt-6\.2-sol/);
      assert.match(subRes.content[0].text, /\[Route: subscription \(plus\)/);
      assert.match(subRes.content[0].text, /Billing: Plus \(\$0\)/);

      // 2. Astra 6.3 uses Plus subscription first (legacy 6.2-astra alias upgrades to 6.3-astra), supports explicit subscription & relay, and dedicated audits default to gpt-6.3-astra + medium
      const astraRes = await client.callTool("subagent_delegate", {
        prompt: "Deep escalation on Astra",
        cwd: tmpGitDir,
        sandbox: "read-only",
        model: "gpt-6.2-astra",
        reasoningEffort: "high",
      });
      assert.equal(astraRes.isError, false, astraRes.content[0].text);
      assert.match(astraRes.content[0].text, /Model: gpt-6\.3-astra/);
      assert.match(astraRes.content[0].text, /\[Route: subscription \(plus\)/);
      assert.match(astraRes.content[0].text, /Billing: Plus \(\$0\)/);

      const astraRelayRes = await client.callTool("subagent_delegate", {
        prompt: "Explicit relay Astra",
        cwd: tmpGitDir,
        sandbox: "read-only",
        model: "astra",
        route: "relay",
        reasoningEffort: "medium",
      });
      assert.equal(astraRelayRes.isError, false, astraRelayRes.content[0].text);
      assert.match(astraRelayRes.content[0].text, /Model: my-codex\/gpt-6\.3-astra/);
      assert.match(astraRelayRes.content[0].text, /\[Route: relay \(my-codex\) \| Reason: explicit_route_relay/);
      assert.match(astraRelayRes.content[0].text, /Est: ~\$/);

      const auditStrictRes = await client.callTool("subagent_delegate", {
        prompt: "Strict audit with default model and effort",
        cwd: tmpGitDir,
        sandbox: "read-only",
        preset: "audit-strict",
      });
      assert.equal(auditStrictRes.isError, false, auditStrictRes.content[0].text);
      assert.match(auditStrictRes.content[0].text, /Model: gpt-6\.3-astra \| Reasoning: medium/);
      assert.match(auditStrictRes.content[0].text, /\[Route: subscription \(plus\)/);

      const reviewDefaultRes = await client.callTool("subagent_review", {
        cwd: tmpGitDir,
        prompt: "Audit default model check",
      });
      assert.equal(reviewDefaultRes.isError, false, reviewDefaultRes.content[0].text);
      assert.match(reviewDefaultRes.content[0].text, /Model: gpt-6\.2-sol \| Reasoning: medium/);
      assert.match(reviewDefaultRes.content[0].text, /\[Route: subscription \(plus\)/);

      const qReview = await client.callTool("subagent_quota", {
        kind: "review",
      });
      assert.equal(qReview.isError ?? false, false);
      assert.equal(qReview.structuredContent.channel, "subscription");
      assert.equal(qReview.structuredContent.model, "gpt-6.2-sol");
      assert.equal(qReview.structuredContent.estimate.factors.reasoningEffort, "medium");

      const important = await client.callTool("subagent_review", { cwd: tmpGitDir, taskType: "critical-review" });
      assert.match(important.content[0].text, /Model: gpt-6\.3-astra \| Reasoning: medium/);
      for (const [fields, model, effort] of [
        [{}, "gpt-6.2-sol", "medium"],
        [{ preset: "scout" }, "gpt-6.1-terra", "medium"],
        [{ preset: "scout", taskType: "complex" }, "gpt-6.1-terra", "high"],
        [{ preset: "scout", reasoningEffort: "low" }, "gpt-6.1-terra", "low"],
        [{ preset: "scout", model: "sol" }, "gpt-6.2-sol", "medium"],
        [{ preset: "scout", model: "sol", taskType: "complex" }, "gpt-6.2-sol", "high"],
        [{ taskType: "routine" }, "gpt-6.2-sol", "low"],
        [{ taskType: "complex" }, "gpt-6.2-sol", "high"],
        [{ taskType: "batch-scan" }, "gpt-6.1-terra", "medium"],
        [{ taskType: "document" }, "gpt-6.1-terra", "medium"],
        [{ model: "astra", taskType: "complex" }, "gpt-6.3-astra", "medium"],
      ]) {
        const q = await client.callTool("subagent_quota", fields);
        assert.equal(q.structuredContent.model, model);
        assert.equal(q.structuredContent.estimate.factors.reasoningEffort, effort);
        const r = await client.callTool("subagent_delegate", { ...fields, cwd: tmpGitDir, prompt: "check" });
        assert.ok(r.content[0].text.includes(model + " | Reasoning: " + effort), r.content[0].text);
      }
      const relayed = await client.callTool("subagent_delegate", {
        cwd: tmpGitDir, taskType: "complex", route: "relay", autoEscalate: true, prompt: "[MOCK_BLOCK]",
      });
      assert.match(relayed.content[0].text, /my-codex\/gpt-6\.3-astra \| Reasoning: medium/);
      const qAuditStrict = await client.callTool("subagent_quota", {
        preset: "audit-strict",
        sandbox: "read-only",
      });
      assert.equal(qAuditStrict.isError ?? false, false);
      assert.equal(qAuditStrict.structuredContent.channel, "subscription");
      assert.equal(qAuditStrict.structuredContent.model, "gpt-6.3-astra");
      assert.equal(qAuditStrict.structuredContent.estimate.factors.reasoningEffort, "medium");

      // 3. subagent_quota preflight check (single task vs large batch + live in-flight reservation)
      const qSingle = await client.callTool("subagent_quota", {
        model: "sol",
        reasoningEffort: "high",
        sandbox: "read-only",
      });
      assert.equal(qSingle.isError ?? false, false);
      assert.equal(qSingle.structuredContent.channel, "subscription");
      assert.equal(qSingle.structuredContent.model, "gpt-6.2-sol");
      assert.equal(qSingle.structuredContent.sufficientForSubscription, true);

      const qBatch = await client.callTool("subagent_quota", {
        model: "sol",
        reasoningEffort: "xhigh",
        sandbox: "workspace-write",
        taskCount: 6,
      });
      assert.equal(qBatch.isError ?? false, false);
      assert.equal(qBatch.structuredContent.channel, "relay");
      assert.equal(qBatch.structuredContent.sufficientForSubscription, false);
      assert.match(qBatch.structuredContent.reason, /insufficient_/);

      // Start a slow Plus job in background and verify subagent_quota sees in-flight reservation
      const slowPlus = await client.callTool("subagent_delegate", {
        prompt: "[SLOW] Hold Plus reservation",
        cwd: tmpGitDir,
        sandbox: "read-only",
        model: "sol",
        reasoningEffort: "xhigh",
        waitMs: 100,
      });
      const slowPlusJson = JSON.parse(slowPlus.content[0].text);
      assert.equal(slowPlusJson.status, "running");
      assert.equal(slowPlusJson.route, "subscription");

      const qDuringSlow = await client.callTool("subagent_quota", {
        model: "sol",
        reasoningEffort: "high",
      });
      assert.ok(qDuringSlow.structuredContent.quota.inFlightJobs >= 1);
      assert.ok(qDuringSlow.structuredContent.quota.inFlight5hPct >= 10);
      assert.ok(
        qDuringSlow.structuredContent.quota.effectiveRemaining5hPct <
          qDuringSlow.structuredContent.quota.primaryRemainingPct
      );
      await client.callTool("subagent_wait", { jobId: slowPlusJson.jobId, cancel: true });

      // 4. Smart runtime failover: read-only usageLimitExceeded auto-retries on my-codex/gpt-6.2-sol
      const failoverRo = await client.callTool("subagent_delegate", {
        prompt: "[USAGE_LIMIT_ON_SUBSCRIPTION] Read-only failover test",
        cwd: tmpGitDir,
        sandbox: "read-only",
        model: "sol",
        reasoningEffort: "low",
      });
      assert.equal(failoverRo.isError, false, failoverRo.content[0].text);
      assert.match(failoverRo.content[0].text, /Model: my-codex\/gpt-6\.2-sol/);
      assert.match(failoverRo.content[0].text, /Failover from subscription \(gpt-6\.2-sol\): runtime_usage_limit_failover/);
      const roJobId = /Job: ([0-9a-f-]+)/.exec(failoverRo.content[0].text)?.[1];
      const roTrace = await client.callTool("subagent_trace", { jobId: roJobId, types: ["routing"] });
      assert.match(roTrace.content[0].text, /auto-retrying on relay my-codex\/gpt-6\.2-sol/);

      // 5. Smart runtime failover: workspace-write with file edits before limit does NOT blindly retry
      const failoverDirty = await client.callTool("subagent_delegate", {
        prompt: "[USAGE_LIMIT_ON_SUBSCRIPTION][EDIT_BEFORE_LIMIT] Mutate then hit limit",
        cwd: tmpGitDir,
        sandbox: "workspace-write",
        model: "sol",
        reasoningEffort: "low",
      });
      assert.equal(failoverDirty.isError, true);
      assert.match(failoverDirty.content[0].text, /Relay retry requires a verified unchanged workspace/);
      fs.rmSync(path.join(tmpGitDir, "partial-before-limit.txt"), { force: true });

      // 6. Low 5h quota peer server: sol high falls back to my-codex, terra low still fits on Plus
      const lowQuotaDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-lowq-"));
      const lowClient = createMcpClient(
        { ...mockEnv, MOCK_PRIMARY_USED: "86", MOCK_SECONDARY_USED: "20" },
        ["--data-dir", lowQuotaDir]
      );
      try {
        await lowClient.call("initialize", { protocolVersion: "2024-11-05" });
        const fallbackSol = await lowClient.callTool("subagent_delegate", {
          prompt: "Too heavy for 14% 5h remaining",
          cwd: tmpGitDir,
          sandbox: "read-only",
          model: "sol",
          reasoningEffort: "high",
        });
        assert.equal(fallbackSol.isError, false, fallbackSol.content[0].text);
        assert.match(fallbackSol.content[0].text, /Model: my-codex\/gpt-6\.2-sol/);
        assert.match(fallbackSol.content[0].text, /Reason: insufficient_5h_quota/);

        const fitsTerra = await lowClient.callTool("subagent_delegate", {
          prompt: "Light terra fits in 14% 5h remaining",
          cwd: tmpGitDir,
          sandbox: "read-only",
          model: "terra",
          reasoningEffort: "low",
        });
        assert.equal(fitsTerra.isError, false, fitsTerra.content[0].text);
        assert.match(fitsTerra.content[0].text, /Model: gpt-6\.1-terra/);
        assert.match(fitsTerra.content[0].text, /\[Route: subscription \(plus\)/);
      } finally {
        await lowClient.close();
        fs.rmSync(lowQuotaDir, { recursive: true, force: true });
      }

      // 7. Non-Plus account peer server: strictly relay-only even with 100% quota
      const freeDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-free-"));
      const freeClient = createMcpClient(
        { ...mockEnv, MOCK_PLAN_TYPE: "free", MOCK_PRIMARY_USED: "0", MOCK_SECONDARY_USED: "0" },
        ["--data-dir", freeDir]
      );
      try {
        await freeClient.call("initialize", { protocolVersion: "2024-11-05" });
        const freeSol = await freeClient.callTool("subagent_delegate", {
          prompt: "Free plan must use relay only",
          cwd: tmpGitDir,
          sandbox: "read-only",
          model: "sol",
          reasoningEffort: "low",
        });
        assert.equal(freeSol.isError, false, freeSol.content[0].text);
        assert.match(freeSol.content[0].text, /Model: my-codex\/gpt-6\.2-sol/);
        assert.match(freeSol.content[0].text, /Reason: not_plus_subscription/);

        const freeForceSub = await freeClient.callTool("subagent_delegate", {
          prompt: "Should reject subscription force on free plan",
          cwd: tmpGitDir,
          model: "sol",
          route: "subscription",
        });
        assert.equal(freeForceSub.isError, true);
        assert.match(freeForceSub.content[0].text, /not an active Plus subscription/);
      } finally {
        await freeClient.close();
        fs.rmSync(freeDir, { recursive: true, force: true });
      }
    });

    await test("Two MCP instances share live telemetry and cannot race a persistent session", async () => {
      const second = createMcpClient(mockEnv, ["--data-dir", tmpDataDir]);
      const common = { sessionKey: "same-key-across-mcp", cwd: tmpGitDir, model: "sol", waitMs: 0 };
      try {
        await second.call("ping", {});
        const running = JSON.parse((await client.callTool("subagent_delegate", { ...common, prompt: "[SLOW] long" })).content[0].text);
        const info = JSON.parse((await second.callTool("subagent_sessions")).content[0].text);
        assert.ok(info.activeJobs.some((entry) => entry.jobId === running.jobId && entry.remote));
        const blocked = await second.callTool("subagent_delegate", { ...common, prompt: "racing" });
        assert.equal(blocked.isError, true);
        assert.match(blocked.content[0].text, /active run/);
        await new Promise((resolve) => setTimeout(resolve, 350));
        const steered = await client.callTool("subagent_wait", { jobIds: [running.jobId], mode: "all", steer: "amend-job", waitMs: 5000 });
        assert.match(steered.content[0].text, /amend-job/);
        assert.equal((await second.callTool("subagent_wait", { jobId: running.jobId, resultOffset: 0 })).isError, true);
        const created = await client.callTool("subagent_delegate", { cwd: tmpGitDir, prompt: "remote pickup", waitMs: 0 });
        const { jobId } = JSON.parse(created.content[0].text);
        await new Promise((resolve) => setTimeout(resolve, 50));
        for (let attempt = 0; attempt < 100; attempt++) {
          const telemetry = JSON.parse((await second.callTool("subagent_sessions")).content[0].text);
          if (telemetry.activeJobs.some((item) => item.jobId === jobId && item.status === "completed_unclaimed")) break;
          assert.ok(attempt < 99, "unclaimed result should be visible in the other process");
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.match((await second.callTool("subagent_wait", { jobId })).content[0].text, /remote pickup/);
        const remaining = JSON.parse((await client.callTool("subagent_sessions")).content[0].text).activeJobs;
        assert.ok(!remaining.some((item) => item.jobId === jobId));
      } finally {
        await second.close();
      }
    });

    await test("Aborted quota reservation releases both writer and session leases", async () => {
      const lockFile = path.join(tmpDataDir, "repo-locks", "plus-routing.lock");
      fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), { flag: "wx" });
      const args = { prompt: "lease test", sessionKey: "lock-timeout", cwd: tmpGitDir, sandbox: "workspace-write", model: "sol" };
      try {
        const result = await client.callTool("subagent_delegate", { ...args, timeoutSec: 8 });
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, /timed out acquiring lock/);
      } finally {
        fs.unlinkSync(lockFile);
      }
      const retry = await client.callTool("subagent_delegate", args);
      assert.equal(retry.isError, false, retry.content[0].text);
    });

    await test("One automatic relay retry is not a persistent model pin", async () => {
      const args = { sessionKey: "auto-recovery", cwd: tmpGitDir, route: "auto" };
      const retry = await client.callTool("subagent_delegate", { ...args, prompt: "[USAGE_LIMIT_ON_SUBSCRIPTION]" });
      assert.match(retry.content[0].text, /Route: relay/);
      const followup = await client.callTool("subagent_delegate", { ...args, prompt: "return to primary" });
      assert.match(followup.content[0].text, /Route: subscription/);
    });

    await test("Short scout + review returns both reports inline and persists review usage", async () => {
      const result = await client.callTool("subagent_batch", {
        cwd: tmpGitDir, waitMs: 60000, tasks: [
          { id: "lookup", preset: "scout", prompt: "trace a status code" },
          { id: "audit", kind: "review", prompt: "check diff" },
        ],
      });
      const batch = result.structuredContent;
      assert.equal(batch?.status, "completed", result.content[0].text.slice(0, 250));
      assert.equal(batch.waitCommand, undefined);
      assert.match(batch.tasks[0].output, /one bounded exact definition search/);
      const audit = batch.tasks[1];
      const single = await client.callTool("subagent_review", { cwd: tmpGitDir, waitMs: 60000 });
      const output = single.content[0].text;
      const db = new DatabaseSync(path.join(tmpDataDir, "hub-state.sqlite"), { readOnly: true });
      try {
        for (const [id, report] of [[audit.jobId, audit.output], [/Job: ([\w-]+)/.exec(output)?.[1], output]]) {
          assert.ok(id);
          const row = db.prepare("SELECT data_json FROM jobs WHERE job_id=?").get(id);
          const usage = JSON.parse(row.data_json).tokenUsage;
          const match = /Tokens: input=(\d+).*cached=(\d+) .*output=(\d+), reasoning=(\d+)/.exec(report);
          assert.ok(match && usage?.inputTokens > 0, report.slice(0, 380));
          assert.deepEqual([usage.inputTokens, usage.cachedInputTokens, usage.outputTokens, usage.reasoningOutputTokens],
            match.slice(1).map(Number));
        }
      } finally { db.close(); }
    });

    await test("Review, strict delegate and batch apply the same incremental policy exactly once", async () => {
      const auditContext = { round: 2, focus: "changed caller only", prior: "B17 fixed" };
      const args = { cwd: tmpGitDir, prompt: "verify", auditContext };
      const check = output => {
        assert.equal(output.split("[HUB AUDIT").length, 2, output.slice(0, 180));
        for (const text of ["Incremental recheck ONLY", "B17 fixed", "changed caller only", "Sandbox: read-only"])
          assert.ok(output.includes(text), text);
      };
      for (const [name, extra] of [["subagent_review", {}], ["subagent_delegate", { preset: "audit-strict" }],
        ["subagent_delegate", { taskType: "critical-review" }]]) {
        const res = await client.callTool(name, { ...args, ...extra });
        check(res.content[0].text);
      }
      const batch = await client.callTool("subagent_batch", { cwd: tmpGitDir, waitMs: 90000, tasks: [
        { id: "git", kind: "review", auditContext },
        { id: "strict", preset: "audit-strict", prompt: "verify", auditContext },
      ] });
      assert.equal(batch.isError, false, batch.content[0].text.slice(0, 250));
      for (const item of batch.structuredContent.tasks) check(item.output);
      const third = await client.callTool("subagent_review", { ...args,
        auditContext: { ...auditContext, round: 3, reason: "remaining regression" } });
      assert.match(third.content[0].text, /remaining regression/);
    });

    await test("Reject ambiguous rechecks and write-capable audit tasks before dispatch", async () => {
      for (const auditContext of [{ round: 0 }, { round: 2 }, { round: 2.5 },
        { round: 3, focus: "caller", prior: "B17" }]) {
        const bad = await client.callTool("subagent_review", { cwd: tmpGitDir, auditContext });
        assert.equal(bad.isError, true);
        assert.match(bad.content[0].text, /auditContext/);
      }
      for (const fields of [{ preset: "audit-strict" }, { taskType: "critical-review" }]) {
        const task = { prompt: "inspect", sandbox: "workspace-write", ...fields };
        const bad = await client.callTool("subagent_delegate", { ...task, cwd: tmpGitDir });
        assert.match(bad.content[0].text, /Audits require read-only/);
        const batch = await client.callTool("subagent_batch", { cwd: tmpGitDir, tasks: [{ id: "bad", ...task }] });
        assert.match(batch.content[0].text, /Audits require read-only/);
      }
    });

    await test("Parallel scouts default to background and expose durable unread page reminders", async () => {
      const tasks = ["front", "docs"].map(id => ({ id, preset: "scout", prompt: "[SLOW] " + id + "x".repeat(8450) }));
      const start = await client.callTool("subagent_batch", { cwd: tmpGitDir, tasks });
      const { jobIds, status } = start.structuredContent;
      assert.equal(status, "running");
      const progress = await client.callTool("subagent_wait", { jobIds, mode: "all", waitMs: 60000 });
      assert.equal(progress.structuredContent.status, "running");
      const batch = await client.callTool("subagent_wait", { jobIds, mode: "all", waitMs: 60000, blocked: true });
      assert.equal(batch.structuredContent.unread.length, 2);
      const { jobId, resultOffset } = batch.structuredContent.unread[0];
      const unread = async () => JSON.parse((await client.callTool("subagent_sessions")).content[0].text)
        .recentJobs.find(j => j.jobId === jobId).unread;
      assert.equal((await unread()).readWith.resultOffset, 4000);
      const page = async args => JSON.parse((await client.callTool("subagent_wait", args)).content[0].text);
      const skip = await page({ jobId, resultOffset: 8000 });
      assert.equal(skip.readWith.resultOffset, 4000);
      const mid = await page({ jobId, resultOffset });
      assert.equal(mid.readWith.resultOffset, 8000);
      assert.equal((await unread()).readWith.resultOffset, 8000);
      let next = mid;
      while (next.readWith) next = await page(next.readWith);
      assert.equal(next.remainingChars, 0);
      assert.equal(await unread(), undefined);
    });

    await test("Scout limits access, uses Terra and pages oversized reports without losing evidence", async () => {
      const args = { cwd: tmpGitDir, prompt: "Map imports" };
      for (const extra of [{ sandbox: "workspace-write" }, { route: "local" }, { model: "sol" }, { cwd: "." }]) {
        const invalid = await client.callTool("subagent_scout", { ...args, ...extra });
        assert.equal(invalid.isError, true);
      }
      const standard = await client.callTool("subagent_scout", args);
      assert.match(standard.content[0].text, /gpt-6\.1-terra \| Reasoning: medium \| Sandbox: read-only/);
      const long = "x".repeat(5500) + "END-SCOUT";
      const deep = await client.callTool("subagent_scout", { ...args, prompt: long, taskType: "complex", route: "relay" });
      const first = JSON.parse(deep.content[0].text);
      assert.match(first.output, /my-codex\/gpt-6\.1-terra \| Reasoning: high/);
      assert.equal(first.nextOffset, 4000);
      const tail = await client.callTool("subagent_wait", { jobId: first.jobId, resultOffset: first.nextOffset });
      assert.match(JSON.parse(tail.content[0].text).output, /END-SCOUT/);
      const batch = await client.callTool("subagent_batch", {
        cwd: tmpGitDir, waitMs: 90000, tasks: [{ id: "map", preset: "scout", prompt: long }],
      });
      const entry = batch.structuredContent.tasks[0];
      assert.equal(entry.output.length, 4000);
      const rest = await client.callTool("subagent_wait", entry.readWith);
      assert.match(JSON.parse(rest.content[0].text).output, /END-SCOUT/);
    });

    await test("Gemini can split eight independent read-only scopes with separate evidence and no audit", async () => {
      const tasks = Array.from({ length: 8 }, (_, i) => ({
        id: "scope" + i, preset: "scout", prompt: "map component " + i,
        ...(i >= 6 ? { model: "sol" } : {}),
        ...(i % 2 ? { taskType: "complex" } : {}),
      }));
      const batch = await client.callTool("subagent_batch", { cwd: tmpGitDir, tasks, maxConcurrency: 8, waitMs: 60000 });
      assert.equal(batch.isError, false, batch.content[0].text.slice(0, 400));
      assert.equal(batch.structuredContent.tasks.length, 8);
      for (const [i, item] of batch.structuredContent.tasks.entries()) {
        assert.equal(item.id, tasks[i].id);
        assert.ok(item.output.includes(i >= 6 ? "gpt-6.2-sol" : "gpt-6.1-terra"));
        assert.ok(item.output.includes("Reasoning: " + (i % 2 ? "high" : "medium") + " | Sandbox: read-only"));
        assert.ok(item.output.includes("Batch scope " + item.id + ":"));
        assert.match(item.output, /reuse cited facts/);
        assert.match(item.output, /smallest decisive line ranges/);
        assert.doesNotMatch(item.output, /\[HUB AUDIT/);
      }
      const blocked = await client.callTool("subagent_batch", { cwd: tmpGitDir, tasks, maxConcurrency: 9 });
      assert.equal(blocked.isError, true);
    });

    await test("Batch delegates and reviews use the same task profiles", async () => {
      const response = await client.callTool("subagent_batch", {
        cwd: tmpGitDir, waitMs: 90000, maxConcurrency: 1, tasks: [
          { id: "facts", taskType: "batch-scan", prompt: "scan" },
          { id: "small", taskType: "routine", prompt: "small" },
          { id: "deep", preset: "scout", taskType: "complex", prompt: "trace" },
          { id: "critical", taskType: "critical-review", kind: "review", prompt: "audit" },
        ],
      });
      assert.equal(response.isError, false, response.content[0].text);
      const tasks = response.structuredContent.tasks;
      assert.match(tasks[0].output, /gpt-6\.1-terra \| Reasoning: medium/);
      assert.match(tasks[1].output, /gpt-6\.2-sol \| Reasoning: low/);
      assert.match(tasks[2].output, /gpt-6\.1-terra \| Reasoning: high/);
      assert.match(tasks[3].output, /gpt-6\.3-astra \| Reasoning: medium/);
    });

    await test("Snapshot DAG composes two isolated parents and reviews the exact downstream checkout", async () => {
      const response = await client.callTool("subagent_batch", {
        cwd: tmpGitDir, maxConcurrency: 2, waitMs: 90000,
        tasks: [
          { id: "first", prompt: "[SNAPSHOT_PRODUCER]", sandbox: "workspace-write" },
          { id: "other", prompt: "[SNAPSHOT_OTHER]", sandbox: "workspace-write" },
          { id: "build", prompt: "[SNAPSHOT_CONSUMER]", sandbox: "workspace-write", dependsOn: ["first", "other"], dependencyMode: "snapshot" },
          { id: "inspect", prompt: "[SNAPSHOT_REVIEW]", kind: "review", dependsOn: ["build"], dependencyMode: "review" },
        ],
      });
      const tasks = response.structuredContent.tasks;
      assert.equal(response.isError, false, JSON.stringify(tasks.map((task) => [task.id, task.status, task.ok ? "" : task.output])));
      const reviewed = JSON.parse(tasks[3].output.split("\n").at(-1));
      assert.match(tasks[3].output, /Model: gpt-6\.2-sol \| Reasoning: medium/);
      assert.equal(reviewed.reviewedFile, "parent+other");
      assert.equal(path.resolve(reviewed.cwd).toLowerCase(), path.resolve(tasks[2].worktreePath).toLowerCase());
      assert.equal(fs.existsSync(path.join(tmpGitDir, "derived.txt")), false);
      assert.equal(fs.existsSync(path.join(tasks[0].worktreePath, "derived.txt")), false);
      for (const task of tasks.slice(0, 3)) {
        const cleaned = await discardFixture(task.jobId);
        assert.equal(cleaned.isError ?? false, false, cleaned.content[0].text);
        assert.equal(JSON.parse(cleaned.content[0].text).removed, true);
      }
    });

    await test("Audit hardening: diamond snapshot DAG, mixed-worktree/review preflight rejection & review schema default", async () => {
      // 1. subagent_review schema omits unconditional model default so route='local' never collides with astra
      const toolsList = await client.call("tools/list", {});
      const reviewTool = toolsList.tools.find((t) => t.name === "subagent_review");
      assert.equal(reviewTool.inputSchema.properties.model.default, undefined);

      // 2. Mixed-worktree dependency topology fails during preflight before launching writers
      const mixedBatch = await client.callTool("subagent_batch", {
        cwd: tmpGitDir,
        tasks: [
          { id: "iso", prompt: "[SNAPSHOT_PRODUCER]", sandbox: "workspace-write", worktree: true },
          { id: "direct", prompt: "[SNAPSHOT_OTHER]", sandbox: "workspace-write", worktree: false, worktreePolicy: "off" },
          { id: "merge", prompt: "[SNAPSHOT_CONSUMER]", sandbox: "workspace-write", dependsOn: ["iso", "direct"] },
        ],
      });
      assert.equal(mixedBatch.isError, true);
      assert.match(mixedBatch.content[0].text, /requires every upstream writer to use a detached worktree/);

      // 3. Snapshot review with explicit base/commit fails during preflight
      const badReviewScope = await client.callTool("subagent_batch", {
        cwd: tmpGitDir,
        tasks: [
          { id: "writer", prompt: "[SNAPSHOT_PRODUCER]", sandbox: "workspace-write", worktree: true },
          { id: "rev", kind: "review", base: "HEAD", dependsOn: ["writer"], dependencyMode: "review" },
        ],
      });
      assert.equal(badReviewScope.isError, true);
      assert.match(badReviewScope.content[0].text, /cannot be combined with explicit base\/commit/);

      // 4. Diamond DAG (root -> left, root -> right -> join) composes shared ancestor once without patch collision
      const diamond = await client.callTool("subagent_batch", {
        cwd: tmpGitDir,
        maxConcurrency: 2,
        waitMs: 90000,
        tasks: [
          { id: "root", prompt: "[DIAMOND_ROOT]", sandbox: "workspace-write", worktree: true },
          { id: "left", prompt: "[DIAMOND_LEFT]", sandbox: "workspace-write", dependsOn: ["root"], dependencyMode: "snapshot" },
          { id: "right", prompt: "[DIAMOND_RIGHT]", sandbox: "workspace-write", dependsOn: ["root"], dependencyMode: "snapshot" },
          { id: "join", prompt: "[DIAMOND_JOIN]", sandbox: "workspace-write", dependsOn: ["left", "right"], dependencyMode: "snapshot" },
        ],
      });
      const dTasks = diamond.structuredContent.tasks;
      assert.equal(diamond.isError, false, JSON.stringify(dTasks.map((t) => [t.id, t.status, t.ok ? "" : t.output])));
      const joinedPayload = JSON.parse(dTasks[3].output.split("\n").at(-1));
      assert.equal(joinedPayload.reviewedFile, "A|A-B|A-C");
      for (const task of dTasks) {
        const cleaned = await discardFixture(task.jobId);
        assert.equal(cleaned.isError ?? false, false, cleaned.content[0].text);
        assert.equal(JSON.parse(cleaned.content[0].text).removed, true);
      }
    });

    await test("Strict verification rejects missing tests and post-verification edits", async () => {
      for (const runTests of [false, true]) {
        const result = await client.callTool("subagent_delegate", {
          prompt: runTests ? "[RUN_RED_GREEN_TESTS]" : "skip tests", cwd: tmpGitDir, worktree: true,
          strictVerification: true, preset: "tdd-hardening", sandbox: "workspace-write", model: "sol",
        });
        const text = result.content[0].text;
        assert.equal(result.isError, !runTests, text);
        const jobId = /Job: ([0-9a-f-]+)/.exec(text)?.[1];
        if (runTests) {
          const tree = /Worktree: ([^|\]]+)/.exec(text)?.[1].trim();
          fs.writeFileSync(path.join(tree, "post-test.txt"), "after tests");
        }
        const apply = await client.callTool("subagent_worktree_integrate", { jobId, mode: "apply" });
        assert.equal(apply.isError, true);
        assert.match(apply.content[0].text, /verification/i);
        await client.callTool("subagent_worktree_cleanup", { jobId, force: true });
      }
    });

    await test("Required isolation and strict scope never degrade to unverified writes", async () => {
      const empty = path.join(integrationRoot, "unborn");
      const plain = path.join(integrationRoot, "plain");
      fs.mkdirSync(empty);
      fs.mkdirSync(plain);
      git(["init", empty]);
      for (const options of [
        { cwd: empty, worktree: true },
        { cwd: empty, strictVerification: true },
        { cwd: empty, onViolation: "fail", allowedPaths: ["src/**"] },
        { cwd: plain, worktree: true },
        { cwd: plain, onViolation: "fail", allowedPaths: ["src/**"] },
      ]) {
        const result = await client.callTool("subagent_delegate", {
          ...options, prompt: "[EDIT_FILE]", sandbox: "workspace-write", model: "sol",
        });
        assert.equal(result.isError, true, result.content[0].text);
        assert.equal(fs.existsSync(path.join(options.cwd, "app.txt")), false);
      }
    });

    await test("Integration preserves empty and ignored output; cherry-pick writes a receipt before cleanup", async () => {
      const repo = path.join(integrationRoot, "integration-guard");
      git(["init", repo]);
      const runGit = (...args) => git(args, { cwd: repo });
      runGit("config", "user.name", "Test User");
      runGit("config", "user.email", "test@example.com");
      runGit("config", "core.longpaths", "true");
      fs.writeFileSync(path.join(repo, ".gitignore"), "local.cache\n");
      runGit("add", ".gitignore");
      runGit("commit", "-m", "seed");
      const newTree = async () => {
        const response = await client.callTool("subagent_delegate", {
          prompt: "Inspect checkout", cwd: repo, sandbox: "workspace-write", worktree: true, model: "sol",
        });
        const text = response.content[0].text;
        const jobId = /Job: ([0-9a-f-]+)/.exec(text)?.[1];
        const tree = /Worktree: ([^|\]]+)/.exec(text)?.[1]?.trim();
        assert.ok(jobId && tree, text);
        return { tree, jobId };
      };
      const { tree, jobId } = await newTree();
      const apply = () => client.callTool("subagent_worktree_integrate", { jobId, mode: "apply", cleanupAfter: true });
      const noop = (await apply()).structuredContent;
      assert.ok(noop.noop && !noop.applied && !noop.receiptSaved && !noop.cleanedUp);
      assert.equal(noop.cleanupStatus, "retained");
      fs.writeFileSync(path.join(tree, "local.cache"), "only copy");
      assert.equal((await client.callTool("subagent_worktree_cleanup", { jobId })).isError, true);
      fs.writeFileSync(path.join(tree, "deliver.txt"), "deliver\n");
      const result = (await apply()).structuredContent;
      assert.ok(result.applied && result.receiptSaved && !result.cleanedUp);
      assert.equal(fs.readFileSync(path.join(tree, "local.cache"), "utf8"), "only copy");
      assert.equal(fs.existsSync(path.join(repo, "local.cache")), false);
      await client.callTool("subagent_worktree_cleanup", { jobId, force: true });
      runGit("add", "deliver.txt");
      runGit("commit", "-m", "delivered");
      const committed = await newTree();
      fs.writeFileSync(path.join(committed.tree, "picked.txt"), "picked\n");
      git(["add", "picked.txt"], { cwd: committed.tree });
      git(["commit", "-m", "pick this"], { cwd: committed.tree });
      const picked = await client.callTool("subagent_worktree_integrate", {
        jobId: committed.jobId, mode: "cherry-pick", cleanupAfter: true,
      });
      assert.equal(picked.isError, false, picked.content[0].text);
      assert.ok(picked.structuredContent.receiptSaved && picked.structuredContent.cleanedUp);
      assert.equal(fs.readFileSync(path.join(repo, "picked.txt"), "utf8").trim(), "picked");
      assert.equal(fs.existsSync(committed.tree), false);
    });

    await test("Integration refuses to lose staged-only content even with cleanupAfter", async () => {
      const result = await client.callTool("subagent_delegate", {
        cwd: tmpGitDir, prompt: "Inspect detached state", worktree: true, sandbox: "workspace-write", model: "sol",
      });
      const text = result.content[0].text;
      const worktree = /Worktree: ([^|\]]+)/.exec(text)?.[1].trim();
      const jobId = /Job: ([0-9a-f-]+)/.exec(text)?.[1];
      assert.ok(jobId && worktree, text);
      const filename = path.join(worktree, "app.txt");
      const original = fs.readFileSync(filename);
      fs.writeFileSync(filename, "unique staged revision\n");
      git(["add", "app.txt"], { cwd: worktree });
      fs.writeFileSync(filename, original);
      for (const mode of ["check", "apply"]) {
        const response = await client.callTool("subagent_worktree_integrate", { jobId, mode, cleanupAfter: true });
        assert.equal(response.isError, true, response.content[0].text);
        assert.match(response.content[0].text, /staged/i);
        assert.equal(git(["show", ":app.txt"], { cwd: worktree, stdio: "pipe", encoding: "utf8" }).trim(), "unique staged revision");
      }
      git(["rm", "--cached", "-f", "app.txt"], { cwd: worktree });
      const duplicate = await client.callTool("subagent_worktree_integrate", { jobId, mode: "apply", cleanupAfter: true });
      assert.equal(duplicate.isError, true);
      assert.ok(fs.existsSync(filename));
      await client.callTool("subagent_worktree_cleanup", { jobId, force: true });
    });

    await test("v3.1 Multi-Agent Primitives: upstreamJobIds handoff, onViolation='fail' + allowUiPaths, multi-job subagent_wait, subagent_batch DAG, and subagent_worktree_integrate + unmerged-commit guard", async () => {
      // Reset tmpGitDir working tree cleanly before multi-agent integration tests
      git(["reset", "--hard", "HEAD"], { cwd: tmpGitDir, windowsHide: true, stdio: "ignore" });
      git(["clean", "-fd"], { cwd: tmpGitDir, windowsHide: true, stdio: "ignore" });

      const up1 = await client.callTool(
        "subagent_delegate",
        {
          prompt: "Upstream audit finding ALPHA-777",
          cwd: tmpGitDir,
          sandbox: "read-only",
          model: "luna",
          reasoningEffort: "low",
        },
        { "com.google.antigravity/conversationId": "conv-MA-1" }
      );
      assert.equal(up1.isError, false, up1.content[0].text);
      const up1JobId = /Job: ([0-9a-f-]+)/.exec(up1.content[0].text)?.[1];
      assert.ok(up1JobId);

      // Foreign conversation cannot read conv-MA-1's upstreamJobId
      const blockedDownstream = await client.callTool(
        "subagent_delegate",
        {
          prompt: "Try stealing upstream artifact",
          cwd: tmpGitDir,
          upstreamJobIds: [up1JobId],
          model: "luna",
          reasoningEffort: "low",
        },
        { "com.google.antigravity/conversationId": "conv-MA-2" }
      );
      assert.equal(blockedDownstream.isError, true);
      assert.match(blockedDownstream.content[0].text, /different conversation/);

      // Same conversation receives [UpstreamHandoff] and full upstream output inside prompt
      const down1 = await client.callTool(
        "subagent_delegate",
        {
          prompt: "Implement fix using upstream finding",
          cwd: tmpGitDir,
          upstreamJobIds: [up1JobId],
          model: "luna",
          reasoningEffort: "low",
        },
        { "com.google.antigravity/conversationId": "conv-MA-1" }
      );
      assert.equal(down1.isError, false, down1.content[0].text);
      assert.match(down1.content[0].text, new RegExp(`\\[UpstreamHandoff\\] ${up1JobId}@`));
      const down1Payload = JSON.parse(down1.content[0].text.split("\n").at(-1));
      assert.match(down1Payload.echo, /BEGIN UPSTREAM ARTIFACT/);
      assert.match(down1Payload.echo, /ALPHA-777/);

      // 2. onViolation: 'fail' + allowUiPaths carve-out in detached worktree
      const failGateRes = await client.callTool("subagent_delegate", {
        prompt: "[EDIT_UI_AND_LOGIC] Test strict fail gate with allowUiPaths carve-out",
        cwd: tmpGitDir,
        sandbox: "workspace-write",
        worktree: true,
        protectUi: true,
        allowUiPaths: ["src/styles/injected.css"],
        onViolation: "fail",
        model: "sol",
        reasoningEffort: "low",
      });
      // Must fail closed (isError: true) because Card.tsx & DirtyUser.tsx still violated protectUi!
      assert.equal(failGateRes.isError, true, "onViolation='fail' must mark turn isError=true on scope violations");
      const failGateText = failGateRes.content[0].text;
      assert.match(failGateText, /Scope violation gate \(onViolation="fail"\)/);
      assert.match(failGateText, /Reverted \(2\):/); // Card.tsx & DirtyUser.tsx reverted, while carved-out injected.css was allowed!
      const failWtMatch = /Worktree: ([^|\]]+)/.exec(failGateText);
      assert.ok(failWtMatch);
      const failWtPath = failWtMatch[1].trim();
      assert.equal(fs.existsSync(path.join(failWtPath, "src", "styles", "injected.css")), true, "allowUiPaths carve-out must be preserved");
      const failGateJobId = /Job: ([0-9a-f-]+)/.exec(failGateText)?.[1];
      await client.callTool("subagent_worktree_cleanup", { jobId: failGateJobId, force: true });

      // 3. Multi-job subagent_wait (mode='all' + batch cancel)
      const mj1 = JSON.parse(
        (await client.callTool("subagent_delegate", { prompt: "MultiWait-A", cwd: tmpGitDir, model: "luna", reasoningEffort: "low", waitMs: 0 })).content[0].text
      );
      const mj2 = JSON.parse(
        (await client.callTool("subagent_delegate", { prompt: "MultiWait-B", cwd: tmpGitDir, model: "luna", reasoningEffort: "low", waitMs: 0 })).content[0].text
      );
      const multiClaim = await client.callTool("subagent_wait", {
        jobIds: [mj1.jobId, mj2.jobId],
        mode: "all",
        waitMs: 8000,
      });
      assert.equal(multiClaim.isError, false, multiClaim.content[0].text);
      const multiParsed = JSON.parse(multiClaim.content[0].text);
      assert.equal(multiParsed.status, "completed");
      assert.equal(multiParsed.completedCount, 2);
      assert.equal(multiParsed.runningCount, 0);
      assert.match(multiParsed.results[0].output, /MultiWait-A/);
      assert.match(multiParsed.results[1].output, /MultiWait-B/);

      const slowBatch1 = JSON.parse(
        (await client.callTool("subagent_delegate", { prompt: "[SLOW] BatchCancel-1", cwd: tmpGitDir, model: "luna", waitMs: 0 })).content[0].text
      );
      const slowBatch2 = JSON.parse(
        (await client.callTool("subagent_delegate", { prompt: "[SLOW] BatchCancel-2", cwd: tmpGitDir, model: "luna", waitMs: 0 })).content[0].text
      );
      const multiCancel = JSON.parse(
        (await client.callTool("subagent_wait", { jobIds: [slowBatch1.jobId, slowBatch2.jobId], cancel: true })).content[0].text
      );
      assert.equal(multiCancel.status, "cancelled_batch");
      assert.equal(multiCancel.count, 2);

      // 4. subagent_batch: rejects dependency cycles & executes parallel -> dependsOn DAG with auto artifact handoff!
      const cycleRes = await client.callTool("subagent_batch", {
        cwd: tmpGitDir,
        tasks: [
          { id: "a", prompt: "Step A", dependsOn: ["b"] },
          { id: "b", prompt: "Step B", dependsOn: ["a"] },
        ],
      });
      assert.equal(cycleRes.isError, true);
      assert.match(cycleRes.content[0].text, /dependency cycle detected/);

      const badBatchScout = await client.callTool("subagent_batch", {
        cwd: tmpGitDir,
        tasks: [
          { id: "bad_scout", prompt: "Should fail", model: "terra", sandbox: "workspace-write", preset: "scout" },
        ],
      });
      assert.equal(badBatchScout.isError, true);
      assert.match(badBatchScout.content[0].text, /preset 'scout' requires sandbox: 'read-only'/);

      const badBatchNonDelegatePreset = await client.callTool("subagent_batch", {
        cwd: tmpGitDir,
        tasks: [
          { id: "bad_review_scout", kind: "review", prompt: "Should fail", model: "terra", preset: "scout" },
        ],
      });
      assert.equal(badBatchNonDelegatePreset.isError, true);
      assert.match(badBatchNonDelegatePreset.content[0].text, /does not support preset 'scout'/);

      const badQuotaScout = await client.callTool("subagent_quota", {
        model: "terra",
        sandbox: "workspace-write",
        preset: "scout",
      });
      assert.equal(badQuotaScout.isError, true);
      assert.match(badQuotaScout.content[0].text, /preset 'scout' requires sandbox: 'read-only'/);

      const badBatchPreset = await client.callTool("subagent_batch", {
        cwd: tmpGitDir,
        tasks: [
          { id: "bad_preset", prompt: "Should fail", model: "terra", preset: "unknown-preset" },
        ],
      });
      assert.equal(badBatchPreset.isError, true);
      assert.match(badBatchPreset.content[0].text, /must be one of: default, tdd-hardening, audit-strict, scout/);

      const dagAsync = await client.callTool("subagent_batch", {
        cwd: tmpGitDir,
        maxConcurrency: 2,
        waitMs: 0,
        tasks: [
          { id: "scan_a", prompt: "Finding SCAN-A-101", model: "terra", preset: "scout", reasoningEffort: "low" },
          { id: "scan_b", prompt: "Finding SCAN-B-202", model: "terra", preset: "scout", reasoningEffort: "low" },
          {
            id: "synth",
            prompt: "Synthesize both upstream findings",
            model: "sol",
            reasoningEffort: "low",
            dependsOn: ["scan_a", "scan_b"],
          },
        ],
      });
      assert.equal(dagAsync.isError ?? false, false, dagAsync.content[0].text);
      const dagRunning = JSON.parse(dagAsync.content[0].text);
      assert.equal(dagRunning.status, "running");
      assert.equal(dagRunning.jobIds.length, 3);
      assert.match(dagRunning.waitCommand, /--jobs/);
      assert.equal(dagRunning.mode, "any");
      assert.ok(dagRunning.waitArgs.includes("any"));

      const dagWaitScript = await runWaitScript([
        "--data-dir",
        tmpDataDir,
        "--jobs",
        dagRunning.jobIds.join(","),
        "--mode",
        "all",
        "--timeout",
        "15",
      ]);
      assert.equal(dagWaitScript.code, 0, dagWaitScript.stderr);

      const dagClaimed = JSON.parse(
        (await client.callTool("subagent_wait", { jobIds: dagRunning.jobIds, mode: "all", waitMs: 0 })).content[0].text
      );
      assert.equal(dagClaimed.status, "completed");
      assert.equal(dagClaimed.completedCount, 3);
      const synthOut = dagClaimed.results[2].output;
      assert.match(synthOut, /\[UpstreamHandoff\]/);
      const synthPayload = JSON.parse(synthOut.split("\n").at(-1));
      assert.match(synthPayload.echo, /SCAN-A-101/);
      assert.match(synthPayload.echo, /SCAN-B-202/);

      // 5. subagent_worktree_integrate (check -> apply + cleanupAfter) AND unmerged-commit guard in cleanup!
      const intJobRes = await client.callTool("subagent_delegate", {
        prompt: "[EDIT_FILE] Edit app.txt inside detached worktree for integration",
        cwd: tmpGitDir,
        sandbox: "workspace-write",
        worktree: true,
        model: "luna",
        reasoningEffort: "low",
      });
      assert.equal(intJobRes.isError, false, intJobRes.content[0].text);
      const intJobId = /Job: ([0-9a-f-]+)/.exec(intJobRes.content[0].text)?.[1];
      const intWtPath = /Worktree: ([^|\]]+)/.exec(intJobRes.content[0].text)?.[1]?.trim();
      assert.ok(intJobId && intWtPath);
      // Also add a brand-new untracked file and commit inside the worktree to test unmerged-commit guard!
      fs.writeFileSync(path.join(intWtPath, "new-feature.js"), "export const ok = 42;\n", "utf8");
      git(["add", "app.txt", "new-feature.js"], { cwd: intWtPath, windowsHide: true, stdio: "ignore" });
      git(["commit", "-m", "worktree committed feature"], { cwd: intWtPath, windowsHide: true, stdio: "ignore" });

      // Worktree working tree is now CLEAN, but it has 1 unintegrated commit! Cleanup without force MUST refuse!
      const prematureCleanup = await client.callTool("subagent_worktree_cleanup", { jobId: intJobId });
      assert.equal(prematureCleanup.isError, true, "cleanup must block unintegrated commits even when working tree is clean");
      assert.match(prematureCleanup.content[0].text, /unintegrated commit/);
      assert.equal(fs.existsSync(intWtPath), true);

      // Dry-run conflict check (`mode: "check"`) succeeds without touching tmpGitDir
      const checkInt = await client.callTool("subagent_worktree_integrate", { jobId: intJobId, mode: "check" });
      assert.equal(checkInt.isError, false, checkInt.content[0].text);
      assert.equal(JSON.parse(checkInt.content[0].text).clean, true);
      assert.equal(fs.existsSync(path.join(tmpGitDir, "new-feature.js")), false, "check mode must not modify originRepoRoot");

      // Apply + cleanupAfter integrates both modified app.txt and new-feature.js into tmpGitDir and removes worktree!
      const applyInt = await client.callTool("subagent_worktree_integrate", {
        jobId: intJobId,
        mode: "apply",
        cleanupAfter: true,
      });
      assert.equal(applyInt.isError, false, applyInt.content[0].text);
      const applyJson = JSON.parse(applyInt.content[0].text);
      assert.equal(applyJson.ok, true);
      assert.equal(applyJson.cleanedUp, true);
      assert.equal(fs.readFileSync(path.join(tmpGitDir, "app.txt"), "utf8"), "edited-by-mock-codex\n");
      assert.equal(fs.readFileSync(path.join(tmpGitDir, "new-feature.js"), "utf8"), "export const ok = 42;\n");
      assert.equal(fs.existsSync(intWtPath), false);
    });

    await test("v3.1 SQLite Coordinator & Git Edge Regressions: cross-restart subagent_wait recovery, notifications/cancelled decoupling, and staged-delete + untracked same-path revert safety", async () => {
      // 1. notifications/cancelled detaches the RPC wait WITHOUT killing the already-started background job
      const { id: slowReqId, promise: slowRpcPromise } = client.callWithId("tools/call", {
        name: "subagent_delegate",
        arguments: {
          prompt: "[SLOW] Survive RPC notifications/cancelled",
          cwd: tmpGitDir,
          sandbox: "read-only",
          model: "luna",
          reasoningEffort: "low",
          waitMs: 5000,
        },
      });
      const sharedStore = createStateStore({ dataDir: tmpDataDir });
      let detachedJobId = null;
      const pollDeadline = Date.now() + 2500;
      while (Date.now() < pollDeadline) {
        const runningRec = sharedStore.loadJobs().find(
          (j) => j.status === "running" && j.model?.includes("gpt-6-luna") && !j.sessionKey
        );
        if (runningRec) {
          detachedJobId = runningRec.jobId;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(detachedJobId, "expected slow job to register in SQLite while RPC wait is in flight");

      // Cancel the MCP tool-call RPC mid-wait
      client.notify("notifications/cancelled", { requestId: slowReqId });
      const cancelledRpc = await slowRpcPromise;
      assert.equal(cancelledRpc.isError, true);
      assert.match(cancelledRpc.content[0].text, /cancelled by MCP client/i);

      // Background job MUST remain alive and claimable via subagent_wait!
      const survivedRes = await client.callTool("subagent_wait", { jobId: detachedJobId, waitMs: 5000 });
      assert.equal(survivedRes.isError, false, survivedRes.content[0].text);
      assert.match(survivedRes.content[0].text, /Survive RPC notifications\/cancelled/);

      // 2. Cross-restart subagent_wait result recovery from SQLite (`hub-state.sqlite` result_json)
      const restartDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-restart-sqlite-"));
      const restartEnv = { ...mockEnv, SUBAGENT_HUB_DATA_DIR: restartDataDir };
      let clientA = createMcpClient(restartEnv, ["--data-dir", restartDataDir]);
      let clientB = null;
      try {
        await clientA.call("initialize", { protocolVersion: "2025-11-25" });
        const dispatched = JSON.parse(
          (
            await clientA.callTool("subagent_delegate", {
              prompt: "Persist result across MCP server restart PERSIST-909",
              cwd: tmpGitDir,
              sandbox: "read-only",
              model: "luna",
              reasoningEffort: "low",
              waitMs: 0,
            })
          ).content[0].text
        );
        assert.equal(dispatched.status, "running");
        const waitExit = await runWaitScript(["--data-dir", restartDataDir, "--job", dispatched.jobId, "--timeout", "10"]);
        assert.equal(waitExit.code, 0, waitExit.stderr);

        // Shut down clientA BEFORE claiming the completed job
        await clientA.close();
        clientA = null;

        // Boot fresh clientB on the same SQLite dataDir and claim the persisted result!
        clientB = createMcpClient(restartEnv, ["--data-dir", restartDataDir]);
        await clientB.call("initialize", { protocolVersion: "2025-11-25" });
        const recovered = await clientB.callTool("subagent_wait", { jobId: dispatched.jobId, waitMs: 0 });
        assert.equal(recovered.isError, false, recovered.content[0].text);
        assert.match(recovered.content[0].text, /PERSIST-909/);

        // Second claim on clientB must be rejected as already claimed
        const doubleClaim = await clientB.callTool("subagent_wait", { jobId: dispatched.jobId, waitMs: 0 });
        assert.equal(doubleClaim.isError, true);
        assert.match(doubleClaim.content[0].text, /already claimed/i);
      } finally {
        await clientA?.close();
        await clientB?.close();
        fs.rmSync(restartDataDir, { recursive: true, force: true });
      }

      // 3. Git staged-delete (`D `) + untracked (`??`) same-path hazard: revert MUST restore from HEAD instead of unlinking!
      const trackedUiPath = path.join(tmpGitDir, "src", "styles", "tracked-theme.css");
      fs.mkdirSync(path.dirname(trackedUiPath), { recursive: true });
      fs.writeFileSync(trackedUiPath, "/* canonical HEAD theme */\n", "utf8");
      git(["add", "src/styles/tracked-theme.css"], { cwd: tmpGitDir, windowsHide: true, stdio: "ignore" });
      git(["commit", "-m", "commit tracked-theme.css"], { cwd: tmpGitDir, windowsHide: true, stdio: "ignore" });

      const wtCreated = await createDetachedWorktree({
        cwd: tmpGitDir,
        dataDir: tmpDataDir,
        worktreeId: "d-plus-untracked-guard",
      });
      try {
        const beforeSnap = await captureGitSnapshot(wtCreated.worktreePath);
        assert.ok(beforeSnap);
        // Simulate rogue turn: `git rm --cached` (`D `) + write new untracked file at exact same path (`??`)
        git(["rm", "--cached", "src/styles/tracked-theme.css"], { cwd: wtCreated.worktreePath, windowsHide: true, stdio: "ignore" });
        const wtThemeFile = path.join(wtCreated.worktreePath, "src", "styles", "tracked-theme.css");
        fs.writeFileSync(wtThemeFile, "/* rogue replacement */\n", "utf8");

        const delta = await collectFrozenGitDiff(wtCreated.worktreePath, wtCreated.worktreeBase, { beforeSnapshot: beforeSnap });
        const violations = evaluatePathScope(delta.allChangedFiles, buildScopePolicy({ protectUi: true, onViolation: "revert" }));
        const themeViol = violations.find((v) => v.path === "src/styles/tracked-theme.css");
        assert.ok(themeViol, "expected tracked-theme.css in UI violations");
        assert.notEqual(themeViol.status, "??", "staged delete + untracked replacement must NEVER be misclassified as pure untracked '??'");

        const reverted = await revertScopedViolations({
          repoRoot: wtCreated.worktreePath,
          violations,
          worktreeBase: wtCreated.worktreeBase,
          beforeSnapshot: beforeSnap,
          dataDir: tmpDataDir,
        });
        assert.equal(reverted.reverted.length, 1);
        assert.equal(reverted.reverted[0].action, "restored_from_base");
        assert.equal(fs.existsSync(wtThemeFile), true, "tracked file must NOT be unlinked from disk");
        assert.equal(fs.readFileSync(wtThemeFile, "utf8").replace(/\r\n/g, "\n"), "/* canonical HEAD theme */\n");
      } finally {
        await removeDetachedWorktree({
          originRepoRoot: wtCreated.originRepoRoot,
          worktreePath: wtCreated.worktreePath,
          dataDir: tmpDataDir,
          force: true,
        });
      }

      // 4. Cross-conversation subagent_app_control guard + isolated 3-way index worktree integration (zero conflict markers!)
      const threeWayPath = path.join(tmpGitDir, "threeway.txt");
      fs.writeFileSync(threeWayPath, "line1\nline2\nline3\nline4\n", "utf8");
      git(["add", "threeway.txt"], { cwd: tmpGitDir, windowsHide: true, stdio: "ignore" });
      git(["commit", "-m", "seed threeway.txt"], { cwd: tmpGitDir, windowsHide: true, stdio: "ignore" });

      const wt3Res = await client.callTool(
        "subagent_delegate",
        {
          prompt: "Create worktree for 3-way merge test",
          cwd: tmpGitDir,
          sandbox: "workspace-write",
          worktree: true,
          model: "luna",
          reasoningEffort: "low",
        },
        { "com.google.antigravity/conversationId": "conv-3WAY-OWNER" }
      );
      assert.equal(wt3Res.isError, false, wt3Res.content[0].text);
      const wt3JobId = /Job: ([0-9a-f-]+)/.exec(wt3Res.content[0].text)?.[1];
      const wt3Dir = /Worktree: ([^|\]]+)/.exec(wt3Res.content[0].text)?.[1]?.trim();
      assert.ok(wt3JobId && wt3Dir);

      // Foreign conversation calling app-only subagent_app_control MUST be blocked from touching conv-3WAY-OWNER's worktree!
      const foreignAppCtl = await client.callTool(
        "subagent_app_control",
        { action: "cleanup_worktree", jobId: wt3JobId, force: true },
        { "com.google.antigravity/conversationId": "conv-INTRUDER" }
      );
      assert.equal(foreignAppCtl.isError, true);
      assert.match(foreignAppCtl.content[0].text, /different conversation/);
      assert.equal(fs.existsSync(wt3Dir), true);

      // Worktree edits line1 while origin commits an edit on line4 (within 3-line diff context, forcing 3-way merge!)
      fs.writeFileSync(path.join(wt3Dir, "threeway.txt"), "WORKTREE-TOP\nline2\nline3\nline4\n", "utf8");
      fs.writeFileSync(threeWayPath, "line1\nline2\nline3\nORIGIN-BOTTOM\n", "utf8");
      git(["add", "threeway.txt"], { cwd: tmpGitDir, windowsHide: true, stdio: "ignore" });
      git(["commit", "-m", "origin advances bottom"], { cwd: tmpGitDir, windowsHide: true, stdio: "ignore" });

      // First verify overlapping conflict leaves zero conflict markers in originRepoRoot
      fs.writeFileSync(threeWayPath, "CONFLICTING-LOCAL-UNSTAGED\nline2\nline3\nORIGIN-BOTTOM\n", "utf8");
      const conflictApply = await client.callTool(
        "subagent_worktree_integrate",
        { jobId: wt3JobId, mode: "apply" },
        { "com.google.antigravity/conversationId": "conv-3WAY-OWNER" }
      );
      assert.equal(conflictApply.isError, true);
      const afterFailedApply = fs.readFileSync(threeWayPath, "utf8");
      assert.doesNotMatch(afterFailedApply, /<<<<<<</, "failed 3-way apply must NEVER write conflict markers into originRepoRoot");

      // Restore clean origin HEAD and run 3-way apply + cleanupAfter
      git(["checkout", "--", "threeway.txt"], { cwd: tmpGitDir, windowsHide: true, stdio: "ignore" });
      const clean3WayApply = await client.callTool(
        "subagent_worktree_integrate",
        { jobId: wt3JobId, mode: "apply", cleanupAfter: true },
        { "com.google.antigravity/conversationId": "conv-3WAY-OWNER" }
      );
      assert.equal(clean3WayApply.isError, false, clean3WayApply.content[0].text);
      const clean3WayJson = JSON.parse(clean3WayApply.content[0].text);
      assert.equal(clean3WayJson.threeWayUsed, true);
      assert.equal(clean3WayJson.cleanedUp, true);
      assert.equal(
        fs.readFileSync(threeWayPath, "utf8").replace(/\r\n/g, "\n"),
        "WORKTREE-TOP\nline2\nline3\nORIGIN-BOTTOM\n"
      );
      assert.equal(fs.existsSync(wt3Dir), false);
    });
    const { testReleaseFlows } = await import("./test-release-flows.mjs");
    await testReleaseFlows({ test, createMcpClient, mockEnv, git, integrationRoot });
  } finally {
    await client?.close();
    const closed = new Promise((resolve) => offlineServer.close(resolve));
    offlineServer.closeAllConnections();
    await closed;
    fs.rmSync(integrationRoot, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed`);
  process.exitCode = results.length && failed.length === 0 ? 0 : 1;
}
