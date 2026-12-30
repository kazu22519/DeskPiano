// 記録からの原因判定(docs/FTA.md の枝)が正しいかを確かめる。node test/flight.mjs
import assert from 'node:assert/strict';
import { judgeStop } from '../src/flight-log.js';
const ok = (over = {}) => ({
  at: 10,
  stage: '演奏中',
  frames: 36,
  camera: 'live',
  moving: true,
  same: false,
  detect: 47,
  draw: 3,
  gap: 2000,
  hidden: false,
  wasHidden: false,
  ...over,
});
const judge = (beat, events = [], closed = true) =>
  judgeStop({ beats: [ok(), ok(beat)], events, closed })?.slice(0, 2) ?? null;
assert.equal(judge({}), null);
assert.equal(judge({ frames: 0, camera: 'muted' }), 'A1');
assert.equal(judge({ frames: 0, camera: 'ended' }), 'A2');
assert.equal(judge({ frames: 0, moving: false }), 'A3');
assert.equal(judge({ frames: 0 }), 'A4');
assert.equal(judge({ same: true }), 'A5');
assert.equal(judge({ same: true, moving: false, paused: true }), 'A6'); // 版33の実機のログと同じ状態
assert.equal(judge({ frames: 0 }, [{ at: 9, text: 'GPUの作業場所が取り上げられた' }]), 'B1');
assert.equal(judge({ gap: 9000 }), 'C1');
assert.equal(judge({}, [{ at: 9, text: 'エラー x' }]), 'C2');
assert.equal(judge({}, [], false), 'D1');
assert.equal(judge({ hidden: true }, [], false), null);
assert.equal(judge({ gap: 60000, wasHidden: true }), null);
assert.equal(judge({}, [{ at: 9, text: '開始：顔のAIの片づけ' }], false), 'C4');
assert.equal(
  judge({}, [
    { at: 9, text: '開始：顔のAIの片づけ' },
    { at: 9, text: '完了：顔のAIの片づけ 5ms' },
  ]),
  null,
);
assert.equal(judge({ frames: 0, seen: false }), null);
assert.equal(
  judge({ frames: 0, seen: false }, [{ at: 9, text: '完了：手のAIの読み込み 失敗 x' }], false),
  'C2',
);
console.log('記録の判定 17件すべて合格');
