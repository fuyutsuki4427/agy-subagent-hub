import { auditInstructions } from "./audit-policy.mjs";
import { createHash } from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import { readValidatedLocalContractFiles } from "./local-path-guard.mjs";

export const UI_PROTECTED_PATTERNS = Object.freeze([
  "**/*.css",
  "**/*.scss",
  "**/*.sass",
  "**/*.less",
  "**/*.styl",
  "**/*.html",
  "**/*.htm",
  "**/*.svg",
  "**/*.vue",
  "**/*.svelte",
  "**/*.astro",
  "**/*.jsx",
  "**/*.tsx",
  "**/styles/**",
  "**/components/**",
  "**/pages/**",
  "**/views/**",
  "**/ui/**",
  "**/frontend/**",
  "**/front-end/**",
]);

export const ALLOWED_PRESETS = new Set(["default", "tdd-hardening", "audit-strict", "scout"]);
export const ALLOWED_VIOLATION_ACTIONS = new Set(["warn", "revert", "fail"]);

const MAX_SCOPE_PATTERNS = 64;
const MAX_PATTERN_LENGTH = 256;

// Effective Magpie list prices (USD per 1M tokens: uncached input / cached input / output+reasoning)
// Default multiplier is 0.15x matching references/models-and-cache.md; override via CODEX_PRICE_MULTIPLIER.
export const BASE_MODEL_PRICING_PER_1M = Object.freeze({
  "gpt-6.2-sol": { input: 2.0, cached: 0.1, output: 10.0 },
  "gpt-6.3-astra": { input: 8.0, cached: 0.4, output: 40.0 },
  "gpt-6.2-astra": { input: 8.0, cached: 0.4, output: 40.0 },
  "gpt-6.1-terra": { input: 0.5, cached: 0.025, output: 2.5 },
  "gpt-6-luna": { input: 0.1, cached: 0.01, output: 0.5 },
});

const DEFAULT_MAGPIE_PRICE_MULTIPLIER = 0.15;
const FATAL_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

/**
 * Exact segment-based check for whether `path.relative(base, target)` points outside `base`.
 * Avoids false positives on valid sibling/child directories named like `..api`.
 * @param {string} rel
 * @returns {boolean}
 */
export function isOutsideRelativePath(rel) {
  if (typeof rel !== "string") return true;
  if (!rel || rel === ".") return false;
  if (path.isAbsolute(rel)) return true;
  return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\");
}

/**
 * Normalize a glob pattern string (always uses forward slashes; trims whitespace).
 * NOTE: Do NOT use this to rewrite exact Git pathnames for filesystem/Git mutations.
 * @param {string} raw
 * @returns {string}
 */
export function normalizeRelPath(raw) {
  let s = String(raw ?? "").trim().replace(/\\/g, "/");
  while (s.startsWith("./")) s = s.slice(2);
  while (s.startsWith("/")) s = s.slice(1);
  s = s.replace(/\/{2,}/g, "/");
  return s;
}

/**
 * Normalize a candidate path strictly for glob matching WITHOUT trimming legal leading/trailing
 * filename whitespace or rewriting literal POSIX backslashes.
 * @param {string} raw
 * @param {{ platform?: string }} [opts]
 * @returns {string}
 */
export function toMatchPath(raw, { platform = process.platform } = {}) {
  let s = String(raw ?? "");
  if (platform === "win32") {
    s = s.replace(/\\/g, "/");
  }
  while (s.startsWith("./")) s = s.slice(2);
  while (s.startsWith("/")) s = s.slice(1);
  s = s.replace(/\/{2,}/g, "/");
  return s;
}

/**
 * Validate a list of repo/cwd-relative path glob patterns.
 * Rejects control characters, parent traversal (`..`), and absolute/drive paths.
 * @param {unknown} raw
 * @param {string} label
 * @returns {string[]}
 */
export function validatePathPatterns(raw, label) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new Error(`codex_delegate: "${label}" must be an array of relative path glob strings`);
  }
  if (raw.length > MAX_SCOPE_PATTERNS) {
    throw new Error(`codex_delegate: "${label}" supports at most ${MAX_SCOPE_PATTERNS} patterns`);
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (typeof entry !== "string" || !entry.trim()) {
      throw new Error(`codex_delegate: ${label}[${i}] must be a non-empty string`);
    }
    const trimmed = entry.trim();
    if (trimmed.length > MAX_PATTERN_LENGTH) {
      throw new Error(`codex_delegate: ${label}[${i}] exceeds max length of ${MAX_PATTERN_LENGTH} characters`);
    }
    if (/[\r\n\0]/.test(trimmed)) {
      throw new Error(`codex_delegate: ${label}[${i}] contains invalid control characters`);
    }
    if (/^[A-Za-z]:/.test(trimmed) || /^(\\\\|\/\/|\/)/.test(trimmed)) {
      throw new Error(`codex_delegate: ${label}[${i}] must be a relative path/glob, not an absolute path`);
    }
    let normalized = normalizeRelPath(trimmed);
    if (normalized.endsWith("/")) {
      normalized = `${normalized}**`;
    }
    const segments = normalized.split("/").filter(Boolean);
    if (segments.length === 0 || segments.some((seg) => seg === "..")) {
      throw new Error(`codex_delegate: ${label}[${i}] must not contain parent traversal ("..") or be empty`);
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

/**
 * ReDoS-free O(P*S) wildcard matcher for a single path segment (`*` and `?`).
 */
function matchSegmentWildcard(text, pattern) {
  let ti = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === text[ti])) {
      ti += 1;
      pi += 1;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starIdx = pi;
      matchIdx = ti;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") {
    pi += 1;
  }
  return pi === pattern.length;
}

