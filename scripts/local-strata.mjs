import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { promisify } from "node:util";
import { assertLocalWindowsDrive, assertUsableCwd, isUncOrDevicePath } from "./local-path-guard.mjs";
import { isPidAlive, writeJsonAtomic } from "./state-store.mjs";

const execFileAsync = promisify(execFile);
const CURRENT_LAUNCHER_PID = Symbol("currentStrataLauncherPid");

export const DEFAULT_STRATA_BASE_URL = "http://127.0.0.1:8080";
export const DEFAULT_LOCAL_MODEL = "qwen4-35b-a3b-compact";
export const DEFAULT_LOCAL_CONTEXT_WINDOW = 524288;
export const DEFAULT_LOCAL_REASONING_EFFORT = "low";
export const DEFAULT_DIRECT_REASONING_EFFORT = "none";
export const DEFAULT_DIRECT_MAX_TOKENS = 4096;
export const DEFAULT_STRATA_START_SCRIPT = "";
export const DEFAULT_STRATA_IDLE_STOP_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_STRATA_START_TIMEOUT_MS = 90 * 1000; // 90 seconds
export const MAX_DIRECT_FILES = 20;
export const MAX_DIRECT_FILE_BYTES = 128 * 1024;
export const MAX_DIRECT_TOTAL_BYTES = 400 * 1024;

function parseBoolEnv(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const v = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return fallback;
}

function parseMsEnv(raw, fallback, min = 0) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.floor(n);
}

function discoverDefaultStrataStartScript() {
  if (DEFAULT_STRATA_START_SCRIPT && fs.existsSync(DEFAULT_STRATA_START_SCRIPT)) {
    return DEFAULT_STRATA_START_SCRIPT;
  }
  return "";
}

export function resolveStrataConfig(env = process.env) {
  const rawBase =
    (typeof env?.STRATA_BASE_URL === "string" && env.STRATA_BASE_URL.trim()) ||
    DEFAULT_STRATA_BASE_URL;
  const baseUrl = rawBase.replace(/\/+$/, "").replace(/\/v1$/i, "");
  const model =
    (typeof env?.SUBAGENT_LOCAL_MODEL === "string" && env.SUBAGENT_LOCAL_MODEL.trim()) ||
    DEFAULT_LOCAL_MODEL;
  const startScript =
    (typeof env?.STRATA_START_SCRIPT === "string" && env.STRATA_START_SCRIPT.trim()) ||
    discoverDefaultStrataStartScript();
  return {
    baseUrl,
    v1BaseUrl: `${baseUrl}/v1`,
    model,
    startScript,
    startHint: startScript || "your local Strata start script (set STRATA_START_SCRIPT)",
    autoStart: parseBoolEnv(env?.STRATA_AUTO_START, false),
    idleStopMs: parseMsEnv(env?.STRATA_IDLE_STOP_MS, DEFAULT_STRATA_IDLE_STOP_MS, 0),
    startTimeoutMs: parseMsEnv(env?.STRATA_START_TIMEOUT_MS, DEFAULT_STRATA_START_TIMEOUT_MS, 5_000),
  };
}

/**
 * Probe local Strata server `/health` endpoint quickly without throwing.
 */
export function probeStrataHealth({
  baseUrl = resolveStrataConfig().baseUrl,
  timeoutMs = 800,
} = {}) {
  const cleanBase = String(baseUrl || DEFAULT_STRATA_BASE_URL).replace(/\/+$/, "").replace(/\/v1$/i, "");
  const targetUrl = `${cleanBase}/health`;
  const startedAt = Date.now();

  return new Promise((resolve) => {
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };

    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (err) {
      finish({
        available: false,
        url: targetUrl,
        baseUrl: cleanBase,
        latencyMs: Date.now() - startedAt,
        error: `Invalid STRATA_BASE_URL: ${err.message}`,
      });
      return;
    }

    const client = parsed.protocol === "https:" ? https : http;
    const req = client.request(
      parsed,
      { method: "GET", timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const latencyMs = Date.now() - startedAt;
          const raw = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              const data = JSON.parse(raw);
              finish({
                responding: true,
                available: (data?.status === "ok" || data?.loaded === true) &&
                  data?.loaded !== false && data?.ready !== false && !data?.error &&
                  !["loading", "error", "unavailable", "busy"].includes(data?.status),
                url: targetUrl,
                baseUrl: cleanBase,
                statusCode: res.statusCode,
                latencyMs,
                model: data?.model || DEFAULT_LOCAL_MODEL,
                family: data?.family || "qwen4",
                maxContext: Number(data?.max_context) || DEFAULT_LOCAL_CONTEXT_WINDOW,
                images: Boolean(data?.images),
                service: data?.service || "strata",
              });
              return;
            } catch {
              finish({
                available: false,
                responding: true,
                error: "Expected JSON from Strata /health",
                url: targetUrl,
                baseUrl: cleanBase,
                statusCode: res.statusCode,
                latencyMs,
                model: DEFAULT_LOCAL_MODEL,
                maxContext: DEFAULT_LOCAL_CONTEXT_WINDOW,
                images: false,
              });
              return;
            }
          }
          finish({
            available: false,
            responding: true,
            url: targetUrl,
            baseUrl: cleanBase,
            statusCode: res.statusCode || null,
            latencyMs,
            error: `HTTP ${res.statusCode}: ${raw.slice(0, 180)}`,
          });
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`timeout after ${timeoutMs}ms`));
    });
    req.on("error", (err) => {
      finish({
        available: false,
        url: targetUrl,
        baseUrl: cleanBase,
        latencyMs: Date.now() - startedAt,
        error: err?.message || String(err),
      });
    });
    req.end();
  });
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Spawn local Strata server silently in the background via `STRATA_START_SCRIPT`
 * (binding Strata/HF/TEMP directories under the script directory) and wait until `/health` reports ok.
 */
