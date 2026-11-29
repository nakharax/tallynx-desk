import React, { useEffect, useState } from 'react';
import { Bell, CheckCircle2, Eye, EyeOff, Send, ShieldAlert, Trash2, TriangleAlert } from 'lucide-react';
import { deskText, type DeskLanguage } from '../utils/deskI18n';
import type { DeskAlertsController } from '../hooks/useDeskAlerts';
import {
  getTelegramAlertPillState,
  isValidTelegramBotToken,
  isValidTelegramChatId,
} from '../utils/telegramAlerts';

interface TelegramAlertsCardProps {
  lang: DeskLanguage;
  alerts: DeskAlertsController;
}

export const TelegramAlertsCard: React.FC<TelegramAlertsCardProps> = ({ lang, alerts }) => {
  const t = (en: string, th: string) => deskText(lang, en, th);
  const { config, browserPermission, deliveryLog } = alerts;

  const [botTokenDraft, setBotTokenDraft] = useState(config.botToken ?? '');
  const [chatIdDraft, setChatIdDraft] = useState(config.chatId ?? '');
  const [showToken, setShowToken] = useState(false);
  const [testingTelegram, setTestingTelegram] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; message: string } | null>(null);

  useEffect(() => {
    setBotTokenDraft(config.botToken ?? '');
    setChatIdDraft(config.chatId ?? '');
  }, [config.botToken, config.chatId]);

  const trimmedToken = botTokenDraft.trim();
  const trimmedChatId = chatIdDraft.trim();
  const tokenValid = !trimmedToken || isValidTelegramBotToken(trimmedToken);
  const chatIdValid = !trimmedChatId || isValidTelegramChatId(trimmedChatId);
  const canSaveCreds = isValidTelegramBotToken(trimmedToken) && isValidTelegramChatId(trimmedChatId);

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
              'Saved locally in this browser. Click "Test & Verify" to confirm delivery.',
              'บันทึกไว้ในเบราว์เซอร์เครื่องนี้แล้ว กด "ทดสอบและยืนยัน" เพื่อเช็กการส่งจริง',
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
        message: t(
          'Enter a valid Bot Token and Chat ID before testing.',
          'กรุณากรอก Bot Token และ Chat ID ที่ถูกต้องก่อนทดสอบ',
        ),
      });
      return;
    }
    setTestingTelegram(true);
    const result = await alerts.sendTestTelegram({ botToken: trimmedToken, chatId: trimmedChatId });
    setTestingTelegram(false);
    setFeedback(
      result.ok
        ? {
            tone: 'ok',
            message: t(
              'Test alert delivered to Telegram! Live Telegram alerts are now active.',
              'ส่งข้อความทดสอบเข้า Telegram สำเร็จแล้ว! เปิดใช้งานการแจ้งเตือนสดเรียบร้อย',
            ),
          }
        : {
            tone: 'error',
            message: result.error || t('Telegram delivery failed.', 'ส่งข้อความเข้า Telegram ไม่สำเร็จ'),
          },
    );
  };

  const handleToggleBrowser = async () => {
    setFeedback(null);
    if (browserPermission === 'unsupported') {
      setFeedback({
        tone: 'error',
        message: t('This browser does not support Web Notifications.', 'เบราว์เซอร์นี้ไม่รองรับการแจ้งเตือน'),
      });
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
          ? {
              tone: 'ok',
              message: t('Browser notifications enabled.', 'เปิดใช้งานการแจ้งเตือนผ่านเบราว์เซอร์แล้ว'),
            }
          : {
              tone: 'error',
              message: t('Browser notification permission was not granted.', 'ไม่ได้รับอนุญาตให้แจ้งเตือนบนเบราว์เซอร์'),
            },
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

  return (
    <div className="tg-alerts-stack">
      {/* Channel 1: BYOK Telegram Bot */}
      <div className="card tg-alerts-card">
        <div className="card-header" style={{ flexWrap: 'wrap', gap: '8px' }}>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px', minWidth: 0 }}>
            <Send size={16} aria-hidden="true" />
            <h2 className="card-title">{t('BYOK Telegram Bot Alerts', 'การแจ้งเตือนผ่าน Telegram Bot (BYOK)')}</h2>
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
            'Bring your own Telegram bot from @BotFather. Available on all tiers (Free & Pro). Your Bot Token & Chat ID stay in this browser; the server only relays alerts to api.telegram.org and never stores credentials.',
            'ใช้บอท Telegram ของคุณเองจาก @BotFather (เปิดให้ใช้ฟรีทุกแพ็กเกจ) Bot Token และ Chat ID เก็บไว้เฉพาะในเบราว์เซอร์เครื่องนี้ เซิร์ฟเวอร์เป็นเพียงตัวส่งต่อหา api.telegram.org โดยไม่บันทึกคีย์',
          )}
        </p>

        <ol className="tg-setup-steps">
          <li>
            {t(
              'Open @BotFather in Telegram, run /newbot, and copy the Bot Token.',
              'เปิด @BotFather ใน Telegram พิมพ์ /newbot แล้วคัดลอก Bot Token',
            )}
          </li>
          <li>
            {t(
              'Open your new bot and press Start (/start), then get your numeric Chat ID (e.g. via @userinfobot or a group ID starting with -100).',
              'กดเปิดแชตบอทของคุณแล้วกด Start (/start) จากนั้นหา Chat ID ตัวเลขของคุณ (เช่น จาก @userinfobot หรือรหัสกลุ่มที่ขึ้นต้นด้วย -100)',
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
          <button type="button" className="btn sm primary" disabled={!canSaveCreds || testingTelegram} onClick={() => void handleTestTelegram()}>
            <Send size={14} aria-hidden="true" />
            {testingTelegram ? t('Sending test...', 'กำลังทดสอบส่ง...') : t('Test & Verify Telegram', 'ทดสอบและยืนยัน Telegram')}
          </button>
          <button type="button" className="btn sm" disabled={!canSaveCreds} onClick={handleSaveCredentials}>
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
            <button
              type="button"
              className="btn sm"
              disabled={browserPermission !== 'granted'}
              onClick={handleTestBrowser}
            >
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
