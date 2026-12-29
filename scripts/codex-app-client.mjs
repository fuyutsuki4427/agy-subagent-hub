import { WINDOWS_COMMAND_GUIDANCE } from "./command-diagnostics.mjs";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_MODEL,
  DEFAULT_REASONING_EFFORT,
  buildLaunchFlags,
  postTurnCompactArgs,
  computeTelemetry,
  normalizeModel,
  normalizeReasoningEffort,
  resolveCodexExecutable,
  resolveSandboxCliEnv,
} from "./codex-runner.mjs";
import { createCodexWire, CodexRpcError, resolveCodexDeadline } from "./codex-wire.mjs";
import { resolveWorktreesRoot } from "./git-worktree.mjs";
import { assertUsableCwd, normalizeCwdKey } from "./local-path-guard.mjs";
import { probeStrataHealth, resolveStrataConfig } from "./local-strata.mjs";
import {
  ASTRA_RELAY_MODEL,
  ASTRA_SUBSCRIPTION_MODEL,
  DEFAULT_AUDIT_MODEL,
  DEFAULT_AUDIT_REASONING_EFFORT,
  DEFAULT_AUDIT_RELAY_MODEL,
  DEFAULT_RELAY_MODEL,
  DEFAULT_SUBSCRIPTION_MODEL,
  LUNA_RELAY_MODEL,
  inferChannelFromModelId,
  resolveRoutingConfig,
} from "./routing-policy.mjs";
import {
  DEFAULT_DISPOSE_GRACE_MS,
  DEFAULT_EOF_GRACE_MS,
  createStderrTailBuffer,
  disposeCodexChild,
  spawnSubprocess,
} from "./subprocess-utils.mjs";

export const ALLOWED_SANDBOXES = new Set(["read-only", "workspace-write"]);
import { HUB_VERSION } from "./version.mjs";

export const DEFAULT_WARM_IDLE_MS = 180_000;
const SESSION_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const SANDBOX_POLICY_TYPE_BY_MODE = Object.freeze({
  "read-only": "readOnly",
  "workspace-write": "workspaceWrite",
});

function resolveReasoningSummary(env = process.env) {
  const value = env.CODEX_REASONING_SUMMARY?.trim().toLowerCase();
  switch (value) {
    case "concise":
    case "detailed":
    case "none":
      return value;
    case "off":
    case "false":
      return "none";
    default:
      return "auto";
  }
}

export function validateSessionKey(key) {
  if (typeof key !== "string" || !SESSION_KEY_RE.test(key)) {
    throw new Error(
      `codex-subagent: sessionKey must be 1-128 characters matching ${SESSION_KEY_RE.source}`
    );
  }
  return key;
}

export function validateThreadId(threadId) {
  if (typeof threadId !== "string") {
    throw new Error("codex-subagent: threadId must be a string");
  }
  const clean = threadId.trim();
  if (!clean || /[\r\n\0\s]/.test(clean) || clean.startsWith("-")) {
    throw new Error(`codex-subagent: invalid threadId "${threadId}"`);
  }
  return clean;
}

function toSandboxPolicyObject(mode, cwd) {
  if (mode === "workspace-write") {
    return {
      type: "workspaceWrite",
      writableRoots: cwd ? [cwd] : [],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    };
  }
  return { type: "readOnly", networkAccess: false };
}

function matchesExpectedSandbox(actualSandbox, expectedMode) {
  const expectedType = SANDBOX_POLICY_TYPE_BY_MODE[expectedMode];
  if (typeof actualSandbox === "string") {
    return actualSandbox === expectedMode || actualSandbox === expectedType;
  }
  if (actualSandbox && typeof actualSandbox === "object" && typeof actualSandbox.type === "string") {
    return actualSandbox.type === expectedType || actualSandbox.type === expectedMode;
  }
  return false;
}

function isSameOrInsideDir(candidatePath, baseDir) {
  const candKey = normalizeCwdKey(candidatePath);
  const baseKey = normalizeCwdKey(baseDir);
  if (candKey === baseKey) return true;
  const sep = process.platform === "win32" ? "\\" : "/";
  return candKey.startsWith(baseKey + sep);
}

/**
 * Fail-closed verification that app-server honored requested approvalPolicy, sandbox, and model,
 * rejecting broadened writableRoots or networkAccess and returning an explicitly constrained policy.
 */
function assertConfirmedThreadConfig(res, { expectedSandbox, expectedModel, expectedCwd, stage }) {
  if (res.approvalPolicy !== undefined && res.approvalPolicy !== "never") {
    throw new Error(
      `codex-subagent: ${stage} returned unexpected approvalPolicy "${String(res.approvalPolicy)}" (expected "never")`
    );
  }
  if (res.sandbox !== undefined && !matchesExpectedSandbox(res.sandbox, expectedSandbox)) {
    throw new Error(
      `codex-subagent: ${stage} could not confirm requested "${expectedSandbox}" sandbox (got ${JSON.stringify(res.sandbox)})`
    );
  }
  if (res.sandbox && typeof res.sandbox === "object") {
    if (res.sandbox.networkAccess === true) {
      throw new Error(`codex-subagent: ${stage} returned unexpected networkAccess=true`);
    }
    if (
      expectedSandbox === "workspace-write" &&
      expectedCwd &&
      Array.isArray(res.sandbox.writableRoots) &&
      res.sandbox.writableRoots.length > 0
    ) {
      for (const root of res.sandbox.writableRoots) {
        if (typeof root !== "string" || !root.trim() || !isSameOrInsideDir(root, expectedCwd)) {
          throw new Error(
            `codex-subagent: ${stage} returned writableRoot "${String(root)}" outside expected cwd "${expectedCwd}"`
          );
        }
      }
    }
  }
  const returnedModel = typeof res.model === "string" && res.model.length > 0 ? res.model : null;
  if (expectedModel && returnedModel && returnedModel.toLowerCase() !== expectedModel.toLowerCase()) {
    throw new Error(
      `codex-subagent: ${stage} returned mismatched model "${returnedModel}" (expected "${expectedModel}")`
    );
  }
  return {
    confirmedModel: returnedModel ?? expectedModel ?? DEFAULT_MODEL,
    confirmedSandboxPolicy: toSandboxPolicyObject(expectedSandbox, expectedCwd),
  };
}

/**
 * Merge Magpie cache/reasoning telemetry with context-window utilization and >=80% warning.
 */
export function buildMergedTelemetry(usage) {
  if (!usage) return null;
  const base = computeTelemetry(usage);
  const used =
    typeof usage.context_used === "number" && Number.isFinite(usage.context_used)
      ? usage.context_used
      : typeof usage.total_tokens === "number" && Number.isFinite(usage.total_tokens)
        ? usage.total_tokens
        : null;
  const windowSize =
    typeof usage.context_window === "number" && Number.isFinite(usage.context_window) && usage.context_window > 0
      ? usage.context_window
      : null;

  let pct = null;
  let warning = null;
  if (used !== null && windowSize !== null) {
    const ratio = used / windowSize;
    pct = Math.floor(ratio * 1000 + 1e-9) / 10;
    if (ratio >= 0.8) {
      const pctText = Number.isInteger(pct) ? String(pct) : pct.toFixed(1);
      warning = `[CONTEXT_WARNING] Context window at ${pctText}% (${used}/${windowSize} tokens). Run action: "compact" or start a fresh ephemeral/sessionKey turn.`;
    }
  }
  return {
    ...base,
    context_used: used,
    context_window: windowSize,
    context_utilization_pct: pct,
    context_warning: warning,
  };
}

/**
 * Lightweight warm worker pool keeping initialized `app-server` children alive across
 * consecutive turns on the same persistent thread when config matches.
 */
