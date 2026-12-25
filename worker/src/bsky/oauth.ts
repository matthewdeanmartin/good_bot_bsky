import { z } from 'zod';
import { open, seal } from '../crypto/vault';
import { randomToken, sha256Hex, toB64u } from '../util/b64';
import { call, publicOrigin, UpstreamError } from './client';
import type { Fetch } from './client';
import { checkGrant, everyScope, scopeFor } from './scopes';
import type { Grant } from './scopes';

/**
 * AT Protocol OAuth as a confidential client: PAR, PKCE, DPoP and signed
 * client assertions. A public client would be cut off after two weeks.
 * https://atproto.com/specs/oauth
 */
export interface Tokens {
  did: string;
  pds: string;
  issuer: string;
  tokenUrl: string;
  revokeUrl: string | null;
  clientId: string;
  key: JsonWebKey;
  access: string;
  refresh: string;
  expires: number;
  grant: Grant;
}
interface Login {
  did: string;
  handle: string;
  pds: string;
  issuer: string;
  tokenUrl: string;
  revokeUrl: string | null;
  clientId: string;
  verifier: string;
  key: JsonWebKey;
  grant: Grant;
  /** What the owner was doing. Opaque here. */
  intent: unknown;
  tokens?: Tokens;
}
export interface Identity {
  did: string;
  handle: string;
  pds: string;
}
const enc = new TextEncoder();
const b64 = (v: object) => toB64u(enc.encode(JSON.stringify(v)));
const EC = { name: 'ECDSA', namedCurve: 'P-256' };
export const handlePattern =
  /^(?=.{4,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
export const didPattern = /^did:(?:plc:[a-z2-7]{24}|web:[a-z0-9.-]{3,250})$/;

async function newKey() {
  const pair = (await crypto.subtle.generateKey(EC, true, ['sign', 'verify'])) as CryptoKeyPair;
  return (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey;
}
const publicPart = ({ kty, crv, x, y }: JsonWebKey) => ({ kty, crv, x, y });
async function jwt(key: JsonWebKey, header: object, claims: object) {
  const signer = await crypto.subtle.importKey('jwk', key, EC, false, ['sign']);
  const body = b64({ alg: 'ES256', ...header }) + '.' + b64(claims);
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    signer,
    enc.encode(body),
  );
  return body + '.' + toB64u(new Uint8Array(signature));
}
const digest = async (v: string) =>
  toB64u(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(v))));

/** This installation's own key, made once and sealed like any other secret. */
async function clientKey(db: D1Database, master: CryptoKey) {
  const load = () =>
    db.prepare('SELECT sealed FROM bsky_client_key WHERE id=1').first<string>('sealed');
  let sealed = await load();
  if (!sealed) {
    await db
      .prepare('INSERT OR IGNORE INTO bsky_client_key VALUES(1,?)')
      .bind(await seal(master, 'bsky_client_key', JSON.stringify(await newKey())))
      .run();
    sealed = await load();
  }
  const key = JSON.parse(await open(master, 'bsky_client_key', sealed ?? '')) as JsonWebKey;
  return { key, kid: (await digest(JSON.stringify(publicPart(key)))).slice(0, 16) };
}
export const callbackPath = '/oauth/bsky/callback';
const clientIdFor = (origin: string) => origin + '/oauth/bsky/client.json';
export async function clientMetadata(db: D1Database, master: CryptoKey, origin: string) {
  const { key, kid } = await clientKey(db, master);
  return {
    client_id: clientIdFor(origin),
    client_name: 'Good Bot',
    application_type: 'web',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    redirect_uris: [origin + callbackPath],
    scope: everyScope(),
    dpop_bound_access_tokens: true,
    token_endpoint_auth_method: 'private_key_jwt',
    token_endpoint_auth_signing_alg: 'ES256',
    jwks: { keys: [{ ...publicPart(key), kid, alg: 'ES256', use: 'sig' }] },
  };
}

/** Latest DPoP nonce per server. Not secret, and losing one costs a single retry. */
const nonces = new Map<string, string>();
/**
 * One request with proof of key possession. Servers rotate nonces, so an
 * answer carrying a new one earns exactly one retry.
 */
