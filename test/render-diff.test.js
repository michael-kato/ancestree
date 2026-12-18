import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as T from '../public/tree.js';
import * as G from '../public/view.js';
import { tabId } from '../public/tabs.js';

function createInstrumentedEnv() {
  const stats = {
    reflows: 0,
    pickerReplaces: 0,
    relationColorWrites: 0,
    edgeColorWrites: 0,
    cardAttrWrites: new Map(),
    edgePathTransitions: new Map(),
    edgeAttrWrites: new Map(),
  };

  class StyleMap {
    constructor(el) {
      this._el = el;
      this._props = new Map();
      this.filter = '';
      this.opacity = '';
      this['pointer-events'] = '';
    }
    setProperty(k, v) {
      this._props.set(k, v);
      if (k === '--relation-color') stats.relationColorWrites++;
      if (k === '--edge-color') stats.edgeColorWrites++;
    }
    getPropertyValue(k) { return this._props.get(k) ?? ''; }
    removeProperty(k) { this._props.delete(k); }
  }

  class ClassList {
    constructor(el) { this._el = el; this._set = new Set(); }
    add(...cls) { for (const c of cls) if (c) this._set.add(c); this._sync(); }
    remove(...cls) { for (const c of cls) this._set.delete(c); this._sync(); }
    contains(c) { return this._set.has(c); }
    toggle(c, force) {
      const next = force === undefined ? !this._set.has(c) : Boolean(force);
      if (next) this._set.add(c); else this._set.delete(c);
      this._sync();
      return next;
    }
    _sync() { this._el._className = [...this._set].join(' '); }
    setFromString(str) {
      this._set = new Set(String(str || '').trim().split(/\s+/).filter(Boolean));
      this._el._className = [...this._set].join(' ');
    }
  }

  class Node {
    constructor() { this.parentNode = null; }
    remove() {
      if (!this.parentNode) return;
      const i = this.parentNode.children.indexOf(this);
      if (i >= 0) this.parentNode.children.splice(i, 1);
      this.parentNode = null;
    }
  }

  class Element extends Node {
    constructor(tag) {
      super();
      this.tagName = tag.toUpperCase();
      this.attrs = new Map();
      this.children = [];
      this.dataset = {};
      this.style = new StyleMap(this);
      this.classList = new ClassList(this);
      this._className = '';
      this._textContent = '';
      this.hidden = false;
      this.disabled = false;
      this.__data__ = undefined;
    }
    get className() { return this._className; }
    set className(v) { this.classList.setFromString(v); }
    get textContent() { return this._textContent; }
    set textContent(v) { this._textContent = String(v ?? ''); }
    get firstChild() { return this.children[0] || null; }
    get firstElementChild() { return this.children[0] || null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.children.indexOf(this);
      return i >= 0 ? this.parentNode.children[i + 1] || null : null;
    }
    setAttribute(k, v) {
      const str = String(v);
      this.attrs.set(k, str);
      if (k === 'class') this.classList.setFromString(str);
      if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[key] = str;
      }
      // Track card node/image/lock/badge/port attribute writes by owning person id
      const personEl = this.closest('g.person');
      if (personEl && personEl.__data__?.id && this !== personEl) {
        const id = personEl.__data__.id;
        stats.cardAttrWrites.set(id, (stats.cardAttrWrites.get(id) || 0) + 1);
      }
      const connEl = this.closest('g.connection');
      if (connEl && connEl.__data__?.id && this.classList.contains('edge')) {
        const id = connEl.__data__.id;
        stats.edgeAttrWrites.set(id, (stats.edgeAttrWrites.get(id) || 0) + 1);
      }
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    removeAttribute(k) { this.attrs.delete(k); }
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') { this._textContent += n; continue; }
        if (!n) continue;
        if (n.parentNode) n.remove();
        n.parentNode = this;
        this.children.push(n);
      }
    }
    appendChild(n) { this.append(n); return n; }
    replaceChildren(...nodes) {
      if (this._isPicker) stats.pickerReplaces++;
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      this._textContent = '';
      this.append(...nodes);
    }
    addEventListener() {}
    getBoundingClientRect() {
      stats.reflows++;
      return { width: 1000, height: 800, left: 0, top: 0, right: 1000, bottom: 800 };
    }
    matches(sel) {
      for (const part of sel.split(',').map((s) => s.trim())) {
        if (matchesSingle(this, part)) return true;
      }
      return false;
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches && cur.matches(sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  }

  function matchesSingle(el, sel) {
    let s = sel;
    let notClass = null;
    const notMatch = s.match(/:not\(\.([^)]+)\)/);
    if (notMatch) {
      notClass = notMatch[1];
      s = s.replace(notMatch[0], '');
    }
    if (notClass && el.classList.contains(notClass)) return false;
    const parts = s.split('.');
    const tag = parts[0];
    const classes = parts.slice(1).filter(Boolean);
    if (tag && el.tagName !== tag.toUpperCase()) return false;
    for (const c of classes) if (!el.classList.contains(c)) return false;
    return true;
  }

  // Minimal D3 selection/join/transition mock sufficient for draw(), select(), countNote()
  function makeSelection(nodes, parent = null) {
    const sel = {
      _nodes: nodes,
      _parent: parent,
      node() { return nodes[0] || null; },
      size() { return nodes.length; },
      select(selector) {
        return makeSelection(nodes.map((n) => n?.querySelector(selector)).filter(Boolean));
      },
      selectAll(selector) {
        const found = [];
        for (const n of nodes) if (n) found.push(...n.querySelectorAll(selector));
        return makeSelection(found, nodes[0] || null);
      },
      filter(fn) {
        return makeSelection(nodes.filter((n, i) => (typeof fn === 'function' ? fn.call(n, n.__data__, i) : n.matches(fn))));
      },
      append(tag) {
        const created = [];
        for (const n of nodes) {
          if (!n) continue;
          const el = new Element(tag);
          el.__data__ = n.__data__;
          n.append(el);
          created.push(el);
        }
        return makeSelection(created);
      },
      attr(k, v) {
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          if (!n) continue;
          const val = typeof v === 'function' ? v.call(n, n.__data__, i) : v;
          if (val == null) n.removeAttribute(k);
          else n.setAttribute(k, val);
        }
        return sel;
      },
      classed(name, v) {
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          if (!n) continue;
          const val = typeof v === 'function' ? v.call(n, n.__data__, i) : Boolean(v);
          n.classList.toggle(name, val);
        }
        return sel;
      },
      style(k, v) {
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          if (!n) continue;
          const val = typeof v === 'function' ? v.call(n, n.__data__, i) : v;
          if (k.startsWith('--')) {
            if (val == null) n.style.removeProperty(k);
            else n.style.setProperty(k, val);
          } else {
            n.style[k] = val == null ? '' : String(val);
          }
        }
        return sel;
      },
      text(v) {
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          if (!n) continue;
          n.textContent = typeof v === 'function' ? v.call(n, n.__data__, i) : v;
        }
        return sel;
      },
      on() { return sel; },
      call(fn, ...args) { fn(sel, ...args); return sel; },
      each(fn) {
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          if (n) fn.call(n, n.__data__, i);
        }
        return sel;
      },
      raise() {
        for (const n of nodes) if (n?.parentNode) n.parentNode.appendChild(n);
        return sel;
      },
      remove() {
        for (const n of nodes) n?.remove();
        return sel;
      },
      transition() {
        const tr = {
          attr(k, v) {
            for (let i = 0; i < nodes.length; i++) {
              const n = nodes[i];
              if (!n) continue;
              const val = typeof v === 'function' ? v.call(n, n.__data__, i) : v;
              if (k === 'd') {
                const connEl = n.closest('g.connection');
                if (connEl?.__data__?.id) {
                  const id = connEl.__data__.id;
                  stats.edgePathTransitions.set(id, (stats.edgePathTransitions.get(id) || 0) + 1);
                }
              }
              if (val == null) n.removeAttribute(k);
              else n.setAttribute(k, val);
            }
            return tr;
          },
          style(k, v) { sel.style(k, v); return tr; },
          remove() { sel.remove(); return tr; },
          duration() { return tr; },
          ease() { return tr; },
          call() { return tr; },
        };
        return tr;
      },
      data(dataArr, keyFn) {
        const parentEl = parent;
        const existingByKey = new Map();
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          const k = keyFn ? keyFn(n.__data__, i) : i;
          existingByKey.set(k, n);
        }
        const updateNodes = [];
        const enterPlaceholders = [];
        const seenKeys = new Set();
        for (let i = 0; i < dataArr.length; i++) {
          const d = dataArr[i];
          const k = keyFn ? keyFn(d, i) : i;
          seenKeys.add(k);
          const existing = existingByKey.get(k);
          if (existing) {
            existing.__data__ = d;
            updateNodes.push(existing);
          } else {
            enterPlaceholders.push({ __data__: d, _parent: parentEl });
          }
        }
        const exitNodes = [];
        for (const [k, n] of existingByKey) {
          if (!seenKeys.has(k)) exitNodes.push(n);
        }
        const enterSel = {
          append(tag) {
            const created = [];
            for (const ph of enterPlaceholders) {
              const el = new Element(tag);
              el.__data__ = ph.__data__;
              ph._parent.append(el);
              created.push(el);
            }
            return makeSelection(created, parentEl);
          },
        };
        const updateSel = makeSelection(updateNodes, parentEl);
        const exitSel = makeSelection(exitNodes, parentEl);
        return {
          join(onEnter, onUpdate, onExit) {
            const entered = typeof onEnter === 'string'
              ? enterSel.append(onEnter)
              : onEnter(enterSel);
            const updated = onUpdate ? onUpdate(updateSel) : updateSel;
            if (onExit) onExit(exitSel); else exitSel.remove();
            const merged = [...(entered?._nodes || []), ...(updated?._nodes || [])];
            return makeSelection(merged, parentEl);
          },
        };
      },
    };
    return sel;
  }

  const d3 = {
    select: (el) => makeSelection(el ? [el] : []),
    transition: () => ({ duration: () => ({ ease: () => ({}) }) }),
    easeCubicInOut: (x) => x,
    drag: () => {
      const d = () => {};
      d.filter = () => d;
      d.container = () => d;
      d.on = () => d;
      return d;
    },
    zoomIdentity: { translate: () => ({ scale: () => ({}) }) },
  };

  let distCalls = 0;
  let siblingCalls = 0;
  const wrappedT = {
    ...T,
    relationshipDistances(...args) {
      distCalls++;
      return T.relationshipDistances(...args);
    },
  };
  const wrappedG = {
    ...G,
    siblingHighlights(...args) {
      siblingCalls++;
      return G.siblingHighlights(...args);
    },
  };

  const doc = {
    createElement: (tag) => {
      const el = new Element(tag);
      if (tag === 'canvas') {
        el.getContext = () => ({ font: '', measureText: (text) => ({ width: [...text].length * 8 }) });
      }
      return el;
    },
    createElementNS: (_ns, tag) => new Element(tag),
    getElementById: () => new Element('div'),
    addEventListener: () => {},
    body: new Element('body'),
  };

  const src = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8')
    .replace(/^import .*$/gm, '')
    .replace(/\nroute\(\);\s*$/, '\n({ draw, select, countNote, renderThreadList, setV: (v) => { V = v; }, getV: () => V, setMe: (m) => { me = m; } });\n');

  const ctx = {
    T: wrappedT,
    G: wrappedG,
    tabId,
    loadThreadComments: () => Promise.resolve(),
    familyLayout: (graph, cards) => {
      const pos = new Map();
      graph.people.forEach((p, i) => {
        const c = cards.get(p.id);
        pos.set(p.id, { x: i * 240, y: 0, width: c.width, height: c.height });
      });
      return { layout: { width: graph.people.length * 240, height: 240 }, pos };
    },
    layoutKey: (graph, cards) => graph.people.map((p) => `${p.id}:${cards.get(p.id).width}`).join('|'),
    d3,
    document: doc,
    Node,
    getComputedStyle: () => ({ fontFamily: 'sans-serif' }),
    matchMedia: () => ({ matches: true }),
    addEventListener: () => {},
    history: { pushState: () => {}, replaceState: () => {} },
    location: { href: 'http://localhost/' },
    queueMicrotask: (fn) => fn(),
    setTimeout: (...args) => setTimeout(...args).unref(),
    clearTimeout,
    URL,
    Intl,
    crypto,
    console,
  };

  const app = vm.runInNewContext(src, ctx, { filename: 'public/app.js' });

  function setupWorkspace(state, edgeRouteImpl) {
    const svgEl = new Element('svg');
    const peopleEl = new Element('g');
    const edgesEl = new Element('g');
    const findEl = new Element('select');
    findEl._isPicker = true;
    const V = {
      state,
      mode: 'live',
      selected: 'p1',
      tab: 'person',
      form: null,
      connect: null,
      comments: new Map(),
      commentsLoading: new Map(),
      drawToken: 0,
      fitted: true,
      sound: false,
      counts: new Map(),
      loadedAt: 0,
      noteLive: new Map(),
      distanceLabels: new Map(),
      renderedThreadListKey: null,
      renderedComposerKey: null,
      renderedForm: null,
      pickerSignature: null,
      cardSignatures: new Map(),
      cardTransforms: new Map(),
      edgeSignatures: new Map(),
      edgePaths: new Map(),
      peopleColorPos: null,
      edgesColorPos: null,
      edgeRouter: {
        route: edgeRouteImpl || ((_token, st, g, pos) => Promise.resolve(G.connectionPaths(st, g, pos))),
      },
      layoutRunner: {
        compute: (_token, layoutGraph, cards) => Promise.resolve(ctx.familyLayout(layoutGraph, cards)),
      },
      el: {
        stage: new Element('main'),
        svg: makeSelection([svgEl]),
        people: makeSelection([peopleEl]),
        edges: makeSelection([edgesEl]),
        find: findEl,
        empty: new Element('div'),
        overview: new Element('button'),
        tabButtons: { person: new Element('button'), chat: new Element('button'), history: new Element('button') },
        body: new Element('div'),
        formPanel: new Element('div'),
        personDetails: new Element('div'),
        chatIntro: new Element('p'),
        threadHeading: new Element('h3'),
        threadList: new Element('div'),
        threadComposer: new Element('div'),
        threadSection: new Element('section'),
        personFooter: new Element('div'),
        historyPanel: new Element('div'),
      },
    };
    app.setMe({ user: { id: 'u1', name: 'Tester' } });
    app.setV(V);
    return { V, peopleEl, edgesEl, findEl };
  }

  return {
    app,
    stats,
    setupWorkspace,
    getCounts: () => ({ distCalls, siblingCalls }),
    resetCounts: () => {
      distCalls = 0;
      siblingCalls = 0;
      stats.reflows = 0;
      stats.pickerReplaces = 0;
      stats.relationColorWrites = 0;
      stats.edgeColorWrites = 0;
      stats.cardAttrWrites.clear();
      stats.edgePathTransitions.clear();
      stats.edgeAttrWrites.clear();
    },
  };
}

