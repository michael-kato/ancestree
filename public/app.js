// Browser app: screens, tree canvas, replay/generations player, side panel, live polling.
import * as d3 from './vendor/d3-custom-7.9.0.esm.min.js';
import * as T from './tree.js';
import * as G from './view.js';
import { layoutKey } from './layout.js';
import { TABLIST_LABEL, TABPANEL_ID, tabId, nextTabIndex } from './tabs.js';
import { createEdgeRouter } from './edge-router.js';
import { createLayoutRunner } from './layout-runner.js';
import { loadThreadComments, resolveRoute, watchFontLoad } from './startup.js';
import { PAN_DIRECTIONS, panViewport, bindCanvasKeyboard, chevronIcon } from './viewport.js';
import { announce } from './announce.js';

const PHOTO = 40;
const PORTS = ['top', 'bottom', 'left', 'right'];
const PORT_DIR = { top: 'parent', bottom: 'child', left: 'partner', right: 'partner' };
const PORT_HELP = { top: 'Drag to add a parent', bottom: 'Drag to add a child', left: 'Drag to add a partner', right: 'Drag to add a partner' };
const POLL_MS = 5000;
const STEP_MS = 900; // one replay step at 1x
const YEAR_MS = 220; // one generations year at 1x
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const root = document.getElementById('root');

// ---------- small helpers ----------

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}

// Like replaceChildren, but skips the false/null left by `cond && node`.
const fill = (el, ...parts) => el.replaceChildren(...parts.flat().filter((p) => p != null && p !== false));

async function api(path, { method = 'GET', body, raw, type } = {}) {
  const opts = { method, headers: {} };
  if (raw) { opts.body = raw; opts.headers['content-type'] = type; }
  else if (body !== undefined) { opts.body = JSON.stringify(body); opts.headers['content-type'] = 'application/json'; }
  const r = await fetch('/api' + path, opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || `Request failed (${r.status})`), { status: r.status, conflict: data.conflict });
  return data;
}

let toastTimer;
function toast(msg, kind = '') {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'toast ' + kind;
  el.hidden = false;
  announce(msg, { politeness: kind === 'error' ? 'assertive' : 'polite' });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), kind === 'error' ? 7000 : 3500);
}

// In-app replacement for confirm(): a modal <dialog> that names the action on its button.
// typeToConfirm: the action stays disabled until that exact text is typed.
function ask(title, body, action, { danger = false, dismiss = 'Cancel', typeToConfirm } = {}) {
  return new Promise((resolve) => {
    const yes = h('button', { class: danger ? 'btn danger-solid' : 'btn', value: 'yes', disabled: !!typeToConfirm }, action);
    const typed = typeToConfirm && h('input', { autocomplete: 'off', spellcheck: 'false',
      oninput: (ev) => { yes.disabled = ev.target.value.trim() !== typeToConfirm; } });
    const dlg = h('dialog', { class: 'ask', 'aria-labelledby': 'ask-title' },
      h('form', { method: 'dialog', class: 'stack' },
        h('h2', { id: 'ask-title' }, title),
        h('p', {}, body),
        typed && h('label', { class: 'field' }, `Type ${typeToConfirm} to confirm`, typed),
        h('div', { class: 'row' }, yes,
          h('button', { class: 'btn quiet', value: 'no', autofocus: !typed }, dismiss))));
    if (typed) queueMicrotask(() => typed.focus());
    // Settle on the button press itself rather than the 'close' event, which browsers may defer.
    const done = (answer) => { dlg.close(); dlg.remove(); resolve(answer); };
    dlg.querySelector('form').addEventListener('submit', (ev) => { ev.preventDefault(); done(ev.submitter?.value === 'yes'); });
    dlg.addEventListener('cancel', (ev) => { ev.preventDefault(); done(false); });
    document.body.append(dlg);
    dlg.showModal();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const rel = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
function ago(ms) {
  const s = (ms - Date.now()) / 1000;
  for (const [unit, n] of [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]]) {
    if (Math.abs(s) >= n) return rel.format(Math.round(s / n), unit);
  }
  return 'just now';
}
const longDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'long', timeZone: 'UTC' });
const monthYear = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
// Partial dates stay partial: 1950, April 1950, April 21, 1950.
function formatDate(s) {
  const [y, m, d] = (s || '').split('-').map(Number);
  if (!m) return s;
  const date = new Date(Date.UTC(y, m - 1, d || 1));
  return d ? longDate.format(date) : monthYear.format(date);
}
// Dates are typed US-style (mm/dd/yyyy, mm/yyyy or yyyy) and stored as ISO partial dates.
// Returns '' for blank, null when it can't be read.
function parseDate(text) {
  const s = text.trim();
  if (!s) return '';
  const iso = (y, m, d) => {
    if (m && (m < 1 || m > 12)) return null;
    if (d && new Date(Date.UTC(y, m - 1, d)).getUTCDate() !== Number(d)) return null;
    return [y, m && String(m).padStart(2, '0'), d && String(d).padStart(2, '0')].filter(Boolean).join('-');
  };
  let m;
  if ((m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/))) return iso(m[3], +m[1], +m[2]);
  if ((m = s.match(/^(\d{1,2})[/.-](\d{4})$/))) return iso(m[2], +m[1]);
  if ((m = s.match(/^(\d{4})(?:-(\d{1,2})(?:-(\d{1,2}))?)?$/))) return iso(m[1], m[2] && +m[2], m[3] && +m[3]);
  return null;
}
function usDate(iso) {
  const [y, m, d] = (iso || '').split('-');
  return d ? `${m}/${d}/${y}` : m ? `${m}/${y}` : y || '';
}
// Robert “Bob” Kato
function fullName(d) {
  return d.nickname && d.given ? `${d.given} “${d.nickname}” ${d.surname || ''}`.trim() : T.displayName(d);
}
const nameOf = (e) => T.displayName(e?.data) || 'Unknown';
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

// ---------- routing ----------

const go = (path) => { history.pushState(null, '', path); route(); };
addEventListener('popstate', () => route());

let me = null;

async function route() {
  stopTree();
  const url = new URL(location.href);
  try {
    if (url.pathname === '/auth') history.replaceState(null, '', '/');
    const next = await resolveRoute({ pathname: url.pathname, searchParams: url.searchParams, hash: url.hash, api });
    if (next.screen === 'redirect') {
      history.replaceState(null, '', next.to);
      return route();
    }
    me = next.me;
    if (next.screen === 'login') return loginScreen();
    if (next.screen === 'name') return nameScreen();
    return treeScreen(next.data, next.countsData);
  } catch (e) {
    frontScreen(h('div', { class: 'sheet' }, h('h2', {}, 'That didn’t work'), h('p', {}, e.message), h('a', { href: '/', class: 'btn', onclick: (ev) => { ev.preventDefault(); go('/'); } }, 'Go to the tree')));
  }
}

// ---------- front screens ----------

function frontScreen(...content) {
  root.replaceChildren(h('main', { id: 'main-content', tabindex: '-1', class: 'front ground' }, h('div', { class: 'front-inner' },
    h('div', {}, h('h1', { class: 'wordmark' }, 'Ancestree'), h('p', { class: 'wordmark-sub' }, 'One human tree. Free to view. Open to registered contributors.')),
    ...content)));
}

