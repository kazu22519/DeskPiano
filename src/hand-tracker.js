import { median } from './geometry.js';

// 初回はwasmとモデルの通信(十数MB)を含む。画面側に切り替えても同じ通信が要るので長めに待つ
const WORKER_START_LIMIT_MS = 30000;
// 読み込み直後や設定変更後の1枚目は、GPUの準備で普段より大幅に遅い
const COLD_RESULT_LIMIT_MS = 8000;
const WARM_RESULT_LIMIT_MS = 2000;
const WATCH_INTERVAL_MS = 250;
const RACE_FRAMES = 24;

const errorText = (e) => String(e?.message ?? e);

// 認識をWorkerで動かす。応答がなくなったら onFail を1回だけ呼び、自分は片づく
function createWorkerBackend({
  video,
  moduleBase,
  modelUrl,
  options,
  getDelegate,
  getHandCount,
  onDetect,
  onFail,
}) {
  // GitHub Pages のサブフォルダでも正しい場所を指すよう、このファイルからの相対で決める
  const worker = new Worker(new URL('./hand-worker.js', import.meta.url));
  const loads = new Map();
  let isClosed = false;
  let isReady = false;
  let isGrabbing = false;
  let detecting = null; // Workerが処理中のコマ { captureTime, delegate }
  let waiting = null; // 次に渡すコマ { captureTime, frame }。常に最新の1枚だけ
  let sentCount = 0;
  let coldCount = 0; // この番号までのコマは、準備が済む前に渡したもの
  let isCold = true;
  let sentDelegate = null;
  let silentMs = 0;
  let checkedAt = performance.now();
  let watchTimer = setTimeout(watch, WATCH_INTERVAL_MS);

  function close(reason = 'Workerを終了しました') {
    if (isClosed) return;
    isClosed = true;
    clearTimeout(watchTimer);
    worker.terminate();
    waiting?.frame.close();
    waiting = null;
    for (const { reject } of loads.values()) reject(new Error(reason));
    loads.clear();
  }

  function fail(reason) {
    if (isClosed) return;
    close(reason);
    // 最初の読み込み中の失敗は load() の失敗として伝わる
    if (isReady) onFail(reason);
  }

  // 画面が隠れた間や画面側が詰まった間は、Workerが悪くなくても返事を受け取れない。
  // 単純な締め切りにすると誤って切り替わるので、見張れていた時間だけを足す
  function watch() {
    const now = performance.now();
    const elapsed = Math.min(now - checkedAt, WATCH_INTERVAL_MS * 2);
    checkedAt = now;
    const isBusy = loads.size > 0 || detecting || isGrabbing;
    silentMs = isBusy && !document.hidden ? silentMs + elapsed : 0;
    const limit = !isReady
      ? WORKER_START_LIMIT_MS
      : isCold || loads.size
        ? COLD_RESULT_LIMIT_MS
        : WARM_RESULT_LIMIT_MS;
    if (silentMs > limit) fail(`Workerが${Math.round(limit / 1000)}秒応答しない`);
    else watchTimer = setTimeout(watch, WATCH_INTERVAL_MS);
  }

  function markCold() {
    isCold = true;
    coldCount = sentCount;
  }

  function send({ captureTime, frame }) {
    const delegate = getDelegate();
    if (delegate !== sentDelegate) markCold();
    sentDelegate = delegate;
    detecting = { captureTime, delegate };
    sentCount++;
    silentMs = 0;
    worker.postMessage({ type: 'detect', delegate, frame }, [frame]);
  }

  worker.onmessage = ({ data }) => {
    if (isClosed) return;
    silentMs = 0;
    if (data.type === 'failed') fail(data.reason);
    else if (data.type === 'loaded' || data.type === 'loadFailed') {
      const load = loads.get(data.delegate);
      loads.delete(data.delegate);
      if (data.type === 'loaded') {
        isReady = true;
        load?.resolve();
      } else load?.reject(new Error(data.reason));
    } else {
      const done = detecting;
      detecting = null;
      if (sentCount > coldCount) isCold = false;
      // 判定と描画の間もWorkerを休ませないよう、結果を配る前に次を渡す
      if (waiting) {
        const next = waiting;
        waiting = null;
        send(next);
      }
      onDetect(data.result, done.captureTime, data.detectMs, done.delegate);
    }
  };
  worker.onerror = (e) => {
    e.preventDefault?.();
    fail(e.message || 'Workerを読み込めない');
  };
  worker.onmessageerror = () => fail('Workerの返事を読めない');

  return {
    mode: 'worker',
    close,
    load(delegate) {
      return new Promise((resolve, reject) => {
        if (isClosed) {
          reject(new Error('Workerは終了済み'));
          return;
        }
        loads.set(delegate, { resolve, reject });
        const numHands = getHandCount();
        worker.postMessage({ type: 'load', delegate, moduleBase, modelUrl, options, numHands });
      });
    },
    unload: (delegate) => worker.postMessage({ type: 'unload', delegate }),
    setNumHands(count) {
      worker.postMessage({ type: 'setNumHands', count });
      markCold();
    },
    submit(captureTime) {
      if (isClosed || isGrabbing || video.readyState < 2) return false;
      const hasRoom = detecting === null;
      isGrabbing = true;
      createImageBitmap(video)
        .then((frame) => {
          isGrabbing = false;
          if (isClosed) frame.close();
          else if (detecting) {
            waiting?.frame.close();
            waiting = { captureTime, frame };
          } else send({ captureTime, frame });
        })
        .catch((e) => fail(`映像をWorkerに渡せない: ${errorText(e)}`));
      return hasRoom;
    },
  };
}

