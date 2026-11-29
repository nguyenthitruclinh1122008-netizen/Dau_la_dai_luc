# HỢP ĐỒNG FORMAT IP HOSTING / serverId — Đấu La Đại Lục
**Ngày:** 28/11/2026 · **Phát hành:** web v2 (nhánh web-v2-promote) · **Dành cho:** bên phát triển Plugin Premium (Z.ai cũ) + admin shop

Tính năng mới trên web: **admin đổi IP hosting cho key** (A23 — `#/a/key-ip`).
Khi khách chuyển máy chủ, admin nhập key + IP hosting MỚI: web tự thu hồi key trên
giá trị máy chủ CŨ (chặn vĩnh viễn) và bind IP MỚI. Hai bên (web + plugin) phải
tuân thủ CÙNG MỘT chuẩn lưu/so sánh dưới đây để khớp nhau tuyệt đối.

---

## 1. Chuẩn thống nhất (BẮT BUỘC cả 2 bên)

| Mục | Chuẩn |
| --- | --- |
| Giá trị `hwid` plugin gửi lên | **IP hosting của máy chủ Minecraft**: `IPv4` hoặc `IPv4:port`; `IPv6` hoặc `[IPv6]:port` |
| Ví dụ đúng | `203.113.8.42` · `203.113.8.42:25565` · `2001:db8::1` · `[2001:db8::1]:25565` |
| Ví dụ sai | `203.113.8` (thiếu octet) · `1.2.3.4:99999` (port >65535) · `2001:db8::1:25565` (IPv6 kèm port phải dùng `[..]:port`) |
| Chuẩn hóa khi lưu | **trim khoảng trắng đầu/cuối, giữ nguyên phần còn lại** (không tự thêm/bớt port, không đổi hoa/thường) |
| So khớp | so **chuỗi nguyên bản**, **không phân biệt hoa/thường** (phục vụ IPv6 hex) |
| Một chuẩn duy nhất | `serverId` = `fingerprint` = `servers[].ip` = `blockedIps[].ip` — cùng 1 chuỗi |
| Nhiều server trên 1 host | phân biệt bằng port: `14.177.32.5:25565` ≠ `14.177.32.5:25566` |

**Giai đoạn chuyển tiếp:** plugin đang chạy gửi `hwid` là fingerprint hex 40 ký tự
(ví dụ `8797d792ea08946ad53435276d80c95ec74ab92a`). Web so chuỗi nguyên bản nên
KHÔNG hỏng gì; admin vẫn nhập được mã hex 40 khi cần đổi IP cho khách chưa cập
nhật plugin. Khi plugin mới ra mắt, `hwid` chuyển hẳn sang IP hosting theo bảng trên.

## 2. Web lưu gì trên từng license

```
license.serverId        = giá trị đang bind (IP hosting mới nhất)      ← nguồn sự thật
license.fingerprint     = trùng serverId
license.servers[]       = [{ip, lastSeen}]  — server hiện dùng (hiển thị web)
license.blockedIps[]    = [{ip, blockedAt, blockedBy, note}] — IP/mã BỊ THU HỒI, chặn VĨNH VIỄN
license.serverChanges   = số lượt đổi máy đã dùng trong cửa sổ 30 ngày (giới hạn 2)
license.serverChangedAt = thời điểm bind/đổi gần nhất
license.ipChanges[]     = lịch sử đổi IP của key này
settings.ipChangeLog    = sổ tổng toàn hệ thống (key đầy đủ, IP cũ→mới nguyên bản, admin, thời điểm)
```

## 3. Hợp đồng HTTP (KHÔNG ĐỔI so với v3.15.5 — plugin không cần build lại vì hợp đồng giữ nguyên)

- `POST /api/license/activate` — body `{key, hwid, nonce}`; web bind theo `hwid`.
- `POST /api/license/heartbeat` — body `{ticket, hwid, tm, wm}`; web so vé ↔ `hwid` ↔ `serverId`.
- Mọi từ chối LOGIC = HTTP 200 + `{ok:false, reason:"…"}`; chỉ lỗi hạ tầng = HTTP 500.

