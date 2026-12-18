import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import worker from '../worker.js';
import * as S from '../store.js';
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

function instrumentDb(db, { onQuery } = {}) {
  let inFlight = 0;
  let waves = 0;
  let queries = 0;
  async function track(sql, fn) {
    if (inFlight === 0) waves++;
    inFlight++;
    queries++;
    try {
      await Promise.resolve();
      if (onQuery) await onQuery(sql);
      return await fn();
    } finally {
      inFlight--;
    }
  }
  return {
    sqlite: db.sqlite,
    reset() { waves = 0; queries = 0; },
    stats() { return { waves, queries }; },
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        _raw: stmt,
        bind(...values) { stmt.bind(...values); return this; },
        first() { return track(sql, () => stmt.first()); },
        all() { return track(sql, () => stmt.all()); },
        run() { return track(sql, () => stmt.run()); },
      };
    },
    batch(statements) {
      return track('BATCH', () => db.batch(statements.map((s) => s._raw || s)));
    },
  };
}

async function setup({ db = countingDb(database()), media } = {}) {
  const DB = db;
  for (const id of ['alice', 'bob']) await register(DB, id);
  const objects = new Map();
  const sent = [];
  const MEDIA = media || {
    async put(key, body, options = {}) {
      objects.set(key, { body: new Uint8Array(body), httpMetadata: options.httpMetadata || {}, httpEtag: `"${key}"` });
    },
    async get(key) {
      return objects.get(key) || null;
    },
  };
  const env = {
    DB,
    MEDIA,
    EMAIL: { send: async (msg) => { sent.push(msg); } },
    MAIL_FROM: 'ancestree@tree.test',
    TURNSTILE_SECRET: 'test-secret',
  };
  return {
    DB,
    MEDIA,
    sent,
    env,
    request: async (path, { user, method = 'GET', body, origin = 'https://tree.test', contentType = 'application/json', rawBody, headers: extraHeaders = {}, ctx } = {}) => {
      const headers = { origin, ...extraHeaders };
      if (contentType && !('content-type' in headers)) headers['content-type'] = contentType;
      if (user) headers.cookie = `sid=${user}`;
      const payload = rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body);
      return worker.fetch(new Request(`https://tree.test/api${path}`, { method, headers, body: payload }), env, ctx);
    },
  };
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
  for (const path of ['/tree/comment-counts', '/tree/log', '/tree/changes', '/tree/comments']) assert.equal((await request(path)).status, 200);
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

function trackQueries(DB) {
  let count = 0;
  const prepare = DB.prepare.bind(DB);
  DB.prepare = (sql) => {
    count += 1;
    return prepare(sql);
  };
  return { count: () => count, reset: () => { count = 0; } };
}

test('idle changes and log requests short-circuit using loaded tree seq', async () => {
  const { DB, request } = await setup();
  const queries = trackQueries(DB);

  // Empty tree (seq === 0, comment_seq === 0): all cursors short-circuit to 1 D1 query (S.sharedTree).
  for (const [path, expectedNext] of [
    ['/tree/changes', 0],
    ['/tree/changes?since=0', 0],
    ['/tree/changes?since=-5', 0],
    ['/tree/changes?since=abc', 0],
    ['/tree/changes?since=7', 7],
  ]) {
    queries.reset();
    const res = await request(path);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { changesets: [], comments: [], next: expectedNext, next_comment: expectedNext, more: false });
    assert.equal(queries.count(), 1, `expected 1 query for idle ${path}`);
  }

  for (const path of ['/tree/log', '/tree/log?after=0', '/tree/log?after=-5', '/tree/log?after=abc', '/tree/log?after=7']) {
    queries.reset();
    const res = await request(path);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { changesets: [], more: false });
    assert.equal(queries.count(), 1, `expected 1 query for idle ${path}`);
  }

  // Advance tree.seq to 1 via one changeset and tree.comment_seq to 1 via one comment.
  assert.equal((await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [add('a')] } })).status, 201);
  assert.equal((await request('/tree/comments', { user: 'alice', method: 'POST', body: { body: 'Hello' } })).status, 201);

  // Non-idle requests still query D1 and return expected data.
  queries.reset();
  const nonIdleChanges = await request('/tree/changes?since=0');
  assert.equal(nonIdleChanges.status, 200);
  const nonIdleChangesBody = await nonIdleChanges.json();
  assert.equal(nonIdleChangesBody.changesets.length, 1);
  assert.equal(nonIdleChangesBody.comments.length, 1);
  assert.equal(nonIdleChangesBody.next, 1);
  assert.equal(nonIdleChangesBody.next_comment, 1);
  assert.equal(nonIdleChangesBody.more, false);
  assert.ok(queries.count() > 1, 'non-idle /tree/changes should query D1');

  queries.reset();
  const nonIdleLog = await request('/tree/log?after=0');
  assert.equal(nonIdleLog.status, 200);
  assert.equal(nonIdleLog.headers.get('cache-control'), 'no-store');
  const nonIdleLogBody = await nonIdleLog.json();
  assert.equal(nonIdleLogBody.changesets.length, 1);
  assert.equal(nonIdleLogBody.more, false);
  assert.ok(queries.count() > 1, 'non-idle /tree/log should query D1');

  // Idle requests at since >= c.tree.seq and comment_since >= c.tree.comment_seq execute only 1 D1 query.
  for (const [since, expectedNext] of [[1, 1], [10, 10]]) {
    queries.reset();
    const res = await request(`/tree/changes?since=${since}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { changesets: [], comments: [], next: expectedNext, next_comment: expectedNext, more: false });
    assert.equal(queries.count(), 1, `expected 1 query for idle /tree/changes?since=${since}`);
  }

  for (const cursor of [1, 10]) {
    queries.reset();
    const res = await request(`/tree/log?after=${cursor}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { changesets: [], more: false });
    assert.equal(queries.count(), 1, `expected 1 query for idle /tree/log?after=${cursor}`);
  }
});

test('100 idle polls execute 100 D1 queries for changes and log', async () => {
  const { DB, request } = await setup();
  assert.equal((await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [add('a')] } })).status, 201);
  assert.equal((await request('/tree/comments', { user: 'alice', method: 'POST', body: { body: 'Hello' } })).status, 201);
  const { tree } = await (await request('/tree')).json();
  const { tree: commentTree } = await (await request('/tree/comment-counts')).json();
  const queries = trackQueries(DB);

  queries.reset();
  for (let i = 0; i < 100; i++) {
    const res = await request(`/tree/changes?since=${tree.seq}&comment_since=${commentTree.comment_seq}`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { changesets: [], comments: [], next: tree.seq, next_comment: commentTree.comment_seq, more: false });
  }
  assert.equal(queries.count(), 100);

  queries.reset();
  for (let i = 0; i < 100; i++) {
    const res = await request(`/tree/log?after=${tree.seq}`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { changesets: [], more: false });
  }
  assert.equal(queries.count(), 100);
});

test('commit retries with fresh treeSeq when a concurrent write lands during attempt zero', async () => {
  const base = database();
  let injected = false;
  let treeSeqReads = 0;
  const DB = instrumentDb(base, {
    async onQuery(sql) {
      if (sql.includes('SELECT seq FROM tree WHERE id = ?')) treeSeqReads++;
      if (!injected && sql === 'BATCH') {
        injected = true;
        await S.writeChangeset(
          base, 'human', 0, 'bob', 'Concurrent',
          [{ entity_id: 'other', kind: 'person', rev: 1, data: { given: 'Bob' }, deleted: 0, created_by: 'bob' }],
          1,
        );
      }
    },
  });
  const { request } = await setup({ db: DB });
  const response = await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [add('a')] } });
  assert.equal(response.status, 201, await response.clone().text());
  const { changeset } = await response.json();
  assert.equal(changeset.seq, 2);
  assert.equal(treeSeqReads, 1);
});

