import { isLive, relatives } from './tree.js';
import { palette } from './palette.js';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function arrivalOrigin(relationships, id, existing) {
  for (const group of [relationships.parents, relationships.partners, relationships.children]) {
    const match = (group.get(id) || []).find((relative) => existing.has(relative.id));
    if (match) return match.id;
  }
  return null;
}

export function siblingHighlights(state, id) {
  const { parents, children } = relatives(state);
  const people = new Set(), edges = new Set();
  for (const parent of parents.get(id) || []) {
    for (const child of children.get(parent.id) || []) {
      if (child.id !== id && isLive(state.entities.get(child.id))) {
        people.add(child.id);
        edges.add(child.edge);
      }
    }
  }
  return { people, edges };
}

export function wrapText(text, width, measure) {
  const lines = [];
  let line = '';
  for (const { segment } of segmenter.segment(text)) {
    if (line && measure(line + segment) > width) {
      const space = line.lastIndexOf(' ');
      const end = space > 0 ? space : line.length;
      lines.push(line.slice(0, end).trimEnd());
      line = line.slice(end).trimStart();
    }
    line += segment;
  }
  if (line.trim()) lines.push(line.trim());
  return lines;
}

export function personAriaLabel({ name, years, locked = false, distanceLabel = '', commentCount = 0 } = {}) {
  const comments = commentCount > 0 ? `${commentCount} ${commentCount === 1 ? 'comment' : 'comments'}` : '';
  return [name || 'Unknown', years, locked ? 'Locked' : '', distanceLabel, comments].filter(Boolean).join(', ');
}

export function cardLayout(name, subtitle, photo, measure) {
  const textWidth = 144;
  const nameLines = wrapText(name, textWidth, measure);
  const subtitleLines = wrapText(subtitle, textWidth, measure);
  const textHeight = nameLines.length * 20 + subtitleLines.length * 17 + (subtitleLines.length ? 4 : 0);
  const contentHeight = textHeight + (photo ? 52 : 0);
  const width = Math.max(172, Math.hypot(textWidth, contentHeight) + 32);
  const nameY = (width - contentHeight) / 2 + (photo ? 52 : 0) + 15;
  return { width, height: width, textX: width / 2, textWidth, nameLines, subtitleLines, nameY, subtitleY: nameY + nameLines.length * 20 + 4, photoY: (width - contentHeight) / 2 };
}

export const ZOOM_EXTENT = [0.005, 2.5];

export function fitTransform(bounds, width, height) {
  const k = Math.max(ZOOM_EXTENT[0], Math.min(1, (width - 80) / (bounds.width || 1), (height - 80) / (bounds.height || 1)));
  return { x: (width - bounds.width * k) / 2, y: (height - bounds.height * k) / 2, k };
}

export const ports = ({ width, height }) => [['top', width / 2, 0], ['bottom', width / 2, height], ['left', 0, height / 2], ['right', width, height / 2]];
export function distanceFilter(distance, focused) {
  if (!focused || distance <= 1) return 'none';
  const amount = Math.min(1, ((distance ?? 4) - 1) / 3);
  return `saturate(${(1 - amount * 0.55).toFixed(2)}) brightness(${distanceBrightness(distance, focused).toFixed(2)})`;
}

export const distanceBrightness = (distance, focused) => !focused || distance <= 1 ? 1 : 1 - Math.min(1, ((distance ?? 4) - 1) / 3) * 0.15;

export function defaultFocus(state) {
  const { parents, children, partners } = relatives(state);
  const degree = (id) => (parents.get(id) || []).length + (children.get(id) || []).length + (partners.get(id) || []).length;
  const people = [...state.entities.values()].filter((e) => isLive(e) && e.kind === 'person');
  return people.sort((a, b) => degree(b.id) - degree(a.id) || a.id.localeCompare(b.id))[0]?.id ?? null;
}

