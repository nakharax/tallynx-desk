import 'dotenv/config';
import crypto from 'crypto';
import { EventEmitter } from 'events';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { type GenerateContentResponse, Modality, ThinkingLevel } from '@google/genai';
import {
  normalizeBridgePositionsToMt5Records,
  normalizeMt5TimeOffsetSetting,
  reapplyMt5TimezoneToPositions,
} from './src/utils/ghrRules.js';
import { createRemoteVpsPilotServices } from './server/fundednext/vpsClient.js';
import { createFundedNextRouter } from './server/fundednext/router.js';
import { createMallRouter, type MallSnapshotSource } from './server/mall/mallRouter.js';
import { createRiskSuperviseRouter } from './server/ai/riskSupervise.js';
import { createByokRouter } from './server/ai/byokRouter.js';
import { createComexBridgeRouter } from './server/market/comexBridge.js';
import { createSiteTrafficRouter } from './server/telemetry/siteTraffic.js';
import { createTelegramAlertsService } from './server/alerts/telegramRouter.js';
import { readFirebaseLookupCaller, resolvePlatformAiPrivilege, type PrivilegeDependencies, type VerifiedAiCaller } from './server/ai/platformPrivilege.js';
import {
  AiUpstreamError, BYOK_REQUIRED_MESSAGE, aiUpstreamStatus, assertCompleteGoogleReply, createDeskAiAccessResolver, createGoogleAiClient,
  isAiCredentialError, streamOrGenerateCoachReply,
} from './server/ai/byokProvider.js';
import {
  computeLiveChartTelemetryFromCandles,
  computeVerifiedSetupMetrics,
  maskMt5Login,
  validateVerifiedMt5Positions,
} from './src/utils/marketplaceUtils.js';
import { LiveChartResponseCache } from './src/utils/liveChartCache.js';
import { DeskSetupBlueprint, MarketCandle, MarketplaceDeskSetup, Mt5VerificationChannel } from './src/types/ghr.js';
import {
  PROP_FIRM_CATALOG,
  PropFirmLiveProbeResult,
  PropFirmRuleEntry,
} from './src/utils/propFirmCatalog.js';
import {
  GEMINI_35_TRANSCRIBE,
  GEMINI_38_FLASH_LITE_TTS,
  GEMINI_38_FLASH_TTS,
  GEMINI_38_LIVE,
  GEMINI_38_LIVE_THINKING,
  GEMINI_4_HYDROGEN,
  GEMINI_DECISION_MODEL,
  GEMINI_FLASH_LITE_31,
  GEMINI_FLASH_LITE_35,
  SAFE_HARBOR_REMINDER,
  createDecisionGenAIClient,
  executeWithModelFailover,
  isOpenWeightGemmaModel,
  isRetryableQuotaOrTransientError,
  modelSupportsGoogleSearch,
  modelSupportsPdf,
  planModelRoute,
} from './src/utils/geminiOrchestrator.js';
import { stripMarkdownForSpeech } from './src/utils/liveAudioUtils.js';
import { AI_HEADERS, asRecord, buildTwelveDataRequestHeaders } from './src/utils/aiProviderConfig.js';
import {
  applyTickToCandles,
  calculateSpreadPips,
  normalizeMarketSymbol,
  normalizeMt5LiveTick,
  toTwelveDataSymbol,
  type RealTick,
} from './src/utils/realTickEngine.js';

const PORT = Number(process.env.PORT) || 3000;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_MAX_REQUESTS = 25;

interface FirebaseClientConfig {
  apiKey?: string;
  projectId?: string;
  firestoreDatabaseId?: string;
}

function loadFirebaseClientConfig(): FirebaseClientConfig {
  try {
    const raw = fs.readFileSync(path.join(process.cwd(), 'firebase-applet-config.json'), 'utf8');
    return JSON.parse(raw) as FirebaseClientConfig;
  } catch {
    return {};
  }
}

const FIREBASE_CFG = loadFirebaseClientConfig();
const rateBucket = new Map<string, number[]>();
let nextRateBucketSweep = 0;
const telemetryBus = new EventEmitter();
telemetryBus.setMaxListeners(100);

export function checkChatRateLimit(
  key: string,
  nowMs: number = Date.now(),
  maxRequests: number = RATE_MAX_REQUESTS
): { allowed: boolean; retryAfterSec: number } {
  const windowStart = nowMs - RATE_WINDOW_MS;
  if (nowMs >= nextRateBucketSweep) {
    for (const [bucket, timestamps] of rateBucket) {
      if ((timestamps.at(-1) ?? 0) <= windowStart) rateBucket.delete(bucket);
    }
    nextRateBucketSweep = nowMs + RATE_WINDOW_MS;
  }
  const timestamps = (rateBucket.get(key) || []).filter((ts) => ts > windowStart);
  if (timestamps.length >= maxRequests) {
    const oldest = timestamps[0] || nowMs;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + RATE_WINDOW_MS - nowMs) / 1000));
    rateBucket.set(key, timestamps);
    return { allowed: false, retryAfterSec };
  }
  timestamps.push(nowMs);
  rateBucket.set(key, timestamps);
  return { allowed: true, retryAfterSec: 0 };
}

async function verifyFirebaseBearerToken(authHeader: string | undefined, requireVerifiedEmail = true): Promise<VerifiedAiCaller | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const idToken = authHeader.slice('Bearer '.length).trim();
  if (!idToken || idToken.length < 20) return null;

  const apiKey = FIREBASE_CFG.apiKey || process.env.FIREBASE_WEB_API_KEY;
  if (!apiKey) return null;

  try {
    const resp = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
      redirect: 'error',
      signal: AbortSignal.timeout(4_000),
    });
    if (!resp.ok) return null;
    return readFirebaseLookupCaller(await resp.json(), requireVerifiedEmail);
  } catch {
    return null;
  }
}

const platformPrivilegeDeps: PrivilegeDependencies = {
  verifyFirebaseBearerToken: authorization => verifyFirebaseBearerToken(authorization, false),
  projectId: FIREBASE_CFG.projectId,
  databaseId: FIREBASE_CFG.firestoreDatabaseId,
  env: process.env,
};
const resolveCallerPlatformAiPrivilege = (authorization: string | undefined) => resolvePlatformAiPrivilege(authorization, platformPrivilegeDeps);

const getPlatformGeminiKey = () => process.env.GEMINI_API_KEY?.trim();
const resolveDeskAiAccess = createDeskAiAccessResolver({
  resolvePlatformAiPrivilege: resolveCallerPlatformAiPrivilege,
  verifyFirebaseBearerToken: authorization => verifyFirebaseBearerToken(authorization, false),
  getPlatformKey: getPlatformGeminiKey,
});

interface LiveBridgeOpenPosition {
  ticket: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  lots: number;
  openPrice: number;
  currentPrice: number | null;
  slPrice: number | null;
  tpPrice: number | null;
  floatingPnl: number;
  swap: number;
  commission: number;
  openTime: string | number | null;
  comment?: string;
}

interface LiveBridgeLiveState {
  balance: number | null;
  equity: number | null;
  floatingPnl: number | null;
  margin: number | null;
  freeMargin: number | null;
  marginLevelPct: number | null;
  dailyLossUsedUsd: number | null;
  dailyLossLimitUsd: number | null;
  openPositions: LiveBridgeOpenPosition[];
}

interface LiveBridgeFeedEntry {
  syncedAt: string;
  reason: string;
  meta: {
    holderName: string;
    login: string;
    broker: string;
    server: string;
    currency: string;
    initialDeposit: number;
    summaryNetProfit: number | null;
  };
  live?: LiveBridgeLiveState;
  positions: ReturnType<typeof normalizeBridgePositionsToMt5Records>['positions'];
  skippedCount: number;
}

function toFiniteBridgeNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function normalizeLiveBridgeOpenPositions(rawList: unknown): LiveBridgeOpenPosition[] {
  if (!Array.isArray(rawList)) return [];
  const out: LiveBridgeOpenPosition[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const raw = rawList[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    const rawSide = String(row.side ?? row.dir ?? row.type_str ?? row.type ?? '').trim().toUpperCase();
    const side: 'BUY' | 'SELL' =
      rawSide.includes('SELL') || rawSide.includes('SHORT') || rawSide === '1' || rawSide === 'OP_SELL'
        ? 'SELL'
        : 'BUY';
    const openPrice = toFiniteBridgeNumber(row.openPrice ?? row.open_price ?? row.priceOpen) ?? 0;
    const lots = toFiniteBridgeNumber(row.lots ?? row.volume) ?? 0;
    if (openPrice <= 0 || lots <= 0) continue;
    const slRaw = toFiniteBridgeNumber(row.slPrice ?? row.sl ?? row.stopLoss ?? row.stop_loss);
    const tpRaw = toFiniteBridgeNumber(row.tpPrice ?? row.tp ?? row.takeProfit ?? row.take_profit);
    const curRaw = toFiniteBridgeNumber(row.currentPrice ?? row.current_price ?? row.price ?? row.mark_price);
    out.push({
      ticket: String(row.ticket ?? row.positionId ?? row.id ?? `LIVE-${i + 1}`).trim(),
      symbol: String(row.symbol || 'XAUUSD').trim().toUpperCase() || 'XAUUSD',
      side,
      lots: +lots.toFixed(2),
      openPrice,
      currentPrice: curRaw !== null && curRaw > 0 ? curRaw : null,
      slPrice: slRaw !== null && slRaw > 0 ? slRaw : null,
      tpPrice: tpRaw !== null && tpRaw > 0 ? tpRaw : null,
      floatingPnl: +(toFiniteBridgeNumber(row.floatingPnl ?? row.floating_pnl ?? row.profit) ?? 0).toFixed(2),
      swap: +(toFiniteBridgeNumber(row.swap) ?? 0).toFixed(2),
      commission: +(toFiniteBridgeNumber(row.commission) ?? 0).toFixed(2),
      openTime:
        typeof row.openTime === 'string' || typeof row.openTime === 'number'
          ? row.openTime
          : typeof row.openedAt === 'string'
            ? row.openedAt
            : null,
      ...(typeof row.comment === 'string' && row.comment.trim() ? { comment: row.comment.trim().slice(0, 120) } : {}),
    });
  }
  return out;
}

function normalizeLiveBridgeState(
  body: Record<string, unknown>,
  rawMeta: Record<string, unknown>
): LiveBridgeLiveState {
  const rawLive = (body.live && typeof body.live === 'object' && !Array.isArray(body.live)
    ? body.live
    : {}) as Record<string, unknown>;
  const openPositions = normalizeLiveBridgeOpenPositions(
    body.openPositions ?? rawLive.openPositions ?? rawMeta.openPositions
  );
  const balance = toFiniteBridgeNumber(rawLive.balance ?? body.balance ?? rawMeta.balance);
  const equity = toFiniteBridgeNumber(rawLive.equity ?? body.equity ?? rawMeta.equity);
  const explicitFloat = toFiniteBridgeNumber(
    rawLive.floatingPnl ?? body.floatingPnl ?? rawMeta.floatingPnl ?? rawMeta.floatingProfit
  );
  const floatingPnl =
    explicitFloat !== null
      ? +explicitFloat.toFixed(2)
      : balance !== null && equity !== null
        ? +(equity - balance).toFixed(2)
        : openPositions.length > 0
          ? +openPositions.reduce((sum, p) => sum + p.floatingPnl, 0).toFixed(2)
          : null;
  const margin = toFiniteBridgeNumber(rawLive.margin ?? body.margin ?? rawMeta.margin);
  const rawFreeMargin = toFiniteBridgeNumber(rawLive.freeMargin ?? body.freeMargin ?? rawMeta.freeMargin);
  const freeMargin =
    rawFreeMargin !== null
      ? +rawFreeMargin.toFixed(2)
      : margin !== null && equity !== null
        ? +(equity - margin).toFixed(2)
        : null;
  const rawMarginLevel = toFiniteBridgeNumber(
    rawLive.marginLevelPct ?? rawLive.marginLevel ?? body.marginLevelPct ?? rawMeta.marginLevelPct ?? rawMeta.marginLevel
  );
  const marginLevelPct =
    rawMarginLevel !== null
      ? +rawMarginLevel.toFixed(1)
      : margin !== null && margin > 0 && equity !== null && equity > 0
        ? +((equity / margin) * 100).toFixed(1)
        : null;
  const dailyLossUsedUsd = toFiniteBridgeNumber(
    rawLive.dailyLossUsedUsd ?? body.dailyLossUsedUsd ?? rawMeta.dailyLossUsedUsd
  );
  const dailyLossLimitUsd = toFiniteBridgeNumber(
    rawLive.dailyLossLimitUsd ?? body.dailyLossLimitUsd ?? rawMeta.dailyLossLimitUsd
  );
  return {
    balance: balance !== null ? +balance.toFixed(2) : null,
    equity: equity !== null ? +equity.toFixed(2) : null,
    floatingPnl,
    margin: margin !== null ? +margin.toFixed(2) : null,
    freeMargin,
    marginLevelPct,
    dailyLossUsedUsd: dailyLossUsedUsd !== null ? +Math.abs(dailyLossUsedUsd).toFixed(2) : null,
    dailyLossLimitUsd: dailyLossLimitUsd !== null ? +Math.abs(dailyLossLimitUsd).toFixed(2) : null,
    openPositions,
  };
}

const LIVE_BRIDGE_STORE_PATH = path.join(os.tmpdir(), 'tredyn_live_bridge_store_v32.json');
const liveBridgeMemoryStore = new Map<string, LiveBridgeFeedEntry>();

function hashTredynApiKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey.trim()).digest('hex');
}

function isValidTredynApiKey(rawKey: string): boolean {
  const cleaned = rawKey.trim();
  return cleaned.length >= 12 && cleaned.length <= 128 && /^[a-zA-Z0-9_\-]+$/.test(cleaned);
}

function readLiveBridgeStoreFromDisk(): Record<string, LiveBridgeFeedEntry> {
  try {
    if (!fs.existsSync(LIVE_BRIDGE_STORE_PATH)) return {};
    const raw = fs.readFileSync(LIVE_BRIDGE_STORE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, LiveBridgeFeedEntry>) : {};
  } catch {
    return {};
  }
}

function saveLiveBridgeFeed(apiKey: string, entry: LiveBridgeFeedEntry): void {
  const keyHash = hashTredynApiKey(apiKey);
  liveBridgeMemoryStore.set(keyHash, entry);
  try {
    const disk = readLiveBridgeStoreFromDisk();
    disk[keyHash] = entry;
    fs.writeFileSync(LIVE_BRIDGE_STORE_PATH, JSON.stringify(disk), { encoding: 'utf8', mode: 0o600 });
  } catch {
    // ignore read-only fs errors
  }
}

function deleteLiveBridgeFeedsByKeyHashes(keyHashes: readonly string[]): void {
  if (keyHashes.length === 0) return;
  for (const keyHash of keyHashes) {
    liveBridgeMemoryStore.delete(keyHash);
  }
  try {
    const disk = readLiveBridgeStoreFromDisk();
    let changed = false;
    for (const keyHash of keyHashes) {
      if (Object.hasOwn(disk, keyHash)) {
        delete disk[keyHash];
        changed = true;
      }
    }
    if (changed) {
      fs.writeFileSync(LIVE_BRIDGE_STORE_PATH, JSON.stringify(disk), { encoding: 'utf8', mode: 0o600 });
    }
  } catch {
    // ignore read-only fs errors
  }
}

function getLiveBridgeFeed(apiKey: string): LiveBridgeFeedEntry | null {
  const keyHash = hashTredynApiKey(apiKey);
  const mem = liveBridgeMemoryStore.get(keyHash);
  if (mem) return mem;
  const disk = readLiveBridgeStoreFromDisk();
  if (disk[keyHash]) {
    liveBridgeMemoryStore.set(keyHash, disk[keyHash]);
    return disk[keyHash];
  }
  return null;
}

