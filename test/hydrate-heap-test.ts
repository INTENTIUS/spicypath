// Test that parseHprofRaw + hydrateHeap produces a HeapModel identical in semantics to
// parseHprof (which now delegates to the same path internally).
// JDK-gated: skips cleanly if java/javac are absent (same gate as parse-hprof-test.ts).
//   node test/hydrate-heap-test.ts

import { execSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
  ok ? pass++ : fail++;
};
const hasCmd = (cmd: string) => spawnSync('which', [cmd], { encoding: 'utf8' }).status === 0;

if (!hasCmd('java') || !hasCmd('javac')) {
  console.log('SKIP (no JDK) — install a JDK to run hydrate-heap-test');
  process.exit(0);
}

// Generate (or reuse) the heap-workload.hprof fixture.
const OUT_DIR = 'test/out';
const HPROF   = `${OUT_DIR}/heap-workload.hprof`;
const SRC     = 'test/gen/HprofWorkload.java';
const CLS     = `${OUT_DIR}/HprofWorkload.class`;
if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });

const needRegen = !existsSync(HPROF) ||
  (existsSync(SRC) && statSync(SRC).mtimeMs > statSync(HPROF).mtimeMs);
if (needRegen) {
  console.log('Generating heap-workload.hprof…');
  if (existsSync(HPROF)) rmSync(HPROF);
  if (existsSync(CLS)) rmSync(CLS);
  execSync(`javac -d ${OUT_DIR} ${SRC}`, { stdio: 'pipe' });
  execSync(`java -cp ${OUT_DIR} HprofWorkload ${HPROF}`, { stdio: 'pipe' });
}
if (!existsSync(HPROF)) { console.log('  ✗ dump not produced:', HPROF); process.exit(1); }

const bytes = new Uint8Array(readFileSync(HPROF));

const { parseHprof, parseHprofRaw, hydrateHeap } = await import('../src/parse-hprof.js' as any);

// ── Parse both ways ──────────────────────────────────────────────────────────────────────────
const pA: any = parseHprof(bytes);              // the original path
const raw: any = parseHprofRaw(bytes);          // raw object
const pB: any = hydrateHeap(raw);              // rehydrated

const hA = pA.heap, hB = pB.heap;

check('parseHprof returns capabilities.kind==="heap"', pA?.capabilities?.kind === 'heap');
check('hydrateHeap returns capabilities.kind==="heap"', pB?.capabilities?.kind === 'heap');

// objectCount and totalShallow must be identical
check('objectCount matches', hA.objectCount === hB.objectCount, `A=${hA.objectCount} B=${hB.objectCount}`);
check('totalShallow matches', hA.totalShallow === hB.totalShallow, `A=${hA.totalShallow} B=${hB.totalShallow}`);

// roots must be identical sets (order may vary due to Set iteration, but same elements)
const rootsA = new Set(hA.roots), rootsB = new Set(hB.roots);
check('roots same length', rootsA.size === rootsB.size, `A=${rootsA.size} B=${rootsB.size}`);
const rootsSame = [...rootsA].every((r: number) => rootsB.has(r));
check('roots contain the same elements', rootsSame, `A.size=${rootsA.size}`);

// Sample of objects: compare retainedOf, dominatorParentOf, refsOf, shallowOf, className
const N = hA.objectCount;
const SAMPLE_SIZE = Math.min(200, N);
let sampleStep = Math.max(1, Math.floor(N / SAMPLE_SIZE));