let turnstileReady;
function loadTurnstile() {
  turnstileReady ||= new Promise((resolve, reject) => {
    const s = h('script', { src: 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit', async: true });
    s.onload = resolve;
    s.onerror = () => reject(new Error('The robot check could not load. Check your connection and reload.'));
    document.head.append(s);
  });
  return turnstileReady;
}

async function loginScreen() {
  const email = h('input', { type: 'email', required: true, autocomplete: 'email', placeholder: 'you@example.com' });
  const widget = h('div');
  const err = h('p', { class: 'error', role: 'alert' });
  const submit = h('button', { class: 'btn', type: 'submit' }, 'Email me a sign-in link');
  let widgetId;
  const form = h('form', {
    class: 'sheet', onsubmit: async (ev) => {
      ev.preventDefault();
      err.textContent = '';
      submit.disabled = true;
      try {
        await api('/auth/login', { method: 'POST', body: { email: email.value, turnstile: window.turnstile?.getResponse(widgetId) } });
        form.replaceChildren(h('h2', {}, 'Check your inbox'),
          h('p', {}, `We sent a sign-in link to ${email.value.trim()}. It works once, for 15 minutes.`),
          h('button', { class: 'link', type: 'button', onclick: () => loginScreen() }, 'Use a different address'));
      } catch (e) {
        err.textContent = e.message;
        window.turnstile?.reset(widgetId);
        submit.disabled = false;
      }
    },
  },
  h('h2', {}, 'Sign in'),
  h('label', { class: 'field' }, 'Email address', email),
  widget, err, submit,
  h('p', { class: 'hint' }, 'No password needed. New here? The same link creates your account.'));
  frontScreen(form);
  try {
    const [{ turnstile_sitekey }] = await Promise.all([api('/config'), loadTurnstile()]);
    widgetId = window.turnstile.render(widget, { sitekey: turnstile_sitekey, appearance: 'interaction-only' });
  } catch (e) { err.textContent = e.message; }
}

function nameScreen() {
  const name = h('input', { required: true, maxlength: 80, autocomplete: 'name' });
  frontScreen(h('form', {
    class: 'sheet', onsubmit: async (ev) => {
      ev.preventDefault();
      try { await api('/me', { method: 'PATCH', body: { name: name.value } }); route(); } catch (e) { toast(e.message, 'error'); }
    },
  }, h('h2', {}, 'What name should appear with your edits?'), h('label', { class: 'field' }, 'Your name', name),
  h('p', { class: 'hint' }, 'It appears next to your edits and comments.'), h('button', { class: 'btn' }, 'Save name')));
  name.focus();
}

async function signOut() {
  await api('/auth/logout', { method: 'POST', body: {} });
  me = null;
  go('/');
}

// ---------- tree workspace state ----------

let V = null; // the open tree

function stopTree() {
  if (!V) return;
  quick = null;
  clearInterval(V.pollTimer);
  V.playing = false;
  V.layoutRunner?.dispose();
  V.edgeRouter?.dispose();
  V = null;
}

addEventListener('pagehide', () => {
  V?.layoutRunner?.dispose();
  V?.edgeRouter?.dispose();
});

const editor = (person) => T.canEdit(me?.user.id, person);

async function treeScreen(treeData, countsData) {
  if (!treeData || !countsData) {
    [treeData, countsData] = await Promise.all([
      treeData || api('/tree'),
      countsData || api('/tree/comment-counts'),
    ]);
  }
  const state = T.fromRows(treeData.tree.seq, treeData.entities), selected = G.defaultFocus(state);
  V = {
    tree: treeData.tree,
    state, cursor: treeData.tree.seq, commentCursor: countsData.tree.comment_seq ?? 0,
    replayer: null, logLoading: null,
    mode: 'live', frame: 0, year: null, playing: false, speed: 1,
    selected, tab: selected ? 'person' : 'chat', form: null, connect: null,
    comments: new Map(), commentsLoading: new Map(), drawn: null, drawToken: 0, fitted: false, sound: true,
    layoutRunner: createLayoutRunner(),
    edgeRouter: createEdgeRouter(),
    counts: new Map(Object.entries(countsData.comment_counts || {})), loadedAt: countsData.now, noteLive: new Map(), distanceLabels: new Map(),
    renderedThreadListKey: null, renderedComposerKey: null, renderedForm: null,
    pickerSignature: null, cardSignatures: new Map(), cardTransforms: new Map(),
    edgeSignatures: new Map(), edgePaths: new Map(), peopleColorPos: null, edgesColorPos: null,
  };
  const cur = V;
  loadComments(selected);
  buildWorkspace();
  draw({ fit: true });
  renderPanel();
  watchFontLoad(document.fonts, () => {
    if (cur !== V) return;
    V.layoutCache = null;
    draw({ duration: 0 });
  });
  V.pollTimer = setInterval(() => document.visibilityState === 'visible' && poll(), POLL_MS);
}

function buildWorkspace() {
  const modeBtn = (mode, label) => h('button', { 'aria-pressed': String(V.mode === mode), onclick: () => setMode(mode) }, label);
  V.el = {};
  V.el.modes = h('div', { class: 'modes', role: 'group', 'aria-label': 'View' },
    modeBtn('live', 'Tree'), modeBtn('replay', 'Edits'), modeBtn('generations', 'Timelapse'));
  V.el.svg = d3.create('svg').attr('aria-label', 'Shared human tree').attr('tabindex', 0);
  V.el.svg.append('defs').html('<clipPath id="avatar" clipPathUnits="objectBoundingBox"><circle cx=".5" cy=".5" r=".5"/></clipPath><marker id="child-arrow" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto" markerUnits="userSpaceOnUse"><path d="M0,0L9,5L0,10Z" fill="context-stroke"/></marker>');
  V.el.view = V.el.svg.append('g');
  V.el.edges = V.el.view.append('g');
  V.el.people = V.el.view.append('g');
  V.zoom = d3.zoom().scaleExtent(G.ZOOM_EXTENT).on('zoom', (ev) => {
    V.el.view.attr('transform', ev.transform);
    V.el.zoomLevel.textContent = `${Math.round(ev.transform.k * 1000) / 10}%`;
  });
  V.el.svg.call(V.zoom).on('dblclick.zoom', null);
  V.el.svg.on('click', (ev) => { if (ev.target === V.el.svg.node()) { closeQuickAdd(); select(null); } });
  V.el.empty = h('div', { class: 'empty' });
  const playerBtn = (label, path, onclick, cls = '') =>
    h('button', { type: 'button', class: ('icon ' + cls).trim(), 'aria-label': label, title: label, onclick }, svgIcon(path));
  V.el.stepBackBtn = playerBtn('Step back', ICON_STEP_BACK, () => {
    const wasPlaying = V.playing;
    V.playing = false;
    if (wasPlaying) syncPlayButton();
    seek(current() - 1, 600, { announce: true });
  });
  V.el.playBtn = playerBtn('Play', ICON_PLAY, togglePlay, 'play');
  V.el.playIconPath = V.el.playBtn.querySelector('path');
  V.el.stepForwardBtn = playerBtn('Step forward', ICON_STEP_FORWARD, () => {
    const wasPlaying = V.playing;
    V.playing = false;
    if (wasPlaying) syncPlayButton();
    seek(current() + 1, 600, { announce: true });
  });
  V.el.range = h('input', {
    type: 'range', min: 0, max: 0, value: 0, step: 1, 'aria-label': 'Edit step',
    oninput: (ev) => {
      const wasPlaying = V.playing;
      V.playing = false;
      if (wasPlaying) syncPlayButton();
      seek(Number(ev.target.value), 250);
    },
    onchange: (ev) => {
      const wasPlaying = V.playing;
      V.playing = false;
      if (wasPlaying) syncPlayButton();
      const target = Number(ev.target.value);
      if (target !== current()) seek(target, 250, { announce: true });
      else announceCaption();
    },
  });
  V.el.speed = h('select', { 'aria-label': 'Speed', onchange: (ev) => (V.speed = Number(ev.target.value)) },
    [1, 2, 4, 8, 16].map((s) => h('option', { value: s, selected: s === V.speed }, `${s}×`)));
  V.el.caption = h('div', { class: 'caption' });
  V.el.player = h('div', { class: 'player', hidden: true },
    h('div', { class: 'controls' }, V.el.stepBackBtn, V.el.playBtn, V.el.stepForwardBtn),
    V.el.range,
    V.el.speed,
    V.el.caption);
  V.el.find = h('select', { class: 'person-picker', 'aria-label': 'Find a person', onchange: (ev) => { if (ev.target.value) select(ev.target.value); ev.target.value = ''; } });
  V.el.overview = h('button', { class: 'btn quiet small', onclick: () => select(null) }, 'Clear selection');
  V.el.sound = h('button', { class: 'btn quiet small', 'aria-pressed': 'true', onclick: () => {
    V.sound = !V.sound;
    V.el.sound.textContent = V.sound ? 'Sound on' : 'Sound off';
    V.el.sound.setAttribute('aria-pressed', String(V.sound));
    if (V.sound) enableAudio();
  } }, 'Sound on');
  V.el.zoomLevel = h('output', { 'aria-label': 'Zoom level' }, '100%');
  const zoomBy = (factor) => (reduceMotion ? V.el.svg.call(V.zoom.scaleBy, factor) : V.el.svg.transition().duration(180).call(V.zoom.scaleBy, factor));
  const panBy = (dir) => panViewport(V.el.svg, V.zoom, dir, { reducedMotion: reduceMotion });
  bindCanvasKeyboard(V.el.svg.node(), {
    onPan: panBy,
    onZoomIn: () => zoomBy(1 / 0.6),
    onZoomOut: () => zoomBy(0.6),
    onFit: () => fitView(V.layout, 250),
  });
  const panGroup = h('div', { class: 'pan-group', role: 'group', 'aria-label': 'Pan canvas' },
    PAN_DIRECTIONS.map(({ dir, label, path }) =>
      h('button', { type: 'button', 'aria-label': label, title: label, onclick: () => panBy(dir) }, chevronIcon(path))));
  const zoomControls = h('div', { class: 'zoom-controls', role: 'group', 'aria-label': 'Tree zoom and pan' },
    h('button', { type: 'button', 'aria-label': 'Zoom out', onclick: () => zoomBy(0.6) }, '−'),
    V.el.zoomLevel,
    h('button', { type: 'button', 'aria-label': 'Zoom in', onclick: () => zoomBy(1 / 0.6) }, '+'),
    h('button', { type: 'button', onclick: () => fitView(V.layout, 250) }, 'Fit tree'),
    h('span', { class: 'viewport-divider', 'aria-hidden': 'true' }),
    panGroup);
  V.el.stage = h('main', { id: 'main-content', tabindex: '-1', class: 'stage ground' }, h('h1', { class: 'sr-only' }, 'Ancestree'), V.el.svg.node(), V.el.empty, V.el.player, zoomControls);
  const tabOrder = ['person', 'chat', 'history'];
  const tabBtn = (key, label) => h('button', {
    type: 'button',
    role: 'tab',
    id: tabId(key),
    'aria-selected': 'false',
    'aria-controls': TABPANEL_ID,
    tabindex: '-1',
    onclick: () => { V.tab = key; V.form = null; V.connect = null; renderPanel(); },
    onkeydown: (ev) => {
      const visible = tabOrder.filter((k) => !V.el.tabButtons[k].hidden);
      const next = nextTabIndex(visible.indexOf(key), ev.key, visible.length);
      if (next === null) return;
      ev.preventDefault();
      const targetKey = visible[next];
      V.tab = targetKey;
      V.form = null;
      V.connect = null;
      renderPanel();
      V.el.tabButtons[targetKey].focus();
    },
  }, label);
  V.el.tabButtons = {
    person: tabBtn('person', ''),
    chat: tabBtn('chat', 'Chat'),
    history: tabBtn('history', 'History'),
  };
  V.el.tabs = h('nav', { class: 'tabs', role: 'tablist', 'aria-label': TABLIST_LABEL },
    V.el.tabButtons.person, V.el.tabButtons.chat, V.el.tabButtons.history);
  V.el.formPanel = h('div', { class: 'panel-group', hidden: true });
  V.el.personDetails = h('div', { class: 'panel-group', hidden: true });
  V.el.chatIntro = h('p', { class: 'hint', hidden: true }, 'Discuss the shared tree. Select a person to comment on them.');
  V.el.threadHeading = h('h3', {});
  V.el.threadList = h('div', { class: 'thread-list' });
  V.el.threadComposer = h('div', { class: 'thread-composer' });
  V.el.threadSection = h('section', { class: 'section', hidden: true },
    V.el.threadHeading, V.el.threadList, V.el.threadComposer);
  V.el.personFooter = h('div', { hidden: true });
  V.el.historyPanel = h('div', { class: 'panel-group', hidden: true });
  V.el.body = h('div', { class: 'panel-body', id: TABPANEL_ID, role: 'tabpanel' },
    V.el.formPanel,
    V.el.personDetails,
    V.el.chatIntro,
    V.el.threadSection,
    V.el.personFooter,
    V.el.historyPanel);
  root.replaceChildren(
    h('a', {
      class: 'skip-link', href: '#main-content',
      onclick: (ev) => { ev.preventDefault(); V.el.stage.focus(); },
    }, 'Skip to main content'),
    h('div', { class: 'app' },
      h('header', { class: 'bar' },
        h('a', { class: 'home', href: '/', onclick: (ev) => { ev.preventDefault(); go('/'); } }, 'Ancestree'),
        h('span', { class: 'spacer' }),
        h('a', { class: 'btn quiet small', href: '/family-map/' }, 'Family map'),
        V.el.find, V.el.overview, V.el.modes, V.el.sound,
        editor() && h('button', { class: 'btn quiet small', onclick: () => { V.selected = null; openForm({ type: 'add', relation: 'first' }); } }, 'Add person'),
        me ? h('button', { class: 'btn quiet small', onclick: signOut }, 'Sign out')
          : h('a', { class: 'btn quiet small', href: '/signin', onclick: (ev) => { ev.preventDefault(); go('/signin'); } }, 'Sign in to edit')),
      V.el.stage,
      h('aside', { class: 'panel', 'aria-label': 'Details' }, V.el.tabs, V.el.body)));
}

// ---------- canvas ----------

let audio;

function enableAudio() {
  try {
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context) return;
    audio ||= new Context();
    if (audio.state === 'suspended') audio.resume().catch(() => {});
  } catch { return; }
}

document.addEventListener('pointerdown', enableAudio, { once: true });
document.addEventListener('keydown', enableAudio, { once: true });

function popSound() {
  if (!V.sound || !audio || audio.state !== 'running') return;
  const now = audio.currentTime, oscillator = audio.createOscillator(), gain = audio.createGain();
  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(450, now);
  oscillator.frequency.exponentialRampToValueAtTime(180, now + 0.06);
  gain.gain.setValueAtTime(0.001, now);
  gain.gain.linearRampToValueAtTime(0.045, now + 0.005);
  gain.gain.exponentialRampToValueAtTime(0.001, now + 0.06);
  oscillator.connect(gain).connect(audio.destination);
  oscillator.start(now);
  oscillator.stop(now + 0.06);
}

// What the canvas shows right now, depending on mode.
function shownState(replayState) {
  if (V.mode === 'replay' && V.replayer) return { state: replayState ?? V.replayer.at(V.frame) };
  if (V.mode === 'generations' && V.year != null) {
    const visible = new Set([...V.years].filter(([, y]) => y != null && y <= V.year).map(([id]) => id));
    return { state: V.state, visible };
  }
  return { state: V.state };
}

let measureContext;

function measureCards(people) {
  measureContext ||= document.createElement('canvas').getContext('2d');
  measureContext.font = `600 15px ${getComputedStyle(document.body).fontFamily}`;
  const measure = (text) => measureContext.measureText(text).width;
  return new Map(people.map((person) => [person.id, G.cardLayout(fullName(person.data) || 'Unknown', T.lifespan(person.data), Boolean(person.data.photo), measure)]));
}

function cardText(text, lines, x, y, step) {
  text.attr('x', x).attr('y', y).attr('text-anchor', 'middle').selectAll('tspan').data(lines).join('tspan')
    .attr('x', x).attr('dy', (_, i) => i ? step : 0).text((line) => line);
}

async function draw({ highlight = new Set(), duration = 450, fit = false, state: replayState } = {}) {
  const token = ++V.drawToken;
  // Dots for growing the tree only make sense when editing the live tree.
  V.el.stage.classList.toggle('can-grow', editor() && V.mode === 'live');
  const { state, visible } = shownState(replayState);
  const g = T.familyGraph(state, visible);
  let cached = V.layoutCache?.state === state && V.layoutCache;
  if (!cached) {
    const layoutGraph = V.mode === 'generations' ? T.familyGraph(state) : g;
    const cards = measureCards(layoutGraph.people);
    const key = layoutKey(layoutGraph, cards);
    if (V.layoutCache?.key === key) {
      cached = { state, key, cards, layout: V.layoutCache.layout, pos: V.layoutCache.pos };
    } else {
      const computed = await V.layoutRunner.compute(token, layoutGraph, cards);
      if (!computed || !V || token !== V.drawToken) return;
      cached = { state, key, cards, ...computed };
    }
    V.layoutCache = cached;
  }
  if (!V || token !== V.drawToken) return;
  const { cards, layout, pos } = cached;
  const previous = V.renderedIds;
  const incoming = previous ? g.people.filter((p) => !previous.has(p.id)) : [];
  const relationships = T.relatives(state);
  if (incoming.length && (V.mode !== 'generations' || (V.lastGenerationYear != null && V.year > V.lastGenerationYear))) popSound();
  V.renderedIds = new Set(g.people.map((p) => p.id));
  if (V.mode === 'generations') V.lastGenerationYear = V.year;
  V.cards = cards;
  V.layout = layout;
  V.pos = pos;
  V.cardSignatures ||= new Map();
  V.cardTransforms ||= new Map();
  V.edgeSignatures ||= new Map();
  V.edgePaths ||= new Map();
  const pickerSig = G.personPickerSignature(g.people, (p) => fullName(p.data) || 'Unknown');
  if (V.pickerSignature !== pickerSig) {
    V.pickerSignature = pickerSig;
    fill(V.el.find, h('option', { value: '' }, 'Find a person…'), g.people.map((p) => h('option', { value: p.id }, fullName(p.data) || 'Unknown')));
  }
  const t = d3.transition().duration(reduceMotion ? 0 : duration).ease(d3.easeCubicInOut);
  const edgePromise = V.edgeRouter.route(token, state, g, pos);

  const at = (d) => `translate(${pos.get(d.id).x},${pos.get(d.id).y})`;
  const enteredPeople = new Set();
  const toHighlight = [];
  V.el.people.selectAll('g.person').data(g.people, (d) => d.id).join(
    (enter) => enter.append('g').attr('class', 'person').attr('tabindex', 0).attr('role', 'button')
      .attr('transform', (d) => {
        const card = cards.get(d.id), relative = previous && G.arrivalOrigin(relationships, d.id, previous);
        const origin = V.spawn?.id === d.id ? V.spawn : pos.get(relative);
        return origin ? `translate(${origin.x + (origin.width || 0) / 2 - card.width * 0.15},${origin.y + (origin.height || 0) / 2 - card.height * 0.15}) scale(0.3)` : at(d);
      })
      .on('click', (ev, d) => { ev.stopPropagation(); select(d.id); })
      .on('keydown', (ev, d) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); select(d.id); } })
      .call((s) => {
        const body = s.append('g').attr('class', 'appearance').attr('opacity', 0);
        body.append('circle').attr('class', 'node');
        body.append('image').attr('x', 9).attr('width', PHOTO).attr('height', PHOTO).attr('clip-path', 'url(#avatar)').attr('preserveAspectRatio', 'xMidYMid slice');
        body.append('text').attr('class', 'name').attr('y', 25);
        body.append('text').attr('class', 'years').attr('y', 43);
        body.append('text').attr('class', 'lock').attr('text-anchor', 'end');
        s.append('title');
        const b = body.append('g').attr('class', 'badge').attr('aria-hidden', 'true');
        b.append('circle').attr('r', 11);
        b.append('text').attr('text-anchor', 'middle').attr('dy', 4);
        for (const side of PORTS) {
          const port = body.append('g').attr('class', `port ${side}`).attr('aria-hidden', 'true')
            .on('click', (ev) => ev.stopPropagation()).call(portDrag(side));
          port.append('circle').attr('class', 'hit').attr('r', 16);
          port.append('circle').attr('class', 'dot').attr('r', 6);
          port.append('title').text(PORT_HELP[side]);
        }
        body.transition(t).attr('opacity', 1);
      })
      .each((d) => {
        enteredPeople.add(d.id);
        V.cardTransforms.set(d.id, at(d));
      })
      .call((s) => s.transition(t).attr('transform', at)),
    (update) => update.each(function (d) {
      const targetTransform = at(d);
      const wasExiting = this.classList.contains('exiting');
      if (wasExiting || V.cardTransforms.get(d.id) !== targetTransform) {
        V.cardTransforms.set(d.id, targetTransform);
        const s = d3.select(this);
        if (wasExiting) {
          s.classed('exiting', false).style('pointer-events', null);
          s.select('.appearance').transition(t).attr('opacity', 1);
        }
        s.transition(t).attr('transform', targetTransform);
      }
    }),
    (exit) => exit.classed('exiting', true).attr('aria-hidden', 'true').attr('tabindex', -1).style('pointer-events', 'none')
      .each(function (d) { this._interactive = false; V.cardSignatures.delete(d.id); V.cardTransforms.delete(d.id); })
      .call((s) => { s.select('.appearance').transition(t).attr('opacity', 0); s.transition(t).remove(); }),
  ).each(function (d) {
    const photo = d.data.photo, card = cards.get(d.id), editable = editor(d), count = V.counts.get(d.id) || 0;
    const sig = G.cardRenderSignature({ card, photo, locked: Boolean(d.data.locked), editable, commentCount: count });
    if (V.cardSignatures.get(d.id) !== sig) {
      V.cardSignatures.set(d.id, sig);
      const g = d3.select(this);
      g.classed('editable', editable);
      g.select('.node').attr('cx', card.width / 2).attr('cy', card.height / 2).attr('r', card.width / 2);
      g.select('.lock').attr('text-anchor', 'middle').attr('x', card.width / 2).attr('y', card.height - 12).text(d.data.locked ? 'Locked' : '');
      g.select('.badge').attr('transform', `translate(${card.width * 0.85},${card.height * 0.15})`);
      for (const [side, x, y] of G.ports(card)) g.select(`.port.${side}`).attr('transform', `translate(${x},${y})`);
      setBadge(g, d);
      g.select('image').attr('x', (card.width - PHOTO) / 2).attr('y', card.photoY).attr('href', photo ? `/api/tree/media/${photo}` : null).attr('display', photo ? null : 'none');
      cardText(g.select('.name'), card.nameLines, card.textX, card.nameY, 20);
      cardText(g.select('.years'), card.subtitleLines, card.textX, card.subtitleY, 17);
    }
    if (this.classList.contains('lit')) this.classList.remove('lit');
    if (highlight.has(d.id)) toHighlight.push(this);
  });
  if (toHighlight.length) {
    void toHighlight[0].getBoundingClientRect(); // restart the expose animation with one reflow
    for (let i = 0; i < toHighlight.length; i++) toHighlight[i].classList.add('lit');
  }
  const selectedAtDraw = V.selected;
  const ctx = colorPeople(state, visible, { enteredPeople });

  V.spawn = null;
  renderEmpty(g.people.length);
  if (fit || !V.fitted) { fitView(layout, duration, visible); V.fitted = true; }
  V.pos = pos;

  const edgeData = await edgePromise;
  if (!V || token !== V.drawToken || !edgeData) return;
  const edgeT = d3.transition().duration(reduceMotion ? 0 : duration).ease(d3.easeCubicInOut);
  const enteredEdges = new Set();
  V.el.edges.selectAll('g.connection').data(edgeData, (d) => d.id).join(
    (enter) => {
      const group = enter.append('g').attr('class', 'connection').attr('opacity', 0);
      group.append('path').attr('class', 'edge-gap').attr('d', (d) => d.d);
      group.append('path').attr('class', 'edge').attr('d', (d) => d.d)
        .attr('marker-end', (d) => d.child ? 'url(#child-arrow)' : null)
        .classed('chosen', (d) => !!d.chosen)
        .classed('mixed', (d) => !!d.mixed);
      group.each((d) => {
        enteredEdges.add(d.id);
        V.edgeSignatures.set(d.id, G.edgeRenderSignature(d));
        V.edgePaths.set(d.id, d.d);
      });
      return group.call((s) => s.transition(edgeT).attr('opacity', 1));
    },
    (update) => update.each(function (d) {
      const wasExiting = this.classList.contains('exiting');
      const sig = G.edgeRenderSignature(d);
      if (!wasExiting && V.edgeSignatures.get(d.id) === sig) return;
      const prevPath = V.edgePaths.get(d.id);
      V.edgeSignatures.set(d.id, sig);
      V.edgePaths.set(d.id, d.d);
      const s = d3.select(this);
      if (wasExiting) {
        s.classed('exiting', false).transition(edgeT).style('opacity', 1).attr('opacity', 1);
      }
      if (wasExiting || prevPath !== d.d) {
        s.selectAll('path').transition(edgeT).attr('d', d.d);
      }
      s.select('.edge')
        .attr('marker-end', d.child ? 'url(#child-arrow)' : null)
        .classed('chosen', !!d.chosen)
        .classed('mixed', !!d.mixed);
    }),
    (exit) => exit.classed('exiting', true)
      .each((d) => { V.edgeSignatures.delete(d.id); V.edgePaths.delete(d.id); })
      .call((s) => s.transition(edgeT).style('opacity', 0).remove()),
  );
  colorEdges(state, visible, V.selected === selectedAtDraw ? ctx : undefined, { enteredEdges });
}

