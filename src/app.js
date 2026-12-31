import {
  isSustainOn,
  playNote,
  releaseVoice,
  describeAudio,
  restartAudio,
  resumeAudio,
  startAudio,
  toggleSustain,
  watchAudio,
} from './audio.js';
import {
  applyHomography,
  deskAxes,
  dot,
  fitDeskNormal,
  homography,
  median,
  unit,
} from './geometry.js';
import { createHandTracker } from './hand-tracker.js';
import { createFlightLog } from './flight-log.js';
import { createDebugPanel } from './debug-panel.js';

const byId = (id) => document.getElementById(id);
const canvas = byId('c');
const ctx = canvas.getContext('2d');
const video = byId('v');
const CORNER_NAMES = ['左の手前', '右の手前', '右の奥', '左の奥'];
const KEYBOARD_CORNERS = [
  [0, 0],
  [8, 0],
  [8, 1],
  [0, 1],
]; // u: 白鍵番号, v: 手首側0 → 奥1
const whiteNotes = [60, 62, 64, 65, 67, 69, 71, 72];
const blackNotes = { 1: 61, 2: 63, 4: 66, 5: 68, 6: 70 };
const TIP_JOINTS = [4, 8, 12, 16, 20];
const BASE_JOINTS = [2, 5, 9, 13, 17];
const HAND_BONES = [
  [0, 1, 2, 3, 4],
  [0, 5, 6, 7, 8],
  [5, 9, 10, 11, 12],
  [9, 13, 14, 15, 16],
  [13, 17, 18, 19, 20],
  [0, 17],
];
let cornerPixels = [];
let pixelToKey = null;
let keyToPixel = null;
let handTracker;
let latestHands = []; // 最後に認識した手。描画は毎コマ、認識は結果が届いた時だけ進む
let faceLandmarker;
let frameCount = 0;
const handStates = new Map();
let nodBaseline = null;
let nodStartedAt = 0;
let lastNodAt = 0;
let averageLatency = 0;
function setKeyRange(two) {
  const oct = two ? 2 : 1;
  const root = two ? 48 : 60;
  whiteNotes.length = 0;
  for (const b in blackNotes) delete blackNotes[b];
  for (let o = 0; o < oct; o++) {
    [0, 2, 4, 5, 7, 9, 11].forEach((n) => whiteNotes.push(root + 12 * o + n));
    [
      [1, 1],
      [2, 3],
      [4, 6],
      [5, 8],
      [6, 10],
    ].forEach(([b, n]) => (blackNotes[b + 7 * o] = root + 12 * o + n));
  }
  whiteNotes.push(root + 12 * oct);
  KEYBOARD_CORNERS[1][0] = KEYBOARD_CORNERS[2][0] = whiteNotes.length;
}
const FRONT_LIMIT = -2.5; // 鍵の奥行(15cm)に対する割合
const BACK_LIMIT = 1.6;
const EDGE_KEYS = 1;
function noteAt(u, w) {
  // 浅い角度では前後の位置が10cm近く揺れ、机には鍵盤の縁の手ごたえもない。手前へ外れた指は白鍵として鳴らす
  if (w < FRONT_LIMIT || w > BACK_LIMIT || u < -EDGE_KEYS || u >= whiteNotes.length + EDGE_KEYS)
    return null;
  u = Math.min(whiteNotes.length - 0.01, Math.max(0, u));
  if (w > 0.37) {
    const b = Math.round(u);
    if (blackNotes[b] && Math.abs(u - b) < 0.29) return blackNotes[b];
  }
  return whiteNotes[u | 0];
}
// 比較の試験用: URLの ?sens=0.4 で、合わせの結果やつまみに関係なく感度を固定する
const fixedSens = Number(new URLSearchParams(globalThis.location?.search ?? '').get('sens'));
const sensitivity = () => (fixedSens >= 0.4 && fixedSens <= 3 ? fixedSens : +byId('sens').value);
const strikeThreshold = () => 0.09 / sensitivity(); // 打鍵とみなす下がり幅(手の大きさ比)
const isInFrame = (p) => p.x > 0.015 && p.x < 0.985 && p.y > 0.02 && p.y < 0.965; // 端で切れた指先は当てずっぽうになる
const isHandMeasurable = (lm) => hasEnoughJoints(lm);
// 指先・第一関節・第二関節の上下の動きの比。ぶれを減らすため、重みつきで1つにまとめる
const JOINT_GAINS = [1, 0.67, 0.37];
const JITTER_MARGIN = 3; // 揺れの何倍を超えたら打鍵とみなすか。大きくすると誤発音は減り、鳴り逃しが増える
// 上げてから下ろすまでの動きの量(しきい値×ms)がこれ以上なら、確かな打鍵とみなして深さの条件をゆるめる
const FULL_STROKE = 200;
const FULL_STROKE_EASE = 0.7;
const PALM_JOINTS = [5, 9, 13, 17];
// 打った指(行)につられて動く指(列)の深さの割合。実測の平均+標準偏差1つぶん(PMC5167409)。親指は測定がなく仮の値
const COUPLING = [
  [0, 0.35, 0.2, 0.15, 0.15],
  [0.35, 0, 0.3, 0.12, 0.07],
  [0.2, 0.36, 0, 0.55, 0.15],
  [0.15, 0.34, 0.67, 0, 0.52],
  [0.15, 0.13, 0.39, 0.93, 0],
];
const CHORD_WINDOW_MS = 130; // 和音の音は上手な人でも20〜50ms、最大100msほどずれる
const REBOUND = 0.5; // 同じ指の跳ね返り
// 合わせで1本ずつ叩いた時に測った、本人のつられ方。[打った指][つられた指]。測れなければ null
let ownCoupling = null;
const MIN_CHORD_RATIO = 0.85;
const SLOWEST_STROKE_S = 0.3; // 下ろすのにこれより長くかかる動きは、打鍵ではない
const BIG_CHORD_RATIO = 0.6;
// ゆっくり弾いている時は、この時間だけ待って指どうしを比べてから鳴らす。
// つられた隣の指が先に止まっても鳴らさないため。速く弾いている時は待たない
const SETTLE_WAIT_MS = 100;
const ALONE_MARGIN = 2; // ほかのどの指より、これだけ深ければ「1本だけ動いた」
const ALONE_JITTER = 4; // 指の揺れの、これだけ超えれば揺れではない
const SHALLOW_EASE = 0.7; // その時は、打鍵とみなす深さをここまで下げる
// URLに ?shallow=1 を付けた時だけ使う。CGの試験で、勝手な音が少し増える条件があるため、標準では切る
const isShallowMode = new URLSearchParams(globalThis.location?.search ?? '').get('shallow') === '1';
const MAX_CHORD_RATIO = 0.93;
// ほかの指が打った深さに対し、これより浅ければつられた動きとみなす
const echoRatio = (from, to) =>
  from === to
    ? REBOUND
    : Math.max(MIN_CHORD_RATIO, ownCoupling?.[from]?.[to] ?? COUPLING[from][to] + 0.05);
// 前の音を残すか。机では指を置いたままが普通なので、指が下りているだけでは「押さえている」と言えない。
// 指が2本以上離れ、音も3半音以上離れていれば、低音と旋律のような別の声部とみなして残す
const isHeldApart = (oldFinger, newFinger, oldNote, newNote) =>
  Math.abs(oldFinger - newFinger) >= 2 && Math.abs(oldNote - newNote) >= 3;
// 叩いた時のほかの指の動きから、つられ方の表を作る。回数が少ないので、隣どうし・離れた指どうしでまとめた値も使う
function learnCoupling(samples) {
  if (samples.length < 6) return null;
  const upper = (list) => {
    const sorted = [...list].sort((a, b) => a - b);
    return sorted[Math.floor((sorted.length - 1) * 0.75)];
  };
  const byGap = {};
  samples.forEach(({ from, to, ratio }) =>
    (byGap[Math.min(2, Math.abs(from - to))] ??= []).push(ratio),
  );
  const limit = (v) => Math.min(MAX_CHORD_RATIO, v * 1.05 + 0.05);
  return COUPLING.map((row, from) =>
    row.map((usual, to) => {
      const own = samples.filter((q) => q.from === from && q.to === to).map((q) => q.ratio);
      const near = byGap[Math.min(2, Math.abs(from - to))] ?? [];
      const pooled = near.length >= 4 ? upper(near) : usual;
      return limit(Math.max(pooled, own.length ? Math.max(...own) : 0, usual * 0.8));
    }),
  );
}
// 指先・第一関節・第二関節の動きは比例するので、最小二乗で1つの上下量にまとめる
// firstUsable: 映像の外の関節を除き、何番目から使うか
function combineJoints(values, f, firstUsable) {
  let sum = 0;
  let weight = 0;
  JOINT_GAINS.forEach((gain, k) => {
    if (k < firstUsable || (!f && k === 2) || values[k] === null) return;
    sum += gain * values[k];
    weight += gain * gain;
  });
  return weight ? { value: sum / weight, rough: 1 / Math.sqrt(weight) } : { value: 0, rough: 0 };
}
// 浮いた指は、カメラからは奥や隣の鍵の上に見える。高さのぶんだけ真下へ下ろした点を返す
function dropToDesk([x, y], height) {
  const D = contactPlane;
  const ray = pixelToRay(x, y);
  const k = dot(D.n, ray);
  if (k > -0.02) return [x, y];
  // 高さの見積もりがカメラの高さに近いと、行き先がカメラの足元や後ろまで飛ぶ
  height = Math.min(height, D.d * MAX_DROP_SHARE);
  const scale = (height - D.d) / k;
  return projectToPixel(ray.map((v, i) => v * scale - D.n[i] * height));
}
const MAX_DROP_SHARE = 0.25; // カメラの高さに対し、これより上へは直さない
const GROUNDED_MM = 6; // これより低ければ机に着いているとみなす
let fingerSpread = {}; // 手と指ごとの、掌からの横のずれ(鍵の数)。手を一瞬見失っても引き継ぐ
const SPREAD_RATE = 0.04;
const SPREAD_JUMP = 0.6;
const HELD_CREEP = 0.025;
// 手首で弾く和音: ふだんの高さからこれより上がっていない指を鳴らし、残りはこれより上がっていること
const PALM_NOISE_MARGIN = 10; // 掌のぶれの何倍を超えたら、手ごと下ろしたとみなすか
const WRIST_LOW = 0.07;
const SWEEP_RAISED = 0.08; // グリッサンドと見なすための、ほかの指の上げ方
const SWEEP_START = 1.6; // これだけ(鍵の数)すべったら鳴らし始める
const SWEEP_SPEED = 5; // 鍵/秒
const SWEEP_STEP_MIN = 0.2; // 1コマで動く鍵の数の下限と上限。上限を超えるのは認識の飛び
const SWEEP_STEP_MAX = 2;