let retainedMismatches = 0, domMismatches = 0, refsMismatches = 0, shallowMismatches = 0;
for (let i = 0; i < N; i += sampleStep) {
  if (Math.abs(hA.retainedOf(i) - hB.retainedOf(i)) > 0.01) retainedMismatches++;
  if (hA.dominatorParentOf(i) !== hB.dominatorParentOf(i)) domMismatches++;
  const rA = hA.refsOf(i).slice().sort((a: number, b: number) => a - b);
  const rB = hB.refsOf(i).slice().sort((a: number, b: number) => a - b);
  if (rA.length !== rB.length || rA.some((v: number, j: number) => v !== rB[j])) refsMismatches++;
  if (hA.shallowOf(i) !== hB.shallowOf(i)) shallowMismatches++;
}
check('retainedOf matches on sampled objects', retainedMismatches === 0, `${retainedMismatches} mismatches`);
check('dominatorParentOf matches on sampled objects', domMismatches === 0, `${domMismatches} mismatches`);
check('refsOf matches on sampled objects', refsMismatches === 0, `${refsMismatches} mismatches`);
check('shallowOf matches on sampled objects', shallowMismatches === 0, `${shallowMismatches} mismatches`);

// className must round-trip via classNames array
let classMismatches = 0;
for (let i = 0; i < N; i += sampleStep) {
  if (hA.className(i) !== hB.className(i)) classMismatches++;
}
check('className matches on sampled objects', classMismatches === 0, `${classMismatches} mismatches`);

// classIndexOf must match
let classIdxMismatches = 0;
for (let i = 0; i < N; i += sampleStep) {
  if (hA.classIndexOf(i) !== hB.classIndexOf(i)) classIdxMismatches++;
}
check('classIndexOf matches on sampled objects', classIdxMismatches === 0, `${classIdxMismatches} mismatches`);

// byClass must produce the same entries (same names, counts, shallows)
const bcA: any[] = hA.byClass().sort((a: any, b: any) => a.name.localeCompare(b.name));
const bcB: any[] = hB.byClass().sort((a: any, b: any) => a.name.localeCompare(b.name));
check('byClass same length', bcA.length === bcB.length, `A=${bcA.length} B=${bcB.length}`);
let bcMismatches = 0;
for (let i = 0; i < Math.min(bcA.length, bcB.length); i++) {
  const a = bcA[i], b = bcB[i];
  if (a.name !== b.name || a.count !== b.count || Math.abs(a.shallow - b.shallow) > 0.01) bcMismatches++;
}
check('byClass entries match', bcMismatches === 0, `${bcMismatches} mismatches`);

// objectsOfClass must return the same results for a few known classes
for (const suffix of ['ExclusiveOwner', 'byte[]', 'SharerA']) {
  const oA = hA.objectsOfClass(suffix);
  const oB = hB.objectsOfClass(suffix);
  const sameLen = oA.length === oB.length;
  const setA = new Set(oA), setB = new Set(oB);
  const same = sameLen && [...setA].every((x: number) => setB.has(x));
  check(`objectsOfClass("${suffix}") matches`, same, `A=${oA.length} B=${oB.length}`);
}

// Verify that the raw object contains transferable typed arrays
check('raw.classIdxOf is Int32Array', raw.classIdxOf instanceof Int32Array);
check('raw.shallows is Int32Array', raw.shallows instanceof Int32Array);
check('raw.refsOffset is Int32Array', raw.refsOffset instanceof Int32Array);
check('raw.refsLen is Int32Array', raw.refsLen instanceof Int32Array);
check('raw.refsFlat is Int32Array', raw.refsFlat instanceof Int32Array);
check('raw.idom is Int32Array', raw.idom instanceof Int32Array);
check('raw.retained is Float64Array', raw.retained instanceof Float64Array);
check('raw.stringTable is an Array', Array.isArray(raw.stringTable));
check('raw.objectCount matches', raw.objectCount === hA.objectCount);

// Verify that retained-size conservation holds for the hydrated model (same check as B2 in parse-hprof-test)
let topRet = 0;
for (let id = 0; id < hB.objectCount; id++) {
  if (hB.dominatorParentOf(id) === -1) topRet += hB.retainedOf(id);
}
check('hydrated model: retained conserves totalShallow', Math.abs(topRet - hB.totalShallow) < 1,
  `Σtop=${topRet}, total=${hB.totalShallow}`);

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}  hydrate-heap-test — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
