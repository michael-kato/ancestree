// Static files are served from public/ by Workers Assets.
import * as S from './store.js';
import { Invalid, Conflict, Forbidden } from './public/tree.js';
import { TreeCoordinator } from './coordinator.js';

export { TreeCoordinator };

const localCoordinators = new WeakMap();
function coordinatorFor(env, treeId) {
  if (env.TREE_COORDINATOR) {
    return env.TREE_COORDINATOR.get(env.TREE_COORDINATOR.idFromName(treeId));
  }
  let byTree = localCoordinators.get(env.DB);
  if (!byTree) {
    byTree = new Map();
    localCoordinators.set(env.DB, byTree);
  }
  if (!byTree.has(treeId)) byTree.set(treeId, new TreeCoordinator(null, env));
  return byTree.get(treeId);
}

function coordinatorRequest(env, treeId, path, method, payload) {
  return coordinatorFor(env, treeId).fetch(
    new Request(`https://tree-coordinator${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  );
}

const MINUTE = 60_000, DAY = 86_400_000;
const SESSION_MS = 30 * DAY, LOGIN_MS = 15 * MINUTE;
const LOGINS_PER_WINDOW = 3;
const PAGE = 500;
const SHARED_TREE_ID = 'human';
const MAX_JSON_BYTES = 64 * 1024;
const MAX_CHANGESET_BYTES = 1024 * 1024;
const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      ...headers,
    },
  });

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const newToken = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
async function hash(token) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function readBoundedBytes(req, maxBytes, message) {
  const contentLength = req.headers.get('content-length');
  if (contentLength !== null) {
    const declared = Number.parseInt(contentLength, 10);
    if (!Number.isNaN(declared) && declared > maxBytes) throw new HttpError(413, message);
  }
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new HttpError(413, message);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function cookie(req, name) {
  const m = (req.headers.get('cookie') || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? m[1] : null;
}
const sessionCookie = (token, maxAgeS) => `sid=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeS}`;

function str(v, field, min, max) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (s.length < min || s.length > max) throw new HttpError(400, min ? `${field} must be ${min}–${max} characters` : `${field} is too long`);
  return s;
}
function email(v) {
  const e = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (!EMAIL.test(e) || e.length > 254) throw new HttpError(400, 'Enter a valid email address');
  return e;
}
function id(v, field) {
  if (typeof v !== 'string' || !ID.test(v)) throw new HttpError(400, `${field} must be an id`);
  return v;
}
async function verifyTurnstile(env, token, ip) {
  const form = new FormData();
  form.append('secret', env.TURNSTILE_SECRET);
  form.append('response', String(token || ''));
  if (ip) form.append('remoteip', ip);
  const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
  const out = await r.json();
  if (!out.success) throw new HttpError(400, "Confirm you're not a robot, then try again");
}

// Handlers. c = { req, env, ctx, url, params, now, user, tree, body }

async function login(c) {
  const { env } = c;
  const addr = email(c.body.email);
  await verifyTurnstile(env, c.body.turnstile, c.req.headers.get('cf-connecting-ip'));
  if ((await S.recentLogins(env.DB, addr, c.now - LOGIN_MS)) >= LOGINS_PER_WINDOW) {
    throw new HttpError(429, 'Too many sign-in links requested. Wait 15 minutes, then try again.');
  }
  const token = newToken();
  await S.addLogin(env.DB, await hash(token), addr, c.now, c.now + LOGIN_MS);
  const link = `${c.url.origin}/auth#token=${token}`;
  await S.sendMail(env, addr, 'Your Ancestree sign-in link',
    `Sign in to Ancestree:\n\n${link}\n\nThe link works once and expires in 15 minutes. If you didn't ask for it, ignore this email.`);
  return json({ ok: true });
}

async function verify(c) {
  const addr = await S.takeLogin(c.env.DB, await hash(String(c.body.token || '')), c.now);
  if (!addr) throw new HttpError(400, 'This sign-in link has expired or was already used. Request a new one.');
  const user = await S.userByEmail(c.env.DB, addr, crypto.randomUUID(), c.now);
  return json({ user }, 200, await startSession(c, user));
}

async function startSession(c, user) {
  const token = newToken();
  await S.addSession(c.env.DB, await hash(token), user.id, c.now + SESSION_MS);
  return { 'set-cookie': sessionCookie(token, SESSION_MS / 1000) };
}

async function logout(c) {
  const token = cookie(c.req, 'sid');
  if (token) await S.dropSession(c.env.DB, await hash(token));
  return json({ ok: true }, 200, { 'set-cookie': sessionCookie('', 0) });
}

const config = (c) => json({ turnstile_sitekey: c.env.TURNSTILE_SITEKEY });

async function me(c) {
  return json({ user: c.user });
}

async function renameMe(c) {
  const name = str(c.body.name, 'Name', 1, 80);
  if (name !== c.user.name) {
    await S.renameUser(c.env.DB, c.user.id, name, SHARED_TREE_ID);
  }
  return json({ user: { ...c.user, name } });
}

function etagMatches(header, etag) {
  if (!header || !etag) return false;
  if (header.trim() === '*') return true;
  const normalized = etag.replace(/^W\//, '');
  return header.split(',').some((tag) => tag.trim().replace(/^W\//, '') === normalized);
}

function serializeEntityRaw(row) {
  return `{"id":${JSON.stringify(row.id)},"kind":${JSON.stringify(row.kind)},"rev":${row.rev},"data":${row.data},"deleted":${row.deleted},"created_seq":${row.created_seq},"seq":${row.seq},"created_by":${JSON.stringify(row.created_by ?? null)}}`;
}

function serializeOpRaw(op) {
  return `{"entity_id":${JSON.stringify(op.entity_id)},"kind":${JSON.stringify(op.kind)},"rev":${op.rev},"data":${op.data},"deleted":${op.deleted},"created_by":${JSON.stringify(op.created_by ?? null)}}`;
}

function serializeChangesetRaw(cs) {
  const opsJson = cs.ops.length ? `[${cs.ops.map(serializeOpRaw).join(',')}]` : '[]';
  return `{"seq":${cs.seq},"user_id":${JSON.stringify(cs.user_id)},"user_name":${JSON.stringify(cs.user_name ?? null)},"message":${JSON.stringify(cs.message)},"created_at":${cs.created_at},"ops":${opsJson}}`;
}

function serializeChangesetsRaw(sets) {
  return sets.length ? `[${sets.map(serializeChangesetRaw).join(',')}]` : '[]';
}

async function cachedJson(c, { etag, cachePath, buildBody }) {
  const clientHeaders = { etag, 'cache-control': 'public, no-cache', 'x-content-type-options': 'nosniff' };
  if (etagMatches(c.req.headers.get('if-none-match'), etag)) {
    return new Response(null, { status: 304, headers: clientHeaders });
  }

  const cache = typeof caches !== 'undefined' && caches?.default ? caches.default : null;
  const cacheKey = cache ? new Request(`${c.url.origin}${cachePath}`) : null;
  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      return new Response(cached.body, {
        status: 200,
        headers: { 'content-type': 'application/json', ...clientHeaders },
      });
    }
  }

  const body = await buildBody();
  if (cache) {
    const edgeResponse = new Response(body, {
      status: 200,
      headers: {
        'content-type': 'application/json',
        etag,
        'cache-control': 'public, max-age=31536000, immutable',
      },
    });
    const put = cache.put(cacheKey, edgeResponse);
    if (c.ctx?.waitUntil) c.ctx.waitUntil(put);
    else await put;
  }

  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/json', ...clientHeaders },
  });
}

