import { useMemo, useSyncExternalStore } from 'react';
import type { DeskLanguage } from './deskI18n.js';
import type { NewsBlackoutReading } from './newsGuard.js';
import type { GuardrailAlert } from './realtimeGuardrails.js';

export const TELEGRAM_HEADERS = {
  botToken: 'X-TallyNX-Telegram-Token',
  chatId: 'X-TallyNX-Telegram-Chat-Id',
} as const;

export const TELEGRAM_MAX_TEXT_LENGTH = 1600;
const STORAGE_CHANGED = 'tallynx-telegram-alerts-changed';
const SENT_HISTORY_PREFIX = 'TALLYNX_ALERT_SENT_V1_';
const CONFIG_PREFIX = 'TALLYNX_TELEGRAM_ALERTS_V1_';
const STALE_FEED_MS = 5 * 60_000;

export interface TelegramAlertConfig {
  enabled: boolean;
  botToken?: string;
  chatId?: string;
  verifiedAt?: number;
  browserEnabled: boolean;
  drawdownEnabled: boolean;
  drawdownWarnPct: number;
  drawdownCriticalPct: number;
  behavioralEnabled: boolean;
  newsEnabled: boolean;
  newsLeadMinutes: number;
  liveFeedEnabled: boolean;
  floatingLossWarnPct: number;
  cooldownMinutes: number;
  lastDeliveryAt?: number;
  lastDeliveryError?: string;
}

export type AlertCategory = 'DRAWDOWN' | 'BEHAVIORAL' | 'NEWS' | 'LIVE_FEED';
export type AlertSeverity = 'critical' | 'warning' | 'info';

export interface AlertEventCandidate {
  key: string;
  category: AlertCategory;
  severity: AlertSeverity;
  titleEn: string;
  titleTh: string;
  bodyEn: string;
  bodyTh: string;
}

export interface AlertEvaluationInput {
  config: TelegramAlertConfig;
  accountName: string;
  portId: string;
  todayIso: string;
  dailyDrawdownUsedPct: number;
  dailyDrawdownUsedUsd: number;
  dailyDrawdownLimitUsd: number;
  behavioralAlerts: readonly GuardrailAlert[];
  newsReading: NewsBlackoutReading;
  liveFeed: {
    provider: 'NONE' | 'LIVE_BRIDGE' | 'FUNDEDNEXT_MCP';
    connected: boolean;
    reconnectRequired: boolean;
    error: string | null;
    floatingPnlUsd: number;
    lastSyncAt: number | null;
    nowMs: number;
  };
  privacyMasked?: boolean;
}

export interface AlertDeliveryRecord {
  id: string;
  timestampMs: number;
  channel: 'telegram' | 'browser';
  category: AlertCategory | 'TEST';
  severity: AlertSeverity;
  title: string;
  ok: boolean;
  error?: string;
}

export type TelegramPillState = 'connected' | 'unavailable' | 'disconnected' | 'expired';

export interface TelegramAlertPillStatus {
  state: TelegramPillState;
  labelEn: string;
  labelTh: string;
}

type Scope = string | null | undefined;
type LocalStore = Pick<Storage, 'getItem' | 'setItem'>;

export const DEFAULT_TELEGRAM_ALERT_CONFIG: TelegramAlertConfig = {
  enabled: false,
  browserEnabled: false,
  drawdownEnabled: true,
  drawdownWarnPct: 70,
  drawdownCriticalPct: 90,
  behavioralEnabled: true,
  newsEnabled: true,
  newsLeadMinutes: 15,
  liveFeedEnabled: true,
  floatingLossWarnPct: 50,
  cooldownMinutes: 15,
};

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function normalizeTelegramBotToken(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return isValidTelegramBotToken(trimmed) ? trimmed : undefined;
}

