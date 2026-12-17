import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromRows } from '../public/tree.js';
import { relationshipRings } from '../public/family-map/layout.js';
import { bezierSamples } from '../public/family-map/path-geometry.js';
import { clearCubicPath, clearCubicSegments, formatCubicPath } from '../public/family-map/curves.js';
import { crossingPairs, pathCrossing, traceLink } from '../public/family-map/path-crossings.js';
import { createNodeIndex, createTraceIndex } from '../public/family-map/spatial-index.js';
import { reduceCrossings } from '../public/family-map/route-crossings.js';

function hierarchy(rootData) {
  function wrap(data, parent, depth) {
    const node = {
      data,
      parent,
      depth,
      children: undefined,
      descendants() {
        const list = [];
        const queue = [this];
        for (const n of queue) {
          list.push(n);
          if (n.children) queue.push(...n.children);
        }
        return list;
      },
      eachAfter(fn) {
        const stack = [this];
        const order = [];
        while (stack.length) {
          const n = stack.pop();
          order.push(n);
          if (n.children) for (const c of n.children) stack.push(c);
        }
        while (order.length) fn(order.pop());
        return this;
      }
    };
    if (data.children && data.children.length) {
      node.children = data.children.map(c => wrap(c, node, depth + 1));
    }
    return node;
  }
  return wrap(rootData, null, 0);
}

const d3 = { hierarchy };

function buildPackedTree(branches, childrenPerBranch, targetPeople) {
  const rows = [];
  let seq = 1;
  let count = 0;
  const nextId = () => `p${++count}`;
  const addPerson = (id, given, birth) => {
    rows.push({ id, kind: 'person', deleted: 0, created_seq: seq++, data: { given, surname: 'Tree', birth: String(birth) } });
  };
  const addPartner = (a, b) => {
    rows.push({ id: `pair_${a}_${b}`, kind: 'partner', deleted: 0, data: { a, b } });
  };
  const addParent = (p, c) => {
    rows.push({ id: `par_${p}_${c}`, kind: 'parent', deleted: 0, data: { parent: p, child: c, type: 'birth' } });
  };
  const r0 = nextId();
  const r1 = nextId();
  addPerson(r0, 'A', 1900);
  addPerson(r1, 'B', 1901);
  addPartner(r0, r1);
  for (let b = 0; b < branches && count < targetPeople; b++) {
    const c1 = nextId();
    addPerson(c1, `C${b}`, 1925 + b);
    addParent(r0, c1);
    addParent(r1, c1);
    if (count >= targetPeople) break;
    const s1 = nextId();
    addPerson(s1, `S${b}`, 1926 + b);
    addPartner(c1, s1);
    for (let m = 0; m < childrenPerBranch && count < targetPeople; m++) {
      const c2 = nextId();
      addPerson(c2, `G${b}_${m}`, 1950 + m);
      addParent(c1, c2);
      addParent(s1, c2);
    }
  }
  return fromRows(seq, rows);
}

function deCasteljau(controls, count) {
  return Array.from({ length: count + 1 }, (_, step) => {
    const t = step / count;
    let row = controls;
    while (row.length > 1) row = row.slice(1).map((p, i) => p.map((v, a) => row[i][a] * (1 - t) + v * t));
    return row[0];
  });
}

test('bezierSamples closed-form cubic matches de Casteljau and preserves fallback for other degrees', () => {
  const cubic = [[10, -25], [85, 140], [-40, 210], [260, 75]];
  const actual = bezierSamples(cubic, 16);
  const expected = deCasteljau(cubic, 16);
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < actual.length; i++) {
    assert.ok(Math.abs(actual[i][0] - expected[i][0]) < 1e-11);
    assert.ok(Math.abs(actual[i][1] - expected[i][1]) < 1e-11);
  }
  const quadratic = [[0, 0], [50, 100], [100, 0]];
  assert.deepEqual(bezierSamples(quadratic, 8), deCasteljau(quadratic, 8));
  const linear = [[0, 0], [100, 50]];
  assert.deepEqual(bezierSamples(linear, 4), deCasteljau(linear, 4));
});

test('traceLink samples structured cubic segments directly without reading SVG path string', () => {
  const curveSegments = [
    [[0, 0], [40, 80], [120, 80], [160, 0]],
    [[160, 0], [200, -80], [280, -80], [320, 0]]
  ];
  const d = formatCubicPath(curveSegments);
  const fromSvg = traceLink({ id: 'l1', parents: ['a', 'b'], d }, 16);

  const fromStructured = traceLink({ id: 'l1', parents: ['a', 'b'], d: null }, 16, curveSegments);
  assert.deepEqual(fromStructured.samples, fromSvg.samples);
  assert.deepEqual(fromStructured.segments, fromSvg.segments);
  assert.deepEqual(fromStructured.bounds, fromSvg.bounds);
});

