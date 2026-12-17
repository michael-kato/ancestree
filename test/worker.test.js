import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';
import { database, register } from './database.js';

async function setup() {
  const DB = database();
  for (const id of ['alice', 'bob']) await register(DB, id);
  const env = { DB, MEDIA: { get: async (key) => ({ body: key, httpMetadata: { contentType: 'image/png' } }) } };
  return { DB, request: async (path, { user, method = 'GET', body, origin = 'https://tree.test' } = {}) => {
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
  assert.equal(tree.seq, 2);
  assert.equal(tree.comment_seq, 5);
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
