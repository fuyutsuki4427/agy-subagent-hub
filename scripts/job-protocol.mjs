import { Buffer } from "node:buffer";

export const MAX_RESPONSE_BYTES = 512 * 1024;

// Keep the persisted report intact. Only bound the text returned to the host.
const SCOUT_PAGE_CHARS = 4000;

function size(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export function pagedResult(jobId, result, offset = 0, markPaged) {
  const output = result?.content?.[0]?.text ?? "";
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > output.length ||
      (offset > 0 && /[\uDC00-\uDFFF]/.test(output.charAt(offset)))) {
    throw new Error("resultOffset must be a valid character boundary in the result");
  }
  let end = Math.min(output.length, offset + (result?._meta?.scout ? SCOUT_PAGE_CHARS : 48_000));
  if (end < output.length && /[\uD800-\uDBFF]/.test(output.charAt(end - 1))) end--;
  const cursor = markPaged?.(jobId, offset, end, output.length) ?? end;
  const page = {
    jobId,
    remainingChars: output.length - cursor,
    ...(cursor < output.length ? { readWith: { jobId, resultOffset: cursor },
      reminder: "Unread output. Call subagent_wait with readWith until remainingChars is zero." } : {}),
    paged: true,
    offset,
    totalChars: output.length,
    nextOffset: end < output.length ? end : null,
    output: output.slice(offset, end),
  };
  return { isError: Boolean(result.isError), content: [{ type: "text", text: JSON.stringify(page) }] };
}

export function singleResult(jobId, result, markPaged) {
  const oversizedScout = result?._meta?.scout && result.content?.[0]?.text?.length > SCOUT_PAGE_CHARS;
  if (!oversizedScout && size(result) <= MAX_RESPONSE_BYTES) return result;
  return pagedResult(jobId, result, 0, markPaged);
}

export function batchResult(payload, markPaged) {
  const entries = payload.tasks ?? payload.results;
  const finish = response => {
    for (const entry of entries) {
      if (entry.paged && entry.readWith) markPaged(entry.jobId, 0, entry.readWith.resultOffset, entry.outputChars);
    }
    return response;
  };
  const build = () => {
    const unread = entries.filter(e => e.paged && e.readWith);
    if (unread.length) {
      payload.unread = unread.map(e => ({ ...e.readWith, remainingChars: e.outputChars - e.readWith.resultOffset }));
      payload.pageReminder = "Unread output. For each unread entry pass jobId and resultOffset to subagent_wait. Follow readWith until remainingChars is zero.";
    }
    return {
      isError: Boolean(payload.hasErrors),
      content: [{ type: "text", text: JSON.stringify(payload) }],
      structuredContent: payload,
    };
  };
  for (const entry of entries) {
    if (entry.preset !== "scout" || entry.unavailable || !(entry.output?.length > SCOUT_PAGE_CHARS)) continue;
    const end = /[\uD800-\uDBFF]/.test(entry.output[SCOUT_PAGE_CHARS - 1]) ? SCOUT_PAGE_CHARS - 1 : SCOUT_PAGE_CHARS;
    entry.outputChars = entry.output.length;
    entry.output = entry.output.slice(0, end);
    entry.paged = true;
    entry.readWith = { jobId: entry.jobId, resultOffset: end };
  }
  let response = build();
  if (size(response) <= MAX_RESPONSE_BYTES) return finish(response);
  for (const entry of entries.filter((item) => item.output && !item.unavailable).sort((left, right) => size(right.output) - size(left.output))) {
    entry.outputChars ??= entry.output.length;
    entry.paged = true;
    entry.readWith = { jobId: entry.jobId, resultOffset: 0 };
    delete entry.output;
    response = build();
    if (size(response) <= MAX_RESPONSE_BYTES) return finish(response);
  }
  for (const pending of payload.runningJobs ?? []) delete pending.telemetry;
  for (const entry of entries) delete entry.diffStat;
  response = build();
  if (size(response) > MAX_RESPONSE_BYTES) {
    for (const entry of [...entries, ...(payload.runningJobs ?? [])]) {
      delete entry.worktreePath;
      delete entry.model;
    }
    payload.metadataOmitted = true;
  }
  response = build();
  if (size(response) > MAX_RESPONSE_BYTES) {
    for (const entry of [...entries, ...(payload.runningJobs ?? [])]) {
      for (const key of Object.keys(entry)) {
        if (!["jobId", "id", "status", "ok", "isError", "paged", "readWith", "outputChars", "unavailable"].includes(key)) delete entry[key];
      }
    }
    delete payload.waitCommand;
    delete payload.waitArgs;
  }
  return finish(build());
}

