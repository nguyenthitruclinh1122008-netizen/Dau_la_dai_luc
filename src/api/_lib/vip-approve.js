/* =====================================================================
   _lib/vip-approve.js — DUYỆT PHIÊN VIP HẾT HẠN + HỖ TRỢ ĐỔI HOSTING (30/11/2026)
   ---------------------------------------------------------------------
   PHIÊN VIP = vé ngắn hạn plugin nhận từ activate/heartbeat (sống
   SESSION_MINUTES phút — CHỈ là nhịp giao thức, KHÔNG đổi). NGƯỠNG RƠI
   VÀO HÀNG CHỜ DUYỆT là thông số RIÊNG: mất mạng / không gọi về được
   ≥ LAPSE_HOURS (mặc định 24 GIỜ = 1 ngày — đúng yêu cầu ban đầu của
   Owner, không giữ 30 phút) → "phiên VIP hết hạn" → key vào DANH SÁCH
   CHỜ DUYỆT trên trang admin; 2 chế độ:
     · TỰ ĐỘNG (mặc định): hệ thống tự "Cho tiếp tục" ngay — khách dùng
       VIP tiếp bình thường, mọi việc vẫn ghi đủ nhật ký.
     · DUYỆT TAY: mọi lệnh vip-use của key trả PHIEN_CHO_DUYET cho đến khi
       admin bấm "Cho tiếp tục" / "Từ chối" trên trang #/a/vip-approve.

   NGUYÊN TẮC NHẸ (không phá hiệu năng đã đóng gói cho API VIP):
     · Mốc liên lạc từng key (vipRenewAt trên license) chỉ GHI kho tối đa
       1 lần / VIP_TOUCH_WRITE_MS (mặc định 10 phút, tự chặn ≤ 60% tuổi
       vé) — nhịp activate/heartbeat vẫn gần như không ghi.
     · gateFor() chỉ LỌC MẢNG TRONG BỘ NHỚ trên state đã cache — không
       đụng kho, thêm <0,1ms vào mỗi lệnh vip-use.
     · Sự kiện/nhật ký trong kho CHỈ LƯU HASH khóa (kh 16 ký tự từ vé) +
       key đã che — không bao giờ lưu key thật; trang admin phân giải
       key đầy đủ lúc ĐỌC (riêng khu quản trị).
     · Sự kiện theo CHU KỲ hết phiên: 1 chu kỳ = 1 mốc vipRenewAt đã quá
       hạn. Khách gọi lại nhiều lần không sinh thêm sự kiện — chỉ cập
       nhật "đã gọi lại" (throttle 60s) để không spam kho.

   KÈM THEO (yêu cầu Owner 30/11): đặt tên server hosting TỰ ĐỘNG
   ("Server 1", "Server 2"… theo số đã dùng — không ai phải đặt tay).
   ===================================================================== */
'use strict';
const C = require('./core.js');
const LC = require('./license-contract.js');

/* ---------- cấu hình (env đè được) ---------- */
function numEnv(name, min, max, def){
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : def;
}
const SESSION_MS = LC.SESSION_MINUTES * 60000;   /* tuổi vé giao thức (30 phút) — chỉ phục vụ nhịp ghi mốc + hiển thị, KHÔNG quyết định vào hàng chờ */
/* NGƯỠNG VÀO HÀNG CHỜ DUYỆT (yêu cầu Owner 30/11: mất mạng 1 NGÀY mới rơi vào hàng
   chờ duyệt — sửa từ 30 phút thành 1 ngày): mất mạng ≥ LAPSE_HOURS giờ mà không
   gọi về được → hết phiên VIP → hàng chờ. Env VIP_LAPSE_HOURS đè được (1–72 giờ).
   Vé plugin vẫn sống SESSION_MINUTES (30 phút) như cũ — không đụng giao thức. */
const LAPSE_HOURS = numEnv('VIP_LAPSE_HOURS', 1, 72, 24);
const LAPSE_MS = LAPSE_HOURS * 3600000;
const SLACK_MS = 15000;                    /* dung sai đồng hồ 15s — chỉ chặn report nhầm */
const TOUCH_MS = (() => {
  const raw = numEnv('VIP_TOUCH_WRITE_MS', 60000, 1200000, 600000);
  return Math.min(raw, Math.round(SESSION_MS * 0.6));
})();
const EVENTS_CAP = numEnv('VIP_EVENTS_CAP', 30, 2000, 300);
const LOG_CAP = numEnv('VIP_LOG_CAP', 50, 5000, 500);
const BACK_THROTTLE_MS = 60000;            /* cập nhật "đã gọi lại" tối đa 1 lần/phút/key */