export async function proven(
  fetchFn: Fetch,
  now: number,
  key: JsonWebKey,
  url: string,
  init: { method?: string; body?: string; headers: Record<string, string> },
  access?: string,
  onHeaders?: (h: Headers) => void,
  onBytes?: (n: number) => void,
): Promise<unknown> {
  const origin = new URL(url).origin;
  for (let attempt = 0; ; attempt++) {
    const nonce = nonces.get(origin);
    const proof = await jwt(
      key,
      { typ: 'dpop+jwt', jwk: publicPart(key) },
      {
        jti: randomToken(16),
        htm: init.method ?? 'GET',
        htu: url.split('?')[0],
        iat: now,
        ...(nonce ? { nonce } : {}),
        ...(access ? { ath: await digest(access) } : {}),
      },
    );
    let fresh: string | null = null as string | null;
    try {
      return await call(
        fetchFn,
        url,
        {
          ...init,
          headers: {
            ...init.headers,
            DPoP: proof,
            ...(access ? { Authorization: 'DPoP ' + access } : {}),
          },
        },
        (h) => {
          fresh = h.get('DPoP-Nonce');
          if (fresh) nonces.set(origin, fresh);
          onHeaders?.(h);
        },
        onBytes,
      );
    } catch (e) {
      // Resource servers answer 401, authorization servers 400.
      const refused =
        e instanceof UpstreamError && (e.code === 'unauthorized' || e.reason === 'http_400');
      if (!refused || attempt || !fresh || fresh === nonce) throw e;
    }
  }
}
async function tokenRequest(
  db: D1Database,
  master: CryptoKey,
  fetchFn: Fetch,
  now: number,
  at: { clientId: string; issuer: string; key: JsonWebKey },
  url: string,
  fields: Record<string, string>,
) {
  const { key, kid } = await clientKey(db, master);
  const claims = {
    iss: at.clientId,
    sub: at.clientId,
    aud: at.issuer,
    jti: randomToken(16),
    iat: now,
    exp: now + 60,
  };
  return proven(fetchFn, now, at.key, url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      ...fields,
      client_id: at.clientId,
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: await jwt(key, { kid }, claims),
    }).toString(),
  });
}

const document = z.object({
  id: z.string(),
  alsoKnownAs: z.array(z.string()).default([]),
  service: z
    .array(z.object({ id: z.string(), type: z.string(), serviceEndpoint: z.unknown() }))
    .default([]),
});
async function identityOf(fetchFn: Fetch, did: string): Promise<Identity> {
  if (!didPattern.test(did)) throw new UpstreamError('bad_response');
  const url = did.startsWith('did:plc:')
    ? 'https://plc.directory/' + did
    : publicOrigin('https://' + did.slice(8)) + '/.well-known/did.json';
  const doc = document.safeParse(await call(fetchFn, url));
  if (!doc.success || doc.data.id !== did) throw new UpstreamError('bad_response');
  const host = doc.data.service.find(
    (s) => /^(?:did:.+)?#atproto_pds$/.test(s.id) && s.type === 'AtprotoPersonalDataServer',
  );
  const handle = doc.data.alsoKnownAs
    .find((a) => a.startsWith('at://'))
    ?.slice(5)
    .toLowerCase();
  if (!handle || !handlePattern.test(handle)) throw new UpstreamError('bad_response');
  return { did, handle, pds: publicOrigin(host?.serviceEndpoint) };
}
/** A handle counts only when it and the DID document name each other. */
export async function resolveHandle(fetchFn: Fetch, handle: string): Promise<Identity> {
  if (!handlePattern.test(handle)) throw new UpstreamError('not_found');
  let did: unknown;
  try {
    did = z
      .object({ did: z.string() })
      .parse(
        await call(
          fetchFn,
          'https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=' + handle,
        ),
      ).did;
  } catch (e) {
    if (e instanceof UpstreamError && e.reason === 'http_400') throw new UpstreamError('not_found');
    throw e;
  }
  const identity = await identityOf(fetchFn, String(did));
  if (identity.handle !== handle) throw new UpstreamError('not_found');
  return identity;
}
const server = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  pushed_authorization_request_endpoint: z.string(),
  revocation_endpoint: z.string().optional(),
});
async function authority(fetchFn: Fetch, pds: string) {
  const resource = z
    .object({ resource: z.string(), authorization_servers: z.array(z.string()).length(1) })
    .safeParse(await call(fetchFn, pds + '/.well-known/oauth-protected-resource'));
  if (!resource.success || resource.data.resource !== pds) throw new UpstreamError('bad_response');
  const issuer = publicOrigin(resource.data.authorization_servers[0]);
  const meta = server.safeParse(
    await call(fetchFn, issuer + '/.well-known/oauth-authorization-server'),
  );
  if (!meta.success || meta.data.issuer !== issuer) throw new UpstreamError('bad_response');
  const m = meta.data;
  for (const url of [
    m.authorization_endpoint,
    m.token_endpoint,
    m.pushed_authorization_request_endpoint,
    ...(m.revocation_endpoint ? [m.revocation_endpoint] : []),
  ])
    publicOrigin(url);
  return m;
}

