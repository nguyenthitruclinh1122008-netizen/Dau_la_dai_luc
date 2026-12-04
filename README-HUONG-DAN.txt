GÓI JAR HANDOFF — ĐẤU LA ĐẠI LỤC (Minecraft plugin)
Ngày đóng gói: 04/12/2026
Nguồn: kho jar production web -one (dau-la-dai-luc-livid-one.vercel.app) — jarReleases, luồng tải chính thức /api/download

1) NỘI DUNG GÓI
- DauLaDaiLuc-VIP-3.16.8.jar  — 410.973 bytes — bản Premium/VIP mới nhất HIỆN CÓ trong kho
- DauLaDaiLuc-Free-3.16.6.jar — 341.839 bytes — bản Free mới nhất HIỆN CÓ trong kho
- CHECKSUMS-SHA256.txt — mã kiểm tra toàn vẹn của 2 file trên

2) LƯU Ý QUAN TRỌNG VỀ PHIÊN BẢN
- Đây là 2 bản jar MỚI NHẤT hiện có trong kho production (cập nhật 01/12/2026).
- Jar 3.17.2 KHÔNG TỒN TẠI (đã kiểm tra lại ngày 04/12/2026 trên 5 nguồn: thư mục upload
  của server, toàn bộ 9 nhánh GitHub, kho jarReleases production web -one, nguồn tải công
  khai web cũ, file tải về cục bộ) — chủ dự án chưa cung cấp file 3.17.x ở bất kỳ đâu.
  Nếu bài test yêu cầu ĐÚNG jar 3.17.2 thì cần chủ dự án cung cấp file trước.
- Kiểm tra nhanh phiên bản:  unzip -p <file>.jar plugin.yml | head -3
  (mong đợi: name: DauLaDaiLuc · version: 3.16.8 hoặc 3.16.6)

3) KIỂM TRA TOÀN VẸN (bắt buộc trước khi dùng)
   sha256sum -c CHECKSUMS-SHA256.txt   → cả 2 dòng phải OK
- VIP  3.16.8: d511fea54bb411ffe4d7691f75efbf83ab4e512a9710ec7ab1739eabb5f73f60
- FREE 3.16.6: 7e9aefbbf93ad28fd58849900493a20e98e80466e8dcbddacc98b236b151eea0
Hai mã trên trùng khớp 100% với metadata SHA-256 do SERVER PRODUCTION tự tính lúc nhận
jar vào kho (không phải tự claim). File tải về từ link này phải cho cùng mã.

4) MÔI TRƯỜNG CHẠY
- Minecraft server Spigot/Paper, api-version '1.17' (theo plugin.yml trong jar).
- Bản VIP cần key hợp lệ để plugin nhận vé (activate/heartbeat) từ server cấp vé;
  địa chỉ server vé và key test do chủ dự án cung cấp riêng cho từng đợt test
  (không ghi trong gói này vì lý do bảo mật).

5) DÒNG NGUỒN FILE
File jar được tải trực tiếp từ kho nội bộ production qua API tải chính thức, đối chiếu
SHA-256 từng byte ngay lúc tải (01/12/2026) và kiểm tra lại (04/12/2026):
- VIP 3.16.8 trùng khớp release JR-D207C507DD trong jarReleases (sha256 d511fea5…f73f60)
- FREE 3.16.6 trùng khớp release JR-98A8434CDC trong jarReleases (sha256 7e9aefbb…51eea0),
  đồng thời trùng khớp 100% với nguồn tải công khai /api/download/free của web cũ.
