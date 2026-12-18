import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { easeOutCubic, easeOutQuint, easeInOutCubic, FLIP_MS, FLIP_MOUNT_K, FLIP_MOUNT_T, lerpPt, clampDragPoint, clampPullAngle, dragFrac, dragSettleMs, tweenPoint, quadBezier, type Pt } from "../lib/curl";
import { computeSpreadLayout, curlAnchors, curlArcControl, updateAspectMap } from "../lib/layout";
import { CurlLeaf, type CurlLeafHandle } from "./CurlLeaf";
import {
  flipBaseSides,
  leafForFlip,
  lookaheadPages,
  nextSpreadStart,
  spreadSides,
  spreadStartForPage,
  type LeafFlip,
} from "../lib/spread";
import { PendingMap } from "../lib/pending";
import { WarmImageCache } from "../lib/warmImages";
import { api } from "../lib/api";
import { stripHtml } from "../lib/search";
import {
  clearTtsMark,
  markTtsSentence,
  splitSentences,
  TtsEngine,
  type TtsState,
} from "../lib/tts";
import DictionaryBox from "./DictionaryBox";
import {
  clampCrop,
  cropImgStyle,
  detectMarginsFromImage,
  hasCrop,
  NO_CROP,
} from "../lib/crop";
import {
  applyHighlights,
  clearSearchHit,
  markSearchHit,
  selectionOffsets,
} from "../lib/highlights";
import { ThumbCache } from "../lib/thumbs";
import type {
  Bookmark,
  CropMargins,
  Highlight,
  ReaderSettings,
  SearchResult,
} from "../types";
import {
  BookmarksSheet,
  GridSheet,
  HighlightsSheet,
  MenuSheet,
  SearchSheet,
  TocSheet,
  TypoSheet,
  type SheetKind,
} from "./ReaderSheets";
import { isComicFormat } from "../lib/spread";
import { fontById, resolveFontId } from "../lib/fonts";
import {
  alignSub,
  canPageStep,
  colStride,
  fracOfSub,
  lastSpreadStart,
  pageStep,
  pagedStepTarget,
  subCountFromScrollWidth,
  subFromFrac,
  textContentH,
  textContentW,
  TEXT_COL_GAP,
  type PagedPos,
} from "../lib/paginate";
import {
  bookmarkFrac,
  bookmarkOnSub,
  bookmarkSub,
  bookmarkVisiblePaged,
  bookmarkVisiblePage,
  bookmarkVisibleScroll,
  dedupeBookmarks,
  shortcutBlocked,
} from "../lib/bookmarks";
import {
  segmentIndexForTextOffset,
  splitChapterSegments,
  windowForSub,
  type SegmentPlan,
} from "../lib/segments";
import {
  extractFullPageImageUrl,
  extractPageImageUrls,
  isFullPageImageHtml,
  isImageBookPages,
} from "../lib/pageImages";

export interface ReaderPage {
  /** Ảnh (URL protocol `mio-page://` hoặc data URL) hoặc HTML chương EPUB. */
  content: string;
  isImage: boolean;
  label: string;
  /** v0.3.9: fallback khi ảnh protocol lỗi (vd file đã đổi/xóa sau khi
   *  mở) — trả về data URL base64 qua lệnh `cbz_page`. Reader dùng nó
   *  trong `onError` của <img>, chỉ thử 1 lần rồi thôi. */
  fallback?: () => Promise<string>;
}

/** Trạng thái một cú lật cong đang diễn ra (đủ để mount CurlLeaf).
 *  Mặt trước = trang đang đọc, mặt sau = trang đích. Cell + điểm nắm
 *  theo tọa độ spread (layout px, chưa scale). */
interface CurlState {
  front: number;
  back: number;
  cellX: number;
  cellW: number;
  grab: Pt;
  mirror: Pt;
  next: number;
  dir: 1 | -1;
  /** v0.3.9: điểm giữ lúc mount lá — PHẢI chếch vào trong cú lật
   *  (path(FLIP_MOUNT_K) với lật phím/nút, điểm tay hiện tại với
   *  lật kéo). Trước đây JSX truyền point=grab nên foldGeometry trả
   *  null, CurlLeaf trả null, lá tàng hình suốt cả cú lật (v0.3.7–
   *  v0.3.8). Xem lib/curl.ts ensureFoldPoint. */
  point: Pt;
  /** Nền từng bên trong lúc lật (tính sẵn cho đúng cú lật này, dọn cùng
   *  lúc với lá — mô hình bản web, thay cho curlTarget toàn cục). */
  base: { left: number | null; right: number | null };
  /** v0.3.23: nen 2 ben cua cu lat trang con sach chu (mat dung san). */
  baseFaces?: { left: ReactNode; right: ReactNode } | null;
  /** Dich trang con cua cu lat nay, null = lat thuong. */
  pagedTarget?: PagedPos | null;
}

/** Trạng thái một cú kéo lật đang diễn ra (đã mount lá). */
interface DragState {
  grab: Pt;
  from: Pt;
  to: Pt;
  dir: 1 | -1;
  next: number;
  vel: number;
  lastT: number;
  lastPoint: Pt;
  grabClientX: number;
  grabClientY: number;
}

/** Chuột/chạm vừa bấm xuống, chưa đủ 9px để thành cú kéo (bản web:
 *  pendingDragRef) — chỉ ghi nhận, chưa mount lá, chưa khóa lật. */
interface PendingDrag {
  pointerId: number;
  startX: number;
  startY: number;
  dir: 1 | -1;
  /** v0.3.9: mặt bấm xuống có phải ảnh không. Sách chữ: kéo là bôi đen
   *  chữ (không kéo lật), nhưng chạm nhẹ (<8px) vẫn lật trang — trước
   *  đây chạm vào trang chữ không làm gì cả. */
  isImage: boolean;
}

/** Khả năng tìm trong sách: null = sách ảnh, không tìm được chữ trong tranh. */
export interface ReaderSearchApi {
  search:
    | ((
        query: string,
        onProgress: (done: number, total: number) => void,
        signal: AbortSignal,
      ) => Promise<SearchResult[]>)
    | null;
  /** Gọi khi nhảy tới 1 kết quả (PDF: App bật highlight lên trang đó). */
  onJump?: (r: SearchResult) => void;
}

/** Nguồn thumbnail cho lưới trang; null = hiện danh sách chương (sách chữ). */
export interface ReaderThumbApi {
  thumb: ((i: number) => Promise<string | null>) | null;
  chapterTitles?: string[];
}

export interface JumpRequest {
  page: number;
  key: number;
  query?: string;
}

interface Props {
  title: string;
  bookId: string;
  /** Khóa lưu cài đặt riêng cuốn này: đường dẫn chuẩn hóa (v0.3.20). */
  settingsKey: string;
  format: string; // cbz | cbr | epub | pdf | mobi
  total: number;
  /** Mảng thưa: trang nào đã nạp thì có sẵn, chưa nạp là null. */
  initialPages: (ReaderPage | null)[];
  /** Nạp 1 trang theo chỉ số (CBZ local/Telegram: giải mã từng trang). */
  loadPage: (i: number) => Promise<ReaderPage>;
  startPage: number;
  rtl: boolean;
  onProgress: (page: number, total: number) => void;
  onClose: () => void;
  searchApi: ReaderSearchApi;
  thumbApi: ReaderThumbApi;
  /** Cài đặt riêng cuốn này đã lưu (zoom/fit/crop/2-trang), null = mặc định. */
  initialSettings: ReaderSettings | null;
  /** App yêu cầu nhảy tới 1 trang (kết quả tìm PDF đã có highlight). */
  jumpRequest: JumpRequest | null;
  /** P2: text từng trang PDF (từ pdf.js) để TTS đọc; EPUB/MOBI tự bóc từ chương. */
  ttsTextForPage?: (page: number) => Promise<string | null>;
  /** Thông tin sách cho menu ⋯, vd "EPUB · 2,4 MB" (App tính sẵn). */
  bookInfo: string;
  /** Menu ⋯ > Thống kê đọc: đóng sách rồi mở màn Thống kê (App xử lý). */
  onOpenStats: () => void;
}

const HL_COLORS = [
  { id: "yellow", label: "Vàng" },
  { id: "pink", label: "Hồng" },
  { id: "green", label: "Xanh lá" },
  { id: "blue", label: "Xanh dương" },
] as const;

const clampZoom = (z: number) => Math.min(3, Math.max(0.5, Math.round(z * 100) / 100));

/**
 * Trình đọc 2 trang/spread với page-curl như bản web (P0) + P1:
 * - Nạp lười từng trang, lá lật 1 trang quanh gáy, bóng + nếp gấp.
 * - Bookmarks (phím B), tìm trong sách (Ctrl+F), lưới trang thumbnail
 *   lười, zoom + vừa trang/rộng/cao, cắt lề trang ảnh, gạch chân EPUB.
 * - Zoom vượt vừa trang thì tắt lật, kéo chuột để rê trang thay vì lật.
 * - Sách chữ: kéo chuột để bôi đen chữ (gạch chân), lật bằng nút/phím.
 */