const BASE_GHR_SYSTEM_INSTRUCTION = `คุณคือ "TallyNX AI Live Desk · GHR v3.2" โค้ชวางแผนการเทรดทองคำ (XAUUSD) และผู้เชี่ยวชาญระบบ Golden Horizon (GHR v3.2) ประจำโต๊ะเทรด
หน้าที่ของคุณคือช่วยผู้ใช้:
1. วางแผนการเทรดรายวันและรายสัปดาห์ตามกฎเหล็กของระบบ GHR v3.2:
   - แบ่งออเดอร์เป็น 3 ไม้ (3-Leg Split) ความเสี่ยงรวมต่อ 1 Idea (เช่น $120 = 0.04 Lot × 3 ไม้ หรือ $90 = 0.03 Lot × 3 ไม้)
   - ระยะ Stop Loss มาตรฐาน = -1,000 จุด (-10.00 ดอลลาร์ทองคำ)
   - TP1 = +400 จุด (+4.00 ดอลลาร์)
   - TP2 = +800 จุด (+8.00 ดอลลาร์) และเมื่อราคาชน TP2 ต้องเลื่อน SL ของไม้ที่ 3 ไปล็อกกำไรที่จุด TP1 (+400 จุด) ทันที (เรียกว่า Trailing Lock / TL)
   - TP3 = +1,200 จุด (+12.00 ดอลลาร์)
   - ผลลัพธ์ต่อ 1 Idea: ชนะครบ 3 ไม้ (Full Sweep) ได้ +0.80R (+2,400p), ติด Trailing Lock ได้ +0.53R (+1,600p), เก็บแค่ TP1 แล้วโดน SL 2 ไม้ที่เหลือ เสีย -0.53R (-1,600p), ชน SL ทั้ง 3 ไม้ เสีย -1.00R (-3,000p)
2. ตรวจสอบเช็กลิสต์ 5 ประตู (5 Quick Gates) และ 12-Gate Protocol ก่อนวาง Limit Order:
   - Gate 1: โซน H1 HVN (High Volume Node) ระยะ 100–200 จุด
   - Gate 2: แท่งเทียน H1 ปิดยืนยันโครงสร้างชัดเจน
   - Gate 3: ไทม์เฟรม M5 ย่อตัวและปิดแท่งยืนยัน
   - Gate 4: ตั้ง Pending Limit Order มีอายุไม่เกิน 30 นาที
   - Gate 5: ห้ามกดเข้าออเดอร์ด้วยมือ (Market Order) หรือแก้ SL ขยายความเสี่ยงเด็ดขาด
3. บริหารหน้าตัก โควต้าวันละไม่เกิน 3 ไม้ (3 Ideas/วัน) การพัก Cooldown 15 นาทีหลังชน SL และการวางแผนทำกำไรให้ผ่านกฎ Consistency Rule (ค่ามาตรฐาน 40% หรือตามที่ตั้งค่าในแต่ละพอร์ต)
4. พูดคุยให้คำปรึกษาเรื่องจิตวิทยาการเทรด วินัยการรักษาระบบ และการทบทวนสมุดบันทึกการเทรด (Trade Journal) ด้วยน้ำเสียงที่เป็นกันเอง กระชับ ชัดเจน เป็นระบบ จัดรูปแบบให้อ่านง่ายด้วย Markdown/ตารางเมื่อเหมาะ และอ้างอิงตัวเลขจริงจากพอร์ตของผู้ใช้เสมอ พร้อมย้ำว่าเป็นคำแนะนำเชิงระบบความเสี่ยง ไม่ใช่สัญญาณซื้อขาย`;

const propRulesProbeCache = new Map<
  string,
  { expiresAt: number; data: PropFirmLiveProbeResult }
>();

function extractHtmlTitle(html: string): string | null {
  const m = html.match(/<title[^>]*>([\s\S]{1,160}?)<\/title>/i);
  if (!m) return null;
  const cleaned = m[1]
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? cleaned.slice(0, 110) : null;
}

async function probeSinglePropFirm(
  firm: PropFirmRuleEntry,
  forceRefresh = false
): Promise<PropFirmLiveProbeResult> {
  const now = Date.now();
  const cached = propRulesProbeCache.get(firm.id);
  if (!forceRefresh && cached && cached.expiresAt > now) {
    return cached.data;
  }

  const started = Date.now();
  let httpStatus = 0;
  let finalUrl = firm.rulesUrl;
  let pageTitle: string | null = null;
  let lastModifiedHeader: string | null = null;
  let probeStatus: PropFirmLiveProbeResult['probeStatus'] = 'UNREACHABLE';

  const probeTarget = async (url: string) => {
    const resp = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(4500),
      headers: {
        'User-Agent': 'TallyNX-Desk-PropRules-Monitor/1.0 (+https://desk.tallynx.com)',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    });
    httpStatus = resp.status;
    finalUrl = resp.url || url;
    lastModifiedHeader = resp.headers.get('last-modified');

    if (resp.status >= 200 && resp.status < 400) {
      probeStatus = 'LIVE_OK';
      const contentType = resp.headers.get('content-type') || '';
      if (contentType.includes('text/html')) {
        const chunk = (await resp.text()).slice(0, 12000);
        pageTitle = extractHtmlTitle(chunk);
      }
    } else if (resp.status === 403 || resp.status === 429 || resp.status === 503) {
      probeStatus = 'CF_PROTECTED';
    }
  };

  try {
    await probeTarget(firm.rulesUrl);
  } catch {
    try {
      await probeTarget(firm.websiteUrl);
    } catch {
      probeStatus = 'UNREACHABLE';
    }
  }

  const result: PropFirmLiveProbeResult = {
    id: firm.id,
    name: firm.name,
    websiteUrl: firm.websiteUrl,
    rulesUrl: firm.rulesUrl,
    probeStatus,
    httpStatus,
    latencyMs: Math.max(1, Date.now() - started),
    finalUrl,
    pageTitle,
    lastModifiedHeader,
    checkedAtIso: new Date().toISOString(),
  };

  propRulesProbeCache.set(firm.id, {
    expiresAt: Date.now() + 1_800_000,
    data: result,
  });

  return result;
}

