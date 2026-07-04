// HPROF binary heap-dump parser → HeapModel (object graph). Pure ES module, no node: imports.
// Implements FG-058 (object graph: objects, references, GC roots, shallow sizes, per-class histogram)
// + FG-059 (retainedOf/dominatorParentOf, computed lazily via src/heap-dominators.js).
//
// Format: big-endian, idSize=8 (JDK 25 default).
//   Header: NUL-terminated version string, u4 identifierSize, u8 timestamp.
//   Records: u1 tag, u4 timeOffset, u4 length, body[length].
//     0x01 STRING_IN_UTF8: id stringId, utf8[length-idSize]
//     0x02 LOAD_CLASS: u4 classSerial, id classObjId, u4 stackSerial, id classNameStringId
//     0x0C HEAP_DUMP / 0x1C HEAP_DUMP_SEGMENT: sub-record stream
//     0x2C HEAP_DUMP_END: marks end of heap data
//   Heap-dump sub-records:
//     GC roots (0x01–0x08): collect object id; skip remaining fields per sub-tag.
//     0x20 CLASS_DUMP: classObjId, superId, sizes, static fields, instance-field types (in order).
//     0x21 INSTANCE_DUMP: objId, classObjId, nBytes, fieldBytes.
//     0x22 OBJECT_ARRAY_DUMP: objId, nElems, arrayClassId, elem ids.
//     0x23 PRIMITIVE_ARRAY_DUMP: objId, nElems, elemType, data.
//
// Two-pass strategy:
//   Pass 1 (top-level record loop): collect STRING, LOAD_CLASS, CLASS_DUMP sub-records.
//   Pass 2 (heap-dump sub-records again): collect INSTANCE, OBJECT_ARRAY, PRIMITIVE_ARRAY, GC roots.
// This ensures class/superclass chains are fully known before decoding instance field bytes.
//
// Instance refs: walk own class's instance-field type list → then superclass → ... → Object.
// For each field of type 2 (object ref), read an id; else skip by type size.
//
// Id mapping: native 8-byte ids → dense 0..N-1 index via a Map. Null/dangling refs dropped.
//
// Class name conventions: instances → LOAD_CLASS name with '/' replaced by '.';
// primitive arrays → 'byte[]', 'int[]', etc.; object arrays → elementClass + '[]'.
//
// Shallow sizes: instances → nBytes (field bytes, close to instanceSize); object arrays → nElems*idSize;
// primitive arrays → nElems * elemTypeSize. (SLACK in the test covers any header constant differences.)

import { computeHeapDominators } from './heap-dominators.js'; // FG-059: dominators + retained size

// ── hydrateHeap(raw) ─────────────────────────────────────────────────────────────────────────
// Reconstruct a full HeapModel object (identical public API to parseHprof's heap) from the plain
// `raw` data object produced by parseHprofRaw(). Used by the ingest-client to cross the Worker
// boundary: the worker sends raw arrays (structured-cloneable) and the main thread rehydrates them.
//
// raw shape:
//   { kind:'heap', objectCount, totalShallow, roots, classNames, classIdxOf (Int32Array),
//     shallows (Int32Array), refsOffset (Int32Array), refsLen (Int32Array), refsFlat (Int32Array),
//     idom (Int32Array), retained (Float64Array), superRoot,
//     stringTable, funcTable: { name, file, line }, stackTable: { frame: { length } } }
export function hydrateHeap(raw) {
  const {
    objectCount: N, totalShallow, roots,
    classNames, classIdxOf, shallows,
    refsOffset, refsLen, refsFlat,
    idom, retained, superRoot,
    stringTable, funcTable, stackTable,
  } = raw;

  // Reconstruct refsOf from the flattened CSR representation
  function refsOf(id) {
    const off = refsOffset[id], len = refsLen[id];
    const out = [];
    for (let i = 0; i < len; i++) out.push(refsFlat[off + i]);
    return out;
  }

  const heap = {
    objectCount: N,
    totalShallow,
    roots,

    byClass() {
      const classCounts  = new Int32Array(classNames.length);
      const classShallow = new Float64Array(classNames.length);
      for (let i = 0; i < N; i++) {
        const ci = classIdxOf[i];
        if (ci >= 0) { classCounts[ci]++; classShallow[ci] += shallows[i]; }
      }
      const result = [];
      for (let ci = 0; ci < classNames.length; ci++) {
        if (classCounts[ci] > 0) result.push({ name: classNames[ci], count: classCounts[ci], shallow: classShallow[ci] });
      }
      return result;
    },

    objectsOfClass(nameSuffix) {
      const out = [];
      for (let i = 0; i < N; i++) {
        const ci = classIdxOf[i];
        if (ci >= 0 && classNames[ci].endsWith(nameSuffix)) out.push(i);
      }
      return out;
    },

    shallowOf(id) { return shallows[id] ?? 0; },
    refsOf,

    className(id) {
      const ci = classIdxOf[id];
      return ci >= 0 ? classNames[ci] : '';
    },

    classIndexOf(id) {
      return (id >= 0 && id < N) ? classIdxOf[id] : -1;
    },

    // FG-059: dominators + retained size — already precomputed in raw (by the worker or inline).
    // No lazy recomputation needed here; just read from the pre-computed arrays.
    _dom: null, // kept for structural parity but not used (idom/retained already loaded)
    _ensureDom() {
      // Wrap the raw arrays into the shape computeHeapDominators returns.
      if (!this._dom) this._dom = { idom, retained, superRoot };
      return this._dom;
    },
    retainedOf(id) { return retained[id] ?? 0; },
    dominatorParentOf(id) {
      const p = idom[id];
      return p === superRoot ? -1 : p;
    },
  };

  return {
    capabilities: { kind: 'heap', weightTypes: ['retained_bytes'], hasTiming: false, isDiff: false },
    stringTable,
    funcTable,
    stackTable,
    threads: [],
    metrics: [],
    heap,
  };
}