const WRIST_RAISED = 0.13;
const HAND_DEADBAND = 0.6;
const STRAY_KEYS = 1; // 着いた位置と普段の位置が、鍵の数でこれより離れたら見まちがいとみなす
const TOO_DEEP = 2.5; // 普段の打鍵の何倍を超えたら、打鍵ではないとみなすか
const UPSET_MS = 400; // 深すぎる動きの後、両手ともこの間は鳴らさない
let upsetAt = -1e9;
const HAND_REACH_KEYS = 6; // 掌の中心から指先が届く幅(白鍵の数、約14cm)
const KEY_SLACK = 0.2;
const KEY_TRUST = 2.5; // 着いた指先の見えた位置と、掌から求めた位置の差がこの鍵数までなら、揺れの小さい掌の方を使う
// 掌の横位置(鍵の数)。奥行きは揺れが大きいので、別にゆっくり平均して使う
function palmKeyPosition(S, lm, palmAt) {
  const key = deskPlane?.key;
  if (!key) return 0;
  const solid = fitHandToCamera(lm);
  if (solid) {
    const depth = PALM_JOINTS.reduce((sum, j) => sum + solid[j][2], solid[0][2]) / 5;
    S.depth = S.depth === undefined ? depth : S.depth + (depth - S.depth) * 0.1;
  }
  if (!S.depth) return 0;
  const at = pixelToRay(...palmAt).map((v) => v * S.depth);
  return (dot(at, deskPlane.ux) - key.first) / key.w;
}
// 指でなく手首や腕で弾く和音は、指が掌に対して動かない。掌ごと上がって、すばやく下りて止まった時に、下りた量を返す
function findPalmDrop(S, t, v) {
  S.falls = (S.falls ?? []).filter((q) => t - q.t < 900);
  const all = S.falls;
  const last = all.at(-1);
  all.push({ t, v, speed: last ? (v - last.v) / Math.max(0.008, (t - last.t) / 1000) : 0 });
  let top = all.length - 1;
  for (let i = top; i >= 0 && t - all[i].t < 320; i--) if (all[i].v < all[top].v) top = i;
  const drop = v - all[top].v;
  // 認識が荒い時は、掌の位置の細かいぶれを下ろした動きと間違えないよう、必要な量を増やす
  if (all.length > 2) {
    const [a, b, c] = all.slice(-3).map((q) => q.v);
    S.palmNoise =
      (S.palmNoise ?? 0) + (Math.min(0.2, Math.abs(b - (a + c) / 2)) - (S.palmNoise ?? 0)) * 0.05;
  }
  if (drop < Math.max(0.18, (S.palmNoise ?? 0) * PALM_NOISE_MARGIN)) return 0;
  // 上げる前も、同じくらい低い所にあったか(初めて手を置いた時は鳴らさない)
  if (!all.slice(0, top).some((q) => q.v - all[top].v > drop * 0.6)) return 0;
  const peak = Math.max(...all.slice(top).map((q) => q.speed));
  if (peak * SLOWEST_STROKE_S < drop || all.at(-1).speed > peak * 0.45) return 0;
  S.falls = [];
  return drop;
}
// グリッサンド: 1本だけ下ろし、ほかの指を上げたまま、すばやく横へすべらせた時に、通った白鍵を順に鳴らす。
// 指を全部つけたまますべらせるのは、手の置き直しと見分けられないので鳴らさない。すべっている間は true を返す
function sweepKeys(S, low, above, P, t, hand) {
  const f = low[0];
  const isShaped = low.length === 1 && above.filter((v) => v > SWEEP_RAISED).length >= 3;
  if (!isShaped || S.use[f] > 0 || S.sweep?.f !== f) {
    S.sweep = isShaped ? { f, at: [], next: null } : null;
    if (!isShaped) return false;
  }
  const { at } = S.sweep;
  const [u] = applyHomography(pixelToKey, ...P[TIP_JOINTS[f]]);
  at.push({ t, u });
  while (t - at[0].t > 260) at.shift();
  const moved = u - at[0].u;
  const way = Math.sign(moved);
  // 一度すべり始めたら、終わりぎわに遅くなっても最後の鍵まで鳴らす
  const isSweeping =
    S.sweep.way === way
      ? Math.abs(moved) > 0.6
      : Math.abs(moved) > SWEEP_START && Math.abs(moved) / ((t - at[0].t) / 1000) > SWEEP_SPEED;
  // 始める時は、直近の2コマとも同じ向きに少しずつ動いていることを求める。
  // 認識の位置が1コマで飛んだだけでは鳴らさない
  const steps = at
    .slice(-3)
    .map((q, i, l) => (i ? (q.u - l[i - 1].u) * way : 0))
    .slice(1);
  const isSteady =
    steps.length === 2 && steps.every((d) => d > SWEEP_STEP_MIN && d < SWEEP_STEP_MAX);
  // 打って鳴らした指が、そのまますべり出した時だけ始める。浮いた手が動いた時に鳴らないため
  if (!isSweeping || (!S.sweep.way && (!S.fingers[f].voice || !isSteady))) {
    if (S.sweep.way) S.sweep = { f, at: [{ t, u }], next: null };
    return false;
  }
  const here = Math.floor(u);
  if (S.sweep.way !== way) {
    S.sweep.way = way;
    S.sweep.steps = steps.map((d) => d.toFixed(1)).join('/'); // 誤判定を調べるための、1コマごとの動き(鍵)
    S.sweep.next = Math.floor(at[0].u) + way; // 動き始めた鍵は、打った時に鳴っている
  }
  const s = S.fingers[f];
  s.cand = null;
  S.fingers.forEach((o, k) => k !== f && (o.returnsBy = t + 900)); // すべり終えて下ろす指は、打鍵と数えない
  let wait = 0;
  for (let k = S.sweep.next; (here - k) * way >= 0; k += way) {
    const m = whiteNotes[k];
    S.sweep.next = k + way;
    if (m === undefined) continue;
    if (s.voice) releaseVoice(s.voice, wait);
    exam?.log.push({ t, side: examSide(hand), f, m, u, how: `すべり${S.sweep.steps}` });
    s.voice = playNote(m, 0.4, wait);
    s.startedAt = t;
    wait += 0.03;
  }
  return true;
}
let viewShift = {}; // 手と指ごとの、立体の位置と画面での位置の差(鍵の数)
function detectStrikes(lm, hand, t, seen) {
  const P = lm.map((p) => [p.x * canvas.width, p.y * canvas.height]);
  const now = Math.max(
    Math.hypot(P[9][0] - P[0][0], P[9][1] - P[0][1]),
    1.35 * Math.hypot(P[5][0] - P[17][0], P[5][1] - P[17][1]),
  );
  let S = handStates.get(hand);
  if (!S)
    handStates.set(
      hand,
      (S = {
        hist: [],
        size: now,
        lock: 0,
        w: P[0],
        fingers: TIP_JOINTS.map(() => ({ voice: null, low: 0, drop: 0, cand: null, shown: null })),
      }),
    );
  seen.add(hand);
  // 採点の記録用: 手首が直前0.3秒でどれだけ動いたかと、手が認識され始めた時刻
  S.bornAt ??= t;
  S.trail = [...(S.trail ?? []).filter((q) => t - q.t <= 300), { t, p: P[0] }];
  if (S.hist.length && t - S.hist.at(-1).t > Math.max(130, averageFrameMs * 3.5)) {
    S.hist = [];
    S.fingers.forEach((s) => (s.cand = null));
  }
  S.size += (now - S.size) * 0.1;
  S.w = P[0]; // 大きさは急に変わらないので、ならして使う
  // 使う関節が変わったら測り直す
  S.use ??= [0, 0, 0, 0, 0];
  S.back ??= [0, 0, 0, 0, 0];
  TIP_JOINTS.forEach((i, f) => {
    const best =
      [0, 1, 2].find((k) => !lm[i - k].cut && lm[i - k].y < (k < S.use[f] ? 0.94 : 1)) ?? 3;
    if (best > S.use[f]) {
      // 指先が映像の外へ出た。それまでの動きも残った関節で測り直し、打鍵の途中でも続ける
      S.use[f] = best;
      S.back[f] = 0;
      const s = S.fingers[f];
      const last = S.hist.at(-1);
      const before = last?.y[f];
      S.hist.forEach((q) => (q.y[f] = combineJoints(q.joints[f], f, best).value));
      if (last && s.rest !== undefined) s.rest += last.y[f] - before;
      if (last) s.low += last.y[f] - before;
    } else if (best < S.use[f] && t - (S.back[f] ||= t) > 700) {
      S.use[f] = best;
      S.back[f] = 0;
      S.hist = [];
      S.fingers.forEach((s) => (s.cand = null));
    } else if (best === S.use[f]) S.back[f] = 0;
  });
  // 基準は付け根1点でなく掌の4点。その指の付け根とのずれは、手の傾きに合わせてゆっくり追う
  const palm = (project) => PALM_JOINTS.reduce((sum, j) => sum + project(P[j]), 0) / 4;
  const joints = [];
  const roughness = []; // 使える関節が少ない指ほど大きい。0なら測れていない
  const y = TIP_JOINTS.map((i, f) => {
    const [a, b] = pressDirection(P[i]);
    const dotDown = (p) => (p[0] * a + p[1] * b) / S.size;
    const own = dotDown(P[BASE_JOINTS[f]]) - palm(dotDown);
    S.offset ??= [];
    S.offset[f] = S.offset[f] === undefined ? own : S.offset[f] + (own - S.offset[f]) * 0.15;
    const base = palm(dotDown) + S.offset[f];
    joints[f] = JOINT_GAINS.map((_, k) => (lm[i - k].cut ? null : dotDown(P[i - k]) - base));
    const { value, rough } = combineJoints(joints[f], f, S.use[f]);
    roughness[f] = rough;
    return value;
  });
  // 手の動きは、ぶれやすい手首1点でなく掌の5点の平均で見る
  const palmAt = [0, 1].map((k) => [0, ...PALM_JOINTS].reduce((sum, j) => sum + P[j][k], 0) / 5);
  const z = fingertipHeights(lm);
  const level = z && (z.palm + median(z.slice(1))) / 2;
  // 止まっている掌の高さは変わらないので、長めに集めて奥行きの揺れを減らす
  S.levels ??= [];
  if (level != null) S.levels.push({ t, level, tips: median(z.slice(1)), palm: z.palm });
  while (S.levels.length && t - S.levels[0].t > 800) S.levels.shift();
  S.hist.push({ t, y, joints, level, w: palmAt, tip: TIP_JOINTS.map((i) => P[i]) });
  while (t - S.hist[0].t > Math.max(260, averageFrameMs * 5.5)) S.hist.shift();
  const palmPress = pressDirection(P[9]);
  const fall = findPalmDrop(S, t, palm((p) => p[0] * palmPress[0] + p[1] * palmPress[1]) / S.size);
  const h = S.hist;
  const n = h.length;
  if (n < 3) return;
  const old = h.find((q) => t - q.t <= 110);
  // 手を動かしたら、古い高さは使わない
  const slide = Math.hypot(palmAt[0] - old.w[0], palmAt[1] - old.w[1]) / S.size;
  const calm = slide < 0.16;
  // 跳躍して着いた直後にも鳴らせるよう、打鍵の判定では、今まさに手が動いているかだけを見る
  const lastPalm = S.hist.at(-2);
  const step = lastPalm
    ? Math.hypot(palmAt[0] - lastPalm.w[0], palmAt[1] - lastPalm.w[1]) /
      S.size /
      Math.max(0.5, (t - lastPalm.t) / 55)
    : 0;
  const isSettled = calm || step < 0.12;
  const meanLevel = (k) => S.levels.reduce((sum, q) => sum + q[k], 0) / S.levels.length;
  if (!calm) S.levels = S.levels.filter((q) => t - q.t <= 260);
  // 各指が直近の一番高い所からどれだけ下りたか。手全体の動きは、掌を基準にしているので入らない
  const topAt = []; // 一番高かった時刻。つられた動きか、別の打鍵かを見分けるのに使う
  const drop = y.map((_, f) => {
    // 音を止めた後の動きだけを見る。前の打鍵から机へ戻る途中の指を、次の打鍵と数えないため
    const from = S.fingers[f].silencedAt ?? -1e9;
    let top = n - 1;
    for (let i = n - 2; i >= 0 && h[i].t >= from; i--) if (h[i].y[f] < h[top].y[f]) top = i;
    topAt[f] = h[top].t;
    return h[n - 1].y[f] - h[top].y[f];
  });
  // 速く弾いているか: 直近0.9秒に、別々に始まった音が2つ以上あり、最後の音から間もない
  const onsets = (S.recent ?? []).filter((q, i, all) => !i || q.t - all[i - 1].t > 90);
  const isFast =
    onsets.length >= 2 && t - onsets.at(-1).t < 350 && onsets.at(-1).t - onsets.at(-2).t < 420;
  // つられた指は、打った指とほぼ同時に上がって下りる。頂点の時刻が離れていれば、自分で動いた指
  const coupling = (from, to, fromTopAt) =>
    from !== to && isFast && Math.abs(topAt[to] - fromTopAt) > 90 ? 0.5 : echoRatio(from, to);
  const speed = y.map((v, f) => (v - h[n - 2].y[f]) / Math.max(0.008, (t - h[n - 2].t) / 1000));
  // 揺れの大きさ: どの指にも共通する細かい上下(打鍵は1本だけなので中央値には出ない)
  const wobble = y
    .map((v, f) => roughness[f] && Math.abs(h[n - 2].y[f] - (v + h[n - 3].y[f]) / 2) / roughness[f])
    .filter((_, f) => roughness[f]);
  if (wobble.length > 1) {
    const j = median(wobble);
    S.jit = S.jit === undefined ? j : S.jit + (j - S.jit) * 0.08;
  }
  const inside = S.use.map((k) => k < 3);
  const seenTips = hasEnoughJoints(lm) ? inside.filter(Boolean).length : 0;
  // 直近でいつもの高さからどれだけ上げたか。つられた指は、打つ指より先に着くことがあるので、深さでなくこれで比べる
  const raised = y.map((_, f) =>
    Math.max(0, (S.fingers[f].rest ?? y[f]) - Math.min(...h.map((q) => q.y[f]))),
  );
  const isLeading = (f) =>
    raised.every((r, o) => o === f || !roughness[o] || raised[f] >= r * coupling(o, f, topAt[o]));
  const needOf = (f) =>
    Math.max(strikeThreshold(), (S.jit ?? 0) * JITTER_MARGIN * (roughness[f] || 1));
  const hits = [];
  if (calibration) {
    const m = Math.max(...drop.slice(1));
    if (calm) {
      calibration.v.push({ t, hand, m });
      if (calibration.step === 2) recordCalibrationTap(m, hand);
    }
    if (
      calibration.step === 2 &&
      calm &&
      m > Math.max(0.08, calibration.noise * 1.6) &&
      t - scanView.hits[1] > 250
    ) {
      scanView.hits[0]++;
      scanView.hits[1] = t;
    }
  }
  const k3 = keyPositionsFrom3d(lm);
  const palmU = palmKeyPosition(S, lm, palmAt);
  // じっとしているつもりでも手は少しずつ動く。鍵の半分弱までは動かなかったことにし、超えたら一気に合わせる
  S.path = [...(S.path ?? []).slice(-3), palmU];
  if (Math.abs(palmU - (S.heldU ?? Infinity)) > HAND_DEADBAND) {
    S.away = (S.away ?? 0) + 1;
    if (S.away >= 2) S.isMoving = true;
  } else S.away = 0;
  if (S.isMoving || S.heldU === undefined) S.heldU = palmU;
  // 動き終わるまで追い続ける。途中で止めると、残りの動きが無視される
  if (S.isMoving && S.path.length === 4 && Math.max(...S.path) - Math.min(...S.path) < 0.2) {
    S.isMoving = false;
    S.heldU = S.path.reduce((a, b) => a + b) / 4;
  }
  // 無視したずれが残り続けないよう、止まっている間に少しずつ本当の位置へ寄せる
  if (!S.isMoving) S.heldU += (palmU - S.heldU) * HELD_CREEP;
  const { heldU } = S;
  S.fingers.forEach((s, f) => {
    const need = needOf(f);
    // 打つ前に上げた指は、浅い角度では別の鍵の上に見える。いつもの高さから上げている間は鍵を変えない
    if (!calm || s.rest === undefined) s.rest = y[f];
    else s.rest += (y[f] - s.rest) * (y[f] > s.rest ? 0.3 : 0.04);
    // 手ごと動いても忘れない、ふだんの指の高さ。手首で弾く和音で、下ろした指と上げている指を見分ける
    if (calm)
      s.usual = (s.usual ?? y[f]) + (y[f] - (s.usual ?? y[f])) * (y[f] > s.usual ? 0.2 : 0.01);
    const isRaised = y[f] < s.rest - need * 0.5;
    const isResting = !isRaised && (drop[f] < need * 0.6 || !!s.voice);
    if (z && S.levels.length) {
      const height = z[f] - level + meanLevel('level');
      s.height = (s.height ?? height) + (height - (s.height ?? height)) * 0.35;
    } else s.height = 0;
    // 止まっている時の高さ。机に置いて構える人なら0付近、浮かせて構える人なら大きくなる
    if (z && isResting && calm) {
      const height = z[f] - level + meanLevel('level');
      s.restHeight = (s.restHeight ?? height) + (height - (s.restHeight ?? height)) * 0.08;
    }
    // 鳴らしている指は机に着いている。高さのならしが遅れて、浮いて見えるのを防ぐ
    const isAloft = s.height > GROUNDED_MM && !s.voice;
    const foot = isAloft ? dropToDesk(P[TIP_JOINTS[f]], Math.min(60, s.height)) : P[TIP_JOINTS[f]];
    let [u, w] = applyHomography(pixelToKey, ...foot);
    // 下ろすと映像の外に出る指は、浮いている間から映像の外の指と同じに扱う
    const reach = foot[1] / canvas.height;
    s.isLandingHidden = isAloft && reach > (s.isLandingHidden ? 0.9 : 0.95);
    // 机が水平線に近く写ると、画面の位置を机へ戻す計算が発散して、鍵盤の何倍も先になる。
    // 掌から手が届かない位置は信じず、手の形(立体)から求める
    const isImpossible = !!k3 && Math.abs(u - palmU) > HAND_REACH_KEYS;
    const isHidden = S.use[f] > 0 || (s.isLandingHidden && !!k3) || isImpossible;
    s.at = null;
    // 立体の位置は安定しているが、机の傾きの推定がずれると、画面で指の下に見える鍵とずれる。
    // 画面での位置との差をゆっくり平均して足す
    const shift = (viewShift[handSide(lm) * 5 + f] ??= { sum: 0, count: 0 });
    if (k3 && isResting && calm && s.height <= GROUNDED_MM && Math.abs(u - k3[f][0]) < 4)
      shift.sum += (u - k3[f][0] - shift.sum) * Math.max(0.03, 1 / ++shift.count);
    // 指の横位置 = 掌の位置(速く追う) + 掌からのずれ(ゆっくり平均)。
    // 掌は5点の平均なので揺れが小さい。指1本の揺れで隣の鍵に移るのを防ぎ、手ごと動かした時は遅れずに付いていく
    const seenU = isHidden && k3 ? k3[f][0] + shift.sum : u;
    const spread = (fingerSpread[handSide(lm) * 5 + f] ??= {
      mean: seenU - palmU,
      count: 0,
      far: 0,
    });
    if (isResting && calm) {
      const gap = seenU - palmU - spread.mean;
      // 指を広げた時は、ずれが続いてから測り直す
      spread.far = Math.abs(gap) > SPREAD_JUMP ? spread.far + 1 : 0;
      if (spread.far >= 4) spread.count = spread.far = 0;
      spread.mean += gap * Math.max(SPREAD_RATE, 1 / ++spread.count);
    }
    let steadyU = heldU + spread.mean;
    // 掌の奥行きを見誤ると、掌から求めた位置だけが大きく飛ぶ。見えている指先から離れすぎたら指先に合わせ直す
    if (!isHidden && isResting) s.seenUs = [...(s.seenUs ?? []).slice(-4), u];
    const seenMiddle = s.seenUs?.length >= 3 && !isHidden ? median(s.seenUs) : steadyU;
    if (Math.abs(seenMiddle - steadyU) > KEY_TRUST) {
      spread.mean = seenMiddle - heldU;
      spread.count = 1;
      steadyU = seenMiddle;
    }
    if (isHidden) {
      u = steadyU;
      w = 0.2; // 奥行きは分からないので白鍵として扱う
      s.at = [u, w];
    } else {
      s.w = s.w === undefined || Math.abs(w - s.w) > 0.12 ? w : s.w + (w - s.w) * 0.25;
    }
    s.steadyU = steadyU;
    s.uw = [steadyU, isHidden ? w : s.w];
    // 打鍵で下りている間は、見えている鍵を変えない
    if (!calm || isResting || s.shown == null) s.shown = stickToKey(s.shown, ...s.uw, KEY_SLACK);
    if (s.voice?.done) {
      s.voice = null; // 音が消えたら、指を置いたままでも鍵を戻す
      s.silencedAt = t;
    }
    if (s.voice) {
      if (y[f] < s.low - Math.max(0.05, s.drop * 0.45) || noteAt(u, w) === null) {
        releaseVoice(s.voice);
        s.voice = null;
        s.freed = t;
      } else s.low += (Math.max(s.low, y[f]) - s.low) * 0.3;
      return;
    }
    if (calibration && calibration.step !== 2) return;
    // 直前に鳴らした指につられた浅い動きを除く。つられは打鍵とほぼ同時なので、すぐ元のしきい値へ戻す
    const echo = Math.max(
      0,
      ...(S.recent ?? []).map((q) => {
        const since = t - q.t;
        const hold = q.f === f ? 200 : 120;
        return since > hold + 150
          ? 0
          : q.drop * coupling(q.f, f, q.topAt) * (1 - Math.max(0, since - hold) / 150);
      }),
    );
    const base = need;
    const min = Math.max(base, echo);
    // 上げてから下ろすまでの動き全体の量(高さ×時間)。1コマの跳ねは小さく、本物の打鍵は大きい
    let area = 0;
    for (let i = 1; i < n; i++)
      area += Math.max(0, s.rest - h[i].y[f]) * Math.min(120, h[i].t - h[i - 1].t);
    const isFull = area > min * FULL_STROKE;
    // 浅い打鍵への対応(試用)。揺れはふつう何本もの指に同時に出るので、1本だけがはっきり、
    // 揺れより大きく動いた時は、浅くても打鍵とみなす
    const isShallow =
      isShallowMode &&
      drop.every((d, o) => o === f || !roughness[o] || drop[f] > d * ALONE_MARGIN) &&
      drop[f] > (S.jit ?? 0) * ALONE_JITTER * (roughness[f] || 1);
    const ratio = isShallow ? SHALLOW_EASE : isFull ? FULL_STROKE_EASE : 1;
    if (!inside[f] || seenTips < 3) traceStrike(hand, f, 1, '関節が見えない');
    else if (drop[f] < min * ratio)
      traceStrike(hand, f, 2, '動きが浅い', Math.round((100 * drop[f]) / (min * ratio)), '%');
    else if (!isSettled) traceStrike(hand, f, 3, '手が動いた扱い');
    else traceStrike(hand, f, 4, '止まる前に終わった');
    // 手首の和音で上げていた指は、一度おりるまで打鍵と数えない
    if (s.returnsBy > t && y[f] > s.usual - 0.03) s.returnsBy = Math.min(s.returnsBy, t + 60);
    if (
      s.returnsBy > t ||
      !inside[f] ||
      seenTips < 3 ||
      !isSettled ||
      drop[f] < min * ratio ||
      t - (s.freed ?? -1e9) < 60
    ) {
      s.cand = null;
      return;
    }
    s.cand ??= { t, peak: 0, pos: [], z: [], drop: 0 };
    s.cand.peak = Math.max(s.cand.peak, speed[f]);
    if (drop[f] > s.cand.drop) s.cand.topAt = topAt[f];
    s.cand.drop = Math.max(s.cand.drop, drop[f]);
    // 上げた指が、いつもの高さの近くまで戻ったら着いたとみなす。止まるのを待つと1コマ以上遅れ、速い曲に間に合わない
    const raisedBy = raised[f];
    // 止まるのを待たずに鳴らすと、つられた指の誤発音が増える。速く弾いている間だけにする
    const isBack = isFast && raisedBy > need && y[f] > s.rest - raisedBy * 0.25;
    if (isBack || speed[f] < Math.max(0.35, s.cand.peak * 0.45)) {
      const height = z ? z[f] - level + meanLevel('level') : 0;
      if (z) s.cand.z.push(height);
      // もう離れかけている指は、真下の机の位置に直してから鍵を決める
      const tip = P[TIP_JOINTS[f]];
      s.cand.pos.push(
        height > GROUNDED_MM && contactPlane ? dropToDesk(tip, Math.min(40, height)) : tip,
      );
      // 普段机に置いている指が、その高さの近くまで戻ったなら、途中のコマで机に触れている
      s.cand.touched ||= y[f] > s.rest - raisedBy * 0.35;
    } // 止まってからの位置だけで鍵を決める
    if (
      s.cand.pos.length &&
      ((isBack && s.cand.drop > base * 1.5 && isLeading(f)) ||
        t - s.cand.t >
          (!isFast
            ? SETTLE_WAIT_MS
            : s.cand.pos.length > 1
              ? 25
              : Math.min(60, averageFrameMs * 0.9)))
    )
      hits.push({ s, f });
  });
  // ふだんの高さから、どれだけ上げているか
  const above = S.fingers.map((s, f) => (s.usual ?? y[f]) - y[f]);
  const low = [0, 1, 2, 3, 4].filter((f) => inside[f] && above[f] < WRIST_LOW);
  if (!calibration && isChordMode && seenTips >= 3 && sweepKeys(S, low, above, P, t, hand)) return;
  if (fall && !calibration && isChordMode) {
    // 下ろした指と上げている指が、はっきり2組に分かれる時だけ鳴らす。
    // 5本とも下りているのは、手を置き直しただけのことが多いので鳴らさない
    // 横へ動きながら下ろした時は、指1本ずつの判定にまかせる
    const isTravelling = Math.max(...S.path) - Math.min(...S.path) > 0.8;
    const isShaped = above.every((v, f) => low.includes(f) || v > WRIST_RAISED);
    // 1音ずつの打鍵と同じく、机に着いていない手では鳴らさない
    const usualHeight = contactProfile?.hover?.[handSide(lm)];
    const lowHeight = z && low.length ? median(low.map((f) => z[f])) : null;
    const isOnDesk =
      !contactPlane ||
      (lowHeight !== null &&
        lowHeight <= contactTolerance() &&
        !isFloating(usualHeight, median(z.slice(1)), z.palm));
    if (
      seenTips >= 3 &&
      low.length > 1 &&
      low.length < 5 &&
      isShaped &&
      !isTravelling &&
      isOnDesk
    ) {
      S.wristAt = t;
      S.fingers.forEach((s, f) => (s.returnsBy = low.includes(f) ? 0 : t + 900));
      for (const f of low) {
        const s = S.fingers[f];
        const seen = applyHomography(pixelToKey, ...P[TIP_JOINTS[f]]);
        // 手が下りた直後は掌の位置が遅れるので、見えている指先で鍵を決める
        const u = S.use[f] > 0 || !s.uw ? s.uw?.[0] : seen[0];
        const m = u === undefined ? null : stickToKey(null, u, s.uw[1], 0.6);
        s.cand = null;
        if (m === null || (s.voice && t - s.startedAt < 200)) continue;
        if (s.voice) releaseVoice(s.voice);
        exam?.log.push({ t, side: examSide(hand), f, m, u, how: '手首' });
        s.startedAt = t;
        s.voice = playNote(m, Math.min(1, fall / 0.5));
        s.low = y[f];
        s.drop = needOf(f) * 2;
      }
    }
    S.fallAt = t;
  }
  if (t - (S.wristAt ?? -1e9) < 250) return;
  // 手を置いた直後は、着いた勢いで指がゆれる。はっきり振り下ろした指だけを打鍵とみなす
  if (t - (S.fallAt ?? -1e9) < 250)
    for (let i = hits.length - 1; i >= 0; i--)
      if (drop[hits[i].f] < needOf(hits[i].f) * 1.5) hits.splice(i, 1);
  if (hits.length && (!calibration || t - S.lock > 150)) {
    // つられて動いた指が先に止まっても鳴らさない。まだ下りている途中の指とも深さを比べる
    if (calibration) {
      const best = Math.max(...drop);
      const x = hits.find((x) => drop[x.f] >= best * 0.999);
      if (x) {
        if (x.s.cand.z.length) {
          ((calibration.z ??= {})[handSide(lm) * 5 + x.f] ??= []).push(median(x.s.cand.z));
          for (let o = 1; o < 5; o++)
            if (o !== x.f && roughness[o])
              (calibration.coupling ??= []).push({
                from: x.f,
                to: o,
                ratio: Math.max(0, raised[o]) / Math.max(raised[x.f], 1e-6),
              });
          ((calibration.hover ??= {})[handSide(lm)] ??= []).push([
            meanLevel('tips'),
            meanLevel('palm'),
          ]);
        }
        S.lock = t;
        S.fingers.forEach((s) => (s.cand = null));
      }
      return;
    }
    // そっと下ろした指は鳴らさない(本物のピアノも同じ)。離した指を机へ戻す動きを、打鍵と数えないため
    const landed = hits.filter((x) => {
      const isStruck = x.s.cand.peak * SLOWEST_STROKE_S > x.s.cand.drop;
      if (!isStruck) traceStrike(hand, x.f, 5, 'ゆっくり下ろした');
      return isStruck;
    });
    // 同時に動いている指どうしで比べ、つられただけの浅い指を除く。残りは和音としてすべて鳴らす
    const depthOf = (f) => Math.max(drop[f], S.fingers[f].cand?.drop ?? 0);
    // つられるのは打った指の両隣くらいまで。4本以上がそろって深く動いたら和音とみなし、条件をゆるめる
    const deepest = Math.max(...S.fingers.map((_, o) => depthOf(o)));
    const isBigChord =
      S.fingers.filter((_, o) => roughness[o] && depthOf(o) >= deepest * BIG_CHORD_RATIO).length >=
      4;
    const pick = landed.filter((x) => {
      // 普段の打鍵よりはるかに深い動きは、手を引いたり、認識が別の形に飛んだりしたもの
      // 片手を引く時は、もう片方も動いていることが多いので、両手とも少し待つ
      if (tapDepth && drop[x.f] > tapDepth * TOO_DEEP) upsetAt = t;
      if (t - upsetAt < UPSET_MS) {
        traceStrike(hand, x.f, 5, '深すぎる');
        return false;
      }
      const isReal = S.fingers.every(
        (_, o) =>
          o === x.f ||
          depthOf(x.f) >=
            depthOf(o) *
              (isBigChord
                ? BIG_CHORD_RATIO
                : coupling(o, x.f, S.fingers[o].cand?.topAt ?? topAt[o])),
      );
      if (!isReal) traceStrike(hand, x.f, 5, 'ほかの指のほうが深い');
      return isReal;
    });
    // 「単音だけ」の時は、一番深い指だけを、間をあけて鳴らす
    const onlyOne = pick
      .sort((p, q) => depthOf(q.f) - depthOf(p.f))
      .slice(0, t - S.lock > 150 ? 1 : 0);
    for (const { s, f } of isChordMode ? pick : onlyOne) {
      S.lock = t;
      let [landedU, w] =
        s.at ??
        applyHomography(
          pixelToKey,
          median(s.cand.pos.map((p) => p[0])),
          median(s.cand.pos.map((p) => p[1])),
        );
      // 打った瞬間の位置だけが発散することもある。手が届かない値なら、直前の位置を使う
      if (deskPlane?.key && Math.abs(landedU - s.steadyU) > HAND_REACH_KEYS) [landedU, w] = s.uw;
      const u = Math.abs(landedU - s.steadyU) < KEY_TRUST ? s.steadyU : landedU;
      const measured = s.cand.z.length ? median(s.cand.z) : null;
      const height =
        measured !== null && s.cand.touched && s.restHeight !== undefined
          ? Math.min(measured, s.restHeight)
          : measured;
      if (contactPlane) {
        if (height === null || height > contactTolerance()) {
          traceStrike(hand, f, 6, '高さで却下', height === null ? null : Math.round(height), 'mm');
          continue; // 机から明らかに浮いている
        }
        const usual = contactProfile?.hover?.[handSide(lm)];
        if (isFloating(usual, meanLevel('tips'), meanLevel('palm'))) {
          traceStrike(
            hand,
            f,
            7,
            '手ごと浮いている',
            Math.round(meanLevel('palm') - usual.palm),
            'mm',
          );
          continue;
        }
      } else if (drop[f] < needOf(f) * 1.6) {
        traceStrike(hand, f, 6, '2Dで浅い');
        continue;
      }
      if (octaveAlignment) recordAlignmentTap(u, t);
      else {
        // 使う人は画面で光っている鍵を狙うので、はっきり外れない限りその鍵を鳴らす
        let m = stickToKey(s.shown, u, w, 0.6);
        // 着いた位置がありえない所へ飛んでも、手が止まっているなら、直前まで光っていた鍵を狙ったはず
        const isStray =
          m === null && calm && s.uw && Math.hypot(landedU - s.uw[0], w - s.uw[1]) > STRAY_KEYS;
        if (isStray) m = s.shown;
        if (m === null)
          traceStrike(
            hand,
            f,
            8,
            `鍵盤の外(横${u.toFixed(1)}前後${w.toFixed(1)}・普段${s.uw.map((v) => v.toFixed(1)).join('/')}・高さ${measured === null ? '不明' : Math.round(measured)}${calm ? '' : '・手が動いた'})`,
          );
        else {
          const from = S.trail[0].p;
          const move = Math.hypot(P[0][0] - from[0], P[0][1] - from[1]) / S.size;
          const age = t - S.bornAt;
          exam?.log.push({ t, side: examSide(hand), f, m, u, depth: drop[f], move, age });
          // 新しい音が始まったら、同じ手の前の音を止める。ほぼ同時の音は和音なので残す
          S.fingers.forEach((o) => {
            if (!o.voice || t - o.startedAt < CHORD_WINDOW_MS) return;
            if (isHeldApart(S.fingers.indexOf(o), f, o.voice.note, m)) return;
            releaseVoice(o.voice);
            o.voice = null;
            o.silencedAt = t;
          });
          s.startedAt = t;
          s.voice = playNote(m, Math.min(1, Math.max(0, (s.cand.drop / needOf(f) - 1) / 2.5)));
          s.low = y[f];
          s.drop = drop[f];
        }
      }
      S.recent = [
        ...(S.recent ?? []).filter((q) => t - q.t < 900),
        { t, drop: Math.max(s.cand?.drop ?? 0, drop[f]), f, topAt: s.cand.topAt },
      ];
      s.cand = null;
    }
  }
}
// 鍵の境目では、今の鍵からはっきり外れるまで変えない。slack=はみ出しを許す幅(鍵の幅に対する割合)
function stickToKey(current, u, w, slack) {
  const m = noteAt(u, w);
  if (m === current || current == null || !slack) return m;
  const isNear = [
    [slack, 0],
    [-slack, 0],
    [0, 0.06],
    [0, -0.06],
  ].some(([du, dw]) => noteAt(u + du, w + dw) === current);
  return isNear ? current : m;
}

