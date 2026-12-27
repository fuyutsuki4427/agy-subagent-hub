import fs from "node:fs";
import path from "node:path";

/**
 * Subscription-first model routing, dual-route Astra support, audit defaults, and
 * pre-dispatch 5h/weekly quota sufficiency estimation for subagent-hub.
 *
 * Policy summary:
 * - Official ChatGPT Plus subscription is preferred when active AND remaining 5h & weekly
 *   quota (after safety reserves and in-flight concurrent job reservations) covers the
 *   estimated task consumption.
 * - When the account is no longer Plus (e.g., free / API-key / logged out), ONLY my-codex
 *   relay models are used.
 * - Astra (`gpt-6.3-astra` / `my-codex/gpt-6.3-astra`) is a dual-route cloud family
 *   (Plus subscription first with automatic my-codex relay fallback) and is the dedicated
 *   default for `critical-review` and `preset: "audit-strict"` (default effort: `medium`).
 */

export const RELAY_PREFIX = "my-codex/";
export const DEFAULT_SUBSCRIPTION_MODEL = "gpt-6.2-sol";
export const DEFAULT_RELAY_MODEL = "my-codex/gpt-6.2-sol";
export const ASTRA_SUBSCRIPTION_MODEL = "gpt-6.3-astra";
export const ASTRA_RELAY_MODEL = "my-codex/gpt-6.3-astra";
export const LUNA_RELAY_MODEL = "my-codex/gpt-6-luna";
export const DEFAULT_AUDIT_MODEL = ASTRA_SUBSCRIPTION_MODEL;
export const DEFAULT_AUDIT_RELAY_MODEL = ASTRA_RELAY_MODEL;
export const DEFAULT_AUDIT_REASONING_EFFORT = "medium";
export const DEFAULT_LOCAL_MODEL = "qwen4-35b-a3b-compact";

export const ALLOWED_ROUTES = new Set(["auto", "local", "subscription", "relay"]);

const KNOWN_LOCAL_ALIASES = new Set([
  "local",
  "qwen",
  "qwen4",
  "qwen4-compact",
  "qwen4-35b",
  "qwen4-35b-a3b",
  "qwen4-35b-a3b-compact",
  "strata",
  "strata/qwen4-35b-a3b-compact",
  "local/qwen4-35b-a3b-compact",
]);

export const DEFAULT_RESERVE_5H_PCT = 10;
export const DEFAULT_RESERVE_WEEKLY_PCT = 5;
export const DEFAULT_ESTIMATE_SCALE = 1.0;
export const DEFAULT_PREFLIGHT_MAX_AGE_MS = 30_000;
export const DEFAULT_SUBSCRIPTION_SOL_UPGRADE_TO_ASTRA = true;

const MODEL_WEIGHT_BY_FAMILY = Object.freeze({
  sol: 1.0,
  astra: 1.2,
  terra: 0.55,
  luna: 0.25,
  other: 1.0,
});

// Estimated % of ChatGPT Plus 5-hour quota for a single standard read-only `sol` turn.
const EFFORT_BASE_5H_PCT = Object.freeze({
  none: 1.5,
  minimal: 1.5,
  low: 2.5,
  medium: 4.5,
  high: 7.0,
  xhigh: 12.0,
  max: 16.0,
  ultra: 20.0,
});

// Weekly Plus quota is ~4.5x-5x a 5h burst window in sustained capacity.
const WEEKLY_TO_5H_RATIO = 0.22;

const DUAL_ROUTE_FAMILIES = Object.freeze({
  sol: {
    family: "sol",
    officialModel: "gpt-6.2-sol",
    relayModel: "my-codex/gpt-6.2-sol",
  },
  "6.2-sol": {
    family: "sol",
    officialModel: "gpt-6.2-sol",
    relayModel: "my-codex/gpt-6.2-sol",
  },
  "gpt-6.2-sol": {
    family: "sol",
    officialModel: "gpt-6.2-sol",
    relayModel: "my-codex/gpt-6.2-sol",
  },
  "6.1-sol": {
    family: "sol",
    officialModel: "gpt-6.1-sol",
    relayModel: "my-codex/gpt-6.2-sol",
  },
  "gpt-6.1-sol": {
    family: "sol",
    officialModel: "gpt-6.1-sol",
    relayModel: "my-codex/gpt-6.2-sol",
  },
  terra: {
    family: "terra",
    officialModel: "gpt-6.1-terra",
    relayModel: "my-codex/gpt-6.1-terra",
  },
  "6.1-terra": {
    family: "terra",
    officialModel: "gpt-6.1-terra",
    relayModel: "my-codex/gpt-6.1-terra",
  },
  "gpt-6.1-terra": {
    family: "terra",
    officialModel: "gpt-6.1-terra",
    relayModel: "my-codex/gpt-6.1-terra",
  },
  astra: {
    family: "astra",
    officialModel: ASTRA_SUBSCRIPTION_MODEL,
    relayModel: ASTRA_RELAY_MODEL,
  },
  "6.3-astra": {
    family: "astra",
    officialModel: ASTRA_SUBSCRIPTION_MODEL,
    relayModel: ASTRA_RELAY_MODEL,
  },
  "gpt-6.3-astra": {
    family: "astra",
    officialModel: ASTRA_SUBSCRIPTION_MODEL,
    relayModel: ASTRA_RELAY_MODEL,
  },
  "6.2-astra": {
    family: "astra",
    officialModel: ASTRA_SUBSCRIPTION_MODEL,
    relayModel: ASTRA_RELAY_MODEL,
  },
  "gpt-6.2-astra": {
    family: "astra",
    officialModel: ASTRA_SUBSCRIPTION_MODEL,
    relayModel: ASTRA_RELAY_MODEL,
  },
  "6-astra": {
    family: "astra",
    officialModel: ASTRA_SUBSCRIPTION_MODEL,
    relayModel: ASTRA_RELAY_MODEL,
  },
  "gpt-6-astra": {
    family: "astra",
    officialModel: ASTRA_SUBSCRIPTION_MODEL,
    relayModel: ASTRA_RELAY_MODEL,
  },
});

