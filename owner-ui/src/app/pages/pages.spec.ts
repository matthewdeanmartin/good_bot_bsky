import { PeoplePage } from './people';
import { discoveryDemo } from '../testing/discovery';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { Browser } from '../core/browser';
import { BlueskyLogin, LoginError } from '../core/login.service';
import type { Account } from '../core/owner-api.service';
import { ApiError, OwnerApi } from '../core/owner-api.service';
import { FakeBrowser } from '../testing/fake-browser';
import { ControlPage, CourierPage } from './courier';
import { AccountsPage } from './accounts';
import { AuditPage } from './audit';
import { ConnectionsPage } from './connections';
import { SessionStore } from '../core/session.store';
import { CallbackPage } from './callback';
import { SignInPage } from './sign-in';

const account = (over: Partial<Account> = {}): Account => ({
  id: 'a1',
  label: 'me',
  handle: 'me@x.io',
  instance: 'x.io',
  purpose: '',
  approver: false,
  courier_ok: false,
  secondary_attention: false,
  discovery: false,
  status: 'active',
  health: 'ok',
  created_at: 1,
  last_verified_at: null,
  ...over,
});

let login: Record<string, ReturnType<typeof vi.fn>>;
let api: Record<string, ReturnType<typeof vi.fn>>;
let browser: FakeBrowser;
let navigate: ReturnType<typeof vi.fn>;

beforeEach(() => {
  login = { begin: vi.fn(), complete: vi.fn(), purpose: vi.fn().mockReturnValue(null) };
  api = {
    unavailable: vi.fn().mockReturnValue(false),
    resume: vi.fn(),
    listAccounts: vi
      .fn()
      .mockResolvedValue([account(), account({ id: 'a2', label: 'old', status: 'revoked' })]),
    updateAccount: vi.fn(),
    verifyAccount: vi.fn(),
    revokeAccount: vi.fn(),
    purgeAccount: vi.fn(),
  };
  browser = new FakeBrowser();
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: BlueskyLogin, useValue: login },
      { provide: OwnerApi, useValue: api },
      { provide: Browser, useValue: browser },
    ],
  });
  navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
});

const text = (el: HTMLElement) => el.textContent.replace(/\s+/g, ' ').trim();

