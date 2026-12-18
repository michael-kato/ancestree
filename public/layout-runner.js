import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
} from './vendor/d3-custom-7.9.0.esm.min.js';
import { familyLayout } from './layout.js';

const defaultForce = {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
};

export function serializeLayoutInput(graph, cards) {
  const minGraph = {
    people: graph.people.map((p) => ({ id: p.id })),
    unions: graph.unions.map((u) => ({ id: u.id, parents: u.parents, children: u.children })),
  };
  const cardEntries = [];
  for (const p of graph.people) {
    const card = cards.get(p.id);
    if (card) cardEntries.push([p.id, card]);
  }
  return { graph: minGraph, cardEntries };
}

function defaultCreateWorker() {
  if (typeof Worker === 'undefined') return null;
  return new Worker(new URL('./layout-worker.js', import.meta.url), { type: 'module' });
}

function defaultComputeSync(graph, cards) {
  return familyLayout(graph, cards, defaultForce);
}

export function createLayoutRunner({ createWorker = defaultCreateWorker, computeSync = defaultComputeSync } = {}) {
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
    req.resolve(computeSync(req.graph, req.cards));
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
        const { token, layout, posEntries, error } = event.data || {};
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
        done.resolve({ layout, pos: new Map(posEntries) });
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
      req.resolve(computeSync(req.graph, req.cards));
      return;
    }
    inFlight = req;
    try {
      const payload = serializeLayoutInput(req.graph, req.cards);
      w.postMessage({ token: req.token, ...payload });
    } catch {
      inFlight = null;
      fallbackToSync(req);
    }
  }

  function compute(token, graph, cards) {
    if (disposed) return Promise.resolve(null);
    if (workerFailed) return Promise.resolve(computeSync(graph, cards));
    return new Promise((resolve) => {
      const req = { token, graph, cards, resolve };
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

  return { compute, dispose };
}
