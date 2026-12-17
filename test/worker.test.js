import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';
import { database, register } from './database.js';
import * as T from '../public/tree.js';

function countingDb(db) {
  let queries = 0;
  return {
    get queries() { return queries; },
    resetQueries() { queries = 0; },
    sqlite: db.sqlite,
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        bind(...values) { stmt.bind(...values); return this; },
        first() { queries++; return stmt.first(); },
        all() { queries++; return stmt.all(); },
        run() { queries++; return stmt.run(); },
      };
    },
    batch(statements) { queries++; return db.batch(statements); },
  };
}

function mockCache() {
  const store = new Map();
  let hits = 0, misses = 0, puts = 0;
  const keyOf = (k) => (typeof k === 'string' ? k : k.url);
  return {
    store,
    get stats() { return { hits, misses, puts }; },
    default: {
      async match(key) {
        const entry = store.get(keyOf(key));
        if (!entry) { misses++; return undefined; }
        hits++;
        return entry.clone();
      },
      async put(key, response) {
        puts++;
        store.set(keyOf(key), response.clone());
      },
    },
  };
}

async function setup() {
  const DB = countingDb(database());
  for (const id of ['alice', 'bob']) await register(DB, id);
  const env = { DB, MEDIA: { get: async (key) => ({ body: key, httpMetadata: { contentType: 'image/png' } }) } };
  return { DB, request: async (path, { user, method = 'GET', body, origin = 'https://tree.test', headers: extraHeaders = {}, ctx } = {}) => {
    const headers = { origin, 'content-type': 'application/json', ...extraHeaders };
    if (user) headers.cookie = `sid=${user}`;
    return worker.fetch(new Request(`https://tree.test/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  } };
}
const add = (id, data = {}) => ({ id, kind: 'person', base_rev: 0, data: { given: id, ...data } });

test('public viewing and registered-user editing need no membership', async () => {
  const { request } = await setup();
  assert.equal((await request('/tree')).status, 200);
  assert.equal((await request('/tree/changesets', { method: 'POST', body: { ops: [add('a')] } })).status, 401);
  const created = await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [add('a')] } });
  assert.equal(created.status, 201, await created.clone().text());
  assert.equal((await request('/tree/changesets', { user: 'bob', method: 'POST', body: { ops: [{ id: 'a', base_rev: 1, data: { given: 'Updated' } }] } })).status, 201);
  const snapshot = await (await request('/tree')).json();
  assert.equal(snapshot.entities[0].created_by, 'alice');
  assert.equal(snapshot.entities[0].data.given, 'Updated');
  assert.equal('members' in snapshot, false);
  for (const path of ['/tree/log', '/tree/changes', '/tree/comments']) assert.equal((await request(path)).status, 200);
  assert.equal((await request('/me', { user: 'bob' })).status, 200);
});

test('server rejects locked edits, stale writes, forged locks and cross-site requests', async () => {
  const { request } = await setup();
  assert.equal((await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [add('a', { locked: true })] } })).status, 201);
  const edit = { id: 'a', base_rev: 1, data: { given: 'Changed', locked: true } };
  assert.equal((await request('/tree/changesets', { user: 'bob', method: 'POST', body: { ops: [edit] } })).status, 403);
  assert.equal((await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [edit] } })).status, 201);
  assert.equal((await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [edit] } })).status, 409);
  assert.equal((await request('/tree/changesets', { user: 'alice', method: 'POST', origin: 'https://other.test', body: { ops: [add('b')] } })).status, 403);
  for (const body of [null, [], 'text']) {
    const response = await request('/tree/changesets', { user: 'alice', method: 'POST', body });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'Send a JSON object');
  }
});

test('family creation, deletion, membership, roles and invites have no endpoints', async () => {
  const { request } = await setup();
  for (const [method, path] of [['POST', '/trees'], ['DELETE', '/tree'], ['GET', '/tree/members'], ['POST', '/tree/invites'], ['POST', '/invites/accept'], ['PATCH', '/tree/members/bob']]) {
    const response = await request(path, { method, user: 'alice', body: method === 'GET' || method === 'DELETE' ? undefined : {} });
    assert.ok([404, 405].includes(response.status), `${method} ${path}: ${response.status}`);
  }
});

test('comment authors keep edit and delete controls without a tree owner', async () => {
  const { request } = await setup();
  const response = await request('/tree/comments', { user: 'alice', method: 'POST', body: { body: 'Hello' } });
  assert.equal(response.status, 201);
  const { comment } = await response.json();
  assert.equal((await request(`/tree/comments/${comment.id}`, { user: 'bob', method: 'DELETE' })).status, 403);
  assert.equal((await request(`/tree/comments/${comment.id}`, { user: 'alice', method: 'PATCH', body: { body: 'Updated' } })).status, 200);
  assert.equal((await request(`/tree/comments/${comment.id}`, { user: 'alice', method: 'DELETE' })).status, 200);
});

async function withMockCaches(fn) {
  const prev = globalThis.caches;
  const cache = mockCache();
  globalThis.caches = cache;
  try {
    return await fn(cache);
  } finally {
    if (prev === undefined) delete globalThis.caches;
    else globalThis.caches = prev;
  }
}

test('GET /api/tree uses seq-keyed edge cache, ETag 304, and omits deleted tombstones', async () => {
  await withMockCaches(async (cache) => {
    const { DB, request } = await setup();
    // Create two people and delete one, plus add a comment on the live person.
    assert.equal((await request('/tree/changesets', {
      user: 'alice', method: 'POST',
      body: { ops: [add('a', { notes: 'Bio of A' }), add('b', { notes: 'Bio of B' })] },
    })).status, 201);
    assert.equal((await request('/tree/changesets', {
      user: 'alice', method: 'POST',
      body: { ops: [{ id: 'b', kind: 'person', base_rev: 1, deleted: true }] },
    })).status, 201);
    assert.equal((await request('/tree/comments', {
      user: 'alice', method: 'POST',
      body: { target: 'a', body: 'Hello A' },
    })).status, 201);

    // 1. Cold edge cache miss: populates caches.default via ctx.waitUntil and returns live-only entities.
    const pending = [];
    const ctx = { waitUntil: (p) => pending.push(p) };
    DB.resetQueries();
    const miss = await request('/tree', { ctx });
    assert.equal(miss.status, 200);
    assert.equal(miss.headers.get('cache-control'), 'public, no-cache');
    const etag = miss.headers.get('etag');
    assert.equal(etag, '"human:3:default"');
    assert.equal(DB.queries, 3); // sharedTree + liveEntitiesRaw + commentCounts
    assert.equal(pending.length, 1);
    await Promise.all(pending);
    assert.equal(cache.stats.misses, 1);
    assert.equal(cache.stats.puts, 1);

    // Verify stored edge cache entry has immutable Cache-Control and seq-keyed URL.
    const [cacheKey, stored] = [...cache.store.entries()][0];
    assert.equal(cacheKey, 'https://tree.test/__cache/tree/human/3/default');
    assert.equal(stored.headers.get('cache-control'), 'public, max-age=31536000, immutable');

    const missBody = await miss.json();
    assert.equal(missBody.tree.seq, 3);
    assert.equal(missBody.entities.length, 1);
    assert.equal(missBody.entities[0].id, 'a');
    assert.equal(missBody.entities[0].data.notes, 'Bio of A');
    assert.deepEqual(missBody.comment_counts, { a: 1 });

    // 2. Warm edge cache hit: returns 200 with ETag + no-cache and executes only 1 D1 query (sharedTree).
    DB.resetQueries();
    const hit = await request('/tree', { ctx });
    assert.equal(hit.status, 200);
    assert.equal(hit.headers.get('etag'), etag);
    assert.equal(hit.headers.get('cache-control'), 'public, no-cache');
    assert.equal(DB.queries, 1);
    assert.equal(cache.stats.hits, 1);
    assert.deepEqual(await hit.json(), missBody);

    // 3. Matching If-None-Match (strong and weak): returns 304 with 0 body bytes and 1 D1 query.
    for (const inm of [etag, `W/${etag}`]) {
      DB.resetQueries();
      const notModified = await request('/tree', { headers: { 'if-none-match': inm }, ctx });
      assert.equal(notModified.status, 304);
      assert.equal(notModified.headers.get('etag'), etag);
      assert.equal(notModified.headers.get('cache-control'), 'public, no-cache');
      assert.equal((await notModified.arrayBuffer()).byteLength, 0);
      assert.equal(DB.queries, 1);
      assert.equal(cache.stats.hits, 1); // 304 short-circuits before cache.match
    }

    // 4. Mutation advances seq; old ETag misses and caches a new seq entry.
    assert.equal((await request('/tree/comments', {
      user: 'bob', method: 'POST',
      body: { target: 'a', body: 'Second comment' },
    })).status, 201);
    pending.length = 0;
    const afterEdit = await request('/tree', { headers: { 'if-none-match': etag }, ctx });
    assert.equal(afterEdit.status, 200);
    assert.equal(afterEdit.headers.get('etag'), '"human:4:default"');
    await Promise.all(pending);
    assert.ok(cache.store.has('https://tree.test/__cache/tree/human/4/default'));
    const updatedBody = await afterEdit.json();
    assert.deepEqual(updatedBody.comment_counts, { a: 2 });
  });
});

test('GET /api/tree?view=map omits comment_counts and person notes with separate edge cache key', async () => {
  await withMockCaches(async (cache) => {
    const { DB, request } = await setup();
    assert.equal((await request('/tree/changesets', {
      user: 'alice', method: 'POST',
      body: {
        ops: [
          add('a', { surname: 'Kato', birth: '1950', notes: 'Long biographical note' }),
          add('b', { surname: 'Kato', birth: '1980', notes: 'Another note' }),
          { id: 'r1', kind: 'parent', base_rev: 0, data: { parent: 'a', child: 'b', type: 'birth' } },
        ],
      },
    })).status, 201);
    assert.equal((await request('/tree/comments', {
      user: 'alice', method: 'POST',
      body: { target: 'a', body: 'Comment' },
    })).status, 201);

    const pending = [];
    const ctx = { waitUntil: (p) => pending.push(p) };
    DB.resetQueries();
    const mapRes = await request('/tree?view=map', { ctx });
    assert.equal(mapRes.status, 200);
    assert.equal(mapRes.headers.get('etag'), '"human:2:map"');
    assert.equal(mapRes.headers.get('cache-control'), 'public, no-cache');
    assert.equal(DB.queries, 2); // sharedTree + liveEntitiesRaw (no commentCounts query)
    await Promise.all(pending);
    assert.ok(cache.store.has('https://tree.test/__cache/tree/human/2/map'));

    const mapBody = await mapRes.json();
    assert.equal('comment_counts' in mapBody, false);
    assert.equal(mapBody.entities.length, 3);
    const personA = mapBody.entities.find((e) => e.id === 'a');
    assert.equal(personA.data.given, 'a');
    assert.equal(personA.data.surname, 'Kato');
    assert.equal(personA.data.birth, '1950');
    assert.equal('notes' in personA.data, false);
    const rel = mapBody.entities.find((e) => e.id === 'r1');
    assert.deepEqual(rel.data, { parent: 'a', child: 'b', type: 'birth' });

    // Edge cache hit for map view takes 1 D1 query.
    DB.resetQueries();
    const mapHit = await request('/tree?view=map', { ctx });
    assert.equal(mapHit.status, 200);
    assert.equal(DB.queries, 1);
    assert.deepEqual(await mapHit.json(), mapBody);

    // 304 for map view.
    DB.resetQueries();
    const map304 = await request('/tree?view=map', { headers: { 'if-none-match': '"human:2:map"' }, ctx });
    assert.equal(map304.status, 304);
    assert.equal(DB.queries, 1);
  });
});

test('undoing a deletion and restoring a replay frame succeed after loading a live-only snapshot', async () => {
  const { request } = await setup();
  // Step 1: add a, b, and parent link a -> b.
  assert.equal((await request('/tree/changesets', {
    user: 'alice', method: 'POST',
    body: {
      message: 'Add family',
      ops: [
        add('a'),
        add('b'),
        { id: 'e1', kind: 'parent', base_rev: 0, data: { parent: 'a', child: 'b', type: 'birth' } },
      ],
    },
  })).status, 201);

  // Step 2: delete b and its relationship.
  assert.equal((await request('/tree/changesets', {
    user: 'alice', method: 'POST',
    body: {
      message: 'Remove b',
      ops: [
        { id: 'b', kind: 'person', base_rev: 1, deleted: true },
        { id: 'e1', kind: 'parent', base_rev: 1, deleted: true },
      ],
    },
  })).status, 201);

  // Simulate fresh browser load of live-only /api/tree + /api/tree/log.
  const snap1 = await (await request('/tree')).json();
  assert.deepEqual(snap1.entities.map((e) => e.id), ['a']);
  const liveState1 = T.fromRows(snap1.tree.seq, snap1.entities);
  const { changesets: log1 } = await (await request('/tree/log')).json();
  const replayer1 = new T.Replayer(log1);

  // Undo step 2 (deletion) using merged state -> must return 201 Created, not 409 Conflict.
  const cs2 = replayer1.log[1];
  const undoOps = T.revertOps(
    T.mergeState(replayer1.at(replayer1.length), liveState1),
    replayer1.at(1),
    new Set(cs2.ops.map((o) => o.entity_id)),
  );
  const undoRes = await request('/tree/changesets', {
    user: 'alice', method: 'POST',
    body: { message: 'Undo remove b', ops: undoOps },
  });
  assert.equal(undoRes.status, 201, await undoRes.clone().text());

  // Delete b again (now rev 3 -> rev 4) and test restoreToFrame after another live-only reload.
  assert.equal((await request('/tree/changesets', {
    user: 'alice', method: 'POST',
    body: {
      message: 'Remove b again',
      ops: [
        { id: 'b', kind: 'person', base_rev: 3, deleted: true },
        { id: 'e1', kind: 'parent', base_rev: 3, deleted: true },
      ],
    },
  })).status, 201);

  const snap2 = await (await request('/tree')).json();
  assert.deepEqual(snap2.entities.map((e) => e.id), ['a']);
  const liveState2 = T.fromRows(snap2.tree.seq, snap2.entities);
  const { changesets: log2 } = await (await request('/tree/log')).json();
  const replayer2 = new T.Replayer(log2);

  const restoreOps = T.revertOps(
    T.mergeState(replayer2.at(replayer2.length), liveState2),
    replayer2.at(1),
  );
  const restoreRes = await request('/tree/changesets', {
    user: 'alice', method: 'POST',
    body: { message: 'Restore step 1', ops: restoreOps },
  });
  assert.equal(restoreRes.status, 201, await restoreRes.clone().text());

  const finalSnap = await (await request('/tree')).json();
  assert.deepEqual(finalSnap.entities.map((e) => e.id).sort(), ['a', 'b', 'e1']);
});
