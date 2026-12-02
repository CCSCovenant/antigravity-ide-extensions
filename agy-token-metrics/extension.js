'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { stripVTControlCharacters } = require('node:util');
const { execFile } = require('node:child_process');
const vscode = require('vscode');
const { defaultBrainDirs, scanBrainDirs, aggregateConversations } = require('./parser');
const { PRICING_VERSION, getPricingSignature, setCustomPricingPath, getPricingCatalog } = require('./pricing');
const { POOLS, computeWeeklyQuotaInference, applyCalibration, parseAgyUsagePanel } = require('./quota');

const names = { gemini: 'Gemini', claude_gpt: 'Claude / GPT' };
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const fmt = n => compact.format(n).replace('K', 'k');
const usd = n => '$' + n.toFixed(2);
const pct = n => (100 * n).toFixed(1) + '%';

function renderWebviewHtml(nonce) {
  return fs.readFileSync(path.join(__dirname, 'webview.html'), 'utf8').replaceAll('__NONCE__', nonce);
}

function updateStatus(item, conversation, pools) {
  const c = conversation, md = new vscode.MarkdownString();
  md.appendMarkdown('**当前活跃主会话上下文**\n\n');
  if (c) {
    const s = c.latestStep, q = pools[s.pool];
    const limit = q.inferredWeeklyLimitUsd;
    item.text = `$(graph) Ctx ${fmt(s.contextTokens)}/${fmt(s.contextLimitTokens)} (${Math.round(100 * s.cacheHitRatio)}%⚡) | C ${fmt(c.sumCacheReadTokens)} · I ${fmt(c.sumInputTokens)} · O ${fmt(c.sumOutputTokens)} | ${q.window.mode === 'uncalibrated_7d' ? '近7天' : '周'} $${q.currentWeek.totalCostUsd.toFixed(1)}${limit === null ? '' : '/~$' + limit.toFixed(0)}`;
    md.appendText(`${c.title} · #${s.stepIndex} (${s.model})\n上下文 ${s.contextTokens.toLocaleString()} / ${s.contextLimitTokens.toLocaleString()} (${pct(s.contextUsageRatio)}) · 峰值 ${c.peakContextTokens.toLocaleString()} · ⚡ 缓存命中率 ${pct(s.cacheHitRatio)}`);
    md.appendMarkdown('\n\n**本会话 Cache / Input / Output**\n\n');
    md.appendText(`Cache ${c.sumCacheReadTokens.toLocaleString()} · ${usd(c.sumCacheCostUsd)}\n新增 Input ${c.sumInputTokens.toLocaleString()} · ${usd(c.sumInputCostUsd)}\nOutput ${c.sumOutputTokens.toLocaleString()} · ${usd(c.sumOutputCostUsd)}`);
  } else {
    item.text = `$(graph) 暂无活跃主会话 | ${POOLS.some(id => pools[id].window.mode === 'uncalibrated_7d') ? '双池统计' : '周'} ${usd(pools.gemini.currentWeek.totalCostUsd + pools.claude_gpt.currentWeek.totalCostUsd)}`;
    md.appendText('暂无已完成步骤的主会话。');
  }
  md.appendMarkdown('\n\n**当周额度推测**\n\n');
  for (const id of POOLS) {
    const q = pools[id], w = q.currentWeek;
    md.appendText(`${names[id]} · ${q.window.mode === 'uncalibrated_7d' ? '近 7 天（待校准）' : '本周重置后'} ${usd(w.totalCostUsd)}（I ${usd(w.inputCostUsd)} / C ${usd(w.cacheCostUsd)} / O ${usd(w.outputCostUsd)}）\n`);
    md.appendText(q.inferredWeeklyLimitUsd == null ? '待校准' :
      `推测周限额 ${usd(q.inferredWeeklyLimitUsd)} · 剩余 ${usd(q.estimatedRemainingUsd)}`);
    md.appendMarkdown('\n\n');
  }
  item.tooltip = md;
}

const cliSetupMessage = 'AGY CLI 尚未完成登录或首次使用确认，请在终端完成确认后点击「主动校准配额」。';

