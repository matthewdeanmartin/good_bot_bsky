import type { Session } from '../bsky/read';
import { loadSession } from '../bsky/oauth';
import type { Context } from '../bsky/oauth';
import { UpstreamError } from '../bsky/client';
import { randomToken } from '../util/b64';

/** What the Owner UI sees. Never includes secrets. */
export interface AccountView {
  id: string;
  label: string;
  handle: string;
  instance: string;
  purpose: string;
  approver: boolean;
  courier_ok: boolean;
  secondary_attention: boolean;
  discovery: boolean;
  status: 'active' | 'revoked';
  health: string;
  created_at: number;
  last_verified_at: number | null;
}

interface Row {
  id: string;
  label: string;
  handle: string;
  instance: string;
  account_id: string;
  purpose: string;
  approver: number;
  courier_ok: number;
  secondary_attention: number;
  discovery: number;
  status: 'active' | 'revoked';
  health: string;
  created_at: number;
  last_verified_at: number | null;
}

function view(r: Row): AccountView {
  return {
    id: r.id,
    label: r.label,
    handle: r.handle,
    instance: r.instance,
    purpose: r.purpose,
    approver: r.approver === 1,
    courier_ok: r.courier_ok === 1,
    secondary_attention: r.secondary_attention === 1,
    discovery: r.discovery === 1,
    status: r.status,
    health: r.health,
    created_at: r.created_at,
    last_verified_at: r.last_verified_at,
  };
}

export interface NewAccount {
  owner: string;
  instance: string;
  /** The DID, which never changes. Handles do. */
  accountId: string;
  handle: string;
  label: string;
  purpose: string;
}

export async function insertAccount(
  db: D1Database,
  a: NewAccount,
  now: number,
): Promise<AccountView> {
  const id = `acct_${randomToken(12)}`;
  await db
    .prepare(
      `INSERT INTO owned_accounts (id, owner, instance, account_id, handle, actor_uri, label, purpose,
         capabilities, status, health, created_at, updated_at, last_verified_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?4, ?6, ?7, '[]', 'active', 'ok', ?8, ?8, ?8)`,
    )
    .bind(id, a.owner, a.instance, a.accountId, a.handle, a.label, a.purpose, now)
    .run();
  const created = await getRow(db, a.owner, id);
  if (created === null) throw new Error('insert did not persist');
  return view(created);
}

/**
 * Mark an enrolled account usable again after a new login, keeping its label,
 * settings, inbox and reviews. Null when `id` is a different identity.
 */
export async function reactivate(
  db: D1Database,
  owner: string,
  id: string,
  who: { did: string; handle: string },
  now: number,
): Promise<AccountView | null> {
  const [updated] = await db.batch([
    db
      .prepare(
        `UPDATE owned_accounts SET handle=?4,status='active',health='ok',updated_at=?5,last_verified_at=?5
         WHERE owner=?1 AND id=?2 AND account_id=?3`,
      )
      .bind(owner, id, who.did, who.handle, now),
    // The old session's backoff says nothing about the new one.
    db
      .prepare(
        'DELETE FROM account_health WHERE owner=?1 AND account=?2 AND EXISTS(SELECT 1 FROM owned_accounts WHERE owner=?1 AND id=?2 AND account_id=?3)',
      )
      .bind(owner, id, who.did),
  ]);
  return updated?.meta.changes ? getAccount(db, owner, id) : null;
}

async function getRow(db: D1Database, owner: string, id: string): Promise<Row | null> {
  return db
    .prepare(`SELECT * FROM owned_accounts WHERE owner = ?1 AND id = ?2`)
    .bind(owner, id)
    .first<Row>();
}

export async function getAccount(
  db: D1Database,
  owner: string,
  id: string,
): Promise<AccountView | null> {
  const r = await getRow(db, owner, id);
  return r === null ? null : view(r);
}

export async function listAccounts(
  db: D1Database,
  owner: string,
  after?: string,
): Promise<AccountView[]> {
  // The owner UI requests the full list. Look requests a bounded window by
  // unique label, with one extra row to detect another page.
  const { results } = await db
    .prepare(
      `SELECT id,label,handle,instance,purpose,
      approver,courier_ok,secondary_attention,discovery,status,health,created_at,last_verified_at
      FROM owned_accounts WHERE owner = ?1 AND label > ?2 ORDER BY label LIMIT ?3`,
    )
    .bind(owner, after ?? '', after === undefined ? -1 : 11)
    .all<Row>();
  return results.map(view);
}

