// 浅い打鍵を、単眼の奥行き推定(Depth Anything V2 Small)で揺れと分けられるかをCGで調べる。
// cg-flow.js と同じ打鍵・同じ雑音で、手の認識の点・オプティカルフローとも比べる。
// 使い方(公開ページで): (await import('./test/cg-depth.js')).run().then((r) => (window.result = r))
import { draw, slide, renderer } from './cg-scene.js';

const HUB = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.5';
const DEPTH = 'onnx-community/depth-anything-v2-small';
const BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const MODEL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';
const W = 640;
const H = 480;
const TIPS = [4, 8, 12, 16, 20];
const ROOTS = [2, 5, 9, 13, 17];
const FRAME_MS = 55;
const WINDOW = 5; // 約0.28秒。この中で一番高かった所からの下がりを見る

// 前のコマの(x, y)のまわりが、次のコマでどれだけ動いたか。画素より細かい値は3点の放物線で出す
function flow(a, b, x, y) {
  const R = 7;
  const SX = 6;
  const SY = 20;
  x = Math.round(Math.min(W - R - SX - 2, Math.max(R + SX + 1, x)));
  y = Math.round(Math.min(H - R - SY - 2, Math.max(R + SY + 1, y)));
  const cost = (dx, dy) => {
    let sum = 0;
    for (let v = -R; v <= R; v++) {
      const p = (y + v) * W + x;
      const q = p + dy * W + dx;
      for (let u = -R; u <= R; u++) sum += (a[p + u] - b[q + u]) ** 2;
    }
    return sum;
  };
  let best = [Infinity, 0, 0];
  for (let dy = -SY; dy <= SY; dy++)
    for (let dx = -SX; dx <= SX; dx++) {
      const c = cost(dx, dy);
      if (c < best[0]) best = [c, dx, dy];
    }
  const [c, dx, dy] = best;
  const up = cost(dx, dy - 1);
  const down = cost(dx, dy + 1);
  const bend = up - 2 * c + down;
  return dy + (bend > 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (up - down)) / bend)) : 0);
}

// 奥行き推定の結果(大きいほど近い)。画面ごとに尺度が変わるので、5〜95%の幅でそろえる
async function loadDepth() {
  const hub = await import(HUB);
  const gpu = !!(await navigator.gpu?.requestAdapter());
  const options = gpu ? { device: 'webgpu', dtype: 'fp16' } : { device: 'wasm', dtype: 'q8' };
  const model = await hub.AutoModelForDepthEstimation.from_pretrained(DEPTH, options);
  const processor = await hub.AutoProcessor.from_pretrained(DEPTH);
  const read = async (image) => {
    const input = await processor(new hub.RawImage(image.data, W, H, 4).rgb());
    const { predicted_depth: out } = await model(input);
    const [h, w] = out.dims.slice(-2);
    const data = Float32Array.from(out.data);
    const sorted = data.filter((_, i) => i % 97 === 0).sort();
    const low = sorted[Math.floor(sorted.length * 0.05)];
    const span = sorted[Math.floor(sorted.length * 0.95)] - low || 1;
    return (x, y) => {
      const u = Math.round(Math.min(w - 3, Math.max(2, (x / W) * w)));
      const v = Math.round(Math.min(h - 3, Math.max(2, (y / H) * h)));
      const near = [];
      for (let b = -2; b <= 2; b++)
        for (let a = -2; a <= 2; a++) near.push(data[(v + b) * w + u + a]);
      return (near.sort((p, q) => p - q)[12] - low) / span;
    };
  };
  return { read, backend: `${options.device} ${options.dtype}` };
}

