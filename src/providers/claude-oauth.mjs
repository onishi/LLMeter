import { collectClaudeOAuthExperiment, weeklyPace } from './claude-oauth-experiment.mjs';

export const MIN_INTERVAL_MS = 5 * 60 * 1000;

// Only the opt-in paths call this collector. Keep data in process memory,
// never write a credential, an account identity, or a quota cache to disk.
// A failed reading is not a successful stale reading.
export function createClaudeOAuthCollector({
  probe = collectClaudeOAuthExperiment,
  now = () => new Date(),
} = {}) {
  let last = null;
  let nextAt = 0;
  let pending = null;
  let authBlocked = false;
  function cached() {
    const current = now();
    const after = Math.max(0, Math.ceil((nextAt - current.getTime()) / 1000));
    if (last.status !== 'connected') {
      return { ...last, cached: true, ...(last.retryAfterSeconds != null ? { retryAfterSeconds: after } : {}) };
    }
    const metrics = last.metrics.filter(m => m.resetsAt > current.getTime() / 1000);
    // A quota that has reset must never reappear from a cache.
    if (!metrics.length) {
      return { id: 'claude', source: last.source, experimental: true, status: 'unavailable',
        message: '前回観測した利用枠は期限切れです。次の取得を待ってください。', cached: true,
        observedAt: last.observedAt, metrics: [] };
    }
    return { ...last, cached: true, metrics,
      weeklyPace: weeklyPace(metrics, new Date(last.observedAt)) };
  }
  const collect = async function collect() {
    if (pending) return pending;
    if (last && (authBlocked || now().getTime() < nextAt)) return cached();
    pending = (async () => {
      try {
        last = await probe({ now });
      } catch {
        last = { id: 'claude', source: 'Claude OAuth usage (experimental)', experimental: true,
          status: 'error', message: '利用枠を取得できませんでした。', metrics: [] };
      }
      // An expired token was never sent, and Claude Code renews it in the Keychain.
      // Look again after the interval. Any other auth failure waits for a restart.
      authBlocked = last.status === 'not_connected' && !last.credentialExpired;
      // Retry-After is never shortened. A missing header uses the same minimum.
      const retryMs = Number.isFinite(last.retryAfterSeconds) ? last.retryAfterSeconds * 1000 : 0;
      nextAt = now().getTime() + Math.max(MIN_INTERVAL_MS, retryMs);
      return last;
    })().finally(() => { pending = null; });
    return pending;
  };
  // Disabling the dashboard experiment drops old data, but must not bypass
  // the request cooldown, 429 backoff, or a blocked authentication.
  collect.invalidate = () => {
    if (last?.status === 'connected') last = { id: 'claude', source: last.source, experimental: true,
      status: 'unavailable', message: '以前の観測値を破棄しました。次の取得を待ってください。', metrics: [] };
  };
  return collect;
}
export const collectClaudeOAuth = createClaudeOAuthCollector();
