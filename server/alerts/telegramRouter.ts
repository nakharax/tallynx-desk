import crypto from 'node:crypto';
import express, { type Request, type Response } from 'express';
import {
  TELEGRAM_HEADERS,
  TELEGRAM_MAX_TEXT_LENGTH,
  normalizeTelegramBotToken,
  normalizeTelegramChatId,
} from '../../src/utils/telegramAlerts.js';
import {
  DEFAULT_DESK_APP_URL,
  TELEGRAM_GODTIER_BOT_COMMANDS,
  escapeTelegramHtml,
  formatCooldownCardMessage,
  formatDrawdownHeadroomMessage,
  formatGodtierHelpMessage,
  formatGodtierStatusMessage,
  formatMacroNewsMessage,
  formatMorningBriefingMessage,
  formatPropRulesMessage,
  formatQuickRiskMessage,
  getGodtierCommandKeyboard,
  parseTelegramCommandOrIntent,
  renderAsciiRiskGauge,
  type TelegramAccountSnapshot,
  type TelegramDeskSnapshot,
  type TelegramInlineKeyboardMarkup,
} from '../../src/utils/telegramGodtier.js';
import type { DeskLanguage } from '../../src/utils/deskI18n.js';

export interface TelegramRiskAiInput {
  question: string;
  lang: DeskLanguage;
  snapshot: TelegramDeskSnapshot | null;
}

export interface TelegramFirebaseCaller {
  uid: string;
  email?: string | null;
}

export interface TelegramRouterOptions {
  checkDistributedRateLimit?: (
    key: string,
    maxRequests?: number,
  ) => Promise<{ allowed: boolean; retryAfterSec: number }>;
  verifyFirebaseCaller?: (authHeader: string | undefined) => Promise<TelegramFirebaseCaller | null>;
  fetchImpl?: typeof fetch;
  askRiskAi?: (input: TelegramRiskAiInput) => Promise<string | null>;
  env?: NodeJS.ProcessEnv;
}

export interface LiveBridgePushWatchdogInput {
  uid: string;
  login: string;
  broker?: string;
  balanceUsd: number | null;
  equityUsd: number | null;
  floatingPnlUsd: number | null;
  dailyLossUsedUsd: number | null;
  dailyLossLimitUsd: number | null;
  openPositionsCount: number;
  syncedAtIso: string;
}

export interface TelegramAlertsService {
  router: express.Router;
  notifyLiveBridgePush: (params: LiveBridgePushWatchdogInput) => Promise<{ sent: boolean; reason?: string }>;
  purgeUserData: (uid: string) => Promise<{ unlinked: boolean; snapshotCleared: boolean }>;
}

interface TelegramSendResult {
  ok: boolean;
  status: number;
  messageId?: number;
  errorCode?: string;
  errorMessage?: string;
}

export interface ByokWebhookRegistration {
  botToken: string;
  secretToken: string;
  registeredAtMs: number;
}

interface OfficialPairingRecord {
  uid: string;
  chatId: string;
  pairedAtMs: number;
  morningBriefingEnabled: boolean;
  liveBridgeAlertsEnabled: boolean;
  lang: DeskLanguage;
}

interface TelegramUpdate {
  update_id?: number;
  message?: {
    text?: string;
    chat?: { id?: number | string };
    from?: { language_code?: string };
  };
  edited_message?: {
    text?: string;
    chat?: { id?: number | string };
    from?: { language_code?: string };
  };
  callback_query?: {
    id?: string;
    data?: string;
    message?: { chat?: { id?: number | string } };
    from?: { language_code?: string };
  };
}

const TRADE_SIGNAL_REFUSAL_RE =
  /(\b(buy|sell|long|short|entry|signal|tp\d?|take\s*profit|stop\s*loss\s*price|price\s*target|should\s+i\s+(buy|sell)|guarantee|guaranteed?\s+(profit|pass))\b|ซื้อดีไหม|ขายดีไหม|เข้าบาย|เข้าเซล|ขอซิก|ซิกแนล|จุดเข้า|(?:กำไร|ผ่าน|รวย)\s*แน่นอน)/i;

const SNAPSHOT_TTL_SEC = 24 * 60 * 60;
const PAIRING_TTL_SEC = 30 * 24 * 60 * 60;
const BYOK_REDIS_TTL_SEC = 7 * 24 * 60 * 60;
const LINK_TOKEN_TTL_MS = 10 * 60 * 1000;
const WATCHDOG_COOLDOWN_MS = 15 * 60 * 1000;
const WATCHDOG_COOLDOWN_SEC = 15 * 60;
const MAX_LOCAL_SNAPSHOTS = 1024;
const MAX_SEEN_UPDATES = 2048;
const MAX_DAILY_AI_PER_CHAT = 20;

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

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function maskChatId(chatId: string): string {
  const trimmed = chatId.trim();
  if (trimmed.length <= 4) return '••••';
  return `${trimmed.slice(0, 2)}••••${trimmed.slice(-2)}`;
}

