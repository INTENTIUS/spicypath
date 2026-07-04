// Scale benchmark + regression gate (renderer-baseline.md §8).
// Renamed from bench.ts so the CI glob (test/*-test.ts) auto-picks it up.
//
// Two assertions:
//   1. drawnBoxes < BOX_HARD_LIMIT at every N (deterministic — seeded RNG, same count always).
//      This is the primary correctness gate: sub-pixel pruning must keep the rendered set
//      bounded regardless of N. It never flakes.
//   2. buildCallNodeTable + layout each complete under TIMING_HARD_LIMIT_MS at N=1M.
//      Local measurements: build ~20-23ms, layout <1ms. The hard ceiling is set at 5x the
//      observed local peak to absorb slow/shared CI runners while still catching a genuine
//      10x regression. We don't use a soft-warn approach because the timings are already
//      very fast and a 5x ceiling is already generous enough to be stable.
//
// Why not a warn+hard split? layout is sub-millisecond — anything we'd warn at would be
// within timing noise. The box-count invariant is the deterministic canary; timing gates
// exist to catch algorithmic regressions (O(N²) bugs), not constant-factor variance.
//
//   node test/bench-test.ts
import { ProfileBuilder } from '../src/model.js';
import { buildCallNodeTable } from '../src/callnode.js';
import { layout } from '../src/layout.js';
import type { Profile } from '../src/model.ts';

// ── Budgets ────────────────────────────────────────────────────────────────
// drawnBoxes: hard, deterministic. Sub-pixel pruning at minWidth=0.5 on a 1400px canvas
// keeps the rendered count far below 5000 even at N=1M (local: 611–997).
const BOX_HARD_LIMIT = 5_000;

// Timing: hard ceiling at 5× observed local peak.
// Local: build ~23ms, layout <1ms at N=1M. We gate build+layout combined.
// 5× of 25ms = 125ms; round up to 150ms for safety.
const BUILD_HARD_MS  = 150;   // buildCallNodeTable at N=1M
const LAYOUT_HARD_MS = 50;    // layout at N=1M (sub-ms locally; 50ms is very generous)

// ── Profile generator (seeded RNG — deterministic) ─────────────────────────
function gen(nSamples: number, depth: number, vocab: number): Profile {
  const b = new ProfileBuilder();
  const frames: number[] = [];
  for (let i = 0; i < vocab; i++) frames.push(b.internFrame(b.internFunc(b.internString(`pkg${i % 8}.fn${i}`), -1, -1), -1, 0));
  let seed = 12345; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const stack: number[] = [], w: number[] = [];
  for (let s = 0; s < nSamples; s++) {
    let prefix = -1; const d = 2 + ((rnd() * depth) | 0);
    for (let k = 0; k < d; k++) prefix = b.internStack(frames[(rnd() * vocab) | 0], prefix);
    stack.push(prefix); w.push(1 + ((rnd() * 5) | 0));
  }
  return b.finish([{ name: 'b', samples: { stack, weightsByType: { cpu_nanos: w }, time: null } }], { hasTiming: false, weightTypes: ['cpu_nanos'], isDiff: false });
}

// ── Run ───────────────────────────────────────────────────────────────────
const W = 1400;
let failures = 0;

function fail(msg: string) { console.error(`  FAIL ${msg}`); failures++; }
function pass(msg: string) { console.log(`  ok   ${msg}`); }
function check(label: string, ok: boolean, detail: string) { ok ? pass(`${label} — ${detail}`) : fail(`${label} — ${detail}`); }

console.log(`bench-test: width=${W}px, minWidth=0.5px (sub-pixel pruning)`);
console.log(`budgets: drawnBoxes<${BOX_HARD_LIMIT} (hard, all N) | build<${BUILD_HARD_MS}ms layout<${LAYOUT_HARD_MS}ms at N=1M\n`);

for (const [N, depth, vocab] of [[10_000, 20, 200], [100_000, 30, 400], [1_000_000, 40, 800]] as const) {
  const t0 = performance.now(); const p = gen(N, depth, vocab); const t1 = performance.now();
  const ct = buildCallNodeTable(p, 0, 'cpu_nanos'); const t2 = performance.now();
  const boxes = layout(ct, { width: W, minWidth: 0.5, collapse: true }); const t3 = performance.now();

  const genMs    = Math.round(t1 - t0);
  const buildMs  = Math.round(t2 - t1);
  const layoutMs = Math.round(t3 - t2);

  const fmt = (x: number) => String(x).padStart(5);
  console.log(`N=${String(N).padStart(9)}  callNodes=${String(ct.func.length).padStart(8)}  drawnBoxes=${String(boxes.length).padStart(5)}   gen=${fmt(genMs)}ms  build=${fmt(buildMs)}ms (budget ${BUILD_HARD_MS}ms)  layout=${fmt(layoutMs)}ms (budget ${LAYOUT_HARD_MS}ms)`);

  // drawnBoxes: hard gate at every N
  check(`N=${N}: drawnBoxes < ${BOX_HARD_LIMIT}`, boxes.length < BOX_HARD_LIMIT, `drawnBoxes=${boxes.length}`);

  // timing gates: only at N=1M where scaling regressions matter most
  if (N === 1_000_000) {
    check(`N=1M: buildCallNodeTable < ${BUILD_HARD_MS}ms`, buildMs < BUILD_HARD_MS, `build=${buildMs}ms`);
    check(`N=1M: layout < ${LAYOUT_HARD_MS}ms`,            layoutMs < LAYOUT_HARD_MS, `layout=${layoutMs}ms`);
  }
}

console.log(`\nbench-test: ${failures === 0 ? `PASSED ✓` : `FAILED ✗ (${failures} budget exceeded)`}`);
process.exit(failures ? 1 : 0);
