import { readDiagnostic } from "../../scripts/command-diagnostics.mjs";
import { buildWorkflowView } from "../../scripts/workflow-view.mjs";
import { BASE_MODEL_PRICING_PER_1M } from "../../scripts/workflow-guards.mjs";
import { deniesRelay, loadPolicy, relaySpending } from "../../scripts/execution-policy.mjs";
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { readAppServerRateLimits, runDoctor } from '../../scripts/codex-app-client.mjs';
import { integrateDetachedWorktree } from '../../scripts/git-worktree.mjs';
import { normalizeCwdKey } from '../../scripts/local-path-guard.mjs';
import {
  probeStrataHealth,
  resolveStrataConfig,
} from '../../scripts/local-strata.mjs';
import { createQuotaCache } from '../../scripts/quota-cache.mjs';
import { inferChannelFromModelId } from '../../scripts/routing-policy.mjs';
import { createStateStore, isOwnerAlive, writeJsonAtomic } from '../../scripts/state-store.mjs';
import { resolvePriceMultiplier } from '../../scripts/workflow-guards.mjs';
import { createTranslator, createLunaClient, TRANSLATION_MODEL } from './translator.mjs';
import { createObserver, styles } from './observer.mjs';
import { requestTimeline, summarizeRequest, summarizeTask, summarizeDiagnostics, observationKey, linkRecovery } from './task-view.mjs';
import { HUB_VERSION } from '../../scripts/version.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');

const CODEX_TOOLS = new Set([
  'subagent_delegate',
  'subagent_direct',
  'subagent_batch',
  'subagent_review',
  'subagent_wait',
  'subagent_sessions',
  'subagent_trace',
  'subagent_worktree_integrate',
  'subagent_worktree_cleanup',
  'codex_delegate',
  'codex_review',
  'codex_wait',
  'codex_sessions',
  'codex_trace',
  'codex_worktree_cleanup',
]);

function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function unwrapArgValue(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    const parsed = safeJsonParse(trimmed, undefined);
    if (parsed !== undefined) return parsed;
  }
  return val;
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

const OPENAI_PRICING_PER_1M = {
  ...BASE_MODEL_PRICING_PER_1M,
  'gpt-6.1-sol': BASE_MODEL_PRICING_PER_1M['gpt-6.2-sol'],
  'gpt-6-astra': { input: 10.0, cached: 1.0, output: 50.0 },
  'gpt-5.4': { input: 2.5, cached: 0.25, output: 15.0 },
  'gpt-5.3-codex': { input: 1.75, cached: 0.175, output: 14.0 },
  'gpt-5.2-codex': { input: 1.75, cached: 0.175, output: 14.0 },
  'gpt-5.2': { input: 1.75, cached: 0.18, output: 14.0 },
  'gpt-5': { input: 1.25, cached: 0.125, output: 10.0 },
  'gpt-5-mini': { input: 0.25, cached: 0.025, output: 2.0 },
  'gpt-4.1': { input: 2.0, cached: 0.5, output: 8.0 },
  'gpt-4o': { input: 2.5, cached: 1.25, output: 10.0 },
};

const MODEL_ALIASES = {
  sol: 'gpt-6.2-sol',
  '6.2-sol': 'gpt-6.2-sol',
  astra: 'gpt-6.3-astra',
  '6.3-astra': 'gpt-6.3-astra',
  '6.2-astra': 'gpt-6.2-astra',
  terra: 'gpt-6.1-terra',
  '6.1-terra': 'gpt-6.1-terra',
  luna: 'gpt-6-luna',
  '6-luna': 'gpt-6-luna',
};

export const MAX_INTERACTION_TEXT_CHARS = 16000;

const TERMINAL_ACTION_LABELS = {
  completed: '执行完成回传',
  timed_out: '任务超时',
  cancelled: '任务已取消',
  interrupted: '任务中断',
  failed: '执行异常',
};

function classifyTerminalAction(status, ok, errorText) {
  if (ok === true || status === 'completed') return 'completed';
  if (status === 'timed_out' || /timed?\s*out|超时/i.test(String(errorText || status || ''))) return 'timed_out';
  if (status === 'cancelled' || status === 'aborted') return 'cancelled';
  if (status === 'interrupted') return 'interrupted';
  return 'failed';
}

