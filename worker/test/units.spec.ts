import { describe, expect, it } from 'vitest';
import { importMasterKey, open, seal, VaultError } from '../src/crypto/vault';
import { call, publicOrigin, UpstreamError } from '../src/bsky/client';
import { checkGrant, everyScope, methods, scopeFor } from '../src/bsky/scopes';
import type { Grant } from '../src/bsky/scopes';
import { parseOwnerHandles } from '../src/owner/config';
import { fromB64, toB64u } from '../src/util/b64';
import { bool, listOf, parseBody, text } from '../src/util/validate';

const KEY = toB64u(new Uint8Array(32).fill(7));

describe('vault', () => {
  it('round-trips and binds the envelope to its associated data', async () => {
    const key = await importMasterKey(KEY);
    const sealed = await seal(key, 'owner|acct_1|token', 'tok_secret');
    expect(sealed).not.toContain('tok_secret');
    expect(await open(key, 'owner|acct_1|token', sealed)).toBe('tok_secret');
    await expect(open(key, 'owner|acct_2|token', sealed)).rejects.toThrow(VaultError);
  });

  it('produces a fresh envelope every time', async () => {
    const key = await importMasterKey(KEY);
    expect(await seal(key, 'a', 'x')).not.toBe(await seal(key, 'a', 'x'));
  });

  it('refuses another master key, tampering and junk', async () => {
    const key = await importMasterKey(KEY);
    const other = await importMasterKey(toB64u(new Uint8Array(32).fill(9)));
    const sealed = await seal(key, 'a', 'x');
    await expect(open(other, 'a', sealed)).rejects.toThrow('does not open');
    const env = JSON.parse(sealed) as Record<string, string>;
    await expect(
      open(key, 'a', JSON.stringify({ ...env, ct: toB64u(new Uint8Array(20)) })),
    ).rejects.toThrow(VaultError);
    await expect(open(key, 'a', 'not json')).rejects.toThrow('not JSON');
    await expect(open(key, 'a', JSON.stringify({ v: 2 }))).rejects.toThrow('unsupported');
  });

  it('requires a 32-byte base64 master key', async () => {
    await expect(importMasterKey(toB64u(new Uint8Array(16)))).rejects.toThrow('32 bytes');
    await expect(importMasterKey('***')).rejects.toThrow('base64');
  });

  it('accepts standard base64 with padding', () => {
    expect([...fromB64('AAEC/w==')]).toEqual([0, 1, 2, 255]);
  });
});

describe('publicOrigin', () => {
  it('accepts public HTTPS origins and drops the path', () => {
    expect(publicOrigin('https://pds.example.com/x')).toBe('https://pds.example.com');
  });
  it.each([
    'http://pds.example.com',
    'https://user@pds.example.com',
    'https://pds.example.com:8443',
    'https://127.0.0.1',
    'https://10.0.0.1',
    'https://[::1]',
    'https://2130706433',
    'https://localhost',
    'https://intranet',
    'https://router.local',
    'https://metadata.internal',
    'nonsense',
    '',
    42,
  ])('rejects %s', (input) => {
    expect(() => publicOrigin(input)).toThrow('bad_response');
  });
});

describe('scopes', () => {
  const grants = Object.keys(methods) as Grant[];
  it('never asks for the power to post, or for any repository write', () => {
    for (const scope of everyScope().split(' '))
      expect(scope).toMatch(
        /^(?:atproto|rpc:(?:app|chat)\.bsky\.[A-Za-z.]+\?aud=did:web:api\.bsky\.(?:app%23bsky_appview|chat%23bsky_chat))$/,
      );
    // Readers only ever get or search. Sending belongs to the courier.
    for (const m of methods.reader) expect(m).toMatch(/\.(?:get|list|search)[A-Z]/);
    expect(scopeFor('identity')).toBe('atproto');
  });
  it('accepts exactly what was asked, however the server spells it', () => {
    for (const grant of grants) expect(checkGrant(scopeFor(grant), grant)).toBeNull();
    const chat = methods.courier.filter((m) => m.startsWith('chat.'));
    const app = methods.courier.filter((m) => !m.startsWith('chat.'));
    const pack = (list: string[], aud: string) =>
      'rpc?' + list.map((m) => 'lxm=' + m).join('&') + '&aud=' + aud;
    expect(
      checkGrant(
        [
          'atproto',
          pack(app, 'did:web:api.bsky.app%23bsky_appview'),
          pack(chat, 'did:web:api.bsky.chat%23bsky_chat'),
        ].join(' '),
        'courier',
      ),
    ).toBeNull();
  });
  it.each([
    'transition:generic',
    'transition:chat.bsky',
    'repo:app.bsky.feed.post?action=create',
    'repo:*',
    'rpc:*?aud=did:web:api.bsky.app%23bsky_appview',
    'rpc:app.bsky.feed.getTimeline?aud=*',
    'rpc:chat.bsky.convo.sendMessage?aud=did:web:api.bsky.chat%23bsky_chat',
  ])('refuses a reader token that also holds %s', (extra) => {
    expect(checkGrant(scopeFor('reader') + ' ' + extra, 'reader')).toBe('excess_scopes');
  });
  it('notices a scope the owner unticked or the server dropped', () => {
    const [, ...rest] = scopeFor('reader').split(' ');
    expect(checkGrant('atproto ' + rest.slice(1).join(' '), 'reader')).toBe('missing_scopes');
    expect(checkGrant('', 'identity')).toBe('missing_scopes');
  });
});

