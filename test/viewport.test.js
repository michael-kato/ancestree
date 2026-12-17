import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PAN_STEP, panDelta, panViewport, bindCanvasKeyboard } from '../public/viewport.js';

test('panDelta translates opposite to camera direction and scales by zoom factor', () => {
  assert.deepEqual(panDelta('up', 1, 100), [0, 100]);
  assert.deepEqual(panDelta('down', 1, 100), [0, -100]);
  assert.deepEqual(panDelta('left', 1, 100), [100, 0]);
  assert.deepEqual(panDelta('right', 1, 100), [-100, 0]);
  assert.deepEqual(panDelta('right', 2, 100), [-50, 0]);
  assert.deepEqual(panDelta('down', 0.5, 100), [0, -200]);
  assert.throws(() => panDelta('diagonal'), /Unknown pan direction/);
});

test('panViewport calls translateBy directly when reduced motion is enabled and transitions otherwise', () => {
  const calls = [];
  const zoom = { translateBy: Symbol('translateBy') };
  const svg = {
    node: () => ({ __zoom: { k: 2 } }),
    call(fn, dx, dy) { calls.push({ mode: 'direct', fn, dx, dy }); return this; },
    transition() {
      return {
        duration(ms) {
          return {
            call(fn, dx, dy) { calls.push({ mode: 'transition', ms, fn, dx, dy }); return this; },
          };
        },
      };
    },
  };

  panViewport(svg, zoom, 'right', { reducedMotion: true, step: PAN_STEP });
  assert.deepEqual(calls[0], { mode: 'direct', fn: zoom.translateBy, dx: -PAN_STEP / 2, dy: 0 });

  panViewport(svg, zoom, 'up', { reducedMotion: false, duration: 200, step: 100, getScale: () => 0.5 });
  assert.deepEqual(calls[1], { mode: 'transition', ms: 200, fn: zoom.translateBy, dx: 0, dy: 200 });
});

test('bindCanvasKeyboard sets tabindex=0 and handles arrows, zoom, fit, and modifier guards', () => {
  const attrs = new Map();
  const listeners = new Map();
  const svgEl = {
    hasAttribute: (k) => attrs.has(k),
    setAttribute: (k, v) => attrs.set(k, v),
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
  };

  const events = [];
  bindCanvasKeyboard(svgEl, {
    onPan: (dir) => events.push(['pan', dir]),
    onZoomIn: () => events.push(['in']),
    onZoomOut: () => events.push(['out']),
    onFit: () => events.push(['fit']),
  });

  assert.equal(attrs.get('tabindex'), '0');
  const handler = listeners.get('keydown');
  assert.equal(typeof handler, 'function');

  const fire = (key, extra = {}) => {
    let prevented = false;
    handler({ key, preventDefault: () => { prevented = true; }, ...extra });
    return prevented;
  };

  assert.equal(fire('ArrowUp'), true);
  assert.equal(fire('ArrowDown'), true);
  assert.equal(fire('ArrowLeft'), true);
  assert.equal(fire('ArrowRight'), true);
  assert.equal(fire('+'), true);
  assert.equal(fire('='), true);
  assert.equal(fire('-'), true);
  assert.equal(fire('0'), true);
  assert.equal(fire('+', { ctrlKey: true }), false);
  assert.equal(fire('ArrowUp', { metaKey: true }), false);
  assert.equal(fire('a'), false);

  assert.deepEqual(events, [
    ['pan', 'up'],
    ['pan', 'down'],
    ['pan', 'left'],
    ['pan', 'right'],
    ['in'],
    ['in'],
    ['out'],
    ['fit'],
  ]);
});