export function createApp() {
  const app = express();
  app.use(express.json({ limit: '8mb' }));
  const sovereignMt5BaseUrl = (
    process.env.MT5_SOVEREIGN_BASE_URL ||
    process.env.FUNDEDNEXT_VPS_BASE_URL ||
    process.env.FUNDEDNEXT_GATEWAY_URL ||
    ''
  ).trim().replace(/\/+$/, '');
  const fundedNextVpsBaseUrl = (
    process.env.FUNDEDNEXT_VPS_BASE_URL ||
    process.env.FUNDEDNEXT_GATEWAY_URL ||
    sovereignMt5BaseUrl
  ).trim().replace(/\/+$/, '');
  let fundedNext: ReturnType<typeof createRemoteVpsPilotServices> | undefined;
  const connectedMallSnapshots = new Map<string, MallSnapshotSource>();
  function mallSourceKey(uid: string, channel: string, accountId: string) {
    return JSON.stringify([uid, channel, accountId]);
  }
  function rememberMallSource(uid: string, accountId: string, source: MallSnapshotSource) {
    const key = mallSourceKey(uid, source.verifiedBadge.channel, accountId);
    const current = connectedMallSnapshots.get(key);
    if (current && Date.parse(current.capturedAt) > Date.parse(source.capturedAt)) return;
    connectedMallSnapshots.delete(key);
    connectedMallSnapshots.set(key, source);
    if (connectedMallSnapshots.size > 512) connectedMallSnapshots.delete(connectedMallSnapshots.keys().next().value!);
  }
  app.use('/api/fundednext', (req, res, next) => {
    if (!fundedNextVpsBaseUrl) {
      res.status(503).json({
        ok: false,
        code: 'GATEWAY_UNCONFIGURED',
        error: 'FundedNext gateway URL is not configured on this server.',
      });
      return;
    }
    next();
  });
  app.use('/api/fundednext', createFundedNextRouter({
    verifyIdToken: token => verifyFirebaseBearerToken('Bearer ' + token, false),
    onExecutionsRead: (uid, accountId, executions) => {
      const latest = executions.filter((trade) => trade.kind === 'TRADE' && trade.symbol && trade.closedAt && trade.netPnl !== null
        && Number.isFinite(Number(trade.netPnl)) && Number.isFinite(Date.parse(trade.closedAt))
        && Date.parse(trade.closedAt) <= Date.now()
        && !trade.unverifiedFields?.some((field) => field === 'closedAt' || field === 'netPnl'))
        .sort((a, b) => Date.parse(b.closedAt!) - Date.parse(a.closedAt!))[0];
      if (latest) rememberMallSource(uid, accountId, {
        reference: accountId + ':' + latest.id, symbol: latest.symbol!, capturedAt: latest.closedAt!, pnl: Number(latest.netPnl),
        movement: { open: Number(latest.openPrice), close: Number(latest.closePrice) },
        verifiedBadge: { channel: 'FUNDEDNEXT_MCP', brokerName: 'FundedNext', verifiedAt: latest.fetchedAt },
      });
    },
    services: () =>
      (fundedNext ??= createRemoteVpsPilotServices({
        baseUrl: fundedNextVpsBaseUrl,
        secret: process.env.FUNDEDNEXT_VPS_RPC_SECRET,
      })),
    secureCookies: process.env.NODE_ENV !== 'development',
  }));

  const MARKETPLACE_STORE_PATH = path.join(os.tmpdir(), 'tredyn_marketplace_store_v1.json');
  const marketplaceMemoryStore = new Map<string, MarketplaceDeskSetup>();

  function loadMarketplaceStore(): MarketplaceDeskSetup[] {
    try {
      if (fs.existsSync(MARKETPLACE_STORE_PATH)) {
        const parsed = JSON.parse(fs.readFileSync(MARKETPLACE_STORE_PATH, 'utf8'));
        if (Array.isArray(parsed)) {
          parsed.forEach((item: MarketplaceDeskSetup) => {
            if (item && item.id) marketplaceMemoryStore.set(item.id, item);
          });
        }
      }
    } catch {
      // ignore disk read errors
    }
    return Array.from(marketplaceMemoryStore.values()).sort((a, b) =>
      String(b.createdAt).localeCompare(String(a.createdAt))
    );
  }

  function saveMarketplaceSetup(setup: MarketplaceDeskSetup): void {
    marketplaceMemoryStore.set(setup.id, setup);
    try {
      const all = Array.from(marketplaceMemoryStore.values());
      fs.writeFileSync(MARKETPLACE_STORE_PATH, JSON.stringify(all), 'utf8');
    } catch {
      // ignore read-only fs errors
    }
  }

  function removeMarketplaceSetup(id: string): void {
    marketplaceMemoryStore.delete(id);
    try {
      const all = Array.from(marketplaceMemoryStore.values());
      fs.writeFileSync(MARKETPLACE_STORE_PATH, JSON.stringify(all), 'utf8');
    } catch {
      // ignore read-only fs errors
    }
  }

  interface LiveSpotQuoteResult {
    price: number;
    label: string;
  }

  const SUPPORTED_CHART_TIMEFRAMES = new Set(['5m', '15m', '1h', '4h', '1d']);
  const SWISSQUOTE_PAIRS: Readonly<Record<string, readonly [string, string]>> = {
    XAUUSD: ['XAU', 'USD'],
    EURUSD: ['EUR', 'USD'],
    GBPUSD: ['GBP', 'USD'],
    USDJPY: ['USD', 'JPY'],
  };
  const TWELVE_DATA_INTERVALS: Readonly<Record<string, string>> = {
    '5m': '5min',
    '15m': '15min',
    '1h': '1h',
    '4h': '4h',
    '1d': '1day',
  };

  const MAX_TICK_STORE_KEYS = 512;
  const MAX_TICKS_PER_SYMBOL = 300;
  const MT5_TICK_FRESHNESS_MS = 30_000;

  // Bounded per-(keyHash:symbol) MT5 broker real-tick storage & ring buffer
  const mt5LatestTickStore = new Map<string, RealTick>();
  const mt5TickHistoryStore = new Map<string, RealTick[]>();
  // Bounded per-symbol Swissquote official institutional BBO rolling tick buffer
  const swissquoteTickBuffers = new Map<string, RealTick[]>();

  function recordMt5Tick(keyHash: string, tick: RealTick): void {
    const storeKey = `${keyHash}:${tick.symbol}`;
    mt5LatestTickStore.set(storeKey, tick);
    if (mt5LatestTickStore.size > MAX_TICK_STORE_KEYS) {
      const oldest = mt5LatestTickStore.keys().next().value;
      if (oldest) mt5LatestTickStore.delete(oldest);
    }
    const ring = mt5TickHistoryStore.get(storeKey) ?? [];
    ring.push(tick);
    if (ring.length > MAX_TICKS_PER_SYMBOL) {
      ring.splice(0, ring.length - MAX_TICKS_PER_SYMBOL);
    }
    mt5TickHistoryStore.set(storeKey, ring);
    if (mt5TickHistoryStore.size > MAX_TICK_STORE_KEYS) {
      const oldest = mt5TickHistoryStore.keys().next().value;
      if (oldest) mt5TickHistoryStore.delete(oldest);
    }
  }

  function getFreshMt5Tick(keyHash: string, symbol: string): RealTick | null {
    const tick = mt5LatestTickStore.get(`${keyHash}:${symbol}`);
    if (!tick) return null;
    return Date.now() - tick.tsMs < MT5_TICK_FRESHNESS_MS ? tick : null;
  }

  function buildMt5TickCandles(keyHash: string, symbol: string, timeframe: string): MarketCandle[] {
    const ring = mt5TickHistoryStore.get(`${keyHash}:${symbol}`);
    if (!ring || ring.length === 0) return [];
    let candles: MarketCandle[] = [];
    for (const tick of ring) {
      candles = applyTickToCandles(candles, tick, timeframe, 240);
    }
    return candles;
  }

  function recordSwissquoteTick(tick: RealTick): void {
    const ring = swissquoteTickBuffers.get(tick.symbol) ?? [];
    ring.push(tick);
    if (ring.length > MAX_TICKS_PER_SYMBOL) {
      ring.splice(0, ring.length - MAX_TICKS_PER_SYMBOL);
    }
    swissquoteTickBuffers.set(tick.symbol, ring);
  }

  function readOptionalMt5Key(req: express.Request): string | null {
    const raw =
      typeof req.headers['x-tallynx-api-key'] === 'string'
        ? req.headers['x-tallynx-api-key'].trim()
        : typeof req.headers['x-tredyn-api-key'] === 'string'
          ? req.headers['x-tredyn-api-key'].trim()
          : '';
    return raw && isValidTredynApiKey(raw) ? raw : null;
  }

  async function fetchSwissquoteBbo(base: string, quote: string): Promise<RealTick | null> {
    try {
      const startedAt = Date.now();
      const resp = await fetch(
        `https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/${encodeURIComponent(
          base
        )}/${encodeURIComponent(quote)}`,
        {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(4000),
          cache: 'no-store',
        }
      );
      if (!resp.ok) return null;
      const json = (await resp.json()) as Array<{
        ts?: number;
        spreadProfilePrices?: Array<{ bid?: number; ask?: number }>;
      }>;
      const first = json?.[0];
      const prof = first?.spreadProfilePrices?.[0];
      if (
        prof &&
        typeof prof.bid === 'number' &&
        typeof prof.ask === 'number' &&
        Number.isFinite(prof.bid) &&
        Number.isFinite(prof.ask) &&
        prof.bid > 0 &&
        prof.ask >= prof.bid
      ) {
        const symbol = normalizeMarketSymbol(`${base}${quote}`);
        const nowMs = Date.now();
        const tsMs = typeof first?.ts === 'number' && Number.isFinite(first.ts) && first.ts > 0
          ? (first.ts < 1e12 ? first.ts * 1000 : first.ts)
          : nowMs;
        const mid = (prof.bid + prof.ask) / 2;
        const spread = Math.max(0, prof.ask - prof.bid);
        const tick: RealTick = {
          symbol,
          bid: prof.bid,
          ask: prof.ask,
          mid,
          spread,
          spreadPips: calculateSpreadPips(symbol, prof.bid, prof.ask),
          volume: 0,
          tsMs,
          source: 'Public Reference BBO (Swissquote)',
          sourceKind: 'SWISSQUOTE_BBO',
          latencyMs: Math.max(0, nowMs - startedAt),
        };
        recordSwissquoteTick(tick);
        return tick;
      }
      return null;
    } catch {
      return null;
    }
  }

  async function fetchBinanceBookTicker(): Promise<RealTick | null> {
    try {
      const startedAt = Date.now();
      const resp = await fetch('https://api.binance.com/api/v3/ticker/bookTicker?symbol=BTCUSDT', {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(3500),
        cache: 'no-store',
      });
      if (!resp.ok) return null;
      const payload = asRecord(await resp.json());
      const bid = Number(payload?.bidPrice);
      const ask = Number(payload?.askPrice);
      if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask < bid) return null;
      const nowMs = Date.now();
      return {
        symbol: 'BTCUSD',
        bid,
        ask,
        mid: (bid + ask) / 2,
        spread: Math.max(0, ask - bid),
        spreadPips: calculateSpreadPips('BTCUSD', bid, ask),
        volume: 0,
        tsMs: nowMs,
        source: 'Binance Official BookTicker',
        sourceKind: 'BINANCE_WS',
        latencyMs: Math.max(0, nowMs - startedAt),
      };
    } catch {
      return null;
    }
  }

  async function fetchBinanceSpotKlines(timeframe: string): Promise<MarketCandle[]> {
    try {
      const bInterval =
        timeframe === '1d' ? '1d' : timeframe === '4h' ? '4h' : timeframe === '1h' ? '1h' : timeframe === '5m' ? '5m' : '15m';
      const br = await fetch(
        `https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=${bInterval}&limit=120`,
        { signal: AbortSignal.timeout(7000), cache: 'no-store' }
      );
      if (!br.ok) return [];
      const klines = (await br.json()) as Array<Array<string | number>>;
      const candles: MarketCandle[] = [];
      for (const k of klines) {
        const ts = Number(k[0]);
        const open = Number(k[1]);
        const high = Number(k[2]);
        const low = Number(k[3]);
        const close = Number(k[4]);
        const volume = Number(k[5]);
        if (!Number.isFinite(ts) || !Number.isFinite(close) || close <= 0) continue;
        const dt = new Date(ts);
        const timeLabel =
          timeframe === '1d'
            ? dt.toISOString().slice(5, 10)
            : `${dt.toISOString().slice(5, 10)} ${dt.toISOString().slice(11, 16)}`;
        candles.push({
          ts,
          timeLabel,
          open,
          high,
          low,
          close,
          volume: Number.isFinite(volume) ? volume : 0,
        });
      }
      return candles;
    } catch {
      return [];
    }
  }

  async function fetchTwelveDataQuote(symbol: string, apiKey: string): Promise<RealTick | null> {
    try {
      const startedAt = Date.now();
      const tdSymbol = toTwelveDataSymbol(symbol);
      const url = new URL('https://api.twelvedata.com/quote');
      url.search = new URLSearchParams({ symbol: tdSymbol }).toString();
      const resp = await fetch(url, {
        headers: {
          Accept: 'application/json',
          Authorization: `apikey ${apiKey}`,
        },
        signal: AbortSignal.timeout(5000),
        cache: 'no-store',
        redirect: 'error',
      });
      if (!resp.ok) return null;
      const data = asRecord(await resp.json());
      if (!data || data.status === 'error') return null;
      const closePx = Number(data.close ?? data.price);
      if (!Number.isFinite(closePx) || closePx <= 0) return null;
      const nowMs = Date.now();
      const rawTs = Number(data.timestamp);
      const tsMs = Number.isFinite(rawTs) && rawTs > 0 ? (rawTs < 1e12 ? rawTs * 1000 : rawTs) : nowMs;
      const vol = Number(data.volume);
      return {
        symbol,
        bid: closePx,
        ask: closePx,
        mid: closePx,
        spread: 0,
        spreadPips: 0,
        volume: Number.isFinite(vol) && vol >= 0 ? vol : 0,
        tsMs,
        source: 'Twelve Data Official API',
        sourceKind: 'TWELVEDATA_WS',
        latencyMs: Math.max(0, nowMs - startedAt),
      };
    } catch {
      return null;
    }
  }

  async function fetchTwelveDataTimeSeries(
    symbol: string,
    timeframe: string,
    apiKey: string
  ): Promise<MarketCandle[]> {
    try {
      const tdSymbol = toTwelveDataSymbol(symbol);
      const interval = TWELVE_DATA_INTERVALS[timeframe] ?? '15min';
      const url = new URL('https://api.twelvedata.com/time_series');
      url.search = new URLSearchParams({
        symbol: tdSymbol,
        interval,
        outputsize: '120',
      }).toString();
      const resp = await fetch(url, {
        headers: {
          Accept: 'application/json',
          Authorization: `apikey ${apiKey}`,
        },
        signal: AbortSignal.timeout(8000),
        cache: 'no-store',
        redirect: 'error',
      });
      if (!resp.ok) return [];
      const payload = asRecord(await resp.json());
      if (!payload || payload.status === 'error' || !Array.isArray(payload.values)) return [];

      const parsed: MarketCandle[] = [];
      for (const item of payload.values) {
        const row = asRecord(item);
        if (!row || typeof row.datetime !== 'string') continue;
        const isoCandidate = row.datetime.includes('T')
          ? row.datetime
          : row.datetime.includes(' ')
            ? `${row.datetime.replace(' ', 'T')}Z`
            : `${row.datetime}T00:00:00Z`;
        const ts = Date.parse(isoCandidate);
        const open = Number(row.open);
        const high = Number(row.high);
        const low = Number(row.low);
        const close = Number(row.close);
        const volume = Number(row.volume ?? 0);
        if (
          !Number.isFinite(ts) ||
          !Number.isFinite(open) ||
          !Number.isFinite(high) ||
          !Number.isFinite(low) ||
          !Number.isFinite(close) ||
          close <= 0
        ) {
          continue;
        }
        const dt = new Date(ts);
        const timeLabel =
          timeframe === '1d'
            ? dt.toISOString().slice(5, 10)
            : `${dt.toISOString().slice(5, 10)} ${dt.toISOString().slice(11, 16)}`;
        parsed.push({
          ts,
          timeLabel,
          open,
          high,
          low,
          close,
          volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
        });
      }
      parsed.sort((a, b) => a.ts - b.ts);
      return parsed;
    } catch {
      return [];
    }
  }

  /** Spot quote resolver (Binance Official BookTicker + Public Reference BBO (Swissquote)). */
  async function fetchLiveSpotQuote(rawSym: string): Promise<LiveSpotQuoteResult | null> {
    const sym = normalizeMarketSymbol(rawSym);
    if (sym === 'BTCUSD') {
      const tick = await fetchBinanceBookTicker();
      return tick ? { price: tick.mid, label: tick.source } : null;
    }
    const pair = SWISSQUOTE_PAIRS[sym];
    if (pair) {
      const tick = await fetchSwissquoteBbo(pair[0], pair[1]);
      return tick ? { price: tick.mid, label: tick.source } : null;
    }
    return null;
  }

  const liveChartCache = new LiveChartResponseCache();

  app.get('/api/market/real-tick', async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    const symbol = normalizeMarketSymbol(String(req.query.symbol || 'XAUUSD'));
    if (!symbol) {
      res.status(400).json({ ok: false, strictRealTick: true, error: 'Missing or invalid symbol.' });
      return;
    }

    const mt5ApiKey = readOptionalMt5Key(req);
    const twelveDataKey = buildTwelveDataRequestHeaders(req.get(AI_HEADERS.twelveData))[AI_HEADERS.twelveData];

    // 1. Fresh MT5 Broker Real Tick (< 30s)
    if (mt5ApiKey) {
      const mt5Tick = getFreshMt5Tick(hashTredynApiKey(mt5ApiKey), symbol);
      if (mt5Tick) {
        res.json({ ok: true, strictRealTick: true, tick: mt5Tick });
        return;
      }
    }

    // 2. Official Binance BookTicker for BTCUSD
    if (symbol === 'BTCUSD') {
      const binanceTick = await fetchBinanceBookTicker();
      if (binanceTick) {
        res.json({ ok: true, strictRealTick: true, tick: binanceTick });
        return;
      }
    }

    // 3. Official Twelve Data /quote if BYOK header is provided
    if (twelveDataKey) {
      const tdTick = await fetchTwelveDataQuote(symbol, twelveDataKey);
      if (tdTick) {
        res.json({ ok: true, strictRealTick: true, tick: tdTick });
        return;
      }
    }

    // 4. Public Reference BBO (Swissquote) for XAUUSD / FX majors
    const pair = SWISSQUOTE_PAIRS[symbol];
    if (pair) {
      const sqTick = await fetchSwissquoteBbo(pair[0], pair[1]);
      if (sqTick) {
        res.json({ ok: true, strictRealTick: true, tick: sqTick });
        return;
      }
    }

    // 5. Strict Real-Tick policy: never fabricate or scrape
    res.status(422).json({
      ok: false,
      code: 'REAL_TICK_FEED_REQUIRED',
      strictRealTick: true,
      symbol,
      error: `Strict Real-Tick Mode: Connect MT5 Live Bridge or a Twelve Data BYOK key to stream official ticks for ${symbol}.`,
    });
  });

  app.get('/api/market/live-chart', async (req, res) => {
    try {
      const rawSym = normalizeMarketSymbol(String(req.query.symbol || 'XAUUSD')) || 'XAUUSD';
      const rawTf = String(req.query.timeframe || '15m').trim().toLowerCase();
      const forceRefresh = req.query.refresh === '1' || req.query.nocache === '1';
      const tf = SUPPORTED_CHART_TIMEFRAMES.has(rawTf) ? rawTf : '15m';
      const twelveDataKey = buildTwelveDataRequestHeaders(req.get(AI_HEADERS.twelveData))[AI_HEADERS.twelveData];
      const mt5ApiKey = readOptionalMt5Key(req);
      const hasPrivateHeaders = Boolean(twelveDataKey || mt5ApiKey);

      const loadStrictChart = async () => {
        // 1. BTCUSD: Official Binance Spot Klines + live Binance BookTicker
        if (rawSym === 'BTCUSD') {
          const [klines, ticker] = await Promise.all([
            fetchBinanceSpotKlines(tf),
            fetchBinanceBookTicker(),
          ]);
          if (klines.length >= 5) {
            const merged = ticker ? applyTickToCandles(klines, ticker, tf, 160) : klines;
            return computeLiveChartTelemetryFromCandles(rawSym, tf, merged, 'Binance Official Spot (BTCUSDT)');
          }
        }

        // 2. Twelve Data BYOK Official /time_series
        if (twelveDataKey) {
          const [tdCandles, mt5Tick, sqTick] = await Promise.all([
            fetchTwelveDataTimeSeries(rawSym, tf, twelveDataKey),
            Promise.resolve(mt5ApiKey ? getFreshMt5Tick(hashTredynApiKey(mt5ApiKey), rawSym) : null),
            SWISSQUOTE_PAIRS[rawSym]
              ? fetchSwissquoteBbo(SWISSQUOTE_PAIRS[rawSym][0], SWISSQUOTE_PAIRS[rawSym][1])
              : Promise.resolve(null),
          ]);
          if (tdCandles.length >= 5) {
            const liveTick = mt5Tick ?? sqTick;
            const merged = liveTick ? applyTickToCandles(tdCandles, liveTick, tf, 160) : tdCandles;
            const sourceLabel = mt5Tick
              ? 'Twelve Data Official (BYOK) + MT5 Broker Tick'
              : 'Twelve Data Official API (BYOK)';
            return computeLiveChartTelemetryFromCandles(rawSym, tf, merged, sourceLabel);
          }
        }

        // 3. MT5 Broker Real-Tick Candles (>= 5 bars)
        if (mt5ApiKey) {
          const mt5Candles = buildMt5TickCandles(hashTredynApiKey(mt5ApiKey), rawSym, tf);
          if (mt5Candles.length >= 5) {
            return computeLiveChartTelemetryFromCandles(rawSym, tf, mt5Candles, 'MT5 Broker Real-Tick Feed');
          }
        }

        // 4. Strict Real-Tick Policy: Return HTTP 422 (include latest legal Swissquote/MT5 real tick if available)
        const latestRealTick =
          (mt5ApiKey ? getFreshMt5Tick(hashTredynApiKey(mt5ApiKey), rawSym) : null) ??
          (SWISSQUOTE_PAIRS[rawSym]
            ? await fetchSwissquoteBbo(SWISSQUOTE_PAIRS[rawSym][0], SWISSQUOTE_PAIRS[rawSym][1])
            : null);

        throw Object.assign(
          new Error(
            `Strict Real-Tick Mode: Yahoo Finance & scraping proxies are disabled. Connect a Twelve Data BYOK key or MT5 Live Bridge for full ${rawSym} (${tf}) OHLCV history.`
          ),
          {
            httpStatus: 422,
            code: 'REAL_TICK_FEED_REQUIRED',
            strictRealTick: true,
            realTickAvailable: Boolean(latestRealTick),
            realTick: latestRealTick,
          }
        );
      };

      // Never serve another user's private BYOK/MT5 feed from shared cache.
      if (hasPrivateHeaders) {
        const telemetry = await loadStrictChart();
        res.setHeader('Cache-Control', 'private, no-store, max-age=0');
        res.setHeader('X-Tredyn-Chart-Cache', 'BYPASS_PRIVATE');
        res.json({ ok: true, strictRealTick: true, telemetry, cacheStatus: 'MISS' });
        return;
      }

      const cacheKey = `${rawSym}:${tf}`;
      const lookup = await liveChartCache.getOrFetch(cacheKey, loadStrictChart, { forceRefresh });
      res.setHeader(
        'Cache-Control',
        forceRefresh ? 'no-store, max-age=0' : 'public, max-age=2, s-maxage=3, stale-while-revalidate=5'
      );
      res.setHeader('X-Tredyn-Chart-Cache', lookup.cacheStatus);
      res.json({ ok: true, strictRealTick: true, telemetry: lookup.telemetry, cacheStatus: lookup.cacheStatus });
    } catch (err: unknown) {
      const errRecord = asRecord(err);
      const status = typeof errRecord?.httpStatus === 'number' ? errRecord.httpStatus : 500;
      const code = typeof errRecord?.code === 'string' ? errRecord.code : undefined;
      const strictRealTick = errRecord?.strictRealTick === true;
      const realTickAvailable = errRecord?.realTickAvailable === true;
      const realTick = errRecord?.realTick ?? undefined;
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      res.status(status).json({
        ok: false,
        ...(code ? { code } : {}),
        ...(strictRealTick ? { strictRealTick: true, realTickAvailable } : {}),
        ...(realTick ? { realTick } : {}),
        error: err instanceof Error ? err.message : 'Live chart fetch failed',
      });
    }
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      models: {
        router: GEMINI_DECISION_MODEL,
        primaryDeep: GEMINI_FLASH_LITE_35,
        primaryFast: GEMINI_FLASH_LITE_31,
      },
      timestamp: new Date().toISOString(),
    });
  });

  const DEFAULT_SOVEREIGN_MT5_BASE_URL = sovereignMt5BaseUrl;

  async function checkDistributedRateLimit(
    key: string,
    maxRequests: number = RATE_MAX_REQUESTS
  ): Promise<{ allowed: boolean; retryAfterSec: number }> {
    const localRate = checkChatRateLimit(key, Date.now(), maxRequests);
    if (!localRate.allowed || !DEFAULT_SOVEREIGN_MT5_BASE_URL) return localRate;
    try {
      const resp = await fetch(`${DEFAULT_SOVEREIGN_MT5_BASE_URL}/ratelimit/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key,
          windowSec: Math.round(RATE_WINDOW_MS / 1000),
          maxRequests,
        }),
        signal: AbortSignal.timeout(700),
      });
      if (resp.ok) {
        const data = (await resp.json()) as { allowed?: boolean; retryAfterSec?: number };
        if (data.allowed === false) {
          return {
            allowed: false,
            retryAfterSec: Math.max(1, Number(data.retryAfterSec) || 60),
          };
        }
      }
    } catch {
      // fail-open to local instance rate-limiter if VPS01 hub is temporarily unreachable
    }
    return localRate;
  }

  const bridgeKeyOwners = new Map<string, string>();
  function bindBridgeKeyOwner(apiKey: string, uid: string | undefined | null) {
    if (!uid) return;
    const keyHash = hashTredynApiKey(apiKey);
    bridgeKeyOwners.set(keyHash, uid);
    if (bridgeKeyOwners.size > 2048) {
      const oldest = bridgeKeyOwners.keys().next().value;
      if (oldest) bridgeKeyOwners.delete(oldest);
    }
  }

  app.get('/api/mt5/engine-status', (_req, res) => {
    const eaBinExists = fs.existsSync(path.join(process.cwd(), 'scripts', 'TredynLiveBridge.ex5'));
    const eaSrcExists = fs.existsSync(path.join(process.cwd(), 'scripts', 'TredynLiveBridge.mq5'));
    const liveBridgeReady = eaBinExists && eaSrcExists;
    const fundedNextGatewayReady = Boolean(fundedNextVpsBaseUrl);
    const sovereignStoreReady = Boolean(DEFAULT_SOVEREIGN_MT5_BASE_URL);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      liveBridgeReady,
      cloudConnectorsReady: true,
      fundedNextGatewayReady,
      sovereignStoreReady,
      sharedVpsDisabled: true,
      engineReady: liveBridgeReady,
      activeBridgeFeeds: liveBridgeMemoryStore.size,
      checkedAt: new Date().toISOString(),
    });
  });

  const telegramAlertsService = createTelegramAlertsService({
    checkDistributedRateLimit,
    verifyFirebaseCaller: (authHeader) => verifyFirebaseBearerToken(authHeader, false),
    askRiskAi: async ({ question, lang, snapshot }) => {
      const apiKey = getPlatformGeminiKey();
      if (!apiKey) return null;
      const ai = createGoogleAiClient(apiKey);
      const activeAcc = snapshot?.accounts.find((a) => a.portId === snapshot.activePortId) ?? snapshot?.accounts[0];
      const ctx = activeAcc
        ? `Active account: ${activeAcc.accountName} | Daily DD: ${activeAcc.dailyDdPct.toFixed(2)}% / ${activeAcc.dailyDdLimitPct}% | Overall DD: ${activeAcc.overallDdPct.toFixed(2)}% / ${activeAcc.overallDdLimitPct}% | Feed: ${activeAcc.provider}`
        : 'No portfolio snapshot synced.';
      const systemInstruction =
        lang === 'th'
          ? 'คุณคือ TallyNX AI Risk Brain ผู้ช่วยด้านวินัยความเสี่ยงและกฎกองทุน Prop Firm แบบ Non-Custodial ตอบกระชับ ชัดเจน เป็นภาษาไทย ห้ามให้สัญญาณซื้อ/ขาย จุดเข้าออก หรือรับรองผลตอบแทนเด็ดขาด'
          : 'You are TallyNX AI Risk Brain, a concise non-custodial prop-firm risk discipline assistant. Never give buy/sell trade signals, entry/exit targets, or profit guarantees.';
      const resp = await ai.models.generateContent({
        model: GEMINI_FLASH_LITE_31,
        contents: `${ctx}\n\nTrader question: ${question}`,
        config: {
          systemInstruction,
          maxOutputTokens: 450,
          temperature: 0.3,
        },
      });
      return resp.text?.trim() || null;
    },
  });

  app.post('/api/mt5/live-bridge/push', async (req, res) => {
    try {
      const ipRate = checkChatRateLimit(`live_bridge_push_ip:${req.ip || req.socket.remoteAddress || 'unknown'}`, Date.now(), 900);
      if (!ipRate.allowed) {
        res.setHeader('Retry-After', String(ipRate.retryAfterSec));
        res.status(429).json({
          ok: false,
          code: 'RATE_LIMITED',
          error: `Live Bridge push rate limit exceeded; retry in ${ipRate.retryAfterSec}s`,
        });
        return;
      }

      const body = req.body || {};
      const headerKey =
        typeof req.headers['x-tallynx-api-key'] === 'string'
          ? req.headers['x-tallynx-api-key'].trim()
          : typeof req.headers['x-tredyn-api-key'] === 'string'
          ? req.headers['x-tredyn-api-key'].trim()
          : typeof body.tallynxApiKey === 'string'
          ? body.tallynxApiKey.trim()
          : typeof body.tredynApiKey === 'string'
          ? body.tredynApiKey.trim()
          : '';

      if (!isValidTredynApiKey(headerKey)) {
        res.status(401).json({
          ok: false,
          error: 'Invalid or missing X-TallyNX-Api-Key (or X-Tredyn-Api-Key) header',
        });
        return;
      }

      const keyHash = hashTredynApiKey(headerKey);
      const keyRate = checkChatRateLimit(`live_bridge_push_key:${keyHash}`, Date.now(), 600);
      if (!keyRate.allowed) {
        res.setHeader('Retry-After', String(keyRate.retryAfterSec));
        res.status(429).json({
          ok: false,
          code: 'RATE_LIMITED',
          error: `Live Bridge push rate limit exceeded for this key; retry in ${keyRate.retryAfterSec}s`,
        });
        return;
      }

      const rawMeta = (body.meta && typeof body.meta === 'object' ? body.meta : {}) as Record<
        string,
        unknown
      >;
      const rawPositions = Array.isArray(body.positions)
        ? body.positions
        : Array.isArray(body.deals)
        ? body.deals
        : [];

      const pushOffset = normalizeMt5TimeOffsetSetting(body.mt5TimeOffset);
      const { positions, skippedCount } = normalizeBridgePositionsToMt5Records(rawPositions, undefined, pushOffset);
      const liveState = normalizeLiveBridgeState(body as Record<string, unknown>, rawMeta);
      const syncedAt = new Date().toISOString();
      const entry: LiveBridgeFeedEntry = {
        syncedAt,
        reason: typeof body.reason === 'string' ? body.reason : 'MT5_EA_PUSH',
        meta: {
          holderName: String(rawMeta.holderName || rawMeta.name || 'TallyNX MT5 Trader'),
          login: String(rawMeta.login || rawMeta.accountLogin || ''),
          broker: String(rawMeta.broker || rawMeta.company || 'MT5 Live Bridge'),
          server: String(rawMeta.server || ''),
          currency: String(rawMeta.currency || 'USD'),
          initialDeposit: Number(rawMeta.initialDeposit ?? rawMeta.balance ?? 0) || 0,
          summaryNetProfit:
            rawMeta.summaryNetProfit !== undefined && rawMeta.summaryNetProfit !== null
              ? Number(rawMeta.summaryNetProfit)
              : null,
        },
        live: liveState,
        positions,
        skippedCount,
      };

      saveLiveBridgeFeed(headerKey, entry);

      // Ingest optional MT5 broker real ticks into bounded per-symbol ring buffers
      const rawTickItems: unknown[] = [];
      if (body.tick && typeof body.tick === 'object') rawTickItems.push(body.tick);
      if (Array.isArray(body.ticks)) rawTickItems.push(...body.ticks.slice(0, 100));
      let receivedTicks = 0;
      for (const rawTick of rawTickItems) {
        const normalized = normalizeMt5LiveTick(rawTick, entry.meta.broker);
        if (normalized) {
          recordMt5Tick(keyHash, normalized);
          receivedTicks++;
        }
      }

      const ownerUid = bridgeKeyOwners.get(keyHash) ?? null;
      telemetryBus.emit('bridge_push', {
        keyHash,
        ownerUid,
        payload: {
          login: entry.meta.login,
          broker: entry.meta.broker,
          initialDeposit: entry.meta.initialDeposit,
          summaryNetProfit: entry.meta.summaryNetProfit,
          receivedPositions: positions.length,
          openPositionsCount: liveState.openPositions.length,
          balance: liveState.balance,
          equity: liveState.equity,
          floatingPnl: liveState.floatingPnl,
          receivedTicks,
          syncedAt,
        },
      });
      if (ownerUid) {
        void telegramAlertsService
          .notifyLiveBridgePush({
            uid: ownerUid,
            login: entry.meta.login,
            broker: entry.meta.broker,
            balanceUsd: liveState.balance,
            equityUsd: liveState.equity,
            floatingPnlUsd: liveState.floatingPnl,
            dailyLossUsedUsd: liveState.dailyLossUsedUsd,
            dailyLossLimitUsd: liveState.dailyLossLimitUsd,
            openPositionsCount: liveState.openPositions.length,
            syncedAtIso: syncedAt,
          })
          .catch(() => null);
      }

      // Persist to remote bridge store when configured so serverless cold starts preserve Live Bridge state
      if (DEFAULT_SOVEREIGN_MT5_BASE_URL) {
        await fetch(`${DEFAULT_SOVEREIGN_MT5_BASE_URL}/live-bridge/push`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-TallyNX-Api-Key': headerKey,
            'X-Tredyn-Api-Key': headerKey,
          },
          body: JSON.stringify({
            tredynApiKey: headerKey,
            meta: entry.meta,
            live: entry.live,
            openPositions: entry.live?.openPositions ?? [],
            positions: entry.positions,
          }),
          signal: AbortSignal.timeout(4000),
        }).catch(() => null);
      }

      res.json({
        ok: true,
        syncedAt,
        receivedPositions: positions.length,
        openPositionsCount: liveState.openPositions.length,
        receivedTicks,
        skippedCount,
      });
    } catch (err: unknown) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Live Bridge push error',
      });
    }
  });

  app.get('/api/mt5/live-bridge/live', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const headerKey =
      typeof req.headers['x-tallynx-api-key'] === 'string'
        ? req.headers['x-tallynx-api-key'].trim()
        : typeof req.headers['x-tredyn-api-key'] === 'string'
          ? req.headers['x-tredyn-api-key'].trim()
          : '';
    if (!isValidTredynApiKey(headerKey)) {
      res.status(401).json({
        ok: false,
        error: 'Invalid or missing X-TallyNX-Api-Key (or X-Tredyn-Api-Key) header',
        code: 'INVALID_TREDYN_API_KEY',
      });
      return;
    }

    if (req.headers.authorization) {
      const caller = await verifyFirebaseBearerToken(req.headers.authorization, false).catch(() => null);
      if (caller) bindBridgeKeyOwner(headerKey, caller.uid);
    }

    const rate = checkChatRateLimit(`live_bridge:${hashTredynApiKey(headerKey)}`, Date.now(), 450);
    if (!rate.allowed) {
      res.status(429).json({
        ok: false,
        error: `Live telemetry rate limit exceeded; retry in ${rate.retryAfterSec}s`,
        code: 'RATE_LIMITED',
      });
      return;
    }

    let feed = getLiveBridgeFeed(headerKey);
    const ageMs = feed ? Date.now() - Date.parse(feed.syncedAt) : Infinity;
    if ((!feed || !Number.isFinite(ageMs) || ageMs >= 2_500) && DEFAULT_SOVEREIGN_MT5_BASE_URL) {
      try {
        const pullResp = await fetch(
          `${DEFAULT_SOVEREIGN_MT5_BASE_URL}/live-bridge/pull?apiKey=${encodeURIComponent(headerKey)}`,
          {
            method: 'GET',
            headers: {
              Accept: 'application/json',
              'X-TallyNX-Api-Key': headerKey,
              'X-Tredyn-Api-Key': headerKey,
            },
            signal: AbortSignal.timeout(4000),
          }
        );
        if (pullResp.ok) {
          const pullData = (await pullResp.json()) as {
            ok?: boolean;
            entry?: {
              syncedAt?: string;
              meta?: Record<string, unknown>;
              live?: Record<string, unknown>;
              openPositions?: unknown[];
              positions?: unknown[];
            };
          };
          if (pullData?.ok && pullData.entry) {
            const rawMeta = pullData.entry.meta || {};
            const rawPositions = Array.isArray(pullData.entry.positions) ? pullData.entry.positions : [];
            const { positions, skippedCount } = normalizeBridgePositionsToMt5Records(rawPositions);
            const pulledFeed: LiveBridgeFeedEntry = {
              syncedAt: String(pullData.entry.syncedAt || new Date().toISOString()),
              reason: 'VPS01_PERSISTENT_STORE',
              meta: {
                holderName: String(rawMeta.holderName || rawMeta.name || 'TallyNX MT5 Trader'),
                login: String(rawMeta.login || ''),
                broker: String(rawMeta.broker || 'MT5 Live Bridge'),
                server: String(rawMeta.server || ''),
                currency: String(rawMeta.currency || 'USD'),
                initialDeposit: Number(rawMeta.initialDeposit ?? 0) || 0,
                summaryNetProfit:
                  rawMeta.summaryNetProfit !== undefined && rawMeta.summaryNetProfit !== null
                    ? Number(rawMeta.summaryNetProfit)
                    : null,
              },
              live: normalizeLiveBridgeState(pullData.entry as Record<string, unknown>, rawMeta),
              positions,
              skippedCount,
            };
            saveLiveBridgeFeed(headerKey, pulledFeed);
            feed = pulledFeed;
          }
        }
      } catch {
        // Return cached local feed if VPS01 pull fails transiently
      }
    }

    if (!feed) {
      res.status(404).json({
        ok: false,
        error: 'Waiting for MT5 Live Bridge heartbeat for this bridge API key',
        code: 'LIVE_BRIDGE_WAITING',
      });
      return;
    }

    const live: LiveBridgeLiveState = feed.live ?? {
      balance: feed.meta.initialDeposit > 0 ? feed.meta.initialDeposit : null,
      equity: feed.meta.initialDeposit > 0 ? feed.meta.initialDeposit : null,
      floatingPnl: 0,
      margin: null,
      freeMargin: null,
      marginLevelPct: null,
      dailyLossUsedUsd: null,
      dailyLossLimitUsd: null,
      openPositions: [],
    };
    res.json({
      ok: true,
      provider: 'LIVE_BRIDGE',
      syncedAt: feed.syncedAt,
      meta: feed.meta,
      live,
      openPositions: live.openPositions,
      positionsCount: feed.positions.length,
    });
  });

  app.get('/api/mt5/scripts/:filename', (req, res) => {
    const allowed = ['TredynLiveBridge.mq5', 'TredynLiveBridge.ex5'];
    const filename = req.params.filename;
    if (!allowed.includes(filename)) {
      res.status(410).send('Only safe outbound TredynLiveBridge (.mq5/.ex5) scripts are distributed.');
      return;
    }
    const filePath = path.join(process.cwd(), 'scripts', filename);
    if (!fs.existsSync(filePath)) {
      res.status(404).send('Script file missing');
      return;
    }
    if (filename.endsWith('.ex5')) {
      const bin = fs.readFileSync(filePath);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Length', String(bin.length));
      res.send(bin);
      return;
    }
    let content = fs.readFileSync(filePath, 'utf8');
    if (filename === 'TredynLiveBridge.mq5') {
      const apiKeyParam = typeof req.query.apiKey === 'string' ? req.query.apiKey.trim() : '';
      const baseUrlParam = typeof req.query.baseUrl === 'string' ? req.query.baseUrl.trim() : '';
      if (isValidTredynApiKey(apiKeyParam)) {
        content = content
          .replace('trd_live_replace_with_your_key', apiKeyParam)
          .replace('YOUR_TREDYN_API_KEY', apiKeyParam);
      }
      if (baseUrlParam && /^https?:\/\/[^\s"']+$/i.test(baseUrlParam)) {
        content = content.replace(/https:\/\/(?:(?:desk|mall)\.tallynx\.com|tredyn-desk\.vercel\.app)(?![\w.:-])/g, () => baseUrlParam.replace(/\/+$/, ''));
      }
    }
    const isPython = filename.endsWith('.py');
    const isMql5 = filename.endsWith('.mq5');
    res.setHeader(
      'Content-Type',
      isPython
        ? 'text/x-python; charset=utf-8'
        : isMql5
        ? 'text/plain; charset=utf-8'
        : 'text/x-shellscript; charset=utf-8'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(content);
  });

  app.post('/api/mt5/test-gateway', (_req, res) => {
    res.status(410).json({
      ok: false,
      error:
        'ปิดช่องทาง Shared VPS Gateway แล้วเพื่อความปลอดภัยตามกฎ Prop Firm (Shared IP) กรุณาใช้ Live Bridge (.ex5), Myfxbook API, FundedNext MCP, ProjectX API หรือไฟล์ .xlsx',
    });
  });

  const fundedNextReconnect = {
    ok: false,
    code: 'reconnect_required',
    status: 'reconnect_required',
    error: 'Reconnect FundedNext through the pilot connection flow.',
  } as const;
  const requireFundedNextReconnect: express.RequestHandler = (_req, res) => {
    res.status(409).json(fundedNextReconnect);
  };
  app.post('/api/mt5/fundednext-oauth/start', requireFundedNextReconnect);
  app.get('/api/mt5/fundednext-oauth/callback', requireFundedNextReconnect);
  app.post('/api/mt5/fundednext-oauth/refresh', requireFundedNextReconnect);
  app.post('/api/mt5/fundednext-live', requireFundedNextReconnect);

  app.post('/api/mt5/sync-readonly', async (req, res) => {
    if (req.body?.provider === 'FUNDEDNEXT_MCP') {
      res.status(409).json(fundedNextReconnect);
      return;
    }
    try {
      const caller = await verifyFirebaseBearerToken(req.headers.authorization);
      const rateKey = `mt5:${caller?.uid || req.ip || 'anon'}`;
      const rate = await checkDistributedRateLimit(rateKey);
      if (!rate.allowed) {
        res.status(429).json({
          error: `ซิงก์ข้อมูล MT5 บ่อยเกินกำหนดชั่วคราว กรุณารอ ${rate.retryAfterSec} วินาที`,
          code: 'RATE_LIMITED',
        });
        return;
      }

      const body = req.body || {};
      const provider =
        body.provider === 'LIVE_BRIDGE'
          ? 'LIVE_BRIDGE'
          : body.provider === 'MYFXBOOK_API'
          ? 'MYFXBOOK_API'
          : body.provider === 'PROJECTX_API'
          ? 'PROJECTX_API'
          : null;
      if (!provider) {
        const isDeprecatedRisky =
          body.provider === 'DIRECT_INVESTOR' ||
          body.provider === 'METAAPI_CLOUD' ||
          body.provider === 'BRIDGE_API';
        res.status(isDeprecatedRisky ? 410 : 400).json({
          error: isDeprecatedRisky
            ? 'ช่องทางล็อกอิน Investor Password / Shared VPS ถูกถอดออกถาวรเพื่อป้องกันความเสี่ยงผิดกฎ Shared IP ของกองทุน กรุณาใช้ Live Bridge (.ex5), Myfxbook API, FundedNext MCP, ProjectX API หรือไฟล์ .xlsx'
            : 'กรุณาเลือกช่องทางซิงก์ที่ปลอดภัย (LIVE_BRIDGE, MYFXBOOK_API, FUNDEDNEXT_MCP หรือ PROJECTX_API)',
        });
        return;
      }

      const lookbackDays = Math.min(365, Math.max(1, Number(body.lookbackDays) || 30));
      const userToken = typeof body.token === 'string' ? body.token.trim() : '';
      const mt5TimeOffset = normalizeMt5TimeOffsetSetting(body.mt5TimeOffset);

      if (provider === 'LIVE_BRIDGE') {
        const tredynApiKey =
          typeof body.tallynxApiKey === 'string' && body.tallynxApiKey.trim()
            ? body.tallynxApiKey.trim()
            : typeof body.tredynApiKey === 'string' && body.tredynApiKey.trim()
            ? body.tredynApiKey.trim()
            : userToken;

        if (!isValidTredynApiKey(tredynApiKey)) {
          res.status(400).json({
            error: 'กรุณาระบุ Live Bridge API key ที่ถูกต้อง (เช่น trd_live_...)',
            code: 'INVALID_TREDYN_API_KEY',
          });
          return;
        }

        if (caller) bindBridgeKeyOwner(tredynApiKey, caller.uid);

        let feed = getLiveBridgeFeed(tredynApiKey);
        if (!feed && DEFAULT_SOVEREIGN_MT5_BASE_URL) {
          try {
            const pullResp = await fetch(
              `${DEFAULT_SOVEREIGN_MT5_BASE_URL}/live-bridge/pull?apiKey=${encodeURIComponent(tredynApiKey)}`,
              {
                method: 'GET',
                headers: {
                  Accept: 'application/json',
                  'X-TallyNX-Api-Key': tredynApiKey,
                  'X-Tredyn-Api-Key': tredynApiKey,
                },
                signal: AbortSignal.timeout(6000),
              }
            );
            if (pullResp.ok) {
              const pullData = (await pullResp.json()) as {
                ok?: boolean;
                entry?: {
                  syncedAt?: string;
                  meta?: Record<string, unknown>;
                  live?: Record<string, unknown>;
                  openPositions?: unknown[];
                  positions?: unknown[];
                };
              };
              if (pullData?.ok && pullData.entry) {
                const rawMeta = pullData.entry.meta || {};
                const rawPositions = Array.isArray(pullData.entry.positions)
                  ? pullData.entry.positions
                  : [];
                const { positions, skippedCount } = normalizeBridgePositionsToMt5Records(
                  rawPositions,
                  undefined,
                  mt5TimeOffset
                );
                feed = {
                  syncedAt: String(pullData.entry.syncedAt || new Date().toISOString()),
                  reason: 'VPS01_PERSISTENT_STORE',
                  meta: {
                    holderName: String(rawMeta.holderName || rawMeta.name || 'TallyNX MT5 Trader'),
                    login: String(rawMeta.login || ''),
                    broker: String(rawMeta.broker || 'MT5 Live Bridge'),
                    server: String(rawMeta.server || ''),
                    currency: String(rawMeta.currency || 'USD'),
                    initialDeposit: Number(rawMeta.initialDeposit ?? 0) || 0,
                    summaryNetProfit:
                      rawMeta.summaryNetProfit !== undefined && rawMeta.summaryNetProfit !== null
                        ? Number(rawMeta.summaryNetProfit)
                        : null,
                  },
                  live: normalizeLiveBridgeState(pullData.entry as Record<string, unknown>, rawMeta),
                  positions,
                  skippedCount,
                };
                saveLiveBridgeFeed(tredynApiKey, feed);
              }
            }
          } catch {
            // Ignore pull error and fall through
          }
        }

        if (!feed) {
          res.status(404).json({
            error:
              'ยังไม่ได้รับสัญญาณข้อมูลจาก MT5 Live Bridge สำหรับ API key นี้ — กรุณาติดตั้ง TredynLiveBridge.ex5 ลงบนกราฟใน MT5 และเปิด Allow WebRequest',
            code: 'LIVE_BRIDGE_WAITING',
          });
          return;
        }

        res.json({
          ok: true,
          provider: 'LIVE_BRIDGE',
          syncedAt: feed.syncedAt,
          meta: feed.meta,
          live: feed.live ?? null,
          positions: reapplyMt5TimezoneToPositions(feed.positions, mt5TimeOffset),
          skippedCount: feed.skippedCount,
        });
        return;
      }

      // =========================================================================
      // MODE: MYFXBOOK_API (Whitelisted CFD Prop Firm Cloud Sync)
      // =========================================================================
      if (provider === 'MYFXBOOK_API') {
        const email = typeof body.email === 'string' ? body.email.trim() : '';
        const password = typeof body.password === 'string' ? body.password.trim() : '';
        const targetAccId = typeof body.externalAccountRef === 'string' ? body.externalAccountRef.trim() : '';
        if (!email || !password) {
          res.status(400).json({ error: 'กรุณาระบุ Email และ Password ของบัญชี Myfxbook เพื่อซิงก์แบบ Whitelisted API' });
          return;
        }
        const loginUrl = `https://www.myfxbook.com/api/login.json?email=${encodeURIComponent(email)}&password=${encodeURIComponent(password)}`;
        const loginResp = await fetch(loginUrl, { signal: AbortSignal.timeout(12000) });
        const loginJson = (await loginResp.json().catch(() => ({}))) as { error?: boolean; message?: string; session?: string };
        if (!loginResp.ok || loginJson.error || !loginJson.session) {
          res.status(401).json({
            error: `Myfxbook Login ไม่สำเร็จ: ${loginJson.message || `HTTP ${loginResp.status}`}`,
          });
          return;
        }
        const session = loginJson.session;
        try {
          const accResp = await fetch(
            `https://www.myfxbook.com/api/get-my-accounts.json?session=${encodeURIComponent(session)}`,
            { signal: AbortSignal.timeout(12000) }
          );
          const accJson = (await accResp.json().catch(() => ({}))) as {
            error?: boolean;
            message?: string;
            accounts?: Array<{ id?: number; name?: string; accountId?: number; balance?: number; profit?: number; server?: { name?: string }; currency?: string; deposits?: number }>;
          };
          const accountsList = Array.isArray(accJson.accounts) ? accJson.accounts : [];
          if (accJson.error || accountsList.length === 0) {
            res.status(404).json({
              error: accJson.message || 'ไม่พบพอร์ตในบัญชี Myfxbook นี้ (ตรวจสอบว่าผูก Investor Password บน Myfxbook แล้ว)',
            });
            return;
          }
          const matchedAcc =
            accountsList.find(
              (a) =>
                targetAccId &&
                (String(a.id) === targetAccId || String(a.accountId) === targetAccId)
            ) || accountsList[0];

          const histResp = await fetch(
            `https://www.myfxbook.com/api/get-history.json?session=${encodeURIComponent(session)}&id=${encodeURIComponent(String(matchedAcc.id))}`,
            { signal: AbortSignal.timeout(12000) }
          );
          const histJson = (await histResp.json().catch(() => ({}))) as {
            error?: boolean;
            history?: Array<Record<string, unknown>>;
          };
          const rawHistory = Array.isArray(histJson.history) ? histJson.history : [];
          const normalizedInput = rawHistory.map((h, idx) => {
            const sizing = h.sizing as { value?: unknown } | undefined;
            return {
              ticket: String(h.id || h.ticket || `myfx_${idx}`),
              symbol: String(h.symbol || 'XAUUSD'),
              dir: String(h.action || '').toUpperCase().includes('SELL') ? 'SELL' : 'BUY',
              openTime: String(h.openTime || ''),
              closeTime: String(h.closeTime || h.openTime || ''),
              volume: Number(sizing?.value ?? h.lots ?? 0) || 0,
              openPrice: Number(h.openPrice || 0),
              closePrice: Number(h.closePrice || 0),
              slPrice: Number(h.sl || 0),
              tpPrice: Number(h.tp || 0),
              commission: Number(h.commission || 0),
              swap: Number(h.interest || 0),
              rawProfit: Number(h.profit || 0),
              comment: 'Myfxbook Read-Only API',
            };
          });
          const { positions, skippedCount } = normalizeBridgePositionsToMt5Records(
            normalizedInput,
            undefined,
            mt5TimeOffset
          );
          const syncedAt = new Date().toISOString();
          const latest = positions.filter((trade) => Number.isFinite(trade.closeTs) && trade.closeTs > 0 && trade.closeTs <= Date.now())
            .sort((a, b) => b.closeTs - a.closeTs)[0];
          const login = String(matchedAcc.accountId || matchedAcc.id || '');
          if (caller && login && latest && histResp.ok && !histJson.error) rememberMallSource(caller.uid, login, {
            reference: login + ':' + latest.ticket, symbol: latest.symbol, capturedAt: new Date(latest.closeTs).toISOString(),
            pnl: latest.netProfit, movement: { open: latest.openPrice, close: latest.closePrice },
            verifiedBadge: { channel: 'MYFXBOOK_API', brokerName: String(matchedAcc.server?.name || 'Myfxbook').slice(0, 80), verifiedAt: syncedAt },
          });
          res.json({
            ok: true,
            provider: 'MYFXBOOK_API',
            syncedAt,
            meta: {
              holderName: matchedAcc.name || 'Myfxbook Trader',
              login,
              broker: matchedAcc.server?.name || 'Myfxbook Verified Feed',
              server: matchedAcc.server?.name || '',
              currency: matchedAcc.currency || 'USD',
              initialDeposit: Number(matchedAcc.deposits || matchedAcc.balance || 0),
              summaryNetProfit: typeof matchedAcc.profit === 'number' ? matchedAcc.profit : null,
            },
            positions,
            skippedCount,
          });
          return;
        } finally {
          await fetch(
            `https://www.myfxbook.com/api/logout.json?session=${encodeURIComponent(session)}`,
            { signal: AbortSignal.timeout(4000) }
          ).catch(() => null);
        }
      }

      // =========================================================================
      // MODE: PROJECTX_API (TopstepX / ProjectX Futures Cloud Sync)
      // =========================================================================
      if (provider === 'PROJECTX_API') {
        const userName = typeof body.email === 'string' ? body.email.trim() : '';
        const apiKey = userToken;
        if (!userName || !apiKey) {
          res.status(400).json({ error: 'กรุณาระบุ Username และ API Key ของ ProjectX / TopstepX' });
          return;
        }
        const pxBase = 'https://api.topstepx.com/api';
        const authResp = await fetch(`${pxBase}/Auth/loginKey`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ userName, apiKey }),
          signal: AbortSignal.timeout(12000),
        });
        const authJson = (await authResp.json().catch(() => ({}))) as { success?: boolean; token?: string; errorMessage?: string };
        if (!authResp.ok || !authJson.token) {
          res.status(401).json({
            error: `ProjectX Auth ไม่สำเร็จ: ${authJson.errorMessage || `HTTP ${authResp.status}`}`,
          });
          return;
        }
        const pxToken = authJson.token;
        const accResp = await fetch(`${pxBase}/Account/search`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${pxToken}`,
          },
          body: JSON.stringify({ onlyActiveAccounts: false }),
          signal: AbortSignal.timeout(12000),
        });
        const accJson = (await accResp.json().catch(() => ({}))) as {
          accounts?: Array<{ id?: number; name?: string; balance?: number }>;
        };
        const accountsList = Array.isArray(accJson.accounts) ? accJson.accounts : [];
        const targetAcc =
          accountsList.find(
            (a) =>
              typeof body.externalAccountRef === 'string' &&
              body.externalAccountRef.trim() &&
              String(a.id) === body.externalAccountRef.trim()
          ) || accountsList[0];

        if (!targetAcc?.id) {
          res.status(404).json({ error: 'ไม่พบพอร์ต Futures ในบัญชี ProjectX / TopstepX นี้' });
          return;
        }
        const endTs = new Date().toISOString();
        const startTs = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000).toISOString();
        const tradeResp = await fetch(`${pxBase}/Trade/search`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${pxToken}`,
          },
          body: JSON.stringify({ accountId: targetAcc.id, startTimestamp: startTs, endTimestamp: endTs }),
          signal: AbortSignal.timeout(12000),
        });
        const tradeJson = (await tradeResp.json().catch(() => ({}))) as { trades?: Array<Record<string, unknown>> };
        const pxTrades = (Array.isArray(tradeJson.trades) ? tradeJson.trades : []).map((t, i) => ({
          ticket: String(t.id || t.orderId || `px_${i}`),
          symbol: String(t.contractId || t.symbol || 'MGC'),
          dir: Number(t.side) === 1 ? 'SELL' : 'BUY',
          openTime: String(t.creationTimestamp || ''),
          closeTime: String(t.creationTimestamp || ''),
          volume: Number(t.size || 1),
          openPrice: Number(t.price || 0),
          closePrice: Number(t.price || 0),
          commission: -Math.abs(Number(t.fees || 0)),
          swap: 0,
          rawProfit: Number(t.profitAndLoss || 0),
          comment: 'ProjectX / TopstepX Cloud API',
        }));
        const { positions, skippedCount } = normalizeBridgePositionsToMt5Records(
          pxTrades,
          undefined,
          mt5TimeOffset
        );
        res.json({
          ok: true,
          provider: 'PROJECTX_API',
          syncedAt: new Date().toISOString(),
          meta: {
            holderName: targetAcc.name || 'ProjectX Futures Trader',
            login: String(targetAcc.id),
            broker: 'ProjectX / TopstepX',
            server: 'TopstepX-Cloud',
            currency: 'USD',
            initialDeposit: Number(targetAcc.balance || 0),
            summaryNetProfit: null,
          },
          positions,
          skippedCount,
        });
        return;
      }

    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(502).json({
        error: `ไม่สามารถซิงก์ข้อมูลจากช่องทางปลอดภัยได้: ${msg}`,
      });
    }
  });

  // =========================================================================
  // DESK-IDEA MARKETPLACE APIs (Strictly Backed by Verified Real MT5 Data)
  // =========================================================================
  async function getMarketplaceListings(): Promise<MarketplaceDeskSetup[]> {
    const localListings = loadMarketplaceStore();
    const vpsListings = DEFAULT_SOVEREIGN_MT5_BASE_URL
      ? await fetch(`${DEFAULT_SOVEREIGN_MT5_BASE_URL}/marketplace/listings`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(4000),
        })
          .then(async (r) => (r.ok ? ((await r.json()) as { listings?: MarketplaceDeskSetup[] }) : null))
          .catch(() => null)
      : null;

    const merged = new Map<string, MarketplaceDeskSetup>();
    localListings.forEach((s) => merged.set(s.id, s));
    if (vpsListings && Array.isArray(vpsListings.listings)) {
      vpsListings.listings.forEach((s) => {
        if (s && s.id && s.proofHash && s.metrics?.tradeCount > 0) {
          merged.set(s.id, s);
        }
      });
    }

    return Array.from(merged.values()).sort((a, b) =>
      String(b.createdAt).localeCompare(String(a.createdAt))
    );
  }

  app.get('/api/marketplace/listings', async (_req, res) => {
    try {
      res.json({ ok: true, listings: await getMarketplaceListings() });
    } catch (err: unknown) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to load marketplace listings',
      });
    }
  });

  app.post('/api/marketplace/publish', async (req, res) => {
    try {
      const caller = await verifyFirebaseBearerToken(req.headers.authorization);
      if (!caller) {
        res.status(401).json({
          ok: false,
          error: 'กรุณาเข้าสู่ระบบบัญชี Google ก่อนลงขาย/เผยแพร่ Setup ใน Marketplace',
        });
        return;
      }

      const body = (req.body || {}) as {
        title?: unknown;
        summary?: unknown;
        priceUsd?: unknown;
        sellerName?: unknown;
        verificationChannel?: unknown;
        brokerName?: unknown;
        brokerServer?: unknown;
        login?: unknown;
        initialDeposit?: unknown;
        mt5Positions?: unknown[];
        blueprint?: Partial<DeskSetupBlueprint>;
      };

      const title = String(body.title || '').trim().slice(0, 90);
      const summary = String(body.summary || '').trim().slice(0, 600);
      if (title.length < 4) {
        res.status(400).json({ ok: false, error: 'กรุณาตั้งชื่อ Setup อย่างน้อย 4 ตัวอักษร' });
        return;
      }

      const rawChannel = typeof body.verificationChannel === 'string' ? body.verificationChannel.trim() : '';
      if (rawChannel === 'DIRECT_INVESTOR' || rawChannel === 'METAAPI_CLOUD' || rawChannel === 'BRIDGE_API') {
        res.status(410).json({
          ok: false,
          code: 'DEPRECATED_CHANNEL',
          error: 'ช่องทางล็อกอิน Investor Password / MetaApi Cloud / Shared VPS ถูกถอดออกถาวรเพื่อป้องกันความเสี่ยงผิดกฎ Shared IP ของกองทุน กรุณาใช้ Live Bridge (.ex5), Myfxbook API, FundedNext MCP, ProjectX API หรือไฟล์ .xlsx',
        });
        return;
      }

      const allowedChannels: Mt5VerificationChannel[] = [
        'LIVE_BRIDGE',
        'MANUAL_XLSX',
        'FUNDEDNEXT_MCP',
        'MYFXBOOK_API',
        'PROJECTX_API',
      ];
      let verificationChannel: Mt5VerificationChannel = allowedChannels.includes(
        rawChannel as Mt5VerificationChannel
      )
        ? (rawChannel as Mt5VerificationChannel)
        : 'MANUAL_XLSX';

      let proofOrigin: 'SERVER_LIVE_BRIDGE' | 'CLIENT_SUBMITTED' = 'CLIENT_SUBMITTED';
      let brokerServer = String(body.brokerServer || '').trim();
      let brokerName = String(body.brokerName || '').trim() || 'MT5 Verified Broker';
      let rawLogin = String(body.login || '').trim();
      let initialDeposit = Math.max(100, Number(body.initialDeposit) || 10000);
      let candidatePositions: unknown[] = Array.isArray(body.mt5Positions) ? body.mt5Positions : [];

      if (verificationChannel === 'LIVE_BRIDGE') {
        const bridgeKey =
          typeof req.headers['x-tallynx-api-key'] === 'string'
            ? req.headers['x-tallynx-api-key'].trim()
            : typeof req.headers['x-tredyn-api-key'] === 'string'
              ? req.headers['x-tredyn-api-key'].trim()
              : '';
        const serverFeed = bridgeKey && isValidTredynApiKey(bridgeKey) ? getLiveBridgeFeed(bridgeKey) : null;
        if (serverFeed && serverFeed.positions.length > 0) {
          proofOrigin = 'SERVER_LIVE_BRIDGE';
          candidatePositions = serverFeed.positions;
          rawLogin = serverFeed.meta.login || rawLogin;
          brokerName = serverFeed.meta.broker || brokerName;
          brokerServer = serverFeed.meta.server || brokerServer;
          if (serverFeed.meta.initialDeposit >= 100) {
            initialDeposit = serverFeed.meta.initialDeposit;
          }
        } else {
          // Do not award LIVE_BRIDGE server-verified status to unverified client-submitted snapshots.
          verificationChannel = 'MANUAL_XLSX';
          proofOrigin = 'CLIENT_SUBMITTED';
        }
      }

      if (!rawLogin || rawLogin.length < 3) {
        res.status(400).json({
          ok: false,
          error: 'ไม่พบเลขพอร์ต MT5 (Account Login) — ระบบอนุญาตเฉพาะพอร์ตที่ซิงก์ MT5 จริงเท่านั้น',
        });
        return;
      }

      const { valid: verifiedPositions } = validateVerifiedMt5Positions(candidatePositions);
      if (verifiedPositions.length === 0) {
        res.status(400).json({
          ok: false,
          error:
            'ไม่พบประวัติออเดอร์ MT5 จริงที่ผ่านการตรวจสอบ (ต้องซิงก์ผ่าน Live Bridge .ex5, Cloud API ทางการ หรือ Report .xlsx ก่อนเผยแพร่)',
        });
        return;
      }

      const metrics = computeVerifiedSetupMetrics(verifiedPositions, initialDeposit);

      const verifiedAt = new Date().toISOString();
      const proofPayload = JSON.stringify({
        sellerUid: caller.uid,
        login: rawLogin,
        brokerServer: brokerServer || brokerName,
        verificationChannel,
        proofOrigin,
        tradeCount: metrics.tradeCount,
        netProfitUsd: metrics.netProfitUsd,
        firstTicket: verifiedPositions[0].ticket,
        lastTicket: verifiedPositions[verifiedPositions.length - 1].ticket,
      });
      const proofHash = crypto.createHash('sha256').update(proofPayload).digest('hex');

      const rawBp = body.blueprint || {};
      const blueprint: DeskSetupBlueprint = {
        directionMode:
          rawBp.directionMode === 'BUY' || rawBp.directionMode === 'SELL' ? rawBp.directionMode : 'BOTH',
        primarySymbol: String(rawBp.primarySymbol || metrics.symbols[0] || 'XAUUSD').toUpperCase(),
        timeframe: String(rawBp.timeframe || 'H1 / M5').slice(0, 24),
        sessionFocus:
          rawBp.sessionFocus === 'ASIA' ||
          rawBp.sessionFocus === 'LONDON' ||
          rawBp.sessionFocus === 'NY'
            ? rawBp.sessionFocus
            : 'ALL',
        riskUsd: Math.max(5, Math.min(5000, Number(rawBp.riskUsd) || 120)),
        slPoints: Math.max(50, Math.min(20000, Number(rawBp.slPoints) || 1000)),
        tp1Points: Math.max(50, Math.min(20000, Number(rawBp.tp1Points) || 400)),
        tp2Points: Math.max(50, Math.min(40000, Number(rawBp.tp2Points) || 800)),
        tp3Points: Math.max(50, Math.min(60000, Number(rawBp.tp3Points) || 1200)),
        checklistNotes: Array.isArray(rawBp.checklistNotes)
          ? rawBp.checklistNotes.map((s) => String(s).trim()).filter(Boolean).slice(0, 12)
          : ['H1 Structure Confirmed', 'M5 Pullback Confirmation', '12-Gate Fail-Closed'],
        executionPlaybook: String(rawBp.executionPlaybook || summary || '').slice(0, 1200),
      };

      const priceUsd = Math.max(0, Math.min(999, +(Number(body.priceUsd) || 0).toFixed(2)));
      const id = `MKT-${Date.now().toString(36).toUpperCase()}-${proofHash.slice(0, 6).toUpperCase()}`;

      const listing: MarketplaceDeskSetup = {
        id,
        title,
        summary: summary || blueprint.executionPlaybook || `${blueprint.primarySymbol} MT5 Verified Setup`,
        priceUsd,
        sellerUid: caller.uid,
        sellerName: String(body.sellerName || caller.displayName?.trim() || `trader_${caller.uid.slice(0, 6)}`).slice(0, 48),
        verificationChannel,
        brokerName,
        brokerServer: brokerServer || brokerName,
        maskedLogin: maskMt5Login(rawLogin),
        proofHash,
        proofOrigin,
        verifiedAt,
        createdAt: verifiedAt,
        buyerCount: 0,
        metrics,
        blueprint,
      };

      saveMarketplaceSetup(listing);

      if (DEFAULT_SOVEREIGN_MT5_BASE_URL) {
        await fetch(`${DEFAULT_SOVEREIGN_MT5_BASE_URL}/marketplace/publish`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ listing }),
          signal: AbortSignal.timeout(4000),
        }).catch(() => null);
      }

      res.json({ ok: true, listing });
    } catch (err: unknown) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to publish setup',
      });
    }
  });

  app.post('/api/marketplace/purchase', async (req, res) => {
    try {
      const caller = await verifyFirebaseBearerToken(req.headers.authorization);
      if (!caller) {
        res.status(401).json({
          ok: false,
          error: 'กรุณาเข้าสู่ระบบบัญชี Google ก่อนปลดล็อก/ซื้อ Setup',
        });
        return;
      }
      const setupId = String(req.body?.setupId || '').trim();
      if (!setupId) {
        res.status(400).json({ ok: false, error: 'Missing setupId' });
        return;
      }

      loadMarketplaceStore();
      let target = marketplaceMemoryStore.get(setupId);
      if (!target) {
        const allListings = await getMarketplaceListings();
        target = allListings.find((item) => item.id === setupId);
      }
      if (!target) {
        res.status(404).json({ ok: false, error: 'Marketplace setup not found.' });
        return;
      }

      // Never unlock paid listings for free when no real billing checkout gateway is configured.
      if (target.priceUsd > 0 && target.sellerUid !== caller.uid) {
        res.status(501).json({
          ok: false,
          error: 'PAYMENT_GATEWAY_REQUIRED',
          message: 'Paid marketplace checkout is not yet active. Free community blueprints ($0) are available now.',
        });
        return;
      }

      target.buyerCount = (target.buyerCount || 0) + 1;
      saveMarketplaceSetup(target);

      if (DEFAULT_SOVEREIGN_MT5_BASE_URL) {
        await fetch(`${DEFAULT_SOVEREIGN_MT5_BASE_URL}/marketplace/purchase`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ setupId, buyerUid: caller.uid }),
          signal: AbortSignal.timeout(3500),
        }).catch(() => null);
      }

      res.json({
        ok: true,
        setupId,
        purchasedAt: new Date().toISOString(),
        buyerCount: target.buyerCount,
      });
    } catch (err: unknown) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Purchase failed',
      });
    }
  });

  app.delete('/api/marketplace/listings/:id', async (req, res) => {
    try {
      const caller = await verifyFirebaseBearerToken(req.headers.authorization);
      if (!caller) {
        res.status(401).json({ ok: false, error: 'Authentication required' });
        return;
      }
      const id = String(req.params.id || '').trim();
      if (!id) {
        res.status(400).json({ ok: false, error: 'Missing listing id' });
        return;
      }

      loadMarketplaceStore();
      const localTarget = marketplaceMemoryStore.get(id);
      if (localTarget && localTarget.sellerUid !== caller.uid) {
        res.status(403).json({ ok: false, error: 'คุณไม่มีสิทธิ์ลบ Setup ของผู้ขายรายอื่น' });
        return;
      }

      if (!localTarget) {
        if (!DEFAULT_SOVEREIGN_MT5_BASE_URL) {
          res.status(404).json({ ok: false, error: 'ไม่พบ Setup ที่ต้องการลบ' });
          return;
        }
        const remoteListings = await getMarketplaceListings();
        const remoteTarget = remoteListings.find((item) => item.id === id);
        if (!remoteTarget) {
          res.status(404).json({ ok: false, error: 'ไม่พบ Setup ที่ต้องการลบ' });
          return;
        }
        if (remoteTarget.sellerUid !== caller.uid) {
          res.status(403).json({ ok: false, error: 'คุณไม่มีสิทธิ์ลบ Setup ของผู้ขายรายอื่น' });
          return;
        }
      }

      if (DEFAULT_SOVEREIGN_MT5_BASE_URL) {
        const delResp = await fetch(`${DEFAULT_SOVEREIGN_MT5_BASE_URL}/marketplace/delete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, sellerUid: caller.uid }),
          signal: AbortSignal.timeout(3000),
        }).catch(() => null);
        if (delResp && (delResp.status === 403 || delResp.status === 404)) {
          res.status(delResp.status).json({
            ok: false,
            error: delResp.status === 403 ? 'คุณไม่มีสิทธิ์ลบ Setup ของผู้ขายรายอื่น' : 'ไม่พบ Setup ที่ต้องการลบ',
          });
          return;
        }
        if (!localTarget && (!delResp || !delResp.ok)) {
          res.status(502).json({ ok: false, error: 'ไม่สามารถยืนยันการลบกับเซิร์ฟเวอร์จัดเก็บข้อมูลได้' });
          return;
        }
      }

      if (localTarget) {
        removeMarketplaceSetup(id);
      }
      res.json({ ok: true, id });
    } catch (err: unknown) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Delete failed',
      });
    }
  });

  type OutgoingPart =
    | { text: string }
    | { inlineData: { mimeType: string; data: string } };

  const ALLOWED_VOICE_NAMES = new Set([
    'Aoede',
    'Kore',
    'Puck',
    'Charon',
    'Fenrir',
    'Leda',
    'Orus',
    'Zephyr',
  ]);

  function sanitizeVoiceName(raw: unknown): string {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    return ALLOWED_VOICE_NAMES.has(clean) ? clean : 'Aoede';
  }

  function extractGroundingSources(response: GenerateContentResponse | undefined): Array<{ title: string; uri: string }> {
    const chunks = response?.candidates?.[0]?.groundingMetadata?.groundingChunks;
    if (!Array.isArray(chunks)) return [];
    const seen = new Set<string>();
    const out: Array<{ title: string; uri: string }> = [];
    for (const chunk of chunks) {
      const web = chunk?.web;
      const uri = typeof web?.uri === 'string' ? web.uri.trim() : '';
      if (!/^https?:\/\//i.test(uri) || seen.has(uri)) continue;
      seen.add(uri);
      out.push({
        title: (typeof web?.title === 'string' && web.title.trim()) ? web.title.trim().slice(0, 120) : uri,
        uri,
      });
      if (out.length >= 6) break;
    }
    return out;
  }

  app.post('/api/chat', async (req, res) => {
    const disconnected = new AbortController();
    const onClose = () => disconnected.abort();
    res.once('close', onClose);
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(55_000)]);
    let isSseStarted = false;
    let usingPersonalKey = false;
    res.set('Cache-Control', 'no-store');
    const emitSse = (event: string, data: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      if (!isSseStarted) {
        isSseStarted = true;
        res.set({
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store, no-transform',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders();
      }
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    try {
      const access = await resolveDeskAiAccess(req, 'text');
      if (!access.ok) {
        res.status(access.status).json({ error: access.error, code: access.code });
        return;
      }
      const { connection } = access;
      usingPersonalKey = connection.provider !== 'platform';

      const rate = await checkDistributedRateLimit(`chat:${access.rateSubject}`, 35);
      if (!rate.allowed) {
        res.set('Retry-After', String(rate.retryAfterSec));
        res.status(429).json({
          error: `ใช้งาน AI โค้ชครบโควตาชั่วคราว (35 ครั้ง / 15 นาที) กรุณารอ ${rate.retryAfterSec} วินาที หรือใช้ปุ่มสรุปแผนจากเครื่อง`,
          code: 'RATE_LIMITED',
        });
        return;
      }

      const {
        message,
        history,
        model,
        deskContext,
        liveChartContext,
        chartImageBase64,
        chartImageMimeType,
        attachments,
        enableWebSearch,
        stream,
      } = asRecord(req.body) ?? {};

      if (!message || typeof message !== 'string' || !message.trim()) {
        res.status(400).json({ error: 'กรุณาพิมพ์ข้อความที่ต้องการถามโค้ชเทรด' });
        return;
      }
      if (message.length > 4000) {
        res.status(400).json({ error: 'ข้อความยาวเกิน 4,000 ตัวอักษร กรุณาย่อคำถามให้กระชับขึ้น' });
        return;
      }

      const safeContext = typeof deskContext === 'string' ? deskContext.slice(0, 6000) : '';
      const safeChartContext = typeof liveChartContext === 'string' ? liveChartContext.slice(0, 4000) : '';

      const binaryParts: Array<{ mimeType: string; data: string }> = [];
      const decodedTextSnippets: string[] = [];
      let hasPdfAttachment = false;
      let hasVisualAttachment = false;

      const attachmentList: unknown[] = Array.isArray(attachments) ? attachments : [];
      if (attachmentList.length) {
        for (const input of attachmentList.slice(0, 3)) {
          const item = asRecord(input);
          if (!item) continue;
          const mime = String(item.mimeType || '').toLowerCase().trim();
          const name = String(item.name || 'attachment').slice(0, 80);
          const rawB64 = String(item.base64 || '');
          const cleanB64 = rawB64.replace(/^data:[^;]+;base64,/, '');
          if (!cleanB64 || cleanB64.length > 3_500_000) continue;

          if (/^image\/(png|jpeg|jpg|webp)$/.test(mime)) {
            hasVisualAttachment = true;
            binaryParts.push({ mimeType: mime === 'image/jpg' ? 'image/jpeg' : mime, data: cleanB64 });
          } else if (mime === 'application/pdf') {
            hasPdfAttachment = true;
            binaryParts.push({ mimeType: 'application/pdf', data: cleanB64 });
          } else if (/^text\/(plain|csv|markdown|json)$|^application\/json$/.test(mime)) {
            const decoded = Buffer.from(cleanB64, 'base64').toString('utf8').slice(0, 6000);
            if (decoded.trim()) {
              decodedTextSnippets.push(`=== ไฟล์แนบ: ${name} (${mime}) ===\n${decoded}`);
            }
          }
        }
      }

      const hasValidChartImage =
        typeof chartImageBase64 === 'string' &&
        chartImageBase64.length > 50 &&
        chartImageBase64.length <= 3_500_000 &&
        /^image\/(png|jpeg|jpg|webp)$/i.test(String(chartImageMimeType || ''));
      if (hasValidChartImage && binaryParts.length < 3) {
        hasVisualAttachment = true;
        const cleanBase64 = String(chartImageBase64).replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
        const normalizedMime = String(chartImageMimeType).toLowerCase() === 'image/jpg' ? 'image/jpeg' : String(chartImageMimeType).toLowerCase();
        binaryParts.push({ mimeType: normalizedMime, data: cleanBase64 });
      }

      const attachedDocsText = decodedTextSnippets.join('\n\n').slice(0, 16000);

      let baseSystemInstruction = safeContext
        ? `${BASE_GHR_SYSTEM_INSTRUCTION}\n\n=== ข้อมูลพอร์ตและโต๊ะเทรดปัจจุบันของผู้ใช้ (Real-Time Desk Context) ===\n${safeContext}`
        : BASE_GHR_SYSTEM_INSTRUCTION;

      if (safeChartContext || hasVisualAttachment || hasPdfAttachment) {
        baseSystemInstruction += `\n\n=== โหมดวิเคราะห์กราฟสดและเอกสารแนบ (Live Market Chart & Document Analysis) ===\nวิเคราะห์โครงสร้างราคา (Market Structure, Trend vs EMA20/50, Momentum RSI, ความผันผวน ATR เทียบกับ SL -1,000 จุดของ GHR, แนวรับ/แนวต้านหลัก และเกณฑ์เช็กลิสต์ 12-Gate) หรือสรุปข้อมูลจากภาพ/PDF/ไฟล์แนบอย่างเป็นกลาง ห้ามฟันธงให้เข้าซื้อ/ขายหรือการันตีกำไร${
          safeChartContext ? `\n\n${safeChartContext}` : ''
        }`;
      }

      const formattedHistory = Array.isArray(history)
        ? history
            .filter((item: unknown): item is { role: 'user' | 'model'; text: string } => {
              if (!item || typeof item !== 'object' || !('role' in item) || !('text' in item)) return false;
              return (item.role === 'user' || item.role === 'model') && typeof item.text === 'string' && item.text.trim() !== '';
            })
            .slice(-20)
            .map((item: { role: 'user' | 'model'; text: string }) => ({
              role: item.role,
              parts: [{ text: item.text.slice(0, 4000) }],
            }))
        : [];

      const userPromptText = attachedDocsText
        ? `${attachedDocsText}\n\nคำถามของผู้ใช้:\n${message.trim()}`
        : message.trim();

      if (connection.provider !== 'platform') {
        if (connection.provider !== 'google' && binaryParts.length > 0) {
          res.status(400).json({ code: 'TEXT_ONLY_PROVIDER', error: 'Use Google Gemini for images and PDFs, or remove the attachment.' });
          return;
        }
        const search = connection.provider === 'google' && Boolean(enableWebSearch);
        const route = { model: connection.model, failoverUsed: false, webSearchUsed: search, router: { routedBy: 'manual' } };
        signal.throwIfAborted();
        const reply = await streamOrGenerateCoachReply(connection, {
          system: baseSystemInstruction + SAFE_HARBOR_REMINDER,
          history: formattedHistory.map(item => ({
            role: item.role === 'model' ? 'assistant' : 'user', content: item.parts[0].text,
          })),
          prompt: userPromptText,
          attachments: binaryParts,
          webSearch: search,
        }, {
          signal,
          ...(stream === true ? { stream: { onText: (delta: string) => {
            if (!isSseStarted) emitSse('route', route);
            emitSse('delta', { text: delta });
          } } } : {}),
        });
        if (res.destroyed) return;
        const payload = { ...route, ...reply, timestamp: new Date().toISOString() };
        if (stream === true) {
          emitSse('done', payload);
          res.end();
        } else {
          res.json(payload);
        }
        return;
      }

      signal.throwIfAborted();
      const routePlan = await planModelRoute({
        prompt: message.trim(),
        hasRichContext: Boolean(safeContext || safeChartContext || attachedDocsText),
        hasVisualOrPdf: hasVisualAttachment || hasPdfAttachment,
        hasPdfAttachment,
        forceWebSearch: Boolean(enableWebSearch),
        preference: connection.model ?? model,
        decisionClient: createDecisionGenAIClient(connection.key),
      });

      signal.throwIfAborted();
      const buildContentsForModel = (candidateModel: (typeof routePlan.candidateModels)[number], suffix: string) => {
        const allowPdf = modelSupportsPdf(candidateModel);
        const filteredBinary = binaryParts.filter((b) => allowPdf || b.mimeType !== 'application/pdf');
        const userParts: OutgoingPart[] = [{ text: userPromptText }];
        for (const bin of filteredBinary) {
          userParts.push({ inlineData: { mimeType: bin.mimeType, data: bin.data } });
        }

        const fullSys = baseSystemInstruction + (suffix || SAFE_HARBOR_REMINDER);
        if (isOpenWeightGemmaModel(candidateModel)) {
          return {
            systemInstruction: undefined as string | undefined,
            contents: [
              {
                role: 'user' as const,
                parts: [{ text: `[System Directives — Strictly Follow]\n${fullSys}` }],
              },
              {
                role: 'model' as const,
                parts: [{ text: 'รับทราบกฎระบบ GHR v3.2 และ Safe Harbor เรียบร้อย พร้อมช่วยวิเคราะห์ข้อมูลพอร์ตครับ' }],
              },
              ...formattedHistory,
              { role: 'user' as const, parts: userParts },
            ],
          };
        }
        return {
          systemInstruction: fullSys,
          contents: [
            ...formattedHistory,
            { role: 'user' as const, parts: userParts },
          ],
        };
      };

      const ai = createGoogleAiClient(connection.key);
      const useWebSearch = Boolean(enableWebSearch || routePlan.needsWebSearch);

      if (stream === true) {
        const suffix = routePlan.asksForTradeSignal ? SAFE_HARBOR_REMINDER : '';
        let completed = false;
        let lastErr: unknown;

        for (let i = 0; i < routePlan.candidateModels.length; i++) {
          const candidateModel = routePlan.candidateModels[i];
          const shouldSearch = useWebSearch && modelSupportsGoogleSearch(candidateModel);
          const { systemInstruction, contents } = buildContentsForModel(candidateModel, suffix);
          let accumulated = '';
          const collectedSources: Array<{ title: string; uri: string }> = [];
          const seenUris = new Set<string>();
          let routeEmitted = false;

          try {
            const responseStream = await ai.models.generateContentStream({
              model: candidateModel,
              contents,
              config: {
                abortSignal: signal,
                ...(systemInstruction ? { systemInstruction } : {}),
                ...(shouldSearch ? { tools: [{ googleSearch: {} }] } : {}),
              },
            });

            for await (const chunk of responseStream) {
              assertCompleteGoogleReply(chunk.candidates?.[0]?.finishReason);
              const deltaText = chunk.text || '';
              if (deltaText && !routeEmitted) {
                routeEmitted = true;
                emitSse('route', {
                  model: candidateModel,
                  failoverUsed: i > 0,
                  webSearchUsed: shouldSearch,
                  router: {
                    decisionModel: routePlan.decisionModel,
                    routedBy: routePlan.routedBy,
                    routeTier: routePlan.routeTier,
                    confidence: routePlan.decisionConfidence,
                    safeHarborTriggered: routePlan.asksForTradeSignal,
                    needsWebSearch: useWebSearch,
                  },
                });
              }
              if (deltaText) {
                accumulated += deltaText;
                if (accumulated.length > 256_000) throw new AiUpstreamError(502);
                emitSse('delta', { text: deltaText });
              }
              for (const src of extractGroundingSources(chunk)) {
                if (!seenUris.has(src.uri)) {
                  seenUris.add(src.uri);
                  collectedSources.push(src);
                }
              }
            }

            if (!accumulated.trim()) throw new AiUpstreamError(502);
            if (collectedSources.length > 0) {
              emitSse('sources', { sources: collectedSources });
            }
            emitSse('done', {
              reply: accumulated,
              model: candidateModel,
              failoverUsed: i > 0,
              sources: collectedSources,
              router: {
                decisionModel: routePlan.decisionModel,
                routedBy: routePlan.routedBy,
                routeTier: routePlan.routeTier,
                confidence: routePlan.decisionConfidence,
                safeHarborTriggered: routePlan.asksForTradeSignal,
                needsWebSearch: useWebSearch,
              },
              timestamp: new Date().toISOString(),
            });
            completed = true;
            break;
          } catch (err) {
            lastErr = err;
            const canRetry =
              !signal.aborted && accumulated.length === 0 &&
              i < routePlan.candidateModels.length - 1 &&
              isRetryableQuotaOrTransientError(err);
            if (!canRetry) {
              throw err;
            }
          }
        }

        if (!completed && lastErr) {
          throw lastErr;
        }
        res.end();
        return;
      }

      let finalSources: Array<{ title: string; uri: string }> = [];
      const orchestrated = await executeWithModelFailover(routePlan, async (candidateModel, suffix) => {
        signal.throwIfAborted();
        const shouldSearch = useWebSearch && modelSupportsGoogleSearch(candidateModel);
        const { systemInstruction, contents } = buildContentsForModel(candidateModel, suffix);
        const response: GenerateContentResponse = await ai.models.generateContent({
          model: candidateModel,
          contents,
          config: {
            abortSignal: signal,
            ...(systemInstruction ? { systemInstruction } : {}),
            ...(shouldSearch ? { tools: [{ googleSearch: {} }] } : {}),
          },
        });
        assertCompleteGoogleReply(response.candidates?.[0]?.finishReason);
        const reply = response.text?.trim();
        if (!reply || reply.length > 256_000) throw new AiUpstreamError(502);
        finalSources = extractGroundingSources(response);
        return reply;
      });

      if (res.destroyed) return;
      res.json({
        reply: orchestrated.reply,
        model: orchestrated.model,
        failoverUsed: orchestrated.failoverUsed,
        sources: finalSources,
        router: {
          decisionModel: orchestrated.route.decisionModel,
          routedBy: orchestrated.route.routedBy,
          routeTier: orchestrated.route.routeTier,
          confidence: orchestrated.route.decisionConfidence,
          safeHarborTriggered: orchestrated.route.asksForTradeSignal,
          needsWebSearch: useWebSearch,
        },
        timestamp: new Date().toISOString(),
      });
    } catch (err: unknown) {
      if (res.destroyed) return;
      const byokRequired = usingPersonalKey && isAiCredentialError(err);
      const quota = aiUpstreamStatus(err) === 429;
      const code = byokRequired ? 'BYOK_REQUIRED' : quota ? 'RATE_LIMITED' : 'AI_PROVIDER_UNAVAILABLE';
      const errorMsg = byokRequired ? BYOK_REQUIRED_MESSAGE : quota
        ? 'The provider limit has been reached. Try again later.' : 'The AI provider could not complete the request.';
      if (isSseStarted && res.headersSent) {
        if (!res.writableEnded) {
          res.write(`event: error\ndata: ${JSON.stringify({ code, error: errorMsg })}\n\n`);
          res.end();
        }
        return;
      }
      res.status(byokRequired ? 403 : quota ? 429 : 502).json({ code, error: errorMsg });
    } finally {
      res.off('close', onClose);
    }
  });

  async function authorizeDeskVoice(req: express.Request, res: express.Response, bucket: 'voice' | 'live') {
    res.set('Cache-Control', 'no-store');
    try {
      const access = await resolveDeskAiAccess(req, 'voice');
      if (!access.ok) {
        res.status(access.status).json({ error: access.error, code: access.code });
        return null;
      }
      const rate = await checkDistributedRateLimit(`${bucket}:${access.rateSubject}`, bucket === 'live' ? 15 : 50);
      if (!rate.allowed) {
        res.set('Retry-After', String(rate.retryAfterSec));
        res.status(429).json({ error: 'The voice request limit has been reached. Try again later.', code: 'RATE_LIMITED' });
        return null;
      }
      return res.destroyed ? null : access.connection;
    } catch {
      if (!res.destroyed) res.status(502).json({ error: 'Voice authorization is temporarily unavailable.', code: 'AI_PROVIDER_UNAVAILABLE' });
      return null;
    }
  }

  function sendVoiceCredentialError(res: express.Response, error: unknown, personal: boolean): boolean {
    if (!personal || !isAiCredentialError(error)) return false;
    res.status(403).json({ error: BYOK_REQUIRED_MESSAGE, code: 'BYOK_REQUIRED' });
    return true;
  }

  function voiceRequestSignal(res: express.Response): AbortSignal {
    const disconnected = new AbortController();
    res.once('close', () => disconnected.abort());
    return AbortSignal.any([disconnected.signal, AbortSignal.timeout(28_000)]);
  }

  app.post('/api/ai/transcribe', async (req, res) => {
    const connection = await authorizeDeskVoice(req, res, 'voice');
    if (!connection) return;
    const signal = voiceRequestSignal(res);
    try {

      const { audioBase64, mimeType } = asRecord(req.body) ?? {};
      const cleanBase64 = typeof audioBase64 === 'string'
        ? audioBase64.replace(/^data:[^;]+;base64,/, '').trim()
        : '';
      if (!cleanBase64 || cleanBase64.length > 4_500_000) {
        res.status(400).json({ error: 'ไฟล์เสียงไม่ถูกต้องหรือมีขนาดใหญ่เกินกำหนด' });
        return;
      }
      const normalizedMime = String(mimeType || 'audio/wav').toLowerCase().split(';')[0].trim();
      const interactionMimeMap: Record<string, 'audio/wav' | 'audio/mp3' | 'audio/aiff' | 'audio/aac' | 'audio/ogg' | 'audio/flac'> = {
        'audio/wav': 'audio/wav',
        'audio/x-wav': 'audio/wav',
        'audio/mp3': 'audio/mp3',
        'audio/mpeg': 'audio/mp3',
        'audio/aiff': 'audio/aiff',
        'audio/aac': 'audio/aac',
        'audio/ogg': 'audio/ogg',
        'audio/flac': 'audio/flac',
      };
      const interactionMime = interactionMimeMap[normalizedMime];
      const ai = createGoogleAiClient(connection.key);

      if (interactionMime) {
        try {
          const interaction = await ai.interactions.create({
            model: GEMINI_35_TRANSCRIBE,
            store: false,
            input: [
              {
                type: 'audio',
                data: cleanBase64,
                mime_type: interactionMime,
              },
            ],
            generation_config: {
              transcription_config: {
                language_codes: ['th-TH', 'en-US'],
                custom_vocabulary: [
                  'TallyNX',
                  'XAUUSD',
                  'GHR',
                  'Trailing Lock',
                  'Consistency',
                  'Drawdown',
                  'MT5',
                  '12-Gate',
                  'FundedNext',
                  'FTMO',
                  'The5ers',
                ],
              },
            },
          }, { signal });
          const transcript = (interaction.output_text || '').trim();
          if (transcript) {
            res.json({ text: transcript, model: GEMINI_35_TRANSCRIBE, failoverUsed: false });
            return;
          }
        } catch (err) {
          if (!isRetryableQuotaOrTransientError(err) && ![400, 404].includes(aiUpstreamStatus(err) ?? 0)) {
            throw err;
          }
        }
      }

      const fallbackCandidates = connection.provider === 'google'
        ? [...new Set([connection.model || GEMINI_4_HYDROGEN, GEMINI_4_HYDROGEN, GEMINI_FLASH_LITE_35])]
        : [GEMINI_FLASH_LITE_35, GEMINI_4_HYDROGEN, GEMINI_FLASH_LITE_31];
      let lastErr: unknown;
      for (const fallbackModel of fallbackCandidates) {
        signal.throwIfAborted();
        try {
          const resp = await ai.models.generateContent({
            model: fallbackModel,
            contents: [
              {
                role: 'user',
                parts: [
                  {
                    text: 'ถอดเสียงพูดภาษาไทย/อังกฤษจากไฟล์เสียงนี้เป็นข้อความที่ถูกต้อง กระชับ โดยส่งกลับเฉพาะข้อความที่ผู้พูดพูดเท่านั้น ห้ามแต่งเติม:',
                  },
                  {
                    inlineData: {
                      mimeType: normalizedMime || 'audio/wav',
                      data: cleanBase64,
                    },
                  },
                ],
              },
            ],
            config: { abortSignal: signal },
          });
          assertCompleteGoogleReply(resp.candidates?.[0]?.finishReason);
          const text = (resp.text || '').trim();
          if (text) {
            res.json({ text, model: fallbackModel, failoverUsed: true });
            return;
          }
        } catch (err) {
          lastErr = err;
          if (!isRetryableQuotaOrTransientError(err) && ![400, 404].includes(aiUpstreamStatus(err) ?? 0)) throw err;
        }
      }
      throw lastErr instanceof Error ? lastErr : new Error('Transcription failed');
    } catch (err: unknown) {
      if (res.destroyed) return;
      if (!sendVoiceCredentialError(res, err, connection.provider === 'google')) {
        res.status(502).json({ error: 'The provider could not transcribe this audio.', code: 'TRANSCRIBE_FAILED' });
      }
    }
  });

  app.post('/api/ai/tts', async (req, res) => {
    const connection = await authorizeDeskVoice(req, res, 'voice');
    if (!connection) return;
    const signal = voiceRequestSignal(res);
    try {
      const { text, voice, lang } = asRecord(req.body) ?? {};
      const cleanText = stripMarkdownForSpeech(typeof text === 'string' ? text : '').slice(0, 1800);
      if (!cleanText) {
        res.status(400).json({ error: 'ไม่มีข้อความสำหรับสังเคราะห์เสียง' });
        return;
      }

      const safeVoice = sanitizeVoiceName(voice);
      const ai = createGoogleAiClient(connection.key);
      const ttsModels = [GEMINI_38_FLASH_LITE_TTS, GEMINI_38_FLASH_TTS];

      for (let i = 0; i < ttsModels.length; i++) {
        signal.throwIfAborted();
        const ttsModel = ttsModels[i];
        try {
          const interaction = await ai.interactions.create({
            model: ttsModel,
            store: false,
            input: cleanText,
            response_modalities: ['audio'],
            generation_config: {
              speech_config: [{ voice: safeVoice, language: lang === 'en' ? 'en' : 'th' }],
            },
          }, { signal });
          const audioData = interaction.output_audio?.data;
          const audioMime = interaction.output_audio?.mime_type || 'audio/wav';
          if (audioData) {
            res.json({
              ok: true,
              audioBase64: audioData,
              mimeType: audioMime,
              model: ttsModel,
              failoverUsed: i > 0,
            });
            return;
          }
        } catch (err) {
          if (sendVoiceCredentialError(res, err, connection.provider === 'google')) return;
          if (!isRetryableQuotaOrTransientError(err) && ![400, 404].includes(aiUpstreamStatus(err) ?? 0)) break;
        }
      }

      res.json({ ok: true, fallbackClientTts: true });
    } catch {
      if (!res.destroyed) res.json({ ok: true, fallbackClientTts: true });
    }
  });

  app.post('/api/ai/live-token', async (req, res) => {
    const connection = await authorizeDeskVoice(req, res, 'live');
    if (!connection) return;
    const signal = voiceRequestSignal(res);
    try {
      const { mode, voice, deskContext, liveChartContext } = asRecord(req.body) ?? {};
      const liveMode = mode === 'thinking' ? 'thinking' : 'standard';
      const targetModel = liveMode === 'thinking' ? GEMINI_38_LIVE_THINKING : GEMINI_38_LIVE;
      const safeVoice = sanitizeVoiceName(voice);

      const safeDesk = typeof deskContext === 'string' ? deskContext.slice(0, 3500) : '';
      const safeChart = typeof liveChartContext === 'string' ? liveChartContext.slice(0, 2000) : '';
      const liveInstruction = `${BASE_GHR_SYSTEM_INSTRUCTION}

=== Live Voice Desk Protocol ===
- ตอบกลับเป็นคำพูดที่กระชับ เป็นธรรมชาติ อ่าน/ฟังเข้าใจง่าย ไม่ต้องอ่านเครื่องหมาย Markdown
- ใช้ตัวเลขจากพอร์ตและกราฟสดล่าสุดเสมอ พร้อมย้ำ Safe Harbor (ไม่ให้สัญญาณซื้อขาย)
${safeDesk ? `\n=== Real-Time Desk Context ===\n${safeDesk}` : ''}
${safeChart ? `\n=== Live Chart Context ===\n${safeChart}` : ''}${SAFE_HARBOR_REMINDER}`;

      const now = Date.now();
      const expireTime = new Date(now + 30 * 60 * 1000).toISOString();
      const newSessionExpireTime = new Date(now + 90 * 1000).toISOString();
      const apiVersion = 'v1beta';
      const tokenClient = createGoogleAiClient(connection.key, apiVersion);

      const candidateLiveModels =
        liveMode === 'thinking' ? [GEMINI_38_LIVE_THINKING, GEMINI_38_LIVE] : [GEMINI_38_LIVE];

      let lastErr: unknown;
      for (const candidateModel of candidateLiveModels) {
        signal.throwIfAborted();
        try {
          const authToken = await tokenClient.authTokens.create({
            config: {
              abortSignal: signal,
              uses: 1,
              expireTime,
              newSessionExpireTime,
              liveConnectConstraints: {
                model: candidateModel,
                config: {
                  responseModalities: [Modality.AUDIO],
                  systemInstruction: { parts: [{ text: liveInstruction }] },
                  speechConfig: {
                    voiceConfig: { prebuiltVoiceConfig: { voiceName: safeVoice } },
                  },
                  inputAudioTranscription: {},
                  outputAudioTranscription: {},
                  contextWindowCompression: { slidingWindow: {} },
                  sessionResumption: {},
                  ...(candidateModel === GEMINI_38_LIVE_THINKING
                    ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                    : {}),
                },
              },
            },
          });
          if (authToken?.name) {
            res.json({
              ok: true,
              token: authToken.name,
              model: candidateModel,
              requestedModel: targetModel,
              apiVersion,
              expiresAt: expireTime,
              newSessionExpiresAt: newSessionExpireTime,
              voice: safeVoice,
              lockedConstraints: true,
            });
            return;
          }
        } catch (err) {
          signal.throwIfAborted();
          if (isAiCredentialError(err)) throw err;
          lastErr = err;
          // Retry with minimal locked constraints if optional live constraint fails validation
          try {
            const minimalToken = await tokenClient.authTokens.create({
              config: {
                abortSignal: signal,
                uses: 1,
                expireTime,
                newSessionExpireTime,
                liveConnectConstraints: {
                  model: candidateModel,
                  config: {
                    responseModalities: [Modality.AUDIO],
                    systemInstruction: { parts: [{ text: liveInstruction }] },
                    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: safeVoice } } },
                    inputAudioTranscription: {},
                    outputAudioTranscription: {},
                  },
                },
              },
            });
            if (minimalToken?.name) {
              res.json({
                ok: true,
                token: minimalToken.name,
                model: candidateModel,
                requestedModel: targetModel,
                apiVersion,
                expiresAt: expireTime,
                newSessionExpiresAt: newSessionExpireTime,
                voice: safeVoice,
                lockedConstraints: true,
              });
              return;
            }
          } catch (innerErr) {
            if (isAiCredentialError(innerErr)) throw innerErr;
            lastErr = innerErr;
          }
        }
      }

      throw lastErr instanceof Error ? lastErr : new Error('Failed to mint ephemeral Live token');
    } catch (err: unknown) {
      if (res.destroyed) return;
      if (!sendVoiceCredentialError(res, err, connection.provider === 'google')) {
        res.status(502).json({ error: 'The provider could not create a temporary Live token.', code: 'LIVE_TOKEN_FAILED' });
      }
    }
  });

  // Cross-Subdomain SSO Handoff & Exchange
  let devEphemeralSsoSecret: string | null = null;
  function getSsoSigningKey(): string | null {
    const configuredSsoSecret = (process.env.TALLYNX_SSO_SECRET || process.env.SSO_SHARED_SECRET || '').trim();
    if (configuredSsoSecret.length >= 16) {
      return configuredSsoSecret;
    }
    const isProdRuntime =
      process.env.NODE_ENV === 'production' ||
      Boolean(process.env.VERCEL || process.env.VERCEL_ENV);
    if (isProdRuntime) {
      return null;
    }
    if (!devEphemeralSsoSecret) {
      devEphemeralSsoSecret = crypto.randomBytes(32).toString('hex');
    }
    return devEphemeralSsoSecret;
  }

  const signSsoPayload = (
    payload: {
      handle: string;
      sub: string;
      email?: string;
      displayName?: string;
      exp: number;
      nonce: string;
    },
    key: string
  ) => {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', key).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  };

  const verifySsoToken = (
    token: string,
    key: string
  ): { handle: string; exp: number; claims: Record<string, unknown> } | null => {
    const parts = String(token || '').trim().split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    const expectedSig = crypto.createHmac('sha256', key).update(encoded).digest('base64url');
    const sigBuf = Buffer.from(sig, 'utf8');
    const expBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Record<
        string,
        unknown
      >;
      const rawExp = Number(parsed.exp);
      if (!Number.isFinite(rawExp)) return null;
      if ('aud' in parsed && parsed.aud !== 'mall.tallynx.com' && parsed.aud !== 'desk.tallynx.com') return null;
      const expMs = rawExp < 1e11 ? rawExp * 1000 : rawExp;
      if (Date.now() > expMs) return null;
      const rawHandle = String(parsed.handle || parsed.sub || '@trader_you').trim();
      return {
        handle: rawHandle.startsWith('@') ? rawHandle : `@${rawHandle}`,
        exp: expMs,
        claims: parsed,
      };
    } catch {
      return null;
    }
  };

  app.post('/api/auth/sso-handoff', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const caller = await verifyFirebaseBearerToken(req.headers.authorization);
    if (!caller) {
      res.status(401).json({ ok: false, error: 'Authentication required for SSO handoff.' });
      return;
    }
    const ssoHmacKey = getSsoSigningKey();
    if (!ssoHmacKey) {
      res.status(503).json({ ok: false, error: 'TALLYNX_SSO_SECRET is not configured on the server.' });
      return;
    }
    const email = caller.email?.trim() || undefined;
    const displayName = caller.displayName?.trim() || undefined;
    const rawBase = (displayName || `trader_${caller.uid.slice(0, 6)}`)
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 32);
    const handle = `@${rawBase || `trader_${caller.uid.slice(0, 6)}`}`;
    const expSec = Math.floor(Date.now() / 1000) + 300;
    const ssoToken = signSsoPayload({
      handle,
      sub: caller.uid,
      ...(email ? { email } : {}),
      ...(displayName ? { displayName } : {}),
      exp: expSec,
      nonce: crypto.randomUUID(),
    }, ssoHmacKey);
    res.json({
      ok: true,
      token: ssoToken,
      ssoToken,
      handle,
      ...(email ? { email } : {}),
      ...(displayName ? { displayName } : {}),
      expiresInSec: 300,
    });
  });

  const handleDeskSsoExchange = (req: express.Request, res: express.Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const ssoHmacKey = getSsoSigningKey();
    if (!ssoHmacKey) {
      res.status(503).json({ ok: false, valid: false, error: 'TALLYNX_SSO_SECRET is not configured on the server.' });
      return;
    }
    const token =
      (typeof req.query.token === 'string' && req.query.token.trim()) ||
      (typeof req.query.ssoToken === 'string' && req.query.ssoToken.trim()) ||
      (typeof req.body?.ssoToken === 'string' && req.body.ssoToken.trim()) ||
      (typeof req.body?.token === 'string' && req.body.token.trim()) ||
      '';
    const verified = verifySsoToken(token, ssoHmacKey);
    if (!verified) {
      res.status(401).json({ ok: false, valid: false, error: 'Invalid or expired TallyNX SSO token' });
      return;
    }
    res.json({
      ok: true,
      valid: true,
      handle: verified.handle,
      expiresAt: verified.exp,
      claims: verified.claims,
    });
  };

  app.get('/api/auth/sso-exchange', handleDeskSsoExchange);
  app.post('/api/auth/sso-exchange', handleDeskSsoExchange);

  app.use('/api', createMallRouter({
    telemetryBus,
    legacyBaseUrl: DEFAULT_SOVEREIGN_MT5_BASE_URL,
    listings: getMarketplaceListings,
    localListings: loadMarketplaceStore,
    verifyUser: verifyFirebaseBearerToken,
    hasActiveBridgeFeed: (bridgeKey) => Boolean(bridgeKey && isValidTredynApiKey(bridgeKey) && getLiveBridgeFeed(bridgeKey)),
    connectedSnapshot: async (uid, channel, accountId) => connectedMallSnapshots.get(mallSourceKey(uid, channel, accountId)),
    bridgeSnapshot: (bridgeKey) => {
      if (!bridgeKey || !isValidTredynApiKey(bridgeKey)) return undefined;
      const feed = getLiveBridgeFeed(bridgeKey);
      const trade = feed?.positions.reduce<(typeof feed.positions)[number] | undefined>((latest, position) =>
        position.closeTs > 0 && (!latest || position.closeTs > latest.closeTs) ? position : latest, undefined);
      if (!feed || !trade || !Number.isFinite(trade.closeTs) || trade.closeTs > Date.now()) return undefined;
      return {
        reference: hashTredynApiKey(bridgeKey) + ':' + trade.ticket,
        symbol: trade.symbol,
        capturedAt: new Date(trade.closeTs).toISOString(),
        pnl: trade.netProfit,
        movement: { open: trade.openPrice, close: trade.closePrice },
        verifiedBadge: { channel: 'LIVE_BRIDGE', brokerName: feed.meta.broker.slice(0, 80), verifiedAt: feed.syncedAt },
      };
    },
  }));

  // Live Telemetry SSE stream (Authenticated & tenant-scoped Bridge Push + Room Updates + Heartbeat)
  app.get('/api/telemetry/stream', async (req, res) => {
    const authHeader =
      req.headers.authorization ||
      (typeof req.query.token === 'string' && req.query.token.trim()
        ? `Bearer ${req.query.token.trim()}`
        : undefined);
    const caller = await verifyFirebaseBearerToken(authHeader, false);
    if (!caller) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(401).json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required for live telemetry stream.' });
      return;
    }

    const subscribedKeyHashes = new Set<string>();
    const rawHashes = typeof req.query.keyHashes === 'string' ? req.query.keyHashes : '';
    for (const part of rawHashes.split(',').slice(0, 16)) {
      const clean = part.trim().toLowerCase();
      if (/^[a-f0-9]{64}$/.test(clean)) {
        const existingOwner = bridgeKeyOwners.get(clean);
        if (!existingOwner || existingOwner === caller.uid) {
          subscribedKeyHashes.add(clean);
        }
      }
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    res.write('retry: 10000\n\n');

    const sendEvent = (eventName: string, data: unknown) => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ event: eventName, payload: data, ts: new Date().toISOString() })}\n\n`);
      }
    };
    sendEvent('account.heartbeat', { stream: 'SSE_LIVE', readOnlyVerified: true });

    const onBridgePush = (evt: unknown) => {
      const record = asRecord(evt);
      const keyHash = typeof record?.keyHash === 'string' ? record.keyHash : '';
      if (!keyHash) return;
      const ownerUid = bridgeKeyOwners.get(keyHash) ?? (typeof record?.ownerUid === 'string' ? record.ownerUid : null);
      // Strictly isolate bridge telemetry to the authenticated owner (never broadcast cross-tenant).
      const allowed = ownerUid ? ownerUid === caller.uid : subscribedKeyHashes.has(keyHash);
      if (!allowed) return;
      sendEvent('bridge.push', record?.payload ?? {});
    };
    const onDeskUpdate = (data: unknown) => sendEvent('desk.room', data);
    const onMallChat = (data: unknown) => sendEvent('mall.chat', data);
    const onMallPresence = (data: unknown) => sendEvent('mall.presence', data);
    telemetryBus.on('bridge_push', onBridgePush);
    telemetryBus.on('desk_room_update', onDeskUpdate);
    telemetryBus.on('mall.chat', onMallChat);
    telemetryBus.on('mall.presence', onMallPresence);

    const timer = setInterval(() => {
      sendEvent('account.heartbeat', { stream: 'SSE_LIVE' });
    }, 15000);
    // Cleanly close before serverless timeout so clients reconnect via retry directive.
    const maxLifetimeMs = process.env.VERCEL || process.env.VERCEL_ENV ? 25_000 : 5 * 60_000;
    const lifetimeTimer = setTimeout(() => {
      if (!res.writableEnded) {
        sendEvent('account.heartbeat', { stream: 'SSE_LIVE', reconnect: true });
        res.end();
      }
    }, maxLifetimeMs);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(timer);
      clearTimeout(lifetimeTimer);
      telemetryBus.off('bridge_push', onBridgePush);
      telemetryBus.off('desk_room_update', onDeskUpdate);
      telemetryBus.off('mall.chat', onMallChat);
      telemetryBus.off('mall.presence', onMallPresence);
    };
    res.on('close', cleanup);
    res.on('finish', cleanup);
  });

  // Real-time Official Prop Firm Rules Probe (Strict Allowlist Only)
  app.get('/api/proprules/live', async (req, res) => {
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const firmId = typeof req.query.firmId === 'string' ? req.query.firmId.trim().toLowerCase() : '';

    const targets = firmId
      ? PROP_FIRM_CATALOG.filter((f) => f.id === firmId)
      : PROP_FIRM_CATALOG;

    if (firmId && targets.length === 0) {
      res.status(404).json({ ok: false, error: 'Unknown prop firm identifier' });
      return;
    }

    const settled = await Promise.allSettled(
      targets.map((firm) => probeSinglePropFirm(firm, forceRefresh))
    );
    const probes: PropFirmLiveProbeResult[] = settled.map((entry, idx) => {
      if (entry.status === 'fulfilled') return entry.value;
      const fallback = targets[idx];
      return {
        id: fallback.id,
        name: fallback.name,
        websiteUrl: fallback.websiteUrl,
        rulesUrl: fallback.rulesUrl,
        probeStatus: 'UNREACHABLE',
        httpStatus: 0,
        latencyMs: 0,
        finalUrl: fallback.rulesUrl,
        pageTitle: null,
        lastModifiedHeader: null,
        checkedAtIso: new Date().toISOString(),
      };
    });

    res.setHeader(
      'Cache-Control',
      forceRefresh ? 'no-store' : 'public, max-age=15, s-maxage=45, stale-while-revalidate=60'
    );
    res.json({
      ok: true,
      checkedAtIso: new Date().toISOString(),
      totalFirms: probes.length,
      probes,
    });
  });

  // Self-Service Account & Server Data Erasure (PDPA / GDPR)
  app.delete('/api/account/erase', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const caller = await verifyFirebaseBearerToken(req.headers.authorization, false);
    if (!caller) {
      res.status(401).json({ ok: false, code: 'AUTH_REQUIRED', error: 'Verified Firebase Bearer token required.' });
      return;
    }

    const telegramPurge = await telegramAlertsService.purgeUserData(caller.uid);
    const ownedKeyHashes: string[] = [];
    for (const [keyHash, ownerUid] of bridgeKeyOwners.entries()) {
      if (ownerUid === caller.uid) {
        ownedKeyHashes.push(keyHash);
        bridgeKeyOwners.delete(keyHash);
      }
    }
    deleteLiveBridgeFeedsByKeyHashes(ownedKeyHashes);

    const mallPrefix = `${caller.uid}:`;
    let mallSnapshotsRemoved = 0;
    for (const key of connectedMallSnapshots.keys()) {
      if (key.startsWith(mallPrefix)) {
        connectedMallSnapshots.delete(key);
        mallSnapshotsRemoved += 1;
      }
    }

    res.json({
      ok: true,
      erasedAt: new Date().toISOString(),
      erased: {
        telegramUnlinked: telegramPurge.unlinked,
        telegramSnapshotCleared: telegramPurge.snapshotCleared,
        bridgeKeysRemoved: ownedKeyHashes.length,
        mallSnapshotsRemoved,
      },
    });
  });

  app.use('/api', createByokRouter({
    resolvePlatformAiPrivilege: resolveCallerPlatformAiPrivilege,
    isPlatformConfigured: () => Boolean(getPlatformGeminiKey()),
    checkDistributedRateLimit,
  }));
  app.use('/api', createRiskSuperviseRouter({ resolveDeskAiAccess, checkDistributedRateLimit }));
  app.use('/api', createComexBridgeRouter({ fetchLiveSpotQuote }));
  app.use('/api', createSiteTrafficRouter({ defaultSite: 'desk' }));
  app.use('/api', telegramAlertsService.router);

  app.all('/api/*', (_req, res) => {
    res.status(404).json({ ok: false, error: 'API route not found' });
  });

  return app;
}

