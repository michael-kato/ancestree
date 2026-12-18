import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const outfile = path.join(rootDir, 'public/vendor/d3-custom-7.9.0.esm.min.js');

const entrySource = `
// Preserve d3-transition side effect so selection.prototype.transition is registered.
import 'd3-transition';

export { create, select } from 'd3-selection';
export { zoom, zoomIdentity, zoomTransform } from 'd3-zoom';
export { drag } from 'd3-drag';
export { transition } from 'd3-transition';
export { easeCubicInOut } from 'd3-ease';
export {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
} from 'd3-force';
export { hierarchy } from 'd3-hierarchy';
`;

await build({
  stdin: {
    contents: entrySource,
    resolveDir: rootDir,
    sourcefile: 'd3-custom-entry.js',
    loader: 'js',
  },
  outfile,
  bundle: true,
  format: 'esm',
  minify: true,
  treeShaking: true,
  target: ['es2022'],
  legalComments: 'none',
  banner: {
    js: '/*! d3-custom-7.9.0 (tree-shaken subset of D3 7.9.0; see ./d3-7.9.0.LICENSE.txt) */',
  },
});

console.log(`Built ${path.relative(rootDir, outfile)}`);
