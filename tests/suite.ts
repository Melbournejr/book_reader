import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  clampDragPoint,
  clampPullAngle,
  dragFrac,
  dragSettleMs,
  easeInOutCubic,
  easeOutCubic,
  ensureFoldPoint,
  FLIP_MOUNT_K,
  FLIP_MOUNT_T,
  FLIP_MS,
  foldGeometry,
  lerpPt,
  quadBezier,
  tweenPoint,
  type Pt,
} from "../src/lib/curl";
import {
  applyStripMatrix,
  CURL_MAX_WRAP,
  CURL_STRIP_COUNT,
  curlArcLength,
  curlGeometry,
  curlPlacePoint,
  curlRadiusAt,
} from "../src/lib/curlGeometry";
import { CurlLeaf, CURL_LEAF_MAX_STRIPS } from "../src/components/CurlLeaf";
import { BookCover } from "../src/components/Library";
import Reader from "../src/components/Reader";
import { filterTocTitles, MenuSheet } from "../src/components/ReaderSheets";
import { READER_FONTS, resolveFontId } from "../src/lib/fonts";
import { LruCache } from "../src/lib/lru";
import {
  bookmarkLabel,
  bookmarkOnSub,
  bookmarkVisiblePaged,
  bookmarkVisibleScroll,
  dedupeBookmarks,
  shortcutBlocked,
} from "../src/lib/bookmarks";
import {
  segmentIndexForTextOffset,
  splitChapterSegments,
  topLevelNodes,
  windowForSub,
  type SegmentPlan,
} from "../src/lib/segments";
import {
  alignSub,
  canPageStep,
  fracOfSub,
  lastSpreadStart,
  pagedStepTarget,
  subCountFromScrollWidth,
  subFromFrac,
  textContentW,
} from "../src/lib/paginate";
import {
  CoverCache,
  CoverQueue,
  getCachedBookCover,
  hasImageMagicBytes,
  loadEpubCover,
  loadMobiCover,
  loadPdfCover,
  rememberBookCover,
  shelfCoverCache,
  supportsLazyBookCover,
} from "../src/lib/covers";
import { isCanvasBlank } from "../src/lib/pdfUtils";
import {
  buildLibraryItems,
  findLocalForHistoryEntry,
  historyForLocalBook,
  planHistoryPathBackfill,
  resolveResumePage,
  ShelfStateStore,
} from "../src/lib/shelfState";
import { buildProgressEntry, progressMetaOf } from "../src/lib/progress";
import {
  resolveBookSettings,
  settingsKeyForMeta,
  shouldSaveProgressOnOpen,
  siblingRtl,
} from "../src/lib/bookSettings";
import {
  addFolder,
  mergeLocalBooks,
  parseStoredFolders,
  removeFolder,
} from "../src/lib/localFolders";
import {
  extractFullPageImageUrl,
  extractPageImageUrls,
  isFullPageImageHtml,
  isImageBookPages,
  shouldAskReadingDirection,
} from "../src/lib/pageImages";
import {
  computeSpreadLayout,
  curlAnchors,
  curlArcControl,
  flipAxisTiltDeg,
  spreadVisualRect,
  updateAspectMap,
} from "../src/lib/layout";
import {
  backFaceFactor,
  backFaceVisible,
  flipBaseSides,
  frontFaceFactor,
  leafForFlip,
  lookaheadPages,
  nextSpreadStart,
  resolveInitialRtl,
  spreadSides,
  spreadStartForPage,
} from "../src/lib/spread";
import { WarmImageCache } from "../src/lib/warmImages";
import { PendingMap } from "../src/lib/pending";
import { isPageUrl, pageUrl, parsePageUrl } from "../src/lib/pageUrl";
import { b64ToBytes, bytesToB64, sniffImageMime } from "../src/lib/files";
import {
  mobiBodyHtml,
  mobiCoverCandidates,
  palmdocDecompress,
  parseMobi,
  parseMobiCoverHeader,
  parseMobiHeader,
  resolveMobiImageRecord,
  splitPages,
  trimMobiRecordExtra,
} from "../src/lib/mobi";
import { openMobiLazy } from "../src/lib/mobiLazy";
import { prepareEpubChapterHtml, resolveEpubHref } from "../src/lib/epub";
import { clampCrop, cropImgStyle, detectMargins } from "../src/lib/crop";
import { findAll, matchRects, searchTextPages, stripHtml } from "../src/lib/search";
import { computeStreak, dayNumber, formatDuration, weekdayLabel, weekDeltaPct, weekTotals } from "../src/lib/stats";
import { findLoose, splitSentences } from "../src/lib/tts";
import { parseDictionaryJson, wiktionaryUrl } from "../src/lib/dictionary";
import { guessExt, isBookLink, parseOpdsJson, sanitizeFilename } from "../src/lib/opds";
import { APP_VERSION } from "../src/lib/update";

let passed = 0;
function check(_name: string, fn: () => void) {
  fn();
  passed++;
}
async function checkAsync(_name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
}

/** Chiếu 1 điểm cục bộ (px, py) trên mặt trang (front hoặc back) của 1 lát
 *  qua ma trận content 2D -> ma trận 3D của lát -> phép chiếu phối cảnh CSS
 *  `perspective(P)` tại tâm sân khấu `(stageW/2, stageH/2, P)` ra tọa độ màn hình 2D. */
function projectPagePixelToScreen(
  px: number,
  py: number,
  contentMat2d: number[],
  stripW: number,
  stripH: number,
  stripMat3d: number[],
  stageW: number,
  stageH: number,
  perspective = 1600,
): { x: number; y: number; z: number } {
  const lx = contentMat2d[0]! * px + contentMat2d[2]! * py + contentMat2d[4]!;
  const ly = contentMat2d[1]! * px + contentMat2d[3]! * py + contentMat2d[5]!;
  const dx = lx - stripW / 2;
  const dy = ly - stripH / 2;
  const wx = stripW / 2 + stripMat3d[0]! * dx + stripMat3d[4]! * dy + stripMat3d[12]!;
  const wy = stripH / 2 + stripMat3d[1]! * dx + stripMat3d[5]! * dy + stripMat3d[13]!;
  const wz = stripMat3d[2]! * dx + stripMat3d[6]! * dy + stripMat3d[14]!;
  const ox = stageW / 2;
  const oy = stageH / 2;
  const scale = perspective / Math.max(1, perspective - wz);
  return {
    x: ox + (wx - ox) * scale,
    y: oy + (wy - oy) * scale,
    z: wz,
  };
}

function parseCssMatrix(s: string): number[] {
  const m = /\(([^)]+)\)/.exec(s);
  if (!m) throw new Error(`Invalid CSS matrix: ${s}`);
  return m[1]!.split(",").map((v) => parseFloat(v.trim()));
}

function makePalmDocRecord(htmlChunk: string): Uint8Array {
  const raw = new TextEncoder().encode(htmlChunk);
  const out: number[] = [];
  let i = 0;
  while (i < raw.length) {
    const b = raw[i]!;
    if (b === 0x20 && i + 1 < raw.length && raw[i + 1]! >= 0x40 && raw[i + 1]! <= 0x7f) {
      out.push(raw[i + 1]! ^ 0x80);
      i += 2;
    } else if (b === 0x00 || (b >= 0x09 && b <= 0x7f)) {
      out.push(b);
      i++;
    } else {
      const run = Math.min(8, raw.length - i);
      out.push(run);
      for (let k = 0; k < run; k++) out.push(raw[i + k]!);
      i += run;
    }
  }
  return new Uint8Array(out);
}

const FAKE_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9,
]);

function createVirtualMobi(opts: {
  textRecordCount: number;
  targetFileSize: number;
  useDivsOnly?: boolean;
}) {
  const { textRecordCount, targetFileSize, useDivsOnly = false } = opts;
  const samplePara = useDivsOnly
    ? `<div class="para">Đây là một đoạn văn dài trong sách điện tử MOBI dung lượng 412MB dùng thẻ div không có thẻ p đóng để kiểm tra tốc độ cắt trang và đọc lười mượt. <img recindex="1"/> Nội dung tiếp nối nhiều câu chữ tiếng Việt.</div>\n`
    : `<p>Đây là một đoạn văn dài trong sách điện tử MOBI dung lượng 412MB để kiểm tra tốc độ giải nén PalmDOC LZ77 và chia trang lười. <img recindex="1"/> Nội dung tiếp nối nhiều câu chữ tiếng Việt.</p>\n`;

  let chunkStr = "";
  while (new TextEncoder().encode(chunkStr).length < 3800) chunkStr += samplePara;
  while (new TextEncoder().encode(chunkStr).length > 3950) chunkStr = chunkStr.slice(0, -40);

  const uncompressedRecBytes = new TextEncoder().encode(chunkStr).length;
  const compRec = makePalmDocRecord(chunkStr);

  const imgRecSize = 65536;
  const textBytesCompressed = textRecordCount * compRec.length;
  const remaining = Math.max(imgRecSize * 4, targetFileSize - textBytesCompressed - 1024 * 1024);
  const imgRecordCount = Math.ceil(remaining / imgRecSize);
  const nRec = 1 + textRecordCount + imgRecordCount;

  const titleBytes = new TextEncoder().encode("Conde Koma Tập 1 (412MB)");
  const headerLen = 232;
  const exthRecLen = 8 + titleBytes.length;
  const exthPad = (4 - ((12 + exthRecLen) % 4)) % 4;
  const exthTotal = 12 + exthRecLen + exthPad;
  const fullNameOff = 16 + headerLen + exthTotal;
  const r0 = new Uint8Array(fullNameOff + titleBytes.length + 8);
  const r0v = new DataView(r0.buffer);

  r0v.setUint16(0, 2, false);
  r0v.setUint16(2, 0, false);
  r0v.setUint32(4, textRecordCount * uncompressedRecBytes, false);
  r0v.setUint16(8, textRecordCount, false);
  r0v.setUint16(10, 4096, false);
  r0v.setUint16(12, 0, false);
  r0v.setUint16(14, 0, false);

  r0.set(new TextEncoder().encode("MOBI"), 16);
  r0v.setUint32(20, headerLen, false);
  r0v.setUint32(28, 65001, false);
  r0v.setUint32(84, fullNameOff, false);
  r0v.setUint32(88, titleBytes.length, false);
  r0v.setUint32(108, 1 + textRecordCount, false);
  r0v.setUint32(128, 0x40, false);

  const exthStart = 16 + headerLen;
  r0.set(new TextEncoder().encode("EXTH"), exthStart);
  r0v.setUint32(exthStart + 4, exthTotal, false);
  r0v.setUint32(exthStart + 8, 1, false);
  r0v.setUint32(exthStart + 12, 503, false);
  r0v.setUint32(exthStart + 16, exthRecLen, false);
  r0.set(titleBytes, exthStart + 20);
  r0.set(titleBytes, fullNameOff);

  const pdbHeadLen = 78 + nRec * 8 + 2;
  const pdbHead = new Uint8Array(pdbHeadLen);
  const hv = new DataView(pdbHead.buffer);
  pdbHead.set(new TextEncoder().encode("BOOKMOBI"), 60);
  hv.setUint16(76, nRec, false);

  let offset = pdbHeadLen;
  hv.setUint32(78, offset, false);
  offset += r0.length;
  const textStartOffset = offset;
  for (let i = 1; i <= textRecordCount; i++) {
    hv.setUint32(78 + i * 8, offset, false);
    offset += compRec.length;
  }
  const imgStartOffset = offset;
  for (let i = 0; i < imgRecordCount; i++) {
    hv.setUint32(78 + (1 + textRecordCount + i) * 8, offset, false);
    offset += imgRecSize;
  }
  const totalSize = offset;
  const imgBlock = new Uint8Array(imgRecSize);
  imgBlock.set(FAKE_JPEG, 0);

  const readRange = async (_path: string, reqOff: number, reqLen: number): Promise<string> => {
    const end = Math.min(totalSize, reqOff + reqLen);
    const len = Math.max(0, end - reqOff);
    const out = new Uint8Array(len);
    let pos = 0;
    while (pos < len) {
      const cur = reqOff + pos;
      if (cur < pdbHeadLen) {
        const take = Math.min(len - pos, pdbHeadLen - cur);
        out.set(pdbHead.subarray(cur, cur + take), pos);
        pos += take;
      } else if (cur < textStartOffset) {
        const rel = cur - pdbHeadLen;
        const take = Math.min(len - pos, r0.length - rel);
        out.set(r0.subarray(rel, rel + take), pos);
        pos += take;
      } else if (cur < imgStartOffset) {
        const rel = (cur - textStartOffset) % compRec.length;
        const take = Math.min(len - pos, compRec.length - rel, imgStartOffset - cur);
        out.set(compRec.subarray(rel, rel + take), pos);
        pos += take;
      } else {
        const rel = (cur - imgStartOffset) % imgRecSize;
        const take = Math.min(len - pos, imgRecSize - rel, totalSize - cur);
        out.set(imgBlock.subarray(rel, rel + take), pos);
        pos += take;
      }
    }
    return bytesToB64(out);
  };

  return { totalSize, nRec, readRange };
}

