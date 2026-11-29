import React, { useMemo, useState } from 'react';
import {
  Activity,
  BarChart3,
  Flame,
  FlaskConical,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sliders,
} from 'lucide-react';
import type { TradeRecord } from '../types/ghr';
import { deskText, type DeskLanguage } from '../utils/deskI18n';
import {
  computeQuantStressScenarios,
  extractJournalQuantEdge,
  formatQuantDossierTelegramHtml,
  runQuantMonteCarlo,
  runRiskSweepMatrix,
  type MonteCarloFanPoint,
} from '../utils/quantLabEngine';
import { buildTelegramRequestHeaders, type TelegramAlertConfig } from '../utils/telegramAlerts';
import { getGodtierCommandKeyboard } from '../utils/telegramGodtier';

interface QuantLabPanelProps {
  lang: DeskLanguage;
  accountName: string;
  activePort: string;
  journal: readonly TradeRecord[];
  equityUsd: number;
  dailyLossLimitUsd: number;
  dailyLossUsedUsd: number;
  privacyMasked: boolean;
  telegramConfig: TelegramAlertConfig;
  onOpenAlertsSettings: () => void;
}

const FAN_W = 620;
const FAN_H = 220;
const PAD_L = 58;
const PAD_R = 16;
const PAD_T = 16;
const PAD_B = 26;

