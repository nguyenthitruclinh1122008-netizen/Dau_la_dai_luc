# HỢP ĐỒNG API VIP — "KHÁCH DÙNG TÍNH NĂNG VIP" (web ↔ plugin)

> Phiên bản 1.0 — 29/11/2026. Bên web: Đấu La Đại Lục (dau-la-dai-luc-livid-one.vercel.app).
> Bên plugin: Đấu La Đại Lục (Minecraft). Hợp đồng này bổ sung cho `contract-ip-hosting.md`
> (giữ nguyên mọi quy ước vé/heartbeat hiện có).

## 1. Mục đích

Khi khách dùng 1 tính năng VIP trong game (mỗi lần dùng chiêu), plugin gọi web để
SERVER tự tính công thức thưởng và trả về **LỆNH ĐÃ KÝ** để plugin thực thi.
Lệnh có hạn dùng vài giây và chỉ hợp lệ trên đúng máy chủ đã gọi — không thể giả mạo,
không thể phát lại, không thể mang sang server khác.

## 2. Gọi API

```
POST /api/licenses?via=vip-use
Content-Type: application/json
```

Body — **KHÔNG có key thật, chỉ có VÉ** đã nhận từ `/api/license/activate`:

| Trường | Kiểu | Bắt buộc | Ý nghĩa |
| --- | --- | --- | --- |
| `ticket` | string | ✓ | Vé đang dùng (giống vé gửi heartbeat) |
| `hwid` | string | ✓ | IP hosting/mã máy chủ ĐANG GỌI — phải khớp vé |
| `feature` | string | ✓ | Tên tính năng, chữ thường `a-z0-9._-` (vd `hoi-phuc`, `buff-cau`) |
| `nonce` | string | — | Sự biệt biệt mỗi lần gọi (plugin tự sinh) — echo lại trong phản hồi |
| `ts` | number | — | Thời điểm gọi (ms) — chỉ để đối soát |

Ví dụ body:
```json
{"ticket":"eyJh....A. eyJh....w","hwid":"45.61.100.77:25566","feature":"hoi-phuc","nonce":"a1b2c3"}
```

## 3. Phản hồi

### 3a. Thành công — HTTP 200

```json
{
  "ok": true,
  "cmd": "dlvip hoi-phuc 45.61.100.77:25566 7",
  "sig": "Ed25519-base64url",
  "rs": "RSA-SHA256-base64",
  "exp": 1764412345678,
  "ttl_ms": 8000,
  "nonce": "a1b2c3",
  "feature": "hoi-phuc",
  "amount": 7
}
```

- `cmd` — lệnh plugin thực thi. NỘI DUNG LỆNH do cấu hình công thức trên web quyết định.
- `sig` / `rs` — chữ ký **trên đúng chuỗi payload** dưới đây, bằng CẶP KHÓA VÉ
  (plugin đã nhúng khóa công khai để thẩm định vé — thẩm định lệnh y hệt):

```
payload = cmd + "|" + kh + "|" + hwid + "|" + feature + "|" + exp + "|" + nonce
```

- `exp` — thời điểm hết hạn (epoch ms). Hết hạn → PHẢI bỏ lệnh, gọi lại.
- Plugin PHẢI kiểm trước khi thực thi: chữ ký đúng ∧ `exp > now` ∧ payload chứa
  đúng `hwid` của chính nó ∧ chưa từng thực thi `nonce` này. Sai bất kỳ → bỏ lệnh.

### 3b. Lỗi nghiệp vụ — HTTP 200, `ok:false`

| reason | Ý nghĩa | Plugin nên làm |
| --- | --- | --- |
| `FEATURE_KHONG_MO` | Tính năng chưa cấu hình/bị tắt trên web | Ẩn tính năng, không gọi nữa |
| `QUA_TAN_SUAT` | Key gọi vượt giới hạn/phút (`limitPerMin`, `retryAfterMs`) | Chờ `retryAfterMs` rồi thử |
| `ROI_COOLDOWN` | Còn hồi chiêu (`retryAfterMs` = ms còn lại) | Chờ đúng mốc |
| `TICKET_HET_HAN` / `TICKET_*` | Vé hết hạn/sai | Gọi lại `/api/license/activate` |
| `KEY_HET_HAN` / `KEY_DA_THU_HOI` / `KEY_KHONG_TON_TAI` | License | Theo hành vi heartbeat hiện có |
| `KEY_GAN_MAY_KHAC` | `hwid` không khớp vé | Kích hoạt lại đúng máy |
| `NONCE_TRUNG` | Phát lại nonce | Sinh nonce mới |
| `SERVER_BAN` + HTTP 429 | **Server quá tải — bắt buộc lùi** | Xem 3c |

