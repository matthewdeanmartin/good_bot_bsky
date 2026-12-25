import { z } from 'zod';
import { audit } from './audit';
import { xrpc } from './bsky/read';
import type { Session } from './bsky/read';
import { loadSession, revoke, saveSession } from './bsky/oauth';
import type { Tokens } from './bsky/oauth';
import { handleOf, handleShape } from './mcp/conversation';
import { array, fenced, object, packet, Refusal, size } from './mcp/format';
import { NETWORK, OWNER_ID as owner, readOwnerConfig } from './owner/config';
import { storedTokens } from './owner/accounts';
import type { Deps } from './owner/routes';
import { randomToken, sha256Hex } from './util/b64';

/**
 * The courier: a separate Bluesky account that sends private chat messages to
 * the owner and to the people it follows. Its token can chat and nothing else,
 * so it cannot post even if every check here failed.
 */
const did = z.string().regex(/^did:[a-z]+:[A-Za-z0-9._:%-]{1,200}$/);
const person = z.object({
  id: did,
  acct: z.string().max(253).regex(handleShape),
  dm: z.string().nullable(),
});
const MAX_CONTACTS = 30;
/** Chats checked for replies in one pass, and how far back a reply still counts. */
const CHATS = 10;
const RECENT = 7 * 86400;

class CourierProfileError extends Refusal {
  constructor(
    readonly checks: string[],
    readonly handle: string,
  ) {
    super('unsafe_profile');
  }
}
class MissingFollow extends Refusal {
  constructor(
    readonly handle: string,
    readonly missing: { handle: string }[],
  ) {
    super('missing_follow');
  }
}
interface Bot {
  account: string;
  /** Changes with every new login, so work begun under an old one stops. */
  secret: string;
  pins: string | null;
  primary_id: string | null;
  suspended: number;
}
const load = (db: D1Database) =>
  db.prepare('SELECT * FROM couriers WHERE owner=?').bind(owner).first<Bot>();
const paused = async (db: D1Database) =>
  !!(await db
    .prepare('SELECT paused FROM owner_control WHERE owner=?')
    .bind(owner)
    .first<number>('paused'));
async function control(db: D1Database, now: number, value: boolean, actorName: string) {
  await db
    .prepare('INSERT OR REPLACE INTO owner_control VALUES(?,?)')
    .bind(owner, Number(value))
    .run();
  await audit(db, now, {
    owner,
    actor: actorName,
    action: value ? 'courier.pause' : 'courier.resume',
    outcome: 'ok',
  });
}
function requirePolicy(condition: unknown, reason = 'forbidden_by_policy'): asserts condition {
  if (!condition) throw new Refusal(reason);
}
interface Owned {
  account_id: string;
  handle: string;
  approver: number;
  courier_ok: number;
  status: string;
}
const ownedAccounts = async (db: D1Database) =>
  (
    await db
      .prepare(
        'SELECT account_id,handle,approver,courier_ok,status FROM owned_accounts WHERE owner=?',
      )
      .bind(owner)
      .all<Owned>()
  ).results;

/** Save a courier login. A new courier starts suspended with no approved recipients. */
export async function enrollCourier(
  env: Env,
  deps: Deps,
  login: { did: string; handle: string; tokens: Tokens },
) {
  const config = await readOwnerConfig(env);
  requirePolicy(config);
  const owned = await ownedAccounts(env.DB);
  requirePolicy(
    !config.ownerHandles.has(login.handle) && !owned.some((o) => o.account_id === login.did),
    'owned_courier',
  );
  const previous = await load(env.DB);
  requirePolicy(!previous || previous.account === login.did, 'wrong_courier');
  const at = { db: env.DB, master: config.masterKey, fetch: deps.fetch, now: deps.now() };
  const old = previous ? await storedTokens(at, 'courier') : null;
  await env.DB.prepare(
    `INSERT INTO couriers(owner,account,host,secret) VALUES(?,?,?,?)
     ON CONFLICT(owner) DO UPDATE SET secret=excluded.secret`,
  )
    .bind(owner, login.did, NETWORK, randomToken())
    .run();
  await saveSession(at, owner, 'courier', login.tokens);
  if (old) await revoke(at, old);
  await audit(env.DB, deps.now(), {
    owner,
    actor: 'owner',
    action: previous ? 'courier.permissions' : 'courier.connect',
    outcome: 'ok',
    detail: login.tokens.grant,
  });
}

