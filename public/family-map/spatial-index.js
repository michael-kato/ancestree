const CLEARANCE_PADDING = 28;
const VISIBILITY_PADDING = 1;
const BOUNDS_EPS = 1e-8;
const GRID_OFFSET = 0x100000;
const GRID_STRIDE = 0x200000;

const cellKey = (cx, cy) => (cx + GRID_OFFSET) * GRID_STRIDE + (cy + GRID_OFFSET);

export function createNodeIndex(nodes) {
  let maxRadius = 0;
  let gMinX = Infinity, gMaxX = -Infinity, gMinY = Infinity, gMaxY = -Infinity;
  const entries = new Array(nodes.length);
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const targetR = n.card.width / 2;
    const r = targetR + CLEARANCE_PADDING;
    if (r > maxRadius) maxRadius = r;
    const x0 = n.x - r, x1 = n.x + r, y0 = n.y - r, y1 = n.y + r;
    if (x0 < gMinX) gMinX = x0;
    if (x1 > gMaxX) gMaxX = x1;
    if (y0 < gMinY) gMinY = y0;
    if (y1 > gMaxY) gMaxY = y1;
    entries[i] = {
      index: i,
      id: n.id,
      x: n.x,
      y: n.y,
      r,
      visR: targetR + VISIBILITY_PADDING,
      circle: { x: n.x, y: n.y, r },
      targetCircle: { x: n.x, y: n.y, r: targetR }
    };
  }
  const cellSize = Math.max(128, Math.ceil(maxRadius * 2));
  const invCell = 1 / cellSize;
  const originX = entries.length ? Math.floor(gMinX * invCell) : 0;
  const originY = entries.length ? Math.floor(gMinY * invCell) : 0;
  const cols = entries.length ? Math.floor(gMaxX * invCell) - originX + 1 : 0;
  const rows = entries.length ? Math.floor(gMaxY * invCell) - originY + 1 : 0;
  const dense = entries.length > 0 && cols * rows <= 16384;
  const cells = dense ? new Array(cols * rows) : new Map();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const x0 = Math.floor((e.x - e.r) * invCell);
    const x1 = Math.floor((e.x + e.r) * invCell);
    const y0 = Math.floor((e.y - e.r) * invCell);
    const y1 = Math.floor((e.y + e.r) * invCell);
    for (let cy = y0; cy <= y1; cy++) {
      const rowOffset = dense ? (cy - originY) * cols : 0;
      for (let cx = x0; cx <= x1; cx++) {
        if (dense) {
          const idx = rowOffset + (cx - originX);
          let bucket = cells[idx];
          if (!bucket) { bucket = []; cells[idx] = bucket; }
          bucket.push(e);
        } else {
          const key = cellKey(cx, cy);
          let bucket = cells.get(key);
          if (!bucket) { bucket = []; cells.set(key, bucket); }
          bucket.push(e);
        }
      }
    }
  }
  const seen = new Uint32Array(entries.length);
  let stamp = 0;

  function queryCircles(minX, minY, maxX, maxY, target) {
    if (!entries.length || maxX < gMinX || minX > gMaxX || maxY < gMinY || minY > gMaxY) return [];
    stamp++;
    if (stamp === 0xffffffff) {
      seen.fill(0);
      stamp = 1;
    }
    const isArr = Array.isArray(target);
    const tLen = isArr ? target.length : 0;
    const t0 = isArr ? target[0] : target;
    const t1 = isArr && tLen > 1 ? target[1] : undefined;
    const useIncludes = isArr && tLen > 2;
    const hasTarget = useIncludes || (t0 !== undefined && t0 !== null);
    let x0 = Math.floor(minX * invCell);
    let x1 = Math.floor(maxX * invCell);
    let y0 = Math.floor(minY * invCell);
    let y1 = Math.floor(maxY * invCell);
    if (dense) {
      x0 -= originX; x1 -= originX;
      y0 -= originY; y1 -= originY;
      if (x0 < 0) x0 = 0;
      if (x1 >= cols) x1 = cols - 1;
      if (y0 < 0) y0 = 0;
      if (y1 >= rows) y1 = rows - 1;
    }
    const result = [];
    for (let cy = y0; cy <= y1; cy++) {
      const rowOffset = dense ? cy * cols : 0;
      for (let cx = x0; cx <= x1; cx++) {
        const bucket = dense ? cells[rowOffset + cx] : cells.get(cellKey(cx, cy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const e = bucket[i];
          if (seen[e.index] === stamp) continue;
          seen[e.index] = stamp;
          const isTarget = hasTarget && (useIncludes
            ? target.includes(e.id)
            : (e.id === t0 || (t1 !== undefined && e.id === t1)));
          const c = isTarget ? e.targetCircle : e.circle;
          if (c.x + c.r >= minX && c.x - c.r <= maxX && c.y + c.r >= minY && c.y - c.r <= maxY) {
            result.push(c);
          }
        }
      }
    }
    return result;
  }

  function querySegment(a, b, target = null) {
    const ax = a[0], ay = a[1], bx = b[0], by = b[1];
    const minX = (ax < bx ? ax : bx) - BOUNDS_EPS;
    const maxX = (ax < bx ? bx : ax) + BOUNDS_EPS;
    const minY = (ay < by ? ay : by) - BOUNDS_EPS;
    const maxY = (ay < by ? by : ay) + BOUNDS_EPS;
    return queryCircles(minX, minY, maxX, maxY, target);
  }

  return {
    cellSize,
    queryCircles,
    querySegment,
    coversPoint(x, y) {
      if (!entries.length || x < gMinX || x > gMaxX || y < gMinY || y > gMaxY) return false;
      const cx = Math.floor(x * invCell);
      const cy = Math.floor(y * invCell);
      const bucket = dense
        ? (cx >= originX && cx < originX + cols && cy >= originY && cy < originY + rows ? cells[(cy - originY) * cols + (cx - originX)] : undefined)
        : cells.get(cellKey(cx, cy));
      if (!bucket) return false;
      for (let i = 0; i < bucket.length; i++) {
        const e = bucket[i];
        const dx = e.x - x, dy = e.y - y;
        if (dx * dx + dy * dy <= e.visR * e.visR) return true;
      }
      return false;
    }
  };
}

