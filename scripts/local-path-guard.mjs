import { execFileSync } from "node:child_process";
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, readlinkSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

const ALLOWED_LOCAL_WIN_DRIVE_TYPES = new Set(["Fixed", "Removable", "Ram", "CDRom"]);
const ALLOWED_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const GLOBAL_DRIVE_TYPE_CACHE = new Map(); // letter -> { type, expiresAt }
const DRIVE_CACHE_TTL_MS = 10 * 60 * 1000;

export const DEFAULT_MAX_IMAGES = 10;
export const DEFAULT_MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_CONTRACT_FILES = 5;
export const DEFAULT_MAX_CONTRACT_FILE_BYTES = 16 * 1024;
export const DEFAULT_MAX_CONTRACT_TOTAL_BYTES = 32 * 1024;
export const MAX_OUTPUT_SCHEMA_BYTES = 65_536;

export function isUncOrDevicePath(rawPath) {
  if (typeof rawPath !== "string" || rawPath.includes("\0")) return true;
  if (process.platform === "win32" && /^(\\\\|\/\/)/.test(rawPath)) return true;
  return false;
}

function parseFsutilDriveTypeOutput(output) {
  const lower = String(output ?? "").toLowerCase();
  if (lower.includes("fixed drive") || lower.includes("固定驱动器")) return "Fixed";
  if (lower.includes("removable drive") || lower.includes("可移动驱动器")) return "Removable";
  if (lower.includes("ram disk") || lower.includes("ram 磁盘")) return "Ram";
  if (lower.includes("cd-rom drive") || lower.includes("cd-rom")) return "CDRom";
  if (lower.includes("remote/network drive") || lower.includes("network drive") || lower.includes("远程/网络驱动器")) {
    return "Network";
  }
  if (lower.includes("no such root directory")) return "NoRootDirectory";
  return null;
}

export function getWindowsDriveType(letter, requestCache) {
  const upper = letter.toUpperCase();
  if (requestCache instanceof Map && requestCache.has(upper)) {
    return requestCache.get(upper);
  }
  const now = Date.now();
  const cachedGlobal = GLOBAL_DRIVE_TYPE_CACHE.get(upper);
  if (cachedGlobal && now < cachedGlobal.expiresAt) {
    if (requestCache instanceof Map) requestCache.set(upper, cachedGlobal.type);
    return cachedGlobal.type;
  }
  let driveType = null;
  try {
    const out = execFileSync("fsutil", ["fsinfo", "drivetype", `${upper}:`], {
      encoding: "utf8",
      timeout: 2000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    driveType = parseFsutilDriveTypeOutput(out);
  } catch {
    driveType = null;
  }

  if (driveType === null) {
    try {
      const out = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `try { [System.IO.DriveInfo]::new('${upper}').DriveType.ToString() } catch { 'Unknown' }`,
        ],
        { encoding: "utf8", timeout: 3000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }
      );
      driveType = out.trim() || "Unknown";
    } catch {
      driveType = "Unknown";
    }
  }

  if (driveType && driveType !== "Unknown") {
    GLOBAL_DRIVE_TYPE_CACHE.set(upper, { type: driveType, expiresAt: now + DRIVE_CACHE_TTL_MS });
  }
  if (requestCache instanceof Map) {
    requestCache.set(upper, driveType);
  }
  return driveType;
}

export function assertLocalWindowsDrive(absPath, label, requestCache) {
  if (process.platform !== "win32") return;
  const match = /^([A-Za-z]):[\\/]/.exec(absPath);
  if (!match) {
    throw new Error(`subagent-hub: ${label} must be a local drive path (UNC/device paths are rejected): ${absPath}`);
  }
  const driveType = getWindowsDriveType(match[1], requestCache);
  if (!ALLOWED_LOCAL_WIN_DRIVE_TYPES.has(driveType)) {
    throw new Error(
      `subagent-hub: ${label} points to a non-local or unverified drive (${match[1].toUpperCase()}:, type=${driveType})`
    );
  }
}

