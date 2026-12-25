import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { audit } from '../src/audit';
import { createApp } from '../src/app';
import { MAX_SECONDS } from '../src/owner/sessions';
import { did, FakeBluesky } from './fake-bluesky';

const UI = env.OWNER_UI_ORIGIN;
const ORIGIN = 'https://good-bot.test';
const T0 = 1_900_000_000;
// OWNER_ACTORS in vitest.config.ts: me.social.example, alt.other.example
const names = { me: 'me.social.example', alt: 'alt.other.example', proj: 'proj.example.com' };

class Client {
  clock = T0;
  session = '';
  readonly bsky: FakeBluesky = new FakeBluesky(async () =>
    (await this.app.request(ORIGIN + '/oauth/bsky/client.json', {}, env)).json(),
  );
  private readonly app = createApp({ fetch: this.bsky.fetch, now: () => this.clock });
  constructor() {
    this.bsky.now = T0;
    for (const [name, handle] of Object.entries(names)) this.bsky.add(name, { handle });
    this.bsky.add('side');
  }

  async call(
    method: string,
    path: string,
    body?: unknown,
    opts: { origin?: string | null; session?: string; env?: Partial<Env> } = {},
  ) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const origin = opts.origin === undefined ? UI : opts.origin;
    if (origin !== null) headers['Origin'] = origin;
    const session = opts.session ?? this.session;
    if (session !== '') headers['Authorization'] = `Bearer ${session}`;
    const init: RequestInit = { method, headers };
    if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
    const res = await this.app.request(ORIGIN + path, init, { ...env, ...opts.env });
    const raw = await res.text();
    return {
      status: res.status,
      json: raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>),
      headers: res.headers,
      raw,
    };
  }
  async login(body: object) {
    const start = await this.call('POST', '/owner/login', body);
    if (start.status !== 200) return start;
    const query = this.bsky.approve(String(start.json['url']));
    const back = await this.app.request(
      ORIGIN + '/oauth/bsky/callback?' + query.toString(),
      {},
      env,
    );
    const ticket = new URL(back.headers.get('Location') ?? '').searchParams.get('ticket');
    return this.call('POST', '/owner/login/finish', { ticket, claim: start.json['claim'] });
  }
  async signIn(handle = names.me): Promise<void> {
    const res = await this.login({ purpose: 'sign-in', handle });
    expect(res.status).toBe(201);
    this.session = res.json['session'] as string;
  }
  async connect(name: string, label = name): Promise<string> {
    const handle = this.bsky.people.get(did(name))?.handle;
    const res = await this.login({ purpose: 'connect', handle, label });
    expect(res.status).toBe(201);
    return (res.json['account'] as { id: string }).id;
  }
}

let c: Client;
beforeEach(async () => {
  await env.DB.batch(
    ['owner_sessions', 'owned_accounts', 'audit_log', 'bsky_logins'].map((t) =>
      env.DB.prepare('DELETE FROM ' + t),
    ),
  );
  c = new Client();
});