### 3c. Quá tải — HTTP 429 (từ chối chủ động, KHÔNG phải lỗi)

Khi tổng tải vượt ngưỡng an toàn, server trả `429` kèm `Retry-After` và body
`{ok:false, reason:"SERVER_BAN", retryAfterMs:3000}`. Plugin **bắt buộc** lùi lại
theo `retryAfterMs` (nên backoff nhân đôi tối đa 30 giây) rồi thử lại — KHÔNG
dồn retry dày đặc. Mất 1 lần thưởng nhẹ hơn sập cả web cho mọi khách.

## 4. Hiệu năng — cam kết phía web

1. **Cực nhẹ mỗi lần gọi**: không đọc/ghi kho dữ liệu trong request — license đọc từ
   cache 5 giây (các request đồng thời dùng chung 1 lần làm mới); phản hồi sau khi
   đã qua mọi bước chặn rẻ nhất (chặn tải → vé → rate → cooldown → license).
2. **Connection pooling**: kết nối Postgres tái sử dụng giữa các request
   (pool mặc định 3 kết nối/instance, keepalive 55 giây, tự tái tạo khi già/hỏng;
   hằng số chỉnh bằng env `PG_POOL_MAX`).
3. **Giới hạn tổng tải**: mỗi instance tự chặn khi vượt `VIP_SHED_PER_SEC` (mặc định
   120/giây) → 429 như mục 3c. Plugin lùi theo chỉ dẫn — web không sập.
4. **Nhật ký chỉ lưu hash**: sổ `settings.vipUseLog` ghi `kh` (hash khóa 16 ký tự từ
   vé), tính năng, máy chủ, kết quả, thời điểm — **không bao giờ lưu key thật**; key
   thật thậm chí không được gửi lên API này. Ghi gộp lô (~20 sự kiện/3 giây).

## 5. Công thức VIP chuyển sang tính ở server

Mỗi tính năng được cấu hình trong sổ `settings.vipFeatures` (admin chỉnh tại
`/api/admin` act `vip-features-set`, cập nhật hiệu lực ≤5 giây, không cần deploy):

| Trường | Ý nghĩa |
| --- | --- |
| `enabled` | Bật/tắt tính năng |
| `cmdTemplate` | Mẫu lệnh, chèn biến `{feature} {hwid} {kh} {amount} {tier} {points} {level} {exp} {nonce}` |
| `formula.type` | `fixed` (cố định `amount`) hoặc `linear` (`amount = base + perUnit × biến`) |
| `formula.unit` | Biến theo server: `tier` (cấp gói), `points` (điểm user), `level`, `wm` |
| `formula.min/cap` | Chặn dưới/trên số lượng |
| `cooldownMs` / `ratePerMin` / `ttlMs` | Hồi chiêu / giới hạn mỗi key/phút / hạn dùng lệnh |

**Việc bên plugin cần làm**: gửi danh sách tính năng VIP + công thức hiện đang tính
trong plugin (biến nào, công thức gì, lệnh thực thi dạng nào) để bên web nhập vào
`cmdTemplate` + `formula` — sau đó plugin bỏ phần tự tính và chỉ thực thi lệnh server trả về.

## 6. Test đã chạy trước khi phát hành

- E2E chức năng: vé hợp lệ/lệch, hwid sai, key bị thu hồi/hết hạn/IP bị chặn, rate-limit
  theo key, cooldown, nonce phát lại, tính năng chưa cấu hình, chữ ký tái thẩm định.
- Test tải: chạy giả lập nhiều request đồng thời trên preview (không đụng production) —
  báo cáo RPS, độ trễ p50/p95/p99, số 429, chứng minh pool tái sử dụng kết nối.
- Kết quả đính kèm báo cáo phát hành; production chỉ bật khi Owner duyệt.

## 7. Duyệt phiên VIP hết hạn (bổ sung 30/11/2026)

