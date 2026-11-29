import express, { type RequestHandler } from 'express';
import {
  AI_HEADERS, AI_MODEL_CATALOG, asRecord, buildDatabentoRequestHeaders, buildTwelveDataRequestHeaders,
} from '../../src/utils/aiProviderConfig.js';
import { GEMINI_DECISION_MODEL, GEMINI_FLASH_LITE_31, GEMINI_FLASH_LITE_35, GEMINI_38_LIVE } from '../../src/utils/geminiOrchestrator.js';
import { aiRateSubject, readPersonalAiConnection, verifyPersonalAiConnection } from './byokProvider.js';
import type { PlatformAiPrivilege } from './platformPrivilege.js';

interface ByokRouterDependencies {
  resolvePlatformAiPrivilege: (authorization: string | undefined) => Promise<PlatformAiPrivilege>;
  isPlatformConfigured: () => boolean;
  checkDistributedRateLimit: (key: string, maxRequests?: number) => Promise<{ allowed: boolean; retryAfterSec: number }>;
  fetcher?: typeof fetch;
}

export function createByokRouter(deps: ByokRouterDependencies) {
  const router = express.Router();
  const fetcher = deps.fetcher ?? fetch;
  const limited = (name: string, maxRequests: number, handler: RequestHandler): RequestHandler => async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    try {
      const rate = await deps.checkDistributedRateLimit(`${name}:${aiRateSubject(req)}`, maxRequests);
      if (!rate.allowed) {
        res.set('Retry-After', String(rate.retryAfterSec));
        res.status(429).json({ ok: false, code: 'RATE_LIMITED', error: 'Too many requests. Try again later.' });
        return;
      }
      await handler(req, res, next);
    } catch {
      if (!res.headersSent) res.status(502).json({ ok: false, code: 'PROVIDER_UNAVAILABLE', error: 'The provider is temporarily unavailable.' });
    }
  };

  router.get('/ai/provider-status', limited('ai-status', 180, async (req, res) => {
    const privilege = await deps.resolvePlatformAiPrivilege(req.get('Authorization'));
    res.json({
      platformEligible: privilege.eligible,
      role: privilege.role,
      platformConfigured: privilege.eligible && deps.isPlatformConfigured(),
      defaults: {
        platform: {
          chat: 'auto', decision: GEMINI_DECISION_MODEL, fast: GEMINI_FLASH_LITE_31,
          risk: GEMINI_FLASH_LITE_35, live: GEMINI_38_LIVE,
        },
        google: AI_MODEL_CATALOG.google[0],
        openrouter: AI_MODEL_CATALOG.openrouter[0],
        codex_oauth: AI_MODEL_CATALOG.codex_oauth[0],
      },
    });
  }));

  router.post('/ai/byok/verify', limited('byok-verify', 40, async (req, res) => {
    const connection = readPersonalAiConnection(req);
    const dataKey = buildDatabentoRequestHeaders(req.get(AI_HEADERS.databento))[AI_HEADERS.databento];
    const twelveKey = buildTwelveDataRequestHeaders(req.get(AI_HEADERS.twelveData))[AI_HEADERS.twelveData];
    const checkDatabento = req.get(AI_HEADERS.databento) !== undefined;
    const checkTwelveData = req.get(AI_HEADERS.twelveData) !== undefined;
    const hasAiProvider = req.get(AI_HEADERS.provider) !== undefined;
    const activeKinds = Number(checkDatabento) + Number(checkTwelveData) + Number(hasAiProvider);
    if (
      activeKinds !== 1 ||
      (checkDatabento && !dataKey) ||
      (checkTwelveData && !twelveKey) ||
      (hasAiProvider && !connection)
    ) {
      res.status(400).json({ ok: false, code: 'INVALID_CREDENTIAL', error: 'Enter a valid credential for one provider.' });
      return;
    }
    let status: number;
    if (checkDatabento) {
      const response = await fetcher('https://hist.databento.com/v0/metadata.list_datasets', {
        headers: { Authorization: `Basic ${Buffer.from(`${dataKey}:`).toString('base64')}` },
        signal: AbortSignal.timeout(8_000),
        redirect: 'error',
      });
      status = response.status;
      await response.body?.cancel();
    } else if (checkTwelveData && twelveKey) {
      const response = await fetcher('https://api.twelvedata.com/api_usage', {
        headers: {
          Accept: 'application/json',
          Authorization: `apikey ${twelveKey}`,
        },
        signal: AbortSignal.timeout(8_000),
        redirect: 'error',
      });
      status = response.status;
      if (response.ok) {
        const body = asRecord(await response.json().catch(() => null));
        if (body?.status === 'error' || body?.code === 401 || body?.code === 403) {
          status = 401;
        }
      } else {
        await response.body?.cancel();
      }
    } else if (connection) {
      status = await verifyPersonalAiConnection(connection, fetcher);
    } else {
      return;
    }
    if (status < 200 || status >= 300) {
      const rejected = [400, 401, 403].includes(status);
      res.status(rejected ? 403 : status === 429 ? 429 : 502).json({
        ok: false, code: rejected ? 'INVALID_CREDENTIAL' : status === 429 ? 'RATE_LIMITED' : 'PROVIDER_UNAVAILABLE',
        error: rejected ? 'The provider rejected this credential.' : 'The provider could not verify this credential right now.',
      });
      return;
    }
    res.json({ ok: true, provider: checkDatabento ? 'databento' : checkTwelveData ? 'twelvedata' : connection?.provider });
  }));

  return router;
}
