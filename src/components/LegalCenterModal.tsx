import React, { useEffect, useState } from 'react';
import { FileText, Scale, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { deskText, type DeskLanguage } from '../utils/deskI18n';
import { saveConsentPreferences, useConsentPreferences } from '../utils/consentStorage';
import { DeskDialog } from './DeskDialog';

export type LegalTabId = 'privacy' | 'terms' | 'risk' | 'trademarks';

interface LegalCenterModalProps {
  open: boolean;
  initialTab?: LegalTabId;
  lang: DeskLanguage;
  onClose: () => void;
}

export const LegalCenterModal: React.FC<LegalCenterModalProps> = ({
  open,
  initialTab = 'privacy',
  lang,
  onClose,
}) => {
  const [activeTab, setActiveTab] = useState<LegalTabId>(initialTab);
  const consent = useConsentPreferences();
  const t = (en: string, th: string) => deskText(lang, en, th);

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
    }
  }, [open, initialTab]);

  if (!open) return null;

  const tabs: Array<{ id: LegalTabId; label: string; icon: React.ReactNode }> = [
    { id: 'privacy', label: t('Privacy Policy', 'นโยบายความเป็นส่วนตัว'), icon: <ShieldCheck size={14} aria-hidden="true" /> },
    { id: 'terms', label: t('Terms of Service', 'ข้อกำหนดการใช้งาน'), icon: <FileText size={14} aria-hidden="true" /> },
    { id: 'risk', label: t('Risk & Hypothetical', 'คำเตือนความเสี่ยง'), icon: <ShieldAlert size={14} aria-hidden="true" /> },
    { id: 'trademarks', label: t('Trademarks & Data', 'เครื่องหมายการค้าและข้อมูล'), icon: <Scale size={14} aria-hidden="true" /> },
  ];

  const sectionHeadingStyle: React.CSSProperties = {
    fontSize: '13px',
    fontWeight: 700,
    color: 'var(--text-primary)',
    margin: '12px 0 4px',
  };

  const paragraphStyle: React.CSSProperties = {
    fontSize: '12px',
    lineHeight: 1.6,
    color: 'var(--text-secondary)',
    margin: '0 0 8px',
  };

  const listStyle: React.CSSProperties = {
    fontSize: '12px',
    lineHeight: 1.55,
    color: 'var(--text-secondary)',
    margin: '0 0 8px',
    paddingLeft: '18px',
  };

  return (
    <DeskDialog
      label={t('TallyNX Legal & Privacy Center', 'ศูนย์กฎหมายและความเป็นส่วนตัว TallyNX')}
      onClose={onClose}
      panelStyle={{ maxWidth: '780px', width: 'min(94vw, 780px)' }}
    >
      <div className="desk-modal-content" style={{ display: 'flex', flexDirection: 'column', gap: '12px', maxHeight: '84vh' }}>
        <div className="desk-modal-header">
          <div>
            <strong style={{ fontSize: '15.5px', color: 'var(--text-primary)' }}>
              {t('TallyNX Legal, Privacy & Risk Center', 'ศูนย์กฎหมาย ความเป็นส่วนตัว และคำเตือนความเสี่ยง TallyNX')}
            </strong>
            <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '2px' }}>
              {t(
                'Operator: TallyNX · Thailand (PDPA B.E. 2562) with GDPR & CCPA readiness · Updated November 2026',
                'ผู้ให้บริการ: TallyNX · เขตอำนาจกฎหมายประเทศไทย (PDPA พ.ศ. 2562) พร้อมรองรับ GDPR และ CCPA · อัปเดต พฤศจิกายน 2026'
              )}
            </div>
          </div>
          <button type="button" className="btn xs" onClick={onClose} aria-label={t('Close', 'ปิดหน้าต่าง')}>
            <X size={14} aria-hidden="true" /> {t('Close', 'ปิด')}
          </button>
        </div>

        <div
          role="tablist"
          aria-label={t('Legal sections', 'หมวดหมู่เอกสารทางกฎหมาย')}
          style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', borderBottom: '1px solid var(--border-color)', paddingBottom: '8px' }}
        >
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              className={`btn xs ${activeTab === tab.id ? 'primary' : ''}`}
              onClick={() => setActiveTab(tab.id)}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </button>
          ))}
        </div>

        <div style={{ overflowY: 'auto', paddingRight: '4px', flex: '1 1 auto' }}>
          {activeTab === 'privacy' && (
            <div>
              <h3 style={sectionHeadingStyle}>
                {t('1. Data Controller & Contact (PDPA / GDPR / CCPA)', '1. ผู้ควบคุมข้อมูลส่วนบุคคลและช่องทางติดต่อ (PDPA / GDPR / CCPA)')}
              </h3>
              <p style={paragraphStyle}>
                {t(
                  'TallyNX acts as the Data Controller for TallyNX Desk (desk.tallynx.com) under Thailand’s Personal Data Protection Act B.E. 2562 (PDPA), with technical and organizational safeguards aligned with the EU/UK GDPR and California CCPA/CPRA. Privacy requests and Data Protection inquiries: privacy@tallynx.com · Legal: legal@tallynx.com · Support: support@tallynx.com.',
                  'TallyNX เป็นผู้ควบคุมข้อมูลส่วนบุคคลสำหรับบริการ TallyNX Desk (desk.tallynx.com) ภายใต้ พ.ร.บ. คุ้มครองข้อมูลส่วนบุคคล พ.ศ. 2562 (PDPA) ของประเทศไทย พร้อมมาตรการคุ้มครองที่สอดคล้องกับ GDPR (สหภาพยุโรป/สหราชอาณาจักร) และ CCPA/CPRA ติดต่อเรื่องความเป็นส่วนตัวได้ที่ privacy@tallynx.com · กฎหมาย: legal@tallynx.com · ซัพพอร์ต: support@tallynx.com'
                )}
              </p>

              <h3 style={sectionHeadingStyle}>
                {t('2. Data Processed & Subprocessors', '2. ข้อมูลที่ประมวลผลและผู้ประมวลผลช่วง (Subprocessors)')}
              </h3>
              <ul style={listStyle}>
                <li>
                  <strong>Google Firebase / Cloud Firestore:</strong>{' '}
                  {t('Optional Google sign-in identity (UID, verified email) and compressed workspace backups when Cloud Sync is enabled.', 'ระบบล็อกอิน Google แบบสมัครใจ (UID, อีเมลที่ยืนยันแล้ว) และสำรองข้อมูลโต๊ะเทรดเมื่อเปิด Cloud Sync')}
                </li>
                <li>
                  <strong>Vercel Inc.:</strong>{' '}
                  {t('Application hosting, serverless API execution, and consent-gated Vercel Analytics & Speed Insights.', 'โฮสติ้งแอปพลิเคชัน, Serverless API รวมถึง Vercel Analytics และ Speed Insights (ทำงานเฉพาะเมื่อยินยอม)')}
                </li>
                <li>
                  <strong>Upstash Redis:</strong>{' '}
                  {t('Rate limiting, ephemeral Telegram alert pairing/snapshots, and consent-gated aggregate traffic counts.', 'จำกัดอัตราการเรียก API, แคชการจับคู่/สแนปช็อต Telegram ชั่วคราว และตัวนับผู้เข้าชมรวมเมื่อยินยอม')}
                </li>
                <li>
                  <strong>{t('BYOK AI & Market Data Providers:', 'ผู้ให้บริการ AI และข้อมูลตลาดแบบ BYOK:')}</strong>{' '}
                  {t('Google Gemini, OpenAI API, OpenRouter, Databento, and Twelve Data — contacted solely when you enter your own API key (stored locally in your browser).', 'Google Gemini, OpenAI API, OpenRouter, Databento และ Twelve Data จะเชื่อมต่อเฉพาะเมื่อคุณกรอกคีย์ API ส่วนตัวของคุณเอง (เก็บในเบราว์เซอร์ของคุณเท่านั้น)')}
                </li>
                <li>
                  <strong>Telegram Bot API:</strong>{' '}
                  {t('Used only when you opt in to Telegram risk alerts or 1-Click pairing.', 'ใช้งานเฉพาะเมื่อคุณเปิดรับการแจ้งเตือนความเสี่ยงหรือจับคู่ Telegram Bot')}
                </li>
                <li>
                  <strong>Binance Public API & Swissquote Public Reference BBO:</strong>{' '}
                  {t('Read-only public reference quotes; no user personal data is transmitted to these quote feeds.', 'ราคาอ้างอิงสาธารณะแบบอ่านอย่างเดียว ไม่มีการส่งข้อมูลส่วนบุคคลของผู้ใช้ไปยังฟีดเหล่านี้')}
                </li>
              </ul>

              <h3 style={sectionHeadingStyle}>
                {t('3. Retention Periods & Cross-Border Transfers', '3. ระยะเวลาการจัดเก็บและการโอนข้อมูลข้ามประเทศ')}
              </h3>
              <p style={paragraphStyle}>
                {t(
                  'Local workspace journals, calculator settings, and BYOK keys remain on your device (localStorage / IndexedDB) until you clear or reset them. Ephemeral Telegram portfolio snapshots expire automatically after 24 hours; official Telegram pairing records expire after 30 days or are deleted immediately on unlink. Cloud infrastructure providers (Google Cloud, Vercel, Upstash) may process data outside Thailand or the EEA under Standard Contractual Clauses (SCCs) and TLS/at-rest encryption.',
                  'สมุดเทรด การตั้งค่าเครื่องคำนวณ และคีย์ BYOK จะถูกเก็บในอุปกรณ์ของคุณ (localStorage / IndexedDB) จนกว่าคุณจะล้างข้อมูล สแนปช็อต Telegram หมดอายุอัตโนมัติใน 24 ชม. ข้อมูลการผูก Telegram หมดอายุใน 30 วันหรือลบทันทีเมื่อยกเลิกการเชื่อมต่อ ผู้ให้บริการคลาวด์ (Google Cloud, Vercel, Upstash) อาจประมวลผลข้อมูลนอกประเทศไทยหรือ EEA ภายใต้ข้อสัญญามาตรฐาน (SCCs) และการเข้ารหัสระหว่างส่งและจัดเก็บ'
                )}
              </p>

              <h3 style={sectionHeadingStyle}>
                {t('4. Your Data-Subject Rights (Access, Portability & Erasure)', '4. สิทธิของเจ้าของข้อมูลส่วนบุคคล (เข้าถึง โอนย้าย และลบข้อมูล)')}
              </h3>
              <p style={paragraphStyle}>
                {t(
                  'You may export your complete workspace in JSON or CSV format at any time via Settings → Data & Backup (right to access & portability). You may permanently erase your account, cloud workspace, Telegram pairing/snapshots, bridge ownership records, and local browser storage via the self-service "Delete Account & Cloud Data" action in Settings → Data & Backup, or by emailing privacy@tallynx.com. TallyNX does not sell personal information.',
                  'คุณสามารถส่งออกข้อมูลทั้งหมดเป็นไฟล์ JSON หรือ CSV ได้ทุกเมื่อใน ตั้งค่า → ข้อมูลและไฟล์สำรอง (สิทธิเข้าถึงและโอนย้ายข้อมูล) และสามารถลบบัญชี ข้อมูลคลาวด์ การผูก/สแนปช็อต Telegram ข้อมูล Live Bridge และข้อมูลในเบราว์เซอร์ได้ด้วยตนเองผ่านปุ่ม "ลบบัญชีและข้อมูลทั้งหมด" หรือติดต่อ privacy@tallynx.com ทั้งนี้ TallyNX ไม่มีการขายข้อมูลส่วนบุคคล'
                )}
              </p>

              <div
                style={{
                  marginTop: '10px',
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--bg-subtle)',
                  border: '1px solid var(--border-color)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: '8px',
                }}
              >
                <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                  <strong style={{ color: 'var(--text-primary)' }}>
                    {t('Analytics Consent Status:', 'สถานะความยินยอม Analytics:')}
                  </strong>{' '}
                  {consent.analytics
                    ? t('Accepted (Analytics enabled)', 'ยินยอมแล้ว (เปิดเก็บสถิติ)')
                    : t('Essential Only (Analytics paused)', 'เฉพาะที่จำเป็น (ปิดเก็บสถิติ)')}
                </div>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <button
                    type="button"
                    className={`btn xs ${!consent.analytics && consent.decided ? 'primary' : ''}`}
                    onClick={() => saveConsentPreferences({ decided: true, analytics: false })}
                  >
                    {t('Essential Only', 'เฉพาะที่จำเป็น')}
                  </button>
                  <button
                    type="button"
                    className={`btn xs ${consent.analytics ? 'primary' : ''}`}
                    onClick={() => saveConsentPreferences({ decided: true, analytics: true })}
                  >
                    {t('Accept Analytics', 'ยอมรับ Analytics')}
                  </button>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'terms' && (
            <div>
              <h3 style={sectionHeadingStyle}>
                {t('1. Non-Custodial Software Scope', '1. ขอบเขตซอฟต์แวร์แบบ Non-Custodial')}
              </h3>
              <p style={paragraphStyle}>
                {t(
                  'TallyNX Desk is operated by TallyNX solely as non-custodial risk management, statistical analytics, and trade journaling software. TallyNX never holds client funds, never accepts broker trading passwords, never executes/modifies/closes orders, and never provides personalized investment advice or trade signals.',
                  'TallyNX Desk ให้บริการโดย TallyNX ในฐานะซอฟต์แวร์บริหารความเสี่ยง วิเคราะห์สถิติ และบันทึกการเทรดแบบ Non-Custodial เท่านั้น TallyNX ไม่รับฝากเงินทุน ไม่เก็บ Trading Password ของโบรกเกอร์ ไม่ส่ง แก้ไข หรือปิดคำสั่งเทรด และไม่ให้คำแนะนำการลงทุนหรือสัญญาณซื้อขาย'
                )}
              </p>

              <h3 style={sectionHeadingStyle}>
                {t('2. Acceptable Use & BYOK Compliance', '2. การใช้งานที่เหมาะสมและคีย์ BYOK')}
              </h3>
              <p style={paragraphStyle}>
                {t(
                  'You are solely responsible for complying with your broker, proprietary trading firm, exchange, and API provider terms of service when connecting read-only bridges or personal BYOK API keys (Google Gemini, OpenAI API, OpenRouter, Databento, Twelve Data). You must not use TallyNX to redistribute third-party market feeds, run abusive automated traffic, or publish misleading performance claims.',
                  'ผู้ใช้มีหน้าที่ปฏิบัติตามข้อกำหนดของโบรกเกอร์ กองทุน Prop Firm ตลาดแลกเปลี่ยน และผู้ให้บริการ API เมื่อเชื่อมต่อ Bridge แบบอ่านอย่างเดียวหรือคีย์ BYOK ส่วนตัว ห้ามนำฟีดข้อมูลบุคคลที่สามไปเผยแพร่ต่อเชิงพาณิชย์ ห้ามยิงคำขออัตโนมัติเกินขนาด และห้ามเผยแพร่ข้อมูลผลตอบแทนอันเป็นเท็จ'
                )}
              </p>

              <h3 style={sectionHeadingStyle}>
                {t('3. Open-Source License vs. Hosted Service Terms', '3. สัญญาอนุญาต MIT เทียบกับบริการโฮสต์')}
              </h3>
              <p style={paragraphStyle}>
                {t(
                  'Publicly released source code remains subject to the MIT License. Access to the hosted TallyNX Desk web service, managed API routes, cloud synchronization, and commercial license keys is governed exclusively by these Terms of Service.',
                  'ซอร์สโค้ดส่วนที่เผยแพร่ภายใต้สัญญาอนุญาต MIT ยังคงอยู่ภายใต้เงื่อนไข MIT ส่วนการใช้งานบริการเว็บที่โฮสต์โดย TallyNX, API ฝั่งเซิร์ฟเวอร์, การซิงก์คลาวด์ และคีย์สิทธิ์ใช้งานเชิงพาณิชย์ อยู่ภายใต้ข้อกำหนดการใช้งานฉบับนี้'
                )}
              </p>

              <h3 style={sectionHeadingStyle}>
                {t('4. Billing, Refunds, AS-IS Warranty & Liability', '4. การชำระเงิน การคืนเงิน การรับประกันตามสภาพ และข้อจำกัดความรับผิด')}
              </h3>
              <p style={paragraphStyle}>
                {t(
                  'Commercial license keys and billing inquiries are supported via support@tallynx.com. Refund requests for unused or materially defective hosted entitlements may be submitted within 14 days of purchase to support@tallynx.com, subject to applicable consumer protection law. TallyNX Desk is provided "AS IS" and "AS AVAILABLE" without warranty of uninterrupted uptime, quote accuracy, or trading results. To the maximum extent permitted by law, TallyNX shall not be liable for trading losses, evaluation breaches, brokerage slippage, or third-party service outages.',
                  'สอบถามเรื่องคีย์สิทธิ์ใช้งาน การชำระเงิน และการขอคืนเงินได้ที่ support@tallynx.com โดยคำขอคืนเงินสำหรับสิทธิ์ที่ยังไม่ได้ใช้งานหรือมีข้อบกพร่องร้ายแรงสามารถยื่นได้ภายใน 14 วันนับจากวันที่ซื้อภายใต้กฎหมายคุ้มครองผู้บริโภค บริการนี้ให้ใช้งาน "ตามสภาพ" (AS IS) โดยไม่รับประกันความต่อเนื่องของระบบหรือความถูกต้องของราคาตลาด และ TallyNX ไม่รับผิดชอบต่อผลขาดทุนจากการเทรด การสอบไม่ผ่าน หรือเหตุขัดข้องของบุคคลที่สาม'
                )}
              </p>

              <h3 style={sectionHeadingStyle}>
                {t('5. Governing Law & Legal Contact', '5. กฎหมายที่ใช้บังคับและช่องทางติดต่อด้านกฎหมาย')}
              </h3>
              <p style={paragraphStyle}>
                {t(
                  'These Terms are governed by the laws of the Kingdom of Thailand, without depriving consumers of mandatory protections under their local laws. Legal notices: legal@tallynx.com.',
                  'ข้อกำหนดนี้อยู่ภายใต้กฎหมายแห่งราชอาณาจักรไทย โดยไม่กระทบสิทธิขั้นพื้นฐานตามกฎหมายคุ้มครองผู้บริโภคในประเทศของผู้ใช้ ติดต่อฝ่ายกฎหมาย: legal@tallynx.com'
                )}
              </p>
            </div>
          )}

          {activeTab === 'risk' && (
            <div>
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--rose-soft)',
                  border: '1px solid var(--rose-border)',
                  color: 'var(--rose)',
                  fontSize: '12px',
                  lineHeight: 1.55,
                  marginBottom: '10px',
                }}
              >
                <strong>
                  {t('HIGH-RISK LEVERAGED TRADING WARNING:', 'คำเตือนความเสี่ยงสูงจากการเทรดด้วยเลเวอเรจ:')}
                </strong>{' '}
                {t(
                  'Trading foreign exchange (FX), CFDs, precious metals (XAUUSD / Gold), futures, and proprietary firm evaluations carries a high level of risk and may not be suitable for all investors. You can lose part or all of your capital or evaluation fees rapidly.',
                  'การซื้อขายอัตราแลกเปลี่ยน (FX), CFD, ทองคำ (XAUUSD), ฟิวเจอร์ส และการสอบ Prop Firm มีความเสี่ยงสูงมากและอาจไม่เหมาะกับทุกคน คุณอาจสูญเสียเงินลงทุนหรือค่าธรรมเนียมการสอบทั้งหมดได้อย่างรวดเร็ว'
                )}
              </div>

              <h3 style={sectionHeadingStyle}>
                {t('1. Hypothetical & Simulated Performance Disclosure (CFTC Rule 4.41 / SEC Thailand)', '1. คำชี้แจงผลลัพธ์จำลองและสถิติย้อนหลัง (CFTC Rule 4.41 / ก.ล.ต. ไทย)')}
              </h3>
              <p style={paragraphStyle}>
                {t(
                  'HYPOTHETICAL OR SIMULATED PERFORMANCE RESULTS HAVE CERTAIN LIMITATIONS. UNLIKE AN ACTUAL PERFORMANCE RECORD, SIMULATED RESULTS DO NOT REPRESENT ACTUAL TRADING. Monte Carlo simulations, Kelly Criterion sizing outputs, 5-State Expectancy models, and historical MT5 statement analyses are prepared with the benefit of hindsight and cannot account for market liquidity, spread widening, slippage, or psychological pressure. Past performance is not indicative of future results.',
                  'ผลลัพธ์จากการจำลองหรือการทดสอบย้อนหลัง (เช่น Monte Carlo, Kelly Criterion, ตารางคาดหวัง 5 สถานะ และรายงาน MT5 ย้อนหลัง) มีข้อจำกัดและไม่ใช่ผลลัพธ์จากการซื้อขายจริงในอนาคต ไม่สามารถสะท้อนสเปรดถ่าง สลิปเพจ สภาพคล่อง หรือแรงกดดันทางจิตวิทยาได้ครบถ้วน ผลการดำเนินงานในอดีตมิได้เป็นสิ่งยืนยันถึงผลการดำเนินงานในอนาคต'
                )}
              </p>

              <h3 style={sectionHeadingStyle}>
                {t('2. Strictly Not Financial Advice · Zero Signals · Zero Execution', '2. ไม่ใช่คำแนะนำการลงทุน · ไม่มีสัญญาณซื้อขาย · ไม่ส่งคำสั่งอัตโนมัติ')}
              </h3>
              <p style={paragraphStyle}>
                {t(
                  'Nothing in TallyNX Desk — including calculators, Quant Lab metrics, AI risk summaries, Prop Firm rule tables, Telegram alerts, or community Marketplace blueprints — constitutes investment advice, a solicitation to buy or sell any financial instrument, copy-trading, or a guarantee of profit or prop-firm evaluation passage. All trading decisions and broker contract specification verifications remain solely yours.',
                  'ข้อมูลทั้งหมดใน TallyNX Desk รวมถึงเครื่องคำนวณ, Quant Lab, บทสรุปความเสี่ยงจาก AI, ตารางกฎกองทุน, การแจ้งเตือน Telegram และบลูพรินต์ใน Marketplace มีวัตถุประสงค์เพื่อการศึกษาและการบริหารความเสี่ยงเท่านั้น ไม่ใช่คำแนะนำการลงทุน ไม่ใช่การชักชวนซื้อขาย ไม่ใช่บริการ Copy-Trading และไม่รับรองผลกำไรหรือการผ่านสอบกองทุน การตัดสินใจซื้อขายทั้งหมดเป็นความรับผิดชอบของผู้ใช้แต่เพียงผู้เดียว'
                )}
              </p>
            </div>
          )}

          {activeTab === 'trademarks' && (
            <div>
              <h3 style={sectionHeadingStyle}>
                {t('1. Independent Software & Non-Affiliation Notice', '1. ซอฟต์แวร์อิสระและคำชี้แจงการไม่เกี่ยวข้อง')}
              </h3>
              <p style={paragraphStyle}>
                {t(
                  'TallyNX is an independent software developer. TallyNX Desk is NOT affiliated with, endorsed by, sponsored by, or officially partnered with any proprietary trading firm, broker, exchange, charting platform, or data vendor referenced within the application. All third-party product names, logos, and brands are the property of their respective owners and are used strictly for nominative identification and compatibility reference.',
                  'TallyNX เป็นผู้พัฒนาซอฟต์แวร์อิสระ และไม่มีความเกี่ยวข้อง ไม่ได้รับการรับรอง หรือไม่ได้เป็นพันธมิตรอย่างเป็นทางการกับกองทุน Prop Firm โบรกเกอร์ ตลาดแลกเปลี่ยน หรือผู้ให้บริการข้อมูลใด ๆ ที่อ้างอิงในแอปพลิเคชัน ชื่อผลิตภัณฑ์และเครื่องหมายการค้าทั้งหมดเป็นทรัพย์สินของเจ้าของสิทธิ์แต่ละราย และใช้เพื่อการอ้างอิงความเข้ากันได้เท่านั้น'
                )}
              </p>

              <h3 style={sectionHeadingStyle}>
                {t('2. Third-Party Trademarks Referenced', '2. เครื่องหมายการค้าบุคคลที่สามที่อ้างอิง')}
              </h3>
              <p style={paragraphStyle}>
                MetaQuotes / MetaTrader 5 (MT5) · FTMO · FundedNext · The5%ers · FundingPips · Topstep · Apex Trader Funding · TradingView · CME Group / COMEX · Databento · Twelve Data · Binance · Swissquote · Telegram · Google / Firebase · OpenAI.
              </p>

              <h3 style={sectionHeadingStyle}>
                {t('3. Market Data & Chart Attribution', '3. แหล่งที่มาข้อมูลตลาดและกราฟ')}
              </h3>
              <ul style={listStyle}>
                <li>
                  <strong>TradingView:</strong>{' '}
                  {t('Interactive charts are embedded via official TradingView widgets (https://www.tradingview.com/).', 'กราฟแบบโต้ตอบฝังผ่านวิดเจ็ตทางการของ TradingView (https://www.tradingview.com/)')}
                </li>
                <li>
                  <strong>CME Group / COMEX (via Databento BYOK) & Twelve Data (BYOK):</strong>{' '}
                  {t('Loaded strictly through each user’s own authorized API credentials.', 'โหลดข้อมูลเฉพาะผ่านคีย์ API ส่วนตัวที่ผู้ใช้ลงทะเบียนเองเท่านั้น')}
                </li>
                <li>
                  <strong>Binance Public API & Swissquote Public Reference BBO:</strong>{' '}
                  {t('Public reference quotes displayed for informational basis and spread reference only; not a commercial redistribution feed and not affiliated with Swissquote or Binance.', 'ราคาอ้างอิงสาธารณะเพื่อประกอบการวิเคราะห์เบซิสและสเปรดเท่านั้น ไม่ใช่ฟีดเชิงพาณิชย์ที่จำหน่ายต่อ และไม่ได้มีความเกี่ยวข้องอย่างเป็นทางการกับ Swissquote หรือ Binance')}
                </li>
              </ul>
            </div>
          )}
        </div>
      </div>
    </DeskDialog>
  );
};