/* ---------- hiển thị ---------- */
function sessionMinutes(){ return LC.SESSION_MINUTES; }
function lapseHours(){ return LAPSE_HOURS; }
function lapseLabel(){ return LAPSE_HOURS % 24 === 0 ? (LAPSE_HOURS / 24) + ' ngày' : LAPSE_HOURS + ' giờ'; }
function touchMs(){ return TOUCH_MS; }
function getMode(st){
  return ((st.settings || {}).vipApproveMode) === 'manual' ? 'manual' : 'auto';
}
function keyMaskOf(lic){
  if(lic && lic.key) return LC.maskKey(lic.key);
  return ((lic && lic.keyPrefix) || 'DL') + '-****-' + ((lic && lic.keyLast4) || '????');
}
/* kh 16 ký tự từ license — CÙNG quy ước với vé (kh: keyHash slice 16) */
function khOf(lic){
  if(!lic) return null;
  if(lic.key) return LC.keyHash(lic.key).slice(0, 16);
  if(lic.keyHash) return String(lic.keyHash).slice(0, 16);
  return null;
}
/* chỉ theo dõi KEY VIP (DL-) — key FREE của tài khoản không có tính năng VIP */
function isVipLic(lic){
  if(!lic) return false;
  if(lic.key) return C.isVipKey(lic.key);
  return String(lic.keyPrefix || 'DL') !== 'DF';
}
function buyerOf(st, lic){
  if(lic && lic.buyer) return String(lic.buyer);
  const u = lic && lic.userId ? (st.users || []).find(x => x.id === lic.userId) : null;
  return u ? u.username : 'Khách VIP';
}
/* đặt tên server TỰ ĐỘNG: "Server N" với N = số tên đã dùng + 1 (không trùng) */
function nextServerName(lic){
  let top = 0;
  for(const s of ((lic && lic.servers) || [])){
    const m = /^server\s*(\d+)$/i.exec(String((s && s.name) || '').trim());
    if(m) top = Math.max(top, parseInt(m[1], 10));
  }
  return 'Server ' + (top + 1);
}
/* gán tên cho server cũ chưa có tên (chạy trong withState — ghi lân tự nhiên) */
function ensureServerNames(lic){
  if(!lic || !Array.isArray(lic.servers)) return;
  let changed = false, top = 0;
  for(const s of lic.servers){
    const m = /^server\s*(\d+)$/i.exec(String((s && s.name) || '').trim());
    if(m) top = Math.max(top, parseInt(m[1], 10));
  }
  for(const s of lic.servers){
    if(s && !s.name){ s.name = 'Server ' + (++top); changed = true; }
  }
  return changed;
}

/* ---------- nhật ký đầy đủ (chỉ hash + key đã che) ---------- */
function logPush(st, entry){
  const S = st.settings = st.settings || {};
  const arr = Array.isArray(S.vipApproveLog) ? S.vipApproveLog : [];
  entry.id = C.uid('VA');
  arr.push(entry);
  if(arr.length > LOG_CAP) arr.splice(0, arr.length - LOG_CAP);
  S.vipApproveLog = arr;
  return entry;
}

/* ---------- lõi: ghi nhận 1 chu kỳ hết phiên ----------
   Chạy BÊN TRONG withState. 1 chu kỳ = 1 mốc vipRenewAt đã quá hạn
   (expiredAt) — gọi lại nhiều lần không sinh sự kiện mới. */
