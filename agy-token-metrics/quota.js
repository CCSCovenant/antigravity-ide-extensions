'use strict';

const { stripVTControlCharacters } = require('node:util');
const { PRICING_VERSION, getPricingSignature } = require('./pricing');
const HOUR_MS = 3_600_000;
const WEEK_MS = 168 * HOUR_MS;
const POOLS = ['gemini', 'claude_gpt'];

function parseResetDurationMs(inputStr) {
  const text = String(inputStr ?? '').trim().replace(/^refreshes\s+in\s+/i, '').trim();
  let hours;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    hours = Number(text);
  } else {
    const parts = /^(?:(\d+)\s*d\s*)?(?:(\d+)\s*h\s*)?(?:(\d+)\s*m)?$/i.exec(text);
    if (!parts) return null;
    hours = Number(parts[1] || 0) * 24 + Number(parts[2] || 0) + Number(parts[3] || 0) / 60;
  }
  const ms = Math.round(hours * HOUR_MS);
  return ms > 0 && ms <= WEEK_MS ? ms : null;
}

function resolveWeeklyWindow(nowMs, cal) {
  const resetAnchorMs = typeof cal === 'number' ? cal : cal?.resetAnchorMs;
  if (Number.isFinite(resetAnchorMs)) {
    const k = Math.floor((nowMs - resetAnchorMs) / WEEK_MS) + 1;
    const weekEndMs = resetAnchorMs + k * WEEK_MS;
    return { mode: 'anchored', weekStartMs: weekEndMs - WEEK_MS, weekEndMs, remainingResetMs: weekEndMs - nowMs };
  }
  if (cal?.usedPct === 0 && Number.isFinite(cal.recordedAtMs) &&
      nowMs >= cal.recordedAtMs && nowMs < cal.recordedAtMs + WEEK_MS) {
    return { mode: 'quota_full', weekStartMs: cal.recordedAtMs, weekEndMs: cal.recordedAtMs + WEEK_MS, remainingResetMs: null };
  }
  return { mode: 'uncalibrated_7d', weekStartMs: nowMs - WEEK_MS, weekEndMs: nowMs, remainingResetMs: null };
}

const spendFields = ['cacheReadTokens', 'inputTokens', 'outputTokens', 'totalTokens',
  'cacheCostUsd', 'inputCostUsd', 'outputCostUsd', 'totalCostUsd'];

function computeWeeklyQuotaInference(allConversations, quotaState, nowMs = Date.now()) {
  const pools = {};
  for (const poolId of POOLS) {
    const cal = quotaState?.pools?.[poolId];
    const hasCurrentHistory = cal?.pricingSignature === getPricingSignature() && cal.lastInferredWeeklyLimitUsd > 0;
    const window = resolveWeeklyWindow(nowMs, cal);
    const currentWeek = { stepCount: 0, ...Object.fromEntries(spendFields.map(k => [k, 0])) };
    let anchorCostUsd = 0;
    for (const conv of allConversations) {
      for (const step of conv.steps) {
        if (step.pool !== poolId || step.startMs < window.weekStartMs || step.startMs > nowMs) continue;
        currentWeek.stepCount++;
        for (const key of spendFields) currentWeek[key] += step[key];
        if (step.startMs <= cal?.recordedAtMs) anchorCostUsd += step.totalCostUsd;
      }
    }

    let status = 'uncalibrated', inferredWeeklyLimitUsd = null;
    let formulaText = '等待官方 /usage 校准周起点与已耗百分比。';
    if (cal?.usedPct === 0) {
      if (hasCurrentHistory) {
        inferredWeeklyLimitUsd = cal.lastInferredWeeklyLimitUsd;
        status = 'quota_full_with_history';
        formulaText = '官方周额度 100.00% 满额可用；沿用上次实测推算周限额 $' + inferredWeeklyLimitUsd.toFixed(2);
      } else {
        status = 'quota_full';
        formulaText = '官方周额度 100.00% 满额可用（本周重置后尚未消耗）；产生消耗后点击「主动校准」即可推算周限额 $。';
      }
    } else if (window.mode === 'anchored' && cal?.usedPct > 0 && cal.usedPct <= 100 &&
        cal.recordedAtMs >= window.weekStartMs && cal.recordedAtMs <= window.weekEndMs) {
      if (anchorCostUsd > 0) {
        inferredWeeklyLimitUsd = anchorCostUsd / (cal.usedPct / 100);
        status = 'calibrated_current_week';
        formulaText = `当周锚点消耗 $${anchorCostUsd.toFixed(2)} ÷ 实际已耗周额度 ${cal.usedPct}% = 推测周限额 $${inferredWeeklyLimitUsd.toFixed(2)}`;
      } else {
        status = 'zero_spend_in_window';
        formulaText = '本机在周窗口起点至校准时刻的消耗为 $0，尚无法推算。';
      }
    } else if (cal?.recordedAtMs < window.weekStartMs && hasCurrentHistory) {
      status = 'carried_from_previous_week';
      inferredWeeklyLimitUsd = cal.lastInferredWeeklyLimitUsd;
      formulaText = `上次实测 $${cal.lastAnchorCostUsd.toFixed(2)} ÷ ${cal.lastAnchorUsedPct}% = 推测周限额 $${inferredWeeklyLimitUsd.toFixed(2)}。点击「主动校准」获取本周读数。`;
    }

    let estimatedUsedPctNow = null, estimatedRemainingPctNow = null, estimatedRemainingUsd = null;
    if (inferredWeeklyLimitUsd !== null) {
      estimatedUsedPctNow = currentWeek.totalCostUsd / inferredWeeklyLimitUsd * 100;
      if (status === 'calibrated_current_week') estimatedUsedPctNow = Math.min(999.9, estimatedUsedPctNow);
      estimatedRemainingPctNow = Math.max(0, 100 - estimatedUsedPctNow);
      estimatedRemainingUsd = Math.max(0, inferredWeeklyLimitUsd - currentWeek.totalCostUsd);
    }
    pools[poolId] = { poolId, window, currentWeek, anchorCostUsd, status, inferredWeeklyLimitUsd,
      estimatedUsedPctNow, estimatedRemainingPctNow, estimatedRemainingUsd, formulaText };
  }
  return pools;
}

