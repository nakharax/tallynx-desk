import { useEffect, useMemo, useRef, useState } from 'react';
import type { MarketCandle } from '../types/ghr';
import { AI_HEADERS, asRecord, buildTwelveDataRequestHeaders } from '../utils/aiProviderConfig';
import {
  applyTickToCandles,
  computeRealTickTelemetry,
  normalizeMarketSymbol,
  parseBinanceStreamMessage,
  parseTwelveDataStreamMessage,
  toTwelveDataSymbol,
  type RealTick,
} from '../utils/realTickEngine';

export type RealTickStreamStatus = 'LIVE' | 'CONNECTING' | 'AWAITING_FEED';

export interface UseRealTickStreamOptions {
  symbol: string;
  timeframe: string;
  enabled?: boolean;
  twelveDataKey?: string;
  mt5ApiKey?: string;
  pollIntervalMs?: number;
}

export interface UseRealTickStreamResult {
  latestTick: RealTick | null;
  tickCandles: MarketCandle[];
  ticksPerSec: number;
  avgSpreadPips: number;
  status: RealTickStreamStatus;
  error: string | null;
}

const MAX_RECENT_TICKS = 300;
const BINANCE_BTC_WS_URL = 'wss://stream.binance.com:9443/stream?streams=btcusdt@bookTicker/btcusdt@trade';

function parseServerRealTick(raw: unknown): RealTick | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  if (
    typeof obj.symbol !== 'string' ||
    typeof obj.bid !== 'number' ||
    typeof obj.ask !== 'number' ||
    typeof obj.mid !== 'number' ||
    typeof obj.spread !== 'number' ||
    typeof obj.spreadPips !== 'number' ||
    typeof obj.volume !== 'number' ||
    typeof obj.tsMs !== 'number' ||
    typeof obj.source !== 'string' ||
    typeof obj.sourceKind !== 'string'
  ) {
    return null;
  }
  return obj as unknown as RealTick;
}