const KNOWN_ASTRA_ALIASES = new Set([
  "astra",
  "6.3-astra",
  "gpt-6.3-astra",
  "6.2-astra",
  "gpt-6.2-astra",
  "6-astra",
  "gpt-6-astra",
  "codex/gpt-6.3-astra",
  "codex/gpt-6.2-astra",
  "codex/gpt-6-astra",
  "openai/gpt-6.3-astra",
  "openai/gpt-6.2-astra",
  "openai/gpt-6-astra",
  "my-codex/gpt-6.3-astra",
  "my-codex/gpt-6.2-astra",
  "my-codex/gpt-6-astra",
]);

export const TASK_TYPES = Object.freeze([
  "routine", "batch-scan", "document", "standard", "complex", "critical-review",
]);

// Gemini classifies the task. Do not infer pricing decisions from untrusted prompt text.
export function taskProfile({ taskType, kind = "delegate", preset, model, route } = {}) {
  if (taskType !== undefined && !TASK_TYPES.includes(taskType)) throw Error("Unknown taskType: " + taskType);
  const strict = preset === "audit-strict" || taskType === "critical-review";
  const review = kind === "review" || strict;
  const scout = !review && preset === "scout";
  const batch = scout || (!review && (taskType === "batch-scan" || taskType === "document"));
  const selected = model ?? (route === "local" ? undefined : strict ? "astra" : batch ? "terra" : "sol");
  const spec = parseModelRequest(selected);
  let effort = "medium";
  if (!review && !spec.isAstra) {
    if ((scout && spec.family === "sol") || (spec.family === "terra" && (scout || taskType === "batch-scan"))) {
      effort = taskType === "complex" ? "high" : "medium";
    } else if (spec.family === "terra") effort = taskType === "document" ? "medium" : "low";
    else if (taskType === "complex") effort = "high";
    else if (preset === "scout" || taskType === "routine" || taskType === "batch-scan") effort = "low";
  }
  return { model: selected, effort };
}

export function nextSolAttempt(channel, model, effort) {
  if (!["subscription", "relay"].includes(channel)) return null;
  const upgradedSubscriptionSol = channel === "subscription" && model === ASTRA_SUBSCRIPTION_MODEL;
  if (!upgradedSubscriptionSol && model !== (channel === "relay" ? DEFAULT_RELAY_MODEL : DEFAULT_SUBSCRIPTION_MODEL)) return null;
  if (effort === "low") return { model, effort: "medium" };
  if (effort === "medium") return { model, effort: "high" };
  if (upgradedSubscriptionSol && effort === "high") return null;
  if (effort === "high") return {
    model: channel === "relay" ? ASTRA_RELAY_MODEL : ASTRA_SUBSCRIPTION_MODEL, effort: "medium",
  };
  return null;
}

/**
 * True when a task is a dedicated audit/review operation (`kind === "review"` or `preset === "audit-strict"`).
 */
export function isAuditTask({ kind = "delegate", preset = "default", taskType } = {}) {
  return kind === "review" || taskType === "critical-review" || String(preset || "default").trim().toLowerCase() === "audit-strict";
}

function round1(value) {
  return Math.round(Number(value || 0) * 10) / 10;
}

function parseBoundedNumber(raw, fallback, min, max) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function resolveRoutingConfig(env = process.env) {
  const rawPlans = typeof env?.CODEX_SUBSCRIPTION_ALLOWED_PLANS === "string"
    ? env.CODEX_SUBSCRIPTION_ALLOWED_PLANS
    : "plus";
  const allowedSubscriptionPlans = rawPlans
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  let fileSetting;
  const settingsFile = typeof env?.CODEX_ROUTING_SETTINGS_FILE === "string" && env.CODEX_ROUTING_SETTINGS_FILE.trim()
    ? path.resolve(env.CODEX_ROUTING_SETTINGS_FILE.trim()) : null;
  if (settingsFile) {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
      fileSetting = parsed?.subscriptionSolUpgradeToAstra;
    } catch {}
  }
  return {
    reserve5hPct: parseBoundedNumber(env?.CODEX_QUOTA_RESERVE_5H_PCT, DEFAULT_RESERVE_5H_PCT, 0, 100),
    reserveWeeklyPct: parseBoundedNumber(env?.CODEX_QUOTA_RESERVE_WEEKLY_PCT, DEFAULT_RESERVE_WEEKLY_PCT, 0, 100),
    estimateScale: parseBoundedNumber(env?.CODEX_QUOTA_ESTIMATE_SCALE, DEFAULT_ESTIMATE_SCALE, 0.1, 5.0),
    preflightMaxAgeMs: Math.floor(
      parseBoundedNumber(env?.CODEX_QUOTA_PREFLIGHT_MAX_AGE_MS, DEFAULT_PREFLIGHT_MAX_AGE_MS, 0, 300_000)
    ),
    allowedSubscriptionPlans: allowedSubscriptionPlans.length > 0 ? allowedSubscriptionPlans : ["plus"],
    allowAstraHigh: /^(1|true|yes|on)$/i.test(String(env?.CODEX_ASTRA_HIGH_ALLOWED ?? "")),
    subscriptionSolUpgradeToAstra: fileSetting === undefined
      ? (env?.CODEX_SUBSCRIPTION_SOL_UPGRADE_TO_ASTRA === undefined
        ? DEFAULT_SUBSCRIPTION_SOL_UPGRADE_TO_ASTRA
        : /^(1|true|yes|on)$/i.test(String(env.CODEX_SUBSCRIPTION_SOL_UPGRADE_TO_ASTRA).trim()))
      : fileSetting === true,
  };
}