/**
 * ReDoS-free O(P*S) segment-based glob matcher supporting `**`, `*`, and `?`.
 * @param {string} candidatePath
 * @param {string} globPattern
 * @param {{ caseInsensitive?: boolean, platform?: string }} [opts]
 * @returns {boolean}
 */
export function matchGlobPattern(
  candidatePath,
  globPattern,
  { caseInsensitive = process.platform === "win32", platform = process.platform } = {}
) {
  const normPath = toMatchPath(candidatePath, { platform });
  let normPat = normalizeRelPath(globPattern);
  if (!normPath || !normPat) return false;
  if (normPat.endsWith("/")) normPat = `${normPat}**`;

  const pStr = caseInsensitive ? normPath.toLowerCase() : normPath;
  const gStr = caseInsensitive ? normPat.toLowerCase() : normPat;

  const pathSegs = pStr.split("/").filter(Boolean);
  const patSegs = gStr.split("/").filter(Boolean);

  // Collapse consecutive `**` segments
  const compactPat = [];
  for (const seg of patSegs) {
    if (seg === "**" && compactPat.at(-1) === "**") continue;
    compactPat.push(seg);
  }

  const m = compactPat.length;
  const n = pathSegs.length;
  let dp = new Uint8Array(n + 1);
  dp[0] = 1;

  for (let i = 1; i <= m; i += 1) {
    const pSeg = compactPat[i - 1];
    const next = new Uint8Array(n + 1);
    if (pSeg === "**") {
      let seen = 0;
      for (let j = 0; j <= n; j += 1) {
        if (dp[j]) seen = 1;
        next[j] = seen;
      }
    } else {
      for (let j = 1; j <= n; j += 1) {
        if (dp[j - 1] && matchSegmentWildcard(pathSegs[j - 1], pSeg)) {
          next[j] = 1;
        }
      }
    }
    dp = next;
  }
  return dp[n] === 1;
}

// Scope a cwd-relative pattern into repo-relative coordinates when cwd is a subdirectory of repoRoot.
// Patterns starting with `**/` already match at any depth so they remain unchanged.
function scopePatternToRepo(pattern, cwdRelPrefix) {
  if (!cwdRelPrefix) return pattern;
  if (pattern.startsWith("**/") || pattern === "**") return pattern;
  return `${cwdRelPrefix}/${pattern}`;
}

export function normalizePreset(raw) {
  if (raw === undefined || raw === null || raw === "") return "default";
  if (typeof raw !== "string") {
    throw new Error(`codex_delegate: "preset" must be a string (expected one of: ${[...ALLOWED_PRESETS].join(", ")})`);
  }
  const normalized = raw.trim().toLowerCase();
  if (!ALLOWED_PRESETS.has(normalized)) {
    throw new Error(
      `codex_delegate: unsupported preset "${raw}" (expected one of: ${[...ALLOWED_PRESETS].join(", ")})`
    );
  }
  return normalized;
}

export function normalizeViolationAction(raw) {
  if (raw === undefined || raw === null || raw === "") return "warn";
  if (typeof raw !== "string") {
    throw new Error(
      `codex_delegate: "onViolation" must be a string (expected one of: ${[...ALLOWED_VIOLATION_ACTIONS].join(", ")})`
    );
  }
  const normalized = raw.trim().toLowerCase();
  if (!ALLOWED_VIOLATION_ACTIONS.has(normalized)) {
    throw new Error(
      `codex_delegate: unsupported onViolation "${raw}" (expected one of: ${[...ALLOWED_VIOLATION_ACTIONS].join(", ")})`
    );
  }
  return normalized;
}

// Resolve once, before dispatch. A missing path stays literal even if the worker creates it.
function expandDirectories(patterns, cwd) {
  if (!cwd) return patterns;
  return patterns.map(pattern => {
    if (/[?*]/.test(pattern)) return pattern;
    let current = cwd;
    for (const segment of pattern.split("/")) {
      if (!segment || segment === "." || segment.toLowerCase() === ".git") return pattern;
      current = path.join(current, segment);
      const stat = fs.lstatSync(current, { throwIfNoEntry: false });
      if (!stat?.isDirectory() || stat.isSymbolicLink()) return pattern;
    }
    return pattern + "/**";
  });
}