// 顔が画面で逆さまなら、1回だけ上下を反転する。手で反転したら以後は触らない
let isFaceChecked = false;
let flipVotes = 0;
function correctFlipByFace(top, chin) {
  if (isFaceChecked || Math.abs(top - chin) < 0.02) return;
  const upside = top > chin !== isFlipped; // 画面上で、おでこがあごより下にある
  flipVotes = upside ? Math.max(1, flipVotes + 1) : Math.min(-1, flipVotes - 1);
  if (Math.abs(flipVotes) < 3) return;
  isFaceChecked = true;
  if (upside) {
    isFlipped = !isFlipped;
    restingHands = null;
    replaceKeyboard();
  }
}
function detectNod(lm, t) {
  correctFlipByFace(lm[10].y, lm[152].y);
  const eye = (lm[33].y + lm[263].y) / 2;
  const r = (lm[1].y - eye) / (lm[152].y - eye);
  nodBaseline ??= r;
  const d = r - nodBaseline;
  if (!nodStartedAt && d > 0.06 && t - lastNodAt > 800) nodStartedAt = t;
  else if (nodStartedAt && d < 0.02) {
    if (t - nodStartedAt < 600) {
      toggleSustain();
      lastNodAt = t;
    }
    nodStartedAt = 0;
  } else if (nodStartedAt && t - nodStartedAt > 600) nodStartedAt = 0;
  if (!nodStartedAt) nodBaseline += (r - nodBaseline) * 0.05;
}

// 表示は既定で鏡。上下・左右はボタンで切り替え
let isChordMode = true; // 和音を自動で認める。切ると、同時に動いた指の中で一番深い1本だけを鳴らす
try {
  isChordMode = localStorage.getItem('chord') !== '0';
} catch {}
const describeChordMode = () => (isChordMode ? '和音：自動' : '和音：単音だけ');
let isFlipped = true;
let viewStyle = 0;
const toScreen = ([x, y]) => [canvas.width - x, isFlipped ? canvas.height - y : y];
const keyToFlatView = (u, w) =>
  viewStyle === 2
    ? [canvas.width * (0.08 + (0.84 * u) / whiteNotes.length), canvas.height * (0.62 - 0.4 * w)]
    : [(u / whiteNotes.length) * canvas.width, canvas.height * (0.85 - 0.65 * w)];
const toCurrentView = (p) =>
  viewStyle && pixelToKey ? keyToFlatView(...applyHomography(pixelToKey, ...p)) : toScreen(p);
function strokeLine(list) {
  ctx.beginPath();
  list.forEach((p, i) => ctx[i ? 'lineTo' : 'moveTo'](...toCurrentView(p)));
  ctx.stroke();
}
// 鍵盤が映像の外にはみ出す時は、全体を縮めて鍵盤を全部見せる
const viewZoom = { k: 1, x: 0, y: 0 };
function updateViewZoom() {
  const W = canvas.width;
  const h = canvas.height;
  let k = 1;
  let x = 0;
  let y = 0;
  if (pixelToKey && !viewStyle && !wizard) {
    const P = cornerPixels.map(toScreen);
    const xs = P.map((p) => p[0]);
    const ys = P.map((p) => p[1]);
    const l = Math.max(-W * 0.45, Math.min(0, ...xs) - 6);
    const r_ = Math.min(W * 1.45, Math.max(W, ...xs) + 6);
    const t_ = Math.max(-h * 0.6, Math.min(0, ...ys) - 6);
    const b = Math.min(h * 1.6, Math.max(h, ...ys) + 6);
    if (r_ - l > W + 14 || b - t_ > h + 14) {
      k = Math.min(W / (r_ - l), h / (b - t_));
      x = (W - (l + r_) * k) / 2;
      y = (h - (t_ + b) * k) / 2;
    }
  }
  if (draggedCorner < 0 && !grabbedKeyboard)
    for (const [q, v_] of [
      ['k', k],
      ['x', x],
      ['y', y],
    ])
      viewZoom[q] += (v_ - viewZoom[q]) * 0.2;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, W, h);
  ctx.setTransform(viewZoom.k, 0, 0, viewZoom.k, viewZoom.x, viewZoom.y);
}
// 鍵盤を立体で描く。白鍵の上面は机の面に合わせ(指の触れる所と見た目をそろえる)、黒鍵は高くする。
// カメラが低いので、本物の厚みだと黒鍵が白鍵を隠す。厚みだけ薄くしてある
const BLACK_KEY_HEIGHT_MM = 7;
const WHITE_KEY_BODY_MM = 5;
const KEY_TRAVEL_MM = 4;
function drawSolidKeyboard(on, over) {
  const D = { ...deskPlane, d: deskPlane.key.floor };
  const { first, w, y0, rev } = deskPlane.key;
  const at = (u, b, height) =>
    deskToCamera(D, first + u * w, rev ? y0 + 150 * (1 - b) : y0 + 150 * b).map(
      (v, i) => v + D.n[i] * height,
    );
  const face = (corners, color) => {
    if (corners.some((p) => p[2] < 15)) return;
    // カメラに背を向けた面は描かない
    const [a, b, , d] = corners;
    const side = [0, 1, 2].map((i) => b[i] - a[i]);
    const up = [0, 1, 2].map((i) => d[i] - a[i]);
    const normal = [
      side[1] * up[2] - side[2] * up[1],
      side[2] * up[0] - side[0] * up[2],
      side[0] * up[1] - side[1] * up[0],
    ];
    if (dot(normal, a) * (rev ? -1 : 1) >= 0) return;
    ctx.beginPath();
    corners.forEach((p, i) => ctx[i ? 'lineTo' : 'moveTo'](...toScreen(projectToPixel(p))));
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.stroke();
  };
  const box = (u0, u1, b0, b1, low, high, colors) => {
    const [A, B, C, E] = [
      [u0, b0],
      [u1, b0],
      [u1, b1],
      [u0, b1],
    ].map(([u, b]) => [at(u, b, low), at(u, b, high)]);
    face([C[0], E[0], E[1], C[1]], colors.end);
    face([A[0], B[0], B[1], A[1]], colors.end);
    face([E[0], A[0], A[1], E[1]], colors.side);
    face([B[0], C[0], C[1], B[1]], colors.side);
    face([A[1], B[1], C[1], E[1]], colors.top);
  };
  const back = deskPlane.deep;
  const pressed = (m) => `rgba(0,120,255,${0.35 + 0.6 * on.get(m)})`;
  const byDistance = (list) => list.sort((a, b) => at(b[0], 0.5, 0)[2] - at(a[0], 0.5, 0)[2]);
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(0,0,0,.55)';
  byDistance(whiteNotes.map((m, i) => [i, m])).forEach(([i, m]) => {
    const top = on.has(m)
      ? pressed(m)
      : over.has(m)
        ? 'rgba(190,220,255,.6)'
        : 'rgba(255,255,255,.5)';
    const sink = on.has(m) ? KEY_TRAVEL_MM : 0;
    box(i + 0.02, i + 0.98, 0, back, -WHITE_KEY_BODY_MM, -sink, {
      top,
      side: 'rgba(150,150,155,.6)',
      end: 'rgba(200,200,205,.7)',
    });
  });
  if (back <= 0.37) return;
  byDistance(Object.entries(blackNotes).map(([b, m]) => [+b, m])).forEach(([b, m]) => {
    const height = BLACK_KEY_HEIGHT_MM - (on.has(m) ? KEY_TRAVEL_MM : 0);
    box(b - 0.27, b + 0.27, 0.37, back, 0, height, {
      top: on.has(m) ? pressed(m) : over.has(m) ? 'rgba(40,80,130,.9)' : 'rgba(35,35,40,.8)',
      side: 'rgba(5,5,8,.92)',
      end: 'rgba(75,75,84,.85)',
    });
  });
}
function drawScene(res) {
  const front = viewStyle && pixelToKey;
  updateViewZoom();
  ctx.save();
  ctx.translate(canvas.width, isFlipped ? canvas.height : 0);
  ctx.scale(-1, isFlipped ? -1 : 1);
  if (!front) ctx.drawImage(video, 0, 0);
  ctx.restore();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#f2c14e';
  if (keyToPixel) {
    const q = front ? keyToFlatView : (u, w) => toScreen(applyHomography(keyToPixel, u, w));
    const on = new Map();
    handStates.forEach((h) =>
      h.fingers.forEach((f) => {
        if (f.voice) on.set(f.voice.note, Math.max(f.voice.strength, on.get(f.voice.note) ?? 0));
      }),
    );
    const over = new Set();
    res?.landmarks.forEach((lm) =>
      TIP_JOINTS.forEach((i, f) => over.add(noteUnderFinger(lm.id, f, lm[i]))),
    );
    const top = deskPlane?.deep ?? 1;
    const key = (x0, x1, w0, fill, m) => {
      if (isSolid || (!front && w0 >= top)) return;
      const w1 = front ? 1 : top;
      ctx.beginPath();
      [q(x0, w0), q(x1, w0), q(x1, w1), q(x0, w1)].forEach((p, i) =>
        ctx[i ? 'lineTo' : 'moveTo'](...p),
      );
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
      if (over.has(m) && !on.has(m)) {
        ctx.fillStyle = 'rgba(0,120,255,.18)';
        ctx.fill();
      }
      if (on.has(m)) {
        ctx.fillStyle = `rgba(0,120,255,${0.3 + 0.65 * on.get(m)})`;
        ctx.fill();
      }
      ctx.stroke();
    };
    const isSolid = !front && deskPlane?.key;
    if (isSolid) drawSolidKeyboard(on, over);
    ctx.strokeStyle = viewStyle === 2 ? '#ef9f27' : 'rgba(0,0,0,.6)';
    whiteNotes.forEach((m, i) =>
      key(
        i,
        i + 1,
        0,
        viewStyle === 2 ? '#5c3a14' : front ? 'rgba(255,255,255,.92)' : 'rgba(255,255,255,.45)',
        m,
      ),
    );
    for (const b in blackNotes)
      key(+b - 0.29, +b + 0.29, 0.37, viewStyle === 2 ? '#444' : 'rgba(0,0,0,.6)', blackNotes[b]);
  }
  if (!front && !deskPlane)
    cornerPixels.forEach((p) => {
      ctx.fillStyle = '#f2c14e';
      ctx.beginPath();
      ctx.arc(...toScreen(p), canvas.width * 0.013, 0, 7);
      ctx.fill();
    });
  if (front && viewStyle === 2) {
    drawDiagramHands(res);
    return;
  }
  ctx.strokeStyle = '#7fe0d0';
  if (pixelToKey)
    res?.landmarks.forEach((lm) =>
      TIP_JOINTS.forEach((i, f) => {
        const q = fingerKeyPosition(lm.id, f, lm[i]);
        // 映像の外の指先は揺れが大きいので、判定に使う位置へ点を描く。点の下の鍵が鳴る
        const p = lm[i].fixed
          ? applyHomography(keyToPixel, ...q)
          : [lm[i].x * canvas.width, lm[i].y * canvas.height];
        ctx.fillStyle = noteAt(...q) === null ? '#888' : '#3ddc84';
        ctx.beginPath();
        ctx.arc(...(front ? keyToFlatView(...q) : toCurrentView(p)), canvas.width * 0.01, 0, 7);
        ctx.fill();
      }),
    );
  res?.landmarks.forEach((lm) =>
    HAND_BONES.forEach((b) =>
      strokeLine(b.map((i) => [lm[i].x * canvas.width, lm[i].y * canvas.height])),
    ),
  );
}

