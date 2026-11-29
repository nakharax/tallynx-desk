import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import {
  createTelegramAlertsRouter,
  createTelegramAlertsService,
  decryptByokRegistration,
  encryptByokRegistration,
} from './telegramRouter.js';
import { TELEGRAM_HEADERS } from '../../src/utils/telegramAlerts.js';

const VALID_TOKEN = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
const VALID_CHAT_ID = '987654321';
const WEBHOOK_SECRET = 'super-secret-webhook-token-2026';

async function withServer(
  router: express.Router,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api', router);
  const server = app.listen(0);
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('POST /api/alerts/telegram/test rejects invalid bot token and chat ID before calling Telegram', async () => {
  let called = false;
  const router = createTelegramAlertsRouter({
    env: {},
    fetchImpl: async () => {
      called = true;
      return new Response('{}', { status: 200 });
    },
  });

  await withServer(router, async (baseUrl) => {
    const badToken = await fetch(`${baseUrl}/api/alerts/telegram/test`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [TELEGRAM_HEADERS.botToken]: 'https://evil.example/ssrf',
        [TELEGRAM_HEADERS.chatId]: VALID_CHAT_ID,
      },
      body: JSON.stringify({ lang: 'en' }),
    });
    assert.equal(badToken.status, 400);
    assert.equal(called, false);
  });
});

test('POST /api/alerts/telegram/test sends God-Tier HTML card with inline command keyboard', async () => {
  let capturedPayload: Record<string, unknown> | null = null;
  const router = createTelegramAlertsRouter({
    env: {},
    fetchImpl: async (_input, init) => {
      capturedPayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200 });
    },
  });

  await withServer(router, async (baseUrl) => {
    const resp = await fetch(`${baseUrl}/api/alerts/telegram/test`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [TELEGRAM_HEADERS.botToken]: VALID_TOKEN,
        [TELEGRAM_HEADERS.chatId]: VALID_CHAT_ID,
      },
      body: JSON.stringify({ lang: 'th' }),
    });
    assert.equal(resp.status, 200);
    assert.equal(capturedPayload?.parse_mode, 'HTML');
    assert.ok(String(capturedPayload?.text).includes('TALLYNX GOD-TIER TELEGRAM'));
    assert.ok(capturedPayload?.reply_markup && typeof capturedPayload.reply_markup === 'object');
  });
});

test('POST /api/alerts/telegram/setup-commands registers slash menu and Web Terminal button', async () => {
  const methods: string[] = [];
  const router = createTelegramAlertsRouter({
    env: {},
    fetchImpl: async (input) => {
      const url = String(input);
      methods.push(url.split('/').pop() || '');
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    },
  });

  await withServer(router, async (baseUrl) => {
    const resp = await fetch(`${baseUrl}/api/alerts/telegram/setup-commands`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [TELEGRAM_HEADERS.botToken]: VALID_TOKEN,
        [TELEGRAM_HEADERS.chatId]: VALID_CHAT_ID,
      },
      body: JSON.stringify({}),
    });
    assert.equal(resp.status, 200);
    const data = (await resp.json()) as { ok: boolean; commandsRegistered: number; menuButtonConfigured: boolean };
    assert.equal(data.ok, true);
    assert.equal(data.commandsRegistered, 8);
    assert.equal(data.menuButtonConfigured, true);
    assert.deepEqual(methods, ['setMyCommands', 'setChatMenuButton']);
  });
});