export async function startStrataServer({
  baseUrl = resolveStrataConfig().baseUrl,
  startScript = resolveStrataConfig().startScript,
  startTimeoutMs = resolveStrataConfig().startTimeoutMs,
  signal,
  onProgress,
  probeFn = probeStrataHealth,
  spawnFn = spawn,
} = {}) {
  signal?.throwIfAborted();
  const existing = await probeFn({ baseUrl, timeoutMs: 800 });
  signal?.throwIfAborted();
  if (existing.available) {
    return { ...existing, started: false, alreadyRunning: true, pid: null };
  }
  if (!startScript || !fs.existsSync(startScript)) {
    throw new Error(
      startScript
        ? `Strata start script not found: ${String(startScript)}`
        : "STRATA_START_SCRIPT is not configured (set STRATA_START_SCRIPT to your local Strata start script)"
    );
  }

  const strataRoot = path.dirname(startScript);
  const child = spawnFn("cmd.exe", ["/c", startScript], {
    cwd: strataRoot,
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    env: {
      ...process.env,
      STRATA_DATA_DIR: path.join(strataRoot, "strata-data"),
      STRATA_HOME: path.join(strataRoot, "strata-home"),
      STRATA_SETTINGS_FILE: path.join(strataRoot, "strata-home", "settings.json"),
      HF_HOME: path.join(strataRoot, "hf-cache"),
      TEMP: path.join(strataRoot, "tmp"),
      TMP: path.join(strataRoot, "tmp"),
    },
  });
  const spawnAbort = new AbortController();
  const startupSignal = signal ? AbortSignal.any([signal, spawnAbort.signal]) : spawnAbort.signal;
  const onSpawnError = (error) => spawnAbort.abort(error);
  child.once?.("error", onSpawnError);
  child.unref?.();

  const startedAt = Date.now();
  const deadline = startedAt + Math.max(5_000, Number(startTimeoutMs) || DEFAULT_STRATA_START_TIMEOUT_MS);

  try {
    while (Date.now() < deadline) {
      await sleep(Math.min(1_000, deadline - Date.now()), startupSignal);
      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
      onProgress?.({ phase: "starting_strata", elapsedSec });
      const h = await probeFn({ baseUrl, timeoutMs: 800 });
      startupSignal.throwIfAborted();
      if (h.available) {
        return {
          ...h,
          started: true,
          alreadyRunning: false,
          pid: child.pid ?? null,
          bootMs: Date.now() - startedAt,
          [CURRENT_LAUNCHER_PID]: () => child.exitCode == null && child.signalCode == null ? child.pid : null,
        };
      }
    }
    throw new Error(
      `Strata server did not become ready at ${baseUrl}/health within ${Math.round(
        (startTimeoutMs || DEFAULT_STRATA_START_TIMEOUT_MS) / 1000
      )}s.`
    );
  } catch (error) {
    if (process.platform === "win32" && child.pid && child.exitCode == null) {
      await killStrataTree(child.pid, execFileAsync);
    }
    throw error;
  } finally {
    child.off?.("error", onSpawnError);
  }
}

async function killStrataTree(pid, execFn) {
  try {
    await execFn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
      timeout: 5_000,
      windowsHide: true,
    });
  } catch {}
}

/**
 * Stop local Strata server processes (`strata-q4-lite` + `serve.server` python) to release VRAM & RAM.
 */
export async function stopStrataServer({
  baseUrl = resolveStrataConfig().baseUrl,
  startScript = resolveStrataConfig().startScript,
  pid = null,
  force = false,
  probeFn = probeStrataHealth,
  execFn = execFileAsync,
} = {}) {
  const hasPid = Number.isSafeInteger(pid) && pid > 0;
  if (!hasPid && force !== true) return { ok: true, stopped: false, baseUrl, reason: "no_managed_pid" };
  const probe = () => probeFn({ baseUrl, timeoutMs: 500 });
  const responding = (health) => health.available || Boolean(health.statusCode);
  if (process.platform === "win32") {
    if (hasPid) await killStrataTree(pid, execFn);
    if (force === true && (!hasPid || responding(await probe()))) {
      if (!startScript) {
        return { ok: false, stopped: false, baseUrl, error: "STRATA_START_SCRIPT is not configured; cannot scope Strata install directory safely" };
      }
      const root = path.dirname(path.resolve(startScript));
      if (root === path.parse(root).root) {
        return { ok: false, stopped: false, baseUrl, error: "Strata install directory could not be scoped safely" };
      }
      const psCmd = [
        '$prefix = $env:SUBAGENT_STRATA_STOP_ROOT.TrimEnd("\\") + "\\"',
        String.raw`$pathPattern = '(?:^|[\s"])' + [regex]::Escape($prefix)`,
        'Get-CimInstance Win32_Process | Where-Object {',
        '  $inside = $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)',
        '  ($inside -and $_.Name -eq "strata-q4-lite.exe") -or',
        '    ($_.Name -in @("python.exe", "pythonw.exe") -and $_.CommandLine -match "(?:^|\\s)-m\\s+serve\\.server(?:\\s|$)" -and',
        '      ($inside -or $_.CommandLine -match $pathPattern))',
        '} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
      ].join("\n");
      try {
        await execFn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psCmd], {
          timeout: 10_000,
          windowsHide: true,
          env: { ...process.env, SUBAGENT_STRATA_STOP_ROOT: root },
        });
      } catch {}
    }
  }

  const deadline = Date.now() + 3_500;
  while (Date.now() < deadline) {
    if (!responding(await probe())) {
      return { ok: true, stopped: true, baseUrl };
    }
    await sleep(300).catch(() => {});
  }
  const stillRunning = responding(await probe());
  return {
    ok: !stillRunning,
    stopped: !stillRunning,
    baseUrl,
    ...(stillRunning ? { error: "Strata still responding after stop attempt" } : {}),
  };
}

/**
 * Lifecycle manager for local Strata Qwen4:
 * - Lazy auto-start on demand when `/health` is offline (if `autoStart=true`)
 * - Active-task ref-counting + Idle TTL auto-stop to free ~12GB VRAM & ~6GB RAM
 * - Ownership guard: NEVER auto-stops an externally launched Strata server (only managed instances)
 * - Supports explicit manual start / force-stop from monitor UI or control actions
 */
