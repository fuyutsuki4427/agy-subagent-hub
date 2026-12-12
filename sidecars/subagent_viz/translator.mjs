import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:3425';
const PRIMARY_MODEL = 'codex/gpt-6-luna';
const FALLBACK_MODEL = 'my-codex/gpt-6-luna';
const PLUS_COOLDOWN_STATUSES = new Set([401, 402, 403, 404, 429]);
const PLUS_COOLDOWN_ERROR = /usage.?limit|rate.?limit|quota|insufficient|unauthorized|forbidden|not.?plus/i;
const MAX_TRANSLATE_CHARS = 6500;
const MAX_CACHE_ENTRIES = 2000;

// Magpie gateway pricing per 1M tokens for translation model
const TRANSLATION_MODEL_PRICING = {
  [FALLBACK_MODEL]: { uncachedInput: 0.1, cachedInput: 0.01, output: 0.5 },
};

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function hashText(text) {
  return crypto.createHash('sha256').update(String(text || '').trim(), 'utf8').digest('hex').slice(0, 20);
}

/**
 * Skip strings that are already mostly Chinese, very short, or pure symbols/numbers.
 */
export function needsTranslation(text) {
  if (typeof text !== 'string') return false;
  const proseOnly = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/@@CODE_\d+@@/g, ' ')
    .trim();
  if (proseOnly.length < 8) return false;

  const nonWs = proseOnly.replace(/\s+/g, '');
  if (!nonWs) return false;

  const cjkMatches = nonWs.match(/[\u4e00-\u9fff]/g) || [];
  const latinWords = proseOnly.match(/[A-Za-z]{2,}/g) || [];

  // Skip already-Chinese content or command-like lines with almost no English prose
  if (cjkMatches.length / nonWs.length >= 0.25) return false;
  if (latinWords.length < 3) return false;
  return true;
}

/**
 * Strip fenced code blocks and massive inline diffs into @@CODE_n@@ placeholders
 * so code is never mangled and token cost drops dramatically.
 */
function protectCodeBlocks(text) {
  const blocks = [];
  let stripped = String(text || '').trim();

  // Replace fenced ```...``` blocks
  stripped = stripped.replace(/```[\s\S]*?```/g, (match) => {
    const token = `@@CODE_${blocks.length}@@`;
    blocks.push(match);
    return token;
  });

  // Bound prose length so massive logs never spike cost
  let truncated = false;
  if (stripped.length > MAX_TRANSLATE_CHARS) {
    stripped = stripped.slice(0, MAX_TRANSLATE_CHARS);
    truncated = true;
  }

  return { stripped, blocks, truncated };
}

function restoreCodeBlocks(translated, blocks, truncated) {
  let out = String(translated || '');
  blocks.forEach((blk, idx) => {
    const token = `@@CODE_${idx}@@`;
    if (out.includes(token)) {
      out = out.split(token).join(blk);
    }
  });
  if (truncated) {
    out += '\n\n…（后续超长内容已按省流上限截断，可切至「双语/原文」查看完整内容）';
  }
  return out.trim();
}

function computeTranslationCostUsd(model, usage) {
  const pricing = TRANSLATION_MODEL_PRICING[model];
  const promptTokens = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? 0);
  const cachedTokens = Number(
    usage?.prompt_cache_hit_tokens ??
      usage?.prompt_tokens_details?.cached_tokens ??
      usage?.input_tokens_details?.cached_tokens ??
      0
  );
  const completionTokens = Number(usage?.completion_tokens ?? usage?.output_tokens ?? 0);
  const uncachedPrompt = Math.max(0, promptTokens - cachedTokens);

  const cost = pricing ? (
    (uncachedPrompt / 1_000_000) * pricing.uncachedInput +
    (cachedTokens / 1_000_000) * pricing.cachedInput +
    (completionTokens / 1_000_000) * pricing.output
  ) : 0;

  return {
    promptTokens,
    cachedTokens,
    completionTokens,
    costUsd: Number(cost.toFixed(8)),
  };
}

function parseJsonArrayOutput(content, expectedLen) {
  if (typeof content !== 'string') return null;
  let cleaned = content.trim();
  // Strip optional ```json ... ``` wrapper
  const fence = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) cleaned = fence[1].trim();

  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed) && parsed.length === expectedLen) {
      return parsed.map((x) => (typeof x === 'string' ? x : String(x ?? '')));
    }
  } catch {}

  // Try extracting outermost array brackets
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(cleaned.slice(start, end + 1));
      if (Array.isArray(parsed) && parsed.length === expectedLen) {
        return parsed.map((x) => (typeof x === 'string' ? x : String(x ?? '')));
      }
    } catch {}
  }
  return null;
}