function toOklab(hex) {
  const [r,g,b] = hex.slice(1).match(/../g).map((n) => parseInt(n,16) / 255).map((c) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const l = Math.cbrt(0.4122214708*r + 0.5363325363*g + 0.0514459929*b);
  const m = Math.cbrt(0.2119034982*r + 0.6806995451*g + 0.1073969566*b);
  const s = Math.cbrt(0.0883024619*r + 0.2817188376*g + 0.6299787005*b);
  return [0.2104542553*l + 0.793617785*m - 0.0040720468*s, 1.9779984951*l - 2.428592205*m + 0.4505937099*s, 0.0259040371*l + 0.7827717662*m - 0.808675766*s];
}

const paletteLab = palette.map(toOklab);

function cellHash(x, y, salt) {
  let n = Math.imul(x ^ salt, 0x9e3779b1) ^ Math.imul(y, 0x85ebca6b);
  n = Math.imul(n ^ (n >>> 16), 0x7feb352d);
  n = Math.imul(n ^ (n >>> 15), 0x846ca68b);
  return (n ^ (n >>> 16)) >>> 0;
}

export function fieldColor(x, y) {
  const px = x / 1000, py = y / 650, gx = Math.floor(px), gy = Math.floor(py);
  const mixed = [0, 0, 0];
  let total = 0;
  for (let i = gx - 2; i <= gx + 2; i++) for (let j = gy - 2; j <= gy + 2; j++) {
    const ax = i + 0.2 + 0.6 * cellHash(i,j,1) / 4294967296;
    const ay = j + 0.2 + 0.6 * cellHash(i,j,2) / 4294967296;
    const distance = Math.hypot(px - ax, py - ay);
    if (distance >= 2) continue;
    const weight = (1 - distance / 2) ** 2 / (distance ** 2 + 0.0001);
    const color = paletteLab[cellHash(i,j,3) % paletteLab.length];
    for (let axis = 0; axis < 3; axis++) mixed[axis] += color[axis] * weight;
    total += weight;
  }
  const color = mixed.map((v) => v / total);
  color[0] = Math.max(0.86, color[0]);
  return color;
}

export const colorCss = ([l, a, b] = [0.8, 0, 0]) => `oklab(${l.toFixed(6)} ${a.toFixed(6)} ${b.toFixed(6)})`;

export function roundedPath(points, radius = 12) {
  const clean = points.filter((p, i) => !i || p[0] !== points[i - 1][0] || p[1] !== points[i - 1][1]);
  if (!clean.length) return '';
  let path = `M${clean[0]}`;
  for (let i = 1; i < clean.length - 1; i++) {
    const [prev, current, next] = clean.slice(i - 1, i + 2);
    const incoming = Math.hypot(prev[0] - current[0], prev[1] - current[1]);
    const outgoing = Math.hypot(next[0] - current[0], next[1] - current[1]);
    const r = Math.min(radius, incoming / 2, outgoing / 2);
    const towards = (p, length) => current.map((v, axis) => v + (p[axis] - v) * r / length);
    path += `L${towards(prev, incoming)}Q${current} ${towards(next, outgoing)}`;
  }
  return clean.length > 1 ? `${path}L${clean.at(-1)}` : path;
}

const center = (p) => [p.x + p.width / 2, p.y + p.height / 2];

function junction(union, pos) {
  if (pos.has(union.id)) return center(pos.get(union.id));
  const points = [...union.parents, ...union.children].map((id) => center(pos.get(id)));
  return [0, 1].map((axis) => points.reduce((sum, p) => sum + p[axis], 0) / points.length);
}

function circlePort(card, point) {
  const origin = center(card), dx = point[0] - origin[0], dy = point[1] - origin[1];
  const length = Math.hypot(dx, dy) || 1;
  return [origin[0] + dx / length * card.width / 2, origin[1] + dy / length * card.height / 2];
}

const CLEARANCE = 12;

function hitsObstacle(ax, ay, bx, by, o) {
  const dx = bx - ax, dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq ? Math.max(0, Math.min(1, ((o.cx - ax) * dx + (o.cy - ay) * dy) / lenSq)) : 0;
  const px = o.cx - ax - t * dx, py = o.cy - ay - t * dy;
  return px * px + py * py < o.rClearSq;
}

function buildObstacleGrid(graph, pos) {
  const obstacles = [];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let totalSize = 0;
  for (const p of graph.people) {
    const card = pos.get(p.id);
    if (!card) continue;
    const r = card.width / 2;
    const cx = card.x + r, cy = card.y + card.height / 2;
    const rClear = r + CLEARANCE;
    const o = {
      id: p.id, card, cx, cy, r, rClear, rClearSq: rClear * rClear,
      minX: cx - rClear, maxX: cx + rClear, minY: cy - rClear, maxY: cy + rClear,
      stamp: 0,
    };
    obstacles.push(o);
    if (o.minX < minX) minX = o.minX;
    if (o.minY < minY) minY = o.minY;
    if (o.maxX > maxX) maxX = o.maxX;
    if (o.maxY > maxY) maxY = o.maxY;
    totalSize += card.width;
  }
  const avgSize = obstacles.length ? totalSize / obstacles.length : 256;
  const cellSize = Math.max(128, Math.min(512, Math.ceil(avgSize)));
  const cells = new Map();
  const gridW = obstacles.length ? Math.floor((maxX - minX) / cellSize) + 1 : 0;
  const gridH = obstacles.length ? Math.floor((maxY - minY) / cellSize) + 1 : 0;
  const stride = gridW + 1;
  for (const o of obstacles) {
    const x0 = Math.floor((o.minX - minX) / cellSize);
    const x1 = Math.floor((o.maxX - minX) / cellSize);
    const y0 = Math.floor((o.minY - minY) / cellSize);
    const y1 = Math.floor((o.maxY - minY) / cellSize);
    for (let gy = y0; gy <= y1; gy++) {
      const row = gy * stride;
      for (let gx = x0; gx <= x1; gx++) {
        const key = row + gx;
        let bucket = cells.get(key);
        if (!bucket) { bucket = []; cells.set(key, bucket); }
        bucket.push(o);
      }
    }
  }
  let queryStamp = 0;

  function clipSegment(ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    let t0 = 0, t1 = 1;
    const clip = (p, q) => {
      if (p === 0) return q >= 0;
      const r = q / p;
      if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
      else { if (r < t0) return false; if (r < t1) t1 = r; }
      return true;
    };
    if (!clip(-dx, ax - minX) || !clip(dx, maxX - ax) || !clip(-dy, ay - minY) || !clip(dy, maxY - ay)) return null;
    return [ax + t0 * dx, ay + t0 * dy, ax + t1 * dx, ay + t1 * dy];
  }

  function querySegment(ax, ay, bx, by, selfId, blockers, out) {
    if (!obstacles.length) return;
    const sMinX = ax < bx ? ax : bx, sMaxX = ax < bx ? bx : ax;
    const sMinY = ay < by ? ay : by, sMaxY = ay < by ? by : ay;
    if (sMaxX < minX || sMinX > maxX || sMaxY < minY || sMinY > maxY) return;
    const stamp = ++queryStamp;
    const checkBucket = (bucket) => {
      if (!bucket) return;
      for (let i = 0; i < bucket.length; i++) {
        const o = bucket[i];
        if (o.stamp === stamp) continue;
        o.stamp = stamp;
        if (o.id === selfId || blockers.has(o)) continue;
        if (o.maxX < sMinX || o.minX > sMaxX || o.maxY < sMinY || o.minY > sMaxY) continue;
        if (hitsObstacle(ax, ay, bx, by, o)) out.push(o);
      }
    };
    const x0 = Math.max(0, Math.floor((sMinX - minX) / cellSize));
    const x1 = Math.min(gridW - 1, Math.floor((sMaxX - minX) / cellSize));
    const y0 = Math.max(0, Math.floor((sMinY - minY) / cellSize));
    const y1 = Math.min(gridH - 1, Math.floor((sMaxY - minY) / cellSize));
    if ((x1 - x0 + 1) * (y1 - y0 + 1) <= 16) {
      for (let gy = y0; gy <= y1; gy++) {
        const row = gy * stride;
        for (let gx = x0; gx <= x1; gx++) checkBucket(cells.get(row + gx));
      }
      return;
    }
    const clipped = clipSegment(ax, ay, bx, by);
    if (!clipped) return;
    const [cx0, cy0, cx1, cy1] = clipped;
    let gx = Math.max(0, Math.min(gridW - 1, Math.floor((cx0 - minX) / cellSize)));
    let gy = Math.max(0, Math.min(gridH - 1, Math.floor((cy0 - minY) / cellSize)));
    const endGx = Math.max(0, Math.min(gridW - 1, Math.floor((cx1 - minX) / cellSize)));
    const endGy = Math.max(0, Math.min(gridH - 1, Math.floor((cy1 - minY) / cellSize)));
    const dx = cx1 - cx0, dy = cy1 - cy0;
    const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
    const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
    const tDeltaX = stepX ? cellSize / Math.abs(dx) : Infinity;
    const tDeltaY = stepY ? cellSize / Math.abs(dy) : Infinity;
    let tMaxX = stepX > 0 ? ((minX + (gx + 1) * cellSize) - cx0) / dx : stepX < 0 ? ((minX + gx * cellSize) - cx0) / dx : Infinity;
    let tMaxY = stepY > 0 ? ((minY + (gy + 1) * cellSize) - cy0) / dy : stepY < 0 ? ((minY + gy * cellSize) - cy0) / dy : Infinity;
    const maxSteps = (Math.abs(endGx - gx) + Math.abs(endGy - gy)) + 2;
    checkBucket(cells.get(gy * stride + gx));
    for (let step = 0; step < maxSteps && (gx !== endGx || gy !== endGy); step++) {
      if (tMaxX < tMaxY) {
        gx += stepX;
        tMaxX += tDeltaX;
        checkBucket(cells.get(gy * stride + gx));
      } else if (tMaxY < tMaxX) {
        gy += stepY;
        tMaxY += tDeltaY;
        checkBucket(cells.get(gy * stride + gx));
      } else {
        checkBucket(cells.get(gy * stride + (gx + stepX)));
        checkBucket(cells.get((gy + stepY) * stride + gx));
        gx += stepX;
        gy += stepY;
        tMaxX += tDeltaX;
        tMaxY += tDeltaY;
        checkBucket(cells.get(gy * stride + gx));
      }
    }
  }

  return { querySegment };
}

function heapPush(heap, dist, node) {
  let i = heap.length;
  heap.push(node);
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (dist[heap[parent]] <= dist[node]) break;
    heap[i] = heap[parent];
    i = parent;
  }
  heap[i] = node;
}

