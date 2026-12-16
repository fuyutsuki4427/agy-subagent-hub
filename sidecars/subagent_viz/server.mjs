import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCodexVizCollector } from './data-collector.mjs';
import { UI_VERSION, buildUiHtml } from './ui.mjs';

const serverFile = fileURLToPath(import.meta.url);
const sidecarDir = path.dirname(serverFile);
const avatarPackCache = new Map();
const emptyAvatarPack = { version: 'empty', count: 0, avatars: {} };

export function loadAvatarPack(sidecarDir) {
  const directory = path.resolve(sidecarDir, 'assets', 'avatars');
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    avatarPackCache.delete(directory);
    return emptyAvatarPack;
  }

  const files = new Map();
  const signatureParts = [];
  for (const entry of entries) {
    const extension = path.extname(entry.name).toLowerCase();
    if (!entry.isFile() || (extension !== '.webp' && extension !== '.png')) continue;
    const file = path.join(directory, entry.name);
    let stat;
    try {
      stat = fs.lstatSync(file);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    signatureParts.push(`${entry.name}:${stat.mtimeMs}:${stat.size}`);
    const key = path.basename(entry.name, path.extname(entry.name));
    if (extension === '.webp' || !files.has(key)) files.set(key, { file, extension });
  }

  if (files.size === 0) {
    avatarPackCache.delete(directory);
    return emptyAvatarPack;
  }

  const signature = JSON.stringify(signatureParts.sort());
  const cached = avatarPackCache.get(directory);
  if (cached?.signature === signature) return cached.pack;

  const encoded = [];
  for (const [key, { file, extension }] of files) {
    try {
      encoded.push([key, `data:image/${extension.slice(1)};base64,${fs.readFileSync(file).toString('base64')}`]);
    } catch {
      // Retry files that were unavailable during this scan on the next request.
    }
  }
  const count = encoded.length;
  const pack = count > 0
    ? { version: createHash('sha256').update(signature).digest('hex'), count, avatars: Object.fromEntries(encoded) }
    : emptyAvatarPack;
  if (count === files.size) avatarPackCache.set(directory, { signature, pack });
  return pack;
}

function startSelfReloadWatcher(directory, onChanged, { pollMs = 1000, settleMs = 1200 } = {}) {
  const snapshot = () => {
    try {
      const files = fs
        .readdirSync(directory)
        .filter((name) => /\.(mjs|js|json|html|css)$/.test(name))
        .sort();
      return JSON.stringify(
        files.map((name) => {
          const full = path.join(directory, name);
          const stat = fs.statSync(full);
          return [full, stat.mtimeMs, stat.size];
        })
      );
    } catch {
      return null;
    }
  };
  let baseline = snapshot();
  let pending = null;
  let changedAt = 0;
  const timer = setInterval(() => {
    const current = snapshot();
    if (current === null || current === baseline) {
      pending = null;
      return;
    }
    if (baseline === null) {
      baseline = current;
      return;
    }
    if (current !== pending) {
      pending = current;
      changedAt = Date.now();
      return;
    }
    if (Date.now() - changedAt < settleMs) return;
    clearInterval(timer);
    onChanged();
  }, pollMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function installEpipeGuard(proc = process) {
  const isEpipe = (err) => err?.code === 'EPIPE';
  for (const stream of [proc.stdout, proc.stderr]) {
    stream?.on?.('error', (err) => {
      if (!isEpipe(err)) throw err;
    });
  }
  const fatal = (err) => {
    if (isEpipe(err)) return;
    try {
      console.error('[subagent_viz] fatal:', err);
    } catch {}
    proc.exit(1);
  };
  proc.on('uncaughtException', fatal);
  proc.on('unhandledRejection', fatal);
}

export function loadPluginEnvDefaults(pluginRoot = path.resolve(sidecarDir, '..', '..'), baseEnv = process.env) {
  const merged = { ...(baseEnv || {}) };
  const configPath = path.join(pluginRoot, 'mcp_config.json');
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    return merged;
  }
  const envDefaults = parsed?.mcpServers?.['subagent-hub']?.env;
  if (!envDefaults || typeof envDefaults !== 'object' || Array.isArray(envDefaults)) {
    return merged;
  }
  for (const [key, value] of Object.entries(envDefaults)) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed || /\$\{[^}]+\}/.test(trimmed)) continue;
    const existing = merged[key];
    if (existing === undefined || existing === null || String(existing).trim() === '') {
      merged[key] = trimmed;
    }
  }
  return merged;
}

