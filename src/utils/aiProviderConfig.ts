export const AI_HEADERS = {
  provider: 'X-TallyNX-AI-Provider',
  model: 'X-TallyNX-AI-Model',
  key: 'X-TallyNX-AI-Key',
  databento: 'X-TallyNX-Databento-Key',
  twelveData: 'X-TallyNX-TwelveData-Key',
} as const;

export const AI_MODEL_CATALOG = {
  platform: [
    'auto',
    'gemini-4-neon',
    'gemini-4-carbon',
    'gemini-4-argon',
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemma-4-31b-it',
    'gemma-4-26b-a4b-it',
  ],
  google: [
    'gemini-4-neon',
    'gemini-4-carbon',
    'gemini-4-argon',
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemma-4-31b-it',
    'gemma-4-26b-a4b-it',
  ],
  openrouter: [
    'google/gemini-4-neon',
    'google/gemini-4-carbon',
    'google/gemini-4-argon',
    'google/gemini-4-hydrogen',
    'google/gemini-3.8-flash',
    'openai/gpt-6.2-astra',
    'openai/gpt-6.2-sol',
    'openai/gpt-5.4',
    'openai/o3',
    'anthropic/claude-opus-5.5',
    'anthropic/claude-sonnet-5.5',
    'anthropic/claude-haiku-5.5',
    'anthropic/claude-fable-5.2',
    'anthropic/claude-sonnet-4',
    'x-ai/grok-4.7',
    'x-ai/grok-4.6',
    'x-ai/grok-4',
    'deepseek/deepseek-v4.1-flash',
    'deepseek/deepseek-v4-pro',
    'deepseek/deepseek-r1',
    'qwen/qwen4-max',
    'qwen/qwen3.8-max-prime',
    'qwen/qwen3-next-80b-a3b-instruct',
    'openrouter/auto',
  ],
  codex_oauth: [
    'gpt-6.2-astra',
    'gpt-6.2-sol',
    'gpt-6.1-sol',
    'gpt-5.4',
    'o3',
  ],
} as const;

export const AI_MODEL_BADGES: Readonly<Record<string, string>> = {
  'gemini-4-neon': 'Frontier · Fast',
  'gemini-4-carbon': 'Flagship · Deep',
  'gemini-4-argon': 'Frontier · Balanced',
  'gemini-4-hydrogen': 'Workhorse · Free Tier',
  'gemini-3.8-flash': 'Flash · 1M',
  'gemini-3.5-flash-lite': 'Lite · Balanced',
  'gemini-3.1-flash-lite': 'Lite · Ultra-Fast',
  'gemma-4-31b-it': 'Open · 31B',
  'gemma-4-26b-a4b-it': 'Open · 26B MoE',
  'gpt-6.2-astra': 'Flagship',
  'gpt-6.2-sol': 'Balanced',
  'gpt-6.1-sol': 'Fast',
  'gpt-5.4': 'Legacy Frontier',
  'o3': 'Reasoning',
  'google/gemini-4-neon': 'Frontier · Fast',
  'google/gemini-4-carbon': 'Flagship · Deep',
  'google/gemini-4-argon': 'Frontier · Balanced',
  'google/gemini-4-hydrogen': 'Workhorse · 1M',
  'google/gemini-3.8-flash': 'Flash · 1M',
  'openai/gpt-6.2-astra': 'Flagship',
  'openai/gpt-6.2-sol': 'Balanced',
  'openai/gpt-5.4': 'Legacy Frontier',
  'openai/o3': 'Reasoning',
  'anthropic/claude-opus-5.5': 'Flagship',
  'anthropic/claude-sonnet-5.5': 'Balanced',
  'anthropic/claude-haiku-5.5': 'Fast',
  'anthropic/claude-fable-5.2': 'Creative · Reasoning',
  'anthropic/claude-sonnet-4': 'Legacy',
  'x-ai/grok-4.7': 'Flagship',
  'x-ai/grok-4.6': 'Balanced',
  'x-ai/grok-4': 'Standard',
  'deepseek/deepseek-v4.1-flash': 'Fast · Reasoning',
  'deepseek/deepseek-v4-pro': 'Flagship',
  'deepseek/deepseek-r1': 'Reasoning',
  'qwen/qwen4-max': 'Flagship',
  'qwen/qwen3.8-max-prime': 'Balanced',
  'qwen/qwen3-next-80b-a3b-instruct': 'MoE · 80B',
  'openrouter/auto': 'Auto Router',
};

export type AiProvider = keyof typeof AI_MODEL_CATALOG;
export type ByokProvider = Exclude<AiProvider, 'platform'>;
export type PlatformAiRole = 'FOUNDER' | 'ADMIN' | 'LIFETIME' | null;
export type ProviderConnectionState = 'connected' | 'expired' | 'disconnected' | 'unavailable';

export interface ProviderStatusInput {
  googleKey?: string;
  openrouterKey?: string;
  openAiKey?: string;
  databentoKey?: string;
  twelveDataKey?: string;
}

export function getAiProviderConnectionState(
  provider: AiProvider,
  credentials: ProviderStatusInput,
  platform?: { eligible: boolean; configured: boolean } | null,
): ProviderConnectionState {
  if (provider === 'platform') {
    if (!platform) return 'disconnected';
    if (!platform.eligible) return 'disconnected';
    return platform.configured ? 'connected' : 'unavailable';
  }
  if (provider === 'google') {
    return credentials.googleKey && isByokKeyFormat('google', credentials.googleKey) ? 'connected' : 'disconnected';
  }
  if (provider === 'openrouter') {
    return credentials.openrouterKey && isByokKeyFormat('openrouter', credentials.openrouterKey) ? 'connected' : 'disconnected';
  }
  return credentials.openAiKey && isOpenAiApiKey(credentials.openAiKey) ? 'connected' : 'disconnected';
}