function computePersonAriaLabel(d, distanceLabel = V?.distanceLabels?.get(d.id)) {
  return G.personAriaLabel({
    name: fullName(d.data) || 'Unknown',
    years: T.lifespan(d.data),
    locked: Boolean(d.data.locked),
    distanceLabel,
    commentCount: V?.counts?.get(d.id) || 0,
  });
}

function setBadge(g, d) {
  const n = V.counts.get(d.id) || 0;
  const ariaLabel = computePersonAriaLabel(d);
  const el = g.node?.();
  if (el) el._ariaLabel = ariaLabel;
  g.attr('aria-label', ariaLabel);
  g.select('title').text(ariaLabel);
  g.select('.badge').attr('display', n ? null : 'none').select('text').text(n > 99 ? '99+' : n || '');
}

// Keeps per-person comment counts current. Comments created before the tree loaded were
// already in the server's count; anything newer is counted the first time it's seen.
function countNote(n) {
  if (!n.target_id) return;
  const live = !n.deleted_at;
  const was = V.noteLive.get(n.id) ?? n.created_at <= V.loadedAt;
  V.noteLive.set(n.id, live);
  if (live === was) return;
  V.counts.set(n.target_id, (V.counts.get(n.target_id) || 0) + (live ? 1 : -1));
  V.cardSignatures?.delete(n.target_id);
  V.el.people.selectAll('g.person:not(.exiting)').filter((d) => d.id === n.target_id).each(function (d) { setBadge(d3.select(this), d); });
}