export function astraEffortAllowed(effort, config) {
  return config.allowAstraHigh === true || !["high", "xhigh", "max", "ultra"].includes(String(effort).toLowerCase());
}

export function resolveSubscriptionModel(spec, config = resolveRoutingConfig(), effort = "medium") {
  if (config.subscriptionSolUpgradeToAstra && spec.family === "sol" && astraEffortAllowed(effort, config))
    return ASTRA_SUBSCRIPTION_MODEL;
  return spec?.officialModel ?? spec?.relayModel;
}

export function normalizeRoute(rawRoute) {
  if (rawRoute === undefined || rawRoute === null || rawRoute === "") return "auto";
  if (typeof rawRoute !== "string") {
    throw new Error(`subagent-hub: route must be a string (expected one of: ${[...ALLOWED_ROUTES].join(", ")})`);
  }
  const normalized = rawRoute.trim().toLowerCase();
  if (!ALLOWED_ROUTES.has(normalized)) {
    throw new Error(
      `subagent-hub: unsupported route "${rawRoute}" (expected one of: ${[...ALLOWED_ROUTES].join(", ")})`
    );
  }
  return normalized;
}

/**
 * True if the requested model identifier refers to any Astra model variant.
 */
export function isAstraModel(rawModel) {
  if (typeof rawModel !== "string") return false;
  const trimmed = rawModel.trim().toLowerCase();
  if (!trimmed) return false;
  if (KNOWN_ASTRA_ALIASES.has(trimmed)) return true;
  const base = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
  return base === "astra" || /(?:^|[-_.])astra(?:$|[-_.])/.test(base);
}

export function isLocalModel(rawModel) {
  if (typeof rawModel !== "string") return false;
  const trimmed = rawModel.trim().toLowerCase();
  if (!trimmed) return false;
  if (isAstraModel(trimmed)) return false;
  if (KNOWN_LOCAL_ALIASES.has(trimmed)) return true;
  if (trimmed.startsWith("strata/") || trimmed.startsWith("local/")) return true;
  if (trimmed.includes("/")) return false;
  return trimmed.includes("qwen4");
}

export function resolveLocalModelId(rawModel, env = process.env) {
  const defaultLocal =
    (typeof env?.SUBAGENT_LOCAL_MODEL === "string" && env.SUBAGENT_LOCAL_MODEL.trim()) ||
    DEFAULT_LOCAL_MODEL;
  if (typeof rawModel !== "string" || !rawModel.trim()) return defaultLocal;
  const trimmed = rawModel.trim();
  const lower = trimmed.toLowerCase();
  if (
    lower === "local" ||
    lower === "qwen" ||
    lower === "qwen4" ||
    lower === "qwen4-compact" ||
    lower === "qwen4-35b" ||
    lower === "qwen4-35b-a3b" ||
    lower === "strata"
  ) {
    return defaultLocal;
  }
  if (lower.startsWith("strata/")) return trimmed.slice("strata/".length) || defaultLocal;
  if (lower.startsWith("local/")) return trimmed.slice("local/".length) || defaultLocal;
  return trimmed;
}

/**
 * Determine whether a resolved concrete model ID runs via local, relay, custom, or official subscription.
 */
export function inferChannelFromModelId(modelId) {
  if (typeof modelId !== "string" || !modelId.trim()) return "subscription";
  const lower = modelId.trim().toLowerCase();
  if (isLocalModel(lower)) return "local";
  if (lower.startsWith(RELAY_PREFIX)) return "relay";
  if (lower.startsWith("codex/") || lower.startsWith("openai/")) return "subscription";
  if (lower.includes("/")) return "custom";
  return "subscription";
}

/**
 * Parse a user/tool model input into its canonical family + subscription/relay counterparts.
 */