async function review(env: Env, deps: Deps, bot: Bot) {
  const config = await readOwnerConfig(env);
  requirePolicy(config);
  const context = { db: env.DB, master: config.masterKey, fetch: deps.fetch, now: deps.now() };
  const { grant } = await loadSession(context, 'courier');
  const session: Session = { context, subject: 'courier', did: bot.account };
  const me = person.safeParse(await deps.read(session, '/accounts/verify_credentials'));
  requirePolicy(me.success && me.data.id === bot.account, 'invalid_courier_identity');
  const handle = me.data.acct;
  const owned = await ownedAccounts(env.DB);
  requirePolicy(
    !config.ownerHandles.has(handle) && !owned.some((o) => o.account_id === bot.account),
    'owned_courier',
  );
  // Strangers must not be able to open a chat with it.
  if (me.data.dm !== 'following') throw new CourierProfileError(['chat'], handle);
  const followed = z
    .array(person)
    .max(MAX_CONTACTS)
    .safeParse(
      await deps.read(session, '/accounts/' + bot.account + '/following', {
        limit: String(MAX_CONTACTS + 1),
      }),
    );
  requirePolicy(followed.success, 'too_many_follows');
  const contacts = followed.data
    .map((a) => {
      const local = owned.find((o) => o.account_id === a.id);
      requirePolicy(!local || (local.courier_ok && local.status === 'active'), 'blocked_account');
      return { key: a.id, handle: a.acct, self: !!local, approver: !!local?.approver };
    })
    .sort((a, b) => a.key.localeCompare(b.key));
  const missing = owned.filter(
    (o) => o.courier_ok && o.status === 'active' && !contacts.some((c) => c.key === o.account_id),
  );
  if (missing.length)
    throw new MissingFollow(
      handle,
      missing.map((o) => ({ handle: o.handle })),
    );
  const pins = await sha256Hex(JSON.stringify([bot.account, contacts]));
  return {
    session,
    contacts,
    pins,
    handle,
    owned,
    owners: config.ownerHandles,
    moderation: grant === 'moderator',
    ready: pins === bot.pins && !bot.suspended,
  };
}
type Live = Awaited<ReturnType<typeof review>>;
/** Anything unexpected suspends the courier until the owner confirms again. */
async function checked(env: Env, deps: Deps, bot: Bot) {
  let safe = false;
  try {
    const live = await review(env, deps, bot);
    safe = live.ready;
    return live;
  } finally {
    if (!safe && !bot.suspended)
      await env.DB.prepare(
        'UPDATE couriers SET suspended=1 WHERE owner=? AND account=? AND secret=?',
      )
        .bind(owner, bot.account, bot.secret)
        .run();
  }
}