function applyPluginEnvDefaults(pluginRoot = path.resolve(sidecarDir, '..', '..'), targetEnv = process.env) {
  const merged = loadPluginEnvDefaults(pluginRoot, targetEnv);
  for (const [key, value] of Object.entries(merged)) {
    if (typeof value !== 'string') continue;
    const existing = targetEnv[key];
    if (existing === undefined || existing === null || String(existing).trim() === '') {
      targetEnv[key] = value;
    }
  }
  return targetEnv;
}

let collectorInstance = null;
function getCollector() {
  if (!collectorInstance) {
    collectorInstance = createCodexVizCollector(process.env);
  }
  return collectorInstance;
}
const UI_HTML = buildUiHtml();

function translateRequest(collector, data, defaultConversationId = '') {
  const conversationId = data?.conversationId || defaultConversationId;
  const scope = data?.scope === 'current' ? 'current' : 'all';
  if (data?.mode === 'snippets') {
    if (!Array.isArray(data.flowIds)) throw new Error('请刷新面板后选择要翻译的摘要');
    return collector.translateSnippets({ conversationId, scope, flowIds: data.flowIds.slice(0, 20) });
  }
  return collector.translateJob({
    flowId: data?.flowId, jobId: data?.jobId, conversationId, scope, automatic: data?.manual !== true,
  });
}

function lunaRequest(collector, data, conversationId) {
  try {
    return collector.observe(data, conversationId);
  } catch (error) {
    return { status: 'error', error: error.message };
  }
}

async function startSidecarMode() {
  const collector = getCollector();
  const { SidecarApp } = await import('sidecar_sdk');
  const app = new SidecarApp();

  app.page('/', () => UI_HTML);
  app.page('/ui.html', () => UI_HTML);
  app.api('/api/avatars', async () => loadAvatarPack(sidecarDir), 'POST');
  app.api('/api/luna', async data => lunaRequest(collector, data, app.config?.conversationId), 'POST');
  app.api(
    '/api/overview',
    async (data = {}) => {
      const conversationId = data?.conversationId || app.config?.conversationId || '';
      const scope = data?.scope === 'current' ? 'current' : 'all';
      const payload = collector.overview({ conversationId, scope, selectedFlowId: data?.selectedFlowId, revision: data?.revision,
        full: data?.full, page: data?.page, project: data?.project, changedOnly: data?.changedOnly });
      payload.meta.uiVersion = UI_VERSION;
      return payload;
    },
    'POST'
  );
  app.api(
    '/api/settings',
    async (data = {}) => {
      const settings = collector.saveSettings(data);
      return { ok: true, settings };
    },
    'POST'
  );
  app.api(
    '/api/translate',
    async (data = {}) => {
      try {
        return await translateRequest(collector, data, app.config?.conversationId);
      } catch (err) {
        return { ok: false, error: err?.message || '翻译失败' };
      }
    },
    'POST'
  );
  app.api(
    '/api/health',
    async () => collector.getHealth(),
    'POST'
  );
  app.api(
    '/api/quota',
    async (data = {}) => collector.getQuota({ force: Boolean(data?.force) }),
    'POST'
  );
  app.api(
    '/api/control',
    async (data = {}) => collector.dispatchControl(data),
    'POST'
  );

  startSelfReloadWatcher(sidecarDir, () => {
    try {
      console.log('[subagent_viz] files changed, restarting sidecar...');
    } catch {}
    process.exit(0);
  });

  await app.run();
}

const MAX_STANDALONE_BODY_BYTES = 256 * 1024;

