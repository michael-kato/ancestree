import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { TreeCoordinator } from '../worker.js';
import { ValidationIndex } from '../coordinator.js';
import * as S from '../store.js';
import * as T from '../public/tree.js';
import { database, register } from './database.js';

function createDurableObjectNamespace(env) {
  const instances = new Map();
  return {
    idFromName(name) {
      return name;
    },
    get(id) {
      if (!instances.has(id)) instances.set(id, new TreeCoordinator(null, env));
      return instances.get(id);
    },
    instances,
  };
}

async function setupWithDO({ db = database() } = {}) {
  for (const id of ['alice', 'bob']) await register(db, id);
  const env = { DB: db, MEDIA: { get: async () => null } };
  env.TREE_COORDINATOR = createDurableObjectNamespace(env);
  const request = (path, { user, method = 'GET', body, origin = 'https://tree.test' } = {}) => {
    const headers = { origin, 'content-type': 'application/json' };
    if (user) headers.cookie = `sid=${user}`;
    return worker.fetch(
      new Request(`https://tree.test/api${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
    );
  };
  return { db, env, request, coordinator: () => env.TREE_COORDINATOR.get('human') };
}

function captureOutcome(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (e) {
    return { ok: false, name: e.constructor.name, message: e.message };
  }
}

function checkParity(state, ops, userId, label) {
  const refOut = captureOutcome(() => T.validate(state, ops, userId));
  const rows = [...state.entities.values()].map((e) => ({
    id: e.id,
    kind: e.kind,
    rev: e.rev,
    data: JSON.stringify(e.data),
    deleted: e.deleted ? 1 : 0,
    created_by: e.created_by,
  }));
  const idx = ValidationIndex.fromRows(state.seq, rows);
  const doOut = captureOutcome(() => {
    const { revs, deletedPersonIds } = idx.prepare(ops, userId);
    // Simulate point-lookup of deleted person data just as TreeCoordinator does.
    for (const id of deletedPersonIds) {
      const r = revs.find((x) => x.entity_id === id);
      r.data = state.entities.get(id).data;
    }
    return revs;
  });

  assert.equal(doOut.ok, refOut.ok, `${label}: ok mismatch (${JSON.stringify(doOut)} vs ${JSON.stringify(refOut)})`);
  if (refOut.ok) {
    assert.deepEqual(doOut.value, refOut.value, `${label}: revisions mismatch`);
  } else {
    assert.equal(doOut.name, refOut.name, `${label}: error class mismatch`);
    assert.equal(doOut.message, refOut.message, `${label}: error message mismatch`);
  }
  return refOut;
}

const personRow = (id, { rev = 1, deleted = 0, created_by = 'alice', data = {} } = {}) => ({
  id,
  kind: 'person',
  rev,
  deleted,
  created_by,
  data: T.clean('person', { given: id, ...data }),
});

const parentRow = (id, parent, child, { type = 'birth', rev = 1, deleted = 0, created_by = 'alice' } = {}) => ({
  id,
  kind: 'parent',
  rev,
  deleted,
  created_by,
  data: T.clean('parent', { parent, child, type }),
});

const partnerRow = (id, a, b, { type = 'married', rev = 1, deleted = 0, created_by = 'alice', from = '', to = '' } = {}) => ({
  id,
  kind: 'partner',
  rev,
  deleted,
  created_by,
  data: T.clean('partner', { a, b, type, from, to }),
});

test('parity: person edits, locks, tombstones, deletions, duplicates, birth parents, and cycles', () => {
  const base = T.fromRows(10, [
    personRow('p1', { created_by: 'alice', data: { given: 'Ada', surname: 'Lovelace', notes: 'x'.repeat(3000) } }),
    personRow('p2', { created_by: 'alice', data: { given: 'Charles', locked: true } }),
    personRow('p3', { created_by: 'bob', data: { given: 'Grace' } }),
    personRow('p4', { created_by: 'alice', data: { given: 'Alan' } }),
    personRow('p5', { created_by: 'alice', deleted: 1, data: { given: 'DeletedOpen' } }),
    personRow('p6', { created_by: 'alice', deleted: 1, data: { given: 'DeletedLocked', locked: true } }),
    parentRow('e1', 'p1', 'p3', { type: 'birth' }),
    parentRow('e2', 'p2', 'p3', { type: 'birth' }),
    partnerRow('m1', 'p1', 'p2'),
  ]);

  // Basic auth & input errors
  checkParity(base, [{ id: 'n1', kind: 'person', base_rev: 0, data: { given: 'New' } }], null, 'missing userId');
  checkParity(base, [], 'alice', 'empty ops');
  checkParity(base, Array.from({ length: 201 }, (_, i) => ({ id: `x${i}`, kind: 'person', base_rev: 0, data: { given: 'X' } })), 'alice', 'too many ops');
  checkParity(base, [{ id: 'p1', base_rev: 1, data: { given: 'A' } }, { id: 'p1', base_rev: 1, data: { given: 'B' } }], 'alice', 'duplicate op id');
  checkParity(base, [{ id: 'p1', kind: 'parent', base_rev: 1, data: { parent: 'p1', child: 'p3' } }], 'alice', 'kind mismatch');
  checkParity(base, [{ id: 'missing', kind: 'person', base_rev: 0, deleted: true }], 'alice', 'delete nonexistent');

  // Stale base_rev Conflict messages (person displayName vs relationship fallback vs new id)
  checkParity(base, [{ id: 'p1', base_rev: 0, data: { given: 'Stale' } }], 'bob', 'stale person rev');
  checkParity(base, [{ id: 'e1', base_rev: 0, data: { parent: 'p1', child: 'p3' } }], 'bob', 'stale edge rev');
  checkParity(base, [{ id: 'new_one', kind: 'person', base_rev: 1, data: { given: 'New' } }], 'bob', 'nonzero base_rev for new entity');

  // Person edits and no-op detection (with large notes omitted from ValidationIndex)
  checkParity(base, [{ id: 'p1', base_rev: 1, data: { given: 'Ada', surname: 'Lovelace', notes: 'x'.repeat(3000) } }], 'bob', 'exact no-op with large notes');
  checkParity(base, [{ id: 'p1', base_rev: 1, data: { given: 'Ada', surname: 'Lovelace', notes: 'x'.repeat(2999) + 'y' } }], 'bob', 'notes-only edit detected via hash');
  checkParity(base, [{ id: 'p1', base_rev: 1, data: { given: 'Augusta', surname: 'Lovelace' } }], 'bob', 'valid unlocked person edit');

  // Locks
  checkParity(base, [{ id: 'p2', base_rev: 1, data: { given: 'Hack', locked: true } }], 'bob', 'edit locked person by non-creator');
  checkParity(base, [{ id: 'p2', base_rev: 1, deleted: true }], 'bob', 'delete locked person by non-creator');
  checkParity(base, [{ id: 'p1', base_rev: 1, data: { given: 'Ada', locked: true } }], 'bob', 'lock unlocked person by non-creator');
  checkParity(base, [{ id: 'p2', base_rev: 1, data: { given: 'Charles', locked: false } }], 'alice', 'unlock by creator');
  checkParity(base, [{ id: 'e2', base_rev: 1, deleted: true }], 'bob', 'delete edge touching locked person by non-creator');
  checkParity(base, [{ id: 'e2', base_rev: 1, data: { parent: 'p4', child: 'p3' } }], 'bob', 'move edge off locked person by non-creator');
  checkParity(base, [{ id: 'e_new', kind: 'parent', base_rev: 0, data: { parent: 'p2', child: 'p4' } }], 'bob', 'create edge to locked person by non-creator');
  checkParity(base, [{ id: 'e_new', kind: 'parent', base_rev: 0, data: { parent: 'p2', child: 'p4' } }], 'alice', 'create edge to locked person by creator');

  // Tombstone restores & deletions
  checkParity(base, [{ id: 'p5', base_rev: 1, data: { given: 'Restored' } }], 'bob', 'restore unlocked tombstone by non-creator');
  checkParity(base, [{ id: 'p6', base_rev: 1, data: { given: 'Restored', locked: true } }], 'bob', 'restore locked tombstone by non-creator');
  checkParity(base, [{ id: 'p6', base_rev: 1, data: { given: 'Restored', locked: false } }], 'alice', 'restore locked tombstone by creator');
  checkParity(base, [{ id: 'p5', base_rev: 1, deleted: true }], 'bob', 'delete already-deleted open person is no-op');
  checkParity(base, [{ id: 'p6', base_rev: 1, deleted: true }], 'bob', 'delete already-deleted locked person is Forbidden');
  checkParity(base, [{ id: 'p1', base_rev: 1, deleted: true }], 'alice', 'delete person with live incident edge fails');
  checkParity(base, [
    { id: 'p1', base_rev: 1, deleted: true },
    { id: 'e1', base_rev: 1, deleted: true },
    { id: 'm1', base_rev: 1, deleted: true },
  ], 'alice', 'delete person together with all incident edges succeeds');
  checkParity(base, [
    { id: 'p5', base_rev: 1, data: { given: 'Back' } },
    { id: 'e_back', kind: 'parent', base_rev: 0, data: { parent: 'p5', child: 'p4' } },
  ], 'alice', 'restore tombstone and link in same batch');

  // Self-links & duplicate edges
  checkParity(base, [{ id: 'e_self', kind: 'parent', base_rev: 0, data: { parent: 'p4', child: 'p4' } }], 'alice', 'self parent link');
  checkParity(base, [{ id: 'm_self', kind: 'partner', base_rev: 0, data: { a: 'p4', b: 'p4' } }], 'alice', 'self partner link');
  checkParity(base, [{ id: 'e_dup', kind: 'parent', base_rev: 0, data: { parent: 'p1', child: 'p3' } }], 'alice', 'duplicate parent edge');
  checkParity(base, [{ id: 'm_dup', kind: 'partner', base_rev: 0, data: { a: 'p2', b: 'p1' } }], 'alice', 'duplicate partner edge reversed');
  checkParity(base, [
    { id: 'e1', base_rev: 1, deleted: true },
    { id: 'e1_new', kind: 'parent', base_rev: 0, data: { parent: 'p1', child: 'p3', type: 'adoptive' } },
  ], 'alice', 'replace parent edge with same endpoints in one batch');

  // Birth parent limits
  checkParity(base, [{ id: 'e3', kind: 'parent', base_rev: 0, data: { parent: 'p4', child: 'p3', type: 'birth' } }], 'alice', 'third birth parent rejected');
  checkParity(base, [{ id: 'e3', kind: 'parent', base_rev: 0, data: { parent: 'p4', child: 'p3', type: 'adoptive' } }], 'alice', 'adoptive third parent allowed');
  checkParity(base, [
    { id: 'e1', base_rev: 1, data: { parent: 'p1', child: 'p3', type: 'adoptive' } },
    { id: 'e3', kind: 'parent', base_rev: 0, data: { parent: 'p4', child: 'p3', type: 'birth' } },
  ], 'alice', 'swap birth to adoptive and add new birth parent allowed');

  // Ancestor cycles (direct, multi-hop, multi-op, and edge reversal)
  checkParity(base, [{ id: 'e_cyc', kind: 'parent', base_rev: 0, data: { parent: 'p3', child: 'p1', type: 'birth' } }], 'alice', '2-node parent cycle');
  checkParity(base, [
    { id: 'e_a', kind: 'parent', base_rev: 0, data: { parent: 'p3', child: 'p4', type: 'birth' } },
    { id: 'e_b', kind: 'parent', base_rev: 0, data: { parent: 'p4', child: 'p1', type: 'birth' } },
  ], 'alice', '3-node cycle created in single changeset');
  checkParity(base, [
    { id: 'e1', base_rev: 1, deleted: true },
    { id: 'e_rev', kind: 'parent', base_rev: 0, data: { parent: 'p3', child: 'p1', type: 'birth' } },
  ], 'alice', 'reversing parent edge in same changeset allowed');
});

test('parity: deep ancestor cycle detection matches full-graph Kahn sort', () => {
  const rows = [];
  for (let i = 0; i < 40; i++) {
    rows.push(personRow(`p${i}`));
    if (i > 0) rows.push(parentRow(`e${i}`, `p${i - 1}`, `p${i}`));
  }
  const deep = T.fromRows(1, rows);
  checkParity(deep, [{ id: 'e_loop', kind: 'parent', base_rev: 0, data: { parent: 'p39', child: 'p0' } }], 'alice', '40-hop ancestor cycle');
  checkParity(deep, [{ id: 'e_ok', kind: 'parent', base_rev: 0, data: { parent: 'p0', child: 'p39', type: 'adoptive' } }], 'alice', '40-hop non-cycle shortcut');
});

test('compact memory: omits large notes in memory while preserving them on delete in D1', async () => {
  const { db, request, coordinator } = await setupWithDO();
  const bigNotes = 'N'.repeat(4000);

  const created = await request('/tree/changesets', {
    user: 'alice',
    method: 'POST',
    body: { ops: [{ id: 'p1', kind: 'person', base_rev: 0, data: { given: 'Ada', notes: bigNotes } }] },
  });
  assert.equal(created.status, 201);

  const entry = coordinator().index.entities.get('p1');
  assert.equal(entry.given, 'Ada');
  assert.equal('notes' in entry, false, 'large notes must not be retained in ValidationIndex');

  // Deleting p1 must still preserve full notes in D1 revision and entity tables.
  const deleted = await request('/tree/changesets', {
    user: 'alice',
    method: 'POST',
    body: { ops: [{ id: 'p1', base_rev: 1, deleted: true }] },
  });
  assert.equal(deleted.status, 201);
  const { changeset } = await deleted.json();
  assert.equal(changeset.ops[0].data.notes, bigNotes);

  const saved = await S.entityData(db, 'human', 'p1');
  assert.equal(saved.notes, bigNotes);
});

test('warm commits perform zero full-table entity reads from D1', async () => {
  const db = database();
  let entityFullReads = 0;
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const stmt = origPrepare(sql);
    if (/SELECT\s+.*FROM\s+entity\s+WHERE\s+tree_id\s*=\s*\?$/i.test(sql.trim())) {
      const origAll = stmt.all.bind(stmt);
      stmt.all = async () => {
        entityFullReads++;
        return origAll();
      };
    }
    return stmt;
  };

  const { request } = await setupWithDO({ db });
  // Cold start: 1 full entity read during hydration.
  const r1 = await request('/tree/changesets', {
    user: 'alice',
    method: 'POST',
    body: { ops: [{ id: 'p1', kind: 'person', base_rev: 0, data: { given: 'One' } }] },
  });
  assert.equal(r1.status, 201);
  assert.equal(entityFullReads, 1);

  // Warm commits (valid edits + rejected invalid/conflict/forbidden edits): 0 additional entity reads.
  entityFullReads = 0;
  assert.equal((await request('/tree/changesets', {
    user: 'bob',
    method: 'POST',
    body: { ops: [{ id: 'p1', base_rev: 1, data: { given: 'Two' } }] },
  })).status, 201);
  assert.equal((await request('/tree/changesets', {
    user: 'bob',
    method: 'POST',
    body: { ops: [{ id: 'p1', base_rev: 1, data: { given: 'Stale' } }] },
  })).status, 409);
  assert.equal((await request('/tree/changesets', {
    user: 'alice',
    method: 'POST',
    body: { ops: [{ id: 'p2', kind: 'person', base_rev: 0, data: { given: 'Three' } }] },
  })).status, 201);
  assert.equal(entityFullReads, 0, 'warm commits must perform zero full-table D1 entity reads');
});

test('fault injection: failed D1 batch leaves index uncorrupted and stale seq triggers re-hydration', async () => {
  const db = database();
  let failNextBatch = false;
  const origBatch = db.batch.bind(db);
  db.batch = async (stmts) => {
    if (failNextBatch) {
      failNextBatch = false;
      throw new Error('D1 transient write error');
    }
    return origBatch(stmts);
  };

  const { request, coordinator } = await setupWithDO({ db });

  // Seed person p1.
  assert.equal((await request('/tree/changesets', {
    user: 'alice',
    method: 'POST',
    body: { ops: [{ id: 'p1', kind: 'person', base_rev: 0, data: { given: 'Initial' } }] },
  })).status, 201);

  // Inject D1 batch failure: commit must return 500 and NOT advance rev in memory or D1.
  failNextBatch = true;
  const failed = await request('/tree/changesets', {
    user: 'bob',
    method: 'POST',
    body: { ops: [{ id: 'p1', base_rev: 1, data: { given: 'ShouldNotCommit' } }] },
  });
  assert.equal(failed.status, 500);
  assert.equal(coordinator().index, null, 'write error invalidates index for clean re-hydration');

  // Next edit with base_rev: 1 must succeed cleanly after re-hydrating from D1.
  const recovered = await request('/tree/changesets', {
    user: 'bob',
    method: 'POST',
    body: { ops: [{ id: 'p1', base_rev: 1, data: { given: 'Recovered' } }] },
  });
  assert.equal(recovered.status, 201);
  assert.equal((await recovered.json()).changeset.ops[0].rev, 2);

  // Simulate an external writer directly updating D1 bypassing the DO (causing a stale seq).
  const externalRev = T.validate(
    T.fromRows(2, await S.entities(db, 'human')),
    [{ id: 'p_ext', kind: 'person', base_rev: 0, data: { given: 'External' } }],
    'alice',
  );
  assert.equal(await S.writeChangeset(db, 'human', 2, 'alice', 'External write', externalRev, Date.now()), 3);

  // DO still holds seq=2 in memory; commit must detect stale seq, re-hydrate from D1, and commit at seq=4.
  const afterStale = await request('/tree/changesets', {
    user: 'bob',
    method: 'POST',
    body: { ops: [{ id: 'p1', base_rev: 2, data: { given: 'AfterRehydrate' } }] },
  });
  assert.equal(afterStale.status, 201);
  const body = await afterStale.json();
  assert.equal(body.changeset.seq, 4);
  assert.equal(coordinator().index.entities.has('p_ext'), true, 're-hydration loaded externally written entity');
});

test('concurrency: parallel disjoint edits and comments commit sequentially with zero 503 retries', async () => {
  const { db, request } = await setupWithDO();

  // Seed 25 disjoint people in one initial batch.
  const seedOps = Array.from({ length: 25 }, (_, i) => ({
    id: `p${i}`,
    kind: 'person',
    base_rev: 0,
    data: { given: `Person ${i}` },
  }));
  assert.equal((await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: seedOps } })).status, 201);

  // Submit 25 parallel disjoint person edits + 5 parallel comments concurrently.
  const editPromises = Array.from({ length: 25 }, (_, i) =>
    request('/tree/changesets', {
      user: i % 2 === 0 ? 'alice' : 'bob',
      method: 'POST',
      body: { ops: [{ id: `p${i}`, base_rev: 1, data: { given: `Updated ${i}` } }] },
    }),
  );
  const commentPromises = Array.from({ length: 5 }, (_, i) =>
    request('/tree/comments', {
      user: i % 2 === 0 ? 'alice' : 'bob',
      method: 'POST',
      body: { body: `Concurrent comment ${i}` },
    }),
  );

  const responses = await Promise.all([...editPromises, ...commentPromises]);
  for (const res of responses) {
    assert.equal(res.status, 201, `expected 201, got ${res.status}: ${await res.clone().text()}`);
  }

  // Verify final seq is 1 (seed) + 25 (edits) = 26 and comment_seq is 5 with no gaps or lost writes.
  const tree = await S.sharedTree(db);
  assert.equal(tree.seq, 26);
  assert.equal(tree.comment_seq, 5);
  const snapshot = await S.entities(db, 'human');
  for (let i = 0; i < 25; i++) {
    const p = snapshot.find((e) => e.id === `p${i}`);
    assert.equal(p.rev, 2);
    assert.equal(p.data.given, `Updated ${i}`);
  }
});

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

test('comment mutations bypass TreeCoordinator and never block or wait on tree commits', async () => {
  const base = database();
  let commitPause = null;
  let commitPaused = null;
  let commentPause = null;
  let pausedComments = 0;
  let commentPausedReady = null;
  let commentPausedTarget = 0;

  const db = {
    sqlite: base.sqlite,
    prepare(sql) {
      const stmt = base.prepare(sql);
      if (/SELECT\s+.*FROM\s+entity\s+WHERE\s+tree_id\s*=\s*\?$/i.test(sql.trim())) {
        const origAll = stmt.all.bind(stmt);
        stmt.all = async () => {
          if (commitPause) {
            commitPaused?.resolve();
            await commitPause.promise;
          }
          return origAll();
        };
      }
      return {
        _raw: stmt,
        _sql: sql,
        bind(...values) { stmt.bind(...values); return this; },
        first() { return stmt.first(); },
        all() { return stmt.all(); },
        run() { return stmt.run(); },
      };
    },
    async batch(statements) {
      const isCommentBatch = statements.some((s) => /\bcomment\b/i.test(s._sql || ''));
      if (isCommentBatch && commentPause) {
        pausedComments++;
        if (pausedComments >= commentPausedTarget) commentPausedReady?.resolve();
        await commentPause.promise;
      }
      return base.batch(statements.map((s) => s._raw || s));
    },
  };

  const { env, request, coordinator } = await setupWithDO({ db });
  let doGetCalls = 0;
  const origGet = env.TREE_COORDINATOR.get.bind(env.TREE_COORDINATOR);
  env.TREE_COORDINATOR.get = (id) => {
    doGetCalls++;
    return origGet(id);
  };

  // 1. TreeCoordinator no longer exposes /comments routes.
  const coord = origGet('human');
  for (const method of ['POST', 'PATCH', 'DELETE']) {
    const r = await coord.fetch(new Request('https://tree-coordinator/comments', {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }));
    assert.equal(r.status, 404, `TreeCoordinator ${method} /comments should return 404`);
  }

  // 2. While a cold-start commit is paused inside TreeCoordinator, POST/PATCH/DELETE comments all complete without waiting.
  commitPause = deferred();
  commitPaused = deferred();
  const coldCommitPromise = request('/tree/changesets', {
    user: 'alice',
    method: 'POST',
    body: { ops: [{ id: 'p1', kind: 'person', base_rev: 0, data: { given: 'Ada' } }] },
  });
  await commitPaused.promise;

  doGetCalls = 0;
  const created = await request('/tree/comments', { user: 'bob', method: 'POST', body: { body: 'First' } });
  assert.equal(created.status, 201);
  const { comment } = await created.json();
  assert.equal((await request(`/tree/comments/${comment.id}`, { user: 'bob', method: 'PATCH', body: { body: 'Edited' } })).status, 200);
  assert.equal((await request(`/tree/comments/${comment.id}`, { user: 'bob', method: 'DELETE' })).status, 200);
  assert.equal(doGetCalls, 0, 'comment routes must not call TREE_COORDINATOR');

  commitPause.resolve();
  commitPause = null;
  assert.equal((await coldCommitPromise).status, 201);

  // 3. While a burst of concurrent comments is paused in flight, a warm commit completes without waiting.
  commentPause = deferred();
  commentPausedReady = deferred();
  pausedComments = 0;
  commentPausedTarget = 5;
  const burstPromises = Array.from({ length: 5 }, (_, i) =>
    request('/tree/comments', {
      user: i % 2 === 0 ? 'alice' : 'bob',
      method: 'POST',
      body: { body: `Burst ${i}` },
    }),
  );
  await commentPausedReady.promise;

  let warmCommitDone = false;
  const warmCommit = await request('/tree/changesets', {
    user: 'alice',
    method: 'POST',
    body: { ops: [{ id: 'p1', base_rev: 1, data: { given: 'Ada Updated' } }] },
  });
  warmCommitDone = true;
  assert.equal(warmCommit.status, 201);
  assert.equal(warmCommitDone, true);

  commentPause.resolve();
  commentPause = null;
  const burstResponses = await Promise.all(burstPromises);
  for (const r of burstResponses) assert.equal(r.status, 201);

  const tree = await S.sharedTree(base);
  assert.equal(tree.seq, 2);
  assert.equal(tree.comment_seq, 8); // 3 (post/patch/delete) + 5 (burst)
  assert.equal(coordinator().index.seq, 2);
});

test('concurrency: parallel tree commits and parallel comment add/edit/delete mutations have zero 503 retries and exact seqs', async () => {
  const { db, request } = await setupWithDO();

  const seedOps = Array.from({ length: 20 }, (_, i) => ({
    id: `p${i}`,
    kind: 'person',
    base_rev: 0,
    data: { given: `Person ${i}` },
  }));
  assert.equal((await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: seedOps } })).status, 201);

  const editableIds = [];
  const deletableIds = [];
  for (let i = 0; i < 5; i++) {
    const r1 = await request('/tree/comments', { user: 'alice', method: 'POST', body: { body: `Edit me ${i}` } });
    assert.equal(r1.status, 201);
    editableIds.push((await r1.json()).comment.id);

    const r2 = await request('/tree/comments', { user: 'bob', method: 'POST', body: { body: `Delete me ${i}` } });
    assert.equal(r2.status, 201);
    deletableIds.push((await r2.json()).comment.id);
  }

  const commitPromises = Array.from({ length: 20 }, (_, i) =>
    request('/tree/changesets', {
      user: i % 2 === 0 ? 'alice' : 'bob',
      method: 'POST',
      body: { ops: [{ id: `p${i}`, base_rev: 1, data: { given: `Edited ${i}` } }] },
    }),
  );
  const addPromises = Array.from({ length: 10 }, (_, i) =>
    request('/tree/comments', {
      user: i % 2 === 0 ? 'alice' : 'bob',
      method: 'POST',
      body: { body: `New ${i}` },
    }),
  );
  const editPromises = editableIds.map((id, i) =>
    request(`/tree/comments/${id}`, {
      user: 'alice',
      method: 'PATCH',
      body: { body: `Edited body ${i}` },
    }),
  );
  const deletePromises = deletableIds.map((id) =>
    request(`/tree/comments/${id}`, {
      user: 'bob',
      method: 'DELETE',
    }),
  );

  const [commitRes, addRes, editRes, deleteRes] = await Promise.all([
    Promise.all(commitPromises),
    Promise.all(addPromises),
    Promise.all(editPromises),
    Promise.all(deletePromises),
  ]);

  for (const r of commitRes) assert.equal(r.status, 201, await r.clone().text());
  for (const r of addRes) assert.equal(r.status, 201, await r.clone().text());
  for (const r of editRes) assert.equal(r.status, 200, await r.clone().text());
  for (const r of deleteRes) assert.equal(r.status, 200, await r.clone().text());

  // Final seq: 1 (seed) + 20 (edits) = 21; final comment_seq: 10 (seed) + 10 (adds) + 5 (edits) + 5 (deletes) = 30.
  const tree = await S.sharedTree(db);
  assert.equal(tree.seq, 21);
  assert.equal(tree.comment_seq, 30);

  const allComments = await S.commentsSince(db, 'human', 0, 100);
  assert.equal(allComments.length, 20);
  const seqs = allComments.map((c) => c.seq);
  assert.equal(new Set(seqs).size, 20, 'every comment row must have a unique seq');
  for (let i = 1; i < seqs.length; i++) {
    assert.ok(seqs[i] > seqs[i - 1], 'commentsSince must be strictly monotonic');
  }
  assert.equal(seqs[seqs.length - 1], 30);

  const byId = new Map(allComments.map((c) => [c.id, c]));
  for (let i = 0; i < 5; i++) {
    assert.equal(byId.get(editableIds[i]).body, `Edited body ${i}`);
    assert.ok(byId.get(editableIds[i]).edited_at > 0);
    assert.ok(byId.get(deletableIds[i]).deleted_at > 0);
    assert.equal(byId.get(deletableIds[i]).body, '');
  }
});

test('multi-person delete batches entity reads into 1 round-trip instead of K sequential queries', async () => {
  for (const count of [20, 100, 200]) {
    const db = database();
    let sequentialEntityDataReads = 0;
    let batchedEntityDataReadRoundTrips = 0;
    let maxBindParams = 0;

    const origPrepare = db.prepare.bind(db);
    const origBatch = db.batch.bind(db);

    db.prepare = (sql) => {
      const stmt = origPrepare(sql);
      const isSingleEntityData = /SELECT\s+data\s+FROM\s+entity\b/i.test(sql);
      const isBatchEntityData = /SELECT\s+id,\s*data\s+FROM\s+entity\b/i.test(sql);
      stmt._isBatchEntityData = isBatchEntityData;
      const origBind = stmt.bind.bind(stmt);
      stmt.bind = (...values) => {
        if (isBatchEntityData) maxBindParams = Math.max(maxBindParams, values.length);
        return origBind(...values);
      };
      if (isSingleEntityData) {
        const origFirst = stmt.first.bind(stmt);
        stmt.first = async () => {
          sequentialEntityDataReads++;
          return origFirst();
        };
      }
      return stmt;
    };

    db.batch = async (stmts) => {
      if (stmts.some((s) => s._isBatchEntityData)) {
        batchedEntityDataReadRoundTrips++;
      }
      return origBatch(stmts);
    };

    const { request, coordinator } = await setupWithDO({ db });

    // Seed `count` people with distinct notes.
    const seedOps = Array.from({ length: count }, (_, i) => ({
      id: `p${i}`,
      kind: 'person',
      base_rev: 0,
      data: { given: `Person ${i}`, notes: `Notes-${i}-${'x'.repeat(200)}` },
    }));
    const seeded = await request('/tree/changesets', {
      user: 'alice',
      method: 'POST',
      body: { ops: seedOps },
    });
    assert.equal(seeded.status, 201);

    sequentialEntityDataReads = 0;
    batchedEntityDataReadRoundTrips = 0;
    maxBindParams = 0;

    const deleteOps = Array.from({ length: count }, (_, i) => ({
      id: `p${i}`,
      base_rev: 1,
      deleted: true,
    }));
    const deleted = await request('/tree/changesets', {
      user: 'alice',
      method: 'POST',
      body: { ops: deleteOps },
    });
    assert.equal(deleted.status, 201);

    assert.equal(
      sequentialEntityDataReads,
      0,
      `K=${count}: expected 0 sequential SELECT data FROM entity queries, got ${sequentialEntityDataReads}`,
    );
    assert.equal(
      batchedEntityDataReadRoundTrips,
      1,
      `K=${count}: expected 1 batched entity read round-trip, got ${batchedEntityDataReadRoundTrips}`,
    );
    assert.ok(maxBindParams <= 100, `K=${count}: expected <= 100 bind params, got ${maxBindParams}`);

    const { changeset } = await deleted.json();
    assert.equal(changeset.ops.length, count);
    assert.equal(changeset.ops[0].data.notes, `Notes-0-${'x'.repeat(200)}`);
    assert.equal(changeset.ops[count - 1].data.notes, `Notes-${count - 1}-${'x'.repeat(200)}`);

    // Notes remain omitted from ValidationIndex while preserved in D1 entity and revision tables.
    const idxEntry = coordinator().index.entities.get('p0');
    assert.equal(idxEntry.deleted, 1);
    assert.equal('notes' in idxEntry, false);
    const saved = await S.entityData(db, 'human', 'p0');
    assert.equal(saved.notes, `Notes-0-${'x'.repeat(200)}`);
    const revRow = db.sqlite.prepare(
      'SELECT data FROM revision WHERE tree_id = ? AND entity_id = ? AND rev = ?',
    ).get('human', 'p0', 2);
    assert.equal(JSON.parse(revRow.data).notes, `Notes-0-${'x'.repeat(200)}`);
  }
});

test('deleting a person missing from D1 invalidates index and returns HTTP 409 Conflict', async () => {
  const { db, request, coordinator } = await setupWithDO();

  const seeded = await request('/tree/changesets', {
    user: 'alice',
    method: 'POST',
    body: {
      ops: [
        { id: 'p1', kind: 'person', base_rev: 0, data: { given: 'Ada' } },
        { id: 'p2', kind: 'person', base_rev: 0, data: { given: 'Charles' } },
      ],
    },
  });
  assert.equal(seeded.status, 201);
  assert.ok(coordinator().index);

  // Simulate an external writer removing p2 from D1 bypassing the DO.
  db.sqlite.prepare('DELETE FROM entity WHERE tree_id = ? AND id = ?').run('human', 'p2');

  const res = await request('/tree/changesets', {
    user: 'alice',
    method: 'POST',
    body: {
      ops: [
        { id: 'p1', base_rev: 1, deleted: true },
        { id: 'p2', base_rev: 1, deleted: true },
      ],
    },
  });
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.conflict, true);
  assert.match(body.error, /p2 was changed by someone else/);
  assert.equal(coordinator().index, null, 'missing deleted person must invalidate cached index');
});

test('slim hydration skips JSON.parse for hashed live rows and all soft-deleted rows while preserving validation parity', async () => {
  const { db, env, request, coordinator } = await setupWithDO();
  const bigNotes = 'Bio '.repeat(500);

  // Seed live person, locked person, partner edge, and a soft-deleted locked person.
  assert.equal((await request('/tree/changesets', {
    user: 'alice',
    method: 'POST',
    body: {
      ops: [
        { id: 'p1', kind: 'person', base_rev: 0, data: { given: 'Ada', surname: 'Lovelace', notes: bigNotes } },
        { id: 'p2', kind: 'person', base_rev: 0, data: { given: 'Charles', surname: 'Babbage', locked: true, notes: bigNotes } },
        { id: 'm1', kind: 'partner', base_rev: 0, data: { a: 'p1', b: 'p2', type: 'married', from: '1840' } },
      ],
    },
  })).status, 201);

  assert.equal((await request('/tree/changesets', {
    user: 'alice',
    method: 'POST',
    body: {
      ops: [
        { id: 'p2', base_rev: 1, deleted: true },
        { id: 'm1', base_rev: 1, deleted: true },
      ],
    },
  })).status, 201);

  // Hydrate a fresh coordinator from slim SQLite rows and verify zero JSON.parse calls occur.
  const rows = await S.entityRows(db, 'human');
  assert.equal(rows.every((r) => r.data === null), true, 'all hashed live and deleted rows should omit raw JSON data');

  const origParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = (...args) => {
    parseCalls++;
    return origParse(...args);
  };
  let hydrated;
  try {
    hydrated = ValidationIndex.fromRows(2, rows);
  } finally {
    JSON.parse = origParse;
  }
  assert.equal(parseCalls, 0, 'fromRows must not call JSON.parse when data_hash is present or row is deleted');
  assert.equal(hydrated.entities.get('p2').dataHash, null, 'deleted row must not compute dataHash');
  assert.equal(hydrated.entities.get('m1').dataHash, null, 'deleted edge must not compute dataHash');

  // Verify cold-start coordinator still enforces no-op detection (via persisted data_hash),
  // conflict display names, deleted locked-person access checks, and tombstone restores.
  env.TREE_COORDINATOR.instances.clear();
  const noop = await request('/tree/changesets', {
    user: 'bob',
    method: 'POST',
    body: { ops: [{ id: 'p1', base_rev: 1, data: { given: 'Ada', surname: 'Lovelace', notes: bigNotes } }] },
  });
  assert.equal(noop.status, 400);
  assert.equal((await noop.json()).error, 'Nothing changed');

  const notesEdit = await request('/tree/changesets', {
    user: 'bob',
    method: 'POST',
    body: { ops: [{ id: 'p1', base_rev: 1, data: { given: 'Ada', surname: 'Lovelace', notes: `${bigNotes}!` } }] },
  });
  assert.equal(notesEdit.status, 201);

  const staleConflict = await request('/tree/changesets', {
    user: 'bob',
    method: 'POST',
    body: { ops: [{ id: 'p1', base_rev: 1, data: { given: 'Stale' } }] },
  });
  assert.equal(staleConflict.status, 409);
  assert.match((await staleConflict.json()).error, /Ada Lovelace/);

  const forbiddenRestore = await request('/tree/changesets', {
    user: 'bob',
    method: 'POST',
    body: { ops: [{ id: 'p2', base_rev: 2, data: { given: 'Charles', surname: 'Babbage', locked: true } }] },
  });
  assert.equal(forbiddenRestore.status, 403);

  const creatorRestore = await request('/tree/changesets', {
    user: 'alice',
    method: 'POST',
    body: { ops: [{ id: 'p2', base_rev: 2, data: { given: 'Charles', surname: 'Babbage', locked: false } }] },
  });
  assert.equal(creatorRestore.status, 201);
  assert.equal(coordinator().index.entities.get('p1').given, 'Ada');
});

test('legacy live rows with NULL data_hash fall back to JSON.parse hashing and backfill on subsequent writes', async () => {
  const { db, request } = await setupWithDO();

  // Simulate a pre-0005 / 0003_shared_tree.sql row with non-canonical key order and NULL data_hash,
  // plus a canonical live row with NULL data_hash.
  const canonicalData = JSON.stringify(T.clean('person', { given: 'Grace', surname: 'Hopper', notes: 'Compiler pioneer' }));
  const reorderedData = '{"surname":"Turing","given":"Alan","nickname":"","birth_place":"","notes":"Legacy key order","sex":"","birth":"","death":"","photo":"","locked":false}';
  db.sqlite.prepare(
    'INSERT INTO entity (tree_id, id, kind, rev, data, data_hash, deleted, created_seq, seq, created_by) VALUES (?, ?, ?, ?, ?, NULL, 0, 1, 1, ?)',
  ).run('human', 'p_canon', 'person', 1, canonicalData, 'alice');
  db.sqlite.prepare(
    'INSERT INTO entity (tree_id, id, kind, rev, data, data_hash, deleted, created_seq, seq, created_by) VALUES (?, ?, ?, ?, ?, NULL, 0, 1, 1, ?)',
  ).run('human', 'p_reordered', 'person', 1, reorderedData, 'alice');
  db.sqlite.prepare("UPDATE tree SET seq = 1 WHERE id = 'human'").run();

  // Exact no-op on canonical legacy row must be detected via fallback hash.
  const noop = await request('/tree/changesets', {
    user: 'bob',
    method: 'POST',
    body: { ops: [{ id: 'p_canon', base_rev: 1, data: { given: 'Grace', surname: 'Hopper', notes: 'Compiler pioneer' } }] },
  });
  assert.equal(noop.status, 400);
  assert.equal((await noop.json()).error, 'Nothing changed');

  // Reordered legacy row (from 0003 json_set) differs in key order from clean(), matching pre-existing JSON.parse -> hashData behavior.
  const rewrite = await request('/tree/changesets', {
    user: 'bob',
    method: 'POST',
    body: { ops: [{ id: 'p_reordered', base_rev: 1, data: { given: 'Alan', surname: 'Turing', notes: 'Legacy key order' } }] },
  });
  assert.equal(rewrite.status, 201);

  // Subsequent write persists data_hash so future slim hydration omits raw data for p_reordered.
  const rowsAfter = await S.entityRows(db, 'human');
  const updated = rowsAfter.find((r) => r.id === 'p_reordered');
  assert.ok(updated.data_hash, 'subsequent write must persist data_hash');
  assert.equal(updated.data, null, 'hydrated row should omit data once data_hash is persisted');
});
