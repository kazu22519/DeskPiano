// 技法ごとに、狙った音がどれだけ出るかを測る。node test/techniques.mjs [リポジトリの場所]
// 出た: 狙った鍵が鳴った割合 余分: 狙っていない音の割合(狙った音の数に対して)
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = dirname(fileURLToPath(import.meta.url));
const root = process.argv[2] ?? join(dir, '..');
// [表示名, 種類, 次の音までのms]
const LIST = [
  ['1音ずつ(ゆっくり)', 'single', 700],
  ['親指だけで弾く', 'thumb', 700],
  ['2音の和音(片手)', 'chord2', 900],
  ['3音の和音(片手)', 'chord3', 900],
  ['4音の和音(片手)', 'chord4', 900],
  ['5音の和音(片手)', 'chord5', 900],
  ['オクターブ(親指と小指)', 'octave', 900],
  ['両手で同時に1音ずつ', 'hands2', 900],
  ['3か所同時(左1音+右2音)', 'three', 900],
  ['両手で3音ずつ(6音)', 'hands6', 900],
  ['両手で5音ずつ(10音)', 'hands10', 900],
  ['音階 毎秒2音', 'scale', 500],
  ['音階 毎秒4音', 'scale', 250],
  ['音階 毎秒6音', 'scale', 167],
  ['音階 毎秒8音', 'scale', 125],
  ['同じ指の連打 毎秒2回', 'repeat', 500],
  ['同じ指の連打 毎秒3回', 'repeat', 333],
  ['同じ指の連打 毎秒4回', 'repeat', 250],
  ['トリル 毎秒4音', 'trill', 250],
  ['トリル 毎秒6音', 'trill', 167],
  ['トリル 毎秒8音', 'trill', 125],
  ['トレモロ(親指と小指) 毎秒4音', 'tremolo', 250],
  ['アルベルティ・バス 毎秒4音', 'alberti', 250],
  ['スタッカート', 'staccato', 500],
  // ここから、音の強さ・長さや手の移動を見る試験。「出た」は、強弱の順やつながりまで正しかった割合
  ['強弱', 'dynamics', 700],
  ['レガート', 'legato', 500],
  ['低音を伸ばしながら旋律', 'bass', 500],
  ['アルペジオ(4音を80msずつ)', 'arpeggio', 1500],
  ['前打音(90ms)', 'grace', 800],
  ['モルデント(3音を120msずつ)', 'mordent', 1000],
  ['親指くぐりの音階 毎秒2音', 'thumbunder', 500],
  ['跳躍(5鍵)', 'leap', 900],
  ['手の交差', 'cross', 700],
  ['グリッサンド(8鍵を0.6秒)', 'gliss', 2500],
  ['手首で弾く3音の和音', 'wrist3', 1000],
  ['手首で弾く5音(クラスター)', 'cluster', 1000],
  ['両手を引いて戻してから1音', 'withdraw', 3500],
  ['手を置き直してから1音', 'rehop', 1400],
];
const only = process.env.ONLY?.split(',').map(Number);
const seeds = (process.env.SEEDS ?? '1,2').split(',');
const run = (tech, ioi, seed) =>
  new Promise((done) =>
    execFile(
      'node',
      [join(dir, 'sim.mjs'), root, process.env.FPS ?? '18', '1.5', seed, '.04'],
      {
        env: {
          ENSLAVE: '1',
          TILT: '-15',
          DIST: '300',
          HGT: '50',
          HARD: '2',
          JN: '2',
          STUBBORN: '1',
          REAL: '1',
          ...process.env,
          TECH: tech,
          IOI: String(ioi),
        },
      },
      (e, out) => {
        try {
          done(JSON.parse(out.trim().split('\n').at(-1)));
        } catch {
          done(null);
        }
      },
    ),
  );
let total = 0;
let shown = 0;
for (const [i, [name, tech, ioi]] of LIST.entries()) {
  if (only && !only.includes(i)) continue;
  const all = (await Promise.all(seeds.map((s) => run(tech, ioi, s)))).filter(Boolean);
  const mean = (k) => all.reduce((sum, q) => sum + q[k], 0) / all.length;
  const score = (100 * mean('hit')) / (1 + mean('extra'));
  total += score;
  shown++;
  console.log(
    `${score.toFixed(0).padStart(4)}点 出た${(100 * mean('hit')).toFixed(0).padStart(3)}% 余分${(100 * mean('extra')).toFixed(0).padStart(3)}% 遅れ${mean('late').toFixed(0)}ms ${name}`,
  );
}
console.log(`平均 ${(total / shown).toFixed(1)}点`);
