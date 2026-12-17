/**
 * v0.3.23: toán chia trang sách chữ (hàm thuần, test được bằng Node).
 *
 * Mô hình: Reader vẫn giữ nguyên mức chương (cur/total/tiến độ/đánh dấu/
 * tìm kiếm theo chương). Trong 1 chương, nội dung chảy qua CSS columns:
 * mỗi cột = 1 "trang con" rộng đúng khung chữ của slot. Đo số trang con
 * bằng phần tử đo ẩn cùng typography/khung (Reader lo phần DOM), ở đây
 * chỉ tính số học: đếm cột từ scrollWidth, bước lật trong/qua chương,
 * đổi vị trí trang con <-> frac để nhớ chỗ đọc khi đổi font/cỡ/cửa sổ.
 */

/** Lề ngang mỗi bên của trang chữ (.epub-page padding 30px 34px 32px). */
export const TEXT_PAD_X = 34;
/** Lề trên + dưới của trang chữ (30 + 32). */
export const TEXT_PAD_Y = 62;
/** Khoảng cách giữa 2 cột liên tiếp = 2 lề ngang, để bước nhảy cột
 *  (contentW + gap) khớp đúng bề rộng slot. */
export const TEXT_COL_GAP = TEXT_PAD_X * 2;

/** Bề rộng khung chữ trong 1 slot trang. */
export function textContentW(slotW: number): number {
  return Math.max(80, Math.round(slotW) - TEXT_COL_GAP);
}

/** Chiều cao khung chữ trong slot (baseH là chiều cao layout của spread). */
export function textContentH(baseH: number): number {
  return Math.max(80, Math.round(baseH) - TEXT_PAD_Y);
}

/** Bước nhảy ngang giữa 2 trang con liên tiếp (px layout). */
export function colStride(contentW: number): number {
  return contentW + TEXT_COL_GAP;
}

/**
 * Số trang con từ scrollWidth của phần tử đo: n cột chiếm
 * n*contentW + (n-1)*gap px. Chương rỗng/ngắn vẫn là 1 trang con.
 */
export function subCountFromScrollWidth(
  scrollW: number,
  contentW: number,
): number {
  if (!(contentW > 0) || !(scrollW > 0)) return 1;
  const n = Math.round((scrollW + TEXT_COL_GAP) / colStride(contentW));
  return Math.max(1, n);
}

/** Bước lật: 2 trang thì mỗi lần lật qua 2 trang con, 1 trang thì 1. */
export function pageStep(twoPage: boolean): number {
  return twoPage ? 2 : 1;
}

/** Trang con đầu của spread cuối chương (đích khi lật lui qua chương). */
export function lastSpreadStart(count: number, step: number): number {
  const c = Math.max(1, count);
  return Math.floor((c - 1) / step) * step;
}

/** Kẹp trang con về đầu spread chứa nó, trong giới hạn chương. */
export function alignSub(sub: number, count: number, step: number): number {
  const c = Math.max(1, count);
  if (sub >= c) return lastSpreadStart(c, step);
  if (sub <= 0) return 0;
  return Math.floor(sub / step) * step;
}

/** Vị trí tương đối trong chương (0..1) của 1 trang con — để nhớ chỗ
 *  đọc qua các lần chia lại trang (đổi font/cỡ chữ/cửa sổ). */
export function fracOfSub(sub: number, count: number): number {
  const c = Math.max(1, count);
  if (c <= 1) return 0;
  return Math.min(1, Math.max(0, sub / c));
}

/** Trang con (đầu spread) ứng với frac đã nhớ, theo số trang con mới. */
export function subFromFrac(frac: number, count: number, step: number): number {
  const c = Math.max(1, count);
  const raw = Math.floor(Math.min(1, Math.max(0, frac)) * c);
  return alignSub(raw, c, step);
}

export interface PagedPos {
  chapter: number;
  sub: number;
}

/**
 * Đích của 1 bước lật trang con. `count` = số trang con chương hiện tại,
 * `prevCount` = số trang con chương trước (chỉ cần khi lật lui qua
 * chương; caller đo trước rồi truyền vào). null = hết sách theo chiều đó.
 */
export function pagedStepTarget(
  pos: PagedPos,
  dir: 1 | -1,
  count: number,
  prevCount: number | null,
  twoPage: boolean,
  total: number,
): PagedPos | null {
  const step = pageStep(twoPage);
  const c = Math.max(1, count);
  if (dir === 1) {
    if (pos.sub + step < c) return { chapter: pos.chapter, sub: pos.sub + step };
    // Hết chương: sang đầu chương sau (kể cả khi spread cuối chỉ có
    // 1 trang con bên trái, bên phải trống — không nhảy cóc nội dung).
    if (pos.chapter + 1 < total) return { chapter: pos.chapter + 1, sub: 0 };
    return null;
  }
  if (pos.sub - step >= 0) return { chapter: pos.chapter, sub: pos.sub - step };
  if (pos.chapter > 0) {
    // Lùi qua chương: đáp ở spread cuối của chương trước.
    const pc = Math.max(1, prevCount ?? 1);
    return { chapter: pos.chapter - 1, sub: lastSpreadStart(pc, step) };
  }
  return null;
}

/** Còn lật được theo chiều dir không (để tắt nút mép/thanh dưới). */
export function canPageStep(
  pos: PagedPos,
  dir: 1 | -1,
  count: number,
  total: number,
): boolean {
  if (dir === 1) {
    return pos.sub + 1 < Math.max(1, count) || pos.chapter + 1 < total;
  }
  return pos.sub > 0 || pos.chapter > 0;
}
