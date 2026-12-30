// 使い方: node test/score.mjs [リポジトリの場所]  模擬の手で条件ごとに採点する
// 得点 = 100 × 狙った鍵だけが鳴った回数 ÷ (叩いた回数 + 余分に鳴った回数 + 1分間に勝手に鳴った回数 + 空中の120打で鳴った回数)
import { execFile } from 'child_process';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
const dir = dirname(fileURLToPath(import.meta.url)),
  file = process.argv[2] ?? join(dir, '..');
const S = [
  ['標準', {}, '30', '1', 0.02],
  ['低いスマホ(直置き)', { HGT: 37, TILT: 5 }, '30', '1', 0.02],
  ['見下ろし', { HGT: 250, TILT: 45, DIST: 250 }, '30', '1', 0.02],
  ['スマホが斜め', { TILT: 25, YAW: 12 }, '30', '1', 0.02],
  ['片手', { HANDS: 1 }, '30', '1', 0.02],
  ['黒鍵', { BLACK: 1 }, '30', '1', 0.02],
  ['映像が逆さの表示', { NOFACE: 1 }, '30', '1', 0.02],
  ['黒鍵・逆さの表示', { NOFACE: 1, BLACK: 1 }, '30', '1', 0.02],
  ['弱い打鍵', { SOFT: 0.55 }, '30', '1', 0.02],
  ['隣の指がつられる', { CO: 0.55 }, '30', '1', 0.02],
  ['認識のぶれ大', { HARD: 3 }, '30', '2.5', 0.02],
  ['暗い(毎秒15枚)', {}, '15', '1.5', 0.02],
  ['手を時々見失う', {}, '30', '1', 0.2],
  ['速い連打(1秒に3回強)', { FAST: 0.5 }, '30', '1', 0.02],
  ['速い連打・暗い', { FAST: 0.6 }, '20', '1.5', 0.05],
  ['2D表示', { VIEW: 1 }, '30', '1', 0.02],
  ['関節の誤差が大', { HARD: 4, JN: 4 }, '30', '2', 0.02],
  ['2D表示・誤差大', { VIEW: 1, HARD: 4, JN: 4 }, '30', '2', 0.02],
  ['スタンド上向き 24°・荒い', { TILT: -24, HGT: 45, DIST: 260, HARD: 4, JN: 3 }, '16', '4', 0.1],
  [
    'スタンド上向き 18°・33cm',
    { TILT: -18, DIST: 330, HGT: 45, HARD: 4, JN: 3, STUBBORN: 1 },
    '16',
    '3',
    0.08,
  ],
  [
    'スタンド上向き 21°・30cm',
    { TILT: -21, DIST: 300, HGT: 45, HARD: 4, JN: 3, STUBBORN: 1 },
    '16',
    '3',
    0.08,
  ],
  [
    'スタンド上向き 24°・26cm',
    { TILT: -24, DIST: 260, HGT: 45, HARD: 4, JN: 3, STUBBORN: 1 },
    '16',
    '3',
    0.08,
  ],
  [
    'スタンド上向き 21°・明るい',
    { TILT: -21, DIST: 300, HGT: 45, HARD: 3, JN: 2, STUBBORN: 1 },
    '30',
    '2',
    0.04,
  ],
  [
    '限界外 27°・40cm',
    { TILT: -27, DIST: 400, HGT: 70, HARD: 3, JN: 2, STUBBORN: 1 },
    '20',
    '2',
    0.05,
  ],
  [
    'スタンド上向き 21°・狭い机',
    { TILT: -21, DIST: 300, HGT: 45, HARD: 3, JN: 2, STUBBORN: 1, SMALL: 1 },
    '20',
    '2',
    0.05,
  ],
  ['認識が荒い・遅い', { HARD: 4, JN: 3 }, '16', '4', 0.08],
  ['隣が遅れてつられる', { LAG: 140, CO: 0.55 }, '16', '2', 0.04],
  [
    '隣が遅れてつられる・上向き21°',
    { LAG: 140, CO: 0.55, TILT: -21, DIST: 300, HGT: 45, HARD: 3, JN: 2, STUBBORN: 1 },
    '16',
    '2',
    0.04,
  ],
  [
    'センサーなし・上向き21°',
    { TILT: -21, DIST: 300, HGT: 45, HARD: 3, JN: 2, STUBBORN: 1, SENSOR: 0, BODY: 1, LEAN: 0.35 },
    '16',
    '2',
    0.04,
  ],
  [
    'センサーなし・上向き21°・逆の誤差',
    {
      TILT: -21,
      DIST: 300,
      HGT: 45,
      HARD: 3,
      JN: 2,
      STUBBORN: 1,
      SENSOR: 0,
      BODY: 1,
      LEAN: -0.35,
      EYEZ: 540,
    },
    '16',
    '2',
    0.04,
  ],
  [
    'センサーなし・机がよく映る',
    { TILT: 10, HGT: 120, HARD: 3, JN: 2, SENSOR: 0, BODY: 1, LEAN: 0.2 },
    '16',
    '2',
    0.04,
  ],
  ['実測のつられ', { ENSLAVE: 1 }, '16', '2', 0.04],
  [
    '実測のつられ・スタンド上向き21°',
    { ENSLAVE: 1, TILT: -21, DIST: 300, HGT: 45, HARD: 3, JN: 2, STUBBORN: 1 },
    '16',
    '2',
    0.04,
  ],
  ['指を20mm浮かせて弾く', { HOVER: 20, HARD: 3, JN: 2 }, '16', '2', 0.04],
  ['指を30mm浮かせて弾く', { HOVER: 30, HARD: 3, JN: 2 }, '20', '2', 0.04],
  [
    '指を20mm浮かせて弾く・上向き21°',
    { HOVER: 20, TILT: -21, DIST: 300, HGT: 45, HARD: 3, JN: 2, STUBBORN: 1 },
    '16',
    '2',
    0.04,
  ],
  [
    '実機に近い・上向き20°',
    { ENSLAVE: 1, HARD: 3, JN: 2, STUBBORN: 1, REAL: 1.5, TILT: -20, DIST: 300, HGT: 45 },
    '18',
    '1.5',
    0.04,
  ],
  [
    '実機に近い・上向き20°・遠い',
    { ENSLAVE: 1, HARD: 3, JN: 2, STUBBORN: 1, REAL: 1.5, TILT: -20, DIST: 340, HGT: 45 },
    '18',
    '1.5',
    0.04,
  ],
  [
    '実機に近い・センサー3°ずれ',
    { ENSLAVE: 1, HARD: 3, JN: 2, STUBBORN: 1, REAL: 1.5, TILT: -20, DIST: 300, HGT: 45, TERR: 3 },
    '18',
    '1.5',
    0.04,
  ],
  [
    '実機に近い・上向き10°',
    { ENSLAVE: 1, HARD: 3, JN: 2, STUBBORN: 1, REAL: 1.5, TILT: -10, DIST: 300, HGT: 45 },
    '18',
    '1.5',
    0.04,
  ],
  [
    '実機に近い・垂直・弾く時に手を手前へ8cm',
    {
      ENSLAVE: 1,
      HARD: 3,
      JN: 2,
      STUBBORN: 1,
      REAL: 1.5,
      TILT: -1,
      DIST: 300,
      HGT: 60,
      SHIFTY: -80,
    },
    '18',
    '1.5',
    0.04,
  ],
  ['合わせでゆっくり叩く', { SLOWCAL: 1700, HARD: 3 }, '16', '2', 0.04],
  ['悪条件が重なる', { SOFT: 0.6, CO: 0.45, HARD: 3 }, '20', '2', 0.1],
];
const run = (e, f, n, seed, d) =>
  new Promise((ok) =>
    execFile(
      'node',
      [join(dir, 'sim.mjs'), file, f, n, seed, d],
      {
        env: {
          ...process.env,
          ...Object.fromEntries(Object.entries(e).map(([k, v]) => [k, String(v)])),
        },
      },
      (x, o) => {
        const l = o.split('\n').find((q) => q.startsWith('{"ok"'));
        ok(l ? JSON.parse(l) : null);
      },
    ),
  );
