import { HttpClient, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { FakeBrowser } from '../testing/fake-browser';
import { Browser, LOCATION } from './browser';
import { API_BASE } from './config';
import { BlueskyLogin } from './login.service';
import { ApiError, OwnerApi } from './owner-api.service';
import { courierProblem, instructions } from './courier-setup';
import { SessionStore } from './session.store';

let browser: FakeBrowser;
let http: HttpTestingController;

function setup(): void {
  browser = new FakeBrowser();
  TestBed.configureTestingModule({
    providers: [
      provideHttpClient(),
      provideHttpClientTesting(),
      provideRouter([]),
      { provide: Browser, useValue: browser },
      { provide: API_BASE, useValue: 'http://api.test' },
    ],
  });
  http = TestBed.inject(HttpTestingController);
}

/** Lets awaited microtasks (crypto, firstValueFrom) run before the next expectation. */
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('SessionStore', () => {
  beforeEach(setup);

  it('persists, restores and clears the session', () => {
    const store = TestBed.inject(SessionStore);
    expect(store.signedIn()).toBe(false);
    store.set({ token: 't', owner: 'me@x.io', expiresAt: Date.now() / 1000 + 60 });
    expect(TestBed.runInInjectionContext(() => new SessionStore()).session()?.owner).toBe(
      'me@x.io',
    );
    store.clear();
    expect(browser.session.length).toBe(0);
    expect(store.signedIn()).toBe(false);
  });

  it.each([
    ['expired', JSON.stringify({ token: 't', owner: 'o', expiresAt: 1 })],
    ['malformed', JSON.stringify({ token: 1 })],
    ['not json', '{'],
  ])('ignores a stored session that is %s', (_name, raw) => {
    browser.session.setItem('gb.session.http://api.test', raw);
    expect(TestBed.inject(SessionStore).session()).toBeNull();
  });
});

describe('OwnerApi', () => {
  beforeEach(setup);
  afterEach(() => {
    http.verify();
  });

  it.each(['https://goodbot-bsky.local', 'https://goodbot-bsky.localhost:8844'])(
    'verifies HTTPS identity across tabs and clears it on sign-out at %s',
    async (origin) => {
      vi.spyOn(browser, 'origin').mockReturnValue(origin);
      const api = TestBed.inject(OwnerApi);
      const done = api.finishLogin('ticket', 'claim');
      const login = http.expectOne('/owner/login/finish');
      expect(login.request.headers.get('X-Good-Bot-API')).toBe('http://api.test');
      login.flush({ purpose: 'sign-in', owner: 'me', expires_at: Date.now() / 1000 + 600 });
      await done;
      browser.session.clear();
      const other = TestBed.runInInjectionContext(() => new SessionStore());
      expect(other.session()).toBeNull();
      const check = api.initialize();
      http.expectOne('/owner/session').flush({ owner: 'me' });
      await check;
      const key = 'gb.session.http://api.test';
      expect(browser.local.getItem(key)).not.toContain('token');
      const list = api.listAccounts();
      const req = http.expectOne('/owner/accounts');
      expect(req.request.headers.has('Authorization')).toBe(false);
      req.flush({ error: 'upstream_unauthorized' }, { status: 401, statusText: 'revoked' });
      await expect(list).rejects.toBeInstanceOf(ApiError);
      expect(TestBed.inject(SessionStore).signedIn()).toBe(true);
      const out = api.signOut();
      http.expectOne('/owner/session').flush(null);
      await out;
      window.dispatchEvent(new StorageEvent('storage', { key }));
      http
        .expectOne('/owner/session')
        .flush({ error: 'no_session' }, { status: 401, statusText: 'expired' });
      await tick();
      expect(other.signedIn()).toBe(false);
    },
  );

  it('recovers the cookie without storage, ignores stale display data and retries outages', async () => {
    vi.spyOn(browser, 'origin').mockReturnValue('https://goodbot-bsky.local');
    browser.local.setItem(
      'gb.session.http://api.test',
      JSON.stringify({ owner: 'wrong', expiresAt: 2e9 }),
    );
    const api = TestBed.inject(OwnerApi);
    const store = TestBed.inject(SessionStore);
    expect(store.session()).toBeNull();
    const missing = api.initialize();
    http
      .expectOne('/owner/session')
      .flush({ error: 'no_session' }, { status: 401, statusText: 'missing' });
    await missing;
    expect(store.signedIn()).toBe(false);
    browser.local.clear();
    const offline = api.resume();
    http
      .expectOne('/owner/session')
      .flush({ error: 'worker_unavailable' }, { status: 502, statusText: 'offline' });
    await offline;
    expect(api.unavailable()).toBe(true);
    const retry = api.resume();
    http.expectOne('/owner/session').flush({ owner: 'owner@x.io', expires_at: 2e9 });
    await retry;
    expect(store.session()).toEqual({ owner: 'owner@x.io', expiresAt: 2e9 });
    expect(api.unavailable()).toBe(false);
    const nav = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    http
      .expectOne('/owner/session')
      .flush({ error: 'no_session' }, { status: 401, statusText: 'expired' });
    await tick();
    expect(nav).toHaveBeenCalledWith('/sign-in');
    expect(store.signedIn()).toBe(false);
  });

  it('creates a session without sending a bearer', async () => {
    const api = TestBed.inject(OwnerApi);
    const done = api.finishLogin('ticket', 'claim');
    const req = http.expectOne('http://api.test/owner/login/finish');
    expect(req.request.method).toBe('POST');
    expect(req.request.headers.has('Authorization')).toBe(false);
    expect(req.request.body).toEqual({ ticket: 'ticket', claim: 'claim' });
    req.flush({
      purpose: 'sign-in',
      session: 's1',
      owner: 'me@x.io',
      expires_at: 2_000_000_000,
    });
    expect(await done).toBe('sign-in');
    expect(TestBed.inject(SessionStore).session()).toEqual({
      token: 's1',
      owner: 'me@x.io',
      expiresAt: 2_000_000_000,
    });
  });

  it('sends the bearer and hits each account route', async () => {
    TestBed.inject(SessionStore).set({
      token: 's1',
      owner: 'o',
      expiresAt: Date.now() / 1000 + 60,
    });
    const api = TestBed.inject(OwnerApi);
    const account = { id: 'a/1' };
    const cases: [Promise<unknown>, string, string, object | null][] = [
      [api.audit(), 'GET', '/owner/audit', { entries: [] }],
      [api.people({ action: 'view' }), 'POST', '/owner/people', { daily: 3 }],
      [api.courier(), 'GET', '/owner/courier', { paused: false }],
      [api.courier({ paused: true }), 'POST', '/owner/courier', { paused: true }],
      [api.setRole('g/1', 'secretary'), 'PATCH', '/owner/mcp/grants/g%2F1', null],
      [api.listAccounts(), 'GET', '/owner/accounts', { accounts: [] }],
      [api.updateAccount('a/1', { approver: true }), 'PATCH', '/owner/accounts/a%2F1', { account }],
      [api.verifyAccount('a/1'), 'POST', '/owner/accounts/a%2F1/verify', { account }],
      [
        api.revokeAccount('a/1'),
        'POST',
        '/owner/accounts/a%2F1/revoke',
        { account, revoked_upstream: true },
      ],
      [api.purgeAccount('a/1'), 'DELETE', '/owner/accounts/a%2F1', null],
    ];
    for (const [promise, method, path, body] of cases) {
      const req = http.expectOne({ url: `http://api.test${path}`, method });
      expect(req.request.method).toBe(method);
      expect(req.request.headers.get('Authorization')).toBe('Bearer s1');
      req.flush(body);
      await promise;
    }
    const connect = api.finishLogin('t', 'c');
    http.expectOne('http://api.test/owner/login/finish').flush({ purpose: 'connect', account });
    expect(await connect).toBe('connect');
    // Connecting an account leaves the owner's own session alone.
    expect(TestBed.inject(SessionStore).session()?.token).toBe('s1');
  });

  it('passes the audit source and cursor, rejecting an unfiltered legacy response', async () => {
    const api = TestBed.inject(OwnerApi);
    const page = api.audit('agent', 50);
    http
      .expectOne('http://api.test/owner/audit?source=agent&before=50')
      .flush({ source: 'agent', entries: [], nextBefore: null });
    await expect(page).resolves.toMatchObject({ source: 'agent', entries: [] });
    const old = api.audit('owner');
    http.expectOne('http://api.test/owner/audit?source=owner').flush({ entries: [] });
    await expect(old).rejects.toEqual(new ApiError('audit_filter_unavailable', 400));
  });
  it('turns Worker errors into ApiError codes', async () => {
    const api = TestBed.inject(OwnerApi);
    const done = api.startLogin({} as never);
    http
      .expectOne('http://api.test/owner/login')
      .flush({ error: 'label_taken' }, { status: 409, statusText: 'Conflict' });
    await expect(done).rejects.toEqual(new ApiError('label_taken', 409));

    const offline = api.listAccounts();
    http.expectOne('http://api.test/owner/accounts').error(new ProgressEvent('error'));
    await expect(offline).rejects.toMatchObject({ code: 'network_error' });
  });

  it('signs out on 401 and goes to sign-in', async () => {
    const store = TestBed.inject(SessionStore);
    store.set({ token: 's1', owner: 'o', expiresAt: Date.now() / 1000 + 60 });
    const router = TestBed.inject(Router);
    const nav = vi.spyOn(router, 'navigateByUrl').mockResolvedValue(true);
    const done = TestBed.inject(OwnerApi).listAccounts();
    http
      .expectOne('http://api.test/owner/accounts')
      .flush({ error: 'no_session' }, { status: 401, statusText: 'x' });
    await expect(done).rejects.toBeInstanceOf(ApiError);
    expect(store.signedIn()).toBe(false);
    expect(nav).toHaveBeenCalledWith('/sign-in');
  });

  it('clears the session on sign-out even if the Worker is unreachable', async () => {
    const store = TestBed.inject(SessionStore);
    store.set({ token: 's1', owner: 'o', expiresAt: Date.now() / 1000 + 60 });
    vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    const done = TestBed.inject(OwnerApi).signOut();
    http.expectOne('http://api.test/owner/session').error(new ProgressEvent('error'));
    await expect(done).rejects.toBeInstanceOf(ApiError);
    expect(store.signedIn()).toBe(false);
  });

  it('rethrows non-HTTP errors untouched', async () => {
    const api = TestBed.inject(OwnerApi);
    const boom = new Error('boom');
    vi.spyOn(TestBed.inject(HttpClient), 'request').mockImplementation(() => {
      throw boom;
    });
    await expect(api.listAccounts()).rejects.toBe(boom);
  });
});

it('explains courier problems and setup in plain words', () => {
  expect(instructions(['chat'])[0]).toContain('people you follow');
  expect(instructions(['new_check'])[0]).toContain('manually');
  for (const code of [
    'unsafe_profile',
    'too_many_follows',
    'wrong_courier',
    'owned_courier',
    'invalid_courier_identity',
    'missing_follow',
    'blocked_account',
    'verification_failed',
  ])
    expect(courierProblem(code).length).toBeGreaterThan(30);
});

describe('BlueskyLogin', () => {
  beforeEach(setup);
  afterEach(() => {
    http.verify();
  });
  const start = async (url = 'https://bsky.social/oauth/authorize?request_uri=u') => {
    const done = TestBed.inject(BlueskyLogin).begin({
      purpose: 'connect',
      handle: ' @Me.BSKY.social ',
      label: 'me',
    });
    const req = http.expectOne('http://api.test/owner/login');
    expect(req.request.body).toMatchObject({ handle: 'me.bsky.social', label: 'me' });
    req.flush({ url, claim: 'secret-claim' });
    return done;
  };
  it('keeps the claim in this tab, away from the address, and uses it once', async () => {
    const login = TestBed.inject(BlueskyLogin);
    await start();
    expect(browser.navigations).toEqual(['https://bsky.social/oauth/authorize?request_uri=u']);
    expect(browser.local.length).toBe(0);
    expect(login.purpose()).toBe('connect');
    const done = login.complete(new URLSearchParams({ ticket: 't' }));
    const req = http.expectOne('http://api.test/owner/login/finish');
    expect(req.request.body).toEqual({ ticket: 't', claim: 'secret-claim' });
    req.flush({ purpose: 'connect' });
    expect(await done).toBe('connect');
    await expect(login.complete(new URLSearchParams({ ticket: 't' }))).rejects.toThrow(
      'No sign-in is in progress',
    );
  });
  it.each(['javascript:alert(1)', 'http://bsky.social/x', 'nonsense'])(
    'never sends the browser to %s',
    async (url) => {
      await expect(start(url)).rejects.toThrow('unusable');
      expect(browser.navigations).toEqual([]);
      expect(browser.session.length).toBe(0);
    },
  );
  it('explains what Bluesky refused, and ignores damaged state', async () => {
    const login = TestBed.inject(BlueskyLogin);
    for (const [error, message] of [
      ['excess_scopes', 'more than Good Bot may hold'],
      ['denied', 'approval'],
      ['new_code', 'could not sign you in'],
    ] as const)
      await expect(login.complete(new URLSearchParams({ error }))).rejects.toThrow(message);
    for (const raw of ['{', 'null', '{"claim":1}']) {
      browser.session.setItem('gb.login', raw);
      expect(login.purpose()).toBeNull();
    }
  });
});

describe('Browser and config defaults', () => {
  it('reads and navigates through the injected Location', () => {
    const assign = vi.fn();
    TestBed.configureTestingModule({
      providers: [
        { provide: LOCATION, useValue: { origin: 'http://o.test', search: '?a=1', assign } },
      ],
    });
    const b = TestBed.inject(Browser);
    expect(b.origin()).toBe('http://o.test');
    expect(b.search()).toBe('?a=1');
    b.navigate('https://x.io/oauth/authorize');
    expect(assign).toHaveBeenCalledWith('https://x.io/oauth/authorize');
    expect(b.local).toBe(localStorage);
  });

  it('defaults to the local Worker and the real Location', () => {
    expect(TestBed.inject(API_BASE)).toBe('http://127.0.0.1:8788');
    expect(TestBed.inject(LOCATION)).toBe(location);
  });
});