async function getTree(c) {
  // Read the sequence before entities so polling cannot miss an edit.
  const tree = c.tree;
  const view = c.url.searchParams.get('view') === 'map' ? 'map' : 'default';
  return cachedJson(c, {
    etag: `"${tree.id}:${tree.seq}:${view}"`,
    cachePath: `/__cache/tree/${encodeURIComponent(tree.id)}/${tree.seq}/${view}`,
    buildBody: async () => {
      if (view === 'map') {
        const rows = await S.liveEntitiesRaw(c.env.DB, tree.id, { stripNotes: true });
        const entitiesJson = `[${rows.map(serializeEntityRaw).join(',')}]`;
        return `{"tree":${JSON.stringify(tree)},"entities":${entitiesJson},"now":${c.now}}`;
      }
      const rows = await S.liveEntitiesRaw(c.env.DB, tree.id);
      const entitiesJson = `[${rows.map(serializeEntityRaw).join(',')}]`;
      return `{"tree":${JSON.stringify({ id: tree.id, seq: tree.seq })},"entities":${entitiesJson},"now":${c.now}}`;
    },
  });
}

async function getCommentCounts(c) {
  const tree = c.tree;
  const commentSeq = tree.comment_seq ?? 0;
  return cachedJson(c, {
    etag: `"${tree.id}:${commentSeq}:comment-counts"`,
    cachePath: `/__cache/comment-counts/${encodeURIComponent(tree.id)}/${commentSeq}`,
    buildBody: async () => {
      const counts = await S.commentCounts(c.env.DB, tree.id);
      // The client treats comments created by now as already counted.
      return JSON.stringify({
        tree: { id: tree.id, comment_seq: commentSeq },
        comment_counts: counts,
        now: c.now,
      });
    },
  });
}

