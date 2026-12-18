import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
} from './vendor/d3-custom-7.9.0.esm.min.js';
import { familyLayout } from './layout.js';

const force = {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
};

self.onmessage = (event) => {
  const { token, graph, cardEntries } = event.data;
  try {
    const cards = new Map(cardEntries);
    const { layout, pos } = familyLayout(graph, cards, force);
    self.postMessage({ token, layout, posEntries: [...pos.entries()] });
  } catch (err) {
    self.postMessage({ token, error: err?.message || String(err) });
  }
};