### Ma trận hành vi SAU khi admin đổi IP (key K, IP cũ → IP MỚI)

| Trạng thái server | Gọi | Kết quả trả về |
| --- | --- | --- |
| Server CŨ (IP cũ) | activate | `{ok:false, reason:"KEY_GAN_MAY_KHAC", detail:"IP hosting cu da bi thu hoi boi quan tri — chi dung tren IP moi"}` — bị blocklist vĩnh viễn, không phụ thuộc cửa sổ 30 ngày |
| Server CŨ (IP cũ) | heartbeat | `{ok:false, reason:"KEY_GAN_MAY_KHAC"}` |
| Server MỚI (IP mới) | activate | `{ok:true, session, rs, …}` — bind đã trùng, KHÔNG tốn lượt đổi máy |
| Server MỚI (IP mới) | heartbeat | `{ok:true, session, rs, …}` |
| IP thứ ba lạ | activate | `{ok:false, reason:"DOI_MAY_HET_LUOT"}` — admin đốt lượt (2/2) khi đổi IP để server cũ không đoạt bind ngược; cửa sổ 30 ngày reset thì quay lại hành vi chuẩn |
| Key bị thu hồi (revoked) | activate/heartbeat | `{ok:false, reason:"KEY_DA_THU_HOI"}` (giữ nguyên) |

## 4. Trách nhiệm bên Plugin (Z.ai cũ)

1. **Gửi đúng chuẩn:** `hwid` = IP hosting theo mục 1 (bản plugin mới). Không gửi hostname nội bộ, không gửi UUID.
2. **Xử lý `KEY_GAN_MAY_KHAC`:** coi là "key đã gán máy khác" — **unbind cục bộ** (xóa serverId/ticket đã lưu, hiển thị thông báo cho chủ server), **không retry activate vô hạn** (backoff tối thiểu 5 phút/lần) vì IP đã bị web chặn vĩnh viễn.
3. **Xử lý `DOI_MAY_HET_LUOT`:** thông báo khách liên hệ admin (admin đổi IP hộ từ web, không cần plugin làm gì).
4. **Cơ chế bind/unbind serverId bên plugin phải bám đúng 1 chuỗi chuẩn mục 1** — khi server đổi IP hosting, plugin gọi `activate` với `hwid` mới; nếu còn lượt trong cửa sổ thì web tự rebind (hành vi cũ), hết lượt thì admin can thiệp từ web (A23).
5. Không tự ý unbind ghi đè lên serverId web — bên plugin chỉ lưu BẢN SAO hiển thị; nguồn sự thật là `serverId` trên web.

## 5. Trách nhiệm web (đã xong 28/11)

- Guard blocklist trong `activate` + `heartbeat` (`src/api/licenses.js`).
- 3 act admin: `key-ip-lookup` / `key-ip-change` / `key-ip-unblock` (`src/api/admin.js`).
- Sổ lịch sử `settings.ipChangeLog` đầy đủ, IP nguyên bản không rút gọn; khách nhận thông báo tự động.
- Trang A23 `#/a/key-ip` (chỉ admin đăng nhập + mở cổng quản trị mới thấy).

## 6. Ví dụ

```json
// Server mới activate sau khi admin đổi IP
POST /api/license/activate
{ "key": "DL-VIP-XXXX-XXXX-XXXX-XXXX", "hwid": "203.113.8.42:25565", "nonce": "abc123" }
→ 200 { "ok": true, "session": "<Ed25519.RSA vé>", "rs": "<rsa>", "expires_at": "...", "lifetime": false, ... }

// Server cũ (IP 45.12.98.7:25565) gọi lại
→ 200 { "ok": false, "reason": "KEY_GAN_MAY_KHAC",
        "detail": "IP hosting cu da bi thu hoi boi quan tri — chi dung tren IP moi" }
```
