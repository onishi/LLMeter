import test from 'node:test';
import assert from 'node:assert/strict';
import { createClaudeOAuthCollector, MIN_INTERVAL_MS } from '../src/providers/claude-oauth.mjs';
import { dashboardOAuthService } from '../web/accounts.mjs';
import { parseArgs, runCli } from '../src/cli.mjs';

const start = Date.parse('2026-12-30T00:00:00Z');
const service = (observedAt = new Date(start).toISOString()) => ({
  id: 'claude', source: 'Claude OAuth usage (experimental)', status: 'connected', experimental: true,
  observedAt, metrics: [
    {id:'five-hour', label:'5時間の利用枠', remainingPercent:75.5, usedPercent:24.5, resetsAt:start/1000 + 180},
    {id:'seven-day', label:'7日間の利用枠', remainingPercent:0, usedPercent:100, resetsAt:start/1000 + 5*86400},
  ],
});
test('opt-in collector coalesces concurrent reads, preserves observation time, and omits reset windows', async () => {
  let t = start, calls = 0;
  const c = createClaudeOAuthCollector({now:()=>new Date(t),probe:async()=>{calls++;return service(new Date(t).toISOString());}});
  await Promise.all([c(),c(),c()]);
  assert.equal(calls,1);
  t += 181000;
  const cached = await c();
  assert.equal(calls,1);
  assert.equal(cached.cached,true);
  assert.equal(cached.observedAt,new Date(start).toISOString());
  assert.deepEqual(cached.metrics.map(m=>m.id),['seven-day']);
  assert.equal(cached.metrics[0].remainingPercent,0);
  t=start+MIN_INTERVAL_MS;
  await c();
  assert.equal(calls,2);
});
test('disabling invalidates observations without bypassing cooldown', async () => {
  let t=start, calls=0;
  const c=createClaudeOAuthCollector({now:()=>new Date(t),probe:async()=>{calls++;return service();}});
  await c();
  c.invalidate();
  assert.deepEqual((await c()).metrics,[]);
  assert.equal(calls,1);
  t+=MIN_INTERVAL_MS;
  await c();
  assert.equal(calls,2);
});
test('429 obeys Retry-After and does not present stale success', async () => {
  let t=start, calls=0;
  const c=createClaudeOAuthCollector({now:()=>new Date(t),probe:async()=>{
    calls++;
    return calls===1 ? service() : {id:'claude',status:'unavailable',metrics:[],retryAfterSeconds:3600,experimental:true};
  }});
  assert.equal((await c()).status,'connected');
  t+=MIN_INTERVAL_MS;
  assert.equal((await c()).status,'unavailable');
  t+=MIN_INTERVAL_MS;
  const value=await c();
  assert.equal(calls,2);
  assert.deepEqual(value.metrics,[]);
  assert.equal(value.retryAfterSeconds,3300);
  t+=3300000;
  await c();
  assert.equal(calls,3);
});
test('auth error stops subsequent background requests until restart', async () => {
  let t=start, calls=0;
  const c=createClaudeOAuthCollector({now:()=>new Date(t),probe:async()=>{calls++;return {id:'claude',status:'not_connected',metrics:[]};}});
  await c();
  t+=100000000;
  const blocked=await c();
  assert.equal(blocked.status,'not_connected');
  assert.equal(calls,1);
});
test('dashboard OAuth is a distinct default profile with only sanitized quota fields', () => {
  const result=dashboardOAuthService({...service(),token:'never-show-raw',cached:true,
    metrics:[...service().metrics,{id:'other',remainingPercent:99,resetsAt:start/1000+10}]},new Date(start));
  assert.deepEqual(result.metrics.map(m=>[m.label,m.remainingPercent]), [['5時間',76],['7日間',0]]);
  assert.equal(result.name,'Default OAuth (実験)');
  assert.equal(result.source,'oauth-experiment');
  assert.equal(result.cached,true);
  assert.equal(result.auth,'connected');
  assert.doesNotMatch(JSON.stringify(result),/never-show-raw/);
  assert.equal(dashboardOAuthService({status:'not_connected',metrics:service().metrics},new Date(start)).metrics.length,0);
});
test('normal CLI always defaults to status line; OAuth option is forwarded explicitly', async () => {
  assert.equal(parseArgs([]).claudeSource,undefined);
  assert.equal(parseArgs(['--claude-source=oauth','--watch','60']).claudeSource,'oauth');
  assert.throws(()=>parseArgs(['--claude-source','anything']));
  const calls=[];
  const streams={stdout:{write(){}},stderr:{write(){assert.fail('unexpected error');}}};
  for(const args of [['--json'],['--claude-source','oauth','--json'],['--claude-source','statusline','--json']])
    await runCli(args,{...streams,collect:async(options)=>{calls.push(options);return {version:1,services:[]};}});
  assert.deepEqual(calls,[undefined,{claudeSource:'oauth'},{claudeSource:'statusline'}]);
});