export function parseModelRequest(rawModel) {
  if (rawModel === undefined || rawModel === null || (typeof rawModel === "string" && !rawModel.trim())) {
    return {
      requested: "sol",
      family: "sol",
      officialModel: DEFAULT_SUBSCRIPTION_MODEL,
      relayModel: DEFAULT_RELAY_MODEL,
      explicitChannel: null,
      isAstra: false,
      supportsSubscription: true,
    };
  }
  if (typeof rawModel !== "string") {
    throw new Error("Invalid model identifier.");
  }
  const trimmed = rawModel.trim();
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error("Invalid model identifier.");
  }

  const lower = trimmed.toLowerCase();
  const astra = isAstraModel(trimmed);

  if (/^(?:(?:my-codex|codex|openai|local|strata)\/)?(?:gpt-6-|6-?)?luna$/.test(lower)) {
    if (lower.startsWith("local/") || lower.startsWith("strata/")) {
      throw new Error("Luna is relay-only and cannot use a local provider prefix.");
    }
    return {
      requested: trimmed,
      family: "luna",
      officialModel: null,
      relayModel: LUNA_RELAY_MODEL,
      explicitChannel: "relay",
      isAstra: false,
      supportsSubscription: false,
    };
  }

  // Hard rule: Astra is a cloud family and cannot use a local/strata provider prefix
  if (astra && (lower.startsWith("local/") || lower.startsWith("strata/"))) {
    throw new Error(
      `subagent-hub: Astra models (${trimmed}) are cloud models and cannot use a local/strata provider prefix.`
    );
  }

  // Hard rule: local Strata Qwen4 models always run on channel="local" ($0 offline)
  if (isLocalModel(trimmed)) {
    const localModel = resolveLocalModelId(trimmed);
    return {
      requested: trimmed,
      family: "local",
      officialModel: null,
      relayModel: localModel,
      localModel,
      explicitChannel: "local",
      isAstra: false,
      isLocal: true,
      supportsSubscription: false,
    };
  }

  // Exact shorthand or unprefixed dual-route model (sol, terra, astra)
  if (DUAL_ROUTE_FAMILIES[lower]) {
    const pair = DUAL_ROUTE_FAMILIES[lower];
    return {
      requested: trimmed,
      ...pair,
      explicitChannel: null,
      isAstra: astra || pair.family === "astra",
      supportsSubscription: true,
    };
  }

  // Explicit provider-prefixed model (`provider/model`)
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    const provider = trimmed.slice(0, slashIdx).toLowerCase();
    const base = trimmed.slice(slashIdx + 1);
    const baseLower = base.toLowerCase();

    if (provider === "my-codex") {
      const pair = DUAL_ROUTE_FAMILIES[baseLower];
      return {
        requested: trimmed,
        family: pair?.family ?? (astra ? "astra" : "other"),
        officialModel: pair?.officialModel ?? base,
        relayModel: pair ? pair.relayModel : trimmed,
        explicitChannel: "relay",
        isAstra: astra || pair?.family === "astra",
        supportsSubscription: true,
      };
    }

    if (provider === "codex" || provider === "openai") {
      const pair = DUAL_ROUTE_FAMILIES[baseLower];
      return {
        requested: trimmed,
        family: pair?.family ?? (astra ? "astra" : "other"),
        officialModel: pair?.officialModel ?? base,
        relayModel: pair?.relayModel ?? `${RELAY_PREFIX}${base}`,
        explicitChannel: null,
        isAstra: astra || pair?.family === "astra",
        supportsSubscription: true,
      };
    }

    // Any other third-party provider (e.g., deepseek/deepseek-flash, custom/foo)
    return {
      requested: trimmed,
      family: "custom",
      officialModel: null,
      relayModel: trimmed,
      explicitChannel: "custom",
      isAstra: astra,
      supportsSubscription: false,
    };
  }

  // Unknown unprefixed model slug (future OpenAI model): allow subscription-first with my-codex fallback
  return {
    requested: trimmed,
    family: astra ? "astra" : "other",
    officialModel: trimmed,
    relayModel: `${RELAY_PREFIX}${trimmed}`,
    explicitChannel: null,
    isAstra: astra,
    supportsSubscription: true,
  };
}

/**
 * Evaluate whether the current quota/account snapshot represents an eligible ChatGPT Plus subscription.
 */
export function evaluateSubscriptionStatus(quota, config = resolveRoutingConfig()) {
  const planType =
    typeof quota?.planType === "string" && quota.planType.trim()
      ? quota.planType.trim().toLowerCase()
      : null;

  const accountType =
    typeof quota?.accountType === "string" && quota.accountType.trim()
      ? quota.accountType.trim().toLowerCase()
      : quota?.mode === "chatgpt_official"
        ? "chatgpt"
        : null;

  const isChatgptAccount = accountType === "chatgpt";
  const isAllowedPlan = Boolean(planType && config.allowedSubscriptionPlans.includes(planType));
  const isPlusActive = isChatgptAccount && isAllowedPlan;
  const hasRateLimitData = Boolean(quota?.available && Number.isFinite(quota?.primary?.remainingPercent) &&
    Number.isFinite(quota?.secondary?.remainingPercent));
  const ordinaryUsageAllowed =
    quota?.ordinaryUsageAllowed !== false &&
    quota?.spendControlReached !== true &&
    !quota?.rateLimitReachedType;

  let ineligibleReason = null;
  if (!accountType || (isChatgptAccount && !planType)) {
    ineligibleReason = "subscription_probe_unavailable";
  } else if (!isPlusActive) {
    ineligibleReason = "not_plus_subscription";
  } else if (!hasRateLimitData) {
    ineligibleReason = "quota_unavailable";
  } else if (!ordinaryUsageAllowed) {
    ineligibleReason = "ordinary_usage_disallowed";
  }

  return {
    isPlusActive,
    isChatgptAccount,
    isAllowedPlan,
    planType,
    accountType,
    hasRateLimitData,
    ordinaryUsageAllowed,
    ineligibleReason,
  };
}

/**
 * Pre-dispatch estimator predicting how much of the Plus 5-hour and weekly quota windows
 * a task (or parallel batch of `taskCount` tasks) will consume.
 */