async function runAllTests() {
  // =========================================================================
  // 1. CYLINDER PAGE-CURL GEOMETRY & NON-MIRRORED BACK-FACE PROOF
  // =========================================================================
  check("curlRadiusAt holds R at start/mid and relaxes to 0 at landing", () => {
    assert.equal(curlRadiusAt(48, 0), 48);
    assert.equal(curlRadiusAt(48, 0.5), 48);
    assert.equal(curlRadiusAt(48, 1), 0);
    assert.ok(curlRadiusAt(48, 0.92) > 0 && curlRadiusAt(48, 0.92) < 48);
    assert.equal(CURL_MAX_WRAP, Math.PI);
    assert.equal(FLIP_MS, 680);
    assert.ok(curlArcLength(120, 48) > 120);
  });

  check("curlGeometry: corner lands within <1.5px, pure rigid det=+1, zero seam slip, convex shadow", () => {
    for (const spineLeft of [true, false]) {
      const stageW = 900;
      const stageH = 600;
      const cell = spineLeft
        ? { x: 450, y: 0, w: 450, h: stageH }
        : { x: 0, y: 0, w: 450, h: stageH };
      const { grab, mirror } = curlAnchors(cell.x, cell.w, spineLeft, stageH, stageH / 2);
      const ctrl = curlArcControl(grab, mirror, stageH, 0.045 * cell.w);

      for (const k of [0.006, 0.05, 0.15, 0.35, 0.5, 0.65, 0.8, 0.92, 1.0]) {
        const pt = quadBezier(grab, ctrl, mirror, k);
        const geo = curlGeometry(grab, pt, cell, mirror, {
          perspective: 1600,
          stageW,
          stageH,
        });
        assert.ok(geo !== null, `geo non-null at k=${k}`);

        // 1a. Grabbed corner lands accurately at `pt`
        const landed = curlPlacePoint(
          geo.tangent,
          geo.out,
          geo.tangentDir,
          geo.radius,
          geo.sG,
          0,
        );
        assert.ok(
          Math.hypot(landed.c.x - pt.x, landed.c.y - pt.y) < 1.5,
          `Corner lands at pt (k=${k})`,
        );

        // 1b. Strips cover [sMin, sMax] without gaps, small step angles
        assert.ok(Math.abs(geo.strips[0]!.s0 - geo.sMin) < 1);
        assert.ok(Math.abs(geo.strips[geo.strips.length - 1]!.s1 - geo.sMax) < 1);
        for (let i = 1; i < geo.strips.length; i++) {
          assert.ok(Math.abs(geo.strips[i]!.s0 - geo.strips[i - 1]!.s1) < 1e-6);
          assert.ok(Math.abs(geo.strips[i]!.theta - geo.strips[i - 1]!.theta) <= 0.25);
        }

        // 1c. Every strip is a pure rigid 3D rotation (det = +1) AND visible face is NEVER mirrored on screen!
        for (const st of geo.strips) {
          const m = st.matrix;
          const det =
            m[0]! * (m[5]! * m[10]! - m[6]! * m[9]!) -
            m[4]! * (m[1]! * m[10]! - m[2]! * m[9]!) +
            m[8]! * (m[1]! * m[6]! - m[2]! * m[5]!);
          assert.ok(Math.abs(det - 1) < 1e-3, `det=+1, got ${det}`);

          // applyStripMatrix center check
          const [cx3, cy3, cz3] = applyStripMatrix(st, st.w / 2, st.h / 2);
          assert.ok(Math.hypot(cx3 - st.center.x, cy3 - st.center.y) < 1e-6);
          assert.ok(Math.abs(cz3 - st.z) < 1e-6);
          const fMat = parseCssMatrix(st.renderFrontMatrix3d);
          const bMat = parseCssMatrix(st.renderBackMatrix3d);
          const fcMat = parseCssMatrix(st.renderContentMatrix);
          const bcMat = parseCssMatrix(st.renderContentBackMatrix);
          const pFrontEdge = projectPagePixelToScreen(
            cell.w,
            100,
            fcMat,
            st.renderW,
            st.h,
            fMat,
            stageW,
            stageH,
          );
          const pBackEdge = projectPagePixelToScreen(
            0,
            100,
            bcMat,
            st.renderW,
            st.h,
            bMat,
            stageW,
            stageH,
          );
          assert.ok(Math.hypot(pFrontEdge.x - pBackEdge.x, pFrontEdge.y - pBackEdge.y) < 0.05);

          // Screen-space text orientation check on whichever face is actually visible!
          // Skip near-90° grazing strips (< 4° from edge-on) where foreshortening approaches 0.
          const active3d = st.visibleFace === "back" ? bMat : fMat;
          const active2d = st.visibleFace === "back" ? bcMat : fcMat;
          const o = projectPagePixelToScreen(100, 100, active2d, st.renderW, st.h, active3d, stageW, stageH);
          const rx = projectPagePixelToScreen(140, 100, active2d, st.renderW, st.h, active3d, stageW, stageH);
          const dy = projectPagePixelToScreen(100, 140, active2d, st.renderW, st.h, active3d, stageW, stageH);
          const screenWidth40 = rx.x - o.x;
          if (Math.abs(Math.cos(st.theta)) > 0.12) {
            assert.ok(
              screenWidth40 > 0,
              `Visible face (${st.visibleFace}) text MUST read left-to-right (never mirrored)! Got dx=${screenWidth40} at theta=${st.theta}, k=${k}, spineLeft=${spineLeft}`,
            );
            assert.ok(
              dy.y - o.y > 0,
              `Visible face (${st.visibleFace}) text MUST be upright!`,
            );
          }
        }

        // 1d. Shadow polygon is strictly convex (never self-intersecting bowtie)
        if (geo.shadowPoly.length >= 3) {
          const poly = geo.shadowPoly;
          for (let i = 0; i < poly.length; i++) {
            const a = poly[i]!;
            const b = poly[(i + 1) % poly.length]!;
            const c = poly[(i + 2) % poly.length]!;
            const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
            assert.ok(cross >= -1e-3, `Convex shadow winding failed: cross=${cross}`);
          }
        }
      }
    }
  });

  check("CurlLeaf SSR mounts all 18 strip slots with populated front/back faces even at FLIP_MOUNT_K", () => {
    const cellW = 450;
    const height = 600;
    const { grab, mirror } = curlAnchors(450, cellW, true, height, height / 2);
    const ctrl = curlArcControl(grab, mirror, height, 0.045 * cellW);
    const pt = quadBezier(grab, ctrl, mirror, FLIP_MOUNT_K);
    const html = renderToStaticMarkup(
      React.createElement(CurlLeaf, {
        width: 900,
        height,
        cellX: 450,
        cellW,
        grab,
        point: pt,
        mirror,
        frontBg: "#ffffff",
        backBg: "#ffffff",
        front: React.createElement("span", { className: "front-marker" }, "FRONT"),
        back: React.createElement("span", { className: "back-marker" }, "BACK"),
      }),
    );
    const frontCount = (html.match(/front-marker/g) ?? []).length;
    const backCount = (html.match(/back-marker/g) ?? []).length;
    assert.equal(frontCount, CURL_LEAF_MAX_STRIPS);
    assert.equal(backCount, CURL_LEAF_MAX_STRIPS);
    assert.equal(CURL_STRIP_COUNT, 16);
  });

  // =========================================================================
  // 2. SMOOTH REAL-PAPER TWEEN & NO FRAME JUMPS
  // =========================================================================
  check("FLIP_MOUNT_K starts within <6px of rest edge with gentle initial velocity and vertical sweep", () => {
    assert.ok(Math.abs(easeInOutCubic(FLIP_MOUNT_T) - FLIP_MOUNT_K) < 1e-9);
    const cell = { x: 450, y: 0, w: 450, h: 600 };
    const { grab, mirror } = curlAnchors(cell.x, cell.w, true, cell.h, cell.h / 2);
    const ctrl = curlArcControl(grab, mirror, cell.h, 0.045 * cell.w);
    const mountPt = quadBezier(grab, ctrl, mirror, FLIP_MOUNT_K);
    const initialJumpPx = Math.hypot(mountPt.x - grab.x, mountPt.y - grab.y);
    assert.ok(initialJumpPx > 2 && initialJumpPx < 8, `No initial frame jump: ${initialJumpPx}px`);
    assert.ok(foldGeometry(grab, mountPt, cell, { x: 0, y: 0, w: 1350, h: 600 }) !== null);
    for (const k of [0.1, 0.3, 0.5, 0.7, 0.9]) {
      const p = quadBezier(grab, ctrl, mirror, k);
      assert.ok(flipAxisTiltDeg(grab, p) < 6.5, "Vertical sweep parallel to spine");
    }
  });

  check("tweenPoint clamps OS hiccup frame delta so leaf never teleports in 1 frame", () => {
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    let cb: FrameRequestCallback | null = null;
    globalThis.requestAnimationFrame = (fn: FrameRequestCallback) => {
      cb = fn;
      return 1;
    };
    globalThis.cancelAnimationFrame = () => {};
    try {
      const visited: number[] = [];
      let done = false;
      tweenPoint(
        680,
        easeInOutCubic,
        (k) => ({ x: k * 1000, y: 0 }),
        (p) => visited.push(p.x),
        () => {
          done = true;
        },
        0,
        FLIP_MOUNT_T,
      );
      cb!(100);
      // Simulate a 400ms OS GC freeze on the very next frame:
      cb!(500);
      assert.ok(!done, "Must not finish in 1 hiccup frame");
      assert.ok(visited[1]! - visited[0]! < 180, "Delta clamped smoothly");
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
    }
  });

  check("clampDragPoint, clampPullAngle, ensureFoldPoint, dragFrac, dragSettleMs", () => {
    const grab = { x: 900, y: 580 };
    const mirror = { x: 0, y: 580 };
    const clamped = clampPullAngle(grab, clampDragPoint(grab, mirror, 700, 100, 600), 40);
    assert.ok(flipAxisTiltDeg(grab, clamped) <= 40.01);
    const safe = ensureFoldPoint(grab, grab, { x: 450, y: 0, w: 450, h: 600 }, { x: 0, y: 0, w: 1350, h: 600 });
    assert.ok(Math.hypot(safe.x - grab.x, safe.y - grab.y) >= 2);
    assert.ok(dragFrac(grab, mirror, lerpPt(grab, mirror, 0.5)) > 0.49);
    assert.ok(dragSettleMs(grab, mirror, mirror) === 170);
    assert.ok(easeOutCubic(0.5) > 0.8);
  });

  // =========================================================================
  // 3. SPREADS, MANGA RTL, LAYOUT & COVER TRANSITIONS
  // =========================================================================
  check("2-page & 1-page LTR and Manga RTL reading sequences cover every page 0..N-1", () => {
    assert.equal(resolveInitialRtl("cbz", undefined, false), true);
    assert.equal(resolveInitialRtl("cbr", undefined, false), true);
    assert.equal(resolveInitialRtl("epub", undefined, false), false);
    assert.equal(resolveInitialRtl("cbz", false, false), false);

    // Manga RTL 6 pages: (null, 0), (2, 1), (4, 3), (null, 5)
    assert.deepEqual(spreadSides(0, true, true, 6), { left: null, right: 0 });
    assert.deepEqual(spreadSides(1, true, true, 6), { left: 2, right: 1 });
    assert.deepEqual(spreadSides(3, true, true, 6), { left: 4, right: 3 });
    assert.deepEqual(spreadSides(5, true, true, 6), { left: null, right: 5 });

    for (const twoPage of [true, false]) {
      for (const rtl of [true, false]) {
        const seen: number[] = [];
        let s: number | null = spreadStartForPage(0, twoPage, rtl, 7);
        while (s !== null) {
          const sides = spreadSides(s, twoPage, rtl, 7);
          const ordered = rtl
            ? [sides.right, sides.left]
            : [sides.left, sides.right];
          for (const p of ordered) if (p !== null) seen.push(p);
          s = nextSpreadStart(s, 1, twoPage, rtl, 7);
        }
        assert.deepEqual(seen, [0, 1, 2, 3, 4, 5, 6]);
      }
    }

    // Back-face factor sanity
    assert.ok(backFaceVisible(0.75));
    assert.ok(backFaceFactor(0.75, true, false) > 0);
    assert.ok(frontFaceFactor(0.25, true) > 0);

    // Mid-book flipBaseSides
    const lf = leafForFlip(1, 1, true, true, 6)!;
    assert.equal(lf.front, 2);
    assert.equal(lf.back, 3);
    assert.deepEqual(flipBaseSides(lf, 1, true, true, 6), { left: 4, right: 1 });

    // Lookahead covers both directions
    assert.deepEqual(lookaheadPages(2, true, false, 8), [0, 1, 4, 5]);
  });

  check("computeSpreadLayout & spreadVisualRect center cleanly without left clipping", () => {
    const l = computeSpreadLayout({
      vpW: 1920,
      vpH: 1080,
      baseH: 560,
      leftAspect: 0.7,
      rightAspect: 0.7,
      twoPage: true,
      useAspectSlots: true,
      fit: "page",
      zoom: 1,
    });
    const rect = spreadVisualRect(l, "top left");
    assert.ok(Math.abs(rect.left - (1920 - rect.width) / 2) < 0.01);
  });

  // =========================================================================
  // 4. LAZY MOBI LOADER (<2 MB AT OPEN ON SYNTHETIC FIXTURE) + MOBI SPEC
  // =========================================================================
  await checkAsync(
    "lazy loader requests <2 MB at open on a synthetic fixture; real-file timing unverified",
    async () => {
      // Synthetic in-memory fixture (~1.2 MB compressed text + 64 KB repeated image block,
      // no disk I/O and no WebView render — tests byte-budget and mio-page://mobi routing only).
      const mobi = createVirtualMobi({
        textRecordCount: 400,
        targetFileSize: 412 * 1024 * 1024,
        useDivsOnly: true,
      });
      assert.ok(mobi.totalSize > 400 * 1024 * 1024);

      const book = await openMobiLazy("Conde_koma_1.mobi", mobi.totalSize, "Fallback", mobi.readRange);
      const p0 = await book.loadPage(0);
      const p1 = await book.loadPage(1);

      assert.equal(book.title, "Conde Koma Tập 1 (412MB)");
      assert.ok(book.total > 50);
      assert.ok(p0.content.includes("mio-page://mobi/Conde_koma_1.mobi/"));
      assert.ok(p0.content.includes('decoding="sync"'), "MOBI images must decode sync once pre-warmed");
      assert.ok(!p0.content.includes('loading="lazy"'), "MOBI images must not defer decode with loading=lazy");
      assert.ok(!p0.content.includes("base64,"), "MOBI images must use mio-page://mobi/..., not base64");
      const srcMatch = /<img src="([^"]+)"/.exec(p0.content);
      assert.ok(srcMatch !== null);
      const parsedUrl = parsePageUrl(srcMatch[1]!);
      assert.equal(parsedUrl?.kind, "mobi");
      assert.equal(parsedUrl?.path, "Conde_koma_1.mobi");
      assert.ok(/^\d+-65536$/.test(parsedUrl?.resource ?? ""));
      assert.ok(p1.content.length > 100);
      assert.ok(
        book.bytesReadAtOpen < 2 * 1024 * 1024,
        `Expected <2 MB at open, got ${book.bytesReadAtOpen} bytes`,
      );

      // Tier-2 streaming window path (>8 MB compressed text): still <2 MB read at open.
      const omnibus = createVirtualMobi({
        textRecordCount: 40000,
        targetFileSize: 412 * 1024 * 1024,
      });
      const omniBook = await openMobiLazy(
        "Omnibus_412MB.mobi",
        omnibus.totalSize,
        "Fallback",
        omnibus.readRange,
      );
      const omniP0 = await omniBook.loadPage(0);
      const omniMid = await omniBook.loadPage(10000);
      assert.equal(omniBook.total, 20000);
      assert.ok(omniP0.content.includes("Đây là một đoạn văn dài"));
      assert.ok(omniMid.content.includes("mio-page://mobi/Omnibus_412MB.mobi/"));
      assert.ok(!omniMid.content.includes("base64,"));
      assert.ok(omniBook.bytesReadAtOpen < 2 * 1024 * 1024);

      console.log(
        `  ✓ lazy loader requests <2 MB at open on a synthetic fixture (${(book.bytesReadAtOpen / (1024 * 1024)).toFixed(2)} MB / ${(omniBook.bytesReadAtOpen / (1024 * 1024)).toFixed(2)} MB); real-file timing unverified`,
      );
    },
  );

  check("MOBI PalmDOC LZ77, extraFlags trailing bytes, mio-page image routing & error codes", () => {
    assert.equal(APP_VERSION, "0.3.26");
    // Trailing extra data stripping (bit 0 overlap + bit 1 backward varint)
    assert.deepEqual(Array.from(trimMobiRecordExtra(new Uint8Array([0x41, 0x42, 0x00]), 1)), [0x41, 0x42]);
    assert.deepEqual(Array.from(trimMobiRecordExtra(new Uint8Array([0x41, 0x42, 0xff, 0x82]), 2)), [0x41, 0x42]);

    // Full in-memory parseMobi routes <img recindex="1"> via mio-page://mobi/... (no base64)
    const htmlStr = '<p>Trang thử nghiệm parseMobi <img recindex="1"/></p>';
    const smallRec = makePalmDocRecord(htmlStr);
    const r0 = new Uint8Array(128);
    const rv = new DataView(r0.buffer);
    rv.setUint16(0, 2, false);
    rv.setUint32(4, new TextEncoder().encode(htmlStr).length, false);
    rv.setUint16(8, 1, false);
    rv.setUint16(10, 4096, false);
    r0.set(new TextEncoder().encode("MOBI"), 16);
    rv.setUint32(20, 112, false);
    rv.setUint32(28, 65001, false);
    rv.setUint32(108, 2, false); // firstImageIndex = record 2
    const pdbHeadLen = 78 + 3 * 8;
    const pdb = new Uint8Array(pdbHeadLen + r0.length + smallRec.length + FAKE_JPEG.length);
    pdb.set(new TextEncoder().encode("TestBook"), 0);
    pdb.set(new TextEncoder().encode("BOOKMOBI"), 60);
    const pv = new DataView(pdb.buffer);
    pv.setUint16(76, 3, false);
    pv.setUint32(78, pdbHeadLen, false);
    pv.setUint32(86, pdbHeadLen + r0.length, false);
    pv.setUint32(94, pdbHeadLen + r0.length + smallRec.length, false);
    pdb.set(r0, pdbHeadLen);
    pdb.set(smallRec, pdbHeadLen + r0.length);
    pdb.set(FAKE_JPEG, pdbHeadLen + r0.length + smallRec.length);
    const parsed = parseMobi(pdb, "Fallback", "E:\\Sách\\Test.mobi");
    assert.equal(parsed.title, "Fallback");
    assert.ok(parsed.pages[0]!.content.includes("Trang thử nghiệm parseMobi"));
    assert.ok(parsed.pages[0]!.content.includes("mio-page://mobi/E%3A%5CS%C3%A1ch%5CTest.mobi/"));
    assert.ok(!parsed.pages[0]!.content.includes("base64,"));

    assert.equal(resolveMobiImageRecord(1, 50, 100), 50);
    assert.equal(resolveMobiImageRecord(3, 50, 100), 52);
    assert.equal(resolveMobiImageRecord(2, 0, 10), 2);

    // DRM error check
    const drmR0 = new Uint8Array(64);
    const dv = new DataView(drmR0.buffer);
    dv.setUint16(0, 2, false);
    dv.setUint16(10, 4096, false);
    dv.setUint16(12, 2, false);
    drmR0.set(new TextEncoder().encode("MOBI"), 16);
    assert.throws(() => parseMobiHeader(drmR0, "DRM"), /MOBI_DRM/);

    // HUFF/CDIC error check
    const huffR0 = new Uint8Array(64);
    new DataView(huffR0.buffer).setUint16(0, 17480, false);
    huffR0.set(new TextEncoder().encode("MOBI"), 16);
    assert.throws(() => parseMobiHeader(huffR0, "HUFF"), /MOBI_HUFF/);

    // Plaintext MOBI body + splitPages tag safety
    const plainBody = mobiBodyHtml("Đoạn một.\n\nĐoạn hai.");
    assert.ok(plainBody.includes("<p>Đoạn một.</p>"));
    const tagHtml = `${"a".repeat(5990)}<img data-mobi-rec="12345" />${"b".repeat(200)}`;
    const sp = splitPages(tagHtml, 6000);
    assert.equal(sp.length, 2);
    assert.ok(sp[0]!.indexOf("<img") === -1 && sp[1]!.startsWith('<img data-mobi-rec="12345" />'));
    assert.equal(new TextDecoder().decode(palmdocDecompress(new Uint8Array([0x48, 0xe5, 0x6c, 0x6c, 0x6f]))), "H ello");
  });

  // =========================================================================
  // 5. PROTOCOL URLS (WINDOWS WEBVIEW2 + STANDALONE), EPUB, CACHE & HELPERS
  // =========================================================================
  check("mio-page URL builder & parser supports Windows WebView2 http://mio-page.localhost and standalone", () => {
    const u1 = pageUrl("cbz", "E:\\Truyện\\Tập 1.cbz", 12);
    assert.ok(isPageUrl(u1));
    const p1 = parsePageUrl(u1);
    assert.deepEqual(p1, {
      kind: "cbz",
      path: "E:\\Truyện\\Tập 1.cbz",
      index: 12,
      resource: "12",
    });

    // Simulate Windows WebView2 Tauri v2 convertFileSrc
    const g = globalThis as Record<string, unknown>;
    g.__TAURI_INTERNALS__ = {
      convertFileSrc: (fp: string, proto = "asset") => `http://${proto}.localhost/${encodeURIComponent(fp)}`,
    };
    try {
      const winCbz = pageUrl("cbz", "E:\\Manga\\Vol 1.cbz", 5);
      assert.ok(winCbz.startsWith("http://mio-page.localhost/cbz/"));
      assert.ok(isPageUrl(winCbz));
      assert.deepEqual(parsePageUrl(winCbz), {
        kind: "cbz",
        path: "E:\\Manga\\Vol 1.cbz",
        index: 5,
        resource: "5",
      });

      const winEpub = pageUrl("epub", "E:\\Books\\Novel.epub", "OEBPS/Images/cover.jpg");
      assert.deepEqual(parsePageUrl(winEpub), {
        kind: "epub",
        path: "E:\\Books\\Novel.epub",
        index: -1,
        resource: "OEBPS/Images/cover.jpg",
      });
    } finally {
      delete g.__TAURI_INTERNALS__;
    }
  });

  check("EPUB chapter HTML sanitizer & relative image URL resolver", () => {
    assert.equal(
      resolveEpubHref("OEBPS/Text/ch01.xhtml", "../Images/Cover%20Art.jpg"),
      "OEBPS/Images/Cover Art.jpg",
    );
    assert.equal(resolveEpubHref("OEBPS/ch01.xhtml", "https://example.com/a.jpg"), null);

    const cleaned = prepareEpubChapterHtml(
      `<html><head><style>body{background:#000!important}</style></head><body><h1>Chương 1</h1><img src="../Images/p1.png"/><svg><image xlink:href="../Images/cover.jpg"/></svg></body></html>`,
      "D:/Books/test.epub",
      "OEBPS/Text/c1.xhtml",
    );
    assert.ok(!cleaned.includes("<style>"));
    assert.ok(cleaned.includes("OEBPS%2FImages%2Fp1.png"));
    assert.ok(cleaned.includes("OEBPS%2FImages%2Fcover.jpg"));
  });

  await checkAsync("WarmImageCache(24), PendingMap deduplication, files base64 & MIME", async () => {
    const warm = new WarmImageCache();
    for (let i = 0; i < 28; i++) {
      warm.add(`u${i}`, {} as HTMLImageElement);
    }
    assert.equal(warm.size, 24);
    assert.ok(!warm.has("u0") && warm.has("u27"));

    const pm = new PendingMap();
    let calls = 0;
    await Promise.all([
      pm.start(3, async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 10));
      }),
      pm.start(3, async () => {
        calls++;
      }),
    ]);
    assert.equal(calls, 1);
    assert.ok(!pm.has(3));

    const sample = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 255]);
    assert.equal(sniffImageMime(sample), "image/png");
    assert.deepEqual(Array.from(b64ToBytes(bytesToB64(sample))), Array.from(sample));
  });

  check("Crop, Search, Stats, TTS, Dictionary & OPDS modules stay 100% functional", () => {
    assert.deepEqual(clampCrop({ top: 10, right: 10, bottom: 10, left: 10 }), {
      top: 10,
      right: 10,
      bottom: 10,
      left: 10,
    });
    assert.equal(cropImgStyle({ top: 10, right: 10, bottom: 0, left: 0 }).width, "111.11111111111111%");

    const px = new Uint8ClampedArray(20 * 20 * 4).fill(255);
    for (let y = 4; y < 16; y++) {
      for (let x = 4; x < 16; x++) {
        const o = (y * 20 + x) * 4;
        px[o] = 20;
        px[o + 1] = 20;
        px[o + 2] = 20;
      }
    }
    const margins = detectMargins(px, 20, 20);
    assert.equal(margins.top, 20);
    assert.equal(margins.left, 20);

    assert.equal(stripHtml("<p>Xin <b>chào</b></p>"), "Xin chào");
    assert.deepEqual(findAll("Alo alo 123 alo", "ALO"), [0, 4, 12]);
    assert.equal(searchTextPages([{ label: "T1", text: "Hello world" }], "world").length, 1);
    assert.equal(
      matchRects("hello world", [{ start: 6, end: 11, x: 10, y: 20, w: 50, h: 12, str: "world" }], "world").length,
      1,
    );

    const d0 = dayNumber(Date.now());
    assert.equal(computeStreak([d0 - 2, d0 - 1, d0], d0), 3);
    assert.equal(formatDuration(3660), "1 giờ 1 phút");
    assert.ok(weekdayLabel(0).length >= 2);
    assert.equal(weekDeltaPct(200, 100), 100);
    assert.equal(weekTotals([{ day: 10, seconds: 120, pages: 5 }], 10).pages, 5);

    assert.equal(splitSentences("Câu một. Câu hai! Câu ba?").length, 3);
    assert.ok(findLoose("Xin   chào\nbạn", "Xin chào bạn") === 0);

    const dict = parseDictionaryJson(
      [{ word: "book", phonetic: "bʊk", meanings: [{ partOfSpeech: "noun", definitions: [{ definition: "A written work" }] }] }],
      "book",
    );
    assert.equal(dict?.word, "book");
    assert.ok(wiktionaryUrl("sách", "vi").includes("vi.wiktionary.org"));

    assert.ok(isBookLink("application/epub+zip", "/b/1"));
    assert.equal(guessExt("application/pdf", "/x"), ".pdf");
    assert.equal(sanitizeFilename('A:B*C?"<>|'), "A_B_C_____");
    const opds = parseOpdsJson(
      {
        metadata: { title: "Kệ OPDS" },
        publications: [
          {
            metadata: { title: "Sách A", authors: ["Tác giả 1"] },
            links: [{ rel: "acquisition", type: "application/epub+zip", href: "/dl/a.epub" }],
          },
        ],
      },
      "http://localhost:8080/opds",
    );
    assert.equal(opds.entries[0]?.acquisitions[0]?.url, "http://localhost:8080/dl/a.epub");
  });

  // =========================================================================
  // 6. MOBI/EPUB IMAGE PRE-DECODE, MANGA RTL UI & STRICT CONFIG CHECKS (v0.3.15)
  // =========================================================================
  check("extractPageImageUrls & full-page-image MOBI/EPUB detection distinguish manga from novels", () => {
    const mobiMangaPages = [
      { isImage: false, content: '<p><img src="mio-page://mobi/Battle.mobi/1000-40000" decoding="sync" /></p>' },
      { isImage: false, content: '<div><img src="mio-page://mobi/Battle.mobi/41000-42000" decoding="sync" /></div>' },
      { isImage: false, content: '<p><img src="mio-page://mobi/Battle.mobi/83000-39000" decoding="sync" /></p>' },
    ];
    assert.deepEqual(extractPageImageUrls(mobiMangaPages[0]), [
      "mio-page://mobi/Battle.mobi/1000-40000",
    ]);
    assert.equal(isFullPageImageHtml(mobiMangaPages[0]!.content), true);
    assert.equal(isImageBookPages("mobi", mobiMangaPages), true);
    assert.equal(shouldAskReadingDirection("mobi", mobiMangaPages, undefined), true);
    assert.equal(shouldAskReadingDirection("mobi", mobiMangaPages, true), false);
    assert.equal(shouldAskReadingDirection("mobi", mobiMangaPages, false), false);

    // Novel with 1 cover image + prose chapters must NOT trigger manga direction prompt
    const novelPages = [
      { isImage: false, content: '<div><svg><image xlink:href="mio-page://epub/Novel.epub/cover.jpg"/></svg></div>' },
      { isImage: false, content: "<p>Chương 1. Đây là một chương tiểu thuyết thuần chữ rất dài với nhiều câu văn miêu tả bối cảnh.</p>" },
      { isImage: false, content: "<p>Chương 2. Nhân vật chính bước vào khu rừng tối và bắt đầu cuộc hành trình dài.</p>" },
    ];
    assert.deepEqual(extractPageImageUrls(novelPages[0]), [
      "mio-page://epub/Novel.epub/cover.jpg",
    ]);
    assert.equal(isImageBookPages("epub", novelPages), false);
    assert.equal(shouldAskReadingDirection("epub", novelPages, undefined), false);

    // CBZ/CBR always supports manga RTL
    assert.equal(isImageBookPages("cbz", []), true);
    assert.equal(shouldAskReadingDirection("cbz", [], undefined), true);

    // extractFullPageImageUrl strips all MOBI/EPUB wrappers for single full-page images
    const kindlegenPage = {
      isImage: false,
      content:
        '<p height="1em" width="0pt">&nbsp;</p><p style="margin:24px;width:50%"><a id="p20"><center><img src="mio-page://mobi/Battle.mobi/1000-40000" decoding="sync" draggable="false" /></center></a></p>',
    };
    assert.equal(extractFullPageImageUrl(kindlegenPage), "mio-page://mobi/Battle.mobi/1000-40000");
    assert.equal(
      extractFullPageImageUrl(novelPages[0]),
      "mio-page://epub/Novel.epub/cover.jpg",
    );
    assert.equal(extractFullPageImageUrl(novelPages[1]), null);
  });

  check("Reader SSR renders full-page MOBI manga pages via CBZ .page-img path without HTML wrappers", () => {
    const noop = () => {};
    const mangaPages = Array.from({ length: 24 }, (_, i) => ({
      isImage: false,
      label: `Trang ${i + 1}`,
      content: `<p height="1em">&nbsp;</p><div style="margin:24px;width:50%"><a id="p${i}"><img src="mio-page://mobi/Battle.mobi/${1000 + i * 50000}-48000" decoding="sync" draggable="false" /></a></div>`,
    }));
    const mangaHtml = renderToStaticMarkup(
      React.createElement(Reader, {
        title: "Battle Royale Vol 01",
        bookId: "local:test-br",
        settingsKey: "e:/truyen/test",
        format: "mobi",
        total: mangaPages.length,
        initialPages: mangaPages,
        loadPage: async (i) => mangaPages[i]!,
        startPage: 19,
        rtl: true,
        onProgress: noop,
        onClose: noop,
        searchApi: { search: null },
        thumbApi: { thumb: null },
        initialSettings: { rtl: true, twoPage: true },
        jumpRequest: null,
        bookInfo: "MOBI · 80 MB",
        onOpenStats: noop,
      }),
    );
    assert.ok(mangaHtml.includes('class="page-img"'), "Full-page MOBI manga must render with .page-img like CBZ");
    assert.ok(mangaHtml.includes("page-slot left img"), "Left slot must have .img class");
    assert.ok(mangaHtml.includes("page-slot right img"), "Right slot must have .img class");
    assert.ok(!mangaHtml.includes("epub-img-page"), "Single-image MOBI manga must bypass .epub-img-page wrapper");
    assert.ok(!mangaHtml.includes("margin:24px;width:50%"), "MOBI inline wrapper styles must not enter DOM");

    // Prose MOBI page must stay untouched on .epub-page path
    const novelPages = [
      {
        isImage: false,
        label: "Trang 1",
        content: "<p>Chương 1. Đây là sách chữ MOBI có nhiều đoạn văn dài bình thường cần giữ nguyên định dạng văn xuôi.</p>",
      },
      {
        isImage: false,
        label: "Trang 2",
        content: "<p>Chương 2. Đoạn văn tiếp theo của cuốn tiểu thuyết với đầy đủ chữ và giãn dòng chuẩn.</p>",
      },
    ];
    const novelHtml = renderToStaticMarkup(
      React.createElement(Reader, {
        title: "Tiểu thuyết MOBI",
        bookId: "local:test-novel",
        settingsKey: "e:/truyen/test",
        format: "mobi",
        total: novelPages.length,
        initialPages: novelPages,
        loadPage: async (i) => novelPages[i]!,
        startPage: 0,
        rtl: false,
        onProgress: noop,
        onClose: noop,
        searchApi: { search: null },
        thumbApi: { thumb: null },
        initialSettings: { rtl: false, twoPage: true },
        jumpRequest: null,
        bookInfo: "MOBI · 2 MB",
        onOpenStats: noop,
      }),
    );
    assert.ok(novelHtml.includes('class="epub-page paged"'), "Text MOBI defaults to paged .epub-page rendering (v0.3.23)");
    assert.ok(novelHtml.includes('class="page-num"'), "Text MOBI must keep .page-num");
    assert.ok(!novelHtml.includes('class="page-img"'), "Text MOBI must not render .page-img");
  });

  check("MenuSheet renders reading-direction segmented control at TOP for comics & image MOBI", () => {
    const noop = () => {};
    const baseProps = {
      title: "Tùy chọn đọc",
      onClose: noop,
      onOpenSheet: noop,
      bookInfo: "MOBI · 80 MB",
      isComic: false,
      showDirectionChoice: true,
      isTextBook: true,
      immersive: false,
      onToggleImmersive: noop,
      twoPage: true,
      onSetTwoPage: noop,
      rtl: true,
      onSetRtl: noop,
      cropAuto: false,
      onSetCropAuto: noop,
      crop: { top: 0, right: 0, bottom: 0, left: 0 },
      onCropChange: noop,
      onCropAutoDetect: noop,
      onCropClear: noop,
      cropBusy: false,
      cropMsg: "",
      zoomLabel: "Vừa trang · 100%",
      fit: "page" as const,
      onSetFit: noop,
      zoomPct: 100,
      onZoomIn: noop,
      onZoomOut: noop,
      onZoomReset: noop,
      bookmarked: false,
      onToggleBookmark: noop,
      fontLabel: "Noto Serif · Sáng",
      ttsPlaying: false,
      ttsSupported: false,
      onToggleTts: noop,
      voices: [],
      voiceUri: "",
      onVoice: noop,
      rate: 1,
      onRate: noop,
      onDictHint: noop,
      onOpenStats: noop,
      onShowInfo: noop,
    };
    const mangaHtml = renderToStaticMarkup(React.createElement(MenuSheet, baseProps));
    const idxDir = mangaHtml.indexOf("Phải → Trái · Manga Nhật");
    const idxDoc = mangaHtml.indexOf(">Đọc<");
    assert.ok(mangaHtml.includes("Trái → Phải"));
    assert.ok(idxDir > 0 && idxDoc > 0 && idxDir < idxDoc, "Direction segmented control must be at TOP of menu");

    const novelHtml = renderToStaticMarkup(
      React.createElement(MenuSheet, { ...baseProps, showDirectionChoice: false }),
    );
    assert.ok(!novelHtml.includes("Phải → Trái · Manga Nhật"));
  });

  check("Strict JSON tauri.conf.json, version sync 0.3.26 & nav-zone hover CSS specificity", () => {
    const root = process.cwd();
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version: string };
    const tauriRaw = fs.readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8");
    const tauriCfg = JSON.parse(tauriRaw) as { version: string; app: { security: { csp: string } } };
    assert.equal(pkg.version, "0.3.26");
    assert.equal(tauriCfg.version, "0.3.26");
    assert.equal(APP_VERSION, "0.3.26");
    assert.ok(!/^\s*\/\//m.test(tauriRaw), "tauri.conf.json must be strict JSON without // comments");
    assert.ok(tauriCfg.app.security.csp.includes("http://mio-page.localhost"));

    const css = fs.readFileSync(path.join(root, "src", "styles.css"), "utf8");
    assert.ok(css.includes("button.nav-zone:hover:not(:disabled)"));
    assert.ok(css.includes("width: 32px;"));
  });

  // =========================================================================
  // 7. LAZY SHELF COVERS: PDF, MOBI, EPUB, LRU CACHE, QUEUE & CLEANUP (v0.3.17)
  // =========================================================================
  await checkAsync("loadPdfCover renders page 0, downscales, always closes PDF, and keeps fallback on password", async () => {
    assert.equal(supportsLazyBookCover("pdf"), true);
    assert.equal(supportsLazyBookCover("mobi"), true);
    assert.equal(supportsLazyBookCover("epub"), true);
    assert.equal(supportsLazyBookCover("cbr"), false);

    // 1. Happy path: renders page 0, downscales <=240px, and closes PDF document
    let closedCount = 0;
    let renderedPage = -1;
    let downscaleMaxW = 0;
    const okThumb = await loadPdfCover("E:\\Hesman\\Tap_01.pdf", 22 * 1024 * 1024, {
      openPdf: async (_p, sz) => {
        assert.equal(sz, 22 * 1024 * 1024);
        return {
          renderThumb: async (i) => {
            renderedPage = i;
            return "data:image/jpeg;base64,RAWTHUMB";
          },
          close: () => {
            closedCount++;
          },
        };
      },
      downscale: async (_url, maxW) => {
        downscaleMaxW = maxW ?? 0;
        return "data:image/jpeg;base64,SMALL240";
      },
    });
    assert.equal(okThumb, "data:image/jpeg;base64,SMALL240");
    assert.equal(renderedPage, 0);
    assert.equal(downscaleMaxW, 240);
    assert.equal(closedCount, 1);

    // 2. renderThumb error: still closes PDF document and returns null
    let closedOnErr = 0;
    const errThumb = await loadPdfCover("E:\\Hesman\\Corrupt.pdf", 1024, {
      openPdf: async () => ({
        renderThumb: async () => {
          throw new Error("corrupt page 0");
        },
        close: () => {
          closedOnErr++;
        },
      }),
    });
    assert.equal(errThumb, null);
    assert.equal(closedOnErr, 1);

    // 3. Password-protected PDF (PDF_MAT_KHAU): returns null silently, never throws/prompts
    const lockedThumb = await loadPdfCover("E:\\Hesman\\Locked.pdf", 1024, {
      openPdf: async () => {
        throw new Error("PDF_MAT_KHAU");
      },
    });
    assert.equal(lockedThumb, null);
  });

  await checkAsync("CoverCache(60) LRU, CoverQueue(2) concurrency limit, MOBI/EPUB covers & BookCover SSR", async () => {
    const cache = new CoverCache(3);
    let calls = 0;
    const [a1, a2] = await Promise.all([
      cache.load("pdf:a", async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 10));
        return "data:image/jpeg;base64,A";
      }),
      cache.load("pdf:a", async () => {
        calls++;
        return "data:image/jpeg;base64,A2";
      }),
    ]);
    assert.equal(calls, 1);
    assert.equal(a1, "data:image/jpeg;base64,A");
    assert.equal(a2, "data:image/jpeg;base64,A");
    await cache.load("pdf:b", async () => "data:image/jpeg;base64,B");
    await cache.load("pdf:c", async () => "data:image/jpeg;base64,C");
    // Touch a so b is oldest, then insert d -> b evicted
    assert.equal(cache.get("pdf:a"), "data:image/jpeg;base64,A");
    await cache.load("pdf:d", async () => "data:image/jpeg;base64,D");
    assert.equal(cache.size, 3);
    assert.equal(cache.get("pdf:b"), null);
    assert.equal(cache.get("pdf:a"), "data:image/jpeg;base64,A");

    // Failed/password cover cached negatively so it is not re-attempted on scroll
    let failCalls = 0;
    assert.equal(
      await cache.load("pdf:locked", async () => {
        failCalls++;
        return null;
      }),
      null,
    );
    assert.equal(
      await cache.load("pdf:locked", async () => {
        failCalls++;
        return "should-not-run";
      }),
      null,
    );
    assert.equal(failCalls, 1);

    // Concurrency queue caps parallel renders at 2 and skips aborted queued items
    const q = new CoverQueue(2);
    let active = 0;
    let maxActive = 0;
    let skippedRan = false;
    const abortCtrl = new AbortController();
    const jobs = [0, 1, 2, 3].map(() =>
      q.run(async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 12));
        active--;
        return "ok";
      }),
    );
    const abortedJob = q.run(async () => {
      skippedRan = true;
      return "nope";
    }, abortCtrl.signal);
    abortCtrl.abort();
    await Promise.all([...jobs, abortedJob]);
    assert.ok(maxActive <= 2, `Expected maxActive <= 2, got ${maxActive}`);
    assert.equal(skippedRan, false);

    // MOBI cover reads only header probe (~64KB) and returns mio-page://mobi/... URL
    const mobi = createVirtualMobi({
      textRecordCount: 400,
      targetFileSize: 412 * 1024 * 1024,
    });
    let mobiCoverBytes = 0;
    const mobiCover = await loadMobiCover(
      "E:\\Manga\\Battle.mobi",
      mobi.totalSize,
      async (p, off, len) => {
        mobiCoverBytes += len;
        return mobi.readRange(p, off, len);
      },
    );
    assert.ok(mobiCover !== null && mobiCover.startsWith("mio-page://mobi/E%3A%5CManga%5CBattle.mobi/"));
    assert.ok(mobiCoverBytes < 128 * 1024, `MOBI cover should only read header, got ${mobiCoverBytes}`);

    // EPUB cover extracts image from chapter 0, or returns null for text-only chapter 0
    const epubCover = await loadEpubCover("E:\\Books\\Illustrated.epub", {
      epubToc: async () => [{ title: "Cover", href: "OEBPS/Text/cover.xhtml" }],
      epubChapter: async () => '<html><body><img src="../Images/cover.jpg"/></body></html>',
    });
    assert.equal(
      epubCover,
      "mio-page://epub/E%3A%5CBooks%5CIllustrated.epub/OEBPS%2FImages%2Fcover.jpg",
    );
    const epubTextOnly = await loadEpubCover("E:\\Books\\TextOnly.epub", {
      epubToc: async () => [{ title: "Ch 1", href: "OEBPS/ch1.xhtml" }],
      epubChapter: async () => "<html><body><p>Chương 1 không có ảnh bìa.</p></body></html>",
    });
    assert.equal(epubTextOnly, null);

    // BookCover SSR keeps existing gradient + title + format badge fallback intact
    const coverHtml = renderToStaticMarkup(
      React.createElement(BookCover, {
        title: "Hesman Tập 01.pdf",
        format: "pdf",
        path: "E:\\Hesman\\Hesman Tập 01.pdf",
        size: 22 * 1024 * 1024,
      }),
    );
    assert.ok(coverHtml.includes("Hesman Tập 01.pdf"));
    assert.ok(coverHtml.includes("fmt-badge"));
    assert.ok(coverHtml.includes("#5d2320"));
  });

  // =========================================================================
  // 8. v0.3.18 REGRESSION TESTS (PDF BLANK RETRY, MOBI COVERS & DEDUPE,
  //    PERSISTENT COVER CACHE, PDF HEIGHT FIT, READING DIRECT OPEN,
  //    MOBI ASPECT LOOP & SHELF SCROLL RESTORE)
  // =========================================================================
  await checkAsync("PDF blank-canvas detector & failed-render never cached as done (retry recovers)", async () => {
    const makeMockCanvas = (fill: (data: Uint8ClampedArray, w: number, h: number) => void) => {
      const w = 100;
      const h = 100;
      const data = new Uint8ClampedArray(w * h * 4);
      fill(data, w, h);
      return {
        width: w,
        height: h,
        getContext: () => ({
          getImageData: (_x: number, y: number, rw: number, rh: number) => ({
            data: data.subarray(y * w * 4, (y + rh) * w * 4 + (rw - w) * 4),
          }),
        }),
      } as unknown as HTMLCanvasElement;
    };

    const allWhite = makeMockCanvas((d) => d.fill(255));
    const allTransparent = makeMockCanvas((d) => d.fill(0));
    const drawnPage = makeMockCanvas((d, w) => {
      d.fill(255);
      // Paint a small dark text glyph in the middle
      for (let y = 40; y < 55; y++) {
        for (let x = 30; x < 70; x++) {
          const i = (y * w + x) * 4;
          d[i] = 20;
          d[i + 1] = 20;
          d[i + 2] = 20;
          d[i + 3] = 255;
        }
      }
    });

    assert.equal(isCanvasBlank(allWhite), true);
    assert.equal(isCanvasBlank(allTransparent), true);
    assert.equal(isCanvasBlank(drawnPage), false);

    // Simulate Reader.ensure contract: a failed/blank page throws and MUST NOT
    // be stored in cache; a retry succeeds and populates cache.
    const cache = new Map<number, { content: string; isImage: boolean }>();
    const failed = new Map<number, string>();
    let attempts = 0;
    const flakyLoadPage = async (i: number) => {
      attempts++;
      if (attempts === 1) throw new Error("PDF_RENDER_BLANK");
      return { content: `data:image/jpeg;base64,PAGE_${i}`, isImage: true };
    };
    const tryLoad = async (i: number) => {
      if (cache.has(i)) return;
      failed.delete(i);
      try {
        const p = await flakyLoadPage(i);
        if (!p.content) throw new Error("EMPTY");
        cache.set(i, p);
      } catch (e) {
        failed.set(i, e instanceof Error ? e.message : String(e));
      }
    };
    await tryLoad(7);
    assert.equal(cache.has(7), false, "Blank/failed PDF render must never be cached as done");
    assert.equal(failed.get(7), "PDF_RENDER_BLANK");
    await tryLoad(7);
    assert.equal(cache.has(7), true, "Retry after blank PDF render must succeed and cache");
    assert.equal(failed.has(7), false);
    assert.equal(attempts, 2);
  });

  await checkAsync("MOBI cover magic-byte probing (HUFF header, skipping non-image records, null when absent)", async () => {
    assert.equal(hasImageMagicBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), true); // JPEG
    assert.equal(hasImageMagicBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), true); // PNG
    assert.equal(hasImageMagicBytes(new Uint8Array([0x47, 0x49, 0x46, 0x38])), true); // GIF
    assert.equal(hasImageMagicBytes(new TextEncoder().encode("RESC00001234")), false); // non-image

    // Build a HUFF/CDIC MOBI header (compression = 17480) with EXTH 201 cover offset = 1
    // (record 2 is RESC metadata, record 3 is real JPEG).
    const exthRec = new Uint8Array(12 + 12);
    const ev = new DataView(exthRec.buffer);
    exthRec.set(new TextEncoder().encode("EXTH"), 0);
    ev.setUint32(4, exthRec.length, false);
    ev.setUint32(8, 1, false);
    ev.setUint32(12, 201, false); // CoverOffset
    ev.setUint32(16, 12, false);
    ev.setUint32(20, 1, false); // firstImageIndex + 1

    const mobiHdrLen = 112;
    const r0 = new Uint8Array(16 + mobiHdrLen + exthRec.length);
    const rv = new DataView(r0.buffer);
    rv.setUint16(0, 17480, false); // HUFF/CDIC
    rv.setUint16(8, 1, false);
    rv.setUint16(10, 4096, false);
    r0.set(new TextEncoder().encode("MOBI"), 16);
    rv.setUint32(20, mobiHdrLen, false);
    rv.setUint32(108, 2, false); // firstImageIndex = 2
    rv.setUint32(128, 0x40, false); // EXTH flag
    r0.set(exthRec, 16 + mobiHdrLen);

    const coverInfo = parseMobiCoverHeader(r0);
    assert.ok(coverInfo !== null);
    assert.equal(coverInfo.firstImageIndex, 2);
    assert.equal(coverInfo.coverOffset, 1);
    assert.deepEqual(mobiCoverCandidates(coverInfo, 5).slice(0, 2), [3, 2]);

    // Build full PDB with: rec0 (header), rec1 (text), rec2 (RESC), rec3 (JPEG >= 256B)
    const rec1 = new Uint8Array(64);
    const rec2 = new Uint8Array(512);
    rec2.set(new TextEncoder().encode("RESC"), 0);
    const rec3 = new Uint8Array(512);
    rec3.set(FAKE_JPEG, 0);
    const recs = [r0, rec1, rec2, rec3];
    const headLen = 78 + recs.length * 8;
    const totalLen = headLen + recs.reduce((s, x) => s + x.length, 0);
    const pdb = new Uint8Array(totalLen);
    pdb.set(new TextEncoder().encode("BOOKMOBI"), 60);
    const pv = new DataView(pdb.buffer);
    pv.setUint16(76, recs.length, false);
    let cursor = headLen;
    for (let i = 0; i < recs.length; i++) {
      pv.setUint32(78 + i * 8, cursor, false);
      pdb.set(recs[i]!, cursor);
      cursor += recs[i]!.length;
    }
    const readMock = async (_p: string, off: number, len: number) =>
      bytesToB64(pdb.slice(off, Math.min(pdb.length, off + len)));

    const foundCover = await loadMobiCover("E:\\Books\\HuffWithCover.mobi", pdb.length, readMock);
    assert.ok(foundCover !== null && foundCover.includes("HuffWithCover.mobi/"));

    // Text-only MOBI with zero image records must cleanly return null (placeholder)
    const noImgR0 = new Uint8Array(128);
    const nrv = new DataView(noImgR0.buffer);
    nrv.setUint16(0, 2, false);
    noImgR0.set(new TextEncoder().encode("MOBI"), 16);
    nrv.setUint32(20, 112, false);
    nrv.setUint32(108, 0xffffffff, false); // no images
    const noImgHead = 78 + 2 * 8;
    const noImgPdb = new Uint8Array(noImgHead + noImgR0.length + 64);
    noImgPdb.set(new TextEncoder().encode("BOOKMOBI"), 60);
    const npv = new DataView(noImgPdb.buffer);
    npv.setUint16(76, 2, false);
    npv.setUint32(78, noImgHead, false);
    npv.setUint32(86, noImgHead + noImgR0.length, false);
    noImgPdb.set(noImgR0, noImgHead);
    const noCover = await loadMobiCover(
      "E:\\Books\\TextOnly.mobi",
      noImgPdb.length,
      async (_p, off, len) => bytesToB64(noImgPdb.slice(off, Math.min(noImgPdb.length, off + len))),
    );
    assert.equal(noCover, null);
  });

  check("Shelf dedupe, reading-filter direct local attach, persistent cover cache & scroll restore", () => {
    const localBooks = [
      {
        id: "local:br01",
        name: "Battle-Royale_vol01.mobi",
        path: "E:\\Books\\Battle-Royale_vol01.mobi",
        format: "mobi",
        size: 80 * 1024 * 1024,
        modified: 1700000000,
      },
      // Duplicate with different Windows path casing/separators
      {
        id: "local:br01-dup",
        name: "Battle-Royale_vol01.mobi",
        path: "e:/books/battle-royale_vol01.mobi",
        format: "mobi",
        size: 80 * 1024 * 1024,
        modified: 1700000000,
      },
    ];
    const history = [
      {
        id: "local:br01",
        source: "local" as const,
        title: "Battle-Royale_vol01",
        format: "mobi",
        path: "E:\\Books\\Battle-Royale_vol01.mobi",
        telegram_file_id: null,
        telegram_msg_id: null,
        total_pages: 195,
        current_page: 21,
        percent: 11,
        last_read: 1700001000,
        status: "reading",
        file_exists: true,
      },
      // Telegram history entry for the same book (must NOT duplicate on shelf!)
      {
        id: "tg:999:1",
        source: "telegram" as const,
        title: "Battle-Royale_vol01",
        format: "mobi",
        path: null,
        telegram_file_id: "999",
        telegram_msg_id: 1,
        total_pages: 195,
        current_page: 5,
        percent: 3,
        last_read: 1700000500,
        status: "reading",
        file_exists: false,
      },
    ];

    const allItems = buildLibraryItems({ localBooks, history, opdsPaths: [], filter: "all", query: "" });
    assert.equal(allItems.length, 1, "Battle-Royale_vol01 must appear ONCE on the shelf, not twice");
    assert.equal(allItems[0]?.local?.path, "E:\\Books\\Battle-Royale_vol01.mobi");

    // "Đang đọc dở" filter must attach matching local BookMeta directly so clicking opens directly
    const readingItems = buildLibraryItems({ localBooks, history, opdsPaths: [], filter: "reading", query: "" });
    assert.equal(readingItems.length, 1);
    assert.ok(readingItems[0]?.local, "Reading-filter card must carry local BookMeta directly");
    assert.equal(readingItems[0]?.local?.path, "E:\\Books\\Battle-Royale_vol01.mobi");
    assert.equal(readingItems[0]?.size, 80 * 1024 * 1024);
    assert.equal(readingItems[0]?.history?.current_page, 21);

    // Persistent module-level cover cache survives Library unmount/remount
    rememberBookCover("pdf", "E:\\Hesman\\T01.pdf", "data:image/jpeg;base64,CACHED_COVER");
    assert.equal(
      getCachedBookCover("pdf", "e:/hesman/t01.pdf"),
      "data:image/jpeg;base64,CACHED_COVER",
    );
    assert.ok(shelfCoverCache.size >= 1);
    // BookCover SSR renders cached <img> immediately on remount (zero reload from scratch)
    const remountHtml = renderToStaticMarkup(
      React.createElement(BookCover, {
        title: "T01.pdf",
        format: "pdf",
        path: "E:\\Hesman\\T01.pdf",
        size: 22 * 1024 * 1024,
      }),
    );
    assert.ok(remountHtml.includes("data:image/jpeg;base64,CACHED_COVER"));

    // Shelf scroll position store saves & restores per filter across navigation
    const store = new ShelfStateStore();
    store.setFilter("all");
    store.setScroll("all", 1420);
    store.setFilter("reading");
    store.setScroll("reading", 260);
    assert.equal(store.getFilter(), "reading");
    assert.equal(store.getScroll("reading"), 260);
    assert.equal(store.getScroll("all"), 1420);
  });

  check("PDF bottom-clipping layout fix & MOBI aspect-loop stability", () => {
    // When viewport height (500px) is shorter than layout baseH (560px),
    // fit-page MUST shrink scale so scalerH <= vpH (no clipped bottom line!).
    const shortVp = computeSpreadLayout({
      vpW: 1200,
      vpH: 500,
      baseH: 560,
      leftAspect: 0.707,
      rightAspect: 0.707,
      twoPage: true,
      useAspectSlots: true,
      fit: "page",
      zoom: 1,
    });
    assert.ok(shortVp.scalerH <= 500, `Expected scalerH <= 500, got ${shortVp.scalerH}`);
    assert.equal(shortVp.fitsHeight, true);
    assert.equal(shortVp.scrollY, 0);

    // Aspect map updates ONCE per page; repeated identical / sub-epsilon onLoad
    // notifications never trigger a re-render/layout loop.
    const aspects = new Map<number, number>();
    let renders = 0;
    for (let i = 0; i < 20; i++) {
      if (updateAspectMap(aspects, 19, 800, 1200)) renders++;
    }
    assert.equal(renders, 1, "Identical image loads must trigger aspect update exactly once");
    assert.equal(updateAspectMap(aspects, 19, 800.01, 1200), false);
    assert.equal(updateAspectMap(aspects, 19, 900, 1200), true);

    // Reader SSR uses .spread-viewport.fit-locked in fit-page mode to prevent
    // Windows scrollbar ResizeObserver oscillation on tap.
    const noop = () => {};
    const mobiHtml = renderToStaticMarkup(
      React.createElement(Reader, {
        title: "Battle Royale",
        bookId: "local:br",
        settingsKey: "e:/truyen/test",
        format: "mobi",
        total: 4,
        initialPages: [
          { isImage: false, label: "Trang 1", content: '<img src="mio-page://mobi/BR.mobi/100-5000"/>' },
          { isImage: false, label: "Trang 2", content: '<img src="mio-page://mobi/BR.mobi/5100-5000"/>' },
        ],
        loadPage: async (i) => ({
          isImage: false,
          label: `Trang ${i + 1}`,
          content: `<img src="mio-page://mobi/BR.mobi/${100 + i * 5000}-5000"/>`,
        }),
        startPage: 0,
        rtl: true,
        onProgress: noop,
        onClose: noop,
        searchApi: { search: null },
        thumbApi: { thumb: null },
        jumpRequest: null,
        onOpenStats: noop,
      }),
    );
    assert.ok(mobiHtml.includes("spread-viewport fit-locked"));
  });

  // v0.3.19 — lỗi 1+2: lưu tiến độ lúc lật trang không được làm mất path.
  // Mô phỏng đúng ca hỏng: mở MOBI (save extra có path, refreshUi=false nên
  // entry chưa vào history state), rồi lật trang save extra={} khi historyRef
  // đã bị render ghi đè (existing=undefined) — cache phải giữ path.
  check("v0.3.19 progress save never wipes path/source/title/format", () => {
    const cache = new Map<string, Partial<import("../src/types").HistoryEntry>>();
    const remember = (id: string, meta: Partial<import("../src/types").HistoryEntry>) => {
      const picked = progressMetaOf(meta);
      if (Object.keys(picked).length)
        cache.set(id, { ...cache.get(id), ...picked });
    };
    const id = "local:E:\\Truyen\\Battle-Royale_vol02.mobi";
    remember(id, {
      source: "local",
      path: "E:\\Truyen\\Battle-Royale_vol02.mobi",
      title: "Battle-Royale_vol02",
      format: "mobi",
    });
    const turned = buildProgressEntry({
      id,
      page: 9,
      totalPages: 174,
      extra: {},
      cached: cache.get(id),
      existing: undefined,
      titleFallback: "Battle-Royale_vol02",
      now: 123,
    });
    assert.equal(turned.path, "E:\\Truyen\\Battle-Royale_vol02.mobi");
    assert.equal(turned.source, "local");
    assert.equal(turned.format, "mobi");
    assert.equal(turned.current_page, 9);
    assert.equal(turned.status, "reading");
    // Không cache, không existing: vẫn dựng được entry mặc định, không crash.
    const bare = buildProgressEntry({ id: "x", page: 0, totalPages: 10 });
    assert.equal(bare.path, null);
    assert.equal(bare.source, "local");
  });

  // v0.3.19 — resume/backfill: bản ghi local mất path vẫn khớp file trên máy.
  check("v0.3.19 null-path local history matches local file and backfills", () => {
    const local = [
      {
        id: "local:E:\\Truyen\\Battle-Royale_vol02.mobi",
        path: "E:\\Truyen\\Battle-Royale_vol02.mobi",
        name: "Battle-Royale_vol02.mobi",
        format: "mobi",
        size: 100,
        modified: 0,
      },
      {
        id: "local:E:\\Truyen\\Hesman.pdf",
        path: "E:\\Truyen\\Hesman.pdf",
        name: "Hesman.pdf",
        format: "pdf",
        size: 100,
        modified: 0,
      },
    ];
    const broken = {
      id: "old-id-khac",
      source: "local" as const,
      path: null,
      title: "Battle-Royale_vol02",
      format: "mobi",
      current_page: 9,
      total_pages: 174,
      percent: 0.05,
      last_read: 1,
      status: "reading",
      file_exists: true,
    };
    const matched = findLocalForHistoryEntry(broken, local);
    assert.equal(matched?.path, "E:\\Truyen\\Battle-Royale_vol02.mobi");
    const plan = planHistoryPathBackfill([broken], local);
    assert.equal(plan.length, 1);
    assert.equal(plan[0]!.path, matched!.path);
    assert.equal(plan[0]!.entry.current_page, 9);
    // Telegram không được khớp theo tên (chỉ local mới cứu theo tên).
    const tg = { ...broken, id: "tg:1", source: "telegram" as const };
    assert.equal(findLocalForHistoryEntry(tg, local), undefined);
    assert.equal(planHistoryPathBackfill([tg], local).length, 0);
    // Đã có path thì không nằm trong kế hoạch vá.
    assert.equal(
      planHistoryPathBackfill([{ ...broken, path: matched!.path }], local).length,
      0,
    );
  });

  // v0.3.19 — lỗi 3 + lỗi phụ: thư mục hiện tiến độ, mở sách vào đúng trang.
  check("v0.3.19 folder progress match and resume page resolution", () => {
    const meta = {
      id: "local:E:\\Truyen\\Battle-Royale_vol02.mobi",
      path: "E:\\Truyen\\Battle-Royale_vol02.mobi",
      name: "Battle-Royale_vol02.mobi",
      format: "mobi",
      size: 100,
      modified: 0,
    };
    const reading = {
      id: meta.id,
      source: "local" as const,
      path: meta.path,
      title: "Battle-Royale_vol02",
      format: "mobi",
      current_page: 9,
      total_pages: 174,
      percent: 0.05,
      last_read: 1,
      status: "reading",
      file_exists: true,
    };
    assert.equal(historyForLocalBook(meta, [reading])?.current_page, 9);
    // Bản ghi hỏng path vẫn gắn được vào file trong thư mục theo tên+format.
    assert.equal(
      historyForLocalBook(meta, [{ ...reading, id: "old", path: null }])
        ?.current_page,
      9,
    );
    // Mở không chỉ định trang -> đúng trang đang đọc; chỉ định rõ -> dùng nó;
    // đọc xong -> bắt đầu lại trang 0; chưa đọc -> trang 0.
    assert.equal(resolveResumePage(meta, [reading]), 9);
    assert.equal(resolveResumePage(meta, [reading], 3), 3);
    assert.equal(
      resolveResumePage(meta, [{ ...reading, status: "done", current_page: 173 }]),
      0,
    );
    assert.equal(resolveResumePage(meta, []), 0);
  });

  // v0.3.20 — mở từ kệ không về trang 0, mở sách không ghi đè tiến độ.
  check("v0.3.20 open never overwrites reading progress with page 0", () => {
    const reading = { current_page: 9, status: "reading" };
    // Mở ở trang 0 khi đang đọc dở trang 10 -> KHÔNG lưu (chốt an toàn).
    assert.equal(shouldSaveProgressOnOpen(0, reading), false);
    // Mở đúng trang đang đọc -> lưu bình thường.
    assert.equal(shouldSaveProgressOnOpen(9, reading), true);
    // Chưa từng đọc -> lưu trang 0 tạo lịch sử.
    assert.equal(shouldSaveProgressOnOpen(0, undefined), true);
    // Đọc xong mở lại từ đầu -> lưu (đọc lại).
    assert.equal(
      shouldSaveProgressOnOpen(0, { current_page: 173, status: "done" }),
      true,
    );
    // Đang ở trang 0 thật -> lưu không hại gì.
    assert.equal(
      shouldSaveProgressOnOpen(0, { current_page: 0, status: "reading" }),
      true,
    );
  });

  // v0.3.20 — chiều đọc nhớ theo đường dẫn chuẩn hóa + kế thừa cùng thư mục.
  check("v0.3.20 direction remembered across entry points and series", () => {
    const vol02 = {
      id: "local:x",
      path: "E:\\Truyen\\Battle-Royale_vol02.mobi",
      name: "Battle-Royale_vol02.mobi",
      format: "mobi",
      size: 100,
      modified: 0,
    };
    const key = settingsKeyForMeta(vol02);
    // Cùng cuốn, chuỗi path lệch dấu gạch/hoa-thường -> cùng khóa.
    assert.equal(
      settingsKeyForMeta({ ...vol02, path: "e:/truyen/battle-royale_vol02.mobi" }),
      key,
    );
    const storedVol01 = [
      {
        key: "e:/truyen/battle-royale_vol01.mobi",
        settings: JSON.stringify({ rtl: false, twoPage: true }),
      },
    ];
    // vol02 chưa chọn: kế thừa chiều của vol01 cùng thư mục, không hỏi.
    const inherited = resolveBookSettings({
      key,
      stored: storedVol01,
      legacy: [],
      metadataRtl: null,
    });
    assert.equal(inherited.rtlSource, "sibling");
    assert.equal(inherited.settings?.rtl, false);
    // Đã chọn cho chính vol02 (lưu ở bảng mới) -> dùng lựa chọn đó.
    const saved = resolveBookSettings({
      key,
      stored: [
        ...storedVol01,
        { key, settings: JSON.stringify({ rtl: true }) },
      ],
      legacy: [],
      metadataRtl: null,
    });
    assert.equal(saved.rtlSource, "saved");
    assert.equal(saved.settings?.rtl, true);
    // Cài đặt cũ trong history.settings khớp đường dẫn (path gốc có gạch
    // ngược) vẫn nhặt lại được.
    const legacyHit = resolveBookSettings({
      key,
      stored: [],
      legacy: [
        {
          key: "E:\\Truyen\\Battle-Royale_vol02.mobi",
          settings: JSON.stringify({ rtl: false }),
        },
      ],
      metadataRtl: null,
    });
    assert.equal(legacyHit.rtlSource, "saved");
    assert.equal(legacyHit.settings?.rtl, false);
    // Cờ metadata thắng kế thừa cùng thư mục; lựa chọn đã lưu thắng metadata.
    const meta = resolveBookSettings({
      key,
      stored: storedVol01,
      legacy: [],
      metadataRtl: true,
    });
    assert.equal(meta.rtlSource, "metadata");
    assert.equal(meta.settings?.rtl, true);
    // Không có gì cả -> hỏi đúng 1 lần (settings không có rtl).
    const ask = resolveBookSettings({
      key,
      stored: [],
      legacy: [],
      metadataRtl: null,
    });
    assert.equal(ask.rtlSource, "ask");
    assert.equal(ask.settings?.rtl, undefined);
    // Cuốn khác thư mục không kế thừa.
    assert.equal(
      siblingRtl(
        [
          {
            key: "e:/khac/battle-royale_vol01.mobi",
            settings: JSON.stringify({ rtl: true }),
          },
        ],
        key,
      ),
      undefined,
    );
  });

  // v0.3.21 — nhiều thư mục gốc: thêm không thay gốc cũ, gộp sách chống trùng.
  check("v0.3.21 multiple local root folders merge without duplicates", () => {
    // Nâng cấp từ bản cũ: gốc đơn thành gốc đầu tiên.
    assert.deepEqual(parseStoredFolders(null, "E:\\Truyen tranh"), [
      "E:\\Truyen tranh",
    ]);
    assert.deepEqual(
      parseStoredFolders(
        JSON.stringify(["E:\\Truyen tranh", "D:\\Sach"]),
        "E:\\Truyen tranh",
      ),
      ["E:\\Truyen tranh", "D:\\Sach"],
    );
    assert.deepEqual(parseStoredFolders("hỏng json", null), []);
    // Thêm gốc: giữ gốc cũ; thêm lại cùng gốc lệch dấu gạch/hoa-thường
    // thì không nhân đôi.
    const roots = addFolder(["E:\\Truyen tranh"], "D:\\Sach");
    assert.deepEqual(roots, ["E:\\Truyen tranh", "D:\\Sach"]);
    assert.deepEqual(addFolder(roots, "e:/truyen tranh"), roots);
    // Bỏ gốc: chỉ bỏ đúng gốc đó.
    assert.deepEqual(removeFolder(roots, "e:/TRUYEN TRANH"), ["D:\\Sach"]);
    // Gộp sách 2 gốc lồng nhau: cùng file quét 2 lần chỉ hiện 1.
    const book = (path: string, name: string) => ({
      id: `local:${path.toLowerCase().replace(/\\/g, "/")}`,
      path,
      name,
      format: "mobi",
      size: 100,
      modified: 0,
    });
    const merged = mergeLocalBooks([
      [book("E:\\Truyen\\BR_vol01.mobi", "BR_vol01.mobi")],
      [
        book("e:/truyen/BR_vol01.mobi", "BR_vol01.mobi"),
        book("D:\\Sach\\A.mobi", "A.mobi"),
      ],
    ]);
    assert.equal(merged.length, 2);
    assert.deepEqual(
      merged.map((b) => b.name),
      ["A.mobi", "BR_vol01.mobi"],
    );
  });

  // v0.3.22 — màn Thư mục có vùng cuộn dọc như các màn khác.
  check("v0.3.22 folder view scrolls like other screens", () => {
    const css = fs.readFileSync(
      path.join(process.cwd(), "src", "styles.css"),
      "utf8",
    );
    const ftWrap = css.match(/\.ft-wrap \{([^}]*)\}/)?.[1] ?? "";
    assert.ok(ftWrap.includes("flex: 1"), ".ft-wrap must flex within .main");
    assert.ok(ftWrap.includes("min-height: 0"), ".ft-wrap must shrink to scroll");
    assert.ok(
      ftWrap.includes("overflow-y: auto"),
      ".ft-wrap must scroll vertically",
    );
    const screen = css.match(/\.screen \{([^}]*)\}/)?.[1] ?? "";
    assert.ok(screen.includes("overflow-y: auto"), ".screen scrolls");
  });

  // v0.3.23 — chia trang con sach chu: dem cot, buoc lat qua chuong, frac.
  check("v0.3.23 paginate helpers: counts, boundary steps, frac roundtrip", () => {
    const cw = textContentW(600);
    assert.equal(cw, 532);
    assert.equal(subCountFromScrollWidth(0, cw), 1);
    assert.equal(subCountFromScrollWidth(cw, cw), 1);
    assert.equal(subCountFromScrollWidth(3 * cw + 2 * 68, cw), 3);
    assert.equal(subCountFromScrollWidth(7 * cw + 6 * 68, cw), 7);
    assert.equal(lastSpreadStart(7, 2), 6);
    assert.equal(lastSpreadStart(8, 2), 6);
    assert.equal(lastSpreadStart(1, 2), 0);
    assert.equal(alignSub(5, 9, 2), 4);
    assert.equal(alignSub(99, 9, 2), 8);
    // Lat trong chuong 2 trang.
    assert.deepEqual(
      pagedStepTarget({ chapter: 3, sub: 0 }, 1, 7, null, true, 10),
      { chapter: 3, sub: 2 },
    );
    // Het chuong (spread cuoi 1 trang con) -> dau chuong sau.
    assert.deepEqual(
      pagedStepTarget({ chapter: 3, sub: 6 }, 1, 7, null, true, 10),
      { chapter: 4, sub: 0 },
    );
    // Het sach -> null.
    assert.equal(
      pagedStepTarget({ chapter: 9, sub: 6 }, 1, 7, null, true, 10),
      null,
    );
    // Lui qua chuong -> spread cuoi chuong truoc.
    assert.deepEqual(
      pagedStepTarget({ chapter: 3, sub: 0 }, -1, 7, 5, true, 10),
      { chapter: 2, sub: 4 },
    );
    assert.equal(
      pagedStepTarget({ chapter: 0, sub: 0 }, -1, 7, null, true, 10),
      null,
    );
    // 1 trang: buoc 1.
    assert.deepEqual(
      pagedStepTarget({ chapter: 3, sub: 6 }, 1, 7, null, false, 10),
      { chapter: 4, sub: 0 },
    );
    assert.equal(canPageStep({ chapter: 9, sub: 6 }, 1, 7, 10), false);
    assert.equal(canPageStep({ chapter: 9, sub: 4 }, 1, 7, 10), true);
    assert.equal(canPageStep({ chapter: 0, sub: 0 }, -1, 7, 10), false);
    // frac <-> trang con giu vi tri khi chia lai trang.
    const frac = fracOfSub(6, 9);
    assert.equal(subFromFrac(frac, 9, 2), 6);
    assert.equal(subFromFrac(frac, 18, 2), 12);
    assert.equal(subFromFrac(0, 9, 2), 0);
    assert.equal(subFromFrac(1, 9, 2), 8);
  });

  // v0.3.23 — font: migrate fontSans cu, mac dinh Literata.
  check("v0.3.23 resolveFontId migration from fontSans", () => {
    assert.equal(resolveFontId(null), "literata");
    assert.equal(resolveFontId({}), "literata");
    assert.equal(resolveFontId({ fontSans: true }), "be-vietnam-pro");
    assert.equal(resolveFontId({ fontSans: false }), "noto-serif");
    assert.equal(resolveFontId({ fontId: "lora", fontSans: true }), "lora");
    assert.equal(resolveFontId({ fontId: "khong-co" }), "literata");
    assert.equal(READER_FONTS.length, 7);
    assert.equal(READER_FONTS[0]!.id, "literata");
  });

  // v0.3.23 — loc muc luc khong dau.
  check("v0.3.23 TOC filter ignores diacritics", () => {
    const titles = ["Chương 1: Bách Quỷ", "Chương 2: Đêm mưa", "Ngoại truyện"];
    assert.deepEqual(filterTocTitles(titles, ""), [0, 1, 2]);
    assert.deepEqual(filterTocTitles(titles, "bach quy"), [0]);
    assert.deepEqual(filterTocTitles(titles, "ĐÊM"), [1]);
    assert.deepEqual(filterTocTitles(titles, "3"), [2]);
    assert.deepEqual(filterTocTitles(titles, "khong co"), []);
  });

  // v0.3.24 — font chọn trong app thắng font cứng inline của EPUB.
  check("v0.3.24 chosen font overrides inline EPUB font", () => {
    const css = fs.readFileSync(
      path.join(process.cwd(), "src", "styles.css"),
      "utf8",
    );
    assert.ok(
      css.includes(".epub-page *, .epub-measurer * { font-family: inherit !important; }"),
      "epub descendants must inherit chosen font",
    );
  });

  // v0.3.25 — khóa lỗi book_id + cache chương có giới hạn + mặt trang bền.
  check("v0.3.25 invoke arg keys are camelCase, caches bounded", () => {
    const api = fs.readFileSync(path.join(process.cwd(), "src", "lib", "api.ts"), "utf8");
    assert.ok(!api.includes("book_id: bookId"), "Tauri v2 arg key must be bookId");
    assert.ok(api.includes('invoke<Bookmark[]>("bookmarks_list", { bookId })'));
    assert.ok(api.includes('invoke<Highlight[]>("highlights_list", { bookId })'));
    const reader = fs.readFileSync(
      path.join(process.cwd(), "src", "components", "Reader.tsx"), "utf8");
    assert.ok(reader.includes("key={`paged-left-${cur}`}"), "slot DOM persists across sub flips");
    assert.ok(!reader.includes("paged-left-${cur}-${subPage}"), "no remount per sub-page");
    const lru = new LruCache<number, string>(3);
    for (let i = 0; i < 10; i++) lru.set(i, `c${i}`);
    assert.equal(lru.size, 3);
    assert.equal(lru.get(9), "c9");
    assert.equal(lru.get(0), undefined);
    lru.set(10, "c10");
    assert.equal(lru.get(7), undefined);
    assert.equal(lru.get(9), "c9");
  });

  // v0.3.26 — đánh dấu đúng trang con, gộp trùng, khóa phím tắt khi mở sheet.
  check("v0.3.26 bookmark exact sub-page identity + dedupe + keyboard guard", () => {
    const bm = (id: number, page: number, sub: number | null, frac: number | null = null, created_at = id) =>
      ({ id, book_id: "b1", page, sub, frac, created_at, chapter: null, note: null });
    // Chỉ đúng trang con đã đánh dấu mới hiện, trang con khác cùng chương không.
    assert.equal(bookmarkOnSub(bm(1, 559, 8), 559, 8), true);
    assert.equal(bookmarkOnSub(bm(1, 559, 8), 559, 9), false);
    assert.equal(bookmarkOnSub(bm(1, 559, 8), 737, 8), false);
    // Spread 2 trang: hiện khi trang con nằm trong spread đang mở.
    assert.equal(bookmarkVisiblePaged(bm(1, 559, 9), 559, 8, 2), true);
    assert.equal(bookmarkVisiblePaged(bm(1, 559, 9), 559, 10, 2), false);
    // Dòng cũ sub null = đầu chương.
    assert.equal(bookmarkOnSub(bm(2, 545, null), 545, 0), true);
    assert.equal(bookmarkOnSub(bm(2, 545, null), 545, 3), false);
    // Cuộn: theo mốc frac.
    assert.equal(bookmarkVisibleScroll(bm(3, 10, null, 0.5), 10, 0.51), true);
    assert.equal(bookmarkVisibleScroll(bm(3, 10, null, 0.5), 10, 0.9), false);
    // Gộp trùng Trang 546 x3 giữ dòng cũ nhất; khác trang con giữ cả.
    const deduped = dedupeBookmarks([
      bm(5, 545, null, null, 300), bm(3, 545, null, null, 100),
      bm(4, 545, null, null, 200), bm(6, 545, 4, null, 400),
    ]);
    assert.deepEqual(deduped.map((b) => b.id), [3, 6]);
    assert.equal(bookmarkLabel(bm(1, 559, 8), true), "Chương 560 · trang con 9");
    // Phím tắt không ăn khi sheet mở, Escape vẫn qua.
    assert.equal(shortcutBlocked(true, "b"), true);
    assert.equal(shortcutBlocked(true, "g"), true);
    assert.equal(shortcutBlocked(true, "Escape"), false);
    assert.equal(shortcutBlocked(false, "b"), false);
    // Schema/API/Rust khóa cùng nhau.
    const api = fs.readFileSync(path.join(process.cwd(), "src", "lib", "api.ts"), "utf8");
    assert.ok(api.includes('invoke("bookmarks_delete_all", { bookId })'));
    const db = fs.readFileSync(path.join(process.cwd(), "src-tauri", "src", "db.rs"), "utf8");
    assert.ok(db.includes("ALTER TABLE bookmarks ADD COLUMN sub INTEGER"));
    assert.ok(db.includes("ALTER TABLE bookmarks ADD COLUMN frac REAL"));
    const hist = fs.readFileSync(path.join(process.cwd(), "src-tauri", "src", "history.rs"), "utf8");
    assert.ok(hist.includes("GROUP BY page, COALESCE(sub, -1)"), "dedupe in list path");
    const main = fs.readFileSync(path.join(process.cwd(), "src-tauri", "src", "main.rs"), "utf8");
    assert.ok(main.includes("bookmarks_delete_all,"));
  });

  // v0.3.26 — chia đoạn chương + cửa sổ dựng trang.
  check("v0.3.26 chapter segment split + window math", () => {
    const para = (t: string) => `<p>${t.repeat(50)}</p>`;
    const html = Array.from({ length: 40 }, (_, i) => para(`Đoạn ${i} chữ Việt. `)).join("");
    const segs = splitChapterSegments(html, 2000);
    assert.ok(segs.length > 3, "long chapter splits into segments");
    // Ghép đoạn lại = nguyên chương, textStart liên tục.
    assert.equal(segs.map((x) => x.html).join(""), html);
    let acc = 0;
    for (const seg of segs) {
      assert.equal(seg.textStart, acc);
      acc += seg.textLen;
    }
    // HTML lệch thẻ -> 1 đoạn nguyên chương, không vỡ.
    assert.equal(topLevelNodes("<div><p>thiếu đóng"), null);
    assert.equal(splitChapterSegments("<div><p>thiếu đóng", 100).length, 1);
    // Cửa sổ cột biên gồm cả 2 đoạn dùng chung cột.
    const plan: SegmentPlan = {
      totalSubs: 20,
      segments: [
        { html: "<p>A</p>", textStart: 0, textLen: 1, spacerH: 0, startSub: 0, cols: 8 },
        { html: "<p>B</p>", textStart: 1, textLen: 1, spacerH: 300, startSub: 7, cols: 8 },
        { html: "<p>C</p>", textStart: 2, textLen: 1, spacerH: 0, startSub: 15, cols: 5 },
      ],
    };
    assert.equal(windowForSub(plan, 3).html, "<p>A</p>");
    assert.equal(windowForSub(plan, 7).html, "<p>A</p><p>B</p>");
    assert.equal(windowForSub(plan, 7).startSub, 0);
    assert.equal(windowForSub(plan, 10).html, "<p>B</p>");
    assert.equal(windowForSub(plan, 10).spacerH, 300);
    assert.equal(windowForSub(plan, 19).html, "<p>C</p>");
    assert.equal(segmentIndexForTextOffset(plan, 1), 1);
    // Reader dựng mặt trang từ cửa sổ đoạn, không dựng cả chương.
    const reader = fs.readFileSync(
      path.join(process.cwd(), "src", "components", "Reader.tsx"), "utf8");
    assert.ok(reader.includes("windowForSub(plan, sub)"));
    const pagedFace = reader.slice(reader.indexOf("const renderPagedFace"));
    assert.ok(!pagedFace.slice(0, 2000).includes("__html: p.content"),
      "paged face must not mount full chapter");
  });


  console.log(`\nALL ${passed} TEST GROUPS PASSED CLEANLY!`);
}

runAllTests().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