export function createWarmPool({ idleMs = DEFAULT_WARM_IDLE_MS } = {}) {
  const entries = new Map(); // threadId -> { worker, signature, cwdKey, timer }
  const inFlightDisposals = new Set(); // { threadId, cwdKey, promise }
  let disposed = false;

  const isEnabled = () => !disposed && Number.isFinite(idleMs) && idleMs > 0;

  const trackDisposal = (threadId, cwdKey, worker) => {
    const record = { threadId, cwdKey, promise: null };
    const promise = Promise.resolve()
      .then(() => worker.disposeProcess())
      .catch(() => {})
      .finally(() => {
        inFlightDisposals.delete(record);
      });
    record.promise = promise;
    inFlightDisposals.add(record);
    return promise;
  };

  const evict = async (threadId) => {
    const entry = entries.get(threadId);
    if (entry) {
      entries.delete(threadId);
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      await trackDisposal(threadId, entry.cwdKey, entry.worker);
    }
    const pending = [...inFlightDisposals].filter((d) => d.threadId === threadId).map((d) => d.promise);
    if (pending.length > 0) await Promise.allSettled(pending);
  };

  const evictByCwdPrefix = async (dirPath) => {
    const baseKey = normalizeCwdKey(dirPath);
    const sep = process.platform === "win32" ? "\\" : "/";
    const matches = (cwdKey) => Boolean(cwdKey) && (cwdKey === baseKey || cwdKey.startsWith(baseKey + sep));
    const toEvict = [];
    for (const [tid, entry] of entries) {
      if (matches(entry.cwdKey)) toEvict.push(tid);
    }
    await Promise.allSettled(toEvict.map((tid) => evict(tid)));
    const pending = [...inFlightDisposals].filter((d) => matches(d.cwdKey)).map((d) => d.promise);
    if (pending.length > 0) await Promise.allSettled(pending);
  };

  const acquire = async (threadId, expectedSignature) => {
    if (!isEnabled()) return null;
    const entry = entries.get(threadId);
    if (!entry) return null;
    entries.delete(threadId);
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    if (entry.signature !== expectedSignature || entry.worker.hasExited()) {
      await trackDisposal(threadId, entry.cwdKey, entry.worker);
      return null;
    }
    return entry.worker;
  };

  const park = (threadId, worker, signature, cwdKey = null) => {
    if (!isEnabled() || worker.hasExited()) return false;
    const existing = entries.get(threadId);
    if (existing) {
      entries.delete(threadId);
      if (existing.timer !== undefined) clearTimeout(existing.timer);
      void trackDisposal(threadId, existing.cwdKey, existing.worker);
    }
    const timer = setTimeout(() => {
      void evict(threadId);
    }, idleMs);
    timer.unref?.();
    entries.set(threadId, { worker, signature, cwdKey, timer });
    return true;
  };

  const hasWarm = (threadId) => entries.has(threadId);

  const disposeAll = async () => {
    disposed = true;
    const all = [...entries.entries()];
    entries.clear();
    for (const [, entry] of all) {
      if (entry.timer !== undefined) clearTimeout(entry.timer);
    }
    await Promise.allSettled([
      ...all.map(([tid, entry]) => trackDisposal(tid, entry.cwdKey, entry.worker)),
      ...[...inFlightDisposals].map((d) => d.promise),
    ]);
  };

  return {
    isEnabled,
    isDisposed: () => disposed,
    acquire,
    park,
    evict,
    evictByCwdPrefix,
    hasWarm,
    size: () => entries.size,
    disposeAll,
  };
}

/**
 * Session registry mapping optional `sessionKey` <-> `threadId`,
 * guarding against concurrent turns, cwd mismatch, and conversation scope crossover,
 * with optional disk persistence hook and worktree metadata.
 */
export function createSessionRegistry({ initialRecords = [], onChange } = {}) {
  const byKey = new Map(); // sessionKey -> record
  const byThreadId = new Map(); // threadId -> record
  const activeThreads = new Set();
  const activeKeys = new Set();

  const normalizeRecord = (raw) => {
    if (!raw || typeof raw.threadId !== "string" || !raw.threadId.trim()) return null;
    return {
      sessionKey: typeof raw.sessionKey === "string" && raw.sessionKey ? raw.sessionKey : null,
      threadId: raw.threadId.trim(),
      cwd: typeof raw.cwd === "string" ? raw.cwd : "",
      model: raw.model ?? DEFAULT_MODEL,
      route: raw.route ?? inferChannelFromModelId(raw.model ?? DEFAULT_MODEL),
      requestedModel: raw.requestedModel ?? null,
      requestedRoute: raw.requestedRoute ?? null,
      dataPolicy: raw.dataPolicy ?? null,
      routeReason: raw.routeReason ?? null,
      sandbox: raw.sandbox ?? "read-only",
      lastUsedAt: raw.lastUsedAt ?? new Date().toISOString(),
      used: raw.used ?? null,
      contextWindow: raw.contextWindow ?? null,
      conversationId: raw.conversationId ?? null,
      worktreePath: raw.worktreePath ?? null,
      originRepoRoot: raw.originRepoRoot ?? null,
      originCwd: raw.originCwd ?? null,
      worktreeBase: raw.worktreeBase ?? null,
      worktreeCleaned: Boolean(raw.worktreeCleaned),
    };
  };

  const exportRecords = () => [...byThreadId.values()].map((rec) => ({ ...rec }));

  const replaceRecords = (records) => {
    byKey.clear();
    byThreadId.clear();
    for (const raw of Array.isArray(records) ? records : []) {
      const rec = normalizeRecord(raw);
      if (!rec) continue;
      byThreadId.set(rec.threadId, rec);
      if (rec.sessionKey) byKey.set(rec.sessionKey, rec);
    }
  };

  const notifyChange = () => {
    if (typeof onChange !== "function") return;
    onChange(exportRecords());
  };

  replaceRecords(initialRecords);

  const resolve = ({ sessionKey, threadId, cwd, conversationId }) => {
    const cwdNorm = cwd ? normalizeCwdKey(cwd) : null;
    const byK = sessionKey ? byKey.get(sessionKey) : undefined;
    const byT = threadId ? byThreadId.get(threadId) : undefined;

    if (byK && byT && byK.threadId !== byT.threadId) {
      throw new Error(
        `codex-subagent: sessionKey "${sessionKey}" points to thread ${byK.threadId}, which conflicts with threadId ${threadId}`
      );
    }
    const rec = byK ?? byT ?? null;
    if (rec && rec.conversationId && conversationId && rec.conversationId !== conversationId) {
      throw new Error(
        `codex-subagent: session "${rec.sessionKey ?? rec.threadId}" belongs to a different conversation`
      );
    }
    if (rec && cwdNorm) {
      const recCwdNorm = rec.cwd ? normalizeCwdKey(rec.cwd) : null;
      const wtNorm = rec.worktreePath ? normalizeCwdKey(rec.worktreePath) : null;
      const originRootNorm = rec.originRepoRoot ? normalizeCwdKey(rec.originRepoRoot) : null;
      const originCwdNorm = rec.originCwd ? normalizeCwdKey(rec.originCwd) : null;
      const matchesDirect = recCwdNorm && recCwdNorm === cwdNorm;
      const matchesWt = wtNorm && wtNorm === cwdNorm;
      const matchesOriginRoot = originRootNorm && originRootNorm === cwdNorm;
      const matchesOriginCwd = originCwdNorm && originCwdNorm === cwdNorm;
      if (!matchesDirect && !matchesWt && !matchesOriginRoot && !matchesOriginCwd) {
        throw new Error(
          `codex-subagent: session cwd mismatch (expected "${rec.originCwd ?? rec.cwd}", got "${cwd}")`
        );
      }
    }
    return rec;
  };

  const lock = ({ sessionKey, threadId }) => {
    if (sessionKey && activeKeys.has(sessionKey)) {
      throw new Error(`codex-subagent: sessionKey "${sessionKey}" already has an active run`);
    }
    if (threadId && activeThreads.has(threadId)) {
      throw new Error(`codex-subagent: thread "${threadId}" already has an active run`);
    }
    if (sessionKey) activeKeys.add(sessionKey);
    if (threadId) activeThreads.add(threadId);
    let released = false;
    return {
      bindThread(id) {
        if (released || !id) return;
        threadId = id;
        activeThreads.add(id);
      },
      release() {
        if (released) return;
        released = true;
        if (sessionKey) activeKeys.delete(sessionKey);
        if (threadId) activeThreads.delete(threadId);
      },
    };
  };

  const upsert = ({
    sessionKey,
    threadId,
    cwd,
    model,
    route,
    sandbox,
    used,
    contextWindow,
    conversationId,
    worktreePath,
    originRepoRoot,
    originCwd,
    worktreeBase,
    worktreeCleaned,
  }) => {
    const existing = byThreadId.get(threadId) ?? (sessionKey ? byKey.get(sessionKey) : undefined);
    const resolvedModel = model ?? existing?.model ?? DEFAULT_MODEL;
    const rec = {
      sessionKey: sessionKey ?? existing?.sessionKey ?? null,
      threadId,
      cwd: cwd ?? existing?.cwd ?? "",
      model: resolvedModel,
      route: route ?? existing?.route ?? inferChannelFromModelId(resolvedModel),
      sandbox: sandbox ?? existing?.sandbox ?? "read-only",
      lastUsedAt: new Date().toISOString(),
      used: used ?? existing?.used ?? null,
      contextWindow: contextWindow ?? existing?.contextWindow ?? null,
      conversationId: conversationId !== undefined ? conversationId : (existing?.conversationId ?? null),
      worktreePath: worktreePath !== undefined ? worktreePath : (existing?.worktreePath ?? null),
      originRepoRoot: originRepoRoot !== undefined ? originRepoRoot : (existing?.originRepoRoot ?? null),
      originCwd: originCwd !== undefined ? originCwd : (existing?.originCwd ?? null),
      worktreeBase: worktreeBase !== undefined ? worktreeBase : (existing?.worktreeBase ?? null),
      worktreeCleaned: worktreeCleaned !== undefined ? Boolean(worktreeCleaned) : Boolean(existing?.worktreeCleaned),
    };
    byThreadId.set(threadId, rec);
    if (rec.sessionKey) {
      byKey.set(rec.sessionKey, rec);
    }
    notifyChange();
    return rec;
  };

  const remove = ({ sessionKey, threadId }) => {
    const rec = (sessionKey ? byKey.get(sessionKey) : undefined) ?? (threadId ? byThreadId.get(threadId) : undefined);
    if (!rec) return null;
    byThreadId.delete(rec.threadId);
    if (rec.sessionKey) byKey.delete(rec.sessionKey);
    notifyChange();
    return rec;
  };

  const clearWorktreeByPath = (worktreePath) => {
    if (!worktreePath) return false;
    let changed = false;
    const targetNorm = normalizeCwdKey(worktreePath);
    for (const rec of byThreadId.values()) {
      if (rec.worktreePath && normalizeCwdKey(rec.worktreePath) === targetNorm) {
        rec.worktreePath = null;
        rec.worktreeCleaned = true;
        changed = true;
      }
    }
    if (changed) notifyChange();
    return changed;
  };

  const isActive = ({ sessionKey, threadId, worktreePath }) => {
    if (sessionKey && activeKeys.has(sessionKey)) return true;
    if (threadId && activeThreads.has(threadId)) return true;
    if (worktreePath) {
      const targetNorm = normalizeCwdKey(worktreePath);
      for (const rec of byThreadId.values()) {
        if (rec.worktreePath && normalizeCwdKey(rec.worktreePath) === targetNorm) {
          if (activeThreads.has(rec.threadId) || (rec.sessionKey && activeKeys.has(rec.sessionKey))) {
            return true;
          }
        }
      }
    }
    return false;
  };

  const list = (warmPool, { conversationId, includeAll = false } = {}) =>
    [...byThreadId.values()]
      .filter((rec) => {
        if (includeAll || !conversationId || !rec.conversationId) return true;
        return rec.conversationId === conversationId;
      })
      .map((rec) => ({
        ...rec,
        active: activeThreads.has(rec.threadId) || (rec.sessionKey ? activeKeys.has(rec.sessionKey) : false),
        warm: warmPool ? warmPool.hasWarm(rec.threadId) : false,
      }));

  return {
    resolve,
    lock,
    upsert,
    remove,
    clearWorktreeByPath,
    replaceRecords,
    isActive,
    exportRecords,
    list,
  };
}

