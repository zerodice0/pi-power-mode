// Validate dot-map modules: sizes, palette keys, frame counts, and (24px only) that nothing
// touches row 0 / column 0 / last column and the last row holds only outline pixels.
// Deeper checks (holes, outline thickness, per-state consistency): scripts/check_dotmaps.py. Needs Node 22+ (type stripping).
//   node --experimental-strip-types scripts/validate.mjs
import { pathToFileURL } from 'node:url';
import path from 'node:path';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const want = { idle: 2, dance: 4, jump: [3, 4], collapse: [2, 3] };
let bad = 0;
for (const n of ['kidori', 'bun', 'boxbot', 'jelly']) {
  const m = (await import(pathToFileURL(path.join(root, n + '.ts')).href)).default;
  for (const [label, size, states] of [['24', m.size, m.states], ['16', m.small.size, m.small.states]]) {
    for (const [st, frames] of Object.entries(states)) {
      const w = want[st];
      if (Array.isArray(w) ? frames.length < w[0] || frames.length > w[1] : frames.length !== w) { bad++; console.log('frame count', n, label, st, frames.length); }
      frames.forEach((rows, i) => {
        if (rows.length !== size) { bad++; console.log('rows', n, label, st, i); }
        if (label === '24') {
          rows.forEach((r, y) => {
            if (y === 0 && /[^.]/.test(r)) { bad++; console.log('row 0 not empty', n, st, i); }
            if (r[0] !== '.' || r[r.length - 1] !== '.') { bad++; console.log('edge column touched', n, st, i, 'row', y); }
          });
          if (/[^.o]/.test(rows[rows.length - 1])) { bad++; console.log('ground row holds non-outline pixels', n, st, i); }
        }
        for (const r of rows) {
          if (r.length !== size) { bad++; console.log('width', n, label, st, i); }
          for (const c of r) if (c !== '.' && !(c in m.palette)) { bad++; console.log('key', c, n, st, i); }
        }
      });
    }
  }
  console.log(n, 'ok', Object.fromEntries(Object.entries(m.states).map(([k, v]) => [k, v.length])));
}
process.exit(bad ? 1 : 0);
