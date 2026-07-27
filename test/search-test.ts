// Search matching (incl. the `file:` prefix): pure matchFuncs over a real parsed profile.
// Run: node test/search-test.ts
import { matchFuncs } from '../src/render-canvas.js';
import { parseCpuProfileText } from '../src/parse-cpuprofile.js';

let fails = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ' — ' + detail}`);
  if (!ok) fails++;
};

const cf = (id: number, functionName: string, url: string, children?: number[]) =>
  ({ id, callFrame: { functionName, url, scriptId: String(id), lineNumber: 1, columnNumber: 1 }, hitCount: 1, ...(children ? { children } : {}) });
const prof = {
  nodes: [
    cf(1, '(root)', '', [2, 3, 4]),
    cf(2, 'handler', 'file:///proj/my-app/src/api.js'),
    cf(3, 'chunk', 'file:///proj/my-app/node_modules/lodash/chunk.js'),
    cf(4, 'wrapModuleLoad', 'node:internal/modules/cjs/loader'),
  ],
  samples: [2, 3, 4],
  timeDeltas: [10, 10, 10],
  startTime: 0, endTime: 40,
};
const p = parseCpuProfileText(JSON.stringify(prof)) as any;
const names = (s: Set<number>) => [...s].map((f) => p.stringTable[p.funcTable.name[f]]).sort();

check('name search unchanged (substring)', names(matchFuncs(p, 'handler')).join() === 'handler');
check('name search unchanged (regex)', names(matchFuncs(p, 'chunk|handler')).join() === 'chunk,handler');
check('file: matches by file path, not name', names(matchFuncs(p, 'file:my-app')).join() === 'chunk,handler', names(matchFuncs(p, 'file:my-app')).join());
check('file: composes with regex', names(matchFuncs(p, 'file:my-app/(?!node_modules)')).join() === 'handler', names(matchFuncs(p, 'file:my-app/(?!node_modules)')).join());
check('file: matches node: urls too', names(matchFuncs(p, 'file:node:internal')).join() === 'wrapModuleLoad');
check('file: with no path hits nothing named-only', matchFuncs(p, 'file:zzz-nope').size === 0);
check('bare file: prefix matches nothing (empty needle)', matchFuncs(p, 'file:').size === 0);
check('invalid regex falls back to substring', names(matchFuncs(p, 'file:my-app/(')).join() === '', names(matchFuncs(p, 'file:my-app/(')).join());

console.log(fails ? `\nsearch: ${fails} check(s) failed ✗` : `\nsearch: all checks passed ✓`);
process.exit(fails ? 1 : 0);