// 机に置いて止まった手の指先から、鍵盤を自動で置く
let grabbedKeyboard = null;
let restingHands = null;
let draggedCorner = -1;
let isProvisional = false;
function updateHomographies() {
  const a = homography(cornerPixels, KEYBOARD_CORNERS);
  const b = homography(KEYBOARD_CORNERS, cornerPixels);
  if (a && b) {
    pixelToKey = a;
    keyToPixel = b;
    backgroundAnchor = null;
  }
}
// 1秒間の平均位置を使い、置いた指先が白鍵の真ん中に来るように鍵盤を合わせる
// 一瞬の見失いや小さな揺れでは振り出しに戻さず、時間が来たら必ず先へ進む
// 「ここに置く」を押した時刻。押した手が机に戻るまで、もう一方の手だけで決めない
let replaceStartedAt = -Infinity;
function placeWhenHandsRest(list, t) {
  const waited = t - (wizard ? wizard.t : replaceStartedAt);
  const rush = wizard && waited > 9000;
  if (!list.length) {
    if (restingHands && t - restingHands.seen > 1500) restingHands = null;
    return;
  }
  if (list.length < 2 && waited < 6000 && !(restingHands?.tips.length > 1)) return; // 両手がそろうのを待つ
  list = [...list].sort(
    (a, b) => toScreen([a[0].x * canvas.width, 0])[0] - toScreen([b[0].x * canvas.width, 0])[0],
  );
  const P = list.map((lm) => lm.map((p) => toScreen([p.x * canvas.width, p.y * canvas.height])));
  const palm = median(
    P.map((h) =>
      Math.max(
        Math.hypot(h[5][0] - h[17][0], h[5][1] - h[17][1]),
        0.7 * Math.hypot(h[9][0] - h[0][0], h[9][1] - h[0][1]),
      ),
    ),
  );
  const now = P.map((h) =>
    [0, 1].map((k) => median([5, 9, 13, 17, 8, 12, 16].map((i) => h[i][k]))),
  ); // 手の中心(1点より揺れに強い)
  if (!restingHands || now.length > restingHands.tips.length) {
    restingHands = { t, seen: t, tips: now, log: [], off: 0 };
    return;
  }
  if (now.length < restingHands.tips.length) {
    // 片手を見失った
    if (t - restingHands.seen > (rush ? 2500 : 4000))
      restingHands = { t, seen: t, tips: now, log: [], off: 0 };
    return;
  }
  restingHands.seen = t;
  const far =
    Math.max(
      ...now.map((q, i) =>
        Math.hypot(q[0] - restingHands.tips[i][0], q[1] - restingHands.tips[i][1]),
      ),
    ) / palm;
  if (far > (rush ? 0.8 : 0.35)) {
    restingHands.off ||= t;
    if (t - restingHands.off > 350) restingHands = { t, seen: t, tips: now, log: [], off: 0 }; // 本当に動いた時だけ測り直す
    return;
  }
  restingHands.off = 0;
  restingHands.tips.forEach((q, i) => {
    q[0] += (now[i][0] - q[0]) * 0.08;
    q[1] += (now[i][1] - q[1]) * 0.08;
  });
  restingHands.log.push({
    palm,
    lms: list,
    tips: P.map((h) => [8, 12, 16, 20].map((i) => h[i])),
    wrist: P[0][0][1],
  });
  if (restingHands.log.length < (rush ? 6 : 12) || t - restingHands.t < (rush ? 400 : 1000)) return;
  lastPlacementLog = restingHands.log;
  placeKeyboard(lastPlacementLog);
  restingHands = null;
  isProvisional = false;
  if (!wizard) setHands(Math.max(1, Math.min(2, lastPlacementLog.at(-1).lms.length)));
}
// 3D(机の面)と2D(元の画面)のどちらで置くか。3Dの結果が手の大きさと合わなければ2Dにする
let lastPlacementLog = null;
let is3dMode = true;
let fallbackReason = '';
// 本物のピアノと同じく、黒鍵は弾く人から遠い側(スマホ側)。画面の上下反転には左右されない
let isLikeRealPiano = true;
const isKeyboardReversed = () => !isLikeRealPiano; // true: 黒鍵が弾く人の体側
function replaceKeyboard() {
  // 上下を変えたら、同じ手の位置で置き直す
  if (!pixelToKey || !lastPlacementLog) return;
  handStates.forEach((S) => S.fingers.forEach((f) => releaseVoice(f.voice)));
  handStates.clear();
  runSafely('配置', () => {
    lastPlacementLog = lastPlacementLog.map((q) => summarizeHands(q.lms));
    placeKeyboard(lastPlacementLog);
  });
}
function placeKeyboard(L) {
  fallbackReason = '';
  const ok3 = placeKeyboardOnDesk(L); // 2D表示でも、接触の判定のために面は求める
  if (ok3) {
    const last = L.at(-1);
    const a = toScreen(applyHomography(keyToPixel, whiteNotes.length / 2 - 2, 0.2));
    const b = toScreen(applyHomography(keyToPixel, whiteNotes.length / 2 + 2, 0.2));
    const key = Math.hypot(a[0] - b[0], a[1] - b[1]) / 4 / last.palm;
    const tip = last.tips.flat();
    const mx = median(tip.map((q) => q[0]));
    const my = median(tip.map((q) => q[1]));
    const at = applyHomography(pixelToKey, ...toScreen([mx, my]));
    if (
      key > 0.2 &&
      key < 0.75 &&
      at[0] > 0 &&
      at[0] < whiteNotes.length &&
      at[1] > -0.4 &&
      at[1] < 1 &&
      a[0] < b[0]
    ) {
      if (is3dMode) return;
    } else {
      contactPlane = null;
      fallbackReason = '3Dの結果が手と合わないため2Dで表示中';
    }
  } else if (is3dMode) fallbackReason = '机の面を測れないため2Dで表示中';
  placeKeyboard2d(L);
}
function summarizeHands(list) {
  // 1コマ分の手を、配置に使う形にする
  const lms = [...list].sort(
    (a, b) => toScreen([a[0].x * canvas.width, 0])[0] - toScreen([b[0].x * canvas.width, 0])[0],
  );
  const P = lms.map((lm) => lm.map((p) => toScreen([p.x * canvas.width, p.y * canvas.height])));
  return {
    lms,
    palm: median(
      P.map((h) =>
        Math.max(
          Math.hypot(h[5][0] - h[17][0], h[5][1] - h[17][1]),
          0.7 * Math.hypot(h[9][0] - h[0][0], h[9][1] - h[0][1]),
        ),
      ),
    ),
    tips: P.map((h) => [8, 12, 16, 20].map((i) => h[i])),
    wrist: P[0][0][1],
  };
}
function placeKeyboard2d(L) {
  const size = median(L.map((q) => q.palm));
  const tips = L[0].tips.map((h, a) =>
    h.map((_, b) => [0, 1].map((k) => median(L.map((q) => q.tips[a][b][k])))),
  );
  const xs = tips.flat().map((q) => q[0]);
  const ys = tips.flat().map((q) => q[1]);
  const lo = Math.min(...xs);
  const hi = Math.max(...xs);
  const base = Math.max(size * 0.38, (hi - lo) / 7.2); // 手のひらの幅から見積もった白鍵1本の幅
  deskPlane = null;
  setKeyRange(false);
  const best = fitKeysToFingertips(tips, base, 1.4);
  // 画面に収まるなら2Dでも2オクターブ出す
  if (best.w * 15 < canvas.width * 1.5) {
    setKeyRange(true);
    Object.assign(best, fitKeysToFingertips(tips, base, 1.15));
  }
  // 普通に置いた指先は白鍵の手前側に。黒鍵は指を奥へ伸ばした時だけ届く
  const dir = Math.sign(median(ys) - median(L.map((q) => q.wrist))) || -1;
  const len = size * 1.9;
  const reach = dir < 0 ? Math.min(...ys) : Math.max(...ys);
  const rev = isKeyboardReversed();
  const y0 = rev ? reach + dir * len * 0.03 : reach - dir * len * 0.24;
  const y1 = y0 + (rev ? -dir : dir) * len;
  const x0 = best.first;
  const x1 = x0 + best.w * whiteNotes.length;
  cornerPixels = [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
  ].map(toScreen);
  updateHomographies();
}
// ===== 机の3次元推定 =====
// 傾きセンサーで机(水平面)の向き、手の実寸で机までの距離を求める。単位はmm、座標はカメラ基準(右・下・前)
let upVector = null;
let deskPlane = null;
let deskScan = null;
let tiltedSince = null;
let focalRatio = 0.72; // 画角。最初は一般的な値、合わせで求め直す
const focalLength = () => canvas.width * focalRatio;
const pixelToRay = (x, y) => [
  (x - canvas.width / 2) / focalLength(),
  (y - canvas.height / 2) / focalLength(),
  1,
];
const projectToPixel = (p) => [
  (p[0] / p[2]) * focalLength() + canvas.width / 2,
  (p[1] / p[2]) * focalLength() + canvas.height / 2,
];
// 角度の出どころ: センサー > 手入力 > 体から推定
let tiltSource = '';
let sensorPermission = '未確認';
const headTiltLog = [];
let manualTilt = null;
const upVectorFromDegrees = (deg) => [0, -Math.cos(deg / 57.3), Math.sin(deg / 57.3)];
const EYE_HEIGHT_ABOVE_CAMERA_MM = 430; // 座った人の目の高さ − スマホのカメラの高さ(平均的な机と椅子, mm)
let lastScanLog = null;
function setManualTilt(deg) {
  manualTilt = deg;
  if (tiltSource === 'センサー') return;
  if (deg === null) {
    tiltSource = '';
    upVector = null;
    estimateTiltFromBody();
  } else {
    upVector = upVectorFromDegrees(deg);
    tiltSource = '手入力';
  }
  // 面を測れずに2Dになっていても、滑らせた手の記録から計算し直す
  if (!upVector || !lastScanLog || wizard) return;
  deskScan = solveDeskPlane(lastScanLog, upVector);
  if (deskScan) deskScan.log = lastScanLog;
  replaceKeyboard();
}
// 目までの距離と画面内の位置から、カメラの上向き角を逆算する
function estimateTiltFromBody() {
  if (
    tiltSource === 'センサー' ||
    manualTilt !== null ||
    headTiltLog.length < 4 ||
    (wizard && wizard.step !== 'aim' && tiltSource)
  )
    return;
  const a = median(headTiltLog);
  if (a < -20 || a > 60) return;
  upVector = upVectorFromDegrees(a);
  tiltSource = '体から推定';
}
function updateUpVector(U) {
  // U: 真上の向き(本体基準)
  const q = [
    [1, 0],
    [0, 1],
    [-1, 0],
    [0, -1],
  ]
    .map(([x, y]) => [-(U[0] * x - U[1] * y), -(U[0] * y + U[1] * x), U[2]])
    .reduce((m, n) => (n[1] < m[1] ? n : m));
  upVector =
    upVector && tiltSource === 'センサー' ? unit(upVector.map((x, i) => x + (q[i] - x) * 0.15)) : q;
  tiltSource = 'センサー';
}
let hasOrientationEvent = false;
function handleMotion(e) {
  // 向きの通知が来ない環境では、重力の加速度から求める
  const a = e.accelerationIncludingGravity;
  if (hasOrientationEvent || a?.x == null || a.y == null || a.z == null) return;
  const l = Math.hypot(a.x, a.y, a.z);
  if (l < 7 || l > 12.5) return;
  const k = /iPhone|iPad|Mac/.test(globalThis.navigator?.userAgent ?? '') ? -1 : 1;
  updateUpVector([(a.x * k) / l, (a.y * k) / l, (a.z * k) / l]);
}
function handleOrientation(e) {
  if (e.beta == null || e.gamma == null) return;
  hasOrientationEvent = true;
  const R = Math.PI / 180;
  const b = e.beta * R;
  const k = e.gamma * R;
  const U = [-Math.cos(b) * Math.sin(k), Math.sin(b), Math.cos(b) * Math.cos(k)]; // 真上の向き(本体基準)
  updateUpVector(U); // 映像は正立で届くので、真上が映像の上に来る向きを選ぶ
}
// 手の立体形状(実寸)を、画像の21点に合う距離へ置く
function fitHandToCamera(lm) {
  if (!lm.world) return null;
  const M = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
  const W = lm.world.map((p) => [p.x * 1000, p.y * 1000, p.z * 1000]);
  const seen = lm.length === 21 ? lm.filter(isInFrame).length : 0;
  const part = seen >= 9 && seen < 21;
  lm.forEach((p, i) => {
    if (part && !(p.cut === undefined ? isInFrame(p) : !p.cut)) return;
    const q = pixelToRay(p.x * canvas.width, p.y * canvas.height);
    for (let k = 0; k < 2; k++) {
      const e = [0, 0, -q[k]];
      e[k] = 1;
      const v = q[k] * W[i][2] - W[i][k];
      for (let a = 0; a < 3; a++) {
        for (let b = 0; b < 3; b++) M[a][b] += e[a] * e[b];
        M[a][3] += e[a] * v;
      }
    }
  });
  for (let j = 0; j < 3; j++)
    for (let n = 0; n < 3; n++)
      if (n !== j) {
        const f = M[n][j] / M[j][j];
        for (let k = j; k < 4; k++) M[n][k] -= f * M[j][k];
      }
  const T = M.map((m, j) => m[3] / m[j]);
  return T[2] > 40 ? W.map((p) => p.map((v, i) => v + T[i])) : null;
}
// 画面の端で切れた点を、映っている関節に合わせた立体形状から補う。cut=補った点
function repairCroppedJoints(lm) {
  lm.forEach((p) => (p.cut = !isInFrame(p)));
  if (!lm.some((p) => p.cut)) return;
  if (lm.filter((p) => !p.cut).length < 9) return;
  const P = fitHandToCamera(lm);
  if (!P) return;
  lm.forEach((p, i) => {
    if (p.cut && P[i][2] > 30) {
      const q = projectToPixel(P[i]);
      p.x = q[0] / canvas.width;
      p.y = q[1] / canvas.height;
      p.fixed = true;
    }
  });
}
// 画面に出す・採点に使う指の位置。鳴らす時と同じ値を返す
const fingerKeyPosition = (id, f, p) =>
  handStates.get(id)?.fingers[f]?.uw ??
  applyHomography(pixelToKey, p.x * canvas.width, p.y * canvas.height);
const noteUnderFinger = (id, f, p) =>
  handStates.get(id)?.fingers[f]?.shown ?? noteAt(...fingerKeyPosition(id, f, p));
// 切れた指先は、机との交点(すれすれの視線では大きく揺れる)ではなく立体の位置で鍵を決める
function keyPositionsFrom3d(lm) {
  const K = deskPlane?.key;
  const P = K && fitHandToCamera(lm);
  if (!P) return null;
  return TIP_JOINTS.map((i) => [(dot(P[i], deskPlane.ux) - K.first) / K.w, 0]);
}
const hasEnoughJoints = (lm) => lm.filter((p) => !p.cut).length >= 9;
// 手の左右。0が、普通に構えた時に映像の左側へ映る手(弾く人の右手)。
// 画面の位置で決めると、中央を越えた時に反対の手の癖を使ってしまうので、親指がどちら側にあるかで決める
// 手首から指への向きは、カメラの角度で上下が入れ替わって見えるので使わない
const thumbTurn = (lm) => {
  const [x, y] = [lm[17].x - lm[5].x, lm[17].y - lm[5].y];
  return x / (Math.hypot(x, y) || 1);
};
const handSide = (lm) => ((lm.turn ?? thumbTurn(lm)) < 0 ? 0 : 1);
let contactPlane = null;
let contactProfile = null; // ground: 測った机の面(表示が2Dでも使う) contact: 叩いた時に覚えた指ごとの高さ
const fingertipHeights = (lm) => {
  const p = contactPlane && fitHandToCamera(lm);
  if (!p) return null;
  const tips = TIP_JOINTS.map((i, f) => {
    const k = handSide(lm) * 5 + f;
    return (
      dot(contactPlane.n, p[i]) +
      contactPlane.d -
      (contactProfile?.zero[k] ?? contactPlane.zero[k] ?? 0)
    );
  });
  // 指を動かしても変わらない掌の高さ。奥行きのぶれを時間でならす基準に使う
  tips.palm = PALM_JOINTS.reduce((sum, j) => sum + dot(contactPlane.n, p[j]), 0) / 4;
  return tips;
};
const contactTolerance = () => contactProfile?.tol ?? contactPlane?.tol ?? 0;
// 手ごと机から浮いているか。ほかの指だけを上げて弾く人を止めないよう、指先と掌の両方が高い時だけ
const FLOATING_MM = 14;
const isFloating = (usual, tips, palm) =>
  !!usual && tips > usual.tips + FLOATING_MM && palm > usual.palm + FLOATING_MM;