function boundInteractionText(text, maxChars = MAX_INTERACTION_TEXT_CHARS) {
  if (typeof text !== 'string') return '';
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…（超出 ${maxChars} 字符展示上限，已截断）`;
}

function resolveModelPricing(modelId) {
  const clean = String(modelId || 'gpt-6.2-sol')
    .trim()
    .toLowerCase()
    .replace(/^(my-codex|codex|openai)\//, '');
  const mapped = MODEL_ALIASES[clean] || clean;
  if (OPENAI_PRICING_PER_1M[mapped]) {
    return { key: mapped, ...OPENAI_PRICING_PER_1M[mapped], isFallback: false };
  }
  const prefixMatch = Object.keys(OPENAI_PRICING_PER_1M)
    .sort((a, b) => b.length - a.length)
    .find((k) => mapped.startsWith(k));
  if (prefixMatch) {
    return { key: prefixMatch, ...OPENAI_PRICING_PER_1M[prefixMatch], isFallback: false };
  }
  return { key: 'gpt-6.2-sol', ...OPENAI_PRICING_PER_1M['gpt-6.2-sol'], isFallback: true };
}

function computeJobCost(tokenUsage, modelId, multiplier, route = null) {
  if (!tokenUsage) return null;
  const effectiveRoute = route || inferChannelFromModelId(modelId);
  if (effectiveRoute === 'local') {
    return {
      rateModel: String(modelId || 'qwen4-35b-a3b-compact'),
      route: 'local',
      rates: { input: 0, cached: 0, output: 0 },
      isFallbackRate: false,
      multiplier: 0,
      uncachedCostUsd: 0,
      cachedCostUsd: 0,
      outputCostUsd: 0,
      officialUsd: 0,
      actualUsd: 0,
      cacheSavedUsd: 0,
    };
  }
  if (!Number.isFinite(tokenUsage.inputTokens) || !Number.isFinite(tokenUsage.outputTokens)) return null;
  const rates = resolveModelPricing(modelId);
  const isSubscription = effectiveRoute === 'subscription';
  const effectiveMultiplier = isSubscription ? 0 : multiplier;
  const uncached = Number(tokenUsage.uncachedInputTokens || 0);
  const cached = Number(tokenUsage.cachedInputTokens || 0);
  const output = Number(tokenUsage.outputTokens || 0);

  const uncachedOfficial = (uncached / 1_000_000) * rates.input;
  const cachedOfficial = (cached / 1_000_000) * rates.cached;
  const outputOfficial = (output / 1_000_000) * rates.output;
  const officialUsd = uncachedOfficial + cachedOfficial + outputOfficial;
  const actualUsd = officialUsd * effectiveMultiplier;
  const cacheSavedUsd = (cached / 1_000_000) * Math.max(0, rates.input - rates.cached) * effectiveMultiplier;

  return {
    rateModel: rates.key,
    route: effectiveRoute,
    rates: { input: rates.input, cached: rates.cached, output: rates.output },
    isFallbackRate: rates.isFallback,
    multiplier: effectiveMultiplier,
    uncachedCostUsd: uncachedOfficial * effectiveMultiplier,
    cachedCostUsd: cachedOfficial * effectiveMultiplier,
    outputCostUsd: outputOfficial * effectiveMultiplier,
    officialUsd,
    actualUsd,
    cacheSavedUsd,
  };
}

function taskUsage(job, samples, multiplier) {
  const plus = samples.filter(a => a.route === 'subscription');
  const relay = samples.filter(a => a.route === 'relay');
  const usage = {};
  if (plus.length) {
    const quota = job.quotaUsage;
    const measured = quota?.basis === 'per_job' && quota.measured === true && Number.isFinite(quota.used5hPct);
    const estimates = plus.map(a => a.routeEstimate?.estimated5hPct ??
      (plus.length === 1 && job.route === 'subscription' ? job.routeEstimate?.estimated5hPct : null));
    const pct = measured ? quota.used5hPct : estimates.every(Number.isFinite)
      ? estimates.reduce((sum, value) => sum + value, 0) : null;
    usage.plus = { measured, pct: pct == null ? null : Number(pct.toFixed(1)) };
  }
  if (relay.length) {
    const known = relay.every(a => a.cost && !a.cost.isFallbackRate && Number.isFinite(a.cost.actualUsd));
    usage.relay = { multiplier, usd: known ? relay.reduce((sum, a) => sum + a.cost.actualUsd, 0) : null };
  }
  return usage;
}

export function resolvePluginPaths(env = process.env) {
  const home = os.homedir();
  let appDataRoot = path.join(home, '.gemini', 'antigravity');
  let sidecarDataDir = null;

  if (env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    const raw = path.resolve(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
    sidecarDataDir = raw;
    // Sidecar receives <appData>/sidecar_data/<plugin>/<sidecar>/data
    let cursor = raw;
    while (cursor !== path.dirname(cursor)) {
      if (path.basename(cursor) === 'sidecar_data') {
        appDataRoot = path.dirname(cursor);
        break;
      }
      cursor = path.dirname(cursor);
    }
  }

  const codexDataDir = env.SUBAGENT_HUB_DATA_DIR
    ? path.resolve(env.SUBAGENT_HUB_DATA_DIR)
    : env.CODEX_SUBAGENT_DATA_DIR
      ? path.resolve(env.CODEX_SUBAGENT_DATA_DIR)
      : path.join(appDataRoot, 'plugin_data', 'subagent-hub');

  const settingsFile = sidecarDataDir
    ? path.join(sidecarDataDir, 'settings.json')
    : path.join(codexDataDir, 'codex_viz_settings.json');

  const translationCacheFile = sidecarDataDir
    ? path.join(sidecarDataDir, 'translation-cache.luna-relay.json')
    : path.join(codexDataDir, 'codex_viz_translations.luna-relay.json');
  const routingSettingsFile = path.join(codexDataDir, 'routing-settings.json');

  const brainDir = path.join(appDataRoot, 'brain');
  const codexHomeDir = env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(home, '.codex');

  return { appDataRoot, codexDataDir, settingsFile, routingSettingsFile, translationCacheFile, brainDir, codexHomeDir };
}

function shortModelName(model) {
  if (!model) return 'gpt-6.2-sol';
  return String(model).replace(/^my-codex\//, '');
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function parseJsonFromStepContent(content) {
  if (typeof content !== 'string') return null;
  const idx = content.indexOf('{');
  if (idx === -1) return null;
  return safeJsonParse(content.slice(idx), null);
}

const isDelegateTool = (n) => n === 'subagent_delegate' || n === 'codex_delegate';
const isDirectTool = (n) => n === 'subagent_direct';
const isReviewTool = (n) => n === 'subagent_review' || n === 'codex_review';
const isBatchTool = (n) => n === 'subagent_batch';
const isDispatchTool = (n) => isDelegateTool(n) || isDirectTool(n) || isReviewTool(n);
const isWaitTool = (n) => n === 'subagent_wait' || n === 'codex_wait';
const isWorktreeCleanupTool = (n) =>
  n === 'subagent_worktree_cleanup' || n === 'codex_worktree_cleanup' || n === 'subagent_worktree_integrate';

const MAX_SPILLED_OUTPUT_BYTES = 4 * 1024 * 1024;
const SPILLED_OUTPUT_RE = /The output was large and was saved to:\s*(file:\/\/[^\s\r\n"'<>]+)/i;

function resolveSpilledStepContent(content, brainDir) {
  if (typeof content !== 'string' || !content || !brainDir) return content;
  const match = content.match(SPILLED_OUTPUT_RE);
  if (!match) return content;
  let targetPath;
  try {
    targetPath = fileURLToPath(match[1]);
  } catch {
    return content;
  }
  try {
    const resolvedBrain = normalizeCwdKey(brainDir);
    const resolvedTarget = normalizeCwdKey(targetPath);
    const insideBrain =
      resolvedTarget === resolvedBrain || resolvedTarget.startsWith(`${resolvedBrain}${path.sep}`);
    if (!insideBrain) return content;
    const stat = fs.statSync(targetPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_SPILLED_OUTPUT_BYTES) return content;
    return fs.readFileSync(targetPath, 'utf8');
  } catch {
    return content;
  }
}

function extractTextFromMcpResult(resultPayload) {
  if (!resultPayload || typeof resultPayload !== 'object') return '';
  const textParts = Array.isArray(resultPayload.content)
    ? resultPayload.content
        .filter((item) => item && item.type === 'text' && typeof item.text === 'string' && item.text.trim())
        .map((item) => item.text)
    : [];
  const combined = textParts.join('\n').trim();
  if (!combined) return '';
  const parsedCompleted = parseCompletedHeaderFromStepContent(combined);
  if (parsedCompleted?.summary) return parsedCompleted.summary;
  const parsedJson = parseJsonFromStepContent(combined);
  if (parsedJson && typeof parsedJson === 'object') {
    const candidate =
      (typeof parsedJson.output === 'string' && parsedJson.output.trim()) ||
      (typeof parsedJson.summary === 'string' && parsedJson.summary.trim()) ||
      (typeof parsedJson.error === 'string' && parsedJson.error.trim()) ||
      (typeof parsedJson.message === 'string' && parsedJson.message.trim()) ||
      '';
    if (candidate) return boundInteractionText(candidate);
  }
  return boundInteractionText(combined);
}

function parseCompletedHeaderFromStepContent(content) {
  if (typeof content !== 'string') return null;
  const modelMatch = content.match(
    /\[Model:\s*([^|\]]+?)(?:\s*\|\s*Mode:\s*([^|\]]+?))?\s*\|\s*Reasoning:\s*([^|\]]+?)(?:\s*\|\s*Sandbox:\s*([^|\]]+?))?\s*\|\s*Duration:\s*([\d.]+)s(?:\s*\|\s*Exit:\s*(-?\d+))?/i
  );
  if (!modelMatch) return null;

  const headerLineEnd = content.indexOf('\n', modelMatch.index);
  const headerLine =
    headerLineEnd === -1 ? content.slice(modelMatch.index) : content.slice(modelMatch.index, headerLineEnd);
  const jobMatch = headerLine.match(/\|\s*Job:\s*([A-Za-z0-9._:-]+)/i);
  const threadMatch = headerLine.match(/\|\s*Thread:\s*([A-Za-z0-9._:-]+)/i);
  const sessionMatch = headerLine.match(/\|\s*Session:\s*([^|\]]+)/i);

  const routeMatch = content.match(/\[Route:\s*([^\s|\]]+)/i);
  const routeRaw = routeMatch ? routeMatch[1].trim().toLowerCase() : null;
  const parsedRoute =
    routeRaw === 'local-direct' || routeRaw === 'local-agent' || routeRaw === 'local'
      ? 'local'
      : routeRaw === 'subscription'
      ? 'subscription'
      : routeRaw === 'relay'
      ? 'relay'
      : null;

  const tokensMatch = content.match(
    /\[Tokens:\s*input=(\d+),\s*(?:uncached=(\d+),\s*)?cached=(\d+)[^,]*,\s*output=(\d+)(?:,\s*reasoning=(\d+)[^|\]]*)?(?:\s*\|\s*Context:\s*(\d+)\/(\d+))?/i
  );

  const mode = modelMatch[2] ? modelMatch[2].trim().toLowerCase() : null;
  const exitCode = modelMatch[6] !== undefined ? Number(modelMatch[6]) : 0;
  const durationMs = Math.round(Number(modelMatch[5]) * 1000);
  const tailFromHeader = content.slice(modelMatch.index);
  const bodySepMatch = tailFromHeader.match(/\r?\n\r?\n/);
  const summaryText = bodySepMatch
    ? tailFromHeader.slice(bodySepMatch.index + bodySepMatch[0].length).trim()
    : '';

  return {
    jobId: jobMatch ? jobMatch[1].trim() : null,
    threadId: threadMatch ? threadMatch[1].trim() : null,
    sessionKey: sessionMatch ? sessionMatch[1].trim() : null,
    status: exitCode === 0 ? 'completed' : 'failed',
    ok: exitCode === 0,
    model: modelMatch[1].trim(),
    mode,
    route: parsedRoute,
    reasoningEffort: modelMatch[3].trim(),
    sandbox: modelMatch[4] ? modelMatch[4].trim() : (mode === 'direct' ? 'read-only' : null),
    durationMs: Number.isFinite(durationMs) ? durationMs : null,
    summary: boundInteractionText(summaryText),
    tokenUsage: tokensMatch
      ? normalizeUsage({
          input_tokens: Number(tokensMatch[1]),
          cached_input_tokens: Number(tokensMatch[3]),
          output_tokens: Number(tokensMatch[4]),
          reasoning_output_tokens: tokensMatch[5] ? Number(tokensMatch[5]) : 0,
          context_used: tokensMatch[6] ? Number(tokensMatch[6]) : null,
          context_window: tokensMatch[7] ? Number(tokensMatch[7]) : null,
        })
      : null,
  };
}

function extractExitCode(traceEntry) {
  if (!traceEntry || traceEntry.type !== 'cmd' || typeof traceEntry.text !== 'string') return null;
  const m = traceEntry.text.match(/^(?:completed:\s*)?\[exit=(-?\d+)\]/);
  return m ? Number(m[1]) : null;
}

function extractProcessSteps(trace = []) {
  const steps = [];
  const seenMessages = new Set();
  const phasePrefix = /^(?:started|completed):\s*/;
  const patchPrefix = /^(?:(?:started|completed|inProgress):\s*)+/;
  for (const [index, entry] of trace.entries()) {
    const { type, ts } = entry;
    const raw = String(entry.text || '').trim();
    if (!raw) continue;

    switch (type) {
      case 'think':
      case 'commentary': {
        const text = raw.replace(phasePrefix, '');
        const key = `${type}:${text}`;
        if (!text || /^(?:reasoning|think|commentary):(?:started|completed)$/.test(text) || seenMessages.has(key)) break;
        seenMessages.add(key);
        steps.push({ kind: type, text, ts });
        break;
      }
      case 'cmd': {
        if (!raw.startsWith('completed:')) break;
        const text = raw.replace(phasePrefix, '').replace(/^\[(?:exit=-?\d+|[a-z_]+)\]\s*/i, '').replace(/^\$\s+/, '');
        if (text) steps.push({ kind: 'cmd', text, exitCode: extractExitCode(entry), diagnostic: entry.diagnostic, ts });
        break;
      }
      case 'patch':
      case 'diff': {
        const text = raw.replace(patchPrefix, '');
        if (!text) break;
        if (raw.startsWith('started:') || raw === 'fileChange:started') {
          const completedLater = trace.slice(index + 1).some((next) => {
            if (next.type !== 'patch' && next.type !== 'diff') return false;
            const nextText = String(next.text || '').trim();
            return nextText.startsWith('completed:') &&
              (text === 'file changes' || text === 'fileChange:started' || text === nextText.replace(patchPrefix, ''));
          });
          if (completedLater) break;
        }
        const previous = steps.at(-1);
        if (previous?.kind !== 'patch' || previous.text !== text) steps.push({ kind: 'patch', text, ts });
        break;
      }
      case 'steer':
      case 'error':
      case 'warning':
      case 'network':
      case 'scope_violation':
        steps.push({ kind: type, text: raw, ts });
        break;
    }
  }
  return steps;
}

function isTranslatableProcessStep(step) {
  return step.kind === 'think' || step.kind === 'commentary';
}

function extractCodexCalls(step) {
  const codexCalls = [];
  if (!Array.isArray(step?.tool_calls)) return codexCalls;
  step.tool_calls.forEach((tc, tcIdx) => {
    const name = tc?.name;
    if (name === 'call_mcp_tool') {
      const serverName = unwrapArgValue(tc.args?.ServerName);
      const toolName = unwrapArgValue(tc.args?.ToolName);
      if (
        CODEX_TOOLS.has(toolName) ||
        (typeof serverName === 'string' && (serverName.includes('subagent-hub') || serverName.includes('codex-subagent')))
      ) {
        const parsedArgs = unwrapArgValue(tc.args?.Arguments);
        const argsInvalid = tc.args?.Arguments !== undefined && !(parsedArgs && typeof parsedArgs === 'object');
        codexCalls.push({
          tcIdx,
          toolName,
          args: parsedArgs && typeof parsedArgs === 'object' ? parsedArgs : {},
          argsInvalid,
        });
      }
    } else if (CODEX_TOOLS.has(name)) {
      const args = {};
      if (tc.args && typeof tc.args === 'object') {
        for (const [k, v] of Object.entries(tc.args)) args[k] = unwrapArgValue(v);
      }
      codexCalls.push({ tcIdx, toolName: name, args, argsInvalid: false });
    }
  });
  return codexCalls;
}

export function extractParentFollowups(steps, afterIdx, { getFullStep, terminalAction, maxScanSteps = 80 } = {}) {
  let ackEntry;
  let acceptEntry;
  const stopIdx = Math.min(steps.length, afterIdx + 1 + maxScanSteps);

  for (let k = afterIdx + 1; k < stopIdx; k += 1) {
    let { step } = steps[k];
    const { lineIdx } = steps[k];
    if (step.type === 'USER_INPUT') break;
    if (step.type !== 'PLANNER_RESPONSE') continue;

    if (Array.isArray(step.truncated_fields) && step.truncated_fields.includes('content')) {
      step = getFullStep?.(lineIdx, step.step_index) ?? step;
    }
    const hasTools = Array.isArray(step.tool_calls) && step.tool_calls.length > 0;
    const startsNewCodexTurn = hasTools && extractCodexCalls(step).some(
      (call) =>
        call.toolName === 'subagent_delegate' ||
        call.toolName === 'subagent_direct' ||
        call.toolName === 'subagent_batch' ||
        call.toolName === 'subagent_review' ||
        call.toolName === 'codex_delegate' ||
        call.toolName === 'codex_review'
    );
    const content = typeof step.content === 'string' ? step.content.trim() : '';
    if (content) {
      const entry = { ts: step.created_at || null, content };
      if (hasTools) {
        ackEntry ??= entry;
      } else {
        acceptEntry = entry;
      }
    }
    if (startsNewCodexTurn) break;
  }

  const [ackLabel, acceptLabel] =
    terminalAction === 'completed' ? ['签收复核', '验收结论']
      : terminalAction === 'timed_out' ? ['超时接管', '超时验收']
      : ['异常排查', '异常结案'];
  const followups = [];
  if (ackEntry && ackEntry.content !== acceptEntry?.content) {
    followups.push({ entry: ackEntry, action: 'parent_ack', label: ackLabel });
  }
  if (acceptEntry) {
    followups.push({ entry: acceptEntry, action: 'parent_accept', label: acceptLabel });
  }
  return followups.map(({ entry, action, label }) => ({
    ts: entry.ts,
    role: 'parent',
    action,
    label,
    text: boundInteractionText(entry.content),
    meta: { terminalAction: terminalAction || 'completed', source: 'transcript_followup' },
  }));
}

function isParentFollowup(interaction) {
  return interaction.action === 'parent_ack' || interaction.action === 'parent_accept';
}

/**
 * Incrementally parse Antigravity brain transcripts for subagent-hub tool interactions.
 * - Uses byte-offset append reading on `transcript.jsonl` (only parses newly appended bytes).
 * - Uses a lightweight byte-span index on `transcript_full.jsonl` so single truncated lines are
 *   fetched via positioned `fs.readSync` without loading multi-megabyte full logs into V8 heap.
 */
function createTranscriptScanner(brainDir) {
  const cache = new Map(); // filePath -> { mtimeMs, size, fullMtimeMs, fullSize, parsed }
  const incrementalStepsCache = new Map(); // filePath -> { headHash, committedBytes, nextLineIdx, committedSteps }
  const fullIndexCache = new Map(); // fullLogPath -> { headHash, scannedBytes, spans: Array<[offset, len]> }

  function readHeadHash(fd, maxBytes) {
    const len = Math.min(256, maxBytes);
    if (len <= 0) return 'empty';
    const buf = Buffer.allocUnsafe(len);
    const n = fs.readSync(fd, buf, 0, len, 0);
    return createHash('sha1').update(buf.subarray(0, n)).digest('hex');
  }

  function loadStepsIncremental(filePath) {
    let fd;
    try {
      fd = fs.openSync(filePath, 'r');
      const stat = fs.fstatSync(fd);
      const size = stat.size;
      const headHash = readHeadHash(fd, size);
      let state = incrementalStepsCache.get(filePath);
      if (!state || state.headHash !== headHash || size < state.committedBytes) {
        state = { headHash, committedBytes: 0, nextLineIdx: 0, committedSteps: [] };
      }
      const unreadBytes = size - state.committedBytes;
      let tailSteps = [];
      if (unreadBytes > 0) {
        const buf = Buffer.allocUnsafe(unreadBytes);
        const bytesRead = fs.readSync(fd, buf, 0, unreadBytes, state.committedBytes);
        const slice = buf.subarray(0, bytesRead);
        const lastNl = slice.lastIndexOf(0x0a);
        if (lastNl >= 0) {
          const completeText = slice.subarray(0, lastNl).toString('utf8');
          for (const rawLine of completeText.split(/\r?\n/)) {
            const lineIdx = state.nextLineIdx++;
            if (!rawLine.trim()) continue;
            const obj = safeJsonParse(rawLine, null);
            if (obj) state.committedSteps.push({ step: obj, lineIdx });
          }
          state.committedBytes += lastNl + 1;
        }
        const remSlice = lastNl >= 0 ? slice.subarray(lastNl + 1) : slice;
        if (remSlice.length > 0) {
          const remLine = remSlice.toString('utf8');
          if (remLine.trim()) {
            const obj = safeJsonParse(remLine, null);
            if (obj) tailSteps = [{ step: obj, lineIdx: state.nextLineIdx }];
          }
        }
      }
      incrementalStepsCache.set(filePath, state);
      return tailSteps.length > 0 ? [...state.committedSteps, ...tailSteps] : state.committedSteps;
    } catch {
      return [];
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }
  }

  function readSingleFullLine(fullLogPath, targetLineIdx, expectedStepIndex) {
    if (!fs.existsSync(fullLogPath)) return null;
    let fd;
    try {
      fd = fs.openSync(fullLogPath, 'r');
      const size = fs.fstatSync(fd).size;
      if (size <= 0) return null;
      const headHash = readHeadHash(fd, size);
      let idxState = fullIndexCache.get(fullLogPath);
      if (!idxState || idxState.headHash !== headHash || size < idxState.scannedBytes) {
        idxState = { headHash, scannedBytes: 0, lineStart: 0, spans: [] };
      }
      if (size > idxState.scannedBytes) {
        const CHUNK = 65536;
        const buf = Buffer.allocUnsafe(CHUNK);
        let pos = idxState.scannedBytes;
        while (pos < size) {
          const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, size - pos), pos);
          if (n <= 0) break;
          for (let k = 0; k < n; k += 1) {
            if (buf[k] === 0x0a) {
              const endOffset = pos + k;
              idxState.spans.push([idxState.lineStart, Math.max(0, endOffset - idxState.lineStart)]);
              idxState.lineStart = endOffset + 1;
            }
          }
          pos += n;
        }
        idxState.scannedBytes = pos;
        fullIndexCache.set(fullLogPath, idxState);
      }

      const allSpans =
        idxState.lineStart < size
          ? [...idxState.spans, [idxState.lineStart, size - idxState.lineStart]]
          : idxState.spans;

      const readSpanObj = (span) => {
        const [offset, len] = span;
        if (len <= 0) return null;
        const lineBuf = Buffer.allocUnsafe(len);
        const n = fs.readSync(fd, lineBuf, 0, len, offset);
        const text = lineBuf.subarray(0, n).toString('utf8').trim();
        return text ? safeJsonParse(text, null) : null;
      };

      if (targetLineIdx >= 0 && targetLineIdx < allSpans.length) {
        const cand = readSpanObj(allSpans[targetLineIdx]);
        if (cand && (expectedStepIndex === undefined || expectedStepIndex === null || cand.step_index === expectedStepIndex)) {
          return cand;
        }
      }
      if (expectedStepIndex !== undefined && expectedStepIndex !== null) {
        for (let idx = 0; idx < allSpans.length; idx += 1) {
          const parsed = readSpanObj(allSpans[idx]);
          if (parsed && parsed.step_index === expectedStepIndex) return parsed;
        }
      }
      return null;
    } catch {
      return null;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }
  }

  function parseTranscriptFile(filePath, conversationId) {
    const interactions = []; // raw tool invocations with matched results
    const jobsById = new Map();
    const steps = loadStepsIncremental(filePath);
    if (steps.length === 0) return { interactions, jobsById };

    const fullLogPath = path.join(path.dirname(filePath), 'transcript_full.jsonl');
    const resolvedFullCache = new Map();
    function getFullStep(lineIdx, stepIndex) {
      const cacheKey = `${lineIdx}:${stepIndex ?? ''}`;
      if (resolvedFullCache.has(cacheKey)) return resolvedFullCache.get(cacheKey);
      const found = readSingleFullLine(fullLogPath, lineIdx, stepIndex);
      resolvedFullCache.set(cacheKey, found);
      return found;
    }

    // Track pending calls by step index to match following GENERIC responses
    for (let i = 0; i < steps.length; i += 1) {
      let { step } = steps[i];
      const { lineIdx } = steps[i];
      if (step.type !== 'PLANNER_RESPONSE' || !Array.isArray(step.tool_calls)) continue;

      let codexCalls = extractCodexCalls(step);
      if (codexCalls.length === 0) continue;

      const truncatedToolCalls =
        (Array.isArray(step.truncated_fields) && step.truncated_fields.includes('tool_calls')) ||
        codexCalls.some((c) => c.argsInvalid);
      if (truncatedToolCalls) {
        const fullStep = getFullStep(lineIdx, step.step_index);
        if (fullStep && Array.isArray(fullStep.tool_calls)) {
          step = fullStep;
          codexCalls = extractCodexCalls(fullStep);
        }
      }

      // Match GENERIC response steps immediately following this PLANNER_RESPONSE
      const totalCalls = step.tool_calls.length;
      const responseEntries = [];
      for (let j = i + 1; j < steps.length && responseEntries.length < totalCalls; j += 1) {
        if (steps[j].step.type === 'GENERIC') responseEntries.push({ ...steps[j], stepIdx: j });
        else if (steps[j].step.type === 'PLANNER_RESPONSE' || steps[j].step.type === 'USER_INPUT') break;
      }

      const lastMatchedCall = codexCalls.findLast((call) => responseEntries[call.tcIdx]);
      const afterIdx = (responseEntries[lastMatchedCall?.tcIdx] || responseEntries.at(-1))?.stepIdx ?? i;

      const ensureTranscriptJob = (jobId, { kind = 'delegate', createdAt = null } = {}) => {
        let jobRec = jobsById.get(jobId);
        if (!jobRec) {
          const isDirect = kind === 'direct';
          jobRec = {
            jobId,
            conversationId,
            kind,
            mode: isDirect ? 'direct' : 'agent',
            prompt: null,
            model: isDirect ? 'qwen4-35b-a3b-compact' : null,
            route: isDirect ? 'local' : null,
            reasoningEffort: null,
            sandbox: isDirect ? 'read-only' : null,
            cwd: null,
            sessionKey: null,
            threadId: null,
            startedAt: createdAt,
            finishedAt: null,
            durationMs: null,
            status: null,
            ok: null,
            tokenUsage: null,
            diffStat: '',
            changedFiles: [],
            interactions: [],
          };
          jobsById.set(jobId, jobRec);
        }
        return jobRec;
      };

      const applyCompletedHeaderToJob = (jobRec, parsedCompleted, completedAt) => {
        if (!parsedCompleted) return;
        jobRec.model = parsedCompleted.model || jobRec.model;
        if (parsedCompleted.mode) jobRec.mode = parsedCompleted.mode;
        if (parsedCompleted.route) jobRec.route = parsedCompleted.route;
        jobRec.reasoningEffort = parsedCompleted.reasoningEffort || jobRec.reasoningEffort;
        jobRec.sandbox = parsedCompleted.sandbox || jobRec.sandbox;
        if (parsedCompleted.threadId) jobRec.threadId = parsedCompleted.threadId;
        if (parsedCompleted.sessionKey) jobRec.sessionKey = parsedCompleted.sessionKey;
        jobRec.status = parsedCompleted.status;
        jobRec.ok = parsedCompleted.ok;
        if (parsedCompleted.durationMs !== null) jobRec.durationMs = parsedCompleted.durationMs;
        jobRec.finishedAt = completedAt || jobRec.finishedAt;
        if (parsedCompleted.tokenUsage) jobRec.tokenUsage = parsedCompleted.tokenUsage;
      };

      const stepTerminalEntries = [];

      for (const call of codexCalls) {
        const respEntry = responseEntries[call.tcIdx] || null;
        let respStep = respEntry?.step || null;
        if (
          respStep &&
          Array.isArray(respStep.truncated_fields) &&
          (respStep.truncated_fields.includes('content') || respStep.truncated_fields.includes('error'))
        ) {
          const fullResp = getFullStep(respEntry.lineIdx, respStep.step_index);
          if (fullResp) respStep = fullResp;
        }
        const resolvedRespContent =
          respStep && typeof respStep.content === 'string'
            ? resolveSpilledStepContent(respStep.content, brainDir)
            : '';
        const respTextCombined = respStep
          ? [resolvedRespContent, respStep.error].filter((s) => typeof s === 'string' && s).join('\n')
          : '';
        const respJson = resolvedRespContent ? parseJsonFromStepContent(resolvedRespContent) : null;
        const respCompleted = !respJson && respTextCombined ? parseCompletedHeaderFromStepContent(respTextCombined) : null;
        const createdAt = step.created_at || null;
        const completedAt = respStep?.created_at || null;

        // 1. Handle subagent_batch (multi-task DAG dispatch, running or synchronously completed)
        if (isBatchTool(call.toolName)) {
          const taskArgs = Array.isArray(call.args?.tasks) ? call.args.tasks : [];
          const taskArgsById = new Map();
          for (const t of taskArgs) {
            if (t && typeof t.id === 'string' && t.id) taskArgsById.set(t.id, t);
          }
          const respTasks = Array.isArray(respJson?.tasks)
            ? respJson.tasks
            : Array.isArray(respJson?.jobIds)
            ? respJson.jobIds.map((jid, idx) => ({
                id: taskArgs[idx]?.id || `task_${idx + 1}`,
                jobId: jid,
                kind: taskArgs[idx]?.kind || 'delegate',
                status: respJson?.status || 'running',
              }))
            : [];

          respTasks.forEach((respTask, idx) => {
            const batchJobId = typeof respTask?.jobId === 'string' && respTask.jobId ? respTask.jobId : null;
            if (!batchJobId) return;
            const taskArg = (respTask.id && taskArgsById.get(respTask.id)) || taskArgs[idx] || {};
            const kind = respTask.kind || taskArg.kind || 'delegate';
            const jobRec = ensureTranscriptJob(batchJobId, { kind, createdAt });
            jobRec.kind = kind;
            if (kind === 'direct') {
              jobRec.mode = 'direct';
              jobRec.route = 'local';
            }
            const promptText =
              typeof taskArg.prompt === 'string' && taskArg.prompt.trim()
                ? boundInteractionText(taskArg.prompt)
                : kind === 'review'
                ? '[Git Code Review]'
                : jobRec.prompt;
            if (promptText) jobRec.prompt = promptText;
            jobRec.model = respTask.model || taskArg.model || jobRec.model;
            if (respTask.route) jobRec.route = respTask.route;
            jobRec.reasoningEffort =
              taskArg.reasoningEffort || jobRec.reasoningEffort || (kind === 'direct' ? 'low' : 'high');
            jobRec.sandbox = taskArg.sandbox || jobRec.sandbox || (kind === 'direct' || kind === 'review' ? 'read-only' : null);
            jobRec.cwd = taskArg.cwd || call.args?.cwd || jobRec.cwd;
            jobRec.sessionKey = taskArg.sessionKey || jobRec.sessionKey;
            jobRec.startedAt = jobRec.startedAt || createdAt;
            if (respTask.status) jobRec.status = respTask.status;
            if (respTask.ok !== undefined) jobRec.ok = Boolean(respTask.ok);
            if (respTask.diffStat) jobRec.diffStat = respTask.diffStat;

            const dispatchLabel =
              kind === 'direct' ? '本地直连提问' : kind === 'review' ? '发起 Git 审查' : '派发任务';
            jobRec.interactions.push({
              ts: createdAt,
              role: 'parent',
              action: kind === 'review' ? 'review_dispatch' : 'dispatch',
              label: dispatchLabel,
              text: jobRec.prompt || '',
              meta: {
                model: jobRec.model,
                effort: jobRec.reasoningEffort,
                sandbox: jobRec.sandbox,
                mode: jobRec.mode,
                batchStepId: respTask.id || taskArg.id || null,
              },
            });

            if (respTask.status && respTask.status !== 'running') {
              const outputStr = typeof respTask.output === 'string' ? respTask.output : '';
              const parsedOut = outputStr ? parseCompletedHeaderFromStepContent(outputStr) : null;
              if (parsedOut) {
                applyCompletedHeaderToJob(jobRec, parsedOut, completedAt);
                if (respTask.ok !== undefined) jobRec.ok = Boolean(respTask.ok);
                if (respTask.status) jobRec.status = respTask.status;
              } else {
                jobRec.finishedAt = completedAt || jobRec.finishedAt;
              }
              const terminalStatus = respTask.status;
              const errorText = respTask.error || respTask.message || parsedOut?.summary || outputStr;
              const action = classifyTerminalAction(terminalStatus, respTask.ok, errorText);
              const replyText =
                (parsedOut?.summary && boundInteractionText(parsedOut.summary)) ||
                (outputStr && boundInteractionText(outputStr)) ||
                (typeof respTask.error === 'string' && respTask.error) ||
                respTask.message ||
                '';
              const termInteraction = {
                ts: completedAt || createdAt,
                role: 'codex',
                action,
                terminalStatus,
                label: TERMINAL_ACTION_LABELS[action],
                text: replyText,
              };
              jobRec.interactions.push(termInteraction);
              stepTerminalEntries.push({ jobRec, action, interaction: termInteraction });
            }

            interactions.push({
              conversationId,
              toolName: call.toolName,
              ts: createdAt,
              completedAt,
              args: taskArg,
              result: respTask,
              rawResultText: null,
              jobId: batchJobId,
            });
          });
          continue;
        }

        // 2. Handle multi-job subagent_wait({ jobIds: [...] })
        const isBatchWaitCall =
          isWaitTool(call.toolName) &&
          (Array.isArray(call.args?.jobIds) ||
            Array.isArray(respJson?.results) ||
            Array.isArray(respJson?.runningJobs) ||
            (respJson?.status === 'cancelled_batch' && Array.isArray(respJson?.jobs)));

        if (isBatchWaitCall) {
          const handledIds = new Set();

          if (respJson?.status === 'cancelled_batch' && Array.isArray(respJson.jobs)) {
            for (const item of respJson.jobs) {
              const jid = typeof item?.jobId === 'string' && item.jobId ? item.jobId : null;
              if (!jid) continue;
              handledIds.add(jid);
              const jobRec = ensureTranscriptJob(jid, { createdAt });
              jobRec.interactions.push({
                ts: createdAt,
                role: 'parent',
                action: 'cancel',
                label: '中断任务 (cancel)',
                text: '请求终止当前子代理轮次',
              });
              if (item.status && item.status !== 'running') {
                const action = classifyTerminalAction(item.status, item.ok, item.error || item.message);
                jobRec.status = item.status;
                jobRec.ok = Boolean(item.ok);
                jobRec.finishedAt = completedAt || jobRec.finishedAt;
                const termInteraction = {
                  ts: completedAt || createdAt,
                  role: 'codex',
                  action,
                  terminalStatus: item.status,
                  label: TERMINAL_ACTION_LABELS[action],
                  text:
                    (typeof item.error === 'string' && item.error) ||
                    (typeof item.message === 'string' && item.message) ||
                    (typeof item.raw === 'string' && boundInteractionText(item.raw)) ||
                    '',
                };
                jobRec.interactions.push(termInteraction);
                stepTerminalEntries.push({ jobRec, action, interaction: termInteraction });
              }
            }
          }

          if (Array.isArray(respJson?.runningJobs)) {
            for (const rj of respJson.runningJobs) {
              const jid = typeof rj?.jobId === 'string' && rj.jobId ? rj.jobId : null;
              if (!jid) continue;
              handledIds.add(jid);
              const jobRec = ensureTranscriptJob(jid, { kind: rj.kind || 'delegate', createdAt });
              if (rj.model) jobRec.model = rj.model;
              if (rj.route) jobRec.route = rj.route;
              if (rj.status) jobRec.status = rj.status;
              if (rj.elapsedMs && !jobRec.durationMs) jobRec.durationMs = rj.elapsedMs;
              const usage = rj.telemetry?.tokenUsage;
              if (usage && typeof usage === 'object') jobRec.tokenUsage = normalizeUsage(usage);
              jobRec.interactions.push({
                ts: createdAt,
                role: 'parent',
                action: 'wait',
                label: `轮询等待 (${call.toolName})`,
                text: `阶段: ${rj.telemetry?.phase || rj.status || 'running'} · 已耗时 ${Math.round(
                  (rj.elapsedMs || 0) / 1000
                )}s`,
              });
            }
          }

          if (Array.isArray(respJson?.results)) {
            for (const item of respJson.results) {
              const jid = typeof item?.jobId === 'string' && item.jobId ? item.jobId : null;
              if (!jid) continue;
              handledIds.add(jid);
              const jobRec = ensureTranscriptJob(jid, { createdAt });
              const outputStr = typeof item.output === 'string' ? item.output : '';
              const parsedOut = outputStr ? parseCompletedHeaderFromStepContent(outputStr) : null;
              if (parsedOut) {
                applyCompletedHeaderToJob(jobRec, parsedOut, completedAt);
              } else {
                jobRec.finishedAt = completedAt || jobRec.finishedAt;
              }
              if (item.model) jobRec.model = item.model;
              if (item.route) jobRec.route = item.route;
              if (item.status) jobRec.status = item.status;
              if (item.ok !== undefined) jobRec.ok = Boolean(item.ok);
              else if (item.isError !== undefined) jobRec.ok = !item.isError;

              jobRec.interactions.push({
                ts: createdAt,
                role: 'parent',
                action: 'wait',
                label: `轮询等待 (${call.toolName})`,
                text:
                  parsedOut && typeof parsedOut.durationMs === 'number'
                    ? `等待结束 · 总耗时 ${Math.round(parsedOut.durationMs / 1000)}s`
                    : '等待结束',
              });

              const terminalStatus = item.status || parsedOut?.status || (item.isError ? 'failed' : 'completed');
              const errorText = item.error || item.message || (item.isError ? outputStr : parsedOut?.summary);
              const action = classifyTerminalAction(terminalStatus, jobRec.ok, errorText);
              const replyText =
                (parsedOut?.summary && boundInteractionText(parsedOut.summary)) ||
                (outputStr && boundInteractionText(outputStr)) ||
                (typeof item.error === 'string' && item.error) ||
                item.message ||
                '';
              const termInteraction = {
                ts: completedAt || createdAt,
                role: 'codex',
                action,
                terminalStatus,
                label: TERMINAL_ACTION_LABELS[action],
                text: replyText,
              };
              jobRec.interactions.push(termInteraction);
              stepTerminalEntries.push({ jobRec, action, interaction: termInteraction });

              interactions.push({
                conversationId,
                toolName: call.toolName,
                ts: createdAt,
                completedAt,
                args: { jobId: jid, mode: call.args?.mode },
                result: item,
                rawResultText: null,
                jobId: jid,
              });
            }
          }

          if (handledIds.size === 0 && Array.isArray(call.args?.jobIds)) {
            for (const jid of call.args.jobIds) {
              if (typeof jid !== 'string' || !jid) continue;
              const jobRec = jobsById.get(jid);
              if (!jobRec) continue;
              jobRec.interactions.push({
                ts: createdAt,
                role: 'parent',
                action: call.args?.cancel ? 'cancel' : 'wait',
                label: call.args?.cancel ? '中断任务 (cancel)' : `轮询等待 (${call.toolName})`,
                text: call.args?.cancel ? '请求终止当前子代理轮次' : '等待任务更新',
              });
            }
          }
          continue;
        }

        // 3. Single-job tools (subagent_delegate, subagent_direct, subagent_review, single subagent_wait, worktree cleanup)
        let jobId = respJson?.jobId || respCompleted?.jobId || call.args?.jobId || null;
        if (!jobId && isDispatchTool(call.toolName) && respCompleted) {
          jobId = `sync_${conversationId.slice(0, 8)}_${step.step_index}_${call.tcIdx}`;
        }
        const isUnknownJobError =
          !respJson &&
          !respCompleted &&
          respStep?.status === 'ERROR' &&
          typeof respStep?.error === 'string' &&
          respStep.error.includes('Unknown or already claimed jobId');

        const evt = {
          conversationId,
          toolName: call.toolName,
          ts: createdAt,
          completedAt,
          args: call.args,
          result: respJson || respCompleted,
          rawResultText: respJson || respCompleted ? null : resolvedRespContent?.slice(0, 600) || null,
          jobId,
        };
        interactions.push(evt);

        if (jobId && !(isUnknownJobError && !jobsById.has(jobId))) {
          const defaultKind = isReviewTool(call.toolName)
            ? 'review'
            : isDirectTool(call.toolName)
            ? 'direct'
            : 'delegate';
          const jobRec = ensureTranscriptJob(jobId, { kind: defaultKind, createdAt });

          if (isDispatchTool(call.toolName)) {
            jobRec.kind = defaultKind;
            if (isDirectTool(call.toolName)) {
              jobRec.mode = 'direct';
              jobRec.route = 'local';
            }
            jobRec.prompt = call.args.prompt
              ? boundInteractionText(String(call.args.prompt))
              : isReviewTool(call.toolName)
              ? '[Git Code Review]'
              : null;
            jobRec.model = call.args.model || respJson?.model || jobRec.model;
            jobRec.reasoningEffort = call.args.reasoningEffort || jobRec.reasoningEffort || (isDirectTool(call.toolName) ? 'low' : 'high');
            jobRec.sandbox = call.args.sandbox || respJson?.sandbox || jobRec.sandbox || (isDirectTool(call.toolName) ? 'read-only' : null);
            jobRec.cwd = call.args.cwd || respJson?.cwd || jobRec.cwd;
            jobRec.sessionKey = call.args.sessionKey || respJson?.sessionKey || jobRec.sessionKey;
            jobRec.startedAt = jobRec.startedAt || createdAt;
          }

          if (respJson) {
            if (respJson.threadId) jobRec.threadId = respJson.threadId;
            if (respJson.model) jobRec.model = respJson.model;
            if (respJson.route) jobRec.route = respJson.route;
            if (respJson.routeReason) jobRec.routeReason = respJson.routeReason;
            if (respJson.status) jobRec.status = respJson.status;
            if (respJson.ok !== undefined) jobRec.ok = Boolean(respJson.ok);
            if (respJson.durationMs) jobRec.durationMs = respJson.durationMs;
            if (respJson.elapsedMs && !jobRec.durationMs) jobRec.durationMs = respJson.elapsedMs;
            if (respJson.diffStat) jobRec.diffStat = respJson.diffStat;
            if (Array.isArray(respJson.changedFiles)) jobRec.changedFiles = respJson.changedFiles;
            if (respJson.status && respJson.status !== 'running') {
              jobRec.finishedAt = completedAt || jobRec.finishedAt;
            }
            const usage = respJson.telemetry?.tokenUsage || respJson.tokenUsage;
            if (usage && typeof usage === 'object') {
              jobRec.tokenUsage = normalizeUsage(usage);
            }
          } else if (respCompleted) {
            applyCompletedHeaderToJob(jobRec, respCompleted, completedAt);
          }

          // Record readable parent <-> subagent interaction entry
          if (isDispatchTool(call.toolName)) {
            const dispatchLabel = isDirectTool(call.toolName)
              ? '本地直连提问'
              : isReviewTool(call.toolName)
              ? '发起 Git 审查'
              : call.args.action && call.args.action !== 'run'
              ? `action=${call.args.action}`
              : '派发任务';
            jobRec.interactions.push({
              ts: createdAt,
              role: 'parent',
              action: isReviewTool(call.toolName) ? 'review_dispatch' : 'dispatch',
              label: dispatchLabel,
              text: jobRec.prompt || '',
              meta: {
                model: jobRec.model,
                effort: jobRec.reasoningEffort,
                sandbox: jobRec.sandbox,
                mode: jobRec.mode,
              },
            });
          } else if (isWaitTool(call.toolName)) {
            if (call.args.steer) {
              jobRec.interactions.push({
                ts: createdAt,
                role: 'parent',
                action: 'steer',
                label: '中途纠偏 (steer)',
                text: String(call.args.steer),
              });
            } else if (call.args.cancel) {
              jobRec.interactions.push({
                ts: createdAt,
                role: 'parent',
                action: 'cancel',
                label: '中断任务 (cancel)',
                text: '请求终止当前子代理轮次',
              });
            } else {
              jobRec.interactions.push({
                ts: createdAt,
                role: 'parent',
                action: 'wait',
                label: `轮询等待 (${call.toolName})`,
                text: respJson
                  ? `阶段: ${respJson.telemetry?.phase || respJson.status || 'running'} · 已耗时 ${Math.round(
                      (respJson.elapsedMs || respJson.durationMs || 0) / 1000
                    )}s`
                  : respCompleted
                  ? `等待结束 · 总耗时 ${Math.round((respCompleted.durationMs || 0) / 1000)}s`
                  : '等待任务更新',
              });
            }
          } else if (isWorktreeCleanupTool(call.toolName)) {
            jobRec.interactions.push({
              ts: createdAt,
              role: 'parent',
              action: 'worktree',
              label: '清理 Worktree',
              text: `force=${Boolean(call.args.force)}`,
            });
          }

          const terminalResp = respJson && respJson.status && respJson.status !== 'running' ? respJson : respCompleted;
          if (terminalResp) {
            const terminalStatus = terminalResp.status;
            const errorText = terminalResp.error || terminalResp.message || respCompleted?.summary;
            const action = classifyTerminalAction(terminalStatus, terminalResp.ok, errorText);
            jobRec.error = terminalResp.error || null;
            const termInteraction = {
              ts: completedAt || createdAt,
              role: 'codex',
              action,
              terminalStatus,
              label: TERMINAL_ACTION_LABELS[action],
              text:
                (typeof terminalResp.output === 'string' && boundInteractionText(terminalResp.output)) ||
                (typeof terminalResp.summary === 'string' && boundInteractionText(terminalResp.summary)) ||
                (typeof terminalResp.error === 'string' && terminalResp.error) ||
                terminalResp.message ||
                '',
            };
            jobRec.interactions.push(termInteraction);
            stepTerminalEntries.push({ jobRec, action, interaction: termInteraction });
          }
        }
      }

      if (stepTerminalEntries.length > 0) {
        const distinctJobIds = new Set(stepTerminalEntries.map((entry) => entry.jobRec.jobId));
        if (distinctJobIds.size === 1) {
          const firstEntry = stepTerminalEntries[0];
          if (!firstEntry.jobRec.interactions.some(isParentFollowup)) {
            const followups = extractParentFollowups(steps, afterIdx, {
              getFullStep,
              terminalAction: firstEntry.action,
            });
            if (followups.length > 0) {
              const insertPos = firstEntry.jobRec.interactions.indexOf(firstEntry.interaction);
              if (insertPos >= 0) {
                firstEntry.jobRec.interactions.splice(insertPos + 1, 0, ...followups);
              } else {
                firstEntry.jobRec.interactions.push(...followups);
              }
            }
          }
        } else {
          // Multi-job batch or parallel waits finishing in the same step: attach Gemini acceptance once to the last completed job.
          const anyAlreadyHasFollowup = stepTerminalEntries.some((entry) =>
            entry.jobRec.interactions.some(isParentFollowup)
          );
          if (!anyAlreadyHasFollowup) {
            const lastEntry = stepTerminalEntries[stepTerminalEntries.length - 1];
            const followups = extractParentFollowups(steps, afterIdx, {
              getFullStep,
              terminalAction: lastEntry.action,
            });
            if (followups.length > 0) {
              lastEntry.jobRec.interactions.push(...followups);
            }
          }
        }
      }
    }

    return { interactions, jobsById, timeline: requestTimeline(steps) };
  }

  function scanAll(onlyConversation = null) {
    const allJobs = new Map();
    const timelines = new Map();
    const convIds = new Set();

    if (!fs.existsSync(brainDir)) return { transcriptJobs: allJobs, convIds: [] };

    let dirs;
    try {
      dirs = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      return { transcriptJobs: allJobs, convIds: [] };
    }

    for (const dirent of dirs) {
      if (!dirent.isDirectory()) continue;
      const convId = dirent.name;
      if (onlyConversation !== null && convId !== onlyConversation) continue;
      const logPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
      if (!fs.existsSync(logPath)) continue;

      let stat;
      try {
        stat = fs.statSync(logPath);
      } catch {
        continue;
      }

      const fullLogPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript_full.jsonl');
      let fullMtimeMs = 0;
      let fullSize = 0;
      try {
        if (fs.existsSync(fullLogPath)) {
          const fStat = fs.statSync(fullLogPath);
          fullMtimeMs = fStat.mtimeMs;
          fullSize = fStat.size;
        }
      } catch {}

      const cached = cache.get(logPath);
      let parsed;
      if (
        cached &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.size === stat.size &&
        cached.fullMtimeMs === fullMtimeMs &&
        cached.fullSize === fullSize
      ) {
        parsed = cached.parsed;
      } else {
        parsed = parseTranscriptFile(logPath, convId);
        cache.set(logPath, { mtimeMs: stat.mtimeMs, size: stat.size, fullMtimeMs, fullSize, parsed });
      }

      if (parsed.timeline?.length) timelines.set(convId, parsed.timeline);
      if (parsed.jobsById.size > 0) {
        convIds.add(convId);
        for (const [jobId, rec] of parsed.jobsById) {
          allJobs.set(jobId, rec);
        }
      }
    }

    return { transcriptJobs: allJobs, convIds: Array.from(convIds), timelines };
  }

  return { scanAll };
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const inputTokens = Number(raw.inputTokens ?? raw.input_tokens ?? 0) || 0;
  const cachedInputTokens = Number(raw.cachedInputTokens ?? raw.cached_input_tokens ?? 0) || 0;
  const outputTokens = Number(raw.outputTokens ?? raw.output_tokens ?? 0) || 0;
  const reasoningOutputTokens = Number(raw.reasoningOutputTokens ?? raw.reasoning_output_tokens ?? 0) || 0;
  const contextUsed = raw.contextUsed ?? raw.context_used ?? null;
  const contextWindow = raw.contextWindow ?? raw.context_window ?? null;
  const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens);
  const cacheHitRatio = inputTokens > 0 ? Number((cachedInputTokens / inputTokens).toFixed(4)) : 0;
  return {
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    contextUsed: typeof contextUsed === 'number' ? contextUsed : null,
    contextWindow: typeof contextWindow === 'number' ? contextWindow : null,
    cacheHitRatio,
  };
}

/**
 * Optionally enrich Codex thread metadata & tokens from ~/.codex/sqlite/state_5.sqlite + rollout files.
 */
function createCodexStoreReader(codexHomeDir) {
  const rolloutCache = new Map();
  const threadRowCache = new Map(); // threadId -> { row, cachedAt }
  const THREAD_CACHE_TTL_MS = 15_000;

  function lookupThreads(threadIds) {
    const result = new Map();
    if (!threadIds || threadIds.length === 0) return result;
    const now = Date.now();
    const missingIds = [];
    for (const tid of threadIds) {
      const hit = threadRowCache.get(tid);
      if (hit && now - hit.cachedAt < THREAD_CACHE_TTL_MS) {
        if (hit.row) result.set(tid, hit.row);
      } else {
        missingIds.push(tid);
      }
    }
    if (missingIds.length === 0) return result;

    const sqlitePath = path.join(codexHomeDir, 'sqlite', 'state_5.sqlite');
    if (!fs.existsSync(sqlitePath)) return result;

    let db;
    try {
      db = new DatabaseSync(sqlitePath, { readOnly: true });
      const placeholders = missingIds.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT id, rollout_path, tokens_used, model, title, first_user_message, reasoning_effort FROM threads WHERE id IN (${placeholders})`
        )
        .all(...missingIds);
      const foundSet = new Set();
      for (const row of rows) {
        foundSet.add(row.id);
        threadRowCache.set(row.id, { row, cachedAt: now });
        result.set(row.id, row);
      }
      for (const tid of missingIds) {
        if (!foundSet.has(tid)) threadRowCache.set(tid, { row: null, cachedAt: now });
      }
    } catch {
      // Ignore busy/missing sqlite
    } finally {
      try {
        db?.close();
      } catch {}
    }
    return result;
  }

  function readRolloutSummary(rolloutPath) {
    if (!rolloutPath || !fs.existsSync(rolloutPath)) return null;
    let stat;
    try {
      stat = fs.statSync(rolloutPath);
    } catch {
      return null;
    }
    const cached = rolloutCache.get(rolloutPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.summary;
    }

    let tokenUsage = null;
    let firstPrompt = null;
    let finalAnswer = null;
    try {
      const lines = fs.readFileSync(rolloutPath, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (!line.trim()) continue;
        const evt = safeJsonParse(line, null);
        if (!evt) continue;
        if (evt.type === 'token_usage_record' && evt.payload?.thread_token_usage) {
          tokenUsage = normalizeUsage(evt.payload.thread_token_usage);
        } else if (evt.type === 'event_msg' && evt.payload?.type === 'token_count' && evt.payload?.info?.total_token_usage) {
          tokenUsage = normalizeUsage({
            ...evt.payload.info.total_token_usage,
            context_window: evt.payload.info.model_context_window,
            context_used: evt.payload.info.last_token_usage?.input_tokens,
          });
        } else if (evt.type === 'response_item' && evt.payload?.type === 'message') {
          if (evt.payload.role === 'user' && !firstPrompt) {
            const txt = evt.payload.content?.map((c) => c.text || '').join('\n').trim();
            if (txt) firstPrompt = boundInteractionText(txt);
          } else if (evt.payload.role === 'assistant') {
            const txt = evt.payload.content?.map((c) => c.text || '').join('\n').trim();
            if (txt) finalAnswer = boundInteractionText(txt);
          }
        }
      }
    } catch {
      return null;
    }

    const summary = { tokenUsage, firstPrompt, finalAnswer };
    rolloutCache.set(rolloutPath, { mtimeMs: stat.mtimeMs, size: stat.size, summary });
    return summary;
  }

  return { lookupThreads, readRolloutSummary };
}