// ---------- growing the tree from a card's dots ----------

// Drag from a dot: a line follows the pointer. Drop on a card to link that person, or anywhere
// else (or just click the dot) to create someone new there.
function portDrag(side) {
  let line, origin, from, target;
  const curve = (x, y) => `M${origin[0]},${origin[1]}C${origin[0]},${(origin[1] + y) / 2} ${x},${(origin[1] + y) / 2} ${x},${y}`;
  const sideCurve = (x, y) => `M${origin[0]},${origin[1]}C${(origin[0] + x) / 2},${origin[1]} ${(origin[0] + x) / 2},${y} ${x},${y}`;
  const path = (x, y) => (side === 'left' || side === 'right' ? sideCurve(x, y) : curve(x, y));
  return d3.drag()
    .filter((ev, d) => editor(d) && V.mode === 'live' && !ev.button)
    .container(() => V.el.view.node())
    .on('start', function (ev, d) {
      closeQuickAdd();
      from = d.id;
      const p = V.pos.get(d.id), [, px, py] = G.ports(V.cards.get(d.id)).find(([s]) => s === side);
      origin = [p.x + px, p.y + py];
      line = V.el.view.append('path').attr('class', 'drag-line').attr('d', path(...origin));
      target = null;
    })
    .on('drag', (ev) => {
      line.attr('d', path(ev.x, ev.y));
      const el = document.elementFromPoint(ev.sourceEvent.clientX, ev.sourceEvent.clientY)?.closest('g.person');
      const over = el && d3.select(el).datum().id !== from ? d3.select(el).datum().id : null;
      if (over !== target) {
        V.el.people.selectAll('g.person').classed('drop-target', (p) => p.id === over);
        target = over;
      }
    })
    .on('end', (ev) => {
      V.el.people.selectAll('g.person').classed('drop-target', false);
      const moved = Math.hypot(ev.x - origin[0], ev.y - origin[1]) > 8;
      if (target) { line.remove(); return linkPeople(from, PORT_DIR[side], target); }
      // A click (or a short drag) places the new card a step away in that direction.
      const step = { top: [0, -120], bottom: [0, 120], left: [-V.cards.get(from).width - 60, 0], right: [V.cards.get(from).width + 60, 0] }[side];
      const at = moved ? [ev.x, ev.y] : [origin[0] + step[0], origin[1] + step[1]];
      line.attr('d', path(...at));
      openQuickAdd(from, PORT_DIR[side], at, line);
    });
}

const RELATION_WORD = { parent: 'a parent', child: 'a child', partner: 'a partner' };

async function linkPeople(from, dir, to) {
  const a = nameOf(V.state.entities.get(from)), b = nameOf(V.state.entities.get(to));
  let ops;
  try { ops = T.relateOps(V.state, from, dir, to, () => crypto.randomUUID()); } catch (e) { toast(e.message, 'error'); return false; }
  if (await commit(`Linked ${b} as ${RELATION_WORD[dir]} of ${a}`, ops)) {
    toast(`${b} is now ${RELATION_WORD[dir]} of ${a}`);
    return true;
  }
  return false;
}

let quick = null; // the open quick-add card: { el, line }

function closeQuickAdd() {
  if (!quick) return;
  quick.el.remove();
  quick.line.remove();
  quick = null;
}

// A small card at the drop point asking for a name; Enter adds the person, Escape cancels.
function openQuickAdd(from, dir, [x, y], line) {
  const subject = V.state.entities.get(from).data;
  const tr = d3.zoomTransform(V.el.svg.node()), { width, height } = V.el.svg.node().getBoundingClientRect();
  // Keep the whole card inside the canvas even when the drop was near an edge.
  const clamp = (v, half, max) => Math.min(Math.max(v, half + 8), max - half - 8);
  const [px, py] = tr.apply([x, y]), sx = clamp(px, 120, width), sy = clamp(py, 80, height);
  const first = h('input', { name: 'given', placeholder: 'First name', autocomplete: 'off', 'aria-label': 'First name' });
  const last = h('input', { name: 'surname', placeholder: 'Last name', autocomplete: 'off', 'aria-label': 'Last name',
    value: dir === 'child' ? subject.surname || '' : '' });
  const form = h('form', {
    class: 'quick-add', style: `left:${sx}px;top:${sy}px`,
    onsubmit: async (ev) => {
      ev.preventDefault();
      const data = { given: first.value, surname: last.value };
      if (!T.displayName(data)) return first.focus();
      const id = crypto.randomUUID();
      let ops;
      try { ops = [{ id, kind: 'person', base_rev: 0, data }, ...T.relateOps(V.state, from, dir, id, () => crypto.randomUUID())]; } catch (e) { return toast(e.message, 'error'); }
      V.spawn = { id, x, y };
      closeQuickAdd();
      if (await commit(`Added ${T.displayName(data)} as ${RELATION_WORD[dir]} of ${T.displayName(subject)}`, ops)) select(id);
    },
    onkeydown: (ev) => { if (ev.key === 'Escape') closeQuickAdd(); },
  },
  h('p', { class: 'quick-title' }, `New ${dir} of ${T.displayName(subject) || 'this person'}`),
  h('div', { class: 'quick-names' }, first, last),
  h('div', { class: 'row' }, h('button', { class: 'btn small' }, 'Add'), h('button', { class: 'btn quiet small', type: 'button', onclick: closeQuickAdd }, 'Cancel')));
  V.el.stage.append(form);
  quick = { el: form, line };
  first.focus();
}

function fitView(layout, duration) {
  const { width, height } = V.el.svg.node().getBoundingClientRect();
  const playerSpace = V.mode === 'live' ? 0 : 150;
  const { x, y, k } = G.fitTransform(layout, width, height - playerSpace);
  const tr = d3.zoomIdentity.translate(x, y).scale(k);
  if (reduceMotion || !duration) V.el.svg.call(V.zoom.transform, tr);
  else V.el.svg.transition().duration(duration).call(V.zoom.transform, tr);
}

function renderEmpty(count) {
  if (count) { V.el.empty.hidden = true; return; }
  V.el.empty.hidden = false;
  let msg;
  if (V.mode === 'replay') msg = V.frame === 0 ? 'Before the first edit. Press play to watch the tree grow.' : 'Nobody was in the tree at this step.';
  else if (V.mode === 'generations') msg = V.years?.size ? 'Nobody with a known birth year yet. Move the slider forward.' : 'Add birth years to watch the tree grow in the timelapse.';
  else msg = editor() ? 'Start with yourself, or the oldest relative you know.' : 'Nobody has been added to this tree yet.';
  V.el.empty.replaceChildren(h('div', {}, h('p', {}, msg),
    V.mode === 'live' && editor() && h('button', { class: 'btn', onclick: () => openForm({ type: 'add', relation: 'first' }) }, 'Add the first person')));
}

function directTitle(el) {
  for (let c = el.firstChild; c; c = c.nextSibling) {
    if (c.tagName && c.tagName.toLowerCase() === 'title') return c;
  }
  return el.querySelector?.('title') || null;
}

function select(id) {
  V.selected = id;
  V.form = null;
  V.connect = null;
  V.tab = id ? 'person' : 'chat';
  const shown = shownState();
  colorPeople(shown.state, shown.visible);
  renderPanel();
}

function relationContext(state, visible) {
  const focus = T.isLive(state.entities.get(V.selected)) && (!visible || visible.has(V.selected)) ? V.selected : null;
  const distances = T.relationshipDistances(state, focus);
  const siblings = G.siblingHighlights(state, focus);
  const colors = V.colorState?.pos === V.pos ? V.colorState.colors : new Map([...V.pos].filter(([, p]) => p.width).map(([id, p]) => [id, G.fieldColor(p.x + p.width / 2, p.y + p.height / 2)]));
  V.colorState = { pos: V.pos, colors };
  return { focus, distances, siblings, colors };
}

function eachLiveChild(selection, selector, fn) {
  const parent = selection.node?.();
  if (parent && parent.children) {
    const kids = parent.children;
    for (let i = 0; i < kids.length; i++) {
      const el = kids[i];
      const d = el.__data__;
      if (d && !el.classList.contains('exiting')) fn.call(el, d);
    }
    return;
  }
  selection.selectAll(selector).each(fn);
}

function colorEdges(state, visible, ctx = relationContext(state, visible), { enteredEdges } = {}) {
  const { focus, distances, siblings, colors } = ctx;
  const focused = Boolean(focus);
  const writeAllColors = V.edgesColorPos !== V.pos;
  const toRaise = [];
  eachLiveChild(V.el.edges, '.connection:not(.exiting)', function (d) {
    const isHighlighted = d.people.includes(focus) || d.refs.some((id) => siblings.edges.has(id));
    const edgeEl = this._edgeEl || (this._edgeEl = this.querySelector('.edge'));
    if (this._highlighted !== isHighlighted) {
      this._highlighted = isHighlighted;
      this.classList.toggle('highlighted', isHighlighted);
      if (edgeEl) edgeEl.classList.toggle('highlighted', isHighlighted);
    }
    if (edgeEl) {
      const nextFilter = isHighlighted ? 'none' : G.distanceFilter(Math.max(distances.get(d.a) ?? Infinity, distances.get(d.b) ?? Infinity), focused);
      if (this._edgeFilter !== nextFilter) {
        this._edgeFilter = nextFilter;
        edgeEl.style.filter = nextFilter;
      }
      const endpoints = `${d.a}\0${d.b}`;
      if (writeAllColors || enteredEdges?.has(d.id) || this._edgeEndpoints !== endpoints) {
        this._edgeEndpoints = endpoints;
        const ca = colors.get(d.a) || [0.8, 0, 0];
        const cb = colors.get(d.b) || [0.8, 0, 0];
        edgeEl.style.setProperty('--edge-color', G.colorCss([(ca[0] + cb[0]) / 2, (ca[1] + cb[1]) / 2, (ca[2] + cb[2]) / 2]));
      }
    }
    if (isHighlighted) toRaise.push(this);
  });
  if (writeAllColors) V.edgesColorPos = V.pos;
  for (let i = 0; i < toRaise.length; i++) {
    const el = toRaise[i];
    if (el.parentNode) el.parentNode.appendChild(el);
  }
}

