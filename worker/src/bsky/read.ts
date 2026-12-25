import { array, object } from '../mcp/format';
import type { Row } from '../mcp/format';
import { call, UpstreamError } from './client';
import type { Fetch } from './client';
import { freshSession, proven } from './oauth';
import type { Context, Tokens } from './oauth';
import {
  account,
  conversation,
  feedItem,
  notification,
  preferences,
  relationship,
  status,
} from './rows';
import type { Preferences } from './rows';
import { serviceOf } from './scopes';

/** One account's credentials, opened once per request or cron job. */
export interface Session {
  context: Context;
  /** Row in bsky_sessions: an owned account ID, or 'courier'. */
  subject: string;
  did: string;
  prefs?: Promise<Preferences>;
}
export type Read = (
  session: Session,
  path: string,
  params?: Record<string, string> | URLSearchParams,
  onHeaders?: (headers: Headers) => void,
  onBytes?: (bytes: number) => void,
) => Promise<unknown>;

const NEXT = '_next';
/**
 * Where to continue after this row, or '' at the end. Bluesky cursors are
 * opaque and per page, so a position is the page's cursor plus the last row
 * used from it, which lets a caller stop halfway down a page.
 */
export const after = (row: unknown) => {
  const next = object(row)[NEXT];
  return typeof next === 'string' ? next : '';
};

