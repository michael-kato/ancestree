import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as force from 'd3-force';
import { createEdgeRouter, serializeRouteInput } from '../public/edge-router.js';
import { familyLayout } from '../public/layout.js';
import { familyGraph, fromRows } from '../public/tree.js';
import { cardLayout, connectionPaths } from '../public/view.js';

const person = (id, deleted = 0) => ({ id, kind: 'person', deleted, created_seq: 1, data: { given: id, notes: 'x'.repeat(200) } });
const parent = (id, p, c, type = 'birth', deleted = 0) => ({ id, kind: 'parent', deleted, data: { parent: p, child: c, type } });
const partner = (id, a, b, deleted = 0) => ({ id, kind: 'partner', deleted, data: { a, b, type: 'married' } });

function makeFixture() {
  const state = fromRows(1, [
    person('a'), person('b'), person('c'), person('deletedPerson', 1),
    parent('ac', 'a', 'c'), parent('bc', 'b', 'c', 'adoptive'),
    parent('dead', 'a', 'deletedPerson', 'birth', 1),
    partner('ab', 'a', 'b'),
  ]);
  const graph = familyGraph(state);
  const cards = new Map(graph.people.map((p) => [p.id, cardLayout(p.id, '', false, (s) => s.length * 8)]));
  const { pos } = familyLayout(graph, cards, force);
  return { state, graph, pos };
}

function makeMockWorker() {
  const messages = [];
  let terminated = 0;
  const worker = {
    onmessage: null,
    onerror: null,
    postMessage(msg) { messages.push(msg); },
    terminate() { terminated++; },
  };
  return {
    worker,
    messages,
    get terminated() { return terminated; },
    reply(index, override) {
      const msg = messages[index];
      const state = { entities: new Map(msg.entities.map((e) => [e.id, e])) };
      const pos = new Map(msg.posEntries);
      const edgeData = override ?? connectionPaths(state, msg.graph, pos);
      worker.onmessage?.({ data: { token: msg.token, edgeData } });
    },
    failMessage(index, error = 'worker boom') {
      const msg = messages[index];
      worker.onmessage?.({ data: { token: msg.token, error } });
    },
    crash() {
      worker.onerror?.(new Error('worker crashed'));
    },
  };
}

test('serializeRouteInput strips person data and deleted links while preserving exact connectionPaths output', () => {
  const { state, graph, pos } = makeFixture();
  const payload = serializeRouteInput(state, graph, pos);
  assert.ok(payload.entities.every((e) => e.kind !== 'person' && !e.deleted));
  assert.deepEqual(payload.entities.map((e) => e.id).sort(), ['ab', 'ac', 'bc']);
  assert.ok(payload.graph.people.every((p) => Object.keys(p).length === 1 && 'id' in p));
  const reconstructedState = { entities: new Map(payload.entities.map((e) => [e.id, e])) };
  const reconstructedPos = new Map(payload.posEntries);
  assert.deepEqual(connectionPaths(reconstructedState, payload.graph, reconstructedPos), connectionPaths(state, graph, pos));
});

test('edge router keeps one in-flight worker job and coalesces queued requests (latest-wins)', async () => {
  const { state, graph, pos } = makeFixture();
  const mock = makeMockWorker();
  let created = 0;
  const router = createEdgeRouter({
    createWorker: () => { created++; return mock.worker; },
  });

  const p1 = router.route(1, state, graph, pos);
  const p2 = router.route(2, state, graph, pos);
  const p3 = router.route(3, state, graph, pos);
  const p4 = router.route(4, state, graph, pos);

  // Only token 1 is in-flight; tokens 2 and 3 were superseded by token 4.
  assert.equal(created, 1);
  assert.equal(mock.messages.length, 1);
  assert.equal(mock.messages[0].token, 1);
  assert.equal(await p2, null);
  assert.equal(await p3, null);

  // When token 1 finishes while token 4 is pending, token 1 resolves to null and token 4 is dispatched.
  mock.reply(0);
  assert.equal(await p1, null);
  assert.equal(mock.messages.length, 2);
  assert.equal(mock.messages[1].token, 4);

  // Stale response for an old token is ignored.
  mock.worker.onmessage({ data: { token: 1, edgeData: [] } });

  // Token 4 completes and returns full edge data.
  mock.reply(1);
  const edges = await p4;
  assert.deepEqual(edges, connectionPaths(state, graph, pos));

  // Subsequent draw reuses the same long-lived worker.
  const p5 = router.route(5, state, graph, pos);
  assert.equal(created, 1);
  assert.equal(mock.messages.length, 3);
  assert.equal(mock.messages[2].token, 5);
  mock.reply(2);
  assert.deepEqual(await p5, connectionPaths(state, graph, pos));

  // Disposing terminates the worker and cancels any in-flight request.
  const p6 = router.route(6, state, graph, pos);
  router.dispose();
  assert.equal(mock.terminated, 1);
  assert.equal(await p6, null);
  assert.equal(await router.route(7, state, graph, pos), null);
});

test('edge router falls back transparently to synchronous routing when Worker is unavailable or fails', async () => {
  const { state, graph, pos } = makeFixture();
  const expected = connectionPaths(state, graph, pos);

  // 1. Worker unavailable (Node.js default / typeof Worker === 'undefined').
  const noWorkerRouter = createEdgeRouter();
  assert.deepEqual(await noWorkerRouter.route(1, state, graph, pos), expected);

  // 2. Worker constructor throws.
  const throwingRouter = createEdgeRouter({
    createWorker: () => { throw new Error('CSP blocked worker'); },
  });
  assert.deepEqual(await throwingRouter.route(1, state, graph, pos), expected);

  // 3. Worker crashes mid-flight with a queued latest request.
  const mock = makeMockWorker();
  const crashingRouter = createEdgeRouter({ createWorker: () => mock.worker });
  const p1 = crashingRouter.route(1, state, graph, pos);
  const p2 = crashingRouter.route(2, state, graph, pos);
  mock.crash();
  assert.equal(await p1, null);
  assert.deepEqual(await p2, expected);
  assert.equal(mock.terminated, 1);
  // Subsequent calls stay on synchronous fallback without recreating worker.
  assert.deepEqual(await crashingRouter.route(3, state, graph, pos), expected);

  // 4. Worker posts an error payload.
  const mock2 = makeMockWorker();
  const errorRouter = createEdgeRouter({ createWorker: () => mock2.worker });
  const pe = errorRouter.route(1, state, graph, pos);
  mock2.failMessage(0, 'unexpected failure');
  assert.deepEqual(await pe, expected);
  assert.equal(mock2.terminated, 1);
});