function heapPop(heap, dist) {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length) {
    let i = 0;
    const n = heap.length;
    for (;;) {
      const left = (i << 1) + 1, right = left + 1;
      let smallest = i;
      if (left < n && dist[heap[left]] < dist[heap[smallest]]) smallest = left;
      if (right < n && dist[heap[right]] < dist[heap[smallest]]) smallest = right;
      if (smallest === i) break;
      heap[i] = heap[smallest];
      i = smallest;
    }
    heap[i] = last;
  }
  return top;
}

const COS_PI_12 = Math.cos(Math.PI / 12);
const RING_COS = Array.from({ length: 12 }, (_, i) => Math.cos(i * Math.PI / 6));
const RING_SIN = Array.from({ length: 12 }, (_, i) => Math.sin(i * Math.PI / 6));

function shortestRoute(a, b, blockers, offset) {
  const count = 2 + blockers.length * 12;
  const px = new Float64Array(count), py = new Float64Array(count);
  const heuristic = new Float64Array(count);
  const goalX = b[0], goalY = b[1];
  px[0] = a[0]; py[0] = a[1];
  px[1] = goalX; py[1] = goalY;
  heuristic[0] = Math.hypot(goalX - a[0], goalY - a[1]);
  heuristic[1] = 0;
  let k = 2;
  for (let bi = 0; bi < blockers.length; bi++) {
    const o = blockers[bi];
    const radius = (o.r + 18 + offset) / COS_PI_12;
    for (let i = 0; i < 12; i++) {
      const x = o.cx + RING_COS[i] * radius;
      const y = o.cy + RING_SIN[i] * radius;
      px[k] = x;
      py[k] = y;
      heuristic[k] = Math.hypot(goalX - x, goalY - y);
      k++;
    }
  }
  const distance = new Float64Array(count).fill(Infinity);
  const fScore = new Float64Array(count).fill(Infinity);
  const previous = new Int32Array(count).fill(-1);
  const visited = new Uint8Array(count);
  const heap = [];
  distance[0] = 0;
  fScore[0] = heuristic[0];
  heapPush(heap, fScore, 0);
  while (heap.length) {
    const current = heapPop(heap, fScore);
    if (visited[current]) continue;
    if (current === 1) break;
    visited[current] = 1;
    const ax = px[current], ay = py[current], baseDist = distance[current];
    for (let next = 0; next < count; next++) {
      if (visited[next]) continue;
      const bx = px[next], by = py[next];
      const cost = baseDist + Math.hypot(bx - ax, by - ay);
      if (cost >= distance[next]) continue;
      const sMinX = ax < bx ? ax : bx, sMaxX = ax < bx ? bx : ax;
      const sMinY = ay < by ? ay : by, sMaxY = ay < by ? by : ay;
      let blocked = false;
      for (let bi = 0; bi < blockers.length; bi++) {
        const o = blockers[bi];
        if (o.maxX < sMinX || o.minX > sMaxX || o.maxY < sMinY || o.minY > sMaxY) continue;
        if (hitsObstacle(ax, ay, bx, by, o)) { blocked = true; break; }
      }
      if (blocked) continue;
      distance[next] = cost;
      fScore[next] = cost + heuristic[next];
      previous[next] = current;
      heapPush(heap, fScore, next);
    }
  }
  if (distance[1] === Infinity) return [a, b];
  const route = [];
  for (let i = 1; i >= 0; i = previous[i]) route.push([px[i], py[i]]);
  route.reverse();
  return route;
}

