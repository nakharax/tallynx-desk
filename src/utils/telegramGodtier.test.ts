import test from 'node:test';
import assert from 'node:assert/strict';
import {
  escapeTelegramHtml,
  formatCooldownCardMessage,
  formatDrawdownHeadroomMessage,
  formatGodtierAlertHtml,
  formatGodtierHelpMessage,
  formatGodtierStatusMessage,
  formatMacroNewsMessage,
  formatMorningBriefingMessage,
  formatPropRulesMessage,
  formatQuickRiskMessage,
  getGodtierCommandKeyboard,
  parseTelegramCommandOrIntent,
  renderAsciiRiskGauge,
  renderAsciiSparkline,
  type TelegramDeskSnapshot,
} from './telegramGodtier.js';

const NOW_MS = Date.UTC(2026, 11, 10, 13, 20);

const SAMPLE_SNAPSHOT: TelegramDeskSnapshot = {
  activePortId: 'port-1',
  lang: 'en',
  privacyMasked: false,
  updatedAtMs: NOW_MS,
  accounts: [
    {
      portId: 'port-1',
      accountName: 'FTMO 100K <Main>',
      accountNumber: '34367018',
      firmId: 'ftmo',
      balanceUsd: 100000,
      equityUsd: 98800,
      floatingPnlUsd: -1200,
      dailyDdPct: 2.0,
      dailyDdLimitPct: 5.0,
      overallDdPct: 3.5,
      overallDdLimitPct: 10.0,
      dailyLossUsedUsd: 2000,
      dailyLossLimitUsd: 5000,
      provider: 'LIVE_BRIDGE',
      connected: true,
      lastSyncAtMs: NOW_MS - 30_000,
      sparklineValues: [100000, 99700, 99400, 99100, 98800],
      activeAlertsCount: 1,
    },
    {
      portId: 'port-2',
      accountName: 'FundedNext 50K',
      accountNumber: '991122',
      firmId: 'fundednext',
      balanceUsd: 50000,
      equityUsd: 50500,
      floatingPnlUsd: 500,
      dailyDdPct: 0,
      dailyDdLimitPct: 5.0,
      overallDdPct: 1.0,
      overallDdLimitPct: 10.0,
      dailyLossUsedUsd: 0,
      dailyLossLimitUsd: 2500,
      provider: 'FUNDEDNEXT_MCP',
      connected: true,
      lastSyncAtMs: NOW_MS - 40 * 60_000, // stale > 15 min
    },
  ],
};

test('renders ASCII risk gauges and Unicode equity sparklines accurately', () => {
  assert.equal(renderAsciiRiskGauge(0), '[░░░░░░░░░░] 0%');
  assert.equal(renderAsciiRiskGauge(60), '[██████░░░░] 60%');
  assert.equal(renderAsciiRiskGauge(150), '[██████████] 100%');
  assert.equal(renderAsciiSparkline([100, 110, 120, 130, 140]), '▁▃▅▆█');
  assert.equal(renderAsciiSparkline([50, 50, 50]), '▄▄▄');
  assert.equal(escapeTelegramHtml('<script>&'), '&lt;script&gt;&amp;');
});

test('formats God-Tier status HUD with HTML escaping, gauges, sparkline, and stale feed honesty', () => {
  const liveMsg = formatGodtierStatusMessage(SAMPLE_SNAPSHOT, { nowMs: NOW_MS });
  assert.ok(liveMsg.includes('FTMO 100K &lt;Main&gt;'));
  assert.ok(liveMsg.includes('[████░░░░░░] 40%'));
  assert.ok(liveMsg.includes('Live Feed (LIVE_BRIDGE)'));
  assert.ok(liveMsg.includes('$100,000.00'));

  const staleMsg = formatGodtierStatusMessage(SAMPLE_SNAPSHOT, { activePortId: 'port-2', nowMs: NOW_MS });
  assert.ok(staleMsg.includes('Stale Feed (40m ago)'));

  const maskedMsg = formatGodtierStatusMessage({ ...SAMPLE_SNAPSHOT, privacyMasked: true }, { nowMs: NOW_MS });
  assert.ok(maskedMsg.includes('[masked]'));
  assert.ok(!maskedMsg.includes('100,000.00'));
});

