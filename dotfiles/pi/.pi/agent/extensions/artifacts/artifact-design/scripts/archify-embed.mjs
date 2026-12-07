#!/usr/bin/env node
// Extract the diagram <svg> of an archify-rendered HTML page, with only the CSS it needs, as a
// static HTML fragment: no viewer, toolbar, animation or embedded font.
//
//   node archify-embed.mjs <rendered.html> [--prefix id] [--class extra] > fragment.html
//
// Scoping: every rule is rewritten under `.ax-<prefix>` and every SVG id becomes `<prefix>-<id>`,
// so two figures (arrowhead, grid...) and the host page cannot collide. Theme variables sit on the
// wrapper class alone (specificity 0,1,0), so a host page re-themes with `.archify-embed.<class>`:
// pass `--class page` to take the artifact template's theme, which follows the page's variables.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const input = args.find((a, i) => !a.startsWith('--') && !['--prefix', '--class'].includes(args[i - 1]));
const prefixAt = args.indexOf('--prefix');
const classAt = args.indexOf('--class');
const extraClass = classAt >= 0 ? ` ${args[classAt + 1]}` : '';
const prefix = prefixAt >= 0 ? args[prefixAt + 1] : path.basename(input ?? '', '.html').replace(/[^\w-]/g, '-');

if (!input || !prefix) {
  console.error('usage: archify-embed.mjs <rendered.html> [--prefix id] [--class extra]');
  process.exit(2);
}

const html = fs.readFileSync(input, 'utf8');
const scope = `.ax-${prefix}`;

// The diagram is the first <svg viewBox> carrying data-preset; nested <svg> icons are balanced.
function extractDiagramSvg(source) {
  const start = source.search(/<svg\b[^>]*\bdata-preset=/);
  if (start < 0) throw new Error('no archify diagram <svg data-preset> found');

  const tags = /<svg\b|<\/svg>/g;
  tags.lastIndex = start;
  let depth = 0;
  for (let m = tags.exec(source); m; m = tags.exec(source)) {
    depth += m[0] === '<svg' ? 1 : -1;
    if (depth === 0) return source.slice(start, m.index + m[0].length);
  }
  throw new Error('unbalanced <svg>');
}

// Flat rule list from a stylesheet; rules nested in @media/@supports keep their at-rule prelude.
function parseCss(css) {
  css = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  const atStack = [];
  let i = 0;
  let start = 0;
  while (i < css.length) {
    if (css[i] === '}') {
      atStack.pop();
      i += 1;
      start = i;
      continue;
    }
    if (css[i] !== '{') {
      i += 1;
      continue;
    }

    const head = css.slice(start, i).trim();
    let depth = 1;
    let j = i + 1;
    let nested = false;
    for (; j < css.length && depth; j += 1) {
      if (css[j] === '{') { depth += 1; nested = true; }
      else if (css[j] === '}') depth -= 1;
    }
    if (nested && head.startsWith('@')) {
      atStack.push(head);
      i += 1;
    } else {
      rules.push({ at: atStack.join(' '), selector: head, body: css.slice(i + 1, j - 1).trim() });
      i = j;
    }
    start = i;
  }

  return rules;
}

