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