function makeSampleState() {
  return T.fromRows(1, [
    { id: 'p1', kind: 'person', rev: 1, deleted: 0, created_by: 'u1', data: { given: 'Ada', surname: 'Lovelace', birth: '1815' } },
    { id: 'p2', kind: 'person', rev: 1, deleted: 0, created_by: 'u1', data: { given: 'Byron', surname: 'King', birth: '1836' } },
    { id: 'p3', kind: 'person', rev: 1, deleted: 0, created_by: 'u1', data: { given: 'Anne', surname: 'Blunt', birth: '1837' } },
    { id: 'e1', kind: 'parent', rev: 1, deleted: 0, created_by: 'u1', data: { parent: 'p1', child: 'p2', type: 'birth' } },
    { id: 'e2', kind: 'parent', rev: 1, deleted: 0, created_by: 'u1', data: { parent: 'p1', child: 'p3', type: 'birth' } },
  ]);
}

test('draw invokes relationshipDistances and siblingHighlights once when selection stays unchanged, and recomputes if selection changes mid-route', async () => {
  const env = createInstrumentedEnv();
  let resolveEdges;
  const { V } = env.setupWorkspace(makeSampleState(), (_token, st, g, pos) => new Promise((resolve) => {
    resolveEdges = () => resolve(G.connectionPaths(st, g, pos));
  }));

  env.resetCounts();
  const p1 = env.app.draw({ duration: 0 });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(env.getCounts(), { distCalls: 1, siblingCalls: 1 });
  resolveEdges();
  await p1;
  assert.deepEqual(env.getCounts(), { distCalls: 1, siblingCalls: 1 }, 'must reuse relationContext after edgePromise resolves');

  // Now change V.selected while awaiting edgePromise
  env.resetCounts();
  const p2 = env.app.draw({ duration: 0 });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(env.getCounts(), { distCalls: 1, siblingCalls: 1 });
  V.selected = 'p2';
  resolveEdges();
  await p2;
  assert.deepEqual(env.getCounts(), { distCalls: 2, siblingCalls: 2 }, 'must recompute relationContext if V.selected changed during edgePromise');
});