const svgSource = extractDiagramSvg(html);
const styles = [...html.matchAll(/<style(?![^>]*archify-fonts)[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]);
const rules = parseCss(styles.join('\n'));
const usedClasses = new Set([...svgSource.matchAll(/class="([^"]*)"/g)].flatMap((m) => m[1].split(/\s+/)));

// Viewer chrome and state prefixes that wrap static rules in the light classic look.
const STATIC_WRAPPERS = [
  /^html\[data-preset="classic"\](\[data-theme="light"\])?\s+/,
  /^html\s+/,
  /^\.diagram-container\s*>?\s*/,
  /^svg\s+/,
];
// A static rule may only use svg, the classes present in this figure, node structure and rect.
const STATIC_PART = /^(svg|\*|>|rect(:not\(\.c-mask\))?|\[data-node-id\]|(\.[\w-]+)+)$/;

function staticSelector(selector) {
  let s = selector.trim();
  for (let changed = true; changed;) {
    changed = false;
    for (const wrapper of STATIC_WRAPPERS) {
      if (wrapper.test(s)) { s = s.replace(wrapper, ''); changed = true; }
    }
  }
  const parts = s.split(/\s+|(?=>)|(?<=>)/).filter(Boolean);
  const classes = [...s.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
  const isStatic = parts.every((p) => STATIC_PART.test(p)) && classes.every((c) => usedClasses.has(c));

  return isStatic ? s : null;
}

const lightVars = rules.filter((r) => !r.at && /^\[data-theme="light"\]$/.test(r.selector));
const kept = [];
for (const rule of rules) {
  // Interaction-only declarations (cursor, transitions) and the global reset stay with the viewer.
  if (rule.at || /^(cursor|transition)\b/.test(rule.body) || /^\s*transition:[^;]*;?\s*$/.test(rule.body)) continue;
  for (const selector of rule.selector.split(/,(?![^(]*\))/)) {
    const stripped = staticSelector(selector);
    if (!stripped || stripped === '*' || stripped === 'svg') continue;
    kept.push(`${scope} ${stripped === 'svg' ? '> svg' : stripped}{${rule.body.replace(/\s+/g, ' ')}}`);
  }
}

// Theme variables of the light classic preset, minus viewer-only toolbar tokens.
const vars = lightVars
  .flatMap((r) => r.body.split(';'))
  .map((d) => d.trim())
  .filter((d) => d.startsWith('--') && !d.startsWith('--toolbar'));

// archify pads its canvas for the viewer; crop the viewBox to the drawn geometry (rects, paths,
// text anchors) plus a margin, so the figure is sized to its content.
function contentBox(source) {
  const xs = [];
  const ys = [];
  // Only diagram geometry: classed rects (cards, lanes, label masks) and edge paths. Icon shapes
  // live in their own transformed coordinate space and would skew the box.
  for (const m of source.matchAll(/<rect\b(?=[^>]*\bclass=")([^>]*)>/g)) {
    const a = Object.fromEntries([...m[1].matchAll(/\s(x|y|width|height)="([-\d.]+)"/g)].map((p) => [p[1], Number(p[2])]));
    if (a.width === undefined || a.x === undefined) continue;
    xs.push(a.x, a.x + a.width);
    ys.push(a.y, a.y + a.height);
  }
  for (const m of source.matchAll(/<path\b(?=[^>]*\bdata-edge-from=)[^>]*\sd="([^"]+)"/g)) {
    const nums = m[1].match(/-?[\d.]+/g).map(Number);
    for (let i = 0; i + 1 < nums.length; i += 2) { xs.push(nums[i]); ys.push(nums[i + 1]); }
  }
  for (const m of source.matchAll(/<text\b[^>]*\sx="([-\d.]+)"[^>]*\sy="([-\d.]+)"/g)) ys.push(Number(m[2]) - 10);
  const margin = 4;
  const x0 = Math.floor(Math.min(...xs) - margin);
  const y0 = Math.floor(Math.min(...ys) - margin);

  return [x0, y0, Math.ceil(Math.max(...xs) + margin) - x0, Math.ceil(Math.max(...ys) + margin) - y0];
}

const [cropX, cropY, width, height] = contentBox(svgSource);

let svg = svgSource
  // Static figure: no trace animation, no focusable nodes, no viewer hooks.
  .replace(/\sdata-animation="[^"]*"/, ' data-animation="none"')
  .replace(/\s(tabindex|aria-pressed)="[^"]*"/g, '')
  .replace(/\srole="button"/g, '')
  .replace(/\s(data-animate|data-motion-choreography|data-reader-[\w-]+|data-node-ui)="[^"]*"/g, '')
  .replace(/\sstyle="--step:\d+"/g, '')
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/\n\s*\n/g, '\n');

const ids = new Set([...svg.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
svg = svg
  .replace(/\sid="([^"]+)"/g, (_, id) => ` id="${prefix}-${id}"`)
  .replace(/url\(#([^)]+)\)/g, (m, id) => (ids.has(id) ? `url(#${prefix}-${id})` : m))
  .replace(/href="#([^"]+)"/g, (m, id) => (ids.has(id) ? `href="#${prefix}-${id}"` : m))
  .replace(/aria-labelledby="([^"]+)"/, (_, list) => `aria-labelledby="${list.split(/\s+/).map((id) => `${prefix}-${id}`).join(' ')}"`)
  .replace(/viewBox="[^"]*"/, `viewBox="${cropX} ${cropY} ${width} ${height}"`)
  .replace(/<rect\s+width="100%" height="100%" fill="url\([^)]*\)"\s*\/>/, '')
  .replace(/^<svg\b/, `<svg width="${width}" height="${height}"`);

const css = [
  `${scope}{${vars.join(';')};--archify-scale:1}`,
  `${scope}{margin:0;line-height:0}`,
  `${scope} > svg{width:calc(${width}px * var(--archify-scale));height:auto;max-width:100%;display:block;margin:0 auto;font-family:'JetBrains Mono',ui-monospace,SFMono-Regular,Menlo,monospace;overflow:visible}`,
  ...kept,
].join('\n');

process.stdout.write(`<style>\n${css}\n</style>\n<figure class="archify-embed ax-${prefix}${extraClass}" data-archify-width="${width}" data-archify-height="${height}">\n${svg}\n</figure>\n`);