function buildAppServerArgv(codexExe, { customArgv, extraConfigOverrides = [] } = {}) {
  if (Array.isArray(customArgv) && customArgv.length > 0) return customArgv;
  const { configOverrides, featureDisables } = buildLaunchFlags(DEFAULT_REASONING_EFFORT, {
    includeReasoningEffort: false,
  });
  const args = [codexExe, "app-server", "--stdio"];
  for (const cfg of configOverrides) {
    args.push("-c", cfg);
  }
  for (const extraCfg of Array.isArray(extraConfigOverrides) ? extraConfigOverrides : []) {
    if (typeof extraCfg === "string" && extraCfg.trim()) {
      args.push("-c", extraCfg.trim());
    }
  }
  for (const feat of featureDisables) {
    args.push("--disable", feat);
  }
  return args;
}

function spawnAppServerWorker({
  cwd,
  argv,
  spawnFn = spawnSubprocess,
  onDiagnostic,
  eofGraceMs = DEFAULT_EOF_GRACE_MS,
  disposeGraceMs = DEFAULT_DISPOSE_GRACE_MS,
  requestTimeoutMs,
  env = {},
}) {
  const { envPatch } = resolveSandboxCliEnv();
  const child = spawnFn({
    argv,
    cwd,
    graceMs: disposeGraceMs,
    env: { ...envPatch, ...env },
  });

  const stderrTail = createStderrTailBuffer();
  const onStderr = (chunk) => stderrTail.append(chunk);
  child.stderr?.on("data", onStderr);

  const diagnosticMux = { current: onDiagnostic };
  const wire = createCodexWire({
    stdin: child.stdin,
    stdout: child.stdout,
    requestTimeoutMs,
    onDiagnostic: (evt) => {
      if (typeof diagnosticMux.current === "function") {
        diagnosticMux.current(evt);
      }
    },
  });

  let processError = null;
  let exitOutcome = null;
  const exitSubscribers = new Set();
  const reportExit = (error) => {
    processError = error instanceof Error ? error : new Error(String(error));
    for (const notify of exitSubscribers) notify(processError);
    exitSubscribers.clear();
  };
  child.done.then(
    (outcome) => {
      exitOutcome = outcome;
      reportExit(new Error(
        `codex-subagent: app-server exited unexpectedly (code=${outcome?.exitCode}, signal=${outcome?.signal})`
      ));
    },
    reportExit
  );

  const runRpc = async (operation) => {
    const { promise, reject } = Promise.withResolvers();
    if (processError) reject(processError);
    else exitSubscribers.add(reject);
    try {
      return await Promise.race([operation, promise]);
    } finally {
      exitSubscribers.delete(reject);
    }
  };

  let disposalPromise;
  const disposeProcess = () => {
    disposalPromise ??= (async () => {
      try {
        return await disposeCodexChild(wire, child, { eofGraceMs, disposeGraceMs });
      } finally {
        diagnosticMux.current = undefined;
        child.stderr?.off("data", onStderr);
      }
    })();
    return disposalPromise;
  };

  return {
    child,
    wire,
    diagnosticMux,
    stderrTail,
    runRpc,
    hasExited: () => Boolean(processError),
    getExitOutcome: () => exitOutcome,
    disposeProcess,
  };
}

function resolveTurnDeadline(deadlineAt, timeoutMs, startedAt, fallbackMs) {
  // A job deadline already includes setup and earlier attempts. Only standalone
  // calls without a budget need the client's default timeout.
  if (!Number.isFinite(deadlineAt) && timeoutMs === undefined) return startedAt + fallbackMs;
  return resolveCodexDeadline(deadlineAt, timeoutMs, startedAt);
}

function assertCodexCallActive(signal, deadlineAt) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("codex-subagent: run cancelled");
  }
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
    throw new CodexRpcError("ETIMEDOUT", "Codex operation exceeded its deadline", { reason: "hard" });
  }
}