function colorPeople(state, visible, { enteredPeople } = {}) {
  const ctx = relationContext(state, visible);
  const { focus, distances, siblings, colors } = ctx;
  const focused = Boolean(focus);
  const from = nameOf(state.entities.get(focus));
  const writeAllColors = V.peopleColorPos !== V.pos;
  V.distanceLabels = new Map();
  eachLiveChild(V.el.people, 'g.person:not(.exiting)', function (d) {
    const distance = distances.get(d.id);
    const label = focus ? (distance == null ? `No recorded path to ${from}` : `${distance} relationship links from ${from}`) : 'Select this person to focus the tree';
    V.distanceLabels.set(d.id, label);
    const ariaLabel = computePersonAriaLabel(d, label);
    const isSelected = d.id === focus;
    const isSibling = siblings.people.has(d.id);
    if (this._selected !== isSelected) {
      this._selected = isSelected;
      this.classList.toggle('selected', isSelected);
    }
    if (this._sibling !== isSibling) {
      this._sibling = isSibling;
      this.classList.toggle('sibling', isSibling);
    }
    if (writeAllColors || enteredPeople?.has(d.id)) {
      this.style.setProperty('--relation-color', G.colorCss(colors.get(d.id)));
    }
    const distVal = distance == null ? null : String(distance);
    if (this._distance !== distVal) {
      this._distance = distVal;
      if (distVal == null) this.removeAttribute('data-distance');
      else this.setAttribute('data-distance', distVal);
    }
    if (!this._interactive) {
      this._interactive = true;
      this.setAttribute('tabindex', '0');
      this.removeAttribute('aria-hidden');
    }
    const nodeEl = this._nodeEl || (this._nodeEl = this.querySelector('.node'));
    if (nodeEl) {
      const nextFilter = isSibling ? 'none' : G.distanceFilter(distance, focused);
      if (this._nodeFilter !== nextFilter) {
        this._nodeFilter = nextFilter;
        nodeEl.style.filter = nextFilter;
      }
    }
    if (this._ariaLabel !== ariaLabel) {
      this._ariaLabel = ariaLabel;
      this.setAttribute('aria-label', ariaLabel);
      const titleEl = this._titleEl || (this._titleEl = directTitle(this));
      if (titleEl) titleEl.textContent = ariaLabel;
    }
  });
  if (writeAllColors) V.peopleColorPos = V.pos;
  colorEdges(state, visible, ctx);
  V.el.overview.disabled = !focus;
  return ctx;
}

async function toggleLock(person) {
  if (await commit(person.data.locked ? 'Unlocked node' : 'Locked node', [{
    id: person.id, kind: 'person', base_rev: person.rev, data: { ...person.data, locked: !person.data.locked },
  }])) renderPanel();
}

// ---------- modes: replay and generations ----------

async function loadLog() {
  V.logLoading ||= (async () => {
    const replayer = new T.Replayer();
    let after = 0, more = true;
    while (more) {
      const r = await api(`/tree/log?after=${after}`);
      r.changesets.forEach((cs) => replayer.push(cs));
      after = r.changesets.at(-1)?.seq ?? after;
      more = r.more;
    }
    V.replayer = replayer;
  })();
  return V.logLoading;
}

async function setMode(mode) {
  closeQuickAdd();
  V.playing = false;
  V.mode = mode;
  V.connect = null;
  V.lastGenerationYear = null;
  V.el.modes.querySelectorAll('button').forEach((b, i) => b.setAttribute('aria-pressed', String(['live', 'replay', 'generations'][i] === mode)));
  if (mode === 'replay') {
    await loadLog();
    V.frame = V.replayer.length;
  }
  if (mode === 'generations') {
    V.years = T.birthYears(V.state);
    const ys = [...V.years.values()].filter((y) => y != null);
    V.yearRange = ys.length ? [Math.min(...ys) - 1, Math.max(new Date().getFullYear(), Math.max(...ys))] : null;
    V.year = V.yearRange ? V.yearRange[1] : null;
  }
  renderPlayer({ announceCaption: mode !== 'live' });
  if (V.tab === 'person') renderPanel();
  draw({ fit: true });
}

function playerRange() {
  if (V.mode === 'replay') return [0, V.replayer.length, V.frame];
  if (V.yearRange) return [...V.yearRange, V.year];
  return [0, 0, 0];
}

const ICON_PLAY = 'M8 5l11 7-11 7z';
const ICON_PAUSE = 'M7 5h4v14H7zM13 5h4v14h-4z';
const ICON_STEP_BACK = 'M6 5h2v14H6zM18 5L9 12l9 7z';
const ICON_STEP_FORWARD = 'M16 5h2v14h-2zM6 5l9 7-9 7z';

function syncPlayButton() {
  const label = V.playing ? 'Pause' : 'Play';
  V.el.playBtn.setAttribute('aria-label', label);
  V.el.playBtn.setAttribute('title', label);
  V.el.playIconPath.setAttribute('d', V.playing ? ICON_PAUSE : ICON_PLAY);
}

function renderPlayer({ announceCaption: shouldAnnounce = false } = {}) {
  const p = V.el.player;
  if (V.mode === 'live') { p.hidden = true; return; }
  p.hidden = false;
  const [min, max, value] = playerRange();
  V.el.range.min = min;
  V.el.range.max = max;
  V.el.range.value = value;
  V.el.range.setAttribute('aria-label', V.mode === 'replay' ? 'Edit step' : 'Year');
  V.el.speed.value = String(V.speed);
  syncPlayButton();
  renderCaption({ announce: shouldAnnounce });
}

function svgIcon(d) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('width', '18'); s.setAttribute('height', '18'); s.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', d); p.setAttribute('fill', 'currentColor');
  s.append(p);
  return s;
}

const current = () => (V.mode === 'replay' ? V.frame : V.year);

function captionText() {
  if (V.mode === 'generations') {
    if (!V.yearRange) return 'Add birth years to people to play the timelapse.';
    const shown = [...V.years.values()].filter((y) => y != null && y <= V.year).length;
    const unknown = [...V.years.values()].filter((y) => y == null).length;
    const parts = [`${V.year}`, `${shown} ${shown === 1 ? 'person' : 'people'} born by then`];
    if (unknown > 0) parts.push(`${unknown} without a birth year or close relative with one aren’t shown`);
    return parts.join(', ');
  }
  const n = V.replayer.length;
  if (V.frame === 0) return `0 of ${n}, Before the first edit`;
  const cs = V.replayer.log[V.frame - 1];
  return `${V.frame} of ${n}, ${cs.user_name || 'Someone'}: ${cs.message}, ${when.format(cs.created_at)}`;
}

function announceCaption() {
  if (!V || V.mode === 'live') return;
  const text = captionText();
  if (text) announce(text, { politeness: 'polite' });
}

function renderCaption({ announce: shouldAnnounce = false } = {}) {
  const c = V.el.caption;
  if (!c) return;
  if (V.mode === 'generations') {
    if (!V.yearRange) {
      fill(c, h('span', { class: 'what' }, 'Add birth years to people to play the timelapse.'));
      if (shouldAnnounce) announceCaption();
      return;
    }
    const shown = [...V.years.values()].filter((y) => y != null && y <= V.year).length;
    const unknown = [...V.years.values()].filter((y) => y == null).length;
    fill(c, h('span', { class: 'big' }, V.year),
      h('span', { class: 'what' }, `${shown} ${shown === 1 ? 'person' : 'people'} born by then`),
      unknown > 0 && h('span', { class: 'when' }, `${unknown} without a birth year or close relative with one aren’t shown`));
    if (shouldAnnounce) announceCaption();
    return;
  }
  const n = V.replayer.length;
  if (V.frame === 0) {
    fill(c, h('span', { class: 'big' }, `0 of ${n}`), h('span', { class: 'what' }, 'Before the first edit'));
    if (shouldAnnounce) announceCaption();
    return;
  }
  const cs = V.replayer.log[V.frame - 1];
  fill(c,
    h('span', { class: 'big' }, `${V.frame} of ${n}`),
    h('span', { class: 'what' }, h('strong', {}, cs.user_name || 'Someone'), ': ', cs.message),
    h('time', { class: 'when', datetime: new Date(cs.created_at).toISOString() }, when.format(cs.created_at)),
    editor() && V.frame < n && h('span', { class: 'restore' }, h('button', { class: 'btn small', onclick: restoreToFrame }, 'Restore tree to this step')));
  if (shouldAnnounce) announceCaption();
}

function touched(cs, state) {
  const ids = new Set();
  for (const op of cs.ops) {
    if (op.kind === 'person') ids.add(op.entity_id);
    else for (const k of ['parent', 'child', 'a', 'b']) if (op.data?.[k] && state.entities.has(op.data[k])) ids.add(op.data[k]);
  }
  return ids;
}

async function seek(value, duration = 600, { announce: shouldAnnounce = false } = {}) {
  const [min, max] = playerRange();
  const v = Math.max(min, Math.min(max, value));
  let highlight = new Set();
  let state;
  if (V.mode === 'replay') {
    state = V.replayer.at(v);
    if (v > V.frame && v - V.frame === 1) highlight = touched(V.replayer.log[v - 1], state);
    V.frame = v;
  } else {
    if (v === V.year) return;
    const prev = V.year;
    V.year = v;
    if (v > prev) for (const [id, y] of V.years) if (y != null && y > prev && y <= v) highlight.add(id);
  }
  if (V.el.range) V.el.range.value = v;
  renderCaption({ announce: shouldAnnounce });
  await draw({ highlight, duration, state });
}

async function togglePlay() {
  if (V.playing) { V.playing = false; renderPlayer({ announceCaption: true }); return; }
  const [min, max] = playerRange();
  if (current() >= max) await seek(min, 300);
  V.playing = true;
  renderPlayer();
  const cur = V;
  while (cur === V && V.playing && current() < playerRange()[1]) {
    const ms = (V.mode === 'replay' ? STEP_MS : YEAR_MS) / V.speed;
    // Pace by the clock, not the animation, so reduced motion still steps at the chosen speed.
    await Promise.all([seek(current() + 1, ms * 0.8), sleep(ms)]);
  }
  if (cur === V && V.playing) { V.playing = false; renderPlayer({ announceCaption: true }); }
}

const currentStateWithHistory = () => (V.replayer ? T.mergeState(V.replayer.at(V.replayer.length), V.state) : V.state);

async function restoreToFrame() {
  const target = V.replayer.at(V.frame);
  const ops = T.revertOps(currentStateWithHistory(), target);
  if (!ops.length) return toast('The tree already looks like this step');
  if (!(await ask(`Restore the tree to step ${V.frame}?`, 'The tree will look the way it did at this step. This is saved as a new edit, so you can undo it later.', 'Restore tree'))) return;
  if (await commit(`Restored tree to step ${V.frame}`, ops)) setMode('live');
}

// ---------- writes and live updates ----------

async function commit(message, ops) {
  try {
    const { changeset } = await api(`/tree/changesets`, { method: 'POST', body: { message, ops } });
    // The log gets it from the next poll, in order; current state can take it now.
    V.state = T.apply(V.state, changeset);
    poll();
    if (V.mode === 'live') await draw({ highlight: touched(changeset, V.state) });
    return changeset;
  } catch (e) {
    toast(e.message, 'error');
    if (e.conflict) poll();
    return null;
  }
}

async function poll() {
  if (!V || V.polling) return;
  const cur = V;
  cur.polling = true;
  try {
    let more = true;
    while (more && cur === V) {
      const r = await api(`/tree/changes?since=${cur.cursor}&comment_since=${cur.commentCursor}`);
      if (cur !== V) return;
      ingest(r.changesets, r.comments);
      cur.cursor = r.next;
      cur.commentCursor = r.next_comment ?? r.next;
      more = r.more;
    }
  } catch (e) {
    if (e.status === 401) location.assign('/');
    if (e.status === 404 && cur === V) toast('The tree could not be loaded', 'error');
  } finally {
    cur.polling = false;
  }
}

