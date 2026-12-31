// 弦の物理モデル(Karplus-Strong)で音を作り、鳴らす・止める・ペダルを受け持つ
const LOWEST_NOTE = 48;
const HIGHEST_NOTE = 72;
const NOTE_SECONDS = 3;
const RELEASE_SECONDS = 0.08;

const noteBuffers = {};
const activeVoices = new Set();
let audioContext = null;
let sustain = false;

function createPluckBuffer(note) {
  const { sampleRate } = audioContext;
  const period = Math.round(sampleRate / (440 * 2 ** ((note - 69) / 12)));
  const buffer = audioContext.createBuffer(1, sampleRate * NOTE_SECONDS, sampleRate);
  const samples = buffer.getChannelData(0);
  for (let i = 0; i < period; i++) samples[i] = (Math.random() * 2 - 1) * 0.5;
  for (let i = 1; i < period; i++) samples[i] = (samples[i] + samples[i - 1]) / 2;
  for (let i = period; i < samples.length; i++) {
    samples[i] = (samples[i - period] + samples[i - period + 1]) * 0.498;
  }
  return buffer;
}

function fadeOut(voice, delay = 0) {
  voice.gainNode.gain.setTargetAtTime(0, voice.context.currentTime + delay, RELEASE_SECONDS);
}

let onStateChange = () => {};
export const watchAudio = (callback) => (onStateChange = callback);
function openContext() {
  const context = new AudioContext({ latencyHint: 'interactive' });
  context.onstatechange = () => context === audioContext && onStateChange(context.state);
  audioContext = context;
}

// 音の出口を作り直す。iPhoneでは、ほかのアプリの音のあと「動作中」のまま無音になることがある
// (WebKit 283419)。ボタンを押した直後に呼ぶ
export function restartAudio() {
  const old = audioContext;
  if (!old) return;
  if (navigator.audioSession) navigator.audioSession.type = 'playback';
  openContext();
  activeVoices.clear();
  audioContext.resume().catch(() => {});
  old.close().catch(() => {});
}
const STATE_NAMES = {
  running: '動作中',
  suspended: '止まっている',
  interrupted: '中断',
  closed: '終了',
};
export const describeAudio = () =>
  audioContext
    ? `${STATE_NAMES[audioContext.state] ?? audioContext.state} ${audioContext.currentTime.toFixed(1)}秒 出口${navigator.audioSession?.type ?? '指定なし'}`
    : '準備前';

// ボタンを押した直後に呼ぶ(ブラウザは利用者の操作なしに音を出せない)
export async function startAudio() {
  // iPhoneの消音スイッチが入っていても鳴らす(対応している版だけ)
  if (navigator.audioSession) navigator.audioSession.type = 'playback';
  openContext();
  await audioContext.resume();
  for (let note = LOWEST_NOTE; note <= HIGHEST_NOTE; note++) {
    noteBuffers[note] = createPluckBuffer(note);
  }
}

// strength: 0(弱い)〜1(強い)
// delay は、何秒後に鳴らすか
export function playNote(note, strength, delay = 0) {
  const source = audioContext.createBufferSource();
  const gainNode = audioContext.createGain();
  source.buffer = noteBuffers[note];
  source.connect(gainNode).connect(audioContext.destination);
  gainNode.gain.value = 0.3 + 0.7 * strength;
  source.start(audioContext.currentTime + delay);

  const voice = { context: audioContext, gainNode, held: true, note, strength, done: false };
  activeVoices.add(voice);
  source.onended = () => {
    activeVoices.delete(voice);
    voice.done = true;
  };
  return voice;
}

export function releaseVoice(voice, delay = 0) {
  if (!voice) return;
  voice.held = false;
  if (!sustain) fadeOut(voice, delay);
}

export function toggleSustain() {
  sustain = !sustain;
  if (sustain) return;
  activeVoices.forEach((voice) => {
    if (!voice.held) fadeOut(voice);
  });
}

export const isSustainOn = () => sustain;

export function resumeAudio() {
  if (audioContext && audioContext.state !== 'running') audioContext.resume().catch(() => {});
}
