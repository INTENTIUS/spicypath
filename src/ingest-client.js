// Main-thread wrapper: ingestViaWorker(name, bytes, opts) → Profile.
// Spawns (or reuses) a single persistent Web Worker running src/ingest-worker.js, posts the
// parsing request, and awaits the reply. For heap profiles the worker sends a serializable raw
// object; we call hydrateHeap() here to reconstruct the full method-wrapped HeapModel.
//
// Fallback: if Worker is unavailable or construction throws (Node environment, odd browsers),
// falls back to synchronous ingestBytes() so nothing breaks outside the browser.
//
// This module is browser-safe: it only constructs a Worker when typeof Worker !== 'undefined'.
// Node tests import ingestBytes directly from ingest.js and never touch this module.

import { ingestBytes, ProfileTooLargeError } from './ingest.js';
import { hydrateHeap } from './parse-hprof.js';

let _worker = null;      // singleton worker (created on first use)
let _nextId = 1;         // monotonically-increasing request id
const _pending = new Map(); // id → { resolve, reject }

function _getWorker() {
  if (_worker) return _worker;
  try {
    if (typeof Worker === 'undefined') return null;
    _worker = new Worker(new URL('./ingest-worker.js', import.meta.url), { type: 'module' });
    _worker.onmessage = ({ data }) => {
      const handler = _pending.get(data.id);
      if (!handler) return;
      _pending.delete(data.id);
      if (data.ok) {
        handler.resolve(data);
      } else {
        const e = data.error || {};
        // Reconstruct a ProfileTooLargeError if the worker flagged tooLarge so the shell
        // shows the "Load anyway" prompt rather than a generic error message.
        if (e.tooLarge) {
          const err = Object.assign(new Error(e.message), { tooLarge: true });
          handler.reject(err);
        } else {
          handler.reject(new Error(e.message || 'worker parse error'));
        }
      }
    };
    _worker.onerror = (ev) => {
      // Surface any worker-level errors (e.g. import failures) to all pending requests.
      const msg = ev.message || 'worker error';
      for (const [, { reject }] of _pending) reject(new Error(msg));
      _pending.clear();
      _worker = null; // allow recreation on next attempt
    };
    return _worker;
  } catch {
    return null;
  }
}

export async function ingestViaWorker(name, bytes, opts = {}) {
  const worker = _getWorker();
  if (!worker) {
    // Fallback: no Worker available (Node, odd environment) — parse synchronously.
    return ingestBytes(name, bytes, opts);
  }

  return new Promise((resolve, reject) => {
    const id = _nextId++;
    _pending.set(id, {
      resolve: (data) => {
        if (data.isHeapRaw) {
          // The worker sent a serializable raw heap object; reconstruct the HeapModel.
          resolve(hydrateHeap(data.profile));
        } else {
          resolve(data.profile);
        }
      },
      reject,
    });
    worker.postMessage({ id, name, bytes, opts });
  });
}
