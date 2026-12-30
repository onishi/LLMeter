import { createServer } from 'node:http';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { settings, snapshot, connect, loginStatus, claudeLoginStatus, setOAuthEnabled } from './accounts.mjs';

const files = new Map(
  ['index.html', 'style.css', 'app.js'].map((name, i) => [
    i ? '/' + name : '/',
    [
      readFileSync(new URL(name, import.meta.url)),
      ['text/html', 'text/css', 'text/javascript'][i],
    ],
  ]),
);
const key = process.env.LLMETER_WRITE_KEY;
const port = Number(process.env.LLMETER_PORT || 49321);
const host = '127.0.0.1:' + port;
const remote = process.argv.includes('--receiver');
const store = resolve(process.env.LLMETER_FILE || '.llmeter-snapshot.json');
if (remote && !/^[a-f0-9]{64}$/.test(key || ''))
  throw Error('Set LLMETER_WRITE_KEY (32 bytes hex)');
let latest,
  pending,
  lastAttempt = 0;
if (remote) {
  try {
    latest = JSON.parse(readFileSync(store, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

async function update() {
  lastAttempt = Date.now();
  try {
    const data = await snapshot();
    latest = data;
    const sync = settings();
    if (sync) {
      data.sync = 'error';
      const body = JSON.stringify({
        updatedAt: data.updatedAt,
        services: data.services.map(({ auth, ...service }) => service.source === 'oauth-experiment'
          ? { id: service.id, name: service.name, observedAt: service.observedAt,
              source: service.source, cached: service.cached, metrics: service.metrics }
          : service),
      });
      const result = await fetch(sync.url, {
        method: 'PUT',
        redirect: 'error',
        headers: {
          Authorization: 'Bearer ' + sync.key,
          'Content-Type': 'application/json',
        },
        body,
        signal: AbortSignal.timeout(10000),
      });
      if (result.status === 204) data.sync = 'ok';
    }
  } catch {
    if (latest && Date.parse(latest.updatedAt) >= lastAttempt)
      latest.sync = 'error';
    else
      latest = {
        error: '取得できません。プロファイルの設定を確認してください。',
      };
  }
}

function refresh(force = false) {
  if (pending && force) return pending.then(() => refresh(true));
  if (!pending && (force || Date.now() - lastAttempt >= 10000))
    pending = update().finally(() => {
      pending = null;
    });
  return pending;
}

const server = createServer(async (req, res) => {
  const send = (code, body = '', type = 'text/plain') => {
    res.writeHead(code, {
      'Content-Type': type + '; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Content-Security-Policy':
        "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    });
    res.end(body);
  };
  if (req.headers.host !== host) return send(403);
  if (req.method === 'GET' && req.url === '/api/health')
    return send(
      200,
      JSON.stringify({ service: 'llmeter-dashboard', mode: remote ? 'receiver' : 'local' }),
      'application/json',
    );
  if (req.method === 'GET' && files.has(req.url))
    return send(200, ...files.get(req.url));
  if (
    !remote &&
    req.url === '/api/connect' &&
    req.method === 'POST' &&
    ['connect', 'reconnect'].includes(req.headers['x-llmeter']) &&
    req.headers.origin === 'http://' + host
  ) {
    try {
      const result = await connect(
        req.headers.provider,
        req.headers.profile,
        () => refresh(true),
        req.headers['x-llmeter'] === 'reconnect',
      );
      return send(200, JSON.stringify(result), 'application/json');
    } catch {
      return send(400);
    }
  }
  if (!remote && req.url === '/api/connect/status' && req.method === 'GET' &&
      req.headers['x-llmeter'] === 'status') {
    try {
      const status = req.headers.provider === 'claude'
        ? await claudeLoginStatus(req.headers.profile)
        : loginStatus(req.headers.profile);
      if (req.headers.provider === 'claude') refresh(true);
      return send(200, JSON.stringify({ status }), 'application/json');
    } catch {
      return send(400);
    }
  }
  if (!remote && req.url === '/api/claude-oauth' && req.method === 'POST' &&
      req.headers.origin === 'http://' + host &&
      ['enable', 'disable'].includes(req.headers['x-llmeter'])) {
    try {
      // Finish any earlier collection before setting the new configuration.
      // A new snapshot is published only after the toggle takes effect.
      if (pending) await pending;
      const enabled = setOAuthEnabled(req.headers['x-llmeter'] === 'enable');
      await refresh(true);
      return send(200, JSON.stringify({ enabled }), 'application/json');
    } catch { return send(400); }
  }
  if (req.url !== '/api/usage') return send(404);
  if (remote && req.method === 'PUT') {
    const token = Buffer.from(req.headers.authorization || '');
    const expected = Buffer.from('Bearer ' + key);
    if (token.length !== expected.length || !timingSafeEqual(token, expected))
      return send(401);
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const part of req) {
        body += part;
        if (body.length > 65536) return send(413);
      }
      const data = JSON.parse(body);
      if (
        !Number.isFinite(Date.parse(data.updatedAt)) ||
        !Array.isArray(data.services) ||
        !data.services.every(
          (s) =>
            ['claude', 'codex'].includes(s.id) &&
            typeof s.name === 'string' &&
            Array.isArray(s.metrics) &&
            s.metrics.every(
              (m) =>
                typeof m.label === 'string' &&
                Number.isFinite(m.remainingPercent) &&
                m.remainingPercent >= 0 &&
                m.remainingPercent <= 100,
            ),
        )
      )
        return send(400);
      if (latest && Date.parse(latest.updatedAt) > Date.parse(data.updatedAt))
        return send(409);
      writeFileSync(store + '.tmp', body, { mode: 0o600 });
      renameSync(store + '.tmp', store);
      latest = data;
      return send(204);
    } catch {
      return send(400);
    }
  }
  if (
    !remote &&
    req.method === 'POST' &&
    req.headers['x-llmeter'] === 'refresh'
  )
    await refresh();
  else if (req.method !== 'GET') return send(405);
  if (pending && !latest) await pending;
  send(200, JSON.stringify({ ...latest, remote }), 'application/json');
});
server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error('LLMeter: ' + host + ' は既に使用されています。');
    console.error('既存の LLMeter なら、起動し直す前にそのサーバーを停止してください。');
    console.error('使用中のプロセスを確認: lsof -nP -iTCP:' + port + ' -sTCP:LISTEN');
    console.error('別ポートで Web を試す場合: LLMETER_PORT=' + (port === 49329 ? 49330 : 49329) + ' node web/server.mjs' + (remote ? ' --receiver' : ''));
    console.error('同じアカウントの収集サーバーを複数同時に動かさないでください。');
    process.exitCode = 1;
    return;
  }
  throw error;
});
server.listen(port, '127.0.0.1', () => {
  console.log('LLMeter http://' + host);
  if (!remote) {
    refresh();
    setInterval(refresh, 300000);
  }
});
