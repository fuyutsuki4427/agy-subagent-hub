import { budgetStatus, loadPolicy, reserveRelay } from "../../scripts/execution-policy.mjs";
import { BASE_MODEL_PRICING_PER_1M } from "../../scripts/workflow-guards.mjs";
import { LUNA_RELAY_MODEL } from "../../scripts/routing-policy.mjs";
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:3425';
export const TRANSLATION_MODEL = LUNA_RELAY_MODEL;
const MAX_TRANSLATE_CHARS = 6500;
const TRANSLATION_BATCH_CHARS = 2400;
const MAX_CACHE_ENTRIES = 2000;

// Magpie gateway pricing per 1M tokens for translation model
const TRANSLATION_MODEL_PRICING = BASE_MODEL_PRICING_PER_1M[TRANSLATION_MODEL.split('/').at(-1)];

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

function computeTranslationCostUsd(usage) {
  const pricing = TRANSLATION_MODEL_PRICING;
  const promptTokens = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? 0);
  const cachedTokens = Number(
    usage?.prompt_cache_hit_tokens ??
      usage?.prompt_tokens_details?.cached_tokens ??
      usage?.input_tokens_details?.cached_tokens ??
      0
  );
  const completionTokens = Number(usage?.completion_tokens ?? usage?.output_tokens ?? 0);
  const uncachedPrompt = Math.max(0, promptTokens - cachedTokens);

  const cost = (
    (uncachedPrompt / 1_000_000) * pricing.input +
    (cachedTokens / 1_000_000) * pricing.cached +
    (completionTokens / 1_000_000) * pricing.output
  );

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

  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1));
    if (Array.isArray(parsed) && parsed.length === expectedLen &&
        parsed.every((text) => typeof text === 'string' && text.trim())) return parsed;
  } catch {}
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

function verifyLunaModel(model) {
  if (model !== TRANSLATION_MODEL && model !== 'gpt-6-luna') {
    throw new Error('网关未确认使用 my-codex 的 GPT-6 Luna，已忽略该响应');
  }
}

async function readLunaResponse(res, onDelta, onProgress) {
  const headerModel = res.headers.get('x-magpie-model');
  if (res.headers.get('x-magpie-provider') !== 'my-codex') {
    await res.body?.cancel();
    throw new Error('网关未确认使用 my-codex 中转站');
  }
  if (headerModel) verifyLunaModel(headerModel);

  // Some gateways buffer the stream into a single JSON response.
  if (res.headers.get('content-type')?.includes('application/json')) {
    const json = await res.json();
    verifyLunaModel(json?.model || headerModel);
    return json;
  }

  if (!res.body) throw new Error('Luna 中转站未返回数据流');
  let buffer = '';
  let deltaText = '';
  let model = headerModel;
  // Decode UTF-8 before splitting SSE frames. Both characters and CRLF can span reads.
  for await (const chunk of res.body.pipeThrough(new TextDecoderStream('utf-8', { fatal: true }))) {
    buffer += chunk;
    const frames = buffer.split(/\r?\n\r?\n/);
    buffer = frames.pop();
    for (const frame of frames) {
      const data = frame.split(/\r?\n/)
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart())
        .join('\n');
      if (!data) continue;
      if (data.trim() === '[DONE]') throw new Error('Luna 中转站缺少完成事件');
      let event;
      try {
        event = JSON.parse(data);
      } catch {
        throw new Error('Luna 中转站返回无效的流式事件');
      }
      const type = event.type || frame.match(/^event:\s*(\S+)/m)?.[1];
      if (event.response?.model) {
        verifyLunaModel(event.response.model);
        model = event.response.model;
      }
      if (type === 'error' || type === 'response.failed' || type === 'response.incomplete' || event.error) {
        throw new Error('Luna 中转站流式响应未完成');
      }
      if (type === 'response.output_text.delta' && typeof event.delta === 'string') {
        if (event.delta) onProgress?.();
        deltaText += event.delta;
        if (model) onDelta?.(deltaText);
      }
      if (type === 'response.completed' && event.response) {
        verifyLunaModel(model);
        // A terminal event may carry the full output again, or only usage and status.
        return { ...event.response, deltaText };
      }
    }
  }
  throw new Error('Luna 中转站流式响应中断，缺少完成事件');
}

