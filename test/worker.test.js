import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';
import * as S from '../store.js';
import { database, register } from './database.js';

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

async function setup({ db = database(), media } = {}) {
  const DB = db;
  for (const id of ['alice', 'bob']) await register(DB, id);
  const env = { DB, MEDIA: media || { get: async (key) => ({ body: key, httpMetadata: { contentType: 'image/png' } }) } };
  return { DB, env, request: async (path, { user, method = 'GET', body, origin = 'https://tree.test' } = {}) => {
    const headers = { origin, 'content-type': 'application/json' };
    if (user) headers.cookie = `sid=${user}`;
    return worker.fetch(new Request(`https://tree.test/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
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
