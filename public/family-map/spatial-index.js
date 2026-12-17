const CLEARANCE_PADDING = 28;
const VISIBILITY_PADDING = 1;
const BOUNDS_EPS = 1e-8;
const GRID_OFFSET = 0x100000;
const GRID_STRIDE = 0x200000;

const cellKey = (cx, cy) => (cx + GRID_OFFSET) * GRID_STRIDE + (cy + GRID_OFFSET);

export function createNodeIndex(nodes) {
  let maxRadius = 0;
  const entries = new Array(nodes.length);
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const targetR = n.card.width / 2;
    const r = targetR + CLEARANCE_PADDING;
    if (r > maxRadius) maxRadius = r;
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
  const cells = new Map();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const x0 = Math.floor((e.x - e.r) * invCell);
    const x1 = Math.floor((e.x + e.r) * invCell);
    const y0 = Math.floor((e.y - e.r) * invCell);
    const y1 = Math.floor((e.y + e.r) * invCell);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const key = cellKey(cx, cy);
        let bucket = cells.get(key);
        if (!bucket) {
          bucket = [];
          cells.set(key, bucket);
        }
        bucket.push(e);
      }
    }
  }
  const seen = new Uint32Array(entries.length);
  let stamp = 0;

  return {
    cellSize,
    queryCircles(minX, minY, maxX, maxY, target) {
      if (!entries.length) return [];
      stamp++;
      if (stamp === 0xffffffff) {
        seen.fill(0);
        stamp = 1;
      }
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
            const e = bucket[i];
            if (seen[e.index] === stamp) continue;
            seen[e.index] = stamp;
            const c = e.id === target ? e.targetCircle : e.circle;
            if (c.x + c.r >= minX && c.x - c.r <= maxX && c.y + c.r >= minY && c.y - c.r <= maxY) {
              result.push(c);
            }
          }
        }
      }
      return result;
    },
    coversPoint(x, y) {
      if (!entries.length) return false;
      const bucket = cells.get(cellKey(Math.floor(x * invCell), Math.floor(y * invCell)));
      if (!bucket) return false;
      for (let i = 0; i < bucket.length; i++) {
        const e = bucket[i];
        if (Math.hypot(e.x - x, e.y - y) <= e.visR) return true;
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
