// Shared persistent live-region announcer for polite status notices (ARIA22)
// and assertive error alerts (ARIA19). Containers remain mounted in the
// accessibility tree from initial page load so screen readers do not miss
// updates injected on the same tick as visibility changes.

const REGIONS = {
  polite: { id: 'live-status', role: 'status', live: 'polite' },
  assertive: { id: 'live-alert', role: 'alert', live: 'assertive' },
};

const stateByDoc = new WeakMap();

function defaultSchedule(fn) {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    return globalThis.requestAnimationFrame(fn);
  }
  return setTimeout(fn, 0);
}

function defaultCancel(handle) {
  if (handle == null) return;
  if (typeof globalThis.cancelAnimationFrame === 'function') {
    globalThis.cancelAnimationFrame(handle);
    return;
  }
  clearTimeout(handle);
}

function isMounted(el) {
  return Boolean(el && (el.isConnected ?? el.parentNode != null));
}

function createRegion(doc, { id, role, live }) {
  const existing = typeof doc.getElementById === 'function' ? doc.getElementById(id) : null;
  const el = existing || doc.createElement('div');
  el.id = id;
  el.className = 'sr-only';
  el.setAttribute('role', role);
  el.setAttribute('aria-live', live);
  el.setAttribute('aria-atomic', 'true');
  el.hidden = false;
  if (!isMounted(el) && doc.body) doc.body.append(el);
  return el;
}

export function ensureLiveRegions(doc = globalThis.document) {
  if (!doc || !doc.body) return null;
  let entry = stateByDoc.get(doc);
  if (!entry) {
    entry = { polite: null, assertive: null, pending: { polite: null, assertive: null } };
    stateByDoc.set(doc, entry);
  }
  if (!isMounted(entry.polite)) entry.polite = createRegion(doc, REGIONS.polite);
  if (!isMounted(entry.assertive)) entry.assertive = createRegion(doc, REGIONS.assertive);
  return entry;
}

export function announce(message, {
  politeness = 'polite',
  doc = globalThis.document,
  schedule = defaultSchedule,
  cancel = defaultCancel,
} = {}) {
  const text = String(message ?? '').trim();
  if (!text) return false;
  const entry = ensureLiveRegions(doc);
  if (!entry) return false;

  const level = politeness === 'assertive' ? 'assertive' : 'polite';
  const region = entry[level];
  if (entry.pending[level] != null) {
    cancel(entry.pending[level]);
    entry.pending[level] = null;
  }
  region.textContent = '';
  entry.pending[level] = schedule(() => {
    entry.pending[level] = null;
    region.textContent = text;
  });
  return true;
}

if (typeof document !== 'undefined') {
  if (document.body) {
    ensureLiveRegions(document);
  } else if (typeof document.addEventListener === 'function') {
    document.addEventListener('DOMContentLoaded', () => ensureLiveRegions(document), { once: true });
  }
}
