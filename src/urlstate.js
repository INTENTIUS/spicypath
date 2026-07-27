// urlstate.js — FG-029: pure URL/hash-state CODEC extracted from index.html.
//
// Wire format (locked): btoa(JSON.stringify(state)) written to location.hash (sans '#').
// No compression, no key packing — just base64-encoded JSON.
//
// State object shape:
//   { vt, mode, wt, q, fp, win, src, srcType, srcSec }
//   vt      — viewType ('flame'|'radial')
//   mode    — 'graph'|'chart'|'sandwich'
//   wt      — weight type string
//   q       — search query string (omitted when empty)
//   fp      — focus path: root→leaf function-name array (omitted when none)
//   win     — minimap crop window [t0, t1] (omitted when not cropped)
//   src     — bundled sample path or live pprof URL (omitted for dropped local files)
//   srcType — 'sample'|'live'|'url' (disambiguates src on restore)
//   srcSec  — seconds param for live pprof (only when srcType === 'live')
//   mk      — FG-065 timeline markers: [[time, label], …] or [[time, label, color], …]
//             (omitted when none; drawn in chart mode only)
//
// These are the ONLY two exported functions; everything DOM/view-related stays in index.html.

/**
 * Encode a state object to the base64 string written to location.hash (without the leading '#').
 * @param {object} state
 * @returns {string}
 */
export function encodeHashState(state) {
  return btoa(JSON.stringify(state));
}

/**
 * Decode a base64 hash string (the part after '#') back to a state object.
 * Returns null on any malformed, empty, or non-base64 input — never throws.
 * @param {string} str
 * @returns {object|null}
 */
export function decodeHashState(str) {
  if (!str) return null;
  try { return JSON.parse(atob(str)); } catch { return null; }
}