export function useRealTickStream({
  symbol,
  timeframe,
  enabled = true,
  twelveDataKey,
  mt5ApiKey,
  pollIntervalMs = 2_000,
}: UseRealTickStreamOptions): UseRealTickStreamResult {
  const canonicalSymbol = normalizeMarketSymbol(symbol) || 'XAUUSD';
  const cleanTwelveKey = buildTwelveDataRequestHeaders(twelveDataKey)[AI_HEADERS.twelveData];
  const cleanMt5Key = mt5ApiKey?.trim() || undefined;

  const [ticks, setTicks] = useState<RealTick[]>([]);
  const [tickCandles, setTickCandles] = useState<MarketCandle[]>([]);
  const [status, setStatus] = useState<RealTickStreamStatus>('CONNECTING');
  const [error, setError] = useState<string | null>(null);
  const [clockMs, setClockMs] = useState<number>(() => Date.now());
  const timeframeRef = useRef<string>(timeframe);
  timeframeRef.current = timeframe;

  // Rebuild tick candles when timeframe changes while keeping current symbol ticks
  useEffect(() => {
    setTickCandles((prev) => {
      if (ticks.length === 0) return prev.length === 0 ? prev : [];
      let rebuilt: MarketCandle[] = [];
      for (const tick of ticks) {
        rebuilt = applyTickToCandles(rebuilt, tick, timeframe, 240);
      }
      return rebuilt;
    });
    // Only re-fold when timeframe changes (ticks updates are folded incrementally below)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeframe]);

  useEffect(() => {
    if (!enabled) {
      setStatus('AWAITING_FEED');
      return;
    }

    let cancelled = false;
    setTicks([]);
    setTickCandles([]);
    setError(null);
    setStatus('CONNECTING');

    const pushTick = (tick: RealTick) => {
      if (cancelled) return;
      const now = Date.now();
      setClockMs(now);
      setStatus('LIVE');
      setError(null);
      setTicks((prev) => {
        const next = [...prev, tick];
        return next.length > MAX_RECENT_TICKS ? next.slice(-MAX_RECENT_TICKS) : next;
      });
      setTickCandles((prev) => applyTickToCandles(prev, tick, timeframeRef.current, 240));
    };

    const requestHeaders: Record<string, string> = {
      ...(cleanTwelveKey ? { [AI_HEADERS.twelveData]: cleanTwelveKey } : {}),
      ...(cleanMt5Key ? { 'X-TallyNX-Api-Key': cleanMt5Key } : {}),
    };

    let activeAbort: AbortController | null = null;
    let pollTimer: number | null = null;
    let reconnectTimer: number | null = null;
    let socket: WebSocket | null = null;
    let pollingStopped = false;

    const clearPoll = () => {
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
      activeAbort?.abort();
      activeAbort = null;
    };

    const startPolling = () => {
      clearPoll();
      const pollOnce = async () => {
        if (cancelled || pollingStopped) return;
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
        if (activeAbort) return;
        const controller = new AbortController();
        activeAbort = controller;
        try {
          const resp = await fetch(`/api/market/real-tick?symbol=${encodeURIComponent(canonicalSymbol)}`, {
            headers: requestHeaders,
            cache: 'no-store',
            redirect: 'error',
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]),
          });
          const payload = asRecord(await resp.json().catch(() => null));
          if (cancelled) return;
          if (!resp.ok || payload?.ok !== true) {
            const msg = typeof payload?.error === 'string'
              ? payload.error
              : 'Real-tick feed requires MT5 Live Bridge or Twelve Data BYOK key.';
            setError(msg);
            if (resp.status === 422 || payload?.code === 'REAL_TICK_FEED_REQUIRED') {
              setStatus('AWAITING_FEED');
              // Avoid hammering the server every 2s when the symbol explicitly needs a BYOK/MT5 feed.
              pollingStopped = true;
              clearPoll();
            }
            return;
          }
          const tick = parseServerRealTick(payload.tick);
          if (tick) {
            pushTick(tick);
          }
        } catch {
          if (!cancelled) {
            setStatus((prev) => (prev === 'LIVE' ? 'LIVE' : 'CONNECTING'));
          }
        } finally {
          if (activeAbort === controller) activeAbort = null;
        }
      };

      void pollOnce();
      if (pollIntervalMs > 0) {
        pollTimer = window.setInterval(() => {
          void pollOnce();
        }, Math.max(1_000, pollIntervalMs));
      }
    };

    // Priority 1: Active MT5 Live Bridge account -> poll /api/market/real-tick (prioritizes fresh broker tick)
    if (cleanMt5Key) {
      startPolling();
      return () => {
        cancelled = true;
        clearPoll();
      };
    }

    // Priority 2: Direct Binance Official WebSocket for BTCUSD
    if (canonicalSymbol === 'BTCUSD' && typeof WebSocket !== 'undefined') {
      let attempt = 0;
      const connectBinance = () => {
        if (cancelled) return;
        setStatus((prev) => (prev === 'LIVE' ? 'LIVE' : 'CONNECTING'));
        try {
          const ws = new WebSocket(BINANCE_BTC_WS_URL);
          socket = ws;
          ws.onopen = () => {
            attempt = 0;
          };
          ws.onmessage = (event) => {
            const tick = parseBinanceStreamMessage(event.data);
            if (tick) pushTick(tick);
          };
          ws.onerror = () => {
            ws.close();
          };
          ws.onclose = () => {
            if (cancelled) return;
            attempt++;
            if (attempt >= 4) {
              // Fall back cleanly to official Binance BookTicker server poll if WS is blocked by corporate firewall
              startPolling();
              return;
            }
            const delayMs = Math.min(15_000, 1_000 * 2 ** (attempt - 1));
            reconnectTimer = window.setTimeout(connectBinance, delayMs);
          };
        } catch {
          startPolling();
        }
      };
      connectBinance();
      return () => {
        cancelled = true;
        if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
        socket?.close();
        clearPoll();
      };
    }

    // Priority 3: Direct Twelve Data Official WebSocket when BYOK key is configured
    if (cleanTwelveKey && typeof WebSocket !== 'undefined') {
      let attempt = 0;
      const tdSymbol = toTwelveDataSymbol(canonicalSymbol);
      const wsUrl = `wss://ws.twelvedata.com/v1/quotes/price?apikey=${encodeURIComponent(cleanTwelveKey)}`;
      const connectTwelveData = () => {
        if (cancelled) return;
        setStatus((prev) => (prev === 'LIVE' ? 'LIVE' : 'CONNECTING'));
        try {
          const ws = new WebSocket(wsUrl);
          socket = ws;
          ws.onopen = () => {
            attempt = 0;
            ws.send(JSON.stringify({ action: 'subscribe', params: { symbols: tdSymbol } }));
          };
          ws.onmessage = (event) => {
            const tick = parseTwelveDataStreamMessage(event.data, canonicalSymbol);
            if (tick) pushTick(tick);
          };
          ws.onerror = () => {
            ws.close();
          };
          ws.onclose = () => {
            if (cancelled) return;
            attempt++;
            if (attempt >= 3) {
              // Fall back to official REST polling (Twelve Data /quote + Swissquote BBO)
              startPolling();
              return;
            }
            const delayMs = Math.min(12_000, 1_000 * 2 ** (attempt - 1));
            reconnectTimer = window.setTimeout(connectTwelveData, delayMs);
          };
        } catch {
          startPolling();
        }
      };
      connectTwelveData();
      return () => {
        cancelled = true;
        if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
        socket?.close();
        clearPoll();
      };
    }

    // Priority 4: Official Swissquote Institutional BBO polling via /api/market/real-tick (or 422 AWAITING_FEED)
    startPolling();

    return () => {
      cancelled = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      socket?.close();
      clearPoll();
    };
  }, [canonicalSymbol, enabled, cleanTwelveKey, cleanMt5Key, pollIntervalMs]);

  const telemetry = useMemo(() => computeRealTickTelemetry(ticks, clockMs), [ticks, clockMs]);

  return {
    latestTick: telemetry.latest,
    tickCandles,
    ticksPerSec: telemetry.ticksPerSec,
    avgSpreadPips: telemetry.avgSpreadPips,
    status,
    error,
  };
}