export function createStrataLifecycleManager({
  config = resolveStrataConfig(),
  probeFn = probeStrataHealth,
  startFn = startStrataServer,
  stopFn = stopStrataServer,
  onEvent,
  runtimeStore = null,
} = {}) {
  let managed = false;
  let managedPid = null;
  let currentLauncherPid = null;
  let startedAt = null;
  let lastActiveAt = null;
  let activeTasks = 0;
  let idleTimer = null;
  let idleDeadlineAt = null;
  let inflightStart = null;
  let inflightStop = null;
  let inflightStopForced = false;
  let shutdownPromise = null;
  let onDrained = null;
  let lastAutoStopAt = null;
  let consecutiveFailures = 0;

  const hydrateFromRuntimeStore = ({ allowClear = false } = {}) => {
    if (!runtimeStore || typeof runtimeStore.getStrataRuntime !== "function") return;
    const persisted = runtimeStore.getStrataRuntime();
    if (persisted?.managed) {
      managed = true;
      managedPid = Number.isSafeInteger(persisted.managedPid) ? persisted.managedPid : null;
      startedAt = Number.isFinite(persisted.startedAt) ? persisted.startedAt : Date.now();
      lastActiveAt = Number.isFinite(persisted.lastActiveAt) ? persisted.lastActiveAt : startedAt;
      if (typeof persisted.lastAutoStopAt === "string") lastAutoStopAt = persisted.lastAutoStopAt;
    } else if (allowClear && managed) {
      managed = false;
      managedPid = null;
      currentLauncherPid = null;
      startedAt = null;
      lastActiveAt = null;
    }
  };
  hydrateFromRuntimeStore();

  const syncRuntimeStore = (patch) => {
    if (!runtimeStore || typeof runtimeStore.setStrataRuntime !== "function") return;
    try {
      runtimeStore.setStrataRuntime(patch);
    } catch {}
  };

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    idleDeadlineAt = null;
  };

  const scheduleIdleStop = () => {
    clearIdleTimer();
    hydrateFromRuntimeStore();
    if (!managed || activeTasks > 0 || inflightStart || inflightStop || shutdownPromise || !(config.idleStopMs > 0)) return;
    const baseTs = Number.isFinite(lastActiveAt) ? lastActiveAt : Date.now();
    const delayMs = Math.max(10, config.idleStopMs - Math.max(0, Date.now() - baseTs));
    idleDeadlineAt = Date.now() + delayMs;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      idleDeadlineAt = null;
      if (!managed || activeTasks > 0) return;
      void stop({ reason: "idle_timeout" }).catch(() => {});
    }, delayMs);
    idleTimer.unref?.();
  };

  const ensureReady = async ({ onProgress, signal, manual = false } = {}) => {
    signal?.throwIfAborted();
    while (inflightStop && !shutdownPromise) await waitForStrataOperation(inflightStop, signal);
    if (shutdownPromise) throw new Error("Strata lifecycle is shutting down");
    clearIdleTimer();

    if (!inflightStart) {
      const controller = new AbortController();
      const progressListeners = new Set();
      const promise = Promise.resolve().then(async () => {
        controller.signal.throwIfAborted();
        hydrateFromRuntimeStore();
        const health = await probeFn({ baseUrl: config.baseUrl, timeoutMs: 800 });
        controller.signal.throwIfAborted();
        if (health.available) {
          consecutiveFailures = 0;
          if (managed) {
            lastActiveAt = Date.now();
            syncRuntimeStore({ lastActiveAt });
          }
          return { ...health, autoStarted: false, managed };
        }
        if (managed) {
          consecutiveFailures += 1;
          if (consecutiveFailures < 3 || (managedPid && isPidAlive(managedPid))) {
            throw new Error("Managed Strata is not ready yet; retained ownership instead of launching a duplicate.");
          }
          managed = false;
          managedPid = null;
          currentLauncherPid = null;
          startedAt = null;
          syncRuntimeStore({ managed: false, managedPid: null, startedAt: null });
        }
        if (!config.autoStart && !manual) {
          throw new Error(
            `Strata server is offline at ${health.url} (${health.error || "unreachable"}) and STRATA_AUTO_START is disabled. Start it via ${config.startHint}.`
          );
        }
        onEvent?.({ type: "strata_starting", baseUrl: config.baseUrl });
        const res = await startFn({
          baseUrl: config.baseUrl,
          startScript: config.startScript,
          startTimeoutMs: config.startTimeoutMs,
          signal: controller.signal,
          onProgress(event) {
            for (const listener of progressListeners) {
              try { listener(event); } catch {}
            }
          },
          probeFn,
        });
        if (res.started) {
          managed = true;
          managedPid = res.pid ?? null;
          consecutiveFailures = 0;
          currentLauncherPid = res[CURRENT_LAUNCHER_PID] ?? null;
          startedAt = Date.now();
          lastActiveAt = startedAt;
          syncRuntimeStore({
            managed: true,
            managedPid,
            startedAt,
            lastActiveAt,
            idleStopMs: config.idleStopMs,
          });
          onEvent?.({ type: "strata_started", bootMs: res.bootMs ?? null, pid: managedPid });
        }
        controller.signal.throwIfAborted();
        return { ...res, autoStarted: Boolean(res.started), managed };
      }).finally(() => {
        inflightStart = null;
        scheduleIdleStop();
      });
      inflightStart = { controller, progressListeners, promise };
    }

    const { progressListeners, promise } = inflightStart;
    const listener = onProgress ? (event) => onProgress(event) : null;
    if (listener) progressListeners.add(listener);
    try {
      return await waitForStrataOperation(promise, signal);
    } finally {
      progressListeners.delete(listener);
    }
  };

  const beginTask = () => {
    activeTasks += 1;
    lastActiveAt = Date.now();
    clearIdleTimer();
    hydrateFromRuntimeStore();
    if (managed) syncRuntimeStore({ lastActiveAt });
  };

  const endTask = () => {
    activeTasks = Math.max(0, activeTasks - 1);
    lastActiveAt = Date.now();
    if (managed) syncRuntimeStore({ lastActiveAt });
    if (activeTasks === 0) {
      onDrained?.();
      scheduleIdleStop();
    }
  };

  const stop = async ({ reason = "manual", force = false } = {}) => {
    const shuttingDown = reason === "mcp_shutdown";
    if (inflightStop) {
      const upgrade = force === true && !inflightStopForced;
      const result = await inflightStop;
      return upgrade && !result.stopped ? stop({ reason, force }) : result;
    }
    if (force !== true && !shuttingDown && activeTasks > 0) {
      return { ok: false, stopped: false, reason: "active_tasks_running", activeTasks };
    }
    clearIdleTimer();
    const pendingStart = inflightStart;
    inflightStopForced = force === true;
    inflightStop = Promise.resolve().then(async () => {
      if (pendingStart) {
        pendingStart.controller.abort(new Error(`Strata startup interrupted by ${reason}`));
        await pendingStart.promise.catch(() => {});
      }
      hydrateFromRuntimeStore({ allowClear: true });
      if (!managed && (force !== true || shuttingDown)) {
        return { ok: true, stopped: false, reason: shuttingDown ? "not_managed" : "external_instance_preserved" };
      }
      // Check cross-process activity timestamp before idle_timeout stops a shared Strata instance
      if (reason === "idle_timeout" && runtimeStore?.getStrataRuntime && config.idleStopMs > 0) {
        const persisted = runtimeStore.getStrataRuntime();
        const latestTouch = Number(persisted?.lastActiveAt || lastActiveAt || 0);
        if (latestTouch > 0 && Date.now() - latestTouch < config.idleStopMs) {
          lastActiveAt = latestTouch;
          return { ok: true, stopped: false, reason: "recently_active_elsewhere" };
        }
      }
      const pid = currentLauncherPid ? currentLauncherPid() : managedPid;
      // Never escalate automatic idle stops (`force !== true`) into an installation-wide kill (`force: true`)
      const res = await stopFn({ baseUrl: config.baseUrl, startScript: config.startScript, pid, force: force === true, probeFn });
      if (res.stopped || (force !== true && (!pid || !isPidAlive(pid)))) {
        managed = false;
        managedPid = null;
        currentLauncherPid = null;
        startedAt = null;
        lastActiveAt = null;
        if (reason === "idle_timeout") lastAutoStopAt = new Date().toISOString();
        syncRuntimeStore({
          managed: false,
          managedPid: null,
          startedAt: null,
          lastActiveAt: null,
          ...(lastAutoStopAt ? { lastAutoStopAt } : {}),
        });
        onEvent?.({ type: "strata_stopped", reason });
      }
      return { reason, ...res };
    }).finally(() => {
      inflightStop = null;
      inflightStopForced = false;
      scheduleIdleStop();
    });
    return inflightStop;
  };

  const reconcile = async () => {
    if (shutdownPromise || inflightStart || inflightStop || activeTasks > 0) return;
    hydrateFromRuntimeStore({ allowClear: true });
    if (!managed) return;
    const health = await probeFn({ baseUrl: config.baseUrl, timeoutMs: 500 });
    if (health.available) consecutiveFailures = 0;
    if (!health.available) {
      consecutiveFailures += 1;
      if (consecutiveFailures < 3 || (managedPid && isPidAlive(managedPid))) return;
      managed = false;
      managedPid = null;
      currentLauncherPid = null;
      startedAt = null;
      lastActiveAt = null;
      clearIdleTimer();
      syncRuntimeStore({ managed: false, managedPid: null, startedAt: null, lastActiveAt: null });
      return;
    }
    if (config.idleStopMs > 0) {
      const persisted = runtimeStore?.getStrataRuntime?.();
      const latestTouch = Number(persisted?.lastActiveAt || lastActiveAt || startedAt || Date.now());
      lastActiveAt = latestTouch;
      if (Date.now() - latestTouch >= config.idleStopMs) {
        await stop({ reason: "idle_timeout" }).catch(() => {});
      } else if (idleTimer === null) {
        scheduleIdleStop();
      }
    }
  };

  const shutdown = ({ force = false, drainTimeoutMs = 2_000 } = {}) => {
    if (shutdownPromise) return shutdownPromise;
    clearIdleTimer();
    shutdownPromise = Promise.resolve().then(async () => {
      if (force !== true && activeTasks > 0 && drainTimeoutMs > 0) {
        let timer;
        try {
          await new Promise((resolve) => {
            onDrained = resolve;
            timer = setTimeout(resolve, drainTimeoutMs);
          });
        } finally {
          clearTimeout(timer);
          onDrained = null;
        }
      }
      if (inflightStop) await inflightStop.catch(() => {});
      return stop({ reason: "mcp_shutdown", force });
    });
    return shutdownPromise;
  };

  const getStatus = () => {
    hydrateFromRuntimeStore();
    return {
      autoStart: Boolean(config.autoStart),
      idleStopMs: config.idleStopMs,
      managed,
      managedPid,
      starting: Boolean(inflightStart),
      activeTasks,
      startedAt: startedAt ? new Date(startedAt).toISOString() : null,
      idleRemainingMs:
        idleDeadlineAt !== null ? Math.max(0, idleDeadlineAt - Date.now()) : null,
      lastAutoStopAt,
    };
  };

  return {
    ensureReady,
    beginTask,
    endTask,
    stop,
    reconcile,
    shutdown,
    getStatus,
  };
}