/**
 * Execute one Codex turn over `codex app-server --stdio`.
 * Returns a background-capable handle `{ id, result, steer, dispose }`.
 */
export async function startAppServerTurn({
  prompt,
  images = [],
  outputSchema,
  cwd = process.cwd(),
  sandbox = "read-only",
  model,
  reasoningEffort,
  ephemeral = true,
  resumeThreadId,
  timeoutMs,
  deadlineAt,
  idleTimeoutMs,
  signal,
  warmPool,
  onThreadKnown,
  onDiagnostic,
  spawnFn = spawnSubprocess,
  customArgv,
  extraConfigOverrides = [],
  access = null,
  cacheEnv,
  providerChannel = null,
  getDeadline,
  eofGraceMs = DEFAULT_EOF_GRACE_MS,
  disposeGraceMs = DEFAULT_DISPOSE_GRACE_MS,
  requestTimeoutMs,
}) {
  const startedAt = Date.now();
  const deadline = resolveTurnDeadline(deadlineAt, timeoutMs, startedAt, 600_000);
  if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("subagent-hub: prompt is required");
  }
  if (!ALLOWED_SANDBOXES.has(sandbox)) {
    throw new Error(`subagent-hub: unsupported sandbox "${sandbox}". Use read-only or workspace-write.`);
  }

  const canonicalCwd = assertUsableCwd(cwd, "cwd");
  const cwdKey = normalizeCwdKey(canonicalCwd);
  const resolvedModel = normalizeModel(model);
  const resolvedEffort = normalizeReasoningEffort(reasoningEffort);
  const resolvedSummary = providerChannel === "local" ? "none" : resolveReasoningSummary();
  const isResume = Boolean(resumeThreadId);
  const isEphemeral = isResume ? false : Boolean(ephemeral);
  const codexExe = customArgv ? customArgv[0] : resolveCodexExecutable();
  const argv = [
    ...buildAppServerArgv(codexExe, { customArgv, extraConfigOverrides }),
    ...postTurnCompactArgs(isEphemeral),
  ];
  assertCodexCallActive(signal, deadline);

  const warmSignature = JSON.stringify({
    cwdNorm: cwdKey,
    access,
    sandbox,
    model: resolvedModel,
    providerChannel: providerChannel || inferChannelFromModelId(resolvedModel),
    reasoningEffort: resolvedEffort,
    reasoningSummary: resolvedSummary,
  });

  let worker = null;
  let warmReused = false;
  let threadId = resumeThreadId ?? null;
  let confirmedModel = resolvedModel;
  let confirmedSandboxPolicy = toSandboxPolicyObject(sandbox, canonicalCwd);

  // Fast path: reuse warm worker for consecutive turns on the same persistent thread
  if (isResume && warmPool?.isEnabled?.() && threadId) {
    const candidate = await warmPool.acquire(threadId, warmSignature);
    if (candidate) {
      candidate.stderrTail.reset();
      candidate.diagnosticMux.current = onDiagnostic;
      try {
        assertCodexCallActive(signal, deadline);
        const readRes = await candidate.runRpc(candidate.wire.readThread(threadId, { includeTurns: false, signal, deadlineAt: deadline }));
        assertCodexCallActive(signal, deadline);
        if (readRes.thread?.id === threadId && readRes.thread?.archived !== true) {
          worker = candidate;
          warmReused = true;
        } else {
          await candidate.disposeProcess().catch(() => {});
        }
      } catch {
        await candidate.disposeProcess().catch(() => {});
        assertCodexCallActive(signal, deadline);
      }
    }
  }

  if (!worker) {
    assertCodexCallActive(signal, deadline);
    worker = spawnAppServerWorker({
      cwd: canonicalCwd,
      env: cacheEnv,
      argv,
      spawnFn,
      onDiagnostic,
      eofGraceMs,
      disposeGraceMs,
      requestTimeoutMs,
    });
  }

  const runAbort = new AbortController();
  const requestCancel = () => {
    if (runAbort.signal.aborted) return;
    runAbort.abort(new Error("codex-subagent: run cancelled"));
    void worker.wire.interrupt();
  };
  const onCallerAbort = () => requestCancel();
  signal?.addEventListener("abort", onCallerAbort, { once: true });
  if (signal?.aborted) {
    requestCancel();
  }
  const rpcOptions = { signal: runAbort.signal, deadlineAt: deadline };

  try {
    if (!warmReused) {
      await worker.runRpc(worker.wire.initialize(rpcOptions));
      const threadConfig = {
        model_reasoning_effort: resolvedEffort,
        ...(resolvedSummary !== "none" ? { model_reasoning_summary: resolvedSummary } : {}),
      };
      if (isResume) {
        const resumeRes = await worker.runRpc(
          worker.wire.resumeThread(
            {
              threadId,
              cwd: canonicalCwd,
              excludeTurns: true,
              model: resolvedModel,
              approvalPolicy: "never",
              sandbox,
              config: threadConfig,
            },
            rpcOptions
          )
        );
        const confirmed = assertConfirmedThreadConfig(resumeRes, {
          expectedSandbox: sandbox,
          expectedModel: resolvedModel,
          expectedCwd: canonicalCwd,
          stage: "thread/resume",
        });
        confirmedModel = confirmed.confirmedModel;
        confirmedSandboxPolicy = confirmed.confirmedSandboxPolicy;
      } else {
        const startRes = await worker.runRpc(
          worker.wire.startThread(
            {
              cwd: canonicalCwd,
              ephemeral: isEphemeral,
              model: resolvedModel,
              approvalPolicy: "never",
              sandbox,
              config: threadConfig,
            },
            rpcOptions
          )
        );
        const confirmed = assertConfirmedThreadConfig(startRes, {
          expectedSandbox: sandbox,
          expectedModel: resolvedModel,
          expectedCwd: canonicalCwd,
          stage: "thread/start",
        });
        confirmedModel = confirmed.confirmedModel;
        confirmedSandboxPolicy = confirmed.confirmedSandboxPolicy;
        threadId = startRes.thread.id;
      }
      try {
        onThreadKnown?.(threadId);
      } catch {}
    }
  } catch (error) {
    signal?.removeEventListener("abort", onCallerAbort);
    await worker.disposeProcess().catch(() => {});
    const tail = worker.stderrTail.text();
    const msg = error instanceof Error ? error.message : String(error);
    if (error instanceof CodexRpcError && error.code === "ETIMEDOUT") {
      throw new CodexRpcError(error.code, tail ? `${msg}\n[Stderr]\n${tail}` : msg, error.data, error.method);
    }
    throw new Error(tail ? `${msg}\n[Stderr]\n${tail}` : msg);
  }

  if (access) {
    confirmedSandboxPolicy = {
      ...confirmedSandboxPolicy,
      networkAccess: access.networkAccess,
      writableRoots: [...new Set([canonicalCwd, ...access.roots])],
    };
  }
  let parked = false;
  const inputBlocks = [
    { type: "text", text: process.platform === "win32" ? WINDOWS_COMMAND_GUIDANCE + "\n\n" + prompt : prompt },
    ...images.map((imgPath) => ({ type: "localImage", path: imgPath })),
  ];

  const result = (async () => {
    try {
      const turnRes = await worker.runRpc(
        worker.wire.startTurn(
          {
            threadId,
            input: inputBlocks,
            approvalPolicy: "never",
            sandboxPolicy: confirmedSandboxPolicy,
            model: confirmedModel,
            effort: resolvedEffort,
            ...(resolvedSummary !== "none" ? { summary: resolvedSummary } : {}),
            ...(outputSchema !== undefined ? { outputSchema } : {}),
          },
          { ...rpcOptions, idleTimeoutMs, getDeadline }
        )
      );

      const durationMs = Date.now() - startedAt;
      const telemetry = buildMergedTelemetry(turnRes.usage);

      if (turnRes.stopReason === "completed" && !isEphemeral && warmPool?.isEnabled?.() && !runAbort.signal.aborted) {
        worker.diagnosticMux.current = undefined;
        parked = warmPool.park(threadId, worker, warmSignature, cwdKey);
      }
      if (!parked) {
        await worker.disposeProcess().catch(() => {});
      }

      const ok = turnRes.stopReason === "completed";
      const errors = [...(turnRes.errors ?? [])];
      if (!ok && turnRes.diagnostic) errors.push(turnRes.diagnostic);
      if (!ok && errors.length === 0) {
        errors.push(`Codex turn ended with status "${turnRes.status}" (${turnRes.stopReason}).`);
      }

      return {
        ok,
        timedOut: false,
        aborted: turnRes.stopReason === "aborted",
        stopReason: turnRes.stopReason,
        exitCode: ok ? 0 : 1,
        model: confirmedModel,
        reasoningEffort: resolvedEffort,
        sandbox,
        ephemeral: isEphemeral,
        resumed: isResume,
        warmReused,
        threadId,
        turnId: turnRes.turnId,
        durationMs,
        actionCount: turnRes.actionCount ?? 0,
        finalMessage: turnRes.finalMessage ?? "",
        usage: turnRes.usage ?? null,
        telemetry,
        diagnostic: turnRes.diagnostic ?? null,
        failure: turnRes.failure ?? null,
        errors,
        stderr: worker.stderrTail.text(),
      };
    } catch (error) {
      const timedOut = error instanceof CodexRpcError && error.code === "ETIMEDOUT";
      const aborted = !timedOut && runAbort.signal.aborted;
      const partialMessage = worker.wire.getPartialMessage();
      const usage = worker.wire.getUsage();
      const actionCount = worker.wire.getActionCount();
      await worker.disposeProcess().catch(() => {});
      const durationMs = Date.now() - startedAt;
      const errMsg = timedOut
        ? `${error.message || "Codex timed out"} (captured ${actionCount} completed actions before termination).`
        : aborted
          ? "Codex run was cancelled."
          : error instanceof Error
            ? error.message
            : String(error);
      return {
        ok: false,
        timedOut,
        timeoutReason: timedOut ? (error.data?.reason ?? "hard") : null,
        aborted,
        stopReason: timedOut ? "timeout" : aborted ? "aborted" : "error",
        exitCode: timedOut ? 124 : 1,
        model: confirmedModel,
        reasoningEffort: resolvedEffort,
        sandbox,
        ephemeral: isEphemeral,
        resumed: isResume,
        warmReused,
        threadId,
        turnId: worker.wire.getTurnId() ?? null,
        durationMs,
        actionCount,
        finalMessage: partialMessage,
        usage,
        telemetry: buildMergedTelemetry(usage),
        diagnostic: null,
        failure: { category: timedOut ? "timeout" : aborted ? "aborted" : "error" },
        errors: [errMsg],
        stderr: worker.stderrTail.text(),
      };
    } finally {
      signal?.removeEventListener("abort", onCallerAbort);
    }
  })();

  let disposal;
  return {
    id: randomUUID(),
    result,
    getThreadId: () => threadId,
    async steer(steerText, steerImages = [], options = {}) {
      const currentTurnId = worker.wire.getTurnId();
      if (runAbort.signal.aborted || parked || !currentTurnId) {
        throw new Error("codex-subagent: turn is not currently active or steerable");
      }
      const blocks = [
        { type: "text", text: steerText },
        ...steerImages.map((imgPath) => ({ type: "localImage", path: imgPath })),
      ];
      const res = await worker.wire.steerTurn(
        { threadId, expectedTurnId: currentTurnId, input: blocks },
        { signal: options.signal, deadlineAt: getDeadline?.() ?? deadline }
      );
      try {
        onDiagnostic?.({ type: "steered", threadId, turnId: res.turnId });
      } catch {}
      return res;
    },
    dispose() {
      if (disposal !== undefined) return disposal;
      if (parked) {
        disposal = Promise.resolve();
        return disposal;
      }
      signal?.removeEventListener("abort", onCallerAbort);
      requestCancel();
      disposal = worker.disposeProcess().then(() => result).then(() => undefined);
      return disposal;
    },
  };
}

