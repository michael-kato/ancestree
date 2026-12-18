import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import * as V from '../public/view.js';
import { palette } from '../public/palette.js';
import { familyGraph, fromRows, relatives } from '../public/tree.js';
const measure = (text) => [...text].length * 8;
const person = (id) => ({ id,kind:'person',data:{},deleted:0 });
const parent = (id,a,b,type='birth') => ({ id,kind:'parent',data:{parent:a,child:b,type},deleted:0 });
const state = (...rows) => fromRows(0,rows);
function colorLuminance([L,a,b], brightness) {
  const l=(L+0.3963377774*a+0.2158037573*b)**3, m=(L-0.1055613458*a-0.0638541728*b)**3, s=(L-0.0894841775*a-1.291485548*b)**3;
  const rgb=[4.0767416621*l-3.3077115913*m+0.2309699292*s,-1.2684380046*l+2.6097574011*m-0.3413193965*s,-0.0041960863*l-0.7034186147*m+1.707614701*s].map(v=>Math.max(0,Math.min(1,v))).map(v=>{
    const srgb=(v<=0.0031308?v*12.92:1.055*v**(1/2.4)-0.055)*brightness;
    return srgb<=0.04045?srgb/12.92:((srgb+0.055)/1.055)**2.4;
  });
  return rgb[0]*0.2126+rgb[1]*0.7152+rgb[2]*0.0722;
}

test('new people appear from an already visible parent, partner, or child', () => {
  const graph=relatives(state(person('a'),person('b'),person('c'),person('d'),parent('ab','a','b'),parent('bc','b','c'),
    { id:'bd',kind:'partner',data:{a:'b',b:'d',type:'married'},deleted:0 }));
  assert.equal(V.arrivalOrigin(graph,'b',new Set(['a','c'])),'a');
  assert.equal(V.arrivalOrigin(graph,'b',new Set(['c','d'])),'d');
  assert.equal(V.arrivalOrigin(graph,'b',new Set(['c'])),'c');
  assert.equal(V.arrivalOrigin(graph,'b',new Set()),null);
});

test('cards contain complete short, long, Japanese, and unbroken names', () => {
  for (const name of ['Alexis Kalena Davidson','A very long given name and an equally long surname','山田太郎'.repeat(15),'X'.repeat(160),'Ana 👩🏽‍💻 María']) {
    const card=V.cardLayout(name,'1869–1947',true,measure);
    assert.equal(card.nameLines.join('').replace(/\s/g,''),name.replace(/\s/g,''));
    assert.ok(card.width>=172 && card.width===card.height);
    assert.equal(card.textX,card.width/2);
    assert.ok(card.nameLines.every((line)=>measure(line)<=card.textWidth));
    assert.ok(card.subtitleLines.every((line)=>measure(line)<=card.textWidth));
    assert.ok(card.subtitleY+(card.subtitleLines.length-1)*17<card.height-12);
  }
  assert.deepEqual(V.wrapText('',100,measure),[]);
  assert.ok(V.cardLayout('Short','',false,measure).width<V.cardLayout('Longer name with a surname','',false,measure).width);
  const emoji='👩🏽‍💻';
  assert.deepEqual(V.wrapText(emoji.repeat(4),measure(emoji)+1,measure),Array(4).fill(emoji));
});

test('drag ports follow the measured card bounds', () => {
  assert.deepEqual(V.ports({width:300,height:100}),[['top',150,0],['bottom',150,100],['left',0,50],['right',300,50]]);
});

test('distance mutes distant people without hiding them', () => {
  assert.equal(V.distanceFilter(0,true),'none');
  assert.equal(V.distanceFilter(1,true),'none');
  assert.match(V.distanceFilter(5,true),/saturate\(0\.45\) brightness\(0\.85\)/);
  assert.equal(V.distanceFilter(undefined,true),V.distanceFilter(5,true));
  assert.equal(V.distanceFilter(undefined,false),'none');
});

test('default focus uses the most connected person with a stable tie order', () => {
  const graph=state(person('a'),person('b'),person('c'),parent('ab','a','b'),parent('bc','b','c'));
  assert.equal(V.defaultFocus(graph),'b');
  assert.equal(V.defaultFocus(state(person('z'),person('a'))),'a');
  assert.equal(V.defaultFocus(state()),null);
});

