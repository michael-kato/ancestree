import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as T from '../public/tree.js';

test('lifespan shows an unknown birth year when only death is known', () => {
  assert.equal(T.lifespan({death:'1887'}),'????–1887');
  assert.equal(T.lifespan({birth:'1820',death:'1887'}),'1820–1887');
  assert.equal(T.lifespan({birth:'1820'}),'');
  assert.equal(T.lifespan({}),'');
  assert.equal(T.lifespan(null),'');
});

const person = (id, created_by = 'alice', locked = false) => ({ id, kind: 'person', rev: 1, deleted: 0, created_by, data: { given: id, locked } });
const state = (...rows) => T.fromRows(1, rows);
const edit = (p, data = p.data) => ({ id: p.id, base_rev: p.rev, kind: p.kind, data });

test('any registered user can edit an unlocked person', () => {
  const p = person('a');
  assert.equal(T.canEdit('bob', p), true);
  const [r] = T.validate(state(p), [edit(p, { given: 'Changed' })], 'bob');
  assert.equal(r.data.given, 'Changed');
  assert.equal(r.created_by, 'alice');
});

test('guests cannot edit or create people', () => {
  assert.equal(T.canEdit(null, person('a')), false);
  assert.throws(() => T.validate(state(), [{ id: 'new', kind: 'person', base_rev: 0, data: { given: 'New' } }], null));
});

test('only the creator can change the lock or edit a locked person', () => {
  for (const locked of [false, true]) {
    const p = person('a', 'alice', locked);
    assert.throws(() => T.validate(state(p), [edit(p, { ...p.data, locked: !locked })], 'bob'), /creator|locked/i);
    assert.equal(T.validate(state(p), [edit(p, { ...p.data, locked: !locked })], 'alice')[0].data.locked, !locked);
  }
  const p = person('a', 'alice', true);
  assert.equal(T.canEdit('bob', p), false);
  for (const op of [edit(p, { given: 'Changed', locked: true }), { ...edit(p), deleted: true }]) {
    assert.throws(() => T.validate(state(p), [op], 'bob'), /locked/i);
  }
  assert.throws(() => T.validate(state(p), [edit(p, { ...p.data, locked: 'false' })], 'alice'), /boolean/i);
});

test('new nodes record the actor and are unlocked by default', () => {
  const [r] = T.validate(state(), [{ id: 'a', kind: 'person', base_rev: 0, created_by: 'bob', data: { given: 'A', created_by: 'bob' } }], 'alice');
  assert.equal(r.created_by, 'alice');
  assert.equal(r.data.locked, false);
  const live = T.apply(state(), { seq: 2, user_id: 'alice', ops: [r] }).entities.get('a');
  assert.equal(live.created_by, 'alice');
});

test('locks protect both old and new relationship endpoints and undo', () => {
  const a = person('a', 'alice', true), b = person('b', 'bob'), c = person('c', 'bob');
  for (const [kind, data] of [['parent', { parent: 'a', child: 'b' }], ['partner', { a: 'a', b: 'b' }]]) {
    const edge = { id: 'edge', kind, data, rev: 1, deleted: 0, created_by: 'bob' };
    assert.throws(() => T.validate(state(a, b), [{ id: 'new', kind, base_rev: 0, data }], 'bob'), /locked/i);
    assert.throws(() => T.validate(state(a, b, edge), [{ ...edit(edge), deleted: true }], 'bob'), /locked/i);
    const moved = kind === 'parent' ? { parent: 'c', child: 'b' } : { a: 'c', b: 'b' };
    assert.throws(() => T.validate(state(a, b, c, edge), [edit(edge, moved)], 'bob'), /locked/i);
    assert.equal(T.validate(state(a, b), [{ id: 'new', kind, base_rev: 0, data }], 'alice').length, 1);
  }
  const target = state({ ...a, data: { given: 'Before', locked: true } });
  assert.throws(() => T.validate(state(a), T.revertOps(state(a), target), 'bob'), /locked/i);
});

test('lock cannot be bypassed by restoring a deleted node or forging its creator', () => {
  const p = { ...person('a', 'alice', true), deleted: 1 };
  assert.throws(() => T.validate(state(p), [{ ...edit(p), created_by: 'bob' }], 'bob'), /locked/i);
  const open = person('a');
  const [r] = T.validate(state(open), [{ ...edit(open, { given: 'Changed' }), created_by: 'bob' }], 'bob');
  assert.equal(r.created_by, 'alice');
});