function readJsonBody(req, maxBytes = MAX_STANDALONE_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const body = Buffer.concat(chunks).toString('utf8').trim();
      if (!body) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch {
        resolve({});
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

export function isAllowedStandaloneRequest(req, expectedToken) {
  const origin = req.headers.origin;
  if (origin) {
    try {
      const parsedOrigin = new URL(origin);
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsedOrigin.hostname)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  const secSite = req.headers['sec-fetch-site'];
  if (secSite && secSite !== 'same-origin' && secSite !== 'none') {
    return false;
  }
  const provided = req.headers['x-sidecar-token'];
  return typeof provided === 'string' && provided === expectedToken;
}

function startStandaloneMode() {
  const collector = getCollector();
  const parsedPort = process.env.PORT !== undefined && process.env.PORT !== '' ? Number(process.env.PORT) : 3789;
  const port = Number.isFinite(parsedPort) && parsedPort >= 0 ? parsedPort : 3789;
  const host = '127.0.0.1';
  const standaloneToken =
    (typeof process.env.SUBAGENT_VIZ_TOKEN === 'string' && process.env.SUBAGENT_VIZ_TOKEN.trim()) ||
    randomUUID();
  const standaloneHtml = UI_HTML.replace(
    '<head>',
    `<head>\n  <script>window.__SUBAGENT_VIZ_TOKEN__=${JSON.stringify(standaloneToken)};</script>`
  );

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if ((url.pathname === '/' || url.pathname === '/ui.html') && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(standaloneHtml);
      return;
    }

    if (url.pathname.startsWith('/api/') && !isAllowedStandaloneRequest(req, standaloneToken)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: invalid or missing standalone CSRF token / origin' });
      return;
    }

    if (url.pathname === '/api/avatars' && req.method === 'POST') {
      sendJson(res, 200, loadAvatarPack(sidecarDir));
      return;
    }

    if (url.pathname === '/api/overview' && req.method === 'POST') {
      try {
        const parsed = await readJsonBody(req);
        const result = collector.overview({
          full: parsed.full,
          page: parsed.page,
          project: parsed.project,
          changedOnly: parsed.changedOnly,
          revision: parsed.revision,
          selectedFlowId: parsed.selectedFlowId,
          conversationId: parsed.conversationId || '',
          scope: parsed.scope === 'current' ? 'current' : 'all',
        });
        result.meta.uiVersion = UI_VERSION;
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || '读取总览失败' });
      }
      return;
    }

    if (url.pathname === '/api/settings' && req.method === 'POST') {
      try {
        const parsed = await readJsonBody(req);
        const settings = collector.saveSettings(parsed);
        sendJson(res, 200, { ok: true, settings });
      } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || '保存设置失败' });
      }
      return;
    }

    if (url.pathname === '/api/luna' && req.method === 'POST') {
      try {
        sendJson(res, 200, lunaRequest(collector, await readJsonBody(req)));
      } catch (err) {
        sendJson(res, err?.statusCode || 400, { status: 'error', error: err.message });
      }
      return;
    }

    if (url.pathname === '/api/translate' && req.method === 'POST') {
      try {
        const parsed = await readJsonBody(req);
        const result = await translateRequest(collector, parsed);
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || '翻译失败' });
      }
      return;
    }

    if (url.pathname === '/api/health' && req.method === 'POST') {
      try {
        const result = await collector.getHealth();
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err?.message || '健康检查失败' });
      }
      return;
    }

    if (url.pathname === '/api/quota' && req.method === 'POST') {
      try {
        const parsed = await readJsonBody(req);
        const result = await collector.getQuota({ force: Boolean(parsed?.force) });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, err?.statusCode || 500, { available: false, error: err?.message || '额度拉取失败' });
      }
      return;
    }

    if (url.pathname === '/api/control' && req.method === 'POST') {
      try {
        const parsed = await readJsonBody(req);
        const result = await collector.dispatchControl(parsed);
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || '控制指令失败' });
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  server.listen(port, host, () => {
    const actualPort = server.address()?.port ?? port;
    console.log(`[subagent_viz] standalone preview running at http://${host}:${actualPort}`);
  });
}

if (import.meta.main ?? (process.argv[1] && path.resolve(process.argv[1]) === serverFile)) {
  installEpipeGuard();
  applyPluginEnvDefaults();
  if (process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
    await startSidecarMode();
  } else {
    startStandaloneMode();
  }
}
