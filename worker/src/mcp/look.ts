import { body, permalink } from './post';
import { z } from 'zod';
import { buildInfo } from '../version';
import { UpstreamError } from '../bsky/client';
import { after } from '../bsky/read';
import { listAccounts, openAccount } from '../owner/accounts';
import { readOwnerConfig } from '../owner/config';
import type { Deps } from '../owner/routes';
import { array, fenced, object, packet, Refusal, size, visible } from './format';
import type { Row } from './format';
import { cursor, saveRef, loadRef, openPage, pageCursor, referencer, statusRefs } from './refs';
import {
  conversation,
  createdAt,
  handleOf,
  handleShape as handle,
  includePost,
  remoteId,
  replyKind,
} from './conversation';

import { feedPath, inWindow, isSaved, position, resolve, windowScope } from './browse';
import { match, sourceContext, withheld } from './filters';
import type { Context } from './filters';
import { sample, stories } from './stories';
import { modes, sweep } from './sweep';
import { counts } from './tone';
import type { Mode } from './sweep';
import { isWatch, watchPosts } from './watch';
import { checkBatch, people, research } from './review';
const continuation = z
  .string()
  .regex(/^(?:\d{1,40}|r_[A-Za-z0-9_-]{16})\.[A-Za-z0-9_-]{43}$/)
  .optional();
const via = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/)
  .optional();
const ref = z.string().regex(/^r_[A-Za-z0-9_-]{16}$/);
const dates = {
  since: z.iso.datetime({ offset: true }).optional(),
  until: z.iso.datetime({ offset: true }).optional(),
};
const paging = { via, cursor: continuation };
const sourceSchema = z.string().min(1).max(100);
const batch = z.array(ref).min(1).max(5);
const schemas = {
  accounts: z.strictObject({
    cursor: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_-]{0,31}\.[A-Za-z0-9_-]{43}$/)
      .optional(),
  }),
  read: z.strictObject({
    source: sourceSchema,
    ...dates,
    via,
    cursor: continuation,
    replies: z.enum(['all', 'self', 'none']).optional(),
    boosts: z.enum(['include', 'exclude']).optional(),
    verbose: z.boolean().optional(),
  }),
  thread: z.strictObject({
    ref,
    ...dates,
    via,
    cursor: continuation,
    mode: z.enum(['conversation', 'self']).optional(),
    verbose: z.boolean().optional(),
  }),
  who: z.strictObject({ ref_or_handle: z.string().min(1).max(260), via }),
  search: z.strictObject({
    ...dates,
    cursor: continuation,
    author: ref.optional(),
    q: z.string().trim().min(1).max(160),
    kind: z.enum(['accounts', 'statuses']).optional(),
    via,
  }),
  version: z.strictObject({}),
  discussions: z.strictObject({
    ...paging,
    ...dates,
    source: sourceSchema.optional(),
    sort: z.enum(['recent', 'participants']).optional(),
  }),
  digest: z.strictObject({
    ...paging,
    ...dates,
    sources: z.array(sourceSchema).min(1).max(3).optional(),
  }),
  discover: z.strictObject({ ...paging, ...dates, seed: sourceSchema }),
  review_people: z.strictObject({ ...paging, refs: batch }),
  research: z.strictObject({ ...paging, refs: batch }),
  sweep: z.strictObject({
    ...paging,
    ...dates,
    sources: z.array(sourceSchema).min(1).max(5).optional(),
    mode: z.enum(modes).optional(),
    exclude_withheld: z.boolean().optional(),
  }),
};
type Name = keyof typeof schemas;
/** What the ref in a source such as `list:r_...` points at. */
const refKinds: Partial<Record<string, string>> = {
  list: 'list',
  members: 'list',
  feed: 'feed',
  thread: 'status',
  quotes: 'status',
  watch: 'watch',
};
const descriptions: Record<Name, string> = {
  discussions: 'Active threads in a feed by latest reply or participants.',
  digest: 'Cluster stories from up to three sources. Default home.',
  discover: 'Suggest people from home, tag:name, thread:ref or account:ref. Opt-in.',
  review_people: 'Compare accounts, relationships and sample posts.',
  research: 'Status refs with parent context, by thread.',
  sweep:
    'Find the good stuff: varied shortlist from up to five read sources, with reasons. Angry posts last.',
  accounts: 'List owned accounts by label. Pass cursor for more.',
  read: 'Read home, lists (with saved feeds), bookmarks, favourites, trending, trending_topics, follows, watches, tag:name, list:name, feed:name, or a ref after list:, feed:, members:, quotes:, watch:, account: or post: (600 chars, then rest: or full:). replies=self keeps self replies. verbose adds counts and link cards. Repeat filters with cursor.',
  thread:
    'Read a discussion or connected author posts (mode=self). Repeat ref and mode with cursor.',
  who: 'Profile and relationships by handle or ref.',
  search: 'Search Bluesky for accounts and posts.',
  version: 'Version, build, features.',
};
export const catalogue = Object.entries(schemas).map(([name, schema]) => ({
  name,
  description: descriptions[name as Name],
  inputSchema: {
    type: 'object' as const,
    additionalProperties: false,
    properties: Object.fromEntries(
      Object.entries<z.ZodType>(schema.shape).map(([k, v]) => {
        const spec = z.toJSONSchema(v, { target: 'openapi-3.0' });
        return [
          k,
          k === 'since' || k === 'until'
            ? { type: 'string', format: 'date-time' }
            : k === 'cursor' || k === 'via'
              ? { type: 'string' }
              : spec,
        ];
      }),
    ),
    required: Object.entries<z.ZodType>(schema.shape)
      .filter(([, v]) => !v.safeParse(undefined).success)
      .map(([k]) => k),
  },
  annotations: { readOnlyHint: true },
}));

