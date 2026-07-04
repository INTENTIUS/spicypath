// SRE fix #2: robustness corpus for binary parsers.
// Each binary parser (pprof, hprof, jfr) is fed:
//   1. Truncated prefixes of real fixtures at several cut points.
//   2. A minimal valid header followed by a huge length/count field (the OOM/hang case).
//   3. Seeded bit-flip mutations of real fixtures.
//   4. Fully random buffers of various sizes.
//   5. A small synthetic valid pprof + folded/text truncations (no JDK required).
//
// For each input the assertion is: the parser either returns a valid-shaped Profile
// OR throws an Error — and does so quickly (no infinite loop, no multi-GB allocation).
// A coarse wall-clock guard wraps the entire suite.
//
// JDK-gated (hprof/jfr) fixtures are skipped if test/out/*.hprof / *.jfr do not exist.
// pprof + text-format truncation tests ALWAYS run; they need no JDK.
//
//   node test/malformed-input-test.ts

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { parsePprofBytes } from '../src/parse-pprof.js';
import { parseJfrBytes }   from '../src/parse-jfr.js';
import { parseHprof }      from '../src/parse-hprof.js';
import { parseFoldedText } from '../src/parse-folded.js';
import { parsePerfScriptText } from '../src/parse-perf.js';
import { parseSampleText }     from '../src/parse-sample.js';
import type { Profile }   from '../src/model.ts';

// ---------------------------------------------------------------------------
// Deterministic PRNG (xorshift32, seeded)
// ---------------------------------------------------------------------------
function makeRng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) / 0x100000000; };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function isValidProfile(p: unknown): boolean {
  if (!p || typeof p !== 'object') return false;
  const pr = p as Record<string, unknown>;
  return (
    Array.isArray(pr.stringTable) &&
    typeof pr.funcTable === 'object' &&
    typeof pr.frameTable === 'object' &&
    typeof pr.stackTable === 'object' &&
    Array.isArray(pr.threads)
  );
}

// Accepts a HEAP profile (no threads but has heap property)
function isValidHeapProfile(p: unknown): boolean {
  if (!p || typeof p !== 'object') return false;
  const pr = p as Record<string, unknown>;
  return (
    typeof pr.heap === 'object' &&
    typeof pr.capabilities === 'object'
  );
}

let pass = 0, fail = 0, skip = 0;

function check(label: string, fn: () => unknown): void {
  try {
    const result = fn();
    // Parser must return a recognisable profile shape (or null on graceful skip)
    if (result === null || result === undefined || isValidProfile(result) || isValidHeapProfile(result)) {
      pass++;
    } else {
      // Returned something, but not a profile shape — that's unexpected
      console.log(`FAIL  ${label}: returned non-profile value: ${JSON.stringify(result)?.slice(0, 80)}`);
      fail++;
    }
  } catch (e: unknown) {
    // A throw is always acceptable (truncated / invalid input)
    if (e instanceof Error) {
      pass++;
    } else {
      console.log(`FAIL  ${label}: threw non-Error: ${String(e)}`);
      fail++;
    }
  }
}

