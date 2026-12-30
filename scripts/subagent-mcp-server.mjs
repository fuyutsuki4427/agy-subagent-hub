import { AUDIT_CONTEXT, validateAuditRequest } from "./audit-policy.mjs";
import { requireDiscardApproval } from "./discard-approval.mjs";
import { prepareInputs, assertTrackedInputs, previewEnvironment } from "./worktree-environment.mjs";
import { buildWorkflowView } from "./workflow-view.mjs";
import { evidenceSchema, evidenceExcerpt } from "./evidence.mjs";
import { createIntent, inspectIntent, targetFacts } from "./integration-intent.mjs";
import { stableDigest } from "./run-store.mjs";
import { candidatePlan, verifyCandidate, assertCandidateCurrent, confirmTarget } from "./candidate-verification.mjs";
import { executionContract, inheritExecution, checkExecution, recoveryAction, recoveryRequest } from "./continuation.mjs";
import { loadPolicy, relaySpending, projectGrant, combineDataPolicy, enforceDataPolicy, executionAccess, reserveRelay, budgetStatus, maintain, deniesRelay, policyReport } from "./execution-policy.mjs";
import { setTimeout as delayRetry } from "node:timers/promises";
import { createNetworkBudget, delegateSeconds, graceSeconds, canRetryReview, networkReason } from "./network-recovery.mjs";
import { createRecoveryTracker, reviewDiagnostic, displayCommand } from "./command-diagnostics.mjs";
import { createHash, randomUUID } from "node:crypto";
import { createReceiptTracker, resolveConversationScope } from "./conversation-scope.mjs";
import { resolveVerification, deliveryInstructions, declaredOmission, buildTools, restoredSchemas, scopeSample, delegateOptions, validateDelegateOptions, verificationInstructions, createBuildCache, scheduleReminders } from "./delegate-policy.mjs";
import { summarizeThroughput } from "./throughput.mjs";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import { orderWriters, writerBlockers, integrationRecovery } from "./integration-policy.mjs";
import { HUB_VERSION as SERVER_VERSION } from "./version.mjs";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_WARM_IDLE_MS,
  archiveAppServerThread,
  createSessionRegistry,
  createWarmPool,
  forkAppServerThread,
  listAppServerModels,
  readAppServerRateLimits,
  runDoctor,
  startAppServerTurn,
  startCompactTurn,
  validateSessionKey,
  validateThreadId,
} from "./codex-app-client.mjs";
import {
  DEFAULT_AUDIT_MODEL,
  DEFAULT_AUDIT_REASONING_EFFORT,
  DEFAULT_AUDIT_RELAY_MODEL,
  DEFAULT_MODEL,
  DEFAULT_REASONING_EFFORT,
  buildLaunchFlags,
  normalizeModel,
  normalizeReasoningEffort,
  planReview,
  resolveCodexExecutable,
  runCodexReview,
} from "./codex-runner.mjs";
import {
  assertManagedWorktreeValid,
  captureGitSnapshot,
  collectFrozenGitDiff,
  missingDeliverables,
  createDetachedWorktree,
  inspectWorktreeChanges,
  integrateDetachedWorktree,
  removeDetachedWorktree,
  resolveGitRepoRoot,
  resolveSubdirInWorktree,
  resolveWorktreesRoot,
  revertScopedViolations,
  saveScopeRecovery,
  restoreScopeRecovery,
  seedWorktree,
  worktreeCheckpoint,
} from "./git-worktree.mjs";
import { acquireSession, batchResult, initializeJob, pagedResult, planSnapshotComposition, selectSnapshotSources, singleResult, waitBudgetSec } from "./job-protocol.mjs";
import { assertUsableCwd, normalizeCwdKey, validateLocalImages, validateOutputSchema } from "./local-path-guard.mjs";
import {
  DEFAULT_DIRECT_MAX_TOKENS,
  DEFAULT_DIRECT_REASONING_EFFORT,
  DEFAULT_LOCAL_REASONING_EFFORT,
  buildLocalProviderOverrides,
  createLocalSlotQueue,
  createStrataLifecycleManager,
  stopStrataServer,
  ensureLocalInstructionsFile,
  ensureLocalModelCatalog,
  loadDirectContextFiles,
  normalizeLocalReasoningEffort,
  probeStrataHealth,
  resolveStrataConfig,
  runLocalDirectTurn,
} from "./local-strata.mjs";
import { MIME_MCP_APP, MONITOR_URI, buildMonitorAppHtml } from "./mcp-app-ui.mjs";
import { createQuotaCache } from "./quota-cache.mjs";
import {
  ASTRA_RELAY_MODEL,
  ASTRA_SUBSCRIPTION_MODEL,
  DEFAULT_RELAY_MODEL,
  DEFAULT_SUBSCRIPTION_MODEL,
  decideTaskRoute,
  evaluateSubscriptionStatus,
  formatRouteHeaderLine,
  inferChannelFromModelId,
  taskProfile, TASK_TYPES, nextSolAttempt,
  isUsageLimitFailure,
  normalizeRoute,
  parseModelRequest,
  resolveRoutingConfig,
} from "./routing-policy.mjs";
import {
  MAX_HISTORY_JOBS,
  MAX_TRACE_EVENTS,
  SERVER_INSTANCE_ID,
  createStateStore,
  isOwnerAlive,
  isSafeArtifactId,
  readJsonSafe,
  resolveDataDir,
} from "./state-store.mjs";
import { DEFAULT_DISPOSE_GRACE_MS, DEFAULT_EOF_GRACE_MS } from "./subprocess-utils.mjs";
import {
  buildScopePolicy,
  composeGuardedPrompt,
  isCargoBuild,
  classifyTestCommand,
  verificationPassed,
  createVerificationTracker,
  estimateMagpieCostUsd,
  evaluatePathScope,
  formatEstimatedCost,
  formatVerificationSignalLine,
  isOutsideRelativePath,
  loadContractFiles,
  normalizePreset,
} from "./workflow-guards.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const WAIT_SCRIPT_PATH = path.resolve(__dirname, "wait-job.mjs");

const SERVER_NAME = "subagent-hub";
const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_WAIT_MS = 15_000;
const MIN_WAIT_MS = 0;
const MAX_WAIT_MS = 150_000;
const DEFAULT_IDLE_TIMEOUT_SEC = 300;
const JOB_TTL_MS = 30 * 60 * 1000;
const DIRECT_SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_DIRECT_SESSIONS = 20;
const TRUSTED_APP_CONTROL = Symbol("trusted app control");
const PROGRESS_THROTTLE_MS = 1_000;
const MAX_RECENT_ACTIVITIES = 5;
const MAX_STRUCTURED_BYTES = 512 * 1024;

const RESOURCES = [
  {
    uri: MONITOR_URI,
    name: "Subagent Hub Global Monitor",
    description:
      "Global dashboard for live Subagent Hub jobs across Local Strata Qwen4 and Cloud Codex (Plus/Relay), SWR quota/gateway/Strata status, doctor health diagnostics, and bidirectional cancel/cleanup controls.",
    mimeType: MIME_MCP_APP,
    _meta: { ui: { prefersBorder: false } },
  },
];

const MODEL_PROPERTY = {
  type: "string",
  description:
    `Optional model shorthand or full ID. Shorthands: 'sol' (default cloud: Plus subscription '${DEFAULT_SUBSCRIPTION_MODEL}' first with auto '${DEFAULT_RELAY_MODEL}' fallback), 'astra' (strict audit default for preset='audit-strict', plus deep escalation: Plus subscription '${ASTRA_SUBSCRIPTION_MODEL}' first with auto '${ASTRA_RELAY_MODEL}' fallback), 'terra' (low-weight cloud scout & batch tier: Plus 'gpt-6.1-terra' first with auto 'my-codex/gpt-6.1-terra' fallback), 'local' / 'qwen4' (offline $0 Strata '${process.env.SUBAGENT_LOCAL_MODEL || "qwen4-35b-a3b-compact"}', serialized 1-slot — opt-in narrow offline tasks only, not for security audits or autonomous multi-file coding).`,
};

const REVIEW_MODEL_PROPERTY = {
  type: "string",
  description:
    "Sol medium for routine review. critical-review selects Astra medium.",
};

const ROUTE_PROPERTY = {
  type: "string",
  enum: ["auto", "local", "subscription", "relay"],
  default: "auto",
  description:
    "Channel routing policy: 'auto' (default: local models -> Strata; cloud models including sol/astra/terra -> Plus subscription first when quota suffices else my-codex relay), 'local' (force local Strata Qwen4 $0 offline), 'subscription' (require eligible Plus account), or 'relay' (force my-codex relay).",
};

const REASONING_EFFORT_PROPERTY = {
  type: "string",
  enum: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
  description: "Omit for task defaults. Manual overrides only for expensive tiers.",
};

const REVIEW_REASONING_EFFORT_PROPERTY = REASONING_EFFORT_PROPERTY;

const TASK_TYPE = { type: "string", enum: TASK_TYPES };

function jobTokenUsage(usage) {
  return {
    inputTokens: usage.input_tokens ?? null,
    cachedInputTokens: usage.cached_input_tokens ?? null,
    outputTokens: usage.output_tokens ?? null,
    reasoningOutputTokens: usage.reasoning_output_tokens ?? null,
    contextUsed: usage.context_used ?? null,
    contextWindow: usage.context_window ?? null,
  };
}

const WRITER_HINT = "Continue independent work now. Do not poll or run waitCommand alongside edits. At a milestone collect with waitMs:0. Only when blocked, use blocked:true with waitMs:60000 or waitCommand, then collect with waitMs:0. Never redispatch.";
const SCOUT_HINT = "Do independent work first. Collect all IDs at a milestone with waitMs:0. Only when blocked use blocked:true, mode:all and waitMs:60000. Follow unread pages. Never redispatch.";
const waitHint = (writer, scouts) => writer ? WRITER_HINT : scouts ? SCOUT_HINT :
  "For short groups wait with mode:all. For background jobs use waitCommand only when idle. Exit 0 or 2: collect with waitMs:0. Continue only runningJobs. Never redispatch.";

const WAIT_MS_PROPERTY = {
  type: "number",
  default: DEFAULT_WAIT_MS,
  description:
    "Synchronous wait window in ms before returning status='running' with jobId, live telemetry, and an event-driven waitCommand (default 15000, clamped to 0..150000; pass 0 for immediate async dispatch).",
};

