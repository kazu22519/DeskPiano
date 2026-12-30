// 画面に重ねるデバッグ表示。映像ではなくタイマーで動かすので、映像が固まっても更新が続く。
// 時計まで止まったら、プログラム自体が固まっていると分かる
const REFRESH_MS = 250;
const SHOWN_EVENTS = 9;

// lines(): 今の状態を1行ずつの文章で返す関数
export function createDebugPanel({ flight, lines }) {
  const panel = document.getElementById('debug-panel');
  const text = document.getElementById('debug-text');
  let timer = null;
  function refresh() {
    text.textContent = [
      `時計 ${new Date().toLocaleTimeString('ja-JP')}（止まったらプログラムの停止）`,
      ...lines(),
      '― 出来事 ―',
      ...flight.recentEvents(SHOWN_EVENTS),
    ].join('\n');
  }
  function setVisible(isVisible) {
    panel.hidden = !isVisible;
    clearInterval(timer);
    timer = isVisible ? setInterval(refresh, REFRESH_MS) : null;
    timer?.unref?.();
    if (isVisible) refresh();
    try {
      localStorage.setItem('debug', isVisible ? '1' : '0');
    } catch {}
  }
  async function copyAll(button) {
    const whole = [...lines(), flight.exportAll()].join('\n');
    try {
      await navigator.clipboard.writeText(whole);
      button.textContent = 'コピーしました';
    } catch {
      // コピーを断られたら、長押しで選べるように全部を出す
      clearInterval(timer);
      text.textContent = whole;
      button.textContent = '長押しで選んでください';
    }
    setTimeout(() => (button.textContent = 'ログをコピー'), 4000);
  }
  document.getElementById('debug-copy').onclick = (e) => copyAll(e.target);
  document.getElementById('debug-close').onclick = () => setVisible(false);
  let isWanted = false;
  try {
    isWanted = localStorage.getItem('debug') === '1';
  } catch {}
  if (isWanted) setVisible(true);
  return { toggle: () => setVisible(panel.hidden) };
}