function waitForStrataOperation(operation, signal) {
  if (!signal) return operation;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Strata operation cancelled"));
    operation.then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Single-concurrency FIFO mutex queue for Strata's 1-slot inference engine.
 * Prevents concurrent requests from thrashing Strata's single hybrid-attention KV slot.
 */
export function createLocalSlotQueue() {
  let active = null; // { jobId, label, startedAt }
  const waiters = [];

  const acquire = (meta = {}, { signal } = {}) => {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error("subagent-hub: local queue wait aborted")
      );
    }

    const jobId = meta?.jobId || null;
    const label = meta?.label || "local";
    const grant = () => {
      let released = false;
      const entry = {
        jobId,
        label,
        startedAt: Date.now(),
      };
      active = entry;
      return {
        release() {
          if (released) return;
          released = true;
          if (active === entry) active = null;
          while (waiters.length > 0) {
            const next = waiters.shift();
            if (next.cancelled) continue;
            next.cleanup();
            next.resolve(next.grant());
            return;
          }
        },
      };
    };

    if (!active) {
      return Promise.resolve(grant());
    }

    return new Promise((resolve, reject) => {
      const waiter = { cancelled: false, resolve, grant, cleanup: () => {} };
      const onAbort = () => {
        waiter.cancelled = true;
        const idx = waiters.indexOf(waiter);
        if (idx >= 0) waiters.splice(idx, 1);
        waiter.cleanup();
        reject(signal.reason instanceof Error ? signal.reason : new Error("subagent-hub: local queue wait aborted"));
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      waiters.push(waiter);
    });
  };

  return {
    acquire,
    getStatus() {
      return {
        busy: Boolean(active),
        activeJobId: active?.jobId ?? null,
        activeLabel: active?.label ?? null,
        queuedCount: waiters.filter((w) => !w.cancelled).length,
      };
    },
  };
}

