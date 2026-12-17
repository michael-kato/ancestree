import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import worker from '../worker.js';
import { database, register } from './database.js';

async function setup() {
  const DB = database();
  for (const id of ['alice', 'bob']) await register(DB, id);
  const env = { DB, MEDIA: { get: async (key) => ({ body: key, httpMetadata: { contentType: 'image/png' } }) } };
  return { DB, request: async (path, { user, method = 'GET', body, origin = 'https://tree.test' } = {}) => {
    const headers = { origin, 'content-type': 'application/json' };
    if (user) headers.cookie = `sid=${user}`;
    return worker.fetch(new Request(`https://tree.test/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  } };
}
const add = (id, data = {}) => ({ id, kind: 'person', base_rev: 0, data: { given: id, ...data } });

test('public viewing and registered-user editing need no membership', async () => {
  const { request } = await setup();
  assert.equal((await request('/tree')).status, 200);
  assert.equal((await request('/tree/changesets', { method: 'POST', body: { ops: [add('a')] } })).status, 401);
  const created = await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [add('a')] } });
  assert.equal(created.status, 201, await created.clone().text());
  assert.equal((await request('/tree/changesets', { user: 'bob', method: 'POST', body: { ops: [{ id: 'a', base_rev: 1, data: { given: 'Updated' } }] } })).status, 201);
  const snapshot = await (await request('/tree')).json();
  assert.equal(snapshot.entities[0].created_by, 'alice');
  assert.equal(snapshot.entities[0].data.given, 'Updated');
  assert.equal('members' in snapshot, false);
  for (const path of ['/tree/log', '/tree/changes', '/tree/comments']) assert.equal((await request(path)).status, 200);
  assert.equal((await request('/me', { user: 'bob' })).status, 200);
});

test('server rejects locked edits, stale writes, forged locks and cross-site requests', async () => {
  const { request } = await setup();
  assert.equal((await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [add('a', { locked: true })] } })).status, 201);
  const edit = { id: 'a', base_rev: 1, data: { given: 'Changed', locked: true } };
  assert.equal((await request('/tree/changesets', { user: 'bob', method: 'POST', body: { ops: [edit] } })).status, 403);
  assert.equal((await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [edit] } })).status, 201);
  assert.equal((await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [edit] } })).status, 409);
  assert.equal((await request('/tree/changesets', { user: 'alice', method: 'POST', origin: 'https://other.test', body: { ops: [add('b')] } })).status, 403);
  for (const body of [null, [], 'text']) {
    const response = await request('/tree/changesets', { user: 'alice', method: 'POST', body });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'Send a JSON object');
  }
});

test('family creation, deletion, membership, roles and invites have no endpoints', async () => {
  const { request } = await setup();
  for (const [method, path] of [['POST', '/trees'], ['DELETE', '/tree'], ['GET', '/tree/members'], ['POST', '/tree/invites'], ['POST', '/invites/accept'], ['PATCH', '/tree/members/bob']]) {
    const response = await request(path, { method, user: 'alice', body: method === 'GET' || method === 'DELETE' ? undefined : {} });
    assert.ok([404, 405].includes(response.status), `${method} ${path}: ${response.status}`);
  }
});

test('comment authors keep edit and delete controls without a tree owner', async () => {
  const { request } = await setup();
  const response = await request('/tree/comments', { user: 'alice', method: 'POST', body: { body: 'Hello' } });
  assert.equal(response.status, 201);
  const { comment } = await response.json();
  assert.equal((await request(`/tree/comments/${comment.id}`, { user: 'bob', method: 'DELETE' })).status, 403);
  assert.equal((await request(`/tree/comments/${comment.id}`, { user: 'alice', method: 'PATCH', body: { body: 'Updated' } })).status, 200);
  assert.equal((await request(`/tree/comments/${comment.id}`, { user: 'alice', method: 'DELETE' })).status, 200);
});

test('json API responses include x-content-type-options nosniff and default no-store', async () => {
  const { request } = await setup();
  for (const [path, status] of [['/config', 200], ['/tree', 200], ['/me', 401], ['/does-not-exist', 404]]) {
    const res = await request(path);
    assert.equal(res.status, status, `${path}: expected ${status}, got ${res.status}`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${path}: missing nosniff`);
    assert.equal(res.headers.get('cache-control'), 'no-store', `${path}: expected default no-store`);
  }
  const commitRes = await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [add('sec')] } });
  assert.equal(commitRes.status, 201);
  assert.equal(commitRes.headers.get('x-content-type-options'), 'nosniff', '/tree/changesets: missing nosniff');
  assert.equal(commitRes.headers.get('cache-control'), 'no-store', '/tree/changesets: expected default no-store');
});