function ingest(changesets, notes) {
  if (changesets.length) {
    const selectedBefore = V.selected ? V.state.entities.get(V.selected) : null;
    const wasSelectedLive = T.isLive(selectedBefore);
    const lit = new Set();
    let changed = false;
    for (const cs of changesets) {
      const before = V.state;
      V.state = T.apply(V.state, cs);
      if (V.state !== before) {
        changed = true;
        touched(cs, V.state).forEach((id) => lit.add(id));
      }
      V.replayer?.push(cs);
    }
    if (changed && V.mode === 'live') draw({ highlight: lit });
    if (V.mode === 'replay') { V.el.range.max = V.replayer.length; renderCaption(); }
    const selectedRemoved = Boolean(V.selected && !T.isLive(V.state.entities.get(V.selected)));
    if (selectedRemoved) {
      V.selected = null;
      V.connect = null;
      V.tab = 'chat';
      if (V.form && V.form.relation !== 'first') V.form = null;
    }
    if (!V.form && !V.connect) {
      syncTabs();
      if (selectedRemoved) {
        renderPanel();
        if (wasSelectedLive) {
          V.el.tabButtons.chat.focus();
          toast(`${nameOf(selectedBefore)} was removed from the tree.`);
        }
      } else if (V.tab === 'person') {
        renderPersonDetails();
        const p = V.state.entities.get(V.selected);
        if (T.isLive(p)) V.el.threadHeading.textContent = `Comments about ${T.displayName(p.data) || 'this person'}`;
      } else if (V.tab === 'history') {
        renderHistory();
      }
    }
  }
  let activeThreadUpdated = false;
  for (const n of notes) {
    countNote(n);
    const key = n.target_id || '';
    const list = V.comments.get(key);
    if (!list) continue;
    const i = list.findIndex((x) => x.id === n.id);
    if (i >= 0) list[i] = n; else list.push(n);
    if (threadKey() === key && !V.form && !V.connect) activeThreadUpdated = true;
  }
  if (activeThreadUpdated) renderThreadForCurrentTab();
}

// ---------- side panel ----------

const threadKey = () => (V.tab === 'person' ? V.selected : V.tab === 'chat' ? '' : null);

function syncTabs() {
  const selectedEntity = V.selected ? V.state.entities.get(V.selected) : null;
  const personBtn = V.el.tabButtons.person;
  personBtn.hidden = !V.selected;
  if (V.selected) {
    const label = selectedEntity?.data.given || nameOf(selectedEntity);
    personBtn.textContent = clip(label, 18);
  }
  // The first-person form belongs to no tab.
  const active = V.form?.relation === 'first' ? null : V.tab;
  const visible = Object.entries(V.el.tabButtons).filter(([, btn]) => !btn.hidden);
  const selectedKey = visible.some(([key]) => key === active) ? active : null;
  if (selectedKey) V.el.body.setAttribute('aria-labelledby', tabId(selectedKey));
  else V.el.body.removeAttribute('aria-labelledby');
  for (const [key, btn] of Object.entries(V.el.tabButtons)) {
    const selected = key === selectedKey;
    const reachable = selectedKey ? selected : visible[0]?.[0] === key;
    btn.setAttribute('aria-selected', String(selected));
    btn.setAttribute('tabindex', reachable ? '0' : '-1');
  }
}

function renderPanel() {
  syncTabs();
  if (V.form) {
    V.el.personDetails.hidden = true;
    V.el.chatIntro.hidden = true;
    V.el.threadSection.hidden = true;
    V.el.personFooter.hidden = true;
    V.el.historyPanel.hidden = true;
    V.el.formPanel.hidden = false;
    if (V.renderedForm !== V.form) {
      V.renderedForm = V.form;
      fill(V.el.formPanel, formView());
    }
    return;
  }
  V.renderedForm = null;
  V.el.formPanel.hidden = true;
  V.el.formPanel.replaceChildren();

  if (V.tab === 'person') {
    V.el.chatIntro.hidden = true;
    V.el.historyPanel.hidden = true;
    V.el.personDetails.hidden = false;
    const p = renderPersonDetails();
    if (p) {
      V.el.threadSection.hidden = false;
      renderThread(p.id, `Comments about ${T.displayName(p.data) || 'this person'}`, 'Share a memory or ask a question');
    } else {
      V.el.threadSection.hidden = true;
      V.el.personFooter.hidden = true;
    }
    return;
  }

  if (V.tab === 'chat') {
    V.el.personDetails.hidden = true;
    V.el.personFooter.hidden = true;
    V.el.historyPanel.hidden = true;
    V.el.chatIntro.hidden = false;
    V.el.threadSection.hidden = false;
    renderThread(null, 'Chat', 'Write a public message', 'h2');
    return;
  }

  V.el.personDetails.hidden = true;
  V.el.chatIntro.hidden = true;
  V.el.threadSection.hidden = true;
  V.el.personFooter.hidden = true;
  V.el.historyPanel.hidden = false;
  renderHistory();
}

function renderPersonDetails() {
  const p = V.state.entities.get(V.selected);
  if (!T.isLive(p)) {
    fill(V.el.personDetails, h('p', {}, 'This person was removed from the tree.'));
    V.el.personFooter.hidden = true;
    V.el.personFooter.replaceChildren();
    return null;
  }
  const d = p.data;
  const { parents, children, partners } = T.relatives(V.state);
  const kinRow = (r, label) => h('li', {}, h('button', { class: 'link', onclick: () => select(r.id) }, nameOf(V.state.entities.get(r.id))), ' ', h('span', { class: 'rel' }, label));
  const kin = [
    ...(parents.get(p.id) || []).map((r) => kinRow(r, r.type === 'birth' ? 'parent' : `${r.type} parent`)),
    ...(partners.get(p.id) || []).map((r) => kinRow(r, r.type === 'married' ? 'spouse' : 'partner')),
    ...(children.get(p.id) || []).map((r) => kinRow(r, r.type === 'birth' ? 'child' : `${r.type} child`)),
  ];
  const fact = (label, date, place) => (date || place) && h('p', {}, `${label} ${[formatDate(date), place && `in ${place}`].filter(Boolean).join(' ')}`);
  const keepConnectFocus = document.activeElement?.classList?.contains('connect-toggle');
  const canConnect = editor(p) && V.mode === 'live';
  const focusConnectToggle = () => V.el.body.querySelector('.connect-toggle')?.focus();
  const toggleConnect = () => {
    if (V.connect) {
      V.connect = null;
      renderPanel();
      focusConnectToggle();
    } else {
      V.connect = { dir: 'parent', target: '' };
      renderPanel();
      queueMicrotask(() => V.el.body.querySelector('#connect-relationship')?.focus());
    }
  };
  let connectCard = false;
  if (canConnect && V.connect) {
    const candidates = [...V.state.entities.values()]
      .filter((other) => T.isLive(other) && other.kind === 'person' && other.id !== p.id && editor(other))
      .sort((a, b) => (fullName(a.data) || 'Unknown').localeCompare(fullName(b.data) || 'Unknown'));
    if (candidates.length && !candidates.some((c) => c.id === V.connect.target)) {
      V.connect.target = candidates[0].id;
    } else if (!candidates.length) {
      V.connect.target = '';
    }
    const relSelect = h('select', {
      id: 'connect-relationship', name: 'dir',
      onchange: (ev) => { if (V.connect) V.connect.dir = ev.target.value; },
    },
      [['parent', 'Parent'], ['partner', 'Partner'], ['child', 'Child']].map(([v, label]) =>
        h('option', { value: v, selected: V.connect.dir === v }, label)));
    const personSelect = h('select', {
      id: 'connect-person', name: 'target', disabled: !candidates.length,
      onchange: (ev) => { if (V.connect) V.connect.target = ev.target.value; },
    },
      candidates.length
        ? candidates.map((other) => h('option', { value: other.id, selected: V.connect.target === other.id }, fullName(other.data) || 'Unknown'))
        : h('option', { value: '' }, 'No editable people available'));
    const submitBtn = h('button', { type: 'submit', class: 'btn connect-submit', disabled: !candidates.length }, 'Link person');
    connectCard = h('form', {
      id: 'connect-existing-form', class: 'connect-card',
      onkeydown: (ev) => {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          V.connect = null;
          renderPanel();
          focusConnectToggle();
        }
      },
      onsubmit: async (ev) => {
        ev.preventDefault();
        const dir = relSelect.value, target = personSelect.value;
        if (!target) { personSelect.focus(); return; }
        submitBtn.disabled = true;
        const ok = await linkPeople(p.id, dir, target);
        if (ok) {
          V.connect = null;
          renderPanel();
          focusConnectToggle();
        } else {
          submitBtn.disabled = !candidates.length;
        }
      },
    },
      h('h3', { class: 'connect-title' }, 'Connect existing person'),
      h('div', { class: 'grid2' },
        h('label', { class: 'field', for: 'connect-relationship' }, 'Relationship', relSelect),
        h('label', { class: 'field', for: 'connect-person' }, 'Person', personSelect)),
      !candidates.length && h('p', { class: 'hint' }, 'No other unlocked or editable people are available to connect.'),
      h('div', { class: 'row' },
        submitBtn,
        h('button', {
          type: 'button', class: 'btn quiet',
          onclick: () => { V.connect = null; renderPanel(); focusConnectToggle(); },
        }, 'Cancel')));
  }
  fill(V.el.personDetails,
    h('div', { class: 'person-head' },
      d.photo && h('img', { class: 'portrait', src: `/api/tree/media/${d.photo}`, alt: `Photo of ${nameOf(p)}` }),
      h('h2', {}, fullName(d) || 'Unknown'),
      h('div', { class: 'facts' }, fact('Born', d.birth, d.birth_place), fact('Died', d.death)),
      d.notes && h('p', { class: 'notes' }, d.notes)),
    canConnect && h('div', { class: 'actions' },
      h('button', { type: 'button', class: 'btn small', onclick: () => openForm({ type: 'edit' }) }, 'Edit details'),
      h('button', { type: 'button', class: 'btn quiet small', onclick: () => openForm({ type: 'add', relation: 'parent' }) }, 'Add parent'),
      h('button', { type: 'button', class: 'btn quiet small', onclick: () => openForm({ type: 'add', relation: 'partner' }) }, 'Add partner'),
      h('button', { type: 'button', class: 'btn quiet small', onclick: () => openForm({ type: 'add', relation: 'child' }) }, 'Add child'),
      h('button', {
        type: 'button',
        class: `btn quiet connect-toggle${V.connect ? ' active' : ''}`,
        'aria-expanded': String(Boolean(V.connect)),
        'aria-controls': 'connect-existing-form',
        onclick: toggleConnect,
      }, 'Connect existing person')),
    connectCard,
    editor(p) && h('p', { class: 'hint' }, 'Tip: use Connect existing person above, or drag from a card’s dots onto another card to link two people.'),
    h('p', { class: 'hint' }, d.locked ? 'Locked. Only the node creator can edit this person and their relationships.' : 'Open to edits by any registered user.'),
    me?.user.id === p.created_by && V.mode === 'live' && h('button', { class: 'btn quiet small', onclick: () => toggleLock(p) }, d.locked ? 'Unlock node' : 'Lock node'),
    kin.length > 0 && h('section', { class: 'section' }, h('h3', {}, 'Family'), h('ul', { class: 'kin' }, kin)));
  const canRemove = Boolean(editor(p) && V.mode === 'live');
  V.el.personFooter.hidden = !canRemove;
  if (canRemove) {
    fill(V.el.personFooter, h('button', { class: 'btn danger small', onclick: () => removePerson(p) }, 'Remove from tree'));
  } else {
    V.el.personFooter.replaceChildren();
  }
  if (keepConnectFocus) focusConnectToggle();
  return p;
}

async function removePerson(p) {
  if (!(await ask(`Remove ${nameOf(p)}?`, `${nameOf(p)} and their relationships will be removed from the tree. You can undo this from History.`, 'Remove from tree', { danger: true }))) return;
  if (await commit(`Removed ${nameOf(p)}`, T.deleteOps(V.state, p.id))) select(null);
}