export function isValidTelegramBotToken(value: string): boolean {
  // Standard @BotFather token format: "<numeric_bot_id>:<alphanumeric_secret>"
  return /^\d{6,15}:[A-Za-z0-9_-]{30,80}$/.test(value.trim());
}

export function normalizeTelegramChatId(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const trimmed = String(value).trim();
  return isValidTelegramChatId(trimmed) ? trimmed : undefined;
}

export function isValidTelegramChatId(value: string): boolean {
  const trimmed = value.trim();
  return /^-?\d{5,20}$/.test(trimmed) || /^@[A-Za-z][A-Za-z0-9_]{3,31}$/.test(trimmed);
}

export function sanitizeTelegramAlertConfig(raw: unknown): TelegramAlertConfig {
  const obj = asRecord(raw);
  if (!obj) return { ...DEFAULT_TELEGRAM_ALERT_CONFIG };
  const botToken = normalizeTelegramBotToken(obj.botToken);
  const chatId = normalizeTelegramChatId(obj.chatId);
  const hasCreds = Boolean(botToken && chatId);
  const drawdownWarnPct = clampInt(obj.drawdownWarnPct, 20, 95, DEFAULT_TELEGRAM_ALERT_CONFIG.drawdownWarnPct);
  const drawdownCriticalPct = Math.max(
    drawdownWarnPct + 5,
    clampInt(obj.drawdownCriticalPct, 50, 100, DEFAULT_TELEGRAM_ALERT_CONFIG.drawdownCriticalPct),
  );
  const verifiedAt =
    hasCreds && typeof obj.verifiedAt === 'number' && Number.isFinite(obj.verifiedAt) && obj.verifiedAt > 0
      ? obj.verifiedAt
      : undefined;
  const lastDeliveryAt =
    typeof obj.lastDeliveryAt === 'number' && Number.isFinite(obj.lastDeliveryAt) && obj.lastDeliveryAt > 0
      ? obj.lastDeliveryAt
      : undefined;
  const lastDeliveryError =
    typeof obj.lastDeliveryError === 'string' && obj.lastDeliveryError.trim()
      ? obj.lastDeliveryError.trim().slice(0, 200)
      : undefined;

  return {
    enabled: Boolean(obj.enabled) && hasCreds,
    botToken,
    chatId,
    verifiedAt,
    browserEnabled: Boolean(obj.browserEnabled),
    drawdownEnabled: obj.drawdownEnabled === undefined ? true : Boolean(obj.drawdownEnabled),
    drawdownWarnPct,
    drawdownCriticalPct: Math.min(100, drawdownCriticalPct),
    behavioralEnabled: obj.behavioralEnabled === undefined ? true : Boolean(obj.behavioralEnabled),
    newsEnabled: obj.newsEnabled === undefined ? true : Boolean(obj.newsEnabled),
    newsLeadMinutes: clampInt(obj.newsLeadMinutes, 5, 60, DEFAULT_TELEGRAM_ALERT_CONFIG.newsLeadMinutes),
    liveFeedEnabled: obj.liveFeedEnabled === undefined ? true : Boolean(obj.liveFeedEnabled),
    floatingLossWarnPct: clampInt(obj.floatingLossWarnPct, 15, 100, DEFAULT_TELEGRAM_ALERT_CONFIG.floatingLossWarnPct),
    cooldownMinutes: clampInt(obj.cooldownMinutes, 5, 120, DEFAULT_TELEGRAM_ALERT_CONFIG.cooldownMinutes),
    lastDeliveryAt,
    lastDeliveryError,
  };
}

export function telegramConfigStorageKey(uid: Scope): string {
  const scope = uid ? (uid === 'guest' ? '%67uest' : encodeURIComponent(uid)) : 'guest';
  return `${CONFIG_PREFIX}${scope}`;
}

export function alertSentHistoryKey(uid: Scope): string {
  const scope = uid ? (uid === 'guest' ? '%67uest' : encodeURIComponent(uid)) : 'guest';
  return `${SENT_HISTORY_PREFIX}${scope}`;
}