it('offers search and muting as an upgrade for the same courier', async () => {
  api['courier'] = vi.fn().mockResolvedValue({
    paused: false,
    ready: true,
    contacts: [],
    account: 'did:plc:dot',
    handle: 'dot.example.org',
    moderation: false,
  });
  const f = TestBed.createComponent(CourierPage);
  await f.whenStable();
  const el = f.nativeElement as HTMLElement;
  Array.from(el.querySelectorAll('button'))
    .find((b) => b.textContent.includes('Enable search and muting'))!
    .click();
  await f.whenStable();
  expect(login['begin']).toHaveBeenCalledWith({
    purpose: 'courier',
    handle: 'dot.example.org',
    moderation: true,
  });
});
it('reviews pinned actors, controls pause and starts courier login', async () => {
  const state = {
    paused: true,
    ready: false,
    account: '8@example.org',
    handle: 'dot@example.org',
    pins: 'hash',
    contacts: [
      {
        key: '1',
        handle: 'me@example.org',
        self: true,
        approver: true,
      },
    ],
  };
  const command = vi.fn().mockResolvedValue(state);
  api['courier'] = command;
  login['begin']?.mockRejectedValue(new Error());
  const f = TestBed.createComponent(CourierPage);
  await f.whenStable();
  const el = f.nativeElement as HTMLElement;
  const click = async (label: string) => {
    Array.from(el.querySelectorAll('button'))
      .find((b) => b.textContent.includes(label))!
      .click();
    await f.whenStable();
  };
  expect(text(el)).toContain('me@example.org');
  expect(el.querySelector('select')).toBeNull();
  expect(text(el)).toContain('Copies go to me@example.org');
  await click('Approve recipients');
  expect(command).toHaveBeenCalledWith({ pins: 'hash', primary: '1' });
  const control = TestBed.createComponent(ControlPage);
  await control.whenStable();
  command.mockResolvedValueOnce({ ...state, paused: false });
  const actions = control.nativeElement as HTMLElement;
  actions.querySelector('button')!.click();
  await control.whenStable();
  expect(command).toHaveBeenCalledWith({ paused: false });
  actions.querySelector('button')!.click();
  await control.whenStable();
  expect(command).toHaveBeenCalledWith({ paused: true });
  expect(text(el)).not.toContain('Pause all agent activity');
  command.mockResolvedValueOnce({ ready: false, paused: false, contacts: [] });
  await click('Check again');
  await click('Connect Courier account');
  expect(text(el)).toContain('Could not start');
  command.mockRejectedValue(new Error());
  await click('Check again');
  expect(text(el)).toContain('Could not check');
});
it('names the accounts Dot still has to follow', async () => {
  api['courier'] = vi.fn().mockResolvedValue({
    account: 'did:plc:dot',
    handle: 'dot.example.org',
    error: 'missing_follow',
    ready: false,
    paused: false,
    contacts: [],
    missing: [{ handle: 'me.example.org' }, { handle: 'work.example.org' }],
  });
  const f = TestBed.createComponent(CourierPage);
  await f.whenStable();
  const el = f.nativeElement as HTMLElement;
  expect(el.querySelectorAll('.usa-alert li')).toHaveLength(2);
  expect(text(el)).toContain('Follow each one on Bluesky as dot.example.org');
  expect(el.querySelector('.usa-alert button')).toBeNull();
});
it('guides setup instead of offering an empty recipient list', async () => {
  const state = {
    account: '8@example.org',
    handle: 'dot@example.org',
    pins: 'p',
    ready: false,
    paused: false,
    contacts: [],
  };
  api['courier'] = vi.fn().mockResolvedValue(state);
  const f = TestBed.createComponent(CourierPage);
  await f.whenStable();
  const el = f.nativeElement as HTMLElement;
  expect(text(el)).toContain('follow your own account');
  expect(text(el)).toContain('Allow messages from Dot');
  expect(el.querySelector('select')).toBeNull();
  expect(el.querySelector('a[href="/accounts"]')).not.toBeNull();
  expect(text(el)).not.toContain('Allow Dot to message these accounts');
});
it('offers only eligible accounts and requires a choice when there are several', async () => {
  const contacts = ['personal', 'work', 'friend'].map((handle, i) => ({
    key: String(i + 1),
    handle: handle + '@example.org',
    self: i < 2,
    approver: true,
  }));
  const state = { account: '8@example.org', pins: 'p', ready: false, paused: false, contacts };
  api['courier'] = vi.fn().mockResolvedValue(state);
  const f = TestBed.createComponent(CourierPage);
  await f.whenStable();
  const el = f.nativeElement as HTMLElement;
  const select = el.querySelector('select')!;
  expect(select.options).toHaveLength(3);
  expect(select.textContent).not.toContain('friend');
  const button = el.querySelector<HTMLButtonElement>('fieldset > button')!;
  expect(button.disabled).toBe(true);
  select.value = '2';
  select.dispatchEvent(new Event('change'));
  await f.whenStable();
  button.click();
  expect(api['courier']).toHaveBeenCalledWith({ pins: 'p', primary: '2' });
});
it('says which Bluesky setting to change', async () => {
  api['courier'] = vi.fn().mockResolvedValue({
    account: 'did:plc:dot',
    handle: 'dot.example.org',
    checks: ['chat'],
    ready: false,
    contacts: [],
    error: 'unsafe_profile',
  });
  const f = TestBed.createComponent(CourierPage);
  await f.whenStable();
  expect(text(f.nativeElement as HTMLElement)).toContain('only from people you follow');
});
describe('Audit', () => {
  it('preserves the filter when appending older entries and ignores late results', async () => {
    let finish!: (value: unknown) => void;
    const late = new Promise<unknown>((resolve) => {
      finish = resolve;
    });
    api['audit'] = vi
      .fn()
      .mockReturnValueOnce(late)
      .mockResolvedValueOnce({
        entries: [{ id: 4, source: 'agent', action: 'digest' }],
        nextBefore: 4,
      })
      .mockResolvedValueOnce({ entries: [{ id: 2, source: 'agent', action: 'read' }] });
    const f = TestBed.createComponent(AuditPage);
    const page = f.componentInstance;
    page.source.set('agent');
    await page.load();
    finish({ entries: [{ id: 5, action: 'poll' }] });
    await f.whenStable();
    const el = f.nativeElement as HTMLElement;
    expect(el.querySelector('a[aria-current=page]')?.getAttribute('href')).toBe(
      '/audit?source=agent',
    );
    el.querySelector<HTMLButtonElement>('table + button')!.click();
    await f.whenStable();
    expect(api['audit']).toHaveBeenLastCalledWith('agent', 4);
    expect(page.entries().map((e) => e.id)).toEqual([4, 2]);
    expect(el.querySelector('table + button')).toBeNull();
  });
  it('displays activities and refreshes after an error', async () => {
    api['audit'] = vi
      .fn()
      .mockRejectedValueOnce(new Error())
      .mockResolvedValueOnce({
        entries: [
          {
            id: 1,
            at: 1000,
            source: 'agent',
            actor: 'mcp:secretary',
            action: 'shift.served',
            target: 'packet',
            outcome: 'ok',
            detail: '3',
          },
          { id: 2, action: 'poll.notifications', outcome: 'ok', detail: 'resized:10:5:3' },
          { id: 3, action: 'poll.conversations', outcome: 'retry', detail: 'oversized' },
          { id: 4, action: 'poll.notifications', outcome: 'failed', detail: 'oversized' },
        ],
      })
      .mockResolvedValue({ entries: [] });
    const f = TestBed.createComponent(AuditPage);
    await f.whenStable();
    const el = f.nativeElement as HTMLElement;
    expect(el.querySelector('[role=alert]')).toBeTruthy();
    el.querySelector('button')!.click();
    await f.whenStable();
    expect(text(el)).toContain('shift.served');
    expect(text(el)).toContain('3 items');
    expect(text(el)).toContain('Retry succeeded with a smaller batch (10 → 5). Items received: 3.');
    expect(text(el)).toContain('doesn’t record the result');
    expect(text(el)).toContain('kept its place');
    el.querySelector('button')!.click();
    await f.whenStable();
    expect(text(el)).toContain('No recent activity');
  });
});
describe('Dot connections', () => {
  it('resumes consent after sign-in and redirects only after approval', async () => {
    browser.query =
      '?resource=https%3A%2F%2Fbot.example%2Fmcp%2Flook&redirect_uri=https%3A%2F%2Fdot.example';
    const f = TestBed.createComponent(ConnectionsPage);
    await f.whenStable();
    expect(browser.session.getItem('pending_mcp')).toBe(browser.query.slice(1));
    expect(navigate).toHaveBeenCalledWith('/sign-in');
    api['consent'] = vi.fn().mockResolvedValue({ redirect: 'https://dot.example/?code=one' });
    TestBed.inject(SessionStore).set({ token: 's', owner: 'owner', expiresAt: 2e9 });
    const consent = TestBed.createComponent(ConnectionsPage);
    await consent.whenStable();
    expect(browser.navigations).toEqual([]);
    (consent.nativeElement as HTMLElement).querySelector('button')!.click();
    await consent.whenStable();
    expect(api['consent']).toHaveBeenCalledWith(browser.query.slice(1));
    expect(browser.navigations).toEqual(['https://dot.example/?code=one']);
    await consent.componentInstance.cancel();
    expect(navigate).toHaveBeenCalledWith('/accounts');
    api['consent'].mockRejectedValue(new Error());
    await consent.componentInstance.approve();
    expect(consent.componentInstance.error()).toContain('Authorization failed');
  });
  it('lists grants, revokes a selected grant and reports failures', async () => {
    TestBed.inject(SessionStore).set({ token: 's', owner: 'owner', expiresAt: 2e9 });
    api['grants'] = vi
      .fn()
      .mockResolvedValueOnce([
        { id: 'g', role: 'look', audience: 'https://bot/mcp/look', calls: 2, created_at: 1 },
      ])
      .mockResolvedValue([]);
    api['revokeGrant'] = vi.fn().mockResolvedValue(undefined);
    const f = TestBed.createComponent(ConnectionsPage);
    await f.whenStable();
    const el = f.nativeElement as HTMLElement;
    expect(el.textContent).toContain('2 authenticated requests');
    api['setRole'] = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error());
    const select = el.querySelector('select')!;
    const save = el.querySelector('button')!;
    expect(save.disabled).toBe(true);
    select.value = 'courier';
    select.dispatchEvent(new Event('change'));
    await f.whenStable();
    expect(api['setRole']).not.toHaveBeenCalled();
    save.click();
    await f.whenStable();
    expect(api['setRole']).toHaveBeenCalledWith('g', 'courier');
    expect(el.textContent).toContain('now Courier');
    select.value = 'look';
    select.dispatchEvent(new Event('change'));
    await f.whenStable();
    save.click();
    await f.whenStable();
    expect(select.value).toBe('courier');
    expect(el.textContent).toContain('Could not confirm');
    el.querySelector<HTMLButtonElement>('.usa-button--unstyled')!.click();
    await f.whenStable();
    expect(api['revokeGrant']).toHaveBeenCalledWith('g');
    expect(el.textContent).toContain('No active connections');
    api['grants'].mockRejectedValue(new Error());
    await f.componentInstance.load();
    expect(f.componentInstance.error()).toContain('Could not load');
    api['revokeGrant'].mockRejectedValue(new Error());
    await f.componentInstance.revoke('g');
    expect(f.componentInstance.error()).toContain('Could not revoke');
  });
});

