// Durable Object coordinator and compact in-memory graph validator for commits.
import * as S from './store.js';
import { MAX_OPS, Invalid, Conflict, Forbidden, clean, ref, displayName } from './public/tree.js';

const MAX_COMMIT_ATTEMPTS = 3;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

function hashData(data) {
  return S.hashDataString(JSON.stringify(data));
}

function edgeKey(kind, x, y) {
  return kind === 'parent' ? `p:${x}>${y}` : `m:${x < y ? `${x}+${y}` : `${y}+${x}`}`;
}

function endpoints(kind, d) {
  return kind === 'parent' ? [d.parent, d.child] : [d.a, d.b];
}

function canEditMeta(userId, person) {
  return Boolean(userId && (!person?.locked || person.created_by === userId));
}

function compactEntry(id, kind, rev, deleted, created_by, d, dataHash) {
  if (kind === 'person') {
    return {
      id,
      kind,
      rev,
      deleted: deleted ? 1 : 0,
      created_by,
      locked: Boolean(d.locked),
      given: d.given || '',
      nickname: d.nickname || '',
      surname: d.surname || '',
      dataHash,
    };
  }
  if (kind === 'parent') {
    return {
      id,
      kind,
      rev,
      deleted: deleted ? 1 : 0,
      created_by,
      parent: d.parent,
      child: d.child,
      type: d.type,
      dataHash,
    };
  }
  return {
    id,
    kind,
    rev,
    deleted: deleted ? 1 : 0,
    created_by,
    a: d.a,
    b: d.b,
    type: d.type,
    from: d.from || '',
    to: d.to || '',
    dataHash,
  };
}

function compactEntryFromRow(row, dataHash) {
  const deleted = row.deleted ? 1 : 0;
  if (row.kind === 'person') {
    return {
      id: row.id,
      kind: 'person',
      rev: row.rev,
      deleted,
      created_by: row.created_by,
      locked: Boolean(row.locked),
      given: row.given || '',
      nickname: row.nickname || '',
      surname: row.surname || '',
      dataHash,
    };
  }
  if (row.kind === 'parent') {
    return {
      id: row.id,
      kind: 'parent',
      rev: row.rev,
      deleted,
      created_by: row.created_by,
      parent: row.parent,
      child: row.child,
      type: row.type,
      dataHash,
    };
  }
  return {
    id: row.id,
    kind: row.kind,
    rev: row.rev,
    deleted,
    created_by: row.created_by,
    a: row.a,
    b: row.b,
    type: row.type,
    from: row.partner_from || '',
    to: row.partner_to || '',
    dataHash,
  };
}

function edgeDataFromEntry(e) {
  return e.kind === 'parent'
    ? { parent: e.parent, child: e.child, type: e.type }
    : { a: e.a, b: e.b, type: e.type, from: e.from, to: e.to };
}

function addSetEntry(map, key, val) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(val);
}

function removeSetEntry(map, key, val) {
  const set = map.get(key);
  if (!set) return;
  set.delete(val);
  if (set.size === 0) map.delete(key);
}

// Compact in-memory validation index. Stores only validation metadata and live adjacency
// edges (never large person notes) so commits validate incrementally in O(|ops| + ancestors).
export class ValidationIndex {
  constructor(seq = 0) {
    this.seq = seq;
    this.entities = new Map();
    this.parentsByChild = new Map();
    this.birthParentCount = new Map();
    this.liveEdgeByKey = new Map();
    this.incidentEdges = new Map();
  }

  static fromRows(seq, rows) {
    const index = new ValidationIndex(seq);
    for (const row of rows) {
      let entry;
      if (row.deleted) {
        if (row.data == null || 'given' in row) {
          entry = compactEntryFromRow(row, null);
        } else {
          const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
          entry = compactEntry(row.id, row.kind, row.rev, row.deleted, row.created_by, data, null);
        }
      } else if (row.data_hash != null && (row.data == null || 'given' in row)) {
        entry = compactEntryFromRow(row, row.data_hash);
      } else {
        const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
        entry = compactEntry(row.id, row.kind, row.rev, row.deleted, row.created_by, data, hashData(data));
      }
      index.entities.set(entry.id, entry);
      if (!entry.deleted && entry.kind !== 'person') {
        index.#indexLiveEdge(entry);
      }
    }
    return index;
  }

