import { auditInstructions, validateAuditRequest } from "./audit-policy.mjs";
import { createCommandHealth } from "./command-diagnostics.mjs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateLocalImages, validateOutputSchema } from "./local-path-guard.mjs";
import {
  buildLocalProviderOverrides,
  ensureLocalInstructionsFile,
  ensureLocalModelCatalog,
  normalizeLocalReasoningEffort,
  resolveStrataConfig,
} from "./local-strata.mjs";
import {
  DEFAULT_AUDIT_MODEL,
  DEFAULT_AUDIT_REASONING_EFFORT,
  DEFAULT_AUDIT_RELAY_MODEL,
  DEFAULT_RELAY_MODEL,
  DEFAULT_SUBSCRIPTION_MODEL,
  parseModelRequest,
} from "./routing-policy.mjs";
import { createStderrTailBuffer, spawnSubprocess } from "./subprocess-utils.mjs";

export const DEFAULT_MODEL = DEFAULT_SUBSCRIPTION_MODEL;
export const DEFAULT_FALLBACK_MODEL = DEFAULT_RELAY_MODEL;
export const DEFAULT_REASONING_EFFORT = "medium";
export { DEFAULT_AUDIT_MODEL, DEFAULT_AUDIT_RELAY_MODEL, DEFAULT_AUDIT_REASONING_EFFORT };
// Backward-compatible aliases
export const LOCKED_MODEL = DEFAULT_MODEL;
export const LOCKED_REASONING_EFFORT = DEFAULT_REASONING_EFFORT;

export const ALLOWED_REASONING_EFFORTS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

/**
 * Resolve optional model input (or shorthand alias) to a concrete model ID.
 * - Explicit `my-codex/...` or custom `<provider>/...` IDs are preserved unless `targetRoute === "subscription"`
 *   explicitly switches a dual-route `my-codex/...` model to its official subscription counterpart.
 * - Luna always resolves to the my-codex relay.
 * - Shorthands (`sol`, `astra`, `terra`) resolve to official Plus IDs by default, or `my-codex/...` when
 *   `targetRoute === "relay"`.
 * @param {string} [model]
 * @param {{ targetRoute?: "subscription" | "relay" }} [opts]
 * @returns {string}
 */
export function normalizeModel(model, { targetRoute = "auto" } = {}) {
  const spec = parseModelRequest(model);
  if (spec.isLocal || targetRoute === "local") {
    return spec.localModel ?? spec.relayModel ?? "qwen4-35b-a3b-compact";
  }
  if (spec.explicitChannel === "custom") {
    return spec.relayModel;
  }
  if (spec.explicitChannel === "relay") {
    return targetRoute === "subscription" && spec.officialModel ? spec.officialModel : spec.relayModel;
  }
  if (targetRoute === "relay") {
    return spec.relayModel;
  }
  return spec.officialModel ?? spec.relayModel;
}

/**
 * Validate and normalize optional reasoning effort level.
 * @param {string} [effort]
 * @param {string} [fallback]
 * @returns {string}
 */
export function normalizeReasoningEffort(effort, fallback = DEFAULT_REASONING_EFFORT) {
  if (typeof effort !== "string" || !effort.trim()) {
    return fallback;
  }
  const normalized = effort.trim().toLowerCase();
  if (!ALLOWED_REASONING_EFFORTS.has(normalized)) {
    throw new Error(
      `Unsupported reasoningEffort: ${effort}. Expected one of: ${[...ALLOWED_REASONING_EFFORTS].join(", ")}.`
    );
  }
  return normalized;
}

let cachedCodexExe = null;
let cachedCodexEnvOverride = undefined;

/**
 * Resolve local codex.exe without enumerating protected WindowsApps parent directory.
 * @returns {string} Absolute path to the Codex executable or npm shim.
 */
