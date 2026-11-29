import { useEffect, useId, useState } from 'react';
import { Activity, Database, KeyRound, X } from 'lucide-react';
import { auth } from '../services/firebase';
import {
  AI_HEADERS, AI_MODEL_BADGES, AI_MODEL_CATALOG, asRecord, buildDatabentoRequestHeaders, buildDeskAiRequestHeaders,
  buildTwelveDataRequestHeaders, getActiveDeskAiStatus, getAiProviderConnectionState, isDatabentoConnected,
  isTwelveDataConnected, maskCredential, normalizeAiModel, normalizeAiProvider,
  type AiProvider, type PlatformAiRole, type ProviderConnectionState,
} from '../utils/aiProviderConfig';
import {
  loadByokCredentials, saveByokCredentials, useByokCredentials, type ByokCredentials,
} from '../utils/byokStorage';
import { deskText, type DeskLanguage } from '../utils/deskI18n';
import { DeskDialog } from './DeskDialog';
import './AiAndDataKeysCard.css';

const PROVIDER_LABELS: Record<AiProvider, string> = {
  platform: 'Platform Sovereign Gemini',
  google: 'Google Gemini BYOK',
  openrouter: 'OpenRouter API',
  codex_oauth: 'OpenAI API (Official BYOK)',
};

const PROVIDER_SHORT_LABELS: Record<AiProvider, string> = {
  platform: 'Platform Gemini',
  google: 'Google Gemini',
  openrouter: 'OpenRouter',
  codex_oauth: 'OpenAI API',
};

function connectionStateLabel(state: ProviderConnectionState, t: Translate): string {
  if (state === 'connected') return t('Connected', 'เชื่อมต่อแล้ว');
  if (state === 'expired') return t('Expired', 'หมดอายุ');
  if (state === 'unavailable') return t('Unavailable', 'ไม่พร้อมใช้งาน');
  return t('Not connected', 'ยังไม่เชื่อม');
}

interface CardProps {
  uid: string | null;
  lang: DeskLanguage;
}

type Translate = (en: string, th: string) => string;
type PlatformStatus = { platformEligible: boolean; platformConfigured: boolean; role: PlatformAiRole };

async function verifyKey(headers: Record<string, string>): Promise<boolean> {
  if (!headers[AI_HEADERS.key] && !headers[AI_HEADERS.databento] && !headers[AI_HEADERS.twelveData]) return false;
  const response = await fetch('/api/ai/byok/verify', {
    method: 'POST', headers, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(12_000),
  });
  return response.ok;
}

function KeyField({ label, saved, hint, t, onSave, onClear, onVerify }: {
  label: string;
  saved?: string;
  hint: string;
  t: Translate;
  onSave: (key: string) => boolean;
  onClear: () => boolean;
  onVerify: (key: string) => Promise<boolean>;
}) {
  const [value, setValue] = useState('');
  const [feedback, setFeedback] = useState('');
  const [checking, setChecking] = useState(false);
  const id = useId();
  const key = value.trim();
  async function verify() {
    setChecking(true);
    setFeedback('');
    try {
      const accepted = await onVerify(key || saved || '');
      setFeedback(accepted ? t('Credential verified.', 'ยืนยันข้อมูลรับรองแล้ว') : t('The provider could not verify this key.', 'ผู้ให้บริการไม่สามารถยืนยันคีย์นี้ได้'));
    } catch {
      setFeedback(t('Verification is unavailable. Try again.', 'ไม่สามารถตรวจสอบได้ ลองอีกครั้ง'));
    } finally {
      setChecking(false);
    }
  }
  return (
    <div className="byok-field">
      <label htmlFor={id}>{label}</label>
      <input id={id} className="inp mono" type="password" value={value} autoComplete="off" spellCheck={false}
        placeholder={maskCredential(saved) || hint} maxLength={8_000} disabled={checking}
        onChange={event => { setValue(event.target.value); setFeedback(''); }} />
      <div className="byok-actions">
        <button type="button" className="btn sm primary" disabled={!key || checking} onClick={() => {
          const savedOk = onSave(key);
          if (savedOk) setValue('');
          setFeedback(savedOk ? t('Saved on this browser.', 'บันทึกในเบราว์เซอร์นี้แล้ว') : t('Check the key format and browser storage.', 'ตรวจสอบรูปแบบคีย์และพื้นที่เก็บข้อมูลของเบราว์เซอร์'));
        }}>{t('Save key', 'บันทึกคีย์')}</button>
        <button type="button" className="btn sm" disabled={(!key && !saved) || checking} onClick={() => void verify()}>
          {checking ? t('Verifying…', 'กำลังตรวจสอบ…') : t('Verify', 'ตรวจสอบ')}
        </button>
        <button type="button" className="btn sm" disabled={(!saved && !key) || checking} onClick={() => {
          const removed = !saved || onClear();
          setValue('');
          setFeedback(removed ? t('Key cleared.', 'ล้างคีย์แล้ว') : t('Could not update browser storage.', 'ไม่สามารถอัปเดตข้อมูลในเบราว์เซอร์ได้'));
        }}>{t('Clear', 'ล้าง')}</button>
      </div>
      {feedback && <span className="byok-feedback" role="status">{feedback}</span>}
    </div>
  );
}