const only = process.env.ONLY?.split(',').map(Number);
if (only) S.splice(0, S.length, ...S.filter((_, i) => only.includes(i)));
let sum = 0;
for (const [name, e, f, n, d] of S) {
  const R = await Promise.all(
    (process.env.SEEDS ?? '1,2,3').split(',').map((k) => run(e, f, n, String(k), String(d))),
  );
  const v = R.map((q) =>
      q
        ? (100 * q.ok * 200) /
          (200 + q.extra * 200 + q.ghostPerMin + q.air.reduce((x, y) => x + y * 40, 0))
        : 0,
    ),
    a = v.reduce((x, y) => x + y) / R.length,
    av = (k) => ((100 * R.reduce((x, q) => x + (q?.[k] ?? 0), 0)) / R.length).toFixed(1);
  const air = [0, 1, 2]
    .map((i) => ((100 * R.reduce((x, q) => x + (q?.air?.[i] ?? 0), 0)) / R.length).toFixed(0))
    .join('/');
  sum += a;
  console.log(
    `${a.toFixed(0).padStart(4)}点  正解${av('ok')}% 違う鍵${av('wrong')}% 鳴らない${av('miss')}% 余分${av('extra')}% 遅れ${Math.round(R.reduce((x, q) => x + (q?.delayMs ?? 0), 0) / R.length)}ms  真下${av('underRate')}% 追従${av('follow')}%  空中25/45/80mmで鳴る${air}%  ${name}${R.some((q) => !q) ? ' (合わせ失敗あり)' : ''}`,
  );
}
console.log(`平均 ${(sum / S.length).toFixed(1)}点`);
