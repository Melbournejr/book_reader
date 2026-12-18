/**
 * CurlLeaf — lá trang đang lật theo mô hình CUỘN TRỤ vật lý thật (16 lát).
 *
 * Kiến trúc chống lỗi hiển thị 100%:
 * - Tách riêng tầng bóng đổ mờ 2D (`zIndex: 29`, `filter: blur` ở thẻ cha,
 *   `clip-path` ở thẻ con để viền bóng mềm thật sự và không Z-fighting)
 *   khỏi sân khấu 3D `perspective: 1600px` (`zIndex: 30`).
 * - Mỗi lát là 1 mặt phẳng 3D trực tiếp trong sân khấu chung, hiển thị ĐÚNG
 *   1 mặt (`visibleFace` tính bằng tích vô hướng tia nhìn camera 3D trong
 *   `curlGeometry.ts`), mặt sau dùng `renderBackMatrix3d` đã gộp phép lật
 *   `[-T, u, -N]`. Không dùng `rotateY(180deg)` con, không phụ thuộc
 *   `backface-visibility: hidden` nên chữ/tranh mặt sau KHÔNG BAO GIỜ bị
 *   soi gương trên mọi phiên bản WebView2 / Chromium.
 * - Phủ lớp chiếu sáng hình trụ mượt (`shadeRefs`) trên từng lát + cập nhật
 *   thuần imperative qua DOM ref (bọc `React.memo`), 0 re-render giữa cú lật.
 */

import {
  forwardRef,
  memo,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
} from "react";
import type { Pt } from "../lib/curl";
import { ensureFoldPoint } from "../lib/curl";
import {
  curlGeometry,
  CURL_STRIP_COUNT,
} from "../lib/curlGeometry";

export interface CurlLeafHandle {
  update: (point: Pt) => void;
  getProgress: () => number;
}

export interface CurlLeafProps {
  width: number; // chiều rộng spread (px)
  height: number; // chiều cao spread (px)
  cellX: number; // x của trang đang lật trong spread
  cellW: number; // chiều rộng trang đang lật
  grab: Pt; // điểm nắm lúc nghỉ (góc/mép trang)
  point: Pt; // điểm cầm lúc mount (điểm bắt đầu tween / tay)
  mirror?: Pt; // điểm đáp (phản chiếu grab qua gáy)
  front: React.ReactNode;
  back: React.ReactNode;
  frontBg: string;
  backBg: string;
  dark?: boolean;
  /** Số lát uốn (mặc định 16). Sách chữ lật trang con dùng 12: mỗi lát
   *  là 1 bản DOM toàn chương, ít lát hơn = lật nhẹ hơn hẳn (v0.3.25). */
  strips?: number;
}

/** Số lát tối đa: 1 phẳng trước + 16 uốn + 1 phẳng sau = 18. */
export const CURL_LEAF_MAX_STRIPS = CURL_STRIP_COUNT + 2;

const PERSPECTIVE_PX = 1600;
const fmt = (n: number) => (Number.isFinite(n) ? n.toFixed(2) : "0");