const OPENROUTER_VENDOR_LABELS: Readonly<Record<string, string>> = {
  google: 'Google Gemini',
  openai: 'OpenAI',
  anthropic: 'Anthropic Claude',
  'x-ai': 'xAI Grok',
  deepseek: 'DeepSeek',
  qwen: 'Alibaba Qwen',
  openrouter: 'OpenRouter',
};

function formatModelOptionLabel(item: string, t: Translate): string {
  if (item === 'auto') return t('Auto · Decision-1', 'อัตโนมัติ · Decision-1');
  const badge = AI_MODEL_BADGES[item];
  return badge ? `${item} · ${badge}` : item;
}

function groupOpenRouterModels(catalog: readonly string[]): Array<{ vendor: string; label: string; models: string[] }> {
  const groups = new Map<string, string[]>();
  for (const item of catalog) {
    const vendor = item.split('/')[0] ?? 'other';
    const list = groups.get(vendor) ?? [];
    list.push(item);
    groups.set(vendor, list);
  }
  return [...groups.entries()].map(([vendor, models]) => ({
    vendor,
    label: OPENROUTER_VENDOR_LABELS[vendor] ?? vendor,
    models,
  }));
}

function ModelPicker({ provider, model, t, onSave }: {
  provider: AiProvider; model: string; t: Translate; onSave: (model: string) => boolean;
}) {
  const catalog: readonly string[] = AI_MODEL_CATALOG[provider];
  const [editingCustom, setEditingCustom] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [feedback, setFeedback] = useState('');
  const preset = catalog.includes(model);
  const custom = editingCustom || !preset;
  const customModel = draft ?? (preset ? '' : model);
  return (
    <div className="byok-field">
      <label>
        {t('Model', 'โมเดล')}
        <select className="inp mono" value={custom ? '_custom' : model} onChange={event => {
          const next = event.target.value;
          setEditingCustom(next === '_custom');
          setDraft(null);
          setFeedback(next === '_custom' || onSave(next) ? '' : t('Could not save the model.', 'บันทึกโมเดลไม่สำเร็จ'));
        }}>
          {provider === 'openrouter'
            ? groupOpenRouterModels(catalog).map(group => (
                <optgroup key={group.vendor} label={group.label}>
                  {group.models.map(item => (
                    <option key={item} value={item}>{formatModelOptionLabel(item, t)}</option>
                  ))}
                </optgroup>
              ))
            : catalog.map(item => (
                <option key={item} value={item}>{formatModelOptionLabel(item, t)}</option>
              ))}
          {provider !== 'platform' && <option value="_custom">{t('Custom model ID', 'ระบุ ID โมเดลเอง')}</option>}
        </select>
      </label>
      {custom && <div className="byok-actions">
        <input className="inp mono" aria-label={t('Custom model ID', 'ID โมเดลที่กำหนดเอง')} value={customModel}
          maxLength={128} autoComplete="off" spellCheck={false} onChange={event => setDraft(event.target.value)} />
        <button className="btn sm primary" type="button" disabled={!customModel.trim()} onClick={() => {
          const valid = normalizeAiModel(provider, customModel);
          const saved = valid && onSave(valid);
          if (saved) setDraft(null);
          setFeedback(saved ? t('Model saved.', 'บันทึกโมเดลแล้ว') : t('Check the model ID and browser storage.', 'ตรวจสอบ ID โมเดลและพื้นที่เก็บข้อมูลของเบราว์เซอร์'));
        }}>{t('Save model', 'บันทึกโมเดล')}</button>
      </div>}
      {feedback && <span className="byok-feedback" role="status">{feedback}</span>}
    </div>
  );
}

