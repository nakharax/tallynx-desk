import React from 'react';
import { ShieldCheck } from 'lucide-react';
import { deskText, type DeskLanguage } from '../utils/deskI18n';
import { saveConsentPreferences, useConsentPreferences } from '../utils/consentStorage';

interface ConsentBannerProps {
  lang: DeskLanguage;
  onOpenPrivacy: () => void;
}

export const ConsentBanner: React.FC<ConsentBannerProps> = ({ lang, onOpenPrivacy }) => {
  const consent = useConsentPreferences();
  const t = (en: string, th: string) => deskText(lang, en, th);

  if (consent.decided) return null;

  return (
    <aside
      role="region"
      aria-label={t('Privacy and analytics consent', 'การตั้งค่าความเป็นส่วนตัวและคุกกี้')}
      style={{
        position: 'fixed',
        left: '16px',
        right: '16px',
        bottom: '16px',
        zIndex: 1100,
        maxWidth: '760px',
        margin: '0 auto',
        padding: '12px 16px',
        borderRadius: 'var(--radius-md, 12px)',
        background: 'var(--bg-surface-solid)',
        border: '1px solid var(--border-strong)',
        boxShadow: '0 12px 32px rgba(0, 0, 0, 0.24)',
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '12px',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', flex: '1 1 320px', minWidth: 0 }}>
        <ShieldCheck size={18} style={{ color: 'var(--emerald)', flexShrink: 0, marginTop: '2px' }} aria-hidden="true" />
        <div style={{ fontSize: '12px', lineHeight: 1.45, color: 'var(--text-secondary)' }}>
          <strong style={{ color: 'var(--text-primary)' }}>
            {t('Privacy & Telemetry Preferences (PDPA / GDPR)', 'ความเป็นส่วนตัวและการเก็บสถิติ (PDPA / GDPR)')}
          </strong>{' '}
          {t(
            'TallyNX uses essential local storage to run your risk workspace. Optional analytics (Vercel Analytics, Speed Insights, and aggregate traffic counters) remain disabled unless you accept.',
            'TallyNX ใช้พื้นที่เก็บข้อมูลในเครื่องที่จำเป็นต่อการทำงานของโต๊ะเทรด ส่วนการเก็บสถิติเพิ่มเติม (Vercel Analytics, Speed Insights และตัวนับผู้เข้าชมรวม) จะถูกปิดไว้จนกว่าคุณจะยินยอม'
          )}{' '}
          <button
            type="button"
            onClick={onOpenPrivacy}
            style={{
              background: 'transparent',
              border: 'none',
              padding: 0,
              color: 'var(--blue)',
              textDecoration: 'underline',
              cursor: 'pointer',
              fontSize: 'inherit',
            }}
          >
            {t('Privacy Policy', 'นโยบายความเป็นส่วนตัว')}
          </button>
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <button
          type="button"
          className="btn sm"
          onClick={() => saveConsentPreferences({ decided: true, analytics: false })}
        >
          {t('Essential Only', 'เฉพาะที่จำเป็น')}
        </button>
        <button
          type="button"
          className="btn sm primary"
          onClick={() => saveConsentPreferences({ decided: true, analytics: true })}
        >
          {t('Accept Analytics', 'ยอมรับ Analytics')}
        </button>
      </div>
    </aside>
  );
};
