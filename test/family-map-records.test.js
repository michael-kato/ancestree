import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fromRows, relatives } from '../public/tree.js';
import { fullName } from '../public/family-map/layout.js';
import {
  partnerDates,
  describeRecord,
  connectionSummary,
  bindEdgeAccessibility,
  renderConnectionPanel,
  renderRelativesList,
} from '../public/family-map/records.js';

function createElement(tag) {
  const el = {
    tagName: tag.toUpperCase(),
    attrs: new Map(),
    listeners: new Map(),
    children: [],
    className: '',
    hidden: false,
    textContent: '',
    type: '',
    onclick: null,
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    addEventListener(type, fn) { this.listeners.set(type, fn); },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = [...nodes]; },
    dispatch(type, event = {}) {
      const fn = this.listeners.get(type);
      if (fn) fn(event);
    },
  };
  return el;
}

const mockDoc = { createElement };

function mockSelection(items) {
  const nodes = items.map(datum => ({ el: createElement('path'), datum }));
  const sel = {
    nodes,
    attr(name, value) {
      for (const { el, datum } of nodes) {
        const v = typeof value === 'function' ? value(datum) : value;
        el.setAttribute(name, v);
      }
      return sel;
    },
    on(type, handler) {
      for (const { el, datum } of nodes) {
        el.addEventListener(type, event => handler(event, datum));
      }
      return sel;
    },
  };
  return sel;
}

function collectText(node) {
  if (!node) return '';
  if (!node.children?.length) return node.textContent || '';
  return node.children.map(collectText).join('');
}

function findAll(node, predicate, acc = []) {
  if (!node) return acc;
  if (predicate(node)) acc.push(node);
  for (const child of node.children || []) findAll(child, predicate, acc);
  return acc;
}

const fixtureState = () => fromRows(1, [
  { id: 'p1', kind: 'person', deleted: 0, data: { given: 'Jinpachi', surname: 'Kaneko' } },
  { id: 'p2', kind: 'person', deleted: 0, data: { given: 'Haru', surname: 'Kaneko' } },
  { id: 'p3', kind: 'person', deleted: 0, data: { given: 'Kenji', surname: 'Kaneko' } },
  { id: 'p4', kind: 'person', deleted: 0, data: { given: 'Aiko', surname: 'Sato' } },
  { id: 'r-mar', kind: 'partner', deleted: 0, data: { a: 'p1', b: 'p2', type: 'married', from: '1950', to: '1982' } },
  { id: 'r-part-from', kind: 'partner', deleted: 0, data: { a: 'p1', b: 'p4', type: 'partner', from: '1985', to: '' } },
  { id: 'r-part-to', kind: 'partner', deleted: 0, data: { a: 'p2', b: 'p4', type: 'partner', from: '', to: '1999' } },
  { id: 'r-birth', kind: 'parent', deleted: 0, data: { parent: 'p1', child: 'p3', type: 'birth' } },
  { id: 'r-adopt', kind: 'parent', deleted: 0, data: { parent: 'p2', child: 'p3', type: 'adoptive' } },
]);

test('describeRecord includes partner date metadata and parent types', () => {
  const state = fixtureState();
  const name = id => fullName(state.entities.get(id)?.data || {});

  assert.equal(partnerDates({ from: '1950', to: '1982' }), '1950–1982');
  assert.equal(partnerDates({ from: '1985', to: '' }), 'from 1985');
  assert.equal(partnerDates({ from: '', to: '1999' }), 'until 1999');
  assert.equal(partnerDates({ from: '', to: '' }), '');

  assert.equal(describeRecord(state, 'r-mar', name), 'Marriage (1950–1982) · Jinpachi Kaneko and Haru Kaneko');
  assert.equal(describeRecord(state, 'r-part-from', name), 'Partners (from 1985) · Jinpachi Kaneko and Aiko Sato');
  assert.equal(describeRecord(state, 'r-part-to', name), 'Partners (until 1999) · Haru Kaneko and Aiko Sato');
  assert.equal(describeRecord(state, 'r-birth', name), 'Birth parent · Jinpachi Kaneko to Kenji Kaneko');
  assert.equal(describeRecord(state, 'r-adopt', name), 'Adoptive parent · Haru Kaneko to Kenji Kaneko');
});