export function createLunaClient({
  budgetDir,
  policyEnv,
  gatewayUrl = DEFAULT_GATEWAY_URL,
  apiKey = 'magpie',
  fetchImpl = fetch,
  requestTimeoutMs,
  translationIdleMs = requestTimeoutMs ?? 90_000,
  translationLimitMs = requestTimeoutMs ?? 240_000,
} = {}) {
  // The Sidecar owns this single slot. Dispatch never waits on it.
  const queue = [];
  let busy = false;
  async function drain() {
    if (busy) return;
    busy = true;
    try {
      while (queue.length) {
        const { options, resolve, reject } = queue.shift();
        try {
          options.signal?.throwIfAborted();
          options.check?.();
          resolve(await send(options));
        } catch (error) {
          reject(error);
        }
      }
    } finally {
      busy = false;
    }
  }

  async function send({ instructions, input, stream, signal, onDelta, maxTokens, source }) {
    const policy = loadPolicy(policyEnv);
    if (policy.denyRelay) throw new Error('项目已禁用中转站');
    // A background request must never reserve the whole daily allowance.
    if (budgetDir && policy.dailyUsd != null) {
      const remaining = policy.dailyUsd - budgetStatus(policy, budgetDir).estimatedAndHeldUsd;
      if (remaining <= 0) throw Error('中转预算已用尽');
      policy.taskUsd = Math.min(policy.taskUsd ?? Infinity, 0.005, remaining / 10);
    }
    const hold = budgetDir ? reserveRelay(policy, budgetDir, TRANSLATION_MODEL, 0, { source }) : null;
    // Only actual output extends the idle deadline. Heartbeats cannot keep
    // the shared Luna slot occupied indefinitely.
    const translating = source === 'translation';
    const timeout = new AbortController();
    const expire = message => timeout.abort(new DOMException(message, 'TimeoutError'));
    const limit = setTimeout(() => expire(translating ? 'Luna 单批翻译超过总时限' : 'Luna 请求超时'),
      translating ? translationLimitMs : requestTimeoutMs ?? 60_000);
    const idle = translating ? setTimeout(() => expire('Luna 长时间未返回新译文，请稍后重试'), translationIdleMs) : null;
    const requestSignal = signal ? AbortSignal.any([timeout.signal, signal]) : timeout.signal;
    let json;
    try {
      const res = await fetchImpl(`${gatewayUrl.replace(/\/+$/, '')}/v1/responses`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Accept: stream ? 'text/event-stream' : 'application/json',
          Authorization: `Bearer ${apiKey || 'magpie'}`,
        },
        body: JSON.stringify({
          model: TRANSLATION_MODEL,
          stream,
          ...(maxTokens ? { max_output_tokens: maxTokens } : {}),
          reasoning: { effort: 'low' },
          instructions,
          input: JSON.stringify(input),
        }),
        signal: requestSignal,
      });
      if (!res.ok) {
        const error = new Error(`Luna 中转站 HTTP ${res.status}`);
        error.status = res.status;
        throw error;
      }
      json = await readLunaResponse(res, onDelta, () => idle?.refresh());
      requestSignal.throwIfAborted();
    } catch (error) {
      requestSignal.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(limit);
      clearTimeout(idle);
    }
    if (json?.error || (json?.status && json.status !== 'completed')) throw new Error('Luna 中转站响应未完成');
    const content =
      json?.output_text ||
      json?.output?.find((o) => o.type === 'message')?.content?.map((c) => c.text || '').join('') ||
      json?.deltaText ||
      '';
    const costInfo = computeTranslationCostUsd(json?.usage);
    if (json?.usage) hold?.finish({
      input_tokens: json.usage.input_tokens ?? json.usage.prompt_tokens,
      output_tokens: json.usage.output_tokens ?? json.usage.completion_tokens,
      cached_input_tokens: costInfo.cachedTokens,
    });
    if (typeof content !== 'string' || !content.trim()) throw new Error('Luna 中转站返回空内容');
    return { content, costInfo };
  }

  return function request(options) {
    if (queue.length >= 8) return Promise.reject(new Error('Luna 队列繁忙，请稍后重试'));
    return new Promise((resolve, reject) => {
      const item = { options, resolve, reject };
      if (options.onDelta) queue.unshift(item);
      else queue.push(item);
      void drain();
    });
  };
}