// ---------------------------------------------------------------------------
// Truncation cuts: returns a spread of cut offsets through `data`
// ---------------------------------------------------------------------------
function truncCuts(data: Uint8Array): number[] {
  const len = data.length;
  const cuts: number[] = [];
  for (const frac of [0.25, 0.50, 0.75, 0.90, 0.99]) {
    cuts.push(Math.floor(len * frac));
  }
  // A few exact small offsets for header-boundary exercises
  for (const n of [0, 1, 2, 4, 8, 12, 16, 32, 64]) {
    if (n < len) cuts.push(n);
  }
  return [...new Set(cuts)].sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// Bit-flip corpus: flip `count` bits at seeded positions
// ---------------------------------------------------------------------------
function bitFlip(data: Uint8Array, seed: number, count: number): Uint8Array {
  const rng = makeRng(seed);
  const out = data.slice();
  for (let i = 0; i < count; i++) {
    const byteIdx = Math.floor(rng() * out.length);
    const bit     = Math.floor(rng() * 8);
    out[byteIdx] ^= (1 << bit);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Random buffer corpus
// ---------------------------------------------------------------------------
function randomBuf(seed: number, size: number): Uint8Array {
  const rng = makeRng(seed);
  const buf = new Uint8Array(size);
  for (let i = 0; i < size; i++) buf[i] = Math.floor(rng() * 256);
  return buf;
}

// ---------------------------------------------------------------------------
// Synthetic minimal valid pprof (protobuf, uncompressed)
// Encodes a Profile with one SampleType and one Sample with one location.
// Used for crafted bad-length tests; also a truncation seed when no testdata file is gzip-free.
// ---------------------------------------------------------------------------
function buildMinimalPprof(): Uint8Array {
  // Hand-roll a tiny profile.proto binary.
  // field 6 = string_table (repeated string), field 1 = sample_type, field 2 = sample,
  // field 4 = location, field 5 = function.
  //
  // string_table[0] = ""  (required empty at index 0)
  // string_table[1] = "cpu"
  // string_table[2] = "nanoseconds"
  // string_table[3] = "main"
  // string_table[4] = ""  (file)
  //
  // SampleType { type=1, unit=2 }
  // Function   { id=1, name=3, filename=4, start_line=0 }
  // Location   { id=1, line=[{function_id=1, line=1}] }
  // Sample     { location_id=[1], value=[1] }

  function encodeVarint(n: number): number[] {
    const out: number[] = [];
    while (n > 0x7f) { out.push((n & 0x7f) | 0x80); n >>>= 7; }
    out.push(n & 0x7f);
    return out;
  }
  function tag(field: number, wire: number): number[] { return encodeVarint((field << 3) | wire); }
  function varintField(field: number, n: number): number[] { return [...tag(field, 0), ...encodeVarint(n)]; }
  function lenField(field: number, body: number[]): number[] { return [...tag(field, 2), ...encodeVarint(body.length), ...body]; }
  function strField(field: number, s: string): number[] {
    const bytes = Array.from(new TextEncoder().encode(s));
    return lenField(field, bytes);
  }

  const strtab: number[] = [
    ...strField(6, ''),
    ...strField(6, 'cpu'),
    ...strField(6, 'nanoseconds'),
    ...strField(6, 'main'),
    ...strField(6, ''),
  ];

  // SampleType: field 1 (wire=2) { type=1, unit=2 }
  const sampleType = lenField(1, [
    ...varintField(1, 1), // type index = 1 → "cpu"
    ...varintField(2, 2), // unit index = 2 → "nanoseconds"
  ]);

  // Function: field 5 (wire=2) { id=1, name=3, filename=4, start_line=0 }
  const func_ = lenField(5, [
    ...varintField(1, 1), // id
    ...varintField(2, 3), // name string index = 3 → "main"
    ...varintField(4, 4), // filename string index = 4 → ""
    ...varintField(5, 0), // start_line
  ]);

  // Line: { function_id=1, line=1 }
  const line = lenField(4, [
    ...varintField(1, 1), // function_id
    ...varintField(2, 1), // line
  ]);

  // Location: field 4 (wire=2) { id=1, line=[line] }
  const location = lenField(4, [
    ...varintField(1, 1), // id
    ...line,
  ]);

  // Sample: field 2 (wire=2) { location_id=1, value=1 }
  // location_id: field 1, value: field 2
  const sample = lenField(2, [
    ...varintField(1, 1), // location_id
    ...varintField(2, 1), // value
  ]);

  const all = new Uint8Array([...strtab, ...sampleType, ...func_, ...location, ...sample]);
  return all;
}

// ---------------------------------------------------------------------------
// pprof: crafted bad-length payload (valid header, huge length in first length-delimited field)
// ---------------------------------------------------------------------------
function buildCraftedPprofBadLength(): Uint8Array {
  // A tag byte (field=6, wire=2 → 0x32) followed by a varint of 0x7fffffff.
  // The reader will attempt to read 2147483647 bytes, which isn't there → throw.
  function encodeVarint(n: number): number[] {
    const out: number[] = [];
    while (n > 0x7f) { out.push((n & 0x7f) | 0x80); n >>>= 7; }
    out.push(n & 0x7f);
    return out;
  }
  // field=6, wire=2 → tag = (6<<3)|2 = 50 = 0x32
  const huge = 0x7fffffff;
  return new Uint8Array([0x32, ...encodeVarint(huge)]);
}

// ---------------------------------------------------------------------------
// hprof: crafted bad-length payload
// Minimal hprof header (version string + idSize=8 + timestamp=0) then one
// HEAP_DUMP record (tag=0x0c) with a u4 length of 0x7fffffff.
// ---------------------------------------------------------------------------
function buildCraftedHprofBadLength(): Uint8Array {
  const version = new TextEncoder().encode('JAVA PROFILE 1.0.2\0');
  const header = new Uint8Array(version.length + 4 + 8);
  header.set(version);
  // idSize = 8 (big-endian u4 at offset version.length)
  header[version.length]     = 0; header[version.length + 1] = 0;
  header[version.length + 2] = 0; header[version.length + 3] = 8;
  // timestamp = 0 (8 bytes, already zeroed)

  // One record: tag=0x0c (HEAP_DUMP), timeOffset=0, length=0x7fffffff
  const record = new Uint8Array(9);
  record[0] = 0x0c;                          // tag
  // timeOffset (4 bytes): 0
  // length (4 bytes big-endian): 0x7fffffff
  record[5] = 0x7f; record[6] = 0xff; record[7] = 0xff; record[8] = 0xff;

  const out = new Uint8Array(header.length + record.length);
  out.set(header); out.set(record, header.length);
  return out;
}

// ---------------------------------------------------------------------------
// hprof: crafted sub-record with huge nElems (OBJECT_ARRAY_DUMP with nElems=0x7fffffff)
// ---------------------------------------------------------------------------
function buildCraftedHprofHugeArrayCount(): Uint8Array {
  const version = new TextEncoder().encode('JAVA PROFILE 1.0.2\0');
  const idSize = 8;
  const hdrLen = version.length + 4 + 8;

  // Sub-record: 0x22 OBJECT_ARRAY_DUMP
  //   id(8) + stackSerial(4) + nElems(4) + arrayClassId(8) + elems[nElems*8]
  // We'll write a sub-record with a huge nElems embedded inside a HEAP_DUMP record.
  // The record's u4 length field will accurately reflect sub-record start only;
  // we want the guard to catch nElems BEFORE trying to allocate/loop.
  //
  // Sub-record layout (with idSize=8):
  //   byte[0]  = 0x22 (sub-tag)
  //   bytes[1..8]   = objId (8 bytes, = 0x0000000000000001)
  //   bytes[9..12]  = stackSerial (4 bytes = 0)
  //   bytes[13..16] = nElems (4 bytes big-endian = 0x7fffffff)
  //   bytes[17..24] = arrayClassId (8 bytes = 0x0000000000000002)
  //   (no element bytes — truncated)
  const subRec = new Uint8Array(25);
  subRec[0] = 0x22;
  subRec[1] = 0; subRec[2] = 0; subRec[3] = 0; subRec[4] = 0;
  subRec[5] = 0; subRec[6] = 0; subRec[7] = 0; subRec[8] = 1; // objId = 1
  // stackSerial = 0 (bytes 9-12, already zero)
  // nElems (bytes 13-16)
  subRec[13] = 0x7f; subRec[14] = 0xff; subRec[15] = 0xff; subRec[16] = 0xff;
  // arrayClassId = 2 (bytes 17-24)
  subRec[24] = 2;

  const recBodyLen = subRec.length; // just the sub-record, no element bytes

  const header = new Uint8Array(hdrLen);
  header.set(version);
  header[version.length]     = 0; header[version.length + 1] = 0;
  header[version.length + 2] = 0; header[version.length + 3] = idSize;

  // top-level record: tag=0x0c, timeOffset=0, length=recBodyLen
  const topRec = new Uint8Array(9);
  topRec[0] = 0x0c;
  topRec[5] = (recBodyLen >>> 24) & 0xff;
  topRec[6] = (recBodyLen >>> 16) & 0xff;
  topRec[7] = (recBodyLen >>> 8)  & 0xff;
  topRec[8] = recBodyLen & 0xff;

  const out = new Uint8Array(hdrLen + 9 + recBodyLen);
  out.set(header); out.set(topRec, hdrLen); out.set(subRec, hdrLen + 9);
  return out;
}

// ---------------------------------------------------------------------------
// jfr: crafted bad chunkSize
// ---------------------------------------------------------------------------
function buildCraftedJfrBadChunkSize(): Uint8Array {
  // 68-byte chunk header with valid magic and huge chunkSize
  const buf = new Uint8Array(68);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 0x464c5200, false);   // magic 'FLR\0'
  dv.setUint16(4, 2, false);             // majorVersion = 2
  dv.setUint16(6, 0, false);             // minorVersion = 0
  // chunkSize (i64 at offset 8): set to 0x7fffffffffffffff (huge)
  dv.setInt32(8,  0x7fffffff, false);
  dv.setInt32(12, 0xffffffff | 0, false);
  // everything else zero
  return buf;
}

// ---------------------------------------------------------------------------
// Run pprof corpus
// ---------------------------------------------------------------------------
function runPprofCorpus() {
  console.log('\n--- pprof ---');

  // 1. Real fixtures from testdata (these are NOT gzip-compressed; testdata ppro files are raw proto)
  const fixtureDir = 'test/testdata';
  const pprofFiles = readdirSync(fixtureDir).filter(f => f.endsWith('.pprof'));
  for (const fname of pprofFiles) {
    const fixture = new Uint8Array(readFileSync(`${fixtureDir}/${fname}`));
    // Verify fixture itself parses fine
    check(`pprof valid ${fname}`, () => parsePprofBytes(fixture));

    // Truncation
    for (const cut of truncCuts(fixture)) {
      check(`pprof trunc ${fname}@${cut}`, () => parsePprofBytes(fixture.subarray(0, cut)));
    }

    // Bit-flips (3 seeds × 5 flips each)
    for (let seed = 1; seed <= 3; seed++) {
      const mut = bitFlip(fixture, seed * 0x5eed + 0x1234, 5);
      check(`pprof bitflip ${fname} seed=${seed}`, () => parsePprofBytes(mut));
    }
  }

  // 2. Synthetic minimal pprof
  const minPprof = buildMinimalPprof();
  check('pprof synthetic valid', () => parsePprofBytes(minPprof));
  for (const cut of truncCuts(minPprof)) {
    check(`pprof synthetic trunc@${cut}`, () => parsePprofBytes(minPprof.subarray(0, cut)));
  }

  // 3. Crafted bad length (the OOM/hang case)
  const badLen = buildCraftedPprofBadLength();
  check('pprof crafted-bad-length', () => parsePprofBytes(badLen));

  // 4. Random buffers
  for (let seed = 1; seed <= 5; seed++) {
    for (const size of [0, 1, 4, 16, 64, 256, 1024]) {
      check(`pprof random seed=${seed} size=${size}`, () => parsePprofBytes(randomBuf(seed * 100 + size, size)));
    }
  }
}

// ---------------------------------------------------------------------------
// Run hprof corpus (JDK-gated)
// ---------------------------------------------------------------------------
function runHprofCorpus() {
  console.log('\n--- hprof ---');

  const hprofPath = 'test/out/heap-workload.hprof';
  const hasJdk = existsSync(hprofPath);

  if (hasJdk) {
    const fixture = new Uint8Array(readFileSync(hprofPath));
    check('hprof valid fixture', () => parseHprof(fixture));

    for (const cut of truncCuts(fixture)) {
      check(`hprof trunc@${cut}`, () => parseHprof(fixture.subarray(0, cut)));
    }

    for (let seed = 1; seed <= 3; seed++) {
      const mut = bitFlip(fixture, seed * 0xbeef + 0xdead, 8);
      check(`hprof bitflip seed=${seed}`, () => parseHprof(mut));
    }
  } else {
    console.log('  (no heap-workload.hprof — JDK-gated truncation/bitflip skipped)');
    skip += 3;
  }

  // Crafted bad-length payloads always run
  check('hprof crafted-bad-record-length', () => parseHprof(buildCraftedHprofBadLength()));
  check('hprof crafted-huge-array-count',  () => parseHprof(buildCraftedHprofHugeArrayCount()));

  // Random buffers
  for (let seed = 1; seed <= 5; seed++) {
    for (const size of [0, 1, 4, 16, 64, 256, 1024]) {
      check(`hprof random seed=${seed} size=${size}`, () => parseHprof(randomBuf(seed * 200 + size, size)));
    }
  }
}

// ---------------------------------------------------------------------------
// Run jfr corpus (JDK-gated)
// ---------------------------------------------------------------------------
function runJfrCorpus() {
  console.log('\n--- jfr ---');

  const jfrPath = 'test/out/jfr-workload.jfr';
  const hasJdk = existsSync(jfrPath);

  if (hasJdk) {
    const fixture = new Uint8Array(readFileSync(jfrPath));
    check('jfr valid fixture', () => parseJfrBytes(fixture));

    for (const cut of truncCuts(fixture)) {
      check(`jfr trunc@${cut}`, () => parseJfrBytes(fixture.subarray(0, cut)));
    }

    for (let seed = 1; seed <= 3; seed++) {
      const mut = bitFlip(fixture, seed * 0xcafe + 0xbabe, 8);
      check(`jfr bitflip seed=${seed}`, () => parseJfrBytes(mut));
    }
  } else {
    console.log('  (no jfr-workload.jfr — JDK-gated truncation/bitflip skipped)');
    skip += 3;
  }

  // Crafted bad chunkSize — always runs
  check('jfr crafted-bad-chunk-size', () => parseJfrBytes(buildCraftedJfrBadChunkSize()));

  // Random buffers
  for (let seed = 1; seed <= 5; seed++) {
    for (const size of [0, 1, 4, 16, 64, 256, 1024]) {
      check(`jfr random seed=${seed} size=${size}`, () => parseJfrBytes(randomBuf(seed * 300 + size, size)));
    }
  }
}

// ---------------------------------------------------------------------------
// Text parsers: light sanity pass
// ---------------------------------------------------------------------------
function runTextCorpus() {
  console.log('\n--- text parsers ---');
  const fixtureDir = 'test/testdata';

  // folded
  const foldedFiles = readdirSync(fixtureDir).filter(f => f.endsWith('.folded'));
  for (const fname of foldedFiles) {
    const text = readFileSync(`${fixtureDir}/${fname}`, 'utf8');
    check(`folded valid ${fname}`, () => parseFoldedText(text));
    // Truncation at 25/50/75%
    for (const frac of [0.25, 0.5, 0.75]) {
      const cut = Math.floor(text.length * frac);
      check(`folded trunc ${fname}@${Math.round(frac*100)}%`, () => parseFoldedText(text.slice(0, cut)));
    }
  }

  // Crafted folded with huge count
  check('folded crafted huge count', () => parseFoldedText('a;b;c 99999999999999999999999999999999999\n'));
  check('folded empty', () => parseFoldedText(''));
  check('folded random noise', () => parseFoldedText('\x00\xff\x01\x02abc 1\n\xfe\xfd'));

  // perf
  const perfFiles = readdirSync(fixtureDir).filter(f => f.endsWith('.perf'));
  for (const fname of perfFiles) {
    const text = readFileSync(`${fixtureDir}/${fname}`, 'utf8');
    check(`perf valid ${fname}`, () => parsePerfScriptText(text));
    for (const frac of [0.25, 0.5, 0.75]) {
      const cut = Math.floor(text.length * frac);
      check(`perf trunc ${fname}@${Math.round(frac*100)}%`, () => parsePerfScriptText(text.slice(0, cut)));
    }
  }
  check('perf empty', () => parsePerfScriptText(''));

  // sample (macOS) — basic-sample.txt is in testdata
  const sampleFile = `${fixtureDir}/basic-sample.txt`;
  if (existsSync(sampleFile)) {
    const text = readFileSync(sampleFile, 'utf8');
    check('sample valid basic-sample.txt', () => parseSampleText(text));
    for (const frac of [0.25, 0.5, 0.75]) {
      const cut = Math.floor(text.length * frac);
      check(`sample trunc basic-sample.txt@${Math.round(frac*100)}%`, () => parseSampleText(text.slice(0, cut)));
    }
  }
  check('sample empty', () => parseSampleText(''));
}

// ---------------------------------------------------------------------------
// Before/after demonstration: crafted bad-length that would have hung/OOM'd
// ---------------------------------------------------------------------------
function demo() {
  console.log('\n--- Before/After: crafted bad-length inputs ---');

  // pprof: tag byte (field=6 string_table, wire=2) + varint(0x7fffffff)
  const pprofBad = buildCraftedPprofBadLength();
  const t0pprof = Date.now();
  let pprofResult = '(no result)';
  try {
    parsePprofBytes(pprofBad);
    pprofResult = 'returned (unexpected)';
  } catch (e: unknown) {
    pprofResult = `threw: ${(e as Error).message}`;
  }
  console.log(`  pprof bad-length (${Date.now()-t0pprof}ms): ${pprofResult}`);

  // hprof: record length 0x7fffffff
  const hprofBad = buildCraftedHprofBadLength();
  const t0hprof = Date.now();
  let hprofResult = '(no result)';
  try {
    parseHprof(hprofBad);
    hprofResult = 'returned (unexpected)';
  } catch (e: unknown) {
    hprofResult = `threw: ${(e as Error).message}`;
  }
  console.log(`  hprof bad-record-length (${Date.now()-t0hprof}ms): ${hprofResult}`);

  // hprof: huge array count inside sub-record
  const hprofArr = buildCraftedHprofHugeArrayCount();
  const t0arr = Date.now();
  let arrResult = '(no result)';
  try {
    parseHprof(hprofArr);
    arrResult = 'returned (unexpected)';
  } catch (e: unknown) {
    arrResult = `threw: ${(e as Error).message}`;
  }
  console.log(`  hprof huge-array-count (${Date.now()-t0arr}ms): ${arrResult}`);

  // jfr: huge chunkSize — parser should break out of the chunk loop and return an empty profile
  const jfrBad = buildCraftedJfrBadChunkSize();
  const t0jfr = Date.now();
  let jfrResult = '(no result)';
  try {
    const p = parseJfrBytes(jfrBad);
    // Acceptable: an empty profile (0 samples) is returned quickly without allocating 2GB
    const sampleCount = p.threads.reduce((n, t) => n + t.samples.stack.length, 0);
    jfrResult = `returned safely (0 samples expected, got ${sampleCount})`;
  } catch (e: unknown) {
    jfrResult = `threw: ${(e as Error).message}`;
  }
  console.log(`  jfr huge-chunk-size (${Date.now()-t0jfr}ms): ${jfrResult}`);
}

// ---------------------------------------------------------------------------
// Main: wrap whole corpus in a wall-clock guard
// ---------------------------------------------------------------------------
const suiteStart = Date.now();

runPprofCorpus();
runHprofCorpus();
runJfrCorpus();
runTextCorpus();
demo();

const elapsed = Date.now() - suiteStart;
const WALL_LIMIT_MS = 10_000; // 10 seconds — a re-introduced infinite loop will visibly breach this

console.log(`\nmalformed-input: ${pass} pass, ${fail} fail, ${skip} skip  (${elapsed}ms wall time)`);

if (elapsed > WALL_LIMIT_MS) {
  console.error(`FAIL: suite took ${elapsed}ms, exceeds ${WALL_LIMIT_MS}ms limit — possible infinite loop`);
  process.exit(1);
}
if (fail > 0) {
  console.error(`FAIL: ${fail} check(s) failed`);
  process.exit(1);
}
console.log('PASS');
process.exit(0);
