import { env } from 'cloudflare:workers';
import type { Fetch } from '../src/bsky/client';
import { call } from '../src/bsky/client';
import type { Read } from '../src/bsky/read';
import { insertAccount } from '../src/owner/accounts';
import type { NewAccount } from '../src/owner/accounts';

/** Give rows the position marker `read` adds, resuming after a row's own ID. */
export function placed(data: unknown, query: URLSearchParams): unknown {
  if (!Array.isArray(data)) return data;
  const full = data.length >= Number(query.get('limit') ?? Infinity);
  return data.map((row: unknown, i) =>
    typeof row === 'object' && row !== null && !('_next' in row) && 'id' in row
      ? { ...row, _next: i < data.length - 1 || full ? String(row.id) : '' }
      : row,
  );
}
/**
 * Serves ready-made rows at the `read` seam, so the ranking, triage and paging
 * tests need no Bluesky JSON. `bsky.spec.ts` tests what sits behind the seam.
 * Paths keep an `/api/v1` prefix and each account's `instance` as the host.
 */
export const fakeRead =
  (fetch: Fetch): Read =>
  async (session, path, params = {}, onHeaders, onBytes) => {
    const host = await env.DB.prepare('SELECT instance FROM owned_accounts WHERE id=?')
      .bind(session.subject)
      .first<string>('instance');
    const query = new URLSearchParams(params);
    const data = await call(
      fetch,
      `https://${String(host)}/api/v1${path}?${query.toString()}`,
      {},
      onHeaders,
      onBytes,
    );
    if (typeof data !== 'object' || data === null || Array.isArray(data))
      return placed(data, query);
    // Search answers one list per kind.
    return Object.fromEntries(
      Object.entries(data).map(([k, v]) => [
        k,
        k === 'accounts' || k === 'statuses' ? placed(v, query) : (v as unknown),
      ]),
    );
  };
/** An owned account with a session row. `fakeRead` never opens the session. */
export async function enroll(a: NewAccount, now: number) {
  const row = await insertAccount(env.DB, a, now);
  await env.DB.prepare('INSERT INTO bsky_sessions(subject,owner,sealed) VALUES(?,?,?)')
    .bind(row.id, a.owner, 'unused')
    .run();
  return row;
}