// Basic type code sizes (bytes). Type code 2 = object ref (idSize, handled separately).
const TYPE_SIZE = { 4: 1, 5: 2, 6: 4, 7: 8, 8: 1, 9: 2, 10: 4, 11: 8 };

// Primitive array element type code → human name suffix (the part before '[]').
const PRIM_ARRAY_NAME = { 4: 'boolean', 5: 'char', 6: 'float', 7: 'double', 8: 'byte', 9: 'short', 10: 'int', 11: 'long' };

// Read a big-endian unsigned 64-bit id as a JS Number (safe for object pointer magnitudes).
// hi and lo are both treated as unsigned 32-bit halves.
function readId(dv, pos, idSize) {
  if (idSize === 4) return dv.getUint32(pos, false);
  const hi = dv.getUint32(pos, false);
  const lo = dv.getUint32(pos + 4, false);
  return hi * 4294967296 + lo;
}

// ── parseHprofRaw(bytes) ─────────────────────────────────────────────────────────────────────
// Like parseHprof but returns a SERIALIZABLE `raw` object instead of a method-wrapped HeapModel.
// The raw object can cross a Worker boundary (structured clone + transfer of typed arrays).
// Dominators are precomputed here so the main thread never needs to recompute them.
export function parseHprofRaw(bytes) {
  const parsed = _parseHprofInternal(bytes);
  const { N, totalShallow, roots, classNames, classIdxOf, shallows, refsPerObj } = parsed;

  // Flatten refsPerObj into a compact CSR (Compressed Sparse Row) representation for transfer.
  // refsOffset[i] = start index in refsFlat; refsLen[i] = count; refsFlat = concatenated refs.
  const refsOffset = new Int32Array(N);
  const refsLen    = new Int32Array(N);
  let totalRefs = 0;
  for (let i = 0; i < N; i++) { refsOffset[i] = totalRefs; const r = refsPerObj[i]; refsLen[i] = r.length; totalRefs += r.length; }
  const refsFlat = new Int32Array(totalRefs);
  for (let i = 0; i < N; i++) { const r = refsPerObj[i]; for (let j = 0; j < r.length; j++) refsFlat[refsOffset[i] + j] = r[j]; }

  // Precompute dominators + retained size (FG-059). The main thread will read these directly.
  const dom = computeHeapDominators(N, roots, (id) => refsPerObj[id] ?? [], (id) => shallows[id] ?? 0);

  // Build the synthetic sampled-surface arrays that the view machinery needs.
  const C = classNames.length;
  const stringTable = classNames.slice();
  const funcTable = {
    name: Array.from({ length: C }, (_, i) => i),
    file: new Array(C).fill(-1),
    line: new Array(C).fill(-1),
  };
  const stackTable = { frame: { length: N } };

  return {
    kind: 'heap',
    objectCount: N,
    totalShallow,
    roots,
    classNames,
    classIdxOf,
    shallows,
    refsOffset,
    refsLen,
    refsFlat,
    idom: dom.idom,
    retained: dom.retained,
    superRoot: dom.superRoot,
    stringTable,
    funcTable,
    stackTable,
  };
}

// parseHprof is kept as-is (same output as before): it now delegates to parseHprofInternal
// for the parse, then builds the method-wrapped model directly. Node tests + the parse-hprof-test
// all use this entry point and must continue to work unchanged.
export function parseHprof(bytes) {
  return hydrateHeap(parseHprofRaw(bytes));
}