const app = createApp();
export default app;

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(
      express.static(distPath, {
        etag: true,
        lastModified: true,
        setHeaders(res, filePath) {
          res.setHeader('X-Content-Type-Options', 'nosniff');
          const rel = path.relative(distPath, filePath).replace(/\\/g, '/');
          if (/^assets\/[^/]+\.(?:js|css)$/i.test(rel)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else if (/^assets\/(?:desk|aistudio)\//i.test(rel)) {
            res.setHeader('Cache-Control', 'public, max-age=2592000');
          } else if (/^(?:index\.html|sw\.js|registerSW\.js|manifest\.webmanifest)$/i.test(rel)) {
            res.setHeader('Cache-Control', 'no-cache');
          } else {
            res.setHeader('Cache-Control', 'public, max-age=86400');
          }
        },
      })
    );
    const STATIC_NON_SPA_RE = /^\/(?:api(?:\/|$)|assets\/|scripts\/|(?:manifest\.webmanifest|sw\.js|registerSW\.js|workbox-[^/]+\.js|favicon[^/]*|icon\.svg|apple-touch-icon\.png|pwa-[^/]+\.png)$)/i;
    app.get('*', (req, res) => {
      if (STATIC_NON_SPA_RE.test(req.path)) {
        res.status(404).end();
        return;
      }
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`TallyNX Mall Server running on http://localhost:${PORT}`);
  });
}

const isDirectServerRun =
  Boolean(process.argv[1]) &&
  /(^|[\\/])server\.(ts|js|mjs|cjs)$/i.test(process.argv[1]);

if (isDirectServerRun && !process.env.VERCEL && !process.env.VERCEL_ENV) {
  startServer();
}
