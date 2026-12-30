// 映像が固まる・落ちる原因を実機で確かめる診断。疑わしい条件を1つずつ動かし、止まり方を測る。
// 落ちると何も書けないので、始める前に「試験中」と残し、次に開いた時に「落ちた」と判定して続きから進む
const BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const STORAGE_KEY = 'diag1';
const SECONDS = Number(new URLSearchParams(globalThis.location?.search).get('s')) || 15;
const SAMPLE_MS = 500;
const BLOCK_LIMIT_MS = 2000;
const SILENT_LIMIT_MS = 2000;

const byId = (id) => document.getElementById(id);
const video = byId('camera');
const screen2d = byId('screen').getContext('2d');
const sample = new OffscreenCanvas(16, 12).getContext('2d', { willReadFrequently: true });

let stream = null;
let vision = null;
let files = null;
let events = [];
let isDrawingKeys = false;
const engines = {}; // 動かしているAI。毎コマ hand だけ、ほかは間引いて動かす
const MODELS = {
  hand: ['HandLandmarker', 'hand_landmarker/hand_landmarker', { numHands: 2 }],
  face: ['FaceLandmarker', 'face_landmarker/face_landmarker', {}],
  pose: ['PoseLandmarker', 'pose_landmarker/pose_landmarker_lite', {}],
};

async function load(name, model, delegate) {
  vision ??= await import(`${BASE}/vision_bundle.mjs`);
  files ??= await vision.FilesetResolver.forVisionTasks(`${BASE}/wasm`);
  const [type, path, options] = MODELS[model];
  const surface = document.createElement('canvas');
  surface.addEventListener('webglcontextlost', () => events.push(`GPU喪失(${name})`));
  engines[name] = await vision[type].createFromOptions(files, {
    ...options,
    ...(delegate === 'GPU' && { canvas: surface }),
    baseOptions: {
      modelAssetPath: `https://storage.googleapis.com/mediapipe-models/${path.split('/')[0]}/${path.split('/')[1]}/float16/1/${path.split('/')[1]}.task`,
      delegate,
    },
    runningMode: 'VIDEO',
  });
}
function unload(name) {
  engines[name]?.close();
  delete engines[name];
}
// 版29の立体の鍵盤と同じくらいの量の、半透明の面を描く
function drawManyFaces() {
  for (let i = 0; i < 130; i++) {
    const x = (i % 26) * 24;
    screen2d.beginPath();
    screen2d.moveTo(x, 380);
    screen2d.lineTo(x + 22, 380);
    screen2d.lineTo(x + 26, 460);
    screen2d.lineTo(x - 4, 460);
    screen2d.closePath();
    screen2d.fillStyle = 'rgba(255,255,255,.1)';
    screen2d.fill();
    screen2d.strokeStyle = 'rgba(0,0,0,.5)';
    screen2d.stroke();
  }
}
function speakGuide() {
  if (!globalThis.speechSynthesis) return;
  globalThis.speechSynthesis.cancel();
  const words = new globalThis.SpeechSynthesisUtterance('診断しています');
  words.lang = 'ja-JP';
  globalThis.speechSynthesis.speak(words);
}

// 上から順に試す。during は測定の3秒後に行う操作
const TESTS = [
  { name: 'カメラだけ' },
  {
    name: '映像を隠す（版29までの作り）',
    before: () => video.classList.add('gone'),
    after: () => video.classList.remove('gone'),
  },
  { name: '手のAI', before: () => load('hand', 'hand', 'GPU') },
  {
    name: '手のAI＋映像を隠す',
    before: () => video.classList.add('gone'),
    after: () => video.classList.remove('gone'),
  },
  {
    name: '立体の鍵盤（版29で追加）',
    before: () => (isDrawingKeys = true),
    after: () => (isDrawingKeys = false),
  },
  { name: '案内の声と音', during: speakGuide },
  { name: '手の本数の切り替え', during: () => engines.hand.setOptions({ numHands: 1 }) },
  {
    name: '顔のAI(GPU)を片づける（版28・29の作り）',
    before: () => load('face', 'face', 'GPU'),
    during: () => unload('face'),
  },
  {
    name: '手2つ＋顔＋体（版27の作り）',
    before: async () => {
      await load('face', 'face', 'GPU');
      await load('pose', 'pose', 'GPU');
      await load('hand2', 'hand', 'CPU');
    },
  },
  {
    name: '手のAIを1つ片づける（版27の作り）',
    before: async () => {
      if (!engines.hand2) await load('hand2', 'hand', 'CPU'); // 前の試験で落ちて再開した時
    },
    during: () => unload('hand2'),
  },
];

let results = [];
try {
  results = JSON.parse(localStorage.getItem(STORAGE_KEY)) ?? [];
} catch {}
const save = () => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(results));
  } catch {}
};
for (const r of results) if (r.state === '試験中') r.state = '落ちた';
save();

function show() {
  byId('list').replaceChildren(
    ...results.map((r, i) => {
      const li = document.createElement('li');
      li.textContent = `${i + 1}. ${r.name}：${r.state}${r.detail ? ` ${r.detail}` : ''}`;
      li.className = r.state === '正常' ? 'good' : r.state === '試験中' ? '' : 'bad';
      return li;
    }),
  );
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function openCamera() {
  stream?.getTracks().forEach((track) => track.stop());
  stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
  });
  const [track] = stream.getVideoTracks();
  track.addEventListener('mute', () => events.push('カメラ一時停止'));
  track.addEventListener('ended', () => events.push('カメラ終了'));
  video.srcObject = stream;
  await video.play();
}