function registerLapse(st, lic, info){
  const S = st.settings = st.settings || {};
  const events = Array.isArray(S.vipApproveEvents) ? S.vipApproveEvents : [];
  const kh = info.kh || khOf(lic);
  if(!kh) return null;
  let ev = null;
  for(const e of events) if(e.kh === kh && e.expiredAt === info.expiredAt){ ev = e; break; }
  const now = info.detectedAt;
  if(!ev){
    const auto = getMode(st) === 'auto';
    ev = {
      id: C.uid('VE'), kh, keyMask: keyMaskOf(lic), nid: Number(lic.nid) || Number(lic.v1Id) || 0,
      buyer: buyerOf(st, lic), hwid: String(info.hwid || lic.serverId || lic.fingerprint || '').slice(0, 45),
      expiredAt: info.expiredAt, detectedAt: now, via: info.via || 'plugin-callback',
      offlineMs: Math.max(0, now - (info.expiredAt - LAPSE_MS)) | 0,   /* tổng thời gian mất mạng = now - lần liên lạc cuối (expiredAt − ngưỡng) */
      backCount: 0, lastBackAt: 0,
      status: auto ? 'approved' : 'pending',
    };
    if(auto){ ev.decidedAt = now; ev.decidedBy = 'Tự động'; ev.decision = 'auto'; }
    events.push(ev);
    if(events.length > EVENTS_CAP) events.splice(0, events.length - EVENTS_CAP);
    S.vipApproveEvents = events;
    logPush(st, {at: C.vnStr(), kh, keyMask: ev.keyMask, act: 'HET_PHIEN',
      actor: info.via === 'admin-scan' ? 'Máy chủ (quét trang admin)' : 'Plugin gọi lại',
      result: auto ? 'Ghi nhận + đã duyệt tự động' : 'Ghi nhận — CHỜ DUYỆT',
      detail: 'Mất kết nối ' + fmtDur(ev.offlineMs) + ' (≥ ' + lapseLabel() + ') — hết phiên ~' + msVN(info.expiredAt)});
    if(auto){
      logPush(st, {at: C.vnStr(), kh, keyMask: ev.keyMask, act: 'DUYET_TUDONG',
        actor: 'Tự động', result: 'Cho tiếp tục dùng VIP', detail: 'Chế độ tự động duyệt đang BẬT'});
    }
    return {ev, created: true};
  }
  /* chu kỳ đã có — khách gọi lại: cập nhật (throttle để không spam kho) */
  if(now - (ev.lastBackAt || 0) > BACK_THROTTLE_MS){
    const firstBack = !ev.backCount;
    ev.backCount = (ev.backCount || 0) + 1;
    ev.lastBackAt = now;
    if(info.hwid && !ev.hwid) ev.hwid = String(info.hwid).slice(0, 45);
    if(firstBack){
      logPush(st, {at: C.vnStr(), kh, keyMask: ev.keyMask, act: 'GOI_LAI',
        actor: 'Plugin', result: 'Đã kết nối lại — ' + (ev.status === 'pending' ? 'vẫn chờ duyệt' : 'đã được duyệt'),
        detail: 'IP/server: ' + ev.hwid});
    }
  }
  return {ev, created: false};
}

/* sự kiện "đang cản" mới nhất của 1 key (pending/rejected) — dùng cho touch + gate */
function latestOpenEvent(st, kh){
  const events = (st.settings || {}).vipApproveEvents;
  if(!events || !events.length || !kh) return null;
  let latest = null;
  for(const e of events){
    if(e.kh !== kh || (e.status !== 'pending' && e.status !== 'rejected')) continue;
    if(!latest || e.expiredAt > latest.expiredAt || (e.expiredAt === latest.expiredAt && String(e.id) > String(latest.id))) latest = e;
  }
  return latest;
}

/* ---------- chạm phiên từ activate/heartbeat (GIỚI HẠ NHỊP GHI) ----------
   Gọi SAU khi activate/heartbeat thành công. Tự mở withState riêng:
   - cập nhật mốc liên lạc lic.vipRenewAt (≤ 1 lần / TOUCH_MS);
   - nếu mốc CŨ đã quá ngưỡng 1 ngày (LAPSE_MS) → ghi nhận sự kiện hết phiên (duyệt tự động
     hoặc đưa vào hàng chờ theo chế độ);
   - key đang CHỜ DUYỆT/BỊ TỪ CHỐI mà gọi lại → cập nhật "đã gọi lại" trên
     sự kiện (throttle 60s) để Owner thấy khách đang đợi;
   - nhân tiện gán tên cho server chưa có tên.
   Mọi lỗi bị nuốt — không bao giờ làm hỏng luồng license. */
