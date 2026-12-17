import type { ReaderSettings } from "../types";

/**
 * v0.3.23: danh mục font đọc sách chữ, đóng gói offline trong
 * src/assets/fonts (subset vietnamese + latin, @font-face ở styles.css).
 * Bookerly là font riêng của Amazon, không đóng gói theo app được —
 * Literata (font Google Play Books) là mặc định thay thế, nét gần nhất.
 */
export interface ReaderFont {
  id: string;
  /** Tên hiển thị trong danh sách chọn font. */
  label: string;
  /** font-family CSS (khớp @font-face trong styles.css). */
  family: string;
}

export const READER_FONTS: ReaderFont[] = [
  { id: "literata", label: "Literata", family: '"Literata", Georgia, serif' },
  { id: "lora", label: "Lora", family: '"Lora", Georgia, serif' },
  { id: "merriweather", label: "Merriweather", family: '"Merriweather", Georgia, serif' },
  { id: "source-serif-4", label: "Source Serif", family: '"Source Serif 4", Georgia, serif' },
  { id: "eb-garamond", label: "EB Garamond", family: '"EB Garamond", Georgia, serif' },
  { id: "noto-serif", label: "Noto Serif", family: '"Noto Serif", Georgia, serif' },
  {
    id: "be-vietnam-pro",
    label: "Be Vietnam Pro",
    family: '"Be Vietnam Pro", system-ui, sans-serif',
  },
];

export const DEFAULT_FONT_ID = "literata";

export function fontById(id: string | undefined): ReaderFont {
  return READER_FONTS.find((f) => f.id === id) ?? READER_FONTS[0]!;
}

/**
 * Font của 1 cuốn: fontId đã lưu (v0.3.23) thắng; chưa có thì migrate từ
 * fontSans cũ (true = Be Vietnam Pro, false = Noto Serif); cuốn chưa từng
 * chọn font thì mặc định Literata.
 */
export function resolveFontId(
  settings: ReaderSettings | null | undefined,
): string {
  if (settings?.fontId && READER_FONTS.some((f) => f.id === settings.fontId)) {
    return settings.fontId;
  }
  if (settings?.fontSans === true) return "be-vietnam-pro";
  if (settings?.fontSans === false) return "noto-serif";
  return DEFAULT_FONT_ID;
}