export async function findDuplicate(
  db: D1Database,
  owner: string,
  instance: string,
  accountId: string,
  label: string,
): Promise<'already_connected' | 'label_taken' | null> {
  const row = await db
    .prepare(
      `SELECT instance, account_id, label FROM owned_accounts
       WHERE owner = ?1 AND ((instance = ?2 AND account_id = ?3) OR label = ?4) LIMIT 1`,
    )
    .bind(owner, instance, accountId, label)
    .first<{ instance: string; account_id: string; label: string }>();
  if (row === null) return null;
  return row.instance === instance && row.account_id === accountId
    ? 'already_connected'
    : 'label_taken';
}

/** Active approver accounts: the only enrolled accounts that may sign in. */
export async function approverHandles(
  db: D1Database,
  owner: string,
): Promise<{ handle: string; instance: string; accountId: string }[]> {
  const { results } = await db
    .prepare(
      `SELECT handle, instance, account_id FROM owned_accounts
       WHERE owner = ?1 AND approver = 1 AND status = 'active'`,
    )
    .bind(owner)
    .all<{ handle: string; instance: string; account_id: string }>();
  return results.map((r) => ({ handle: r.handle, instance: r.instance, accountId: r.account_id }));
}

export interface AccountPatch {
  label?: string;
  purpose?: string;
  approver?: boolean;
  courier_ok?: boolean;
  secondary_attention?: boolean;
  discovery?: boolean;
}

export async function patchAccount(
  db: D1Database,
  owner: string,
  id: string,
  p: AccountPatch,
  now: number,
): Promise<AccountView | null> {
  const current = await getRow(db, owner, id);
  if (current === null) return null;
  await db
    .prepare(
      `UPDATE owned_accounts SET label = ?3, purpose = ?4, approver = ?5, courier_ok = ?6, updated_at = ?7, secondary_attention=?8, discovery=?9
       WHERE owner = ?1 AND id = ?2`,
    )
    .bind(
      owner,
      id,
      p.label ?? current.label,
      p.purpose ?? current.purpose,
      p.approver === undefined ? current.approver : Number(p.approver),
      p.courier_ok === undefined ? current.courier_ok : Number(p.courier_ok),
      now,
      Number(p.secondary_attention ?? current.secondary_attention),
      Number(p.discovery ?? current.discovery),
    )
    .run();
  return getAccount(db, owner, id);
}

/** An active account ready to read. Tokens are only opened when a request needs them. */
export async function openAccount(
  db: D1Database,
  master: CryptoKey,
  deps: Pick<Context, 'fetch'> & { now: () => number },
  owner: string,
  id: string,
): Promise<Session | null> {
  const row = await db
    .prepare(
      "SELECT account_id FROM owned_accounts a JOIN bsky_sessions s ON s.subject=a.id WHERE a.owner=? AND a.id=? AND a.status='active'",
    )
    .bind(owner, id)
    .first<string>('account_id');
  return row === null
    ? null
    : { context: { db, master, fetch: deps.fetch, now: deps.now() }, subject: id, did: row };
}
/** The stored tokens, for revoking them. Null when there are none. */
export async function storedTokens(c: Context, subject: string) {
  try {
    return await loadSession(c, subject);
  } catch (e) {
    if (e instanceof UpstreamError) return null;
    throw e;
  }
}

export async function setHealth(
  db: D1Database,
  owner: string,
  id: string,
  health: string,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE owned_accounts SET health = ?3, last_verified_at = ?4, updated_at = ?4
       WHERE owner = ?1 AND id = ?2`,
    )
    .bind(owner, id, health, now)
    .run();
}

/** Forgets the session (a trigger deletes it) but keeps the row (and its history) as revoked. */
export async function markRevoked(
  db: D1Database,
  owner: string,
  id: string,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE owned_accounts SET status = 'revoked', health = 'revoked', approver = 0, updated_at = ?3
       WHERE owner = ?1 AND id = ?2`,
    )
    .bind(owner, id, now)
    .run();
}

export async function purgeAccount(db: D1Database, owner: string, id: string): Promise<boolean> {
  const res = await db
    .prepare(`DELETE FROM owned_accounts WHERE owner = ?1 AND id = ?2`)
    .bind(owner, id)
    .run();
  return res.meta.changes > 0;
}