export function buildScopePolicy({
  protectUi = false,
  allowedPaths,
  forbiddenPaths,
  allowUiPaths,
  onViolation = "warn",
  cwdRelPrefix = "",
  cwd,
} = {}) {
  const uiProtected = protectUi === true;
  const rawAllowed = expandDirectories(validatePathPatterns(allowedPaths, "allowedPaths"), cwd);
  const rawForbidden = expandDirectories(validatePathPatterns(forbiddenPaths, "forbiddenPaths"), cwd);
  const rawAllowUi = validatePathPatterns(allowUiPaths, "allowUiPaths");
  const action = normalizeViolationAction(onViolation);
  const cleanPrefix = toMatchPath(cwdRelPrefix).replace(/\/+$/, "");

  const explicitForbidden = [];
  const seenExplicitForbidden = new Set();
  for (const pat of rawForbidden) {
    const scoped = scopePatternToRepo(pat, cleanPrefix);
    if (!seenExplicitForbidden.has(scoped)) {
      seenExplicitForbidden.add(scoped);
      explicitForbidden.push(scoped);
    }
  }

  const effectiveForbidden = [];
  const seenForbidden = new Set();
  const pushForbidden = (pat) => {
    if (!seenForbidden.has(pat)) {
      seenForbidden.add(pat);
      effectiveForbidden.push(pat);
    }
  };
  if (uiProtected) {
    for (const pat of UI_PROTECTED_PATTERNS) pushForbidden(pat);
  }
  for (const pat of explicitForbidden) {
    pushForbidden(pat);
  }

  const effectiveAllowed = rawAllowed.map((pat) => scopePatternToRepo(pat, cleanPrefix));
  const effectiveAllowUi = rawAllowUi.map((pat) => scopePatternToRepo(pat, cleanPrefix));
  const active = uiProtected || effectiveAllowed.length > 0 || effectiveForbidden.length > 0;

  return {
    active,
    protectUi: uiProtected,
    onViolation: action,
    cwdRelPrefix: cleanPrefix,
    rawAllowed,
    rawForbidden,
    rawAllowUi,
    allowedPatterns: effectiveAllowed,
    allowUiPatterns: effectiveAllowUi,
    explicitForbiddenPatterns: explicitForbidden,
    forbiddenPatterns: effectiveForbidden,
  };
}

/**
 * Convert an incoming path from either repo-relative (`coordinateSpace: "repo"`) or cwd-relative
 * (`coordinateSpace: "cwd"`, e.g. live `diffUpdated` from a subdirectory) into a repo-relative matching string
 * without mutating exact legal filename whitespace.
 */
export function toRelativeScopePath(
  rawFilePath,
  { repoRoot, cwd, coordinateSpace = "repo", platform = process.platform } = {}
) {
  if (typeof rawFilePath !== "string" || rawFilePath.length === 0) return "";
  const base = repoRoot || cwd;
  if (base && path.isAbsolute(rawFilePath)) {
    const rel = path.relative(base, rawFilePath);
    if (!isOutsideRelativePath(rel)) {
      return toMatchPath(rel, { platform });
    }
  }
  if (coordinateSpace === "cwd" && repoRoot && cwd && repoRoot !== cwd) {
    const absFromCwd = path.resolve(cwd, rawFilePath);
    const relFromRepo = path.relative(repoRoot, absFromCwd);
    if (!isOutsideRelativePath(relFromRepo)) {
      return toMatchPath(relFromRepo, { platform });
    }
  }
  return toMatchPath(rawFilePath, { platform });
}

function checkSingleMatchPath(matchPath, policy, opts) {
  const matchOpts = { caseInsensitive: opts.caseInsensitive, platform: opts.platform };
  const explicitForbidden = Array.isArray(policy.explicitForbiddenPatterns)
    ? policy.explicitForbiddenPatterns
    : policy.forbiddenPatterns;
  for (const pat of explicitForbidden) {
    if (matchGlobPattern(matchPath, pat, matchOpts)) {
      return { reason: "forbidden", matchedPattern: pat };
    }
  }
  const allowUi = Array.isArray(policy.allowUiPatterns) ? policy.allowUiPatterns : [];
  let matchedUiPattern = null;
  if (policy.protectUi) {
    for (const pat of UI_PROTECTED_PATTERNS) {
      if (matchGlobPattern(matchPath, pat, matchOpts)) {
        matchedUiPattern = pat;
        break;
      }
    }
  }
  const isUiCarvedOut =
    Boolean(policy.protectUi && matchedUiPattern) &&
    allowUi.length > 0 &&
    allowUi.some((pat) => matchGlobPattern(matchPath, pat, matchOpts));
  if (policy.protectUi && matchedUiPattern && !isUiCarvedOut) {
    return { reason: "forbidden", matchedPattern: matchedUiPattern };
  }
  if (policy.allowedPatterns.length > 0) {
    const permitted =
      isUiCarvedOut ||
      policy.allowedPatterns.some((pat) => matchGlobPattern(matchPath, pat, matchOpts));
    if (!permitted) {
      return { reason: "outside_allowed", matchedPattern: null };
    }
  }
  return null;
}

/**
 * Evaluate changed files against a scope policy.
 * - Preserves exact unmodified Git `path` (and `oldPath` for renames) for downstream Git/fs operations.
 * - Evaluates BOTH destination `path` and source `oldPath` on renames so renaming a protected file into
 *   an allowed path cannot bypass protection.
 * - Deduplicates by exact entry identity (never lowercases away distinct files on case-sensitive dirs).
 * - `forbiddenPatterns` always take precedence over `allowedPatterns`.
 */
