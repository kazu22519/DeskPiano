// CGの手をアプリのカメラの代わりにする。アプリを開いて「開始」を押す前に読み込む:
//   await import('./test/cg-camera.js')
// 画面の指示(#msg)を読み、手を滑らせる・指を1本ずつ叩く・出題の指を1回叩く、を自動で行う
import * as T from 'https://cdn.jsdelivr.net/npm/three@0.160.0/+esm';
import { GLTFLoader } from 'https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/loaders/GLTFLoader.js/+esm';
const HANDS =
  'https://cdn.jsdelivr.net/npm/@webxr-input-profiles/assets@1.0.20/dist/profiles/generic-hand/';
const person = { size: 1, color: 0xd99a78 };
const TILT = 6;
const V = (a) => new T.Vector3(a[0] / 1000, a[1] / 1000, -a[2] / 1000);

const renderer = new T.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setSize(640, 480, false);
renderer.shadowMap.enabled = true;
const scene = new T.Scene();
scene.background = new T.Color(0xa9a6a0);
scene.add(new T.HemisphereLight(0xffffff, 0x665544, 1.6));
const sun = new T.DirectionalLight(0xfff2e0, 1.8);
sun.position.set(0.3, 1, 0.4);
sun.castShadow = true;
sun.shadow.camera.left = sun.shadow.camera.bottom = -0.6;
sun.shadow.camera.right = sun.shadow.camera.top = 0.6;
scene.add(sun);
const material = (color, roughness = 0.8) => new T.MeshStandardMaterial({ color, roughness });
const skin = material(person.color, 0.65);
const shirt = material(0x3d5580, 0.9);
const desk = new T.Mesh(new T.BoxGeometry(0.72, 0.028, 0.6), material(0xd8d2c4, 0.9));
desk.position.set(0, -0.014, 0.07);
desk.receiveShadow = true;
scene.add(desk);
const limb = (a, b, r1, r2, mat) => {
  const d = V(b).sub(V(a));
  const mesh = new T.Mesh(new T.CylinderGeometry(r2 / 1000, r1 / 1000, d.length(), 24), mat);
  mesh.position.copy(V(a)).addScaledVector(d, 0.5);
  mesh.quaternion.setFromUnitVectors(new T.Vector3(0, 1, 0), d.normalize());
  mesh.castShadow = true;
  scene.add(mesh);
  return mesh;
};
limb([0, 0, 370], [0, 260, 350], 150, 170, shirt).scale.z = 0.55;
const head = new T.Mesh(new T.SphereGeometry(0.1, 32, 24), skin);
head.position.copy(V([0, 420, 330]));
head.scale.y = 1.2;
scene.add(head);

// 親指から小指の関節の位置(mm)
const SHAPE = [
  [
    [-30, 22, 70],
    [-52, 18, 45],
    [-66, 12, 22],
    [-76, 8, 2],
  ],
  [
    [-28, 30, 5],
    [-32, 32, -32],
    [-34, 22, -55],
    [-35, 8, -70],
  ],
  [
    [-5, 32, 0],
    [-5, 35, -42],
    [-5, 24, -68],
    [-5, 8, -84],
  ],
  [
    [17, 30, 5],
    [20, 32, -33],
    [22, 22, -57],
    [23, 8, -72],
  ],
  [
    [36, 26, 15],
    [42, 26, -12],
    [46, 18, -32],
    [48, 8, -48],
  ],
];
const WRIST = [0, 28, 95];
const FINGERS = ['thumb', 'index', 'middle', 'ring', 'pinky'];
const jointNames = (f) =>
  f === 'thumb'
    ? ['thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip']
    : ['metacarpal', 'phalanx-proximal', 'phalanx-intermediate', 'phalanx-distal', 'tip'].map(
        (s) => `${f}-finger-${s}`,
      );
const basis = (dir, normal) => {
  const x = dir.clone().normalize();
  const z = x.clone().cross(normal).normalize();
  const y = z.clone().cross(x);
  return new T.Quaternion().setFromRotationMatrix(new T.Matrix4().makeBasis(x, y, z));
};