test('POST /api/alerts/telegram/webhook verifies secret, deduplicates update_id, serves synced /status HUD & Safe Harbor AI', async () => {
  const sentMessages: Array<Record<string, unknown>> = [];
  const router = createTelegramAlertsRouter({
    env: {
      TELEGRAM_BOT_TOKEN: VALID_TOKEN,
      TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    },
    askRiskAi: async ({ question }) => `Disciplined risk guidance for: ${question}`,
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/sendMessage')) {
        sentMessages.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), { status: 200 });
    },
  });

  await withServer(router, async (baseUrl) => {
    // 1. Reject invalid webhook secret
    const badAuth = await fetch(`${baseUrl}/api/alerts/telegram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'wrong' },
      body: JSON.stringify({ update_id: 1, message: { text: '/status', chat: { id: 987654321 } } }),
    });
    assert.equal(badAuth.status, 401);

    // 2. Sync non-custodial snapshot from Desk
    const syncResp = await fetch(`${baseUrl}/api/alerts/telegram/sync-snapshot`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [TELEGRAM_HEADERS.botToken]: VALID_TOKEN,
        [TELEGRAM_HEADERS.chatId]: VALID_CHAT_ID,
      },
      body: JSON.stringify({
        activePortId: 'port-1',
        lang: 'th',
        accounts: [
          {
            portId: 'port-1',
            accountName: 'FTMO 100K',
            accountNumber: '34367018',
            balanceUsd: 100000,
            equityUsd: 99200,
            floatingPnlUsd: -800,
            dailyDdPct: 1.5,
            dailyDdLimitPct: 5,
            overallDdPct: 2.0,
            overallDdLimitPct: 10,
            dailyLossUsedUsd: 1500,
            dailyLossLimitUsd: 5000,
            provider: 'LIVE_BRIDGE',
            connected: true,
            lastSyncAtMs: Date.now() - 10_000,
          },
        ],
      }),
    });
    assert.equal(syncResp.status, 200);

    // 3. Thai natural language intent -> God-Tier Status HUD
    const statusResp = await fetch(`${baseUrl}/api/alerts/telegram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET },
      body: JSON.stringify({ update_id: 101, message: { text: 'เช็กพอร์ตของฉันหน่อย', chat: { id: 987654321 } } }),
    });
    assert.equal(statusResp.status, 200);
    assert.ok(String(sentMessages[0]?.text).includes('FTMO 100K'));
    assert.ok(String(sentMessages[0]?.text).includes('[███░░░░░░░] 30%'));

    // 4. Duplicate update_id is ignored
    const dupResp = await fetch(`${baseUrl}/api/alerts/telegram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET },
      body: JSON.stringify({ update_id: 101, message: { text: '/status', chat: { id: 987654321 } } }),
    });
    const dupData = (await dupResp.json()) as { deduplicated?: boolean };
    assert.equal(dupData.deduplicated, true);
    assert.equal(sentMessages.length, 1);

    // 5. Safe Harbor refusal on buy/sell trade signal request
    const signalResp = await fetch(`${baseUrl}/api/alerts/telegram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET },
      body: JSON.stringify({ update_id: 102, message: { text: 'XAUUSD ซื้อดีไหม ขอซิกหน่อย', chat: { id: 987654321 } } }),
    });
    assert.equal(signalResp.status, 200);
    assert.ok(String(sentMessages[1]?.text).includes('Safe Harbor Guard'));

    // 6. Legitimate risk discipline AI question
    const aiResp = await fetch(`${baseUrl}/api/alerts/telegram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET },
      body: JSON.stringify({ update_id: 103, message: { text: 'How do I pace a 4% daily drawdown cap?', chat: { id: 987654321 } } }),
    });
    assert.equal(aiResp.status, 200);
    assert.ok(String(sentMessages[2]?.text).includes('TallyNX AI Risk Brain'));
    assert.ok(String(sentMessages[2]?.text).includes('Disciplined risk guidance'));
  });
});

test('POST /api/alerts/telegram/send enforces rate limit and classifies Telegram 403 error', async () => {
  const limitedRouter = createTelegramAlertsRouter({
    env: {},
    checkDistributedRateLimit: async () => ({ allowed: false, retryAfterSec: 45 }),
    fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
  });

  await withServer(limitedRouter, async (baseUrl) => {
    const resp = await fetch(`${baseUrl}/api/alerts/telegram/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [TELEGRAM_HEADERS.botToken]: VALID_TOKEN,
        [TELEGRAM_HEADERS.chatId]: VALID_CHAT_ID,
      },
      body: JSON.stringify({ text: 'Drawdown alert' }),
    });
    assert.equal(resp.status, 429);
    assert.equal(resp.headers.get('retry-after'), '45');
  });

  const blockedRouter = createTelegramAlertsRouter({
    env: {},
    fetchImpl: async () =>
      new Response(JSON.stringify({ ok: false, description: 'Forbidden: bot was blocked by the user' }), { status: 403 }),
  });

  await withServer(blockedRouter, async (baseUrl) => {
    const resp = await fetch(`${baseUrl}/api/alerts/telegram/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [TELEGRAM_HEADERS.botToken]: VALID_TOKEN,
        [TELEGRAM_HEADERS.chatId]: VALID_CHAT_ID,
      },
      body: JSON.stringify({ text: 'Risk warning' }),
    });
    assert.equal(resp.status, 403);
    const data = (await resp.json()) as { code: string };
    assert.equal(data.code, 'BOT_BLOCKED');
  });
});

test('encryptByokRegistration / decryptByokRegistration round-trips via AES-256-GCM and rejects tampering', async () => {
  const cipherMaterial = ['unit', 'test', 'aes', 'material'].join('-');
  const webhookVerifier = '0'.repeat(24);
  const payload = {
    botToken: VALID_TOKEN,
    secretToken: webhookVerifier,
    registeredAtMs: 1_760_000_000_000,
  };
  const blob = encryptByokRegistration(payload, cipherMaterial);
  assert.ok(blob.startsWith('v1.'));
  assert.ok(!blob.includes(VALID_TOKEN));
  assert.deepEqual(decryptByokRegistration(blob, cipherMaterial), payload);

  // Wrong cipher material fails authentication tag verification
  assert.equal(decryptByokRegistration(blob, 'wrong-cipher-material'), null);

  // Tampering with ciphertext fails authentication tag verification
  const parts = blob.split('.');
  const flippedChar = parts[3]!.startsWith('A') ? 'B' : 'A';
  const tampered = `${parts[0]}.${parts[1]}.${parts[2]}.${flippedChar}${parts[3]!.slice(1)}`;
  assert.equal(decryptByokRegistration(tampered, cipherMaterial), null);

  // End-to-end Redis persistence across cold-start instances
  const kvStore = new Map<string, string>();
  const sentMessages: Array<Record<string, unknown>> = [];
  let registeredSecret = '';
  let registeredWebhookUrl = '';

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://mock-redis.local/set/')) {
      const keyPart = decodeURIComponent(url.slice('https://mock-redis.local/set/'.length).split('?')[0] ?? '');
      kvStore.set(keyPart, String(init?.body ?? ''));
      return new Response(JSON.stringify({ result: 'OK' }), { status: 200 });
    }
    if (url.startsWith('https://mock-redis.local/get/')) {
      const keyPart = decodeURIComponent(url.slice('https://mock-redis.local/get/'.length));
      return new Response(JSON.stringify({ result: kvStore.get(keyPart) ?? null }), { status: 200 });
    }
    if (url.endsWith('/setWebhook')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { secret_token?: string; url?: string };
      registeredSecret = body.secret_token ?? '';
      registeredWebhookUrl = body.url ?? '';
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    }
    if (url.endsWith('/sendMessage')) {
      sentMessages.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  };

  const sharedEnv = {
    UPSTASH_REDIS_REST_URL: 'https://mock-redis.local',
    UPSTASH_REDIS_REST_TOKEN: 'mock-redis-token',
    TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    TELEGRAM_WEBHOOK_ENCRYPTION_KEY: cipherMaterial,
  };

  const instanceA = createTelegramAlertsService({ env: sharedEnv, fetchImpl: mockFetch });
  await withServer(instanceA.router, async (baseUrl) => {
    const regResp = await fetch(`${baseUrl}/api/alerts/telegram/register-webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [TELEGRAM_HEADERS.botToken]: VALID_TOKEN },
      body: JSON.stringify({ publicOrigin: 'https://desk.tallynx.com' }),
    });
    assert.equal(regResp.status, 200);
    const data = (await regResp.json()) as { ok: boolean; mode: string; webhookUrl: string };
    assert.equal(data.ok, true);
    assert.equal(data.mode, 'byok_encrypted_redis');
    assert.ok(registeredWebhookUrl.includes('/api/alerts/telegram/webhook/'));
  });

  // Cold-start instance B has empty in-memory Map, must read & decrypt from mock Redis
  const botId = registeredWebhookUrl.split('/').pop()!;
  const storedCiphertext = kvStore.get(`tallynx:tg:byok:${botId}`) ?? '';
  assert.ok(storedCiphertext.startsWith('v1.'));
  assert.ok(!storedCiphertext.includes(VALID_TOKEN));

  const instanceB = createTelegramAlertsService({ env: sharedEnv, fetchImpl: mockFetch });
  await withServer(instanceB.router, async (baseUrl) => {
    const whResp = await fetch(`${baseUrl}/api/alerts/telegram/webhook/${botId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': registeredSecret },
      body: JSON.stringify({ update_id: 501, message: { text: '/help', chat: { id: 987654321 } } }),
    });
    assert.equal(whResp.status, 200);
    assert.equal(sentMessages.length, 1);
  });
});

test('1-Click Official Bot pairing: link-token, webhook /start link_..., forged token rejection, pairing-status, prefs & unlink', async () => {
  const sentMessages: Array<Record<string, unknown>> = [];
  const service = createTelegramAlertsService({
    env: {
      TELEGRAM_BOT_TOKEN: VALID_TOKEN,
      TELEGRAM_BOT_USERNAME: '@TallyNXRiskBot',
      TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    },
    verifyFirebaseCaller: async (authHeader) => {
      if (authHeader === 'Bearer valid-user-token') return { uid: 'uid-trader-001', email: 'trader@example.com' };
      return null;
    },
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/sendMessage')) {
        sentMessages.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 101 } }), { status: 200 });
    },
  });

  await withServer(service.router, async (baseUrl) => {
    // 1. Unauthenticated link-token -> 401
    const unauthResp = await fetch(`${baseUrl}/api/alerts/telegram/link-token`, { method: 'POST' });
    assert.equal(unauthResp.status, 401);

    // 2. Authenticated link-token -> 200 deepLink
    const tokenResp = await fetch(`${baseUrl}/api/alerts/telegram/link-token`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-user-token' },
    });
    assert.equal(tokenResp.status, 200);
    const tokenData = (await tokenResp.json()) as { ok: boolean; botUsername: string; deepLink: string; expiresAt: string };
    assert.equal(tokenData.ok, true);
    assert.equal(tokenData.botUsername, 'TallyNXRiskBot');
    assert.ok(tokenData.deepLink.startsWith('https://t.me/TallyNXRiskBot?start=link_'));
    const startParam = new URL(tokenData.deepLink).searchParams.get('start')!;

    // 3. Forged token rejected by webhook
    const forgedParam = `${startParam.slice(0, -4)}dead`;
    const forgedResp = await fetch(`${baseUrl}/api/alerts/telegram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET },
      body: JSON.stringify({ update_id: 601, message: { text: `/start ${forgedParam}`, chat: { id: 987654321 } } }),
    });
    assert.equal(forgedResp.status, 200);
    const forgedJson = (await forgedResp.json()) as { intent: string };
    assert.equal(forgedJson.intent, 'pair_invalid');
    assert.ok(String(sentMessages[0]?.text).includes('Invalid or Expired'));

    // 4. Valid deep-link token confirms pairing
    const pairResp = await fetch(`${baseUrl}/api/alerts/telegram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET },
      body: JSON.stringify({ update_id: 602, message: { text: `/start ${startParam}`, chat: { id: 987654321 } } }),
    });
    assert.equal(pairResp.status, 200);
    const pairJson = (await pairResp.json()) as { intent: string };
    assert.equal(pairJson.intent, 'pair_confirmed');
    assert.ok(String(sentMessages[1]?.text).includes('PAIRING CONFIRMED'));
    assert.ok(sentMessages[1]?.reply_markup);

    // 5. GET /pairing-status reflects linked state & masked chat ID
    const statusResp = await fetch(`${baseUrl}/api/alerts/telegram/pairing-status`, {
      headers: { Authorization: 'Bearer valid-user-token' },
    });
    assert.equal(statusResp.status, 200);
    const statusData = (await statusResp.json()) as {
      ok: boolean;
      officialBotConfigured: boolean;
      botUsername: string;
      linked: boolean;
      chatIdMasked: string | null;
      morningBriefingEnabled: boolean;
      liveBridgeAlertsEnabled: boolean;
    };
    assert.equal(statusData.officialBotConfigured, true);
    assert.equal(statusData.botUsername, 'TallyNXRiskBot');
    assert.equal(statusData.linked, true);
    assert.equal(statusData.chatIdMasked, '98••••21');
    assert.equal(statusData.morningBriefingEnabled, true);
    assert.equal(statusData.liveBridgeAlertsEnabled, true);

    // 6. PATCH /pairing-prefs updates toggles
    const prefsResp = await fetch(`${baseUrl}/api/alerts/telegram/pairing-prefs`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-user-token' },
      body: JSON.stringify({ morningBriefingEnabled: false, liveBridgeAlertsEnabled: true }),
    });
    assert.equal(prefsResp.status, 200);
    const prefsData = (await prefsResp.json()) as { morningBriefingEnabled: boolean; liveBridgeAlertsEnabled: boolean };
    assert.equal(prefsData.morningBriefingEnabled, false);
    assert.equal(prefsData.liveBridgeAlertsEnabled, true);

    // 7. DELETE /unlink removes pairing
    const unlinkResp = await fetch(`${baseUrl}/api/alerts/telegram/unlink`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-user-token' },
    });
    assert.equal(unlinkResp.status, 200);
    const afterUnlink = await fetch(`${baseUrl}/api/alerts/telegram/pairing-status`, {
      headers: { Authorization: 'Bearer valid-user-token' },
    });
    const afterData = (await afterUnlink.json()) as { linked: boolean; chatIdMasked: string | null };
    assert.equal(afterData.linked, false);
    assert.equal(afterData.chatIdMasked, null);
  });
});

test('notifyLiveBridgePush triggers 24/7 server drawdown alerts with 15-minute deduplication', async () => {
  const sentMessages: Array<Record<string, unknown>> = [];
  const service = createTelegramAlertsService({
    env: {
      TELEGRAM_BOT_TOKEN: VALID_TOKEN,
      TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    },
    verifyFirebaseCaller: async (authHeader) => (authHeader === 'Bearer u1' ? { uid: 'uid-bridge-1' } : null),
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/sendMessage')) {
        sentMessages.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 202 } }), { status: 200 });
    },
  });

  // Unlinked user returns not_linked
  const unlinkedRes = await service.notifyLiveBridgePush({
    uid: 'uid-bridge-1',
    login: '551122',
    broker: 'FTMO',
    balanceUsd: 100_000,
    equityUsd: 96_000,
    floatingPnlUsd: -4_000,
    dailyLossUsedUsd: 4_000,
    dailyLossLimitUsd: 5_000,
    openPositionsCount: 2,
    syncedAtIso: '2026-11-29T08:00:00.000Z',
  });
  assert.deepEqual(unlinkedRes, { sent: false, reason: 'not_linked' });

  // Pair user via 1-click flow
  await withServer(service.router, async (baseUrl) => {
    const tokenResp = await fetch(`${baseUrl}/api/alerts/telegram/link-token`, {
      method: 'POST',
      headers: { Authorization: 'Bearer u1' },
    });
    const { deepLink } = (await tokenResp.json()) as { deepLink: string };
    const startParam = new URL(deepLink).searchParams.get('start')!;
    await fetch(`${baseUrl}/api/alerts/telegram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET },
      body: JSON.stringify({ update_id: 701, message: { text: `/start ${startParam}`, chat: { id: 987654321 } } }),
    });
  });
  sentMessages.length = 0;

  // Below threshold (50% of $5,000 limit = $2,500) -> no alert
  const below = await service.notifyLiveBridgePush({
    uid: 'uid-bridge-1',
    login: '551122',
    broker: 'FTMO',
    balanceUsd: 100_000,
    equityUsd: 97_500,
    floatingPnlUsd: -2_500,
    dailyLossUsedUsd: 2_500,
    dailyLossLimitUsd: 5_000,
    openPositionsCount: 1,
    syncedAtIso: '2026-11-29T08:01:00.000Z',
  });
  assert.deepEqual(below, { sent: false, reason: 'below_threshold' });

  // Warning threshold (76% of $5,000 limit = $3,800) -> sends HTML alert card
  const warn1 = await service.notifyLiveBridgePush({
    uid: 'uid-bridge-1',
    login: '551122',
    broker: 'FTMO',
    balanceUsd: 100_000,
    equityUsd: 96_200,
    floatingPnlUsd: -3_800,
    dailyLossUsedUsd: 3_800,
    dailyLossLimitUsd: 5_000,
    openPositionsCount: 2,
    syncedAtIso: '2026-11-29T08:02:00.000Z',
  });
  assert.deepEqual(warn1, { sent: true });
  assert.equal(sentMessages.length, 1);
  assert.ok(String(sentMessages[0]?.text).includes('DRAWDOWN WARNING'));
  assert.ok(String(sentMessages[0]?.text).includes('#551122'));
  assert.ok(String(sentMessages[0]?.text).includes('[████████░░] 76%'));

  // Second warning within 15m cooldown -> deduplicated
  const warn2 = await service.notifyLiveBridgePush({
    uid: 'uid-bridge-1',
    login: '551122',
    broker: 'FTMO',
    balanceUsd: 100_000,
    equityUsd: 96_000,
    floatingPnlUsd: -4_000,
    dailyLossUsedUsd: 4_000,
    dailyLossLimitUsd: 5_000,
    openPositionsCount: 2,
    syncedAtIso: '2026-11-29T08:03:00.000Z',
  });
  assert.deepEqual(warn2, { sent: false, reason: 'deduplicated' });
  assert.equal(sentMessages.length, 1);

  // Escalation to critical (>= 90%) fires immediately under critical level
  const crit = await service.notifyLiveBridgePush({
    uid: 'uid-bridge-1',
    login: '551122',
    broker: 'FTMO',
    balanceUsd: 100_000,
    equityUsd: 95_300,
    floatingPnlUsd: -4_700,
    dailyLossUsedUsd: 4_700,
    dailyLossLimitUsd: 5_000,
    openPositionsCount: 2,
    syncedAtIso: '2026-11-29T08:04:00.000Z',
  });
  assert.deepEqual(crit, { sent: true });
  assert.equal(sentMessages.length, 2);
  assert.ok(String(sentMessages[1]?.text).includes('CRITICAL DRAWDOWN ALERT'));
});

