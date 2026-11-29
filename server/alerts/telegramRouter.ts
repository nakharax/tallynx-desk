import crypto from 'node:crypto';
import express, { type Request, type Response } from 'express';
import {
  TELEGRAM_HEADERS,
  TELEGRAM_MAX_TEXT_LENGTH,
  normalizeTelegramBotToken,
  normalizeTelegramChatId,
} from '../../src/utils/telegramAlerts.js';

export interface TelegramRouterOptions {
  checkDistributedRateLimit?: (
    key: string,
    maxRequests?: number,
  ) => Promise<{ allowed: boolean; retryAfterSec: number }>;
  fetchImpl?: typeof fetch;
}

interface TelegramSendResult {
  ok: boolean;
  status: number;
  messageId?: number;
  errorCode?: string;
  errorMessage?: string;
}

function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0]?.trim() || 'unknown';
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function hashKey(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function sanitizeAlertText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, TELEGRAM_MAX_TEXT_LENGTH);
}

function classifyTelegramFailure(status: number, description: string): { code: string; message: string } {
  const lower = description.toLowerCase();
  if (status === 401 || lower.includes('unauthorized')) {
    return { code: 'INVALID_BOT_TOKEN', message: 'Telegram rejected the bot token. Verify the token from @BotFather.' };
  }
  if (status === 403 || lower.includes('blocked') || lower.includes('forbidden')) {
    return { code: 'BOT_BLOCKED', message: 'Telegram blocked delivery. Send /start to your bot first or check group permissions.' };
  }
  if (status === 400 && (lower.includes('chat not found') || lower.includes('chat_id'))) {
    return { code: 'CHAT_NOT_FOUND', message: 'Telegram chat not found. Send /start to your bot and verify your Chat ID.' };
  }
  if (status === 429) {
    return { code: 'TELEGRAM_RATE_LIMITED', message: 'Telegram rate limit reached. Wait a moment before retrying.' };
  }
  return { code: 'TELEGRAM_API_ERROR', message: description || `Telegram returned HTTP ${status}.` };
}

async function sendTelegramMessage(
  botToken: string,
  chatId: string,
  text: string,
  fetchImpl: typeof fetch,
): Promise<TelegramSendResult> {
  // Host is strictly fixed to api.telegram.org and botToken is regex-validated to prevent SSRF/path traversal.
  const endpoint = `https://api.telegram.org/bot${botToken}/sendMessage`;
  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    });
    const payload = (await response.json().catch(() => null)) as {
      ok?: boolean;
      result?: { message_id?: number };
      description?: string;
    } | null;

    if (response.ok && payload?.ok) {
      return {
        ok: true,
        status: 200,
        messageId: typeof payload.result?.message_id === 'number' ? payload.result.message_id : undefined,
      };
    }

    const classified = classifyTelegramFailure(response.status, String(payload?.description ?? ''));
    return {
      ok: false,
      status: response.status >= 400 && response.status < 500 ? response.status : 502,
      errorCode: classified.code,
      errorMessage: classified.message,
    };
  } catch (err) {
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return {
      ok: false,
      status: 504,
      errorCode: isTimeout ? 'TELEGRAM_TIMEOUT' : 'TELEGRAM_NETWORK_ERROR',
      errorMessage: isTimeout
        ? 'Telegram API request timed out.'
        : 'Could not reach Telegram Bot API.',
    };
  }
}

export function createTelegramAlertsRouter(options: TelegramRouterOptions = {}): express.Router {
  const router = express.Router();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  async function handleRelay(
    req: Request,
    res: Response,
    mode: 'test' | 'send',
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    const botToken = normalizeTelegramBotToken(req.get(TELEGRAM_HEADERS.botToken));
    const chatId = normalizeTelegramChatId(req.get(TELEGRAM_HEADERS.chatId));

    if (!botToken) {
      res.status(400).json({
        ok: false,
        code: 'INVALID_BOT_TOKEN',
        error: 'Invalid or missing Telegram bot token header.',
      });
      return;
    }
    if (!chatId) {
      res.status(400).json({
        ok: false,
        code: 'INVALID_CHAT_ID',
        error: 'Invalid or missing Telegram Chat ID header.',
      });
      return;
    }

    if (options.checkDistributedRateLimit) {
      const rateKey = `tg:${mode}:${getClientIp(req)}:${hashKey(chatId)}`;
      const maxRequests = mode === 'test' ? 10 : 20;
      const limit = await options.checkDistributedRateLimit(rateKey, maxRequests);
      if (!limit.allowed) {
        res.setHeader('Retry-After', String(limit.retryAfterSec));
        res.status(429).json({
          ok: false,
          code: 'RATE_LIMITED',
          error: `Too many Telegram alert requests. Retry in ${limit.retryAfterSec}s.`,
        });
        return;
      }
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const lang = body.lang === 'th' ? 'th' : 'en';
    const text =
      mode === 'test'
        ? sanitizeAlertText(body.text) ??
          (lang === 'th'
            ? '✅ ทดสอบการเชื่อมต่อ TallyNX Desk สำเร็จ\n\nบอท Telegram BYOK พร้อมรับแจ้งเตือน Drawdown, วินัยการเทรด, ข่าวแดง US Macro และสถานะ MT5 Live Bridge แล้ว'
            : '✅ TallyNX Desk Telegram Alert Connected\n\nYour BYOK Telegram bot is verified for drawdown, behavioral guardrail, US macro news blackout, and live feed alerts.')
        : sanitizeAlertText(body.text);

    if (!text) {
      res.status(400).json({
        ok: false,
        code: 'INVALID_MESSAGE_TEXT',
        error: 'Alert message text is required.',
      });
      return;
    }

    const result = await sendTelegramMessage(botToken, chatId, text, fetchImpl);
    if (!result.ok) {
      res.status(result.status).json({
        ok: false,
        code: result.errorCode ?? 'TELEGRAM_API_ERROR',
        error: result.errorMessage ?? 'Telegram delivery failed.',
      });
      return;
    }

    res.json({
      ok: true,
      botVerified: true,
      messageId: result.messageId ?? null,
      sentAt: new Date().toISOString(),
    });
  }

  router.post('/alerts/telegram/test', (req, res) => {
    void handleRelay(req, res, 'test');
  });

  router.post('/alerts/telegram/send', (req, res) => {
    void handleRelay(req, res, 'send');
  });

  return router;
}
