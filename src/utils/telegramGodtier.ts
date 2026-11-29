import Decimal from 'decimal.js';
import type { DeskLanguage } from './deskI18n.js';
import {
  DEFAULT_US_MACRO_SCHEDULE,
  evaluateNewsBlackoutWindow,
  type MacroNewsEvent,
} from './newsGuard.js';
import { PROP_FIRM_CATALOG, findMatchingPropFirm } from './propFirmCatalog.js';
import type { AlertEventCandidate } from './telegramAlerts.js';

export const DEFAULT_DESK_APP_URL = 'https://desk.tallynx.com';
export const STALE_SYNC_AFTER_MS = 15 * 60_000;
const BANGKOK_OFFSET_MS = 7 * 60 * 60_000;

export interface TelegramAccountSnapshot {
  portId: string;
  accountName: string;
  accountNumber?: string;
  brokerName?: string;
  firmId?: string;
  balanceUsd: number;
  equityUsd: number;
  floatingPnlUsd: number;
  dailyDdPct: number;
  dailyDdLimitPct: number;
  overallDdPct: number;
  overallDdLimitPct: number;
  dailyLossUsedUsd: number;
  dailyLossLimitUsd: number;
  provider: 'NONE' | 'LIVE_BRIDGE' | 'FUNDEDNEXT_MCP';
  connected: boolean;
  reconnectRequired?: boolean;
  lastSyncAtMs: number | null;
  sparklineValues?: number[];
  activeAlertsCount?: number;
}

export interface TelegramDeskSnapshot {
  accounts: TelegramAccountSnapshot[];
  activePortId?: string;
  lang?: DeskLanguage;
  privacyMasked?: boolean;
  updatedAtMs: number;
}

export interface TelegramInlineButton {
  text: string;
  callback_data?: string;
  url?: string;
  web_app?: { url: string };
}

export interface TelegramInlineKeyboardMarkup {
  inline_keyboard: TelegramInlineButton[][];
}

export interface TelegramBotCommandSpec {
  command: string;
  description: string;
}

export const TELEGRAM_GODTIER_BOT_COMMANDS: readonly TelegramBotCommandSpec[] = [
  { command: 'status', description: '📊 Live HUD, ASCII Risk Gauge & Sparkline' },
  { command: 'briefing', description: '🌅 Daily Pre-Session Risk & Macro Briefing' },
  { command: 'dd', description: '🛡️ Daily & Overall Drawdown Headroom' },
  { command: 'quickrisk', description: '⚡ Conservative Risk & Lot Math (/quickrisk 100000 200)' },
  { command: 'news', description: '📰 US Macro News Blackout Radar (UTC / BKK)' },
  { command: 'rules', description: '📑 Prop Firm Rules Matrix (/rules ftmo)' },
  { command: 'cooldown', description: '🔒 Start Discipline Cooldown Timer in Desk' },
  { command: 'help', description: '❓ Command Guide & AI Risk Brain' },
];

export type ParsedTelegramIntent =
  | { kind: 'start' }
  | { kind: 'help' }
  | { kind: 'status'; portId?: string }
  | { kind: 'briefing' }
  | { kind: 'dd' }
  | { kind: 'news' }
  | { kind: 'rules'; firmQuery?: string }
  | { kind: 'quickrisk'; balance?: number; slPoints?: number; riskPct?: number; symbol?: string }
  | { kind: 'cooldown'; minutes: number }
  | { kind: 'switch'; portId: string }
  | { kind: 'ai_prompt' }
  | { kind: 'ai_question'; text: string };