type Query = Record<string, string | string[] | undefined>;
/** One XRPC call through the account's own server. Refreshes a refused token once. */
export async function xrpc(
  s: Session,
  method: string,
  query: Query = {},
  body?: object,
  onHeaders?: (h: Headers) => void,
  onBytes?: (n: number) => void,
  labelers: string[] = [],
): Promise<unknown> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query))
    for (const v of Array.isArray(value) ? value : value ? [value] : []) params.append(key, v);
  const send = (t: Tokens) =>
    proven(
      s.context.fetch,
      s.context.now,
      t.key,
      t.pds + '/xrpc/' + method + (params.size ? '?' + params.toString() : ''),
      {
        method: body ? 'POST' : 'GET',
        headers: {
          Accept: 'application/json',
          'atproto-proxy': serviceOf(method),
          ...(labelers.length ? { 'atproto-accept-labelers': labelers.join(', ') } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      t.access,
      onHeaders &&
        ((h) => {
          onHeaders(limits(h));
        }),
      onBytes,
    );
  const tokens = await freshSession(s.context, s.subject);
  try {
    return await send(tokens);
  } catch (e) {
    if (!(e instanceof UpstreamError)) throw e;
    // Bluesky answers 400 for a post, person or list that is not there.
    if (e.reason === 'http_400' && LOOKUPS.has(method)) throw new UpstreamError('not_found');
    if (e.code !== 'unauthorized') throw e;
    return send(await freshSession(s.context, s.subject, tokens.access));
  }
}
const LOOKUPS = new Set([
  'app.bsky.actor.getProfile',
  'app.bsky.feed.getAuthorFeed',
  'app.bsky.feed.getFeed',
  'app.bsky.feed.getListFeed',
  'app.bsky.feed.getPostThread',
  'app.bsky.graph.getList',
]);
/** Bluesky's rate headers, renamed to the ones the budget code reads. */
function limits(h: Headers) {
  const reset = Number(h.get('RateLimit-Reset'));
  const remaining = h.get('RateLimit-Remaining');
  if (remaining === null || !Number.isFinite(reset) || reset <= 0) return h;
  const result = new Headers(h);
  result.set('X-RateLimit-Remaining', remaining);
  result.set('X-RateLimit-Reset', new Date(reset * 1000).toISOString());
  return result;
}

const SEPARATOR = '\n';
const URI = 'at://did:[a-z]+:[A-Za-z0-9._:%-]+/[A-Za-z0-9.]+/[A-Za-z0-9._~:-]+';
const statusPath = new RegExp('^/statuses/(' + URI + ')(/context|/quotes)?$');
const listPath = new RegExp('^/lists/(' + URI + ')/accounts$');
const feedPathPattern = new RegExp('^/timelines/(list|feed)/(' + URI + ')$');
const accountPath = /^\/accounts\/(did:[a-z]+:[A-Za-z0-9._:%-]+)(\/statuses|\/following)?$/;
/** Requests one page may cost when Bluesky returns pages that filter down to nothing. */
const EMPTY_PAGES = 3;
export const DISCOVER_FEED =
  'at://did:plc:z72i7hdynmk6r22z27h6tvur/app.bsky.feed.generator/whats-hot';

/**
 * Answers the small set of paths the tools ask for. This is the only place
 * that knows how Bluesky names things.
 */
export const read: Read = async (s, path, input = {}, onHeaders, onBytes) => {
  const params = new URLSearchParams(input);
  const now = s.context.now * 1000;
  const load = () => (s.prefs ??= xrpc(s, 'app.bsky.actor.getPreferences').then(preferences));
  const get = async (method: string, query: Query = {}, labelled = false) =>
    object(
      await xrpc(
        s,
        method,
        query,
        undefined,
        onHeaders,
        onBytes,
        labelled ? (await load()).labelers : [],
      ),
    );
  const limit = params.get('limit') ?? '40';

  /** Pages with a position on every row. */
  async function page(
    method: string,
    query: Query,
    key: string,
    convert: (raw: unknown, p: Preferences) => Row | null,
    posts = true,
  ): Promise<Row[]> {
    const p = posts ? await load() : preferences(null);
    let [cursor = '', skip = ''] = (params.get('max_id') ?? '').split(SEPARATOR);
    const first = cursor;
    for (let n = 0; n < EMPTY_PAGES; n++) {
      const data = await get(method, { ...query, limit, cursor }, posts);
      const raw = data[key];
      if (!Array.isArray(raw)) throw new UpstreamError('bad_response');
      const next = typeof data['cursor'] === 'string' ? data['cursor'] : '';
      const rows = raw.map((v) => convert(v, p)).filter((v) => v !== null);
      const position = (row: Row, i: number) =>
        i < rows.length - 1
          ? cursor + SEPARATOR + String(row['id'])
          : next && next !== cursor
            ? next + SEPARATOR
            : '';
      const placed = rows.map((row, i): Row => ({ ...row, [NEXT]: position(row, i) }));
      const at = skip ? placed.findIndex((row) => row['id'] === skip) : -1;
      // New posts can push the resume point off a feed's first page. Look one
      // page further before giving up and repeating a few rows.
      const lost = !!skip && at < 0 && cursor === first && !!next && n === 0;
      const result = lost ? [] : placed.slice(at + 1);
      if (!lost) skip = '';
      if (result.length || !next || next === cursor) return result;
      cursor = next;
    }
    return [];
  }
  const post = (raw: unknown, p: Preferences) => status(raw, p, now);
  const item = (raw: unknown, p: Preferences) => feedItem(raw, p, now);

  if (path === '/timelines/home') return page('app.bsky.feed.getTimeline', {}, 'feed', item);
  const feed = feedPathPattern.exec(path);
  if (feed)
    return feed[1] === 'list'
      ? page('app.bsky.feed.getListFeed', { list: feed[2] }, 'feed', item)
      : page('app.bsky.feed.getFeed', { feed: feed[2] }, 'feed', item);
  if (path.startsWith('/timelines/tag/')) {
    const tag = decodeURIComponent(path.slice(15));
    return page('app.bsky.feed.searchPosts', { q: '#' + tag, tag, sort: 'latest' }, 'posts', post);
  }
  if (path === '/bookmarks')
    return page('app.bsky.bookmark.getBookmarks', {}, 'bookmarks', (raw, p) => {
      const saved = object(object(raw)['item']);
      // Deleted and blocked posts stay in the list without any content.
      return saved['record'] ? post(saved, p) : null;
    });
  if (path === '/favourites')
    return page('app.bsky.feed.getActorLikes', { actor: s.did }, 'feed', item);
  if (path === '/notifications') {
    const wanted = params.getAll('types[]');
    return page(
      'app.bsky.notification.listNotifications',
      wanted.length === 1 && wanted[0] === 'follow' ? { reasons: ['follow'] } : {},
      'notifications',
      (raw, p) => notification(raw, p, now),
    );
  }
  if (path === '/conversations')
    return page('chat.bsky.convo.listConvos', {}, 'convos', conversation, false);

  const one = statusPath.exec(path);
  if (one?.[2] === '/quotes')
    return page('app.bsky.feed.getQuotes', { uri: one[1] }, 'posts', post);
  if (one?.[2] === '/context') {
    const thread = object(
      (
        await get(
          'app.bsky.feed.getPostThread',
          { uri: one[1], depth: '10', parentHeight: '80' },
          true,
        )
      )['thread'],
    );
    if (!thread['post']) throw new UpstreamError('not_found');
    const p = await load();
    const ancestors: Row[] = [];
    for (let up = object(thread['parent']); up['post']; up = object(up['parent']))
      ancestors.unshift(post(up['post'], p));
    const descendants: Row[] = [];
    const walk = (node: Row) => {
      // Blocked and deleted replies come without a post.
      for (const reply of array(node['replies']).map(object))
        if (reply['post']) {
          descendants.push(post(reply['post'], p));
          walk(reply);
        }
    };
    walk(thread);
    return { ancestors, descendants };
  }
  if (one ?? path === '/statuses') {
    const uris = one?.[1] ? [one[1]] : params.getAll('id[]').slice(0, 25);
    const found = array((await get('app.bsky.feed.getPosts', { uris }, true))['posts']);
    const p = await load();
    if (!one) return found.map((v) => post(v, p));
    if (!found[0]) throw new UpstreamError('not_found');
    return post(found[0], p);
  }

  if (path === '/accounts/verify_credentials')
    return account(await get('app.bsky.actor.getProfile', { actor: s.did }));
  if (path === '/accounts/lookup')
    return account(await get('app.bsky.actor.getProfile', { actor: params.get('acct') ?? '' }));
  if (path === '/accounts/relationships') {
    const ids = params.getAll('id[]');
    const batches = Array.from({ length: Math.ceil(ids.length / 25) }, (_, i) =>
      ids.slice(i * 25, (i + 1) * 25),
    );
    const found = await Promise.all(
      batches.map((actors) => get('app.bsky.actor.getProfiles', { actors })),
    );
    return found.flatMap((f) => array(f['profiles'])).map(relationship);
  }
  const person = accountPath.exec(path);
  if (person?.[2] === '/following')
    return page('app.bsky.graph.getFollows', { actor: person[1] }, 'follows', account, false);
  if (person?.[2] === '/statuses') {
    const replies = params.get('exclude_replies') !== 'true';
    const reposts = params.get('exclude_reblogs') !== 'true';
    return page(
      'app.bsky.feed.getAuthorFeed',
      { actor: person[1], filter: replies ? 'posts_with_replies' : 'posts_no_replies' },
      'feed',
      (raw, p) => {
        const row = item(raw, p);
        return reposts || !row['reblog'] ? row : null;
      },
    );
  }
  if (person) return account(await get('app.bsky.actor.getProfile', { actor: person[1] }));

  if (path === '/lists') {
    const [mine, p] = await Promise.all([
      get('app.bsky.graph.getLists', { actor: s.did, limit: '100', purposes: 'curatelist' }),
      load(),
    ]);
    const lists = array(mine['lists'])
      .map(object)
      .map((l) => ({ id: l['uri'], title: l['name'], kind: 'list' }));
    const saved = p.feeds.filter((f) => !f.list).map((f) => f.uri);
    const feeds = saved.length
      ? array(
          (await get('app.bsky.feed.getFeedGenerators', { feeds: saved.slice(0, 50) }))['feeds'],
        )
          .map(object)
          .map((f) => ({ id: f['uri'], title: f['displayName'], kind: 'feed' }))
      : [];
    return [...lists, ...feeds];
  }
  const members = listPath.exec(path);
  if (members)
    return page(
      'app.bsky.graph.getList',
      { list: members[1] },
      'items',
      (raw) => account(object(raw)['subject']),
      false,
    );
  if (path === '/trends/links')
    return array((await get('app.bsky.unspecced.getTrends', { limit: '25' }))['trends'])
      .map(object)
      .flatMap((t) => {
        const feed = /^\/profile\/(did:[a-z]+:[A-Za-z0-9.-]+)\/feed\/([A-Za-z0-9._~:-]+)$/.exec(
          String(t['link']),
        );
        return feed
          ? [
              {
                id: 'at://' + String(feed[1]) + '/app.bsky.feed.generator/' + String(feed[2]),
                title: t['displayName'],
                description: t['description'],
                category: t['category'],
                posts: t['postCount'],
              },
            ]
          : [];
      });
  if (path === '/interests') return (await load()).interests.map((name) => ({ name }));
  if (path === '/search') {
    const type = params.get('type'),
      q = params.get('q') ?? '';
    const [accounts, statuses] = await Promise.all([
      type === 'statuses'
        ? []
        : page('app.bsky.actor.searchActors', { q }, 'actors', account, false),
      type === 'accounts'
        ? []
        : page(
            'app.bsky.feed.searchPosts',
            {
              q,
              sort: params.get('sort') ?? 'latest',
              author: params.get('account_id') ?? undefined,
              since: params.get('since') ?? undefined,
              until: params.get('until') ?? undefined,
            },
            'posts',
            post,
          ),
    ]);
    return { accounts, statuses };
  }
  throw new UpstreamError('bad_response');
};
export type { Fetch };
export { call };
