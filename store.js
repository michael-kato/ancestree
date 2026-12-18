// D1, R2 and email access. No HTTP or authorization decisions live here.

const parse = (row) => (row ? { ...row, data: JSON.parse(row.data) } : row);

// Fast synchronous 128-bit fingerprint of serialized entity JSON so no-op detection
// matches JSON.stringify equality without retaining large person notes in memory.
export function hashDataString(s) {
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9, h3 = 0x85ebca6b, h4 = 0xc2b2ae35;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    h3 = Math.imul((h3 << 5) - h3 + c, 0xc2b2ae35);
    h4 = Math.imul(h4 ^ (c * 31 + i), 0x27d4eb2d);
  }
  return `${s.length}:${h1 >>> 0}:${h2 >>> 0}:${h3 >>> 0}:${h4 >>> 0}`;
}

// Users, logins, sessions

export async function recentLogins(db, email, since) {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM login WHERE email = ? AND created_at > ?').bind(email, since).first();
  return r.n;
}

export function addLogin(db, tokenHash, email, now, expiresAt) {
  return db.prepare('INSERT INTO login (token_hash, email, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(tokenHash, email, now, expiresAt).run();
}

export async function takeLogin(db, tokenHash, now) {
  const row = await db.prepare('DELETE FROM login WHERE token_hash = ? RETURNING email, expires_at').bind(tokenHash).first();
  return row && row.expires_at > now ? row.email : null;
}

export function userByEmail(db, email, newId, now) {
  return db.prepare(
    'INSERT INTO users (id, email, created_at) VALUES (?, ?, ?) ON CONFLICT (email) DO UPDATE SET email = excluded.email RETURNING id, email, name',
  ).bind(newId, email, now).first();
}

export function setUserName(db, userId, name) {
  return db.prepare('UPDATE users SET name = ? WHERE id = ?').bind(name, userId).run();
}

export function renameUser(db, userId, name, treeId) {
  return db.batch([
    db.prepare('UPDATE users SET name = ? WHERE id = ?').bind(name, userId),
    bumpCommentSeq(db, treeId),
  ]);
}

export function addSession(db, tokenHash, userId, expiresAt) {
  return db.prepare('INSERT INTO session (token_hash, user_id, expires_at) VALUES (?, ?, ?)').bind(tokenHash, userId, expiresAt).run();
}

export function sessionUser(db, tokenHash, now) {
  return db.prepare('SELECT u.id, u.email, u.name FROM session s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?')
    .bind(tokenHash, now).first();
}

export function dropSession(db, tokenHash) {
  return db.prepare('DELETE FROM session WHERE token_hash = ?').bind(tokenHash).run();
}

export function sharedTree(db) {
  return db.prepare("SELECT id, seq, comment_seq FROM tree WHERE id = 'human'").first();
}

// Versioned tree data

export async function entities(db, treeId) {
  const { results } = await db.prepare('SELECT id, kind, rev, data, deleted, created_seq, seq, created_by FROM entity WHERE tree_id = ?').bind(treeId).all();
  return results.map(parse);
}

export async function liveEntitiesRaw(db, treeId, { stripNotes = false } = {}) {
  const dataExpr = stripNotes
    ? "CASE WHEN kind = 'person' THEN json_remove(data, '$.notes') ELSE data END AS data"
    : 'data';
  const { results } = await db.prepare(
    `SELECT id, kind, rev, ${dataExpr}, deleted, created_seq, seq, created_by FROM entity WHERE tree_id = ? AND deleted = 0`,
  ).bind(treeId).all();
  return results;
}

const ENTITY_HYDRATION_SQL = [
  'SELECT id, kind, rev, deleted, created_by,',
  'CASE WHEN deleted = 0 THEN data_hash END AS data_hash,',
  'CASE WHEN deleted = 0 AND data_hash IS NULL THEN data END AS data,',
  "CASE WHEN kind = 'person' THEN json_extract(data, '$.locked') END AS locked,",
  "CASE WHEN kind = 'person' THEN json_extract(data, '$.given') END AS given,",
  "CASE WHEN kind = 'person' THEN json_extract(data, '$.nickname') END AS nickname,",
  "CASE WHEN kind = 'person' THEN json_extract(data, '$.surname') END AS surname,",
  "CASE WHEN kind = 'parent' THEN json_extract(data, '$.parent') END AS parent,",
  "CASE WHEN kind = 'parent' THEN json_extract(data, '$.child') END AS child,",
  "CASE WHEN kind != 'person' THEN json_extract(data, '$.type') END AS type,",
  "CASE WHEN kind = 'partner' THEN json_extract(data, '$.a') END AS a,",
  "CASE WHEN kind = 'partner' THEN json_extract(data, '$.b') END AS b,",
  "CASE WHEN kind = 'partner' THEN json_extract(data, '$.from') END AS partner_from,",
  "CASE WHEN kind = 'partner' THEN json_extract(data, '$.to') END AS partner_to",
  'FROM entity WHERE tree_id = ?',
].join(' ');

export async function entityRows(db, treeId) {
  const { results } = await db.prepare(ENTITY_HYDRATION_SQL).bind(treeId).all();
  return results;
}

export async function entityData(db, treeId, id) {
  const row = await db.prepare('SELECT data FROM entity WHERE tree_id = ? AND id = ?').bind(treeId, id).first();
  return row ? JSON.parse(row.data) : null;
}

const ENTITY_DATA_CHUNK_SIZE = 99;

export async function entityDataMany(db, treeId, ids) {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return new Map();
  const stmts = [];
  for (let i = 0; i < uniqueIds.length; i += ENTITY_DATA_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + ENTITY_DATA_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    stmts.push(
      db.prepare(`SELECT id, data FROM entity WHERE tree_id = ? AND id IN (${placeholders})`).bind(treeId, ...chunk),
    );
  }
  const batches = await db.batch(stmts);
  const out = new Map();
  for (const batch of batches) {
    for (const row of batch.results) {
      out.set(row.id, row.data);
    }
  }
  return out;
}

export async function treeSeq(db, treeId) {
  const r = await db.prepare('SELECT seq FROM tree WHERE id = ?').bind(treeId).first();
  return r.seq;
}

const isStale = (e) => /NOT NULL constraint failed: (?:changeset|revision)\.seq|UNIQUE constraint failed: revision/.test(String(e?.message));

// Writes atomically; structural edits guard on tree.seq = expectedSeq while attribute-only person edits guard per-entity rev.
export async function writeChangeset(db, treeId, expectedSeq, userId, message, revs, now, { attributeOnly = false } = {}) {
  const seq = expectedSeq + 1;
  const stmts = attributeOnly
    ? [
      db.prepare('UPDATE tree SET seq = seq + 1 WHERE id = ? RETURNING seq').bind(treeId),
      db.prepare(
        'INSERT INTO changeset (tree_id, seq, user_id, message, created_at) VALUES (?1, (SELECT seq FROM tree WHERE id = ?1), ?2, ?3, ?4)',
      ).bind(treeId, userId, message, now),
    ]
    : [
      db.prepare(
        'INSERT INTO changeset (tree_id, seq, user_id, message, created_at) VALUES (?1, (SELECT seq + 1 FROM tree WHERE id = ?1 AND seq = ?2), ?3, ?4, ?5)',
      ).bind(treeId, expectedSeq, userId, message, now),
      db.prepare('UPDATE tree SET seq = ? WHERE id = ?').bind(seq, treeId),
    ];
  for (const r of revs) {
    const data = typeof r.data === 'string' ? r.data : JSON.stringify(r.data);
    const dataHash = hashDataString(data);
    if (attributeOnly) {
      const expectedRev = r.rev - 1;
      stmts.push(
        db.prepare(
          `INSERT INTO revision (tree_id, entity_id, rev, seq, kind, data, deleted)
           VALUES (?1, ?2, ?3, (SELECT t.seq FROM tree t JOIN entity e ON e.tree_id = t.id WHERE t.id = ?1 AND e.id = ?2 AND e.rev = ?4 AND e.kind = 'person' AND e.deleted = 0), ?5, ?6, ?7)`,
        ).bind(treeId, r.entity_id, r.rev, expectedRev, r.kind, data, r.deleted),
        db.prepare(
          'UPDATE entity SET rev = ?1, data = ?2, data_hash = ?3, deleted = ?4, seq = (SELECT seq FROM tree WHERE id = ?5) WHERE tree_id = ?5 AND id = ?6 AND rev = ?7',
        ).bind(r.rev, data, dataHash, r.deleted, treeId, r.entity_id, expectedRev),
      );
    } else {
      stmts.push(
        db.prepare('INSERT INTO revision (tree_id, entity_id, rev, seq, kind, data, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .bind(treeId, r.entity_id, r.rev, seq, r.kind, data, r.deleted),
        db.prepare(
          `INSERT INTO entity (tree_id, id, kind, rev, data, data_hash, deleted, created_seq, seq, created_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9)
           ON CONFLICT (tree_id, id) DO UPDATE SET rev = excluded.rev, data = excluded.data, data_hash = excluded.data_hash, deleted = excluded.deleted, seq = excluded.seq`,
        ).bind(treeId, r.entity_id, r.kind, r.rev, data, dataHash, r.deleted, seq, r.created_by),
      );
    }
  }
  try {
    const results = await db.batch(stmts);
    return attributeOnly ? results[0].results[0].seq : seq;
  } catch (e) {
    if (isStale(e)) return null;
    throw e;
  }
}

// Changesets with seq > after, each with its revisions as ops.
async function fetchChangesets(db, treeId, after, limit, parseData) {
  const { results: sets } = await db.prepare(
    `SELECT c.seq, c.user_id, u.name AS user_name, c.message, c.created_at
     FROM changeset c JOIN users u ON u.id = c.user_id WHERE c.tree_id = ? AND c.seq > ? ORDER BY c.seq LIMIT ?`,
  ).bind(treeId, after, limit).all();
  if (!sets.length) return [];
  const { results: revs } = await db.prepare(
    'SELECT r.entity_id, r.kind, r.rev, r.seq, r.data, r.deleted, e.created_by FROM revision r JOIN entity e ON e.tree_id = r.tree_id AND e.id = r.entity_id WHERE r.tree_id = ? AND r.seq BETWEEN ? AND ? ORDER BY r.seq',
  ).bind(treeId, sets[0].seq, sets[sets.length - 1].seq).all();
  const bySeq = new Map(sets.map((c) => [c.seq, { ...c, ops: [] }]));
  for (const r of revs) {
    const { seq, ...op } = parseData ? parse(r) : r;
    bySeq.get(seq).ops.push(op);
  }
  return [...bySeq.values()];
}

export function changesets(db, treeId, after, limit) {
  return fetchChangesets(db, treeId, after, limit, true);
}

export function changesetsRaw(db, treeId, after, limit) {
  return fetchChangesets(db, treeId, after, limit, false);
}

// Comments

const COMMENT_COLS = `c.id, c.seq, c.target_id, c.parent_id, c.user_id, u.name AS user_name,
  CASE WHEN c.deleted_at IS NULL THEN c.body ELSE '' END AS body, c.created_at, c.edited_at, c.deleted_at`;

export async function comments(db, treeId, targetId) {
  const { results } = await db.prepare(
    `SELECT ${COMMENT_COLS} FROM comment c JOIN users u ON u.id = c.user_id
     WHERE c.tree_id = ? AND c.target_id IS ? ORDER BY c.created_at DESC LIMIT 500`,
  ).bind(treeId, targetId).all();
  return results.reverse();
}

export async function commentsSince(db, treeId, since, limit) {
  const { results } = await db.prepare(
    `SELECT ${COMMENT_COLS} FROM comment c JOIN users u ON u.id = c.user_id WHERE c.tree_id = ? AND c.seq > ? ORDER BY c.seq LIMIT ?`,
  ).bind(treeId, since, limit).all();
  return results;
}

// Live comments per person (the family chat, target NULL, isn't counted).
export async function commentCounts(db, treeId) {
  const { results } = await db.prepare(
    'SELECT target_id, COUNT(*) AS n FROM comment WHERE tree_id = ? AND target_id IS NOT NULL AND deleted_at IS NULL GROUP BY target_id',
  ).bind(treeId).all();
  return Object.fromEntries(results.map((r) => [r.target_id, r.n]));
}

export function comment(db, treeId, id) {
  return db.prepare('SELECT id, user_id, deleted_at FROM comment WHERE tree_id = ? AND id = ?').bind(treeId, id).first();
}

const bumpCommentSeq = (db, treeId) => db.prepare('UPDATE tree SET comment_seq = comment_seq + 1 WHERE id = ?').bind(treeId);
const nextCommentSeq = '(SELECT comment_seq + 1 FROM tree WHERE id = ?)';

export async function addComment(db, treeId, c) {
  await db.batch([
    db.prepare(`INSERT INTO comment (tree_id, id, seq, target_id, parent_id, user_id, body, created_at) VALUES (?, ?, ${nextCommentSeq}, ?, ?, ?, ?, ?)`)
      .bind(treeId, c.id, treeId, c.target_id, c.parent_id, c.user_id, c.body, c.created_at),
    bumpCommentSeq(db, treeId),
  ]);
}

export async function editComment(db, treeId, id, body, now) {
  await db.batch([
    db.prepare(`UPDATE comment SET body = ?, edited_at = ?, seq = ${nextCommentSeq} WHERE tree_id = ? AND id = ?`).bind(body, now, treeId, treeId, id),
    bumpCommentSeq(db, treeId),
  ]);
}

export async function deleteComment(db, treeId, id, now) {
  await db.batch([
    db.prepare(`UPDATE comment SET deleted_at = ?, seq = ${nextCommentSeq} WHERE tree_id = ? AND id = ?`).bind(now, treeId, treeId, id),
    bumpCommentSeq(db, treeId),
  ]);
}

// Media

const mediaKey = (treeId, id) => `trees/${treeId}/media/${id}`;

export async function putMedia(db, bucket, treeId, m, body) {
  await bucket.put(mediaKey(treeId, m.id), body, { httpMetadata: { contentType: m.content_type } });
  await db.prepare('INSERT INTO media (tree_id, id, entity_id, content_type, bytes, uploaded_by, created_at, storage_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(treeId, m.id, m.entity_id, m.content_type, m.bytes, m.uploaded_by, m.created_at, mediaKey(treeId, m.id)).run();
}

export async function getMedia(db, bucket, treeId, id) {
  const row = await db.prepare('SELECT storage_key FROM media WHERE tree_id = ? AND id = ?').bind(treeId, id).first();
  return row ? bucket.get(row.storage_key) : null;
}

// Email

export function sendMail(env, to, subject, text) {
  return env.EMAIL.send({ to, from: { email: env.MAIL_FROM, name: 'Ancestree' }, subject, text });
}