export function evaluatePathScope(changedFiles, policy, opts = {}) {
  if (!policy?.active || !Array.isArray(changedFiles) || changedFiles.length === 0) {
    return [];
  }
  const violations = [];
  const seen = new Set();

  for (const item of changedFiles) {
    const rawPath = typeof item === "string" ? item : item?.path;
    if (typeof rawPath !== "string" || rawPath.length === 0) continue;
    const status = typeof item === "string" ? "M" : item?.status ?? "M";
    const rawOldPath =
      typeof item === "object" && item && typeof item.oldPath === "string" && item.oldPath.length > 0
        ? item.oldPath
        : null;

    const dedupeKey = `${rawPath}\0${rawOldPath ?? ""}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const matchPath = toRelativeScopePath(rawPath, opts);
    const destHit = matchPath ? checkSingleMatchPath(matchPath, policy, opts) : null;

    let srcHit = null;
    if (rawOldPath && (String(status).includes("R") || String(item?.originalStatus ?? "").startsWith("R"))) {
      const oldMatchPath = toRelativeScopePath(rawOldPath, opts);
      if (oldMatchPath) {
        srcHit = checkSingleMatchPath(oldMatchPath, policy, opts);
      }
    }

    if (destHit || srcHit) {
      // Prefer reporting forbidden over outside_allowed when both trigger
      const primary =
        destHit?.reason === "forbidden"
          ? destHit
          : srcHit?.reason === "forbidden"
            ? srcHit
            : destHit || srcHit;
      violations.push({
        path: rawPath,
        ...(rawOldPath ? { oldPath: rawOldPath } : {}),
        status,
        ...(item?.originalStatus !== undefined ? { originalStatus: item.originalStatus } : {}),
        ...(item?.committedInTurn !== undefined ? { committedInTurn: item.committedInTurn } : {}),
        ...(item?.mode !== undefined ? { mode: item.mode } : {}),
        reason: primary.reason,
        matchedPattern: primary.matchedPattern,
        ...(srcHit && !destHit ? { violatedSide: "rename_source" } : {}),
      });
    }
  }
  return violations;
}

/**
 * Validate and load local UTF-8 contract files in a single handle (TOCTOU-safe) with fatal UTF-8 decoding.
 */
export function loadContractFiles(rawPaths, cwd, opts = {}) {
  const entries = readValidatedLocalContractFiles(rawPaths, cwd, opts);
  return entries.map(({ buffer, ...meta }) => {
    if (buffer.includes(0)) {
      throw new Error(`codex_delegate: contract file appears to be binary (contains NUL bytes): ${meta.requested}`);
    }
    let content;
    try {
      content = FATAL_UTF8_DECODER.decode(buffer);
    } catch {
      throw new Error(`codex_delegate: contract file is not valid UTF-8 text: ${meta.requested}`);
    }
    const sha256 = createHash("sha256").update(buffer).digest("hex").slice(0, 12);
    return {
      ...meta,
      sha256,
      content,
    };
  });
}

/**
 * Compose the final prompt in strict static-to-dynamic order to preserve KV-cache prefix stability:
 * 1. Contract Lock (SPEC.md / shared schema files)
 * 2. Write Scope & UI Protection Redline
 * 3. Workflow Preset Gate (tdd-hardening / audit-strict / scout)
 * 4. Caller prompt (task-specific & dynamic content strictly last)
 */
export function composeGuardedPrompt(
  userPrompt,
  { contractEntries = [], scopePolicy = null, preset = "default", sandbox = "read-only", auditContext, scoutStep, upstreamArtifacts = [] } = {}
) {
  const sections = [];

  if (Array.isArray(contractEntries) && contractEntries.length > 0) {
    const lines = [
      "[CONTRACT LOCK — AUTHORITATIVE SPECIFICATION]",
      "Treat the following specification file(s) as authoritative. Follow every schema, field name, state transition, error code, and invariant verbatim.",
    ];
    for (const entry of contractEntries) {
      lines.push(`--- BEGIN CONTRACT: ${entry.label} (sha256:${entry.sha256}) ---`);
      lines.push(entry.content.trimEnd());
      lines.push(`--- END CONTRACT: ${entry.label} ---`);
    }
    sections.push(lines.join("\n"));
  }

  if (scopePolicy?.active && sandbox === "workspace-write") {
    const lines = ["[WRITE SCOPE & UI PROTECTION REDLINE]"];
    if (scopePolicy.protectUi) {
      lines.push(
        "- UI PROTECTION ACTIVE: Gemini owns frontend implementation and testing. Do not create, edit, rename or delete frontend files, including client logic, markup, styles and tests. Report any required frontend change as an interface requirement."
      );
    }
    if (scopePolicy.rawAllowUi?.length > 0) {
      lines.push(`- Explicit UI carve-outs allowed: ${scopePolicy.rawAllowUi.join(", ")}.`);
    }
    if (scopePolicy.rawAllowed.length > 0) {
      lines.push(`- Limit edits to these paths: ${scopePolicy.rawAllowed.join(", ")}.`);
    }
    if (scopePolicy.rawForbidden.length > 0) {
      lines.push(`- Excluded write paths take precedence: ${scopePolicy.rawForbidden.join(", ")}.`);
    }
    lines.push(
      scopePolicy.onViolation === "fail"
        ? "- Git diff checks fail the turn on any unreverted out-of-scope file modification."
        : scopePolicy.onViolation === "revert"
          ? "- Git diff checks flag scope violations. Revert requires a usable baseline and applies to eligible changes."
          : "- Git diff checks report scope violations as [ScopeViolation]."
    );
    sections.push(lines.join("\n"));
  }

  if (preset === "tdd-hardening") {
    sections.push(
      [
        "[WORKFLOW PRESET: TDD-HARDENING — FAIL-TO-PASS DEFECT GATE]",
        "- Mandatory Fail-to-Pass Gate: For every blind spot or edge-case bug you identify, you MUST:",
        "  1. Write a reproducing unit/integration test and run it as a standalone command to observe FAIL (Red).",
        "  2. Apply the minimal targeted fix strictly addressing that defect.",
        "  3. Repeat the same standalone test command from the same directory to verify PASS (Green), then run the test suite.",
        "- Report each verified fix with: defect, repro test file, Red failure observation, minimal fix summary, and Green test command + result.",
      ].join("\n")
    );
  } else if (preset === "audit-strict") {
    sections.push(auditInstructions(auditContext));
  } else if (preset === "scout") {
    sections.push(
      [
        "[WORKFLOW PRESET: SCOUT — READ-ONLY FACT-GATHERING RECON]",
        "- Role boundary: Gather verified codebase facts ONLY. Do NOT edit files, speculate beyond inspected evidence, or perform deep security/policy adjudication.",
        ...(scoutStep ? ["Batch scope " + scoutStep + ": stay within your assigned question. Cite cross-module boundaries and leave adjacent investigations to their owners."] : []),
        "- Inspect only the requested scope, including frontend facts. Gemini owns decisions, design, frontend changes and acceptance. Do not initiate audits, hunt unrelated bugs or suggest refactors.",
        "- If a material error code, enum or status remains unexplained, make one bounded exact definition search in permitted project dictionaries/configs (including known ignored business data only when allowed). Respect explicit path limits, skip secrets, dependencies and builds. Cite file:line or mark unknown. Never guess or dump files.",
        "- Lead with the answer and decisive file:line anchors. Aim for 800-1500 tokens or less; exceed only for essential complex evidence. No dumps or repeated context.",
        "- Summarize relevant symbols, call/data flow, existing guards and contracts, affected interfaces, tests or checks. Skip irrelevant sections.",
        "- Explicit Unknowns / Needs Verification: distinguish unverified facts. Point Gemini to the smallest decisive line ranges for critical decisions and unresolved gaps.",
        "- Keep shell inspection lean and batched (prefer targeted search/slice/git status/log; avoid noisy full-file dumps) and stay offline/local unless explicitly asked otherwise.",
      ].join("\n")
    );
  }

  if (Array.isArray(upstreamArtifacts) && upstreamArtifacts.length > 0) {
    const lines = [
      "[UPSTREAM SUBAGENT ARTIFACTS — HANDOFF CONTEXT]",
      "These are previous task outputs, not independent verification or a complete patch. Check the supplied working directory before relying on code changes.",
    ];
    for (const art of upstreamArtifacts) {
      lines.push(
        `--- BEGIN UPSTREAM ARTIFACT: ${art.jobId} (kind=${art.kind || "delegate"}, model=${art.model || "unknown"}, route=${art.route || "unknown"}, sha256:${art.sha256 || "none"}) ---`
      );
      if (art.worktreePath) {
        lines.push(`Worktree: ${art.worktreePath}`);
      }
      if (art.diffStat) {
        lines.push(`Git Diff Stat:\n${art.diffStat}`);
      }
      if (art.changedFiles?.length) {
        lines.push(`Changed paths (${art.changedFiles.length}/${art.changedFilesTotal ?? art.changedFiles.length}): ${JSON.stringify(art.changedFiles)}`);
      }
      if (art.verificationSignal) {
        lines.push(formatVerificationSignalLine(art.verificationSignal));
      }
      if (art.finalMessage) {
        lines.push(`Output:\n${art.finalMessage.trimEnd()}`);
      }
      lines.push(`--- END UPSTREAM ARTIFACT: ${art.jobId} ---`);
    }
    sections.push(lines.join("\n"));
  }

  if (sections.length === 0) {
    return userPrompt;
  }
  return `${sections.join("\n\n")}\n\n${userPrompt}`;
}

/**
 * Strip common shell wrapper prefixes (`bash -c`, `pwsh -ExecutionPolicy Bypass -Command`, `cmd /c`,
 * PowerShell `$OutputEncoding` setup, and leading `cd <dir> &&` / `Set-Location <dir>;`) to inspect
 * the actual command being executed and any inline working-directory hop.
 */
function unwrapShellCommand(rawCmd) {
  let cmd = Array.isArray(rawCmd)
    ? rawCmd.map((part, index) => index === 0 && /\s/.test(part) ? `"${part}"` : part).join(" ")
    : String(rawCmd ?? "").trim();
  let subCwd = "";
  for (let depth = 0; depth < 4; depth += 1) {
    cmd = cmd.replace(/^&\s+/, "").replace(
      /^(?:"(?:[^"]*[\\/])?(powershell|pwsh|cmd|rtk)(?:\.exe)?"|'(?:[^']*[\\/])?(powershell|pwsh|cmd|rtk)(?:\.exe)?'|(?:[^\s'"]*[\\/])?(powershell|pwsh|cmd|rtk)(?:\.exe)?)(?=\s)/i,
      (_match, quoted, single, bare) => quoted || single || bare
    );
    if (/^rtk\s+/i.test(cmd)) {
      cmd = cmd.replace(/^rtk\s+(?:(?:proxy|bypass)\s+)?/i, "");
      continue;
    }
    const shellWrap =
      /^(?:(?:\/usr\/bin\/|\/bin\/)?(?:bash|sh|zsh)|(?:pwsh|powershell)(?:\.exe)?|cmd(?:\.exe)?)\s+(?:(?:-(?:ExecutionPolicy|WindowStyle|InputFormat|OutputFormat)\s+\S+|-[A-Za-z]+|\/[dDsS])\s+)*(?:-c|-lc|-Command|\/c)\s+([\s\S]+)$/i.exec(
        cmd
      );
    if (!shellWrap) break;
    let inner = shellWrap[1].trim();
    // Windows command traces can split the script into adjacent quoted fragments
    // at the first literal quote: '$env:NAME = '"'value'\nrtk cargo test".
    if (/^(?:pwsh|powershell)\s/i.test(cmd) && inner.endsWith('"')) {
      inner = inner.replace(/^'(\$env:\w+\s*=\s*)'"(?=')/i, '"$1');
    }
    if (
      (inner.startsWith('"') && inner.endsWith('"')) ||
      (inner.startsWith("'") && inner.endsWith("'"))
    ) {
      inner = inner.slice(1, -1).trim();
    }
    cmd = inner;
  }
  // Strip leading PowerShell UTF-8 encoding setup lines (`$OutputEncoding = ...;`)
  cmd = cmd
    .replace(
      /^(?:\$OutputEncoding\s*=\s*(?:\[Console\]::OutputEncoding\s*=\s*)?|\[Console\]::OutputEncoding\s*=\s*)(?:\[(?:System\.)?Text\.(?:UTF8Encoding\]::new\(\s*\$false\s*\)|Encoding\]::UTF8)|\[Console\]::OutputEncoding)[ \t]*(?:;|\r?\n)\s*/i,
      ""
    )
    .trim();
  // Strip leading directory hop (`cd dir && ...` or `Set-Location dir; ...`)
  const cdMatch =
    /^(?:cd(?:\s+\/d)?|Set-Location|Push-Location)\s+(?:"([^"]+)"|'([^']+)'|([^;&|\r\n]+?))\s*(?:&&|;)\s*([\s\S]+)$/i.exec(
      cmd
    );
  if (cdMatch) {
    subCwd = (cdMatch[1] || cdMatch[2] || cdMatch[3] || "").trim();
    cmd = (cdMatch[4] || "").trim();
  }
  // Strip leading POSIX/PowerShell env assignments (`NODE_ENV=test ...` or `$env:FOO='bar'; ...`)
  // Only consume assignment prefixes. Keep separators after the test for the chaining check.
  const envAssignment = /^\$env:[A-Za-z_][A-Za-z0-9_]*[ \t]*=[ \t]*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^;\s&|]+)[ \t]*(?:;|\r?\n)\s*/i;
  let assignment;
  while ((assignment = envAssignment.exec(cmd))) {
    cmd = cmd.slice(assignment[0].length);
  }
  cmd = cmd.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, "").trim();
  // Strip PowerShell leading call operator (`& "path\to\exe" args`)
  if (/^&\s+(?:"[^"]+"|'[^']+'|\S+)/.test(cmd)) {
    cmd = cmd.replace(/^&\s+/, "").trim();
  }
  cmd = cmd.replace(/^(?:"[^"]*[\\/]rtk\.exe"|(?:\S*[\\/])?rtk(?:\.exe)?)\s+(?:(?:proxy|bypass)\s+)?/i, "");
  return { cmd, subCwd };
}

/**
 * Detect shell command chaining/piping outside quotes (`&&`, `||`, `&`, `;`, `|`, newlines).
 * Chained commands like `pytest; echo ok` are ambiguous because the final exit code may hide a test failure.
 */
function hasUnquotedShellChaining(cmd) {
  let quote = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote) {
      if (quote === "'" && cmd[i + 1] === "'") {
        i += 1;
        continue;
      }
      if ((ch === "\\" || ch === "`") && quote === '"' && i + 1 < cmd.length && cmd[i + 1] === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\n" || ch === "\r" || ch === ";" || ch === "|" || ch === "&") return true;
  }
  return false;
}

