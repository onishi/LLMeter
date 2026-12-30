import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { userInfo } from 'node:os';
import { disconnected } from '../service.mjs';

// Experimental, undocumented endpoint. Called only by explicit one-shot or
// opted-in local collector. Never send a credential anywhere else.
export const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const SOURCE = 'Claude OAuth usage (experimental)';
const WINDOWS = [
  ['five_hour', 'five-hour', '5時間の利用枠'],
  ['seven_day', 'seven-day', '7日間の利用枠'],
  ['seven_day_sonnet', 'seven-day-sonnet', '7日間·Sonnet'],
  ['seven_day_opus', 'seven-day-opus', '7日間·Opus'],
  ['seven_day_fable', 'seven-day-fable', '7日間·Fable'],
  ['seven_day_cowork', 'seven-day-cowork', '7日間·Cowork'],
  ['seven_day_oauth_apps', 'seven-day-oauth-apps', '7日間·OAuth apps'],
];
const MAX_RESPONSE_BYTES = 128 * 1024;
const WEEK_SECONDS = 7 * 24 * 60 * 60;
const round = (n) => Number(n.toFixed(2));

function failure(message, status = 'unavailable', details = {}) {
  return { ...disconnected('claude', SOURCE, message, status), experimental: true, ...details };
}

// Read only the existing default-profile Keychain item, under the current
// macOS account. Do not search other accounts or refresh/write credentials.
export async function readDefaultMacCredential({
  environment = process.env,
  platform = process.platform,
  runCommand = promisify(execFile),
  username = () => userInfo().username,
  now = () => new Date(),
} = {}) {
  if (platform !== 'darwin') return { problem: 'この実験はmacOSの既定Claude Codeプロフィールのみ対応しています。' };
  if (['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'].some((key) => environment[key])) {
    return { problem: '別プロフィールまたはAPI・ゲートウェイ用の環境変数が設定されています。既定のサブスクリプション環境で実行してください。' };
  }
  try {
    const result = await runCommand('/usr/bin/security', [
      'find-generic-password', '-s', 'Claude Code-credentials', '-a', username(), '-w',
    ], { encoding: 'utf8', timeout: 20_000, maxBuffer: 128 * 1024 });
    const oauth = JSON.parse(result.stdout)?.claudeAiOauth;
    const token = oauth?.accessToken;
    if (typeof token !== 'string' || !/^sk-ant-oat[\w.-]+$/u.test(token)) {
      return { problem: '対応するサブスクリプションOAuth認証情報を確認できませんでした。' };
    }
    if (!Number.isFinite(oauth.expiresAt)) {
      return { problem: 'OAuth認証の有効期限を確認できません。公式Claude Codeで再認証してください。' };
    }
    if (oauth.expiresAt <= now().getTime()) {
      return { expired: true, problem: 'OAuthトークンの有効期限が切れています。公式Claude Codeが更新するか再認証すると、次の取得から使えます。' };
    }
    if (!Array.isArray(oauth.scopes) || !oauth.scopes.includes('user:profile')) {
      return { problem: '利用枠の読み取りに必要なOAuthスコープを確認できません。' };
    }
    return { token };
  } catch {
    // Credential JSON and subprocess output can contain secrets. Do not print.
    return { problem: '既定のClaude Code認証情報を読み取れませんでした。公式CLIのログイン状態とKeychainの許可を確認してください。' };
  }
}

export function normalizeUsage(body, time) {
  const nowSeconds = time.getTime() / 1000;
  return WINDOWS.flatMap(([key, id, label]) => {
    const value = body?.[key];
    if (typeof value?.utilization !== 'number' || !Number.isFinite(value.utilization) ||
      value.utilization < 0 || value.utilization > 100 ||
      typeof value.resets_at !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/u.test(value.resets_at)) return [];
    const reset = Date.parse(value.resets_at);
    if (!Number.isFinite(reset) || reset / 1000 <= nowSeconds) return [];
    const usedPercent = value.utilization;
    return [{ id, label, usedPercent, remainingPercent: round(100 - usedPercent),
      resetsAt: Math.floor(reset / 1000), resetsAtIso: new Date(reset).toISOString() }];
  });
}

export function weeklyPace(metrics, time) {
  const weekly = metrics.find((metric) => metric.id === 'seven-day');
  if (!weekly) return null;
  const remainingSeconds = weekly.resetsAt - time.getTime() / 1000;
  const elapsed = WEEK_SECONDS - remainingSeconds;
  // A reset or an unusually long granted window cannot yield a valid projection.
  if (!(remainingSeconds > 0 && elapsed >= 60)) return null;
  const elapsedPercent = 100 * elapsed / WEEK_SECONDS;
  return { estimated: true, elapsedPercent: round(elapsedPercent),
    projectedUsedPercent: round(100 * weekly.usedPercent / elapsedPercent),
    remainingDays: round(remainingSeconds / 86400),
    dailyRemainingPercent: round(weekly.remainingPercent * 86400 / remainingSeconds) };
}

function retryAfterSeconds(header, time) {
  if (!header) return null;
  const value = /^\d+$/u.test(header) ? Number(header) : (Date.parse(header) - time.getTime()) / 1000;
  return Number.isFinite(value) && value >= 0 ? Math.ceil(value) : null;
}

async function readBoundedJson(response) {
  if (!response.headers.get('content-type')?.toLowerCase().includes('application/json') || !response.body) throw new Error('invalid response');
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error('response too large');
      }
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    reader.releaseLock();
  }
}

// Called by the explicit experiment or by the opt-in rate-limited collector.
// No retries, no credential cache or token refresh, and no raw response logging.
export async function collectClaudeOAuthExperiment({
  readCredential = readDefaultMacCredential,
  fetchImpl = fetch,
  now = () => new Date(),
} = {}) {
  try {
    const credential = await readCredential({ now });
    if (credential.problem) {
      return failure(credential.problem, 'not_connected', credential.expired ? { credentialExpired: true } : {});
    }
    if (typeof credential.token !== 'string' || !/^sk-ant-oat[\w.-]+$/u.test(credential.token)) return failure('対応するOAuth認証情報がありません。', 'not_connected');
    const response = await fetchImpl(USAGE_URL, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${credential.token}`, 'anthropic-beta': 'oauth-2025-04-20' },
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 401 || response.status === 403) {
      return failure('認証または権限を確認できません。公式CLIでログイン状態を確認してください。', 'not_connected');
    }
    if (response.status === 429) {
      return failure('利用状況APIのレート制限です。自動再試行は行いません。', 'unavailable',
        { retryAfterSeconds: retryAfterSeconds(response.headers.get('retry-after'), now()) });
    }
    if (!response.ok) return failure(`利用状況APIがHTTP ${response.status}を返しました。`, 'error');
    const data = await readBoundedJson(response);
    const observed = now();
    const metrics = normalizeUsage(data, observed);
    if (!metrics.length) return failure('有効な利用枠を取得できませんでした。APIの形式や対象アカウントを確認してください。');
    return { id: 'claude', status: 'connected', source: SOURCE, experimental: true,
      observedAt: observed.toISOString(), metrics, weeklyPace: weeklyPace(metrics, observed) };
  } catch {
    return failure('利用状況APIの通信、タイムアウト、または応答形式のエラーです。', 'error');
  }
}
