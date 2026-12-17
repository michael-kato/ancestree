import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';
import { database, register } from './database.js';

async function setup() {
  const DB = database();
  for (const id of ['alice', 'bob']) await register(DB, id);
  const stored = new Map();
  const env = {
    DB,
    MEDIA: {
      put: async (key, body, opts) => { stored.set(key, { body, httpMetadata: opts?.httpMetadata }); },
      get: async (key) => stored.get(key) || { body: key, httpMetadata: { contentType: 'image/png' } },
    },
  };
  return { DB, env, request: async (path, { user, method = 'GET', body, origin = 'https://tree.test' } = {}) => {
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

function countingStream(totalBytes, chunkSize = 65536, { prefix = '', suffix = '', fill = 0x61 } = {}) {
  const pre = new TextEncoder().encode(prefix);
  const suf = new TextEncoder().encode(suffix);
  let sent = 0;
  let bytesRead = 0;
  let cancelled = false;
  const total = pre.byteLength + totalBytes + suf.byteLength;
  const stream = new ReadableStream({
    pull(controller) {
      if (sent >= total) {
        controller.close();
        return;
      }
      const end = Math.min(sent + chunkSize, total);
      const out = new Uint8Array(end - sent);
      let pos = 0;
      if (sent < pre.byteLength) {
        const take = Math.min(pre.byteLength - sent, out.byteLength);
        out.set(pre.subarray(sent, sent + take), pos);
        pos += take;
      }
      const bodyEnd = pre.byteLength + totalBytes;
      if (pos < out.byteLength && sent + pos < bodyEnd) {
        const take = Math.min(bodyEnd - (sent + pos), out.byteLength - pos);
        out.fill(fill, pos, pos + take);
        pos += take;
      }
      if (pos < out.byteLength) {
        const sufStart = sent + pos - bodyEnd;
        const take = out.byteLength - pos;
        out.set(suf.subarray(sufStart, sufStart + take), pos);
      }
      sent = end;
      bytesRead += out.byteLength;
      controller.enqueue(out);
    },
    cancel() {
      cancelled = true;
    },
  }, { highWaterMark: 0 });
  return { stream, stats: () => ({ bytesRead, cancelled }) };
}

test('unauthenticated protected writes return 401 without reading the request body', async () => {
  const { env } = await setup();
  const { stream, stats } = countingStream(2 * 1024 * 1024, 65536, { prefix: '{"ops":"', suffix: '"}' });
  const req = new Request('https://tree.test/api/tree/changesets', {
    method: 'POST',
    headers: { origin: 'https://tree.test', 'content-type': 'application/json' },
    body: stream,
    duplex: 'half',
  });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 401);
  assert.equal(stats().bytesRead, 0);
});

test('oversized JSON bodies are rejected with 413 before buffering the full stream', async () => {
  const { env } = await setup();
  const { stream, stats } = countingStream(2 * 1024 * 1024, 16384, { prefix: '{"token":"', suffix: '"}' });
  const req = new Request('https://tree.test/api/auth/verify', {
    method: 'POST',
    headers: { origin: 'https://tree.test', 'content-type': 'application/json' },
    body: stream,
    duplex: 'half',
  });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 413);
  const s = stats();
  assert.ok(s.bytesRead < 2 * 1024 * 1024, `expected early abort, read ${s.bytesRead}`);
  assert.ok(s.bytesRead <= 64 * 1024 + 16384, `expected stop within one chunk of 64 KiB, read ${s.bytesRead}`);
  assert.equal(s.cancelled, true);

  // Declared Content-Length over limit rejects immediately with 0 bytes read.
  const { stream: clStream, stats: clStats } = countingStream(128 * 1024, 16384, { prefix: '{"token":"', suffix: '"}' });
  const clReq = new Request('https://tree.test/api/auth/verify', {
    method: 'POST',
    headers: {
      origin: 'https://tree.test',
      'content-type': 'application/json',
      'content-length': String(2 * 1024 * 1024),
    },
    body: clStream,
    duplex: 'half',
  });
  const clRes = await worker.fetch(clReq, env);
  assert.equal(clRes.status, 413);
  assert.equal(clStats().bytesRead, 0);
});

test('media uploads enforce 10 MiB cap while streaming and preserve validation errors', async () => {
  const { env } = await setup();
  const headers = { origin: 'https://tree.test', cookie: 'sid=alice', 'content-type': 'image/png' };

  // Oversized 12 MiB chunked stream stops within one chunk of 10 MiB.
  const { stream, stats } = countingStream(12 * 1024 * 1024, 65536);
  const overRes = await worker.fetch(new Request('https://tree.test/api/tree/media', {
    method: 'POST', headers, body: stream, duplex: 'half',
  }), env);
  assert.equal(overRes.status, 413);
  assert.equal((await overRes.json()).error, 'Files can be at most 10 MB');
  const s = stats();
  assert.ok(s.bytesRead <= 10 * 1024 * 1024 + 65536, `expected stop within one chunk of 10 MiB, read ${s.bytesRead}`);
  assert.equal(s.cancelled, true);

  // Unsupported media type returns 415 without reading body.
  const { stream: badTypeStream, stats: badTypeStats } = countingStream(1024);
  const badTypeRes = await worker.fetch(new Request('https://tree.test/api/tree/media', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'text/plain' },
    body: badTypeStream,
    duplex: 'half',
  }), env);
  assert.equal(badTypeRes.status, 415);
  assert.equal(badTypeStats().bytesRead, 0);

  // Empty media upload returns 400.
  const emptyRes = await worker.fetch(new Request('https://tree.test/api/tree/media', {
    method: 'POST', headers, body: new Uint8Array(0),
  }), env);
  assert.equal(emptyRes.status, 400);
  assert.equal((await emptyRes.json()).error, 'The file is empty');

  // Valid media upload succeeds with 201.
  const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const okRes = await worker.fetch(new Request('https://tree.test/api/tree/media', {
    method: 'POST', headers, body: payload,
  }), env);
  assert.equal(okRes.status, 201);
  const { media } = await okRes.json();
  assert.equal(media.bytes, payload.byteLength);
  assert.equal(media.content_type, 'image/png');
});

