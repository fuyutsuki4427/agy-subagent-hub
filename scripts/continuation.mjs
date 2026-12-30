import { createHash } from "node:crypto";

const immutable = [
  "sandbox", "allowedPaths", "forbiddenPaths", "allowUiPaths", "protectUi", "onViolation", "contractFiles",
  "deliverables", "strictVerification", "verificationMode", "verificationCommands", "preset", "requiredInputs", "syncTrackedInputs",
  "networkAccess", "extraWriteRoots", "isolateCaches", "route", "model", "reasoningEffort", "taskType",
  "upstreamJobIds", "dataPolicy", "highRisk", "selectedEvidence",
];
const sets = new Set(["allowedPaths", "forbiddenPaths", "allowUiPaths", "requiredInputs", "extraWriteRoots", "isolateCaches"]);
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function executionContract(args, contracts) {
  const defaults = { sandbox: "workspace-write", verificationMode: "auto", preset: "default", strictVerification: false,
    protectUi: true, networkAccess: false, highRisk: false };
  const fields = {};
  for (const key of immutable) {
    const value = args[key] ?? defaults[key];
    if (value !== undefined) fields[key] = sets.has(key) ? [...new Set(value)].sort() : value;
  }
  if (fields.deliverables) fields.deliverables = fields.deliverables.map(({ path, added }) => added ? { path, added } : { path });
  const labels = contracts.map(({ label, content }) => [label, digest(content)]);
  return { version: 2, digest: digest([fields, labels]), labels,
    fields: process.env.SUBAGENT_STORE_PROMPTS === "false" ? null : fields };
}

export function inheritExecution(source, args) {
  if (!source?.executionContract?.fields || source.scopeRecovery)
    throw Error("Supply the full original settings and explicitly approved scope for this retained writer.");
  return {
    ...source.executionContract.fields, cwd: source.originCwd, worktree: true,
    prompt: args.verifyOnly ? "Run the original required verification again." : undefined,
    ...args,
  };
}

export function checkExecution(source, current) {
  const previous = source.executionContract;
  if (!previous || previous.digest === current.digest || source.scopeRecovery) return;
  const changes = immutable.filter(key => JSON.stringify(previous.fields?.[key]) !== JSON.stringify(current.fields?.[key]));
  if (JSON.stringify(previous.labels) !== JSON.stringify(current.labels)) changes.push("contract contents");
  throw Error("Continuation requires matching original cwd, scope and verification settings. Changed: " + (changes.join(", ") || "policy digest") + ". Start a new version.");
}

export function recoveryAction(job) {
  if (job.scopeRecovery || ["input_integrity", "snapshot_changed", "scope"].includes(job.failureKind)) return "inspect";
  if (!job.delivery?.missing?.length && job.strictVerification && job.verificationMode === "targeted" &&
      ["environment", "test_failed", "verification"].includes(job.failureKind)) return "verify_only";
  return job.failureKind === "environment" ? "repair_environment" : "continue";
}

export function recoveryRequest(job) {
  if (!job.continuationPolicy || !job.executionContract?.fields) return;
  const action = recoveryAction(job);
  if (action === "inspect") return;
  const request = { continueJobId: job.jobId ?? job.id, inheritPolicy: true, waitMs: 0 };
  if (action === "verify_only") request.verifyOnly = true;
  return request;
}