export function resolveCodexExecutable() {
  const envPath = process.env.CODEX_EXE_PATH;
  if (envPath && fs.existsSync(envPath)) {
    return envPath;
  }
  if (
    cachedCodexExe &&
    cachedCodexEnvOverride === envPath &&
    fs.existsSync(cachedCodexExe)
  ) {
    return cachedCodexExe;
  }

  // 1. Check ~/.codex/config.toml CODEX_CLI_PATH (written by Codex Desktop App)
  const configTomlPath = path.join(os.homedir(), ".codex", "config.toml");
  if (fs.existsSync(configTomlPath)) {
    const content = fs.readFileSync(configTomlPath, "utf8");
    const match = content.match(/CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]/);
    if (match && match[1] && fs.existsSync(match[1])) {
      cachedCodexExe = match[1];
      cachedCodexEnvOverride = envPath;
      return match[1];
    }
  }

  // 2. Query HKCU AppModel repository registry for OpenAI.Codex_* MSIX package root
  if (process.platform === "win32") {
    try {
      const psScript = [
        "$pkgs = Get-ChildItem 'HKCU:\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages' -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -like 'OpenAI.Codex_*' } | Sort-Object PSChildName -Descending",
        "foreach ($p in $pkgs) { $root = (Get-ItemProperty $p.PSPath -ErrorAction SilentlyContinue).PackageRootFolder; if ($root) { $exe = Join-Path $root 'app\\resources\\codex.exe'; if (Test-Path $exe) { $exe; break } } }",
      ].join("; ");
      const found = execFileSync("powershell.exe", ["-NoProfile", "-Command", psScript], {
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
      }).trim();
      if (found && fs.existsSync(found)) {
        cachedCodexExe = found;
        cachedCodexEnvOverride = envPath;
        return found;
      }
    } catch {
      // Fallback to PATH lookup below
    }
  }

  // 3. Check PATH
  try {
    const whereCmd = process.platform === "win32" ? "where.exe" : "which";
    const candidates = execFileSync(whereCmd, ["codex"], {
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
    })
      .split(/\r?\n/)
      .map((candidate) => candidate.trim())
      .filter((candidate) => candidate && fs.existsSync(candidate));
    const resolved = process.platform === "win32"
      ? candidates.find((candidate) => /\.exe$/i.test(candidate)) ?? candidates.find((candidate) => /\.cmd$/i.test(candidate))
      : candidates[0];
    if (resolved) {
      cachedCodexExe = resolved;
      cachedCodexEnvOverride = envPath;
      return resolved;
    }
  } catch {
    // Ignore
  }

  throw new Error(
    "Could not locate codex.exe. Ensure OpenAI Codex Desktop is installed or set CODEX_EXE_PATH."
  );
}

const DISABLED_FEATURES = [
  "plugins",
  "apps",
  "hooks",
  "browser_use",
  "memories",
];

const DEFAULT_WINDOWS_SANDBOX_CLI_DIRS = [];

// The offline sandbox compares shell proxy ports with its provisioned firewall
// rules. A GUI parent may omit the proxy variables inherited by Codex Desktop.
function hasProxyOverride(env) {
  return Object.keys(env).some(key => /^(?:http|https|all)_proxy$/i.test(key));
}

export function sandboxProxyOverride(env, ports, settings) {
  if (hasProxyOverride(env)) return;
  if (!Array.isArray(ports) || ports.length !== 1) return;
  if (!/^\s*ProxyEnable\s+REG_DWORD\s+0x1\s*$/im.test(settings)) return;
  const match = /^\s*ProxyServer\s+REG_SZ\s+127\.0\.0\.1:(\d{1,5})\s*$/im.exec(settings);
  const port = Number(match?.[1]);
  if (port !== ports[0] || port < 1 || port > 65535) return;
  return 'shell_environment_policy.set.HTTP_PROXY="http://127.0.0.1:' + port + '"';
}

function windowsSandboxProxy() {
  if (process.platform !== "win32" || hasProxyOverride(process.env)) return;
  const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(home, ".sandbox", "setup_marker.json"), "utf8"));
    if (marker.proxy_ports?.length !== 1) return;
    const settings = execFileSync(path.join(process.env.SystemRoot, "System32", "reg.exe"), [
      "query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings", "/f", "Proxy*", "/v",
    ], { encoding: "utf8", windowsHide: true, timeout: 1000, stdio: ["ignore", "pipe", "ignore"] });
    return sandboxProxyOverride(process.env, marker.proxy_ports, settings);
  } catch {
    // Older Codex builds and managed desktops may not expose either source.
    return undefined;
  }
}

/**
 * Resolve sandbox-readable CLI tool directories via `SUBAGENT_EXTRA_PATH` or `CODEX_EXTRA_PATH`
 * so Windows sandboxed subagents can run extra CLI binaries (e.g. `rg.exe`, `rtk.exe`, `python.exe`)
 * without mutating system/user Windows PATH or AppData ACLs.
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {{ extraDirs: string[], hasSandboxRtk: boolean, envPatch: Record<string, string> }}
 */