let isMeasuring = false;
let stats = null;
let turn = 0;
function onFrame() {
  video.requestVideoFrameCallback(onFrame);
  if (!isMeasuring) return;
  const now = performance.now();
  stats.silent = Math.max(stats.silent, now - stats.lastFrame);
  stats.lastFrame = now;
  stats.frames++;
  turn++;
  try {
    for (const [name, engine] of Object.entries(engines))
      if (name === 'hand' || turn % 6 === 0) engine.detectForVideo(video, performance.now());
    screen2d.drawImage(video, 0, 0, 640, 480);
    if (isDrawingKeys) drawManyFaces();
  } catch (e) {
    events.push(`エラー ${String(e?.message ?? e).slice(0, 50)}`);
  }
}
// 同じ絵が続いていないか。本物のカメラなら、必ずどこかの画素が変わる
function samplePicture() {
  sample.drawImage(video, 0, 0, 16, 12);
  const picture = sample.getImageData(0, 0, 16, 12).data.join();
  stats.samples++;
  if (picture === stats.picture) stats.same++;
  stats.picture = picture;
}

async function measure(test) {
  events = [];
  const now = performance.now();
  stats = { frames: 0, silent: 0, lastFrame: now, block: 0, samples: 0, same: 0, picture: '' };
  let lastTick = now;
  const ticker = setInterval(() => {
    const t = performance.now();
    stats.block = Math.max(stats.block, t - lastTick);
    lastTick = t;
  }, 100);
  const sampler = setInterval(samplePicture, SAMPLE_MS);
  isMeasuring = true;
  await wait(Math.min(3000, SECONDS * 300));
  if (test.during) await test.during();
  await wait(SECONDS * 1000 - (performance.now() - now));
  isMeasuring = false;
  clearInterval(ticker);
  clearInterval(sampler);
  stats.silent = Math.max(stats.silent, performance.now() - stats.lastFrame);
  const rate = stats.frames / ((performance.now() - now) / 1000);
  const found = [
    stats.block > BLOCK_LIMIT_MS && '計算の詰まり',
    stats.silent > SILENT_LIMIT_MS && '映像が来ない',
    stats.same > stats.samples * 0.2 && '同じ絵が続く',
    ...new Set(events),
  ].filter(Boolean);
  return {
    state: found.length ? '異常' : '正常',
    detail:
      `${found.join('・')} 毎秒${rate.toFixed(0)}枚 最長の間${(stats.silent / 1000).toFixed(1)}秒 ` +
      `詰まり${(stats.block / 1000).toFixed(1)}秒 同じ絵${stats.same}/${stats.samples}`,
  };
}

async function run() {
  byId('diag-start').disabled = true;
  let audio = null;
  // 途中で画面が消えると、カメラが止まって正しく測れない
  await navigator.wakeLock?.request('screen').catch(() => {});
  try {
    if (navigator.audioSession) navigator.audioSession.type = 'playback';
    audio = new AudioContext();
    await audio.resume();
  } catch {}
  await openCamera();
  video.requestVideoFrameCallback(onFrame);
  const skipTo = results.length;
  document.addEventListener('visibilitychange', () => events.push('画面が隠れた'));
  // 途中から再開した時は、手のAIが要る試験の前に載せ直す
  if (skipTo > 2) await load('hand', 'hand', 'GPU');
  for (let i = skipTo; i < TESTS.length; i++) {
    const test = TESTS[i];
    const entry = { name: test.name, state: '試験中' };
    results.push(entry);
    save();
    show();
    byId('state').textContent = `${i + 1}/${TESTS.length} ${test.name} を試しています`;
    try {
      await test.before?.();
      Object.assign(entry, await measure(test));
    } catch (e) {
      Object.assign(entry, { state: '失敗', detail: String(e?.message ?? e).slice(0, 80) });
    }
    test.after?.();
    save();
    show();
    // 止まったままだと次の試験に響くので、カメラを開き直す
    if (entry.state !== '正常') await openCamera().catch(() => {});
  }
  stream.getTracks().forEach((track) => track.stop());
  audio?.close?.();
  byId('state').textContent = '診断が終わりました。この画面のスクリーンショットを送ってください';
}

byId('diag-start').onclick = () =>
  run().catch((e) => (byId('state').textContent = `始められませんでした：${e.message}`));
byId('diag-copy').onclick = () =>
  navigator.clipboard.writeText(byId('list').innerText).then(
    () => (byId('diag-copy').textContent = 'コピーしました'),
    () => (byId('diag-copy').textContent = 'コピーできません'),
  );
byId('diag-reset').onclick = () => {
  results = [];
  save();
  globalThis.location.reload();
};
if (results.length && results.length < TESTS.length) {
  byId('diag-start').textContent = '続きから';
  byId('state').textContent = '前回は途中で止まりました。「続きから」を押してください';
} else if (results.length)
  byId('state').textContent = '診断は終わっています。この画面のスクリーンショットを送ってください';
show();
