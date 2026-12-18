import { test } from 'node:test';
import assert from 'node:assert/strict';
import { database, register } from './database.js';
import * as S from '../store.js';
import * as T from '../public/tree.js';

test('a stale transaction cannot overwrite a concurrent lock', async () => {
  const db = database();
  await register(db, 'alice');
  await register(db, 'bob');
  const first = T.validate(T.emptyState(), [{ id: 'a', kind: 'person', base_rev: 0, data: { given: 'A' } }], 'alice');
  assert.equal(await S.writeChangeset(db, 'human', 0, 'alice', 'Create', first, 0), 1);
  const snapshot = T.fromRows(1, await S.entities(db, 'human'));
  const p = snapshot.entities.get('a');
  const lock = T.validate(snapshot, [{ id: 'a', base_rev: 1, data: { ...p.data, locked: true } }], 'alice');
  const stale = T.validate(snapshot, [{ id: 'a', base_rev: 1, data: { ...p.data, given: 'Bad' } }], 'bob');
  assert.equal(await S.writeChangeset(db, 'human', 1, 'alice', 'Lock', lock, 1), 2);
  assert.equal(await S.writeChangeset(db, 'human', 1, 'bob', 'Stale', stale, 2), null);
  assert.equal(await S.treeSeq(db, 'human'), 2);
  const current = T.fromRows(2, await S.entities(db, 'human'));
  assert.equal(current.entities.get('a').data.locked, true);
  assert.equal(current.entities.get('a').data.given, 'A');
  assert.throws(() => T.validate(current, [{ id: 'a', base_rev: 2, data: { given: 'Bad', locked: true } }], 'bob'), T.Forbidden);
  assert.equal((await S.changesets(db, 'human', 0, 500)).length, 2);
});

test('new and migrated media use their stored object keys', async () => {
  const db = database();
  await register(db, 'alice');
  const objects = new Map();
  const bucket = { put: async (key, body) => objects.set(key, body), get: async (key) => objects.get(key) };
  await S.putMedia(db, bucket, 'human', { id: 'photo', entity_id: null, content_type: 'image/png', bytes: 4, uploaded_by: 'alice', created_at: 0 }, 'body');
  assert.equal(await S.getMedia(db, bucket, 'human', 'photo'), 'body');
  assert.equal(await S.getMedia(db, bucket, 'human', 'missing'), null);
  assert.ok(objects.has('trees/human/media/photo'));
});

test('userByEmail upserts new and existing users in a single D1 query', async () => {
  const base = database();
  let queries = 0;
  const db = {
    prepare(sql) {
      const stmt = base.prepare(sql);
      return {
        bind(...values) { stmt.bind(...values); return this; },
        first() { queries++; return stmt.first(); },
        all() { queries++; return stmt.all(); },
        run() { queries++; return stmt.run(); },
      };
    },
  };

  const created = await S.userByEmail(db, 'ada@example.com', 'u1', 100);
  assert.deepEqual({ ...created }, { id: 'u1', email: 'ada@example.com', name: '' });
  assert.equal(queries, 1);

  await S.setUserName(base, 'u1', 'Ada Lovelace');
  queries = 0;
  const existing = await S.userByEmail(db, 'ada@example.com', 'u2', 200);
  assert.deepEqual({ ...existing }, { id: 'u1', email: 'ada@example.com', name: 'Ada Lovelace' });
  assert.equal(queries, 1);
});

