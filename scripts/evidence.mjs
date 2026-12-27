// Offsets refer to the same persisted UTF-16 result exposed by subagent_wait.
// The source stays available for a full read even when only selected ranges are forwarded.
import { stableDigest } from "./run-store.mjs";

export const evidenceSchema = {
  type: "array", items: {
    type: "object", additionalProperties: false, required: ["jobId","start","end"],
    properties: { jobId: { type: "string" }, start: { type: "number" }, end: { type: "number" }, resultVersion: { type: "string" } },
  },
};

export function evidenceExcerpt(saved, ranges) {
  const body = saved.result.content[0].text;
  const version = stableDigest(saved.result);
  const valid = offset => Number.isSafeInteger(offset) && offset >= 0 && offset <= body.length &&
    !/[\uDC00-\uDFFF]/.test(body.charAt(offset));
  const selected = [];
  const omitted = [];
  let cursor = 0;
  for (const { start, end, resultVersion } of [...ranges].sort((a,b) => a.start - b.start)) {
    if (resultVersion && resultVersion !== version) throw Error("Evidence version changed");
    if (!valid(start) || !valid(end) || end <= start || start < cursor) throw Error("Invalid or overlapping evidence range");
    if (start > cursor) omitted.push([cursor,start]);
    selected.push("[" + start + "," + end + ") " + body.slice(start,end));
    cursor = end;
  }
  if (cursor < body.length) omitted.push([cursor,body.length]);
  for (const match of body.matchAll(/^.*(?:\[PLAN_OBJECTION\]|\[TECHNICAL_BLOCKER\]|\b(?:risk|unresolved|unknown|gap|todo)\b|风险|待核|未决|未知).*$/gim)) {
    if (omitted.some(([a,b]) => a < match.index + match[0].length && b > match.index))
      selected.push("[" + match.index + "] " + match[0]);
  }
  const header = { source: saved.job.jobId, resultVersion: version, omitted, totalChars: body.length };
  const excerpt = "Selected evidence " + JSON.stringify(header) + "\n" + selected.join("\n");
  if (Buffer.byteLength(excerpt) > 65536) throw Error("Evidence including unresolved items exceeds 64 KiB. Read the original.");
  return excerpt;
}
