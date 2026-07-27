// FG-065: timeline event markers. Verifies the derived-marker source (firstMatchTime over
// a chart's spans), the SVG export path (rule + label, geometry untouched, clipping), and
// the URL-state round-trip of the `mk` field. Run: node test/markers-test.ts
import { buildFlameChart, chartLayout, firstMatchTime } from '../src/flamechart.js';
import { renderSVG } from '../src/render-svg.js';
import { encodeHashState, decodeHashState } from '../src/urlstate.js';
import { parseCpuProfileText } from '../src/parse-cpuprofile.js';

let fails = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ' — ' + detail}`);
  if (!ok) fails++;
};

// A real profile through the real parser: main → work at t≈[0..20), then main → hot at
// t≈[20..50). "hot" first occurs at the third sample's timestamp.
const cf = (id: number, functionName: string, children?: number[]) =>
  ({ id, callFrame: { functionName, url: 'file:///proj/src/app.js', scriptId: '1', lineNumber: 1, columnNumber: 1 }, hitCount: 1, ...(children ? { children } : {}) });
const prof = {
  nodes: [cf(1, 'main', [2, 3]), cf(2, 'work'), cf(3, 'hot')],
  samples: [2, 2, 3, 3, 3],
  timeDeltas: [10, 10, 10, 10, 10],
  startTime: 0, endTime: 60,
};
const p = parseCpuProfileText(JSON.stringify(prof)) as any;
const chart = buildFlameChart(p, 0)!;
check('fixture has timing and spans', p.capabilities.hasTiming === true && chart.spans.length > 0, `spans=${chart?.spans?.length}`);

// ── firstMatchTime: the derived-marker source ────────────────────────────────
const funcIdxByName = (name: string) => {
  for (let f = 0; f < p.funcTable.name.length; f++) if ((p.stringTable[p.funcTable.name[f]] || '') === name) return f;
  return -1;
};
const hotFunc = funcIdxByName('hot'), mainFunc = funcIdxByName('main');
const hotSpans = chart.spans.filter((s: any) => p.frameTable.func[s.frame] === hotFunc);
const expectedHotStart = Math.min(...hotSpans.map((s: any) => s.x0));

check('firstMatchTime finds the earliest matching span', firstMatchTime(chart, p, new Set([hotFunc])) === expectedHotStart, `got=${firstMatchTime(chart, p, new Set([hotFunc]))} want=${expectedHotStart}`);
check('root frame matches at chart start', firstMatchTime(chart, p, new Set([mainFunc])) === chart.start, `got=${firstMatchTime(chart, p, new Set([mainFunc]))}`);
check('no match → null', firstMatchTime(chart, p, new Set([9999])) === null);
check('empty set → null', firstMatchTime(chart, p, new Set()) === null);
check('null chart → null', firstMatchTime(null as any, p, new Set([hotFunc])) === null);

// ── SVG export: rule + label, geometry untouched, clipping ───────────────────
const W = 1000;
const boxes = chartLayout(chart, p, { width: W, minWidth: 0 });
const px = W / (chart.end - chart.start);
const markerX = (expectedHotStart - chart.start) * px;

const plain = renderSVG(boxes, p, { width: W, title: 't' });
const marked = renderSVG(boxes, p, { width: W, title: 't', markers: [{ x: markerX, label: 'first hot' }] });

const rects = (svg: string) => svg.split('\n').filter((l) => l.startsWith('<rect'));
check('frame geometry is unchanged with markers on', JSON.stringify(rects(plain)) === JSON.stringify(rects(marked)), 'rect sets differ');
check('marker renders a full-height rule', marked.includes('<line') && !plain.includes('<line'));
check('marker label renders at the top edge', marked.includes('>first hot</text>'));
check('marker x lands where the time maps', marked.includes(`x1="${(Math.round(markerX) + 0.5).toFixed(1)}"`), `wanted x≈${markerX}`);

const clipped = renderSVG(boxes, p, { width: W, markers: [{ x: -5, label: 'off-left' }, { x: W + 5, label: 'off-right' }] });
check('markers outside the window clip out of the export', !clipped.includes('<line'), 'expected no <line>');

const hostile = renderSVG(boxes, p, { width: W, markers: [{ x: 10, label: '<script>alert(1)</script>' }] });
check('marker label is escaped', !hostile.includes('<script>') && hostile.includes('&lt;script&gt;'));

const colored = renderSVG(boxes, p, { width: W, markers: [{ x: 10, label: 'm', color: '#ff00aa' }] });
check('marker color is honored', colored.includes('stroke="#ff00aa"'));

// ── URL state: mk round-trips through the codec ──────────────────────────────
const state = { vt: 'flame', mode: 'chart', wt: 'samples', mk: [[expectedHotStart, 'first hot'], [12.5, 'cursor', '#ff00aa']] };
const decoded = decodeHashState(encodeHashState(state));
check('mk survives the hash codec round-trip', JSON.stringify(decoded?.mk) === JSON.stringify(state.mk), JSON.stringify(decoded?.mk));

console.log(fails ? `\nmarkers: ${fails} check(s) failed ✗` : `\nmarkers: all checks passed ✓`);
process.exit(fails ? 1 : 0);