  #indexLiveEdge(entry) {
    const [x, y] = endpoints(entry.kind, entry);
    this.liveEdgeByKey.set(edgeKey(entry.kind, x, y), entry.id);
    addSetEntry(this.incidentEdges, x, entry.id);
    addSetEntry(this.incidentEdges, y, entry.id);
    if (entry.kind === 'parent') {
      addSetEntry(this.parentsByChild, y, x);
      if (entry.type === 'birth') {
        this.birthParentCount.set(y, (this.birthParentCount.get(y) || 0) + 1);
      }
    }
  }

  #unindexLiveEdge(entry) {
    const [x, y] = endpoints(entry.kind, entry);
    const key = edgeKey(entry.kind, x, y);
    if (this.liveEdgeByKey.get(key) === entry.id) this.liveEdgeByKey.delete(key);
    removeSetEntry(this.incidentEdges, x, entry.id);
    removeSetEntry(this.incidentEdges, y, entry.id);
    if (entry.kind === 'parent') {
      removeSetEntry(this.parentsByChild, y, x);
      if (entry.type === 'birth') {
        const next = (this.birthParentCount.get(y) || 0) - 1;
        if (next > 0) this.birthParentCount.set(y, next);
        else this.birthParentCount.delete(y);
      }
    }
  }

  // Validates ops without mutating this index. Returns { revs, deletedPersonIds }.
  // For deleted live persons, rev.data is left null for the coordinator to populate
  // via a single-row D1 lookup before persisting.
  prepare(ops, userId) {
    if (!userId) throw new Forbidden('Sign in to edit');
    if (!Array.isArray(ops) || ops.length === 0) throw new Invalid('ops must be a non-empty list');
    if (ops.length > MAX_OPS) throw new Invalid(`At most ${MAX_OPS} changes at once`);

    const ids = new Set();
    const revs = [];
    const deletedPersonIds = [];

    for (const op of ops) {
      const id = ref(op?.id, 'id');
      if (ids.has(id)) throw new Invalid(`${id} appears twice`);
      ids.add(id);

      const cur = this.entities.get(id);
      if (op.base_rev !== (cur ? cur.rev : 0)) {
        throw new Conflict(`${cur ? displayName(cur) || 'A relationship' : id} was changed by someone else. Reload and try again.`);
      }

      const kind = cur ? cur.kind : op.kind;
      if (op.kind && op.kind !== kind) throw new Invalid(`${id} can't change from ${kind} to ${op.kind}`);

      const deleted = op.deleted ? 1 : 0;
      if (!cur && deleted) throw new Invalid(`${id} doesn't exist`);

      let data = null;
      if (!deleted) {
        data = clean(kind, op.data);
      } else if (kind !== 'person') {
        data = edgeDataFromEntry(cur);
      }

      this.#checkEditAccess(cur, kind, data, deleted, userId);

      if (cur && cur.deleted === deleted) {
        if (deleted) continue;
        if (cur.dataHash === hashData(data)) continue;
      }

      if (deleted && kind === 'person') deletedPersonIds.push(id);
      revs.push({
        entity_id: id,
        kind,
        rev: (cur ? cur.rev : 0) + 1,
        data,
        deleted,
        created_by: cur?.created_by || userId,
      });
    }

    if (revs.length === 0) throw new Invalid('Nothing changed');
    this.#checkIncrementalInvariants(revs);
    return { revs, deletedPersonIds };
  }

  #checkEditAccess(cur, kind, data, deleted, userId) {
    if (kind === 'person') {
      if (!canEditMeta(userId, cur)) throw new Forbidden('This node is locked by its creator');
      if (cur && !deleted && Boolean(cur.locked) !== Boolean(data.locked) && cur.created_by !== userId) {
        throw new Forbidden('Only the node creator can change its lock');
      }
      return;
    }
    const sets = [];
    if (cur) sets.push(endpoints(kind, cur));
    if (data) sets.push(endpoints(kind, data));
    for (const pair of sets) {
      if (pair.some((epId) => !canEditMeta(userId, this.entities.get(epId)))) {
        throw new Forbidden('A person in this relationship is locked by its creator');
      }
    }
  }

  #checkIncrementalInvariants(revs) {
    const revById = new Map(revs.map((r) => [r.entity_id, r]));

    const isLivePerson = (id) => {
      const r = revById.get(id);
      if (r) return !r.deleted && r.kind === 'person';
      const e = this.entities.get(id);
      return Boolean(e && !e.deleted && e.kind === 'person');
    };

    const nameOf = (id) => {
      const r = revById.get(id);
      if (r) return r.data ? displayName(r.data) : displayName(this.entities.get(id));
      return displayName(this.entities.get(id));
    };

    // 1. Ensure no deleted person still has an unmodified live incident edge.
    for (const r of revs) {
      if (r.kind !== 'person' || !r.deleted) continue;
      const edges = this.incidentEdges.get(r.entity_id);
      if (!edges) continue;
      for (const edgeId of edges) {
        if (!revById.has(edgeId)) {
          throw new Invalid('A relationship points to someone who is not in the tree');
        }
      }
    }

    // 2. Check live relationships in revs for live endpoints, self-links, duplicates,
    //    and collect birth-parent deltas and parent-edge graph overlay for cycle detection.
    const addedKeys = new Set();
    const birthDelta = new Map();
    const removedParents = new Map();
    const addedParents = new Map();
    const newParentEdges = [];

    for (const r of revs) {
      if (r.kind !== 'parent') continue;
      const cur = this.entities.get(r.entity_id);
      if (cur && !cur.deleted) {
        addSetEntry(removedParents, cur.child, cur.parent);
        if (cur.type === 'birth') {
          birthDelta.set(cur.child, (birthDelta.get(cur.child) || 0) - 1);
        }
      }
    }

    for (const r of revs) {
      if (r.deleted || r.kind === 'person') continue;
      const [x, y] = endpoints(r.kind, r.data);
      if (!isLivePerson(x) || !isLivePerson(y)) {
        throw new Invalid('A relationship points to someone who is not in the tree');
      }
      if (x === y) {
        throw new Invalid(`${nameOf(x)} can't be related to themselves`);
      }
      const key = edgeKey(r.kind, x, y);
      const existingId = this.liveEdgeByKey.get(key);
      if ((existingId && !revById.has(existingId)) || addedKeys.has(key)) {
        throw new Invalid(`${nameOf(x)} and ${nameOf(y)} are already linked that way`);
      }
      addedKeys.add(key);

      if (r.kind === 'parent') {
        if (r.data.type === 'birth') {
          const nextDelta = (birthDelta.get(y) || 0) + 1;
          birthDelta.set(y, nextDelta);
          if ((this.birthParentCount.get(y) || 0) + nextDelta > 2) {
            throw new Invalid(`${nameOf(y)} already has two birth parents`);
          }
        }
        addSetEntry(addedParents, y, x);
        newParentEdges.push([x, y]);
      }
    }

    // 3. Localized upward ancestor walk for each added/modified live parent edge (parent -> child).
    //    Since the pre-commit graph is acyclic, a cycle exists iff some new edge (p -> c)
    //    has c reachable as an ancestor of p in the post-commit parent graph.
    if (newParentEdges.length === 0) return;

    const overlayParents = new Map();
    const affectedChildren = new Set([...removedParents.keys(), ...addedParents.keys()]);
    for (const childId of affectedChildren) {
      const next = new Set(this.parentsByChild.get(childId) || []);
      for (const p of removedParents.get(childId) || []) next.delete(p);
      for (const p of addedParents.get(childId) || []) next.add(p);
      overlayParents.set(childId, next);
    }

    const parentsOf = (nodeId) =>
      overlayParents.has(nodeId) ? overlayParents.get(nodeId) : this.parentsByChild.get(nodeId);

    for (const [parentId, childId] of newParentEdges) {
      const visited = new Set([parentId]);
      const stack = [parentId];
      while (stack.length) {
        const curId = stack.pop();
        const ps = parentsOf(curId);
        if (!ps) continue;
        for (const p of ps) {
          if (p === childId) throw new Invalid('That would make someone their own ancestor');
          if (!visited.has(p)) {
            visited.add(p);
            stack.push(p);
          }
        }
      }
    }
  }

  // Applies committed revisions to the in-memory index. Must only be called after D1 commit succeeds.
  applyRevs(seq, revs) {
    this.seq = Math.max(this.seq, seq);
    for (const r of revs) {
      const prev = this.entities.get(r.entity_id);
      if (prev && prev.rev >= r.rev) continue;
      if (prev && !prev.deleted && prev.kind !== 'person') {
        this.#unindexLiveEdge(prev);
      }
      const next = compactEntry(
        r.entity_id,
        r.kind,
        r.rev,
        r.deleted,
        prev?.created_by || r.created_by,
        r.data,
        r.deleted ? null : hashData(r.data),
      );
      this.entities.set(next.id, next);
      if (!next.deleted && next.kind !== 'person') {
        this.#indexLiveEdge(next);
      }
    }
  }
}

