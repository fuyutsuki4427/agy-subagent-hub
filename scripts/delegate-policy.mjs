import { requiredCommandKinds } from "./workflow-guards.mjs";
import { validateInputs } from "./worktree-environment.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const cacheKeys = {
  go: ["GOCACHE", "GOTMPDIR"],
  gradle: ["GRADLE_USER_HOME"],
  cargo: ["CARGO_TARGET_DIR"],
  python: ["PYTHONPYCACHEPREFIX"],
  npm: ["npm_config_cache"],
};

export const delegateOptions = {
  syncTrackedInputs: { type: "boolean", description: "Opt in to temporary read-only tracked requiredInputs from the original checkout. Restored before diff." },
  requiredInputs: { type: "array", items: { type: "string" }, maxItems: 24,
    description: "Detached writer preflight. Require cwd-relative paths. Does not grant copying." },
  deliverables: { type: "array", description: "Required Git changes. Repo-relative file and optional literal expected on an added line.",
    items: { type: "object", additionalProperties: false, required: ["path"], properties: {
      path: { type: "string" }, added: { type: "string", description: "New test name or feature symbol" },
    } } },
  networkGraceSec: { type: "number", minimum: 0, maximum: 180, description: "Cloud reconnect grace 0-180s. Default 180s, or 0 with explicit timeoutSec." },
  verificationMode: { type: "string", enum: ["auto", "static", "targeted", "deferred"],
    description: "Prompt guidance only. targeted requires verificationCommands. Default auto." },
  verificationCommands: { type: "array", items: { type: "string" },
    description: "Only for targeted. Up to 8 explicit verification commands for the worker." },
  isolateCaches: { type: "array", items: { type: "string", enum: Object.keys(cacheKeys) },
    description: "Override automatic build cache isolation. [] disables it. Requires workspace-write." },
  budgetReminders: { type: "boolean", description: "Best-effort steer at 30/15/5% remaining. Default on for turns of at least 300s." },
};

export function validateDelegateOptions(args, delegate = true) {
  if (!delegate && Object.keys(delegateOptions).some(k => args[k] !== undefined)) {
    throw Error("Verification, cache and reminder options require a delegate run");
  }
  if (args.syncTrackedInputs && !args.requiredInputs?.length) throw Error("syncTrackedInputs requires explicit requiredInputs");
  if (args.requiredInputs !== undefined) {
    validateInputs(args.requiredInputs);
    if (args.sandbox !== "workspace-write") throw Error("requiredInputs requires a detached writer");
  }
  if (args.networkGraceSec !== undefined && (!Number.isFinite(args.networkGraceSec) || args.networkGraceSec < 0 || args.networkGraceSec > 180))
    throw Error("networkGraceSec must be between 0 and 180");
  const { verificationMode: mode = "auto", verificationCommands: commands, isolateCaches = [] } = args;
  if (mode === "targeted") {
    if (!commands?.length || commands.length > 8 || commands.some(c => !c.trim() || c.length > 1024 || /[\r\n\0]/.test(c))) {
      throw Error("targeted requires 1-8 single-line verificationCommands (max 1024 characters each)");
    }
    if (args.strictVerification) requiredCommandKinds(commands);
  } else if (commands !== undefined) throw Error("verificationCommands requires targeted mode");
  if (mode !== "auto" && args.preset?.trim().toLowerCase() === "tdd-hardening") throw Error("tdd-hardening requires auto verification");
  if (["static", "deferred"].includes(mode) && args.strictVerification) {
    throw Error("strictVerification requires auto or targeted verification");
  }
  if (args.deliverables !== undefined) {
    if (args.sandbox !== "workspace-write" || !args.deliverables.length || args.deliverables.length > 24) {
      throw Error("deliverables requires 1-24 items on a workspace-write delegate");
    }
    for (const item of args.deliverables) {
      if (item.path.length > 320 || /[\\:\0-\x1f*?]/.test(item.path) ||
          item.path.split("/").some(part => !part || part === "." || part === ".." || /^\.git$/i.test(part) || /[. ]$/.test(part)) ||
          (item.added !== undefined && (!item.added.trim() || item.added.length > 160 || /[\r\n\0]/.test(item.added)))) {
        throw Error("Invalid deliverable: use a repository-relative file path with / and a single-line added literal");
      }
    }
  }
  if (isolateCaches.length && args.sandbox !== "workspace-write") throw Error("isolateCaches requires workspace-write");
}

