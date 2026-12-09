import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_EOF_GRACE_MS = 6_000;
export const DEFAULT_DISPOSE_GRACE_MS = 3_000;
export const STDERR_TAIL_BYTES = 4_096;
const MIN_WINDOWS_TREE_KILL_MS = 4_000;

function resolveWindowsNpmShim(argv, cwd) {
  if (process.platform !== "win32" || !/\.cmd$/i.test(argv[0])) return argv;
  const shim = path.resolve(cwd || process.cwd(), argv[0]);
  const source = fs.readFileSync(shim, "utf8");
  const entry = /"(?:%dp0%[\\/]|%~dp0)([^"%\r\n]+\.[cm]?js)"\s+%\*/i.exec(source)?.[1];
  const entryPath = entry && path.resolve(path.dirname(shim), entry);
  if (!entryPath || path.isAbsolute(entry) || !fs.existsSync(entryPath) || !fs.statSync(entryPath).isFile()) {
    throw new Error(`codex-subagent: could not resolve the Node.js entry point of npm shim ${shim}`);
  }
  const bundledNode = path.join(path.dirname(shim), "node.exe");
  return [fs.existsSync(bundledNode) ? bundledNode : process.execPath, entryPath, ...argv.slice(1)];
}

function waitForStreamEnd(stream) {
  if (!stream || stream.readableEnded || stream.destroyed) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const settle = () => {
      stream.off("end", settle);
      stream.off("close", settle);
      stream.off("error", settle);
      resolve();
    };
    stream.once("end", settle);
    stream.once("close", settle);
    stream.once("error", settle);
  });
}

/**
 * Strip ANSI / control characters and redact lines that look like secrets/tokens.
 * @param {string} text
 * @returns {string}
 */
export function cleanDiagnosticText(text) {
  if (typeof text !== "string" || !text) return "";
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\p{Cc}\p{Cf}]/gu, (char) => (char === "\n" || char === "\t" ? char : ""))
    .split(/\r?\n/)
    .map((line) =>
      /authorization|bearer|credential|secret|password|token|api[-_ ]?key|cookie|private[-_ ]?key/i.test(line)
        ? "[redacted]"
        : line
    )
    .join("\n")
    .trim();
}

/**
 * Create a rolling 4KB stderr tail accumulator to bound memory and sanitize diagnostics.
 * @param {number} [maxBytes]
 */
export function createStderrTailBuffer(maxBytes = STDERR_TAIL_BYTES) {
  let buf = Buffer.alloc(0);
  let truncated = false;
  return {
    append(chunk) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      if (bytes.length === 0) return;
      if (buf.length + bytes.length > maxBytes) {
        truncated = true;
      }
      buf = Buffer.concat([buf, bytes.subarray(-maxBytes)]).subarray(-maxBytes);
    },
    reset() {
      buf = Buffer.alloc(0);
      truncated = false;
    },
    text() {
      const raw = buf.toString("utf8");
      const aligned = truncated ? raw.replace(/^[^\n]*(?:\n|$)/, "") : raw;
      return cleanDiagnosticText(aligned);
    },
  };
}

/**
 * Windows-safe subprocess wrapper:
 * - Listens on `exit` + bounded pipe drain (never hangs on inherited grandchild handles)
 * - Uses `taskkill /pid <pid> /T /F` on Windows to tear down the entire process tree
 * - Guards stdio streams against uncaught error events during teardown
 */
