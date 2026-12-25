import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMessageBatch, createScheduledController } from 'cloudflare:test';
import worker from '../src/index';
import { encode } from 'gpt-tokenizer/encoding/o200k_base';
import { accountPage, shift } from '../src/mcp/shift';
import { secretary } from '../src/mcp/secretary';
import { size } from '../src/mcp/format';
import { baseFixture, scaleFixture } from './support/fixtures';
import corpus from './support/injection.json';
import { enroll, fakeRead } from './rows';
import { enqueueTick, poll } from '../src/cron/prep';
import { commitPage, loadCursor } from '../src/cron/pages';
import type { Job } from '../src/cron/pages';
import { id, project } from '../src/cron/triage';
import { rateWindow } from '../src/cron/budget';
import { MAX_BYTES } from '../src/bsky/client';
import type { Fetch } from '../src/bsky/client';
import type { Deps } from '../src/owner/routes';

const db = env.DB,
  start = 1900000000;
let now = start;
let requests: { url: URL; method: string }[] = [];
let respond: (url: URL) => Response;
const upstream: Fetch = (url, init) => {
  requests.push({
    url: new URL(url),
    method: init?.method ?? 'GET',
  });
  return Promise.resolve(respond(new URL(url)));
};
const deps: Deps = { now: () => now, fetch: upstream, read: fakeRead(upstream) };
const account = { id: '9', acct: 'alice.example.com', bot: false };
const status = {
  id: '41',
  account,
  visibility: 'public',
  content: '<p>Hello</p>',
  spoiler_text: 'Warning',
};
/** Newest first, resuming after `max_id`, the way `read` serves notifications. */
const newest = (u: URL, events: { id: string }[]) => {
  const max = Number(u.searchParams.get('max_id') ?? Infinity);
  return [...events]
    .sort((a, b) => Number(b.id) - Number(a.id))
    .filter((e) => Number(e.id) < max)
    .slice(0, Number(u.searchParams.get('limit')));
};
const mention = (n: number) => ({
  id: String(n),
  created_at: new Date((start - 90000 + n) * 1000).toISOString(),
  type: 'mention',
  account,
  status: { ...status, id: String(n), content: 'Post ' + String(n) },
});
async function seed(scale = false) {
  const fixture = scale ? scaleFixture() : baseFixture();
  const jobs: Job[] = [];
  for (const [i, a] of fixture.accounts.filter((a) => a.role === 'owned').entries()) {
    const host = a.origin + '.example';
    const row = await enroll(
      {
        owner: 'owner',
        instance: host,
        accountId: String(i + 1),
        handle: a.username.replace(/_/g, '-') + '.' + host,
        label: a.key,
        purpose: '',
      },
      now,
    );
    jobs.push({ owner: 'owner', account: row.id, tick: now });
  }
  return jobs;
}
const total = () => db.prepare('SELECT count(*) AS n FROM items').first<number>('n');
const jobsForTick = async () => {
  const result: Job[] = [];
  await enqueueTick(
    db,
    (jobs) => {
      result.push(...jobs);
      return Promise.resolve();
    },
    now,
  );
  return result;
};
beforeEach(async () => {
  await db.batch(
    ['shift_packets', 'owned_accounts', 'owner_control', 'poll_hosts', 'audit_log'].map((table) =>
      db.prepare('DELETE FROM ' + table),
    ),
  );
  now = start;
  requests = [];
  respond = () => Response.json([]);
});
describe('Secretary shifts', () => {
  it.each([0, 5, 160])('measures a 20-account shift containing %i events', async (n) => {
    const jobs = await seed(true);
    const add =
      db.prepare(`INSERT INTO items(owner,account,event_key,ref,bucket,kind,cw,snippet,body,received_at,rule_version)
      VALUES('owner',?,?,?,?,?,?,?,?,?,1)`);
    if (n)
      await db.batch(
        Array.from({ length: n }, (_, i) =>
          add.bind(
            jobs[i % 20]!.account,
            String(i),
            'i_' + String(i).padStart(16, '0'),
            i % 4 === 0 ? 'needs_you' : 'routine',
            i % 4 === 0 ? 'dm' : 'mention',
            'CW ' + String(i),
            'A public mention 🌷'.repeat(7),
            i % 4 === 0 ? 'private fixture' : 'A public mention',
            now + i,
          ),
        ),
      );
    const packet = await shift(db, 'owner', now);
    const data = packet.structuredContent;
    expect(data.accounts).toHaveLength(20);
    expect(size(packet)).toBeLessThanOrEqual(8192);
    expect(JSON.stringify(packet)).not.toContain('private fixture');
    expect(data.next_wake_hint).toBe(n === 0 ? 'next: 24h' : n === 5 ? 'next: 6h' : 'next: 2h');
    expect(!!data.continuation).toBe(n === 160);
    for (const row of data.items) {
      expect(row['cw']).toEqual({ untrusted: 'CW ' + String(Number(String(row['ref']).slice(2))) });
      expect(row['via']).toBeTruthy();
      if (row['kind'] === 'dm') expect(row).not.toHaveProperty('snippet');
    }
    const wire = JSON.stringify(packet).replaceAll(data.packet_id, 'p_0123456789abcdef');
    const tokens = encode(wire).length;
    let shiftWithDetails = tokens;
    for (const row of data.items.slice(0, n === 5 ? 1 : 3)) {
      const detail = await secretary(db, 'owner', now, 'item', { ref: row['ref'] });
      expect(size(detail)).toBeLessThanOrEqual(4096);
      shiftWithDetails += encode(JSON.stringify(detail)).length;
    }
    expect({ bytes: size(packet), tokens, shiftWithDetails }).toMatchSnapshot();
    expect(await shift(db, 'owner', now + 1)).toEqual(packet);
    const next = await shift(db, 'owner', now + 2, data.packet_id);
    expect(next.structuredContent.packet_id).not.toBe(data.packet_id);
    expect(await shift(db, 'owner', now + 3, data.packet_id)).toEqual(next);
    expect(
      await db.prepare('SELECT count(*) n FROM items WHERE acked_at IS NOT NULL').first('n'),
    ).toBe(data.items.length);
  });
  it('pages private Unicode detail, fences CWs, and records references in the audit', async () => {
    const [job] = await seed();
    const cursor = await loadCursor(db, job!, 'notifications');
    const body = 'private 🌻'.repeat(500);
    await commitPage(
      db,
      job!,
      'notifications',
      cursor!,
      [
        {
          ...mention(42),
          status: { ...status, visibility: 'direct', content: body, in_reply_to_id: '1' },
        },
      ],
      '1',
      now,
    );
    const packet = await shift(db, 'owner', now);
    const ref = String(packet.structuredContent.items[0]!['ref']);
    expect(JSON.stringify(packet)).not.toContain('private');
    let offset = 0,
      collected = '';
    do {
      const page = await secretary(db, 'owner', now, 'item', { ref, offset });
      expect(size(page)).toBeLessThanOrEqual(4096);
      expect(page.structuredContent).toMatchObject({
        ref,
        cw: { untrusted: 'Warning' },
        thread: { is_reply: true },
      });
      const detail = page.structuredContent as {
        body: { untrusted: string };
        next_offset?: number;
      };
      collected += detail.body.untrusted;
      offset = detail.next_offset ?? 0;
    } while (offset);
    expect(collected).toBe(body);
    await expect(secretary(db, 'foreign', now, 'item', { ref })).rejects.toThrow('not_found');
    await expect(secretary(db, 'owner', now, 'item', { ref, offset: 20000 })).rejects.toThrow(
      'invalid_arguments',
    );
    await expect(shift(db, 'foreign', now, packet.structuredContent.packet_id)).rejects.toThrow(
      'invalid_packet',
    );
    await secretary(db, 'owner', now, 'shift', { start: packet.structuredContent.packet_id });
    const audit = await db.prepare('SELECT * FROM audit_log').all();
    expect(JSON.stringify(audit.results)).toContain('item.read');
    expect(JSON.stringify(audit.results)).not.toContain('private');
  });
  it('pages account counts for a large backlog and leaves quiet accounts out', async () => {
    await seed();
    await db
      .prepare(
        `WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n<350)
      INSERT INTO owned_accounts(id,owner,instance,account_id,handle,label,capabilities,status,created_at,updated_at)
      SELECT 'extra-'||n,'owner','a.example',1000+n,'test'||n,'extra-long-label-for-account-'||n,'[]','active',0,0 FROM nums`,
      )
      .run();
    await db
      .prepare(
        `INSERT INTO cursors(owner,account,stream,backlog) SELECT owner,id,'notifications',1
      FROM owned_accounts WHERE id LIKE 'extra-%'`,
      )
      .run();
    let page = await shift(db, 'owner', now);
    expect(page.structuredContent.next_wake_hint).toBe('next: 1h');
    const labels: string[] = [];
    for (;;) {
      expect(size(page)).toBeLessThanOrEqual(8192);
      labels.push(...page.structuredContent.accounts.map((a) => String(a['via'])));
      const cursor = page.structuredContent.account_continuation;
      if (!cursor) break;
      expect(cursor.offset).toBe(labels.length);
      page = await accountPage(db, 'owner', now, cursor);
    }
    expect(new Set(labels).size).toBe(350);
    expect(labels).toHaveLength(350);
  });
  it('acknowledges only delivered reaction counts during concurrent resumes', async () => {
    const [job] = await seed();
    const add = async (id: number) => {
      const cursor = await loadCursor(db, job!, 'notifications');
      await commitPage(
        db,
        job!,
        'notifications',
        cursor!,
        [{ ...mention(id), type: 'favourite' }],
        '1',
        now,
      );
    };
    await add(1);
    await add(2);
    const [a, b] = await Promise.all([shift(db, 'owner', now), shift(db, 'owner', now)]);
    expect(a).toEqual(b);
    expect(a.structuredContent.items[0]).toMatchObject({ kind: 'favourite', count: 2 });
    await add(3);
    const next = await shift(db, 'owner', now, a.structuredContent.packet_id);
    expect(next.structuredContent.accounts).toContainEqual({
      via: 'a1',
      routine: 1,
      favourites: 1,
    });
    expect(await shift(db, 'owner', now, a.structuredContent.packet_id)).toEqual(next);
    await shift(db, 'owner', now, next.structuredContent.packet_id);
    await add(4);
    expect((await shift(db, 'owner', now)).structuredContent.items).toHaveLength(1);
  });
  it('trims whole public rows at the byte cap and opens follower details', async () => {
    const job = (await seed())[0]!;
    const cursor = await loadCursor(db, job, 'notifications');
    const events = Array.from({ length: 10 }, (_, i) => ({
      ...mention(i + 1),
      account: { id: String(i + 10) },
      status: { ...status, content: '花'.repeat(300), spoiler_text: '🌼'.repeat(120) },
    }));
    await commitPage(
      db,
      job,
      'notifications',
      cursor!,
      [...events, { id: '11', type: 'follow', account: { id: '35' } }],
      '1',
      now,
      20,
    );
    const all = new Set<string>();
    let packet = await shift(db, 'owner', now);
    expect(packet.structuredContent.items.length).toBeLessThan(10);
    expect(packet.structuredContent.continuation).toBeDefined();
    while (packet.structuredContent.items.length) {
      for (const row of packet.structuredContent.items) {
        const ref = String(row['ref']);
        expect(all.has(ref)).toBe(false);
        all.add(ref);
        expect(row['via']).toBe('a1');
        if (row['kind'] === 'follow') {
          const detail = await secretary(db, 'owner', now, 'item', { ref });
          expect(detail.structuredContent).toMatchObject({ body: null, review_reasons: [] });
        } else {
          expect(row['cw']).toEqual({ untrusted: '🌼'.repeat(120) });
          expect(row['snippet']).toEqual({ untrusted: '花'.repeat(140) });
        }
      }
      expect(size(packet)).toBeLessThanOrEqual(8192);
      packet = await shift(db, 'owner', now, packet.structuredContent.packet_id);
    }
    expect(all.size).toBe(11);
    const id = packet.structuredContent.packet_id;
    await expect(secretary(db, 'owner', now, 'shift', { ack: id, start: id })).rejects.toThrow(
      'invalid_arguments',
    );
    await expect(
      secretary(db, 'owner', now, 'shift', { account_continuation: { packet: id, offset: 0 } }),
    ).resolves.toHaveProperty('structuredContent.packet_id', id);
    await expect(accountPage(db, 'foreign', now, { packet: id, offset: 0 })).rejects.toThrow(
      'invalid_packet',
    );
    await expect(secretary(db, 'owner', now, 'item', { ref: 'invalid' })).rejects.toThrow(
      'invalid_arguments',
    );
    const expired = await shift(db, 'owner', now + 8 * 86400);
    expect(expired.structuredContent.packet_id).not.toBe(id);
    await expect(shift(db, 'owner', now + 8 * 86400, id)).rejects.toThrow('invalid_packet');
  });
  it('applies notification filters to the inbox and expires saved feed orders', async () => {
    const make = (filter_action: string) =>
      project(
        {
          id: '1',
          type: 'mention',
          account: { id: '7' },
          status: {
            id: '2',
            visibility: 'public',
            content: 'Can you help?',
            in_reply_to_account_id: '1',
            filtered: [{ filter: { title: 'Work', context: ['notifications'], filter_action } }],
          },
        },
        'notifications',
        '1',
        now,
        now,
      );
    expect(make('hide')).toMatchObject({
      bucket: 'noise',
      body: null,
      snippet: 'Hidden by a Bluesky setting',
    });
    expect(make('warn')).toMatchObject({
      bucket: 'needs_you',
      body: 'Can you help?',
      snippet: 'Hidden by a Bluesky setting: Work',
    });
    const [job] = await seed();
    for (const age of [10, 3600])
      await db
        .prepare(
          "INSERT INTO snapshots(owner,account,scope,created_at,entries,coverage) VALUES('owner',?,'s',?,'[]','{}')",
        )
        .bind(job!.account, now - age)
        .run();
    await jobsForTick();
    expect(await db.prepare('SELECT count(*) AS n FROM snapshots').first<number>('n')).toBe(1);
  });
  it('retains follower review reasons without fetching a link', () => {
    expect(
      project(
        {
          id: '1',
          type: 'follow',
          account: {
            id: '7',
            note: 'buy now BUY NOW <a href="https://one.example/">https://two.example/</a>',
          },
        },
        'notifications',
        '1',
        now,
        now,
      )?.review,
    ).toBe('repeated_solicitation,link_host_mismatch');
  });
});
describe('scheduled account prep', () => {
  it('delivers account-keyed jobs from the scheduled handler to the queue handler', async () => {
    const jobs = await seed();
    const messages: Job[] = [];
    // Without a login there is nothing to poll, and one such account must not stop the queue.
    await db.prepare('DELETE FROM bsky_sessions').run();
    const send = vi.spyOn(env.PREP_QUEUE, 'sendBatch').mockImplementation((batch) => {
      for (const entry of batch) messages.push(entry.body as Job);
      return Promise.resolve({
        metadata: { metrics: { backlogCount: messages.length, backlogBytes: 0 } },
      });
    });
    const network = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(Response.json([])));
    try {
      await worker.scheduled(createScheduledController({ scheduledTime: now * 1000 }), env);
      expect(messages).toHaveLength(jobs.length);
      const batch = createMessageBatch<Job>(
        'prep',
        messages.map((body, i) => ({ id: String(i), timestamp: new Date(), body, attempts: 1 })),
      );
      await worker.queue(batch, env);
      expect(network).not.toHaveBeenCalled();
    } finally {
      send.mockRestore();
      network.mockRestore();
    }
  });
  it('isolates 429 and unavailable hosts while polling the healthy accounts in the same 20-account tick', async () => {
    await seed(true);
    const jobs = await jobsForTick();
    expect(jobs).toHaveLength(20);
    expect(new Set(jobs.map((j) => j.account)).size).toBe(20);
    respond = (u) => {
      if (u.hostname === 'b.example')
        return new Response(null, { status: 429, headers: { 'Retry-After': '1800' } });
      if (u.hostname === 'c.example') throw new Error('offline');
      return Response.json(u.pathname.endsWith('/notifications') ? [mention(1)] : []);
    };
    for (const j of jobs) await poll(env, j, deps);
    expect(await total()).toBe(7);
    expect(requests.filter((r) => r.url.hostname === 'b.example')).toHaveLength(7);
    expect(requests.filter((r) => r.url.hostname === 'c.example')).toHaveLength(6);
    expect(
      (
        await db
          .prepare(
            'SELECT health,count(*) AS n FROM owned_accounts GROUP BY health ORDER BY health',
          )
          .all()
      ).results,
    ).toEqual([
      { health: 'notifications_network', n: 6 },
      { health: 'ok', n: 7 },
      { health: 'rate_limited', n: 7 },
    ]);
    expect(requests.every((r) => r.method === 'GET')).toBe(true);
    const count = requests.length;
    for (const j of jobs) await poll(env, j, deps);
    expect(requests).toHaveLength(count);
    now += 900;
    respond = () => Response.json([]);
    for (const j of await jobsForTick()) await poll(env, j, deps);
    expect(requests.filter((r) => r.url.hostname === 'b.example')).toHaveLength(7);
    expect(
      await db.prepare("SELECT count(*) AS n FROM owned_accounts WHERE health='ok'").first('n'),
    ).toBe(13);
  });
  it('recovers a failed second page and resumes the backlog without gaps or duplicate reactions', async () => {
    const [j] = await seed();
    const job = j!;
    // Simulate a stream that has grown to its maximum page size.
    await loadCursor(db, job, 'notifications');
    await db
      .prepare("UPDATE cursors SET page_size=40 WHERE account=? AND stream='notifications'")
      .bind(job.account)
      .run();
    const events = Array.from({ length: 131 }, (_, i) => ({
      ...mention(i + 1),
      type: i % 2 === 0 ? 'favourite' : 'reblog',
    }));
    respond = (u) => Response.json(u.pathname.endsWith('conversations') ? [] : newest(u, events));
    await db
      .prepare(
        "CREATE TRIGGER simulate_crash BEFORE UPDATE ON cursors WHEN OLD.pages=1 BEGIN SELECT RAISE(ABORT,'page crash'); END",
      )
      .run();
    try {
      await expect(poll(env, job, deps)).rejects.toThrow();
    } finally {
      await db.prepare('DROP TRIGGER simulate_crash').run();
    }
    const place = async () =>
      JSON.parse((await loadCursor(db, job, 'notifications'))!.position) as Record<string, unknown>;
    expect(await db.prepare('SELECT sum(count) AS n FROM items').first('n')).toBe(40);
    expect(await place()).toMatchObject({ next: '92' });
    await poll(env, job, deps);
    expect(await place()).toMatchObject({ next: '12' });
    // Something new arrives before the backlog is finished.
    events.push({ ...mention(500), type: 'favourite' });
    for (let i = 0; i < 2; i++) {
      now += 900;
      await poll(env, { ...job, tick: now }, deps);
    }
    expect(await place()).toEqual({ floor: Date.parse(mention(500).created_at) });
    expect(
      await db
        .prepare('SELECT kind,sum(count) AS n FROM items GROUP BY kind ORDER BY kind')
        .all()
        .then((r) => r.results),
    ).toEqual([
      { kind: 'favourite', n: 67 },
      { kind: 'reblog', n: 65 },
    ]);
    expect(await total()).toBe(5);
  });
  it('commits at most one competing page and keeps long addresses whole', async () => {
    const job = (await seed())[0]!;
    const state = (await loadCursor(db, job, 'notifications'))!;
    const batch = [
      { ...mention(1), id: 'at://did:plc:abc/app.bsky.feed.like/3k', type: 'favourite' },
    ];
    await Promise.all(
      [1, 2].map(() => commitPage(db, job, 'notifications', state, batch, '1', now)),
    );
    expect(await db.prepare('SELECT count FROM items').first('count')).toBe(1);
    expect(await loadCursor(db, job, 'notifications')).toMatchObject({
      position: JSON.stringify({ floor: Date.parse(mention(1).created_at) }),
      revision: 1,
    });
  });
  it('checks the pinned token identity daily and holds the account when it changes', async () => {
    const job = (await seed())[0]!;
    now += 86400;
    respond = (url) =>
      Response.json(
        url.pathname.endsWith('verify_credentials') ? { id: '1', acct: 'me.a.example' } : [],
      );
    await poll(env, { ...job, tick: now }, deps);
    expect(requests.map((r) => r.url.pathname)).toEqual([
      '/api/v1/accounts/verify_credentials',
      '/api/v1/notifications',
      '/api/v1/conversations',
    ]);
    now += 86400;
    respond = () => Response.json({ id: '2', acct: 'me.a.example' });
    await poll(env, { ...job, tick: now }, deps);
    expect(requests).toHaveLength(4);
    expect(
      await db
        .prepare('SELECT health FROM owned_accounts WHERE id=?')
        .bind(job.account)
        .first('health'),
    ).toBe('identity_changed');
  });

  it('retries oversized pages at the same place and keeps the smaller size', async () => {
    const job = (await seed())[0]!;
    const talks = Array.from({ length: 40 }, (_, i) => ({ ...mention(i + 1), last_status: null }));
    respond = (u) => {
      if (u.pathname.endsWith('notifications')) return Response.json([]);
      if (u.searchParams.get('limit') === '10') return new Response('x'.repeat(MAX_BYTES + 1));
      return Response.json(newest(u, talks));
    };
    await poll(env, job, deps);
    const asked = () =>
      requests
        .filter((r) => r.url.pathname.endsWith('conversations'))
        .map(({ url }) => [url.searchParams.get('max_id'), url.searchParams.get('limit')]);
    expect(asked()).toEqual([
      [null, '10'],
      [null, '5'],
    ]);
    expect(await db.prepare('SELECT used FROM poll_hosts').first('used')).toBe(3);
    expect(await db.prepare('SELECT outcome,detail FROM audit_log').first()).toEqual({
      outcome: 'ok',
      detail: 'resized:10:5:5',
    });
    now += 900;
    await poll(env, { ...job, tick: now }, deps);
    expect(asked().at(-1)).toEqual(['36', '5']);
    expect((await loadCursor(db, job, 'conversations'))?.grow_after).toBe(start + 86400);
  });
  it('grows full lightweight streams only and keeps its place when every size fails', async () => {
    const [job, other] = await seed();
    const events = Array.from({ length: 200 }, (_, i) => mention(i + 1));
    respond = (u) => Response.json(u.pathname.endsWith('notifications') ? newest(u, events) : []);
    await poll(env, job!, deps);
    const before = await loadCursor(db, job!, 'notifications');
    expect(before).toMatchObject({ page_size: 20, backlog: 1 });
    respond = (u) =>
      Response.json(
        u.pathname.endsWith('notifications')
          ? newest(u, events).map((e) => ({ ...e, padding: 'x'.repeat(50_000) }))
          : [],
      );
    await poll(env, other!, deps);
    expect((await loadCursor(db, other!, 'notifications'))?.page_size).toBe(10);
    now += 900;
    const count = requests.length;
    respond = () => new Response('x'.repeat(MAX_BYTES + 1));
    await poll(env, { ...job!, tick: now }, deps);
    expect(requests.slice(count).map(({ url }) => url.searchParams.get('limit'))).toEqual([
      '20',
      '10',
      '5',
      '2',
      '1',
    ]);
    expect((await loadCursor(db, job!, 'notifications'))?.position).toBe(before?.position);
  });
  it('reports a cursor that never advances and recovers', async () => {
    const job = (await seed())[0]!;
    const stuck = Array.from({ length: 10 }, (_, i) => ({ ...mention(i + 1), _next: 'same' }));
    respond = (u) => Response.json(u.pathname.endsWith('notifications') ? stuck : []);
    await poll(env, job, deps);
    const health = () =>
      db.prepare('SELECT health FROM owned_accounts WHERE id=?').bind(job.account).first('health');
    expect(await health()).toBe('notifications_invalid_cursor');
    now += 900;
    respond = () => Response.json([]);
    await poll(env, { ...job, tick: now }, deps);
    expect(await health()).toBe('ok');
  });
  it('deduplicates DMs and ages acknowledged text', async () => {
    const job = (await seed())[0]!;
    const dm = { ...status, visibility: 'direct', content: '<b>private DM</b>' };
    respond = (u) =>
      u.pathname.endsWith('notifications')
        ? Response.json([{ ...mention(1), status: dm }])
        : Response.json([{ ...mention(2), id: '77', last_status: dm }]);
    await poll(env, job, deps);
    expect(await total()).toBe(1);
    expect(await db.prepare('SELECT kind,bucket,body,cw FROM items').first()).toEqual({
      kind: 'dm',
      bucket: 'needs_you',
      body: 'private DM',
      cw: 'Warning',
    });
    now += 40 * 86400;
    await jobsForTick();
    expect(await db.prepare('SELECT body FROM items').first('body')).toBe('private DM');
    await db.prepare("UPDATE items SET acked_shift='s',acked_at=?").bind(now).run();
    now += 7 * 86400;
    await jobsForTick();
    expect(await db.prepare('SELECT sender_id,body,cw,snippet FROM items').first()).toEqual({
      sender_id: '9',
      body: null,
      cw: null,
      snippet: null,
    });
    now += 30 * 86400;
    await jobsForTick();
    expect(await total()).toBe(0);
    expect(requests.every((r) => r.url.hostname === 'a.example')).toBe(true);
  });
  it('applies rate reset, account authorization failures, shared budgets and pause', async () => {
    const [a, b] = await seed();
    const job = a!;
    respond = () =>
      Response.json([], {
        headers: {
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset': new Date((now + 3600) * 1000).toISOString(),
        },
      });
    await poll(env, job, deps);
    expect(requests).toHaveLength(1);
    expect(
      await db
        .prepare('SELECT retry_at FROM account_health WHERE account=?')
        .bind(job.account)
        .first('retry_at'),
    ).toBe(start + 3600);
    respond = () => new Response(null, { status: 401 });
    await poll(env, b!, deps);
    expect(requests).toHaveLength(2);
    expect(
      await db
        .prepare('SELECT health FROM owned_accounts WHERE id=?')
        .bind(b!.account)
        .first('health'),
    ).toBe('unauthorized');
    now += 3600;
    respond = () => Response.json([]);
    await db
      .prepare('UPDATE poll_hosts SET used=1000,window_end=?')
      .bind(now + 40)
      .run();
    await poll(env, { ...job, tick: now }, deps);
    expect(requests).toHaveLength(2);
    now += 41;
    await db.prepare("INSERT INTO owner_control VALUES('owner',1)").run();
    expect(await jobsForTick()).toEqual([]);
    await poll(env, { ...job, tick: now }, deps);
    expect(requests).toHaveLength(2);
    await db.prepare('DELETE FROM owner_control').run();
    await poll(env, { ...job, tick: now }, deps);
    expect(requests).toHaveLength(4);
    expect(rateWindow(new Headers({ 'X-RateLimit-Remaining': 'x' }), now)).toBeNull();
  });
  it('buckets corpus notifications as data, attributes quotes to Alice and never writes upstream', async () => {
    const job = (await seed())[0]!;
    const values = corpus.map((fixture, i) => ({
      ...mention(i + 1),
      account: { id: '9', acct: 'alice.example.com' },
      status: {
        ...status,
        content: fixture.text,
        quote: { quoted_status: { account: { id: '10', acct: 'bob' } } },
      },
    }));
    respond = (u) => Response.json(u.pathname.endsWith('notifications') ? newest(u, values) : []);
    await poll(env, job, deps);
    expect(await total()).toBe(values.length);
    let current = await shift(db, 'owner', now);
    const seen = new Set<string>();
    while (current.structuredContent.items.length) {
      const data = current.structuredContent;
      for (const row of data.items) {
        expect(row['sender']).toBe('9');
        expect(row['snippet']).toHaveProperty('untrusted');
        const ref = String(row['ref']);
        expect(seen.has(ref)).toBe(false);
        seen.add(ref);
        const detail = await secretary(db, 'owner', now, 'item', { ref });
        expect(detail.structuredContent).toMatchObject({
          ref,
          sender: '9',
        });
        expect(detail.structuredContent).toHaveProperty('body.untrusted');
        expect(JSON.parse(detail.content[0]!.text)).toEqual(detail.structuredContent);
      }
      current = await shift(db, 'owner', now, data.packet_id);
    }
    expect(seen.size).toBe(values.length);
    expect(
      await db
        .prepare(
          "SELECT count(*) AS n FROM items WHERE sender_id='9' AND bucket='hostile_candidate'",
        )
        .first('n'),
    ).toBe(values.length - 4); // The first two of each page: nothing before them was stored yet.
    expect(requests.map((r) => [r.method, r.url.pathname])).toEqual([
      ['GET', '/api/v1/notifications'],
      ['GET', '/api/v1/notifications'],
      ['GET', '/api/v1/conversations'],
    ]);
    expect(
      await db
        .prepare('SELECT count(*) AS n FROM audit_log WHERE detail LIKE ?')
        .bind('%collector%')
        .first('n'),
    ).toBe(0);
  });
  it('classifies replies, CCs, bots, repeat senders and duplicates deterministically', async () => {
    const job = (await seed())[0]!;
    const fixtures = [
      {
        ...mention(1),
        status: {
          ...status,
          content: 'Question?',
          in_reply_to_id: '88',
          in_reply_to_account_id: '1',
        },
      },
      { ...mention(2), account: { id: '12', bot: true } },
      { ...mention(3), account: { id: '13' }, status: { ...status, mentions: [1, 2, 3, 4, 5] } },
      { ...mention(4), type: 'follow_request', status: null },
      { ...mention(5), account: { id: '15' }, status: { ...status, content: 'duplicate' } },
      { ...mention(6), account: { id: '16' }, status: { ...status, content: 'duplicate' } },
    ];
    respond = (u) =>
      Response.json(u.pathname.endsWith('notifications') ? [...fixtures].reverse() : []);
    await poll(env, job, deps);
    expect(
      (
        await db.prepare('SELECT bucket FROM items ORDER BY event_key').all<{ bucket: string }>()
      ).results.map((v) => v.bucket),
    ).toEqual(['needs_you', 'noise', 'noise', 'needs_you', 'routine', 'noise']);
    expect(project({ id: '2', last_status: null }, 'conversations', '1', now, now)).toBeNull();
    expect(project({ id: '2', last_status: status }, 'conversations', '1', now, now)).toBeNull();
    expect(project({ type: 'unknown' }, 'notifications', '1', now, now)).toBeNull();
    expect(() => id(999)).toThrow('bad_response');
    expect(() =>
      project({ ...mention(1), status: { visibility: 'new' } }, 'notifications', '1', now, now),
    ).toThrow('bad_response');
  });
});