describe('owner API gatekeeping', () => {
  it('answers 503 when the owner secrets are not configured', async () => {
    const missing = { env: { OWNER_ACTORS: '' } };
    expect(await c.call('GET', '/owner/accounts', undefined, missing)).toMatchObject({
      status: 503,
      json: { error: 'owner_unconfigured' },
    });
    const badKey = { env: { TOKEN_MASTER_KEY: 'short' } };
    for (const path of ['/owner/accounts', '/oauth/bsky/client.json', '/oauth/bsky/callback'])
      expect((await c.call('GET', path, undefined, badKey)).status).toBe(503);
  });
  it.each([[null], ['https://evil.example'], ['http://127.0.0.1:4280']])(
    'refuses origin %s',
    async (origin) => {
      const body = { purpose: 'sign-in', handle: names.me };
      const res = await c.call('POST', '/owner/login', body, { origin });
      expect(res).toMatchObject({ status: 403, json: { error: 'bad_origin' } });
      expect(c.bsky.calls).toEqual([]);
    },
  );
  it('answers CORS preflight for the UI origin only', async () => {
    const res = await c.call('OPTIONS', '/owner/accounts');
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(UI);
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
  });
  it('requires a session for everything but sign-in', async () => {
    expect((await c.call('GET', '/owner/accounts')).status).toBe(401);
    const made = { session: 'made-up' };
    expect((await c.call('GET', '/owner/accounts', undefined, made)).status).toBe(401);
    // An expired session may sign in again, and nothing more.
    const body = { purpose: 'sign-in', handle: names.me };
    expect((await c.call('POST', '/owner/login', body, made)).status).toBe(200);
    const more = { purpose: 'connect', handle: names.proj, label: 'x' };
    expect((await c.call('POST', '/owner/login', more, made)).json).toEqual({
      error: 'no_session',
    });
  });
  it.each([
    [{ purpose: 'sign-in', handle: 'https://me.social.example' }, 'invalid_handle'],
    [{ purpose: 'sign-in', handle: 'localhost' }, 'invalid_handle'],
    [{ purpose: 'post', handle: names.me }, 'invalid_field:purpose'],
    [{ purpose: 'sign-in' }, 'missing_field:handle'],
    [{ purpose: 'sign-in', handle: names.me, admin: true }, 'unknown_field:admin'],
    ['not json', 'body_not_object'],
  ])('rejects bad input %j', async (body, error) => {
    expect((await c.call('POST', '/owner/login', body)).json).toEqual({ error });
    expect(c.bsky.calls).toEqual([]);
  });
  it('maps upstream failures to fixed codes without upstream text', async () => {
    const real = c.bsky.fetch;
    for (const [status, error] of [
      [500, 'bluesky_unavailable'],
      [429, 'bluesky_rate_limited'],
    ] as const) {
      const down = createApp({
        now: () => T0,
        fetch: (url, init) =>
          url.includes('/par')
            ? Promise.resolve(new Response('secret upstream text', { status }))
            : real(url, init),
      });
      const res = await down.request(
        ORIGIN + '/owner/login',
        {
          method: 'POST',
          headers: { Origin: UI },
          body: JSON.stringify({ purpose: 'sign-in', handle: names.me }),
        },
        env,
      );
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error });
    }
  });
});

describe('owner sessions', () => {
  it('stores only a hash and reports the owner', async () => {
    await c.signIn();
    expect((await c.call('GET', '/owner/session')).json).toEqual({
      owner: names.me,
      expires_at: T0 + MAX_SECONDS,
    });
    const dump = JSON.stringify(await env.DB.prepare('SELECT * FROM owner_sessions').all());
    expect(dump).not.toContain(c.session);
  });
  it('upgrades a live 30-day login once from its original start and leaves expired cookies rejected', async () => {
    await c.signIn();
    const old = () =>
      env.DB.prepare('UPDATE owner_sessions SET expires_at=created_at+2592000').run();
    await old();
    c.clock += 29 * 86400;
    expect((await c.call('GET', '/owner/session')).json).toEqual({
      owner: names.me,
      expires_at: T0 + MAX_SECONDS,
    });
    c.clock += 2 * 86400;
    expect((await c.call('GET', '/owner/session')).status).toBe(200);
    await old();
    expect((await c.call('GET', '/owner/session')).status).toBe(401);
  });
  it('keeps an idle login for 365 days without extending it on use', async () => {
    await c.signIn();
    c.clock += 365 * 86400 - 1;
    expect((await c.call('GET', '/owner/session')).status).toBe(200);
    c.clock += 1;
    expect((await c.call('GET', '/owner/session')).status).toBe(401);
  });
  it('logs out', async () => {
    await c.signIn();
    expect((await c.call('DELETE', '/owner/session')).status).toBe(204);
    expect((await c.call('GET', '/owner/session')).status).toBe(401);
  });
  it('lets an enrolled approver account sign in, until it is revoked', async () => {
    await c.signIn();
    const id = await c.connect('side');
    const viaSide = new Client();
    const attempt = { purpose: 'sign-in', handle: 'side.example.com' };
    expect((await viaSide.login(attempt)).status).toBe(403);
    await c.call('PATCH', `/owner/accounts/${id}`, { approver: true });
    await viaSide.signIn('side.example.com');
    // Someone else who later takes over the handle is not the approver.
    await env.DB.prepare('UPDATE owned_accounts SET account_id=? WHERE id=?')
      .bind(did('previous'), id)
      .run();
    expect((await new Client().login(attempt)).json).toEqual({ error: 'not_owner' });
    await c.call('POST', `/owner/accounts/${id}/revoke`);
    expect((await viaSide.call('GET', '/owner/session')).status).toBe(401);
    expect((await new Client().login(attempt)).status).toBe(403);
  });
});