// 「叩き方」の手順で机に当たった瞬間の高さから、指ごとの0点と許す幅を決める
function learnContact(z, hoverLog) {
  const zero = {};
  const shift = {};
  const res = [];
  for (let k = 0; k < 10; k++) {
    const a = z[k] ?? [];
    zero[k] = contactPlane.zero[k] ?? 0;
    if (a.length >= 3) {
      const m = median(a);
      zero[k] += m;
      shift[k] = m;
      a.forEach((v) => res.push(Math.abs(v - m)));
    }
  }
  if (res.length < 8) return null;
  // 弾いている時の手全体の高さ。0点を動かしたぶんも合わせておく
  const hover = {};
  for (const side of [0, 1]) {
    const moved = [1, 2, 3, 4].map((f) => shift[side * 5 + f] ?? 0);
    if (hoverLog[side]?.length >= 3)
      hover[side] = {
        tips: median(hoverLog[side].map((q) => q[0])) - median(moved),
        palm: median(hoverLog[side].map((q) => q[1])),
      };
  }
  return { zero, hover, tol: Math.min(16, Math.max(10, median(res) * 3 + 4)) };
}
// 画面の点 → 机の面の上のmm座標
function pixelToDesk(D, x, y) {
  const q = pixelToRay(x, y);
  const k = dot(D.n, q);
  if (k > -0.02) return null;
  const p = q.map((v) => (v * -D.d) / k);
  return [dot(p, D.ux), dot(p, D.uy)];
}
const deskToCamera = (D, x, y) => [0, 1, 2].map((i) => D.ux[i] * x + D.uy[i] * y - D.n[i] * D.d);
// 指先の1点で「机へ向かう向き」が画像のどちらになるか
function pressDirection(p) {
  const q = contactPlane && pixelToDesk(contactPlane, ...p);
  if (!q) return [0, 1];
  const a = deskToCamera(contactPlane, ...q);
  const b = projectToPixel(a.map((v, i) => v + contactPlane.n[i] * 15));
  const o = projectToPixel(a);
  const l = Math.hypot(o[0] - b[0], o[1] - b[1]);
  return l > 2 ? [(o[0] - b[0]) / l, (o[1] - b[1]) / l] : [0, 1];
}
// 机の上を滑らせた手すべてから、画角と机までの距離をまとめて求める
// (正しい画角なら、手前でも奥でも指先の高さがそろう)
const MIN_CAMERA_HEIGHT_MM = 15;
const TYPICAL_FOCAL_RATIO = 0.72;
function solveDeskPlane(log, n0) {
  const tipsAt = (k) => {
    focalRatio = k;
    return log.flatMap((lm) => {
      const p = fitHandToCamera(lm);
      return p ? [8, 12, 16, 20].map((i) => p[i]) : [];
    });
  };
  let best = null;
  const sure = tiltSource === 'センサー' || tiltSource === '手入力';
  const prior = n0 && !sure ? Math.asin(n0[2]) * 57.3 : null;
  if (!sure) n0 = null;
  if (n0)
    for (let k = 0.62; k <= 0.96; k += 0.02) {
      const h = tipsAt(k).map((p) => -dot(n0, p));
      if (h.length < 200) break;
      const d = median(h);
      // 指先より低いカメラはありえない。割り算の符号が逆になり、一番良い答えに見えてしまうので除く
      if (d < MIN_CAMERA_HEIGHT_MM) continue;
      const e =
        median(h.map((x) => Math.abs(x - d))) / d + Math.abs(k - TYPICAL_FOCAL_RATIO) * 0.12;
      if (!best || e < best.e) best = { n: n0, d, k, e, sensor: true };
    }
  if (!best) {
    const P = tipsAt(0.72);
    const n = fitDeskNormal(P, prior) ?? fitDeskNormal(P);
    if (n && n[1] < -0.25)
      best = { n, d: median(P.map((p) => -dot(n, p))), k: 0.72, sensor: false };
  }
  focalRatio = best?.k ?? 0.72;
  return best;
}
// 止まっている手から机の面を決め、実寸の鍵盤をその面に置く
let lastDeskLog = null;
const userAdjustment = { tilt: 0, turn: 0, size: 100, mx: 0, my: 0 };
function placeKeyboardOnDesk(log) {
  viewShift = {};
  fingerSpread = {};
  if (!deskScan?.n) return false;
  lastDeskLog = log;
  const T = userAdjustment.tilt / 57.3;
  const m = deskScan.n;
  const n = [
    m[0],
    m[1] * Math.cos(T) - m[2] * Math.sin(T),
    m[1] * Math.sin(T) + m[2] * Math.cos(T),
  ];
  const hs = [];
  log.forEach((q) =>
    q.lms.forEach((lm) => {
      const p = fitHandToCamera(lm);
      if (p)
        TIP_JOINTS.forEach((i, f) => hs.push({ k: handSide(lm) * 5 + f, f, h: -dot(n, p[i]) }));
    }),
  );
  const main = hs.filter((q) => q.f);
  if (main.length < 20) return false;
  const here = median(main.map((q) => q.h));
  const base = userAdjustment.tilt ? here : deskScan.d;
  const d =
    Math.max(12, Math.min(900, Math.abs(here - base) > base * 0.35 ? (here + base) / 2 : base)) /
    (userAdjustment.size / 100);
  const D = { ...deskAxes(n, d), zero: {}, tol: 0 };
  const solid = log.map((q) =>
    q.lms.map((lm) => (lm.some((p) => p.cut) ? fitHandToCamera(lm) : null)),
  );
  const raw = log[0].lms.map((_, a) =>
    [8, 12, 16, 20].map((i) => {
      const cut = log.filter((q) => q.lms[a][i].cut).length > log.length / 2;
      const S3 = solid.map((q) => q[a]).filter(Boolean);
      if (cut && S3.length)
        return [median(S3.map((p) => dot(p[i], D.ux))), median(S3.map((p) => dot(p[i], D.uy)))];
      return pixelToDesk(
        D,
        median(log.map((q) => q.lms[a][i].x)) * canvas.width,
        median(log.map((q) => q.lms[a][i].y)) * canvas.height,
      );
    }),
  );
  if (raw.flat().some((q) => !q)) return false;
  // 両手を結ぶ線は机の手前の縁と平行なので、鍵盤の向きもそれに合わせる
  let turn = 0;
  const mean = (h) => [0, 1].map((k) => h.reduce((x, q) => x + q[k], 0) / h.length);
  if (raw.length === 2) {
    let [a, b] = raw.map(mean);
    if (a[0] > b[0]) [a, b] = [b, a];
    if (b[0] - a[0] > 70) turn = Math.atan2(b[1] - a[1], b[0] - a[0]);
    if (Math.abs(turn) > 0.45) turn = 0;
  }
  turn += userAdjustment.turn / 57.3;
  const C = Math.cos(turn);
  const S = Math.sin(turn);
  const [X, Y] = [D.ux, D.uy];
  D.ux = X.map((x, i) => x * C + Y[i] * S);
  D.uy = Y.map((y, i) => y * C - X[i] * S);
  const tips = raw
    .map((h) => h.map(([x, y]) => [x * C + y * S, y * C - x * S]))
    .sort((a, b) => a[0][0] - b[0][0]);
  setKeyRange(true); // いつも2オクターブ
  // 鍵の大きさは本物と同じ(白鍵 幅23.5mm・奥行150mm)
  const fitted = fitKeysToFingertips(tips, 23.5, 1);
  const w = fitted.w;
  const first = fitted.first + userAdjustment.mx;
  const rev = isKeyboardReversed();
  const y0 =
    Math.max(...tips.flat().map((q) => q[1])) - 150 * (rev ? 0.99 : 0.24) + userAdjustment.my;
  const along = (b, L_) => (rev ? y0 + 150 - b * L_ : y0 + b * L_);
  let deep = 150;
  while (
    deep > 60 &&
    KEYBOARD_CORNERS.some(([a, b]) => deskToCamera(D, first + a * w, along(b, deep))[2] < 25)
  )
    deep -= 5;
  // カメラに近すぎて全部は映らない時も、比率は変えずに四隅だけ計算する
  const quad = KEYBOARD_CORNERS.map(([a, b]) => deskToCamera(D, first + a * w, along(b, deep)));
  if (quad.some((p) => p[2] < 15)) {
    setKeyRange(false);
    return false;
  }
  const near = quad.map(projectToPixel);
  const h1 = homography(
    near,
    KEYBOARD_CORNERS.map(([a, b]) => [a, (b * deep) / 150]),
  );
  const back = KEYBOARD_CORNERS.map(([a, b]) => [a, (b * deep) / 150]);
  // 認識される指先の点は机から約7mm上にある。判定はその高さ、表示は机の面そのもので行う
  const low = { ...D, d: d + Math.min(7, d * 0.2) };
  const floorQuad = KEYBOARD_CORNERS.map(([a, b]) =>
    projectToPixel(deskToCamera(low, first + a * w, along(b, deep))),
  );
  const M = homography(back, floorQuad);
  if (!M || !h1) return false;
  for (let k = 0; k < 10; k++) {
    const v = hs.filter((q) => q.k === k).map((q) => d - q.h);
    D.zero[k] = v.length ? median(v) : d - here;
  }
  const noise = median(hs.map((q) => Math.abs(d - q.h - D.zero[q.k])));
  D.tol = Math.min(26, Math.max(14, noise * 5));
  D.key = { first, w, y0, rev, floor: low.d };
  cornerPixels = floorQuad;
  deskPlane = contactPlane = D;
  tiltedSince = null;
  pixelToKey = h1;
  keyToPixel = M;
  backgroundAnchor = null;
  D.deep = deep / 150;
  return true;
}
function applyUserAdjustment() {
  if (deskPlane && lastDeskLog) {
    contactProfile = null;
    const b = viewStyle;
    placeKeyboardOnDesk(lastDeskLog);
    viewStyle = b;
  }
}
// 指先が白鍵の真ん中に来る横位置を探す
function fitKeysToFingertips(tips, base, kmax) {
  const xs = tips.flat().map((q) => q[0]);
  const lo = Math.min(...xs);
  const hi = Math.max(...xs);
  const N = whiteNotes.length;
  let best = null;
  for (let k = 1; k <= kmax + 0.001; k += 0.02)
    for (let o = 0; o < 1; o += 0.04) {
      const w = base * k;
      const first = (lo + hi) / 2 - (N / 2) * w + (o - 0.5) * w;
      if (lo < first + w * 0.15 || hi > first + w * (N - 0.15)) continue;
      let e = (k - 1) * 0.15;
      tips.forEach((h) => {
        const at = h.map((q) => (q[0] - first) / w);
        at.forEach((u) => (e += ((u % 1) - 0.5) ** 2 / at.length));
        e += (4 - new Set(at.map(Math.floor)).size) * 0.12;
      });
      if (!best || e < best.e) best = { e, first, w };
    }
  return best ?? { first: (lo + hi) / 2 - (base * N) / 2, w: base };
}
// 手を手首の近さで追い続け、ぶれだけをならす(速い動きはほぼそのまま通す)
let trackedHands = [];
let nextHandId = 0;
function trackHands(list, t) {
  // 1つの手が2つに重なって検出されたら片方を捨てる
  list = list.filter(
    (a, i) =>
      !list
        .slice(0, i)
        .some(
          (b) =>
            Math.hypot(a[0].x - b[0].x, a[0].y - b[0].y) < 0.06 &&
            Math.hypot(a[9].x - b[9].x, a[9].y - b[9].y) < 0.06,
        ),
  );
  const free = trackedHands.filter((h) => t - h.t < 200);
  const out = [];
  // 近い組から順に対応づけ、左右の入れ替わりを防ぐ
  const pairs = list
    .flatMap((raw, i) =>
      free.map((h) => ({ i, h, d: Math.hypot(h.lm[9].x - raw[9].x, h.lm[9].y - raw[9].y) })),
    )
    .filter((p) => p.d < 0.2)
    .sort((a, b) => a.d - b.d);
  const got = new Map();
  const usedH = new Set();
  for (const p of pairs)
    if (!got.has(p.i) && !usedH.has(p.h)) {
      got.set(p.i, p.h);
      usedH.add(p.h);
    }
  list.forEach((raw, i) => {
    const h = got.get(i);
    if (!h) {
      out.push({
        id: nextHandId++,
        t,
        lm: Object.assign(
          raw.map((p) => ({ x: p.x, y: p.y })),
          { world: raw.world, turn: thumbTurn(raw) },
        ),
        v: raw.map(() => 0),
      });
      return;
    }
    const dt = Math.max((t - h.t) / 1000, 0.008);
    // 速度もならしてから効き具合を決める(ぶれを速い動きと取り違えない)
    const lm = raw.map((p, j) => {
      const q = h.raw?.[j] ?? h.lm[j];
      const ad = 1 / (1 + 1 / (6.283 * 6 * dt));
      h.v[j] += ad * (Math.hypot(p.x - q.x, p.y - q.y) / dt - h.v[j]);
      const cut = 2 + 35 * Math.max(0, h.v[j] - 0.06);
      const a = 1 / (1 + 1 / (6.283 * cut * dt));
      return { x: q.x + a * (p.x - q.x), y: q.y + a * (p.y - q.y) };
    });
    lm.world = raw.world;
    lm.turn = h.lm.turn + (thumbTurn(raw) - h.lm.turn) * 0.2; // 一瞬の見まちがいで左右を変えない
    out.push({ id: h.id, t, lm, raw: lm.map((p) => ({ x: p.x, y: p.y })), v: h.v });
  });
  trackedHands = [...out, ...free.filter((h) => !usedH.has(h))]; // 一瞬見失っても0.2秒は同じ手として待つ
  return out;
}
let statusNote = '';
// 簡易位置姿勢追跡: 背景の特徴点から画面内の移動・回転・距離変化を推定する(本格的なSLAMではない)
let backgroundAnchor = null;
let movedCount = 0;
const smallCanvas = new OffscreenCanvas(160, 120);
const smallContext = smallCanvas.getContext('2d', { willReadFrequently: true });
function followBackground(hs) {
  const k = canvas.width / 160;
  const W = 160;
  const h = Math.round(canvas.height / k);
  if (smallCanvas.height !== h) smallCanvas.height = h;
  smallContext.drawImage(video, 0, 0, W, h);
  const d = smallContext.getImageData(0, 0, W, h).data;
  const im = new Uint8Array(W * h);
  for (let i = 0; i < W * h; i++) im[i] = d[i * 4 + 1];
  const busyAt = (x, y) =>
    hs.some((lm) => lm.some((p) => Math.hypot(p.x * W - x, p.y * h - y) < 12));
  if (!backgroundAnchor) {
    const list = [];
    for (let cy = 8; cy < h - 28; cy += 20)
      for (let cx = 8; cx < W - 28; cx += 20) {
        let best = null;
        let top = 30;
        for (let y = cy; y < cy + 20; y += 2)
          for (let x = cx; x < cx + 20; x += 2) {
            const i = y * W + x;
            const q = Math.min(
              Math.abs(im[i + 2] - im[i - 2]),
              Math.abs(im[i + 2 * W] - im[i - 2 * W]),
            );
            if (q > top) {
              top = q;
              best = [x, y];
            }
          }
        if (best && !busyAt(...best)) list.push(best);
      }
    backgroundAnchor = {
      im,
      list,
      base: cornerPixels.map((p) => [p[0] / k, p[1] / k]),
      T: [1, 0, 0, 0],
    };
    return;
  }
  const move = ([a, b, x, y], [u, w]) => [a * u - b * w + x, b * u + a * w + y];
  let m = [];
  for (const p of backgroundAnchor.list) {
    const [px, py] = move(backgroundAnchor.T, p).map(Math.round);
    if (px < 9 || py < 9 || px > W - 10 || py > h - 10 || busyAt(px, py)) continue;
    let best = 1e9;
    let at;
    for (let dy = -5; dy <= 5; dy++)
      for (let dx = -5; dx <= 5; dx++) {
        let e = 0;
        for (let y = -3; y <= 3; y++)
          for (let x = -3; x <= 3; x++)
            e += Math.abs(
              backgroundAnchor.im[(p[1] + y) * W + p[0] + x] - im[(py + dy + y) * W + px + dx + x],
            );
        if (e < best) {
          best = e;
          at = [px + dx, py + dy];
        }
      }
    if (best < 49 * 18) m.push([p, at]);
  }
  let T;
  const tried = m.length;
  for (const tol of [6, 2.5]) {
    if (m.length < 8) return;
    const mean = (j) => [0, 1].map((i) => m.reduce((t, q) => t + q[j][i], 0) / m.length);
    const P = mean(0);
    const Q = mean(1);
    let A = 0;
    let B = 0;
    let n = 0;
    for (const [p, q] of m) {
      const x = p[0] - P[0];
      const y = p[1] - P[1];
      const u = q[0] - Q[0];
      const w = q[1] - Q[1];
      A += x * u + y * w;
      B += x * w - y * u;
      n += x * x + y * y;
    }
    const a = A / n;
    const b = B / n;
    T = [a, b, Q[0] - a * P[0] + b * P[1], Q[1] - b * P[0] - a * P[1]];
    m = m.filter(([p, q]) => {
      const z = move(T, p);
      return Math.hypot(z[0] - q[0], z[1] - q[1]) < tol;
    });
  }
  // 体や頭の動きに引っ張られないよう、目印の大半がそろって動いた時だけ信じる
  if (m.length < 8 || m.length < tried * 0.6) {
    movedCount = 0;
    return;
  }
  backgroundAnchor.T = T;
  const next = backgroundAnchor.base.map((p) => move(T, p).map((x) => x * k));
  const gap = Math.max(
    ...next.map((p, i) => Math.hypot(p[0] - cornerPixels[i][0], p[1] - cornerPixels[i][1])),
  );
  // 約10px以上のずれが続くまで鍵盤は固定
  movedCount = gap > 10 ? movedCount + 1 : 0;
  if (movedCount >= 2) {
    movedCount = 0;
    const a = homography(next, KEYBOARD_CORNERS);
    const b = homography(KEYBOARD_CORNERS, next);
    if (a && b) {
      cornerPixels = next;
      pixelToKey = a;
      keyToPixel = b;
    }
  }
}
// キャリブレーション: 静止時のぶれと打鍵の速さを測り、感度を決める
let calibration = null;
const TAP_FAILED_NOTE = '叩き方を測れませんでした。設定の「キャリブ」でやり直せます';
let isTapMeasured = false;
const TAP_SECONDS = 20;
const MAX_TAP_SECONDS = 40;
const MIN_TAPS = 6;
const newCalibration = (step, t) => ({ step, t, v: [], noise: 0, taps: [], tap: {} });
// 1回の打鍵ごとに、一番深く下りた量を1つ記録する(間をあけて叩いても測れる)
// 途中の深さは手ごとに持つ。まとめると、止まっているほうの手が、叩いている手の途中で区切ってしまう
function recordCalibrationTap(depth, hand) {
  const start = Math.max(0.08, calibration.noise * 1.6);
  const tap = calibration.tap[hand] ?? 0;
  if (depth > start) calibration.tap[hand] = Math.max(tap, depth);
  else if (tap && depth < start * 0.6) {
    calibration.taps.push(tap);
    calibration.tap[hand] = 0;
  }
}
function startCalibration() {
  resetKeyboard();
  nodBaseline = null;
  contactProfile = null;
  calibration = newCalibration(0, 0);
}
// 感度の標準値。手の3Dモデルの記録7条件で 0.5〜1.4 を比べて決めた(docs/RESEARCH.md)。
// 合わせの叩き方から自動で決めると 0.4〜1.4 までぶれて、点数が安定しなかった
const DEFAULT_SENSITIVITY = 0.75;
// 自分で −/＋ を押して決めた値があれば、それを使う
function preferredSensitivity() {
  try {
    return +(localStorage.getItem('sensUser') ?? DEFAULT_SENSITIVITY);
  } catch {
    return DEFAULT_SENSITIVITY;
  }
}
let tapDepth = null; // 本人の普段の打鍵の深さ(手の大きさ比)
let tapMeasure = '前回の値'; // 合わせで測った、静止時のぶれと打鍵の深さ(手の大きさ比)
// 静止時のぶれ。測っている間につい指が動くと、その動きまでぶれに数えて判定が厳しくなりすぎる。
// 手ごとに0.5秒ずつに区切り、静かだった区切りだけから決める
const QUIET_SHARE = 0.4; // 静かな方から何割目の区切りを見るか
const NOISE_MARGIN = 1.6; // たまに大きくぶれる分の余裕
function measureNoise(samples) {
  const quantile = (list, r) => [...list].sort((a, b) => a - b)[Math.floor((list.length - 1) * r)];
  const windows = {};
  samples.forEach(({ t, hand, m }) => (windows[`${hand}/${Math.floor(t / 500)}`] ??= []).push(m));
  const peaks = Object.values(windows)
    .filter((list) => list.length >= 4)
    .map((list) => quantile(list, 0.9));
  return peaks.length ? quantile(peaks, QUIET_SHARE) * NOISE_MARGIN : 0;
}
function stepCalibration(t) {
  if (calibration.step === 0) {
    if (pixelToKey) {
      calibration.step = 1;
      calibration.t = t;
      calibration.v = [];
    }
    return '1/3 両手を机に置いて、そのまま';
  }
  if (calibration.step === 1) {
    if (t - calibration.t > 5000) {
      calibration.noise = measureNoise(calibration.v);
      calibration.step = 2;
      calibration.t = t;
      calibration.v = [];
    }
    return '2/3 手を置いたまま、動かさないで';
  }
  const elapsed = (t - calibration.t) / 1000;
  const enough = calibration.taps.length >= MIN_TAPS;
  if (elapsed < TAP_SECONDS || (!enough && elapsed < MAX_TAP_SECONDS)) {
    const left = Math.ceil((enough ? TAP_SECONDS : MAX_TAP_SECONDS) - elapsed);
    return elapsed < TAP_SECONDS
      ? `3/3 指を1本ずつ、いつもの強さで叩いて（あと${Math.ceil(TAP_SECONDS - elapsed)}秒）`
      : `3/3 もう少し叩いて（${calibration.taps.length}/${MIN_TAPS}回、あと${left}秒）`;
  }
  ownCoupling = learnCoupling(calibration.coupling ?? []);
  if (contactPlane) contactProfile = learnContact(calibration.z ?? {}, calibration.hover ?? {});
  const peak = enough ? median(calibration.taps) : 0;
  isTapMeasured = peak > calibration.noise * 1.6;
  tapDepth = isTapMeasured ? peak : null;
  tapMeasure = `静止${calibration.noise.toFixed(2)} 打鍵${peak.toFixed(2)} ${calibration.taps.length}回`;
  flight.note('合わせの測定 ' + tapMeasure);
  byId('sens').value = preferredSensitivity();
  statusNote = isTapMeasured ? 'キャリブ完了' : TAP_FAILED_NOTE;
  calibration = null;
}
// 上から見た図の画面: 指先の位置に合わせて絵の手を動かす
function drawDiagramHands(res) {
  const W = canvas.width;
  const h = canvas.height;
  res?.landmarks.forEach((lm) => {
    const tips = [8, 12, 16, 20].map((i, n) => {
      const [x, y] = keyToFlatView(...fingerKeyPosition(lm.id, n + 1, lm[i]));
      return {
        n: n + 1,
        x: Math.min(W * 0.96, Math.max(W * 0.04, x)),
        y: Math.min(h * 0.7, Math.max(h * 0.26, y)),
      };
    });
    const xs = tips.map((t) => t.x);
    const mid = xs.reduce((a, b) => a + b) / 4;
    const half = Math.max((Math.max(...xs) - Math.min(...xs)) / 2, W * 0.06) + W * 0.02;
    ctx.fillStyle = '#6b2f1a';
    ctx.strokeStyle = '#e59a7e';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(mid - half, h * 0.76, half * 2, h * 0.17, W * 0.03);
    ctx.fill();
    ctx.stroke();
    const down = new Set();
    handStates.forEach((st) => {
      if (Math.hypot(st.w[0] - lm[0].x * W, st.w[1] - lm[0].y * h) < W * 0.05)
        st.fingers.forEach((f, i) => f.voice && down.add(i));
    });
    ctx.lineCap = 'round';
    ctx.lineWidth = W * 0.028;
    tips.forEach((t) => {
      ctx.strokeStyle = down.has(t.n) ? '#2f8bff' : '#c8623a';
      ctx.beginPath();
      ctx.moveTo(t.x, h * 0.78);
      ctx.lineTo(t.x, t.y);
      ctx.stroke();
    });
    ctx.lineCap = 'butt';
  });
  ctx.font = `${W * 0.03}px system-ui`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  KEYBOARD_CORNERS.forEach((q, i) => {
    const [x, y] = keyToFlatView(...q);
    ctx.fillStyle = '#234f42';
    ctx.beginPath();
    ctx.arc(x, y, W * 0.028, 0, 7);
    ctx.fill();
    ctx.fillStyle = '#bfe8da';
    ctx.fillText(i + 1, x, y);
  });
  ctx.fillStyle = '#c8c8c8';
  ctx.fillText('低い音', W * 0.14, h * 0.69);
  ctx.fillText('高い音', W * 0.86, h * 0.69);
}
// 音合わせ: 低いドと高いドを実際に叩いた位置へ、鍵盤の左右を合わせる
let octaveAlignment = null;
const WHITE_KEY_WIDTH_MM = 23.5;
function recordAlignmentTap(u, t) {
  if (t - octaveAlignment.t < 700) return;
  octaveAlignment.t = t;
  octaveAlignment.us.push(u);
  if (octaveAlignment.us.length < 2) return;
  const [a, b] = octaveAlignment.us;
  octaveAlignment = null;
  if (b - a < 3) {
    statusNote = '2つのドが近すぎます。もう一度音合わせしてください';
    return;
  }
  if (deskPlane) {
    const shiftKeys = (a + b) / 2 - whiteNotes.length / 2;
    userAdjustment.mx = limitShift(userAdjustment.mx + shiftKeys * WHITE_KEY_WIDTH_MM);
    placeKeyboardOnDesk(lastDeskLog);
    handStates.clear();
    statusNote = '音合わせ完了';
    return;
  }
  const k = (whiteNotes.length - 1) / (b - a);
  const next = KEYBOARD_CORNERS.map(([x, y]) => applyHomography(keyToPixel, a + (x - 0.5) / k, y));
  cornerPixels = next;
  updateHomographies();
  statusNote = '音合わせ完了';
}
// おまかせ合わせ: 紙を自動で見つけ、接触と感度の測定まで順に進める
// 手が見えている間にGPUとCPUを交互に測り、速いほうを残す(機種とブラウザで逆転するため)
function setHands(n) {
  handTracker?.setNumHands(n);
}
let wizard = null;
let lastSpoken = '';
// 時間切れや「次へ」の時: 直前に見えていた手の位置で必ず鍵盤を置く。手を一度も見ていなければ中央に置く
const recentHands = [];
function rememberHands(lms, t) {
  if (lms.length && lms.every(isHandMeasurable)) recentHands.push({ t, lms });
  while (recentHands.length > 40) recentHands.shift();
}
function forcePlacement() {
  cornerPixels = [];
  restingHands = null;
  for (const n of [2, 1]) {
    const log = recentHands
      .filter((q) => q.lms.length === n)
      .slice(-12)
      .map((q) => summarizeHands(q.lms));
    if (log.length < 3) continue;
    try {
      lastPlacementLog = log;
      placeKeyboard(log);
      if (pixelToKey) {
        isProvisional = true;
        return;
      }
    } catch (e) {
      console.error(e);
    }
  }
  deskPlane = null;
  setKeyRange(false);
  const last = recentHands.at(-1)?.lms;
  const tip = last
    ? last.flatMap((lm) =>
        [8, 12, 16, 20].map((i) => toScreen([lm[i].x * canvas.width, lm[i].y * canvas.height])),
      )
    : [[canvas.width / 2, canvas.height / 2]];
  const x = median(tip.map((q) => q[0]));
  const y = median(tip.map((q) => q[1]));
  const w = canvas.width * 0.36;
  const up_ = isKeyboardReversed() !== isFlipped ? 1 : -1;
  const d = canvas.height * 0.2;
  cornerPixels = [
    [x - w, y + up_ * d * 0.3],
    [x + w, y + up_ * d * 0.3],
    [x + w, y - up_ * d * 0.7],
    [x - w, y - up_ * d * 0.7],
  ].map(toScreen);
  updateHomographies();
  isProvisional = true;
}
function speak(text) {
  const key = text.replace(/（.*?）/g, '');
  if (key === lastSpoken) return;
  lastSpoken = key;
  // iOS 27のSafariは、声を出すと映像の再生とカメラを止める(WebKit 218815)。文字の案内だけにする
  if (isPhone || !window.speechSynthesis) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(key);
  u.lang = 'ja-JP';
  speechSynthesis.speak(u);
}
const clearShift = () => Object.assign(userAdjustment, { mx: 0, my: 0 });
function startWizard() {
  clearShift();
  setHands(2);
  resetKeyboard();
  statusNote = '';
  nodBaseline = null;
  scanView = { dots: [], D: null, at: 0, hits: [0, 0] };
  deskScan = null;
  contactProfile = null;
  focalRatio = 0.72;
  wizard = { step: 'aim', ok: 0, t: performance.now(), hit: 0, last: null };
}
// 最初の合わせの間、何を認識しているかを映像に重ねて見せる
let scanView = { dots: [], D: null, at: 0, hits: [0, 0] };
function drawScanView(lms, t) {
  if (!wizard) return;
  const W = canvas.width;
  const h = canvas.height;
  const step = wizard.step;
  const sliding = step === 'slide' && deskScan?.log;
  if (sliding) {
    if (frameCount % 3 === 0)
      lms.forEach((lm) =>
        [8, 12, 16, 20].forEach((i) => scanView.dots.push([lm[i].x * W, lm[i].y * h, t])),
      );
    if (scanView.dots.length > 900) scanView.dots.splice(0, scanView.dots.length - 900);
    if (t - scanView.at > 700 && deskScan.log?.length > 25) {
      // 途中経過の面を計算し直して見せる
      scanView.at = t;
      const some = deskScan.log.filter((_, i) => i % Math.ceil(deskScan.log.length / 60) === 0);
      const P = some.flatMap((lm) => {
        const p = fitHandToCamera(lm);
        return p ? [8, 12, 16, 20].map((i) => p[i]) : [];
      });
      const n = upVector && upVector[1] < -0.25 ? upVector : fitDeskNormal(P);
      if (n && n[1] < -0.2) {
        const d = median(P.map((p) => -dot(n, p)));
        if (d > 12 && d < 900) {
          const q = [0, 1, 2].map((i) => median(P.map((p) => p[i])));
          scanView.D = { ...deskAxes(n, d), q };
        }
      }
    }
  } else if (deskScan?.n && scanView.D && !scanView.D.done)
    scanView.D = { ...deskAxes(deskScan.n, deskScan.d), q: scanView.D.q, done: t };
  const D = scanView.D;
  if (D) {
    const ox = Math.round(dot(D.q, D.ux) / 50) * 50;
    const oy = Math.round(dot(D.q, D.uy) / 50) * 50;
    const sweep = ((t / 1400) % 1) * 500 - 250;
    const seg = (a, b, al, wd) => {
      const p = deskToCamera(D, ...a);
      const q = deskToCamera(D, ...b);
      if (p[2] < 30 || q[2] < 30) return;
      ctx.strokeStyle = D.done ? `rgba(61,220,132,${al})` : `rgba(127,224,208,${al})`;
      ctx.lineWidth = wd;
      ctx.beginPath();
      ctx.moveTo(...toScreen(projectToPixel(p)));
      ctx.lineTo(...toScreen(projectToPixel(q)));
      ctx.stroke();
    };
    for (let k = -250; k <= 250; k += 50) {
      const glow = D.done ? 0.3 : 0.18 + 0.6 * Math.max(0, 1 - Math.abs(k - sweep) / 60);
      seg([ox + k, oy - 150], [ox + k, oy + 150], glow, 1.5);
      if (Math.abs(k) <= 150) seg([ox - 250, oy + k], [ox + 250, oy + k], D.done ? 0.3 : 0.25, 1.5);
    }
  }
  if (sliding)
    scanView.dots.forEach(([x, y, b]) => {
      ctx.fillStyle = `rgba(242,193,78,${Math.max(0.25, 1 - (t - b) / 4000)})`;
      ctx.beginPath();
      ctx.arc(...toScreen([x, y]), W * 0.004, 0, 7);
      ctx.fill();
    });
  lms.forEach((lm) =>
    TIP_JOINTS.forEach((i, f) => {
      const p = toScreen([lm[i].x * W, lm[i].y * h]);
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(...p, W * (0.014 + 0.004 * Math.sin(t / 160 + f)), 0, 7);
      ctx.stroke();
    }),
  );
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  // 下の帯: 進み具合と、いま分かっていること
  const steps = ['カメラ', '机の面', '手の位置', '指のぶれ', '叩き方'];
  const now =
    step === 'aim'
      ? -1
      : step === 'slide'
        ? 0
        : step === 'hands'
          ? 1
          : calibration?.step === 1
            ? 2
            : 3;
  const part =
    now < 0
      ? wizard.ok
        ? (t - wizard.ok) / 600
        : 0.05
      : now === 0
        ? (deskScan?.seen ?? 0) / 20000
        : now === 1
          ? pixelToKey
            ? 1
            : restingHands?.log.length
              ? Math.min(0.95, (t - restingHands.t) / 1000)
              : 0.05
          : calibration
            ? (t - calibration.t) / (now === 2 ? 5000 : 20000)
            : 1;
  const y =
    lms.some((lm) => TIP_JOINTS.some((i) => toScreen([0, lm[i].y * h])[1] > h * 0.76)) ||
    (upVector && upVector[2] > 0.2 && !isFlipped)
      ? h * 0.36
      : h * 0.86; // 手を隠さない側に出す
  ctx.fillStyle = 'rgba(16,21,28,.78)';
  ctx.fillRect(0, y - h * 0.075, W, h * 0.215);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `${W * 0.027}px system-ui`;
  steps.forEach((name, k_) => {
    const i = k_ - 1;
    const x = W * (0.04 + 0.186 * k_);
    const w = W * 0.172;
    const v_ = i < now ? 1 : i === now ? Math.min(1, Math.max(0, part)) : 0;
    ctx.fillStyle = '#39424f';
    ctx.fillRect(x, y, w, h * 0.018);
    ctx.fillStyle = i < now ? '#3ddc84' : '#f2c14e';
    ctx.fillRect(x, y, w * v_, h * 0.018);
    ctx.fillStyle = i === now ? '#fff' : '#9aa4b0';
    ctx.fillText((i < now ? '✓ ' : '') + name, x + w / 2, y - h * 0.035);
  });
  if (step === 'aim') {
    // 指先を入れる枠
    const [a, b] = toScreen([W * 0.03, h * 0.1]);
    const [a2, b2] = toScreen([W * 0.97, h * 0.82]);
    ctx.strokeStyle = wizard.bad ? '#ff9d7a' : '#3ddc84';
    ctx.lineWidth = 3;
    ctx.setLineDash([12, 8]);
    ctx.strokeRect(Math.min(a, a2), Math.min(b, b2), Math.abs(a2 - a), Math.abs(b2 - b));
    ctx.setLineDash([]);
  }
  const info = [`手 ${lms.length}本`];
  if (step === 'aim' && upVector)
    info.push(
      upVector[2] > 0.03
        ? `カメラが${Math.round(Math.asin(upVector[2]) * 57.3)}°上向き`
        : `カメラは${Math.round(-Math.asin(upVector[2]) * 57.3)}°下向き`,
    );
  if (describeBody(t)) info.push(describeBody(t));
  if (sliding) info.push(`調べた点 ${deskScan.log.length * 4}`);
  if (D)
    info.push(
      `机の角度 ${Math.round(Math.asin(Math.min(1, Math.abs(D.n[2]))) * 57.3)}°(${upVector ? tiltSource : '手から推定'})`,
      `カメラの高さ 約${(D.d / 10).toFixed(0)}cm`,
    );
  if (now === 1 && !pixelToKey)
    info.push(
      restingHands?.off
        ? '手が動いています'
        : restingHands?.log.length
          ? '止まっています…'
          : '手を探しています',
    );
  if (now === 3) info.push(`叩いた回数 ${scanView.hits[0]}`);
  ctx.fillStyle = lms.length ? '#fff' : '#ff9d7a';
  ctx.fillText(
    lms.length ? info.join('　') : '手が見えていません。カメラに手を映してください',
    W / 2,
    y + h * 0.065,
    W * 0.95,
  );
}
// ===== 採点: 案内した指だけが鳴ったかを、本物の手で確かめる =====
let exam = null;
let examResult = '';
const confParam = Number(new URLSearchParams(globalThis.location?.search ?? '').get('conf'));
const confidenceOverride = confParam > 0 && confParam < 1 ? confParam : 0;
const FINGER_NAMES = ['親指', '人差し指', '中指', '薬指', '小指'];
function startExam() {
  if (wizard || calibration || !pixelToKey) {
    statusNote = '合わせが終わってから採点できます';
    return;
  }
  exam = {
    sides: {}, // 手の番号 → 左右
    log: [],
    q: null,
    i: 0,
    t: 0,
    phase: 'ready',
    hands: 0,
    right: 0,
    wrongKey: 0,
    otherFinger: 0,
    kind: [0, 0, 0],
    miss: 0,
    extra: 0,
    ghost: 0,
    by: {},
  };
  examResult = '';
}
// 弾く人の右手は、内カメラの映像では左側に写る
const handsRightToLeft = () =>
  trackedHands.filter((h) => handStates.has(h.id)).sort((a, b) => a.lm[0].x - b.lm[0].x);
