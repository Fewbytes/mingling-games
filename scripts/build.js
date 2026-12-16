// Builds dist/ for Workers Static Assets: public/ plus browser libraries from node_modules.
import { cpSync, mkdirSync, rmSync } from 'node:fs';

const VENDOR = {
  'd3-dispatch.js': 'node_modules/d3-dispatch/dist/d3-dispatch.min.js',
  'd3-quadtree.js': 'node_modules/d3-quadtree/dist/d3-quadtree.min.js',
  'd3-timer.js': 'node_modules/d3-timer/dist/d3-timer.min.js',
  'd3-force.js': 'node_modules/d3-force/dist/d3-force.min.js',
  'jsQR.js': 'node_modules/jsqr/dist/jsQR.js',
  'qrcode.js': 'node_modules/qrcode-generator/dist/qrcode.js',
};

rmSync('dist', { recursive: true, force: true });
cpSync('public', 'dist', { recursive: true });
mkdirSync('dist/vendor', { recursive: true });
for (const [name, src] of Object.entries(VENDOR)) cpSync(src, `dist/vendor/${name}`);
console.log('built dist/');
