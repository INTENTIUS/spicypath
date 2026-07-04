// Safety-ceiling tests for src/ingest.js — a huge or gzip-bomb input is refused with a clear,
// overridable error instead of freezing/OOMing the tab.  node test/ingest-ceiling-test.ts
import { gzipSync } from 'node:zlib';
import { ingestBytes, ProfileTooLargeError, MAX_INGEST_BYTES } from '../src/ingest.js';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = '') => { console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };

// A small valid folded profile that parses fine under the cap.
const folded = new TextEncoder().encode('main;work;leaf 42\nmain;idle 8\n');

// (1) normal input parses.
{
  const p = await ingestBytes('a.folded', folded);
  check('under-cap input parses normally', p.threads[0].samples.stack.length === 2);
}

// (2) over-cap raw input → ProfileTooLargeError, not a parse attempt/OOM.
{
  const big = new Uint8Array(2048); // 2 KB
  let err: any = null;
  try { await ingestBytes('big.folded', big, { maxBytes: 1024 }); } catch (e) { err = e; }
  check('over-cap input throws ProfileTooLargeError', err instanceof ProfileTooLargeError, err && err.name);
  check('error message names the limit + override', /safety limit/.test(err?.message || '') && /Load anyway/.test(err?.message || ''));
}

// (3) force override parses the over-cap input.
{
  const big = new Uint8Array(await (async () => folded)()); // reuse the valid folded bytes
  const p = await ingestBytes('big.folded', big, { maxBytes: 4, force: true });
  check('force:true overrides the cap and parses', p.threads[0].samples.stack.length === 2);
}

// (4) gzip bomb: a small gzip that decompresses past the cap is aborted (decompressed flag set).
{
  const bomb = new Uint8Array(gzipSync(Buffer.alloc(200_000, 0x41))); // ~200 KB of 'A' → tiny gzip
  check('gzip bomb compresses small', bomb.length < 2000, `${bomb.length} bytes gzipped`);
  let err: any = null;
  try { await ingestBytes('bomb.folded.gz', bomb, { maxBytes: 50_000 }); } catch (e) { err = e; }
  check('gzip decompression is capped mid-stream', err instanceof ProfileTooLargeError && /decompressed/.test(err.message), err && err.message?.slice(0, 60));
}

// (5) the default cap is a sane, generous value.
{
  check('default cap is generous (>= 256 MB)', MAX_INGEST_BYTES >= 256 * 1024 * 1024, `${Math.round(MAX_INGEST_BYTES / 1048576)} MB`);
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}  ingest-ceiling-test — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
