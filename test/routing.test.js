import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { fromRows } from '../public/tree.js';
import { relationshipRings } from '../public/family-map/layout.js';
import { segmentClearance } from '../public/family-map/curves.js';
import { routeChild, routePair, splitConnector, CLEARANCE, RouteUnavailable } from '../public/family-map/routing.js';

const EPS = 1e-7;

function makeHierarchyNode(data, depth = 0, parent = null) {
  const node = {
    data,
    depth,
    parent,
    children: undefined,
    descendants() {
      const list = [];
      const queue = [this];
      while (queue.length) {
        const cur = queue.shift();
        list.push(cur);
        if (cur.children) queue.push(...cur.children);
      }
      return list;
    },
    eachAfter(fn) {
      if (this.children) for (const child of this.children) child.eachAfter(fn);
      fn(this);
      return this;
    },
  };
  if (data.children && data.children.length) {
    node.children = data.children.map((c) => makeHierarchyNode(c, depth + 1, node));
  }
  return node;
}
const d3Shim = { hierarchy: (root) => makeHierarchyNode(root) };

function buildPackedTree(targetPeople) {
  const rows = [];
  let seq = 1;
  let edgeId = 1;
  let count = 0;
  const addPerson = (prefix, birth) => {
    const id = `${prefix}_${count}`;
    rows.push({
      id,
      kind: 'person',
      deleted: 0,
      created_seq: seq++,
      data: { given: `Person${count}`, surname: `Fam${count % 17}`, birth: String(birth) },
    });
    count++;
    return id;
  };
  const addPartner = (a, b) => rows.push({ id: `e${edgeId++}`, kind: 'partner', deleted: 0, data: { a, b, type: 'married' } });
  const addParent = (p, c) => rows.push({ id: `e${edgeId++}`, kind: 'parent', deleted: 0, data: { parent: p, child: c, type: 'birth' } });

  const r1 = addPerson('r', 1900);
  const r2 = addPerson('r', 1902);
  addPartner(r1, r2);

  const gen1Couples = [];
  const numBranches = Math.min(10, Math.floor((targetPeople - count) / 2));
  for (let i = 0; i < numBranches && count < targetPeople; i++) {
    const c = addPerson('g1', 1925 + i);
    addParent(r1, c);
    addParent(r2, c);
    if (count < targetPeople) {
      const sp = addPerson('g1s', 1926 + i);
      addPartner(c, sp);
      gen1Couples.push([c, sp]);
    } else {
      gen1Couples.push([c]);
    }
  }

  let currentGen = gen1Couples;
  let gen = 2;
  while (count < targetPeople && currentGen.length) {
    const nextGen = [];
    for (let i = 0; i < currentGen.length && count < targetPeople; i++) {
      const parents = currentGen[i];
      const numChildren = (i % 3) + 2;
      for (let j = 0; j < numChildren && count < targetPeople; j++) {
        const child = addPerson(`g${gen}`, 1925 + gen * 25 + j);
        for (const p of parents) addParent(p, child);
        if (count < targetPeople && gen < 4 && (i + j) % 2 === 0) {
          const sp = addPerson(`g${gen}s`, 1926 + gen * 25 + j);
          addPartner(child, sp);
          nextGen.push([child, sp]);
        } else {
          nextGen.push([child]);
        }
      }
    }
    currentGen = nextGen;
    gen++;
  }

  return { state: fromRows(seq, rows), root: r1 };
}

function assertClearance(points, nodes, excludedIds, padding = CLEARANCE) {
  assert.ok(points.length >= 2, 'routed path must have at least two points');
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    for (const n of nodes) {
      if (excludedIds.includes(n.id)) continue;
      const clearance = segmentClearance(a, b, { x: n.x, y: n.y, r: n.card.width / 2 });
      assert.ok(
        clearance >= padding - EPS,
        `Segment ${i} violates clearance against ${n.id}: ${clearance} < ${padding - EPS}`
      );
    }
  }
}

test('routeChild and routePair maintain exact clearance around obstacle circles', () => {
  const nodes = [
    { id: 'p1', x: -120, y: 0, card: { width: 100 } },
    { id: 'p2', x: 120, y: 0, card: { width: 100 } },
    { id: 'b1', x: 0, y: 150, card: { width: 110 } },
    { id: 'b2', x: -150, y: 240, card: { width: 100 } },
    { id: 'b3', x: 150, y: 240, card: { width: 100 } },
    { id: 'b4', x: 0, y: 360, card: { width: 110 } },
    { id: 'child', x: 20, y: 520, card: { width: 100 } },
  ];

  const childPath = routeChild({ x: 0, y: 0 }, [0, 1], nodes.at(-1), nodes, CLEARANCE, false);
  assertClearance(childPath, nodes, ['child']);
  assert.deepEqual(childPath[0], [0, 0]);

  const pairNodes = [
    { id: 'a', x: 0, y: 0, card: { width: 100 } },
    { id: 'b', x: 460, y: 0, card: { width: 100 } },
    { id: 'mid', x: 230, y: 0, card: { width: 120 } },
    { id: 'top', x: 230, y: -170, card: { width: 100 } },
  ];
  const pairPath = routePair(pairNodes[0], pairNodes[1], pairNodes, CLEARANCE);
  assertClearance(pairPath, pairNodes, ['a', 'b']);

  const connector = splitConnector(pairPath, pairNodes, ['a', 'b']);
  assert.equal(connector.paths.length, 2);
  assert.ok(Number.isFinite(connector.junction.x) && Number.isFinite(connector.junction.y));
});

test('routeChild and routePair throw RouteUnavailable when target is enclosed', () => {
  const enclosed = [{ id: 'target', x: 320, y: 0, card: { width: 80 } }];
  for (let k = 0; k < 12; k++) {
    const angle = (k / 12) * Math.PI * 2;
    enclosed.push({
      id: `wall_${k}`,
      x: 320 + Math.cos(angle) * 100,
      y: Math.sin(angle) * 100,
      card: { width: 80 },
    });
  }
  assert.throws(
    () => routeChild({ x: 0, y: 0 }, [0, 1], enclosed[0], enclosed, CLEARANCE, false),
    RouteUnavailable
  );

  const pairBlocked = [
    { id: 'a', x: 0, y: 0, card: { width: 80 } },
    ...enclosed,
  ];
  assert.throws(
    () => routePair(pairBlocked[0], pairBlocked[1], pairBlocked, CLEARANCE),
    RouteUnavailable
  );
});

test('relationshipRings routes a 224-person packed tree with full clearance and bounded latency', () => {
  const { state, root } = buildPackedTree(224);
  const start = performance.now();
  const chart = relationshipRings(state, root, Infinity, d3Shim);
  const elapsedMs = performance.now() - start;

  assert.equal(chart.nodes.length, 224);
  assert.ok(chart.nodes.some((n) => n.free), 'expected packed layout to succeed without falling back');
  assert.ok(chart.links.length > 200);

  for (const link of chart.links) {
    if (!link.points || link.points.length < 2) continue;
    const excluded = link.junction ? [link.target] : [link.source, link.target];
    assertClearance(link.points, chart.nodes, excluded, CLEARANCE);
  }

  assert.ok(
    elapsedMs < 2500,
    `Expected 224-person packed relationshipRings to complete in < 2500 ms, took ${elapsedMs.toFixed(1)} ms`
  );
});
