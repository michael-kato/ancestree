import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { fromRows } from '../public/tree.js';
import { relationshipRings } from '../public/family-map/layout.js';
import { segmentClearance } from '../public/family-map/curves.js';
import { CLEARANCE } from '../public/family-map/routing.js';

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

export function buildBinaryTree(targetPeople) {
  const rows = [];
  let seq = 1;
  let edgeId = 1;
  let count = 0;
  const addPerson = (birth) => {
    const id = `p${count++}`;
    rows.push({
      id,
      kind: 'person',
      deleted: 0,
      created_seq: seq++,
      data: { given: `Person${count}`, surname: 'Bin', birth: String(birth) },
    });
    return id;
  };
  const addPartner = (a, b) => rows.push({ id: `e${edgeId++}`, kind: 'partner', deleted: 0, data: { a, b, type: 'married' } });
  const addParent = (p, c) => rows.push({ id: `e${edgeId++}`, kind: 'parent', deleted: 0, data: { parent: p, child: c, type: 'birth' } });

  const r1 = addPerson(1900);
  const r2 = addPerson(1902);
  addPartner(r1, r2);
  const queue = [[r1, r2, 1]];
  while (count < targetPeople && queue.length) {
    const [p1, p2, gen] = queue.shift();
    for (let j = 0; j < 2 && count < targetPeople; j++) {
      const child = addPerson(1900 + gen * 25 + j);
      addParent(p1, child);
      addParent(p2, child);
      if (count < targetPeople) {
        const sp = addPerson(1901 + gen * 25 + j);
        addPartner(child, sp);
        queue.push([child, sp, gen + 1]);
      }
    }
  }
  return { state: fromRows(seq, rows), root: r1 };
}

export function buildWidePackedTree(targetPeople, branches = 10) {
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

  const gen1 = [];
  for (let i = 0; i < branches && count < targetPeople; i++) {
    const c = addPerson('g1', 1925 + i);
    addParent(r1, c);
    addParent(r2, c);
    if (count < targetPeople) {
      const sp = addPerson('g1s', 1926 + i);
      addPartner(c, sp);
      gen1.push([c, sp]);
    } else {
      gen1.push([c]);
    }
  }

  let cur = gen1;
  let gen = 2;
  while (count < targetPeople && cur.length) {
    const next = [];
    for (let i = 0; i < cur.length && count < targetPeople; i++) {
      const parents = cur[i];
      for (let j = 0; j < 3 && count < targetPeople; j++) {
        const child = addPerson(`g${gen}`, 1925 + gen * 25 + j);
        for (const p of parents) addParent(p, child);
        if (count < targetPeople && (i + j) % 2 === 0) {
          const sp = addPerson(`g${gen}s`, 1926 + gen * 25 + j);
          addPartner(child, sp);
          next.push([child, sp]);
        } else {
          next.push([child]);
        }
      }
    }
    cur = next;
    gen++;
  }
  return { state: fromRows(seq, rows), root: r1 };
}

function verifyLayout(chart) {
  const { nodes, links } = chart;
  let overlaps = 0;
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i];
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j];
      if (Math.hypot(a.x - b.x, a.y - b.y) < (a.card.width + b.card.width) / 2 - EPS) overlaps++;
    }
  }
  let clearanceViolations = 0;
  for (const link of links) {
    if (!link.points || link.points.length < 2) continue;
    const excluded = link.junction ? [link.target] : [link.source, link.target];
    for (let i = 1; i < link.points.length; i++) {
      const a = link.points[i - 1], b = link.points[i];
      for (const n of nodes) {
        if (excluded.includes(n.id)) continue;
        if (segmentClearance(a, b, { x: n.x, y: n.y, r: n.card.width / 2 }) < CLEARANCE - EPS) {
          clearanceViolations++;
        }
      }
    }
  }
  assert.equal(overlaps, 0, `Found ${overlaps} node overlaps`);
  assert.equal(clearanceViolations, 0, `Found ${clearanceViolations} clearance violations`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const scenarios = [
    { label: 'binary-300', ...buildBinaryTree(300) },
    { label: 'binary-500', ...buildBinaryTree(500) },
    { label: 'wide-packed-300', ...buildWidePackedTree(300, 10) },
    { label: 'wide-packed-500', ...buildWidePackedTree(500, 10) },
  ];
  const results = [];
  for (const s of scenarios) {
    relationshipRings(s.state, s.root, Infinity, d3Shim); // warmup
    const times = [];
    let chart;
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      chart = relationshipRings(s.state, s.root, Infinity, d3Shim);
      times.push(performance.now() - t0);
    }
    verifyLayout(chart);
    times.sort((a, b) => a - b);
    results.push({
      scenario: s.label,
      people: chart.nodes.length,
      links: chart.links.length,
      free: chart.nodes.filter((n) => n.free).length,
      median_ms: +times[Math.floor(times.length / 2)].toFixed(1),
    });
  }
  console.table(results);
}
