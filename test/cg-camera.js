// CGの手をアプリのカメラの代わりにする。アプリを開いて「開始」を押す前に読み込む:
//   await import('./test/cg-camera.js')
// 画面の指示(#msg)を読み、手を滑らせる・指を1本ずつ叩く・出題の指を1回叩く、を自動で行う
import { config, draw, slide, renderer } from './cg-scene.js';
const TILT = config.tilt;

const NAMES = ['親指', '人差し指', '中指', '薬指', '小指'];
const text = () => document.getElementById('msg')?.textContent ?? '';
let tap = null;
let last = '';
let nextTap = 0;
let count = 0;
window.LOG = [];
// 原因調べ用: アプリが受け取った手の認識結果と、CGが実際に叩いた指を残す
window.FRAMES = [];
window.TRUTH = [];
const vision =
  await import('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs');
const detect = vision.HandLandmarker.prototype.detectForVideo;
vision.HandLandmarker.prototype.detectForVideo = function (...args) {
  const result = detect.apply(this, args);
  window.FRAMES.push({
    t: performance.now(),
    message: text(),
    hands: result.landmarks.map((lm) => lm.map((p) => [p.x, p.y])),
  });
  return result;
};
// 画面に出ていないブラウザは映像と描画の呼び出しを間引くので、タイマーで代わりに呼ぶ
let presented = 0;
HTMLVideoElement.prototype.requestVideoFrameCallback = function (callback) {
  return setTimeout(() => {
    const now = performance.now();
    const meta = { mediaTime: now / 1000, presentedFrames: ++presented, captureTime: now };
    callback(now, { ...meta, presentationTime: now, expectedDisplayTime: now });
  }, 50);
};
window.requestAnimationFrame = (callback) => setTimeout(() => callback(performance.now()), 50);
const height = (t) => {
  const e = t - tap.t;
  if (e < 0 || e > 430) return 0;
  return 22 * (e < 250 ? e / 250 : e < 350 ? 1 : 1 - (e - 350) / 80);
};
setInterval(() => {
  const t = performance.now();
  const message = text();
  const key = message.replace(/\d+秒|（[^）]*）/g, '');
  if (key !== last) {
    last = key;
    window.LOG.push([Math.round(t / 1000), message.slice(0, 60)]);
    const ask = message.match(/\d+\/\d+ (右手の|左手の)?(親指|人差し指|中指|薬指|小指)で1回/);
    if (ask) tap = { hand: ask[1] === '左手の' ? 1 : 0, finger: NAMES.indexOf(ask[2]), t: t + 900 };
  }
  if (/指を1本ずつ|もう少し叩いて/.test(message) && t > nextTap) {
    nextTap = t + 900;
    tap = { hand: Math.floor(count / 5) % 2, finger: count % 5, t };
    count++;
  }
  if (tap && tap.t > (window.TRUTH.at(-1)?.t ?? 0))
    window.TRUTH.push({ t: tap.t, hand: tap.hand, finger: tap.finger, message });
  slide(/滑らせ/.test(message) ? 45 * Math.sin(t / 1700) : 0);
  draw(
    [0, 1].map((i) =>
      tap?.hand === i && height(t) ? { finger: tap.finger, mm: height(t) } : null,
    ),
  );
}, 50);

const stream = renderer.domElement.captureStream(20);
navigator.mediaDevices.getUserMedia = async () => stream.clone();
// 傾きセンサーの代わり: 上向き TILT 度
const rad = (TILT * Math.PI) / 180;
const up = [0, -Math.cos(rad), Math.sin(rad)];
setInterval(() => {
  const event = new Event('deviceorientation');
  event.beta = (Math.asin(up[0]) * 180) / Math.PI;
  event.gamma = (Math.atan2(up[1], up[2]) * 180) / Math.PI;
  window.dispatchEvent(event);
}, 50);
Object.defineProperty(screen.orientation, 'angle', { get: () => 90, configurable: true });
