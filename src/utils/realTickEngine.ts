import Decimal from 'decimal.js';
import type { MarketCandle } from '../types/ghr.js';
import { asRecord } from './aiProviderConfig.js';

export type RealTickSourceKind =
  | 'MT5_BROKER'
  | 'BINANCE_WS'
  | 'TWELVEDATA_WS'
  | 'SWISSQUOTE_BBO'
  | 'DATABENTO';

export interface RealTick {
  symbol: string;
  bid: number;
  ask: number;
  mid: number;
  spread: number;
  spreadPips: number;
  volume: number;
  tsMs: number;
  source: string;
  sourceKind: RealTickSourceKind;
  latencyMs?: number;
}

export interface RealTickTelemetrySummary {
  latest: RealTick | null;
  ticksPerSec: number;
  avgSpreadPips: number;
  sampleCount: number;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const TIMEFRAME_MS: Readonly<Record<string, number>> = {
  '5m': 5 * MINUTE_MS,
  '15m': 15 * MINUTE_MS,
  '1h': HOUR_MS,
  '4h': 4 * HOUR_MS,
  '1d': DAY_MS,
};

const TWELVE_DATA_SYMBOLS: Readonly<Record<string, string>> = {
  XAUUSD: 'XAU/USD',
  EURUSD: 'EUR/USD',
  GBPUSD: 'GBP/USD',
  USDJPY: 'USD/JPY',
  BTCUSD: 'BTC/USD',
  NAS100: 'NDX',
  US30: 'DJI',
};

const TWELVE_DATA_TO_CANONICAL: Readonly<Record<string, string>> = {
  'XAU/USD': 'XAUUSD',
  'EUR/USD': 'EURUSD',
  'GBP/USD': 'GBPUSD',
  'USD/JPY': 'USDJPY',
  'BTC/USD': 'BTCUSD',
  NDX: 'NAS100',
  DJI: 'US30',
};

function positiveNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function nonNegativeNumber(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : 0;
  }
  if (typeof value === 'string') {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }
  return 0;
}

function normalizeEpochMs(value: unknown, fallbackNowMs: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.trunc(value * 1000) : Math.trunc(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return fallbackNowMs;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric < 1e12 ? Math.trunc(numeric * 1000) : Math.trunc(numeric);
    }
    const parsedIso = Date.parse(trimmed);
    if (Number.isFinite(parsedIso) && parsedIso > 0) return parsedIso;
  }
  return fallbackNowMs;
}

/** Normalizes broker suffixes and slashes (e.g. XAUUSDm, XAU/USD, BTCUSDT -> XAUUSD, BTCUSD). */
export function normalizeMarketSymbol(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const upper = raw.trim().toUpperCase();
  if (!upper) return '';
  const direct = TWELVE_DATA_TO_CANONICAL[upper];
  if (direct) return direct;
  const compact = upper.replace(/[^A-Z0-9]/g, '');
  if (compact.startsWith('XAUUSD') || compact.startsWith('GOLD')) return 'XAUUSD';
  if (compact.startsWith('EURUSD')) return 'EURUSD';
  if (compact.startsWith('GBPUSD')) return 'GBPUSD';
  if (compact.startsWith('USDJPY')) return 'USDJPY';
  if (compact.startsWith('BTCUSDT') || compact.startsWith('BTCUSD')) return 'BTCUSD';
  if (compact.startsWith('NAS100') || compact.startsWith('USTEC') || compact.startsWith('US100') || compact === 'NDX') {
    return 'NAS100';
  }
  if (compact.startsWith('US30') || compact.startsWith('DJ30') || compact.startsWith('WS30') || compact === 'DJI') {
    return 'US30';
  }
  return compact;
}

export function timeframeToMs(tf: string): number {
  const key = tf.trim().toLowerCase();
  return TIMEFRAME_MS[key] ?? TIMEFRAME_MS['15m'];
}

export function toTwelveDataSymbol(symbol: string): string {
  const canonical = normalizeMarketSymbol(symbol);
  if (TWELVE_DATA_SYMBOLS[canonical]) return TWELVE_DATA_SYMBOLS[canonical];
  if (/^[A-Z]{6}$/.test(canonical)) {
    return `${canonical.slice(0, 3)}/${canonical.slice(3)}`;
  }
  return canonical || symbol.trim().toUpperCase();
}

export function calculateSpreadPips(symbol: string, bid: number, ask: number): number {
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0) return 0;
  const diff = new Decimal(ask).minus(bid);
  if (diff.lte(0)) return 0;
  const canonical = normalizeMarketSymbol(symbol);
  let pipSize = new Decimal('0.0001');
  if (canonical === 'XAUUSD' || canonical === 'XAGUSD') {
    pipSize = new Decimal('0.1');
  } else if (canonical.endsWith('JPY')) {
    pipSize = new Decimal('0.01');
  } else if (canonical === 'BTCUSD' || canonical === 'NAS100' || canonical === 'US30') {
    pipSize = new Decimal('1');
  }
  return diff.div(pipSize).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();
}

