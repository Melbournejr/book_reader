/**
 * v0.3.26: chia chương sách chữ thành đoạn để dựng theo cửa sổ
 * (windowed rendering) — chương cuối truyện của Thiện có 187 trang
 * con trong 1 chương; dựng cả chương ở 2 mặt + nhân bản lá lật là
 * gốc lag. Nay mỗi mặt/lát lá chỉ dựng đoạn chứa trang con đang đọc.
 *
 * Cách giữ nguyên dòng chảy cột: đoạn sau được đo với một spacer cao
 * đúng phần cột đoạn trước đã chiếm (fill), nên đoạn sau bắt đầu đúng
 * vị trí giữa cột như khi chảy liên tục. Mặt trang chứa cột biên sẽ
 * dựng cả 2 đoạn kề nhau (windowForSub) để không mất chữ ở đầu/cuối cột.
 */

export interface ChapterSegment {
  html: string;
  /** Offset ký tự text thuần của đoạn trong chương (cho gạch chân). */
  textStart: number;
  textLen: number;
}

export interface MeasuredSegment extends ChapterSegment {
  /** Phần cột đầu tiên đã bị đoạn trước chiếm (px), 0 nếu đầu cột. */
  spacerH: number;
  /** Trang con đầu tiên đoạn này chạm tới. */
  startSub: number;
  /** Số cột đoạn này chạm tới (kể cả cột biên dùng chung). */
  cols: number;
}

export interface SegmentPlan {
  segments: MeasuredSegment[];
  totalSubs: number;
}

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link",
  "meta", "param", "source", "track", "wbr",
]);

export function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&nbsp;/gi, "\u00a0")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

/** Độ dài text thuần của 1 mảnh HTML (khớp textContent, bỏ thẻ/comment). */
export function htmlTextLen(html: string): number {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<[^>]*>/g, "");
  return decodeEntities(text).length;
}

/**
 * Cắt HTML chương thành các nút cấp cao nhất (không cắt giữa thẻ).
 * Trả null nếu HTML lệch thẻ — caller dùng nguyên chương như cũ.
 */
export function topLevelNodes(html: string): string[] | null {
  const nodes: string[] = [];
  const tagRe = /<!--[\s\S]*?-->|<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  let depth = 0;
  let nodeStart = 0;
  let m: RegExpExecArray | null;
  let lastIndex = 0;
  while ((m = tagRe.exec(html)) !== null) {
    const [full, rawName, , selfClose] = m;
    if (!rawName) continue; // comment
    const name = rawName.toLowerCase();
    const isClose = full.startsWith("</");
    if (isClose) {
      depth--;
      if (depth < 0) return null;
      if (depth === 0) {
        nodes.push(html.slice(nodeStart, m.index + full.length));
        nodeStart = m.index + full.length;
      }
    } else if (selfClose === "/" || VOID_TAGS.has(name)) {
      if (depth === 0) {
        nodes.push(html.slice(nodeStart, m.index + full.length));
        nodeStart = m.index + full.length;
      }
    } else {
      if (depth === 0) nodeStart = Math.min(nodeStart, m.index);
      depth++;
    }
    lastIndex = m.index + full.length;
  }
  if (depth !== 0) return null;
  const tail = html.slice(nodeStart);
  if (tail.trim().length > 0) nodes.push(tail);
  else if (tail.length > 0 && nodes.length > 0) nodes[nodes.length - 1] += tail;
  void lastIndex;
  return nodes.filter((n) => n.length > 0);
}

/**
 * Gom nút cấp cao nhất thành đoạn ~targetChars ký tự text.
 * Chương nhỏ = 1 đoạn (đường cũ). Nút đơn lẻ khổng lồ (bảng/ảnh)
 * thành đoạn riêng, không cắt giữa nút.
 */
export function splitChapterSegments(
  html: string,
  targetChars: number,
): ChapterSegment[] {
  const nodes = topLevelNodes(html);
  if (!nodes || nodes.length === 0) {
    return [{ html, textStart: 0, textLen: htmlTextLen(html) }];
  }
  const target = Math.max(1000, targetChars);
  const segments: ChapterSegment[] = [];
  let curHtml = "";
  let curLen = 0;
  let textStart = 0;
  const flush = () => {
    if (!curHtml) return;
    segments.push({ html: curHtml, textStart, textLen: curLen });
    textStart += curLen;
    curHtml = "";
    curLen = 0;
  };
  for (const node of nodes) {
    const len = htmlTextLen(node);
    if (curHtml && curLen + len > target) flush();
    curHtml += node;
    curLen += len;
    if (curLen >= target) flush();
  }
  flush();
  return segments.length > 0
    ? segments
    : [{ html, textStart: 0, textLen: htmlTextLen(html) }];
}

/**
 * Các đoạn chạm tới trang con `sub` (1 đoạn thường, 2 đoạn ở cột biên
 * dùng chung). Trả cửa sổ dựng: html gộp + spacer + trang con đầu cửa sổ.
 */
export function windowForSub(
  plan: SegmentPlan,
  sub: number,
): { html: string; spacerH: number; startSub: number; textStart: number } {
  const segs = plan.segments;
  const covering = segs.filter(
    (s) => sub >= s.startSub && sub <= s.startSub + Math.max(1, s.cols) - 1,
  );
  const use = covering.length > 0 ? covering : [segs[segs.length - 1]];
  return {
    html: use.map((s) => s.html).join(""),
    spacerH: use[0].spacerH,
    startSub: use[0].startSub,
    textStart: use[0].textStart,
  };
}

/** Đoạn chứa offset text thuần (gạch chân/tìm kiếm nhảy đúng đoạn). */
export function segmentIndexForTextOffset(
  plan: SegmentPlan,
  offset: number,
): number {
  for (let i = 0; i < plan.segments.length; i++) {
    const s = plan.segments[i];
    if (offset < s.textStart + Math.max(1, s.textLen)) return i;
  }
  return plan.segments.length - 1;
}