Khi 1 key **mất kết nối ≥ 1 NGÀY (24 giờ)** (`VIP_LAPSE_HOURS`, mặc định 24 — plugin không
gọi heartbeat/activate kịp trong 24 giờ), hệ thống ghi nhận sự kiện **"hết phiên VIP"** vào
hàng chờ duyệt trên trang admin `#/a/vip-approve`. Vé ngắn hạn plugin vẫn sống
`SESSION_MINUTES` (30 phút) như cũ — đó là nhịp giao thức activate/heartbeat, KHÔNG dùng để
quyết định vào hàng chờ: mất mạng DƯỚI 1 ngày, khách gọi lại là dùng tiếp VIP bình thường,
không sinh sự kiện, không cần duyệt. Hai chế độ (1 nút bật/tắt):

| Chế độ | Hành vi khi key hết phiên |
| --- | --- |
| **TỰ ĐỘNG** (mặc định) | Hệ thống tự "Cho tiếp tục" ngay — key dùng tiếp VIP như bình thường; sự kiện + quyết định vẫn ghi đủ nhật ký |
| **DUYỆT TAY** | Mọi lệnh `vip-use` của key trả `{ok:false, reason:"PHIEN_CHO_DUYET", msg}` cho đến khi admin bấm **"Cho tiếp tục"** (mở lại) hoặc **"Từ chối"**; key đã bị từ chối trả `VIP_DA_TU_CHOI` |

Plugin cần biết: 2 lý do mới `PHIEN_CHO_DUYET` / `VIP_DA_TU_CHOI` là **từ chối LOGIC**
(HTTP 200 + `ok:false`) — hiển thị `msg` cho khách (tiếng Việt sẵn) và **KHÔNG tự
activate lại vòng lặp** nhanh hơn 60s cho cùng lý do này; vé vẫn hợp lệ, khi chủ shop
duyệt xong thì lệnh tiếp theo đi bình thường (không cần activate lại).

Chi tiết kỹ thuật bên web (minh bạch cho Owner):

- Mốc liên lạc từng key (`vipRenewAt` trên license) cập nhật ở activate/heartbeat, ghi
  kho tối đa **1 lần / 10 phút / key** (env `VIP_TOUCH_WRITE_MS`) — nhịp plugin vẫn nhẹ.
- Sự kiện theo **chu kỳ hết phiên**: 1 mốc quá hạn = 1 sự kiện; khách gọi lại nhiều lần
  chỉ cập nhật "đã gọi lại" (throttle 60s), không sinh sự kiện trùng.
- Trang admin quét lại mỗi lần mở + mỗi 30 giây: key offline chưa quay lại cũng vào
  hàng chờ NGAY (không phải đợi khách gọi về).
- Kho chỉ lưu **HASH khóa (kh) + key đã che** — key đầy đủ được phân giải lúc đọc, chỉ
  hiện trong khu quản trị. Sự kiện giữ 300 gần nhất, nhật ký giữ 500 gần nhất.
- Bật chế độ TỰ ĐỘNG sẽ **tự duyệt toàn bộ sự kiện đang chờ** (ghi rõ từng dòng nhật ký).

## 8. Đổi IP hosting — bổ sung 30/11/2026

1. **Tên server tự động**: mỗi lần plugin kích hoạt trên hosting mới, server được đặt
   tên `"Server N"` (N = số tên đã dùng + 1) — không ai phải đặt tay; tên hiển thị cùng
   IP đầy đủ trong trang Đổi IP hosting + trong vé/lookup.
2. **Tìm kiếm nhanh**: trang `#/a/key-ip` có ô tìm kiếm lọc tức thì theo tên hosting, IP,
   key hoặc chủ key (danh sách dạng thẻ dọc).
3. **Đổi hosting KHÔNG GIỚI HẠN từng key** (`key-ip-unlimited`): khi bật, key được tự
   activate trên hosting mới **bao nhiêu lần cũng được** (bỏ qua `DOI_MAY_HET_LUOT`);
   mỗi lần tự chuyển, bind cũ **tự bị thu hồi** (giống admin đổi IP — server cũ không
   đoạt bind ngược) và ghi vào lịch sử `self-rebind`. Tắt cờ → trở về giới hạn thường.
4. **Ví khách kiểu shop acc**: số dư ví của chủ key hiển thị nổi bật (vàng) ở đầu trang
   và trên từng thẻ key.