/**
 * Compact an existing persistent Codex thread in-place via `thread/compact/start`.
 * Returns a background-capable handle `{ id, result, dispose }`.
 */
export async function startCompactTurn({
  threadId,
  cwd = process.cwd(),
  sandbox = "read-only",
  model,
  reasoningEffort,
  timeoutMs,
  deadlineAt,
  idleTimeoutMs,
  signal,
  warmPool,
  onDiagnostic,
  spawnFn = spawnSubprocess,
  customArgv,
  eofGraceMs = DEFAULT_EOF_GRACE_MS,
  disposeGraceMs = DEFAULT_DISPOSE_GRACE_MS,
  requestTimeoutMs,
}) {
  const startedAt = Date.now();
  const deadline = resolveTurnDeadline(deadlineAt, timeoutMs, startedAt, 300_000);
  const canonicalCwd = assertUsableCwd(cwd, "cwd");
  const resolvedModel = normalizeModel(model);
  const resolvedEffort = normalizeReasoningEffort(reasoningEffort);
  const codexExe = customArgv ? customArgv[0] : resolveCodexExecutable();
  const argv = [...buildAppServerArgv(codexExe, { customArgv }), ...postTurnCompactArgs(false)];
  const id = randomUUID();
  let worker;
  const runAbort = new AbortController();
  const requestCancel = () => {
    if (runAbort.signal.aborted) return;
    runAbort.abort(new Error("codex-subagent: compact cancelled"));
    void worker?.wire.interrupt();
  };
  const onCallerAbort = () => requestCancel();
  signal?.addEventListener("abort", onCallerAbort, { once: true });
  if (signal?.aborted) {
    requestCancel();
  }
  const rpcOptions = { signal: runAbort.signal, deadlineAt: deadline };
  const failureResult = (error) => {
    const timedOut = error instanceof CodexRpcError && error.code === "ETIMEDOUT";
    const aborted = !timedOut && runAbort.signal.aborted;
    return {
      ok: false,
      compacted: false,
      timedOut,
      aborted,
      stopReason: timedOut ? "timeout" : aborted ? "aborted" : "failed",
      ...(timedOut ? { timeoutReason: error.data?.reason ?? "hard" } : {}),
      threadId,
      turnId: worker?.wire.getTurnId() ?? null,
      durationMs: Date.now() - startedAt,
      usage: null,
      telemetry: null,
      errors: [error instanceof Error ? error.message : String(error)],
      stderr: worker?.stderrTail.text() ?? "",
    };
  };

  try {
    assertCodexCallActive(runAbort.signal, deadline);
    if (warmPool) await warmPool.evict(threadId);
    assertCodexCallActive(runAbort.signal, deadline);
    worker = spawnAppServerWorker({
      cwd: canonicalCwd,
      argv,
      spawnFn,
      onDiagnostic,
      eofGraceMs,
      disposeGraceMs,
      requestTimeoutMs,
    });
    await worker.runRpc(worker.wire.initialize(rpcOptions));
    const resumeRes = await worker.runRpc(
      worker.wire.resumeThread(
        {
          threadId,
          cwd: canonicalCwd,
          excludeTurns: true,
          model: resolvedModel,
          approvalPolicy: "never",
          sandbox,
          config: { model_reasoning_effort: resolvedEffort },
        },
        rpcOptions
      )
    );
    assertConfirmedThreadConfig(resumeRes, {
      expectedSandbox: sandbox,
      expectedModel: resolvedModel,
      expectedCwd: canonicalCwd,
      stage: "thread/resume(compact)",
    });
  } catch (error) {
    signal?.removeEventListener("abort", onCallerAbort);
    await worker?.disposeProcess().catch(() => {});
    const failure = failureResult(error);
    if (failure.timedOut || failure.aborted) {
      return { id, result: Promise.resolve(failure), dispose: async () => {} };
    }
    throw error;
  }

  const result = (async () => {
    try {
      const compactRes = await worker.runRpc(worker.wire.compactThread(threadId, { ...rpcOptions, idleTimeoutMs }));
      await worker.disposeProcess().catch(() => {});
      const ok = compactRes.stopReason === "completed";
      return {
        ok,
        timedOut: compactRes.timedOut,
        aborted: compactRes.aborted,
        stopReason: compactRes.stopReason,
        compacted: compactRes.compacted,
        threadId,
        turnId: compactRes.turnId,
        durationMs: Date.now() - startedAt,
        usage: compactRes.usage ?? null,
        telemetry: buildMergedTelemetry(compactRes.usage),
        errors: compactRes.errors ?? [],
        stderr: worker.stderrTail.text(),
      };
    } catch (error) {
      const failure = failureResult(error);
      await worker.disposeProcess().catch(() => {});
      return { ...failure, stderr: worker.stderrTail.text() };
    } finally {
      signal?.removeEventListener("abort", onCallerAbort);
    }
  })();

  let disposal;
  return {
    id,
    result,
    dispose() {
      if (disposal !== undefined) return disposal;
      signal?.removeEventListener("abort", onCallerAbort);
      requestCancel();
      disposal = worker.disposeProcess().then(() => result).then(() => undefined);
      return disposal;
    },
  };
}