test('attribute-only edits on disjoint people commit without tree.seq contention', async () => {
  const db = database();
  await register(db, 'alice');
  await register(db, 'bob');
  const create = T.validate(T.emptyState(), [
    { id: 'a', kind: 'person', base_rev: 0, data: { given: 'Alice' } },
    { id: 'b', kind: 'person', base_rev: 0, data: { given: 'Bob' } },
  ], 'alice');
  assert.equal(await S.writeChangeset(db, 'human', 0, 'alice', 'Create', create, 0), 1);
  const snapshot = T.fromRows(1, await S.entities(db, 'human'));
  const editA = T.validate(snapshot, [{ id: 'a', base_rev: 1, data: { ...snapshot.entities.get('a').data, birth_place: 'Tokyo' } }], 'alice');
  const editB = T.validate(snapshot, [{ id: 'b', base_rev: 1, data: { ...snapshot.entities.get('b').data, notes: 'Updated' } }], 'bob');
  // Both read expectedSeq=1, yet both succeed with monotonic gap-free seq 2 and 3.
  assert.equal(await S.writeChangeset(db, 'human', 1, 'alice', 'Edit A', editA, 1, { attributeOnly: true }), 2);
  assert.equal(await S.writeChangeset(db, 'human', 1, 'bob', 'Edit B', editB, 2, { attributeOnly: true }), 3);
  assert.equal(await S.treeSeq(db, 'human'), 3);
  const current = T.fromRows(3, await S.entities(db, 'human'));
  assert.equal(current.entities.get('a').data.birth_place, 'Tokyo');
  assert.equal(current.entities.get('b').data.notes, 'Updated');
  assert.deepEqual((await S.changesets(db, 'human', 0, 500)).map((c) => c.seq), [1, 2, 3]);
});

test('attribute-only edit racing against a concurrent lock fails per-entity rev check and rolls back cleanly', async () => {
  const db = database();
  await register(db, 'alice');
  await register(db, 'bob');
  const create = T.validate(T.emptyState(), [
    { id: 'a', kind: 'person', base_rev: 0, data: { given: 'Alice' } },
    { id: 'b', kind: 'person', base_rev: 0, data: { given: 'Bob' } },
  ], 'alice');
  assert.equal(await S.writeChangeset(db, 'human', 0, 'alice', 'Create', create, 0), 1);
  const snapshot = T.fromRows(1, await S.entities(db, 'human'));
  const lockA = T.validate(snapshot, [{ id: 'a', base_rev: 1, data: { ...snapshot.entities.get('a').data, locked: true } }], 'alice');
  const staleAttr = T.validate(snapshot, [
    { id: 'b', base_rev: 1, data: { ...snapshot.entities.get('b').data, notes: 'Should rollback' } },
    { id: 'a', base_rev: 1, data: { ...snapshot.entities.get('a').data, given: 'Bad' } },
  ], 'bob');
  assert.equal(await S.writeChangeset(db, 'human', 1, 'alice', 'Lock', lockA, 1), 2);
  assert.equal(await S.writeChangeset(db, 'human', 1, 'bob', 'Stale', staleAttr, 2, { attributeOnly: true }), null);
  // tree.seq, changesets, and both entities are rolled back cleanly.
  assert.equal(await S.treeSeq(db, 'human'), 2);
  const current = T.fromRows(2, await S.entities(db, 'human'));
  assert.equal(current.entities.get('a').data.locked, true);
  assert.equal(current.entities.get('a').data.given, 'Alice');
  assert.equal(current.entities.get('b').data.notes, '');
  assert.equal(current.entities.get('b').rev, 1);
  assert.deepEqual((await S.changesets(db, 'human', 0, 500)).map((c) => c.seq), [1, 2]);
});

test('comment writes advance comment_seq without touching tree.seq', async () => {
  const db = database();
  await register(db, 'alice');
  assert.deepEqual({ ...(await S.sharedTree(db)) }, { id: 'human', seq: 0, comment_seq: 0 });
  await S.addComment(db, 'human', { id: 'c1', target_id: null, parent_id: null, user_id: 'alice', body: 'Hello', created_at: 1 });
  assert.deepEqual({ ...(await S.sharedTree(db)) }, { id: 'human', seq: 0, comment_seq: 1 });
  await S.editComment(db, 'human', 'c1', 'Edited', 2);
  assert.deepEqual({ ...(await S.sharedTree(db)) }, { id: 'human', seq: 0, comment_seq: 2 });
  await S.deleteComment(db, 'human', 'c1', 3);
  assert.deepEqual({ ...(await S.sharedTree(db)) }, { id: 'human', seq: 0, comment_seq: 3 });
  await S.renameUser(db, 'alice', 'Alice Updated', 'human');
  assert.deepEqual({ ...(await S.sharedTree(db)) }, { id: 'human', seq: 0, comment_seq: 4 });
  const row = await db.prepare('SELECT name FROM users WHERE id = ?').bind('alice').first();
  assert.equal(row.name, 'Alice Updated');
});