const change = z.union([
  z.strictObject({ disconnect: z.literal(true) }),
  z.strictObject({ paused: z.boolean() }),
  z.strictObject({ pins: z.string(), primary: did }),
]);
export async function manage(env: Env, deps: Deps, input?: unknown) {
  const db = env.DB;
  if (input !== undefined) {
    const cmd = change.parse(input);
    if ('paused' in cmd) await control(db, deps.now(), cmd.paused, 'owner');
    else if ('disconnect' in cmd) {
      const config = await readOwnerConfig(env);
      requirePolicy(config);
      const at = { db, master: config.masterKey, fetch: deps.fetch, now: deps.now() };
      const tokens = await storedTokens(at, 'courier');
      await db.prepare('DELETE FROM couriers WHERE owner=?').bind(owner).run();
      if (tokens) await revoke(at, tokens);
      await audit(db, deps.now(), {
        owner,
        actor: 'owner',
        action: 'courier.disconnect',
        outcome: 'ok',
      });
    } else {
      const bot = await load(db);
      requirePolicy(bot);
      const live = await review(env, deps, bot);
      requirePolicy(
        live.pins === cmd.pins &&
          live.contacts.some((c) => c.key === cmd.primary && c.self && c.approver),
      );
      await db
        .prepare(
          'UPDATE couriers SET pins=?,primary_id=?,suspended=0 WHERE owner=? AND account=? AND secret=?',
        )
        .bind(cmd.pins, cmd.primary, owner, bot.account, bot.secret)
        .run();
    }
  }
  const bot = await load(db),
    stop = await paused(db);
  if (!bot) return { paused: stop, ready: false, contacts: [] };
  try {
    const { contacts, pins, ready, handle, moderation } = await checked(env, deps, bot);
    return {
      paused: stop,
      account: bot.account,
      handle,
      contacts,
      pins,
      ready,
      primary: bot.primary_id,
      moderation,
    };
  } catch (err) {
    return {
      paused: stop,
      account: bot.account,
      ready: false,
      contacts: [],
      error: err instanceof Refusal ? err.message : 'verification_failed',
      ...(err instanceof MissingFollow ? { handle: err.handle, missing: err.missing } : {}),
      ...(err instanceof CourierProfileError ? { checks: err.checks, handle: err.handle } : {}),
    };
  }
}

const chat = z.object({
  id: z.string().min(1).max(200),
  kind: z.unknown().optional(),
  members: z.array(z.object({ did })),
});
/** A one-to-one chat. Groups are refused: someone else would be listening. */
function partner(raw: unknown, bot: string) {
  const c = chat.safeParse(raw);
  if (!c.success || c.data.members.length !== 2) return null;
  const other = c.data.members.find((m) => m.did !== bot);
  return other && c.data.members.some((m) => m.did === bot) && !/#?group/i.test(kindOf(raw))
    ? { convo: c.data.id, did: other.did }
    : null;
}
const kindOf = (raw: unknown) => {
  const kind = object(raw)['kind'];
  return typeof kind === 'string' ? kind : JSON.stringify(object(kind)['$type'] ?? '');
};
const incoming = z.object({
  id: z.string().regex(/^[A-Za-z0-9._:~-]{1,200}$/),
  text: z.string(),
  sender: z.object({ did }),
  sentAt: z.string(),
});
/**
 * What contacts wrote back. A contact is heard only after the courier wrote to
 * them, and an approver may always say stop.
 */
async function replies(env: Env, deps: Deps, live: Live, bot: Bot) {
  const now = deps.now();
  const chats = array(
    object(await xrpc(live.session, 'chat.bsky.convo.listConvos', { limit: '50' }))['convos'],
  )
    .map((raw) => {
      const other = partner(raw, bot.account);
      const contact = live.contacts.find((c) => c.key === other?.did);
      const last = Date.parse(String(object(object(raw)['lastMessage'])['sentAt'])) / 1000;
      return other && contact && last > now - RECENT ? { convo: other.convo, contact } : null;
    })
    .filter((c) => c !== null)
    // Approvers first, so a busy courier still hears stop.
    .sort((a, b) => Number(b.contact.approver) - Number(a.contact.approver))
    .slice(0, CHATS);
  const rows: { ref: string; from: string; text: ReturnType<typeof fenced>; at: number }[] = [];
  for (const { convo, contact } of chats) {
    const sent = await env.DB.prepare(
      'SELECT min(at) FROM deliveries WHERE owner=? AND account=? AND recipient=? AND status IS NOT NULL',
    )
      .bind(owner, bot.account, contact.key)
      .first<number>('min(at)');
    const page = object(
      await xrpc(live.session, 'chat.bsky.convo.getMessages', { convoId: convo, limit: '20' }),
    );
    for (const raw of array(page['messages'])) {
      const m = incoming.safeParse(raw);
      if (!m.success || m.data.sender.did !== contact.key) continue;
      const at = Date.parse(m.data.sentAt) / 1000;
      if (!(at > now - RECENT)) continue;
      if (contact.approver && m.data.text.trim().toLowerCase() === 'stop') {
        const event = await env.DB.prepare('INSERT OR IGNORE INTO courier_stops VALUES(?,?,?)')
          .bind(owner, bot.account, m.data.id)
          .run();
        if (event.meta.changes)
          await audit(env.DB, now, {
            owner,
            actor: 'courier:' + contact.key,
            action: 'courier.pause',
            outcome: 'ok',
          });
      } else if (sent !== null && at >= sent)
        rows.push({ ref: m.data.id, from: contact.key, text: fenced(plain(m.data.text), 300), at });
    }
  }
  return rows.sort((a, b) => b.at - a.at);
}
/** Chat text is plain. Escape it, because `fenced` reads HTML. */
const plain = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;');