const SLIM_LOCAL_BASE_INSTRUCTIONS = [
  "You are a concise, precise local subagent running on Qwen4-35B-A3B Compact.",
  "Follow the task scope strictly. Inspect only the files needed; batch related read-only shell commands to minimize turns.",
  "On Windows PowerShell, set `$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)` when reading/writing non-ASCII text; avoid bash-only operators (`&&`, `||`, `2>/dev/null`) and Unix commands (`head`/`tail` — use `Select-Object -First/-Last` or `Get-Content -TotalCount/-Tail`), and invoke resolved `.js` entries directly with `node` instead of passing multiline or quote-sensitive args through `.cmd`/`.bat` shims.",
  "When modifying files in workspace-write mode, prefer the `apply_patch` tool with exact context lines, then run the narrowest verification command/test to confirm.",
  "Ground every field and finding strictly in visible text. Never fabricate missing fields (use `null` when absent, never substitute sibling IDs), do not invent APIs or unproven bugs, and never modify files outside allowed paths.",
].join("\n");

/**
 * Build a minimal Codex-compatible model catalog JSON for local Strata models.
 * Unlocks native `apply_patch` (function mode) and cuts cold-start prompt prefill dramatically.
 */
export function buildLocalModelCatalogPayload(modelId = DEFAULT_LOCAL_MODEL, contextWindow = DEFAULT_LOCAL_CONTEXT_WINDOW) {
  return {
    models: [
      {
        slug: modelId,
        display_name: `${modelId} (Local Strata)`,
        description: "Local Strata Qwen4-35B-A3B Compact model (512K context, offline $0).",
        base_instructions: SLIM_LOCAL_BASE_INSTRUCTIONS,
        context_window: contextWindow,
        max_context_window: contextWindow,
        default_reasoning_level: "low",
        default_reasoning_summary: "none",
        default_verbosity: null,
        support_verbosity: false,
        apply_patch_tool_type: "freeform",
        shell_type: "shell_command",
        input_modalities: ["text"],
        prefer_websockets: false,
        priority: 1,
        supported_in_api: true,
        supports_parallel_tool_calls: true,
        supports_reasoning_effort_updates: true,
        supports_reasoning_summaries: false,
        supports_reasoning_summary_parameter: false,
        supports_search_tool: false,
        experimental_supported_tools: [],
        available_in_plans: [],
        supported_reasoning_levels: [
          { effort: "none", description: "Fastest response without thinking tokens" },
          { effort: "low", description: "Default balanced speed and reasoning for local Qwen4" },
          { effort: "medium", description: "Deeper reasoning for audits and tricky logic" },
          { effort: "high", description: "Extended reasoning for complex analysis" },
        ],
        truncation_policy: {
          limit: 10000,
          mode: "tokens",
        },
        visibility: "list",
      },
    ],
  };
}

/**
 * Persist concise local system instructions into `<dataDir>/strata-instructions.md`
 * so `codex app-server` skips its bulky ~10K-token cloud prompt on local Strata runs.
 */
export function ensureLocalInstructionsFile(dataDir) {
  const instPath = path.resolve(dataDir, "strata-instructions.md");
  fs.mkdirSync(path.dirname(instPath), { recursive: true });
  let shouldWrite = true;
  try {
    if (fs.existsSync(instPath) && fs.readFileSync(instPath, "utf8") === SLIM_LOCAL_BASE_INSTRUCTIONS) {
      shouldWrite = false;
    }
  } catch {
    shouldWrite = true;
  }
  if (shouldWrite) {
    fs.writeFileSync(instPath, SLIM_LOCAL_BASE_INSTRUCTIONS, "utf8");
  }
  return instPath;
}

/**
 * Persist the slim local model catalog into `<dataDir>/strata-models.json` and return its path.
 */
export function ensureLocalModelCatalog(dataDir, modelId = DEFAULT_LOCAL_MODEL, contextWindow = DEFAULT_LOCAL_CONTEXT_WINDOW) {
  const catalogPath = path.resolve(dataDir, "strata-models.json");
  const payload = buildLocalModelCatalogPayload(modelId, contextWindow);
  const serialized = JSON.stringify(payload, null, 2);
  let shouldWrite = true;
  try {
    if (fs.existsSync(catalogPath) && fs.readFileSync(catalogPath, "utf8") === serialized) {
      shouldWrite = false;
    }
  } catch {
    shouldWrite = true;
  }
  if (shouldWrite) {
    writeJsonAtomic(catalogPath, payload);
  }
  return catalogPath;
}

/**
 * Generate ephemeral `-c` config overrides so `codex app-server` talks to local Strata
 * with 512K context and concise instructions without ever modifying `~/.codex/config.toml`.
 */
export function buildLocalProviderOverrides({
  baseUrl = resolveStrataConfig().baseUrl,
  instructionsPath,
  catalogPath,
  contextWindow = DEFAULT_LOCAL_CONTEXT_WINDOW,
} = {}) {
  const v1Url = `${String(baseUrl || DEFAULT_STRATA_BASE_URL).replace(/\/+$/, "").replace(/\/v1$/i, "")}/v1`;
  const overrides = [
    'model_provider="strata"',
    'model_providers.strata.name="strata"',
    `model_providers.strata.base_url=${JSON.stringify(v1Url)}`,
    'model_providers.strata.wire_api="responses"',
    "model_providers.strata.requires_openai_auth=false",
    `model_context_window=${Math.max(4096, Math.floor(Number(contextWindow) || DEFAULT_LOCAL_CONTEXT_WINDOW))}`,
  ];
  if (instructionsPath) {
    const posixPath = String(instructionsPath).replace(/\\/g, "/");
    overrides.push(`model_instructions_file=${JSON.stringify(posixPath)}`);
  }
  if (catalogPath) {
    const posixCatalog = String(catalogPath).replace(/\\/g, "/");
    overrides.push(`model_catalog_json=${JSON.stringify(posixCatalog)}`);
  }
  return overrides;
}

