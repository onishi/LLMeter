import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { codex, metric } from '../web/accounts.mjs';

test('dashboard rejects expired and unknown quota values', () => {
  assert.equal(metric('x', 20, 1), null);
  assert.equal(metric('x', null), null);
  assert.equal(metric('x', 101), null);
  assert.equal(metric('x', 0).remainingPercent, 100);
});

test('only Claude quota fields are persisted', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'meter-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const input = JSON.stringify({
    prompt: 'private',
    rate_limits: { five_hour: { used_percentage: 17 } },
  });
  const result = spawnSync(process.execPath, ['web/observe.mjs', dir], {
    input,
  });
  assert.equal(result.status, 0);
  const data = JSON.parse(readFileSync(join(dir, 'meter.json')));
  assert.deepEqual(Object.keys(data), ['observedAt', 'metrics']);
  assert.deepEqual(data.metrics, [
    { label: '5時間', remainingPercent: 83, resetsAt: null },
  ]);
});

test('managed OAuth waits for matching completion in a dedicated Codex home', async () => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill() {},
  });
  const emit = (obj) => child.stdout.write(JSON.stringify(obj) + '\n');
  const calls = [];
  child.stdin.on('data', (line) => calls.push(JSON.parse(line)));
  let url;
  const result = codex(
    '/isolated',
    (value) => (url = value),
    (_, args, opts) => {
      assert.equal(opts.env.CODEX_HOME, '/isolated');
      assert.equal(opts.env.OPENAI_API_KEY, undefined);
      return child;
    },
  );
  emit({ id: 1, result: {} });
  assert.deepEqual(calls.at(-1), {
    id: 2,
    method: 'account/login/start',
    params: { type: 'chatgpt' },
  });
  emit({
    id: 2,
    result: { loginId: 'a', authUrl: 'https://auth.openai.com/test' },
  });
  assert.equal(url, 'https://auth.openai.com/test');
  emit({
    method: 'account/login/completed',
    params: { loginId: 'b', success: false },
  });
  emit({
    method: 'account/login/completed',
    params: { loginId: 'a', success: true },
  });
  assert.equal(await result, true);
});

function fakeCodex(respond) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), kill() {},
  });
  const calls = [];
  child.stdin.on('data', (line) => {
    const msg = JSON.parse(line);
    calls.push(msg);
    queueMicrotask(() => respond(msg, (obj) => child.stdout.write(JSON.stringify(obj) + '\n')));
  });
  return { launch: () => child, calls };
}

test('account/read distinguishes explicit missing auth from unverified quota failure', async () => {
  for (const [accountResponse, expected, rateRequest] of [
    [{ result: { account: null, requiresOpenaiAuth: true } }, 'required', false],
    [{ error: { message: 'secret failure' } }, 'unknown', true],
    [{ result: { account: { type: 'chatgpt', email: 'private@example.test' }, requiresOpenaiAuth: true } }, 'connected', true],
    [{ result: { account: null, requiresOpenaiAuth: false } }, 'unknown', true],
  ]) {
    const fake = fakeCodex((msg, emit) => {
      if (msg.id === 1) emit({ id: 1, result: {} });
      if (msg.id === 4) emit({ id: 4, ...accountResponse });
      if (msg.id === 3) emit({ id: 3, error: { message: 'private raw error' } });
    });
    const result = await codex('/isolated', null, fake.launch);
    assert.equal(result.auth, expected);
    assert.equal(result.quota, undefined);
    assert.equal(fake.calls.some((c) => c.id === 3), rateRequest);
    assert.equal(JSON.stringify(result).includes('private'), false);
  }
});

test('OAuth failure and deadline are safe to report without raw details', async () => {
  for (const timeout of [false, true]) {
    const fake = fakeCodex((msg, emit) => {
      if (msg.id === 1) emit({ id: 1, result: {} });
      if (msg.id === 2) {
        emit({ id: 2, result: { loginId: 'a', authUrl: 'https://auth.openai.com/test' } });
        if (!timeout) emit({ method: 'account/login/completed', params: { loginId: 'a', success: false, error: 'private raw error' } });
      }
    });
    await assert.rejects(codex('/isolated', () => {}, fake.launch, 30), (error) => {
      assert.equal(error.reason, timeout ? 'timeout' : 'failed');
      assert.equal(error.message, 'Codex unavailable');
      return true;
    });
  }
});

test('existing profile reconnect preserves isolated profile and exposes terminal status', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'llmeter-reconnect-test-'));
  t.after(() => rmSync(home, { recursive: true }));
  const code = `
    import assert from 'node:assert/strict';
    import { mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
    import { join } from 'node:path';
    import { connect, loginStatus } from './web/accounts.mjs';
    const root = join(process.env.HOME, '.config/llmeter/dashboard/codex');
    const profile = join(root, 'Personal');
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, 'marker'), 'synthetic marker');
    await assert.rejects(connect('codex', 'Typo', () => {}, true), /Existing Codex profile/);
    for (const expected of ['success', 'failed', 'timeout']) {
      let settle;
      const login = (dir, onLogin) => {
        assert.equal(dir, profile);
        onLogin('https://auth.openai.com/test');
        return new Promise((resolve, reject) => {
          settle = () => expected === 'success' ? resolve(true) : reject(Object.assign(Error('sensitive'), { reason: expected }));
        });
      };
      let refreshed;
      const refresh = new Promise((resolve) => { refreshed = resolve; });
      assert.deepEqual(await connect('codex', 'Personal', refreshed, true, login), { url: 'https://auth.openai.com/test' });
      assert.equal(loginStatus('Personal'), 'pending');
      settle();
      await refresh;
      assert.equal(loginStatus('Personal'), expected);
      assert.deepEqual(readdirSync(root), ['Personal']);
      assert.equal(readFileSync(join(profile, 'marker'), 'utf8'), 'synthetic marker');
    }
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, HOME: home }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
});