export function estimateTaskQuotaCost(
  {
    family = "sol",
    reasoningEffort,
    sandbox = "read-only",
    preset = "default",
    kind = "delegate",
    promptChars = 0,
    contractChars = 0,
    imagesCount = 0,
    existingContextUsed = null,
    taskCount = 1,
  } = {},
  config = resolveRoutingConfig()
) {
  const normalizedFamily = MODEL_WEIGHT_BY_FAMILY[family] !== undefined ? family : "other";
  const modelWeight = MODEL_WEIGHT_BY_FAMILY[normalizedFamily];
  const effortKey = String(reasoningEffort || taskProfile({ model: family, preset, kind }).effort).trim().toLowerCase();
  const effortBase5hPct = EFFORT_BASE_5H_PCT[effortKey] ?? EFFORT_BASE_5H_PCT.high;

  const presetKey = String(preset || "default").trim().toLowerCase();
  let modeMultiplier = 1.0;
  if (kind === "compact") {
    modeMultiplier = 0.35;
  } else if (presetKey === "tdd-hardening") {
    modeMultiplier = 1.65;
  } else if (sandbox === "workspace-write") {
    modeMultiplier = 1.35;
  } else if (presetKey === "audit-strict") {
    modeMultiplier = 0.95;
  } else if (presetKey === "scout") {
    modeMultiplier = 0.75;
  }

  const safePromptChars = Math.max(0, Number(promptChars) || 0);
  const safeContractChars = Math.max(0, Number(contractChars) || 0);
  const totalPayloadChars = safePromptChars + safeContractChars;
  const payloadMultiplier =
    totalPayloadChars > 6_000
      ? Number((1 + Math.min(0.4, (totalPayloadChars - 6_000) / 80_000)).toFixed(3))
      : 1.0;

  const ctxUsed = typeof existingContextUsed === "number" && Number.isFinite(existingContextUsed) ? existingContextUsed : 0;
  const contextMultiplier =
    ctxUsed > 50_000 ? Number((1 + Math.min(0.3, (ctxUsed - 50_000) / 400_000)).toFixed(3)) : 1.0;

  const safeImages = Math.min(10, Math.max(0, Math.floor(Number(imagesCount) || 0)));
  const imageAdd5hPct = safeImages * 0.8 * modelWeight;

  const safeTaskCount = Math.min(50, Math.max(1, Math.floor(Number(taskCount) || 1)));
  const rawSingle5h =
    (effortBase5hPct * modelWeight * modeMultiplier * payloadMultiplier * contextMultiplier + imageAdd5hPct) *
    config.estimateScale;
  const singleTask5hPct = round1(Math.min(100, Math.max(0.5, rawSingle5h)));
  const singleTaskWeeklyPct = round1(Math.min(100, Math.max(0.5, singleTask5hPct * WEEKLY_TO_5H_RATIO)));

  const estimated5hPct = round1(Math.min(100, singleTask5hPct * safeTaskCount));
  const estimatedWeeklyPct = round1(Math.min(100, singleTaskWeeklyPct * safeTaskCount));

  return {
    singleTask5hPct,
    singleTaskWeeklyPct,
    estimated5hPct,
    estimatedWeeklyPct,
    taskCount: safeTaskCount,
    factors: {
      family: normalizedFamily,
      modelWeight,
      reasoningEffort: effortKey,
      effortBase5hPct,
      sandbox,
      preset,
      kind,
      modeMultiplier,
      totalPayloadChars,
      payloadMultiplier,
      existingContextUsed: ctxUsed > 0 ? ctxUsed : null,
      contextMultiplier,
      imagesCount: safeImages,
      estimateScale: config.estimateScale,
    },
  };
}

/**
 * Decide the exact channel (`subscription` | `relay` | `custom`) and concrete model ID
 * for a task before dispatch, returning full preflight transparency.
 */