/**
 * Normalize reasoning effort for Strata (maps Codex xhigh/max/ultra -> high, minimal -> low).
 * Note: Qwen4's native template levels are off/none, low, high, xhigh (Strata maps "medium" -> "high").
 */
export function normalizeLocalReasoningEffort(rawEffort, fallback = DEFAULT_LOCAL_REASONING_EFFORT) {
  if (typeof rawEffort !== "string" || !rawEffort.trim()) return fallback;
  const clean = rawEffort.trim().toLowerCase();
  if (clean === "none" || clean === "off") return "none";
  if (clean === "minimal" || clean === "low") return "low";
  if (clean === "medium") return "medium";
  if (clean === "high" || clean === "xhigh" || clean === "max" || clean === "ultra") return "high";
  return fallback;
}

/**
 * Resolve Strata `reasoning_budget_tokens` so thinking turns always reserve answer headroom
 * instead of hitting `max_tokens` mid-thought and triggering `structured_output_failed`.
 * Pass `0` explicitly to disable Strata's thinking budget.
 */
export function resolveLocalReasoningBudgetTokens({
  reasoningEffort = DEFAULT_DIRECT_REASONING_EFFORT,
  maxTokens = DEFAULT_DIRECT_MAX_TOKENS,
  reasoningBudgetTokens = undefined,
} = {}) {
  const effort = normalizeLocalReasoningEffort(reasoningEffort, DEFAULT_DIRECT_REASONING_EFFORT);
  if (effort === "none") return null;
  const boundedMax = Math.min(32768, Math.max(128, Math.floor(Number(maxTokens) || DEFAULT_DIRECT_MAX_TOKENS)));
  if (reasoningBudgetTokens !== undefined && reasoningBudgetTokens !== null && reasoningBudgetTokens !== "") {
    const parsed = Number(reasoningBudgetTokens);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new Error(`subagent_direct: reasoningBudgetTokens must be a non-negative integer (got ${JSON.stringify(reasoningBudgetTokens)})`);
    }
    const intVal = Math.floor(parsed);
    if (intVal === 0) return 0;
    return Math.min(intVal, Math.max(32, boundedMax - 32));
  }
  const answerReserve = Math.min(512, Math.max(96, Math.floor(boundedMax * 0.35)));
  return Math.max(32, boundedMax - answerReserve);
}

/**
 * Safely load up to MAX_DIRECT_FILES local UTF-8 files for direct-mode prefix context.
 */
export function loadDirectContextFiles(filePaths, cwd, { toolName = "subagent_direct" } = {}) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) return [];
  if (filePaths.length > MAX_DIRECT_FILES) {
    throw new Error(`${toolName}: files supports at most ${MAX_DIRECT_FILES} files (got ${filePaths.length})`);
  }
  const baseDir = assertUsableCwd(cwd || process.cwd(), "cwd");
  const driveCache = new Map();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let totalBytes = 0;
  const loaded = [];

  for (const rawEntry of filePaths) {
    if (typeof rawEntry !== "string" || !rawEntry.trim()) {
      throw new Error(`${toolName}: each entry in files must be a non-empty file path string`);
    }
    const entry = rawEntry.trim();
    const label = `${toolName}: context file ${entry}`;
    if (isUncOrDevicePath(entry) || /^(?:\\\\|\/\/|[a-z][a-z0-9+.-]*:\/\/|data:)/i.test(entry) ||
        (process.platform === "win32" && (/^[\\/]/.test(entry) || /^[a-z]:(?![\\/])/i.test(entry) || entry.slice(path.parse(entry).root.length).includes(":")))) {
      throw new Error(`${label} must be a relative path or a full local file path`);
    }
    const requested = path.resolve(baseDir, entry);
    let candidate = requested;
    let resolved;
    let expected;
    for (let hops = 0; hops <= 32; hops += 1) {
      const parent = assertUsableCwd(path.dirname(candidate), label);
      const leaf = path.join(parent, path.basename(candidate));
      expected = fs.lstatSync(leaf, { bigint: true });
      if (!expected.isSymbolicLink()) {
        if (!expected.isFile()) throw new Error(`${label} is not a regular file`);
        resolved = fs.realpathSync.native(leaf);
        if (process.platform === "win32") resolved = resolved.replace(/^\\\\\?\\(?=[A-Za-z]:)/, "");
        assertLocalWindowsDrive(resolved, label, driveCache);
        break;
      }
      const target = fs.readlinkSync(leaf).replace(/^\\\\\?\\(?=[A-Za-z]:)/, "");
      if (isUncOrDevicePath(target) || /^(?:\\\\|\/\/)/.test(target)) {
        throw new Error(`${label} resolves through a remote/device link`);
      }
      candidate = path.resolve(parent, target);
    }
    if (!resolved) throw new Error(`${label} exceeded maximum symlink depth`);
    const relative = path.relative(baseDir, resolved);
    if (path.relative(requested, resolved) &&
        (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))) {
      throw new Error(`${label} resolves outside cwd through a symlink or junction`);
    }

    const remaining = MAX_DIRECT_TOTAL_BYTES - totalBytes;
    const limit = Math.min(MAX_DIRECT_FILE_BYTES, remaining);
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    const fd = fs.openSync(resolved, flags);
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.dev !== expected.dev || stat.ino !== expected.ino) {
        throw new Error(`${label} changed during validation`);
      }
      const buffer = Buffer.allocUnsafe(Math.min(limit + 1, 8_192));
      const chunks = [];
      let bytes = 0;
      const checkSize = (size) => {
        if (size > MAX_DIRECT_FILE_BYTES) throw new Error(`${label} exceeds ${MAX_DIRECT_FILE_BYTES} bytes`);
        if (size > remaining) throw new Error(`${toolName}: total files payload exceeds ${MAX_DIRECT_TOTAL_BYTES} bytes`);
      };
      checkSize(Number(stat.size));
      while (bytes <= limit) {
        const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, limit + 1 - bytes), null);
        if (n === 0) break;
        bytes += n;
        checkSize(bytes);
        chunks.push(Buffer.from(buffer.subarray(0, n)));
      }
      let content;
      try {
        content = decoder.decode(Buffer.concat(chunks, bytes));
      } catch {
        throw new Error(`${label} is not valid UTF-8 text`);
      }
      totalBytes += bytes;
      loaded.push({
        path: path.isAbsolute(entry) ? requested : path.relative(baseDir, requested).replace(/\\/g, "/"),
        resolvedPath: resolved,
        bytes,
        content,
      });
    } finally {
      fs.closeSync(fd);
    }
  }
  return loaded;
}

