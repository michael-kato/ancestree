import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TABLIST_LABEL, TABPANEL_ID, tabId, nextTabIndex, renderTablist } from '../public/tabs.js';

function createDom() {
  const doc = { activeElement: null };

  class FakeElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.attrs = new Map();
      this.listeners = new Map();
      this.children = [];
      this.parent = null;
      this.textContent = '';
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    removeAttribute(k) { this.attrs.delete(k); }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatch(type, event = {}) {
      let prevented = false;
      const ev = { ...event, preventDefault() { prevented = true; } };
      for (const fn of this.listeners.get(type) || []) fn(ev);
      return prevented;
    }
    replaceChildren(...nodes) {
      const removed = new Set(this.children);
      for (const child of this.children) child.parent = null;
      if (doc.activeElement && removed.has(doc.activeElement)) doc.activeElement = null;
      this.children = [];
      for (const node of nodes) {
        if (node instanceof FakeElement) {
          node.parent = this;
          this.children.push(node);
        } else {
          this.textContent += String(node);
        }
      }
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parent;
      }
      return false;
    }
    focus() { doc.activeElement = this; }
  }

  function h(tag, attrs = {}, ...kids) {
    const el = new FakeElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) {
      if (kid != null && kid !== false) {
        if (kid instanceof FakeElement) { kid.parent = el; el.children.push(kid); }
        else el.textContent += String(kid);
      }
    }
    return el;
  }

  return { doc, h };
}

function createHarness(initialTabs, initialActive) {
  const { doc, h } = createDom();
  const tablist = h('nav', { class: 'tabs', role: 'tablist', 'aria-label': TABLIST_LABEL });
  const panel = h('div', { class: 'panel-body', id: TABPANEL_ID, role: 'tabpanel' });
  const state = { tabs: initialTabs, activeKey: initialActive };

  const render = (focusTab = false) => {
    renderTablist({
      tablist,
      panel,
      tabs: state.tabs,
      activeKey: state.activeKey,
      focusTab,
      onSelect: (key, shouldFocus) => {
        state.activeKey = key;
        render(shouldFocus);
      },
      h,
      doc,
    });
  };

  render();
  return { doc, h, tablist, panel, state, render };
}

test('nextTabIndex wraps ArrowRight/ArrowLeft and jumps on Home/End', () => {
  assert.equal(nextTabIndex(0, 'ArrowRight', 3), 1);
  assert.equal(nextTabIndex(2, 'ArrowRight', 3), 0);
  assert.equal(nextTabIndex(0, 'ArrowLeft', 3), 2);
  assert.equal(nextTabIndex(1, 'ArrowLeft', 3), 0);
  assert.equal(nextTabIndex(2, 'Home', 3), 0);
  assert.equal(nextTabIndex(0, 'End', 3), 2);
  assert.equal(nextTabIndex(0, 'ArrowRight', 2), 1);
  assert.equal(nextTabIndex(1, 'ArrowRight', 2), 0);
  assert.equal(nextTabIndex(0, 'ArrowLeft', 2), 1);
  assert.equal(nextTabIndex(0, 'Tab', 3), null);
  assert.equal(nextTabIndex(0, 'ArrowRight', 0), null);
});

test('tablist and tabpanel expose WAI-ARIA roles, labels, controls, and roving tabindex', () => {
  const { tablist, panel } = createHarness(
    [['person', 'Ada'], ['chat', 'Chat'], ['history', 'History']],
    'person',
  );

  assert.equal(tablist.getAttribute('role'), 'tablist');
  assert.equal(tablist.getAttribute('aria-label'), 'Side panel views');
  assert.equal(panel.getAttribute('role'), 'tabpanel');
  assert.equal(panel.getAttribute('id'), 'panel-tabpanel');
  assert.equal(panel.getAttribute('aria-labelledby'), 'tab-person');

  assert.equal(tablist.children.length, 3);
  const expected = [
    ['tab-person', 'true', '0'],
    ['tab-chat', 'false', '-1'],
    ['tab-history', 'false', '-1'],
  ];
  tablist.children.forEach((btn, i) => {
    assert.equal(btn.getAttribute('type'), 'button');
    assert.equal(btn.getAttribute('role'), 'tab');
    assert.equal(btn.getAttribute('id'), expected[i][0]);
    assert.equal(btn.getAttribute('aria-controls'), 'panel-tabpanel');
    assert.equal(btn.getAttribute('aria-selected'), expected[i][1]);
    assert.equal(btn.getAttribute('tabindex'), expected[i][2]);
  });
});

