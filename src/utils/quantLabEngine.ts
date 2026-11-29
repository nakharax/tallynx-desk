import Decimal from 'decimal.js';
import type { TradeRecord } from '../types/ghr.js';
import type { DeskLanguage } from './deskI18n.js';
import { escapeTelegramHtml, renderAsciiRiskGauge } from './telegramGodtier.js';

export interface JournalQuantEdge {
  tradeCount: number;
  wins: number;
  losses: number;
  winRatePct: number;
  avgWinR: number;
  avgLossR: number;
  payoffRatio: number;
  expectancyR: number;
  profitFactor: number;
  sharpeRatio: number;
  sortinoRatio: number;
  maxConsecutiveLosses: number;
  fullKellyPct: number;
  halfKellyPct: number;
  quarterKellyPct: number;
  hasEnoughSamples: boolean;
}

export interface MonteCarloParams {
  initialEquityUsd: number;
  winRatePct: number;
  avgWinR: number;
  avgLossR: number;
  riskPerTradePct: number;
  dailyDdLimitPct: number;
  overallDdLimitPct: number;
  profitTargetPct: number;
  horizonTrades: number;
  tradesPerDay: number;
  paths?: number;
  seed?: number;
}

export interface MonteCarloFanPoint {
  step: number;
  p10: number;
  p25: number;
  p50: number;
  p75: number;
  p90: number;
}

export interface MonteCarloResult {
  paths: number;
  horizonTrades: number;
  targetEquityUsd: number;
  overallFloorUsd: number;
  passProbPct: number;
  dailyBreachProbPct: number;
  overallBreachProbPct: number;
  totalBreachProbPct: number;
  stillActiveProbPct: number;
  medianTradesToTarget: number | null;
  medianEndingEquityUsd: number;
  p10EndingEquityUsd: number;
  p90EndingEquityUsd: number;
  medianMaxDdPct: number;
  p95MaxDdPct: number;
  fanCurves: MonteCarloFanPoint[];
}

export interface RiskSweepRow {
  riskPerTradePct: number;
  passProbPct: number;
  totalBreachProbPct: number;
  dailyBreachProbPct: number;
  medianMaxDdPct: number;
  medianTradesToTarget: number | null;
  grade: 'OPTIMAL' | 'BALANCED' | 'AGGRESSIVE' | 'FRAGILE';
}

export interface StressScenarioInput {
  equityUsd: number;
  dailyDdLimitUsd: number;
  dailyDdUsedUsd: number;
  riskPerTradePct: number;
  dailyVolPct?: number;
  atrPctOfPrice?: number;
}

export interface QuantStressScenario {
  id: 'vol_2sigma' | 'tail_3sigma' | 'streak_5l' | 'slippage_shock' | 'atr_expansion';
  titleEn: string;
  titleTh: string;
  shockSummaryEn: string;
  shockSummaryTh: string;
  estimatedLossUsd: number;
  pctOfDailyBuffer: number;
  remainingBufferUsd: number;
  posture: 'SURVIVES' | 'CAUTION' | 'BREACH_RISK';
}

const D = Decimal.clone({ precision: 24, rounding: Decimal.ROUND_HALF_UP });

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

function roundTo(v: number, dp: number): number {
  if (!Number.isFinite(v)) return 0;
  return Number(new D(v).toFixed(dp));
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = clamp(Math.floor((sorted.length - 1) * p), 0, sorted.length - 1);
  return sorted[idx]!;
}

