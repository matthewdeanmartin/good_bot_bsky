import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import { readSchemaVersion } from './health';
import { oauthRoutes } from './mcp/oauth';
import { mcpRoutes } from './mcp/routes';
import { callback, clientMetadata } from './bsky/oauth';
import { read } from './bsky/read';
import { readOwnerConfig } from './owner/config';
import type { Deps } from './owner/routes';
import { ownerRoutes } from './owner/routes';

import { buildInfo } from './version';

export const defaultDeps: Deps = {
  read,
  fetch: (input, init) => fetch(input, init),
  now: () => Math.floor(Date.now() / 1000),
};

/**
 * Builds the good_bot HTTP app. Tests pass their own `fetch` (a fake Bluesky)
 * and clock.
 *
 * Kept out of src/index.ts on purpose: workerd treats every named export of the
 * entry module as an entrypoint and refuses to start if one isn't a handler.
 */
export function createApp(overrides: Partial<Deps> = {}): Hono<{ Bindings: Env }> {
  const deps: Deps = { ...defaultDeps, ...overrides };
  const app = new Hono<{ Bindings: Env }>();

  app.use('*', secureHeaders());

  app.get('/health', async (c) => {
    const schema = await readSchemaVersion(c.env.DB);
    const body = { ...buildInfo(c.env), schema };
    if (schema === null) {
      // Reachable but not usable: tell the operator to run `make d1-migrate`.
      return c.json({ status: 'degraded', reason: 'schema_missing', ...body }, 503);
    }
    return c.json({ status: 'ok', ...body });
  });

  // Bluesky fetches this to learn who is asking. Public by design.
  app.get('/oauth/bsky/client.json', async (c) => {
    const config = await readOwnerConfig(c.env);
    if (!config) return c.json({ error: 'owner_unconfigured' }, 503);
    return c.json(await clientMetadata(c.env.DB, config.masterKey, new URL(c.req.url).origin));
  });
  // Bluesky sends the owner's browser here. Only a one-time ticket goes on to
  // the console, and it is useless without the secret that browser kept.
  app.get('/oauth/bsky/callback', async (c) => {
    const config = await readOwnerConfig(c.env);
    if (!config) return c.json({ error: 'owner_unconfigured' }, 503);
    const result = await callback(
      { db: c.env.DB, master: config.masterKey, fetch: deps.fetch, now: deps.now() },
      new URL(c.req.url).searchParams,
    );
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    return c.redirect(config.uiOrigin + '/callback?' + new URLSearchParams(result).toString());
  });

  app.route('/owner', ownerRoutes(deps));
  app.route('/', oauthRoutes(deps));
  app.route('/', mcpRoutes(deps));

  // Fixed, local error shapes. Never echo the path, the method or an exception
  // message back to the caller (SECURITY.md §3).
  app.notFound((c) => c.json({ error: 'not_found' }, 404));
  app.onError((_err, c) => c.json({ error: 'internal' }, 500));
  return app;
}

export const app = createApp();
