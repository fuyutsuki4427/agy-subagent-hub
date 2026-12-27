import fs from "node:fs/promises";
import path from "node:path";

const prefix = "com.google.antigravity";
const fields = ["conversationId", "conversation-id", "conversation_id", "cascadeId", "cascade_id"];

export function resolveConversationScope(meta, env = process.env) {
  const ids = new Set(fields.flatMap(key => [meta?.[prefix + "/" + key], meta?.[prefix]?.[key], meta?.[key]])
    .filter(value => typeof value === "string" && value.trim()).map(value => value.trim()));
  if (ids.size > 1) throw Error("Conflicting conversation identifiers.");
  for (const key of fields) {
    for (const [value, source] of [[meta?.[prefix + "/" + key], prefix + "/" + key],
      [meta?.[prefix]?.[key], prefix + "." + key], [meta?.[key], key]]) {
      if (typeof value === "string" && value.trim()) return { conversationId: value.trim(), scopeSource: source };
    }
  }
  if (typeof meta?.sessionId === "string" && meta.sessionId.trim()) {
    return { conversationId: meta.sessionId.trim(), scopeSource: "sessionId" };
  }
  const configured = env.ANTIGRAVITY_CONVERSATION_ID?.trim();
  return { conversationId: configured || null, scopeSource: configured ? "environment" : "unknown" };
}

const dispatch = /^subagent_(delegate|batch|direct|scout|review)$/;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const unquote = value => typeof value === "string" ? value.replace(/^"|"$/g, "") : "";

function dispatchIds(body) {
  let ids;
  try {
    const data = JSON.parse(body);
    ids = Array.isArray(data?.jobIds) ? data.jobIds : [data?.jobId];
  } catch {
    // The compact transcript can truncate a batch after the complete jobIds array.
    const header = body.match(/^\{\s*"status"\s*:[^{}[\]]{0,512}"jobIds"\s*:\s*(\[[\s"\da-f,-]+\])/i);
    if (header) {
      try { ids = JSON.parse(header[1]); } catch { return []; }
    } else ids = [body.match(/^\[Model: [^\n]*?\bJob: ([\da-f-]{36})\b/i)?.[1]];
  }
  return ids.filter(id => typeof id === "string" && uuid.test(id));
}

// Only the original dispatch response counts. A later wait, copied prompt,
// review text or pasted job ID cannot assign a conversation.
export function receiptIds(transcript) {
  const ids = new Set();
  let pending = [];
  for (const line of transcript.split("\n")) {
    if (!line) continue;
    let step;
    try { step = JSON.parse(line); } catch { pending = []; continue; }
    if (step?.type !== "GENERIC") {
      pending = step?.type === "PLANNER_RESPONSE" && Array.isArray(step.tool_calls) ? step.tool_calls : [];
      continue;
    }
    const call = pending.shift();
    if (call?.name !== "call_mcp_tool" || !/^subagent-hub(?:_subagent-hub)?$/.test(unquote(call.args?.ServerName)) ||
        !dispatch.test(unquote(call.args?.ToolName)) || typeof step.content !== "string") continue;
    const body = step.content.replace(/^(?:(?:Created At|Completed At|Duration): [^\n]*\n)+/, "").trim();
    for (const id of dispatchIds(body)) ids.add(id);
  }
  return ids;
}

// Display attribution only. Never feed this map into authorization checks.
export async function matchReceipts(brain, wanted, since) {
  const matches = new Map();
  const dirs = await fs.readdir(brain, { withFileTypes: true });
  let count = 0;
  for (const dir of dirs) {
    if (!dir.isDirectory() || !uuid.test(dir.name)) continue;
    const file = path.join(brain, dir.name, ".system_generated", "logs", "transcript.jsonl");
    let handle;
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.mtimeMs < since) continue;
      if (++count > 12) return new Map();
      handle = await fs.open(file, "r");
      const length = Math.min(stat.size, 512 * 1024);
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, stat.size - length);
      const text = buffer.toString("utf8", 0, bytesRead);
      if (![...wanted].some(id => text.includes(id))) continue;
      for (const id of receiptIds(text)) {
        if (wanted.has(id)) matches.set(id, matches.has(id) ? null : dir.name);
      }
    } catch { /* Host logs are optional and may rotate during a read. */ }
    finally { await handle?.close(); }
  }
  return matches;
}

// Coalesce an entire batch. Never scan arbitrary directories for standalone servers.
export function createReceiptTracker(dataDir, onMatch) {
  const parent = path.dirname(dataDir);
  if (path.basename(parent) !== "plugin_data" || process.env.SUBAGENT_RECEIPTS === "false") return () => {};
  const brain = path.join(path.dirname(parent), "brain");
  const pending = new Map();
  let timer;
  async function refresh() {
    const wanted = new Set(pending.keys());
    try {
      const found = await matchReceipts(brain, wanted, Date.now() - 60_000);
      for (const [id, conversation] of found) {
        if (conversation) onMatch(id, conversation);
        pending.delete(id);
      }
    } catch { /* Loss of display attribution must not disrupt worker execution. */ }
    for (const id of wanted) {
      if (!pending.has(id)) continue;
      const attempts = pending.get(id) + 1;
      if (attempts >= 3) pending.delete(id);
      else pending.set(id, attempts);
    }
    timer = pending.size ? setTimeout(refresh, 3500).unref() : null;
  }
  return result => {
    const body = result?.content?.[0]?.text;
    if (typeof body !== "string") return;
    for (const id of dispatchIds(body)) pending.set(id, 0);
    if (!timer && pending.size) timer = setTimeout(refresh, 1200).unref();
  };
}
