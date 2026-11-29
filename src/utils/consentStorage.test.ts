import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONSENT_STORAGE_NAME,
  DEFAULT_CONSENT_PREFERENCES,
  loadConsentPreferences,
  parseConsentPreferences,
  resetConsentPreferences,
  saveConsentPreferences,
} from './consentStorage.ts';

test('consentStorage defaults to undecided with analytics disabled (PDPA/GDPR opt-in)', () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };

  assert.deepEqual(loadConsentPreferences(storage), DEFAULT_CONSENT_PREFERENCES);
  assert.equal(loadConsentPreferences(storage).decided, false);
  assert.equal(loadConsentPreferences(storage).analytics, false);

  // Analytics cannot be true if decided is false
  assert.deepEqual(parseConsentPreferences(JSON.stringify({ decided: false, analytics: true })), {
    decided: false,
    analytics: false,
  });

  // Essential Only saves decided=true, analytics=false
  saveConsentPreferences({ decided: true, analytics: false }, storage);
  assert.ok(store.has(CONSENT_STORAGE_NAME));
  const essential = loadConsentPreferences(storage);
  assert.equal(essential.decided, true);
  assert.equal(essential.analytics, false);

  // Accept Analytics saves decided=true, analytics=true
  saveConsentPreferences({ decided: true, analytics: true }, storage);
  const accepted = loadConsentPreferences(storage);
  assert.equal(accepted.decided, true);
  assert.equal(accepted.analytics, true);

  // Reset clears storage back to default undecided/disabled
  resetConsentPreferences(storage);
  assert.deepEqual(loadConsentPreferences(storage), DEFAULT_CONSENT_PREFERENCES);
});