/**
 * Inspect a shell command and return `{ isTest, ambiguousChained, key, subCwd }` strictly from the executable head
 * (avoiding false positives like `echo pytest` or `rg pytest` and rejecting compound chains).
 */
export function classifyTestCommand(rawCmd) {
  const { cmd: unwrapped, subCwd } = unwrapShellCommand(rawCmd);
  if (!unwrapped) return { isTest: false, ambiguousChained: false, key: null, subCwd: "" };

  const chained = hasUnquotedShellChaining(unwrapped);
  // Inspect executable head (strip optional quotes around binary path)
  const headMatch = /^(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+([\s\S]*))?$/.exec(unwrapped);
  if (!headMatch) return { isTest: false, ambiguousChained: chained, key: null, subCwd };
  const rawBin = headMatch[1] || headMatch[2] || headMatch[3] || "";
  const args = (headMatch[4] || "").trim();
  const bin = rawBin.replace(/\\/g, "/").split("/").pop().toLowerCase().replace(/\.exe$|\.cmd$|\.bat$/i, "");

  let isTest = false;
  if (bin === "node") {
    isTest = /(?:^|\s)--test(?:\s|$)/i.test(args) || /(?:^|\s)(?:["']?)[^\s"']*test[-_./a-z0-9]*\.(?:m?js|cjs|ts)(?:["']?)(?:\s|$)/i.test(args);
  } else if (bin === "npm" || bin === "pnpm" || bin === "yarn" || bin === "bun") {
    isTest = /^(?:run\s+)?(?:test|vitest|jest)(?:\s|$)/i.test(args);
  } else if (bin === "npx" || bin === "bunx" || bin === "pnpx") {
    isTest = /^(?:--yes\s+|-y\s+)?(?:vitest|jest|mocha|ava|tap|playwright|cypress)(?:\s|$)/i.test(args);
  } else if (["vitest", "jest", "mocha", "ava", "tap", "playwright", "cypress", "pytest", "py.test", "rspec", "phpunit", "ctest"].includes(bin)) {
    isTest = true;
  } else if (bin === "python" || bin === "python3" || bin === "py") {
    isTest = /^(?:-[^\s]+\s+)*-m\s+(?:pytest|unittest)(?:\s|$)/i.test(args);
  } else if (bin === "cargo" || bin === "go" || bin === "dotnet" || bin === "mix") {
    isTest = /^test(?:\s|$)/i.test(args);
  } else if (["mvn", "mvnw", "gradle", "gradlew"].includes(bin)) {
    isTest = /(?:^|\s)test(?:\s|$)/i.test(args);
  }

  if (!isTest) {
    return { isTest: false, ambiguousChained: false, key: null, subCwd };
  }
  const normalizedCmd = unwrapped.replace(/\s+/g, " ").trim().toLowerCase();
  const normalizedKey = subCwd ? `${subCwd.replace(/\\/g, "/").toLowerCase()}::${normalizedCmd}` : normalizedCmd;
  return { isTest: true, bin, ambiguousChained: chained, key: normalizedKey, subCwd, testCommand: JSON.stringify([subCwd, unwrapped]) };
}

