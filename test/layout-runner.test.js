import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as force from 'd3-force';
import { createLayoutRunner, serializeLayoutInput } from '../public/layout-runner.js';
import { familyLayout } from '../public/layout.js';
import { familyGraph, fromRows } from '../public/tree.js';
import { cardLayout } from '../public/view.js';

const person = (id) => ({
  id,
  kind: 'person',
  deleted: 0,
  created_seq: 1,
  data: { given: id, notes: 'x'.repeat(200), birth_place: 'Kyoto' },
});
const parent = (id, p, c, type = 'birth') => ({ id, kind: 'parent', deleted: 0, data: { parent: p, child: c, type } });
const partner = (id, a, b) => ({ id, kind: 'partner', deleted: 0, data: { a, b, type: 'married' } });

function makeFixture() {
  const state = fromRows(1, [
    person('a'), person('b'), person('c'), person('d'),
    parent('ac', 'a', 'c'), parent('bc', 'b', 'c'), parent('ad', 'a', 'd'),
    partner('ab', 'a', 'b'),
  ]);
  const graph = familyGraph(state);
  const cards = new Map(graph.people.map((p) => [p.id, cardLayout(p.id, '1900–1980', false, (s) => s.length * 8)]));
  return { graph, cards };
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
      const cards = new Map(msg.cardEntries);
      const result = override ?? familyLayout(msg.graph, cards, force);
      worker.onmessage?.({
        data: { token: msg.token, layout: result.layout, posEntries: [...result.pos.entries()] },
      });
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

test('serializeLayoutInput strips person metadata and unused cards while preserving exact familyLayout output', () => {
  const { graph, cards } = makeFixture();
  const cardsWithExtra = new Map(cards);
  cardsWithExtra.set('unused-person', cardLayout('Unused', '', false, (s) => s.length * 8));

  const payload = serializeLayoutInput(graph, cardsWithExtra);
  assert.ok(payload.graph.people.every((p) => Object.keys(p).length === 1 && 'id' in p));
  assert.equal(payload.cardEntries.length, graph.people.length);
  assert.ok(payload.cardEntries.every(([id]) => id !== 'unused-person'));

  const reconstructedCards = new Map(payload.cardEntries);
  assert.deepEqual(familyLayout(payload.graph, reconstructedCards, force), familyLayout(graph, cards, force));
});

test('layout runner keeps one in-flight worker job, coalesces queued requests (latest-wins), rejects stale tokens, and cleans up on dispose', async () => {
  const { graph, cards } = makeFixture();
  const expected = familyLayout(graph, cards, force);
  const mock = makeMockWorker();
  let created = 0;
  const runner = createLayoutRunner({
    createWorker: () => { created++; return mock.worker; },
  });

  const p1 = runner.compute(1, graph, cards);
  const p2 = runner.compute(2, graph, cards);
  const p3 = runner.compute(3, graph, cards);
  const p4 = runner.compute(4, graph, cards);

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
  mock.worker.onmessage({ data: { token: 1, layout: { width: 0, height: 0 }, posEntries: [] } });

  // Token 4 completes and returns full layout + pos Map.
  mock.reply(1);
  const result4 = await p4;
  assert.ok(result4.pos instanceof Map);
  assert.deepEqual(result4, expected);

  // Subsequent call reuses the same long-lived worker.
  const p5 = runner.compute(5, graph, cards);
  assert.equal(created, 1);
  assert.equal(mock.messages.length, 3);
  assert.equal(mock.messages[2].token, 5);
  mock.reply(2);
  assert.deepEqual(await p5, expected);

  // Disposing terminates the worker and cancels any in-flight and pending requests.
  const p6 = runner.compute(6, graph, cards);
  const p7 = runner.compute(7, graph, cards);
  runner.dispose();
  assert.equal(mock.terminated, 1);
  assert.equal(await p6, null);
  assert.equal(await p7, null);
  assert.equal(await runner.compute(8, graph, cards), null);
});

test('layout runner falls back transparently to synchronous familyLayout when Worker is unavailable or fails', async () => {
  const { graph, cards } = makeFixture();
  const expected = familyLayout(graph, cards, force);

  // 1. Worker unavailable (Node.js default / typeof Worker === 'undefined').
  const noWorkerRunner = createLayoutRunner();
  assert.deepEqual(await noWorkerRunner.compute(1, graph, cards), expected);

  // 2. Worker constructor throws.
  const throwingRunner = createLayoutRunner({
    createWorker: () => { throw new Error('CSP blocked worker'); },
  });
  assert.deepEqual(await throwingRunner.compute(1, graph, cards), expected);

  // 3. Worker crashes mid-flight with a queued latest request.
  const mock = makeMockWorker();
  const crashingRunner = createLayoutRunner({ createWorker: () => mock.worker });
  const p1 = crashingRunner.compute(1, graph, cards);
  const p2 = crashingRunner.compute(2, graph, cards);
  mock.crash();
  assert.equal(await p1, null);
  assert.deepEqual(await p2, expected);
  assert.equal(mock.terminated, 1);
  // Subsequent calls stay on synchronous fallback without recreating worker.
  assert.deepEqual(await crashingRunner.compute(3, graph, cards), expected);

  // 4. Worker posts an error payload.
  const mock2 = makeMockWorker();
  const errorRunner = createLayoutRunner({ createWorker: () => mock2.worker });
  const pe = errorRunner.compute(1, graph, cards);
  mock2.failMessage(0, 'unexpected failure');
  assert.deepEqual(await pe, expected);
  assert.equal(mock2.terminated, 1);

  // 5. Worker postMessage throws.
  const brokenPostWorker = {
    onmessage: null,
    onerror: null,
    postMessage() { throw new Error('DataCloneError'); },
    terminate() {},
  };
  const postFailRunner = createLayoutRunner({ createWorker: () => brokenPostWorker });
  assert.deepEqual(await postFailRunner.compute(1, graph, cards), expected);
});