test('draw skips V.el.find replaceChildren when visible IDs and names are unchanged and rebuilds on rename', async () => {
  const env = createInstrumentedEnv();
  const { V, findEl } = env.setupWorkspace(makeSampleState());

  await env.app.draw({ duration: 0 });
  assert.equal(env.stats.pickerReplaces, 1);
  assert.equal(findEl.children.length, 4); // placeholder + 3 people

  env.resetCounts();
  await env.app.draw({ duration: 0 });
  assert.equal(env.stats.pickerReplaces, 0, 'unchanged draw must not rebuild V.el.find');

  // Rename one person
  const next = new Map(V.state.entities);
  const p2 = next.get('p2');
  next.set('p2', { ...p2, rev: 2, data: { ...p2.data, given: 'Ralph' } });
  V.state = { ...V.state, entities: next };
  await env.app.draw({ duration: 0 });
  assert.equal(env.stats.pickerReplaces, 1, 'renaming a person must rebuild V.el.find');
});

test('draw with K highlighted nodes triggers at most 1 synchronous layout flush and restarts .lit on all K nodes', async () => {
  const env = createInstrumentedEnv();
  const { peopleEl } = env.setupWorkspace(makeSampleState());

  await env.app.draw({ duration: 0 });
  env.resetCounts();

  // 0 highlights -> 0 reflows
  await env.app.draw({ highlight: new Set(), duration: 0 });
  assert.equal(env.stats.reflows, 0);

  // 3 highlights -> exactly 1 reflow, all 3 get .lit
  env.resetCounts();
  await env.app.draw({ highlight: new Set(['p1', 'p2', 'p3']), duration: 0 });
  assert.equal(env.stats.reflows, 1, 'K highlighted nodes must trigger at most 1 layout flush');
  for (const el of peopleEl.children) {
    assert.equal(el.classList.contains('lit'), true);
  }

  // Subsequent draw with 1 highlight removes .lit from the others and still triggers 1 reflow
  env.resetCounts();
  await env.app.draw({ highlight: new Set(['p2']), duration: 0 });
  assert.equal(env.stats.reflows, 1);
  const litIds = peopleEl.children.filter((el) => el.classList.contains('lit')).map((el) => el.__data__.id);
  assert.deepEqual(litIds, ['p2']);
});