/**
 * Direct HTTP SSE turn against Strata `/v1/chat/completions`.
 * Zero Codex overhead; preserves append-only multi-turn message history for ~99% KV cache reuse.
 */
export async function runLocalDirectTurn({
  prompt,
  systemPrompt = "",
  files = [],
  priorMessages = null,
  model = resolveStrataConfig().model,
  baseUrl = resolveStrataConfig().baseUrl,
  reasoningEffort = DEFAULT_DIRECT_REASONING_EFFORT,
  reasoningBudgetTokens = undefined,
  maxTokens = DEFAULT_DIRECT_MAX_TOKENS,
  temperature = 0.0,
  responseFormat = "text",
  timeoutMs = 300_000,
  signal,
  onProgress,
}) {
  if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("subagent_direct: prompt is required");
  }

  const cleanBase = String(baseUrl || DEFAULT_STRATA_BASE_URL).replace(/\/+$/, "").replace(/\/v1$/i, "");
  const endpoint = `${cleanBase}/v1/chat/completions`;
  const effort = normalizeLocalReasoningEffort(reasoningEffort, DEFAULT_DIRECT_REASONING_EFFORT);
  const boundedMaxTokens = Math.min(32768, Math.max(128, Math.floor(Number(maxTokens) || DEFAULT_DIRECT_MAX_TOKENS)));
  const resolvedBudget = resolveLocalReasoningBudgetTokens({
    reasoningEffort: effort,
    maxTokens: boundedMaxTokens,
    reasoningBudgetTokens,
  });

  // Build append-only conversation messages for multi-turn reuse on the same sessionKey.
  let messages;
  if (Array.isArray(priorMessages) && priorMessages.length > 0) {
    messages = [...priorMessages];
    const userContent =
      files.length > 0
        ? `${files.map((f) => `### File: ${f.path}\n\`\`\`\n${f.content}\n\`\`\``).join("\n\n")}\n\n${prompt}`
        : prompt;
    messages.push({ role: "user", content: userContent });
  } else {
    messages = [];
    const sysParts = [];
    if (systemPrompt && systemPrompt.trim()) {
      sysParts.push(systemPrompt.trim());
    } else {
      sysParts.push(
        "You are Qwen4-35B-A3B Compact running locally as a fast, concise engineering helper. Ground answers strictly in provided text; use null for absent fields instead of guessing or substituting neighboring IDs."
      );
    }
    if (files.length > 0) {
      sysParts.push(
        "## Provided Context Files\n\n" +
          files.map((f) => `### File: ${f.path}\n\`\`\`\n${f.content}\n\`\`\``).join("\n\n")
      );
    }
    messages.push({ role: "system", content: sysParts.join("\n\n") });
    messages.push({ role: "user", content: prompt });
  }

  const bodyObj = {
    model,
    messages,
    max_tokens: boundedMaxTokens,
    temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : 0.0,
    reasoning_effort: effort,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (resolvedBudget !== null) {
    bodyObj.reasoning_budget_tokens = resolvedBudget;
  }
  if (responseFormat === "json_object") {
    bodyObj.response_format = { type: "json_object" };
  }

  const startedAt = Date.now();
  const payloadStr = JSON.stringify(bodyObj);

  const response = await new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(endpoint);
    } catch (err) {
      reject(err);
      return;
    }

    const client = parsed.protocol === "https:" ? https : http;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let ttftMs = null;
    const contentParts = [];
    const reasoningParts = [];
    const streamErrors = [];
    let contentChars = 0;
    let reasoningChars = 0;
    let usage = null;
    let timings = null;
    let finishReason = null;
    let doneFrame = false;
    let sseBuffer = "";
    const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);
    const consumeLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) return;
      const dataStr = line.slice(5).trim();
      if (dataStr === "[DONE]") {
        doneFrame = true;
        return;
      }
      let parsedChunk;
      try {
        parsedChunk = JSON.parse(dataStr);
      } catch {
        streamErrors.push({ message: "Malformed JSON in Strata event stream" });
        return;
      }
      if (!isObject(parsedChunk)) return;
      if (parsedChunk.error !== undefined && parsedChunk.error !== null) {
        if (typeof parsedChunk.error === "string" && parsedChunk.error.trim()) {
          streamErrors.push({ type: null, code: null, message: parsedChunk.error.trim() });
        } else if (isObject(parsedChunk.error)) {
          const msg =
            typeof parsedChunk.error.message === "string" && parsedChunk.error.message.trim()
              ? parsedChunk.error.message.trim()
              : JSON.stringify(parsedChunk.error).slice(0, 300);
          streamErrors.push({
            type: typeof parsedChunk.error.type === "string" ? parsedChunk.error.type : null,
            code: typeof parsedChunk.error.code === "string" ? parsedChunk.error.code : null,
            message: msg,
          });
        }
        return;
      }
      if (isObject(parsedChunk.usage)) usage = parsedChunk.usage;
      if (isObject(parsedChunk.timings)) timings = parsedChunk.timings;
      const choice = Array.isArray(parsedChunk.choices) ? parsedChunk.choices[0] : null;
      if (!isObject(choice)) return;
      if (choice.finish_reason != null && choice.finish_reason !== "") {
        if (finishReason && choice.finish_reason !== finishReason) streamErrors.push({ message: "Conflicting terminal SSE frames" });
        finishReason = choice.finish_reason;
      }
      if (!isObject(choice.delta)) return;
      const rc = choice.delta.reasoning_content || choice.delta.reasoning;
      const ct = choice.delta.content;
      if (typeof rc === "string" && rc) {
        ttftMs ??= Date.now() - startedAt;
        reasoningParts.push(rc);
        reasoningChars += rc.length;
        onProgress?.({ phase: "thinking", chars: reasoningChars });
      }
      if (typeof ct === "string" && ct) {
        ttftMs ??= Date.now() - startedAt;
        contentParts.push(ct);
        contentChars += ct.length;
        onProgress?.({ phase: "answering", chars: contentChars });
      }
    };

    const req = client.request(
      parsed,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payloadStr),
        },
      },
      (res) => {
        res.on("error", handleError);
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          const errChunks = [];
          res.on("data", (c) => errChunks.push(c));
          res.on("end", () => {
            clearTimers();
            if (settled) return;
            settled = true;
            const errBody = Buffer.concat(errChunks).toString("utf8").slice(0, 600);
            reject(new Error(`Strata direct HTTP ${res.statusCode}: ${errBody}`));
          });
          return;
        }

        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (settled) return;
          try {
            sseBuffer += chunk;
            const lines = sseBuffer.split(/\r?\n/);
            sseBuffer = lines.pop() ?? "";
            for (const rawLine of lines) consumeLine(rawLine);
          } catch (error) {
            handleError(error);
            res.destroy();
          }
        });

        res.on("end", () => {
          if (settled) return;
          try {
            if (sseBuffer) consumeLine(sseBuffer);
          } catch (error) {
            handleError(error);
            return;
          }
          clearTimers();
          settled = true;
          const durationMs = Date.now() - startedAt;
          const finalContent = contentParts.join("");
          const finalReasoning = reasoningParts.join("");
          const asNumber = (value) => typeof value === "number" || typeof value === "string" ? Number(value) || 0 : 0;
          const promptTokens = asNumber(usage?.prompt_tokens ?? timings?.prompt_n ?? 0);
          const cachedTokens = asNumber(
            usage?.prompt_tokens_details?.cached_tokens ?? timings?.cache_n ?? 0
          );
          const outputTokens = asNumber(usage?.completion_tokens ?? timings?.predicted_n ?? 0);
          const reasoningTokens = asNumber(
            usage?.completion_tokens_details?.reasoning_tokens ?? 0
          );
          const draftN = asNumber(timings?.draft_n ?? 0);
          const draftAccepted = asNumber(timings?.draft_n_accepted ?? 0);

          const normalizedUsage = {
            input_tokens: promptTokens,
            cached_input_tokens: cachedTokens,
            output_tokens: outputTokens,
            reasoning_output_tokens: reasoningTokens,
          };
          const updatedMessages = [...messages, { role: "assistant", content: finalContent }];
          const errors = [];
          if (streamErrors.length > 0) {
            for (const se of streamErrors) {
              const tag = se.code || se.type;
              errors.push(tag ? `Strata stream error (${tag}): ${se.message}` : `Strata stream error: ${se.message}`);
            }
          } else if (!finalContent.trim() && !finalReasoning.trim() && !finishReason) {
            errors.push("Strata returned an empty stream");
          } else if (responseFormat === "json_object") {
            try {
              if (!isObject(JSON.parse(finalContent))) throw new Error("expected a JSON object");
            } catch (error) {
              errors.push(`Strata returned an invalid JSON object: ${error.message}`);
            }
          } else if (!finalContent.trim()) {
            errors.push("Strata returned no answer");
          }

          const complete = (finishReason === "stop" || (doneFrame && finishReason == null)) && streamErrors.length === 0;
          if (!complete && !streamErrors.length) {
            errors.push(finishReason ? `Incomplete response: finish_reason=${finishReason}` : "Missing terminal SSE frame");
          }
          resolve({
            ok: complete && errors.length === 0,
            complete,
            validated: complete && errors.length === 0,
            transportOk: streamErrors.length === 0,
            errors,
            aborted: false,
            timedOut: false,
            model,
            route: "local",
            mode: "direct",
            reasoningEffort: effort,
            reasoningBudgetTokens: resolvedBudget,
            durationMs,
            ttftMs,
            finishReason,
            ...(finishReason === "length" ? { truncated: true } : {}),
            finalMessage: finalContent,
            reasoningText: finalReasoning,
            usage: normalizedUsage,
            timings: timings
              ? {
                  promptPerSecond: timings.prompt_per_second ?? null,
                  decodePerSecond: timings.predicted_per_second ?? null,
                  draftN,
                  draftAccepted,
                  mtpAcceptPct: draftN > 0 ? Number(((draftAccepted / draftN) * 100).toFixed(1)) : null,
                  cacheN: cachedTokens,
                }
              : null,
            messages: updatedMessages,
          });
        });

      }
    );

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            req.destroy(new Error(`Strata direct turn timed out after ${Math.round(timeoutMs / 1000)}s`));
          }, timeoutMs)
        : null;

    const onAbort = () => {
      aborted = true;
      req.destroy(signal.reason instanceof Error ? signal.reason : new Error("Strata direct turn cancelled"));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    function clearTimers() {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }

    function handleError(err) {
      clearTimers();
      if (settled) return;
      settled = true;
      if (timedOut) {
        resolve({
          ok: false,
          aborted: false,
          timedOut: true,
          model,
          route: "local",
          mode: "direct",
          durationMs: Date.now() - startedAt,
          finalMessage: contentParts.join(""),
          errors: [err.message],
        });
        return;
      }
      if (aborted) {
        resolve({
          ok: false,
          aborted: true,
          timedOut: false,
          model,
          route: "local",
          mode: "direct",
          durationMs: Date.now() - startedAt,
          finalMessage: contentParts.join(""),
          errors: [err.message],
        });
        return;
      }
      reject(err);
    }
    req.on("error", handleError);

    req.write(payloadStr);
    req.end();
  });

  return response;
}
