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
      stamp: 0, blockerStamp: 0,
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
  const gridW = obstacles.length ? Math.floor((maxX - minX) / cellSize) + 1 : 0;
  const gridH = obstacles.length ? Math.floor((maxY - minY) / cellSize) + 1 : 0;
  const stride = gridW + 1;
  const useFlat = gridW * gridH <= 65536;
  const flatCells = useFlat ? new Array(gridH * stride) : null;
  const mapCells = useFlat ? null : new Map();
  for (const o of obstacles) {
    const x0 = Math.floor((o.minX - minX) / cellSize);
    const x1 = Math.floor((o.maxX - minX) / cellSize);
    const y0 = Math.floor((o.minY - minY) / cellSize);
    const y1 = Math.floor((o.maxY - minY) / cellSize);
    for (let gy = y0; gy <= y1; gy++) {
      const row = gy * stride;
      for (let gx = x0; gx <= x1; gx++) {
        const key = row + gx;
        let bucket = useFlat ? flatCells[key] : mapCells.get(key);
        if (!bucket) {
          bucket = [];
          if (useFlat) flatCells[key] = bucket;
          else mapCells.set(key, bucket);
        }
        bucket.push(o);
      }
    }
  }
  let queryStamp = 0;
  let blockerStampCounter = 0;

  function nextBlockerStamp() {
    return ++blockerStampCounter;
  }

  function findPointBlocker(x, y, selfId) {
    if (!obstacles.length || x < minX || x > maxX || y < minY || y > maxY) return null;
    const gx = Math.floor((x - minX) / cellSize);
    const gy = Math.floor((y - minY) / cellSize);
    if (gx < 0 || gx >= gridW || gy < 0 || gy >= gridH) return null;
    const key = gy * stride + gx;
    const bucket = useFlat ? flatCells[key] : mapCells.get(key);
    if (!bucket) return null;
    for (let i = 0; i < bucket.length; i++) {
      const o = bucket[i];
      if (o.id === selfId) continue;
      const dx = o.cx - x, dy = o.cy - y;
      if (dx * dx + dy * dy < o.rClearSq) return o;
    }
    return null;
  }

  function isPointBlocked(x, y, selfId) {
    return findPointBlocker(x, y, selfId) !== null;
  }

  function querySegment(ax, ay, bx, by, selfId, blockers, out) {
    if (!obstacles.length) return;
    const sMinX = ax < bx ? ax : bx, sMaxX = ax < bx ? bx : ax;
    const sMinY = ay < by ? ay : by, sMaxY = ay < by ? by : ay;
    if (sMaxX < minX || sMinX > maxX || sMaxY < minY || sMinY > maxY) return;
    const stamp = ++queryStamp;
    const checkBucket = (key) => {
      const bucket = useFlat ? flatCells[key] : mapCells.get(key);
      if (!bucket) return;
      for (let i = 0; i < bucket.length; i++) {
        const o = bucket[i];
        if (o.stamp === stamp) continue;
        o.stamp = stamp;
        if (o.id === selfId || (blockers && blockers.has(o))) continue;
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
        for (let gx = x0; gx <= x1; gx++) checkBucket(row + gx);
      }
      return;
    }
    const segDx = bx - ax, segDy = by - ay;
    let t0 = 0, t1 = 1;
    if (segDx === 0) { if (ax < minX || ax > maxX) return; }
    else {
      let r1 = (minX - ax) / segDx, r2 = (maxX - ax) / segDx;
      if (r1 > r2) { const tmp = r1; r1 = r2; r2 = tmp; }
      if (r1 > t0) t0 = r1;
      if (r2 < t1) t1 = r2;
      if (t0 > t1) return;
    }
    if (segDy === 0) { if (ay < minY || ay > maxY) return; }
    else {
      let r1 = (minY - ay) / segDy, r2 = (maxY - ay) / segDy;
      if (r1 > r2) { const tmp = r1; r1 = r2; r2 = tmp; }
      if (r1 > t0) t0 = r1;
      if (r2 < t1) t1 = r2;
      if (t0 > t1) return;
    }
    const cx0 = ax + t0 * segDx, cy0 = ay + t0 * segDy;
    const cx1 = ax + t1 * segDx, cy1 = ay + t1 * segDy;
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
    checkBucket(gy * stride + gx);
    for (let step = 0; step < maxSteps && (gx !== endGx || gy !== endGy); step++) {
      if (tMaxX < tMaxY) {
        gx += stepX;
        tMaxX += tDeltaX;
        checkBucket(gy * stride + gx);
      } else if (tMaxY < tMaxX) {
        gy += stepY;
        tMaxY += tDeltaY;
        checkBucket(gy * stride + gx);
      } else {
        checkBucket(gy * stride + (gx + stepX));
        checkBucket((gy + stepY) * stride + gx);
        gx += stepX;
        gy += stepY;
        tMaxX += tDeltaX;
        tMaxY += tDeltaY;
        checkBucket(gy * stride + gx);
      }
    }
  }

  function scanBucketBlocker(key, stamp, ax, ay, segDx, segDy, invLenSq, sMinX, sMaxX, sMinY, sMaxY, selfId) {
    const bucket = useFlat ? flatCells[key] : mapCells.get(key);
    if (!bucket) return null;
    for (let i = 0; i < bucket.length; i++) {
      const o = bucket[i];
      if (o.stamp === stamp) continue;
      o.stamp = stamp;
      if (o.id === selfId) continue;
      if (o.maxX < sMinX || o.minX > sMaxX || o.maxY < sMinY || o.minY > sMaxY) continue;
      let t = ((o.cx - ax) * segDx + (o.cy - ay) * segDy) * invLenSq;
      if (t < 0) t = 0; else if (t > 1) t = 1;
      const px = o.cx - ax - t * segDx, py = o.cy - ay - t * segDy;
      if (px * px + py * py < o.rClearSq) return o;
    }
    return null;
  }

  function findSegmentBlocker(ax, ay, bx, by, selfId) {
    if (!obstacles.length) return null;
    const sMinX = ax < bx ? ax : bx, sMaxX = ax < bx ? bx : ax;
    const sMinY = ay < by ? ay : by, sMaxY = ay < by ? by : ay;
    if (sMaxX < minX || sMinX > maxX || sMaxY < minY || sMinY > maxY) return null;
    const stamp = ++queryStamp;
    const segDx = bx - ax, segDy = by - ay;
    const lenSq = segDx * segDx + segDy * segDy;
    const invLenSq = lenSq ? 1 / lenSq : 0;
    const x0 = Math.max(0, Math.floor((sMinX - minX) / cellSize));
    const x1 = Math.min(gridW - 1, Math.floor((sMaxX - minX) / cellSize));
    const y0 = Math.max(0, Math.floor((sMinY - minY) / cellSize));
    const y1 = Math.min(gridH - 1, Math.floor((sMaxY - minY) / cellSize));
    if ((x1 - x0 + 1) * (y1 - y0 + 1) <= 16) {
      for (let gy = y0; gy <= y1; gy++) {
        const row = gy * stride;
        for (let gx = x0; gx <= x1; gx++) {
          const hit = scanBucketBlocker(row + gx, stamp, ax, ay, segDx, segDy, invLenSq, sMinX, sMaxX, sMinY, sMaxY, selfId);
          if (hit) return hit;
        }
      }
      return null;
    }
    let t0 = 0, t1 = 1;
    if (segDx === 0) { if (ax < minX || ax > maxX) return null; }
    else {
      let r1 = (minX - ax) / segDx, r2 = (maxX - ax) / segDx;
      if (r1 > r2) { const tmp = r1; r1 = r2; r2 = tmp; }
      if (r1 > t0) t0 = r1;
      if (r2 < t1) t1 = r2;
      if (t0 > t1) return null;
    }
    if (segDy === 0) { if (ay < minY || ay > maxY) return null; }
    else {
      let r1 = (minY - ay) / segDy, r2 = (maxY - ay) / segDy;
      if (r1 > r2) { const tmp = r1; r1 = r2; r2 = tmp; }
      if (r1 > t0) t0 = r1;
      if (r2 < t1) t1 = r2;
      if (t0 > t1) return null;
    }
    const cx0 = ax + t0 * segDx, cy0 = ay + t0 * segDy;
    const cx1 = ax + t1 * segDx, cy1 = ay + t1 * segDy;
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
    let hit = scanBucketBlocker(gy * stride + gx, stamp, ax, ay, segDx, segDy, invLenSq, sMinX, sMaxX, sMinY, sMaxY, selfId);
    if (hit) return hit;
    for (let step = 0; step < maxSteps && (gx !== endGx || gy !== endGy); step++) {
      if (tMaxX < tMaxY) {
        gx += stepX;
        tMaxX += tDeltaX;
        hit = scanBucketBlocker(gy * stride + gx, stamp, ax, ay, segDx, segDy, invLenSq, sMinX, sMaxX, sMinY, sMaxY, selfId);
        if (hit) return hit;
      } else if (tMaxY < tMaxX) {
        gy += stepY;
        tMaxY += tDeltaY;
        hit = scanBucketBlocker(gy * stride + gx, stamp, ax, ay, segDx, segDy, invLenSq, sMinX, sMaxX, sMinY, sMaxY, selfId);
        if (hit) return hit;
      } else {
        hit = scanBucketBlocker(gy * stride + (gx + stepX), stamp, ax, ay, segDx, segDy, invLenSq, sMinX, sMaxX, sMinY, sMaxY, selfId);
        if (hit) return hit;
        hit = scanBucketBlocker((gy + stepY) * stride + gx, stamp, ax, ay, segDx, segDy, invLenSq, sMinX, sMaxX, sMinY, sMaxY, selfId);
        if (hit) return hit;
        gx += stepX;
        gy += stepY;
        tMaxX += tDeltaX;
        tMaxY += tDeltaY;
        hit = scanBucketBlocker(gy * stride + gx, stamp, ax, ay, segDx, segDy, invLenSq, sMinX, sMaxX, sMinY, sMaxY, selfId);
        if (hit) return hit;
      }
    }
    return null;
  }

  function isSegmentBlocked(ax, ay, bx, by, selfId) {
    return findSegmentBlocker(ax, ay, bx, by, selfId) !== null;
  }

  const scratch = createRouteScratch();

  return { querySegment, findPointBlocker, isPointBlocked, findSegmentBlocker, isSegmentBlocked, nextBlockerStamp, scratch };
}

