// Assembles the static site into dist/. No bundling or transpiling: it copies the app
// files plus the pinned libraries and open-licence fonts from node_modules.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { BUNDLED, fontFile } from './js/fonts.js';

const out = 'dist';
rmSync(out, { recursive: true, force: true });
mkdirSync(`${out}/vendor`, { recursive: true });
mkdirSync(`${out}/fonts/licenses`, { recursive: true });

for (const p of ['index.html', 'css', 'js']) cpSync(p, `${out}/${p}`, { recursive: true });

const vendor = [
  ['node_modules/mediabunny/dist/bundles/mediabunny.min.mjs', 'mediabunny.min.mjs'],
  ['node_modules/hls.js/dist/hls.min.mjs', 'hls.min.mjs'],
  ['node_modules/mediabunny/LICENSE', 'mediabunny.LICENSE'],
  ['node_modules/hls.js/LICENSE', 'hls.LICENSE'],
];
for (const [from, to] of vendor) {
  writeFileSync(`${out}/vendor/${to}`, readFileSync(from, 'utf8').replace(/^\/\/# sourceMappingURL=.*$/gm, ''));
}

let n = 0;
for (const f of BUNDLED) {
  const dir = `node_modules/@fontsource/${f.pkg}`;
  for (const w of f.weights) {
    cpSync(`${dir}/files/${f.pkg}-latin-${w}-normal.woff2`, `${out}/${fontFile(f, w)}`);
    n++;
  }
  if (existsSync(`${dir}/LICENSE`)) cpSync(`${dir}/LICENSE`, `${out}/fonts/licenses/${f.pkg}.txt`);
}
console.log(`Built static site in ${out}/ (${n} font files)`);
