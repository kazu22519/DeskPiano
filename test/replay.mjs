// CGの手をMediaPipeに通した記録(test/cg-record.js)をアプリに流し込んで採点する。
// 使い方: node test/replay.mjs 記録.json [記録.json ...]
// 画面の指示に合わせて記録の切れ端を選ぶので、アプリの進み方が変わっても試せる。
// PATCH='[["元の文","新しい文"]]' で、ソースを一時的に書き換えて比べられる。CONF=1 で内訳を出す
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { bundleScript } from '../tools/bundle.mjs';

const FINGERS = ['親指', '人差し指', '中指', '薬指', '小指'];

async function replay(path) {
  const raw = readFileSync(path);
  const data = JSON.parse(path.endsWith('.gz') ? gunzipSync(raw) : raw);
  let now = 1000;
  let frameCallback = null;
  let tilt = null;
  let current = [];
  let seed = 12345;
  const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const originalRandom = Math.random;
  Math.random = random;
  const elements = {};
  const context = new Proxy(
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
  const element = (id) =>
    (elements[id] ??= {
      id,
      style: {},
      value: id === 'sens' ? '1.2' : '20',
      classList: { toggle() {}, contains: () => true },
      getContext: () => context,
      remove() {},
      width: 0,
      height: 0,
      play() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 480 }),
      videoWidth: 640,
      videoHeight: 480,
      requestVideoFrameCallback: (f) => (frameCallback = f),
      setPointerCapture() {},
    });
  const toResult = () => {
    const landmarks = current.map((h) =>
      Array.from({ length: 21 }, (_, j) => ({ x: h[j * 5], y: h[j * 5 + 1], z: 0 })),
    );
    const worldLandmarks = current.map((h) =>
      Array.from({ length: 21 }, (_, j) => ({
        x: h[j * 5 + 2],
        y: h[j * 5 + 3],
        z: h[j * 5 + 4],
      })),
    );
    return { landmarks, worldLandmarks, handedness: current.map(() => [{ categoryName: 'x' }]) };
  };
  const vision = {
    FilesetResolver: { forVisionTasks: async () => ({}) },
    HandLandmarker: { createFromOptions: async () => ({ detectForVideo: toResult }) },
    FaceLandmarker: {
      createFromOptions: async () => ({ detectForVideo: () => ({ faceLandmarks: [] }) }),
    },
  };
  const stubs = {
    document: { getElementById: element, body: { classList: { toggle() {} } } },
    performance: { now: () => now },
    matchMedia: () => ({ matches: false }),
    window: {
      addEventListener: (name, f) => name === 'deviceorientation' && (tilt = f),
    },
    screen: { orientation: { angle: 90 } },
    localStorage: { getItem: () => null, setItem() {} },
    navigator: { mediaDevices: { getUserMedia: async () => ({}) } },
    OffscreenCanvas: class {
      constructor(w, h) {
        Object.assign(this, { width: w, height: h });
      }
      getContext() {
        return context;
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
  let source = "'use strict';\n" + bundleScript();
  for (const [from, to] of JSON.parse(process.env.PATCH ?? '[]')) {
    if (!source.includes(from)) throw new Error(`PATCHの元の文がない: ${from}`);
    source = source.replaceAll(from, to);
  }
  source = source
    .replace(/await import\(base[^)]*\)/, '_vision')
    .replaceAll(
      'exam?.log.push({',
      '__hit(trackedHands.find((h) => h.id === hand), f); exam?.log.push({',
    );
  const hits = [];
  // どの指が、どの段階で止まったか(打鍵の切れ端ごとに集める)
  let traces = [];
  const trace = (hand, f, stage, reason, value) =>
    hand && traces.push({ hand: hand.lm[0].x < 0.5 ? 0 : 1, f, stage, reason, value });
  const hit = (hand, f, how) =>
    hand && hits.push({ t: now, hand: hand.lm[0].x < 0.5 ? 0 : 1, f, how });
  // 鳴らす直前の条件を、指ごと・コマごとに残す
  const gate = 's.cand ??= { t, peak: 0, pos: [], z: [], drop: 0 };';
  if (!source.includes(gate)) throw new Error('PROBEの場所がない');
  source = source.replace(
    'const above = S.fingers.map(',
    '__probe(hand, t, S.fingers.map((s, f) => s.cand && { pos: s.cand.pos.length, age: Math.round(t - s.cand.t), speed: +speed[f].toFixed(2), peak: +s.cand.peak.toFixed(2), voice: !!s.voice }), drop.map((d) => +d.toFixed(3)), S.fingers.map((s) => !!s.voice), S.fingers.map((s) => Math.round(s.height ?? 0)), [0, 1, 2, 3, 4].map((f) => +(needOf(f) * (f ? 1 : 1.4)).toFixed(3)), contactPlane ? Math.round(contactTolerance()) : null); const above = S.fingers.map(',
  );
  source = source.replace(
    "function traceStrike(hand, f, stage, reason, value = null, unit = '') {",
    '$& __trace(trackedHands.find((h) => h.id === hand), f, stage, reason, value);',
  );
  let probes = [];
  const probe = (hand, t, cands, drop, voices, heights, needs, tolerance) => {
    const h = trackedHandOf(hand);
    if (h !== null)
      probes.push({ t: Math.round(t), hand: h, cands, drop, voices, heights, needs, tolerance });
  };
  source = source.replace(
    'let trackedHands = [];',
    'let trackedHands = []; __bind(() => trackedHands);',
  );
  let tracked = () => [];
  const bind = (f) => (tracked = f);
  const trackedHandOf = (id) => {
    const h = tracked().find((x) => x.id === id);
    return h ? (h.lm[0].x < 0.5 ? 0 : 1) : null;
  };
  const Async = Object.getPrototypeOf(async () => {}).constructor;
  await new Async(
    ...Object.keys(stubs),
    '_vision',
    '__hit',
    '__trace',
    '__probe',
    '__bind',
    source,
  )(...Object.values(stubs), vision, hit, trace, probe, bind);
  await elements.go.onclick();

  // 傾き: 上向き config.tilt 度のセンサー値(記録の条件)
  const rad = ((data.config.tilt ?? 6) * Math.PI) / 180;
  const beta = (Math.asin(-Math.cos(rad)) * 180) / Math.PI;
  const gamma = (Math.atan2(0, Math.sin(rad)) * 180) / Math.PI;
  const message = () => elements.msg?.textContent ?? '';
  // 続きでない切れ端へ移る時は、10コマかけてなめらかにつなぐ(急に位置が飛ぶと、打鍵に見える)
  const FADE = 10;
  const order = (frame) => [...frame].sort((a, b) => a[0] - b[0]);
  const continues = new Map();
  const all = [data.slide, data.still, data.taps.flatMap((c) => c.frames)];
  for (const list of all) list.forEach((frame, i) => continues.set(frame, list[i + 1]));
  let last = null;
  let seam = null;
  let fade = FADE;
  const step = async (frame) => {
    if (last && continues.get(last) !== frame) {
      seam = current;
      fade = 0;
    }
    last = frame;
    current = order(frame);
    if (fade < FADE && seam.length === current.length) {
      const w = ++fade / FADE;
      current = current.map((h, i) => h.map((v, j) => seam[i][j] * (1 - w) + v * w));
    }
    now += data.frameMs * (0.9 + 0.2 * random());
    tilt?.({ beta, gamma });
    const f = frameCallback;
    frameCallback = null;
    await f(now, { captureTime: now - 20 });
  };
  const counters = {};
  const next = (name) =>
    data[name][(counters[name] = (counters[name] ?? -1) + 1) % data[name].length];
  const clipOf = (hand, finger) => {
    const all = data.taps.filter((c) => c.hand === hand && c.finger === finger);
    return all[Math.floor(random() * all.length)];
  };

  // 合わせ
  let queue = [];
  let isFlipped = false;
  let calibrationClip = 0;
  const started = now;
  while (!/弾けます|準備できました/.test(message())) {
    if (now - started > 200000) throw new Error(`合わせが終わらない: ${message()}`);
    const text = message();
    if (!isFlipped && /滑らせ/.test(text)) {
      isFlipped = true;
      elements.flip.onclick();
    }
    if (/指を1本ずつ|もう少し叩いて/.test(text)) {
      if (!queue.length) queue = [...data.taps[calibrationClip++ % 20].frames];
      await step(queue.shift());
    } else await step(next(/滑らせ/.test(text) ? 'slide' : 'still'));
  }
  const calibrationSeconds = Math.round((now - started) / 1000);

  // 打鍵の試験: 合わせに使っていない切れ端を順に流す
  for (let i = 0; i < 60; i++) await step(next('still'));
  const result = { right: 0, miss: 0, wrongFinger: 0, otherHand: 0, extra: 0, taps: 0 };
  const byFinger = FINGERS.map(() => [0, 0]);
  let state = (data.config.seed ?? 1) * 7919;
  const draw = () => (state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  // cg-record.js が使った隣の指のつられの強さを、同じ乱数で作り直す
  const script = data.taps.map(() => ({
    mm: 12 + 16 * draw(),
    speed: 0.8 + 0.6 * draw(),
    couple: draw() * 1.2,
  }));
  for (const [index, clip] of data.taps.entries()) {
    if (index < 20) continue;
    traces = [];
    probes = [];
    const from = hits.length;
    const start = now;
    for (const frame of clip.frames) await step(frame);
    const heard = hits.slice(from);
    const good = heard.find((h) => h.hand === clip.hand && h.f === clip.finger);
    result.taps++;
    byFinger[clip.finger][1]++;
    if (good) {
      result.right++;
      byFinger[clip.finger][0]++;
    } else if (!heard.length) result.miss++;
    else if (heard.some((h) => h.hand === clip.hand)) result.wrongFinger++;
    else result.otherHand++;
    result.extra += heard.length - (heard.length ? 1 : 0);
    if (process.env.HEIGHT) {
      const mine = probes.filter((x) => x.hand === clip.hand);
      console.log(
        'H ' +
          JSON.stringify({
            f: clip.finger,
            hand: clip.hand,
            good: !!good,
            script: script[index],
            rows: mine.map((x) => [
              x.t - Math.round(start),
              x.heights[clip.finger],
              x.drop[clip.finger],
              x.needs[clip.finger],
              x.cands[clip.finger]?.pos ?? null,
              x.tolerance,
            ]),
          }),
      );
    }
    if (process.env.PROBE && !good) {
      const rows = probes.filter((x) => x.hand === clip.hand);
      console.log(
        'P ' +
          JSON.stringify({
            f: clip.finger,
            mm: clip.mm,
            rows: rows.map((x) => ({
              d: x.drop[clip.finger],
              v: x.voices[clip.finger],
              c: x.cands[clip.finger],
            })),
          }),
      );
    }
    if (process.env.WHY) {
      const mine = traces.filter((x) => x.hand === clip.hand && x.f === clip.finger);
      const deepest = mine.sort((a, b) => b.stage - a.stage)[0];
      console.log(
        'WHY ' +
          JSON.stringify({
            ...script[index],
            checkMm: clip.mm,
            hand: clip.hand,
            f: clip.finger,
            heard: heard.map((h) => ({
              other: h.hand !== clip.hand,
              f: h.f,
              t: Math.round(h.t - start),
            })),
            why: good ? null : deepest ? `${deepest.stage}:${deepest.reason}` : '記録なし',
          }),
      );
    }
    if (process.env.DUMP) {
      const list = heard.map(
        (h) =>
          `${h.hand === clip.hand ? '' : '反対'}${h.f}${h === good ? '*' : ''}@${Math.round(h.t - start)}${h.how ?? ''}`,
      );
      console.log(`手${clip.hand}指${clip.finger} ${clip.mm}mm: ${list.join(' ')}`);
    }
  }
  const quietFrom = hits.length;
  const quietStart = now;
  for (let i = 0; i < 1090; i++) await step(next('still'));
  result.ghostPerMin = ((hits.length - quietFrom) * 60000) / (now - quietStart);

  // アプリの採点(実機と同じ数え方)
  elements.exm.onclick();
  queue = [];
  let asked = '';
  const examStart = now;
  while (!elements.mark?.textContent && now - examStart < 200000) {
    const ask = message().match(/(\d+)\/\d+ (右手の|左手の)?(親指|人差し指|中指|薬指|小指)で1回/);
    if (ask && ask[1] !== asked) {
      asked = ask[1];
      const still = Array.from({ length: 16 }, () => next('still'));
      const clip = clipOf(ask[2] === '左手の' ? 1 : 0, FINGERS.indexOf(ask[3]));
      queue = [...still, ...clip.frames];
    }
    await step(queue.length ? queue.shift() : next('still'));
  }
  Math.random = originalRandom;
  const mark = elements.mark?.textContent ?? '';
  result.exam = +(mark.match(/^(\d+)点/)?.[1] ?? NaN);
  result.score =
    (100 * result.right) / (result.taps + result.extra + hits.slice(quietFrom).length / 5);
  if (process.env.CONF)
    console.log(path, calibrationSeconds + '秒', byFinger.join(' | '), '\n', mark);
  return result;
}

const results = [];
for (const path of process.argv.slice(2)) results.push([path, await replay(path)]);
const percent = (n, r) => Math.round((100 * n) / r.taps);
for (const [path, r] of results)
  console.log(
    `${path.split('/').pop()} 採点${r.exam}点 打鍵試験: 正解${percent(r.right, r)}% 鳴らない${percent(r.miss, r)}% 違う指${percent(r.wrongFinger, r)}% 反対の手${percent(r.otherHand, r)}% 余分${percent(r.extra, r)}% 静止中${r.ghostPerMin.toFixed(1)}回/分`,
  );
const mean = (key) => results.reduce((sum, [, r]) => sum + r[key], 0) / results.length;
console.log(`平均 採点${mean('exam').toFixed(1)}点 打鍵試験${mean('score').toFixed(1)}点`);
process.exit(0);
