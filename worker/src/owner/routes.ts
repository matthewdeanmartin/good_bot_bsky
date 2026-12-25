import { people } from './people';
import { enrollCourier, manage } from '../courier';
import { Refusal } from '../mcp/format';
import { Hono } from 'hono';
import { consent, connections, resource } from '../mcp/oauth';
import { audit, auditSources, recentAudit } from '../audit';
import type { Fetch } from '../bsky/client';
import { UpstreamError } from '../bsky/client';
import { begin, finish, handlePattern, resolveHandle, revoke, saveSession } from '../bsky/oauth';
import type { Context } from '../bsky/oauth';
import type { Read } from '../bsky/read';
import { object } from '../mcp/format';
import { handleOf } from '../mcp/conversation';
import { bool, parseBody, text } from '../util/validate';
import {
  approverHandles,
  findDuplicate,
  openAccount,
  reactivate,
  storedTokens,
  getAccount,
  insertAccount,
  listAccounts,
  markRevoked,
  patchAccount,
  purgeAccount,
  setHealth,
} from './accounts';
import type { OwnerConfig } from './config';
import { NETWORK, OWNER_ID, readOwnerConfig } from './config';
import type { Session } from './sessions';
import { createSession, deleteSession, loadSession, resumeExpiry } from './sessions';

export interface Deps {
  readonly fetch: Fetch;
  /** Everything the tools read from Bluesky goes through here. */
  readonly read: Read;
  /** Unix seconds. */
  readonly now: () => number;
}

interface OwnerEnv {
  Bindings: Cloudflare.Env;
  Variables: { config: OwnerConfig; session: Session; token: string; anonymous: boolean };
}

const LABEL = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function fail(status: 400 | 401 | 403 | 404 | 409 | 502 | 503, error: string): Response {
  return Response.json({ error }, { status });
}

function upstreamFailure(err: unknown): Response {
  if (err instanceof UpstreamError && err.code === 'not_found') return fail(404, 'unknown_handle');
  if (err instanceof UpstreamError) return fail(502, `bluesky_${err.code}`);
  throw err;
}

