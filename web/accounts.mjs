import { spawn, execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir, userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { collectClaudeOAuth } from '../src/providers/claude-oauth.mjs';

const root = join(homedir(), '.config', 'llmeter', 'dashboard');
const valid = /^[A-Za-z0-9_-]{1,32}$/;
const folder = (id, name) => join(root, id, name);
export function settings() {
  try {
    const sync = JSON.parse(readFileSync(join(root, 'sync.json'), 'utf8'));
    if (
      !/^https:\/\/[^/]+\/api\/usage$/.test(sync.url) ||
      !/^[a-f0-9]{64}$/.test(sync.key)
    )
      throw Error('Invalid sync settings');
    return sync;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

// The opt-in is a separate default-profile reading, never paired with the
// named isolated profiles. The file contains only a boolean.
export function oauthEnabled() {
  try { return JSON.parse(readFileSync(join(root, 'claude-oauth.json'), 'utf8')).enabled === true; }
  catch { return false; }
}

export function setOAuthEnabled(enabled) {
  if (typeof enabled !== 'boolean') throw Error('Invalid setting');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = join(root, 'claude-oauth.json');
  const temp = file + '.' + process.pid;
  writeFileSync(temp, JSON.stringify({ enabled }), { mode: 0o600 });
  renameSync(temp, file);
  if (!enabled) collectClaudeOAuth.invalidate();
  return enabled;
}

// Whitelist labels and numeric fields; no account identity or raw response
// is available to the dashboard, receiver, or native app.
export function dashboardOAuthService(service, now = new Date()) {
  const labels = { 'five-hour': '5時間', 'seven-day': '7日間',
    'seven-day-sonnet': '7日間 Sonnet', 'seven-day-opus': '7日間 Opus',
    'seven-day-fable': '7日間 Fable', 'seven-day-cowork': '7日間 Cowork',
    'seven-day-oauth-apps': '7日間 OAuth apps' };
  const metrics = service.status === 'connected' ? (service.metrics ?? []).flatMap(m => {
    if (!Object.hasOwn(labels, m.id) || !Number.isFinite(m.remainingPercent) ||
        m.remainingPercent < 0 || m.remainingPercent > 100 ||
        !Number.isFinite(m.resetsAt) || m.resetsAt <= now.getTime() / 1000) return [];
    // Native app uses integer percentages, matching the existing dashboard.
    return [{ label: labels[m.id], remainingPercent: Math.round(m.remainingPercent), resetsAt: m.resetsAt }];
  }) : [];
  const observedAt = Number.isFinite(Date.parse(service.observedAt)) ?
    new Date(service.observedAt).toISOString() : null;
  return { id: 'claude', name: 'Default OAuth (実験)', source: 'oauth-experiment',
    auth: service.status === 'not_connected' ? (service.credentialExpired ? 'expired' : 'required') : metrics.length ? 'connected' : 'unknown',
    observedAt, cached: service.cached === true, metrics,
    ...(Number.isFinite(service.retryAfterSeconds) && service.retryAfterSeconds >= 0 ?
      { retryAfterSeconds: Math.ceil(service.retryAfterSeconds) } : {}) };
}

function profiles(id) {
  mkdirSync(join(root, id), { recursive: true, mode: 0o700 });
  return readdirSync(join(root, id), { withFileTypes: true })
    .filter((d) => d.isDirectory() && valid.test(d.name))
    .map((d) => d.name);
}

// Ask the official CLI; never inspect its credential files or expose its JSON.
export function claudeAuth(home, run = execFile) {
  return new Promise((done) => {
    try {
      run('claude', ['auth', 'status', '--json'], {
        cwd: home,
        // Claude's macOS credential lookup needs the OS user even under launchd.
        // Resolve it independently rather than inheriting arbitrary shell variables.
        env: { PATH: process.env.PATH, HOME: homedir(), USER: userInfo().username, CLAUDE_CONFIG_DIR: home },
        timeout: 8000,
        maxBuffer: 32768,
      }, (error, stdout) => {
        try {
          const status = JSON.parse(stdout);
          if (status.configDirectory != null &&
              (typeof status.configDirectory !== 'string' || resolve(status.configDirectory) !== resolve(home)))
            return done('unknown');
          if (error?.code === 1 && status.loggedIn === false && status.authMethod === 'none')
            return done('required');
          if (!error && status.loggedIn === true && status.authMethod === 'claude.ai')
            return done('connected');
        } catch { /* Invalid/unsupported response is not evidence of missing auth. */ }
        done('unknown');
      });
    } catch { done('unknown'); }
  });
}

// A non-secret time boundary prevents old cached quotas reappearing after a restart.
function claudeReconnectAt(home) {
  try { return Number(readFileSync(join(home, 'reconnect-after'), 'utf8')) || 0; }
  catch { return 0; }
}
function markClaudeReconnect(home) {
  const file = join(home, 'reconnect-after');
  const temp = file + '.' + process.pid;
  writeFileSync(temp, String(Date.now()), { mode: 0o600 });
  renameSync(temp, file);
}

export async function claudeLoginStatus(name) {
  if (typeof name !== 'string' || !valid.test(name) || !profiles('claude').includes(name))
    throw Error('Existing Claude profile required');
  return claudeAuth(folder('claude', name));
}

export function codex(home, onLogin, launch = spawn, timeoutMs = onLogin ? 180000 : 20000) {
  return new Promise((resolve, reject) => {
    const child = launch('codex', ['app-server', '--listen', 'stdio://'], {
      cwd: home,
      env: { PATH: process.env.PATH, HOME: homedir(), CODEX_HOME: home },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const lines = createInterface({ input: child.stdout });
    let done = false,
      loginId,
      auth = 'unknown';
    const finish = (value, reason = 'failed') => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      lines.close();
      child.kill();
      if (value) resolve(value);
      else reject(Object.assign(Error('Codex unavailable'), { reason }));
    };
    const timeout = setTimeout(() => finish(null, 'timeout'), timeoutMs);
    child.on('error', () => finish());
    child.on('exit', () => finish());
    child.stdin.on('error', () => finish());
    const send = (data) => child.stdin.write(JSON.stringify(data) + '\n');
    lines.on('line', (line) => {
      if (done) return;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m?.error && m.id !== 4 && m.id !== 3) return finish();
      if (m?.id === 1 && m.result) {
        send({ method: 'initialized', params: {} });
        send(
          onLogin
            ? {
                id: 2,
                method: 'account/login/start',
                params: { type: 'chatgpt' },
              }
            : { id: 4, method: 'account/read', params: { refreshToken: false } },
        );
      } else if (m?.id === 4 && !onLogin) {
        if (m.result?.account === null && m.result.requiresOpenaiAuth === true)
          return finish({ auth: 'required' });
        if (m.result?.account?.type === 'chatgpt') auth = 'connected';
        send({ id: 3, method: 'account/rateLimits/read', params: {} });
      } else if (m?.id === 2 && onLogin && m.result?.loginId) {
        if (
          !/^https:\/\/(auth\.openai\.com|chatgpt\.com)\//.test(
            m.result.authUrl,
          )
        )
          return finish();
        loginId = m.result.loginId;
        onLogin(m.result.authUrl);
      } else if (
        loginId &&
        m?.method === 'account/login/completed' &&
        m.params?.loginId === loginId
      ) {
        finish(m.params.success);
      } else if (m?.id === 3) {
        finish({ auth, quota: m.result?.rateLimitsByLimitId?.codex ?? m.result?.rateLimits });
      }
    });
    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'llmeter_dashboard', version: '1.0.0' } },
    });
  });
}

