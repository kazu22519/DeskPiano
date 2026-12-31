// 採点: 出題の直後(0.25秒以内)の音しか鳴らなかった問題を、1回だけ数えて次へ進むこと。node test/exam.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
const start = source.indexOf('function stepExam(');
const body = source.slice(start, source.indexOf('\n}\n', start) + 2);
const exam = { phase: 'ask', hands: 1, i: 0, t: 0, log: [], sides: {}, by: {} };
Object.assign(exam, {
  list: [
    [0, 1],
    [0, 2],
  ],
  miss: 0,
  extra: 0,
  otherFinger: 0,
});
Object.assign(exam, { wrongKey: 0, right: 0, kind: [0, 0, 0] });
const hand = { id: 1, lm: Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5 })) };
const stepExam = new Function(
  'exam',
  `const handsRightToLeft = () => [];
  const rememberExamSides = () => [${JSON.stringify(hand)}];
  const TIP_JOINTS = [4, 8, 12, 16, 20];
  const FINGER_NAMES = ['親指', '人差し指', '中指', '薬指', '小指'];
  const noteUnderFinger = () => 60;
  const fingerKeyPosition = () => [0, 0];
  const TOO_EARLY_MS = 250, ANSWER_CLOSE_MS = 700, ANSWER_WAIT_MS = 6000;
  ${body}
  return stepExam;`,
)(exam);

stepExam([], 1000);
exam.log.push({ t: 1100, side: 0, f: 1, m: 60, u: 0, depth: 0.2 });
for (let t = 1150; t <= 7500; t += 50) {
  try {
    stepExam([], t);
  } catch {} // アプリも例外を握って次のコマへ進む
}
assert.deepEqual([exam.miss, exam.extra, exam.i], [1, 1, 1], '鳴らない・余分・問題番号');
console.log('採点の数え方: OK');
