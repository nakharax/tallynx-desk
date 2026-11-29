import assert from 'node:assert/strict';
import test from 'node:test';
import type { MarketCandle } from '../types/ghr.ts';
import {
  AI_HEADERS,
  buildTwelveDataRequestHeaders,
  isTwelveDataConnected,
} from './aiProviderConfig.ts';
import {
  getTwelveDataRequestHeaders,
  loadByokCredentials,
  saveByokCredentials,
} from './byokStorage.ts';
import {
  applyTickToCandles,
  calculateSpreadPips,
  computeRealTickTelemetry,
  normalizeMarketSymbol,
  normalizeMt5LiveTick,
  parseBinanceStreamMessage,
  parseTwelveDataStreamMessage,
  timeframeToMs,
  toTwelveDataSymbol,
  type RealTick,
} from './realTickEngine.ts';

test('timeframeToMs maps all supported intervals and falls back to 15m', () => {
  assert.equal(timeframeToMs('5m'), 300_000);
  assert.equal(timeframeToMs('15m'), 900_000);
  assert.equal(timeframeToMs('1h'), 3_600_000);
  assert.equal(timeframeToMs('4h'), 14_400_000);
  assert.equal(timeframeToMs('1d'), 86_400_000);
  assert.equal(timeframeToMs('unknown'), 900_000);
});

test('toTwelveDataSymbol maps Desk symbols to official Twelve Data tickers', () => {
  assert.equal(toTwelveDataSymbol('XAUUSD'), 'XAU/USD');
  assert.equal(toTwelveDataSymbol('EURUSD'), 'EUR/USD');
  assert.equal(toTwelveDataSymbol('GBPUSD'), 'GBP/USD');
  assert.equal(toTwelveDataSymbol('USDJPY'), 'USD/JPY');
  assert.equal(toTwelveDataSymbol('BTCUSD'), 'BTC/USD');
  assert.equal(toTwelveDataSymbol('NAS100'), 'NDX');
  assert.equal(toTwelveDataSymbol('US30'), 'DJI');
  assert.equal(normalizeMarketSymbol('XAUUSD.raw'), 'XAUUSD');
  assert.equal(normalizeMarketSymbol('BTCUSDT'), 'BTCUSD');
});

test('calculateSpreadPips uses Decimal precision for XAU, FX, JPY, and Indices/Crypto', () => {
  assert.equal(calculateSpreadPips('XAUUSD', 2742.10, 2742.35), 2.5);
  assert.equal(calculateSpreadPips('EURUSD', 1.08450, 1.08462), 1.2);
  assert.equal(calculateSpreadPips('USDJPY', 154.120, 154.135), 1.5);
  assert.equal(calculateSpreadPips('BTCUSD', 95100.5, 95102.0), 1.5);
  assert.equal(calculateSpreadPips('US30', 44200, 44203.5), 3.5);
  assert.equal(calculateSpreadPips('XAUUSD', 2742.5, 2742.0), 0);
});

