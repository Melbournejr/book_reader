/**
 * Cylinder-curl geometry — mô hình trang giấy cuộn trụ vật lý thật:
 * - Bảo toàn độ dài cung (arc-length peeling): góc giấy bám đúng tay/quỹ đạo.
 * - Vùng uốn chia thành 16 lát mịn (≤ 11.25°/lát), mỗi lát là phép quay
 *   cứng 3D trực giao (det = +1, không shear/biến dạng).
 * - Phân mặt trực tiếp trong không gian phối cảnh 3D (camera ray dot product
 *   `N · (Eye - Center)`): mỗi lát ở mọi thời điểm chỉ hiển thị ĐÚNG 1 mặt
 *   (`visibleFace: "front" | "back"`), và mặt sau tích hợp sẵn phép lật
 *   `[-T, u, -N]` vào `renderBackMatrix3d` — loại bỏ hoàn toàn sự phụ thuộc
 *   vào `backface-visibility: hidden` của trình duyệt (vốn bị `overflow:hidden`
 *   hoặc `clip-path` ép phẳng gây lỗi chữ soi gương sau 90°).
 * - Chồng mép subpixel (`0.5px`) trong cùng mặt phẳng tiếp tuyến giúp triệt
 *   tiêu khe hở khử răng cưa giữa các lát mà không dịch chuyển dù 0.001px nội dung.
 * - Chiếu sáng hình trụ vật lý (`shadeLight`) theo góc quấn θ + bóng đổ lồi
 *   (convex hull) không tự cắt.
 */

import type { Pt } from "./curl";

const clamp = (v: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, v));

