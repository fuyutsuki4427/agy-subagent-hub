// Transport evidence comes only from Codex protocol errors, never a shell's
// stdout, user prompt, assistant reply or a generic period of inactivity.
export function networkReason(message) {
  if (typeof message !== "string" || /unauthorized|forbidden|invalid.api.key|permission denied|usage limit|quota|rate.limit|\b(?:400|401|403|404|429)\b/i.test(message)) return null;
  if (/falling back from websockets? to https?/i.test(message)) return "https_fallback";
  if (/workspace routing discovery failed/i.test(message)) return "routing";
  if (/websocket.{0,60}(?:disconnect|closed|handshake failed|timed out)/i.test(message)) return "websocket";
  if (/stream disconnected|response stream (?:closed|disconnected|interrupted)|connection (?:reset|timed out|refused)|ECONNRESET|ETIMEDOUT|EAI_AGAIN|error sending request for url/i.test(message)) return "transport";
  return /^reconnecting\b/i.test(message) ? "reconnect" : null;
}

export function canRetryReview(result, remaining, route) {
  if (route !== "subscription" || result.ok || result.aborted || result.timedOut ||
      remaining < 30_000 || result.actionCount > 0 || result.usage?.output_tokens > 0 || result.finalMessage?.trim()) return false;
  const errors = result.errors ?? [];
  if (result.failure?.category && result.failure.category !== "transport") return false;
  if (errors.some(s => /unauthorized|forbidden|permission denied|quota|usage limit|rate.limit|\b(?:400|401|403|404|429)\b/i.test(s))) return false;
  const reason = networkReason(errors.at(-1));
  return ["routing", "websocket", "transport"].includes(reason);
}

export function delegateSeconds(args) {
  if (args.timeoutSec != null) return args.timeoutSec;
  const large = args.taskType === "complex" || (args.strictVerification && args.prompt?.length >= 6000);
  return args.sandbox === "workspace-write" && large ? 1800 : 900;
}

export function graceSeconds(args) {
  return args.networkGraceSec ?? (args.timeoutSec == null ? 180 : 0);
}

// Count the union of observed retry windows. A single stale notification
// cannot earn more than 30s. The job shares one allowance across all attempts.
export function createNetworkBudget(base, capMs, log, now = Date.now) {
  let since = null;
  let credited = 0;
  let count = 0;
  let reconnects = 0;
  let reason = null;
  let retries = 0;
  const elapsed = () => since === null ? 0 : Math.max(0, Math.min(30_000, now() - since));
  const credit = () => Math.min(capMs, credited + elapsed());
  const deadline = () => base + credit();
  const snapshot = () => ({
    count, reconnects, reason, retries, reconnecting: since !== null,
    compensationMs: credit(), capMs, baseDeadlineAt: base,
    windowStart: since, bankedMs: credited,
  });
  function close(resumed = false) {
    if (since === null) return;
    credited = credit();
    since = null;
    log((resumed ? "progress resumed" : "connection attempt ended") + "; credited " + credited + "ms");
  }
  function observe(evt) {
    if (!evt) return;
    if (evt.type === "error") {
      const next = networkReason(evt.message);
      if (!next) return;
      if (now() >= deadline()) return;
      credited = credit();
      since = now();
      count++;
      if (/^reconnecting\b/i.test(evt.message) || evt.willRetry === true) reconnects++;
      reason = next;
      log("connection event #" + count + ": " + reason);
    } else if (["tokenUsage", "reasoningSummary", "planUpdated"].includes(evt.type) ||
        (evt.type === "heartbeat" && ["streaming", "thinking"].includes(evt.phase)) ||
        (evt.type === "activity" && evt.kind !== "error" && evt.phase === "started")) {
      close(true);
    }
  }
  function retry() {
    retries++;
    log("retrying read-only review once on the same subscription");
  }
  return { observe, close, snapshot, deadline, retry };
}