export interface Context {
  db: D1Database;
  master: CryptoKey;
  fetch: Fetch;
  now: number;
}
/** Start a login. The caller sends the browser to `url` and keeps `claim`. */
export async function begin(
  c: Context,
  origin: string,
  who: Identity,
  grant: Grant,
  intent: unknown,
) {
  const as = await authority(c.fetch, who.pds);
  const state = randomToken(),
    claim = randomToken(),
    verifier = randomToken(48),
    key = await newKey(),
    clientId = clientIdFor(origin);
  const pushed = z.object({ request_uri: z.string().max(500) }).safeParse(
    await tokenRequest(
      c.db,
      c.master,
      c.fetch,
      c.now,
      { clientId, issuer: as.issuer, key },
      as.pushed_authorization_request_endpoint,
      {
        response_type: 'code',
        redirect_uri: origin + callbackPath,
        scope: scopeFor(grant),
        state,
        login_hint: who.handle,
        code_challenge_method: 'S256',
        code_challenge: await digest(verifier),
      },
    ),
  );
  if (!pushed.success) throw new UpstreamError('bad_response');
  const login: Login = {
    ...who,
    issuer: as.issuer,
    tokenUrl: as.token_endpoint,
    revokeUrl: as.revocation_endpoint ?? null,
    clientId,
    verifier,
    key,
    grant,
    intent,
  };
  const id = await sha256Hex(state);
  await c.db.batch([
    c.db.prepare('DELETE FROM bsky_logins WHERE expires_at<=?').bind(c.now),
    c.db
      .prepare('INSERT INTO bsky_logins(state,claim,sealed,expires_at) VALUES(?,?,?,?)')
      .bind(
        id,
        await sha256Hex(claim),
        await seal(c.master, 'login|' + id, JSON.stringify(login)),
        c.now + 600,
      ),
  ]);
  const url = new URL(as.authorization_endpoint);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('request_uri', pushed.data.request_uri);
  return { url: url.href, claim };
}
const answer = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  token_type: z.string().regex(/^dpop$/i),
  expires_in: z.number().positive().default(300),
  scope: z.string(),
  sub: z.string(),
});
function accept(raw: unknown, did: string, grant: Grant) {
  const parsed = answer.safeParse(raw);
  // `sub` is the account that actually signed in, whatever the hint said.
  if (!parsed.success) return 'bad_response';
  if (parsed.data.sub !== did) return 'different_account';
  return checkGrant(parsed.data.scope, grant) ?? parsed.data;
}
/** The browser is back. Returns the query for the owner console. */
export async function callback(
  c: Context,
  query: URLSearchParams,
): Promise<Record<string, string>> {
  const id = await sha256Hex(query.get('state') ?? '');
  // Single use: a replayed callback finds nothing.
  const row = await c.db
    .prepare(
      'DELETE FROM bsky_logins WHERE state=? AND ticket IS NULL AND expires_at>? RETURNING claim,sealed',
    )
    .bind(id, c.now)
    .first<{ claim: string; sealed: string }>();
  if (!row) return { error: 'expired' };
  const login = JSON.parse(await open(c.master, 'login|' + id, row.sealed)) as Login;
  if (query.get('iss') !== login.issuer) return { error: 'wrong_server' };
  const code = query.get('code');
  if (query.has('error') || !code) return { error: 'denied' };
  let raw: unknown;
  try {
    raw = await tokenRequest(c.db, c.master, c.fetch, c.now, login, login.tokenUrl, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: new URL(login.clientId).origin + callbackPath,
      code_verifier: login.verifier,
    });
  } catch (e) {
    if (!(e instanceof UpstreamError)) throw e;
    return { error: 'exchange_failed' };
  }
  const ok = accept(raw, login.did, login.grant);
  const got = answer.safeParse(raw);
  if (got.success)
    login.tokens = {
      did: login.did,
      pds: login.pds,
      issuer: login.issuer,
      tokenUrl: login.tokenUrl,
      revokeUrl: login.revokeUrl,
      clientId: login.clientId,
      key: login.key,
      access: got.data.access_token,
      refresh: got.data.refresh_token ?? '',
      expires: c.now + got.data.expires_in,
      grant: login.grant,
    };
  if (typeof ok === 'string') {
    // Never leave a token we refuse to use alive at the server.
    if (login.tokens) await revoke(c, login.tokens);
    return { error: ok };
  }
  const ticket = randomToken();
  await c.db
    .prepare('INSERT INTO bsky_logins VALUES(?,?,?,?,?)')
    .bind(
      id,
      row.claim,
      await sha256Hex(ticket),
      await seal(c.master, 'login|' + id, JSON.stringify(login)),
      c.now + 120,
    )
    .run();
  return { ticket };
}
/** Only the browser that began the login holds `claim`, so a leaked URL is useless. */
export async function finish(c: Context, ticket: string, claim: string) {
  const row = await c.db
    .prepare(
      'DELETE FROM bsky_logins WHERE ticket=? AND claim=? AND expires_at>? RETURNING state,sealed',
    )
    .bind(await sha256Hex(ticket), await sha256Hex(claim), c.now)
    .first<{ state: string; sealed: string }>();
  if (!row) return null;
  const login = JSON.parse(await open(c.master, 'login|' + row.state, row.sealed)) as Login;
  return login.tokens
    ? { did: login.did, handle: login.handle, intent: login.intent, tokens: login.tokens }
    : null;
}
/** Best effort: returns whether the server accepted it. */
export async function revoke(c: Context, t: Tokens): Promise<boolean> {
  if (!t.revokeUrl) return false;
  try {
    await tokenRequest(c.db, c.master, c.fetch, c.now, t, t.revokeUrl, {
      token: t.refresh || t.access,
    });
    return true;
  } catch {
    return false;
  }
}

