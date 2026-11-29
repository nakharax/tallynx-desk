import { useCallback, useEffect, useRef, useState } from 'react';
import type { DeskLanguage } from '../utils/deskI18n';
import { DEFAULT_US_MACRO_SCHEDULE, evaluateNewsBlackoutWindow } from '../utils/newsGuard';
import type { GuardrailAlert } from '../utils/realtimeGuardrails';
import {
  buildTelegramRequestHeaders,
  evaluateDeskAlertCandidates,
  filterDueAlertCandidates,
  loadSentAlertHistory,
  saveSentAlertHistory,
  saveTelegramAlertConfig,
  useTelegramAlertConfig,
  type AlertDeliveryRecord,
  type TelegramAlertConfig,
} from '../utils/telegramAlerts';
import {
  formatDrawdownHeadroomMessage,
  formatGodtierAlertHtml,
  formatGodtierStatusMessage,
  formatMacroNewsMessage,
  formatMorningBriefingMessage,
  formatQuickRiskMessage,
  getGodtierCommandKeyboard,
  type TelegramDeskSnapshot,
} from '../utils/telegramGodtier';

export type BrowserNotificationPermission = NotificationPermission | 'unsupported';
export type GodtierCardKind = 'status' | 'briefing' | 'dd' | 'news' | 'quickrisk';

export interface OfficialTelegramPairingStatus {
  loading: boolean;
  officialBotConfigured: boolean;
  botUsername: string;
  linked: boolean;
  chatIdMasked: string | null;
  morningBriefingEnabled: boolean;
  liveBridgeAlertsEnabled: boolean;
  pendingDeepLink?: string | null;
  pendingExpiresAt?: string | null;
}

const DEFAULT_PAIRING_STATUS: OfficialTelegramPairingStatus = {
  loading: true,
  officialBotConfigured: false,
  botUsername: 'TallyNXRiskBot',
  linked: false,
  chatIdMasked: null,
  morningBriefingEnabled: false,
  liveBridgeAlertsEnabled: false,
  pendingDeepLink: null,
  pendingExpiresAt: null,
};

export interface UseDeskAlertsInput {
  uid: string | null;
  onGetIdToken?: () => Promise<string | null>;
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
  snapshot: TelegramDeskSnapshot;
}

export interface DeskAlertsController {
  isSignedIn: boolean;
  config: TelegramAlertConfig;
  snapshot: TelegramDeskSnapshot;
  browserPermission: BrowserNotificationPermission;
  deliveryLog: AlertDeliveryRecord[];
  pairingStatus: OfficialTelegramPairingStatus;
  refreshPairingStatus: () => Promise<OfficialTelegramPairingStatus>;
  startOfficialPairing: () => Promise<{ ok: boolean; deepLink?: string; botUsername?: string; expiresAt?: string; error?: string }>;
  updatePairingPrefs: (patch: {
    morningBriefingEnabled?: boolean;
    liveBridgeAlertsEnabled?: boolean;
  }) => Promise<{ ok: boolean; error?: string }>;
  unlinkOfficialPairing: () => Promise<{ ok: boolean; error?: string }>;
  updateConfig: (patch: Partial<TelegramAlertConfig>) => boolean;
  clearTelegramCredentials: () => boolean;
  requestBrowserPermission: () => Promise<BrowserNotificationPermission>;
  sendTestTelegram: (override?: { botToken: string; chatId: string }) => Promise<{ ok: boolean; error?: string }>;
  sendTestBrowser: () => { ok: boolean; error?: string };
  sendGodtierCard: (
    kind: GodtierCardKind,
    override?: { botToken: string; chatId: string },
  ) => Promise<{ ok: boolean; error?: string }>;
  setupBotCommands: (override?: { botToken: string; chatId?: string }) => Promise<{ ok: boolean; error?: string; count?: number }>;
  registerWebhook: (override?: { botToken: string }) => Promise<{ ok: boolean; error?: string; webhookUrl?: string; mode?: string }>;
  syncSnapshotNow: (override?: { botToken: string; chatId: string }) => Promise<{ ok: boolean; error?: string }>;
}

function readBrowserPermission(): BrowserNotificationPermission {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}