function extractProjectName(cwd, originRepoRoot) {
  const target = originRepoRoot || cwd;
  if (!target || typeof target !== 'string') return '';
  const parts = target.replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean);
  return parts.pop() || '';
}

export function createCodexVizCollector(env = process.env) {
  const policy = loadPolicy(env);
  const paths = resolvePluginPaths(env);
  const defaultMultiplier = resolvePriceMultiplier(env);
  const strataConfig = resolveStrataConfig(env);
  const stateStore = createStateStore({ dataDir: paths.codexDataDir });
  const transcriptScanner = createTranscriptScanner(paths.brainDir);
  const codexStoreReader = createCodexStoreReader(paths.codexHomeDir);
  const quotaCache = createQuotaCache({
    dataDir: paths.codexDataDir,
    fetcher: () => readAppServerRateLimits({ requestTimeoutMs: 12_000 }),
  });
  const client = createLunaClient({
    budgetDir: paths.codexDataDir,
    policyEnv: env,
    gatewayUrl: env.MAGPIE_GATEWAY_URL || 'http://127.0.0.1:3425',
    apiKey: env.MAGPIE_API_KEY || 'magpie',
  });
  const translator = createTranslator({ cacheFile: paths.translationCacheFile, client });

  function relayBusy() {
    if (!fs.existsSync(stateStore.dbPath)) return false;
    let db;
    try {
      db = new DatabaseSync(stateStore.dbPath, { readOnly: true });
      return Boolean(db.prepare("SELECT 1 FROM jobs WHERE status = 'running' AND route = 'relay' LIMIT 1").get());
    } catch {
      return true;
    } finally {
      db?.close();
    }
  }

  function relayAllowed(flow) {
    if (flow.relayBlocked || !flow.jobIds?.length) return false;
    return flow.jobIds.every(id => {
      const record = stateStore.getJob(id);
      return record && !record.dataPolicy && !deniesRelay(policy, record.originRepoRoot || record.cwd);
    });
  }

  function translationCheck(flows) {
    return () => {
      const settings = loadSettings();
      if (settings.metadataOnly || settings.translationDisabled || !flows.every(relayAllowed))
        throw Error("Project policy forbids relay translation");
    };
  }

  const observer = createObserver({
    client, busy: relayBusy,
    cacheFile: path.join(path.dirname(paths.settingsFile), 'luna-observer-v1.json'),
    allowed(flow) {
      const settings = loadSettings();
      const project = settings.projects[flow.projectKey];
      return !settings.metadataOnly && !settings.translationDisabled && relayAllowed(flow) &&
        !!flow.projectKey && (settings.alwaysObserver || project?.observer === true) &&
        (styles.includes(project?.style) ? project.style : '轻松') === flow.style;
    },
  });

  function observe(data, defaultConversationId = '') {
    if (data.action === 'poll' || data.action === 'cancel') return observer.handle(data);
    const conversationId = data.conversationId || defaultConversationId;
    const scope = data.scope === 'current' ? 'current' : 'all';
    let snapshot = lastOverview?.data;
    if (!snapshot || snapshot.meta.requestedScope !== scope ||
        snapshot.meta.activeConversationId !== (conversationId || null)) {
      snapshot = collect({ conversationId, scope, deferReplies: true });
    }
    const flow = snapshot.threads.find(f => f.id === data.flowId && f.projectKey === data.projectKey);
    if (!flow?.observerEnabled || flow.relayBlocked) throw Error('此项目未开启 Luna 或禁止中转');
    if (!snapshot.meta.settings.metadataOnly && !lastOverview?.loaded.has(flow.id)) fillSelectedReplies(flow);
    return observer.handle(data, flow);
  }

  function sanitizeMultiplier(raw) {
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0 || num > 100) return defaultMultiplier;
    return Number(num.toFixed(4));
  }

  function sanitizeTranslationView(raw) {
    return raw === 'en' || raw === 'bilingual' || raw === 'zh' ? raw : 'zh';
  }

  function loadSettings() {
    const raw = readJsonSafe(paths.settingsFile, {});
    const routing = readJsonSafe(paths.routingSettingsFile, {});
    const relayPreferences = raw?.translationModel === TRANSLATION_MODEL;
    return {
      multiplier: sanitizeMultiplier(raw?.multiplier ?? defaultMultiplier),
      translationModel: TRANSLATION_MODEL,
      translationDisabled: /^(1|true|yes|on)$/i.test(String(env.SUBAGENT_DISABLE_TRANSLATION || '').trim()),
      autoTranslate: relayPreferences && raw.autoTranslate === true,
      avatarExpressions: raw?.avatarExpressions !== false,
      alwaysAutoTranslate: relayPreferences && raw.alwaysAutoTranslate === true,
      alwaysObserver: relayPreferences && raw.alwaysObserver === true,
      metadataOnly: raw?.metadataOnly === true || env.SUBAGENT_HISTORY_MODE === 'metadata',
      metadataLocked: env.SUBAGENT_HISTORY_MODE === 'metadata',
      projects: relayPreferences && raw.projects && typeof raw.projects === 'object' ? raw.projects : {},
      translationView: sanitizeTranslationView(raw?.translationView),
      subscriptionSolUpgradeToAstra: routing?.subscriptionSolUpgradeToAstra === undefined
        ? true : routing.subscriptionSolUpgradeToAstra === true,
    };
  }

  function saveSettings(patch = {}) {
    const current = loadSettings();
    const projectKey = patch.projectKey;
    if (projectKey && !/^[0-9a-f]{24}$/.test(projectKey)) throw new Error('Invalid translation project');
    const preferences = {
      ...(projectKey && patch.observer !== undefined ? { observer: patch.observer === true } : {}),
      ...(projectKey && styles.includes(patch.style) ? { style: patch.style } : {}),
      ...(patch.autoTranslate !== undefined ? { autoTranslate: patch.autoTranslate === true } : {}),
    };
    const next = {
      ...current,
      ...(patch.multiplier !== undefined ? { multiplier: sanitizeMultiplier(patch.multiplier) } : {}),
      ...(projectKey ? { projects: {
        ...current.projects,
        [projectKey]: { ...current.projects[projectKey], ...preferences },
      } } : preferences),
      ...(patch.metadataOnly !== undefined ? { metadataOnly: patch.metadataOnly === true } : {}),
      ...(patch.translationView !== undefined
        ? { translationView: sanitizeTranslationView(patch.translationView) }
        : {}),
    };
    delete next.metadataLocked;
    for (const key of ['avatarExpressions', 'alwaysAutoTranslate', 'alwaysObserver']) {
      if (typeof patch[key] === 'boolean') next[key] = patch[key];
    }
    delete next.translationDisabled;
    if (current.metadataLocked) next.metadataOnly = readJsonSafe(paths.settingsFile, {}).metadataOnly === true;
    fs.mkdirSync(path.dirname(paths.settingsFile), { recursive: true });
    writeJsonAtomic(paths.settingsFile, next);
    if (patch.subscriptionSolUpgradeToAstra !== undefined) {
      writeJsonAtomic(paths.routingSettingsFile, {
        subscriptionSolUpgradeToAstra: patch.subscriptionSolUpgradeToAstra === true,
      });
    }
    observer.prune();
    lastOverview = null;
    return loadSettings();
  }

  function loadReplies(jobIds) {
    const artifacts = stateStore.loadJobArtifacts(jobIds);
    const results = stateStore.loadJobResults(jobIds.filter((jobId) => !artifacts.get(jobId)?.finalMessage?.trim()));
    return new Map(jobIds.map((jobId) => {
      const message = artifacts.get(jobId)?.finalMessage?.trim();
      return [jobId, message ? boundInteractionText(message) : extractTextFromMcpResult(results.get(jobId))];
    }));
  }

  function collect({ conversationId = '', scope = 'all', deferReplies = false } = {}) {
    const { projects, ...settings } = loadSettings();
    const multiplier = settings.multiplier;
    const { transcriptJobs, convIds, timelines } = settings.metadataOnly ? { transcriptJobs: new Map(), convIds: [] }
      : transcriptScanner.scanAll(scope === 'current' ? conversationId : null);
    // A wait for another conversation's ID must not seed a conflicting transcript-only job.
    const records = stateStore.loadJobs();
    for (const record of records) {
      const attributed = record.conversationId || record.observedConversationId;
      if (attributed && transcriptJobs.get(record.jobId)?.conversationId !== attributed) transcriptJobs.delete(record.jobId);
    }
    const persistedJobs = records.filter((record) => scope !== 'current' ||
      (conversationId && (record.conversationId || record.observedConversationId || transcriptJobs.get(record.jobId)?.conversationId) === conversationId));
    const workflow = buildWorkflowView(stateStore, persistedJobs, { metadataOnly: true });
    const persistedSessions = stateStore.loadSessions();
    const missingReplies = settings.metadataOnly || deferReplies ? [] : persistedJobs.filter((record) =>
      !transcriptJobs.get(record.jobId)?.interactions?.some((item) => item.role === 'codex' && item.terminalStatus && item.text && !item.meta?.placeholder)
    ).map((record) => record.jobId);
    const replies = loadReplies(missingReplies);

    const mergedById = new Map();

    // Seed from transcript history first
    for (const [jobId, tJob] of transcriptJobs) {
      mergedById.set(jobId, {
        ...tJob,
        interactions: tJob.interactions.map(item => ({ ...item })),
        // Transcript-only jobs not present in jobs.json cannot still be live running
        status: tJob.status === 'running' ? 'archived' : tJob.status,
        modelShort: shortModelName(tJob.model),
        reasoningEffort: tJob.reasoningEffort || 'high',
        trace: [],
        source: 'transcript',
      });
    }

    // Overlay authoritative live/persisted data from plugin_data/codex-subagent/jobs.json
    if (Array.isArray(persistedJobs)) {
      for (const pJob of persistedJobs) {
        if (!pJob || !pJob.jobId) continue;
        const existing = mergedById.get(pJob.jobId);
        const trace = !settings.metadataOnly && Array.isArray(pJob.trace)
          ? pJob.trace.map((t) => ({
              ts: t.ts,
              type: t.type,
              text: t.text,
              exitCode: extractExitCode(t),
              ...(t.type === "cmd" && t.diagnostic ? { diagnostic: readDiagnostic(t.diagnostic) } : {}),
            }))
          : [];

        let resolvedStatus = pJob.status || existing?.status || 'completed';
        let resolvedOk = pJob.ok !== undefined ? Boolean(pJob.ok) : Boolean(existing?.ok);
        let resolvedError = pJob.error || null;
        if (resolvedStatus === 'running') {
          const alive = isOwnerAlive(pJob.ownerPid, pJob.ownerInstanceId);
          const ageMs = pJob.startedAt ? Date.now() - Date.parse(pJob.startedAt) : Infinity;
          if ((pJob.ownerPid && !alive) || (!pJob.ownerPid && ageMs > 30 * 60 * 1000)) {
            resolvedStatus = 'interrupted';
            resolvedOk = false;
            resolvedError = resolvedError || '所属 MCP 进程已退出，任务未正常结束';
          }
        }

        const merged = {
          jobId: pJob.jobId,
          batchId: pJob.batchId,
          workflow: workflow.display.get(pJob.jobId),
          attempts: pJob.attempts,
          dataPolicy: pJob.dataPolicy,
          stepId: pJob.stepId,
          phase: pJob.phase,
          queuedAt: pJob.queuedAt,
          timings: pJob.timings,
          scopeSource: pJob.conversationId ? pJob.scopeSource : (pJob.observedConversationId || existing?.conversationId) ? 'transcript' : 'unknown',
          worktreeBase: pJob.worktreeBase,
          kind: pJob.kind || existing?.kind || 'delegate',
          status: resolvedStatus,
          ok: resolvedOk,
          conversationId: pJob.conversationId || pJob.observedConversationId || existing?.conversationId || null,
          sessionKey: pJob.sessionKey || existing?.sessionKey || null,
          threadId: pJob.threadId || existing?.threadId || null,
          model: pJob.model || existing?.model || 'gpt-6.2-sol',
          modelShort: shortModelName(pJob.model || existing?.model),
          route: pJob.route || existing?.route || inferChannelFromModelId(pJob.model || existing?.model || 'gpt-6.2-sol'),
          mode: pJob.mode || existing?.mode || (pJob.kind === 'direct' ? 'direct' : 'agent'),
          routeReason: pJob.routeReason || existing?.routeReason || null,
          routeEstimate: pJob.routeEstimate && typeof pJob.routeEstimate === 'object' ? pJob.routeEstimate : null,
          quotaUsage: pJob.quotaUsage && typeof pJob.quotaUsage === 'object' ? pJob.quotaUsage : null,
          reasoningEffort: pJob.reasoningEffort || existing?.reasoningEffort || 'high',
          sandbox: pJob.sandbox || existing?.sandbox || 'read-only',
          cwd: pJob.cwd || existing?.cwd || null,
          project: extractProjectName(pJob.cwd || existing?.cwd, pJob.originRepoRoot),
          worktreePath: pJob.worktreePath || null,
          originRepoRoot: pJob.originRepoRoot || null,
          startedAt: pJob.startedAt || existing?.startedAt || pJob.updatedAt,
          updatedAt: pJob.updatedAt || pJob.finishedAt || pJob.startedAt,
          finishedAt: pJob.finishedAt || existing?.finishedAt || null,
          durationMs:
            typeof pJob.durationMs === 'number'
              ? pJob.durationMs
              : existing?.durationMs ??
                (pJob.status === 'running' && pJob.startedAt
                  ? Math.max(0, Date.now() - Date.parse(pJob.startedAt))
                  : null),
          diffStat: settings.metadataOnly ? '' : pJob.diffStat || existing?.diffStat || '',
          changedFiles: settings.metadataOnly ? [] :
            Array.isArray(pJob.changedFiles) && pJob.changedFiles.length > 0
              ? pJob.changedFiles
              : existing?.changedFiles || [],
          error: settings.metadataOnly ? null : resolvedError,
          failureKind: pJob.failureKind,
          reviewedCandidate: !!pJob.candidate?.controllerDecision,
          unreadChars: pJob.unread?.remainingChars || 0,
          scopeViolationsCount: Number(pJob.scopeViolationsTotal ?? pJob.scopeViolationsCount ?? 0),
          prompt: settings.metadataOnly ? null : existing?.prompt || (pJob.prompt ? boundInteractionText(pJob.prompt) : null),
          interactions: Array.isArray(existing?.interactions) ? existing.interactions.map((it) => ({ ...it })) : [],
          tokenUsage: pJob.tokenUsage || existing?.tokenUsage || null,
          deadlineAt: pJob.deadlineAt,
          network: pJob.network,
          continuedFrom: pJob.continuedFrom,
          canContinue: !!(pJob.continuationPolicy && pJob.worktreePath && ['failed', 'timed_out'].includes(pJob.status)),
          liveThinkingSummary: settings.metadataOnly ? null : pJob.liveThinkingSummary || null,
          trace,
          source: existing ? 'merged' : 'coordinator',
        };

        const persistedReplyText = replies.get(pJob.jobId);

        // Backfill lifecycle interactions missing from the transcript.
        if (merged.interactions.length === 0) {
          const hasRealPrompt = Boolean(merged.prompt && merged.prompt.trim());
          merged.interactions.push({
            ts: merged.startedAt,
            role: 'parent',
            action: merged.kind === 'review' ? 'review_dispatch' : 'dispatch',
            label: merged.kind === 'review' ? '发起 Git 审查' : (merged.kind === 'direct' ? '本地直连快通道' : '派发子代理任务'),
            text: hasRealPrompt
              ? merged.prompt
              : merged.cwd
              ? `工作目录: ${merged.cwd}`
              : '通过 subagent-hub 调度执行',
            meta: {
              model: merged.model,
              effort: merged.reasoningEffort,
              sandbox: merged.sandbox,
              ...(hasRealPrompt ? {} : { placeholder: true }),
            },
          });
        } else if (merged.prompt) {
          const dispatchItem = merged.interactions.find(
            (it) =>
              it.role === 'parent' &&
              (it.action === 'dispatch' || it.action === 'review_dispatch') &&
              (!it.text || it.meta?.placeholder)
          );
          if (dispatchItem) {
            dispatchItem.text = merged.prompt;
            if (dispatchItem.meta?.placeholder) dispatchItem.meta = { ...dispatchItem.meta, placeholder: false };
          }
        }
        const existingTerminal = merged.interactions.findLast((it) => it.role === 'codex' && it.terminalStatus);
        if (merged.status !== 'running' && !existingTerminal) {
          const terminalStatus = merged.status;
          const action = classifyTerminalAction(terminalStatus, merged.ok, merged.error);
          const resolvedReply = persistedReplyText || merged.error || merged.diffStat || '';
          const isPlaceholder = deferReplies || !resolvedReply;
          merged.interactions.push({
            ts: merged.finishedAt || merged.updatedAt,
            role: 'codex',
            action,
            terminalStatus,
            label: TERMINAL_ACTION_LABELS[action],
            text: resolvedReply || `耗时 ${Math.round((merged.durationMs || 0) / 1000)}s`,
            ...(isPlaceholder ? { meta: { placeholder: true } } : {}),
          });
        } else if (existingTerminal && persistedReplyText && (!existingTerminal.text || existingTerminal.meta?.placeholder)) {
          existingTerminal.text = persistedReplyText;
          if (existingTerminal.meta?.placeholder) {
            existingTerminal.meta = { ...existingTerminal.meta, placeholder: false };
          }
        }

        if (settings.metadataOnly) merged.interactions = [];
        mergedById.set(pJob.jobId, merged);
      }
    }

    // Enrich missing tokenUsage / prompt from Codex sqlite + rollout jsonl
    const allMerged = Array.from(mergedById.values());
    const threadCounts = new Map();
    for (const job of allMerged) {
      if (job.threadId) threadCounts.set(job.threadId, (threadCounts.get(job.threadId) ?? 0) + 1);
    }
    const threadIds = settings.metadataOnly ? [] : [...threadCounts.keys()];
    const sqliteThreads = codexStoreReader.lookupThreads(threadIds);

    for (const job of allMerged) {
      if (!job.threadId || threadCounts.get(job.threadId) !== 1) continue;
      const tRow = sqliteThreads.get(job.threadId);
      if (tRow) {
        if (!job.prompt && tRow.first_user_message) {
          job.prompt = boundInteractionText(String(tRow.first_user_message));
        }
        const rollout = codexStoreReader.readRolloutSummary(tRow.rollout_path);
        if (rollout) {
          if (!job.tokenUsage && rollout.tokenUsage) job.threadUsage = rollout.tokenUsage;
          if (!job.prompt && rollout.firstPrompt) {
            job.prompt = boundInteractionText(String(rollout.firstPrompt));
          }
        } else if (!job.tokenUsage && typeof tRow.tokens_used === 'number' && tRow.tokens_used > 0) {
          job.threadTotalTokens = tRow.tokens_used;
        }
        if (job.prompt && Array.isArray(job.interactions)) {
          const dispatchItem = job.interactions.find(
            (it) =>
              it.role === 'parent' &&
              (it.action === 'dispatch' || it.action === 'review_dispatch') &&
              (!it.text || it.meta?.placeholder)
          );
          if (dispatchItem) {
            dispatchItem.text = job.prompt;
            if (dispatchItem.meta?.placeholder) dispatchItem.meta = { ...dispatchItem.meta, placeholder: false };
          }
        }
        if (rollout?.finalAnswer && Array.isArray(job.interactions)) {
          const terminalItem = job.interactions.findLast(
            (it) => it.role === 'codex' && it.terminalStatus && (!it.text || it.meta?.placeholder)
          );
          if (terminalItem) {
            terminalItem.text = boundInteractionText(String(rollout.finalAnswer));
            if (terminalItem.meta?.placeholder) terminalItem.meta = { ...terminalItem.meta, placeholder: deferReplies };
          }
        }
      }
    }

    // Filter by scope if requested & current conversation actually has jobs
    const hasCurrentConvJobs = Boolean(
      conversationId && allMerged.some((j) => j.conversationId === conversationId)
    );
    const effectiveScope = scope === 'current' ? 'current' : 'all';

    let visibleJobs =
      effectiveScope === 'current'
        ? allMerged.filter((j) => j.conversationId === conversationId)
        : allMerged;

    // Sort: running first, then newest startedAt descending
    visibleJobs.sort((a, b) => {
      if (a.status === 'running' && b.status !== 'running') return -1;
      if (a.status !== 'running' && b.status === 'running') return 1;
      return Date.parse(b.startedAt || 0) - Date.parse(a.startedAt || 0);
    });

    // Aggregate Stats
    let runningJobs = 0;
    let completedJobs = 0;
    let failedJobs = 0;
    let totalDurationMs = 0;
    let durationCount = 0;
    let totalUncachedInput = 0;
    let totalCachedInput = 0;
    let totalOutput = 0;
    let totalReasoningOutput = 0;
    let officialCostUsd = 0;
    let actualCostUsd = 0;
    let uncachedCostUsd = 0;
    let cachedCostUsd = 0;
    let outputCostUsd = 0;
    let cacheSavedUsd = 0;

    const modelMap = new Map();
    const traceStats = {
      cmdTotal: 0,
      cmdFailed: 0,
      cmdRecovered: 0,
      cmdNoMatch: 0,
      think: 0,
      patch: 0,
      search: 0,
      steer: 0,
      error: 0, warning: 0, rawErrors: 0,
    };

    function addUsage(sample) {
      const usage = sample.tokenUsage;
      const cost = sample.cost;
      const model = shortModelName(sample.model);
      const effort = sample.reasoningEffort || '未知';
      const key = model + ' · ' + effort + ' · ' + sample.route;
      if (!modelMap.has(key)) modelMap.set(key, { label: key, model, effort, route: sample.route, count: 0,
        completed: 0, durationSum: 0, durationCount: 0, netTokens: 0, officialUsd: 0, actualUsd: 0, unknown: 0 });
      const stats = modelMap.get(key);
      stats.count++;
      if (sample.ok) stats.completed++;
      if (Number.isFinite(sample.durationMs)) {
        stats.durationSum += sample.durationMs;
        stats.durationCount++;
      }
      if (usage) {
        totalUncachedInput += usage.uncachedInputTokens || 0;
        totalCachedInput += usage.cachedInputTokens || 0;
        totalOutput += usage.outputTokens || 0;
        totalReasoningOutput += usage.reasoningOutputTokens || 0;
        stats.netTokens += (usage.uncachedInputTokens || 0) + (usage.outputTokens || 0);
      }
      if (!cost || cost.isFallbackRate) { stats.unknown++; return; }
      stats.officialUsd += cost.officialUsd;
      stats.actualUsd += cost.actualUsd;
      officialCostUsd += cost.officialUsd;
      actualCostUsd += cost.actualUsd;
      uncachedCostUsd += cost.uncachedCostUsd;
      cachedCostUsd += cost.cachedCostUsd;
      outputCostUsd += cost.outputCostUsd;
      cacheSavedUsd += cost.cacheSavedUsd;
    }

    for (const job of visibleJobs) {
      if (job.status === 'running') runningJobs += 1;
      else if (job.ok) completedJobs += 1;
      else failedJobs += 1;

      if (typeof job.durationMs === 'number' && job.durationMs >= 0) {
        totalDurationMs += job.durationMs;
        durationCount += 1;
      }

      if (Number.isFinite(job.tokenUsage?.inputTokens) && Number.isFinite(job.tokenUsage?.outputTokens)) {
        job.tokenUsage = normalizeUsage(job.tokenUsage);
      }
      job.cost = computeJobCost(job.tokenUsage, job.model, multiplier, job.route);
      const samples = job.attempts?.length ? job.attempts.map(a => {
        const tokenUsage = Number.isFinite(a.usage?.inputTokens) && Number.isFinite(a.usage?.outputTokens)
          ? normalizeUsage(a.usage) : a.usage;
        const cost = computeJobCost(tokenUsage, a.model, multiplier, a.route);
        return { model: a.model, reasoningEffort: a.effort, ok: a.status === 'completed', route: a.route,
          durationMs: a.end && a.start ? a.end - a.start : null, tokenUsage, cost, routeEstimate: a.estimate };
      }) : [job];
      job.taskUsage = taskUsage(job, samples, multiplier);
      for (const sample of samples) {
        addUsage(sample);
      }

      for (const tr of job.trace || []) {
        if (tr.type === 'cmd' && tr.text?.startsWith('completed:')) {
          traceStats.cmdTotal += 1;
          if (tr.exitCode !== null && tr.exitCode !== 0) {
            if (tr.diagnostic?.state === 'no_match') traceStats.cmdNoMatch += 1;
            else if (tr.diagnostic?.state === 'recovered') traceStats.cmdRecovered += 1;
            else traceStats.cmdFailed += 1;
          }
        } else if (tr.type === 'think' && tr.text?.startsWith('completed:')) {
          traceStats.think += 1;
        } else if (tr.type === 'patch' || tr.type === 'diff') {
          traceStats.patch += 1;
        } else if (tr.type === 'search') {
          traceStats.search += 1;
        } else if (tr.type === 'steer') {
          traceStats.steer += 1;
        } else if (tr.type === 'error') {
          traceStats.rawErrors += 1;
        }
      }
    }

    const totalInput = totalUncachedInput + totalCachedInput;
    const cacheHitRatio = totalInput > 0 ? Number((totalCachedInput / totalInput).toFixed(4)) : 0;

    const sessions = (Array.isArray(persistedSessions) ? persistedSessions : []).filter((s) =>
      effectiveScope === 'current' ? s.conversationId === conversationId : true
    );
    const uncleanedWorktrees = new Set(visibleJobs.filter((job) => job.worktreePath).map((job) => normalizeCwdKey(job.worktreePath))).size;

    // Synchronously attach persisted Chinese translations (0 token overhead)
    translator.attachCachedTranslations(visibleJobs);
    for (const job of visibleJobs) {
      job.processSteps = extractProcessSteps(job.trace);
      job.diagnostics = summarizeDiagnostics(job);
      traceStats.error += job.diagnostics.errors;
      traceStats.warning += job.diagnostics.warnings;
      for (const step of job.processSteps) {
        if (!isTranslatableProcessStep(step)) continue;
        const textZh = translator.getCached(step.text);
        if (textZh) step.textZh = textZh;
      }
      for (const item of job.interactions || []) {
        if (item.role === 'codex' && item.terminalStatus) item.processSteps = job.processSteps;
      }
      if (!job.promptZh && job.prompt) {
        const snippetSrc = job.prompt.replace(/\s+/g, ' ').slice(0, 120);
        const cachedSnippet = translator.getCached(snippetSrc);
        if (cachedSnippet) job.snippetZh = cachedSnippet;
      } else if (job.promptZh) {
        job.snippetZh = job.promptZh.replace(/\s+/g, ' ').slice(0, 80);
      }
      job.hasUntranslated = Boolean(
        (job.prompt && translator.needsTranslation(job.prompt) && !job.promptZh) ||
          job.processSteps.some((step) => isTranslatableProcessStep(step) && !step.textZh && translator.needsTranslation(step.text)) ||
          (job.interactions || []).some(
            (it) =>
              it.role &&
              it.action !== 'wait' &&
              it.action !== 'worktree' &&
              it.action !== 'cancel' &&
              !isParentFollowup(it) &&
              it.text &&
              translator.needsTranslation(it.text) &&
              !it.textZh
          )
      );
    }

    // Aggregate multi-turn runs sharing the same threadId / sessionKey into unified flows
    const sessionToThread = new Map();
    for (const job of visibleJobs) {
      if (job.sessionKey && job.threadId) {
        sessionToThread.set(`${job.conversationId || 'global'}:${job.sessionKey}`, job.threadId);
      }
    }

    const threadGroups = new Map();
    for (const job of visibleJobs) {
      const resolvedThread =
        job.threadId ||
        (job.sessionKey ? sessionToThread.get(`${job.conversationId || 'global'}:${job.sessionKey}`) : null);
      const start = Date.parse(job.startedAt);
      const request = timelines?.get(job.conversationId)?.findLast(segment => segment.at <= start);
      if (request) job.request = request;
      const key = request && createHash('sha256').update(normalizeCwdKey(job.originRepoRoot || job.cwd || '')).digest('hex').slice(0, 12);
      const flowId = request
        ? `request:${job.conversationId}:${request.index}:${key}`
        : job.batchId
        ? `batch:${job.conversationId || 'unknown'}:${job.batchId}`
        : job.conversationId
        ? `conv:${job.conversationId}`
        : resolvedThread
        ? `thread:${resolvedThread}`
        : job.sessionKey
        ? `sess:global:${job.sessionKey}`
        : `job:${job.jobId}`;
      job.flowId = flowId;
      if (!threadGroups.has(flowId)) threadGroups.set(flowId, []);
      threadGroups.get(flowId).push(job);
    }

    const threads = [];
    for (const [flowId, groupJobs] of threadGroups.entries()) {
      const turns = [...groupJobs].sort(
        (a, b) => Date.parse(a.startedAt || 0) - Date.parse(b.startedAt || 0)
      );
      linkRecovery(turns);
      const first = turns[0];
      const latest = turns[turns.length - 1];
      const anyRunning = turns.some((t) => t.status === 'running');
      const failures = turns.filter((turn) => turn.status !== 'running' && !turn.ok);
      const completedCount = turns.filter((turn) => turn.ok && turn.status !== 'running').length;
      const finalTurn = turns.reduce((last, turn) => Date.parse(turn.finishedAt || turn.updatedAt) >
        Date.parse(last.finishedAt || last.updatedAt) ? turn : last);
      const finishedAt = anyRunning ? null : finalTurn.finishedAt || finalTurn.updatedAt || null;
      const wallMs = (anyRunning ? Date.now() : Date.parse(finishedAt)) - Date.parse(first.startedAt);
      const activeTurn = turns.findLast((turn) => turn.status === 'running') || finalTurn;

      let durSum = 0;
      let hasDur = false;
      let inTok = 0;
      let uncTok = 0;
      let cacTok = 0;
      let outTok = 0;
      let reaTok = 0;
      let hasUsage = false;
      let ctxUsed = null;
      let ctxWin = null;

      let offUsd = 0;
      let actUsd = 0;
      let uncUsd = 0;
      let cacUsd = 0;
      let outUsd = 0;
      let savUsd = 0;
      let hasCost = false;

      const mergedInteractions = [];
      const mergedTrace = [];
      const processSteps = [];
      const diffParts = [];
      const turnSummaries = [];
      const changedFilesMap = new Map();
      let scopeViolationsCount = 0;
      let subTurns = 0;
      let measuredSubTurns = 0;
      let quota5hSum = 0;
      let quotaWkSum = 0;
      let knownFiveHour = 0;
      let knownWeekly = 0;

      const resolveTurnQuota = (turn) => {
        if (turn.route !== 'subscription') return null;
        const measured = turn.quotaUsage?.basis === 'per_job' && turn.quotaUsage?.measured === true;
        const est5h = turn.routeEstimate?.estimated5hPct;
        const estWk = turn.routeEstimate?.estimatedWeeklyPct;
        const m5h = measured && typeof turn.quotaUsage?.used5hPct === 'number' ? turn.quotaUsage.used5hPct : null;
        const mWk = measured && typeof turn.quotaUsage?.usedWeeklyPct === 'number' ? turn.quotaUsage.usedWeeklyPct : null;
        const used5hPct = m5h !== null ? m5h : (Number.isFinite(est5h) ? est5h : null);
        const usedWeeklyPct = mWk !== null ? mWk : (Number.isFinite(estWk) ? estWk : null);
        if (used5hPct === null && usedWeeklyPct === null) return null;
        return {
          measured: measured && m5h !== null && mWk !== null,
          used5hPct: used5hPct !== null ? Number(used5hPct.toFixed(1)) : null,
          usedWeeklyPct: usedWeeklyPct !== null ? Number(usedWeeklyPct.toFixed(1)) : null,
        };
      };

      turns.forEach((turn, idx) => {
        const turnIndex = idx + 1;
        scopeViolationsCount += turn.scopeViolationsCount || 0;
        const turnQuota = resolveTurnQuota(turn);
        if (turn.route === 'subscription') {
          subTurns += 1;
          if (turnQuota) {
            if (turnQuota.used5hPct !== null) knownFiveHour++;
            if (turnQuota.usedWeeklyPct !== null) knownWeekly++;
            quota5hSum += turnQuota.used5hPct || 0;
            quotaWkSum += turnQuota.usedWeeklyPct || 0;
            if (turnQuota.measured) measuredSubTurns += 1;
          }
        }
        if (typeof turn.durationMs === 'number' && turn.durationMs >= 0) {
          durSum += turn.durationMs;
          hasDur = true;
        }
        if (turn.tokenUsage) {
          hasUsage = true;
          inTok += turn.tokenUsage.inputTokens || 0;
          uncTok += turn.tokenUsage.uncachedInputTokens || 0;
          cacTok += turn.tokenUsage.cachedInputTokens || 0;
          outTok += turn.tokenUsage.outputTokens || 0;
          reaTok += turn.tokenUsage.reasoningOutputTokens || 0;
          if (turn.tokenUsage.contextUsed) ctxUsed = turn.tokenUsage.contextUsed;
          if (turn.tokenUsage.contextWindow) ctxWin = turn.tokenUsage.contextWindow;
        }
        if (turn.cost) {
          hasCost = true;
          offUsd += turn.cost.officialUsd || 0;
          actUsd += turn.cost.actualUsd || 0;
          uncUsd += turn.cost.uncachedCostUsd || 0;
          cacUsd += turn.cost.cachedCostUsd || 0;
          outUsd += turn.cost.outputCostUsd || 0;
          savUsd += turn.cost.cacheSavedUsd || 0;
        }
        if (turn.diffStat) {
          diffParts.push(turns.length > 1 ? `[第 ${turnIndex} 轮]\n${turn.diffStat}` : turn.diffStat);
        }
        for (const cf of turn.changedFiles || []) {
          if (cf && cf.path) changedFilesMap.set(cf.path, cf);
        }

        turnSummaries.push({
          brief: summarizeTask(turn),
          hasUntranslated: turn.hasUntranslated,
          diffStat: turn.diffStat,
          changedFiles: turn.changedFiles,
          kind: turn.kind,
          mode: turn.mode,
          batchId: turn.batchId,
          failureKind: turn.failureKind,
          unreadChars: turn.unreadChars,
          scopeViolationsCount: turn.scopeViolationsCount,
          tokenUsage: turn.tokenUsage,
          cost: turn.cost,
          taskUsage: turn.taskUsage,
          threadId: turn.threadId,
          sessionKey: turn.sessionKey,
          sandbox: turn.sandbox,
          finishedAt: turn.finishedAt,
          turnIndex,
          jobId: turn.jobId,
          workflow: turn.workflow,
          attempts: turn.attempts,
          stepId: turn.stepId,
          phase: turn.phase,
          timings: turn.timings,
          queuedAt: turn.queuedAt,
          scopeSource: turn.scopeSource,
          cwd: turn.cwd,
          worktreePath: turn.kind === 'review' ? null : turn.worktreePath,
          worktreeBase: turn.worktreeBase,
          status: turn.status,
          ok: turn.ok,
          durationMs: turn.durationMs,
          deadlineAt: turn.deadlineAt,
          network: turn.network,
          continuedFrom: turn.continuedFrom,
          canContinue: turn.canContinue,
          modelShort: turn.modelShort,
          route: turn.route || null,
          routeReason: turn.routeReason || null,
          quotaUsage: turnQuota,
          accountWindow: turn.quotaUsage?.basis === 'account_window' ? turn.quotaUsage : null,
          reasoningEffort: turn.reasoningEffort,
          cacheHitRatio: turn.tokenUsage?.cacheHitRatio ?? null,
          actualUsd: turn.cost?.actualUsd ?? null,
          startedAt: turn.startedAt,
          processSteps: turn.processSteps,
        });
        for (const step of turn.processSteps) processSteps.push({ ...step, turnIndex });

        for (const it of turn.interactions || []) {
          mergedInteractions.push({
            ...it,
            turnIndex,
            turnJobId: turn.jobId,
            turnModel: turn.model,
            turnModelShort: turn.modelShort,
            turnRoute: turn.route || inferChannelFromModelId(turn.model),
            turnMode: turn.mode || (turn.kind === 'direct' ? 'direct' : 'agent'),
            turnKind: turn.kind,
          });
        }
        for (const tr of turn.trace || []) {
          mergedTrace.push({
            ...tr,
            turnIndex,
            turnJobId: turn.jobId,
          });
        }
      });

      const mergedTokenUsage = hasUsage
        ? {
            inputTokens: inTok,
            uncachedInputTokens: uncTok,
            cachedInputTokens: cacTok,
            outputTokens: outTok,
            reasoningOutputTokens: reaTok,
            cacheHitRatio: inTok > 0 ? Number((cacTok / inTok).toFixed(4)) : 0,
            reasoningShare: outTok > 0 ? Number((reaTok / outTok).toFixed(4)) : 0,
            contextUsed: ctxUsed,
            contextWindow: ctxWin,
          }
        : null;

      const mergedQuotaUsage = knownFiveHour || knownWeekly
        ? {
            measured: subTurns > 0 && measuredSubTurns === subTurns,
            used5hPct: knownFiveHour === subTurns ? Number(quota5hSum.toFixed(1)) : null,
            usedWeeklyPct: knownWeekly === subTurns ? Number(quotaWkSum.toFixed(1)) : null,
          }
        : null;

      const mergedCost = hasCost
        ? {
            officialUsd: Number(offUsd.toFixed(6)),
            actualUsd: Number(actUsd.toFixed(6)),
            uncachedCostUsd: Number(uncUsd.toFixed(6)),
            cachedCostUsd: Number(cacUsd.toFixed(6)),
            outputCostUsd: Number(outUsd.toFixed(6)),
            cacheSavedUsd: Number(savUsd.toFixed(6)),
            multiplier: subTurns === turns.length ? 0 : multiplier,
          }
        : null;

      const firstWithPrompt = turns.find((t) => t.prompt) || first;
      const latestWithWorktree = turns.findLast((turn) => turn.worktreePath && turn.kind !== 'review') || null;

      let liveActivity = null;
      if (anyRunning) {
        let latestEntry = null;
        let latestMeaningfulEntry = null;
        for (const entry of mergedTrace) {
          const ts = Date.parse(entry.ts) || 0;
          if (!latestEntry || ts >= (Date.parse(latestEntry.ts) || 0)) latestEntry = entry;
          if (
            typeof entry.text === 'string' && entry.text.trim() &&
            (!latestMeaningfulEntry || ts >= (Date.parse(latestMeaningfulEntry.ts) || 0))
          ) {
            latestMeaningfulEntry = entry;
          }
        }
        const activity = latestMeaningfulEntry || latestEntry;
        liveActivity = {
          type: activity?.type || 'running',
          text: activity ? activity.text ?? '' : '正在思考并执行任务…',
          ts: activity?.ts || latest.updatedAt || latest.startedAt,
          elapsedMs: Math.max(0, Date.now() - Date.parse(activeTurn.startedAt)) || 0,
        };
      }

      const participantSet = new Set();
      const modelsUsedSet = new Set();
      let hasLocal = false;
      let hasCloud = false;
      for (const turn of turns) {
        const tRoute = turn.route || inferChannelFromModelId(turn.model);
        const isQwen = tRoute === 'local' || /qwen|strata/i.test(String(turn.model || ''));
        if (isQwen) {
          participantSet.add('qwen');
          hasLocal = true;
        } else {
          participantSet.add('gpt');
          hasCloud = true;
        }
        if (turn.modelShort) modelsUsedSet.add(turn.modelShort);
      }
      const participants = [...participantSet];
      const modelsUsed = [...modelsUsedSet];

      const runningTurns = turns.filter((t) => t.status === 'running');
      const runningJobIds = runningTurns.map((t) => t.jobId);
      const activeCancelJobId = runningJobIds.at(-1) || null;
      const activeWorktreeJobId = latestWithWorktree?.jobId || null;
      const roots = new Set(turns.map((turn) => turn.originRepoRoot || turn.cwd).filter(Boolean).map((root) => normalizeCwdKey(root)));
      const projectKey = roots.size === 1 ? createHash('sha256').update([...roots][0]).digest('hex').slice(0, 24) : null;
      const preferences = projectKey && projects[projectKey] || {};
      const relayBlocked = turns.some(turn => turn.dataPolicy || deniesRelay(policy, turn.originRepoRoot || turn.cwd));

      const canRelay = !!projectKey && !relayBlocked && !settings.metadataOnly && !settings.translationDisabled;
      const observerEnabled = canRelay && (settings.alwaysObserver || preferences.observer === true);
      const style = styles.includes(preferences.style) ? preferences.style : '轻松';
      const request = summarizeRequest(turns, anyRunning);
      for (const turn of turns) delete turn.request;
      const digestKey = observerEnabled ? observationKey({ id: flowId, projectKey, request, style, turns: turnSummaries }) : null;
      threads.push({
        id: flowId,
        workflow: latest.workflow,
        request, observerEnabled, style, digestKey,
        digest: digestKey ? observer.cached(digestKey) : null,
        projectKey,
        relayBlocked,
        autoTranslate: canRelay && (settings.alwaysAutoTranslate || (preferences.autoTranslate ?? settings.autoTranslate) === true),
        jobId: latest.jobId,
        jobIds: turns.map((t) => t.jobId),
        runningJobIds,
        activeCancelJobId,
        activeWorktreeJobId,
        turnCount: turns.length,
        turns: turnSummaries,
        participants,
        modelsUsed,
        hasLocal,
        hasCloud,
        isMultiAgent: participants.length > 1,
        kind: latest.kind,
        mode: latest.mode || (latest.kind === 'direct' ? 'direct' : 'agent'),
        status: anyRunning ? 'running' : failures.length && completedCount ? 'partial_failure' : failures[0]?.status || latest.status,
        ok: !anyRunning && failures.length === 0,
        completedCount,
        failedCount: failures.length,
        batchId: first.batchId,
        conversationId: latest.conversationId || first.conversationId || null,
        sessionKey: turns.find((t) => t.sessionKey)?.sessionKey || null,
        threadId: turns.find((t) => t.threadId)?.threadId || null,
        model: latest.model,
        modelShort: latest.modelShort,
        route: latest.route || inferChannelFromModelId(latest.model),
        routeReason: latest.routeReason || null,
        quotaUsage: mergedQuotaUsage,
        reasoningEffort: latest.reasoningEffort,
        sandbox: latest.sandbox,
        cwd: latest.cwd || first.cwd || null,
        project: extractProjectName(latest.cwd || first.cwd, latest.originRepoRoot || first.originRepoRoot),
        worktreePath: latestWithWorktree?.worktreePath || null,
        startedAt: first.startedAt,
        updatedAt: finalTurn.updatedAt || finalTurn.finishedAt || finalTurn.startedAt,
        finishedAt,
        durationMs: Number.isFinite(wallMs) && wallMs >= 0 ? wallMs : latest.durationMs,
        computeMs: hasDur ? durSum : null,
        error: failures.find((turn) => turn.error)?.error || null,
        failureKind: failures.find((turn) => turn.failureKind)?.failureKind,
        unreadChars: turns.reduce((sum, t) => sum + (t.unreadChars || 0), 0),
        scopeViolationsCount,
        liveActivity,
        network: activeTurn.network,
        deadlineAt: activeTurn.deadlineAt,
        liveThinkingSummary: anyRunning ? activeTurn.liveThinkingSummary || null : null,
        liveProcessSteps: anyRunning ? activeTurn.processSteps.slice(-12) : [],
        prompt: firstWithPrompt.prompt || null,
        promptZh: firstWithPrompt.promptZh || null,
        snippetZh: firstWithPrompt.snippetZh || null,
        tokenUsage: mergedTokenUsage,
        cost: mergedCost,
        diffStat: diffParts.join('\n\n'),
        changedFiles: Array.from(changedFilesMap.values()),
        interactions: mergedInteractions,
        trace: mergedTrace,
        processSteps,
        hasUntranslated: turns.some((t) => t.hasUntranslated),
      });
    }

    threads.sort((a, b) => {
      if (a.status === 'running' && b.status !== 'running') return -1;
      if (a.status !== 'running' && b.status === 'running') return 1;
      return Date.parse(b.updatedAt || b.startedAt || 0) - Date.parse(a.updatedAt || a.startedAt || 0);
    });

    return {
      runs: workflow.summaries,
      relaySpending: relaySpending(paths.codexDataDir),
      meta: {
        activeConversationId: conversationId || null,
        hasCurrentConvJobs,
        requestedScope: scope,
        effectiveScope,
        conversationsCount: convIds.length,
        codexDataDir: paths.codexDataDir,
        cachedQuota: quotaCache.getCached(),
        settings,
        translation: (() => {
          const ts = translator.getStats();
          return {
            ...ts,
            actualCostUsd: Number(((ts.costUsd || 0) * multiplier).toFixed(6)),
          };
        })(),
        updatedAt: new Date().toISOString(),
      },
      summary: {
        totalJobs: visibleJobs.length,
        totalThreads: threads.length,
        runningJobs,
        completedJobs,
        failedJobs,
        successRate:
          completedJobs + failedJobs > 0
            ? Number(((completedJobs / (completedJobs + failedJobs)) * 100).toFixed(1))
            : 0,
        totalDurationMs,
        avgDurationMs: durationCount > 0 ? Math.round(totalDurationMs / durationCount) : 0,
        totalUncachedInput,
        totalCachedInput,
        totalOutput,
        totalReasoningOutput,
        netTokens: totalUncachedInput + totalOutput,
        cacheHitRatio,
        multiplier,
        officialCostUsd,
        actualCostUsd,
        uncachedCostUsd,
        cachedCostUsd,
        outputCostUsd,
        cacheSavedUsd,
        activeSessionsCount: sessions.length,
        uncleanedWorktrees,
      },
      modelStats: Array.from(modelMap.values())
        .map((m) => ({
          ...m,
          avgDurationMs: m.durationCount > 0 ? Math.round(m.durationSum / m.durationCount) : 0,
        }))
        .sort((a, b) => b.count - a.count),
      traceStats,
      threads,
      jobs: visibleJobs,
      sessions,
    };
  }

  function fillSelectedReplies(flow) {
    const missing = flow.interactions.filter((item) => item.role === 'codex' && item.terminalStatus && (!item.text || item.meta?.placeholder));
    const replies = loadReplies([...new Set(missing.map((item) => item.turnJobId))]);
    for (const item of missing) {
      const text = replies.get(item.turnJobId);
      if (!text) continue;
      item.text = text;
      item.meta = { ...item.meta, placeholder: false };
      item.textZh = translator.getCached(text) || null;
      if (!item.textZh && translator.needsTranslation(text)) {
        flow.hasUntranslated = true;
        const turn = flow.turns.find(t => t.jobId === item.turnJobId);
        if (turn) turn.hasUntranslated = true;
      }
    }
  }

  let lastOverview;
  function overview({ conversationId = '', scope = 'all', selectedFlowId = null, revision = null, full = false,
    page = 0, project = 'ALL', changedOnly = false } = {}) {
    if (full === true) return collect({ conversationId, scope });
    const stamps = [stateStore.dbPath, stateStore.dbPath + '-wal', paths.settingsFile, paths.translationCacheFile,
      path.join(paths.codexDataDir, 'jobs.json'), path.join(paths.codexDataDir, 'quota-cache.json')].map((filename) => {
      const stat = fs.statSync(filename, { throwIfNoEntry: false });
      return stat ? `${stat.mtimeMs}/${stat.size}` : '';
    });
    const key = JSON.stringify([conversationId, scope, stamps]);
    const maxAge = lastOverview?.data.summary.runningJobs ? 2_000 : 15_000;
    if (!lastOverview || lastOverview.key !== key || Date.now() - lastOverview.at >= maxAge || !revision) {
      const data = collect({ conversationId, scope, deferReplies: true });
      lastOverview = { key, data, at: Date.now(), loaded: new Set(), revision: createHash('sha256').update(key + data.meta.updatedAt).digest('hex').slice(0, 20) };
    }
    const { data } = lastOverview;
    const projects = [...new Set(data.threads.map((flow) => flow.project).filter(Boolean))].sort();
    const matching = data.threads.filter((flow) => (project === 'ALL' || flow.project === project) &&
      (!changedOnly || flow.changedFiles.length || flow.diffStat));
    const pageSize = 60;
    const pages = Math.max(1, Math.ceil(matching.length / pageSize));
    const pageIndex = Number.isSafeInteger(page) ? Math.max(0, Math.min(page, pages - 1)) : 0;
    const visible = matching.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize);
    const detail = visible.find((flow) => flow.id === selectedFlowId) || visible[0];
    const currentRevision = `${lastOverview.revision}:${JSON.stringify([detail?.id, pageIndex, project, changedOnly])}`;
    if (revision === currentRevision) return { unchanged: true, meta: { revision } };
    if (detail && !data.meta.settings.metadataOnly && !lastOverview.loaded.has(detail.id)) {
      fillSelectedReplies(detail);
      lastOverview.loaded.add(detail.id);
    }
    return {
      ...data,
      meta: { ...data.meta, revision: currentRevision },
      pageInfo: { projects, page: pageIndex, pages, pageSize, matches: matching.length },
      jobs: data.jobs.slice(0, 24).map((job) => ({
        jobId: job.jobId, flowId: job.flowId, conversationId: job.conversationId,
        kind: job.kind, status: job.status, ok: job.ok, reasoningEffort: job.reasoningEffort, modelShort: job.modelShort, route: job.route,
        startedAt: job.startedAt, finishedAt: job.finishedAt, durationMs: job.durationMs,
      })),
      threads: visible.map((flow) => {
        if (flow === detail) {
          if (flow.digestKey) flow.digest = observer.cached(flow.digestKey) || null;
          return flow;
        }
        const { turns, trace, processSteps, interactions, liveProcessSteps, mergedTrace, jobIds, runningJobIds, liveActivity, liveThinkingSummary, error, ...summary } = flow;
        return {
          ...summary, request: { title: flow.request.title, outcome: flow.request.outcome },
          digest: flow.digest ? { title: flow.digest.title } : null, summaryOnly: true, prompt: flow.prompt?.slice(0, 120), promptZh: flow.promptZh?.slice(0, 120),
          changedFiles: flow.changedFiles.slice(0, 1), diffStat: flow.diffStat?.slice(0, 100),
          trace: [], turns: [], interactions: [], processSteps: [], liveProcessSteps: [],
        };
      }),
    };
  }

  function translationOverview(conversationId, scope) {
    const snapshot = collect({ conversationId, scope });
    if (snapshot.meta.settings.metadataOnly) throw new Error('仅元数据视图不提供翻译');
    if (snapshot.meta.settings.translationDisabled) throw new Error('已禁止发送内容到翻译中转站');
    return snapshot;
  }

  async function translateJob({ flowId, jobId, conversationId = '', scope = 'all', automatic = false } = {}) {
    if (!flowId && !jobId) throw new Error('flowId or jobId is required');
    const overview = translationOverview(conversationId, scope);
    const targetFlow =
      (flowId && overview.threads.find((t) => t.id === flowId)) ||
      (jobId && overview.threads.find((t) => t.jobIds.includes(jobId))) ||
      null;
    if (!targetFlow) throw new Error('Job or thread not found');
    if (targetFlow.relayBlocked) throw new Error('Project policy forbids relay translation');
    if (automatic && (!targetFlow.autoTranslate || overview.meta.settings.translationView === 'en')) {
      return { ok: true, skipped: true };
    }

    const texts = [];
    const selected = jobId ? targetFlow.turns.find(t => t.jobId === jobId) : null;
    if (jobId && !selected) throw Error('所选任务已变化，请刷新');
    if (!selected && targetFlow.prompt && !targetFlow.promptZh) texts.push(targetFlow.prompt);
    for (const item of targetFlow.interactions || []) {
      if (selected && item.turnJobId !== selected.jobId) continue;
      if (
        item.action === 'wait' ||
        item.action === 'worktree' ||
        item.action === 'cancel' ||
        isParentFollowup(item) ||
        !item.text ||
        item.textZh
      ) {
        continue;
      }
      texts.push(item.text);
    }
    const stepTexts = new Set();
    for (const step of selected?.processSteps || targetFlow.processSteps) {
      if (stepTexts.size >= 24) break;
      if (isTranslatableProcessStep(step) && !step.textZh && translator.needsTranslation(step.text)) {
        stepTexts.add(step.text);
      }
    }
    texts.push(...stepTexts);

    const res = await translator.translateTexts(texts, translationCheck([targetFlow]));
    return { ok: true, flowId: targetFlow.id, jobId: selected?.jobId ?? targetFlow.jobId, ...res };
  }

  async function translateSnippets({ conversationId = '', scope = 'all', limit = 20, flowIds } = {}) {
    const overview = translationOverview(conversationId, scope);
    const selected = flowIds === undefined ? null : new Set(flowIds);
    const flows = overview.threads
      .filter((thread) => !thread.relayBlocked && (!selected || selected.has(thread.id)))
      .slice(0, Math.max(0, Math.min(limit, 20)))
      .filter((thread) => thread.prompt && !thread.promptZh && !thread.snippetZh);
    const snippets = flows.map((thread) => thread.prompt.replace(/\s+/g, ' ').slice(0, 120));
    return { ok: true, mode: 'snippets', ...await translator.translateTexts(snippets, translationCheck(flows)) };
  }

  function enrichStrataWithRuntime(localStrata) {
    const rt = stateStore.getStrataRuntime();
    if (!rt) return localStrata;
    const idleStopMs = Number(rt.idleStopMs || strataConfig.idleStopMs || 0);
    const lastActiveAt = Number(rt.lastActiveAt || rt.startedAt || 0);
    const idleRemainingMs =
      rt.managed && idleStopMs > 0 && lastActiveAt > 0
        ? Math.max(0, idleStopMs - Math.max(0, Date.now() - lastActiveAt))
        : null;
    return {
      ...localStrata,
      lifecycle: {
        managed: Boolean(rt.managed),
        managedPid: rt.managedPid ?? null,
        startedAt: rt.startedAt ? new Date(rt.startedAt).toISOString() : null,
        idleStopMs,
        idleRemainingMs,
      },
    };
  }

  async function getHealth() {
    const [doctor, localStrata] = await Promise.all([
      runDoctor({
        dataDir: paths.codexDataDir,
        pluginRoot: PLUGIN_ROOT,
        serverVersion: HUB_VERSION,
        requestTimeoutMs: 12_000,
      }),
      probeStrataHealth({ baseUrl: strataConfig.baseUrl, timeoutMs: 800 }),
    ]);
    return { ...doctor, localStrata: enrichStrataWithRuntime(localStrata) };
  }

  async function getQuota({ force = false } = {}) {
    const [quota, localStrata] = await Promise.all([
      quotaCache.get({ force: Boolean(force) }),
      probeStrataHealth({ baseUrl: strataConfig.baseUrl, timeoutMs: 800 }),
    ]);
    return { ...quota, localStrata: enrichStrataWithRuntime(localStrata) };
  }

  async function waitForControlAck(reqId, reqPath, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ack = stateStore.readControlAck(reqId);
      if (ack) return { ack, withdrawn: false };
      await new Promise((r) => setTimeout(r, 50));
    }
    // Atomically withdraw unclaimed request file. If unlink throws ENOENT, an MCP server already claimed it (.claim),
    // so keep polling for its ack rather than running a duplicate concurrent fallback!
    try {
      fs.unlinkSync(reqPath);
      const lateAck = stateStore.readControlAck(reqId);
      if (lateAck) return { ack: lateAck, withdrawn: false };
      return { ack: null, withdrawn: true };
    } catch (err) {
      if (err?.code === 'ENOENT') {
        const extraDeadline = Date.now() + 8000;
        while (Date.now() < extraDeadline) {
          const ack = stateStore.readControlAck(reqId);
          if (ack) return { ack, withdrawn: false };
          await new Promise((r) => setTimeout(r, 60));
        }
        return { ack: null, withdrawn: false };
      }
      return { ack: null, withdrawn: false };
    }
  }

  async function dispatchControl({ action, jobId, sessionKey, threadId, cwd, mode, cleanupAfter = false, force = false } = {}) {
    if (!['cancel_job', 'cleanup_worktree', 'integrate_worktree', 'close_session', 'start_strata', 'stop_strata'].includes(action)) {
      throw new Error(`Unsupported control action: ${String(action)}`);
    }

    if (action === 'start_strata' || action === 'stop_strata') {
      const { reqId, reqPath } = stateStore.enqueueControlRequest({
        action,
        payload: { force: true },
      });
      const ackTimeoutMs = action === 'start_strata' ? 25000 : 8000;
      const { ack, withdrawn } = await waitForControlAck(reqId, reqPath, ackTimeoutMs);
      if (ack) return ack;
      if (!withdrawn) {
        return { ok: false, error: 'MCP 服务正在后台处理本地 Qwen4 启停请求，请稍后刷新查看状态' };
      }
      return { ok: false, error: 'MCP 未在线，未执行启停。请先恢复 MCP 服务。' };
    }

    const persistedJobs = stateStore.loadJobs();
    const targetJob = jobId ? persistedJobs.find((j) => j.jobId === jobId) : null;

    if (action === 'cancel_job') {
      if (!jobId) throw new Error('jobId is required');
      if (targetJob && targetJob.status === 'running' && targetJob.ownerPid && !isOwnerAlive(targetJob.ownerPid, targetJob.ownerInstanceId)) {
        stateStore.recoverOrphanedJobs();
        return { ok: true, status: 'interrupted', jobId, recovered: true, message: '原 MCP 进程已退出，已回收为中断状态' };
      }
      const { reqId, reqPath } = stateStore.enqueueControlRequest({
        action,
        payload: { jobId },
        targetPid: targetJob?.ownerPid ?? null,
        targetInstanceId: targetJob?.ownerInstanceId ?? null,
      });
      const { ack } = await waitForControlAck(reqId, reqPath, 4500);
      if (ack) return ack;
      return { ok: false, error: '未收到运行中 MCP 进程的响应（任务可能已结束或所属进程已关闭）' };
    }

    if (action === 'integrate_worktree') {
      const targetMode = ['check', 'verify', 'apply', 'cherry-pick'].includes(mode) ? mode : 'check';
      const { reqId, reqPath } = stateStore.enqueueControlRequest({
        action,
        payload: { jobId, sessionKey, mode: targetMode, cleanupAfter: Boolean(cleanupAfter) },
      });
      const { ack, withdrawn } = await waitForControlAck(reqId, reqPath, 3500);
      if (ack) return ack;
      if (!withdrawn) {
        return { ok: false, error: 'MCP 服务正在后台执行该 Worktree 合入检测，请稍后刷新查看结果' };
      }

      // Direct fallback when no live MCP server claimed the request
      const freshJobs = stateStore.loadJobs();
      const freshTarget = jobId ? freshJobs.find((j) => j.jobId === jobId) : null;
      const sessions = stateStore.loadSessions();
      const matchedSess = sessionKey ? sessions.find((s) => s.sessionKey === sessionKey) : null;
      const wtPath = freshTarget?.worktreePath || matchedSess?.worktreePath || null;
      const originRoot = freshTarget?.originRepoRoot || matchedSess?.originRepoRoot || null;
      const wtBase = freshTarget?.worktreeBase || matchedSess?.worktreeBase || null;
      if (!wtPath || !originRoot) {
        return { ok: false, error: '未找到关联的托管 Worktree 记录' };
      }
      const targetKey = normalizeCwdKey(wtPath);
      const wtLease = stateStore.tryAcquireRepoWriteLock(targetKey, {
        jobId: `viz-wt-integrate:${jobId || sessionKey || 'manual'}`,
        cwd: wtPath,
      });
      if (!wtLease.acquired) {
        return { ok: false, error: '该 Worktree 正被另一个操作占用，请稍后重试' };
      }
      try {
        const stillLive = stateStore.loadJobs().some(
          (j) =>
            j.status === 'running' &&
            j.worktreePath &&
            normalizeCwdKey(j.worktreePath) === targetKey &&
            isOwnerAlive(j.ownerPid, j.ownerInstanceId)
        );
        if (stillLive) {
          return { ok: false, error: 'Worktree 正被运行中的任务占用，请先等待完成' };
        }
        if (targetMode !== 'check') return { ok: false, error: 'MCP 未在线，仅允许预检，未执行合入。' };
        const result = await integrateDetachedWorktree({
          worktreePath: wtPath,
          originRepoRoot: originRoot,
          worktreeBase: wtBase,
          dataDir: paths.codexDataDir,
          mode: 'check',
        });
        const reason = 'MCP 离线，无法核实交付和测试证据。请恢复连接后重新检查。';
        return { ...result, ok: false, canApply: false, error: result.error || reason,
          blockers: [{ code: 'offline', reason }] };
      } finally {
        wtLease.release();
      }
    }

    if (action === 'cleanup_worktree') {
      if (force !== undefined && typeof force !== 'boolean') {
        throw new Error('force must be a boolean');
      }
      const strictForce = force === true;
      const { reqId, reqPath } = stateStore.enqueueControlRequest({
        action,
        payload: { jobId, sessionKey, force: strictForce },
      });
      const { ack, withdrawn } = await waitForControlAck(reqId, reqPath, 2000);
      if (ack) return ack;
      if (!withdrawn) {
        return { ok: false, error: 'MCP 服务正在后台清理该 Worktree，请稍后刷新查看结果' };
      }

      return { ok: false, error: 'MCP 未在线，未清理工作树。请先恢复 MCP 服务。' };
    }

    // close_session
    const { reqId, reqPath } = stateStore.enqueueControlRequest({
      action,
      payload: { sessionKey, threadId, cwd },
    });
    const { ack } = await waitForControlAck(reqId, reqPath, 4500);
    if (ack) return ack;
    return { ok: false, error: '暂无在线 MCP 进程响应归档请求，请待 MCP 服务活跃后重试' };
  }

  return {
    collect,
    overview,
    loadSettings,
    saveSettings,
    translateJob,
    translateSnippets,
    observe,
    getHealth,
    getQuota,
    dispatchControl,
    paths,
  };
}
