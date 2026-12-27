// Count only recognizable test-runner totals. Unknown counts stay unknown.
export function reportedTestCount(output) {
  if (typeof output !== "string") return null;
  const totals = [...output.matchAll(/^(?:#|ℹ)\s+tests\s+(\d+)\s*$/gm)];
  if (totals.length) return totals.reduce((sum, match) => sum + Number(match[1]), 0);
  const rust = [...output.matchAll(/^test result: \w+\.\s+(\d+) passed;\s+(\d+) failed;/gm)];
  if (rust.length) return rust.reduce((sum, match) => sum + Number(match[1]) + Number(match[2]), 0);
  return /^(?:no tests ran|No tests found|No test files found)\b/im.test(output) ? 0 : null;
}