export function AiAndDataKeysCard({ uid, lang }: CardProps) {
  return <ScopedAiAndDataKeysCard key={uid === null ? 'guest' : `user:${uid}`} uid={uid} lang={lang} />;
}

function ScopedAiAndDataKeysCard({ uid, lang }: CardProps) {
  const t: Translate = (en, th) => deskText(lang, en, th);
  const credentials = useByokCredentials(uid);
  const [status, setStatus] = useState<PlatformStatus | null>(null);
  const [statusFailed, setStatusFailed] = useState(false);
  const [storageError, setStorageError] = useState(false);
  useEffect(() => {
    let activeRequest: AbortController | undefined;
    async function loadStatus() {
      activeRequest?.abort();
      const controller = new AbortController();
      activeRequest = controller;
      try {
        const user = auth.currentUser;
        const token = user && user.uid === uid ? await user.getIdToken().catch(() => undefined) : undefined;
        const response = await fetch('/api/ai/provider-status', {
          headers: buildDeskAiRequestHeaders(undefined, token),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]), redirect: 'error', cache: 'no-store',
        });
        const data = asRecord(await response.json());
        if (!response.ok || typeof data?.platformEligible !== 'boolean') throw new Error();
        const role = data.role === 'ADMIN' || data.role === 'FOUNDER' || data.role === 'LIFETIME' ? data.role : null;
        if (!controller.signal.aborted) {
          setStatus({ platformEligible: data.platformEligible, platformConfigured: data.platformConfigured === true, role });
          setStatusFailed(false);
        }
      } catch {
        if (!controller.signal.aborted) {
          setStatus(null);
          setStatusFailed(true);
        }
      }
    }
    void loadStatus();
    window.addEventListener('focus', loadStatus);
    return () => { activeRequest?.abort(); window.removeEventListener('focus', loadStatus); };
  }, [uid]);

  function update(patch: Partial<ByokCredentials>) {
    if ((auth.currentUser?.uid ?? null) !== uid) return false;
    const saved = saveByokCredentials(uid, { ...loadByokCredentials(uid), ...patch });
    setStorageError(!saved);
    return saved;
  }

  const eligible = status?.platformEligible === true;
  const provider = credentials.provider === 'platform' && !eligible
    ? undefined : credentials.provider ?? (eligible && status.platformConfigured ? 'platform' : undefined);
  const role = status?.role;
  const roleLabel = role === 'FOUNDER' ? t('Founder eligible', 'ผู้ก่อตั้งมีสิทธิ์')
    : role === 'ADMIN' ? t('Admin eligible', 'ผู้ดูแลมีสิทธิ์')
    : role === 'LIFETIME' ? t('Lifetime eligible', 'บัญชี Lifetime มีสิทธิ์')
    : statusFailed ? t('Platform status unavailable', 'ตรวจสอบสิทธิ์แพลตฟอร์มไม่ได้')
    : status ? t('BYOK required', 'ต้องใช้คีย์ของคุณ') : t('Checking platform access…', 'กำลังตรวจสอบสิทธิ์แพลตฟอร์ม…');
  const providerOptions: AiProvider[] = eligible
    ? ['platform', 'google', 'openrouter', 'codex_oauth'] : ['google', 'openrouter', 'codex_oauth'];
  const platformInfo = status ? { eligible: status.platformEligible, configured: status.platformConfigured } : null;
  const providerStates: Record<AiProvider, ProviderConnectionState> = {
    platform: getAiProviderConnectionState('platform', credentials, platformInfo),
    google: getAiProviderConnectionState('google', credentials, platformInfo),
    openrouter: getAiProviderConnectionState('openrouter', credentials, platformInfo),
    codex_oauth: getAiProviderConnectionState('codex_oauth', credentials, platformInfo),
  };
  const databentoState: ProviderConnectionState = isDatabentoConnected(credentials.databentoKey) ? 'connected' : 'disconnected';
  const twelveDataState: ProviderConnectionState = isTwelveDataConnected(credentials.twelveDataKey) ? 'connected' : 'disconnected';
  return (
    <section className="card byok-card">
      <header className="byok-heading">
        <div>
          <h2 className="card-title desk-icon-title"><KeyRound size={17} aria-hidden="true" />{t('AI & Data Keys', 'คีย์ AI และข้อมูล')}</h2>
          <p>{t('Credentials are saved in this browser for the current Desk account or guest profile.', 'คีย์จะถูกบันทึกในเบราว์เซอร์นี้สำหรับบัญชี Desk หรือโปรไฟล์ผู้เยี่ยมชมปัจจุบัน')}</p>
        </div>
        <span className="byok-access" data-eligible={eligible} role="status">{roleLabel}</span>
      </header>
      <div className="byok-status-strip" aria-label={t('Provider connection status', 'สถานะการเชื่อมต่อผู้ให้บริการ')}>
        {providerOptions.map(value => {
          const state = providerStates[value];
          const isActive = provider === value;
          return (
            <button
              key={value}
              type="button"
              className="byok-status-chip"
              data-state={state}
              data-active={isActive}
              aria-pressed={isActive}
              onClick={() => { update({ provider: value }); }}
            >
              <span className="byok-status-chip-top">
                <span className="byok-status-dot" data-state={state} aria-hidden="true" />
                <span className="byok-status-name">{PROVIDER_SHORT_LABELS[value]}</span>
                {isActive && <span className="byok-status-active">{t('Active', 'ใช้งานอยู่')}</span>}
              </span>
              <span className="byok-status-text" data-state={state}>
                {connectionStateLabel(state, t)}
              </span>
            </button>
          );
        })}
      </div>
      <div className="byok-grid">
        <div className="byok-provider">
          <label className="byok-field">
            {t('AI provider', 'ผู้ให้บริการ AI')}
            <select className="inp" value={provider ?? ''} onChange={event => {
              const next = normalizeAiProvider(event.target.value);
              if (next) update({ provider: next });
            }}>
              <option value="" disabled>{t('Choose a provider', 'เลือกผู้ให้บริการ')}</option>
              {providerOptions.map(value => (
                <option key={value} value={value}>
                  {`${PROVIDER_LABELS[value]} · ${connectionStateLabel(providerStates[value], t)}`}
                </option>
              ))}
            </select>
          </label>
          {provider && <ModelPicker key={provider} provider={provider} t={t}
            model={credentials.models[provider] ?? AI_MODEL_CATALOG[provider][0]}
            onSave={model => update({ provider, models: { ...loadByokCredentials(uid).models, [provider]: model } })} />}
          {provider === 'platform' && !status?.platformConfigured &&
            <p className="byok-feedback">{t('Platform Gemini is currently unavailable.', 'ขณะนี้ Gemini ของแพลตฟอร์มไม่พร้อมใช้งาน')}</p>}
          {(provider === 'google' || provider === 'openrouter' || provider === 'codex_oauth') && <KeyField key={provider} t={t}
            label={
              provider === 'google'
                ? t('Google AI Studio key', 'คีย์ Google AI Studio')
                : provider === 'openrouter'
                  ? t('OpenRouter API key', 'คีย์ OpenRouter API')
                  : t('OpenAI API key (Official BYOK)', 'คีย์ OpenAI API (BYOK อย่างเป็นทางการ)')
            }
            hint={provider === 'google' ? 'AIza…' : provider === 'openrouter' ? 'sk-or-v1-…' : 'sk-…'}
            saved={provider === 'google' ? credentials.googleKey : provider === 'openrouter' ? credentials.openrouterKey : credentials.openAiKey}
            onClear={() => update(provider === 'google' ? { googleKey: undefined } : provider === 'openrouter' ? { openrouterKey: undefined } : { openAiKey: undefined })}
            onSave={key => Boolean(buildDeskAiRequestHeaders({ provider, key })[AI_HEADERS.key]) &&
              update(provider === 'google' ? { provider, googleKey: key } : provider === 'openrouter' ? { provider, openrouterKey: key } : { provider, openAiKey: key })}
            onVerify={key => verifyKey(buildDeskAiRequestHeaders({ provider, key }))} />}
          {(provider === 'openrouter' || provider === 'codex_oauth') &&
            <p className="byok-feedback">{t('This provider handles text via official API keys. Cloud voice and Live use a Google Gemini key.', 'ผู้ให้บริการนี้ใช้คีย์ API อย่างเป็นทางการสำหรับข้อความ ส่วนเสียงบนคลาวด์และ Live ใช้คีย์ Google Gemini')}</p>}
        </div>
        <div className="byok-data-stack">
          <div className="byok-databento">
            <div className="byok-databento-head">
              <h3><Database size={15} aria-hidden="true" /> Databento</h3>
              <span className="byok-status-pill" data-state={databentoState}>
                <span className="byok-status-dot" data-state={databentoState} aria-hidden="true" />
                {connectionStateLabel(databentoState, t)}
              </span>
            </div>
            <p>{t('Your personal key for the official COMEX GLBX.MDP3 data bridge.', 'คีย์ส่วนตัวสำหรับเชื่อมต่อข้อมูล COMEX GLBX.MDP3 อย่างเป็นทางการ')}</p>
            <KeyField t={t} label={t('Databento API key', 'คีย์ Databento API')} hint="db-…" saved={credentials.databentoKey}
              onClear={() => update({ databentoKey: undefined })}
              onSave={key => Boolean(buildDatabentoRequestHeaders(key)[AI_HEADERS.databento]) && update({ databentoKey: key })}
              onVerify={key => verifyKey(buildDatabentoRequestHeaders(key))} />
          </div>
          <div className="byok-databento">
            <div className="byok-databento-head">
              <h3><Activity size={15} aria-hidden="true" /> Twelve Data</h3>
              <span className="byok-status-pill" data-state={twelveDataState}>
                <span className="byok-status-dot" data-state={twelveDataState} aria-hidden="true" />
                {connectionStateLabel(twelveDataState, t)}
              </span>
            </div>
            <p>{t('BYOK · Real-Tick WebSocket & official OHLCV for XAUUSD, FX & Indices.', 'BYOK · WebSocket ทิกจริงและแท่งเทียนทางการสำหรับ XAUUSD, FX และดัชนี')}</p>
            <KeyField
              t={t}
              label={t('Twelve Data API Key (BYOK · Real-Tick WebSocket for XAUUSD, FX & Indices)', 'คีย์ Twelve Data API (BYOK · Real-Tick WebSocket สำหรับ XAUUSD, FX และดัชนี)')}
              hint="16–64 chars…"
              saved={credentials.twelveDataKey}
              onClear={() => update({ twelveDataKey: undefined })}
              onSave={key => Boolean(buildTwelveDataRequestHeaders(key)[AI_HEADERS.twelveData]) && update({ twelveDataKey: key })}
              onVerify={key => verifyKey(buildTwelveDataRequestHeaders(key))}
            />
          </div>
        </div>
      </div>
      {storageError && <p className="byok-feedback" role="alert">{t('Could not save these settings in the browser.', 'บันทึกการตั้งค่าในเบราว์เซอร์ไม่สำเร็จ')}</p>}
    </section>
  );
}

