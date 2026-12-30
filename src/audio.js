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
  voice.gainNode.gain.setTargetAtTime(0, audioContext.currentTime + delay, RELEASE_SECONDS);
}

// ボタンを押した直後に呼ぶ(ブラウザは利用者の操作なしに音を出せない)
export async function startAudio() {
  // iPhoneの消音スイッチが入っていても鳴らす(対応している版だけ)
  if (navigator.audioSession) navigator.audioSession.type = 'playback';
  audioContext = new AudioContext({ latencyHint: 'interactive' });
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

  const voice = { gainNode, held: true, note, strength, done: false };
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