const executionOptions = {
  auditContext: AUDIT_CONTEXT,
  taskType: TASK_TYPE,
  networkAccess: { type: "boolean", description: "L2 project grant required. No automatic replay." },
  extraWriteRoots: { type: "array", items: { type: "string" }, description: "L2 exact preapproved absolute directories." },
  autoEscalate: { type: "boolean", description: "At most one technical escalation. Sol low → medium → high → Astra medium." },
};
const TOOLS = [
  {
    name: "subagent_scout",
    description: "Dispatch a read-only GPT scout before bulk reads for cross-module, mixed client/server or >5-file discovery. Terra medium, complex high. Use waitMs:0 and subagent_batch with preset=scout for independent questions. Reuse citations.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["cwd", "prompt"],
      properties: {
        cwd: { type: "string", description: "Absolute repository path" },
        prompt: { type: "string", description: "Narrow factual questions and paths. Do not paste source." },
        taskType: { type: "string", enum: ["standard", "complex"], default: "standard" },
        route: { ...ROUTE_PROPERTY, enum: ["auto", "subscription", "relay"], description: "Use subscription to forbid relay fallback." },
        waitMs: WAIT_MS_PROPERTY,
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "subagent_maintenance",
    description: "Verify and install one host-approved binary update by ticket. No shell or URL input.",
    inputSchema: { type: "object", properties: { ticket: { type: "string" } }, required: ["ticket"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "subagent_delegate",
    description: `Proactively delegate independent non-UI implementation and tests when worthwhile. Gemini can handle tiny low-risk edits. Delegate a coding, scouting, analysis, or review task to Cloud OpenAI Codex (default 'sol': Plus subscription '${DEFAULT_SUBSCRIPTION_MODEL}' first with auto '${DEFAULT_RELAY_MODEL}' fallback; 'astra' for dedicated preset='audit-strict' audits with default effort='${DEFAULT_AUDIT_REASONING_EFFORT}' and deep escalation via Plus '${ASTRA_SUBSCRIPTION_MODEL}' first with auto '${ASTRA_RELAY_MODEL}' fallback; 'terra' for low-weight read-only codebase scouting and mechanical cloud batches) or opt-in Local Strata Qwen4 (model='local'/'qwen4' or route='local': $0 offline 1-slot — strictly for offline-only exploration or tightly scoped mechanical edits paired with executable tests; never use local Qwen4 for security audits, policy/spec adjudication, or routine coding). Supports UI/path write-scope guards (protectUi/allowedPaths/forbiddenPaths/onViolation), SPEC contract prefix locking, Fail-to-Pass TDD hardening, audit-strict & read-only scout presets, E-drive detached Git worktrees, frozen diffs, live telemetry + event-driven wait (subagent_wait), trace inspection (subagent_trace), compaction, branching, and cleanup.`,
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Clear, self-contained task instruction. Required when action is 'run' (default).",
        },
        cwd: {
          type: "string",
          description: "Absolute local working directory for Codex. Defaults to current process directory.",
        },
        ...executionOptions,
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write"],
          default: "read-only",
          description:
            "Use read-only for audits/reviews/analysis, workspace-write only when Codex should edit files. Can be switched turn-by-turn on a persistent sessionKey.",
        },
        worktree: {
          type: "boolean",
          default: false,
          description:
            "For workspace writes, true requires a detached Git checkout at HEAD. Failure never falls back to a direct write.",
        },
        worktreePolicy: { type: "string", enum: ["required", "preferred", "off"], description: "Only preferred permits an explicit direct-write fallback when no Git HEAD exists." },
        preflightOnly: { type: "boolean", description: "Preview requiredInputs against HEAD and validate verification commands without dispatch or model use." },
        ...delegateOptions,
        highRisk: { type: "boolean", description: "Require host-configured candidate verification before apply." },
        rescue: { type: "boolean", description: "Inspect a stopped interrupted writer and require fresh verification on a new job." },
        inheritPolicy: { type: "boolean", description: "Restore the original constraints for continueJobId." },
        verifyOnly: { type: "boolean", description: "Retest unchanged edits via continueJobId. Requires strict targeted test commands." },
        continueJobId: { type: "string", description: "Reuse settings. For [Scope recovery] append only approved listed files to allowedPaths in order." },
        strictVerification: { type: "boolean", description: "Require successful test evidence, including a red-to-green pair for tdd-hardening, before integration." },
        protectUi: {
          type: "boolean",
          default: true,
          description:
            "Gemini owns frontend work. Protect common frontend paths on workspace-write turns by default. Use onViolation='fail' for strict Git checks.",
        },
        allowedPaths: {
          type: "array",
          items: { type: "string" },
          description:
            "Relative write scope. Existing directories are recursive. Use dir/** for new directories.",
        },
        forbiddenPaths: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional repo/cwd-relative path globs (e.g. ['src/ui/**', '**/*.css']) that Codex must not modify. Takes precedence over allowedPaths.",
        },
        allowUiPaths: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional repo/cwd-relative path globs (e.g. ['src/templates/*.html']) explicitly exempted from protectUi=true while still subject to forbiddenPaths.",
        },
        onViolation: {
          type: "string",
          enum: ["warn", "revert", "fail"],
          default: "warn",
          description:
            "Action when workspace-write edits violate protectUi/allowedPaths/forbiddenPaths: 'warn' (flag [ScopeViolation]), 'revert' (restore turn-introduced violations in a detached worktree, report in a shared workspace), or 'fail' (revert in detached worktree and fail the turn with isError=true).",
        },
        upstreamJobIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of up to 12 successful jobIds whose outputs, changed paths, diff stats and verification signals are copied into context.",
        },
        contractFiles: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of up to 5 local UTF-8 contract/specification files (e.g. ['SPEC.md', 'src/types.ts']; <= 16KB each, <= 32KB total) pinned into the static prompt prefix for cross-model schema consistency and KV-cache stability.",
        },
        preset: {
          type: "string",
          enum: ["default", "tdd-hardening", "audit-strict", "scout"],
          default: "default",
          description:
            `Optional workflow preset: 'tdd-hardening' (with workspace-write for reproducing tests and Red-to-Green evidence), 'audit-strict' (concrete findings with file:line evidence and triggers; defaults to model='astra' [${DEFAULT_AUDIT_MODEL} Plus-first / ${DEFAULT_AUDIT_RELAY_MODEL} fallback] and reasoningEffort='${DEFAULT_AUDIT_REASONING_EFFORT}'), or 'scout' (strictly read-only codebase recon returning file:line anchors, call chains, tests, and explicit unknowns; Terra medium by default or high with taskType=complex).`,
        },
        model: MODEL_PROPERTY,
        route: ROUTE_PROPERTY,
        reasoningEffort: REASONING_EFFORT_PROPERTY,
        action: {
          type: "string",
          enum: ["run", "compact", "fork", "close"],
          default: "run",
          description:
            "Operation: 'run' (default), 'compact' (compress long thread context in place), 'fork' (branch thread into targetSessionKey), or 'close' (archive thread and free warm worker).",
        },
        sessionKey: {
          type: "string",
          description:
            "Optional task-scoped key (^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$) to create, resume, compact, fork, or close a persistent Codex thread in the same cwd (persisted across MCP reloads; auto-enables warm worker reuse).",
        },
        targetSessionKey: {
          type: "string",
          description: "Required when action is 'fork': new sessionKey for the branched persistent thread.",
        },
        lastTurnId: {
          type: "string",
          description: "Optional when action is 'fork': inclusive last turnId from source thread to fork through.",
        },
        persistSession: {
          type: "boolean",
          default: false,
          description:
            "Keep false (ephemeral) by default and ALWAYS for cross-role audits. Set true (or supply sessionKey) only for same-role follow-ups within the ~15-min cache TTL.",
        },
        resumeThreadId: {
          type: "string",
          description:
            "Optional thread ID from a prior persistent run of the SAME role/model to resume, compact, fork, or close.",
        },
        images: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of up to 10 local image paths (.png, .jpg, .jpeg, .webp, .gif; <= 20MB each; relative to cwd or absolute) attached for multimodal inspection.",
        },
        outputSchema: {
          type: "object",
          description: "Optional JSON Schema object (<= 64KB) constraining Codex's final output (only for action='run').",
        },
        waitMs: WAIT_MS_PROPERTY,
        timeoutSec: {
          type: "number",
          description: "Work budget, default 900s or 1800s for large writes. Explicit value disables default network grace.",
        },
        idleTimeoutSec: {
          type: "number",
          default: DEFAULT_IDLE_TIMEOUT_SEC,
          description:
            "Idle silence timeout in seconds (default 300; pass 0 to disable). Automatically extends whenever Codex emits reasoning, tool, file, or token progress events, up to timeoutSec.",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "subagent_direct",
    description:
      "Direct HTTP fast-path to local Strata Qwen4-35B-A3B Compact ($0 offline, serialized 1-slot). Best-fit admitted scope: (1) fixed-template, single-record structured JSON extraction backed by deterministic validation (explicitly state null for missing fields; prefer existing parsers when deterministic), (2) small spec-explicit expressions or pure helper candidates verified by automated tests, and (3) offline-only rough extraction or candidate file:line pointers. Do NOT use for security audits, policy/clause conflict adjudication, or large multi-file codebase digestion (route those to Gemini 4 / Cloud 'sol'). Defaults to reasoningEffort='none' for speed and stability; when reasoningEffort is 'low'/'high', auto-reserves answer headroom via reasoning_budget_tokens.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Task prompt or follow-up question.",
        },
        systemPrompt: {
          type: "string",
          description: "Optional custom system prompt (applied on turn 1 of a session).",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of up to 20 local UTF-8 files (<=128KB each, <=400KB total) pinned into context.",
        },
        cwd: {
          type: "string",
          description: "Optional base directory for resolving relative paths in files.",
        },
        model: {
          type: "string",
          description: "Optional local Strata model override (defaults to configured qwen4-35b-a3b-compact).",
        },
        reasoningEffort: {
          type: "string",
          enum: ["none", "low", "medium", "high"],
          default: DEFAULT_DIRECT_REASONING_EFFORT,
          description: "Strata reasoning effort: 'none' (default — fastest and most reliable for JSON extraction, translation, and small test-verified code candidates), 'low' (narrow candidate-location pointers), 'high' (rare; note Qwen4 maps 'medium' to 'high'). Do not auto-retry failed turns by bumping effort — escalate to Gemini 4 / 'sol'.",
        },
        reasoningBudgetTokens: {
          type: "number",
          description: "Optional thinking token budget forwarded to Strata as reasoning_budget_tokens (>=0; 0 disables budget). When omitted and reasoningEffort!='none', subagent-hub automatically reserves answer headroom inside maxTokens to prevent thinking-only truncation.",
        },
        maxTokens: {
          type: "number",
          default: DEFAULT_DIRECT_MAX_TOKENS,
          description: "Max output+reasoning tokens (128..32768, default 4096).",
        },
        temperature: {
          type: "number",
          default: 0,
          description: "Sampling temperature (default 0 for deterministic output).",
        },
        responseFormat: {
          type: "string",
          enum: ["text", "json_object"],
          default: "text",
          description: "Set 'json_object' for strict JSON output (combine with default reasoningEffort='none' and explicit missing-field=null rules).",
        },
        sessionKey: {
          type: "string",
          description: "Optional session key for append-only multi-turn conversation on the same context.",
        },
        resetSession: {
          type: "boolean",
          default: false,
          description: "Set true to clear prior history for sessionKey before running.",
        },
        upstreamJobIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of up to 12 successful jobIds whose outputs/diffs are copied into context.",
        },
        waitMs: WAIT_MS_PROPERTY,
        timeoutSec: {
          type: "number",
          default: 300,
          description: "Hard request timeout in seconds (default 300).",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "subagent_wait",
    description:
      "Continue waiting for, retrieve finished results from, steer mid-turn, or cancel one or more background subagent jobs (pass single jobId or batch jobIds with mode='any'|'all').",
    inputSchema: {
      type: "object",
      properties: {
        jobId: {
          type: "string",
          description: "Single jobId returned by subagent_scout, subagent_delegate, subagent_direct, subagent_review, or subagent_batch.",
        },
        readOnlyResult: { type: "boolean", description: "Reread a single saved job without claiming it or advancing its cursor." },
        resultOffset: { type: "number", description: "Read an already claimed large result by UTF-16 offset. Start at 0 and follow nextOffset until null." },
        jobIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of 1..16 jobIds to wait on, claim, or cancel together in one MCP call.",
        },
        mode: {
          type: "string",
          enum: ["any", "all"],
          default: "any",
          description: "When jobIds has multiple items: 'all' waits until every job settles (within waitMs); 'any' returns as soon as at least one job settles.",
        },
        waitMs: WAIT_MS_PROPERTY,
        blocked: { type: "boolean", description: "True only if no independent work remains. Otherwise long writer and scout waits return immediately." },
        steer: {
          type: "string",
          description:
            "Optional mid-turn steering instruction injected into a single active Codex turn via turn/steer (only valid with a single jobId; cannot combine with cancel=true).",
        },
        images: {
          type: "array",
          items: { type: "string" },
          description: "Optional local image paths attached to a steer instruction (only valid with steer).",
        },
        cancel: {
          type: "boolean",
          description: "Set true to gracefully interrupt and clean up the specified background job(s).",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "subagent_batch",
    description:
      "Orchestrate 1..12 tasks. Gemini chooses independent writers and reviews based on scope and risk. dependsOn passes successful outputs. Use dependencyMode snapshot for isolated code composition, review for a single immutable upstream worktree, or context for text only. Multi-writer tasks require isolated checkouts by default.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["start","resume","close"] },
        requestKey: { type: "string" },
        runId: { type: "string" },
        version: { type: "number" },
        parentRunId: { type: "string" },
        acceptance: { type: "string", enum: ["controller_accepted","user_accepted","pending_host"] },
        criteria: { type: "array", items: { type: "string" } },
        retryReadOnly: { type: "array", items: { type: "string" } },
        replacements: { type: "object" },
        tasks: {
          type: "array",
          description: "List of 1..12 task nodes to execute in parallel or DAG topological order.",
          items: {
            type: "object",
            properties: {
              id: {
                type: "string",
                description: "Unique step identifier within this batch (^[A-Za-z0-9_-]{1,64}$), referenced by dependsOn.",
              },
              kind: {
                type: "string",
                enum: ["delegate", "direct", "review"],
                default: "delegate",
              },
              prompt: { type: "string" },
              systemPrompt: { type: "string" },
              files: { type: "array", items: { type: "string" } },
              cwd: { type: "string" },
              model: MODEL_PROPERTY,
              route: ROUTE_PROPERTY,
              reasoningEffort: REASONING_EFFORT_PROPERTY,
              ...executionOptions,
              sandbox: { type: "string", enum: ["read-only", "workspace-write"], default: "read-only" },
              worktree: { type: "boolean" },
              worktreePolicy: { type: "string", enum: ["required", "preferred", "off"] },
              ...delegateOptions,
              strictVerification: { type: "boolean" },
              highRisk: { type: "boolean" },
              dependencyMode: { type: "string", enum: ["context", "snapshot", "review"] },
              protectUi: { type: "boolean", default: true },
              allowedPaths: { type: "array", items: { type: "string" }, description: "Existing directories are recursive. Use dir/** for new directories." },
              forbiddenPaths: { type: "array", items: { type: "string" } },
              allowUiPaths: { type: "array", items: { type: "string" } },
              onViolation: { type: "string", enum: ["warn", "revert", "fail"], default: "warn" },
              contractFiles: { type: "array", items: { type: "string" } },
              preset: { type: "string", enum: ["default", "tdd-hardening", "audit-strict", "scout"], default: "default" },
              upstreamJobIds: { type: "array", items: { type: "string" } },
              dependsOn: {
                type: "array",
                items: { type: "string" },
                description: "Task step IDs in this batch that must succeed before this task runs (their outputs are auto-injected as upstream artifacts).",
              },
              uncommitted: { type: "boolean" },
              base: { type: "string" },
              commit: { type: "string" },
              maxTokens: { type: "number" },
              reasoningBudgetTokens: { type: "number" },
              responseFormat: { type: "string", enum: ["text", "json_object"] },
              timeoutSec: { type: "number" },
            },
            required: ["id"],
            additionalProperties: false,
          },
        },
        cwd: {
          type: "string",
          description: "Default working directory inherited by tasks that omit cwd.",
        },
        contractFiles: {
          type: "array",
          items: { type: "string" },
          description: "Shared contract/SPEC files inherited by delegate tasks that omit contractFiles.",
        },
        maxConcurrency: {
          type: "number",
          default: 3,
          description: "Maximum parallel tasks running concurrently (1..8, default 3; local Qwen4 tasks still serialize on 1-slot queue).",
        },
        failFast: {
          type: "boolean",
          default: false,
          description: "When true, aborts remaining queued/running tasks as soon as any task fails.",
        },
        waitMs: WAIT_MS_PROPERTY,
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "subagent_sessions",
    description:
      "List tracked persistent sessions (with model, route, sandbox, context usage, worktree, warm status), local Strata queue status, active/unclaimed background jobs with live telemetry, and recent job history.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        includeRuns: { type: "boolean" },
        throughputOnly: { type: "boolean", description: "Group delegate output tokens/s by model, route, status and peak concurrency." },
        allConversations: {
          type: "boolean",
          default: false,
          description: "Set true to include sessions and jobs from other Antigravity conversations.",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "subagent_trace",
    description:
      "Inspect chronological execution trace events (commands + exit codes, file patches, MCP tool calls, plans, errors, steers, worktree lifecycle, routing) for a running or completed subagent job.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: {
          type: "string",
          description: "The jobId to inspect (shown in running responses, completed headers, or subagent_sessions).",
        },
        types: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional filter list of event types: cmd, patch, tool, search, plan, think, error, steer, compact, worktree, diff, scope_violation, routing, unattended, lifecycle.",
        },
        offset: {
          type: "number",
          default: 0,
          description: "Number of matching trace events to skip (default 0).",
        },
        limit: {
          type: "number",
          default: 30,
          description: "Maximum trace events to return per page (1..100, default 30).",
        },
      },
      required: ["jobId"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "subagent_worktree_integrate",
    description:
      "Check conflicts or atomically integrate edits/commits from a managed detached Git worktree (worktree=true) back into its origin Git repository under repo write lock, recording an integration receipt.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: {
          type: "string",
          description: "The jobId whose detached worktree should be checked or integrated (provide jobId or sessionKey).",
        },
        sessionKey: {
          type: "string",
          description: "The sessionKey whose detached worktree should be checked or integrated (provide jobId or sessionKey).",
        },
        mode: {
          type: "string",
          enum: ["check", "verify", "apply", "cherry-pick", "reconcile"],
          default: "check",
          description:
            "'check' returns canApply, blockers and a non-destructive Git conflict & 3-way check; 'apply' applies all tracked, untracked, and committed worktree changes since worktreeBase into originRepoRoot; 'cherry-pick' cherry-picks committed revisions onto originRepoRoot.",
        },
        operationId: { type: "string", description: "Stable integration request ID for replay and reconciliation." },
        controllerDecision: { type: "object", additionalProperties: false, required: ["snapshot","reason"],
          description: "Verify a reviewed plan objection on the exact retained snapshot. Supply the check snapshot and concrete resolution.",
          properties: { snapshot: { type: "string" }, reason: { type: "string" } } },
        targetMode: { type: "string", enum: ["apply", "cherry-pick"] },
        waitMs: WAIT_MS_PROPERTY,
        cleanupAfter: {
          type: "boolean",
          default: false,
          description: "Default false. Request cleanup only after a non-empty verified integration, saved receipt and a stable source without ignored files. Inspect applied, receiptSaved and cleanupStatus separately.",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "subagent_worktree_cleanup",
    description:
      "Safely remove a managed detached Git worktree created with worktree=true after integrating its changes. Refuses if the job/session is still active or if the worktree has uncommitted changes unless force=true.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: {
          type: "string",
          description: "The jobId whose detached worktree should be removed (provide jobId or sessionKey).",
        },
        sessionKey: {
          type: "string",
          description: "The sessionKey whose detached worktree should be removed (provide jobId or sessionKey).",
        },
        force: {
          type: "boolean",
          default: false,
          description: "Unaccepted changes require independent, one-use user approval for the exact snapshot. Never issue an approval yourself.",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "subagent_review",
    description: "Read-only Git review on request or when independent review reduces risk. Target the actual change. Sol medium by default, critical-review uses Astra medium.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute local path to the Git repository.",
        },
        uncommitted: {
          type: "boolean",
          default: true,
          description: "Review staged, unstaged, and untracked changes.",
        },
        base: {
          type: "string",
          description: "Base branch to diff against instead of --uncommitted.",
        },
        commit: {
          type: "string",
          description: "Commit SHA to review.",
        },
        prompt: {
          type: "string",
          description: "Optional extra focus instructions for the review.",
        },
        upstreamJobIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of up to 12 successful jobIds whose outputs/diffs are copied into read-only review context.",
        },
        model: REVIEW_MODEL_PROPERTY,
        route: ROUTE_PROPERTY,
        taskType: TASK_TYPE,
        auditContext: AUDIT_CONTEXT,
        reasoningEffort: REVIEW_REASONING_EFFORT_PROPERTY,
        waitMs: WAIT_MS_PROPERTY,
        timeoutSec: {
          type: "number",
          default: 300,
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "subagent_quota",
    description:
      "Check live ChatGPT Plus 5h/weekly quota windows, Magpie gateway status, AND local Strata Qwen4 engine health/queue status, pre-estimating channel selection before dispatching.",
    inputSchema: {
      type: "object",
      properties: {
        taskType: TASK_TYPE,
        brief: { type: "boolean" },
        includePolicy: { type: "boolean", description: "Show grants for cwd and recent host audit records." },
        model: MODEL_PROPERTY,
        route: ROUTE_PROPERTY,
        reasoningEffort: REASONING_EFFORT_PROPERTY,
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write"],
          default: "read-only",
          description: "Planned task sandbox mode (workspace-write carries higher quota weight than read-only).",
        },
        preset: {
          type: "string",
          enum: ["default", "tdd-hardening", "audit-strict", "scout"],
          default: "default",
          description: "Planned workflow preset (tdd-hardening carries higher quota weight; scout carries lower read-only recon weight).",
        },
        kind: {
          type: "string",
          enum: ["delegate", "review", "compact"],
          default: "delegate",
          description: "Planned operation type.",
        },
        prompt: {
          type: "string",
          description: "Optional planned prompt text used to estimate payload length.",
        },
        promptChars: {
          type: "number",
          description: "Optional planned prompt character count if prompt text is omitted.",
        },
        contractFiles: {
          type: "array",
          items: { type: "string" },
          description: "Optional contract files (resolved relative to cwd) to include in payload size estimation.",
        },
        cwd: {
          type: "string",
          description: "Working directory for contract files and project permissions.",
        },
        imagesCount: {
          type: "number",
          default: 0,
          description: "Optional number of local images planned for the task (0..10).",
        },
        taskCount: {
          type: "number",
          default: 1,
          description: "Number of similar tasks planned in parallel/sequence (1..50) for batch sufficiency estimation.",
        },
        forceRefresh: {
          type: "boolean",
          default: false,
          description: "Set true to bypass preflight cache and query live rate limits from app-server.",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "subagent_list_models",
    description:
      "Dynamically query local Codex app-server `model/list` merged with `~/.codex/models_cache.json`, configured defaults, and plugin model shorthands.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "subagent_open_monitor",
    description:
      "Open the global Subagent Hub Monitor MCP App showing live Local Qwen4 + Cloud Codex tasks, quota/Strata health diagnostics, and cancel/worktree controls.",
    inputSchema: {
      type: "object",
      properties: {
        allConversations: {
          type: "boolean",
          default: true,
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: { resourceUri: MONITOR_URI },
      "com.google.antigravity/ui": {
        entrypoints: [{ type: "global", title: "Subagent Hub" }],
      },
    },
  },
  {
    name: "subagent_app_telemetry",
    description: "App-only tool: fetch live active jobs, recent history, sessions, and warm pool stats without consuming LLM tokens.",
    inputSchema: {
      type: "object",
      properties: {
        allConversations: { type: "boolean", default: true },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "subagent_app_health",
    description: "App-only tool: run local Codex Subagent environment & protocol doctor diagnostics.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "subagent_app_quota",
    description: "App-only tool: read SWR-cached official Codex 5h/weekly rate limits and local Magpie gateway reachability.",
    inputSchema: {
      type: "object",
      properties: {
        force: { type: "boolean", default: false },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "subagent_app_control",
    description: "App-only tool: cancel a running job, clean up a managed worktree, or close a tracked session directly from the monitor UI.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["cancel_job", "cleanup_worktree", "integrate_worktree", "close_session", "start_strata", "stop_strata"],
        },
        jobId: { type: "string" },
        sessionKey: { type: "string" },
        threadId: { type: "string" },
        cwd: { type: "string" },
        mode: { type: "string", enum: ["check", "verify", "apply", "cherry-pick"] },
        cleanupAfter: { type: "boolean", default: false },
        force: { type: "boolean", default: false },
      },
      required: ["action"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
];

// Keep the complete schema for validation and opt-in help. Avoid repeating model catalogs on every request.
const dataPolicyProperty = { type: "string", enum: ["no-relay", "local-only"],
  description: "Restrict execution, handoffs and dashboard processing for this task." };
for (const tool of TOOLS) {
  if (["subagent_scout", "subagent_direct", "subagent_delegate", "subagent_batch", "subagent_review", "subagent_quota"].includes(tool.name))
    tool.inputSchema.properties.dataPolicy = dataPolicyProperty;
  if (["subagent_scout","subagent_delegate","subagent_review","subagent_direct"].includes(tool.name))
    tool.inputSchema.properties.selectedEvidence = evidenceSchema;
  if (tool.name === "subagent_batch") {
    tool.inputSchema.properties.tasks.items.properties.dataPolicy = dataPolicyProperty;
    tool.inputSchema.properties.tasks.items.properties.selectedEvidence = evidenceSchema;
  }
}
const shortHelp = {
  subagent_delegate: "Give Sol independent backend work, debugging and tests when scoped. Gemini can handle tiny low-risk edits. Isolate writers with waitMs:0 and deliverables.",
  subagent_direct: "Local offline Qwen extraction only. Validate output. No tools.",
  subagent_batch: "Gemini chooses 1-8 concurrent scopes. Use {cwd,maxConcurrency,waitMs:0,tasks:[{id,preset:\"scout\",prompt}]} for independent facts. Isolate writers. Use independent review where risk warrants.",
  subagent_wait: "Work independently first. Check at milestones with waitMs:0. Long scout/writer waits require blocked:true. Follow unread/readWith until remainingChars=0.",
  subagent_sessions: "Inspect jobs, sessions and queue without inference.",
  subagent_trace: "Page job events and evidence.",
  subagent_worktree_integrate: "Check canApply and blockers before apply. clean covers Git only. Retain failed edits for continuation.",
  subagent_worktree_cleanup: "Remove an inspected worktree. Force may discard edits.",
  subagent_review: "Read-only Git review on request or when risk warrants. Sol medium for regressions, critical-review Astra medium before high-impact actions. Zero bugs is valid. Use auditContext for rechecks.",
  subagent_quota: "Estimate routing and remaining quota. brief omits detailed telemetry.",
  subagent_list_models: "List available Codex models.",
  subagent_open_monitor: "Open the Hub monitor.",
};
const listedTools = process.env.SUBAGENT_VERBOSE_TOOLS === "1" ? TOOLS : TOOLS.map(tool => ({
  ...tool,
  description: shortHelp[tool.name] ?? tool.description,
  inputSchema: JSON.parse(JSON.stringify(tool.inputSchema, (key, value) =>
    key === "description" && value.length > 75 ? undefined : value)),
}));

function validateToolInput(value, schema, label) {
  const type = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  if (type !== schema.type || (type === "number" && !Number.isFinite(value))) {
    throw new Error(`${label} must be of type ${schema.type}`);
  }
  if (schema.enum && !schema.enum.includes(value)) {
    throw new Error(`${label} must be one of: ${schema.enum.join(", ")}`);
  }
  if (type === "array" && schema.items) {
    value.forEach((item, index) => validateToolInput(item, schema.items, `${label}[${index}]`));
  }
  if (type === "object") {
    for (const name of schema.required ?? []) {
      if (!Object.hasOwn(value, name)) throw new Error(`${label}.${name} is required`);
    }
    for (const [name, member] of Object.entries(value)) {
      if (member === undefined && !(schema.required ?? []).includes(name)) continue;
      if (schema.properties && Object.hasOwn(schema.properties, name)) {
        validateToolInput(member, schema.properties[name], `${label}.${name}`);
      } else if (schema.additionalProperties === false) {
        throw new Error(`${label} contains an unsupported field "${name}"`);
      }
    }
  }
}

function parseIntEnv(name, fallback, { min = 0 } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.floor(n);
}

function clampWaitMs(raw, fallback) {
  if (raw === undefined || raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`waitMs must be a non-negative number (got ${JSON.stringify(raw)})`);
  }
  return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, Math.floor(n)));
}

function parseCustomArgvEnv() {
  const raw = process.env.CODEX_APP_SERVER_ARGV_JSON;
  if (!raw || !raw.trim()) return undefined;
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
  return parsed.map(String);
}

function quoteCliArg(value) {
  const str = String(value);
  return process.platform === "win32"
    ? `'${str.replaceAll("'", "''")}'`
    : `'${str.replaceAll("'", "'\\''")}'`;
}

function buildWaitCommand(dataDir, jobId, timeoutSec = 930) {
  return `node ${quoteCliArg(WAIT_SCRIPT_PATH)} --data-dir ${quoteCliArg(dataDir)} --job ${quoteCliArg(jobId)} --slice --timeout ${timeoutSec}`;
}

function buildMultiWaitCommand(dataDir, jobIds, mode = "all", timeoutSec = 930) {
  if (!Array.isArray(jobIds) || jobIds.length <= 1) {
    return buildWaitCommand(dataDir, jobIds?.[0] || "", timeoutSec);
  }
  return `node ${quoteCliArg(WAIT_SCRIPT_PATH)} --data-dir ${quoteCliArg(dataDir)} --jobs ${quoteCliArg(jobIds.join(","))} --mode ${quoteCliArg(mode)} --slice --timeout ${timeoutSec}`;
}


function delay(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
  }
  return new Promise((resolve, reject) => {
    let onAbort;
    const cleanup = () => {
      clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
        onAbort = undefined;
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    timer.unref?.();
    if (signal) {
      onAbort = () => {
        cleanup();
        reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function remainingTimeMs(deadlineAt) {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw new DOMException("Task deadline exceeded", "TimeoutError");
  return Math.min(remaining, 2_147_483_647);
}

function signalUntilDeadline(signal, deadlineAt) {
  signal?.throwIfAborted();
  if (deadlineAt === undefined) return signal;
  const timeoutSignal = AbortSignal.timeout(Math.ceil(remainingTimeMs(deadlineAt)));
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

async function awaitWithSignal(operation, signal) {
  if (!signal) return operation;
  let onAbort;
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, cancelled]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

// Bind recovery to the original options plus exact cwd-relative files, never new globs.
async function prepareScopeRecovery(job, violations, before, diff, cwd, allowedPaths, dataDir) {
  if (job.snapshotSources?.length || before?.head !== job.worktreeBase || diff.headAfter !== job.worktreeBase ||
      !diff.snapshotBased || violations.some(v => v.reason !== "outside_allowed")) return null;
  const candidates = violations.filter(v => !/(^|\/)gen\/schemas\/(desktop|windows)-schema\.json$/.test(v.path));
  if (!candidates.length || candidates.some(v => v.oldPath || v.committedInTurn ||
      !["M", "A", "??"].includes(v.status) || before.entries.has(v.path))) return null;

  const files = candidates.map(v => v.path);
  const extra = files.map(file => path.relative(cwd, path.join(diff.repoRoot, file)).split(path.sep).join("/"));
  if (extra.some(p => !p || p !== p.trim() || isOutsideRelativePath(p) || /[?*\\:\x00-\x1f]/.test(p))) return null;
  buildScopePolicy({ allowedPaths: [...allowedPaths, ...extra] });
  const saved = await saveScopeRecovery(diff.repoRoot, dataDir, job.id, files);
  return { ...saved, extra };
}

function continuationPolicy(args) {
  const scope = [args.allowedPaths, args.forbiddenPaths, args.allowUiPaths, args.protectUi !== false,
    args.onViolation, args.contractFiles, args.verificationMode ?? "auto", args.verificationCommands,
    args.preset ?? "default", args.strictVerification === true, args.networkAccess === true, args.extraWriteRoots];
  if (args.syncTrackedInputs) scope.push({ syncTrackedInputs: true });
  if (args.requiredInputs?.length) scope.push({ requiredInputs: args.requiredInputs });
  if (args.deliverables) scope.push(args.deliverables.map(({ path, added }) => [path, added]));
  return createHash("sha256").update(JSON.stringify(scope)).digest("hex");
}

function jobStatus(res) {
  if (res.timedOut) return "timed_out";
  if (res.aborted) return "cancelled";
  return res.ok ? "completed" : "failed";
}

function jobErrorStatus(error, signal) {
  if (error?.name === "TimeoutError" || error?.code === "ETIMEDOUT") return "timed_out";
  return signal.aborted ? "cancelled" : "failed";
}

function phaseFromActivityKind(kind) {
  switch (kind) {
    case "commandExecution":
      return "executing";
    case "fileChange":
      return "editing";
    case "mcpToolCall":
      return "toolCall";
    case "reasoning":
      return "thinking";
    case "plan":
      return "planning";
    case "webSearch":
      return "searching";
    case "contextCompaction":
      return "compacting";
    default:
      return "streaming";
  }
}

function traceTypeFromActivityKind(kind) {
  switch (kind) {
    case "commandExecution":
      return "cmd";
    case "fileChange":
      return "patch";
    case "mcpToolCall":
      return "tool";
    case "webSearch":
      return "search";
    case "reasoning":
      return "think";
    case "plan":
      return "plan";
    case "contextCompaction":
      return "compact";
    default:
      return kind || "event";
  }
}

function formatCompletedTurnResult(
  res,
  {
    jobId,
    sessionKey,
    worktreePath,
    worktreeNote,
    diffStat,
    estimatedCostUsd = null,
    routing = null,
    contractLabels = [],
    upstreamLabels = [],
    preset = "default",
    scopeReport = null,
    scopeNote = null,
    verificationSignal = null,
  } = {}
) {
  const headerParts = [
    `Model: ${res.model}`,
    `Reasoning: ${res.reasoningEffort}`,
    `Sandbox: ${res.sandbox ?? "read-only"}`,
    `Duration: ${(res.durationMs / 1000).toFixed(1)}s`,
    `Exit: ${res.exitCode}`,
    `Actions: ${res.actionCount ?? res.actions?.length ?? 0}`,
  ];
  if (preset && preset !== "default") headerParts.push(`Preset: ${preset}`);
  if (res.timedOut) headerParts.push("TIMED OUT");
  if (res.aborted) headerParts.push("CANCELLED");
  if (res.threadId && res.ephemeral === false) headerParts.push(`Thread: ${res.threadId}`);
  if (res.turnId && res.ephemeral === false) headerParts.push(`Turn: ${res.turnId}`);
  if (sessionKey) headerParts.push(`Session: ${sessionKey}`);
  if (jobId) headerParts.push(`Job: ${jobId}`);
  if (worktreePath) headerParts.push(`Worktree: ${worktreePath}`);
  if (res.warmReused) headerParts.push("Warm");

  let tokenLine = "";
  const t = res.telemetry;
  if (res.usage) {
    const hitPct = t ? ` (${(t.cache_hit_ratio * 100).toFixed(1)}% hit)` : "";
    const reasonPct = t ? ` (${(t.reasoning_share * 100).toFixed(1)}% of out)` : "";
    const uncached = t ? `, uncached=${t.uncached_input_tokens}` : "";
    let ctxPart = "";
    if (t?.context_used !== null && t?.context_used !== undefined && t?.context_window) {
      const pctText = Number.isInteger(t.context_utilization_pct)
        ? String(t.context_utilization_pct)
        : t.context_utilization_pct.toFixed(1);
      ctxPart = ` | Context: ${t.context_used}/${t.context_window} (${pctText}%)`;
    }
    const costPart =
      routing?.channel === "local"
        ? " | Billing: Local ($0)"
        : routing?.channel === "subscription"
          ? " | Billing: Plus ($0)"
          : (() => {
              const costText = formatEstimatedCost(estimatedCostUsd);
              return costText ? ` | Est: ${costText}` : "";
            })();
    tokenLine = `[Tokens: input=${res.usage.input_tokens ?? 0}${uncached}, cached=${res.usage.cached_input_tokens ?? 0}${hitPct}, output=${res.usage.output_tokens ?? 0}, reasoning=${res.usage.reasoning_output_tokens ?? 0}${reasonPct}${ctxPart}${costPart}]`;
  }

  const metaLines = [`[${headerParts.join(" | ")}]`];
  const routeLine = formatRouteHeaderLine(routing);
  if (routeLine) metaLines.push(routeLine);
  if (tokenLine) metaLines.push(tokenLine);
  if (preset === "scout" && res.ok) {
    metaLines.push("[Scout] Gemini: reuse cited facts. Verify critical or disputed lines; delegate gaps before broad rereads. Discovery checkpoints: 15K/30K/50K.");
  }
  if (t?.context_warning) metaLines.push(t.context_warning);
  if (Array.isArray(contractLabels) && contractLabels.length > 0) {
    metaLines.push(`[ContractLock] ${contractLabels.join(", ")}`);
  }
  if (Array.isArray(upstreamLabels) && upstreamLabels.length > 0) {
    metaLines.push(`[UpstreamHandoff] ${upstreamLabels.join(", ")}`);
  }
  if (worktreeNote) metaLines.push(`[Worktree] ${worktreeNote}`);
  if (scopeNote) metaLines.push(`[ScopeGuard] ${scopeNote}`);
  if (scopeReport?.schemas) metaLines.push("[Build] Restored and rechecked " + scopeReport.schemas + " generated Tauri schema(s).");
  if (scopeReport && scopeReport.violations?.length > 0) {
    const lines = [
      `[ScopeViolation] ${scopeReport.violations.length} out-of-scope file(s) detected (action=${scopeReport.action}):`,
    ];
    for (const v of scopeReport.violations.slice(0, 20)) {
      const detail = v.reason === "forbidden" ? `matched forbidden "${v.matchedPattern}"` : "outside allowedPaths";
      const pathLabel = v.oldPath ? `${v.path} <- ${v.oldPath}` : v.path;
      lines.push(`- [${v.status}] ${pathLabel} (${detail})`.slice(0, 400));
    }
    if (scopeReport.violations.length > 20) {
      lines.push(`- ... and ${scopeReport.violations.length - 20} more out-of-scope file(s)`);
    }
    if (scopeReport.reverted?.length > 0) {
      lines.push(
        `Reverted (${scopeReport.reverted.length}): ${scopeSample(scopeReport.reverted, (r) => `${r.path} (${r.action})`)}`
      );
    }
    if (scopeReport.skipped?.length > 0) {
      lines.push(
        `Unreverted (${scopeReport.skipped.length}): ${scopeSample(scopeReport.skipped, (s) => `${s.path} (${s.reason})`)}`
      );
    }
    metaLines.push(lines.join("\n"));
  }
  const verifyLine = formatVerificationSignalLine(verificationSignal);
  if (verifyLine) metaLines.push(verifyLine);
  if (diffStat) metaLines.push(`[GitDiffStat]\n${diffStat}`);

  const bodyParts = [
    metaLines.join("\n"),
    "",
    res.finalMessage || "(no final message returned)",
  ];
  if (res.errors?.length > 0) bodyParts.push(`\n[Errors]\n${res.errors.join("\n")}`);
  if (!res.ok && res.stderr) bodyParts.push(`\n[Stderr]\n${res.stderr}`);
  if (!res.ok && !res.finalMessage && res.rawStdoutPreview) {
    bodyParts.push(`\n[RawStdout]\n${res.rawStdoutPreview}`);
  }

  return {
    ...(preset === "scout" ? { _meta: { scout: true } } : {}),
    content: [{ type: "text", text: bodyParts.join("\n").trim() }],
    isError: !res.ok,
  };
}

function createServer() {
  const policy = loadPolicy();
  const dataDir = resolveDataDir();
  const stateStore = createStateStore({ dataDir });
  stateStore.recoverOrphanedJobs();

  const config = {
    dataDir: stateStore.dataDir,
    defaultWaitMs: clampWaitMs(parseIntEnv("CODEX_DEFAULT_WAIT_MS", DEFAULT_WAIT_MS, { min: MIN_WAIT_MS }), DEFAULT_WAIT_MS),
    defaultIdleTimeoutSec: parseIntEnv("CODEX_DEFAULT_IDLE_TIMEOUT_SEC", DEFAULT_IDLE_TIMEOUT_SEC, { min: 0 }),
    warmIdleMs: parseIntEnv("CODEX_WARM_IDLE_MS", DEFAULT_WARM_IDLE_MS, { min: 0 }),
    eofGraceMs: parseIntEnv("CODEX_EOF_GRACE_MS", DEFAULT_EOF_GRACE_MS, { min: 500 }),
    disposeGraceMs: parseIntEnv("CODEX_DISPOSE_GRACE_MS", DEFAULT_DISPOSE_GRACE_MS, { min: 500 }),
    requestTimeoutMs: parseIntEnv("CODEX_REQUEST_TIMEOUT_MS", 30_000, { min: 1_000 }),
    customArgv: parseCustomArgvEnv(),
  };

  const routingSettingsFile = path.join(config.dataDir, "routing-settings.json");
  const getRoutingConfig = () => resolveRoutingConfig({
    ...process.env,
    CODEX_ROUTING_SETTINGS_FILE: routingSettingsFile,
  });

  const quotaCache = createQuotaCache({
    dataDir: config.dataDir,
    fetcher: () =>
      readAppServerRateLimits({
        customArgv: config.customArgv,
        eofGraceMs: config.eofGraceMs,
        disposeGraceMs: config.disposeGraceMs,
        requestTimeoutMs: Math.min(config.requestTimeoutMs, 15_000),
      }),
  });

  const boundStructuredContent = (data) => {
    try {
      const encoded = Buffer.byteLength(JSON.stringify(data), "utf8");
      if (encoded <= MAX_STRUCTURED_BYTES) return data;
    } catch {
      return data;
    }
    const bounded = { ...data, omittedRows: {} };
    for (const key of ["groups", "recentJobs", "sessions", "directSessions", "models", "activeJobs"]) {
      if (!Array.isArray(data[key])) continue;
      while (bounded[key].length && Buffer.byteLength(JSON.stringify(bounded)) > MAX_STRUCTURED_BYTES) {
        bounded[key] = bounded[key].slice(0, Math.floor(bounded[key].length / 2));
        bounded.omittedRows[key] = data[key].length - bounded[key].length;
      }
    }
    return Buffer.byteLength(JSON.stringify(bounded)) <= MAX_STRUCTURED_BYTES ? bounded : { omitted: true, reason: "Metadata exceeds 512 KiB" };
  };

  const warmPool = createWarmPool({ idleMs: config.warmIdleMs });
  const localSlotQueue = createLocalSlotQueue();
  const strataConfig = resolveStrataConfig();
  const tryAcquireStrataLease = (jobId) => stateStore.tryAcquireRepoWriteLock("strata:slot", { jobId });
  const strataLifecycle = createStrataLifecycleManager({
    config: strataConfig,
    runtimeStore: stateStore,
    async stopFn(options) {
      const lock = tryAcquireStrataLease("strata:stop");
      if (!lock.acquired) return { ok: false, stopped: false, reason: "active_tasks_running" };
      try {
        return await stopStrataServer(options);
      } finally {
        lock.release();
      }
    },
  });

  const acquireStrataSlot = async (jobId, label, signal) => {
    const local = await localSlotQueue.acquire({ jobId, label }, { signal });
    let lock;
    try {
      for (;;) {
        signal?.throwIfAborted();
        lock = tryAcquireStrataLease(jobId);
        if (lock.acquired) break;
        await delay(100, signal);
      }
      strataLifecycle.beginTask();
      return {
        release() {
          strataLifecycle.endTask();
          lock.release();
          local.release();
        },
      };
    } catch (error) {
      lock?.release?.();
      local.release();
      throw error;
    }
  };

  const ensureStrataReady = async (signal, progress, manual = false) => {
    const health = await strataLifecycle.ensureReady({
      signal,
      manual,
      onProgress: ({ elapsedSec }) => progress?.(`Auto-starting local Strata Qwen4 (${elapsedSec}s)...`),
    });
    signal?.throwIfAborted();
    if (!health.available) throw new Error("Local Strata is unavailable");
    return health;
  };

  const localProviderOverrides = (health, modelId = strataConfig.model) => {
    const targetModel = modelId || health?.model || strataConfig.model;
    return buildLocalProviderOverrides({
      baseUrl: strataConfig.baseUrl,
      instructionsPath: ensureLocalInstructionsFile(config.dataDir),
      catalogPath: ensureLocalModelCatalog(config.dataDir, targetModel, health?.maxContext),
      contextWindow: health?.maxContext,
    });
  };

  const localAppServerArgv = (overrides) => {
    const configArgs = overrides.flatMap((value) => ["-c", value]);
    if (config.customArgv) return [...config.customArgv, ...configArgs];
    const { configOverrides, featureDisables } = buildLaunchFlags(DEFAULT_REASONING_EFFORT, { includeReasoningEffort: false });
    return [
      resolveCodexExecutable(), "app-server", "--stdio",
      ...configOverrides.flatMap((value) => ["-c", value]),
      ...configArgs,
      ...featureDisables.flatMap((feature) => ["--disable", feature]),
    ];
  };

  const prepareLocalSessionAction = async (action, signal, progress, modelId = strataConfig.model) => {
    const health = await ensureStrataReady(signal, progress);
    // Invalid input checks the route without starting inference.
    const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(3_000)]);
    const response = await fetch(`${strataConfig.v1BaseUrl}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: false, input: false }),
      signal: probeSignal,
      redirect: "error",
    }).catch((error) => {
      signal?.throwIfAborted();
      throw new Error(`subagent_delegate(${action}): could not verify Strata Responses API: ${error.message}`);
    });
    void response.body?.cancel().catch(() => {});
    if (response.status !== 400 && response.status !== 422) {
      throw new Error(`subagent_delegate(${action}): Strata Responses API support could not be verified (HTTP ${response.status})`);
    }
    return localAppServerArgv(localProviderOverrides(health, modelId));
  };
  const directSessions = new Map(); // Oldest recently used session first.
  const pruneDirectSessions = (now = Date.now()) => {
    for (const [key, session] of directSessions) {
      if (now - session.lastUsedAt >= DIRECT_SESSION_TTL_MS) directSessions.delete(key);
    }
    while (directSessions.size > MAX_DIRECT_SESSIONS) {
      directSessions.delete(directSessions.keys().next().value);
    }
  };
  const sessions = createSessionRegistry({
    initialRecords: stateStore.loadSessions(),
  });

  const syncSessionsFromDisk = () => {
    sessions.replaceRecords(stateStore.loadSessions());
  };

  const isConversationVisible = (record, conversationId) =>
    !record || conversationId === TRUSTED_APP_CONTROL || (record.conversationId ?? null) === (conversationId ?? null);

  const assertSessionConversationScope = (record, conversationId, label) => {
    if (!isConversationVisible(record, conversationId)) {
      throw new Error(`${label} belongs to a different conversation`);
    }
  };

  const resolveOwnedSession = ({ sessionKey, threadId, cwd, conversationId }) => {
    const record = sessions.resolve({ sessionKey, threadId });
    assertSessionConversationScope(record, conversationId, `Session "${record?.sessionKey ?? record?.threadId}"`);
    if (record && threadId && record.threadId !== threadId) {
      throw new Error(`Session "${sessionKey}" points to a different thread`);
    }
    return cwd && record ? sessions.resolve({ sessionKey, threadId, cwd }) : record;
  };

  const upsertSessionAtomic = (payload) => {
    const fresh = stateStore.mutateSessions((current) => {
      const idx = current.findIndex(
        (r) => r.threadId === payload.threadId || (payload.sessionKey && r.sessionKey === payload.sessionKey)
      );
      for (const record of current) {
        if (record.threadId === payload.threadId || (payload.sessionKey && record.sessionKey === payload.sessionKey)) {
          assertSessionConversationScope(record, payload.conversationId, `Session "${record.sessionKey ?? record.threadId}"`);
        }
      }
      const existing = idx >= 0 ? current[idx] : null;
      const nextRec = {
        sessionKey: payload.sessionKey ?? existing?.sessionKey ?? null,
        threadId: payload.threadId,
        cwd: payload.cwd ?? existing?.cwd ?? "",
        model: payload.model ?? existing?.model ?? DEFAULT_MODEL,
        route: payload.route ?? existing?.route ?? inferChannelFromModelId(payload.model ?? existing?.model ?? DEFAULT_MODEL),
        requestedModel: payload.requestedModel ?? existing?.requestedModel ?? null,
        dataPolicy: combineDataPolicy(payload.dataPolicy, existing?.dataPolicy),
        requestedRoute: payload.requestedRoute ?? existing?.requestedRoute ?? null,
        routeReason: payload.routeReason ?? existing?.routeReason ?? null,
        sandbox: payload.sandbox ?? existing?.sandbox ?? "read-only",
        lastUsedAt: new Date().toISOString(),
        used: payload.used ?? existing?.used ?? null,
        contextWindow: payload.contextWindow ?? existing?.contextWindow ?? null,
        conversationId: payload.conversationId !== undefined ? payload.conversationId : (existing?.conversationId ?? null),
        worktreePath: payload.worktreePath !== undefined ? payload.worktreePath : (existing?.worktreePath ?? null),
        originRepoRoot: payload.originRepoRoot !== undefined ? payload.originRepoRoot : (existing?.originRepoRoot ?? null),
        originCwd: payload.originCwd !== undefined ? payload.originCwd : (existing?.originCwd ?? null),
        worktreeBase: payload.worktreeBase !== undefined ? payload.worktreeBase : (existing?.worktreeBase ?? null),
        worktreeCleaned:
          payload.worktreeCleaned !== undefined ? Boolean(payload.worktreeCleaned) : Boolean(existing?.worktreeCleaned),
      };
      const filtered = current.filter(
        (r) => r.threadId !== nextRec.threadId && (!nextRec.sessionKey || r.sessionKey !== nextRec.sessionKey)
      );
      filtered.push(nextRec);
      return filtered;
    });
    sessions.replaceRecords(fresh);
  };

  const removeSessionAtomic = ({ threadId, conversationId }) => {
    const fresh = stateStore.mutateSessions((current) =>
      current.filter((r) => {
        if (r.threadId !== threadId) return true;
        assertSessionConversationScope(r, conversationId, `Session "${r.sessionKey ?? r.threadId}"`);
        return false;
      })
    );
    sessions.replaceRecords(fresh);
  };

  const clearSessionWorktreeAtomic = (worktreePath) => {
    if (!worktreePath) return;
    const targetNorm = normalizeCwdKey(worktreePath);
    const fresh = stateStore.mutateSessions((current) =>
      current.map((r) => {
        if (r.worktreePath && normalizeCwdKey(r.worktreePath) === targetNorm) {
          return { ...r, worktreePath: null, worktreeCleaned: true };
        }
        return r;
      })
    );
    sessions.replaceRecords(fresh);
  };

  const jobs = new Map(); // Active or unclaimed jobs
  const jobHistory = new Map(); // Recent persisted job summaries + traces (jobId -> record)
  for (const persisted of stateStore.loadJobs()) {
    jobHistory.set(persisted.jobId, persisted);
  }

  const trackReceipt = createReceiptTracker(config.dataDir, (id, observed) => {
    if (!stateStore.recordReceipt(id, observed)) return;
    for (const item of [jobs.get(id), jobHistory.get(id)]) {
      if (item && !item.conversationId) item.observedConversationId = observed;
    }
  });
  const displayScope = record => ({
    conversationId: record.conversationId || record.observedConversationId || null,
    scopeSource: record.conversationId ? record.scopeSource : record.observedConversationId ? "transcript" : "unknown",
  });

  const activeWriteRepos = new Map(); // Normalized non-worktree repo root/cwd -> { jobId, cwd, startedAt }
  const acquireWorktreeLock = (worktreePath, jobId) => {
    const lock = stateStore.tryAcquireRepoWriteLock(normalizeCwdKey(worktreePath), { jobId, cwd: worktreePath });
    if (!lock.acquired) {
      throw new Error(`Detached worktree "${worktreePath}" is already in use (${lock.holder?.jobId ?? "unknown operation"})`);
    }
    return lock;
  };

  const acquireWorktreeLockWithWait = async (worktreePath, jobId, { signal, deadlineAt, maxWaitMs = 15_000 } = {}) => {
    const waitUntil = Math.min(deadlineAt ?? Date.now() + maxWaitMs, Date.now() + maxWaitMs);
    while (true) {
      signal?.throwIfAborted();
      const lock = stateStore.tryAcquireRepoWriteLock(normalizeCwdKey(worktreePath), { jobId, cwd: worktreePath });
      if (lock.acquired) return lock;
      if (Date.now() >= waitUntil) {
        throw new Error(`Detached worktree "${worktreePath}" is already in use (${lock.holder?.jobId ?? "unknown operation"})`);
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, Math.min(50, Math.max(1, waitUntil - Date.now())));
        timer.unref?.();
      });
    }
  };

  const worktreeWriters = key => orderWriters(stateStore.loadJobs().filter(record =>
    record.sandbox === "workspace-write" && record.worktreePath && normalizeCwdKey(record.worktreePath) === key));

  const assertWorktreeIdle = (worktreePath) => {
    const key = normalizeCwdKey(worktreePath);
    const usesWorktree = (record) => record.worktreePath && normalizeCwdKey(record.worktreePath) === key;
    const live = [...jobs.values()].find((job) => !job.settled && usesWorktree(job));
    if (live) throw new Error(`Worktree is still in use by running job ${live.id}`);
    if (sessions.isActive({ worktreePath })) throw new Error("Worktree is still in use by an active session");
    const persisted = stateStore.loadJobs().find((job) =>
      job.status === "running" && usesWorktree(job) && isOwnerAlive(job.ownerPid, job.ownerInstanceId)
    );
    if (persisted) throw new Error(`Worktree is still in use by live job ${persisted.jobId}`);
  };

  const inFlightRequests = new Map();
  let shuttingDown = false;
  let shutdownPromise = null;
  let controlWatcher = null;
  let controlPollTimer = null;
  let reconcileTimer = null;

  const sendMessage = (msg) => {
    if (process.stdout.destroyed || process.stdout.writableEnded) return;
    process.stdout.write(JSON.stringify(msg) + "\n");
  };

  const sendResult = (id, result) => {
    if (id === undefined || id === null) return;
    sendMessage({ jsonrpc: "2.0", id, result });
  };

  const sendError = (id, code, message) => {
    if (id === undefined) return;
    sendMessage({ jsonrpc: "2.0", id, error: { code, message } });
  };

  const sendNotification = (method, params) => {
    sendMessage({ jsonrpc: "2.0", method, params });
  };

  const notifyProgress = (job, label) => {
    for (const listener of job.progressListeners) {
      try {
        listener(label);
      } catch {}
    }
  };

  const appendTrace = (job, type, text, ts = new Date().toISOString(), diagnostic) => {
    const cleaned = String(text ?? "").trim();
    if (!cleaned) return;
    job.trace.push({ ts, type, text: cleaned.slice(0, 1_200), ...(diagnostic ? { diagnostic } : {}) });
    if (job.trace.length > MAX_TRACE_EVENTS) {
      job.trace.shift();
    }
    maybePersistRunningJob(job);
  };

  const getInFlightSubscriptionReservation = (except, quota) =>
    stateStore.getCrossProcessSubscriptionReservation(except, quota?.sampledAtMs);

  const resolveTaskRouting = async ({
    requestedModel,
    explicitModelPassed = false,
    taskType,
    route,
    reasoningEffort = DEFAULT_REASONING_EFFORT,
    sandbox = "read-only",
    preset = "default",
    kind = "delegate",
    promptChars = 0,
    contractChars = 0,
    imagesCount = 0,
    taskCount = 1,
    existingSession = null,
    dataPolicy = null,
    excludeJobId = null,
    forceRefresh = false,
    alwaysFetchQuota = false,
    requestSignal,
    deadlineAt,
  } = {}) => {
    const signal = signalUntilDeadline(requestSignal, deadlineAt);
    const normalizedRoute = normalizeRoute(!explicitModelPassed && route == null ? existingSession?.requestedRoute ?? "auto" : route);
    let effectiveModelInput = explicitModelPassed ? requestedModel : undefined;
    if (!explicitModelPassed && existingSession?.model) {
      effectiveModelInput = existingSession.requestedModel ?? existingSession.model;
    } else if (!explicitModelPassed) {
      effectiveModelInput = taskProfile({ taskType, kind, preset, route: normalizedRoute }).model;
    }

    const spec = parseModelRequest(effectiveModelInput);
    if (spec.family === "luna") {
      signal?.throwIfAborted();
      if (deadlineAt !== undefined) remainingTimeMs(deadlineAt);
      enforceDataPolicy(dataPolicy, "relay");
      return decideTaskRoute({ model: effectiveModelInput, route: normalizedRoute, taskType, kind, preset });
    }
    const isLocalRoute = normalizedRoute === "local" || spec.isLocal || spec.explicitChannel === "local";
    if (dataPolicy === "local-only" && !isLocalRoute) enforceDataPolicy(dataPolicy, "subscription");
    const needsQuotaCheck = dataPolicy !== "local-only" && (
      alwaysFetchQuota ||
      forceRefresh ||
      (!isLocalRoute &&
        spec.explicitChannel !== "custom" &&
        normalizedRoute !== "relay" &&
        !(normalizedRoute === "auto" && spec.explicitChannel === "relay")));

    let quota = needsQuotaCheck
      ? await awaitWithSignal(
          quotaCache.getForPreflight({ maxAgeMs: getRoutingConfig().preflightMaxAgeMs, force: forceRefresh }).catch(() => null),
          signal
        )
      : quotaCache.getCached();
    if (needsQuotaCheck && quota?.cached && getInFlightSubscriptionReservation(excludeJobId, quota).pending5hPct) {
      const fresh = await awaitWithSignal(quotaCache.refreshLive().catch(() => null), signal);
      if (fresh?.available) quota = fresh;
    }
    signal?.throwIfAborted();
    if (deadlineAt !== undefined) remainingTimeMs(deadlineAt);

    const decideWithCurrentReservation = () => {
      const result = decideTaskRoute({
        model: effectiveModelInput,
        route: normalizedRoute,
        reasoningEffort,
        sandbox,
        preset,
        kind,
        promptChars,
        contractChars,
        imagesCount,
        existingContextUsed: existingSession?.used ?? null,
        taskCount,
        quota,
        inFlightReservation: getInFlightSubscriptionReservation(excludeJobId, quota),
        config: getRoutingConfig(),
      });
      enforceDataPolicy(dataPolicy, result.channel);
      if (dataPolicy) result.fallbackRelayModel = null;
      return result;
    };

    const decision = decideWithCurrentReservation();
    return {
      ...decision,
      recheckUnderRoutingLock: decideWithCurrentReservation,
    };
  };

  const toPersistedJobRecord = (job) => ({
    jobId: job.id,
    hubVersion: SERVER_VERSION,
    recordVersion: 1,
    requestedModel: job.requestedModel,
    dataPolicy: job.dataPolicy,
    batchId: job.batchId ?? null,
    stepId: job.stepId ?? null,
    runId: job.runId,
    dependsOn: job.dependsOn,
    generation: job.generation,
    dispatched: job.dispatched,
    queuedAt: job.queuedAt ?? null,
    deadlineAt: job.network?.deadline() ?? job.deadlineAt ?? null,
    network: job.network?.snapshot(),
    executionContract: job.executionContract,
    highRisk: job.highRisk,
    continuationPolicy: job.continuationPolicy,
    continuationScope: job.continuationScope,
    scopeRecovery: job.scopeRecovery,
    continuedFrom: job.continuedFrom,
    timings: job.timings ?? null,
    phase: job.phase,
    strictVerification: job.strictVerification,
    scopePolicy: job.scopePolicy,
    verificationMode: job.verificationMode,
    attempts: job.attempts,
    controllerReviewable: job.controllerReviewable,
    outputSnapshot: job.outputSnapshot,
    snapshotSources: job.snapshotSources,
    seedTree: job.seedTree ?? null,
    scopeSource: job.scopeSource,
    observedConversationId: job.observedConversationId ?? jobHistory.get(job.id)?.observedConversationId ?? null,
    kind: job.kind,
    status: job.status,
    ok: job.ok,
    ownerPid: process.pid,
    ownerInstanceId: SERVER_INSTANCE_ID,
    conversationId: job.conversationId ?? null,
    sessionKey: job.sessionKey ?? null,
    threadId: job.threadId ?? null,
    model: job.model ?? null,
    route: job.route ?? null,
    mode: job.mode ?? null,
    routeReason: job.routeReason ?? null,
    routeEstimate: job.routeEstimate ?? null,
    quotaUsage: job.quotaUsage ?? null,
    tokenUsage: job.tokenUsage ?? null,
    reasoningEffort: job.reasoningEffort ?? null,
    sandbox: job.sandbox ?? "read-only",
    cwd: job.cwd ?? null,
    worktreePath: job.worktreePath ?? null,
    repoRoot: job.repoRoot ?? job.worktreePath ?? null,
    originRepoRoot: job.originRepoRoot ?? null,
    originCwd: job.originCwd ?? null,
    worktreeBase: job.worktreeBase ?? null,
    upstreamJobIds: job.upstreamJobIds ?? [],
    startedAt: new Date(job.startedAt).toISOString(),
    updatedAt: new Date().toISOString(),
    finishedAt: job.finishedAt ?? null,
    durationMs: job.durationMs ?? null,
    diffStat: job.diffStat ?? "",
    changedFiles: job.changedFiles ?? [],
    preset: job.preset ?? "default",
    estimatedCostUsd: job.estimatedCostUsd ?? null,
    scopeViolations: job.scopeViolations ?? [],
    scopeViolationsTotal: job.scopeViolations?.length ?? 0,
    verificationSignal: job.verificationSignal ?? null,
    delivery: job.delivery ?? null,
    failureKind: job.failureKind,
    environment: job.environment,
    verifyOnly: job.verifyOnly,
    prompt: process.env.SUBAGENT_STORE_PROMPTS !== "false" && job.prompt ? job.prompt.slice(0, 16_000) : null,
    error: job.error ?? null,
    liveThinkingSummary: job.liveThinkingSummary ?? null,
    trace: job.trace.slice(-MAX_TRACE_EVENTS),
  });

  const captureMeasuredQuotaUsage = (job, beforeQuota) => {
    const before5h = beforeQuota?.primaryRemainingPct;
    const beforeWk = beforeQuota?.secondaryRemainingPct;
    const before5hReset = beforeQuota?.primaryResetsAt ?? null;
    const beforeWkReset = beforeQuota?.secondaryResetsAt ?? null;
    return quotaCache
      .refreshLive()
      .then((after) => {
        if (!after || !after.available) return;
        const after5h = after.primary?.remainingPercent;
        const afterWk = after.secondary?.remainingPercent;
        const after5hReset = after.primary?.resetsAt ?? null;
        const afterWkReset = after.secondary?.resetsAt ?? null;
        const same5hWindow = before5hReset == null || after5hReset == null || before5hReset === after5hReset;
        const sameWkWindow = beforeWkReset == null || afterWkReset == null || beforeWkReset === afterWkReset;
        const valid5h =
          same5hWindow && typeof before5h === "number" && typeof after5h === "number" && before5h >= after5h;
        const validWk =
          sameWkWindow && typeof beforeWk === "number" && typeof afterWk === "number" && beforeWk >= afterWk;
        if (!valid5h && !validWk) return;
        job.quotaUsage = {
          measured: false,
          basis: "account_window",
          used5hPct: valid5h ? Number(Math.max(0, before5h - after5h).toFixed(1)) : null,
          usedWeeklyPct: validWk ? Number(Math.max(0, beforeWk - afterWk).toFixed(1)) : null,
          before5hPct: typeof before5h === "number" ? before5h : null,
          after5hPct: typeof after5h === "number" ? after5h : null,
          beforeWeeklyPct: typeof beforeWk === "number" ? beforeWk : null,
          afterWeeklyPct: typeof afterWk === "number" ? afterWk : null,
        };
        const [record] = stateStore.patchJobsByPredicate((item) => item.jobId === job.id, (item) => {
          item.quotaUsage = job.quotaUsage;
        });
        const cached = jobHistory.get(job.id);
        if (record && cached) cached.quotaUsage = record.quotaUsage;
      })
      .catch(() => {});
  };

  const pruneHistoryCache = () => {
    if (jobHistory.size <= MAX_HISTORY_JOBS + 20) return;
    const entries = [...jobHistory.values()].sort(
      (a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)
    );
    let terminalKept = 0;
    const next = new Map();
    for (const item of entries) {
      if (item.status === "running" || item.worktreePath || terminalKept < MAX_HISTORY_JOBS) {
        if (item.status !== "running" && !item.worktreePath) terminalKept += 1;
        next.set(item.jobId, item);
      }
    }
    jobHistory.clear();
    for (const [k, v] of next) jobHistory.set(k, v);
  };

  const persistJobState = (job, { emitSignal = false, resultPayload = undefined, required = false } = {}) => {
    const snapshot = toPersistedJobRecord(job);
    jobHistory.set(snapshot.jobId, snapshot);
    pruneHistoryCache();
    try {
      stateStore.upsertJob(snapshot, { emitSignal, resultPayload, scopeAudit: emitSignal ? job.scopeAudit : undefined });
    } catch (err) {
      if (required) {
        jobHistory.delete(snapshot.jobId);
        throw err;
      }
      process.stderr.write(`[codex-subagent] persistJobState failed for ${snapshot.jobId}: ${err?.message || err}\n`);
      if (emitSignal) job.persistenceError = "Result could not be saved. Retrieve it in this process before exit.";
    }
    return snapshot;
  };

  const maybePersistRunningJob = (job) => {
    if (job.status !== "running" || job.livePersistTimer) return;
    job.livePersistTimer = setTimeout(() => {
      job.livePersistTimer = null;
      if (job.status === "running") persistJobState(job);
    }, 600);
    job.livePersistTimer.unref();
  };

  const attachNetwork = (job, deadlineAt, cap) => {
    job.network = createNetworkBudget(deadlineAt, cap, message => {
      job.deadlineAt = job.network.deadline();
      appendTrace(job, "network", message);
    });
  };

  const recordTelemetry = (job, evt) => {
    if (!evt || typeof evt !== "object") return;
    job.network?.observe(evt);
    const nowIso = new Date().toISOString();
    const touch = (label) => {
      job.lastActivityMonoMs = performance.now();
      job.lastActivityAt = nowIso;
      if (label) notifyProgress(job, label);
    };

    if (evt.type === "turnStarted") {
      if (evt.turnId) job.turnId = evt.turnId;
      job.activeActivities.clear();
      job.trackRecovery = createRecoveryTracker();
      appendTrace(job, "lifecycle", `turn started (${evt.turnId ?? "unknown"})`, nowIso);
      touch("turn started");
    } else if (evt.type === "heartbeat") {
      if (evt.phase) job.phase = evt.phase;
      touch(job.phase ?? "running");
    } else if (evt.type === "reasoningSummary") {
      const text = typeof evt.text === "string" ? evt.text.trim() : "";
      if (text && job.status === "running") {
        job.liveThinkingSummary = text.slice(0, 1_200);
        job.phase = "thinking";
        touch("thinking");
        maybePersistRunningJob(job);
      }
    } else if (evt.type === "planUpdated") {
      job.plan = { explanation: evt.explanation ?? null, steps: evt.steps ?? [] };
      const stepSummary = job.plan.steps.map((s) => `${s.status}: ${s.step}`).join(" | ");
      appendTrace(job, "plan", evt.explanation ? `${evt.explanation} — ${stepSummary}` : stepSummary || "plan updated", nowIso);
      touch(`plan updated (${job.plan.steps.length} steps)`);
    } else if (evt.type === "diffUpdated") {
      job.diffSummary = { filesChangedCount: evt.filesChangedCount ?? 0, files: evt.files ?? [] };
      if ((evt.filesChangedCount ?? 0) > 0) job.hasFileChanges = true;
      appendTrace(
        job,
        "diff",
        `${job.diffSummary.filesChangedCount} file(s): ${job.diffSummary.files.join(", ")}`,
        nowIso
      );
      if (job.scopePolicy?.active && job.sandbox === "workspace-write" && Array.isArray(evt.files) && evt.files.length > 0) {
        const repoRoot = job.scopeRepoRoot;
        const jobCwd = job.cwd;
        const resolvedForScope = evt.files.map((rawFile) => {
          const f = String(rawFile ?? "");
          if (
            repoRoot &&
            jobCwd &&
            repoRoot !== jobCwd &&
            f &&
            !path.isAbsolute(f) &&
            !fs.existsSync(path.resolve(repoRoot, f)) &&
            fs.existsSync(path.resolve(jobCwd, f))
          ) {
            return { rawFile: f, coordinateSpace: "cwd" };
          }
          return { rawFile: f, coordinateSpace: "repo" };
        });
        const liveViolations = [
          ...evaluatePathScope(
            resolvedForScope.filter((x) => x.coordinateSpace === "repo").map((x) => x.rawFile),
            job.scopePolicy,
            { repoRoot, cwd: jobCwd, coordinateSpace: "repo" }
          ),
          ...evaluatePathScope(
            resolvedForScope.filter((x) => x.coordinateSpace === "cwd").map((x) => x.rawFile),
            job.scopePolicy,
            { repoRoot, cwd: jobCwd, coordinateSpace: "cwd" }
          ),
        ];
        for (const v of liveViolations) {
          const vKey = `${v.path}\0${v.oldPath ?? ""}`;
          if (!job.midTurnScopeViolationSet.has(vKey)) {
            job.midTurnScopeViolationSet.add(vKey);
            job.midTurnScopeViolations.push(v);
            const reasonDetail =
              v.reason === "forbidden" ? `forbidden "${v.matchedPattern}"` : "outside allowedPaths";
            appendTrace(job, "scope_violation", `mid-turn out-of-scope edit detected: ${v.path} (${reasonDetail})`, nowIso);
          }
        }
      }
      touch(`diff updated (${job.diffSummary.filesChangedCount} files)`);
    } else if (evt.type === "steered") {
      job.phase = "steered";
      job.recentActivities.push({ kind: "steer", phase: "started", at: nowIso });
      if (job.recentActivities.length > MAX_RECENT_ACTIVITIES) job.recentActivities.shift();
      appendTrace(job, "steer", evt.detail ? `steered: ${evt.detail}` : "turn steered", nowIso);
      touch("turn steered");
    } else if (evt.type === "compacted") {
      job.phase = "compacted";
      job.recentActivities.push({ kind: "contextCompaction", phase: "completed", at: nowIso });
      if (job.recentActivities.length > MAX_RECENT_ACTIVITIES) job.recentActivities.shift();
      appendTrace(job, "compact", "context compacted", nowIso);
      touch("context compacted");
    } else if (evt.type === "error") {
      appendTrace(job, "error", evt.message ?? "error", nowIso);
      touch("error");
    } else if (evt.type === "activity") {
      const entry = {
        kind: evt.kind,
        phase: evt.phase,
        ...(evt.detail ? { detail: evt.detail } : {}),
        at: nowIso,
      };
      if (evt.itemId) {
        if (evt.phase === "started") job.activeActivities.set(evt.itemId, entry);
        else job.activeActivities.delete(evt.itemId);
      }
      if (evt.phase === "started") job.phase = phaseFromActivityKind(evt.kind);
      job.recentActivities.push(entry);
      if (job.recentActivities.length > MAX_RECENT_ACTIVITIES) job.recentActivities.shift();
      const traceType = traceTypeFromActivityKind(evt.kind);
      if (evt.kind === "fileChange") {
        job.hasFileChanges = true;
        job.verificationTracker?.recordEdit();
      }
      let traceText = evt.detail ? `${evt.phase}: ${evt.detail}` : `${evt.kind}:${evt.phase}`;
      if (evt.phase === "completed" && evt.detail && (evt.kind === "reasoning" || evt.kind === "commentary")) {
        traceText = evt.detail;
        if (evt.kind === "reasoning" && job.status === "running") {
          job.liveThinkingSummary = evt.detail.slice(0, 1_200);
        }
      }
      job.trackRecovery?.(evt, job.trace, evt.itemCwd || job.cwd);
      appendTrace(job, traceType, traceText, nowIso, evt.diagnostic);
      if (evt.kind === "commandExecution" && evt.phase === "completed" && job.verificationTracker) {
        if (evt.commandResult) {
          const test = classifyTestCommand(evt.commandResult.command);
          if (test.isTest && !test.ambiguousChained) {
            job.environmentFailure = evt.commandResult.outcome !== "exit=0" &&
              /ENOENT|(?:ERR_)?MODULE_NOT_FOUND|cannot find (?:module|package)|ModuleNotFoundError|FileNotFoundError|No module named|command not found|not recognized as (?:a|the) name/i.test(evt.diagnostic?.summary ?? "");
          }
          if (isCargoBuild(evt.commandResult.command)) {
            if (evt.commandResult.outcome === "exit=0") job.cargoSucceeded = true;
            else if (/^exit=[1-9]\d*$/.test(evt.commandResult.outcome)) job.cargoFailed = true;
          }
          job.verificationTracker.recordCommandCompletion({ ...evt.commandResult, itemId: evt.itemId, cwd: evt.itemCwd || job.cwd || "" });
        } else {
          job.verificationTracker.recordTraceText(traceText, evt.itemCwd || job.cwd || "");
        }
      }
      touch(`${evt.kind}:${evt.phase}`);
    } else if (evt.type === "tokenUsage" && evt.usage) {
      job.tokenUsage = jobTokenUsage(evt.usage);
      touch(`tokens=${job.tokenUsage.contextUsed ?? job.tokenUsage.inputTokens}`);
    } else if (evt.type === "unattended-decision") {
      appendTrace(job, "unattended", `${evt.request} -> ${evt.decision}: ${evt.reason ?? ""}`, nowIso);
      touch(`unattended:${evt.request}:${evt.decision}`);
    }
  };

  const snapshotTelemetry = (job) => {
    let currentActivity = null;
    for (const v of job.activeActivities.values()) currentActivity = v;
    return {
      turnId: job.turnId,
      phase: job.phase,
      lastActivityAt: job.lastActivityAt,
      idleMs: Math.max(0, Math.round(performance.now() - job.lastActivityMonoMs)),
      currentActivity,
      activeCount: job.activeActivities.size,
      recentActivities: job.recentActivities.map((x) => ({ ...x })),
      traceCount: job.trace.length,
      plan: job.plan,
      diffSummary: job.diffSummary,
      ...(job.midTurnScopeViolations.length > 0 ? { midTurnScopeViolations: job.midTurnScopeViolations.map((v) => ({ ...v })) } : {}),
      tokenUsage: job.tokenUsage,
    };
  };

  const attachProgressListener = (job, reportProgress) => {
    if (!reportProgress) return () => {};
    const listener = (label) => {
      const elapsedSec = Math.round((Date.now() - job.startedAt) / 1000);
      reportProgress(`[${elapsedSec}s] ${label}`);
    };
    job.progressListeners.add(listener);
    return () => job.progressListeners.delete(listener);
  };

  const createJob = ({
    id = null,
    batchId = null,
    deadlineAt = null,
    scopeSource = "unknown",
    kind,
    cwd,
    conversationId = null,
    sessionKey = null,
    threadId = null,
    model,
    requestedModel = model,
    dataPolicy = null,
    route = null,
    routeReason = null,
    routeEstimate = null,
    reasoningEffort = null,
    sandbox,
    worktreePath = null,
    originRepoRoot = null,
    originCwd = null,
    worktreeBase = null,
    upstreamJobIds = [],
    prompt = null,
    controller = null,
  }) => {
    const nowMs = Date.now();
    return initializeJob(jobs, {
      id: id || randomUUID(),
      batchId,
      deadlineAt,
      scopeSource,
      kind,
      status: "running",
      ok: false,
      cwd,
      conversationId,
      sessionKey,
      threadId,
      model,
      requestedModel,
      dataPolicy,
      route: route ?? inferChannelFromModelId(model),
      routeReason,
      routeEstimate,
      quotaUsage: null,
      hasFileChanges: false,
      reasoningEffort,
      sandbox,
      worktreePath,
      repoRoot: worktreePath ?? originRepoRoot,
      originRepoRoot,
      originCwd,
      worktreeBase,
      upstreamJobIds: Array.isArray(upstreamJobIds) ? [...upstreamJobIds] : [],
      prompt: typeof prompt === "string" && prompt ? prompt.slice(0, 16_000) : null,
      diffStat: "",
      changedFiles: [],
      preset: "default",
      scopePolicy: null,
      scopeRepoRoot: null,
      midTurnScopeViolationSet: new Set(),
      midTurnScopeViolations: [],
      scopeViolations: [],
      estimatedCostUsd: null,
      verificationTracker: null,
      verificationSignal: null,
      contractLabels: [],
      upstreamLabels: [],
      error: null,
      startedAt: nowMs,
      finishedAt: null,
      durationMs: null,
      lastActivityMonoMs: performance.now(),
      lastActivityAt: new Date(nowMs).toISOString(),
      turnId: null,
      phase: "starting",
      liveThinkingSummary: null,
      livePersistTimer: null,
      plan: null,
      diffSummary: null,
      tokenUsage: null,
      activeActivities: new Map(),
      recentActivities: [],
      trace: [],
      progressListeners: new Set(),
      settlementListeners: new Set(),
      activeHandle: null,
      controller: controller || new AbortController(),
      settled: false,
      claimed: false,
      result: null,
      expiryTimer: undefined,
      done: null,
    });
  };

  const saveHandoff = (job, artifact) => {
    try {
      if (!stateStore.saveJobArtifact({ ...artifact, dataPolicy: job.dataPolicy })) throw new Error("Invalid artifact");
    } catch (error) {
      job.handoffError = "Could not save the handoff artifact. This output is unavailable to downstream tasks.";
      appendTrace(job, "error", `${job.handoffError} ${error.message}`);
    }
  };

  function beginAttempt(job, routing, effort, spent = 0) {
    enforceDataPolicy(job.dataPolicy, routing.channel);
    job.attempts ??= [];
    const hold = routing.channel === "relay" ? reserveRelay(policy, dataDir, routing.model, spent, {
      jobId: job.id, attempt: job.attempts.length + 1, source: job.kind,
    }) : null;
    const sample = {
      start: Date.now(), model: routing.model, route: routing.channel, effort, status: "running",
      reason: routing.modelSelection || routing.reason, ledgerId: hold?.id ?? null,
      estimate: routing.channel === "subscription" ? { ...job.routeEstimate, source: "routing-policy" } : null,
      usage: null, estimatedCostUsd: null,
    };
    job.attempts.push(sample);
    job.dispatched = true;
    job.tokenUsage = null;
    persistJobState(job, { required: true });
    return { sample, hold };
  }

  function endAttempt(job, { sample, hold }, result) {
    const usage = result.usage;
    sample.status = jobStatus(result);
    sample.end = Date.now();
    sample.model = result.model ?? sample.model;
    sample.tokens = usage?.output_tokens ?? null;
    sample.usage = usage ? jobTokenUsage(usage) : job.tokenUsage;
    job.tokenUsage = sample.usage;
    if (hold && Number.isFinite(usage?.input_tokens) && Number.isFinite(usage?.output_tokens)) {
      sample.estimatedCostUsd = estimateMagpieCostUsd(sample.model, usage);
    }
    return hold?.finish(usage) ?? 0;
  }

  const settleJobOutcome = (job, { status, ok, error = null, resultPayload = undefined }) => {
    job.network?.close();
    if (job.runId && status !== "completed" && job.controller.signal.reason?.message?.startsWith("Server shutting down")) {
      status = job.dispatched || job.worktreePath ? "interrupted" : "paused";
    }
    const pending = job.attempts?.at(-1);
    if (pending && !pending.end) Object.assign(pending, { status, end: Date.now(), usage: job.tokenUsage ?? null });
    job.status = status;
    job.ok = Boolean(ok);
    job.liveThinkingSummary = null;
    clearTimeout(job.livePersistTimer);
    job.livePersistTimer = null;
    job.error = error ? String(error).slice(0, 1_200) : null;
    job.finishedAt = new Date().toISOString();
    job.durationMs = Math.max(0, Date.now() - job.startedAt);
    appendTrace(job, "lifecycle", `job ${status}${job.error ? `: ${job.error}` : ""}`, job.finishedAt);
    if (resultPayload !== undefined) {
      if (job.handoffError) resultPayload.content[0].text += `\n[Warning] ${job.handoffError}`;
      persistJobState(job, { emitSignal: true, resultPayload });
      if (job.persistenceError) resultPayload.content[0].text += `\n[Warning] ${job.persistenceError}`;
      job.terminalPublished = true;
    }
  };

  const finalizeJob = (job, runPromise) => {
    persistJobState(job, { emitSignal: false });
    job.done = runPromise.catch((error) => ({
      isError: true,
      content: [{ type: "text", text: error?.message || String(error) }],
    })).then((mcpResult) => {
      job.settled = true;
      job.result = mcpResult;
      job.activeActivities.clear();
      job.activeHandle = null;
      if (job.status === "running") {
        settleJobOutcome(job, {
          status: mcpResult?.isError ? jobErrorStatus(null, job.controller.signal) : "completed",
          ok: !mcpResult?.isError,
          error: mcpResult?.isError ? mcpResult?.content?.[0]?.text : null,
          resultPayload: mcpResult,
        });
      } else if (!job.terminalPublished) {
        persistJobState(job, { emitSignal: true, resultPayload: mcpResult });
      }
      if (jobs.has(job.id) && !job.claimed && job.expiryTimer === undefined) {
        job.expiryTimer = setTimeout(() => jobs.delete(job.id), JOB_TTL_MS);
        job.expiryTimer.unref?.();
      }
      for (const listener of job.settlementListeners) listener(true);
      job.settlementListeners.clear();
      return mcpResult;
    });
    jobs.set(job.id, job);
    return job;
  };

  const claimJob = (job) => {
    if (job.claimed) return null;
    const dbClaim = stateStore.getPersistedJobResult(job.id, { claim: true });
    job.claimed = true;
    if (job.expiryTimer !== undefined) {
      clearTimeout(job.expiryTimer);
      job.expiryTimer = undefined;
    }
    jobs.delete(job.id);
    if (dbClaim?.alreadyClaimed) {
      return null;
    }
    return job.result ?? dbClaim?.result ?? null;
  };

  const assertJobConversationScope = (record, conversationId) => {
    if (!isConversationVisible(record, conversationId)) {
      throw new Error(`codex-subagent: job ${record.jobId ?? record.id} belongs to a different conversation`);
    }
  };

  const buildRunningResponse = (job, brief = false) => ({
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            status: "running",
            jobId: job.id,
            kind: job.kind,
            ...(job.sessionKey ? { sessionKey: job.sessionKey } : {}),
            ...(job.threadId ? { threadId: job.threadId } : {}),
            ...(job.worktreePath ? { worktreePath: job.worktreePath } : {}),
            model: job.model,
            route: job.route,
            ...(job.routeReason ? { routeReason: job.routeReason } : {}),
            ...(job.routeEstimate ? { routeEstimate: job.routeEstimate } : {}),
            sandbox: job.sandbox,
            cwd: job.cwd,
            repoRoot: job.repoRoot,
            originRepoRoot: job.originRepoRoot,
            elapsedMs: Date.now() - job.startedAt,
            deadlineAt: job.network?.deadline() ?? job.deadlineAt,
            network: job.network?.snapshot(),
            telemetry: brief ? { phase: job.phase, lastActivityAt: job.lastActivityAt } : snapshotTelemetry(job),
            dataDir: config.dataDir,
            waitScript: WAIT_SCRIPT_PATH,
            waitArgs: [WAIT_SCRIPT_PATH, "--data-dir", config.dataDir, "--job", job.id, "--slice", "--timeout", String(waitBudgetSec([job]))],
            waitCommand: buildWaitCommand(config.dataDir, job.id, waitBudgetSec([job])),
            waitCommandShell: process.platform === "win32" ? "powershell" : "posix",
            message: waitHint(job.sandbox === "workspace-write", job.preset === "scout"),
          },
          null,
          2
        ),
      },
    ],
  });

  const waitForJobSettlement = (job, waitMs, signal) => {
    signal?.throwIfAborted();
    if (job.settled || waitMs <= 0) return Promise.resolve(job.settled);
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        job.settlementListeners.delete(onSettled);
        signal?.removeEventListener("abort", onAbort);
      };
      const onSettled = (settled) => {
        cleanup();
        resolve(settled);
      };
      const onAbort = () => {
        cleanup();
        reject(signal.reason);
      };
      const timer = setTimeout(onSettled, waitMs, false);
      timer.unref?.();
      job.settlementListeners.add(onSettled);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  };

  const awaitJobWithin = async (job, waitMs, requestSignal) => {
    const settled = await waitForJobSettlement(job, waitMs, requestSignal);
    requestSignal?.throwIfAborted();
    if (!settled) return { settled: false };
    const result = claimJob(job);
    return result === null ? { settled: true, alreadyClaimed: true } : { settled: true, result };
  };

  const loadUpstreamArtifacts = (rawIds, conversationId, toolName, selections = []) => {
    if (selections.length > 24) throw Error("Select at most 24 evidence ranges");
    if (selections.length) {
      const ids = new Set(selections.map(s => s.jobId));
      if (rawIds?.some(id => ids.has(id))) throw Error("Choose one handoff mode per source");
      rawIds = [...(rawIds ?? []), ...ids];
    }
    if (rawIds === undefined || rawIds === null) return [];
    if (!Array.isArray(rawIds)) {
      throw new Error(`${toolName}: upstreamJobIds must be an array of jobId strings`);
    }
    if (rawIds.length > 12) {
      throw new Error(`${toolName}: upstreamJobIds supports at most 12 jobIds`);
    }
    const seen = new Set();
    const artifacts = [];
    for (const rawId of rawIds) {
      const id = typeof rawId === "string" ? rawId.trim() : "";
      if (!id || !isSafeArtifactId(id)) {
        throw new Error(`${toolName}: invalid upstreamJobId "${String(rawId)}"`);
      }
      if (seen.has(id)) continue;
      seen.add(id);
      const active = jobs.get(id);
      if (active && !active.settled) {
        assertJobConversationScope(active, conversationId);
        throw new Error(`${toolName}: upstream job ${id} is still running; wait for it to finish first`);
      }
      const persistedJob = stateStore.getJob(id);
      if (persistedJob) {
        assertJobConversationScope(persistedJob, conversationId);
        if (persistedJob.status !== "completed" || !persistedJob.ok) {
          throw new Error(`${toolName}: upstream job ${id} is ${persistedJob.status}, not successfully completed`);
        }
      }
      const art = stateStore.getJobArtifact(id);
      if (art && persistedJob) {
        assertJobConversationScope(art, conversationId);
        if (art.complete === false || art.usableAsInput === false ||
            (art.outputChars == null ? art.finalMessage?.length >= 24_000 : art.outputChars !== art.finalMessage?.length) ||
            (!art.finalMessage?.trim() && !art.changedFiles?.length && !art.diffStat)) {
          throw new Error(`${toolName}: incomplete upstream output for ${id}`);
        }
        if (!persistedJob.worktreePath) art.worktreePath = null;
        art.dataPolicy = combineDataPolicy(art.dataPolicy, persistedJob.dataPolicy,
          deniesRelay(policy, persistedJob.originRepoRoot || persistedJob.cwd) ? "no-relay" : null);
        const ranges = selections.filter(item => item.jobId === id);
        if (ranges.length) {
          assertRecoveryOwner(persistedJob, conversationId);
          const saved = stateStore.getPersistedJobResult(id);
          if (!saved) throw Error("Evidence result unavailable. Restore the original source.");
          art.finalMessage = evidenceExcerpt(saved, ranges);
          art.diffStat = "";
          art.changedFiles = [];
        }
        artifacts.push(art);
        continue;
      }
      if (persistedJob) throw new Error(`${toolName}: missing or expired output for ${id}`);
      throw new Error(`${toolName}: unknown upstreamJobId "${id}"`);
    }
    if (Buffer.byteLength(JSON.stringify(artifacts), "utf8") > 512 * 1024) {
      throw new Error(`${toolName}: upstream payload exceeds 512 KiB; select fewer or summarized outputs`);
    }
    return artifacts;
  };

  const respondWithJob = async (job, run, waitMs, requestSignal, reportProgress, { returnJobHandleOnly = false } = {}) => {
    if (returnJobHandleOnly) {
      finalizeJob(job, Promise.resolve().then(run));
      return job;
    }
    const detach = attachProgressListener(job, reportProgress);
    finalizeJob(job, Promise.resolve().then(run));
    try {
      const waited = await awaitJobWithin(job, waitMs, requestSignal);
      if (waited.alreadyClaimed) {
        return { isError: true, content: [{ type: "text", text: `Job already claimed: ${job.id}` }] };
      }
      return waited.settled ? singleResult(job.id, waited.result, stateStore.markPaged) : buildRunningResponse(job);
    } catch (error) {
      if (shuttingDown) {
        job.controller.abort(error);
        if (await waitForJobSettlement(job, 5_000)) claimJob(job);
      }
      throw error;
    } finally {
      detach();
    }
  };

  const reserveJob = async (initial, create, signal) => {
    const register = () => {
      signal?.throwIfAborted();
      const routing = initial.channel === "subscription" ? initial.recheckUnderRoutingLock() : initial;
      const job = create(routing);
      if (routing.channel === "subscription") persistJobState(job, { required: true });
      return { job, routing };
    };
    return initial.channel === "subscription" ? stateStore.withRoutingLock(register, signal) : register();
  };

  const handleDelegate = async (args, requestSignal, reportProgress, conversationId, internalOpts = {}) => {
    if (args.rescue && !args.inheritPolicy) throw Error("Rescue requires inheritPolicy and continueJobId.");
    if (args.inheritPolicy) {
      const previous = args.continueJobId && stateStore.getJob(args.continueJobId);
      if (!previous) throw Error("inheritPolicy requires an existing continueJobId.");
      if (args.rescue) assertRecoveryOwner(previous, conversationId);
      else assertJobConversationScope(previous, conversationId);
      args = inheritExecution(previous, args);
    }
    const action = args.action ?? "run";
    validateAuditRequest(args);
    const requestedCwd = assertUsableCwd(args.cwd || process.cwd(), "cwd");
    const project = projectGrant(policy, requestedCwd);
    args = resolveVerification(args, project);
    if (args.preflightOnly) {
      if (action !== "run" || args.sandbox !== "workspace-write" || args.continueJobId ||
          !(args.worktree === true || args.worktreePolicy === "required") || args.worktreePolicy === "preferred")
        throw Error("preflightOnly requires a new detached workspace-write task");
      const report = await previewEnvironment(requestedCwd, project, args);
      try { validateDelegateOptions(args); } catch (error) { report.errors.push(error.message); }
      return { isError: false, content: [{ type: "text", text: JSON.stringify({
        preflightOnly: true, ready: !report.errors.length, ...report, verificationCommands: args.verificationCommands,
      }) }] };
    }
    validateDelegateOptions(args, action === "run");
    if (action !== "run" && (args.networkAccess || args.extraWriteRoots?.length || args.autoEscalate))
      throw Error("Extended execution requires action=run");
    if (!["run", "compact", "fork", "close"].includes(action)) {
      throw new Error(`subagent_delegate: unsupported action "${action}" (expected run, compact, fork, or close)`);
    }

    const sessionKey = args.sessionKey !== undefined ? validateSessionKey(args.sessionKey) : undefined;
    const explicitThreadId = args.resumeThreadId !== undefined ? validateThreadId(args.resumeThreadId) : undefined;
    const sandbox = args.sandbox ?? "read-only";
    const waitMs = clampWaitMs(args.waitMs, config.defaultWaitMs);
    const rawTimeoutSec = delegateSeconds(args);
    if (typeof rawTimeoutSec !== "number" || !Number.isFinite(rawTimeoutSec) || rawTimeoutSec <= 0) {
      throw new Error(`subagent_delegate: timeoutSec must be a positive number (got ${JSON.stringify(args.timeoutSec)})`);
    }
    const deadlineAt = Date.now() + rawTimeoutSec * 1000;
    const rawIdleSec = args.idleTimeoutSec ?? config.defaultIdleTimeoutSec;
    if (typeof rawIdleSec !== "number" || !Number.isFinite(rawIdleSec) || rawIdleSec < 0) {
      throw new Error(`subagent_delegate: idleTimeoutSec must be a non-negative number (got ${JSON.stringify(args.idleTimeoutSec)})`);
    }
    const idleTimeoutMs = rawIdleSec > 0 ? rawIdleSec * 1000 : undefined;
    const explicitModelPassed = args.model !== undefined;
    if (explicitModelPassed) {
      parseModelRequest(args.model);
    }
    const requestedRoute = args.route === undefined ? undefined : normalizeRoute(args.route);
    const presetForDefault = action === "run" && args.preset !== undefined ? normalizePreset(args.preset) : "default";
    if (args.worktree === true && args.worktreePolicy && args.worktreePolicy !== "required") {
      throw new Error("worktree:true requires worktreePolicy:'required'");
    }
    const useWorktree = args.worktree === true || ["required", "preferred"].includes(args.worktreePolicy);

    if (args.requiredInputs && !args.continueJobId && (!useWorktree || args.worktreePolicy === "preferred"))
      throw Error("requiredInputs requires worktree:true or required isolation");
    if (args.verifyOnly && (!args.continueJobId || !args.strictVerification || args.verificationMode !== "targeted")) {
      throw Error("verifyOnly requires continueJobId and strict targeted test commands");
    }
    const lookup = { sessionKey, threadId: explicitThreadId, cwd: requestedCwd, conversationId };
    const resolveCurrent = () => {
      syncSessionsFromDisk();
      return resolveOwnedSession(lookup);
    };
    let existing = resolveCurrent();
    const reasoningEffort = normalizeReasoningEffort(args.reasoningEffort, taskProfile({
      taskType: action === "run" ? args.taskType : undefined,
      preset: presetForDefault, model: args.model ?? existing?.requestedModel ?? existing?.model, route: args.route,
    }).effort);
    if (explicitThreadId && !existing) {
      throw new Error(`subagent_delegate: resumeThreadId "${explicitThreadId}" has no ownership record for this conversation`);
    }
    requestSignal?.throwIfAborted();
    const worktreesRoot = normalizeCwdKey(resolveWorktreesRoot(config.dataDir));
    const relativeCwd = path.relative(worktreesRoot, normalizeCwdKey(requestedCwd));
    const cwdWorktree = relativeCwd && !isOutsideRelativePath(relativeCwd)
      ? path.join(worktreesRoot, relativeCwd.split(path.sep, 1)[0])
      : null;
    let source;
    if (args.continueJobId !== undefined) {
      if (action !== "run" || sandbox !== "workspace-write" || sessionKey || explicitThreadId || args.persistSession ||
          args.worktreePolicy === "off" || !isSafeArtifactId(args.continueJobId)) {
        throw Error("continueJobId requires an independent workspace-write run without session options");
      }
      source = stateStore.getJob(args.continueJobId);
      if (!source?.worktreePath || !source.originCwd || !source.originRepoRoot || !source.worktreeBase ||
          (args.rescue ? source.status !== "interrupted" || isOwnerAlive(source.ownerPid, source.ownerInstanceId)
            : !source.outputSnapshot || !["failed", "timed_out"].includes(source.status)) ||
          source.kind !== "delegate" || source.sandbox !== "workspace-write" ||
          (!args.rescue && !source.continuationPolicy) ||
          ((!source.executionContract || source.scopeRecovery) && source.continuationPolicy !== continuationPolicy(args)) ||
          normalizeCwdKey(source.originCwd) !== normalizeCwdKey(requestedCwd)) {
        throw Error("Continuation requires a retained failed worktree with matching original cwd, scope and verification settings");
      }
      if (!args.rescue) assertJobConversationScope(source, conversationId);
      if (!args.rescue && args.verifyOnly && (source.scopeRecovery || source.delivery?.missing?.length ||
          !["environment", "test_failed", "verification"].includes(source.failureKind)))
        throw Error("verifyOnly requires retained edits with no outstanding delivery or scope changes");
    }
    const worktreePath = source?.worktreePath ?? existing?.worktreePath ?? cwdWorktree;
    const worktreeLock = worktreePath ? acquireWorktreeLock(worktreePath, `delegate:${action}`) : null;
    let heldByJob = false;
    const retainWorktree = (job) => {
      if (!worktreeLock || !job.done) return;
      heldByJob = true;
      worktreeLock.updateJobId(job.id);
      const release = () => worktreeLock.release();
      void job.done.then(release, release);
    };
    try {
      if (existing?.worktreePath) {
        const current = resolveCurrent();
        if (!current || current.threadId !== existing.threadId || !current.worktreePath ||
            normalizeCwdKey(current.worktreePath) !== normalizeCwdKey(worktreePath)) {
          throw new Error("subagent_delegate: session worktree registration changed; retry the request");
        }
        existing = current;
      }
      if (worktreeLock) assertWorktreeIdle(worktreePath);
      if (source) {
        const latest = worktreeWriters(normalizeCwdKey(worktreePath))[0];
        if (latest?.jobId !== source.jobId || latest.outputSnapshot !== source.outputSnapshot)
          throw Error("Only the latest unchanged worktree writer can be continued");
        if (args.rescue) {
          if (!source.scopePolicy || args.networkAccess || args.extraWriteRoots?.length ||
              source.snapshotSources?.length || stateStore.lastOperation(normalizeCwdKey(worktreePath)) ||
              !["targeted", "auto"].includes(args.verificationMode))
            throw Error("Inspect external effects and original permissions before rescue.");
          await assertManagedWorktreeValid({ ...source, dataDir });
          const checkpoint = await worktreeCheckpoint(worktreePath);
          const changes = await collectFrozenGitDiff(worktreePath, source.worktreeBase);
          if (checkpoint.hasIgnored || checkpoint.overlap.length || checkpoint.headCommit !== source.worktreeBase ||
              !changes?.allChangedFiles?.length || evaluatePathScope(changes.allChangedFiles, source.scopePolicy,
                { repoRoot: worktreePath, cwd: source.cwd, coordinateSpace: "repo" }).length)
            throw Error("Rescue requires retained in-scope edits without unknown inputs, commits or ambiguous changes.");
          source = { ...source, outputSnapshot: checkpoint.fingerprint, rescue: true };
        }
        internalOpts = { ...internalOpts, continuation: source };
      }
      const recheckSession = () => {
        const current = resolveCurrent();
        if (current?.threadId !== existing?.threadId || current?.worktreePath !== existing?.worktreePath ||
            current?.lastUsedAt !== existing?.lastUsedAt) {
          throw new Error("subagent_delegate: session registration changed; retry the request");
        }
      };
      return await executeDelegate(args, {
        action, requestedCwd, sessionKey, explicitThreadId, sandbox, waitMs, deadlineAt, rawTimeoutSec, idleTimeoutMs,
        explicitModelPassed, requestedRoute, reasoningEffort, useWorktree, existing, retainWorktree, recheckSession,
        requestSignal, reportProgress, conversationId, worktreeLocked: Boolean(worktreeLock), internalOpts,
      });
    } finally {
      if (!heldByJob) worktreeLock?.release();
    }
  };

  const executeDelegate = async (args, {
    action, requestedCwd, sessionKey, explicitThreadId, sandbox, waitMs, deadlineAt, rawTimeoutSec, idleTimeoutMs,
    explicitModelPassed, requestedRoute, reasoningEffort, useWorktree, existing, retainWorktree, recheckSession,
    requestSignal, reportProgress, conversationId, worktreeLocked, internalOpts = {},
  }) => {
    const targetThreadId = explicitThreadId ?? existing?.threadId ?? undefined;
    let effectiveCwd = requestedCwd;
    const source = internalOpts.continuation;
    let dataPolicy = combineDataPolicy(args.dataPolicy, existing?.dataPolicy, source?.dataPolicy,
      deniesRelay(policy, requestedCwd) ? "no-relay" : null);
    let resolvedWorktreePath = existing?.worktreePath ?? null;
    if (source) {
      resolvedWorktreePath = await assertManagedWorktreeValid({
        worktreePath: source.worktreePath, originRepoRoot: source.originRepoRoot, dataDir: config.dataDir,
      });
      effectiveCwd = resolveSubdirInWorktree(requestedCwd, source.originRepoRoot, resolvedWorktreePath);
      const checkpoint = await worktreeCheckpoint(resolvedWorktreePath);
      if (checkpoint.fingerprint !== source.outputSnapshot || checkpoint.hasIgnored || checkpoint.overlap.length)
        throw Error("Continuation refused: worktree changed or contains ignored or overlapping edits");
    } else if (existing?.worktreePath) {
      if (action === "close") {
        effectiveCwd = fs.existsSync(existing.worktreePath) ? existing.worktreePath : requestedCwd;
      } else {
        resolvedWorktreePath = await assertManagedWorktreeValid({
          worktreePath: existing.worktreePath,
          originRepoRoot: existing.originRepoRoot,
          dataDir: config.dataDir,
        });
        effectiveCwd = resolveSubdirInWorktree(requestedCwd, existing.originRepoRoot, resolvedWorktreePath);
      }
    } else if (
      action === "run" &&
      existing?.worktreeCleaned &&
      sandbox === "workspace-write" &&
      !useWorktree
    ) {
      throw new Error(
        `subagent_delegate: detached worktree for session "${existing.sessionKey ?? existing.threadId}" was already cleaned up. Pass worktree: true to allocate a new worktree, or start a fresh session to write directly in "${requestedCwd}".`
      );
    }

    // 1. CLOSE action
    if (action === "close") {
      recheckSession();
      if (!targetThreadId) {
        throw new Error("subagent_delegate(close): requires an existing sessionKey or resumeThreadId");
      }
      const lock = acquireSession(stateStore, sessions, { sessionKey: sessionKey ?? existing?.sessionKey, threadId: targetThreadId }, recheckSession);
      try {
        const receipt = await archiveAppServerThread({
          threadId: targetThreadId,
          cwd: fs.existsSync(effectiveCwd) ? effectiveCwd : requestedCwd,
          signal: requestSignal,
          deadlineAt,
          warmPool,
          customArgv: config.customArgv,
          eofGraceMs: config.eofGraceMs,
          disposeGraceMs: config.disposeGraceMs,
          requestTimeoutMs: config.requestTimeoutMs,
        });
        removeSessionAtomic({ threadId: targetThreadId, conversationId });
        const payload = {
          ...receipt,
          ...(sessionKey ? { sessionKey } : {}),
          ...(existing?.worktreePath
            ? {
                worktreePath: existing.worktreePath,
                note: "Detached worktree still exists; call subagent_worktree_cleanup after integrating changes.",
              }
            : {}),
        };
        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        };
      } finally {
        lock.release();
      }
    }

    // 2. FORK action
    if (action === "fork") {
      if (!targetThreadId) {
        throw new Error("subagent_delegate(fork): requires an existing sessionKey or resumeThreadId");
      }
      if (!args.targetSessionKey) {
        throw new Error("subagent_delegate(fork): targetSessionKey is required");
      }
      const targetSessionKey = validateSessionKey(args.targetSessionKey);
      const targetExisting = sessions.resolve({ sessionKey: targetSessionKey });
      if (targetExisting) {
        throw new Error(`subagent_delegate(fork): targetSessionKey "${targetSessionKey}" already exists`);
      }
      const lastTurnId = typeof args.lastTurnId === "string" && args.lastTurnId.trim() ? args.lastTurnId.trim() : undefined;
      const forkRouting = await resolveTaskRouting({
        dataPolicy,
        requestSignal,
        deadlineAt,
        requestedModel: existing?.route === "local" ? existing.model : args.model,
        explicitModelPassed: existing?.route === "local" || explicitModelPassed,
        route: existing?.route === "local" ? "local" : requestedRoute,
        reasoningEffort,
        sandbox,
        kind: "delegate",
        existingSession: existing,
      });
      requestSignal?.throwIfAborted();
      recheckSession();
      if (sessions.resolve({ sessionKey: targetSessionKey })) {
        throw new Error(`subagent_delegate(fork): targetSessionKey "${targetSessionKey}" already exists`);
      }
      executionAccess(policy, requestedCwd, {}, forkRouting.channel);
      const srcLock = acquireSession(stateStore, sessions, { sessionKey: sessionKey ?? existing?.sessionKey, threadId: targetThreadId }, recheckSession);
      let dstLock;
      try {
        dstLock = acquireSession(stateStore, sessions, { sessionKey: targetSessionKey }, () => {
          syncSessionsFromDisk();
          if (sessions.resolve({ sessionKey: targetSessionKey })) throw new Error(`Session ${targetSessionKey} already exists`);
        });
      } catch (err) {
        srcLock.release();
        throw err;
      }
      let localLease;
      try {
        let customArgv = config.customArgv;
        const signal = signalUntilDeadline(requestSignal, deadlineAt);
        const forkEffort = forkRouting.channel === "local" ? normalizeLocalReasoningEffort(args.reasoningEffort) : reasoningEffort;
        if (forkRouting.channel === "local") {
          localLease = await acquireStrataSlot(randomUUID(), `fork:${forkRouting.model}`, signal);
          customArgv = await prepareLocalSessionAction("fork", signal, reportProgress, forkRouting.model);
        }
        const receipt = await forkAppServerThread({
          sourceThreadId: targetThreadId,
          lastTurnId,
          cwd: effectiveCwd,
          sandbox,
          model: forkRouting.model,
          reasoningEffort: forkEffort,
          signal,
          deadlineAt,
          warmPool,
          customArgv,
          eofGraceMs: config.eofGraceMs,
          disposeGraceMs: config.disposeGraceMs,
          requestTimeoutMs: config.requestTimeoutMs,
        });
        upsertSessionAtomic({
          sessionKey: targetSessionKey,
          dataPolicy,
          threadId: receipt.threadId,
          cwd: effectiveCwd,
          model: receipt.model,
          route: forkRouting.channel,
          requestedModel: args.model ?? existing?.requestedModel ?? forkRouting.requestedModel,
          requestedRoute: args.route ?? (explicitModelPassed ? "auto" : existing?.requestedRoute ?? "auto"),
          routeReason: forkRouting.reason,
          sandbox,
          conversationId: conversationId ?? existing?.conversationId ?? null,
          worktreePath: resolvedWorktreePath,
          originRepoRoot: existing?.originRepoRoot ?? null,
          originCwd: existing?.originCwd ?? requestedCwd,
          worktreeBase: existing?.worktreeBase ?? null,
          worktreeCleaned: Boolean(existing?.worktreeCleaned),
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ...receipt,
                  route: forkRouting.channel,
                  routeReason: forkRouting.reason,
                  repoRoot: resolvedWorktreePath ?? existing?.originRepoRoot ?? null,
                  originRepoRoot: existing?.originRepoRoot ?? null,
                  sourceSessionKey: sessionKey ?? existing?.sessionKey ?? null,
                  targetSessionKey,
                },
                null,
                2
              ),
            },
          ],
        };
      } finally {
        localLease?.release();
        dstLock.release();
        srcLock.release();
      }
    }

    // 3. COMPACT action (background-capable)
    if (action === "compact") {
      if (!targetThreadId) {
        throw new Error("subagent_delegate(compact): requires an existing sessionKey or resumeThreadId");
      }
      const initialCompact = await resolveTaskRouting({
        dataPolicy,
        requestSignal,
        deadlineAt,
        requestedModel: existing?.route === "local" ? existing.model : args.model,
        explicitModelPassed: existing?.route === "local" || explicitModelPassed,
        route: existing?.route === "local" ? "local" : requestedRoute,
        reasoningEffort,
        sandbox,
        kind: "compact",
        existingSession: existing,
      });
      requestSignal?.throwIfAborted();
      recheckSession();
      const compactEffort = initialCompact.channel === "local" ? normalizeLocalReasoningEffort(args.reasoningEffort) : reasoningEffort;
      const compactSignal = signalUntilDeadline(requestSignal, deadlineAt);
      const lock = acquireSession(stateStore, sessions, { sessionKey: sessionKey ?? existing?.sessionKey, threadId: targetThreadId }, recheckSession);
      const { job, routing: compactRouting } = await reserveJob(initialCompact, (compact) => createJob({
        kind: "compact",
        dataPolicy,
        scopeSource: internalOpts.scopeSource,
        deadlineAt,
        cwd: effectiveCwd,
        conversationId: conversationId ?? existing?.conversationId ?? null,
        sessionKey: sessionKey ?? existing?.sessionKey ?? null,
        threadId: targetThreadId,
        model: compact.model,
        requestedModel: compact.requestedModel,
        route: compact.channel,
        routeReason: compact.reason,
        routeEstimate: compact.estimate
          ? {
              estimated5hPct: compact.estimate.estimated5hPct,
              estimatedWeeklyPct: compact.estimate.estimatedWeeklyPct,
            }
          : null,
        reasoningEffort: compactEffort,
        sandbox,
        worktreePath: resolvedWorktreePath,
        originRepoRoot: existing?.originRepoRoot ?? null,
        originCwd: existing?.originCwd ?? requestedCwd,
        worktreeBase: existing?.worktreeBase ?? null,
        prompt: "[Compact Session]",
      }), compactSignal).catch((error) => {
        lock.release();
        throw error;
      });

      const runCompact = async () => {
        let localLease;
        try {
          appendTrace(
            job,
            "routing",
            `channel=${compactRouting.channel}, model=${compactRouting.model}, reason=${compactRouting.reason}`
          );
          let customArgv = config.customArgv;
          if (compactRouting.channel === "local") {
            const signal = signalUntilDeadline(job.controller.signal, deadlineAt);
            localLease = await acquireStrataSlot(job.id, `compact:${compactRouting.model}`, signal);
            customArgv = await prepareLocalSessionAction("compact", signal, (message) => notifyProgress(job, message), compactRouting.model);
          }
          executionAccess(policy, requestedCwd, {}, compactRouting.channel);
          const compactAttempt = beginAttempt(job, compactRouting, compactEffort);
          const handle = await startCompactTurn({
            threadId: targetThreadId,
            cwd: effectiveCwd,
            sandbox,
            model: compactRouting.model,
            reasoningEffort: compactEffort,
            deadlineAt,
            idleTimeoutMs,
            signal: job.controller.signal,
            warmPool,
            onDiagnostic: (evt) => recordTelemetry(job, evt),
            customArgv,
            eofGraceMs: config.eofGraceMs,
            disposeGraceMs: config.disposeGraceMs,
            requestTimeoutMs: config.requestTimeoutMs,
          });
          job.activeHandle = handle;
          const res = await handle.result;
          endAttempt(job, compactAttempt, res);
          if (compactRouting.channel === "subscription") {
            quotaCache.invalidate();
            void quotaCache.refreshLive().catch(() => {});
          }
          if (res.ok && res.telemetry) {
            upsertSessionAtomic({
              sessionKey: job.sessionKey,
              threadId: targetThreadId,
              cwd: effectiveCwd,
              model: compactRouting.model,
              dataPolicy,
              route: compactRouting.channel,
              sandbox,
              used: res.telemetry.context_used,
              contextWindow: res.telemetry.context_window,
              conversationId: job.conversationId,
            });
          }
          settleJobOutcome(job, {
            status: jobStatus(res),
            ok: res.ok,
            error: res.errors?.join("; ") || null,
          });
          return {
            isError: !res.ok,
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    ok: res.ok,
                    compacted: res.compacted,
                    status: job.status,
                    repoRoot: job.worktreePath ?? job.originRepoRoot,
                    originRepoRoot: job.originRepoRoot,
                    jobId: job.id,
                    threadId: res.threadId,
                    ...(job.sessionKey ? { sessionKey: job.sessionKey } : {}),
                    turnId: res.turnId ?? null,
                    durationMs: res.durationMs,
                    contextUsed: res.telemetry?.context_used ?? null,
                    contextWindow: res.telemetry?.context_window ?? null,
                    contextUtilizationPct: res.telemetry?.context_utilization_pct ?? null,
                    ...(res.errors?.length > 0 ? { errors: res.errors } : {}),
                  },
                  null,
                  2
                ),
              },
            ],
          };
        } catch (err) {
          const msg = err?.message || String(err);
          settleJobOutcome(job, { status: jobErrorStatus(err, job.controller.signal), ok: false, error: msg });
          return {
            isError: true,
            content: [{ type: "text", text: `Subagent compact ${job.status}: ${msg}` }],
          };
        } finally {
          localLease?.release();
          lock.release();
        }
      };

      const response = respondWithJob(job, runCompact, waitMs, requestSignal, reportProgress);
      retainWorktree(job);
      return response;
    }

    // 4. RUN action (default)
    if (typeof args.prompt !== "string" || !args.prompt.trim()) {
      throw new Error("subagent_delegate: prompt is required when action is 'run'");
    }
    const preset = args.taskType === "critical-review" ? "audit-strict" : normalizePreset(args.preset);
    if (args.strictVerification && sandbox !== "workspace-write") {
      throw new Error("subagent_delegate: strictVerification requires sandbox: 'workspace-write'");
    }
    if (preset === "tdd-hardening" && sandbox !== "workspace-write") {
      throw new Error("subagent_delegate: preset 'tdd-hardening' requires sandbox: 'workspace-write'");
    }
    if (preset === "scout" && sandbox !== "read-only") {
      throw new Error("subagent_delegate: preset 'scout' requires sandbox: 'read-only'");
    }
    const protectUi = sandbox === "workspace-write" && args.protectUi !== false;
    const initialScopePolicy = buildScopePolicy({
      protectUi,
      allowedPaths: args.allowedPaths,
      forbiddenPaths: args.forbiddenPaths,
      allowUiPaths: args.allowUiPaths,
      onViolation: args.onViolation,
    });
    const contractEntries = loadContractFiles(args.contractFiles, requestedCwd, { toolName: "subagent_delegate" });
    let contract = sandbox === "workspace-write" ? executionContract(args, contractEntries) : null;
    if (source) checkExecution(source, contract);
    if (source?.rescue) {
      if (source.route !== "relay") dataPolicy = combineDataPolicy(dataPolicy, "no-relay");
      args = { ...args, strictVerification: true, autoEscalate: false };
      contract = executionContract(args, contractEntries);
    }
    const upstreamArtifacts = loadUpstreamArtifacts(args.upstreamJobIds, conversationId, "subagent_delegate", args.selectedEvidence);
    dataPolicy = combineDataPolicy(dataPolicy, ...upstreamArtifacts.map(a => a.dataPolicy));
    const images = validateLocalImages(args.images, requestedCwd, { toolName: "subagent_delegate" });
    const outputSchema = validateOutputSchema(args.outputSchema, "subagent_delegate");
    const persist = Boolean(args.persistSession) || Boolean(sessionKey) || Boolean(targetThreadId);
    const upstreamChars = upstreamArtifacts.reduce(
      (sum, art) => sum + String(art.finalMessage || "").length + String(art.diffStat || "").length,
      0
    );
    const contractChars = contractEntries.reduce((sum, entry) => sum + entry.content.length, 0) + upstreamChars;

    // Pre-dispatch routing check (local Strata vs Plus subscription vs my-codex relay)
    const inheritLocalSession = existing?.route === "local" && args.route === undefined && !explicitModelPassed;
    const initialRouting = await resolveTaskRouting({
      dataPolicy,
      requestSignal,
      deadlineAt,
      taskType: args.taskType,
      requestedModel: inheritLocalSession ? existing.model : args.model,
      explicitModelPassed: inheritLocalSession || explicitModelPassed,
      route: inheritLocalSession ? "local" : requestedRoute,
      reasoningEffort,
      sandbox,
      preset,
      kind: "delegate",
      promptChars: args.prompt.length,
      contractChars,
      imagesCount: images.length,
      existingSession: existing,
    });
    // Existing detached worktrees are already locked for every session action.
    let lockedWriteRepoKey = null;
    let repoWriteLockHandle = null;
    if (sandbox === "workspace-write" && !worktreeLocked && !useWorktree) {
      const repoRoot = await resolveGitRepoRoot(effectiveCwd);
      requestSignal?.throwIfAborted();
      remainingTimeMs(deadlineAt);
      const repoTarget = repoRoot || effectiveCwd;
      const repoKey = normalizeCwdKey(repoTarget);
      const localHolder = activeWriteRepos.get(repoKey);
      if (localHolder) {
        throw new Error(
          `subagent_delegate: repository "${repoTarget}" already has an active non-worktree workspace-write job (${localHolder.jobId}). Wait for it to finish, or pass worktree: true for isolated parallel writes.`
        );
      }
      const crossLock = stateStore.tryAcquireRepoWriteLock(repoKey, { jobId: "pending", cwd: effectiveCwd });
      if (!crossLock.acquired) {
        throw new Error(
          `subagent_delegate: repository "${repoTarget}" already has an active non-worktree workspace-write job (${crossLock.holder?.jobId ?? "unknown"} on PID ${crossLock.holder?.pid ?? "unknown"}). Wait for it to finish, or pass worktree: true for isolated parallel writes.`
        );
      }
      repoWriteLockHandle = crossLock;
      activeWriteRepos.set(repoKey, { jobId: "pending", cwd: effectiveCwd, startedAt: Date.now() });
      lockedWriteRepoKey = repoKey;
    }

    let lock = null;
    try {
      requestSignal?.throwIfAborted();
      remainingTimeMs(deadlineAt);
      if (persist) {
        recheckSession();
        lock = acquireSession(stateStore, sessions, { sessionKey: sessionKey ?? existing?.sessionKey, threadId: targetThreadId }, recheckSession);
      }
    } catch (err) {
      if (lockedWriteRepoKey) activeWriteRepos.delete(lockedWriteRepoKey);
      repoWriteLockHandle?.release();
      throw err;
    }

    const commitRoutingAndCreateJob = (committedRouting) => {
      const committedEffort =
        committedRouting.channel === "local"
          ? normalizeLocalReasoningEffort(args.reasoningEffort, DEFAULT_LOCAL_REASONING_EFFORT)
          : reasoningEffort;
      const created = createJob({
        deadlineAt,
        scopeSource: internalOpts.scopeSource,
        id: internalOpts.preallocatedJobId ?? null,
        batchId: internalOpts.batchId ?? null,
        controller: internalOpts.externalController ?? null,
        kind: "delegate",
        cwd: effectiveCwd,
        conversationId: conversationId ?? existing?.conversationId ?? null,
        sessionKey: sessionKey ?? existing?.sessionKey ?? null,
        threadId: targetThreadId ?? null,
        model: committedRouting.model,
        dataPolicy,
        requestedModel: committedRouting.requestedModel,
        route: committedRouting.channel,
        routeReason: committedRouting.reason,
        routeEstimate: committedRouting.estimate
          ? {
              estimated5hPct: committedRouting.estimate.estimated5hPct,
              estimatedWeeklyPct: committedRouting.estimate.estimatedWeeklyPct,
            }
          : null,
        reasoningEffort: committedEffort,
        sandbox,
        worktreePath: resolvedWorktreePath,
        originRepoRoot: source?.originRepoRoot ?? existing?.originRepoRoot ?? null,
        originCwd: existing?.originCwd ?? requestedCwd,
        worktreeBase: source?.worktreeBase ?? existing?.worktreeBase ?? null,
        upstreamJobIds: upstreamArtifacts.map((a) => a.jobId),
        prompt: args.prompt,
      });
      created.executionContract = contract;
      created.highRisk = args.highRisk || source?.highRisk;
      created.strictVerification = args.strictVerification === true;
      created.verifyOnly = args.verifyOnly === true;
      if (args.deliverables) created.delivery = { required: args.deliverables, ok: false };
      if (source) created.continuedFrom = source.jobId;
      created.verificationMode = args.verificationMode ?? "auto";
      created.attempts = [];
      return created;
    };
    let job;
    let committedRouting;
    try {
      ({ job, routing: committedRouting } = await reserveJob(initialRouting, commitRoutingAndCreateJob,
        signalUntilDeadline(requestSignal ?? internalOpts.externalController?.signal, deadlineAt)));
    } catch (error) {
      if (lockedWriteRepoKey) activeWriteRepos.delete(lockedWriteRepoKey);
      repoWriteLockHandle?.release();
      lock?.release();
      throw error;
    }
    const finalReasoningEffort = job.reasoningEffort;
    job.preset = preset;
    job.contractLabels = contractEntries.map((c) => `${c.label}@${c.sha256}`);
    job.upstreamLabels = upstreamArtifacts.map((a) => `${a.jobId}@${a.sha256 || "meta"}`);
    if (lockedWriteRepoKey && activeWriteRepos.has(lockedWriteRepoKey)) {
      activeWriteRepos.get(lockedWriteRepoKey).jobId = job.id;
    }
    repoWriteLockHandle?.updateJobId(job.id);

    const runDelegate = async () => {
      let worktreeNote = null;
      let runCwd = effectiveCwd;
      let beforeGitSnapshot = null;
      let newWorktreeLock = null;
      let createdFreshWorktree = false;
      let inputs;
      const releaseInputs = async () => {
        if (!inputs) return;
        const current = inputs;
        inputs = null;
        try { await current.cleanup(); }
        catch (error) {
          job.failureKind = "input_integrity";
          throw error;
        }
      };
      let activeRouting = committedRouting;
      let localSlotLease = null;
      let cache;
      try {
        appendTrace(
          job,
          "routing",
          `channel=${activeRouting.channel}, model=${activeRouting.model}, reason=${activeRouting.reason} — ${activeRouting.reasonDetail}`
        );
        appendTrace(job, "lifecycle", `delegate start: model=${activeRouting.model}, route=${activeRouting.channel}, effort=${finalReasoningEffort}, sandbox=${sandbox}${useWorktree ? ", worktree=true" : ""}`);
        let providerOverrides = [];
        if (activeRouting.channel === "local") {
          const signal = signalUntilDeadline(job.controller.signal, deadlineAt);
          localSlotLease = await acquireStrataSlot(job.id, `delegate:${activeRouting.model}`, signal);
          const health = await ensureStrataReady(signal, (message) => notifyProgress(job, message));
          if (health.autoStarted) appendTrace(job, "lifecycle", `auto-started local Strata Qwen4 in ${health.bootMs ?? 0}ms`);
          providerOverrides = localProviderOverrides(health, activeRouting.model);
        }

        // Optionally create a detached Git worktree for new workspace-write jobs
        if (useWorktree && !job.worktreePath) {
          if (sandbox === "read-only") {
            worktreeNote = "Skipped detached worktree (read-only sandbox).";
            appendTrace(job, "worktree", worktreeNote);
          } else {
            job.controller.signal.throwIfAborted();
            remainingTimeMs(deadlineAt);
            const wt = await createDetachedWorktree({
              cwd: requestedCwd,
              dataDir: config.dataDir,
              worktreeId: job.id,
            });
            if (wt.created) {
              createdFreshWorktree = true;
              newWorktreeLock = acquireWorktreeLock(wt.worktreePath, job.id);
              syncSessionsFromDisk();
              assertWorktreeIdle(wt.worktreePath);
              runCwd = wt.effectiveCwd;
              job.cwd = wt.effectiveCwd;
              job.worktreePath = wt.worktreePath;
              job.repoRoot = wt.worktreePath;
              job.originRepoRoot = wt.originRepoRoot;
              job.originCwd = requestedCwd;
              job.worktreeBase = wt.worktreeBase;
              if (internalOpts.snapshotSources?.length) {
                const composition = planSnapshotComposition(internalOpts.snapshotSources, (id) => stateStore.getJob(id));
                const lockTargets = [...new Map(
                  composition.sources.map((source) => [normalizeCwdKey(source.worktreePath), source.worktreePath])
                ).entries()]
                  .sort(([a], [b]) => a.localeCompare(b))
                  .map(([, wtPath]) => wtPath);
                const sourceLeases = [];
                try {
                  for (const wtPath of lockTargets) {
                    sourceLeases.push(await acquireWorktreeLockWithWait(wtPath, job.id, { signal: job.controller.signal, deadlineAt }));
                    assertWorktreeIdle(wtPath);
                  }
                  const seeded = await seedWorktree({
                    target: wt,
                    sources: composition.sources,
                    steps: composition.steps,
                    dataDir: config.dataDir,
                  });
                  job.seedTree = seeded.seedTree ?? null;
                  job.snapshotSources = [...new Set(internalOpts.snapshotSources.flatMap((source) => [source.jobId, ...(source.snapshotSources ?? [])]))];
                } finally {
                  for (const lease of sourceLeases) lease.release();
                }
              }
              appendTrace(
                job,
                "worktree",
                `created detached worktree at ${wt.worktreePath} (base ${wt.worktreeBase.slice(0, 10)})`
              );
              persistJobState(job, { emitSignal: false });
            } else {
              if (args.worktreePolicy !== "preferred" || internalOpts.snapshotSources?.length) {
                throw new Error(`Required isolation unavailable. ${wt.reason} No direct write was attempted.`);
              }
              worktreeNote = wt.reason;
              appendTrace(job, "worktree", wt.reason);
              if (!worktreeLocked) {
                // Fallback to direct write in requestedCwd: lock at repoRoot granularity so subdirs never collide
                const fallbackRepoRoot = await resolveGitRepoRoot(runCwd);
                const fallbackTarget = fallbackRepoRoot || runCwd;
                const fallbackKey = normalizeCwdKey(fallbackTarget);
                const holder = activeWriteRepos.get(fallbackKey);
                if (holder && holder.jobId !== job.id) {
                  throw new Error(
                    `subagent_delegate: directory "${fallbackTarget}" already has an active non-worktree workspace-write job (${holder.jobId}).`
                  );
                }
                const crossFallback = stateStore.tryAcquireRepoWriteLock(fallbackKey, { jobId: job.id, cwd: runCwd });
                if (!crossFallback.acquired) {
                  throw new Error(
                    `subagent_delegate: directory "${fallbackTarget}" already has an active non-worktree workspace-write job (${crossFallback.holder?.jobId ?? "unknown"}).`
                  );
                }
                repoWriteLockHandle = crossFallback;
                activeWriteRepos.set(fallbackKey, { jobId: job.id, cwd: runCwd, startedAt: Date.now() });
                lockedWriteRepoKey = fallbackKey;
              }
            }
          }
        }

        // Capture pre-turn Git fingerprint snapshot for EVERY workspace-write run (direct AND detached worktree)
        // so Turn 2 in a reused worktree never misattributes or erases Turn 1 edits.
        const isGitWorkspace = sandbox === "workspace-write" ? Boolean(job.worktreePath || (await resolveGitRepoRoot(runCwd))) : false;
        if (sandbox === "workspace-write" && isGitWorkspace) {
          beforeGitSnapshot = await captureGitSnapshot(runCwd);
        }
        if (sandbox === "workspace-write" && !beforeGitSnapshot?.head &&
            (args.deliverables || job.strictVerification || (initialScopePolicy.active && initialScopePolicy.onViolation === "fail"))) {
          throw new Error("Strict verification requires a reliable Git baseline before writing.");
        }

        // Build repo-relative scope policy (handles subdirectory cwd cleanly, including names like `..api`)
        const scopeRepoRoot =
          job.worktreePath || beforeGitSnapshot?.repoRoot || (await resolveGitRepoRoot(runCwd)) || runCwd;
        const cwdRelPrefix =
          scopeRepoRoot && runCwd ? path.relative(scopeRepoRoot, runCwd) : "";
        const effectiveScopePolicy = initialScopePolicy.active
          ? buildScopePolicy({
              protectUi,
              cwd: source?.continuationScope ? undefined : runCwd,
              allowedPaths: source?.continuationScope?.allowedPaths ?? args.allowedPaths,
              forbiddenPaths: source?.continuationScope?.forbiddenPaths ?? args.forbiddenPaths,
              allowUiPaths: args.allowUiPaths,
              onViolation: args.onViolation,
              cwdRelPrefix: cwdRelPrefix && !isOutsideRelativePath(cwdRelPrefix) ? cwdRelPrefix : "",
            })
          : initialScopePolicy;
        if (sandbox === "workspace-write") {
          job.verificationTracker = createVerificationTracker({
            preset, cwd: runCwd, commands: job.strictVerification ? args.verificationCommands : undefined,
          });
        }
        job.scopePolicy = effectiveScopePolicy;
        job.scopeRepoRoot = scopeRepoRoot;
        job.repoRoot = scopeRepoRoot;

        const access = executionAccess(policy, requestedCwd, args, activeRouting.channel);
        if (access && existing?.originRepoRoot && path.relative(existing.originRepoRoot, requestedCwd)) {
          throw Error("Extended access requires the original project cwd");
        }
        if (access) appendTrace(job, "permissions", JSON.stringify(access));
        const escalate = !args.verifyOnly && preset !== "audit-strict" && args.autoEscalate && !persist && !access && !outputSchema &&
          Boolean(nextSolAttempt(activeRouting.channel, activeRouting.model, finalReasoningEffort));
        const instructions = escalate && job.verificationMode === "auto"
          ? args.prompt + "\nFollow Gemini's detailed plan. Test and fix routine failures within scope. If a technical blocker remains before any change, reply with [TECHNICAL_BLOCKER] followed by evidence. For a failing test caused by a code defect, start the final reply with [TEST_REPAIR] and test evidence. Never use either marker for permissions, policy, quota, networking or missing dependencies."
          : args.prompt + (escalate ? "\nIf technically blocked before any change, reply with [TECHNICAL_BLOCKER] and evidence. Never use this marker for permissions, policy, quota, networking or missing dependencies." : "");
        cache = createBuildCache(buildTools(args, runCwd, sandbox), [scopeRepoRoot, job.originRepoRoot, runCwd, requestedCwd]);
        if (cache) {
          if (targetThreadId) await warmPool.evict(targetThreadId);
          appendTrace(job, "cache", "Isolated " + Object.keys(cache.env).join(", "));
        }
        if (source) {
          if ((await worktreeCheckpoint(job.worktreePath)).fingerprint !== source.outputSnapshot)
            throw Error("Worktree changed while preparing continuation");
          appendTrace(job, "worktree", source.rescue
            ? "Rescuing interrupted writer " + source.jobId + " from snapshot " + source.outputSnapshot
            : "Continuing verified snapshot from " + source.jobId);
          if (source.scopeRecovery) {
            if (evaluatePathScope(source.scopeRecovery.files, effectiveScopePolicy).length)
              throw Error("Recovery files are outside the approved scope");
            job.controller.signal.throwIfAborted();
            remainingTimeMs(deadlineAt);
            await restoreScopeRecovery(job.worktreePath, source.scopeRecovery, source.outputSnapshot);
            appendTrace(job, "worktree", "Restored explicitly approved files for fresh verification");
          }
        }
        if (job.worktreePath && sandbox === "workspace-write") {
          const grant = projectGrant(policy, requestedCwd);
          const authorized = grant?.worktreeInputs ?? [];
          try {
            if (authorized.length || args.requiredInputs?.length || job.strictVerification) {
              const rel = path.relative(job.originRepoRoot, requestedCwd);
              const expected = path.resolve(job.worktreePath, rel);
              if (isOutsideRelativePath(rel) || path.relative(expected, fs.realpathSync.native(runCwd)))
                throw Error("Input paths require a matching, non-redirected detached working directory");
            }
            inputs = await prepareInputs({ origin: requestedCwd, target: runCwd, inputs: authorized, verification: args, syncTrackedInputs: args.syncTrackedInputs,
              mode: grant?.worktreeInputMode, sets: grant?.worktreeInputSets, required: args.requiredInputs, signal: signalUntilDeadline(job.controller.signal, deadlineAt) });
          } catch (error) {
            job.failureKind = error.code === "INPUT_INTEGRITY" ? "input_integrity" : "environment";
            throw Error("[Environment preflight] " + error.message);
          }
          job.environment = inputs.report;
          if (source) job.environment.changed = source.environment?.fingerprint !== job.environment.fingerprint;
          persistJobState(job, { required: true });
          if (authorized.length || args.requiredInputs || job.environment.warnings.length) {
            appendTrace(job, "environment", JSON.stringify(job.environment));
            worktreeNote = ["Preflight: " + job.environment.files + " temporary files, " + job.environment.tracked.filter(f => f.synced).length + " tracked overlays", ...job.environment.warnings].join(". ");
          }
        }
        const deliveryReminder = sandbox === "workspace-write" && !args.deliverables && !outputSchema
          ? "Before reporting success, check all requested features, files and tests. If any are missing, start a line with [UNDELIVERED] and explain.\n"
          : "";
        const inputNote = job.environment?.files || job.environment?.tracked?.length ? "Temporary inputs and these tracked files are read-only: " + JSON.stringify(job.environment.tracked.map(f => f.name)) + ". Never edit, stage or commit them.\n" : "";
        const dissent = sandbox === "workspace-write" && !args.verifyOnly && !outputSchema
          ? "Keep the user's requirements and public contracts. Equivalent internal changes are allowed in scope. If a reproducible counterexample requires a new contract, permission or data change, pause and start your reply with [PLAN_OBJECTION], trigger, impact and minimal alternative.\n" : "";
        const effectivePrompt = composeGuardedPrompt(inputNote + deliveryReminder + dissent + (args.verifyOnly
          ? "Verification only. Inspect the retained changes and run all targeted tests. Do not edit files or commit. Report failures without repair.\n"
          : source
          ? "Continue the partial edits already on disk. Inspect the diff before editing, avoid repeating side effects and run fresh verification.\n"
          : "") + instructions, {
          contractEntries,
          scopePolicy: effectiveScopePolicy,
          scoutStep: job.stepId,
          auditContext: args.auditContext,
          preset,
          sandbox,
          upstreamArtifacts,
        });

        job.controller.signal.throwIfAborted();
        remainingTimeMs(deadlineAt);
        if (activeRouting.channel !== "local") attachNetwork(job, deadlineAt, graceSeconds(args) * 1000);
        const getDeadline = graceSeconds(args) > 0 ? job.network?.deadline : undefined;
        let spent = 0;
        const sent = new Set();
        const attempt = async (prompt, effort, prepared) => {
          job.controller.signal.throwIfAborted();
          remainingTimeMs(deadlineAt);
          executionAccess(policy, requestedCwd, args, activeRouting.channel);
          if (existing?.originRepoRoot) executionAccess(policy, existing.originRepoRoot, {}, activeRouting.channel);
          const tracker = prepared ?? beginAttempt(job, activeRouting, effort, spent);
          const { sample, hold: reservation } = tracker;
          job.verificationTracker?.startAttempt();
          let stopReminders;
          try {
            const handle = await startAppServerTurn({
              access: cache ? { networkAccess: access?.networkAccess ?? false, roots: [...(access?.roots ?? []), cache.root] } : access,
              cacheEnv: cache?.env,
              prompt: prompt + deliveryInstructions(args.deliverables) + verificationInstructions(args) +
                (cache ? "\nUse the supplied cache environment (" + Object.keys(cache.env).join(", ") + "). Do not create substitute caches in the project." : ""),
              images,
              outputSchema,
              cwd: runCwd,
              sandbox,
              model: activeRouting.model,
              reasoningEffort: effort,
              ephemeral: !persist,
              resumeThreadId: targetThreadId,
              deadlineAt,
              getDeadline,
              idleTimeoutMs,
              signal: job.controller.signal,
              warmPool: cache ? undefined : warmPool,
              onThreadKnown: (knownId) => {
                job.threadId = knownId;
                lock?.bindThread(knownId);
              },
              onDiagnostic: (evt) => {
                recordTelemetry(job, evt);
                if (reservation && evt.type === "tokenUsage" &&
                    estimateMagpieCostUsd(activeRouting.model, evt.usage) >= reservation.limit) {
                  job.controller.abort(new Error("Relay task budget reached"));
                }
              },
              customArgv: providerOverrides.length && config.customArgv ? localAppServerArgv(providerOverrides) : config.customArgv,
              extraConfigOverrides: providerOverrides,
              providerChannel: activeRouting.channel,
              eofGraceMs: config.eofGraceMs,
              disposeGraceMs: config.disposeGraceMs,
              requestTimeoutMs: config.requestTimeoutMs,
            });
            job.activeHandle = handle;
            if (args.budgetReminders ?? (rawTimeoutSec >= 300)) {
              stopReminders = scheduleReminders({
                deadlineAt, getDeadline, budgetMs: rawTimeoutSec * 1000, signal: job.controller.signal, sent,
                steer: text => handle.steer(text, [], { signal: job.controller.signal }),
                log: message => appendTrace(job, "budget", message),
              });
            }
            const result = await handle.result;
            spent += endAttempt(job, tracker, result);
            job.controller.signal.throwIfAborted();
            return result;
          } catch (error) {
            sample.status = jobErrorStatus(error, job.controller.signal);
            throw error;
          } finally {
            stopReminders?.();
            job.network?.close(sample.status === "completed");
            deadlineAt = getDeadline?.() ?? deadlineAt;
            sample.end ??= Date.now();
            sample.usage ??= job.tokenUsage ?? null;
            job.activeHandle = null;
          }
        };
        let res = await attempt(effectivePrompt, finalReasoningEffort);

        // Post-turn quota cache refresh & smart mid-turn rate-limit failover to my-codex relay
        if (activeRouting.channel === "subscription") {
          quotaCache.invalidate();
          if (
            !res.ok &&
            isUsageLimitFailure(res) &&
            activeRouting.requestedRoute !== "subscription" &&
            activeRouting.fallbackRelayModel &&
            Date.now() < deadlineAt &&
            !job.controller.signal.aborted
          ) {
            void quotaCache.refreshLive().catch(() => null);
            let canAutoFailover = sandbox === "read-only";
            if (sandbox === "workspace-write" && !job.hasFileChanges) {
              if (isGitWorkspace && beforeGitSnapshot?.head) {
                const preFailoverGit = await collectFrozenGitDiff(runCwd, job.worktreeBase, {
                  beforeSnapshot: beforeGitSnapshot,
                });
                const changedCount =
                  preFailoverGit?.allChangedFiles?.length ?? preFailoverGit?.changedFiles?.length ?? 0;
                canAutoFailover = Boolean(preFailoverGit) && preFailoverGit.headBefore === preFailoverGit.headAfter && changedCount === 0;
              }
            }
            if (canAutoFailover && !access && !deniesRelay(policy, requestedCwd)) {
              job.controller.signal.throwIfAborted();
              remainingTimeMs(deadlineAt);
              const failedOfficialModel = activeRouting.model;
              const failoverModel = activeRouting.fallbackRelayModel;
              activeRouting = {
                ...activeRouting,
                channel: "relay",
                model: failoverModel,
                failoverFrom: failedOfficialModel,
                reason: "runtime_usage_limit_failover",
                reasonDetail: `Official Plus subscription (${failedOfficialModel}) hit usage limit; auto-retried once on ${failoverModel}.`,
              };
              job.model = failoverModel;
              job.route = "relay";
              job.routeReason = activeRouting.reason;
              job.routeEstimate = null;
              persistJobState(job);
              appendTrace(
                job,
                "routing",
                `usage limit hit on ${failedOfficialModel} with 0 file mutations; auto-retrying on relay ${failoverModel}`
              );
              res = await attempt(effectivePrompt, finalReasoningEffort);
            } else {
              const skipNote =
                "Plus usage limit reached. Relay retry requires a verified unchanged workspace, no extended access and relay permission. Quota cache refreshed.";
              appendTrace(job, "routing", skipNote);
              res = {
                ...res,
                errors: [...(res.errors ?? []), skipNote],
              };
            }
          } else {
            void captureMeasuredQuotaUsage(job, activeRouting.quota);
          }
        }

        if (res.failure?.sandboxFailure) {
          job.failureKind = "sandbox";
        } else if (/^\[PLAN_OBJECTION\]/.test(res.finalMessage?.trimStart() ?? "")) {
          job.controllerReviewable = res.ok === true && createdFreshWorktree && !persist &&
            !job.strictVerification && !job.snapshotSources?.length && effectiveScopePolicy.active &&
            effectiveScopePolicy.onViolation === "fail" && !!args.allowedPaths?.length && !!args.deliverables?.length;
          job.failureKind = "decision_required";
          res = { ...res, ok: false, exitCode: 2, errors: [...(res.errors ?? []),
            "Controller decision required. Review the counterexample before resuming dependent tasks."] };
          appendTrace(job, "decision", "Plan objection. Review the original evidence.");
        }
        // A clean blocker and a scoped repair share one attempt and the original channel.
        let escalationRefusal;
        const blocked = () => /^\[(?:TECHNICAL_BLOCKER|NEEDS_ASTRA)\]/.test(res.finalMessage || "");
        const repairRequested = () => /^\[TEST_REPAIR\]/.test(res.finalMessage || "");
        const repair = repairRequested() && !job.environmentFailure && job.strictVerification && createdFreshWorktree && job.worktreePath &&
          job.verificationTracker?.snapshot().lastTestPassed === false && !job.scopeViolations.length;
        if (escalate && res.ok && (blocked() || repair) && !job.controller.signal.aborted && Date.now() < deadlineAt) {
          const snapshot = sandbox === "workspace-write" && beforeGitSnapshot?.head
            ? await collectFrozenGitDiff(runCwd, job.worktreeBase, { beforeSnapshot: beforeGitSnapshot }) : null;
          const changes = snapshot?.allChangedFiles ?? snapshot?.changedFiles;
          const stable = changes && snapshot.headBefore === snapshot.headAfter;
          const safe = repair
            ? stable && !evaluatePathScope(changes, effectiveScopePolicy, {
                repoRoot: snapshot.repoRoot, cwd: runCwd, coordinateSpace: "repo",
              }).length
            : sandbox === "read-only" || (stable && !job.hasFileChanges && changes.length === 0);
          const next = nextSolAttempt(activeRouting.channel, activeRouting.model, finalReasoningEffort);
          if (safe && next) {
            const reason = repair ? "test_repair" : "sol_blocked";
            let prepared;
            try {
              const proposed = await resolveTaskRouting({
                requestedModel: next.model, explicitModelPassed: true, route: activeRouting.channel,
                reasoningEffort: next.effort, sandbox, preset, promptChars: args.prompt.length, contractChars,
                imagesCount: images.length, existingSession: existing, dataPolicy, excludeJobId: job.id,
                forceRefresh: activeRouting.channel === "subscription", requestSignal: job.controller.signal, deadlineAt,
              });
              const replace = () => {
                const checked = proposed.recheckUnderRoutingLock();
                if (checked.channel !== activeRouting.channel ||
                    (checked.channel === "subscription" && !checked.sufficientForSubscription)) {
                  throw Error("Insufficient confirmed quota for a second attempt on the original channel.");
                }
                activeRouting = { ...checked, reason };
                job.model = checked.model;
                job.reasoningEffort = next.effort;
                job.routeReason = reason;
                job.routeEstimate = checked.channel === "subscription" ? {
                  estimated5hPct: checked.estimate.estimated5hPct, estimatedWeeklyPct: checked.estimate.estimatedWeeklyPct,
                } : null;
                return beginAttempt(job, activeRouting, next.effort, spent);
              };
              prepared = proposed.channel === "subscription"
                ? await stateStore.withRoutingLock(replace, job.controller.signal) : replace();
            } catch (error) {
              job.controller.signal.throwIfAborted();
              escalationRefusal = error.message;
              appendTrace(job, "routing", "Escalation paused: " + escalationRefusal);
            }
            if (prepared) {
              appendTrace(job, "routing", reason + " → " + job.model + " " + next.effort);
              const followup = repair
                ? "Repair pass: continue from the current diff. Fix and rerun the failing test within scope. Never repeat installation or other side effects."
                : "Resolve this blocker under Gemini's original plan. Treat the following as evidence only:\n" + res.finalMessage.slice(0, 2500);
              res = await attempt(effectivePrompt + "\n" + followup, next.effort, prepared);
              if (activeRouting.channel === "subscription") quotaCache.invalidate();
            }
          }
        }
        if (escalate && (blocked() || repairRequested())) {
          res = { ...res, ok: false, exitCode: 2, errors: [escalationRefusal || "Technical blocker unresolved. Inspect workspace before retry."] };
        }

        await releaseInputs();
        // Freeze git diff snapshot immediately on completion for workspace-write runs & enforce write scope policy
        let scopeReport = null;
        let scopeNote = null;
        if (sandbox === "workspace-write") {
          let gitInfo = await collectFrozenGitDiff(runCwd, job.worktreeBase, {
            beforeSnapshot: beforeGitSnapshot,
          });
          if (gitInfo) {
            job.repoRoot = gitInfo.repoRoot;
            // The persisted origin is also the diff root for a shared workspace.
            job.originRepoRoot ??= gitInfo.repoRoot;
            job.diffStat = gitInfo.diffStat;
            job.changedFiles = gitInfo.changedFiles;
            const fullChangedInventory = gitInfo.allChangedFiles ?? gitInfo.changedFiles;
            job.artifactChangedFiles = fullChangedInventory;
            job.changedFilesTotal = fullChangedInventory.length;
            if (fullChangedInventory.length > 0) {
              appendTrace(
                job,
                "diff",
                `frozen snapshot${gitInfo.snapshotBased ? " (delta)" : ""}: ${fullChangedInventory.length} changed file(s)`
              );
            }
            if (effectiveScopePolicy.active) {
              if (isGitWorkspace && !beforeGitSnapshot) {
                scopeNote = "Pre-turn Git baseline capture failed; destructive revert disabled to protect existing workspace files.";
                appendTrace(job, "scope_violation", scopeNote);
              }
              let violations = evaluatePathScope(fullChangedInventory, effectiveScopePolicy, {
                repoRoot: gitInfo.repoRoot,
                cwd: runCwd,
                coordinateSpace: "repo",
              });
              if (violations.length > 0) {
                const detected = violations.slice();
                let schemas = 0;
                appendTrace(
                  job,
                  "scope_violation",
                  `post-turn scope violation (${effectiveScopePolicy.onViolation}, total=${violations.length}): ${violations.slice(0, 20).map((v) => v.path).join(", ")}`
                );
                let revertResult = { reverted: [], skipped: [] };
                const shouldRevertInWorktree =
                  (effectiveScopePolicy.onViolation === "revert" || effectiveScopePolicy.onViolation === "fail") &&
                  Boolean(job.worktreePath);
                if (shouldRevertInWorktree) {
                  if (!persist && createdFreshWorktree && effectiveScopePolicy.onViolation === "fail") {
                    try {
                      job.scopeRecovery = await prepareScopeRecovery(job, violations, beforeGitSnapshot, gitInfo,
                        runCwd, args.allowedPaths, config.dataDir);
                    } catch (err) {
                      appendTrace(job, "scope_violation", "Recovery unavailable: " + err.message);
                    }
                  }
                  revertResult = await revertScopedViolations({
                    repoRoot: gitInfo.repoRoot,
                    violations,
                    worktreeBase: job.worktreeBase,
                    beforeSnapshot: beforeGitSnapshot,
                    dataDir: config.dataDir,
                    allowSharedWorkspaceRevert: false,
                  });
                  if (revertResult.reverted.length > 0) {
                    appendTrace(
                      job,
                      "scope_violation",
                      `reverted ${revertResult.reverted.length} file(s): ${revertResult.reverted.slice(0, 20).map((r) => r.path).join(", ")}`
                    );
                  }
                  if (revertResult.skipped.length > 0) {
                    appendTrace(
                      job,
                      "scope_violation",
                      `unreverted ${revertResult.skipped.length} file(s): ${revertResult.skipped.slice(0, 20).map((s) => `${s.path} (${s.reason})`).join(", ")}`
                    );
                  }
                  // Refresh frozen diff after any revert attempt (including partial unstage/restore)
                  const refreshed = await collectFrozenGitDiff(runCwd, job.worktreeBase, {
                    beforeSnapshot: beforeGitSnapshot,
                  });
                  if (!refreshed?.snapshotBased) {
                    scopeNote = "Could not verify the worktree after recovery.";
                  } else {
                    const remaining = refreshed.allChangedFiles;
                    const restored = restoredSchemas({
                      violations, reverted: revertResult.reverted, remaining, before: beforeGitSnapshot,
                      cargoObserved: (job.cargoSucceeded || (job.cargoFailed && job.strictVerification &&
                        !job.verificationTracker?.snapshot().lastTestPassed)) && !["static", "deferred"].includes(job.verificationMode),
                      edits: job.midTurnScopeViolations,
                    });
                    schemas = restored.size;
                    if (schemas) {
                      appendTrace(job, "build", (job.cargoSucceeded ? "Restored and verified: " : "Restored after failed Cargo; tests still required: ") + [...restored].join(", "));
                      violations = violations.filter(v => !restored.has(v.path));
                    }
                    const known = new Set(violations.map(v => v.path));
                    for (const v of evaluatePathScope(remaining, effectiveScopePolicy, {
                      repoRoot: refreshed.repoRoot, cwd: runCwd, coordinateSpace: "repo",
                    })) {
                      if (!known.has(v.path)) violations.push(v);
                    }
                    gitInfo = refreshed;
                    job.diffStat = refreshed.diffStat;
                    job.changedFiles = refreshed.changedFiles;
                    job.artifactChangedFiles = refreshed.allChangedFiles ?? refreshed.changedFiles;
                    job.changedFilesTotal = refreshed.allChangedFiles?.length ?? refreshed.changedFiles.length;
                  }
                } else if (effectiveScopePolicy.onViolation === "revert" || effectiveScopePolicy.onViolation === "fail") {
                  revertResult.skipped = violations.map(({ path }) => ({ path, reason: "skippedSharedWorkspace" }));
                }
                job.scopeViolations = violations;
                if (job.scopeRecovery && (scopeNote || revertResult.skipped.length ||
                    violations.length !== job.scopeRecovery.files.length ||
                    !job.scopeRecovery.files.every(file => violations.some(v => v.path === file) &&
                      revertResult.reverted.some(v => v.path === file) &&
                      !gitInfo.allChangedFiles.some(v => v.path === file || v.oldPath === file)))) {
                  job.scopeRecovery = null;
                }
                job.scopeAudit = { detected, ...revertResult, schemas };
                scopeReport = {
                  schemas,
                  action: effectiveScopePolicy.onViolation,
                  violations,
                  reverted: revertResult.reverted,
                  skipped: revertResult.skipped,
                };
                if (violations.length && effectiveScopePolicy.onViolation === "fail") {
                  const failMsg = `Scope violation gate (onViolation="fail") triggered on ${violations.length} out-of-scope file(s): ${scopeSample(violations, v => v.path)}`;
                  res = {
                    ...res,
                    ok: false,
                    exitCode: res.exitCode === 0 ? 2 : res.exitCode,
                    errors: [...(res.errors ?? []), failMsg],
                  };
                }
              }
            }
          } else if (effectiveScopePolicy.active || job.strictVerification) {
            scopeNote = isGitWorkspace
              ? "Git diff collection failed after turn completion; post-turn write-scope enforcement could not be verified."
              : "Skipped post-turn diff scope audit (cwd is not a Git repository).";
            appendTrace(job, "scope_violation", scopeNote);
            if (effectiveScopePolicy.onViolation === "fail") {
              res = {
                ...res,
                ok: false,
                exitCode: res.exitCode === 0 ? 2 : res.exitCode,
                errors: [...(res.errors ?? []), `Scope violation gate (onViolation="fail"): ${scopeNote}`],
              };
            }
          }

          const omission = declaredOmission(args.prompt, res.finalMessage || "");
          if (args.deliverables || omission) {
            const combined = args.deliverables && source
              ? await collectFrozenGitDiff(runCwd, job.worktreeBase) : gitInfo;
            const missing = args.deliverables ? await missingDeliverables(args.deliverables, beforeGitSnapshot,
              combined?.allChangedFiles, source?.worktreeBase) : [];
            job.delivery = { required: args.deliverables ?? [], missing, omission, ok: !omission && !missing.length };
            if (!job.delivery.ok) {
              const reason = [omission, missing.length ? "Missing change evidence: " + JSON.stringify(missing) : null]
                .filter(Boolean).join(". ");
              appendTrace(job, "delivery", reason);
              res = { ...res, ok: false, exitCode: res.exitCode || 2, errors: [...(res.errors ?? []), "[Incomplete delivery] " + reason] };
            }
          }

          // Auto-clean freshly created empty detached worktree if an ephemeral turn failed or was cancelled with 0 changes
          if (!persist && createdFreshWorktree && !res.ok && !job.scopeRecovery && job.worktreePath && job.originRepoRoot) {
            const changedTotal = gitInfo?.allChangedFiles?.length ?? gitInfo?.changedFiles?.length ?? 0;
            if (gitInfo && changedTotal === 0 && gitInfo.headAfter === job.worktreeBase) {
              const cleaned = await removeDetachedWorktree({
                originRepoRoot: job.originRepoRoot,
                worktreePath: job.worktreePath,
                dataDir: config.dataDir,
                force: false,
              }).catch(() => null);
              if (cleaned?.removed) {
                appendTrace(job, "worktree", `auto-cleaned empty worktree ${job.worktreePath} after failed ephemeral turn`);
                job.worktreePath = null;
                worktreeNote = "Auto-cleaned empty detached worktree after unsuccessful ephemeral turn.";
              }
            }
          }
        }

        const verificationSignal = job.verificationTracker ? job.verificationTracker.snapshot() : null;
        job.verificationSignal = verificationSignal;
        if (job.controllerReviewable && (scopeNote || job.scopeViolations.length || job.delivery?.missing?.length ||
            !job.delivery?.required?.length || job.scopeRecovery)) job.controllerReviewable = false;
        const verified = verificationPassed(job);
        if (job.worktreePath && sandbox === "workspace-write") {
          const checkpoint = await worktreeCheckpoint(job.worktreePath);
          job.outputSnapshot = checkpoint.fingerprint;
          if (args.verifyOnly && (job.hasFileChanges || checkpoint.fingerprint !== source.outputSnapshot || checkpoint.hasIgnored ||
              checkpoint.overlap.length || !verified)) {
            job.failureKind = job.hasFileChanges || checkpoint.fingerprint !== source.outputSnapshot || checkpoint.hasIgnored
              ? "snapshot_changed" : job.environmentFailure ? "environment" : verificationSignal?.lastTestPassed === false ? "test_failed" : "verification";
            res = { ...res, ok: false, exitCode: 2, errors: [...(res.errors ?? []),
              "verifyOnly requires unchanged edits and fresh success for every targeted test."] };
          }
          if (job.failureKind !== "snapshot_changed" && !persist && !job.snapshotSources?.length && (!job.scopeViolations.length || job.scopeRecovery) && !scopeNote &&
              !checkpoint.hasIgnored && !checkpoint.overlap.length && (job.scopeRecovery || checkpoint.dirty || checkpoint.headCommit !== job.worktreeBase) &&
              (createdFreshWorktree || source) && (!res.ok || (job.strictVerification && !verified))) {
            const extra = job.scopeRecovery?.extra ?? [];
            job.continuationPolicy = continuationPolicy(extra.length ? { ...args, allowedPaths: [...args.allowedPaths, ...extra] } : args);
            job.continuationScope = {
              allowedPaths: [...effectiveScopePolicy.rawAllowed, ...extra],
              forbiddenPaths: effectiveScopePolicy.rawForbidden,
            };
          }
        }
        if (job.strictVerification && (!verified ||
            job.scopeViolations.length || scopeNote)) {
          res = { ...res, ok: false, exitCode: 2, errors: [...(res.errors ?? []), job.scopeViolations.length || scopeNote ? "Strict verification failed: unresolved scope violation or unavailable scope evidence." : "Strict verification failed: missing successful test evidence."] };
        }
        if (!res.ok && sandbox === "workspace-write") {
          job.failureKind ??= job.scopeViolations.length || scopeNote ? "scope" :
            job.delivery?.missing?.length ? "delivery" :
            job.environmentFailure ? "environment" :
            verificationSignal?.lastTestPassed === false ? "test_failed" :
            job.delivery?.omission ? "delivery" : job.strictVerification && !verified ? "verification" : "execution";
          appendTrace(job, "failure", job.failureKind);
        }
        const estimatedCostUsd =
          activeRouting.channel === "subscription" || activeRouting.channel === "local"
            ? 0
            : job.attempts.some(a => a.route === "relay" && a.estimatedCostUsd == null)
              ? null : activeRouting.channel === "relay" ? spent : estimateMagpieCostUsd(res.model, res.usage);
        job.estimatedCostUsd = estimatedCostUsd;

        if (res.threadId && persist) {
          upsertSessionAtomic({
            sessionKey: job.sessionKey,
            threadId: res.threadId,
            cwd: runCwd,
            model: res.model,
            route: activeRouting.channel,
            dataPolicy,
            requestedModel: args.model ?? existing?.requestedModel ?? initialRouting.requestedModel,
            requestedRoute: args.route ?? (explicitModelPassed ? "auto" : existing?.requestedRoute ?? "auto"),
            routeReason: activeRouting.reason,
            sandbox: res.sandbox,
            used: res.telemetry?.context_used ?? null,
            contextWindow: res.telemetry?.context_window ?? null,
            conversationId: job.conversationId,
            worktreePath: job.worktreePath,
            originRepoRoot: job.originRepoRoot,
            originCwd: job.originCwd,
            worktreeBase: job.worktreeBase,
            worktreeCleaned: job.worktreePath ? false : Boolean(existing?.worktreeCleaned),
          });
        }

        saveHandoff(job, {
          jobId: job.id,
          conversationId: job.conversationId,
          kind: "delegate",
          model: res.model,
          route: activeRouting.channel,
          cwd: runCwd,
          worktreePath: job.worktreePath,
          worktreeBase: job.worktreeBase,
          diffStat: job.diffStat,
          changedFiles: job.artifactChangedFiles ?? job.changedFiles,
          finalMessage: res.finalMessage || "",
          usableAsInput: res.ok,
          changedFilesTotal: job.changedFilesTotal,
          verificationSignal,
          scopeViolationsTotal: job.scopeViolations?.length ?? 0,
        });
        job.artifactChangedFiles = null;

        const formattedResult = formatCompletedTurnResult(res, {
          jobId: job.id,
          sessionKey: job.sessionKey,
          worktreePath: job.worktreePath,
          worktreeNote,
          diffStat: job.diffStat,
          estimatedCostUsd,
          routing: activeRouting,
          contractLabels: job.contractLabels,
          upstreamLabels: job.upstreamLabels,
          preset,
          scopeReport,
          scopeNote,
          verificationSignal,
        });

        if (job.failureKind) formattedResult.content[0].text += "\n[Failure: " + job.failureKind + "]";
        if (job.continuationPolicy && !res.aborted) {
          const resume = recoveryRequest(job);
          if (job.failureKind === "environment") formattedResult.content[0].text +=
            "\nRepair missing dependencies and host worktreeInputs first. Keep the edits and review the diff before retrying.";
          if (resume) formattedResult.content[0].text += "\n[Recovery " + recoveryAction(job) + "] " + JSON.stringify(resume);
          formattedResult.content[0].text += "\n[Retained worktree] Inspect before cleanup. To continue, use subagent_delegate with continueJobId=" + job.id +
            (job.scopeRecovery
              ? "\n[Scope recovery] Changes rolled back. Only if authorized, append exactly these files in order to original allowedPaths: " +
                JSON.stringify(job.scopeRecovery.extra) + ". Keep all other settings and cwd unchanged. Inspect restored edits and rerun verification."
              : " and the same original cwd, scope and verification settings.");
        }
        settleJobOutcome(job, {
          status: jobStatus(res),
          ok: res.ok,
          error: res.ok ? null : res.errors?.join("; ") || res.stopReason || "failed",
          resultPayload: formattedResult,
        });

        return formattedResult;
      } catch (err) {
        let msg = err?.message || String(err);
        try { await releaseInputs(); } catch (cleanupError) { msg += " " + cleanupError.message; }
        if (job.failureKind === "environment" && job.worktreePath && !job.attempts.length) {
          const checkpoint = await worktreeCheckpoint(job.worktreePath).catch(() => null);
          if (source && !source.scopeRecovery && checkpoint?.fingerprint === source.outputSnapshot && !checkpoint.hasIgnored) {
            job.outputSnapshot = source.outputSnapshot;
            job.continuationPolicy = source.continuationPolicy;
            job.continuationScope = source.continuationScope;
            job.delivery = source.delivery;
            msg += " Retained unchanged edits. Retry with continueJobId=" + job.id;
            const resume = recoveryRequest(job);
            if (resume) msg += "\n[Recovery " + recoveryAction(job) + "] " + JSON.stringify(resume);
          } else if (createdFreshWorktree && checkpoint && !checkpoint.dirty && !checkpoint.hasIgnored && checkpoint.headCommit === job.worktreeBase) {
            const cleaned = await removeDetachedWorktree({ originRepoRoot: job.originRepoRoot,
              worktreePath: job.worktreePath, dataDir: config.dataDir, force: false }).catch(() => null);
            if (cleaned?.removed) job.worktreePath = null;
          }
        }
        if (job.failureKind) {
          appendTrace(job, "failure", job.failureKind);
          msg += " [Failure: " + job.failureKind + "]";
        }
        if (job.worktreePath) msg += " Inspect retained worktree for job " + job.id;
        const errorResult = { isError: true, content: [{ type: "text", text: "Subagent Hub error: " + msg }] };
        settleJobOutcome(job, {
          status: jobErrorStatus(err, job.controller.signal), ok: false, error: msg, resultPayload: errorResult,
        });
        return errorResult;
      } finally {
        localSlotLease?.release();
        newWorktreeLock?.release();
        if (lockedWriteRepoKey) activeWriteRepos.delete(lockedWriteRepoKey);
        repoWriteLockHandle?.release();
        lock?.release();
        if (cache) await cache.cleanup().catch(err => console.error("Hub temporary cache cleanup failed:", err.message));
      }
    };

    const response = respondWithJob(job, runDelegate, waitMs, requestSignal, reportProgress, {
      returnJobHandleOnly: internalOpts.returnJobHandleOnly === true,
    });
    retainWorktree(job);
    return response;
  };

  const handleWaitSingle = async (jobId, { cancel, steer, images, waitMs }, requestSignal, reportProgress, conversationId) => {
    const job = jobs.get(jobId);
    if (!job) {
      const persistedJob = stateStore.getJob(jobId);
      if (persistedJob) {
        assertJobConversationScope(persistedJob, conversationId);
        // Cross-process running job owned by another live server instance
        if (
          persistedJob.status === "running" &&
          persistedJob.ownerInstanceId !== SERVER_INSTANCE_ID &&
          isOwnerAlive(persistedJob.ownerPid, persistedJob.ownerInstanceId)
        ) {
          if (cancel) {
            const { reqId } = stateStore.enqueueControlRequest({
              action: "cancel_job",
              payload: { jobId },
              targetPid: persistedJob.ownerPid,
              targetInstanceId: persistedJob.ownerInstanceId,
            });
            const cancelDeadline = Date.now() + 3_500;
            while (Date.now() < cancelDeadline) {
              const ack = stateStore.readControlAck(reqId);
              if (ack) {
                return {
                  isError: !ack.ok,
                  content: [{ type: "text", text: JSON.stringify({ status: ack.status ?? "cancelled", jobId }, null, 2) }],
                };
              }
              await delay(60, requestSignal);
            }
            return {
              content: [{ type: "text", text: JSON.stringify({ status: "cancelling", jobId }, null, 2) }],
            };
          }
          if (steer !== undefined) {
            throw new Error(`subagent_wait: mid-turn steer must be called on the MCP server instance owning job ${jobId}`);
          }
          const pollDeadline = Date.now() + waitMs;
          while (Date.now() < pollDeadline) {
            await delay(Math.min(150, Math.max(20, pollDeadline - Date.now())), requestSignal);
            const latest = stateStore.getJob(jobId);
            if (!latest || latest.status !== "running" || !isOwnerAlive(latest.ownerPid, latest.ownerInstanceId)) {
              break;
            }
          }
        }

        const refreshedJob = stateStore.getJob(jobId) ?? persistedJob;
        if (refreshedJob.status === "running" && isOwnerAlive(refreshedJob.ownerPid, refreshedJob.ownerInstanceId)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    status: "running",
                    jobId,
                    kind: refreshedJob.kind,
                    model: refreshedJob.model,
                    route: refreshedJob.route,
                    sandbox: refreshedJob.sandbox,
                    cwd: refreshedJob.cwd,
                    message: waitHint(refreshedJob.sandbox === "workspace-write", refreshedJob.preset === "scout"),
                    waitCommand: buildWaitCommand(config.dataDir, jobId, waitBudgetSec([refreshedJob])),
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }
        if (cancel) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    status: "already_settled",
                    actualStatus: refreshedJob.status,
                    jobId,
                    message:
                      "Job already finished before cancel took effect; call subagent_wait(jobId, waitMs: 0) to retrieve its result.",
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }
        if (steer !== undefined) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Cannot steer job ${jobId} because it has already finished (call subagent_wait without steer to retrieve the result).`,
              },
            ],
          };
        }
        const persistedResult = stateStore.getPersistedJobResult(jobId, { claim: true });
        if (persistedResult) {
          if (persistedResult.alreadyClaimed) {
            return { isError: true, content: [{ type: "text", text: `Job already claimed: ${jobId}` }] };
          }
          if (persistedResult.result) {
            return persistedResult.result;
          }
        }
      }
      return {
        isError: true,
        content: [{ type: "text", text: stateStore.wasPruned(jobId) ? `Job result expired: ${jobId}` : `Unknown or already claimed jobId: ${jobId}` }],
      };
    }
    assertJobConversationScope(job, conversationId);

    if (cancel) {
      if (job.settled) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: "already_settled",
                  actualStatus: job.status,
                  jobId,
                  message:
                    "Job already finished before cancel took effect; call subagent_wait(jobId, waitMs: 0) to retrieve its result.",
                },
                null,
                2
              ),
            },
          ],
        };
      }
      job.controller.abort(new Error("Cancelled via subagent_wait"));
      await waitForJobSettlement(job, 5_000);
      if (job.settled) {
        const actualStatus = job.status;
        claimJob(job);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ status: actualStatus === "completed" ? "completed" : "cancelled", actualStatus, jobId }, null, 2),
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                status: "cancelling",
                jobId,
                message: "Cancellation requested; job is still shutting down and remains tracked.",
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (steer !== undefined) {
      if (job.settled) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Cannot steer job ${jobId} because it has already finished (call subagent_wait without steer to retrieve the result).`,
            },
          ],
        };
      }
      if (!job.activeHandle || typeof job.activeHandle.steer !== "function") {
        throw new Error(`subagent_wait: job ${jobId} does not support mid-turn steering (kind=${job.kind})`);
      }
      const steerImages = validateLocalImages(images, job.cwd, { toolName: "subagent_wait" });
      await job.activeHandle.steer(steer, steerImages, { signal: requestSignal });
      appendTrace(job, "steer", steer.slice(0, 400));
    }

    const detach = attachProgressListener(job, reportProgress);
    try {
      const waited = await awaitJobWithin(job, waitMs, requestSignal);
      if (waited.settled) {
        if (waited.alreadyClaimed) {
          return { isError: true, content: [{ type: "text", text: `Job already claimed: ${jobId}` }] };
        }
        return waited.result;
      }
      return buildRunningResponse(job, true);
    } finally {
      detach();
    }
  };

  function assertRecoveryOwner(record, conversationId) {
    if (!record) throw Error("Unknown saved job or run");
    const owner = record.owner ?? (record.conversationId ? "host:" + record.conversationId : "connection:" + record.ownerInstanceId);
    if (owner === runOwner(conversationId) && !["transcript","observed","receipt"].includes(record.scopeSource)) return;
    const root = record.originCwd || record.cwd;
    const ids = root && projectGrant(policy, root)?.handoffIds;
    if (!Array.isArray(ids) || !ids.some(id => typeof id === "string" && (id === record.jobId || id === record.runId)))
      throw Error("Recovery requires the owning host conversation or a trusted project handoffIds entry.");
  }

  function replayResult(args, id, conversationId) {
    if (!id || Object.keys(args).some(k => !["jobId","resultOffset","readOnlyResult","waitMs"].includes(k)))
      throw Error("readOnlyResult requires a single jobId without control options");
    const stored = stateStore.getPersistedJobResult(id);
    if (!stored && stateStore.wasPruned(id)) throw Error("Job result expired: " + id);
    const record = stored?.job ?? stateStore.getJob(id);
    assertRecoveryOwner(record, conversationId);
    if (!stored) throw Error(record.status === "running" ? "Result is still pending" : "Saved result unavailable");
    const resultVersion = stableDigest(stored.result);
    const response = args.resultOffset == null ? singleResult(id, stored.result) : pagedResult(id, stored.result, args.resultOffset);
    if (response !== stored.result) {
      const page = JSON.parse(response.content[0].text);
      if (page.readWith) page.readWith.readOnlyResult = true;
      response.content[0].text = JSON.stringify({ ...page, resultVersion });
    }
    return { ...response, structuredContent: { ...response.structuredContent, resultVersion, jobId: id,
      readOnlyResult: true, alreadyClaimed: stored.alreadyClaimed, retention: "Available until local history pruning" } };
  }

  const runOwner = id => id ? "host:" + id : "connection:" + SERVER_INSTANCE_ID;
  function runSummary(run) {
    return { runId: run.runId, cwd: run.cwd, state: run.state, version: run.version,
      steps: run.steps, acceptance: run.acceptance ?? null, dataPolicy: run.dataPolicy,
      updated: new Date(run.updated).toISOString(), inputsRetained: run.inputsRetained };
  }

  function existingRunResponse(run) {
    const payload = { ...runSummary(run), batchId: run.runId, status: run.state, duplicate: true,
      jobIds: run.steps.map(s => s.jobId), tasks: run.steps };
    return { isError: false, structuredContent: payload, content: [{ type: "text", text: JSON.stringify(payload) }] };
  }

  const handleWait = async (args, requestSignal, reportProgress, conversationId) => {
    requestSignal?.throwIfAborted();
    const cancel = args.cancel === true;
    const steer = typeof args.steer === "string" ? args.steer : undefined;
    if (cancel && steer !== undefined) {
      throw new Error("subagent_wait: steer cannot be combined with cancel=true");
    }
    if (steer !== undefined && !steer.trim()) {
      throw new Error("subagent_wait: steer must be a non-empty string when provided");
    }
    if (args.images !== undefined && steer === undefined) {
      throw new Error("subagent_wait: images is only allowed when steer is provided");
    }
    const requestedWait = clampWaitMs(args.waitMs, config.defaultWaitMs);
    // A long wait in the same host turn as an edit stalls the entire turn.
    const waitForTargets = ids => !cancel && steer === undefined && !args.blocked &&
      (args.blocked === false || requestedWait > 5000) && ids.some(id => {
        const job = jobs.get(id) ?? stateStore.getJob(id);
        return (job?.sandbox === "workspace-write" || job?.preset === "scout") && job.status === "running" && isConversationVisible(job, conversationId);
      }) ? 0 : requestedWait;
    const singleId = typeof args.jobId === "string" ? args.jobId.trim() : "";
    if (args.readOnlyResult) return replayResult(args, singleId, conversationId);
    const hasBatchIds = Array.isArray(args.jobIds);
    if (args.resultOffset !== undefined) {
      if (!singleId || hasBatchIds || cancel || steer !== undefined) throw new Error("Result paging requires a single jobId only");
      const saved = stateStore.getPersistedJobResult(singleId);
      if (!saved?.result || !saved.paged) throw new Error("No paged result available; claim it first or check expiry");
      assertJobConversationScope(saved.job, conversationId);
      return pagedResult(singleId, saved.result, args.resultOffset, stateStore.markPaged);
    }

    if (!hasBatchIds) {
      if (!singleId) throw new Error("subagent_wait: jobId (or jobIds) is required");
      return singleResult(singleId, await handleWaitSingle(singleId, { cancel, steer, images: args.images, waitMs: waitForTargets([singleId]) }, requestSignal, reportProgress, conversationId), stateStore.markPaged);
    }

    const ids = [...new Set([...(singleId ? [singleId] : []), ...args.jobIds.map((x) => String(x ?? "").trim()).filter(Boolean)])];
    if (ids.length === 0) {
      throw new Error("subagent_wait: jobIds must contain at least 1 non-empty jobId");
    }
    if (ids.length > 16) {
      throw new Error("subagent_wait: jobIds supports at most 16 jobIds per call");
    }
    const waitMs = waitForTargets(ids);
    if (steer !== undefined && ids.length > 1) {
      throw new Error("subagent_wait: steer only supports a single jobId");
    }
    if (steer !== undefined && ids.length === 1) {
      return singleResult(ids[0], await handleWaitSingle(ids[0], { cancel, steer, images: args.images, waitMs }, requestSignal, reportProgress, conversationId), stateStore.markPaged);
    }

    const waitMode = args.mode === "all" ? "all" : "any";

    // Pre-verify existence and conversation ownership for every requested jobId before claiming or mutating
    for (const id of ids) {
      const live = jobs.get(id);
      const persisted = live ? null : stateStore.getJob(id);
      const target = live ?? persisted;
      if (!target) {
        return {
          isError: true,
          content: [{ type: "text", text: stateStore.wasPruned(id) ? `Job result expired: ${id}` : `Unknown or already claimed jobId: ${id}` }],
        };
      }
      assertJobConversationScope(target, conversationId);
    }

    if (cancel) {
      const outcomes = await Promise.all(
        ids.map(async (id) => {
          const r = await handleWaitSingle(id, { cancel: true, steer: undefined, images: undefined, waitMs: 0 }, requestSignal, undefined, conversationId);
          let parsed = null;
          try {
            parsed = JSON.parse(r.content?.[0]?.text || "{}");
          } catch {}
          return {
            jobId: id,
            isError: Boolean(r.isError),
            ...(parsed && typeof parsed === "object" ? parsed : { raw: r.content?.[0]?.text || "" }),
          };
        })
      );
      const payload = {
        status: "cancelled_batch",
        count: outcomes.length,
        jobs: outcomes,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    }

    const isIdSettled = (id) => {
      const live = jobs.get(id);
      if (live) return Boolean(live.settled);
      const persisted = stateStore.getJob(id);
      if (!persisted) return true;
      return persisted.status !== "running" || !isOwnerAlive(persisted.ownerPid, persisted.ownerInstanceId);
    };

    const deadline = Date.now() + waitMs;
    for (;;) {
      requestSignal?.throwIfAborted();
      const settledCount = ids.filter(isIdSettled).length;
      if (waitMode === "all" && settledCount === ids.length) break;
      if (waitMode === "any" && settledCount >= 1) break;
      const rem = deadline - Date.now();
      if (rem <= 0) break;
      // Wait reactively on local in-memory jobs or short poll interval for cross-process jobs
      const localWaiters = ids
        .map((id) => jobs.get(id))
        .filter((j) => j && !j.settled)
        .map((j) => waitForJobSettlement(j, Math.min(rem, 200), requestSignal));
      if (localWaiters.length > 0) {
        await Promise.race(localWaiters);
      } else {
        await delay(Math.min(rem, 150), requestSignal);
      }
    }

    const completedResults = [];
    const runningJobs = [];
    for (const id of ids) {
      if (isIdSettled(id)) {
        const res = await handleWaitSingle(id, { cancel: false, steer: undefined, images: undefined, waitMs: 0 }, requestSignal, undefined, conversationId);
        const jobMeta = stateStore.getJob(id) ?? jobHistory.get(id);
        completedResults.push({
          jobId: id,
          status: jobMeta?.status ?? (res.isError ? "failed" : "completed"),
          ok: !res.isError,
          isError: Boolean(res.isError),
          ...(res.isError && /^(Job already claimed|Job result expired|Unknown or already claimed)/.test(res.content?.[0]?.text) ? { unavailable: true } : {}),
          ...(res._meta?.scout ? { preset: "scout" } : {}),
          model: jobMeta?.model ?? null,
          route: jobMeta?.route ?? null,
          worktreePath: jobMeta?.worktreePath ?? null,
          output: res.content?.[0]?.text ?? "",
        });
      } else {
        const live = jobs.get(id);
        const persisted = live ? null : stateStore.getJob(id);
        runningJobs.push({
          jobId: id,
          status: "running",
          kind: live?.kind ?? persisted?.kind ?? "delegate",
          sandbox: live?.sandbox ?? persisted?.sandbox ?? null,
          preset: live?.preset ?? persisted?.preset,
          model: live?.model ?? persisted?.model ?? null,
          route: live?.route ?? persisted?.route ?? null,
          worktreePath: live?.worktreePath ?? persisted?.worktreePath ?? null,
          ...(live ? { elapsedMs: Date.now() - live.startedAt, phase: live.phase, lastActivityAt: live.lastActivityAt } : {}),
        });
      }
    }

    const pendingIds = runningJobs.map((j) => j.jobId);
    const pendingBudget = waitBudgetSec(pendingIds.map((id) => jobs.get(id) ?? stateStore.getJob(id)));
    const payload = {
      status: pendingIds.length ? "running" : completedResults.some((entry) => entry.isError) ? "completed_with_errors" : "completed",
      ok: pendingIds.length === 0 && completedResults.every((entry) => entry.ok),
      mode: waitMode,
      totalCount: ids.length,
      completedCount: completedResults.length,
      runningCount: runningJobs.length,
      hasErrors: completedResults.some((r) => r.isError),
      results: completedResults,
      runningJobs,
      ...(pendingIds.length > 0
        ? {
            message: waitHint(runningJobs.some(j => j.sandbox === "workspace-write"), runningJobs.every(j => j.preset === "scout")),
            waitCommand: buildMultiWaitCommand(config.dataDir, pendingIds, waitMode, pendingBudget),
            waitArgs: [WAIT_SCRIPT_PATH, "--data-dir", config.dataDir, "--jobs", pendingIds.join(","), "--mode", waitMode, "--slice", "--timeout", String(pendingBudget)],
          }
        : {}),
    };
    return batchResult(payload, stateStore.markPaged);
  };

  const buildTelemetryPayload = ({ conversationId = null, includeAll = true, includeDiff = false } = {}) => {
    syncSessionsFromDisk();
    const now = Date.now();
    const persisted = stateStore.loadJobs();
    const allRecent = new Map(persisted.map((record) => [record.jobId, record]));
    const visible = (record) => includeAll || isConversationVisible(record, conversationId);
    const activeJobs = [...jobs.values()]
      .filter((job) => visible(job) && (!job.settled || allRecent.get(job.id)?.unclaimed !== false))
      .map((job) => ({
        ...displayScope(job),
        jobId: job.id,
        kind: job.kind,
        sessionKey: job.sessionKey,
        threadId: job.threadId,
        worktreePath: job.worktreePath,
        model: job.model,
        route: job.route,
        routeReason: job.routeReason,
        sandbox: job.sandbox,
        cwd: job.cwd,
        repoRoot: job.repoRoot,
        originRepoRoot: job.originRepoRoot,
        status: job.settled ? "completed_unclaimed" : "running",
        ...(job.settled ? { actualStatus: job.status } : {}),
        elapsedMs: job.durationMs ?? now - job.startedAt,
        waitCommand: job.settled ? null : buildWaitCommand(config.dataDir, job.id, waitBudgetSec([job])),
        telemetry: snapshotTelemetry(job),
      }));

    for (const record of persisted) {
      if (!visible(record) || jobs.has(record.jobId)) continue;
      const running = record.status === "running";
      if (running ? !isOwnerAlive(record.ownerPid, record.ownerInstanceId) : !record.unclaimed) continue;
      activeJobs.push({
        ...displayScope(record), jobId: record.jobId, kind: record.kind, sessionKey: record.sessionKey, threadId: record.threadId,
        model: record.model, route: record.route, sandbox: record.sandbox, cwd: record.cwd,
        repoRoot: record.repoRoot, worktreePath: record.worktreePath, status: running ? "running" : "completed_unclaimed", remote: true,
        ...(running ? {} : { actualStatus: record.status }),
        elapsedMs: record.durationMs ?? Math.max(0, now - Date.parse(record.startedAt)),
        waitCommand: running ? buildWaitCommand(config.dataDir, record.jobId, waitBudgetSec([record])) : null,
        telemetry: { phase: record.phase || "running", traceCount: record.trace.length },
      });
    }
    const workflow = buildWorkflowView(stateStore, persisted.filter(visible), { metadataOnly: true });
    const recentJobs = [...allRecent.values()]
      .filter((rec) => includeAll || isConversationVisible(rec, conversationId))
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
      .slice(0, includeDiff ? 30 : 20)
      .map((rec) => ({
        jobId: rec.jobId,
        ...displayScope(rec),
        hubVersion: rec.hubVersion,
        requestedModel: rec.requestedModel,
        workflow: workflow.display.get(rec.jobId),
        attempts: rec.attempts,
        dataPolicy: rec.dataPolicy,
        kind: rec.kind,
        status: rec.status,
        ok: rec.ok,
        sessionKey: rec.sessionKey,
        threadId: rec.threadId,
        model: rec.model,
        route: rec.route ?? inferChannelFromModelId(rec.model),
        routeReason: rec.routeReason ?? null,
        sandbox: rec.sandbox,
        cwd: rec.cwd,
        repoRoot: rec.repoRoot ?? rec.worktreePath ?? rec.originRepoRoot,
        originRepoRoot: rec.originRepoRoot,
        worktreePath: rec.worktreePath,
        durationMs: rec.durationMs,
        timings: rec.timings,
        queuedAt: rec.queuedAt,
        traceCount: rec.trace.length,
        changedFilesCount: rec.changedFiles?.length ?? 0,
        preset: rec.preset ?? "default",
        verificationMode: rec.verificationMode,
        ...(rec.unread ? { unread: rec.unread } : {}),
        ...(rec.failureKind ? { failureKind: rec.failureKind } : {}),
        ...(rec.environment ? { environment: rec.environment } : {}),
        ...(rec.verifyOnly ? { verifyOnly: true } : {}),
        ...(rec.candidate ? { candidate: { key: rec.candidate.key, ok: rec.candidate.ok }, targetCheck: rec.targetCheck?.ok } : {}),
        ...(rec.delivery ? { deliveryOk: rec.delivery.ok, missingCount: rec.delivery.missing?.length } : {}),
        estimatedCostUsd: rec.estimatedCostUsd ?? null,
        scopeViolationsCount: rec.scopeViolationsTotal ?? rec.scopeViolations?.length ?? 0,
        ...(includeDiff && process.env.SUBAGENT_HISTORY_MODE !== "metadata" ? { changedFiles: rec.changedFiles ?? [], diffStat: rec.diffStat ?? "" } : {}),
        finishedAt: rec.finishedAt,
      }));

    const persistedDirectList = stateStore
      .listDirectSessions({ ttlMs: DIRECT_SESSION_TTL_MS })
      .filter((rec) => includeAll || isConversationVisible(rec, conversationId));

    return {
      dataDir: config.dataDir,
      waitScript: WAIT_SCRIPT_PATH,
      warmPoolEnabled: warmPool.isEnabled(),
      warmWorkers: warmPool.size(),
      localQueue: localSlotQueue.getStatus(),
      strataLifecycle: strataLifecycle.getStatus(),
      routingPolicy: getRoutingConfig(),
      inFlightSubscriptionReservation: getInFlightSubscriptionReservation(),
      sessions: sessions.list(warmPool, { includeAll: true }).filter((rec) => includeAll || isConversationVisible(rec, conversationId)),
      directSessions: persistedDirectList,
      directSessionsCount: persistedDirectList.length,
      activeJobs,
      recentJobs,
      ...(includeDiff ? { cachedQuota: quotaCache.getCached(), runs: workflow.summaries,
        relaySpending: relaySpending(dataDir), runtime: { node: process.version, hub: SERVER_VERSION,
          solUpgrade: getRoutingConfig().subscriptionSolUpgradeToAstra, astraHigh: getRoutingConfig().allowAstraHigh } } : {}),
    };
  };

  const handleSessions = (args, conversationId) => {
    if (args.runId || args.includeRuns) {
      const runs = args.runId ? [stateStore.getRun(args.runId)] : stateStore.listRuns();
      if (args.runId) assertRecoveryOwner(runs[0], conversationId);
      const visible = runs.filter(run => {
        try { assertRecoveryOwner(run, conversationId); return true; } catch { return false; }
      });
      const metadataOnly = process.env.SUBAGENT_HISTORY_MODE === "metadata" || process.env.SUBAGENT_STORE_PROMPTS === "false";
      const { summaries } = buildWorkflowView(stateStore, stateStore.loadJobs(), { runs: visible, metadataOnly });
      const result = visible.map(run => ({ ...runSummary(run), ...summaries.find(s => s.runId === run.runId) }));
      return { content: [{ type: "text", text: JSON.stringify(boundStructuredContent({ runs: result })) }] };
    }
    if (args.throughputOnly) {
      const records = stateStore.loadJobs().filter(rec => args.allConversations || isConversationVisible(rec, conversationId));
      return { content: [{ type: "text", text: JSON.stringify(boundStructuredContent(summarizeThroughput(records))) }] };
    }
    const payload = boundStructuredContent(buildTelemetryPayload({
      conversationId,
      includeAll: args?.allConversations === true,
      includeDiff: false,
    }));
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(payload),
        },
      ],
    };
  };

  const handleListModels = async (requestSignal) => {
    const data = await listAppServerModels({
      signal: requestSignal,
      customArgv: config.customArgv,
      eofGraceMs: config.eofGraceMs,
      disposeGraceMs: config.disposeGraceMs,
      requestTimeoutMs: Math.min(config.requestTimeoutMs, 15_000),
    });
    const header = `[Codex Models: ${data.models.length} | Default: ${data.pluginDefaultModel} (${data.pluginDefaultReasoningEffort}) | Binary: ${data.codexExe}]`;
    return {
      content: [{ type: "text", text: `${header}\n${JSON.stringify(data, null, 2)}` }],
      structuredContent: boundStructuredContent(data),
    };
  };

  const handleAppTelemetry = (args, conversationId) => {
    const payload = buildTelemetryPayload({
      conversationId,
      includeAll: args?.allConversations !== false,
      includeDiff: true,
    });
    const header = `[Subagent Hub Monitor | Active: ${payload.activeJobs.filter((job) => job.status === "running").length} | Sessions: ${payload.sessions.length} | Warm: ${payload.warmWorkers}]`;
    return {
      content: [{ type: "text", text: header }],
      structuredContent: boundStructuredContent(payload),
    };
  };

  const handleAppHealth = async () => {
    const report = await runDoctor({
      dataDir: config.dataDir,
      pluginRoot: PLUGIN_ROOT,
      serverVersion: SERVER_VERSION,
      customArgv: config.customArgv,
      requestTimeoutMs: Math.min(config.requestTimeoutMs, 15_000),
    });
    const header = `[Codex Health: ${report.ok ? "OK" : "DEGRADED"} | Models: ${report.modelCount} | Gateway: ${report.gateway?.reachable ? "ONLINE" : "OFFLINE"}]`;
    return {
      content: [{ type: "text", text: header }],
      structuredContent: boundStructuredContent(report),
    };
  };

  const showPct = (value) => Number.isFinite(value) ? `${value}%` : "N/A";

  const handleAppQuota = async (args) => {
    const quota = await quotaCache.get({ force: args?.force === true });
    const routingConfig = getRoutingConfig();
    const subStatus = evaluateSubscriptionStatus(quota, routingConfig);
    const inFlightReservation = getInFlightSubscriptionReservation();
    const strataCfg = resolveStrataConfig();
    const localStrata = await probeStrataHealth({ baseUrl: strataCfg.baseUrl, timeoutMs: 800 });
    const enriched = {
      ...quota,
      subscriptionEligible: subStatus,
      routingPolicy: routingConfig,
      inFlightReservation,
      localStrata: {
        ...localStrata,
        queue: localSlotQueue.getStatus(),
        lifecycle: strataLifecycle.getStatus(),
      },
    };
    const p = quota.primary?.remainingPercent;
    const s = quota.secondary?.remainingPercent;
    const modeLabel = subStatus.isPlusActive ? "plus-first" : subStatus.ineligibleReason === "subscription_probe_unavailable" ? "unverified" : "relay-only(non-plus)";
    const localLabel = localStrata.available ? `online(${localStrata.latencyMs}ms)` : localStrata.responding ? "not-ready" : "offline";
    const header = `[Subagent Quota | LocalStrata: ${localLabel} | Policy: ${modeLabel} | Mode: ${quota.mode} | 5h: ${showPct(p)} | Weekly: ${showPct(s)} | Gateway: ${quota.gateway?.reachable ? `${quota.gateway.latencyMs}ms` : "unverified"}]`;
    return {
      content: [{ type: "text", text: header }],
      structuredContent: boundStructuredContent(enriched),
    };
  };

  const handleQuota = async (args, requestSignal) => {
    const requestedRoute = normalizeRoute(args?.route);
    const sandbox = args?.sandbox ?? "read-only";
    if (!["read-only", "workspace-write"].includes(sandbox)) {
      throw new Error(`subagent_quota: unsupported sandbox "${sandbox}" (expected read-only or workspace-write)`);
    }
    const preset = normalizePreset(args?.preset);
    if (preset === "scout" && sandbox !== "read-only") {
      throw new Error("subagent_quota: preset 'scout' requires sandbox: 'read-only'");
    }
    const kind = args?.kind ?? "delegate";
    validateAuditRequest(args, kind);
    if (!["delegate", "review", "compact"].includes(kind)) {
      throw new Error(`subagent_quota: unsupported kind "${kind}" (expected delegate, review, or compact)`);
    }
    const reasoningEffort = normalizeReasoningEffort(
      args?.reasoningEffort,
      taskProfile({ ...args, kind, preset }).effort
    );
    const taskCount = args?.taskCount !== undefined ? Number(args.taskCount) : 1;
    if (!Number.isInteger(taskCount) || taskCount < 1 || taskCount > 50) {
      throw new Error("subagent_quota: taskCount must be an integer between 1 and 50");
    }
    const imagesCount = args?.imagesCount !== undefined ? Number(args.imagesCount) : 0;
    if (!Number.isInteger(imagesCount) || imagesCount < 0 || imagesCount > 10) {
      throw new Error("subagent_quota: imagesCount must be an integer between 0 and 10");
    }
    let promptChars = 0;
    if (typeof args?.prompt === "string") {
      promptChars = args.prompt.length;
    } else if (args?.promptChars !== undefined) {
      const n = Number(args.promptChars);
      if (!Number.isFinite(n) || n < 0) throw new Error("subagent_quota: promptChars must be a non-negative number");
      promptChars = Math.floor(n);
    }
    let contractChars = 0;
    if (Array.isArray(args?.contractFiles) && args.contractFiles.length > 0) {
      const targetCwd = assertUsableCwd(args.cwd || process.cwd(), "cwd");
      const loaded = loadContractFiles(args.contractFiles, targetCwd, { toolName: "subagent_quota" });
      contractChars = loaded.reduce((sum, entry) => sum + entry.content.length, 0);
    }

    const decision = await resolveTaskRouting({
      dataPolicy: combineDataPolicy(args.dataPolicy, deniesRelay(policy, args.cwd || process.cwd()) ? "no-relay" : null),
      taskType: args.taskType,
      requestedModel: args?.model,
      explicitModelPassed: args?.model !== undefined,
      route: requestedRoute,
      reasoningEffort,
      sandbox,
      preset,
      kind,
      promptChars,
      contractChars,
      imagesCount,
      taskCount,
      forceRefresh: args?.forceRefresh === true,
      alwaysFetchQuota: true,
      requestSignal,
    });

    const strataCfg = resolveStrataConfig();
    const localStrata = await probeStrataHealth({ baseUrl: strataCfg.baseUrl, timeoutMs: 800 });
    const localQueue = localSlotQueue.getStatus();
    const enrichedDecision = {
      relayBudget: budgetStatus(policy, dataDir),
      ...(args.includePolicy ? { executionPolicy: policyReport(policy, dataDir, args.cwd || process.cwd()) } : {}),
      ...decision,
      localStrata: {
        ...localStrata,
        queue: localSlotQueue.getStatus(),
        lifecycle: strataLifecycle.getStatus(),
      },
    };
    const q = decision.quota;
    const estText = decision.estimate
      ? `~${decision.estimate.estimated5hPct}% 5h / ~${decision.estimate.estimatedWeeklyPct}% wk`
      : decision.channel === "local"
        ? "Local ($0)"
        : "N/A (" + decision.channel + ")";
    const localLabel = localStrata.available
      ? `ONLINE(${localStrata.model}, ${Math.round((localStrata.maxContext || 524288) / 1024)}K, q=${localQueue.queuedCount})`
      : localStrata.responding ? "NOT_READY" : "OFFLINE";
    const subscription = decision.reason === "luna_relay_only" ? "skipped" :
      decision.reason === "subscription_probe_unavailable" ? "unknown" :
      q.isPlusActive ? q.planType : `inactive(${q.planType ?? "none"})`;
    const header =
      `[Subagent Preflight | Channel: ${decision.channel} | Model: ${decision.model} | LocalStrata: ${localLabel} | Plus: ${subscription} | ` +
      `5h Rem: ${showPct(q.effectiveRemaining5hPct)} (raw ${showPct(q.primaryRemainingPct)}) | ` +
      `Wk Rem: ${showPct(q.effectiveRemainingWeeklyPct)} (raw ${showPct(q.secondaryRemainingPct)}) | ` +
      `Est(${taskCount}x): ${estText} | Sufficient: ${decision.sufficientForSubscription ? "yes" : "no"} | Reason: ${decision.reason}]`;

    if (args.brief && !args.includePolicy) return { content: [{ type: "text", text: header + "\n" + JSON.stringify(enrichedDecision.relayBudget) }] };
    return {
      content: [{ type: "text", text: header + "\n" + JSON.stringify(enrichedDecision, null, 2) }],
      structuredContent: boundStructuredContent(enrichedDecision),
    };
  };

  const executeControlAction = async (
    { action, jobId, sessionKey, threadId, cwd, mode, cleanupAfter = false, force = false },
    requestSignal,
    controlScope = TRUSTED_APP_CONTROL
  ) => {
    if (action === "cancel_job") {
      if (!jobId) return { ok: false, error: "jobId is required for cancel_job" };
      const job = jobs.get(jobId);
      if (!job) {
        const remote = stateStore.getJob(jobId);
        if (!remote || remote.status !== "running" || remote.ownerInstanceId === SERVER_INSTANCE_ID) {
          return { ok: false, error: `Job not active on this server: ${jobId}` };
        }
        const outcome = await handleWaitSingle(jobId, { cancel: true, waitMs: 0 }, requestSignal, null, controlScope);
        return { ok: !outcome.isError, ...JSON.parse(outcome.content[0].text) };
      }
      try {
        assertJobConversationScope(job, controlScope);
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
      if (job.settled) {
        return { ok: true, status: "already_settled", actualStatus: job.status, jobId };
      }
      job.controller.abort(new Error("Cancelled via Subagent Hub Monitor UI"));
      await waitForJobSettlement(job, 3_000);
      return {
        ok: true,
        status: job.settled ? job.status : "cancelling",
        jobId,
      };
    }
    if (action === "cleanup_worktree") {
      try {
        if (force !== undefined && typeof force !== "boolean") throw new Error("cleanup_worktree: force must be a boolean");
        const res = await handleWorktreeCleanup(
          {
            ...(jobId ? { jobId } : {}),
            ...(sessionKey ? { sessionKey } : {}),
            force: force === true,
          },
          controlScope
        );
        if (res.isError) {
          return { ok: false, error: res.content?.[0]?.text || "cleanup_worktree failed" };
        }
        const parsed = JSON.parse(res.content[0].text);
        return { ok: true, ...parsed };
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
    }
    if (action === "integrate_worktree") {
      try {
        const res = await handleWorktreeIntegrate(
          {
            ...(jobId ? { jobId } : {}),
            ...(sessionKey ? { sessionKey } : {}),
            mode: mode || "check",
            cleanupAfter: cleanupAfter === true,
          },
          controlScope
        );
        const parsed = readJsonSafeFromText(res.content?.[0]?.text);
        if (res.isError) {
          return { ok: false, ...(parsed || {}), error: parsed?.error || res.content?.[0]?.text || "integrate_worktree failed" };
        }
        return { ok: true, ...(parsed || {}) };
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
    }
    if (action === "close_session") {
      try {
        syncSessionsFromDisk();
        const resolved = sessions.resolve({ sessionKey, threadId });
        const targetCwd = cwd || resolved?.originCwd || resolved?.cwd || process.cwd();
        const res = await handleDelegate(
          {
            action: "close",
            ...(sessionKey ? { sessionKey } : {}),
            ...(threadId ? { resumeThreadId: threadId } : {}),
            cwd: targetCwd,
          },
          requestSignal,
          undefined,
          controlScope
        );
        if (res.isError) {
          return { ok: false, error: res.content?.[0]?.text || "close_session failed" };
        }
        const parsed = JSON.parse(res.content[0].text);
        return { ok: true, ...parsed };
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
    }
    if (action === "start_strata") {
      let lease;
      try {
        const signal = signalUntilDeadline(requestSignal, Date.now() + strataConfig.startTimeoutMs);
        lease = await acquireStrataSlot("strata:start", "start_strata", signal);
        const res = await ensureStrataReady(signal, null, true);
        return {
          ok: Boolean(res.available),
          action: "start_strata",
          autoStarted: Boolean(res.autoStarted),
          managed: Boolean(res.managed),
          bootMs: res.bootMs ?? null,
          model: res.model ?? resolveStrataConfig().model,
          lifecycle: strataLifecycle.getStatus(),
        };
      } catch (err) {
        return { ok: false, action: "start_strata", error: err?.message || String(err) };
      } finally {
        lease?.release();
      }
    }
    if (action === "stop_strata") {
      try {
        const res = await strataLifecycle.stop({ reason: "manual_control", force: true });
        return {
          ...res,
          action: "stop_strata",
          lifecycle: strataLifecycle.getStatus(),
        };
      } catch (err) {
        return { ok: false, action: "stop_strata", error: err?.message || String(err) };
      }
    }
    return { ok: false, error: `Unsupported control action: ${String(action)}` };
  };

  const handleAppControl = async (args, requestSignal, conversationId = null) => {
    const controlScope = conversationId || TRUSTED_APP_CONTROL;
    const result = await executeControlAction(args || {}, requestSignal, controlScope);
    return {
      isError: !result.ok,
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      structuredContent: result,
    };
  };

  // Watch `<dataDir>/controls/*.req.json` so `codex_viz` Sidecar can send cancel/cleanup/close actions
  const processingControlReqs = new Set();
  const processControlQueue = () => {
    if (shuttingDown) return;
    let files;
    try {
      files = fs.readdirSync(stateStore.controlsDir).filter((n) => n.endsWith(".req.json"));
    } catch {
      return;
    }
    for (const file of files) {
      const reqPath = path.join(stateStore.controlsDir, file);
      if (processingControlReqs.has(file)) continue;
      const req = readJsonSafe(reqPath, null);
      if (!req || !req.reqId || !req.action) continue;

      // For cancel_job, only the server owning this live job claims it
      if (req.action === "cancel_job") {
        const targetJobId = req.payload?.jobId;
        if (!targetJobId || !jobs.has(targetJobId)) continue;
      } else if (req.targetInstanceId && req.targetInstanceId !== SERVER_INSTANCE_ID) {
        continue;
      } else if (req.targetPid && req.targetPid !== process.pid && isOwnerAlive(req.targetPid, req.targetInstanceId)) {
        continue;
      }

      const claimPath = `${reqPath}.${process.pid}.claim`;
      try {
        fs.renameSync(reqPath, claimPath);
      } catch {
        continue;
      }
      const writeAckSafe = async (reqId, payload) => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            stateStore.writeControlAck(reqId, payload);
            return true;
          } catch (ackErr) {
            if (attempt < 2) {
              await delay(40).catch(() => {});
              continue;
            }
            process.stderr.write(
              `[codex-subagent] failed to write control ack for ${reqId}: ${ackErr?.message || ackErr}\n`
            );
            return false;
          }
        }
        return false;
      };

      processingControlReqs.add(file);
      void (async () => {
        let ackWritten = false;
        try {
          let outcome;
          try {
            outcome = await executeControlAction(
              { action: req.action, ...(req.payload || {}) },
              undefined,
              TRUSTED_APP_CONTROL
            );
          } catch (err) {
            outcome = { ok: false, error: err?.message || String(err) };
          }
          ackWritten = await writeAckSafe(req.reqId, outcome);
        } finally {
          if (ackWritten) {
            try {
              fs.rmSync(claimPath, { force: true });
            } catch {}
          }
          processingControlReqs.delete(file);
        }
      })();
    }
  };

  try {
    stateStore.cleanupOldControls();
    controlWatcher = fs.watch(stateStore.controlsDir, (_evt, fname) => {
      if (!fname || String(fname).endsWith(".req.json")) processControlQueue();
    });
    controlWatcher.on("error", () => {
      try {
        controlWatcher?.close();
      } catch {}
      controlWatcher = null;
    });
  } catch {
    controlWatcher = null;
  }
  controlPollTimer = setInterval(processControlQueue, 1_000);
  controlPollTimer.unref?.();
  reconcileTimer = setInterval(() => {
    if (shuttingDown) return;
    try {
      stateStore.recoverOrphanedJobs();
      stateStore.cleanupOldControls();
    } catch {}
    void strataLifecycle.reconcile?.().catch(() => {});
  }, 30_000);
  reconcileTimer.unref?.();

  const handleTrace = (args, conversationId) => {
    const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
    if (!jobId) throw new Error("subagent_trace: jobId is required");

    const offsetRaw = args.offset ?? 0;
    const limitRaw = args.limit ?? 30;
    const offset = Number.isInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : (() => {
      throw new Error("subagent_trace: offset must be a non-negative integer");
    })();
    const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 100 ? limitRaw : (() => {
      throw new Error("subagent_trace: limit must be an integer between 1 and 100");
    })();

    let typeFilter = null;
    if (args.types !== undefined) {
      if (!Array.isArray(args.types)) {
        throw new Error("subagent_trace: types must be an array of strings");
      }
      const cleaned = args.types.map((t) => String(t).trim()).filter(Boolean);
      if (cleaned.length > 0) typeFilter = new Set(cleaned);
    }

    const active = jobs.get(jobId);
    const persisted = active ? null : stateStore.getJob(jobId) ?? jobHistory.get(jobId) ?? null;
    const target = active ?? persisted;
    if (!target) {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown jobId for subagent_trace: ${jobId}` }],
      };
    }
    assertJobConversationScope(target, conversationId);

    const traceList = active ? active.trace : persisted.trace ?? [];
    const matches = typeFilter ? traceList.filter((evt) => typeFilter.has(evt.type)) : traceList;
    const page = matches.slice(offset, offset + limit);
    const nextOffset = offset + page.length;

    const sanitizeTraceLine = (text) =>
      String(text ?? "")
        .replace(/\r\n|\r|\n/g, "\\n")
        .replace(/[\u0000-\u001f\u007f]/g, " ");

    const header = `jobId: ${jobId} | status: ${target.status} | totalMatching: ${matches.length} | offset: ${offset} | returned: ${page.length}`;
    const lines = [
      header,
      ...(target.worktreePath ? [`worktree: ${target.worktreePath}`] : []),
      ...page.map((evt) => {
        const diag = evt.diagnostic;
        const info = diag ? ' [' + diag.state + '] ' + (diag.summary || '') : '';
        return evt.ts + ' [' + evt.type + '] ' + sanitizeTraceLine(evt.text + info);
      }),
      nextOffset < matches.length ? `nextOffset: ${nextOffset}` : "nextOffset: none",
    ];
    return {
      content: [{ type: "text", text: lines.join("\n") }],
    };
  };

  function readJsonSafeFromText(raw) {
    if (typeof raw !== "string" || !raw.trim()) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  const resolveOwnedWorktreeTarget = ({ jobId, sessionKey, conversationId, toolName }) => {
    syncSessionsFromDisk();
    const active = jobId ? jobs.get(jobId) : null;
    const job = jobId ? stateStore.getJob(jobId) ?? active : null;
    if (jobId && !job) throw new Error(`Unknown jobId: ${jobId}`);
    if (job) assertJobConversationScope(job, conversationId);
    if ((active && !active.settled) || (job?.status === "running" && isOwnerAlive(job.ownerPid, job.ownerInstanceId))) {
      throw new Error(`${toolName}: job ${jobId} is still running; cancel or wait for completion first`);
    }
    const session = sessionKey ? resolveOwnedSession({ sessionKey, conversationId }) : null;
    if (sessionKey && !session) throw new Error(`Unknown sessionKey: ${sessionKey}`);
    const jobPath = job?.worktreePath || null;
    const sessionPath = session?.worktreePath || null;
    if (job && session && (jobPath && normalizeCwdKey(jobPath)) !== (sessionPath && normalizeCwdKey(sessionPath))) {
      throw new Error(`${toolName}: jobId "${jobId}" and sessionKey "${sessionKey}" do not agree on an attached worktree`);
    }
    return {
      worktreePath: jobPath ?? sessionPath,
      originRepoRoot: job?.originRepoRoot ?? session?.originRepoRoot ?? null,
      worktreeBase: job?.worktreeBase ?? session?.worktreeBase ?? null,
      threadId: session?.threadId,
    };
  };

  const operationResponse = payload => ({
    isError: !payload.ok, content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload,
  });

  async function reconcileOperation(op, mode, explicit) {
    if (mode !== "check" && mode !== "reconcile" && mode !== op.mode)
      throw Error("Operation mode conflict. Inspect the previous operation.");
    const state = await inspectIntent(op, dataDir);
    const result = { operationId: op.id, reconciliation: state, applied: !!op.after || state === "applied",
      jobId: op.writer, mode, canApply: false, targetVerified: false, receiptSaved: false,
      duplicate: true, ok: false, cleanedUp: !fs.existsSync(op.path) };
    if (state === "not_applied") {
      if (mode === op.mode && explicit) return null;
      return operationResponse({ ...result, error: "No target change. Retry this operationId with the original mode." });
    }
    if (state !== "applied") return operationResponse({ ...result, error: "Target changed or ambiguous. Inspect before further changes." });
    let receipt = stateStore.getWorktreeIntegration(op.key);
    if (!receipt && mode !== "check") {
      receipt = stateStore.recordWorktreeIntegration({ worktreeKey: op.key, worktreePath: op.path, operationId: op.id,
        jobId: op.writer, mode: op.mode, snapshot: op.snapshot, targetRepoRoot: op.root, headCommit: op.sourceHead });
      op.after ??= await targetFacts(op.root, dataDir);
      op.phase = "receipted";
      stateStore.saveOperation(op);
    }
    const saved = receipt?.operationId === op.id;
    const ok = explicit && saved && (!op.candidate || op.targetCheck?.ok === true);
    return operationResponse({ ...result, receiptSaved: saved, receipt, ok, targetVerified: op.targetCheck?.ok === true,
      targetCheck: op.targetCheck, ...(!ok ? { error: "Already applied. Retain the tree and review the operation and target checks." } : {}) });
  }

  const handleWorktreeIntegrate = async (args, conversationId, verificationJob = null) => {
    const jobId = typeof args.jobId === "string" && args.jobId.trim() ? args.jobId.trim() : null;
    const sessionKey = args.sessionKey !== undefined && args.sessionKey !== null ? validateSessionKey(args.sessionKey) : null;
    const mode = args.mode ?? "check";
    if (!["check", "verify", "apply", "cherry-pick", "reconcile"].includes(mode)) {
      throw new Error(`subagent_worktree_integrate: unsupported mode "${String(mode)}" (expected check, verify, apply, or cherry-pick)`);
    }
    const decision = args.controllerDecision;
    if (decision && (mode !== "verify" || !jobId || sessionKey || args.targetMode === "cherry-pick" ||
        decision.reason.trim().length < 8 || decision.reason.length > 600 || !/^[a-f0-9]{64}$/.test(decision.snapshot)))
      throw Error("Use mode=verify with one jobId, the exact check snapshot and an 8–600 character resolution.");
    const cleanupAfter = args.cleanupAfter === true;
    if (!jobId && !sessionKey) {
      throw new Error("subagent_worktree_integrate: specify jobId or sessionKey");
    }

    if (args.operationId !== undefined && (!isSafeArtifactId(args.operationId) || !jobId))
      throw Error("Use a stable operationId with one jobId.");
    const known = args.operationId && stateStore.getOperation(args.operationId);
    if (known && (known.writer !== jobId || sessionKey)) throw Error("Operation ID belongs to a different request");
    if (known && !fs.existsSync(known.path)) {
      const writer = stateStore.getJob(jobId);
      assertRecoveryOwner(writer, conversationId);
      const lease = stateStore.tryAcquireRepoWriteLock(normalizeCwdKey(known.root), { jobId, cwd: known.root });
      if (!lease.acquired) throw Error("Target repository is busy");
      try {
        const result = await reconcileOperation(known, mode, true);
        if (!result) throw Error("Original worktree unavailable for retry.");
        return result;
      } finally { lease.release(); }
    }
    const initial = resolveOwnedWorktreeTarget({
      jobId,
      sessionKey,
      conversationId,
      toolName: "subagent_worktree_integrate",
    });
    if (!initial.worktreePath || !initial.originRepoRoot) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { ok: false, mode, error: "No active detached worktree or originRepoRoot is attached to this job/session." },
              null,
              2
            ),
          },
        ],
      };
    }

    if (mode === "verify" && !verificationJob) {
      const owner = jobId ? stateStore.getJob(jobId) : worktreeWriters(normalizeCwdKey(initial.worktreePath))[0];
      const job = createJob({ kind: "verification", cwd: initial.originRepoRoot, sandbox: "read-only",
        conversationId: owner?.conversationId, dataPolicy: owner?.dataPolicy, route: "local", model: "node:test",
        upstreamJobIds: owner ? [owner.jobId] : [] });
      return respondWithJob(job, () => handleWorktreeIntegrate(args, conversationId, job),
        clampWaitMs(args.waitMs, 0));
    }
    const targetKey = normalizeCwdKey(initial.worktreePath);
    const originKey = normalizeCwdKey(initial.originRepoRoot);
    const wtLock = acquireWorktreeLock(initial.worktreePath, `integrate:${mode}`);
    let originRepoLock = null;
    let shouldCleanup = false;
    let integrationPayload = null;
    let operation;

    try {
      const current = resolveOwnedWorktreeTarget({
        jobId,
        sessionKey,
        conversationId,
        toolName: "subagent_worktree_integrate",
      });
      if (!current.worktreePath || normalizeCwdKey(current.worktreePath) !== targetKey ||
          !current.originRepoRoot || normalizeCwdKey(current.originRepoRoot) !== originKey ||
          current.worktreeBase !== initial.worktreeBase) {
        throw new Error("subagent_worktree_integrate: worktree registration changed; retry the request");
      }
      assertWorktreeIdle(current.worktreePath);

      // Evaluate the same gates under both leases. A clean patch can still be ineligible.
      const blockers = [];
      const block = (code, reason) => blockers.push({ code, reason });
      const localHolder = activeWriteRepos.get(originKey);
      if (!localHolder) {
        originRepoLock = stateStore.tryAcquireRepoWriteLock(originKey, {
          jobId: "integrate:" + (jobId || sessionKey), cwd: current.originRepoRoot,
        });
      }
      if (!originRepoLock?.acquired)
        block("origin_busy", localHolder ? "Target has an active direct workspace-write job." : "Target repository is locked by another write operation.");
      const writers = worktreeWriters(targetKey);
      const latest = writers[0];
      if (latest) assertJobConversationScope(latest, conversationId);
      const previous = stateStore.lastOperation(targetKey);
      if (known && previous?.id !== known.id) throw Error("Operation has been superseded.");
      if (previous && previous.writer === latest?.jobId && originRepoLock?.acquired && mode !== "verify") {
        if (jobId && jobId !== latest.jobId) throw Error("Stale writer for previous operation");
        if (args.operationId && previous.id !== args.operationId) throw Error("Previous integration requires reconciliation: " + previous.id);
        if (conversationId !== TRUSTED_APP_CONTROL) assertRecoveryOwner(latest, conversationId);
        const outcome = await reconcileOperation(previous, mode, !!args.operationId || mode === "reconcile");
        if (outcome) return outcome;
      } else if (mode === "reconcile") throw Error("No accessible prior operation, or target is busy.");
      if (writers.some(writer => writer.scopeRecovery) && !latest?.ok)
        block("scope", "Scope recovery requires a successful continuation before integration.");
      if (latest?.failureKind === "input_integrity" || latest?.failureKind === "snapshot_changed")
        block(latest.failureKind, "Inspect changed inputs or worktree edits and verify again.");
      if (latest?.failureKind === "environment")
        block("environment", "Repair missing worktree dependencies and verify retained changes.");
      const grant = latest && projectGrant(policy, latest.originCwd || current.originRepoRoot);
      const configCheck = grant?.candidateVerification;
      const action = ["check", "verify"].includes(mode) ? args.targetMode ?? "apply" : mode;
      const eligible = latest?.controllerReviewable === true && latest.failureKind === "decision_required" &&
        latest.status === "failed" && latest.jobId === jobId && !!latest.outputSnapshot &&
        !latest.scopeRecovery && !latest.scopeViolations?.length && !latest.delivery?.missing?.length &&
        !!latest.delivery?.required?.length && writers.length === 1 && !latest.strictVerification &&
        !previous && action === "apply" && !!configCheck?.smoke?.length;
      if (decision && (!eligible || decision.snapshot !== latest.outputSnapshot))
        throw Error("Controller recovery is unavailable or stale. Preserve edits and inspect the latest check.");
      const savedDecision = latest?.candidate?.ok && latest.candidate.controllerDecision;
      const recovery = eligible && (decision || (savedDecision?.snapshot === latest.outputSnapshot && savedDecision));
      if (recovery) {
        const diff = await collectFrozenGitDiff(current.worktreePath, current.worktreeBase);
        if (!diff?.allChangedFiles || evaluatePathScope(diff.allChangedFiles,latest.scopePolicy,{
          repoRoot:current.worktreePath,cwd:latest.cwd,coordinateSpace:"repo",
        }).length) block("scope","Controller recovery requires a clean scope audit.");
        const checkpoint = await worktreeCheckpoint(current.worktreePath);
        if (checkpoint.fingerprint !== latest.outputSnapshot || checkpoint.overlap.length)
          block("snapshot","Recovery snapshot changed. Retain and review it.");
      }
      const deliveryGate = writers.some(writer => writer.delivery);
      if (deliveryGate) {
        if (!recovery && (!latest?.ok || !latest.outputSnapshot || latest.delivery?.ok === false))
          block("delivery", "Incomplete delivery: finish the required changes and verify the worktree before integration.");
        const previous = writers.slice(recovery ? 0 : 1).flatMap(writer => writer.delivery?.required ?? []);
        if (previous.length) {
          const combined = await collectFrozenGitDiff(current.worktreePath, current.worktreeBase);
          const missing = await missingDeliverables(previous, { head: current.worktreeBase, repoRoot: current.worktreePath },
            combined?.allChangedFiles, current.worktreeBase);
          if (missing.length) block("delivery", "Incomplete delivery: required changes missing from combined worktree: " + JSON.stringify(missing));
        }
      }
      const enforce = writers.some(record => record.strictVerification);
      if (enforce && (!latest?.ok || !latest.strictVerification || !latest.outputSnapshot ||
          !verificationPassed(latest)))
        block("verification", "Strict verification requires a successful verified writer on the current worktree.");
      blockers.push(...writerBlockers(writers, current, jobId, action)
        .filter(b => !recovery || b.code !== "writer_not_successful"));
      let expectedSnapshot = enforce || deliveryGate ? latest?.outputSnapshot : null;
      let manualChanges = false;
      if (latest?.ok && !expectedSnapshot && latest.outputSnapshot) {
        const checkpoint = await worktreeCheckpoint(current.worktreePath);
        expectedSnapshot = checkpoint.fingerprint;
        manualChanges = expectedSnapshot !== latest.outputSnapshot;
        if (manualChanges && latest.scopePolicy?.active) {
          const changes = await collectFrozenGitDiff(current.worktreePath, current.worktreeBase);
          if (!changes?.allChangedFiles || evaluatePathScope(changes.allChangedFiles, latest.scopePolicy, {
            repoRoot: current.worktreePath, cwd: latest.cwd, coordinateSpace: "repo",
          }).length) block("scope", "Manual changes need review: missing or out-of-scope change evidence.");
        }
      }
      if (latest?.environment?.tracked?.length) {
        try { await assertTrackedInputs(latest.originCwd || current.originRepoRoot, latest.environment.tracked); }
        catch (error) { block("input_drift", error.message); }
      }
      const risks = recovery ? ["controller_recovery"] : [];
      let candidate, plan;
      if (writers.some(w => w.highRisk)) risks.push("high_risk");
      if (writers.some(w => w.snapshotSources?.length)) risks.push("composition");
      if (configCheck?.always) risks.push("project_policy");
      if (configCheck?.paths?.length && !blockers.length) {
        const diff = await collectFrozenGitDiff(current.worktreePath, current.worktreeBase);
        const changed = diff?.allChangedFiles?.flatMap(file => typeof file === "string" ? [file] : [file.path, file.oldPath]);
        if (!changed || configCheck.paths.some(p => changed.some(name => name === p || name?.startsWith(p + "/"))))
          risks.push("shared_contract");
      }
      if (enforce && !blockers.length) {
        const target = await worktreeCheckpoint(current.originRepoRoot);
        if (target.dirty || target.headCommit !== current.worktreeBase) risks.push("target_drift");
      }
      const required = mode === "verify" || latest?.candidate != null || risks.includes("high_risk") ||
        Boolean(configCheck && risks.length);
      if (required && !blockers.length) {
        if (!configCheck) block("candidate_unavailable", "Configure trusted project candidateVerification or perform manual acceptance.");
        else {
          try {
            plan = await candidatePlan(latest, grant, action);
            if (!decision && latest.candidate?.key === plan.key && latest.candidate.ok) candidate = latest.candidate;
            if (!candidate && mode !== "verify")
              block("candidate_required", "Run mode=verify for this target, patch and contract.");
          } catch (error) { block("candidate_unavailable", error.message); }
        }
      }
      if (mode !== "check" && blockers.length) throw Error(blockers.map(b => b.reason).join(" "));
      const beforeWrite = async change => {
        const checkpoint = await worktreeCheckpoint(current.worktreePath);
        if (expectedSnapshot && checkpoint.fingerprint !== expectedSnapshot) throw Error("Source changed before apply.");
        const intent = await createIntent({ change, previous: known, job: latest, mode, snapshot: checkpoint.fingerprint,
          candidate, key: targetKey, root: current.originRepoRoot, dataDir, id: args.operationId });
        await assertTrackedInputs(latest.originCwd || current.originRepoRoot, latest.environment?.tracked);
        if (candidate) await assertCandidateCurrent(latest, grant, candidate, change);
        if ((await worktreeCheckpoint(current.worktreePath)).fingerprint !== checkpoint.fingerprint) throw Error("Source changed before apply.");
        intent.sourceHead = checkpoint.headCommit;
        operation = stateStore.saveOperation(intent);
      };
      const res = await integrateDetachedWorktree({
        worktreePath: current.worktreePath,
        originRepoRoot: current.originRepoRoot,
        worktreeBase: current.worktreeBase,
        dataDir: config.dataDir,
        mode: mode === "verify" ? "check" : mode, beforeWrite,
        expectedSnapshot: mode === "check" ? null : expectedSnapshot,
      });

      if (mode === "verify") {
        if (!res.ok || !res.sourceStable) throw Error(res.error || "Unstable source");
        originRepoLock.release();
        originRepoLock = null;
        if (!candidate) {
          verificationJob.phase = "verifying";
          persistJobState(verificationJob);
          try {
            candidate = await verifyCandidate(latest, grant, plan, config.dataDir, verificationJob.controller.signal);
          } catch (error) {
            candidate = { key: plan.key, mode: action, ok: false, error: error.message };
          }
          if (recovery) candidate.controllerDecision = {
            snapshot: latest.outputSnapshot, reason: displayCommand(recovery.reason).slice(0,600),
            verificationJobId: verificationJob.id, reviewedAt: new Date().toISOString(),
          };
          const [updated] = stateStore.patchJobsByPredicate(item => item.jobId === latest.jobId, item => { item.candidate = candidate; });
          if (!updated) throw Error("Could not persist candidate evidence");
          jobHistory.set(updated.jobId, updated);
        }
        Object.assign(res, { mode, applied: false, canApply: candidate.ok, verificationJobId: verificationJob.id });
        if (!candidate.ok) block("candidate_failed", candidate.error || "Candidate tests failed");
      }
      if (mode === "check" || mode === "verify") {
        if (!res.ok) block("git", res.error || "Git conflict check failed.");
        else if (!res.sourceStable || (expectedSnapshot && res.snapshot !== expectedSnapshot))
          block("snapshot", "Worktree changed since verification; re-run verification before integration.");
        res.canApply = blockers.length === 0;
        res.blockers = blockers;
        if (blockers.length) res.recovery = integrationRecovery(latest, blockers, res, eligible);
        res.ok = res.canApply;
        if (!res.ok) res.error = blockers.map(b => b.reason).join(" ");
        if (latest?.failureKind) res.failureKind = latest.failureKind;
        if (latest?.continuationPolicy && res.sourceStable && res.snapshot === latest.outputSnapshot)
          res.continueJobId = latest.jobId;
      }
      integrationPayload = {
        ...res, worktreePath: current.worktreePath, originRepoRoot: current.originRepoRoot,
        latestWriterId: latest?.jobId ?? null,
        operationId: operation?.id ?? null,
        risks, candidateRequired: required, candidate: candidate ?? null,
        ...(required && !candidate && blockers.every(b => b.code === "candidate_required") ? { next: { mode: "verify", targetMode: action, jobId: latest?.jobId, waitMs: 0 } } : {}),
        verificationScope: candidate?.ok ? "candidate" : manualChanges ? "manual_changes" : enforce ? "source" : "manual_acceptance",
        targetVerified: false,
        ...(jobId ? { jobId } : {}), ...(sessionKey ? { sessionKey } : {}),
        receiptSaved: false, cleanedUp: false, cleanupStatus: cleanupAfter ? "retained" : "not_requested",
      };
      if (res.applied && operation) {
        operation.after = await targetFacts(current.originRepoRoot, dataDir);
        operation.phase = "applied";
        stateStore.saveOperation(operation);
        if (operation.before.expected && operation.before.expected !== operation.after.tree) {
          integrationPayload.ok = false;
          integrationPayload.cleanupEligible = false;
          integrationPayload.error = "Target differs from the expected tree. Inspect the applied changes.";
        }
      }
      if (res.ok && res.applied && res.sourceStable) {
        const receipt = stateStore.recordWorktreeIntegration({
          operationId: operation.id,
          worktreeKey: targetKey,
          worktreePath: current.worktreePath,
          jobId,
          sessionKey,
          targetRepoRoot: current.originRepoRoot,
          mode,
          headCommit: res.headCommit,
          snapshot: res.snapshot,
        });
        operation.phase = "receipted";
        stateStore.saveOperation(operation);
        integrationPayload.receipt = receipt;
        integrationPayload.receiptSaved = Boolean(receipt);
        const nowIso = new Date().toISOString();
        const note = `integrated worktree changes into ${current.originRepoRoot} (mode=${mode}${res.noop ? ", noop" : ""})`;
        for (const rec of jobHistory.values()) {
          if (rec.worktreePath && normalizeCwdKey(rec.worktreePath) === targetKey) {
            rec.trace.push({ ts: nowIso, type: "worktree", text: note });
            if (rec.trace.length > MAX_TRACE_EVENTS) rec.trace.shift();
          }
        }
        stateStore.patchJobsByPredicate(
          (item) => item.worktreePath && normalizeCwdKey(item.worktreePath) === targetKey,
          (item) => {
            item.trace.push({ ts: nowIso, type: "worktree", text: note });
            if (item.trace.length > MAX_TRACE_EVENTS) item.trace.shift();
          }
        );
        if (candidate) {
          const check = await confirmTarget(latest, grant, candidate).catch(error => ({ ok: false, error: error.message }));
          integrationPayload.targetVerified = check.ok;
          integrationPayload.targetCheck = check;
          if (!check.ok) {
            integrationPayload.cleanupEligible = false;
            integrationPayload.ok = false;
            integrationPayload.error = check.error || "Applied. Target checks failed. Retain and inspect before further changes.";
          }
          stateStore.patchJobsByPredicate(item => item.jobId === latest.jobId, item => { item.targetCheck = check; });
        }
        operation.durationMs = Date.now() - operation.created;
        operation.targetCheck = integrationPayload.targetCheck;
        operation.phase = integrationPayload.ok ? "complete" : "target_review";
        stateStore.saveOperation(operation);
        shouldCleanup = cleanupAfter && integrationPayload.cleanupEligible && Boolean(receipt);
      }
      if (shouldCleanup && integrationPayload?.ok) {
        assertWorktreeIdle(current.worktreePath);
        await warmPool.evictByCwdPrefix(current.worktreePath);
        const confirmed = await worktreeCheckpoint(current.worktreePath);
        if (confirmed.fingerprint !== res.snapshot || confirmed.hasIgnored || confirmed.overlap.length) {
          throw new Error("Worktree changed after apply. Retained for inspection.");
        }
        const removedRes = await removeDetachedWorktree({
          originRepoRoot: current.originRepoRoot,
          worktreePath: current.worktreePath,
          dataDir: config.dataDir,
          force: confirmed.dirty,
        });
        integrationPayload.cleanedUp = Boolean(removedRes?.removed);
        operation.phase = removedRes.removed ? "cleaned" : "retained";
        stateStore.saveOperation(operation);
        integrationPayload.cleanupStatus = removedRes.removed ? "removed" : "retained";
        clearSessionWorktreeAtomic(current.worktreePath);
        for (const activeJob of jobs.values()) {
          if (activeJob.worktreePath && normalizeCwdKey(activeJob.worktreePath) === targetKey) activeJob.worktreePath = null;
        }
        const cleanIso = new Date().toISOString();
        for (const rec of jobHistory.values()) {
          if (rec.worktreePath && normalizeCwdKey(rec.worktreePath) === targetKey) {
            rec.worktreePath = null;
            rec.updatedAt = cleanIso;
            rec.trace.push({ ts: cleanIso, type: "worktree", text: `removed detached worktree ${current.worktreePath} (cleanupAfter)` });
            if (rec.trace.length > MAX_TRACE_EVENTS) rec.trace.shift();
          }
        }
        stateStore.patchJobsByPredicate(
          (item) => item.worktreePath && normalizeCwdKey(item.worktreePath) === targetKey,
          (item) => {
            item.worktreePath = null;
            item.trace.push({ ts: cleanIso, type: "worktree", text: `removed detached worktree ${current.worktreePath} (cleanupAfter)` });
            if (item.trace.length > MAX_TRACE_EVENTS) item.trace.shift();
          }
        );
      }
    } catch (error) {
      if (!integrationPayload?.applied) throw error;
      integrationPayload.ok = false;
      integrationPayload.error = `Changes already applied; do not reapply. ${error.message}`;
    } finally {
      if (originRepoLock?.acquired) originRepoLock.release();
      wtLock.release();
    }

    return {
      isError: !integrationPayload.ok,
      content: [{ type: "text", text: JSON.stringify(integrationPayload, null, 2) }],
      structuredContent: integrationPayload,
    };
  };

  const handleWorktreeCleanup = async (args, conversationId) => {
    const jobId = typeof args.jobId === "string" && args.jobId.trim() ? args.jobId.trim() : null;
    const sessionKey = args.sessionKey !== undefined && args.sessionKey !== null ? validateSessionKey(args.sessionKey) : null;
    if (args.force !== undefined && typeof args.force !== "boolean") {
      throw new Error("subagent_worktree_cleanup: force must be a boolean");
    }
    if (!jobId && !sessionKey) {
      throw new Error("subagent_worktree_cleanup: specify jobId or sessionKey");
    }

    const resolveTarget = () =>
      resolveOwnedWorktreeTarget({
        jobId,
        sessionKey,
        conversationId,
        toolName: "subagent_worktree_cleanup",
      });

    const initial = resolveTarget();
    if (!initial.worktreePath) {
      return {
        content: [{ type: "text", text: JSON.stringify({ removed: false, message: "No detached worktree is attached to this job/session." }, null, 2) }],
      };
    }

    const targetKey = normalizeCwdKey(initial.worktreePath);
    const lock = acquireWorktreeLock(initial.worktreePath, "cleanup_worktree");
    try {
      const { worktreePath, originRepoRoot, worktreeBase, threadId } = resolveTarget();
      if (!worktreePath || normalizeCwdKey(worktreePath) !== targetKey || threadId !== initial.threadId) {
        throw new Error("subagent_worktree_cleanup: worktree registration changed; retry the request");
      }
      assertWorktreeIdle(worktreePath);
      for (const record of sessions.exportRecords()) {
        if (record.worktreePath && normalizeCwdKey(record.worktreePath) === targetKey) {
          assertSessionConversationScope(record, conversationId, `Session "${record.sessionKey ?? record.threadId}"`);
        }
      }

      // Guard against silent loss of committed worktree revisions or failed inspection when force=false
      if (args.force !== true && fs.existsSync(worktreePath)) {
        const op = stateStore.lastOperation(targetKey);
        if (op && !["complete", "cleaned", "retained"].includes(op.phase))
          throw Error("Pending integration or target acceptance. Reconcile the operation before cleanup.");
        if (worktreeWriters(targetKey)[0]?.scopeRecovery)
          throw Error("Pending scope recovery. Continue first or explicitly discard with force: true.");
        const inspection = await inspectWorktreeChanges({ worktreePath, worktreeBase });
        if (inspection.inspectionFailed) {
          throw new Error(
            `subagent_worktree_cleanup: failed to inspect detached worktree state (${inspection.inspectionError || "git error"}); pass force: true to override.`
          );
        }
        if (inspection.hasUnmergedCommits) {
          const receipt = stateStore.getWorktreeIntegration(targetKey);
          const alreadyIntegrated = receipt?.headCommit === inspection.headCommit && receipt?.snapshot &&
            (await worktreeCheckpoint(worktreePath)).fingerprint === receipt.snapshot;
          if (!alreadyIntegrated) {
            const commitList = inspection.unmergedCommits.slice(0, 5).map((c) => c.sha.slice(0, 8)).join(", ");
            throw new Error(
              `subagent_worktree_cleanup: detached worktree has ${inspection.unmergedCommitCount} unintegrated commit(s) beyond base (${commitList}). Call subagent_worktree_integrate first, or pass force: true to discard committed work.`
            );
          }
        }
      }

      // Drain warm workers in this server before removing the directory.
      await warmPool.evictByCwdPrefix(worktreePath);

      if (args.force === true && fs.existsSync(worktreePath)) {
        const writer = worktreeWriters(targetKey)[0];
        if (writer) assertJobConversationScope(writer, conversationId);
        await requireDiscardApproval(config.dataDir, writer, stateStore.getWorktreeIntegration(targetKey),
          stateStore.lastOperation(targetKey));
      }
      const res = await removeDetachedWorktree({
        originRepoRoot,
        worktreePath,
        dataDir: config.dataDir,
        force: args.force === true,
      });

      // Update all records attached to the verified worktree path.
      clearSessionWorktreeAtomic(worktreePath);
      for (const job of jobs.values()) {
        if (job.worktreePath && normalizeCwdKey(job.worktreePath) === targetKey) job.worktreePath = null;
      }
      const nowIso = new Date().toISOString();
      for (const rec of jobHistory.values()) {
        if (rec.worktreePath && normalizeCwdKey(rec.worktreePath) === targetKey) {
          rec.worktreePath = null;
          rec.updatedAt = nowIso;
          rec.trace.push({ ts: nowIso, type: "worktree", text: `removed detached worktree ${worktreePath}` });
          if (rec.trace.length > MAX_TRACE_EVENTS) rec.trace.shift();
        }
      }
      stateStore.patchJobsByPredicate(
        (item) => item.worktreePath && normalizeCwdKey(item.worktreePath) === targetKey,
        (item) => {
          item.worktreePath = null;
          item.trace.push({ ts: nowIso, type: "worktree", text: `removed detached worktree ${worktreePath}` });
          if (item.trace.length > MAX_TRACE_EVENTS) item.trace.shift();
        }
      );

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                removed: res.removed,
                ...(res.alreadyRemoved ? { alreadyRemoved: true } : {}),
                worktreePath: res.worktreePath,
                ...(jobId ? { jobId } : {}),
                ...(sessionKey ? { sessionKey } : {}),
              },
              null,
              2
            ),
          },
        ],
      };
    } finally {
      lock.release();
    }
  };

  const handleDirect = async (args, requestSignal, reportProgress, conversationId, internalOpts = {}) => {
    const prompt = typeof args?.prompt === "string" ? args.prompt : "";
    if (!prompt.trim()) {
      throw new Error("subagent_direct: prompt is required");
    }
    const cwd = args?.cwd ? assertUsableCwd(args.cwd, "cwd") : process.cwd();
    const model =
      typeof args?.model === "string" && args.model.trim()
        ? args.model.trim()
        : strataConfig.model;
    if (parseModelRequest(model).family === "luna") {
      throw new Error("subagent_direct is local-only. Use subagent_delegate for relay Luna.");
    }
    const reasoningEffort = normalizeLocalReasoningEffort(
      args?.reasoningEffort,
      DEFAULT_DIRECT_REASONING_EFFORT
    );
    const reasoningBudgetTokens =
      args?.reasoningBudgetTokens !== undefined ? Number(args.reasoningBudgetTokens) : undefined;
    if (reasoningBudgetTokens !== undefined && (!Number.isFinite(reasoningBudgetTokens) || reasoningBudgetTokens < 0)) {
      throw new Error(`subagent_direct: reasoningBudgetTokens must be a non-negative number (got ${JSON.stringify(args?.reasoningBudgetTokens)})`);
    }
    const maxTokens = args?.maxTokens !== undefined ? Number(args.maxTokens) : DEFAULT_DIRECT_MAX_TOKENS;
    const temperature = args?.temperature !== undefined ? Number(args.temperature) : 0;
    const responseFormat = args?.responseFormat === "json_object" ? "json_object" : "text";
    const timeoutSec = args?.timeoutSec !== undefined ? Number(args.timeoutSec) : 300;
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
      throw new Error(`subagent_direct: timeoutSec must be positive (got ${JSON.stringify(args?.timeoutSec)})`);
    }
    const sessionKey = args?.sessionKey !== undefined ? validateSessionKey(args.sessionKey) : null;
    const waitMs = clampWaitMs(args.waitMs, config.defaultWaitMs);
    const deadlineAt = Date.now() + timeoutSec * 1000;
    requestSignal?.throwIfAborted();
    const loadedFiles = loadDirectContextFiles(args?.files, cwd, { toolName: "subagent_direct" });
    const upstreamArtifacts = loadUpstreamArtifacts(args?.upstreamJobIds, conversationId, "subagent_direct", args.selectedEvidence);
    const effectiveDirectPrompt =
      upstreamArtifacts.length > 0 ? composeGuardedPrompt(prompt, { upstreamArtifacts }) : prompt;
    const job = createJob({
      id: internalOpts.preallocatedJobId ?? null,
      batchId: internalOpts.batchId ?? null,
      controller: internalOpts.externalController ?? null,
      kind: "direct",
      dataPolicy: combineDataPolicy(args.dataPolicy, ...upstreamArtifacts.map(a => a.dataPolicy),
        deniesRelay(policy, cwd) ? "no-relay" : null),
      scopeSource: internalOpts.scopeSource,
      deadlineAt,
      cwd,
      conversationId,
      sessionKey,
      model,
      route: "local",
      routeReason: "local_strata_direct",
      routeEstimate: null,
      reasoningEffort,
      sandbox: "read-only",
      upstreamJobIds: upstreamArtifacts.map((a) => a.jobId),
      prompt,
    });
    job.mode = "direct";
    job.upstreamLabels = upstreamArtifacts.map((a) => `${a.jobId}@${a.sha256 || "meta"}`);

    const runDirect = async () => {
      let lease;
      let directSessionLease = null;
      try {
        appendTrace(job, "routing", `channel=local-direct, model=${model}, effort=${reasoningEffort}, files=${loadedFiles.length}, sessionKey=${sessionKey || "ephemeral"}`);
        const signal = signalUntilDeadline(job.controller.signal, deadlineAt);
        if (sessionKey) {
          directSessionLease = stateStore.tryAcquireSessionLock(`direct:${sessionKey}`, { jobId: job.id, cwd });
          if (!directSessionLease.acquired) {
            throw new Error(`subagent_direct: sessionKey "${sessionKey}" already has an active direct turn (${directSessionLease.holder?.jobId ?? "running"})`);
          }
        }
        pruneDirectSessions();
        let existingDirect = sessionKey ? stateStore.getDirectSession(sessionKey) ?? null : null;
        if (sessionKey && !existingDirect) {
          directSessions.delete(sessionKey);
        }
        if (existingDirect && Date.now() - Number(existingDirect.lastUsedAt || 0) >= DIRECT_SESSION_TTL_MS) {
          if (sessionKey) stateStore.deleteDirectSession(sessionKey);
          directSessions.delete(sessionKey);
          existingDirect = null;
        }
        assertSessionConversationScope(existingDirect, conversationId, `subagent_direct: sessionKey "${sessionKey}"`);
        if (existingDirect && !args.resetSession) job.dataPolicy = combineDataPolicy(job.dataPolicy, existingDirect.dataPolicy);
        if (existingDirect && args.resetSession !== true && args?.cwd && existingDirect.cwd) {
          if (normalizeCwdKey(existingDirect.cwd) !== normalizeCwdKey(cwd)) {
            throw new Error(
              `subagent_direct: session cwd mismatch for "${sessionKey}" (expected "${existingDirect.cwd}", got "${cwd}")`
            );
          }
        }
        job.phase = "waiting_for_strata";
        job.timings = {};
        lease = await acquireStrataSlot(job.id, `direct:${model}`, signal);
        const acquiredAt = Date.now();
        job.timings.slotWaitMs = acquiredAt - job.startedAt;
        signal.throwIfAborted();
        if (existingDirect) {
          directSessions.delete(sessionKey);
          if (args.resetSession === true) {
            stateStore.deleteDirectSession(sessionKey);
            existingDirect = null;
          } else {
            existingDirect.lastUsedAt = Date.now();
            directSessions.set(sessionKey, existingDirect);
          }
        }
        const health = await ensureStrataReady(signal, (message) => notifyProgress(job, message));
        if (health.autoStarted) appendTrace(job, "lifecycle", `auto-started local Strata Qwen4 in ${health.bootMs ?? 0}ms`);
        job.timings.readinessMs = Date.now() - acquiredAt;
        job.dispatched = true;
        persistJobState(job, { required: true });
        const res = await runLocalDirectTurn({
          prompt: effectiveDirectPrompt,
          systemPrompt: typeof args?.systemPrompt === "string" ? args.systemPrompt : "",
          files: loadedFiles,
          priorMessages: existingDirect?.messages ?? null,
          model,
          baseUrl: strataConfig.baseUrl,
          reasoningEffort,
          reasoningBudgetTokens,
          maxTokens,
          temperature,
          responseFormat,
          timeoutMs: remainingTimeMs(deadlineAt),
          signal: job.controller.signal,
          onProgress: ({ phase }) => recordTelemetry(job, { type: "heartbeat", phase }),
        });

        job.timings.turnMs = res.durationMs;
        job.timings.firstTokenMs = res.ttftMs ?? null;
        job.timings.bootMs = health.bootMs ?? null;
        if (!res.timedOut && !res.aborted && sessionKey && Array.isArray(res.messages) && res.ok) {
          const nextDirectRecord = {
            sessionKey,
            messages: res.messages,
            dataPolicy: job.dataPolicy,
            cwd,
            model,
            lastUsedAt: Date.now(),
            conversationId: existingDirect?.conversationId ?? conversationId ?? null,
          };
          directSessions.delete(sessionKey);
          directSessions.set(sessionKey, nextDirectRecord);
          pruneDirectSessions();
          stateStore.upsertDirectSession(nextDirectRecord, {
            maxSessions: MAX_DIRECT_SESSIONS,
            ttlMs: DIRECT_SESSION_TTL_MS,
          });
        }

        const usage = res.usage || null;
        const inTok = usage?.input_tokens ?? 0;
        const cachedTok = usage?.cached_input_tokens ?? 0;
        const outTok = usage?.output_tokens ?? 0;
        const reasonTok = usage?.reasoning_output_tokens ?? 0;
        const hitPct = inTok > 0 ? ((cachedTok / inTok) * 100).toFixed(1) : "0.0";
        const reasonPct = outTok > 0 ? ((reasonTok / outTok) * 100).toFixed(1) : "0.0";
        job.tokenUsage = usage
          ? {
              inputTokens: inTok,
              cachedInputTokens: cachedTok,
              uncachedInputTokens: Math.max(0, inTok - cachedTok),
              outputTokens: outTok,
              reasoningOutputTokens: reasonTok,
              contextWindow: health.maxContext || 524288,
            }
          : null;
        job.estimatedCostUsd = 0;

        const ok = res.ok && !res.timedOut && !res.aborted;
        const details = [...(res.errors ?? [])];
        if (res.timedOut) details.unshift("Direct turn timed out.");
        if (res.aborted) details.unshift("Direct turn was cancelled.");
        if (!ok && !details.length) details.push("Direct turn failed.");
        if (res.truncated) details.push(`Response truncated at the output token limit (finishReason: ${res.finishReason ?? "length"}).`);
        saveHandoff(job, {
          jobId: job.id,
          conversationId: job.conversationId,
          kind: "direct",
          model,
          route: "local",
          complete: res.complete === true,
          usableAsInput: ok,
          cwd,
          diffStat: "",
          changedFiles: [],
          finalMessage: res.finalMessage || "",
        });
        const t = res.timings || {};
        const speedParts = [];
        if (t.promptPerSecond) speedParts.push(`prefill=${t.promptPerSecond} tok/s`);
        if (t.decodePerSecond) speedParts.push(`decode=${t.decodePerSecond} tok/s`);
        if (t.mtpAcceptPct !== null && t.mtpAcceptPct !== undefined) speedParts.push(`MTP=${t.mtpAcceptPct}%`);
        if (res.ttftMs !== null && res.ttftMs !== undefined) speedParts.push(`TTFT=${(res.ttftMs / 1000).toFixed(2)}s`);

        const headerLines = [
          `[Model: ${model} | Mode: direct | Reasoning: ${reasoningEffort} | Duration: ${(res.durationMs / 1000).toFixed(2)}s${sessionKey ? ` | Session: ${sessionKey}` : ""} | Job: ${job.id}]`,
          `[Route: local-direct (${model}) | Billing: Local ($0)]`,
          `[Tokens: input=${inTok}, cached=${cachedTok} (${hitPct}% hit), output=${outTok}, reasoning=${reasonTok} (${reasonPct}% of out)${speedParts.length ? ` | ${speedParts.join(", ")}` : ""}]`,
          ...(job.upstreamLabels.length > 0 ? [`[UpstreamHandoff] ${job.upstreamLabels.join(", ")}`] : []),
        ];
        const directResult = {
          isError: !ok,
          content: [
            {
              type: "text",
              text: `${headerLines.join("\n")}\n\n${[res.finalMessage, ...details].filter(Boolean).join("\n\n") || "(empty response)"}`,
            },
          ],
        };
        settleJobOutcome(job, {
          status: jobStatus(res),
          ok,
          error: details.join("; ") || null,
          resultPayload: directResult,
        });
        return directResult;
      } catch (err) {
        const msg = err?.message || String(err);
        const directErrResult = { isError: true, content: [{ type: "text", text: `subagent_direct error: ${msg}` }] };
        settleJobOutcome(job, {
          status: jobErrorStatus(err, job.controller.signal),
          ok: false,
          error: msg,
          resultPayload: directErrResult,
        });
        return directErrResult;
      } finally {
        lease?.release();
        directSessionLease?.release();
      }
    };

    return respondWithJob(job, runDirect, waitMs, requestSignal, reportProgress, {
      returnJobHandleOnly: internalOpts.returnJobHandleOnly === true,
    });
  };

  const handleReview = async (args, requestSignal, reportProgress, conversationId, internalOpts = {}) => {
    validateAuditRequest(args, "review");
    const cwd = assertUsableCwd(args.cwd || process.cwd(), "cwd");
    const waitMs = clampWaitMs(args.waitMs, config.defaultWaitMs);
    const timeoutSec = args.timeoutSec ?? 300;
    if (timeoutSec <= 0) throw new Error("subagent_review: timeoutSec must be positive");
    const deadlineAt = Date.now() + timeoutSec * 1000;
    const explicitModelPassed = args.model !== undefined;
    if (explicitModelPassed) parseModelRequest(args.model);
    const requestedRoute = normalizeRoute(args.route);
    const reasoningEffort = normalizeReasoningEffort(args.reasoningEffort, DEFAULT_AUDIT_REASONING_EFFORT);
    const upstreamArtifacts = loadUpstreamArtifacts(args.upstreamJobIds, conversationId, "subagent_review", args.selectedEvidence);
    const dataPolicy = combineDataPolicy(args.dataPolicy, ...upstreamArtifacts.map(a => a.dataPolicy),
      deniesRelay(policy, internalOpts.reviewSource?.originRepoRoot || cwd) ? "no-relay" : null);
    const effectiveReviewPrompt =
      upstreamArtifacts.length > 0
        ? composeGuardedPrompt(args.prompt || "Review the changes against upstream context.", { upstreamArtifacts })
        : args.prompt;

    const worktreesRoot = normalizeCwdKey(resolveWorktreesRoot(config.dataDir));
    const relativeReviewCwd = path.relative(worktreesRoot, normalizeCwdKey(cwd));
    const reviewWorktreePath =
      relativeReviewCwd && !isOutsideRelativePath(relativeReviewCwd)
        ? path.join(worktreesRoot, relativeReviewCwd.split(path.sep, 1)[0])
        : null;
    const reviewWorktreeLock = reviewWorktreePath ? acquireWorktreeLock(reviewWorktreePath, "review") : null;
    let reviewHeldByJob = false;

    try {
      if (reviewWorktreeLock) assertWorktreeIdle(reviewWorktreePath);
      const initialRouting = await resolveTaskRouting({
        dataPolicy,
        requestSignal,
        deadlineAt,
        taskType: args.taskType,
        requestedModel: args.model,
        explicitModelPassed,
        route: requestedRoute,
        reasoningEffort,
        sandbox: "read-only",
        kind: "review",
        promptChars: typeof effectiveReviewPrompt === "string" ? effectiveReviewPrompt.length : 0,
      });
      if (internalOpts.reviewSource) {
        const source = internalOpts.reviewSource;
        if (!reviewWorktreeLock || (await worktreeCheckpoint(source.worktreePath)).fingerprint !== source.outputSnapshot) {
          throw new Error("Upstream review snapshot changed; refresh the dependency before reviewing.");
        }
      }
      const effectiveReviewEffort =
        initialRouting.channel === "local"
          ? normalizeLocalReasoningEffort(args.reasoningEffort, DEFAULT_LOCAL_REASONING_EFFORT)
          : reasoningEffort;

      const { job, routing: reservedRouting } = await reserveJob(initialRouting, (reserved) => createJob({
        deadlineAt,
        scopeSource: internalOpts.scopeSource,
        id: internalOpts.preallocatedJobId ?? null,
        batchId: internalOpts.batchId ?? null,
        controller: internalOpts.externalController ?? null,
        kind: "review",
        cwd,
        conversationId,
        model: reserved.model,
        dataPolicy,
        requestedModel: reserved.requestedModel,
        route: reserved.channel,
        routeReason: reserved.reason,
        routeEstimate: reserved.estimate
          ? {
              estimated5hPct: reserved.estimate.estimated5hPct,
              estimatedWeeklyPct: reserved.estimate.estimatedWeeklyPct,
            }
          : null,
        reasoningEffort: effectiveReviewEffort,
        sandbox: "read-only",
        worktreePath: reviewWorktreePath,
        worktreeBase: internalOpts.reviewSource?.worktreeBase ?? null,
        upstreamJobIds: upstreamArtifacts.map((a) => a.jobId),
        prompt: typeof args.prompt === "string" && args.prompt.trim() ? args.prompt : "[Git Code Review]",
      }), signalUntilDeadline(requestSignal ?? internalOpts.externalController?.signal, deadlineAt));
      job.upstreamLabels = upstreamArtifacts.map((a) => `${a.jobId}@${a.sha256 || "meta"}`);

      if (reservedRouting.channel !== "local") attachNetwork(job, deadlineAt, 0);
      const runReview = async () => {
        let activeRouting = reservedRouting;
        let localSlotLease = null;
        try {
          appendTrace(
            job,
            "routing",
            `channel=${activeRouting.channel}, model=${activeRouting.model}, reason=${activeRouting.reason} — ${activeRouting.reasonDetail}`
          );
          appendTrace(job, "lifecycle", `review start: model=${activeRouting.model}, route=${activeRouting.channel}, effort=${effectiveReviewEffort}`);
          let localReviewOverrides = [];
          if (activeRouting.channel === "local") {
            const signal = signalUntilDeadline(job.controller.signal, deadlineAt);
            localSlotLease = await acquireStrataSlot(job.id, `review:${activeRouting.model}`, signal);
            const health = await ensureStrataReady(signal, (message) => notifyProgress(job, message));
            localReviewOverrides = localProviderOverrides(health, activeRouting.model);
          }
          job.controller.signal.throwIfAborted();
          const reviewEventHandler = (evt) => {
            const message = evt.type === "error" ? evt.message : evt.type === "turn.failed" ? evt.error?.message :
              evt.item?.type === "error" ? evt.item.message : null;
            if (message) job.network?.observe({ type: "error", message });
            if (evt.type === "item.started" && evt.item?.type !== "error") job.network?.close(true);
            if (evt.type === "error" || evt.type === "turn.failed" ||
                (evt.type === "item.completed" && evt.item?.type === "error")) {
              const diagnostic = reviewDiagnostic(message);
              appendTrace(job, diagnostic.type, diagnostic.text);
              return;
            }
            if (evt.type === "item.completed" && evt.item?.type) {
              const kind = evt.item.type === "command_execution" ? "commandExecution" : evt.item.type;
              const detail =
                typeof evt.item.command === "string" ? displayCommand(evt.item.command).slice(0, 600) : undefined;
              recordTelemetry(job, {
                type: "activity",
                itemId: evt.item.id ?? randomUUID(),
                kind,
                phase: "completed",
                ...(detail ? { detail } : {}),
              });
            } else if (evt.type === "turn.completed") {
              recordTelemetry(job, { type: "heartbeat", phase: "streaming" });
            }
          };
          const runReview = async (options) => {
            options = { ...options, auditContext: args.auditContext };
            if (!config.customArgv) return runCodexReview(options);
            const handle = await startAppServerTurn({
              ...options, prompt: planReview(options).instructions, customArgv: config.customArgv, sandbox: "read-only",
              ephemeral: true, deadlineAt, providerChannel: activeRouting.channel,
              onDiagnostic: (event) => recordTelemetry(job, event),
            });
            job.activeHandle = handle;
            return handle.result;
          };
          let reviewSpent = 0;
          const reviewTurn = async options => {
            executionAccess(policy, cwd, {}, activeRouting.channel);
            if (internalOpts.reviewSource?.originRepoRoot) {
              executionAccess(policy, internalOpts.reviewSource.originRepoRoot, {}, activeRouting.channel);
            }
            const run = async () => {
              job.controller.signal.throwIfAborted();
              const tracker = beginAttempt(job, activeRouting, effectiveReviewEffort, reviewSpent);
              const result = await runReview({ ...options, timeoutMs: remainingTimeMs(deadlineAt) });
              reviewSpent += endAttempt(job, tracker, result);
              if (!result.ok && !job.network?.snapshot().reconnecting && networkReason(result.errors?.at(-1))) {
                job.network?.observe({ type: "error", message: result.errors.at(-1) });
              }
              job.network?.close(result.ok);
              return result;
            };
            let result = await run();
            if (!isUsageLimitFailure(result) && canRetryReview(result, deadlineAt - Date.now(), activeRouting.channel)) {
              await delayRetry(2000, undefined, { signal: job.controller.signal });
              job.controller.signal.throwIfAborted();
              remainingTimeMs(deadlineAt);
              job.network.retry();
              result = await run();
            }
            return result;
          };
          let res = await reviewTurn({
            cwd,
            uncommitted: args.uncommitted ?? true,
            base: args.base,
            commit: args.commit,
            prompt: effectiveReviewPrompt,
            model: activeRouting.model,
            reasoningEffort: effectiveReviewEffort,
            extraConfigOverrides: localReviewOverrides,
            timeoutMs: remainingTimeMs(deadlineAt),
            signal: job.controller.signal,
            onEvent: reviewEventHandler,
          });
          if (activeRouting.channel === "subscription") {
            quotaCache.invalidate();
            if (
              !res.ok &&
              isUsageLimitFailure(res) &&
              activeRouting.requestedRoute !== "subscription" &&
              activeRouting.fallbackRelayModel &&
              Date.now() < deadlineAt &&
              !job.controller.signal.aborted
            ) {
              void quotaCache.refreshLive().catch(() => null);
              const failedOfficialModel = activeRouting.model;
              const failoverModel = activeRouting.fallbackRelayModel;
              activeRouting = {
                ...activeRouting,
                channel: "relay",
                model: failoverModel,
                failoverFrom: failedOfficialModel,
                reason: "runtime_usage_limit_failover",
                reasonDetail: `Official Plus subscription (${failedOfficialModel}) hit usage limit during review; auto-retried on ${failoverModel}.`,
              };
              job.model = failoverModel;
              job.route = "relay";
              job.routeReason = activeRouting.reason;
              job.routeEstimate = null;
              persistJobState(job);
              appendTrace(
                job,
                "routing",
                `usage limit hit on ${failedOfficialModel} during read-only review; auto-retrying on relay ${failoverModel}`
              );
              job.controller.signal.throwIfAborted();
              res = await reviewTurn({
                cwd,
                uncommitted: args.uncommitted ?? true,
                base: args.base,
                commit: args.commit,
                prompt: effectiveReviewPrompt,
                model: failoverModel,
                reasoningEffort,
                timeoutMs: remainingTimeMs(deadlineAt),
                signal: job.controller.signal,
                onEvent: reviewEventHandler,
              });
            } else {
              void captureMeasuredQuotaUsage(job, activeRouting.quota);
            }
          }
          if (internalOpts.reviewSource && (await worktreeCheckpoint(internalOpts.reviewSource.worktreePath)).fingerprint !== internalOpts.reviewSource.outputSnapshot) {
            throw new Error("Worktree changed during review; the result does not certify this snapshot.");
          }
          const estimatedCostUsd =
            activeRouting.channel === "subscription" || activeRouting.channel === "local"
              ? 0
              : job.attempts.some(a => a.route === "relay" && a.estimatedCostUsd == null)
                ? null : activeRouting.channel === "relay" ? reviewSpent : estimateMagpieCostUsd(res.model, res.usage);
          job.estimatedCostUsd = estimatedCostUsd;
          saveHandoff(job, {
            jobId: job.id,
            conversationId: job.conversationId,
            kind: "review",
            model: res.model,
            route: activeRouting.channel,
            cwd,
            worktreePath: job.worktreePath,
            diffStat: "",
            changedFiles: [],
            usableAsInput: res.ok,
            finalMessage: res.finalMessage || "",
          });
          const reviewResult = formatCompletedTurnResult(res, {
            jobId: job.id,
            estimatedCostUsd,
            routing: activeRouting,
            upstreamLabels: job.upstreamLabels,
          });
          settleJobOutcome(job, {
            status: jobStatus(res),
            ok: res.ok,
            error: res.ok ? null : res.errors?.join("; ") || "review failed",
            resultPayload: reviewResult,
          });
          return reviewResult;
        } catch (err) {
          const msg = err?.message || String(err);
          const reviewErrResult = {
            isError: true,
            content: [{ type: "text", text: `Subagent review error: ${msg}` }],
          };
          settleJobOutcome(job, {
            status: jobErrorStatus(err, job.controller.signal),
            ok: false,
            error: msg,
            resultPayload: reviewErrResult,
          });
          return reviewErrResult;
        } finally {
          localSlotLease?.release();
        }
      };

      const response = respondWithJob(job, runReview, waitMs, requestSignal, reportProgress, {
        returnJobHandleOnly: internalOpts.returnJobHandleOnly === true,
      });
      if (reviewWorktreeLock && job.done) {
        reviewHeldByJob = true;
        reviewWorktreeLock.updateJobId(job.id);
        const release = () => reviewWorktreeLock.release();
        void job.done.then(release, release);
      }
      return response;
    } finally {
      if (!reviewHeldByJob) reviewWorktreeLock?.release();
    }
  };

  const handleBatch = async (args, requestSignal, reportProgress, conversationId, scopeSource) => {
    requestSignal?.throwIfAborted();
    const controls = args;
    let recovery, parent;
    if (args.action === "resume" || args.action === "close") {
      const allowed = ["runId", "action", "waitMs", ...(args.action === "close" ? ["acceptance"] : ["retryReadOnly", "replacements"])];
      if (!args.runId || Object.keys(args).some(name => !allowed.includes(name)))
        throw Error("Recovery requires a runId without new task definitions.");
      stateStore.recoverOrphanedJobs();
      recovery = stateStore.getRun(args.runId, true);
      assertRecoveryOwner(recovery, conversationId);
      if (args.action === "close") return existingRunResponse(stateStore.closeRun(args.runId, args.acceptance));
      if (!recovery.plan) throw Error("Original inputs unavailable. Submit a new version with missing inputs.");
      if (!["paused","blocked"].includes(recovery.state)) throw Error("Run is active or already finished");
      args = { ...recovery.plan, waitMs: 0 };
    } else if (args.runId || args.replacements || args.retryReadOnly || args.acceptance) {
      throw Error("Use the matching explicit resume or close action.");
    } else if (args.parentRunId) {
      parent = stateStore.getRun(args.parentRunId);
      assertRecoveryOwner(parent, conversationId);
    }
    if (args.requestKey !== undefined && !/^[a-zA-Z0-9_.:-]{1,120}$/.test(args.requestKey))
      throw Error("Use a stable requestKey of 1-120 identifier characters");
    if (args.criteria && (args.criteria.length > 24 || args.criteria.some(c => c.length > 500)))
      throw Error("Supply up to 24 acceptance criteria, 500 characters each");
    const version = args.version ?? 1;
    if (!Number.isSafeInteger(version) || version < 1) throw Error("Invalid requirement version");
    const rawTasks = args.tasks;
    if (!Array.isArray(rawTasks) || rawTasks.length === 0 || rawTasks.length > 12) {
      throw new Error("subagent_batch: tasks must be an array of 1..12 task definitions");
    }
    const defaultCwd = assertUsableCwd(args.cwd || process.cwd(), "cwd");
    const sharedContracts = Array.isArray(args.contractFiles) ? args.contractFiles : undefined;
    const maxConcurrencyRaw = args.maxConcurrency ?? 3;
    if (!Number.isFinite(maxConcurrencyRaw) || maxConcurrencyRaw < 1 || maxConcurrencyRaw > 8) {
      throw new Error("subagent_batch: maxConcurrency must be between 1 and 8");
    }
    if (!Number.isInteger(maxConcurrencyRaw)) throw new Error("subagent_batch: maxConcurrency must be an integer");
    const maxConcurrency = maxConcurrencyRaw;
    const failFast = args.failFast === true;
    const parallelScouts = rawTasks.length > 1 && rawTasks.every(t => t?.preset === "scout");
    const waitMs = clampWaitMs(args.waitMs, parallelScouts ? 0 : config.defaultWaitMs);

    // 1. Upfront validation of task IDs, fields, and acyclic dependsOn graph
    const STEP_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
    const taskById = new Map();
    let writeTaskCount = 0;
    for (let i = 0; i < rawTasks.length; i += 1) {
      const t = rawTasks[i];
      if (!t || typeof t !== "object" || typeof t.id !== "string" || !STEP_ID_RE.test(t.id.trim())) {
        throw new Error(`subagent_batch: tasks[${i}].id must match ${STEP_ID_RE.source}`);
      }
      const stepId = t.id.trim();
      if (taskById.has(stepId)) {
        throw new Error(`subagent_batch: duplicate task id "${stepId}"`);
      }
      const kind = t.kind ?? "delegate";
      validateDelegateOptions(resolveVerification(t, projectGrant(policy, assertUsableCwd(t.cwd ?? defaultCwd, "cwd"))), kind === "delegate");
      if (!["delegate", "direct", "review"].includes(kind)) {
        throw new Error(`subagent_batch: task "${stepId}" has unsupported kind "${String(kind)}"`);
      }
      if ((kind === "delegate" || kind === "direct") && (typeof t.prompt !== "string" || !t.prompt.trim())) {
        throw new Error(`subagent_batch: task "${stepId}" (kind=${kind}) requires a non-empty prompt`);
      }
      if (t.cwd !== undefined) {
        assertUsableCwd(t.cwd, `tasks[${i}].cwd`);
      }
      const sandbox = kind === "delegate" ? (t.sandbox ?? "read-only") : "read-only";
      if (kind === "delegate" && sandbox === "workspace-write") {
        writeTaskCount += 1;
      }
      const normalizedPreset = t.preset !== undefined ? normalizePreset(t.preset) : "default";
      if (kind !== "delegate" && normalizedPreset !== "default") {
        throw new Error(
          `subagent_batch: task "${stepId}" (kind=${kind}) does not support preset '${normalizedPreset}' (supported for kind='delegate' only)`
        );
      }
      validateAuditRequest(t, kind);
      if (normalizedPreset === "tdd-hardening" && sandbox !== "workspace-write") {
        throw new Error(`subagent_batch: task "${stepId}" preset 'tdd-hardening' requires sandbox: 'workspace-write'`);
      }
      if (normalizedPreset === "scout" && sandbox !== "read-only") {
        throw new Error(`subagent_batch: task "${stepId}" preset 'scout' requires sandbox: 'read-only'`);
      }
      if (t.upstreamJobIds !== undefined || t.selectedEvidence !== undefined) {
        loadUpstreamArtifacts(t.upstreamJobIds, conversationId, `subagent_batch(${stepId})`, t.selectedEvidence);
      }
      taskById.set(stepId, {
        ...t,
        dataPolicy: combineDataPolicy(args.dataPolicy, t.dataPolicy),
        ...(kind === "delegate" && t.preset !== undefined ? { preset: normalizedPreset } : {}),
        id: stepId,
        kind,
        sandbox,
        dependsOn: Array.isArray(t.dependsOn) ? [...new Set(t.dependsOn.map((d) => String(d ?? "").trim()).filter(Boolean))] : [],
      });
    }

    // Verify all dependsOn exist and check for DAG cycles
    for (const [stepId, t] of taskById) {
      if ((t.upstreamJobIds?.length || 0) + t.dependsOn.length > 12) throw new Error(`subagent_batch: task ${stepId} exceeds 12 upstream jobs`);
      if (t.dependencyMode && t.dependencyMode !== "context" && !t.dependsOn.length) {
        throw new Error(`subagent_batch: ${t.dependencyMode} requires dependsOn`);
      }
      if (t.dependencyMode === "snapshot" && t.sandbox !== "workspace-write") throw new Error("snapshot requires a workspace-write delegate");
      if (t.strictVerification && t.sandbox !== "workspace-write") throw new Error("strictVerification requires a workspace-write delegate");
      if (t.dependencyMode === "snapshot" && (t.worktree === false || t.worktreePolicy === "off")) {
        throw new Error("Snapshot dependencies cannot disable worktree isolation");
      }
      if (t.dependencyMode === "review" && t.kind !== "review") throw new Error("review dependencies require kind:'review'");
      if (t.worktree === true && t.worktreePolicy && t.worktreePolicy !== "required") throw new Error("worktree:true requires required isolation");
      for (const dep of t.dependsOn) {
        if (!taskById.has(dep)) {
          throw new Error(`subagent_batch: task "${stepId}" dependsOn unknown task id "${dep}"`);
        }
        if (dep === stepId) {
          throw new Error(`subagent_batch: task "${stepId}" cannot depend on itself`);
        }
      }
    }
    const visitState = new Map(); // 0=unvisited, 1=visiting, 2=visited
    const dfsCheck = (stepId) => {
      const st = visitState.get(stepId) || 0;
      if (st === 1) throw new Error(`subagent_batch: dependency cycle detected involving task "${stepId}"`);
      if (st === 2) return;
      visitState.set(stepId, 1);
      for (const dep of taskById.get(stepId).dependsOn) dfsCheck(dep);
      visitState.set(stepId, 2);
    };
    for (const stepId of taskById.keys()) dfsCheck(stepId);

    // Preflight worktree isolation & dependencyMode compatibility before launching any upstream writer
    const plannedWorktreeById = new Map();
    for (const [stepId, t] of taskById) {
      const planned =
        t.kind === "delegate" && t.sandbox === "workspace-write"
          ? (t.dependencyMode === "snapshot" || t.worktreePolicy === "required" ||
            (t.worktreePolicy !== "off" && (t.worktree ?? writeTaskCount > 1)))
          : false;
      if (t.requiredInputs && (!planned || t.worktreePolicy === "preferred"))
        throw Error("requiredInputs requires a detached writer with required isolation");
      plannedWorktreeById.set(stepId, planned);
    }
    for (const [stepId, t] of taskById) {
      if (!t.dependsOn.length) continue;
      const depWriters = t.dependsOn.map((depId) => taskById.get(depId)).filter((dep) => dep?.sandbox === "workspace-write");
      const depIsolatedWriters = depWriters.filter((dep) => plannedWorktreeById.get(dep.id));
      const plannedMode = t.dependencyMode ?? (
        depIsolatedWriters.length && t.kind === "review" ? "review"
          : depIsolatedWriters.length && t.sandbox === "workspace-write" ? "snapshot"
          : "context"
      );
      if (plannedMode !== "context" && depWriters.some((dep) => !plannedWorktreeById.get(dep.id))) {
        throw new Error(`subagent_batch: task "${stepId}" (${plannedMode}) requires every upstream writer to use a detached worktree.`);
      }
      if (plannedMode === "snapshot" && !depIsolatedWriters.length) {
        throw new Error(`subagent_batch: task "${stepId}" (snapshot) requires at least one isolated upstream writer.`);
      }
      if (plannedMode === "review") {
        if (!depIsolatedWriters.length) {
          throw new Error(`subagent_batch: task "${stepId}" (review) requires an isolated upstream writer.`);
        }
        if (t.base !== undefined || t.commit !== undefined) {
          throw new Error(`subagent_batch: task "${stepId}" (review) inspects the upstream worktree against its base commit and cannot be combined with explicit base/commit.`);
        }
      }
    }

    const project = normalizeCwdKey(defaultCwd);
    const baseline = args.requestKey || parent
      ? await worktreeCheckpoint(defaultCwd).then(c => c.fingerprint, () => null) : null;
    if (parent && (parent.cwd !== project || parent.version >= version)) throw Error("Expected same project and increasing version");
    const owner = runOwner(conversationId);
    const plan = { ...args, cwd: defaultCwd };
    delete plan.waitMs;
    delete plan.action;
    const persistedInputs = process.env.SUBAGENT_STORE_PROMPTS !== "false";
    const stepDigests = new Map();
    function taskDigest(id) {
      if (stepDigests.has(id)) return stepDigests.get(id);
      const task = taskById.get(id);
      const contracts = loadContractFiles(task.contractFiles ?? sharedContracts, task.cwd || defaultCwd);
      const digest = stableDigest({ task, contracts: contracts.map(c => c.content),
        dependencies: task.dependsOn.map(taskDigest), cwd: normalizeCwdKey(task.cwd || defaultCwd) });
      stepDigests.set(id, digest);
      return digest;
    }
    // A consumer's unchanged instructions do not identify the output of a new writer.
    // Walk the validated DAG so forward references and shared dependencies behave alike.
    const reuse = new Map();
    function reusableJobId(id) {
      if (!parent || !baseline || baseline !== parent.baseline) return null;
      if (reuse.has(id)) return reuse.get(id);
      const task = taskById.get(id);
      const prior = parent.steps.find(s => s.id === id && s.state === "completed" && s.digest === taskDigest(id));
      const job = prior && stateStore.getJob(prior.jobId);
      const eligible = job?.ok && job.sandbox === "read-only" && !task.files?.length &&
        normalizeCwdKey(task.cwd || defaultCwd) === project && task.dependsOn.every(reusableJobId) &&
        stateStore.getJobArtifact(prior.jobId)?.usableAsInput === true;
      const result = eligible ? prior.jobId : null;
      reuse.set(id, result);
      return result;
    }
    const steps = [...taskById.values()].map(task => {
      const digest = taskDigest(task.id);
      const priorId = reusableJobId(task.id);
      const seconds = task.kind === "delegate" ? delegateSeconds(task) : task.timeoutSec ?? 300;
      return { id: task.id, dependsOn: task.dependsOn, deadline: Date.now() + seconds * 1000,
        digest, reused: !!priorId, jobId: priorId ?? randomUUID(),
        refs: [...(task.upstreamJobIds ?? []), ...(task.selectedEvidence ?? []).map(e => e.jobId)] };
    });
    let graph;
    if (recovery) {
      const retry = new Set();
      const replacements = new Map();
      for (const step of recovery.steps) {
        const task = taskById.get(step.id);
        if (!task || taskDigest(step.id) !== step.digest) throw Error("Inputs or contracts changed. Start a new version.");
        if (step.state === "completed") {
          const saved = stateStore.getJob(step.jobId);
          if (!saved?.ok || !stateStore.getJobArtifact(step.jobId)) throw Error("Completed evidence unavailable: " + step.id);
          if (saved.sandbox === "workspace-write" && (!saved.worktreePath || !saved.outputSnapshot ||
              (await worktreeCheckpoint(saved.worktreePath)).fingerprint !== saved.outputSnapshot))
            throw Error("Prior writer requires reconciliation: " + step.id);
          continue;
        }
        if (step.state === "cancelled" || step.state === "timed_out" || Date.now() >= step.deadline)
          throw Error("Cancellation or timeout requires a new version: " + step.id);
        const replacementId = controls.replacements?.[step.id];
        if (replacementId) {
          const saved = stateStore.getJob(replacementId);
          assertRecoveryOwner(saved, conversationId);
          if (saved.continuedFrom !== step.jobId || !saved.ok || saved.status !== "completed" ||
              !stateStore.getJobArtifact(replacementId)) throw Error("Expected a verified continuation of " + step.id);
          replacements.set(step.id, replacementId);
        } else if ((!step.launched && step.state !== "reconcile") ||
            (task.sandbox === "read-only" && controls.retryReadOnly?.includes(step.id))) {
          if (task.route === "relay" && new Date(recovery.created).toDateString() !== new Date().toDateString())
            throw Error("A new day requires a new paid execution budget.");
          if (task.route !== "relay") task.dataPolicy = combineDataPolicy(task.dataPolicy, "no-relay");
          retry.add(step.id);
        }
      }
      graph = stateStore.resumeRun(recovery, replacements, retry);
    } else {
      const created = stateStore.createRun({
        runId: "batch_" + randomUUID(), cwd: project, owner, version, requestKey: args.requestKey,
        digest: stableDigest(plan), plan: persistedInputs ? plan : null, steps,
        metadata: { baseline, durable: Boolean(args.requestKey || args.parentRunId), inputsRetained: persistedInputs,
          dataPolicy: combineDataPolicy(...[...taskById.values()].map(t =>
            combineDataPolicy(t.dataPolicy, deniesRelay(policy, t.cwd ?? defaultCwd) ? "no-relay" : null))),
          criteria: persistedInputs ? args.criteria ?? [] : [], parentRunId: args.parentRunId },
      });
      if (created.duplicate) return existingRunResponse(created.run);
      graph = created.run;
    }
    if (graph.state === "completed") return existingRunResponse(graph);
    const batchId = graph.runId;
    let batchFailedFast = false;
    let activeCount = 0;
    const semWaiters = [];
    const acquireBatchSlot = async (signal) => {
      signal?.throwIfAborted();
      if (activeCount < maxConcurrency) {
        activeCount += 1;
        return;
      }
      await new Promise((resolve, reject) => {
        const waiter = { resolve, onAbort: null, signal };
        if (signal) {
          waiter.onAbort = () => {
            const idx = semWaiters.indexOf(waiter);
            if (idx >= 0) semWaiters.splice(idx, 1);
            reject(signal.reason instanceof Error ? signal.reason : new Error("Batch task cancelled while queued"));
          };
          signal.addEventListener("abort", waiter.onAbort, { once: true });
        }
        semWaiters.push(waiter);
      });
    };
    const releaseBatchSlot = () => {
      if (semWaiters.length > 0) {
        const next = semWaiters.shift();
        next.signal?.removeEventListener("abort", next.onAbort);
        next.resolve();
      } else {
        activeCount = Math.max(0, activeCount - 1);
      }
    };

    const nodes = new Map();
    for (const [stepId, task] of taskById) {
      const savedStep = graph.steps.find(s => s.id === stepId);
      const { jobId, generation } = savedStep;
      const controller = new AbortController();
      if (savedStep.state === "completed") {
        const saved = stateStore.getJob(jobId);
        nodes.set(stepId, { stepId, task, jobId, generation, controller, autoWorktree: !!saved.worktreePath,
          placeholder: saved, reused: true, promise: Promise.resolve({ ok: true, status: "completed" }) });
        continue;
      }
      const taskCwd = task.cwd ? assertUsableCwd(task.cwd, `task(${stepId}).cwd`) : defaultCwd;
      const autoWorktree =
        task.kind === "delegate" && task.sandbox === "workspace-write"
          ? (task.dependencyMode === "snapshot" || task.worktreePolicy === "required" ||
            (task.worktreePolicy !== "off" && (task.worktree ?? writeTaskCount > 1)))
          : false;
      const profile = task.kind === "direct" ? null : taskProfile(task);
      const placeholder = createJob({
        id: jobId,
        scopeSource,
        deadlineAt: savedStep.deadline,
        batchId,
        controller,
        kind: task.kind,
        dataPolicy: task.dataPolicy,
        cwd: taskCwd,
        conversationId,
        model: task.model ?? (profile?.model ? parseModelRequest(profile.model).officialModel : strataConfig.model),
        route: task.kind === "direct" ? "local" : (task.route && task.route !== "auto" ? task.route : null),
        reasoningEffort: task.reasoningEffort ?? (task.route === "local" ? null : profile?.effort ?? null),
        sandbox: task.sandbox,
        prompt:
          typeof task.prompt === "string" && task.prompt.trim()
            ? task.prompt
            : task.kind === "review"
              ? "[Git Code Review]"
              : null,
      });
      placeholder.preset = task.preset ?? "default";
      placeholder.stepId = stepId;
      placeholder.runId = batchId;
      placeholder.generation = generation;
      placeholder.dependsOn = task.dependsOn;
      placeholder.placeholder = true;
      placeholder.route = task.kind === "direct" ? "local" : null;
      placeholder.phase = task.dependsOn.length > 0 ? "waiting_dependencies" : "queued";
      jobs.set(jobId, placeholder);
      persistJobState(placeholder, { required: true });
      nodes.set(stepId, {
        stepId,
        task,
        taskCwd,
        autoWorktree,
        generation,
        jobId,
        controller,
        placeholder,
        promise: null,
      });
    }

    const settleSkippedOrFailedPlaceholder = (node, status, reason) => {
      const pJob = jobs.get(node.jobId) ?? node.placeholder;
      const mcpResult = {
        isError: true,
        content: [{ type: "text", text: `[Batch ${batchId} | Step: ${node.stepId} | Job: ${node.jobId} | Status: ${status}]\n${reason}` }],
      };
      pJob.settled = true;
      pJob.result = mcpResult;
      settleJobOutcome(pJob, {
        status,
        ok: false,
        error: reason,
        resultPayload: mcpResult,
      });
      if (jobs.has(pJob.id) && !pJob.claimed && pJob.expiryTimer === undefined) {
        pJob.expiryTimer = setTimeout(() => jobs.delete(pJob.id), JOB_TTL_MS);
        pJob.expiryTimer.unref?.();
      }
      for (const listener of pJob.settlementListeners) listener(true);
      pJob.settlementListeners.clear();
      return { ok: false, status, mcpResult };
    };

    const triggerFailFast = (failedStepId) => {
      if (!failFast || batchFailedFast) return;
      batchFailedFast = true;
      for (const other of nodes.values()) {
        if (!other.reused && other.stepId !== failedStepId && !other.controller.signal.aborted) {
          const curJob = jobs.get(other.jobId);
          if (!curJob || !curJob.settled) {
            other.controller.abort(new Error(`Aborted by failFast after task "${failedStepId}" failed`));
          }
        }
      }
    };

    const launchNode = async (node) => {
      try {
        if (node.task.dependsOn.length > 0) {
          const depOutcomes = await awaitWithSignal(
            Promise.all(node.task.dependsOn.map((depId) => nodes.get(depId).promise)), node.controller.signal
          );
          const failedDepIdx = depOutcomes.findIndex((o) => !o.ok);
          if (failedDepIdx >= 0) {
            const failedDepId = node.task.dependsOn[failedDepIdx];
            return settleSkippedOrFailedPlaceholder(
              node,
              "failed",
              `Skipped task "${node.stepId}" because upstream dependency "${failedDepId}" did not succeed.`
            );
          }
        }
        if (node.controller.signal.aborted) {
          return settleSkippedOrFailedPlaceholder(
            node,
            "cancelled",
            node.controller.signal.reason?.message || `Task "${node.stepId}" was cancelled before starting.`
          );
        }

        await acquireBatchSlot(node.controller.signal);
        let launchedJob = null;
        try {
          if (node.controller.signal.aborted) {
            return settleSkippedOrFailedPlaceholder(
              node,
              "cancelled",
              node.controller.signal.reason?.message || `Task "${node.stepId}" was cancelled while queued.`
            );
          }
          stateStore.claimStep(batchId, node);
          if (recovery) {
            const remaining = remainingTimeMs(node.placeholder.deadlineAt);
            node.task.timeoutSec = remaining / 1000;
            node.task.networkGraceSec = 0;
          }
          const depJobIds = node.task.dependsOn.map((depId) => nodes.get(depId).jobId);
          const mergedUpstream = [...new Set([...(node.task.upstreamJobIds || []), ...depJobIds])];
          const internalOpts = {
            preallocatedJobId: node.jobId,
            scopeSource,
            batchId,
            externalController: node.controller,
            returnJobHandleOnly: true,
          };
          let executionCwd = node.taskCwd;
          const writers = depJobIds.map((id) => stateStore.getJob(id)).filter((item) => item?.sandbox === "workspace-write");
          const sources = selectSnapshotSources(writers.filter((item) => item.worktreePath));
          const dependencyMode = node.task.dependencyMode ?? (sources.length && node.task.kind === "review" ? "review"
            : sources.length && node.task.sandbox === "workspace-write" ? "snapshot" : "context");
          if (dependencyMode !== "context" && writers.some((writer) => !writer.worktreePath)) {
            throw new Error("Code dependencies require every upstream writer to have a live detached worktree.");
          }
          if (dependencyMode === "snapshot") {
            if (!sources.length || node.task.worktree === false || node.task.worktreePolicy === "off") {
              throw new Error("Snapshot dependencies require an isolated writer and a live detached upstream. Use context for text-only handoff.");
            }
            internalOpts.snapshotSources = sources;
            node.autoWorktree = true;
          } else if (dependencyMode === "review") {
            if (node.task.base !== undefined || node.task.commit !== undefined) {
              throw new Error("subagent_batch: review dependencyMode inspects the upstream worktree against its base commit and cannot be combined with explicit base/commit.");
            }
            if (sources.length !== 1 || !sources[0].outputSnapshot) throw new Error("Review requires exactly one verified upstream worktree. Compose multiple writers first.");
            internalOpts.reviewSource = sources[0];
            executionCwd = sources[0].worktreePath;
          }

          if (node.task.kind === "direct") {
            launchedJob = await handleDirect(
              {
                prompt: node.task.prompt,
                ...(node.task.systemPrompt !== undefined ? { systemPrompt: node.task.systemPrompt } : {}),
                ...(node.task.files !== undefined ? { files: node.task.files } : {}),
                cwd: node.taskCwd,
                ...(node.task.model !== undefined ? { model: node.task.model } : {}),
                ...(node.task.reasoningEffort !== undefined ? { reasoningEffort: node.task.reasoningEffort } : {}),
                ...(node.task.reasoningBudgetTokens !== undefined ? { reasoningBudgetTokens: node.task.reasoningBudgetTokens } : {}),
                ...(node.task.maxTokens !== undefined ? { maxTokens: node.task.maxTokens } : {}),
                ...(node.task.responseFormat !== undefined ? { responseFormat: node.task.responseFormat } : {}),
                dataPolicy: node.task.dataPolicy,
                selectedEvidence: node.task.selectedEvidence,
                ...(mergedUpstream.length > 0 ? { upstreamJobIds: mergedUpstream } : {}),
                ...(node.task.timeoutSec !== undefined ? { timeoutSec: node.task.timeoutSec } : {}),
                waitMs: 0,
              },
              undefined,
              reportProgress,
              conversationId,
              internalOpts
            );
          } else if (node.task.kind === "review") {
            launchedJob = await handleReview(
              {
                cwd: executionCwd,
                taskType: node.task.taskType,
                auditContext: node.task.auditContext,
                uncommitted: node.task.uncommitted ?? !internalOpts.reviewSource,
                ...(node.task.base !== undefined ? { base: node.task.base } : {}),
                ...(node.task.commit !== undefined ? { commit: node.task.commit } : {}),
                ...(internalOpts.reviewSource
                  ? { prompt: `Inspect the upstream worktree within the audit scope against base ${internalOpts.reviewSource.worktreeBase}, including committed and untracked changes.\n${node.task.prompt ?? ""}` }
                  : node.task.prompt !== undefined ? { prompt: node.task.prompt } : {}),
                dataPolicy: node.task.dataPolicy,
                selectedEvidence: node.task.selectedEvidence,
                ...(mergedUpstream.length > 0 ? { upstreamJobIds: mergedUpstream } : {}),
                ...(node.task.model !== undefined ? { model: node.task.model } : {}),
                ...(node.task.route !== undefined ? { route: node.task.route } : {}),
                ...(node.task.reasoningEffort !== undefined ? { reasoningEffort: node.task.reasoningEffort } : {}),
                ...(node.task.timeoutSec !== undefined ? { timeoutSec: node.task.timeoutSec } : {}),
                waitMs: 0,
              },
              undefined,
              reportProgress,
              conversationId,
              internalOpts
            );
          } else {
            const effectiveContracts = node.task.contractFiles ?? sharedContracts;
            launchedJob = await handleDelegate(
              {
                prompt: node.task.prompt,
                cwd: node.taskCwd,
                sandbox: node.task.sandbox,
                networkAccess: node.task.networkAccess,
                extraWriteRoots: node.task.extraWriteRoots,
                autoEscalate: node.task.autoEscalate,
                taskType: node.task.taskType,
                auditContext: node.task.auditContext,
                worktree: node.autoWorktree && node.task.worktreePolicy !== "preferred",
                worktreePolicy: internalOpts.snapshotSources ? "required" : node.task.worktreePolicy,
                requiredInputs: node.task.requiredInputs,
                syncTrackedInputs: node.task.syncTrackedInputs,
                strictVerification: node.task.strictVerification,
                highRisk: node.task.highRisk,
                deliverables: node.task.deliverables,
                verificationMode: node.task.verificationMode,
                verificationCommands: node.task.verificationCommands,
                isolateCaches: node.task.isolateCaches,
                budgetReminders: node.task.budgetReminders,
                networkGraceSec: node.task.networkGraceSec,
                ...(node.task.protectUi !== undefined ? { protectUi: node.task.protectUi } : {}),
                ...(node.task.allowedPaths !== undefined ? { allowedPaths: node.task.allowedPaths } : {}),
                ...(node.task.forbiddenPaths !== undefined ? { forbiddenPaths: node.task.forbiddenPaths } : {}),
                ...(node.task.allowUiPaths !== undefined ? { allowUiPaths: node.task.allowUiPaths } : {}),
                ...(node.task.onViolation !== undefined ? { onViolation: node.task.onViolation } : {}),
                ...(effectiveContracts !== undefined ? { contractFiles: effectiveContracts } : {}),
                ...(node.task.preset !== undefined ? { preset: node.task.preset } : {}),
                dataPolicy: node.task.dataPolicy,
                selectedEvidence: node.task.selectedEvidence,
                ...(mergedUpstream.length > 0 ? { upstreamJobIds: mergedUpstream } : {}),
                ...(node.task.model !== undefined ? { model: node.task.model } : {}),
                ...(node.task.route !== undefined ? { route: node.task.route } : {}),
                ...(node.task.reasoningEffort !== undefined ? { reasoningEffort: node.task.reasoningEffort } : {}),
                ...(node.task.timeoutSec !== undefined ? { timeoutSec: node.task.timeoutSec } : {}),
                waitMs: 0,
              },
              undefined,
              reportProgress,
              conversationId,
              internalOpts
            );
          }

          const mcpResult = await launchedJob.done;
          const ok = !mcpResult?.isError && launchedJob.ok;
          if (!ok) triggerFailFast(node.stepId);
          return { ok, status: launchedJob.status, mcpResult };
        } finally {
          releaseBatchSlot();
        }
      } catch (err) {
        const status = node.controller.signal.aborted ? "cancelled" : "failed";
        const out = settleSkippedOrFailedPlaceholder(node, status, err?.message || String(err));
        if (status !== "cancelled") triggerFailFast(node.stepId);
        return out;
      }
    };

    for (const node of nodes.values()) {
      node.promise ??= Promise.resolve().then(() => launchNode(node));
    }

    const allNodes = [...nodes.values()];
    const allJobIds = allNodes.map((n) => n.jobId);
    const allDonePromise = Promise.all(allNodes.map((n) => n.promise));

    let finishedWithinWait = false;
    if (waitMs > 0) {
      let timer;
      try {
        finishedWithinWait = await Promise.race([
          allDonePromise.then(() => true),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(false), waitMs);
            timer.unref?.();
          }),
          ...(requestSignal
            ? [
                new Promise((_, reject) => {
                  if (requestSignal.aborted) reject(requestSignal.reason);
                  else requestSignal.addEventListener("abort", () => reject(requestSignal.reason), { once: true });
                }),
              ]
            : []),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    if (!finishedWithinWait) {
      // Leave all batch jobs unclaimed so a single subagent_wait({ jobIds, mode: 'all' }) retrieves every output cleanly
      const taskSummaries = allNodes.map((n) => {
        const live = jobs.get(n.jobId);
        const hist = jobHistory.get(n.jobId);
        return {
          id: n.stepId,
          jobId: n.jobId,
          kind: n.task.kind,
          dependsOn: n.task.dependsOn,
          status: n.reused ? "completed" : live && !live.settled ? "running" : (live?.status ?? hist?.status ?? "running"),
          phase: live?.phase ?? null,
          worktree: n.autoWorktree,
        };
      });
      const batchBudget = waitBudgetSec(allNodes.map((node) => node.placeholder));
      const runningPayload = {
        status: "running",
        batchId, runId: batchId, version,
        totalTasks: allNodes.length,
        maxConcurrency,
        failFast,
        jobIds: allJobIds,
        mode: "any",
        tasks: taskSummaries,
        dataDir: config.dataDir,
        waitScript: WAIT_SCRIPT_PATH,
        waitArgs: [WAIT_SCRIPT_PATH, "--data-dir", config.dataDir, "--jobs", allJobIds.join(","), "--mode", "any", "--slice", "--timeout", String(batchBudget)],
        waitCommand: buildMultiWaitCommand(config.dataDir, allJobIds, "any", batchBudget),
        waitCommandShell: process.platform === "win32" ? "powershell" : "posix",
        message: waitHint(writeTaskCount > 0, parallelScouts),
      };
      return {
        content: [{ type: "text", text: JSON.stringify(runningPayload, null, 2) }],
        structuredContent: boundStructuredContent(runningPayload),
      };
    }

    // All tasks finished within waitMs — claim each job cleanly and return complete results
    const outcomes = await allDonePromise;
    const taskResults = allNodes.map((n, idx) => {
      const live = jobs.get(n.jobId);
      if (n.reused) return { id: n.stepId, jobId: n.jobId, status: "completed", ok: true, reused: true, dependsOn: n.task.dependsOn };
      const claimed = live ? claimJob(live) : stateStore.getPersistedJobResult(n.jobId, { claim: true });
      const available = Boolean(claimed && !claimed.alreadyClaimed);
      const hist = jobHistory.get(n.jobId) ?? stateStore.getJob(n.jobId);
      const outcome = outcomes[idx];
      return {
        id: n.stepId,
        jobId: n.jobId,
        kind: n.task.kind,
        dependsOn: n.task.dependsOn,
        status: outcome.status,
        ok: available && outcome.ok,
        ...(!available ? { unavailable: true } : {}),
        ...(outcome.mcpResult?._meta?.scout ? { preset: "scout" } : {}),
        model: hist?.model ?? null,
        route: hist?.route ?? null,
        worktreePath: hist?.worktreePath ?? null,
        diffStat: hist?.diffStat ?? "",
        output: available ? outcome.mcpResult?.content?.[0]?.text ?? "" : `Job already claimed or expired: ${n.jobId}`,
      };
    });

    const allOk = taskResults.every((r) => r.ok);
    const completedPayload = {
      status: allOk ? "completed" : "completed_with_errors",
      ok: allOk,
      hasErrors: !allOk,
      batchId, runId: batchId, version,
      totalTasks: taskResults.length,
      succeededCount: taskResults.filter((r) => r.ok).length,
      failedCount: taskResults.filter((r) => !r.ok).length,
      jobIds: allJobIds,
      tasks: taskResults,
    };
    return batchResult(completedPayload, stateStore.markPaged);
  };

  const handleRequest = async (req) => {
    const { id, method, params } = req;

    if (method === "notifications/initialized" || method === "initialized") return;
    if (method === "notifications/cancelled") {
      const targetId = params?.requestId;
      if (targetId !== undefined && inFlightRequests.has(targetId)) {
        inFlightRequests.get(targetId).abort(new Error("Request cancelled by MCP client"));
      }
      return;
    }

    if (id === undefined || id === null) return;

    switch (method) {
      case "initialize": {
        const requestedVersion = params?.protocolVersion;
        const protocolVersion = MCP_PROTOCOL_VERSIONS.includes(requestedVersion)
          ? requestedVersion
          : MCP_PROTOCOL_VERSIONS[0];
        sendResult(id, {
          protocolVersion,
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        });
        return;
      }
      case "ping": {
        sendResult(id, {});
        return;
      }
      case "tools/list": {
        sendResult(id, { tools: listedTools });
        return;
      }
      case "resources/list": {
        sendResult(id, { resources: RESOURCES });
        return;
      }
      case "resources/read": {
        const uri = params?.uri;
        if (uri !== MONITOR_URI) {
          sendError(id, -32602, `Unknown resource URI: ${String(uri)}`);
          return;
        }
        sendResult(id, {
          contents: [
            {
              uri: MONITOR_URI,
              mimeType: MIME_MCP_APP,
              text: buildMonitorAppHtml(),
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        });
        return;
      }
      case "tools/call": {
        if (shuttingDown) {
          sendResult(id, {
            isError: true,
            content: [{ type: "text", text: `${SERVER_NAME}: server is shutting down` }],
          });
          return;
        }
        const toolName = params?.name;
        const args = params?.arguments === undefined ? {} : params.arguments;
        const tool = TOOLS.find(({ name }) => name === toolName);
        if (!tool) {
          sendError(id, -32601, `Unknown tool: ${toolName}`);
          return;
        }
        const meta = params?._meta;
        const { conversationId, scopeSource } = resolveConversationScope(meta);
        const progressToken =
          meta && ((typeof meta.progressToken === "string" && meta.progressToken.length > 0) || Number.isInteger(meta.progressToken))
            ? meta.progressToken
            : undefined;

        let progress = 0;
        let lastProgressAt = -Infinity;
        const reportProgress = progressToken === undefined ? undefined : (message) => {
          const now = performance.now();
          if (now - lastProgressAt < PROGRESS_THROTTLE_MS) return;
          lastProgressAt = now;
          sendNotification("notifications/progress", { progressToken, progress: ++progress, message });
        };

        const controller = new AbortController();
        inFlightRequests.set(id, controller);
        try {
          validateToolInput(args, tool.inputSchema, toolName);
          let result;
          if (toolName === "subagent_maintenance") {
            const receipt = await maintain(policy, dataDir, args.ticket, controller.signal);
            result = { content: [{ type: "text", text: JSON.stringify(receipt) }] };
          } else if (toolName === "subagent_scout") {
            if (!path.isAbsolute(args.cwd)) throw new Error("subagent_scout requires an absolute cwd");
            result = await handleDelegate({
              ...args, model: "terra", preset: "scout", sandbox: "read-only",
            }, controller.signal, reportProgress, conversationId, { scopeSource });
          } else if (toolName === "subagent_delegate") {
            result = await handleDelegate(args, controller.signal, reportProgress, conversationId, { scopeSource });
          } else if (toolName === "subagent_direct") {
            result = await handleDirect(args, controller.signal, reportProgress, conversationId, { scopeSource });
          } else if (toolName === "subagent_batch") {
            result = await handleBatch(args, controller.signal, reportProgress, conversationId, scopeSource);
          } else if (toolName === "subagent_wait") {
            result = await handleWait(args, controller.signal, reportProgress, conversationId);
          } else if (toolName === "subagent_sessions") {
            result = handleSessions(args, conversationId);
          } else if (toolName === "subagent_trace") {
            result = handleTrace(args, conversationId);
          } else if (toolName === "subagent_worktree_integrate") {
            result = await handleWorktreeIntegrate(args, conversationId);
          } else if (toolName === "subagent_worktree_cleanup") {
            result = await handleWorktreeCleanup(args, conversationId);
          } else if (toolName === "subagent_review") {
            result = await handleReview(args, controller.signal, reportProgress, conversationId, { scopeSource });
          } else if (toolName === "subagent_quota") {
            result = await handleQuota(args, controller.signal);
          } else if (toolName === "subagent_list_models") {
            result = await handleListModels(controller.signal);
          } else if (toolName === "subagent_open_monitor" || toolName === "subagent_app_telemetry") {
            result = handleAppTelemetry(args, conversationId);
          } else if (toolName === "subagent_app_health") {
            result = await handleAppHealth();
          } else if (toolName === "subagent_app_quota") {
            result = await handleAppQuota(args);
          } else if (toolName === "subagent_app_control") {
            result = await handleAppControl(args, controller.signal, conversationId);
          }
          sendResult(id, result);
          if (!conversationId && /^subagent_(delegate|batch|direct|scout|review)$/.test(toolName)) trackReceipt(result);
        } catch (err) {
          sendResult(id, {
            content: [{ type: "text", text: `Subagent Hub error: ${err?.message || String(err)}` }],
            isError: true,
          });
        } finally {
          inFlightRequests.delete(id);
        }
        return;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  };

  const shutdown = (reason) => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    if (controlPollTimer) {
      clearInterval(controlPollTimer);
      controlPollTimer = null;
    }
    if (reconcileTimer) {
      clearInterval(reconcileTimer);
      reconcileTimer = null;
    }
    try {
      controlWatcher?.close();
    } catch {}
    controlWatcher = null;
    shutdownPromise = (async () => {
      for (const ctrl of inFlightRequests.values()) {
        ctrl.abort(new Error(`Server shutting down (${reason})`));
      }
      for (const job of jobs.values()) {
        if (job.expiryTimer !== undefined) clearTimeout(job.expiryTimer);
        if (!job.settled) job.controller.abort(new Error(`Server shutting down (${reason})`));
      }
      await Promise.race([
        Promise.allSettled([
          ...[...jobs.values()].map((j) => j.activeHandle?.dispose?.()),
          ...[...jobs.values()].map((j) => j.done),
          warmPool.disposeAll(),
          strataLifecycle.shutdown(),
        ]),
        delay(Math.max(config.eofGraceMs + config.disposeGraceMs + 1_000, 8_000)).catch(() => {}),
      ]);
      jobs.clear();
    })();
    return shutdownPromise;
  };

  const decoder = new StringDecoder("utf8");
  let buf = "";
  const drain = () => {
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let req;
      try {
        req = JSON.parse(line);
      } catch (err) {
        sendError(null, -32700, `Parse error: ${err?.message || String(err)}`);
        continue;
      }
      if (!req || typeof req !== "object" || Array.isArray(req) || typeof req.method !== "string") {
        sendError(null, -32600, "Invalid Request");
        continue;
      }
      void handleRequest(req).catch((err) => {
        if (req?.id !== undefined && req?.id !== null) {
          sendError(req.id, -32603, err?.message || String(err));
        }
      });
    }
  };

  process.stdin.on("data", (chunk) => {
    buf += typeof chunk === "string" ? chunk : decoder.write(chunk);
    drain();
  });

  const exitCleanly = async (reason) => {
    await shutdown(reason);
    process.exit(0);
  };

  process.stdin.on("end", () => {
    buf += decoder.end();
    drain();
    void exitCleanly("stdin end");
  });
  process.stdin.on("close", () => void exitCleanly("stdin close"));
  process.on("SIGINT", () => void exitCleanly("SIGINT"));
  process.on("SIGTERM", () => void exitCleanly("SIGTERM"));
  process.stdin.resume();
}

if (process.argv.includes("--doctor")) {
  const report = await runDoctor({
    dataDir: resolveDataDir(),
    pluginRoot: PLUGIN_ROOT,
    serverVersion: SERVER_VERSION,
    customArgv: parseCustomArgvEnv(),
  });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  process.exit(report.ok ? 0 : 1);
} else {
  createServer();
}
