'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { PRICING_VERSION, resolveModelPricing, computeStepCost, getPricingCatalog } = require('../pricing');
const { scanBrainDirs, aggregateConversations } = require('../parser');
const { WEEK_MS, parseResetDurationMs, resolveWeeklyWindow, computeWeeklyQuotaInference,
  parseAgyUsagePanel, applyCalibration } = require('../quota');

const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pricing-'));
process.env.AGY_TOKEN_METRICS_PRICING_FILE = path.join(isolatedRoot, 'missing.json');
test.after(() => fs.rmSync(isolatedRoot, {recursive: true, force: true}));

const nov = Date.parse('2026-11-24T10:00:00Z'), dec = Date.parse('2026-12-02T10:00:00Z');
const hour = 3_600_000;
function close(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≠ ${expected}`);
}

test('public reference catalog prices each token component independently', () => {
  assert.equal(PRICING_VERSION, 3);
  assert.equal(getPricingCatalog().length, 9);
  const cases = [
    ['Gemini-2.5-Pro', 'gemini', 1.25, .31, 10],
    ['gemini-2.5-flash', 'gemini', .3, .075, 2.5],
    ['gemini-custom', 'gemini', 1.25, .125, 10],
    ['claude-opus', 'claude_gpt', 15, 1.5, 75],
    ['claude-sonnet-4', 'claude_gpt', 3, .3, 15],
    ['claude-haiku', 'claude_gpt', .8, .08, 4],
    ['o3', 'claude_gpt', 2.5, .25, 10],
  ];
  for (const [model, pool, input, cache, output] of cases) {
    const cost = computeStepCost(model, 2e6, 3e6, 4e6);
    assert.deepEqual([cost.pool, cost.inputCostUsd, cost.cacheCostUsd, cost.outputCostUsd],
      [pool, 2 * input, 3 * cache, 4 * output]);
    close(cost.totalCostUsd, 2 * input + 3 * cache + 4 * output);
  }
});

test('family aliases and unknown models use labeled estimates and keep the scan running', t => {
  for (const model of ['SONNET-custom', 'vendor/opus-next', 'Haiku-next', 'vendor/GPT-new']) {
    assert.deepEqual(resolveModelPricing(model), {
      pool: 'claude_gpt', contextLimitTokens: 200_000, inputPerM: 3, cacheReadPerM: 0.3,
      outputPerM: 15, tierLabel: 'Claude/GPT 默认估算',
    });
  }
  const unknown = 'deepseek-new';
  assert.deepEqual(resolveModelPricing(unknown), {
    pool: 'gemini', contextLimitTokens: 1_000_000, inputPerM: 2, cacheReadPerM: 0.1,
    outputPerM: 10, tierLabel: '未知模型估算',
  });
  const root = temp(t);
  writeLog(root, 'mixed', [planner(1, nov, [1e6, 1e6, 1e6], unknown), planner(2, nov, [0, 0, 1], 'o3-pro')]);
  const { byModel, totals } = aggregateConversations(scanBrainDirs([{runtimeSource: 'ide', path: root}]));
  assert.equal(totals.stepCount, 2);
  assert.equal(byModel[0].tierLabel, '未知模型估算');
  close(byModel[0].sumTotalCostUsd, 12.1);
});

function temp(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'agy-metrics-test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return root;
}
function planner(index,time,tokens,model='gemini-2.5-pro') {
  return {type:'PLANNER_RESPONSE',status:'DONE',step_index:index,model,created_at:new Date(time).toISOString(),
    input_tokens:tokens[0],cache_read_tokens:tokens[1],output_tokens:tokens[2],tool_calls:[]};
}
function writeLog(dir,id,lines,tail='') {
  const dest=path.join(dir,id,'.system_generated','logs');
  fs.mkdirSync(dest,{recursive:true});
  const file=path.join(dest,'transcript.jsonl');
  fs.writeFileSync(file,lines.map(r=>JSON.stringify(r)).join('\n')+'\n'+tail);
  return file;
}
function setup(t) {
  const root=temp(t);
  const dirs=['ide','cli'].map(runtimeSource=>({runtimeSource,path:path.join(root,runtimeSource)}));
  const head={type:'USER_INPUT',source:'USER_EXPLICIT',step_index:0,created_at:new Date(nov-hour).toISOString(),
    content:'<USER_REQUEST>\nSample title\n</USER_REQUEST>'};
  const full=planner(2,nov,[100,900,5]);
  const next=planner(4,nov+hour,['50',150,10]);
  const file=writeLog(dirs[0].path,'shared',[head,{...full,output_tokens:undefined},
    {...full,status:'RUNNING',step_index:9},{...full,type:'GENERIC',step_index:10}]);
  writeLog(dirs[1].path,'shared',[next,full], '{"type":');
  writeLog(dirs[1].path,'worker',[{...head,type:'SYSTEM_MESSAGE',source:'SYSTEM',content:'content=Worker'},
    planner(1,dec,[1e6,2e6,3e6],'claude-sonnet-4')]);
  return {dirs,file,cache:new Map()};
}
test('incremental dual-source scan merges complete records, retains continuations and ignores partial JSON',t=>{
  const {dirs,file,cache}=setup(t);
  const convs=scanBrainDirs(dirs,cache), c=convs.find(c=>c.convId==='shared');
  assert.deepEqual([...cache.keys()].sort(),['cli:shared','cli:worker','ide:shared']);
  assert.equal(convs.length,2);
  assert.equal(c.title,'Sample title');
  assert.equal(c.isSubagent,false);
  assert.equal(c.runtimeSource,'ide');
  assert.equal(c.updatedAtMs,Math.max(...[cache.get('ide:shared'),cache.get('cli:shared')].map(e=>e.mtime)));
  assert.deepEqual(c.steps.map(s=>[s.stepIndex,s.contextTokens,s.contextDeltaTokens,s.toolCallCount]),[[2,1000,1000,0],[4,200,-800,0]]);
  assert.deepEqual([c.latestContextTokens,c.peakContextTokens,c.avgContextTokens,c.latestCacheHitRatio],[200,1000,600,.75]);
  close(c.peakContextUsageRatio,.001);
  close(c.latestContextUsageRatio,.0002);
  assert.deepEqual([c.sumInputTokens,c.sumCacheReadTokens,c.sumOutputTokens,c.sumPromptTokens,c.sumTotalTokens],[150,1050,15,1200,1215]);
  close(c.cacheHitRatio,1050/1200);
  close(c.sumInputCostUsd,.0001875); close(c.sumCacheCostUsd,.0003255); close(c.sumOutputCostUsd,.00015);
  close(c.sumTotalCostUsd,.000663);
  const again=scanBrainDirs(dirs,cache);
  assert.ok(again.every((c,i)=>c===convs[i]));
  fs.appendFileSync(file,JSON.stringify(planner(11,nov+hour,[null,undefined,2]))+'\n');
  const changed=scanBrainDirs(dirs,cache).find(c=>c.convId==='shared');
  assert.equal(changed.stepCount,3);assert.equal(changed.latestContextTokens,0);
  fs.unlinkSync(file);
  const remaining=scanBrainDirs(dirs,cache).find(c=>c.convId==='shared');
  assert.equal(remaining.runtimeSource,'cli');assert.equal(remaining.stepCount,2);
  assert.equal(cache.has('ide:shared'),false);
});
test('scope, model and local-day aggregates retain all three token and USD components',t=>{
  const {dirs}=setup(t), convs=scanBrainDirs(dirs), all=aggregateConversations(convs,true,dec);
  const main=aggregateConversations(convs,false,nov);
  assert.deepEqual([all.totals.mainConvCount,all.totals.subagentConvCount,all.totals.cliConvCount],[1,1,1]);
  assert.equal(all.totals.maxPeakContextTokens,3e6);assert.equal(all.totals.activeContextTokens,200);
  assert.equal(main.totals.stepCount,2);assert.equal(all.totals.stepCount,3);
  assert.equal(all.byModel[0].pool,'claude_gpt');assert.match(all.byModel[1].tierLabel,/估算/);
  assert.equal(main.byModel[0].tierLabel,'参考估算价');
  assert.equal(all.byDay.length,2);assert.ok(all.byDay[0].date>all.byDay[1].date);
  assert.equal(all.byDay[1].convCount,1);
  for(const group of [main.totals,all.byDay[1],all.byModel[1]]){
    assert.deepEqual([group.sumCacheReadTokens,group.sumInputTokens,group.sumOutputTokens],[1050,150,15]);
    close(group.sumTotalCostUsd,.000663);close(group.sumInputCostUsd,.0001875);
    close(group.sumCacheCostUsd,.0003255);close(group.sumOutputCostUsd,.00015);
  }
});

test('reset durations validate the full string and seven-day upper bound',()=>{
  for(const [text,hours] of [['120h 00m',120],['120h00m',120],['12h',12],['45m',.75],
    ['3d 14h',86],[' 3D 14H 20M ',86+1/3],['5d',120],['86.5',86.5],['Refreshes in 120h 00m',120],['7d',168]]){
    assert.equal(parseResetDurationMs(text),Math.round(hours*hour));
  }
  for(const text of ['','0','0m','-1h','169h','7d 1m','12hm','1h garbage','1m 2m']){
    assert.equal(parseResetDurationMs(text),null);
  }
});
test('anchored windows cover now even on a reset boundary or multiple weeks away',()=>{
  for(const t of [nov-WEEK_MS*3-1,nov-1,nov,nov+1,nov+WEEK_MS,nov+5*WEEK_MS]){
    const w=resolveWeeklyWindow(t,nov);
    assert.ok(w.weekStartMs<=t&&t<w.weekEndMs);assert.equal(w.weekEndMs-w.weekStartMs,WEEK_MS);
    assert.equal((w.weekEndMs-nov)/WEEK_MS,Math.round((w.weekEndMs-nov)/WEEK_MS));
    assert.equal(w.remainingResetMs,w.weekEndMs-t);
  }
  assert.equal(resolveWeeklyWindow(nov,nov).remainingResetMs,WEEK_MS);
  assert.deepEqual(resolveWeeklyWindow(nov,null),{mode:'uncalibrated_7d',weekStartMs:nov-WEEK_MS,weekEndMs:nov,remainingResetMs:null});
});
function spend(time,model,input){
  const step=computeStepCost(model,input,0,0,time);
  return {...step,startMs:time,inputTokens:input,cacheReadTokens:0,outputTokens:0,totalTokens:input};
}
test('quota uses all sources, prices the anchor once and carries a measured limit at reset',()=>{
  const reset=nov+24*hour, gem='gemini-2.5-pro';
  const convs=[{runtimeSource:'ide',isSubagent:false,steps:[
    spend(reset-WEEK_MS-1,gem,1e6),spend(reset-WEEK_MS,gem,1e6),spend(nov+hour,gem,1e6),
    spend(reset,gem,2e6),spend(nov,'gpt-oss',1e6)]},
    {runtimeSource:'cli',isSubagent:true,steps:[spend(nov,gem,1.5e6)]}];
  const state=applyCalibration({pools:{}},'gemini',{remainingPct:60,resetInput:'24h'},convs,nov);
  const q=computeWeeklyQuotaInference(convs,state,nov+hour);
  assert.equal(q.gemini.status,'calibrated_current_week');
  close(q.gemini.anchorCostUsd,3.125);close(q.gemini.inferredWeeklyLimitUsd,7.8125);
  close(q.gemini.currentWeek.totalCostUsd,4.375);close(q.gemini.estimatedRemainingUsd,3.4375);
  close(q.gemini.estimatedUsedPctNow,56);close(q.gemini.estimatedRemainingPctNow,44);
  assert.equal(q.claude_gpt.status,'uncalibrated');close(q.claude_gpt.currentWeek.totalCostUsd,2.5);
  assert.equal(q.claude_gpt.inferredWeeklyLimitUsd,null);
  const carried=computeWeeklyQuotaInference(convs,state,reset).gemini;
  assert.equal(carried.status,'carried_from_previous_week');
  assert.equal(carried.currentWeek.stepCount,1);close(carried.estimatedRemainingUsd,5.3125);
  assert.match(carried.formulaText,/\$3.13 ÷ 40%/);
  const updated=applyCalibration(state,'gemini',{usedPct:50,resetInput:''},convs,nov+hour);
  close(updated.pools.gemini.lastInferredWeeklyLimitUsd,8.75);
  assert.equal(updated.pools.gemini.resetAnchorMs,reset);
  assert.equal(applyCalibration(updated,'gemini',{usedPct:50,clearResetAnchor:true},convs,nov+hour).pools.gemini.resetAnchorMs,null);
});
test('old dollar estimates expire while an in-week percentage reprices immediately before CLI sync', () => {
  const convs = [{steps: [spend(nov-hour, 'gemini-2.5-pro', 4e6),
    spend(nov, 'gemini-2.5-flash', 1e6), spend(nov+hour, 'gemini-2.5-pro', 1e6)]}];
  const legacy = {recordedAtMs: nov, resetAnchorMs: nov+2*hour, usedPct: 5,
    lastAnchorUsedPct: 5, lastAnchorCostUsd: 11, lastInferredWeeklyLimitUsd: 220};
  for (const version of [{}, {pricingVersion: 1}]) {
    const cal = {...legacy, ...version}, state = {pools: {gemini: cal}};
    const q = computeWeeklyQuotaInference(convs, state, nov+hour).gemini;
    assert.equal(q.status, 'calibrated_current_week');
    close(q.anchorCostUsd, 5.3); close(q.inferredWeeklyLimitUsd, 106); close(q.estimatedRemainingUsd, 99.45);
    assert.equal(computeWeeklyQuotaInference(convs, state, cal.resetAnchorMs).gemini.inferredWeeklyLimitUsd, null);
    const full = {pools: {gemini: {...cal, usedPct: 0}}};
    assert.equal(computeWeeklyQuotaInference(convs, full, nov).gemini.status, 'quota_full');
    // A full or empty first read must not stamp the legacy dollar amount as the current version.
    for (const usedPct of [0, 5]) {
      const synced = applyCalibration(state, 'gemini', {usedPct}, [], nov);
      assert.equal(synced.pools.gemini.pricingVersion, PRICING_VERSION);
      assert.equal(synced.pools.gemini.lastInferredWeeklyLimitUsd, undefined);
      assert.equal(computeWeeklyQuotaInference([], synced, nov).gemini.inferredWeeklyLimitUsd, null);
    }
    const updated = applyCalibration(state, 'gemini', {usedPct: 5}, convs, nov);
    close(updated.pools.gemini.lastInferredWeeklyLimitUsd, 106);
    close(computeWeeklyQuotaInference(convs, updated, cal.resetAnchorMs).gemini.inferredWeeklyLimitUsd, 106);
  }
});

test('zero spend, unused quota and invalid calibrations never imply a fixed budget',()=>{
  for(const [pct,status] of [[0,'quota_full'],[30,'zero_spend_in_window']]){
    const state=applyCalibration({pools:{}},'gemini',{usedPct:pct,resetInputRaw:'12h'},[],nov);
    const q=computeWeeklyQuotaInference([],state,nov).gemini;
    assert.equal(q.status,status);assert.equal(q.inferredWeeklyLimitUsd,null);
  }
  for(const input of [{},{usedPct:101},{usedPct:-1},{usedPct:20,resetInput:'8d'}]){
    assert.throws(()=>applyCalibration({pools:{}},'gemini',input,[],nov));
  }
});
test('/usage reads weekly percentages and the corresponding countdown in each pool',()=>{
  const panel='\x1b[1mGEMINI MODELS\x1b[0m\r\nWeekly Limit Remaining [████░░] 80%\nRefreshes in 120h 00m\nFive Hour Limit Remaining 99%\nRefreshes in 4h\nCLAUDE AND GPT MODELS\nWeekly Limit Remaining 100%\nRefreshes in 3d 14h\n';
  const data=parseAgyUsagePanel(panel);
  assert.deepEqual(data.gemini,{remainingPct:80,usedPct:20,resetInputRaw:'120h 00m',resetDurationMs:120*hour,fiveHourRemainingPct:99,fiveHourResetRaw:'4h'});
  assert.equal(data.claude_gpt.usedPct,0);assert.equal(data.claude_gpt.resetDurationMs,86*hour);
  const partial=parseAgyUsagePanel('GEMINI MODELS\nWeekly Limit Remaining 61%\nFive Hour Limit Remaining 11%\nRefreshes in 2h');
  assert.equal(partial.gemini.resetDurationMs,null);assert.equal(partial.claude_gpt,undefined);
  const reversed=parseAgyUsagePanel('GEMINI MODELS\nFive Hour Limit Remaining 3%\nRefreshes in 2h\nWeekly Limit Remaining [32/100] 32%');
  assert.equal(reversed.gemini.remainingPct,32);assert.equal(reversed.gemini.resetDurationMs,null);
  assert.deepEqual(parseAgyUsagePanel('Please sign in'),{});
});

const conptyPanel = `Account: user@example.comGEMINI MODELS
  Models within this group: Gemini 2.5 Pro, Gemini 2.5 Flash
  Weekly Limit Remaining
    [████████████████████████████████████████████████░░] 80.00%Refreshes in 120h 00m  Five Hour Limit Remaining[████████████████████████████████████████████░░░░░░] 50.00%Refreshes in 4h 30mCLAUDE AND GPT MODELS
  Models within this group: Claude Sonnet 4, GPT-4  Weekly Limit Remaining[██████████████████████████████████████████████████] 100.00%Quota available  Five Hour Limit Remaining[██████████████████████████████████████████████████] 100.00%Quota available`;

test('joined ConPTY headings, weekly and five-hour readings, and the 48-hour reset window', () => {
  const data = parseAgyUsagePanel(conptyPanel);
  assert.deepEqual(data.gemini, { remainingPct: 80, usedPct: 20, resetInputRaw: '120h 00m',
    resetDurationMs: 120 * hour, fiveHourRemainingPct: 50, fiveHourResetRaw: '4h 30m' });
  assert.deepEqual(data.claude_gpt, { remainingPct: 100, usedPct: 0, resetInputRaw: '',
    resetDurationMs: null, fiveHourRemainingPct: 100, fiveHourResetRaw: '' });
  const start = nov - 48 * hour;
  const convs = [{ steps: [spend(start - 1, 'gemini-2.5-pro', 100e6), spend(start, 'gemini-2.5-pro', 2e6)] }];
  const state = applyCalibration({ pools: {} }, 'gemini', data.gemini, convs, nov);
  const q = computeWeeklyQuotaInference(convs, state, nov).gemini;
  assert.equal(q.window.weekStartMs, start);
  close(q.currentWeek.totalCostUsd, 2.5);
  close(q.inferredWeeklyLimitUsd, 2.5 / .2);
});

test('full quota discards the old reset anchor, preserves measured history and counts only new spend', () => {
  const convs = [{ steps: [spend(nov-hour, 'claude-sonnet', 5e6), spend(nov+hour, 'claude-sonnet', 1e6)] }];
  const base = applyCalibration({pools:{}}, 'claude_gpt', {usedPct:50,resetInputRaw:'6h'}, convs, nov-hour);
  const reading = parseAgyUsagePanel(conptyPanel).claude_gpt;
  const next = applyCalibration(base, 'claude_gpt', reading, convs, nov);
  const cal = next.pools.claude_gpt;
  assert.equal(cal.resetAnchorMs, null);
  assert.equal(cal.resetInputRaw, '');
  for (const key of ['lastInferredWeeklyLimitUsd','lastAnchorCostUsd','lastAnchorUsedPct','lastCalibratedAtMs']) {
    assert.equal(cal[key], base.pools.claude_gpt[key]);
  }
  const q = computeWeeklyQuotaInference(convs, next, nov).claude_gpt;
  assert.deepEqual(q.window, {mode:'quota_full',weekStartMs:nov,weekEndMs:nov+WEEK_MS,remainingResetMs:null});
  assert.equal(q.status, 'quota_full_with_history');
  assert.equal(q.currentWeek.totalCostUsd, 0); assert.equal(q.currentWeek.stepCount, 0);
  close(q.inferredWeeklyLimitUsd, 30); close(q.estimatedRemainingUsd, 30);
  const later = computeWeeklyQuotaInference(convs, next, nov+hour).claude_gpt;
  close(later.estimatedUsedPctNow, 3/30*100); close(later.estimatedRemainingUsd, 27);
  assert.equal(resolveWeeklyWindow(nov+WEEK_MS, cal).mode, 'uncalibrated_7d');
  const withReset = applyCalibration(next, 'claude_gpt', {...reading,resetInputRaw:'7d'}, convs, nov);
  assert.equal(withReset.pools.claude_gpt.resetAnchorMs, nov+WEEK_MS);
});

function loadExtension(modules, globals = {}) {
  const filename = require.resolve('../extension'), realRequire = createRequire(filename);
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module: mod, require: id => modules[id] ?? realRequire(id), __dirname: path.dirname(filename),
    process, setInterval, clearInterval, setTimeout, clearTimeout, ...globals,
  });
  return mod.exports;
}

function cliFixture(t, { installed = false, executable = 'agy' } = {}) {
  const home = temp(t);
  const binary = path.join(home, '.gemini', 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy');
  if (installed) {
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, '');
  }
  const writes = [];
  let spawned, emitData, exited, kills = 0;
  const pty = { spawn(file) {
    spawned = file;
    return {
      onData(fn) { emitData = fn; }, onExit(fn) { exited = fn; },
      write(text) { writes.push(text); }, kill() { kills++; exited(); },
    };
  } };
  const ext = loadExtension({
    vscode: { env: { appRoot: home } }, 'node:os': { homedir: () => home },
    [path.join(home, 'node_modules', 'node-pty')]: pty,
  });
  const result = ext.readCliUsage(executable);
  return { result, writes, emitData, spawned, binary, kills: () => kills };
}

const setupMessage = 'AGY CLI 尚未完成登录或首次使用确认，请在终端完成确认后点击「主动校准配额」。';
const ready = '\x1b[32mGemini 2.5 Pro · high\x1b[0m';

test('CLI login, privacy and trust screens take precedence over prompt and candidate; no writes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const screen of ['Currently not signed in', 'Select login method', 'Help improve Antigravity',
    'Privacy policy', 'Trust this workspace', 'Trust the folder', 'Usage statistics collection', 'Usage data collection']) {
    const cli = cliFixture(t);
    cli.emitData(ready + '\n> /usage\n');
    cli.emitData(screen.slice(0, 4));
    cli.emitData('\x1b[1m' + screen.slice(4) + '\x1b[0m');
    assert.equal(cli.kills(), 1);
    cli.emitData(ready);
    t.mock.timers.tick(10_000);
    assert.deepEqual(cli.writes, []);
    await assert.rejects(cli.result, { message: setupMessage });
  }
});

test('CLI waits for a fresh candidate, submits once and reads both pools after Enter', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cli = cliFixture(t, { installed: true });
  assert.equal(cli.spawned, cli.binary);
  cli.emitData('> /usage\n');
  t.mock.timers.tick(1200);
  assert.deepEqual(cli.writes, []);
  cli.emitData(ready);
  t.mock.timers.tick(200);
  assert.deepEqual(cli.writes, ['/usage']);
  cli.emitData(ready);
  t.mock.timers.tick(200);
  assert.deepEqual(cli.writes, ['/usage']);
  cli.emitData('> /us');
  t.mock.timers.tick(200);
  assert.deepEqual(cli.writes, ['/usage']);
  cli.emitData('age\n');
  t.mock.timers.tick(200);
  cli.emitData('> /usage\nGEMINI MODELS\nWeekly Limit Remaining 80%\n');
  t.mock.timers.tick(200);
  assert.equal(cli.kills(), 0);
  cli.emitData('CLAUDE AND GPT MODELS\nWeekly Limit Remaining 75%\n');
  t.mock.timers.tick(200);
  const data = await cli.result;
  assert.deepEqual(cli.writes, ['/usage', '\r']);
  assert.equal(data.gemini.usedPct, 20);
  assert.equal(data.claude_gpt.usedPct, 25);
  assert.equal(cli.kills(), 1);
});

test('CLI honors a custom path, aborts before Enter on a subsequent consent screen, and times out silently on idle', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const custom = path.join(os.tmpdir(), 'custom-agy');
  const cli = cliFixture(t, { installed: true, executable: custom });
  assert.equal(cli.spawned, custom);
  cli.emitData(ready);
  t.mock.timers.tick(200);
  cli.emitData('> /usage\nTrust the workspace?');
  await assert.rejects(cli.result, { message: setupMessage });
  assert.deepEqual(cli.writes, ['/usage']);
  const idle = cliFixture(t);
  assert.equal(idle.spawned, 'agy');
  t.mock.timers.tick(10_000);
  await assert.rejects(idle.result, /未读取到两个池/);
  assert.deepEqual(idle.writes, []);
  assert.equal(idle.kills(), 1);
});

test('CLI working directory prefers the first existing trusted directory, then the workspace, then home', t => {
  const home = temp(t), workspace = temp(t), trusted = temp(t), settingsDir = path.join(home,'.gemini','antigravity-cli');
  const folders = [{ uri: { fsPath: workspace } }];
  const ext = loadExtension({ vscode: { workspace: { workspaceFolders: folders } }, 'node:os': { homedir: () => home } });
  assert.equal(ext.resolveCliWorkingDir(), workspace);
  fs.mkdirSync(settingsDir, {recursive:true});
  fs.writeFileSync(path.join(settingsDir,'settings.json'), JSON.stringify({trustedWorkspaces:[path.join(home,'absent'),trusted,workspace]}));
  assert.equal(ext.resolveCliWorkingDir(), trusted);
  fs.writeFileSync(path.join(settingsDir,'settings.json'), '{}');
  folders.length = 0;
  assert.equal(ext.resolveCliWorkingDir(), home);
});

test('activation, open, polling and manual refresh calibrate both pools and respect the retry cooldown',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {dirs}=setup(t), store=temp(t), commands={}, messages=[];
  let handler, panel, item, poll, emit, spawns = 0, now = nov + hour;
  class MarkdownString {
    constructor(){this.value='';}
    appendMarkdown(s){this.value+=s;}
    appendText(s){this.value+=s;}
  }
  const vscode={MarkdownString,Disposable:class {constructor(dispose){this.dispose=dispose;}},
    ViewColumn:{One:1},StatusBarAlignment:{Right:2},env:{appRoot:store},
    workspace:{getConfiguration:()=>({get:(_k,v)=>v}),onDidChangeConfiguration:()=>({})},
    commands:{registerCommand:(name,fn)=>{commands[name]=fn;return {};}},
    window:{createStatusBarItem:()=>item={show(){}},createWebviewPanel:()=>panel={
      webview:{onDidReceiveMessage:fn=>{handler=fn;},postMessage:m=>messages.push(m)},onDidChangeViewState(){},onDidDispose(){},reveal(){},dispose(){}}}};
  const context={globalStorageUri:{fsPath:store},subscriptions:[]};
  const FakeDate=class extends Date {static now(){return now;}};
  const pty = {spawn() {
    spawns++;
    return {onData(fn){emit=fn;},onExit(){},kill(){},write(){}};
  }};
  const ext=loadExtension({vscode, './parser':{...require('../parser'),defaultBrainDirs:dirs},
    'node:os':{homedir:()=>store}, [path.join(store,'node_modules','node-pty')]:pty},
    {Date:FakeDate,setInterval:fn=>{poll=fn;}});
  t.after(()=>context.subscriptions.forEach(s=>s.dispose?.()));
  const finishSync = async () => {
    for(const output of [ready, '> /usage', conptyPanel]) {
      emit(output);
      t.mock.timers.tick(200);
    }
    await new Promise(resolve=>setImmediate(resolve));
  };
  const lastSnapshot=()=>messages.filter(m=>m.type==='snapshot').at(-1).payload;
  const read=()=>JSON.parse(fs.readFileSync(path.join(store,'quota-state.json'),'utf8'));
  ext.activate(context);
  assert.equal(spawns,1);
  commands['agyTokenMetrics.openPanel']();
  handler({type:'ready'});
  assert.equal(spawns,1);
  assert.equal(lastSnapshot().syncing,true);
  assert.equal(lastSnapshot().weekly.gemini.window.mode,'uncalibrated_7d');
  assert.doesNotMatch(panel.webview.html,/<form\b|<input\b/i);
  assert.match(panel.webview.html,/script-src 'nonce-[a-f0-9]+'/);
  await finishSync();
  assert.equal(read().lastSyncedAtMs,now);
  assert.equal(read().pools.gemini.fiveHourResetRaw,'4h 30m');
  assert.equal(read().pools.gemini.fiveHourRemainingPct,50);
  assert.equal(lastSnapshot().weekly.claude_gpt.currentWeek.totalCostUsd,0);
  assert.equal(lastSnapshot().syncing,false);
  assert.match(item.text,/周 \$/);
  commands['agyTokenMetrics.openPanel']();
  assert.equal(spawns,1);
  now+=6*60_000;
  commands['agyTokenMetrics.openPanel']();
  assert.equal(spawns,2);
  await finishSync();
  now+=16*60_000;
  poll();
  assert.equal(spawns,3);
  emit('select login method');
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(lastSnapshot().syncError,/尚未完成登录/);
  const synced=read().lastSyncedAtMs;
  now+=59_999;
  poll();
  commands['agyTokenMetrics.openPanel']();
  assert.equal(spawns,3);
  assert.equal(read().lastSyncedAtMs,synced);
  const pending=handler({type:'refresh'});
  assert.equal(spawns,4);
  assert.equal(lastSnapshot().history.conversations.length,2);
  assert.equal(lastSnapshot().refreshedAtMs,now);
  emit('select login method');
  await pending;
  now+=60_000;
  poll();
  assert.equal(spawns,5);
  await finishSync();
  assert.equal(read().lastSyncedAtMs,now);
  const fromCommand=commands['agyTokenMetrics.refresh']();
  assert.equal(spawns,6);
  await finishSync();
  await fromCommand;
  const persisted=read(), weekly=lastSnapshot().weekly;
  assert.equal(persisted.pricingVersion, PRICING_VERSION);
  assert.ok(Object.values(persisted.pools).every(cal => cal.pricingVersion === PRICING_VERSION));
  for (const old of [undefined, 1]) {
    assert.equal(ext.needsAutoSync({...persisted, pricingVersion:old}, weekly, now), true);
  }
  assert.equal(ext.needsAutoSync(persisted,weekly,now),false);
  const crossed={...weekly,gemini:{window:{weekStartMs:now+1}}};
  assert.equal(ext.needsAutoSync(persisted,crossed,now+1),true);
});
test('Windows cleanup kills the PTY before asking taskkill to remove its tree after 120 ms', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const home = temp(t), calls = [];
  let emit;
  const ext = loadExtension({
    vscode: {env:{appRoot:home}}, 'node:os':{homedir:()=>home},
    'node:child_process':{execFile(file,args,options){calls.push([file,Array.from(args),options.windowsHide]);}},
    [path.join(home,'node_modules','node-pty')]: {spawn:()=>({
      pid:123, onExit(){}, onData(fn){emit=fn;}, kill(){calls.push('kill');}
    })},
  }, {process:{platform:'win32',env:{}}});
  const result=ext.readCliUsage('agy');
  emit('Select login method');
  await assert.rejects(result,{message:setupMessage});
  t.mock.timers.tick(119);
  assert.deepEqual(calls,['kill']);
  t.mock.timers.tick(1);
  assert.deepEqual(calls,['kill',['taskkill',['/PID','123','/T','/F'],true]]);
});


test('local catalog overrides built-ins and reprices cached transcripts after edits', t => {
  const root = temp(t);
  const file = path.join(root, 'token-metrics-pricing.json');
  const options = { customPricingPath: file };
  const pricing = require('../pricing');
  const entry = { model: 'custom-lab-model', pattern: '^gemini-2', pool: 'gemini',
    contextLimitTokens: 32000, inputPerM: 7, cacheReadPerM: 1, outputPerM: 9, tierLabel: '自定义费率' };
  assert.equal(pricing.resolveModelPricing('Gemini-2.5-pro', options).inputPerM, 1.25);
  fs.writeFileSync(file, JSON.stringify({version: 1, models: [{...entry, pattern: '['}, entry]}));
  assert.equal(pricing.getPricingCatalog(options).length, 10);
  assert.equal(pricing.getPricingCatalog(options)[0].model, entry.model);
  pricing.setCustomPricingPath(file);
  t.after(() => pricing.setCustomPricingPath(''));
  writeLog(root, 'sample', [planner(1, nov, [1e6, 0, 0])]);
  const dirs = [{runtimeSource: 'ide', path: root}], cache = new Map();
  const spend = () => scanBrainDirs(dirs, cache)[0].sumTotalCostUsd;
  assert.equal(spend(), 7);
  fs.writeFileSync(file, JSON.stringify({version: 1, models: [{...entry, inputPerM: 8}]}));
  fs.utimesSync(file, nov / 1000, nov / 1000);
  assert.equal(spend(), 8);
  fs.writeFileSync(file, '{');
  assert.equal(spend(), 1.25);
});

test('built-in catalog uses public reference entries and source tree has no personal paths', () => {
  const saved = process.env.AGY_TOKEN_METRICS_PRICING_FILE;
  const missing = path.join(os.tmpdir(), 'agy-missing-' + Date.now() + '.json');
  process.env.AGY_TOKEN_METRICS_PRICING_FILE = missing;
  try {
    const models = require('../pricing').getPricingCatalog().map(entry => entry.model);
    assert.deepEqual(models, [
      'gemini-2.5-pro',
      'gemini-2.5-flash',
      'gemini*',
      'claude-opus',
      'claude-sonnet',
      'claude-haiku',
      'gpt-5 / gpt-4 / o-series',
      'Claude / GPT fallback',
      '其他未知模型',
    ]);
  } finally {
    if (saved === undefined) delete process.env.AGY_TOKEN_METRICS_PRICING_FILE;
    else process.env.AGY_TOKEN_METRICS_PRICING_FILE = saved;
  }
  const machinePath = /[a-z]:[\\/]+users[\\/]+[^\\/\s"']+/i;
  function scan(dir) {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) scan(file);
      else if (!entry.name.toLowerCase().endsWith('.vsix')) {
        assert.doesNotMatch(fs.readFileSync(file, 'utf8'), machinePath, file);
      }
    }
  }
  scan(path.resolve(__dirname, '..'));
});
