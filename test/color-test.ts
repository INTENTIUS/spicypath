// FG-040: theme-driven color engine. Verifies package coloring is stable, distinct past the
// categorical slot count, theme-reactive, and that diff coloring derives from the theme
// (neutral stays light on light themes). Run: node test/color-test.ts
import { colorForPackage, colorForDelta, packageOf } from '../src/colors.js';
import { parseCpuProfileText } from '../src/parse-cpuprofile.js';
import { setTheme, getThemeName } from '../src/theme.js';
import { THEMES } from '../src/themes.js';
import { isDark } from '../src/theme.js';

let fails = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ' — ' + detail}`);
  if (!ok) fails++;
};
const isColor = (s: any) => typeof s === 'string' && /^#[0-9a-f]{6}$/.test(s);

// 20 realistic package names — more than the 12 categorical slots, so distinctness exercises
// the OKLCH degrade path.
const PKGS = [
  'runtime', 'net/http', 'encoding/json', 'sync', 'github.com/foo/bar', 'main',
  'io', 'os', 'reflect', 'strconv', 'bytes', 'sort', 'time', 'context',
  'crypto/tls', 'database/sql', 'fmt', 'bufio', 'regexp', 'compress/gzip',
];

setTheme('Catppuccin Mocha');
const colors = PKGS.map((p) => colorForPackage(p));
check('20 packages all yield valid hex colors', colors.every(isColor), JSON.stringify(colors));
const distinct = new Set(colors).size;
check('20 packages → 20 distinct colors (OKLCH degrade past 12 slots)', distinct === 20, `${distinct}/20 distinct`);

// stability: same name → same color on repeat
check('coloring is stable across calls', PKGS.every((p, i) => colorForPackage(p) === colors[i]));

// theme reactivity: switching theme changes the colors (derived, not hardcoded)
setTheme('Gruvbox Dark');
const gruv = PKGS.map((p) => colorForPackage(p));
check('switching theme recolors packages', gruv.some((c, i) => c !== colors[i]), 'gruvbox identical to mocha?');
setTheme('Gruvbox Dark');
check('still stable under the new theme', PKGS.every((p, i) => colorForPackage(p) === gruv[i]));

// diff coloring: derived from theme; regression≠improvement; near-zero neutral
setTheme('Catppuccin Mocha');
const pos = colorForDelta(1, 1), neg = colorForDelta(-1, 1), zero = colorForDelta(0.001, 1);
check('diff endpoints derive from theme + differ (regression vs improvement)', isColor(pos) && isColor(neg) && pos !== neg, `${pos} / ${neg}`);
check('near-zero delta is the neutral token', isColor(zero), zero);

// light theme: the neutral must stay light (no dark remnant on a light canvas)
const lightName = Object.keys(THEMES).find((k) => !THEMES[k].dark)!;
setTheme(lightName);
const lzero = colorForDelta(0.001, 1);
check(`light theme (${lightName}) → light neutral delta`, !isDark(lzero), lzero);

// reset to default so other importers see a sane theme
setTheme('Catppuccin Mocha');
check('packageOf sanity (used by coloring)', packageOf('runtime.kevent', '') === 'runtime', packageOf('runtime.kevent', ''));

// ── FG-064: JS package attribution from node_modules path segments ──────────
// Pinned FIRST: the pre-FG-064 conventions must be byte-identical. JVM slash-style,
// Go dot-style, and the DSO basename fallback never had JS-shaped files, so the new
// file-keyed branch must not touch them.
check('JVM slash-style unchanged', packageOf('org/mozilla/javascript/ScriptableObject:get(int)', 'ScriptableObject.java') === 'org/mozilla/javascript', packageOf('org/mozilla/javascript/ScriptableObject:get(int)', 'ScriptableObject.java'));
check('Go dot-style unchanged', packageOf('runtime.kevent', '/usr/local/go/src/runtime/proc.go') === 'runtime', packageOf('runtime.kevent', '/usr/local/go/src/runtime/proc.go'));
check('DSO basename fallback unchanged', packageOf('some_symbol_xyz', 'libcrypto.so.3') === 'libcrypto.so', packageOf('some_symbol_xyz', 'libcrypto.so.3'));

// npm packages: one hue per package, keyed on the innermost node_modules segment.
check('plain npm package', packageOf('parseChunk', '/proj/node_modules/lodash/chunk.js') === 'lodash', packageOf('parseChunk', '/proj/node_modules/lodash/chunk.js'));
check('scoped package keeps both segments', packageOf('send', '/proj/node_modules/@aws-sdk/client-s3/dist-cjs/index.js') === '@aws-sdk/client-s3', packageOf('send', '/proj/node_modules/@aws-sdk/client-s3/dist-cjs/index.js'));
check('nested node_modules resolves to the innermost owner', packageOf('f', '/proj/node_modules/a/node_modules/b/index.js') === 'b', packageOf('f', '/proj/node_modules/a/node_modules/b/index.js'));
check('file:// URL normalizes before segmentation', packageOf('f', 'file:///Users/x/proj/node_modules/react/index.js') === 'react', packageOf('f', 'file:///Users/x/proj/node_modules/react/index.js'));
check('non-JS file inside node_modules still attributes (native addon)', packageOf('f', '/proj/node_modules/esbuild/bin/esbuild.node') === 'esbuild', packageOf('f', '/proj/node_modules/esbuild/bin/esbuild.node'));

// node: internals group as one package.
check('node: internals are one package', packageOf('wrapModuleLoad', 'node:internal/modules/cjs/loader') === 'node:', packageOf('wrapModuleLoad', 'node:internal/modules/cjs/loader'));
check('node: top-level module same bucket', packageOf('traceSync', 'node:diagnostics_channel') === 'node:', packageOf('traceSync', 'node:diagnostics_channel'));

// App frames group by source root, not per-file basename.
check('app frames share their source root', packageOf('parse', '/Users/x/proj/src/parse/index.js') === 'src' && packageOf('paint', '/Users/x/proj/src/render/canvas.js') === 'src');
check('monorepo member stays distinct', packageOf('f', '/Users/x/proj/packages/core/src/build.ts') === 'packages/core', packageOf('f', '/Users/x/proj/packages/core/src/build.ts'));
check('monorepo root without src keeps the member', packageOf('f', '/Users/x/proj/packages/core/index.ts') === 'packages/core', packageOf('f', '/Users/x/proj/packages/core/index.ts'));
check('rootless script groups by parent dir', packageOf('fib', 'file:///Users/x/spike/gen/cpu_work.js') === 'gen', packageOf('fib', 'file:///Users/x/spike/gen/cpu_work.js'));
check('anonymous JS frame with a file still attributes by file', packageOf('(anonymous)', '/proj/node_modules/react/index.js') === 'react', packageOf('(anonymous)', '/proj/node_modules/react/index.js'));
check('no name and no file is still (anon)', packageOf('', '') === '(anon)');
check('gc/program frames (no file) unchanged', packageOf('(garbage collector)', '') === '(app)', packageOf('(garbage collector)', ''));

// End to end through the real parser: a .cpuprofile whose frames span two npm packages,
// node internals, and app code buckets into exactly four packages — not one per file.
{
  const cf = (id: number, functionName: string, url: string, children?: number[]) =>
    ({ id, callFrame: { functionName, url, scriptId: String(id), lineNumber: 1, columnNumber: 1 }, hitCount: 1, ...(children ? { children } : {}) });
  const prof = {
    nodes: [
      cf(1, '(root)', '', [2, 3, 4, 5, 6]),
      cf(2, 'wrapModuleLoad', 'node:internal/modules/cjs/loader'),
      cf(3, 'chunk', 'file:///proj/node_modules/lodash/chunk.js'),
      cf(4, 'baseChunk', 'file:///proj/node_modules/lodash/_baseChunk.js'),
      cf(5, 'send', 'file:///proj/node_modules/@aws-sdk/client-s3/dist-cjs/index.js'),
      cf(6, 'handler', 'file:///proj/src/handlers/orders.js'),
    ],
    samples: [2, 3, 4, 5, 6],
    timeDeltas: [10, 10, 10, 10, 10],
    startTime: 0, endTime: 50,
  };
  const p = parseCpuProfileText(JSON.stringify(prof)) as any;
  const pkgs = new Set<string>();
  for (let fn = 0; fn < p.funcTable.name.length; fn++) {
    const name = p.stringTable[p.funcTable.name[fn]] || '';
    if (name === '(root)') continue;
    const fi = p.funcTable.file[fn];
    pkgs.add(packageOf(name, fi >= 0 ? (p.stringTable[fi] || '') : ''));
  }
  check('cpuprofile end to end: 6 files → 4 packages', pkgs.size === 4, JSON.stringify([...pkgs]));
  check('cpuprofile end to end: expected buckets', pkgs.has('lodash') && pkgs.has('@aws-sdk/client-s3') && pkgs.has('node:') && pkgs.has('src'), JSON.stringify([...pkgs]));
}

console.log(fails ? `\ncolor: ${fails} check(s) failed ✗` : `\ncolor: all checks passed ✓`);
process.exit(fails ? 1 : 0);
