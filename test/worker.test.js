import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';
import { database, register } from './database.js';

async function setup() {
  const DB = database();
  for (const id of ['alice', 'bob']) await register(DB, id);
  const objects = new Map();
  const MEDIA = {
    async put(key, body, options = {}) {
      objects.set(key, { body: new Uint8Array(body), httpMetadata: options.httpMetadata || {}, httpEtag: `"${key}"` });
    },
    async get(key) {
      return objects.get(key) || null;
    },
  };
  const env = { DB, MEDIA };
  return {
    DB,
    MEDIA,
    env,
    request: async (path, { user, method = 'GET', body, origin = 'https://tree.test', contentType = 'application/json', rawBody } = {}) => {
      const headers = { origin };
      if (contentType) headers['content-type'] = contentType;
      if (user) headers.cookie = `sid=${user}`;
      const payload = rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body);
      return worker.fetch(new Request(`https://tree.test/api${path}`, { method, headers, body: payload }), env);
    },
  };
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

const VALID_IMAGES = [
  ['image/jpeg', new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])],
  ['image/png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])],
  ['image/gif', new TextEncoder().encode('GIF87a\x01\x00\x01\x00')],
  ['image/gif', new TextEncoder().encode('GIF89a\x01\x00\x01\x00')],
  ['image/webp', new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20])],
];

test('media upload rejects PDFs, mismatched magic bytes, and truncated headers', async () => {
  const { request } = await setup();
  const badUploads = [
    ['application/pdf', 'INERT-MARKER-NOT-A-PDF'],
    ['application/pdf', '%PDF-1.4\n%test'],
    ['image/png', 'INERT-MARKER-NOT-A-PNG'],
    ['image/png', new Uint8Array([0xff, 0xd8, 0xff, 0xe0])],
    ['image/jpeg', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    ['image/jpeg', new Uint8Array([0xff, 0xd8])],
    ['image/png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a])],
    ['image/gif', new TextEncoder().encode('GIF89')],
    ['image/webp', new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42])],
    ['image/webp', new TextEncoder().encode('RIFF1234AVI ')],
  ];
  for (const [contentType, rawBody] of badUploads) {
    const res = await request('/tree/media', { user: 'alice', method: 'POST', contentType, rawBody });
    assert.equal(res.status, 415, `${contentType} should be rejected with 415`);
  }
});

test('media upload accepts verified image formats and serves them inline', async () => {
  const { request } = await setup();
  for (const [contentType, rawBody] of VALID_IMAGES) {
    const upload = await request('/tree/media', { user: 'alice', method: 'POST', contentType, rawBody });
    assert.equal(upload.status, 201, await upload.clone().text());
    const { media } = await upload.json();
    assert.equal(media.content_type, contentType);

    const fetched = await request(`/tree/media/${media.id}`);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.headers.get('content-type'), contentType);
    assert.equal(fetched.headers.get('content-disposition'), null);
    assert.equal(fetched.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(fetched.headers.get('content-security-policy'), 'sandbox');
    assert.deepEqual(new Uint8Array(await fetched.arrayBuffer()), rawBody);
  }
});

test('getMedia forces attachment disposition for legacy non-image objects', async () => {
  const { DB, MEDIA, request } = await setup();
  for (const [id, contentType, storedType] of [
    ['legacy-pdf', 'application/pdf', 'application/pdf'],
    ['legacy-unknown', 'application/octet-stream', undefined],
  ]) {
    const key = `trees/human/media/${id}`;
    await MEDIA.put(key, new TextEncoder().encode('%PDF-1.4'), storedType ? { httpMetadata: { contentType: storedType } } : {});
    DB.sqlite.prepare(
      'INSERT INTO media (tree_id, id, entity_id, content_type, bytes, uploaded_by, created_at, storage_key) VALUES (?, ?, NULL, ?, ?, ?, 0, ?)',
    ).run('human', id, contentType, 8, 'alice', key);

    const res = await request(`/tree/media/${id}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), contentType);
    assert.equal(res.headers.get('content-disposition'), 'attachment');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('content-security-policy'), 'sandbox');
  }
});
