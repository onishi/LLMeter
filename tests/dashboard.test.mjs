import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { codex, metric, claudeAuth } from '../web/accounts.mjs';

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
    await assert.rejects(connect('codex', 'Typo', () => {}, true), /Existing profile/);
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

test('Claude auth status only trusts the isolated official subscription status', async () => {
  const home = '/isolated';
  const cases = [
    [null, { loggedIn: true, authMethod: 'claude.ai', configDirectory: home, email: 'private@example.test' }, 'connected'],
    [{ code: 1 }, { loggedIn: false, authMethod: 'none' }, 'required'],
    [{ code: 1 }, { message: 'network unavailable' }, 'unknown'],
    [{ code: 'ENOENT' }, {}, 'unknown'],
    [{ killed: true }, {}, 'unknown'],
    [null, { loggedIn: true, authMethod: 'api_key' }, 'unknown'],
    [null, { loggedIn: true, authMethod: 'claude.ai', configDirectory: '/normal' }, 'unknown'],
    [null, 'corrupt private data', 'unknown'],
  ];
  for (const [error, status, expected] of cases) {
    const auth = await claudeAuth(home, (exe, args, opts, cb) => {
      assert.equal(exe, 'claude');
      assert.deepEqual(args, ['auth', 'status', '--json']);
      assert.equal(opts.env.CLAUDE_CONFIG_DIR, home);
      assert.equal(opts.env.USER, userInfo().username);
      assert.deepEqual(Object.keys(opts.env).sort(), ['CLAUDE_CONFIG_DIR','HOME','PATH','USER']);
      assert.equal(opts.cwd, home);
      assert.equal(opts.env.ANTHROPIC_API_KEY, undefined);
      assert.equal(opts.env.ANTHROPIC_AUTH_TOKEN, undefined);
      cb(error, typeof status === 'string' ? status : JSON.stringify(status));
    });
    assert.equal(auth, expected);
  }
});

test('Claude reconnect rejects missing profile and preserves isolated configuration; stale cache stays invalidated', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'llmeter-claude-reconnect-test-'));
  t.after(() => rmSync(home, { recursive: true }));
  const code = `
    import assert from 'node:assert/strict';
    import { mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
    import { join } from 'node:path';
    import { spawnSync } from 'node:child_process';
    import { connect, claudeLoginStatus, snapshot } from './web/accounts.mjs';
    const root = join(process.env.HOME, '.config/llmeter/dashboard/claude');
    const dir = join(root, 'Personal');
    const bin = join(process.env.HOME, 'bin');
    mkdirSync(dir, { recursive: true }); mkdirSync(bin);
    process.env.PATH = bin + ':' + process.env.PATH;
    writeFileSync(join(bin, 'claude'), '#!' + process.execPath + '\\n' +
      'const fs=require("node:fs");const p=require("node:path");const home=process.env.CLAUDE_CONFIG_DIR;const v=fs.readFileSync(p.join(home,"status"),"utf8");const ok=v==="yes";console.log(JSON.stringify({loggedIn:ok,authMethod:ok?"claude.ai":"none",configDirectory:home,email:"private@example.test"}));process.exit(ok?0:1);', {mode:0o700});
    writeFileSync(join(dir, 'marker'), 'synthetic');
    const meter = join(dir, 'meter.json');
    const writeMeter = (date) => writeFileSync(meter, JSON.stringify({ observedAt: date, metrics: [{ label:'5時間', remainingPercent:80,resetsAt:null }] }));
    writeMeter(new Date(Date.now() - 10000).toISOString());
    writeFileSync(join(dir, 'status'), 'no');
    await assert.rejects(connect('claude', 'Typo', () => {}, true), /Existing profile/);
    await assert.rejects(claudeLoginStatus('Typo'), /Existing Claude profile/);
    assert.equal(await claudeLoginStatus('Personal'), 'required');
    assert.deepEqual((await snapshot()).services[0].metrics, []);
    const { command } = await connect('claude', 'Personal', () => {}, true);
    assert.ok(command.includes("CLAUDE_CONFIG_DIR='"+dir+"'"));
    assert.ok(command.includes('observe.mjs'));
    writeFileSync(join(dir, 'status'), 'yes');
    assert.equal(await claudeLoginStatus('Personal'), 'connected');
    assert.deepEqual((await snapshot()).services[0].metrics, []);
    assert.ok(Number(readFileSync(join(dir, 'reconnect-after'),'utf8')) > 0);
    const afterRestart = spawnSync(process.execPath, ['--input-type=module', '-e', 'import {snapshot} from "./web/accounts.mjs"; console.log(JSON.stringify(await snapshot()));'], { env: process.env, encoding:'utf8' });
    assert.equal(afterRestart.status, 0, afterRestart.stderr);
    assert.deepEqual(JSON.parse(afterRestart.stdout).services[0].metrics, []);
    writeMeter(new Date(Date.now() + 2000).toISOString());
    const data = await snapshot();
    assert.equal(data.services[0].metrics[0].remainingPercent, 80);
    assert.equal(JSON.stringify(data).includes('private@example.test'), false);
    assert.deepEqual(readdirSync(root), ['Personal']);
    assert.equal(readFileSync(join(dir,'marker'),'utf8'), 'synthetic');
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, HOME: home }, encoding:'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
});

test('Claude auth works with launchd-style sparse or incorrect parent environment', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'llmeter-claude-user-'));
  t.after(() => rmSync(home, { recursive: true }));
  const code = `
    import assert from 'node:assert/strict';
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { claudeAuth } from './web/accounts.mjs';
    const home = process.env.HOME;
    const bin = join(home,'bin');
    const profile = join(home,'synthetic-profile');
    mkdirSync(bin,{recursive:true}); mkdirSync(profile,{recursive:true});
    process.env.PATH = bin;
    // Fake the observed CLI's behavior: identity lookup fails if USER is absent/wrong.
    // No real CLI or credential files are involved.
    writeFileSync(join(bin,'claude'), '#!' + process.execPath + '\\n' +
      'const os=require("node:os");const ok=process.env.USER===os.userInfo().username&&!process.env.ANTHROPIC_API_KEY&&!process.env.CLAUDE_CODE_OAUTH_TOKEN;console.log(JSON.stringify({loggedIn:ok,authMethod:ok?"claude.ai":"none",configDirectory:process.env.CLAUDE_CONFIG_DIR}));process.exit(ok?0:1);', {mode:0o700});
    assert.equal(await claudeAuth(profile), 'connected');
  `;
  for (const env of [
    { HOME: home },
    { HOME: home, USER: 'synthetic-not-the-os-user', ANTHROPIC_API_KEY: 'synthetic-secret', CLAUDE_CODE_OAUTH_TOKEN: 'synthetic-secret' },
  ]) {
    const result = spawnSync(process.execPath, ['--input-type=module','-e',code], {env, encoding:'utf8'});
    assert.equal(result.status, 0, result.stderr);
  }
});
