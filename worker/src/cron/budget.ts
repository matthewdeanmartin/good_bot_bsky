import type { UpstreamError } from '../bsky/client';
import type { Job } from './pages';
import type { Stream } from './triage';
import { audit } from '../audit';

export class Backoff extends Error {
  constructor(
    readonly health: string,
    readonly until: number,
  ) {
    super(health);
  }
}
/**
 * Fixed five-minute allowance shared by every account. Bluesky limits by IP
 * address (3000 requests in five minutes), so the accounts share one budget.
 */
export async function reserve(db: D1Database, j: Job, host: string, now: number) {
  const { owner, account } = j;
  const token = await db
    .prepare(
      `UPDATE account_health SET remaining=CASE WHEN reset_at>?3 THEN remaining-1 ELSE NULL END
    WHERE owner=?1 AND account=?2 AND retry_at<=?3 AND (remaining IS NULL OR remaining>0 OR reset_at<=?3)`,
    )
    .bind(owner, account, now)
    .run();
  if (!token.meta.changes) {
    const state = await db
      .prepare(
        'SELECT max(retry_at,reset_at) AS until FROM account_health WHERE owner=? AND account=?',
      )
      .bind(owner, account)
      .first<number>('until');
    throw new Backoff('rate_limited', state ?? now + 60);
  }
  const hostClaim = await db
    .prepare(
      `INSERT INTO poll_hosts(owner,instance,window_end,used) VALUES(?1,?2,?3+300,1)
    ON CONFLICT(owner,instance) DO UPDATE SET used=CASE WHEN window_end<=?3 THEN 1 ELSE used+1 END,
      window_end=CASE WHEN window_end<=?3 THEN ?3+300 ELSE window_end END
    WHERE window_end<=?3 OR used<1000`,
    )
    .bind(owner, host, now)
    .run();
  if (!hostClaim.meta.changes) {
    const until = await db
      .prepare('SELECT window_end FROM poll_hosts WHERE owner=? AND instance=?')
      .bind(owner, host)
      .first<number>('window_end');
    throw new Backoff('rate_limited', until ?? now + 60);
  }
}
export function rateWindow(headers: Headers, now: number) {
  const reset = Math.ceil(Date.parse(headers.get('X-RateLimit-Reset') ?? '') / 1000);
  const raw = headers.get('X-RateLimit-Remaining');
  if (raw === null || !/^\d{1,12}$/.test(raw) || !Number.isFinite(reset) || reset <= now)
    return null;
  return { remaining: Number(raw), reset };
}
export async function recordWindow(db: D1Database, j: Job, window: ReturnType<typeof rateWindow>) {
  if (!window) return;
  await db
    .prepare(
      `UPDATE account_health SET remaining=CASE WHEN reset_at=?4 AND remaining IS NOT NULL THEN min(remaining,?3) ELSE ?3 END,
    reset_at=?4 WHERE owner=?1 AND account=?2 AND reset_at<=?4`,
    )
    .bind(j.owner, j.account, window.remaining, window.reset)
    .run();
}
export async function recordFailure(
  db: D1Database,
  j: Job,
  error: UpstreamError | Backoff,
  now: number,
  retryAt: number,
  stage: Stream | 'verify' | 'discovery' | 'watches',
) {
  const reason = error instanceof Backoff ? error.health : (error.reason ?? error.code);
  const health =
    error instanceof Backoff
      ? error.health
      : error.code === 'unauthorized'
        ? 'unauthorized'
        : error.code === 'rate_limited'
          ? 'rate_limited'
          : stage + '_' + reason;
  const until =
    error instanceof Backoff
      ? error.until
      : Math.max(retryAt, now + (error.retryAfter ?? (health === 'unauthorized' ? 900 : 60)));
  // Accounts can live on different servers, so one failing server backs off
  // only the accounts on it.
  const statements = [
    db
      .prepare('UPDATE account_health SET retry_at=max(retry_at,?) WHERE owner=? AND account=?')
      .bind(until, j.owner, j.account),
    db
      .prepare("UPDATE owned_accounts SET health=? WHERE owner=? AND id=? AND status='active'")
      .bind(health, j.owner, j.account),
  ];
  await db.batch(statements);
  await audit(db, now, {
    owner: j.owner,
    actor: 'cron',
    action: 'poll.' + stage,
    target: j.account,
    outcome: 'failed',
    detail: reason,
  });
}
