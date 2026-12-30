// 画面の部品の id は、ブラウザでは同じ名前の変数にもなる。AIの部品(MediaPipe)が使う名前と重なると、
// AIが読み込めなくなる(版32で id="dbg" が原因で起きた)。node test/ids.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const RESERVED =
  /^(dbg|out|err|log|print|printErr|abort|assert|quit_?|read_?|readAsync|readBinary|ready|run|run_|wasm.*|HEAP.*|Module.*|FS|GL|Browser|exports|require|module|process|define|custom_?dbg|_.*)$/i;
for (const file of ['index.html', 'diag.html']) {
  const html = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  const clash = ids.filter((id) => RESERVED.test(id));
  assert.deepEqual(clash, [], `${file} の id がAIの部品の名前と重なる: ${clash}`);
}
console.log('id の重なりなし');
