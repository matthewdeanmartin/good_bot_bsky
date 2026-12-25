import { array, object } from '../mcp/format';
import type { Row } from '../mcp/format';

/**
 * Bluesky views in the row shape the ranking, triage and shift code reads.
 * Those modules were written for the Mastodon good_bot and stay network-blind:
 * likes are `favourites_count`, reposts are `reblog`, and so on.
 */
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const escape = (s: string) =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\n', '<br>');
const authorOf = (uri: unknown) => /^at:\/\/(did:[^/]+)\//.exec(str(uri))?.[1] ?? null;
const kindOf = (v: unknown) => str(object(v)['$type']);
const values = (v: unknown) => array(object(v)['labels']).map(object);

/** What the owner chose in the Bluesky app: muted words, hidden posts, label settings. */
export interface Preferences {
  adult: boolean;
  labels: Map<string, string>;
  labelers: string[];
  words: { value: string; tag: boolean; content: boolean; strangers: boolean; until: number }[];
  hidden: Set<string>;
  feeds: { uri: string; list: boolean }[];
  interests: string[];
}
export function preferences(raw: unknown): Preferences {
  const p: Preferences = {
    adult: false,
    labels: new Map(),
    labelers: [],
    words: [],
    hidden: new Set(),
    feeds: [],
    interests: [],
  };
  for (const pref of array(object(raw)['preferences']).map(object)) {
    switch (kindOf(pref)) {
      case 'app.bsky.actor.defs#adultContentPref':
        p.adult = pref['enabled'] === true;
        break;
      case 'app.bsky.actor.defs#contentLabelPref':
        p.labels.set(str(pref['labelerDid']) + ' ' + str(pref['label']), str(pref['visibility']));
        break;
      case 'app.bsky.actor.defs#labelersPref':
        p.labelers = array(pref['labelers'])
          .map((l) => str(object(l)['did']))
          .filter((d) => /^did:[a-z]+:[A-Za-z0-9.-]+$/.test(d))
          .slice(0, 20);
        break;
      case 'app.bsky.actor.defs#mutedWordsPref':
        p.words = array(pref['items'])
          .map(object)
          .map((w) => ({
            value: str(w['value']).toLowerCase().trim().replace(/^#/, ''),
            tag: array(w['targets']).includes('tag'),
            content: array(w['targets']).includes('content'),
            strangers: w['actorTarget'] === 'exclude-following',
            until: w['expiresAt'] ? Date.parse(str(w['expiresAt'])) : Infinity,
          }))
          .filter((w) => w.value);
        break;
      case 'app.bsky.actor.defs#hiddenPostsPref':
        p.hidden = new Set(array(pref['items']).map(str));
        break;
      case 'app.bsky.actor.defs#savedFeedsPrefV2':
        p.feeds = array(pref['items'])
          .map(object)
          .filter((f) => f['type'] === 'feed' || f['type'] === 'list')
          .map((f) => ({ uri: str(f['value']), list: f['type'] === 'list' }));
        break;
      case 'app.bsky.actor.defs#interestsPref':
        p.interests = array(pref['tags']).map(str);
        break;
    }
  }
  return p;
}

const ADULT = new Set(['porn', 'sexual', 'graphic-media', 'gore']);
const DEFAULTS: Record<string, string> = {
  porn: 'hide',
  sexual: 'warn',
  'graphic-media': 'warn',
  gore: 'warn',
  '!hide': 'hide',
  '!warn': 'warn',
};
function labelled(raw: Row[], p: Preferences) {
  const warn = new Set<string>();
  let hide = false;
  for (const label of raw) {
    const name = str(label['val']);
    if (label['neg'] === true) continue;
    const choice =
      p.labels.get(str(label['src']) + ' ' + name) ?? p.labels.get(' ' + name) ?? DEFAULTS[name];
    if (choice === 'hide' || (ADULT.has(name) && !p.adult)) hide = true;
    else if (choice === 'warn') warn.add(name.replace(/^!/, ''));
  }
  return { hide, warn: [...warn] };
}
function mutedWord(text: string, tags: string[], following: boolean, p: Preferences, now: number) {
  const lower = text.toLowerCase();
  const words = new Set(lower.split(/[^\p{L}\p{N}_'’-]+/u));
  return p.words.some((w) => {
    if (!(w.until > now) || (w.strangers && following)) return false;
    if ((w.tag || w.content) && tags.includes(w.value)) return true;
    // One plain word matches whole words. Phrases, and scripts that do not
    // put spaces between words, match anywhere.
    return (
      w.content &&
      (/^[\p{Script=Latin}\p{N}_'’-]+$/u.test(w.value) && w.value.length > 1
        ? words.has(w.value)
        : lower.includes(w.value))
    );
  });
}

export function account(raw: unknown): Row {
  const a = object(raw);
  const viewer = object(a['viewer']);
  return {
    id: a['did'],
    uri: a['did'],
    acct: str(a['handle']).toLowerCase(),
    username: str(a['handle']).toLowerCase(),
    display_name: escape(str(a['displayName'])),
    note: escape(str(a['description'])),
    // Accounts declare themselves automated with a label on their own profile.
    bot: values(a).some((l) => l['val'] === 'bot' && l['src'] === a['did']),
    created_at: a['createdAt'],
    followers_count: a['followersCount'],
    following_count: a['followsCount'],
    fields: [],
    dm: object(object(a['associated'])['chat'])['allowIncoming'] ?? null,
    muted: viewer['muted'] === true,
  };
}
export function relationship(raw: unknown): Row {
  const a = object(raw),
    v = object(a['viewer']);
  return {
    id: a['did'],
    following: !!v['following'],
    followed_by: !!v['followedBy'],
    // Bluesky has no follow requests.
    requested: false,
    requested_by: false,
    blocking: !!v['blocking'] || !!v['blockingByList'],
    blocked_by: v['blockedBy'] === true,
    muting: v['muted'] === true || !!v['mutedByList'],
  };
}

/** Text with links written out. The author picks the display text, so it can lie. */
function content(record: Row) {
  const bytes = new TextEncoder().encode(str(record['text']));
  const decode = (from: number, to?: number) => new TextDecoder().decode(bytes.subarray(from, to));
  const tags: string[] = [];
  const mentions: string[] = [];
  let html = '',
    plain = '',
    at = 0;
  const facets = array(record['facets'])
    .map(object)
    .map((f) => ({
      from: Number(object(f['index'])['byteStart']),
      to: Number(object(f['index'])['byteEnd']),
      features: array(f['features']).map(object),
    }))
    .sort((a, b) => a.from - b.from);
  for (const { from, to, features } of facets) {
    for (const f of features) {
      if (kindOf(f).endsWith('#tag')) tags.push(str(f['tag']).toLowerCase());
      if (kindOf(f).endsWith('#mention')) mentions.push(str(f['did']));
    }
    const link = features.map((f) => str(f['uri'])).find((u) => /^https?:\/\//.test(u));
    if (!link || !(from >= at && to > from && to <= bytes.length)) continue;
    const shown = decode(from, to);
    const bare = shown.replace(/^https?:\/\//, '').replace(/(?:…|\.{3})$/, '');
    const same = link.replace(/^https?:\/\//, '').startsWith(bare);
    const before = decode(at, from);
    html += escape(before) + escape(same ? link : shown + ' (' + link + ')');
    plain += before + shown;
    at = to;
  }
  const rest = decode(at);
  return {
    html: html + escape(rest),
    plain: plain + rest,
    tags: [...new Set([...tags, ...array(record['tags']).map((t) => str(t).toLowerCase())])],
    mentions,
  };
}
interface Embeds {
  card: Row | null;
  media: Row[];
  quoted: Row | null;
}
function embeds(raw: unknown): Embeds {
  const e = object(raw),
    kind = kindOf(e);
  if (kind.startsWith('app.bsky.embed.recordWithMedia'))
    return { ...embeds(e['media']), quoted: embeds(e['record']).quoted };
  const result: Embeds = { card: null, media: [], quoted: null };
  if (kind.startsWith('app.bsky.embed.external')) {
    const x = object(e['external']);
    result.card = {
      url: x['uri'],
      title: escape(str(x['title'])),
      description: escape(str(x['description'])),
      provider_name: URL.canParse(str(x['uri'])) ? new URL(str(x['uri'])).hostname : '',
    };
  } else if (kind.startsWith('app.bsky.embed.images'))
    result.media = array(e['images']).map((i) => ({ description: escape(str(object(i)['alt'])) }));
  else if (kind.startsWith('app.bsky.embed.video'))
    result.media = [{ description: escape(str(e['alt'])) }];
  else if (kind.startsWith('app.bsky.embed.record')) {
    const r = object(e['record']);
    // Blocked, deleted and detached quotes, lists and feeds have no `value`.
    if (r['value'] && object(r['author'])['did'])
      result.quoted = { ...r, record: r['value'], embed: array(r['embeds'])[0] };
  }
  return result;
}
const time = (v: unknown) => Date.parse(str(v));
export function status(raw: unknown, p: Preferences, now: number, nested = false): Row {
  const v = object(raw),
    record = object(v['record']),
    uri = str(v['uri']),
    writer = object(v['author']);
  const { html, plain, tags, mentions } = content(record);
  const { card, media, quoted } = embeds(v['embed']);
  const viewer = object(writer['viewer']);
  const labels = labelled([...values(v), ...values(writer)], p);
  const searched = [plain, ...media.map((m) => str(m['description'])), str(card?.['title'])];
  const muted = mutedWord(searched.join('\n'), tags, !!viewer['following'], p, now);
  const hide =
    labels.hide ||
    muted ||
    p.hidden.has(uri) ||
    viewer['muted'] === true ||
    !!viewer['mutedByList'] ||
    !!viewer['blocking'] ||
    viewer['blockedBy'] === true;
  const parent = object(object(record['reply'])['parent'])['uri'];
  // `createdAt` is whatever the author's app claims. Never let it be in the future.
  const instants = [record['createdAt'], v['indexedAt']].map(time).filter(Number.isFinite);
  const quote = quoted && !nested ? status(quoted, p, now, true) : null;
  const handle = str(writer['handle']).toLowerCase();
  // The author asked not to be shown to people without an account.
  const reserved = values(writer).some((l) => l['val'] === '!no-unauthenticated');
  return {
    id: uri,
    uri,
    url: 'https://bsky.app/profile/' + handle + '/post/' + (uri.split('/').pop() ?? ''),
    created_at: instants.length ? new Date(Math.min(...instants)).toISOString() : null,
    visibility: reserved ? 'unlisted' : 'public',
    account: account(writer),
    content: html,
    spoiler_text: labels.warn.length ? 'Label: ' + labels.warn.map(escape).join(', ') : '',
    language: array(record['langs'])[0] ?? null,
    in_reply_to_id: typeof parent === 'string' ? parent : null,
    in_reply_to_account_id: authorOf(parent),
    mentions: mentions.map((id) => ({ id })),
    tags: tags.map((name) => ({ name })),
    favourites_count: v['likeCount'],
    reblogs_count: v['repostCount'],
    replies_count: v['replyCount'],
    quotes_count: v['quoteCount'],
    card,
    media_attachments: media,
    quote: quote ? { quoted_status: quote } : null,
    reblog: null,
    filtered: hide
      ? [{ filter: { context: EVERYWHERE, filter_action: 'hide', title: 'Bluesky' } }]
      : [],
  };
}
const EVERYWHERE = ['home', 'public', 'thread', 'account', 'notifications'];

/** One entry of a feed. A repost wraps the original, dated when it was shared. */
export function feedItem(raw: unknown, p: Preferences, now: number): Row {
  const item = object(raw),
    post = status(item['post'], p, now),
    reason = object(item['reason']);
  if (!kindOf(reason).endsWith('#reasonRepost')) return post;
  const id =
    str(reason['uri']) || String(post['id']) + '#repost:' + str(object(reason['by'])['did']);
  return {
    ...post,
    id,
    uri: id,
    created_at: reason['indexedAt'],
    account: account(reason['by']),
    in_reply_to_id: null,
    in_reply_to_account_id: null,
    card: null,
    media_attachments: [],
    quote: null,
    spoiler_text: '',
    reblog: post,
  };
}

const reasons: Record<string, string> = {
  like: 'favourite',
  'like-via-repost': 'favourite',
  repost: 'reblog',
  'repost-via-repost': 'reblog',
  follow: 'follow',
  mention: 'mention',
  reply: 'mention',
  quote: 'mention',
};
export function notification(raw: unknown, p: Preferences, now: number): Row {
  const n = object(raw);
  const type = reasons[str(n['reason'])] ?? 'other';
  return {
    id: n['uri'],
    type,
    created_at: n['indexedAt'],
    unread: n['isRead'] === false,
    account: account(n['author']),
    status: type === 'mention' ? status(n, p, now) : null,
  };
}
/** The newest message of one chat. Bluesky keeps chats apart from posts. */
export function conversation(raw: unknown): Row {
  const c = object(raw),
    m = object(c['lastMessage']),
    sender = object(m['sender'])['did'];
  const member = array(c['members']).find((x) => object(x)['did'] === sender);
  const readable = typeof m['text'] === 'string' && !!member;
  return {
    id: c['id'],
    unread: Number(c['unreadCount']) > 0,
    // A chat from someone the owner has not accepted yet.
    request: c['status'] === 'request',
    created_at: m['sentAt'] ?? null,
    last_status: readable
      ? {
          id: m['id'],
          visibility: 'direct',
          account: account(member),
          content: content(m).html,
          spoiler_text: '',
          created_at: m['sentAt'],
          in_reply_to_id: object(m['replyTo'])['id'] ?? null,
          in_reply_to_account_id: null,
        }
      : null,
  };
}