export function deliveryInstructions(items) {
  if (!items) return "";
  return "\n\n[REQUIRED CHANGES] " + JSON.stringify(items) +
    "\nEach file must change. Include each added literal on a new line of code or a test. Report evidence by file. For any unmet requirement start a line with [UNDELIVERED] and describe it.";
}

// Keep the legacy prompt fallback narrow: running tests alone never implies adding them.
export function declaredOmission(prompt, reply) {
  if (/^\s*\[UNDELIVERED\]/im.test(reply)) return "Worker reported [UNDELIVERED]";
  const request = prompt.replace(/\b(?:do not|don't|never|no need to)\s+(?:add|write|create|implement|include)\b/gi, "")
    .replace(/(?:无需|不要|不必|不需要)(?:新增|添加|编写|补充|增加|补齐)/g, "");
  const asks = /\b(?:add|write|create|implement|include)\s+(?:[\w-]+\s+){0,6}tests?\b/i.test(request) ||
    /(?:新增|添加|编写|补充|增加|补齐)[^\n。；]{0,32}(?:测试|用例)/.test(request);
  const omitted = /\b(?:no (?:new )?(?:[\w-]+ ){0,5}tests? (?:were |was )?(?:added|written)|(?:did not|didn't|could not|couldn't) (?:add|write) (?:[\w-]+ ){0,5}tests?|tests?(?: cases)? (?:were |was )?not (?:added|written))\b/i.test(reply) ||
    /(?:未|没有|没能)(?:能|有)?(?:新增|添加|编写|补充|增加|补齐)[^\n。；]{0,24}(?:测试|用例)/.test(reply);
  return asks && omitted ? "Worker reported missing requested tests" : null;
}

export function verificationInstructions({ verificationMode: mode, verificationCommands }) {
  if (!mode || mode === "auto") return "";
  const rule = mode === "targeted"
    ? "For verification run only these exact commands, without substitutions or extra checks:\n" + verificationCommands.join("\n")
    : (mode === "static"
      ? "Restrict verification to static source, path and diff inspection."
      : "Leave all verification to Gemini. Write requested code and tests without running checks.") +
      " Do not build, compile, run tests, invoke compilers via scripts, install dependencies or create build caches.";
  return "\n\n[VERIFICATION: " + mode + "]\n" + rule +
    "\nDo not work around a blocked check. Report skipped or failed checks and never claim unverified success.";
}

// Decide before the worker starts. Never infer write access for read-only jobs.
export function buildTools(args, cwd, sandbox) {
  if (sandbox !== "workspace-write") return [];
  if (args.isolateCaches !== undefined) return args.isolateCaches;
  if (["static", "deferred"].includes(args.verificationMode)) return [];
  const commands = (args.verificationCommands ?? []).join("\n");
  const tools = new Set();
  const markers = {
    cargo: ["Cargo.toml", "src-tauri/Cargo.toml"],
    go: ["go.mod", "go.work"],
    python: ["pyproject.toml", "setup.py", "requirements.txt"],
    npm: ["package.json"],
    gradle: ["build.gradle", "build.gradle.kts", "gradlew"],
  };
  for (const [tool, names] of Object.entries(markers)) {
    const explicit = new RegExp("\\b" + tool + (tool === "gradle" ? "w?" : "") + "\\b", "i").test(commands);
    // A cold Gradle home or npm download cache can break offline builds.
    if (["gradle", "npm"].includes(tool) && (!explicit || /--offline\b/.test(commands))) continue;
    if (explicit || names.some(name => fs.existsSync(path.join(cwd, name)))) tools.add(tool);
  }
  return [...tools];
}

export function createBuildCache(tools, repoRoots) {
  if (!tools?.length) return null;
  const base = fs.realpathSync.native(os.tmpdir());
  for (const repo of repoRoots.filter(Boolean)) {
    const rel = path.relative(fs.realpathSync.native(repo), base);
    if (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep)) {
      throw Error("Temporary cache location is inside the project");
    }
  }
  const root = fs.mkdtempSync(path.join(base, "hub-cache-"));
  const env = {};
  // Large builds can produce thousands of files. Keep unrelated MCP calls responsive.
  const cleanup = () => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 2 });
  try {
    for (const tool of new Set(tools)) {
      for (const key of cacheKeys[tool]) {
        // Node keeps the first case-insensitive match when spawning on Windows.
        if (process.platform === "win32") {
          for (const inherited of Object.keys(process.env)) {
            if (inherited !== key && inherited.toUpperCase() === key.toUpperCase()) env[inherited] = undefined;
          }
        }
        env[key] = path.join(root, key);
        fs.mkdirSync(env[key]);
      }
    }
    return { root, env, cleanup };
  } catch (err) {
    fs.rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

const reminders = [
  [30, "Prioritize core changes and limit exploration."],
  [15, "Stop optional investigation and avoid starting long checks."],
  [5, "Wrap up now. Report completed work, missing checks and remaining risks."],
];

export function scheduleReminders({ deadlineAt, getDeadline = () => deadlineAt, budgetMs, signal, steer, log, sent }) {
  let timer;
  let stopped = false;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  };
  const tick = async () => {
    if (stopped || signal.aborted) return;
    const remaining = getDeadline() - Date.now();
    if (remaining <= 0) return stop();
    const due = reminders.filter(([pct]) => !sent.has(pct) && remaining <= budgetMs * pct / 100);
    if (due.length) {
      for (const [pct] of due) sent.add(pct);
      const [pct, hint] = due.at(-1);
      try {
        await steer("[Time budget] About " + Math.ceil(remaining / 1000) + "s left. " + hint +
          " Respect the original scope, verification rules and response format.");
        if (!stopped) log(pct + "% reminder delivered");
      } catch {
        if (!stopped) log(pct + "% reminder unavailable");
      }
    }
    if (stopped) return;
    const next = reminders.find(([pct]) => !sent.has(pct));
    if (!next) return stop();
    const delay = getDeadline() - Date.now() - budgetMs * next[0] / 100;
    timer = setTimeout(tick, Math.max(1, Math.min(2_147_483_647, Math.ceil(delay))));
    timer.unref?.();
  };
  signal.addEventListener("abort", stop, { once: true });
  void tick();
  return stop;
}