test('applyTickToCandles updates the active bar OHLCV and rolls over cleanly on a new bucket', () => {
  const baseTs = Date.UTC(2026, 10, 28, 12, 0, 0);
  const initial: MarketCandle[] = [
    { ts: baseTs, timeLabel: '11-28 12:00', open: 2740, high: 2741, low: 2739, close: 2740.5, volume: 10 },
  ];

  const intraBarTick: RealTick = {
    symbol: 'XAUUSD',
    bid: 2742.0,
    ask: 2742.4,
    mid: 2742.2,
    spread: 0.4,
    spreadPips: 4,
    volume: 3,
    tsMs: baseTs + 2 * 60_000,
    source: 'Swissquote Institutional BBO',
    sourceKind: 'SWISSQUOTE_BBO',
  };

  const updated = applyTickToCandles(initial, intraBarTick, '5m');
  assert.equal(updated.length, 1);
  assert.equal(updated[0].open, 2740);
  assert.equal(updated[0].high, 2742.2);
  assert.equal(updated[0].low, 2739);
  assert.equal(updated[0].close, 2742.2);
  assert.equal(updated[0].volume, 13);
  // Input array remains immutable
  assert.equal(initial[0].close, 2740.5);

  // Rollover into next 5m bucket
  const nextBucketTick: RealTick = {
    ...intraBarTick,
    bid: 2743.0,
    ask: 2743.2,
    mid: 2743.1,
    volume: 2,
    tsMs: baseTs + 5 * 60_000 + 10_000,
  };
  const rolled = applyTickToCandles(updated, nextBucketTick, '5m', 2);
  assert.equal(rolled.length, 2);
  assert.equal(rolled[1].ts, baseTs + 5 * 60_000);
  assert.equal(rolled[1].open, 2743.1);
  assert.equal(rolled[1].high, 2743.1);
  assert.equal(rolled[1].low, 2743.1);
  assert.equal(rolled[1].close, 2743.1);
  assert.equal(rolled[1].volume, 2);

  // Max bars trimming
  const thirdBucketTick: RealTick = {
    ...intraBarTick,
    mid: 2745.0,
    tsMs: baseTs + 10 * 60_000,
  };
  const trimmed = applyTickToCandles(rolled, thirdBucketTick, '5m', 2);
  assert.equal(trimmed.length, 2);
  assert.equal(trimmed[0].ts, baseTs + 5 * 60_000);
  assert.equal(trimmed[1].ts, baseTs + 10 * 60_000);

  // Stale tick before last bucket is ignored
  const staleTick: RealTick = { ...intraBarTick, mid: 2700, tsMs: baseTs };
  const ignored = applyTickToCandles(trimmed, staleTick, '5m', 2);
  assert.equal(ignored[1].close, 2745.0);
});

test('normalizeMt5LiveTick parses valid MT5 broker payloads and rejects inverted or empty ticks', () => {
  const tick = normalizeMt5LiveTick(
    { symbol: 'XAUUSD.m', bid: 2740.10, ask: 2740.30, volume: 12, time: 1764331200 },
    'FundedNext-Server',
  );
  assert.ok(tick);
  assert.equal(tick.symbol, 'XAUUSD');
  assert.equal(tick.mid, 2740.2);
  assert.equal(tick.spread, 0.2);
  assert.equal(tick.spreadPips, 2);
  assert.equal(tick.tsMs, 1764331200_000);
  assert.equal(tick.sourceKind, 'MT5_BROKER');
  assert.equal(tick.source, 'MT5 Broker (FundedNext-Server)');

  assert.equal(normalizeMt5LiveTick({ symbol: 'XAUUSD', bid: 2741, ask: 2740 }), null);
  assert.equal(normalizeMt5LiveTick({ bid: 2740, ask: 2741 }), null);
});

test('parseBinanceStreamMessage handles both @bookTicker and @trade combined streams', () => {
  const bookTick = parseBinanceStreamMessage({
    stream: 'btcusdt@bookTicker',
    data: { u: 1001, s: 'BTCUSDT', b: '95100.00', B: '1.2', a: '95101.50', A: '0.8' },
  });
  assert.ok(bookTick);
  assert.equal(bookTick.symbol, 'BTCUSD');
  assert.equal(bookTick.bid, 95100);
  assert.equal(bookTick.ask, 95101.5);
  assert.equal(bookTick.mid, 95100.75);
  assert.equal(bookTick.spreadPips, 1.5);
  assert.equal(bookTick.sourceKind, 'BINANCE_WS');

  const tradeTick = parseBinanceStreamMessage(
    JSON.stringify({
      stream: 'btcusdt@trade',
      data: { e: 'trade', E: 1764331201000, s: 'BTCUSDT', p: '95105.25', q: '0.45', T: 1764331200900 },
    }),
  );
  assert.ok(tradeTick);
  assert.equal(tradeTick.symbol, 'BTCUSD');
  assert.equal(tradeTick.mid, 95105.25);
  assert.equal(tradeTick.volume, 0.45);
  assert.equal(tradeTick.tsMs, 1764331200900);
  assert.equal(tradeTick.sourceKind, 'BINANCE_WS');
});

