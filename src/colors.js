// Semantic color: hue = module/package (not a random per-function hash). Colors are derived
// from the ACTIVE theme (FG-040) — the categorical hues come from the theme's terminal
// palette, so switching theme recolors every frame. Pure JS, shared by Node verifier and
// browser renderer.
import { getTokens, hexToOklch, oklchToHex, mix } from './theme.js';

const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);

export function funcName(p, func) { return p.stringTable[p.funcTable.name[func]] || ''; }
export function funcFile(p, func) { const i = p.funcTable.file[func]; return i >= 0 ? (p.stringTable[i] || '') : ''; }

// FG-064 — JS file paths that mark a frame as JavaScript, where the NAME carries no package
// information and the FILE path is the only truth. Kept separate from the name heuristics
// below so JVM slash-style and Go dot-style attribution are untouched.
const JS_EXT = /\.(?:[mc]?[jt]s|[jt]sx)$/i;
// Source-root segments that group app code coherently instead of per-file. `packages`/`apps`/
// `examples` keep the next segment too, so a monorepo's members stay distinct.
const SOURCE_ROOTS = new Set(['src', 'lib', 'app', 'test', 'tests', 'packages', 'apps', 'examples', 'tools', 'scripts', 'dist', 'build']);
const KEEP_CHILD = new Set(['packages', 'apps', 'examples']);

// Derive the npm package (or app source root) for a JS frame from its file path.
// Returns null when the path doesn't identify the frame as JS, so the caller's
// name-based conventions still decide.
function jsPackageOf(file) {
  let f = file;
  if (f.startsWith('file://')) f = f.slice('file://'.length);
  // Node internals ("node:internal/modules/cjs/loader", "node:diagnostics_channel"):
  // one package. Dozens of internal modules are noise; "the runtime" is the truth.
  if (f.startsWith('node:')) return 'node:';
  const segs = f.split('/');
  // Innermost node_modules segment wins, so a nested copy attributes to its real owner.
  const nm = segs.lastIndexOf('node_modules');
  if (nm >= 0 && segs[nm + 1]) {
    const pkg = segs[nm + 1];
    if (pkg.startsWith('@') && segs[nm + 2]) return pkg + '/' + segs[nm + 2]; // scoped: @scope/name
    return pkg;
  }
  // App code (a JS-shaped path outside node_modules): group by source root, not basename,
  // so `src/parse/*` and `src/render/*` share one hue instead of fragmenting per file.
  if (!JS_EXT.test(f)) return null;
  const dirs = segs.filter(Boolean);
  dirs.pop(); // drop the filename
  // A monorepo marker anywhere wins, so `packages/core/src/*` attributes to the member
  // rather than collapsing every member into `src`. Innermost occurrence, same as
  // node_modules, so nesting resolves to the closest owner.
  for (let i = dirs.length - 1; i >= 0; i--) {
    if (KEEP_CHILD.has(dirs[i]) && dirs[i + 1]) return dirs[i] + '/' + dirs[i + 1];
  }
  for (let i = dirs.length - 1; i >= 0; i--) {
    if (SOURCE_ROOTS.has(dirs[i])) return dirs[i];
  }
  // No recognizable source root (a rootless script, a CDN bundle): the parent directory
  // still groups better than the basename fallback would.
  return dirs.length ? dirs[dirs.length - 1] : '(app)';
}

// Derive a "module" from a frame name across the common conventions:
//   JS (FG-064), keyed on FILE:   "…/node_modules/@aws-sdk/client-s3/…" → "@aws-sdk/client-s3",
//                                 "node:internal/…" → "node:", app files → their source root
//   path/colon style (JVM/perf):  "org/mozilla/javascript/ScriptableObject:get(...)" → "org/mozilla/javascript"
//   dot style (Go/native):        "runtime.kevent" / "main.(*T).M"                     → "runtime" / "main"
//   else fall back to the file's basename, else "(app)".
export function packageOf(name, file) {
  if (!name) return '(anon)';
  if (file) {
    const js = jsPackageOf(file);
    if (js) return js;
  }
  if (name.includes('/')) {
    // strip the method/args (after ':' , '(' , or whitespace), then drop the class (last path segment)
    const cut = name.search(/[:( ]/);
    const sym = cut > 0 ? name.slice(0, cut) : name;
    const slash = sym.lastIndexOf('/');
    if (slash > 0) return sym.slice(0, slash);
  }
  const d = name.indexOf('.');
  if (d > 0) return name.slice(0, d);
  if (file) { const b = file.split('/').pop() || file; return b.replace(/\.[a-z0-9]+$/i, '') || '(app)'; }
  return '(app)';
}

function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }

// A package's color is one of the theme's ~12 categorical hues, perturbed in OKLCH by a
// deterministic, bounded amount keyed on the full hash. The perturbation keeps colors in the
// theme family while staying distinct well past 12 packages (the categorical slot count).
export function colorForPackage(pkg) {
  const { cat } = getTokens();
  const h = hash(pkg);
  const base = cat[h % cat.length];
  const { L, C, H } = hexToOklch(base);
  const dH = (((h >>> 4) % 31) - 15) * 1.6;   // ±24°, 31 steps
  const dL = (((h >>> 9) % 5) - 2) * 0.035;   // ±0.07, 5 steps
  return oklchToHex({ L: clamp(L + dL, 0.20, 0.92), C, H: (H + dH + 360) % 360 });
}
export function colorForFunc(p, func) {
  const name = funcName(p, func);
  // Heap dumps (kind:'heap') are class-dominated, and packageOf buckets by top-level package
  // (every `com.acme.*` class → "com"), which paints the retained-size icicle a single hue. Colour
  // heap frames by their full class name instead so each class is visually distinct.
  if (p.capabilities && p.capabilities.kind === 'heap') return colorForPackage(name);
  return colorForPackage(packageOf(name, funcFile(p, func)));
}

// Diff coloring, from the theme: red = more in B (regression), blue = less (improvement),
// theme-grey ≈ unchanged (stays light on light themes, so neutrals don't read as dark).
export function colorForDelta(delta, maxAbs) {
  const { deltaPos, deltaNeg, deltaZero } = getTokens();
  const t = maxAbs ? clamp(delta / maxAbs, -1, 1) : 0;
  if (Math.abs(t) < 0.03) return deltaZero;
  const m = Math.abs(t);
  return mix(deltaZero, t > 0 ? deltaPos : deltaNeg, 0.35 + 0.55 * m);
}