export function decideTaskRoute({
  model,
  route = "auto",
  reasoningEffort,
  taskType,
  sandbox = "read-only",
  preset = "default",
  kind = "delegate",
  promptChars = 0,
  contractChars = 0,
  imagesCount = 0,
  existingContextUsed = null,
  taskCount = 1,
  quota = null,
  inFlightReservation = null,
  config = resolveRoutingConfig(),
} = {}) {
  const requestedRoute = normalizeRoute(route);
  const profile = taskProfile({ model, taskType, kind, preset, route: requestedRoute });
  reasoningEffort ??= profile.effort;
  const spec = parseModelRequest(profile.model);
  if (spec.isAstra && !astraEffortAllowed(reasoningEffort, config)) {
    throw Error("[Astra authorization] High or higher requires host approval (CODEX_ASTRA_HIGH_ALLOWED).");
  }
  if (spec.family === "luna") {
    if (requestedRoute === "local" || requestedRoute === "subscription") {
      throw new Error(`Luna is relay-only. Use route="auto" or route="relay" instead of "${requestedRoute}".`);
    }
    return {
      channel: "relay",
      model: LUNA_RELAY_MODEL,
      requestedModel: spec.requested,
      requestedRoute,
      preferredOfficialModel: null,
      fallbackRelayModel: null,
      reason: "luna_relay_only",
      reasonDetail: "Luna uses the my-codex relay directly.",
      sufficientForSubscription: false,
      estimate: null,
      projectedRemaining5hPct: null,
      projectedRemainingWeeklyPct: null,
      quota: {},
    };
  }
  const subStatus = evaluateSubscriptionStatus(quota, config);

  const inFlight5hPct = round1(Math.max(0, Number(inFlightReservation?.estimated5hPct) || 0));
  const inFlightWeeklyPct = round1(Math.max(0, Number(inFlightReservation?.estimatedWeeklyPct) || 0));
  const inFlightJobs = Math.max(0, Math.floor(Number(inFlightReservation?.activeJobs) || 0));

  const primaryRem =
    typeof quota?.primary?.remainingPercent === "number" && Number.isFinite(quota.primary.remainingPercent)
      ? Math.max(0, Math.min(100, quota.primary.remainingPercent))
      : null;
  const secondaryRem =
    typeof quota?.secondary?.remainingPercent === "number" && Number.isFinite(quota.secondary.remainingPercent)
      ? Math.max(0, Math.min(100, quota.secondary.remainingPercent))
      : null;

  const effectiveRemaining5hPct = primaryRem !== null ? round1(Math.max(0, primaryRem - inFlight5hPct)) : null;
  const effectiveRemainingWeeklyPct = secondaryRem !== null ? round1(Math.max(0, secondaryRem - inFlightWeeklyPct)) : null;

  const baseQuotaSummary = {
    planType: subStatus.planType,
    accountType: subStatus.accountType,
    isPlusActive: subStatus.isPlusActive,
    available: subStatus.hasRateLimitData,
    ordinaryUsageAllowed: subStatus.ordinaryUsageAllowed,
    primaryRemainingPct: primaryRem,
    secondaryRemainingPct: secondaryRem,
    primaryResetsAt: quota?.primary?.resetsAt ?? null,
    secondaryResetsAt: quota?.secondary?.resetsAt ?? null,
    inFlightJobs,
    pending5hPct: round1(inFlightReservation?.pending5hPct),
    pendingWeeklyPct: round1(inFlightReservation?.pendingWeeklyPct),
    inFlight5hPct,
    inFlightWeeklyPct,
    effectiveRemaining5hPct,
    effectiveRemainingWeeklyPct,
    reserve5hPct: config.reserve5hPct,
    reserveWeeklyPct: config.reserveWeeklyPct,
    gatewayReachable: quota?.gateway?.reachable ?? null,
    cached: Boolean(quota?.cached),
    stale: Boolean(quota?.stale),
  };

  // 0. Cloud Astra models fail closed against route='local'
  if (spec.isAstra && requestedRoute === "local") {
    throw new Error(
      `subagent-hub: Astra models (${spec.officialModel || spec.relayModel}) are cloud models and cannot use route="local".`
    );
  }

  // 1. Local Strata route (explicit route='local' or local/qwen4 model alias)
  if (requestedRoute === "local" || spec.isLocal || spec.explicitChannel === "local") {
    if (requestedRoute === "subscription" || requestedRoute === "relay") {
      throw new Error(
        `subagent-hub: local model "${spec.requested}" cannot run on route="${requestedRoute}". Use route="local" or route="auto".`
      );
    }
    if (spec.explicitChannel === "custom") {
      throw new Error(
        `subagent-hub: custom provider model "${spec.requested}" cannot run on route="local".`
      );
    }
    if (imagesCount > 0) {
      throw new Error(
        "subagent-hub: local Strata Qwen4 (Windows HIP) does not support image inputs yet. Remove images or route to cloud 'sol'."
      );
    }
    const localModel = spec.isLocal ? spec.localModel : resolveLocalModelId(model);
    return {
      channel: "local",
      model: localModel,
      requestedModel: spec.requested,
      requestedRoute,
      preferredOfficialModel: null,
      fallbackRelayModel: null,
      reason: requestedRoute === "local" ? "explicit_route_local" : "local_strata_model",
      reasonDetail: `Local Strata engine (${localModel}, offline $0, bypasses Plus quota).`,
      sufficientForSubscription: false,
      estimate: null,
      projectedRemaining5hPct: effectiveRemaining5hPct,
      projectedRemainingWeeklyPct: effectiveRemainingWeeklyPct,
      quota: baseQuotaSummary,
    };
  }

  // 2. Non-OpenAI / third-party custom provider model (e.g. deepseek/deepseek-flash)
  if (spec.explicitChannel === "custom") {
    if (requestedRoute === "subscription") {
      throw new Error(
        `codex-subagent: custom provider model "${spec.requested}" cannot run on Plus subscription.`
      );
    }
    return {
      channel: "custom",
      model: spec.relayModel,
      requestedModel: spec.requested,
      requestedRoute,
      preferredOfficialModel: null,
      fallbackRelayModel: spec.relayModel,
      reason: "custom_provider",
      reasonDetail: `Explicit third-party provider model (${spec.relayModel}).`,
      sufficientForSubscription: false,
      estimate: null,
      projectedRemaining5hPct: effectiveRemaining5hPct,
      projectedRemainingWeeklyPct: effectiveRemainingWeeklyPct,
      quota: baseQuotaSummary,
    };
  }

  const canUseSubscription = requestedRoute !== "relay" && spec.explicitChannel !== "relay";
  const effectiveSubscriptionModel = canUseSubscription ? resolveSubscriptionModel(spec, config, reasoningEffort) : spec.officialModel;
  const selectionNote = spec.family === "sol" && config.subscriptionSolUpgradeToAstra && !astraEffortAllowed(reasoningEffort, config)
    ? { modelSelection: "kept_sol_high_without_astra_authorization" } : {};
  const estimate = estimateTaskQuotaCost(
    {
      family: effectiveSubscriptionModel === ASTRA_SUBSCRIPTION_MODEL ? "astra" : spec.family,
      reasoningEffort,
      sandbox,
      preset,
      kind,
      promptChars,
      contractChars,
      imagesCount,
      existingContextUsed,
      taskCount,
    },
    config
  );

  const projectedRemaining5hPct =
    effectiveRemaining5hPct !== null ? round1(effectiveRemaining5hPct - estimate.estimated5hPct) : null;
  const projectedRemainingWeeklyPct =
    effectiveRemainingWeeklyPct !== null ? round1(effectiveRemainingWeeklyPct - estimate.estimatedWeeklyPct) : null;

  const sufficient5h =
    primaryRem !== null && effectiveRemaining5hPct >= estimate.estimated5hPct + config.reserve5hPct;
  const sufficientWeekly =
    secondaryRem !== null && effectiveRemainingWeeklyPct >= estimate.estimatedWeeklyPct + config.reserveWeeklyPct;
  const quotaSufficient = subStatus.isPlusActive && subStatus.hasRateLimitData && subStatus.ordinaryUsageAllowed && sufficient5h && sufficientWeekly;

  // 3. Explicit relay pinning (via route='relay' or explicit `my-codex/...` model under auto)
  if (requestedRoute === "relay" || (requestedRoute === "auto" && spec.explicitChannel === "relay")) {
    const reason = requestedRoute === "relay" ? "explicit_route_relay" : "explicit_relay_model";
    return {
      channel: "relay",
      model: spec.relayModel,
      requestedModel: spec.requested,
      requestedRoute,
      preferredOfficialModel: effectiveSubscriptionModel,
      fallbackRelayModel: spec.relayModel,
      reason,
      reasonDetail:
        requestedRoute === "relay"
          ? "Caller explicitly requested route='relay'."
          : `Caller explicitly specified relay model "${spec.requested}".`,
      sufficientForSubscription: quotaSufficient,
      estimate,
      projectedRemaining5hPct,
      projectedRemainingWeeklyPct,
      quota: baseQuotaSummary,
    };
  }

  // 4. Hard rule: Non-Plus subscription => strictly relay-only
  if (!subStatus.isPlusActive) {
    const planLabel = subStatus.planType ?? "none";
    const acctLabel = subStatus.accountType ?? "unknown";
    const unknown = subStatus.ineligibleReason === "subscription_probe_unavailable";
    if (requestedRoute === "subscription") {
      if (unknown) throw new Error("codex-subagent: route='subscription' requested but the subscription could not be verified.");
      throw new Error(
        `codex-subagent: route='subscription' requested, but account is not an active Plus subscription (accountType=${acctLabel}, planType=${planLabel}).`
      );
    }
    return {
      channel: "relay",
      model: spec.relayModel,
      requestedModel: spec.requested,
      requestedRoute,
      preferredOfficialModel: effectiveSubscriptionModel,
      fallbackRelayModel: spec.relayModel,
      reason: subStatus.ineligibleReason,
      reasonDetail: unknown ? "Could not determine subscription status; using my-codex relay." :
        `Account is not an active Plus subscription (accountType=${acctLabel}, planType=${planLabel}); using my-codex relay only.`,
      sufficientForSubscription: false,
      estimate,
      projectedRemaining5hPct,
      projectedRemainingWeeklyPct,
      quota: baseQuotaSummary,
    };
  }

  // 5. Ordinary usage disallowed / spend control reached
  if (!subStatus.ordinaryUsageAllowed) {
    if (requestedRoute === "subscription") {
      throw new Error(
        "codex-subagent: route='subscription' requested, but official Plus ordinary usage is currently disallowed / rate-limited."
      );
    }
    return {
      channel: "relay",
      model: spec.relayModel,
      requestedModel: spec.requested,
      requestedRoute,
      preferredOfficialModel: effectiveSubscriptionModel,
      fallbackRelayModel: spec.relayModel,
      reason: "ordinary_usage_disallowed",
      reasonDetail: "Official Plus ordinary usage is disallowed or rate limit already reached; falling back to my-codex.",
      sufficientForSubscription: false,
      estimate,
      projectedRemaining5hPct,
      projectedRemainingWeeklyPct,
      quota: baseQuotaSummary,
    };
  }

  // 6. Rate-limit telemetry unavailable
  if (!subStatus.hasRateLimitData) {
    if (requestedRoute === "subscription") {
      return {
        channel: "subscription",
        model: effectiveSubscriptionModel,
        ...selectionNote,
        requestedModel: spec.requested,
        requestedRoute,
        preferredOfficialModel: effectiveSubscriptionModel,
        fallbackRelayModel: spec.relayModel,
        reason: "explicit_route_subscription_unverified_quota",
        reasonDetail: "Plus account confirmed; rate-limit window unavailable but route='subscription' was explicitly requested.",
        sufficientForSubscription: false,
        estimate,
        projectedRemaining5hPct: null,
        projectedRemainingWeeklyPct: null,
        quota: baseQuotaSummary,
      };
    }
    return {
      channel: "relay",
      model: spec.relayModel,
      requestedModel: spec.requested,
      requestedRoute,
      preferredOfficialModel: effectiveSubscriptionModel,
      fallbackRelayModel: spec.relayModel,
      reason: "quota_unavailable",
      reasonDetail: "Could not verify official Plus 5h/weekly remaining quota; failing safe to my-codex relay.",
      sufficientForSubscription: false,
      estimate,
      projectedRemaining5hPct: null,
      projectedRemainingWeeklyPct: null,
      quota: baseQuotaSummary,
    };
  }

  // 7. Explicit subscription override (allowed as long as remaining > 0%)
  if (requestedRoute === "subscription") {
    if ((primaryRem !== null && effectiveRemaining5hPct <= 0) || (secondaryRem !== null && effectiveRemainingWeeklyPct <= 0)) {
      throw new Error(
        `codex-subagent: route='subscription' requested, but Plus quota is exhausted (effective 5h=${effectiveRemaining5hPct ?? "N/A"}%, weekly=${effectiveRemainingWeeklyPct ?? "N/A"}%).`
      );
    }
    return {
      channel: "subscription",
      model: effectiveSubscriptionModel,
      ...selectionNote,
      requestedModel: spec.requested,
      requestedRoute,
      preferredOfficialModel: effectiveSubscriptionModel,
      fallbackRelayModel: spec.relayModel,
      reason: quotaSufficient ? "explicit_route_subscription" : "explicit_route_subscription_low_quota",
      reasonDetail: quotaSufficient
        ? `Explicit Plus subscription route (${effectiveSubscriptionModel}); estimated ${estimate.estimated5hPct}% 5h / ${estimate.estimatedWeeklyPct}% wk.`
        : `Explicit Plus subscription route forced despite low remaining buffer (effective 5h=${effectiveRemaining5hPct ?? "N/A"}%, wk=${effectiveRemainingWeeklyPct ?? "N/A"}%).`,
      sufficientForSubscription: quotaSufficient,
      estimate,
      projectedRemaining5hPct,
      projectedRemainingWeeklyPct,
      quota: baseQuotaSummary,
    };
  }

  // 8. Auto mode: use Plus subscription if both 5h and weekly windows satisfy estimate + safety reserve
  if (quotaSufficient) {
    return {
      channel: "subscription",
      model: effectiveSubscriptionModel,
      ...selectionNote,
      requestedModel: spec.requested,
      requestedRoute,
      preferredOfficialModel: effectiveSubscriptionModel,
      fallbackRelayModel: spec.relayModel,
      reason: "plus_subscription_sufficient",
      reasonDetail: `Plus quota sufficient (effective 5h ${effectiveRemaining5hPct ?? "N/A"}% >= est ${estimate.estimated5hPct}% + reserve ${config.reserve5hPct}%; weekly ${effectiveRemainingWeeklyPct ?? "N/A"}% >= est ${estimate.estimatedWeeklyPct}% + reserve ${config.reserveWeeklyPct}%).`,
      sufficientForSubscription: true,
      estimate,
      projectedRemaining5hPct,
      projectedRemainingWeeklyPct,
      quota: baseQuotaSummary,
    };
  }

  // 9. Auto fallback to my-codex relay due to insufficient 5h and/or weekly quota
  let reason = "insufficient_5h_quota";
  const shortfalls = [];
  if (!sufficient5h) {
    shortfalls.push(
      `5h effective ${effectiveRemaining5hPct}% < est ${estimate.estimated5hPct}% + reserve ${config.reserve5hPct}%`
    );
  }
  if (!sufficientWeekly) {
    shortfalls.push(
      `weekly effective ${effectiveRemainingWeeklyPct}% < est ${estimate.estimatedWeeklyPct}% + reserve ${config.reserveWeeklyPct}%`
    );
  }
  if (!sufficient5h && !sufficientWeekly) {
    reason = "insufficient_5h_and_weekly_quota";
  } else if (!sufficientWeekly) {
    reason = "insufficient_weekly_quota";
  }

  return {
    channel: "relay",
    model: spec.relayModel,
    requestedModel: spec.requested,
    requestedRoute,
    preferredOfficialModel: effectiveSubscriptionModel,
    fallbackRelayModel: spec.relayModel,
    reason,
    reasonDetail: `Plus quota insufficient (${shortfalls.join("; ")}); falling back to ${spec.relayModel}.`,
    sufficientForSubscription: false,
    estimate,
    projectedRemaining5hPct,
    projectedRemainingWeeklyPct,
    quota: baseQuotaSummary,
  };
}

