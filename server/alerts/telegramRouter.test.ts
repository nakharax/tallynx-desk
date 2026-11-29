import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { createTelegramAlertsRouter } from './telegramRouter.js';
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
