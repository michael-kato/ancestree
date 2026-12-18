import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as T from '../public/tree.js';
import * as G from '../public/view.js';
import { announce, ensureLiveRegions } from '../public/announce.js';

const LABELABLE = new Set(['INPUT', 'BUTTON', 'SELECT', 'TEXTAREA', 'METER', 'OUTPUT', 'PROGRESS']);

function createDom() {
  const byId = new Map();
  const doc = { activeElement: null };

  class Node {
    constructor() {
      this.parentNode = null;
      this.childNodes = [];
    }
  }

  class Text extends Node {
    constructor(text) {
      super();
      this.textContent = String(text);
    }
  }

  class Element extends Node {
    constructor(tag) {
      super();
      this.tagName = tag.toUpperCase();
      this.attrs = new Map();
      this.listeners = new Map();
      this._value = '';
      this._hidden = false;
      this._open = false;
      this.disabled = false;
      this.files = [];
      this.classList = {
        add: (...names) => {
          const set = new Set((this.className || '').split(/\s+/).filter(Boolean));
          for (const n of names) set.add(n);
          this.className = [...set].join(' ');
        },
        remove: (...names) => {
          const set = new Set((this.className || '').split(/\s+/).filter(Boolean));
          for (const n of names) set.delete(n);
          this.className = [...set].join(' ');
        },
        toggle: (name, force) => {
          const has = this.classList.contains(name);
          const next = force === undefined ? !has : Boolean(force);
          if (next) this.classList.add(name); else this.classList.remove(name);
          return next;
        },
        contains: (name) => (this.className || '').split(/\s+/).filter(Boolean).includes(name),
      };
    }

    get children() { return this.childNodes.filter((n) => n instanceof Element); }
    get id() { return this.attrs.get('id') || ''; }
    set id(v) { this.setAttribute('id', v); }
    get name() { return this.attrs.get('name') || ''; }
    set name(v) { this.setAttribute('name', v); }
    get className() { return this.attrs.get('class') || ''; }
    set className(v) { this.setAttribute('class', v); }
    get value() { return this._value; }
    set value(v) { this._value = String(v); }
    get hidden() { return this._hidden; }
    set hidden(v) {
      this._hidden = Boolean(v);
      if (this._hidden) this.attrs.set('hidden', ''); else this.attrs.delete('hidden');
    }
    get open() { return this._open; }
    set open(v) {
      this._open = Boolean(v);
      if (this._open) this.attrs.set('open', ''); else this.attrs.delete('open');
    }
    get textContent() {
      return this.childNodes.map((n) => n.textContent).join('');
    }
    set textContent(v) {
      this.childNodes = v ? [new Text(v)] : [];
    }

    setAttribute(k, v) {
      const val = String(v);
      if (k === 'id') {
        const old = this.attrs.get('id');
        if (old && byId.get(old) === this) byId.delete(old);
        if (val) byId.set(val, this);
      }
      if (k === 'hidden') this._hidden = true;
      if (k === 'open') this._open = true;
      this.attrs.set(k, val);
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    removeAttribute(k) {
      if (k === 'id' && byId.get(this.attrs.get('id')) === this) byId.delete(this.attrs.get('id'));
      if (k === 'hidden') this._hidden = false;
      if (k === 'open') this._open = false;
      this.attrs.delete(k);
    }

    append(...nodes) {
      for (const n of nodes) {
        const child = n instanceof Node ? n : new Text(n);
        child.parentNode = this;
        this.childNodes.push(child);
      }
    }
    replaceChildren(...nodes) {
      this.childNodes = [];
      this.append(...nodes);
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchEvent(ev) {
      ev.target = this;
      for (const fn of this.listeners.get(ev.type) || []) fn(ev);
      return true;
    }

    focus() { doc.activeElement = this; }

    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur instanceof Element && cur._matches(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }

    _matches(selector) {
      if (selector.startsWith('[')) {
        const m = selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
        if (!m) return false;
        return m[2] === undefined ? this.attrs.has(m[1]) : this.attrs.get(m[1]) === m[2];
      }
      if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
      const parts = selector.split('.');
      if (parts[0] && this.tagName !== parts[0].toUpperCase()) return false;
      return parts.slice(1).every((c) => this.classList.contains(c));
    }

    querySelectorAll(selector) {
      const out = [];
      const walk = (el) => {
        for (const c of el.children) {
          if (c._matches(selector)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }

    get elements() {
      const map = {};
      const walk = (el) => {
        for (const c of el.children) {
          if (['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(c.tagName) && c.name) {
            map[c.name] = c;
          }
          walk(c);
        }
      };
      walk(this);
      return map;
    }
  }

  const root = new Element('div');
  root.id = 'root';
  const toast = new Element('div');
  toast.id = 'toast';
  toast.hidden = true;

  doc.createElement = (tag) => new Element(tag);
  doc.createElementNS = (_ns, tag) => new Element(tag);
  doc.getElementById = (id) => byId.get(id) || null;
  doc.addEventListener = () => {};
  doc.body = new Element('body');
  doc.body.append(root, toast);

  return { document: doc, Node, Element, toast };
}

function loadApp() {
  const { document, Node, toast } = createDom();
  ensureLiveRegions(document);
  const announcements = [];
  const src = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8')
    .replace(/^import .*$/gm, '')
    .replace(/\nroute\(\);\s*$/, '\n({ dateField, placeField, formView, savePerson, toast, setV: (v) => { V = v; } });\n');

  class FakeEvent {
    constructor(type) { this.type = type; this.defaultPrevented = false; }
    preventDefault() { this.defaultPrevented = true; }
  }

  const ctx = {
    T,
    G,
    familyLayout: () => ({}),
    d3: {},
    announce: (msg, opts = {}) => {
      announcements.push({ msg, politeness: opts.politeness || 'polite' });
      return announce(msg, { ...opts, doc: document, schedule: (fn) => { fn(); return 1; }, cancel: () => {} });
    },
    document,
    Node,
    Event: FakeEvent,
    matchMedia: () => ({ matches: false }),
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
  const exports = vm.runInNewContext(src, ctx, { filename: 'public/app.js' });
  return { ...exports, document, toastEl: toast, announcements, Event: FakeEvent };
}

function countLabelableDescendants(el) {
  let count = 0;
  const walk = (node) => {
    for (const c of node.children) {
      if (LABELABLE.has(c.tagName) && c.getAttribute('type') !== 'hidden') count++;
      walk(c);
    }
  };
  walk(el);
  return count;
}

test('dateField uses fieldset/legend with one explicit label per text input and unique IDs', () => {
  const { dateField, document } = loadApp();
  const birth = dateField('birth', 'Born', '1950-04-21');
  const death = dateField('death', 'Died', '');

  assert.equal(birth.tagName, 'FIELDSET');
  assert.equal(birth.className, 'field');
  const legend = birth.querySelector('legend');
  assert.ok(legend, 'dateField must render a <legend>');

  const labels = birth.querySelectorAll('label');
  assert.equal(labels.length, 1);
  assert.equal(countLabelableDescendants(labels[0]), 0, 'label must not wrap multiple controls');

  const birthInput = birth.querySelector('input');
  const deathInput = death.querySelector('input');
  assert.equal(labels[0].getAttribute('for'), birthInput.id);
  assert.equal(document.getElementById(labels[0].getAttribute('for')), birthInput);
  assert.notEqual(birthInput.id, deathInput.id);

  const hintId = birthInput.getAttribute('aria-describedby');
  assert.ok(hintId, 'date input must have aria-describedby');
  const hint = document.getElementById(hintId);
  assert.ok(hint, 'aria-describedby must reference the hint element');
  assert.equal(hint.getAttribute('aria-live'), 'polite');
  assert.notEqual(hintId, deathInput.getAttribute('aria-describedby'));

  const calendarBtn = birth.querySelector('button.icon-btn');
  assert.ok(calendarBtn);
  assert.equal(calendarBtn.closest('label'), null, 'calendar button must be outside <label>');
  assert.equal(calendarBtn.getAttribute('aria-label'), 'Pick born date from a calendar');

  const picker = birth.querySelector('input.picker');
  assert.ok(picker);
  assert.equal(picker.closest('label'), null, 'hidden date picker must be outside <label>');
});

test('dateField blur validation updates aria-invalid and described hint text', () => {
  const { dateField, document, Event } = loadApp();
  const field = dateField('birth', 'Born', '');
  const input = field.querySelector('input');
  const hint = document.getElementById(input.getAttribute('aria-describedby'));

  input.value = 'not-a-date';
  input.dispatchEvent(new Event('blur'));
  assert.equal(input.getAttribute('aria-invalid'), 'true');
  assert.equal(hint.classList.contains('error'), true);
  assert.match(hint.textContent, /mm\/dd\/yyyy/);

  input.value = '1950';
  input.dispatchEvent(new Event('input'));
  assert.equal(input.getAttribute('aria-invalid'), 'false');
  assert.equal(hint.classList.contains('error'), false);
});

test('placeField renders a named sibling listbox outside label', () => {
  const { placeField, document } = loadApp();
  const field = placeField('birth_place', 'Birthplace', 'Honolulu, HI');

  assert.equal(field.tagName, 'DIV');
  assert.ok(field.classList.contains('field'));
  assert.ok(field.classList.contains('place'));

  const label = field.querySelector('label');
  const input = field.querySelector('input');
  const list = field.querySelector('ul');
  assert.ok(label && input && list);

  assert.equal(label.getAttribute('for'), input.id);
  assert.equal(document.getElementById(label.getAttribute('for')), input);
  assert.equal(countLabelableDescendants(label), 0);

  assert.equal(list.closest('label'), null, 'listbox must not be nested inside <label>');
  assert.equal(list.getAttribute('role'), 'listbox');
  assert.equal(input.getAttribute('aria-controls'), list.id);
  const labelledBy = list.getAttribute('aria-labelledby');
  assert.equal(labelledBy, label.id);
  assert.equal(document.getElementById(labelledBy).textContent, 'Birthplace');
});

test('blank-name submit shows inline error, announces assertively, marks name inputs invalid, focuses given, and clears on input', async () => {
  const { formView, savePerson, setV, document, announcements, Event } = loadApp();
  setV({ state: T.fromRows(0, []), selected: null, form: { type: 'add', relation: 'first' } });

  const form = formView();
  for (const label of form.querySelectorAll('label')) {
    assert.ok(countLabelableDescendants(label) <= 1, 'no label should wrap more than one control');
  }

  form.elements.birth.focus();
  await savePerson(form, null);

  const errorEl = form.querySelector('#person-name-error') || document.getElementById('person-name-error');
  assert.ok(errorEl, 'form must contain #person-name-error');
  assert.equal(errorEl.getAttribute('role'), null, 'inline error should delegate alerting to shared live region');
  assert.equal(errorEl.hidden, false);
  assert.match(errorEl.textContent, /first name/i);
  assert.equal(document.activeElement, form.elements.given);
  assert.ok(announcements.length >= 1, 'blank-name submit must announce assertively');
  assert.ok(announcements.every((a) => a.politeness === 'assertive'));
  assert.match(document.getElementById('live-alert').textContent, /first name/i);

  for (const k of ['given', 'surname', 'nickname']) {
    assert.equal(form.elements[k].getAttribute('aria-invalid'), 'true');
    assert.equal(form.elements[k].getAttribute('aria-describedby'), errorEl.id);
  }

  form.elements.surname.value = 'Kato';
  form.elements.surname.dispatchEvent(new Event('input'));
  assert.equal(errorEl.hidden, true);
  assert.equal(errorEl.textContent, '');
  for (const k of ['given', 'surname', 'nickname']) {
    assert.equal(form.elements[k].getAttribute('aria-invalid'), null);
    assert.equal(form.elements[k].getAttribute('aria-describedby'), null);
  }
});

test('toast routes status messages politely and errors assertively through shared announcer', () => {
  const { toast, toastEl, document, announcements } = loadApp();

  toast('Person saved');
  assert.equal(toastEl.hidden, false);
  assert.equal(toastEl.textContent, 'Person saved');
  assert.equal(announcements.at(-1).politeness, 'polite');
  assert.equal(document.getElementById('live-status').textContent, 'Person saved');

  toast('Could not save changes', 'error');
  assert.equal(toastEl.hidden, false);
  assert.equal(toastEl.className, 'toast error');
  assert.equal(announcements.at(-1).politeness, 'assertive');
  assert.equal(document.getElementById('live-alert').textContent, 'Could not save changes');
});

test('invalid death date opens collapsed More details and focuses death input with inline error', async () => {
  const { formView, savePerson, setV, document } = loadApp();
  setV({ state: T.fromRows(0, []), selected: null, form: { type: 'add', relation: 'first' } });

  const form = formView();
  const details = form.querySelector('details.more');
  assert.equal(details.open, false);

  form.elements.given.value = 'Ada';
  form.elements.death.value = '99/99/9999';
  await savePerson(form, null);

  assert.equal(details.open, true, 'collapsed <details> must open before focusing death');
  assert.equal(document.activeElement, form.elements.death);
  assert.equal(form.elements.death.getAttribute('aria-invalid'), 'true');
  const deathHint = document.getElementById(form.elements.death.getAttribute('aria-describedby'));
  assert.equal(deathHint.classList.contains('error'), true);
  assert.match(deathHint.textContent, /mm\/dd\/yyyy/);
});