// 認識を画面と同じ流れで動かす。submit() の中で結果まで出る
function createMainBackend({
  createLandmarker,
  video,
  getDelegate,
  getHandCount,
  onDetect,
  track,
}) {
  const landmarkers = new Map();
  let isClosed = false;
  const applyHandCount = (landmarker, numHands) =>
    Promise.resolve(
      track(`手の本数を${numHands}に変更`, () => landmarker.setOptions?.({ numHands })),
    ).catch(() => {});
  return {
    mode: 'main',
    close() {
      isClosed = true;
      for (const landmarker of landmarkers.values()) landmarker.close?.();
      landmarkers.clear();
    },
    async load(delegate) {
      const createdHandCount = getHandCount();
      const landmarker = await track(`手のAI(${delegate})の読み込み`, () =>
        createLandmarker(delegate, createdHandCount),
      );
      if (isClosed) {
        landmarker.close?.();
        return;
      }
      // 読み込みの間に本数が変わっていたら合わせる
      if (createdHandCount !== getHandCount()) applyHandCount(landmarker, getHandCount());
      landmarkers.set(delegate, landmarker);
    },
    unload(delegate) {
      track(`手のAI(${delegate})の片づけ`, () => landmarkers.get(delegate)?.close?.());
      landmarkers.delete(delegate);
    },
    setNumHands(count) {
      for (const landmarker of landmarkers.values()) applyHandCount(landmarker, count);
    },
    submit(captureTime) {
      const delegate = getDelegate();
      const startedAt = performance.now();
      const result = landmarkers.get(delegate).detectForVideo(video, startedAt);
      onDetect(result, captureTime, performance.now() - startedAt, delegate);
      return true;
    },
  };
}