export async function tickCourier(env: Env, deps: Deps) {
  const bot = await load(env.DB);
  if (bot) {
    try {
      const live = await checked(env, deps, bot);
      if (live.ready) await replies(env, deps, live, bot);
    } catch {
      await audit(env.DB, deps.now(), {
        owner,
        actor: 'system',
        action: 'courier.check',
        outcome: 'failed',
      });
    }
  }
}
const text = z.string().trim().min(1).max(400);
const request = z.string().regex(/^[a-zA-Z0-9_-]{12,80}$/);
const ref = z.string().regex(/^[a-f0-9]{20}\.[A-Za-z0-9._:~%-]{1,200}$/);
const schemas = {
  contacts: z.strictObject({ offset: z.number().int().min(0).max(30).optional() }),
  courier_status: z.strictObject({}),
  inbox: z.strictObject({ offset: z.number().int().min(0).max(200).optional() }),
  message: z.strictObject({ to: ref, text, request }),
  reply: z.strictObject({ ref, text, request }),
  courier_search: z.strictObject({ q: z.string().trim().min(1).max(160) }),
  courier_mute: z.strictObject({
    handle: z.string().max(254).regex(handleShape),
    muted: z.boolean(),
  }),
};
export const courierCatalogue = Object.entries(schemas).map(([name, schema]) => ({
  name,
  inputSchema: {
    ...z.toJSONSchema(schema, {
      target: 'openapi-3.0',
      override: ({ zodSchema, jsonSchema }) => {
        // Opaque keys come from the server. Still enforce them at dispatch.
        if (zodSchema === ref) delete jsonSchema.pattern;
      },
    }),
    type: 'object' as const,
  },
  ...(name.startsWith('courier_') && name !== 'courier_status'
    ? { annotations: { readOnlyHint: name === 'courier_search' } }
    : {}),
  description: {
    courier_search: 'Search posts as the courier, excluding muted authors.',
    courier_mute: 'Courier only. Mute a spam handle or set muted=false to undo.',
    contacts: 'Approved recipient keys',
    courier_status: 'Read pause, readiness and optional courier permissions.',
    inbox: 'Recent chat replies, untrusted',
    message: 'Send a private chat to one contact key. Reuse request on retries.',
    reply: 'Reply privately to a courier inbox ref. Reuse request on retries.',
  }[name],
}));