function isAttributeOnlyPersonEdit(index, revs) {
  return revs.length > 0 && revs.every((r) => {
    const cur = index.entities.get(r.entity_id);
    return r.kind === 'person' && cur && !cur.deleted && !r.deleted && Boolean(cur.locked) === Boolean(r.data.locked);
  });
}

// Singleton Cloudflare Durable Object per tree (`human`) that serializes commits and comment
// sequence allocations while validating commits against a warm in-memory ValidationIndex.
export class TreeCoordinator {
  #index = null;
  #treeId = null;
  #queue = Promise.resolve();

  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  // Exposed for diagnostics and tests (read-only snapshot of hydration state).
  get index() {
    return this.#index;
  }

  #serialize(fn) {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.then(() => {}, () => {});
    return run;
  }

  async #ensureHydrated(treeId, initialSeq = null) {
    if (this.#index && this.#treeId === treeId) return this.#index;
    const seq = Number.isInteger(initialSeq) ? initialSeq : await S.treeSeq(this.env.DB, treeId);
    const rows = await S.entityRows(this.env.DB, treeId);
    this.#index = ValidationIndex.fromRows(seq, rows);
    this.#treeId = treeId;
    return this.#index;
  }

  commit({ treeId, treeSeq, user, message, ops, now }) {
    return this.#serialize(async () => {
      for (let attempt = 0; attempt < MAX_COMMIT_ATTEMPTS; attempt++) {
        const index = await this.#ensureHydrated(treeId, attempt === 0 ? treeSeq : null);
        const { revs, deletedPersonIds } = index.prepare(ops, user?.id);

        if (deletedPersonIds.length > 0) {
          const revById = new Map(revs.map((r) => [r.entity_id, r]));
          for (const id of deletedPersonIds) {
            const data = await S.entityData(this.env.DB, treeId, id);
            if (!data) {
              this.#index = null;
              throw new Conflict(`${id} was changed by someone else. Reload and try again.`);
            }
            revById.get(id).data = data;
          }
        }

        const attributeOnly = isAttributeOnlyPersonEdit(index, revs);
        let newSeq;
        try {
          newSeq = await S.writeChangeset(this.env.DB, treeId, index.seq, user.id, message, revs, now, { attributeOnly });
        } catch (err) {
          this.#index = null;
          throw err;
        }

        if (newSeq) {
          if (newSeq === index.seq + 1) {
            index.applyRevs(newSeq, revs);
          } else {
            try {
              const missed = await S.changesets(this.env.DB, treeId, index.seq, 500);
              if (missed.length < 500 && missed.length > 0 && missed[missed.length - 1].seq >= newSeq) {
                for (const cs of missed) index.applyRevs(cs.seq, cs.ops);
              } else {
                this.#index = null;
              }
            } catch {
              this.#index = null;
            }
          }
          return {
            changeset: {
              seq: newSeq,
              user_id: user.id,
              user_name: user.name,
              message,
              created_at: now,
              ops: revs,
            },
          };
        }

        // Unexpected D1 seq mismatch: invalidate and re-hydrate cleanly from D1.
        this.#index = null;
      }
      return null;
    });
  }

  addComment({ treeId, note }) {
    return this.#serialize(async () => {
      await S.addComment(this.env.DB, treeId, note);
    });
  }

  editComment({ treeId, id, body, now }) {
    return this.#serialize(async () => {
      await S.editComment(this.env.DB, treeId, id, body, now);
    });
  }

  deleteComment({ treeId, id, now }) {
    return this.#serialize(async () => {
      await S.deleteComment(this.env.DB, treeId, id, now);
    });
  }

  async fetch(req) {
    const url = new URL(req.url);
    try {
      const body = await req.json();
      if (req.method === 'POST' && url.pathname === '/commit') {
        const result = await this.commit(body);
        if (!result) return json({ error: 'The tree is busy. Try again in a moment.' }, 503);
        return json(result, 201);
      }
      if (req.method === 'POST' && url.pathname === '/comments') {
        await this.addComment(body);
        return json({ ok: true }, 201);
      }
      if (req.method === 'PATCH' && url.pathname === '/comments') {
        await this.editComment(body);
        return json({ ok: true }, 200);
      }
      if (req.method === 'DELETE' && url.pathname === '/comments') {
        await this.deleteComment(body);
        return json({ ok: true }, 200);
      }
      return json({ error: 'Not found' }, 404);
    } catch (e) {
      if (e instanceof Forbidden) return json({ error: e.message }, 403);
      if (e instanceof Invalid) return json({ error: e.message }, 400);
      if (e instanceof Conflict) return json({ error: e.message, conflict: true }, 409);
      console.error(e);
      return json({ error: 'Something went wrong on our side. Try again.' }, 500);
    }
  }
}
