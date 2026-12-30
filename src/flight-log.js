// 止まった・落ちた原因を後から見分けるための記録。2秒ごとの状態と出来事を端末に残す。
// 落ちた瞬間には何も書けないので、常に先に書いておき、次に開いた時に読む
const KEEP_BEATS = 30;
const KEEP_EVENTS = 80;
const BEAT_MS = 2000;
const LATE_MS = 3000; // 記録の間がこれだけ余計に空いたら、計算が詰まっていたとみなす
const STORAGE_KEY = 'flight';

// 記録から、どの枝(docs/FTA.md)で止まったかを判定する。分からなければ「不明」と返す
export function judgeStop(log) {
  if (!log?.beats?.length) return null;
  const last = log.beats.at(-1);
  const failed = log.events.find((e) => e.text.includes(' 失敗 '));
  if (failed && last.seen === false)
    return `C2 始められなかった：${failed.text.replace('完了：', '')}`;
  const paused = log.beats.find((b) => b.paused && !b.hidden && b.seen !== false);
  const stopped = log.beats.find((b) => b.frames === 0 && !b.hidden && b.seen !== false);
  const frozen = log.beats.find((b) => b.same && b.frames > 0);
  const late = log.beats.find((b) => b.gap > BEAT_MS + LATE_MS && !b.wasHidden && b.seen !== false);
  const at = (b) => `${b.stage}・開始から${b.at}秒`;
  const other = log.events.some((e) => e.text === '別の机ピアノのタブあり')
    ? '。別のタブも開いていた'
    : '';
  // AIの片づけなどは、始める前に「開始」、終わったら「完了」と書く。「開始」で切れていれば、その途中で止まった
  const started = log.events.findLast((e) => e.text.startsWith('開始：'));
  const isPending =
    started &&
    !log.events.some(
      (e) => e.at >= started.at && e.text.startsWith(started.text.replace('開始', '完了')),
    );
  if (isPending && !log.closed && !last.hidden)
    return `C4 「${started.text.slice(3)}」の途中で止まった(${started.at}秒)`;
  const lost = log.events.find((e) => e.text.startsWith('GPU'));
  if (paused) return `A6 映像の再生が止められた(${at(paused)})${other}`;
  if (stopped) {
    if (lost && lost.at <= stopped.at) return `B1 GPUの停止(${at(stopped)})`;
    if (stopped.camera === 'ended') return `A2 カメラが終了された(${at(stopped)})${other}`;
    if (stopped.camera === 'muted') return `A1 カメラが一時停止された(${at(stopped)})${other}`;
    if (stopped.moving) return `A4 映像は来ているが、知らせが届かない(${at(stopped)})`;
    return `A3 カメラは動作中だが、映像が来ない(${at(stopped)})${other}`;
  }
  if (lost) return `B1 GPUの停止(${lost.at}秒)`;
  if (frozen) return `A5 同じ絵が届き続けた(${at(frozen)})${other}`;
  if (late) return `C1 計算の詰まり ${Math.round(late.gap / 1000)}秒(${at(late)})`;
  const error = log.events.find((e) => e.text.startsWith('エラー'));
  if (!log.closed && !last.hidden)
    return `D1 ページごと強制終了(${at(last)}、処理${last.detect}ms 描画${last.draw}ms)`;
  return error ? `C2 ${error.text}(${error.at}秒)` : null;
}

