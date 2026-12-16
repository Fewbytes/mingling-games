// Builds dist/ for Workers Static Assets: public/ plus browser libraries from node_modules.
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import * as simpleIcons from 'simple-icons';
import { PACKS } from '../src/badges.js';

const VENDOR = {
  'd3-dispatch.js': 'node_modules/d3-dispatch/dist/d3-dispatch.min.js',
  'd3-quadtree.js': 'node_modules/d3-quadtree/dist/d3-quadtree.min.js',
  'd3-timer.js': 'node_modules/d3-timer/dist/d3-timer.min.js',
  'd3-force.js': 'node_modules/d3-force/dist/d3-force.min.js',
  'jsQR.js': 'node_modules/jsqr/dist/jsQR.js',
  'qrcode.js': 'node_modules/qrcode-generator/dist/qrcode.js',
};

// Badge icons sit on the dark #0a0b16 background; brand colours below 3:1 contrast get a light fill.
const BG_LUMINANCE = luminance('0a0b16');
const LIGHT_FILL = '#eef0ff';

function luminance(hex) {
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function badgeFill(hex) {
  return (luminance(hex) + 0.05) / (BG_LUMINANCE + 0.05) >= 3 ? `#${hex}` : LIGHT_FILL;
}

rmSync('dist', { recursive: true, force: true });
cpSync('public', 'dist', { recursive: true });
mkdirSync('dist/vendor', { recursive: true });
for (const [name, src] of Object.entries(VENDOR)) cpSync(src, `dist/vendor/${name}`);

const bySlug = new Map(Object.values(simpleIcons).map((icon) => [icon.slug, icon]));
const slugs = new Set(Object.values(PACKS).flatMap((p) => p.badges).filter((b) => b.icon.startsWith('si:')).map((b) => b.icon.slice(3)));
mkdirSync('dist/badges', { recursive: true });
for (const slug of slugs) {
  const icon = bySlug.get(slug);
  if (!icon) throw new Error(`simple-icons has no '${slug}'`);
  writeFileSync(`dist/badges/${slug}.svg`, icon.svg.replace('<svg ', `<svg fill="${badgeFill(icon.hex)}" `));
}
cpSync('src/badges.js', 'dist/badges.js');
console.log(`built dist/ (${slugs.size} badge icons)`);