// ── Internal two-pass parser ─────────────────────────────────────────────────────────────────
// Returns the raw arrays that both parseHprof (via hydrateHeap) and parseHprofRaw use.
function _parseHprofInternal(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = bytes.length;

  // --- Bounds-checked helpers ---
  // These throw with a clear message on truncation so the caller's try/catch handles it cleanly.
  function need(off, n, ctx) {
    if (off < 0 || n < 0 || off + n > len) {
      throw new Error(`hprof: truncated/invalid length at offset ${off} (need ${n} bytes, have ${len - off}) in ${ctx}`);
    }
  }

  // Validated u4 read (bounds-checked before read)
  function getU32(off, ctx) {
    need(off, 4, ctx);
    return dv.getUint32(off, false);
  }

  // Validated u2 read
  function getU16(off, ctx) {
    need(off, 2, ctx);
    return dv.getUint16(off, false);
  }

  // Validated id read (4 or 8 bytes)
  function getId(off, idSize, ctx) {
    need(off, idSize, ctx);
    return readId(dv, off, idSize);
  }

  // Maximum sane element count: refuse to loop/allocate more entries than bytes remaining.
  // `bytesPerElem` is the minimum bytes consumed per iteration (lower bound).
  function checkCount(count, off, bytesPerElem, ctx) {
    if (count < 0) throw new Error(`hprof: negative count ${count} at offset ${off} in ${ctx}`);
    const remaining = len - off;
    const maxCount = bytesPerElem > 0 ? Math.floor(remaining / bytesPerElem) : remaining;
    if (count > maxCount) {
      throw new Error(`hprof: count ${count} at offset ${off} exceeds remaining bytes (${remaining}) in ${ctx}`);
    }
  }

  // Parse header: NUL-terminated version string, then u4 idSize, u8 timestamp.
  let hdrEnd = 0;
  while (hdrEnd < len && bytes[hdrEnd] !== 0) hdrEnd++;
  if (hdrEnd + 1 + 4 + 8 > len) throw new Error('hprof: header truncated');
  const idSize = getU32(hdrEnd + 1, 'header idSize');
  if (idSize !== 4 && idSize !== 8) throw new Error(`hprof: unsupported idSize ${idSize}`);
  // Record stream starts after: version\0 (hdrEnd+1 bytes) + u4 idSize + u8 timestamp
  const recordStart = hdrEnd + 1 + 4 + 8;

  // ── Collect heap-dump segment offsets (and end of each) for pass 2 ──────────────────────────
  // Also collect STRING and LOAD_CLASS in pass 1 (they are top-level records).

  // stringId (native id) → string value
  const strings = new Map();
  // classObjId (native id) → nameStringId (native id); populated by LOAD_CLASS
  const classNameIds = new Map();
  // classObjId (native id) → { superId, instanceFieldTypes: number[] }
  // instanceFieldTypes: ordered list of type codes for the class's OWN instance fields
  const classMeta = new Map();
  // Native ids referenced by object-typed static fields — GC roots (mapped to indices in pass 2).
  const staticRootNativeIds = [];

  // Heap-dump body ranges (start offset, end offset) in the bytes array
  const heapSegments = []; // [{start, end}]

  // ── Pass 1: top-level records ────────────────────────────────────────────────────────────────
  {
    let off = recordStart;
    while (off + 9 <= len) {
      const tag = bytes[off];
      // Guard: record length field must be readable
      const recLen = getU32(off + 5, 'record length');
      const bodyStart = off + 9;
      const bodyEnd   = bodyStart + recLen;
      // Guard: body must fit in file
      if (bodyEnd > len) throw new Error(`hprof: record at offset ${off} (tag=0x${tag.toString(16)}) body extends past end of file`);

      if (tag === 0x01) {
        // STRING_IN_UTF8: id stringId, then utf8 bytes
        need(bodyStart, idSize, 'STRING_IN_UTF8 id');
        const sId = readId(dv, bodyStart, idSize);
        const str = new TextDecoder().decode(bytes.subarray(bodyStart + idSize, bodyEnd));
        strings.set(sId, str);
      } else if (tag === 0x02) {
        // LOAD_CLASS: u4 classSerial, id classObjId, u4 stackSerial, id classNameStringId
        need(bodyStart, 4 + idSize + 4 + idSize, 'LOAD_CLASS');
        const classObjId     = readId(dv, bodyStart + 4, idSize);
        const classNameStrId = readId(dv, bodyStart + 4 + idSize + 4, idSize);
        classNameIds.set(classObjId, classNameStrId);
      } else if (tag === 0x0c || tag === 0x1c) {
        // HEAP_DUMP or HEAP_DUMP_SEGMENT — scan sub-records for CLASS_DUMP in pass 1
        // Also record the segment range for pass 2.
        heapSegments.push({ start: bodyStart, end: bodyEnd });

        // Scan sub-records for CLASS_DUMP (0x20) only.
        let p = bodyStart;
        while (p < bodyEnd) {
          if (p + 1 > bodyEnd) break;
          const subTag = bytes[p]; p++;
          const subStart = p; // position after subTag
          if (subTag === 0x20) {
            // CLASS_DUMP — parse fully
            need(p, idSize, 'CLASS_DUMP classObjId');
            const classObjId = readId(dv, p, idSize); p += idSize;
            need(p, 4, 'CLASS_DUMP stackSerial'); p += 4; // stack serial
            need(p, idSize, 'CLASS_DUMP superId');
            const superId = readId(dv, p, idSize); p += idSize;
            need(p, idSize * 5, 'CLASS_DUMP 5 ids'); p += idSize * 5; // loader, signer, protDomain, r1, r2
            need(p, 4, 'CLASS_DUMP instanceSize');
            const instanceSize = dv.getUint32(p, false); p += 4;

            // constant pool
            const cpCount = getU16(p, 'CLASS_DUMP cpCount'); p += 2;
            checkCount(cpCount, p, 3, 'CLASS_DUMP cpCount'); // minimum 3 bytes per entry (u2+u1)
            for (let i = 0; i < cpCount; i++) {
              need(p, 3, 'CLASS_DUMP cp entry header'); p += 2; // constant pool index (u2)
              const cpType = bytes[p]; p++;
              const cpSz = cpType === 2 ? idSize : (TYPE_SIZE[cpType] ?? 4);
              need(p, cpSz, 'CLASS_DUMP cp entry value'); p += cpSz;
            }

            // static fields
            const nStatic = getU16(p, 'CLASS_DUMP nStatic'); p += 2;
            checkCount(nStatic, p, idSize + 1, 'CLASS_DUMP nStatic'); // min idSize+1 per field
            for (let i = 0; i < nStatic; i++) {
              need(p, idSize + 1, 'CLASS_DUMP static field header');
              p += idSize; // nameStringId
              const fType = bytes[p]; p++;
              const fSz = fType === 2 ? idSize : (TYPE_SIZE[fType] ?? 4);
              need(p, fSz, 'CLASS_DUMP static field value');
              if (fType === 2) { const t = readId(dv, p, idSize); if (t !== 0) staticRootNativeIds.push(t); p += idSize; }
              else p += fSz;
            }

            // instance fields
            const nInstance = getU16(p, 'CLASS_DUMP nInstance'); p += 2;
            checkCount(nInstance, p, idSize + 1, 'CLASS_DUMP nInstance');
            const instanceFieldTypes = [];
            for (let i = 0; i < nInstance; i++) {
              need(p, idSize + 1, 'CLASS_DUMP instance field');
              p += idSize; // nameStringId (we don't need the name, just the type)
              const fType = bytes[p]; p++;
              instanceFieldTypes.push(fType);
            }
            classMeta.set(classObjId, { superId, instanceSize, instanceFieldTypes });
          } else {
            // Skip all other sub-records. p is already past the subTag byte.
            const newP = skipSubRecordBody(bytes, dv, subTag, p, idSize, bodyEnd);
            if (newP <= p && newP <= subStart) {
              // Unknown or unhandled sub-tag: we cannot determine body size → bail out of segment.
              p = bodyEnd;
              break;
            }
            p = newP;
          }
          // Prevent runaway: ensure progress
          if (p < subStart) { p = bodyEnd; break; }
        }
      }
      // All other top-level tags (STACK_TRACE 0x05, STACK_FRAME 0x04, etc.): skip by length.

      off = bodyEnd;
    }
  }

  // ── Pass 2: collect live objects and GC roots from heap-dump sub-records ─────────────────────
  // We need two sub-passes through the heap segments:
  //   Sub-pass 2a: enumerate all live object ids to build the id→denseIndex map.
  //   Sub-pass 2b: decode instances/arrays/roots using the index map.

  // Sub-pass 2a: collect all object ids from INSTANCE, OBJECT_ARRAY, PRIMITIVE_ARRAY sub-records.
  const nativeIds = []; // will become the dense index mapping: nativeIds[denseIdx] = nativeId

  for (const seg of heapSegments) {
    let p = seg.start;
    while (p < seg.end) {
      if (p + 1 > seg.end) break;
      const subTag = bytes[p]; p++;
      const subStart = p;
      if (subTag === 0x21) {
        // INSTANCE_DUMP
        need(p, idSize, 'INSTANCE_DUMP id');
        const objId = readId(dv, p, idSize);
        nativeIds.push(objId);
        // skip: stack(4), classObjId(idSize), nBytes(4), fieldBytes(nBytes)
        need(p + idSize, 4 + idSize + 4, 'INSTANCE_DUMP header rest');
        const nBytes = dv.getUint32(p + idSize + 4 + idSize, false);
        need(p + idSize + 4 + idSize + 4, nBytes, 'INSTANCE_DUMP field bytes');
        p += idSize + 4 + idSize + 4 + nBytes;
      } else if (subTag === 0x22) {
        // OBJECT_ARRAY_DUMP
        need(p, idSize, 'OBJ_ARRAY id');
        const objId = readId(dv, p, idSize);
        nativeIds.push(objId);
        need(p + idSize, 4 + 4 + idSize, 'OBJ_ARRAY header');
        const nElems = dv.getUint32(p + idSize + 4, false);
        checkCount(nElems, p + idSize + 4 + 4 + idSize, idSize, 'OBJ_ARRAY nElems');
        need(p + idSize + 4 + 4 + idSize, nElems * idSize, 'OBJ_ARRAY elems');
        p += idSize + 4 + 4 + idSize + nElems * idSize;
      } else if (subTag === 0x23) {
        // PRIMITIVE_ARRAY_DUMP
        need(p, idSize, 'PRIM_ARRAY id');
        const objId = readId(dv, p, idSize);
        nativeIds.push(objId);
        need(p + idSize, 4 + 4 + 1, 'PRIM_ARRAY header');
        const nElems = dv.getUint32(p + idSize + 4, false);
        const elemType = bytes[p + idSize + 4 + 4];
        const elemSize = TYPE_SIZE[elemType] ?? 1;
        checkCount(nElems, p + idSize + 4 + 4 + 1, elemSize, 'PRIM_ARRAY nElems');
        need(p + idSize + 4 + 4 + 1, nElems * elemSize, 'PRIM_ARRAY data');
        p += idSize + 4 + 4 + 1 + nElems * elemSize;
      } else {
        // GC roots and CLASS_DUMP — skip body
        const newP = skipSubRecordBody(bytes, dv, subTag, p, idSize, seg.end);
        if (newP <= p && newP <= subStart) { p = seg.end; break; } // unknown sub-tag → bail
        p = newP;
      }
      if (p < subStart) { p = seg.end; break; } // no progress guard
    }
  }

  // Build id → dense index map
  const idToIdx = new Map();
  for (let i = 0; i < nativeIds.length; i++) {
    idToIdx.set(nativeIds[i], i);
  }
  const N = nativeIds.length;

  // Storage arrays (parallel, indexed by dense id)
  const shallows    = new Int32Array(N);       // shallow size per object (fits in 32-bit signed for all practical sizes)
  const classOfObj  = new Int32Array(N).fill(-1); // dense class id → actually we use a class name string index
  const classIdxOf  = new Int32Array(N).fill(-1); // index into classNames array for each object
  const classNames  = [];                       // classNames[i] = human name string
  const classNativeToIdx = new Map();           // classObjId (native) → index in classNames

  // Build class name lookup
  function getOrMakeClassIdx(classObjId) {
    let ci = classNativeToIdx.get(classObjId);
    if (ci !== undefined) return ci;
    ci = classNames.length;
    const strId = classNameIds.get(classObjId);
    let name = strId !== undefined ? (strings.get(strId) ?? `class@${classObjId}`) : `class@${classObjId}`;
    // Normalize: '/' → '.'
    name = name.replace(/\//g, '.');
    classNames.push(name);
    classNativeToIdx.set(classObjId, ci);
    return ci;
  }

  // For primitive arrays the class object is an array class; we override the name below.
  // For object arrays likewise. We track per-object special names via classIdxOf.

  // GC roots: dense indices (deduplicated)
  const rootSet = new Set();

  // refs: per-object list of outgoing dense indices. We'll build this compactly.
  // Use a flat array approach: refsFlat is a concatenation; refsOffset[i] = start in refsFlat, refsLen[i] = count.
  // But since objects can have varying ref counts, build per-object ref lists first, then flatten.
  const refsPerObj = new Array(N); // refsPerObj[i] = number[] (will be set during sub-pass 2b)

  // Sub-pass 2b: decode instances, arrays, and GC roots.
  for (const seg of heapSegments) {
    let p = seg.start;
    while (p < seg.end) {
      if (p + 1 > seg.end) break;
      const subTag = bytes[p]; p++;
      const subStart = p;

      if (subTag === 0x21) {
        // INSTANCE_DUMP: id objId, u4 stack, id classObjId, u4 nBytes, fieldBytes[nBytes]
        need(p, idSize + 4 + idSize + 4, 'INSTANCE_DUMP 2b header');
        const nativeObjId = readId(dv, p, idSize); p += idSize;
        p += 4; // stack serial
        const classObjId = readId(dv, p, idSize); p += idSize;
        const nBytes = dv.getUint32(p, false); p += 4;
        need(p, nBytes, 'INSTANCE_DUMP 2b field bytes');
        const fieldStart = p;
        p += nBytes;

        const idx = idToIdx.get(nativeObjId);
        if (idx === undefined) continue; // should not happen

        shallows[idx] = nBytes;
        const ci = getOrMakeClassIdx(classObjId);
        classIdxOf[idx] = ci;

        // Decode instance fields to extract object refs.
        // Walk the superclass chain: own class first, then parent, ... until null/unknown.
        const refs = [];
        let fp = fieldStart;
        let cid = classObjId;
        while (cid !== 0 && fp < fieldStart + nBytes) {
          const meta = classMeta.get(cid);
          if (!meta) break;
          for (const fType of meta.instanceFieldTypes) {
            if (fType === 2) {
              // object reference
              if (fp + idSize > fieldStart + nBytes) break;
              const refNative = readId(dv, fp, idSize); fp += idSize;
              if (refNative !== 0) {
                const refIdx = idToIdx.get(refNative);
                if (refIdx !== undefined) refs.push(refIdx);
                // else: dangling (class object or not in live set) — drop
              }
            } else {
              const sz = TYPE_SIZE[fType] ?? 4;
              fp += sz;
            }
          }
          cid = meta.superId;
        }
        refsPerObj[idx] = refs;

      } else if (subTag === 0x22) {
        // OBJECT_ARRAY_DUMP: id objId, u4 stack, u4 nElems, id arrayClassId, elems[nElems*idSize]
        need(p, idSize + 4 + 4 + idSize, 'OBJ_ARRAY 2b header');
        const nativeObjId = readId(dv, p, idSize); p += idSize;
        p += 4; // stack serial
        const nElems = dv.getUint32(p, false); p += 4;
        const arrayClassId = readId(dv, p, idSize); p += idSize;
        checkCount(nElems, p, idSize, 'OBJ_ARRAY 2b nElems');
        need(p, nElems * idSize, 'OBJ_ARRAY 2b elems');

        const idx = idToIdx.get(nativeObjId);
        if (idx === undefined) { p += nElems * idSize; continue; }

        shallows[idx] = nElems * idSize;

        // Determine element class name for the array type name.
        // arrayClassId points to the array class (e.g., [LHprofWorkload$ExclusiveOwner;)
        // The LOAD_CLASS name for an array class looks like '[LFoo;' or '[B' etc.
        // We want to derive the element class name + '[]'.
        let arrClassName;
        const arrClassStrId = classNameIds.get(arrayClassId);
        if (arrClassStrId !== undefined) {
          const rawName = strings.get(arrClassStrId) ?? '';
          // rawName may be like '[LHprofWorkload$ExclusiveOwner;' → strip '[L' and ';'
          if (rawName.startsWith('[L') && rawName.endsWith(';')) {
            let elem = rawName.slice(2, -1).replace(/\//g, '.');
            // strip outer package if needed — keep as-is per spec (use full qualified name)
            arrClassName = elem + '[]';
          } else if (rawName.startsWith('[')) {
            // multi-dim or other: use raw name
            arrClassName = rawName;
          } else {
            arrClassName = rawName + '[]';
          }
        } else {
          arrClassName = 'Object[]';
        }

        // Ensure class name exists in the classNames table.
        let ci = classNativeToIdx.get(arrayClassId);
        if (ci === undefined) {
          ci = classNames.length;
          classNames.push(arrClassName);
          classNativeToIdx.set(arrayClassId, ci);
        } else {
          // Override whatever the LOAD_CLASS put there with the proper '[]' form
          classNames[ci] = arrClassName;
        }
        classIdxOf[idx] = ci;

        // Collect element refs
        const refs = [];
        for (let i = 0; i < nElems; i++) {
          const refNative = readId(dv, p, idSize); p += idSize;
          if (refNative !== 0) {
            const refIdx = idToIdx.get(refNative);
            if (refIdx !== undefined) refs.push(refIdx);
          }
        }
        refsPerObj[idx] = refs;

      } else if (subTag === 0x23) {
        // PRIMITIVE_ARRAY_DUMP: id objId, u4 stack, u4 nElems, u1 elemType, data[nElems*size]
        need(p, idSize + 4 + 4 + 1, 'PRIM_ARRAY 2b header');
        const nativeObjId = readId(dv, p, idSize); p += idSize;
        p += 4; // stack serial
        const nElems = dv.getUint32(p, false); p += 4;
        const elemType = bytes[p]; p++;
        const elemSize = TYPE_SIZE[elemType] ?? 1;
        checkCount(nElems, p, elemSize, 'PRIM_ARRAY 2b nElems');
        need(p, nElems * elemSize, 'PRIM_ARRAY 2b data');

        const idx = idToIdx.get(nativeObjId);
        if (idx === undefined) { p += nElems * elemSize; continue; }

        shallows[idx] = nElems * elemSize;

        // Primitive array class name: 'byte[]', 'int[]', etc.
        const primName = (PRIM_ARRAY_NAME[elemType] ?? 'byte') + '[]';
        // We don't have a reliable classObjId here; store by a synthetic key.
        // Use element type code as the class identity key for primitive arrays.
        // We'll map them all to synthetic classNativeToIdx entries with negative keys.
        const syntheticKey = -(elemType + 1); // -5..-12, won't clash with real ids
        let ci = classNativeToIdx.get(syntheticKey);
        if (ci === undefined) {
          ci = classNames.length;
          classNames.push(primName);
          classNativeToIdx.set(syntheticKey, ci);
        }
        classIdxOf[idx] = ci;

        refsPerObj[idx] = []; // no object refs in a primitive array
        p += nElems * elemSize;

      } else if (subTag >= 0x01 && subTag <= 0x08) {
        // GC root sub-records — collect the object id, skip remaining fields.
        need(p, idSize, 'GC root id');
        const nativeObjId = readId(dv, p, idSize);
        const rootIdx = idToIdx.get(nativeObjId);
        if (rootIdx !== undefined) rootSet.add(rootIdx);
        // Skip body (already read idSize for the first id; skip the rest)
        const newP = skipSubRecordBody(bytes, dv, subTag, p, idSize, seg.end);
        if (newP <= p && newP <= subStart) { p = seg.end; break; }
        p = newP;

      } else {
        // Skip CLASS_DUMP and any unknown sub-records
        const newP = skipSubRecordBody(bytes, dv, subTag, p, idSize, seg.end);
        if (newP <= p && newP <= subStart) { p = seg.end; break; } // unknown sub-tag → bail
        p = newP;
      }
      if (p < subStart) { p = seg.end; break; } // no-progress guard
    }
  }

  // Compute totalShallow
  let totalShallow = 0;
  for (let i = 0; i < N; i++) totalShallow += shallows[i];

  // Object-typed static fields are GC roots too — fold their (now-mappable) targets in.
  for (const nativeId of staticRootNativeIds) {
    const idx = idToIdx.get(nativeId);
    if (idx !== undefined) rootSet.add(idx);
  }

  // Deduplicated roots array
  const roots = [...rootSet];

  // Fill any objects that had no refs decoded (shouldn't happen, but be safe)
  for (let i = 0; i < N; i++) {
    if (refsPerObj[i] === undefined) refsPerObj[i] = [];
  }

  // Return the raw parsed data for use by both parseHprof (via hydrateHeap) and parseHprofRaw.
  return { N, totalShallow, roots, classNames, classIdxOf, shallows, refsPerObj };
}

// ── Skip helpers for heap-dump sub-records ────────────────────────────────────────────────────
//
// skipSubRecordBody: given a subTag and position p AFTER the subTag byte was consumed,
// return the position after this sub-record's body. Does NOT read the subTag again.
//
// segEnd is passed so we can throw if the computed end exceeds the segment boundary.
//
// GC root sub-records (0x01–0x08): first field is always an object id.
// Remaining fixed fields per sub-tag:
//   0x01 JNI_GLOBAL:      id(obj), id(refId)                   → 2 ids
//   0x02 JNI_LOCAL:       id(obj), u4(threadSerial), u4(frame) → 1 id + 8 bytes
//   0x03 JAVA_FRAME:      id(obj), u4(threadSerial), u4(frame) → 1 id + 8 bytes
//   0x04 NATIVE_STACK:    id(obj), u4(threadSerial)            → 1 id + 4 bytes
//   0x05 STICKY_CLASS:    id(obj)                              → 1 id
//   0x06 THREAD_BLOCK:    id(obj), u4(threadSerial)            → 1 id + 4 bytes
//   0x07 MONITOR_USED:    id(obj)                              → 1 id
//   0x08 THREAD_OBJECT:   id(obj), u4(threadSerial), u4(stackSerial) → 1 id + 8 bytes

function skipSubRecordBody(bytes, dv, subTag, p, idSize, segEnd) {
  const len = bytes.length;
  function guardedEnd(end, ctx) {
    if (end > len) throw new Error(`hprof: sub-record 0x${subTag.toString(16)} truncated at offset ${p} in ${ctx}`);
    return end;
  }

  if (subTag === 0x01) return guardedEnd(p + idSize * 2, 'JNI_GLOBAL');
  if (subTag === 0x02) return guardedEnd(p + idSize + 8, 'JNI_LOCAL');
  if (subTag === 0x03) return guardedEnd(p + idSize + 8, 'JAVA_FRAME');
  if (subTag === 0x04) return guardedEnd(p + idSize + 4, 'NATIVE_STACK');
  if (subTag === 0x05) return guardedEnd(p + idSize,     'STICKY_CLASS');
  if (subTag === 0x06) return guardedEnd(p + idSize + 4, 'THREAD_BLOCK');
  if (subTag === 0x07) return guardedEnd(p + idSize,     'MONITOR_USED');
  if (subTag === 0x08) return guardedEnd(p + idSize + 8, 'THREAD_OBJECT');

  if (subTag === 0x20) {
    // CLASS_DUMP — variable-length skip
    let q = p + 7 * idSize + 8;
    if (q + 2 > len) throw new Error(`hprof: CLASS_DUMP truncated at offset ${p}`);
    const cpCount = dv.getUint16(q, false); q += 2;
    // Validate cpCount against remaining buffer before looping
    if (q + cpCount * 3 > len) throw new Error(`hprof: CLASS_DUMP cpCount ${cpCount} at offset ${q} too large`);
    for (let i = 0; i < cpCount; i++) {
      if (q + 3 > len) throw new Error(`hprof: CLASS_DUMP cp entry truncated at offset ${q}`);
      q += 2; // u2 cp index
      const cpType = bytes[q]; q++;
      const cpSz = cpType === 2 ? idSize : (TYPE_SIZE[cpType] ?? 4);
      if (q + cpSz > len) throw new Error(`hprof: CLASS_DUMP cp value truncated at offset ${q}`);
      q += cpSz;
    }
    if (q + 2 > len) throw new Error(`hprof: CLASS_DUMP nStatic truncated at offset ${q}`);
    const nStatic = dv.getUint16(q, false); q += 2;
    if (q + nStatic * (idSize + 1) > len) throw new Error(`hprof: CLASS_DUMP nStatic ${nStatic} at offset ${q} too large`);
    for (let i = 0; i < nStatic; i++) {
      if (q + idSize + 1 > len) throw new Error(`hprof: CLASS_DUMP static field truncated at offset ${q}`);
      q += idSize; // name string id
      const fType = bytes[q]; q++;
      const fSz = fType === 2 ? idSize : (TYPE_SIZE[fType] ?? 4);
      if (q + fSz > len) throw new Error(`hprof: CLASS_DUMP static value truncated at offset ${q}`);
      q += fSz;
    }
    if (q + 2 > len) throw new Error(`hprof: CLASS_DUMP nInstance truncated at offset ${q}`);
    const nInstance = dv.getUint16(q, false); q += 2;
    if (q + nInstance * (idSize + 1) > len) throw new Error(`hprof: CLASS_DUMP nInstance ${nInstance} at offset ${q} too large`);
    q += nInstance * (idSize + 1); // each: id nameStrId + u1 type
    return q;
  }

  if (subTag === 0x21) {
    // INSTANCE_DUMP: id objId, u4 stack, id classObjId, u4 nBytes, fieldBytes[nBytes]
    const hdrEnd = p + idSize + 4 + idSize + 4;
    if (hdrEnd > len) throw new Error(`hprof: INSTANCE_DUMP header truncated at offset ${p}`);
    const nBytes = dv.getUint32(p + idSize + 4 + idSize, false);
    const end = hdrEnd + nBytes;
    if (end > len) throw new Error(`hprof: INSTANCE_DUMP nBytes ${nBytes} at offset ${p} exceeds file`);
    return end;
  }

  if (subTag === 0x22) {
    // OBJECT_ARRAY_DUMP: id objId, u4 stack, u4 nElems, id arrayClassId, elems[nElems*idSize]
    const hdrEnd = p + idSize + 4 + 4 + idSize;
    if (hdrEnd > len) throw new Error(`hprof: OBJECT_ARRAY_DUMP header truncated at offset ${p}`);
    const nElems = dv.getUint32(p + idSize + 4, false);
    const elemsBytes = nElems * idSize;
    if (nElems > 0 && (elemsBytes / idSize !== nElems || elemsBytes < 0)) throw new Error(`hprof: OBJECT_ARRAY_DUMP nElems ${nElems} overflow`);
    const end = hdrEnd + elemsBytes;
    if (end > len) throw new Error(`hprof: OBJECT_ARRAY_DUMP nElems ${nElems} at offset ${p} exceeds file`);
    return end;
  }

  if (subTag === 0x23) {
    // PRIMITIVE_ARRAY_DUMP: id objId, u4 stack, u4 nElems, u1 elemType, data
    const hdrEnd = p + idSize + 4 + 4 + 1;
    if (hdrEnd > len) throw new Error(`hprof: PRIMITIVE_ARRAY_DUMP header truncated at offset ${p}`);
    const nElems = dv.getUint32(p + idSize + 4, false);
    const elemType = bytes[p + idSize + 4 + 4];
    const elemSize = TYPE_SIZE[elemType] ?? 1;
    const elemsBytes = nElems * elemSize;
    if (nElems > 0 && Math.floor(elemsBytes / elemSize) !== nElems) throw new Error(`hprof: PRIMITIVE_ARRAY_DUMP nElems ${nElems} overflow`);
    const end = hdrEnd + elemsBytes;
    if (end > len) throw new Error(`hprof: PRIMITIVE_ARRAY_DUMP nElems ${nElems} (elemType=${elemType}) at offset ${p} exceeds file`);
    return end;
  }

  // Unknown sub-tag — cannot safely skip. Return p unchanged so callers detect no-progress
  // and bail out of the segment rather than looping forever.
  return p;
}