test('liveEntitiesRaw omits deleted rows, keeps raw JSON data, and optionally strips person notes', async () => {
  const db = database();
  await register(db, 'alice');
  const create = T.validate(T.emptyState(), [
    { id: 'p1', kind: 'person', base_rev: 0, data: { given: 'Ada', surname: 'Lovelace', notes: 'First programmer' } },
    { id: 'p2', kind: 'person', base_rev: 0, data: { given: 'Charles', surname: 'Babbage', notes: 'Analytical engine' } },
    { id: 'e1', kind: 'parent', base_rev: 0, data: { parent: 'p1', child: 'p2', type: 'birth' } },
  ], 'alice');
  assert.equal(await S.writeChangeset(db, 'human', 0, 'alice', 'Create', create, 1), 1);

  const snapshot = T.fromRows(1, await S.entities(db, 'human'));
  const del = T.validate(snapshot, T.deleteOps(snapshot, 'p2'), 'alice');
  assert.equal(await S.writeChangeset(db, 'human', 1, 'alice', 'Delete p2', del, 2), 2);

  // S.entities still includes deleted tombstones with parsed data for commit validation.
  const all = await S.entities(db, 'human');
  assert.equal(all.length, 3);
  assert.equal(all.find((e) => e.id === 'p2').deleted, 1);
  assert.equal(typeof all[0].data, 'object');

  // liveEntitiesRaw omits deleted rows and returns raw JSON strings.
  const raw = await S.liveEntitiesRaw(db, 'human');
  assert.equal(raw.length, 1);
  assert.equal(raw[0].id, 'p1');
  assert.equal(typeof raw[0].data, 'string');
  assert.equal(JSON.parse(raw[0].data).notes, 'First programmer');

  // stripNotes removes notes from person rows without parsing in JS.
  const slim = await S.liveEntitiesRaw(db, 'human', { stripNotes: true });
  assert.equal(slim.length, 1);
  assert.equal(typeof slim[0].data, 'string');
  const parsedSlim = JSON.parse(slim[0].data);
  assert.equal(parsedSlim.given, 'Ada');
  assert.equal('notes' in parsedSlim, false);
});

test('changesetsRaw keeps raw JSON revision data and preserves zero-revision changesets', async () => {
  const db = database();
  await register(db, 'alice');
  const create = T.validate(T.emptyState(), [
    { id: 'p1', kind: 'person', base_rev: 0, data: { given: 'Ada', surname: 'Lovelace', notes: 'Line 1\n"Quoted"' } },
  ], 'alice');
  assert.equal(await S.writeChangeset(db, 'human', 0, 'alice', 'Create Ada', create, 100), 1);
  // Seed a changeset with zero revisions to verify empty ops preservation.
  db.sqlite.prepare("INSERT INTO changeset (tree_id, seq, user_id, message, created_at) VALUES ('human', 2, 'alice', 'Empty', 200)").run();
  db.sqlite.prepare("UPDATE tree SET seq = 2 WHERE id = 'human'").run();

  const parsed = await S.changesets(db, 'human', 0, 500);
  const raw = await S.changesetsRaw(db, 'human', 0, 500);
  assert.equal(raw.length, 2);
  assert.equal(typeof raw[0].ops[0].data, 'string');
  assert.equal(typeof parsed[0].ops[0].data, 'object');
  assert.deepEqual(raw[1].ops, []);

  const reparsed = raw.map((cs) => ({
    ...cs,
    ops: cs.ops.map((op) => ({ ...op, data: JSON.parse(op.data) })),
  }));
  assert.deepEqual(reparsed, parsed);
});

