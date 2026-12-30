import test from 'node:test';
import assert from 'node:assert/strict';
import { collectClaudeOAuthExperiment, normalizeUsage, readDefaultMacCredential, USAGE_URL, weeklyPace } from '../src/providers/claude-oauth-experiment.mjs';
import { runCli, parseArgs } from '../src/cli.mjs';

const now = () => new Date('2026-12-30T00:00:00Z');
const mockToken = 'sk-ant-oat-TEST-FAKE-NEVER-VALID';
const fixture = {
  five_hour: { utilization: 24.5, resets_at: '2026-12-30T04:00:00Z' },
  seven_day: { utilization: 25, resets_at: '2027-01-04T00:00:00Z' },
  seven_day_sonnet: null,
  seven_day_opus: { utilization: 10, resets_at: '2027-01-04T00:00:00Z' },
  seven_day_fable: { utilization: 30, resets_at: '2026-12-30T00:00:00Z' },
  unknown: { utilization: 17, resets_at: '2027-01-04T00:00:00Z' },
  credentials: mockToken,
};
const answer = (data, status = 200, headers = {'content-type':'application/json'}) =>
  new Response(JSON.stringify(data), {status, headers});
const token = () => ({token:mockToken});

test('normalizes only allowlisted, valid and unexpired windows, with real zero distinct from null', () => {
  const metrics = normalizeUsage(fixture, now());
  assert.deepEqual(metrics.map(m => m.id), ['five-hour','seven-day','seven-day-opus']);
  assert.equal(metrics[0].remainingPercent, 75.5);
  assert.equal(metrics[0].resetsAtIso, '2026-12-30T04:00:00.000Z');
  assert.equal(normalizeUsage({five_hour:{utilization:0,resets_at:'2026-12-30T04:00:00Z'}},now())[0].remainingPercent,100);
  for (const value of [null, '10', -1, 101, Infinity, NaN]) {
    assert.deepEqual(normalizeUsage({five_hour:{utilization:value,resets_at:'2026-12-30T04:00:00Z'}},now()),[]);
  }
  assert.deepEqual(normalizeUsage({five_hour:{utilization:10,resets_at:null}},now()),[]);
});

test('computes labeled weekly pace from observed percentage and time', () => {
  const pace = weeklyPace(normalizeUsage(fixture,now()),now());
  assert.deepEqual(pace,{estimated:true,elapsedPercent:28.57,projectedUsedPercent:87.5,remainingDays:5,dailyRemainingPercent:15});
  assert.equal(weeklyPace([],now()),null);
  assert.equal(weeklyPace([{id:'seven-day',resetsAt:now().getTime()/1000 + 7*86400,usedPercent:0,remainingPercent:100}],now()),null);
});

test('makes one HTTPS GET to fixed endpoint, does not expose token or raw fields', async () => {
  let calls = 0;
  const service = await collectClaudeOAuthExperiment({now,readCredential:token,fetchImpl:async (url,options) => {
    calls++;
    assert.equal(url,USAGE_URL);
    assert.equal(options.method,'GET');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.Authorization,`Bearer ${mockToken}`);
    assert.equal(options.headers['anthropic-beta'],'oauth-2025-04-20');
    assert.equal(options.cache,'no-store');
    return answer(fixture);
  }});
  assert.equal(calls,1);
  assert.equal(service.status,'connected');
  assert.equal(service.experimental,true);
  assert.equal(service.observedAt,now().toISOString());
  assert.equal(service.metrics.length,3);
  assert.equal(service.weeklyPace.projectedUsedPercent,87.5);
  assert.ok(!JSON.stringify(service).includes(mockToken));
  assert.ok(!Object.hasOwn(service,'credentials'));
});

test('fails closed on missing/expired credential and alternate profile', async () => {
  const fake = ({expiresAt=now().getTime()+60000,scopes=['user:profile']}={}) => () =>
    ({status:0,stdout:JSON.stringify({claudeAiOauth:{accessToken:mockToken,expiresAt,scopes,refreshToken:'DO NOT PRINT'}})});
  const common={platform:'darwin',environment:{},now,username:()=> 'tester'};
  const read = await readDefaultMacCredential({...common,runCommand:(command,args)=>{
    assert.equal(command,'/usr/bin/security');
    assert.deepEqual(args,['find-generic-password','-s','Claude Code-credentials','-a','tester','-w']);
    return fake()();
  }});
  assert.equal(read.token,mockToken);
  for (const options of [{platform:'linux'},{environment:{CLAUDE_CONFIG_DIR:'/another'}},{environment:{ANTHROPIC_API_KEY:'not-real'}}]) {
    assert.ok((await readDefaultMacCredential({...common,...options,runCommand:()=>assert.fail('must not read keychain')})).problem);
  }
  for (const opt of [{expiresAt:now().getTime()-1},{scopes:[]},{expiresAt:undefined,scopes:[]}]) {
    const result=await readDefaultMacCredential({...common,runCommand:fake(opt)});
    assert.ok(result.problem); assert.ok(!JSON.stringify(result).includes(mockToken));
  }
});

test('reports authentication, throttling, malformed and network failures without leaking raw text or retrying', async () => {
  for (const [status,expected] of [[401,'not_connected'],[403,'not_connected'],[429,'unavailable'],[500,'error']]) {
    let count=0;
    const response=await collectClaudeOAuthExperiment({now,readCredential:token,fetchImpl:async()=>{
      count++; return answer({detail:mockToken},status,{'content-type':'application/json','retry-after':'3600'});
    }});
    assert.equal(response.status,expected);
    if(status===429) assert.equal(response.retryAfterSeconds,3600);
    assert.equal(count,1);
    assert.deepEqual(response.metrics,[]);
    assert.ok(!JSON.stringify(response).includes(mockToken));
  }
  const denied = await collectClaudeOAuthExperiment({now,readCredential:()=>({problem:'認証なし'}),fetchImpl:()=>assert.fail('no network')});
  assert.equal(denied.status,'not_connected');
  for (const fetchImpl of [
    async()=>{throw new Error(mockToken);},
    async()=>new Response('not json',{headers:{'content-type':'application/json'}}),
    async()=>answer({five_hour:null}),
    async()=>answer({padding:'x'.repeat(150000)}),
  ]) {
    const result=await collectClaudeOAuthExperiment({now,readCredential:token,fetchImpl});
    assert.notEqual(result.status,'connected');
    assert.ok(!JSON.stringify(result).includes(mockToken));
  }
});

test('CLI experiment is explicit, one-shot, and separated from normal collection', async () => {
  assert.equal(parseArgs(['experiment','claude-oauth','--json']).command,'experiment-claude-oauth');
  assert.throws(()=>parseArgs(['experiment','claude-oauth','--watch','60']));
  const stdout={value:'',write(s){this.value+=s;}};
  const stderr={write(){assert.fail('unexpected stderr');}};
  const service=await collectClaudeOAuthExperiment({now,readCredential:token,fetchImpl:async()=>answer(fixture)});
  assert.equal(await runCli(['experiment','claude-oauth','--json'],{stdout,stderr,collect:()=>assert.fail('ordinary collectors must not run'),experimentClaude:async()=>service}),0);
  assert.deepEqual(JSON.parse(stdout.value).services,[service]);
  assert.ok(!stdout.value.includes(mockToken));
  assert.equal(await runCli(['experiment','claude-oauth','--json'],{stdout:{write(){}},stderr,experimentClaude:async()=>({id:'claude',status:'unavailable',metrics:[]})}),1);
});