test('status precedence preserves 401 before 503, 404, and 403', async () => {
  const base = database();
  const DB = instrumentDb(base);
  const { request } = await setup({ db: DB });

  const created = await request('/tree/comments', { user: 'alice', method: 'POST', body: { body: 'Hi' } });
  const { comment } = await created.json();

  // Missing sid cookie short-circuits with 401 and zero D1 queries.
  DB.reset();
  assert.equal((await request('/tree/changesets', { method: 'POST', body: { ops: [add('a')] } })).status, 401);
  assert.equal(DB.stats().queries, 0);
  DB.reset();
  assert.equal((await request(`/tree/comments/${comment.id}`, { method: 'PATCH', body: { body: 'No' } })).status, 401);
  assert.equal(DB.stats().queries, 0);
  DB.reset();
  assert.equal((await request('/tree/comments/missing', { method: 'DELETE' })).status, 401);
  assert.equal(DB.stats().queries, 0);

  // Invalid sid cookie returns 401 before 404 or 403 on comment mutations.
  assert.equal((await request('/tree/comments/missing', { user: 'invalid', method: 'PATCH', body: { body: 'No' } })).status, 401);
  assert.equal((await request(`/tree/comments/${comment.id}`, { user: 'invalid', method: 'DELETE' })).status, 401);

  // Valid sid cookie returns 404 for missing/deleted comments and 403 for another user's comment.
  assert.equal((await request('/tree/comments/missing', { user: 'alice', method: 'PATCH', body: { body: 'No' } })).status, 404);
  assert.equal((await request(`/tree/comments/${comment.id}`, { user: 'bob', method: 'PATCH', body: { body: 'No' } })).status, 403);
  assert.equal((await request(`/tree/comments/${comment.id}`, { user: 'alice', method: 'DELETE' })).status, 200);
  assert.equal((await request(`/tree/comments/${comment.id}`, { user: 'alice', method: 'PATCH', body: { body: 'No' } })).status, 404);
  assert.equal((await request(`/tree/comments/${comment.id}`, { user: 'alice', method: 'DELETE' })).status, 404);

  // Unmigrated database without the shared tree row returns 401 before 503 for unauthenticated callers.
  const unmigratedBase = database();
  unmigratedBase.sqlite.exec("DELETE FROM tree WHERE id = 'human'");
  const unmigratedDb = instrumentDb(unmigratedBase);
  const { request: reqUnmigrated } = await setup({ db: unmigratedDb });
  assert.equal((await reqUnmigrated('/tree')).status, 503);
  assert.equal((await reqUnmigrated('/tree/changesets', { method: 'POST', body: { ops: [add('a')] } })).status, 401);
  assert.equal((await reqUnmigrated('/tree/changesets', { user: 'invalid', method: 'POST', body: { ops: [add('a')] } })).status, 401);
  assert.equal((await reqUnmigrated('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [add('a')] } })).status, 503);
});

test('endpoints stay within sequential D1 round-trip wave budgets', async () => {
  const base = database();
  const DB = instrumentDb(base);
  const objects = new Map();
  const media = {
    put: async (key, body) => objects.set(key, body),
    get: async (key) => (objects.has(key) ? { body: objects.get(key), httpMetadata: { contentType: 'image/png' }, httpEtag: '"e"' } : null),
  };
  const { request } = await setup({ db: DB, media });
  await S.putMedia(base, media, 'human', {
    id: 'photo1', entity_id: null, content_type: 'image/png', bytes: 4, uploaded_by: 'alice', created_at: 0,
  }, 'body');

  async function measure(fn) {
    DB.reset();
    const res = await fn();
    return { res, ...DB.stats() };
  }

  const commitRun = await measure(() => request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [add('a')] } }));
  assert.equal(commitRun.res.status, 201);
  assert.ok(commitRun.waves <= 3, `commit waves=${commitRun.waves}`);

  const addRun = await measure(() => request('/tree/comments', { user: 'alice', method: 'POST', body: { body: 'Hello' } }));
  assert.equal(addRun.res.status, 201);
  assert.ok(addRun.waves <= 2, `addComment waves=${addRun.waves}`);
  const { comment } = await addRun.res.json();

  const editRun = await measure(() => request(`/tree/comments/${comment.id}`, { user: 'alice', method: 'PATCH', body: { body: 'Updated' } }));
  assert.equal(editRun.res.status, 200);
  assert.ok(editRun.waves <= 2, `editComment waves=${editRun.waves}`);

  const deleteRun = await measure(() => request(`/tree/comments/${comment.id}`, { user: 'alice', method: 'DELETE' }));
  assert.equal(deleteRun.res.status, 200);
  assert.ok(deleteRun.waves <= 2, `deleteComment waves=${deleteRun.waves}`);

  for (const [token, email] of [['tok-new', 'newuser@example.com'], ['tok-existing', 'alice@example.com']]) {
    const hash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('hex');
    await S.addLogin(base, hash, email, Date.now(), Date.now() + 60_000);
    const verifyRun = await measure(() => request('/auth/verify', { method: 'POST', body: { token } }));
    assert.equal(verifyRun.res.status, 200);
    assert.ok(verifyRun.waves <= 3, `verify (${email}) waves=${verifyRun.waves}`);
  }

  const mediaRun = await measure(() => request('/tree/media/photo1'));
  assert.equal(mediaRun.res.status, 200);
  assert.ok(mediaRun.waves <= 1, `getMedia waves=${mediaRun.waves}`);
});

// Intercepts entities() reads inside commit() to interleave concurrent writes before writeChangeset runs.
function withInterleave(DB, onEntitiesRead) {
  let entityReads = 0;
  return {
    get entityReads() { return entityReads; },
    db: {
      sqlite: DB.sqlite,
      batch: (stmts) => DB.batch(stmts),
      prepare(sql) {
        const stmt = DB.prepare(sql);
        if (sql.includes('FROM entity WHERE tree_id = ?')) {
          const origAll = stmt.all.bind(stmt);
          stmt.all = async () => {
            entityReads++;
            const out = await origAll();
            await onEntitiesRead(entityReads);
            return out;
          };
        }
        return stmt;
      },
    },
  };
}

test('interleaved comments do not cause stale retries on POST /api/tree/changesets', async () => {
  const { DB, request } = await setup();
  assert.equal((await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [add('a')] } })).status, 201);
  const spy = withInterleave(DB, async () => {
    for (let i = 0; i < 5; i++) {
      assert.equal((await request('/tree/comments', { user: 'bob', method: 'POST', body: { body: `note ${i}` } })).status, 201);
    }
  });
  const env = { DB: spy.db, MEDIA: {} };
  const res = await worker.fetch(new Request('https://tree.test/api/tree/changesets', {
    method: 'POST',
    headers: { origin: 'https://tree.test', 'content-type': 'application/json', cookie: 'sid=alice' },
    body: JSON.stringify({ ops: [add('b')] }),
  }), env);
  assert.equal(res.status, 201);
  assert.equal(spy.entityReads, 1);
  const tree = (await (await request('/tree')).json()).tree;
  const commentTree = (await (await request('/tree/comment-counts')).json()).tree;
  assert.equal(tree.seq, 2);
  assert.equal(commentTree.comment_seq, 5);
});

test('interleaved disjoint person attribute edits commit on first attempt with monotonic seq', async () => {
  const { DB, request } = await setup();
  assert.equal((await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [add('a'), add('b'), add('c')] } })).status, 201);
  const spy = withInterleave(DB, async () => {
    const r1 = await request('/tree/changesets', { user: 'bob', method: 'POST', body: { ops: [{ id: 'b', base_rev: 1, data: { given: 'b', notes: 'Bob edit' } }] } });
    assert.equal(r1.status, 201);
    const r2 = await request('/tree/changesets', { user: 'bob', method: 'POST', body: { ops: [{ id: 'c', base_rev: 1, data: { given: 'c', birth_place: 'Osaka' } }] } });
    assert.equal(r2.status, 201);
  });
  const env = { DB: spy.db, MEDIA: {} };
  const res = await worker.fetch(new Request('https://tree.test/api/tree/changesets', {
    method: 'POST',
    headers: { origin: 'https://tree.test', 'content-type': 'application/json', cookie: 'sid=alice' },
    body: JSON.stringify({ ops: [{ id: 'a', base_rev: 1, data: { given: 'a', birth_place: 'Kyoto' } }] }),
  }), env);
  assert.equal(res.status, 201);
  assert.equal(spy.entityReads, 1);
  assert.equal((await res.json()).changeset.seq, 4);
  const log = await (await request('/tree/log')).json();
  assert.deepEqual(log.changesets.map((c) => c.seq), [1, 2, 3, 4]);
});

test('attribute-only edit racing against a concurrent lock toggle is rejected and never overwrites the lock', async () => {
  const { DB, request } = await setup();
  assert.equal((await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [add('a')] } })).status, 201);
  let locked = false;
  const spy = withInterleave(DB, async () => {
    if (locked) return;
    locked = true;
    const lockRes = await request('/tree/changesets', {
      user: 'alice', method: 'POST',
      body: { ops: [{ id: 'a', base_rev: 1, data: { given: 'a', locked: true } }] },
    });
    assert.equal(lockRes.status, 201);
  });
  const env = { DB: spy.db, MEDIA: {} };
  const res = await worker.fetch(new Request('https://tree.test/api/tree/changesets', {
    method: 'POST',
    headers: { origin: 'https://tree.test', 'content-type': 'application/json', cookie: 'sid=bob' },
    body: JSON.stringify({ ops: [{ id: 'a', base_rev: 1, data: { given: 'Hacked' } }] }),
  }), env);
  assert.equal(res.status, 409);
  const snapshot = await (await request('/tree')).json();
  const a = snapshot.entities.find((e) => e.id === 'a');
  assert.equal(a.data.locked, true);
  assert.equal(a.data.given, 'a');
  assert.equal(a.rev, 2);
  // Retrying with the new base_rev is rejected with 403 Forbidden.
  const retry = await request('/tree/changesets', {
    user: 'bob', method: 'POST',
    body: { ops: [{ id: 'a', base_rev: 2, data: { given: 'Hacked', locked: true } }] },
  });
  assert.equal(retry.status, 403);
});