test('entityDataMany batches lookups in <=100-param chunks and returns raw JSON strings', async () => {
  const base = database();
  await register(base, 'alice');

  const insert = base.sqlite.prepare(
    'INSERT INTO entity (tree_id, id, kind, rev, data, deleted, created_seq, seq, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const expectedRaw = new Map();
  base.sqlite.exec('BEGIN');
  for (let i = 0; i < 200; i++) {
    const id = `p${i}`;
    const raw = JSON.stringify(T.clean('person', { given: `Person ${i}`, notes: `Notes-${i}` }));
    insert.run('human', id, 'person', 1, raw, 0, 1, 1, 'alice');
    expectedRaw.set(id, raw);
  }
  base.sqlite.exec('COMMIT');

  let batchCalls = 0;
  let maxBindParams = 0;
  let statementCounts = [];
  const db = {
    prepare(sql) {
      const stmt = base.prepare(sql);
      return {
        bind(...values) {
          maxBindParams = Math.max(maxBindParams, values.length);
          stmt.bind(...values);
          return this;
        },
        first: () => stmt.first(),
        all: () => stmt.all(),
        run: () => stmt.run(),
      };
    },
    batch(stmts) {
      batchCalls++;
      statementCounts.push(stmts.length);
      return base.batch(stmts);
    },
  };

  for (const count of [0, 1, 99, 100, 200]) {
    batchCalls = 0;
    maxBindParams = 0;
    statementCounts = [];
    const ids = Array.from({ length: count }, (_, i) => `p${i}`);
    const result = await S.entityDataMany(db, 'human', ids);
    assert.equal(result.size, count);
    for (const id of ids) {
      assert.equal(typeof result.get(id), 'string');
      assert.equal(result.get(id), expectedRaw.get(id));
    }
    if (count === 0) {
      assert.equal(batchCalls, 0);
    } else {
      assert.equal(batchCalls, 1, `expected 1 db.batch call for ${count} IDs`);
      assert.ok(maxBindParams <= 100, `expected <= 100 bind params, got ${maxBindParams}`);
      assert.equal(statementCounts[0], Math.ceil(count / 99));
    }
  }

  // Missing IDs are omitted cleanly while existing IDs are returned.
  batchCalls = 0;
  const partial = await S.entityDataMany(db, 'human', ['p0', 'missing_id', 'p199']);
  assert.equal(batchCalls, 1);
  assert.equal(partial.size, 2);
  assert.equal(partial.get('p0'), expectedRaw.get('p0'));
  assert.equal(partial.get('p199'), expectedRaw.get('p199'));
  assert.equal(partial.has('missing_id'), false);
});

test('writeChangeset accepts raw JSON strings in r.data without double-encoding', async () => {
  const db = database();
  await register(db, 'alice');
  const raw = JSON.stringify(T.clean('person', { given: 'Ada', notes: 'Preserved raw JSON' }));
  const seq = await S.writeChangeset(db, 'human', 0, 'alice', 'Create raw', [
    { entity_id: 'p1', kind: 'person', rev: 1, data: raw, deleted: 0, created_by: 'alice' },
  ], 1);
  assert.equal(seq, 1);
  const stored = await S.entityDataMany(db, 'human', ['p1']);
  assert.equal(stored.get('p1'), raw);
  const parsed = await S.entityData(db, 'human', 'p1');
  assert.equal(parsed.given, 'Ada');
  assert.equal(parsed.notes, 'Preserved raw JSON');
});

test('writeChangeset persists data_hash and entityRows projects slim hydration metadata', async () => {
  const db = database();
  await register(db, 'alice');
  const create = T.validate(T.emptyState(), [
    { id: 'p1', kind: 'person', base_rev: 0, data: { given: 'Ada', nickname: 'A', surname: 'Lovelace', notes: 'Secret bio', birth: '1815-12-10', locked: true } },
    { id: 'p2', kind: 'person', base_rev: 0, data: { given: 'Charles', surname: 'Babbage', notes: 'Deleted notes' } },
    { id: 'e1', kind: 'parent', base_rev: 0, data: { parent: 'p1', child: 'p2', type: 'birth' } },
    { id: 'm1', kind: 'partner', base_rev: 0, data: { a: 'p1', b: 'p2', type: 'married', from: '1835', to: '1852' } },
  ], 'alice');
  assert.equal(await S.writeChangeset(db, 'human', 0, 'alice', 'Create', create, 1), 1);

  // Attribute-only update also persists updated data_hash.
  const snap1 = T.fromRows(1, await S.entities(db, 'human'));
  const attrEdit = T.validate(snap1, [
    { id: 'p1', base_rev: 1, data: { ...snap1.entities.get('p1').data, notes: 'Updated bio' } },
  ], 'alice');
  assert.equal(await S.writeChangeset(db, 'human', 1, 'alice', 'Update notes', attrEdit, 2, { attributeOnly: true }), 2);

  // Soft-delete p2 and its edges.
  const snap2 = T.fromRows(2, await S.entities(db, 'human'));
  const del = T.validate(snap2, T.deleteOps(snap2, 'p2'), 'alice');
  assert.equal(await S.writeChangeset(db, 'human', 2, 'alice', 'Delete p2', del, 3), 3);

  // Insert a legacy live row with NULL data_hash.
  const legacyData = JSON.stringify(T.clean('person', { given: 'Legacy', surname: 'Row', notes: 'Legacy notes' }));
  db.sqlite.prepare(
    'INSERT INTO entity (tree_id, id, kind, rev, data, data_hash, deleted, created_seq, seq, created_by) VALUES (?, ?, ?, ?, ?, NULL, 0, 1, 1, ?)',
  ).run('human', 'p_legacy', 'person', 1, legacyData, 'alice');

  const rows = await S.entityRows(db, 'human');
  const byId = new Map(rows.map((r) => [r.id, r]));

  // Live hashed person: has data_hash and projected fields, omits data and notes.
  const p1 = byId.get('p1');
  assert.equal(p1.data, null);
  assert.equal(p1.data_hash, S.hashDataString(JSON.stringify(attrEdit[0].data)));
  assert.equal(p1.given, 'Ada');
  assert.equal(p1.nickname, 'A');
  assert.equal(p1.surname, 'Lovelace');
  assert.equal(Boolean(p1.locked), true);
  assert.equal('notes' in p1, false);

  // Soft-deleted person & edges: omit both data and data_hash, retain projected metadata.
  const p2 = byId.get('p2');
  assert.equal(p2.deleted, 1);
  assert.equal(p2.data, null);
  assert.equal(p2.data_hash, null);
  assert.equal(p2.given, 'Charles');
  assert.equal(p2.surname, 'Babbage');

  const e1 = byId.get('e1');
  assert.equal(e1.deleted, 1);
  assert.equal(e1.data, null);
  assert.equal(e1.data_hash, null);
  assert.equal(e1.parent, 'p1');
  assert.equal(e1.child, 'p2');
  assert.equal(e1.type, 'birth');

  const m1 = byId.get('m1');
  assert.equal(m1.deleted, 1);
  assert.equal(m1.data, null);
  assert.equal(m1.data_hash, null);
  assert.equal(m1.a, 'p1');
  assert.equal(m1.b, 'p2');
  assert.equal(m1.type, 'married');
  assert.equal(m1.partner_from, '1835');
  assert.equal(m1.partner_to, '1852');

  // Legacy live row with NULL data_hash: includes fallback data for hydration.
  const legacy = byId.get('p_legacy');
  assert.equal(legacy.deleted, 0);
  assert.equal(legacy.data_hash, null);
  assert.equal(legacy.data, legacyData);
});
