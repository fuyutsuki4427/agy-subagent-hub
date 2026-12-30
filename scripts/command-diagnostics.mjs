import { createHash } from "node:crypto";
import { cleanDiagnosticText } from "./subprocess-utils.mjs";

export const WINDOWS_COMMAND_GUIDANCE = [
  "Use PowerShell (fastsh disabled). Report sandbox setup failures promptly.",
  "Run optional rg lookups separately. Only for these, exit 1 means no matches. Preserve exit 2 and other errors.",
  "Check optional paths with Test-Path -LiteralPath. Use paths or rg -g, avoid braces and wildcard arguments. Inspect failures before retrying.",
].join(" ");

// A completed model turn can contain only failed process launches. Resource
// enumeration is discovery, not proof that the agent read any files.
export function createCommandHealth() {
  let launchFailures = 0;
  let executed = false;
  return {
    observe(item) {
      if (item.type === "commandExecution" || item.type === "command_execution") {
        const code = item.exitCode ?? item.exit_code;
        if (code === -1) launchFailures++;
        else if (Number.isInteger(code) || item.status === "completed") executed = true;
        return;
      }
      if (item.status !== "completed" || item.success === false || item.error) return;
      if (item.type === "fileChange" || item.type === "file_change") executed = true;
      if (["mcpToolCall", "dynamicToolCall", "mcp_tool_call"].includes(item.type) &&
          item.tool && !/list_mcp_resource/.test(item.tool) && !item.result?.isError) executed = true;
    },
    failure() {
      if (!launchFailures || executed) return null;
      return {
        category: "access-policy",
        sandboxFailure: true,
        message: "All command attempts returned exit=-1 (" + launchFailures +
          "). Check the sandbox setup helper and proxy/firewall settings before retrying.",
      };
    },
  };
}

const MAX_COMMAND = 16_384;
const MAX_SUMMARY = 640;

function redact(text) {
  if (/-----BEGIN [^-]*PRIVATE KEY-----|(?:password|secret|api[-_ ]?key|token)\s*[:=]\s*['"]?[ \t]*\r?\n/i.test(text)) return "[redacted]";
  return cleanDiagnosticText(text).split("\n").map(line =>
    /(?:\w+:\/\/[^/\s]+@|[?&][\w.-]+=|(?:sk-|gh[pousr]_|github_pat_|AKIA|eyJ)[\w.-]{8,}|[\w+-]{48,}|\b(?:passwd|pwd|access_key)\b\s*[:=])/i.test(line)
      ? "[redacted]" : line
  ).join("\n");
}

export function commandText(command) {
  return Array.isArray(command) ? command.join(" ") : typeof command === "string" ? command : "";
}

export function displayCommand(command) {
  const text = redact(commandText(command));
  if (text.length <= MAX_COMMAND) return text;
  return text.slice(0, MAX_COMMAND - 1030) + "\n[…]\n" + text.slice(-1024);
}

// Only recognize a single, empty, optional instruction-file probe. Never infer
// shell success from the last line of a script or the clipped trace preview.
function optionalProbe(command, output) {
  if (typeof output !== "string" || output.trim()) return false;
  let body = commandText(command).trim();
  const shell = /^(?:"[^"]*[\\/]pwsh\.exe"|pwsh(?:\.exe)?|powershell(?:\.exe)?)\s+-Command\s+(.+)$/i.exec(body);
  if (shell) {
    body = shell[1].trim();
    // Codex can encode single quotes in a PowerShell script as adjacent
    // quoted fragments. Only normalize those before the strict allowlist.
    if (body.startsWith("'") && body.endsWith('"') && body.includes("'\"'")) {
      body = body.slice(1, -1).replaceAll("'\"'", "'");
    } else if (/^(['"]).*\1$/.test(body)) body = body.slice(1, -1);
  }
  return /^(?:rtk[ \t]+)?rg[ \t]+--files(?:[ \t]+--hidden)?[ \t]+-g[ \t]+(?:AGENTS\.md|'AGENTS\.md'|"AGENTS\.md")(?:[ \t]+-g[ \t]+(?:'![\w.-]+'|"![\w.-]+"|![\w.-]+))*$/.test(body);
}

// Combined output can include file contents. Keep only diagnostic lines, never
// arbitrary stdout, context lines or a fallback dump of the output tail.
function summarize(output) {
  if (typeof output !== "string" || !output) return "";
  if (output.length > 32_768) {
    const newline = output.indexOf("\n", output.length - 32_768);
    if (newline < 0) return "";
    output = output.slice(newline + 1);
  }
  const lines = redact(output).split("\n").filter(line =>
    /^\s*(?:error(?:\[[\w-]+\])?:|fatal:|FAIL\b|test result: FAILED|rg:|(?:TypeError|ValueError|SyntaxError|AssertionError|ParserError|CommandNotFoundException|ModuleNotFoundError|FileNotFoundError):|Error \[(?:ERR_)?MODULE_NOT_FOUND\]:|(?:Get-Content|Get-Item|Resolve-Path):|[^:\n]{1,150}:\d+:\d+: error\b)/i.test(line)
  );
  return lines.slice(-3).map(line => line.slice(0, 240)).join("\n").slice(0, MAX_SUMMARY);
}

export function failureDiagnostic(item) {
  const code = item.exitCode ?? item.exit_code;
  if (!Number.isInteger(code) || code === 0) return undefined;
  const output = item.aggregatedOutput ?? item.aggregated_output;
  const empty = code === 1 && !item.stderr && optionalProbe(item.command, output);
  const summary = empty ? "" : summarize(item.stderr || output);
  return {
    state: empty ? "no_match" : "failed",
    command: displayCommand(item.command),
    ...(summary ? { summary } : {}),
  };
}

export function readDiagnostic(value) {
  if (!value || !["failed", "no_match", "recovered"].includes(value.state)) return undefined;
  return {
    state: value.state,
    command: typeof value.command === "string" ? value.command.slice(0, MAX_COMMAND) : "",
    ...(typeof value.summary === "string" ? { summary: value.summary.slice(0, MAX_SUMMARY) } : {}),
  };
}

// Keep matching metadata in memory only. A concurrent success that started
// before the failure is not evidence of a successful rerun.
export function createRecoveryTracker() {
  const starts = new Map();
  const failures = new WeakMap();
  let sequence = 0;
  return (evt, trace, cwd) => {
    if (evt.kind !== "commandExecution") return;
    if (evt.phase === "started") {
      if (evt.itemId) starts.set(evt.itemId, ++sequence);
      return;
    }
    const start = starts.get(evt.itemId);
    starts.delete(evt.itemId);
    const result = evt.commandResult;
    if (!result || !commandText(result.command) || !cwd) return;
    const key = createHash("sha256").update(JSON.stringify([cwd, result.command])).digest("hex");
    if (evt.diagnostic?.state === "failed") {
      failures.set(evt.diagnostic, { key, end: ++sequence });
    } else if (start && result.outcome === "exit=0") {
      for (const entry of trace) {
        const failure = failures.get(entry.diagnostic);
        if (failure?.key === key && failure.end < start) entry.diagnostic.state = "recovered";
      }
    }
  };
}

export function reviewDiagnostic(message) {
  const detail = typeof message === "string" ? redact(message).trim().slice(0, MAX_SUMMARY) : "";
  return { type: detail.includes("unrecognized configuration setting") ? "warning" : "error",
    text: detail || "Review error event without a message. Check the final review status." };
}