test('distance uses the shortest recorded path, including partners and chosen parents', () => {
  const rows = ['a', 'b', 'c', 'd', 'e', 'isolated'].map((id) => person(id));
  const edge = (id, kind, data) => ({ id, kind, rev: 1, deleted: 0, data });
  rows.push(edge('ab', 'parent', { parent: 'a', child: 'b', type: 'adoptive' }), edge('ac', 'parent', { parent: 'a', child: 'c', type: 'birth' }), edge('cd', 'partner', { a: 'c', b: 'd' }), edge('de', 'parent', { parent: 'd', child: 'e' }));
  const distances = T.relationshipDistances(state(...rows), 'b');
  assert.deepEqual([...distances], [['b', 0], ['a', 1], ['c', 2], ['d', 3], ['e', 4]]);
  assert.equal(distances.has('isolated'), false);
  assert.equal(T.relationshipDistances(state(...rows), 'missing').size, 0);
  assert.equal(T.relationshipDistances(state(...rows), null).size, 0);
  rows.push(edge('eb', 'partner', { a: 'e', b: 'b' }));
  assert.equal(T.relationshipDistances(state(...rows), 'b').get('e'), 1);
});

test('relatives memoizes per state and recomputes after apply', () => {
  const edge = (id, kind, data) => ({ id, kind, rev: 1, deleted: 0, data });
  const initial = state(person('a'), person('b'), person('c'), edge('ab', 'parent', { parent: 'a', child: 'b', type: 'birth' }));
  const first = T.relatives(initial);
  const second = T.relatives(initial);
  assert.strictEqual(first, second);
  assert.deepEqual(first.children.get('a').map((r) => r.id), ['b']);

  const next = T.apply(initial, {
    seq: 2,
    user_id: 'alice',
    ops: [{ entity_id: 'bc', kind: 'partner', rev: 1, deleted: 0, data: { a: 'b', b: 'c', type: 'married' } }],
  });
  const updated = T.relatives(next);
  assert.notStrictEqual(updated, first);
  assert.strictEqual(T.relatives(next), updated);
  assert.deepEqual(updated.partners.get('b').map((r) => r.id), ['c']);
  assert.equal(first.partners.has('b'), false);
});

test('relationshipDistances visits parents, children, then partners in order and ignores deleted focus', () => {
  const edge = (id, kind, data) => ({ id, kind, rev: 1, deleted: 0, data });
  const deleted = { ...person('gone'), deleted: 1 };
  const graph = state(
    person('focus'), person('parent'), person('child'), person('partner'), person('grandchild'), deleted,
    edge('e1', 'partner', { a: 'focus', b: 'partner', type: 'married' }),
    edge('e2', 'parent', { parent: 'focus', child: 'child', type: 'birth' }),
    edge('e3', 'parent', { parent: 'parent', child: 'focus', type: 'birth' }),
    edge('e4', 'parent', { parent: 'child', child: 'grandchild', type: 'birth' }),
  );
  assert.deepEqual([...T.relationshipDistances(graph, 'focus')], [
    ['focus', 0],
    ['parent', 1],
    ['child', 1],
    ['partner', 1],
    ['grandchild', 2],
  ]);
  assert.equal(T.relationshipDistances(graph, 'gone').size, 0);
  assert.equal(T.relationshipDistances(graph, 'e1').size, 0);
});