export function AiAndDataKeysDialogButton({
  uid,
  lang,
  buttonLabel,
  statusScope = 'ai',
  platformAccessAllowed = false,
  statusOverride,
  isPrimaryTrigger = true,
}: CardProps & {
  buttonLabel?: string;
  statusScope?: 'ai' | 'databento' | 'twelvedata';
  platformAccessAllowed?: boolean;
  statusOverride?: ProviderConnectionState;
  isPrimaryTrigger?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const credentials = useByokCredentials(uid);
  const t: Translate = (en, th) => deskText(lang, en, th);
  const label = t('API Keys (BYOK)', 'คีย์ API (BYOK)');
  const statusState: ProviderConnectionState = statusOverride ?? (statusScope === 'databento'
    ? (isDatabentoConnected(credentials.databentoKey) ? 'connected' : 'disconnected')
    : statusScope === 'twelvedata'
      ? (isTwelveDataConnected(credentials.twelveDataKey) ? 'connected' : 'disconnected')
      : getActiveDeskAiStatus(credentials, uid, undefined, platformAccessAllowed).state);
  const statusCopy = statusScope === 'ai' && statusState === 'disconnected' && uid && !platformAccessAllowed
    ? t('BYOK required', 'ต้องใช้คีย์ของคุณ')
    : connectionStateLabel(statusState, t);
  return <>
    <button
      type="button"
      className="btn xs byok-trigger-btn"
      data-byok-trigger={isPrimaryTrigger ? 'true' : undefined}
      data-state={statusState}
      title={`${buttonLabel ?? label} · ${statusCopy}`}
      onClick={() => setOpen(true)}
    >
      <span className="desk-conn-dot" data-state={statusState} aria-hidden="true" />
      <KeyRound size={13} aria-hidden="true" />
      <span>{buttonLabel ?? label}</span>
    </button>
    {open && <DeskDialog label={label} onClose={() => setOpen(false)} panelClassName="byok-dialog">
      <AiAndDataKeysCard uid={uid} lang={lang} />
      <button
        type="button"
        className="btn xs byok-close"
        aria-label={t('Close', 'ปิด')}
        onClick={(event) => {
          event.stopPropagation();
          setOpen(false);
        }}
      >
        <X size={16} aria-hidden="true" />
      </button>
    </DeskDialog>}
  </>;
}
