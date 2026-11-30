/* Đấu La Đại Lục — pg.js: client PostgreSQL wire protocol thuần Node (KHÔNG cần npm dependency).
   Dùng cho chế độ database "postgres" của web v2.0 (Neon / Postgres bất kỳ).
   - SCRAM-SHA-256 / cleartext / md5 / trust
   - Extended protocol có tham số $1,$2… (chống SQL injection — KHÔNG ghép chuỗi bao giờ)
   - Mỗi truy vấn mở 1 kết nối mới rồi đóng (đơn giản, an toàn cho BETA; Neon free đủ cho lưu lượng v2.0)
   Giới hạnknown: chỉ đọc/ghi giá trị dạng text + bytea (đủ cho state jsonb + file jar/ảnh). */
'use strict';
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');

const CONN = {url: '', host: '', port: 5432, user: '', db: '', pass: '', ssl: true};

function parseConn(urlStr){
  const u = new URL(urlStr);
  const sslParam = (u.searchParams.get('sslmode') || u.searchParams.get('ssl') || '').toLowerCase();
  const isLocal = ['127.0.0.1', 'localhost', '::1'].includes(u.hostname);
  CONN.url = urlStr;
  CONN.host = u.hostname;
  CONN.port = parseInt(u.port, 10) || 5432;
  CONN.user = decodeURIComponent(u.username || 'postgres');
  CONN.db = decodeURIComponent((u.pathname || '/postgres').slice(1) || 'postgres');
  CONN.pass = decodeURIComponent(u.password || '');
  CONN.ssl = sslParam ? ['require','verify-ca','verify-full','prefer','yes','true','1'].includes(sslParam) : !isLocal;
  /* FIX 26/11: nhớ sslmode gốc — 'N' (server không TLS) + sslmode bắt buộc phải LỖI RÕ
     ngay (đúng libpq), không được lặng lẽ chạy plaintext không mã hóa. */
  CONN.sslMode = sslParam || (!isLocal ? 'require' : 'prefer');
  CONN.sslReq = ['require','verify-ca','verify-full','yes','true','1'].includes(CONN.sslMode);
}

