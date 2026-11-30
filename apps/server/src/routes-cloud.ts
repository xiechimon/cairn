import { cloudConnectStartBodySchema } from '@cairn/shared';
import type { Hono } from 'hono';
import type { AppContext } from './context.js';
import { parseWith } from './lib/errors.js';
import { requestOrigin } from './lib/request-origin.js';
import { requireOwnerCaller } from './lib/token-auth.js';
import { jsonBody } from './routes-helpers.js';
import {
  type CloudAccountDeps,
  type CloudPkceEntry,
  completeCloudCallback,
  disconnectCloudAccount,
  getCloudStatus,
  openCloudBillingPortal,
  startCloudCheckout,
  startCloudConnect,
} from './services/cloud-account.js';

export function registerCloudRoutes(app: Hono, ctx: AppContext): void {
  const pkceStates = ctx.cloudPkceStates ?? new Map<string, CloudPkceEntry>();
  const deps = (): CloudAccountDeps => ({
    cloudUrl: ctx.cloudUrl ?? null,
    dataDir: ctx.dataDir ?? ctx.homeDir,
    secretBox: ctx.secretBox,
    pkceStates,
    ...(ctx.cloudFetch !== undefined ? { cloudFetch: ctx.cloudFetch } : {}),
  });

  app.get('/api/cloud/status', async (c) => {
    requireOwnerCaller(c, ctx.authToken);
    c.header('cache-control', 'no-store');
    return c.json(await getCloudStatus(deps()));
  });

  app.post('/api/cloud/connect/start', async (c) => {
    requireOwnerCaller(c, ctx.authToken);
    c.header('cache-control', 'no-store');
    const rawBody = await jsonBody(c);
    const body = rawBody === null ? {} : parseWith(cloudConnectStartBodySchema, rawBody, 'body');
    const origin = requestOrigin(c, ctx.webOrigin, ctx.trustedProxies);
    return c.json(startCloudConnect(deps(), { origin, body }));
  });

  app.get('/api/cloud/callback', async (c) => {
    c.header('cache-control', 'no-store');
    c.header('referrer-policy', 'no-referrer');
    const outcome = await completeCloudCallback(deps(), {
      code: c.req.query('code'),
      state: c.req.query('state'),
      error: c.req.query('error'),
    });
    if (outcome.kind === 'html') {
      c.header('x-frame-options', 'DENY');
      c.header(
        'content-security-policy',
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      );
      return c.html(outcome.html, outcome.status as 200 | 400);
    }
    return c.redirect(outcome.location, 302);
  });

  app.post('/api/cloud/checkout', async (c) => {
    requireOwnerCaller(c, ctx.authToken);
    c.header('cache-control', 'no-store');
    return c.json(await startCloudCheckout(deps()));
  });

  app.post('/api/cloud/billing-portal', async (c) => {
    requireOwnerCaller(c, ctx.authToken);
    c.header('cache-control', 'no-store');
    return c.json(await openCloudBillingPortal(deps()));
  });

  app.post('/api/cloud/disconnect', async (c) => {
    requireOwnerCaller(c, ctx.authToken);
    c.header('cache-control', 'no-store');
    await disconnectCloudAccount(deps());
    return c.json({ ok: true });
  });
}