function parseAgyUsagePanel(rawText) {
  const text = stripVTControlCharacters(rawText).replace(/\r/g, '\n');
  const headers = [...text.matchAll(/GEMINI MODELS|CLAUDE AND GPT MODELS/gi)];
  const pools = {};
  for (const [i, header] of headers.entries()) {
    const section = text.slice(header.index + header[0].length, headers[i + 1]?.index);
    const limits = [...section.matchAll(/(Weekly|Five[\s-]+Hour)\s+Limit\s+Remaining/gi)];
    const readings = {};
    for (const [j, limit] of limits.entries()) {
      const block = section.slice(limit.index + limit[0].length, limits[j + 1]?.index);
      const match = /^\s*(?:\[[^\]]*\])?[^\d%+-]*?(\d+(?:\.\d+)?)\s*%/.exec(block);
      if (!match || Number(match[1]) > 100) continue;
      const reset = /Refreshes\s+in\s+((?:\d+\s*[dhm]\s*)+)/i.exec(block.slice(match[0].length));
      readings[/^weekly/i.test(limit[1]) ? 'week' : 'five'] = {
        remainingPct: Number(match[1]), resetRaw: reset?.[1].trim() || '',
      };
    }
    if (!readings.week) continue;
    const { remainingPct, resetRaw } = readings.week;
    const poolId = /^gemini/i.test(header[0]) ? 'gemini' : 'claude_gpt';
    pools[poolId] = { remainingPct, usedPct: Number((100 - remainingPct).toFixed(4)),
      resetInputRaw: resetRaw, resetDurationMs: parseResetDurationMs(resetRaw),
      fiveHourRemainingPct: readings.five?.remainingPct ?? null, fiveHourResetRaw: readings.five?.resetRaw ?? '' };
  }
  return pools;
}

function applyCalibration(state, poolId, input, conversations, nowMs) {
  if (!POOLS.includes(poolId)) throw new Error('未知配额池。');
  const valid = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 100;
  const usedPct = input.usedPct ?? (valid(input.remainingPct) ? Number((100 - input.remainingPct).toFixed(4)) : null);
  if (!valid(usedPct)) throw new Error('官方周额度百分比超出有效范围。');
  const resetInputRaw = String(input.resetInputRaw ?? input.resetInput ?? '').trim();
  const durationMs = parseResetDurationMs(resetInputRaw);
  if (resetInputRaw && durationMs === null) throw new Error('官方周重置倒计时超出有效范围。');
  const prev = state.pools[poolId];
  const resetAnchorMs = resetInputRaw ? nowMs + durationMs : (usedPct === 0 || input.clearResetAnchor) ? null : prev?.resetAnchorMs ?? null;
  const cal = { ...(prev?.pricingSignature === getPricingSignature() ? prev : {}), pricingVersion: PRICING_VERSION, pricingSignature: getPricingSignature(),
    usedPct, remainingPct: Number((100 - usedPct).toFixed(4)), recordedAtMs: nowMs,
    fiveHourRemainingPct: input.fiveHourRemainingPct ?? null, fiveHourResetRaw: input.fiveHourResetRaw ?? '',
    resetAnchorMs, resetInputRaw: resetInputRaw || (resetAnchorMs != null ? prev?.resetInputRaw : '') };
  const next = { ...state, pools: { ...state.pools, [poolId]: cal } };
  const result = computeWeeklyQuotaInference(conversations, next, nowMs)[poolId];
  if (result.status === 'calibrated_current_week') {
    Object.assign(cal, { lastInferredWeeklyLimitUsd: result.inferredWeeklyLimitUsd,
      lastAnchorCostUsd: result.anchorCostUsd, lastAnchorUsedPct: usedPct, lastCalibratedAtMs: nowMs });
  }
  return next;
}

module.exports = { WEEK_MS, POOLS, parseResetDurationMs, resolveWeeklyWindow, computeWeeklyQuotaInference,
  parseAgyUsagePanel, applyCalibration };
