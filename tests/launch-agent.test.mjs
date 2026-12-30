import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { get } from 'node:http';
import { once } from 'node:events';

test('launch agent contains absolute paths, escaped XML, no inherited credentials', () => {
  const result = spawnSync(process.execPath, ['mac/launch-agent.mjs'], {
    env: { HOME: '/tmp/test & fixture', PATH: '/opt/test&bin:relative:/usr/bin', OPENAI_API_KEY: 'not-to-be-saved' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /<key>Label<\/key><string>dev.llmeter.dashboard.server<\/string>/);
  assert.match(result.stdout, /<key>ProgramArguments<\/key><array><string>\/[^<]+<\/string><string>\/[^<]+\/web\/server\.mjs<\/string>/);
  assert.match(result.stdout, /\/opt\/test&amp;bin/);
  assert.match(result.stdout, /\/tmp\/test &amp; fixture/);
  assert.match(result.stdout, /<key>KeepAlive<\/key><true\/>/);
  assert.doesNotMatch(result.stdout, /relative|not-to-be-saved/);
});

test('a busy port fails cleanly without replacing the listener', { timeout: 10000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'llmeter-busy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reservation = createServer(socket => socket.end('occupied'));
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  t.after(() => new Promise(resolve => reservation.close(resolve)));
  const port = reservation.address().port;
  const child = spawn(process.execPath, ['web/server.mjs'], {
    env: { HOME: dir, CLAUDE_CONFIG_DIR: join(dir, 'fixture-profile'), LLMETER_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 1);
  assert.match(stderr, new RegExp('127\\.0\\.0\\.1:' + port));
  assert.ok(stderr.includes('LLMETER_PORT=' + (port === 49329 ? 49330 : 49329)));
  assert.doesNotMatch(stderr, /Unhandled 'error' event/);
  assert.equal(reservation.listening, true);
});

for (const remote of [false, true]) {
  test(`health endpoint identifies ${remote ? 'receiver' : 'local'} mode without profile data`, { timeout: 10000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'llmeter-health-'));
    const reservation = createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const port = reservation.address().port;
    await new Promise(resolve => reservation.close(resolve));
    const child = spawn(process.execPath, ['web/server.mjs', ...(remote ? ['--receiver'] : [])], {
      env: { HOME: dir, CLAUDE_CONFIG_DIR: join(dir, 'fixture-profile'), LLMETER_PORT: String(port), LLMETER_WRITE_KEY: '0'.repeat(64), LLMETER_FILE: join(dir, 'snapshot.json') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await once(child, 'exit');
      }
      rmSync(dir, { recursive: true, force: true });
    });
    await Promise.race([
      once(child.stdout, 'data'),
      once(child, 'exit').then(([code]) => { throw Error('dashboard exited: ' + code); }),
    ]);
    const url = `http://127.0.0.1:${port}/api/health`;
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { service: 'llmeter-dashboard', mode: remote ? 'receiver' : 'local' });
    const wrongHostStatus = await new Promise((resolve, reject) => {
      get(url, { headers: { Host: 'external.example' } }, response => {
        response.resume();
        resolve(response.statusCode);
      }).on('error', reject);
    });
    assert.equal(wrongHostStatus, 403);
    const origin = 'http://127.0.0.1:' + port;
    const toggle = (mode, requestOrigin = origin) => fetch(origin + '/api/claude-oauth', {
      method: 'POST', headers: { Origin: requestOrigin, 'X-LLMeter': mode },
    });
    assert.equal((await toggle('enable','https://untrusted.example')).status,404);
    if (remote) {
      assert.equal((await toggle('enable')).status,404);
    } else {
      let snapshot = await (await fetch(origin + '/api/usage')).json();
      assert.equal(snapshot.oauthEnabled,false);
      assert.equal(snapshot.services.some(s => s.source === 'oauth-experiment'),false);
      assert.equal((await toggle('enable')).status,200);
      snapshot = await (await fetch(origin + '/api/usage')).json();
      assert.equal(snapshot.oauthEnabled,true);
      const service = snapshot.services.find(s => s.source === 'oauth-experiment');
      // Fixture profile is refused on all OSes, no real credential is touched.
      assert.deepEqual(service.metrics, []);
      assert.equal(service.auth,'required');
      assert.deepEqual(JSON.parse(readFileSync(join(dir,'.config/llmeter/dashboard/claude-oauth.json'))), {enabled:true});
      assert.equal((await toggle('disable')).status,200);
      snapshot=await (await fetch(origin + '/api/usage')).json();
      assert.equal(snapshot.oauthEnabled,false);
      assert.equal(snapshot.services.some(s=>s.source==='oauth-experiment'),false);
    }
  });
}

test('install/status/uninstall lifecycle with fake launchctl and isolated HOME', { skip: process.platform !== 'darwin' || process.getuid?.() === 0 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'llmeter-agent-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const writeExecutable = (name, body) =>
    writeFileSync(join(bin, name), '#!/bin/bash\nset -eu\n' + body, { mode: 0o700 });
  writeExecutable('launchctl', `
case "$1" in
  print) test -f "$HOME/loaded" ;;
  bootstrap) test -f "$3"; touch "$HOME/loaded" ;;
  bootout) rm "$HOME/loaded" ;;
  *) exit 1 ;;
esac
`);
  writeExecutable('node', `
if [ "$1" = "--input-type=module" ]; then
  # Refuse or allow the synthetic port probe without accessing the live port.
  exit "\${FIXTURE_PORT_BUSY:-0}"
fi
exec "$REAL_NODE" "$@"
`);
  writeExecutable('curl', 'echo \'{"service":"llmeter-dashboard","mode":"local"}\'');
  const env = { HOME: dir, PATH: bin + ':/usr/bin:/bin:/usr/sbin:/sbin', REAL_NODE: process.execPath };
  const invoke = (action, extra = {}) => spawnSync('/bin/bash', ['mac/launch-agent.sh', action], { env: { ...env, ...extra }, encoding: 'utf8' });
  const plist = join(dir, 'Library/LaunchAgents/dev.llmeter.dashboard.server.plist');
  assert.equal(invoke('install', { FIXTURE_PORT_BUSY: '1' }).status, 1);
  assert.equal(existsSync(plist), false);
  const installed = invoke('install');
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(existsSync(plist), true);
  assert.equal(existsSync(join(dir, 'loaded')), true);
  assert.equal(invoke('install').status, 1);
  assert.equal(invoke('status').status, 0);
  assert.equal(invoke('uninstall').status, 0);
  assert.equal(existsSync(plist), false);
  assert.equal(existsSync(join(dir, 'loaded')), false);
  assert.equal(invoke('status').status, 1);
});