function MonteCarloFanChart({
  curves,
  targetEquityUsd,
  overallFloorUsd,
  initialEquityUsd,
  privacyMasked,
  lang,
}: {
  curves: readonly MonteCarloFanPoint[];
  targetEquityUsd: number;
  overallFloorUsd: number;
  initialEquityUsd: number;
  privacyMasked: boolean;
  lang: DeskLanguage;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const t = (en: string, th: string) => deskText(lang, en, th);

  if (curves.length < 2) return null;

  const allY = [
    ...curves.flatMap((c) => [c.p10, c.p90]),
    targetEquityUsd,
    overallFloorUsd,
    initialEquityUsd,
  ];
  const minY = Math.min(...allY);
  const maxY = Math.max(...allY);
  const padY = (maxY - minY) * 0.08 || initialEquityUsd * 0.02;
  const loY = Math.max(0, minY - padY);
  const hiY = maxY + padY;

  const innerW = FAN_W - PAD_L - PAD_R;
  const innerH = FAN_H - PAD_T - PAD_B;
  const xOf = (idx: number) => PAD_L + (idx / Math.max(1, curves.length - 1)) * innerW;
  const yOf = (val: number) => PAD_T + ((hiY - val) / Math.max(1, hiY - loY)) * innerH;

  const areaPath = (topKey: 'p90' | 'p75', botKey: 'p10' | 'p25') => {
    const upper = curves.map((c, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(c[topKey]).toFixed(1)}`).join(' ');
    const lower = [...curves]
      .reverse()
      .map((c, revI) => {
        const i = curves.length - 1 - revI;
        return `L${xOf(i).toFixed(1)},${yOf(c[botKey]).toFixed(1)}`;
      })
      .join(' ');
    return `${upper} ${lower} Z`;
  };

  const linePath = (key: 'p50' | 'p90' | 'p10') =>
    curves.map((c, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(c[key]).toFixed(1)}`).join(' ');

  const fmtEq = (val: number) => {
    if (privacyMasked) {
      const pct = initialEquityUsd > 0 ? ((val - initialEquityUsd) / initialEquityUsd) * 100 : 0;
      return `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
    }
    return `$${Math.round(val).toLocaleString(lang)}`;
  };

  const activePoint = curves[hoverIdx ?? curves.length - 1]!;
  const yTicks = [0, 0.25, 0.5, 0.75, 1];

  return (
    <div className="ql-fan-wrap">
      <div className="ql-fan-head mono">
        <span>
          {t('Trade', 'ไม้ที่')} <strong>#{activePoint.step}</strong>
        </span>
        <span className="ql-fan-chip" data-tone="up">P90: {fmtEq(activePoint.p90)}</span>
        <span className="ql-fan-chip" data-tone="mid">P50 ({t('Median', 'มัธยฐาน')}): {fmtEq(activePoint.p50)}</span>
        <span className="ql-fan-chip" data-tone="down">P10: {fmtEq(activePoint.p10)}</span>
      </div>

      <svg
        className="ql-fan-svg"
        viewBox={`0 0 ${FAN_W} ${FAN_H}`}
        role="img"
        aria-label={t('Monte Carlo equity percentile fan chart', 'กราฟพัดความน่าจะเป็น Monte Carlo')}
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          if (rect.width <= 0) return;
          const relX = ((e.clientX - rect.left) / rect.width) * FAN_W - PAD_L;
          const ratio = Math.max(0, Math.min(1, relX / innerW));
          setHoverIdx(Math.round(ratio * (curves.length - 1)));
        }}
        onPointerLeave={() => setHoverIdx(null)}
      >
        {yTicks.map((ratio) => {
          const val = hiY - ratio * (hiY - loY);
          const py = yOf(val);
          return (
            <g key={ratio}>
              <line className="ql-grid-line" x1={PAD_L} x2={FAN_W - PAD_R} y1={py} y2={py} />
              <text className="ql-axis-text" x={PAD_L - 6} y={py + 3} textAnchor="end">
                {fmtEq(val)}
              </text>
            </g>
          );
        })}

        {/* Outer P10–P90 band and Inner P25–P75 band */}
        <path className="ql-band-outer" d={areaPath('p90', 'p10')} />
        <path className="ql-band-inner" d={areaPath('p75', 'p25')} />

        {/* Profit Target & Overall DD Floor reference lines */}
        <line
          className="ql-target-line"
          x1={PAD_L}
          x2={FAN_W - PAD_R}
          y1={yOf(targetEquityUsd)}
          y2={yOf(targetEquityUsd)}
        />
        <text className="ql-ref-label" data-tone="up" x={FAN_W - PAD_R - 4} y={yOf(targetEquityUsd) - 4} textAnchor="end">
          {t('Target', 'เป้ากำไร')} {fmtEq(targetEquityUsd)}
        </text>

        <line
          className="ql-floor-line"
          x1={PAD_L}
          x2={FAN_W - PAD_R}
          y1={yOf(overallFloorUsd)}
          y2={yOf(overallFloorUsd)}
        />
        <text className="ql-ref-label" data-tone="down" x={FAN_W - PAD_R - 4} y={yOf(overallFloorUsd) - 4} textAnchor="end">
          {t('Max DD Floor', 'พื้น Max DD')} {fmtEq(overallFloorUsd)}
        </text>

        {/* P50 Median equity curve */}
        <path className="ql-median-line" d={linePath('p50')} />

        {hoverIdx !== null && (
          <line
            className="ql-crosshair"
            x1={xOf(hoverIdx)}
            x2={xOf(hoverIdx)}
            y1={PAD_T}
            y2={FAN_H - PAD_B}
          />
        )}

        {/* X-axis step markers */}
        {[0, Math.floor((curves.length - 1) / 2), curves.length - 1].map((idx) => (
          <text key={idx} className="ql-axis-text" x={xOf(idx)} y={FAN_H - 6} textAnchor="middle">
            #{curves[idx]!.step}
          </text>
        ))}
      </svg>
    </div>
  );
}

export const QuantLabPanel: React.FC<QuantLabPanelProps> = ({
  lang,
  accountName,
  activePort,
  journal,
  equityUsd,
  dailyLossLimitUsd,
  dailyLossUsedUsd,
  privacyMasked,
  telegramConfig,
  onOpenAlertsSettings,
}) => {
  const t = (en: string, th: string) => deskText(lang, en, th);

  const edge = useMemo(() => extractJournalQuantEdge(journal, activePort), [journal, activePort]);
  const [mode, setMode] = useState<'journal' | 'custom'>(() => (edge.hasEnoughSamples ? 'journal' : 'custom'));

  const [winRatePct, setWinRatePct] = useState<number>(() => (edge.hasEnoughSamples ? edge.winRatePct : 50));
  const [avgWinR, setAvgWinR] = useState<number>(() => (edge.hasEnoughSamples ? Math.max(0.5, edge.avgWinR) : 1.9));
  const [avgLossR, setAvgLossR] = useState<number>(() => (edge.hasEnoughSamples ? Math.max(0.5, edge.avgLossR) : 1.0));
  const [riskPerTradePct, setRiskPerTradePct] = useState<number>(0.5);
  const [dailyDdLimitPct, setDailyDdLimitPct] = useState<number>(5.0);
  const [overallDdLimitPct, setOverallDdLimitPct] = useState<number>(10.0);
  const [profitTargetPct, setProfitTargetPct] = useState<number>(8.0);
  const [horizonTrades, setHorizonTrades] = useState<number>(80);
  const [tradesPerDay, setTradesPerDay] = useState<number>(3);
  const [seed, setSeed] = useState<number>(20261128);
  const [sendingTelegram, setSendingTelegram] = useState(false);
  const [telegramFeedback, setTelegramFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  const activeWinRate = mode === 'journal' && edge.hasEnoughSamples ? edge.winRatePct : winRatePct;
  const activeAvgWinR = mode === 'journal' && edge.hasEnoughSamples ? Math.max(0.4, edge.avgWinR) : avgWinR;
  const activeAvgLossR = mode === 'journal' && edge.hasEnoughSamples ? Math.max(0.4, edge.avgLossR) : avgLossR;
  const safeEquity = Math.max(100, equityUsd || 100_000);

  const monteCarlo = useMemo(
    () =>
      runQuantMonteCarlo({
        initialEquityUsd: safeEquity,
        winRatePct: activeWinRate,
        avgWinR: activeAvgWinR,
        avgLossR: activeAvgLossR,
        riskPerTradePct,
        dailyDdLimitPct,
        overallDdLimitPct,
        profitTargetPct,
        horizonTrades,
        tradesPerDay,
        paths: 1000,
        seed,
      }),
    [
      safeEquity,
      activeWinRate,
      activeAvgWinR,
      activeAvgLossR,
      riskPerTradePct,
      dailyDdLimitPct,
      overallDdLimitPct,
      profitTargetPct,
      horizonTrades,
      tradesPerDay,
      seed,
    ],
  );

  const riskSweep = useMemo(
    () =>
      runRiskSweepMatrix({
        initialEquityUsd: safeEquity,
        winRatePct: activeWinRate,
        avgWinR: activeAvgWinR,
        avgLossR: activeAvgLossR,
        dailyDdLimitPct,
        overallDdLimitPct,
        profitTargetPct,
        horizonTrades,
        tradesPerDay,
        seed,
      }),
    [
      safeEquity,
      activeWinRate,
      activeAvgWinR,
      activeAvgLossR,
      dailyDdLimitPct,
      overallDdLimitPct,
      profitTargetPct,
      horizonTrades,
      tradesPerDay,
      seed,
    ],
  );

  const stressScenarios = useMemo(
    () =>
      computeQuantStressScenarios({
        equityUsd: safeEquity,
        dailyDdLimitUsd: dailyLossLimitUsd || safeEquity * (dailyDdLimitPct / 100),
        dailyDdUsedUsd: dailyLossUsedUsd,
        riskPerTradePct,
      }),
    [safeEquity, dailyLossLimitUsd, dailyDdLimitPct, dailyLossUsedUsd, riskPerTradePct],
  );

  const canSendTelegram = Boolean(telegramConfig.botToken && telegramConfig.chatId);

  const handleSendDossierToTelegram = async () => {
    setTelegramFeedback(null);
    if (!canSendTelegram || !telegramConfig.botToken || !telegramConfig.chatId) {
      onOpenAlertsSettings();
      return;
    }
    setSendingTelegram(true);
    const worstStress = [...stressScenarios].sort((a, b) => b.estimatedLossUsd - a.estimatedLossUsd)[0];
    const dailyDdUsedPct =
      dailyLossLimitUsd > 0 ? Math.min(100, (dailyLossUsedUsd / dailyLossLimitUsd) * 100) : 0;
    const html = formatQuantDossierTelegramHtml({
      lang,
      accountName,
      edge,
      monteCarlo,
      worstStress,
      dailyDdUsedPct,
      privacyMasked,
    });
    try {
      const resp = await fetch('/api/alerts/telegram/send', {
        method: 'POST',
        headers: buildTelegramRequestHeaders(telegramConfig.botToken, telegramConfig.chatId),
        body: JSON.stringify({
          text: html,
          parseMode: 'HTML',
          replyMarkup: getGodtierCommandKeyboard({ lang }),
          lang,
        }),
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
        cache: 'no-store',
      });
      const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!resp.ok || !data.ok) {
        setTelegramFeedback({ tone: 'error', text: data.error || `HTTP ${resp.status}` });
      } else {
        setTelegramFeedback({
          tone: 'ok',
          text: t('Quant Risk Dossier sent to Telegram!', 'ส่งรายงาน Quant Risk Dossier เข้า Telegram แล้ว!'),
        });
      }
    } catch (err) {
      setTelegramFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : t('Failed to reach Telegram proxy.', 'ส่งเข้า Telegram ไม่สำเร็จ'),
      });
    } finally {
      setSendingTelegram(false);
    }
  };

  const fmtUsd = (val: number) => (privacyMasked ? '[masked]' : `$${val.toLocaleString(lang, { maximumFractionDigits: 0 })}`);

  return (
    <div className="ql-stack">
      {/* Header & Edge Calibration */}
      <section className="card ql-card" aria-label={t('Institutional Quant Lab', 'ห้องปฏิบัติการ Quant เชิงสถาบัน')}>
        <header className="ql-header">
          <div>
            <h2 className="card-title desk-icon-title">
              <FlaskConical size={17} aria-hidden="true" />
              {t('Institutional Quant Lab — Monte Carlo, Kelly & Stress Engine', 'Quant Lab เชิงสถาบัน — Monte Carlo, Kelly และ Stress Test')}
            </h2>
            <p className="ql-sub">
              {t(
                '1,000-path Prop Firm survival modeling, risk-of-ruin sweep, and institutional shock stress tests calibrated to your real account edge.',
                'จำลองความอยู่รอดของพอร์ตกองทุน 1,000 เส้นทาง, ตารางเทียบความเสี่ยงต่อไม้ และ Stress Test 5 ภาวะวิกฤตจากสถิติจริงของพอร์ตคุณ',
              )}
            </p>
          </div>
          <div className="ql-header-actions">
            <div className="topbar-lang-switch" role="group" aria-label={t('Calibration source', 'แหล่งข้อมูลจำลอง')}>
              <button
                type="button"
                aria-pressed={mode === 'journal'}
                disabled={!edge.hasEnoughSamples}
                title={
                  edge.hasEnoughSamples
                    ? undefined
                    : t('Requires at least 5 closed trades in this account', 'ต้องมีออเดอร์ปิดแล้วอย่างน้อย 5 ไม้ในพอร์ตนี้')
                }
                onClick={() => setMode('journal')}
              >
                {t(`My Journal (${edge.tradeCount})`, `สมุดเทรดจริง (${edge.tradeCount})`)}
              </button>
              <button type="button" aria-pressed={mode === 'custom'} onClick={() => setMode('custom')}>
                {t('Custom Lab', 'ปรับค่าจำลองเอง')}
              </button>
            </div>
            <button
              type="button"
              className="btn sm primary"
              disabled={sendingTelegram}
              onClick={() => void handleSendDossierToTelegram()}
            >
              <Send size={14} aria-hidden="true" />
              {sendingTelegram
                ? t('Sending...', 'กำลังส่ง...')
                : canSendTelegram
                  ? t('Send Dossier to Telegram', 'ส่งรายงานเข้า Telegram')
                  : t('Connect Telegram Alerts', 'เชื่อม Telegram Alerts')}
            </button>
          </div>
        </header>

        {telegramFeedback && (
          <p className="tg-feedback" data-tone={telegramFeedback.tone} role={telegramFeedback.tone === 'error' ? 'alert' : 'status'}>
            {telegramFeedback.text}
          </p>
        )}

        {/* 6-KPI Edge & Kelly Strip */}
        <dl className="ql-kpi-strip">
          <div>
            <dt>{t('Expectancy (E)', 'ค่าคาดหวัง (Expectancy)')}</dt>
            <dd className="mono" data-tone={edge.expectancyR >= 0 ? 'up' : 'down'}>
              {edge.expectancyR >= 0 ? '+' : ''}
              {edge.expectancyR.toFixed(2)}R
            </dd>
            <small>{t(`Win ${edge.winRatePct}% · PF ${edge.profitFactor}`, `ชนะ ${edge.winRatePct}% · PF ${edge.profitFactor}`)}</small>
          </div>
          <div>
            <dt>{t('Sharpe / Sortino', 'Sharpe / Sortino')}</dt>
            <dd className="mono">
              {edge.sharpeRatio.toFixed(2)} / {edge.sortinoRatio.toFixed(2)}
            </dd>
            <small>{t('Risk-adjusted R dispersion', 'ความสม่ำเสมอเทียบความผันผวน')}</small>
          </div>
          <div>
            <dt>{t('Quarter-Kelly Safe Cap', 'เพดาน Quarter-Kelly')}</dt>
            <dd className="mono">{edge.quarterKellyPct.toFixed(2)}%</dd>
            <small>{t(`Full Kelly ${edge.fullKellyPct.toFixed(1)}% · Half ${edge.halfKellyPct.toFixed(1)}%`, `Full ${edge.fullKellyPct.toFixed(1)}% · Half ${edge.halfKellyPct.toFixed(1)}%`)}</small>
          </div>
          <div>
            <dt>{t('Max Losing Streak', 'แพ้ติดกันสูงสุด')}</dt>
            <dd className="mono">{edge.maxConsecutiveLosses}L</dd>
            <small>{edge.hasEnoughSamples ? t(`${edge.tradeCount} journal samples`, `จาก ${edge.tradeCount} ไม้จริง`) : t('Using baseline model', 'ใช้โมเดลตั้งต้น (<5 ไม้)')}</small>
          </div>
          <div>
            <dt>{t('Modeled Target Hit', 'โอกาสถึงเป้า (จำลอง)')}</dt>
            <dd className="mono" data-tone={monteCarlo.passProbPct >= 50 ? 'up' : 'mid'}>
              {monteCarlo.passProbPct.toFixed(1)}%
            </dd>
            <small>
              {monteCarlo.medianTradesToTarget
                ? t(`Median ~${monteCarlo.medianTradesToTarget} trades`, `มัธยฐาน ~${monteCarlo.medianTradesToTarget} ไม้`)
                : t('Within horizon', 'ภายในจำนวนไม้ที่ตั้ง')}
            </small>
          </div>
          <div>
            <dt>{t('Combined Breach Risk', 'โอกาสชนเพดาน DD รวม')}</dt>
            <dd className="mono" data-tone={monteCarlo.totalBreachProbPct <= 15 ? 'up' : monteCarlo.totalBreachProbPct <= 35 ? 'mid' : 'down'}>
              {monteCarlo.totalBreachProbPct.toFixed(1)}%
            </dd>
            <small>
              {t(
                `Daily ${monteCarlo.dailyBreachProbPct}% · Overall ${monteCarlo.overallBreachProbPct}%`,
                `รายวัน ${monteCarlo.dailyBreachProbPct}% · รวม ${monteCarlo.overallBreachProbPct}%`,
              )}
            </small>
          </div>
        </dl>
      </section>

      {/* Interactive 1,000-Path Monte Carlo Prop Survival Simulator */}
      <section className="card ql-card" aria-label={t('Monte Carlo Prop Survival Simulator', 'จำลองความอยู่รอด Monte Carlo')}>
        <header className="ql-section-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <Sliders size={16} aria-hidden="true" />
            <h3 className="card-title">{t('1,000-Path Monte Carlo Prop Survival Fan', 'กราฟพัดจำลอง Monte Carlo 1,000 เส้นทาง')}</h3>
            <span className="desk-conn-pill" data-state={monteCarlo.totalBreachProbPct <= 15 ? 'connected' : 'unavailable'}>
              <span className="desk-conn-dot" data-state={monteCarlo.totalBreachProbPct <= 15 ? 'connected' : 'unavailable'} aria-hidden="true" />
              P95 Max DD: {monteCarlo.p95MaxDdPct.toFixed(1)}%
            </span>
          </div>
          <button
            type="button"
            className="btn xs"
            onClick={() => setSeed((s) => ((s * 1664525 + 1013904223) >>> 0) % 999999 + 1)}
          >
            <RefreshCw size={13} aria-hidden="true" /> {t('Re-sample 1,000 paths', 'สุ่มใหม่ 1,000 เส้นทาง')}
          </button>
        </header>

        <div className="ql-controls-grid">
          <label className="ql-ctrl">
            <span>{t('Win Rate (%)', 'อัตราชนะ (%)')}</span>
            <input
              type="number"
              min={15}
              max={85}
              step={1}
              className="inp mono"
              disabled={mode === 'journal' && edge.hasEnoughSamples}
              value={activeWinRate}
              onChange={(e) => setWinRatePct(Number(e.target.value) || 50)}
            />
          </label>
          <label className="ql-ctrl">
            <span>{t('Avg Win (R)', 'กำไรเฉลี่ย (R)')}</span>
            <input
              type="number"
              min={0.5}
              max={6}
              step={0.1}
              className="inp mono"
              disabled={mode === 'journal' && edge.hasEnoughSamples}
              value={activeAvgWinR}
              onChange={(e) => setAvgWinR(Number(e.target.value) || 1.8)}
            />
          </label>
          <label className="ql-ctrl">
            <span>{t('Risk / Trade (%)', 'เสี่ยงต่อไม้ (%)')}</span>
            <input
              type="number"
              min={0.1}
              max={4}
              step={0.05}
              className="inp mono"
              value={riskPerTradePct}
              onChange={(e) => setRiskPerTradePct(Number(e.target.value) || 0.5)}
            />
          </label>
          <label className="ql-ctrl">
            <span>{t('Daily DD Cap (%)', 'เพดานรายวัน (%)')}</span>
            <input
              type="number"
              min={1}
              max={15}
              step={0.5}
              className="inp mono"
              value={dailyDdLimitPct}
              onChange={(e) => setDailyDdLimitPct(Number(e.target.value) || 5)}
            />
          </label>
          <label className="ql-ctrl">
            <span>{t('Overall DD Cap (%)', 'เพดานรวม (%)')}</span>
            <input
              type="number"
              min={2}
              max={25}
              step={0.5}
              className="inp mono"
              value={overallDdLimitPct}
              onChange={(e) => setOverallDdLimitPct(Number(e.target.value) || 10)}
            />
          </label>
          <label className="ql-ctrl">
            <span>{t('Profit Target (%)', 'เป้ากำไร (%)')}</span>
            <input
              type="number"
              min={2}
              max={25}
              step={0.5}
              className="inp mono"
              value={profitTargetPct}
              onChange={(e) => setProfitTargetPct(Number(e.target.value) || 8)}
            />
          </label>
          <label className="ql-ctrl">
            <span>{t('Horizon (Trades)', 'จำนวนไม้จำลอง')}</span>
            <input
              type="number"
              min={20}
              max={250}
              step={10}
              className="inp mono"
              value={horizonTrades}
              onChange={(e) => setHorizonTrades(Number(e.target.value) || 80)}
            />
          </label>
          <label className="ql-ctrl">
            <span>{t('Trades / Day', 'ไม้ต่อวัน')}</span>
            <input
              type="number"
              min={1}
              max={12}
              step={1}
              className="inp mono"
              value={tradesPerDay}
              onChange={(e) => setTradesPerDay(Number(e.target.value) || 3)}
            />
          </label>
        </div>

        <MonteCarloFanChart
          curves={monteCarlo.fanCurves}
          targetEquityUsd={monteCarlo.targetEquityUsd}
          overallFloorUsd={monteCarlo.overallFloorUsd}
          initialEquityUsd={safeEquity}
          privacyMasked={privacyMasked}
          lang={lang}
        />

        <div className="ql-mc-footer mono">
          <span>{t('Median Ending Equity:', 'มูลค่าปลายทางมัธยฐาน:')} <strong>{fmtUsd(monteCarlo.medianEndingEquityUsd)}</strong></span>
          <span>P10: <strong>{fmtUsd(monteCarlo.p10EndingEquityUsd)}</strong></span>
          <span>P90: <strong>{fmtUsd(monteCarlo.p90EndingEquityUsd)}</strong></span>
          <span>{t('Still Active:', 'ยังไม่จบ:')} <strong>{monteCarlo.stillActiveProbPct.toFixed(1)}%</strong></span>
        </div>
      </section>

      {/* Risk Sweep Matrix & 5-Scenario Stress Test side-by-side on wide screens */}
      <div className="ql-split-grid">
        <section className="card ql-card" aria-label={t('Risk-per-trade survival sweep', 'ตารางเทียบความเสี่ยงต่อไม้')}>
          <header className="ql-section-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <BarChart3 size={16} aria-hidden="true" />
              <h3 className="card-title">{t('Risk-Per-Trade Survival Matrix', 'ตารางเทียบ % ความเสี่ยงต่อไม้')}</h3>
            </div>
            <small className="ql-hint">{t('Click any row to apply', 'คลิกแถวเพื่อจำลองทันที')}</small>
          </header>
          <div className="ql-table-wrap">
            <table className="ql-table mono">
              <thead>
                <tr>
                  <th>{t('Risk %', 'เสี่ยง %')}</th>
                  <th>{t('Target %', 'ถึงเป้า %')}</th>
                  <th>{t('Breach %', 'ชน DD %')}</th>
                  <th>{t('Med DD', 'DD กลาง')}</th>
                  <th>{t('Grade', 'ระดับ')}</th>
                </tr>
              </thead>
              <tbody>
                {riskSweep.map((row) => (
                  <tr
                    key={row.riskPerTradePct}
                    className={Math.abs(row.riskPerTradePct - riskPerTradePct) < 0.01 ? 'is-selected' : ''}
                    onClick={() => setRiskPerTradePct(row.riskPerTradePct)}
                  >
                    <td><strong>{row.riskPerTradePct.toFixed(2)}%</strong></td>
                    <td>{row.passProbPct.toFixed(1)}%</td>
                    <td data-tone={row.totalBreachProbPct <= 15 ? 'up' : row.totalBreachProbPct <= 35 ? 'mid' : 'down'}>
                      {row.totalBreachProbPct.toFixed(1)}%
                    </td>
                    <td>{row.medianMaxDdPct.toFixed(1)}%</td>
                    <td>
                      <span className="ql-grade-pill" data-grade={row.grade}>
                        {row.grade}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="card ql-card" aria-label={t('Institutional Stress-Test Matrix', 'Stress Test 5 ภาวะวิกฤต')}>
          <header className="ql-section-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Flame size={16} aria-hidden="true" />
              <h3 className="card-title">{t('5-Scenario Shock Stress Test', 'Stress Test 5 ภาวะวิกฤต')}</h3>
            </div>
            <small className="ql-hint mono">
              {t('Daily Buffer:', 'งบรายวันคงเหลือ:')}{' '}
              {fmtUsd(Math.max(0, (dailyLossLimitUsd || safeEquity * (dailyDdLimitPct / 100)) - dailyLossUsedUsd))}
            </small>
          </header>
          <div className="ql-stress-list">
            {stressScenarios.map((sc) => (
              <div key={sc.id} className="ql-stress-row" data-posture={sc.posture}>
                <div className="ql-stress-main">
                  <div className="ql-stress-title">
                    {sc.posture === 'SURVIVES' ? (
                      <ShieldCheck size={14} aria-hidden="true" />
                    ) : sc.posture === 'CAUTION' ? (
                      <Activity size={14} aria-hidden="true" />
                    ) : (
                      <ShieldAlert size={14} aria-hidden="true" />
                    )}
                    <strong>{t(sc.titleEn, sc.titleTh)}</strong>
                  </div>
                  <p>{t(sc.shockSummaryEn, sc.shockSummaryTh)}</p>
                </div>
                <div className="ql-stress-metrics mono">
                  <strong>-{fmtUsd(sc.estimatedLossUsd)}</strong>
                  <span>{Math.min(999, sc.pctOfDailyBuffer).toFixed(0)}% {t('of buffer', 'ของงบ')}</span>
                  <span className="ql-posture-pill" data-posture={sc.posture}>
                    {sc.posture === 'SURVIVES'
                      ? t('SURVIVES', 'รับไหว')
                      : sc.posture === 'CAUTION'
                        ? t('CAUTION', 'ตึงตัว')
                        : t('BREACH RISK', 'เสี่ยงชนเพดาน')}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>

      <p className="ql-disclaimer">
        {t(
          'Quantitative modeling notice: Monte Carlo survival curves, Kelly fractions, and shock stress tests are statistical simulations based on historical or user-supplied assumptions. They are educational risk-control tools only — never trade signals or outcome promises.',
          'หมายเหตุเชิงปริมาณ: กราฟ Monte Carlo, สัดส่วน Kelly และ Stress Test เป็นแบบจำลองทางสถิติจากข้อมูลย้อนหลังหรือสมมติฐานที่ตั้งค่าขึ้น เพื่อช่วยควบคุมความเสี่ยงเท่านั้น ไม่ใช่สัญญาณซื้อขายหรือคำรับรองผลลัพธ์',
        )}
      </p>
    </div>
  );
};
