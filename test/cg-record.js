// CGの手の映像をMediaPipeに通した認識結果を、切れ端(静止・滑らせる・1本の指の打鍵)ごとに記録する。
// test/replay.mjs がNodeでアプリに流し込む。時刻は仮想(毎秒18枚)なので、PCの速さに左右されない。
// 使い方(公開ページで): const m = await import('./test/cg-record.js'); await m.record();
import { draw, slide, renderer } from './cg-scene.js';

const BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const MODEL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';
const FRAME_MS = 55;
// 打った指につられて動く指の割合(実測値の半分ほど)。親指から小指
const COUPLED = [
  [0, 0.15, 0.1, 0.05, 0.05],
  [0.15, 0, 0.2, 0.06, 0.03],
  [0.1, 0.2, 0, 0.3, 0.08],
  [0.05, 0.1, 0.3, 0, 0.3],
  [0.05, 0.05, 0.15, 0.4, 0],
];

// 180msで上げ、100ms止め、80msで下ろす
const stroke = (ms, mm) => {
  if (ms < 0 || ms > 360) return 0;
  return mm * (ms < 180 ? ms / 180 : ms < 280 ? 1 : 1 - (ms - 280) / 80);
};

export async function record({ confidence = 0.3, reps = 9, seed = 1 } = {}) {
  let state = seed * 7919;
  const random = () => (state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const vision = await import(BASE + '/vision_bundle.mjs');
  const files = await vision.FilesetResolver.forVisionTasks(BASE + '/wasm');
  const landmarker = await vision.HandLandmarker.createFromOptions(files, {
    baseOptions: { modelAssetPath: MODEL, delegate: 'GPU' },
    runningMode: 'VIDEO',
    numHands: 2,
    minHandDetectionConfidence: confidence,
    minHandPresenceConfidence: confidence,
    minTrackingConfidence: confidence,
  });
  let time = 1000;
  const round = (v, k) => Math.round(v * k) / k;
  const shoot = () => {
    time += FRAME_MS;
    const result = landmarker.detectForVideo(renderer.domElement, time);
    return result.landmarks.map((lm, i) =>
      lm.flatMap((p, j) => {
        const w = result.worldLandmarks[i][j];
        return [round(p.x, 1e4), round(p.y, 1e4), ...[w.x, w.y, w.z].map((v) => round(v, 1e4))];
      }),
    );
  };
  const span = async (ms, pose) => {
    const frames = [];
    for (let t = 0; t < ms; t += FRAME_MS) {
      pose(t);
      frames.push(shoot());
      if (frames.length % 40 === 0) await new Promise((r) => setTimeout(r));
    }
    return frames;
  };
  const rest = () => (slide(0), draw());
  await span(1000, rest); // 認識が落ち着くまでの分は捨てる
  const data = { frameMs: FRAME_MS, config: { ...window.CG, confidence, seed } };
  data.still = await span(20000, rest);
  data.slide = await span(21000, (t) => (slide(45 * Math.sin(t / 1700)), draw()));
  data.taps = [];
  slide(0);
  for (let n = 0; n < reps; n++)
    for (let hand = 0; hand < 2; hand++)
      for (let finger = 0; finger < 5; finger++) {
        // 深さ・速さ・隣の指のつられを毎回変える
        const mm = 12 + 16 * random();
        const speed = 0.8 + 0.6 * random();
        const couple = random() * 1.2;
        const frames = await span(1150, (t) => {
          const up = stroke((t - 250) * speed, mm);
          const lifts = COUPLED[finger].map((c, f) => (f === finger ? up : up * c * couple));
          draw([0, 1].map((h) => (h === hand && up ? { mm: lifts } : null)));
        });
        data.taps.push({ hand, finger, mm: Math.round(mm), frames });
      }
  landmarker.close();
  return data;
}

// 大きいので圧縮して文字にする
export async function pack(data) {
  const stream = new Blob([JSON.stringify(data)])
    .stream()
    .pipeThrough(new CompressionStream('gzip'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let text = '';
  for (let i = 0; i < bytes.length; i += 32768)
    text += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(text);
}