export function acquireSession(store, registry, { sessionKey, threadId }, recheck) {
  const leases = [];
  let local;
  const release = () => {
    local?.release();
    while (leases.length) leases.pop().release();
  };
  const acquire = (key) => {
    const lease = store.tryAcquireSessionLock(key, { jobId: "session-turn" });
    if (!lease.acquired) throw new Error(`Session ${key} already has an active run`);
    leases.push(lease);
  };
  try {
    if (sessionKey) acquire(`key:${sessionKey}`);
    if (threadId) acquire(`thread:${threadId}`);
    recheck?.();
    local = registry.lock({ sessionKey, threadId });
    const threads = new Set(threadId ? [threadId] : []);
    return {
      bindThread(knownId) {
        if (knownId && !threads.has(knownId)) {
          acquire(`thread:${knownId}`);
          threads.add(knownId);
        }
        local.bindThread(knownId);
      },
      release,
    };
  } catch (error) {
    release();
    throw error;
  }
}

export function initializeJob(jobs, fields) {
  const current = jobs.get(fields.id);
  if (!current) return fields;
  if (!current.placeholder || current.settled) throw new Error(`Job ${fields.id} cannot be launched twice`);
  const startedAt = fields.startedAt;
  return Object.assign(current, fields, {
    placeholder: false,
    queuedAt: new Date(current.startedAt).toISOString(),
    startedAt,
    progressListeners: current.progressListeners,
    settlementListeners: current.settlementListeners,
  });
}

export function selectSnapshotSources(sources) {
  const inherited = new Set(sources.flatMap((source) => source.snapshotSources ?? []));
  return sources.filter((source) => !inherited.has(source.jobId));
}

/**
 * Plan topological snapshot composition steps for `sources`.
 * When multiple direct sources share any common ancestor in `snapshotSources` (diamond DAG),
 * expand shared ancestors in topological order so each node's incremental delta (`seedTree -> final`)
 * is applied exactly once instead of re-applying inherited changes and colliding.
 */
export function planSnapshotComposition(sources, resolveSource = null) {
  const deduped = [];
  const seenDirect = new Set();
  for (const source of Array.isArray(sources) ? sources : []) {
    if (!source?.jobId || seenDirect.has(source.jobId)) continue;
    seenDirect.add(source.jobId);
    deduped.push(source);
  }
  if (deduped.length <= 1) {
    return {
      sources: deduped,
      steps: deduped.map((source) => ({ source, incremental: false })),
    };
  }

  // Detect whether any two direct sources share a common ancestor in snapshotSources
  const seenAncestors = new Set();
  let hasSharedAncestor = false;
  for (const source of deduped) {
    const ancestors = new Set(Array.isArray(source.snapshotSources) ? source.snapshotSources : []);
    for (const id of ancestors) {
      if (seenAncestors.has(id)) {
        hasSharedAncestor = true;
        break;
      }
      seenAncestors.add(id);
    }
    if (hasSharedAncestor) break;
  }

  if (!hasSharedAncestor) {
    return {
      sources: deduped,
      steps: deduped.map((source) => ({ source, incremental: false })),
    };
  }

  if (typeof resolveSource !== "function") {
    throw new Error("Diamond snapshot composition requires a source resolver for shared ancestors.");
  }

  const ordered = [];
  const visited = new Set();
  const visiting = new Set();
  const byId = new Map(deduped.map((s) => [s.jobId, s]));

  const visit = (jobId) => {
    if (visited.has(jobId)) return;
    if (visiting.has(jobId)) {
      throw new Error(`Snapshot ancestor cycle detected involving job ${jobId}`);
    }
    const rec = byId.get(jobId) ?? resolveSource(jobId);
    if (!rec || !rec.worktreePath) {
      throw new Error(`Shared upstream snapshot ancestor ${jobId} is missing or has no live detached worktree.`);
    }
    visiting.add(jobId);
    for (const parentId of Array.isArray(rec.snapshotSources) ? rec.snapshotSources : []) {
      visit(parentId);
    }
    visiting.delete(jobId);
    visited.add(jobId);
    ordered.push(rec);
  };

  for (const source of deduped) {
    visit(source.jobId);
  }

  return {
    sources: ordered,
    steps: ordered.map((source) => {
      const hasParents = Array.isArray(source.snapshotSources) && source.snapshotSources.length > 0;
      if (hasParents && !source.seedTree) {
        throw new Error(`Upstream snapshot ${source.jobId} is missing its seedTree baseline for diamond composition.`);
      }
      return { source, incremental: hasParents };
    }),
  };
}

// Leave 30 seconds of headroom under the observed 180s host RPC timeout.
const DEFAULT_WAIT_SLICE_SEC = 150;

export function waitBudgetSec(jobs) {
  const total = jobs.reduce((seconds, job) => {
    const remaining = job?.deadlineAt ? (job.deadlineAt - Date.now()) / 1000 : 900;
    return seconds + Math.max(1, remaining);
  }, 0);
  const configured = Number(process.env.SUBAGENT_WAIT_SLICE_SEC ?? DEFAULT_WAIT_SLICE_SEC);
  const slice = Number.isSafeInteger(configured) && configured >= 0 ? configured : DEFAULT_WAIT_SLICE_SEC;
  return Math.min(slice || Infinity, 2_147_483, Math.ceil(total) + 30);
}