let _initPromise = null;
function init(urlStr){
  if(!urlStr || !/^postgres(ql)?:\/\//.test(String(urlStr))) return false;
  parseConn(urlStr);
  return true;
}
function active(){ return !!CONN.url; }

/* ---------- frame IO ---------- */
function connOnce(timeoutMs){
  return new Promise((resolve, reject) => {
    let sockRef = null;
    const t = setTimeout(() => {
      try{ if(sockRef) sockRef.destroy(); }catch(_){}
      reject(new Error('Postgres: kết nối quá hạn (' + CONN.host + ')'));
    }, timeoutMs || 8000);
    const done = (err, sock) => { clearTimeout(t); if(err) reject(err); else resolve(sock); };
    if(!CONN.ssl){ const s = net.connect(CONN.port, CONN.host); sockRef = s; wire(s, done); return; }
    /* SSLRequest trước: nếu server đồng ý 'S' → TLS, 'N' → plaintext */
    const pre = net.connect(CONN.port, CONN.host); sockRef = pre;
    let buf = Buffer.alloc(0);
    pre.on('connect', () => {
      const m = Buffer.alloc(8); m.writeInt32BE(8, 0); m.writeInt32BE(80877103, 4); pre.write(m);
    });
    pre.on('data', d => {
      buf = Buffer.concat([buf, d]);
      if(!buf.length) return;
      pre.removeAllListeners('data');
      pre.removeListener('error', onPreErr);
      if(buf[0] === 0x53){ /* S — upgrade TLS */
        /* servername chỉ đặt khi host là hostname (SNI) — host dạng IP thì bỏ qua để tránh
           DEP0123 (Node tương lai sẽ IGNORE servername IP — SNI sai thì Neon pooler vỡ routing) */
        const s = tls.connect({socket: pre, servername: net.isIP(CONN.host) ? undefined : CONN.host, rejectUnauthorized: false}); sockRef = s;
        wire(s, done);
      }else if(buf[0] === 0x4E){ /* N — server không TLS */
        if(CONN.sslReq){
          pre.destroy();
          done(new Error('Postgres: máy chủ không hỗ trợ SSL nhưng sslmode=' + CONN.sslMode + ' bắt buộc TLS'));
        }else{
          /* FIX 26/11 (bắt được khi test SCRAM cục bộ): socket thường đã ở trạng thái
             'open' (event 'connect' đã phát TRƯỚC khi wire() được gọi sau khi nhận 'N')
             → once('connect') KHÔNG BAO GIỜ phát nữa → treo đúng 8s rồi timeout.
             Socket đã 'open' thì hoàn tất ngay. */
          wire(pre, done);
        }
      }else{ pre.destroy(); done(new Error('Postgres: phản hồi SSL không rõ (' + buf[0] + ')')); }
    });
    const onPreErr = e => { try{pre.destroy();}catch(_){} done(new Error('Postgres TCP: ' + e.message)); };
    pre.on('error', onPreErr);
  });
}
function wire(sock, done){
  sock.setNoDelay(true);
  let fin = false;
  const okSock = () => { if(!fin){ fin = true; done(null, sock); } };
  sock.once('error', e => { if(fin) return; fin = true; try{sock.destroy();}catch(_){} done(new Error('Postgres socket: ' + e.message)); });
  /* FIX 25/11 (Neon thật): TLSSocket nâng cấp từ SSLRequest KHÔNG PHÁT 'connect' — chỉ phát
     'secureConnect' sau khi bắt tay TLS xong. Bản cũ chờ 'connect' nên MỌI kết nối TLS treo
     đúng 8s rồi timeout (đã xác nhận trên BETA thật 6/6 lần) — còn Postgres thường không TLS
     thì 'connect' phát bình thường nên test cục bộ trước đây vẫn pass. */
  if(sock.encrypted){ sock.once('secureConnect', okSock); }
  else if(sock.readyState === 'open'){ okSock(); }  /* FIX 26/11: đường 'N' — đã connect từ trước */
  else{ sock.once('connect', okSock); }
}

function send(sock, type, payload){
  const head = Buffer.alloc(5);
  head.write(type, 0, 'ascii');
  head.writeInt32BE(payload.length + 4, 1);
  sock.write(Buffer.concat([head, payload]));
}
function msgBody(strings, extra){
  /* ghép các cstring + buffer phụ */
  const parts = [];
  for(const s of strings) parts.push(Buffer.from(String(s) + '\0', 'utf8'));
  if(extra) parts.push(extra);
  return Buffer.concat(parts);
}

/* reader bền vững: MỘT listener 'data' cho cả vòng đời kết nối — hàng đợi người đọc theo thứ tự.
   (bản cũ dùng unshift() + gắn lại listener gây RACE: phần thân tin bị mất ở flowing mode) */
function makeReader(sock, defaultMs){
  let buf = Buffer.alloc(0), err = null, done = false;
  const waiters = [];
  sock.on('data', d => { buf = Buffer.concat([buf, d]); flush(); });
  sock.once('error', e => { err = e; failAll(); });
  sock.once('close', () => { done = true; failAll(); });
  function failAll(){
    while(waiters.length){ const w = waiters.shift(); clearTimeout(w.timer); w.reject(err || new Error('Postgres: kết nối đóng sớm')); }
  }
  function flush(){
    while(waiters.length && buf.length >= waiters[0].n){
      const w = waiters.shift(); clearTimeout(w.timer);
      const b = buf.slice(0, w.n); buf = buf.slice(w.n);
      w.resolve(b);
    }
  }
  return function read(n, ms){
    return new Promise((resolve, reject) => {
      if(err || done) return reject(err || new Error('Postgres: kết nối đóng sớm'));
      const w = {n, resolve, reject, timer: setTimeout(() => {
        const i = waiters.indexOf(w); if(i >= 0) waiters.splice(i, 1);
        reject(new Error('Postgres: đọc dữ liệu quá hạn'));
      }, ms || defaultMs || 8000)};
      waiters.push(w); flush();
    });
  };
}
async function readMessage(sock, read, timeoutMs){
  const head = await read(5, timeoutMs);
  const type = String.fromCharCode(head[0]);
  const len = head.readInt32BE(1) - 4;
  if(len < 0 || len > 64 * 1024 * 1024) throw new Error('Postgres: khung tin lỗi (len=' + len + ')');
  const body = len ? await read(len, timeoutMs) : Buffer.alloc(0);
  return {type, body};
}

/* ---------- auth ---------- */
function scramFinal(clientNonce, serverFirst, password){
  const parts = {};
  for(const w of String(serverFirst).split(',')) parts[w.slice(0, 1)] = w.slice(2);
  const r = parts.r || '', s = parts.s || '', i = parseInt(parts.i || '4096', 10);
  if(!r.startsWith(clientNonce)) throw new Error('Postgres SCRAM: nonce không khớp');
  const salted = crypto.pbkdf2Sync(String(password), Buffer.from(s, 'base64'), i, 32, 'sha256');
  const ckey = crypto.createHmac('sha256', salted).update('Client Key').digest();
  const skey = crypto.createHash('sha256').update(ckey).digest();
  const clientFinalNoProof = 'c=biws,r=' + r;
  /* FIX 25/11 (RFC 5802): AuthMessage phải dùng client-first-BARE ("n=,r=…") — KHÔNG kèm
     header gs2 "n,,". Bản cũ ghép cả "n,," nên server Postgres thật (Neon) tính chữ ký khác
     → từ chối proof (28P01) ngay sau khi lỗi TLS được sửa. Chưa lộ ra trước đây vì kịch bản
     Postgres E2E chưa từng chạy được trong sandbox. */
  const authMsg = 'n=,r=' + clientNonce + ',' + serverFirst + ',' + clientFinalNoProof;
  const csig = crypto.createHmac('sha256', skey).update(authMsg).digest();
  const proof = Buffer.alloc(32);
  for(let k = 0; k < 32; k++) proof[k] = ckey[k] ^ csig[k];
  const clientFinal = clientFinalNoProof + ',p=' + proof.toString('base64');
  /* FIX 25/11 (RFC 5802): ServerSignature = HMAC(ServerKey, AuthMessage) với
     ServerKey = HMAC(SaltedPassword, "Server Key") — bản cũ dùng nhầm StoredKey nên
     client tự từ chối chữ ký ĐÚNG của server ('chữ ký server không khớp').
     Máy chủ giả lập TLS+SCRAM chuẩn RFC đã bắt được cả 3 lỗi này. */
  const serverKey = crypto.createHmac('sha256', salted).update('Server Key').digest();
  const ssig = crypto.createHmac('sha256', serverKey).update(authMsg).digest();
  return {clientFinal, expectServerSig: 'v=' + ssig.toString('base64')};
}

async function handshake(sock, read, timeoutMs){
  /* StartupMessage: int32 độ dài + int32 protocol 3.0 (196608) + các cặp tham số cstring + \0 */
  const ver = Buffer.alloc(4); ver.writeInt32BE(196608, 0);
  const startup = Buffer.concat([ver, msgBody(['user', CONN.user, 'database', CONN.db], Buffer.from([0]))]);
  const head = Buffer.alloc(4); head.writeInt32BE(startup.length + 4, 0);
  sock.write(Buffer.concat([head, startup]));
  let scramState = null;
  for(;;){
    const m = await readMessage(sock, read, timeoutMs);
    if(m.type === 'R'){ /* Authentication */
      const code = m.body.readInt32BE(0);
      if(code === 0) continue;                    /* ok */
      if(code === 3){                             /* cleartext */
        send(sock, 'p', msgBody([CONN.pass]));
      }else if(code === 5){                       /* md5 */
        const salt = m.body.slice(4, 8);
        const h = crypto.createHash('md5').update(String(CONN.pass) + String(CONN.user)).digest('hex');
        const h2 = crypto.createHash('md5').update(h + salt).digest('hex');
        send(sock, 'p', msgBody(['md5' + h2]));
      }else if(code === 10){                      /* SASL */
        let off = 4; const mechs = [];
        while(off < m.body.length && m.body[off] !== 0){
          let e = off; while(e < m.body.length && m.body[e] !== 0) e++;
          mechs.push(m.body.slice(off, e).toString('ascii')); off = e + 1;
        }
        if(!mechs.includes('SCRAM-SHA-256')) throw new Error('Postgres SASL: chỉ hỗ trợ SCRAM-SHA-256, server yêu cầu ' + mechs.join('/'));
        const nonce = crypto.randomBytes(18).toString('base64');
        scramState = {nonce};
        const ir = 'n,,n=,r=' + nonce;
        const p = Buffer.concat([Buffer.from('SCRAM-SHA-256\0', 'ascii'), (() => { const b = Buffer.alloc(4); b.writeInt32BE(ir.length, 0); return b; })(), Buffer.from(ir, 'utf8')]);
        send(sock, 'p', p);
      }else if(code === 11 && scramState){        /* SASLContinue — server-first-message */
        const sf = m.body.slice(4).toString('utf8');
        const f = scramFinal(scramState.nonce, sf, CONN.pass);
        scramState.expect = f.expectServerSig;
        /* FIX 26/11 (08P01 trên Neon thật + PG17 thật): SASLResponse là "byten" — gửi ĐÚNG
           bytes client-final-message, KHÔNG phải cstring. msgBody() nối thêm \0 ở cuối
           → server thấy rác sau proof → 'malformed SCRAM message' (PG17 thật, tái hiện
           trong 6 ms) / 'authentication protocol violation' (Neon thật). libpq cũng gửi
           không \0. Lỗi chưa lộ trước đây vì E2E chạy dưới auth trust (không SCRAM). */
        send(sock, 'p', Buffer.from(f.clientFinal, 'utf8'));
      }else if(code === 12 && scramState){        /* SASLFinal — server-final-message */
        const vf = m.body.slice(4).toString('utf8');
        if(vf !== scramState.expect) throw new Error('Postgres SCRAM: chữ ký server không khớp');
      }else throw new Error('Postgres auth: mã không hỗ trợ (' + code + ')');
    }
    else if(m.type === 'E'){
      const err = parseError(m.body);
      throw new Error('Postgres lỗi: ' + err.M + (err.C ? ' [' + err.C + ']' : ''));
    }
    else if(m.type === 'Z'){ return; }            /* ReadyForQuery */
  }
}

function parseError(body){
  const out = {};
  let off = 0;
  while(off < body.length && body[off] !== 0){
    const code = String.fromCharCode(body[off]); off++;
    let e = off; while(e < body.length && body[e] !== 0) e++;
    out[code] = body.slice(off, e).toString('utf8'); off = e + 1;
  }
  return out;
}

/* ---------- query ---------- */
const BYTEA_OID = 17, BOOL_OID = 16;
function decodeCell(val, typeOid){
  if(val === null) return null;
  if(typeOid === BYTEA_OID) return Buffer.from(String(val).startsWith('\\x') ? String(val).slice(2) : String(val), 'hex');
  if(typeOid === BOOL_OID) return val === 't';
  return val;
}

/* Giao thức Parse/Bind/Describe/Execute/Sync chạy trên 1 kết nối ĐÃ handshake xong.
   KHÔNG tự đóng kết nối — caller quyết định giữ lại (pool) hay vứt (one-shot). */
async function runOnConn(conn, sqlText, params, timeoutMs){
  const sock = conn.sock, read = conn.read;
  const n = (params || []).length;
    /* Parse */
    {
      const pt = Buffer.alloc(2); pt.writeInt16BE(0, 0);           /* 0 tham số có kiểu chỉ định trước */
      send(sock, 'P', Buffer.concat([Buffer.from('\0', 'ascii'), Buffer.from(sqlText, 'utf8'), Buffer.from('\0', 'ascii'), pt]));
    }
    /* Bind — tham số dạng TEXT (bytea gửi dạng \x hex + cast $n::bytea trong câu SQL) */
    {
      const parts = [Buffer.from('\0\0', 'ascii')];                /* portal, statement */
      const fmt = Buffer.alloc(2); fmt.writeInt16BE(0, 0);         /* 0 mã định dạng tham số = mặc định TEXT hết */
      const nbuf = Buffer.alloc(2); nbuf.writeInt16BE(n, 0);
      parts.push(fmt, nbuf);
      for(const v of (params || [])){
        if(v === null || v === undefined){ const l = Buffer.alloc(4); l.writeInt32BE(-1, 0); parts.push(l); }
        else{
          const b = Buffer.isBuffer(v) ? Buffer.from('\\x' + v.toString('hex'), 'utf8') : Buffer.from(String(v), 'utf8');
          const l = Buffer.alloc(4); l.writeInt32BE(b.length, 0);
          parts.push(l, b);
        }
      }
      const rf = Buffer.alloc(2); rf.writeInt16BE(0, 0);           /* 0 định dạng kết quả (text) */
      parts.push(rf);
      send(sock, 'B', Buffer.concat(parts));
    }
    send(sock, 'D', Buffer.from('P\0', 'ascii'));                  /* Describe portal */
    { const e = Buffer.concat([Buffer.from('\0', 'ascii'), (() => { const b = Buffer.alloc(4); b.writeInt32BE(0, 0); return b; })()]); send(sock, 'E', e); }  /* Execute: portal '' + max_rows 0 */
    send(sock, 'S', Buffer.alloc(0));                              /* Sync */
    /* đọc đến ReadyForQuery */
    let cols = [], rows = [], tag = '';
    for(;;){
      const m = await readMessage(sock, read, timeoutMs);
      if(m.type === 'T'){
        const nc = m.body.readInt16BE(0); let off = 2; cols = [];
        for(let i = 0; i < nc; i++){
          let e = off; while(e < m.body.length && m.body[e] !== 0) e++;
          const name = m.body.slice(off, e).toString('utf8'); off = e + 1;
          const typeOid = m.body.readUInt32BE(off + 4 + 2);       /* bỏ tableOid(4)+attnum(2) */
          off += 4 + 2 + 4 + 2 + 4 + 2;
          cols.push({name, typeOid});
        }
      }
      else if(m.type === 'D'){
        const nc = m.body.readInt16BE(0); let off = 2; const row = {};
        for(let i = 0; i < nc && i < cols.length; i++){
          const l = m.body.readInt32BE(off); off += 4;
          row[cols[i].name] = (l === -1) ? null : decodeCell(m.body.slice(off, off + l).toString('utf8'), cols[i].typeOid);
          if(l > 0) off += l;
        }
        rows.push(row);
      }
      else if(m.type === 'C'){ tag = m.body.slice(0, m.body.length - 1).toString('utf8'); }
      else if(m.type === 'E'){
        const err = parseError(m.body);
        throw new Error('Postgres query: ' + err.M + (err.C ? ' [' + err.C + ']' : ''));
      }
      else if(m.type === 'Z'){ break; }
    }
    const mc = /(\d+)\s*$/.exec(tag || '');
    return {rows, rowCount: mc ? parseInt(mc[1], 10) : rows.length, command: (tag || '').split(' ')[0]};
}

/* Đường DỰ PHỌNG: mỗi truy vấn 1 kết nối mới rồi đóng (giữ nguyên hành vi cũ — dùng khi
   pool tắt (PG_POOL_MAX=0), pool đầy quá hạn chờ, hoặc khởi động schema). */
async function runQueryNoPool(sqlText, params, timeoutMs){
  if(!active()) throw new Error('pg.js: chưa init() với DATABASE_URL');
  const sock = await connOnce(timeoutMs);
  const read = makeReader(sock, timeoutMs);
  try{
    await handshake(sock, read, timeoutMs);
    return await runOnConn({sock, read}, sqlText, params, timeoutMs);
  }finally{
    try{ sock.end(); sock.destroy(); }catch(_){}
  }
}

/* ---------- CONNECTION POOL (29/11/2026) ----------
   Yêu cầu cho API tần suất cao (/api/vip — mỗi lần khách dùng chiêu VIP):
   KHÔNG mở kết nối mới mỗi lần gọi. Pool giữ N kết nối TLS+SCRAM sống và tái sử
   dụng giữa các request (Vercel giữ instance ấm); keepalive 55 giây chống Neon
   ngắt kết nối idle; kết nối già/quá dùng tự tái tạo. Tắt bằng env PG_POOL_MAX=0.
   Kết nối giữ nguyên giao thức chuẩn: sau ReadyForQuery (Z) là idle-ready. */
const POOL = {conns: [], creating: 0, timer: null, created: 0, reuses: 0, fallbacks: 0, killed: 0};
function poolMaxConns(){
  const v = parseInt(process.env.PG_POOL_MAX, 10);
  return Number.isFinite(v) ? Math.min(10, Math.max(0, v)) : 3;
}
function makePooledConn(timeoutMs){
  return (async () => {
    const sock = await connOnce(timeoutMs);
    const read = makeReader(sock, timeoutMs);
    await handshake(sock, read, timeoutMs);
    const conn = {sock, read, busy: true, uses: 1, bornAt: Date.now(), lastUsed: Date.now(), dead: false};
    sock.once('close', () => { conn.dead = true; dropPooled(conn); });
    sock.once('error', () => { conn.dead = true; dropPooled(conn); });
    POOL.created++; POOL.conns.push(conn);
    return conn;
  })();
}
function dropPooled(conn){
  const i = POOL.conns.indexOf(conn);
  if(i >= 0){ POOL.conns.splice(i, 1); POOL.killed++; }
  try{ conn.sock.destroy(); }catch(_){}
}
async function acquireConn(timeoutMs){
  const deadline = Date.now() + (timeoutMs || 4000);
  for(;;){
    const now = Date.now();
    const c = POOL.conns.find(x => !x.busy && !x.dead && now - x.bornAt < 10 * 60e3 && x.uses < 40000);
    if(c){ c.busy = true; c.uses++; POOL.reuses++; return c; }
    /* đếm CẢ các kết nối đang handshake (creating) — nếu không, 30 request đồng thời
       cùng thấy alive=0 và tạo vượt max (bắt được trong test tải 10k RPS) */
    const inflight = POOL.conns.filter(x => !x.dead).length + POOL.creating;
    if(inflight < poolMaxConns()){
      POOL.creating++;
      try{ return await makePooledConn(timeoutMs); }
      catch(_){ return null; }   /* DB hỏng thật → đường one-shot sẽ báo lỗi gốc */
      finally{ POOL.creating--; }
    }
    if(now >= deadline) return null;
    await new Promise(r => setTimeout(r, 15));
  }
}
function releaseConn(conn, fatal){
  if(fatal || conn.dead){ dropPooled(conn); return; }
  if(Date.now() - conn.bornAt > 10 * 60e3 || conn.uses > 40000){ dropPooled(conn); return; }
  conn.busy = false; conn.lastUsed = Date.now();
}
/* keepalive: kết nối idle > 45 giây → ping SELECT 1 ( Neon ngắt idle lâu );
   mark busy trong lúc ping để không đụng độ với query thật. */
function ensurePoolTimer(){
  if(POOL.timer || !active()) return;
  POOL.timer = setInterval(() => {
    for(const c of POOL.conns.slice()){
      if(c.busy || c.dead || Date.now() - c.lastUsed < 45e3) continue;
      c.busy = true;
      runOnConn(c, 'SELECT 1', [], 4000)
        .then(() => { c.busy = false; c.lastUsed = Date.now(); })
        .catch(() => dropPooled(c));
    }
  }, 55e3);
  try{ POOL.timer.unref(); }catch(_){}
}
function poolStats(){
  const alive = POOL.conns.filter(x => !x.dead).length;
  const busy = POOL.conns.filter(x => x.busy && !x.dead).length;
  return {max: poolMaxConns(), alive, busy, idle: alive - busy, creating: POOL.creating,
          created: POOL.created, reuses: POOL.reuses, fallbacks: POOL.fallbacks, killed: POOL.killed};
}
async function runQuery(sqlText, params, timeoutMs){
  if(!active()) throw new Error('pg.js: chưa init() với DATABASE_URL');
  const max = poolMaxConns();
  if(max <= 0) return runQueryNoPool(sqlText, params, timeoutMs);
  ensurePoolTimer();
  let conn = null;
  try{ conn = await acquireConn(timeoutMs || 4000); }catch(_){ conn = null; }
  if(!conn){ POOL.fallbacks++; return runQueryNoPool(sqlText, params, timeoutMs); }
  try{
    const r = await runOnConn(conn, sqlText, params, timeoutMs);
    releaseConn(conn, false);
    return r;
  }catch(e){
    releaseConn(conn, true);
    throw e;
  }
}
/* câu lệnh KHÔNG tham số (DDL khởi tạo) — simple query, 1 lượt */
async function runSimple(sqlText, timeoutMs){
  if(!active()) throw new Error('pg.js: chưa init()');
  const sock = await connOnce(timeoutMs);
  const read = makeReader(sock, timeoutMs);
  try{
    await handshake(sock, read, timeoutMs);
    send(sock, 'Q', msgBody([sqlText]));
    let tag = '';
    for(;;){
      const m = await readMessage(sock, read, timeoutMs);
      if(m.type === 'C') tag = m.body.slice(0, m.body.length - 1).toString('utf8');
      else if(m.type === 'E'){ const err = parseError(m.body); throw new Error('Postgres: ' + err.M + (err.C ? ' [' + err.C + ']' : '')); }
      else if(m.type === 'Z') break;
    }
    return {rows: [], rowCount: 0, command: tag};
  }finally{
    try{ sock.end(); sock.destroy(); }catch(_){}
  }
}

/* schema riêng v2beta — KHÔNG BAO GIỜ đụng public.* (bảng của web chính) */
const SCHEMA_DDL = [
  'CREATE SCHEMA IF NOT EXISTS v2beta',
  'CREATE TABLE IF NOT EXISTS v2beta.state (id integer PRIMARY KEY CHECK (id = 1), doc jsonb NOT NULL, rev bigint NOT NULL DEFAULT 1, updated timestamptz NOT NULL DEFAULT now())',
  'CREATE TABLE IF NOT EXISTS v2beta.files (path text PRIMARY KEY, data bytea NOT NULL, ctype text NOT NULL DEFAULT \'application/octet-stream\', size bigint NOT NULL DEFAULT 0, updated timestamptz NOT NULL DEFAULT now())'
];
let _schemaReady = false;
async function ensureSchema(){
  if(_schemaReady) return;
  /* FIX 25/11: gộp 3 DDL vào 1 kết nối (simple query nhận nhiều lệnh cách bằng ';')
     — Neon cold start tiết kiệm 2 lần bắt tay TLS+SCRAM, /api/state dễ nằm trong lưới an toàn 12s */
  await runSimple(SCHEMA_DDL.join(';\n'));
  _schemaReady = true;
}

module.exports = {init, active, ensureSchema, query: runQuery, poolStats};