const COS_PI_12 = Math.cos(Math.PI / 12);
const RING_COS = Array.from({ length: 12 }, (_, i) => Math.cos(i * Math.PI / 6));
const RING_SIN = Array.from({ length: 12 }, (_, i) => Math.sin(i * Math.PI / 6));

function createRouteScratch() {
  const cap = 64, bCap = 16;
  return {
    cap,
    bCap,
    px: new Float64Array(cap),
    py: new Float64Array(cap),
    heuristic: new Float64Array(cap),
    vnx: new Float64Array(cap),
    vny: new Float64Array(cap),
    owner: new Int32Array(cap),
    dead: new Uint8Array(cap),
    distance: new Float64Array(cap),
    fScore: new Float64Array(cap),
    previous: new Int32Array(cap),
    visited: new Uint8Array(cap),
    vis: new Uint8Array(cap * cap),
    bRadius: new Float64Array(bCap),
    bCosTanSq: new Float64Array(bCap),
    heap: new Int32Array(256),
  };
}

function ensureScratchCapacity(rs, count, numBlockers, prevCount, prevBlockers) {
  if (count > rs.cap) {
    const oldCap = rs.cap;
    const newCap = Math.max(count, oldCap * 2);
    const growF64 = (arr) => { const next = new Float64Array(newCap); next.set(arr.subarray(0, prevCount)); return next; };
    const growI32 = (arr) => { const next = new Int32Array(newCap); next.set(arr.subarray(0, prevCount)); return next; };
    const growU8 = (arr) => { const next = new Uint8Array(newCap); next.set(arr.subarray(0, prevCount)); return next; };
    rs.px = growF64(rs.px);
    rs.py = growF64(rs.py);
    rs.heuristic = growF64(rs.heuristic);
    rs.vnx = growF64(rs.vnx);
    rs.vny = growF64(rs.vny);
    rs.owner = growI32(rs.owner);
    rs.dead = growU8(rs.dead);
    rs.distance = new Float64Array(newCap);
    rs.fScore = new Float64Array(newCap);
    rs.previous = new Int32Array(newCap);
    rs.visited = new Uint8Array(newCap);
    const nextVis = new Uint8Array(newCap * newCap);
    for (let r = 0; r < prevCount; r++) {
      nextVis.set(rs.vis.subarray(r * oldCap, r * oldCap + prevCount), r * newCap);
    }
    rs.vis = nextVis;
    rs.cap = newCap;
  }
  if (numBlockers > rs.bCap) {
    const newBCap = Math.max(numBlockers, rs.bCap * 2);
    const growB = (arr) => { const next = new Float64Array(newBCap); next.set(arr.subarray(0, prevBlockers)); return next; };
    rs.bRadius = growB(rs.bRadius);
    rs.bCosTanSq = growB(rs.bCosTanSq);
    rs.bCap = newBCap;
  }
}

