// Shared presentation data. Only bounded metadata leaves the server.
function stepView(job, op, step) {
  const state = step?.state ?? job?.status ?? "unknown";
  const target = op?.targetCheck ?? job?.targetCheck;
  const candidate = job?.candidate;
  const applied = !!op?.after;
  let next;
  if (state === "reconcile" || op?.phase === "prepared" || op?.phase === "applied") next = "核对副作用";
  else if (applied && target && !target.ok) next = target.pending ? "目标待复核" : "目标复核失败";
  else if (applied) next = target?.ok ? "目标测试通过，待验收" : "目标待验收";
  else if (candidate?.controllerDecision) next = candidate.ok ? "组合验证通过，重新检查合入" : "修复组合验证";
  else if (job?.failureKind === "decision_required") next = "主控裁决方案异议";
  else if (state === "waiting_dependencies") next = "等待前置任务";
  else if (state === "queued" || state === "leased") next = "等待执行";
  else if (state === "running") next = "执行中";
  else if (state !== "completed" || !job?.ok) next = job?.failureKind === "environment" ? "补齐环境" : "检查失败现场";
  else if (candidate && !candidate.ok) next = "修复组合验证";
  else if (job.worktreePath && job.sandbox === "workspace-write") next = "检查合入";
  else next = job.unclaimed ? "领取结果" : "核对业务条件";
  const label = [state, candidate && (candidate.ok ? "候选通过" : "候选失败"), applied && "补丁已应用", next].filter(Boolean).join(" · ");
  return { state, next, label, candidate: candidate?.key ?? null, applied, operationId: op?.id ?? null,
    targetVerified: target?.ok === true, worktreeRetained: !!job?.worktreePath, unclaimed: !!job?.unclaimed,
    lastEvent: job?.finishedAt || job?.updatedAt || job?.startedAt || null };
}

function timing(job, op) {
  const start = Date.parse(job.startedAt);
  const queue = Date.parse(job.queuedAt);
  const first = job.attempts?.[0];
  const measured = job.attempts?.filter(a => a.end != null && a.start != null);
  const fail = job.trace?.find(e => e.type === "failure" || (e.type === "error" && e.text !== "error:completed"));
  return {
    queueMs: Number.isFinite(queue) ? Math.max(0, start - queue) : null,
    preparationMs: first ? Math.max(0, first.start - start) : null,
    modelAndToolsMs: measured?.length ? measured.reduce((sum,a) => sum + Math.max(0, a.end - a.start),0) : null,
    verificationMs: job.candidate?.ms ?? null, integrationMs: op?.durationMs ?? null,
    firstFailureMs: fail ? Math.max(0, Date.parse(fail.ts) - start) : null,
  };
}

export function summarizeAttempts(jobs, now = Date.now()) {
  const spans = [];
  const seen = new Set();
  const attempts = [];
  for (const job of new Map(jobs.map(j => [j.jobId,j])).values()) {
    const start = Date.parse(job.startedAt);
    const end = job.status === "running" ? now : Date.parse(job.finishedAt);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) spans.push({ start, end });
    const samples = job.attempts ?? [{ route: job.route, model: job.model, effort: job.reasoningEffort,
      usage: job.tokenUsage, estimate: job.routeEstimate, estimatedCostUsd: job.estimatedCostUsd, legacy: true }];
    for (const [i, sample] of samples.entries()) {
      const id = sample.ledgerId || job.jobId + "/" + i;
      if (seen.has(id)) continue;
      seen.add(id);
      attempts.push({ id, jobId: job.jobId, model: sample.model, effort: sample.effort, route: sample.route,
        start: sample.start ?? start, end: sample.end ?? null, status: sample.status ?? job.status,
        reason: sample.reason ?? job.routeReason, usage: sample.usage ?? null,
        estimate: sample.route === "subscription" ? sample.estimate ?? null : null,
        estimatedCostUsd: sample.route === "relay" ? sample.estimatedCostUsd ?? null : null,
        source: sample.legacy ? "job" : sample.ledgerId ? "ledger" : "attempt" });
    }
  }
  let previous = -Infinity, active = 0, sum = 0;
  for (const { start, end } of spans.sort((a,b) => a.start - b.start)) {
    sum += end - start;
    active += Math.max(0, end - Math.max(start, previous));
    previous = Math.max(previous, end);
  }
  const paid = attempts.filter(a => a.route === "relay");
  return { attempts, activeMs: spans.length ? active : null, taskMs: spans.length ? sum : null,
    relayEstimateUsd: paid.some(a => Number.isFinite(a.estimatedCostUsd))
      ? Number(paid.reduce((cost,a) => cost + (a.estimatedCostUsd ?? 0),0).toFixed(8)) : null,
    unknownRelay: paid.filter(a => a.estimatedCostUsd == null).length,
    missingUsage: attempts.filter(a => !a.usage).length, controllerTokens: null };
}