test('relationshipDistances reuses cached CSR graph across calls and invalidates on apply', () => {
  const edge = (id, kind, data) => ({ id, kind, rev: 1, deleted: 0, data });
  const gone = { ...person('gone'), deleted: 1 };
  const initial = state(
    person('a'), person('b'), person('c'), person('d'), gone,
    edge('ab', 'parent', { parent: 'a', child: 'b', type: 'birth' }),
    edge('bc', 'parent', { parent: 'b', child: 'c', type: 'birth' }),
    edge('cd', 'partner', { a: 'c', b: 'd', type: 'married' }),
  );

  let scans = 0;
  const origValues = initial.entities.values.bind(initial.entities);
  initial.entities.values = () => {
    scans++;
    return origValues();
  };

  // Invalid, null, deleted, or non-person focus IDs return immediately without building CSR.
  assert.equal(T.relationshipDistances(initial, 'missing').size, 0);
  assert.equal(T.relationshipDistances(initial, null).size, 0);
  assert.equal(T.relationshipDistances(initial, 'gone').size, 0);
  assert.equal(T.relationshipDistances(initial, 'ab').size, 0);
  assert.equal(scans, 0);

  // First valid call populates the CSR cache.
  const fromA1 = T.relationshipDistances(initial, 'a');
  assert.equal(fromA1 instanceof Map, true);
  assert.deepEqual([...fromA1], [['a', 0], ['b', 1], ['c', 2], ['d', 3]]);
  const scansAfterBuild = scans;
  assert.equal(scansAfterBuild > 0, true);

  // Subsequent calls reuse the cached CSR graph and return fresh Map instances.
  const fromA2 = T.relationshipDistances(initial, 'a');
  const fromD = T.relationshipDistances(initial, 'd');
  assert.notStrictEqual(fromA1, fromA2);
  assert.deepEqual([...fromA2], [['a', 0], ['b', 1], ['c', 2], ['d', 3]]);
  assert.deepEqual([...fromD], [['d', 0], ['c', 1], ['b', 2], ['a', 3]]);
  assert.equal(scans, scansAfterBuild);

  // A no-op apply with higher seq preserves state.entities and keeps reusing the cache.
  const advanced = T.apply(initial, { seq: 5, user_id: 'alice', ops: [] });
  assert.strictEqual(advanced.entities, initial.entities);
  assert.deepEqual([...T.relationshipDistances(advanced, 'b')], [['b', 0], ['a', 1], ['c', 1], ['d', 2]]);
  assert.equal(scans, scansAfterBuild);

  // Adding a shortcut edge via apply invalidates the cache and updates distances.
  const withShortcut = T.apply(initial, {
    seq: 2,
    user_id: 'alice',
    ops: [{ entity_id: 'ad', kind: 'partner', rev: 1, deleted: 0, data: { a: 'a', b: 'd', type: 'married' } }],
  });
  assert.deepEqual([...T.relationshipDistances(withShortcut, 'a')], [['a', 0], ['b', 1], ['d', 1], ['c', 2]]);
  // Original state remains untouched.
  assert.deepEqual([...T.relationshipDistances(initial, 'a')], [['a', 0], ['b', 1], ['c', 2], ['d', 3]]);

  // Deleting an edge via apply invalidates the cache and never returns stale distances.
  const disconnected = T.apply(withShortcut, {
    seq: 3,
    user_id: 'alice',
    ops: [
      { entity_id: 'bc', kind: 'parent', rev: 2, deleted: 1, data: { parent: 'b', child: 'c', type: 'birth' } },
      { entity_id: 'ad', kind: 'partner', rev: 2, deleted: 1, data: { a: 'a', b: 'd', type: 'married' } },
    ],
  });
  assert.deepEqual([...T.relationshipDistances(disconnected, 'a')], [['a', 0], ['b', 1]]);
});

test('relationshipDistances preserves parents, children, then partners iteration order and ignores dangling edges', () => {
  const edge = (id, kind, data, deleted = 0) => ({ id, kind, rev: 1, deleted, data });
  const deletedPerson = { ...person('dead'), deleted: 1 };
  const graph = state(
    person('focus'), person('p1'), person('p2'), person('c1'), person('c2'),
    person('m1'), person('m2'), person('gp1'), person('gc1'), person('mp1'), deletedPerson,
    // Interleave partner, child, and parent edges in state.entities order
    edge('em1', 'partner', { a: 'focus', b: 'm1', type: 'married' }),
    edge('ec1', 'parent', { parent: 'focus', child: 'c1', type: 'birth' }),
    edge('ep1', 'parent', { parent: 'p1', child: 'focus', type: 'birth' }),
    edge('em2', 'partner', { a: 'm2', b: 'focus', type: 'partner' }),
    edge('ec2', 'parent', { parent: 'focus', child: 'c2', type: 'adoptive' }),
    edge('ep2', 'parent', { parent: 'p2', child: 'focus', type: 'birth' }),
    // Second-hop edges
    edge('emp1', 'partner', { a: 'm1', b: 'mp1', type: 'married' }),
    edge('egc1', 'parent', { parent: 'c1', child: 'gc1', type: 'birth' }),
    edge('egp1', 'parent', { parent: 'gp1', child: 'p1', type: 'birth' }),
    // Deleted edge and edges referencing deleted or missing people must be ignored
    edge('edel', 'partner', { a: 'focus', b: 'gp1', type: 'married' }, 1),
    edge('edead', 'parent', { parent: 'focus', child: 'dead', type: 'birth' }),
    edge('emiss', 'partner', { a: 'focus', b: 'ghost', type: 'married' }),
  );
  assert.deepEqual([...T.relationshipDistances(graph, 'focus')], [
    ['focus', 0],
    ['p1', 1],
    ['p2', 1],
    ['c1', 1],
    ['c2', 1],
    ['m1', 1],
    ['m2', 1],
    ['gp1', 2],
    ['gc1', 2],
    ['mp1', 2],
  ]);
});

