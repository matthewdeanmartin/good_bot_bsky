import { UpstreamError } from '../bsky/client';
import { after, DISCOVER_FEED } from '../bsky/read';
import { createdAt, remoteId } from './conversation';
import { array, object, Refusal, packet, size } from './format';
import type { Row } from './format';
import { cursor, loadRef } from './refs';

export type Get = (
  path: string,
  params?: Record<string, string> | URLSearchParams,
  headers?: (h: Headers) => void,
) => Promise<unknown>;
export interface WindowArgs {
  since?: string | undefined;
  until?: string | undefined;
}
export function inWindow(value: unknown, w: WindowArgs) {
  if (!w.since && !w.until) return true;
  const time = createdAt(object(value)['created_at']);
  return (
    !!time &&
    (!w.since || Date.parse(time) >= Date.parse(w.since)) &&
    (!w.until || Date.parse(time) < Date.parse(w.until))
  );
}
export function windowScope(scope: string[], w: WindowArgs) {
  return w.since || w.until ? [...scope, w.since ?? '', w.until ?? ''] : scope;
}
export async function position(key: string, scope: string[], token?: string) {
  if (!token) return 0;
  const [id = '', signature = ''] = token.split('.');
  await cursor(key, scope, id, signature);
  return Number(id);
}
export interface Reader {
  get: Get;
  db: D1Database;
  owner: string;
  account: string;
  instance: string;
  via: string;
  reference: (kind: string, id: unknown) => Promise<string>;
  key: string;
  grant: string;
  now: number;
  prime: (wanted: [kind: string, id: unknown][]) => Promise<void>;
  /** Report where the time went. Off in production, where it is only noise. */
  debug: boolean;
}
/** Chosen by the owner, so read as far back as asked and never filtered by age. */
export const isSaved = (source: string) => source === 'bookmarks' || source === 'favourites';
export async function resolve(r: Reader, ref: string, kind: string) {
  const bound = await loadRef(r.db, r.owner, ref, kind);
  if (bound.account !== r.account || bound.instance !== r.instance)
    throw new Refusal('forbidden_by_policy');
  return bound.remote_id;
}
export async function feedPath(r: Reader, source: string) {
  if (source === 'home') return '/timelines/home';
  if (source === 'bookmarks') return '/bookmarks';
  if (source === 'favourites') return '/favourites';
  if (source === 'trending') return '/timelines/feed/' + DISCOVER_FEED;
  if (/^tag:[\p{L}\p{N}_]+$/u.test(source))
    return '/timelines/tag/' + encodeURIComponent(source.slice(4));
  const [, kind = '', ref = ''] =
    /^(quotes|account|list|feed):(r_[A-Za-z0-9_-]{16})$/.exec(source) ?? [];
  if (kind === 'quotes') return '/statuses/' + (await resolve(r, ref, 'status')) + '/quotes';
  if (kind === 'account') return '/accounts/' + (await resolve(r, ref, 'account')) + '/statuses';
  if (kind) return '/timelines/' + kind + '/' + (await resolve(r, ref, kind));
  if (/^(?:list|feed):./.test(source)) {
    const wanted = source.slice(0, 4);
    const list = array(await r.get('/lists'))
      .map(object)
      .find((v) => v['kind'] === wanted && v['title'] === source.slice(5));
    if (!list) throw new Refusal('not_found');
    return '/timelines/' + wanted + '/' + remoteId(list['id']);
  }
  throw new Refusal('invalid_arguments');
}
/** One feed page. Halve the size when the response is too large, and remember it. */
export async function feedPage(get: Get, path: string, params: Record<string, string>) {
  for (;;) {
    try {
      const data = await get(path, params);
      if (!Array.isArray(data)) throw new UpstreamError('bad_response');
      const rows = data.map(object);
      return { rows, next: after(rows.at(-1)) };
    } catch (error) {
      const limit = Number(params['limit']);
      if (!(error instanceof UpstreamError) || error.reason !== 'oversized' || limit <= 5)
        throw error;
      params['limit'] = String(Math.floor(limit / 2));
    }
  }
}
export async function batchPage<T>(
  r: Reader,
  scope: string[],
  entries: T[],
  start: number,
  render: (v: T) => Promise<Row | null>,
  coverage: Row,
  limit = 10,
) {
  const rows: Row[] = [];
  let next: string | undefined;
  for (const [i, entry] of entries.entries()) {
    if (i < start) continue;
    if (rows.length >= limit || i - start >= 12) {
      next = await cursor(r.key, scope, String(i));
      break;
    }
    const row = await render(entry);
    if (!row) continue;
    if (size(packet([...rows, row], true, '0'.repeat(84), undefined, coverage)) > 4096) {
      if (!rows.length) throw new Refusal('row_too_large');
      next = await cursor(r.key, scope, String(i));
      break;
    }
    rows.push(row);
  }
  return packet(rows, !!next, next, undefined, coverage);
}
