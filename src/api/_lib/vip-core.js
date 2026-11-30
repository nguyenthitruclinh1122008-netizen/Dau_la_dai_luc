/* /api/vip — API TẦN SUẤT CAO cho plugin: khách dùng tính năng VIP → server
   tính công thức tại server + trả LỆNH ĐÃ KÝ (hạn dùng vài giây, gắn đúng máy chủ).
   Plugin KHÔNG gửi key thật — chỉ gửi VÉ (ticket) đã ký từ activate; vé chứa sẵn
   kh (hash khóa 16 ký tự) nên nhật ký chỉ lưu hash, không lưu key.
   Nguyên tắc hiệu năng (29/11/2026):
   - KHÔNG đọc/ghi kho dữ liệu mỗi lần gọi: license đọc từ CACHE trong bộ nhớ
     (TTL 5 giây, các request đồng thời dùng chung 1 lần làm mới); nhật ký ghi
     GỘP LÔ (mỗi ~20 sự kiện hoặc 3 giây, đẩy kèm request hiện tại).
   - Connection pool Postgres ở _lib/pg.js (tái dùng kết nối giữa các request,
     không mở kết nối mới mỗi lần gọi).
   - Giới hạn tải 3 lớp: (1) chặn tổng tải mỗi instance → trả HTTP 429 +
     Retry-After để plugin tự lùi lại; (2) rate-limit riêng theo key;
     (3) cooldown riêng theo key+tính năng. */
'use strict';
const C = require('./core.js');
const LC = require('./license-contract.js');
const VA = require('./vip-approve.js');   /* 30/11: cổng duyệt phiên VIP hết hạn */

/* ---------- cấu hình hiệu năng (env đè được) ---------- */
function numEnv(name, min, max, def){
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : def;
}
const CFG = {
  cacheTtlMs: 5000,                                   /* tuổi thọ cache state */
  cmdTtlMs: numEnv('VIP_CMD_TTL_MS', 1000, 15000, 8000),  /* hạn dùng lệnh mặc định */
  shedPerSec: numEnv('VIP_SHED_PER_SEC', 10, 2000, 120),  /* tổng tải tối đa mỗi instance/giây */
  ratePerMinDef: numEnv('VIP_RATE_PER_MIN', 5, 600, 60),  /* giới hạn mỗi key/phút */
  logBatchN: numEnv('VIP_LOG_BATCH_N', 5, 200, 20),       /* gộp N sự kiện ghi 1 lần */
  logBatchMs: numEnv('VIP_LOG_BATCH_MS', 500, 15000, 3000),
  logCap: numEnv('VIP_LOG_CAP', 50, 2000, 300),           /* sổ nhật ký giữ tối đa */
};

/* ---------- CACHE state (đọc gộp — không mỗi request 1 lần đọc DB) ---------- */
let CACHE = {st: null, at: 0, refreshing: null, reads: 0, misses: 0, errors: 0};
async function cachedState(){
  const now = Date.now();
  if(CACHE.st && now - CACHE.at < CFG.cacheTtlMs){ CACHE.reads++; return CACHE.st; }
  CACHE.misses++;
  if(!CACHE.refreshing){
    CACHE.refreshing = C.getState()
      .then(st => { CACHE.st = st; CACHE.at = Date.now(); return st; })
      .catch(e => { CACHE.errors++;
        if(CACHE.st) return CACHE.st;        /* đọc lỗi → dùng bản cũ (grace) */
        throw e; })
      .finally(() => { CACHE.refreshing = null; });
  }
  return CACHE.refreshing;
}

/* ---------- (1) CHẶN TỔNG TẢI mỗi instance — cửa sổ trượt 1 giây ---------- */
const SHED_WIN = [];
function overShed(){
  const now = Date.now();
  while(SHED_WIN.length && now - SHED_WIN[0] >= 1000) SHED_WIN.shift();
  if(SHED_WIN.length >= CFG.shedPerSec) return true;
  SHED_WIN.push(now);
  return false;
}
function shedLoad(){ return SHED_WIN.length; }