export function createTranslator({ cacheFile, client, ...options } = {}) {
  const request = client || createLunaClient(options);
  const cacheData = {
    version: 2,
    entries: {},
    stats: {
      requests: 0,
      cacheHits: 0,
      promptTokens: 0,
      cachedTokens: 0,
      completionTokens: 0,
      costUsd: 0,
      model: TRANSLATION_MODEL,
      route: 'relay',
      relayRequests: 0,
      lastError: null,
    },
  };

  function loadCache() {
    if (!cacheFile) return;
    const raw = readJsonSafe(cacheFile, null);
    if (raw?.version !== cacheData.version || raw.stats?.model !== TRANSLATION_MODEL || raw.stats.route !== 'relay') return;
    if (raw.entries && typeof raw.entries === 'object') cacheData.entries = raw.entries;
    cacheData.stats = { ...cacheData.stats, ...raw.stats };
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

  async function requestTranslation(texts, check) {
    const { content, costInfo } = await request({
      instructions: TRANSLATION_INSTRUCTIONS, input: texts, stream: true, source: 'translation', check,
    });
    cacheData.stats.requests += 1;
    cacheData.stats.relayRequests += 1;
    cacheData.stats.promptTokens += costInfo.promptTokens;
    cacheData.stats.cachedTokens += costInfo.cachedTokens;
    cacheData.stats.completionTokens += costInfo.completionTokens;
    cacheData.stats.costUsd = Number(((cacheData.stats.costUsd || 0) + costInfo.costUsd).toFixed(8));
    cacheData.stats.lastError = null;
    return content;
  }

  // A single long review can exceed the batch budget. Prefer paragraph
  // boundaries and keep protected code tokens and paths intact.
  async function translateSingle(rest, check) {
    let joined = '';
    while (rest) {
      const prefix = rest.slice(0, TRANSLATION_BATCH_CHARS);
      let end = rest.length;
      if (rest.length > prefix.length) {
        const boundary = ['\n\n', '\n', ' '].map(sep => prefix.lastIndexOf(sep))
          .find(index => index >= prefix.length / 2);
        const nextSpace = rest.slice(prefix.length).search(/\s/);
        end = boundary ?? (nextSpace < 0 ? rest.length : prefix.length + nextSpace);
      }
      const content = await requestTranslation([rest.slice(0, end)], check);
      const part = parseJsonArrayOutput(content, 1);
      if (!part) throw new Error('Luna 中转站返回的译文格式不正确');
      const separator = rest.slice(end).match(/^\s*/)[0];
      joined += part[0].trim() + separator;
      rest = rest.slice(end + separator.length);
    }
    return joined;
  }

  async function translateBatchNetwork(chunk, { onItemResolved, check }) {
    if (chunk.length === 1) return [await translateSingle(chunk[0].stripped, check)];
    const content = await requestTranslation(chunk.map((item) => item.stripped), check);
    const parsed = parseJsonArrayOutput(content, chunk.length);
    if (parsed) return parsed;
    for (const item of chunk) {
      onItemResolved(item, await translateSingle(item.stripped, check));
    }
    return null;
  }

  /**
   * Translate a list of texts with persistent deduplication and in-flight coalescing.
   * Returns { results: Record<hash, string>, translatedCount, cachedCount, stats }.
   */
  async function translateTexts(rawTexts, check) {
    check?.();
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
        check?.();
        const finalZh = restoreCodeBlocks(translation, item.blocks, item.truncated);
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
        for (const chunk of buildTranslationBatches(toTranslate, { maxChars: TRANSLATION_BATCH_CHARS })) {
          const translations = await translateBatchNetwork(chunk, {
            check,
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
