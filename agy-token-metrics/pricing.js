'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const PRICING_VERSION = 3;
function tier(pool, contextLimitTokens, inputPerM, cacheReadPerM, outputPerM, tierLabel = '参考估算价') {
  return { pool, contextLimitTokens, inputPerM, cacheReadPerM, outputPerM, tierLabel };
}

const gemini = (i, c, o, label) => tier('gemini', 1_000_000, i, c, o, label);
const chat = (i, c, o, label) => tier('claude_gpt', 200_000, i, c, o, label);
const catalog = [
  ['gemini-2.5-pro', /^gemini-2\.5-pro/, gemini(1.25, 0.31, 10)],
  ['gemini-2.5-flash', /^gemini-2\.5-flash/, gemini(0.3, 0.075, 2.5)],
  ['gemini*', /^gemini/, gemini(1.25, 0.125, 10, 'Gemini 默认估算')],
  ['claude-opus', /^claude-opus/, chat(15, 1.5, 75)],
  ['claude-sonnet', /^claude-sonnet/, chat(3, 0.3, 15)],
  ['claude-haiku', /^claude-haiku/, chat(0.8, 0.08, 4)],
  ['gpt-5 / gpt-4 / o-series', /^(gpt-|o\d)/, chat(2.5, 0.25, 10, 'GPT/o 默认估算')],
  ['Claude / GPT fallback', /claude|opus|sonnet|haiku|gpt|\bo\d/, chat(3, 0.3, 15, 'Claude/GPT 默认估算')],
  ['其他未知模型', /.*/, gemini(2, 0.1, 10, '未知模型估算')],
];

let configuredPath, cached;
function getDefaultCustomPricingPath() {
  return path.join(os.homedir(), '.gemini', 'antigravity', 'token-metrics-pricing.json');
}
function setCustomPricingPath(customPath) {
  configuredPath = customPath;
}
function loadCustomCatalog(options = {}) {
  const file = options.customPricingPath || configuredPath || process.env.AGY_TOKEN_METRICS_PRICING_FILE || getDefaultCustomPricingPath();
  let mtimeMs = 0;
  const rows = [];
  try {
    mtimeMs = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs || 0;
    if (cached?.file === file && cached.mtimeMs === mtimeMs) return cached.rows;
    if (mtimeMs) {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data?.version === 1 && Array.isArray(data.models)) for (const entry of data.models) {
        if (!entry) continue;
        const { model, pattern, pool, contextLimitTokens, inputPerM, cacheReadPerM, outputPerM, tierLabel } = entry;
        if (![model, pattern, tierLabel].every(v => typeof v === 'string' && v.trim()) ||
            !['gemini', 'claude_gpt'].includes(pool) || !Number.isSafeInteger(contextLimitTokens) || contextLimitTokens <= 0 ||
            ![inputPerM, cacheReadPerM, outputPerM].every(v => Number.isFinite(v) && v >= 0)) continue;
        let match;
        try { match = new RegExp(pattern, 'i'); } catch { continue; }
        rows.push([model, match, tier(pool, contextLimitTokens, inputPerM, cacheReadPerM, outputPerM, tierLabel)]);
      }
    }
  } catch { /* Use public estimates when the local catalog cannot be read. */ }
  cached = { file, mtimeMs, rows };
  return rows;
}
function getPricingSignature(options) {
  loadCustomCatalog(options);
  return PRICING_VERSION + ':' + cached.mtimeMs;
}
function resolveModelPricing(model, options) {
  const name = typeof model === 'string' ? model.toLowerCase() : '';
  const row = loadCustomCatalog(options).find(([, match]) => match.test(name)) || catalog.find(([, match]) => match.test(name));
  return row[2];
}

function computeStepCost(model, inputTokens, cacheReadTokens, outputTokens, options) {
  const pricing = resolveModelPricing(model, options);
  const inputCostUsd = inputTokens / 1_000_000 * pricing.inputPerM;
  const cacheCostUsd = cacheReadTokens / 1_000_000 * pricing.cacheReadPerM;
  const outputCostUsd = outputTokens / 1_000_000 * pricing.outputPerM;
  return { pool: pricing.pool, contextLimitTokens: pricing.contextLimitTokens, pricing,
    inputCostUsd, cacheCostUsd, outputCostUsd, totalCostUsd: inputCostUsd + cacheCostUsd + outputCostUsd };
}

function getPricingCatalog(options) {
  return [...loadCustomCatalog(options), ...catalog].map(([model, , pricing]) => ({ model, ...pricing }));
}

module.exports = { getPricingSignature, getDefaultCustomPricingPath, loadCustomCatalog, setCustomPricingPath, PRICING_VERSION, resolveModelPricing, computeStepCost, getPricingCatalog };