test('concurrent structural edits serialize on tree.seq and reject cycles and >2 birth parents with HTTP 400', async () => {
  const { DB, request } = await setup();
  assert.equal((await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [add('a'), add('b'), add('p1'), add('p2'), add('p3'), add('c')] } })).status, 201);
  // Cycle race: A->B commits while B->A is in flight.
  let insertedCycle = false;
  const cycleSpy = withInterleave(DB, async () => {
    if (insertedCycle) return;
    insertedCycle = true;
    const r = await request('/tree/changesets', {
      user: 'alice', method: 'POST',
      body: { ops: [{ id: 'e1', kind: 'parent', base_rev: 0, data: { parent: 'a', child: 'b', type: 'birth' } }] },
    });
    assert.equal(r.status, 201);
  });
  const cycleRes = await worker.fetch(new Request('https://tree.test/api/tree/changesets', {
    method: 'POST',
    headers: { origin: 'https://tree.test', 'content-type': 'application/json', cookie: 'sid=bob' },
    body: JSON.stringify({ ops: [{ id: 'e2', kind: 'parent', base_rev: 0, data: { parent: 'b', child: 'a', type: 'birth' } }] }),
  }), { DB: cycleSpy.db, MEDIA: {} });
  assert.equal(cycleRes.status, 400);
  assert.equal(cycleSpy.entityReads, 2);

  // >2 birth parents race: p1->c and p2->c exist; p2->c commits while p3->c is in flight.
  assert.equal((await request('/tree/changesets', {
    user: 'alice', method: 'POST',
    body: { ops: [{ id: 'e3', kind: 'parent', base_rev: 0, data: { parent: 'p1', child: 'c', type: 'birth' } }] },
  })).status, 201);
  let insertedSecondParent = false;
  const parentSpy = withInterleave(DB, async () => {
    if (insertedSecondParent) return;
    insertedSecondParent = true;
    const r = await request('/tree/changesets', {
      user: 'alice', method: 'POST',
      body: { ops: [{ id: 'e4', kind: 'parent', base_rev: 0, data: { parent: 'p2', child: 'c', type: 'birth' } }] },
    });
    assert.equal(r.status, 201);
  });
  const parentRes = await worker.fetch(new Request('https://tree.test/api/tree/changesets', {
    method: 'POST',
    headers: { origin: 'https://tree.test', 'content-type': 'application/json', cookie: 'sid=bob' },
    body: JSON.stringify({ ops: [{ id: 'e5', kind: 'parent', base_rev: 0, data: { parent: 'p3', child: 'c', type: 'birth' } }] }),
  }), { DB: parentSpy.db, MEDIA: {} });
  assert.equal(parentRes.status, 400);
  assert.equal(parentSpy.entityReads, 2);
});

test('GET /api/tree/changes advances next and next_comment independently across 500-row pages and defaults comment_since to since', async () => {
  const { DB, request } = await setup();
  // Seed 520 changesets and 515 comments directly to test 500-row pagination boundaries.
  DB.sqlite.exec('BEGIN');
  const insertCs = DB.sqlite.prepare("INSERT INTO changeset (tree_id, seq, user_id, message, created_at) VALUES ('human', ?, 'alice', 'm', ?)");
  const insertComment = DB.sqlite.prepare("INSERT INTO comment (tree_id, id, seq, target_id, parent_id, user_id, body, created_at) VALUES ('human', ?, ?, NULL, NULL, 'alice', 'hi', ?)");
  for (let i = 1; i <= 520; i++) insertCs.run(i, i);
  for (let i = 1; i <= 515; i++) insertComment.run(`c${i}`, i, i);
  DB.sqlite.prepare("UPDATE tree SET seq = 520, comment_seq = 515 WHERE id = 'human'").run();
  DB.sqlite.exec('COMMIT');

  // Omitting comment_since defaults it to since.
  const defaultRes = await (await request('/tree/changes?since=510')).json();
  assert.equal(defaultRes.changesets.length, 10);
  assert.equal(defaultRes.comments.length, 5);
  assert.equal(defaultRes.next, 520);
  assert.equal(defaultRes.next_comment, 515);
  assert.equal(defaultRes.more, false);

  // Full pagination from (0, 0) yields every changeset and comment exactly once.
  let since = 0, commentSince = 0, more = true;
  const seenCs = [], seenComments = [];
  while (more) {
    const page = await (await request(`/tree/changes?since=${since}&comment_since=${commentSince}`)).json();
    seenCs.push(...page.changesets.map((c) => c.seq));
    seenComments.push(...page.comments.map((c) => c.seq));
    since = page.next;
    commentSince = page.next_comment;
    more = page.more;
  }
  assert.equal(seenCs.length, 520);
  assert.equal(new Set(seenCs).size, 520);
  assert.equal(seenComments.length, 515);
  assert.equal(new Set(seenComments).size, 515);
  assert.equal(since, 520);
  assert.equal(commentSince, 515);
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

    // 1. Cold edge cache miss: populates caches.default via ctx.waitUntil and returns live-only entities without comment_counts.
    const pending = [];
    const ctx = { waitUntil: (p) => pending.push(p) };
    DB.resetQueries();
    const miss = await request('/tree', { ctx });
    assert.equal(miss.status, 200);
    assert.equal(miss.headers.get('cache-control'), 'public, no-cache');
    const etag = miss.headers.get('etag');
    assert.equal(etag, '"human:2:default"');
    assert.equal(DB.queries, 2); // sharedTree + liveEntitiesRaw (no commentCounts)
    assert.equal(pending.length, 1);
    await Promise.all(pending);
    assert.equal(cache.stats.misses, 1);
    assert.equal(cache.stats.puts, 1);

    // Verify stored edge cache entry has immutable Cache-Control and seq-keyed URL.
    const [cacheKey, stored] = [...cache.store.entries()][0];
    assert.equal(cacheKey, 'https://tree.test/__cache/tree/human/2/default');
    assert.equal(stored.headers.get('cache-control'), 'public, max-age=31536000, immutable');

    const missBody = await miss.json();
    assert.deepEqual(missBody.tree, { id: 'human', seq: 2 });
    assert.equal(missBody.entities.length, 1);
    assert.equal(missBody.entities[0].id, 'a');
    assert.equal(missBody.entities[0].data.notes, 'Bio of A');
    assert.equal('comment_counts' in missBody, false);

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

    // 4. Comment mutations (chat post, comment edit, person comment add/delete) do NOT invalidate GET /api/tree.
    const chatRes = await request('/tree/comments', { user: 'bob', method: 'POST', body: { body: 'Family chat message' } });
    assert.equal(chatRes.status, 201);
    const { comment: chatNote } = await chatRes.json();
    assert.equal((await request(`/tree/comments/${chatNote.id}`, { user: 'bob', method: 'PATCH', body: { body: 'Edited chat' } })).status, 200);
    const personCommentRes = await request('/tree/comments', { user: 'bob', method: 'POST', body: { target: 'a', body: 'Second comment' } });
    assert.equal(personCommentRes.status, 201);
    const { comment: personNote } = await personCommentRes.json();
    assert.equal((await request(`/tree/comments/${personNote.id}`, { user: 'bob', method: 'DELETE' })).status, 200);

    DB.resetQueries();
    const stillNotModified = await request('/tree', { headers: { 'if-none-match': etag }, ctx });
    assert.equal(stillNotModified.status, 304);
    assert.equal(stillNotModified.headers.get('etag'), etag);
    assert.equal((await stillNotModified.arrayBuffer()).byteLength, 0);
    assert.equal(DB.queries, 1);

    DB.resetQueries();
    const stillWarmHit = await request('/tree', { ctx });
    assert.equal(stillWarmHit.status, 200);
    assert.equal(stillWarmHit.headers.get('etag'), etag);
    assert.equal(DB.queries, 1);

    // 5. Entity mutation advances tree.seq; old ETag misses and caches a new seq entry.
    assert.equal((await request('/tree/changesets', {
      user: 'alice', method: 'POST',
      body: { ops: [{ id: 'a', base_rev: 1, data: { given: 'Alice', notes: 'Updated bio' } }] },
    })).status, 201);
    pending.length = 0;
    const afterEdit = await request('/tree', { headers: { 'if-none-match': etag }, ctx });
    assert.equal(afterEdit.status, 200);
    assert.equal(afterEdit.headers.get('etag'), '"human:3:default"');
    await Promise.all(pending);
    assert.ok(cache.store.has('https://tree.test/__cache/tree/human/3/default'));
    const updatedBody = await afterEdit.json();
    assert.deepEqual(updatedBody.tree, { id: 'human', seq: 3 });
    assert.equal(updatedBody.entities[0].data.notes, 'Updated bio');
  });
});

