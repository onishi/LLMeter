import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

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

function profiles(id) {
  mkdirSync(join(root, id), { recursive: true, mode: 0o700 });
  return readdirSync(join(root, id), { withFileTypes: true })
    .filter((d) => d.isDirectory() && valid.test(d.name))
    .map((d) => d.name);
}

export function codex(home, onLogin, launch = spawn) {
  return new Promise((resolve, reject) => {
    const child = launch('codex', ['app-server', '--listen', 'stdio://'], {
      cwd: home,
      env: { PATH: process.env.PATH, HOME: homedir(), CODEX_HOME: home },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const lines = createInterface({ input: child.stdout });
    let done = false,
      loginId;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      lines.close();
      child.kill();
      if (value) resolve(value);
      else reject(Error('Codex unavailable'));
    };
    const timeout = setTimeout(() => finish(), onLogin ? 180000 : 20000);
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
      if (m?.error) return finish();
      if (m?.id === 1 && m.result) {
        send({ method: 'initialized', params: {} });
        send(
          onLogin
            ? {
                id: 2,
                method: 'account/login/start',
                params: { type: 'chatgpt' },
              }
            : { id: 3, method: 'account/rateLimits/read', params: {} },
        );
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
        finish(m.result?.rateLimitsByLimitId?.codex ?? m.result?.rateLimits);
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
export async function connect(id, name, refresh) {
  if (
    !['claude', 'codex'].includes(id) ||
    typeof name !== 'string' ||
    !valid.test(name)
  )
    throw Error('Invalid profile');
  const existing = profiles(id);
  if (!existing.includes(name) && existing.length >= 12)
    throw Error('Too many profiles');
  const home = folder(id, name);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (id === 'claude') {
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
  if (signingIn) throw Error('Login pending');
  signingIn = true;
  return new Promise((resolve, reject) => {
    codex(home, (url) => resolve({ url }))
      .catch(reject)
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
  try {
    if (id === 'claude') {
      const data = JSON.parse(readFileSync(join(home, 'meter.json'), 'utf8'));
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
        observedAt: new Date(data.observedAt).toISOString(),
        metrics,
      };
    }
    const quota = await codex(home);
    const metrics = [quota.primary, quota.secondary]
      .map((w) => {
        const n = Number(w?.windowDurationMins);
        const label =
          n === 300 ? '5時間' : n === 10080 ? '7日間' : n ? n + '分' : '利用枠';
        return metric(label, w?.usedPercent, w?.resetsAt);
      })
      .filter(Boolean);
    return { id, name, metrics };
  } catch {
    return { id, name, metrics: [] };
  }
}

export async function snapshot() {
  const services = await Promise.all(
    ['claude', 'codex'].flatMap((id) =>
      profiles(id).map((name) => read(id, name)),
    ),
  );
  return { updatedAt: new Date().toISOString(), services };
}