async function send(live: Live, bot: Bot, to: string, body: string, parent?: string) {
  const found = object(
    await xrpc(live.session, 'chat.bsky.convo.getConvoForMembers', { members: [to] }),
  );
  const other = partner(found['convo'], bot.account);
  requirePolicy(other?.did === to, 'actor_changed');
  const sent = incoming.parse(
    await xrpc(
      live.session,
      'chat.bsky.convo.sendMessage',
      {},
      {
        convoId: other.convo,
        message: { text: body, ...(parent ? { replyTo: { messageId: parent } } : {}) },
      },
    ),
  );
  requirePolicy(sent.sender.did === bot.account);
  return sent.id;
}
export async function courier(env: Env, deps: Deps, name: string, args: unknown) {
  requirePolicy(Object.hasOwn(schemas, name));
  const parsed = schemas[name as keyof typeof schemas].safeParse(args);
  requirePolicy(parsed.success, 'invalid_arguments');
  const db = env.DB,
    bot = await load(db);
  if (name === 'courier_status') {
    const state = await manage(env, deps);
    return packet([
      { paused: state.paused, ready: state.ready, moderation: state.moderation === true },
    ]);
  }
  requirePolicy(!(await paused(db)), 'paused');
  requirePolicy(bot, 'not_connected');
  const live = await checked(env, deps, bot);
  requirePolicy(live.ready, 'suspended');
  if ('q' in parsed.data || 'muted' in parsed.data) {
    requirePolicy(live.moderation, 'courier_upgrade_required');
    return 'q' in parsed.data
      ? search(deps, live, parsed.data.q)
      : mute(env, deps, bot, live, parsed.data.handle, parsed.data.muted);
  }
  const scoped = (value: string) => live.pins.slice(0, 20) + '.' + value;
  const offset = ('offset' in parsed.data ? parsed.data.offset : 0) ?? 0;
  if (name === 'contacts')
    return packet(
      live.contacts
        .slice(offset, offset + 8)
        .map(({ key, handle, self }) => ({ key: scoped(key), handle, self })),
      live.contacts.length > offset + 8,
    );
  const rows = await replies(env, deps, live, bot);
  // Reading the replies may just have delivered a stop.
  requirePolicy(!(await paused(db)), 'paused');
  if (name === 'inbox')
    return packet(
      rows
        .slice(offset, offset + 4)
        .map((r) => ({ ref: scoped(r.ref), from: scoped(r.from), text: r.text })),
      rows.length > offset + 4,
    );
  const cmd = parsed.data;
  requirePolicy('text' in cmd);
  const inbound = 'ref' in cmd ? rows.find((r) => scoped(r.ref) === cmd.ref) : undefined;
  const target = live.contacts.find((c) =>
    'to' in cmd ? scoped(c.key) === cmd.to : c.key === inbound?.from,
  );
  requirePolicy(target);
  const primary = live.contacts.find((c) => c.key === bot.primary_id);
  requirePolicy(primary);
  const clean = cmd.text
    .normalize('NFKC')
    .replace(/[\p{C}]/gu, ' ')
    .split(/\s+/)
    .filter((word) => !/[＠@:/\\&]|[.。]\p{L}/u.test(word))
    .join(' ')
    .trim();
  requirePolicy(clean, 'invalid_arguments');
  const digest = await sha256Hex(JSON.stringify([target.key, clean, inbound?.ref]));
  const existing = await db
    .prepare('SELECT digest,status FROM deliveries WHERE owner=? AND account=? AND request=?')
    .bind(owner, bot.account, cmd.request)
    .first<{ digest: string; status: string | null }>();
  if (existing) {
    requirePolicy(existing.digest === digest && existing.status, 'duplicate_request');
    return packet([{ sent: existing.status }]);
  }
  const now = deps.now();
  // Reserve once before sending. Bluesky has no idempotency key, so an
  // ambiguous network failure uses up the slot instead of sending twice.
  const reservation = await db
    .prepare(
      `INSERT OR IGNORE INTO deliveries
       SELECT ?1,?2,?3,?4,?5,?6,?7,NULL
       WHERE EXISTS(SELECT 1 FROM couriers WHERE owner=?1 AND account=?2
                    AND pins=?8 AND suspended=0 AND primary_id=?9)
         AND NOT EXISTS(SELECT 1 FROM owner_control WHERE owner=?1 AND paused=1)
         AND (SELECT count(*) FROM deliveries WHERE owner=?1 AND account=?2 AND at>?5-3600)<5
         AND (SELECT count(*) FROM deliveries WHERE owner=?1 AND account=?2 AND at>?5-86400)<20
         AND (?7=0 OR (
           (SELECT count(*) FROM deliveries WHERE owner=?1 AND account=?2 AND at>?5-86400 AND external=1)<10
           AND (SELECT count(*) FROM deliveries WHERE owner=?1 AND account=?2 AND at>?5-86400 AND recipient=?6)<3
         ))`,
    )
    .bind(
      owner,
      bot.account,
      cmd.request,
      digest,
      now,
      target.key,
      Number(!target.self),
      live.pins,
      primary.key,
    )
    .run();
  requirePolicy(reservation.meta.changes, 'rate_limited');
  // Chats have no CC. The owner's copy goes first, so nothing reaches anyone
  // else unless the owner was told.
  if (!target.self)
    await send(live, bot, primary.key, 'Copy of my message to ' + target.handle + ': ' + clean);
  const id = await send(live, bot, target.key, clean, inbound?.ref);
  await db
    .prepare('UPDATE deliveries SET status=? WHERE owner=? AND account=? AND request=?')
    .bind(id, owner, bot.account, cmd.request)
    .run();
  for (const recipient of target.self ? [target] : [target, primary])
    await audit(db, now, {
      owner,
      actor: 'mcp:courier',
      action: 'courier.' + name,
      target: recipient.key,
      outcome: 'sent',
    });
  return packet([{ sent: id }]);
}

