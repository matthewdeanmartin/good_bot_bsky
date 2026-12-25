import { getAccount, listAccounts, openAccount } from '../owner/accounts';
import { screen } from '../mcp/screen';
import { SNAPSHOT_TTL } from '../mcp/snapshot';
import { budgetWindow } from '../mcp/follow-review';
import { MAX_BYTES, UpstreamError } from '../bsky/client';
import { handleOf, handleShape } from '../mcp/conversation';
import { object } from '../mcp/format';
import { readOwnerConfig } from '../owner/config';
import type { Deps } from '../owner/routes';
import { Backoff, rateWindow, recordFailure, recordWindow, reserve } from './budget';
import { commitPage, loadCursor, placeOf } from './pages';
import type { Job } from './pages';
import type { Stream } from './triage';
import { runWatches } from './watches';
import { HIT_TTL } from '../mcp/watch';

const day = 86400;
export async function enqueueTick(
  db: D1Database,
  send: (jobs: Job[]) => Promise<unknown>,
  tick: number,
) {
  await db.batch([
    db
      .prepare(
        'DELETE FROM follow_candidates WHERE reviewed_at IS NULL AND last_touch<? AND ticket IS NULL',
      )
      .bind(tick - 90 * day),
    db
      .prepare(
        "UPDATE follow_candidates SET ticket=NULL WHERE ticket IS NOT NULL AND day<date(?, 'unixepoch', '-2 days')",
      )
      .bind(tick),
    db.prepare('DELETE FROM snapshots WHERE created_at<=?').bind(tick - SNAPSHOT_TTL),
    db.prepare('DELETE FROM watch_hits WHERE found_at<=?').bind(tick - HIT_TTL),
    db.prepare('DELETE FROM shift_packets WHERE created_at<=?').bind(tick - 7 * day),
    db.prepare('DELETE FROM items WHERE acked_at<=?').bind(tick - 37 * day),
    db.prepare(
      "DELETE FROM reader_decisions WHERE kind='seen' AND NOT EXISTS (SELECT 1 FROM items i WHERE i.owner=reader_decisions.owner AND i.account=reader_decisions.account AND i.ref=reader_decisions.ref)",
    ),
    db
      .prepare(
        'UPDATE items SET body=NULL,snippet=NULL,cw=NULL WHERE acked_at<=? AND body IS NOT NULL',
      )
      .bind(tick - 7 * day),
    db.prepare(
      'DELETE FROM poll_hosts WHERE NOT EXISTS(SELECT 1 FROM owned_accounts a WHERE a.owner=poll_hosts.owner AND a.instance=poll_hosts.instance)',
    ),
  ]);
  const accounts = await db
    .prepare(
      `SELECT owner,id AS account FROM owned_accounts a WHERE status='active'
    AND NOT EXISTS(SELECT 1 FROM owner_control WHERE owner=a.owner AND paused=1) ORDER BY id`,
    )
    .all<{ owner: string; account: string }>();
  for (let i = 0; i < accounts.results.length; i += 100)
    await send(accounts.results.slice(i, i + 100).map((a) => ({ ...a, tick })));
}
export async function poll(env: Env, j: Job, deps: Deps) {
  const db = env.DB;
  const ownedId = await db
    .prepare(
      `SELECT account_id FROM owned_accounts a WHERE owner=? AND id=? AND status='active'
    AND NOT EXISTS(SELECT 1 FROM owner_control WHERE owner=a.owner AND paused=1)`,
    )
    .bind(j.owner, j.account)
    .first<string>('account_id');
  if (!ownedId) return;
  const config = await readOwnerConfig(env);
  if (!config) throw new Error('poll_unconfigured');
  const session = await openAccount(db, config.masterKey, deps, j.owner, j.account);
  const row = await getAccount(db, j.owner, j.account);
  if (!session || !row) return;
  await db
    .prepare(
      'INSERT OR IGNORE INTO account_health(owner,account) SELECT owner,id FROM owned_accounts WHERE owner=? AND id=?',
    )
    .bind(j.owner, j.account)
    .run();
  const retry = await db
    .prepare('SELECT retry_at FROM account_health WHERE owner=? AND account=?')
    .bind(j.owner, j.account)
    .first<number>('retry_at');
  if (retry !== null && retry > deps.now()) return;
  let retryAt = 0,
    polled = false;
  const request = async <T>(read: (headers: (h: Headers) => void) => Promise<T>) => {
    const now = deps.now();
    await reserve(db, j, row.instance, now);
    let headers = new Headers();
    retryAt = 0;
    try {
      const value = await read((h) => {
        headers = h;
        const retry = h.get('Retry-After') ?? '';
        const seconds = /^\d+$/.test(retry) ? Number(retry) : Date.parse(retry) / 1000 - now;
        if (Number.isFinite(seconds) && seconds > 0)
          retryAt = Math.min(253402300799, now + Math.ceil(seconds));
        const window = rateWindow(h, now);
        if (window?.remaining === 0) retryAt = Math.max(retryAt, window.reset);
      });
      return { value, headers };
    } finally {
      await recordWindow(db, j, rateWindow(headers, now));
    }
  };
  let stage: Stream | 'verify' | 'discovery' | 'watches' = 'verify';
  try {
    const now = deps.now();
    if (row.health === 'identity_changed' || (row.last_verified_at ?? 0) <= now - day) {
      const { value } = await request((h) =>
        deps.read(session, '/accounts/verify_credentials', {}, h),
      );
      const me = object(value);
      if (me['id'] !== ownedId || !handleShape.test(String(me['acct'])))
        throw new Backoff('identity_changed', now + day);
      // The DID is the identity. People change handles, so just follow along.
      await db
        .prepare(
          "UPDATE owned_accounts SET last_verified_at=?,handle=? WHERE owner=? AND id=? AND status='active'",
        )
        .bind(now, handleOf(String(me['acct'])), j.owner, j.account)
        .run();
    }
    for (const stream of ['notifications', 'conversations'] as const) {
      stage = stream;
      const limit = stream === 'notifications' ? 3 : 1;
      for (let page = 0; page < limit; page++) {
        const state = await loadCursor(db, j, stream);
        if (
          !state ||
          state.tick > j.tick ||
          (state.tick === j.tick && (!state.backlog || state.pages >= limit))
        )
          break;
        const received = deps.now();
        let pageSize = state.page_size;
        let bytes = MAX_BYTES;
        const params = new URLSearchParams({ limit: String(pageSize) });
        const { next } = placeOf(state.position, received);
        if (next) params.set('max_id', next);
        // Retry the same cursor within the existing host and token budgets.
        const fetchPage = () =>
          request((h) =>
            deps.read(session, '/' + stream, params, h, (n) => {
              bytes = n;
            }),
          );
        let result;
        for (;;) {
          try {
            result = await fetchPage();
            break;
          } catch (error) {
            if (
              !(error instanceof UpstreamError) ||
              error.reason !== 'oversized' ||
              pageSize === 1 ||
              retryAt > deps.now()
            )
              throw error;
            pageSize = Math.max(1, Math.floor(pageSize / 2));
            params.set('limit', String(pageSize));
          }
        }
        const { value: raw } = result;
        // Only grow for a busy stream. Leave headroom for larger rows and
        // avoid probing a recently rejected size on every scheduled run.
        const grow =
          pageSize === state.page_size &&
          received >= state.grow_after &&
          Array.isArray(raw) &&
          raw.length === pageSize &&
          bytes <= MAX_BYTES / 3 &&
          (state.tick === j.tick ? state.pages + 1 : 1) === limit;
        const nextSize = grow ? Math.min(40, pageSize * 2) : pageSize;
        polled = true;
        if (!(await commitPage(db, j, stream, state, raw, ownedId, received, pageSize, nextSize)))
          break;
      }
    }
    const accounts = polled ? await listAccounts(db, j.owner) : [];
    if (polled) {
      stage = 'watches';
      await runWatches(
        db,
        j,
        deps.now,
        new Set([...config.ownerHandles, ...accounts.map((a) => a.handle)]),
        async (path, params = {}, onHeaders) =>
          (
            await request((h) =>
              deps.read(session, path, params, (headers) => {
                h(headers);
                onHeaders?.(headers);
              }),
            )
          ).value,
      );
    }
    if (polled && row.discovery) {
      stage = 'discovery';
      const account = accounts.find(
        (a) => a.id === j.account && a.discovery && a.status === 'active',
      );
      if (account) {
        const get = async (path: string, params = new URLSearchParams()) =>
          (await request((h) => deps.read(session, '/accounts/' + path, params, h))).value;
        await screen(
          db,
          j.owner,
          account,
          deps.now(),
          budgetWindow(deps.now()).today,
          get,
          new Set([...config.ownerHandles, ...accounts.map((a) => a.handle)]),
          true,
        );
      }
    }
    if (polled)
      await db
        .prepare(
          "UPDATE owned_accounts SET health='ok' WHERE owner=?1 AND id=?2 AND status='active' AND NOT EXISTS(SELECT 1 FROM account_health WHERE owner=?1 AND account=?2 AND retry_at>?3)",
        )
        .bind(j.owner, j.account, deps.now())
        .run();
  } catch (error) {
    if (!(error instanceof UpstreamError || error instanceof Backoff)) throw error;
    await recordFailure(db, j, error, deps.now(), retryAt, stage);
  }
}
