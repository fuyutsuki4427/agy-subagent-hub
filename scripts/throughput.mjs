// Compute effective output rate over wall time, including tools and setup.
// Never assign token counts to individual overlap segments by interpolation.
export function summarizeThroughput(records, now = Date.now()) {
  const spans = [];
  let missingUsage = 0;
  for (const job of records) {
    if (job.kind !== "delegate") continue;
    const attempts = job.attempts ?? [{
      start: Date.parse(job.startedAt), end: Date.parse(job.finishedAt),
      model: job.model, route: job.route, tokens: job.tokenUsage?.outputTokens,
      status: job.status, legacy: true,
    }];
    for (const a of attempts) {
      // An interrupted process has no reliable end time. It must not
      // contribute an open interval to every later job.
      if (job.status === "interrupted" && a.status === "running") continue;
      const end = a.status === "running" ? now : a.end;
      if (!Number.isFinite(a.start) || !Number.isFinite(end) || end <= a.start) continue;
      spans.push({ ...a, end });
    }
  }
  // Half-open intervals. Only a new start can raise another span's peak.
  const active = new Set();
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    for (const prior of active) if (prior.end <= span.start) active.delete(prior);
    active.add(span);
    for (const current of active) current.peak = Math.max(current.peak ?? 0, active.size);
  }
  const groups = new Map();
  for (const a of spans) {
    if (a.status === "running") continue;
    if (!Number.isFinite(a.tokens) || a.tokens <= 0) {
      missingUsage++;
      continue;
    }
    const peak = a.peak;
    const source = a.legacy ? "job" : "attempt";
    const key = JSON.stringify([source, a.model, a.route, peak, a.status]);
    if (!groups.has(key)) groups.set(key, {
      source, model: a.model, route: a.route, peak, status: a.status,
      samples: 0, outputTokens: 0, wallMs: 0,
    });
    const g = groups.get(key);
    g.samples++;
    g.outputTokens += a.tokens;
    g.wallMs += a.end - a.start;
  }
  return {
    metric: "Output tokens per wall second incl. tools. Peak concurrent visible retained delegates. Job estimates separate from attempts.",
    missingUsage,
    groups: [...groups.values()].map(g => ({ ...g, tokensPerSec: Number((1000 * g.outputTokens / g.wallMs).toFixed(2)) })),
  };
}
