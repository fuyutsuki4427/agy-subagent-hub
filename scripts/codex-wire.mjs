import { reportedTestCount } from "./verification-report.mjs";
import { createCommandHealth, displayCommand, failureDiagnostic } from "./command-diagnostics.mjs";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import { HUB_VERSION } from "./version.mjs";

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_EARLY_NOTIFICATIONS = 256;
const MAX_EARLY_BUFFER_BYTES = 1024 * 1024;
const MAX_COMPLETED_TURNS = 500;
const MAX_TIMER_MS = 2 ** 31 - 1;
const HEARTBEAT_THROTTLE_MS = 250;
const SUMMARY_THROTTLE_MS = 600;

const HEARTBEAT_PHASE_BY_METHOD = Object.freeze({
  "item/reasoning/textDelta": "thinking",
  "item/agentMessage/delta": "streaming",
  "item/commandExecution/outputDelta": "executing",
  "item/plan/delta": "planning",
});

export class CodexRpcError extends Error {
  constructor(code, message, data, method) {
    super(message);
    this.name = "CodexRpcError";
    this.code = code;
    this.data = data;
    this.method = method;
  }
}

export function resolveCodexDeadline(deadlineAt, timeoutMs, now = Date.now()) {
  const deadline = Number.isFinite(deadlineAt) ? deadlineAt : Infinity;
  const budgetDeadline = Number.isFinite(timeoutMs) && timeoutMs > 0 ? now + timeoutMs : Infinity;
  const earliest = Math.min(deadline, budgetDeadline);
  return Number.isFinite(earliest) ? earliest : undefined;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireObject(value, label) {
  if (!isPlainObject(value)) {
    throw new Error(`codex-subagent: app-server returned invalid ${label}`);
  }
  return value;
}

function requireNonEmptyString(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`codex-subagent: app-server returned invalid ${label}`);
  }
  return value;
}

function toError(value) {
  return value instanceof Error ? value : new Error(String(value));
}

function abortError(signal, fallback) {
  return signal?.reason instanceof Error
    ? signal.reason
    : new Error(fallback ?? `codex-subagent: request aborted: ${String(signal?.reason ?? "aborted")}`);
}

function unattendedDecision(params) {
  const available = params?.availableDecisions;
  if (available === undefined || available === null) return "decline";
  if (Array.isArray(available)) {
    if (available.includes("cancel")) return "cancel";
    if (available.includes("decline")) return "decline";
  }
  return "decline";
}

function normalizeTurnInput(input) {
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error("codex-subagent: turn input must be a non-empty array");
  }
  return input.map((entry) => {
    if (typeof entry === "string") {
      return { type: "text", text: entry, text_elements: [] };
    }
    if (isPlainObject(entry) && entry.type === "text" && typeof entry.text === "string") {
      return {
        type: "text",
        text: entry.text,
        text_elements: Array.isArray(entry.text_elements) ? entry.text_elements : [],
      };
    }
    if (
      isPlainObject(entry) &&
      entry.type === "localImage" &&
      typeof entry.path === "string" &&
      entry.path.trim().length > 0
    ) {
      return {
        type: "localImage",
        path: entry.path,
        ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
      };
    }
    throw new Error("codex-subagent: turn input must contain only text or localImage blocks");
  });
}

function extractActivityKind(item) {
  if (!isPlainObject(item) || typeof item.type !== "string") return null;
  switch (item.type) {
    case "commandExecution":
      return "commandExecution";
    case "fileChange":
      return "fileChange";
    case "mcpToolCall":
    case "dynamicToolCall":
      return "mcpToolCall";
    case "reasoning":
      return "reasoning";
    case "plan":
      return "plan";
    case "webSearch":
      return "webSearch";
    case "contextCompaction":
      return "contextCompaction";
    case "agentMessage":
      return item.phase === "commentary" ? "commentary" : null;
    default:
      return null;
  }
}

function isCountedActionKind(kind) {
  return (
    kind === "commandExecution" ||
    kind === "fileChange" ||
    kind === "mcpToolCall" ||
    kind === "webSearch"
  );
}

function joinTextParts(value) {
  if (typeof value === "string") return value.trim();
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => (typeof part === "string" ? part : part?.text))
    .filter((part) => typeof part === "string" && part.trim())
    .join("\n\n")
    .trim();
}

function formatActivityDetail(item, phase) {
  if (!isPlainObject(item) || typeof item.type !== "string") return undefined;
  switch (item.type) {
    case "commandExecution": {
      const clipped = displayCommand(item.command).slice(0, 600);
      if (phase === "started") {
        if (!clipped) return undefined;
        return `$ ${clipped}${typeof item.cwd === "string" && item.cwd ? ` (cwd: ${item.cwd})` : ""}`;
      }
      const code = item.exitCode ?? item.exit_code;
      const outcome = code !== undefined && code !== null ? `exit=${code}` : String(item.status ?? phase);
      return clipped ? `[${outcome}] $ ${clipped}` : `[${outcome}]`;
    }
    case "fileChange": {
      const changes = Array.isArray(item.changes)
        ? item.changes
            .map((c) => {
              const file = c?.path || c?.file;
              if (!file) return "";
              const kind = c?.kind?.type ? `${c.kind.type} ` : "";
              const movePath = c?.kind?.movePath ? ` -> ${c.kind.movePath}` : "";
              return `${kind}${file}${movePath}`;
            })
            .filter(Boolean)
            .join(", ")
        : "";
      const label = String(item.status ?? phase);
      return changes ? `${label}: ${changes.slice(0, 600)}` : `${label}: file changes`;
    }
    case "mcpToolCall":
    case "dynamicToolCall": {
      const name = [item.server || item.namespace, item.tool].filter(Boolean).join("/") || item.type;
      const duration = Number.isFinite(item.durationMs) ? ` (${item.durationMs}ms)` : "";
      const errMsg = item.error?.message || (item.success === false ? "failed" : "");
      return `${String(item.status ?? phase)}: ${name}${duration}${errMsg ? ` — ${String(errMsg).slice(0, 200)}` : ""}`;
    }
    case "webSearch":
      return typeof item.query === "string" && item.query ? item.query.slice(0, 300) : undefined;
    case "agentMessage":
      return item.phase === "commentary" && typeof item.text === "string"
        ? item.text.trim().slice(0, 1_200) || undefined
        : undefined;
    case "reasoning": {
      const summary = joinTextParts(item.summary) || joinTextParts(item.content);
      return summary.slice(0, 1_200) || undefined;
    }
    case "plan":
      return typeof item.text === "string" && item.text.trim() ? item.text.trim().slice(0, 300) : undefined;
    default:
      return undefined;
  }
}

