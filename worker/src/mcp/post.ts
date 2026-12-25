import { MAX_BYTES } from '../bsky/client';
import { handleShape } from './conversation';
import { object, visible } from './format';
import type { Row } from './format';

/** Rebuilt from checked parts, so a post can never choose where its link goes. */
export function permalink(s: Row) {
  const id = /^at:\/\/did:[a-z]+:[A-Za-z0-9.:-]+\/app\.bsky\.feed\.post\/([A-Za-z0-9._~:-]+)$/.exec(
    String(s['id']),
  );
  const acct = object(s['account'])['acct'];
  if (s['visibility'] !== 'public' || s['reblog'] || !id?.[1] || typeof acct !== 'string')
    return {};
  if (acct.length > 253 || !handleShape.test(acct) || acct.startsWith('@')) return {};
  return { permalink: 'https://bsky.app/profile/' + acct + '/post/' + id[1] };
}

const preview = 600;
export function body(s: Row, part: 'post' | 'rest' | 'full' = 'post') {
  const text = visible(s['content'], MAX_BYTES, MAX_BYTES);
  const chars = Array.from(text);
  const more = part === 'post' && chars.length > preview;
  const value =
    part === 'rest'
      ? chars.slice(preview).join('')
      : more
        ? chars.slice(0, preview).join('')
        : text;
  return {
    text: { untrusted: value },
    ...(more ? { more_text: true, characters: chars.length } : {}),
  };
}