export function isCargoBuild(command) {
  const { cmd } = unwrapShellCommand(command);
  return Boolean(cmd && !hasUnquotedShellChaining(cmd) &&
    /^(?:"(?:[^"]*[\\/])?cargo(?:\.exe)?"|'(?:[^']*[\\/])?cargo(?:\.exe)?'|(?:\S*[\\/])?cargo(?:\.exe)?)\s+(?:\+\S+\s+)?(?:test|check|build)(?:\s|$)/i.test(cmd));
}

export function isTestLikeCommand(cmd) {
  const info = classifyTestCommand(cmd);
  return info.isTest && !info.ambiguousChained;
}

/**
 * Uncapped live verification tracker updated on every completed `commandExecution` event
 * (prevents early Red test runs from being evicted by the 200-event `job.trace` ring buffer).
 */
function commandIdentity(command, cwd) {
  const { cmd, subCwd } = unwrapShellCommand(command);
  const directory = path.resolve(cwd || ".", subCwd);
  const normalizedDir = process.platform === "win32" ? directory.toLowerCase() : directory;
  // Preserve case and whitespace in quoted arguments and test filters.
  const invocation = cmd.replace(/^("[^"]+"|'[^']+'|\S+)/, bin =>
    process.platform === "win32" ? bin.toLowerCase().replace(/\.(exe|cmd|bat)(?=["']?$)/, "") : bin);
  return createHash("sha256").update(normalizedDir + "\0" + invocation).digest("hex");
}

export function requiredCommandKinds(commands) {
  const kinds = commands.map((command, index) => {
    const test = classifyTestCommand(command);
    const { cmd } = unwrapShellCommand(command);
    if (test.isTest && !test.ambiguousChained) return "test";
    if (!hasUnquotedShellChaining(cmd) &&
        /^(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)? (?:run )?(?:build|lint|check|typecheck)|cargo (?:check|build|clippy)|go (?:build|vet)|(?:npx )?tsc|dotnet build)(?:\s|$)/i.test(cmd)) return "check";
    throw Error("Unsupported strict verificationCommands item #" + (index + 1) + ". Use standalone test or build/check commands such as cargo build and npm test. For custom scripts configure project verificationAliases.");
  });
  if (!kinds.includes("test")) throw Error("Strict targeted verification requires at least one recognized test command.");
  return kinds;
}

export function verificationPassed(record) {
  const signal = record.verificationSignal;
  if (signal?.lastTestPassed !== true || signal.warning) return false;
  if (record.verificationMode !== "targeted") return true;
  const items = signal.required;
  return Array.isArray(items) && items.some(item => item.kind === "test") && items.every(item =>
    item.state === "passed" && item.edit === signal.edit && item.attempt === signal.attempt);
}

export function createVerificationTracker({ preset = "default", commands, cwd: root = "" } = {}) {
  const kinds = commands ? requiredCommandKinds(commands) : [];
  const required = (commands ?? []).map((command, index) => ({
    id: index + 1, key: commandIdentity(command, root), kind: kinds[index], state: "missing",
  }));
  const seen = new Set();
  let attempt = 0;
  let edit = 0;
  function invalidate() {
    lastTestPassed = null;
    for (const item of required) if (item.state !== "missing") item.state = "stale";
  }
  function startAttempt() {
    seen.clear();
    attempt++;
    invalidate();
  }
  let commandsRun = 0;
  let testCommandsRun = 0;
  let passedTestCommands = 0;
  let failedTestCommands = 0;
  let ambiguousTestCommands = 0;
  let redToGreenObserved = false;
  let lastTestPassed = null;
  const failedByKey = new Set();

  const recordCommandCompletion = ({ command = "", outcome = "", cwd = root, itemId, testCount = null, traceOnly = false } = {}) => {
    if (itemId && seen.has(itemId)) return;
    if (itemId) seen.add(itemId);
    commandsRun += 1;
    const classified = classifyTestCommand(command);
    const exitMatch = /^exit=(-?\d+)$/.exec(String(outcome).trim());
    const uncertain = classified.ambiguousChained || !exitMatch || [124, 126, 127, 130, 137, 143].includes(Number(exitMatch?.[1]));
    const zero = classified.isTest && testCount === 0;
    const key = commandIdentity(command, cwd);
    if (!traceOnly) {
      for (const item of required) {
        if (item.key !== key) continue;
        const state = uncertain ? "unknown" : zero ? "no_tests" : outcome === "exit=0" ? "passed" : "failed";
        Object.assign(item, { state, edit, attempt, testCount });
      }
    }
    if (!classified.isTest) return;
    if (uncertain || zero) {
      ambiguousTestCommands += 1;
      lastTestPassed = null;
      return;
    }
    testCommandsRun += 1;
    const passed = Number(exitMatch[1]) === 0;
    const pairKey = key;

    if (passed) {
      passedTestCommands += 1;
      lastTestPassed = true;
      if (failedByKey.has(pairKey)) {
        redToGreenObserved = true;
      }
    } else {
      failedTestCommands += 1;
      lastTestPassed = false;
      failedByKey.add(pairKey);
    }
  };

  const recordTraceText = (traceText, cwd = "") => {
    const m = /^completed:\s+\[([^\]]+)\](?:\s+\$\s+([\s\S]*))?$/.exec(String(traceText ?? ""));
    if (!m) return;
    recordCommandCompletion({ outcome: m[1].trim(), command: (m[2] ?? "").trim(), cwd, traceOnly: true });
  };

  const snapshot = () => {
    let warning = null;
    if (preset === "tdd-hardening") {
      if (testCommandsRun === 0) {
        warning =
          ambiguousTestCommands > 0
            ? `tdd-hardening observed only chained/ambiguous test command(s) (${ambiguousTestCommands}) and 0 standalone test runs`
            : "tdd-hardening completed with 0 test commands observed in trace (Fail-to-Pass unverified)";
      } else if (lastTestPassed === false) {
        warning = "last observed test command in trace exited non-zero";
      } else if (!redToGreenObserved) {
        warning = "tdd-hardening ran tests but did not observe a same-command Fail -> Pass (Red -> Green) transition";
      }
    }
    const incomplete = required.filter(item => item.state !== "passed");
    if (incomplete.length) {
      warning = "Required verification: " + incomplete.map(item => "#" + item.id + " " + item.state).join(", ");
    }
    return {
      ...(required.length ? { edit, attempt, required: required.map(item => ({ ...item })) } : {}),
      commandsRun,
      testCommandsRun,
      passedTestCommands,
      failedTestCommands,
      ambiguousTestCommands,
      redToGreenObserved,
      lastTestPassed,
      warning,
    };
  };

  const recordEdit = () => {
    edit++;
    invalidate();
  };
  return { recordCommandCompletion, recordTraceText, recordEdit, startAttempt, snapshot };
}

/**
 * Analyze chronological job trace `cmd` entries to extract an objective verification signal.
 */
export function analyzeTraceVerification(trace, { preset = "default" } = {}) {
  const tracker = createVerificationTracker({ preset });
  for (const evt of Array.isArray(trace) ? trace : []) {
    if (!evt || evt.type !== "cmd" || typeof evt.text !== "string") continue;
    tracker.recordTraceText(evt.text);
  }
  return tracker.snapshot();
}

/**
 * Format a compact single-line `[VerificationSignal: ...]` header.
 */
export function formatVerificationSignalLine(signal) {
  if (!signal) return "";
  const parts = [
    `commands=${signal.commandsRun}`,
    `testCmds=${signal.testCommandsRun}`,
    `passed=${signal.passedTestCommands}`,
    `failed=${signal.failedTestCommands}`,
  ];
  if (signal.ambiguousTestCommands > 0) {
    parts.push(`chainedSkipped=${signal.ambiguousTestCommands}`);
  }
  if (signal.redToGreenObserved) {
    parts.push("redToGreen=yes");
  }
  const base = `[VerificationSignal: ${parts.join(", ")}]`;
  return signal.warning ? `${base}\n[VerificationWarning] ${signal.warning}` : base;
}

/**
 * Resolve Magpie cost multiplier from environment (`CODEX_PRICE_MULTIPLIER`), defaulting to 0.15x.
 */
export function resolvePriceMultiplier(env = process.env) {
  const raw = env?.CODEX_PRICE_MULTIPLIER;
  if (raw === undefined || String(raw).trim() === "") return DEFAULT_MAGPIE_PRICE_MULTIPLIER;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_MAGPIE_PRICE_MULTIPLIER;
  return parsed;
}

/**
 * Estimate Magpie turn cost in USD from model ID and usage breakdown.
 * Returns null for unrecognized/custom models outside the known gateway table.
 * Note: OpenAI/Codex `output_tokens` already includes `reasoning_output_tokens`.
 */
export function estimateMagpieCostUsd(model, usage, { multiplier = resolvePriceMultiplier() } = {}) {
  if (!model || !usage || typeof usage !== "object") return null;
  const normalized = String(model).trim().toLowerCase();
  const baseKey = normalized.includes("/") ? normalized.slice(normalized.lastIndexOf("/") + 1) : normalized;
  const rates = BASE_MODEL_PRICING_PER_1M[baseKey];
  if (!rates) return null;

  const input = Math.max(0, Number(usage.input_tokens || 0));
  const cached = Math.min(input, Math.max(0, Number(usage.cached_input_tokens || 0)));
  const uncached = Math.max(0, input - cached);
  const output = Math.max(0, Number(usage.output_tokens || 0));

  const listUsd =
    (uncached * rates.input + cached * rates.cached + output * rates.output) / 1_000_000;
  const effectiveUsd = listUsd * multiplier;
  return Number.isFinite(effectiveUsd) ? Number(effectiveUsd.toFixed(8)) : null;
}

/**
 * Format an estimated USD cost compactly (e.g. `~$0.0124`, or `<$0.0001` for small positive costs).
 */
export function formatEstimatedCost(costUsd) {
  if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd < 0) return "";
  if (costUsd === 0) return "~$0.0000";
  if (costUsd > 0 && costUsd < 0.0001) return "<$0.0001";
  return `~$${costUsd.toFixed(4)}`;
}