describe('owner handles', () => {
  it('parses OWNER_ACTORS leniently and drops junk', () => {
    expect([
      ...parseOwnerHandles(' @Me.BSKY.social, alt.example.com\njunk  me@old.example http://x '),
    ]).toEqual(['me.bsky.social', 'alt.example.com']);
    expect(parseOwnerHandles(undefined).size).toBe(0);
  });
});

describe('upstream client', () => {
  it('rejects a body that is not JSON, and passes on an empty one', async () => {
    const answer = (body: string | null) => () => Promise.resolve(new Response(body));
    await expect(call(answer('<html>'), 'https://x.example')).rejects.toThrow('bad_response');
    await expect(call(answer(null), 'https://x.example')).resolves.toBeNull();
    await expect(call(answer(''), 'https://x.example')).resolves.toBeNull();
  });

  it('decodes split UTF-8 characters in a response exactly at the byte limit', async () => {
    const account = { id: '1', username: 'é', acct: 'a' };
    const bytes = new TextEncoder().encode(JSON.stringify(account));
    const split = bytes.indexOf(0xc3) + 1;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, split));
        controller.enqueue(bytes.slice(split));
        controller.enqueue(new Uint8Array(1024 * 1024 - bytes.length).fill(32));
        controller.close();
      },
    });
    const fetch = () => Promise.resolve(new Response(body));
    await expect(call(fetch, 'https://x.example')).resolves.toMatchObject(account);
  });

  it('cancels an oversized body even when the reported length is small', async () => {
    let cancelled = false;
    let chunksSent = 0;
    const chunk = new TextEncoder().encode('é'.repeat(65_536));
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
        if (++chunksSent === 12) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetch = () => Promise.resolve(new Response(body, { headers: { 'Content-Length': '1' } }));
    await expect(call(fetch, 'https://x.example')).rejects.toEqual(
      new UpstreamError('bad_response', undefined, 'oversized'),
    );
    expect(cancelled).toBe(true);
  });

  it('maps body read failures and missing bodies to fixed errors', async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('upstream detail'));
      },
    });
    await expect(
      call(() => Promise.resolve(new Response(body)), 'https://x.example'),
    ).rejects.toEqual(new UpstreamError('unavailable', undefined, 'body_read'));
  });

  it('treats network errors and redirects as unavailable', async () => {
    await expect(call(() => Promise.reject(new Error('dns')), 'https://x.example')).rejects.toThrow(
      'unavailable',
    );
    const redirect = () =>
      Promise.resolve(
        new Response(null, { status: 302, headers: { Location: 'https://evil.example' } }),
      );
    await expect(call(redirect, 'https://x.example')).rejects.toThrow('unavailable');
  });
});

describe('parseBody', () => {
  const spec = {
    name: { field: text(1, 5), required: true },
    on: { field: bool, required: false },
  };

  it('validates known fields only', () => {
    expect(parseBody(spec, { name: 'ab', on: true })).toEqual({
      ok: true,
      value: { name: 'ab', on: true },
    });
    expect(parseBody(spec, { name: 'toolong' })).toEqual({
      ok: false,
      error: 'invalid_field:name',
    });
    expect(parseBody(spec, { name: 'a', extra: 1 })).toEqual({
      ok: false,
      error: 'unknown_field:extra',
    });
    expect(parseBody(spec, null)).toEqual({ ok: false, error: 'body_not_object' });
  });

  it('enforces list bounds and uniqueness', () => {
    const isStr = (v: unknown): v is string => typeof v === 'string';
    expect(listOf(isStr, 2)(['a', 'b'])).toEqual({ ok: true, value: ['a', 'b'] });
    expect(listOf(isStr, 2)(['a', 'b', 'c'])).toEqual({ ok: false });
    expect(listOf(isStr, 2)('a')).toEqual({ ok: false });
  });
});
