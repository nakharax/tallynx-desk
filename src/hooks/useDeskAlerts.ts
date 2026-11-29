import { useCallback, useEffect, useRef, useState } from 'react';
import type { DeskLanguage } from '../utils/deskI18n';
import { DEFAULT_US_MACRO_SCHEDULE, evaluateNewsBlackoutWindow } from '../utils/newsGuard';
import type { GuardrailAlert } from '../utils/realtimeGuardrails';
import {
  buildTelegramRequestHeaders,
  evaluateDeskAlertCandidates,
  filterDueAlertCandidates,
  formatTelegramAlertMessage,
  loadSentAlertHistory,
  saveSentAlertHistory,
  saveTelegramAlertConfig,
  useTelegramAlertConfig,
  type AlertDeliveryRecord,
  type TelegramAlertConfig,
} from '../utils/telegramAlerts';

export type BrowserNotificationPermission = NotificationPermission | 'unsupported';

export interface UseDeskAlertsInput {
  uid: string | null;
  lang: DeskLanguage;
  accountName: string;
  portId: string;
  todayIso: string;
  firmId?: string;
  dailyDrawdownUsedPct: number;
  dailyDrawdownUsedUsd: number;
  dailyDrawdownLimitUsd: number;
  behavioralAlerts: readonly GuardrailAlert[];
  liveFeed: {
    provider: 'NONE' | 'LIVE_BRIDGE' | 'FUNDEDNEXT_MCP';
    connected: boolean;
    reconnectRequired: boolean;
    error: string | null;
    floatingPnlUsd: number;
    lastSyncAt: number | null;
  };
  privacyMasked: boolean;
}

export interface DeskAlertsController {
  config: TelegramAlertConfig;
  browserPermission: BrowserNotificationPermission;
  deliveryLog: AlertDeliveryRecord[];
  updateConfig: (patch: Partial<TelegramAlertConfig>) => boolean;
  clearTelegramCredentials: () => boolean;
  requestBrowserPermission: () => Promise<BrowserNotificationPermission>;
  sendTestTelegram: (override?: { botToken: string; chatId: string }) => Promise<{ ok: boolean; error?: string }>;
  sendTestBrowser: () => { ok: boolean; error?: string };
}

function readBrowserPermission(): BrowserNotificationPermission {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}

const MAX_LOG_ENTRIES = 12;