test('spatial node and trace indexes match linear scans while pruning distant items', () => {
  const nodes = [];
  for (let gx = 0; gx < 15; gx++) {
    for (let gy = 0; gy < 15; gy++) {
      nodes.push({ id: `n_${gx}_${gy}`, x: gx * 260, y: gy * 260, card: { width: 100 } });
    }
  }
  const nodeIndex = createNodeIndex(nodes);
  const queryCircles = nodeIndex.queryCircles(-50, -50, 300, 300, 'n_0_0');
  assert.ok(queryCircles.length > 0 && queryCircles.length < 10, `expected local subset, got ${queryCircles.length}`);

  const targetCircle = queryCircles.find(c => c.x === 0 && c.y === 0);
  assert.equal(targetCircle.r, 50);
  const neighborCircle = queryCircles.find(c => c.x === 260 && c.y === 0);
  assert.equal(neighborCircle.r, 78);

  // Visibility threshold is card.width / 2 + 1 = 51
  assert.equal(nodeIndex.coversPoint(51, 0), true);
  assert.equal(nodeIndex.coversPoint(51.01, 0), false);
  assert.equal(nodeIndex.coversPoint(260, 260 + 51), true);
  assert.equal(nodeIndex.coversPoint(260, 260 + 52), false);

  // clearCubicSegments with nodeIndex matches linear clearCubicPath
  const segs = [[[0, -100], [100, -120], [160, -120], [260, -50]]];
  const withIndex = clearCubicPath(segs, nodes, 'n_1_0', nodeIndex);
  const withoutIndex = clearCubicPath(segs, nodes, 'n_1_0');
  assert.equal(withIndex, withoutIndex);
  assert.ok(clearCubicSegments(segs, nodes, 'n_1_0', nodeIndex));

  // Trace spatial index queries only overlapping traces and reflects updates
  const traces = [];
  for (let i = 0; i < 100; i++) {
    const x = i * 400;
    traces.push(traceLink({ id: `t${i}`, parents: ['a'], d: `M${x},0L${x + 120},120` }, 16));
  }
  const traceIndex = createTraceIndex(traces);
  const nearby = traceIndex.query([0, 0, 200, 200]);
  assert.deepEqual(nearby.map(t => t.id), ['t0']);

  const moved = traceLink({ id: 't50', parents: ['a'], d: 'M10,10L110,110' }, 16);
  traceIndex.update(50, moved);
  const afterUpdate = traceIndex.query([0, 0, 200, 200]).map(t => t.id).sort();
  assert.deepEqual(afterUpdate, ['t0', 't50']);
  assert.equal(traceIndex.query([50 * 400, 0, 50 * 400 + 120, 120]).length, 0);
});

test('pathCrossing with nodeIndex matches linear visibleCrossing check', () => {
  const nodes = [
    { id: 'cover', x: 50, y: 50, card: { width: 100 } },
    { id: 'far', x: 500, y: 500, card: { width: 100 } }
  ];
  const nodeIndex = createNodeIndex(nodes);
  const a = traceLink({ id: 'a', family: 'f1', parents: ['p1'], d: 'M0,0L100,100' }, 16);
  const b = traceLink({ id: 'b', family: 'f2', parents: ['p2'], d: 'M0,100L100,0' }, 16);
  // Intersection at (50, 50) is covered by node 'cover'
  assert.equal(pathCrossing(a, b, nodes, true), null);
  assert.equal(pathCrossing(a, b, nodes, true, nodeIndex), null);

  const c = traceLink({ id: 'c', family: 'f1', parents: ['p1'], d: 'M200,0L300,100' }, 16);
  const d = traceLink({ id: 'd', family: 'f2', parents: ['p2'], d: 'M200,100L300,0' }, 16);
  assert.deepEqual(pathCrossing(c, d, nodes, true, nodeIndex), pathCrossing(c, d, nodes, true));
});

test('relationshipRings on deterministic packed trees (36 to 224 people) produces valid repeatable clear paths', () => {
  const cases = [
    { size: 36, args: [8, 3, 36] },
    { size: 130, args: [10, 11, 130] },
    { size: 224, args: [12, 17, 224] }
  ];
  for (const { size, args } of cases) {
    const state = buildPackedTree(...args);
    const chart = relationshipRings(state, 'p1', 6, d3);
    assert.equal(chart.nodes.length, size);
    assert.ok(chart.nodes.some(n => n.free), `expected packed free nodes for size ${size}`);
    assert.ok(chart.links.length > 0);
    for (const link of chart.links) {
      assert.equal(typeof link.d, 'string');
      assert.ok(link.d.startsWith('M'), `invalid SVG path on ${link.id}`);
      assert.ok(!/NaN|Infinity/.test(link.d), `non-finite SVG path on ${link.id}`);
    }
    const repeat = relationshipRings(state, 'p1', 6, d3);
    assert.deepEqual(
      repeat.links.map(l => l.d),
      chart.links.map(l => l.d),
      `non-deterministic link paths on size ${size}`
    );
    assert.equal(
      crossingPairs(repeat, { includeSiblingCrossings: true }).length,
      crossingPairs(chart, { includeSiblingCrossings: true }).length
    );
  }
});

test('reduceCrossings avoids unnecessary SVG re-serialization on already-clear links', () => {
  const nodes = [
    { id: 'p1', x: 0, y: 0, free: true, card: { width: 80 } },
    { id: 'p2', x: 300, y: 0, free: true, card: { width: 80 } }
  ];
  const positions = new Map(nodes.map(n => [n.id, n]));
  const originalD = 'M40,0C100,0 200,0 260,0';
  const links = [
    { id: 'l1', source: 'p1', target: 'p2', parents: ['p1'], family: 'f1', junction: [40, 0], normal: [1, 0], d: originalD }
  ];
  reduceCrossings(links, nodes, positions);
  assert.equal(links[0].d, originalD);
});