test('draw after editing one person updates only that card and skips unchanged cards and edges', async () => {
  const env = createInstrumentedEnv();
  const { V } = env.setupWorkspace(makeSampleState());

  await env.app.draw({ duration: 0 });
  env.resetCounts();

  // Edit only p2's lock state (keeps layout identical)
  const next = new Map(V.state.entities);
  const p2 = next.get('p2');
  next.set('p2', { ...p2, rev: 2, data: { ...p2.data, locked: true } });
  V.state = { ...V.state, entities: next };

  await env.app.draw({ duration: 0 });
  assert.ok((env.stats.cardAttrWrites.get('p2') || 0) > 0, 'edited person card must be updated');
  assert.equal(env.stats.cardAttrWrites.get('p1') || 0, 0, 'unchanged card p1 must not be rewritten');
  assert.equal(env.stats.cardAttrWrites.get('p3') || 0, 0, 'unchanged card p3 must not be rewritten');
  assert.equal(env.stats.edgePathTransitions.size, 0, 'unchanged edges must skip path transitions');
  assert.equal(env.stats.edgeAttrWrites.size, 0, 'unchanged edges must skip attribute writes');
});

test('exiting people and edges clear cached signatures and countNote invalidates the affected card signature', async () => {
  const env = createInstrumentedEnv();
  const { V } = env.setupWorkspace(makeSampleState());

  await env.app.draw({ duration: 0 });
  assert.ok(V.cardSignatures.has('p3'));
  assert.ok(V.edgeSignatures.size > 0);

  // countNote invalidates p2's card signature
  assert.ok(V.cardSignatures.has('p2'));
  env.app.countNote({ id: 'n1', target_id: 'p2', created_at: 100, deleted_at: null });
  assert.equal(V.cardSignatures.has('p2'), false, 'countNote must invalidate affected person card signature');
  assert.equal(V.cardSignatures.has('p1'), true, 'countNote must not invalidate unaffected cards');

  // Remove p3 and its parent edge e2
  const next = new Map(V.state.entities);
  next.set('p3', { ...next.get('p3'), deleted: 1 });
  next.set('e2', { ...next.get('e2'), deleted: 1 });
  V.state = { ...V.state, entities: next };
  const prevEdgeCount = V.edgeSignatures.size;
  await env.app.draw({ duration: 0 });
  assert.equal(V.cardSignatures.has('p3'), false, 'exiting person must clear cached card signature');
  assert.ok(V.edgeSignatures.size < prevEdgeCount, 'exiting edge must clear cached edge signature');
});