/**
 * Fork an existing persistent thread into a brand-new thread via `thread/fork`.
 */
export async function forkAppServerThread({
  sourceThreadId,
  lastTurnId,
  cwd = process.cwd(),
  sandbox = "read-only",
  model,
  reasoningEffort,
  timeoutMs,
  deadlineAt,
  signal,
  warmPool,
  spawnFn = spawnSubprocess,
  customArgv,
  eofGraceMs = DEFAULT_EOF_GRACE_MS,
  disposeGraceMs = DEFAULT_DISPOSE_GRACE_MS,
  requestTimeoutMs,
}) {
  const rpcOptions = { signal, deadlineAt: resolveCodexDeadline(deadlineAt, timeoutMs) };
  const canonicalCwd = assertUsableCwd(cwd, "cwd");
  const resolvedModel = normalizeModel(model);
  const resolvedEffort = normalizeReasoningEffort(reasoningEffort);
  const codexExe = customArgv ? customArgv[0] : resolveCodexExecutable();
  const argv = [...buildAppServerArgv(codexExe, { customArgv }), ...postTurnCompactArgs(false)];

  if (warmPool) {
    await warmPool.evict(sourceThreadId);
  }
  assertCodexCallActive(signal, rpcOptions.deadlineAt);

  const worker = spawnAppServerWorker({
    cwd: canonicalCwd,
    argv,
    spawnFn,
    eofGraceMs,
    disposeGraceMs,
    requestTimeoutMs,
  });

  try {
    await worker.runRpc(worker.wire.initialize(rpcOptions));
    const forkRes = await worker.runRpc(
      worker.wire.forkThread(
        {
          threadId: sourceThreadId,
          cwd: canonicalCwd,
          ephemeral: false,
          excludeTurns: true,
          ...(lastTurnId ? { lastTurnId } : {}),
          model: resolvedModel,
          approvalPolicy: "never",
          sandbox,
          config: { model_reasoning_effort: resolvedEffort },
        },
        rpcOptions
      )
    );
    const confirmed = assertConfirmedThreadConfig(forkRes, {
      expectedSandbox: sandbox,
      expectedModel: resolvedModel,
      expectedCwd: canonicalCwd,
      stage: "thread/fork",
    });
    return {
      sourceThreadId,
      threadId: forkRes.thread.id,
      cwd: canonicalCwd,
      model: confirmed.confirmedModel,
      sandbox,
      lastTurnId: lastTurnId ?? null,
    };
  } finally {
    await worker.disposeProcess().catch(() => {});
  }
}

/**
 * Archive an owned persistent thread via `thread/archive`.
 */
export async function archiveAppServerThread({
  threadId,
  cwd = process.cwd(),
  timeoutMs,
  deadlineAt,
  signal,
  warmPool,
  spawnFn = spawnSubprocess,
  customArgv,
  eofGraceMs = DEFAULT_EOF_GRACE_MS,
  disposeGraceMs = DEFAULT_DISPOSE_GRACE_MS,
  requestTimeoutMs,
}) {
  const rpcOptions = { signal, deadlineAt: resolveCodexDeadline(deadlineAt, timeoutMs) };
  const canonicalCwd = assertUsableCwd(cwd, "cwd");
  const codexExe = customArgv ? customArgv[0] : resolveCodexExecutable();
  const argv = buildAppServerArgv(codexExe, { customArgv });

  if (warmPool) {
    await warmPool.evict(threadId);
  }
  assertCodexCallActive(signal, rpcOptions.deadlineAt);

  const worker = spawnAppServerWorker({
    cwd: canonicalCwd,
    argv,
    spawnFn,
    eofGraceMs,
    disposeGraceMs,
    requestTimeoutMs,
  });

  try {
    await worker.runRpc(worker.wire.initialize(rpcOptions));
    await worker.runRpc(worker.wire.archiveThread(threadId, rpcOptions));
    return { archived: true, threadId };
  } finally {
    await worker.disposeProcess().catch(() => {});
  }
}

const MAGPIE_SHORTHANDS = Object.freeze([
  {
    alias: "sol",
    model: DEFAULT_SUBSCRIPTION_MODEL,
    officialModel: DEFAULT_SUBSCRIPTION_MODEL,
    relayModel: DEFAULT_RELAY_MODEL,
    relayOnly: false,
    role: "primary_default",
    note: "Primary default: Plus subscription first (gpt-6.2-sol), auto-fallback to my-codex/gpt-6.2-sol",
  },
  {
    alias: "terra",
    model: "gpt-6.1-terra",
    officialModel: "gpt-6.1-terra",
    relayModel: "my-codex/gpt-6.1-terra",
    relayOnly: false,
    role: "scout_and_batch",
    note: "Read-only codebase scouting (preset='scout') & zero-ambiguity mechanical batches (Plus first, my-codex fallback)",
  },
  {
    alias: "astra",
    model: ASTRA_SUBSCRIPTION_MODEL,
    officialModel: ASTRA_SUBSCRIPTION_MODEL,
    relayModel: ASTRA_RELAY_MODEL,
    relayOnly: false,
    role: "audit_and_escalation",
    note: "Strict audit default (critical-review / audit-strict, medium) & escalation: Plus subscription first (gpt-6.3-astra), auto-fallback to my-codex/gpt-6.3-astra",
  },
  {
    alias: "luna",
    model: LUNA_RELAY_MODEL,
    officialModel: null,
    relayModel: LUNA_RELAY_MODEL,
    relayOnly: true,
    role: "legacy_explicit_only",
    note: "Explicit choice only. Luna always uses the my-codex relay.",
  },
]);

/**
 * Read-only parser for non-secret defaults in ~/.codex/config.toml & ~/.codex/models_cache.json.
 * Never reads credentials, cookies, or auth tokens.
 */
export function readCodexLocalConfig(codexHome) {
  const baseDir = codexHome
    ? path.resolve(codexHome)
    : process.env.CODEX_HOME
      ? path.resolve(process.env.CODEX_HOME)
      : path.join(os.homedir(), ".codex");
  const configPath = path.join(baseDir, "config.toml");
  const catalogPaths = [
    path.join(baseDir, "models_cache.json"),
    path.join(baseDir, "magpie-desktop-models.json"),
  ];

  const defaults = {
    codexHome: baseDir,
    defaultModel: null,
    defaultReasoningEffort: null,
    modelProvider: null,
    cachedModels: {},
  };

  try {
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, "utf8");
      const topLevel = raw.split(/^\s*\[/m)[0] || raw;
      const mModel = /^\s*model\s*=\s*["']([^"']+)["']/m.exec(topLevel);
      const mEffort = /^\s*model_reasoning_effort\s*=\s*["']([^"']+)["']/m.exec(topLevel);
      const mProv = /^\s*model_provider\s*=\s*["']([^"']+)["']/m.exec(topLevel);
      if (mModel) defaults.defaultModel = mModel[1].trim();
      if (mEffort) defaults.defaultReasoningEffort = mEffort[1].trim();
      if (mProv) defaults.modelProvider = mProv[1].trim();
    }
  } catch {}

  for (const cachePath of catalogPaths) {
    try {
      if (fs.existsSync(cachePath)) {
        const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
        for (const item of Array.isArray(parsed?.models) ? parsed.models : []) {
          const slug = typeof item?.slug === "string" ? item.slug.trim() : "";
          if (!slug) continue;
          defaults.cachedModels[slug] = {
            slug,
            displayName: item.display_name || slug,
            description: item.description || "",
            defaultReasoningEffort: item.default_reasoning_level || null,
            supportedReasoningEfforts: Array.isArray(item.supported_reasoning_levels)
              ? item.supported_reasoning_levels.map((l) => l?.effort).filter(Boolean)
              : [],
            visibility: item.visibility || "list",
            priority: Number.isFinite(item.priority) ? item.priority : 999,
          };
        }
      }
    } catch {}
  }

  return defaults;
}