export function resolveSandboxCliEnv(baseEnv = process.env) {
  const rawExtra =
    (typeof baseEnv?.SUBAGENT_EXTRA_PATH === "string" && baseEnv.SUBAGENT_EXTRA_PATH) ||
    (typeof baseEnv?.CODEX_EXTRA_PATH === "string" ? baseEnv.CODEX_EXTRA_PATH : "");
  const candidates = rawExtra
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  if (process.platform === "win32") {
    for (const dir of DEFAULT_WINDOWS_SANDBOX_CLI_DIRS) {
      if (!candidates.some((c) => c.toLowerCase() === dir.toLowerCase())) {
        candidates.push(dir);
      }
    }
  }

  const existingDirs = candidates.filter((dir) => {
    try {
      return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
  const rtkBin = process.platform === "win32" ? "rtk.exe" : "rtk";
  const hasSandboxRtk = existingDirs.some((dir) => {
    try {
      return fs.existsSync(path.join(dir, rtkBin));
    } catch {
      return false;
    }
  });
  if (existingDirs.length === 0) {
    return { extraDirs: [], hasSandboxRtk: false, envPatch: {} };
  }

  const pathKey = Object.keys(baseEnv || {}).find((k) => k.toLowerCase() === "path") || "PATH";
  const currentPath = String(baseEnv?.[pathKey] || "");
  const currentEntries = currentPath
    .split(path.delimiter)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const toPrepend = existingDirs.filter((dir) => !currentEntries.includes(dir.toLowerCase()));
  const envPatch = toPrepend.length > 0
    ? { [pathKey]: `${toPrepend.join(path.delimiter)}${currentPath ? path.delimiter + currentPath : ""}` }
    : {};
  return { extraDirs: existingDirs, hasSandboxRtk, envPatch };
}

let cachedMcpServers = { path: null, mtimeMs: -1, names: [] };

/**
 * Read ~/.codex/config.toml to discover configured [mcp_servers.<name>] (including quoted keys)
 * so we can cleanly disable heavy desktop tools for fast, isolated subagent runs.
 * @returns {string[]}
 */
export function discoverMcpServerNames() {
  const codexHome = process.env.CODEX_HOME
    ? path.resolve(process.env.CODEX_HOME)
    : path.join(os.homedir(), ".codex");
  const configTomlPath = path.join(codexHome, "config.toml");

  if (!fs.existsSync(configTomlPath)) {
    return [];
  }
  try {
    const st = fs.statSync(configTomlPath);
    if (cachedMcpServers.path === configTomlPath && cachedMcpServers.mtimeMs === st.mtimeMs) {
      return cachedMcpServers.names;
    }
    const content = fs.readFileSync(configTomlPath, "utf8");
    const mcpServerNames = new Set();
    for (const m of content.matchAll(/^\[mcp_servers\.(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([A-Za-z0-9_-]+))(?:\.[^\]]+)?\]/gm)) {
      const key = m[1] || m[2] || m[3];
      if (key) mcpServerNames.add(key);
    }
    const sorted = [...mcpServerNames].sort();
    cachedMcpServers = { path: configTomlPath, mtimeMs: st.mtimeMs, names: sorted };
    return sorted;
  } catch {
    return [];
  }
}

/**
 * Build lightweight -c overrides and --disable feature flags so Codex stays on Magpie gateway
 * without loading heavy desktop MCPs, hooks, or Electron/browser plugins.
 * @param {string} [reasoningEffort]
 * @param {{ includeReasoningEffort?: boolean }} [opts]
 * @returns {{ configOverrides: string[], featureDisables: string[] }}
 */
export function buildLaunchFlags(
  reasoningEffort = DEFAULT_REASONING_EFFORT,
  { includeReasoningEffort = true } = {}
) {
  const mcpServerNames = discoverMcpServerNames();
  const configOverrides = [];
  if (includeReasoningEffort) {
    configOverrides.push(`model_reasoning_effort="${reasoningEffort}"`);
  }
  configOverrides.push("notify=[]");
  const proxy = windowsSandboxProxy();
  if (proxy) configOverrides.push(proxy);
  for (const name of mcpServerNames) {
    const tomlKey = /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
    configOverrides.push(`mcp_servers.${tomlKey}.enabled=false`);
  }
  const { hasSandboxRtk } = resolveSandboxCliEnv();
  const enableHooks =
    process.env.CODEX_DISABLE_HOOKS !== "1" &&
    (hasSandboxRtk || process.env.CODEX_ENABLE_HOOKS === "1");
  const featureDisables = enableHooks
    ? DISABLED_FEATURES.filter((feat) => feat !== "hooks")
    : [...DISABLED_FEATURES];
  return {
    configOverrides,
    featureDisables,
  };
}

// Apply last so provider overrides and user config cannot change the task policy.
export function postTurnCompactArgs(ephemeral) {
  return ["-c", `model_post_turn_compact_threshold_percent=${ephemeral ? 0 : 80}`];
}

function buildBaseExecArgs(resolvedModel, resolvedEffort, extraConfigOverrides = []) {
  const { configOverrides, featureDisables } = buildLaunchFlags(resolvedEffort);
  const args = ["exec", "-m", resolvedModel];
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

/**
 * Compute cache hit ratio and reasoning output share for observability.
 * @param {object|null} usage
 */
export function computeTelemetry(usage) {
  if (!usage) return null;
  const input = Number(usage.input_tokens || 0);
  const cached = Number(usage.cached_input_tokens || 0);
  const output = Number(usage.output_tokens || 0);
  const reasoning = Number(usage.reasoning_output_tokens || 0);
  const uncachedInput = Math.max(0, input - cached);
  return {
    uncached_input_tokens: uncachedInput,
    cache_hit_ratio: input > 0 ? Number((cached / input).toFixed(4)) : 0,
    reasoning_share: output > 0 ? Number((reasoning / output).toFixed(4)) : 0,
  };
}

/**
 * Parse JSONL event stream emitted by `codex exec --json`.
 * @param {string} rawStdout
 */
export function parseJsonlEvents(rawStdout) {
  const health = createCommandHealth();
  const lines = rawStdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
  let threadId = null;
  let usage = null;
  let turnCount = 0;
  const messages = [];
  const reasoning = [];
  const actions = [];
  const errors = [];
  const nonJsonLines = [];

  for (const line of lines) {
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      nonJsonLines.push(line);
      continue;
    }
    if (evt.type === "thread.started" && evt.thread_id) {
      threadId = evt.thread_id;
    } else if (evt.type === "turn.completed" && evt.usage) {
      turnCount += 1;
      if (!usage) {
        usage = { ...evt.usage };
      } else {
        usage = {
          input_tokens: (usage.input_tokens || 0) + (evt.usage.input_tokens || 0),
          cached_input_tokens: (usage.cached_input_tokens || 0) + (evt.usage.cached_input_tokens || 0),
          cache_write_input_tokens:
            (usage.cache_write_input_tokens || 0) + (evt.usage.cache_write_input_tokens || 0),
          output_tokens: (usage.output_tokens || 0) + (evt.usage.output_tokens || 0),
          reasoning_output_tokens:
            (usage.reasoning_output_tokens || 0) + (evt.usage.reasoning_output_tokens || 0),
        };
      }
    } else if (evt.type === "error" && evt.message) {
      errors.push(evt.message);
    } else if (evt.type === "turn.failed" && evt.error?.message) {
      errors.push(evt.error.message);
    } else if (evt.type === "item.completed" && evt.item) {
      const item = evt.item;
      health.observe(item);
      if (item.type === "agent_message" && item.text) {
        messages.push(item.text);
      } else if (item.type === "reasoning" && item.text) {
        reasoning.push(item.text);
      } else if (item.type === "error" && item.message) {
        if (!item.message.includes("unrecognized configuration setting")) {
          errors.push(item.message);
        }
      } else if (item.type) {
        actions.push({
          type: item.type,
          status: item.status,
          command: item.command,
          aggregated_output: item.aggregated_output,
        });
      }
    }
  }

  const failure = health.failure();
  return {
    threadId,
    turnCount,
    actionCount: actions.length,
    ...(failure ? { failure } : {}),
    finalMessage: messages.at(-1) ?? "",
    allMessages: messages,
    reasoning,
    actions,
    usage,
    telemetry: computeTelemetry(usage),
    errors,
    rawStdoutPreview: nonJsonLines.length > 0 ? nonJsonLines.join("\n").slice(0, 800) : "",
  };
}

/**
 * Execute a Codex subagent task via `codex exec` (CLI fallback & direct runner).
 */
export function runCodexExec({
  prompt,
  images = [],
  outputSchema,
  cwd = process.cwd(),
  sandbox = "read-only",
  ephemeral = true,
  resumeThreadId,
  model,
  reasoningEffort,
  extraConfigOverrides = [],
  timeoutMs = 300_000,
  signal,
  onEvent,
}) {
  if (!prompt || !prompt.trim()) {
    throw new Error("prompt is required");
  }
  const allowedSandboxes = new Set(["read-only", "workspace-write"]);
  if (!allowedSandboxes.has(sandbox)) {
    throw new Error(`Unsupported sandbox mode: ${sandbox}. Use read-only or workspace-write.`);
  }

  const codexExe = resolveCodexExecutable();
  const resolvedCwd = path.resolve(cwd);
  const resolvedModel = normalizeModel(model);
  const resolvedEffort = normalizeReasoningEffort(reasoningEffort);
  const validatedImages = validateLocalImages(images, resolvedCwd, { toolName: "codex-runner" });
  const validatedSchema = validateOutputSchema(outputSchema, "codex-runner");
  const hasResume = resumeThreadId !== undefined && resumeThreadId !== null && String(resumeThreadId).trim() !== "";
  if (hasResume && validatedSchema !== undefined) {
    throw new Error("codex-runner: outputSchema is not supported on CLI exec resume; use MCP subagent_delegate instead.");
  }

  let schemaFilePath = null;
  if (validatedSchema !== undefined) {
    const tempRoot = process.env.SUBAGENT_HUB_DATA_DIR
      ? path.resolve(process.env.SUBAGENT_HUB_DATA_DIR)
      : os.tmpdir();
    fs.mkdirSync(tempRoot, { recursive: true });
    schemaFilePath = path.join(tempRoot, `codex-schema-${process.pid}-${randomUUID()}.json`);
    fs.writeFileSync(schemaFilePath, JSON.stringify(validatedSchema), "utf8");
  }

  let args;
  if (hasResume) {
    const cleanThreadId = String(resumeThreadId).trim();
    if (/[\r\n\0]/.test(cleanThreadId) || cleanThreadId.startsWith("-")) {
      if (schemaFilePath) try { fs.unlinkSync(schemaFilePath); } catch {}
      throw new Error("Invalid resumeThreadId.");
    }
    const { configOverrides, featureDisables } = buildLaunchFlags(resolvedEffort);
    args = ["exec", "resume", "-m", resolvedModel];
    for (const cfg of [...configOverrides, ...extraConfigOverrides]) {
      args.push("-c", cfg);
    }
    for (const feat of featureDisables) {
      args.push("--disable", feat);
    }
    for (const img of validatedImages) {
      args.push("-i", img);
    }
    args.push(...postTurnCompactArgs(false), "--skip-git-repo-check", "--json", cleanThreadId, "-");
  } else {
    args = buildBaseExecArgs(resolvedModel, resolvedEffort, extraConfigOverrides);
    args.push(...postTurnCompactArgs(ephemeral), "-s", sandbox);
    if (ephemeral) {
      args.push("--ephemeral");
    }
    for (const img of validatedImages) {
      args.push("-i", img);
    }
    if (schemaFilePath) {
      args.push("--output-schema", schemaFilePath);
    }
    args.push("--skip-git-repo-check", "-C", resolvedCwd, "--json", "-");
  }

  return spawnCodex(codexExe, args, prompt, timeoutMs, {
    cwd: resolvedCwd,
    model: resolvedModel,
    reasoningEffort: resolvedEffort,
    sandbox,
    ephemeral: resumeThreadId ? false : Boolean(ephemeral),
    resumedFrom: resumeThreadId ? String(resumeThreadId).trim() : null,
    signal,
    onEvent,
    cleanup: () => {
      if (schemaFilePath) {
        try {
          fs.unlinkSync(schemaFilePath);
        } catch {}
      }
    },
  });
}

/**
 * Use one scope-aware prompt even without a custom focus.
 */
export function planReview({
  uncommitted = true,
  base,
  commit,
  prompt,
  auditContext,
}) {
  const hasBase = base !== undefined && base !== null && String(base).trim() !== "";
  const hasCommit = commit !== undefined && commit !== null && String(commit).trim() !== "";
  if (hasBase && hasCommit) {
    throw new Error("subagent_review: cannot specify both base and commit simultaneously");
  }
  const validateGitRefArg = (raw, label) => {
    const clean = String(raw).trim();
    if (!clean || clean.startsWith("-") || /[\r\n\0\s]/.test(clean)) {
      throw new Error(`subagent_review: invalid ${label} revision "${String(raw)}"`);
    }
    return clean;
  };
  const cleanBase = hasBase ? validateGitRefArg(base, "base") : null;
  const cleanCommit = hasCommit ? validateGitRefArg(commit, "commit") : null;
  const scope = cleanBase ? `changes relative to the merge base with ${JSON.stringify(cleanBase)}`
    : cleanCommit ? `changes introduced by commit ${JSON.stringify(cleanCommit)}`
    : uncommitted ? "all staged, unstaged and untracked changes against HEAD" : "the requested repository scope";
  const instructions = [
    `Perform a read-only Git code review of ${scope} in the current working directory.`,
    auditInstructions(auditContext),
    prompt?.trim(),
  ].filter(Boolean).join("\n\n");
  return { instructions };
}

export function runCodexReview(options) {
  const {
    cwd = process.cwd(),
    model = DEFAULT_MODEL,
    reasoningEffort = DEFAULT_AUDIT_REASONING_EFFORT,
    extraConfigOverrides = [],
    timeoutMs = 300_000,
    signal,
    onEvent,
  } = options;
  validateAuditRequest(options, "review");
  return runCodexExec({
    cwd, model, reasoningEffort, extraConfigOverrides, timeoutMs, signal, onEvent,
    prompt: planReview(options).instructions, sandbox: "read-only", ephemeral: true,
  });
}

async function spawnCodex(
  codexExe,
  args,
  stdinText,
  timeoutMs,
  meta = { model: DEFAULT_MODEL, reasoningEffort: DEFAULT_REASONING_EFFORT }
) {
  const startedAt = Date.now();
  const { envPatch } = resolveSandboxCliEnv();
  const child = spawnSubprocess({
    argv: [codexExe, ...args],
    cwd: meta.cwd || process.cwd(),
    env: envPatch,
  });

  let stdout = "";
  let lineBuf = "";
  const stderrTail = createStderrTailBuffer();
  let timedOut = false;
  let aborted = false;

  const timer = setTimeout(() => {
    timedOut = true;
    child.terminate();
  }, timeoutMs);
  timer.unref?.();

  const onAbort = () => {
    aborted = true;
    child.terminate();
  };
  if (meta.signal) {
    if (meta.signal.aborted) {
      onAbort();
    } else {
      meta.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    if (typeof meta.onEvent === "function") {
      lineBuf += chunk;
      let nl;
      while ((nl = lineBuf.indexOf("\n")) >= 0) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line) continue;
        try {
          meta.onEvent(JSON.parse(line));
        } catch {}
      }
    }
  });
  child.stderr.on("data", (chunk) => stderrTail.append(chunk));

  // Always close stdin immediately so `codex exec` never blocks waiting for EOF
  try {
    if (stdinText && stdinText.length > 0) {
      child.stdin.write(stdinText, "utf8");
    }
    child.stdin.end();
  } catch {}

  try {
    const outcome = await child.done;
    const code = outcome?.exitCode ?? (timedOut ? 124 : 1);
    const parsed = parseJsonlEvents(stdout);
    const blocked = !timedOut && !aborted && code === 0 && parsed.failure;
    if (blocked) parsed.errors.push(blocked.message);
    const durationMs = Date.now() - startedAt;
    const errors = timedOut
      ? [
          ...parsed.errors,
          `Codex timed out after ${timeoutMs}ms (captured ${parsed.actionCount} completed actions before termination).`,
        ]
      : aborted
        ? [...parsed.errors, "Codex run was cancelled."]
        : parsed.errors;

    return {
      ok: !timedOut && !aborted && code === 0 && !blocked,
      timedOut,
      aborted,
      exitCode: timedOut ? 124 : blocked ? 1 : code,
      model: meta.model,
      reasoningEffort: meta.reasoningEffort,
      sandbox: meta.sandbox ?? "read-only",
      ephemeral: meta.ephemeral ?? true,
      resumedFrom: meta.resumedFrom ?? null,
      durationMs,
      codexExe,
      ...parsed,
      errors,
      stderr: stderrTail.text(),
    };
  } finally {
    clearTimeout(timer);
    if (meta.signal) meta.signal.removeEventListener("abort", onAbort);
    try {
      meta.cleanup?.();
    } catch {}
  }
}