function resolveLocalPathWithoutRemoteTraversal(absPath, label, { maxHops = 32, requestCache } = {}) {
  if (process.platform !== "win32") return absPath;
  let current = path.win32.normalize(absPath);
  let hops = 0;

  for (;;) {
    assertLocalWindowsDrive(current, label, requestCache);
    const parsed = path.win32.parse(current);
    const root = parsed.root;
    const parts = current.slice(root.length).split(/[\\/]+/).filter(Boolean);
    let cursor = root;
    let redirected = false;

    for (let i = 0; i < parts.length; i += 1) {
      cursor = path.win32.join(cursor, parts[i]);
      let lst;
      try {
        lst = lstatSync(cursor);
      } catch (error) {
        if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
          throw new Error(`codex-subagent: ${label} does not exist or is inaccessible: ${absPath}`);
        }
        throw new Error(`codex-subagent: ${label} could not be verified safely (${error?.code ?? "IO_ERROR"}): ${cursor}`);
      }
      if (lst.isSymbolicLink()) {
        hops += 1;
        if (hops > maxHops) {
          throw new Error(`codex-subagent: ${label} exceeded maximum symlink/reparse depth (${maxHops})`);
        }
        let target;
        try {
          target = readlinkSync(cursor);
        } catch {
          throw new Error(`codex-subagent: ${label} contains an unreadable reparse point: ${cursor}`);
        }
        if (/^\\\\\?\\UNC\\/i.test(target) || /^\\\\[^?.\s]/i.test(target) || /^\/\//.test(target) || /^\\\\\.\\/i.test(target)) {
          throw new Error(`subagent-hub: ${label} resolves through a remote/device reparse point`);
        }
        // Mounted local SSD volumes may expose \\?\Volume{GUID}\ targets; resolve canonically via realpathSync.native
        if (/^\\\\\?\\Volume\{[0-9a-f-]+\}\\/i.test(target)) {
          let volReal;
          try {
            volReal = realpathSync.native(cursor);
          } catch {
            throw new Error(`subagent-hub: ${label} volume mount point could not be resolved: ${cursor}`);
          }
          assertLocalResolvedRealpath(volReal, label, requestCache);
          const cleanVol = volReal.replace(/^\\\\\?\\/, "");
          const remaining = parts.slice(i + 1);
          current = remaining.length > 0 ? path.win32.join(cleanVol, ...remaining) : cleanVol;
          redirected = true;
          break;
        }
        const normalizedTarget = target.replace(/^\\\\\?\\/, "");
        if (isUncOrDevicePath(normalizedTarget)) {
          throw new Error(`subagent-hub: ${label} resolves through a remote/device reparse point`);
        }
        const resolvedTarget = path.win32.isAbsolute(normalizedTarget)
          ? normalizedTarget
          : path.win32.resolve(path.win32.dirname(cursor), normalizedTarget);
        assertLocalWindowsDrive(resolvedTarget, label, requestCache);
        const remaining = parts.slice(i + 1);
        current = remaining.length > 0 ? path.win32.join(resolvedTarget, ...remaining) : resolvedTarget;
        redirected = true;
        break;
      }
    }
    if (!redirected) {
      return current;
    }
  }
}

function assertLocalResolvedRealpath(realPath, label, requestCache) {
  if (process.platform !== "win32") return;
  if (/^\\\\\?\\UNC\\/i.test(realPath) || /^\\\\[^?.\s]/i.test(realPath) || /^\/\//.test(realPath)) {
    throw new Error(`codex-subagent: ${label} resolved to a remote UNC path`);
  }
  const stripped = realPath.replace(/^\\\\\?\\/, "");
  assertLocalWindowsDrive(stripped, label, requestCache);
}

/**
 * Normalize cwd for case-insensitive comparison on Windows and consistent comparison on POSIX.
 * @param {string} cwd
 * @returns {string}
 */