function renderThreadForCurrentTab() {
  if (V.form) return;
  if (V.tab === 'person') {
    const p = V.state.entities.get(V.selected);
    if (T.isLive(p)) renderThread(p.id, `Comments about ${T.displayName(p.data) || 'this person'}`, 'Share a memory or ask a question', 'h3');
  } else if (V.tab === 'chat') {
    renderThread(null, 'Chat', 'Write a public message', 'h2');
  }
}

function loadComments(targetId) {
  const cur = V;
  return loadThreadComments({
    comments: cur.comments,
    pending: cur.commentsLoading,
    targetId,
    api,
    onLoaded: (key) => { if (cur === V && cur.el && threadKey() === key && !cur.form) renderThreadForCurrentTab(); },
    onError: (e) => { if (cur === V) toast(e.message, 'error'); },
  });
}

function renderThread(targetId, title, placeholder, heading = 'h3') {
  const key = targetId || '';
  if (V.el.threadHeading.tagName.toLowerCase() !== heading) {
    const nextHeading = h(heading, {}, title);
    V.el.threadHeading.replaceWith(nextHeading);
    V.el.threadHeading = nextHeading;
  } else {
    V.el.threadHeading.textContent = title;
  }
  const list = V.comments.get(key);
  if (!list) {
    V.renderedThreadListKey = null;
    V.renderedComposerKey = null;
    fill(V.el.threadList, h('p', { class: 'hint' }, 'Loading comments…'));
    V.el.threadComposer.hidden = true;
    V.el.threadComposer.replaceChildren();
    loadComments(targetId);
    return;
  }
  renderThreadList(targetId, list);
  V.el.threadComposer.hidden = false;
  if (V.renderedComposerKey !== key) {
    V.renderedComposerKey = key;
    fill(V.el.threadComposer,
      me ? composer(targetId, null, placeholder) : h('p', { class: 'hint' }, h('a', { href: '/signin' }, 'Sign in to comment')));
  }
}

function renderThreadList(targetId, list) {
  const key = targetId || '';
  if (V.renderedThreadListKey !== key) {
    V.renderedThreadListKey = key;
    V.el.threadList.replaceChildren();
  }
  const { top, repliesByParent } = G.groupThreadComments(list);
  if (!top.length) {
    fill(V.el.threadList, h('p', { class: 'hint' }, 'No comments yet.'));
    return;
  }
  let ul = V.el.threadList.firstElementChild;
  if (!ul || !ul.matches('ul.thread')) {
    ul = h('ul', { class: 'thread' });
    fill(V.el.threadList, ul);
  }
  const topIds = new Set(top.map((n) => n.id));
  const existingTop = new Map();
  for (const li of [...ul.children]) {
    if (!topIds.has(li.dataset.noteId)) li.remove();
    else existingTop.set(li.dataset.noteId, li);
  }
  for (const n of top) {
    let li = existingTop.get(n.id);
    if (li) {
      updateNoteView(li._noteWrap, n);
    } else {
      const wrap = noteView(n, targetId);
      const repliesUl = h('ul', { class: 'replies', hidden: true });
      li = h('li', { 'data-note-id': n.id }, wrap, repliesUl);
      li._noteWrap = wrap;
      li._repliesUl = repliesUl;
      ul.append(li);
    }
    const replies = repliesByParent.get(n.id) || [];
    const repliesUl = li._repliesUl;
    repliesUl.hidden = replies.length === 0;
    const replyIds = new Set(replies.map((r) => r.id));
    const existingReplies = new Map();
    for (const rLi of [...repliesUl.children]) {
      if (!replyIds.has(rLi.dataset.noteId)) rLi.remove();
      else existingReplies.set(rLi.dataset.noteId, rLi);
    }
    for (const r of replies) {
      const rLi = existingReplies.get(r.id);
      if (rLi) {
        updateNoteView(rLi._noteWrap, r);
      } else {
        const wrap = noteView(r, targetId);
        const newReply = h('li', { 'data-note-id': r.id }, wrap);
        newReply._noteWrap = wrap;
        repliesUl.append(newReply);
      }
    }
  }
}

function renderNoteContent(wrap, n, targetId) {
  const mine = n.user_id === me?.user.id;
  const author = h('strong', {}, n.user_name || 'Someone');
  const timeEl = h('time', { datetime: new Date(n.created_at).toISOString(), title: when.format(n.created_at) }, ago(n.created_at));
  const edited = h('span', { class: 'edited', hidden: !n.edited_at }, '(edited)');
  const body = h('p', { class: 'note-body' }, n.body);
  const tools = h('div', { class: 'note-tools' },
    me && !n.parent_id && h('button', {
      class: 'link', onclick: () => {
        const open = wrap.querySelector('.composer');
        if (open) return open.querySelector('textarea').focus();
        const reply = composer(targetId, n.id, `Reply to ${n.user_name}`, () => reply.remove());
        tools.after(reply);
      },
    }, 'Reply'),
    mine && h('button', { class: 'link', onclick: () => editNote(wrap, n, targetId) }, 'Edit'),
    mine && h('button', { class: 'link', onclick: () => deleteNote(n) }, 'Delete'));
  wrap._author = author;
  wrap._time = timeEl;
  wrap._edited = edited;
  wrap._body = body;
  wrap.replaceChildren(h('div', { class: 'note-head' }, author, timeEl, edited), body, tools);
}

function noteView(n, targetId) {
  const wrap = h('div', {});
  renderNoteContent(wrap, n, targetId);
  return wrap;
}

function updateNoteView(wrap, n) {
  if (!wrap || wrap.dataset.editing === 'true') return;
  wrap._author.textContent = n.user_name || 'Someone';
  wrap._time.setAttribute('datetime', new Date(n.created_at).toISOString());
  wrap._time.setAttribute('title', when.format(n.created_at));
  wrap._time.textContent = ago(n.created_at);
  wrap._edited.hidden = !n.edited_at;
  wrap._body.textContent = n.body;
}

// onCancel makes it a dismissible reply box, focused on open.
function composer(targetId, parentId, placeholder, onCancel) {
  const text = h('textarea', { placeholder, maxlength: 4000, 'aria-label': placeholder, rows: 3 });
  const form = h('form', {
    class: 'composer', onsubmit: async (ev) => {
      ev.preventDefault();
      if (!text.value.trim()) return;
      try {
        const { comment } = await api(`/tree/comments`, { method: 'POST', body: { target: targetId, parent: parentId, body: text.value } });
        const list = V.comments.get(targetId || '');
        if (list && !list.some((x) => x.id === comment.id)) list.push(comment);
        countNote(comment);
        if (onCancel) onCancel();
        else text.value = '';
        renderThreadForCurrentTab();
      } catch (e) { toast(e.message, 'error'); }
    },
  }, text, h('div', { class: 'row' }, h('button', { class: 'btn small' }, parentId ? 'Post reply' : 'Post comment'),
    onCancel && h('button', { class: 'btn quiet small', type: 'button', onclick: onCancel }, 'Cancel')));
  if (onCancel) queueMicrotask(() => text.focus());
  return form;
}

function editNote(wrap, n, targetId) {
  wrap.dataset.editing = 'true';
  const text = h('textarea', { maxlength: 4000, 'aria-label': 'Edit comment', value: n.body });
  const finish = () => {
    delete wrap.dataset.editing;
    renderNoteContent(wrap, n, targetId);
  };
  wrap.replaceChildren(h('form', {
    class: 'composer', onsubmit: async (ev) => {
      ev.preventDefault();
      try {
        await api(`/tree/comments/${n.id}`, { method: 'PATCH', body: { body: text.value } });
        Object.assign(n, { body: text.value.trim(), edited_at: Date.now() });
        finish();
      } catch (e) { toast(e.message, 'error'); }
    },
  }, text, h('div', { class: 'row' }, h('button', { class: 'btn small' }, 'Save comment'), h('button', { class: 'btn quiet small', type: 'button', onclick: finish }, 'Cancel'))));
  text.focus();
}

async function deleteNote(n) {
  if (!(await ask('Delete this comment?', 'Nobody will be able to read it any more.', 'Delete comment', { danger: true }))) return;
  try {
    await api(`/tree/comments/${n.id}`, { method: 'DELETE' });
    n.deleted_at = Date.now();
    countNote(n);
    renderThreadForCurrentTab();
  } catch (e) { toast(e.message, 'error'); }
}

function renderHistory() {
  if (!V.replayer) {
    fill(V.el.historyPanel, h('section', { class: 'section' }, h('h2', {}, 'History'), h('p', { class: 'hint' }, 'Loading history…')));
    loadLog().then(() => V?.tab === 'history' && !V.form && renderHistory(), (e) => toast(e.message, 'error'));
    return;
  }
  const log = V.replayer.log;
  if (!log.length) {
    fill(V.el.historyPanel, h('section', { class: 'section' }, h('h2', {}, 'History'), h('p', { class: 'hint' }, 'No edits yet. Every change anyone makes shows up here.')));
    return;
  }
  const items = [];
  for (let i = log.length; i >= 1 && items.length < 300; i--) {
    const cs = log[i - 1];
    items.push(h('li', {},
      h('p', {}, cs.message),
      h('p', { class: 'meta' }, `${cs.user_name || 'Someone'}, ${when.format(cs.created_at)}`),
      h('div', { class: 'row' },
        h('button', { class: 'link', onclick: async () => { await setMode('replay'); seek(i, 300, { announce: true }); } }, 'Show in Edits'),
        editor() && h('button', { class: 'link', onclick: () => undo(i) }, 'Undo'))));
  }
  fill(V.el.historyPanel, h('section', { class: 'section' }, h('h2', {}, 'History'), h('p', { class: 'hint' }, `${log.length} edits. Undo adds a new edit, so nothing is ever lost.`), h('ul', { class: 'history' }, items)));
}

async function undo(step) {
  const cs = V.replayer.log[step - 1];
  const ops = T.revertOps(currentStateWithHistory(), V.replayer.at(step - 1), new Set(cs.ops.map((o) => o.entity_id)));
  if (!ops.length) return toast('That edit is already undone');
  if (await commit(`Undid “${cs.message}”`, ops)) toast('Undone');
}

function openForm(form) {
  V.form = form;
  V.connect = null;
  if (form.relation === 'first') V.tab = 'chat';
  renderPanel();
}

async function resizeImage(file) {
  if (!file.type.startsWith('image/') || file.type === 'image/gif') return file;
  const img = await createImageBitmap(file);
  const k = Math.min(1, 1200 / Math.max(img.width, img.height));
  const c = h('canvas', { width: Math.round(img.width * k), height: Math.round(img.height * k) });
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return new Promise((r) => c.toBlob(r, 'image/jpeg', 0.86));
}