// 手の番号は見失うたびに変わるので、採点は左右(0: 右手、1: 左手)で照合する
// 採点中、出題した指がどこまで進んで鳴らなかったかを残す。stage が大きいほど鳴る直前
function traceStrike(hand, f, stage, reason, value = null, unit = '') {
  const q = exam?.q;
  if (!q || q.f !== f || examSide(hand) !== q.h) return;
  const isFurther = !q.trace || stage > q.trace.stage;
  if (!isFurther && !(stage === q.trace.stage && value !== null && isCloser(stage, value, q.trace)))
    return;
  q.trace = { stage, value, text: reason + (value === null ? '' : value + unit) };
}
// 同じ所で止まったなら、一番惜しかった値を残す(深さは大きいほど、高さは低いほど惜しい)
const isCloser = (stage, value, best) =>
  best.value === null || (stage === 2 ? value > best.value : value < best.value);
// 両手が見えている時に左右を覚えておく。片手を見失った時に、残った手を反対の手と数えないため
function rememberExamSides(hands) {
  const newest = Math.max(...hands.map((h) => h.t));
  const live = hands.filter((h) => h.t === newest);
  if (live.length === 2) live.forEach((h, side) => (exam.sides[h.id] = side));
  return exam.hands === 2 ? [0, 1].map((side) => live.find((h) => examSide(h.id) === side)) : live;
}
// 勝手に鳴った時の手の様子。動=手首の動き(手の大きさ比)、出現=認識され始めてからの時間(1秒未満の時)
const handNote = (e) =>
  e.move === undefined
    ? ''
    : `動${e.move.toFixed(2)}${e.age < 1000 ? `出現${Math.round(e.age)}ms` : ''}`;
const examSide = (id) => {
  if (exam?.hands !== 2) return 0;
  const lm = trackedHands.find((h) => h.id === id)?.lm;
  return exam.sides[id] ?? (lm ? handSide(lm) : 0);
};
const ANSWER_WAIT_MS = 6000; // 最初の打鍵をここまで待つ
const ANSWER_CLOSE_MS = 700; // 最初の打鍵からこの間に鳴った音を1問ぶんとして数える
const TOO_EARLY_MS = 250; // 出題を見てからでは間に合わない早さの音は、前の問題の余りとみなす
function stepExam(lms, t) {
  const E = exam;
  const hs = handsRightToLeft();
  if (E.phase === 'ready') {
    E.t ||= t;
    if (hs.length === 0 || t - E.t < 4000)
      return '採点します。両手を机に置いてください（片手でも可）';
    E.hands = hs.length;
    const all = [];
    for (let k = 0; k < (E.hands === 2 ? 2 : 4); k++)
      for (let h = 0; h < E.hands; h++) for (let f = 1; f < 5; f++) all.push([h, f]);
    for (let i = all.length - 1; i > 0; i--) {
      const j = (Math.random() * (i + 1)) | 0;
      [all[i], all[j]] = [all[j], all[i]];
    }
    E.list = all;
    E.phase = 'ask';
    E.t = t;
    E.log = [];
  }
  const sides = rememberExamSides(hs);
  if (E.phase === 'ask') {
    if (!E.q) {
      const [h, f] = E.list[E.i];
      const who = sides[E.hands === 2 ? h : 0];
      if (!who) {
        if (t - E.t < 5000) return '手を机に戻してください';
      }
      const p = who?.lm[TIP_JOINTS[f]];
      E.q = { h: E.hands === 2 ? h : 0, f, key: p ? noteUnderFinger(who.id, f, p) : null, t };
      E.q.u = p ? fingerKeyPosition(who.id, f, p)[0] : null;
      E.log = [];
    }
    const q = E.q;
    const name = (E.hands === 2 ? (q.h ? '左手の' : '右手の') : '') + FINGER_NAMES[q.f];
    const answers = E.log.filter((e) => e.t - q.t >= TOO_EARLY_MS);
    const isClosed = answers.length ? t - answers[0].t > ANSWER_CLOSE_MS : t - q.t > ANSWER_WAIT_MS;
    if (!isClosed) return `${E.i + 1}/${E.list.length} ${name}で1回叩いて`;
    const L = answers;
    const good = L.find((e) => e.side === q.h && e.f === q.f);
    const b = (E.by[name] ??= [0, 0]);
    b[1]++;
    if (!L.length) E.miss++;
    else if (!good) E.otherFinger++;
    else if (q.key !== null && good.m !== q.key) E.wrongKey++;
    else {
      E.right++;
      b[0]++;
    }
    E.extra += E.log.length - Math.min(1, L.length);
    const skip = good ?? L[0];
    E.log.forEach((e) => {
      if (e === skip) return;
      E.kind[e.side !== q.h ? 2 : e.f === q.f ? 0 : 1]++;
      // 正しい音の何ミリ秒後(前)に、どの指がどの深さで鳴ったか
      const ms = Math.round(e.t - (skip?.t ?? q.t));
      const who = (E.hands === 2 ? (e.side ? '左' : '右') : '') + FINGER_NAMES[e.f][0];
      (E.dups ??= []).push(
        `${E.i + 1}問${who}${ms > 0 ? '+' : ''}${ms}ms${e.how ?? e.depth?.toFixed(2)}`,
      );
    });
    const hit = good ?? L[0];
    if (!hit || !good || (q.key !== null && good.m !== q.key)) {
      const who = (side, f) => (E.hands === 2 ? (side ? '左' : '右') : '') + FINGER_NAMES[f][0];
      (E.notes ??= []).push(
        who(q.h, q.f) +
          (hit
            ? `→${who(hit.side, hit.f)}${q.u === null ? '' : `(${(hit.u - q.u).toFixed(1)}鍵)`}${
                // 別の指が鳴った時は、出題の指がなぜ鳴らなかったかも残す
                good ? '' : `[${q.trace?.text ?? '手が見えない'}]`
              }`
            : `→なし[${q.trace?.text ?? '手が見えない'}]`),
      );
    }
    E.q = null;
    E.t = t;
    if (++E.i >= E.list.length) {
      E.phase = 'rest';
      E.log = [];
    }
    return '次';
  }
  if (t - E.t < 10000) return '最後に、手を置いたまま動かさないで';
  E.ghost = E.log.length;
  // 勝手に鳴った音の、始まってからの秒数・指・深さ(手の大きさ比)か鳴り方
  const ghosts = E.log.map(
    (e) =>
      `${((e.t - E.t) / 1000).toFixed(1)}秒${E.hands === 2 ? (e.side ? '左' : '右') : ''}${FINGER_NAMES[e.f][0]}${e.how ?? e.depth?.toFixed(2)}${handNote(e)}`,
  );
  const n = E.list.length;
  const score = Math.round((100 * E.right) / (n + E.extra + E.ghost));
  // 論文の数え方。適合率=鳴った音のうち正解、再現率=出題のうち正解、F値は両方の調和平均
  const sounds = E.right + E.wrongKey + E.otherFinger + E.extra + E.ghost;
  const percent = (a, b) => (b ? Math.round((100 * a) / b) : 0);
  const paper = `論文式 F値${percent(2 * E.right, sounds + n)}(適合率${percent(E.right, sounds)}・再現率${percent(E.right, n)})`;
  examResult = `${score}点　${paper}　正解${E.right}/${n}　違う鍵${E.wrongKey}　違う指${E.otherFinger}　鳴らない${E.miss}　余分${E.extra}(同じ指${E.kind[0]}・同じ手の別の指${E.kind[1]}・反対の手${E.kind[2]})${E.dups ? '[' + E.dups.join(' ') + ']' : ''}　勝手に${E.ghost}${ghosts.length ? '(' + ghosts.join(' ') + ')' : ''}${E.notes ? '　外れ：' + E.notes.join(' ') : ''}　版59 ${deskPlane ? '3D' : '2D'} 接触確認${contactPlane ? contactTolerance().toFixed(0) + 'mm' : 'なし'} 上向き${upVector ? Math.round(Math.asin(upVector[2]) * 57.3) + '°(' + tiltSource + ')' : '不明'} センサー${sensorPermission} 毎秒${Math.round(1000 / averageFrameMs)}枚 処理${averageDetectMs | 0}ms(${describeTracker()} 重いコマ${Math.round(slowFrameRate * 100)}%) 感度${sensitivity().toFixed(2)}${fixedSens ? '固定' : ''}(${tapMeasure})　音${describeAudio()}${confidenceOverride ? `　確信度${confidenceOverride}` : ''}${isShallowMode ? '　浅い打鍵対応' : ''}`;
  flight.note(`採点 ${examResult}`);
  exam = null;
  speak(score + '点です');
}
function stepWizard(lms, t) {
  if (wizard.step === 'aim') {
    const deg = upVector ? Math.round(Math.asin(upVector[2]) * 57.3) : null;
    const hidden = deg !== null && deg > 25;
    const go = () => {
      wizard.step = 'slide';
      wizard.t = t;
      scanView.dots = [];
    };
    if (wizard.skip || (!(hidden && tiltSource === 'センサー') && t - wizard.t > 12000)) {
      go();
      return;
    }
    const tips = lms.flatMap((lm) => [8, 12, 16, 20].map((i) => lm[i]));
    const low = tips.length ? Math.max(...tips.map((p) => p.y)) : 0;
    const known = lms.filter(hasEnoughJoints).length;
    if (!upVector && t - wizard.t < 5000 && poseLandmarker)
      return 'スマホの角度を調べています。顔をカメラに向けてください';
    wizard.bad =
      hidden && deg > (tiltSource === 'センサー' ? 25 : 29)
        ? `スマホが${tiltSource === 'センサー' ? '' : '約'}${deg}°上向きで、机の上の指が映りません。25°以下に起こしてください`
        : !lms.length
          ? '手を机に置いて、カメラに映してください'
          : !known
            ? '手がほとんど映っていません。手を少し体のほうへ'
            : '';
    wizard.tip = !wizard.bad && low > 0.95 ? '指先は切れていますが、関節から推定します' : '';
    if (wizard.bad) wizard.ok = 0;
    else {
      wizard.ok ||= t;
      if (t - wizard.ok > 600) {
        go();
        return 'その位置で大丈夫です';
      }
    }
    return wizard.bad || wizard.tip || 'その位置で止めてください';
  }
  if (wizard.step === 'slide') {
    deskScan ??= { log: [], up: [], t: 0, seen: 0 };
    if (lms.length) {
      deskScan.t ||= t;
      deskScan.seen += Math.min(100, t - (deskScan.last ?? t));
      lms.forEach((lm) => lm.world && isHandMeasurable(lm) && deskScan.log.push(lm));
    }
    deskScan.last = t;
    if (upVector) deskScan.up.push(upVector);
    if (deskScan.seen > 20000 || t - wizard.t > 60000) {
      const n =
        deskScan.up.length > 20
          ? unit([0, 1, 2].map((i) => median(deskScan.up.map((q) => q[i]))))
          : null;
      const kept = deskScan.log;
      deskScan = solveDeskPlane(deskScan.log, n && n[1] < -0.25 ? n : null);
      lastScanLog = kept.filter((_, i) => i % Math.ceil(kept.length / 150) === 0);
      if (deskScan) deskScan.log = lastScanLog;
      wizard.step = 'hands';
      wizard.t = t;
      return deskScan ? '机の面を覚えました' : '机の面を測れませんでした';
    }
    return `指先を机につけたまま、動かせる範囲で小さく滑らせてください（あと${Math.max(0, Math.ceil((20000 - deskScan.seen) / 1000))}秒）`;
  }
  if (wizard.step === 'hands') {
    if (!pixelToKey && t - wizard.t > 12000) forcePlacement();
    if (pixelToKey && !wizard.set) wizard.set = t;
    if (pixelToKey && t - wizard.set > 1500) {
      calibration = newCalibration(1, t);
      wizard.step = 'cal';
    }
    return pixelToKey ? 'そのまま。位置が決まりました' : '両手を机に置いて、止めてください';
  }
  if (calibration) return stepCalibration(t) ?? '準備できました';
  wizard = null;
  statusNote = isTapMeasured ? '合わせ完了。弾けます' : TAP_FAILED_NOTE;
  speak(statusNote);
  setHands(Math.max(1, Math.min(2, lastPlacementLog?.at(-1)?.lms.length ?? 2)));
}
// ===== 体の骨格(頭・肩・腕・胴) =====
// 打鍵の判定を遅らせないよう間引いて動かし、指が下りている間は休む
let poseLandmarker = null;
let bodyPose = null;
const BODY_BONES = [
  [8, 6, 5, 4, 0, 1, 2, 3, 7],
  [10, 9],
  [11, 12],
  [11, 13, 15],
  [12, 14, 16],
  [11, 23],
  [12, 24],
  [23, 24],
];
function detectBody(t) {
  if (!poseLandmarker || [...handStates.values()].some((S) => S.fingers.some((s) => s.cand)))
    return;
  if (!wizard && averageFrameMs > 42) return; // 遅い時は打鍵を優先して体の認識を止める
  const every = wizard ? 6 : 16;
  if (frameCount % every !== 2 % every) return;
  let r_;
  try {
    r_ = poseLandmarker.detectForVideo(video, t + 0.2);
  } catch {
    poseLandmarker = null;
    bodyPose = null;
    return;
  }
  const lm = r_.landmarks[0];
  const w = r_.worldLandmarks?.[0];
  if (!lm) return;
  const vis = (i) => (lm[i].visibility ?? 1) > 0.6;
  if (vis(0) && vis(11) && vis(12)) correctFlipByFace(lm[0].y, (lm[11].y + lm[12].y) / 2); // 顔が取れない時は鼻と肩で
  const near = bodyPose && t - bodyPose.t < 900;
  const p = lm.map((q, i) => {
    const o = near ? bodyPose.p[i] : q;
    const a = near ? 0.6 : 1;
    return {
      x: o.x + (q.x - o.x) * a,
      y: o.y + (q.y - o.y) * a,
      ok: (q.visibility ?? 1) > 0.5 && q.x > -0.05 && q.x < 1.05 && q.y > -0.05 && q.y < 1.05,
    };
  });
  bodyPose = { t, p, far: near ? bodyPose.far : null };
  // 見えている上半身だけで、頭までの距離を実寸から求める
  const use = [0, 2, 5, 7, 8, 11, 12, 13, 14].filter((i) => p[i].ok);
  if (w && p[0].ok && p[11].ok && p[12].ok) {
    const pick = use.map((i) => lm[i]);
    pick.world = use.map((i) => w[i]);
    const C = fitHandToCamera(pick);
    const d = C && Math.hypot(...C[use.indexOf(0)]);
    if (d > 150 && d < 2000) {
      bodyPose.far = bodyPose.far ? bodyPose.far + (d - bodyPose.far) * 0.2 : d;
      const eye = [(lm[2].x + lm[5].x) / 2, (lm[2].y + lm[5].y) / 2];
      const off = Math.atan2((0.5 - eye[1]) * canvas.height, focalLength()) * 57.3;
      headTiltLog.push(Math.asin(Math.min(0.95, EYE_HEIGHT_ABOVE_CAMERA_MM / d)) * 57.3 - off);
      if (headTiltLog.length > 25) headTiltLog.shift();
      estimateTiltFromBody();
    }
  }
}
function drawBody(lms, t) {
  if (!bodyPose || t - bodyPose.t > 1500 || (viewStyle && pixelToKey)) return;
  const W = canvas.width;
  const h = canvas.height;
  const P = bodyPose.p.map((q) => ({ ...q }));
  // 腕の先は、より正確な手の認識の手首につなぐ
  lms.forEach((lm) => {
    let b = null;
    let d = 0.15;
    for (const i of [15, 16]) {
      const e = Math.hypot(P[i].x - lm[0].x, P[i].y - lm[0].y);
      if (e < d && !P[i].hand) {
        d = e;
        b = i;
      }
    }
    if (b) P[b] = { x: lm[0].x, y: lm[0].y, ok: true, hand: true };
  });
  ctx.lineCap = 'round';
  ctx.lineWidth = W * 0.006;
  ctx.strokeStyle = 'rgba(255,150,120,.9)';
  BODY_BONES.forEach((b) => {
    for (let i = 1; i < b.length; i++) {
      const m = P[b[i - 1]];
      const n = P[b[i]];
      if (m.ok && n.ok) {
        ctx.beginPath();
        ctx.moveTo(...toScreen([m.x * W, m.y * h]));
        ctx.lineTo(...toScreen([n.x * W, n.y * h]));
        ctx.stroke();
      }
    }
  });
  ctx.lineCap = 'butt';
  ctx.fillStyle = '#fff';
  [0, 11, 12, 13, 14, 15, 16, 23, 24].forEach((i) => {
    if (P[i].ok) {
      ctx.beginPath();
      ctx.arc(...toScreen([P[i].x * W, P[i].y * h]), W * 0.007, 0, 7);
      ctx.fill();
    }
  });
}
const describeBody = (t) =>
  bodyPose && t - bodyPose.t < 1500
    ? `体 ${
        [
          ['頭', [0]],
          ['肩', [11, 12]],
          ['ひじ', [13, 14]],
        ]
          .filter(([, k]) => k.every((i) => bodyPose.p[i].ok))
          .map((q) => q[0])
          .join('・') || '一部'
      }${bodyPose.far ? ` 顔まで約${Math.round(bodyPose.far / 10)}cm` : ''}`
    : poseLandmarker
      ? '体 −'
      : '';