export function createCircleGrid(gap, maxRadius, eps = 0) {
  const cellSize = Math.max(128, Math.ceil(maxRadius * 2 + gap));
  const invCell = 1 / cellSize;
  const cells = new Map();
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;

  function addToCell(key, entry) {
    let bucket = cells.get(key);
    if (!bucket) {
      bucket = [];
      cells.set(key, bucket);
    }
    bucket.push(entry);
  }

  function removeFromCell(key, entry) {
    const bucket = cells.get(key);
    if (!bucket) return;
    const idx = bucket.indexOf(entry);
    if (idx !== -1) {
      const last = bucket.pop();
      if (idx < bucket.length) bucket[idx] = last;
    }
  }

  return {
    cellSize,
    maxRadius,
    get minX() { return minX; },
    get maxX() { return maxX; },
    get minY() { return minY; },
    get maxY() { return maxY; },
    insert(x, y, halfW, group) {
      const cx = Math.floor(x * invCell);
      const cy = Math.floor(y * invCell);
      const key = cellKey(cx, cy);
      const entry = { x, y, halfW, group, key };
      addToCell(key, entry);
      if (x - halfW < minX) minX = x - halfW;
      if (x + halfW > maxX) maxX = x + halfW;
      if (y - halfW < minY) minY = y - halfW;
      if (y + halfW > maxY) maxY = y + halfW;
      return entry;
    },
    update(entry, x, y) {
      const cx = Math.floor(x * invCell);
      const cy = Math.floor(y * invCell);
      const newKey = cellKey(cx, cy);
      if (newKey !== entry.key) {
        removeFromCell(entry.key, entry);
        entry.key = newKey;
        addToCell(newKey, entry);
      }
      entry.x = x;
      entry.y = y;
      if (x - entry.halfW < minX) minX = x - entry.halfW;
      if (x + entry.halfW > maxX) maxX = x + entry.halfW;
      if (y - entry.halfW < minY) minY = y - entry.halfW;
      if (y + entry.halfW > maxY) maxY = y + entry.halfW;
    },
    hasCollision(x, y, halfW, excludeGroup = undefined) {
      const reach = halfW + maxRadius + gap;
      if (x + reach < minX || x - reach > maxX || y + reach < minY || y - reach > maxY) return false;
      const x0 = Math.floor((x - reach) * invCell);
      const x1 = Math.floor((x + reach) * invCell);
      const y0 = Math.floor((y - reach) * invCell);
      const y1 = Math.floor((y + reach) * invCell);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cy = y0; cy <= y1; cy++) {
          const bucket = cells.get(cellKey(cx, cy));
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i++) {
            const b = bucket[i];
            if (excludeGroup !== undefined && b.group === excludeGroup) continue;
            const minDist = halfW + b.halfW + gap - eps;
            const dx = x - b.x;
            if (dx >= minDist || dx <= -minDist) continue;
            const dy = y - b.y;
            if (dy >= minDist || dy <= -minDist) continue;
            if (dx * dx + dy * dy < minDist * minDist) return true;
          }
        }
      }
      return false;
    }
  };
}

