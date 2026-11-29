import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { createTelegramAlertsRouter } from './telegramRouter.js';
import { TELEGRAM_HEADERS } from '../../src/utils/telegramAlerts.js';

const VALID_TOKEN = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
const VALID_CHAT_ID = '987654321';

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
    const badTokenBody = (await badToken.json()) as { code?: string };
    assert.equal(badTokenBody.code, 'INVALID_BOT_TOKEN');

    const badChat = await fetch(`${baseUrl}/api/alerts/telegram/test`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [TELEGRAM_HEADERS.botToken]: VALID_TOKEN,
        [TELEGRAM_HEADERS.chatId]: 'not valid chat!',
      },
      body: JSON.stringify({ lang: 'en' }),
    });
    assert.equal(badChat.status, 400);
    const badChatBody = (await badChat.json()) as { code?: string };
    assert.equal(badChatBody.code, 'INVALID_CHAT_ID');
    assert.equal(called, false);
  });
});

test('POST /api/alerts/telegram/test proxies verified message to api.telegram.org', async () => {
  let capturedUrl = '';
  let capturedPayload: Record<string, unknown> | null = null;
  const router = createTelegramAlertsRouter({
    fetchImpl: async (input, init) => {
      capturedUrl = String(input);
      capturedPayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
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
    const data = (await resp.json()) as { ok: boolean; botVerified: boolean; messageId: number };
    assert.equal(data.ok, true);
    assert.equal(data.botVerified, true);
    assert.equal(data.messageId, 42);
    assert.equal(capturedUrl, `https://api.telegram.org/bot${VALID_TOKEN}/sendMessage`);
    assert.equal(capturedPayload?.chat_id, VALID_CHAT_ID);
    assert.equal(capturedPayload?.disable_web_page_preview, true);
  });
});

test('POST /api/alerts/telegram/send enforces rate limit and requires message text', async () => {
  const router = createTelegramAlertsRouter({
    checkDistributedRateLimit: async () => ({ allowed: false, retryAfterSec: 45 }),
    fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
  });

  await withServer(router, async (baseUrl) => {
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
});

test('POST /api/alerts/telegram/send classifies Telegram 401 and 403 errors cleanly', async () => {
  const router = createTelegramAlertsRouter({
    fetchImpl: async () =>
      new Response(JSON.stringify({ ok: false, description: 'Forbidden: bot was blocked by the user' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      }),
  });

  await withServer(router, async (baseUrl) => {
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
    const data = (await resp.json()) as { ok: boolean; code: string };
    assert.equal(data.ok, false);
    assert.equal(data.code, 'BOT_BLOCKED');
  });
});