/** Deterministic Mulberry32 PRNG so Monte Carlo outputs are reproducible and fast (<15ms for 1000 paths). */
function createSeededRng(seed: number): () => number {
  let state = (seed >>> 0) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function extractJournalQuantEdge(
  journal: readonly Pick<TradeRecord, 'port' | 'pnlUsd' | 'risk'>[],
  activePort?: string,
): JournalQuantEdge {
  const trades = (journal ?? []).filter((t) => (!activePort || t.port === activePort));
  const rValues: number[] = [];
  let wins = 0;
  let losses = 0;
  let grossWinUsd = new D(0);
  let grossLossUsd = new D(0);
  let winRSum = new D(0);
  let lossRSum = new D(0);
  let currentLossStreak = 0;
  let maxConsecutiveLosses = 0;

  for (const t of trades) {
    const pnl = Number(t.pnlUsd);
    if (!Number.isFinite(pnl)) continue;
    const risk = Math.max(1, Number(t.risk) || 100);
    const r = pnl / risk;
    rValues.push(r);
    if (pnl > 0) {
      wins++;
      grossWinUsd = grossWinUsd.plus(pnl);
      winRSum = winRSum.plus(r);
      currentLossStreak = 0;
    } else if (pnl < 0) {
      losses++;
      grossLossUsd = grossLossUsd.plus(Math.abs(pnl));
      lossRSum = lossRSum.plus(Math.abs(r));
      currentLossStreak++;
      if (currentLossStreak > maxConsecutiveLosses) maxConsecutiveLosses = currentLossStreak;
    }
  }

  const tradeCount = rValues.length;
  if (tradeCount === 0) {
    return {
      tradeCount: 0,
      wins: 0,
      losses: 0,
      winRatePct: 48,
      avgWinR: 1.8,
      avgLossR: 1.0,
      payoffRatio: 1.8,
      expectancyR: 0.34,
      profitFactor: 1.66,
      sharpeRatio: 0,
      sortinoRatio: 0,
      maxConsecutiveLosses: 0,
      fullKellyPct: 19.1,
      halfKellyPct: 9.55,
      quarterKellyPct: 4.78,
      hasEnoughSamples: false,
    };
  }

  const winProb = wins / tradeCount;
  const lossProb = 1 - winProb;
  const avgWinR = wins > 0 ? winRSum.div(wins).toNumber() : 0;
  const avgLossR = losses > 0 ? Math.max(0.1, lossRSum.div(losses).toNumber()) : 1.0;
  const payoffRatio = avgLossR > 0 ? avgWinR / avgLossR : 0;
  const expectancyR = winProb * avgWinR - lossProb * avgLossR;
  const profitFactor = grossLossUsd.gt(0)
    ? grossWinUsd.div(grossLossUsd).toNumber()
    : grossWinUsd.gt(0)
      ? 9.99
      : 0;

  const meanR = rValues.reduce((s, v) => s + v, 0) / tradeCount;
  const varianceR =
    tradeCount > 1
      ? rValues.reduce((s, v) => s + (v - meanR) ** 2, 0) / (tradeCount - 1)
      : 0;
  const stdR = Math.sqrt(varianceR);
  const downsideSq = rValues.reduce((s, v) => (v < 0 ? s + v * v : s), 0) / Math.max(1, tradeCount);
  const downsideDev = Math.sqrt(downsideSq);

  // Per-trade Sharpe & Sortino scaled by sqrt(trades) proxy capped at 252 trading days.
  const annualScale = Math.sqrt(Math.min(252, Math.max(1, tradeCount)));
  const sharpeRatio = stdR > 1e-6 ? (meanR / stdR) * annualScale : 0;
  const sortinoRatio = downsideDev > 1e-6 ? (meanR / downsideDev) * annualScale : sharpeRatio;

  // Classic Kelly fraction: f* = p - (1 - p) / b, bounded to [0, 25%]
  const rawKelly = payoffRatio > 0 ? (winProb - lossProb / payoffRatio) * 100 : 0;
  const fullKellyPct = clamp(rawKelly, 0, 25);

  return {
    tradeCount,
    wins,
    losses,
    winRatePct: roundTo(winProb * 100, 1),
    avgWinR: roundTo(avgWinR, 2),
    avgLossR: roundTo(avgLossR, 2),
    payoffRatio: roundTo(payoffRatio, 2),
    expectancyR: roundTo(expectancyR, 2),
    profitFactor: roundTo(Math.min(99.99, profitFactor), 2),
    sharpeRatio: roundTo(clamp(sharpeRatio, -10, 15), 2),
    sortinoRatio: roundTo(clamp(sortinoRatio, -10, 20), 2),
    maxConsecutiveLosses,
    fullKellyPct: roundTo(fullKellyPct, 2),
    halfKellyPct: roundTo(fullKellyPct * 0.5, 2),
    quarterKellyPct: roundTo(fullKellyPct * 0.25, 2),
    hasEnoughSamples: tradeCount >= 5,
  };
}

export function runQuantMonteCarlo(rawParams: MonteCarloParams): MonteCarloResult {
  const initialEquity = clamp(rawParams.initialEquityUsd, 100, 10_000_000);
  const winProb = clamp(rawParams.winRatePct, 5, 95) / 100;
  const avgWinR = clamp(rawParams.avgWinR, 0.2, 10);
  const avgLossR = clamp(rawParams.avgLossR, 0.2, 5);
  const riskPct = clamp(rawParams.riskPerTradePct, 0.1, 5) / 100;
  const dailyDdLimit = clamp(rawParams.dailyDdLimitPct, 1, 20) / 100;
  const overallDdLimit = clamp(rawParams.overallDdLimitPct, 2, 30) / 100;
  const profitTarget = clamp(rawParams.profitTargetPct, 1, 50) / 100;
  const horizon = Math.round(clamp(rawParams.horizonTrades, 20, 300));
  const tradesPerDay = Math.round(clamp(rawParams.tradesPerDay, 1, 15));
  const paths = Math.round(clamp(rawParams.paths ?? 1000, 100, 2500));
  const rng = createSeededRng(rawParams.seed ?? 20261128);

  const targetEquityUsd = initialEquity * (1 + profitTarget);
  const overallFloorUsd = initialEquity * (1 - overallDdLimit);

  // Sample ~24 evenly spaced curve steps for crisp SVG Fan Chart rendering.
  const sampleCount = Math.min(25, horizon + 1);
  const sampleSteps: number[] = [];
  for (let s = 0; s < sampleCount; s++) {
    sampleSteps.push(Math.round((s / Math.max(1, sampleCount - 1)) * horizon));
  }
  const uniqueSteps = [...new Set(sampleSteps)].sort((a, b) => a - b);
  const stepIndexMap = new Map<number, number>(uniqueSteps.map((st, idx) => [st, idx]));
  const stepBuckets: number[][] = uniqueSteps.map(() => []);

  let passed = 0;
  let dailyBreached = 0;
  let overallBreached = 0;
  const tradesToTarget: number[] = [];
  const endingEquities: number[] = [];
  const maxDdsPct: number[] = [];

  for (let p = 0; p < paths; p++) {
    let eq = initialEquity;
    let peakEq = initialEquity;
    let maxDd = 0;
    let dayStartEq = initialEquity;
    let outcome: 'ACTIVE' | 'PASS' | 'DAILY_BREACH' | 'OVERALL_BREACH' = 'ACTIVE';

    if (stepIndexMap.has(0)) stepBuckets[stepIndexMap.get(0)!]!.push(eq);

    for (let step = 1; step <= horizon; step++) {
      if (outcome === 'ACTIVE') {
        if ((step - 1) % tradesPerDay === 0) {
          dayStartEq = eq;
        }
        const riskUsd = eq * riskPct;
        const isWin = rng() < winProb;
        // Mild log-normal-like dispersion around avgWinR/avgLossR for realistic fat-tail jitter
        const jitter = 0.85 + rng() * 0.30;
        const delta = isWin ? riskUsd * avgWinR * jitter : -riskUsd * avgLossR * jitter;
        eq = Math.max(0, eq + delta);

        if (eq > peakEq) peakEq = eq;
        const dd = peakEq > 0 ? (peakEq - eq) / peakEq : 1;
        if (dd > maxDd) maxDd = dd;

        const dayLoss = dayStartEq > 0 ? (dayStartEq - eq) / dayStartEq : 0;
        if (dayLoss >= dailyDdLimit) {
          outcome = 'DAILY_BREACH';
          dailyBreached++;
        } else if (eq <= overallFloorUsd) {
          outcome = 'OVERALL_BREACH';
          overallBreached++;
        } else if (eq >= targetEquityUsd) {
          outcome = 'PASS';
          passed++;
          tradesToTarget.push(step);
        }
      }

      const bIdx = stepIndexMap.get(step);
      if (bIdx !== undefined) stepBuckets[bIdx]!.push(eq);
    }

    endingEquities.push(eq);
    maxDdsPct.push(maxDd * 100);
  }

  endingEquities.sort((a, b) => a - b);
  maxDdsPct.sort((a, b) => a - b);
  tradesToTarget.sort((a, b) => a - b);

  const fanCurves: MonteCarloFanPoint[] = uniqueSteps.map((step, idx) => {
    const arr = stepBuckets[idx]!;
    arr.sort((a, b) => a - b);
    return {
      step,
      p10: roundTo(percentile(arr, 0.1), 0),
      p25: roundTo(percentile(arr, 0.25), 0),
      p50: roundTo(percentile(arr, 0.5), 0),
      p75: roundTo(percentile(arr, 0.75), 0),
      p90: roundTo(percentile(arr, 0.9), 0),
    };
  });

  const passProbPct = roundTo((passed / paths) * 100, 1);
  const dailyBreachProbPct = roundTo((dailyBreached / paths) * 100, 1);
  const overallBreachProbPct = roundTo((overallBreached / paths) * 100, 1);
  const totalBreachProbPct = roundTo(((dailyBreached + overallBreached) / paths) * 100, 1);
  const stillActiveProbPct = roundTo(Math.max(0, 100 - passProbPct - totalBreachProbPct), 1);

  return {
    paths,
    horizonTrades: horizon,
    targetEquityUsd: roundTo(targetEquityUsd, 2),
    overallFloorUsd: roundTo(overallFloorUsd, 2),
    passProbPct,
    dailyBreachProbPct,
    overallBreachProbPct,
    totalBreachProbPct,
    stillActiveProbPct,
    medianTradesToTarget: tradesToTarget.length > 0 ? Math.round(percentile(tradesToTarget, 0.5)) : null,
    medianEndingEquityUsd: roundTo(percentile(endingEquities, 0.5), 2),
    p10EndingEquityUsd: roundTo(percentile(endingEquities, 0.1), 2),
    p90EndingEquityUsd: roundTo(percentile(endingEquities, 0.9), 2),
    medianMaxDdPct: roundTo(percentile(maxDdsPct, 0.5), 2),
    p95MaxDdPct: roundTo(percentile(maxDdsPct, 0.95), 2),
    fanCurves,
  };
}

export function runRiskSweepMatrix(
  baseParams: Omit<MonteCarloParams, 'riskPerTradePct'>,
  riskGrid: readonly number[] = [0.25, 0.5, 0.75, 1.0, 1.5, 2.0],
): RiskSweepRow[] {
  return riskGrid.map((riskPerTradePct, idx) => {
    const sim = runQuantMonteCarlo({
      ...baseParams,
      riskPerTradePct,
      paths: 400,
      seed: (baseParams.seed ?? 20261128) + idx * 7919,
    });
    const grade: RiskSweepRow['grade'] =
      sim.totalBreachProbPct <= 10 && sim.passProbPct >= 40
        ? 'OPTIMAL'
        : sim.totalBreachProbPct <= 25
          ? 'BALANCED'
          : sim.totalBreachProbPct <= 45
            ? 'AGGRESSIVE'
            : 'FRAGILE';
    return {
      riskPerTradePct,
      passProbPct: sim.passProbPct,
      totalBreachProbPct: sim.totalBreachProbPct,
      dailyBreachProbPct: sim.dailyBreachProbPct,
      medianMaxDdPct: sim.medianMaxDdPct,
      medianTradesToTarget: sim.medianTradesToTarget,
      grade,
    };
  });
}

export function computeQuantStressScenarios(input: StressScenarioInput): QuantStressScenario[] {
  const equity = new D(Math.max(100, input.equityUsd || 10000));
  const dailyLimit = new D(Math.max(10, input.dailyDdLimitUsd || equity.mul('0.05').toNumber()));
  const dailyUsed = new D(Math.max(0, input.dailyDdUsedUsd || 0));
  const remaining = D.max(dailyLimit.minus(dailyUsed), 0);
  const riskPerTradeUsd = equity.mul(clamp(input.riskPerTradePct, 0.1, 5)).div(100);
  const dailyVol = clamp(input.dailyVolPct ?? 1.25, 0.3, 12);
  const atrPct = clamp(input.atrPctOfPrice ?? 0.35, 0.05, 5);

  const build = (
    id: QuantStressScenario['id'],
    titleEn: string,
    titleTh: string,
    shockSummaryEn: string,
    shockSummaryTh: string,
    lossDec: Decimal,
  ): QuantStressScenario => {
    const loss = lossDec.toDecimalPlaces(2);
    const remAfter = D.max(remaining.minus(loss), 0);
    const pctBuf = remaining.gt(0)
      ? Math.min(200, loss.div(remaining).mul(100).toNumber())
      : 200;
    const posture: QuantStressScenario['posture'] =
      remaining.lte(0) || loss.gte(remaining)
        ? 'BREACH_RISK'
        : pctBuf >= 65
          ? 'CAUTION'
          : 'SURVIVES';
    return {
      id,
      titleEn,
      titleTh,
      shockSummaryEn,
      shockSummaryTh,
      estimatedLossUsd: loss.toNumber(),
      pctOfDailyBuffer: roundTo(pctBuf, 1),
      remainingBufferUsd: remAfter.toNumber(),
      posture,
    };
  };

  return [
    build(
      'vol_2sigma',
      '2σ Intraday Volatility Shock',
      'แรงเหวี่ยงผันผวน 2σ ระหว่างวัน',
      `Adverse 2σ move (~${(dailyVol * 2).toFixed(1)}% vol scaling) hits 2.0× base trade risk.`,
      `ตลาดเหวี่ยงระดับ 2σ (~${(dailyVol * 2).toFixed(1)}%) กระทบความเสี่ยง 2.0 เท่าของไม้ปกติ`,
      riskPerTradeUsd.mul('2.0'),
    ),
    build(
      'tail_3sigma',
      '3σ CPI/FOMC Fat-Tail Spike',
      'ข่าวแดง CPI/FOMC หางอ้วน 3σ + Slippage',
      'Gap & liquidity vacuum around red-folder release causes ~3.4× base risk impact.',
      'สภาพคล่องหายช่วงข่าวแดงทำให้โดน slippage รวมประมาณ 3.4 เท่าของความเสี่ยงต่อไม้',
      riskPerTradeUsd.mul('3.4'),
    ),
    build(
      'streak_5l',
      '5 Consecutive Full-Stop Losses',
      'ขาดทุนเต็ม Stop-Loss ติดต่อกัน 5 ไม้',
      'Statistical drawdown cluster of 5 full -1R stops inside one session.',
      'ช่วงแพ้ติดกัน 5 ไม้เต็ม -1R ในเซสชันเดียว',
      riskPerTradeUsd.mul('5.0'),
    ),
    build(
      'slippage_shock',
      'Spread & Slippage ×2.5 Cost Drag',
      'สเปรดถ่าง + Slippage ×2.5 เท่า',
      'Widened rollover/session-open spreads adding ~1.65× stop-loss slippage on 2 stops.',
      'สเปรดถ่างช่วงเปลี่ยนวัน/เปิดตลาด ทำให้ต้นทุนขาดทุน 2 ไม้เพิ่มเป็น 1.65 เท่า',
      riskPerTradeUsd.mul('2.65'),
    ),
    build(
      'atr_expansion',
      '1.5× ATR Adverse Stop-Hunt',
      'ATR ขยายตัว 1.5 เท่า กวาด Stop-Loss',
      `Sudden ATR expansion (${atrPct.toFixed(2)}% price/bar) triggers 1.5× single-idea adverse fill.`,
      `ความผันผวน ATR ขยายตัวฉับพลัน (${atrPct.toFixed(2)}%/แท่ง) กระทบ 1.5 เท่าของความเสี่ยงต่อไม้`,
      riskPerTradeUsd.mul('1.5'),
    ),
  ];
}

export function formatQuantDossierTelegramHtml(params: {
  lang: DeskLanguage;
  accountName: string;
  symbol?: string;
  timeframe?: string;
  hurstExponent?: number | null;
  hurstLabel?: string;
  cvar99Pct?: number | null;
  excessKurtosis?: number | null;
  volatilityRegime?: string;
  edge?: JournalQuantEdge;
  monteCarlo?: MonteCarloResult;
  worstStress?: QuantStressScenario;
  dailyDdUsedPct?: number;
  privacyMasked?: boolean;
}): string {
  const { lang, accountName, privacyMasked = false } = params;
  const header =
    lang === 'th'
      ? `🧪 <b>TALLYNX QUANT LAB — รายงานความเสี่ยงเชิงปริมาณ</b>`
      : `🧪 <b>TALLYNX QUANT LAB — QUANTITATIVE RISK DOSSIER</b>`;

  const lines = [
    header,
    '',
    `<b>${lang === 'th' ? 'พอร์ต' : 'Account'}:</b> ${escapeTelegramHtml(accountName)}` +
      (params.symbol ? ` · <code>${escapeTelegramHtml(params.symbol)} ${escapeTelegramHtml(params.timeframe || '')}</code>` : ''),
  ];

  if (typeof params.dailyDdUsedPct === 'number' && Number.isFinite(params.dailyDdUsedPct)) {
    lines.push(`🛡️ <b>Daily Risk Gauge:</b> <code>${renderAsciiRiskGauge(params.dailyDdUsedPct)}</code>`);
  }

  if (params.volatilityRegime || params.hurstExponent != null || params.cvar99Pct != null) {
    lines.push(
      '',
      `<b>${lang === 'th' ? 'โครงสร้างตลาด & Tail Risk' : 'Market Microstructure & Tail Risk'}:</b>`,
    );
    if (params.volatilityRegime) {
      lines.push(`• <b>Regime:</b> <code>${escapeTelegramHtml(params.volatilityRegime)}</code>`);
    }
    if (typeof params.hurstExponent === 'number') {
      lines.push(`• <b>Hurst (H):</b> <code>${params.hurstExponent.toFixed(2)}</code> (${escapeTelegramHtml(params.hurstLabel || 'REGIME')})`);
    }
    if (typeof params.cvar99Pct === 'number') {
      lines.push(`• <b>1D CVaR (99% Tail ES):</b> <code>${params.cvar99Pct.toFixed(2)}%</code>`);
    }
    if (typeof params.excessKurtosis === 'number') {
      lines.push(`• <b>Excess Kurtosis:</b> <code>${params.excessKurtosis.toFixed(2)}</code>`);
    }
  }

  if (params.edge) {
    lines.push(
      '',
      `<b>${lang === 'th' ? 'สถิติ Edge & Kelly Sizing' : 'Journal Edge & Kelly Calibration'}:</b>`,
      `• <b>Expectancy:</b> <code>${params.edge.expectancyR >= 0 ? '+' : ''}${params.edge.expectancyR.toFixed(2)}R</code> | <b>PF:</b> <code>${params.edge.profitFactor.toFixed(2)}</code>`,
      `• <b>Sharpe / Sortino:</b> <code>${params.edge.sharpeRatio.toFixed(2)}</code> / <code>${params.edge.sortinoRatio.toFixed(2)}</code>`,
      `• <b>Quarter-Kelly Safe Cap:</b> <code>${params.edge.quarterKellyPct.toFixed(2)}%</code> (Full: ${params.edge.fullKellyPct.toFixed(2)}%)`,
    );
  }

  if (params.monteCarlo) {
    const mc = params.monteCarlo;
    lines.push(
      '',
      `<b>${lang === 'th' ? `Monte Carlo (${mc.paths} เส้นทาง · ${mc.horizonTrades} ไม้)` : `Monte Carlo (${mc.paths} Paths · ${mc.horizonTrades} Trades)`}:</b>`,
      `• <b>${lang === 'th' ? 'โอกาสถึงเป้า (Modeled)' : 'Modeled Target Hit'}:</b> <code>${mc.passProbPct.toFixed(1)}%</code>`,
      `• <b>${lang === 'th' ? 'โอกาสชนเพดาน DD รวม' : 'Combined Breach Risk'}:</b> <code>${mc.totalBreachProbPct.toFixed(1)}%</code> (Daily ${mc.dailyBreachProbPct.toFixed(1)}%)`,
      `• <b>P95 Worst Drawdown:</b> <code>${mc.p95MaxDdPct.toFixed(1)}%</code>`,
    );
  }

  if (params.worstStress) {
    const st = params.worstStress;
    const lossText = privacyMasked ? '[masked]' : `$${st.estimatedLossUsd.toFixed(2)}`;
    lines.push(
      '',
      `<b>${lang === 'th' ? 'Stress Test ที่รุนแรงสุด' : 'Peak Stress Scenario'}:</b>`,
      `• ${escapeTelegramHtml(lang === 'th' ? st.titleTh : st.titleEn)}: <code>${lossText}</code> (${st.pctOfDailyBuffer.toFixed(0)}% buffer · <b>${st.posture}</b>)`,
    );
  }

  lines.push(
    '',
    lang === 'th'
      ? '<i>แบบจำลองทางสถิติเพื่อการบริหารความเสี่ยงเท่านั้น ไม่ใช่สัญญาณซื้อขายหรือคำรับรองผลลัพธ์</i>'
      : '<i>Statistical risk modeling only — not financial advice, trade signals, or an outcome promise.</i>',
  );
  return lines.join('\n');
}