describe('accounts', () => {
  beforeEach(async () => {
    await c.signIn();
  });
  it('updates settings and refuses clashes and unknown fields', async () => {
    const id = await c.connect('proj');
    await c.connect('alt');
    const change = { label: 'personal', purpose: 'family', approver: true, courier_ok: true };
    expect((await c.call('PATCH', `/owner/accounts/${id}`, change)).json['account']).toMatchObject(
      change,
    );
    for (const [body, error] of [
      [{ label: 'alt' }, 'label_taken'],
      [{ approver: 'yes' }, 'invalid_field:approver'],
      [{ capabilities: [] }, 'unknown_field:capabilities'],
    ])
      expect((await c.call('PATCH', `/owner/accounts/${id}`, body)).json).toEqual({ error });
    const missing = '/owner/accounts/acct_missing';
    expect((await c.call('PATCH', missing, { purpose: 'x' })).status).toBe(404);
    expect((await c.call('POST', missing + '/verify')).status).toBe(404);
    expect((await c.call('POST', missing + '/revoke')).status).toBe(404);
    expect((await c.call('DELETE', missing)).status).toBe(404);
    const me = await c.connect('me');
    expect(
      (await c.call('PATCH', `/owner/accounts/${me}`, { secondary_attention: true })).json,
    ).toEqual({ error: 'primary_account' });
    expect((await c.login({ purpose: 'connect', handle: names.proj })).json).toEqual({
      error: 'label_or_reconnect',
    });
  });
  it('re-verifies an account and records its health', async () => {
    const id = await c.connect('proj');
    const verify = async () =>
      (await c.call('POST', `/owner/accounts/${id}/verify`)).json['account'];
    c.clock += 60;
    expect(await verify()).toMatchObject({ health: 'ok', last_verified_at: T0 + 60 });
    c.bsky.xrpc['app.bsky.actor.getProfile'] = () => ({ did: did('other'), handle: 'x.example' });
    expect(await verify()).toMatchObject({ health: 'identity_changed' });
    c.bsky.tokens.clear();
    expect(await verify()).toMatchObject({ health: 'unauthorized' });
    await c.call('POST', `/owner/accounts/${id}/revoke`);
    expect((await c.call('PATCH', `/owner/accounts/${id}`, { approver: true })).json).toEqual({
      error: 'account_revoked',
    });
  });
  it('keeps an audit trail without secrets', async () => {
    await c.connect('proj');
    await c.call(
      'POST',
      '/owner/login',
      { purpose: 'sign-in', handle: 'evil.example' },
      { session: '' },
    );
    const res = await c.call('GET', '/owner/audit?limit=500');
    const actions = (res.json['entries'] as { action: string; outcome: string }[]).map(
      (e) => `${e.action}:${e.outcome}`,
    );
    expect(actions).toEqual(['session.create:denied', 'account.connect:ok', 'session.create:ok']);
    expect(res.raw).not.toMatch(/access-|refresh-|code-/);
  });
  it('filters by initiator before limiting, including historical rows and excluding probes', async () => {
    const record = (actor: string, action: string, detail = 'ok', owner = 'owner') =>
      audit(env.DB, T0, { owner, actor, action, target: 'read', detail, outcome: 'ok' });
    await record('mcp:look', 'mcp.tools.call', 'authenticated');
    await record('mcp:secretary', 'shift.served');
    await record('mcp:courier', 'courier.reply');
    await record('mcp:look', 'mcp.refusal', 'discovery_disabled');
    await record('mcp:look', 'mcp.refusal', 'authentication_required');
    await record('mcp:look', 'mcp.refusal', 'invalid_token');
    await record('mcp:look', 'mcp.tools.list', 'anonymous');
    await record('mcp:look', 'oauth.token', 'refresh');
    await record('anonymous', 'session.create');
    await record('owner', 'courier.resume');
    await record('courier:123', 'courier.pause');
    await record('cron', 'poll.notifications');
    await record('system', 'courier.check');
    await record('mcp:look', 'mcp.tools.call', 'authenticated', 'other-owner');
    const page = async (source: string) =>
      (await c.call('GET', '/owner/audit?source=' + source)).json as {
        entries: { action: string; source: string }[];
        nextBefore: number | null;
      };
    const first = await page('agent&limit=2');
    expect(first.entries.map((e) => e.action)).toEqual(['mcp.refusal', 'courier.reply']);
    expect(first.entries.every((e) => e.source === 'agent')).toBe(true);
    await record('mcp:look', 'mcp.tools.call', 'authenticated');
    const second = await page('agent&limit=2&before=' + String(first.nextBefore));
    expect(second.entries.map((e) => e.action)).toEqual(['shift.served', 'mcp.tools.call']);
    expect(second.nextBefore).toBeNull();
    expect((await page('owner')).entries.map((e) => e.action)).toEqual([
      'courier.pause',
      'courier.resume',
      'session.create',
    ]);
    expect((await page('background')).entries.map((e) => e.action)).toEqual([
      'courier.check',
      'poll.notifications',
    ]);
    expect((await page('other')).entries).toHaveLength(5);
    for (const query of ['source=bogus', 'before=-1', 'before=1.5']) {
      expect((await c.call('GET', '/owner/audit?' + query)).status).toBe(400);
    }
  });
});