export function isDatabentoConnected(key: string | undefined): boolean {
  return Boolean(buildDatabentoRequestHeaders(key)[AI_HEADERS.databento]);
}

export function isTwelveDataConnected(key: string | undefined): boolean {
  return Boolean(buildTwelveDataRequestHeaders(key)[AI_HEADERS.twelveData]);
}

export function getActiveDeskAiStatus(
  credentials: ProviderStatusInput & { provider?: AiProvider },
  uid: string | null | undefined,
  _now = Date.now(),
  platformAccessAllowed = false,
): { provider: AiProvider | null; state: ProviderConnectionState } {
  const provider = credentials.provider ?? null;
  if (provider === 'google' || provider === 'openrouter' || provider === 'codex_oauth') {
    return {
      provider,
      state: getAiProviderConnectionState(provider, credentials, null),
    };
  }
  if (provider === 'platform') {
    return { provider: 'platform', state: uid && platformAccessAllowed ? 'connected' : 'disconnected' };
  }
  // No explicit provider selected yet: check whether any personal key is saved, or an eligible platform account.
  for (const candidate of ['google', 'codex_oauth', 'openrouter'] as const) {
    const state = getAiProviderConnectionState(candidate, credentials, null);
    if (state === 'connected') return { provider: candidate, state };
  }
  if (uid && platformAccessAllowed) {
    return { provider: 'platform', state: 'connected' };
  }
  return { provider: null, state: 'disconnected' };
}

export interface AiRequestCredential {
  provider: AiProvider;
  key?: string;
  model?: string;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function normalizeAiProvider(value: unknown): AiProvider | undefined {
  if (typeof value !== 'string') return undefined;
  const provider = value.trim().toLowerCase();
  if (provider === 'gemini') return 'google';
  if (provider === 'openai' || provider === 'codex') return 'codex_oauth';
  return Object.hasOwn(AI_MODEL_CATALOG, provider) ? provider as AiProvider : undefined;
}

function looksLikeJwtSecret(value: string): boolean {
  return /^eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/.test(value);
}

export function normalizeAiModel(provider: AiProvider, value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  if (isOpenAiApiKey(id) || /^sk-or-v1-/i.test(id) || /^AIza[a-zA-Z0-9_-]{35}$/.test(id) || looksLikeJwtSecret(id)) return undefined;
  const model = id.toLowerCase();
  if (provider === 'platform') return AI_MODEL_CATALOG.platform.some(candidate => candidate === model) ? model : undefined;
  if (provider === 'google') {
    const googleModel = model.replace(/^models\//, '');
    return /^[a-z0-9][a-z0-9._-]{0,127}$/.test(googleModel) ? googleModel : undefined;
  }
  if (provider === 'openrouter') {
    return model.length <= 128 && /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*(?::[a-z0-9._-]+)?$/.test(model)
      ? model : undefined;
  }
  return /^[a-z0-9][a-z0-9._:-]{0,127}$/.test(model) ? model : undefined;
}

export function normalizeHeaderSecret(value: unknown, maxLength = 8_000): string | undefined {
  if (typeof value !== 'string' || /[^\x20-\x7e]/.test(value)) return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= maxLength && /^[!-~]+$/.test(trimmed) ? trimmed : undefined;
}

export function isOpenAiApiKey(key: string): boolean {
  return /^sk-(?!or-v1-)[a-zA-Z0-9_-]{12,}$/.test(key);
}

export function isByokKeyFormat(provider: ByokProvider, key: string): boolean {
  if (provider === 'google') return /^AIza[a-zA-Z0-9_-]{35}$/.test(key);
  if (provider === 'openrouter') return /^sk-or-v1-[a-zA-Z0-9_-]{16,}$/.test(key);
  return isOpenAiApiKey(key);
}

export function buildDeskAiRequestHeaders(credential?: AiRequestCredential, firebaseToken?: string | null): Record<string, string> {
  const headers: Record<string, string> = {};
  if (firebaseToken) headers.Authorization = `Bearer ${firebaseToken}`;
  if (!credential) return headers;
  const { provider } = credential;
  headers[AI_HEADERS.provider] = provider;
  const model = normalizeAiModel(provider, credential.model);
  if (model) headers[AI_HEADERS.model] = model;
  if (provider === 'platform') return headers;
  const key = normalizeHeaderSecret(credential.key);
  if (key && isByokKeyFormat(provider, key)) {
    headers[AI_HEADERS.key] = key;
  }
  return headers;
}

export function buildDatabentoRequestHeaders(key: unknown): Record<string, string> {
  const clean = normalizeHeaderSecret(key, 256);
  return clean && /^[a-zA-Z0-9_-]+$/.test(clean) ? { [AI_HEADERS.databento]: clean } : {};
}

export function buildTwelveDataRequestHeaders(key: unknown): Record<string, string> {
  const clean = normalizeHeaderSecret(key, 64);
  return clean && /^[a-zA-Z0-9_-]{16,64}$/.test(clean) ? { [AI_HEADERS.twelveData]: clean } : {};
}

export function maskCredential(value: string | undefined): string {
  return value ? '••••••••' : '';
}