describe('SignInPage', () => {
  it('recovers a session before sending the browser to Bluesky', async () => {
    vi.spyOn(browser, 'origin').mockReturnValue('https://goodbot-bsky.local');
    const f = TestBed.createComponent(SignInPage);
    api['unavailable']?.mockReturnValue(true);
    await f.componentInstance.submit();
    expect(login['begin']).not.toHaveBeenCalled();
    api['unavailable']?.mockReturnValue(false);
    TestBed.inject(SessionStore).verified('owner@x.io');
    await f.componentInstance.retry();
    await f.componentInstance.submit();
    expect(navigate).toHaveBeenCalledWith('/accounts');
    expect(login['begin']).not.toHaveBeenCalled();
  });
  it('starts sign-in for the typed handle', async () => {
    const f = TestBed.createComponent(SignInPage);
    await f.whenStable();
    const el = f.nativeElement as HTMLElement;
    const input = el.querySelector('input')!;
    input.value = 'me.bsky.social';
    input.dispatchEvent(new Event('input'));
    el.querySelector('form')!.dispatchEvent(new Event('submit'));
    await f.whenStable();
    expect(login['begin']).toHaveBeenCalledWith({
      purpose: 'sign-in',
      handle: 'me.bsky.social',
    });
  });

  it('shows why it could not start', async () => {
    login['begin']?.mockRejectedValue(new ApiError('unknown_handle', 404));
    const f = TestBed.createComponent(SignInPage);
    await f.componentInstance.submit();
    await f.whenStable();
    expect(text(f.nativeElement as HTMLElement)).toContain('does not know that handle');
    login['begin']?.mockRejectedValue('weird');
    await f.componentInstance.submit();
    await f.whenStable();
    expect(text(f.nativeElement as HTMLElement)).toContain('Could not start the sign-in.');
  });
});

