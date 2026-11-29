import { useMemo, useSyncExternalStore } from 'react';

export const CONSENT_STORAGE_NAME = 'tallynx.consent.v1';
const CONSENT_CHANGED_EVENT = 'tallynx-consent-changed';

export interface ConsentPreferences {
  decided: boolean;
  analytics: boolean;
  updatedAt?: string;
}

export const DEFAULT_CONSENT_PREFERENCES: ConsentPreferences = {
  decided: false,
  analytics: false,
};

type LocalStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function readRawConsent(storage?: LocalStore): string | null {
  try {
    return (storage ?? globalThis.localStorage)?.getItem(CONSENT_STORAGE_NAME) ?? null;
  } catch {
    return null;
  }
}

export function parseConsentPreferences(raw: string | null): ConsentPreferences {
  if (!raw) return DEFAULT_CONSENT_PREFERENCES;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return DEFAULT_CONSENT_PREFERENCES;
    }
    const obj = parsed as Record<string, unknown>;
    const decided = obj.decided === true;
    const analytics = decided && obj.analytics === true;
    const updatedAt = typeof obj.updatedAt === 'string' && obj.updatedAt.length <= 64 ? obj.updatedAt : undefined;
    return updatedAt ? { decided, analytics, updatedAt } : { decided, analytics };
  } catch {
    return DEFAULT_CONSENT_PREFERENCES;
  }
}

export function loadConsentPreferences(storage?: LocalStore): ConsentPreferences {
  return parseConsentPreferences(readRawConsent(storage));
}

export function saveConsentPreferences(
  prefs: Pick<ConsentPreferences, 'decided' | 'analytics'>,
  storage?: LocalStore,
): ConsentPreferences {
  const next: ConsentPreferences = {
    decided: Boolean(prefs.decided),
    analytics: Boolean(prefs.decided && prefs.analytics),
    updatedAt: new Date().toISOString(),
  };
  try {
    const target = storage ?? globalThis.localStorage;
    target?.setItem(CONSENT_STORAGE_NAME, JSON.stringify(next));
    if (!storage && typeof window !== 'undefined') {
      window.dispatchEvent(new Event(CONSENT_CHANGED_EVENT));
    }
  } catch {
    // Ignore restricted browser storage errors.
  }
  return next;
}

export function resetConsentPreferences(storage?: LocalStore): void {
  try {
    const target = storage ?? globalThis.localStorage;
    target?.removeItem(CONSENT_STORAGE_NAME);
    if (!storage && typeof window !== 'undefined') {
      window.dispatchEvent(new Event(CONSENT_CHANGED_EVENT));
    }
  } catch {
    // Ignore restricted browser storage errors.
  }
}

function subscribeConsent(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === CONSENT_STORAGE_NAME) {
      listener();
    }
  };
  window.addEventListener(CONSENT_CHANGED_EVENT, listener);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(CONSENT_CHANGED_EVENT, listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function useConsentPreferences(): ConsentPreferences {
  const raw = useSyncExternalStore(subscribeConsent, () => readRawConsent(), () => null);
  return useMemo(() => parseConsentPreferences(raw), [raw]);
}
