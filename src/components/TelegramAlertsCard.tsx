import React, { useEffect, useState } from 'react';
import {
  Activity,
  Bell,
  CheckCircle2,
  ExternalLink,
  Eye,
  EyeOff,
  Radio,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  Terminal,
  Trash2,
  TriangleAlert,
  Unlink,
  Zap,
} from 'lucide-react';
import { deskText, type DeskLanguage } from '../utils/deskI18n';
import type { DeskAlertsController, GodtierCardKind } from '../hooks/useDeskAlerts';
import {
  getTelegramAlertPillState,
  isValidTelegramBotToken,
  isValidTelegramChatId,
} from '../utils/telegramAlerts';
import { renderAsciiRiskGauge, renderAsciiSparkline } from '../utils/telegramGodtier';

interface TelegramAlertsCardProps {
  lang: DeskLanguage;
  alerts: DeskAlertsController;
}

export const TelegramAlertsCard: React.FC<TelegramAlertsCardProps> = ({ lang, alerts }) => {
  const t = (en: string, th: string) => deskText(lang, en, th);
  const { config, snapshot, browserPermission, deliveryLog, pairingStatus, isSignedIn } = alerts;

  const [botTokenDraft, setBotTokenDraft] = useState(config.botToken ?? '');
  const [chatIdDraft, setChatIdDraft] = useState(config.chatId ?? '');
  const [showToken, setShowToken] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; message: string } | null>(null);
  const [pairingFeedback, setPairingFeedback] = useState<{ tone: 'ok' | 'error'; message: string } | null>(null);

  useEffect(() => {
    setBotTokenDraft(config.botToken ?? '');
    setChatIdDraft(config.chatId ?? '');
  }, [config.botToken, config.chatId]);

  const trimmedToken = botTokenDraft.trim();
  const trimmedChatId = chatIdDraft.trim();
  const tokenValid = !trimmedToken || isValidTelegramBotToken(trimmedToken);
  const chatIdValid = !trimmedChatId || isValidTelegramChatId(trimmedChatId);
  const canSaveCreds = isValidTelegramBotToken(trimmedToken) && isValidTelegramChatId(trimmedChatId);
  const hasValidTokenOnly = isValidTelegramBotToken(trimmedToken);

  const telegramPill = getTelegramAlertPillState(config);
  const browserPillState =
    browserPermission === 'granted' && config.browserEnabled
      ? 'connected'
      : browserPermission === 'denied'
        ? 'expired'
        : browserPermission === 'granted'
          ? 'unavailable'
          : 'disconnected';
  const browserPillLabel =
    browserPermission === 'unsupported'
      ? t('Browser unsupported', 'เบราว์เซอร์ไม่รองรับ')
      : browserPermission === 'denied'
        ? t('Browser blocked', 'เบราว์เซอร์ถูกบล็อก')
        : browserPermission === 'granted' && config.browserEnabled
          ? t('Browser alerts on', 'แจ้งเตือนเบราว์เซอร์เปิดอยู่')
          : browserPermission === 'granted'
            ? t('Browser allowed · paused', 'อนุญาตแล้ว · พักชั่วคราว')
            : t('Browser alerts off', 'แจ้งเตือนเบราว์เซอร์ปิดอยู่');

  const activeSnap =
    snapshot.accounts.find((a) => a.portId === snapshot.activePortId) ?? snapshot.accounts[0];
  const previewUsedRatio = activeSnap
    ? Math.min(100, (activeSnap.dailyDdPct / Math.max(0.1, activeSnap.dailyDdLimitPct)) * 100)
    : 0;
  const previewGauge = renderAsciiRiskGauge(previewUsedRatio);
  const previewSpark = renderAsciiSparkline(
    activeSnap?.sparklineValues ?? [
      activeSnap?.balanceUsd ?? 100_000,
      activeSnap?.equityUsd ?? 100_000,
    ],
  );

  const handleSaveCredentials = () => {
    setFeedback(null);
    if (!canSaveCreds) {
      setFeedback({
        tone: 'error',
        message: t(
          'Enter a valid @BotFather token (e.g. 123456789:AA...) and numeric Chat ID or @channel.',
          'กรุณากรอก Bot Token จาก @BotFather (เช่น 123456789:AA...) และ Chat ID ตัวเลขหรือ @channel ให้ถูกต้อง',
        ),
      });
      return;
    }
    const credsChanged = trimmedToken !== (config.botToken ?? '') || trimmedChatId !== (config.chatId ?? '');
    const saved = alerts.updateConfig({
      botToken: trimmedToken,
      chatId: trimmedChatId,
      enabled: true,
      verifiedAt: credsChanged ? undefined : config.verifiedAt,
      lastDeliveryError: undefined,
    });
    setFeedback(
      saved
        ? {
            tone: 'ok',
            message: t(
              'Saved locally in this browser. Click "Test & Verify" to confirm God-Tier HUD delivery.',
              'บันทึกไว้ในเบราว์เซอร์เครื่องนี้แล้ว กด "ทดสอบและยืนยัน" เพื่อเช็กการส่งการ์ด God-Tier จริง',
            ),
          }
        : {
            tone: 'error',
            message: t('Could not save settings in this browser.', 'บันทึกการตั้งค่าในเบราว์เซอร์ไม่สำเร็จ'),
          },
    );
  };

  const handleTestTelegram = async () => {
    setFeedback(null);
    if (!canSaveCreds) {
      setFeedback({
        tone: 'error',
        message: t('Enter a valid Bot Token and Chat ID before testing.', 'กรุณากรอก Bot Token และ Chat ID ที่ถูกต้องก่อนทดสอบ'),
      });
      return;
    }
    setBusyAction('test');
    const result = await alerts.sendTestTelegram({ botToken: trimmedToken, chatId: trimmedChatId });
    setBusyAction(null);
    setFeedback(
      result.ok
        ? {
            tone: 'ok',
            message: t(
              'God-Tier Telegram verification card delivered with inline command keyboard!',
              'ส่งการ์ดยืนยัน God-Tier พร้อมปุ่มคำสั่งเข้า Telegram สำเร็จแล้ว!',
            ),
          }
        : {
            tone: 'error',
            message: result.error || t('Telegram delivery failed.', 'ส่งข้อความเข้า Telegram ไม่สำเร็จ'),
          },
    );
  };

  const handleSendGodtier = async (kind: GodtierCardKind) => {
    setFeedback(null);
    if (!canSaveCreds) {
      setFeedback({
        tone: 'error',
        message: t('Save a valid Bot Token and Chat ID first.', 'กรุณากรอก Bot Token และ Chat ID ที่ถูกต้องก่อน'),
      });
      return;
    }
    setBusyAction(`card:${kind}`);
    const result = await alerts.sendGodtierCard(kind, { botToken: trimmedToken, chatId: trimmedChatId });
    setBusyAction(null);
    setFeedback(
      result.ok
        ? {
            tone: 'ok',
            message: t('God-Tier report delivered to your Telegram chat.', 'ส่งรายงาน God-Tier เข้า Telegram เรียบร้อยแล้ว'),
          }
        : { tone: 'error', message: result.error || t('Delivery failed.', 'ส่งไม่สำเร็จ') },
    );
  };

  const handleSetupCommands = async () => {
    setFeedback(null);
    if (!hasValidTokenOnly) return;
    setBusyAction('setup-commands');
    const res = await alerts.setupBotCommands({ botToken: trimmedToken, chatId: trimmedChatId || undefined });
    setBusyAction(null);
    setFeedback(
      res.ok
        ? {
            tone: 'ok',
            message: t(
              `Registered ${res.count ?? 8} slash commands (/status, /briefing, /dd, /quickrisk, /news, /rules, /cooldown, /help) & Web Terminal menu button.`,
              `ลงทะเบียนเมนูคำสั่ง ${res.count ?? 8} รายการ (/status, /briefing, /dd, /quickrisk, /news, /rules, /cooldown, /help) และปุ่มเปิด Desk เรียบร้อย`,
            ),
          }
        : { tone: 'error', message: res.error || t('Failed to register bot commands.', 'ลงทะเบียนเมนูคำสั่งไม่สำเร็จ') },
    );
  };

  const handleRegisterWebhook = async () => {
    setFeedback(null);
    if (!hasValidTokenOnly) return;
    setBusyAction('webhook');
    const res = await alerts.registerWebhook({ botToken: trimmedToken });
    setBusyAction(null);
    setFeedback(
      res.ok
        ? {
            tone: 'ok',
            message: t(
              `2-Way Interactive Webhook registered (${res.webhookUrl}). You can now type /status, /briefing, /quickrisk, or ask Risk AI inside Telegram!`,
              `เชื่อม Webhook โต้ตอบ 2 ทางแล้ว (${res.webhookUrl}) ตอนนี้พิมพ์ /status, /briefing, /quickrisk หรือถาม AI ใน Telegram ได้เลย!`,
            ),
          }
        : { tone: 'error', message: res.error || t('Webhook registration failed.', 'เชื่อม Webhook ไม่สำเร็จ') },
    );
  };

  const handleSyncSnapshot = async () => {
    setFeedback(null);
    if (!canSaveCreds) return;
    setBusyAction('sync');
    const res = await alerts.syncSnapshotNow({ botToken: trimmedToken, chatId: trimmedChatId });
    setBusyAction(null);
    setFeedback(
      res.ok
        ? {
            tone: 'ok',
            message: t(
              `Synced ${snapshot.accounts.length} account snapshot(s) for /status, /dd, and /briefing.`,
              `ซิงก์ข้อมูล ${snapshot.accounts.length} พอร์ตสำหรับคำสั่ง /status, /dd และ /briefing เรียบร้อยแล้ว`,
            ),
          }
        : { tone: 'error', message: res.error || t('Snapshot sync failed.', 'ซิงก์ข้อมูลไม่สำเร็จ') },
    );
  };

  const handleToggleBrowser = async () => {
    setFeedback(null);
    if (browserPermission === 'unsupported') {
      setFeedback({ tone: 'error', message: t('This browser does not support Web Notifications.', 'เบราว์เซอร์นี้ไม่รองรับการแจ้งเตือน') });
      return;
    }
    if (browserPermission === 'denied') {
      setFeedback({
        tone: 'error',
        message: t(
          'Notifications are blocked in your browser site settings. Re-enable them in the address bar.',
          'เบราว์เซอร์บล็อกการแจ้งเตือนไว้ กรุณาเปิดอนุญาตใหม่ที่ไอคอนรูปกุญแจบนแถบ URL',
        ),
      });
      return;
    }
    if (browserPermission !== 'granted') {
      const next = await alerts.requestBrowserPermission();
      setFeedback(
        next === 'granted'
          ? { tone: 'ok', message: t('Browser notifications enabled.', 'เปิดใช้งานการแจ้งเตือนผ่านเบราว์เซอร์แล้ว') }
          : { tone: 'error', message: t('Browser notification permission was not granted.', 'ไม่ได้รับอนุญาตให้แจ้งเตือนบนเบราว์เซอร์') },
      );
      return;
    }
    alerts.updateConfig({ browserEnabled: !config.browserEnabled });
  };

  const handleTestBrowser = () => {
    const res = alerts.sendTestBrowser();
    setFeedback(
      res.ok
        ? { tone: 'ok', message: t('Browser test notification sent.', 'ส่งแจ้งเตือนทดสอบบนเบราว์เซอร์แล้ว') }
        : { tone: 'error', message: res.error || t('Browser notification failed.', 'ส่งแจ้งเตือนไม่สำเร็จ') },
    );
  };

  const handleStartOfficialPairing = async () => {
    setPairingFeedback(null);
    setBusyAction('official-pair');
    const res = await alerts.startOfficialPairing();
    setBusyAction(null);
    if (!res.ok || !res.deepLink) {
      setPairingFeedback({
        tone: 'error',
        message: res.error || t('Could not create 1-click pairing link.', 'สร้างลิงก์เชื่อมต่อ 1-Click ไม่สำเร็จ'),
      });
      return;
    }
    if (typeof window !== 'undefined') {
      window.open(res.deepLink, '_blank', 'noopener,noreferrer');
    }
    setPairingFeedback({
      tone: 'ok',
      message: t(
        'Opened Telegram — press Start in the bot chat, then click "Refresh Status".',
        'เปิด Telegram แล้ว กดปุ่ม Start ในห้องแชตบอท จากนั้นกด "รีเฟรชสถานะ" ที่นี่',
      ),
    });
  };

  const handleRefreshPairing = async () => {
    setPairingFeedback(null);
    setBusyAction('official-refresh');
    const next = await alerts.refreshPairingStatus();
    setBusyAction(null);
    setPairingFeedback({
      tone: 'ok',
      message: next.linked
        ? t(`Paired with @${next.botUsername} (${next.chatIdMasked ?? 'linked'}).`, `เชื่อมต่อ @${next.botUsername} แล้ว (${next.chatIdMasked ?? 'สำเร็จ'})`)
        : t('Not linked yet — press Start in Telegram using the link above, then refresh.', 'ยังไม่พบการเชื่อมต่อ — กด Start ใน Telegram ผ่านลิงก์ด้านบนแล้วลองรีเฟรชอีกครั้ง'),
    });
  };

  const handleUpdatePairingPref = async (patch: {
    morningBriefingEnabled?: boolean;
    liveBridgeAlertsEnabled?: boolean;
  }) => {
    setPairingFeedback(null);
    setBusyAction('official-prefs');
    const res = await alerts.updatePairingPrefs(patch);
    setBusyAction(null);
    if (!res.ok) {
      setPairingFeedback({
        tone: 'error',
        message: res.error || t('Failed to update 24/7 watchdog preferences.', 'อัปเดตการตั้งค่า 24/7 Watchdog ไม่สำเร็จ'),
      });
    }
  };

  const handleUnlinkOfficial = async () => {
    setPairingFeedback(null);
    setBusyAction('official-unlink');
    const res = await alerts.unlinkOfficialPairing();
    setBusyAction(null);
    setPairingFeedback(
      res.ok
        ? { tone: 'ok', message: t('Disconnected Official Telegram Bot.', 'ยกเลิกการเชื่อมต่อบอททางการเรียบร้อยแล้ว') }
        : { tone: 'error', message: res.error || t('Failed to disconnect.', 'ยกเลิกการเชื่อมต่อไม่สำเร็จ') },
    );
  };

  return (
    <div className="tg-alerts-stack">
      {/* 1-Click Official Bot & 24/7 Server Watchdog */}
      <div className="card tg-alerts-card">
        <div className="card-header" style={{ flexWrap: 'wrap', gap: '8px' }}>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px', minWidth: 0 }}>
            <Zap size={16} aria-hidden="true" />
            <h2 className="card-title">
              {t('1-Click Official Bot & 24/7 Server Watchdog', 'เชื่อมต่อบอททางการ 1-Click & ระบบเฝ้าระวัง 24/7')}
            </h2>
            {pairingStatus.officialBotConfigured ? (
              <span className="desk-conn-pill" data-state={pairingStatus.linked ? 'connected' : 'disconnected'}>
                <span className="desk-conn-dot" data-state={pairingStatus.linked ? 'connected' : 'disconnected'} aria-hidden="true" />
                {pairingStatus.linked
                  ? t(`Official Bot paired (@${pairingStatus.botUsername})`, `เชื่อมบอททางการแล้ว (@${pairingStatus.botUsername})`)
                  : t('Not paired', 'ยังไม่เชื่อมต่อ')}
              </span>
            ) : (
              <span className="desk-conn-pill" data-state="unavailable">
                <span className="desk-conn-dot" data-state="unavailable" aria-hidden="true" />
                {t('Optional · BYOK Ready', 'ตัวเลือกเสริม · ใช้ BYOK ได้ทันที')}
              </span>
            )}
          </div>
          {pairingStatus.officialBotConfigured && pairingStatus.linked && pairingStatus.chatIdMasked && (
            <span className="mono" style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>
              Chat: {pairingStatus.chatIdMasked}
            </span>
          )}
        </div>

        {pairingStatus.officialBotConfigured && pairingStatus.linked ? (
          <>
            <p className="tg-alerts-sub">
              {t(
                'Your Telegram chat is paired with TallyNX servers for always-on 24/7 MT5 Live Bridge drawdown monitoring and automated weekday Morning Briefings — even when your browser is closed.',
                'แชต Telegram ของคุณเชื่อมต่อกับเซิร์ฟเวอร์ TallyNX แล้ว พร้อมเฝ้าระวัง Drawdown จาก MT5 Live Bridge ตลอด 24/7 และส่ง Morning Briefing ทุกเช้าวันจันทร์–ศุกร์ แม้ปิดเบราว์เซอร์',
              )}
            </p>
            <div className="tg-rules-grid">
              <div className="tg-rule-tile">
                <label className="tg-toggle-inline">
                  <input
                    type="checkbox"
                    disabled={busyAction !== null}
                    checked={pairingStatus.liveBridgeAlertsEnabled}
                    onChange={(e) => void handleUpdatePairingPref({ liveBridgeAlertsEnabled: e.target.checked })}
                  />
                  <strong>{t('24/7 Live Bridge Drawdown Alerts (browser closed)', 'แจ้งเตือน Drawdown จาก Live Bridge 24/7 (แม้ปิดเบราว์เซอร์)')}</strong>
                </label>
                <p className="tg-rule-desc">
                  {t(
                    'Server-side alerts at 70% warning and 90% critical daily loss directly on incoming MT5 EA pushes.',
                    'แจ้งเตือนตรงจากเซิร์ฟเวอร์เมื่อขาดทุนรายวันแตะ 70% (เฝ้าระวัง) และ 90% (วิกฤต) ทันทีที่ MT5 EA ส่งข้อมูลเข้ามา',
                  )}
                </p>
              </div>
              <div className="tg-rule-tile">
                <label className="tg-toggle-inline">
                  <input
                    type="checkbox"
                    disabled={busyAction !== null}
                    checked={pairingStatus.morningBriefingEnabled}
                    onChange={(e) => void handleUpdatePairingPref({ morningBriefingEnabled: e.target.checked })}
                  />
                  <strong>{t('Weekday 07:30 BKK Morning Briefing', 'สรุปความเสี่ยงเช้าวันจันทร์–ศุกร์ 07:30 BKK')}</strong>
                </label>
                <p className="tg-rule-desc">
                  {t(
                    'Automated pre-session portfolio readiness card, ASCII Risk Gauge, and US macro blackout radar.',
                    'ส่งการ์ดความพร้อมพอร์ต, ASCII Risk Gauge และปฏิทินข่าวแดง US Macro อัตโนมัติทุกเช้าวันทำงาน',
                  )}
                </p>
              </div>
            </div>
            <div className="tg-actions-row">
              <button type="button" className="btn sm" disabled={busyAction !== null} onClick={() => void handleRefreshPairing()}>
                <RefreshCw size={14} aria-hidden="true" />{' '}
                {busyAction === 'official-refresh' ? t('Refreshing...', 'กำลังรีเฟรช...') : t('Refresh Status', 'รีเฟรชสถานะ')}
              </button>
              <button type="button" className="btn sm" disabled={busyAction !== null} onClick={() => void handleUnlinkOfficial()}>
                <Unlink size={14} aria-hidden="true" />{' '}
                {busyAction === 'official-unlink' ? t('Disconnecting...', 'กำลังยกเลิก...') : t('Disconnect', 'ยกเลิกการเชื่อมต่อ')}
              </button>
            </div>
          </>
        ) : pairingStatus.officialBotConfigured ? (
          <>
            <p className="tg-alerts-sub">
              {t(
                `Pair with @${pairingStatus.botUsername} in 1 click (no @BotFather setup needed) to unlock 24/7 server-side Live Bridge drawdown alerts and weekday 07:30 BKK Morning Briefings.`,
                `เชื่อมต่อ @${pairingStatus.botUsername} ในคลิกเดียว (ไม่ต้องตั้งค่า @BotFather) เพื่อเปิดระบบเตือน Drawdown 24/7 แม้ปิดเบราว์เซอร์ และ Morning Briefing ทุกเช้า 07:30 BKK`,
              )}
            </p>
            {isSignedIn ? (
              <div className="tg-actions-row">
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={busyAction !== null}
                  onClick={() => void handleStartOfficialPairing()}
                >
                  <Zap size={14} aria-hidden="true" />{' '}
                  {busyAction === 'official-pair'
                    ? t('Generating 1-click link...', 'กำลังสร้างลิงก์เชื่อมต่อ...')
                    : t('Connect Telegram (1-Click)', 'เชื่อมต่อ Telegram (1-Click)')}
                </button>
                <button type="button" className="btn sm" disabled={busyAction !== null} onClick={() => void handleRefreshPairing()}>
                  <RefreshCw size={14} aria-hidden="true" />{' '}
                  {busyAction === 'official-refresh' ? t('Checking...', 'กำลังตรวจสอบ...') : t('Refresh Status', 'รีเฟรชสถานะ')}
                </button>
              </div>
            ) : (
              <p className="tg-privacy-note">
                {t(
                  'Sign in to TallyNX Desk to enable 1-Click Official Bot pairing and 24/7 server alerts. You can still use BYOK Telegram below immediately.',
                  'เข้าสู่ระบบ TallyNX Desk เพื่อเปิดใช้งานเชื่อมต่อบอททางการ 1-Click และเตือน 24/7 (หรือใช้โหมด BYOK ด้านล่างได้ทันที)',
                )}
              </p>
            )}
            {pairingStatus.pendingDeepLink && (
              <div className="tg-hud-preview mono" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' }}>
                <a
                  href={pairingStatus.pendingDeepLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', color: 'var(--emerald-ink)', textDecoration: 'underline' }}
                >
                  <ExternalLink size={13} aria-hidden="true" />
                  {pairingStatus.pendingDeepLink}
                </a>
              </div>
            )}
          </>
        ) : (
          <p className="tg-alerts-sub">
            {t(
              'Official 1-Click Bot is optional (deployment admins can set TELEGRAM_BOT_TOKEN on Vercel to enable 1-click pairing & 24/7 server alerts). Your personal BYOK Telegram Bot below works immediately right now!',
              'บอททางการแบบ 1-Click เป็นตัวเลือกเสริม (ผู้ดูแลระบบสามารถตั้งค่า TELEGRAM_BOT_TOKEN บน Vercel เพื่อเปิด 1-Click และเตือน 24/7) ส่วนโหมด BYOK ด้านล่างพร้อมใช้งานทันทีตอนนี้เลย!',
            )}
          </p>
        )}

        {pairingFeedback && (
          <p className="tg-feedback" data-tone={pairingFeedback.tone} role={pairingFeedback.tone === 'error' ? 'alert' : 'status'}>
            {pairingFeedback.tone === 'ok' ? <CheckCircle2 size={14} aria-hidden="true" /> : <TriangleAlert size={14} aria-hidden="true" />}
            <span>{pairingFeedback.message}</span>
          </p>
        )}
      </div>

      {/* Channel 1: God-Tier BYOK Telegram Bot */}
      <div className="card tg-alerts-card">
        <div className="card-header" style={{ flexWrap: 'wrap', gap: '8px' }}>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px', minWidth: 0 }}>
            <Send size={16} aria-hidden="true" />
            <h2 className="card-title">{t('God-Tier Telegram Risk Bot (BYOK)', 'บอทแจ้งเตือน & โต้ตอบ Telegram ระดับ God-Tier (BYOK)')}</h2>
            <span className="desk-conn-pill" data-state={telegramPill.state}>
              <span className="desk-conn-dot" data-state={telegramPill.state} aria-hidden="true" />
              {t(telegramPill.labelEn, telegramPill.labelTh)}
            </span>
          </div>
          {config.botToken && config.chatId && (
            <label className="tg-toggle-inline">
              <input
                type="checkbox"
                checked={config.enabled}
                onChange={(e) => alerts.updateConfig({ enabled: e.target.checked })}
              />
              <span>{config.enabled ? t('Active', 'เปิดใช้งาน') : t('Paused', 'พักชั่วคราว')}</span>
            </label>
          )}
        </div>

        <p className="tg-alerts-sub">
          {t(
            'Institutional ASCII Risk Gauges, Unicode Equity Sparklines, Morning Briefings, inline command keyboards, and 2-way EN/TH Risk AI — available on all tiers (Free & Pro). Strictly non-custodial (zero trade execution).',
            'ครบเครื่องทั้ง ASCII Risk Gauge, Unicode Sparkline, สรุปเช้า Morning Briefing, ปุ่มคำสั่ง Inline และถาม AI Risk Brain 2 ภาษา (EN/TH) เปิดให้ใช้ฟรีทุกแพ็กเกจ (Non-Custodial 100% ไม่ส่งคำสั่งเทรด)',
          )}
        </p>

        <ol className="tg-setup-steps">
          <li>
            {t(
              'Open @BotFather in Telegram, run /newbot, and copy your Bot Token.',
              'เปิด @BotFather ใน Telegram พิมพ์ /newbot แล้วคัดลอก Bot Token',
            )}
          </li>
          <li>
            {t(
              'Open your new bot and press Start (/start), then enter your numeric Chat ID (via @userinfobot or group -100...).',
              'เปิดแชตบอทของคุณแล้วกด Start (/start) จากนั้นกรอก Chat ID ตัวเลข (ดูจาก @userinfobot หรือกลุ่มที่ขึ้นต้นด้วย -100...)',
            )}
          </li>
        </ol>

        <div className="tg-creds-grid">
          <label className="tg-field">
            <span className="tg-field-label">{t('Bot Token (@BotFather)', 'Bot Token (จาก @BotFather)')}</span>
            <div className="tg-secret-row">
              <input
                type={showToken ? 'text' : 'password'}
                className="inp mono"
                autoComplete="off"
                spellCheck={false}
                placeholder="123456789:AAH..."
                value={botTokenDraft}
                onChange={(e) => setBotTokenDraft(e.target.value)}
                aria-invalid={!tokenValid}
              />
              <button
                type="button"
                className="btn sm"
                aria-label={showToken ? t('Hide token', 'ซ่อนโทเค็น') : t('Show token', 'แสดงโทเค็น')}
                onClick={() => setShowToken((prev) => !prev)}
              >
                {showToken ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
              </button>
            </div>
            {!tokenValid && (
              <span className="tg-field-error">
                {t('Expected @BotFather format: <digits>:<secret>', 'รูปแบบต้องเป็น <ตัวเลข>:<secret> จาก @BotFather')}
              </span>
            )}
          </label>

          <label className="tg-field">
            <span className="tg-field-label">{t('Chat ID or @channel', 'Chat ID หรือ @channel')}</span>
            <input
              type="text"
              className="inp mono"
              autoComplete="off"
              spellCheck={false}
              placeholder="987654321 or -1001234567890"
              value={chatIdDraft}
              onChange={(e) => setChatIdDraft(e.target.value)}
              aria-invalid={!chatIdValid}
            />
            {!chatIdValid && (
              <span className="tg-field-error">
                {t('Use a numeric Chat ID (e.g. 987654321 / -100...) or @channel.', 'ใช้ตัวเลข Chat ID (เช่น 987654321 / -100...) หรือ @channel')}
              </span>
            )}
          </label>
        </div>

        <div className="tg-actions-row">
          <button type="button" className="btn sm primary" disabled={!canSaveCreds || busyAction !== null} onClick={() => void handleTestTelegram()}>
            <Send size={14} aria-hidden="true" />
            {busyAction === 'test' ? t('Sending test...', 'กำลังทดสอบส่ง...') : t('Test & Verify Telegram', 'ทดสอบและยืนยัน Telegram')}
          </button>
          <button type="button" className="btn sm" disabled={!canSaveCreds || busyAction !== null} onClick={handleSaveCredentials}>
            {t('Save locally', 'บันทึกไว้ในเครื่อง')}
          </button>
          {(config.botToken || config.chatId) && (
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                alerts.clearTelegramCredentials();
                setBotTokenDraft('');
                setChatIdDraft('');
                setFeedback({
                  tone: 'ok',
                  message: t('Telegram credentials cleared from this browser.', 'ลบคีย์ Telegram ออกจากเบราว์เซอร์แล้ว'),
                });
              }}
            >
              <Trash2 size={14} aria-hidden="true" /> {t('Clear', 'ล้างคีย์')}
            </button>
          )}
        </div>

        {feedback && (
          <p className="tg-feedback" data-tone={feedback.tone} role={feedback.tone === 'error' ? 'alert' : 'status'}>
            {feedback.tone === 'ok' ? <CheckCircle2 size={14} aria-hidden="true" /> : <TriangleAlert size={14} aria-hidden="true" />}
            <span>{feedback.message}</span>
          </p>
        )}
      </div>

      {/* God-Tier Command Center & 2-Way Interactive Setup */}
      <div className="card tg-alerts-card">
        <div className="card-header" style={{ flexWrap: 'wrap', gap: '8px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Sparkles size={16} aria-hidden="true" />
            <h2 className="card-title">{t('God-Tier HUD & 2-Way Command Center', 'ศูนย์สั่งการ God-Tier HUD และบอทโต้ตอบ 2 ทาง')}</h2>
          </div>
        </div>

        <div className="tg-hud-preview mono">
          <div>
            <strong>{activeSnap?.accountName || 'TallyNX Desk'}</strong> · {t('Daily Risk Gauge:', 'เกจความเสี่ยงรายวัน:')}{' '}
            <code>{previewGauge}</code> · {t('Trend:', 'แนวโน้ม:')} <code>{previewSpark}</code>
          </div>
        </div>

        <div className="tg-actions-row">
          <button type="button" className="btn sm" disabled={!canSaveCreds || busyAction !== null} onClick={() => void handleSendGodtier('status')}>
            <Activity size={14} aria-hidden="true" /> {t('Send Live HUD', 'ส่ง Live HUD')}
          </button>
          <button type="button" className="btn sm" disabled={!canSaveCreds || busyAction !== null} onClick={() => void handleSendGodtier('briefing')}>
            {t('Send Morning Briefing', 'ส่ง Morning Briefing')}
          </button>
          <button type="button" className="btn sm" disabled={!canSaveCreds || busyAction !== null} onClick={() => void handleSendGodtier('dd')}>
            {t('Send DD Headroom', 'ส่ง DD Headroom')}
          </button>
          <button type="button" className="btn sm" disabled={!canSaveCreds || busyAction !== null} onClick={() => void handleSendGodtier('news')}>
            {t('Send Macro News', 'ส่งข่าวแดงวันนี้')}
          </button>
          <button type="button" className="btn sm" disabled={!canSaveCreds || busyAction !== null} onClick={() => void handleSendGodtier('quickrisk')}>
            {t('Send QuickRisk Math', 'ส่งสูตรคำนวณลอต')}
          </button>
        </div>

        <div className="tg-actions-row" style={{ paddingTop: '6px', borderTop: '1px solid var(--border-color)' }}>
          <button type="button" className="btn sm" disabled={!hasValidTokenOnly || busyAction !== null} onClick={() => void handleSetupCommands()}>
            <Terminal size={14} aria-hidden="true" />{' '}
            {busyAction === 'setup-commands' ? t('Registering menu...', 'กำลังตั้งค่าเมนู...') : t('Register / Menu & Desk Button', 'ตั้งเมนูคำสั่ง / และปุ่ม Desk')}
          </button>
          <button type="button" className="btn sm" disabled={!hasValidTokenOnly || busyAction !== null} onClick={() => void handleRegisterWebhook()}>
            <Radio size={14} aria-hidden="true" />{' '}
            {busyAction === 'webhook' ? t('Registering webhook...', 'กำลังเชื่อม Webhook...') : t('Register 2-Way Webhook', 'เชื่อม Webhook โต้ตอบ 2 ทาง')}
          </button>
          <button type="button" className="btn sm" disabled={!canSaveCreds || busyAction !== null} onClick={() => void handleSyncSnapshot()}>
            <RefreshCw size={14} aria-hidden="true" />{' '}
            {busyAction === 'sync' ? t('Syncing...', 'กำลังซิงก์...') : t('Sync Portfolio HUD', 'ซิงก์ข้อมูลพอร์ต')}
          </button>
        </div>

        <div className="tg-commands-cheatsheet">
          <span>
            <code>/status</code> · <code>/briefing</code> · <code>/dd</code> · <code>/quickrisk 100000 200</code> ·{' '}
            <code>/news</code> · <code>/rules ftmo</code> · <code>/cooldown 15</code> · <code>/help</code>
          </span>
          <span className="tg-privacy-note">
            {t(
              'Also supports Thai & English natural language ("เช็กพอร์ต", "เหลือ drawdown เท่าไหร่", "ข่าววันนี้") + AI Risk Brain Q&A.',
              'รองรับพิมพ์ภาษาไทย/อังกฤษ ("เช็กพอร์ต", "เหลือ drawdown เท่าไหร่", "ข่าววันนี้") พร้อม AI Risk Brain ตอบคำถามความเสี่ยง',
            )}
          </span>
        </div>
      </div>

      {/* Channel 2: Browser Notifications */}
      <div className="card tg-alerts-card">
        <div className="card-header" style={{ flexWrap: 'wrap', gap: '8px' }}>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
            <Bell size={16} aria-hidden="true" />
            <h2 className="card-title">{t('Browser Push Notifications', 'การแจ้งเตือนผ่านเบราว์เซอร์')}</h2>
            <span className="desk-conn-pill" data-state={browserPillState}>
              <span className="desk-conn-dot" data-state={browserPillState} aria-hidden="true" />
              {browserPillLabel}
            </span>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className={`btn sm ${config.browserEnabled && browserPermission === 'granted' ? 'primary' : ''}`}
              disabled={browserPermission === 'unsupported'}
              onClick={() => void handleToggleBrowser()}
            >
              {browserPermission !== 'granted'
                ? t('Enable Browser Alerts', 'เปิดการแจ้งเตือนเบราว์เซอร์')
                : config.browserEnabled
                  ? t('Pause Browser Alerts', 'พักแจ้งเตือนเบราว์เซอร์')
                  : t('Resume Browser Alerts', 'เปิดรับแจ้งเตือนต่อ')}
            </button>
            <button type="button" className="btn sm" disabled={browserPermission !== 'granted'} onClick={handleTestBrowser}>
              {t('Test Browser Alert', 'ทดสอบแจ้งเตือน')}
            </button>
          </div>
        </div>
        <p className="tg-alerts-sub">
          {t(
            'Runs natively in this browser tab alongside Telegram (or standalone without a bot) using the same risk thresholds below.',
            'แจ้งเตือนบนหน้าจอคอมพิวเตอร์/มือถือควบคู่กับ Telegram (หรือใช้เดี่ยวๆ โดยไม่ต้องตั้งบอท) โดยอ้างอิงเงื่อนไขความเสี่ยงด้านล่าง',
          )}
        </p>
      </div>

      {/* Trigger Rules & Thresholds */}
      <div className="card tg-alerts-card">
        <div className="card-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <ShieldAlert size={16} aria-hidden="true" />
            <h2 className="card-title">{t('Alert Triggers & Thresholds', 'เงื่อนไขการแจ้งเตือนและเกณฑ์ความเสี่ยง')}</h2>
          </div>
        </div>

        <div className="tg-rules-grid">
          <div className="tg-rule-tile">
            <label className="tg-toggle-inline">
              <input
                type="checkbox"
                checked={config.drawdownEnabled}
                onChange={(e) => alerts.updateConfig({ drawdownEnabled: e.target.checked })}
              />
              <strong>{t('Daily Drawdown Guardrail', 'เตือนเพดาน Daily Drawdown')}</strong>
            </label>
            <p className="tg-rule-desc">
              {t(
                'Alert when daily loss budget reaches your warning or critical percentage.',
                'เตือนเมื่อขาดทุนรายวันถึงเปอร์เซ็นต์ระดับเฝ้าระวังหรือระดับวิกฤต',
              )}
            </p>
            <div className="tg-threshold-row">
              <label>
                <span>{t('Warn %', 'เตือน (%)')}</span>
                <input
                  type="number"
                  min={20}
                  max={95}
                  className="inp mono"
                  style={{ width: '74px' }}
                  value={config.drawdownWarnPct}
                  onChange={(e) => alerts.updateConfig({ drawdownWarnPct: Number(e.target.value) })}
                />
              </label>
              <label>
                <span>{t('Critical %', 'วิกฤต (%)')}</span>
                <input
                  type="number"
                  min={50}
                  max={100}
                  className="inp mono"
                  style={{ width: '74px' }}
                  value={config.drawdownCriticalPct}
                  onChange={(e) => alerts.updateConfig({ drawdownCriticalPct: Number(e.target.value) })}
                />
              </label>
            </div>
          </div>

          <div className="tg-rule-tile">
            <label className="tg-toggle-inline">
              <input
                type="checkbox"
                checked={config.behavioralEnabled}
                onChange={(e) => alerts.updateConfig({ behavioralEnabled: e.target.checked })}
              />
              <strong>{t('Behavioral Guardrails', 'เตือนพฤติกรรมเสี่ยง (Guardrails)')}</strong>
            </label>
            <p className="tg-rule-desc">
              {t(
                'Alert on revenge-trade clusters, oversized risk per idea, and off-session leak warnings.',
                'เตือนเมื่อตรวจพบการเทรดเอาคืน (Revenge), เสี่ยงเกินค่ากลางพอร์ต หรือเสียซ้ำในเซสชันที่ไม่ถนัด',
              )}
            </p>
          </div>

          <div className="tg-rule-tile">
            <label className="tg-toggle-inline">
              <input
                type="checkbox"
                checked={config.newsEnabled}
                onChange={(e) => alerts.updateConfig({ newsEnabled: e.target.checked })}
              />
              <strong>{t('US Macro News Blackout', 'เตือนข่าวแดง US Macro Blackout')}</strong>
            </label>
            <p className="tg-rule-desc">
              {t(
                'Alert before CPI, FOMC, NFP, and Jobless Claims (DST-aware) and when blackout begins.',
                'เตือนล่วงหน้าก่อนข่าว CPI, FOMC, NFP และ Jobless Claims (ปรับ DST อัตโนมัติ) รวมถึงตอนเข้าช่วง Blackout',
              )}
            </p>
            <div className="tg-threshold-row">
              <label>
                <span>{t('Lead time (min)', 'เตือนล่วงหน้า (นาที)')}</span>
                <input
                  type="number"
                  min={5}
                  max={60}
                  className="inp mono"
                  style={{ width: '74px' }}
                  value={config.newsLeadMinutes}
                  onChange={(e) => alerts.updateConfig({ newsLeadMinutes: Number(e.target.value) })}
                />
              </label>
            </div>
          </div>

          <div className="tg-rule-tile">
            <label className="tg-toggle-inline">
              <input
                type="checkbox"
                checked={config.liveFeedEnabled}
                onChange={(e) => alerts.updateConfig({ liveFeedEnabled: e.target.checked })}
              />
              <strong>{t('MT5 Live Bridge & Floating Loss', 'สถานะ MT5 Bridge & Floating Loss')}</strong>
            </label>
            <p className="tg-rule-desc">
              {t(
                'Alert if MT5/FundedNext telemetry drops (>5m stale or reconnect required) or floating loss exceeds threshold.',
                'เตือนเมื่อฟีด MT5/FundedNext ขาดการเชื่อม (>5 นาที หรือต้องเชื่อมใหม่) หรือขาดทุนลอยตัวทะลุเกณฑ์',
              )}
            </p>
            <div className="tg-threshold-row">
              <label>
                <span>{t('Floating loss (% daily cap)', 'Floating loss (% งบรายวัน)')}</span>
                <input
                  type="number"
                  min={15}
                  max={100}
                  className="inp mono"
                  style={{ width: '74px' }}
                  value={config.floatingLossWarnPct}
                  onChange={(e) => alerts.updateConfig({ floatingLossWarnPct: Number(e.target.value) })}
                />
              </label>
            </div>
          </div>
        </div>

        <div className="tg-cooldown-footer">
          <label className="tg-threshold-row">
            <span>{t('Anti-spam cooldown per alert (minutes):', 'เว้นระยะป้องกันส่งซ้ำต่อเหตุการณ์ (นาที):')}</span>
            <input
              type="number"
              min={5}
              max={120}
              className="inp mono"
              style={{ width: '74px' }}
              value={config.cooldownMinutes}
              onChange={(e) => alerts.updateConfig({ cooldownMinutes: Number(e.target.value) })}
            />
          </label>
          <span className="tg-privacy-note">
            {t(
              'Respects Balance Privacy Mask (hides USD amounts when masked). Risk discipline alerts only — never trade signals.',
              'เคารพโหมดซ่อนยอดเงิน (ซ่อนตัวเลข USD เมื่อเปิดโหมดส่วนตัว) แจ้งเตือนเฉพาะวินัยความเสี่ยง ไม่ใช่สัญญาณซื้อขาย',
            )}
          </span>
        </div>
      </div>

      {/* Recent Alert Delivery Log */}
      {deliveryLog.length > 0 && (
        <div className="card tg-alerts-card">
          <div className="card-header">
            <h2 className="card-title">{t('Recent Alert Deliveries', 'ประวัติการส่งแจ้งเตือนล่าสุด')}</h2>
          </div>
          <ul className="tg-log-list">
            {deliveryLog.map((item) => (
              <li key={item.id} className="tg-log-item" data-ok={item.ok}>
                <span className="mono tg-log-time">
                  {new Date(item.timestampMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                </span>
                <span className="tg-log-channel">{item.channel === 'telegram' ? 'Telegram' : 'Browser'}</span>
                <span className="tg-log-title">{item.title}</span>
                <span className="tg-log-status">{item.ok ? t('Sent', 'ส่งแล้ว') : item.error || t('Failed', 'ล้มเหลว')}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
};