// CLI entry point for direct testing and Skill invocation
const isDirectCli =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectCli) {
  const argv = process.argv.slice(2);
  const mode = argv[0] === "review" ? "review" : "exec";
  const opts = { cwd: process.cwd(), sandbox: "read-only", prompt: "", images: [] };

  for (let i = mode === "review" ? 1 : 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--cwd" && argv[i + 1]) {
      opts.cwd = argv[++i];
    } else if (arg === "--sandbox" && argv[i + 1]) {
      opts.sandbox = argv[++i];
    } else if ((arg === "--model" || arg === "-m") && argv[i + 1]) {
      opts.model = argv[++i];
    } else if (arg === "--task-type" && argv[i + 1]) {
      opts.taskType = argv[++i];
    } else if (arg === "--data-policy") {
      opts.dataPolicy = argv[++i];
      if (!["no-relay", "local-only"].includes(opts.dataPolicy)) throw Error("Invalid --data-policy");
    } else if (arg === "--route" && argv[i + 1]) {
      opts.route = argv[++i];
    } else if ((arg === "--reasoning" || arg === "--reasoning-effort") && argv[i + 1]) {
      opts.reasoningEffort = argv[++i];
    } else if ((arg === "--image" || arg === "-i") && argv[i + 1]) {
      opts.images.push(argv[++i]);
    } else if (arg === "--prompt" && argv[i + 1]) {
      opts.prompt = argv[++i];
    } else if (["--round", "--focus", "--prior", "--reason"].includes(arg)) {
      const key = arg.slice(2);
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw Error("Missing value for " + arg);
      (opts.auditContext ??= {})[key] = key === "round" ? Number(value) : value;
    } else if (arg === "--base" && argv[i + 1]) {
      opts.base = argv[++i];
    } else if (arg === "--commit" && argv[i + 1]) {
      opts.commit = argv[++i];
    } else if (arg === "--timeout" && argv[i + 1]) {
      opts.timeoutMs = Number(argv[++i]) * 1000;
    } else if (arg === "--persist") {
      opts.ephemeral = false;
    } else if (arg === "--resume" && argv[i + 1]) {
      opts.resumeThreadId = argv[++i];
      opts.ephemeral = false;
    } else if (!arg.startsWith("--") && !opts.prompt) {
      opts.prompt = arg;
    }
  }

  const reviewing = mode === "review" || opts.taskType === "critical-review";
  const fn = reviewing ? runCodexReview : runCodexExec;
  (async () => {
    validateAuditRequest(opts, reviewing ? "review" : "delegate");
    // Direct CLI fallback honors Plus-first routing, quota fallback, non-Plus relay-only, and audit defaults
    const { decideTaskRoute, parseModelRequest, normalizeRoute, resolveRoutingConfig, taskProfile } = await import(
      "./routing-policy.mjs"
    );
    const { readAppServerRateLimits } = await import("./codex-app-client.mjs");
    const { resolveDataDir, createStateStore, SERVER_INSTANCE_ID } = await import("./state-store.mjs");
    const { loadPolicy, executionAccess, reserveRelay } = await import("./execution-policy.mjs");
    const { HUB_VERSION } = await import("./version.mjs");
    const dataDir = resolveDataDir();
    const store = createStateStore({ dataDir });
    const policy = loadPolicy();
    const route = normalizeRoute(opts.route);
    const profile = taskProfile({ ...opts, route, kind: mode });
    const requestedModel = profile.model;
    const spec = parseModelRequest(requestedModel);
    if (opts.dataPolicy === "local-only" && route !== "local" && !spec.isLocal) throw Error("Local-only data requires local execution.");
    const needsQuota =
      spec.supportsSubscription &&
      route !== "local" &&
      route !== "relay" &&
      !(route === "auto" && spec.explicitChannel === "relay");
    const sampledAtMs = Date.now();
    const quota = needsQuota ? await readAppServerRateLimits({ requestTimeoutMs: 12_000 }).catch(() => null) : null;
    const defaultEffort = profile.effort;
    const resolvedEffort = normalizeReasoningEffort(opts.reasoningEffort, defaultEffort);
    const decide = () => decideTaskRoute({
      inFlightReservation: needsQuota ? store.getCrossProcessSubscriptionReservation(null, sampledAtMs) : null,
      model: requestedModel,
      route,
      reasoningEffort: resolvedEffort,
      sandbox: reviewing ? "read-only" : opts.sandbox,
      kind: reviewing ? "review" : "delegate",
      promptChars: typeof opts.prompt === "string" ? opts.prompt.length : 0,
      imagesCount: Array.isArray(opts.images) ? opts.images.length : 0,
      quota,
      config: resolveRoutingConfig({
        ...process.env,
        CODEX_ROUTING_SETTINGS_FILE: path.join(resolveDataDir(), "routing-settings.json"),
      }),
    });
    const jobId = randomUUID();
    const start = Date.now();
    const record = { jobId, hubVersion: HUB_VERSION, recordVersion: 1, kind: reviewing ? "review" : "delegate",
      cwd: path.resolve(opts.cwd), dataPolicy: opts.dataPolicy, requestedModel, status: "running", sandbox: opts.sandbox,
      ownerPid: process.pid, ownerInstanceId: SERVER_INSTANCE_ID, startedAt: new Date(start).toISOString() };
    const reserve = () => {
      const routing = decide();
      executionAccess(policy, opts.cwd, opts, routing.channel);
      Object.assign(record, { route: routing.channel, model: routing.model, reasoningEffort: resolvedEffort,
        routeReason: routing.reason, routeEstimate: routing.channel === "subscription" ? routing.estimate : null });
      if (routing.channel === "subscription") store.upsertJob(record);
      return routing;
    };
    const decision = needsQuota ? await store.withRoutingLock(reserve) : reserve();
    opts.model = decision.model;
    opts.reasoningEffort = resolvedEffort;
    if (decision.channel === "local") {
      const strataCfg = resolveStrataConfig();
      opts.extraConfigOverrides = buildLocalProviderOverrides({
        baseUrl: strataCfg.baseUrl,
        instructionsPath: ensureLocalInstructionsFile(dataDir),
        catalogPath: ensureLocalModelCatalog(dataDir, decision.model),
      });
      opts.reasoningEffort = normalizeLocalReasoningEffort(opts.reasoningEffort);
    }
    const hold = decision.channel === "relay"
      ? reserveRelay(policy, dataDir, opts.model, 0, { jobId, attempt: 1, source: "cli" }) : null;
    const attempt = { model: opts.model, route: decision.channel, effort: opts.reasoningEffort, start,
      status: "running", ledgerId: hold?.id ?? null, reason: decision.modelSelection || decision.reason,
      estimate: record.routeEstimate, estimatedCostUsd: null, usage: null };
    record.attempts = [attempt];
    store.upsertJob(record);
    let res;
    try {
      res = await fn(opts);
      const u = res.usage;
      if (u) attempt.usage = {
        inputTokens: u.input_tokens ?? null, cachedInputTokens: u.cached_input_tokens ?? null,
        outputTokens: u.output_tokens ?? null, reasoningOutputTokens: u.reasoning_output_tokens ?? null,
      };
      const settled = hold?.finish(u);
      if (hold && Number.isFinite(u?.input_tokens) && Number.isFinite(u?.output_tokens)) attempt.estimatedCostUsd = settled;
    } finally {
      record.ok = !!res?.ok;
      record.status = attempt.status = record.ok ? "completed" : "failed";
      attempt.end = Date.now();
      record.finishedAt = record.updatedAt = new Date(attempt.end).toISOString();
      record.durationMs = attempt.end - start;
      store.upsertJob(record);
    }
    res.routing = {
      jobId, model: decision.model, modelSelection: decision.modelSelection,
      channel: decision.channel,
      reason: decision.reason,
      reasonDetail: decision.reasonDetail,
      estimate: decision.estimate,
    };
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    process.exit(res.ok ? 0 : 1);
  })().catch((err) => {
    process.stderr.write((err?.stack || String(err)) + "\n");
    process.exit(1);
  });
}