export function spawnSubprocess({ argv, cwd, graceMs = DEFAULT_DISPOSE_GRACE_MS, env = {} }) {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new Error("codex-subagent: spawn argv must be a non-empty array");
  }

  const mergedEnv = { ...process.env };
  for (const [key, value] of Object.entries(env ?? {})) {
    if (value === undefined) {
      delete mergedEnv[key];
    } else {
      mergedEnv[key] = String(value);
    }
  }

  const [executable, ...args] = resolveWindowsNpmShim(argv, cwd);
  const child = spawn(executable, args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: mergedEnv,
    windowsHide: true,
    detached: process.platform !== "win32",
  });

  child.stdin?.on("error", () => {});
  child.stdout?.on("error", () => {});
  child.stderr?.on("error", () => {});

  const pipeDrainMs = Number.isFinite(graceMs) && graceMs > 0 ? Math.min(graceMs, 1000) : 500;
  const outputClosed = Promise.all([waitForStreamEnd(child.stdout), waitForStreamEnd(child.stderr)]);

  let settled = false;
  let exited = false;
  let spawnError;
  let treeKillFinished = true;
  let treeKillConfirmed = true;
  let treeKillEverFailed = false;
  let resolveDoneOnExit;
  const exitWaiters = new Set();

  const isExitReady = () => exited && treeKillFinished;

  const maybeResolveWaiters = () => {
    if (!isExitReady()) return;
    resolveDoneOnExit?.();
    const confirmed = treeKillConfirmed;
    for (const entry of exitWaiters) {
      entry.resolve(confirmed);
    }
    exitWaiters.clear();
  };

  const rejectWaiters = (error) => {
    for (const entry of exitWaiters) {
      entry.reject(error);
    }
    exitWaiters.clear();
  };

  const done = new Promise((resolve, reject) => {
    let pipeDrainTimer;

    const finishSuccess = (outcome) => {
      if (settled) return;
      settled = true;
      if (pipeDrainTimer !== undefined) {
        clearTimeout(pipeDrainTimer);
        pipeDrainTimer = undefined;
      }
      resolve(outcome);
    };

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      exited = true;
      treeKillFinished = true;
      spawnError = error;
      if (pipeDrainTimer !== undefined) {
        clearTimeout(pipeDrainTimer);
        pipeDrainTimer = undefined;
      }
      rejectWaiters(error);
      reject(error);
    });

    child.once("exit", (exitCode, signal) => {
      exited = true;
      const outcome = { exitCode, signal };
      let drained = false;
      resolveDoneOnExit = () => {
        if (drained && treeKillFinished) finishSuccess(outcome);
      };
      maybeResolveWaiters();

      pipeDrainTimer = setTimeout(() => {
        pipeDrainTimer = undefined;
        try {
          child.stdout?.destroy();
        } catch {}
        try {
          child.stderr?.destroy();
        } catch {}
        drained = true;
        resolveDoneOnExit();
      }, pipeDrainMs);
      pipeDrainTimer.unref?.();

      outputClosed.then(() => {
        drained = true;
        resolveDoneOnExit();
      });
    });
  });

  done.catch(() => {});

  const waitForExit = (signal) => {
    if (spawnError) return Promise.reject(spawnError);
    if (isExitReady()) return Promise.resolve(treeKillConfirmed);
    if (signal?.aborted) return Promise.resolve(false);

    return new Promise((resolve, reject) => {
      let onAbort;
      const cleanup = () => {
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
          onAbort = undefined;
        }
      };
      const entry = {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      };
      exitWaiters.add(entry);
      if (signal) {
        onAbort = () => {
          if (!exitWaiters.delete(entry)) return;
          cleanup();
          resolve(false);
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  };

  const terminate = () => {
    if (!treeKillFinished || spawnError) return;
    const pid = child.pid;
    if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
      if (exited) return;
      treeKillFinished = false;
      treeKillConfirmed = false;
      {
        let finished = false;
        let killer;
        let safetyTimer;
        const finishTreeKill = (confirmed) => {
          if (finished) return;
          finished = true;
          if (safetyTimer !== undefined) {
            clearTimeout(safetyTimer);
            safetyTimer = undefined;
          }
          if (!confirmed) {
            treeKillEverFailed = true;
            if (!exited) {
              try {
                child.kill();
              } catch {}
            }
          }
          treeKillConfirmed = Boolean(confirmed);
          treeKillFinished = true;
          maybeResolveWaiters();
        };

        try {
          killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
          killer.once("error", () => finishTreeKill(false));
          killer.once("exit", (code) => {
            const confirmed = code === 0 || (code === 128 && exited && !treeKillEverFailed);
            finishTreeKill(confirmed);
          });
          killer.unref?.();

          const safetyMs = Math.max(graceMs || 0, MIN_WINDOWS_TREE_KILL_MS);
          safetyTimer = setTimeout(() => {
            try {
              killer?.kill();
            } catch {}
            finishTreeKill(false);
          }, safetyMs);
          safetyTimer.unref?.();
        } catch {
          finishTreeKill(false);
        }
      }
    } else if (pid > 0) {
      const signalGroup = (signal) => {
        try {
          process.kill(-pid, signal);
          return true;
        } catch (error) {
          if (error?.code !== "ESRCH" && !exited && signal !== 0) {
            try { child.kill(signal); } catch {}
          }
          return error?.code !== "ESRCH";
        }
      };
      if (!signalGroup("SIGTERM")) return;
      treeKillFinished = false;
      const killDelay = Number.isFinite(graceMs) && graceMs > 0 ? Math.min(graceMs, 5000) : 3000;
      const deadline = Date.now() + killDelay;
      const timer = setInterval(() => {
        const alive = signalGroup(0);
        if (alive && Date.now() < deadline) return;
        if (alive) signalGroup("SIGKILL");
        clearInterval(timer);
        treeKillFinished = true;
        maybeResolveWaiters();
      }, Math.min(50, killDelay));
    }
  };

  return {
    pid: typeof child.pid === "number" ? child.pid : -1,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    done,
    waitForExit,
    terminate,
  };
}

async function waitForExitWithin(child, ms) {
  if (!child || child.pid <= 0) return true;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  timer.unref?.();
  try {
    return await child.waitForExit(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Gracefully shut down a stdio child: close stdin and wait `eofGraceMs` for self-exit,
 * escalating to process-tree termination only if needed.
 */
export async function disposeCodexChild(
  wire,
  child,
  { eofGraceMs = DEFAULT_EOF_GRACE_MS, disposeGraceMs = DEFAULT_DISPOSE_GRACE_MS } = {}
) {
  let outcome;
  const donePromise = child.done.then(
    (value) => {
      outcome = value;
      return value;
    },
    () => undefined
  );

  if (child.pid <= 0) {
    wire?.close?.();
    await donePromise;
    return { terminated: false, outcome };
  }

  try {
    child.stdin?.end();
  } catch {}

  const exitedOnEof = await waitForExitWithin(child, eofGraceMs);
  if (exitedOnEof) {
    await donePromise;
    wire?.close?.();
    return { terminated: false, outcome };
  }

  wire?.close?.();
  child.terminate();
  const boundedGrace = Number.isFinite(disposeGraceMs) && disposeGraceMs > 0 ? disposeGraceMs : DEFAULT_DISPOSE_GRACE_MS;
  const treeGrace = process.platform === "win32" ? Math.max(boundedGrace, MIN_WINDOWS_TREE_KILL_MS) : boundedGrace;
  await waitForExitWithin(child, treeGrace + 500);
  await Promise.race([
    donePromise,
    new Promise((resolve) => {
      const t = setTimeout(resolve, 1000);
      t.unref?.();
    }),
  ]);
  return { terminated: true, outcome };
}