export function createTraceIndex(traces) {
  let totalSpan = 0;
  for (let i = 0; i < traces.length; i++) {
    const b = traces[i].bounds;
    totalSpan += Math.max(b[2] - b[0], b[3] - b[1]);
  }
  const avgSpan = traces.length ? totalSpan / traces.length : 256;
  const cellSize = Math.max(256, Math.min(1024, Math.ceil(avgSpan)));
  const invCell = 1 / cellSize;
  const cells = new Map();
  const items = traces.slice();
  const itemKeys = new Array(traces.length);

  function insert(idx, trace) {
    const b = trace.bounds;
    const x0 = Math.floor((b[0] - BOUNDS_EPS) * invCell);
    const x1 = Math.floor((b[2] + BOUNDS_EPS) * invCell);
    const y0 = Math.floor((b[1] - BOUNDS_EPS) * invCell);
    const y1 = Math.floor((b[3] + BOUNDS_EPS) * invCell);
    const keys = [];
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const key = cellKey(cx, cy);
        keys.push(key);
        let bucket = cells.get(key);
        if (!bucket) {
          bucket = [];
          cells.set(key, bucket);
        }
        bucket.push(idx);
      }
    }
    itemKeys[idx] = keys;
  }

  function remove(idx) {
    const keys = itemKeys[idx];
    if (!keys) return;
    for (let i = 0; i < keys.length; i++) {
      const bucket = cells.get(keys[i]);
      if (!bucket) continue;
      const pos = bucket.indexOf(idx);
      if (pos !== -1) {
        const last = bucket.pop();
        if (pos < bucket.length) bucket[pos] = last;
      }
    }
  }

  for (let i = 0; i < traces.length; i++) insert(i, traces[i]);

  const seen = new Uint32Array(traces.length);
  let stamp = 0;

  return {
    cellSize,
    update(idx, trace) {
      remove(idx);
      items[idx] = trace;
      insert(idx, trace);
    },
    query(bounds) {
      if (!items.length) return [];
      stamp++;
      if (stamp === 0xffffffff) {
        seen.fill(0);
        stamp = 1;
      }
      const minX = bounds[0] - BOUNDS_EPS;
      const minY = bounds[1] - BOUNDS_EPS;
      const maxX = bounds[2] + BOUNDS_EPS;
      const maxY = bounds[3] + BOUNDS_EPS;
      const x0 = Math.floor(minX * invCell);
      const x1 = Math.floor(maxX * invCell);
      const y0 = Math.floor(minY * invCell);
      const y1 = Math.floor(maxY * invCell);
      const result = [];
      for (let cx = x0; cx <= x1; cx++) {
        for (let cy = y0; cy <= y1; cy++) {
          const bucket = cells.get(cellKey(cx, cy));
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i++) {
            const idx = bucket[i];
            if (seen[idx] === stamp) continue;
            seen[idx] = stamp;
            const trace = items[idx];
            const b = trace.bounds;
            if (b[0] <= maxX && b[2] >= minX && b[1] <= maxY && b[3] >= minY) {
              result.push(trace);
            }
          }
        }
      }
      return result;
    }
  };
}
