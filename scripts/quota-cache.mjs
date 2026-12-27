import path from "node:path";
import { readJsonSafe, writeJsonAtomic } from "./state-store.mjs";

const DEFAULT_TTL_MS = 60_000;
const DEFAULT_PREFLIGHT_MAX_AGE_MS = 30_000;

/**
 * Stale-While-Revalidate (SWR) + disk-persisted cache for Codex rate limits & local gateway probe.
 * - Cold open reads `<dataDir>/quota-cache.json` immediately so UI panels never stall on first paint.
 * - Fresh cache (`age < ttlMs`) returns immediately with zero RPC overhead.
 * - Stale cache (`age >= ttlMs` and `!force`) returns cached data immediately (`stale: true`) and
 *   triggers a single deduplicated background refresh.
 * - `force: true` (or empty cache) awaits a live fetch.
 * - `getForPreflight({ maxAgeMs })` awaits a live fetch whenever the cache is missing, invalidated,
 *   or older than `maxAgeMs`, ensuring pre-dispatch routing decisions see current Plus plan & quota.
 * - Authoritative plan/mode changes (e.g., Plus -> free/API-key) overwrite stale cached payloads
 *   so expired subscriptions fall back to relay immediately.
 */
export function createQuotaCache({ dataDir, fetcher, ttlMs = DEFAULT_TTL_MS } = {}) {
  const cachePath = dataDir ? path.join(path.resolve(dataDir), "quota-cache.json") : null;
  let cached = null; // { fetchedMonoMs: number, payload: object }
  let inFlightRefresh = null;
  let latestRefresh = null;
  let invalidated = false;
  let generation = 0;

  // Hydrate cold disk cache on startup
  if (cachePath) {
    const disk = readJsonSafe(cachePath, null);
    if (disk && typeof disk === "object" && typeof disk.fetchedAt === "number") {
      const ageMs = Math.max(0, Date.now() - disk.fetchedAt * 1000);
      cached = { fetchedMonoMs: Date.now() - ageMs, payload: disk };
    }
  }

  const persist = (payload) => {
    if (!cachePath || !payload || typeof payload !== "object") return;
    const hasAuthoritativeAccount =
      Boolean(payload.available) ||
      Boolean(payload.accountType) ||
      payload.mode === "magpie_or_api_key" ||
      Boolean(payload.gateway?.reachable);
    if (!hasAuthoritativeAccount) return;
    try {
      writeJsonAtomic(cachePath, payload);
    } catch {}
  };

  const refreshLive = () => {
    if (inFlightRefresh) return inFlightRefresh;
    const refreshGeneration = generation;
    const refresh = Promise.resolve().then(async () => {
      try {
        const sampledAtMs = Date.now();
        const fresh = await fetcher();
        if (refreshGeneration !== generation) return latestRefresh ?? refreshLive();
        const normalized = {
          ...(fresh && typeof fresh === "object" ? fresh : { available: false, mode: "unavailable" }),
          sampledAtMs,
          fetchedAt: typeof fresh?.fetchedAt === "number" ? fresh.fetchedAt : Math.floor(Date.now() / 1000),
          cached: false,
          stale: false,
        };
        const isAuthoritative =
          normalized.available ||
          normalized.mode === "magpie_or_api_key" ||
          Boolean(normalized.accountType) ||
          !cached;
        if (isAuthoritative) {
          cached = { fetchedMonoMs: Date.now(), payload: normalized };
          invalidated = false;
          persist(normalized);
        } else {
          // Transient probe failure: keep prior payload for UI display, but return the unavailable live result
          // so callers inspecting live failures know the refresh failed.
          invalidated = true;
        }
        return normalized;
      } catch (error) {
        if (refreshGeneration !== generation) return latestRefresh ?? refreshLive();
        throw error;
      } finally {
        if (inFlightRefresh === refresh) inFlightRefresh = null;
      }
    });
    inFlightRefresh = refresh;
    latestRefresh = refresh;
    return refresh;
  };

  const invalidate = () => {
    generation += 1;
    invalidated = true;
    inFlightRefresh = null;
    latestRefresh = null;
  };

  const getCached = () => {
    if (!cached) return null;
    const ageMs = Math.max(0, Date.now() - cached.fetchedMonoMs);
    return {
      ...cached.payload,
      cached: true,
      stale: invalidated || ageMs >= ttlMs,
      cacheAgeSec: Math.round(ageMs / 1000),
    };
  };

  const get = async ({ force = false } = {}) => {
    if (!force && !invalidated && cached) {
      const ageMs = Math.max(0, Date.now() - cached.fetchedMonoMs);
      if (ageMs < ttlMs) {
        return {
          ...cached.payload,
          cached: true,
          stale: false,
          cacheAgeSec: Math.round(ageMs / 1000),
        };
      }
      // Stale-While-Revalidate: return stale immediately, kick off background refresh
      void refreshLive().catch(() => {});
      return {
        ...cached.payload,
        cached: true,
        stale: true,
        refreshing: true,
        cacheAgeSec: Math.round(ageMs / 1000),
      };
    }
    return refreshLive();
  };

  const getForPreflight = async ({ maxAgeMs = DEFAULT_PREFLIGHT_MAX_AGE_MS, force = false } = {}) => {
    if (!force && !invalidated && cached) {
      const ageMs = Math.max(0, Date.now() - cached.fetchedMonoMs);
      if (ageMs < maxAgeMs) {
        return {
          ...cached.payload,
          cached: true,
          stale: false,
          cacheAgeSec: Math.round(ageMs / 1000),
        };
      }
    }
    return refreshLive();
  };

  return {
    cachePath,
    getCached,
    get,
    getForPreflight,
    invalidate,
    refreshLive,
  };
}
