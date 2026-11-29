import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TELEGRAM_ALERT_CONFIG,
  evaluateDeskAlertCandidates,
  filterDueAlertCandidates,
  formatTelegramAlertMessage,
  getTelegramAlertPillState,
  isValidTelegramBotToken,
  isValidTelegramChatId,
  sanitizeTelegramAlertConfig,
  type TelegramAlertConfig,
} from './telegramAlerts.js';

const VALID_TOKEN = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
const VALID_CHAT_ID = '-1001234567890';

const CLEAR_NEWS = {
  status: 'CLEAR' as const,
  eventName: 'US CPI',
  eventNameTh: 'ดัชนีราคาผู้บริโภคสหรัฐฯ (CPI)',
  eventAtMs: Date.UTC(2026, 11, 10, 13, 30),
  minutesUntil: 180,
  windowMinutes: 5,
  ruleSummaryEn: 'Modeled window of 5 min before and after release.',
  ruleSummaryTh: 'ช่วงเฝ้าระวังจำลอง 5 นาทีก่อนและหลังประกาศ',
};

test('validates Telegram BotFather tokens and chat IDs strictly', () => {
  assert.equal(isValidTelegramBotToken(VALID_TOKEN), true);
  assert.equal(isValidTelegramBotToken('bad-token'), false);
  assert.equal(isValidTelegramBotToken('123:short'), false);
  assert.equal(isValidTelegramBotToken(`${VALID_TOKEN}/evil`), false);

  assert.equal(isValidTelegramChatId(VALID_CHAT_ID), true);
  assert.equal(isValidTelegramChatId('12345678'), true);
  assert.equal(isValidTelegramChatId('@tallynx_alerts'), true);
  assert.equal(isValidTelegramChatId('12'), false);
  assert.equal(isValidTelegramChatId('@123invalid'), false);
});

test('sanitizes config thresholds and disables Telegram when credentials are incomplete', () => {
  const clean = sanitizeTelegramAlertConfig({
    enabled: true,
    botToken: 'invalid',
    chatId: VALID_CHAT_ID,
    drawdownWarnPct: 85,
    drawdownCriticalPct: 80,
    newsLeadMinutes: 200,
    cooldownMinutes: 1,
  });
  assert.equal(clean.enabled, false);
  assert.equal(clean.botToken, undefined);
  assert.equal(clean.drawdownWarnPct, 85);
  assert.equal(clean.drawdownCriticalPct, 90);
  assert.equal(clean.newsLeadMinutes, 60);
  assert.equal(clean.cooldownMinutes, 5);
});

test('computes honest live status pill states for Telegram alerts', () => {
  assert.equal(getTelegramAlertPillState(DEFAULT_TELEGRAM_ALERT_CONFIG).state, 'disconnected');

  const unverified: TelegramAlertConfig = {
    ...DEFAULT_TELEGRAM_ALERT_CONFIG,
    enabled: true,
    botToken: VALID_TOKEN,
    chatId: VALID_CHAT_ID,
  };
  assert.equal(getTelegramAlertPillState(unverified).state, 'unavailable');

  const verifiedActive: TelegramAlertConfig = {
    ...unverified,
    verifiedAt: Date.now(),
  };
  assert.equal(getTelegramAlertPillState(verifiedActive).state, 'connected');

  const deliveryError: TelegramAlertConfig = {
    ...verifiedActive,
    lastDeliveryError: 'BOT_BLOCKED',
  };
  assert.equal(getTelegramAlertPillState(deliveryError).state, 'expired');
});

test('evaluates drawdown, behavioral, macro news, and live feed alert candidates with privacy masking', () => {
  const nowMs = Date.UTC(2026, 11, 10, 13, 20);
  const config: TelegramAlertConfig = {
    ...DEFAULT_TELEGRAM_ALERT_CONFIG,
    enabled: true,
    botToken: VALID_TOKEN,
    chatId: VALID_CHAT_ID,
    verifiedAt: nowMs - 10_000,
  };

  const candidates = evaluateDeskAlertCandidates({
    config,
    accountName: 'FTMO 100K',
    portId: 'port-1',
    todayIso: '2026-12-10',
    dailyDrawdownUsedPct: 92.5,
    dailyDrawdownUsedUsd: 4625,
    dailyDrawdownLimitUsd: 5000,
    behavioralAlerts: [
      {
        id: 'revenge-1',
        code: 'REVENGE_TRADE',
        severity: 'critical',
        title: 'Revenge Trade Cluster',
        detail: '3 losses within 12 minutes',
        metricBadge: '3L / 12m',
      },
      {
        id: 'dd-dup',
        code: 'DAILY_DD_NEAR_LIMIT',
        severity: 'critical',
        title: 'Daily DD Near Limit',
        detail: 'Duplicate when drawdownEnabled is true',
        metricBadge: '92.5%',
      },
    ],
    newsReading: {
      ...CLEAR_NEWS,
      status: 'APPROACHING',
      minutesUntil: 10,
    },
    liveFeed: {
      provider: 'LIVE_BRIDGE',
      connected: true,
      reconnectRequired: false,
      error: null,
      floatingPnlUsd: -3000,
      lastSyncAt: nowMs - 8 * 60_000,
      nowMs,
    },
    privacyMasked: true,
  });

  const keys = candidates.map((c) => c.key);
  assert.ok(keys.includes('dd:critical:port-1:2026-12-10'));
  assert.ok(keys.includes('guard:REVENGE_TRADE:port-1:2026-12-10'));
  assert.ok(!keys.some((k) => k.includes('DAILY_DD_NEAR_LIMIT')));
  assert.ok(keys.includes(`news:lead:${CLEAR_NEWS.eventAtMs}`));
  assert.ok(keys.includes('feed:stale:port-1:LIVE_BRIDGE'));
  assert.ok(keys.includes('feed:float:port-1:2026-12-10'));

  const ddAlert = candidates.find((c) => c.key.startsWith('dd:critical'));
  assert.ok(ddAlert?.bodyEn.includes('[masked]'));
  assert.ok(!ddAlert?.bodyEn.includes('4625'));

  const formatted = formatTelegramAlertMessage(ddAlert!, 'th', '2026-12-10T13:20:00.000Z');
  assert.ok(formatted.includes('🚨'));
  assert.ok(formatted.includes('TallyNX Desk'));
});

test('deduplicates due alerts within cooldown window', () => {
  const nowMs = 1_700_000_000_000;
  const candidate = {
    key: 'dd:warn:port-1:2026-12-10',
    category: 'DRAWDOWN' as const,
    severity: 'warning' as const,
    titleEn: 'Warn',
    titleTh: 'เตือน',
    bodyEn: 'Body',
    bodyTh: 'ข้อความ',
  };
  const recent = filterDueAlertCandidates([candidate], { [candidate.key]: nowMs - 5 * 60_000 }, 15, nowMs);
  assert.equal(recent.length, 0);

  const expired = filterDueAlertCandidates([candidate], { [candidate.key]: nowMs - 20 * 60_000 }, 15, nowMs);
  assert.equal(expired.length, 1);
});