export function useDeskAlerts(input: UseDeskAlertsInput): DeskAlertsController {
  const config = useTelegramAlertConfig(input.uid);
  const [browserPermission, setBrowserPermission] = useState<BrowserNotificationPermission>(readBrowserPermission);
  const [deliveryLog, setDeliveryLog] = useState<AlertDeliveryRecord[]>([]);
  const [clockTick, setClockTick] = useState<number>(() => Date.now());
  const inFlightKeysRef = useRef<Set<string>>(new Set());

  const appendLog = useCallback((entry: Omit<AlertDeliveryRecord, 'id'>) => {
    setDeliveryLog((prev) => [
      { ...entry, id: `${entry.timestampMs}-${Math.random().toString(36).slice(2, 7)}` },
      ...prev.slice(0, MAX_LOG_ENTRIES - 1),
    ]);
  }, []);

  const updateConfig = useCallback(
    (patch: Partial<TelegramAlertConfig>): boolean => {
      const next: TelegramAlertConfig = { ...config, ...patch };
      return saveTelegramAlertConfig(input.uid, next);
    },
    [config, input.uid],
  );

  const clearTelegramCredentials = useCallback((): boolean => {
    return saveTelegramAlertConfig(input.uid, {
      ...config,
      enabled: false,
      botToken: undefined,
      chatId: undefined,
      verifiedAt: undefined,
      lastDeliveryError: undefined,
    });
  }, [config, input.uid]);

  const requestBrowserPermission = useCallback(async (): Promise<BrowserNotificationPermission> => {
    if (typeof window === 'undefined' || typeof Notification === 'undefined') {
      setBrowserPermission('unsupported');
      return 'unsupported';
    }
    try {
      const result = await Notification.requestPermission();
      setBrowserPermission(result);
      if (result === 'granted') {
        saveTelegramAlertConfig(input.uid, { ...config, browserEnabled: true });
      }
      return result;
    } catch {
      const fallback = readBrowserPermission();
      setBrowserPermission(fallback);
      return fallback;
    }
  }, [config, input.uid]);

  const sendTestBrowser = useCallback((): { ok: boolean; error?: string } => {
    const perm = readBrowserPermission();
    setBrowserPermission(perm);
    if (perm === 'unsupported') {
      return {
        ok: false,
        error:
          input.lang === 'th'
            ? 'เบราว์เซอร์นี้ไม่รองรับการแจ้งเตือน'
            : 'Browser notifications are not supported in this browser.',
      };
    }
    if (perm !== 'granted') {
      return {
        ok: false,
        error:
          input.lang === 'th'
            ? 'กรุณาอนุญาตการแจ้งเตือนของเบราว์เซอร์ก่อนทดสอบ'
            : 'Please grant browser notification permission first.',
      };
    }
    const title =
      input.lang === 'th'
        ? 'TallyNX Desk · ทดสอบการแจ้งเตือนเบราว์เซอร์'
        : 'TallyNX Desk · Browser Alert Test';
    const body =
      input.lang === 'th'
        ? 'การแจ้งเตือน Drawdown, วินัยการเทรด และข่าวแดง US Macro พร้อมทำงานแล้ว'
        : 'Real-time drawdown, behavioral guardrail, and US macro news alerts are ready.';
    try {
      new Notification(title, { body, tag: 'tallynx-test-browser' });
      appendLog({
        timestampMs: Date.now(),
        channel: 'browser',
        category: 'TEST',
        severity: 'info',
        title,
        ok: true,
      });
      return { ok: true };
    } catch (err) {
      const error = err instanceof Error ? err.message : 'Browser notification failed';
      appendLog({
        timestampMs: Date.now(),
        channel: 'browser',
        category: 'TEST',
        severity: 'warning',
        title,
        ok: false,
        error,
      });
      return { ok: false, error };
    }
  }, [appendLog, input.lang]);

  const sendTestTelegram = useCallback(
    async (override?: { botToken: string; chatId: string }): Promise<{ ok: boolean; error?: string }> => {
      const botToken = (override?.botToken ?? config.botToken ?? '').trim();
      const chatId = (override?.chatId ?? config.chatId ?? '').trim();
      if (!botToken || !chatId) {
        return {
          ok: false,
          error:
            input.lang === 'th'
              ? 'กรุณากรอก Bot Token และ Chat ID ให้ครบก่อนทดสอบ'
              : 'Please enter both Bot Token and Chat ID before testing.',
        };
      }
      const nowMs = Date.now();
      const title =
        input.lang === 'th' ? 'ทดสอบการส่ง Telegram Bot' : 'Telegram Bot Verification Test';
      try {
        const resp = await fetch('/api/alerts/telegram/test', {
          method: 'POST',
          headers: buildTelegramRequestHeaders(botToken, chatId),
          body: JSON.stringify({ lang: input.lang }),
          signal: AbortSignal.timeout(10_000),
          redirect: 'error',
          cache: 'no-store',
        });
        const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; error?: string };
        if (!resp.ok || !data.ok) {
          const error = data.error || `HTTP ${resp.status}`;
          saveTelegramAlertConfig(input.uid, {
            ...config,
            botToken,
            chatId,
            lastDeliveryError: error,
          });
          appendLog({
            timestampMs: nowMs,
            channel: 'telegram',
            category: 'TEST',
            severity: 'warning',
            title,
            ok: false,
            error,
          });
          return { ok: false, error };
        }
        saveTelegramAlertConfig(input.uid, {
          ...config,
          enabled: true,
          botToken,
          chatId,
          verifiedAt: nowMs,
          lastDeliveryAt: nowMs,
          lastDeliveryError: undefined,
        });
        appendLog({
          timestampMs: nowMs,
          channel: 'telegram',
          category: 'TEST',
          severity: 'info',
          title,
          ok: true,
        });
        return { ok: true };
      } catch (err) {
        const error = err instanceof Error ? err.message : 'Network error';
        saveTelegramAlertConfig(input.uid, {
          ...config,
          botToken,
          chatId,
          lastDeliveryError: error,
        });
        appendLog({
          timestampMs: nowMs,
          channel: 'telegram',
          category: 'TEST',
          severity: 'warning',
          title,
          ok: false,
          error,
        });
        return { ok: false, error };
      }
    },
    [appendLog, config, input.lang, input.uid],
  );

  // Tick every 30s while alerts are active so approaching news windows & stale feeds are detected promptly.
  useEffect(() => {
    if (!config.enabled && !config.browserEnabled) return;
    const timer = window.setInterval(() => {
      setClockTick(Date.now());
      setBrowserPermission(readBrowserPermission());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [config.enabled, config.browserEnabled]);

  useEffect(() => {
    const telegramReady = Boolean(config.enabled && config.botToken && config.chatId);
    const browserReady = Boolean(config.browserEnabled && readBrowserPermission() === 'granted');
    if (!telegramReady && !browserReady) return;

    const nowMs = Date.now();
    const newsReading = evaluateNewsBlackoutWindow(nowMs, input.firmId, DEFAULT_US_MACRO_SCHEDULE);
    const candidates = evaluateDeskAlertCandidates({
      config,
      accountName: input.accountName,
      portId: input.portId,
      todayIso: input.todayIso,
      dailyDrawdownUsedPct: input.dailyDrawdownUsedPct,
      dailyDrawdownUsedUsd: input.dailyDrawdownUsedUsd,
      dailyDrawdownLimitUsd: input.dailyDrawdownLimitUsd,
      behavioralAlerts: input.behavioralAlerts,
      newsReading,
      liveFeed: {
        ...input.liveFeed,
        nowMs,
      },
      privacyMasked: input.privacyMasked,
    });
    if (candidates.length === 0) return;

    const history = loadSentAlertHistory(input.uid);
    const due = filterDueAlertCandidates(candidates, history, config.cooldownMinutes, nowMs).filter(
      (c) => !inFlightKeysRef.current.has(c.key),
    );
    if (due.length === 0) return;

    const nextHistory = { ...history };
    for (const candidate of due) {
      nextHistory[candidate.key] = nowMs;
      inFlightKeysRef.current.add(candidate.key);
    }
    saveSentAlertHistory(input.uid, nextHistory, nowMs);

    for (const candidate of due) {
      const title = input.lang === 'th' ? candidate.titleTh : candidate.titleEn;
      const body = input.lang === 'th' ? candidate.bodyTh : candidate.bodyEn;

      if (browserReady) {
        try {
          new Notification(title, { body, tag: candidate.key });
          appendLog({
            timestampMs: nowMs,
            channel: 'browser',
            category: candidate.category,
            severity: candidate.severity,
            title,
            ok: true,
          });
        } catch (err) {
          appendLog({
            timestampMs: nowMs,
            channel: 'browser',
            category: candidate.category,
            severity: candidate.severity,
            title,
            ok: false,
            error: err instanceof Error ? err.message : 'Browser notification error',
          });
        }
      }

      if (telegramReady && config.botToken && config.chatId) {
        const text = formatTelegramAlertMessage(candidate, input.lang, new Date(nowMs).toISOString());
        const botToken = config.botToken;
        const chatId = config.chatId;
        void fetch('/api/alerts/telegram/send', {
          method: 'POST',
          headers: buildTelegramRequestHeaders(botToken, chatId),
          body: JSON.stringify({ text, lang: input.lang }),
          signal: AbortSignal.timeout(10_000),
          redirect: 'error',
          cache: 'no-store',
        })
          .then(async (resp) => {
            const payload = (await resp.json().catch(() => ({}))) as { ok?: boolean; error?: string };
            if (!resp.ok || !payload.ok) {
              const error = payload.error || `HTTP ${resp.status}`;
              saveTelegramAlertConfig(input.uid, { ...config, lastDeliveryError: error });
              appendLog({
                timestampMs: Date.now(),
                channel: 'telegram',
                category: candidate.category,
                severity: candidate.severity,
                title,
                ok: false,
                error,
              });
              return;
            }
            saveTelegramAlertConfig(input.uid, {
              ...config,
              verifiedAt: config.verifiedAt ?? Date.now(),
              lastDeliveryAt: Date.now(),
              lastDeliveryError: undefined,
            });
            appendLog({
              timestampMs: Date.now(),
              channel: 'telegram',
              category: candidate.category,
              severity: candidate.severity,
              title,
              ok: true,
            });
          })
          .catch((err) => {
            const error = err instanceof Error ? err.message : 'Network error';
            saveTelegramAlertConfig(input.uid, { ...config, lastDeliveryError: error });
            appendLog({
              timestampMs: Date.now(),
              channel: 'telegram',
              category: candidate.category,
              severity: candidate.severity,
              title,
              ok: false,
              error,
            });
          })
          .finally(() => {
            inFlightKeysRef.current.delete(candidate.key);
          });
      } else {
        inFlightKeysRef.current.delete(candidate.key);
      }
    }
  }, [
    appendLog,
    clockTick,
    config,
    input.accountName,
    input.behavioralAlerts,
    input.dailyDrawdownLimitUsd,
    input.dailyDrawdownUsedPct,
    input.dailyDrawdownUsedUsd,
    input.firmId,
    input.lang,
    input.liveFeed,
    input.portId,
    input.privacyMasked,
    input.todayIso,
    input.uid,
  ]);

  return {
    config,
    browserPermission,
    deliveryLog,
    updateConfig,
    clearTelegramCredentials,
    requestBrowserPermission,
    sendTestTelegram,
    sendTestBrowser,
  };
}