export const CurlLeaf = memo(
  forwardRef<CurlLeafHandle, CurlLeafProps>(function CurlLeaf(
    {
      width,
      height,
      cellX,
      cellW,
      grab,
      point,
      mirror,
      front,
      back,
      frontBg,
      backBg,
      dark = false,
      strips,
    },
    ref,
  ) {
    const rootRef = useRef<HTMLDivElement | null>(null);
    const stripRefs = useRef<Array<HTMLDivElement | null>>([]);
    const frontFaceRefs = useRef<Array<HTMLDivElement | null>>([]);
    const backFaceRefs = useRef<Array<HTMLDivElement | null>>([]);
    const frontContentRefs = useRef<Array<HTMLDivElement | null>>([]);
    const backContentRefs = useRef<Array<HTMLDivElement | null>>([]);
    const shadeRefs = useRef<Array<HTMLDivElement | null>>([]);
    const shadowRef = useRef<HTMLDivElement | null>(null);
    const foldShadowRef = useRef<HTMLDivElement | null>(null);
    const liveRef = useRef({ grab, point, progress: 0 });

    const cell = { x: cellX, y: 0, w: cellW, h: height };
    const arena = { x: cellX - cellW, y: 0, w: cellW * 3, h: height };
    const geoOpts = {
      perspective: PERSPECTIVE_PX,
      stageW: width,
      stageH: height,
      strips,
    };

    if (liveRef.current.grab !== grab) {
      liveRef.current = { grab, point, progress: 0 };
    }

    /** Ghi toàn bộ tư thế (grab, point) thẳng vào DOM không qua React state. */
    const applyPoint = (p: Pt) => {
      const root = rootRef.current;
      if (!root) return;
      const pt = ensureFoldPoint(liveRef.current.grab, p, cell, arena);
      const geo = curlGeometry(
        liveRef.current.grab,
        pt,
        cell,
        mirror ?? null,
        geoOpts,
      );
      if (!geo) return;
      liveRef.current.progress = geo.progress;
      root.style.display = "";

      for (let i = 0; i < CURL_LEAF_MAX_STRIPS; i++) {
        const el = stripRefs.current[i];
        if (!el) continue;
        const strip = geo.strips[i];
        if (!strip) {
          el.style.display = "none";
          continue;
        }
        const showBack = strip.visibleFace === "back";
        el.style.display = "";
        el.style.width = `${fmt(strip.renderW)}px`;
        el.style.height = `${fmt(strip.h)}px`;
        el.style.transform = showBack
          ? strip.renderBackMatrix3d
          : strip.renderFrontMatrix3d;

        const frontFace = frontFaceRefs.current[i];
        const backFace = backFaceRefs.current[i];
        const frontContent = frontContentRefs.current[i];
        const backContent = backContentRefs.current[i];
        const shade = shadeRefs.current[i];

        if (frontFace) frontFace.style.display = showBack ? "none" : "";
        if (backFace) backFace.style.display = showBack ? "" : "none";
        if (frontContent && !showBack) {
          frontContent.style.transform = strip.renderContentMatrix;
        }
        if (backContent && showBack) {
          backContent.style.transform = strip.renderContentBackMatrix;
        }
        if (shade) {
          const sl = strip.shadeLight;
          if (Math.abs(sl) < 0.004) {
            shade.style.opacity = "0";
          } else if (sl > 0) {
            shade.style.background = "#ffffff";
            shade.style.opacity = fmt(sl);
          } else {
            shade.style.background = "rgb(22, 16, 10)";
            shade.style.opacity = fmt(-sl);
          }
        }
      }

      // Bóng đổ mềm dưới phần giấy đã nhấc (nằm ngoài preserve-3d, blur bọc ngoài clip-path).
      const shadow = shadowRef.current;
      if (shadow) {
        shadow.style.clipPath =
          geo.shadowPoly.length >= 3
            ? `polygon(${geo.shadowPoly
                .map((pt2) => `${fmt(pt2.x)}px ${fmt(pt2.y)}px`)
                .join(", ")})`
            : "none";
        shadow.style.transform = `translate(${fmt(
          geo.shadowOffset.x,
        )}px, ${fmt(geo.shadowOffset.y)}px)`;
        shadow.style.opacity = fmt(geo.shadowOpacity);
      }

      // Vệt bóng tiếp tuyến dịu dọc nơi giấy rời khỏi mặt trang gốc.
      const stripH = geo.strips[0]?.h ?? height;
      const foldShadow = foldShadowRef.current;
      if (foldShadow) {
        const R = geo.radius;
        if (R > 1.5 && geo.shadowOpacity > 0.01) {
          const { x: Fx, y: Fy } = geo.tangent;
          const { x: ux, y: uy } = geo.tangentDir;
          const { x: ox, y: oy } = geo.out;
          const band = Math.max(8, 1.5 * R);
          foldShadow.style.display = "";
          foldShadow.style.width = `${fmt(stripH)}px`;
          foldShadow.style.height = `${fmt(band)}px`;
          foldShadow.style.transform = `matrix(${fmt(ux)}, ${fmt(
            uy,
          )}, ${fmt(ox)}, ${fmt(oy)}, ${fmt(
            Fx - (stripH / 2) * ux - band * 0.45 * ox,
          )}, ${fmt(Fy - (stripH / 2) * uy - band * 0.45 * oy)})`;
          foldShadow.style.opacity = fmt(
            Math.min(1, geo.progress * 2.5) *
              (1 - Math.max(0, (geo.progress - 0.85) / 0.15)) *
              0.55,
          );
        } else {
          foldShadow.style.display = "none";
        }
      }
    };

    useImperativeHandle(ref, () => ({
      update: (p: Pt) => {
        const pt = ensureFoldPoint(liveRef.current.grab, p, cell, arena);
        liveRef.current.point = pt;
        applyPoint(pt);
      },
      getProgress: () => liveRef.current.progress,
    }));

    useLayoutEffect(() => {
      applyPoint(liveRef.current.point);
    });

    const safePoint = ensureFoldPoint(grab, point, cell, arena);
    const geo = curlGeometry(grab, safePoint, cell, mirror ?? null, geoOpts);
    if (!geo) return null;
    liveRef.current.progress = geo.progress;

    const stripH = geo.strips[0]?.h ?? height;

    return (
      <div
        ref={rootRef}
        aria-hidden
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width,
          height,
          zIndex: 30,
          pointerEvents: "none",
        }}
      >
        {/* Tầng bóng đổ 2D nằm dưới các lát 3D: blur đặt ở khung cha,
            clip-path đặt ở khung con để mép bóng tan mềm thật như giấy. */}
        <div
          style={{
            position: "absolute",
            inset: -24,
            filter: "blur(11px)",
            pointerEvents: "none",
            overflow: "hidden",
          }}
        >
          <div
            ref={shadowRef}
            style={{
              position: "absolute",
              left: 24,
              top: 24,
              width,
              height,
              background: dark
                ? "rgba(0, 0, 0, 0.58)"
                : "rgba(28, 18, 8, 0.46)",
              opacity: geo.shadowOpacity,
              clipPath:
                geo.shadowPoly.length >= 3
                  ? `polygon(${geo.shadowPoly
                      .map((pt) => `${fmt(pt.x)}px ${fmt(pt.y)}px`)
                      .join(", ")})`
                  : "none",
              transform: `translate(${fmt(geo.shadowOffset.x)}px, ${fmt(
                geo.shadowOffset.y,
              )}px)`,
              pointerEvents: "none",
            }}
          />
        </div>

        {/* Vệt bóng dịu ngay đường bóc giấy (tangent). */}
        <div
          ref={foldShadowRef}
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            width: stripH,
            height: Math.max(8, 1.5 * geo.radius),
            background:
              "linear-gradient(to bottom, transparent, rgba(16, 10, 4, 0.28) 48%, transparent)",
            transformOrigin: "0 0",
            pointerEvents: "none",
          }}
        />

        {/* Sân khấu phối cảnh 3D chung cho 18 lát cuộn (mỗi lát là 1 mặt phẳng đơn). */}
        <div
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            width,
            height,
            perspective: `${PERSPECTIVE_PX}px`,
            perspectiveOrigin: "50% 50%",
            transformStyle: "preserve-3d",
            pointerEvents: "none",
          }}
        >
          {Array.from({ length: (strips ?? CURL_STRIP_COUNT) + 2 }, (_, i) => {
            const strip = geo.strips[i];
            const showBack = strip?.visibleFace === "back";
            const sl = strip?.shadeLight ?? 0;
            return (
              <div
                key={i}
                ref={(el) => {
                  stripRefs.current[i] = el;
                }}
                style={{
                  position: "absolute",
                  left: 0,
                  top: 0,
                  width: strip ? strip.renderW : 1,
                  height: strip ? strip.h : height,
                  display: strip ? "" : "none",
                  transform: strip
                    ? showBack
                      ? strip.renderBackMatrix3d
                      : strip.renderFrontMatrix3d
                    : undefined,
                  overflow: "hidden",
                  willChange: "transform",
                  pointerEvents: "none",
                }}
              >
                <div
                  ref={(el) => {
                    frontFaceRefs.current[i] = el;
                  }}
                  style={{
                    position: "absolute",
                    inset: 0,
                    overflow: "hidden",
                    display: showBack ? "none" : "",
                  }}
                >
                  <div
                    ref={(el) => {
                      frontContentRefs.current[i] = el;
                    }}
                    style={{
                      position: "absolute",
                      left: 0,
                      top: 0,
                      width: cellW,
                      height,
                      background: frontBg,
                      transform: strip?.renderContentMatrix,
                      transformOrigin: "0 0",
                      overflow: "hidden",
                    }}
                  >
                    {front}
                  </div>
                </div>

                <div
                  ref={(el) => {
                    backFaceRefs.current[i] = el;
                  }}
                  style={{
                    position: "absolute",
                    inset: 0,
                    overflow: "hidden",
                    display: showBack ? "" : "none",
                  }}
                >
                  <div
                    ref={(el) => {
                      backContentRefs.current[i] = el;
                    }}
                    style={{
                      position: "absolute",
                      left: 0,
                      top: 0,
                      width: cellW,
                      height,
                      background: backBg,
                      transform: strip?.renderContentBackMatrix,
                      transformOrigin: "0 0",
                      overflow: "hidden",
                    }}
                  >
                    {back}
                  </div>
                </div>

                <div
                  ref={(el) => {
                    shadeRefs.current[i] = el;
                  }}
                  style={{
                    position: "absolute",
                    inset: 0,
                    background: sl >= 0 ? "#ffffff" : "rgb(22, 16, 10)",
                    opacity: Math.abs(sl) < 0.004 ? 0 : Math.abs(sl),
                    pointerEvents: "none",
                  }}
                />
              </div>
            );
          })}
        </div>
      </div>
    );
  }),
);
