// Before-and-after commit validation benchmark comparing legacy full-graph D1 reloads
// against the TreeCoordinator Durable Object in-memory validation index.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { database, register } from './database.js';
import * as S from '../store.js';
import * as T from '../public/tree.js';
import { TreeCoordinator } from '../coordinator.js';

const WARM_ITERATIONS = 25;

function instrumentDb(db) {
  let entityRowsRead = 0;
  let entityQueries = 0;
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const stmt = origPrepare(sql);
    if (/SELECT\s+.*FROM\s+entity\b/i.test(sql)) {
      const origAll = stmt.all.bind(stmt);
      const origFirst = stmt.first.bind(stmt);
      stmt.all = async () => {
        entityQueries++;
        const res = await origAll();
        entityRowsRead += res.results.length;
        return res;
      };
      stmt.first = async () => {
        entityQueries++;
        const res = await origFirst();
        if (res) entityRowsRead += 1;
        return res;
      };
    }
    return stmt;
  };
  return {
    reset() {
      entityRowsRead = 0;
      entityQueries = 0;
    },
    stats() {
      return { entityQueries, entityRowsRead };
    },
  };
}

async function seedGraph(db, people, tombstones = 0) {
  await register(db, 'alice');
  const now = Date.now();
  const insertEntity = db.sqlite.prepare(
    'INSERT INTO entity (tree_id, id, kind, rev, data, deleted, created_seq, seq, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  db.sqlite.exec('BEGIN');
  for (let i = 0; i < people; i++) {
    const data = JSON.stringify(T.clean('person', {
      given: `Person${i}`,
      surname: `Family${i % 100}`,
      notes: 'Bio notes '.repeat(20),
    }));
    insertEntity.run('human', `p${i}`, 'person', 1, data, 0, 1, 1, 'alice');
    if (i > 0) {
      const edgeData = JSON.stringify(T.clean('parent', { parent: `p${Math.floor((i - 1) / 2)}`, child: `p${i}`, type: 'birth' }));
      insertEntity.run('human', `e${i}`, 'parent', 1, edgeData, 0, 1, 1, 'alice');
    }
  }
  for (let i = 0; i < tombstones; i++) {
    const data = JSON.stringify(T.clean('person', { given: `Deleted${i}`, notes: 'Old notes '.repeat(20) }));
    insertEntity.run('human', `t${i}`, 'person', 2, data, 1, 1, 1, 'alice');
  }
  db.sqlite.prepare("UPDATE tree SET seq = 1 WHERE id = 'human'").run();
  db.sqlite.exec('COMMIT');
  return now;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function runScenario({ label, people, tombstones = 0 }) {
  // 1. Legacy full-graph commit benchmark
  const legacyDb = database();
  await seedGraph(legacyDb, people, tombstones);
  const legacyMeter = instrumentDb(legacyDb);
  const legacyTimes = [];
  let legacyRows = 0;

  for (let i = 0; i < WARM_ITERATIONS; i++) {
    legacyMeter.reset();
    const start = performance.now();
    const seq = await S.treeSeq(legacyDb, 'human');
    const revs = T.validate(
      T.fromRows(seq, await S.entities(legacyDb, 'human')),
      [{ id: 'p0', base_rev: i + 1, data: { given: `Legacy${i}`, surname: 'Family0', notes: 'Bio notes '.repeat(20) } }],
      'alice',
    );
    const newSeq = await S.writeChangeset(legacyDb, 'human', seq, 'alice', 'Edit', revs, Date.now());
    assert.ok(newSeq);
    legacyTimes.push(performance.now() - start);
    legacyRows = legacyMeter.stats().entityRowsRead;
  }

  // 2. Durable Object TreeCoordinator benchmark (cold start + warm commits)
  const doDb = database();
  await seedGraph(doDb, people, tombstones);
  const doMeter = instrumentDb(doDb);
  const coordinator = new TreeCoordinator(null, { DB: doDb });
  const user = { id: 'alice', name: 'alice' };

  // Cold-start commit (hydrates index once from D1)
  doMeter.reset();
  const coldStart = performance.now();
  const coldResult = await coordinator.commit({
    treeId: 'human',
    user,
    message: 'Cold edit',
    ops: [{ id: 'p0', base_rev: 1, data: { given: 'Cold0', surname: 'Family0', notes: 'Bio notes '.repeat(20) } }],
    now: Date.now(),
  });
  const coldMs = performance.now() - coldStart;
  const coldRowsRead = doMeter.stats().entityRowsRead;
  assert.ok(coldResult?.changeset?.seq);

  // Warm commits (zero D1 entity reads)
  const warmTimes = [];
  let warmRowsReadTotal = 0;
  for (let i = 0; i < WARM_ITERATIONS; i++) {
    doMeter.reset();
    const start = performance.now();
    const res = await coordinator.commit({
      treeId: 'human',
      user,
      message: 'Warm edit',
      ops: [{ id: 'p0', base_rev: i + 2, data: { given: `Warm${i}`, surname: 'Family0', notes: 'Bio notes '.repeat(20) } }],
      now: Date.now(),
    });
    assert.ok(res?.changeset?.seq);
    warmTimes.push(performance.now() - start);
    warmRowsReadTotal += doMeter.stats().entityRowsRead;
  }

  const legacyMedian = median(legacyTimes);
  const warmMedian = median(warmTimes);

  return {
    scenario: label,
    total_rows: people + (people - 1) + tombstones,
    legacy_rows_read: legacyRows,
    legacy_median_ms: +legacyMedian.toFixed(2),
    do_cold_rows_read: coldRowsRead,
    do_cold_ms: +coldMs.toFixed(2),
    do_warm_rows_read: warmRowsReadTotal,
    do_warm_median_ms: +warmMedian.toFixed(2),
    speedup: `${(legacyMedian / warmMedian).toFixed(1)}x`,
  };
}

const scenarios = [
  { label: '250 people', people: 250 },
  { label: '1,000 people', people: 1000 },
  { label: '1,000 people + 2,000 tombstones', people: 1000, tombstones: 2000 },
  { label: '5,000 people', people: 5000 },
];

const results = [];
for (const s of scenarios) {
  results.push(await runScenario(s));
}
console.table(results);
console.log(JSON.stringify(results, null, 2));