export function escapeTelegramHtml(raw: string): string {
  return String(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function renderAsciiRiskGauge(usedPct: number, width: number = 10): string {
  const safeWidth = Math.max(4, Math.min(20, Math.round(width)));
  const clamped = Math.max(0, Math.min(100, Number.isFinite(usedPct) ? usedPct : 0));
  const filled = Math.round((clamped / 100) * safeWidth);
  const empty = Math.max(0, safeWidth - filled);
  return `[${'█'.repeat(filled)}${'░'.repeat(empty)}] ${clamped.toFixed(0)}%`;
}

export function renderAsciiSparkline(values: readonly number[]): string {
  const clean = values.filter((v) => Number.isFinite(v));
  if (clean.length === 0) return '▄▄▄▄▄';
  const ticks = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
  const min = Math.min(...clean);
  const max = Math.max(...clean);
  const diff = max - min;
  if (diff <= 0) return ticks[3].repeat(clean.length);
  return clean
    .map((v) => {
      const idx = Math.max(0, Math.min(ticks.length - 1, Math.round(((v - min) / diff) * (ticks.length - 1))));
      return ticks[idx];
    })
    .join('');
}

export function humaniseAgeMs(ageMs: number, lang: DeskLanguage = 'en'): string {
  const safeMs = Math.max(0, ageMs);
  const sec = Math.floor(safeMs / 1000);
  if (sec < 60) return lang === 'th' ? `${sec} วินาที` : `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return lang === 'th' ? `${min} นาที` : `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return lang === 'th' ? `${hr} ชม.` : `${hr}h`;
  const days = Math.floor(hr / 24);
  return lang === 'th' ? `${days} วัน` : `${days}d`;
}

function fmtUsd(value: number, privacyMasked: boolean): string {
  if (privacyMasked) return '[masked]';
  const dec = new Decimal(Number.isFinite(value) ? value : 0);
  const abs = dec.abs().toFixed(2);
  const withCommas = abs.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return dec.isNegative() ? `-$${withCommas}` : `$${withCommas}`;
}

function fmtSignedUsd(value: number, privacyMasked: boolean): string {
  if (privacyMasked) return '[masked]';
  const dec = new Decimal(Number.isFinite(value) ? value : 0);
  const abs = dec.abs().toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return dec.isNegative() ? `-$${abs}` : `+$${abs}`;
}

function formatUtcAndBkk(timestampMs: number): string {
  const utc = new Date(timestampMs);
  const bkk = new Date(timestampMs + BANGKOK_OFFSET_MS);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (n: number) => String(n).padStart(2, '0');
  const utcStr = `${months[utc.getUTCMonth()]} ${pad(utc.getUTCDate())}, ${pad(utc.getUTCHours())}:${pad(utc.getUTCMinutes())} UTC`;
  const bkkStr = `${pad(bkk.getUTCHours())}:${pad(bkk.getUTCMinutes())} BKK`;
  return `${utcStr} / ${bkkStr}`;
}

export function getGodtierCommandKeyboard(options: {
  accounts?: readonly TelegramAccountSnapshot[];
  activePortId?: string;
  lang?: DeskLanguage;
  deskUrl?: string;
  includeWebApp?: boolean;
} = {}): TelegramInlineKeyboardMarkup {
  const lang = options.lang ?? 'en';
  const deskUrl = (options.deskUrl || DEFAULT_DESK_APP_URL).replace(/\/+$/, '');
  const accounts = options.accounts ?? [];
  const rows: TelegramInlineButton[][] = [];

  if (accounts.length > 1) {
    const switcherRow: TelegramInlineButton[] = accounts.slice(0, 4).map((acc) => {
      const isActive = acc.portId === (options.activePortId ?? accounts[0]?.portId);
      const shortLabel = (acc.accountNumber ? `#${acc.accountNumber}` : acc.accountName).slice(0, 14);
      return {
        text: isActive ? `▸ ${shortLabel} ◂` : shortLabel,
        callback_data: `btn:switch:${acc.portId.slice(0, 40)}`,
      };
    });
    rows.push(switcherRow);
  }

  const openDeskBtn: TelegramInlineButton = options.includeWebApp
    ? { text: lang === 'th' ? '📱 เปิด TallyNX Desk' : '📱 Open TallyNX Desk', web_app: { url: deskUrl } }
    : { text: lang === 'th' ? '📱 เปิด TallyNX Desk' : '📱 Open TallyNX Desk', url: deskUrl };

  rows.push([
    openDeskBtn,
    { text: lang === 'th' ? '🔒 พักเทรด 15 นาที' : '🔒 15m Cooldown', url: `${deskUrl}/?cooldown_minutes=15` },
  ]);
  rows.push([
    { text: lang === 'th' ? '📊 สถานะสด HUD' : '📊 Live Status HUD', callback_data: 'btn:status' },
    { text: lang === 'th' ? '🌅 สรุปเช้า Briefing' : '🌅 Daily Briefing', callback_data: 'btn:briefing' },
  ]);
  rows.push([
    { text: lang === 'th' ? '🛡️ พื้นที่ DD' : '🛡️ DD Headroom', callback_data: 'btn:dd' },
    { text: lang === 'th' ? '⚡ คำนวณความเสี่ยง' : '⚡ Position Risk Math', callback_data: 'btn:calc_lot:XAUUSD' },
  ]);
  rows.push([
    { text: lang === 'th' ? '📰 ข่าวแดง Blackout' : '📰 News Blackout', callback_data: 'btn:news' },
    { text: lang === 'th' ? '📑 กฎกองทุน' : '📑 Prop Rules', callback_data: 'btn:rules' },
  ]);
  rows.push([
    { text: lang === 'th' ? '🧠 ถาม AI Risk Brain' : '🧠 Ask Risk AI', callback_data: 'btn:ai_prompt' },
    { text: lang === 'th' ? '❓ คู่มือคำสั่ง' : '❓ Command Guide', callback_data: 'btn:help' },
  ]);

  return { inline_keyboard: rows };
}

function selectTargetAccount(
  snapshot: TelegramDeskSnapshot | null | undefined,
  preferredPortId?: string,
): TelegramAccountSnapshot | null {
  if (!snapshot || snapshot.accounts.length === 0) return null;
  const targetId = preferredPortId ?? snapshot.activePortId;
  if (targetId) {
    const found = snapshot.accounts.find((a) => a.portId === targetId || a.accountNumber === targetId);
    if (found) return found;
  }
  return snapshot.accounts[0] ?? null;
}

export function formatGodtierStatusMessage(
  snapshot: TelegramDeskSnapshot | null | undefined,
  options: { activePortId?: string; lang?: DeskLanguage; nowMs?: number; deskUrl?: string } = {},
): string {
  const lang = options.lang ?? snapshot?.lang ?? 'en';
  const nowMs = options.nowMs ?? Date.now();
  const deskUrl = (options.deskUrl || DEFAULT_DESK_APP_URL).replace(/\/+$/, '');
  const privacyMasked = Boolean(snapshot?.privacyMasked);
  const acc = selectTargetAccount(snapshot, options.activePortId);

  if (!acc || !snapshot) {
    return lang === 'th'
      ? `🏛️ <b>TALLYNX GOD-TIER RISK HUD</b>\n\n⚠️ <i>ยังไม่มีข้อมูลพอร์ตซิงก์จาก Desk</i>\n\nเปิด <a href="${escapeTelegramHtml(deskUrl)}">TallyNX Desk → ตั้งค่า → การแจ้งเตือน</a> แล้วกด <b>ซิงก์ HUD ไปยัง Telegram</b> เพื่อดู Balance, Equity, ASCII Risk Gauge และ Sparkline สด`
      : `🏛️ <b>TALLYNX GOD-TIER RISK HUD</b>\n\n⚠️ <i>No portfolio telemetry snapshot synced yet.</i>\n\nOpen <a href="${escapeTelegramHtml(deskUrl)}">TallyNX Desk → Settings → Alerts</a> to sync your read-only portfolio HUD, ASCII Risk Gauge, and Equity Sparkline.`;
  }

  const dailyLim = Math.max(0.1, acc.dailyDdLimitPct || 5);
  const overallLim = Math.max(0.1, acc.overallDdLimitPct || 10);
  const dailyDd = Math.max(0, acc.dailyDdPct || 0);
  const overallDd = Math.max(0, acc.overallDdPct || 0);
  const dailyUsedRatio = Math.min(100, (dailyDd / dailyLim) * 100);
  const overallUsedRatio = Math.min(100, (overallDd / overallLim) * 100);
  const dailyHeadroom = Math.max(0, dailyLim - dailyDd);
  const overallHeadroom = Math.max(0, overallLim - overallDd);
  const maxUsedPct = Math.max(dailyUsedRatio, overallUsedRatio);
  const riskGauge = renderAsciiRiskGauge(maxUsedPct);

  const floatPct = acc.balanceUsd > 0 ? (acc.floatingPnlUsd / acc.balanceUsd) * 100 : 0;
  const trendBadge = acc.floatingPnlUsd >= 0 ? '🟢 📈' : '🔴 📉';
  const sparkSource =
    acc.sparklineValues && acc.sparklineValues.length >= 2
      ? acc.sparklineValues
      : [
          acc.balanceUsd,
          acc.balanceUsd + acc.floatingPnlUsd * 0.25,
          acc.balanceUsd + acc.floatingPnlUsd * 0.5,
          acc.balanceUsd + acc.floatingPnlUsd * 0.75,
          acc.equityUsd,
        ];
  const sparkline = renderAsciiSparkline(sparkSource);

  // Freshness honesty: never show stale or never-synced accounts as green live telemetry.
  let feedStatusLine: string;
  if (acc.provider === 'NONE') {
    feedStatusLine =
      lang === 'th'
        ? '🟡 <b>โหมดซิงก์:</b> Manual / Statement (ไม่อัตโนมัติ)'
        : '🟡 <b>Feed Mode:</b> Manual / Statement Snapshot';
  } else if (acc.reconnectRequired || !acc.connected) {
    feedStatusLine =
      lang === 'th'
        ? `🔴 <b>สถานะฟีด (${acc.provider}):</b> ขาดการเชื่อมต่อ — กรุณาตรวจ MT5/Bridge`
        : `🔴 <b>Feed (${acc.provider}):</b> Disconnected — Reconnect required`;
  } else if (acc.lastSyncAtMs === null) {
    feedStatusLine =
      lang === 'th'
        ? `⚠️ <b>สถานะฟีด (${acc.provider}):</b> ยังไม่เคยได้รับ Heartbeat`
        : `⚠️ <b>Feed (${acc.provider}):</b> Never checked in (awaiting heartbeat)`;
  } else {
    const ageMs = Math.max(0, nowMs - acc.lastSyncAtMs);
    if (ageMs > STALE_SYNC_AFTER_MS) {
      feedStatusLine =
        lang === 'th'
          ? `⚠️ <b>สัญญาณค้าง (${humaniseAgeMs(ageMs, 'th')} ที่แล้ว):</b> ตัวเลขด้านล่างไม่ใช่ข้อมูลสด`
          : `⚠️ <b>Stale Feed (${humaniseAgeMs(ageMs, 'en')} ago):</b> Figures below are from last check-in, not live`;
    } else {
      feedStatusLine =
        lang === 'th'
          ? `🟢 <b>ฟีดสด (${acc.provider}):</b> อัปเดต ${humaniseAgeMs(ageMs, 'th')} ที่แล้ว`
          : `🟢 <b>Live Feed (${acc.provider}):</b> Checked in ${humaniseAgeMs(ageMs, 'en')} ago`;
    }
  }

  const riskBadge =
    maxUsedPct >= 90
      ? lang === 'th' ? '🚨 วิกฤต (CRITICAL)' : '🚨 CRITICAL'
      : maxUsedPct >= 70
        ? lang === 'th' ? '⚠️ เฝ้าระวัง (CAUTION)' : '⚠️ CAUTION'
        : lang === 'th' ? '🟢 ปกติ (NOMINAL)' : '🟢 NOMINAL';

  const accountIdx = Math.max(0, snapshot.accounts.findIndex((a) => a.portId === acc.portId)) + 1;
  const multiNote =
    snapshot.accounts.length > 1
      ? lang === 'th'
        ? `🔄 <i>พอร์ตที่ ${accountIdx} จาก ${snapshot.accounts.length} — กดปุ่มด้านล่างเพื่อสลับพอร์ต</i>\n`
        : `🔄 <i>Viewing account ${accountIdx} of ${snapshot.accounts.length} — tap buttons below to switch</i>\n`
      : '';

  const accountLabel = escapeTelegramHtml(acc.accountName);
  const accNumTag = acc.accountNumber ? ` (<code>#${escapeTelegramHtml(acc.accountNumber)}</code>)` : '';
  const alertCount = acc.activeAlertsCount ?? 0;

  return [
    lang === 'th'
      ? '🏛️ <b>TALLYNX GOD-TIER RISK HUD — สถานะสด</b>'
      : '🏛️ <b>TALLYNX GOD-TIER RISK HUD — LIVE TELEMETRY</b>',
    '',
    `${multiNote}<b>${lang === 'th' ? 'พอร์ต' : 'Account'}:</b> ${accountLabel}${accNumTag}`,
    `<b>${lang === 'th' ? 'ระดับความเสี่ยง' : 'Risk Posture'}:</b> ${riskBadge}${alertCount > 0 ? ` · 🔔 ${alertCount} ${lang === 'th' ? 'เตือนวินัย' : 'guardrail(s)'}` : ''}`,
    feedStatusLine,
    `<b>Balance / Equity:</b> <b>${fmtUsd(acc.balanceUsd, privacyMasked)}</b> / <b>${fmtUsd(acc.equityUsd, privacyMasked)}</b>`,
    `${trendBadge} <b>${lang === 'th' ? 'แนวโน้ม Equity' : 'Equity Trend'}:</b> <code>${sparkline}</code> (${fmtSignedUsd(acc.floatingPnlUsd, privacyMasked)} / ${floatPct >= 0 ? '+' : ''}${floatPct.toFixed(2)}%)`,
    `🛡️ <b>${lang === 'th' ? 'การใช้เพดานความเสี่ยง' : 'Risk Utilization'}:</b> <code>${riskGauge}</code>`,
    '',
    `• <b>Daily DD:</b> <code>${renderAsciiRiskGauge(dailyUsedRatio, 8)}</code> (${dailyHeadroom.toFixed(2)}% ${lang === 'th' ? 'คงเหลือจาก' : 'left of'} ${dailyLim.toFixed(1)}%)`,
    `• <b>Overall DD:</b> <code>${renderAsciiRiskGauge(overallUsedRatio, 8)}</code> (${overallHeadroom.toFixed(2)}% ${lang === 'th' ? 'คงเหลือจาก' : 'left of'} ${overallLim.toFixed(1)}%)`,
    '',
    lang === 'th'
      ? '<i>TallyNX Desk · ซอฟต์แวร์เฝ้าระวังความเสี่ยง Non-Custodial (อ่านอย่างเดียว ไม่ส่งคำสั่งเทรด)</i>'
      : '<i>TallyNX Desk · Non-Custodial Read-Only Risk Monitor (Zero Trade Execution)</i>',
  ].join('\n');
}

export function formatDrawdownHeadroomMessage(
  snapshot: TelegramDeskSnapshot | null | undefined,
  langOverride?: DeskLanguage,
): string {
  const lang = langOverride ?? snapshot?.lang ?? 'en';
  const privacyMasked = Boolean(snapshot?.privacyMasked);
  if (!snapshot || snapshot.accounts.length === 0) {
    return lang === 'th'
      ? '🛡️ <b>TALLYNX DRAWDOWN HEADROOM</b>\n\n⚠️ <i>ยังไม่มีข้อมูลพอร์ตที่ซิงก์ไว้</i> เปิด TallyNX Desk แล้วซิงก์ข้อมูลก่อนครับ'
      : '🛡️ <b>TALLYNX DRAWDOWN HEADROOM</b>\n\n⚠️ <i>No synced portfolio snapshot yet.</i> Open TallyNX Desk to sync your account headroom.';
  }

  const lines = [
    lang === 'th'
      ? '🛡️ <b>TALLYNX — สรุปพื้นที่ Drawdown คงเหลือ</b>\n'
      : '🛡️ <b>TALLYNX — DRAWDOWN HEADROOM BREAKDOWN</b>\n',
  ];

  for (const acc of snapshot.accounts.slice(0, 5)) {
    const dailyLim = Math.max(0.1, acc.dailyDdLimitPct || 5);
    const overallLim = Math.max(0.1, acc.overallDdLimitPct || 10);
    const dailyUsedRatio = Math.min(100, ((acc.dailyDdPct || 0) / dailyLim) * 100);
    const overallUsedRatio = Math.min(100, ((acc.overallDdPct || 0) / overallLim) * 100);
    const dailyLeftPct = Math.max(0, dailyLim - (acc.dailyDdPct || 0));
    const overallLeftPct = Math.max(0, overallLim - (acc.overallDdPct || 0));
    const dailyLeftUsd = Math.max(0, (acc.dailyLossLimitUsd || 0) - (acc.dailyLossUsedUsd || 0));
    const gauge = renderAsciiRiskGauge(Math.max(dailyUsedRatio, overallUsedRatio));

    lines.push(
      `<b>${escapeTelegramHtml(acc.accountName)}</b>${acc.accountNumber ? ` (<code>#${escapeTelegramHtml(acc.accountNumber)}</code>)` : ''}\n` +
        `<code>${gauge}</code>\n` +
        `• Daily: <b>${dailyLeftPct.toFixed(2)}%</b> ${lang === 'th' ? 'เหลือ' : 'left'} (${fmtUsd(dailyLeftUsd, privacyMasked)} ${lang === 'th' ? 'จากงบ' : 'of'} ${fmtUsd(acc.dailyLossLimitUsd, privacyMasked)})\n` +
        `• Overall: <b>${overallLeftPct.toFixed(2)}%</b> ${lang === 'th' ? 'เหลือ' : 'left'} (${(acc.overallDdPct || 0).toFixed(2)}% / ${overallLim.toFixed(1)}%)\n`,
    );
  }

  lines.push(
    lang === 'th'
      ? '<i>ใช้ /quickrisk &lt;ยอดเงิน&gt; &lt;SL_points&gt; เพื่อคำนวณความเสี่ยงเชิงคณิตศาสตร์</i>'
      : '<i>Tip: run /quickrisk &lt;balance&gt; &lt;sl_points&gt; for conservative position-sizing math.</i>',
  );
  return lines.join('\n');
}

/**
 * Pure decimal.js conservative risk-sizing math (educational / risk discipline calculator only).
 * Assumes 1 standard lot = $1.00 per point (e.g. XAUUSD / 100 oz where 200 pts = $2.00/oz = $200/lot).
 */
export function formatQuickRiskMessage(params: {
  balanceUsd: number;
  slPoints: number;
  riskPct?: number;
  symbol?: string;
  headroomPct?: number;
  lang?: DeskLanguage;
}): string {
  const lang = params.lang ?? 'en';
  const symbol = escapeTelegramHtml((params.symbol || 'XAUUSD').toUpperCase().slice(0, 12));
  const balance = new Decimal(Math.max(100, Math.min(10_000_000, params.balanceUsd)));
  const slPts = new Decimal(Math.max(10, Math.min(50_000, params.slPoints)));

  const computeScenario = (pct: number) => {
    const riskUsd = balance.mul(pct).div(100);
    const lots = Decimal.max(new Decimal('0.01'), riskUsd.div(slPts).toDecimalPlaces(2, Decimal.ROUND_DOWN));
    return { pct, riskUsd: riskUsd.toFixed(2), lots: lots.toFixed(2) };
  };

  const strict = computeScenario(0.25);
  const standard = computeScenario(0.5);
  const custom = params.riskPct && params.riskPct > 0 && params.riskPct <= 5 ? computeScenario(params.riskPct) : computeScenario(1.0);

  const headroomLine =
    typeof params.headroomPct === 'number' && Number.isFinite(params.headroomPct)
      ? (() => {
          const safeCapUsd = balance.mul(Math.max(0, params.headroomPct)).div(100).mul('0.90');
          const ceilingLots = Decimal.max(new Decimal('0.00'), safeCapUsd.div(slPts).toDecimalPlaces(2, Decimal.ROUND_DOWN));
          return lang === 'th'
            ? `\n🛡️ <b>เพดานปลอดภัยตาม Headroom (${params.headroomPct.toFixed(2)}% × 90% buffer):</b> ≤ <code>${ceilingLots.toFixed(2)} Lots</code> ($${safeCapUsd.toFixed(2)})`
            : `\n🛡️ <b>Headroom Safety Ceiling (${params.headroomPct.toFixed(2)}% × 90% buffer):</b> ≤ <code>${ceilingLots.toFixed(2)} Lots</code> ($${safeCapUsd.toFixed(2)})`;
        })()
      : '';

  return [
    lang === 'th'
      ? `⚡ <b>TALLYNX — เครื่องคำนวณความเสี่ยงเชิงคณิตศาสตร์ (${symbol})</b>`
      : `⚡ <b>TALLYNX — CONSERVATIVE RISK MATH (${symbol})</b>`,
    '',
    `<b>${lang === 'th' ? 'เงินทุนอ้างอิง' : 'Reference Capital'}:</b> $${balance.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')} | <b>Stop-Loss:</b> ${slPts.toFixed(0)} pts`,
    '',
    `• <b>0.25% (${lang === 'th' ? 'Prop Buffer เข้มงวด' : 'Strict Prop Buffer'}):</b> <code>${strict.lots} Lots</code> ($${strict.riskUsd} max loss)`,
    `• <b>0.50% (${lang === 'th' ? 'มาตรฐานสายกองทุน' : 'Conservative Prop'}):</b> <code>${standard.lots} Lots</code> ($${standard.riskUsd} max loss)`,
    `• <b>${custom.pct.toFixed(2)}% (${lang === 'th' ? 'เพดานต่อไอเดีย' : 'Reference Cap'}):</b> <code>${custom.lots} Lots</code> ($${custom.riskUsd} max loss)${headroomLine}`,
    '',
    lang === 'th'
      ? '<i>สูตรคณิตศาสตร์เพื่อควบคุมความเสี่ยงเท่านั้น (สมมติ $1/point/lot) — ไม่ใช่คำแนะนำการลงทุนหรือสัญญาณซื้อขาย</i>'
      : '<i>Educational risk-sizing math only ($1/point/lot reference) — not financial advice or a trade signal.</i>',
  ].join('\n');
}

export function formatMacroNewsMessage(options: {
  firmId?: string;
  lang?: DeskLanguage;
  nowMs?: number;
  schedule?: readonly MacroNewsEvent[];
} = {}): string {
  const lang = options.lang ?? 'en';
  const nowMs = options.nowMs ?? Date.now();
  const schedule = options.schedule ?? DEFAULT_US_MACRO_SCHEDULE;
  const reading = evaluateNewsBlackoutWindow(nowMs, options.firmId, schedule);

  const statusHeader =
    reading.status === 'BLACKOUT'
      ? lang === 'th'
        ? '🚨 <b>NEWS BLACKOUT: กำลังอยู่ในช่วงห้าม/เฝ้าระวังข่าวแดง</b>'
        : '🚨 <b>RED-FOLDER NEWS BLACKOUT: ACTIVE</b>'
      : reading.status === 'APPROACHING'
        ? lang === 'th'
          ? '⚠️ <b>ข่าวแดงใกล้ประกาศ (APPROACHING)</b>'
          : '⚠️ <b>HIGH-IMPACT NEWS APPROACHING</b>'
        : lang === 'th'
          ? '🟢 <b>ECONOMIC RADAR — ยังไม่เข้าช่วง Blackout</b>'
          : '🟢 <b>ECONOMIC RADAR — CLEAR</b>';

  const upcoming = schedule
    .filter((ev) => ev.timestampMs >= nowMs - 30 * 60_000)
    .slice(0, 4);

  const lines = [
    `📅 ${statusHeader}`,
    '',
    reading.eventName
      ? `<b>${lang === 'th' ? 'ข่าวถัดไป' : 'Next Catalyst'}:</b> ${escapeTelegramHtml(lang === 'th' ? (reading.eventNameTh ?? reading.eventName) : reading.eventName)}` +
        (reading.minutesUntil !== null
          ? ` (${reading.minutesUntil <= 0 ? (lang === 'th' ? 'กำลังประกาศ' : 'in progress') : `${Math.ceil(reading.minutesUntil)}m`})`
          : '')
      : '',
    `<i>${escapeTelegramHtml(lang === 'th' ? reading.ruleSummaryTh : reading.ruleSummaryEn)}</i>`,
    '',
    `<b>${lang === 'th' ? 'ปฏิทินข่าวแดงสหรัฐฯ ถัดไป (DST-Aware):' : 'Upcoming US Macro Catalysts (DST-Aware):'}</b>`,
  ].filter(Boolean);

  if (upcoming.length === 0) {
    lines.push(
      lang === 'th'
        ? '• 🟢 <i>ยังไม่พบข่าว CPI/FOMC ในช่วงถัดไป (ระบบติดตาม NFP &amp; Jobless Claims อัตโนมัติทุกสัปดาห์)</i>'
        : '• 🟢 <i>No dated CPI/FOMC events remaining in window (recurring NFP &amp; Jobless Claims tracked automatically).</i>',
    );
  } else {
    for (const ev of upcoming) {
      const name = escapeTelegramHtml(lang === 'th' ? (ev.nameTh ?? ev.name) : ev.name);
      lines.push(`• 🔴 <b>${name}</b>\n  ⏰ <code>${formatUtcAndBkk(ev.timestampMs)}</code>`);
    }
  }

  lines.push(
    '',
    lang === 'th'
      ? '<i>TallyNX Desk · ระบบช่วยเฝ้าระวังความเสี่ยงช่วงข่าว ไม่สามารถควบคุมสเปรดหรือ slippage ของโบรกเกอร์</i>'
      : '<i>TallyNX Desk · News risk monitor only; always verify your firm’s official rulebook.</i>',
  );
  return lines.join('\n');
}

export function formatPropRulesMessage(firmQuery?: string, lang: DeskLanguage = 'en'): string {
  const matched = firmQuery ? findMatchingPropFirm(firmQuery) : undefined;
  if (matched) {
    return [
      `📑 <b>${escapeTelegramHtml(matched.name)} — ${lang === 'th' ? 'สรุปกฎกองทุน' : 'PROP RULE MATRIX'}</b>`,
      '',
      `• <b>Daily Loss:</b> ${escapeTelegramHtml(matched.dailyLossLimitText)}`,
      `• <b>Max Drawdown:</b> ${escapeTelegramHtml(matched.maxDrawdownText)}`,
      `• <b>Consistency:</b> ${escapeTelegramHtml(matched.consistencyRuleText)}`,
      `• <b>News Trading:</b> ${escapeTelegramHtml(matched.newsTradingText)}`,
      `• <b>VPS Policy:</b> ${escapeTelegramHtml(matched.vpsPolicySummary)}`,
      '',
      `⚠️ <i>${escapeTelegramHtml(matched.redMustReadWarning)}</i>`,
      `👉 <a href="${escapeTelegramHtml(matched.rulesUrl)}">${lang === 'th' ? 'อ่านกฎทางการ' : 'Official Rulebook'}</a>`,
    ].join('\n');
  }

  const topFirms = PROP_FIRM_CATALOG.slice(0, 5);
  const rows = topFirms.map(
    (f) => `• <b>${escapeTelegramHtml(f.shortName)}</b> — Daily: ${escapeTelegramHtml(f.dailyLossLimitText)} | Max: ${escapeTelegramHtml(f.maxDrawdownText)}`,
  );
  return [
    lang === 'th'
      ? '📑 <b>TALLYNX — ตารางกฎกองทุน (Prop Firm Matrix)</b>'
      : '📑 <b>TALLYNX — PROP FIRM RULE MATRIX</b>',
    '',
    ...rows,
    '',
    lang === 'th'
      ? '💡 พิมพ์ <code>/rules ftmo</code> หรือ <code>/rules fundednext</code> เพื่อดูรายละเอียดเฉพาะกองทุน'
      : '💡 Type <code>/rules ftmo</code> or <code>/rules fundednext</code> for a specific firm breakdown.',
  ].join('\n');
}

export function formatMorningBriefingMessage(
  snapshot: TelegramDeskSnapshot | null | undefined,
  options: { lang?: DeskLanguage; nowMs?: number; deskUrl?: string } = {},
): string {
  const lang = options.lang ?? snapshot?.lang ?? 'en';
  const nowMs = options.nowMs ?? Date.now();
  const deskUrl = (options.deskUrl || DEFAULT_DESK_APP_URL).replace(/\/+$/, '');
  const privacyMasked = Boolean(snapshot?.privacyMasked);
  const acc = selectTargetAccount(snapshot);
  const newsReading = evaluateNewsBlackoutWindow(nowMs, acc?.firmId, DEFAULT_US_MACRO_SCHEDULE);

  const dateHeader = new Date(nowMs).toUTCString().slice(0, 16);
  const lines = [
    lang === 'th'
      ? '🌅 <b>TALLYNX — สรุปความเสี่ยงก่อนเปิดเซสชัน (MORNING BRIEFING)</b>'
      : '🌅 <b>TALLYNX — DAILY PRE-SESSION RISK BRIEFING</b>',
    `📅 <i>${escapeTelegramHtml(dateHeader)} · Non-Custodial Risk Desk</i>`,
    '',
    `📊 <b>${lang === 'th' ? 'ความพร้อมพอร์ต' : 'PORTFOLIO READINESS'}:</b>`,
  ];

  if (!acc) {
    lines.push(
      lang === 'th'
        ? '• <i>ยังไม่ได้ซิงก์พอร์ตจาก TallyNX Desk — เปิด Desk เพื่อซิงก์ HUD</i>'
        : '• <i>No portfolio snapshot synced yet — open TallyNX Desk to sync your HUD.</i>',
    );
  } else {
    const dailyLim = Math.max(0.1, acc.dailyDdLimitPct || 5);
    const dailyUsedRatio = Math.min(100, ((acc.dailyDdPct || 0) / dailyLim) * 100);
    lines.push(
      `• <b>${escapeTelegramHtml(acc.accountName)}</b>: ${fmtUsd(acc.balanceUsd, privacyMasked)} / Eq ${fmtUsd(acc.equityUsd, privacyMasked)}`,
      `• <b>Daily Risk Gauge:</b> <code>${renderAsciiRiskGauge(dailyUsedRatio)}</code>`,
    );
  }

  lines.push(
    '',
    `📰 <b>${lang === 'th' ? 'เรดาร์ข่าวแดงวันนี้' : 'MACRO NEWS RADAR'}:</b>`,
    newsReading.eventName
      ? `• <b>${escapeTelegramHtml(lang === 'th' ? (newsReading.eventNameTh ?? newsReading.eventName) : newsReading.eventName)}</b> — ${newsReading.status}` +
        (newsReading.eventAtMs ? ` (<code>${formatUtcAndBkk(newsReading.eventAtMs)}</code>)` : '')
      : lang === 'th'
        ? '• 🟢 ไม่มีข่าวแดงใกล้เข้ามาในรอบนี้'
        : '• 🟢 No imminent red-folder catalyst detected.',
    '',
    `✅ <b>${lang === 'th' ? 'เช็กลิสต์วินัยก่อนกดออเดอร์' : 'PRE-TRADE 12-GATE CHECKLIST'}:</b>`,
    lang === 'th'
      ? '• ตรวจ Daily Loss Headroom และกำหนด SL ชัดเจนก่อนเปิดไม้\n• หลีกเลี่ยงช่วง News Blackout ตามกฎกองทุน\n• ตั้ง Cooldown ทันทีหากขาดทุนติดกัน 2 ไม้'
      : '• Confirm Daily Loss Headroom and fixed Stop-Loss before entry\n• Respect prop-firm news blackout windows\n• Trigger a 15m Discipline Cooldown after 2 consecutive losses',
    '',
    `👉 <a href="${escapeTelegramHtml(deskUrl)}">${lang === 'th' ? 'เปิด TallyNX Desk' : 'Open TallyNX Desk'}</a>`,
  );

  return lines.join('\n');
}

export function formatCooldownCardMessage(minutes: number, lang: DeskLanguage = 'en', deskUrl: string = DEFAULT_DESK_APP_URL): string {
  const safeMin = Math.max(5, Math.min(240, Math.round(minutes || 15)));
  const cleanUrl = deskUrl.replace(/\/+$/, '');
  const link = `${cleanUrl}/?cooldown_minutes=${safeMin}`;
  return lang === 'th'
    ? `🔒 <b>TALLYNX — โหมดพักวินัยการเทรด (${safeMin} นาที)</b>\n\nหยุดพักจากกราฟชั่วคราวเพื่อป้องกัน Revenge Trading และรักษาเพดาน Daily Drawdown\n\n👉 <a href="${escapeTelegramHtml(link)}">กดเพื่อเริ่มนับถอยหลัง ${safeMin} นาทีใน TallyNX Desk</a>\n\n<i>TallyNX Desk เป็นระบบ Non-Custodial — ไม่ปิดหรือส่งคำสั่งเทรดแทนคุณ</i>`
    : `🔒 <b>TALLYNX — DISCIPLINE COOLDOWN (${safeMin} MIN)</b>\n\nStep away from charts to prevent revenge trading and protect your daily drawdown buffer.\n\n👉 <a href="${escapeTelegramHtml(link)}">Activate ${safeMin}m Cooldown Timer in TallyNX Desk</a>\n\n<i>Non-custodial discipline tool — TallyNX never executes or closes broker orders automatically.</i>`;
}

export function formatGodtierHelpMessage(lang: DeskLanguage = 'en'): string {
  if (lang === 'th') {
    return [
      '🤖 <b>TALLYNX GOD-TIER TELEGRAM ASSISTANT</b>',
      '',
      '<b>คำสั่งและภาษาธรรมชาติที่รองรับ:</b>',
      '📊 <b>/status</b> (หรือพิมพ์ <i>"เช็กพอร์ต"</i>) — ดู Live HUD, ASCII Risk Gauge และ Sparkline',
      '🌅 <b>/briefing</b> (หรือ <i>"สรุปเช้า"</i>) — สรุปความเสี่ยงก่อนเปิดเซสชัน + ข่าวแดง',
      '🛡️ <b>/dd</b> (หรือ <i>"เหลือ drawdown เท่าไหร่"</i>) — เช็กพื้นที่ Daily &amp; Overall DD คงเหลือ',
      '⚡ <b>/quickrisk 100000 200</b> — คำนวณความเสี่ยงและ Lot เชิงคณิตศาสตร์ (0.25% / 0.5% / 1%)',
      '📰 <b>/news</b> (หรือ <i>"ข่าววันนี้"</i>) — เรดาร์ข่าวแดง US Macro (UTC + เวลาไทย)',
      '📑 <b>/rules ftmo</b> (หรือ <i>"กฎกองทุน"</i>) — สรุปกฎ Prop Firm ยอดนิยม',
      '🔒 <b>/cooldown 15</b> — เปิดลิงก์ล็อกพักเทรด 15 นาทีใน Desk',
      '❓ <b>/help</b> — แสดงคู่มือคำสั่งนี้',
      '',
      '🧠 <b>ถามคำถามความเสี่ยงได้ทันที:</b> เช่น <i>"อธิบายกฎข่าว FTMO"</i> หรือ <i>"วิธีคุม Drawdown 4%"</i>',
      '<i>(ซอฟต์แวร์วินัยความเสี่ยง Non-Custodial — ไม่ให้สัญญาณซื้อขาย)</i>',
    ].join('\n');
  }

  return [
    '🤖 <b>TALLYNX GOD-TIER TELEGRAM ASSISTANT</b>',
    '',
    '<b>Available Commands &amp; Natural Language Intents:</b>',
    '📊 <b>/status</b> (or <i>"check portfolio"</i>) — Live HUD, ASCII Risk Gauge &amp; Sparkline',
    '🌅 <b>/briefing</b> — Pre-session Daily Risk Briefing &amp; Macro Catalysts',
    '🛡️ <b>/dd</b> (or <i>"drawdown headroom"</i>) — Daily &amp; Overall DD buffer breakdown',
    '⚡ <b>/quickrisk 100000 200</b> — Conservative 0.25% / 0.5% / 1% risk-sizing math',
    '📰 <b>/news</b> (or <i>"red folder news"</i>) — DST-aware US Macro News Blackout Radar',
    '📑 <b>/rules ftmo</b> — Prop firm challenge rulebook summary',
    '🔒 <b>/cooldown 15</b> — Launch a 15-minute Discipline Cooldown in TallyNX Desk',
    '❓ <b>/help</b> — Display this guide',
    '',
    '🧠 <b>AI Risk Brain:</b> Ask any risk or prop-rule question in English or Thai.',
    '<i>(Non-custodial risk discipline software — zero buy/sell trade signals)</i>',
  ].join('\n');
}

export function formatGodtierAlertHtml(
  candidate: AlertEventCandidate,
  lang: DeskLanguage,
  options: { dailyUsedPct?: number; timestampIso?: string } = {},
): string {
  const badge =
    candidate.severity === 'critical'
      ? '🚨'
      : candidate.severity === 'warning'
        ? '⚠️'
        : 'ℹ️';
  const title = escapeTelegramHtml(lang === 'th' ? candidate.titleTh : candidate.titleEn);
  const body = escapeTelegramHtml(lang === 'th' ? candidate.bodyTh : candidate.bodyEn);
  const gaugeLine =
    typeof options.dailyUsedPct === 'number' && Number.isFinite(options.dailyUsedPct)
      ? `\n🛡️ <b>${lang === 'th' ? 'Daily Risk Gauge' : 'Daily Risk Gauge'}:</b> <code>${renderAsciiRiskGauge(options.dailyUsedPct)}</code>`
      : '';
  const ts = (options.timestampIso ?? new Date().toISOString()).slice(0, 16).replace('T', ' ');
  const footer =
    lang === 'th'
      ? `<i>TallyNX Desk · Non-Custodial Risk Monitor · ${ts} UTC</i>`
      : `<i>TallyNX Desk · Non-Custodial Risk Monitor · ${ts} UTC</i>`;
  return `${badge} <b>${title}</b>\n\n${body}${gaugeLine}\n\n${footer}`;
}

export function parseTelegramCommandOrIntent(rawText: string, callbackData?: string): ParsedTelegramIntent {
  if (callbackData) {
    const cb = callbackData.trim();
    if (cb === 'btn:status') return { kind: 'status' };
    if (cb === 'btn:briefing') return { kind: 'briefing' };
    if (cb === 'btn:dd') return { kind: 'dd' };
    if (cb === 'btn:news') return { kind: 'news' };
    if (cb === 'btn:rules') return { kind: 'rules' };
    if (cb === 'btn:help') return { kind: 'help' };
    if (cb === 'btn:ai_prompt') return { kind: 'ai_prompt' };
    if (cb === 'btn:cooldown') return { kind: 'cooldown', minutes: 15 };
    if (cb.startsWith('btn:switch:')) {
      return { kind: 'switch', portId: cb.slice('btn:switch:'.length).trim() };
    }
    if (cb.startsWith('btn:calc_lot:')) {
      const symbol = cb.slice('btn:calc_lot:'.length).trim() || 'XAUUSD';
      return { kind: 'quickrisk', symbol };
    }
  }

  const text = rawText.trim();
  if (!text) return { kind: 'help' };

  const tokens = text.split(/\s+/);
  // Strip optional @botusername suffix from slash commands (e.g. /status@mybot -> /status)
  const firstRaw = tokens[0] ?? '';
  const cmd = firstRaw.startsWith('/') ? firstRaw.split('@')[0]!.toLowerCase() : '';

  if (cmd === '/start') return { kind: 'start' };
  if (cmd === '/help') return { kind: 'help' };
  if (cmd === '/status') return { kind: 'status', portId: tokens[1] };
  if (cmd === '/briefing') return { kind: 'briefing' };
  if (cmd === '/dd' || cmd === '/headroom') return { kind: 'dd' };
  if (cmd === '/news') return { kind: 'news' };
  if (cmd === '/rules') return { kind: 'rules', firmQuery: tokens.slice(1).join(' ').trim() || undefined };
  if (cmd === '/cooldown') {
    const mins = Number(tokens[1]);
    return { kind: 'cooldown', minutes: Number.isFinite(mins) && mins > 0 ? mins : 15 };
  }
  if (cmd === '/quickrisk' || cmd === '/risk' || cmd === '/lot') {
    const args = tokens.slice(1);
    const maybeSymbol = args[0] && /^[A-Za-z]{3,10}$/.test(args[0]) ? args[0].toUpperCase() : undefined;
    const nums = (maybeSymbol ? args.slice(1) : args).map((n) => Number(n.replace(/[,$%]/g, ''))).filter(Number.isFinite);
    return {
      kind: 'quickrisk',
      symbol: maybeSymbol,
      balance: nums[0],
      slPoints: nums[1],
      riskPct: nums[2],
    };
  }

  // Multilingual Natural Language Intents (EN + TH)
  const lower = text.toLowerCase();
  if (/(เช็กพอร์ต|เช็คพอร์ต|ดูพอร์ต|สถานะพอร์ต|check portfolio|my status|live hud)/i.test(lower)) {
    return { kind: 'status' };
  }
  if (/(สรุปเช้า|morning briefing|daily briefing|pre-session)/i.test(lower)) {
    return { kind: 'briefing' };
  }
  if (/(เหลือ\s*drawdown|พื้นที่\s*dd|headroom|drawdown buffer|เหลือ\s*dd)/i.test(lower)) {
    return { kind: 'dd' };
  }
  if (/(ข่าววันนี้|ข่าวแดง|news blackout|red-folder|fomc|cpi|nfp\s+today|ปฏิทินข่าว)/i.test(lower)) {
    return { kind: 'news' };
  }
  if (/(กฎกองทุน|กฎ\s*prop|prop\s*rules|rule matrix|กฎ\s*(ftmo|fundednext|alpha|the5ers|fundingpips))/i.test(lower)) {
    const firmMatch = lower.match(/(ftmo|fundednext|alpha\s*capital|the5ers|fundingpips|topstep|apex)/i);
    return { kind: 'rules', firmQuery: firmMatch?.[1] };
  }
  if (/(พักเทรด|cooldown|ล็อกพัก)/i.test(lower)) {
    const minsMatch = lower.match(/(\d{1,3})/);
    return { kind: 'cooldown', minutes: minsMatch ? Number(minsMatch[1]) : 15 };
  }

  return { kind: 'ai_question', text };
}