test('computes conservative decimal.js quickrisk math and formats prop rules, news, briefing, and cooldown', () => {
  const riskMsg = formatQuickRiskMessage({ balanceUsd: 100000, slPoints: 200, headroomPct: 3.0, lang: 'en' });
  assert.ok(riskMsg.includes('1.25 Lots')); // 0.25% -> $250 / 200 = 1.25
  assert.ok(riskMsg.includes('2.50 Lots')); // 0.50% -> $500 / 200 = 2.50
  assert.ok(riskMsg.includes('5.00 Lots')); // 1.00% -> $1000 / 200 = 5.00
  assert.ok(riskMsg.includes('not financial advice'));

  const ftmoRules = formatPropRulesMessage('ftmo', 'en');
  assert.ok(ftmoRules.includes('FTMO'));

  const newsMsg = formatMacroNewsMessage({ firmId: 'ftmo', nowMs: NOW_MS, lang: 'th' });
  assert.ok(newsMsg.includes('CPI'));
  assert.ok(newsMsg.includes('BKK'));

  const briefing = formatMorningBriefingMessage(SAMPLE_SNAPSHOT, { nowMs: NOW_MS, lang: 'en' });
  assert.ok(briefing.includes('PRE-SESSION RISK BRIEFING'));
  assert.ok(briefing.includes('12-GATE'));

  const headroom = formatDrawdownHeadroomMessage(SAMPLE_SNAPSHOT, 'en');
  assert.ok(headroom.includes('DRAWDOWN HEADROOM BREAKDOWN'));

  const cooldown = formatCooldownCardMessage(20, 'th');
  assert.ok(cooldown.includes('cooldown_minutes=20'));

  const helpTh = formatGodtierHelpMessage('th');
  assert.ok(helpTh.includes('/quickrisk'));
});

test('builds multi-account switcher inline keyboard without trade execution buttons', () => {
  const kb = getGodtierCommandKeyboard({ accounts: SAMPLE_SNAPSHOT.accounts, activePortId: 'port-1', lang: 'en' });
  const flat = kb.inline_keyboard.flat();
  assert.ok(flat.some((b) => b.callback_data === 'btn:switch:port-1' && b.text.includes('▸')));
  assert.ok(flat.some((b) => b.callback_data === 'btn:switch:port-2'));
  assert.ok(flat.some((b) => b.url?.includes('cooldown_minutes=15')));
  assert.ok(flat.some((b) => b.text === '⚡ Position Risk Math'));
  assert.ok(!flat.some((b) => b.callback_data?.includes('halt')));
});

test('parses slash commands, @bot suffixes, callback queries, and EN/TH natural language intents', () => {
  assert.deepEqual(parseTelegramCommandOrIntent('/status@tallynxbot'), { kind: 'status', portId: undefined });
  assert.deepEqual(parseTelegramCommandOrIntent('/quickrisk 100000 200 0.5'), {
    kind: 'quickrisk',
    symbol: undefined,
    balance: 100000,
    slPoints: 200,
    riskPct: 0.5,
  });
  assert.deepEqual(parseTelegramCommandOrIntent('', 'btn:switch:port-2'), { kind: 'switch', portId: 'port-2' });
  assert.deepEqual(parseTelegramCommandOrIntent('เช็กพอร์ตของฉันหน่อย'), { kind: 'status' });
  assert.deepEqual(parseTelegramCommandOrIntent('เหลือ drawdown เท่าไหร่'), { kind: 'dd' });
  assert.deepEqual(parseTelegramCommandOrIntent('ข่าววันนี้มีอะไรบ้าง'), { kind: 'news' });
  assert.deepEqual(parseTelegramCommandOrIntent('กฎ ftmo'), { kind: 'rules', firmQuery: 'ftmo' });
  assert.deepEqual(parseTelegramCommandOrIntent('Explain how trailing drawdown works'), {
    kind: 'ai_question',
    text: 'Explain how trailing drawdown works',
  });
});

test('formats God-Tier outbound HTML alert with ASCII risk gauge', () => {
  const html = formatGodtierAlertHtml(
    {
      key: 'dd:warn',
      category: 'DRAWDOWN',
      severity: 'warning',
      titleEn: 'Daily Drawdown Warning (75%)',
      titleTh: 'เตือน DD',
      bodyEn: 'Pause & review rules.',
      bodyTh: 'พักเทรด',
    },
    'en',
    { dailyUsedPct: 75, timestampIso: '2026-12-10T13:20:00.000Z' },
  );
  assert.ok(html.includes('<b>Daily Drawdown Warning (75%)</b>'));
  assert.ok(html.includes('[████████░░] 75%'));
});