export function normalizeCwdKey(cwd) {
  let resolved;
  try {
    resolved = realpathSync.native(cwd);
  } catch {
    resolved = path.resolve(cwd);
  }
  if (process.platform === "win32") {
    let win = path.win32.normalize(resolved.replace(/^\\\\\?\\/, "")).replace(/\//g, "\\");
    if (win.length > 3 && win.endsWith("\\")) win = win.slice(0, -1);
    return win.toLowerCase();
  }
  return resolved.length > 1 && resolved.endsWith("/") ? resolved.slice(0, -1) : resolved;
}

/**
 * Validate and canonicalize working directory (rejects UNC, network drives, non-directories).
 * @param {string} cwd
 * @param {string} [label]
 * @returns {string}
 */
export function assertUsableCwd(cwd, label = "cwd") {
  if (typeof cwd !== "string" || !cwd.trim() || isUncOrDevicePath(cwd) || !path.isAbsolute(cwd)) {
    throw new Error(`codex-subagent: ${label} must be an absolute local path: ${String(cwd)}`);
  }
  const requestCache = new Map();
  const safePath = resolveLocalPathWithoutRemoteTraversal(cwd, label, { requestCache });
  let realCwd;
  try {
    realCwd = realpathSync.native(safePath);
  } catch {
    throw new Error(`codex-subagent: ${label} is not an accessible directory: ${cwd}`);
  }
  assertLocalResolvedRealpath(realCwd, label, requestCache);
  const canonicalCwd = process.platform === "win32" ? realCwd.replace(/^\\\\\?\\/, "") : realCwd;
  try {
    if (!statSync(canonicalCwd).isDirectory()) {
      throw new Error("not a directory");
    }
    accessSync(canonicalCwd, constants.X_OK);
  } catch {
    throw new Error(`codex-subagent: ${label} is not an accessible directory: ${cwd}`);
  }
  return canonicalCwd;
}

/**
 * Validate local image paths for multimodal input (extension, size <= 20MB, count <= 10, local drive only).
 * @param {unknown} rawImages
 * @param {string} cwd
 * @param {object} [opts]
 * @returns {string[]}
 */
export function validateLocalImages(
  rawImages,
  cwd,
  { maxImages = DEFAULT_MAX_IMAGES, maxImageBytes = DEFAULT_MAX_IMAGE_BYTES, toolName = "codex_delegate" } = {}
) {
  if (rawImages === undefined || rawImages === null) return [];
  if (!Array.isArray(rawImages)) {
    throw new Error(`${toolName}: "images" must be an array of local image file paths`);
  }
  if (rawImages.length > maxImages) {
    throw new Error(`${toolName}: "images" supports at most ${maxImages} files per call`);
  }
  const requestCache = new Map();
  const resolved = [];
  for (let i = 0; i < rawImages.length; i += 1) {
    const entry = rawImages[i];
    if (typeof entry !== "string" || !entry.trim()) {
      throw new Error(`${toolName}: images[${i}] must be a non-empty file path string`);
    }
    const trimmed = entry.trim();
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) || /^data:/i.test(trimmed)) {
      throw new Error(`${toolName}: images[${i}] must be a local file path, not a URL`);
    }
    if (isUncOrDevicePath(trimmed)) {
      throw new Error(`${toolName}: images[${i}] must be a local path (UNC/device paths are rejected)`);
    }
    if (process.platform === "win32" && (/^[\\/]/.test(trimmed) || /^[A-Za-z]:(?![\\/])/.test(trimmed))) {
      throw new Error(`${toolName}: images[${i}] must be a relative path or full drive-letter path`);
    }
    const candidate = path.isAbsolute(trimmed) ? trimmed : path.resolve(cwd, trimmed);
    const safeCandidate = resolveLocalPathWithoutRemoteTraversal(candidate, `images[${i}]`, { requestCache });

    let realPath;
    try {
      realPath = realpathSync.native(safeCandidate);
    } catch {
      throw new Error(`${toolName}: images[${i}] does not exist or is inaccessible: ${trimmed}`);
    }
    assertLocalResolvedRealpath(realPath, `images[${i}]`, requestCache);
    const canonical = process.platform === "win32" ? realPath.replace(/^\\\\\?\\/, "") : realPath;

    const ext = path.extname(canonical).toLowerCase();
    if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
      throw new Error(
        `${toolName}: images[${i}] has unsupported extension "${ext || "(none)"}" (allowed: ${[...ALLOWED_IMAGE_EXTENSIONS].join(", ")})`
      );
    }
    let stat;
    try {
      stat = statSync(canonical);
      accessSync(canonical, constants.R_OK);
    } catch {
      throw new Error(`${toolName}: images[${i}] is not readable: ${trimmed}`);
    }
    if (!stat.isFile() || stat.size <= 0) {
      throw new Error(`${toolName}: images[${i}] must be a non-empty regular file: ${trimmed}`);
    }
    if (stat.size > maxImageBytes) {
      const maxMb = Math.round(maxImageBytes / (1024 * 1024));
      throw new Error(`${toolName}: images[${i}] exceeds maximum size of ${maxMb}MB`);
    }
    resolved.push(canonical);
  }
  return resolved;
}

