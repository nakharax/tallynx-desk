import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeQuantStressScenarios,
  extractJournalQuantEdge,
  formatQuantDossierTelegramHtml,
  runQuantMonteCarlo,
  runRiskSweepMatrix,
} from './quantLabEngine.js';

function makeTrade(pnlUsd: number, risk = 200) {
  return {
    port: 'port-1',
    risk,
    pnlUsd,
  };
}

test('extractJournalQuantEdge computes expectancy, Sharpe, Sortino, streaks, and Quarter-Kelly from trades', () => {
  const trades = [
    makeTrade(400, 200),  // +2R
    makeTrade(-200, 200), // -1R
    makeTrade(-200, 200), // -1R
    makeTrade(360, 200),  // +1.8R
    makeTrade(440, 200),  // +2.2R
    makeTrade(-200, 200), // -1R
    makeTrade(400, 200),  // +2R
    makeTrade(300, 200),  // +1.5R
  ];
  const edge = extractJournalQuantEdge(trades, 'port-1');
  assert.equal(edge.tradeCount, 8);
  assert.equal(edge.wins, 5);
  assert.equal(edge.losses, 3);
  assert.equal(edge.winRatePct, 62.5);
  assert.equal(edge.maxConsecutiveLosses, 2);
  assert.ok(edge.expectancyR > 0.7);
  assert.ok(edge.profitFactor > 3);
  assert.ok(edge.sharpeRatio > 0);
  assert.ok(edge.fullKellyPct > 0);
  assert.equal(edge.quarterKellyPct, Number((edge.fullKellyPct * 0.25).toFixed(2)));
  assert.equal(edge.hasEnoughSamples, true);
});

test('runQuantMonteCarlo is deterministic by seed and responds monotonically to risk-per-trade', () => {
  const base = {
    initialEquityUsd: 100_000,
    winRatePct: 50,
    avgWinR: 2.0,
    avgLossR: 1.0,
    dailyDdLimitPct: 5,
    overallDdLimitPct: 10,
    profitTargetPct: 8,
    horizonTrades: 80,
    tradesPerDay: 3,
    paths: 500,
    seed: 42,
  };
  const conservative = runQuantMonteCarlo({ ...base, riskPerTradePct: 0.5 });
  const repeat = runQuantMonteCarlo({ ...base, riskPerTradePct: 0.5 });
  assert.deepEqual(conservative, repeat);

  const reckless = runQuantMonteCarlo({ ...base, riskPerTradePct: 3.0 });
  assert.ok(reckless.totalBreachProbPct > conservative.totalBreachProbPct);
  assert.ok(conservative.fanCurves.length >= 10);
  assert.ok(conservative.fanCurves.every((pt) => pt.p10 <= pt.p50 && pt.p50 <= pt.p90));
});

test('runRiskSweepMatrix evaluates full risk ladder and assigns survival grades', () => {
  const rows = runRiskSweepMatrix({
    initialEquityUsd: 100_000,
    winRatePct: 52,
    avgWinR: 1.8,
    avgLossR: 1.0,
    dailyDdLimitPct: 5,
    overallDdLimitPct: 10,
    profitTargetPct: 8,
    horizonTrades: 60,
    tradesPerDay: 3,
    seed: 99,
  });
  assert.equal(rows.length, 6);
  assert.equal(rows[0]!.riskPerTradePct, 0.25);
  assert.equal(rows[rows.length - 1]!.riskPerTradePct, 2.0);
  assert.ok(rows[rows.length - 1]!.totalBreachProbPct >= rows[0]!.totalBreachProbPct);
});

test('computeQuantStressScenarios flags breach risk when shock exceeds remaining daily buffer', () => {
  const scenarios = computeQuantStressScenarios({
    equityUsd: 100_000,
    dailyDdLimitUsd: 5_000,
    dailyDdUsedUsd: 3_500, // only $1,500 left
    riskPerTradePct: 1.0,  // $1,000 per trade
  });
  assert.equal(scenarios.length, 5);
  const streak = scenarios.find((s) => s.id === 'streak_5l')!;
  assert.equal(streak.estimatedLossUsd, 5000);
  assert.equal(streak.posture, 'BREACH_RISK');
  assert.equal(streak.remainingBufferUsd, 0);
});

test('formatQuantDossierTelegramHtml escapes HTML, respects privacy mask, and passes Safe Harbor', () => {
  const html = formatQuantDossierTelegramHtml({
    lang: 'th',
    accountName: 'FTMO <100K>',
    symbol: 'XAUUSD',
    timeframe: '15m',
    hurstExponent: 0.63,
    hurstLabel: 'TRENDING',
    cvar99Pct: 2.85,
    excessKurtosis: 3.12,
    volatilityRegime: 'TRENDING_UP',
    dailyDdUsedPct: 40,
    worstStress: {
      id: 'streak_5l',
      titleEn: '5L Streak',
      titleTh: 'ขาดทุนติดกัน 5 ไม้',
      shockSummaryEn: '',
      shockSummaryTh: '',
      estimatedLossUsd: 2500,
      pctOfDailyBuffer: 80,
      remainingBufferUsd: 500,
      posture: 'CAUTION',
    },
    privacyMasked: true,
  });
  assert.ok(html.includes('FTMO &lt;100K&gt;'));
  assert.ok(html.includes('[masked]'));
  assert.ok(!html.includes('2500'));
  assert.ok(html.includes('0.63'));
});