function routedPoints(card, hub, grid, selfId, offset) {
  const start = center(card), blockers = new Set(), blockerList = [];
  let points = [start, hub];
  for (let pass = 0; pass < 12; pass++) {
    const added = [];
    for (let i = 1; i < points.length; i++) {
      grid.querySegment(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1], selfId, blockers, added);
    }
    if (!added.length) break;
    for (let i = 0; i < added.length; i++) {
      const o = added[i];
      if (!blockers.has(o)) { blockers.add(o); blockerList.push(o); }
    }
    points = shortestRoute(start, hub, blockerList, offset);
  }
  points[0] = circlePort(card, points[1]);
  return points;
}

function familySegment(union, id, points, records, people, child = null) {
  const chosen = records.some((e) => e.kind === 'parent' && e.data.type !== 'birth');
  const birth = records.some((e) => e.kind === 'parent' && e.data.type === 'birth');
  return { id: `${union.id}:${id}`, family: union.id, child, a: people[0], b: people.at(-1), people, refs: records.map((e) => e.id), chosen: chosen && !birth, mixed: chosen && birth, points, d: roundedPath(points) };
}

function indexLinks(state) {
  const parentByParent = new Map();
  const parentByChild = new Map();
  const partnerByPair = new Map();
  for (const e of state.entities.values()) {
    if (!isLive(e) || e.kind === 'person') continue;
    if (e.kind === 'parent') {
      let byP = parentByParent.get(e.data.parent);
      if (!byP) { byP = []; parentByParent.set(e.data.parent, byP); }
      byP.push(e);
      let byC = parentByChild.get(e.data.child);
      if (!byC) { byC = []; parentByChild.set(e.data.child, byC); }
      byC.push(e);
    } else if (e.kind === 'partner') {
      const { a, b } = e.data;
      const key = a < b ? `${a}\0${b}` : `${b}\0${a}`;
      if (!partnerByPair.has(key)) partnerByPair.set(key, e);
    }
  }
  return { parentByParent, parentByChild, partnerByPair };
}