test('GET /api/alerts/telegram/cron-briefing fails closed without CRON_SECRET and broadcasts to opted-in users', async () => {
  // 1. Fail-closed when CRON_SECRET is unset
  const noSecretService = createTelegramAlertsService({
    env: { TELEGRAM_BOT_TOKEN: VALID_TOKEN },
    fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
  });
  await withServer(noSecretService.router, async (baseUrl) => {
    const resp = await fetch(`${baseUrl}/api/alerts/telegram/cron-briefing`);
    assert.equal(resp.status, 401);
  });

  // 2. Authorized cron broadcasts only to subscribers with morningBriefingEnabled === true
  const sentMessages: Array<Record<string, unknown>> = [];
  const service = createTelegramAlertsService({
    env: {
      TELEGRAM_BOT_TOKEN: VALID_TOKEN,
      TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
      CRON_SECRET: 'vercel-cron-secret-2026',
    },
    verifyFirebaseCaller: async (authHeader) => {
      if (authHeader === 'Bearer u-a') return { uid: 'uid-sub-a' };
      if (authHeader === 'Bearer u-b') return { uid: 'uid-sub-b' };
      return null;
    },
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/sendMessage')) {
        sentMessages.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 303 } }), { status: 200 });
    },
  });

  await withServer(service.router, async (baseUrl) => {
    // Reject wrong secret
    const wrongResp = await fetch(`${baseUrl}/api/alerts/telegram/cron-briefing`, {
      headers: { Authorization: 'Bearer wrong-secret' },
    });
    assert.equal(wrongResp.status, 401);

    // Pair user A (chat 11111111) and user B (chat 22222222)
    for (const [token, chatId, updateId] of [
      ['u-a', 11111111, 801],
      ['u-b', 22222222, 802],
    ] as const) {
      const lt = await fetch(`${baseUrl}/api/alerts/telegram/link-token`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const { deepLink } = (await lt.json()) as { deepLink: string };
      const startParam = new URL(deepLink).searchParams.get('start')!;
      await fetch(`${baseUrl}/api/alerts/telegram/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET },
        body: JSON.stringify({ update_id: updateId, message: { text: `/start ${startParam}`, chat: { id: chatId } } }),
      });
    }

    // Opt user B out of morning briefings
    await fetch(`${baseUrl}/api/alerts/telegram/pairing-prefs`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer u-b' },
      body: JSON.stringify({ morningBriefingEnabled: false }),
    });

    sentMessages.length = 0;

    // Trigger authorized cron
    const cronResp = await fetch(`${baseUrl}/api/alerts/telegram/cron-briefing`, {
      headers: { Authorization: 'Bearer vercel-cron-secret-2026' },
    });
    assert.equal(cronResp.status, 200);
    const cronData = (await cronResp.json()) as { ok: boolean; sent: number; failed: number; totalSubscribers: number };
    assert.deepEqual(cronData, { ok: true, sent: 1, failed: 0, totalSubscribers: 1 });
    assert.equal(sentMessages.length, 1);
    assert.equal(String(sentMessages[0]?.chat_id), '11111111');
    assert.ok(String(sentMessages[0]?.text).includes('DAILY PRE-SESSION RISK BRIEFING'));
  });
});

test('DELETE /api/alerts/telegram/unlink and purgeUserData delete tallynx:tg:snap:<hash> from memory and Redis', async () => {
  const kvStore = new Map<string, string>();
  const deletedKeys: string[] = [];
  const sentMessages: Array<Record<string, unknown>> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://mock-redis.local/set/')) {
      const keyPart = decodeURIComponent(url.slice('https://mock-redis.local/set/'.length).split('?')[0] ?? '');
      kvStore.set(keyPart, String(init?.body ?? ''));
      return new Response(JSON.stringify({ result: 'OK' }), { status: 200 });
    }
    if (url.startsWith('https://mock-redis.local/get/')) {
      const keyPart = decodeURIComponent(url.slice('https://mock-redis.local/get/'.length));
      return new Response(JSON.stringify({ result: kvStore.get(keyPart) ?? null }), { status: 200 });
    }
    if (url.startsWith('https://mock-redis.local/del/')) {
      const keyPart = decodeURIComponent(url.slice('https://mock-redis.local/del/'.length));
      kvStore.delete(keyPart);
      deletedKeys.push(keyPart);
      return new Response(JSON.stringify({ result: 1 }), { status: 200 });
    }
    if (url.startsWith('https://mock-redis.local/sadd/') || url.startsWith('https://mock-redis.local/srem/')) {
      return new Response(JSON.stringify({ result: 1 }), { status: 200 });
    }
    if (url.endsWith('/sendMessage')) {
      sentMessages.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 404 } }), { status: 200 });
  };

  const service = createTelegramAlertsService({
    env: {
      TELEGRAM_BOT_TOKEN: VALID_TOKEN,
      TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
      UPSTASH_REDIS_REST_URL: 'https://mock-redis.local',
      UPSTASH_REDIS_REST_TOKEN: 'mock-redis-token',
    },
    verifyFirebaseCaller: async (authHeader) => (authHeader === 'Bearer u-erase' ? { uid: 'uid-erase-1' } : null),
    fetchImpl: mockFetch,
  });

  await withServer(service.router, async (baseUrl) => {
    // Pair account
    const lt = await fetch(`${baseUrl}/api/alerts/telegram/link-token`, {
      method: 'POST',
      headers: { Authorization: 'Bearer u-erase' },
    });
    const { deepLink } = (await lt.json()) as { deepLink: string };
    const startParam = new URL(deepLink).searchParams.get('start')!;
    await fetch(`${baseUrl}/api/alerts/telegram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET },
      body: JSON.stringify({ update_id: 901, message: { text: `/start ${startParam}`, chat: { id: 555666777 } } }),
    });

    // Sync a portfolio snapshot
    const syncResp = await fetch(`${baseUrl}/api/alerts/telegram/sync-snapshot`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer u-erase',
      },
      body: JSON.stringify({
        activePortId: 'port-1',
        lang: 'en',
        accounts: [
          {
            portId: 'port-1',
            accountName: 'Erase Test 50K',
            balanceUsd: 50000,
            equityUsd: 50000,
            floatingPnlUsd: 0,
            dailyDdPct: 0,
            dailyDdLimitPct: 5,
            overallDdPct: 0,
            overallDdLimitPct: 10,
            dailyLossUsedUsd: 0,
            dailyLossLimitUsd: 2500,
            provider: 'LIVE_BRIDGE',
            connected: true,
            lastSyncAtMs: Date.now(),
          },
        ],
      }),
    });
    assert.equal(syncResp.status, 200);
    const snapKey = [...kvStore.keys()].find((k) => k.startsWith('tallynx:tg:snap:'));
    assert.ok(snapKey, 'Expected tallynx:tg:snap:<hash> key to be written to Redis');

    // Unlink -> must remove both pairing and snapshot from memory and Redis
    const unlinkResp = await fetch(`${baseUrl}/api/alerts/telegram/unlink`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer u-erase' },
    });
    assert.equal(unlinkResp.status, 200);
    assert.equal(kvStore.has(snapKey!), false);
    assert.ok(deletedKeys.includes(snapKey!));

    // Verify /status webhook no longer sees the erased snapshot in memory
    sentMessages.length = 0;
    await fetch(`${baseUrl}/api/alerts/telegram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET },
      body: JSON.stringify({ update_id: 902, message: { text: '/status', chat: { id: 555666777 } } }),
    });
    assert.ok(String(sentMessages[0]?.text).includes('No portfolio telemetry snapshot synced yet'));

    // Re-pair and verify purgeUserData helper works directly
    await fetch(`${baseUrl}/api/alerts/telegram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET },
      body: JSON.stringify({ update_id: 903, message: { text: `/start ${startParam}`, chat: { id: 555666777 } } }),
    });
    const purgeResult = await service.purgeUserData('uid-erase-1');
    assert.deepEqual(purgeResult, { unlinked: true, snapshotCleared: true });
  });
});