test('color field blends nearby positions and uses 1000 source colors', () => {
  assert.equal(palette.length,1000);
  assert.equal(new Set(palette).size,1000);
  const first=V.fieldColor(100,100), nearby=V.fieldColor(101,100), far=V.fieldColor(5000,4000);
  assert.deepEqual(first,V.fieldColor(100,100));
  assert.notDeepEqual(first,far);
  assert.ok(Math.hypot(...first.map((v,i)=>v-nearby[i]))<0.01);
  const left=V.fieldColor(999.99,650), right=V.fieldColor(1000.01,650);
  assert.ok(Math.hypot(...left.map((v,i)=>v-right[i]))<0.001);
  assert.match(V.colorCss(first),/^oklab\(/);
});

test('rounded connections keep endpoints, handle repeated points, and limit corner radius', () => {
  assert.equal(V.roundedPath([[0,0],[100,0]]),'M0,0L100,0');
  assert.equal(V.roundedPath([[0,0],[0,0],[10,0],[10,10]]),'M0,0L5,0Q10,0 10,5L10,10');
  assert.equal(V.roundedPath([]),'');
  assert.equal(V.roundedPath([[1,2]]),'M1,2');
});

test('color field keeps black text readable on normal and muted cards', () => {
  for(let i=0;i<1000;i++){
    const color=V.fieldColor(i*97,i*37);
    for(const brightness of [1,V.distanceBrightness(4,true)]){
      const luminance=colorLuminance(color,brightness);
      assert.ok((luminance+0.05)/0.05>=4.5);
    }
  }
});

test('sibling highlights include shared birth and adoptive parents only', () => {
  const graph=state(person('p'),person('q'),person('a'),person('b'),person('c'),person('d'),
    parent('pa','p','a'),parent('pb','p','b'),parent('qa','q','a','adoptive'),parent('qc','q','c','adoptive'),parent('pd','p','d'));
  graph.entities.get('pd').deleted=1;
  const result=V.siblingHighlights(graph,'a');
  assert.deepEqual([...result.people].sort(),['b','c']);
  assert.deepEqual([...result.edges].sort(),['pb','qc']);
  assert.equal(V.siblingHighlights(graph,null).people.size,0);
});

test('personAriaLabel keeps visible card text contiguously at the start and includes metadata', () => {
  assert.equal(
    V.personAriaLabel({
      name: 'Kenji Sato',
      years: '1920–1995',
      locked: true,
      distanceLabel: '1 relationship links from Hana Sato',
      commentCount: 2,
    }),
    'Kenji Sato, 1920–1995, Locked, 1 relationship links from Hana Sato, 2 comments',
  );
  assert.equal(
    V.personAriaLabel({
      name: 'Kenji Sato',
      years: '',
      locked: true,
      distanceLabel: 'Select this person to focus the tree',
      commentCount: 1,
    }),
    'Kenji Sato, Locked, Select this person to focus the tree, 1 comment',
  );
  assert.equal(
    V.personAriaLabel({
      name: '',
      years: '',
      locked: false,
      distanceLabel: 'No recorded path to Hana Sato',
      commentCount: 0,
    }),
    'Unknown, No recorded path to Hana Sato',
  );
});

test('personPickerSignature changes on id, name, or order changes and stays stable otherwise', () => {
  const people = [
    { id: 'a', data: { given: 'Ada' } },
    { id: 'b', data: { given: 'Grace' } },
  ];
  const labelOf = (p) => p.data.given;
  const sig = V.personPickerSignature(people, labelOf);
  assert.equal(sig, V.personPickerSignature([
    { id: 'a', data: { given: 'Ada' } },
    { id: 'b', data: { given: 'Grace' } },
  ], labelOf));
  assert.notEqual(sig, V.personPickerSignature([
    { id: 'a', data: { given: 'Ada Lovelace' } },
    { id: 'b', data: { given: 'Grace' } },
  ], labelOf));
  assert.notEqual(sig, V.personPickerSignature([people[1], people[0]], labelOf));
  assert.notEqual(sig, V.personPickerSignature([people[0]], labelOf));
});

test('cardRenderSignature reflects geometry, photo, lock, editability, badge count, and text lines', () => {
  const baseCard = V.cardLayout('Ada Lovelace', '1815–1852', false, measure);
  const base = V.cardRenderSignature({ card: baseCard, photo: '', locked: false, editable: true, commentCount: 0 });
  assert.equal(base, V.cardRenderSignature({ card: { ...baseCard, nameLines: [...baseCard.nameLines], subtitleLines: [...baseCard.subtitleLines] }, photo: '', locked: false, editable: true, commentCount: 0 }));
  assert.notEqual(base, V.cardRenderSignature({ card: baseCard, photo: 'm1', locked: false, editable: true, commentCount: 0 }));
  assert.notEqual(base, V.cardRenderSignature({ card: baseCard, photo: '', locked: true, editable: true, commentCount: 0 }));
  assert.notEqual(base, V.cardRenderSignature({ card: baseCard, photo: '', locked: false, editable: false, commentCount: 0 }));
  assert.notEqual(base, V.cardRenderSignature({ card: baseCard, photo: '', locked: false, editable: true, commentCount: 2 }));
  assert.notEqual(base, V.cardRenderSignature({ card: { ...baseCard, width: baseCard.width + 1 }, photo: '', locked: false, editable: true, commentCount: 0 }));
  assert.notEqual(base, V.cardRenderSignature({ card: { ...baseCard, nameLines: ['Grace Hopper'] }, photo: '', locked: false, editable: true, commentCount: 0 }));
});

test('edgeRenderSignature reflects path d, child, chosen, and mixed flags', () => {
  const edge = { d: 'M0,0L10,10', child: 'c1', chosen: false, mixed: false };
  const sig = V.edgeRenderSignature(edge);
  assert.equal(sig, V.edgeRenderSignature({ ...edge }));
  assert.notEqual(sig, V.edgeRenderSignature({ ...edge, d: 'M0,0L20,20' }));
  assert.notEqual(sig, V.edgeRenderSignature({ ...edge, child: null }));
  assert.notEqual(sig, V.edgeRenderSignature({ ...edge, chosen: true }));
  assert.notEqual(sig, V.edgeRenderSignature({ ...edge, mixed: true }));
});

test('groupThreadComments preserves order and promotes orphan replies in O(C)', () => {
  const list = [
    { id: 'r-early', parent_id: 'c2', deleted_at: null },
    { id: 'c1', parent_id: null, deleted_at: null },
    { id: 'deleted-parent', parent_id: null, deleted_at: 12345 },
    { id: 'orphan', parent_id: 'deleted-parent', deleted_at: null },
    { id: 'r1', parent_id: 'c1', deleted_at: null },
    { id: 'c2', parent_id: null, deleted_at: null },
    { id: 'r2', parent_id: 'c1', deleted_at: null },
    { id: 'deleted-reply', parent_id: 'c1', deleted_at: 99999 },
    { id: 'missing-parent-orphan', parent_id: 'nonexistent', deleted_at: null },
  ];
  const { top, repliesByParent } = V.groupThreadComments(list);
  assert.deepEqual(top.map((n) => n.id), ['c1', 'orphan', 'c2', 'missing-parent-orphan']);
  assert.deepEqual((repliesByParent.get('c1') || []).map((n) => n.id), ['r1', 'r2']);
  assert.deepEqual((repliesByParent.get('c2') || []).map((n) => n.id), ['r-early']);
  assert.equal(repliesByParent.get('deleted-parent'), undefined);
});

function hitsClearance(ax, ay, bx, by, card, clearance = 12) {
  const r = card.width / 2, cx = card.x + r, cy = card.y + card.height / 2;
  const rClear = r + clearance;
  const dx = bx - ax, dy = by - ay, lenSq = dx * dx + dy * dy;
  const t = lenSq ? Math.max(0, Math.min(1, ((cx - ax) * dx + (cy - ay) * dy) / lenSq)) : 0;
  const px = cx - ax - t * dx, py = cy - ay - t * dy;
  return px * px + py * py < rClear * rClear;
}

function expectedCirclePort(card, point) {
  const ox = card.x + card.width / 2, oy = card.y + card.height / 2;
  const dx = point[0] - ox, dy = point[1] - oy;
  const length = Math.hypot(dx, dy) || 1;
  return [ox + dx / length * card.width / 2, oy + dy / length * card.height / 2];
}

test('connectionPaths maintains full clearance around multi-blocker clusters and preserves circlePort', () => {
  const s = state(
    person('p'), person('c'),
    person('b1'), person('b2'), person('b3'),
    parent('pc', 'p', 'c'),
  );
  const graph = familyGraph(s);
  const pos = new Map([
    ['p', { x: 0, y: 200, width: 140, height: 140 }],
    ['c', { x: 760, y: 200, width: 140, height: 140 }],
    ['b1', { x: 260, y: 200, width: 140, height: 140 }],
    ['b2', { x: 260, y: 20, width: 140, height: 140 }],
    ['b3', { x: 460, y: 200, width: 140, height: 140 }],
    ['u:p', { x: 648, y: 268, width: 4, height: 4 }],
  ]);
  const paths = V.connectionPaths(s, graph, pos);
  const leg = paths.find((seg) => seg.id === 'u:p:parent:p');
  assert.ok(leg && leg.points.length > 2);
  assert.equal(leg.d, V.roundedPath(leg.points));
  const port = expectedCirclePort(pos.get('p'), leg.points[1]);
  assert.ok(Math.hypot(leg.points[0][0] - port[0], leg.points[0][1] - port[1]) < 1e-9);
  for (let i = 1; i < leg.points.length; i++) {
    for (const id of ['c', 'b1', 'b2', 'b3']) {
      assert.equal(
        hitsClearance(leg.points[i - 1][0], leg.points[i - 1][1], leg.points[i][0], leg.points[i][1], pos.get(id)),
        false,
        `segment ${i} violated clearance against ${id}`,
      );
    }
  }
});

test('connectionPaths short-circuits dead-end enclosed endpoints to the direct fallback path', () => {
  const rows = [person('p'), person('c'), person('cover'), parent('pc', 'p', 'c')];
  for (let i = 0; i < 30; i++) rows.push(person(`w${i}`));
  const s = state(...rows);
  const graph = familyGraph(s);
  const pos = new Map([
    ['p', { x: 0, y: 0, width: 140, height: 140 }],
    ['c', { x: 1600, y: 0, width: 140, height: 140 }],
    // Union hub sits strictly inside cover's clearance circle
    ['cover', { x: 750, y: 0, width: 140, height: 140 }],
    ['u:p', { x: 818, y: 68, width: 4, height: 4 }],
  ]);
  for (let i = 0; i < 30; i++) {
    pos.set(`w${i}`, { x: 200 + (i % 6) * 200, y: -220 + Math.floor(i / 6) * 200, width: 140, height: 140 });
  }
  const t0 = performance.now();
  const paths = V.connectionPaths(s, graph, pos);
  const elapsed = performance.now() - t0;
  const parentLeg = paths.find((seg) => seg.id === 'u:p:parent:p');
  const childLeg = paths.find((seg) => seg.id === 'u:p:child:c');
  assert.equal(parentLeg.points.length, 2);
  assert.equal(childLeg.points.length, 2);
  const expectedParentPort = expectedCirclePort(pos.get('p'), [820, 70]);
  assert.ok(Math.hypot(parentLeg.points[0][0] - expectedParentPort[0], parentLeg.points[0][1] - expectedParentPort[1]) < 1e-9);
  assert.deepEqual(parentLeg.points[1], [820, 70]);
  assert.ok(elapsed < 50, `Expected dead-end fallback to complete quickly, took ${elapsed.toFixed(2)} ms`);
});

test('connectionPaths routes a 500-person 25-column grid with full clearance and bounded latency', () => {
  const rows = [];
  for (let i = 0; i < 500; i++) {
    rows.push(person(`p${i}`));
    if (i > 0) rows.push(parent(`e${i}`, `p${Math.floor((i - 1) / 2)}`, `p${i}`));
  }
  const s = state(...rows);
  const graph = familyGraph(s);
  const pos = new Map();
  for (let i = 0; i < 500; i++) {
    pos.set(`p${i}`, { x: (i % 25) * 280, y: Math.floor(i / 25) * 260, width: 190, height: 190 });
  }
  // Warm up JIT once, then measure
  V.connectionPaths(s, graph, pos);
  const t0 = performance.now();
  const paths = V.connectionPaths(s, graph, pos);
  const elapsed = performance.now() - t0;

  assert.equal(paths.length, 749);
  assert.ok(elapsed < 200, `Expected 500-person 25-column connectionPaths to stay under 200 ms, took ${elapsed.toFixed(2)} ms`);

  // Verify clearance and circlePort invariants on a sample of non-dead-end routes
  let checkedValid = 0;
  for (const seg of paths) {
    assert.ok(seg.points.length >= 2);
    assert.ok(!/NaN|Infinity/.test(seg.d));
    if (seg.points.length > 2) {
      checkedValid++;
      const isChild = seg.child !== null;
      const personId = isChild ? seg.child : seg.id.split(':parent:')[1];
      const card = pos.get(personId);
      const pts = isChild ? [...seg.points].reverse() : seg.points;
      const port = expectedCirclePort(card, pts[1]);
      assert.ok(Math.hypot(pts[0][0] - port[0], pts[0][1] - port[1]) < 1e-9);
      const start = [card.x + card.width / 2, card.y + card.height / 2];
      const fullPts = [start, ...pts.slice(1)];
      for (let i = 1; i < fullPts.length; i++) {
        for (const p of graph.people) {
          if (p.id === personId) continue;
          assert.equal(
            hitsClearance(fullPts[i - 1][0], fullPts[i - 1][1], fullPts[i][0], fullPts[i][1], pos.get(p.id)),
            false,
            `route ${seg.id} segment ${i} hit ${p.id}`,
          );
        }
      }
    }
  }
  assert.ok(checkedValid > 100, `expected >100 multi-segment routed paths, got ${checkedValid}`);
});
