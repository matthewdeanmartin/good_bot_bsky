import type { Fetch } from '../src/bsky/client';
import { fromB64, toB64u } from '../src/util/b64';

type Json = Record<string, unknown>;
interface Person {
  did: string;
  handle: string;
  profile?: Json;
  viewer?: Json;
}
interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: string;
}
const EC = { name: 'ECDSA', namedCurve: 'P-256' };
const parse = (part: string | undefined) =>
  JSON.parse(new TextDecoder().decode(fromB64(part ?? ''))) as Json;
const sha = async (v: string) =>
  toB64u(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v))));
async function verified(jwt: string, jwk: JsonWebKey) {
  const [h, p, s] = jwt.split('.');
  const key = await crypto.subtle.importKey('jwk', jwk, EC, false, ['verify']);
  const good = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    fromB64(s ?? ''),
    new TextEncoder().encode(String(h) + '.' + String(p)),
  );
  if (!good) throw new Error('bad signature');
  return { header: parse(h), claims: parse(p) };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

export const did = (name: string) => 'did:plc:' + name.padEnd(24, 'a');
const PDS = 'https://pds.example.com';
const AUTH = 'https://auth.example.com';

/**
 * A strict stand-in for Bluesky: it checks DPoP proofs, nonces, PKCE, client
 * assertions and per-method scopes, as a real server does. Lenient fakes hide
 * exactly the mistakes that matter here.
 */
export class FakeBluesky {
  readonly calls: Call[] = [];
  readonly people = new Map<string, Person>();
  /** Answers by method name. */
  readonly xrpc: Record<string, (q: URLSearchParams, who: string, body: Json) => unknown> = {};
  readonly tokens = new Map<
    string,
    { did: string; scope: string; jkt: string; expires: number; refresh: string }
  >();
  readonly revoked: string[] = [];
  readonly refreshed: string[] = [];
  /** Changes what a login grants, to act out a careless or hostile server. */
  grant: (scope: string) => string = (scope) => scope;
  /** The account that signs in, when it is not the one hinted at. */
  signsInAs = '';
  nonce = 'nonce-1';
  now = 0;
  delay = 0;
  private readonly pushed = new Map<string, URLSearchParams>();
  private readonly codes = new Map<string, { form: URLSearchParams; did: string }>();
  private readonly seen = new Set<string>();
  private serial = 0;

  constructor(readonly metadata: () => Promise<Json>) {}

  add(name: string, extra: Partial<Person> = {}) {
    const person = { did: did(name), handle: name + '.example.com', ...extra };
    this.people.set(person.did, person);
    return person;
  }
  profile(p: Person): Json {
    return {
      did: p.did,
      handle: p.handle,
      displayName: p.handle.split('.')[0],
      createdAt: '2024-01-01T00:00:00.000Z',
      labels: [],
      viewer: p.viewer ?? {},
      associated: { chat: { allowIncoming: 'following' } },
      ...p.profile,
    };
  }
  /** What the consent screen does: turn a pushed request into a code. */
  approve(authorizeUrl: string): URLSearchParams {
    const url = new URL(authorizeUrl);
    if (url.origin !== AUTH) throw new Error('sent to the wrong server');
    const form = this.pushed.get(url.searchParams.get('request_uri') ?? '');
    if (!form) throw new Error('unknown request_uri');
    const who = [...this.people.values()].find((p) => p.handle === form.get('login_hint'));
    const code = 'code-' + String(++this.serial);
    this.codes.set(code, { form, did: this.signsInAs || String(who?.did) });
    return new URLSearchParams({ code, state: form.get('state') ?? '', iss: AUTH });
  }

  readonly fetch: Fetch = async (input, init) => {
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : '';
    this.calls.push({ method: init?.method ?? 'GET', url, headers, body });
    if (this.delay) await new Promise((resolve) => setTimeout(resolve, this.delay));
    return this.respond(url, init?.method ?? 'GET', headers, body);
  };