export function encryptByokRegistration(payload: ByokWebhookRegistration, keyMaterial: string): string {
  const key = crypto.createHash('sha256').update(keyMaterial).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${authTag.toString('base64url')}.${ciphertext.toString('base64url')}`;
}

export function decryptByokRegistration(blob: string, keyMaterial: string): ByokWebhookRegistration | null {
  if (typeof blob !== 'string') return null;
  const parts = blob.trim().split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  try {
    const iv = Buffer.from(parts[1] ?? '', 'base64url');
    const authTag = Buffer.from(parts[2] ?? '', 'base64url');
    const ciphertext = Buffer.from(parts[3] ?? '', 'base64url');
    if (iv.length !== 12 || authTag.length !== 16 || ciphertext.length === 0) return null;
    const key = crypto.createHash('sha256').update(keyMaterial).digest();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(decrypted) as Partial<ByokWebhookRegistration>;
    if (
      typeof parsed?.botToken === 'string' &&
      typeof parsed?.secretToken === 'string' &&
      typeof parsed?.registeredAtMs === 'number' &&
      Number.isFinite(parsed.registeredAtMs)
    ) {
      return {
        botToken: parsed.botToken,
        secretToken: parsed.secretToken,
        registeredAtMs: parsed.registeredAtMs,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function sanitizeAlertText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, TELEGRAM_MAX_TEXT_LENGTH * 2);
}

function detectLanguage(text: string, langCode?: string, fallback: DeskLanguage = 'en'): DeskLanguage {
  if (/[\u0E00-\u0E7F]/.test(text)) return 'th';
  if (langCode && langCode.toLowerCase().startsWith('th')) return 'th';
  return fallback;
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

function sanitizeAccountSnapshot(raw: unknown): TelegramAccountSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const portId = typeof obj.portId === 'string' && obj.portId.trim() ? obj.portId.trim().slice(0, 64) : '';
  const accountName =
    typeof obj.accountName === 'string' && obj.accountName.trim() ? obj.accountName.trim().slice(0, 80) : portId;
  if (!portId) return null;
  const num = (v: unknown, fb = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fb);
  const provider =
    obj.provider === 'LIVE_BRIDGE' || obj.provider === 'FUNDEDNEXT_MCP' ? obj.provider : 'NONE';
  const sparkRaw = Array.isArray(obj.sparklineValues)
    ? obj.sparklineValues.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).slice(-16)
    : undefined;
  return {
    portId,
    accountName,
    accountNumber: typeof obj.accountNumber === 'string' ? obj.accountNumber.trim().slice(0, 32) : undefined,
    brokerName: typeof obj.brokerName === 'string' ? obj.brokerName.trim().slice(0, 48) : undefined,
    firmId: typeof obj.firmId === 'string' ? obj.firmId.trim().slice(0, 32) : undefined,
    balanceUsd: num(obj.balanceUsd),
    equityUsd: num(obj.equityUsd, num(obj.balanceUsd)),
    floatingPnlUsd: num(obj.floatingPnlUsd),
    dailyDdPct: Math.max(0, Math.min(100, num(obj.dailyDdPct))),
    dailyDdLimitPct: Math.max(0.5, Math.min(100, num(obj.dailyDdLimitPct, 5))),
    overallDdPct: Math.max(0, Math.min(100, num(obj.overallDdPct))),
    overallDdLimitPct: Math.max(1, Math.min(100, num(obj.overallDdLimitPct, 10))),
    dailyLossUsedUsd: Math.max(0, num(obj.dailyLossUsedUsd)),
    dailyLossLimitUsd: Math.max(1, num(obj.dailyLossLimitUsd, 500)),
    provider,
    connected: Boolean(obj.connected),
    reconnectRequired: Boolean(obj.reconnectRequired),
    lastSyncAtMs: typeof obj.lastSyncAtMs === 'number' && Number.isFinite(obj.lastSyncAtMs) ? obj.lastSyncAtMs : null,
    sparklineValues: sparkRaw && sparkRaw.length >= 2 ? sparkRaw : undefined,
    activeAlertsCount: Math.max(0, Math.min(99, Math.round(num(obj.activeAlertsCount)))),
  };
}

function sanitizeDeskSnapshot(raw: unknown): TelegramDeskSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const accountsRaw = Array.isArray(obj.accounts) ? obj.accounts : [];
  const accounts = accountsRaw
    .slice(0, 8)
    .map(sanitizeAccountSnapshot)
    .filter((a): a is TelegramAccountSnapshot => a !== null);
  if (accounts.length === 0) return null;
  const activePortId =
    typeof obj.activePortId === 'string' && accounts.some((a) => a.portId === obj.activePortId)
      ? obj.activePortId
      : accounts[0]!.portId;
  return {
    accounts,
    activePortId,
    lang: obj.lang === 'th' ? 'th' : 'en',
    privacyMasked: Boolean(obj.privacyMasked),
    updatedAtMs: Date.now(),
  };
}

function isValidInlineKeyboard(raw: unknown): raw is TelegramInlineKeyboardMarkup {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const rows = (raw as { inline_keyboard?: unknown }).inline_keyboard;
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 8) return false;
  return rows.every(
    (row) =>
      Array.isArray(row) &&
      row.length > 0 &&
      row.length <= 4 &&
      row.every((btn) => btn && typeof btn === 'object' && typeof (btn as { text?: unknown }).text === 'string'),
  );
}

async function callTelegramApi(
  botToken: string,
  method: string,
  payload: Record<string, unknown> | null,
  fetchImpl: typeof fetch,
  timeoutMs: number = 8_000,
): Promise<{ status: number; data: Record<string, unknown> | null; networkError?: string }> {
  // Host is strictly fixed to api.telegram.org and botToken is regex-validated to prevent SSRF/path traversal.
  const endpoint = `https://api.telegram.org/bot${botToken}/${method}`;
  try {
    const response = await fetchImpl(endpoint, {
      method: payload ? 'POST' : 'GET',
      headers: payload ? { 'Content-Type': 'application/json' } : undefined,
      body: payload ? JSON.stringify(payload) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    return { status: response.status, data };
  } catch (err) {
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return {
      status: 504,
      data: null,
      networkError: isTimeout ? 'Telegram API request timed out.' : 'Could not reach Telegram Bot API.',
    };
  }
}

async function sendTelegramMessage(
  botToken: string,
  chatId: string,
  text: string,
  fetchImpl: typeof fetch,
  options: { parseMode?: 'HTML' | 'PLAIN'; replyMarkup?: TelegramInlineKeyboardMarkup } = {},
): Promise<TelegramSendResult> {
  const payload: Record<string, unknown> = {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
  };
  if (options.parseMode === 'HTML') payload.parse_mode = 'HTML';
  if (options.replyMarkup) payload.reply_markup = options.replyMarkup;

  const { status, data, networkError } = await callTelegramApi(botToken, 'sendMessage', payload, fetchImpl);
  if (networkError) {
    return {
      ok: false,
      status,
      errorCode: networkError.includes('timed out') ? 'TELEGRAM_TIMEOUT' : 'TELEGRAM_NETWORK_ERROR',
      errorMessage: networkError,
    };
  }
  if (status >= 200 && status < 300 && data?.ok) {
    const result = data.result as { message_id?: number } | undefined;
    return {
      ok: true,
      status: 200,
      messageId: typeof result?.message_id === 'number' ? result.message_id : undefined,
    };
  }
  const classified = classifyTelegramFailure(status, String(data?.description ?? ''));
  return {
    ok: false,
    status: status >= 400 && status < 500 ? status : 502,
    errorCode: classified.code,
    errorMessage: classified.message,
  };
}

export function createTelegramAlertsService(options: TelegramRouterOptions = {}): TelegramAlertsService {
  const router = express.Router();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const env = options.env ?? process.env;
  const deskUrl = (env.TELEGRAM_DESK_URL || DEFAULT_DESK_APP_URL).replace(/\/+$/, '');
  const processWebhookHmacKey =
    env.TELEGRAM_WEBHOOK_SECRET || env.TALLYNX_SSO_SECRET || crypto.randomBytes(24).toString('hex');
  const byokEncryptionKey =
    env.TELEGRAM_WEBHOOK_ENCRYPTION_KEY ||
    env.TELEGRAM_WEBHOOK_SECRET ||
    env.TALLYNX_SSO_SECRET ||
    processWebhookHmacKey;

  const officialBotToken = normalizeTelegramBotToken(env.TELEGRAM_BOT_TOKEN);
  const officialBotConfigured = Boolean(officialBotToken);
  const botUsername = (env.TELEGRAM_BOT_USERNAME || 'TallyNXRiskBot').trim().replace(/^@+/, '') || 'TallyNXRiskBot';

  const redisUrl = (env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL || '').trim().replace(/\/+$/, '');
  const redisToken = (env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN || '').trim();
  const hasRedis = Boolean(redisUrl && redisToken);

  const localSnapshots = new Map<string, TelegramDeskSnapshot>();
  const seenUpdateIds = new Map<number, number>();
  const aiDailyQuota = new Map<string, number>();
  const byokWebhooks = new Map<string, ByokWebhookRegistration>();
  const pairingsByUid = new Map<string, OfficialPairingRecord>();
  const uidByChatId = new Map<string, string>();
  const watchdogLastSent = new Map<string, number>();

  async function redisSet(key: string, value: string, exSeconds: number, contentType = 'application/json'): Promise<boolean> {
    if (!hasRedis) return false;
    try {
      const resp = await fetchImpl(`${redisUrl}/set/${encodeURIComponent(key)}?EX=${exSeconds}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${redisToken}`, 'Content-Type': contentType },
        body: value,
        redirect: 'error',
        signal: AbortSignal.timeout(3_000),
      });
      return resp.ok;
    } catch {
      return false;
    }
  }

  async function redisGet(key: string): Promise<string | null> {
    if (!hasRedis) return null;
    try {
      const resp = await fetchImpl(`${redisUrl}/get/${encodeURIComponent(key)}`, {
        headers: { Authorization: `Bearer ${redisToken}` },
        redirect: 'error',
        signal: AbortSignal.timeout(3_000),
      });
      if (!resp.ok) return null;
      const body = (await resp.json().catch(() => null)) as { result?: unknown } | null;
      return typeof body?.result === 'string' && body.result ? body.result : null;
    } catch {
      return null;
    }
  }

  async function redisDel(key: string): Promise<void> {
    if (!hasRedis) return;
    try {
      await fetchImpl(`${redisUrl}/del/${encodeURIComponent(key)}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${redisToken}` },
        redirect: 'error',
        signal: AbortSignal.timeout(3_000),
      });
    } catch {
      // ignore redis delete failures
    }
  }

  async function redisSetMemberOp(op: 'sadd' | 'srem', key: string, member: string): Promise<void> {
    if (!hasRedis) return;
    try {
      await fetchImpl(`${redisUrl}/${op}/${encodeURIComponent(key)}/${encodeURIComponent(member)}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${redisToken}` },
        redirect: 'error',
        signal: AbortSignal.timeout(3_000),
      });
    } catch {
      // ignore redis set failures
    }
  }

  async function redisSmembers(key: string): Promise<string[]> {
    if (!hasRedis) return [];
    try {
      const resp = await fetchImpl(`${redisUrl}/smembers/${encodeURIComponent(key)}`, {
        headers: { Authorization: `Bearer ${redisToken}` },
        redirect: 'error',
        signal: AbortSignal.timeout(3_000),
      });
      if (!resp.ok) return [];
      const body = (await resp.json().catch(() => null)) as { result?: unknown } | null;
      if (!Array.isArray(body?.result)) return [];
      return body.result.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    } catch {
      return [];
    }
  }

  function sanitizePairingRecord(raw: unknown): OfficialPairingRecord | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const uid = typeof obj.uid === 'string' ? obj.uid.trim() : '';
    const chatId = normalizeTelegramChatId(obj.chatId);
    if (!uid || !chatId) return null;
    return {
      uid,
      chatId,
      pairedAtMs: typeof obj.pairedAtMs === 'number' && Number.isFinite(obj.pairedAtMs) ? obj.pairedAtMs : Date.now(),
      morningBriefingEnabled: typeof obj.morningBriefingEnabled === 'boolean' ? obj.morningBriefingEnabled : true,
      liveBridgeAlertsEnabled: typeof obj.liveBridgeAlertsEnabled === 'boolean' ? obj.liveBridgeAlertsEnabled : true,
      lang: obj.lang === 'th' ? 'th' : 'en',
    };
  }

  async function saveOfficialPairing(record: OfficialPairingRecord): Promise<void> {
    const prev = pairingsByUid.get(record.uid);
    if (prev && prev.chatId !== record.chatId) {
      uidByChatId.delete(prev.chatId);
      await redisDel(`tallynx:tg:pair:chat:${hashKey(prev.chatId)}`);
    }
    pairingsByUid.set(record.uid, record);
    uidByChatId.set(record.chatId, record.uid);
    if (pairingsByUid.size > MAX_LOCAL_SNAPSHOTS) {
      const oldestUid = pairingsByUid.keys().next().value;
      if (oldestUid) {
        const oldestRec = pairingsByUid.get(oldestUid);
        pairingsByUid.delete(oldestUid);
        if (oldestRec) uidByChatId.delete(oldestRec.chatId);
      }
    }
    if (hasRedis) {
      await Promise.all([
        redisSet(`tallynx:tg:pair:uid:${record.uid}`, JSON.stringify(record), PAIRING_TTL_SEC),
        redisSet(`tallynx:tg:pair:chat:${hashKey(record.chatId)}`, record.uid, PAIRING_TTL_SEC, 'text/plain; charset=utf-8'),
        redisSetMemberOp(record.morningBriefingEnabled ? 'sadd' : 'srem', 'tallynx:tg:pair:briefing_uids', record.uid),
      ]);
    }
  }

  async function loadOfficialPairingByUid(uid: string): Promise<OfficialPairingRecord | null> {
    const local = pairingsByUid.get(uid);
    if (local) return local;
    const raw = await redisGet(`tallynx:tg:pair:uid:${uid}`);
    if (!raw) return null;
    try {
      const parsed = sanitizePairingRecord(JSON.parse(raw));
      if (parsed) {
        pairingsByUid.set(uid, parsed);
        uidByChatId.set(parsed.chatId, uid);
        return parsed;
      }
    } catch {
      // ignore corrupted entry
    }
    return null;
  }

  async function deleteSnapshot(chatId: string): Promise<void> {
    const key = `tallynx:tg:snap:${hashKey(chatId)}`;
    localSnapshots.delete(key);
    if (hasRedis) {
      await redisDel(key);
    }
  }

  async function deleteOfficialPairing(uid: string): Promise<{ unlinked: boolean; snapshotCleared: boolean }> {
    const existing = await loadOfficialPairingByUid(uid);
    pairingsByUid.delete(uid);
    if (existing) {
      uidByChatId.delete(existing.chatId);
      await deleteSnapshot(existing.chatId);
    }
    if (hasRedis) {
      await Promise.all([
        redisDel(`tallynx:tg:pair:uid:${uid}`),
        existing ? redisDel(`tallynx:tg:pair:chat:${hashKey(existing.chatId)}`) : Promise.resolve(),
        redisSetMemberOp('srem', 'tallynx:tg:pair:briefing_uids', uid),
      ]);
    }
    return { unlinked: Boolean(existing), snapshotCleared: Boolean(existing) };
  }

  async function purgeUserData(uid: string): Promise<{ unlinked: boolean; snapshotCleared: boolean }> {
    const result = await deleteOfficialPairing(uid);
    const prefix = `${uid}:`;
    for (const key of watchdogLastSent.keys()) {
      if (key.startsWith(prefix)) {
        watchdogLastSent.delete(key);
      }
    }
    return result;
  }

  async function listMorningBriefingSubscribers(): Promise<OfficialPairingRecord[]> {
    const uidSet = new Set<string>();
    for (const [uid, rec] of pairingsByUid.entries()) {
      if (rec.morningBriefingEnabled) uidSet.add(uid);
    }
    if (hasRedis) {
      const redisUids = await redisSmembers('tallynx:tg:pair:briefing_uids');
      for (const uid of redisUids) uidSet.add(uid);
    }
    const subscribers: OfficialPairingRecord[] = [];
    for (const uid of uidSet) {
      const rec = await loadOfficialPairingByUid(uid);
      if (rec && rec.morningBriefingEnabled) {
        subscribers.push(rec);
      }
    }
    return subscribers;
  }

  function createPairingLinkToken(uid: string, nowMs: number = Date.now()): { token: string; expiresAt: string } {
    const expSec = Math.floor((nowMs + LINK_TOKEN_TTL_MS) / 1000);
    const payloadB64 = Buffer.from(`${uid}.${expSec}`, 'utf8').toString('base64url');
    const mac = crypto
      .createHmac('sha256', processWebhookHmacKey)
      .update(`tg-link:${payloadB64}`)
      .digest('hex')
      .slice(0, 16);
    return {
      token: `link_${payloadB64}_${mac}`,
      expiresAt: new Date(expSec * 1000).toISOString(),
    };
  }

  function verifyPairingLinkToken(token: string, nowMs: number = Date.now()): { uid: string } | null {
    if (!token.startsWith('link_')) return null;
    const rest = token.slice('link_'.length);
    const lastUnderscore = rest.lastIndexOf('_');
    if (lastUnderscore <= 0) return null;
    const payloadB64 = rest.slice(0, lastUnderscore);
    const providedMac = rest.slice(lastUnderscore + 1);
    if (!/^[a-f0-9]{16}$/i.test(providedMac) || !/^[A-Za-z0-9_-]+$/.test(payloadB64)) return null;

    const expectedMac = crypto
      .createHmac('sha256', processWebhookHmacKey)
      .update(`tg-link:${payloadB64}`)
      .digest('hex')
      .slice(0, 16);
    if (!safeEqual(providedMac.toLowerCase(), expectedMac)) return null;

    try {
      const decoded = Buffer.from(payloadB64, 'base64url').toString('utf8');
      const dotIdx = decoded.lastIndexOf('.');
      if (dotIdx <= 0) return null;
      const uid = decoded.slice(0, dotIdx).trim();
      const expSec = Number(decoded.slice(dotIdx + 1));
      if (!uid || !Number.isFinite(expSec)) return null;
      if (expSec * 1000 < nowMs) return null;
      return { uid };
    } catch {
      return null;
    }
  }

  async function saveByokRegistration(botId: string, registration: ByokWebhookRegistration): Promise<boolean> {
    byokWebhooks.set(botId, registration);
    if (byokWebhooks.size > 256) {
      const oldest = byokWebhooks.keys().next().value;
      if (oldest) byokWebhooks.delete(oldest);
    }
    if (!hasRedis) return false;
    const encrypted = encryptByokRegistration(registration, byokEncryptionKey);
    return redisSet(`tallynx:tg:byok:${botId}`, encrypted, BYOK_REDIS_TTL_SEC, 'text/plain; charset=utf-8');
  }

  async function loadByokRegistration(botId: string): Promise<ByokWebhookRegistration | null> {
    const local = byokWebhooks.get(botId);
    if (local) return local;
    const raw = await redisGet(`tallynx:tg:byok:${botId}`);
    if (!raw) return null;
    const decrypted = decryptByokRegistration(raw, byokEncryptionKey);
    if (!decrypted || !normalizeTelegramBotToken(decrypted.botToken)) return null;
    byokWebhooks.set(botId, decrypted);
    return decrypted;
  }

  async function saveSnapshot(chatId: string, snapshot: TelegramDeskSnapshot): Promise<'redis' | 'memory'> {
    const key = `tallynx:tg:snap:${hashKey(chatId)}`;
    localSnapshots.set(key, snapshot);
    if (localSnapshots.size > MAX_LOCAL_SNAPSHOTS) {
      const oldest = localSnapshots.keys().next().value;
      if (oldest) localSnapshots.delete(oldest);
    }
    if (hasRedis) {
      const saved = await redisSet(key, JSON.stringify(snapshot), SNAPSHOT_TTL_SEC);
      if (saved) return 'redis';
    }
    return 'memory';
  }

  async function loadSnapshot(chatId: string): Promise<TelegramDeskSnapshot | null> {
    const key = `tallynx:tg:snap:${hashKey(chatId)}`;
    const local = localSnapshots.get(key);
    if (local) return local;
    const raw = await redisGet(key);
    if (raw) {
      try {
        const parsed = sanitizeDeskSnapshot(JSON.parse(raw));
        if (parsed) {
          localSnapshots.set(key, parsed);
          return parsed;
        }
      } catch {
        // ignore redis parse failures
      }
    }
    return null;
  }

  function isDuplicateUpdate(updateId: number): boolean {
    if (seenUpdateIds.has(updateId)) return true;
    seenUpdateIds.set(updateId, Date.now());
    if (seenUpdateIds.size > MAX_SEEN_UPDATES) {
      const oldest = seenUpdateIds.keys().next().value;
      if (oldest !== undefined) seenUpdateIds.delete(oldest);
    }
    return false;
  }

  function checkAiQuota(chatId: string): boolean {
    const day = new Date().toISOString().slice(0, 10);
    const key = `${hashKey(chatId)}:${day}`;
    const used = aiDailyQuota.get(key) ?? 0;
    if (used >= MAX_DAILY_AI_PER_CHAT) return false;
    aiDailyQuota.set(key, used + 1);
    if (aiDailyQuota.size > 4096) aiDailyQuota.clear();
    return true;
  }

  function resolveTokenFromRequest(req: Request): string | undefined {
    return (
      normalizeTelegramBotToken(req.get(TELEGRAM_HEADERS.botToken)) ??
      officialBotToken
    );
  }

  function deriveWebhookSecret(botId: string): string {
    return crypto.createHmac('sha256', processWebhookHmacKey).update(`tg-webhook:${botId}`).digest('hex').slice(0, 48);
  }

  async function verifyCaller(req: Request): Promise<TelegramFirebaseCaller | null> {
    if (!options.verifyFirebaseCaller) return null;
    const authHeader = req.headers.authorization;
    if (!authHeader) return null;
    return options.verifyFirebaseCaller(authHeader).catch(() => null);
  }

  function fmtWatchdogUsd(value: number | null): string {
    if (value === null || !Number.isFinite(value)) return 'n/a';
    const abs = Math.abs(value).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return value < 0 ? `-$${abs}` : `$${abs}`;
  }

  async function notifyLiveBridgePush(
    params: LiveBridgePushWatchdogInput,
  ): Promise<{ sent: boolean; reason?: string }> {
    if (!officialBotToken) {
      return { sent: false, reason: 'not_linked' };
    }
    const pairing = await loadOfficialPairingByUid(params.uid);
    if (!pairing || !pairing.liveBridgeAlertsEnabled) {
      return { sent: false, reason: 'not_linked' };
    }

    const rawLimit = params.dailyLossLimitUsd ?? Math.max(100, (params.balanceUsd ?? 10_000) * 0.05);
    const dailyLimit = rawLimit > 0 ? rawLimit : Math.max(100, (params.balanceUsd ?? 10_000) * 0.05);
    const effectiveDailyLoss = Math.max(
      params.dailyLossUsedUsd ?? 0,
      params.floatingPnlUsd !== null && params.floatingPnlUsd < 0 ? Math.abs(params.floatingPnlUsd) : 0,
    );
    const usedPct = (effectiveDailyLoss / dailyLimit) * 100;

    const level: 'critical' | 'warning' | null = usedPct >= 90 ? 'critical' : usedPct >= 70 ? 'warning' : null;
    if (!level) {
      return { sent: false, reason: 'below_threshold' };
    }

    const nowMs = Date.now();
    const todayIso = (params.syncedAtIso || new Date(nowMs).toISOString()).slice(0, 10);
    const dedupKey = `${params.uid}:${params.login}:${level}:${todayIso}`;
    const lastSentMs = watchdogLastSent.get(dedupKey);
    if (lastSentMs !== undefined && nowMs - lastSentMs < WATCHDOG_COOLDOWN_MS) {
      return { sent: false, reason: 'deduplicated' };
    }
    if (hasRedis) {
      const redisHit = await redisGet(`tallynx:tg:wd:${hashKey(dedupKey)}`);
      if (redisHit) {
        watchdogLastSent.set(dedupKey, nowMs);
        return { sent: false, reason: 'deduplicated' };
      }
    }

    watchdogLastSent.set(dedupKey, nowMs);
    if (watchdogLastSent.size > 2048) {
      const oldest = watchdogLastSent.keys().next().value;
      if (oldest) watchdogLastSent.delete(oldest);
    }
    if (hasRedis) {
      await redisSet(`tallynx:tg:wd:${hashKey(dedupKey)}`, String(nowMs), WATCHDOG_COOLDOWN_SEC, 'text/plain; charset=utf-8');
    }

    const lang = pairing.lang;
    const gauge = renderAsciiRiskGauge(usedPct);
    const loginSafe = escapeTelegramHtml(params.login || 'MT5');
    const brokerSafe = params.broker ? ` · ${escapeTelegramHtml(params.broker)}` : '';
    const ts = (params.syncedAtIso || new Date(nowMs).toISOString()).slice(0, 16).replace('T', ' ');
    const badge = level === 'critical' ? '🚨' : '⚠️';
    const headline =
      level === 'critical'
        ? lang === 'th'
          ? '24/7 LIVE BRIDGE — เตือน DRAWDOWN วิกฤต'
          : '24/7 LIVE BRIDGE — CRITICAL DRAWDOWN ALERT'
        : lang === 'th'
          ? '24/7 LIVE BRIDGE — เตือน DRAWDOWN ระดับเฝ้าระวัง'
          : '24/7 LIVE BRIDGE — DRAWDOWN WARNING';

    const html = [
      `${badge} <b>${headline}</b>`,
      '',
      `<b>${lang === 'th' ? 'บัญชี MT5' : 'MT5 Account'}:</b> <code>#${loginSafe}</code>${brokerSafe}`,
      `🛡️ <b>Daily Risk Gauge:</b> <code>${gauge}</code>`,
      `• <b>${lang === 'th' ? 'ขาดทุนรายวัน / เพดาน' : 'Daily Loss / Cap'}:</b> <b>${fmtWatchdogUsd(effectiveDailyLoss)}</b> / ${fmtWatchdogUsd(dailyLimit)} (${usedPct.toFixed(1)}%)`,
      `• <b>Balance / Equity:</b> ${fmtWatchdogUsd(params.balanceUsd)} / ${fmtWatchdogUsd(params.equityUsd)}`,
      `• <b>Floating PnL:</b> ${fmtWatchdogUsd(params.floatingPnlUsd)} · <b>${lang === 'th' ? 'ออเดอร์เปิดอยู่' : 'Open Positions'}:</b> ${params.openPositionsCount}`,
      '',
      lang === 'th'
        ? `<i>ส่งอัตโนมัติจากเซิร์ฟเวอร์ TallyNX 24/7 (แม้ปิดเบราว์เซอร์) · Non-Custodial · ${ts} UTC</i>`
        : `<i>Sent automatically by TallyNX 24/7 Server Watchdog (browser closed) · Non-Custodial · ${ts} UTC</i>`,
    ].join('\n');

    const snapshot = await loadSnapshot(pairing.chatId);
    const keyboard = getGodtierCommandKeyboard({
      accounts: snapshot?.accounts,
      activePortId: snapshot?.activePortId,
      lang,
      deskUrl,
    });

    const sendRes = await sendTelegramMessage(officialBotToken, pairing.chatId, html, fetchImpl, {
      parseMode: 'HTML',
      replyMarkup: keyboard,
    });
    return sendRes.ok ? { sent: true } : { sent: false, reason: sendRes.errorCode ?? 'send_failed' };
  }

  // --- 1-Click Official Bot Pairing Endpoints ---

  router.get('/alerts/telegram/pairing-status', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const caller = await verifyCaller(req);
    const pairing = caller ? await loadOfficialPairingByUid(caller.uid) : null;
    res.json({
      ok: true,
      officialBotConfigured,
      botUsername,
      linked: Boolean(pairing),
      chatIdMasked: pairing ? maskChatId(pairing.chatId) : null,
      morningBriefingEnabled: pairing ? pairing.morningBriefingEnabled : false,
      liveBridgeAlertsEnabled: pairing ? pairing.liveBridgeAlertsEnabled : false,
    });
  });

  router.post('/alerts/telegram/link-token', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const caller = await verifyCaller(req);
    if (!caller) {
      res.status(401).json({ ok: false, code: 'UNAUTHORIZED', error: 'Sign in required to pair Official Telegram Bot.' });
      return;
    }
    if (!officialBotConfigured) {
      res.status(503).json({
        ok: false,
        code: 'OFFICIAL_BOT_NOT_CONFIGURED',
        error: 'Official TallyNX Telegram Bot is not configured on this server.',
      });
      return;
    }
    if (options.checkDistributedRateLimit) {
      const limit = await options.checkDistributedRateLimit(`tg:link:${caller.uid}`, 12);
      if (!limit.allowed) {
        res.setHeader('Retry-After', String(limit.retryAfterSec));
        res.status(429).json({ ok: false, code: 'RATE_LIMITED', error: `Too many pairing requests. Retry in ${limit.retryAfterSec}s.` });
        return;
      }
    }
    const { token, expiresAt } = createPairingLinkToken(caller.uid);
    res.json({
      ok: true,
      botUsername,
      deepLink: `https://t.me/${botUsername}?start=${token}`,
      expiresAt,
    });
  });

  router.patch('/alerts/telegram/pairing-prefs', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const caller = await verifyCaller(req);
    if (!caller) {
      res.status(401).json({ ok: false, code: 'UNAUTHORIZED', error: 'Sign in required to update pairing preferences.' });
      return;
    }
    const existing = await loadOfficialPairingByUid(caller.uid);
    if (!existing) {
      res.status(404).json({ ok: false, code: 'NOT_LINKED', error: 'Official Telegram Bot is not paired for this account.' });
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const updated: OfficialPairingRecord = {
      ...existing,
      morningBriefingEnabled:
        typeof body.morningBriefingEnabled === 'boolean'
          ? body.morningBriefingEnabled
          : existing.morningBriefingEnabled,
      liveBridgeAlertsEnabled:
        typeof body.liveBridgeAlertsEnabled === 'boolean'
          ? body.liveBridgeAlertsEnabled
          : existing.liveBridgeAlertsEnabled,
      lang: body.lang === 'th' ? 'th' : body.lang === 'en' ? 'en' : existing.lang,
    };
    await saveOfficialPairing(updated);
    res.json({
      ok: true,
      linked: true,
      chatIdMasked: maskChatId(updated.chatId),
      morningBriefingEnabled: updated.morningBriefingEnabled,
      liveBridgeAlertsEnabled: updated.liveBridgeAlertsEnabled,
    });
  });

  router.delete('/alerts/telegram/unlink', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const caller = await verifyCaller(req);
    if (!caller) {
      res.status(401).json({ ok: false, code: 'UNAUTHORIZED', error: 'Sign in required to unlink Official Telegram Bot.' });
      return;
    }
    await deleteOfficialPairing(caller.uid);
    res.json({ ok: true, linked: false });
  });

  // --- Vercel Cron Auto Morning Briefing ---

  async function handleCronBriefing(req: Request, res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    const cronSecret = (env.CRON_SECRET || '').trim();
    const authHeader = req.headers.authorization ?? '';
    if (!cronSecret || !safeEqual(authHeader, `Bearer ${cronSecret}`)) {
      res.status(401).json({ ok: false, code: 'UNAUTHORIZED', error: 'Unauthorized cron request.' });
      return;
    }
    if (!officialBotToken) {
      res.status(503).json({ ok: false, code: 'OFFICIAL_BOT_NOT_CONFIGURED', error: 'Official Telegram Bot token is not configured.' });
      return;
    }

    const subscribers = await listMorningBriefingSubscribers();
    let sent = 0;
    let failed = 0;
    for (const sub of subscribers) {
      const snapshot = await loadSnapshot(sub.chatId);
      const html = formatMorningBriefingMessage(snapshot, { lang: sub.lang, deskUrl });
      const keyboard = getGodtierCommandKeyboard({
        accounts: snapshot?.accounts,
        activePortId: snapshot?.activePortId,
        lang: sub.lang,
        deskUrl,
      });
      const result = await sendTelegramMessage(officialBotToken, sub.chatId, html, fetchImpl, {
        parseMode: 'HTML',
        replyMarkup: keyboard,
      });
      if (result.ok) sent += 1;
      else failed += 1;
    }

    res.json({
      ok: true,
      sent,
      failed,
      totalSubscribers: subscribers.length,
    });
  }

  router.get('/alerts/telegram/cron-briefing', (req, res) => {
    void handleCronBriefing(req, res);
  });

  router.post('/alerts/telegram/cron-briefing', (req, res) => {
    void handleCronBriefing(req, res);
  });

  // --- BYOK & Official Relay Endpoints ---

  async function handleRelay(req: Request, res: Response, mode: 'test' | 'send'): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    const botToken = resolveTokenFromRequest(req);
    const chatId = normalizeTelegramChatId(req.get(TELEGRAM_HEADERS.chatId));

    if (!botToken) {
      res.status(400).json({ ok: false, code: 'INVALID_BOT_TOKEN', error: 'Invalid or missing Telegram bot token header.' });
      return;
    }
    if (!chatId) {
      res.status(400).json({ ok: false, code: 'INVALID_CHAT_ID', error: 'Invalid or missing Telegram Chat ID header.' });
      return;
    }

    if (options.checkDistributedRateLimit) {
      const rateKey = `tg:${mode}:${getClientIp(req)}:${hashKey(chatId)}`;
      const limit = await options.checkDistributedRateLimit(rateKey, mode === 'test' ? 12 : 24);
      if (!limit.allowed) {
        res.setHeader('Retry-After', String(limit.retryAfterSec));
        res.status(429).json({ ok: false, code: 'RATE_LIMITED', error: `Too many Telegram alert requests. Retry in ${limit.retryAfterSec}s.` });
        return;
      }
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const lang: DeskLanguage = body.lang === 'th' ? 'th' : 'en';
    const parseMode: 'HTML' | 'PLAIN' = body.parseMode === 'PLAIN' ? 'PLAIN' : 'HTML';
    const snapshot = await loadSnapshot(chatId);

    const text =
      mode === 'test'
        ? sanitizeAlertText(body.text) ??
          (lang === 'th'
            ? `🏛️ <b>TALLYNX GOD-TIER TELEGRAM — เชื่อมต่อสำเร็จ</b>\n\n✅ <b>ยืนยันบอท BYOK เรียบร้อยแล้ว</b>\n\nพร้อมรับแจ้งเตือนแบบเรียลไทม์:\n• 🚨 Daily Drawdown &amp; Behavioral Guardrails\n• 📰 ข่าวแดง US Macro Blackout (CPI / FOMC / NFP)\n• 📡 สถานะ MT5 Live Bridge &amp; Floating Loss\n• 📊 Live HUD + ASCII Risk Gauge + Sparkline\n\n<i>พิมพ์ <b>/status</b>, <b>/briefing</b>, <b>/quickrisk 100000 200</b> หรือ <b>/help</b> ได้ทันทีเมื่อเชื่อม Webhook</i>`
            : `🏛️ <b>TALLYNX GOD-TIER TELEGRAM — VERIFIED</b>\n\n✅ <b>BYOK Bot Connection Active</b>\n\nReal-time monitoring enabled for:\n• 🚨 Daily Drawdown &amp; Behavioral Guardrails\n• 📰 US Macro News Blackout Radar (CPI / FOMC / NFP)\n• 📡 MT5 Live Bridge &amp; Floating Loss Alerts\n• 📊 Live HUD with ASCII Risk Gauge &amp; Sparkline\n\n<i>Type <b>/status</b>, <b>/briefing</b>, <b>/quickrisk 100000 200</b>, or <b>/help</b> once Webhook is registered.</i>`)
        : sanitizeAlertText(body.text);

    if (!text) {
      res.status(400).json({ ok: false, code: 'INVALID_MESSAGE_TEXT', error: 'Alert message text is required.' });
      return;
    }

    const replyMarkup = isValidInlineKeyboard(body.replyMarkup)
      ? body.replyMarkup
      : mode === 'test'
        ? getGodtierCommandKeyboard({
            accounts: snapshot?.accounts,
            activePortId: snapshot?.activePortId,
            lang,
            deskUrl,
          })
        : undefined;

    const result = await sendTelegramMessage(botToken, chatId, text, fetchImpl, { parseMode, replyMarkup });
    if (!result.ok) {
      res.status(result.status).json({ ok: false, code: result.errorCode ?? 'TELEGRAM_API_ERROR', error: result.errorMessage ?? 'Telegram delivery failed.' });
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

  router.post('/alerts/telegram/sync-snapshot', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const botToken = resolveTokenFromRequest(req);
    let chatId = normalizeTelegramChatId(req.get(TELEGRAM_HEADERS.chatId));

    if (!chatId && officialBotToken) {
      const caller = await verifyCaller(req);
      if (caller) {
        const pairing = await loadOfficialPairingByUid(caller.uid);
        if (pairing) chatId = pairing.chatId;
      }
    }

    if (!botToken || !chatId) {
      res.status(400).json({ ok: false, code: 'INVALID_CREDENTIALS', error: 'Valid Telegram Bot Token and Chat ID headers are required.' });
      return;
    }
    if (options.checkDistributedRateLimit) {
      const limit = await options.checkDistributedRateLimit(`tg:sync:${getClientIp(req)}:${hashKey(chatId)}`, 30);
      if (!limit.allowed) {
        res.setHeader('Retry-After', String(limit.retryAfterSec));
        res.status(429).json({ ok: false, code: 'RATE_LIMITED', error: 'Too many snapshot sync requests.' });
        return;
      }
    }
    const snapshot = sanitizeDeskSnapshot(req.body);
    if (!snapshot) {
      res.status(400).json({ ok: false, code: 'INVALID_SNAPSHOT', error: 'At least one valid account snapshot is required.' });
      return;
    }
    const storageMode = await saveSnapshot(chatId, snapshot);
    res.json({ ok: true, accountsCount: snapshot.accounts.length, storageMode, syncedAt: new Date(snapshot.updatedAtMs).toISOString() });
  });

  router.post('/alerts/telegram/setup-commands', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const botToken = resolveTokenFromRequest(req);
    const chatId = normalizeTelegramChatId(req.get(TELEGRAM_HEADERS.chatId));
    if (!botToken) {
      res.status(400).json({ ok: false, code: 'INVALID_BOT_TOKEN', error: 'Invalid or missing Telegram bot token.' });
      return;
    }
    const setCmds = await callTelegramApi(
      botToken,
      'setMyCommands',
      { commands: [...TELEGRAM_GODTIER_BOT_COMMANDS] },
      fetchImpl,
    );
    if (!setCmds.data?.ok) {
      const classified = classifyTelegramFailure(setCmds.status, String(setCmds.data?.description ?? setCmds.networkError ?? ''));
      res.status(setCmds.status >= 400 && setCmds.status < 500 ? setCmds.status : 502).json({
        ok: false,
        code: classified.code,
        error: classified.message,
      });
      return;
    }

    const menuPayload: Record<string, unknown> = {
      menu_button: {
        type: 'web_app',
        text: 'TallyNX Desk',
        web_app: { url: deskUrl },
      },
    };
    if (chatId && /^-?\d+$/.test(chatId)) menuPayload.chat_id = chatId;
    const menuRes = await callTelegramApi(botToken, 'setChatMenuButton', menuPayload, fetchImpl);

    res.json({
      ok: true,
      commandsRegistered: TELEGRAM_GODTIER_BOT_COMMANDS.length,
      menuButtonConfigured: Boolean(menuRes.data?.ok),
    });
  });

  router.get('/alerts/telegram/webhook-info', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const botToken = resolveTokenFromRequest(req);
    if (!botToken) {
      res.status(400).json({ ok: false, code: 'INVALID_BOT_TOKEN', error: 'Invalid or missing Telegram bot token.' });
      return;
    }
    const info = await callTelegramApi(botToken, 'getWebhookInfo', null, fetchImpl);
    if (!info.data?.ok) {
      const classified = classifyTelegramFailure(info.status, String(info.data?.description ?? info.networkError ?? ''));
      res.status(info.status >= 400 && info.status < 500 ? info.status : 502).json({
        ok: false,
        code: classified.code,
        error: classified.message,
      });
      return;
    }
    const result = (info.data.result ?? {}) as Record<string, unknown>;
    res.json({
      ok: true,
      url: typeof result.url === 'string' ? result.url : '',
      pendingUpdateCount: typeof result.pending_update_count === 'number' ? result.pending_update_count : 0,
      lastErrorMessage: typeof result.last_error_message === 'string' ? result.last_error_message : null,
      officialBotConfigured,
    });
  });

  router.post('/alerts/telegram/register-webhook', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const headerToken = normalizeTelegramBotToken(req.get(TELEGRAM_HEADERS.botToken));
    const botToken = headerToken ?? officialBotToken;
    if (!botToken) {
      res.status(400).json({ ok: false, code: 'INVALID_BOT_TOKEN', error: 'Invalid or missing Telegram bot token.' });
      return;
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const rawOrigin = typeof body.publicOrigin === 'string' && /^https:\/\/[a-z0-9.-]+$/i.test(body.publicOrigin.trim())
      ? body.publicOrigin.trim().replace(/\/+$/, '')
      : deskUrl;

    const isOfficial = Boolean(officialBotToken && botToken === officialBotToken);
    const botId = hashKey(botToken);
    const secretToken = isOfficial
      ? (env.TELEGRAM_WEBHOOK_SECRET || deriveWebhookSecret('official'))
      : deriveWebhookSecret(botId);

    const webhookUrl = isOfficial
      ? `${rawOrigin}/api/alerts/telegram/webhook`
      : `${rawOrigin}/api/alerts/telegram/webhook/${botId}`;

    let persistedToRedis = false;
    if (!isOfficial) {
      persistedToRedis = await saveByokRegistration(botId, {
        botToken,
        secretToken,
        registeredAtMs: Date.now(),
      });
    }

    const reg = await callTelegramApi(
      botToken,
      'setWebhook',
      {
        url: webhookUrl,
        secret_token: secretToken,
        allowed_updates: ['message', 'edited_message', 'callback_query'],
      },
      fetchImpl,
    );
    if (!reg.data?.ok) {
      const classified = classifyTelegramFailure(reg.status, String(reg.data?.description ?? reg.networkError ?? ''));
      res.status(reg.status >= 400 && reg.status < 500 ? reg.status : 502).json({
        ok: false,
        code: classified.code,
        error: classified.message,
      });
      return;
    }

    await callTelegramApi(botToken, 'setMyCommands', { commands: [...TELEGRAM_GODTIER_BOT_COMMANDS] }, fetchImpl);
    res.json({
      ok: true,
      webhookUrl,
      mode: isOfficial ? 'official_env' : persistedToRedis ? 'byok_encrypted_redis' : 'byok_ephemeral',
      commandsRegistered: TELEGRAM_GODTIER_BOT_COMMANDS.length,
    });
  });

  async function handleWebhook(req: Request, res: Response, botId?: string): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    let botToken: string | undefined;
    let expectedSecret: string | undefined;

    if (botId) {
      const entry = await loadByokRegistration(botId);
      botToken = entry?.botToken;
      expectedSecret = entry?.secretToken;
    } else {
      botToken = officialBotToken;
      expectedSecret = env.TELEGRAM_WEBHOOK_SECRET || (botToken ? deriveWebhookSecret('official') : undefined);
    }

    if (!botToken || !expectedSecret) {
      res.status(503).json({ ok: false, code: 'WEBHOOK_BOT_NOT_CONFIGURED' });
      return;
    }

    const incomingSecret = req.get('X-Telegram-Bot-Api-Secret-Token') ?? '';
    if (!incomingSecret || !safeEqual(incomingSecret, expectedSecret)) {
      res.status(401).json({ ok: false, code: 'INVALID_WEBHOOK_SECRET' });
      return;
    }

    const update = (req.body && typeof req.body === 'object' ? req.body : {}) as TelegramUpdate;
    if (typeof update.update_id === 'number' && isDuplicateUpdate(update.update_id)) {
      res.json({ ok: true, deduplicated: true });
      return;
    }

    const cb = update.callback_query;
    const msg = update.message ?? update.edited_message;
    const rawChatId = cb?.message?.chat?.id ?? msg?.chat?.id;
    const chatId = normalizeTelegramChatId(rawChatId);
    if (!chatId) {
      res.json({ ok: true, ignored: true });
      return;
    }

    if (cb?.id) {
      void callTelegramApi(botToken, 'answerCallbackQuery', { callback_query_id: cb.id }, fetchImpl, 3_000);
    }

    const rawText = msg?.text ?? '';
    const trimmedText = rawText.trim();
    const snapshot = await loadSnapshot(chatId);
    const lang = detectLanguage(rawText, cb?.from?.language_code ?? msg?.from?.language_code, snapshot?.lang ?? 'en');

    // 1-Click Official Bot Deep-Link Pairing (/start link_...)
    const linkMatch = !botId ? trimmedText.match(/^\/start(?:@\w+)?\s+(link_\S+)/i) : null;
    if (linkMatch) {
      const verified = verifyPairingLinkToken(linkMatch[1] ?? '');
      const keyboard = getGodtierCommandKeyboard({
        accounts: snapshot?.accounts,
        activePortId: snapshot?.activePortId,
        lang,
        deskUrl,
      });
      if (verified) {
        await saveOfficialPairing({
          uid: verified.uid,
          chatId,
          pairedAtMs: Date.now(),
          morningBriefingEnabled: true,
          liveBridgeAlertsEnabled: true,
          lang,
        });
        const confirmHtml =
          lang === 'th'
            ? [
                '🏛️ <b>TALLYNX GOD-TIER BOT — เชื่อมต่อบัญชีสำเร็จแล้ว!</b>',
                '',
                `✅ <b>ผูกแชต <code>${escapeTelegramHtml(maskChatId(chatId))}</code> กับบัญชี TallyNX Desk เรียบร้อย</b>`,
                '',
                'ระบบที่เปิดใช้งานให้อัตโนมัติ:',
                '• 🛡️ <b>24/7 Live Bridge Watchdog</b> — เตือน Drawdown ตรงจากเซิร์ฟเวอร์แม้ปิดเบราว์เซอร์',
                '• 🌅 <b>Morning Risk Briefing</b> — สรุปความเสี่ยง &amp; ข่าวแดง จันทร์–ศุกร์ 07:30 BKK',
                '• 📊 <b>Live HUD &amp; AI Risk Brain</b> — พิมพ์ <code>/status</code>, <code>/dd</code>, <code>/news</code> หรือถามคำถามความเสี่ยงได้เลย',
                '',
                '<i>ซอฟต์แวร์วินัยความเสี่ยง Non-Custodial 100% — ไม่ส่งคำสั่งซื้อขายแทนคุณ</i>',
              ].join('\n')
            : [
                '🏛️ <b>TALLYNX GOD-TIER BOT — PAIRING CONFIRMED!</b>',
                '',
                `✅ <b>Chat <code>${escapeTelegramHtml(maskChatId(chatId))}</code> is now linked to your TallyNX Desk account.</b>`,
                '',
                'Enabled automatically:',
                '• 🛡️ <b>24/7 Live Bridge Watchdog</b> — Server-side drawdown alerts even when your browser is closed',
                '• 🌅 <b>Weekday Morning Briefing</b> — Pre-session risk &amp; macro radar at 07:30 BKK (Mon–Fri)',
                '• 📊 <b>Live HUD &amp; AI Risk Brain</b> — Use <code>/status</code>, <code>/dd</code>, <code>/news</code>, or ask any risk question',
                '',
                '<i>100% Non-Custodial risk discipline software — zero automated order execution.</i>',
              ].join('\n');
        const sendResult = await sendTelegramMessage(botToken, chatId, confirmHtml, fetchImpl, {
          parseMode: 'HTML',
          replyMarkup: keyboard,
        });
        res.json({ ok: sendResult.ok, intent: 'pair_confirmed' });
        return;
      }

      const invalidHtml =
        lang === 'th'
          ? '⚠️ <b>ลิงก์เชื่อมต่อหมดอายุหรือไม่ถูกต้อง</b>\n\nลิงก์จับคู่ 1-Click มีอายุ 10 นาที กรุณากลับไปที่ <b>TallyNX Desk → Settings → Alerts</b> แล้วกด <b>เชื่อมต่อ Telegram (1-Click)</b> เพื่อสร้างลิงก์ใหม่ครับ'
          : '⚠️ <b>Pairing Link Invalid or Expired</b>\n\n1-Click pairing links expire after 10 minutes. Return to <b>TallyNX Desk → Settings → Alerts</b> and tap <b>Connect Telegram (1-Click)</b> to generate a fresh link.';
      const sendResult = await sendTelegramMessage(botToken, chatId, invalidHtml, fetchImpl, {
        parseMode: 'HTML',
      });
      res.json({ ok: sendResult.ok, intent: 'pair_invalid' });
      return;
    }

    const intent = parseTelegramCommandOrIntent(rawText, cb?.data);

    let replyHtml: string;
    let activePortId = snapshot?.activePortId;

    switch (intent.kind) {
      case 'start':
      case 'help':
        replyHtml = formatGodtierHelpMessage(lang);
        break;
      case 'switch': {
        activePortId = intent.portId;
        if (snapshot && snapshot.accounts.some((a) => a.portId === intent.portId)) {
          await saveSnapshot(chatId, { ...snapshot, activePortId: intent.portId, updatedAtMs: Date.now() });
        }
        replyHtml = formatGodtierStatusMessage(snapshot, { activePortId, lang, deskUrl });
        break;
      }
      case 'status':
        replyHtml = formatGodtierStatusMessage(snapshot, { activePortId: intent.portId ?? activePortId, lang, deskUrl });
        break;
      case 'briefing':
        replyHtml = formatMorningBriefingMessage(snapshot, { lang, deskUrl });
        break;
      case 'dd':
        replyHtml = formatDrawdownHeadroomMessage(snapshot, lang);
        break;
      case 'news': {
        const activeAcc = snapshot?.accounts.find((a) => a.portId === activePortId) ?? snapshot?.accounts[0];
        replyHtml = formatMacroNewsMessage({ firmId: activeAcc?.firmId, lang });
        break;
      }
      case 'rules':
        replyHtml = formatPropRulesMessage(intent.firmQuery, lang);
        break;
      case 'cooldown':
        replyHtml = formatCooldownCardMessage(intent.minutes, lang, deskUrl);
        break;
      case 'quickrisk': {
        const activeAcc = snapshot?.accounts.find((a) => a.portId === activePortId) ?? snapshot?.accounts[0];
        const balanceUsd = intent.balance ?? activeAcc?.balanceUsd ?? 100_000;
        const slPoints = intent.slPoints ?? 200;
        const headroomPct = activeAcc
          ? Math.max(0, Math.min(activeAcc.dailyDdLimitPct - activeAcc.dailyDdPct, activeAcc.overallDdLimitPct - activeAcc.overallDdPct))
          : undefined;
        replyHtml = formatQuickRiskMessage({
          balanceUsd,
          slPoints,
          riskPct: intent.riskPct,
          symbol: intent.symbol ?? 'XAUUSD',
          headroomPct,
          lang,
        });
        break;
      }
      case 'ai_prompt':
        replyHtml =
          lang === 'th'
            ? '🧠 <b>TallyNX AI Risk Brain พร้อมแล้ว</b>\n\nพิมพ์คำถามเกี่ยวกับการคุมความเสี่ยง กฎกองทุน หรือวินัยการเทรดได้เลย เช่น:\n• <i>"วิธีแบ่งความเสี่ยงให้ไม่ชน Daily DD 4%"</i>\n• <i>"อธิบายกฎข่าวแดงของ FTMO"</i>\n\n<i>(ไม่ให้สัญญาณซื้อขายหรือจุดเข้าออก)</i>'
            : '🧠 <b>TallyNX AI Risk Brain Ready</b>\n\nAsk any risk discipline, drawdown math, or prop-firm rule question directly here — e.g.:\n• <i>"How should I pace risk with a 4% daily cap?"</i>\n• <i>"Explain FTMO news restriction windows"</i>\n\n<i>(Non-custodial risk software — zero buy/sell trade signals)</i>';
        break;
      case 'ai_question': {
        if (TRADE_SIGNAL_REFUSAL_RE.test(intent.text)) {
          replyHtml =
            lang === 'th'
              ? '🛡️ <b>TallyNX Safe Harbor Guard</b>\n\nขออภัย TallyNX Desk เป็นซอฟต์แวร์วิเคราะห์ความเสี่ยงแบบ Non-Custodial <b>ไม่สามารถให้สัญญาณซื้อ/ขาย จุดเข้าออก หรือรับประกันผลตอบแทนได้</b>\n\nคุณสามารถใช้คำสั่ง <b>/quickrisk</b>, <b>/dd</b>, <b>/news</b> หรือ <b>/rules</b> เพื่อบริหารความเสี่ยงแทนได้ครับ'
              : '🛡️ <b>TallyNX Safe Harbor Guard</b>\n\nTallyNX Desk is non-custodial risk discipline software and <b>cannot provide buy/sell trade signals, entry/exit targets, or profit guarantees</b>.\n\nUse <b>/quickrisk</b>, <b>/dd</b>, <b>/news</b>, or <b>/rules</b> to manage your risk envelope safely.';
          break;
        }
        if (options.askRiskAi && checkAiQuota(chatId)) {
          void callTelegramApi(botToken, 'sendChatAction', { chat_id: chatId, action: 'typing' }, fetchImpl, 3_000);
          try {
            const aiReply = await options.askRiskAi({ question: intent.text, lang, snapshot });
            if (aiReply && aiReply.trim()) {
              replyHtml =
                `🧠 <b>TallyNX AI Risk Brain</b>\n\n${escapeTelegramHtml(aiReply.trim().slice(0, 2800))}\n\n` +
                `<i>${lang === 'th' ? 'ข้อมูลเพื่อวินัยความเสี่ยงและการศึกษาเท่านั้น ไม่ใช่คำแนะนำการลงทุน' : 'Educational risk guidance only — not financial advice.'}</i>`;
              break;
            }
          } catch {
            // fall through to deterministic guidance
          }
        }
        replyHtml =
          lang === 'th'
            ? '🧠 <b>TallyNX Risk Assistant</b>\n\nใช้คำสั่งด่วนด้านล่างเพื่อดูข้อมูลสดของพอร์ต:\n• <b>/status</b> — Live HUD &amp; Risk Gauge\n• <b>/dd</b> — พื้นที่ Drawdown คงเหลือ\n• <b>/quickrisk 100000 200</b> — คำนวณความเสี่ยง\n• <b>/news</b> — ข่าวแดงวันนี้\n• <b>/rules ftmo</b> — กฎกองทุน'
            : '🧠 <b>TallyNX Risk Assistant</b>\n\nUse any quick command below for instant telemetry:\n• <b>/status</b> — Live HUD &amp; Risk Gauge\n• <b>/dd</b> — Drawdown Headroom\n• <b>/quickrisk 100000 200</b> — Conservative Risk Math\n• <b>/news</b> — US Macro News Radar\n• <b>/rules ftmo</b> — Prop Firm Rules';
        break;
      }
    }

    const keyboard = getGodtierCommandKeyboard({
      accounts: snapshot?.accounts,
      activePortId,
      lang,
      deskUrl,
    });
    const sendResult = await sendTelegramMessage(botToken, chatId, replyHtml, fetchImpl, {
      parseMode: 'HTML',
      replyMarkup: keyboard,
    });
    res.json({ ok: sendResult.ok, intent: intent.kind });
  }

  router.post('/alerts/telegram/webhook', (req, res) => {
    void handleWebhook(req, res);
  });

  router.post('/alerts/telegram/webhook/:botId', (req, res) => {
    const botId = String(req.params.botId || '').trim();
    if (!/^[a-f0-9]{16}$/.test(botId)) {
      res.status(400).json({ ok: false, code: 'INVALID_BOT_ID' });
      return;
    }
    void handleWebhook(req, res, botId);
  });

  return { router, notifyLiveBridgePush, purgeUserData };
}

export function createTelegramAlertsRouter(options: TelegramRouterOptions = {}): express.Router {
  return createTelegramAlertsService(options).router;
}