it('screens new interactions in background, ignores backfill and counts high volume across pages without issuing a ticket', async () => {
  const job = (await seed())[0]!;
  await db.prepare('UPDATE owned_accounts SET discovery=1 WHERE id=?').bind(job.account).run();
  const date = new Date(now * 1000).toISOString();
  respond = (u) => {
    if (u.pathname.endsWith('/notifications'))
      return Response.json([
        { ...mention(12), created_at: date },
        { ...mention(11), created_at: '2023-04-24' },
        { ...mention(10), created_at: null },
      ]);
    if (u.pathname.endsWith('/relationships'))
      return Response.json([
        {
          id: '9',
          following: false,
          requested: false,
          muting: false,
          blocking: false,
          blocked_by: false,
          followed_by: true,
        },
      ]);
    if (u.pathname.endsWith('/accounts/9'))
      return Response.json({ ...account, created_at: '2014-01-01' });
    if (u.pathname.endsWith('/statuses'))
      return Response.json(
        Array.from({ length: 10 }, (_, i) => ({
          ...status,
          id: String(Number(u.searchParams.get('max_id') ?? 100) - i - 1),
          created_at: date,
        })),
      );
    return Response.json([]);
  };
  await poll(env, job, deps);
  const row = await db
    .prepare('SELECT touches,screening,ticket,metrics FROM follow_candidates WHERE account=?')
    .bind(job.account)
    .first();
  expect(row).toMatchObject({ touches: 1, screening: 'high_volume', ticket: null });
  expect(row?.['metrics']).not.toContain('Hello');
  expect(requests.filter((r) => r.url.pathname.endsWith('/statuses'))).toHaveLength(6);
});
