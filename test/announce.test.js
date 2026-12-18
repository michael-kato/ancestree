import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { announce, ensureLiveRegions } from '../public/announce.js';

function createMockDoc() {
  const byId = new Map();
  class MockElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.attrs = new Map();
      this.children = [];
      this.parentNode = null;
      this.hidden = false;
      this.textContent = '';
    }
    get id() { return this.attrs.get('id') || ''; }
    set id(v) {
      const old = this.attrs.get('id');
      if (old && byId.get(old) === this) byId.delete(old);
      this.attrs.set('id', String(v));
      if (v) byId.set(String(v), this);
    }
    get className() { return this.attrs.get('class') || ''; }
    set className(v) { this.attrs.set('class', String(v)); }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    append(...nodes) {
      for (const n of nodes) {
        n.parentNode = this;
        this.children.push(n);
      }
    }
  }
  const body = new MockElement('body');
  return {
    body,
    createElement: (tag) => new MockElement(tag),
    getElementById: (id) => byId.get(id) || null,
  };
}

function createFrameQueue() {
  let nextId = 1;
  const queued = new Map();
  return {
    schedule(fn) {
      const id = nextId++;
      queued.set(id, fn);
      return id;
    },
    cancel(id) {
      queued.delete(id);
    },
    flush() {
      const entries = [...queued.entries()];
      queued.clear();
      for (const [, fn] of entries) fn();
    },
    get size() { return queued.size; },
  };
}

test('ensureLiveRegions mounts persistent polite and assertive .sr-only containers once', () => {
  const doc = createMockDoc();
  const regions = ensureLiveRegions(doc);
  assert.ok(regions);
  assert.equal(doc.body.children.length, 2);

  const { polite, assertive } = regions;
  assert.equal(polite.className, 'sr-only');
  assert.equal(polite.getAttribute('role'), 'status');
  assert.equal(polite.getAttribute('aria-live'), 'polite');
  assert.equal(polite.getAttribute('aria-atomic'), 'true');
  assert.equal(polite.hidden, false);

  assert.equal(assertive.className, 'sr-only');
  assert.equal(assertive.getAttribute('role'), 'alert');
  assert.equal(assertive.getAttribute('aria-live'), 'assertive');
  assert.equal(assertive.getAttribute('aria-atomic'), 'true');
  assert.equal(assertive.hidden, false);

  // Calling again does not duplicate containers
  const again = ensureLiveRegions(doc);
  assert.equal(again.polite, polite);
  assert.equal(again.assertive, assertive);
  assert.equal(doc.body.children.length, 2);
});

test('announce routes polite and assertive messages to their respective live regions', () => {
  const doc = createMockDoc();
  const frames = createFrameQueue();
  const { polite, assertive } = ensureLiveRegions(doc);

  announce('Saved changes', { doc, schedule: frames.schedule, cancel: frames.cancel });
  assert.equal(polite.textContent, '');
  assert.equal(assertive.textContent, '');
  frames.flush();
  assert.equal(polite.textContent, 'Saved changes');
  assert.equal(assertive.textContent, '');

  announce('Could not save', { politeness: 'assertive', doc, schedule: frames.schedule, cancel: frames.cancel });
  assert.equal(assertive.textContent, '');
  assert.equal(polite.textContent, 'Saved changes');
  frames.flush();
  assert.equal(assertive.textContent, 'Could not save');
});

test('announce clears text synchronously before next frame so identical messages re-announce', () => {
  const doc = createMockDoc();
  const frames = createFrameQueue();
  const { assertive } = ensureLiveRegions(doc);

  announce('Enter at least one name', { politeness: 'assertive', doc, schedule: frames.schedule, cancel: frames.cancel });
  frames.flush();
  assert.equal(assertive.textContent, 'Enter at least one name');

  // Repeat identical error message
  announce('Enter at least one name', { politeness: 'assertive', doc, schedule: frames.schedule, cancel: frames.cancel });
  assert.equal(assertive.textContent, '', 'region must clear synchronously before next frame');
  assert.equal(frames.size, 1);
  frames.flush();
  assert.equal(assertive.textContent, 'Enter at least one name');
});

test('announce cancels superseded queued frames per politeness level without cross-canceling', () => {
  const doc = createMockDoc();
  const frames = createFrameQueue();
  const { polite, assertive } = ensureLiveRegions(doc);

  announce('First status', { politeness: 'polite', doc, schedule: frames.schedule, cancel: frames.cancel });
  announce('Second status', { politeness: 'polite', doc, schedule: frames.schedule, cancel: frames.cancel });
  announce('Important error', { politeness: 'assertive', doc, schedule: frames.schedule, cancel: frames.cancel });

  assert.equal(frames.size, 2);
  frames.flush();
  assert.equal(polite.textContent, 'Second status');
  assert.equal(assertive.textContent, 'Important error');
});

test('announce ignores blank or whitespace-only messages', () => {
  const doc = createMockDoc();
  const frames = createFrameQueue();
  assert.equal(announce('', { doc, schedule: frames.schedule, cancel: frames.cancel }), false);
  assert.equal(announce('   ', { doc, schedule: frames.schedule, cancel: frames.cancel }), false);
  assert.equal(frames.size, 0);
});

test('HTML pages remove live-region attributes from hidden containers while preserving always-mounted status elements', () => {
  const indexHtml = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const mapHtml = readFileSync(new URL('../public/family-map/index.html', import.meta.url), 'utf8');

  const toastMatch = indexHtml.match(/<div[^>]*id="toast"[^>]*>/);
  assert.ok(toastMatch, 'public/index.html must contain #toast');
  assert.doesNotMatch(toastMatch[0], /role="status"|aria-live=/);

  const connectionMatch = mapHtml.match(/<section[^>]*id="connection"[^>]*>/);
  assert.ok(connectionMatch, 'public/family-map/index.html must contain #connection');
  assert.doesNotMatch(connectionMatch[0], /aria-live=|role="status"|role="alert"/);

  assert.match(mapHtml, /id="share-status"[^>]*role="status"/);
  assert.match(mapHtml, /id="count"[^>]*role="status"/);
});
