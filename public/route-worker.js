import { connectionPaths } from './view.js';

self.onmessage = (event) => {
  const { token, entities, graph, posEntries } = event.data;
  try {
    const state = { entities: new Map(entities.map((e) => [e.id, e])) };
    const pos = new Map(posEntries);
    const edgeData = connectionPaths(state, graph, pos);
    self.postMessage({ token, edgeData });
  } catch (err) {
    self.postMessage({ token, error: err?.message || String(err) });
  }
};