test('static assets define security headers and vendor D3 locally', () => {
  const headers = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');
  assert.match(headers, /^\s*Content-Security-Policy:\s*.+$/m);
  assert.match(headers, /^\s*X-Content-Type-Options:\s*nosniff$/m);
  assert.match(headers, /^\s*Referrer-Policy:\s*no-referrer$/m);
  assert.match(headers, /^\s*X-Frame-Options:\s*DENY$/m);

  const appJs = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const mapJs = readFileSync(new URL('../public/family-map/map.js', import.meta.url), 'utf8');
  assert.doesNotMatch(appJs, /cdn\.jsdelivr\.net/);
  assert.doesNotMatch(mapJs, /cdn\.jsdelivr\.net/);
  assert.match(appJs, /import \* as d3 from '\.\/vendor\/d3-7\.9\.0\.esm\.min\.js';/);
  assert.match(mapJs, /import \* as d3 from '\.\.\/vendor\/d3-7\.9\.0\.esm\.min\.js';/);
  assert.equal(existsSync(new URL('../public/vendor/d3-7.9.0.esm.min.js', import.meta.url)), true);
  assert.equal(existsSync(new URL('../public/vendor/d3-7.9.0.LICENSE.txt', import.meta.url)), true);
});

function trackQueries(DB) {
  let count = 0;
  const prepare = DB.prepare.bind(DB);
  DB.prepare = (sql) => {
    count += 1;
    return prepare(sql);
  };
  return { count: () => count, reset: () => { count = 0; } };
}

test('idle changes and log requests short-circuit using loaded tree seq', async () => {
  const { DB, request } = await setup();
  const queries = trackQueries(DB);

  // Empty tree (seq === 0): all cursors short-circuit to 1 D1 query (S.sharedTree).
  for (const [path, expectedNext] of [
    ['/tree/changes', 0],
    ['/tree/changes?since=0', 0],
    ['/tree/changes?since=-5', 0],
    ['/tree/changes?since=abc', 0],
    ['/tree/changes?since=7', 7],
  ]) {
    queries.reset();
    const res = await request(path);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { changesets: [], comments: [], next: expectedNext, more: false });
    assert.equal(queries.count(), 1, `expected 1 query for idle ${path}`);
  }

  for (const path of ['/tree/log', '/tree/log?after=0', '/tree/log?after=-5', '/tree/log?after=abc', '/tree/log?after=7']) {
    queries.reset();
    const res = await request(path);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { changesets: [], more: false });
    assert.equal(queries.count(), 1, `expected 1 query for idle ${path}`);
  }

  // Advance tree seq to 2 via one changeset (seq 1) and one comment (seq 2).
  assert.equal((await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [add('a')] } })).status, 201);
  assert.equal((await request('/tree/comments', { user: 'alice', method: 'POST', body: { body: 'Hello' } })).status, 201);

  // Non-idle requests still query D1 and return expected data.
  queries.reset();
  const nonIdleChanges = await request('/tree/changes?since=0');
  assert.equal(nonIdleChanges.status, 200);
  const nonIdleChangesBody = await nonIdleChanges.json();
  assert.equal(nonIdleChangesBody.changesets.length, 1);
  assert.equal(nonIdleChangesBody.comments.length, 1);
  assert.equal(nonIdleChangesBody.next, 2);
  assert.equal(nonIdleChangesBody.more, false);
  assert.ok(queries.count() > 1, 'non-idle /tree/changes should query D1');

  queries.reset();
  const nonIdleLog = await request('/tree/log?after=0');
  assert.equal(nonIdleLog.status, 200);
  assert.equal(nonIdleLog.headers.get('cache-control'), 'no-store');
  const nonIdleLogBody = await nonIdleLog.json();
  assert.equal(nonIdleLogBody.changesets.length, 1);
  assert.equal(nonIdleLogBody.more, false);
  assert.ok(queries.count() > 1, 'non-idle /tree/log should query D1');

  // Idle requests at since === c.tree.seq and since > c.tree.seq execute only 1 D1 query.
  for (const [since, expectedNext] of [[2, 2], [10, 10]]) {
    queries.reset();
    const res = await request(`/tree/changes?since=${since}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { changesets: [], comments: [], next: expectedNext, more: false });
    assert.equal(queries.count(), 1, `expected 1 query for idle /tree/changes?since=${since}`);
  }

  for (const cursor of [2, 10]) {
    queries.reset();
    const res = await request(`/tree/log?after=${cursor}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { changesets: [], more: false });
    assert.equal(queries.count(), 1, `expected 1 query for idle /tree/log?after=${cursor}`);
  }
});

test('100 idle polls execute 100 D1 queries for changes and log', async () => {
  const { DB, request } = await setup();
  assert.equal((await request('/tree/changesets', { user: 'alice', method: 'POST', body: { ops: [add('a')] } })).status, 201);
  assert.equal((await request('/tree/comments', { user: 'alice', method: 'POST', body: { body: 'Hello' } })).status, 201);
  const { tree } = await (await request('/tree')).json();
  const queries = trackQueries(DB);

  queries.reset();
  for (let i = 0; i < 100; i++) {
    const res = await request(`/tree/changes?since=${tree.seq}`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { changesets: [], comments: [], next: tree.seq, more: false });
  }
  assert.equal(queries.count(), 100);

  queries.reset();
  for (let i = 0; i < 100; i++) {
    const res = await request(`/tree/log?after=${tree.seq}`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { changesets: [], more: false });
  }
  assert.equal(queries.count(), 100);
});