test('path.edge elements receive keyboard attributes and Enter/Space renders merged records in the side panel', () => {
  const state = fixtureState();
  const name = id => fullName(state.entities.get(id)?.data || {});
  const links = [
    { id: 'u:p1+p2:p1', refs: ['r-mar', 'r-birth'] },
    { id: 'u:p1+p2:p3', refs: ['r-birth', 'r-adopt'] },
  ];

  const panelContainer = createElement('section');
  panelContainer.hidden = true;
  const inspectedPeople = [];
  const announced = [];
  const onInspect = edge => renderConnectionPanel(panelContainer, edge, {
    state,
    name,
    onInspectPerson: personId => inspectedPeople.push(personId),
    doc: mockDoc,
    announce: (msg, opts) => announced.push({ msg, opts }),
  });

  const sel = mockSelection(links);
  bindEdgeAccessibility(sel, {
    describe: id => describeRecord(state, id, name),
    onInspect,
  });

  for (const { el } of sel.nodes) {
    assert.equal(el.getAttribute('tabindex'), '0');
    assert.equal(el.getAttribute('role'), 'button');
    assert.ok(el.getAttribute('aria-label')?.length > 0);
  }
  assert.match(sel.nodes[0].el.getAttribute('aria-label'), /Marriage \(1950–1982\)/);
  assert.match(sel.nodes[0].el.getAttribute('aria-label'), /Birth parent · Jinpachi Kaneko to Kenji Kaneko/);

  // Non-activation keys should not trigger inspection or preventDefault
  let prevented = false;
  sel.nodes[0].el.dispatch('keydown', { key: 'Tab', preventDefault() { prevented = true; } });
  assert.equal(prevented, false);
  assert.equal(panelContainer.hidden, true);

  // Pressing Enter on the first edge renders its merged relationship records
  sel.nodes[0].el.dispatch('keydown', { key: 'Enter', preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(panelContainer.hidden, false);
  const firstText = collectText(panelContainer);
  assert.match(firstText, /Selected connection/);
  assert.match(firstText, /Marriage · 1950–1982/);
  assert.match(firstText, /Birth parent/);
  const buttons = findAll(panelContainer, n => n.tagName === 'BUTTON');
  assert.equal(buttons.length, 4);
  buttons[3].onclick();
  assert.deepEqual(inspectedPeople, ['p3']);

  // Pressing Space on the second edge renders its merged parent records
  prevented = false;
  sel.nodes[1].el.dispatch('keydown', { key: ' ', preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  const secondText = collectText(panelContainer);
  assert.match(secondText, /Birth parent/);
  assert.match(secondText, /Adoptive parent/);

  assert.equal(announced.length, 2);
  assert.equal(announced[0].opts.politeness, 'polite');
  assert.equal(announced[0].msg, connectionSummary(state, links[0], name));
  assert.match(announced[0].msg, /Selected connection: Marriage \(1950–1982\)/);
  assert.equal(announced[1].opts.politeness, 'polite');
  assert.equal(announced[1].msg, connectionSummary(state, links[1], name));
});

test('renderRelativesList includes record types, partner dates, and person buttons', () => {
  const state = fixtureState();
  const rels = relatives(state);
  const name = id => fullName(state.entities.get(id)?.data || {});
  const list = createElement('ul');
  const selected = [];

  renderRelativesList(list, 'p1', {
    state,
    relations: rels,
    name,
    onInspectPerson: id => selected.push(id),
    doc: mockDoc,
  });

  const text = collectText(list);
  assert.match(text, /Haru Kaneko/);
  assert.match(text, /marriage · 1950–1982/);
  assert.match(text, /Aiko Sato/);
  assert.match(text, /partners · from 1985/);
  assert.match(text, /Kenji Kaneko/);
  assert.match(text, /child · birth/);

  const buttons = findAll(list, n => n.tagName === 'BUTTON');
  assert.equal(buttons.length, 3);
  buttons[0].onclick();
  assert.deepEqual(selected, ['p2']);
});

test('renderRelativesList renders relationship inspection buttons when onInspectEdge matches a chart link', () => {
  const state = fixtureState();
  const rels = relatives(state);
  const name = id => fullName(state.entities.get(id)?.data || {});
  const list = createElement('ul');
  const panelContainer = createElement('section');
  panelContainer.hidden = true;
  const chartLinks = [
    { id: 'u:p1+p2:p2', source: 'p2', target: 'p2', refs: ['r-mar', 'r-adopt'] },
    { id: 'u:p1+p2:p3', source: 'p1', target: 'p3', refs: ['r-birth', 'r-adopt'] },
  ];

  renderRelativesList(list, 'p1', {
    state,
    relations: rels,
    name,
    onInspectPerson: () => {},
    onInspectEdge: (ref, relative) => {
      const edge = chartLinks.find(e => e.refs.includes(ref) && (e.target === relative.id || e.source === relative.id))
        || chartLinks.find(e => e.refs.includes(ref));
      return edge
        ? () => renderConnectionPanel(panelContainer, edge, { state, name, onInspectPerson: () => {}, doc: mockDoc })
        : null;
    },
    doc: mockDoc,
  });

  const edgeButtons = findAll(list, n => n.tagName === 'BUTTON' && n.className === 'edge-link');
  assert.equal(edgeButtons.length, 2);
  assert.equal(edgeButtons[0].textContent, 'marriage · 1950–1982');
  assert.match(edgeButtons[0].getAttribute('aria-label'), /marriage · 1950–1982/);
  assert.equal(edgeButtons[1].textContent, 'child · birth');
  assert.match(edgeButtons[1].getAttribute('aria-label'), /child · birth/);

  // Relative without a matching chart link (p4 / r-part-from) remains a plain span
  const spans = findAll(list, n => n.tagName === 'SPAN');
  assert.equal(spans.length, 1);
  assert.equal(spans[0].textContent, 'partners · from 1985');

  // Clicking a relationship button opens #connection with that link's records
  edgeButtons[1].onclick();
  assert.equal(panelContainer.hidden, false);
  const panelText = collectText(panelContainer);
  assert.match(panelText, /Selected connection/);
  assert.match(panelText, /Birth parent/);
  assert.match(panelText, /Adoptive parent/);
});

test('family-map index.html defines edge hit targets, keyboard focus styles, and non-pointer-only hint', () => {
  const html = readFileSync(new URL('../public/family-map/index.html', import.meta.url), 'utf8');
  assert.match(html, /\.edge-group\{[^}]*cursor:pointer/);
  assert.match(html, /\.edge\{[^}]*pointer-events:none/);
  assert.match(html, /\.edge-hit\{[^}]*stroke:transparent[^}]*stroke-width:24[^}]*pointer-events:stroke/);
  assert.match(html, /\.edge-hit-target\{[^}]*fill:transparent[^}]*pointer-events:all[^}]*--zoom-k/);
  assert.match(html, /\.edge-group:focus-visible\{[^}]*outline:/);
  assert.match(html, /\.edge-group:focus-visible \.edge\{[^}]*stroke-width:4\.5/);
  assert.match(html, /\.edge-group\.inspected \.edge\{/);
  assert.match(html, /\.relatives button\{[^}]*min-width:24px[^}]*min-height:25px/);
  assert.match(html, /id="connection"/);
  assert.doesNotMatch(html, /Point to a line/);
  assert.match(html, /keyboard/i);
});