export async function look(
  env: Env,
  deps: Deps,
  owner: string,
  grant: string,
  name: string,
  input: unknown,
) {
  if (!Object.hasOwn(schemas, name)) throw new Refusal('forbidden_by_policy');
  const parsed = schemas[name as Name].safeParse(input);
  if (!parsed.success) throw new Refusal('invalid_arguments');
  const args: Record<string, string | undefined> = Object.fromEntries(
    Object.entries(parsed.data).filter((e): e is [string, string] => typeof e[1] === 'string'),
  );
  const opts = { since: args['since'], until: args['until'] };
  if (opts.since && opts.until && Date.parse(opts.since) >= Date.parse(opts.until))
    throw new Refusal('invalid_arguments');
  const fields: Record<string, string | string[] | boolean | undefined> = parsed.data;
  const verbose = fields['verbose'] === true;
  const refs = Array.isArray(fields['refs']) ? fields['refs'] : [];
  const sources = Array.isArray(fields['sources'])
    ? fields['sources']
    : [args['seed'] ?? args['source'] ?? 'home'];
  if (name === 'version')
    return packet([
      {
        ...buildInfo(env),
        features: [
          'reader_skill',
          'paged_accounts',
          'feed_filters',
          'follow_notifications',
          'courier_follow_requests',
          'bookmarks',
          'public_permalinks',
          'post_preview',
          'bookmark_paging',
          'parent_refs',
          'paged_threads',
          'self_threads',
          'discussions',
          'digest',
          'discover',
          'review_people',
          'research',
          'server_info',
          'list_catalogue',
          'owner_filters',
          'sweep',
          'trending',
          'favourites',
          'verbose',
          'watches',
        ],
      },
    ]);
  const build = name === 'accounts' ? buildInfo(env) : undefined;
  const rows: Row[] = [];
  let truncated = false;
  let next: string | undefined;
  // Reserve room for a signed cursor in both copies of the result.
  let budget = name === 'thread' && args['mode'] === 'self' ? 8192 : 4096;
  const coverage: Row | undefined = ['read', 'thread', 'search'].includes(name)
    ? { scanned: 0 }
    : undefined;
  const reserve = coverage || build ? '0'.repeat(84) : undefined;
  const add = (row: Row) => {
    if (
      !rows.length &&
      'cw' in row &&
      size(packet([row], false, reserve, build, coverage)) > budget
    )
      budget = 8192;
    if (
      !rows.length &&
      size(packet([row], false, reserve, build, coverage)) > budget &&
      'cw' in row
    ) {
      row = {
        via: row['via'],
        instance: row['instance'],
        ref: row['ref'],
        author_ref: row['author_ref'],
        parent_ref: row['parent_ref'],
        parent_author_ref: row['parent_author_ref'],
        created_at: row['created_at'],
        reply_kind: row['reply_kind'],
        kind: row['kind'],
        focus: row['focus'],
        cw: row['cw'],
        visibility: row['visibility'],
        permalink: row['permalink'],
        omitted: 'row_too_large',
      };
      truncated = true;
    }
    if (size(packet([...rows, row], false, reserve, build, coverage)) > budget) {
      truncated = true;
      return false;
    }
    rows.push(row);
    return true;
  };
  if (name === 'accounts') {
    const scope = [owner, grant, 'accounts'];
    const [after = '', signature = ''] = (args['cursor'] ?? '').split('.');
    if (after) await cursor(env.TOKEN_MASTER_KEY, scope, after, signature);
    let last = '';
    for (const a of await listAccounts(env.DB, owner, after)) {
      if (
        rows.length === 10 ||
        !add({
          via: a.label,
          handle: a.handle,
          purpose: fenced(a.purpose, 120),
          health: a.health,
          discovery: a.discovery,
          secondary_attention: a.secondary_attention,
          status: a.status,
        })
      ) {
        if (!last) throw new Refusal('row_too_large');
        next = await cursor(env.TOKEN_MASTER_KEY, scope, last);
        break;
      }
      last = a.label;
    }
    return packet(rows, !!next, next, build);
  }
  const accounts = await listAccounts(env.DB, owner);
  const source = args['source'] ?? args['seed'] ?? '';
  const who = args['ref_or_handle'] ?? '';
  const part = name === 'read' ? /^(post|rest|full):(r_[A-Za-z0-9_-]{16})$/.exec(source) : null;
  if (part && (args['cursor'] || args['boosts'] || args['replies'] || opts.since || opts.until))
    throw new Refusal('invalid_arguments');
  // A source that names a ref also names the account it belongs to.
  const scoped = sources
    .map((s) => /^(account|thread|list|feed|members|quotes|watch):(r_[A-Za-z0-9_-]{16})$/.exec(s))
    .find((m) => m);
  const refKey =
    part?.[2] ??
    args['ref'] ??
    scoped?.[2] ??
    /^(?:account|thread):(.*)$/.exec(source)?.[1] ??
    (ref.safeParse(who).success ? who : (refs[0] ?? args['author'] ?? ''));

  const bound = refKey
    ? await loadRef(
        env.DB,
        owner,
        refKey,
        part || name === 'thread' || name === 'research'
          ? 'status'
          : (refKinds[scoped?.[1] ?? ''] ?? 'account'),
      )
    : null;
  const viaLabel = args['via'];
  const account = viaLabel
    ? accounts.find((a) => a.label === viaLabel)
    : bound
      ? accounts.find((a) => a.id === bound.account)
      : accounts.find((a) => a.status === 'active');
  if (
    account?.status !== 'active' ||
    (bound && (bound.account !== account.id || bound.instance !== account.instance))
  )
    throw new Refusal('forbidden_by_policy');
  const config = await readOwnerConfig(env);
  if (!config) throw new Refusal('instance_unavailable');
  const { masterKey } = config;
  const key = env.TOKEN_MASTER_KEY;
  async function reader(a: (typeof accounts)[number]) {
    const session = await openAccount(env.DB, masterKey, deps, owner, a.id);
    if (!session) throw new Refusal('insufficient_scope');
    return (
      path: string,
      params: Record<string, string> | URLSearchParams = {},
      onHeaders?: (headers: Headers) => void,
    ) => deps.read(session, path, params, onHeaders);
  }
  if (name === 'read' && source === 'lists') {
    if (args['boosts'] || args['replies'] || opts.since || opts.until)
      throw new Refusal('invalid_arguments');
    // One request per account. The position holds the account and list index,
    // so a later page never asks the earlier accounts again.
    const scope = [owner, grant, 'lists', viaLabel ?? ''];
    const start = await position(key, scope, args['cursor']);
    const chosen = accounts.filter((a) => a.status === 'active' && (!viaLabel || a === account));
    let skip = start % 1000;
    const offset = Math.floor(start / 1000);
    for (const [n0, a] of chosen.slice(offset).entries()) {
      const i = offset + n0;
      let found: unknown[];
      try {
        found = array(await (await reader(a))('/lists')).slice(0, 1000);
      } catch (e) {
        if (!(e instanceof UpstreamError) && !(e instanceof Refusal)) throw e;
        if (viaLabel) throw e;
        found = [{ error: e instanceof UpstreamError ? e.code : e.message }];
      }
      for (let n = skip; n < found.length; n++) {
        const list = object(found[n]);
        const row = list['error']
          ? { via: a.label, error: list['error'] }
          : {
              via: a.label,
              title: fenced(list['title'], 90),
              kind: list['kind'],
              source:
                String(list['kind']) +
                ':' +
                (await saveRef(
                  env.DB,
                  owner,
                  a.id,
                  a.instance,
                  list['kind'] === 'feed' ? 'feed' : 'list',
                  remoteId(list['id']),
                )),
            };
        if (!add(row)) return packet(rows, true, await cursor(key, scope, String(i * 1000 + n)));
      }
      skip = 0;
    }
    return packet(rows);
  }
  const get = await reader(account);
  const { reference, prime } = referencer(env.DB, owner, account.id, account.instance);
  const sourceLabel = { via: account.label };
  const r = {
    get,
    reference,
    prime,
    debug: env.DEBUG === 'true',
    key,
    grant,
    owner,
    db: env.DB,
    account: account.id,
    instance: account.instance,
    via: account.label,
    now: deps.now(),
  };
  if (['digest', 'discussions', 'discover', 'review_people', 'research', 'sweep'].includes(name)) {
    const scope = windowScope(
      [
        owner,
        account.id,
        account.instance,
        grant,
        name,
        JSON.stringify(sources),
        JSON.stringify(refs),
        args['sort'] ?? args['mode'] ?? 'recent',
      ],
      opts,
    );
    if (name === 'sweep') {
      if (
        new Set(sources).size !== sources.length ||
        sources.some((s) => /^(thread|quotes):/.test(s))
      )
        throw new Refusal('invalid_arguments');
      const own = new Set(accounts.map((a) => a.handle.toLowerCase()));
      const mode = (args['mode'] ?? 'mix') as Mode;
      const exclude = fields['exclude_withheld'] === true;
      if (exclude) scope.push('exclude_withheld');
      return sweep(r, sources, mode, opts, own, scope, args['cursor'], exclude);
    }
    if (name === 'digest' || name === 'discussions')
      return stories(
        r,
        () => sample(r, sources, opts, name === 'digest'),
        name === 'digest',
        args['sort'],
        scope,
        args['cursor'],
      );
    const start = await position(key, scope, args['cursor']);
    checkBatch(refs);
    if (name === 'research') return research(r, refs, scope, start);
    if (name === 'review_people') return people(r, refs, scope, start);
    if (name === 'discover' && !account.discovery) throw new Refusal('discovery_disabled');
    return people(r, refs, scope, start, await sample(r, sources, opts));
  }
  async function profile(raw: unknown) {
    const a = object(raw);
    return {
      ...sourceLabel,
      ref: await reference('account', a['id']),
      handle: fenced(a['acct'], 96),
      name: fenced(a['display_name'], 80),
      bio: fenced(a['note']),
      nobot: /#nobot\b/i.test(visible(a['note'], 8192)),
      fields: array(a['fields'])
        .slice(0, 3)
        .map((v) => ({
          name: fenced(object(v)['name'], 32),
          value: fenced(object(v)['value'], 64),
        })),
    };
  }
  // Costs tokens on every row, so only on request.
  const details = (s: Row, held: boolean): Row => {
    if (!verbose) return {};
    const n = counts(s);
    const card = object(s['card']);
    return {
      counts: [n.likes, n.boosts, n.replies, n.quotes],
      ...(!held && card['url']
        ? {
            card: {
              title: fenced(card['title'], 100),
              site: fenced(card['provider_name'], 40),
              url: fenced(card['url'], 300),
            },
          }
        : {}),
    };
  };
  let hidden = 0;
  const hides = (post: Row, context: Context | null) => {
    const hide = match(post, context).hide;
    if (hide && coverage) coverage['hidden_by_filter'] = ++hidden;
    return hide;
  };
  type Held = ReturnType<typeof withheld>;
  // A null `held` shows the text. Feeds pass what `withheld` decides.
  async function status(
    raw: unknown,
    context: Context | null,
    held: Held,
    nested = false,
  ): Promise<Row> {
    const s = object(raw),
      author = object(s['account']);
    const quoted = object(object(s['quote'])['quoted_status']);
    // Every row of a quotes page would repeat the same quoted post.
    const quote = !nested && !held && quoted['id'] && !source.startsWith('quotes:') ? quoted : null;
    const quoteHidden = quote && match(quote, context).hide;
    const visibility = s['visibility'];
    if (!['public', 'unlisted', 'private', 'direct'].some((v) => v === visibility))
      throw new Refusal('instance_unavailable');
    return {
      ...sourceLabel,
      // A repost is not a post of its own. Its ref opens the original.
      ref: await reference('status', object(s['reblog'])['id'] ?? s['id']),
      created_at: createdAt(s['created_at']),
      parent_ref:
        s['in_reply_to_id'] == null ? null : await reference('status', s['in_reply_to_id']),
      parent_author_ref:
        s['in_reply_to_account_id'] == null
          ? null
          : await reference('account', s['in_reply_to_account_id']),
      reply_kind: replyKind(s),
      kind: s['reblog'] ? 'boost' : replyKind(s) === 'original' ? 'original' : 'reply',
      author: fenced(author['acct'], 80),
      author_ref: await reference('account', author['id']),
      owned: accounts.some((a) => a.handle === author['acct']),
      visibility,
      cw: fenced(s['spoiler_text'], 120),
      ...(visibility === 'direct'
        ? {}
        : {
            ...permalink(s),
            ...(held ?? body(s)),
            ...(s['reblog'] ? {} : details(s, !!held)),
            ...(!nested && s['reblog']
              ? { boost: await status(s['reblog'], context, held, true) }
              : {}),
            ...(quoteHidden ? { quote: { withheld: 'filter' } } : {}),
            ...(quote && !quoteHidden
              ? { quote: await status(quote, context, withheld(quote, context), true) }
              : {}),
            ...(held
              ? {}
              : {
                  alt: array(s['media_attachments'])
                    .slice(0, 2)
                    .map((v) => fenced(object(v)['description'], 60)),
                }),
          }),
    };
  }
  if (part && bound) {
    const post = object(await get('/statuses/' + bound.remote_id));
    if (post['id'] !== bound.remote_id) throw new Refusal('instance_unavailable');
    const visibility = post['visibility'];
    if (visibility !== 'public' && visibility !== 'unlisted' && visibility !== 'private')
      throw new Refusal('forbidden_by_policy');
    const selection = part[1] === 'rest' ? 'rest' : part[1] === 'full' ? 'full' : 'post';
    return packet([
      {
        ...sourceLabel,
        ref: refKey,
        visibility,
        author: fenced(object(post['account'])['acct'], 96),
        created_at: createdAt(post['created_at']),
        cw: fenced(post['spoiler_text'], 120),
        ...permalink(post),
        ...body(post, selection),
        ...details(post, false),
      },
    ]);
  }
  const feed = (post: unknown, context: Context | null) =>
    status(post, context, withheld(object(post), context));
  if (name === 'read') {
    const context = sourceContext(source);
    const replies = args['replies'] ?? 'all';
    const boosts = args['boosts'] ?? 'include';
    const scope = windowScope([owner, account.id, account.instance, grant, source], opts);
    if (replies !== 'all' || boosts !== 'include') scope.push(replies, boosts);
    const params: Record<string, string> = { limit: '10' };
    // Topics and watch hits are counted. Everything else resumes a stored position.
    const counted = source === 'trending_topics' || isWatch(source);
    if (args['cursor'])
      params['max_id'] = counted
        ? String(await position(key, scope, args['cursor']))
        : await openPage(r, scope, args['cursor']);
    if (source === 'follows') {
      if (args['replies'] || args['boosts']) throw new Refusal('invalid_arguments');
      params['types[]'] = 'follow';
      params['limit'] = '5';
      const raw = await get('/notifications', params);
      if (!Array.isArray(raw)) throw new Refusal('instance_unavailable');
      if (coverage) coverage['scanned'] = raw.length;
      let last = '';
      for (const event of raw.map(object)) {
        if (event['type'] === 'follow' && inWindow(event, opts)) {
          const actor = object(event['account']);
          const acct = actor['acct'];
          if (typeof acct !== 'string' || !handle.test(acct))
            throw new Refusal('instance_unavailable');
          const row = {
            ...sourceLabel,
            type: 'follow',
            created_at: createdAt(event['created_at']),
            ref: await reference('account', actor['id']),
            handle: fenced(acct, 260),
            name: fenced(actor['display_name'], 64),
            bot: actor['bot'] === true,
          };
          if (!add(row)) {
            if (!last) throw new Refusal('row_too_large');
            break;
          }
        }
        last = after(event);
      }
      if (last) next = await pageCursor(r, scope, last);
      return packet(rows, truncated, next, undefined, coverage);
    }
    if (source === 'trending_topics') {
      if (args['replies'] || args['boosts'] || opts.since || opts.until)
        throw new Refusal('invalid_arguments');
      const offset = Number(params['max_id'] ?? 0);
      const topics = array(await get('/trends/links')).map(object);
      if (coverage) coverage['scanned'] = topics.length;
      for (const [i, topic] of topics.entries()) {
        if (i < offset) continue;
        const row = {
          via: account.label,
          source: 'feed:' + (await reference('feed', topic['id'])),
          title: fenced(topic['title'], 120),
          summary: fenced(topic['description'], 240),
          category: fenced(topic['category'], 40),
          posts: Number(topic['posts']) || 0,
        };
        if (rows.length >= 10 || !add(row)) {
          next = await cursor(key, scope, String(i));
          break;
        }
      }
      return packet(rows, truncated, next, undefined, coverage);
    }
    if (source.startsWith('members:')) {
      if (args['replies'] || args['boosts'] || opts.since || opts.until)
        throw new Refusal('invalid_arguments');
      const list = await resolve(r, source.slice(8), 'list');
      let last = '';
      for (const raw of array(await get('/lists/' + list + '/accounts', params))) {
        const a = object(raw);
        const member = {
          ref: await reference('account', a['id']),
          handle: fenced(a['acct'], 96),
          name: fenced(a['display_name'], 40),
        };
        if (!add(member)) break;
        last = after(raw);
      }
      if (last) next = await pageCursor(r, scope, last);
      return packet(rows, false, next);
    }
    if (isWatch(source)) {
      const before = Number(params['max_id'] ?? 0);
      const { hits, more, coverage: checks } = await watchPosts(r, source, opts, 10, before);
      if (coverage) Object.assign(coverage, { scanned: hits.length }, checks);
      await prime(hits.flatMap(({ post }) => statusRefs(post)));
      let last = before;
      for (const { seq, watch, post } of hits) {
        if (
          post &&
          includePost(post, replies, boosts) &&
          !hides(post, context) &&
          !add({ ...(await feed(post, context)), watch })
        )
          return packet(
            rows,
            true,
            last ? await cursor(key, scope, String(last)) : undefined,
            undefined,
            coverage,
          );
        last = seq;
      }
      if (more) next = await cursor(key, scope, String(last));
      return packet(rows, truncated, next, undefined, coverage);
    }
    const path = await feedPath(r, source);
    if (source.startsWith('account:')) {
      if (boosts === 'exclude') params['exclude_reblogs'] = 'true';
      if (replies === 'none') params['exclude_replies'] = 'true';
    }
    const page = array(await get(path, params));
    const seen = new Set<string>();
    if (coverage) coverage['scanned'] = page.length;
    await prime(page.flatMap(statusRefs));
    let last = '';
    for (const v of page) {
      const id = remoteId(object(v)['id']);
      if (
        !seen.has(id) &&
        inWindow(v, opts) &&
        includePost(object(v), replies, boosts) &&
        !hides(object(v), context) &&
        !add(await feed(v, context))
      )
        break;
      seen.add(id);
      last = after(v);
    }
    if (last) next = await pageCursor(r, scope, last);
    if (isSaved(source) && coverage) coverage['has_more'] = !!next;
  } else if (name === 'thread' && bound) {
    const path = '/statuses/' + bound.remote_id;
    const mode = args['mode'] ?? 'conversation';
    const scope = windowScope(
      [owner, account.id, account.instance, grant, 'thread', refKey, mode],
      opts,
    );
    const anchor = await openPage(r, scope, args['cursor']);
    const focus = object(await get(path));
    if (focus['id'] !== bound.remote_id) throw new Refusal('instance_unavailable');
    const posts = conversation(focus, object(await get(path + '/context')), mode === 'self');
    if (coverage) coverage['scanned'] = posts.length;
    const start = anchor ? posts.findIndex((p) => p['id'] === anchor) + 1 : 0;
    if (anchor && !start) throw new Refusal('invalid_cursor');
    let delivered = '';
    await prime(posts.slice(start, start + 20).flatMap(statusRefs));
    for (const post of posts.slice(start)) {
      if (!inWindow(post, opts)) continue;
      // The requested post was opened on purpose. Around it, owner filters
      // still apply, but repeating the thread's content warning would not help.
      if (post !== focus && hides(post, 'thread')) {
        delivered = remoteId(post['id']);
        continue;
      }
      const held = post === focus ? null : withheld(post, 'thread');
      const row = await status(post, 'thread', held?.withheld === 'filter' ? held : null);
      if (!add({ ...row, focus: post === focus })) {
        if (delivered) next = await pageCursor(r, scope, delivered);
        break;
      }
      delivered = remoteId(post['id']);
    }
  } else if (name === 'who') {
    if (!bound && !handle.test(who)) throw new Refusal('invalid_arguments');
    const raw = object(
      bound
        ? await get('/accounts/' + bound.remote_id)
        : await get('/accounts/lookup', { acct: handleOf(who) }),
    );
    add(await profile(raw));
    const acct = raw['acct'];
    if (typeof acct !== 'string' || !handle.test(acct)) throw new Refusal('instance_unavailable');
    for (const a of accounts.filter((a) => a.status === 'active')) {
      try {
        const read = a.id === account.id ? get : await reader(a);
        const rel = object(
          array(await read('/accounts/relationships', { 'id[]': remoteId(raw['id']) }))[0],
        );
        if (
          !add({
            via: a.label,
            following: rel['following'] === true,
            followed_by: rel['followed_by'] === true,
            muting: rel['muting'] === true,
            blocking: rel['blocking'] === true,
          })
        )
          break;
      } catch (err) {
        if (!(err instanceof UpstreamError)) throw err;
        if (!add({ via: a.label, relationship: 'unknown' })) break;
      }
    }
  } else {
    const author = args['author'];
    const kind = args['kind'] ?? (author || opts.since || opts.until ? 'statuses' : '');
    if ((author || opts.since || opts.until) && kind !== 'statuses')
      throw new Refusal('invalid_arguments');
    const scope = windowScope(
      [owner, account.id, account.instance, grant, 'search', args['q'] ?? '', kind, author ?? ''],
      opts,
    );
    // Each kind has its own place. A kind that is finished is left out.
    const saved = await openPage(r, scope, args['cursor']);
    const places: Record<string, string> = saved
      ? (JSON.parse(saved) as Record<string, string>)
      : Object.fromEntries((kind ? [kind] : ['accounts', 'statuses']).map((k) => [k, '']));
    const writer = author ? await resolve(r, author, 'account') : '';
    const groups = await Promise.all(
      Object.entries(places).map(async ([group, place]) => {
        const found = object(
          await get('/search', {
            q: args['q'] ?? '',
            limit: '10',
            type: group,
            ...(place ? { max_id: place } : {}),
            ...(writer ? { account_id: writer } : {}),
            ...(opts.since ? { since: new Date(opts.since).toISOString() } : {}),
            ...(opts.until ? { until: new Date(opts.until).toISOString() } : {}),
          }),
        );
        return { group, matches: array(found[group]) };
      }),
    );
    if (coverage) coverage['scanned'] = groups.reduce((n, g) => n + g.matches.length, 0);
    await prime(
      groups.flatMap((g) => (g.group === 'statuses' ? g.matches.flatMap(statusRefs) : [])),
    );
    let full = false;
    for (const { group, matches } of groups) {
      if (!matches.length) Reflect.deleteProperty(places, group);
      for (const v of matches) {
        if (full) break;
        const post = object(v);
        const wanted =
          group === 'accounts' ||
          (inWindow(v, opts) &&
            (!writer || object(post['account'])['id'] === writer) &&
            !hides(post, 'public'));
        if (
          wanted &&
          (rows.length >= 10 ||
            !add(group === 'accounts' ? await profile(v) : await feed(v, 'public')))
        ) {
          full = true;
          truncated = true;
          break;
        }
        const place = after(v);
        if (place) places[group] = place;
        else Reflect.deleteProperty(places, group);
      }
    }
    if (Object.keys(places).length) next = await pageCursor(r, scope, JSON.stringify(places));
  }
  return packet(rows, truncated, next, undefined, coverage);
}