function unionPaths(union, index, pos, grid, linkIndex) {
  const hub = junction(union, pos);
  const parentSet = new Set(union.parents);
  const childSet = new Set(union.children);
  const partner = union.parents.length === 2
    ? linkIndex.partnerByPair.get(union.parents[0] < union.parents[1] ? `${union.parents[0]}\0${union.parents[1]}` : `${union.parents[1]}\0${union.parents[0]}`)
    : undefined;
  const offset = index * 0.13;
  const route = (id) => routedPoints(pos.get(id), hub, grid, id, offset);
  const allPeople = [...union.parents, ...union.children];
  const paths = union.parents.map((p) => {
    const records = (linkIndex.parentByParent.get(p) || []).filter((e) => childSet.has(e.data.child));
    if (partner) records.push(partner);
    return familySegment(union, `parent:${p}`, route(p), records, allPeople);
  });
  for (const c of union.children) {
    const records = (linkIndex.parentByChild.get(c) || []).filter((e) => parentSet.has(e.data.parent));
    paths.push(familySegment(union, `child:${c}`, route(c).reverse(), records, [...union.parents, c], c));
  }
  return paths;
}

export function connectionPaths(state, graph, pos) {
  const linkIndex = indexLinks(state);
  const grid = buildObstacleGrid(graph, pos);
  return graph.unions.flatMap((union, index) => unionPaths(union, index, pos, grid, linkIndex));
}