function extractDiffFiles(diffText) {
  if (typeof diffText !== "string" || !diffText) return [];
  const seen = new Set();
  const files = [];
  const addFile = (rawPath) => {
    if (!rawPath || rawPath === "/dev/null") return;
    const cleaned = rawPath.replace(/^"|"$/g, "");
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    files.push(cleaned);
  };
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/.+ b\/(.+)$/.exec(line);
      if (m) addFile(m[1]);
    } else if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      if (target.startsWith("b/")) addFile(target.slice(2));
      else if (target !== "/dev/null") addFile(target);
    }
  }
  return files;
}

function extractBreakdown(obj) {
  if (!isPlainObject(obj)) return null;
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    totalTokens: num(obj.totalTokens),
    inputTokens: num(obj.inputTokens),
    cachedInputTokens: num(obj.cachedInputTokens),
    cacheWriteInputTokens: num(obj.cacheWriteInputTokens),
    outputTokens: num(obj.outputTokens),
    reasoningOutputTokens: num(obj.reasoningOutputTokens),
  };
}

export function extractTurnFailureInfo(turn) {
  if (!isPlainObject(turn) || turn.status !== "failed") return { category: "unknown" };
  const error = turn.error;
  if (!isPlainObject(error)) return { category: "unknown" };
  const message = typeof error.message === "string" ? error.message : undefined;
  const info = error.codexErrorInfo;
  if (typeof info === "string") {
    switch (info) {
      case "contextWindowExceeded":
        return { category: "limit", maxTokens: true, message };
      case "sessionBudgetExceeded":
      case "usageLimitExceeded":
        return { category: "limit", rateLimit: true, errorCode: info, message };
      case "serverOverloaded":
      case "internalServerError":
        return { category: "service", message };
      case "cyberPolicy":
      case "misalignmentPolicyViolation":
      case "unauthorized":
        return { category: "access-policy", message };
      case "sandboxError":
        return { category: "access-policy", sandboxFailure: true, message };
      case "badRequest":
      case "threadRollbackFailed":
      case "other":
        return { category: "product-error", message };
      default:
        return { category: "unknown", message };
    }
  }
  if (isPlainObject(info)) {
    const keys = Object.keys(info);
    if (keys.length === 1) {
      const k = keys[0];
      if (k === "activeTurnNotSteerable") return { category: "product-error", message };
      if (/httpConnectionFailed|responseStream/i.test(k)) {
        const httpStatus = typeof info[k]?.httpStatusCode === "number" ? info[k].httpStatusCode : undefined;
        return { category: "transport", ...(httpStatus !== undefined ? { httpStatus } : {}), message };
      }
    }
  }
  return { category: "unknown", message };
}

/**
 * Create a JSON-RPC 2.0 stdio wire client for `codex app-server --stdio`.
 */