test('parseTwelveDataStreamMessage filters non-price events and mismatched symbols', () => {
  assert.equal(parseTwelveDataStreamMessage({ event: 'heartbeat' }, 'XAUUSD'), null);
  assert.equal(
    parseTwelveDataStreamMessage({ event: 'price', symbol: 'EUR/USD', price: 1.085, timestamp: 1764331200 }, 'XAUUSD'),
    null,
  );

  const goldTick = parseTwelveDataStreamMessage(
    {
      event: 'price',
      symbol: 'XAU/USD',
      price: 2744.5,
      bid: 2744.4,
      ask: 2744.6,
      timestamp: 1764331200,
    },
    'XAUUSD',
  );
  assert.ok(goldTick);
  assert.equal(goldTick.symbol, 'XAUUSD');
  assert.equal(goldTick.mid, 2744.5);
  assert.equal(goldTick.spreadPips, 2);
  assert.equal(goldTick.tsMs, 1764331200_000);
  assert.equal(goldTick.sourceKind, 'TWELVEDATA_WS');

  const ndxTick = parseTwelveDataStreamMessage(
    { event: 'price', symbol: 'NDX', price: 21100.5, timestamp: 1764331205 },
    'NAS100',
  );
  assert.ok(ndxTick);
  assert.equal(ndxTick.symbol, 'NAS100');
  assert.equal(ndxTick.mid, 21100.5);
});

test('computeRealTickTelemetry calculates latest tick, ticksPerSec, avgSpreadPips, and sampleCount', () => {
  const now = 1_764_331_210_000;
  const makeTick = (offsetMs: number, spreadPips: number): RealTick => ({
    symbol: 'XAUUSD',
    bid: 2740,
    ask: 2740 + spreadPips * 0.1,
    mid: 2740 + spreadPips * 0.05,
    spread: spreadPips * 0.1,
    spreadPips,
    volume: 1,
    tsMs: now - offsetMs,
    source: 'Swissquote Institutional BBO',
    sourceKind: 'SWISSQUOTE_BBO',
  });

  const summary = computeRealTickTelemetry(
    [makeTick(4000, 2.0), makeTick(3000, 2.5), makeTick(2000, 3.0), makeTick(1000, 2.5)],
    now,
  );
  assert.equal(summary.sampleCount, 4);
  assert.equal(summary.avgSpreadPips, 2.5);
  assert.equal(summary.ticksPerSec, 1);
  assert.equal(summary.latest?.tsMs, now - 1000);

  const empty = computeRealTickTelemetry([], now);
  assert.deepEqual(empty, { latest: null, ticksPerSec: 0, avgSpreadPips: 0, sampleCount: 0 });
});

test('Twelve Data BYOK key validation and storage helpers enforce 16-64 clean characters', () => {
  const sampleCredential = `td_test_${'a'.repeat(20)}`;
  assert.deepEqual(buildTwelveDataRequestHeaders(sampleCredential), { [AI_HEADERS.twelveData]: sampleCredential });
  assert.equal(isTwelveDataConnected(sampleCredential), true);
  assert.deepEqual(buildTwelveDataRequestHeaders('short'), {});
  assert.deepEqual(buildTwelveDataRequestHeaders('invalid key with spaces 123456'), {});
  assert.equal(isTwelveDataConnected('a'.repeat(65)), false);

  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
  };
  saveByokCredentials('trader-1', { ...loadByokCredentials('trader-1', storage), twelveDataKey: sampleCredential }, storage);
  assert.equal(loadByokCredentials('trader-1', storage).twelveDataKey, sampleCredential);
  assert.deepEqual(buildTwelveDataRequestHeaders(loadByokCredentials('trader-1', storage).twelveDataKey), {
    [AI_HEADERS.twelveData]: sampleCredential,
  });
  // Verify getTwelveDataRequestHeaders falls back cleanly when global localStorage is unset
  assert.deepEqual(getTwelveDataRequestHeaders('nonexistent-uid'), {});
});
