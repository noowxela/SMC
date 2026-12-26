// SMC: data files referenced as string literals in JS/HTML exist.
import fs from 'node:fs';
export default function ({ tracked, trackedSet, err }) {
  for (const f of tracked.filter(f => /\.(html?|js)$/.test(f))) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/["'](static\/[\w./ -]+\.(?:csv|json))["']/g)) {
      if (!trackedSet.has(m[1])) err(f, `loads "${m[1]}" but that file is not tracked`);
    }
  }
}