// 画面側に戻った時は、その理由も出す(実機の記録で見分けるため)
function describeTracker() {
  const { mode, delegate, timings, fallbackReason, problem } = handTracker;
  const measured = timings ? ` GPU${timings.GPU | 0}/CPU${timings.CPU | 0}ms` : '';
  const reason = problem || fallbackReason;
  return `${mode === 'worker' ? '別処理' : '画面側'}${isLight ? '・軽い' : ''}${recoveries.length ? `・復帰${recoveries.length}回 ${recoveries.at(-1)}` : ''} ${delegate}${measured}${reason ? ` ${reason}` : ''}`;
}
let averageDetectMs = 0;
let averageDrawMs = 0;
let slowFrameCount = 0;
let measuredFrameCount = 0;
let slowFrameRate = 0;
let lastFaceAt = 0;
let faceSince = null;
// 別のアプリから戻った時、止められた音と映像を動かし直す
document.addEventListener?.('visibilitychange', () => {
  saveStage();
  lastFrameAt = lastProgressAt = performance.now();
  if (document.visibilityState !== 'visible' || !video.srcObject) return;
  resumeAudio();
  video.play().catch(() => {});
});
// 指で触った時は、離した時(pointerup)でないと「利用者の操作」と認められず、音を再開できない
for (const type of ['pointerdown', 'pointerup', 'click'])
  document.addEventListener?.(type, () => resumeAudio());
let wasPortrait = false;
let lastCaptureAt = 0;
let averageFrameMs = 33;
function processFrame(now, meta) {
  if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    calibration = null;
    startWizard();
  }
  if (matchMedia('(orientation:portrait)').matches) {
    resetKeyboard();
    calibration = null;
    wasPortrait = true;
    return;
  }
  if (wasPortrait) {
    wasPortrait = false;
    startWizard();
  }
  const t = performance.now();
  // 動きの速さは、処理した時刻ではなく撮影された時刻で測る
  let shot = meta?.captureTime;
  if (!(shot > t - 500 && shot <= t)) shot = now > t - 500 && now <= t ? now : t;
  handTracker.isRaceAllowed = wizard?.step === 'slide';
  handTracker.submit(shot); // 画面側で動く時は、この中で handleHands まで進む
  const drawStartedAt = performance.now();
  runSafely('表示', () => {
    drawScene({ landmarks: latestHands });
    drawBody(latestHands, t);
    drawScanView(latestHands, t);
  });
  averageDrawMs += (performance.now() - drawStartedAt - averageDrawMs) * 0.05;
}
// 認識の結果が届いた時に進める処理。同じ結果を2度数えないよう、案内や採点もここに置く
function handleHands(res, shot, ms) {
  if (matchMedia('(orientation:portrait)').matches) return; // 縦向きの間に届いた結果は捨てる
  const t = performance.now();
  const seen = new Set();
  averageDetectMs += (ms - averageDetectMs) * 0.05;
  if (ms > averageDetectMs * 1.4 && averageDetectMs > 5) slowFrameCount++;
  measuredFrameCount++;
  if (measuredFrameCount >= 200) {
    slowFrameRate = slowFrameCount / measuredFrameCount;
    slowFrameCount = measuredFrameCount = 0;
  }
  if (shot <= lastCaptureAt) shot = lastCaptureAt + 1;
  if (lastCaptureAt)
    averageFrameMs += (Math.min(200, shot - lastCaptureAt) - averageFrameMs) * 0.05;
  lastCaptureAt = shot;
  res.landmarks.forEach((lm, i) => (lm.world = res.worldLandmarks?.[i]));
  const found = trackHands(res.landmarks, shot);
  const lms = found.map((h) => ((h.lm.id = h.id), h.lm));
  latestHands = lms;
  runSafely('補完', () => lms.forEach(repairCroppedJoints));
  if (
    ((!pixelToKey && (wizard || !cornerPixels.length)) || isProvisional) &&
    wizard?.step !== 'slide' &&
    wizard?.step !== 'aim'
  )
    runSafely('配置', () => placeWhenHandsRest(lms, t));
  rememberHands(lms, t);
  if (pixelToKey && !deskPlane && draggedCorner < 0 && frameCount % 10 === 1) followBackground(lms);
  if (
    contactPlane &&
    upVector &&
    deskScan?.sensor &&
    tiltSource === 'センサー' &&
    dot(deskScan.n, upVector) < 0.9962
  ) {
    tiltedSince ??= t;
    if (t - tiltedSince > 1500) {
      calibration = null;
      startWizard();
    }
  } else tiltedSince = null; // 5度以上傾いたら合わせ直す
  if (pixelToKey && draggedCorner < 0)
    runSafely('打鍵', () => found.forEach((h) => detectStrikes(h.lm, h.id, shot, seen)));
  for (const [k, s] of handStates)
    if (!seen.has(k) && !trackedHands.some((h) => h.id === k)) {
      s.fingers.forEach((f) => releaseVoice(f.voice));
      handStates.delete(k);
    }
  if (
    frameCount++ >= 0 &&
    t - lastFaceAt > 170 &&
    ![...handStates.values()].some((S) => S.fingers.some((s) => s.cand))
  )
    ((lastFaceAt = t),
      runSafely('顔', () => {
        if (!faceLandmarker) return;
        const f = faceLandmarker.detectForVideo(video, t + 0.1).faceLandmarks[0];
        if (f) detectNod(f, t);
        // 軽い動作では、顔の向きが分かったら片づける。ペダルはボタンで踏む
        if (isLight && (isFaceChecked || t - (faceSince ??= t) > 30000)) {
          flight.track('顔のAIの片づけ', () => faceLandmarker.close?.());
          faceLandmarker = null;
        }
      }));
  runSafely('体', () => detectBody(t));
  const wg = wizard ? stepWizard(lms, t) : exam ? stepExam(lms, t) : 0;
  if (wg) speak(wg);
  showSettingValues(); // 合わせが感度を変えるので、毎回書き直す
  byId('nxt').hidden = !wizard;
  byId('mark').hidden = !examResult;
  if (examResult && byId('mark').textContent !== examResult) byId('mark').textContent = examResult;
  const guide =
    wg ||
    (calibration && stepCalibration(t)) ||
    (octaveAlignment &&
      `人差し指で${octaveAlignment.us.length ? '右端の高いド' : '左端の低いド'}を叩いて`);
  const name = (m) =>
    ['ド', 'ド#', 'レ', 'レ#', 'ミ', 'ファ', 'ファ#', 'ソ', 'ソ#', 'ラ', 'ラ#', 'シ'][m % 12] +
    (m >= 72 ? '(高)' : m < 60 ? '(低)' : '');
  const under = pixelToKey
    ? lms.map(
        (lm, n) =>
          `手${n + 1}: ` +
          TIP_JOINTS.map((i, f) => {
            const m = noteUnderFinger(lm.id, f, lm[i]);
            return '親人中薬小'[f] + (m === null ? '−' : name(m));
          }).join(' '),
      )
    : [];
  const playing = [];
  handStates.forEach((h) => h.fingers.forEach((f) => f.voice && playing.push(name(f.voice.note))));
  byId('res').textContent =
    `版59${lastError ? ' 問題:' + lastError : ''}／上向き${upVector ? Math.round(Math.asin(upVector[2]) * 57.3) + '°(' + tiltSource + ')' : '不明'} センサー${sensorPermission}／接触${contactPlane ? `確認中(${contactTolerance().toFixed(0)}mmまで)` : '未確認'} 指の高さ ${
      lms
        .map((lm) =>
          (fingertipHeights(lm) ?? [])
            .slice(1)
            .map((v) => Math.round(v))
            .join(','),
        )
        .join(' | ') || '−'
    }／${deskPlane ? `3D 机の角度${Math.round(Math.asin(Math.min(1, Math.abs(deskPlane.n[2]))) * 57.3)}° カメラの高さ${((deskPlane.d + 7) / 10).toFixed(0)}cm(${deskScan?.sensor ? tiltSource : tiltSource === '体から推定' ? '体と手から推定' : '手から推定'}) 画角${focalRatio.toFixed(2)}` : '2D'}／鍵盤${pixelToKey ? 'あり' : 'なし'}／手${lms.length}本／${describeBody(t)}／毎秒${Math.round(1000 / averageFrameMs)}枚 処理${averageDetectMs | 0}ms(${describeTracker()} 重いコマ${Math.round(slowFrameRate * 100)}%)／音 ${playing.join(' ') || '−'}${under.length ? '／' + under.join('／') : ''}`;
  averageLatency = averageLatency * 0.9 + (performance.now() - shot) * 0.1;
  byId('msg').textContent = guide
    ? guide
    : pixelToKey
      ? `${statusNote ? statusNote + '／' : ''}${isProvisional ? '手を机に置いて1秒で面を合わせます／' : ''}${deskPlane ? '' : '丸をドラッグで調整／'}遅れ 約${averageLatency | 0}ms ${isSustainOn() ? '／ペダル中' : ''}${fallbackReason ? '／' + fallbackReason : ''}`
      : cornerPixels.length
        ? `次は「${CORNER_NAMES[cornerPixels.length]}」をタップ`
        : statusNote || '手を机に置いて1秒止めると鍵盤が出ます（四隅タップでも可）';
  if (!guide && pixelToKey && !byId('bar').classList.contains('open'))
    byId('msg').textContent =
      averageFrameMs > 70 // iPhone 12では毎秒18枚前後が普通。それより遅い時だけ知らせる
        ? '弾けます（処理が遅めです）'
        : lms.length && !lms.some(hasEnoughJoints)
          ? '手がほとんど映っていません。手を少し体のほうへ'
          : isSustainOn()
            ? 'ペダル中'
            : upVector && upVector[2] > 0.45
              ? `スマホが${Math.round(Math.asin(upVector[2]) * 57.3)}°上向きで、指が映りません（25°以下で弾けます）`
              : fallbackReason || (isTapMeasured ? '弾けます（版59）' : TAP_FAILED_NOTE);
}
// つまみの横に今の値を出す
function showSettingValues() {
  byId('sensv').textContent = sensitivity().toFixed(2) + (fixedSens ? '固定' : '');
  byId('aTv').textContent = byId('aT').value;
  byId('aRv').textContent = byId('aR').value;
  byId('aSv').textContent = byId('aS').value + '%';
  byId('aUv').textContent = +byId('aU').value < 0 ? '自動' : byId('aU').value + '°';
}
// 途中で問題が起きても映像と案内を止めない
let lastError = '';
const errorCounts = {};
function runSafely(name, f) {
  try {
    f();
    errorCounts[name] = 0;
  } catch (e) {
    console.error(name, e);
    lastError = name + ': ' + String(e?.message ?? e).slice(0, 60);
    flight.note('エラー ' + lastError);
    errorCounts[name] = (errorCounts[name] ?? 0) + 1;
    if (name === '顔' && errorCounts[name] > 5) {
      faceLandmarker = null;
      if (isSustainOn()) toggleSustain(); // うなずきで切れなくなるため
    }
    if (name === '体' && errorCounts[name] > 5) poseLandmarker = null;
  }
}
// iPhoneでは、カメラやGPUが知らせなしに止められることがある。止まったら合わせの結果を残したまま起動し直す
const STALL_MS = 2000;
const REOPEN_EVERY_MS = 6000;
let cameraStream = null; // 参照を持っておかないと、使用中でも片づけられることがある
let lastFrameAt = 0;
let lastVideoTime = -1; // 知らせは来ていても映像が進まないことがあるので、映像の時刻も見張る
let lastProgressAt = 0;
let lastReopenAt = 0;
let isReopening = false;
let frameLoop = 0;
let engineErrors = 0;
let isEngineLost = false;
const recoveries = []; // 起動し直した理由。結果の画面に出す
let restartHandTracker = null; // 開始した後に入る
// GPUの作業場所が取り上げられたら気づけるよう、こちらで作って渡す
function watchedCanvas() {
  const surface = document.createElement('canvas');
  surface.addEventListener?.('webglcontextlost', () => {
    isEngineLost = true;
    flight.note('GPUの作業場所が取り上げられた');
  });
  return surface;
}
async function openCamera() {
  if (cameraStream) flight.note('カメラを開き直す');
  cameraStream?.getTracks().forEach((track) => track.stop());
  cameraStream = await navigator.mediaDevices.getUserMedia({
    video: {
      facingMode: 'user',
      width: { ideal: 640 },
      height: { ideal: 480 },
      frameRate: { ideal: isLight ? 30 : 60 },
    },
  });
  video.srcObject = cameraStream;
  // 声・着信・別の動画などで、iPhoneが映像の再生だけを止めることがある。すぐ再開する
  video.onpause = () => {
    if (document.hidden || isReopening) return;
    flight.note('映像の再生が止められた');
    video.play()?.then?.(
      () => flight.note('映像の再生を再開した'),
      (e) => flight.note(`エラー 再生を再開できない ${e.message}`),
    );
  };
  try {
    const track = cameraStream.getVideoTracks()[0];
    track.addEventListener?.('mute', () => flight.note('カメラが一時停止された'));
    track.addEventListener?.('unmute', () => flight.note('カメラが再開した'));
    track.addEventListener?.('ended', () => flight.note('カメラが終了された'));
    const zoom = track.getCapabilities?.().zoom;
    if (zoom?.min) await track.applyConstraints({ advanced: [{ zoom: zoom.min }] });
  } catch {} // 一番広く映す
  await video.play();
}
function startFrameLoop() {
  const id = ++frameLoop;
  const next = (now, meta) => {
    if (id !== frameLoop) return; // 起動し直す前の流れは終わらせる
    handleVideoFrame(now, meta);
    video.requestVideoFrameCallback(next);
  };
  video.requestVideoFrameCallback(next);
}
const cameraTrouble = () => {
  const track = cameraStream?.getVideoTracks?.()[0];
  if (track?.readyState === 'ended') return 'カメラ終了';
  if (track?.muted) return 'カメラ停止';
  return video.paused ? '再生停止' : '映像停止';
};
async function checkFrozen() {
  const now = performance.now();
  if (document.hidden || isReopening) return;
  if (video.currentTime !== lastVideoTime) {
    lastVideoTime = video.currentTime;
    lastProgressAt = now;
  }
  const isStalled = now - lastFrameAt > STALL_MS || now - lastProgressAt > STALL_MS;
  if (!isStalled && !isEngineLost) return;
  if (now - lastReopenAt < REOPEN_EVERY_MS) return;
  lastReopenAt = now;
  isReopening = true;
  const reason = isStalled ? cameraTrouble() : '手のAI停止';
  if (isStalled) flight.markStopped();
  flight.note(`動かし直した：${reason}`);
  recoveries.push(`${reason}@${stage}`);
  byId('msg').textContent = `止まったので動かし直しています（${reason}）`;
  try {
    if (isStalled) {
      await openCamera();
      startFrameLoop();
      lastFrameAt = lastProgressAt = performance.now();
    }
    if (isEngineLost) await restartHandTracker();
  } catch (e) {
    byId('msg').textContent =
      `動かし直せませんでした。ほかのカメラのタブを閉じて、ページを読み直してください（${reason}：${e.message}）`;
  }
  isReopening = false;
}
const WIZARD_STAGES = {
  aim: 'カメラ',
  slide: '机の面',
  hands: '手の位置',
  cal: '指のぶれ・叩き方',
};
function currentStage() {
  if (wizard) return `合わせ（${WIZARD_STAGES[wizard.step] ?? wizard.step}）`;
  if (calibration) return `合わせ（${calibration.step === 2 ? '叩き方' : '指のぶれ'}）`;
  return exam ? '採点中' : '演奏中';
}
// 絵の要約。本物のカメラはぶれが必ずあるので、2回続けて同じなら絵が止まっている
const sampleCanvas = new OffscreenCanvas(16, 12);
const sampleContext = sampleCanvas.getContext('2d', { willReadFrequently: true });
function summarizePicture() {
  if (!video.videoWidth) return null;
  try {
    sampleContext.drawImage(video, 0, 0, 16, 12);
    return sampleContext.getImageData(0, 0, 16, 12).data.join();
  } catch {
    return null;
  }
}
let totalFrames = 0;
const flight = createFlightLog('版59');
const readFlightState = () => {
  const track = cameraStream?.getVideoTracks?.()[0];
  return {
    stage,
    frames: totalFrames,
    camera: track?.readyState === 'ended' ? 'ended' : track?.muted ? 'muted' : 'live',
    time: video.currentTime,
    paused: video.paused,
    detect: Math.round(averageDetectMs),
    draw: Math.round(averageDrawMs),
    picture: summarizePicture(),
  };
};
const CAMERA_WORDS = { live: '動作中', muted: '一時停止', ended: '終了' };
let shownPicture = '';
let shownPictureAt = 0;
function describeForDebug() {
  const state = readFlightState();
  const now = performance.now();
  if (state.picture !== shownPicture) {
    shownPicture = state.picture;
    shownPictureAt = now;
  }
  const ago = (from) => (from ? `${((now - from) / 1000).toFixed(1)}秒前` : 'まだ');
  return [
    `版59 段階：${stage || '開始前'} ${isLight ? '軽い' : 'ふつう'}`,
    `映像の知らせ：最後 ${ago(lastFrameAt)} 計${totalFrames}枚 毎秒${Math.round(1000 / averageFrameMs)}枚`,
    `絵の変化：最後 ${ago(shownPictureAt)}`,
    `カメラ：${cameraStream ? CAMERA_WORDS[state.camera] : 'まだ'} 再生${video.paused ? '停止' : '中'} 時刻${(state.time ?? 0).toFixed(1)} ${video.videoWidth}x${video.videoHeight}`,
    `認識：${state.detect}ms 描画：${state.draw}ms ${handTracker ? describeTracker() : 'AIはまだ'}`,
    `音：${describeAudio()}`,
    `手：${latestHands.length}本 GPU：${isEngineLost ? '喪失' : '正常'} 復帰：${recoveries.length}回`,
    ...(lastError ? [`最後のエラー：${lastError}`] : []),
  ];
}
const debugPanel = createDebugPanel({ flight, lines: describeForDebug });
byId('debug-open').onclick = byId('debug-start').onclick = () => debugPanel.toggle();
function handleVideoFrame(now, meta) {
  totalFrames++;
  lastFrameAt = performance.now();
  markStage(currentStage());
  if (!video.videoWidth) return;
  try {
    processFrame(now, meta);
    engineErrors = 0;
  } catch (e) {
    console.error(e);
    lastError = String(e?.message ?? e).slice(0, 80);
    flight.note('エラー ' + lastError);
    byId('msg').textContent = '問題が起きました：' + lastError;
    frameCount++;
    if (++engineErrors > 10) isEngineLost = true;
  }
}
function resetKeyboard() {
  handStates.forEach((s) => s.fingers.forEach((f) => releaseVoice(f.voice)));
  handStates.clear();
  cornerPixels = [];
  pixelToKey = keyToPixel = null;
  trackedHands = [];
  latestHands = [];
  restingHands = null;
  draggedCorner = -1;
  isProvisional = false;
  backgroundAnchor = null;
  octaveAlignment = null;
  wizard = null;
  deskPlane = contactPlane = null;
  tiltedSince = null;
  exam = null;
}
byId('cal').onclick = startCalibration;
byId('exm').onclick = () => {
  if (byId('bar').classList.contains('open')) byId('set').onclick();
  startExam();
};
byId('snd').onclick = () => {
  restartAudio();
  [60, 64, 67].forEach((note, k) => releaseVoice(playNote(note, 1, k * 0.35), k * 0.35 + 0.8));
  statusNote = 'ド・ミ・ソを鳴らしました。聞こえなければ音量ボタンを上げてください';
  flight.note('音を確かめる ' + describeAudio());
};
watchAudio((state) => flight.note('音の出口 ' + state));
byId('mark').onclick = () => {
  examResult = '';
};
byId('nxt').onclick = () => {
  if (wizard?.step === 'aim') wizard.skip = true;
  else if (wizard?.step === 'slide') {
    if (deskScan) deskScan.seen = 1e9;
    else wizard.t = -1e9;
  } else if (wizard?.step === 'hands') {
    if (!pixelToKey) forcePlacement();
  } else if (calibration) calibration.t = -1e9;
};
try {
  // ドラッグのずれ(mx, my)はその場限り。残すと、置き直しても鍵盤がずれ続ける
  const { tilt = 0, turn = 0, size = 100 } = JSON.parse(localStorage.getItem('adj19') ?? '{}');
  Object.assign(userAdjustment, { tilt, turn, size });
} catch {}
byId('aU').oninput = () => {
  const d = +byId('aU').value;
  byId('aUv').textContent = d < 0 ? '自動' : d + '°';
  setManualTilt(d < 0 ? null : d);
  try {
    localStorage.setItem('upDeg', d);
  } catch {}
};
try {
  const d = +(localStorage.getItem('upDeg') ?? -1);
  if (d >= 0) {
    byId('aU').value = d;
    byId('aUv').textContent = d + '°';
    setManualTilt(d);
  }
} catch {}
[
  ['aT', 'tilt'],
  ['aR', 'turn'],
  ['aS', 'size'],
].forEach(([id, k]) => {
  byId(id).value = userAdjustment[k];
  byId(id).oninput = () => {
    userAdjustment[k] = +byId(id).value;
    applyUserAdjustment();
    try {
      localStorage.setItem('adj19', JSON.stringify(userAdjustment));
    } catch {}
  };
});
byId('set').onclick = () => {
  const on = byId('bar').classList.toggle('open');
  if (!on) byId('more').open = false;
  byId('set').textContent = on ? '閉じる' : '設定';
};
const saveSensitivity = () => {
  try {
    localStorage.setItem('sensUser', byId('sens').value);
  } catch {}
  showSettingValues();
};
const stepSensitivity = (way) => {
  const next = Math.min(3, Math.max(0.4, +byId('sens').value + way * 0.05));
  byId('sens').value = next.toFixed(2);
  saveSensitivity();
};
byId('sens').oninput = saveSensitivity;
byId('sensDown').onclick = () => stepSensitivity(-1);
byId('sensUp').onclick = () => stepSensitivity(1);
byId('wz').onclick = () => {
  calibration = octaveAlignment = null;
  startWizard();
};
byId('chd').textContent = describeChordMode();
byId('chd').onclick = () => {
  isChordMode = !isChordMode;
  try {
    localStorage.setItem('chord', isChordMode ? '1' : '0');
  } catch {}
  byId('chd').textContent = describeChordMode();
};
byId('ali').onclick = () => {
  if (!pixelToKey) {
    statusNote = '先に鍵盤を置いてください';
    return;
  }
  calibration = null;
  isProvisional = false;
  statusNote = '';
  octaveAlignment = { us: [], t: 0 };
};
byId('sens').value = preferredSensitivity();
byId('redo').onclick = () => {
  // 測った机の面はそのまま、今の手の位置に鍵盤だけ置き直す
  if (wizard) {
    if (wizard.step === 'hands') forcePlacement();
    return;
  }
  calibration = null;
  statusNote = '';
  clearShift();
  setHands(2);
  resetKeyboard();
  replaceStartedAt = performance.now();
  statusNote = '手を置いて1秒止めると、そこに鍵盤が出ます';
};
const VIEW_NAMES = ['机の上 3D', '元の画面 2D', '鍵盤だけ', '上からの図'];
let currentView = 0;
function setView(n) {
  currentView = n;
  viewStyle = Math.max(0, n - 1);
  draggedCorner = -1;
  byId('view').textContent = '表示：' + VIEW_NAMES[n];
  const want = n !== 1; // 2Dにするのは「元の画面 2D」を選んだ時だけ
  if (want !== is3dMode) {
    is3dMode = want;
    if (lastPlacementLog && pixelToKey) {
      handStates.forEach((S) => S.fingers.forEach((f) => releaseVoice(f.voice)));
      handStates.clear();
      runSafely('配置', () => placeKeyboard(lastPlacementLog));
    }
  }
  try {
    localStorage.setItem('view', n);
  } catch {}
}
byId('view').onclick = () => setView((currentView + 1) % 4);
try {
  setView(+(localStorage.getItem('view') ?? 0) % 4 || 0);
} catch {
  setView(0);
}
// iPhoneのSafariは、メモリを使いすぎたページを強制的に閉じる。AIを載せる数を減らして防ぐ
const userAgent = globalThis.navigator?.userAgent ?? '';
const isPhone =
  /iPhone|iPad|iPod/.test(userAgent) ||
  (/Macintosh/.test(userAgent) && globalThis.navigator.maxTouchPoints > 1); // iPadはMacと名乗る