async function pluginTouch(nid, hwid, via){
  if(!nid) return {touched: false};
  const now = Date.now();
  try{
    const st0 = await C.getState();
    const lic0 = (st0.licenses || []).find(l => Number(l.nid || l.v1Id || 0) === Number(nid));
    if(!lic0 || !isVipLic(lic0) || lic0.revoked === true || lic0.v1Status === 'revoked') return {touched: false};
    const last = Number(lic0.vipRenewAt || 0);
    const kh0 = khOf(lic0);
    const open0 = latestOpenEvent(st0, kh0);
    const backDue = !!(open0 && now - (open0.lastBackAt || 0) > BACK_THROTTLE_MS);
    if(last && now - last < TOUCH_MS && !backDue) return {touched: false};   /* còn tươi + không có việc gì phải ghi */
    await C.withState(st => {
      const lic = (st.licenses || []).find(l => Number(l.nid || l.v1Id || 0) === Number(nid));
      if(!lic || !isVipLic(lic) || lic.revoked === true || lic.v1Status === 'revoked') return;
      const prev = Number(lic.vipRenewAt || 0);
      const kh = khOf(lic);
      const open = latestOpenEvent(st, kh);
      const fresh = prev && now - prev < TOUCH_MS;
      const backDue2 = !!(open && now - (open.lastBackAt || 0) > BACK_THROTTLE_MS);
      if(fresh && !backDue2) return;                             /* CAS: instance khác đã ghi, không việc phải làm */
      if(prev && now - prev > LAPSE_MS + SLACK_MS){
        registerLapse(st, lic, {kh, expiredAt: prev + LAPSE_MS, detectedAt: now, via, hwid});
      }else if(open && backDue2){
        /* hết phiên đã ghi trước đó, khách lại gọi → cập nhật "đã gọi lại" (không sinh trùng) */
        registerLapse(st, lic, {kh, expiredAt: open.expiredAt, detectedAt: now, via, hwid});
      }
      if(!fresh) lic.vipRenewAt = now;
      ensureServerNames(lic);
    });
    return {touched: true};
  }catch(e){ return {touched: false, err: String(e && e.message || e).slice(0, 80)}; }
}

/* ---------- quét toàn bộ key đang "mất phiên" (trang admin gọi) ----------
   Trả số sự kiện MỚI tạo. Key offline lâu vẫn vào hàng chờ NGAY cả khi
   plugin chưa gọi lại — Owner nhìn thấy trước khi khách quay lại. */
function scanLapses(st, via){
  const now = Date.now();
  let created = 0;
  for(const lic of (st.licenses || [])){
    if(!isVipLic(lic) || lic.revoked === true || lic.v1Status === 'revoked') continue;
    const prev = Number(lic.vipRenewAt || 0);
    if(!prev || now - prev <= LAPSE_MS + SLACK_MS) continue;
    const r = registerLapse(st, lic, {kh: khOf(lic), expiredAt: prev + LAPSE_MS, detectedAt: now, via, hwid: lic.serverId || lic.fingerprint || ''});
    if(r && r.created) created++;
    ensureServerNames(lic);
  }
  return created;
}

/* ---------- cổng chặn cho vip-use (RẺ — chỉ lọc mảng trong bộ nhớ) ---------- */
function gateFor(st, kh){
  if(!kh || kh === 'master') return null;
  const latest = latestOpenEvent(st, kh);
  if(!latest) return null;
  if(latest.status === 'pending'){
    return {deny: true, evId: latest.id, reason: 'PHIEN_CHO_DUYET',
      msg: 'Phiên VIP của key vừa hết hạn do mất kết nối — đang CHỜ CHỦ SHOP DUYỆT ("Cho tiếp tục"). Vui lòng chờ hoặc liên hệ chủ shop.'};
  }
  if(latest.status === 'rejected'){
    return {deny: true, evId: latest.id, reason: 'VIP_DA_TU_CHOI',
      msg: 'Yêu cầu dùng tiếp VIP sau khi mất phiên của key này đã bị CHỦ SHOP TỪ CHỐI. Liên hệ chủ shop để biết thêm chi tiết.'};
  }
  return null;
}

/* ---------- định dạng thời gian ---------- */
function msVN(ms){
  const d = new Date(Number(ms) || 0);
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function fmtDur(ms){
  const m = Math.max(0, Math.round((Number(ms) || 0) / 60000));
  if(m < 60) return m + ' phút';
  const h = Math.floor(m / 60);
  if(h < 48) return h + ' giờ ' + (m % 60) + ' phút';
  return Math.floor(h / 24) + ' ngày';
}

module.exports = {
  sessionMinutes, lapseHours, lapseLabel, touchMs, getMode, keyMaskOf, khOf, isVipLic, buyerOf,
  nextServerName, ensureServerNames, logPush, registerLapse, pluginTouch,
  scanLapses, gateFor, latestOpenEvent, msVN, fmtDur,
  SESSION_MS, LAPSE_MS, LAPSE_HOURS, SLACK_MS, TOUCH_MS, EVENTS_CAP, LOG_CAP,
};