function shortestRoute(a, b, blockers, offset, grid = null, selfId = null, prevBlockers = 0, discovered = null) {
  const ax0 = a[0], ay0 = a[1], goalX = b[0], goalY = b[1];
  const numBlockers = blockers.length;
  for (let bi = prevBlockers; bi < numBlockers; bi++) {
    const o = blockers[bi];
    const adx = o.cx - ax0, ady = o.cy - ay0;
    if (adx * adx + ady * ady < o.rClearSq) return [a, b];
    const bdx = o.cx - goalX, bdy = o.cy - goalY;
    if (bdx * bdx + bdy * bdy < o.rClearSq) return [a, b];
  }
  const rs = grid ? grid.scratch : createRouteScratch();
  const count = 2 + numBlockers * 12;
  const prevCount = prevBlockers ? 2 + prevBlockers * 12 : 2;
  ensureScratchCapacity(rs, count, numBlockers, prevCount, prevBlockers);

  const { px, py, heuristic, owner, vnx, vny, dead, bRadius, bCosTanSq, vis, distance, fScore, previous, visited } = rs;
  const visCap = rs.cap;

  if (prevBlockers === 0) {
    for (let r = 0; r < count; r++) vis.fill(0, r * visCap, r * visCap + count);
    px[0] = ax0; py[0] = ay0;
    px[1] = goalX; py[1] = goalY;
    heuristic[0] = Math.hypot(goalX - ax0, goalY - ay0);
    heuristic[1] = 0;
    owner[0] = -1; owner[1] = -1;
    dead[0] = 0; dead[1] = 0;
    if (numBlockers > 0) {
      vis[1] = 2;
      vis[visCap] = 2;
    }
  } else {
    for (let r = 0; r < prevCount; r++) vis.fill(0, r * visCap + prevCount, r * visCap + count);
    for (let r = prevCount; r < count; r++) vis.fill(0, r * visCap, r * visCap + count);
  }

  let k = prevCount;
  for (let bi = prevBlockers; bi < numBlockers; bi++) {
    const o = blockers[bi];
    const radius = (o.r + 18 + offset) / COS_PI_12;
    bRadius[bi] = radius;
    bCosTanSq[bi] = (1 - o.rClearSq / (radius * radius)) * (1 + 1e-12);
    for (let i = 0; i < 12; i++) {
      const c = RING_COS[i], s = RING_SIN[i];
      const x = o.cx + c * radius;
      const y = o.cy + s * radius;
      px[k] = x;
      py[k] = y;
      vnx[k] = c;
      vny[k] = s;
      owner[k] = bi;
      const hdx = goalX - x, hdy = goalY - y;
      heuristic[k] = Math.sqrt(hdx * hdx + hdy * hdy);
      if (grid) {
        dead[k] = grid.isPointBlocked(x, y, selfId) ? 1 : 0;
      } else {
        let isDead = 0;
        for (let bj = 0; bj < numBlockers; bj++) {
          if (bj === bi) continue;
          const ob = blockers[bj];
          const dx = ob.cx - x, dy = ob.cy - y;
          if (dx * dx + dy * dy < ob.rClearSq) { isDead = 1; break; }
        }
        dead[k] = isDead;
      }
      k++;
    }
  }

  distance.fill(Infinity, 0, count);
  fScore.fill(Infinity, 0, count);
  previous.fill(-1, 0, count);
  visited.set(dead.subarray(0, count));

  let heap = rs.heap;
  let heapLen = 0;
  distance[0] = 0;
  fScore[0] = heuristic[0];
  heap[heapLen++] = 0;

  while (heapLen > 0) {
    const current = heap[0];
    const last = heap[--heapLen];
    if (heapLen > 0) {
      let i = 0;
      const lastF = fScore[last];
      for (;;) {
        const left = (i << 1) + 1, right = left + 1;
        let smallest = i;
        let sf = lastF;
        if (left < heapLen && fScore[heap[left]] < sf) { smallest = left; sf = fScore[heap[left]]; }
        if (right < heapLen && fScore[heap[right]] < sf) { smallest = right; }
        if (smallest === i) break;
        heap[i] = heap[smallest];
        i = smallest;
      }
      heap[i] = last;
    }

    if (visited[current]) continue;
    if (current === 1) break;
    if (fScore[current] >= distance[1]) break;
    visited[current] = 1;

    const ax = px[current], ay = py[current], baseDist = distance[current];
    const curOwner = owner[current];
    const curNx = curOwner >= 0 ? vnx[current] : 0;
    const curNy = curOwner >= 0 ? vny[current] : 0;
    const curR = curOwner >= 0 ? bRadius[curOwner] : 0;
    const curCosTanSq = curOwner >= 0 ? bCosTanSq[curOwner] : 0;
    const visRow = current * visCap;

    for (let next = 1; next < count; next++) {
      if (visited[next]) continue;
      const visState = vis[visRow + next];
      if (visState === 2) continue;
      const nextOwner = owner[next];
      if (curOwner >= 0 && curOwner === nextOwner) {
        const diff = current > next ? current - next : next - current;
        if (diff !== 1 && diff !== 11) continue;
      }
      const bx = px[next], by = py[next];
      const dx = bx - ax, dy = by - ay;
      const distSq = dx * dx + dy * dy;
      const bestNext = distance[next];
      if (bestNext < Infinity) {
        const maxStep = bestNext - baseDist;
        if (maxStep <= 0 || distSq >= maxStep * maxStep) continue;
      }
      const gLimit = distance[1];
      if (gLimit < Infinity) {
        const maxGoalStep = gLimit - baseDist - heuristic[next];
        if (maxGoalStep <= 0 || distSq >= maxGoalStep * maxGoalStep) continue;
      }
      if (curOwner >= 0 && curOwner !== nextOwner) {
        const dot = curNx * dx + curNy * dy;
        if (dot < 0 && -dot * curR < distSq && dot * dot > curCosTanSq * distSq) continue;
      }
      if (nextOwner >= 0 && curOwner !== nextOwner) {
        const dot = -(vnx[next] * dx + vny[next] * dy);
        if (dot < 0 && -dot * bRadius[nextOwner] < distSq && dot * dot > bCosTanSq[nextOwner] * distSq) continue;
      }
      if (visState === 0) {
        let hit = null;
        if (grid) {
          hit = grid.findSegmentBlocker(ax, ay, bx, by, selfId);
        } else {
          const sMinX = ax < bx ? ax : bx, sMaxX = ax < bx ? bx : ax;
          const sMinY = ay < by ? ay : by, sMaxY = ay < by ? by : ay;
          for (let bi = 0; bi < numBlockers; bi++) {
            const o = blockers[bi];
            if (o.maxX < sMinX || o.minX > sMaxX || o.maxY < sMinY || o.minY > sMaxY) continue;
            if (hitsObstacle(ax, ay, bx, by, o)) { hit = o; break; }
          }
        }
        if (hit) {
          vis[visRow + next] = 2;
          vis[next * visCap + current] = 2;
          if (discovered) discovered.push(hit);
          continue;
        }
        vis[visRow + next] = 1;
        vis[next * visCap + current] = 1;
      }
      const cost = baseDist + Math.sqrt(distSq);
      if (cost >= bestNext) continue;
      const nf = cost + heuristic[next];
      if (nf >= distance[1]) continue;
      distance[next] = cost;
      fScore[next] = nf;
      previous[next] = current;
      if (heapLen === heap.length) {
        const nextHeap = new Int32Array(heap.length * 2);
        nextHeap.set(heap);
        heap = rs.heap = nextHeap;
      }
      let hi = heapLen++;
      while (hi > 0) {
        const parent = (hi - 1) >> 1;
        if (fScore[heap[parent]] <= nf) break;
        heap[hi] = heap[parent];
        hi = parent;
      }
      heap[hi] = next;
    }
  }
  if (distance[1] === Infinity) return null;
  const route = [];
  for (let i = 1; i >= 0; i = previous[i]) route.push([px[i], py[i]]);
  route.reverse();
  return route;
}