test('ArrowRight, ArrowLeft, Home, and End navigate with wrap-around across 3-tab and 2-tab lists', () => {
  const { doc, tablist, panel, state, render } = createHarness(
    [['person', 'Ada'], ['chat', 'Chat'], ['history', 'History']],
    'person',
  );

  tablist.children[0].focus();
  assert.equal(tablist.children[0].dispatch('keydown', { key: 'ArrowRight' }), true);
  assert.equal(state.activeKey, 'chat');
  assert.equal(panel.getAttribute('aria-labelledby'), 'tab-chat');
  assert.equal(doc.activeElement.getAttribute('id'), 'tab-chat');

  assert.equal(tablist.children[1].dispatch('keydown', { key: 'End' }), true);
  assert.equal(state.activeKey, 'history');
  assert.equal(doc.activeElement.getAttribute('id'), 'tab-history');

  // Wrap around from last to first
  assert.equal(tablist.children[2].dispatch('keydown', { key: 'ArrowRight' }), true);
  assert.equal(state.activeKey, 'person');
  assert.equal(doc.activeElement.getAttribute('id'), 'tab-person');

  // Wrap around from first to last
  assert.equal(tablist.children[0].dispatch('keydown', { key: 'ArrowLeft' }), true);
  assert.equal(state.activeKey, 'history');
  assert.equal(doc.activeElement.getAttribute('id'), 'tab-history');

  assert.equal(tablist.children[2].dispatch('keydown', { key: 'Home' }), true);
  assert.equal(state.activeKey, 'person');
  assert.equal(doc.activeElement.getAttribute('id'), 'tab-person');

  // Two-tab list when no person is selected
  state.tabs = [['chat', 'Chat'], ['history', 'History']];
  state.activeKey = 'chat';
  render(true);
  assert.equal(tablist.children.length, 2);
  assert.equal(doc.activeElement.getAttribute('id'), 'tab-chat');
  assert.equal(tablist.children[0].dispatch('keydown', { key: 'ArrowLeft' }), true);
  assert.equal(state.activeKey, 'history');
  assert.equal(doc.activeElement.getAttribute('id'), 'tab-history');
  assert.equal(tablist.children[1].dispatch('keydown', { key: 'ArrowRight' }), true);
  assert.equal(state.activeKey, 'chat');
  assert.equal(doc.activeElement.getAttribute('id'), 'tab-chat');
});

test('Enter and Space activation retains focus on the activated tab', () => {
  const { doc, tablist, panel } = createHarness(
    [['person', 'Ada'], ['chat', 'Chat'], ['history', 'History']],
    'person',
  );

  // Keyboard Enter/Space on a <button type="button"> fires click with detail === 0.
  tablist.children[1].focus();
  tablist.children[1].dispatch('click', { detail: 0 });
  assert.equal(panel.getAttribute('aria-labelledby'), 'tab-chat');
  assert.equal(doc.activeElement.getAttribute('id'), 'tab-chat');
  assert.equal(doc.activeElement.getAttribute('aria-selected'), 'true');
  assert.equal(doc.activeElement.getAttribute('tabindex'), '0');
});

test('first-person form leaves no tab selected, keeps first tab reachable, and removes aria-labelledby', () => {
  const { tablist, panel } = createHarness(
    [['chat', 'Chat'], ['history', 'History']],
    null,
  );

  assert.equal(panel.getAttribute('aria-labelledby'), null);
  assert.equal(tablist.children[0].getAttribute('aria-selected'), 'false');
  assert.equal(tablist.children[0].getAttribute('tabindex'), '0');
  assert.equal(tablist.children[1].getAttribute('aria-selected'), 'false');
  assert.equal(tablist.children[1].getAttribute('tabindex'), '-1');
});

test('background re-renders do not steal focus from controls outside the tablist', () => {
  const { doc, h, render } = createHarness(
    [['chat', 'Chat'], ['history', 'History']],
    'chat',
  );

  const textarea = h('textarea', { 'aria-label': 'Write a public message' });
  textarea.focus();
  assert.equal(doc.activeElement, textarea);

  render();
  assert.equal(doc.activeElement, textarea);
  assert.equal(tabId('chat'), 'tab-chat');
});
