// 模擬の手でアプリ全体(合わせ→演奏)を動かし、狙った鍵と鳴った鍵を比べる
import { bundleScript } from '../tools/bundle.mjs';
const [, , file, fpsA = '30', noiseA = '1', seedA = '1', dropA = '0.02', verbose] = process.argv;
const fps = +fpsA,
  noise = +noiseA;
let seed = +seedA * 7919;
const rnd = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32;
};
const gs = () => Math.sqrt(-2 * Math.log(rnd() + 1e-9)) * Math.cos(6.283 * rnd());
let now = 1000,
  cb = null;
const els = {},
  E_ = process.env;
const ctx = new Proxy(
  {},
  {
    get: (t, k) =>
      k in t
        ? t[k]
        : k === 'getImageData'
          ? (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) })
          : () => {},
    set: (t, k, v) => ((t[k] = v), true),
  },
);
const el = (id) =>
  (els[id] ??= {
    id,
    style: {},
    value: id === 'sens' ? '1.2' : '20',
    classList: {
      toggle() {},
      contains() {
        return true;
      },
    },
    getContext: () => ctx,
    remove() {},
    width: 0,
    height: 0,
    play() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 480 }),
    videoWidth: 640,
    videoHeight: 480,
    requestVideoFrameCallback(f) {
      cb = f;
    },
    setPointerCapture() {},
  });
const played = [];
const released = [];
const stub = {
  document: { getElementById: el, body: { classList: { toggle() {} } } },
  performance: { now: () => now },
  matchMedia: () => ({ matches: false }),
  window: {
    addEventListener(name, f) {
      if (name === 'deviceorientation') stub.tiltf = f;
    },
  },
  screen: { orientation: { angle: +(process.env.ANG ?? 90) } },
  localStorage: {
    getItem: (k) => (k === 'view' ? (process.env.VIEW ?? null) : null),
    setItem() {},
  },
  navigator: { mediaDevices: { getUserMedia: async () => ({}) } },
  OffscreenCanvas: class {
    constructor(w, h) {
      this.width = w;
      this.height = h;
    }
    getContext() {
      return ctx;
    }
  },
  AudioContext: class {
    sampleRate = 8000;
    currentTime = 0;
    async resume() {}
    createBuffer(a, n) {
      return { getChannelData: () => new Float32Array(n) };
    }
    createBufferSource() {
      return { connect: (x) => x, start() {} };
    }
    createGain() {
      return { gain: { setTargetAtTime() {} }, connect: (x) => x };
    }
  },
};
let scene = () => [];
stub._V = {
  FilesetResolver: { forVisionTasks: async () => ({}) },
  HandLandmarker: {
    createFromOptions: async () => ({
      detectForVideo: () => {
        const l = scene();
        return {
          landmarks: l,
          worldLandmarks: l.map((x) => x.w),
          handedness: l.map(() => [{ categoryName: 'x' }]),
        };
      },
    }),
  },
  FaceLandmarker: {
    createFromOptions: async () => ({
      detectForVideo: () => {
        if (process.env.FACEERR && now > 30000) throw new Error('face');
        const L = [];
        if (!process.env.NOFACE)
          for (let i = 0; i < 468; i++)
            L.push({ x: 0.5, y: i === 10 ? 0.2 : i === 152 ? 0.5 : i === 1 ? 0.36 : 0.3 });
        return { faceLandmarks: L.length ? [L] : [] };
      },
    }),
  },
};
if (E_.BODY)
  stub._V.PoseLandmarker = {
    createFromOptions: async () => ({
      detectForVideo: () => {
        const ez = +(E_.EYEZ ?? 475),
          by = -DIST - +(E_.BACK ?? 250),
          J = Array.from({ length: 33 }, () => [0, by, ez - 900]),
          S = {
            0: [0, by + 25, ez - 35],
            2: [-30, by, ez],
            5: [30, by, ez],
            7: [-70, by - 90, ez - 15],
            8: [70, by - 90, ez - 15],
            11: [-180, by - 90, ez - 230],
            12: [180, by - 90, ez - 230],
            13: [-230, by + 40, ez - 400],
            14: [230, by + 40, ez - 400],
          };
        for (const k in S) J[k] = S[k];
        const C = J.map((p) => cam(...p)),
          sc = 1 + gs() * 0.05,
          L = C.map((p, i) => {
            const q = pix(p);
            return {
              x: q[0] / 640 + gs() * 0.004,
              y: q[1] / 480 + gs() * 0.004,
              z: 0,
              visibility: S[i] && q[1] > 0 && q[1] < 480 ? 0.95 : 0.05,
            };
          });
        return {
          landmarks: [L],
          worldLandmarks: [
            C.map((p) => ({
              x: ((p[0] - C[24][0]) / 1000) * sc + gs() * 0.01,
              y: ((p[1] - C[24][1]) / 1000) * sc + gs() * 0.01,
              z: ((p[2] - C[24][2]) / 1000) * sc + gs() * 0.02,
            })),
          ],
        };
      },
    }),
  };