test('no-op edits are rejected and stale edits cannot replace newer data', () => {
  const [r] = T.validate(state(), [{ id: 'a', kind: 'person', base_rev: 0, data: { given: 'A' } }], 'alice');
  const current = T.apply(state(), { seq: 2, user_id: 'alice', ops: [r] });
  const p = current.entities.get('a');
  assert.throws(() => T.validate(current, [edit(p)], 'bob'), /Nothing changed/);
  assert.throws(() => T.validate(current, [{ ...edit(p, { given: 'Bad' }), base_rev: 0 }], 'bob'), T.Conflict);
  const older = T.apply(current, { seq: 1, user_id: 'bob', ops: [{ ...r, created_by: 'bob', data: { given: 'Bad' } }] });
  assert.equal(older.entities.get('a').data.given, 'A');
  assert.equal(older.entities.get('a').created_by, 'alice');
  assert.equal(older, current);
  assert.equal(older.entities, current.entities);
});

function makeReplayLog(count) {
  const log = [];
  const revs = new Map();
  for (let i = 1; i <= count; i++) {
    const id = i % 7 === 0 && i > 7 ? `p${i - 7}` : `p${i}`;
    const rev = (revs.get(id) || 0) + 1;
    revs.set(id, rev);
    const deleted = i % 29 === 0 ? 1 : 0;
    log.push({
      seq: i * 2,
      user_id: i % 2 === 0 ? 'alice' : 'bob',
      ops: [{ entity_id: id, kind: 'person', rev, data: { given: `Name ${i}`, locked: false }, deleted }],
    });
  }
  return log;
}

test('Replayer.at() matches sequential apply() across keyframe boundaries and keeps states immutable', () => {
  const log = makeReplayLog(255);
  const expected = [T.emptyState()];
  for (const cs of log) expected.push(T.apply(expected[expected.length - 1], cs));

  const replayer = new T.Replayer(log);
  assert.equal(replayer.length, log.length);

  // Forward stepping across keyframe boundaries (100, 200) and capturing snapshots
  const snapshots = new Map();
  for (const idx of [0, 1, 50, 99, 100, 101, 102, 150, 199, 200, 201, 254, 255]) {
    const actual = replayer.at(idx);
    assert.deepEqual(actual, expected[idx]);
    snapshots.set(idx, {
      ref: actual,
      seq: actual.seq,
      size: actual.entities.size,
      entries: new Map(actual.entities),
    });
  }

  // Repeated lookup returns exact matching state
  assert.deepEqual(replayer.at(255), expected[255]);

  // Backward seeks across and within keyframe intervals
  for (const idx of [201, 200, 199, 150, 101, 100, 99, 42, 1, 0]) {
    assert.deepEqual(replayer.at(idx), expected[idx]);
  }

  // Forward incremental stepping after backward seek
  for (let idx = 101; idx <= 115; idx++) {
    assert.deepEqual(replayer.at(idx), expected[idx]);
  }

  // Out-of-range indices clamp to [0, length]
  assert.deepEqual(replayer.at(-10), expected[0]);
  assert.deepEqual(replayer.at(9999), expected[log.length]);

  // Earlier returned states were never mutated by later at() calls
  for (const [idx, snap] of snapshots) {
    assert.equal(snap.ref.seq, snap.seq);
    assert.equal(snap.ref.entities.size, snap.size);
    assert.deepEqual(snap.ref.entities, snap.entries);
    assert.deepEqual(snap.ref, expected[idx]);
  }
});