async function jsonBody(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

/**
 * The owner API, mounted at `/owner`. Only the owner's localhost UI may call it:
 * CORS and an `Origin` check admit exactly OWNER_UI_ORIGIN, and every route but
 * sign-in needs an owner session (README §7, SECURITY.md §4.10).
 */
export function ownerRoutes(deps: Deps): Hono<OwnerEnv> {
  const r = new Hono<OwnerEnv>();

  r.use('*', async (c, next) => {
    const config = await readOwnerConfig(c.env);
    if (config === null) return fail(503, 'owner_unconfigured');
    c.set('config', config);
    await next();
    return undefined;
  });

  // Only local development accepts the direct HTTPS loopback fallback.
  r.use('*', async (c, next) => {
    const origin =
      c.var.config.allowHttpLoopback &&
      c.var.config.uiOrigin === 'https://goodbot-bsky.local' &&
      c.req.header('Origin') === 'https://127.0.0.3'
        ? 'https://127.0.0.3'
        : c.var.config.uiOrigin;
    if (c.req.header('Origin') !== origin) return fail(403, 'bad_origin');
    if (c.req.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
          'Access-Control-Max-Age': '600',
          Vary: 'Origin',
        },
      });
    }
    await next();
    c.res.headers.set('Access-Control-Allow-Origin', origin);
    c.res.headers.append('Vary', 'Origin');
    return undefined;
  });

  r.use('*', async (c, next) => {
    // Signing in is the one thing an anonymous browser may start and finish. An
    // expired session counts as anonymous there, or it would lock the owner out.
    const login = c.req.method === 'POST' && /^\/owner\/login(?:\/finish)?$/.test(c.req.path);
    c.set('anonymous', false);
    const auth = c.req.header('Authorization') ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const session = token === '' ? null : await loadSession(c.env.DB, token, deps.now());
    if (session === null) {
      if (!login) return fail(401, 'no_session');
      c.set('anonymous', true);
      await next();
      return undefined;
    }
    if (
      !c.var.config.ownerHandles.has(session.handle) &&
      !(await approverHandles(c.env.DB, session.owner)).some((a) => a.handle === session.handle)
    ) {
      await deleteSession(c.env.DB, token);
      return fail(401, 'no_session');
    }
    c.set('session', session);
    c.set('token', token);
    await next();
    return undefined;
  });

  // --- sessions ------------------------------------------------------------

  const context = (c: { env: Cloudflare.Env; var: { config: OwnerConfig } }): Context => ({
    db: c.env.DB,
    master: c.var.config.masterKey,
    fetch: deps.fetch,
    now: deps.now(),
  });
  const deny = async (db: D1Database, target: string) => {
    await audit(db, deps.now(), {
      owner: OWNER_ID,
      actor: 'anonymous',
      action: 'session.create',
      target,
      outcome: 'denied',
      detail: 'not_owner',
    });
    return fail(403, 'not_owner');
  };

  /**
   * Start a Bluesky login. The Worker talks to Bluesky itself, because only it
   * holds the client key, so tokens never pass through the browser.
   */
  r.post('/login', async (c) => {
    const body = parseBody(
      {
        purpose: { field: text(1, 16, /^(?:sign-in|connect|courier)$/), required: true },
        handle: { field: text(3, 254), required: true },
        label: { field: text(1, 32, LABEL), required: false },
        about: { field: text(0, 500), required: false },
        reconnect: { field: text(1, 64), required: false },
        moderation: { field: bool, required: false },
      },
      await jsonBody(c.req.raw),
    );
    if (!body.ok) return fail(400, body.error);
    const { purpose, label, about, reconnect, moderation } = body.value;
    const handle = handleOf(body.value.handle ?? '');
    if (!handlePattern.test(handle)) return fail(400, 'invalid_handle');
    const signIn = purpose === 'sign-in';
    if (c.var.anonymous && !signIn) return fail(401, 'no_session');
    if (purpose === 'connect' && (label === undefined) === (reconnect === undefined))
      return fail(400, 'label_or_reconnect');
    const approvers = await approverHandles(c.env.DB, OWNER_ID);
    // Decided before contacting anyone, so strangers cannot make the Worker work.
    if (
      signIn &&
      !c.var.config.ownerHandles.has(handle) &&
      !approvers.some((a) => a.handle === handle)
    )
      return deny(c.env.DB, handle);
    if (label !== undefined && (await findDuplicate(c.env.DB, OWNER_ID, '', '', label)))
      return fail(409, 'label_taken');
    try {
      const at = context(c);
      const who = await resolveHandle(deps.fetch, handle);
      return c.json(
        await begin(
          at,
          new URL(c.req.url).origin,
          who,
          signIn
            ? 'identity'
            : purpose === 'connect'
              ? 'reader'
              : moderation
                ? 'moderator'
                : 'courier',
          { purpose, label, about, reconnect },
        ),
      );
    } catch (err) {
      return upstreamFailure(err);
    }
  });

  r.post('/login/finish', async (c) => {
    const body = parseBody(
      {
        ticket: { field: text(20, 100), required: true },
        claim: { field: text(20, 100), required: true },
      },
      await jsonBody(c.req.raw),
    );
    if (!body.ok) return fail(400, body.error);
    const at = context(c);
    const done = await finish(at, body.value.ticket ?? '', body.value.claim ?? '');
    if (!done) return fail(400, 'expired');
    const { did, handle, tokens } = done;
    const intent = object(done.intent);
    const now = deps.now();
    /** Never leave a login we did not use alive at Bluesky. */
    const refuse = async (response: Response) => {
      await revoke(at, tokens);
      return response;
    };

    if (intent['purpose'] === 'sign-in') {
      // The login proved identity. Its token is not kept.
      await revoke(at, tokens);
      const approvers = await approverHandles(c.env.DB, OWNER_ID);
      if (
        !c.var.config.ownerHandles.has(handle) &&
        !approvers.some((a) => a.handle === handle && a.accountId === did)
      )
        return deny(c.env.DB, handle);
      await manage(c.env, deps);
      const session = await createSession(c.env.DB, OWNER_ID, handle, now);
      await audit(c.env.DB, now, {
        owner: OWNER_ID,
        actor: `owner:${handle}`,
        action: 'session.create',
        outcome: 'ok',
      });
      return c.json(
        {
          purpose: 'sign-in',
          session: session.token,
          expires_at: session.expiresAt,
          owner: handle,
        },
        201,
      );
    }
    if (c.var.anonymous) return refuse(fail(401, 'no_session'));
    const actor = `owner:${c.var.session.handle}`;
    if (intent['purpose'] === 'courier') {
      try {
        await enrollCourier(c.env, deps, { did, handle, tokens });
      } catch (err) {
        return refuse(fail(400, err instanceof Refusal ? err.message : 'verification_failed'));
      }
      return c.json({ purpose: 'courier' }, 201);
    }

    const reconnect = intent['reconnect'];
    const bot = await c.env.DB.prepare('SELECT 1 FROM couriers WHERE owner=? AND account=?')
      .bind(OWNER_ID, did)
      .first();
    if (bot) return refuse(fail(409, 'is_courier'));
    if (typeof reconnect === 'string') {
      const old = await storedTokens(at, reconnect);
      const updated = await reactivate(c.env.DB, OWNER_ID, reconnect, { did, handle }, now);
      if (updated === null) return refuse(fail(409, 'different_account'));
      await saveSession(at, OWNER_ID, reconnect, tokens);
      if (old) await revoke(at, old);
      await audit(c.env.DB, now, {
        owner: OWNER_ID,
        actor,
        action: 'account.reconnect',
        target: updated.id,
        outcome: 'ok',
      });
      return c.json({ purpose: 'connect', account: updated });
    }
    const label = String(intent['label']);
    const dup = await findDuplicate(c.env.DB, OWNER_ID, NETWORK, did, label);
    if (dup !== null) return refuse(fail(409, dup));
    const created = await insertAccount(
      c.env.DB,
      {
        owner: OWNER_ID,
        instance: NETWORK,
        accountId: did,
        handle,
        label,
        purpose: typeof intent['about'] === 'string' ? intent['about'] : '',
      },
      now,
    );
    await saveSession(at, OWNER_ID, created.id, tokens);
    await audit(c.env.DB, now, {
      owner: OWNER_ID,
      actor,
      action: 'account.connect',
      target: created.id,
      outcome: 'ok',
      detail: created.health,
    });
    return c.json({ purpose: 'connect', account: created }, 201);
  });

  r.delete('/session', async (c) => {
    await deleteSession(c.env.DB, c.var.token);
    return c.body(null, 204);
  });

  r.get('/session', async (c) =>
    c.json({
      owner: c.var.session.handle,
      expires_at: await resumeExpiry(c.env.DB, c.var.token, c.var.session, deps.now()),
    }),
  );

  // --- accounts ------------------------------------------------------------

  r.get('/accounts', async (c) => c.json({ accounts: await listAccounts(c.env.DB, OWNER_ID) }));

  r.patch('/accounts/:id', async (c) => {
    const body = parseBody(
      {
        label: { field: text(1, 32, LABEL), required: false },
        purpose: { field: text(0, 500), required: false },
        approver: { field: bool, required: false },
        courier_ok: { field: bool, required: false },
        secondary_attention: { field: bool, required: false },
        discovery: { field: bool, required: false },
      },
      await jsonBody(c.req.raw),
    );
    if (!body.ok) {
      return fail(400, body.error);
    }
    const id = c.req.param('id');
    const existing = await getAccount(c.env.DB, OWNER_ID, id);
    if (existing === null) return fail(404, 'not_found');
    if (body.value.label !== undefined && body.value.label !== existing.label) {
      const taken = await findDuplicate(c.env.DB, OWNER_ID, '', '', body.value.label);
      if (taken !== null) return fail(409, 'label_taken');
    }
    if (body.value.secondary_attention === true && c.var.config.ownerHandles.has(existing.handle))
      return fail(409, 'primary_account');
    if (body.value.approver === true && existing.status !== 'active') {
      return fail(409, 'account_revoked');
    }
    const now = deps.now();
    const updated = await patchAccount(c.env.DB, OWNER_ID, id, body.value, now);
    await audit(c.env.DB, now, {
      owner: OWNER_ID,
      actor: `owner:${c.var.session.handle}`,
      action: 'account.update',
      target: id,
      outcome: 'ok',
      detail: Object.keys(body.value).sort().join(','),
    });
    return c.json({ account: updated });
  });

  r.post('/accounts/:id/verify', async (c) => {
    const id = c.req.param('id');
    const session = await openAccount(c.env.DB, c.var.config.masterKey, deps, OWNER_ID, id);
    if (session === null) return fail(404, 'not_found');
    let health = 'ok';
    try {
      const me = object(await deps.read(session, '/accounts/verify_credentials'));
      if (me['id'] !== session.did) health = 'identity_changed';
    } catch (err) {
      health = err instanceof UpstreamError ? err.code : 'unavailable';
    }
    const now = deps.now();
    await setHealth(c.env.DB, OWNER_ID, id, health, now);
    return c.json({ account: await getAccount(c.env.DB, OWNER_ID, id) });
  });

  r.post('/accounts/:id/revoke', async (c) => {
    const id = c.req.param('id');
    const existing = await getAccount(c.env.DB, OWNER_ID, id);
    if (existing === null) return fail(404, 'not_found');
    const at = context(c);
    const tokens = await storedTokens(at, id);
    const revokedUpstream = tokens !== null && (await revoke(at, tokens));
    const now = deps.now();
    await markRevoked(c.env.DB, OWNER_ID, id, now);
    await audit(c.env.DB, now, {
      owner: OWNER_ID,
      actor: `owner:${c.var.session.handle}`,
      action: 'account.revoke',
      target: id,
      outcome: 'ok',
      detail: revokedUpstream ? 'upstream_revoked' : 'local_only',
    });
    return c.json({
      account: await getAccount(c.env.DB, OWNER_ID, id),
      revoked_upstream: revokedUpstream,
    });
  });

  r.delete('/accounts/:id', async (c) => {
    const id = c.req.param('id');
    const at = context(c);
    const tokens = await storedTokens(at, id);
    if (!(await purgeAccount(c.env.DB, OWNER_ID, id))) return fail(404, 'not_found');
    if (tokens) await revoke(at, tokens);
    await audit(c.env.DB, deps.now(), {
      owner: OWNER_ID,
      actor: `owner:${c.var.session.handle}`,
      action: 'account.purge',
      target: id,
      outcome: 'ok',
    });
    return c.body(null, 204);
  });

  r.post('/mcp/consent', async (c) => {
    const body = parseBody(
      { query: { field: text(1, 4096), required: true } },
      await jsonBody(c.req.raw),
    );
    if (!body.ok) return fail(400, 'invalid_request');
    return consent(c.env, c.req.url, body.value.query ?? '', c.var.session.owner, deps.now());
  });
  r.get('/mcp/grants', async (c) =>
    c.json({
      grants: (
        await c.env.DB.prepare(
          'SELECT id,client_id,audience,role,created_at,calls FROM mcp_grants WHERE owner=? AND access_hash IS NOT NULL AND expires_at>? ORDER BY created_at DESC',
        )
          .bind(c.var.session.owner, deps.now())
          .all()
      ).results,
    }),
  );
  r.patch('/mcp/grants/:id', async (c) => {
    const body = parseBody(
      { role: { field: text(1, 16), required: true } },
      await jsonBody(c.req.raw),
    );
    const role = body.ok && connections.find((value) => value === body.value.role);
    if (!role) return fail(400, 'invalid_role');
    const id = c.req.param('id');
    const now = deps.now();
    const changed = await c.env.DB.prepare(
      'UPDATE mcp_grants SET role=? WHERE id=? AND owner=? AND audience=? AND access_hash IS NOT NULL AND expires_at>? RETURNING id',
    )
      .bind(role, id, c.var.session.owner, resource(c.req.url, 'look'), now)
      .first();
    if (!changed) return fail(404, 'not_found');
    await audit(c.env.DB, now, {
      owner: c.var.session.owner,
      actor: 'owner:' + c.var.session.handle,
      action: 'connection.role',
      target: id,
      outcome: 'ok',
      detail: role,
    });
    return c.body(null, 204);
  });
  r.delete('/mcp/grants/:id', async (c) => {
    await c.env.DB.prepare('DELETE FROM mcp_grants WHERE owner=? AND id=?')
      .bind(c.var.session.owner, c.req.param('id'))
      .run();
    return c.body(null, 204);
  });
  // --- audit ---------------------------------------------------------------

  r.post('/people', async (c) => {
    const result = await people(
      c.env.DB,
      OWNER_ID,
      c.var.session.handle,
      deps.now(),
      await jsonBody(c.req.raw),
    );
    return result ? c.json(result) : fail(400, 'invalid_request');
  });
  r.get('/audit', async (c) => {
    const limit = Math.min(Math.max(Math.trunc(Number(c.req.query('limit')) || 50), 1), 200);
    const requested = c.req.query('source') ?? 'all';
    const source = auditSources.find((value) => value === requested);
    const before = Number(c.req.query('before') ?? Number.MAX_SAFE_INTEGER);
    if (!source || !Number.isSafeInteger(before) || before < 1) return fail(400, 'invalid_request');
    return c.json(await recentAudit(c.env.DB, c.var.session.owner, limit, source, before));
  });

  r.get('/courier', async (c) => c.json(await manage(c.env, deps)));
  r.post('/courier', async (c) => {
    try {
      return c.json(await manage(c.env, deps, await jsonBody(c.req.raw)));
    } catch (err) {
      return fail(400, err instanceof Refusal ? err.message : 'verification_failed');
    }
  });
  return r;
}