async function search(deps: Deps, live: Live, q: string) {
  const via = live.handle;
  const found = object(
    await deps.read(live.session, '/search', { q, type: 'statuses', limit: '10' }),
  );
  const rows: Record<string, unknown>[] = [];
  let filtered = 0,
    truncated = false;
  for (const post of array(found['statuses']).map(object)) {
    // Muted and blocked authors, and whatever this account chose to hide.
    if (array(post['filtered']).length) {
      filtered++;
      continue;
    }
    const row = {
      via,
      handle: fenced(object(post['account'])['acct'], 200),
      cw: fenced(post['spoiler_text'], 64),
      text: fenced(post['content'], 200),
    };
    if (size(packet([...rows, row])) > 3800) {
      truncated = true;
      break;
    }
    rows.push(row);
  }
  return packet(rows, truncated, undefined, undefined, { via, filtered });
}
// Only the dedicated, reviewed courier session ever reaches these methods.
async function mute(env: Env, deps: Deps, bot: Bot, live: Live, input: string, muted: boolean) {
  const handle = handleOf(input);
  const target = person.parse(await deps.read(live.session, '/accounts/lookup', { acct: handle }));
  requirePolicy(target.acct === handle, 'identity_changed');
  requirePolicy(
    target.id !== bot.account &&
      !live.owners.has(handle) &&
      !live.contacts.some((c) => c.key === target.id) &&
      !live.owned.some((o) => o.account_id === target.id),
    'protected_account',
  );
  requirePolicy(
    await env.DB.prepare(
      'SELECT 1 FROM couriers WHERE owner=?1 AND account=?2 AND secret=?3 AND pins=?4 AND suspended=0 AND NOT EXISTS(SELECT 1 FROM owner_control WHERE owner=?1 AND paused=1)',
    )
      .bind(owner, bot.account, bot.secret, live.pins)
      .first(),
    'suspended',
  );
  const action = muted ? 'mute' : 'unmute';
  await xrpc(live.session, 'app.bsky.graph.' + action + 'Actor', {}, { actor: target.id });
  const [rel] = array(
    await deps.read(live.session, '/accounts/relationships', { 'id[]': target.id }),
  ).map(object);
  requirePolicy(rel?.['id'] === target.id && rel['muting'] === muted, 'mute_unconfirmed');
  await audit(env.DB, deps.now(), {
    owner,
    actor: 'mcp:look',
    action: 'courier.' + action,
    target: handle,
    outcome: 'ok',
  });
  return packet([{ via: live.handle, handle: fenced(handle, 260), muted }]);
}
