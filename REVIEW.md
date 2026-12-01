# REVIEW.md — vòng Google-build ↔ Mio (Mio Reader)

> File này là cầu nối giữa Google (Antigravity, làm chính) và Mio (review + tích hợp).
> Thiện chỉ cần: copy file này ném cho Gemini mỗi vòng, lấy code nó sửa xong đưa lại cho Mio.
> Mio ghi lỗi vào mục "Nhật ký review" bên dưới, Google đọc rồi sửa, lặp tới khi chuẩn mới build bản cài.
> **Không push thẳng lên `main`. Bản v0.3.13 đang chạy được giữ nguyên làm fallback.**

## 1. Điểm xuất phát

- Branch làm việc: `google-build`, tách từ `main` (v0.3.13).
- Model trong Antigravity: chọn **Neon hoặc Carbon thật**, đừng để Auto.
  (Trên app Gemini điện thoại, chọn Carbon chỉ hiện tên cho chọn — backend vẫn đá về Auto.
  Trong Antigravity thì Carbon là thật.)
- App: Tauri v2 desktop, đọc file trực tiếp tại chỗ, **không clone file**; lịch sử đọc SQLite;
  định dạng EPUB / CBZ / CBR / MOBI / PDF; lật 2 trang kiểu page-curl; manga RTL; thư viện;
  Telegram Saved Messages làm kho truyện.

## 2. Ưu tiên số 1 — lật trang phải như giấy thật

Đây là chỗ Thiện chê nhiều nhất qua 6 bản sửa liên tiếp (v0.3.7 → v0.3.13). Giữ đúng mô hình
trong `src/lib/curl.ts` (port từ bản web mà Thiện từng khen "đọc thấy ngon"), đừng phát minh lại:

1. **Cuộn trụ thật, không phải card phẳng.** Nếp gấp là đường trung trực của đoạn
   điểm-nắm → điểm-kéo, vuông góc hướng kéo. Cấm quay lại kiểu tấm phẳng `rotateY`
   quanh gáy + dải bóng tĩnh (bản tới v0.3.6) — lá cứng như bìa, nhìn giả.
2. **Mặt sau phải đọc đúng chiều.** Nội dung mặt sau được soi gương sẵn trong cell rồi mới
   phản chiếu qua nếp gấp (xem `CurlLeaf`). Cấm soi gương 2 lần
   (`scaleX(-1)` + `rotateY(180deg)`) — đó là lỗi ngược chữ của v0.2.0.
3. **CẤM `clip-path` trên div strip của lá lật.** Bài học v0.3.13, đã chứng minh bằng mắt:
   `clip-path` phá hiệu ứng 3D trong Chrome — mặt sau không hiện, chữ giữa lật bị ngược,
   gần cuối lật lá gần như tàng hình. Chỉ dùng `overflow:hidden` để cắt nội dung.
   2 cái `polygon(` còn lại trong code chỉ là bóng 2D, vô hại, để yên.
4. **Cuộn quét DỌC song song gáy**, trục gấp nghiêng tối đa ~2.81° (v0.3.12 sửa từ 15.34°).
   Cấm quét chéo từ góc dưới lên.
5. **Không bao giờ đen dưới lá.** Trang đích phải được giải mã trước và giữ sống trong cache
   dưới lá; nền slot màu trắng giấy. Vùng dưới lá đang nhấc lên không được đen tới khi lật xong.
6. **Mượt, không nhảy khung hình.** Easing chữ S, cung cuộn dẹt, preload spread đích để mặt lá
   không nhảy từ mờ sang nét giữa lật. Chuẩn của Thiện: app xem video còn mượt với file
   chục GB thì file lớn không phải lý do để lag.

## 3. Hiệu năng — đo được

- MOBI ~400 MB mở **< 2 giây** (đọc lười, chỉ đọc ~6% file lúc mở — v0.3.9 đo 0.66s).
- CBZ: quét index **1 lần rồi nhớ**, thumbnail off main thread; lật trang không quét lại
  cả file từ đầu (đó là nguyên nhân CBZ 300 MB đơ ở v0.3.2).
- Không dùng chuỗi base64 khổng lồ để chở ảnh trang; nạp ảnh kiểu web.
- Nhãn trang và ảnh trang không được lệch nhau khi lật nhanh (lỗi v0.3.7/v0.3.8).

## 4. Không được phá

- Đọc file tại chỗ, không clone; lịch sử + bookmark + highlight + setting theo từng cuốn
  giữ nguyên; thư mục duyệt kiểu Explorer; fullscreen chìm thật (F, Esc thoát);
  manga RTL: bìa đứng một mình bên phải, spread (2,3), (4,5).
- Chân sidebar luôn hiện đúng số phiên bản đang chạy (để biết máy đang chạy bản nào).
- CSP trong `src-tauri/tauri.conf.json`: `connect-src` giữ `https:` (cùng `mio-page:` và `http(s)://mio-page.localhost`) vì cần cho nguồn OPDS người dùng tự nhập, tra từ điển trực tuyến và kiểm tra bản cập nhật GitHub Releases; đã bỏ `http:` và `wss:`.
- `tsc` + build + test sạch mới được coi là xong một vòng.
- **Không đưa bản nửa vời.** Chưa kiểm kỹ thì ghi rõ phần nào chưa kiểm được, đừng ghi đã xong.

## 5. Cách bàn giao mỗi vòng

1. Google push code lên nhánh `google-build` (không merge vào `main`).
2. Thiện đưa code / link nhánh đó cho Mio.
3. Mio pull về, build, test bằng mắt trong trình duyệt thật, ghi lỗi vào "Nhật ký review" dưới đây.
4. Thiện copy mục đó ném cho Gemini sửa, lặp lại.
5. Chỉ khi Mio kiểm xong và gật đầu, Mio mới build bản cài (.exe/.msi) từ `main` và đưa link cho Thiện.

## 6. Nhật ký review (Mio ghi)

| Vòng | Ngày | Lỗi tìm thấy | Đã sửa chưa |
|------|------|--------------|-------------|
| 0 | 2026-11-30 | _File REVIEW.md + prompt tạo sẵn; chờ Google push bản đầu tiên lên `google-build`._ | — |