function resolveCliWorkingDir() {
  const home = os.homedir();
  const isDirectory = dir => typeof dir === 'string' && fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory();
  const file = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  if (fs.existsSync(file)) {
    const { trustedWorkspaces } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const trusted = Array.isArray(trustedWorkspaces) && trustedWorkspaces.find(isDirectory);
    if (trusted) return trusted;
  }
  const workspace = vscode.workspace?.workspaceFolders?.[0]?.uri?.fsPath;
  return isDirectory(workspace) ? workspace : home;
}

function readCliUsage(executable) {
  if (executable === 'agy') {
    const installed = path.join(os.homedir(), '.gemini', 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy');
    if (fs.existsSync(installed)) executable = installed;
  }
  const pty = require(path.join(vscode.env.appRoot, 'node_modules', 'node-pty'));
  return new Promise((resolve, reject) => {
    const term = pty.spawn(executable, [], { name: 'xterm-256color', cols: 140, rows: 48, cwd: resolveCliWorkingDir(), env: process.env });
    let phase = 'idlePrompt', raw = '', settleTimer, finished = false;
    function finish(data, message = '未读取到两个池的周额度。请确认 agy 已登录后重试。') {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      clearTimeout(settleTimer);
      try { term.kill(); } catch { /* The CLI may already have exited. */ }
      if (process.platform === 'win32' && term.pid) {
        const pid = String(term.pid);
        setTimeout(() => execFile('taskkill', ['/PID', pid, '/T', '/F'], { windowsHide: true }, () => {}), 120).unref?.();
      }
      if (data) resolve(data);
      else reject(new Error(message));
    }
    const timeout = setTimeout(() => finish(), 10_000);
    term.onExit(() => finish());
    term.onData(chunk => {
      if (finished) return;
      raw += chunk;
      clearTimeout(settleTimer);
      const text = stripVTControlCharacters(raw);
      if (/currently not signed in|select login method|help improve antigravity|privacy policy|trust (?:this|the) (?:workspace|folder)|usage (?:statistics|data) collection/i.test(text)) {
        finish(null, cliSetupMessage);
        return;
      }
      // Let the PTY finish drawing this screen before acting on a prompt.
      settleTimer = setTimeout(() => {
        try {
          if (phase === 'idlePrompt' && /[\w][\w ()./-]*\s*·\s*(?:minimal|low|medium|high|xhigh|max)\b/i.test(text)) {
            phase = 'usageCandidate';
            raw = '';
            term.write('/usage');
          } else if (phase === 'usageCandidate' && />\s*\/usage\b/i.test(text)) {
            phase = 'usagePanel';
            raw = '';
            term.write('\r');
          } else if (phase === 'usagePanel') {
            const result = parseAgyUsagePanel(raw);
            if (POOLS.every(id => result[id])) finish(result);
          }
        } catch (e) { finish(null, e.message); }
      }, 180);
    });
  });
}

const MINUTE_MS = 60_000;
function needsAutoSync(state, weekly, nowMs) {
  return state?.pricingVersion !== PRICING_VERSION || state.pricingSignature !== getPricingSignature() || !state.lastSyncedAtMs || nowMs - state.lastSyncedAtMs > 15 * MINUTE_MS ||
    POOLS.some(id => !state.pools?.[id] || state.pools[id].recordedAtMs < weekly[id].window.weekStartMs);
}

function activate(context) {
  const store = path.join(context.globalStorageUri.fsPath, 'quota-state.json');
  const cache = new Map();
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  item.command = 'agyTokenMetrics.openPanel';
  item.show();
  let panel, timer, history, syncing = false;
  let lastFailureMs = -Infinity, syncError = '';
  let conversations = [], state, weekly, nowMs;
  const config = () => vscode.workspace.getConfiguration('agyTokenMetrics');
  setCustomPricingPath(config().get('customPricingPath', ''));
  let signature;
  const send = (type, data) => panel?.webview.postMessage({ type, ...data });
  function scan() {
    const current = getPricingSignature();
    const pricingChanged = signature !== current;
    signature = current;
    const next = scanBrainDirs(defaultBrainDirs, cache);
    nowMs = Date.now();
    const changed = pricingChanged || !history || next.length !== conversations.length || next.some((c, i) => c !== conversations[i]);
    conversations = next;
    if (changed) {
      const scopes = {};
      for (const scope of ['all', 'main']) {
        const { totals, byModel, byDay } = aggregateConversations(next, scope === 'all');
        scopes[scope] = { totals, byModel, byDay };
      }
      history = { conversations, scopes, pricing: getPricingCatalog(), brainDirs: defaultBrainDirs };
    }
    state = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, 'utf8')) : { pools: {} };
    return changed;
  }
  function publish(full) {
    weekly = computeWeeklyQuotaInference(conversations, state, nowMs);
    updateStatus(item, conversations.find(c => c.convId === history.scopes.all.totals.activeConvId), weekly);
    send('snapshot', { payload: { ...(full ? { history } : {}), refreshedAtMs: nowMs, weekly, state, syncing, syncError } });
  }
  function refresh(full = false) {
    try { const changed = scan(); publish(changed || full); }
    catch (e) {
      item.text = '$(warning) AGY 统计读取失败';
      item.tooltip = e.message;
      send('syncStatus', { ok: false, message: e.message });
    }
  }
  function commit(next) {
    fs.mkdirSync(path.dirname(store), { recursive: true });
    const tmp = store + '.' + process.pid + '.tmp';
    const updated = { ...next, pricingVersion: PRICING_VERSION, pricingSignature: signature };
    fs.writeFileSync(tmp, JSON.stringify(updated, null, 2), 'utf8');
    fs.renameSync(tmp, store);
    state = updated;
  }
  async function runCliCalibration(manual) {
    if (syncing || (!manual && Date.now() - lastFailureMs < MINUTE_MS)) return;
    syncing = true;
    syncError = '';
    send('syncStatus', { syncing, message: '' });
    try {
      const result = await readCliUsage(config().get('cliPath', 'agy'));
      scan();
      let next = state;
      for (const id of POOLS) next = applyCalibration(next, id, result[id], conversations, nowMs);
      commit({ ...next, lastSyncedAtMs: nowMs });
      lastFailureMs = -Infinity;
    } catch (e) {
      lastFailureMs = Date.now();
      syncError = e.message === cliSetupMessage ? e.message : 'CLI 校准失败，请检查 agy 路径和登录状态后重试。' + e.message;
    } finally {
      syncing = false;
      if (history && state) publish(true);
      send('syncStatus', { syncing, message: syncError });
    }
  }
  function autoRefresh(opening = false) {
    refresh();
    if (weekly && (Number.isFinite(lastFailureMs) || needsAutoSync(state, weekly, nowMs) ||
        (opening && nowMs - state.lastSyncedAtMs > 5 * MINUTE_MS))) {
      void runCliCalibration(false);
    }
  }
  function refreshAndCalibrate() {
    refresh(true);
    return runCliCalibration(true);
  }
  function onMessage(msg) {
    if (msg.type === 'ready') refresh(true);
    if (msg.type === 'refresh' || msg.type === 'syncFromCli') return refreshAndCalibrate();
  }

  function openPanel() {
    if (panel) {
      panel.reveal();
    } else {
      panel = vscode.window.createWebviewPanel('agyTokenMetricsPanel', 'AGY 上下文与周限额',
        vscode.ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] });
      panel.webview.onDidReceiveMessage(onMessage);
      panel.onDidChangeViewState(e => { if (e.webviewPanel.active) autoRefresh(true); });
      panel.onDidDispose(() => { panel = undefined; });
      panel.webview.html = renderWebviewHtml(crypto.randomBytes(16).toString('hex'));
    }
    autoRefresh(true);
  }
  function schedule() {
    clearInterval(timer);
    timer = setInterval(autoRefresh, Math.max(500, config().get('pollIntervalMs', 2000)));
  }
  context.subscriptions.push(item, vscode.commands.registerCommand('agyTokenMetrics.openPanel', openPanel),
    vscode.commands.registerCommand('agyTokenMetrics.refresh', refreshAndCalibrate),
    vscode.workspace.onDidChangeConfiguration(e => { 
      if (e.affectsConfiguration('agyTokenMetrics.pollIntervalMs')) schedule();
      if (e.affectsConfiguration('agyTokenMetrics.customPricingPath')) {
        setCustomPricingPath(config().get('customPricingPath', ''));
        cache.clear();
        history = undefined;
        autoRefresh();
      }
    }),
    new vscode.Disposable(() => { clearInterval(timer); panel?.dispose(); }));
  autoRefresh();
  schedule();
}

module.exports = { activate, renderWebviewHtml, readCliUsage, resolveCliWorkingDir, needsAutoSync };