// read(): 今の状態 { stage, frames(累計), camera, time(映像の時刻), detect, draw, picture(絵の要約) } を返す関数
export function createFlightLog(version) {
  const storage = globalThis.localStorage;
  let previous = null;
  try {
    previous = JSON.parse(storage.getItem(STORAGE_KEY));
  } catch {}
  const startedAt = performance.now();
  const log = { version, date: new Date().toLocaleString('ja-JP'), beats: [], events: [] };
  const seconds = () => Math.round((performance.now() - startedAt) / 1000);
  let before = null;
  let isRunning = false;
  let wasHidden = false;

  function save() {
    if (!isRunning) return;
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(log));
    } catch {}
  }
  function note(text) {
    if (log.events.at(-1)?.text === text) return;
    log.events.push({ at: seconds(), text });
    if (log.events.length > KEEP_EVENTS) log.events.splice(5, 1); // 最初の数件は残す
    save();
  }
  // isStopped: 映像が止まったと分かった瞬間に呼ぶ時。動かし直す前の状態を残す
  function beat(read, isStopped = false) {
    const now = performance.now();
    const state = read();
    const { hidden } = document;
    if (before)
      log.beats.push({
        at: seconds(),
        stage: state.stage,
        seen: before.state.frames > 0, // 最初の映像が来た後か(読み込み中の0枚は異常ではない)
        frames: isStopped ? 0 : state.frames - before.state.frames,
        camera: state.camera,
        moving: state.time !== before.state.time,
        paused: !!state.paused,
        same: state.picture !== null && state.picture === before.state.picture,
        detect: state.detect,
        draw: state.draw,
        gap: Math.round(now - before.now),
        hidden: !!hidden,
        wasHidden,
      });
    if (log.beats.length > KEEP_BEATS) {
      // 異常のあったコマは消さない
      const old = log.beats.findIndex((b) => b.frames > 0 && !b.same && b.gap < BEAT_MS + LATE_MS);
      log.beats.splice(Math.max(0, old), 1);
    }
    before = { now, state };
    wasHidden = !!hidden;
    save();
  }
  function watchOtherTabs() {
    if (!globalThis.BroadcastChannel) return;
    const channel = new globalThis.BroadcastChannel('desk-piano');
    channel.unref?.();
    channel.onmessage = ({ data }) => {
      if (data === 'いる？') channel.postMessage('いる');
      note('別の机ピアノのタブあり');
    };
    channel.postMessage('いる？');
  }
  const line = (e) => `${e.at}秒 ${e.text}`;
  const beatLine = (b) =>
    `${b.at}秒 ${b.stage} ${b.frames}枚 ${b.camera}${b.paused ? ' 再生停止' : ''}${b.moving ? '' : ' 時刻停止'}${b.same ? ' 同じ絵' : ''} 認識${b.detect} 描画${b.draw} 間${(b.gap / 1000).toFixed(1)}秒${b.hidden ? ' 隠' : ''}`;
  const writeOut = (target, name) =>
    target
      ? [
          `■${name}の記録 ${target.version} ${target.date}`,
          `判定：${judgeStop(target === log ? { ...log, closed: true } : target) ?? '異常なし'}`, // 今動いている記録は「強制終了」にしない
          '状態(2秒ごと)',
          ...target.beats.map(beatLine),
          '出来事',
          ...target.events.map(line),
        ].join('\n')
      : `■${name}の記録なし`;
  let readState = null;
  return {
    previous,
    previousVerdict: judgeStop(previous),
    note,
    recentEvents: (count) => log.events.slice(-count).map(line),
    exportAll: () => [writeOut(log, '今回'), writeOut(previous, '前回')].join('\n\n'),
    // 固まるおそれのある操作の前後を記録する。途中で止まれば「開始」だけが残る
    track(name, action) {
      const from = performance.now();
      note(`開始：${name}`);
      const done = () => note(`完了：${name} ${Math.round(performance.now() - from)}ms`);
      const result = action();
      if (typeof result?.then !== 'function') {
        done();
        return result;
      }
      return result.then(
        (value) => {
          done();
          return value;
        },
        (e) => {
          note(`完了：${name} 失敗 ${String(e?.message ?? e).slice(0, 60)}`);
          throw e;
        },
      );
    },
    markStopped: () => readState && beat(readState, true),
    start(read) {
      readState = read;
      isRunning = true;
      note('開始ボタンを押した');
      window.addEventListener?.('error', (e) => note(`エラー ${String(e.message).slice(0, 80)}`));
      window.addEventListener?.('unhandledrejection', (e) =>
        note(`エラー ${String(e.reason?.message ?? e.reason).slice(0, 80)}`),
      );
      watchOtherTabs();
      document.addEventListener?.('visibilitychange', () => {
        wasHidden = true;
        note(document.hidden ? '画面が隠れた' : '画面に戻った');
      });
      window.addEventListener?.('pagehide', () => {
        log.closed = true;
        save();
      });
      window.addEventListener?.('pageshow', () => (log.closed = false));
      beat(read);
      setInterval(() => beat(read), BEAT_MS).unref?.();
    },
    // 画面に出す文章。前回の記録があればそれを、なければ今回の記録を返す
    describe() {
      const target = previous ?? log;
      const lines = target.beats.slice(-8).map(beatLine);
      const events = target.events.slice(-8).map(line);
      return [
        `${previous ? '前回' : '今回'}の記録 ${target.version} ${target.date}`,
        `判定：${judgeStop(target === log ? { ...log, closed: true } : target) ?? '異常なし'}`,
        ...lines,
        ...events,
      ].join('\n');
    },
  };
}