let src = "'use strict';\n" + bundleScript(file);
// HERR: 認識が見積もる指先の高さの誤差(mm、標準偏差)。0.5秒ほど続いてから変わる。合わせの後だけ入れる
const heightErrors = {};
const spikes = {};
globalThis.heightError = (k) => {
  if (!api?.ready()) return 0;
  // HBIAS: 合わせの後、左手だけ高さがまとまってずれる(mm)
  if (process.env.HBIAS && k >= 5) return +process.env.HBIAS;
  // HSPIKE: 叩いている間と着いた直後だけ、その指の高さが跳ねる(mm)
  if (process.env.HSPIKE) {
    const [h, f] = [k >= 5 ? 0 : 1, k % 5];
    if (lift[h][f] > 4) spikes[k] = now;
    return now - (spikes[k] ?? -1e9) < 160 ? +process.env.HSPIKE : 0;
  }
  if (!process.env.HERR) return 0;
  const q = (heightErrors[k] ??= { v: 0, t: now });
  const keep = Math.exp((q.t - now) / 500);
  q.v = q.v * keep + gs() * Math.sqrt(1 - keep * keep) * +process.env.HERR;
  q.t = now;
  return q.v;
};
// PALM: 左手の掌の位置だけが、ときどき大きく飛ぶ(鍵の数)。0.8秒ごとに3割の確率で0.8秒続く
globalThis.palmError = (side) => {
  if (!process.env.PALM || !api?.ready() || side !== 1) return 0;
  const n = Math.floor(now / 800);
  return Math.abs(Math.sin(n * 12.9898) * 43758.5453) % 1 < 0.3 ? +process.env.PALM : 0;
};
src = src.replace(
  'return (dot(at, deskPlane.ux) - key.first) / key.w;',
  'return (dot(at, deskPlane.ux) - key.first) / key.w + globalThis.palmError(handSide(lm));',
);
src = src.replace(
  'dot(contactPlane.n, p[i]) +',
  'globalThis.heightError(k) + dot(contactPlane.n, p[i]) +',
);
src = src
  .replace(/await import\(base[^)]*\)/, '_V')
  .replace(/await import\(/g, 'await _imp(')
  .replace(
    'function playNote(note, strength, delay = 0) {',
    'function playNote(note, strength, delay = 0) {__p(note, strength);',
  )
  .replace(
    'function releaseVoice(voice, delay = 0) {',
    'function releaseVoice(voice, delay = 0) {if (voice) __p(voice.note, null);',
  );
src +=
  ';return{litAt(x,f){let b=null,d=1e9;for(const h of trackedHands){const e=Math.abs(h.lm[0].x-x);if(e<d){d=e;b=h}}if(!b)return null;const m=noteUnderFinger(b.id,f,b.lm[TIP_JOINTS[f]]);const i=whiteNotes.indexOf(m);return i<0?[NaN,1]:[i,0]},drawn(x,f){let b=null,d=1e9;for(const h of trackedHands){const e=Math.abs(h.lm[0].x-x);if(e<d){d=e;b=h}}if(!b)return null;const p=b.lm[TIP_JOINTS[f]];return applyHomography(pixelToKey,p.x*canvas.width,p.y*canvas.height)},shown(x,f){let b=null,d=1e9;for(const h of trackedHands){const e=Math.abs(h.lm[0].x-x);if(e<d){d=e;b=h}}return b&&noteUnderFinger(b.id,f,b.lm[TIP_JOINTS[f]])},get up(){return upVector},get desk(){return deskPlane},get fk(){return focalRatio},get N(){return whiteNotes.length},get H(){return pixelToKey},get Hi(){return keyToPixel},homography,map:applyHomography,noteAt,errors:()=>lastError,ready:()=>!!pixelToKey&&!wizard&&!calibration}';
const AF = Object.getPrototypeOf(async function () {}).constructor;
var api;
api = await new AF(...Object.keys(stub), '_imp', '__p', src)(...Object.values(stub), null, (m, v) =>
  (v === null ? released : played).push({ t: now, m, v }),
);
// 手: 内カメラの生画像。手首が上、指先が下(カメラ寄り)。画面の左右は鏡
let TILT = (+(process.env.TILT ?? 30) * Math.PI) / 180;
const E = process.env,
  D = Math.PI / 180,
  ROLL = +(E.ROLL ?? 0) * D,
  HGT = +(E.HGT ?? 180),
  FK = +(E.FK ?? 0.72),
  SC = +(E.SCALE ?? 1),
  HANDS = +(E.HANDS ?? 2);
// 世界(mm): x=弾く人の右, y=奥(スマホ側), z=上。スマホは原点の上HGT
const X = [-52, -26, -2, 21, 43],
  Y = [45, 88, 97, 90, 72];
let up0, upc;
const setUp = () => {
  up0 = [0, -Math.cos(TILT), -Math.sin(TILT)];
  upc = [
    up0[0] * Math.cos(ROLL) - up0[1] * Math.sin(ROLL),
    up0[0] * Math.sin(ROLL) + up0[1] * Math.cos(ROLL),
    up0[2],
  ];
};
setUp();
const cam = (x, y, z) => {
  const Z0 = z - HGT,
    X1 = -x,
    yy = -Z0 * Math.cos(TILT) - -y * Math.sin(TILT) * 1,
    zz = -Z0 * Math.sin(TILT) + -y * Math.cos(TILT);
  return [X1 * Math.cos(ROLL) - yy * Math.sin(ROLL), X1 * Math.sin(ROLL) + yy * Math.cos(ROLL), zz];
};
const pix = (p) => [(p[0] / p[2]) * 640 * FK + 320, (p[1] / p[2]) * 640 * FK + 240];
const DIST = +(E.DIST ?? 330);
let slideOff = [0, 0];
const pos = (h) => [
  (HANDS === 1 ? 0 : h ? 62 : -62) + wob[h][0] + slideOff[0],
  -DIST - 95 - away + wob[h][1] + slideOff[1],
];
const lift = [
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
  ],
  wob = [
    [0, 0],
    [0, 0],
  ];
const JN = +(E.JN ?? 1);
const YAW = +(E.YAW ?? 0) * D,
  HARD = +(E.HARD ?? 1);
let liftZ = 0,
  away = 0;
// REAL: 実機に近い誤差の強さ(1で版28の実機の点数に近い)。値は実測ではなく、点数が合うように決めた仮のもの
// - 前のコマに引っぱられる遅れ - 数コマ続くぶれ(手全体と関節ごと) - 立体形状の、続くゆがみ
const REAL = +(E.REAL ?? 0);
const persist = (old, keep, size) => old * keep + Math.sqrt(1 - keep * keep) * gs() * size;
// 手はじっとしているつもりでも少しずつ動き、指を上げると手全体もつられて動く
const drift = { 0: [0, 0, 0], 1: [0, 0, 0] };
function moveHands(ms) {
  if (!REAL) return;
  const keep = Math.exp(-ms / 2500);
  for (const h of [0, 1])
    drift[h] = drift[h].map((v, i) => persist(v, keep, [5, 5, 1.5][i] * REAL));
}
// 合わせの後、弾く時だけ姿勢が変わる人。WRIST 手首を上げる(mm)、SHIFTY 前後(+でスマホ側)、SHIFTX 左右、TWIST 手の向き(度)
function repose(h, [x, y, z]) {
  if (!api?.ready()) return [x, y, z];
  const [cx, cy] = pos(h);
  const a = +(E.TWIST ?? 0) * D * (h ? 1 : -1);
  const [u, v] = [x - cx, y - cy];
  const reach = Math.max(0, Math.min(1, 1 - v / 85)); // 手首ほど大きく、指先は机のまま
  return [
    cx + u * Math.cos(a) - v * Math.sin(a) + +(E.SHIFTX ?? 0),
    cy + u * Math.sin(a) + v * Math.cos(a) + +(E.SHIFTY ?? 0),
    z + reach * +(E.WRIST ?? 0),
  ];
}
// 技法の試験での、手ごとの移動。travels に [手, 始まり, 終わり, 横の行き先(mm), 途中で上げる高さ, 着いた後の高さ] を並べる
const travel = [
  [0, 0],
  [0, 0],
];
const travels = [];
const base = [0, 0];
function travelHands() {
  while (travels.length && now >= travels[0][2]) {
    const [h, , , x, , z] = travels.shift();
    base[h] = x;
    travel[h] = [x, z ?? 0];
  }
  for (const [h, from, to, x, arc] of travels) {
    if (now < from) continue;
    const r = (now - from) / (to - from);
    travel[h] = [base[h] + (x - base[h]) * r, arc * Math.sin(Math.PI * r)];
  }
}
function joints(h) {
  const up = REAL ? Math.max(...lift[h]) : 0;
  const [dx, dy, dz] = drift[h];
  return joints0(h).map(([x0, y0, z0]) => {
    const [x, y, z] = repose(h, [
      x0 + dx + travel[h][0],
      y0 + dy - up * 0.1,
      z0 + Math.max(0, dz) + up * 0.12 + travel[h][1],
    ]);
    const b = y + DIST;
    return [
      x * Math.cos(YAW) - b * Math.sin(YAW),
      x * Math.sin(YAW) + b * Math.cos(YAW) - DIST,
      z + liftZ,
    ];
  });
}
function joints0(h) {
  const [cx, cy] = pos(h),
    s = h ? 1 : -1,
    J = [[cx, cy, 28]];
  for (let f = 0; f < 5; f++)
    for (let j = 0; j < 4; j++) {
      const r = j / 3,
        b = [30, 62, 66, 62, 54][f];
      J.push([
        cx + X[f] * s * (f ? 0.85 + 0.15 * r : 0.5 + 0.5 * r),
        cy + b + (Y[f] - b) * r,
        (f ? 46 : 28) * (1 - r) + 22 * Math.sin(3.14 * r) + 7 + lift[h][f] * r,
      ]);
    }
  return J;
}
const pose = { 0: [1, 0], 1: [1, 0] };
const track = { 0: null, 1: null };
function addRealErrors(h, L) {
  if (!REAL) return L;
  const T = (track[h] ??= {
    at: now,
    out: null,
    whole: [0, 0],
    each: L.map(() => [0, 0]),
    bend: L.map(() => [0, 0, 0]),
  });
  const frames = Math.min(6, (now - T.at) / 60);
  T.at = now;
  const keep = 0.8 ** frames;
  T.whole = T.whole.map((v) => persist(v, keep, (1.5 * REAL) / 640));
  T.each = T.each.map((e) => e.map((v) => persist(v, keep, (2 * REAL) / 640)));
  T.bend = T.bend.map((e) => e.map((v) => persist(v, 0.93 ** frames, 0.0025 * REAL)));
  const follow = 1 - (0.4 * Math.min(1, REAL)) ** Math.max(0.5, frames);
  const out = L.map((p, i) => {
    const x = p.x + T.whole[0] + T.each[i][0];
    const y = p.y + T.whole[1] + T.each[i][1];
    const o = T.out?.[i];
    return { x: o ? o.x + (x - o.x) * follow : x, y: o ? o.y + (y - o.y) * follow : y, z: 0 };
  });
  const w = L.w.map((p, i) => {
    const q = { x: p.x + T.bend[i][0], y: p.y + T.bend[i][1], z: p.z + T.bend[i][2] };
    const o = T.out?.w[i];
    if (!o) return q;
    return {
      x: o.x + (q.x - o.x) * follow,
      y: o.y + (q.y - o.y) * follow,
      z: o.z + (q.z - o.z) * follow,
    };
  });
  T.out = out;
  out.w = w;
  return out;
}
function hand(h) {
  const C = joints(h).map((p) => cam(...p)),
    m = [0, 1, 2].map((i) => C.reduce((a, p) => a + p[i], 0) / 21);
  // 認識側の実寸形状: 手の大きさの個人差、傾きの誤差、関節ごとの誤差
  const po = pose[h];
  po[0] += (1 + gs() * 0.02 * HARD - po[0]) * 0.2;
  po[1] += (gs() * 0.08 * HARD + (HARD > 1 ? 0.12 : 0) + +(E.LEAN ?? 0) - po[1]) * 0.2;
  const L = C.map((p) => {
    const q = pix(p);
    const out = q[1] > 474 || q[1] < 6 || q[0] < 6 || q[0] > 634,
      k = noise + (out ? 14 : 0);
    return {
      x: (Math.min(655, Math.max(-15, q[0])) + gs() * k) / 640,
      y: (Math.min(492, Math.max(-12, q[1])) + gs() * k) / 480,
      z: 0,
    };
  });
  L.w = C.map((p) => {
    const pq = pix(p),
      ow = pq[1] > 474 || pq[1] < 6 || pq[0] < 6 || pq[0] > 634 ? 0.007 : 0;
    const q = p.map((v, i) => ((v - m[i]) * po[0]) / SC / 1000 + gs() * ow);
    return {
      x: q[0] + gs() * 0.001 * JN,
      y: q[1] * Math.cos(po[1]) - q[2] * Math.sin(po[1]) + gs() * 0.001 * JN,
      z: q[1] * Math.sin(po[1]) + q[2] * Math.cos(po[1]) + gs() * 0.002 * JN,
    };
  });
  return addRealErrors(h, L);
}
scene = () => {
  const m0 = els.msg?.textContent ?? '',
    at = /止めてください|位置/.test(m0);
  if (at && E.TAP && !stub.tapped) {
    stub.tapped = 1;
    els.c.onpointerdown?.({ clientX: 200, clientY: 150, pointerId: 1 });
  }
  if (at && E.GONE) return [];
  if (at && E.MOVE) {
    wob.forEach((w, i) => {
      w[0] = 60 * Math.sin(now / 300 + i);
    });
  }
  if (at && E.BLINK && now % 700 > 120) return [];
  let l = (HANDS === 1 ? [1] : [0, 1]).filter(
    (h) => rnd() > +dropA && !(E.FLICK && h && now % 1300 < 550),
  );
  if (E.JIT) {
    const k = +E.JIT;
    wob.forEach((w, i) => {
      if (!api?.ready()) {
        w[0] = k * Math.sin(now / 260 + i);
        w[1] = k * Math.cos(now / 330 + i);
      }
    });
  }
  l = l.map(hand);
  if (E.SWAP && rnd() < 0.5) l.reverse();
  return l;
};
const tick = async () => {
  const dt = 1000 / fps;
  const step = dt * (0.85 + 0.3 * rnd());
  now += step;
  moveHands(step);
  if (E.SENSOR !== '0') {
    const U0 = -upc[1],
      U1 = upc[0],
      U2 = upc[2],
      b = Math.asin(U1),
      g = Math.atan2(-U0, U2);
    stub.tiltf?.({ beta: b / D + +(E.TERR ?? 0), gamma: g / D + +(E.TERR ?? 0) });
  }
  const f = cb;
  cb = null;
  await f(now, { captureTime: now - 20 });
};
await els.go.onclick();
if (!cb) {
  console.log('起動失敗', els.s.textContent);
  process.exit(1);
}
// 1打鍵: 90msで上げ、70msで下ろす。隣の指が25〜45%つられる
let act = null;
const taps = [];
const ENSLAVING = {
  1: [
    [0, 0],
    [1, 0],
    [0.21, 0.09],
    [0.07, 0.05],
    [0.03, 0.03],
  ],
  2: [
    [0, 0],
    [0.25, 0.11],
    [1, 0],
    [0.4, 0.15],
    [0.1, 0.05],
  ],
  3: [
    [0, 0],
    [0.13, 0.21],
    [0.38, 0.3],
    [1, 0],
    [0.31, 0.21],
  ],
  4: [
    [0, 0],
    [0.09, 0.05],
    [0.25, 0.14],
    [0.64, 0.29],
    [1, 0],
  ],
};
// 技法の試験(TECH)で使う、同時にいくつでも重なる打鍵。着地の時刻 land と、上げる高さ A、上げてから着くまでの長さ span
const strokes = [];
function liftForStrokes() {
  travelHands();
  for (const s of strokes) {
    const e = now - (s.land - s.span);
    if (s.pose) {
      // 打鍵ではなく、その間ずっと同じ高さに構える指
      // 上げ下げは0.2秒かけてなめらかに
      const up = Math.min(1, Math.max(0, Math.min((now - s.from) / 200, (s.land - now) / 200)));
      lift[s.h][s.f] = Math.max(lift[s.h][s.f], s.A * up);
      continue;
    }
    if (e < 0 || e > s.span + (s.off ?? 0)) continue;
    const r = e / s.span;
    // 前半で上げ、後半で下ろす。スタッカートは、着いてすぐ離し、そっと戻す
    const after = e - s.span;
    let up = 0;
    if (r < 0.5) up = r * 2;
    else if (r < 0.68) up = 1;
    else if (r < 1) up = 1 - (r - 0.68) / 0.32;
    else if (s.off)
      up = after < 60 ? after / 100 : Math.max(0, 0.6 * (1 - (after - 60) / (s.off - 60)));
    lift[s.h][s.f] = Math.max(lift[s.h][s.f], s.A * up);
    const coupled = ENSLAVING[s.f];
    if (coupled && E.ENSLAVE)
      coupled.forEach(([mean, sd], n) => {
        if (
          n === s.f ||
          !mean ||
          strokes.some((o) => o !== s && o.h === s.h && o.f === n && Math.abs(o.land - s.land) < 80)
        )
          return;
        const ratio = Math.min(0.9, Math.max(0, mean + sd * Math.sin(s.land * 1.7 + n * 2.3)));
        lift[s.h][n] = Math.max(lift[s.h][n], s.A * up * ratio);
      });
    else if (!s.f && E.ENSLAVE) lift[s.h][1] = Math.max(lift[s.h][1], s.A * up * 0.2); // 親指につられる人差し指(仮の値)
  }
}
function upd() {
  // HOVER: 弾いている間、指を机から浮かせておく高さ(mm)。叩く指だけが机に着く
  const hover = api?.ready() ? +(E.HOVER ?? 0) : 0;
  lift.forEach((a) => a.fill(hover));
  if (E.TECH && api?.ready()) {
    liftForStrokes();
    return;
  }
  if (!act) return;
  const e = (now - act.t) / (api.ready() ? +(process.env.FAST ?? 1) : 1);
  const a = e < 110 ? e / 110 : e < 150 ? 1 : e < 220 ? 1 - (e - 150) / 70 : 0;
  const rise = e < 110 ? 1 - e / 110 : e > 400 ? Math.min(1, (e - 400) / 110) : 0;
  lift[act.h][act.f] = act.A * a + hover * rise;
  // WHOLE: 指だけでなく、手ごとこの高さ(mm)まで上げて叩く人
  if (E.WHOLE && api.ready()) travel[act.h] = [0, +E.WHOLE * act.whole * a];
  // つられた指は少し先に動き終わる
  const e2 = e + (E.LAG ? -E.LAG * (1 + 0.5 * Math.sin(act.t)) : 25),
    b = e2 < 0 ? 0 : e2 < 110 ? e2 / 110 : e2 < 150 ? 1 : e2 < 220 ? 1 - (e2 - 150) / 70 : 0;
  for (const n of [act.f - 1, act.f + 1])
    if (n >= 0 && n < 5) lift[act.h][n] = act.A * act.co * b + hover;
  if (E.LAG)
    for (const n of [act.f - 2, act.f + 2])
      if (n >= 0 && n < 5) lift[act.h][n] = act.A * act.co * 0.7 * b;
  // 実測のつられ(平均, 標準偏差)。行=動かした指、列=つられた指。親指は測定なし
  // 関節角の割合で、楽器経験の短い13人(PMC5167409)。遅れの実測は見つからず、0〜80msと仮定
  if (E.ENSLAVE)
    ENSLAVING[act.f]?.forEach(([mean, sd], n) => {
      if (n === act.f || !mean) return;
      const ratio = Math.min(0.95, Math.max(0, mean + sd * Math.sin(act.t * 1.7 + n * 2.3)));
      const d = e - 40 * (1 + Math.sin(act.t + n));
      const pose = d < 0 ? 0 : d < 110 ? d / 110 : d < 150 ? 1 : d < 220 ? 1 - (d - 150) / 70 : 0;
      lift[act.h][n] = act.A * ratio * pose;
    });
}
const wait = async (ms, f) => {
  const e = now + ms;
  while (now < e) {
    upd();
    f?.();
    await tick();
  }
};
const tap = async (h, f) => {
  act = {
    h,
    f,
    t: now,
    A: (REAL ? 15 + rnd() * 15 : 26 + rnd() * 14) * (api.ready() ? +(process.env.SOFT ?? 1) : 1),
    co: +(process.env.CO ?? 0.25) + 0.2 * rnd(),
    whole: E.WHOLE ? 0.5 + rnd() : 0,
  };
  await wait(520 * (api?.ready() ? +(process.env.FAST ?? 1) : 1));
  act = null;
};
let g = 0;
const T0 = now;
let last = '';
let fidgets = 0;
while (!api.ready() && now - T0 < 150000 && g++ < 9000) {
  if (/叩いて/.test(els.msg?.textContent ?? els.s?.textContent)) {
    await tap(g % 2, (1 + (g % 4)) | 0);
    if (E.SLOWCAL) await wait(+E.SLOWCAL); // 間をあけてゆっくり叩く人
  } else if (/滑らせ/.test(els.msg?.textContent)) {
    const q0 = now;
    slideOff = [
      (E.SMALL ? 20 : 60) * Math.sin(now / 1700),
      (E.SMALL ? 18 : 70) * Math.sin(now / 2600),
    ];
    await wait(33);
  } else if (/倒して/.test(els.msg?.textContent) && !E.STUBBORN) {
    TILT += 0.01;
    setUp();
    await wait(33);
  } else if (/離して/.test(els.msg?.textContent) && away < 400 && !E.STUBBORN) {
    away += 4;
    await wait(33);
  } else if (E.FIDGET && /動かさないで/.test(els.msg?.textContent) && fidgets < +E.FIDGET) {
    // 「動かさないで」の間に、つい指を動かしてしまう人。FIDGET は回数
    await tap(fidgets++ % 2, 1 + (fidgets % 4));
  } else {
    slideOff = [0, 0];
    await wait(200);
  }
}
slideOff = [0, 0];
if (api.ready()) console.log('合わせ', Math.round((now - T0) / 1000) + '秒');
if (!api.ready()) {
  console.log(
    JSON.stringify({ err: '合わせが終わらない', msg: els.msg?.textContent ?? els.s?.textContent }),
  );
  process.exit();
}
let ok = 0,
  miss = 0,
  wrong = 0,
  extra = 0,
  delay = [],
  underHits = 0,
  black = 0;
// ===== 技法の試験 =====
// 決まった弾き方を続け、狙った鍵が鳴った割合(出た)と、狙っていない音の割合(余分)を数える
if (E.TECH) {
  const lit = (h, f) => api.shown(pix(cam(...joints(h)[0]))[0] / 640, f);
  const pick = (list) => list[(rnd() * list.length) | 0];
  const ioi = +(E.IOI ?? 700); // 次の音までの時間(ms)
  const wanted = [];
  const SHAPES = {
    // [手, 指] の組。null は順番に指を替える
    single: () => [[pick([0, 1]), 1 + ((rnd() * 4) | 0)]],
    thumb: () => [[pick([0, 1]), 0]],
    chord2: () =>
      pick([
        [1, 3],
        [1, 2],
        [2, 4],
        [0, 2],
        [2, 3],
        [1, 4],
      ]).map((f) => [1, f]),
    chord3: () =>
      pick([
        [0, 2, 4],
        [1, 2, 4],
        [0, 1, 3],
        [0, 2, 3],
      ]).map((f) => [pick([1]), f]),
    chord4: () => [0, 1, 2, 4].map((f) => [1, f]),
    chord5: () => [0, 1, 2, 3, 4].map((f) => [1, f]),
    hands10: () => [0, 1].flatMap((h) => [0, 1, 2, 3, 4].map((f) => [h, f])),
    octave: () => [0, 4].map((f) => [1, f]),
    hands2: () => [
      [0, 1 + ((rnd() * 4) | 0)],
      [1, 1 + ((rnd() * 4) | 0)],
    ],
    three: () => [
      [0, 1 + ((rnd() * 4) | 0)],
      ...pick([
        [1, 3],
        [2, 4],
        [0, 2],
      ]).map((f) => [1, f]),
    ],
    hands6: () => [...[0, 2, 4].map((f) => [0, f]), ...[0, 2, 4].map((f) => [1, f])],
    scale: (i) => [[1, [0, 1, 2, 3, 4, 3, 2, 1][i % 8]]],
    repeat: () => [[1, 1]],
    trill: (i) => [[1, 1 + (i % 2)]],
    tremolo: (i) => [[1, i % 2 ? 4 : 0]],
    alberti: (i) => [[0, [4, 0, 2, 0][i % 4]]],
    staccato: () => [[pick([0, 1]), 1 + ((rnd() * 4) | 0)]],
  };
  const KEY = 23.5;
  // 手が動く技法・音の長さや強さを見る技法。strokes と moves を並べ、正解は「その時に指の真下にある鍵」で決める
  const PLANS = {
    // 弱い音と強い音を交互に
    dynamics: (t, i) => stroke(t, 1, 1 + ((i >> 1) % 3), i % 2 ? 27 : 13),
    legato: (t, i) => stroke(t, 1, [0, 1, 2, 3, 4, 3, 2, 1][i % 8]),
    // 小指で低音を押さえたまま、ほかの指で3音
    bass: (t, i) => stroke(t, 0, [4, 1, 0, 1][i % 4]),
    arpeggio: (t) => [0, 1, 2, 4].forEach((f, k) => stroke(t + k * 80, 1, f, 20, 200)),
    grace: (t) => [1, 2].forEach((f, k) => stroke(t + k * 90, 1, f, 18, 150)),
    mordent: (t) => [2, 3, 2].forEach((f, k) => stroke(t + k * 120, 1, f, 17, 130)),
    // 親指くぐりを入れた、行きと帰りの8音ずつ
    thumbunder: (t, i) => {
      const k = i % 16;
      stroke(t, 1, [0, 1, 2, 0, 1, 2, 3, 4, 4, 3, 2, 1, 0, 2, 1, 0][k]);
      if (k === 3) travels.push([1, t - ioi * 0.8, t - 30, 0, 3]);
      if (k === 13) travels.push([1, t - ioi * 0.8, t - 30, -3 * KEY, 3]);
      if (!i) travels.push([1, t - 1500, t - 700, -3 * KEY, 0]); // 右端からはみ出さないよう、左に寄せて始める
    },
    leap: (t, i) => {
      if (!i) travels.push([0, t - 1500, t - 700, -3 * KEY, 0]); // 左手と重ならないようどけておく
      travels.push([1, t - 420, t - 90, i % 2 ? -5 * KEY : 0, 25]);
      stroke(t, 1, 2, 20, 180);
    },
    cross: (t, i) => {
      if (!i) travels.push([0, t - 1500, t - 700, 150, 0], [1, t - 1500, t - 700, -150, 0]);
      stroke(t, i % 2, 1 + (i % 3));
    },
    gliss: (t, i) => {
      if (!i) travels.push([0, t - 1500, t - 700, -3 * KEY, 0]); // 左手と重ならないようどけておく
      const x = i % 2 ? 0 : -7 * KEY;
      stroke(t, 1, 1);
      for (const f of [0, 2, 3, 4])
        strokes.push({ h: 1, f, A: 16, pose: true, from: t - 200, land: t + 700 });
      travels.push([1, t + 60, t + 660, x, 0]);
      for (let k = 1; k <= 7; k++)
        wanted.push({ h: 1, f: 1, land: t + 60 + (k * 600) / 7, m: null });
    },
    // 弾き終えて両手を机から引く。指は丸まり、ばらばらに動く。引いてから戻し、1回ごとに1音だけ弾く
    withdraw: (t) => {
      for (const h of [0, 1]) {
        const at = t - 1500 + rnd() * 150;
        travels.push([h, at, at + 900, 0, 50 + rnd() * 60]);
        for (let f = 1; f < 5; f++) {
          const from = at + 200 + rnd() * 200;
          strokes.push({
            h,
            f,
            A: 25 + rnd() * 30,
            pose: true,
            from,
            land: from + 400 + rnd() * 100,
          });
        }
      }
      stroke(t + 700, 1, 2);
    },
    // 手を持ち上げて隣へ置き直してから、1音だけ弾く。置いた時に鳴ったら余分
    rehop: (t, i) => {
      travels.push([1, t - 900, t - 640, i % 2 ? -1.5 * KEY : 0, 26]);
      stroke(t, 1, 1 + (i % 4));
    },
    wrist3: (t) => wristStroke(t, [0, 2, 4]),
    cluster: (t) => wristStroke(t, [0, 1, 2, 3, 4]),
  };
  function stroke(land, h, f, A = 21, span = 220) {
    strokes.push({ h, f, land, span, A: A * (0.9 + 0.2 * rnd()) });
    wanted.push({ h, f, land, m: null, hit: false });
  }
  function wristStroke(t, fingers) {
    travels.push([1, t - 260, t, 0, 26]);
    for (let f = 0; f < 5; f++)
      if (fingers.includes(f)) wanted.push({ h: 1, f, land: t, m: null, hit: false });
      else strokes.push({ h: 1, f, A: 14, pose: true, from: t - 450, land: t + 450 });
  }
  if (PLANS[E.TECH]) {
    await wait(500);
    const t0 = now + 1800;
    const from = played.length;
    const count = +(E.COUNT ?? 48);
    for (let i = 0; i < count; i++) PLANS[E.TECH](t0 + i * ioi, i);
    wanted.sort((p, q) => p.land - q.land);
    travels.sort((p, q) => p[1] - q[1]);
    // 境目の近くでは、隣の鍵も正解に入れる
    const under = ({ h, f }) => {
      const held = lift[h].slice();
      lift[h].fill(0);
      const [u] = api.map(api.H, ...pix(cam(...joints(h)[4 + 4 * f])));
      held.forEach((v, k) => (lift[h][k] = v));
      return new Set([u - 0.4, u, u + 0.4].map((x) => api.noteAt(x, 0.2)));
    };
    let next = 0;
    await wait(1800 + count * ioi + 900, () => {
      while (next < wanted.length && now >= wanted[next].land) {
        wanted[next].keys = under(wanted[next]);
        next++;
      }
    });
    let extra = 0;
    const late = [];
    for (const p of played.slice(from)) {
      const w = wanted.find(
        (q) => !q.by && q.keys?.has(p.m) && p.t > q.land - 90 && p.t < q.land + 330,
      );
      if (w) {
        w.by = p;
        late.push(p.t - w.land);
      } else extra++;
    }
    late.sort((x, y) => x - y);
    let hit = wanted.filter((q) => q.by).length / wanted.length;
    const offAt = (p) => released.find((q) => q.m === p.m && q.t >= p.t)?.t ?? 1e12;
    if (E.TECH === 'dynamics') {
      const pairs = wanted.slice(1).map((q, i) => [wanted[i], q]);
      hit =
        pairs.filter(([a, b], i) => a.by && b.by && (i % 2 ? a.by.v > b.by.v : a.by.v < b.by.v))
          .length / pairs.length;
    } else if (E.TECH === 'legato') {
      const pairs = wanted.slice(1).map((q, i) => [wanted[i], q]);
      hit =
        pairs.filter(([a, b]) => a.by && b.by && Math.abs(offAt(a.by) - b.by.t) < 200).length /
        pairs.length;
    } else if (E.TECH === 'bass') {
      const ok = wanted.map((q, i) =>
        i % 4 ? !!q.by : !!q.by && offAt(q.by) > q.land + 3 * ioi - 50,
      );
      hit = ok.filter(Boolean).length / ok.length;
    }
    console.log(
      JSON.stringify({
        hit: +hit.toFixed(3),
        extra: +(extra / wanted.length).toFixed(3),
        late: Math.round(late[late.length >> 1] ?? 0),
      }),
    );
    process.exit();
  }
  const make = SHAPES[E.TECH];
  const span = Math.min(220, ioi * 1.3); // 速いほど、上げ下げも短く小さくなる
  const size = Math.min(1, 0.45 + ioi / 700);
  await wait(500);
  const from = played.length;
  const t0 = now + 600;
  const count = +(E.COUNT ?? 80);
  for (let i = 0; i < count; i++) {
    const land = t0 + i * ioi;
    const A = (15 + rnd() * 13) * size;
    for (const [h, f] of make(i)) {
      const at = land + gs() * 12;
      strokes.push({
        h,
        f,
        land: at,
        span,
        A: A * (0.9 + 0.2 * rnd()),
        off: E.TECH === 'staccato' ? 300 : 0,
      });
      wanted.push({ h, f, land: at, m: null, hit: false });
    }
  }
  let next = 0;
  await wait(600 + count * ioi + 500, () => {
    while (next < wanted.length && now > wanted[next].land - span - 40) {
      wanted[next].m = lit(wanted[next].h, wanted[next].f);
      next++;
    }
    while (strokes.length && now > strokes[0].land + 400) strokes.shift();
  });
  const late = [];
  let extra = 0;
  for (const p of played.slice(from)) {
    const w = wanted.find(
      (q) => !q.hit && q.m === p.m && p.t > q.land - 70 && p.t < q.land + Math.max(260, ioi * 0.9),
    );
    if (w) {
      w.hit = true;
      late.push(p.t - w.land);
    } else extra++;
  }
  late.sort((x, y) => x - y);
  console.log(
    JSON.stringify({
      hit: +(wanted.filter((q) => q.hit).length / wanted.length).toFixed(3),
      extra: +(extra / wanted.length).toFixed(3),
      late: Math.round(late[late.length >> 1] ?? 0),
    }),
  );
  process.exit();
}
const N = 200;
for (let i = 0; i < N; i++) {
  const h = HANDS === 1 ? 1 : rnd() < 0.5 ? 0 : 1,
    f = 1 + ((rnd() * 4) | 0);
  wob.forEach((w) => {
    w[0] = gs() * 1.5;
    w[1] = gs() * 1.5;
  });
  const reach = E.BLACK ? 45 : 0; // 黒鍵は体から遠い側
  wob.forEach((w) => {
    w[1] += reach;
  });
  const drawn = [];
  // 実機の採点と同じく、案内が出た時に光っていた鍵を正解にする。叩くのは少し後
  let askedKey = null;
  if (REAL) {
    await wait(300);
    askedKey = api.shown(pix(cam(...joints(h)[0]))[0] / 640, f);
    await wait(600 + rnd() * 600);
  }
  await wait(E.FAST ? 60 : 300, () => {
    const q = api.drawn(pix(cam(...joints(h)[0]))[0] / 640, f);
    if (q) drawn.push(q);
  });
  // 浮かせた指は、まっすぐ下ろした所を本当の位置とする
  const kept = lift[h][f];
  lift[h][f] = 0;
  const tip = pix(cam(...joints(h)[4 + 4 * f]));
  lift[h][f] = kept;
  // 使う人が見ている鍵(画面の表示)を正解にする
  const want =
      askedKey ??
      api.shown(pix(cam(...joints(h)[0]))[0] / 640, f) ??
      api.noteAt(...api.map(api.H, ...tip)),
    n = played.length,
    t0 = now;
  if ([61, 63, 66, 68, 70].includes(want)) black++;
  // 画面で指先の真下に見える鍵。光る鍵とは独立に確かめる。映像の外の指先は、アプリが描いた位置で見る
  const middle = (k) => drawn.map((q) => q[k]).sort((a, b) => a - b)[drawn.length >> 1];
  const under =
    tip[1] < 474 || E.HOVER || !drawn.length
      ? api.noteAt(...api.map(api.H, ...tip))
      : api.noteAt(middle(0), Math.min(0.3, middle(1)));
  await tap(h, f);
  const got = played.slice(n);
  if (got.length) underHits += got[0].m === under;
  if (!got.length) miss++;
  else if (got[0].m === want) {
    ok++;
    delay.push(got[0].t - t0 - 220 * +(E.FAST ?? 1));
  } else wrong++;
  extra += Math.max(0, got.length - 1);
}
// 空中: 手を机から浮かせて同じ動きをする(鳴ってはいけない)。25/45/80mm、各40回
const air = [];
for (const z of [25, 45, 80]) {
  const n0 = played.length;
  liftZ = z;
  wob.forEach((w) => {
    w[0] = 0;
    w[1] = 0;
  });
  await wait(500);
  const n1 = played.length;
  for (let i = 0; i < 40; i++) {
    await wait(120);
    await tap(HANDS === 1 ? 1 : i % 2, 1 + ((rnd() * 4) | 0));
  }
  air.push((played.length - n1) / 40);
  liftZ = 0;
  await wait(400);
}
// 手をわざと白鍵1つぶん横へ動かし、0.6秒後に光る鍵が付いてくるか。
// 動かす前からのずれは数えず、動いた鍵の数が正しいかだけを見る
let followed = 0;
let moves = 0;
if (!E.HOVER) {
  const lit = () =>
    [0, 1].slice(0, HANDS).map((h) =>
      [1, 2, 3, 4].map((f) => {
        const [u, w] = api.litAt(pix(cam(...joints(h)[0]))[0] / 640, f) ?? [NaN, 0];
        return w > 0.37 ? NaN : u;
      }),
    );
  let side = 0;
  for (let i = 0; i < 24; i++) {
    const before = lit();
    const next = side === 0 ? (i % 4 < 2 ? 1 : -1) : 0;
    const from = side;
    const t0 = now;
    await wait(200, () => {
      const x = from + (next - from) * Math.min(1, (now - t0) / 200);
      wob.forEach((w) => (w[0] = x * 23.5));
    });
    wob.forEach((w) => (w[0] = next * 23.5));
    side = next;
    await wait(600);
    const after = lit();
    before.forEach((row, h) =>
      row.forEach((u, k) => {
        const d = Math.abs(after[h][k] - u);
        if (!Number.isFinite(d)) return;
        moves++;
        followed += d === 1;
      }),
    );
  }
  wob.forEach((w) => (w[0] = 0));
  await wait(400);
}
// 60秒: 静止と手の移動だけ(鳴ってはいけない)
const n = played.length;
let ph = 0;
await wait(60000, () => {
  ph += 0.05;
  wob[0] = [Math.sin(ph) * 25, Math.cos(ph * 0.7) * 14];
  wob[1] = [Math.sin(ph * 0.8) * 25, Math.sin(ph) * 14];
});
delay.sort((a, b) => a - b);
const at = (x, y) => api.map(api.H, ...pix(cam(x, y, 0)));
const a0 = at(-60, -DIST),
  a1 = at(60, -DIST),
  b0 = at(0, -DIST - 30),
  b1 = at(0, -DIST + 50);
const back = (u, w) => {
  const q = api.map(api.Hi, u, w);
  const sq = [
    [-100, -DIST - 60],
    [100, -DIST - 60],
    [100, -DIST + 60],
    [-100, -DIST + 60],
  ];
  return api.map(
    api.homography(
      sq.map((p) => pix(cam(...p, 0))),
      sq,
    ),
    ...q,
  );
};
const wd = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const mm = {
  表示の鍵幅: +(wd(back(4, 0.2), back(8, 0.2)) / 4).toFixed(1),
  表示の奥行: +(wd(back(6, 0.1), back(6, 0.5)) / 0.4).toFixed(0),
};
const nd = api.desk
  ? Math.acos(
      Math.min(
        1,
        api.desk.n.reduce((q, v, i) => q + v * upc[i], 0),
      ),
    ) / D
  : null;
const yv = api.desk && api.desk.ux;
const tx = cam(Math.cos(YAW), Math.sin(YAW), 0).map((v, i) => v - cam(0, 0, 0)[i]);
console.log(
  JSON.stringify({
    ...mm,
    向き誤差:
      yv &&
      +(
        Math.acos(
          Math.min(
            1,
            yv.reduce((q, v, i) => q + v * tx[i], 0),
          ),
        ) / D
      ).toFixed(1),
    三次元: !!api.desk,
    角度誤差: nd && +nd.toFixed(1),
    高さ誤差mm: api.desk && Math.round(api.desk.d + 7 - HGT),
    画角: +api.fk.toFixed(3),
    鍵幅mm: +(120 / (a1[0] - a0[0])).toFixed(1),
    奥行mm: +(80 / (b1[1] - b0[1])).toFixed(0),
    横流れ鍵: +(b1[0] - b0[0]).toFixed(2),
    鍵数: api.N,
    tol: api.desk && Math.round(api.desk.tol),
  }),
);
if (E.DBG)
  console.log('離した', away, 'しきい', els.sens.value, els.res?.textContent?.slice(0, 200));
console.log(
  JSON.stringify({
    ok: ok / N,
    miss: miss / N,
    wrong: wrong / N,
    推定上向き: api.up && Math.round(Math.asin(api.up[2]) * 57.3),
    extra: extra / N,
    ...(api.errors() ? { エラー: api.errors() } : {}),
    air,
    blackAtRest: black / N,
    ghostPerMin: played.length - n,
    underRate: +(underHits / Math.max(1, N - miss)).toFixed(3),
    follow: +(followed / Math.max(1, moves)).toFixed(3),
    delayMs: Math.round(delay[delay.length >> 1]),
    sens: els.sens.value,
  }),
);