test('GET /api/tree/comment-counts uses comment_seq-keyed edge cache and ETag 304', async () => {
  await withMockCaches(async (cache) => {
    const { DB, request } = await setup();
    assert.equal((await request('/tree/changesets', {
      user: 'alice', method: 'POST',
      body: { ops: [add('a'), add('b')] },
    })).status, 201);
    const firstComment = await request('/tree/comments', {
      user: 'alice', method: 'POST',
      body: { target: 'a', body: 'Hello A' },
    });
    assert.equal(firstComment.status, 201);
    const { comment: note1 } = await firstComment.json();

    const pending = [];
    const ctx = { waitUntil: (p) => pending.push(p) };

    // 1. Cold miss
    DB.resetQueries();
    const miss = await request('/tree/comment-counts', { ctx });
    assert.equal(miss.status, 200);
    const etag = miss.headers.get('etag');
    assert.equal(etag, '"human:1:comment-counts"');
    assert.equal(miss.headers.get('cache-control'), 'public, no-cache');
    assert.equal(miss.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(DB.queries, 2); // sharedTree + commentCounts
    await Promise.all(pending);
    assert.ok(cache.store.has('https://tree.test/__cache/comment-counts/human/1'));
    assert.equal(
      cache.store.get('https://tree.test/__cache/comment-counts/human/1').headers.get('cache-control'),
      'public, max-age=31536000, immutable',
    );
    const missBody = await miss.json();
    assert.deepEqual(missBody.tree, { id: 'human', comment_seq: 1 });
    assert.deepEqual(missBody.comment_counts, { a: 1 });
    assert.equal(typeof missBody.now, 'number');

    // 2. Warm edge cache hit (1 D1 query)
    DB.resetQueries();
    const hit = await request('/tree/comment-counts', { ctx });
    assert.equal(hit.status, 200);
    assert.equal(hit.headers.get('etag'), etag);
    assert.equal(DB.queries, 1);
    assert.equal(cache.stats.hits, 1);
    assert.deepEqual(await hit.json(), missBody);

    // 3. Matching If-None-Match (strong and weak)
    for (const inm of [etag, `W/${etag}`]) {
      DB.resetQueries();
      const notModified = await request('/tree/comment-counts', { headers: { 'if-none-match': inm }, ctx });
      assert.equal(notModified.status, 304);
      assert.equal(notModified.headers.get('etag'), etag);
      assert.equal(notModified.headers.get('cache-control'), 'public, no-cache');
      assert.equal((await notModified.arrayBuffer()).byteLength, 0);
      assert.equal(DB.queries, 1);
    }

    // 4. Comment delete advances comment_seq and updates counts
    assert.equal((await request(`/tree/comments/${note1.id}`, { user: 'alice', method: 'DELETE' })).status, 200);
    pending.length = 0;
    const afterDelete = await request('/tree/comment-counts', { headers: { 'if-none-match': etag }, ctx });
    assert.equal(afterDelete.status, 200);
    assert.equal(afterDelete.headers.get('etag'), '"human:2:comment-counts"');
    await Promise.all(pending);
    const updatedBody = await afterDelete.json();
    assert.deepEqual(updatedBody.tree, { id: 'human', comment_seq: 2 });
    assert.deepEqual(updatedBody.comment_counts, {});
  });
});

test('GET /api/tree/comments caches threads by comment_seq and invalidates on comment writes and user rename', async () => {
  await withMockCaches(async (cache) => {
    const { DB, request } = await setup();
    assert.equal((await request('/tree/changesets', {
      user: 'alice', method: 'POST',
      body: { ops: [add('a')] },
    })).status, 201);
    const chatCreate = await request('/tree/comments', { user: 'alice', method: 'POST', body: { body: 'Chat hi' } });
    assert.equal(chatCreate.status, 201);
    const { comment: chatNote } = await chatCreate.json();
    assert.equal((await request('/tree/comments', { user: 'alice', method: 'POST', body: { target: 'a', body: 'About A' } })).status, 201);

    const pending = [];
    const ctx = { waitUntil: (p) => pending.push(p) };

    // 1. Family chat thread (no target)
    DB.resetQueries();
    const chatMiss = await request('/tree/comments', { ctx });
    assert.equal(chatMiss.status, 200);
    const chatEtag = chatMiss.headers.get('etag');
    assert.equal(chatEtag, '"human:2:comments:chat"');
    assert.equal(chatMiss.headers.get('cache-control'), 'public, no-cache');
    assert.equal(chatMiss.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(DB.queries, 2); // sharedTree + comments
    await Promise.all(pending);
    assert.ok(cache.store.has('https://tree.test/__cache/comments/human/2/chat'));
    const chatBody = await chatMiss.json();
    assert.equal(chatBody.comments.length, 1);
    assert.equal(chatBody.comments[0].body, 'Chat hi');
    assert.equal(chatBody.comments[0].user_name, 'alice');

    // Edge cache hit for chat thread takes 1 D1 query
    DB.resetQueries();
    const chatHit = await request('/tree/comments', { ctx });
    assert.equal(chatHit.status, 200);
    assert.equal(chatHit.headers.get('etag'), chatEtag);
    assert.equal(DB.queries, 1);
    assert.deepEqual(await chatHit.json(), chatBody);

    // 304 for chat thread
    DB.resetQueries();
    const chat304 = await request('/tree/comments', { headers: { 'if-none-match': chatEtag }, ctx });
    assert.equal(chat304.status, 304);
    assert.equal((await chat304.arrayBuffer()).byteLength, 0);
    assert.equal(DB.queries, 1);

    // 2. Person thread (?target=a) has its own ETag and edge cache key
    pending.length = 0;
    DB.resetQueries();
    const personMiss = await request('/tree/comments?target=a', { ctx });
    assert.equal(personMiss.status, 200);
    const personEtag = personMiss.headers.get('etag');
    assert.equal(personEtag, '"human:2:comments:target:a"');
    assert.equal(DB.queries, 2);
    await Promise.all(pending);
    assert.ok(cache.store.has('https://tree.test/__cache/comments/human/2/target/a'));

    DB.resetQueries();
    const personHit = await request('/tree/comments?target=a', { ctx });
    assert.equal(personHit.status, 200);
    assert.equal(DB.queries, 1);

    DB.resetQueries();
    const person304 = await request('/tree/comments?target=a', { headers: { 'if-none-match': `W/${personEtag}` }, ctx });
    assert.equal(person304.status, 304);
    assert.equal(DB.queries, 1);

    // 3. Comment edit advances comment_seq and invalidates cached thread
    assert.equal((await request(`/tree/comments/${chatNote.id}`, { user: 'alice', method: 'PATCH', body: { body: 'Chat edited' } })).status, 200);
    pending.length = 0;
    const afterEdit = await request('/tree/comments', { headers: { 'if-none-match': chatEtag }, ctx });
    assert.equal(afterEdit.status, 200);
    const editedEtag = afterEdit.headers.get('etag');
    assert.equal(editedEtag, '"human:3:comments:chat"');
    await Promise.all(pending);
    assert.equal((await afterEdit.json()).comments[0].body, 'Chat edited');

    // 4. PATCH /api/me with unchanged name does not bump comment_seq
    assert.equal((await request('/me', { user: 'alice', method: 'PATCH', body: { name: 'alice' } })).status, 200);
    const afterNoopRename = await request('/tree/comments', { headers: { 'if-none-match': editedEtag }, ctx });
    assert.equal(afterNoopRename.status, 304);

    // 5. PATCH /api/me with a new name bumps comment_seq and updates user_name in cached comments
    assert.equal((await request('/me', { user: 'alice', method: 'PATCH', body: { name: 'Alice Renamed' } })).status, 200);
    pending.length = 0;
    const afterRename = await request('/tree/comments', { headers: { 'if-none-match': editedEtag }, ctx });
    assert.equal(afterRename.status, 200);
    assert.equal(afterRename.headers.get('etag'), '"human:4:comments:chat"');
    await Promise.all(pending);
    assert.equal((await afterRename.json()).comments[0].user_name, 'Alice Renamed');
  });
});

test('GET /api/tree/comments?target=chat does not collide with or poison family chat cache or ETag', async () => {
  await withMockCaches(async (cache) => {
    const { request } = await setup();
    const pending = [];
    const ctx = { waitUntil: (p) => pending.push(p) };

    // 1. Seed a real family chat comment (target_id = NULL).
    assert.equal((await request('/tree/comments', {
      user: 'alice', method: 'POST', body: { body: 'real-chat-marker' },
    })).status, 201);

    // 2. Unauthenticated request with colliding target=chat must not poison family chat.
    const unauthPoison = await request('/tree/comments?target=chat', { ctx });
    assert.equal(unauthPoison.status, 200);
    await Promise.all(pending);
    pending.length = 0;
    const unauthPoisonEtag = unauthPoison.headers.get('etag');
    assert.equal(unauthPoisonEtag, '"human:1:comments:target:chat"');
    assert.ok(cache.store.has('https://tree.test/__cache/comments/human/1/target/chat'));
    assert.deepEqual((await unauthPoison.json()).comments, []);

    const victim1 = await request('/tree/comments', { ctx });
    assert.equal(victim1.status, 200);
    await Promise.all(pending);
    pending.length = 0;
    const victim1Etag = victim1.headers.get('etag');
    assert.equal(victim1Etag, '"human:1:comments:chat"');
    assert.notEqual(victim1Etag, unauthPoisonEtag);
    assert.ok(cache.store.has('https://tree.test/__cache/comments/human/1/chat'));
    const victim1Body = await victim1.json();
    assert.deepEqual(victim1Body.comments.map((c) => c.body), ['real-chat-marker']);

    // Passing target=chat ETag in If-None-Match to family chat must not return 304.
    const crossEtagCheck = await request('/tree/comments', { headers: { 'if-none-match': unauthPoisonEtag }, ctx });
    assert.equal(crossEtagCheck.status, 200);

    // 3. Authenticated spoof attempt with target="chat" must remain isolated from family chat.
    assert.equal((await request('/tree/comments', {
      user: 'bob', method: 'POST', body: { target: 'chat', body: 'poisoned-chat-marker' },
    })).status, 201);

    const authPoison = await request('/tree/comments?target=chat', { ctx });
    assert.equal(authPoison.status, 200);
    await Promise.all(pending);
    pending.length = 0;
    const authPoisonEtag = authPoison.headers.get('etag');
    assert.equal(authPoisonEtag, '"human:2:comments:target:chat"');
    assert.deepEqual((await authPoison.json()).comments.map((c) => c.body), ['poisoned-chat-marker']);

    const victim2 = await request('/tree/comments', { ctx });
    assert.equal(victim2.status, 200);
    await Promise.all(pending);
    pending.length = 0;
    const victim2Etag = victim2.headers.get('etag');
    assert.equal(victim2Etag, '"human:2:comments:chat"');
    assert.notEqual(victim2Etag, authPoisonEtag);
    const victim2Bodies = (await victim2.json()).comments.map((c) => c.body);
    assert.deepEqual(victim2Bodies, ['real-chat-marker']);
    assert.equal(victim2Bodies.includes('poisoned-chat-marker'), false);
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
    assert.equal(mapRes.headers.get('etag'), '"human:1:map"');
    assert.equal(mapRes.headers.get('cache-control'), 'public, no-cache');
    assert.equal(DB.queries, 2); // sharedTree + liveEntitiesRaw (no commentCounts query)
    await Promise.all(pending);
    assert.ok(cache.store.has('https://tree.test/__cache/tree/human/1/map'));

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
    const map304 = await request('/tree?view=map', { headers: { 'if-none-match': '"human:1:map"' }, ctx });
    assert.equal(map304.status, 304);
    assert.equal(DB.queries, 1);
  });
});

test('GET /api/tree/log edge-caches full 500-changeset pages and bypasses cache for partial or empty pages', async () => {
  await withMockCaches(async (cache) => {
    const { DB, request } = await setup();
    // Seed 520 changesets: seq 1..500 form a full page, seq 501..520 form a partial page.
    // Include revisions with rich JSON payloads, special characters, deleted tombstones, null created_by, and zero-revision changesets.
    DB.sqlite.exec('BEGIN');
    const insertCs = DB.sqlite.prepare("INSERT INTO changeset (tree_id, seq, user_id, message, created_at) VALUES ('human', ?, 'alice', ?, ?)");
    const insertEntity = DB.sqlite.prepare(
      "INSERT INTO entity (tree_id, id, kind, rev, data, deleted, created_seq, seq, created_by) VALUES ('human', ?, ?, 1, ?, ?, ?, ?, ?)",
    );
    const insertRev = DB.sqlite.prepare(
      "INSERT INTO revision (tree_id, entity_id, rev, seq, kind, data, deleted) VALUES ('human', ?, 1, ?, ?, ?, ?)",
    );
    for (let i = 1; i <= 520; i++) {
      const msg = i === 2 ? 'Edit with "quotes"\nand \\backslash\\' : `Change ${i}`;
      insertCs.run(i, msg, i * 1000);
      // Leave seq 3 with zero revisions to verify empty-ops serialization.
      if (i !== 3) {
        const entityId = `p${i}`;
        const kind = i === 4 ? 'parent' : 'person';
        const data = i === 4
          ? JSON.stringify({ parent: 'p1', child: 'p2', type: 'birth' })
          : JSON.stringify({ given: `Person ${i}`, surname: 'Kato', notes: `Note #${i} with "quotes" & unicode — 日本語` });
        const deleted = i === 5 ? 1 : 0;
        const createdBy = i === 6 ? null : 'alice';
        insertEntity.run(entityId, kind, data, deleted, i, i, createdBy);
        insertRev.run(entityId, i, kind, data, deleted);
      }
    }
    DB.sqlite.prepare("UPDATE tree SET seq = 520 WHERE id = 'human'").run();
    DB.sqlite.exec('COMMIT');

    const expectedPage1 = await S.changesets(DB, 'human', 0, 500);
    const expectedPage2 = await S.changesets(DB, 'human', 500, 500);

    // 1. Cold full-page miss: 3 D1 queries (sharedTree + changeset + revision), populates caches.default via waitUntil.
    const pending = [];
    const ctx = { waitUntil: (p) => pending.push(p) };
    DB.resetQueries();
    const miss = await request('/tree/log?after=0', { ctx });
    assert.equal(miss.status, 200);
    assert.equal(miss.headers.get('content-type'), 'application/json');
    assert.equal(miss.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(miss.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(DB.queries, 3);
    assert.equal(pending.length, 1);
    await Promise.all(pending);
    assert.equal(cache.stats.misses, 1);
    assert.equal(cache.stats.puts, 1);

    const expectedKey = 'https://tree.test/__cache/log/human/0/500';
    assert.ok(cache.store.has(expectedKey));
    assert.equal(cache.store.get(expectedKey).headers.get('cache-control'), 'public, max-age=31536000, immutable');

    const missBody = await miss.json();
    assert.equal(missBody.more, true);
    assert.deepEqual(missBody.changesets, expectedPage1);

    // 2. Warm edge cache hit (second visitor): 1 D1 query (sharedTree only), identical JSON and headers.
    DB.resetQueries();
    const hit = await request('/tree/log?after=0', { ctx });
    assert.equal(hit.status, 200);
    assert.equal(hit.headers.get('content-type'), 'application/json');
    assert.equal(hit.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(hit.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(DB.queries, 1);
    assert.equal(cache.stats.hits, 1);
    assert.equal(cache.stats.puts, 1);
    assert.deepEqual(await hit.json(), missBody);

    // 3. Partial page (cursor + PAGE > tree.seq): skips cache.match and never writes to caches.default, returns no-store.
    pending.length = 0;
    DB.resetQueries();
    const partial = await request('/tree/log?after=500', { ctx });
    assert.equal(partial.status, 200);
    assert.equal(partial.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(partial.headers.get('cache-control'), 'no-store');
    assert.equal(DB.queries, 3);
    assert.equal(pending.length, 0);
    assert.equal(cache.stats.misses, 1);
    assert.equal(cache.stats.puts, 1);
    const partialBody = await partial.json();
    assert.equal(partialBody.more, false);
    assert.deepEqual(partialBody.changesets, expectedPage2);

    // 4. Empty short-circuit (cursor >= tree.seq): 1 D1 query, no-store, no cache interaction.
    DB.resetQueries();
    const empty = await request('/tree/log?after=520', { ctx });
    assert.equal(empty.status, 200);
    assert.equal(empty.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(empty.headers.get('cache-control'), 'no-store');
    assert.equal(DB.queries, 1);
    assert.equal(cache.stats.misses, 1);
    assert.equal(cache.stats.puts, 1);
    assert.deepEqual(await empty.json(), { changesets: [], more: false });

    // 5. GET /api/tree/changes raw output matches S.changesets, keeps no-store, and never touches caches.default.
    const changesRes = await request('/tree/changes?since=0&comment_since=0', { ctx });
    assert.equal(changesRes.status, 200);
    assert.equal(changesRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(changesRes.headers.get('cache-control'), 'no-store');
    assert.equal(cache.stats.hits, 1);
    assert.equal(cache.stats.misses, 1);
    assert.equal(cache.stats.puts, 1);
    const changesBody = await changesRes.json();
    assert.deepEqual(changesBody.changesets, expectedPage1);
    assert.equal(changesBody.next, 500);
    assert.equal(changesBody.next_comment, 0);
    assert.equal(changesBody.more, true);

    // 6. Sparse seq gap where cursor + PAGE <= tree.seq but fewer than PAGE rows exist: never cached, returns no-store.
    DB.sqlite.prepare("UPDATE tree SET seq = 1500 WHERE id = 'human'").run();
    pending.length = 0;
    const sparse = await request('/tree/log?after=500', { ctx });
    assert.equal(sparse.status, 200);
    assert.equal(sparse.headers.get('cache-control'), 'no-store');
    assert.equal(pending.length, 0);
    assert.equal(cache.stats.puts, 1);
    assert.equal(cache.store.has('https://tree.test/__cache/log/human/500/500'), false);
    assert.deepEqual(await sparse.json(), { changesets: expectedPage2, more: false });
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

const VALID_IMAGES = [
  ['image/jpeg', new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])],
  ['image/png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])],
  ['image/gif', new TextEncoder().encode('GIF87a\x01\x00\x01\x00')],
  ['image/gif', new TextEncoder().encode('GIF89a\x01\x00\x01\x00')],
  ['image/webp', new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20])],
];

test('media upload rejects PDFs, mismatched magic bytes, and truncated headers', async () => {
  const { request } = await setup();
  const badUploads = [
    ['application/pdf', 'INERT-MARKER-NOT-A-PDF'],
    ['application/pdf', '%PDF-1.4\n%test'],
    ['image/png', 'INERT-MARKER-NOT-A-PNG'],
    ['image/png', new Uint8Array([0xff, 0xd8, 0xff, 0xe0])],
    ['image/jpeg', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    ['image/jpeg', new Uint8Array([0xff, 0xd8])],
    ['image/png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a])],
    ['image/gif', new TextEncoder().encode('GIF89')],
    ['image/webp', new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42])],
    ['image/webp', new TextEncoder().encode('RIFF1234AVI ')],
  ];
  for (const [contentType, rawBody] of badUploads) {
    const res = await request('/tree/media', { user: 'alice', method: 'POST', contentType, rawBody });
    assert.equal(res.status, 415, `${contentType} should be rejected with 415`);
  }
});

test('media upload accepts verified image formats and serves them inline', async () => {
  const { request } = await setup();
  for (const [contentType, rawBody] of VALID_IMAGES) {
    const upload = await request('/tree/media', { user: 'alice', method: 'POST', contentType, rawBody });
    assert.equal(upload.status, 201, await upload.clone().text());
    const { media } = await upload.json();
    assert.equal(media.content_type, contentType);

    const fetched = await request(`/tree/media/${media.id}`);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.headers.get('content-type'), contentType);
    assert.equal(fetched.headers.get('content-disposition'), null);
    assert.equal(fetched.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(fetched.headers.get('content-security-policy'), 'sandbox');
    assert.deepEqual(new Uint8Array(await fetched.arrayBuffer()), rawBody);
  }
});

test('getMedia forces attachment disposition for legacy non-image objects', async () => {
  const { DB, MEDIA, request } = await setup();
  for (const [id, contentType, storedType] of [
    ['legacy-pdf', 'application/pdf', 'application/pdf'],
    ['legacy-unknown', 'application/octet-stream', undefined],
  ]) {
    const key = `trees/human/media/${id}`;
    await MEDIA.put(key, new TextEncoder().encode('%PDF-1.4'), storedType ? { httpMetadata: { contentType: storedType } } : {});
    DB.sqlite.prepare(
      'INSERT INTO media (tree_id, id, entity_id, content_type, bytes, uploaded_by, created_at, storage_key) VALUES (?, ?, NULL, ?, ?, ?, 0, ?)',
    ).run('human', id, contentType, 8, 'alice', key);

    const res = await request(`/tree/media/${id}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), contentType);
    assert.equal(res.headers.get('content-disposition'), 'attachment');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('content-security-policy'), 'sandbox');
  }
});

function countingMedia() {
  const objects = new Map();
  let gets = 0;
  return {
    get gets() { return gets; },
    resetGets() { gets = 0; },
    objects,
    async put(key, body, options = {}) {
      const httpEtag = 'httpEtag' in options ? options.httpEtag : `"${key}"`;
      objects.set(key, { body: new Uint8Array(body), httpMetadata: options.httpMetadata || {}, httpEtag });
    },
    async get(key) {
      gets++;
      const entry = objects.get(key);
      if (!entry) return null;
      return { ...entry, body: entry.body instanceof ReadableStream ? entry.body : new Uint8Array(entry.body) };
    },
  };
}

test('GET /api/tree/media/:id caches public immutable responses at the edge and returns 304 on ETag match', async () => {
  await withMockCaches(async (cache) => {
    const media = countingMedia();
    const { DB, request } = await setup({ media });
    const [contentType, rawBody] = VALID_IMAGES[1]; // image/png
    const upload = await request('/tree/media', { user: 'alice', method: 'POST', contentType, rawBody });
    assert.equal(upload.status, 201);
    const { media: uploaded } = await upload.json();

    // 1. Cold miss: 1 D1 query, 1 R2 read, populates caches.default via waitUntil.
    const pending = [];
    const ctx = { waitUntil: (p) => pending.push(p) };
    DB.resetQueries();
    media.resetGets();
    const miss = await request(`/tree/media/${uploaded.id}`, { ctx });
    assert.equal(miss.status, 200);
    assert.equal(miss.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(miss.headers.get('content-type'), contentType);
    assert.equal(miss.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(miss.headers.get('content-security-policy'), 'sandbox');
    assert.equal(miss.headers.get('content-disposition'), null);
    const etag = miss.headers.get('etag');
    assert.ok(etag, 'expected ETag header on media response');
    assert.deepEqual(new Uint8Array(await miss.arrayBuffer()), rawBody);
    assert.equal(DB.queries, 1);
    assert.equal(media.gets, 1);
    assert.equal(pending.length, 1);
    await Promise.all(pending);
    assert.equal(cache.stats.misses, 1);
    assert.equal(cache.stats.puts, 1);
    assert.ok(cache.store.has(`https://tree.test/__cache/media/human/${uploaded.id}`));

    // 2. Warm hit: 0 D1 queries, 0 R2 reads, preserves body and headers.
    DB.resetQueries();
    media.resetGets();
    const hit = await request(`/tree/media/${uploaded.id}`, { ctx });
    assert.equal(hit.status, 200);
    assert.equal(hit.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(hit.headers.get('etag'), etag);
    assert.equal(hit.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(hit.headers.get('content-security-policy'), 'sandbox');
    assert.deepEqual(new Uint8Array(await hit.arrayBuffer()), rawBody);
    assert.equal(DB.queries, 0);
    assert.equal(media.gets, 0);
    assert.equal(cache.stats.hits, 1);

    // 3. Matching If-None-Match (strong, weak, and *) on warm hit: 304 with 0 bytes, 0 D1, 0 R2.
    for (const inm of [etag, `W/${etag}`, `"other", W/${etag}`, '*']) {
      DB.resetQueries();
      media.resetGets();
      const notModified = await request(`/tree/media/${uploaded.id}`, { headers: { 'if-none-match': inm }, ctx });
      assert.equal(notModified.status, 304, `expected 304 for If-None-Match: ${inm}`);
      assert.equal(notModified.headers.get('etag'), etag);
      assert.equal(notModified.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      assert.equal(notModified.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(notModified.headers.get('content-security-policy'), 'sandbox');
      assert.equal((await notModified.arrayBuffer()).byteLength, 0);
      assert.equal(DB.queries, 0);
      assert.equal(media.gets, 0);
    }

    // 4. Non-matching If-None-Match on warm hit returns 200 from cache.
    DB.resetQueries();
    media.resetGets();
    const mismatch = await request(`/tree/media/${uploaded.id}`, { headers: { 'if-none-match': '"different"' }, ctx });
    assert.equal(mismatch.status, 200);
    assert.deepEqual(new Uint8Array(await mismatch.arrayBuffer()), rawBody);
    assert.equal(DB.queries, 0);
    assert.equal(media.gets, 0);

    // 5. Legacy non-image object preserves attachment disposition on cold miss, warm hit, and 304,
    //    and resolves pre-migration storage_key paths.
    const legacyKey = 'trees/old-tree-42/media/legacy-doc';
    await media.put(legacyKey, new TextEncoder().encode('%PDF-1.4'), { httpMetadata: { contentType: 'application/pdf' } });
    DB.sqlite.prepare(
      'INSERT INTO media (tree_id, id, entity_id, content_type, bytes, uploaded_by, created_at, storage_key) VALUES (?, ?, NULL, ?, ?, ?, 0, ?)',
    ).run('human', 'legacy-doc', 'application/pdf', 8, 'alice', legacyKey);

    DB.resetQueries();
    media.resetGets();
    const legacyMiss = await request('/tree/media/legacy-doc'); // no ctx -> awaits cache.put directly
    assert.equal(legacyMiss.status, 200);
    assert.equal(legacyMiss.headers.get('content-disposition'), 'attachment');
    assert.equal(legacyMiss.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(DB.queries, 1);
    assert.equal(media.gets, 1);
    const legacyEtag = legacyMiss.headers.get('etag');

    DB.resetQueries();
    media.resetGets();
    const legacyHit = await request('/tree/media/legacy-doc');
    assert.equal(legacyHit.status, 200);
    assert.equal(legacyHit.headers.get('content-disposition'), 'attachment');
    assert.equal(DB.queries, 0);
    assert.equal(media.gets, 0);

    DB.resetQueries();
    media.resetGets();
    const legacy304 = await request('/tree/media/legacy-doc', { headers: { 'if-none-match': legacyEtag } });
    assert.equal(legacy304.status, 304);
    assert.equal(legacy304.headers.get('content-disposition'), 'attachment');
    assert.equal((await legacy304.arrayBuffer()).byteLength, 0);
    assert.equal(DB.queries, 0);
    assert.equal(media.gets, 0);
  });
});

test('GET /api/tree/media/:id handles cold-miss 304 caching, stream cancellation, missing ETag, and uncached 400/404', async () => {
  await withMockCaches(async (cache) => {
    const media = countingMedia();
    const { DB, request } = await setup({ media });
    const [contentType, rawBody] = VALID_IMAGES[0]; // image/jpeg
    const upload = await request('/tree/media', { user: 'alice', method: 'POST', contentType, rawBody });
    const { media: uploaded } = await upload.json();
    const expectedEtag = `"trees/human/media/${uploaded.id}"`;

    // 1. Cold miss with matching If-None-Match returns 304 and populates edge cache with 200 response.
    const pending = [];
    const ctx = { waitUntil: (p) => pending.push(p) };
    DB.resetQueries();
    media.resetGets();
    const cold304 = await request(`/tree/media/${uploaded.id}`, {
      headers: { 'if-none-match': expectedEtag },
      ctx,
    });
    assert.equal(cold304.status, 304);
    assert.equal(cold304.headers.get('etag'), expectedEtag);
    assert.equal((await cold304.arrayBuffer()).byteLength, 0);
    assert.equal(DB.queries, 1);
    assert.equal(media.gets, 1);
    await Promise.all(pending);
    assert.equal(cache.stats.puts, 1);

    // Subsequent warm request without If-None-Match receives full 200 from edge cache with 0 origin calls.
    DB.resetQueries();
    media.resetGets();
    const warm200 = await request(`/tree/media/${uploaded.id}`, { ctx });
    assert.equal(warm200.status, 200);
    assert.deepEqual(new Uint8Array(await warm200.arrayBuffer()), rawBody);
    assert.equal(DB.queries, 0);
    assert.equal(media.gets, 0);

    // 2. Invalid IDs (400) and missing objects (404) are never cached.
    const putsBefore = cache.stats.puts;
    DB.resetQueries();
    media.resetGets();
    const badId = await request('/tree/media/invalid!id');
    assert.equal(badId.status, 400);
    assert.equal(DB.queries, 0);
    assert.equal(media.gets, 0);
    assert.equal(cache.stats.puts, putsBefore);

    const missing = await request('/tree/media/does-not-exist');
    assert.equal(missing.status, 404);
    assert.equal(cache.stats.puts, putsBefore);

    // 3. Object without httpEtag does not emit etag or falsely match If-None-Match.
    const noEtagKey = 'trees/human/media/no-etag-img';
    await media.put(noEtagKey, rawBody, { httpMetadata: { contentType }, httpEtag: undefined });
    DB.sqlite.prepare(
      'INSERT INTO media (tree_id, id, entity_id, content_type, bytes, uploaded_by, created_at, storage_key) VALUES (?, ?, NULL, ?, ?, ?, 0, ?)',
    ).run('human', 'no-etag-img', contentType, rawBody.byteLength, 'alice', noEtagKey);

    const noEtagMiss = await request('/tree/media/no-etag-img', { headers: { 'if-none-match': '*' } });
    assert.equal(noEtagMiss.status, 200);
    assert.equal(noEtagMiss.headers.get('etag'), null);
    assert.deepEqual(new Uint8Array(await noEtagMiss.arrayBuffer()), rawBody);

    const noEtagWarm = await request('/tree/media/no-etag-img', { headers: { 'if-none-match': '*' } });
    assert.equal(noEtagWarm.status, 200);
    assert.equal(noEtagWarm.headers.get('etag'), null);
  });

  // 4. Without caches.default, cold-miss 304 cancels the unread ReadableStream body.
  const media = countingMedia();
  const { DB, request } = await setup({ media });
  const { stream, stats } = countingStream(1024, 256);
  const streamKey = 'trees/human/media/stream-304';
  media.objects.set(streamKey, {
    body: stream,
    httpMetadata: { contentType: 'image/png' },
    httpEtag: '"stream-etag"',
  });
  DB.sqlite.prepare(
    'INSERT INTO media (tree_id, id, entity_id, content_type, bytes, uploaded_by, created_at, storage_key) VALUES (?, ?, NULL, ?, ?, ?, 0, ?)',
  ).run('human', 'stream-304', 'image/png', 1024, 'alice', streamKey);

  const res = await request('/tree/media/stream-304', { headers: { 'if-none-match': '"stream-etag"' } });
  assert.equal(res.status, 304);
  assert.equal((await res.arrayBuffer()).byteLength, 0);
  assert.equal(stats().cancelled, true);
});

test('repeated cold-visitor portrait loads run 1 D1 query and 1 R2 read per portrait with edge caching', async () => {
  await withMockCaches(async (cache) => {
    const media = countingMedia();
    const { DB, request } = await setup({ media });
    const [contentType, rawBody] = VALID_IMAGES[1];
    const portraitCount = 50;
    const visitors = 5;
    const ids = [];
    for (let i = 0; i < portraitCount; i++) {
      const upload = await request('/tree/media', { user: 'alice', method: 'POST', contentType, rawBody });
      assert.equal(upload.status, 201);
      ids.push((await upload.json()).media.id);
    }

    DB.resetQueries();
    media.resetGets();
    for (let v = 0; v < visitors; v++) {
      const pending = [];
      const ctx = { waitUntil: (p) => pending.push(p) };
      for (const id of ids) {
        const res = await request(`/tree/media/${id}`, { ctx });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
        await res.arrayBuffer();
      }
      await Promise.all(pending);
    }

    assert.equal(DB.queries, portraitCount);
    assert.equal(media.gets, portraitCount);
    assert.equal(cache.stats.misses, portraitCount);
    assert.equal(cache.stats.puts, portraitCount);
    assert.equal(cache.stats.hits, portraitCount * (visitors - 1));
  });
});

function countingStream(totalBytes, chunkSize = 65536, { prefix = '', suffix = '', fill = 0x61 } = {}) {
  const pre = new TextEncoder().encode(prefix);
  const suf = new TextEncoder().encode(suffix);
  let sent = 0;
  let bytesRead = 0;
  let cancelled = false;
  const total = pre.byteLength + totalBytes + suf.byteLength;
  const stream = new ReadableStream({
    pull(controller) {
      if (sent >= total) {
        controller.close();
        return;
      }
      const end = Math.min(sent + chunkSize, total);
      const out = new Uint8Array(end - sent);
      let pos = 0;
      if (sent < pre.byteLength) {
        const take = Math.min(pre.byteLength - sent, out.byteLength);
        out.set(pre.subarray(sent, sent + take), pos);
        pos += take;
      }
      const bodyEnd = pre.byteLength + totalBytes;
      if (pos < out.byteLength && sent + pos < bodyEnd) {
        const take = Math.min(bodyEnd - (sent + pos), out.byteLength - pos);
        out.fill(fill, pos, pos + take);
        pos += take;
      }
      if (pos < out.byteLength) {
        const sufStart = sent + pos - bodyEnd;
        const take = out.byteLength - pos;
        out.set(suf.subarray(sufStart, sufStart + take), pos);
      }
      sent = end;
      bytesRead += out.byteLength;
      controller.enqueue(out);
    },
    cancel() {
      cancelled = true;
    },
  }, { highWaterMark: 0 });
  return { stream, stats: () => ({ bytesRead, cancelled }) };
}

test('unauthenticated protected writes return 401 without reading the request body', async () => {
  const { env } = await setup();
  const { stream, stats } = countingStream(2 * 1024 * 1024, 65536, { prefix: '{"ops":"', suffix: '"}' });
  const req = new Request('https://tree.test/api/tree/changesets', {
    method: 'POST',
    headers: { origin: 'https://tree.test', 'content-type': 'application/json' },
    body: stream,
    duplex: 'half',
  });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 401);
  assert.equal(stats().bytesRead, 0);
});

test('oversized JSON bodies are rejected with 413 before buffering the full stream', async () => {
  const { env } = await setup();
  const { stream, stats } = countingStream(2 * 1024 * 1024, 16384, { prefix: '{"token":"', suffix: '"}' });
  const req = new Request('https://tree.test/api/auth/verify', {
    method: 'POST',
    headers: { origin: 'https://tree.test', 'content-type': 'application/json' },
    body: stream,
    duplex: 'half',
  });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 413);
  const s = stats();
  assert.ok(s.bytesRead < 2 * 1024 * 1024, `expected early abort, read ${s.bytesRead}`);
  assert.ok(s.bytesRead <= 64 * 1024 + 16384, `expected stop within one chunk of 64 KiB, read ${s.bytesRead}`);
  assert.equal(s.cancelled, true);

  // Declared Content-Length over limit rejects immediately with 0 bytes read.
  const { stream: clStream, stats: clStats } = countingStream(128 * 1024, 16384, { prefix: '{"token":"', suffix: '"}' });
  const clReq = new Request('https://tree.test/api/auth/verify', {
    method: 'POST',
    headers: {
      origin: 'https://tree.test',
      'content-type': 'application/json',
      'content-length': String(2 * 1024 * 1024),
    },
    body: clStream,
    duplex: 'half',
  });
  const clRes = await worker.fetch(clReq, env);
  assert.equal(clRes.status, 413);
  assert.equal(clStats().bytesRead, 0);
});

test('media uploads enforce 10 MiB cap while streaming and preserve validation errors', async () => {
  const { env } = await setup();
  const headers = { origin: 'https://tree.test', cookie: 'sid=alice', 'content-type': 'image/png' };

  // Oversized 12 MiB chunked stream stops within one chunk of 10 MiB.
  const { stream, stats } = countingStream(12 * 1024 * 1024, 65536);
  const overRes = await worker.fetch(new Request('https://tree.test/api/tree/media', {
    method: 'POST', headers, body: stream, duplex: 'half',
  }), env);
  assert.equal(overRes.status, 413);
  assert.equal((await overRes.json()).error, 'Files can be at most 10 MB');
  const s = stats();
  assert.ok(s.bytesRead <= 10 * 1024 * 1024 + 65536, `expected stop within one chunk of 10 MiB, read ${s.bytesRead}`);
  assert.equal(s.cancelled, true);

  // Unsupported media type returns 415 without reading body.
  const { stream: badTypeStream, stats: badTypeStats } = countingStream(1024);
  const badTypeRes = await worker.fetch(new Request('https://tree.test/api/tree/media', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'text/plain' },
    body: badTypeStream,
    duplex: 'half',
  }), env);
  assert.equal(badTypeRes.status, 415);
  assert.equal(badTypeStats().bytesRead, 0);

  // Empty media upload returns 400.
  const emptyRes = await worker.fetch(new Request('https://tree.test/api/tree/media', {
    method: 'POST', headers, body: new Uint8Array(0),
  }), env);
  assert.equal(emptyRes.status, 400);
  assert.equal((await emptyRes.json()).error, 'The file is empty');

  // Valid media upload succeeds with 201.
  const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const okRes = await worker.fetch(new Request('https://tree.test/api/tree/media', {
    method: 'POST', headers, body: payload,
  }), env);
  assert.equal(okRes.status, 201);
  const { media } = await okRes.json();
  assert.equal(media.bytes, payload.byteLength);
  assert.equal(media.content_type, 'image/png');
});

test('invalid JSON returns 400 and legitimate large changesets within 1 MiB succeed', async () => {
  const { env } = await setup();
  const badJsonRes = await worker.fetch(new Request('https://tree.test/api/tree/changesets', {
    method: 'POST',
    headers: { origin: 'https://tree.test', cookie: 'sid=alice', 'content-type': 'application/json' },
    body: '{not-json',
  }), env);
  assert.equal(badJsonRes.status, 400);
  assert.equal((await badJsonRes.json()).error, 'Request body is not valid JSON');

  // A legitimate changeset larger than 64 KiB (e.g. 50 people with 3,000-char notes = ~155 KiB) succeeds.
  const ops = Array.from({ length: 50 }, (_, i) => add(`p${i}`, { notes: 'x'.repeat(3000) }));
  const okRes = await worker.fetch(new Request('https://tree.test/api/tree/changesets', {
    method: 'POST',
    headers: { origin: 'https://tree.test', cookie: 'sid=alice', 'content-type': 'application/json' },
    body: JSON.stringify({ ops }),
  }), env);
  assert.equal(okRes.status, 201, await okRes.clone().text());
});

test('magic-link login emits token in URL fragment and verify issues a session cookie', async () => {
  const { sent, request } = await setup();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url) === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
      return new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return realFetch(url);
  };
  try {
    const loginRes = await request('/auth/login', {
      method: 'POST',
      body: { email: 'carol@example.com', turnstile: 'inert-test-token' },
    });
    assert.equal(loginRes.status, 200);
    assert.equal(sent.length, 1);

    const match = sent[0].text.match(/https:\/\/tree\.test\/auth[^\s]*/);
    assert.ok(match, 'expected sign-in URL in email text');
    const parsed = new URL(match[0]);
    assert.equal(parsed.pathname, '/auth');
    assert.equal(parsed.searchParams.get('token'), null);
    const fragmentToken = new URLSearchParams(parsed.hash.slice(1)).get('token');
    assert.ok(fragmentToken && fragmentToken.length >= 32, 'expected bearer token in URL fragment');

    const verifyRes = await request('/auth/verify', {
      method: 'POST',
      body: { token: fragmentToken },
    });
    assert.equal(verifyRes.status, 200);
    const setCookie = verifyRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /^sid=[^;]+;.*HttpOnly;.*Secure;/);
    const { user } = await verifyRes.json();
    assert.equal(user.email, 'carol@example.com');

    const replayRes = await request('/auth/verify', {
      method: 'POST',
      body: { token: fragmentToken },
    });
    assert.equal(replayRes.status, 400);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('json API responses include x-content-type-options nosniff and default no-store', async () => {
  const { request } = await setup();
  for (const [path, status, expectedCache] of [
    ['/config', 200, 'no-store'],
    ['/tree', 200, 'public, no-cache'],
    ['/tree/comment-counts', 200, 'public, no-cache'],
    ['/tree/comments', 200, 'public, no-cache'],
    ['/tree/changes', 200, 'no-store'],
    ['/me', 401, 'no-store'],
    ['/does-not-exist', 404, 'no-store'],
  ]) {
    const res = await request(path);
    assert.equal(res.status, status, `${path}: expected ${status}, got ${res.status}`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${path}: missing nosniff`);
    assert.equal(res.headers.get('cache-control'), expectedCache, `${path}: expected ${expectedCache}`);
  }
});

test('static assets define security headers, immutable vendor caching, and tree-shaken D3 subset', async () => {
  const headers = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');
  assert.match(headers, /^\s*Content-Security-Policy:\s*.+$/m);
  assert.match(headers, /^\s*X-Content-Type-Options:\s*nosniff$/m);
  assert.match(headers, /^\s*Referrer-Policy:\s*no-referrer$/m);
  assert.match(headers, /^\s*X-Frame-Options:\s*DENY$/m);
  assert.match(headers, /^\/vendor\/\*\r?\n\s+Cache-Control:\s*public, max-age=31536000, immutable$/m);

  const appJs = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const mapJs = readFileSync(new URL('../public/family-map/map.js', import.meta.url), 'utf8');
  assert.doesNotMatch(appJs, /cdn\.jsdelivr\.net/);
  assert.doesNotMatch(mapJs, /cdn\.jsdelivr\.net/);
  assert.match(appJs, /import \* as d3 from '\.\/vendor\/d3-custom-7\.9\.0\.esm\.min\.js';/);
  assert.match(mapJs, /import \* as d3 from '\.\.\/vendor\/d3-custom-7\.9\.0\.esm\.min\.js';/);

  const d3SubsetUrl = new URL('../public/vendor/d3-custom-7.9.0.esm.min.js', import.meta.url);
  assert.equal(existsSync(d3SubsetUrl), true);
  assert.equal(existsSync(new URL('../public/vendor/d3-7.9.0.LICENSE.txt', import.meta.url)), true);
  assert.equal(existsSync(new URL('../public/vendor/d3-7.9.0.esm.min.js', import.meta.url)), false);

  const rawBytes = readFileSync(d3SubsetUrl).byteLength;
  assert.ok(rawBytes < 100_000, `expected tree-shaken D3 subset under 100 KiB, got ${rawBytes} bytes`);

  const d3 = await import(d3SubsetUrl.href);
  assert.deepEqual(Object.keys(d3).sort(), [
    'create',
    'drag',
    'easeCubicInOut',
    'forceCollide',
    'forceLink',
    'forceManyBody',
    'forceSimulation',
    'forceX',
    'forceY',
    'hierarchy',
    'select',
    'transition',
    'zoom',
    'zoomIdentity',
    'zoomTransform',
  ]);
  assert.equal(typeof d3.select({}).transition, 'function', 'd3-transition must register selection.prototype.transition');
});