export function buildWorkflowView(store, records, { runs, metadataOnly = false } = {}) {
  const byJob = new Map(records.map(job => [job.jobId, job]));
  const operations = new Map(store.recentOperations().map(op => [op.writer, op]));
  const display = new Map();
  for (const job of records) {
    const op = operations.get(job.jobId);
    const spans = timing(job, op);
    const labels = { queueMs: "排队", preparationMs: "准备", modelAndToolsMs: "模型与工具", verificationMs: "候选验证",
      integrationMs: "合入与复核", firstFailureMs: "首次失败" };
    const durations = Object.entries(spans).filter(([,ms]) => Number.isFinite(ms))
      .map(([key,ms]) => labels[key] + " " + (ms / 1000).toFixed(1) + "s");
    const attemptLabels = (job.attempts ?? []).map(a => {
      const usage = a.usage;
      const cost = a.route === "subscription" && a.estimate
        ? "预估 5h " + a.estimate.estimated5hPct + "% · 周 " + a.estimate.estimatedWeeklyPct + "%"
        : a.route === "relay" ? a.estimatedCostUsd == null ? "费用待核" : "约 $" + a.estimatedCostUsd : null;
      return [a.model, a.effort, a.route, usage && "输入 " + (usage.inputTokens ?? "—") + " / 缓存 " +
        (usage.cachedInputTokens ?? "—") + " / 输出 " + (usage.outputTokens ?? "—"), cost].filter(Boolean).join(" · ");
    });
    display.set(job.jobId, { ...stepView(job, op), ...spans, durationLabel: durations.join(" · "), attemptLabels });
  }
  const summaries = (runs ?? store.listRuns()).filter(run => run.steps.some(s => byJob.has(s.jobId))).map(run => {
    const jobs = [];
    const steps = run.steps.map(step => {
      const job = byJob.get(step.jobId);
      if (job && job.runId === run.runId) jobs.push(job);
      for (const id of step.history) if (byJob.has(id)) jobs.push(byJob.get(id));
      const status = stepView(job, operations.get(step.jobId), step);
      if (job && job.runId === run.runId) display.set(step.jobId, { ...display.get(step.jobId), ...status,
        version: run.version, runId: run.runId, acceptance: run.acceptance ?? null });
      return { ...step, ...status };
    });
    const blocked = steps.filter(s => !["running", "completed"].includes(s.state) || s.next === "目标复核失败");
    const acceptance = { controller_accepted: "主控已接受", user_accepted: "用户已验收", pending_host: "待实机验证" }[run.acceptance];
    const usage = summarizeAttempts(jobs);
    const next = run.state === "closed" ? "已归档" : (blocked[0] ?? steps.find(s => s.unclaimed) ?? steps[0])?.next;
    const label = ["需求 v" + run.version, acceptance ?? next,
      usage.activeMs != null && "活跃 " + (usage.activeMs / 1000).toFixed(1) + " 秒",
      usage.taskMs != null && "任务累计 " + (usage.taskMs / 1000).toFixed(1) + " 秒"].filter(Boolean).join(" · ");
    for (const job of jobs) {
      if (display.get(job.jobId)?.runId === run.runId) display.get(job.jobId).runLabel = label;
    }
    return { runId: run.runId, version: run.version, state: run.state, label, updated: new Date(run.updated).toISOString(),
      steps, next, acceptance: run.acceptance ?? null, criteriaCount: run.criteria?.length ?? 0,
      ...(!metadataOnly && !run.dataPolicy ? { criteria: run.criteria } : {}),
      ...usage };
  });
  return { display, summaries };
}