async function commit(c) {
  const message = str(c.body.message || 'Edit', 'message', 1, 200);
  return coordinatorRequest(c.env, c.tree.id, '/commit', 'POST', {
    treeId: c.tree.id,
    treeSeq: c.tree.seq,
    user: c.user,
    message,
    ops: c.body.ops,
    now: c.now,
  });
}

const after = (c, name) => Math.max(0, Number.parseInt(c.url.searchParams.get(name) || '0', 10) || 0);

async function log(c) {
  const cursor = after(c, 'after');
  if (cursor >= c.tree.seq) return json({ changesets: [], more: false });

  const cache = typeof caches !== 'undefined' && caches?.default ? caches.default : null;
  const cacheKey = cache && cursor + PAGE <= c.tree.seq
    ? new Request(`${c.url.origin}/__cache/log/${encodeURIComponent(c.tree.id)}/${cursor}/${PAGE}`)
    : null;
  const fullHeaders = {
    'content-type': 'application/json',
    'x-content-type-options': 'nosniff',
    'cache-control': 'public, max-age=31536000, immutable',
  };
  if (cacheKey) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      return new Response(cached.body, { status: 200, headers: fullHeaders });
    }
  }

  const sets = await S.changesetsRaw(c.env.DB, c.tree.id, cursor, PAGE);
  const full = sets.length === PAGE;
  const body = `{"changesets":${serializeChangesetsRaw(sets)},"more":${full}}`;
  if (full) {
    // A full page can never change, so browsers and the edge may keep it forever.
    if (cache) {
      const putKey = cacheKey || new Request(`${c.url.origin}/__cache/log/${encodeURIComponent(c.tree.id)}/${cursor}/${PAGE}`);
      const edgeResponse = new Response(body, { status: 200, headers: fullHeaders });
      const put = cache.put(putKey, edgeResponse);
      if (c.ctx?.waitUntil) c.ctx.waitUntil(put);
      else await put;
    }
    return new Response(body, { status: 200, headers: fullHeaders });
  }
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    },
  });
}

