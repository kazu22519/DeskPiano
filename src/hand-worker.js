// 手の認識をWeb Workerで動かす側。src/hand-tracker.js から classic worker として起動する。
// MediaPipeはwasmの読み込みに importScripts を使い、module worker ではそれが失敗する。
// そのためこのファイルには import / export 文を書かず、mjs は動的 import() で読む

const landmarkers = new Map();
let visionModule = null;
let currentHandCount = 2;

async function loadLandmarker({ delegate, moduleBase, modelUrl, options, numHands }) {
  currentHandCount = numHands;
  visionModule ??= import(`${moduleBase}/vision_bundle.mjs`);
  const vision = await visionModule;
  const files = await vision.FilesetResolver.forVisionTasks(`${moduleBase}/wasm`);
  const landmarker = await vision.HandLandmarker.createFromOptions(files, {
    ...options,
    numHands,
    baseOptions: { modelAssetPath: modelUrl, delegate },
    runningMode: 'VIDEO',
    // Workerには document がないので、MediaPipeが <canvas> を作ろうとしないよう先に渡す
    canvas: new OffscreenCanvas(1, 1),
  });
  // 読み込みの間に本数が変わっていたら合わせる
  if (numHands !== currentHandCount) await landmarker.setOptions({ numHands: currentHandCount });
  landmarkers.set(delegate, landmarker);
}

function detect({ delegate, frame }) {
  try {
    // 撮影時刻は画面側の時計なので渡さない。認識に渡す時刻は単調に増えればよい
    const startedAt = performance.now();
    const result = landmarkers.get(delegate).detectForVideo(frame, startedAt);
    globalThis.postMessage({
      type: 'result',
      detectMs: performance.now() - startedAt,
      result: {
        landmarks: result.landmarks,
        worldLandmarks: result.worldLandmarks,
        handedness: result.handedness,
      },
    });
  } finally {
    frame.close();
  }
}

const handlers = {
  load(message) {
    loadLandmarker(message).then(
      () => globalThis.postMessage({ type: 'loaded', delegate: message.delegate }),
      (e) =>
        globalThis.postMessage({
          type: 'loadFailed',
          delegate: message.delegate,
          reason: String(e?.message ?? e),
        }),
    );
  },
  detect,
  setNumHands({ count }) {
    currentHandCount = count;
    for (const landmarker of landmarkers.values())
      landmarker.setOptions({ numHands: count })?.catch?.(() => {});
  },
  unload({ delegate }) {
    landmarkers.get(delegate)?.close();
    landmarkers.delete(delegate);
  },
};

globalThis.onmessage = ({ data }) => {
  try {
    handlers[data.type](data);
  } catch (e) {
    globalThis.postMessage({ type: 'failed', reason: String(e?.message ?? e) });
  }
};
