import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function hexLuminance(hex) {
  const clean = hex.replace('#', '');
  const rgb = [0, 2, 4].map((i) => {
    const srgb = parseInt(clean.slice(i, i + 2), 16) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
}

function contrastRatio(hexA, hexB) {
  const [hi, lo] = [hexLuminance(hexA), hexLuminance(hexB)].sort((a, b) => b - a);
  return (hi + 0.05) / (lo + 0.05);
}

function readToken(css, name) {
  const match = css.match(new RegExp(`${name}:\\s*([^;}\\n]+)`));
  return match ? match[1].trim() : null;
}

const treeHtml = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const mapHtml = readFileSync(new URL('../public/family-map/index.html', import.meta.url), 'utf8');

test('shared focus tokens are defined, distinct from --sun, and meet 3:1 contrast', () => {
  for (const [label, html] of [['public/index.html', treeHtml], ['public/family-map/index.html', mapHtml]]) {
    const sun = readToken(html, '--sun');
    const paper = readToken(html, '--paper');
    const focus = readToken(html, '--focus');
    const focusGap = readToken(html, '--focus-gap');
    const focusWidth = readToken(html, '--focus-width');
    const focusOffset = readToken(html, '--focus-offset');

    assert.ok(focus && focusGap && focusWidth && focusOffset, `${label} must define shared focus tokens`);
    assert.notEqual(focus.toLowerCase(), sun.toLowerCase(), `${label} --focus must differ from --sun`);
    assert.ok(contrastRatio(focus, paper) >= 3, `${label} --focus must have >= 3:1 contrast against --paper`);
    assert.ok(contrastRatio(focus, focusGap) >= 3, `${label} --focus must have >= 3:1 contrast against --focus-gap`);
  }

  assert.equal(readToken(treeHtml, '--focus'), readToken(mapHtml, '--focus'));
  assert.equal(readToken(treeHtml, '--focus-gap'), readToken(mapHtml, '--focus-gap'));
});

test('person focus rules distinguish selected focus from selection stroke and keep Forced Colors outlines', () => {
  for (const [label, html] of [['public/index.html', treeHtml], ['public/family-map/index.html', mapHtml]]) {
    assert.doesNotMatch(html, /\.person:focus\s*\{\s*outline:\s*none/i, `${label} must not suppress outline on .person:focus`);
    assert.match(html, /\.person:focus:not\(:focus-visible\)\s*\{\s*outline:\s*none/i, `${label} should suppress outline only for non-keyboard focus`);
    assert.match(html, /\.person:focus-visible\s*,\s*\.person\.selected:focus-visible\s*\{[^}]*outline:\s*var\(--focus-width\)\s+solid\s+var\(--focus\)/i, `${label} must apply outer focus outline on focused selected nodes`);
  }
});

test('zoom controls, form inputs, and active side panel tab meet focus and contrast requirements', () => {
  const zoomRule = treeHtml.match(/\.zoom-controls\s*\{([^}]+)\}/)?.[1] || '';
  assert.doesNotMatch(zoomRule, /overflow:\s*hidden/i, '.zoom-controls must not clip focus outlines');
  assert.match(treeHtml, /\.zoom-controls button:first-child\s*\{[^}]*border-radius:/i);
  assert.match(treeHtml, /\.zoom-controls button:last-child\s*\{[^}]*border-radius:/i);

  const fieldFocus = treeHtml.match(/\.field input:focus[^\{]*\{([^}]+)\}/)?.[1] || '';
  assert.doesNotMatch(fieldFocus, /outline:\s*none/i, '.field/.composer :focus must not remove outline');
  assert.match(treeHtml, /\.field input:focus-visible[^{]*\{[^}]*outline:\s*var\(--focus-width\)\s+solid\s+var\(--focus\)/i);

  const quickFocus = treeHtml.match(/\.quick-names input:focus\s*\{([^}]+)\}/)?.[1] || '';
  assert.doesNotMatch(quickFocus, /outline:\s*none/i, '.quick-names input:focus must not remove outline');
  assert.match(treeHtml, /\.quick-names input:focus-visible\s*\{[^}]*outline:\s*var\(--focus-width\)\s+solid\s+var\(--focus\)/i);

  const activeTabBorder = treeHtml.match(/\.tabs button\[aria-selected="true"\]\s*\{[^}]*border-bottom-color:\s*var\((--[a-z-]+)\)/i)?.[1];
  assert.ok(activeTabBorder, 'active tab must define border-bottom-color token');
  const activeTabHex = readToken(treeHtml, activeTabBorder);
  const paperHex = readToken(treeHtml, '--paper');
  assert.ok(contrastRatio(activeTabHex, paperHex) >= 3, `active tab underline (${activeTabHex}) must have >= 3:1 contrast against --paper (${paperHex})`);
});

function resolveToken(css, name, seen = new Set()) {
  if (seen.has(name)) return null;
  seen.add(name);
  const raw = readToken(css, name);
  if (!raw) return null;
  const varMatch = raw.match(/^var\((--[a-z0-9-]+)\)$/i);
  return varMatch ? resolveToken(css, varMatch[1], seen) : raw;
}

test('shared active-state tokens and workspace controls meet WCAG 2.2 SC 1.4.11 and 1.4.3 contrast', () => {
  assert.equal(readToken(treeHtml, '--active-surface'), 'var(--paper-2)');
  assert.equal(readToken(treeHtml, '--active-border'), 'var(--sun)');
  assert.equal(readToken(treeHtml, '--active-accent'), 'var(--sun)');
  assert.equal(readToken(treeHtml, '--active-ink'), 'var(--ink)');

  const paper = resolveToken(treeHtml, '--paper');
  const activeSurface = resolveToken(treeHtml, '--active-surface');
  const activeBorder = resolveToken(treeHtml, '--active-border');
  const activeAccent = resolveToken(treeHtml, '--active-accent');
  const activeInk = resolveToken(treeHtml, '--active-ink');
  const prussian = resolveToken(treeHtml, '--prussian');
  const print = resolveToken(treeHtml, '--print');

  assert.ok(contrastRatio(activeBorder, paper) >= 3, 'active border must have >= 3:1 contrast against --paper');
  assert.ok(contrastRatio(activeBorder, activeSurface) >= 3, 'active border must have >= 3:1 contrast against --active-surface');
  assert.ok(contrastRatio(activeAccent, paper) >= 3, 'active accent must have >= 3:1 contrast against --paper');
  assert.ok(contrastRatio(activeInk, activeSurface) >= 4.5, 'active ink must have >= 4.5:1 text contrast against --active-surface');
  assert.ok(contrastRatio(prussian, print) >= 4.5, '--prussian on --print must preserve >= 4.5:1 contrast');

  const modesBtnRule = treeHtml.match(/\.modes button\s*\{([^}]+)\}/)?.[1] || '';
  assert.match(modesBtnRule, /border:\s*1\.5px\s+solid\s+transparent/i, '.modes button must reserve transparent border to avoid layout shift');
  assert.doesNotMatch(modesBtnRule, /box-shadow:/i, '.modes button must not override focus-visible box-shadow');

  const modesActiveRule = treeHtml.match(/\.modes button\[aria-pressed="true"\]\s*\{([^}]+)\}/)?.[1] || '';
  assert.match(modesActiveRule, /background:\s*var\(--active-surface\)/i);
  assert.match(modesActiveRule, /border-color:\s*var\(--active-border\)/i);
  assert.match(modesActiveRule, /color:\s*var\(--active-ink\)/i);
  assert.doesNotMatch(modesActiveRule, /box-shadow:/i, 'active .modes button must not override focus-visible box-shadow');

  const checkInputRule = treeHtml.match(/\.check input\s*\{([^}]+)\}/)?.[1] || '';
  assert.match(checkInputRule, /accent-color:\s*var\(--active-accent\)/i);
  assert.doesNotMatch(checkInputRule, /box-shadow:/i, '.check input must not override focus-visible box-shadow');

  const suggestLiRule = treeHtml.match(/\.suggest li\s*\{([^}]+)\}/)?.[1] || '';
  assert.match(suggestLiRule, /border-left:\s*3px\s+solid\s+transparent/i, '.suggest li must reserve transparent left border to avoid layout shift');

  const suggestActiveRule = treeHtml.match(/\.suggest li:hover,\s*\.suggest li\[aria-selected="true"\]\s*\{([^}]+)\}/)?.[1] || '';
  assert.match(suggestActiveRule, /background:\s*var\(--active-surface\)/i);
  assert.match(suggestActiveRule, /border-left-color:\s*var\(--active-border\)/i);
  assert.match(suggestActiveRule, /color:\s*var\(--active-ink\)/i);
});
