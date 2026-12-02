/**
 * Kiểm tra nhanh canvas vừa render có bị trắng xóa (hoặc trong suốt hoàn toàn)
 * không bằng cách lấy mẫu lưới pixel — phát hiện lỗi render im lặng của pdf.js
 * để KHÔNG bao giờ cache một trang lỗi thành "đã xong".
 */
export function isCanvasBlank(canvas: HTMLCanvasElement): boolean {
  try {
    const w = canvas.width;
    const h = canvas.height;
    if (!w || !h) return true;
    const ctx = canvas.getContext(
      "2d",
      { willReadFrequently: true } as CanvasRenderingContext2DSettings,
    );
    if (!ctx || typeof ctx.getImageData !== "function") return false;
    const cols = Math.min(24, w);
    const rows = Math.min(32, h);
    const stepX = Math.max(1, Math.floor(w / cols));
    const stepY = Math.max(1, Math.floor(h / rows));
    for (let y = Math.floor(stepY / 2); y < h; y += stepY) {
      const rowData = ctx.getImageData(0, y, w, 1).data;
      for (let x = Math.floor(stepX / 2); x < w; x += stepX) {
        const o = x * 4;
        const a = rowData[o + 3] ?? 0;
        if (a < 10) continue; // trong suốt hoàn toàn = chưa vẽ gì
        const r = rowData[o] ?? 255;
        const g = rowData[o + 1] ?? 255;
        const b = rowData[o + 2] ?? 255;
        // Bất kỳ pixel nào không trắng (lệch > 6 trên 255) = trang đã có nội dung vẽ thật.
        if (r < 249 || g < 249 || b < 249) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