// --- stored sessions -------------------------------------------------------

const aad = (subject: string) => 'session|' + subject;
export async function saveSession(c: Context, owner: string, subject: string, t: Tokens) {
  await c.db
    .prepare('INSERT OR REPLACE INTO bsky_sessions(subject,owner,sealed,lease) VALUES(?,?,?,0)')
    .bind(subject, owner, await seal(c.master, aad(subject), JSON.stringify(t)))
    .run();
}
async function load(c: Context, subject: string) {
  const sealed = await c.db
    .prepare('SELECT sealed FROM bsky_sessions WHERE subject=?')
    .bind(subject)
    .first<string>('sealed');
  if (!sealed) throw new UpstreamError('unauthorized');
  return { sealed, tokens: JSON.parse(await open(c.master, aad(subject), sealed)) as Tokens };
}
export const loadSession = async (c: Context, subject: string) => (await load(c, subject)).tokens;

const LEASE = 30;
/**
 * Tokens that are good for at least another minute. Refresh tokens work once,
 * and cron and a tool call can both need one at the same moment, so a lease in
 * D1 lets exactly one of them refresh while the other waits for the result.
 * `stale` is an access token the server has just refused.
 */
export async function freshSession(c: Context, subject: string, stale?: string): Promise<Tokens> {
  for (let wait = 0; wait < 30; wait++) {
    const { sealed, tokens } = await load(c, subject);
    if (tokens.expires > c.now + 60 && tokens.access !== stale) return tokens;
    if (!tokens.refresh) throw new UpstreamError('unauthorized');
    const claim = await c.db
      .prepare('UPDATE bsky_sessions SET lease=? WHERE subject=? AND sealed=? AND lease<=?')
      .bind(c.now + LEASE, subject, sealed, c.now)
      .run();
    if (!claim.meta.changes) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      continue;
    }
    try {
      const got = accept(
        await tokenRequest(c.db, c.master, c.fetch, c.now, tokens, tokens.tokenUrl, {
          grant_type: 'refresh_token',
          refresh_token: tokens.refresh,
        }),
        tokens.did,
        tokens.grant,
      );
      if (typeof got === 'string') throw new UpstreamError('unauthorized');
      const next: Tokens = {
        ...tokens,
        access: got.access_token,
        refresh: got.refresh_token ?? tokens.refresh,
        expires: c.now + got.expires_in,
      };
      // Matching on the old row keeps a reconnect that landed meanwhile.
      await c.db
        .prepare('UPDATE bsky_sessions SET sealed=?,lease=0 WHERE subject=? AND sealed=?')
        .bind(await seal(c.master, aad(subject), JSON.stringify(next)), subject, sealed)
        .run();
      return next;
    } catch (e) {
      await c.db
        .prepare('UPDATE bsky_sessions SET lease=0 WHERE subject=? AND sealed=?')
        .bind(subject, sealed)
        .run();
      // 400 is invalid_grant: the session is over and the owner must reconnect.
      if (e instanceof UpstreamError && e.reason === 'http_400')
        throw new UpstreamError('unauthorized');
      throw e;
    }
  }
  throw new UpstreamError('unavailable');
}