/**
 * Safely open, validate, and bounded-read local UTF-8 contract/specification files in a single handle
 * to prevent TOCTOU swaps, enforce local-drive-only & non-symlink-escape locality, deduplicate by
 * verified filesystem identity `(dev, ino)`, and enforce per-file/aggregate byte caps on actual bytes read.
 * @param {unknown} rawPaths
 * @param {string} cwd
 * @param {object} [opts]
 * @returns {Array<{ requested: string, canonical: string, label: string, size: number, buffer: Buffer }>}
 */
export function readValidatedLocalContractFiles(
  rawPaths,
  cwd,
  {
    maxFiles = DEFAULT_MAX_CONTRACT_FILES,
    maxFileBytes = DEFAULT_MAX_CONTRACT_FILE_BYTES,
    maxTotalBytes = DEFAULT_MAX_CONTRACT_TOTAL_BYTES,
    toolName = "codex_delegate",
  } = {}
) {
  if (rawPaths === undefined || rawPaths === null) return [];
  if (!Array.isArray(rawPaths)) {
    throw new Error(`${toolName}: "contractFiles" must be an array of local file paths`);
  }
  if (rawPaths.length > maxFiles) {
    throw new Error(`${toolName}: "contractFiles" supports at most ${maxFiles} files per call`);
  }
  const requestCache = new Map();
  const seenIdentity = new Set();
  const resolved = [];
  let totalBytes = 0;

  for (let i = 0; i < rawPaths.length; i += 1) {
    const entry = rawPaths[i];
    if (typeof entry !== "string" || !entry.trim()) {
      throw new Error(`${toolName}: contractFiles[${i}] must be a non-empty file path string`);
    }
    const trimmed = entry.trim();
    if (/[\r\n\0]/.test(trimmed)) {
      throw new Error(`${toolName}: contractFiles[${i}] contains invalid control characters`);
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) || /^data:/i.test(trimmed)) {
      throw new Error(`${toolName}: contractFiles[${i}] must be a local file path, not a URL`);
    }
    if (isUncOrDevicePath(trimmed)) {
      throw new Error(`${toolName}: contractFiles[${i}] must be a local path (UNC/device paths are rejected)`);
    }
    if (process.platform === "win32" && (/^[\\/]/.test(trimmed) || /^[A-Za-z]:(?![\\/])/.test(trimmed))) {
      throw new Error(`${toolName}: contractFiles[${i}] must be a relative path or full drive-letter path`);
    }

    const candidate = path.isAbsolute(trimmed) ? trimmed : path.resolve(cwd, trimmed);
    const safeCandidate = resolveLocalPathWithoutRemoteTraversal(candidate, `contractFiles[${i}]`, { requestCache });

    let realPath;
    try {
      realPath = realpathSync.native(safeCandidate);
    } catch {
      throw new Error(`${toolName}: contractFiles[${i}] does not exist or is inaccessible: ${trimmed}`);
    }
    assertLocalResolvedRealpath(realPath, `contractFiles[${i}]`, requestCache);
    const canonical = process.platform === "win32" ? realPath.replace(/^\\\\\?\\/, "") : realPath;

    // Open once (single fd) and validate regular-file type, identity, and exact bytes read on the same handle
    const openFlags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
    let fd;
    try {
      fd = openSync(canonical, openFlags);
    } catch {
      throw new Error(`${toolName}: contractFiles[${i}] is not readable or was replaced safely: ${trimmed}`);
    }

    try {
      const fstat = fstatSync(fd, { bigint: true });
      if (!fstat.isFile()) {
        throw new Error(`${toolName}: contractFiles[${i}] must be a regular file: ${trimmed}`);
      }
      // Deduplicate by actual filesystem identity (dev:ino) when available, preserving case-sensitive distinct files
      const idKey =
        fstat.ino !== 0n ? `${fstat.dev}:${fstat.ino}` : canonical;
      if (seenIdentity.has(idKey)) continue;
      seenIdentity.add(idKey);

      if (fstat.size === 0n) {
        throw new Error(`${toolName}: contractFiles[${i}] is empty: ${trimmed}`);
      }
      if (fstat.size > BigInt(maxFileBytes)) {
        throw new Error(
          `${toolName}: contractFiles[${i}] exceeds maximum size of ${maxFileBytes} bytes (${fstat.size.toString()} bytes): ${trimmed}`
        );
      }

      // Bounded read on the opened descriptor (reads at most maxFileBytes + 1 to catch concurrent growth)
      const chunks = [];
      let bytesReadTotal = 0;
      const chunkSize = Math.min(8192, maxFileBytes + 1);
      const scratch = Buffer.allocUnsafe(chunkSize);
      for (;;) {
        const remaining = maxFileBytes + 1 - bytesReadTotal;
        const toRead = Math.min(chunkSize, remaining);
        const n = readSync(fd, scratch, 0, toRead, null);
        if (n <= 0) break;
        bytesReadTotal += n;
        if (bytesReadTotal > maxFileBytes) {
          throw new Error(
            `${toolName}: contractFiles[${i}] exceeded maximum size of ${maxFileBytes} bytes while reading: ${trimmed}`
          );
        }
        chunks.push(Buffer.from(scratch.subarray(0, n)));
      }
      if (bytesReadTotal <= 0) {
        throw new Error(`${toolName}: contractFiles[${i}] is empty: ${trimmed}`);
      }
      totalBytes += bytesReadTotal;
      if (totalBytes > maxTotalBytes) {
        throw new Error(
          `${toolName}: combined "contractFiles" size exceeds maximum of ${maxTotalBytes} bytes`
        );
      }

      const rel = path.relative(cwd, canonical);
      const isOutside =
        !rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || path.isAbsolute(rel);
      const label = !isOutside ? rel.replace(/\\/g, "/") : path.basename(canonical);
      resolved.push({
        requested: trimmed,
        canonical,
        label,
        size: bytesReadTotal,
        buffer: Buffer.concat(chunks, bytesReadTotal),
      });
    } finally {
      try {
        closeSync(fd);
      } catch {}
    }
  }
  return resolved;
}

/**
 * Backward-compatible metadata-only wrapper over `readValidatedLocalContractFiles`.
 */
export function validateLocalContractFiles(rawPaths, cwd, opts = {}) {
  return readValidatedLocalContractFiles(rawPaths, cwd, opts).map(({ buffer: _buf, ...meta }) => meta);
}

/**
 * Validate optional JSON Schema object for structured output.
 * @param {unknown} rawSchema
 * @param {string} [toolName]
 * @returns {object|undefined}
 */
export function validateOutputSchema(rawSchema, toolName = "codex_delegate") {
  if (rawSchema === undefined || rawSchema === null) return undefined;
  if (typeof rawSchema !== "object" || Array.isArray(rawSchema)) {
    throw new Error(`${toolName}: "outputSchema" must be a JSON Schema object`);
  }
  const serialized = JSON.stringify(rawSchema);
  if (Buffer.byteLength(serialized, "utf8") > MAX_OUTPUT_SCHEMA_BYTES) {
    throw new Error(`${toolName}: "outputSchema" exceeds maximum size of ${MAX_OUTPUT_SCHEMA_BYTES} bytes`);
  }
  return rawSchema;
}
