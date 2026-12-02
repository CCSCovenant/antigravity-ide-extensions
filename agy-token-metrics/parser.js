'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getPricingSignature, computeStepCost, resolveModelPricing } = require('./pricing');

const defaultBrainDirs = ['antigravity', 'antigravity-cli'].map((name, i) => ({
  runtimeSource: i ? 'cli' : 'ide', path: path.join(os.homedir(), '.gemini', name, 'brain'),
}));

function localDate(ms) {
  const d = new Date(ms);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join('-');
}

function readSource(convId, runtimeSource, file, stat) {
  let first, title;
  const records = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let s;
    try { s = JSON.parse(trimmed); } catch { continue; }
    if (!s) continue;
    first ??= s;
    if (!title && typeof s.content === 'string') {
      const match = s.type === 'USER_INPUT' ? /<USER_REQUEST>\s*([^\r\n<]+)/.exec(s.content)
        : s === first && /content=([^\r\n]+)/.exec(s.content);
      if (match) title = match[1].trim().slice(0, 60);
    }
    if (s.type === 'PLANNER_RESPONSE' && s.status === 'DONE') {
      records.push({ stepIndex: s.step_index, model: s.model, createdAt: s.created_at,
        inputTokens: s.input_tokens, cacheReadTokens: s.cache_read_tokens, outputTokens: s.output_tokens,
        toolCallCount: Array.isArray(s.tool_calls) ? s.tool_calls.length : undefined });
    }
  }
  return { convId, runtimeSource, title, isSubagent: first?.source !== 'USER_EXPLICIT',
    startedAtMs: first ? Date.parse(first.created_at) : stat.birthtimeMs, updatedAtMs: stat.mtimeMs, records };
}

const fields = ['cacheReadTokens', 'inputTokens', 'outputTokens', 'totalTokens',
  'cacheCostUsd', 'inputCostUsd', 'outputCostUsd', 'totalCostUsd'];
const sums = fields.map(key => 'sum' + key[0].toUpperCase() + key.slice(1));

function accumulator() {
  return { ...Object.fromEntries(sums.map(k => [k, 0])), stepCount: 0, peakContextTokens: 0, peakContextUsageRatio: 0 };
}

function addStep(group, step) {
  for (let i = 0; i < fields.length; i++) group[sums[i]] += step[fields[i]];
  group.stepCount++;
  group.peakContextTokens = Math.max(group.peakContextTokens, step.contextTokens);
  group.peakContextUsageRatio = Math.max(group.peakContextUsageRatio, step.contextUsageRatio);
}

function finish(group) {
  group.sumPromptTokens = group.sumCacheReadTokens + group.sumInputTokens;
  group.avgContextTokens = group.stepCount ? group.sumPromptTokens / group.stepCount : 0;
  group.cacheHitRatio = group.sumPromptTokens ? group.sumCacheReadTokens / group.sumPromptTokens : 0;
  return group;
}

function mergeConversation(sources) {
  // On ties IDE takes precedence. Fill absent fields from the other copy before pricing.
  sources.sort((a, b) => a.runtimeSource.localeCompare(b.runtimeSource)).reverse();
  const byIndex = new Map();
  for (const { records } of sources) {
    for (const row of records) {
      const old = byIndex.get(row.stepIndex);
      if (!old) { byIndex.set(row.stepIndex, row); continue; }
      const present = r => Object.values(r).filter(v => v != null).length;
      const [best, other] = present(row) > present(old) ? [row, old] : [old, row];
      byIndex.set(row.stepIndex, Object.fromEntries(Object.keys(best).map(k => [k, best[k] ?? other[k]])));
    }
  }
  const primary = sources[0];
  const earliest = sources.reduce((a, b) => a.startedAtMs <= b.startedAtMs ? a : b);
  const steps = [];
  const summary = accumulator();
  let previous = 0;
  for (const r of [...byIndex.values()].sort((a, b) => a.stepIndex - b.stepIndex)) {
    const inputTokens = Number(r.inputTokens || 0), cacheReadTokens = Number(r.cacheReadTokens || 0);
    const outputTokens = Number(r.outputTokens || 0), startMs = Date.parse(r.createdAt);
    const cost = computeStepCost(r.model, inputTokens, cacheReadTokens, outputTokens);
    const contextTokens = inputTokens + cacheReadTokens;
    const step = { ...r, toolCallCount: r.toolCallCount ?? 0, startMs, dateKey: localDate(startMs),
      pool: cost.pool, contextLimitTokens: cost.contextLimitTokens, contextTokens,
      contextUsageRatio: contextTokens / cost.contextLimitTokens, contextDeltaTokens: contextTokens - previous,
      cacheHitRatio: contextTokens ? cacheReadTokens / contextTokens : 0,
      inputTokens, cacheReadTokens, outputTokens, totalTokens: contextTokens + outputTokens,
      inputCostUsd: cost.inputCostUsd, cacheCostUsd: cost.cacheCostUsd,
      outputCostUsd: cost.outputCostUsd, totalCostUsd: cost.totalCostUsd };
    previous = contextTokens;
    steps.push(step);
    addStep(summary, step);
  }
  const latestStep = steps.at(-1) ?? null;
  return { convId: primary.convId, runtimeSource: primary.runtimeSource, isSubagent: earliest.isSubagent,
    title: sources.find(s => s.title)?.title ?? primary.convId.slice(0, 8), startedAtMs: earliest.startedAtMs,
    updatedAtMs: Math.max(...sources.map(s => s.updatedAtMs)), ...finish(summary),
    latestContextTokens: latestStep?.contextTokens ?? 0, latestContextLimitTokens: latestStep?.contextLimitTokens ?? 0,
    latestContextUsageRatio: latestStep?.contextUsageRatio ?? 0, latestCacheHitRatio: latestStep?.cacheHitRatio ?? 0,
    latestStep, steps };
}

