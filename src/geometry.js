// 座標変換と平面の計算。画面や音の状態には触れない

// 画素 ⇔ 机面の射影変換
export function homography(src, dst) {
  const A = [];
  src.forEach(([x, y], i) => {
    const [u, w] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u], [0, 0, 0, x, y, 1, -w * x, -w * y, w]);
  });
  for (let i = 0; i < 8; i++) {
    let p = i;
    for (let r = i + 1; r < 8; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    [A[i], A[p]] = [A[p], A[i]];
    if (Math.abs(A[i][i]) < 1e-9) return null;
    for (let r = 0; r < 8; r++)
      if (r !== i) {
        const f = A[r][i] / A[i][i];
        for (let k = i; k < 9; k++) A[r][k] -= f * A[i][k];
      }
  }
  return [...A.map((r, i) => r[8] / r[i]), 1];
}

export const applyHomography = (M, x, y) => {
  const d = M[6] * x + M[7] * y + M[8];
  return [(M[0] * x + M[1] * y + M[2]) / d, (M[3] * x + M[4] * y + M[5]) / d];
};

// 押下判定: 指先が手全体より深く「下りて止まる」のを、直近0.25秒の軌跡で見る
export const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];

export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const unit = (a) => {
  const l = Math.hypot(...a);
  return a.map((x) => x / l);
};

export const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

export function deskAxes(n, d) {
  const flatten = (v) => unit(v.map((x, i) => x - n[i] * dot(v, n)));
  const ux = flatten([-1, 0, 0]);
  const uy = flatten([0, 0, -1]);
  return { n, d, ux, uy: unit(uy.map((x, i) => x - ux[i] * dot(uy, ux))) }; // ux: 弾く人の右へ、uy: スマホ側(奥)へ
}

// センサーが使えない時: 机の上を滑らせた指先に平面を当てはめる
export function fitDeskNormal(P, prior = null) {
  if (P.length < 60) return null;
  const Q = P.filter((_, i) => i % Math.ceil(P.length / 500) === 0);
  let best = null;
  for (let a = -45; a <= 65; a += 1) {
    if (prior !== null && Math.abs(-a - prior) > 10) continue;
    const n = [0, -Math.cos(a / 57.3), -Math.sin(a / 57.3)];
    const h = Q.map((p) => -dot(n, p)).sort((x, y) => x - y);
    const d = h[h.length >> 1];
    const e =
      median(h.map((x) => Math.abs(x - d))) + (prior === null ? 0 : Math.abs(-a - prior) * 0.35);
    if (d > 18 && h[(h.length * 0.05) | 0] > 6 && (!best || e < best.e)) best = { n, e };
  }
  return best?.n ?? null;
}