test('select updates selection, sibling, distance, filter, aria-label, and title without rewriting unchanged CSS colors', async () => {
  const env = createInstrumentedEnv();
  const { peopleEl } = env.setupWorkspace(makeSampleState());

  await env.app.draw({ duration: 0 });
  assert.equal(env.stats.relationColorWrites, 3);
  assert.ok(env.stats.edgeColorWrites > 0);

  env.resetCounts();
  env.app.select('p2');
  assert.equal(env.stats.relationColorWrites, 0, 'select must not rewrite unchanged --relation-color');
  assert.equal(env.stats.edgeColorWrites, 0, 'select must not rewrite unchanged --edge-color');

  const byId = new Map(peopleEl.children.map((el) => [el.__data__.id, el]));
  assert.equal(byId.get('p2').classList.contains('selected'), true);
  assert.equal(byId.get('p1').classList.contains('selected'), false);
  assert.equal(byId.get('p3').classList.contains('sibling'), true, 'p3 is a sibling of p2');
  assert.equal(byId.get('p2').getAttribute('data-distance'), '0');
  assert.equal(byId.get('p1').getAttribute('data-distance'), '1');
  assert.equal(byId.get('p3').querySelector('.node').style.filter, 'none');
  assert.match(byId.get('p1').getAttribute('aria-label'), /1 relationship links from Byron King/);
  const directTitle = byId.get('p1').children.find((c) => c.tagName === 'TITLE');
  assert.equal(directTitle.textContent, byId.get('p1').getAttribute('aria-label'));
});

