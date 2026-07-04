// Browser-only ES-module Web Worker for off-main-thread profile parsing.
// Receives: { id, name, bytes (Uint8Array), opts }
// Posts back: { id, ok: true, profile, isHeapRaw } or { id, ok: false, error: { message, tooLarge } }
//
// Heap profiles cannot cross the boundary as method-wrapped objects (not structured-cloneable),
// so we post the raw arrays from parseHprofRaw() instead (isHeapRaw=true). The main thread
// calls hydrateHeap(profile) to reconstruct the full HeapModel before handing it to the app.
//
// Sampled profiles (pprof, cpuprofile, speedscope, JFR, etc.) are plain data (arrays + objects
// with no methods or non-cloneable state) and are posted directly.
//
// Transfer: the typed arrays in raw heap data (classIdxOf, shallows, refsOffset, refsLen,
// refsFlat, idom, retained) are transferred (not copied) to avoid doubling memory.

import { ingestBytes, ProfileTooLargeError, MAX_INGEST_BYTES } from './ingest.js';
import { parseHprofRaw } from './parse-hprof.js';

self.onmessage = async ({ data }) => {
  const { id, name, bytes, opts } = data;
  try {
    const isHprof = _looksLikeHprof(name, bytes);

    if (isHprof) {
      // For HPROF: decompress (if needed) + enforce size ceiling, then parseHprofRaw so we
      // get transferable typed arrays rather than a method-wrapped (non-cloneable) HeapModel.
      const cap = opts?.maxBytes || MAX_INGEST_BYTES;
      const decompressed = await _gunzipIfNeeded(bytes, opts?.force ? Infinity : cap);
      if (!opts?.force && decompressed.length > cap) {
        throw new ProfileTooLargeError(decompressed.length, cap, decompressed !== bytes);
      }

      const raw = parseHprofRaw(decompressed);

      // Transfer the backing ArrayBuffers to avoid copying large typed arrays.
      const transferables = [
        raw.classIdxOf.buffer,
        raw.shallows.buffer,
        raw.refsOffset.buffer,
        raw.refsLen.buffer,
        raw.refsFlat.buffer,
        raw.idom.buffer,
        raw.retained.buffer,
      ].filter((b) => b && b.byteLength > 0);

      self.postMessage({ id, ok: true, profile: raw, isHeapRaw: true }, transferables);
    } else {
      // Sampled profile: ingestBytes handles gunzip, size ceiling, format detection, and parsing.
      const profile = await ingestBytes(name, bytes, opts);
      self.postMessage({ id, ok: true, profile, isHeapRaw: false });
    }
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: { message: err?.message ?? String(err), tooLarge: !!err?.tooLarge },
    });
  }
};

// Replicate the HPROF detection from ingest.js so we know before calling ingestBytes
// whether this is a heap profile (and can route to parseHprofRaw accordingly).
function _looksLikeHprof(name, bytes) {
  const lower = (name || '').toLowerCase();
  if (lower.endsWith('.hprof')) return true;
  if (bytes.length >= 17) {
    let magic = '';
    for (let i = 0; i < 17 && i < bytes.length; i++) magic += String.fromCharCode(bytes[i]);
    if (magic.startsWith('JAVA PROFILE 1.0.')) return true;
  }
  return false;
}

// Gunzip with a hard cap on the decompressed size (matches ingest.js gunzipIfNeeded).
async function _gunzipIfNeeded(bytes, cap) {
  if (bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    const chunks = []; let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > cap) { try { await reader.cancel(); } catch { /* ignore */ } throw new ProfileTooLargeError(total, cap, true); }
      chunks.push(value);
    }
    const out = new Uint8Array(total); let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  }
  return bytes;
}