let signingIn = false;
const loginStates = new Map();
export function loginStatus(name) {
  return loginStates.get(name) ?? 'idle';
}
export async function connect(id, name, refresh, existingOnly = false, login = codex) {
  if (
    !['claude', 'codex'].includes(id) ||
    typeof name !== 'string' ||
    !valid.test(name)
  )
    throw Error('Invalid profile');
  const existing = profiles(id);
  if (existingOnly && !existing.includes(name))
    throw Error('Existing profile required');
  if (id === 'codex' && signingIn) throw Error('Login pending');
  if (!existing.includes(name) && existing.length >= 12)
    throw Error('Too many profiles');
  const home = folder(id, name);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (id === 'claude') {
    if (existing.includes(name)) {
      markClaudeReconnect(home);
      refresh();
    }
    const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
    const hook = [
      process.execPath,
      fileURLToPath(new URL('observe.mjs', import.meta.url)),
      home,
    ]
      .map(quote)
      .join(' ');
    const config = JSON.stringify({
      statusLine: { type: 'command', command: hook },
    });
    return {
      command:
        'CLAUDE_CONFIG_DIR=' +
        quote(home) +
        ' claude --settings ' +
        quote(config),
    };
  }
  signingIn = true;
  loginStates.set(name, 'pending');
  return new Promise((resolve, reject) => {
    login(home, (url) => resolve({ url }))
      .then(() => loginStates.set(name, 'success'))
      .catch((error) => {
        loginStates.set(name, error.reason === 'timeout' ? 'timeout' : 'failed');
        reject(Error('Codex login failed'));
      })
      .finally(() => {
        signingIn = false;
        refresh();
      });
  });
}