export function buildTranslationBatches(items, { maxItems = 4, maxChars = 3500 } = {}) {
  const batches = [];
  let batch = [];
  let chars = 0;
  for (const item of items) {
    if (batch.length && (batch.length >= maxItems || chars + item.stripped.length > maxChars)) {
      batches.push(batch);
      batch = [];
      chars = 0;
    }
    batch.push(item);
    chars += item.stripped.length;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

export function createTranslator({
  cacheFile,
  gatewayUrl = DEFAULT_GATEWAY_URL,
  apiKey = 'magpie',
  shouldPreferPlus = null,
  probeLocalStrata = null,
  acquireLocalLease = null,
  fetchImpl = fetch,
  requestTimeoutMs = 60000,
  plusCooldownMs = 300000,
} = {}) {
  let plusCooldownUntil = 0;
  const cacheData = {
    entries: {},
    stats: {
      requests: 0,
      cacheHits: 0,
      promptTokens: 0,
      cachedTokens: 0,
      completionTokens: 0,
      costUsd: 0,
      model: PRIMARY_MODEL,
      route: 'subscription',
      localRequests: 0,
      plusRequests: 0,
      relayRequests: 0,
      fallbackCount: 0,
      lastError: null,
    },
  };

  function loadCache() {
    if (!cacheFile) return;
    const raw = readJsonSafe(cacheFile, null);
    if (raw && typeof raw === 'object') {
      if (raw.entries && typeof raw.entries === 'object') cacheData.entries = raw.entries;
      if (raw.stats && typeof raw.stats === 'object') {
        cacheData.stats = {
          ...cacheData.stats,
          ...raw.stats,
          localRequests: Number(raw.stats.localRequests || 0),
          route:
            raw.stats.route ??
            (raw.stats.model === FALLBACK_MODEL
              ? 'relay'
              : /qwen|strata/i.test(String(raw.stats.model || ''))
              ? 'local'
              : 'subscription'),
        };
      }
    }
  }

  function saveCache() {
    if (!cacheFile) return;
    const keys = Object.keys(cacheData.entries);
    if (keys.length > MAX_CACHE_ENTRIES) {
      keys
        .sort((a, b) => (cacheData.entries[a]?.ts || 0) - (cacheData.entries[b]?.ts || 0))
        .slice(0, keys.length - MAX_CACHE_ENTRIES)
        .forEach((k) => delete cacheData.entries[k]);
    }
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, JSON.stringify(cacheData, null, 2), 'utf8');
    } catch {}
  }

  loadCache();

  const inflightByHash = new Map();

  function getCached(text) {
    if (!needsTranslation(text)) return null;
    const key = hashText(text);
    const entry = cacheData.entries[key];
    return entry && typeof entry.zh === 'string' ? entry.zh : null;
  }

  function attachCachedTranslations(jobs) {
    if (!Array.isArray(jobs)) return;
    for (const job of jobs) {
      if (job.prompt) {
        const zhPrompt = getCached(job.prompt);
        if (zhPrompt) {
          job.promptZh = zhPrompt;
        }
      }
      if (Array.isArray(job.interactions)) {
        for (const item of job.interactions) {
          if (!item?.text) continue;
          const zhText = getCached(item.text);
          if (zhText) {
            item.textZh = zhText;
          } else if (item.role === 'parent' && (item.action === 'dispatch' || item.action === 'review_dispatch') && job.promptZh && item.text.trim() === String(job.prompt || '').trim()) {
            item.textZh = job.promptZh;
          }
        }
      }
    }
  }

  function getStats() {
    return {
      ...cacheData.stats,
      cacheEntries: Object.keys(cacheData.entries).length,
      costUsd: Number((cacheData.stats.costUsd || 0).toFixed(8)),
    };
  }

  const TRANSLATION_INSTRUCTIONS =
    'Translate English technical logs/prompts into concise Simplified Chinese. Keep @@CODE_n@@ tokens, file paths, symbols, commands, and numbers unchanged. Return ONLY a JSON array of strings matching input length.';

  async function callLocalStrataChat(localHealth, texts) {
    const cleanBase = String(localHealth?.baseUrl || 'http://127.0.0.1:8080')
      .replace(/\/+$/, '')
      .replace(/\/v1$/i, '');
    const localModel = localHealth?.model || 'qwen4-35b-a3b-compact';
    const res = await fetchImpl(`${cleanBase}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: localModel,
        reasoning_effort: 'none',
        temperature: 0,
        max_tokens: 4096,
        stream: false,
        messages: [
          { role: 'system', content: TRANSLATION_INSTRUCTIONS },
          { role: 'user', content: JSON.stringify(texts) },
        ],
      }),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const error = new Error(`Local Strata ${localModel} HTTP ${res.status}: ${errText.slice(0, 160)}`);
      error.status = res.status;
      throw error;
    }

    const json = await res.json();
    if (json?.error) throw new Error(json.error.message || String(json.error));
    const content = json?.choices?.[0]?.message?.content || '';
    const promptTokens = Number(json?.usage?.prompt_tokens ?? 0) || 0;
    const cachedTokens = Number(json?.usage?.prompt_tokens_details?.cached_tokens ?? 0) || 0;
    const completionTokens = Number(json?.usage?.completion_tokens ?? 0) || 0;

    cacheData.stats.requests += 1;
    cacheData.stats.model = localModel;
    cacheData.stats.route = 'local';
    cacheData.stats.localRequests = (cacheData.stats.localRequests || 0) + 1;
    cacheData.stats.promptTokens += promptTokens;
    cacheData.stats.cachedTokens += cachedTokens;
    cacheData.stats.completionTokens += completionTokens;
    cacheData.stats.lastError = null;
    return typeof content === 'string' ? content : '';
  }

  async function callResponsesLuna(model, texts) {
    const res = await fetchImpl(`${gatewayUrl}/v1/responses`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey || 'magpie'}`,
      },
      body: JSON.stringify({
        model,
        ...(model === FALLBACK_MODEL ? { reasoning: { effort: 'low' } } : {}),
        instructions: TRANSLATION_INSTRUCTIONS,
        input: JSON.stringify(texts),
      }),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const error = new Error(`Magpie ${model} HTTP ${res.status}: ${errText.slice(0, 160)}`);
      error.status = res.status;
      throw error;
    }

    const json = await res.json();
    if (json?.error) throw new Error(json.error.message || String(json.error));
    const content =
      json?.output_text ||
      json?.output?.find((o) => o.type === 'message')?.content?.map((c) => c.text || '').join('') ||
      '';
    const provider = res.headers?.get('x-magpie-provider');
    const subscription = provider === 'codex' || (provider == null && model === PRIMARY_MODEL);
    const effectiveModel = subscription ? PRIMARY_MODEL : FALLBACK_MODEL;
    const costInfo = computeTranslationCostUsd(effectiveModel, json?.usage);
    cacheData.stats.requests += 1;
    cacheData.stats.model = effectiveModel;
    cacheData.stats.route = subscription ? 'subscription' : 'relay';
    cacheData.stats[subscription ? 'plusRequests' : 'relayRequests'] += 1;
    cacheData.stats.promptTokens += costInfo.promptTokens;
    cacheData.stats.cachedTokens += costInfo.cachedTokens;
    cacheData.stats.completionTokens += costInfo.completionTokens;
    cacheData.stats.costUsd = Number(((cacheData.stats.costUsd || 0) + costInfo.costUsd).toFixed(8));
    cacheData.stats.lastError = null;
    return typeof content === 'string' ? content : '';
  }

  async function requestTranslation(inputs, { allowCloudFallback = true } = {}) {
    // Passive check only: if Qwen4 is ALREADY running & idle in the background, translate locally ($0); never auto-start Qwen4 here.
    let localHealth = null;
    let localError = null;
    if (typeof probeLocalStrata === 'function') {
      localHealth = await Promise.resolve(probeLocalStrata()).catch(() => null);
      if (localHealth?.available === true) {
        const lease = acquireLocalLease?.();
        if (lease && !lease.acquired) {
          const busy = new Error('本地槽位正忙，翻译已延后。');
          busy.code = 'SLOT_BUSY';
          throw busy;
        }
        try {
          return await callLocalStrataChat(localHealth, inputs);
        } catch (err) {
          localError = err;
          if (allowCloudFallback) {
            cacheData.stats.fallbackCount += 1;
          }
        } finally {
          lease?.release();
        }
      }
    }

    if (!allowCloudFallback) {
      const reason = localError
        ? `本地 Qwen4 翻译失败（${localError.message || localError}）`
        : localHealth?.reason === 'slot_busy'
        ? '本地 Qwen4 当前正忙'
        : '本地 Qwen4 当前未启动';
      const err = new Error(`本地离线任务仅允许在本地翻译（${reason}），已阻止回退云端以保护资料边界。`);
      err.code = 'LOCAL_ONLY_BOUNDARY';
      throw err;
    }

    if (Date.now() < plusCooldownUntil || (typeof shouldPreferPlus === 'function' && shouldPreferPlus() === false)) {
      return callResponsesLuna(FALLBACK_MODEL, inputs);
    }
    try {
      return await callResponsesLuna(PRIMARY_MODEL, inputs);
    } catch (err) {
      if (PLUS_COOLDOWN_STATUSES.has(err?.status) || PLUS_COOLDOWN_ERROR.test(String(err?.message || err))) {
        plusCooldownUntil = Date.now() + plusCooldownMs;
      }
      const content = await callResponsesLuna(FALLBACK_MODEL, inputs);
      cacheData.stats.fallbackCount += 1;
      return content;
    }
  }

  async function translateBatchNetwork(chunk, { onItemResolved, allowCloudFallback = true } = {}) {
    let content;
    try {
      content = await requestTranslation(chunk.map((item) => item.stripped), { allowCloudFallback });
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError' ||
        /timeout|aborted/i.test(String(err?.message || ''));
      if (chunk.length === 1 || !timedOut) throw err;
    }

    const parsed = parseJsonArrayOutput(content, chunk.length);
    if (parsed) return parsed;
    if (chunk.length === 1) return [content.trim()];

    for (const item of chunk) {
      const singleContent = await requestTranslation([item.stripped], { allowCloudFallback });
      const singleParsed = parseJsonArrayOutput(singleContent, 1);
      onItemResolved?.(item, singleParsed ? singleParsed[0] : singleContent.trim());
    }
    return null;
  }

  /**
   * Translate a list of texts with persistent deduplication and in-flight coalescing.
   * Pass `allowCloudFallback: false` for local-only/offline jobs so sensitive local text
   * never falls back to cloud models.
   * Returns { results: Record<hash, string>, translatedCount, cachedCount, stats }.
   */
  async function translateTexts(rawTexts, { allowCloudFallback = true } = {}) {
    const uniqueByHash = new Map();
    for (const raw of rawTexts || []) {
      if (!needsTranslation(raw)) continue;
      const key = hashText(raw);
      if (!uniqueByHash.has(key)) {
        uniqueByHash.set(key, raw.trim());
      }
    }

    const results = {};
    const toTranslate = [];
    const waitPromises = [];
    let cachedCount = 0;

    for (const [key, text] of uniqueByHash.entries()) {
      const cached = cacheData.entries[key];
      if (cached && typeof cached.zh === 'string') {
        results[key] = cached.zh;
        cachedCount += 1;
        cacheData.stats.cacheHits = (cacheData.stats.cacheHits || 0) + 1;
      } else if (inflightByHash.has(key)) {
        waitPromises.push(
          inflightByHash.get(key).then((zh) => {
            if (zh !== null) results[key] = zh;
          })
        );
      } else {
        toTranslate.push({ key, text, ...protectCodeBlocks(text) });
      }
    }

    let translatedCount = 0;
    if (toTranslate.length > 0) {
      const resolveByHash = new Map();
      for (const item of toTranslate) {
        const promise = new Promise((resolve) => resolveByHash.set(item.key, resolve));
        inflightByHash.set(item.key, promise);
      }

      const storeTranslation = (item, translation) => {
        const finalZh = restoreCodeBlocks(translation || item.stripped, item.blocks, item.truncated);
        cacheData.entries[item.key] = { zh: finalZh, chars: item.text.length, ts: Date.now() };
        results[item.key] = finalZh;
        translatedCount += 1;
      };

      const finishItem = ({ key }, zh) => {
        resolveByHash.get(key)(zh);
        resolveByHash.delete(key);
        inflightByHash.delete(key);
      };

      try {
        for (const chunk of buildTranslationBatches(toTranslate)) {
          const translations = await translateBatchNetwork(chunk, {
            allowCloudFallback,
            onItemResolved(item, translation) {
              storeTranslation(item, translation);
              saveCache();
              finishItem(item, results[item.key]);
            },
          });
          if (translations) {
            chunk.forEach((item, idx) => storeTranslation(item, translations[idx]));
            saveCache();
            chunk.forEach((item) => finishItem(item, results[item.key]));
          }
        }
      } catch (err) {
        cacheData.stats.lastError = String(err?.message ?? err);
        saveCache();
        throw err;
      } finally {
        for (const [key, resolve] of resolveByHash) {
          resolve(null);
          inflightByHash.delete(key);
        }
      }
    } else if (cachedCount > 0) {
      saveCache();
    }

    if (waitPromises.length > 0) {
      await Promise.allSettled(waitPromises);
    }

    return {
      results,
      translatedCount,
      cachedCount,
      stats: getStats(),
    };
  }

  return {
    hashText,
    needsTranslation,
    getCached,
    attachCachedTranslations,
    translateTexts,
    getStats,
  };
}