test('renderThreadList renders top-level comments, replies, and orphan replies in exact order', () => {
  const env = createInstrumentedEnv();
  const { V } = env.setupWorkspace(makeSampleState());
  const now = Date.now();
  const comments = [
    { id: 'c1', target_id: 'p1', parent_id: null, user_id: 'u1', user_name: 'Ada', body: 'First', created_at: now - 4000, edited_at: null, deleted_at: null },
    { id: 'c-del', target_id: 'p1', parent_id: null, user_id: 'u1', user_name: 'Ada', body: 'Gone', created_at: now - 3000, edited_at: null, deleted_at: now - 1000 },
    { id: 'r-orphan', target_id: 'p1', parent_id: 'c-del', user_id: 'u2', user_name: 'Grace', body: 'Orphan', created_at: now - 2000, edited_at: null, deleted_at: null },
    { id: 'r1', target_id: 'p1', parent_id: 'c1', user_id: 'u2', user_name: 'Grace', body: 'Reply 1', created_at: now - 1000, edited_at: null, deleted_at: null },
    { id: 'c2', target_id: 'p1', parent_id: null, user_id: 'u1', user_name: 'Ada', body: 'Second', created_at: now - 500, edited_at: null, deleted_at: null },
  ];
  env.app.renderThreadList('p1', comments);
  const ul = V.el.threadList.firstElementChild;
  assert.equal(ul.tagName, 'UL');
  assert.deepEqual(ul.children.map((li) => li.dataset.noteId), ['c1', 'r-orphan', 'c2']);
  const c1Replies = ul.children[0]._repliesUl;
  assert.equal(c1Replies.hidden, false);
  assert.deepEqual(c1Replies.children.map((li) => li.dataset.noteId), ['r1']);
  assert.equal(ul.children[1]._repliesUl.hidden, true);
});