/**
 * Lightweight local Magpie gateway reachability probe (127.0.0.1:3425 by default).
 * Never sends secrets; simply measures TCP/HTTP responsiveness on localhost.
 */
export function probeLocalGateway(gatewayUrl = process.env.MAGPIE_GATEWAY_URL || "http://127.0.0.1:3425", timeoutMs = 1500) {
  return new Promise((resolve) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(gatewayUrl);
    } catch {
      resolve({ url: "<invalid-url>", reachable: false, latencyMs: null, error: "Invalid gateway URL" });
      return;
    }
    const safeOrigin = parsedUrl.origin;
    const hostname = parsedUrl.hostname.replace(/^\[|\]$/g, "");
    if (!["127.0.0.1", "localhost", "::1"].includes(hostname) || !["https:", "http:"].includes(parsedUrl.protocol)) {
      resolve({ url: safeOrigin, reachable: null, latencyMs: null, note: "Skipped non-loopback probe" });
      return;
    }
    const t0 = Date.now();
    const transport = parsedUrl.protocol === "https:" ? https : http;
    const req = transport.request(
      {
        hostname,
        port: parsedUrl.port || (parsedUrl.protocol === "https:" ? 443 : 80),
        path: "/v1/models",
        method: "GET",
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve({
          url: safeOrigin,
          reachable: Boolean(res.statusCode && res.statusCode >= 200 && res.statusCode < 300),
          responding: true,
          statusCode: res.statusCode ?? null,
          latencyMs: Math.max(1, Date.now() - t0),
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.on("error", (err) => {
      resolve({
        url: safeOrigin,
        reachable: false,
        responding: false,
        latencyMs: Math.max(1, Date.now() - t0),
        error: err?.code || err?.message || "unreachable",
      });
    });
    req.end();
  });
}

function formatRateLimitWindow(win) {
  if (!win || typeof win !== "object") return null;
  const raw = win.usedPercent ?? win.used_percent;
  if ((typeof raw !== "number" && typeof raw !== "string") || String(raw).trim() === "" || !Number.isFinite(Number(raw))) return null;
  const used = Math.max(0, Math.min(100, Number(raw)));
  return {
    usedPercent: used,
    remainingPercent: Math.max(0, Math.min(100, 100 - used)),
    windowMinutes: Number(win.windowDurationMins ?? win.window_minutes ?? 0) || 0,
    resetsAt: win.resetsAt ?? win.resets_at ?? null,
  };
}

/**
 * Probe local `codex app-server --stdio` for account, live model/list, and/or official rate limits.
 */
export async function probeAppServer({
  cwd = os.tmpdir(),
  includeModels = false,
  includeRateLimits = false,
  timeoutMs,
  deadlineAt,
  signal,
  spawnFn = spawnSubprocess,
  customArgv,
  eofGraceMs = DEFAULT_EOF_GRACE_MS,
  disposeGraceMs = DEFAULT_DISPOSE_GRACE_MS,
  requestTimeoutMs = 15_000,
} = {}) {
  const rpcOptions = { signal, timeoutMs: requestTimeoutMs, deadlineAt: resolveCodexDeadline(deadlineAt, timeoutMs) };
  const canonicalCwd = assertUsableCwd(cwd, "cwd");
  const codexExe = customArgv ? customArgv[0] : resolveCodexExecutable();
  const argv = buildAppServerArgv(codexExe, { customArgv });
  const localConfig = readCodexLocalConfig();
  assertCodexCallActive(signal, rpcOptions.deadlineAt);

  const worker = spawnAppServerWorker({
    cwd: canonicalCwd,
    argv,
    spawnFn,
    eofGraceMs,
    disposeGraceMs,
    requestTimeoutMs,
  });

  try {
    const initRes = await worker.runRpc(worker.wire.initialize(rpcOptions));
    let account = {};
    try {
      const acctRes = await worker.runRpc(worker.wire.readAccount(rpcOptions));
      account = acctRes?.account && typeof acctRes.account === "object" ? acctRes.account : {};
    } catch {
      account = {};
    }

    let models = [];
    if (includeModels) {
      let liveList = [];
      try {
        const liveRes = await worker.runRpc(worker.wire.listModels(rpcOptions));
        liveList = Array.isArray(liveRes?.data) ? liveRes.data : [];
      } catch {
        liveList = [];
      }
      const seen = new Set();
      for (const entry of liveList) {
        const modelId = entry?.id || entry?.model;
        if (!modelId || seen.has(modelId)) continue;
        seen.add(modelId);
        const cached = localConfig.cachedModels[modelId] || {};
        const supported =
          (Array.isArray(cached.supportedReasoningEfforts) && cached.supportedReasoningEfforts.length > 0
            ? cached.supportedReasoningEfforts
            : Array.isArray(entry.supportedReasoningEfforts)
              ? entry.supportedReasoningEfforts.map((l) => (typeof l === "string" ? l : l?.effort)).filter(Boolean)
              : []);
        models.push({
          id: modelId,
          displayName: entry.displayName || cached.displayName || modelId,
          description: entry.description || cached.description || "",
          defaultReasoningEffort: entry.defaultReasoningEffort || cached.defaultReasoningEffort || null,
          supportedReasoningEfforts: supported,
          isCliDefault: Boolean(entry.isDefault),
          isConfiguredDefault: modelId === localConfig.defaultModel,
        });
      }
      // Include cached models if live list returned empty
      if (models.length === 0) {
        for (const cached of Object.values(localConfig.cachedModels)) {
          models.push({
            id: cached.slug,
            displayName: cached.displayName,
            description: cached.description,
            defaultReasoningEffort: cached.defaultReasoningEffort,
            supportedReasoningEfforts: cached.supportedReasoningEfforts,
            isCliDefault: false,
            isConfiguredDefault: cached.slug === localConfig.defaultModel,
          });
        }
      }
    }

    let rateLimits = null;
    if (includeRateLimits) {
      try {
        const rawRl = await worker.runRpc(worker.wire.readRateLimits(rpcOptions));
        const rl = rawRl?.rateLimits && typeof rawRl.rateLimits === "object" ? rawRl.rateLimits : {};
        const primary = formatRateLimitWindow(rl.primary);
        const secondary = formatRateLimitWindow(rl.secondary);
        const resetCredits = rawRl?.rateLimitResetCredits && typeof rawRl.rateLimitResetCredits === "object"
          ? rawRl.rateLimitResetCredits
          : {};
        rateLimits = {
          available: Boolean(primary || secondary),
          mode: primary || secondary ? "chatgpt_official" : account.type === "chatgpt" ? "chatgpt_official" : "magpie_or_api_key",
          accountType: account.type || null,
          ordinaryUsageAllowed: rawRl?.ordinaryUsageAllowed !== false,
          spendControlReached: Boolean(rl.spendControlReached),
          rateLimitReachedType: rl.rateLimitReachedType ?? null,
          planType: rl.planType || account.planType || null,
          primary,
          secondary,
          resetCreditsAvailable: Number(resetCredits.availableCount ?? 0) || 0,
          fetchedAt: Math.floor(Date.now() / 1000),
        };
      } catch (err) {
        rateLimits = {
          available: false,
          mode: account.type === "chatgpt" ? "chatgpt_official" : "unavailable",
          accountType: account.type || null,
          reason: err instanceof Error ? err.message : String(err),
          ordinaryUsageAllowed: false,
          spendControlReached: false,
          rateLimitReachedType: null,
          planType: account.planType || null,
          primary: null,
          secondary: null,
          resetCreditsAvailable: 0,
          fetchedAt: Math.floor(Date.now() / 1000),
        };
      }
    }

    return {
      codexExe,
      userAgent: initRes?.userAgent || null,
      account: {
        type: account.type || null,
        planType: account.planType || null,
      },
      configuredDefaultModel: localConfig.defaultModel,
      configuredDefaultReasoningEffort: localConfig.defaultReasoningEffort,
      modelProvider: localConfig.modelProvider,
      pluginDefaultModel: DEFAULT_MODEL,
      pluginDefaultFallbackModel: DEFAULT_RELAY_MODEL,
      pluginDefaultReasoningEffort: DEFAULT_REASONING_EFFORT,
      pluginDefaultAuditModel: DEFAULT_AUDIT_MODEL,
      pluginDefaultAuditFallbackModel: DEFAULT_AUDIT_RELAY_MODEL,
      pluginDefaultAuditReasoningEffort: DEFAULT_AUDIT_REASONING_EFFORT,
      routingPolicy: resolveRoutingConfig(),
      shorthands: MAGPIE_SHORTHANDS,
      models,
      rateLimits,
    };
  } finally {
    await worker.disposeProcess().catch(() => {});
  }
}

export async function listAppServerModels(options = {}) {
  return probeAppServer({ ...options, includeModels: true, includeRateLimits: false });
}

export async function readAppServerRateLimits(options = {}) {
  const [probe, gateway] = await Promise.all([
    probeAppServer({ ...options, includeModels: false, includeRateLimits: true }).catch((err) => ({
      rateLimits: {
        available: false,
        mode: "unavailable",
        reason: err instanceof Error ? err.message : String(err),
        planType: null,
        primary: null,
        secondary: null,
        resetCreditsAvailable: 0,
        fetchedAt: Math.floor(Date.now() / 1000),
      },
      account: {},
    })),
    probeLocalGateway(),
  ]);
  return {
    ...(probe.rateLimits || {
      available: false,
      mode: "unavailable",
      accountType: probe.account?.type || null,
      planType: probe.account?.planType || null,
      primary: null,
      secondary: null,
      resetCreditsAvailable: 0,
      fetchedAt: Math.floor(Date.now() / 1000),
    }),
    gateway,
  };
}

/**
 * Comprehensive one-shot environment diagnostic (`--doctor` CLI and `codex_app_health`).
 */
export async function runDoctor({
  dataDir,
  pluginRoot,
  serverVersion = HUB_VERSION,
  customArgv,
  spawnFn = spawnSubprocess,
  requestTimeoutMs = 15_000,
} = {}) {
  const localConfig = readCodexLocalConfig();
  const errors = [];
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (!Number.isFinite(nodeMajor) || nodeMajor < 22) {
    errors.push(`Node.js 22+ is required (current: ${process.version}).`);
  }

  const storage = {
    dataDir: dataDir || null,
    worktreesRoot: null,
    sqliteCoordinator: false,
    writable: false,
    activeLocks: 0,
    residualWorktrees: 0,
    pendingControls: 0,
  };
  if (dataDir) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.accessSync(dataDir, fs.constants.R_OK | fs.constants.W_OK);
      storage.writable = true;
      storage.sqliteCoordinator = fs.existsSync(path.join(dataDir, "hub-state.sqlite"));
      for (const name of fs.readdirSync(dataDir)) {
        if (name.endsWith(".lock") || name.endsWith(".reap")) storage.activeLocks += 1;
      }
      const repoLocksDir = path.join(dataDir, "repo-locks");
      if (fs.existsSync(repoLocksDir)) {
        for (const name of fs.readdirSync(repoLocksDir)) {
          if (name.endsWith(".lock") || name.endsWith(".reaper")) storage.activeLocks += 1;
        }
      }
      const primaryWtDir = resolveWorktreesRoot(dataDir);
      storage.worktreesRoot = primaryWtDir;
      const legacyWtDir = path.join(dataDir, "worktrees");
      const wtDirs = new Map([[normalizeCwdKey(primaryWtDir), primaryWtDir], [normalizeCwdKey(legacyWtDir), legacyWtDir]]);
      const seenWt = new Set();
      for (const dir of wtDirs.values()) {
        if (fs.existsSync(dir)) {
          for (const entry of fs.readdirSync(dir)) {
            seenWt.add(normalizeCwdKey(path.join(dir, entry)));
          }
        }
      }
      storage.residualWorktrees = seenWt.size;
      const ctlDir = path.join(dataDir, "controls");
      if (fs.existsSync(ctlDir)) {
        storage.pendingControls = fs.readdirSync(ctlDir).filter((n) => n.endsWith(".req.json") || n.endsWith(".claim")).length;
      }
    } catch (err) {
      errors.push(`Plugin data directory not writable (${dataDir}): ${err?.message || err}`);
    }
  }

  let sidecarStatus = null;
  if (pluginRoot) {
    const sidecarEntry = path.join(pluginRoot, "sidecars", "subagent_viz", "server.mjs");
    sidecarStatus = {
      path: sidecarEntry,
      exists: fs.existsSync(sidecarEntry),
    };
  }

  const strataCfg = resolveStrataConfig();
  const [gateway, strataHealth] = await Promise.all([
    probeLocalGateway(),
    probeStrataHealth({ baseUrl: strataCfg.baseUrl, timeoutMs: 600 }),
  ]);
  const localStrata = {
    ...strataHealth,
    configuredModel: strataCfg.model,
    startScript: strataCfg.startScript,
    startScriptExists: Boolean(strataCfg.startScript && fs.existsSync(strataCfg.startScript)),
    autoStart: strataCfg.autoStart,
    idleStopMs: strataCfg.idleStopMs,
  };

  let probe = null;
  let codexExe = null;
  try {
    codexExe = customArgv ? customArgv[0] : resolveCodexExecutable();
    probe = await probeAppServer({
      cwd: os.tmpdir(),
      includeModels: true,
      includeRateLimits: false,
      customArgv,
      spawnFn,
      requestTimeoutMs,
    });
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  return {
    ok: errors.length === 0,
    serverVersion,
    nodeVersion: process.version,
    platform: process.platform,
    protocol: "codex app-server --stdio",
    codexExe: probe?.codexExe || codexExe,
    userAgent: probe?.userAgent || null,
    account: probe?.account || {},
    modelProvider: probe?.modelProvider ?? localConfig.modelProvider,
    configuredDefaultModel: probe?.configuredDefaultModel ?? localConfig.defaultModel,
    configuredDefaultReasoningEffort: probe?.configuredDefaultReasoningEffort ?? localConfig.defaultReasoningEffort,
    pluginDefaultModel: DEFAULT_MODEL,
    pluginDefaultFallbackModel: DEFAULT_RELAY_MODEL,
    pluginDefaultReasoningEffort: DEFAULT_REASONING_EFFORT,
    pluginDefaultAuditModel: DEFAULT_AUDIT_MODEL,
    pluginDefaultAuditFallbackModel: DEFAULT_AUDIT_RELAY_MODEL,
    pluginDefaultAuditReasoningEffort: DEFAULT_AUDIT_REASONING_EFFORT,
    routingPolicy: resolveRoutingConfig(),
    modelCount: probe?.models?.length ?? 0,
    shorthands: MAGPIE_SHORTHANDS,
    gateway,
    localStrata,
    storage,
    ...(sidecarStatus ? { sidecar: sidecarStatus } : {}),
    ...(errors.length > 0 ? { errors } : {}),
  };
}