export async function run({ noise = 5, tremor = 0.3, reps = 2, seed = 1 } = {}) {
  window.progress = '奥行きモデルを読み込み中';
  const depth = await loadDepth();
  let depthMs = 0;
  let depthFrames = 0;
  let state = seed * 7919;
  const random = () => (state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const gauss = () => Math.sqrt(-2 * Math.log(random() + 1e-9)) * Math.cos(6.283 * random());
  const table = Int8Array.from({ length: 65536 }, () => Math.round(gauss() * noise));
  const vision = await import(BASE + '/vision_bundle.mjs');
  const files = await vision.FilesetResolver.forVisionTasks(BASE + '/wasm');
  const landmarker = await vision.HandLandmarker.createFromOptions(files, {
    baseOptions: { modelAssetPath: MODEL, delegate: 'GPU' },
    runningMode: 'VIDEO',
    numHands: 2,
    minHandDetectionConfidence: 0.3,
    minHandPresenceConfidence: 0.3,
    minTrackingConfidence: 0.3,
  });
  const canvas = Object.assign(document.createElement('canvas'), { width: W, height: H });
  const context = canvas.getContext('2d', { willReadFrequently: true });
  let time = 1000;
  let flowMs = 0;
  let flowFrames = 0;
  // アプリ(trackHands)と同じ、ぶれのならし
  const memory = [null, null];
  const smooth = (points, h) => {
    const m = memory[h];
    if (!m) return (memory[h] = { p: points, v: points.map(() => 0) }).p;
    const dt = FRAME_MS / 1000;
    const size = (i, j) =>
      Math.hypot((points[i][0] - m.p[j][0]) / W, (points[i][1] - m.p[j][1]) / H);
    m.p = points.map((point, j) => {
      const q = m.p[j];
      m.v[j] += (size(j, j) / dt - m.v[j]) / (1 + 1 / (6.283 * 6 * dt));
      const a = 1 / (1 + 1 / (6.283 * (2 + 35 * Math.max(0, m.v[j] - 0.06)) * dt));
      return [q[0] + a * (point[0] - q[0]), q[1] + a * (point[1] - q[1])];
    });
    return m.p;
  };
  const shoot = (tap) => {
    const jitter = () => gauss() * tremor;
    draw(
      [0, 1].map((h) => ({
        mm: [0, 1, 2, 3, 4].map(
          (f) => jitter() + (tap?.hand === h && tap.finger === f ? tap.mm : 0),
        ),
      })),
    );
    context.drawImage(renderer.domElement, 0, 0, W, H);
    const image = context.getImageData(0, 0, W, H);
    const gray = new Float32Array(W * H);
    let at = (random() * 65536) | 0;
    for (let i = 0; i < W * H; i++) {
      const n = table[(at = (at + 1) & 65535)];
      const p = i * 4;
      for (let k = 0; k < 3; k++) image.data[p + k] += n;
      gray[i] = 0.3 * image.data[p] + 0.6 * image.data[p + 1] + 0.1 * image.data[p + 2];
    }
    context.putImageData(image, 0, 0);
    time += FRAME_MS;
    const result = landmarker.detectForVideo(canvas, time);
    // 映像の左半分の手を0、右半分の手を1とする。見つからない手は空
    const hands = [null, null];
    for (const lm of result.landmarks)
      hands[lm[0].x < 0.5 ? 0 : 1] = lm.map((p) => [p.x * W, p.y * H]);
    return { image, gray, hands, smoothed: hands.map((p, h) => (p ? smooth(p, h) : null)) };
  };
  // 1回分: 打鍵(なければ静止)の間、調べる指の下がり幅の最大を2つの方法で出す
  let frames = 0;
  let lost = 0;
  // 手を見失ったら、滑らせて見つけ直させる
  const reacquire = (hand) => {
    for (let i = 0; i < 200; i++) {
      slide(45 * Math.sin(i / 30));
      if (shoot(null).hands[hand] && Math.abs(Math.sin(i / 30)) < 0.05) break;
    }
    slide(0);
  };
  const trial = async (tap, watch) => {
    for (const { hand } of watch) if (!shoot(null).hands[hand]) reacquire(hand);
    const series = watch.map(() => ({ lm: [], app: [], flow: [], root: [], desk: [], palm: [] }));
    let last = null;
    for (let i = 0; i < 20; i++) {
      const t = i * FRAME_MS - 220;
      let up = 0;
      if (tap && t >= 0 && t <= 360) up = t < 180 ? t / 180 : t < 280 ? 1 : 1 - (t - 280) / 80;
      const now = shoot(tap && up ? { ...tap, mm: tap.mm * up } : null);
      frames++;
      if (watch.some(({ hand }) => !now.hands[hand])) {
        lost++;
        return null;
      }
      const began = performance.now();
      const at = await depth.read(now.image);
      depthMs += performance.now() - began;
      depthFrames++;
      watch.forEach(({ hand, finger }, k) => {
        const p = now.hands[hand];
        const size = Math.max(
          Math.hypot(p[9][0] - p[0][0], p[9][1] - p[0][1]),
          1.35 * Math.hypot(p[5][0] - p[17][0], p[5][1] - p[17][1]),
        );
        const palm = (p[5][1] + p[9][1] + p[13][1] + p[17][1]) / 4;
        series[k].lm.push((p[TIPS[finger]][1] - palm) / size);
        // アプリと同じく、ならした点で、指先側の関節を重みつきでまとめる
        const s = now.smoothed[hand];
        const base = (s[5][1] + s[9][1] + s[13][1] + s[17][1]) / 4;
        const gains = finger ? [1, 0.67, 0.37] : [1, 0.67];
        const sum = gains.reduce(
          (total, g, j) => total + (g * (s[TIPS[finger] - j][1] - base)) / size,
          0,
        );
        series[k].app.push(sum / gains.reduce((total, g) => total + g * g, 0));
        // 指先の奥行きを、指の付け根・指先の下の机・掌と比べる
        const tip3 = at(...p[TIPS[finger]]);
        series[k].root.push(tip3 - at(...p[ROOTS[finger]]));
        series[k].desk.push(tip3 - at(p[TIPS[finger]][0], p[TIPS[finger]][1] + 22));
        series[k].palm.push(tip3 - at((p[0][0] + p[9][0]) / 2, (p[0][1] + p[9][1]) / 2));
        if (!last) series[k].flow.push(0);
        else {
          const q = last.hands[hand];
          const tip = q[TIPS[finger]];
          const root = q[ROOTS[finger]];
          const started = performance.now();
          const moved =
            flow(last.gray, now.gray, tip[0], tip[1] - 5) -
            flow(last.gray, now.gray, root[0], root[1]);
          flowMs += performance.now() - started;
          flowFrames++;
          series[k].flow.push(series[k].flow.at(-1) + moved / size);
        }
      });
      last = now;
    }
    const drop = (list) =>
      Math.max(...list.map((v, i) => v - Math.min(...list.slice(Math.max(0, i - WINDOW), i + 1))));
    // 奥行きは、近づく向きが指ごとに違うので、0.28秒の中の変化の幅を見る
    const swing = (list) =>
      Math.max(
        ...list.map((v, i) =>
          Math.max(...list.slice(Math.max(0, i - WINDOW), i + 1).map((o) => Math.abs(v - o))),
        ),
      );
    return series.map((s) => ({
      app: drop(s.app),
      flow: drop(s.flow),
      root: swing(s.root),
      desk: swing(s.desk),
      palm: swing(s.palm),
    }));
  };
  // 止まった映像からはCGの手を見つけ始められないので、先に滑らせる
  let seen = 0;
  for (let i = 0; i < 300 && !(seen >= 10 && Math.abs(Math.sin(i / 30)) < 0.05); i++) {
    slide(45 * Math.sin(i / 30));
    seen = shoot(null).hands.length === 2 ? seen + 1 : 0;
  }
  slide(0);
  if (!seen) throw new Error('手が2つ見つからない');
  const taps = [];
  const idle = [];
  for (const mm of [6, 9, 12, 16])
    for (let n = 0; n < reps; n++)
      for (let hand = 0; hand < 2; hand++)
        for (let finger = 0; finger < 5; finger++) {
          const got = await trial({ hand, finger, mm }, [{ hand, finger }]);
          if (got) taps.push({ mm, finger, ...got[0] });
          const still = await trial(null, [{ hand, finger }]);
          if (still) idle.push({ finger, ...still[0] });
          window.progress = `${mm}mm ${taps.length}`;
          localStorage.setItem('cgdepth', JSON.stringify({ taps, idle })); // 途中で切れても残す
        }
  landmarker.close();
  // 静止中の誤りが同じ割合になる基準をそれぞれ決めて、拾える割合を比べる
  const summary = {
    noise,
    tremor,
    lost: lost / frames,
    idle: idle.length,
    backend: depth.backend,
    msPerFrame: depthMs / depthFrames,
  };
  for (const method of ['app', 'flow', 'root', 'desk', 'palm']) {
    const sorted = idle.map((x) => x[method]).sort((a, b) => a - b);
    for (const rate of [0.01, 0.05]) {
      const threshold = sorted[Math.floor((sorted.length - 1) * (1 - rate))];
      summary[`${method} 誤り${rate * 100}%`] = {
        threshold: +threshold.toFixed(3),
        ...Object.fromEntries(
          [6, 9, 12, 16].map((mm) => {
            const g = taps.filter((x) => x.mm === mm);
            const found = g.filter((x) => x[method] > threshold).length;
            return [`${mm}mm`, `${found}/${g.length}`];
          }),
        ),
      };
    }
  }
  return summary;
}