let isLight = isPhone;
try {
  const saved = localStorage.getItem('light');
  if (saved !== null) isLight = saved === '1';
} catch {}
// 落ちるとその場では何も残せないので、進んだ段階を先に書いておき、次に開いた時に表示する
let stage = '';
function markStage(name) {
  if (stage === name) return;
  stage = name;
  if (name) flight?.note(`段階：${name}`);
  saveStage();
}
function saveStage() {
  try {
    if (stage && !document.hidden) localStorage.setItem('stage', stage);
    else localStorage.removeItem('stage');
  } catch {}
}
window.addEventListener?.('pagehide', () => {
  stage = '';
  saveStage();
});
let crashedStage = null;
byId('show-log').onclick = () => {
  examResult = flight.describe();
  byId('mark').textContent = examResult;
  byId('mark').hidden = false;
};
try {
  crashedStage = localStorage.getItem('stage');
  localStorage.removeItem('stage');
  if (crashedStage) {
    isLight = true;
    localStorage.setItem('light', '1');
    localStorage.removeItem('worker');
    byId('s').textContent = `前回は「${crashedStage}」で止まりました。軽い動作で始めます（版59）`;
  }
} catch {}
if (flight.previousVerdict)
  byId('s').textContent =
    `前回止まった原因の判定：${flight.previousVerdict}。軽い動作で始めます（版59）`;
byId('lit').textContent = `動作：${isLight ? '軽い' : 'ふつう'}`;
byId('lit').onclick = () => {
  try {
    localStorage.setItem('light', isLight ? '0' : '1');
    stage = '';
    saveStage();
    globalThis.location.reload();
  } catch {}
};
// 別スレッドは毎秒の枚数が増えるが、結果が届くまでは少し遅くなる。実機で比べて選べるようにする
let isWorkerWanted = false;
try {
  isWorkerWanted = localStorage.getItem('worker') === '1';
} catch {}
byId('wkr').textContent = `認識：${isWorkerWanted ? '別スレッド' : '標準'}`;
byId('wkr').onclick = () => {
  try {
    localStorage.setItem('worker', isWorkerWanted ? '0' : '1');
    stage = '';
    saveStage();
    globalThis.location.reload();
  } catch {}
};
byId('ped').onclick = toggleSustain;
byId('flip').onclick = () => {
  isFaceChecked = true;
  isFlipped = !isFlipped;
  restingHands = null;
  replaceKeyboard();
};
byId('kfl').onclick = () => {
  isLikeRealPiano = !isLikeRealPiano;
  try {
    localStorage.setItem('realPiano', +isLikeRealPiano);
  } catch {}
  replaceKeyboard();
};
try {
  isLikeRealPiano = localStorage.getItem('realPiano') !== '0';
} catch {}
function eventToPixel(e) {
  const r = canvas.getBoundingClientRect();
  const k = Math.min(r.width / canvas.width, r.height / canvas.height);
  return toScreen([
    ((e.clientX - r.left - (r.width - canvas.width * k) / 2) / k - viewZoom.x) / viewZoom.k,
    ((e.clientY - r.top - (r.height - canvas.height * k) / 2) / k - viewZoom.y) / viewZoom.k,
  ]);
}
canvas.onpointerdown = (e) => {
  if (wizard || calibration || (viewStyle && pixelToKey)) return;
  const q = eventToPixel(e);
  if (
    pixelToKey &&
    keyToPixel &&
    !(
      cornerPixels.some((p) => Math.hypot(p[0] - q[0], p[1] - q[1]) < canvas.width * 0.07) &&
      !deskPlane
    )
  ) {
    // 鍵盤の中をつかんだら全体を動かす
    const at_ = applyHomography(homography(cornerPixels, KEYBOARD_CORNERS) ?? pixelToKey, ...q);
    if (at_[0] > -0.3 && at_[0] < whiteNotes.length + 0.3 && at_[1] > -0.15 && at_[1] < 1.15) {
      grabbedKeyboard = {
        q,
        pts: cornerPixels.map((p) => [...p]),
        mx: userAdjustment.mx,
        my: userAdjustment.my,
      };
      if (deskPlane) grabbedKeyboard.p = pixelToDesk({ ...deskPlane, d: deskPlane.d + 7 }, ...q);
      canvas.setPointerCapture(e.pointerId);
      isProvisional = false;
    }
    if (grabbedKeyboard || deskPlane) return;
  }
  if (pixelToKey) {
    draggedCorner = cornerPixels.findIndex(
      (p) => Math.hypot(p[0] - q[0], p[1] - q[1]) < canvas.width * 0.07,
    );
    if (draggedCorner >= 0) {
      deskPlane = null;
      isProvisional = false;
      canvas.setPointerCapture(e.pointerId);
      handStates.forEach((x) => x.fingers.forEach((f) => releaseVoice(f.voice)));
      handStates.clear();
    }
    return;
  }
  cornerPixels.push(q);
  if (cornerPixels.length === 4) {
    updateHomographies();
    if (!pixelToKey) resetKeyboard();
  }
};
// 遠くの机は画面の数ピクセルが数cmになるので、一度に動かせる量を抑える
const MAX_SHIFT_MM = 100;
const limitShift = (mm) => Math.min(MAX_SHIFT_MM, Math.max(-MAX_SHIFT_MM, mm));
function moveKeyboard(q) {
  if (deskPlane) {
    const p = pixelToDesk({ ...deskPlane, d: deskPlane.d + 7 }, ...q);
    if (!p || !grabbedKeyboard.p) return;
    userAdjustment.mx = limitShift(grabbedKeyboard.mx + p[0] - grabbedKeyboard.p[0]);
    userAdjustment.my = limitShift(grabbedKeyboard.my + p[1] - grabbedKeyboard.p[1]);
    placeKeyboardOnDesk(lastDeskLog);
  } else {
    cornerPixels = grabbedKeyboard.pts.map((p) => [
      p[0] + q[0] - grabbedKeyboard.q[0],
      p[1] + q[1] - grabbedKeyboard.q[1],
    ]);
    updateHomographies();
  }
}
canvas.onpointermove = (e) => {
  if (grabbedKeyboard) moveKeyboard(eventToPixel(e));
  else if (draggedCorner >= 0) {
    cornerPixels[draggedCorner] = eventToPixel(e);
    updateHomographies();
  }
};
canvas.onpointerup = canvas.onpointercancel = () => {
  grabbedKeyboard = null;
  draggedCorner = -1;
  backgroundAnchor = null;
};

byId('go').onclick = async () => {
  // 傾きセンサーの許可は、ボタンを押した瞬間にしか求められない
  const O = globalThis.DeviceOrientationEvent;
  const M = globalThis.DeviceMotionEvent;
  const ask = Promise.all(
    [O?.requestPermission?.(), M?.requestPermission?.()].map((p) =>
      Promise.resolve(p).catch(() => '拒否'),
    ),
  ).then(
    (x) =>
      (sensorPermission =
        !O && !M
          ? '機能なし'
          : x.map((v) => (v === 'granted' || v === undefined ? '許可' : '拒否')).join('/') +
            (globalThis.isSecureContext === false ? '(httpsでない)' : '')),
  );
  window.addEventListener?.('devicemotion', handleMotion);
  window.addEventListener?.('deviceorientation', handleOrientation);
  byId('go').disabled = true;
  byId('s').textContent = 'カメラと手の認識を準備しています…';
  try {
    markStage('カメラの準備');
    flight.start(readFlightState);
    speak('準備しています'); // 音声案内も、押した直後に1度話さないと使えない
    await startAudio();
    await ask;
    await openCamera();
    markStage('手のAIの読み込み');
    const base = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
    const V = await import(base + '/vision_bundle.mjs');
    const files = await V.FilesetResolver.forVisionTasks(base + '/wasm');
    const model = (n, d = 'GPU') => ({
      baseOptions: {
        modelAssetPath: `https://storage.googleapis.com/mediapipe-models/${n}/float16/1/${n.split('/')[1]}.task`,
        delegate: d,
      },
      runningMode: 'VIDEO',
    });
    const handModel = 'hand_landmarker/hand_landmarker';
    const handOptions = {
      numHands: 2,
      minHandDetectionConfidence: 0.5,
      minHandPresenceConfidence: 0.5,
      minTrackingConfidence: 0.45,
    };
    // 比べて試すため: URLに ?conf=0.3 を付けると、手を認識する確信度の下限を変える。付けなければ上の値
    if (confidenceOverride)
      Object.assign(handOptions, {
        minHandDetectionConfidence: confidenceOverride,
        minHandPresenceConfidence: confidenceOverride,
        minTrackingConfidence: confidenceOverride,
      });
    restartHandTracker = async () => {
      handTracker?.close();
      isEngineLost = false;
      engineErrors = 0;
      handTracker = await createHandTracker({
        isWorkerAllowed: isWorkerWanted,
        isRaceWanted: !isLight,
        track: flight.track,
        createLandmarker: (delegate, numHands) =>
          V.HandLandmarker.createFromOptions(files, {
            ...model(handModel, delegate),
            ...(delegate === 'GPU' && { canvas: watchedCanvas() }),
            ...handOptions,
            numHands,
          }),
        video,
        moduleBase: base,
        modelUrl: model(handModel).baseOptions.modelAssetPath,
        options: handOptions,
      });
      handTracker.onResult = (res, shot, ms) => runSafely('手', () => handleHands(res, shot, ms));
    };
    await restartHandTracker();
    markStage('顔のAIの読み込み');
    faceLandmarker = await flight.track('顔のAIの読み込み', () =>
      V.FaceLandmarker.createFromOptions(
        files,
        model('face_landmarker/face_landmarker', isLight ? 'CPU' : 'GPU'), // GPUの負担を減らす
      ),
    );
    // 体の認識は後から読み込む。失敗してもピアノは使える。軽い動作では載せない
    if (!isLight)
      V.PoseLandmarker?.createFromOptions(files, model('pose_landmarker/pose_landmarker_lite'))
        .then((p) => (poseLandmarker = p))
        .catch(() => {});
    byId('start').remove();
    byId('bar').hidden = false;
    startWizard();
    lastFrameAt = lastProgressAt = performance.now();
    setInterval(checkFrozen, 1000).unref?.();
    startFrameLoop();
  } catch (e) {
    stage = '';
    saveStage();
    byId('s').textContent =
      '始められませんでした。httpsで開き、カメラを許可して、通信を確認してから再読み込みしてください。（' +
      e.message +
      '）';
  }
};