export default function Reader({
  title,
  bookId,
  settingsKey,
  format,
  total,
  initialPages,
  loadPage,
  startPage,
  rtl: rtlDefault,
  onProgress,
  onClose,
  searchApi,
  thumbApi,
  initialSettings,
  jumpRequest,
  ttsTextForPage,
  bookInfo,
  onOpenStats,
}: Props) {
  const isTextBook = format === "epub" || format === "mobi";
  const isComic = isComicFormat(format);
  const ttsAvailable = isTextBook || format === "pdf";
  // Chế độ đọc của cuốn này: cài đặt đã lưu thắng, chưa lưu thì lấy mặc
  // định chung của App (checkbox Manga ở thư viện). Đổi trong menu (⋯)
  // thì nhớ theo từng cuốn.
  const initTwoPage = initialSettings?.twoPage ?? true;
  // Chiều đọc: App đã giải quyết xong (cài đặt riêng > auto-RTL truyện
  // tranh > mặc định chung) qua resolveInitialRtl — Reader dùng thẳng
  // giá trị này, không tự tính lại.
  const initRtl = rtlDefault;
  // v0.3.23: sach chu lat trang thi spread = dung chuong dang mo (khong
  // ghep cap 2 chuong nhu che do cuon/truyen anh). Sach toan trang anh
  // (manga EPUB/MOBI) giu mo hinh cu.
  const initTextMode = initialSettings?.textMode ?? "paged";
  const initPaged =
    isTextBook &&
    initTextMode === "paged" &&
    !isImageBookPages(
      format,
      initialPages.filter((p): p is ReaderPage => p !== null).slice(0, 6),
    );
  const [spread, setSpread] = useState(() =>
    initPaged
      ? Math.max(0, Math.min(total - 1, startPage))
      : spreadStartForPage(startPage, initTwoPage, initRtl, total),
  );
  const [twoPage, setTwoPage] = useState(initTwoPage);
  const [rtl, setRtl] = useState(initRtl);
  // Hiệu ứng lật trang luôn bật (v0.3.0: menu thiết kế không có công tắc
  // này nữa; giữ biến để logic commit/drag không đổi).
  const flipOn = true;
  // ---- v0.2.0: chế độ đọc toàn màn hình "chìm" (immersive) ----
  // Chỉ còn trang sách + thanh tiến độ mỏng + cụm nút nổi (tự ẩn sau
  // ~2.5s không cử động chuột). Trạng thái này KHÔNG phụ thuộc vào
  // Fullscreen API: nếu WebView chặn requestFullscreen thì CSS vẫn ẩn
  // hết chrome như thường (fallback đã kiểm bằng code, xem README).
  const [immersive, setImmersive] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const idleTimerRef = useRef<number | null>(null);
  // ---- v0.3.0: sheet trượt phải thay cho menu thả xuống + panel bên ----
  // 1 sheet mở tại 1 thời điểm: menu ⋯ / chữ & nền / tìm / lưới / đánh dấu / gạch chân.
  const [sheet, setSheet] = useState<SheetKind>(null);
  // Thanh trượt trang dưới (v0.3.4): giá trị đang kéo, chỉ nhảy trang khi
  // thả ra — xem commitSlider ở cuối component.
  const [sliderVal, setSliderVal] = useState<number | null>(null);
  // Toast nổi dưới màn hình (xác nhận thao tác trong menu, lỗi TTS...).
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2600);
  }, []);
  // v0.3.9: giữ lại giá trị cacheVersion — effect thử lại trang lỗi
  // cần chạy lại mỗi khi cache đổi (trang vừa nạp xong thì không thử
  // lại nữa). Trước đây giá trị bị bỏ (chỉ dùng setter).
  const [cacheVersion, setCacheVersion] = useState(0);
  const cacheDirtyRef = useRef(false);
  // Trang kết xuất lỗi hoặc trắng bất thường — KHÔNG bao giờ ghi vào cacheRef
  // như trang hoàn chỉnh; lưu thông báo để hiện nút "Thử lại" thay vì trắng trơn.
  const failedPagesRef = useRef(new Map<number, string>());

  // ---- v0.3.4: tỉ lệ thật của từng trang ảnh (rộng/cao) ----
  // Đang giữa cú lật (`busyRef.current`) thì chỉ ghi vào map, hoãn tăng
  // state tới khi đáp xong (`flushDeferredUpdates`) để không đổi bề rộng
  // slot hay re-render giữa lúc lá đang bay.
  const aspectRef = useRef(new Map<number, number>());
  const aspectDirtyRef = useRef(false);
  const [, setAspectVersion] = useState(0);
  const noteAspect = useCallback((index: number, w: number, h: number) => {
    if (updateAspectMap(aspectRef.current, index, w, h)) {
      if (busyRef.current) {
        aspectDirtyRef.current = true;
      } else {
        setAspectVersion((v) => v + 1);
      }
    }
  }, []);

  // ---- v0.3.0: sheet trượt phải (menu ⋯ + các bảng) ----
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const [highlights, setHighlights] = useState<Highlight[]>([]);

  // ---- P1: zoom / fit ----
  const [zoom, setZoom] = useState(initialSettings?.zoom ?? 1);
  const [fit, setFit] = useState<"page" | "width" | "height">(initialSettings?.fit ?? "page");
  const [vpSize, setVpSize] = useState({ w: 1200, h: 700 });
  const [baseH, setBaseH] = useState(600);

  // ---- v0.3.0: chữ & nền trang (sách chữ) — nhớ theo từng cuốn ----
  const [fontSize, setFontSize] = useState(initialSettings?.fontSize ?? 15.5);
  const [lineHeight, setLineHeight] = useState(initialSettings?.lineHeight ?? 1.78);
  const [fontId, setFontId] = useState(() => resolveFontId(initialSettings));
  const [textMode, setTextMode] = useState<"paged" | "scroll">(initTextMode);
  const [pageTheme, setPageTheme] = useState<"light" | "paper" | "night">(
    initialSettings?.pageTheme ?? "light",
  );

  // v0.3.23: vi tri trang con trong chuong (che do lat trang sach chu).
  // fracRef = vi tri tuong doi 0..1 de chia lai trang (doi font/co/cua
  // so) van giu dung cho; textPos luu theo cuon de mo lai dung cho.
  const [subPage, setSubPage] = useState(0);
  const [subCount, setSubCount] = useState(1);
  const [textPos, setTextPos] = useState<{ chapter: number; frac: number } | null>(
    initialSettings?.textPos ?? null,
  );
  const fracRef = useRef(
    initialSettings?.textPos && initialSettings.textPos.chapter === startPage
      ? initialSettings.textPos.frac
      : 0,
  );
  const subRef = useRef(0);
  const subCountRef = useRef(1);
  const countsCacheRef = useRef(new Map<string, number>());
  // v0.3.26: kế hoạch đoạn theo chương+typography (windowed rendering).
  const planCacheRef = useRef(new Map<string, SegmentPlan>());
  // Vị trí cuộn hiện tại trong chương (chế độ cuộn, cho đánh dấu).
  const [scrollFrac, setScrollFrac] = useState(0);
  const [measureTick, setMeasureTick] = useState(0);
  const pendingLandingRef = useRef<{ chapter: number; sub: number | "last" } | null>(null);
  const pagedAnimTargetRef = useRef<PagedPos | null>(null);

  // ---- P1: cắt lề (chỉ trang ảnh) ----
  const [crop, setCrop] = useState<CropMargins>(initialSettings?.crop ?? NO_CROP);
  const [cropAuto, setCropAuto] = useState(() => hasCrop(initialSettings?.crop ?? NO_CROP));
  const [cropBusy, setCropBusy] = useState(false);
  const [cropMsg, setCropMsg] = useState("");

  // ---- P1: tìm trong sách ----
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchDone, setSearchDone] = useState(0);
  const [searchTotal, setSearchTotal] = useState(0);
  const searchAbortRef = useRef<AbortController | null>(null);
  const [pendingMark, setPendingMark] = useState<{ page: number; query: string } | null>(null);

  // ---- P1: gạch chân (chọn chữ trong chương) ----
  const [pendingSelection, setPendingSelection] = useState<{
    start: number;
    end: number;
    text: string;
    page: number;
  } | null>(null);
  const [hlColor, setHlColor] = useState<string>("yellow");
  const [hlNote, setHlNote] = useState("");

  // ---- P2: đọc thành tiếng (TTS) + từ điển ----
  const [ttsState, setTtsState] = useState<TtsState>("idle");
  const [ttsRate, setTtsRate] = useState(1);
  const [ttsVoiceURI, setTtsVoiceURI] = useState<string | null>(() => {
    try {
      return localStorage.getItem("mio-tts-voice");
    } catch {
      return null;
    }
  });
  const [ttsVoices, setTtsVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [ttsMsg, setTtsMsg] = useState("");
  const [dictOpen, setDictOpen] = useState(false);
  const [dictWord, setDictWord] = useState("");
  const ttsRef = useRef<TtsEngine | null>(null);
  const ttsPageRef = useRef(-1);
  const ttsEndRef = useRef(0);
  /** true trong lúc TTS tự lật trang (để lật trang không dừng TTS). */
  const ttsAutoRef = useRef(false);
  const startTtsRef = useRef<(page?: number) => Promise<void>>(async () => {});
  const stopTtsRef = useRef<() => void>(() => {});

  const cacheRef = useRef(new Map<number, ReaderPage>());
  // v0.3.10: trang nào đã giải mã xong (xem decodeImages) — lookahead
  // giải mã trước spread kề trong lúc rảnh, lúc bấm lật thì decodeImages
  // bỏ qua hết (không tạo lại Image, không giải mã lại) nên tween không
  // còn việc nặng giữa chừng. Trang chỉ vào tập này sau khi decode
  // thành công; nội dung trang ổn định trong 1 lần mở sách nên không
  // cần dọn (mở sách khác thì component mount lại, ref reset).
  const decodedRef = useRef(new Set<number>());
  // Giữ tối đa 24 bitmap đã giải mã (LRU): phủ dư spread hiện tại + 2 spread
  // tới + 2 spread lui + mặt lá, đảm bảo mount <img> vẽ ngay trong 0ms.
  const warmImagesRef = useRef(new WarmImageCache(24));
  const pendingRef = useRef(new PendingMap());
  const busyRef = useRef(false);
  /** Đích của cú lật tự động đang bay (null nếu đang nghỉ hoặc đang kéo tay).
   *  Cho phép bấm phím/nút liên tiếp mà không rơi phím: cú đang bay đáp ngay
   *  để cú kế tiếp nối vào mượt mà. */
  const animTargetRef = useRef<number | null>(null);
  const spreadRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const [curl, setCurlState] = useState<CurlState | null>(null);
  const curlRef = useRef<CurlState | null>(null);
  const leafRef = useRef<CurlLeafHandle | null>(null);
  const leafFacesRef = useRef<{ front: ReactNode; back: ReactNode } | null>(null);
  const [, setLeafFaceTick] = useState(0);
  const cancelTweenRef = useRef<(() => void) | null>(null);
  const pointRafRef = useRef(0);
  const pendingPointRef = useRef<Pt | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const pendingDragRef = useRef<PendingDrag | null>(null);
  const latestClientRef = useRef({ x: 0, y: 0 });
  const dragMountingRef = useRef(false);
  const panRef = useRef<{ x: number; y: number; sl: number; st: number } | null>(null);
  const thumbCacheRef = useRef(new ThumbCache(60));
  const settingsSavedRef = useRef(false);
  const controlsVisibleRef = useRef(controlsVisible);
  controlsVisibleRef.current = controlsVisible;

  // ---- v0.2.0: toàn màn hình "chìm" (tránh re-render khi đang lật) ----
  const pokeControls = useCallback(() => {
    if (!controlsVisibleRef.current) {
      controlsVisibleRef.current = true;
      setControlsVisible(true);
    }
    if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current);
    const scheduleHide = () => {
      idleTimerRef.current = window.setTimeout(() => {
        if (busyRef.current) {
          scheduleHide();
          return;
        }
        controlsVisibleRef.current = false;
        setControlsVisible(false);
      }, 2500);
    };
    scheduleHide();
  }, []);
  // Cử động chuột thì hiện cụm nút nổi, để yên ~2.5s thì tự ẩn.
  useEffect(() => {
    if (!immersive) return;
    pokeControls();
    window.addEventListener("mousemove", pokeControls);
    return () => {
      window.removeEventListener("mousemove", pokeControls);
      if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current);
    };
  }, [immersive, pokeControls]);
  // Ẩn cả header của App (nằm ngoài Reader) khi đang đọc chìm.
  useEffect(() => {
    document.body.classList.toggle("immersive-reading", immersive);
    return () => {
      document.body.classList.remove("immersive-reading");
      // Đóng sách khi đang ở fullscreen thật thì thoát fullscreen luôn.
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => {});
      }
    };
  }, [immersive]);
  // Người đọc bấm Esc trong fullscreen thật: trình duyệt tự thoát
  // fullscreen -> đồng bộ tắt luôn chế độ chìm.
  useEffect(() => {
    const onFs = () => {
      if (!document.fullscreenElement) setImmersive(false);
    };
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  const enterImmersive = useCallback(async () => {
    setImmersive(true);
    setControlsVisible(true);
    try {
      // WebView2 thường cho fullscreen; nếu bị chặn thì catch bên dưới
      // và CSS vẫn ẩn hết chrome — đọc chìm không phụ thuộc API này.
      await document.documentElement.requestFullscreen();
    } catch {
      // Fallback: chỉ ẩn chrome bằng CSS, vẫn đọc toàn màn hình.
    }
  }, []);
  const exitImmersive = useCallback(async () => {
    setImmersive(false);
    setSheet(null);
    if (document.fullscreenElement) {
      try {
        await document.exitFullscreen();
      } catch {
        // Kệ, đã tắt chế độ chìm bằng CSS rồi.
      }
    }
  }, []);

  // Nạp cache ban đầu từ trang đã nạp sẵn (đồng bộ trong lần render đầu để
  // nhận diện đúng MOBI/EPUB dạng truyện ảnh ngay từ khung hình đầu tiên).
  const seededCacheRef = useRef(false);
  if (!seededCacheRef.current) {
    seededCacheRef.current = true;
    initialPages.forEach((p, i) => {
      if (p) cacheRef.current.set(i, p);
    });
  }

  // `cur` = trang đầu tiên theo thứ tự đọc của spread đang mở.
  const cur = Math.min(spread, Math.max(0, total - 1));
  const curRef = useRef(cur);
  curRef.current = cur;
  // Trang ở mỗi bên của spread hiện tại (RTL: trang đọc trước nằm bên
  // PHẢI, trang sau bên TRÁI).
  const sampledPages: ReaderPage[] = [];
  if (cacheVersion >= 0) {
    for (const p of cacheRef.current.values()) {
      sampledPages.push(p);
      if (sampledPages.length >= 6) break;
    }
  }
  const isFullPageImageBook = isImageBookPages(format, sampledPages);
  // v0.3.23: sach chu o che do lat trang that (khong phai sach toan anh).
  const pagedActive = isTextBook && textMode === "paged" && !isFullPageImageBook;
  const pagedRef = useRef(pagedActive);
  pagedRef.current = pagedActive;
  const curSides = pagedActive
    ? { left: cur, right: cur }
    : spreadSides(cur, twoPage, rtl, total);
  // v0.3.8: nền hiển thị trong lúc lật tính sẵn cho đúng cú lật đó
  // (curl.base — mô hình bản web) và dọn cùng lúc với lá; không lật
  // thì nền bằng spread hiện tại. Trước đây dùng curlTarget toàn cục
  // (spread đích) nên nền không gắn với cú lật cụ thể.
  const shownSides = curl ? curl.base : curSides;
  const left = shownSides.left !== null ? cacheRef.current.get(shownSides.left) : undefined;
  const right = shownSides.right !== null ? cacheRef.current.get(shownSides.right) : undefined;
  const leftIndex = shownSides.left;
  const rightIndex = shownSides.right;
  // Spread trước và sau theo chiều đọc (để nạp trước + tắt nút mép đúng chiều).
  const prevSpread = nextSpreadStart(cur, -1, twoPage, rtl, total);
  const nextSpread = nextSpreadStart(cur, 1, twoPage, rtl, total);

  // Nhận diện truyện tranh HOẶC MOBI/EPUB có các trang là ảnh toàn trang (manga).
  // cacheVersion đảm bảo đánh giá lại khi các trang mẫu đầu tiên vừa nạp xong.
  const showDirectionChoice = isComic || isFullPageImageBook;

  // Hỏi chiều đọc đúng 1 lần khi mở sách manga/truyện ảnh chưa từng lưu chiều đọc.
  const directionPromptAskedRef = useRef(initialSettings?.rtl !== undefined);
  const [directionPromptOpen, setDirectionPromptOpen] = useState(
    () => initialSettings?.rtl === undefined && showDirectionChoice,
  );
  useEffect(() => {
    if (!directionPromptAskedRef.current && showDirectionChoice) {
      directionPromptAskedRef.current = true;
      setDirectionPromptOpen(true);
    }
  }, [showDirectionChoice]);

  // ---- Đo kích thước để tính zoom/fit ----
  // Trang ảnh thì mỗi slot ôm đúng tỉ lệ ảnh (v0.3.4, xem noteAspect):
  // rộng = tỉ lệ * chiều cao spread; chưa biết tỉ lệ thì tạm 0.72 (tỉ lệ
  // truyện tranh thường gặp), ảnh nạp xong sẽ chỉnh lại đúng tỉ lệ thật.
  // Sách chữ giữ chia đôi như cũ (chữ tự chảy đầy slot).
  // v0.3.7: toán sizing nằm ở lib/layout (computeSpreadLayout) để test
  // số được — công thức giữ nguyên v0.3.4.
  // v0.3.8: kích thước slot theo spread HIỆN TẠI (curSides), không theo
  // nền đang lật — nền có thể hiện trang đích (tỉ lệ khác) nhưng slot
  // không được đổi rộng giữa chừng, lá sẽ rách khỏi cell.
  const curLeft = curSides.left !== null ? cacheRef.current.get(curSides.left) : undefined;
  const curRight = curSides.right !== null ? cacheRef.current.get(curSides.right) : undefined;
  const curLeftIsImg = Boolean(
    curLeft && (curLeft.isImage || isFullPageImageHtml(curLeft.content)),
  );
  const curRightIsImg = Boolean(
    curRight && (curRight.isImage || isFullPageImageHtml(curRight.content)),
  );
  const useAspectSlots = !pagedActive && Boolean(curLeftIsImg || curRightIsImg || showDirectionChoice);
  const leftAspect =
    curSides.left !== null ? (aspectRef.current.get(curSides.left) ?? 0.72) : null;
  const rightAspect =
    curSides.right !== null ? (aspectRef.current.get(curSides.right) ?? 0.72) : null;
  const layout = computeSpreadLayout({
    vpW: vpSize.w,
    vpH: vpSize.h,
    baseH,
    leftAspect,
    rightAspect,
    twoPage,
    useAspectSlots,
    fit,
    zoom,
  });
  const { naturalW, fitScale, scale, leftSlotW, rightSlotW } = layout;
  const zoomedBeyondFit = zoom > 1.02;

  // ---- v0.3.23: do so trang con cua 1 chuong sach chu ----
  // Slot sach chu chia deu naturalW; khung chu = slot tru le 34px moi ben,
  // cao = baseH tru le tren/duoi. Phan tu do an dung dung typography +
  // khung do, noi dung chay CSS columns nhu trang that.
  const textSlotW = twoPage ? naturalW / 2 : naturalW;
  const contentW = textContentW(textSlotW);
  const contentH = textContentH(baseH);
  const measureKey = `${fontId}|${fontSize}|${lineHeight}|${contentW}|${contentH}`;
  // v0.3.26: đo chương theo đoạn. Mỗi đoạn ~4 trang con, đo với spacer
  // cao đúng phần cột đoạn trước đã chiếm -> dòng chảy cột liên tục như
  // dựng cả chương, nhưng mặt trang/lá lật chỉ dựng đoạn đang đọc.
  const getSegmentPlan = useCallback(
    (chapter: number): SegmentPlan | null => {
      const page = cacheRef.current.get(chapter);
      if (!page || page.isImage || typeof document === "undefined") return null;
      const key = `${chapter}|${measureKey}|${page.content.length}`;
      const hit = planCacheRef.current.get(key);
      if (hit) return hit;
      const charsPerSub = Math.max(
        400,
        (contentW / (fontSize * 0.52)) * (contentH / (fontSize * lineHeight)),
      );
      const rawSegments = splitChapterSegments(page.content, charsPerSub * 4);
      const host = spreadRef.current ?? document.body;
      const el = document.createElement("div");
      el.className = "epub-measurer";
      el.style.width = `${contentW}px`;
      el.style.height = `${contentH}px`;
      el.style.fontFamily = fontById(fontId).family;
      el.style.fontSize = `${fontSize}px`;
      el.style.lineHeight = String(lineHeight);
      el.style.setProperty("--text-content-h", `${contentH}px`);
      const cols = document.createElement("div");
      cols.style.height = "100%";
      cols.style.columnWidth = `${contentW}px`;
      cols.style.columnGap = `${TEXT_COL_GAP}px`;
      cols.style.columnFill = "auto";
      el.appendChild(cols);
      host.appendChild(el);
      const segments: SegmentPlan["segments"] = [];
      let startSub = 0;
      let spacerH = 0;
      for (const seg of rawSegments) {
        cols.innerHTML =
          (spacerH > 0
            ? `<div style="height:${spacerH}px" aria-hidden="true"></div>`
            : "") + seg.html;
        const touched = subCountFromScrollWidth(cols.scrollWidth, contentW);
        // Phần cột cuối đoạn này chiếm: đáy nút chữ cuối trong cột của nó.
        let endFill = 0;
        const walker = document.createTreeWalker(cols, NodeFilter.SHOW_TEXT);
        let lastText: Text | null = null;
        let n: Node | null;
        while ((n = walker.nextNode()) !== null) {
          if ((n as Text).data.trim().length > 0) lastText = n as Text;
        }
        if (lastText) {
          const range = document.createRange();
          range.selectNodeContents(lastText);
          const rects = range.getClientRects();
          const last = rects[rects.length - 1];
          if (last) {
            const colsRect = cols.getBoundingClientRect();
            endFill = Math.min(contentH, Math.max(0, last.bottom - colsRect.top));
          }
        }
        segments.push({ ...seg, spacerH, startSub, cols: touched });
        if (endFill >= contentH - 2 || endFill === 0) {
          startSub = startSub + touched;
          spacerH = 0;
        } else {
          // Cột cuối dùng chung với đoạn sau.
          startSub = startSub + touched - 1;
          spacerH = endFill;
        }
      }
      el.remove();
      const lastSeg = segments[segments.length - 1];
      const totalSubs = lastSeg
        ? lastSeg.startSub + Math.max(1, lastSeg.cols)
        : 1;
      const plan: SegmentPlan = { segments, totalSubs: Math.max(1, totalSubs) };
      if (planCacheRef.current.size > 24) planCacheRef.current.clear();
      planCacheRef.current.set(key, plan);
      countsCacheRef.current.set(`${chapter}|${measureKey}`, plan.totalSubs);
      return plan;
    },
    [measureKey, contentW, contentH, fontId, fontSize, lineHeight],
  );
  const getSegmentPlanRef = useRef(getSegmentPlan);
  getSegmentPlanRef.current = getSegmentPlan;

  const measureChapter = useCallback(
    (chapter: number): number | null => {
      const hit = countsCacheRef.current.get(`${chapter}|${measureKey}`);
      if (hit !== undefined) return hit;
      return getSegmentPlan(chapter)?.totalSubs ?? null;
    },
    [measureKey, getSegmentPlan],
  );

  // Font dong goi nap xong thi do lai (do luc font chua nap se sai so cot).
  useEffect(() => {
    let alive = true;
    const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
    if (!fonts) return;
    void fonts
      .load(`16px "${fontById(fontId).label}"`)
      .catch(() => {})
      .then(() => fonts.ready)
      .then(() => {
        if (!alive) return;
        countsCacheRef.current.clear();
        planCacheRef.current.clear();
        setMeasureTick((t) => t + 1);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [fontId]);

  // Do chuong hien tai + dat trang con: dich cho san (nhay chuong) thang,
  // con lai theo frac da nho (mo lai / doi font / co chu / cua so).
  useEffect(() => {
    if (!pagedActive) return;
    let alive = true;
    void (async () => {
      await ensure([cur - 1, cur, cur + 1]);
      if (!alive || busyRef.current) return;
      const count = measureChapter(cur);
      if (count === null) return;
      const step = pageStep(twoPage);
      const pending = pendingLandingRef.current;
      let sub: number;
      if (pending && pending.chapter === cur) {
        sub =
          pending.sub === "last"
            ? lastSpreadStart(count, step)
            : alignSub(pending.sub, count, step);
        pendingLandingRef.current = null;
      } else {
        sub = subFromFrac(fracRef.current, count, step);
      }
      subRef.current = sub;
      subCountRef.current = count;
      fracRef.current = fracOfSub(sub, count);
      setSubPage(sub);
      setSubCount(count);
      setTextPos({ chapter: cur, frac: fracRef.current });
    })();
    return () => {
      alive = false;
    };
    // ensure/measureChapter on dinh theo deps cua chung; cacheVersion de
    // do lai khi chuong vua nap xong.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pagedActive, cur, twoPage, measureKey, measureTick, cacheVersion]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const readVp = () => {
      const cs = getComputedStyle(el);
      const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
      const w = Math.max(1, Math.floor(el.clientWidth - padX));
      const h = Math.max(1, Math.floor(el.clientHeight - padY));
      setVpSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    const ro = new ResizeObserver(readVp);
    ro.observe(el);
    readVp();
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const el = spreadRef.current;
    if (!el) return;
    const readBaseH = () => {
      const h = Math.round(el.offsetHeight);
      if (h > 0) setBaseH((prev) => (Math.abs(prev - h) < 1 ? prev : h));
    };
    const ro = new ResizeObserver(readBaseH);
    ro.observe(el);
    readBaseH();
    return () => ro.disconnect();
  }, []);

  // v0.3.6: chặn bôi đen / kéo-thả native ngay tại sự kiện (truyện tranh)
  // — lớp chặn thứ 2 sau CSS user-select:none. React không có prop
  // onSelectStart cho div nên gắn trực tiếp. Sách chữ không chặn để vẫn
  // bôi đen làm gạch chân / tra từ được.
  useEffect(() => {
    const el = spreadRef.current;
    if (!el || !useAspectSlots) return;
    const block = (e: Event) => e.preventDefault();
    el.addEventListener("selectstart", block);
    el.addEventListener("dragstart", block);
    return () => {
      el.removeEventListener("selectstart", block);
      el.removeEventListener("dragstart", block);
    };
  }, [useAspectSlots]);

  // Ctrl + lăn chuột để zoom (listener không passive để chặn cuộn mặc định).
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const h = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      setZoom((z) => clampZoom(z * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
    };
    el.addEventListener("wheel", h, { passive: false });
    return () => el.removeEventListener("wheel", h);
  }, []);

  // ---- Nạp bookmarks + highlights của cuốn này ----
  const refreshBookmarks = useCallback(async () => {
    try {
      setBookmarks(dedupeBookmarks(await api.bookmarksList(bookId)));
    } catch {
      // v0.3.25: không nuốt lỗi thành danh sách rỗng nữa (lỗi book_id
      // từng làm đánh dấu "mất" âm thầm) — báo rõ, đọc vẫn tiếp tục.
      showToast("Không đọc được danh sách đánh dấu.");
    }
  }, [bookId, showToast]);
  const refreshHighlights = useCallback(async () => {
    try {
      setHighlights(await api.highlightsList(bookId));
    } catch {
      showToast("Không đọc được danh sách gạch chân.");
    }
  }, [bookId, showToast]);
  useEffect(() => {
    void refreshBookmarks();
    void refreshHighlights();
  }, [refreshBookmarks, refreshHighlights]);

  // v0.3.26: theo dõi vị trí cuộn trong chương (đánh dấu chế độ cuộn).
  useEffect(() => {
    const el = spreadRef.current;
    if (!el) return;
    const onScroll = (e: Event) => {
      const t = e.target as HTMLElement;
      if (!t.classList?.contains("epub-page")) return;
      const max = t.scrollHeight - t.clientHeight;
      setScrollFrac(max > 0 ? Math.min(1, Math.max(0, t.scrollTop / max)) : 0);
    };
    el.addEventListener("scroll", onScroll, true);
    return () => el.removeEventListener("scroll", onScroll, true);
  }, [cur, pagedActive]);

  // ---- Lưu cài đặt riêng cuốn này (zoom/fit/crop/2-trang/manga/chữ/nền) ----
  const persistSettingsNow = useCallback(
    (overrides: Partial<ReaderSettings> = {}) => {
      void api
        .bookSettingsSave(
          settingsKey,
          JSON.stringify({
            zoom,
            fit,
            crop,
            twoPage,
            rtl,
            fontSize,
            lineHeight,
            fontId,
            textMode,
            textPos: textPos ?? undefined,
            pageTheme,
            ...overrides,
          }),
        )
        .catch(() => {});
    },
    [settingsKey, zoom, fit, crop, twoPage, rtl, fontSize, lineHeight, fontId, textMode, textPos, pageTheme],
  );

  useEffect(() => {
    if (!settingsSavedRef.current) {
      settingsSavedRef.current = true;
      return;
    }
    const t = setTimeout(() => {
      persistSettingsNow();
    }, 500);
    return () => clearTimeout(t);
  }, [persistSettingsNow]);

  // v0.3.8: nạp trang, dedup bằng PendingMap (bản web: pendingRef) —
  // trang đang inflight thì caller chờ đúng promise đó thay vì tiến
  // hành với trang trống. Trước đây ensure bỏ qua trang inflight rồi
  // trả về ngay, nên flip commit trong khi trang đích chưa có trong
  // cache, nhãn đổi trước còn ảnh cũ giải mã xong sau thì hiện sai.
  /** Giữ cửa sổ cache gọn (~72 trang quanh vị trí đang đọc) để đọc suốt
   *  CBZ 2.000 trang hay MOBI 20.000 trang không phình RAM vô hạn. */
  const pruneCacheAround = useCallback((center: number) => {
    const map = cacheRef.current;
    if (map.size <= 72) return;
    for (const k of map.keys()) {
      if (Math.abs(k - center) > 28) {
        map.delete(k);
        decodedRef.current.delete(k);
      }
      if (map.size <= 56) break;
    }
  }, []);

  const ensure = useCallback(
    async (indices: number[]): Promise<void> => {
      let started = false;
      const jobs: Promise<void>[] = [];
      for (const i of indices) {
        if (i < 0 || i >= total) continue;
        if (cacheRef.current.has(i)) continue;
        const pending = pendingRef.current.get(i);
        if (pending) {
          jobs.push(pending);
          continue;
        }
        started = true;
        failedPagesRef.current.delete(i);
        jobs.push(
          pendingRef.current.start(i, async () => {
            try {
              const p = await loadPage(i);
              if (!p || !p.content || (p.isImage && p.content.trim().length === 0)) {
                throw new Error("Trang trống sau khi kết xuất.");
              }
              failedPagesRef.current.delete(i);
              cacheRef.current.set(i, p);
            } catch (err) {
              // Không bao giờ cache trang lỗi/trắng là đã hoàn tất; ghi nhận
              // lỗi để tự thử lại rồi hiện trạng thái "Thử lại" cho người đọc.
              const msg = err instanceof Error ? err.message : String(err);
              failedPagesRef.current.set(i, msg || "Không thể hiển thị trang này.");
            }
          }),
        );
      }
      if (jobs.length === 0) return;
      await Promise.all(jobs);
      pruneCacheAround(curRef.current);
      if (started) {
        if (busyRef.current) {
          cacheDirtyRef.current = true;
        } else {
          setCacheVersion((v) => v + 1);
        }
      }
    },
    [loadPage, total, pruneCacheAround],
  );

  // Giải mã trước cả trang ảnh thuần (CBZ/CBR/PDF) LẪN ảnh nhúng trong HTML
  // (MOBI/EPUB `<img src="mio-page://...">`) vào chung WarmImageCache(24) để
  // mọi cú lật vẽ bitmap ngay lập tức mà không bao giờ đợi decode giữa cú lật.
  const decodeImages = useCallback(
    async (indices: number[], pages: (ReaderPage | undefined)[]) => {
      await Promise.all(
        pages.map(async (p, k) => {
          if (!p) return;
          const idx = indices[k]!;
          const urls = extractPageImageUrls(p);
          if (urls.length === 0) {
            decodedRef.current.add(idx);
            return;
          }
          if (
            decodedRef.current.has(idx) &&
            urls.every((u) => warmImagesRef.current.has(u))
          ) {
            return;
          }
          let allOk = true;
          await Promise.all(
            urls.map(async (url, uIdx) => {
              if (warmImagesRef.current.has(url)) return;
              try {
                const img = new Image();
                img.decoding = "async";
                img.src = url;
                await img.decode();
                warmImagesRef.current.add(url, img);
                if (uIdx === 0 && (p.isImage || isFullPageImageHtml(p.content))) {
                  noteAspect(idx, img.naturalWidth, img.naturalHeight);
                }
              } catch {
                // Nếu URL protocol lỗi và trang ảnh thuần có fallback (cbz_page),
                // nạp fallback vào cache + warm bitmap để không nháy đen/trống.
                if (p.isImage && uIdx === 0 && p.fallback) {
                  try {
                    const dataUrl = await p.fallback();
                    if (dataUrl) {
                      const upgraded: ReaderPage = {
                        ...p,
                        content: dataUrl,
                        fallback: undefined,
                      };
                      cacheRef.current.set(idx, upgraded);
                      const img2 = new Image();
                      img2.decoding = "async";
                      img2.src = dataUrl;
                      await img2.decode();
                      warmImagesRef.current.add(dataUrl, img2);
                      noteAspect(idx, img2.naturalWidth, img2.naturalHeight);
                      return;
                    }
                  } catch {
                    // Giữ slot nền trắng giấy, không chặn cú lật.
                  }
                }
                allOk = false;
              }
            }),
          );
          if (allOk) decodedRef.current.add(idx);
        }),
      );
    },
    [noteAspect],
  );

  // Nạp + giải mã ngay spread hiện tại và spread kế tiếp (kể cả ảnh nhúng MOBI/EPUB).
  useEffect(() => {
    const pages: number[] = [];
    if (curSides.left !== null) pages.push(curSides.left);
    if (curSides.right !== null) pages.push(curSides.right);
    if (nextSpread !== null) {
      const ns = spreadSides(nextSpread, twoPage, rtl, total);
      if (ns.left !== null) pages.push(ns.left);
      if (ns.right !== null) pages.push(ns.right);
    }
    const uniq = [...new Set(pages)].filter((p) => p >= 0 && p < total);
    if (uniq.length === 0) return;
    void (async () => {
      try {
        await ensure(uniq);
        await decodeImages(
          uniq,
          uniq.map((p) => cacheRef.current.get(p)),
        );
      } catch {
        // Bỏ qua — giữ slot nền trắng giấy.
      }
    })();
  }, [cur, curSides.left, curSides.right, nextSpread, twoPage, rtl, total, ensure, decodeImages]);

  const retryPage = useCallback(
    (pageIndex: number) => {
      cacheRef.current.delete(pageIndex);
      decodedRef.current.delete(pageIndex);
      failedPagesRef.current.delete(pageIndex);
      setCacheVersion((v) => v + 1);
      void (async () => {
        try {
          await ensure([pageIndex]);
          const loaded = cacheRef.current.get(pageIndex);
          if (loaded) await decodeImages([pageIndex], [loaded]);
        } catch {
          // Lỗi sẽ được ensure ghi vào failedPagesRef để hiện nút thử lại.
        }
      })();
    },
    [ensure, decodeImages],
  );

  const retryStateRef = useRef({ cur: -1, count: 0 });
  useEffect(() => {
    if (retryStateRef.current.cur !== cur) {
      retryStateRef.current = { cur, count: 0 };
    }
    const t = setTimeout(() => {
      const pages: number[] = [];
      if (curSides.left !== null) pages.push(curSides.left);
      if (curSides.right !== null) pages.push(curSides.right);
      if (nextSpread !== null) {
        const ns = spreadSides(nextSpread, twoPage, rtl, total);
        if (ns.left !== null) pages.push(ns.left);
        if (ns.right !== null) pages.push(ns.right);
      }
      const missing = [...new Set(pages)].filter(
        (p) => p >= 0 && p < total && !cacheRef.current.has(p) && !pendingRef.current.has(p),
      );
      if (missing.length > 0 && retryStateRef.current.count < 2) {
        retryStateRef.current.count++;
        void (async () => {
          await ensure(missing);
          await decodeImages(
            missing,
            missing.map((p) => cacheRef.current.get(p)),
          );
        })();
      }
    }, 650);
    return () => clearTimeout(t);
  }, [cur, curSides.left, curSides.right, nextSpread, twoPage, rtl, total, cacheVersion, ensure, decodeImages]);

  // Vẽ lại gạch chân + xóa đánh dấu tìm cũ mỗi khi đổi trang.
  useEffect(() => {
    const spreadEl = spreadRef.current;
    if (!spreadEl || !isTextBook) return;
    spreadEl.querySelectorAll(".epub-page").forEach((el) => {
      const pageIdx = Number((el as HTMLElement).dataset.page ?? NaN);
      if (Number.isNaN(pageIdx)) return;
      if (!pendingMark || pendingMark.page !== pageIdx) {
        clearSearchHit(el as HTMLElement);
      }
      // v0.3.26: mặt trang chỉ chứa 1 đoạn chương — offset gạch chân
      // tuyệt đối phải trừ điểm bắt đầu text của đoạn đang dựng.
      const segStart = Number((el as HTMLElement).dataset.segTextStart ?? 0);
      const segLen = Number((el as HTMLElement).dataset.segTextLen ?? NaN);
      applyHighlights(
        el as HTMLElement,
        highlights
          .filter(
            (h) =>
              h.page === pageIdx &&
              h.end_off > segStart &&
              (Number.isNaN(segLen) || h.start_off < segStart + segLen),
          )
          .map((h) => ({
            ...h,
            start_off: Math.max(0, h.start_off - segStart),
            end_off: Math.max(0, h.end_off - segStart),
          })),
      );
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cur, isTextBook, highlights, subPage, pagedActive]);

  // LOOKAHEAD chủ động (50ms sau khi yên): nạp + giải mã trước spread hiện tại
  // + 2 spread tới + 1 spread lui (cả trang ảnh thuần lẫn ảnh trong HTML MOBI/EPUB)
  // vào WarmImageCache(24), không bao giờ đợi decode giữa cú lật.
  useEffect(() => {
    const t = window.setTimeout(() => {
      if (busyRef.current) return;
      const baseAhead = lookaheadPages(cur, twoPage, rtl, total);
      const extra: number[] = [];
      if (curSides.left !== null) extra.push(curSides.left);
      if (curSides.right !== null) extra.push(curSides.right);
      extra.push(...baseAhead);
      const next1 = nextSpreadStart(cur, 1, twoPage, rtl, total);
      const next2 = next1 !== null ? nextSpreadStart(next1, 1, twoPage, rtl, total) : null;
      if (next2 !== null) {
        const s2 = spreadSides(next2, twoPage, rtl, total);
        if (s2.left !== null) extra.push(s2.left);
        if (s2.right !== null) extra.push(s2.right);
      }
      const pages = [...new Set(extra)].filter((p) => p >= 0 && p < total);
      if (pages.length === 0) return;
      void (async () => {
        try {
          await ensure(pages);
          await decodeImages(
            pages,
            pages.map((p) => cacheRef.current.get(p)),
          );
          // v0.3.25: đo sẵn số trang con chương kế/trước lúc rảnh để
          // lật qua biên chương không phải đo (dựng DOM + layout cả
          // chương) ngay trong cú lật.
          if (pagedRef.current && !busyRef.current) {
            measureChapter(cur + 1);
            measureChapter(cur - 1);
          }
        } catch {
          // Bỏ qua.
        }
      })();
    }, 50);
    return () => window.clearTimeout(t);
  }, [cur, curSides.left, curSides.right, nextSpread, total, twoPage, rtl, ensure, decodeImages, measureChapter]);

  // v0.3.9: chờ 1 promise nhưng tối đa `ms` — quá hạn thì tiếp tục với
  // trang placeholder thay vì treo mãi (vd Rust invoke treo, img.decode
  // treo). Lần nạp gốc vẫn chạy nền và điền cache khi xong; effect thử
  // lại sẽ hiện trang khi nạp được.
  const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T | null> =>
    Promise.race([
      p,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
    ]);

  // Nhảy tới 1 trang bất kỳ (bookmark / highlight / lưới / tìm).
  // v0.3.8: chờ nạp + giải mã xong mới đổi spread — trước đây nhảy
  // ngay (void ensure) nên nhãn đổi trước, ảnh về sau (lệch nhãn/ảnh).
  // decodeImages phải khai báo trước jumpTo (jumpTo dùng nó).
  // v0.3.9: hủy lá đang lật trước (trước đây nhảy giữa lúc lật để lại
  // curl.base cũ hiển thị trong khi cur đã đổi — nhãn 1 mà ảnh là
  // spread cuối), và chờ tối đa 8s rồi nhảy tiếp với placeholder.
  const jumpTo = useCallback(
    async (page: number) => {
      // Lật tay thì dừng TTS (trừ lúc TTS tự lật sang trang sau).
      if (!ttsAutoRef.current) stopTtsRef.current();
      cancelFlip();
      const n = Math.max(0, Math.min(total - 1, page));
      const pages = [n, n + 1];
      await withTimeout(
        (async () => {
          await ensure(pages);
          await decodeImages(
            pages,
            pages.map((p) => cacheRef.current.get(p)),
          );
        })(),
        8000,
      );
      if (pagedRef.current) {
        // Nhay chuong o che do lat trang: dap dau chuong (tim/gach chan
        // se chinh trang con sau khi danh dau hien ra).
        pendingLandingRef.current = { chapter: n, sub: 0 };
        fracRef.current = 0;
        subRef.current = 0;
        setSubPage(0);
        setSpread(n);
      } else {
        setSpread(spreadStartForPage(n, twoPage, rtl, total));
      }
      onProgress(n, total);
      setSheet(null);
    },
    // cancelFlip không nằm trong deps vì khai báo sau jumpTo (TDZ) —
    // nhưng nó ổn định (deps của nó đều ổn định: stopTween,
    // cancelPendingPoint, setCurl) nên closure không bị cũ.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [total, twoPage, rtl, ensure, decodeImages, onProgress],
  );

  // App yêu cầu nhảy tới kết quả tìm PDF: nạp lại trang đó (đã có highlight
  // vàng do App bật qua loadPage) rồi nhảy tới.
  useEffect(() => {
    if (!jumpRequest) return;
    const page = jumpRequest.page;
    cacheRef.current.delete(page);
    // Buộc nạp lại trang đó (bỏ cả lần nạp đang chờ — lần nạp cũ
    // không có highlight vàng của kết quả tìm).
    pendingRef.current.delete(page);
    void ensure([page, page + 1]).then(() => {
      jumpTo(page);
      if (jumpRequest.query) setPendingMark({ page, query: jumpRequest.query });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpRequest]);

  // Đánh dấu lần xuất hiện đầu tiên của từ tìm trong trang vừa nhảy tới.
  // v0.3.23: dua trang con chua 1 dau (tim kiem/gach chan/TTS) vao tam
  // nhin o che do lat trang: do vi tri dau trong .epub-cols -> cot nao.
  const locateMarkSub = useCallback(
    (mark: HTMLElement) => {
      const cols = mark.closest(".epub-cols") as HTMLElement | null;
      if (!cols) return;
      const colsRect = cols.getBoundingClientRect();
      const markRect = mark.getBoundingClientRect();
      const absX = (markRect.left - colsRect.left) / (scale || 1);
      const count = measureChapter(curRef.current) ?? subCountRef.current;
      // v0.3.26: cột trong cửa sổ đoạn -> cộng trang con đầu cửa sổ.
      const winStart = Number(
        (mark.closest(".epub-page") as HTMLElement | null)?.dataset.winStartSub ?? 0,
      );
      const sub = alignSub(
        winStart + Math.round(absX / colStride(contentW)),
        count,
        pageStep(twoPage),
      );
      subRef.current = sub;
      subCountRef.current = count;
      fracRef.current = fracOfSub(sub, count);
      setSubPage(sub);
      setSubCount(count);
      setTextPos({ chapter: curRef.current, frac: fracRef.current });
    },
    [scale, contentW, measureChapter, twoPage],
  );
  const locateMarkSubRef = useRef(locateMarkSub);
  locateMarkSubRef.current = locateMarkSub;

  // v0.3.26: dấu tìm/gạch chân có thể nằm ở đoạn chưa dựng — nhảy tới
  // đoạn chứa nó trước, effect mark chạy lại sau khi mặt trang đổi đoạn.
  const jumpToSegmentForOffset = useCallback(
    (chapter: number, offset: number): boolean => {
      const plan = getSegmentPlanRef.current(chapter);
      if (!plan || plan.segments.length <= 1) return false;
      const idx = segmentIndexForTextOffset(plan, offset);
      const seg = plan.segments[idx];
      const step = pageStep(twoPage);
      const sub = alignSub(seg.startSub, plan.totalSubs, step);
      if (sub === subRef.current) return false;
      subRef.current = sub;
      subCountRef.current = plan.totalSubs;
      fracRef.current = fracOfSub(sub, plan.totalSubs);
      setSubPage(sub);
      setSubCount(plan.totalSubs);
      return true;
    },
    [twoPage],
  );

  // Nhay toi gach chan o che do lat trang: cho mark hien ra roi dinh vi cot.
  const [pendingHighlightId, setPendingHighlightId] = useState<number | null>(null);
  useEffect(() => {
    if (pendingHighlightId === null || !pagedActive) return;
    const t = requestAnimationFrame(() => {
      const mark = spreadRef.current?.querySelector(
        `mark.hl[data-id="${pendingHighlightId}"]`,
      ) as HTMLElement | null;
      if (mark) {
        locateMarkSubRef.current(mark);
        setPendingHighlightId(null);
        return;
      }
      const h = highlights.find((x) => x.id === pendingHighlightId);
      if (!h || !jumpToSegmentForOffset(cur, h.start_off)) {
        setPendingHighlightId(null);
      }
      // Đã nhảy đoạn: effect chạy lại nhờ subPage đổi, mark sẽ hiện.
    });
    return () => cancelAnimationFrame(t);
  }, [pendingHighlightId, cur, pagedActive, highlights, subPage, jumpToSegmentForOffset]);

  useEffect(() => {
    if (!pendingMark) return;
    const t = requestAnimationFrame(() => {
      const el = spreadRef.current?.querySelector(
        `.epub-page[data-page="${pendingMark.page}"]`,
      ) as HTMLElement | null;
      if (el) {
        const mark = markSearchHit(el, pendingMark.query);
        if (mark && pagedRef.current) {
          locateMarkSubRef.current(mark);
          setPendingMark(null);
          return;
        }
        if (mark) {
          mark.scrollIntoView({ block: "center" });
          setPendingMark(null);
          return;
        }
        // Chưa thấy trong đoạn đang dựng: tìm offset trong text chương,
        // nhảy đúng đoạn rồi effect chạy lại (subPage đổi).
        if (pagedRef.current) {
          const page = cacheRef.current.get(pendingMark.page);
          const text = page ? stripHtml(page.content) : "";
          const idx = text.toLowerCase().indexOf(pendingMark.query.toLowerCase());
          if (idx >= 0 && jumpToSegmentForOffset(pendingMark.page, idx)) return;
        }
      }
      setPendingMark(null);
    });
    return () => cancelAnimationFrame(t);
  }, [pendingMark, cur, subPage, jumpToSegmentForOffset]);

  // ---- P2: đọc thành tiếng (TTS) ----
  const getTts = useCallback(() => {
    if (!ttsRef.current) ttsRef.current = new TtsEngine();
    return ttsRef.current;
  }, []);

  // Nạp danh sách giọng hệ thống (WebView trả rỗng lúc đầu, có sau sự
  // kiện voiceschanged). Chưa chọn giọng thì ưu tiên giọng Việt, rồi Anh.
  useEffect(() => {
    const eng = getTts();
    if (!eng.supported) return;
    const load = () => {
      const vs = eng.getVoices();
      setTtsVoices(vs);
      if (!ttsVoiceURI && vs.length > 0) {
        const vi = vs.find((v) => v.lang.toLowerCase().startsWith("vi"));
        const en = vs.find((v) => v.lang.toLowerCase().startsWith("en"));
        const pick = vi ?? en;
        if (pick) {
          setTtsVoiceURI(pick.voiceURI);
          try {
            localStorage.setItem("mio-tts-voice", pick.voiceURI);
          } catch {
            // Bỏ qua lỗi lưu.
          }
        }
      }
    };
    load();
    window.speechSynthesis.addEventListener("voiceschanged", load);
    return () => window.speechSynthesis.removeEventListener("voiceschanged", load);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [getTts]);

  // Đóng trình đọc thì dừng đọc ngay (kẻo sách đóng rồi vẫn đọc).
  useEffect(() => () => getTts().stop(), [getTts]);

  const clearTtsMarks = useCallback(() => {
    spreadRef.current?.querySelectorAll(".epub-page").forEach((el) => {
      clearTtsMark(el as HTMLElement);
    });
    ttsEndRef.current = 0;
  }, []);

  const stopTts = useCallback(() => {
    getTts().stop();
    clearTtsMarks();
    setTtsState("idle");
    setTtsMsg("");
  }, [getTts, clearTtsMarks]);

  useEffect(() => {
    stopTtsRef.current = stopTts;
  });

  const getTtsText = useCallback(
    async (page: number): Promise<string | null> => {
      if (format === "pdf") {
        const t = await ttsTextForPage?.(page);
        return t && t.trim() ? t : null;
      }
      const p = cacheRef.current.get(page);
      if (!p || p.isImage) return null;
      const t = stripHtml(p.content);
      return t.trim() ? t : null;
    },
    [format, ttsTextForPage],
  );

  const highlightTtsSentence = useCallback(
    (page: number, sentence: string) => {
      if (!isTextBook) return; // PDF: chỉ đọc tiếng, không tô câu.
      const el = spreadRef.current?.querySelector(
        `.epub-page[data-page="${page}"]`,
      ) as HTMLElement | null;
      if (!el) return;
      const end = markTtsSentence(el, sentence, ttsEndRef.current);
      if (end !== null) ttsEndRef.current = end;
      if (pagedRef.current) {
        const mark = el.querySelector("mark.tts-current") as HTMLElement | null;
        if (mark) locateMarkSubRef.current(mark);
      }
    },
    [isTextBook],
  );

  const startTts = useCallback(
    async (page?: number) => {
      const eng = getTts();
      if (!eng.supported) {
        setTtsMsg("Máy này không có giọng đọc (speechSynthesis) — WebView không hỗ trợ.");
        return;
      }
      const p = page ?? cur;
      await ensure([p, p + 1]);
      const text = await getTtsText(p);
      if (!text) {
        setTtsMsg("Trang này không có chữ để đọc (truyện ảnh hoặc trang trắng) — dừng tại đây.");
        setTtsState("idle");
        return;
      }
      const sentences = splitSentences(text);
      if (sentences.length === 0) {
        setTtsMsg("Trang này không có chữ để đọc.");
        setTtsState("idle");
        return;
      }
      ttsPageRef.current = p;
      ttsEndRef.current = 0;
      eng.voiceURI = ttsVoiceURI;
      eng.rate = ttsRate;
      setTtsState("playing");
      setTtsMsg(`Đang đọc trang ${p + 1}/${total}…`);
      eng.speak(sentences, {
        onSentence: (_i, s) => highlightTtsSentence(p, s),
        onDone: () => {
          // Hết trang: đọc tiếp trang sau theo thứ tự đọc (kể cả trang còn
          // lại trong cùng spread), tới cuối sách thì dừng.
          clearTtsMarks();
          const next = p + 1;
          if (next < total) {
            ttsAutoRef.current = true;
            if (pagedRef.current) {
              pendingLandingRef.current = { chapter: next, sub: 0 };
              fracRef.current = 0;
              subRef.current = 0;
              setSubPage(0);
              setSpread(next);
            } else {
              setSpread(spreadStartForPage(next, twoPage, rtl, total));
            }
            onProgress(next, total);
            setTimeout(() => {
              ttsAutoRef.current = false;
              void startTtsRef.current(next);
            }, 350);
          } else {
            setTtsState("idle");
            setTtsMsg("Đã đọc hết sách.");
          }
        },
        onError: (m) => {
          setTtsMsg(m);
          setTtsState("idle");
        },
      });
    },
    [cur, twoPage, rtl, total, ensure, getTtsText, ttsVoiceURI, ttsRate, highlightTtsSentence, onProgress, getTts, clearTtsMarks],
  );

  useEffect(() => {
    startTtsRef.current = startTts;
  });

  const toggleTtsPause = useCallback(() => {
    const eng = getTts();
    if (ttsState === "playing") {
      eng.pause();
      setTtsState("paused");
    } else if (ttsState === "paused") {
      eng.resume();
      setTtsState("playing");
    }
  }, [ttsState, getTts]);

  /** Bật/tắt đọc thành tiếng: nút 🔊 trên thanh pill, phím T, menu ⋯. */
  const toggleTts = useCallback(() => {
    if (!ttsAvailable) {
      showToast(
        "Đọc thành tiếng chỉ dùng cho sách chữ (EPUB/MOBI) và PDF có lớp chữ — truyện ảnh không có chữ để đọc.",
      );
      return;
    }
    if (ttsState === "playing" || ttsState === "paused") stopTts();
    else void startTts();
  }, [ttsAvailable, ttsState, stopTts, startTts, showToast]);
  const toggleTtsRef = useRef<() => void>(() => {});
  useEffect(() => {
    toggleTtsRef.current = toggleTts;
  });

  // Lỗi TTS (trang không có chữ...) thì báo bằng toast thay vì thanh riêng.
  useEffect(() => {
    if (ttsMsg && ttsState === "idle") showToast(ttsMsg);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ttsMsg]);

  // ================================================================
  // v0.3.7 — LÁ LẬT CONG THẬT (port từ bản web phan-mem-doc-sach).
  //
  // Lá cũ là một tấm phẳng rotateY quanh gáy + một dải bóng/nếp giả
  // chỉ đổi opacity — nhìn cứng, không cong như giấy thật, và người
  // dùng kêu "hiệu ứng cực kém, lật bị lỗi". Lá mới (CurlLeaf) dùng
  // đúng fold geometry của bản web: nếp gấp = đường trung trực của
  // đoạn (điểm nắm → điểm nắm phản chiếu qua gáy), mặt sau phản chiếu
  // qua nếp gấp, bóng đổ + nếp gấp + vệt sáng bám đúng theo góc lật.
  // Lá chỉ mount khi đang lật; điểm giữ được ghi thẳng vào DOM của lá
  // (imperative handle), không render lại React giữa lúc lật.
  // ================================================================

  /** Đưa viewport về đầu (v0.3.7): scroll cũ còn sót sau khi vào/ra
   *  full màn sẽ làm spread lệch hẳn sang một bên với khoảng đen lớn
   *  bên kia — video 27/11. */
  const resetViewportScroll = useCallback(() => {
    const vp = viewportRef.current;
    if (vp) {
      vp.scrollLeft = 0;
      vp.scrollTop = 0;
    }
  }, []);

  /** Mount/gỡ lá lật: `curl` (state) cho React render, `curlRef` cho
   *  các driver (kéo/tween) đọc không cần re-render. */
  const setCurl = useCallback((c: CurlState | null) => {
    curlRef.current = c;
    setCurlState(c);
  }, []);

  const stopTween = useCallback(() => {
    cancelTweenRef.current?.();
    cancelTweenRef.current = null;
  }, []);

  /** Vẽ điểm giữ lên lá ngay: ghi sổ + viết thẳng vào DOM của lá. */
  const applyPoint = useCallback((p: Pt) => {
    leafRef.current?.update(p);
  }, []);

  /** Gom các điểm kéo về 1 lần vẽ mỗi khung hình (khỏi vẽ dồn). */
  const pushPoint = useCallback((p: Pt) => {
    pendingPointRef.current = p;
    if (!pointRafRef.current) {
      pointRafRef.current = requestAnimationFrame(() => {
        pointRafRef.current = 0;
        const pt = pendingPointRef.current;
        pendingPointRef.current = null;
        if (pt) leafRef.current?.update(pt);
      });
    }
  }, []);

  const cancelPendingPoint = useCallback(() => {
    if (pointRafRef.current) cancelAnimationFrame(pointRafRef.current);
    pointRafRef.current = 0;
    pendingPointRef.current = null;
  }, []);

  const flushDeferredUpdates = useCallback(() => {
    if (aspectDirtyRef.current) {
      aspectDirtyRef.current = false;
      setAspectVersion((v) => v + 1);
    }
    if (cacheDirtyRef.current) {
      cacheDirtyRef.current = false;
      setCacheVersion((v) => v + 1);
    }
  }, []);

  /** Kết thúc một cú lật: đáp đúng spread đích, dọn lá + khóa lật. */
  const finishFlip = useCallback(
    (next: number) => {
      busyRef.current = false;
      animTargetRef.current = null;
      cancelPendingPoint();
      curRef.current = next;
      setSpread(next);
      onProgress(next, total);
      setCurl(null);
      leafFacesRef.current = null;
      flushDeferredUpdates();
      try {
        window.getSelection()?.removeAllRanges();
      } catch {
        /* bỏ qua */
      }
    },
    [cancelPendingPoint, onProgress, total, flushDeferredUpdates],
  );

  /** Hủy cú lật đang chạy khi đổi bố cục hoặc nhảy trang. */
  const cancelFlip = useCallback(() => {
    busyRef.current = false;
    animTargetRef.current = null;
    pagedAnimTargetRef.current = null;
    stopTween();
    cancelPendingPoint();
    dragRef.current = null;
    pendingDragRef.current = null;
    setCurl(null);
    leafFacesRef.current = null;
    flushDeferredUpdates();
  }, [stopTween, cancelPendingPoint, setCurl, flushDeferredUpdates]);

  /** Tính lá hiển thị + nền thực tế cho 1 cú lật từ `fromSpread` (bao gồm cả
   *  chuyển tiếp mượt qua gáy giữa ở bìa lẻ Manga RTL `0 ↔ 1` để bìa không
   *  lật văng ra ngoài mép phải màn hình). */
  const resolveVisualFlip = useCallback(
    (fromSpread: number, dir: 1 | -1) => {
      const raw = leafForFlip(fromSpread, dir, twoPage, rtl, total);
      if (!raw) return null;
      let leaf: LeafFlip = raw;
      let base = flipBaseSides(raw, fromSpread, twoPage, rtl, total);

      if (twoPage && rtl && fromSpread === 0 && dir === 1) {
        const nextSides = spreadSides(raw.next, true, true, total);
        leaf = {
          front: 0,
          back: nextSides.left ?? -1,
          spineLeft: true,
          next: raw.next,
        };
        base = { left: null, right: nextSides.right };
      } else if (twoPage && rtl && raw.next === 0 && dir === -1) {
        const fromSides = spreadSides(fromSpread, true, true, total);
        if (fromSides.left !== null) {
          leaf = {
            front: fromSides.left,
            back: 0,
            spineLeft: false,
            next: 0,
          };
          base = { left: null, right: fromSides.right };
        }
      }
      return { leaf, base };
    },
    [twoPage, rtl, total],
  );

  const flipGeom = useCallback(
    (leaf: LeafFlip, fromSpread: number, grabY?: number) => {
      const sides = spreadSides(fromSpread, twoPage, rtl, total);
      const frontIsLeft = sides.left === leaf.front;
      const cellX = !twoPage ? 0 : frontIsLeft ? 0 : leftSlotW;
      const cellW = !twoPage
        ? leftSlotW
        : frontIsLeft
          ? leftSlotW
          : rightSlotW;
      const { grab, mirror } = curlAnchors(
        cellX,
        cellW,
        leaf.spineLeft,
        baseH,
        grabY ?? baseH,
      );
      return { cellX, cellW, grab, mirror };
    },
    [twoPage, rtl, total, leftSlotW, rightSlotW, baseH],
  );

  const renderFaceRef = useRef<
    (p: ReaderPage | undefined, mirrored: boolean, pageIndex: number, forLeaf?: boolean) => ReactNode
  >(() => null);

  const startFlip = useCallback(
    (dir: 1 | -1) => {
      // Nếu đang kéo tay thì giữ nguyên tay người đọc; còn nếu đang chạy
      // tween tự động mà người đọc bấm phím/nút liên tiếp thì chốt ngay
      // cú đang bay và nối mượt sang trang kế tiếp (không nuốt phím).
      let baseSpread = curRef.current;
      if (busyRef.current) {
        if (dragRef.current || animTargetRef.current === null) return;
        const committed = animTargetRef.current;
        stopTween();
        cancelPendingPoint();
        animTargetRef.current = null;
        busyRef.current = false;
        baseSpread = committed;
        curRef.current = committed;
        setSpread(committed);
        onProgress(committed, total);
      }

      const resolved = resolveVisualFlip(baseSpread, dir);
      if (!resolved) return;
      const { leaf, base } = resolved;

      if (!ttsAutoRef.current) stopTtsRef.current();
      if (
        !flipOn ||
        zoomedBeyondFit ||
        window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ) {
        finishFlip(leaf.next);
        return;
      }

      const flipPages = [leaf.front, leaf.back, base.left, base.right].filter(
        (p): p is number => p !== null && p >= 0,
      );
      const backNeeded = leaf.back >= 0 && !cacheRef.current.has(leaf.back);
      void (async () => {
        try {
          await ensure(flipPages);
          await decodeImages(
            flipPages,
            flipPages.map((p) => cacheRef.current.get(p)),
          );
          // Nếu lúc vừa bấm mặt sau chưa kịp nạp mà nay nạp xong TRƯỚC khi
          // mặt sau lộ ra (< 28% quãng lật), nâng cấp mặt sau êm ái trong tối.
          if (
            backNeeded &&
            curlRef.current?.back === leaf.back &&
            leafFacesRef.current &&
            (leafRef.current?.getProgress() ?? 1) < 0.28 &&
            cacheRef.current.has(leaf.back)
          ) {
            leafFacesRef.current = {
              ...leafFacesRef.current,
              back: renderFaceRef.current(
                cacheRef.current.get(leaf.back),
                false,
                leaf.back,
                true,
              ),
            };
            setLeafFaceTick((v) => v + 1);
          }
        } catch {
          // Bỏ qua — effect thử lại sẽ điền trang khi nạp được.
        }
      })();

      busyRef.current = true;
      animTargetRef.current = leaf.next;
      const g = flipGeom(leaf, baseSpread, baseH / 2);
      const p0 = g.grab;
      const p1 = g.mirror;
      const ctrl = curlArcControl(p0, p1, baseH, 0.045 * g.cellW);
      const path = (k: number) => quadBezier(p0, ctrl, p1, k);

      leafFacesRef.current = {
        front: renderFaceRef.current(
          cacheRef.current.get(leaf.front),
          false,
          leaf.front,
          true,
        ),
        back:
          leaf.back < 0 ? (
            <div className="page-face" style={{ background: "#262019" }} />
          ) : (
            renderFaceRef.current(
              cacheRef.current.get(leaf.back),
              false,
              leaf.back,
              true,
            )
          ),
      };

      setCurl({
        front: leaf.front,
        back: leaf.back,
        cellX: g.cellX,
        cellW: g.cellW,
        grab: g.grab,
        mirror: g.mirror,
        point: path(FLIP_MOUNT_K),
        next: leaf.next,
        dir,
        base,
      });
      cancelTweenRef.current = tweenPoint(
        FLIP_MS,
        easeInOutCubic,
        path,
        applyPoint,
        () => {
          cancelTweenRef.current = null;
          finishFlip(leaf.next);
        },
        0,
        FLIP_MOUNT_T,
      );
    },
    [
      total,
      flipOn,
      zoomedBeyondFit,
      resolveVisualFlip,
      ensure,
      decodeImages,
      flipGeom,
      baseH,
      applyPoint,
      finishFlip,
      stopTween,
      cancelPendingPoint,
      onProgress,
    ],
  );

  // v0.3.7: vào/ra full màn thì đưa viewport về đầu (scroll cũ còn sót
  // sẽ làm spread lệch hẳn sang một bên — video 27/11). Đổi bố cục
  // (1/2 trang, RTL, fit, zoom) giữa chừng thì hủy cú lật đang chạy
  // (lá sẽ rách vì cell/gáy đã cũ).
  useEffect(() => {
    resetViewportScroll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [immersive]);
  // ---- v0.3.23: lat trang con sach chu (CurlLeaf san co) ----
  const renderPagedFaceRef = useRef<
    (chapter: number, sub: number, count: number, forLeaf?: boolean) => ReactNode
  >(() => null);

  const finishPagedFlip = useCallback(
    (target: PagedPos, targetCount: number) => {
      busyRef.current = false;
      animTargetRef.current = null;
      pagedAnimTargetRef.current = null;
      cancelPendingPoint();
      curRef.current = target.chapter;
      subRef.current = target.sub;
      subCountRef.current = targetCount;
      fracRef.current = fracOfSub(target.sub, targetCount);
      setSpread(target.chapter);
      setSubPage(target.sub);
      setSubCount(targetCount);
      setTextPos({ chapter: target.chapter, frac: fracRef.current });
      onProgress(target.chapter, total);
      setCurl(null);
      leafFacesRef.current = null;
      flushDeferredUpdates();
      try {
        window.getSelection()?.removeAllRanges();
      } catch {
        /* bo qua */
      }
    },
    [cancelPendingPoint, onProgress, total, flushDeferredUpdates],
  );

  const pagedFlip = useCallback(
    async (dir: 1 | -1) => {
      let fromChapter = curRef.current;
      let fromSub = subRef.current;
      if (busyRef.current) {
        // Bam lien tuc: chot cu dang bay roi noi tiep (nhu startFlip).
        const committed = pagedAnimTargetRef.current;
        if (dragRef.current || !committed) return;
        stopTween();
        cancelPendingPoint();
        const cCount = measureChapter(committed.chapter) ?? subCountRef.current;
        finishPagedFlip(committed, cCount);
        fromChapter = committed.chapter;
        fromSub = committed.sub;
      }
      const count = measureChapter(fromChapter) ?? subCountRef.current;
      const step = pageStep(twoPage);
      const crosses =
        dir === 1 ? fromSub + step >= count : fromSub - step < 0;
      if (crosses) {
        const destChapter = fromChapter + dir;
        if (destChapter < 0 || destChapter >= total) return;
        busyRef.current = true;
        await ensure([destChapter]);
        const destPage = cacheRef.current.get(destChapter);
        if (destPage) await decodeImages([destChapter], [destPage]);
        busyRef.current = false;
        if (curRef.current !== fromChapter) return;
      }
      const prevCount =
        dir === -1 && crosses ? measureChapter(fromChapter - 1) : null;
      const target = pagedStepTarget(
        { chapter: fromChapter, sub: fromSub },
        dir,
        count,
        prevCount,
        twoPage,
        total,
      );
      if (!target) return;
      const targetCount =
        target.chapter === fromChapter
          ? count
          : (measureChapter(target.chapter) ?? 1);
      if (!ttsAutoRef.current) stopTtsRef.current();
      if (
        zoomedBeyondFit ||
        window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ) {
        finishPagedFlip(target, targetCount);
        return;
      }
      const face = renderPagedFaceRef.current;
      const blank = <div className="page-face" />;
      let front: ReactNode;
      let back: ReactNode;
      let baseFaces: { left: ReactNode; right: ReactNode };
      if (twoPage && dir === 1) {
        front = fromSub + 1 < count ? face(fromChapter, fromSub + 1, count, true) : blank;
        back = face(target.chapter, target.sub, targetCount, true);
        baseFaces = {
          left: face(fromChapter, fromSub, count),
          right:
            target.sub + 1 < targetCount
              ? face(target.chapter, target.sub + 1, targetCount)
              : blank,
        };
      } else if (twoPage && dir === -1) {
        front = face(fromChapter, fromSub, count, true);
        back =
          target.sub + 1 < targetCount
            ? face(target.chapter, target.sub + 1, targetCount, true)
            : blank;
        baseFaces = {
          left: face(target.chapter, target.sub, targetCount),
          right:
            fromSub + 1 < count ? face(fromChapter, fromSub + 1, count) : blank,
        };
      } else {
        front = face(fromChapter, fromSub, count, true);
        back = face(target.chapter, target.sub, targetCount, true);
        baseFaces = { left: face(target.chapter, target.sub, targetCount), right: blank };
      }
      const cellW = twoPage ? naturalW / 2 : naturalW;
      const cellX = twoPage && dir === 1 ? cellW : 0;
      const spineLeft = dir === 1;
      const { grab, mirror } = curlAnchors(cellX, cellW, spineLeft, baseH, baseH / 2);
      const ctrl = curlArcControl(grab, mirror, baseH, 0.045 * cellW);
      const path = (k: number) => quadBezier(grab, ctrl, mirror, k);
      busyRef.current = true;
      animTargetRef.current = target.chapter;
      pagedAnimTargetRef.current = target;
      leafFacesRef.current = { front, back };
      setCurl({
        front: fromChapter,
        back: target.chapter,
        cellX,
        cellW,
        grab,
        mirror,
        point: path(FLIP_MOUNT_K),
        next: target.chapter,
        dir,
        base: { left: fromChapter, right: target.chapter },
        baseFaces,
        pagedTarget: target,
      });
      cancelTweenRef.current = tweenPoint(
        FLIP_MS,
        easeInOutCubic,
        path,
        applyPoint,
        () => {
          cancelTweenRef.current = null;
          finishPagedFlip(target, targetCount);
        },
        0,
        FLIP_MOUNT_T,
      );
    },
    [
      twoPage,
      total,
      naturalW,
      baseH,
      zoomedBeyondFit,
      measureChapter,
      ensure,
      decodeImages,
      applyPoint,
      finishPagedFlip,
      stopTween,
      cancelPendingPoint,
      setCurl,
    ],
  );
  const pagedFlipRef = useRef(pagedFlip);
  pagedFlipRef.current = pagedFlip;

  /** Lat trang theo che do hien tai (phim/mep/nut/cham nhe dung chung). */
  const flipDir = useCallback(
    (dir: 1 | -1) => {
      if (pagedRef.current) void pagedFlipRef.current(dir);
      else startFlip(dir);
    },
    [startFlip],
  );

  useEffect(() => {
    cancelFlip();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [twoPage, rtl, fit, zoom]);

  // ---- Bookmarks (v0.3.26: đúng trang con / mốc cuộn / trang) ----
  const currentBookmarkPos = useCallback((): {
    page: number;
    sub: number | null;
    frac: number | null;
  } => {
    if (pagedActive) return { page: cur, sub: subPage, frac: null };
    if (isTextBook) {
      const el = spreadRef.current?.querySelector(
        `.epub-page[data-page="${cur}"]`,
      ) as HTMLElement | null;
      const max = el ? el.scrollHeight - el.clientHeight : 0;
      const frac = el && max > 0 ? Math.min(1, Math.max(0, el.scrollTop / max)) : 0;
      return { page: cur, sub: null, frac };
    }
    return { page: cur, sub: null, frac: null };
  }, [pagedActive, isTextBook, cur, subPage]);

  const visibleBookmark = useCallback((): Bookmark | undefined => {
    if (pagedActive) {
      return bookmarks.find((b) =>
        bookmarkVisiblePaged(b, cur, subPage, pageStep(twoPage)),
      );
    }
    if (isTextBook) {
      return bookmarks.find((b) => bookmarkVisibleScroll(b, cur, scrollFrac));
    }
    return bookmarks.find((b) => bookmarkVisiblePage(b, cur, twoPage));
  }, [bookmarks, pagedActive, isTextBook, cur, subPage, twoPage, scrollFrac]);

  const toggleBookmark = useCallback(async () => {
    const existing = visibleBookmark();
    try {
      if (existing) {
        await api.bookmarkDelete(existing.id);
        showToast("Đã bỏ đánh dấu trang này.");
      } else {
        const pos = currentBookmarkPos();
        const label = cacheRef.current.get(cur)?.label ?? `Trang ${cur + 1}`;
        await api.bookmarkAdd({
          book_id: bookId,
          page: pos.page,
          chapter: label,
          note: null,
          created_at: Date.now(),
          sub: pos.sub,
          frac: pos.frac,
        });
        showToast(
          pos.sub !== null
            ? `Đã đánh dấu chương ${cur + 1}, trang con ${pos.sub + 1}.`
            : `Đã đánh dấu trang ${cur + 1}.`,
        );
      }
      await refreshBookmarks();
    } catch {
      showToast("Không lưu được đánh dấu.");
    }
  }, [visibleBookmark, currentBookmarkPos, cur, bookId, refreshBookmarks, showToast]);

  // Bấm dòng đánh dấu: nhảy đúng trang con / mốc cuộn đã lưu.
  const jumpToBookmark = useCallback(
    async (b: Bookmark) => {
      await jumpTo(b.page);
      if (pagedRef.current) {
        const count = measureChapter(b.page) ?? 1;
        const step = pageStep(twoPage);
        const target =
          b.sub !== null && b.sub !== undefined
            ? alignSub(b.sub, count, step)
            : subFromFrac(bookmarkFrac(b), count, step);
        pendingLandingRef.current = { chapter: b.page, sub: target };
        subRef.current = target;
        subCountRef.current = count;
        fracRef.current = fracOfSub(target, count);
        setSubPage(target);
        setSubCount(count);
      } else if (isTextBook && bookmarkFrac(b) > 0) {
        const frac = bookmarkFrac(b);
        requestAnimationFrame(() => {
          const el = spreadRef.current?.querySelector(
            `.epub-page[data-page="${b.page}"]`,
          ) as HTMLElement | null;
          if (el) el.scrollTop = frac * Math.max(0, el.scrollHeight - el.clientHeight);
        });
      }
    },
    [jumpTo, measureChapter, twoPage, isTextBook],
  );

  // ---- Tìm trong sách ----
  const runSearch = useCallback(async () => {
    const q = searchQuery.trim();
    if (!q || !searchApi.search) return;
    searchAbortRef.current?.abort();
    const ctrl = new AbortController();
    searchAbortRef.current = ctrl;
    setSearching(true);
    setSearchResults([]);
    setSearchDone(0);
    setSearchTotal(total);
    try {
      const res = await searchApi.search(
        q,
        (done, tot) => {
          setSearchDone(done);
          setSearchTotal(tot);
        },
        ctrl.signal,
      );
      if (!ctrl.signal.aborted) setSearchResults(res);
    } finally {
      if (searchAbortRef.current === ctrl) setSearching(false);
    }
  }, [searchQuery, searchApi, total]);

  const jumpToSearchResult = useCallback(
    (r: SearchResult) => {
      // PDF: App vẽ highlight vàng lên trang rồi báo nhảy qua jumpRequest.
      if (r.rects && r.rects.length > 0 && searchApi.onJump) {
        searchApi.onJump(r);
        setSheet(null);
        return;
      }
      jumpTo(r.page);
      if (searchQuery.trim()) setPendingMark({ page: r.page, query: searchQuery.trim() });
    },
    [searchApi, jumpTo, searchQuery],
  );

  // ---- Gạch chân: lưu đoạn chữ vừa bôi đen ----
  const saveHighlight = useCallback(async () => {
    if (!pendingSelection) return;
    const label = cacheRef.current.get(pendingSelection.page)?.label ?? `Trang ${pendingSelection.page + 1}`;
    try {
      await api.highlightAdd({
        book_id: bookId,
        page: pendingSelection.page,
        chapter: label,
        color: hlColor,
        text: pendingSelection.text,
        note: hlNote.trim() || null,
        start_off: pendingSelection.start,
        end_off: pendingSelection.end,
        created_at: Date.now(),
      });
      await refreshHighlights();
    } catch {
      // Bỏ qua lỗi lưu.
    }
    setPendingSelection(null);
    setHlNote("");
    window.getSelection()?.removeAllRanges();
    setSheet("highlights");
  }, [pendingSelection, hlColor, hlNote, bookId, refreshHighlights]);

  // ---- Cắt lề: tự phát hiện lề trắng trên trang ảnh đang đọc ----
  // v0.3.8: lấy trang của spread HIỆN TẠI (curLeft/curRight), không lấy
  // nền đang lật (left/right) — nền có thể hiện trang đích.
  const autoDetectCrop = useCallback(async () => {
    const imgUrl = extractFullPageImageUrl(curLeft) ?? extractFullPageImageUrl(curRight);
    if (!imgUrl) {
      setCropMsg("Trang này là chữ, không có ảnh để phát hiện lề.");
      return;
    }
    setCropBusy(true);
    setCropMsg("Đang quét lề trắng…");
    try {
      const found = await detectMarginsFromImage(imgUrl);
      setCrop(clampCrop(found));
      setCropMsg(
        `Đã cắt: trên ${found.top}% • phải ${found.right}% • dưới ${found.bottom}% • trái ${found.left}%. Kéo thanh trượt để chỉnh tay.`,
      );
    } catch {
      setCropMsg("Không phát hiện được lề (ảnh tối hoặc không có lề trắng) — chỉnh tay bằng thanh trượt.");
    } finally {
      setCropBusy(false);
    }
  }, [curLeft, curRight]);

  // Mở 1 sheet trượt phải (menu ⋯ / tìm / lưới / ...). Đang đọc chìm thì
  // thoát chìm trước — sheet cần không gian, không chen vào trang đọc.
  const openSheet = useCallback(
    (kind: Exclude<SheetKind, null>) => {
      if (immersive) void exitImmersive();
      setSheet(kind);
    },
    [immersive, exitImmersive],
  );

  // ---- Phím tắt ----
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.repeat) return;
      // v0.3.26: sheet/menu đang mở thì phím tắt đọc không ăn (B từng
      // tạo đánh dấu ngay trong bảng đánh dấu); Escape vẫn đóng sheet.
      if (shortcutBlocked(sheet !== null || directionPromptOpen, e.key)) return;
      if ((e.ctrlKey || e.metaKey) && (e.key === "f" || e.key === "F")) {
        e.preventDefault();
        openSheet("search");
        return;
      }
      if (e.key === "ArrowRight") flipDir(pagedRef.current ? 1 : rtl ? -1 : 1);
      else if (e.key === "ArrowLeft") flipDir(pagedRef.current ? -1 : rtl ? 1 : -1);
      else if (e.key === "f" || e.key === "F") {
        if (immersive) void exitImmersive();
        else void enterImmersive();
      }
      else if (e.key === "t" || e.key === "T") toggleTtsRef.current();
      else if (e.key === "Escape") {
        if (directionPromptOpen) {
          directionPromptAskedRef.current = true;
          setDirectionPromptOpen(false);
          persistSettingsNow({ rtl });
        } else if (sheet !== null) setSheet(null);
        else if (immersive) void exitImmersive();
        else if (pendingSelection) setPendingSelection(null);
        else onClose();
      } else if (e.key === "b" || e.key === "B") void toggleBookmark();
      else if (e.key === "g" || e.key === "G") {
        if (sheet === "grid") setSheet(null);
        else openSheet("grid");
      }
      else if (e.key === "+" || e.key === "=") setZoom((z) => clampZoom(z * 1.2));
      else if (e.key === "-") setZoom((z) => clampZoom(z / 1.2));
      else if (e.key === "0") setZoom(1);
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startFlip, flipDir, rtl, sheet, directionPromptOpen, immersive, pendingSelection, toggleBookmark, openSheet, persistSettingsNow]);

  const toggleImmersive = () => {
    if (immersive) void exitImmersive();
    else void enterImmersive();
  };

  const toggleTwoPage = () => {
    const next = !twoPage;
    cancelFlip();
    setTwoPage(next);
    if (!pagedActive) {
      setSpread(spreadStartForPage(cur, next, rtl, total));
    }
    // Lat trang: giu chuong + frac, hieu ung do se can lai trang con.
  };

  const applyTextMode = (mode: "paged" | "scroll") => {
    if (mode === textMode) return;
    cancelFlip();
    setTextMode(mode);
    if (mode === "paged") {
      fracRef.current =
        textPos && textPos.chapter === cur ? textPos.frac : 0;
      setSpread(cur);
    } else {
      setSpread(spreadStartForPage(cur, twoPage, rtl, total));
    }
  };

  const applyRtlDirection = useCallback(
    (nextRtl: boolean) => {
      directionPromptAskedRef.current = true;
      setDirectionPromptOpen(false);
      cancelFlip();
      setRtl(nextRtl);
      setSpread((s) => spreadStartForPage(s, twoPage, nextRtl, total));
      persistSettingsNow({ rtl: nextRtl });
    },
    [cancelFlip, twoPage, total, persistSettingsNow],
  );

  // ---- Kéo chuột: zoom vượt vừa trang thì rê trang, không thì lật ----
  /** Chuột (client px) → tọa độ spread (layout px, chưa scale) — để
   *  điểm nắm của lá là đúng chỗ tay bấm. Dùng rect visual của spread
   *  (đã scale) chia cho scale. */
  const toSpreadPoint = useCallback(
    (clientX: number, clientY: number): Pt | null => {
      const el = spreadRef.current;
      if (!el || scale === 0) return null;
      const r = el.getBoundingClientRect();
      return { x: (clientX - r.left) / scale, y: (clientY - r.top) / scale };
    },
    [scale],
  );

  // v0.3.8: bấm xuống CHỈ ghi nhận (bản web: pendingDragRef) — chưa
  // mount lá, chưa khóa lật. Lá chỉ mount sau khi tay di chuyển >9px
  // (xem onPointerMove → beginDragFlip).
  // v0.3.9: sách chữ cũng ghi nhận — chạm nhẹ (<8px) thì lật trang
  // (Thiện lật bằng chạm nhẹ vào trang; trước đây chạm vào trang chữ
  // không làm gì cả). Kéo chuột trên trang chữ vẫn là bôi đen chữ,
  // không kéo lật (xem onPointerMove), và không capture con trỏ để
  // thao tác bôi đen gốc của trình duyệt vẫn chạy.
  const onPointerDown = (e: React.PointerEvent, dir: 1 | -1, slot: "left" | "right") => {
    if (busyRef.current || dragMountingRef.current || !flipOn) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const el = e.currentTarget as HTMLElement;
    if (zoomedBeyondFit) {
      const vp = viewportRef.current;
      if (!vp) return;
      panRef.current = { x: e.clientX, y: e.clientY, sl: vp.scrollLeft, st: vp.scrollTop };
      try { el.setPointerCapture(e.pointerId); } catch { /* bỏ qua */ }
      return;
    }
    const slotPage = slot === "left" ? curLeft : curRight;
    const isImage = slotPage
      ? slotPage.isImage || isFullPageImageHtml(slotPage.content)
      : false;
    // Ở bìa lẻ Manga RTL (cur === 0, bên trái trống, chỉ có bìa bên phải),
    // bấm/kéo vào bìa phải sẽ mở sách tiến vào trang 1 thay vì lùi vô hiệu.
    const effDir: 1 | -1 =
      twoPage && rtl && cur === 0 && slot === "right" ? 1 : dir;
    if (pagedActive) {
      if (!canPageStep({ chapter: cur, sub: subRef.current }, effDir, subCountRef.current, total)) return;
    } else {
      const resolved = resolveVisualFlip(cur, effDir);
      if (!resolved) return;
    }
    pendingDragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      dir: effDir,
      isImage,
    };
    latestClientRef.current = { x: e.clientX, y: e.clientY };
    if (isImage) {
      try { el.setPointerCapture(e.pointerId); } catch { /* bỏ qua */ }
    }
  };

  const beginDragFlip = useCallback((pending: PendingDrag) => {
    if (busyRef.current || dragMountingRef.current) return;
    if (!pendingDragRef.current || pendingDragRef.current.pointerId !== pending.pointerId) {
      return;
    }
    busyRef.current = true;
    dragMountingRef.current = true;
    try {
      const resolved = resolveVisualFlip(cur, pending.dir);
      if (!resolved) return;
      const { leaf, base } = resolved;
      const flipPages = [leaf.front, leaf.back, base.left, base.right].filter(
        (p): p is number => p !== null && p >= 0,
      );
      const backNeeded = leaf.back >= 0 && !cacheRef.current.has(leaf.back);
      void (async () => {
        try {
          await ensure(flipPages);
          await decodeImages(
            flipPages,
            flipPages.map((p) => cacheRef.current.get(p)),
          );
          if (
            backNeeded &&
            curlRef.current?.back === leaf.back &&
            leafFacesRef.current &&
            (leafRef.current?.getProgress() ?? 1) < 0.28 &&
            cacheRef.current.has(leaf.back)
          ) {
            leafFacesRef.current = {
              ...leafFacesRef.current,
              back: renderFaceRef.current(
                cacheRef.current.get(leaf.back),
                false,
                leaf.back,
                true,
              ),
            };
            setLeafFaceTick((v) => v + 1);
          }
        } catch {
          // Bỏ qua.
        }
      })();

      const g = flipGeom(leaf, cur);
      const pt0 = toSpreadPoint(pending.startX, pending.startY) ?? g.grab;
      const cellX = g.cellX;
      const cellW = g.cellW;
      const spineX = leaf.spineLeft ? cellX : cellX + cellW;
      const grab: Pt = {
        x: leaf.spineLeft
          ? Math.min(Math.max(pt0.x, cellX + cellW * 0.12), cellX + cellW)
          : Math.min(Math.max(pt0.x, cellX), cellX + cellW * 0.88),
        y: Math.min(Math.max(pt0.y, 2), baseH - 2),
      };
      const to: Pt = { x: 2 * spineX - grab.x, y: grab.y };
      try { window.getSelection()?.removeAllRanges(); } catch { /* bỏ qua */ }
      const ptNow =
        toSpreadPoint(latestClientRef.current.x, latestClientRef.current.y) ?? grab;
      const point = clampPullAngle(grab, clampDragPoint(grab, to, ptNow.x, ptNow.y, baseH));
      leafFacesRef.current = {
        front: renderFaceRef.current(
          cacheRef.current.get(leaf.front),
          false,
          leaf.front,
          true,
        ),
        back:
          leaf.back < 0 ? (
            <div className="page-face" style={{ background: "#262019" }} />
          ) : (
            renderFaceRef.current(
              cacheRef.current.get(leaf.back),
              false,
              leaf.back,
              true,
            )
          ),
      };
      setCurl({
        front: leaf.front,
        back: leaf.back,
        cellX,
        cellW,
        grab,
        mirror: to,
        point,
        next: leaf.next,
        dir: pending.dir,
        base,
      });
      dragRef.current = {
        grab,
        from: grab,
        to,
        dir: pending.dir,
        next: leaf.next,
        vel: 0,
        lastT: performance.now(),
        lastPoint: point,
        grabClientX: pending.startX,
        grabClientY: pending.startY,
      };
      pushPoint(point);
    } finally {
      dragMountingRef.current = false;
      if (!dragRef.current) busyRef.current = false;
    }
  }, [cur, resolveVisualFlip, ensure, decodeImages, flipGeom, toSpreadPoint, baseH, pushPoint, setCurl]);

  const settleDrag = useCallback((d: DragState, commit: boolean) => {
    cancelPendingPoint();
    const point = d.lastPoint;
    leafRef.current?.update(point);
    const target = commit ? d.to : d.from;
    const ms = dragSettleMs(d.from, d.to, point);
    if (commit) {
      animTargetRef.current = d.next;
      const dest = spreadSides(d.next, twoPage, rtl, total);
      const destPages = [dest.left, dest.right].filter(
        (p): p is number => p !== null,
      );
      void (async () => {
        try {
          await ensure(destPages);
          await decodeImages(
            destPages,
            destPages.map((p) => cacheRef.current.get(p)),
          );
        } catch {
          // Bỏ qua.
        }
      })();
    }
    cancelTweenRef.current = tweenPoint(
      ms,
      commit ? easeOutCubic : easeOutQuint,
      (k) => lerpPt(point, target, k),
      applyPoint,
      () => {
        cancelTweenRef.current = null;
        if (commit) finishFlip(d.next);
        else {
          busyRef.current = false;
          animTargetRef.current = null;
          cancelPendingPoint();
          setCurl(null);
          leafFacesRef.current = null;
          flushDeferredUpdates();
          try { window.getSelection()?.removeAllRanges(); } catch { /* bỏ qua */ }
        }
      },
    );
  }, [twoPage, rtl, total, ensure, decodeImages, applyPoint, finishFlip, cancelPendingPoint, setCurl, flushDeferredUpdates]);
  const onPointerMove = (e: React.PointerEvent) => {
    const pan = panRef.current;
    if (pan) {
      const vp = viewportRef.current;
      if (vp) {
        vp.scrollLeft = pan.sl - (e.clientX - pan.x);
        vp.scrollTop = pan.st - (e.clientY - pan.y);
      }
      return;
    }
    const d = dragRef.current;
    if (d) {
      // Cell có key theo trang (v0.3.8) nên slot remount khi lá mount,
      // node đã capture bị thay — khẳng định lại capture trên node
      // hiện tại mỗi lần di chuyển để thả tay ngoài cửa sổ vẫn nhận.
      try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* bỏ qua */ }
      const pt = toSpreadPoint(e.clientX, e.clientY);
      if (!pt) return;
      // Điểm giữ kẹp trên lá (không đi quá điểm đáp, không lùi quá điểm
      // nắm) — quá điểm nắm nếp gấp sẽ lộn ngược, lá rách.
      // v0.3.12: kẹp thêm góc kéo ≤40° khỏi phương ngang (xem
      // clampPullAngle) để trục uốn không nghiêng chéo quá mức.
      const point = clampPullAngle(d.grab, clampDragPoint(d.grab, d.to, pt.x, pt.y, baseH));
      // Vận tốc đã làm mượt dọc trục lật — để flick-to-turn khi thả.
      const now = performance.now();
      const dt = Math.max(1, now - d.lastT);
      const axisLen = Math.hypot(d.to.x - d.from.x, d.to.y - d.from.y) || 1;
      const v =
        (((point.x - d.lastPoint.x) * (d.to.x - d.from.x)) / axisLen +
          ((point.y - d.lastPoint.y) * (d.to.y - d.from.y)) / axisLen) /
        dt;
      d.vel = d.vel * 0.65 + v * 0.35;
      d.lastT = now;
      d.lastPoint = point;
      pushPoint(point);
      return;
    }
    // Chưa đủ 9px thì chỉ ghi nhận vị trí (bản web: pendingDragRef) —
    // chưa mount lá. Vượt 9px thì bắt đầu kéo (mount lá ngay).
    const p = pendingDragRef.current;
    if (!p || e.pointerId !== p.pointerId) return;
    latestClientRef.current = { x: e.clientX, y: e.clientY };
    const moved = Math.hypot(e.clientX - p.startX, e.clientY - p.startY);
    // Sách chữ: kéo là bôi đen chữ, không kéo lật — kéo quá 8px thì
    // hủy chờ chạm để lần chạm sau không bị tính nhầm thành chạm nhẹ.
    if (!p.isImage) {
      if (moved >= 8) pendingDragRef.current = null;
      return;
    }
    if (moved < 9) return;
    beginDragFlip(p);
  };
  const onPointerUp = (e: React.PointerEvent) => {
    if (panRef.current) {
      panRef.current = null;
      // Kéo rê khi zoom cũng có thể để lại bôi đen — xóa luôn.
      try { window.getSelection()?.removeAllRanges(); } catch { /* bỏ qua */ }
      return;
    }
    const d = dragRef.current;
    dragRef.current = null;
    const p = pendingDragRef.current;
    pendingDragRef.current = null;
    if (d) {
      // Thả ra: quá ~1/3 quãng — hoặc flick nhanh theo chiều lật — thì
      // lật hẳn với đà còn lại; không thì lá nảy về chỗ cũ. Thời gian
      // theo quãng còn lại (170–560ms), không phải lúc nào cũng 900ms.
      const frac = dragFrac(d.from, d.to, d.lastPoint);
      const commitFlip = frac > 0.35 || (d.vel > 0.55 && frac > 0.08);
      settleDrag(d, commitFlip);
      return;
    }
    if (!p) return;
    const moved = Math.hypot(e.clientX - p.startX, e.clientY - p.startY);
    if (moved < 8) {
      // v0.3.5: chạm nhẹ (không kéo) = lật trang luôn — trước đây chạm
      // vào trang không làm gì (lá nảy về), phải kéo đủ dài hoặc bấm
      // nút hẹp ở mép mới lật được. v0.3.9: áp dụng cả cho trang chữ
      // (chạm nhẹ vào trang chữ cũng lật; kéo chữ vẫn bôi đen).
      try { window.getSelection()?.removeAllRanges(); } catch { /* bỏ qua */ }
      flipDir(p.dir);
      return;
    }
    // Kéo 8–9px: chưa đủ ngưỡng kéo lật, cũng không còn là chạm nhẹ
    // — không lật, không làm gì.
  };

  // Pointer bị hủy giữa chừng (vd cửa sổ mất focus, hệ thống ngắt cử
  // chỉ): nảy lá về trang cũ như khi thả tay chưa đủ xa — không commit,
  // không để busyRef kẹt.
  const onPointerCancel = () => {
    if (panRef.current) {
      panRef.current = null;
      return;
    }
    const d = dragRef.current;
    dragRef.current = null;
    pendingDragRef.current = null;
    if (!d) return;
    settleDrag(d, false);
  };

  // Bôi đen chữ trong chương (chỉ sách chữ): thả chuột xong thì hiện thanh lưu gạch chân.
  const onSpreadMouseUp = () => {
    if (!isTextBook) return;
    if (pagedActive) {
      const faces = spreadRef.current?.querySelectorAll(
        `.epub-page[data-page="${cur}"]`,
      );
      faces?.forEach((el) => {
        const sel = selectionOffsets(el as HTMLElement);
        if (sel && sel.text.trim().length > 0) {
          const segStart = Number((el as HTMLElement).dataset.segTextStart ?? 0);
          setPendingSelection({
            ...sel,
            start: sel.start + segStart,
            end: sel.end + segStart,
            page: cur,
          });
        }
      });
      return;
    }
    for (const p of [cur, cur + 1]) {
      const el = spreadRef.current?.querySelector(
        `.epub-page[data-page="${p}"]`,
      ) as HTMLElement | null;
      if (!el) continue;
      const sel = selectionOffsets(el);
      if (sel && sel.text.trim().length > 0) {
        setPendingSelection({ ...sel, page: p });
        return;
      }
    }
  };

  const loadThumb = useCallback(
    (i: number): Promise<string | null> => {
      if (!thumbApi.thumb) return Promise.resolve(null);
      const produce = thumbApi.thumb;
      return thumbCacheRef.current.load(i, () => produce(i));
    },
    [thumbApi],
  );

  // v0.3.8: mỗi mặt có key theo chỉ số trang — React mount node DOM
  // mới cho mỗi trang thay vì tái dùng node cũ rồi chỉ đổi src (data
  // URL base64 vài MB giải mã bất đồng bộ, lật nhanh thì các lần giải
  // mã hoàn thành không theo thứ tự → ảnh hiện sai spread). Trang chưa
  // nạp xong hiện "Đang tải trang…" thay vì ảnh sai.
  // v0.3.9: ảnh protocol (mio-page://) lỗi thì thử 1 lần fallback
  // base64 qua ReaderPage.fallback (vd file đã đổi/xóa sau khi mở) —
  // trang vẫn hiện, chỉ chậm hơn. Không thử lại vô hạn.
  const renderFace = (
    p: ReaderPage | undefined,
    mirrored: boolean,
    pageIndex: number,
    forLeaf = false,
  ) => {
    if (!p) {
      const failed = failedPagesRef.current.has(pageIndex) && !pendingRef.current.has(pageIndex);
      if (failed) {
        return (
          <div key={pageIndex} className="page-face page-loading page-failed">
            <span>Không hiển thị được trang {pageIndex + 1}.</span>
            {!forLeaf && (
              <button
                type="button"
                className="page-retry"
                onPointerDown={(e) => e.stopPropagation()}
                onPointerUp={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  retryPage(pageIndex);
                }}
              >
                Thử lại
              </button>
            )}
          </div>
        );
      }
      return <div key={pageIndex} className="page-face page-loading">Đang tải trang…</div>;
    }
    const directImgUrl = extractFullPageImageUrl(p);
    const cropActive = Boolean(directImgUrl) && hasCrop(crop);
    const onImgError = forLeaf
      ? undefined
      : (e: React.SyntheticEvent<HTMLImageElement>) => {
          const img = e.currentTarget;
          if (p.isImage && p.fallback && !img.dataset.fallbackTried) {
            img.dataset.fallbackTried = "1";
            void p
              .fallback()
              .then((dataUrl) => {
                if (dataUrl) {
                  cacheRef.current.set(pageIndex, {
                    ...p,
                    content: dataUrl,
                    fallback: undefined,
                  });
                  img.src = dataUrl;
                  return;
                }
                cacheRef.current.delete(pageIndex);
                failedPagesRef.current.set(pageIndex, "Không tải được ảnh trang.");
                setCacheVersion((v) => v + 1);
              })
              .catch(() => {
                cacheRef.current.delete(pageIndex);
                failedPagesRef.current.set(pageIndex, "Không tải được ảnh trang.");
                setCacheVersion((v) => v + 1);
              });
            return;
          }
          // Không giữ trang lỗi/trắng trong cache — chuyển sang trạng thái thử lại.
          cacheRef.current.delete(pageIndex);
          decodedRef.current.delete(pageIndex);
          failedPagesRef.current.set(pageIndex, "Không tải được ảnh trang.");
          setCacheVersion((v) => v + 1);
        };
    const fullImgHtml = !directImgUrl && !p.isImage && isFullPageImageHtml(p.content);
    return (
      <div key={pageIndex} className="page-face" style={mirrored ? { transform: "scaleX(-1)" } : undefined}>
        {directImgUrl ? (
          <img
            key={pageIndex}
            className="page-img"
            src={directImgUrl}
            alt={p.label}
            decoding="sync"
            draggable={false}
            onLoad={
              forLeaf
                ? undefined
                : (e) => noteAspect(pageIndex, e.currentTarget.naturalWidth, e.currentTarget.naturalHeight)
            }
            onError={onImgError}
            style={cropActive ? cropImgStyle(crop) : undefined}
          />
        ) : (
          <>
            <div
              className={`epub-page${fullImgHtml ? " epub-img-page" : ""}${forLeaf ? " leaf-copy" : ""}`}
              data-page={forLeaf ? undefined : pageIndex}
              dangerouslySetInnerHTML={{ __html: p.content }}
            />
            {!fullImgHtml && <div className="page-num">Trang {pageIndex + 1}</div>}
          </>
        )}
      </div>
    );
  };
  renderFaceRef.current = renderFace;

  // v0.3.23/v0.3.26: 1 mặt trang con — chỉ dựng đoạn chương chứa
  // trang con đó (windowed), không dựng cả chương 187 trang con.
  const renderPagedFace = (
    chapter: number,
    sub: number,
    count: number,
    forLeaf = false,
  ) => {
    const p = cacheRef.current.get(chapter);
    if (!p) {
      return (
        <div key={chapter} className="page-face page-loading">
          Đang tải chương…
        </div>
      );
    }
    if (p.isImage || extractFullPageImageUrl(p)) {
      return renderFace(p, false, chapter, forLeaf);
    }
    const plan = getSegmentPlan(chapter);
    const win = plan
      ? windowForSub(plan, sub)
      : { html: p.content, spacerH: 0, startSub: 0, textStart: 0 };
    const winSeg = plan
      ? plan.segments.findIndex((sg) => sg.startSub === win.startSub)
      : 0;
    const segTextLen = plan
      ? plan.segments
          .filter(
            (sg) =>
              sg.startSub >= win.startSub &&
              sg.startSub <= sub &&
              sub <= sg.startSub + Math.max(1, sg.cols) - 1,
          )
          .reduce((acc, sg) => acc + sg.textLen, 0)
      : undefined;
    return (
      <div key={`${chapter}-${winSeg}`} className="page-face">
        <div
          className={`epub-page paged${forLeaf ? " leaf-copy" : ""}`}
          data-page={forLeaf ? undefined : chapter}
          data-sub={sub}
          data-win-start-sub={win.startSub}
          data-seg-text-start={win.textStart}
          data-seg-text-len={segTextLen}
        >
          <div
            className="epub-cols"
            style={{
              columnWidth: contentW,
              columnGap: TEXT_COL_GAP,
              transform: `translateX(${-(sub - win.startSub) * colStride(contentW)}px)`,
            }}
            dangerouslySetInnerHTML={{
              __html:
                (win.spacerH > 0
                  ? `<div style="height:${win.spacerH}px" aria-hidden="true"></div>`
                  : "") + win.html,
            }}
          />
        </div>
        <div className="page-num">
          {sub + 1} / {count}
        </div>
      </div>
    );
  };
  renderPagedFaceRef.current = renderPagedFace;

  // v0.3.26: ★/nút đỏ chỉ khi đúng trang con/mốc cuộn/trang đã đánh dấu
  // đang hiện trên spread — không còn hiện khắp chương.
  const bookmarkedHere = visibleBookmark() !== undefined;

  // Thanh trượt dưới (v0.3.4): kéo chỉ đổi vị trí hiển thị, thả ra mới
  // nhảy trang. Trước đây mỗi tick kéo đều nạp trang + ghi lịch sử SQLite
  // + nạp lại toàn bộ lịch sử nên kéo trượt giật, cứng.
  // v0.3.8: thả ra thì chờ nạp + giải mã xong mới đổi spread — như
  // jumpTo, nhãn không đổi trước ảnh.
  // v0.3.9: hủy lá đang lật trước (như jumpTo), chờ tối đa 8s rồi nhảy
  // tiếp với placeholder — không treo ở slider nữa.
  const commitSlider = useCallback(async () => {
    if (sliderVal === null) return;
    const n = sliderVal;
    setSliderVal(null);
    if (n === cur) return;
    stopTtsRef.current();
    cancelFlip();
    const pages = [n, n + 1];
    await withTimeout(
      (async () => {
        await ensure(pages);
        await decodeImages(
          pages,
          pages.map((p) => cacheRef.current.get(p)),
        );
      })(),
      8000,
    );
    if (pagedRef.current) {
      pendingLandingRef.current = { chapter: n, sub: 0 };
      fracRef.current = 0;
      subRef.current = 0;
      setSubPage(0);
      setSpread(n);
    } else {
      setSpread(spreadStartForPage(n, twoPage, rtl, total));
    }
    onProgress(n, total);
  }, [sliderVal, cur, twoPage, rtl, total, ensure, decodeImages, onProgress, cancelFlip]);

  return (
    <div
      className={`reader${immersive ? " immersive" : ""}${immersive && !controlsVisible ? " hideui" : ""}`}
    >
      {/* Thanh trên theo thiết kế: nút quay lại + pill chứa tiêu đề & 5 nút
          tác vụ hàng ngày (đánh dấu, tìm, Aa, đọc thành tiếng, toàn màn
          hình) + nút ⋯ mở menu duy nhất chứa mọi tính năng phụ. */}
      <header className="rbar">
        <button className="back-btn" onClick={onClose} title="Về thư viện (Esc)">
          ←
        </button>
        <div className="rbar-pill">
          <div className="rbar-title">
            <div className="t">{title}</div>
            <div className="s">
              {pagedActive ? (
                <>
                  Chương {cur + 1} / {total} · trang {subPage + 1}
                  {twoPage && subPage + 1 < subCount ? `–${subPage + 2}` : ""} /{" "}
                  {subCount}
                </>
              ) : (
                <>
                  Trang {cur + 1}
                  {twoPage && shownSides.left !== null && shownSides.right !== null
                    ? `–${cur + 2}`
                    : ""}{" "}
                  / {total}
                </>
              )}
              {bookmarkedHere ? " · ★" : ""}
            </div>
          </div>
          {rtl && (
            <button
              type="button"
              className="rtl-badge"
              onClick={() => openSheet("menu")}
              title="Đang bật chế độ Manga Nhật (Phải → Trái) — bấm để đổi chiều đọc"
              aria-label="Chế độ đọc Phải sang Trái (RTL)"
            >
              RTL
            </button>
          )}
          <button
            className={`rbtn${bookmarkedHere ? " on" : ""}`}
            onClick={() => void toggleBookmark()}
            title="Đánh dấu trang (B)"
          >
            🔖
          </button>
          <button className="rbtn" onClick={() => openSheet("search")} title="Tìm trong sách (Ctrl+F)">
            ⌕
          </button>
          <button className="rbtn" onClick={() => openSheet("typo")} title="Chữ & nền trang">
            Aa
          </button>
          <button
            className={`rbtn${ttsState !== "idle" ? " on" : ""}`}
            onClick={toggleTts}
            title="Đọc thành tiếng (T)"
          >
            🔊
          </button>
          <button className="rbtn" onClick={toggleImmersive} title="Đọc toàn màn hình (F)">
            ⛶
          </button>
          <button className="rbtn" onClick={() => openSheet("menu")} title="Menu — mọi tính năng ở đây">
            ⋯
          </button>
        </div>
      </header>

      {/* Thanh đọc thành tiếng nổi (thiết kế v0.3.0): nút tạm dừng, vạch
          sóng, trạng thái, nút dừng. Giọng & tốc độ nằm trong menu ⋯. */}
      {ttsState !== "idle" && (
        <div className="ttsbar">
          <button onClick={toggleTtsPause} title={ttsState === "paused" ? "Tiếp tục đọc" : "Tạm dừng"}>
            {ttsState === "paused" ? "▶" : "⏸"}
          </button>
          <span className={`eq${ttsState === "paused" ? " paused" : ""}`}>
            <i />
            <i />
            <i />
            <i />
          </span>
          <span className="tts-txt">{ttsMsg || "Đang đọc…"}</span>
          <button onClick={stopTts} title="Dừng đọc">
            ⏹
          </button>
        </div>
      )}

      {dictOpen && (
        <div className="dict-float">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
            <strong>Tra từ điển</strong>
            <button onClick={() => setDictOpen(false)} aria-label="Đóng từ điển">
              ✕
            </button>
          </div>
          <DictionaryBox word={dictWord} onWordChange={setDictWord} />
        </div>
      )}

      {pendingSelection && (
        <div className="hl-bar">
          <span>
            Đã chọn “{pendingSelection.text.length > 60 ? pendingSelection.text.slice(0, 60) + "…" : pendingSelection.text}”
          </span>
          {HL_COLORS.map((c) => (
            <button
              key={c.id}
              className={`color-swatch${hlColor === c.id ? " sel" : ""}`}
              style={{
                backgroundColor:
                  c.id === "yellow" ? "#ffe066" : c.id === "pink" ? "#ffb3c7" : c.id === "green" ? "#b7f0b1" : "#a8d8ff",
              }}
              title={c.label}
              onClick={() => setHlColor(c.id)}
            >
              {hlColor === c.id ? "✓" : ""}
            </button>
          ))}
          <input
            value={hlNote}
            onChange={(e) => setHlNote(e.target.value)}
            placeholder="Ghi chú (tùy chọn)"
          />
          <button onClick={() => void saveHighlight()}>Lưu gạch chân</button>
          <button
            onClick={() => {
              const words = pendingSelection.text.trim().split(/\s+/);
              const w = words.length <= 2 ? pendingSelection.text.trim() : words[0];
              setDictWord(w);
              setDictOpen(true);
            }}
          >
            📖 Tra từ
          </button>
          <button
            onClick={() => {
              setPendingSelection(null);
              window.getSelection()?.removeAllRanges();
            }}
          >
            Hủy
          </button>
        </div>
      )}

      <div className="reader-body">
        {/* Vùng bấm lật hẹp 32px ở 2 mép: không nền khi hover, chỉ hiện mũi tên
            mảnh ~17px mờ 0.45. Trái = lùi, phải = tới (RTL đảo cả chiều lẫn disabled). */}
        <button
          type="button"
          className="nav-zone left"
          onClick={() => flipDir(pagedActive ? -1 : rtl ? 1 : -1)}
          disabled={
            pagedActive
              ? !canPageStep({ chapter: cur, sub: subPage }, -1, subCount, total)
              : rtl
                ? nextSpread === null
                : prevSpread === null
          }
          aria-label={rtl ? "Trang sau" : "Trang trước"}
        >
          <svg
            width="17"
            height="17"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <polyline points="15 18 9 12 15 6" />
          </svg>
        </button>
        <button
          type="button"
          className="nav-zone right"
          onClick={() => flipDir(pagedActive ? 1 : rtl ? -1 : 1)}
          disabled={
            pagedActive
              ? !canPageStep({ chapter: cur, sub: subPage }, 1, subCount, total)
              : rtl
                ? prevSpread === null
                : nextSpread === null
          }
          aria-label={rtl ? "Trang trước" : "Trang sau"}
        >
          <svg
            width="17"
            height="17"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <polyline points="9 18 15 12 9 6" />
          </svg>
        </button>
        {/* Hỏi chiều đọc đúng 1 lần khi mở truyện ảnh / manga MOBI-EPUB chưa có chiều đã lưu */}
        {directionPromptOpen && (
          <div className="dir-prompt" role="dialog" aria-label="Chọn chiều đọc">
            <div className="dir-prompt-head">
              <strong>Chọn chiều đọc cho cuốn này</strong>
              <button
                type="button"
                className="dir-prompt-close"
                aria-label="Đóng"
                onClick={() => applyRtlDirection(rtl)}
              >
                ✕
              </button>
            </div>
            <p>
              App sẽ nhớ lựa chọn riêng cho cuốn sách này (có thể đổi lại bất cứ lúc nào trong menu ⋯).
            </p>
            <div className="dir-prompt-actions">
              <button
                type="button"
                className={!rtl ? "primary" : ""}
                onClick={() => applyRtlDirection(false)}
              >
                Trái → Phải
              </button>
              <button
                type="button"
                className={rtl ? "primary" : ""}
                onClick={() => applyRtlDirection(true)}
              >
                Phải → Trái · Manga Nhật
              </button>
            </div>
          </div>
        )}
        {/* Tag truyện tranh theo thiết kế: "Trang 98 / 214 · RTL". */}
        {showDirectionChoice && (
          <div className="mtag">
            Trang {cur + 1} / {total}
            {rtl ? " · RTL" : ""}
          </div>
        )}
        <div
          className={`spread-viewport${fit === "page" && !zoomedBeyondFit ? " fit-locked" : ""}`}
          ref={viewportRef}
        >
          <div
            className="spread-scaler"
            style={{
              width: Math.max(1, Math.floor(naturalW * scale)),
              height: Math.max(1, Math.floor(baseH * scale)),
            }}
          >
            <div
              className={`spread theme-${pageTheme}${useAspectSlots ? " img-book" : ""}`}
              ref={spreadRef}
              style={{
                width: naturalW,
                transform: `scale(${scale})`,
                // v0.3.7: origin "top left" — visual khớp đúng khung
                // scaler. "top center" (cũ) lệch visual khỏi scaler
                // một đoạn naturalW*(1-scale)/2: full màn lệch trái
                // ~375px, trang trái cụt + bên phải đen lớn (video
                // 27/11, xem lib/layout spreadVisualRect).
                transformOrigin: "top left",
                "--rfs": `${fontSize}px`,
                "--rlh": String(lineHeight),
                "--reader-font": fontById(fontId).family,
                "--text-content-h": `${contentH}px`,
              } as React.CSSProperties}
              onMouseUp={onSpreadMouseUp}
            >
              {/* Trang nền bên trái (null = bên trống, vd bìa manga RTL).
                  v0.3.8: slot có key theo chỉ số trang — đổi trang thì
                  mount node mới, không tái dùng node cũ (xem renderFace). */}
              {pagedActive ? (
                <>
                  <div
                    key={`paged-left-${cur}`}
                    className={`page-slot ${twoPage ? "left" : "single"}${bookmarks.some((b) => bookmarkOnSub(b, cur, subPage)) ? " bookmarked" : ""}`}
                    onPointerDown={(e) => onPointerDown(e, -1, "left")}
                    onPointerMove={onPointerMove}
                    onPointerUp={onPointerUp}
                    onPointerCancel={onPointerCancel}
                  >
                    {curl?.baseFaces
                      ? curl.baseFaces.left
                      : renderPagedFace(cur, subPage, subCount)}
                  </div>
                  {twoPage && (
                    <div
                      key={`paged-right-${cur}`}
                      className={`page-slot right${bookmarks.some((b) => bookmarkOnSub(b, cur, subPage + 1)) ? " bookmarked" : ""}`}
                      onPointerDown={(e) => onPointerDown(e, 1, "right")}
                      onPointerMove={onPointerMove}
                      onPointerUp={onPointerUp}
                      onPointerCancel={onPointerCancel}
                    >
                      {curl?.baseFaces
                        ? curl.baseFaces.right
                        : subPage + 1 < subCount
                          ? renderPagedFace(cur, subPage + 1, subCount)
                          : null}
                    </div>
                  )}
                </>
              ) : (
                <>
                {leftIndex === null ? (
                  <div
                    key="empty-left"
                    className="page-slot left empty"
                    style={useAspectSlots ? { flex: "none", width: leftSlotW } : undefined}
                  />
                ) : (
                  <div
                    key={leftIndex}
                    className={`page-slot ${twoPage ? "left" : "single"}${extractFullPageImageUrl(left) ? " img" : ""}${bookmarks.some((b) => (isTextBook && !pagedActive ? bookmarkVisibleScroll(b, leftIndex, scrollFrac) : b.page === leftIndex)) ? " bookmarked" : ""}`}
                    style={useAspectSlots ? { flex: "none", width: leftSlotW } : undefined}
                    onPointerDown={(e) => onPointerDown(e, rtl ? 1 : -1, "left")}
                    onPointerMove={onPointerMove}
                    onPointerUp={onPointerUp}
                    onPointerCancel={onPointerCancel}
                  >
                    {renderFace(left, false, leftIndex)}
                  </div>
                )}
                {twoPage &&
                  (rightIndex === null ? (
                    <div
                      key="empty-right"
                      className="page-slot right empty"
                      style={useAspectSlots ? { flex: "none", width: rightSlotW } : undefined}
                    />
                  ) : (
                    <div
                      key={rightIndex}
                      className={`page-slot right${extractFullPageImageUrl(right) ? " img" : ""}${bookmarks.some((b) => b.page === rightIndex) ? " bookmarked" : ""}`}
                      style={useAspectSlots ? { flex: "none", width: rightSlotW } : undefined}
                      onPointerDown={(e) => onPointerDown(e, rtl ? -1 : 1, "right")}
                      onPointerMove={onPointerMove}
                      onPointerUp={onPointerUp}
                      onPointerCancel={onPointerCancel}
                    >
                      {renderFace(right, false, rightIndex)}
                    </div>
                  ))}
                </>
              )}
              {/* Lá lật cuộn trụ thật (v0.3.11, thay mô hình gấp thẳng
                  v0.3.7–v0.3.10): chỉ mount khi đang lật; tọa độ
                  spread (layout px), cha .spread scale lên theo.
                  Mặt trước = trang đang đọc, mặt sau = trang đích
                  (đặt đúng vị trí vật chất qua contentBackMatrix
                  trong CurlLeaf, không pre-mirror scaleX nữa). */}
              {curl && (
                <CurlLeaf
                  ref={leafRef}
                  width={naturalW}
                  height={baseH}
                  cellX={curl.cellX}
                  cellW={curl.cellW}
                  grab={curl.grab}
                  point={curl.point}
                  mirror={curl.mirror}
                  frontBg={
                    useAspectSlots
                      ? "#ffffff"
                      : pageTheme === "paper"
                        ? "#f1e5c8"
                        : pageTheme === "night"
                          ? "#1c1a17"
                          : "#fdfcf8"
                  }
                  backBg={
                    curl.back < 0
                      ? "#262019"
                      : useAspectSlots
                        ? "#ffffff"
                        : pageTheme === "paper"
                          ? "#f1e5c8"
                          : pageTheme === "night"
                            ? "#1c1a17"
                            : "#fdfcf8"
                  }
                  dark={isComic || pageTheme === "night"}
                  strips={pagedActive ? 6 : undefined}
                  front={
                    leafFacesRef.current?.front ??
                    renderFace(cacheRef.current.get(curl.front), false, curl.front, true)
                  }
                  back={
                    leafFacesRef.current?.back ??
                    (curl.back < 0 ? (
                      <div className="page-face" style={{ background: "#262019" }} />
                    ) : (
                      renderFace(cacheRef.current.get(curl.back), false, curl.back, true)
                    ))
                  }
                />
              )}
            </div>
          </div>
        </div>

        {/* Sheet trượt phải (thiết kế v0.3.0): 1 sheet mở tại 1 thời điểm. */}
        {sheet === "menu" && (
          <MenuSheet
            title="Tùy chọn đọc"
            onClose={() => setSheet(null)}
            onOpenSheet={(s) => setSheet(s)}
            bookInfo={bookInfo}
            isComic={isComic}
            showDirectionChoice={showDirectionChoice}
            isTextBook={isTextBook}
            showToc={format === "epub" && (thumbApi.chapterTitles?.length ?? 0) > 0}
            textMode={textMode}
            onSetTextMode={applyTextMode}
            immersive={immersive}
            onToggleImmersive={toggleImmersive}
            twoPage={twoPage}
            onSetTwoPage={(v) => {
              if (v !== twoPage) toggleTwoPage();
            }}
            rtl={rtl}
            onSetRtl={(v) => {
              applyRtlDirection(v);
            }}
            cropAuto={cropAuto}
            onSetCropAuto={(v) => {
              setCropAuto(v);
              if (v) void autoDetectCrop();
              else {
                setCrop(NO_CROP);
                setCropMsg("");
              }
            }}
            crop={crop}
            onCropChange={(c) => setCrop(clampCrop(c))}
            onCropAutoDetect={() => void autoDetectCrop()}
            onCropClear={() => {
              setCrop(NO_CROP);
              setCropMsg("");
            }}
            cropBusy={cropBusy}
            cropMsg={cropMsg}
            zoomLabel={`${fit === "page" ? "Vừa trang" : fit === "width" ? "Vừa rộng" : "Vừa cao"} · ${Math.round(scale * 100)}%`}
            fit={fit}
            onSetFit={setFit}
            zoomPct={Math.round(scale * 100)}
            onZoomIn={() => setZoom((z) => clampZoom(z * 1.2))}
            onZoomOut={() => setZoom((z) => clampZoom(z / 1.2))}
            onZoomReset={() => setZoom(1)}
            bookmarked={bookmarkedHere}
            onToggleBookmark={() => void toggleBookmark()}
            fontLabel={`${fontById(fontId).label} · ${pageTheme === "light" ? "Sáng" : pageTheme === "paper" ? "Giấy" : "Đêm"}`}
            ttsPlaying={ttsState !== "idle"}
            ttsSupported={getTts().supported}
            onToggleTts={toggleTts}
            voices={ttsVoices}
            voiceUri={ttsVoiceURI ?? ""}
            onVoice={(uri) => {
              const v = uri || null;
              setTtsVoiceURI(v);
              try {
                if (v) localStorage.setItem("mio-tts-voice", v);
                else localStorage.removeItem("mio-tts-voice");
              } catch {
                // Bỏ qua lỗi lưu.
              }
            }}
            rate={ttsRate}
            onRate={setTtsRate}
            onDictHint={() => {
              setSheet(null);
              showToast(
                isTextBook
                  ? "Bôi đen 1 đoạn chữ trong sách rồi bấm “Tra từ” để tra từ điển."
                  : "Truyện tranh không tra được từ — chữ nằm trong ảnh.",
              );
            }}
            onOpenStats={onOpenStats}
            onShowInfo={() => showToast(`${title} — ${bookInfo}`)}
          />
        )}
        {sheet === "typo" && (
          <TypoSheet
            title="Chữ & nền trang"
            onClose={() => setSheet(null)}
            onOpenSheet={(s) => setSheet(s)}
            fontSize={fontSize}
            onFontSize={setFontSize}
            lineHeight={lineHeight}
            onLineHeight={setLineHeight}
            fontId={fontId}
            onFontId={setFontId}
            pageTheme={pageTheme}
            onPageTheme={setPageTheme}
          />
        )}
        {sheet === "toc" && (
          <TocSheet
            title="Mục lục"
            onClose={() => setSheet(null)}
            onOpenSheet={(s) => setSheet(s)}
            titles={thumbApi.chapterTitles ?? []}
            currentChapter={cur}
            onJump={jumpTo}
          />
        )}
        {sheet === "search" && (
          <SearchSheet
            title="Tìm trong sách"
            onClose={() => setSheet(null)}
            onOpenSheet={(s) => setSheet(s)}
            query={searchQuery}
            onQuery={setSearchQuery}
            onSearch={() => void runSearch()}
            searching={searching}
            progress={`${searchDone}/${searchTotal}`}
            onCancel={() => searchAbortRef.current?.abort()}
            results={searchResults}
            onJump={jumpToSearchResult}
            searchable={searchApi.search !== null}
          />
        )}
        {sheet === "grid" && (
          <GridSheet
            title="Lưới trang"
            onClose={() => setSheet(null)}
            onOpenSheet={(s) => setSheet(s)}
            total={total}
            currentPage={cur}
            isTextBook={isTextBook}
            chapters={(thumbApi.chapterTitles ?? []).map((t) => ({ title: t, href: "" }))}
            loadThumb={loadThumb}
            onJump={jumpTo}
          />
        )}
        {sheet === "bookmarks" && (
          <BookmarksSheet
            title="Đánh dấu"
            onClose={() => setSheet(null)}
            onOpenSheet={(s) => setSheet(s)}
            bookmarks={bookmarks}
            currentPage={cur}
            currentSub={pagedActive ? subPage : null}
            isTextBook={isTextBook}
            onJump={(b) => void jumpToBookmark(b)}
            onDelete={(id) => {
              void api.bookmarkDelete(id).then(() => refreshBookmarks());
            }}
            onDeleteAll={() => {
              void api
                .bookmarksDeleteAll(bookId)
                .then(() => refreshBookmarks())
                .then(() => showToast("Đã xóa toàn bộ đánh dấu của cuốn này."));
            }}
          />
        )}
        {sheet === "highlights" && (
          <HighlightsSheet
            title="Gạch chân đã lưu"
            onClose={() => setSheet(null)}
            onOpenSheet={(s) => setSheet(s)}
            highlights={highlights}
            onJump={(h) => {
              void jumpTo(h.page).then(() => {
                if (pagedRef.current) setPendingHighlightId(h.id);
              });
            }}
            onDelete={(id) => {
              void api.highlightDelete(id).then(() => refreshHighlights());
            }}
          />
        )}
      </div>

      {/* Thanh dưới: nút lùi / thanh trượt vị trí / nút tới / số trang. */}
      <footer className="botbar">
        <button
          className="botnav"
          onClick={() => flipDir(-1)}
          disabled={
            pagedActive
              ? !canPageStep({ chapter: cur, sub: subPage }, -1, subCount, total)
              : cur <= 0
          }
          title="Trang trước (←)"
        >
          ←
        </button>
        <input
          type="range"
          min={0}
          max={Math.max(0, total - 1)}
          value={sliderVal ?? cur}
          style={{ direction: rtl ? "rtl" : "ltr" }}
          title={`Trang ${(sliderVal ?? cur) + 1} / ${total}`}
          onChange={(e) => setSliderVal(Number(e.target.value))}
          onPointerUp={() => commitSlider()}
          onKeyUp={() => commitSlider()}
          onBlur={() => commitSlider()}
        />
        <button
          className="botnav"
          onClick={() => flipDir(1)}
          disabled={
            pagedActive
              ? !canPageStep({ chapter: cur, sub: subPage }, 1, subCount, total)
              : nextSpread === null
          }
          title="Trang sau (→)"
        >
          →
        </button>
        <span className="botlabel">
          {pagedActive
            ? `${cur + 1} / ${total} · ${subPage + 1}/${subCount}`
            : `${(sliderVal ?? cur) + 1} / ${total}`}
        </span>
      </footer>

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