export function metric(label, used, reset) {
  if (
    !Number.isFinite(used) ||
    used < 0 ||
    used > 100 ||
    (reset != null && (!Number.isFinite(reset) || reset <= Date.now() / 1000))
  )
    return null;
  return {
    label,
    remainingPercent: Math.round(100 - used),
    resetsAt: reset ?? null,
  };
}

async function read(id, name) {
  const home = folder(id, name);
  if (id === 'claude') {
    const auth = await claudeAuth(home);
    if (auth === 'required') {
      // Do not keep updating disk on every failed check, but invalidate any older observation.
      try {
        const { observedAt } = JSON.parse(readFileSync(join(home, 'meter.json'), 'utf8'));
        if (Date.parse(observedAt) > claudeReconnectAt(home)) markClaudeReconnect(home);
      } catch { /* No usable quota cache. */ }
      return { id, name, auth, metrics: [] };
    }
    try {
      const data = JSON.parse(readFileSync(join(home, 'meter.json'), 'utf8'));
      if (Date.parse(data.observedAt) <= claudeReconnectAt(home))
        return { id, name, auth, metrics: [] };
      const metrics = data.metrics
        .filter(
          (m) =>
            ['5時間', '7日間'].includes(m.label) &&
            Number.isFinite(m.remainingPercent),
        )
        .map((m) => metric(m.label, 100 - m.remainingPercent, m.resetsAt))
        .filter(Boolean);
      return {
        id,
        name,
        auth,
        observedAt: new Date(data.observedAt).toISOString(),
        metrics,
      };
    } catch {
      return { id, name, auth, metrics: [] };
    }
  }
  try {
    const { auth, quota } = await codex(home);
    const metrics = [quota?.primary, quota?.secondary]
      .map((w) => {
        const n = Number(w?.windowDurationMins);
        const label =
          n === 300 ? '5時間' : n === 10080 ? '7日間' : n ? n + '分' : '利用枠';
        return metric(label, w?.usedPercent, w?.resetsAt);
      })
      .filter(Boolean);
    return { id, name, metrics, auth };
  } catch {
    return { id, name, metrics: [], ...(id === 'codex' ? { auth: 'unknown' } : {}) };
  }
}

export async function snapshot({ enabled = oauthEnabled(), collectOAuth = collectClaudeOAuth } = {}) {
  const other = ['claude', 'codex'].flatMap((id) => profiles(id).map((name) => read(id, name)));
  if (enabled) other.push(collectOAuth().then(service => dashboardOAuthService(service)));
  const services = await Promise.all(other);
  return { updatedAt: new Date().toISOString(), oauthEnabled: enabled, services };
}