/* ---------- (3) cooldown theo key+tính năng ---------- */
const CD = {};
function cooldownLeft(kh, feature, cooldownMs){
  if(!cooldownMs) return 0;
  const k = 'vipcd:' + kh + ':' + feature;
  const last = CD[k] || 0;
  const left = cooldownMs - (Date.now() - last);
  return left > 0 ? left : 0;
}
function cooldownMark(kh, feature){ CD['vipcd:' + kh + ':' + feature] = Date.now(); }
/* chống phát lại nonce (cùng vé+tính năng+nonce trong 3 giây) — dọn dẹp định kỳ
   để map không phình vô hạn khi lưu lượng nóng */
const NONCE = {};
let NONCE_N = 0;
function nonceReplay(kh, feature, nonce){
  if(!nonce) return false;
  const now = Date.now();
  const k = 'vipn:' + kh + ':' + feature + ':' + nonce;
  const last = NONCE[k] || 0;
  if(now - last < 3000) return true;
  if(NONCE_N > 4000){
    for(const kk of Object.keys(NONCE)){
      if(now - NONCE[kk] >= 3000){ delete NONCE[kk]; NONCE_N--; }
    }
  }
  NONCE[k] = now; NONCE_N++;
  return false;
}

/* ---------- nhật ký GỘP LÔ — chỉ lưu HASH khóa (kh), không bao giờ lưu key ---------- */
let LOGBUF = [];
function logPush(entry){ entry.t0 = Date.now(); LOGBUF.push(entry); }
function maybeFlush(){
  if(!LOGBUF.length) return null;
  const age = Date.now() - LOGBUF[0].t0;
  if(LOGBUF.length >= CFG.logBatchN || age >= CFG.logBatchMs) return flushLog();
  return null;
}
async function flushLog(){
  const batch = LOGBUF; LOGBUF = [];
  if(!batch.length) return;
  for(const e of batch) delete e.t0;
  try{
    await C.withState(async st => {
      const S = st.settings = st.settings || {};
      const arr = Array.isArray(S.vipUseLog) ? S.vipUseLog : [];
      S.vipUseLog = arr.concat(batch).slice(-CFG.logCap);
    });
  }catch(_){ /* mất lô này — không chặn khách vì log */ }
}

/* ---------- công thức VIP tính TẠI SERVER (không eval — chỉ mẫu an toàn) ---------- */
function computeAmount(formula, vars){
  const f = formula || {};
  if(f.type === 'fixed') return Math.max(0, Number(f.amount) || 0);
  if(f.type === 'linear'){
    const unit = Number(vars[f.unit] || 0);
    let a = (Number(f.base) || 0) + (Number(f.perUnit) || 0) * unit;
    if(f.cap != null) a = Math.min(Number(f.cap), a);
    if(f.min != null) a = Math.max(Number(f.min), a);
    return Math.max(0, a);
  }
  return 0;
}
/* biến cho mẫu lệnh — mọi giá trị lấy từ cache server, KHÔNG tin đầu vào plugin */
function templateVars(st, lic, s, feature, hwid, nonce, exp, amount){
  let tier = 0, points = 0, level = 0;
  if(lic){
    const tierSrc = String(lic.plan || lic.package || '');
    tier = Number(lic.tier) || (tierSrc.match(/\d+/) ? parseInt(tierSrc.match(/\d+/)[0], 10) : 0) || 0;
    const u = lic.userId ? (st.users || []).find(x => x.id === lic.userId) : null;
    if(u){ points = Number(u.points) || 0; level = Number(u.level) || 0; }
  }
  return {feature, hwid, kh: s.kh || 'master', nonce: nonce || '', exp, ts: Date.now(),
          amount, tier, points, level, wm: Number(s.w) || 0, buyer: String(s.n || '').slice(0, 40)};
}
function fillTemplate(tpl, vars){
  return String(tpl).replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m));
}

/* ---------- giúp đỡ phản hồi ---------- */
function licExpiryLocal(l){
  const e = l.expires != null ? String(l.expires) : '';
  return /^\d{4}-\d{2}-\d{2}/.test(e) ? e.slice(0, 10) : '';
}
function verdict(res, t0, kh, feature, hwid, reason, extra){
  logPush({at: C.vnStr(), kh, feature, hwid, result: reason, ms: Date.now() - t0});
  const fp = maybeFlush();
  const out = Object.assign({ok: false, reason}, extra || {});
  const done = () => C.json(res, 200, out);
  return fp ? fp.then(done, done) : done();
}