function routedPoints(card, hub, grid, selfId, offset) {
  const start = center(card);
  if (grid.isPointBlocked(start[0], start[1], selfId) || grid.isPointBlocked(hub[0], hub[1], selfId)) {
    return [circlePort(card, hub), hub];
  }
  const blockerList = [];
  grid.querySegment(start[0], start[1], hub[0], hub[1], selfId, null, blockerList);
  if (!blockerList.length) {
    return [circlePort(card, hub), hub];
  }
  const bStamp = grid.nextBlockerStamp();
  for (let i = 0; i < blockerList.length; i++) blockerList[i].blockerStamp = bStamp;
  let points = [start, hub];
  let prevBlockers = 0;
  const discovered = [];
  for (let pass = 0; pass < 12; pass++) {
    discovered.length = 0;
    const route = shortestRoute(start, hub, blockerList, offset, grid, selfId, prevBlockers, discovered);
    prevBlockers = blockerList.length;
    if (route) {
      points = route;
      break;
    }
    let added = false;
    for (let i = 0; i < discovered.length; i++) {
      const o = discovered[i];
      if (o.blockerStamp !== bStamp) { o.blockerStamp = bStamp; blockerList.push(o); added = true; }
    }
    if (!added) {
      const { px, py, dead } = grid.scratch;
      const count = 2 + blockerList.length * 12;
      for (let vi = 2; vi < count; vi++) {
        if (!dead[vi]) continue;
        const hit = grid.findPointBlocker(px[vi], py[vi], selfId);
        if (hit && hit.blockerStamp !== bStamp) { hit.blockerStamp = bStamp; blockerList.push(hit); added = true; }
      }
    }
    if (!added) break;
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

