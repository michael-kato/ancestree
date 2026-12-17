// Shared viewport pan controls and keyboard navigation for SVG canvases.

export const PAN_STEP = 120;

export const PAN_DIRECTIONS = [
  { dir: 'up', label: 'Pan up', vector: [0, 1], path: 'M5 15l7-7 7 7' },
  { dir: 'down', label: 'Pan down', vector: [0, -1], path: 'M19 9l-7 7-7-7' },
  { dir: 'left', label: 'Pan left', vector: [1, 0], path: 'M15 19l-7-7 7-7' },
  { dir: 'right', label: 'Pan right', vector: [-1, 0], path: 'M9 5l7 7-7 7' },
];

const VECTORS = new Map(PAN_DIRECTIONS.map((d) => [d.dir, d.vector]));

export function prefersReducedMotion() {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// Returns [dx, dy] in unscaled scene units so zoom.translateBy shifts by `step` screen pixels.
export function panDelta(direction, scale = 1, step = PAN_STEP) {
  const vec = VECTORS.get(direction);
  if (!vec) throw new Error(`Unknown pan direction: ${direction}`);
  const k = scale > 0 ? scale : 1;
  return [(vec[0] * step) / k, (vec[1] * step) / k];
}

export function panViewport(svgSelection, zoomBehavior, direction, {
  step = PAN_STEP,
  duration = 180,
  reducedMotion = prefersReducedMotion(),
  getScale,
} = {}) {
  const scale = getScale ? getScale() : (svgSelection.node?.()?.__zoom?.k || 1);
  const [dx, dy] = panDelta(direction, scale, step);
  const ms = reducedMotion ? 0 : duration;
  if (ms === 0) {
    svgSelection.call(zoomBehavior.translateBy, dx, dy);
  } else {
    svgSelection.transition().duration(ms).call(zoomBehavior.translateBy, dx, dy);
  }
}

export function chevronIcon(pathData) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', pathData);
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

const ARROW_TO_DIR = {
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
};

export function bindCanvasKeyboard(svgEl, { onPan, onZoomIn, onZoomOut, onFit }) {
  if (!svgEl.hasAttribute('tabindex')) svgEl.setAttribute('tabindex', '0');
  const onKeyDown = (ev) => {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const tag = ev.target?.tagName?.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    const dir = ARROW_TO_DIR[ev.key];
    if (dir) {
      ev.preventDefault();
      onPan?.(dir);
      return;
    }
    if (ev.key === '+' || ev.key === '=') {
      ev.preventDefault();
      onZoomIn?.();
    } else if (ev.key === '-' || ev.key === '_') {
      ev.preventDefault();
      onZoomOut?.();
    } else if (ev.key === '0') {
      ev.preventDefault();
      onFit?.();
    }
  };
  svgEl.addEventListener('keydown', onKeyDown);
  return () => svgEl.removeEventListener('keydown', onKeyDown);
}
