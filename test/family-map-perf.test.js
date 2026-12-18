import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { relationshipRings } from '../public/family-map/layout.js';
import { createNodeIndex, createCircleGrid } from '../public/family-map/spatial-index.js';
import { bezierPath, segmentClearance } from '../public/family-map/curves.js';
import { CLEARANCE } from '../public/family-map/routing.js';
import { buildBinaryTree, buildWidePackedTree } from './family-map-benchmark.js';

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
      for (const cur of queue) {
        list.push(cur);
        if (cur.children) queue.push(...cur.children);
      }
      return list;
    },
    eachAfter(fn) {
      if (this.children) for (const c of this.children) c.eachAfter(fn);
      fn(this);
      return this;
    },
  };
  if (data.children?.length) node.children = data.children.map((c) => makeHierarchyNode(c, depth + 1, node));
  return node;
}

const d3Shim = { hierarchy: (root) => makeHierarchyNode(root) };

test('createNodeIndex supports multiple incident IDs and querySegment matching linear scans', () => {
  const nodes = [
    { id: 'a', x: 0, y: 0, card: { width: 100 } },
    { id: 'b', x: 300, y: 0, card: { width: 100 } },
    { id: 'c', x: 150, y: 80, card: { width: 90 } },
    { id: 'd', x: 150, y: -200, card: { width: 90 } },
    { id: 'far', x: 2000, y: 2000, card: { width: 100 } },
  ];
  const nodeIndex = createNodeIndex(nodes);

  // Two incident IDs
  const circles = nodeIndex.queryCircles(-60, -60, 360, 120, ['a', 'b']);
  const byCoords = new Map(circles.map((c) => [`${c.x},${c.y}`, c.r]));
  assert.equal(byCoords.get('0,0'), 50);
  assert.equal(byCoords.get('300,0'), 50);
  assert.equal(byCoords.get('150,80'), 45 + 28);
  assert.equal(byCoords.has('2000,2000'), false);

  // Three incident IDs
  const three = nodeIndex.queryCircles(-60, -60, 360, 120, ['a', 'b', 'c']);
  const byCoords3 = new Map(three.map((c) => [`${c.x},${c.y}`, c.r]));
  assert.equal(byCoords3.get('150,80'), 45);

  // Segment bounding query
  const segHits = nodeIndex.querySegment([0, 0], [300, 0], 'b');
  const segByCoords = new Map(segHits.map((c) => [`${c.x},${c.y}`, c.r]));
  assert.equal(segByCoords.get('0,0'), 78);
  assert.equal(segByCoords.get('300,0'), 50);
  assert.equal(segByCoords.has('150,-200'), false);
  assert.equal(segByCoords.has('2000,2000'), false);

  // bezierPath with nodeIndex matches bezierPath without nodeIndex (including inner band)
  const pts = [[50, 0], [150, 0], [250, 0]];
  const band = { inner: 60, outer: 400 };
  assert.equal(
    bezierPath(pts, nodes, ['a', 'b'], band, nodeIndex),
    bezierPath(pts, nodes, ['a', 'b'], band)
  );
  assert.equal(
    bezierPath(pts, nodes, ['a', 'b'], undefined, nodeIndex),
    bezierPath(pts, nodes, ['a', 'b'])
  );
});

test('createCircleGrid incremental insert, update, and collision checks match linear scans', () => {
  const gap = 68;
  const eps = 1e-6;
  const items = [
    { id: 'n0', x: 0, y: 0, halfW: 50, group: 'g0' },
    { id: 'n1', x: 250, y: 0, halfW: 60, group: 'g1' },
    { id: 'n2', x: 0, y: 300, halfW: 55, group: 'g2' },
  ];
  const grid = createCircleGrid(gap, 60, eps);
  const entries = items.map((it) => grid.insert(it.x, it.y, it.halfW, it.group));

  const linearCollides = (x, y, halfW, excludeGroup) => items.some(
    (b) => b.group !== excludeGroup && Math.hypot(x - b.x, y - b.y) < halfW + b.halfW + gap - eps
  );

  for (const [x, y, hw, ex] of [
    [100, 0, 50, undefined],
    [100, 0, 50, 'g0'],
    [170, 0, 50, 'g0'],
    [500, 500, 50, undefined],
    [0, 140, 50, undefined],
  ]) {
    assert.equal(grid.hasCollision(x, y, hw, ex), linearCollides(x, y, hw, ex));
  }

  // Move n1 to (500, 500) and verify old position clears while new position collides
  items[1].x = 500;
  items[1].y = 500;
  grid.update(entries[1], 500, 500);
  assert.equal(grid.hasCollision(250, 0, 50), linearCollides(250, 0, 50));
  assert.equal(grid.hasCollision(500, 500, 50), linearCollides(500, 500, 50));
  assert.equal(grid.hasCollision(500, 500, 50, 'g1'), linearCollides(500, 500, 50, 'g1'));
});

test('relationshipRings completes 500-person binary and wide packed trees within latency budget with zero overlaps or clearance violations', () => {
  const binary = buildBinaryTree(500);
  // Warm up JIT
  relationshipRings(binary.state, binary.root, Infinity, d3Shim);
  const tBin0 = performance.now();
  const binChart = relationshipRings(binary.state, binary.root, Infinity, d3Shim);
  const binMs = performance.now() - tBin0;

  assert.equal(binChart.nodes.length, 500);
  assert.ok(binMs < 250, `Expected 500-person binary layout < 250 ms, took ${binMs.toFixed(1)} ms`);

  const wide = buildWidePackedTree(500, 10);
  relationshipRings(wide.state, wide.root, Infinity, d3Shim);
  const tWide0 = performance.now();
  const wideChart = relationshipRings(wide.state, wide.root, Infinity, d3Shim);
  const wideMs = performance.now() - tWide0;

  assert.equal(wideChart.nodes.length, 500);
  assert.ok(wideChart.nodes.some((n) => n.free), 'expected wide tree to use packed free nodes');
  assert.ok(wideMs < 900, `Expected 500-person wide packed layout < 900 ms, took ${wideMs.toFixed(1)} ms`);

  // Verify zero node overlaps and zero obstacle-clearance violations on both 500-person layouts
  for (const chart of [binChart, wideChart]) {
    for (let i = 0; i < chart.nodes.length; i++) {
      const a = chart.nodes[i];
      for (let j = i + 1; j < chart.nodes.length; j++) {
        const b = chart.nodes[j];
        assert.ok(
          Math.hypot(a.x - b.x, a.y - b.y) >= (a.card.width + b.card.width) / 2 - EPS,
          `Overlap between ${a.id} and ${b.id}`
        );
      }
    }
    for (const link of chart.links) {
      if (!link.points || link.points.length < 2) continue;
      const excluded = link.junction ? [link.target] : [link.source, link.target];
      for (let i = 1; i < link.points.length; i++) {
        const a = link.points[i - 1], b = link.points[i];
        for (const n of chart.nodes) {
          if (excluded.includes(n.id)) continue;
          const clearance = segmentClearance(a, b, { x: n.x, y: n.y, r: n.card.width / 2 });
          assert.ok(
            clearance >= CLEARANCE - EPS,
            `Link ${link.id} segment ${i} violates clearance against ${n.id}: ${clearance}`
          );
        }
      }
    }
  }
});