test('Replayer.push() keeps cache consistent on new changesets, keyframes, and duplicate seqs', () => {
  const log = makeReplayLog(198);
  const replayer = new T.Replayer(log);

  const before = replayer.at(198);
  const beforeEntries = new Map(before.entities);

  // Duplicate / older seq must be ignored
  replayer.push({ seq: log[log.length - 1].seq, user_id: 'bob', ops: [{ entity_id: 'dup', kind: 'person', rev: 1, data: { given: 'Dup' }, deleted: 0 }] });
  replayer.push({ seq: 1, user_id: 'bob', ops: [{ entity_id: 'old', kind: 'person', rev: 1, data: { given: 'Old' }, deleted: 0 }] });
  assert.equal(replayer.length, 198);
  assert.equal(replayer.at(198).entities.has('dup'), false);

  // Pushing across the 200-changeset keyframe boundary
  const extra1 = { seq: 1000, user_id: 'alice', ops: [{ entity_id: 'extra1', kind: 'person', rev: 1, data: { given: 'Extra 1' }, deleted: 0 }] };
  const extra2 = { seq: 1002, user_id: 'alice', ops: [{ entity_id: 'extra2', kind: 'person', rev: 1, data: { given: 'Extra 2' }, deleted: 0 }] };
  const extra3 = { seq: 1004, user_id: 'alice', ops: [{ entity_id: 'extra3', kind: 'person', rev: 1, data: { given: 'Extra 3' }, deleted: 0 }] };
  replayer.push(extra1);
  assert.equal(replayer.at(199).entities.get('extra1').data.given, 'Extra 1');
  replayer.push(extra2);
  replayer.push(extra3);

  let expected = before;
  for (const cs of [extra1, extra2, extra3]) expected = T.apply(expected, cs);
  assert.deepEqual(replayer.at(201), expected);
  assert.deepEqual(replayer.at(200), T.apply(T.apply(before, extra1), extra2));
  assert.deepEqual(replayer.at(198).entities, beforeEntries);
  assert.deepEqual(before.entities, beforeEntries);
});

test('mergeState preserves deleted tombstones from replay history while keeping newer live revs', () => {
  const replayer = new T.Replayer();
  const cs1 = { seq: 1, user_id: 'alice', ops: [{ entity_id: 'a', kind: 'person', rev: 1, data: { given: 'A' }, deleted: 0 }] };
  const cs2 = { seq: 2, user_id: 'alice', ops: [{ entity_id: 'a', kind: 'person', rev: 2, data: { given: 'A' }, deleted: 1 }] };
  replayer.push(cs1);
  replayer.push(cs2);

  // Live-only snapshot loaded after deletion omits `a`.
  const liveOnly = T.fromRows(2, []);
  const merged = T.mergeState(replayer.at(replayer.length), liveOnly);
  const ops = T.revertOps(merged, replayer.at(1), new Set(['a']));
  assert.equal(ops.length, 1);
  assert.equal(ops[0].id, 'a');
  assert.equal(ops[0].base_rev, 2);

  // If live state already has a newer local commit (rev 3), mergeState keeps rev 3.
  const newerLive = T.fromRows(3, [{ id: 'a', kind: 'person', rev: 3, data: { given: 'A2' }, deleted: 0 }]);
  const mergedNewer = T.mergeState(replayer.at(replayer.length), newerLive);
  assert.equal(mergedNewer.seq, 3);
  assert.equal(mergedNewer.entities.get('a').rev, 3);
  assert.equal(mergedNewer.entities.get('a').deleted, 0);
});

test('apply preserves state identity on no-op changesets and stays immutable on updates', () => {
  const [r1] = T.validate(state(), [{ id: 'a', kind: 'person', base_rev: 0, data: { given: 'Alice' } }], 'alice');
  const cs1 = { seq: 2, user_id: 'alice', ops: [r1] };
  const s1 = T.apply(state(), cs1);
  // Re-applying the exact same changeset returns the exact same state and entities Map.
  const echoed = T.apply(s1, cs1);
  assert.equal(echoed, s1);
  assert.equal(echoed.entities, s1.entities);
  // A no-op changeset with a higher seq advances seq without cloning the entities Map.
  const advanced = T.apply(s1, { seq: 5, user_id: 'alice', ops: [r1] });
  assert.notEqual(advanced, s1);
  assert.equal(advanced.seq, 5);
  assert.equal(advanced.entities, s1.entities);
  // A real update allocates a new entities Map and leaves the prior state untouched.
  const [r2] = T.validate(s1, [edit(s1.entities.get('a'), { given: 'Alicia' })], 'alice');
  const s2 = T.apply(s1, { seq: 3, user_id: 'alice', ops: [r2] });
  assert.notEqual(s2, s1);
  assert.notEqual(s2.entities, s1.entities);
  assert.equal(s1.entities.get('a').data.given, 'Alice');
  assert.equal(s2.entities.get('a').data.given, 'Alicia');
});