/**
 * Detect whether a failed turn result hit an official subscription usage/rate limit.
 */
export function isUsageLimitFailure(res) {
  if (!res || res.ok || res.aborted || res.timedOut) return false;
  if (res.failure?.rateLimit === true) return true;
  if (res.failure?.category === "limit" && !res.failure?.maxTokens) return true;
  const combined = [
    ...(Array.isArray(res.errors) ? res.errors : []),
    typeof res.stderr === "string" ? res.stderr : "",
    typeof res.diagnostic === "string" ? res.diagnostic : "",
  ].join("\n");
  if (!combined) return false;
  return /usageLimitExceeded|sessionBudgetExceeded|usage\s*limit|rate\s*limit|quota\s*exceeded|too\s*many\s*requests|\b429\b/i.test(
    combined
  );
}

/**
 * Compact human-readable route summary line for completed turn headers.
 */
export function formatRouteHeaderLine(routing) {
  if (!routing) return "";
  if (routing.channel === "local") {
    const modeTag = routing.mode === "direct" ? "local-direct" : "local-agent";
    return `[Route: ${modeTag} (${routing.model}) | Billing: Local ($0)]`;
  }
  const est = routing.estimate;
  const q = routing.quota || {};
  if (routing.channel === "subscription") {
    const estPart = est ? ` | EstQuota: ~${est.estimated5hPct}% 5h / ~${est.estimatedWeeklyPct}% wk` : "";
    const remPart =
      q.effectiveRemaining5hPct !== null && q.effectiveRemaining5hPct !== undefined
        ? ` | Rem: ${q.effectiveRemaining5hPct}% 5h / ${q.effectiveRemainingWeeklyPct ?? "N/A"}% wk`
        : "";
    return `[Route: subscription (${q.planType || "plus"})${estPart}${remPart}]`;
  }
  if (routing.channel === "relay") {
    const failoverPart = routing.failoverFrom
      ? ` | Failover from subscription (${routing.failoverFrom}): ${routing.reason}`
      : ` | Reason: ${routing.reason}`;
    const remPart =
      q.isPlusActive && q.primaryRemainingPct !== null && q.primaryRemainingPct !== undefined
        ? ` | PlusRem: ${q.primaryRemainingPct}% 5h / ${q.secondaryRemainingPct ?? "N/A"}% wk`
        : "";
    return `[Route: relay (my-codex)${failoverPart}${remPart}]`;
  }
  return `[Route: custom (${routing.model})]`;
}