function scanBrainDirs(brainDirs = defaultBrainDirs, convCache = new Map()) {
  const signature = getPricingSignature();
  const seen = new Set(), groups = new Map();
  for (const { path: root, runtimeSource } of brainDirs) {
    if (!fs.existsSync(root)) continue;
    for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const file = path.join(root, dir.name, '.system_generated', 'logs', 'transcript.jsonl');
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      const key = `${runtimeSource}:${dir.name}`;
      seen.add(key);
      let entry = convCache.get(key);
      if (!entry || entry.mtime !== stat.mtimeMs || entry.size !== stat.size || entry.file !== file) {
        entry = { file, mtime: stat.mtimeMs, size: stat.size, source: readSource(dir.name, runtimeSource, file, stat) };
        convCache.set(key, entry);
      }
      if (!groups.has(dir.name)) groups.set(dir.name, []);
      groups.get(dir.name).push(entry);
    }
  }
  for (const key of convCache.keys()) if (!seen.has(key)) convCache.delete(key);
  const conversations = [];
  for (const entries of groups.values()) {
    const [head, peer] = entries;
    if (head.signature !== signature || head.peer !== peer?.source) {
      head.conversation = mergeConversation(entries.map(e => e.source));
      head.signature = signature;
      head.peer = peer?.source;
    }
    conversations.push(head.conversation);
  }
  return conversations.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
}

function aggregateConversations(conversations, includeSubagents = true) {
  const filtered = conversations.filter(c => includeSubagents || !c.isSubagent);
  const totals = accumulator(), models = new Map(), days = new Map();
  const active = filtered.filter(c => !c.isSubagent && c.latestStep).sort((a, b) => b.updatedAtMs - a.updatedAtMs)[0];
  for (const c of filtered) {
    const convDays = new Set();
    for (const s of c.steps) {
      if (!models.has(s.model)) {
        const { pool, tierLabel } = resolveModelPricing(s.model);
        models.set(s.model, { ...accumulator(), model: s.model, pool, tierLabel });
      }
      if (!days.has(s.dateKey)) days.set(s.dateKey, { ...accumulator(), date: s.dateKey, convCount: 0 });
      addStep(totals, s);
      addStep(models.get(s.model), s);
      addStep(days.get(s.dateKey), s);
      convDays.add(s.dateKey);
    }
    for (const date of convDays) days.get(date).convCount++;
  }
  const subagentConvCount = filtered.filter(c => c.isSubagent).length;
  return { conversations: filtered, totals: { ...finish(totals), convCount: filtered.length, subagentConvCount,
    mainConvCount: filtered.length - subagentConvCount, cliConvCount: filtered.filter(c => c.runtimeSource === 'cli').length,
    activeConvId: active?.convId ?? null, activeContextTokens: active?.latestContextTokens ?? 0,
    activeContextLimitTokens: active?.latestContextLimitTokens ?? 0, activeContextUsageRatio: active?.latestContextUsageRatio ?? 0,
    maxPeakContextTokens: totals.peakContextTokens },
    byModel: [...models.values()].map(finish).sort((a, b) => b.sumTotalCostUsd - a.sumTotalCostUsd),
    byDay: [...days.values()].map(finish).sort((a, b) => b.date.localeCompare(a.date)) };
}

module.exports = { defaultBrainDirs, scanBrainDirs, aggregateConversations };
