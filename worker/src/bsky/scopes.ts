/**
 * Every method good_bot may call on Bluesky, and nothing else. Bluesky checks
 * each call against these scopes, so a stolen reader token still cannot post,
 * like, follow or send a message. `transition:generic` would allow all of
 * that, so it is never requested and a token holding it is refused.
 */
export const APPVIEW = 'did:web:api.bsky.app#bsky_appview';
export const CHAT = 'did:web:api.bsky.chat#bsky_chat';

const READER = [
  'app.bsky.actor.getPreferences',
  'app.bsky.actor.getProfile',
  'app.bsky.actor.getProfiles',
  'app.bsky.actor.searchActors',
  'app.bsky.bookmark.getBookmarks',
  'app.bsky.feed.getActorLikes',
  'app.bsky.feed.getAuthorFeed',
  'app.bsky.feed.getFeed',
  'app.bsky.feed.getFeedGenerators',
  // Bluesky checks this one as well whenever getFeed is called.
  'app.bsky.feed.getFeedSkeleton',
  'app.bsky.feed.getListFeed',
  'app.bsky.feed.getPosts',
  'app.bsky.feed.getPostThread',
  'app.bsky.feed.getQuotes',
  'app.bsky.feed.getTimeline',
  'app.bsky.feed.searchPosts',
  'app.bsky.graph.getList',
  'app.bsky.graph.getLists',
  'app.bsky.notification.listNotifications',
  'app.bsky.unspecced.getTrends',
  'chat.bsky.convo.listConvos',
] as const;
const COURIER = [
  'app.bsky.actor.getProfile',
  'app.bsky.actor.getProfiles',
  'app.bsky.graph.getFollows',
  'chat.bsky.convo.getConvoForMembers',
  'chat.bsky.convo.getMessages',
  'chat.bsky.convo.listConvos',
  'chat.bsky.convo.sendMessage',
] as const;
const MODERATION = [
  'app.bsky.actor.getPreferences',
  'app.bsky.feed.searchPosts',
  'app.bsky.graph.muteActor',
  'app.bsky.graph.unmuteActor',
] as const;

export const methods = {
  // Proves who is signing in. The token is discarded straight afterwards.
  identity: [],
  reader: READER,
  courier: COURIER,
  moderator: [...COURIER, ...MODERATION],
} as const;
export type Grant = keyof typeof methods;

const serviceOf = (method: string) => (method.startsWith('chat.') ? CHAT : APPVIEW);
/** The spelling Bluesky itself produces, so scopes survive a round trip. */
const token = (method: string) =>
  'rpc:' + method + '?aud=' + serviceOf(method).replaceAll('#', '%23');
export const scopeFor = (grant: Grant) =>
  ['atproto', ...[...methods[grant]].sort().map(token)].join(' ');
/** Client metadata must declare every scope any login may ask for. */
export const everyScope = () =>
  [...new Set((Object.keys(methods) as Grant[]).flatMap((g) => scopeFor(g).split(' ')))].join(' ');

/** Reads `rpc:method?aud=x` and `rpc?lxm=a&lxm=b&aud=x`. Anything else is kept whole. */
function atoms(scope: string): string[] {
  const match = /^rpc(?::([^?]+))?\?(.+)$/.exec(scope);
  if (!match) return [scope];
  const params = new URLSearchParams(match[2]);
  const named = match[1] ? [decodeURIComponent(match[1])] : params.getAll('lxm');
  return named.map((m) => m + ' ' + params.getAll('aud').join(' '));
}
/**
 * Compare what was granted with what was asked. The person can untick scopes
 * on the consent screen, and Bluesky silently drops scopes it does not know,
 * so only the token response counts.
 */
export function checkGrant(granted: string, grant: Grant) {
  const want = new Set(scopeFor(grant).split(' ').flatMap(atoms));
  const have = new Set(granted.split(' ').filter(Boolean).flatMap(atoms));
  if ([...have].some((s) => !want.has(s))) return 'excess_scopes';
  if ([...want].some((s) => !have.has(s))) return 'missing_scopes';
  return null;
}
export { serviceOf };