// Text date field (mm/dd/yyyy, mm/yyyy or yyyy) with a calendar button for exact dates.
function dateField(name, label, value) {
  const inputId = `field-${name}`;
  const hintId = `${inputId}-hint`;
  const defaultHint = 'Just the year is fine if that’s all you know.';
  const text = h('input', { id: inputId, name, value: usDate(value), placeholder: 'mm/dd/yyyy', inputmode: 'numeric', autocomplete: 'off', 'aria-describedby': hintId });
  const hint = h('span', { id: hintId, class: 'hint', 'aria-live': 'polite' }, defaultHint);
  const validate = () => {
    const ok = parseDate(text.value) !== null;
    text.setAttribute('aria-invalid', String(!ok));
    hint.textContent = ok ? defaultHint : 'Use mm/dd/yyyy, mm/yyyy or just the year.';
    hint.classList.toggle('error', !ok);
    return ok;
  };
  text._validateDate = validate;
  text.addEventListener('blur', validate);
  text.addEventListener('input', () => {
    if (text.getAttribute('aria-invalid') === 'true' && parseDate(text.value) !== null) validate();
  });
  const picker = h('input', { type: 'date', class: 'picker', tabindex: -1, 'aria-hidden': 'true',
    onchange: () => { text.value = usDate(picker.value); text.dispatchEvent(new Event('input')); } });
  const open = () => {
    const iso = parseDate(text.value);
    picker.value = iso && iso.length === 10 ? iso : '';
    picker.showPicker?.();
  };
  return h('fieldset', { class: 'field' },
    h('legend', {}, h('label', { for: inputId }, label)),
    h('div', { class: 'with-button' }, text, picker,
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': `Pick ${label.toLowerCase()} date from a calendar`, onclick: open }, svgIcon(CALENDAR))),
    hint);
}
const CALENDAR = 'M7 2v2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2V2h-2v2H9V2H7zm-2 8h14v10H5V10z';

// Free-text place with Town, State, Country suggestions as you type.
function placeField(name, label, value) {
  const inputId = `field-${name}`;
  const labelId = `${inputId}-label`;
  const listId = `${name}-options`;
  const labelEl = h('label', { id: labelId, for: inputId }, label);
  const input = h('input', { id: inputId, name, value: value || '', autocomplete: 'off', placeholder: 'Town, state, country',
    role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': 'false', 'aria-controls': listId });
  const list = h('ul', { class: 'suggest', id: listId, role: 'listbox', 'aria-labelledby': labelId, hidden: true });
  let items = [], active = -1, timer, seq = 0;
  const show = (places) => {
    items = places;
    active = -1;
    list.replaceChildren(...places.map((p, i) => h('li', { role: 'option', id: `${listId}-${i}`,
      onmousedown: (ev) => { ev.preventDefault(); choose(i); } }, p)));
    list.hidden = !places.length;
    input.setAttribute('aria-expanded', String(!!places.length));
  };
  const highlight = (i) => {
    active = i;
    [...list.children].forEach((li, j) => li.setAttribute('aria-selected', String(j === i)));
    if (i >= 0) input.setAttribute('aria-activedescendant', `${listId}-${i}`); else input.removeAttribute('aria-activedescendant');
  };
  const choose = (i) => { input.value = items[i]; show([]); };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim(), mine = ++seq;
    if (q.length < 2) return show([]);
    timer = setTimeout(async () => {
      try {
        const { places } = await api(`/places?q=${encodeURIComponent(q)}`);
        if (mine === seq && document.activeElement === input) show(places);
      } catch { show([]); } // suggestions are optional; typing still works
    }, 250);
  });
  input.addEventListener('keydown', (ev) => {
    if (list.hidden) return;
    if (ev.key === 'ArrowDown') { ev.preventDefault(); highlight((active + 1) % items.length); }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); highlight((active - 1 + items.length) % items.length); }
    else if (ev.key === 'Enter' && active >= 0) { ev.preventDefault(); choose(active); }
    else if (ev.key === 'Escape') { ev.preventDefault(); show([]); }
  });
  input.addEventListener('blur', () => show([]));
  return h('div', { class: 'field place' }, labelEl, input, list);
}

function formView() {
  const f = V.form;
  const subject = V.selected && V.state.entities.get(V.selected);
  // A new child usually shares a surname with the parent they're added from.
  const base = f.type === 'edit' ? subject.data : f.relation === 'child' ? { surname: subject.data.surname } : {};
  const input = (name, label, attrs = {}) => h('label', { class: 'field' }, label, h('input', { name, value: base[name] || '', ...attrs }));
  const photo = h('input', { type: 'file', name: 'photo', accept: 'image/jpeg,image/png,image/webp,image/gif' });
  const { parents, partners, children } = T.relatives(V.state);

  const who = subject && (subject.data.given || nameOf(subject));
  const choice = (name, label, options) => h('label', { class: 'field' }, label,
    h('select', { name }, options.map(([v, l]) => h('option', { value: v }, l))));
  const check = (name, value, label) => h('label', { class: 'check' }, h('input', { type: 'checkbox', name, value, checked: true }), label);
  // The relationship is the point of an "add relative" form, so it comes first.
  const relation = [];
  if (f.relation === 'child') {
    const ps = partners.get(subject.id) || [];
    if (ps.length) relation.push(choice('other', 'Other parent', [...ps.map((r) => [r.id, nameOf(V.state.entities.get(r.id))]), ['', 'Not known']]));
    relation.push(
      choice('ltype', `Relationship to ${who}`, [['birth', 'Birth child'], ['adoptive', 'Adopted child'], ['step', 'Stepchild'], ['foster', 'Foster child']]));
  } else if (f.relation === 'parent') {
    const ps = parents.get(subject.id) || [];
    relation.push(choice('ltype', `Relationship to ${who}`, [['birth', 'Birth parent'], ['adoptive', 'Adoptive parent'], ['step', 'Step-parent'], ['foster', 'Foster parent']]));
    if (ps.length === 1) relation.push(check('couple', ps[0].id, `Partner of ${nameOf(V.state.entities.get(ps[0].id))}`));
  } else if (f.relation === 'partner') {
    relation.push(choice('ptype', `Relationship to ${who}`, [['married', 'Married'], ['partner', 'Partners']]));
    // Children who so far have only this person as a parent are probably the new partner's too.
    for (const c of children.get(subject.id) || []) {
      if ((parents.get(c.id) || []).length === 1) relation.push(check('coparent', c.id, `Also ${nameOf(V.state.entities.get(c.id))}’s parent`));
    }
  }

  const title = f.type === 'edit' ? `Edit ${nameOf(subject)}` : f.relation === 'first' ? 'Add a person'
    : `Add a ${f.relation} for ${nameOf(subject)}`;
  const submitLabel = f.type === 'edit' ? 'Save changes' : 'Add to tree';
  const nameErrorId = 'person-name-error';
  const nameError = h('p', { id: nameErrorId, class: 'error', hidden: true });
  const nameFields = ['given', 'surname', 'nickname'];
  const clearNameError = () => {
    if (nameError.hidden) return;
    nameError.textContent = '';
    nameError.hidden = true;
    for (const k of nameFields) {
      form.elements[k].removeAttribute('aria-invalid');
      form.elements[k].removeAttribute('aria-describedby');
    }
  };
  const showNameError = (msg) => {
    nameError.textContent = msg;
    nameError.hidden = false;
    announce(msg, { politeness: 'assertive' });
    for (const k of nameFields) {
      form.elements[k].setAttribute('aria-invalid', 'true');
      form.elements[k].setAttribute('aria-describedby', nameErrorId);
    }
  };
  const form = h('form', { class: 'stack', onsubmit: (ev) => { ev.preventDefault(); savePerson(form, subject); } },
    h('h2', {}, title),
    relation,
    h('div', { class: 'grid2' }, input('given', 'First name', { autocomplete: 'off', oninput: clearNameError }), input('surname', 'Last name', { autocomplete: 'off', oninput: clearNameError })),
    input('nickname', 'Nickname', { autocomplete: 'off', placeholder: 'What the family called them, if different', oninput: clearNameError }),
    nameError,
    dateField('birth', 'Born', base.birth),
    placeField('birth_place', 'Birthplace', base.birth_place),
    h('details', { class: 'more', open: f.type === 'edit' }, h('summary', {}, 'More details'),
      h('div', { class: 'stack' },
        h('label', { class: 'field' }, 'Sex', h('select', { name: 'sex' },
          [['', 'Not recorded'], ['female', 'Female'], ['male', 'Male'], ['other', 'Other']].map(([v, l]) => h('option', { value: v, selected: (base.sex || '') === v }, l)))),
        dateField('death', 'Died', base.death),
        h('label', { class: 'field' }, 'Notes', h('textarea', { name: 'notes', maxlength: 4000, value: base.notes || '' })),
        h('label', { class: 'field' }, base.photo ? 'Replace photo' : 'Photo', photo))),
    h('div', { class: 'row' }, h('button', { class: 'btn', 'data-submit': true }, submitLabel), h('button', { class: 'btn quiet', type: 'button', onclick: () => { V.form = null; renderPanel(); } }, 'Cancel')));
  form._showNameError = showNameError;
  form._clearNameError = clearNameError;
  queueMicrotask(() => form.elements.given.focus());
  return form;
}

async function savePerson(form, subject) {
  const f = V.form, el = form.elements, button = form.querySelector('[data-submit]');
  const fields = ['given', 'nickname', 'surname', 'sex', 'birth_place', 'notes'];
  const data = { ...(f.type === 'edit' ? subject.data : {}), ...Object.fromEntries(fields.map((k) => [k, el[k].value])) };
  for (const k of ['birth', 'death']) {
    data[k] = parseDate(el[k].value);
    el[k]._validateDate?.();
    if (data[k] === null) {
      const details = el[k].closest('details');
      if (details) details.open = true;
      el[k].focus();
      return toast('Enter dates as mm/dd/yyyy, mm/yyyy or just the year', 'error');
    }
  }
  if (!T.displayName(data)) {
    form._showNameError?.('Enter at least a first name, nickname or last name.');
    el.given.focus();
    return toast('Enter at least a first name, nickname or last name', 'error');
  }
  form._clearNameError?.();
  button.disabled = true;
  try {
    const file = el.photo.files[0];
    if (file) {
      const blob = await resizeImage(file);
      const id = f.type === 'edit' ? subject.id : null;
      const { media } = await api(`/tree/media${id ? `?entity=${id}` : ''}`, { method: 'POST', raw: blob, type: blob.type });
      data.photo = media.id;
    }
  } catch (e) { button.disabled = false; return toast(e.message, 'error'); }

  const name = T.displayName(data);
  let ops, message, focus;
  if (f.type === 'edit') {
    ops = [{ id: subject.id, kind: 'person', base_rev: subject.rev, data }];
    message = `Edited ${name}`;
    focus = subject.id;
  } else {
    const id = crypto.randomUUID();
    const link = (kind, d) => ({ id: crypto.randomUUID(), kind, base_rev: 0, data: d });
    ops = [{ id, kind: 'person', base_rev: 0, data }];
    focus = id;
    const lt = el.ltype?.value;
    if (f.relation === 'first') message = `Added ${name}`;
    if (f.relation === 'child') {
      ops.push(link('parent', { parent: subject.id, child: id, type: lt }));
      if (el.other?.value) ops.push(link('parent', { parent: el.other.value, child: id, type: lt }));
      message = `Added ${name} as a child of ${nameOf(subject)}`;
    }
    if (f.relation === 'parent') {
      ops.push(link('parent', { parent: id, child: subject.id, type: lt }));
      const existing = (T.relatives(V.state).parents.get(subject.id) || [])[0];
      if (el.couple?.checked && existing) ops.push(link('partner', { a: existing.id, b: id, type: 'married' }));
      message = `Added ${name} as a parent of ${nameOf(subject)}`;
    }
    if (f.relation === 'partner') {
      ops.push(link('partner', { a: subject.id, b: id, type: el.ptype.value }));
      for (const c of form.querySelectorAll('[name=coparent]:checked')) ops.push(link('parent', { parent: id, child: c.value, type: 'birth' }));
      message = `Added ${name} as a partner of ${nameOf(subject)}`;
    }
  }
  const done = await commit(message, ops);
  button.disabled = false;
  if (done) { V.form = null; select(focus); }
}

route();