/** smoothstep(a, b, x): 0 trước a, 1 sau b, cong mượt ở giữa. */
export function smoothstep(a: number, b: number, x: number): number {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Sutherland–Hodgman: cắt đa giác theo một nửa mặt phẳng. */
function clipHalfPlane(
  poly: Pt[],
  mx: number,
  my: number,
  nx: number,
  ny: number,
  keepPositive: boolean,
): Pt[] {
  const s = (p: Pt) =>
    (keepPositive ? 1 : -1) * ((p.x - mx) * nx + (p.y - my) * ny);
  const out: Pt[] = [];
  for (let i = 0; i < poly.length; i++) {
    const cur = poly[i]!;
    const prev = poly[(i + poly.length - 1) % poly.length]!;
    const sc = s(cur);
    const sp = s(prev);
    const curIn = sc >= -1e-9;
    const prevIn = sp >= -1e-9;
    if (curIn !== prevIn) {
      const t = sp / (sp - sc);
      out.push({
        x: prev.x + (cur.x - prev.x) * t,
        y: prev.y + (cur.y - prev.y) * t,
      });
    }
    if (curIn) out.push(cur);
  }
  return out;
}

/** Bao lồi 2D (Andrew's monotone chain) cho tập điểm nhỏ (≤ 12 điểm) để
 *  đa giác bóng đổ luôn kín, lồi, không bao giờ tự cắt hình nơ. */
function convexHull2D(pts: Pt[]): Pt[] {
  if (pts.length <= 2) return pts.slice();
  const sorted = pts
    .slice()
    .sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y));
  const cross = (o: Pt, a: Pt, b: Pt) =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: Pt[] = [];
  for (const p of sorted) {
    while (
      lower.length >= 2 &&
      cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 1e-6
    ) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: Pt[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i]!;
    while (
      upper.length >= 2 &&
      cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 1e-6
    ) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

export interface CurlStrip {
  /** Khoảng cung s của dải (độ dài cung từ đường tiếp tuyến). */
  s0: number;
  s1: number;
  /** Góc quấn ở giữa dải (radian): 0 = phẳng, π = lật hẳn. */
  theta: number;
  /** Nhãn vùng vật chất ("front" | "back" | "both"). */
  faces: "front" | "back" | "both";
  /** Mặt thực sự hướng về phía người đọc trong không gian phối cảnh 3D:
   *  luôn chỉ 1 mặt duy nhất ("front" hoặc "back"), không bao giờ hiện ngược. */
  visibleFace: "front" | "back";
  /** Kích thước hình học chuẩn của dải (px): rộng = b - a, cao = stripH. */
  w: number;
  h: number;
  /** Chiều rộng render thực tế trên DOM (đã cộng chồng mép subpixel ~0.5px). */
  renderW: number;
  /** Ma trận 3D chuẩn (CSS matrix3d) cho mặt trước không đệm. */
  matrix3d: string;
  /** Ma trận 3D dạng số (16 số, column-major) — để test áp dụng. */
  matrix: number[];
  /** Ma trận 3D render thực tế cho mặt trước (đã bù chồng mép subpixel). */
  renderFrontMatrix3d: string;
  /** Ma trận 3D render thực tế cho mặt sau (`[-T, u, -N]`, đã tích hợp sẵn
   *  phép lật 180° quanh tâm lát nên không cần `rotateY(180deg)` hay
   *  `backface-visibility: hidden`). */
  renderBackMatrix3d: string;
  /** Đa giác clip trong hệ tọa độ cục bộ của dải (px). */
  clip: Pt[];
  /** Ma trận 2D chuẩn đặt bản sao trang mặt trước. */
  contentMatrix: string;
  /** Ma trận 2D dạng số [a, b, c, d, e, f] — để test áp dụng. */
  content: number[];
  /** Ma trận 2D chuẩn cho mặt sau (khi đi kèm phép lật ngang tâm lát). */
  contentBackMatrix: string;
  /** Ma trận 2D mặt sau dạng số [a, b, c, d, e, f]. */
  contentBack: number[];
  /** Ma trận 2D render thực tế cho mặt trước & mặt sau (khớp `renderW`). */
  renderContentMatrix: string;
  renderContentBackMatrix: string;
  /** Cường độ chiếu sáng hình trụ của lát: > 0 là ánh sáng phản quang trên
   *  sống cuộn, < 0 là bóng râm hõm/gầm giấy, = 0 khi phẳng. */
  shadeLight: number;
  /** Tâm dải trong hệ tọa độ spread (để test + bóng đổ). */
  center: Pt;
  /** Độ cao z của tâm dải (px) — để test + bóng đổ. */
  z: number;
}

export interface CurlGeometry {
  strips: CurlStrip[];
  /** Bán kính trụ hiện tại (px). */
  radius: number;
  /** Điểm F trên đường tiếp tuyến (tọa độ spread). */
  tangent: Pt;
  /** Hướng đơn vị dọc đường tiếp tuyến (u). */
  tangentDir: Pt;
  /** Hướng kéo (pull, từ grab tới point) và hướng ngược (out). */
  pull: Pt;
  out: Pt;
  /** Tiến độ lật 0..1 (δ / δ_max). */
  progress: number;
  /** 0..1: độ mạnh của uốn để shading (0 ở 2 đầu, 1 giữa chừng). */
  depth: number;
  /** Đa giác bóng đổ lồi, không tự cắt (tọa độ spread). */
  shadowPoly: Pt[];
  /** Độ lệch của bóng đổ (px, tọa độ spread). */
  shadowOffset: Pt;
  /** Độ đậm của bóng đổ 0..1. */
  shadowOpacity: number;
  /** Điểm trên đường gờ sáng (đỉnh sóng uốn, s = Rπ/2) + hướng u. */
  crest: Pt;
  crestDir: Pt;
  sMin: number;
  sMax: number;
  sG: number;
}

export interface CurlOptions {
  /** Bán kính trụ mong muốn (px). Mặc định theo chiều rộng trang. */
  radius?: number;
  /** Số dải trong vùng uốn. Mặc định 16 (mỗi dải quấn ≤ 11.25°). */
  strips?: number;
  /** Khoảng cách phối cảnh CSS perspective (px, mặc định 1600). */
  perspective?: number;
  /** Kích thước sân khấu spread (px) để đặt tâm mắt phối cảnh chính xác. */
  stageW?: number;
  stageH?: number;
}

export const CURL_STRIP_COUNT = 16;
export const CURL_MAX_WRAP = Math.PI;
export const CURL_RELAX_FROM = 0.85;

/**
 * Bán kính trụ theo tiến độ lật: giữ nguyên trong phần lớn cú lật,
 * co mượt về 0 ở 15% cuối để giấy đáp phẳng, khớp spread đích.
 */
export function curlRadiusAt(
  radiusPreferred: number,
  progress: number,
): number {
  return radiusPreferred * (1 - smoothstep(CURL_RELAX_FROM, 1, progress));
}

/**
 * Độ dài cung s_g từ đường tiếp tuyến tới góc giấy, từ quãng kéo δ.
 */
export function curlArcLength(delta: number, radius: number): number {
  if (radius < 0.5 || delta > radius * Math.PI) {
    return (delta + radius * Math.PI) / 2;
  }
  const f = (s: number) => s - radius * Math.sin(s / radius);
  let lo = 0;
  let hi = delta + radius;
  for (let i = 0; i < 48; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) < delta) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

const fmt = (v: number) => {
  const r = Math.round(v * 10000) / 10000;
  return Object.is(r, -0) ? "0" : `${r}`;
};

/**
 * Vị trí thế giới của một điểm vật chất (s, t) trên giấy đã cuộn.
 */
export function curlPlacePoint(
  tangent: Pt,
  out: Pt,
  u: Pt,
  radius: number,
  s: number,
  t: number,
): { c: Pt; z: number; T: [number, number, number]; N: [number, number, number] } {
  if (s <= 0) {
    return {
      c: { x: tangent.x + s * out.x + t * u.x, y: tangent.y + s * out.y + t * u.y },
      z: 0,
      T: [out.x, out.y, 0],
      N: [0, 0, 1],
    };
  }
  const wrap = radius * CURL_MAX_WRAP;
  if (s >= wrap) {
    const d = s - wrap;
    return {
      c: {
        x: tangent.x - d * out.x + t * u.x,
        y: tangent.y - d * out.y + t * u.y,
      },
      z: 2 * radius,
      T: [-out.x, -out.y, 0],
      N: [0, 0, -1],
    };
  }
  const th = s / radius;
  const sin = Math.sin(th);
  const cos = Math.cos(th);
  return {
    c: {
      x: tangent.x + radius * sin * out.x + t * u.x,
      y: tangent.y + radius * sin * out.y + t * u.y,
    },
    z: radius * (1 - cos),
    T: [cos * out.x, cos * out.y, sin],
    N: [-sin * out.x, -sin * out.y, cos],
  };
}

/**
 * Áp ma trận 3D của một dải lên một điểm cục bộ (x, y) của dải -> (x, y, z).
 */
export function applyStripMatrix(
  strip: CurlStrip,
  x: number,
  y: number,
): [number, number, number] {
  const m = strip.matrix;
  const dx = x - strip.w / 2;
  const dy = y - strip.h / 2;
  return [
    strip.w / 2 + m[0]! * dx + m[4]! * dy + m[12]!,
    strip.h / 2 + m[1]! * dx + m[5]! * dy + m[13]!,
    m[2]! * dx + m[6]! * dy + m[14]!,
  ];
}

/**
 * Cường độ chiếu sáng vật lý trên mặt trụ theo góc quấn θ ∈ [0, π]:
 * - θ = 0 (phẳng trên chồng sách): 0 (giữ nguyên màu trang gốc 100%).
 * - θ ∈ (0, 0.42): hõm bóng nhẹ nơi giấy bắt đầu nhấc khỏi mặt trang.
 * - θ ∈ (0.42, 1.40): gờ sáng phản quang mềm dọc sống uộn của tờ giấy.
 * - θ ∈ (1.40, π): mặt sau cong khuất sáng rồi trả mượt về 0 khi phẳng.
 * Nhân với `curlStrength` để tự động tắt hẳn về 0 khi R → 0 lúc đáp.
 */
function computeStripShade(
  theta: number,
  faces: CurlStrip["faces"],
  radius: number,
  radiusPreferred: number,
): number {
  if (faces !== "both" || radius <= 0.5) return 0;
  const curlStrength = clamp(radius / Math.max(16, radiusPreferred), 0, 1);
  if (theta < 0.42) {
    const k = Math.sin((theta / 0.42) * Math.PI);
    return -0.09 * k * curlStrength;
  }
  if (theta < 1.42) {
    const k = Math.sin(((theta - 0.42) / 1.0) * Math.PI);
    return 0.20 * k * curlStrength;
  }
  const k = Math.sin(((Math.min(Math.PI, theta) - 1.42) / (Math.PI - 1.42)) * Math.PI);
  return -0.15 * k * curlStrength;
}

export function curlGeometry(
  grab: Pt,
  point: Pt,
  cell: { x: number; y: number; w: number; h: number },
  mirror: Pt | null,
  opts: CurlOptions = {},
): CurlGeometry | null {
  const dx = point.x - grab.x;
  const dy = point.y - grab.y;
  const len = Math.hypot(dx, dy);
  if (len < 2) return null;
  const pull: Pt = { x: dx / len, y: dy / len };
  const out: Pt = { x: -pull.x, y: -pull.y };
  const u: Pt = { x: -out.y, y: out.x };

  const delta = len;
  const deltaMax = mirror
    ? Math.hypot(mirror.x - grab.x, mirror.y - grab.y)
    : 2 * cell.w;
  const progress = clamp(delta / Math.max(1, deltaMax), 0, 1);
  const radiusPreferred =
    opts.radius ?? clamp(cell.w * 0.125, 34, 68);
  const radius = curlRadiusAt(radiusPreferred, progress);
  const stripCount = Math.max(4, opts.strips ?? CURL_STRIP_COUNT);

  const perspective = opts.perspective ?? 1600;
  const stageW = opts.stageW ?? Math.max(cell.x + cell.w, cell.w * 2);
  const stageH = opts.stageH ?? cell.h;
  const eyeX = stageW / 2;
  const eyeY = stageH / 2;
  const eyeZ = perspective;

  const sG = curlArcLength(delta, radius);
  const F: Pt = { x: grab.x - sG * out.x, y: grab.y - sG * out.y };

  const corners: Pt[] = [
    { x: cell.x, y: cell.y },
    { x: cell.x + cell.w, y: cell.y },
    { x: cell.x + cell.w, y: cell.y + cell.h },
    { x: cell.x, y: cell.y + cell.h },
  ];
  const toST = (p: Pt): Pt => ({
    x: (p.x - F.x) * out.x + (p.y - F.y) * out.y,
    y: (p.x - F.x) * u.x + (p.y - F.y) * u.y,
  });
  const cornersST = corners.map(toST);
  const sMin = Math.min(...cornersST.map((p) => p.x));
  const sMax = Math.max(...cornersST.map((p) => p.x));
  const tMin = Math.min(...cornersST.map((p) => p.y));
  const tMax = Math.max(...cornersST.map((p) => p.y));
  const tC = (tMin + tMax) / 2;
  const stripH = Math.max(1, tMax - tMin);

  const pageOriginST = toST({ x: cell.x, y: cell.y });
  const wrap = radius * CURL_MAX_WRAP;

  const place = (s: number, t: number) =>
    curlPlacePoint(F, out, u, radius, s, t);

  // Xây danh sách các đoạn [a, b] trước để biết lát nào có láng giềng 2 bên.
  const specs: Array<{
    a: number;
    b: number;
    theta: number;
    faces: CurlStrip["faces"];
  }> = [];

  const curlStart = Math.max(0, sMin);
  const curlEnd = Math.min(wrap, sMax);
  const curlSpan = curlEnd - curlStart;
  const hasCurl = radius > 0.5 && wrap > 0.5 && curlSpan > 0.25;
  const frontEnd = hasCurl ? 0 : Math.min(radius > 0.5 ? wrap : 0, sMax);
  if (frontEnd - sMin > 0.25) {
    specs.push({ a: sMin, b: frontEnd, theta: 0, faces: "front" });
  }
  if (hasCurl) {
    const n = Math.max(
      1,
      Math.ceil((curlSpan / radius / Math.PI) * stripCount),
    );
    for (let i = 0; i < n; i++) {
      const a = curlStart + (i * curlSpan) / n;
      const b = curlStart + ((i + 1) * curlSpan) / n;
      specs.push({ a, b, theta: (a + b) / 2 / radius, faces: "both" });
    }
  }
  const backStart = hasCurl ? Math.max(wrap, sMin) : Math.max(frontEnd, sMin);
  if (sMax - backStart > 0.25) {
    specs.push({ a: backStart, b: sMax, theta: Math.PI, faces: "back" });
  }
  if (specs.length === 0) {
    specs.push({
      a: sMin,
      b: sMax,
      theta: delta > 0 ? Math.PI : 0,
      faces: delta > 0 ? "back" : "front",
    });
  }

  const strips: CurlStrip[] = [];
  const SEAM_PAD = 0.55;

  for (let idx = 0; idx < specs.length; idx++) {
    const { a, b, theta, faces } = specs[idx]!;
    const w = Math.max(0.5, b - a);
    const sC = (a + b) / 2;
    const p = place(sC, tC);
    const [Tx, Ty, Tz] = p.T;
    const [Nx, Ny, Nz] = p.N;

    const tx = p.c.x - w / 2;
    const ty = p.c.y - stripH / 2;
    const tz = p.z;
    const matrix = [
      Tx, Ty, Tz, 0,
      u.x, u.y, 0, 0,
      Nx, Ny, Nz, 0,
      tx, ty, tz, 1,
    ];
    const matrix3d = `matrix3d(${matrix.map(fmt).join(", ")})`;

    // Xác định mặt hướng về camera trong không gian 3D có phối cảnh:
    // Định thức Jacobian trên màn hình tỷ lệ thuận với `N · (Eye - Center)`.
    const camDot =
      Nx * (eyeX - p.c.x) + Ny * (eyeY - p.c.y) + Nz * (eyeZ - p.z);
    const visibleFace: "front" | "back" =
      faces === "front"
        ? "front"
        : faces === "back"
          ? "back"
          : camDot >= 0
            ? "front"
            : "back";

    // Đệm chồng mép subpixel ở các ranh giới nội bộ giữa các lát kề nhau
    // trong CÙNG mặt phẳng tiếp tuyến của lát — không dịch chuyển dù 0.001px
    // vị trí thế giới của bất kỳ điểm ảnh nào, chỉ khép kín khe anti-aliasing.
    const padL = idx > 0 ? SEAM_PAD : 0;
    const padR = idx < specs.length - 1 ? SEAM_PAD : 0;
    const aPad = a - padL;
    const bPad = b + padR;
    const renderW = Math.max(0.5, bPad - aPad);
    const deltaS = (aPad + bPad) / 2 - sC;
    const cxPad = p.c.x + deltaS * Tx;
    const cyPad = p.c.y + deltaS * Ty;
    const czPad = p.z + deltaS * Tz;
    const rTx = cxPad - renderW / 2;
    const rTy = cyPad - stripH / 2;
    const rTz = czPad;

    const renderFrontMat = [
      Tx, Ty, Tz, 0,
      u.x, u.y, 0, 0,
      Nx, Ny, Nz, 0,
      rTx, rTy, rTz, 1,
    ];
    // Tích hợp sẵn rotateY(180deg) quanh tâm lát: [T, u, N] * diag(-1, 1, -1) = [-T, u, -N].
    const renderBackMat = [
      -Tx, -Ty, -Tz, 0,
      u.x, u.y, 0, 0,
      -Nx, -Ny, -Nz, 0,
      rTx, rTy, rTz, 1,
    ];
    const renderFrontMatrix3d = `matrix3d(${renderFrontMat.map(fmt).join(", ")})`;
    const renderBackMatrix3d = `matrix3d(${renderBackMat.map(fmt).join(", ")})`;

    let poly = cornersST;
    poly = clipHalfPlane(poly, a, 0, 1, 0, true);
    poly = clipHalfPlane(poly, b, 0, 1, 0, false);
    const clip = poly.map((pt) => ({ x: pt.x - a, y: pt.y - tMin }));

    const content = [
      out.x, u.x, out.y, u.y,
      pageOriginST.x - a, pageOriginST.y - tMin,
    ];
    const contentMatrix = `matrix(${content.map(fmt).join(", ")})`;

    const contentBack = [
      out.x, -u.x, -out.y, u.y,
      w - pageOriginST.x + a - cell.w * out.x,
      pageOriginST.y - tMin + cell.w * u.x,
    ];
    const contentBackMatrix = `matrix(${contentBack.map(fmt).join(", ")})`;

    const renderContent = [
      out.x, u.x, out.y, u.y,
      pageOriginST.x - aPad, pageOriginST.y - tMin,
    ];
    const renderContentBack = [
      out.x, -u.x, -out.y, u.y,
      renderW - pageOriginST.x + aPad - cell.w * out.x,
      pageOriginST.y - tMin + cell.w * u.x,
    ];

    strips.push({
      s0: a,
      s1: b,
      theta,
      faces,
      visibleFace,
      w,
      h: stripH,
      renderW,
      matrix3d,
      matrix,
      renderFrontMatrix3d,
      renderBackMatrix3d,
      clip,
      contentMatrix,
      content,
      contentBackMatrix,
      contentBack,
      renderContentMatrix: `matrix(${renderContent.map(fmt).join(", ")})`,
      renderContentBackMatrix: `matrix(${renderContentBack.map(fmt).join(", ")})`,
      shadeLight: computeStripShade(theta, faces, radius, radiusPreferred),
      center: p.c,
      z: p.z,
    });
  }

  // Bóng đổ: cắt phần trang đã nhấc (s >= 0) theo đúng thứ tự đỉnh đa giác,
  // cộng thêm biên lồi của sống trụ (s = min(sMax, Rπ/2)) rồi lấy bao lồi 2D
  // để bóng đổ luôn kín, lồi, không bao giờ tự cắt thành hình nơ.
  const projectFlat = (s: number, t: number): Pt => {
    if (s <= 0) return { x: F.x + s * out.x + t * u.x, y: F.y + s * out.y + t * u.y };
    if (s >= wrap) {
      const d = s - wrap;
      return { x: F.x - d * out.x + t * u.x, y: F.y - d * out.y + t * u.y };
    }
    const th = s / radius;
    return {
      x: F.x + radius * Math.sin(th) * out.x + t * u.x,
      y: F.y + radius * Math.sin(th) * out.y + t * u.y,
    };
  };

  const liftedST = clipHalfPlane(cornersST, 0, 0, 1, 0, true);
  const shadowCandidates: Pt[] = liftedST.map((pt) => projectFlat(pt.x, pt.y));
  const bulgeS = Math.min(sMax, wrap * 0.5);
  if (radius > 1 && bulgeS > 0.5) {
    const bulgeBand = clipHalfPlane(
      clipHalfPlane(cornersST, bulgeS - 0.5, 0, 1, 0, true),
      bulgeS + 0.5,
      0,
      1,
      0,
      false,
    );
    for (const pt of bulgeBand) {
      shadowCandidates.push(projectFlat(pt.x, pt.y));
    }
  }
  const hull = convexHull2D(shadowCandidates);
  const shadowPoly =
    hull.length >= 3
      ? hull
      : [
          F,
          { x: F.x + u.x * 10, y: F.y + u.y * 10 },
          { x: F.x + out.x * 4 + u.x * 5, y: F.y + out.y * 4 + u.y * 5 },
        ];

  const crestS = wrap / 2;
  const crestPlace = place(crestS, tC);
  const depth = Math.sin(Math.PI * clamp(progress, 0, 1));
  const relaxFade = 1 - smoothstep(0.88, 1, progress);

  return {
    strips,
    radius,
    tangent: F,
    tangentDir: u,
    pull,
    out,
    progress,
    depth,
    shadowPoly,
    shadowOffset: { x: out.x * 9 * relaxFade, y: (out.y * 9 + 5) * relaxFade },
    shadowOpacity: (0.12 + 0.34 * depth) * relaxFade,
    crest: crestPlace.c,
    crestDir: u,
    sMin,
    sMax,
    sG,
  };
}