const MAX_LOG_ENTRIES = 12;
const SNAPSHOT_SYNC_MIN_INTERVAL_MS = 60_000;

export function useDeskAlerts(input: UseDeskAlertsInput): DeskAlertsController {
  const config = useTelegramAlertConfig(input.uid);
  const [browserPermission, setBrowserPermission] = useState<BrowserNotificationPermission>(readBrowserPermission);
  const [deliveryLog, setDeliveryLog] = useState<AlertDeliveryRecord[]>([]);
  const [pairingStatus, setPairingStatus] = useState<OfficialTelegramPairingStatus>(DEFAULT_PAIRING_STATUS);
  const [clockTick, setClockTick] = useState<number>(() => Date.now());
  const inFlightKeysRef = useRef<Set<string>>(new Set());
  const lastSnapshotSyncRef = useRef<number>(0);
  const getIdTokenRef = useRef(input.onGetIdToken);
  getIdTokenRef.current = input.onGetIdToken;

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

  const syncSnapshotNow = useCallback(
    async (override?: { botToken: string; chatId: string }): Promise<{ ok: boolean; error?: string }> => {
      const botToken = (override?.botToken ?? config.botToken ?? '').trim();
      const chatId = (override?.chatId ?? config.chatId ?? '').trim();
      let headers: Record<string, string>;
      if (botToken && chatId) {
        headers = buildTelegramRequestHeaders(botToken, chatId);
      } else if (pairingStatus.linked && getIdTokenRef.current) {
        const idToken = await getIdTokenRef.current().catch(() => null);
        if (!idToken) {
          return {
            ok: false,
            error: input.lang === 'th' ? 'กรุณาเข้าสู่ระบบก่อนซิงก์' : 'Sign in required to sync snapshot.',
          };
        }
        headers = {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        };
      } else {
        return {
          ok: false,
          error: input.lang === 'th' ? 'กรุณากรอก Bot Token และ Chat ID ก่อนซิงก์' : 'Bot Token and Chat ID are required.',
        };
      }
      try {
        const resp = await fetch('/api/alerts/telegram/sync-snapshot', {
          method: 'POST',
          headers,
          body: JSON.stringify(input.snapshot),
          signal: AbortSignal.timeout(8_000),
          redirect: 'error',
          cache: 'no-store',
        });
        const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; error?: string };
        if (!resp.ok || !data.ok) {
          return { ok: false, error: data.error || `HTTP ${resp.status}` };
        }
        lastSnapshotSyncRef.current = Date.now();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Network error' };
      }
    },
    [config.botToken, config.chatId, input.lang, input.snapshot, pairingStatus.linked],
  );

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
        input.lang === 'th' ? 'ทดสอบการส่ง God-Tier Telegram Bot' : 'God-Tier Telegram Bot Verification';
      // Sync snapshot first so the test keyboard knows multi-account buttons.
      await syncSnapshotNow({ botToken, chatId });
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
          saveTelegramAlertConfig(input.uid, { ...config, botToken, chatId, lastDeliveryError: error });
          appendLog({ timestampMs: nowMs, channel: 'telegram', category: 'TEST', severity: 'warning', title, ok: false, error });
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
        appendLog({ timestampMs: nowMs, channel: 'telegram', category: 'TEST', severity: 'info', title, ok: true });
        return { ok: true };
      } catch (err) {
        const error = err instanceof Error ? err.message : 'Network error';
        saveTelegramAlertConfig(input.uid, { ...config, botToken, chatId, lastDeliveryError: error });
        appendLog({ timestampMs: nowMs, channel: 'telegram', category: 'TEST', severity: 'warning', title, ok: false, error });
        return { ok: false, error };
      }
    },
    [appendLog, config, input.lang, input.uid, syncSnapshotNow],
  );

  const sendGodtierCard = useCallback(
    async (
      kind: GodtierCardKind,
      override?: { botToken: string; chatId: string },
    ): Promise<{ ok: boolean; error?: string }> => {
      const botToken = (override?.botToken ?? config.botToken ?? '').trim();
      const chatId = (override?.chatId ?? config.chatId ?? '').trim();
      if (!botToken || !chatId) {
        return {
          ok: false,
          error: input.lang === 'th' ? 'กรุณากรอก Bot Token และ Chat ID ก่อนส่งการ์ด' : 'Enter Bot Token and Chat ID first.',
        };
      }
      const nowMs = Date.now();
      const activeAcc =
        input.snapshot.accounts.find((a) => a.portId === input.snapshot.activePortId) ?? input.snapshot.accounts[0];
      let html: string;
      let logTitle: string;
      switch (kind) {
        case 'status':
          html = formatGodtierStatusMessage(input.snapshot, { lang: input.lang, nowMs });
          logTitle = input.lang === 'th' ? 'ส่ง God-Tier Live HUD' : 'Sent God-Tier Live HUD';
          break;
        case 'briefing':
          html = formatMorningBriefingMessage(input.snapshot, { lang: input.lang, nowMs });
          logTitle = input.lang === 'th' ? 'ส่ง Morning Risk Briefing' : 'Sent Morning Risk Briefing';
          break;
        case 'dd':
          html = formatDrawdownHeadroomMessage(input.snapshot, input.lang);
          logTitle = input.lang === 'th' ? 'ส่งสรุป Drawdown Headroom' : 'Sent Drawdown Headroom';
          break;
        case 'news':
          html = formatMacroNewsMessage({ firmId: input.firmId, lang: input.lang, nowMs });
          logTitle = input.lang === 'th' ? 'ส่ง Macro News Radar' : 'Sent Macro News Radar';
          break;
        case 'quickrisk': {
          const headroomPct = activeAcc
            ? Math.max(0, Math.min(activeAcc.dailyDdLimitPct - activeAcc.dailyDdPct, activeAcc.overallDdLimitPct - activeAcc.overallDdPct))
            : undefined;
          html = formatQuickRiskMessage({
            balanceUsd: activeAcc?.balanceUsd ?? 100_000,
            slPoints: 200,
            headroomPct,
            lang: input.lang,
          });
          logTitle = input.lang === 'th' ? 'ส่ง QuickRisk Math' : 'Sent QuickRisk Math';
          break;
        }
      }

      const replyMarkup = getGodtierCommandKeyboard({
        accounts: input.snapshot.accounts,
        activePortId: input.snapshot.activePortId,
        lang: input.lang,
      });

      try {
        const resp = await fetch('/api/alerts/telegram/send', {
          method: 'POST',
          headers: buildTelegramRequestHeaders(botToken, chatId),
          body: JSON.stringify({ text: html, parseMode: 'HTML', replyMarkup, lang: input.lang }),
          signal: AbortSignal.timeout(10_000),
          redirect: 'error',
          cache: 'no-store',
        });
        const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; error?: string };
        if (!resp.ok || !data.ok) {
          const error = data.error || `HTTP ${resp.status}`;
          appendLog({ timestampMs: nowMs, channel: 'telegram', category: 'TEST', severity: 'warning', title: logTitle, ok: false, error });
          return { ok: false, error };
        }
        saveTelegramAlertConfig(input.uid, {
          ...config,
          botToken,
          chatId,
          verifiedAt: config.verifiedAt ?? nowMs,
          lastDeliveryAt: nowMs,
          lastDeliveryError: undefined,
        });
        appendLog({ timestampMs: nowMs, channel: 'telegram', category: 'TEST', severity: 'info', title: logTitle, ok: true });
        return { ok: true };
      } catch (err) {
        const error = err instanceof Error ? err.message : 'Network error';
        appendLog({ timestampMs: nowMs, channel: 'telegram', category: 'TEST', severity: 'warning', title: logTitle, ok: false, error });
        return { ok: false, error };
      }
    },
    [appendLog, config, input.firmId, input.lang, input.snapshot, input.uid],
  );

  const setupBotCommands = useCallback(
    async (override?: { botToken: string; chatId?: string }): Promise<{ ok: boolean; error?: string; count?: number }> => {
      const botToken = (override?.botToken ?? config.botToken ?? '').trim();
      const chatId = (override?.chatId ?? config.chatId ?? '').trim();
      if (!botToken) {
        return { ok: false, error: input.lang === 'th' ? 'กรุณากรอก Bot Token ก่อน' : 'Bot Token is required.' };
      }
      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'X-TallyNX-Telegram-Token': botToken,
          ...(chatId ? { 'X-TallyNX-Telegram-Chat-Id': chatId } : {}),
        };
        const resp = await fetch('/api/alerts/telegram/setup-commands', {
          method: 'POST',
          headers,
          body: JSON.stringify({}),
          signal: AbortSignal.timeout(10_000),
          redirect: 'error',
          cache: 'no-store',
        });
        const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; error?: string; commandsRegistered?: number };
        if (!resp.ok || !data.ok) return { ok: false, error: data.error || `HTTP ${resp.status}` };
        return { ok: true, count: data.commandsRegistered };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Network error' };
      }
    },
    [config.botToken, config.chatId, input.lang],
  );

  const registerWebhook = useCallback(
    async (override?: { botToken: string }): Promise<{ ok: boolean; error?: string; webhookUrl?: string; mode?: string }> => {
      const botToken = (override?.botToken ?? config.botToken ?? '').trim();
      if (!botToken) {
        return { ok: false, error: input.lang === 'th' ? 'กรุณากรอก Bot Token ก่อน' : 'Bot Token is required.' };
      }
      const origin = typeof window !== 'undefined' && window.location.origin.startsWith('https://')
        ? window.location.origin
        : undefined;
      try {
        const resp = await fetch('/api/alerts/telegram/register-webhook', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-TallyNX-Telegram-Token': botToken,
          },
          body: JSON.stringify({ publicOrigin: origin }),
          signal: AbortSignal.timeout(10_000),
          redirect: 'error',
          cache: 'no-store',
        });
        const data = (await resp.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          webhookUrl?: string;
          mode?: string;
        };
        if (!resp.ok || !data.ok) return { ok: false, error: data.error || `HTTP ${resp.status}` };
        return { ok: true, webhookUrl: data.webhookUrl, mode: data.mode };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Network error' };
      }
    },
    [config.botToken, input.lang],
  );

  const refreshPairingStatus = useCallback(async (): Promise<OfficialTelegramPairingStatus> => {
    try {
      const idToken = getIdTokenRef.current ? await getIdTokenRef.current().catch(() => null) : null;
      const headers: Record<string, string> = {};
      if (idToken) headers.Authorization = `Bearer ${idToken}`;
      const resp = await fetch('/api/alerts/telegram/pairing-status', {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(8_000),
        redirect: 'error',
        cache: 'no-store',
      });
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        officialBotConfigured?: boolean;
        botUsername?: string;
        linked?: boolean;
        chatIdMasked?: string | null;
        morningBriefingEnabled?: boolean;
        liveBridgeAlertsEnabled?: boolean;
      };
      if (!resp.ok || !data.ok) {
        const fallback: OfficialTelegramPairingStatus = { ...DEFAULT_PAIRING_STATUS, loading: false };
        setPairingStatus(fallback);
        return fallback;
      }
      const linked = Boolean(data.linked);
      let nextState: OfficialTelegramPairingStatus = {
        loading: false,
        officialBotConfigured: Boolean(data.officialBotConfigured),
        botUsername: typeof data.botUsername === 'string' && data.botUsername ? data.botUsername : 'TallyNXRiskBot',
        linked,
        chatIdMasked: typeof data.chatIdMasked === 'string' ? data.chatIdMasked : null,
        morningBriefingEnabled: Boolean(data.morningBriefingEnabled),
        liveBridgeAlertsEnabled: Boolean(data.liveBridgeAlertsEnabled),
        pendingDeepLink: null,
        pendingExpiresAt: null,
      };
      setPairingStatus((prev) => {
        nextState = {
          ...nextState,
          pendingDeepLink: linked ? null : prev.pendingDeepLink,
          pendingExpiresAt: linked ? null : prev.pendingExpiresAt,
        };
        return nextState;
      });
      return nextState;
    } catch {
      const fallback: OfficialTelegramPairingStatus = { ...DEFAULT_PAIRING_STATUS, loading: false };
      setPairingStatus(fallback);
      return fallback;
    }
  }, []);

  const startOfficialPairing = useCallback(async (): Promise<{
    ok: boolean;
    deepLink?: string;
    botUsername?: string;
    expiresAt?: string;
    error?: string;
  }> => {
    const idToken = getIdTokenRef.current ? await getIdTokenRef.current().catch(() => null) : null;
    if (!idToken) {
      return {
        ok: false,
        error: input.lang === 'th' ? 'กรุณาเข้าสู่ระบบก่อนเชื่อมต่อบอททางการ 1-Click' : 'Please sign in first to connect the Official Telegram Bot.',
      };
    }
    try {
      const resp = await fetch('/api/alerts/telegram/link-token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(8_000),
        redirect: 'error',
        cache: 'no-store',
      });
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        deepLink?: string;
        botUsername?: string;
        expiresAt?: string;
        error?: string;
      };
      if (!resp.ok || !data.ok || !data.deepLink) {
        return { ok: false, error: data.error || `HTTP ${resp.status}` };
      }
      setPairingStatus((prev) => ({
        ...prev,
        officialBotConfigured: true,
        botUsername: data.botUsername || prev.botUsername,
        pendingDeepLink: data.deepLink,
        pendingExpiresAt: data.expiresAt ?? null,
      }));
      return {
        ok: true,
        deepLink: data.deepLink,
        botUsername: data.botUsername,
        expiresAt: data.expiresAt,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Network error' };
    }
  }, [input.lang]);

  const updatePairingPrefs = useCallback(
    async (patch: {
      morningBriefingEnabled?: boolean;
      liveBridgeAlertsEnabled?: boolean;
    }): Promise<{ ok: boolean; error?: string }> => {
      const idToken = getIdTokenRef.current ? await getIdTokenRef.current().catch(() => null) : null;
      if (!idToken) {
        return {
          ok: false,
          error: input.lang === 'th' ? 'กรุณาเข้าสู่ระบบก่อนอัปเดตการตั้งค่า' : 'Sign in required to update pairing preferences.',
        };
      }
      try {
        const resp = await fetch('/api/alerts/telegram/pairing-prefs', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({ ...patch, lang: input.lang }),
          signal: AbortSignal.timeout(8_000),
          redirect: 'error',
          cache: 'no-store',
        });
        const data = (await resp.json().catch(() => ({}))) as {
          ok?: boolean;
          morningBriefingEnabled?: boolean;
          liveBridgeAlertsEnabled?: boolean;
          error?: string;
        };
        if (!resp.ok || !data.ok) {
          return { ok: false, error: data.error || `HTTP ${resp.status}` };
        }
        setPairingStatus((prev) => ({
          ...prev,
          morningBriefingEnabled:
            typeof data.morningBriefingEnabled === 'boolean' ? data.morningBriefingEnabled : prev.morningBriefingEnabled,
          liveBridgeAlertsEnabled:
            typeof data.liveBridgeAlertsEnabled === 'boolean' ? data.liveBridgeAlertsEnabled : prev.liveBridgeAlertsEnabled,
        }));
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Network error' };
      }
    },
    [input.lang],
  );

  const unlinkOfficialPairing = useCallback(async (): Promise<{ ok: boolean; error?: string }> => {
    const idToken = getIdTokenRef.current ? await getIdTokenRef.current().catch(() => null) : null;
    if (!idToken) {
      return {
        ok: false,
        error: input.lang === 'th' ? 'กรุณาเข้าสู่ระบบก่อนยกเลิกการเชื่อมต่อ' : 'Sign in required to disconnect Official Telegram Bot.',
      };
    }
    try {
      const resp = await fetch('/api/alerts/telegram/unlink', {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${idToken}`,
        },
        signal: AbortSignal.timeout(8_000),
        redirect: 'error',
        cache: 'no-store',
      });
      const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!resp.ok || !data.ok) {
        return { ok: false, error: data.error || `HTTP ${resp.status}` };
      }
      setPairingStatus((prev) => ({
        ...prev,
        linked: false,
        chatIdMasked: null,
        morningBriefingEnabled: false,
        liveBridgeAlertsEnabled: false,
        pendingDeepLink: null,
        pendingExpiresAt: null,
      }));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Network error' };
    }
  }, [input.lang]);

  // Check Official Bot pairing status whenever the signed-in user changes.
  useEffect(() => {
    void refreshPairingStatus();
  }, [input.uid, refreshPairingStatus]);

  // Tick every 30s while alerts or official pairing are active so approaching news windows & stale feeds are detected promptly.
  useEffect(() => {
    if (!config.enabled && !config.browserEnabled && !pairingStatus.linked) return;
    const timer = window.setInterval(() => {
      setClockTick(Date.now());
      setBrowserPermission(readBrowserPermission());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [config.enabled, config.browserEnabled, pairingStatus.linked]);

  // Periodically sync non-custodial snapshot while verified BYOK or Official Paired Telegram alerts are active (max 1/min).
  useEffect(() => {
    const byokReady = Boolean(config.enabled && config.verifiedAt && config.botToken && config.chatId);
    if (!byokReady && !pairingStatus.linked) return;
    if (Date.now() - lastSnapshotSyncRef.current < SNAPSHOT_SYNC_MIN_INTERVAL_MS) return;
    void syncSnapshotNow();
  }, [clockTick, config.botToken, config.chatId, config.enabled, config.verifiedAt, pairingStatus.linked, syncSnapshotNow]);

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

    const keyboard = getGodtierCommandKeyboard({
      accounts: input.snapshot.accounts,
      activePortId: input.snapshot.activePortId,
      lang: input.lang,
    });

    for (const candidate of due) {
      const title = input.lang === 'th' ? candidate.titleTh : candidate.titleEn;
      const body = input.lang === 'th' ? candidate.bodyTh : candidate.bodyEn;

      if (browserReady) {
        try {
          new Notification(title, { body, tag: candidate.key });
          appendLog({ timestampMs: nowMs, channel: 'browser', category: candidate.category, severity: candidate.severity, title, ok: true });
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
        const html = formatGodtierAlertHtml(candidate, input.lang, {
          dailyUsedPct: input.dailyDrawdownUsedPct,
          timestampIso: new Date(nowMs).toISOString(),
        });
        const botToken = config.botToken;
        const chatId = config.chatId;
        void fetch('/api/alerts/telegram/send', {
          method: 'POST',
          headers: buildTelegramRequestHeaders(botToken, chatId),
          body: JSON.stringify({ text: html, parseMode: 'HTML', replyMarkup: keyboard, lang: input.lang }),
          signal: AbortSignal.timeout(10_000),
          redirect: 'error',
          cache: 'no-store',
        })
          .then(async (resp) => {
            const payload = (await resp.json().catch(() => ({}))) as { ok?: boolean; error?: string };
            if (!resp.ok || !payload.ok) {
              const error = payload.error || `HTTP ${resp.status}`;
              saveTelegramAlertConfig(input.uid, { ...config, lastDeliveryError: error });
              appendLog({ timestampMs: Date.now(), channel: 'telegram', category: candidate.category, severity: candidate.severity, title, ok: false, error });
              return;
            }
            saveTelegramAlertConfig(input.uid, {
              ...config,
              verifiedAt: config.verifiedAt ?? Date.now(),
              lastDeliveryAt: Date.now(),
              lastDeliveryError: undefined,
            });
            appendLog({ timestampMs: Date.now(), channel: 'telegram', category: candidate.category, severity: candidate.severity, title, ok: true });
          })
          .catch((err) => {
            const error = err instanceof Error ? err.message : 'Network error';
            saveTelegramAlertConfig(input.uid, { ...config, lastDeliveryError: error });
            appendLog({ timestampMs: Date.now(), channel: 'telegram', category: candidate.category, severity: candidate.severity, title, ok: false, error });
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
    input.snapshot,
    input.todayIso,
    input.uid,
  ]);

  return {
    isSignedIn: Boolean(input.uid),
    config,
    snapshot: input.snapshot,
    browserPermission,
    deliveryLog,
    pairingStatus,
    refreshPairingStatus,
    startOfficialPairing,
    updatePairingPrefs,
    unlinkOfficialPairing,
    updateConfig,
    clearTelegramCredentials,
    requestBrowserPermission,
    sendTestTelegram,
    sendTestBrowser,
    sendGodtierCard,
    setupBotCommands,
    registerWebhook,
    syncSnapshotNow,
  };
}
