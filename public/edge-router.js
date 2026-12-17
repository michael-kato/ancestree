import { isLive } from './tree.js';
import { connectionPaths } from './view.js';

export function serializeRouteInput(state, graph, pos) {
  const entities = [];
  for (const e of state.entities.values()) {
    if (isLive(e) && e.kind !== 'person') {
      entities.push({ id: e.id, kind: e.kind, data: e.data, deleted: 0 });
    }
  }
  const minGraph = {
    people: graph.people.map((p) => ({ id: p.id })),
    unions: graph.unions,
  };
  const posEntries = [];
  for (const p of graph.people) {
    const box = pos.get(p.id);
    if (box) posEntries.push([p.id, box]);
  }
  for (const u of graph.unions) {
    const box = pos.get(u.id);
    if (box) posEntries.push([u.id, box]);
  }
  return { entities, graph: minGraph, posEntries };
}

function defaultCreateWorker() {
  if (typeof Worker === 'undefined') return null;
  return new Worker(new URL('./route-worker.js', import.meta.url), { type: 'module' });
}

export function createEdgeRouter({ createWorker = defaultCreateWorker, computeSync = connectionPaths } = {}) {
  let worker = null;
  let workerFailed = false;
  let disposed = false;
  let inFlight = null;
  let pending = null;

  function teardownWorker() {
    if (!worker) return;
    worker.onmessage = null;
    worker.onerror = null;
    try { worker.terminate(); } catch { /* ignore */ }
    worker = null;
  }

  function fallbackToSync(req) {
    workerFailed = true;
    teardownWorker();
    if (!req || disposed) return;
    req.resolve(computeSync(req.state, req.graph, req.pos));
  }

  function ensureWorker() {
    if (workerFailed || disposed) return null;
    if (worker) return worker;
    try {
      const created = createWorker();
      if (!created) {
        workerFailed = true;
        return null;
      }
      worker = created;
      worker.onmessage = (event) => {
        if (disposed || !inFlight) return;
        const { token, edgeData, error } = event.data || {};
        if (token !== inFlight.token) return;
        const done = inFlight;
        inFlight = null;
        if (error) {
          const next = pending;
          pending = null;
          if (next) {
            done.resolve(null);
            fallbackToSync(next);
          } else {
            fallbackToSync(done);
          }
          return;
        }
        if (pending) {
          done.resolve(null);
          const next = pending;
          pending = null;
          dispatch(next);
          return;
        }
        done.resolve(edgeData);
      };
      worker.onerror = () => {
        const done = inFlight;
        const next = pending;
        inFlight = null;
        pending = null;
        if (next) {
          done?.resolve(null);
          fallbackToSync(next);
        } else {
          fallbackToSync(done);
        }
      };
      return worker;
    } catch {
      workerFailed = true;
      teardownWorker();
      return null;
    }
  }

  function dispatch(req) {
    if (disposed) {
      req.resolve(null);
      return;
    }
    const w = ensureWorker();
    if (!w) {
      req.resolve(computeSync(req.state, req.graph, req.pos));
      return;
    }
    inFlight = req;
    try {
      const payload = serializeRouteInput(req.state, req.graph, req.pos);
      w.postMessage({ token: req.token, ...payload });
    } catch {
      inFlight = null;
      fallbackToSync(req);
    }
  }

  function route(token, state, graph, pos) {
    if (disposed) return Promise.resolve(null);
    if (workerFailed) return Promise.resolve(computeSync(state, graph, pos));
    return new Promise((resolve) => {
      const req = { token, state, graph, pos, resolve };
      if (inFlight) {
        if (pending) pending.resolve(null);
        pending = req;
      } else {
        dispatch(req);
      }
    });
  }

  function dispose() {
    disposed = true;
    teardownWorker();
    if (inFlight) {
      inFlight.resolve(null);
      inFlight = null;
    }
    if (pending) {
      pending.resolve(null);
      pending = null;
    }
  }

  return { route, dispose };
}