export function createCodexWire({
  stdin,
  stdout,
  signal,
  onDiagnostic,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
} = {}) {
  if (!stdin || typeof stdin.write !== "function") {
    throw new Error("codex-subagent: wire requires a writable stdin stream");
  }
  if (!stdout || typeof stdout.on !== "function") {
    throw new Error("codex-subagent: wire requires a readable stdout stream");
  }

  const wireSignal = signal && typeof signal.addEventListener === "function" ? signal : undefined;
  const decoder = new StringDecoder("utf8");
  const pending = new Map();
  let reqSeq = 0;
  let buffer = "";
  let started = false;
  let closed = false;
  let inputEnded = false;
  let fatalError;

  let activeThreadId;
  let activeTurnId;
  let pendingTurnId;
  let turnCompletion;
  let compactMode = false;
  let compactedObserved = false;
  let terminalObserved = false;

  let earlyActivityNotifications = [];
  let earlyActivityBytes = 0;
  const earlyTelemetryByTurnId = new Map();
  const earlyPlanByTurnId = new Map();
  const earlyDiffByTurnId = new Map();
  const earlyAnswersByTurnId = new Map();
  const earlyTurnCompletions = new Map();
  const lastHeartbeatByPhase = new Map();
  const completedTurnIds = new Set();
  const reasoningSummaryBuffers = new Map();
  let lastSummaryEmitMono = 0;
  let pendingSummary;
  let summaryEmitTimer;

  let turnStartedEmittedForTurnId;
  let lastFinalAnswer;
  let lastPartialAnswer;
  let lastUnphasedAnswer;
  let actionCount = 0;
  let commandHealth = createCommandHealth();
  let turnErrors = [];
  let latestTokenUsage; // { total, last, modelContextWindow }
  let baselineTotalTokens; // snapshot of total breakdown at start of current turn (for warm-pool turn deltas)
  let diagnostic;
  let observationOrder = 0;
  let failure;
  let activeTurnActivityHook;
  let lastTurnPhase = "starting";

  const touchTurnActivity = (phaseHint) => {
    if (typeof phaseHint === "string" && phaseHint) {
      lastTurnPhase = phaseHint;
    }
    if (typeof activeTurnActivityHook === "function") {
      try {
        activeTurnActivityHook(lastTurnPhase);
      } catch {}
    }
  };

  const emitDiagnostic = (event) => {
    if (typeof onDiagnostic !== "function") return;
    try {
      onDiagnostic(event);
    } catch {}
  };

  const cancelPendingSummary = () => {
    clearTimeout(summaryEmitTimer);
    summaryEmitTimer = undefined;
    pendingSummary = undefined;
  };

  const emitPendingSummary = () => {
    const event = pendingSummary;
    cancelPendingSummary();
    lastSummaryEmitMono = performance.now();
    emitDiagnostic(event);
  };

  const nextOrder = () => {
    observationOrder += 1;
    return observationOrder;
  };

  const fail = (err) => {
    const normalized = toError(err);
    if (!fatalError) fatalError = normalized;
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.cleanup();
      entry.reject(normalized);
    }
    if (turnCompletion) {
      const completion = turnCompletion;
      turnCompletion = undefined;
      completion.reject(normalized);
    }
  };

  const writeFrame = (payload) => {
    if (closed) throw new Error("codex-subagent: wire is closed");
    if (fatalError) throw fatalError;
    if (stdin.destroyed || stdin.writableEnded) {
      throw new Error("codex-subagent: app-server stdin is closed");
    }
    stdin.write(`${JSON.stringify(payload)}\n`);
  };

  const writeErrorResponse = (id, code, message) => {
    try {
      writeFrame({ jsonrpc: "2.0", id, error: { code, message } });
    } catch {}
  };

  const pushBoundedTurnMap = (map, maxKeys, entry) => {
    if (typeof entry.turnId !== "string" || !entry.turnId) return;
    if (map.has(entry.turnId)) map.delete(entry.turnId);
    else if (map.size >= maxKeys) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(entry.turnId, entry);
  };

  const projectEarlyParams = (method, params) => {
    if ((method !== "item/started" && method !== "item/completed") || !isPlainObject(params?.item)) {
      return params;
    }
    const item = params.item;
    const projected = {
      ...(typeof item.id === "string" ? { id: item.id } : {}),
      ...(typeof item.type === "string" ? { type: item.type } : {}),
      ...(typeof item.phase === "string" || item.phase === null ? { phase: item.phase } : {}),
      ...(typeof item.status === "string" ? { status: item.status } : {}),
      ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
      ...(item.exit_code !== undefined ? { exit_code: item.exit_code } : {}),
      ...(typeof item.server === "string" ? { server: item.server } : {}),
      ...(typeof item.namespace === "string" ? { namespace: item.namespace } : {}),
      ...(typeof item.tool === "string" ? { tool: item.tool } : {}),
      ...(Number.isFinite(item.durationMs) ? { durationMs: item.durationMs } : {}),
      ...(item.success !== undefined ? { success: item.success } : {}),
      ...(typeof item.cwd === "string" ? { cwd: item.cwd.slice(0, 300) } : {}),
      ...(typeof item.query === "string" ? { query: item.query.slice(0, 300) } : {}),
      ...(typeof item.message === "string" ? { message: item.message.slice(0, 1_200) } : {}),
      ...(isPlainObject(item.error) && typeof item.error.message === "string"
        ? { error: { message: item.error.message.slice(0, 400) } }
        : {}),
    };
    if (typeof item.command === "string" || Array.isArray(item.command)) projected.command = item.command;
    if (item.type === "commandExecution") projected.testCount = reportedTestCount(item.aggregatedOutput);
    if (Array.isArray(item.changes)) projected.changes = item.changes.slice(0, 30);
    if (item.type === "reasoning") projected.summary = formatActivityDetail(item, "completed");
    if (typeof item.text === "string") {
      if (item.type !== "agentMessage") projected.text = item.text.slice(0, 400);
      else if (item.phase === "commentary") projected.text = formatActivityDetail(item, "started");
      else projected.text = item.text;
    }
    return {
      threadId: params.threadId,
      turnId: params.turnId,
      item: projected,
    };
  };

  const pushEarlyActivity = (entry) => {
    if (earlyActivityNotifications.length >= MAX_EARLY_NOTIFICATIONS) return;
    const projectedParams = projectEarlyParams(entry.method, entry.params);
    const estBytes = Buffer.byteLength(JSON.stringify(projectedParams), "utf8");
    if (earlyActivityBytes + estBytes > MAX_EARLY_BUFFER_BYTES) return;
    earlyActivityBytes += estBytes;
    earlyActivityNotifications.push({ ...entry, params: projectedParams });
  };

  const pushEarlyAnswer = (entry) => {
    if (typeof entry.turnId !== "string" || !entry.turnId) return;
    let list = earlyAnswersByTurnId.get(entry.turnId);
    if (!list) {
      if (earlyAnswersByTurnId.size >= 32) {
        const oldest = earlyAnswersByTurnId.keys().next().value;
        if (oldest !== undefined) earlyAnswersByTurnId.delete(oldest);
      }
      list = [];
      earlyAnswersByTurnId.set(entry.turnId, list);
    }
    if (list.length >= 64) list.shift();
    list.push(entry);
  };

  const recordUnattended = (requestLabel, decision, reason) => {
    diagnostic = `Codex unattended decision (${requestLabel} -> ${decision}): ${reason}`;
    emitDiagnostic({ type: "unattended-decision", request: requestLabel, decision, reason });
  };

  const handleServerRequest = (id, method, params) => {
    try {
      let result;
      switch (method) {
        case "item/commandExecution/requestApproval":
        case "execCommandApproval": {
          const decision = unattendedDecision(params);
          recordUnattended("command approval", decision, "unattended subagent does not grant interactive approval");
          result = { decision };
          break;
        }
        case "item/fileChange/requestApproval":
        case "applyPatchApproval": {
          const decision = unattendedDecision(params);
          recordUnattended("file approval", decision, "unattended subagent does not grant interactive approval");
          result = { decision };
          break;
        }
        case "item/permissions/requestApproval": {
          recordUnattended("permission grant", "denied", "unattended subagent grants no additional turn permissions");
          result = { permissions: {}, scope: "turn" };
          break;
        }
        case "item/tool/requestUserInput": {
          recordUnattended("user input", "empty response", "unattended subagent does not collect interactive answers");
          result = { answers: {} };
          break;
        }
        case "mcpServer/elicitation/request": {
          recordUnattended("MCP elicitation", "declined", "unattended subagent does not collect interactive MCP input");
          result = { action: "decline", content: null, _meta: null };
          break;
        }
        default: {
          writeErrorResponse(id, -32601, `codex-subagent: unsupported app-server request ${JSON.stringify(method)}`);
          return;
        }
      }
      writeFrame({ jsonrpc: "2.0", id, result });
    } catch (error) {
      writeErrorResponse(id, -32603, toError(error).message);
      fail(error);
    }
  };

  const computeTurnTokenUsage = () => {
    if (!latestTokenUsage) return null;
    const total = latestTokenUsage.total;
    const last = latestTokenUsage.last;
    const modelContextWindow = latestTokenUsage.modelContextWindow ?? null;
    if (!total && !last) return null;

    let turnBreakdown = total ?? last;
    if (total && baselineTotalTokens) {
      const diffIn = total.inputTokens - baselineTotalTokens.inputTokens;
      const diffOut = total.outputTokens - baselineTotalTokens.outputTokens;
      if (diffIn >= 0 && diffOut >= 0) {
        turnBreakdown = {
          totalTokens: Math.max(0, total.totalTokens - baselineTotalTokens.totalTokens),
          inputTokens: diffIn,
          cachedInputTokens: Math.max(0, total.cachedInputTokens - baselineTotalTokens.cachedInputTokens),
          cacheWriteInputTokens: Math.max(
            0,
            total.cacheWriteInputTokens - baselineTotalTokens.cacheWriteInputTokens
          ),
          outputTokens: diffOut,
          reasoningOutputTokens: Math.max(
            0,
            total.reasoningOutputTokens - baselineTotalTokens.reasoningOutputTokens
          ),
        };
      }
    }

    return {
      input_tokens: turnBreakdown.inputTokens,
      cached_input_tokens: turnBreakdown.cachedInputTokens,
      cache_write_input_tokens: turnBreakdown.cacheWriteInputTokens,
      output_tokens: turnBreakdown.outputTokens,
      reasoning_output_tokens: turnBreakdown.reasoningOutputTokens,
      total_tokens: turnBreakdown.totalTokens,
      context_used: last?.totalTokens ?? turnBreakdown.totalTokens,
      context_window: modelContextWindow,
    };
  };

  const handleNotification = (method, params, order) => {
    if (method === "thread/tokenUsage/updated") {
      if (activeThreadId === undefined || params.threadId !== activeThreadId) return;
      if (typeof params.turnId === "string" && completedTurnIds.has(params.turnId)) return;
      if (activeTurnId === undefined && turnCompletion !== undefined) {
        if (typeof params.turnId === "string" && params.turnId.length > 0) {
          pushBoundedTurnMap(earlyTelemetryByTurnId, 64, {
            method,
            params,
            turnId: params.turnId,
            order: order ?? nextOrder(),
          });
        }
        return;
      }
      if (params.turnId !== undefined && activeTurnId !== undefined && params.turnId !== activeTurnId) return;
      const tu = isPlainObject(params.tokenUsage) ? params.tokenUsage : undefined;
      if (!tu) return;
      const total = extractBreakdown(tu.total);
      const last = extractBreakdown(tu.last);
      const modelContextWindow =
        typeof tu.modelContextWindow === "number" && Number.isFinite(tu.modelContextWindow)
          ? tu.modelContextWindow
          : null;
      latestTokenUsage = { total, last, modelContextWindow };
      touchTurnActivity("tokenUsage");
      emitDiagnostic({
        type: "tokenUsage",
        threadId: activeThreadId,
        turnId: activeTurnId ?? null,
        usage: computeTurnTokenUsage(),
      });
      return;
    }

    if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/summaryPartAdded") {
      if (activeThreadId === undefined || params.threadId !== activeThreadId || turnCompletion === undefined) return;
      const id = params.turnId;
      if (typeof id !== "string" || !id || completedTurnIds.has(id)) return;
      if (activeTurnId === undefined) {
        pushEarlyActivity({ method, params, turnId: id, order: order ?? nextOrder() });
        return;
      }
      if (id !== activeTurnId) return;

      const itemId = params.itemId || "_default";
      let buf = reasoningSummaryBuffers.get(itemId) ?? "";
      if (method === "item/reasoning/summaryTextDelta" && typeof params.delta === "string") {
        buf += params.delta;
      } else if (method === "item/reasoning/summaryPartAdded" && buf && !buf.endsWith("\n\n")) {
        buf += "\n\n";
      }
      reasoningSummaryBuffers.set(itemId, buf);
      touchTurnActivity("thinking");
      const nowMono = performance.now();
      const text = buf.trim().slice(-1_200);
      if (text) {
        pendingSummary = { type: "reasoningSummary", threadId: activeThreadId, turnId: activeTurnId ?? id, itemId, text };
        const delay = SUMMARY_THROTTLE_MS - (nowMono - lastSummaryEmitMono);
        if (!lastSummaryEmitMono || delay <= 0) emitPendingSummary();
        else if (!summaryEmitTimer) {
          summaryEmitTimer = setTimeout(emitPendingSummary, Math.ceil(delay));
          summaryEmitTimer.unref();
        }
      }
      return;
    }

    const heartbeatPhase = HEARTBEAT_PHASE_BY_METHOD[method];
    if (heartbeatPhase !== undefined) {
      if (activeThreadId === undefined || params.threadId !== activeThreadId) return;
      const id = typeof params.turnId === "string" && params.turnId.length > 0 ? params.turnId : undefined;
      if (id === undefined || completedTurnIds.has(id)) return;
      if (activeTurnId === undefined && turnCompletion === undefined) return;
      if (activeTurnId !== undefined && id !== activeTurnId) return;
      touchTurnActivity(heartbeatPhase);
      const nowMono = performance.now();
      const prevMono = lastHeartbeatByPhase.get(heartbeatPhase) ?? -Infinity;
      if (nowMono - prevMono >= HEARTBEAT_THROTTLE_MS) {
        lastHeartbeatByPhase.set(heartbeatPhase, nowMono);
        emitDiagnostic({
          type: "heartbeat",
          phase: heartbeatPhase,
          threadId: activeThreadId,
          turnId: activeTurnId ?? id,
        });
      }
      return;
    }

    if (method === "turn/plan/updated") {
      if (activeThreadId === undefined || params.threadId !== activeThreadId) return;
      const id = typeof params.turnId === "string" && params.turnId.length > 0 ? params.turnId : undefined;
      if (id !== undefined && completedTurnIds.has(id)) return;
      if (activeTurnId === undefined && turnCompletion !== undefined) {
        if (id !== undefined) {
          pushBoundedTurnMap(earlyPlanByTurnId, 32, { method, params, turnId: id, order: order ?? nextOrder() });
        }
        return;
      }
      if (id !== undefined && activeTurnId !== undefined && id !== activeTurnId) return;
      touchTurnActivity("planning");
      const steps = (Array.isArray(params.plan) ? params.plan : []).slice(0, 20).map((step) => ({
        step: String(step?.step ?? "").slice(0, 120),
        status: String(step?.status ?? "pending"),
      }));
      emitDiagnostic({
        type: "planUpdated",
        threadId: activeThreadId,
        turnId: activeTurnId ?? id ?? null,
        explanation: typeof params.explanation === "string" ? params.explanation.slice(0, 200) : null,
        steps,
      });
      return;
    }

    if (method === "turn/diff/updated") {
      if (activeThreadId === undefined || params.threadId !== activeThreadId) return;
      const id = typeof params.turnId === "string" && params.turnId.length > 0 ? params.turnId : undefined;
      if (id !== undefined && completedTurnIds.has(id)) return;
      if (activeTurnId === undefined && turnCompletion !== undefined) {
        if (id !== undefined) {
          pushBoundedTurnMap(earlyDiffByTurnId, 32, { method, params, turnId: id, order: order ?? nextOrder() });
        }
        return;
      }
      if (id !== undefined && activeTurnId !== undefined && id !== activeTurnId) return;
      touchTurnActivity("editing");
      const files = extractDiffFiles(params.diff);
      emitDiagnostic({
        type: "diffUpdated",
        threadId: activeThreadId,
        turnId: activeTurnId ?? id ?? null,
        filesChangedCount: files.length,
        files: files.slice(0, 20),
      });
      return;
    }

    if (method === "thread/compacted") {
      if (activeThreadId === undefined || params.threadId !== activeThreadId) return;
      const id = typeof params.turnId === "string" && params.turnId.length > 0 ? params.turnId : undefined;
      if (id === undefined || completedTurnIds.has(id)) return;
      if (activeTurnId === undefined) {
        if (turnCompletion !== undefined) {
          pushEarlyActivity({ method, params, turnId: id, order: order ?? nextOrder() });
        }
        return;
      }
      if (id !== activeTurnId) return;
      compactedObserved = true;
      touchTurnActivity("compacting");
      emitDiagnostic({ type: "compacted", threadId: activeThreadId, turnId: activeTurnId });
      return;
    }

    if (method === "error") {
      if ((params.threadId && params.threadId !== activeThreadId) ||
          (params.turnId && (completedTurnIds.has(params.turnId) || (activeTurnId && params.turnId !== activeTurnId)))) return;
      const message = params.error?.message ?? params.message;
      if (typeof message === "string" && !message.includes("unrecognized configuration setting")) {
        turnErrors.push(message);
        emitDiagnostic({
          type: "error",
          threadId: activeThreadId ?? null,
          turnId: activeTurnId ?? null,
          message: message.slice(0, 800),
          willRetry: params.willRetry === true,
        });
      }
      return;
    }

    if (method === "turn/started") {
      if (params.threadId !== activeThreadId) return;
      const turn = isPlainObject(params.turn) ? params.turn : undefined;
      const id = typeof turn?.id === "string" && turn.id ? turn.id : undefined;
      if (!id || completedTurnIds.has(id)) return;
      if (turnCompletion !== undefined && activeTurnId === undefined) {
        if (compactMode) {
          commitTurnId(id);
          return;
        }
        pendingTurnId = id;
        pushEarlyActivity({ method, params, turnId: id, order: order ?? nextOrder() });
        return;
      }
      if (id === activeTurnId && turnStartedEmittedForTurnId !== id) {
        turnStartedEmittedForTurnId = id;
        touchTurnActivity("started");
        emitDiagnostic({ type: "turnStarted", threadId: activeThreadId, turnId: id });
      }
      return;
    }

    if (method === "item/started") {
      if (params.threadId !== activeThreadId) return;
      const id = typeof params.turnId === "string" ? params.turnId : undefined;
      if (!id || completedTurnIds.has(id)) return;
      if (activeTurnId === undefined) {
        if (turnCompletion !== undefined) {
          pushEarlyActivity({ method, params, turnId: id, order: order ?? nextOrder() });
        }
        return;
      }
      if (id !== activeTurnId) return;
      const item = isPlainObject(params.item) ? params.item : undefined;
      const kind = extractActivityKind(item);
      touchTurnActivity(kind ?? "activity");
      if (kind !== null && typeof item?.id === "string" && item.id.length > 0) {
        const detail = formatActivityDetail(item, "started");
        emitDiagnostic({
          type: "activity",
          threadId: activeThreadId,
          turnId: activeTurnId,
          itemId: item.id,
          kind,
          phase: "started",
          ...(detail ? { detail } : {}),
        });
      }
      return;
    }

    if (method === "item/completed") {
      if (params.threadId !== activeThreadId) return;
      const id = typeof params.turnId === "string" ? params.turnId : undefined;
      if (!id || completedTurnIds.has(id)) return;
      if (activeTurnId === undefined) {
        if (turnCompletion !== undefined) {
          const item = isPlainObject(params.item) ? params.item : undefined;
          const isImportant =
            item?.type === "agentMessage" ||
            item?.type === "reasoning" ||
            item?.type === "contextCompaction" ||
            ((item?.type === "commandExecution" || item?.type === "fileChange") && item?.status === "declined");
          const entry = { method, params, turnId: id, order: order ?? nextOrder() };
          if (isImportant) pushEarlyAnswer({ ...entry, params: projectEarlyParams(method, params) });
          else pushEarlyActivity(entry);
        }
        return;
      }
      if (id !== activeTurnId) return;
      const item = isPlainObject(params.item) ? params.item : undefined;
      if (!item) return;
      const kind = extractActivityKind(item);
      touchTurnActivity(kind ?? "activity");
      if (kind !== null && typeof item.id === "string" && item.id.length > 0) {
        if (isCountedActionKind(kind)) {
          actionCount += 1;
          commandHealth.observe(item);
        }
        let detail = formatActivityDetail(item, "completed");
        if (item.type === "reasoning") {
          detail ||= reasoningSummaryBuffers.get(item.id)?.trim().slice(0, 1_200);
          reasoningSummaryBuffers.delete(item.id);
          if (pendingSummary?.itemId === item.id) cancelPendingSummary();
        }
        emitDiagnostic({
          type: "activity",
          threadId: activeThreadId,
          turnId: activeTurnId,
          itemId: item.id,
          kind,
          phase: "completed",
          ...(kind === "commandExecution" ? {
            diagnostic: failureDiagnostic(item),
            commandResult: {
              command: item.command ?? "",
              testCount: item.testCount ?? reportedTestCount(item.aggregatedOutput),
              outcome: item.status === "failed" && (item.exitCode ?? item.exit_code) === 0 ? "failed" : item.status && !["completed", "failed"].includes(item.status) ? item.status :
                (item.exitCode ?? item.exit_code) != null ? `exit=${item.exitCode ?? item.exit_code}` : "unknown",
            },
          } : {}),
          ...(typeof item.cwd === "string" && item.cwd ? { itemCwd: item.cwd } : {}),
          ...(detail ? { detail } : {}),
        });
      }
      if (item.type === "contextCompaction") {
        compactedObserved = true;
        emitDiagnostic({ type: "compacted", threadId: activeThreadId, turnId: activeTurnId });
        return;
      }
      if (item.type === "error" && typeof item.message === "string") {
        if (!item.message.includes("unrecognized configuration setting")) {
          turnErrors.push(item.message);
          emitDiagnostic({
            type: "error",
            threadId: activeThreadId,
            turnId: activeTurnId,
            message: item.message.slice(0, 800),
          });
        }
        return;
      }
      if (item.type === "agentMessage" && typeof item.text === "string") {
        if (item.phase === "final_answer") lastFinalAnswer = item.text;
        else if (item.phase === "partial_answer") lastPartialAnswer = item.text;
        else if (item.phase === null || item.phase === undefined) lastUnphasedAnswer = item.text;
      }
      return;
    }

    if (method === "turn/completed") {
      if (params.threadId !== activeThreadId) return;
      const turn = isPlainObject(params.turn) ? params.turn : undefined;
      const id = typeof turn?.id === "string" && turn.id ? turn.id : undefined;
      if (!id || completedTurnIds.has(id) || turnCompletion === undefined) return;
      if (activeTurnId === undefined) {
        if (compactMode) {
          commitTurnId(id);
        } else {
          pendingTurnId = id;
          if (!earlyTurnCompletions.has(id)) {
            earlyTurnCompletions.set(id, { params, order: order ?? nextOrder() });
          }
          return;
        }
      }
      if (id !== activeTurnId) return;
      completedTurnIds.add(id);
      if (completedTurnIds.size > MAX_COMPLETED_TURNS) completedTurnIds.delete(completedTurnIds.values().next().value);
      terminalObserved = true;
      reasoningSummaryBuffers.clear();
      cancelPendingSummary();
      const completion = turnCompletion;
      turnCompletion = undefined;
      completion.resolve({ params, order: order ?? nextOrder() });
    }
  };

  const commitTurnId = (id) => {
    activeTurnId = id;
    if (turnStartedEmittedForTurnId !== id) {
      turnStartedEmittedForTurnId = id;
      emitDiagnostic({ type: "turnStarted", threadId: activeThreadId, turnId: id });
    }
    const toReplay = [];
    for (const entry of earlyActivityNotifications.splice(0)) {
      if (entry.turnId === id && entry.method !== "turn/started") toReplay.push(entry);
    }
    earlyActivityBytes = 0;
    for (const entry of earlyAnswersByTurnId.get(id) ?? []) toReplay.push(entry);
    earlyAnswersByTurnId.clear();
    const earlyTelemetry = earlyTelemetryByTurnId.get(id);
    earlyTelemetryByTurnId.clear();
    if (earlyTelemetry) toReplay.push(earlyTelemetry);
    const earlyPlan = earlyPlanByTurnId.get(id);
    earlyPlanByTurnId.clear();
    if (earlyPlan) toReplay.push(earlyPlan);
    const earlyDiff = earlyDiffByTurnId.get(id);
    earlyDiffByTurnId.clear();
    if (earlyDiff) toReplay.push(earlyDiff);

    toReplay.sort((a, b) => a.order - b.order);
    for (const entry of toReplay) {
      handleNotification(entry.method, entry.params, entry.order);
    }
    const earlyCompletion = earlyTurnCompletions.get(id);
    earlyTurnCompletions.clear();
    if (earlyCompletion) {
      handleNotification("turn/completed", earlyCompletion.params, earlyCompletion.order);
    }
  };

  const handleLine = (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!isPlainObject(message)) return;
    const { id, method } = message;

    if ((typeof id === "string" || typeof id === "number") && typeof method === "string") {
      handleServerRequest(id, method, isPlainObject(message.params) ? message.params : {});
      return;
    }

    if (typeof id === "string" || typeof id === "number") {
      const waiter = pending.get(id);
      if (!waiter) return;
      pending.delete(id);
      waiter.cleanup();
      if (waiter.deadlineAt !== undefined && Date.now() >= waiter.deadlineAt) {
        waiter.reject(waiter.timeoutError());
      } else if (isPlainObject(message.error)) {
        waiter.reject(
          new CodexRpcError(
            typeof message.error.code === "number" ? message.error.code : undefined,
            typeof message.error.message === "string" ? message.error.message : "JSON-RPC error",
            message.error.data,
            waiter.method
          )
        );
      } else {
        waiter.resolve(message.result);
      }
      return;
    }

    if (typeof method === "string") {
      try {
        handleNotification(method, isPlainObject(message.params) ? message.params : {});
      } catch (error) {
        fail(toError(error));
      }
    }
  };

  const drainLines = () => {
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl < 0) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      if (Buffer.byteLength(line, "utf8") > maxFrameBytes) {
        fail(new CodexRpcError("FRAME_TOO_LARGE", `JSON-RPC frame exceeded ${maxFrameBytes} bytes`));
        return;
      }
      handleLine(line);
      if (fatalError) return;
    }
    if (Buffer.byteLength(buffer, "utf8") > maxFrameBytes) {
      fail(new CodexRpcError("FRAME_TOO_LARGE", `Incomplete JSON-RPC frame exceeded ${maxFrameBytes} bytes`));
    }
  };

  const onData = (chunk) => {
    if (closed || fatalError) return;
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    drainLines();
  };

  const onStdoutEnd = () => {
    inputEnded = true;
    buffer += decoder.end();
    drainLines();
    fail(new Error("codex-subagent: app-server protocol stream closed"));
  };

  const onStreamError = (err) => fail(toError(err));
  const onWireAbort = () => fail(abortError(wireSignal));

  const ensureStarted = () => {
    if (started) return;
    started = true;
    stdout.on("data", onData);
    stdout.on("end", onStdoutEnd);
    stdout.on("error", onStreamError);
    stdin.on("error", onStreamError);
    if (wireSignal) {
      if (wireSignal.aborted) onWireAbort();
      else wireSignal.addEventListener("abort", onWireAbort, { once: true });
    }
  };

  const request = (method, params, options = {}) => {
    ensureStarted();
    if (closed) return Promise.reject(new Error("codex-subagent: wire is closed"));
    if (fatalError) return Promise.reject(fatalError);
    const callSignal = options.signal && typeof options.signal.addEventListener === "function" ? options.signal : undefined;
    if (callSignal?.aborted) return Promise.reject(abortError(callSignal));

    const startedAt = Date.now();
    const deadlineAt = resolveCodexDeadline(options.deadlineAt, options.timeoutMs ?? requestTimeoutMs, startedAt);
    const timeoutMs = deadlineAt === undefined ? Infinity : deadlineAt - startedAt;
    const timeoutError = () => new CodexRpcError(
      "ETIMEDOUT", `app-server request "${method}" timed out after ${Math.max(0, timeoutMs)}ms`,
      options.idleDeadlineAt === deadlineAt && deadlineAt !== undefined ? { reason: "idle" } : undefined,
      method
    );
    if (timeoutMs <= 0) return Promise.reject(timeoutError());
    const id = `req_${++reqSeq}_${randomUUID().slice(0, 8)}`;

    return new Promise((resolve, reject) => {
      let timer;
      let onAbort;
      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (callSignal && onAbort) {
          callSignal.removeEventListener("abort", onAbort);
          onAbort = undefined;
        }
      };

      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          cleanup();
          reject(timeoutError());
        }, Math.min(timeoutMs, MAX_TIMER_MS));
        timer.unref?.();
      }

      if (callSignal) {
        onAbort = () => {
          if (!pending.has(id)) return;
          pending.delete(id);
          cleanup();
          reject(abortError(callSignal));
        };
        callSignal.addEventListener("abort", onAbort, { once: true });
      }

      pending.set(id, { method, resolve, reject, cleanup, deadlineAt, timeoutError });
      try {
        writeFrame({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        pending.delete(id);
        cleanup();
        reject(toError(error));
      }
    });
  };

  const resetTurnState = (threadId, isCompact = false) => {
    // Capture previous cumulative total on warm worker so this turn reports accurate per-turn usage
    baselineTotalTokens = latestTokenUsage?.total ? { ...latestTokenUsage.total } : null;
    activeThreadId = threadId;
    activeTurnId = undefined;
    pendingTurnId = undefined;
    compactMode = isCompact;
    compactedObserved = false;
    terminalObserved = false;
    earlyActivityNotifications = [];
    earlyActivityBytes = 0;
    earlyTelemetryByTurnId.clear();
    earlyPlanByTurnId.clear();
    earlyDiffByTurnId.clear();
    earlyAnswersByTurnId.clear();
    earlyTurnCompletions.clear();
    lastHeartbeatByPhase.clear();
    reasoningSummaryBuffers.clear();
    cancelPendingSummary();
    lastSummaryEmitMono = 0;
    turnStartedEmittedForTurnId = undefined;
    lastFinalAnswer = undefined;
    lastPartialAnswer = undefined;
    lastUnphasedAnswer = undefined;
    actionCount = 0;
    commandHealth = createCommandHealth();
    turnErrors = [];
    diagnostic = undefined;
    observationOrder = 0;
    failure = undefined;
    lastTurnPhase = "starting";
  };

  const collectFinalMessage = (terminalTurn) => {
    const direct = lastFinalAnswer ?? lastPartialAnswer ?? lastUnphasedAnswer;
    if (typeof direct === "string" && direct.trim().length > 0) return direct;
    // Fallback: inspect turn.items if agentMessage was only returned in turn/completed summary
    const items = Array.isArray(terminalTurn?.items) ? terminalTurn.items : [];
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const it = items[i];
      if (it?.type === "agentMessage" && it.phase !== "commentary" && typeof it.text === "string" && it.text.trim().length > 0) {
        return it.text;
      }
    }
    return direct ?? "";
  };

  const turnStartOptions = (signal, turnDeadline, idleTimeoutMs, startedAt) => ({
    signal,
    deadlineAt: resolveCodexDeadline(turnDeadline, idleTimeoutMs, startedAt),
    idleDeadlineAt: resolveCodexDeadline(undefined, idleTimeoutMs, startedAt),
  });

  const awaitTurnCompletion = async (
    completion,
    { signal: rawSignal, turnDeadline, turnTimeoutMs, idleTimeoutMs, initialIdleElapsedMs = 0, timeoutMessage, getDeadline }
  ) => {
    const turnSignal = rawSignal && typeof rawSignal.addEventListener === "function" ? rawSignal : undefined;
    const races = [completion.promise];
    let onTurnAbort;
    let hardTimer;
    let idleTimer;
    let settled = false;

    const triggerTimeout = (rej, message, data) => {
      if (settled) return;
      settled = true;
      const err = new CodexRpcError("ETIMEDOUT", message, data, "turn/completed");
      const interruptTurnId = activeTurnId ?? pendingTurnId;
      if (activeThreadId && interruptTurnId && !closed && !fatalError) {
        void request("turn/interrupt", { threadId: activeThreadId, turnId: interruptTurnId }, { timeoutMs: 2000 }).catch(() => {});
      }
      rej(err);
    };

    if (turnSignal) {
      races.push(
        new Promise((_res, rej) => {
          onTurnAbort = () => rej(abortError(turnSignal));
          if (turnSignal.aborted) onTurnAbort();
          else turnSignal.addEventListener("abort", onTurnAbort, { once: true });
        })
      );
    }
    if (turnDeadline !== undefined) {
      const remainingMs = turnDeadline - Date.now();
      races.push(
        new Promise((_res, rej) => {
          const onTimeout = () => {
            const effective = getDeadline?.() ?? turnDeadline;
            const left = effective - Date.now();
            if (left > 0 && !settled) {
              hardTimer = setTimeout(onTimeout, Math.min(left, MAX_TIMER_MS));
              hardTimer.unref?.();
              return;
            }
            turnTimeoutMs += effective - turnDeadline;
            triggerTimeout(
              rej,
              timeoutMessage ?? `Codex turn exceeded hard limit of ${turnTimeoutMs}ms`,
              { reason: "hard", turnTimeoutMs }
            );
          };
          if (remainingMs <= 0) onTimeout();
          else {
            hardTimer = setTimeout(onTimeout, Math.min(remainingMs, MAX_TIMER_MS));
            hardTimer.unref?.();
          }
        })
      );
    }
    const validIdleMs =
      Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0 ? idleTimeoutMs : undefined;
    if (validIdleMs !== undefined) {
      races.push(
        new Promise((_res, rej) => {
          const armIdleTimer = (elapsedMs = 0) => {
            if (settled) return;
            if (idleTimer !== undefined) clearTimeout(idleTimer);
            const hardRem = turnDeadline !== undefined ? turnDeadline - Date.now() : Infinity;
            if (!getDeadline && hardRem <= 0) return;
            const remainingIdle = Math.max(1, validIdleMs - elapsedMs);
            if (!getDeadline && remainingIdle >= hardRem) return;
            idleTimer = setTimeout(() => {
              triggerTimeout(
                rej,
                `Codex turn timed out after ${validIdleMs}ms without progress (last phase: ${lastTurnPhase})`,
                { reason: "idle", idleTimeoutMs: validIdleMs, lastPhase: lastTurnPhase }
              );
            }, Math.min(remainingIdle, MAX_TIMER_MS));
            idleTimer.unref?.();
          };
          activeTurnActivityHook = () => armIdleTimer(0);
          armIdleTimer(Math.max(0, initialIdleElapsedMs));
        })
      );
    }
    try {
      return await Promise.race(races);
    } catch (error) {
      if (turnCompletion === completion) turnCompletion = undefined;
      failure =
        error instanceof CodexRpcError && error.code === "ETIMEDOUT"
          ? { stage: "turn", category: "timeout", reason: error.data?.reason ?? "hard" }
          : { stage: "turn", category: "unknown" };
      throw error;
    } finally {
      settled = true;
      activeTurnActivityHook = undefined;
      if (onTurnAbort && turnSignal) turnSignal.removeEventListener("abort", onTurnAbort);
      if (hardTimer !== undefined) clearTimeout(hardTimer);
      if (idleTimer !== undefined) clearTimeout(idleTimer);
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    stdout.off("data", onData);
    stdout.off("end", onStdoutEnd);
    stdout.off("error", onStreamError);
    stdin.off("error", onStreamError);
    if (wireSignal) wireSignal.removeEventListener("abort", onWireAbort);
    fail(new Error("codex-subagent: wire closed"));
  };

  return {
    async initialize(options = {}) {
      ensureStarted();
      const params = options.params ?? {
        clientInfo: {
          name: "subagent-hub",
          title: "Subagent Hub (Local Qwen4 + Codex Plus/Relay)",
          version: HUB_VERSION,
        },
        capabilities: {
          experimentalApi: false,
        },
      };
      const result = requireObject(await request("initialize", params, options), "initialize response");
      writeFrame({ jsonrpc: "2.0", method: "initialized" });
      return result;
    },

    async startThread(params, options = {}) {
      const res = requireObject(await request("thread/start", params, options), "thread/start response");
      const thread = requireObject(res.thread, "thread/start thread");
      const id = requireNonEmptyString(thread.id, "thread/start thread id");
      activeThreadId = id;
      latestTokenUsage = undefined;
      baselineTotalTokens = null;
      return res;
    },

    async readThread(threadId, options = {}) {
      const res = requireObject(
        await request("thread/read", { threadId, includeTurns: options.includeTurns ?? false }, options),
        "thread/read response"
      );
      requireObject(res.thread, "thread/read thread");
      return res;
    },

    async resumeThread(params, options = {}) {
      const cleanParams = { ...requireObject(params, "thread/resume params") };
      delete cleanParams.ephemeral;
      const res = requireObject(await request("thread/resume", cleanParams, options), "thread/resume response");
      const thread = requireObject(res.thread, "thread/resume thread");
      activeThreadId = requireNonEmptyString(thread.id, "thread/resume thread id");
      return res;
    },

    async forkThread(params, options = {}) {
      const cleanParams = { ...requireObject(params, "thread/fork params") };
      requireNonEmptyString(cleanParams.threadId, "thread/fork threadId");
      const res = requireObject(await request("thread/fork", cleanParams, options), "thread/fork response");
      const thread = requireObject(res.thread, "thread/fork thread");
      activeThreadId = requireNonEmptyString(thread.id, "thread/fork thread id");
      return res;
    },

    async startTurn(params, options = {}) {
      if (turnCompletion !== undefined) {
        throw new Error("codex-subagent: a turn is already active on this wire");
      }
      const turnParams = requireObject(params, "turn/start params");
      const threadId = requireNonEmptyString(turnParams.threadId ?? activeThreadId, "turn/start threadId");
      resetTurnState(threadId, false);

      const input = normalizeTurnInput(turnParams.input);
      const completion = Promise.withResolvers();
      turnCompletion = completion;
      completion.promise.catch(() => {});

      const idleTimeoutMs = Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs > 0 ? options.idleTimeoutMs : undefined;
      const turnStartedMono = Date.now();
      const turnDeadline = resolveCodexDeadline(options.deadlineAt, options.timeoutMs, turnStartedMono);
      const turnTimeoutMs = turnDeadline === undefined ? undefined : Math.max(0, turnDeadline - turnStartedMono);
      const rpcOptions = turnStartOptions(options.signal, turnDeadline, idleTimeoutMs, turnStartedMono);

      let earlyActivityDuringStart = false;
      try {
        const res = requireObject(
          await request("turn/start", { ...turnParams, threadId, input }, rpcOptions),
          "turn/start response"
        );
        const turn = requireObject(res.turn, "turn/start turn");
        const turnId = requireNonEmptyString(turn.id, "turn/start turn id");
        earlyActivityDuringStart =
          earlyActivityNotifications.some((e) => e.turnId === turnId) ||
          earlyTelemetryByTurnId.has(turnId) ||
          earlyPlanByTurnId.has(turnId) ||
          earlyDiffByTurnId.has(turnId);
        commitTurnId(turnId);
      } catch (error) {
        turnCompletion = undefined;
        earlyTurnCompletions.clear();
        throw error;
      }

      const initialIdleElapsedMs = earlyActivityDuringStart ? 0 : Date.now() - turnStartedMono;
      const completed = await awaitTurnCompletion(completion, {
        signal: options.signal,
        turnDeadline,
        turnTimeoutMs,
        idleTimeoutMs,
        initialIdleElapsedMs,
        getDeadline: options.getDeadline,
      });

      const terminal = requireObject(completed.params.turn, "turn/completed turn");
      const status = String(terminal.status ?? "unknown");
      const finalMessage = collectFinalMessage(terminal);
      const usage = computeTurnTokenUsage();

      if (status !== "completed") {
        const parsed = extractTurnFailureInfo(terminal);
        if (parsed.message) turnErrors.push(parsed.message);
        return {
          turnId: activeTurnId,
          status,
          stopReason: parsed.maxTokens ? "max-tokens" : status === "interrupted" ? "aborted" : "failed",
          finalMessage,
          actionCount,
          usage,
          errors: [...turnErrors],
          diagnostic,
          failure: parsed,
        };
      }

      const blocked = commandHealth.failure();
      if (blocked) turnErrors.push(blocked.message);
      return {
        turnId: activeTurnId,
        status: blocked ? "failed" : status,
        stopReason: blocked ? "failed" : "completed",
        ...(blocked ? { failure: blocked } : {}),
        finalMessage,
        actionCount,
        usage,
        errors: [...turnErrors],
        diagnostic,
      };
    },

    async steerTurn(params, options = {}) {
      const steerParams = requireObject(params, "turn/steer params");
      const threadId = requireNonEmptyString(steerParams.threadId ?? activeThreadId, "turn/steer threadId");
      const expectedTurnId = requireNonEmptyString(steerParams.expectedTurnId ?? activeTurnId, "turn/steer expectedTurnId");
      const input = normalizeTurnInput(steerParams.input);
      const res = requireObject(
        await request("turn/steer", { threadId, expectedTurnId, input }, options),
        "turn/steer response"
      );
      return {
        turnId: requireNonEmptyString(res.turnId ?? expectedTurnId, "turn/steer turnId"),
      };
    },

    async compactThread(threadId, options = {}) {
      if (turnCompletion !== undefined) {
        throw new Error("codex-subagent: a turn is already active on this wire");
      }
      const id = requireNonEmptyString(threadId ?? activeThreadId, "thread/compact/start threadId");
      resetTurnState(id, true);

      const completion = Promise.withResolvers();
      turnCompletion = completion;
      completion.promise.catch(() => {});

      const turnStartedAt = Date.now();
      const turnDeadline = resolveCodexDeadline(options.deadlineAt, options.timeoutMs, turnStartedAt);
      const turnTimeoutMs = turnDeadline === undefined ? undefined : Math.max(0, turnDeadline - turnStartedAt);

      try {
        try {
          const rpcOptions = turnStartOptions(options.signal, turnDeadline, options.idleTimeoutMs, turnStartedAt);
          requireObject(await request("thread/compact/start", { threadId: id }, rpcOptions), "thread/compact/start response");
        } catch (error) {
          turnCompletion = undefined;
          earlyTurnCompletions.clear();
          throw error;
        }
        const completed = await awaitTurnCompletion(completion, {
          signal: options.signal,
          turnDeadline,
          turnTimeoutMs,
          idleTimeoutMs: options.idleTimeoutMs,
          initialIdleElapsedMs: Date.now() - turnStartedAt,
          timeoutMessage: `Codex compaction timed out after ${turnTimeoutMs}ms`,
        });
        const terminal = requireObject(completed.params.turn, "turn/completed turn");
        const status = String(terminal.status ?? "unknown");
        return {
          turnId: activeTurnId ?? terminal.id,
          status,
          stopReason: status === "completed" ? "completed" : status === "interrupted" ? "aborted" : "failed",
          aborted: status === "interrupted",
          timedOut: false,
          compacted: compactedObserved || status === "completed",
          usage: computeTurnTokenUsage(),
          errors: [...turnErrors],
          diagnostic,
        };
      } finally {
        compactMode = false;
      }
    },

    async archiveThread(threadId, options = {}) {
      const id = requireNonEmptyString(threadId, "thread/archive threadId");
      return requireObject(await request("thread/archive", { threadId: id }, options), "thread/archive response");
    },

    async listModels(options = {}) {
      return requireObject(await request("model/list", {}, options), "model/list response");
    },

    async readAccount(options = {}) {
      return requireObject(
        await request("account/read", { refreshToken: Boolean(options.refreshToken) }, options),
        "account/read response"
      );
    },

    async readRateLimits(options = {}) {
      return requireObject(await request("account/rateLimits/read", {}, options), "account/rateLimits/read response");
    },

    async interrupt(threadId = activeThreadId, turnId = activeTurnId ?? pendingTurnId) {
      if (closed || fatalError || !threadId || !turnId) return;
      try {
        await request("turn/interrupt", { threadId, turnId }, { timeoutMs: 2000 });
      } catch {}
    },

    close,
    getThreadId: () => activeThreadId,
    getTurnId: () => activeTurnId,
    getActionCount: () => actionCount,
    getUsage: () => computeTurnTokenUsage(),
    getPartialMessage: () => lastFinalAnswer ?? lastPartialAnswer ?? lastUnphasedAnswer ?? "",
    endedBeforeTerminal: () => inputEnded && !terminalObserved,
    getFailure: () => failure,
  };
}