test('invalid JSON returns 400 and legitimate large changesets within 1 MiB succeed', async () => {
  const { env } = await setup();
  const badJsonRes = await worker.fetch(new Request('https://tree.test/api/tree/changesets', {
    method: 'POST',
    headers: { origin: 'https://tree.test', cookie: 'sid=alice', 'content-type': 'application/json' },
    body: '{not-json',
  }), env);
  assert.equal(badJsonRes.status, 400);
  assert.equal((await badJsonRes.json()).error, 'Request body is not valid JSON');

  // A legitimate changeset larger than 64 KiB (e.g. 50 people with 3,000-char notes = ~155 KiB) succeeds.
  const ops = Array.from({ length: 50 }, (_, i) => add(`p${i}`, { notes: 'x'.repeat(3000) }));
  const okRes = await worker.fetch(new Request('https://tree.test/api/tree/changesets', {
    method: 'POST',
    headers: { origin: 'https://tree.test', cookie: 'sid=alice', 'content-type': 'application/json' },
    body: JSON.stringify({ ops }),
  }), env);
  assert.equal(okRes.status, 201, await okRes.clone().text());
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
    assert.equal(res.headers.get('cache-control'), null);
    assert.deepEqual(await res.json(), { changesets: [], comments: [], next: expectedNext, more: false });
    assert.equal(queries.count(), 1, `expected 1 query for idle ${path}`);
  }

  for (const path of ['/tree/log', '/tree/log?after=0', '/tree/log?after=-5', '/tree/log?after=abc', '/tree/log?after=7']) {
    queries.reset();
    const res = await request(path);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), null);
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
  assert.equal(nonIdleLog.headers.get('cache-control'), null);
  const nonIdleLogBody = await nonIdleLog.json();
  assert.equal(nonIdleLogBody.changesets.length, 1);
  assert.equal(nonIdleLogBody.more, false);
  assert.ok(queries.count() > 1, 'non-idle /tree/log should query D1');

  // Idle requests at since === c.tree.seq and since > c.tree.seq execute only 1 D1 query.
  for (const [since, expectedNext] of [[2, 2], [10, 10]]) {
    queries.reset();
    const res = await request(`/tree/changes?since=${since}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), null);
    assert.deepEqual(await res.json(), { changesets: [], comments: [], next: expectedNext, more: false });
    assert.equal(queries.count(), 1, `expected 1 query for idle /tree/changes?since=${since}`);
  }

  for (const cursor of [2, 10]) {
    queries.reset();
    const res = await request(`/tree/log?after=${cursor}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), null);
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