function readRawConfig(uid: Scope, storage?: LocalStore): string | null {
  try {
    return (storage ?? globalThis.localStorage)?.getItem(telegramConfigStorageKey(uid)) ?? null;
  } catch {
    return null;
  }
}

export function loadTelegramAlertConfig(uid: Scope, storage?: LocalStore): TelegramAlertConfig {
  const raw = readRawConfig(uid, storage);
  if (!raw) return { ...DEFAULT_TELEGRAM_ALERT_CONFIG };
  try {
    return sanitizeTelegramAlertConfig(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_TELEGRAM_ALERT_CONFIG };
  }
}

export function saveTelegramAlertConfig(
  uid: Scope,
  config: TelegramAlertConfig,
  storage?: LocalStore,
): boolean {
  const clean = sanitizeTelegramAlertConfig(config);
  try {
    const target = storage ?? globalThis.localStorage;
    if (!target) return false;
    target.setItem(telegramConfigStorageKey(uid), JSON.stringify(clean));
    if (!storage && typeof window !== 'undefined') {
      window.dispatchEvent(new Event(STORAGE_CHANGED));
    }
    return true;
  } catch {
    return false;
  }
}

function subscribeConfig(listener: () => void) {
  function onStorage(event: StorageEvent) {
    if (event.key === null || event.key.startsWith(CONFIG_PREFIX)) listener();
  }
  window.addEventListener(STORAGE_CHANGED, listener);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(STORAGE_CHANGED, listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function useTelegramAlertConfig(uid: Scope): TelegramAlertConfig {
  const raw = useSyncExternalStore(subscribeConfig, () => readRawConfig(uid), () => null);
  return useMemo(() => {
    if (!raw) return { ...DEFAULT_TELEGRAM_ALERT_CONFIG };
    try {
      return sanitizeTelegramAlertConfig(JSON.parse(raw));
    } catch {
      return { ...DEFAULT_TELEGRAM_ALERT_CONFIG };
    }
  }, [raw]);
}

export function loadSentAlertHistory(uid: Scope, storage?: LocalStore): Record<string, number> {
  try {
    const raw = (storage ?? globalThis.localStorage)?.getItem(alertSentHistoryKey(uid));
    if (!raw) return {};
    const parsed = asRecord(JSON.parse(raw));
    if (!parsed) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveSentAlertHistory(
  uid: Scope,
  history: Record<string, number>,
  nowMs: number = Date.now(),
  storage?: LocalStore,
): void {
  const pruned: Record<string, number> = {};
  const cutoff = nowMs - 24 * 60 * 60_000;
  for (const [k, ts] of Object.entries(history)) {
    if (ts >= cutoff) pruned[k] = ts;
  }
  try {
    (storage ?? globalThis.localStorage)?.setItem(alertSentHistoryKey(uid), JSON.stringify(pruned));
  } catch {
    // Ignore quota/private-mode storage errors.
  }
}

export function getTelegramAlertPillState(config: TelegramAlertConfig): TelegramAlertPillStatus {
  const hasCreds = Boolean(config.botToken && config.chatId);
  if (!hasCreds) {
    return {
      state: 'disconnected',
      labelEn: 'Telegram not connected',
      labelTh: 'Telegram ยังไม่เชื่อมต่อ',
    };
  }
  if (config.lastDeliveryError) {
    return {
      state: 'expired',
      labelEn: 'Telegram delivery error',
      labelTh: 'Telegram ส่งไม่สำเร็จ',
    };
  }
  if (config.verifiedAt && config.enabled) {
    return {
      state: 'connected',
      labelEn: 'Telegram connected',
      labelTh: 'Telegram เชื่อมต่อแล้ว',
    };
  }
  if (config.verifiedAt && !config.enabled) {
    return {
      state: 'unavailable',
      labelEn: 'Telegram verified · paused',
      labelTh: 'ยืนยัน Telegram แล้ว · พักชั่วคราว',
    };
  }
  return {
    state: 'unavailable',
    labelEn: 'Telegram configured · unverified',
    labelTh: 'ใส่คีย์ Telegram แล้ว · รอยืนยัน',
  };
}

export function buildTelegramRequestHeaders(botToken: string, chatId: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    [TELEGRAM_HEADERS.botToken]: botToken.trim(),
    [TELEGRAM_HEADERS.chatId]: chatId.trim(),
  };
}

function fmtMoney(amount: number, privacyMasked: boolean): string {
  if (privacyMasked) return '[masked]';
  const sign = amount < 0 ? '-' : '';
  return `${sign}$${Math.abs(amount).toFixed(2)}`;
}

export function evaluateDeskAlertCandidates(input: AlertEvaluationInput): AlertEventCandidate[] {
  const {
    config,
    accountName,
    portId,
    todayIso,
    dailyDrawdownUsedPct,
    dailyDrawdownUsedUsd,
    dailyDrawdownLimitUsd,
    behavioralAlerts,
    newsReading,
    liveFeed,
    privacyMasked = false,
  } = input;

  if (!config.enabled && !config.browserEnabled) return [];
  const candidates: AlertEventCandidate[] = [];
  const safePort = portId || 'default';
  const label = accountName.trim() || safePort;

  // 1. Daily Drawdown Guardrail
  if (config.drawdownEnabled && Number.isFinite(dailyDrawdownUsedPct) && dailyDrawdownLimitUsd > 0) {
    const pct = Math.max(0, Math.min(100, +dailyDrawdownUsedPct.toFixed(1)));
    const usedText = fmtMoney(dailyDrawdownUsedUsd, privacyMasked);
    const limitText = fmtMoney(dailyDrawdownLimitUsd, privacyMasked);
    if (pct >= config.drawdownCriticalPct) {
      candidates.push({
        key: `dd:critical:${safePort}:${todayIso}`,
        category: 'DRAWDOWN',
        severity: 'critical',
        titleEn: `CRITICAL Daily Drawdown (${pct}%) — ${label}`,
        titleTh: `วิกฤต Daily Drawdown (${pct}%) — ${label}`,
        bodyEn: `Daily loss budget reached ${pct}% (${usedText} / ${limitText}). Pause trading and review your 12-Gate risk rules.`,
        bodyTh: `ใช้งบขาดทุนรายวันไปแล้ว ${pct}% (${usedText} / ${limitText}) แนะนำพักการเทรดและทบทวนกฎความเสี่ยง 12-Gate`,
      });
    } else if (pct >= config.drawdownWarnPct) {
      candidates.push({
        key: `dd:warn:${safePort}:${todayIso}`,
        category: 'DRAWDOWN',
        severity: 'warning',
        titleEn: `Daily Drawdown Warning (${pct}%) — ${label}`,
        titleTh: `เตือน Daily Drawdown (${pct}%) — ${label}`,
        bodyEn: `Daily loss budget reached ${pct}% (${usedText} / ${limitText}). Tighten sizing or step back to protect daily headroom.`,
        bodyTh: `ใช้งบขาดทุนรายวันไปแล้ว ${pct}% (${usedText} / ${limitText}) ควรลดขนาดความเสี่ยงหรือพักเพื่อรักษาเพดานรายวัน`,
      });
    }
  }

  // 2. Behavioral Guardrails (Revenge, Over-lot, Off-session leak)
  if (config.behavioralEnabled && behavioralAlerts.length > 0) {
    for (const alert of behavioralAlerts) {
      if (alert.code === 'DAILY_DD_NEAR_LIMIT' && config.drawdownEnabled) continue;
      if (alert.severity === 'info') continue;
      candidates.push({
        key: `guard:${alert.code}:${safePort}:${todayIso}`,
        category: 'BEHAVIORAL',
        severity: alert.severity,
        titleEn: `Guardrail: ${alert.code.replace(/_/g, ' ')} — ${label}`,
        titleTh: `เตือนวินัยการเทรด: ${alert.title} — ${label}`,
        bodyEn: `${alert.title} (${alert.metricBadge}). ${alert.detail}`,
        bodyTh: `${alert.title} (${alert.metricBadge}) — ${alert.detail}`,
      });
    }
  }

  // 3. US Macro News Blackout Radar
  if (config.newsEnabled && newsReading.eventAtMs && newsReading.eventName) {
    const mins = newsReading.minutesUntil;
    if (newsReading.status === 'BLACKOUT') {
      candidates.push({
        key: `news:blackout:${newsReading.eventAtMs}`,
        category: 'NEWS',
        severity: 'critical',
        titleEn: `NEWS BLACKOUT ACTIVE: ${newsReading.eventName}`,
        titleTh: `เข้าสู่ช่วง News Blackout: ${newsReading.eventNameTh ?? newsReading.eventName}`,
        bodyEn: `${newsReading.eventName} is inside the ±${newsReading.windowMinutes}m prop-firm news restriction window.`,
        bodyTh: `${newsReading.eventNameTh ?? newsReading.eventName} อยู่ในช่วงเฝ้าระวัง ±${newsReading.windowMinutes} นาทีของกฎกองทุน`,
      });
    } else if (mins !== null && mins > 0 && mins <= config.newsLeadMinutes) {
      const roundedMins = Math.max(1, Math.ceil(mins));
      candidates.push({
        key: `news:lead:${newsReading.eventAtMs}`,
        category: 'NEWS',
        severity: 'warning',
        titleEn: `Upcoming Macro News in ${roundedMins}m: ${newsReading.eventName}`,
        titleTh: `ข่าวสำคัญในอีก ${roundedMins} นาที: ${newsReading.eventNameTh ?? newsReading.eventName}`,
        bodyEn: `${newsReading.eventName} releases in ~${roundedMins} min (±${newsReading.windowMinutes}m blackout window). Check open exposure before release.`,
        bodyTh: `${newsReading.eventNameTh ?? newsReading.eventName} จะประกาศใน ~${roundedMins} นาที (ช่วงเฝ้าระวัง ±${newsReading.windowMinutes} นาที) ควรตรวจความเสี่ยงพอร์ตก่อนข่าวออก`,
      });
    }
  }

  // 4. Live Feed / Floating P&L & Disconnect
  if (config.liveFeedEnabled && liveFeed.provider !== 'NONE') {
    const providerLabel = liveFeed.provider === 'FUNDEDNEXT_MCP' ? 'FundedNext MCP' : 'MT5 Live Bridge';
    if (liveFeed.reconnectRequired || (!liveFeed.connected && liveFeed.error)) {
      candidates.push({
        key: `feed:disconnect:${safePort}:${liveFeed.provider}`,
        category: 'LIVE_FEED',
        severity: 'warning',
        titleEn: `${providerLabel} Disconnected — ${label}`,
        titleTh: `${providerLabel} ขาดการเชื่อมต่อ — ${label}`,
        bodyEn: liveFeed.reconnectRequired
          ? `${providerLabel} session requires reconnection to resume read-only risk telemetry.`
          : `${providerLabel} telemetry error: ${liveFeed.error ?? 'Connection interrupted'}.`,
        bodyTh: liveFeed.reconnectRequired
          ? `เซสชัน ${providerLabel} ต้องเชื่อมต่อใหม่เพื่อรับข้อมูลความเสี่ยงแบบอ่านอย่างเดียวต่อ`
          : `การซิงก์ ${providerLabel} ขัดข้อง: ${liveFeed.error ?? 'ขาดการเชื่อมต่อ'}`,
      });
    } else if (
      liveFeed.connected &&
      liveFeed.lastSyncAt !== null &&
      liveFeed.nowMs - liveFeed.lastSyncAt > STALE_FEED_MS
    ) {
      const staleMin = Math.round((liveFeed.nowMs - liveFeed.lastSyncAt) / 60_000);
      candidates.push({
        key: `feed:stale:${safePort}:${liveFeed.provider}`,
        category: 'LIVE_FEED',
        severity: 'warning',
        titleEn: `${providerLabel} Heartbeat Stale (${staleMin}m) — ${label}`,
        titleTh: `${providerLabel} ไม่มีสัญญาณอัปเดต (${staleMin} นาที) — ${label}`,
        bodyEn: `No telemetry heartbeat received from ${providerLabel} for ${staleMin} minutes. Check your terminal/bridge status.`,
        bodyTh: `ไม่ได้รับสัญญาณอัปเดตจาก ${providerLabel} มาแล้ว ${staleMin} นาที กรุณาตรวจสอบสถานะ MT5 หรือ Bridge`,
      });
    }

    if (liveFeed.floatingPnlUsd < 0 && dailyDrawdownLimitUsd > 0) {
      const floatLossUsd = Math.abs(liveFeed.floatingPnlUsd);
      const floatPct = +((floatLossUsd / dailyDrawdownLimitUsd) * 100).toFixed(1);
      if (floatPct >= config.floatingLossWarnPct) {
        candidates.push({
          key: `feed:float:${safePort}:${todayIso}`,
          category: 'LIVE_FEED',
          severity: floatPct >= config.drawdownCriticalPct ? 'critical' : 'warning',
          titleEn: `Floating Loss Alert (${floatPct}% of daily cap) — ${label}`,
          titleTh: `เตือน Floating Loss (${floatPct}% ของงบรายวัน) — ${label}`,
          bodyEn: `Open floating P&L is ${fmtMoney(liveFeed.floatingPnlUsd, privacyMasked)} (${floatPct}% of ${fmtMoney(dailyDrawdownLimitUsd, privacyMasked)} daily budget).`,
          bodyTh: `ขาดทุนลอยตัว (Floating P&L) อยู่ที่ ${fmtMoney(liveFeed.floatingPnlUsd, privacyMasked)} (${floatPct}% ของงบรายวัน ${fmtMoney(dailyDrawdownLimitUsd, privacyMasked)})`,
        });
      }
    }
  }

  return candidates;
}

export function filterDueAlertCandidates(
  candidates: readonly AlertEventCandidate[],
  sentHistory: Readonly<Record<string, number>>,
  cooldownMinutes: number,
  nowMs: number,
): AlertEventCandidate[] {
  const cooldownMs = Math.max(1, cooldownMinutes) * 60_000;
  return candidates.filter((candidate) => {
    const lastSent = sentHistory[candidate.key];
    return typeof lastSent !== 'number' || nowMs - lastSent >= cooldownMs;
  });
}

export function formatTelegramAlertMessage(
  candidate: AlertEventCandidate,
  lang: DeskLanguage,
  timestampIso: string = new Date().toISOString(),
): string {
  const badge =
    candidate.severity === 'critical'
      ? '🚨'
      : candidate.severity === 'warning'
        ? '⚠️'
        : 'ℹ️';
  const title = lang === 'th' ? candidate.titleTh : candidate.titleEn;
  const body = lang === 'th' ? candidate.bodyTh : candidate.bodyEn;
  const footer =
    lang === 'th'
      ? `TallyNX Desk · ระบบแจ้งเตือนวินัยความเสี่ยง (Non-Custodial) · ${timestampIso.slice(0, 16).replace('T', ' ')} UTC`
      : `TallyNX Desk · Non-Custodial Risk Monitor · ${timestampIso.slice(0, 16).replace('T', ' ')} UTC`;
  return `${badge} ${title}\n\n${body}\n\n${footer}`.slice(0, TELEGRAM_MAX_TEXT_LENGTH);
}