  private async proof(url: URL, method: string, headers: Headers, access?: string) {
    const jwt = headers.get('DPoP') ?? '';
    const jwk = parse(jwt.split('.')[0])['jwk'] as JsonWebKey;
    if (jwk.d) throw new Error('private key sent in proof');
    const { claims } = await verified(jwt, jwk);
    if (claims['htm'] !== method || claims['htu'] !== url.origin + url.pathname)
      throw new Error('proof for another request');
    if (this.seen.has(String(claims['jti']))) throw new Error('replayed proof');
    this.seen.add(String(claims['jti']));
    if (access && claims['ath'] !== (await sha(access))) throw new Error('proof without ath');
    return {
      jkt: await sha(JSON.stringify([jwk.x, jwk.y])),
      fresh: claims['nonce'] === this.nonce,
    };
  }
  private async client(form: URLSearchParams) {
    const meta = await this.metadata();
    const { keys } = meta['jwks'] as { keys: JsonWebKey[] };
    const { claims } = await verified(form.get('client_assertion') ?? '', keys[0]!);
    if (
      form.get('client_id') !== meta['client_id'] ||
      claims['iss'] !== meta['client_id'] ||
      claims['aud'] !== AUTH
    )
      throw new Error('wrong client');
    return meta;
  }
  private issue(who: string, scope: string, jkt: string) {
    const access = 'access-' + String(++this.serial),
      refresh = 'refresh-' + String(this.serial);
    this.tokens.set(access, { did: who, scope, jkt, expires: this.now + 900, refresh });
    return json(
      {
        access_token: access,
        refresh_token: refresh,
        token_type: 'DPoP',
        expires_in: 900,
        scope,
        sub: who,
      },
      200,
      { 'DPoP-Nonce': this.nonce },
    );
  }
  private async respond(url: URL, method: string, headers: Headers, body: string) {
    if (url.pathname.endsWith('com.atproto.identity.resolveHandle')) {
      const p = [...this.people.values()].find((p) => p.handle === url.searchParams.get('handle'));
      return p ? json({ did: p.did }) : json({ error: 'InvalidRequest' }, 400);
    }
    if (url.origin === 'https://plc.directory') {
      const p = this.people.get(url.pathname.slice(1));
      return p
        ? json({
            id: p.did,
            alsoKnownAs: ['at://' + p.handle],
            service: [
              { id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: PDS },
            ],
          })
        : json({}, 404);
    }
    if (url.href === PDS + '/.well-known/oauth-protected-resource')
      return json({ resource: PDS, authorization_servers: [AUTH] });
    if (url.href === AUTH + '/.well-known/oauth-authorization-server')
      return json({
        issuer: AUTH,
        authorization_endpoint: AUTH + '/authorize',
        token_endpoint: AUTH + '/token',
        pushed_authorization_request_endpoint: AUTH + '/par',
        revocation_endpoint: AUTH + '/revoke',
      });
    if (url.origin === AUTH) {
      const { jkt, fresh } = await this.proof(url, method, headers);
      if (!fresh) return json({ error: 'use_dpop_nonce' }, 400, { 'DPoP-Nonce': this.nonce });
      const form = new URLSearchParams(body);
      const meta = await this.client(form);
      if (url.pathname === '/par') {
        const declared = String(meta['scope']).split(' ');
        if (!(form.get('scope') ?? '').split(' ').every((s) => declared.includes(s)))
          return json({ error: 'invalid_scope' }, 400);
        const uri = 'urn:request:' + String(++this.serial);
        this.pushed.set(uri, form);
        return json({ request_uri: uri, expires_in: 300 }, 201);
      }
      if (url.pathname === '/revoke') {
        this.revoked.push(form.get('token') ?? '');
        return new Response(null, { status: 200 });
      }
      if (form.get('grant_type') === 'refresh_token') {
        const old = [...this.tokens].find(([, t]) => t.refresh === form.get('refresh_token'));
        if (!old || this.refreshed.includes(old[1].refresh) || old[1].jkt !== jkt)
          return json({ error: 'invalid_grant' }, 400);
        this.refreshed.push(old[1].refresh);
        return this.issue(old[1].did, old[1].scope, jkt);
      }
      const saved = this.codes.get(form.get('code') ?? '');
      this.codes.delete(form.get('code') ?? '');
      if (
        saved?.form.get('code_challenge') !== (await sha(form.get('code_verifier') ?? '')) ||
        saved.form.get('redirect_uri') !== form.get('redirect_uri')
      )
        return json({ error: 'invalid_grant' }, 400);
      return this.issue(saved.did, this.grant(saved.form.get('scope') ?? ''), jkt);
    }
    if (url.origin === PDS && url.pathname.startsWith('/xrpc/')) {
      const name = url.pathname.slice(6);
      const access = (headers.get('Authorization') ?? '').replace(/^DPoP /, '');
      const token = this.tokens.get(access);
      const { jkt, fresh } = await this.proof(url, method, headers, access);
      if (!fresh) return json({ error: 'use_dpop_nonce' }, 401, { 'DPoP-Nonce': this.nonce });
      if (token?.jkt !== jkt || token.expires <= this.now)
        return json({ error: 'invalid_token' }, 401, { 'DPoP-Nonce': this.nonce });
      const needed =
        'rpc:' + name + '?aud=' + (headers.get('atproto-proxy') ?? '').replace('#', '%23');
      if (!token.scope.split(' ').includes(needed)) return json({ error: 'ScopeMissing' }, 403);
      const q = url.searchParams;
      if (this.xrpc[name]) {
        const answer = this.xrpc[name](q, token.did, body ? (JSON.parse(body) as Json) : {});
        return answer instanceof Response ? answer : json(answer);
      }
      if (name === 'app.bsky.actor.getPreferences') return json({ preferences: [] });
      if (name === 'app.bsky.actor.getProfile') {
        const p = [...this.people.values()].find((p) =>
          [p.did, p.handle].includes(q.get('actor') ?? ''),
        );
        return p ? json(this.profile(p)) : json({ error: 'InvalidRequest' }, 400);
      }
      if (name === 'app.bsky.actor.getProfiles')
        return json({
          profiles: q
            .getAll('actors')
            .flatMap((a) => this.people.get(a) ?? [])
            .map((p) => this.profile(p)),
        });
    }
    return json({ error: 'secret upstream text' }, 500);
  }
}