async function changes(c) {
  const since = after(c, 'since');
  const rawCommentSince = c.url.searchParams.get('comment_since');
  const commentSince = rawCommentSince == null || rawCommentSince === '' ? since : after(c, 'comment_since');
  const wantChanges = since < c.tree.seq;
  const wantComments = commentSince < c.tree.comment_seq;
  if (!wantChanges && !wantComments) {
    return json({ changesets: [], comments: [], next: since, next_comment: commentSince, more: false });
  }
  const [sets, notes] = await Promise.all([
    wantChanges ? S.changesetsRaw(c.env.DB, c.tree.id, since, PAGE) : [],
    wantComments ? S.commentsSince(c.env.DB, c.tree.id, commentSince, PAGE) : [],
  ]);
  const next = sets.length ? sets[sets.length - 1].seq : since;
  const nextComment = notes.length ? notes[notes.length - 1].seq : commentSince;
  const more = sets.length === PAGE || notes.length === PAGE;
  const body = `{"changesets":${serializeChangesetsRaw(sets)},"comments":${JSON.stringify(notes)},"next":${next},"next_comment":${nextComment},"more":${more}}`;
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    },
  });
}

async function listComments(c) {
  const target = c.url.searchParams.get('target') || null;
  if (target) id(target, 'target');
  const tree = c.tree;
  const commentSeq = tree.comment_seq ?? 0;
  const etag = target
    ? `"${tree.id}:${commentSeq}:comments:target:${target}"`
    : `"${tree.id}:${commentSeq}:comments:chat"`;
  const cachePath = target
    ? `/__cache/comments/${encodeURIComponent(tree.id)}/${commentSeq}/target/${encodeURIComponent(target)}`
    : `/__cache/comments/${encodeURIComponent(tree.id)}/${commentSeq}/chat`;
  return cachedJson(c, {
    etag,
    cachePath,
    buildBody: async () => JSON.stringify({ comments: await S.comments(c.env.DB, tree.id, target) }),
  });
}

async function addComment(c) {
  const note = {
    id: crypto.randomUUID(),
    target_id: c.body.target ? id(c.body.target, 'target') : null,
    parent_id: c.body.parent ? id(c.body.parent, 'parent') : null,
    user_id: c.user.id,
    body: str(c.body.body, 'Comment', 1, 4000),
    created_at: c.now,
  };
  await S.addComment(c.env.DB, c.tree.id, note);
  return json({ comment: { ...note, user_name: c.user.name } }, 201);
}

async function ownComment(c) {
  const note = 'comment' in c ? c.comment : await S.comment(c.env.DB, c.tree.id, c.params.id);
  if (!note || note.deleted_at) throw new HttpError(404, 'That comment no longer exists');
  if (note.user_id !== c.user.id) {
    throw new HttpError(403, 'Only the person who wrote this comment can change it');
  }
}

async function editComment(c) {
  await ownComment(c);
  const body = str(c.body.body, 'Comment', 1, 4000);
  await S.editComment(c.env.DB, c.tree.id, c.params.id, body, c.now);
  return json({ ok: true });
}

async function deleteComment(c) {
  await ownComment(c);
  await S.deleteComment(c.env.DB, c.tree.id, c.params.id, c.now);
  return json({ ok: true });
}

function matchesBytes(b, offset, sig) {
  if (b.length < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) if (b[offset + i] !== sig[i]) return false;
  return true;
}