it('limits discovery settings and exceptions to the owner and active opted-in account', async () => {
  const run = (body: object) => c.call('POST', '/owner/people', body);
  expect((await run({ action: 'view' })).status).toBe(401);
  await c.signIn();
  const account = await c.connect('proj', 'personal');
  await c.call('PATCH', '/owner/accounts/' + account, { discovery: true });
  expect((await run({ action: 'view', account: 'wrong' })).status).toBe(400);
  expect((await run({ action: 'defaults', rules: { daily: 11 } })).status).toBe(400);
  expect((await run({ action: 'defaults', rules: { daily: 2, days: 7 } })).json).toMatchObject({
    daily: 2,
    rules: { days: 7 },
  });
  await env.DB.prepare(
    `WITH RECURSIVE t(n) AS (SELECT 200 UNION ALL SELECT n+1 FROM t WHERE n<220)
 INSERT INTO follow_candidates(owner,account,remote_id,handle,kind,last_touch,strength,metrics)
 SELECT owner,id,CAST(n AS TEXT),'user'||n,'reply',?,6,'{"boosts":2}' FROM t,owned_accounts WHERE label='personal'`,
  )
    .bind(T0 - 8 * 86400)
    .run();
  const view = await run({ action: 'view', account });
  expect(view.json).toMatchObject({ inherited: true, stats: { raw: 21, reasons: { stale: 21 } } });
  const rows = view.json['rows'] as { seq: number }[];
  expect(rows).toHaveLength(20);
  expect(
    (await run({ action: 'view', account, before: view.json['before'] })).json['rows'],
  ).toHaveLength(1);
  const update = { action: 'settings', account, rubric: 'Prefer original writing' };
  expect((await run({ ...update, rules: { days: 14 } })).json).toMatchObject({
    inherited: false,
    daily: 2,
    rubric: update.rubric,
    stats: { awaiting_screening: 21 },
  });
  const hide = { action: 'preference', account, seq: rows[0]?.seq, preference: 'exclude' };
  expect((await run(hide)).json).toMatchObject({ stats: { reasons: { owner_excluded: 1 } } });
  expect((await run({ ...hide, seq: 999999 })).status).toBe(400);
  expect((await run({ ...hide, preference: null })).json).toMatchObject({
    stats: { awaiting_screening: 21 },
  });
  expect((await run({ ...update, rules: null })).json).toMatchObject({
    inherited: true,
    rules: { days: 7 },
  });
  await env.DB.prepare('DELETE FROM discovery_settings').run();
});