/* ——— entry ——— GET …?via=vip-health (số liệu pool/cache/shed, không đụng DB)
   POST …?via=vip-use (lệnh VIP đã ký) — cả hai gắn vào /api/licenses vì Vercel
   Hobby chỉ cho 12 serverless functions (đã dùng đủ 12 file src/api/*.js) */
function handleHealth(res){
  let pool = null;
  try{ if(C.pg && C.pg.poolStats) pool = C.pg.poolStats(); }catch(_){}
  /* 30/11: số liệu duyệt phiên VIP (chế độ + hàng chờ) từ CACHE — giám sát không đụng DB */
  let approve = null;
  try{
    const S = (CACHE.st && CACHE.st.settings) || {};
    approve = {mode: VA.getMode(CACHE.st || {}), pending: (S.vipApproveEvents || []).filter(e => e.status === 'pending').length};
  }catch(_){}
  return C.json(res, 200, {ok: true, via: 'vip-health', ts: Date.now(),
    cache: {ready: !!CACHE.st, ageMs: CACHE.st ? Date.now() - CACHE.at : -1, reads: CACHE.reads,
            misses: CACHE.misses, errors: CACHE.errors},
    shed: {perSec: CFG.shedPerSec, window: shedLoad()},
    pool, logBuffered: LOGBUF.length, cmdTtlMs: CFG.cmdTtlMs, approve});
}
async function handleUse(req, res){
  const t0 = Date.now();
  try{
    if(req.method !== 'POST') return C.fail(res, 405, 'Chỉ hỗ trợ POST.');

    /* (1) CHẶN TỔNG TẢI — rẻ nhất, đứng trước mọi việc. Vượt ngưỡng → 429 để
       plugin TỰ LÙI lại (backoff) thay vì ép server làm việc nặng đến sập. */
    if(overShed()){
      res.setHeader('Retry-After', '3');
      return C.json(res, 429, {ok: false, reason: 'SERVER_BAN', retryAfterMs: 3000,
        msg: 'Máy chủ đang quá tải — lùi lại thử sau.'});
    }

    let body = {};
    try{ body = await require('../auth.js').readBody(req, 8192); }catch(_){ body = {}; }
    const ticket = String(body.ticket || '').trim();
    const hwid = String(body.hwid || '').trim().slice(0, 40);
    const feature = String(body.feature || '').trim().toLowerCase().slice(0, 40);
    const nonce = String(body.nonce || '').trim().slice(0, 64);
    if(!ticket) return verdict(res, t0, '?', feature, hwid, 'TICKET_TRONG');
    if(!ticket.includes('.')) return verdict(res, t0, '?', feature, hwid, 'TICKET_KHONG_HOP_LE');
    if(!hwid) return verdict(res, t0, '?', feature, hwid, 'THIEU_HWID');
    if(!/^[a-z0-9][a-z0-9._-]{1,39}$/.test(feature)) return verdict(res, t0, '?', feature, hwid, 'SAI_TEN_TINH_NANG');

    /* (2) thẩm định vé — RSA/Ed25519 cục bộ, KHÔNG đụng DB */
    const s = LC.verifySession(ticket);
    if(!s) return verdict(res, t0, '?', feature, hwid, 'TICKET_KHONG_HOP_LE');
    const kh = s.kh || 'master';

    /* cấu hình tính năng từ CACHE (không đọc DB mỗi call) */
    const st = await cachedState();
    const S = st.settings || {};
    const feat = (S.vipFeatures || {})[feature];
    if(!feat || feat.enabled === false) return verdict(res, t0, kh, feature, hwid, 'FEATURE_KHONG_MO');

    /* (2b) giới hạn tốc độ RIÊNG THEO KEY — trong bộ nhớ, trả lý do riêng để plugin lùi */
    const perMin = Number(feat.ratePerMin) || CFG.ratePerMinDef;
    if(!C.rateHit('vipk:' + kh, perMin, 60 * 1000)){
      return verdict(res, t0, kh, feature, hwid, 'QUA_TAN_SUAT', {retryAfterMs: 1000, limitPerMin: perMin});
    }

    /* (3) vé quá tuổi thọ ngắn hạn → plugin tự activate lại (không đụng DB) */
    if(LC.isTicketStale(s)) return verdict(res, t0, kh, feature, hwid, 'TICKET_HET_HAN');
    /* máy: vé phải khớp hwid gửi kèm — lệnh chỉ sinh cho ĐÚNG máy chủ đang gọi */
    if(s.f && hwid !== s.f) return verdict(res, t0, kh, feature, hwid, 'KEY_GAN_MAY_KHAC');
    if(nonceReplay(kh, feature, nonce)) return verdict(res, t0, kh, feature, hwid, 'NONCE_TRUNG');

    /* trạng thái license từ CACHE — khớp nguyên tắc heartbeat (thu hồi/hết hạn/IP bị chặn) */
    let lic = null;
    if(s.l > 0){
      lic = (st.licenses || []).find(x => Number(x.nid || x.v1Id || 0) === s.l) || null;
      if(!lic) return verdict(res, t0, kh, feature, hwid, 'KEY_KHONG_TON_TAI');
      if(lic.revoked === true || lic.v1Status === 'revoked') return verdict(res, t0, kh, feature, hwid, 'KEY_DA_THU_HOI');
      const exp = licExpiryLocal(lic) || LC.LIFETIME;
      if(exp !== LC.LIFETIME && LC.isExpired(exp)) return verdict(res, t0, kh, feature, hwid, 'KEY_HET_HAN', {expires_at: exp.slice(0, 10)});
      if(Array.isArray(lic.blockedIps) && lic.blockedIps.some(b => b && b.ip === hwid)){
        return verdict(res, t0, kh, feature, hwid, 'KEY_GAN_MAY_KHAC');
      }
    }else{
      const expS = s.e;
      if(expS && expS !== LC.LIFETIME && LC.isExpired(expS)) return verdict(res, t0, kh, feature, hwid, 'KEY_HET_HAN');
    }

    /* (3c) DUYỆT PHIÊN VIP (30/11): key vừa mất phiên (mất mạng ≥ tuổi vé) mà chưa
       được duyệt tiếp → chặn với lý do riêng. Kiểm tra RẺ — lọc mảng trong bộ nhớ trên
       state đã cache, không đụng DB. Chế độ TỰ ĐỘNG duyệt sẵn nên cổng không chặn gì. */
    const gate = VA.gateFor(st, kh);
    if(gate) return verdict(res, t0, kh, feature, hwid, gate.reason, {msg: gate.msg, evId: gate.evId});

    /* (4) cooldown riêng theo key+tính năng */
    const cooldownMs = Math.max(0, Number(feat.cooldownMs) || 0);
    const left = cooldownLeft(kh, feature, cooldownMs);
    if(left > 0) return verdict(res, t0, kh, feature, hwid, 'ROI_COOLDOWN', {retryAfterMs: left});

    /* (5) tính công thức TẠI SERVER + dựng lệnh đã ký */
    const tpl = String(feat.cmdTemplate || '').trim();
    if(!tpl) return verdict(res, t0, kh, feature, hwid, 'LENH_CHUA_CAU_HINH');
    const ttlMs = Math.min(15000, Math.max(1000, Number(feat.ttlMs) || CFG.cmdTtlMs));
    const exp = Date.now() + ttlMs;
    const amount0 = computeAmount(feat.formula, {tier: 0, points: 0, level: 0, wm: Number(s.w) || 0});
    const vars = templateVars(st, lic, s, feature, hwid, nonce, exp, 0);
    vars.amount = computeAmount(feat.formula, vars);
    void amount0;
    const cmd = fillTemplate(tpl, vars);
    const payload = [cmd, kh, hwid, feature, String(exp), nonce || ''].join('|');
    const sig = LC.signCommand(payload);          /* Ed25519 — cùng khóa vé */
    const rs = LC.rsaSignCommand(payload);        /* RSA SHA256 co-sign — giống rs của vé */
    cooldownMark(kh, feature);
    logPush({at: C.vnStr(), kh, feature, hwid, result: 'OK', amount: vars.amount, ms: Date.now() - t0});
    const fp = maybeFlush();
    const done = () => C.json(res, 200, {ok: true, cmd, sig, rs, exp, ttl_ms: ttlMs,
      nonce: nonce || '', feature, amount: vars.amount});
    return fp ? fp.then(done, done) : done();
  }catch(e){
    try{ return C.json(res, 200, {ok: false, reason: 'LOI_SERVER', detail: String(e.message || e).slice(0, 160)}); }
    catch(_){ return; }
  }
}
module.exports = {handleUse, handleHealth};