describe('CallbackPage', () => {
  it.each([
    ['sign-in', '', '/accounts'],
    ['sign-in', 'client_id=c', '/authorize?client_id=c'],
    ['connect', 'client_id=c', '/accounts'],
    ['courier', '', '/courier'],
  ])('finishes %s with pending consent %j', async (purpose, pending, target) => {
    browser.query = '?ticket=abc';
    if (pending) browser.session.setItem('pending_mcp', pending);
    login['complete']?.mockResolvedValue(purpose);
    await TestBed.createComponent(CallbackPage).componentInstance.finish();
    expect((login['complete']?.mock.calls[0]?.[0] as URLSearchParams).get('ticket')).toBe('abc');
    expect(navigate).toHaveBeenCalledWith(target);
  });
  it('says an existing session survives a login with the wrong account', async () => {
    TestBed.inject(SessionStore).verified('owner.example.org');
    login['complete']?.mockRejectedValue(new ApiError('not_owner', 403));
    const f = TestBed.createComponent(CallbackPage);
    await f.whenStable();
    expect(text(f.nativeElement as HTMLElement)).toContain('still active as owner.example.org');
  });
  it('explains a refused courier and leads back to its page', async () => {
    login['purpose']?.mockReturnValue('courier');
    login['complete']?.mockRejectedValue(new ApiError('wrong_courier', 400));
    const f = TestBed.createComponent(CallbackPage);
    await f.whenStable();
    const el = f.nativeElement as HTMLElement;
    expect(text(el)).toContain('same courier account');
    expect(el.querySelector('a')?.getAttribute('href')).toBe('/courier');
  });
  it.each([
    [new ApiError('not_owner', 403), 'not one of the owner accounts'],
    [new ApiError('something_new', 400), 'Error: something_new'],
    [new LoginError('This sign-in took too long.'), 'took too long'],
    ['weird', 'Unknown error'],
  ])('explains failure %#', async (err, message) => {
    login['complete']?.mockRejectedValue(err);
    const f = TestBed.createComponent(CallbackPage);
    await f.componentInstance.finish();
    await f.whenStable();
    expect(text(f.nativeElement as HTMLElement)).toContain(message);
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('AccountsPage', () => {
  async function render() {
    const f = TestBed.createComponent(AccountsPage);
    await f.whenStable();
    await f.componentInstance.load();
    await f.whenStable();
    return f;
  }

  it('lists accounts and hides actions for revoked ones', async () => {
    const f = await render();
    const rows = (f.nativeElement as HTMLElement).querySelectorAll('tbody tr');
    expect(rows).toHaveLength(2);
    expect(text(rows[0] as HTMLElement)).toContain('me@x.io');
    expect(text(rows[0] as HTMLElement)).toContain('read only');
    expect(text(rows[1] as HTMLElement)).not.toContain('Revoke');
  });

  it('shows the empty state', async () => {
    api['listAccounts']?.mockResolvedValue([]);
    const f = await render();
    expect(text(f.nativeElement as HTMLElement)).toContain('No accounts connected yet.');
  });

  it('reconnects an account in place', async () => {
    const f = await render();
    await f.componentInstance.reconnect(account());
    expect(login['begin']).toHaveBeenCalledWith({
      purpose: 'connect',
      handle: 'me@x.io',
      reconnect: 'a1',
    });
  });

  it('explains each account permission without changing it', async () => {
    const f = await render();
    const el = f.nativeElement as HTMLElement;
    const buttons = el.querySelectorAll<HTMLButtonElement>(
      'tbody tr:first-child app-permission button',
    );
    const checks = el.querySelectorAll('tbody tr:first-child input');
    expect(buttons).toHaveLength(4);
    for (const [i, text] of [
      'admin sign-in',
      'chat messages',
      'suggest people',
      'unread chats',
    ].entries()) {
      const button = buttons[i]!;
      const tip = el.querySelector<HTMLElement>('#' + button.getAttribute('aria-describedby')!)!;
      expect(checks[i]?.getAttribute('aria-describedby')).toBe(tip.id);
      expect(tip.hidden).toBe(true);
      button.parentElement!.dispatchEvent(new MouseEvent('mouseenter'));
      await f.whenStable();
      expect(tip.hidden).toBe(false);
      button.parentElement!.dispatchEvent(new MouseEvent('mouseleave'));
      await f.whenStable();
      expect(tip.hidden).toBe(true);
      button.focus();
      await f.whenStable();
      expect(tip.hidden).toBe(false);
      expect(tip.textContent).toContain(text);
      button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await f.whenStable();
      expect(tip.hidden).toBe(true);
      button.click();
      await f.whenStable();
      expect(tip.hidden).toBe(false);
      button.blur();
      await f.whenStable();
      expect(tip.hidden).toBe(true);
    }
    expect(api['updateAccount']).not.toHaveBeenCalled();
  });

  it('explains blocked connections and accepts a complete form', async () => {
    const f = await render();
    const el = f.nativeElement as HTMLElement;
    const submit = el.querySelector<HTMLButtonElement>('button[type=submit]')!;
    const hint = el.querySelector('#connect-help')!;
    const fill = async (id: string, value: string) => {
      const input = el.querySelector<HTMLInputElement>(id)!;
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await f.whenStable();
    };
    expect(hint.textContent).toContain('full handle');
    await fill('#c-handle', 'justaname');
    expect(hint.textContent).toContain('full handle');
    await fill('#c-handle', '@me.bsky.social');
    expect(hint.textContent).toContain('Enter a label');
    await fill('#c-label', 'me.bsky');
    expect(hint.textContent).toContain('Invalid label');
    expect(submit.disabled).toBe(true);
    await f.componentInstance.connect();
    expect(login['begin']).not.toHaveBeenCalled();
    await fill('#c-label', 'me');
    await fill('#c-purpose', 'x'.repeat(501));
    expect(hint.textContent).toContain('500');
    expect(submit.disabled).toBe(true);
    await fill('#c-purpose', '');
    expect(hint.textContent.trim()).toBe('');
    expect(submit.disabled).toBe(false);
    submit.click();
    expect(login['begin']).toHaveBeenCalledWith({
      purpose: 'connect',
      handle: '@me.bsky.social',
      label: 'me',
      about: '',
    });
  });

  it('wires the checkboxes and buttons in the table and the connect form', async () => {
    const f = await render();
    const el = f.nativeElement as HTMLElement;
    const page = f.componentInstance;
    const update = vi.spyOn(page, 'update').mockResolvedValue();
    const verify = vi.spyOn(page, 'verify').mockResolvedValue();
    const revoke = vi.spyOn(page, 'revoke').mockResolvedValue();
    const purge = vi.spyOn(page, 'purge').mockResolvedValue();
    const reconnect = vi.spyOn(page, 'reconnect').mockResolvedValue();
    const connect = vi.spyOn(page, 'connect').mockResolvedValue();
    const firstRow = el.querySelector<HTMLElement>('tbody tr')!;
    const [approver, courier, discovery, secondary] = Array.from(
      firstRow.querySelectorAll('input'),
    );
    approver?.dispatchEvent(new Event('change'));
    courier?.dispatchEvent(new Event('change'));
    discovery?.dispatchEvent(new Event('change'));
    secondary?.dispatchEvent(new Event('change'));
    expect(update.mock.calls.map((c) => c[1])).toEqual([
      { approver: true },
      { courier_ok: true },
      { discovery: true },
      { secondary_attention: true },
    ]);
    const buttons = Array.from(firstRow.querySelectorAll<HTMLButtonElement>('.actions button'));
    buttons.forEach((b) => {
      b.click();
    });
    expect([verify, revoke, reconnect, purge].map((s) => s.mock.calls.length)).toEqual([
      1, 1, 1, 1,
    ]);
    el.querySelector('form')!.dispatchEvent(new Event('submit'));
    expect(connect).toHaveBeenCalled();
  });

  it('updates, verifies, revokes and purges', async () => {
    const f = await render();
    const page = f.componentInstance;
    const a = account();
    api['updateAccount']?.mockResolvedValue(account({ approver: true }));
    await page.update(a, { approver: true });
    expect(api['updateAccount']).toHaveBeenCalledWith('a1', { approver: true });
    api['verifyAccount']?.mockResolvedValue(account({ health: 'unauthorized' }));
    await page.verify(a);
    await f.whenStable();
    expect(text(f.nativeElement as HTMLElement)).toContain('unauthorized');

    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await page.revoke(a);
    await page.purge(a);
    expect(api['revokeAccount']).not.toHaveBeenCalled();
    expect(api['purgeAccount']).not.toHaveBeenCalled();

    confirm.mockReturnValue(true);
    api['revokeAccount']?.mockResolvedValue({
      account: account({ status: 'revoked' }),
      revoked_upstream: true,
    });
    await page.revoke(a);
    await page.purge(a);
    await f.whenStable();
    expect((f.nativeElement as HTMLElement).querySelectorAll('tbody tr')).toHaveLength(1);
  });

  it('restores a rejected setting and allows retry without showing a false success', async () => {
    const f = await render();
    const el = f.nativeElement as HTMLElement;
    const box = el.querySelector<HTMLInputElement>(
      'input[aria-describedby$="secondary_attention-help"]',
    )!;
    api['updateAccount']
      ?.mockRejectedValueOnce(new ApiError('primary_account', 409))
      .mockResolvedValueOnce(account({ secondary_attention: true }));
    box.click();
    await f.whenStable();
    expect(box.checked).toBe(false);
    expect(el.querySelector('[role=alert]')?.textContent).toContain('configured owner');
    box.click();
    await f.whenStable();
    expect(box.checked).toBe(true);
    expect(el.querySelector('[role=alert]')).toBeNull();
    expect(text(el)).toContain('Permissions saved');
  });

  it('shows errors', async () => {
    api['listAccounts']?.mockRejectedValue(new ApiError('no_session', 401));
    let f = await render();
    expect(text(f.nativeElement as HTMLElement)).toContain('Error: no_session');
    api['listAccounts']?.mockRejectedValue(new Error('offline'));
    f = await render();
    expect(text(f.nativeElement as HTMLElement)).toContain('Unknown error');
    api['listAccounts']?.mockRejectedValue('weird');
    f = await render();
    expect(text(f.nativeElement as HTMLElement)).toContain('Unknown error');
  });
});

it('shows checks separately from reviews and edits only active discovery accounts', async () => {
  api['people'] = vi.fn().mockImplementation(() => Promise.resolve(structuredClone(discoveryDemo)));
  api['listAccounts']!.mockResolvedValue([
    account({ discovery: true }),
    account({ id: 'a2' }),
    account({ id: 'b', status: 'revoked', discovery: true }),
  ]);
  const f = TestBed.createComponent(PeoplePage);
  await f.whenStable();
  const el = f.nativeElement as HTMLElement;
  expect(text(el)).toContain('Already following (2)');
  const select = el.querySelector<HTMLSelectElement>('#scope')!;
  expect(select.options.length).toBe(2);
  select.value = 'a1';
  select.dispatchEvent(new Event('change'));
  await f.whenStable();
  expect(text(el)).toContain('news@example.org');
  expect(el.querySelector('fieldset')?.disabled).toBe(true);
  el.querySelector<HTMLInputElement>('#inherit')!.click();
  await f.whenStable();
  expect(el.querySelector('fieldset')?.disabled).toBe(false);
  el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
  await f.whenStable();
  expect(api['people']).toHaveBeenLastCalledWith({
    action: 'settings',
    account: 'a1',
    rubric: discoveryDemo.rubric,
    rules: discoveryDemo.rules,
  });
  api['people'].mockRejectedValue(new Error('network'));
  await f.componentInstance.load();
  f.detectChanges();
  expect(text(el)).toContain('Could not load');
});

it('saves budget and filters and sends a queue exception separately', async () => {
  const people = vi.fn().mockImplementation(() => Promise.resolve(structuredClone(discoveryDemo)));
  api['people'] = people;
  api['listAccounts']!.mockResolvedValue([account({ discovery: true })]);
  const f = TestBed.createComponent(PeoplePage);
  await f.whenStable();
  const el = f.nativeElement as HTMLElement;
  const set = (id: string, value: string) => {
    const input = el.querySelector<HTMLInputElement>('#' + id)!;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  set('daily', '0');
  set('days', '7');
  set('languages', 'de, en');
  el.querySelector<HTMLInputElement>('#followersOnly')!.click();
  el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
  await f.whenStable();
  expect(people).toHaveBeenLastCalledWith({
    action: 'defaults',
    rules: { ...discoveryDemo.rules, daily: 0, days: 7, languages: 'de, en', followersOnly: true },
  });
  f.componentInstance.select('a1');
  await f.whenStable();
  const choice = el.querySelector<HTMLSelectElement>('td select')!;
  choice.value = 'exclude';
  choice.dispatchEvent(new Event('change'));
  await f.whenStable();
  expect(people).toHaveBeenLastCalledWith({
    action: 'preference',
    account: 'a1',
    seq: 1,
    preference: 'exclude',
  });
  set('rubric', 'Try this');
  el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
  await f.whenStable();
  expect(people).toHaveBeenLastCalledWith({
    action: 'settings',
    account: 'a1',
    rubric: 'Try this',
    rules: null,
  });
  people.mockResolvedValueOnce({ ...discoveryDemo, rows: [] });
  await f.componentInstance.load(1);
  expect(f.componentInstance.data()?.rows.length).toBe(1);
  people.mockRejectedValueOnce(new ApiError('invalid_request', 400));
  await f.componentInstance.load();
  expect(f.componentInstance.error()).toContain('language codes');
});