// 手の認識の窓口。Workerで動かし、使えなければ画面と同じ流れに切り替える。
// 認識できる状態になってから解決する。どちらの動かし方でも準備できなければ失敗する。
// - createLandmarker(delegate, numHands): HandLandmarkerを作る関数。画面側で動かす時だけ呼ぶ
// - options: HandLandmarkerの設定(numHands、しきい値)。Worker側だけで使う
// - isWorkerAllowed: false なら最初から画面側で動かす。実機での比較用
// - track(name, action): 固まるおそれのある操作を記録しながら実行する関数
// - isRaceWanted: false なら速さ比べをしない。比べる間は手のAIを2つ載せるので、メモリの少ない機種では切る
export async function createHandTracker({
  createLandmarker,
  video,
  moduleBase,
  modelUrl,
  options = {},
  isWorkerAllowed = true,
  isRaceWanted = true,
  track = (name, action) => action(),
}) {
  let backend = null;
  let delegate = 'GPU';
  let handCount = options.numHands ?? 2;
  let race = null;
  let timings = null;
  let fallbackReason = '';
  let problem = '';
  let isClosed = false;

  const tracker = {
    onResult: () => {},
    // 手を大きく動かしている間だけ true にする。GPUとCPUの測定を始めてよいかどうか
    isRaceAllowed: false,
    get mode() {
      return backend?.mode ?? 'main';
    },
    get delegate() {
      return delegate;
    },
    // 測り終えたら { GPU, CPU }(ms)。それまでは null
    get timings() {
      return timings;
    },
    // 画面側に切り替えた理由。Workerで動いていれば空
    get fallbackReason() {
      return fallbackReason;
    },
    // 途中の切り替えにも失敗し、認識が止まった時の理由。正常なら空
    get problem() {
      return problem;
    },
    submit: (captureTime) => backend?.submit(captureTime) ?? false,
    setNumHands(count) {
      if (count === handCount) return;
      handCount = count;
      backend?.setNumHands(count);
    },
    close() {
      isClosed = true;
      backend?.close();
      backend = null;
      race = null;
    },
  };

  function deliver(result, captureTime, detectMs, usedDelegate) {
    stepRace(detectMs, usedDelegate, result.landmarks.length);
    tracker.onResult(result, captureTime, detectMs);
  }

  const shared = {
    track,
    video,
    getDelegate: () => delegate,
    getHandCount: () => handCount,
    onDetect: deliver,
  };

  // 手が見えている間にGPUとCPUを順に測り、速いほうを残す(機種とブラウザで逆転するため)
  function stepRace(detectMs, usedDelegate, seenHands) {
    if (!race || !seenHands || usedDelegate !== delegate) return;
    if (delegate === 'GPU' && !tracker.isRaceAllowed) return;
    if (!race.isLoaded) {
      loadRival(race);
      return;
    }
    // 切り替え直後の探し直しは数えない
    if (race.skip > 0) {
      race.skip--;
      return;
    }
    race.times[delegate].push(detectMs);
    if (race.times[delegate].length < RACE_FRAMES) return;
    if (delegate === 'GPU') {
      delegate = 'CPU';
      race.skip = 5;
      return;
    }
    timings = { GPU: median(race.times.GPU), CPU: median(race.times.CPU) };
    race = null;
    // 差が1割未満なら、画面側の計算を邪魔しないGPUを残す
    if (timings.CPU >= timings.GPU * 0.9) delegate = 'GPU';
    backend.unload(delegate === 'GPU' ? 'CPU' : 'GPU');
  }

  function loadRival(current) {
    if (current.isLoading) return;
    current.isLoading = true;
    backend.load('CPU').then(
      () => (current.isLoaded = true),
      () => {
        if (race === current) race = null;
      },
    );
  }

  async function start(next, firstDelegate) {
    try {
      await next.load(firstDelegate);
      delegate = firstDelegate;
    } catch (e) {
      try {
        if (firstDelegate === 'CPU') throw e;
        await next.load('CPU');
        delegate = 'CPU';
      } catch {
        next.close();
        throw e; // 後の失敗は前の失敗の結果であることが多いので、最初の理由を残す
      }
    }
    if (isClosed) {
      next.close();
      return;
    }
    race =
      isRaceWanted && delegate === 'GPU'
        ? { skip: 3, times: { GPU: [], CPU: [] }, isLoaded: false }
        : null;
    backend = next;
  }

  const startMain = (firstDelegate) =>
    start(createMainBackend({ ...shared, createLandmarker }), firstDelegate);

  function leaveWorker(reason) {
    fallbackReason = reason;
    backend = null;
    race = null;
    timings = null; // Workerで測った時間は、画面側では当てにならない
    startMain(delegate).catch((e) => (problem = `手の認識が止まりました: ${errorText(e)}`));
  }

  if (isWorkerAllowed)
    try {
      await start(
        createWorkerBackend({
          ...shared,
          moduleBase,
          modelUrl,
          options,
          onFail: leaveWorker,
        }),
        'GPU',
      );
    } catch (e) {
      fallbackReason = errorText(e);
    }
  if (!backend) await startMain('GPU');
  return tracker;
}