// A clean tracked file must have been restored by the guarded Git checkout.
// Never exempt ignored files, deny rules, explicit edits, or stale snapshots.
export function restoredSchemas({ violations, reverted, remaining, before, cargoObserved, edits }) {
  const recovered = new Set();
  if (!cargoObserved || !before?.head || !remaining) return recovered;
  const restored = new Set(reverted.filter(x => x.action === "restored_from_base").map(x => x.path));
  for (const v of violations) {
    if (v.reason !== "outside_allowed" || v.status !== "M" || v.committedInTurn || v.oldPath ||
        !restored.has(v.path) || before.entries.has(v.path) ||
        remaining.some(x => x.path === v.path || x.oldPath === v.path) ||
        edits.some(x => x.path === v.path)) continue;
    if (!/^(?:(?:.*\/)?src-tauri\/)?gen\/schemas\/(?:windows|desktop)-schema\.json$/.test(v.path)) continue;
    const dir = path.resolve(before.repoRoot, path.dirname(v.path), "../..");
    if (["Cargo.toml", "tauri.conf.json", "build.rs"].every(name => fs.existsSync(path.join(dir, name)))) {
      recovered.add(v.path);
    }
  }
  return recovered;
}

export function scopeSample(items, format) {
  const sample = items.slice(0, 8).map(x => format(x).slice(0, 240)).join(", ");
  return sample + (items.length > 8 ? " … (see scope_audits)" : "");
}

export function resolveVerification(args, grant) {
  const aliases = grant?.verificationAliases;
  if (!aliases || !Array.isArray(args.verificationCommands)) return args;
  return { ...args, verificationCommands: args.verificationCommands.map(cmd =>
    Object.hasOwn(aliases, cmd) ? aliases[cmd] : cmd) };
}