function formatCandleTimeLabel(bucketTs: number, timeframe: string): string {
  const iso = new Date(bucketTs).toISOString();
  return timeframe.trim().toLowerCase() === '1d'
    ? iso.slice(5, 10)
    : `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;
}

/**
 * Purely folds a live RealTick onto an existing chronological OHLCV candle array,
 * updating the live bar or opening a new bucket candle on timeframe rollover.
 */
export function applyTickToCandles(
  candles: readonly MarketCandle[],
  tick: RealTick,
  timeframe: string,
  maxBars = 240,
): MarketCandle[] {
  const cap = Number.isFinite(maxBars) && maxBars > 0 ? Math.trunc(maxBars) : 240;
  const base = candles.map((c) => ({ ...c }));
  if (!Number.isFinite(tick.mid) || tick.mid <= 0 || !Number.isFinite(tick.tsMs) || tick.tsMs <= 0) {
    return base.length > cap ? base.slice(-cap) : base;
  }

  const tfMs = timeframeToMs(timeframe);
  const bucketTs = Math.floor(tick.tsMs / tfMs) * tfMs;
  const tickVol = Number.isFinite(tick.volume) && tick.volume > 0 ? tick.volume : 0;

  if (base.length === 0) {
    return [
      {
        ts: bucketTs,
        timeLabel: formatCandleTimeLabel(bucketTs, timeframe),
        open: tick.mid,
        high: tick.mid,
        low: tick.mid,
        close: tick.mid,
        volume: tickVol,
      },
    ];
  }

  const lastIndex = base.length - 1;
  const last = base[lastIndex];
  const lastBucketTs = Math.floor(last.ts / tfMs) * tfMs;

  if (bucketTs < lastBucketTs) {
    return base.length > cap ? base.slice(-cap) : base;
  }

  if (bucketTs === lastBucketTs) {
    base[lastIndex] = {
      ...last,
      high: Math.max(last.high, tick.mid),
      low: Math.min(last.low, tick.mid),
      close: tick.mid,
      volume: (last.volume ?? 0) + tickVol,
    };
  } else {
    base.push({
      ts: bucketTs,
      timeLabel: formatCandleTimeLabel(bucketTs, timeframe),
      open: tick.mid,
      high: tick.mid,
      low: tick.mid,
      close: tick.mid,
      volume: tickVol,
    });
  }

  return base.length > cap ? base.slice(-cap) : base;
}

export function normalizeMt5LiveTick(raw: unknown, defaultBroker?: string): RealTick | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const symbol = normalizeMarketSymbol(obj.symbol ?? obj.sym ?? obj.instrument);
  if (!symbol) return null;

  const rawBid = positiveNumber(obj.bid);
  const rawAsk = positiveNumber(obj.ask);
  const rawLast = positiveNumber(obj.last ?? obj.price ?? obj.mid);

  let bid: number;
  let ask: number;
  if (rawBid !== null && rawAsk !== null) {
    if (rawAsk < rawBid) return null;
    bid = rawBid;
    ask = rawAsk;
  } else if (rawLast !== null) {
    bid = rawLast;
    ask = rawLast;
  } else {
    return null;
  }

  const decBid = new Decimal(bid);
  const decAsk = new Decimal(ask);
  const mid = decBid.plus(decAsk).div(2).toNumber();
  const spread = decAsk.minus(decBid).toNumber();
  const nowMs = Date.now();
  const tsMs = normalizeEpochMs(obj.tsMs ?? obj.timeMsc ?? obj.time_msc ?? obj.timestamp ?? obj.time, nowMs);
  const volume = nonNegativeNumber(obj.volume ?? obj.tickVolume ?? obj.volumeReal ?? obj.volume_real);
  const brokerRaw = typeof obj.broker === 'string' && obj.broker.trim()
    ? obj.broker.trim()
    : typeof obj.source === 'string' && obj.source.trim()
      ? obj.source.trim()
      : defaultBroker?.trim();
  const source = brokerRaw
    ? brokerRaw.startsWith('MT5') ? brokerRaw : `MT5 Broker (${brokerRaw})`
    : 'MT5 Live Bridge Broker';
  const latencyRaw = typeof obj.latencyMs === 'number' && Number.isFinite(obj.latencyMs) && obj.latencyMs >= 0
    ? Math.trunc(obj.latencyMs)
    : undefined;

  return {
    symbol,
    bid,
    ask,
    mid,
    spread,
    spreadPips: calculateSpreadPips(symbol, bid, ask),
    volume,
    tsMs,
    source,
    sourceKind: 'MT5_BROKER',
    ...(latencyRaw !== undefined ? { latencyMs: latencyRaw } : {}),
  };
}

export function parseBinanceStreamMessage(raw: unknown): RealTick | null {
  let root = asRecord(raw);
  if (!root && typeof raw === 'string') {
    try {
      root = asRecord(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  if (!root) return null;

  const streamName = typeof root.stream === 'string' ? root.stream : '';
  const payload = asRecord(root.data) ?? root;
  const symbol = normalizeMarketSymbol(payload.s ?? (streamName ? streamName.split('@')[0] : ''));
  if (!symbol) return null;

  const nowMs = Date.now();

  // @bookTicker payload: { u, s, b, B, a, A }
  const b = positiveNumber(payload.b);
  const a = positiveNumber(payload.a);
  if (b !== null && a !== null && a >= b) {
    const decBid = new Decimal(b);
    const decAsk = new Decimal(a);
    const tsMs = normalizeEpochMs(payload.E ?? payload.T, nowMs);
    return {
      symbol,
      bid: b,
      ask: a,
      mid: decBid.plus(decAsk).div(2).toNumber(),
      spread: decAsk.minus(decBid).toNumber(),
      spreadPips: calculateSpreadPips(symbol, b, a),
      volume: 0,
      tsMs,
      source: 'Binance Official WebSocket',
      sourceKind: 'BINANCE_WS',
      latencyMs: Math.max(0, nowMs - tsMs),
    };
  }

  // @trade payload: { e: 'trade', E, s, p, q, T }
  const price = positiveNumber(payload.p);
  if (price !== null && (payload.e === 'trade' || streamName.includes('@trade') || payload.q !== undefined)) {
    const tsMs = normalizeEpochMs(payload.T ?? payload.E, nowMs);
    return {
      symbol,
      bid: price,
      ask: price,
      mid: price,
      spread: 0,
      spreadPips: 0,
      volume: nonNegativeNumber(payload.q),
      tsMs,
      source: 'Binance Official WebSocket',
      sourceKind: 'BINANCE_WS',
      latencyMs: Math.max(0, nowMs - tsMs),
    };
  }

  return null;
}

export function parseTwelveDataStreamMessage(raw: unknown, requestedSymbol: string): RealTick | null {
  let obj = asRecord(raw);
  if (!obj && typeof raw === 'string') {
    try {
      obj = asRecord(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  if (!obj) return null;
  if (obj.event !== 'price') return null;

  const expectedCanonical = normalizeMarketSymbol(requestedSymbol);
  const incomingCanonical = normalizeMarketSymbol(obj.symbol);
  if (!expectedCanonical || !incomingCanonical || incomingCanonical !== expectedCanonical) {
    return null;
  }

  const rawBid = positiveNumber(obj.bid);
  const rawAsk = positiveNumber(obj.ask);
  const rawPrice = positiveNumber(obj.price);

  let bid: number;
  let ask: number;
  if (rawBid !== null && rawAsk !== null && rawAsk >= rawBid) {
    bid = rawBid;
    ask = rawAsk;
  } else if (rawPrice !== null) {
    bid = rawPrice;
    ask = rawPrice;
  } else {
    return null;
  }

  const decBid = new Decimal(bid);
  const decAsk = new Decimal(ask);
  const nowMs = Date.now();
  const tsMs = normalizeEpochMs(obj.timestamp, nowMs);
  const volume = nonNegativeNumber(obj.volume ?? obj.last_volume);

  return {
    symbol: expectedCanonical,
    bid,
    ask,
    mid: decBid.plus(decAsk).div(2).toNumber(),
    spread: decAsk.minus(decBid).toNumber(),
    spreadPips: calculateSpreadPips(expectedCanonical, bid, ask),
    volume,
    tsMs,
    source: 'Twelve Data Official WebSocket',
    sourceKind: 'TWELVEDATA_WS',
    latencyMs: Math.max(0, nowMs - tsMs),
  };
}

export function computeRealTickTelemetry(
  ticks: readonly RealTick[],
  nowMs: number,
): RealTickTelemetrySummary {
  if (ticks.length === 0) {
    return { latest: null, ticksPerSec: 0, avgSpreadPips: 0, sampleCount: 0 };
  }

  let latest: RealTick | null = null;
  let spreadSum = new Decimal(0);
  let spreadCount = 0;
  const windowStart = nowMs - 10_000;
  const windowEnd = nowMs + 5_000;
  let recentCount = 0;
  let oldestRecentTs = Infinity;

  for (const tick of ticks) {
    if (!Number.isFinite(tick.tsMs) || tick.tsMs <= 0) continue;
    if (!latest || tick.tsMs >= latest.tsMs) {
      latest = tick;
    }
    if (Number.isFinite(tick.spreadPips) && tick.spreadPips >= 0) {
      spreadSum = spreadSum.plus(tick.spreadPips);
      spreadCount++;
    }
    if (tick.tsMs >= windowStart && tick.tsMs <= windowEnd) {
      recentCount++;
      if (tick.tsMs < oldestRecentTs) oldestRecentTs = tick.tsMs;
    }
  }

  let ticksPerSec = 0;
  if (recentCount === 1) {
    ticksPerSec = 0.1;
  } else if (recentCount > 1) {
    const spanSec = Math.max(1, Math.min(10, (nowMs - oldestRecentTs) / 1000));
    ticksPerSec = new Decimal(recentCount).div(spanSec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();
  }

  const avgSpreadPips = spreadCount > 0
    ? spreadSum.div(spreadCount).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber()
    : 0;

  return {
    latest,
    ticksPerSec,
    avgSpreadPips,
    sampleCount: ticks.length,
  };
}
