// 分割したファイルを1つのHTMLにまとめる。使い方: node tools/bundle.mjs 出力先
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODULES = [
  'geometry.js',
  'audio.js',
  'hand-tracker.js',
  'flight-log.js',
  'debug-panel.js',
  'app.js',
];

const read = (root, name) => fs.readFileSync(path.join(root, 'src', name), 'utf8');

// 同じファイル内にまとめるので、互いの import と export を外す
export function bundleScript(root = ROOT) {
  return MODULES.map((name) =>
    read(root, name)
      .replace(/^import [\s\S]*? from '\.\/[^']+';\n/gm, '')
      .replace(/^export /gm, '')
      // まとめた版にはWorkerのファイルがない。空にして、すぐ画面側の認識へ切り替えさせる
      .replaceAll('import.meta.url', "''"),
  ).join('\n');
}

export function bundleHtml(root = ROOT) {
  return fs
    .readFileSync(path.join(root, 'index.html'), 'utf8')
    .replace(/<link rel="stylesheet"[^>]*>/, () => `<style>\n${read(root, 'style.css')}</style>`)
    .replace(
      /<script type="module" src="[^"]*"><\/script>/,
      () => `<script type="module">\n${bundleScript(root)}</script>`,
    );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const output = process.argv[2] ?? path.join(ROOT, 'dist/desk-piano.html');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, bundleHtml());
}