export function personPickerSignature(people, labelOf) {
  let out = String(people.length);
  for (let i = 0; i < people.length; i++) {
    const p = people[i];
    const id = String(p.id);
    const label = String(labelOf(p));
    out += `\0${id.length}:${id}\0${label.length}:${label}`;
  }
  return out;
}

export function cardRenderSignature({ card, photo = '', locked = false, editable = false, commentCount = 0 }) {
  return [
    card.width,
    card.height,
    card.textX,
    card.nameY,
    card.subtitleY,
    card.photoY,
    photo || '',
    locked ? 1 : 0,
    editable ? 1 : 0,
    commentCount || 0,
    card.nameLines.length,
    ...card.nameLines,
    card.subtitleLines.length,
    ...card.subtitleLines,
  ].join('\0');
}

export function edgeRenderSignature(edge) {
  return `${edge.d}\0${edge.child ? 1 : 0}\0${edge.chosen ? 1 : 0}\0${edge.mixed ? 1 : 0}`;
}

export function groupThreadComments(list) {
  const live = [];
  const liveIds = new Set();
  for (let i = 0; i < list.length; i++) {
    const n = list[i];
    if (!n.deleted_at) {
      live.push(n);
      liveIds.add(n.id);
    }
  }
  const top = [];
  const repliesByParent = new Map();
  for (let i = 0; i < live.length; i++) {
    const n = live[i];
    if (!n.parent_id || !liveIds.has(n.parent_id)) {
      top.push(n);
    } else {
      let bucket = repliesByParent.get(n.parent_id);
      if (!bucket) {
        bucket = [];
        repliesByParent.set(n.parent_id, bucket);
      }
      bucket.push(n);
    }
  }
  return { top, repliesByParent };
}