// 映像の左側に弾く人の右手。side は指の並びの向き
async function loadHand(file, x, side) {
  const gltf = await new GLTFLoader().loadAsync(HANDS + file);
  scene.add(gltf.scene);
  const bones = {};
  gltf.scene.traverse((o) => {
    bones[o.name] = o;
    if (o.isMesh) Object.assign(o, { material: skin, castShadow: true, frustumCulled: false });
  });
  const rest = {};
  for (const name in bones)
    rest[name] = { p: bones[name].position.clone(), q: bones[name].quaternion.clone() };
  const arm = [
    limb([x, 28, 95], [x * 2.4, 45, 270], 26, 40, skin),
    limb([x * 2.4, 45, 270], [x * 2.1, 235, 350], 40, 55, shirt),
  ];
  return { x, home: x, arm, side, bones, rest };
}

// 関節の向きを目標に合わせる。骨の長さはモデルのまま。lift は上げる指と高さ
function pose({ x, side, bones, rest }, lift) {
  const P = (p) => V([x + p[0] * side, p[1], p[2]]);
  const wrist = P(WRIST);
  const from = (name) => rest[name].p.clone().sub(rest.wrist.p).multiplyScalar(person.size);
  const restNormal = from('index-finger-phalanx-proximal').cross(
    from('pinky-finger-phalanx-proximal'),
  );
  const to = (p) => P(p).sub(wrist);
  for (const name in bones)
    if (rest[name] && /wrist|finger|thumb/.test(name)) bones[name].scale.setScalar(person.size);
  const normal = to(SHAPE[1][0]).cross(to(SHAPE[4][0]));
  const turn = basis(to(SHAPE[2][0]), normal.normalize()).multiply(
    basis(from('middle-finger-phalanx-proximal'), restNormal.normalize()).invert(),
  );
  bones.wrist.position.copy(wrist);
  bones.wrist.quaternion.copy(turn).multiply(rest.wrist.q);
  FINGERS.forEach((finger, f) => {
    const names = jointNames(finger);
    const up = lift?.finger === f ? lift.mm : 0;
    const points = SHAPE[f].map((p, k) =>
      P([p[0], p[1] + up * [0, 0.35, 0.75, 1][k], p[2]])
        .sub(wrist)
        .multiplyScalar(person.size)
        .add(wrist),
    );
    const targets = f === 0 ? points.slice(1) : points;
    const at = from(names[0]).applyQuaternion(turn).add(wrist);
    names.forEach((name, k) => {
      bones[name].position.copy(at);
      if (k === names.length - 1) {
        bones[name].quaternion.copy(bones[names[k - 1]].quaternion);
        return;
      }
      const bone = rest[names[k + 1]].p.clone().sub(rest[name].p).multiplyScalar(person.size);
      const now = bone.clone().applyQuaternion(turn).normalize();
      const rotation = new T.Quaternion()
        .setFromUnitVectors(now, targets[k].clone().sub(at).normalize())
        .multiply(turn);
      bones[name].quaternion.copy(rotation).multiply(rest[name].q);
      at.add(bone.applyQuaternion(rotation));
    });
  });
}

const hands = await Promise.all([loadHand('right.glb', -95, -1), loadHand('left.glb', 95, 1)]);

// アプリが想定する画角に合わせる(焦点距離461画素)
const camera = new T.PerspectiveCamera((2 * Math.atan(240 / 461) * 180) / Math.PI, 4 / 3, 0.02, 10);
camera.position.copy(V([0, 50, -400]));
camera.lookAt(V([0, 50 + Math.tan((TILT * Math.PI) / 180) * 500, 100]));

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
  const isSliding = /滑らせ/.test(message);
  hands.forEach((h, i) => {
    const dx = isSliding ? 45 * Math.sin(t / 1700) : 0;
    h.arm.forEach((a) => (a.position.x += (h.home + dx - h.x) / 1000));
    h.x = h.home + dx;
    const mine = tap?.hand === i ? height(t) : 0;
    pose(h, mine ? { finger: tap.finger, mm: mine } : null);
  });
  renderer.render(scene, camera);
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