function matchesImageMagic(type, buffer) {
  const b = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  switch (type) {
    case 'image/jpeg':
      return matchesBytes(b, 0, [0xff, 0xd8, 0xff]);
    case 'image/png':
      return matchesBytes(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'image/gif':
      return matchesBytes(b, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || matchesBytes(b, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
    case 'image/webp':
      return matchesBytes(b, 0, [0x52, 0x49, 0x46, 0x46]) && matchesBytes(b, 8, [0x57, 0x45, 0x42, 0x50]);
    default:
      return false;
  }
}

async function uploadMedia(c) {
  const type = (c.req.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!MEDIA_TYPES.includes(type)) throw new HttpError(415, 'Upload a JPEG, PNG, WebP or GIF image');
  const bytes = await readBoundedBytes(c.req, MAX_MEDIA_BYTES, 'Files can be at most 10 MB');
  if (bytes.byteLength === 0) throw new HttpError(400, 'The file is empty');
  if (!matchesImageMagic(type, bytes)) throw new HttpError(415, 'File content does not match its image type');
  const entity = c.url.searchParams.get('entity');
  const m = {
    id: crypto.randomUUID(), entity_id: entity ? id(entity, 'entity') : null, content_type: type,
    bytes: bytes.byteLength, uploaded_by: c.user.id, created_at: c.now,
  };
  await S.putMedia(c.env.DB, c.env.MEDIA, c.tree.id, m, bytes);
  return json({ media: m }, 201);
}

async function getMedia(c) {
  const mediaId = id(c.params.id, 'id');
  const ifNoneMatch = c.req.headers.get('if-none-match');
  const cache = typeof caches !== 'undefined' && caches?.default ? caches.default : null;
  const cacheKey = cache
    ? new Request(`${c.url.origin}/__cache/media/${encodeURIComponent(c.tree.id)}/${encodeURIComponent(mediaId)}`)
    : null;
  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const cachedEtag = cached.headers.get('etag');
      if (cachedEtag && etagMatches(ifNoneMatch, cachedEtag)) {
        cached.body?.cancel?.().catch(() => {});
        return new Response(null, { status: 304, headers: cached.headers });
      }
      return cached;
    }
  }

  const obj = await S.getMedia(c.env.DB, c.env.MEDIA, c.tree.id, mediaId);
  if (!obj) throw new HttpError(404, 'File not found');
  const contentType = obj.httpMetadata?.contentType || 'application/octet-stream';
  const headers = {
    'content-type': contentType,
    'cache-control': 'public, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff',
    'content-security-policy': 'sandbox',
  };
  if (obj.httpEtag) headers.etag = obj.httpEtag;
  const mime = contentType.split(';')[0].trim().toLowerCase();
  if (!MEDIA_TYPES.includes(mime)) headers['content-disposition'] = 'attachment';

  const response = new Response(obj.body, { status: 200, headers });
  const isNotModified = Boolean(obj.httpEtag && etagMatches(ifNoneMatch, obj.httpEtag));
  if (cache) {
    const put = cache.put(cacheKey, isNotModified ? response : response.clone());
    if (c.ctx?.waitUntil) c.ctx.waitUntil(put);
    else await put;
  }
  if (isNotModified) {
    if (!cache) response.body?.cancel?.().catch(() => {});
    return new Response(null, { status: 304, headers });
  }
  return response;
}

// Town, State, Country suggestions for birthplaces, from Photon (OpenStreetMap). Proxied so
// browsers only talk to us, and cached at the edge since place names rarely change.
const PLACE_LAYERS = ['city', 'locality', 'district', 'county', 'state', 'country'];
async function places(c) {
  const q = (c.url.searchParams.get('q') || '').trim().slice(0, 100);
  if (q.length < 2) return json({ places: [] });
  const url = new URL('https://photon.komoot.io/api/');
  url.searchParams.set('q', q);
  url.searchParams.set('limit', '8');
  url.searchParams.set('lang', 'en');
  for (const l of PLACE_LAYERS) url.searchParams.append('layer', l);
  const r = await fetch(url, {
    headers: { 'user-agent': 'Ancestree family tree (+https://ancestree.michaelkato.work)' },
    cf: { cacheTtl: 30 * 86400, cacheEverything: true },
  });
  if (!r.ok) throw new HttpError(502, 'Place suggestions are unavailable right now. Type the place instead.');
  const { features = [] } = await r.json();
  const labels = features.map(({ properties: p }) => [...new Set([p.name, p.state, p.country].filter(Boolean))].join(', '));
  return json({ places: [...new Set(labels)].slice(0, 6) }, 200, { 'cache-control': 'private, max-age=86400' });
}

const ROUTES = [
  ['GET', '/api/config', config, 'public'],
  ['POST', '/api/auth/login', login, 'public'],
  ['POST', '/api/auth/verify', verify, 'public'],
  ['POST', '/api/auth/logout', logout, 'public'],
  ['GET', '/api/me', me, 'user'],
  ['PATCH', '/api/me', renameMe, 'user'],
  ['GET', '/api/places', places, 'user'],
  ['GET', '/api/tree', getTree, 'public', { tree: 'seq' }],
  ['GET', '/api/tree/comment-counts', getCommentCounts, 'public', { tree: 'seq' }],
  ['POST', '/api/tree/changesets', commit, 'user', { tree: 'seq', maxBytes: MAX_CHANGESET_BYTES }],
  ['GET', '/api/tree/log', log, 'public', { tree: 'seq' }],
  ['GET', '/api/tree/changes', changes, 'public', { tree: 'seq' }],
  ['GET', '/api/tree/comments', listComments, 'public', { tree: 'seq' }],
  ['POST', '/api/tree/comments', addComment, 'user', { tree: 'id' }],
  ['PATCH', '/api/tree/comments/:id', editComment, 'user', { tree: 'id', comment: true }],
  ['DELETE', '/api/tree/comments/:id', deleteComment, 'user', { tree: 'id', comment: true }],
  ['POST', '/api/tree/media', uploadMedia, 'user', { tree: 'id' }],
  ['GET', '/api/tree/media/:id', getMedia, 'public', { tree: 'id' }],
].map(([method, path, handler, access, opts = {}]) => ({
  method, handler, access,
  tree: opts.tree || null,
  comment: Boolean(opts.comment),
  maxBytes: opts.maxBytes ?? MAX_JSON_BYTES,
  pattern: new RegExp('^' + path.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'),
}));

async function handle(req, env, ctx) {
  const url = new URL(req.url);
  const candidates = ROUTES.filter((r) => r.pattern.test(url.pathname));
  if (!candidates.length) throw new HttpError(404, 'Not found');
  const route = candidates.find((r) => r.method === req.method);
  if (!route) throw new HttpError(405, 'Method not allowed');
  // Cookie auth + same-origin check blocks cross-site form posts.
  if (req.method !== 'GET' && req.headers.get('origin') !== url.origin) throw new HttpError(403, 'Cross-site request blocked');

  const c = { req, env, ctx, url, params: url.pathname.match(route.pattern).groups || {}, now: Date.now(), body: {} };
  const needsUser = route.access !== 'public';
  const token = needsUser ? cookie(req, 'sid') : null;
  if (needsUser && !token) throw new HttpError(401, 'Sign in to continue');
  const tokenHash = token ? await hash(token) : null;

  const userPromise = tokenHash ? S.sessionUser(env.DB, tokenHash, c.now) : null;
  const treePromise = route.tree === 'seq' ? S.sharedTree(env.DB) : null;
  const commentPromise = route.comment ? S.comment(env.DB, SHARED_TREE_ID, c.params.id) : null;

  const [user, tree, note] = await Promise.all([userPromise, treePromise, commentPromise]);
  if (needsUser) {
    c.user = user;
    if (!c.user) throw new HttpError(401, 'Sign in to continue');
  }
  if ((req.method === 'POST' || req.method === 'PATCH') && route.handler !== uploadMedia) {
    if (!(req.headers.get('content-type') || '').startsWith('application/json')) throw new HttpError(415, 'Send JSON');
    const bytes = await readBoundedBytes(req, route.maxBytes, 'Request body is too large');
    try {
      c.body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new HttpError(400, 'Request body is not valid JSON');
    }
    if (!c.body || typeof c.body !== 'object' || Array.isArray(c.body)) throw new HttpError(400, 'Send a JSON object');
  }
  if (route.tree === 'seq') {
    c.tree = tree;
    if (!c.tree) throw new HttpError(503, 'The shared tree is not ready');
  } else if (route.tree === 'id') {
    c.tree = { id: SHARED_TREE_ID };
  }
  if (route.comment) c.comment = note;
  return route.handler(c);
}

export default {
  async fetch(req, env, ctx) {
    try {
      return await handle(req, env, ctx);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      if (e instanceof Forbidden) return json({ error: e.message }, 403);
      if (e instanceof Invalid) return json({ error: e.message }, 400);
      if (e instanceof Conflict) return json({ error: e.message, conflict: true }, 409);
      console.error(e);
      return json({ error: 'Something went wrong on our side. Try again.' }, 500);
    }
  },
};
