// GameBase — a tiny self-hosted "Firebase for games": auth, realtime DB, rules, leaderboards, rooms.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const PUB = path.join(__dirname, 'public');

// ---------- storage: Postgres when DATABASE_URL is set (survives restarts/deploys), else a JSON file ----------
let db = { secret: crypto.randomBytes(32).toString('hex'), adminKey: crypto.randomBytes(12).toString('hex'), projects: {} };
const UPLOADS = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
const DBURL = process.env.DATABASE_URL;
const pool = DBURL ? new (require('pg').Pool)({ connectionString: DBURL, max: 3, connectionTimeoutMillis: 15000, query_timeout: 30000, idleTimeoutMillis: 10000, keepAlive: true,
  ssl: /sslmode=disable|localhost|127\.0\.0\.1/.test(DBURL) ? false : { rejectUnauthorized: false } }) : null;
// Neon drops idle connections: without this handler the whole process crashes on 'Connection terminated unexpectedly'
if (pool) pool.on('error', e => console.error('pg pool error (ignored, pool reconnects):', e.message));
process.on('unhandledRejection', e => { console.error('unhandled rejection:', e && e.message || e); if (process.env.GB_STRICT) process.exit(1); }); // tests set GB_STRICT so failures are not swallowed
function newProject(name, id) {
  id = id || crypto.randomBytes(4).toString('hex');
  return db.projects[id] = { id, name, apiKey: 'gb_' + crypto.randomBytes(12).toString('hex'), users: {}, docs: {}, boards: {}, rules: {}, files: {}, games: {} };
}
const projectByKey = k => Object.values(db.projects).find(p => p.apiKey === k);
// In file mode this runs synchronously (no await is reached), so `db` is ready immediately.
async function loadState() {
  if (pool) {
    await pool.query('create table if not exists gamebase_state (id int, data jsonb)');
    await pool.query('create unique index if not exists gamebase_state_id on gamebase_state (id)');
    await pool.query('create table if not exists gamebase_blobs (slug text, id text, data text)');
    await pool.query('create unique index if not exists gamebase_blobs_k on gamebase_blobs (slug, id)');
    const r = await pool.query('select data from gamebase_state where id = 1');
    if (r.rows[0]) db = { ...db, ...r.rows[0].data };
  } else if (fs.existsSync(DATA_FILE)) db = { ...db, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) };
  if (db.users) { // migrate single-project data (v1)
    const d = newProject('default', 'default'); Object.assign(d, { users: db.users, docs: db.docs, boards: db.boards, rules: db.rules, files: {} });
    delete db.users; delete db.docs; delete db.boards; delete db.rules;
  }
  if (!db.projects.default) newProject('default', 'default');
  if (!db.projects.studio) newProject('studio', 'studio'); // accounts of people who upload games
  db.settings = { signupOpen: true, uploadOpen: true, banner: '', maintenance: false, maintMsg: '', maxUserGames: 3, maxUserGameMB: 6, maxChatFileMB: 3, badWords: [], blockedIps: [], requireApproval: false, commentsOpen: true, reportLimit: 3, popup: '', adminNotes: '', inviteCode: '', cats: [], pick: '', welcomeMsg: '', shop: { off: [], price: {} }, coinMult: 1, siteName: '', tagline: '', bannerColor: '', quickReplies: [], msgPerMin: 20, uploadsPerHour: 10, ipRate: 300, ...(db.settings || {}) };
  db.log = db.log || []; db.stats = db.stats || {}; db.events = db.events || []; db.comments = db.comments || {}; db.requests = db.requests || []; db.ureports = db.ureports || []; db.staff = db.staff || []; db.audit = db.audit || []; db.notifs = db.notifs || {}; db.news = db.news || [];
  db.chat = { codes: {}, friends: {}, reqs: [], msgs: {}, blocks: {}, read: {}, bc: [], ...(db.chat || {}) };
  db.chat.files = db.chat.files || {};
  if (process.env.ADMIN_KEY) db.adminKey = process.env.ADMIN_KEY;
  save();
}
let t = null, saving = false, dirty = false; const saveStat = { errors: 0, lastErr: '', lastErrAt: 0, lastOkAt: 0 };
async function flush() { // serialized so two saves never overlap
  if (saving) { dirty = true; return; }
  saving = true;
  try { await pool.query('insert into gamebase_state (id, data) values (1, $1) on conflict (id) do update set data = excluded.data', [JSON.stringify(db)]); saveStat.lastOkAt = Date.now(); }
  catch (e) { console.error('save failed:', e.message); saveStat.errors++; saveStat.lastErr = String(e.message).slice(0, 120); saveStat.lastErrAt = Date.now(); setTimeout(() => save(), 3000); } // retry soon so a dropped connection doesn't lose changes
  finally { saving = false; if (dirty) { dirty = false; flush(); } }
}
const save = () => { clearTimeout(t); t = setTimeout(pool ? flush : () => fs.writeFile(DATA_FILE, JSON.stringify(db), () => {}), 200); };
async function seedGames() { // bundled starter games: added once; deleting one in admin keeps it deleted
  const dir = path.join(__dirname, 'seed-games'); let meta; try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch { return; }
  db.seeded = db.seeded || []; const P = db.projects.default;
  for (const slug of db.seeded) { if (meta[slug]) continue; const [, g] = findGame(slug); if (g && g.owner === 'admin' && g.ownerName === 'GameBase') await dropGame(slug); } // retired bundled games disappear
  for (const [slug, m] of Object.entries(meta)) {
    if (db.seeded.includes(slug)) continue; db.seeded.push(slug); if (findGame(slug)[0]) continue;
    const buf = fs.readFileSync(path.join(dir, slug, 'index.html'));
    await storeGame(P, slug, m.name, { files: { 'index.html': { type: GAME_TYPES['.html'], buf } }, total: buf.length }, { trusted: false, listed: true, owner: 'admin', ownerName: 'GameBase', desc: m.desc, cat: m.cat });
  }
}
const ready = (async () => { // the database may be slow to wake: retry instead of hanging forever or crashing
  for (let i = 0; ; i++) { try { return await loadState(); } catch (e) { console.error('loadState failed (attempt ' + (i + 1) + '):', e.message); if (i >= 40) throw e; await new Promise(r => setTimeout(r, 3000)); } }
})();
let booting = false; // true only when run as the real server, until the database state is loaded
// Game files live outside the main JSON state (Postgres table, or files on disk) so many games don't bloat every save.
const GAMES_DIR = process.env.GAMES_DIR || path.join(UPLOADS, '_games');
const blobCache = new Map(); let cacheBytes = 0; // tiny LRU so popular games aren't re-read from the DB on every request
async function blobPut(slug, id, buf) {
  { const ck = slug + '/' + id, v = blobCache.get(ck); if (v) { blobCache.delete(ck); cacheBytes -= v.length; } }
  if (pool) await pool.query('insert into gamebase_blobs (slug, id, data) values ($1, $2, $3) on conflict (slug, id) do update set data = excluded.data', [slug, id, buf.toString('base64')]);
  else { const d = path.join(GAMES_DIR, slug); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, id), buf); }
}
async function blobGet(slug, id) {
  const ck = slug + '/' + id, hit = blobCache.get(ck); if (hit) { blobCache.delete(ck); blobCache.set(ck, hit); return hit; }
  let buf = null;
  if (pool) { const r = await pool.query('select data from gamebase_blobs where slug = $1 and id = $2', [slug, id]); if (r.rows[0]) buf = Buffer.from(r.rows[0].data, 'base64'); }
  else try { buf = fs.readFileSync(path.join(GAMES_DIR, slug, id)); } catch {}
  if (buf && buf.length < 8e6) { blobCache.set(ck, buf); cacheBytes += buf.length; for (const [k, v] of blobCache) { if (cacheBytes <= 24e6) break; blobCache.delete(k); cacheBytes -= v.length; } }
  return buf;
}
async function blobDelOne(slug, id) {
  const ck = slug + '/' + id, v = blobCache.get(ck); if (v) { blobCache.delete(ck); cacheBytes -= v.length; }
  if (pool) await pool.query('delete from gamebase_blobs where slug = $1 and id = $2', [slug, id]).catch(() => {});
  else fs.rmSync(path.join(GAMES_DIR, slug, id), { force: true });
}
async function blobDel(slug) {
  for (const [k, v] of blobCache) if (k.startsWith(slug + '/')) { blobCache.delete(k); cacheBytes -= v.length; }
  if (pool) await pool.query('delete from gamebase_blobs where slug = $1', [slug]).catch(() => {});
  else fs.rmSync(path.join(GAMES_DIR, slug), { recursive: true, force: true });
}
process.on('SIGTERM', async () => { // platforms stop the app on every deploy: save the last writes first
  clearTimeout(t);
  try { pool ? await flush() : fs.writeFileSync(DATA_FILE, JSON.stringify(db)); } catch {}
  process.exit(0);
});

// ---------- auth ----------
const b64 = b => Buffer.from(b).toString('base64url');
const sign = p => { const body = b64(JSON.stringify(p)); return body + '.' + crypto.createHmac('sha256', db.secret).update(body).digest('base64url'); };
function verify(tok, P) {
  if (!tok) return null; const [body, sig] = tok.split('.');
  const exp = crypto.createHmac('sha256', db.secret).update(body || '').digest('base64url');
  if (!sig || sig.length !== exp.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(exp))) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url')); return p.exp > Date.now() && p.pid === P.id ? p : null; } catch { return null; }
}
const hash = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, 32, (e, k) => e ? no(e) : ok(k.toString('hex')))); // async: runs in the thread pool, doesn't block the event loop
const issue = (P, u) => sign({ pid: P.id, uid: u.id, name: u.name, exp: Date.now() + 7 * 864e5 });

// ---------- rules: public | auth | owner | none ----------
const DEFAULT_RULE = { read: 'auth', write: 'owner' };
const rule = (P, col) => ({ ...DEFAULT_RULE, ...(P.rules[col] || {}) });
function allowed(P, kind, col, doc, uid, admin) {
  if (admin) return true;
  const r = rule(P, col)[kind];
  if (r === 'public') return true;
  if (r === 'none') return false;
  if (!uid) return false;
  if (r === 'auth') return true;
  if (r === 'owner') return doc ? doc._owner === uid : true; // creating is allowed for any signed-in user
  return false;
}

// ---------- realtime ----------
const subs = new Set();   // {ws, col, id}
const rooms = new Map();  // name -> Map(connId -> {id,name,state,ws})
function emitChange(P, col, id, doc) {
  for (const s of subs) {
    if (s.P !== P || s.col !== col || (s.id && s.id !== id)) continue;
    if (doc && !allowed(s.P, 'read', col, doc, s.uid, s.admin)) continue;
    s.ws.send(JSON.stringify({ type: 'change', col, id, doc: doc || null }));
  }
}

// ---------- HTTP ----------
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(obj)); };
const body = (req, max = 1e6) => new Promise(r => { let d = '', big = false; req.on('data', c => { if (big) return; d += c; if (d.length > max) { big = true; d = ''; } }); req.on('end', () => { if (big) return r({ __tooBig: true }); try { r(d ? JSON.parse(d) : {}); } catch { r(null); } }); });
const ipOf = req => (process.env.TRUST_PROXY && req.headers['x-forwarded-for']?.split(',').pop().trim()) || req.socket.remoteAddress;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml' };


// ---------- rate limit (fixed window, per ip) ----------
const hits = new Map();
function limited(k, max, win = 60000) {
  const now = Date.now(), h = hits.get(k);
  if (!h || now > h.reset) { hits.set(k, { n: 1, reset: now + win }); return false; }
  return ++h.n > max;
}
setInterval(() => { const n = Date.now(); for (const [k, h] of hits) if (n > h.reset) hits.delete(k); }, 60000).unref();

// ---------- file storage: PUT /api/files/<name> (raw body, signed-in) · GET /api/files/<id> (public) ----------
const MAX_FILE = 5 * 1024 * 1024;
const SAFE_TYPES = /^(image\/(png|jpeg|gif|webp)|audio\/(mpeg|ogg|wav)|application\/json|text\/plain)$/;
function files(req, res, p, P, user, admin) {
  if (req.method === 'GET' && p[2]) {
    const m = P.files[p[2]]; if (!m) return json(res, 404, { error: 'not found' });
    res.writeHead(200, { 'content-type': m.type, 'content-length': m.size, 'x-content-type-options': 'nosniff', 'access-control-allow-origin': '*' });
    return fs.createReadStream(path.join(UPLOADS, P.id, m.id)).pipe(res);
  }
  if (req.method === 'PUT' && p[2]) {
    if (!user && !admin) return json(res, 401, { error: 'sign in required' });
    const type = (req.headers['content-type'] || '').split(';')[0];
    if (!SAFE_TYPES.test(type)) return json(res, 415, { error: 'unsupported file type' });
    const id = crypto.randomUUID(), dir = path.join(UPLOADS, P.id); fs.mkdirSync(dir, { recursive: true });
    const out = fs.createWriteStream(path.join(dir, id)); let size = 0, bad = false;
    req.on('data', c => { size += c.length; if (size > MAX_FILE && !bad) { bad = true; out.destroy(); req.destroy(); } out.write(c); });
    req.on('end', () => out.end(() => {
      if (bad) { fs.rm(path.join(dir, id), () => {}); return; }
      P.files[id] = { id, name: decodeURIComponent(p[2]).slice(0, 100), type, size, owner: user?.uid || null, at: Date.now() }; save();
      json(res, 201, { id, url: `/api/files/${id}`, ...P.files[id] });
    }));
    req.on('close', () => { if (bad && !res.headersSent) json(res, 413, { error: 'file too large (5MB max)' }); });
    return;
  }
  if (req.method === 'DELETE' && p[2]) {
    const m = P.files[p[2]]; if (!m) return json(res, 404, { error: 'not found' });
    if (!admin && m.owner !== user?.uid) return json(res, 403, { error: 'forbidden' });
    delete P.files[p[2]]; fs.rm(path.join(UPLOADS, P.id, m.id), () => {}); save(); return json(res, 200, { ok: true });
  }
  json(res, 404, { error: 'not found' });
}

// ---------- game hosting: upload your own game files -> https://<server>/g/<name>/ (with `gb` SDK injected) ----------
const GAME_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
const MAX_GAME = 12 * 1024 * 1024;
const findGame = slug => { for (const P of Object.values(db.projects)) if (P.games && P.games[slug]) return [P, P.games[slug]]; return []; };
const playSeen = new Map(), previews = new Map(); // previews: short-lived tokens so the admin can look at a game before approving it
const CATS = ['액션', '퍼즐', '방치형', '퀴즈', '대전', '기타'];
const cats = () => (db.settings.cats && db.settings.cats.length ? db.settings.cats : CATS);
const AVATARS = ['😀', '😎', '🤩', '🥳', '😺', '🐶', '🐼', '🦊', '🐸', '🦄', '🐲', '🤖', '👾', '👻', '🎃', '🌟', '🔥', '🍀', '🍉', '🍕', '⚽', '🎮', '🚀', '🌈'];
// 🪙 virtual coins (no real money): earn by playing nicely, spend in the shop
const SHOP = [['av', '👑', '왕관', 60], ['av', '🦁', '사자', 40], ['av', '🐉', '용', 50], ['av', '🚀', '로켓', 40], ['av', '🌈', '무지개', 40], ['av', '💎', '다이아', 100], ['av', '🧙', '마법사', 50], ['av', '🥷', '닌자', 50],
  ['tt', '⚡', '번개손', 30], ['tt', '🌟', '스타', 50], ['tt', '🧠', '두뇌왕', 50], ['tt', '🎯', '명사수', 40], ['tt', '🏆', '챔피언', 100], ['tt', '🐢', '느긋이', 20], ['nc', '🔴', '빨강', 30], ['nc', '🟠', '주황', 30], ['nc', '🟡', '노랑', 30], ['nc', '🟢', '초록', 30], ['nc', '🔵', '파랑', 30], ['nc', '🟣', '보라', 30], ['bg', '🌅', '노을', 40], ['bg', '🌊', '바다', 40], ['bg', '🌲', '숲', 40], ['bg', '🌌', '우주', 60], ['bg', '🍬', '솜사탕', 40]]
  .map(([k, e, n, p]) => ({ id: k + ':' + (k === 'av' ? e : n), kind: k, e, name: n, price: p }));
const BGS = { 노을: 'linear-gradient(135deg,#ff7043,#ab47bc)', 바다: 'linear-gradient(135deg,#0288d1,#26c6da)', 숲: 'linear-gradient(135deg,#2e7d32,#9ccc65)', 우주: 'linear-gradient(135deg,#0d1b4c,#6a1b9a)', 솜사탕: 'linear-gradient(135deg,#f48fb1,#81d4fa)' };
const NCOL = { 빨강: '#ff5252', 주황: '#ff9800', 노랑: '#ffd600', 초록: '#69f0ae', 파랑: '#40c4ff', 보라: '#e040fb' };
const saleOf = () => [20, 50].includes(+((db.settings.shop || {}).sale)) ? +db.settings.shop.sale : 0;
const shopList = () => { const o = (db.settings.shop || {}); return SHOP.map(x => ({ ...x, price: Math.floor(Math.max(0, Math.min(9999, Math.round(+(o.price || {})[x.id]) || x.price)) * (100 - saleOf()) / 100), off: (o.off || []).includes(x.id) })); };
const titleOf = su => { const t = su && su.eq && su.eq.tt; const it = t && SHOP.find(x => x.id === t); return it && (su.owned || []).includes(t) ? it.e + ' ' + it.name : ''; };
const bgOf = su => { const t = su && su.eq && su.eq.bg; return t && (su.owned || []).includes(t) ? BGS[t.slice(3)] || '' : ''; };
const nameColor = su => { const t = su && su.eq && su.eq.nc; return t && (su.owned || []).includes(t) ? NCOL[t.slice(3)] || '' : ''; };
function coin(uid, n, why, act) { // act=true → counts toward the daily activity cap (30)
  const su = SU(uid); if (!su || !n) return 0; n = Math.round(n);
  if (n > 0) { n *= (db.settings.coinMult === 2 ? 2 : 1); if (act) { const d = dayKey(); if (!su.cd || su.cd.d !== d) su.cd = { d, n: 0 }; const room = Math.max(0, 30 - su.cd.n); n = Math.min(n, room); su.cd.n += n; } }
  if (!n) return 0; su.coins = Math.max(0, (su.coins || 0) + n); (su.cl = su.cl || []).unshift({ at: Date.now(), n, why: String(why).slice(0, 40) }); if (su.cl.length > 30) su.cl.length = 30; return n;
}
function badgeCalc(uid) { const user = { uid };
    const su = SU(user.uid), mine = Object.values(db.projects).flatMap(P => Object.values(P.games || {})).filter(g => g.owner === user.uid);
    const plays = mine.reduce((n, g) => n + (g.plays || 0), 0), likes = mine.reduce((n, g) => n + (g.likes || []).length, 0);
    const cmts = Object.values(db.comments).reduce((n, l) => n + l.filter(c => c.uid === user.uid).length, 0), fr = (db.chat.friends[user.uid] || []).length;
    const reqs = db.requests.filter(r => r.uid === user.uid).length, days = Math.floor((Date.now() - su.created) / 864e5);
    const B = [['🌱', '새싹', '가입했어요', true], ['🎮', '첫 게임', '게임을 1개 올렸어요', mine.length >= 1], ['🏆', '게임왕', '게임을 3개 올렸어요', mine.length >= 3], ['🔥', '인기쟁이', '내 게임이 50번 플레이됐어요', plays >= 50],
      ['❤️', '사랑받는 개발자', '좋아요를 10개 받았어요', likes >= 10], ['💬', '수다쟁이', '댓글을 10개 썼어요', cmts >= 10], ['🤝', '인싸', '친구가 3명이에요', fr >= 3], ['🙋', '아이디어 뱅크', '게임 요청을 보냈어요', reqs >= 1], ['📅', '단골', '가입한 지 7일이 지났어요', days >= 7], ['🔥', '불꽃 출석', '7일 연속으로 놀러 왔어요', (su.best || 0) >= 7], ['✔️', '인증 크리에이터', '관리자가 인증했어요', !!su.verified]];
  return { su, mine, plays, likes, cmts, fr, days, B }; }
function rewardGame(g) { // +30 coins for a newly published game, at most 5 times per person (no upload/delete farming)
  const su = g && g.owner && SU(g.owner); if (!su || g.coined || (su.gr || 0) >= 5) return; g.coined = true; su.gr = (su.gr || 0) + 1; const n = coin(g.owner, 30, '게임 공개 🎉'); if (n) notify(g.owner, `🪙 "${g.name}" 공개 축하! 코인 ${n}개를 받았어요`);
}
function notify(uid, text, link) { if (!uid || !SU(uid)) return; const l = db.notifs[uid] = db.notifs[uid] || []; l.push({ id: crypto.randomBytes(4).toString('hex'), text, link: link || '', at: Date.now() }); if (l.length > 50) l.splice(0, l.length - 50); }
const dayKey = (t = Date.now()) => new Date(t + 9 * 36e5).toISOString().slice(0, 10); // Korean date
function incStat(k, n = 1) { const d = (db.stats[dayKey()] ||= { signups: 0, uploads: 0, plays: 0, msgs: 0 }); d[k] = (d[k] || 0) + n; const ks = Object.keys(db.stats); if (ks.length > 90) for (const o of ks.sort().slice(0, ks.length - 90)) delete db.stats[o]; }
const hasBad = t => { const l = String(t || '').toLowerCase().replace(/\s+/g, ''); return (db.settings.badWords || []).some(w => w && l.includes(w.toLowerCase().replace(/\s+/g, ''))); };
function logEv(type, text) { db.log.push({ at: Date.now(), type, text: String(text).slice(0, 160) }); if (db.log.length > 300) db.log.splice(0, db.log.length - 300); save(); }
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,29}$/;
const gameSize = g => g.size ?? Object.values(g.files).reduce((n, f) => n + (f.size ?? Buffer.byteLength(f.data || '', 'base64')), 0);
async function serveGame(req, res, u, p) { // GET /g/<slug>/<path>
  const [P, g] = findGame(p[1]);
  const pv = u.searchParams.get('pv'), pvOk = pv && previews.get(pv)?.slug === g?.slug && previews.get(pv).exp > Date.now();
  if (!g || g.hidden || (g.pending && !pvOk)) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end(g?.pending ? '관리자가 확인하는 중이에요. 승인되면 열려요!' : '게임을 찾을 수 없어요'); }
  if (p.length === 2 && !u.pathname.endsWith('/')) { res.writeHead(301, { location: u.pathname + '/' }); return res.end(); }
  let rel; try { rel = decodeURIComponent(p.slice(2).join('/')) || 'index.html'; } catch { rel = ''; }
  const f = g.files[rel];
  if (!f) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
  if (rel === 'index.html' && !g.pending) { const pk = ipOf(req) + '|' + g.slug, now = Date.now(); if ((playSeen.get(pk) || 0) < now - 18e5) { playSeen.set(pk, now); g.plays = (g.plays || 0) + 1; if ([10, 50, 100, 500, 1000].includes(g.plays)) notify(g.owner, `🎉 "${g.name}" 게임이 ${g.plays}번 플레이됐어요!`); { const dk = dayKey(), pd = g.pd = g.pd || {}; pd[dk] = (pd[dk] || 0) + 1; for (const k of Object.keys(pd)) if (k < dayKey(Date.now() - 30 * 864e5)) delete pd[k]; } incStat('plays'); save(); } if (playSeen.size > 5000) playSeen.clear(); } // one play per visitor per 30 min
  const headers = { 'content-type': f.type, 'x-content-type-options': 'nosniff', 'access-control-allow-origin': '*', 'cache-control': 'no-cache',
    // Untrusted games run in an opaque origin (can't read the console's saved admin key). Only the admin's own games can be "trusted".
    ...(g.trusted ? {} : { 'content-security-policy': 'sandbox allow-scripts allow-forms allow-pointer-lock allow-modals' }) };
  let data = f.data ? Buffer.from(f.data, 'base64') : await blobGet(g.slug, f.id);
  if (!data) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
  if (f.type.startsWith('text/html')) {
    const origin = `${(req.headers['x-forwarded-proto'] || 'http').split(',')[0]}://${req.headers.host}`;
    const boot = `<script>try{localStorage.getItem('_')}catch(e){var m={};Object.defineProperty(window,'localStorage',{configurable:true,value:{getItem:function(k){return k in m?m[k]:null},setItem:function(k,v){m[k]=String(v)},removeItem:function(k){delete m[k]},clear:function(){m={}},key:function(i){return Object.keys(m)[i]||null},get length(){return Object.keys(m).length}}})}</script>`
      + (g.trusted ? '' : `<script>addEventListener('DOMContentLoaded',function(){try{var a=document.createElement('a');a.href=${JSON.stringify(origin + '/')};a.textContent='🏠';a.title='GameBase 목록으로';a.setAttribute('data-gbhome','1');a.style.cssText='position:fixed;left:8px;bottom:8px;z-index:2147483647;width:34px;height:34px;line-height:34px;text-align:center;border-radius:50%;background:rgba(20,24,48,.55);color:#fff;text-decoration:none;font-size:18px';a.target='_top';document.body.appendChild(a);var r=document.createElement('a');r.href=${JSON.stringify(origin + '/?report=' + g.slug)};r.textContent='🚩';r.title='이 게임 신고하기';r.setAttribute('data-gbrep','1');r.style.cssText=a.style.cssText.replace('left:8px','left:48px');r.target='_top';document.body.appendChild(r)}catch(e){}})</script>`)
      + `<script src="${origin}/gamebase.js"></script><script>window.gb=new GameBase(${JSON.stringify(origin)},${JSON.stringify(P.apiKey)});</script>`;
    let html = data.toString('utf8');
    html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, m => m + boot) : boot + html;
    data = Buffer.from(html);
  }
  headers['content-length'] = data.length; res.writeHead(200, headers); res.end(data);
}
// Validate an upload: returns { files: {rel: {type, buf}} } or { err, code }.
function readUpload(list, max) {
  if (!Array.isArray(list) || !list.length) return { err: 'files required', code: 400 };
  const files = {}; let total = 0;
  for (const f of list) {
    const rel = String(f.path || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const ext = path.extname(rel).toLowerCase();
    if (!rel || rel.split('/').some(s => s === '..' || s === '' || s.startsWith('.')) || !GAME_TYPES[ext]) return { err: '올릴 수 없는 파일: ' + rel, code: 400 };
    const buf = Buffer.from(String(f.data || ''), 'base64'); total += buf.length;
    if (total > max) return { err: `게임 전체 크기는 ${Math.round(max / 1048576)}MB까지예요`, code: 413 };
    files[rel] = { type: GAME_TYPES[ext], buf };
  }
  if (!files['index.html']) { const h = Object.keys(files).filter(k => k.endsWith('.html')); if (h.length === 1) { files['index.html'] = files[h[0]]; delete files[h[0]]; } }
  if (!files['index.html']) return { err: 'index.html(시작 파일)이 필요해요', code: 400 };
  return { files, total };
}
async function storeGame(P, slug, name, up, extra) { // writes blobs, then the metadata
  await blobDel(slug);
  const meta = {};
  for (const [rel, f] of Object.entries(up.files)) { const id = crypto.createHash('sha1').update(rel).digest('hex').slice(0, 16); await blobPut(slug, id, f.buf); meta[rel] = { type: f.type, size: f.buf.length, id }; }
  (P.games = P.games || {})[slug] = { slug, name: String(name || slug).slice(0, 40), created: P.games[slug]?.created || Date.now(), files: meta, size: up.total, reports: [], ...extra };
  save();
}
async function dropGame(slug) {
  const [P] = findGame(slug); if (!P) return false;
  delete P.games[slug]; delete db.comments[slug]; if (P.id === 'g-' + slug) delete db.projects[P.id];
  await blobDel(slug); save(); return true;
}
const days30 = g => Array.from({ length: 30 }, (_, i) => (g.pd || {})[dayKey(Date.now() - (29 - i) * 864e5)] || 0);
const days7 = g => Array.from({ length: 7 }, (_, i) => (g.pd || {})[dayKey(Date.now() - (6 - i) * 864e5)] || 0);
const promoOn = g => (g.promo || 0) > Date.now();
const gameInfo = g => ({ promo: promoOn(g), slug: g.slug, name: g.name, by: g.ownerName || null, created: g.created, size: gameSize(g), plays: g.plays || 0, featured: !!g.featured, desc: g.desc || '', cat: g.cat || '', pending: !!g.pending, av: (g.owner && db.projects.studio.users[g.owner]?.avatar) || '', uid: g.owner && g.owner !== 'admin' ? g.owner : '', wk: Object.entries(g.pd || {}).reduce((n, [k, v]) => k >= dayKey(Date.now() - 7 * 864e5) ? n + v : n, 0), ver: !!(g.owner && db.projects.studio.users[g.owner]?.verified), tt: titleOf(g.owner && db.projects.studio.users[g.owner]), nc: nameColor(g.owner && db.projects.studio.users[g.owner]), likes: (g.likes || []).length, comments: (db.comments[g.slug] || []).length, rn: Object.keys(g.rt || {}).length, rate: Object.keys(g.rt || {}).length ? Math.round(Object.values(g.rt).reduce((a, b) => a + b, 0) / Object.keys(g.rt).length * 10) / 10 : 0 });
async function adminGames(req, res, p, P) { // admin only: list / upload / delete (own, trusted-capable games)
  const slug = p[3];
  if (req.method === 'GET') return json(res, 200, Object.values(P.games || {}).map(g => ({ ...gameInfo(g), files: Object.keys(g.files).length, trusted: !!g.trusted, listed: !!g.listed })));
  if (req.method === 'DELETE' && slug) { if (!P.games?.[slug]) return json(res, 404, { error: 'not found' }); await dropGame(slug); return json(res, 200, { ok: true }); }
  if (req.method === 'POST') {
    const b = await body(req, 18e6); if (!b) return json(res, 400, { error: 'invalid json' }); if (b.__tooBig) return json(res, 413, { error: '게임 전체 크기는 12MB까지예요' });
    const name = String(b.slug || '').toLowerCase();
    if (!SLUG_RE.test(name)) return json(res, 400, { error: '게임 주소는 영어 소문자·숫자·-(2~30자)만 가능해요' });
    const [oP] = findGame(name); if (oP && oP !== P) return json(res, 409, { error: '이미 쓰는 주소예요' });
    const up = readUpload(b.files, MAX_GAME); if (up.err) return json(res, up.code, { error: up.err });
    await storeGame(P, name, b.name, up, { trusted: b.trusted === true, listed: b.listed === true, owner: 'admin', ownerName: '관리자' });
    return json(res, 201, { slug: name, url: `/g/${name}/`, files: Object.keys(up.files).length });
  }
  json(res, 404, { error: 'not found' });
}

// ---------- chat: direct messages. Everyone is friends with the admin ('admin'); users befriend each other by friend code + accept ----------
// Admin identities: the owner (ADMIN_KEY) and staff ("어드민") with their own keys. Staff can do everything except manage staff.
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
function adminOf(key) {
  if (!key) return null;
  if (key === db.adminKey) return { role: 'owner', name: '대표' };
  const s = (db.staff || []).find(x => !x.off && x.hash === sha(key));
  return s ? { role: 'staff', name: s.name, id: s.id, perms: Array.isArray(s.perms) ? s.perms : null } : null;
}
const STAFF_PERMS = ['games', 'people', 'chat', 'coins', 'site']; // 직원 권한 묶음 (대표가 직원마다 골라요)
const permOf = p2 => ({ games: 'games', allgames: 'games', gdata: 'games', bulk: 'games', seed: 'games', boards: 'games', board: 'games', requests: 'games', studio: 'people', ureports: 'people', search: 'people', chat: 'chat', comments: 'chat', coins: 'coins', shop: 'coins' })[p2] || ({ me: 0, stats: 0, log: 0, daily: 0 }[p2] === 0 ? null : 'site');
let _dbk = [0, 0]; const dbKB = () => { if (Date.now() - _dbk[0] > 6e4) { try { _dbk = [Date.now(), Math.round(JSON.stringify(db).length / 1024)]; } catch { } } return _dbk[1]; };
const SU = uid => db.projects.studio.users[uid];
const tkey = (a, b) => [a, b].sort().join('|');
const nameOf = id => id === 'admin' ? '관리자' : (SU(id)?.name || '?');
const myCode = uid => db.chat.codes[uid] || (db.chat.codes[uid] = (() => { let c; do c = crypto.randomBytes(3).toString('hex').toUpperCase(); while (Object.values(db.chat.codes).includes(c)); return c; })());
const areFriends = (a, b) => a === 'admin' || b === 'admin' || (db.chat.friends[a] || []).includes(b);
const isBlocked = (a, b) => (db.chat.blocks[a] || []).includes(b) || (db.chat.blocks[b] || []).includes(a);
function thread(me, other) { // me/other are uids or 'admin'; the admin thread also shows broadcasts (announcements)
  let list = db.chat.msgs[tkey(me, other)] || [];
  if (me === 'admin' || other === 'admin') {
    const joined = SU(me === 'admin' ? other : me)?.created || 0;
    list = [...list, ...db.chat.bc.filter(b => b.at >= joined).map(b => ({ from: 'admin', text: b.text, at: b.at, bc: true }))].sort((a, z) => a.at - z.at);
  }
  return list.map(m => m.file ? { ...m, file: { ...m.file, gone: !db.chat.files[m.file.id] } } : m);
}
const unread = (me, other) => thread(me, other).filter(m => m.from === other && m.at > ((db.chat.read[me] || {})[other] || 0)).length;
const markRead = (me, other) => { (db.chat.read[me] ||= {})[other] = Date.now(); save(); };
function post(from, to, text) {
  incStat('msgs');
  const k = tkey(from, to), l = db.chat.msgs[k] ||= []; l.push({ from, text, at: Date.now() }); if (l.length > 200) l.splice(0, l.length - 200); save();
}
const CHAT_FILE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.txt': 'text/plain', '.json': 'application/json', '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.zip': 'application/zip' };
const IMG_RE = /^image\//;
const lastText = m => m ? (m.file ? '📎 ' + m.file.name : m.text).slice(0, 40) : '';
async function sendChatFile(res, from, to, b, maxMB) { // stores the file, then posts a message that points at it
  const name = String(b.name || '').replace(/[\\/]/g, '_').slice(0, 80), ext = path.extname(name).toLowerCase();
  if (!name || !CHAT_FILE_TYPES[ext]) return json(res, 400, { error: '보낼 수 없는 파일이에요 (사진·소리·글자·게임 파일(.html .zip)만 돼요)' });
  const buf = Buffer.from(String(b.data || ''), 'base64');
  if (!buf.length) return json(res, 400, { error: '빈 파일이에요' });
  if (buf.length > maxMB * 1048576) return json(res, 413, { error: `파일은 ${maxMB}MB까지 보낼 수 있어요` });
  const id = crypto.randomUUID(); await blobPut('_chat', id, buf);
  db.chat.files[id] = { a: from, b: to, name, type: CHAT_FILE_TYPES[ext], size: buf.length, at: Date.now() };
  const k = tkey(from, to), l = db.chat.msgs[k] ||= []; l.push({ from, text: clean(b.text, 200), at: Date.now(), file: { id, name, type: CHAT_FILE_TYPES[ext], size: buf.length } });
  if (l.length > 200) l.splice(0, l.length - 200); save(); return json(res, 201, { ok: true });
}
async function serveChatFile(res, id, me) { // me = uid, or 'admin'
  const m = db.chat.files[id]; if (!m || (me !== 'admin' && m.a !== me && m.b !== me)) return json(res, 404, { error: 'not found' });
  const buf = await blobGet('_chat', id); if (!buf) return json(res, 404, { error: 'not found' });
  const img = IMG_RE.test(m.type), h = { 'content-type': img ? m.type : 'application/octet-stream', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox", 'content-length': buf.length, 'cache-control': 'private, max-age=3600',
    'content-disposition': (img ? 'inline' : 'attachment') + `; filename*=UTF-8''${encodeURIComponent(m.name)}` };
  res.writeHead(200, h); res.end(buf);
}
setInterval(async () => { const old = Date.now() - 14 * 864e5; for (const [id, m] of Object.entries(db.chat?.files || {})) if (m.at < old) { delete db.chat.files[id]; await blobDelOne('_chat', id); } }, 36e5).unref(); // chat files vanish after 14 days
const clean = (t, max) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, max);
async function chat(req, res, p, user, ip) { // /api/studio/chat/...
  if (!user) return json(res, 401, { error: '로그인이 필요해요' });
  const me = user.uid, big = p[3] === 't' && p[5] === 'file', b = req.method === 'GET' ? {} : await body(req, big ? Math.round(db.settings.maxChatFileMB * 1.4 * 1048576) + 1e5 : 4e4); if (!b) return json(res, 400, { error: 'invalid json' }); if (b.__tooBig) return json(res, 413, { error: big ? `파일은 ${db.settings.maxChatFileMB}MB까지 보낼 수 있어요` : 'too large' });
  const other = p[4];
  if (p[3] === 'inbox') {
    const ids = ['admin', ...(db.chat.friends[me] || [])].filter(id => id === 'admin' || SU(id));
    const th = ids.map(id => { const l = thread(me, id), last = l[l.length - 1]; return { id, name: nameOf(id), last: lastText(last), at: last?.at || 0, unread: unread(me, id) }; })
      .sort((a, z) => (a.id === 'admin' ? -1 : z.id === 'admin' ? 1 : z.at - a.at));
    const reqs = db.chat.reqs.filter(r => r.to === me && SU(r.from)).map(r => ({ id: r.from, name: nameOf(r.from) }));
    return json(res, 200, { threads: th, requests: reqs, code: myCode(me), unread: th.reduce((n, t) => n + t.unread, 0) });
  }
  if (p[3] === 'file' && other && req.method === 'GET') return serveChatFile(res, other, me);
  if (p[3] === 't' && other && p[5] === 'file' && req.method === 'POST') { // send a file
    if (other !== 'admin' && !SU(other)) return json(res, 404, { error: 'not found' });
    if (!areFriends(me, other) || isBlocked(me, other)) return json(res, 403, { error: '보낼 수 없어요' });
    if (limited('cfile:' + me, 10, 3600000)) return json(res, 429, { error: '파일은 1시간에 10개까지 보낼 수 있어요' });
    if (SU(me).muted) return json(res, 403, { error: '지금은 채팅을 쓸 수 없어요' });
    return sendChatFile(res, me, other, b, db.settings.maxChatFileMB);
  }
  if (p[3] === 't' && other) {
    if (other !== 'admin' && !SU(other)) return json(res, 404, { error: 'not found' });
    if (req.method === 'GET') { markRead(me, other); return json(res, 200, { with: { id: other, name: nameOf(other) }, canSend: !isBlocked(me, other) && areFriends(me, other), messages: thread(me, other).slice(-100) }); }
    if (req.method === 'POST') {
      if (!areFriends(me, other) || isBlocked(me, other)) return json(res, 403, { error: '보낼 수 없어요' });
      const text = clean(b.text, 300); if (!text) return json(res, 400, { error: '내용을 써 주세요' });
      if (SU(me).muted && other !== 'admin') return json(res, 403, { error: '지금은 다른 친구에게 채팅을 쓸 수 없어요. 관리자에게는 보낼 수 있어요' });
      if (hasBad(text)) return json(res, 400, { error: '쓸 수 없는 말이 들어 있어요. 바꿔서 다시 보내 주세요' });
      if (limited('msg:' + me, db.settings.msgPerMin)) return json(res, 429, { error: '너무 빨라요. 잠시 후에 다시 보내 주세요' });
      post(me, other, text); return json(res, 201, { ok: true });
    }
  }
  if (p[3] === 'friends' && !other && req.method === 'POST') { // add by friend code
    if (limited('fr:' + me, 10, 3600000)) return json(res, 429, { error: '잠시 후에 다시 해 주세요' });
    const code = String(b.code || '').trim().toUpperCase(), target = Object.keys(db.chat.codes).find(u => db.chat.codes[u] === code);
    if (!target || !SU(target) || target === me || isBlocked(me, target)) return json(res, 404, { error: '그 코드를 찾을 수 없어요' });
    if (areFriends(me, target)) return json(res, 200, { ok: true, name: nameOf(target), already: true });
    const back = db.chat.reqs.findIndex(r => r.from === target && r.to === me);
    if (back >= 0) { db.chat.reqs.splice(back, 1); (db.chat.friends[me] ||= []).push(target); (db.chat.friends[target] ||= []).push(me); save(); return json(res, 200, { ok: true, name: nameOf(target), accepted: true }); }
    if (!db.chat.reqs.some(r => r.from === me && r.to === target)) { db.chat.reqs.push({ from: me, to: target, at: Date.now() }); save(); }
    return json(res, 200, { ok: true, name: nameOf(target), sent: true });
  }
  if (p[3] === 'friends' && other && p[5] && req.method === 'POST') { // accept / decline
    const i = db.chat.reqs.findIndex(r => r.from === other && r.to === me); if (i < 0) return json(res, 404, { error: 'not found' });
    db.chat.reqs.splice(i, 1);
    if (p[5] === 'accept') { (db.chat.friends[me] ||= []).push(other); (db.chat.friends[other] ||= []).push(me); }
    save(); return json(res, 200, { ok: true });
  }
  if (p[3] === 'friends' && other && req.method === 'DELETE') {
    for (const [a, z] of [[me, other], [other, me]]) db.chat.friends[a] = (db.chat.friends[a] || []).filter(x => x !== z);
    save(); return json(res, 200, { ok: true });
  }
  if (p[3] === 'report' && other && req.method === 'POST') { // report a person: keeps a snapshot of the last messages for the admin
    if (other === 'admin' || !SU(other) || other === me) return json(res, 400, { error: '신고할 수 없어요' });
    if (limited('ur:' + me, 5, 3600000)) return json(res, 429, { error: '잠시 후에 다시 해 주세요' });
    const reason = ['rude', 'privacy', 'scary', 'etc'].includes(b.reason) ? b.reason : 'etc';
    if (db.ureports.length >= 200) db.ureports.shift();
    db.ureports.push({ id: crypto.randomBytes(5).toString('hex'), by: me, byName: SU(me).name, who: other, whoName: SU(other).name, reason, at: Date.now(), done: false,
      snap: thread(me, other).slice(-6).map(m => ({ from: m.from === me ? SU(me).name : SU(other).name, text: m.file ? '[파일] ' + (m.file.name || '') : String(m.text || '').slice(0, 200), at: m.at })) });
    logEv('report', `${SU(me).name} → ${SU(other).name} 사람 신고 (${reason})`); save(); return json(res, 201, { ok: true });
  }
  if (p[3] === 'block' && other && req.method === 'POST') {
    if (other === 'admin') return json(res, 400, { error: '관리자는 차단할 수 없어요' });
    const bl = db.chat.blocks[me] ||= []; if (!bl.includes(other)) bl.push(other);
    for (const [a, z] of [[me, other], [other, me]]) db.chat.friends[a] = (db.chat.friends[a] || []).filter(x => x !== z);
    save(); return json(res, 200, { ok: true });
  }
  json(res, 404, { error: 'not found' });
}
async function adminChat(req, res, p, by) { // /api/admin/chat/... (admin key)
  const big = p[3] === 't' && p[5] === 'file', b = req.method === 'GET' ? {} : await body(req, big ? Math.round(db.settings.maxChatFileMB * 1.4 * 1048576) + 1e5 : 4e4);
  if (!b) return json(res, 400, { error: 'invalid json' }); if (b.__tooBig) return json(res, 413, { error: big ? `파일은 ${db.settings.maxChatFileMB}MB까지 보낼 수 있어요` : 'too large' });
  if (p[3] === 'file' && p[4] && req.method === 'GET') return serveChatFile(res, p[4], 'admin');
  if (p[3] === 't' && p[4] && p[5] === 'file' && req.method === 'POST' && SU(p[4])) return sendChatFile(res, 'admin', p[4], b, db.settings.maxChatFileMB);
  if (p[3] === 'threads' && req.method === 'GET') {
    const users = Object.values(db.projects.studio.users), withMsgs = users.map(u => { const l = thread('admin', u.id).filter(m => !m.bc), last = l[l.length - 1]; return { id: u.id, name: u.name, last: last ? (last.from === 'admin' ? '나: ' : '') + lastText(last) : '', at: last?.at || 0, unread: unread('admin', u.id) }; });
    return json(res, 200, { users: users.length, threads: withMsgs.sort((a, z) => (z.at - a.at) || a.name.localeCompare(z.name)), unread: withMsgs.reduce((n, t) => n + t.unread, 0) });
  }
  if (p[3] === 't' && p[4] && SU(p[4])) {
    if (req.method === 'GET') { markRead('admin', p[4]); return json(res, 200, { with: { id: p[4], name: nameOf(p[4]) }, messages: thread('admin', p[4]).filter(m => !m.bc).slice(-100) }); }
    if (req.method === 'POST') { const text = clean(b.text, 1000); if (!text) return json(res, 400, { error: '내용을 써 주세요' }); post('admin', p[4], text); if (by) { const l = db.chat.msgs[tkey('admin', p[4])]; l[l.length - 1].by = by; } return json(res, 201, { ok: true }); }
  }
  if (p[3] === 'broadcasts' && req.method === 'GET') return json(res, 200, [...db.chat.bc].reverse());
  if (p[3] === 'broadcast' && p[4] && req.method === 'DELETE') { db.chat.bc = db.chat.bc.filter(x => x.id !== p[4]); save(); return json(res, 200, { ok: true }); }
  if (p[3] === 'broadcast' && req.method === 'POST') { // announcement / ad to everyone (shown in each person's "관리자" chat)
    const text = clean(b.text, 500); if (!text) return json(res, 400, { error: '내용을 써 주세요' });
    db.chat.bc.push({ id: crypto.randomUUID(), text, at: Date.now() }); if (db.chat.bc.length > 50) db.chat.bc.shift(); save(); return json(res, 201, { ok: true });
  }
  if (p[3] === 'announce' && req.method === 'POST') { // targeted announcement: DM to a group instead of everyone
    const text = clean(b.text, 500); if (!text) return json(res, 400, { error: '내용을 써 주세요' });
    const now = Date.now(), games = Object.values(db.projects).flatMap(P => Object.values(P.games || {}));
    const owners = new Set(games.filter(g => g.owner).map(g => g.owner));
    const pick = { creators: u => owners.has(u.id), nogames: u => !owners.has(u.id), verified: u => u.verified, active7: u => now - (u.last || 0) < 7 * 864e5, idle14: u => now - (u.last || u.created) > 14 * 864e5 }[b.target];
    if (!pick) return json(res, 400, { error: '받는 사람을 골라 주세요' });
    const to = Object.values(db.projects.studio.users).filter(u => !u.banned && pick(u)); for (const u of to) post('admin', u.id, text);
    logEv('admin', `그룹 공지(${b.target}) ${to.length}명`); return json(res, 201, { sent: to.length });
  }
  json(res, 404, { error: 'not found' });
}
async function removeUser(id) { // account + its games + chats + friend links
  logEv('admin', `${db.projects.studio.users[id].name} 계정 삭제`);
  for (const g of Object.values(db.projects).flatMap(P => Object.values(P.games || {})).filter(g => g.owner === id)) await dropGame(g.slug);
  for (const g of Object.values(db.projects).flatMap(P => Object.values(P.games || {}))) if (g.likes) g.likes = g.likes.filter(x => x !== id);
  for (const k of Object.keys(db.comments)) db.comments[k] = db.comments[k].filter(c => c.uid !== id);
  delete db.notifs[id]; delete db.projects.studio.users[id]; delete db.chat.codes[id]; delete db.chat.friends[id]; delete db.chat.blocks[id]; delete db.chat.read[id];
  for (const k of Object.keys(db.chat.friends)) db.chat.friends[k] = db.chat.friends[k].filter(x => x !== id);
  for (const k of Object.keys(db.chat.blocks)) db.chat.blocks[k] = db.chat.blocks[k].filter(x => x !== id);
  db.chat.reqs = db.chat.reqs.filter(r => r.from !== id && r.to !== id);
  for (const k of Object.keys(db.chat.msgs)) if (k.split('|').includes(id)) delete db.chat.msgs[k];
  save();
}
// ---------- studio: anyone can sign up and publish games (always sandboxed, own project per game) ----------
async function studio(req, res, p, admin, ip) {
  const SP = db.projects.studio; let user = verify((req.headers.authorization || '').replace('Bearer ', ''), SP);
  if (user && !SU(user.uid)) user = null; // deleted account
  if (user) { const su = SU(user.uid); if (Date.now() - (su.last || 0) > 3e5) { su.last = Date.now(); save(); } }
  if (user && SU(user.uid).banned && (req.method !== 'GET' || p[2] === 'chat' || p[2] === 'mine')) return json(res, 403, { error: '정지된 계정이에요' });
  if (p[2] === 'events' && req.method === 'GET') { const n = Date.now(); return json(res, 200, db.events.filter(e => e.start <= n && n <= e.end).map(({ id, title, text, slug, end }) => ({ id, title, text, slug, end }))); }
  if (p[2] === 'site' && req.method === 'GET') return json(res, 200, { popupV: db.settings.popupV || 0, bannerColor: db.settings.bannerColor || '', siteName: db.settings.siteName || '', tagline: db.settings.tagline || '', newsId: Math.max(0, ...db.news.filter(n => n.at <= Date.now()).map(n => n.id)), cats: cats(), pick: db.settings.pick || '', popup: db.settings.popup || '', invite: !!db.settings.inviteCode, banner: db.settings.banner, signupOpen: db.settings.signupOpen, uploadOpen: db.settings.uploadOpen, maintenance: db.settings.maintenance });
  if (p[2] === 'chat') return chat(req, res, p, user, ip);
  const live = () => Object.values(db.projects).flatMap(P => Object.values(P.games || {})).filter(g => g.listed && !g.hidden);
  const pubGame = s => { const [, g] = findGame(s); return g && g.listed && !g.hidden ? g : null; };
  if (p[2] === 'games' && p[3] && p[4] === 'comments') {
    const g = pubGame(p[3]); if (!g) return json(res, 404, { error: 'not found' });
    const list = db.comments[g.slug] = db.comments[g.slug] || [];
    if (req.method === 'GET') return json(res, 200, { open: db.settings.commentsOpen, list: list.filter(c => !c.hid).filter((c, i, a) => c.id === g.pinC || i >= a.length - 60).reverse().map(c => ({ id: c.id, nc: nameColor(SU(c.uid)), tt: titleOf(SU(c.uid)), av: SU(c.uid)?.avatar || '', name: c.name, text: c.text, at: c.at, lk: (c.lk || []).length, liked: !!user && (c.lk || []).includes(user.uid), pin: g.pinC === c.id, own: !!user && g.owner === user.uid, mine: !!user && c.uid === user.uid, can: !!user && (c.uid === user.uid || g.owner === user.uid) })).sort((a, z) => (z.pin ? 1 : 0) - (a.pin ? 1 : 0)) });
    if (!user) return json(res, 401, { error: '로그인이 필요해요' });
    if (req.method === 'POST' && !p[5]) {
      if (!db.settings.commentsOpen) return json(res, 403, { error: '지금은 댓글을 쉬고 있어요' });
      if (SU(user.uid).muted) return json(res, 403, { error: '지금은 댓글을 쓸 수 없어요' });
      if (limited('cm:' + user.uid, 5, 60000)) return json(res, 429, { error: '너무 빨라요. 조금만 쉬었다가 써 주세요' });
      const b = await body(req, 5e3), t = clean(b && b.text, 100); if (!t) return json(res, 400, { error: '내용을 써 주세요' });
      if (hasBad(t)) return json(res, 400, { error: '쓸 수 없는 말이 들어 있어요' });
      coin(user.uid, 1, '댓글 쓰기', true); list.push({ id: crypto.randomBytes(5).toString('hex'), uid: user.uid, name: SU(user.uid).name, text: t, at: Date.now() }); if (list.length > 200) list.splice(0, list.length - 200);
      if (g.owner !== user.uid) notify(g.owner, `💬 ${SU(user.uid).name}: "${t.slice(0, 40)}" (${g.name})`);
      incStat('msgs'); save(); return json(res, 201, { ok: true });
    }
    if (req.method === 'POST' && p[5] && p[6] === 'like') { // 👍 helpful comment
      const c = list.find(x => x.id === p[5] && !x.hid); if (!c) return json(res, 404, { error: 'not found' }); if (c.uid === user.uid) return json(res, 400, { error: '내 댓글에는 못 눌러요' });
      c.lk = c.lk || []; const i = c.lk.indexOf(user.uid); if (i >= 0) c.lk.splice(i, 1); else { c.lk.push(user.uid); if (c.lk.length === 1) notify(c.uid, `👍 "${c.text.slice(0, 20)}" 댓글을 좋아해요 (${g.name})`); } save(); return json(res, 200, { lk: c.lk.length, liked: i < 0 });
    }
    if (req.method === 'POST' && p[5] && p[6] === 'pin') { // 📌 the game's owner pins one comment on top
      if (g.owner !== user.uid) return json(res, 403, { error: '게임 주인만 고정할 수 있어요' }); const c = list.find(x => x.id === p[5] && !x.hid); if (!c) return json(res, 404, { error: 'not found' });
      g.pinC = g.pinC === c.id ? '' : c.id; save(); return json(res, 200, { pin: !!g.pinC });
    }
    if (req.method === 'POST' && p[5] && p[6] === 'report') {
      const c = list.find(x => x.id === p[5]); if (!c) return json(res, 404, { error: 'not found' });
      if (!(c.flags = c.flags || []).includes(user.uid)) c.flags.push(user.uid);
      if (c.flags.length >= 3 && !c.hid) { c.hid = true; logEv('hide', `댓글 자동 숨김 (신고 3번): ${c.text.slice(0, 20)}`); }
      save(); return json(res, 200, { ok: true });
    }
    if (req.method === 'DELETE' && p[5]) { const i = list.findIndex(c => c.id === p[5]); if (i < 0) return json(res, 404, { error: 'not found' }); if (list[i].uid !== user.uid && g.owner !== user.uid) return json(res, 403, { error: 'forbidden' }); list.splice(i, 1); save(); return json(res, 200, { ok: true }); }
  }
  if (p[2] === 'games' && p[3] && p[4] === 'rate' && req.method === 'POST') { // ★ 1-5, one per person (changeable)
    if (!user) return json(res, 401, { error: '로그인이 필요해요' });
    const g = pubGame(p[3]); if (!g) return json(res, 404, { error: 'not found' });
    const b = await body(req, 200), n = Math.round(Number(b && b.n)); if (!(n >= 1 && n <= 5)) return json(res, 400, { error: '별은 1~5개예요' });
    if (g.owner === user.uid) return json(res, 400, { error: '내 게임에는 별점을 줄 수 없어요' });
    const first = !(g.rt || {})[user.uid]; (g.rt = g.rt || {})[user.uid] = n; if (first) coin(user.uid, 2, '별점 남기기', true); save(); const i = gameInfo(g); return json(res, 200, { rate: i.rate, rn: i.rn });
  }
  if (p[2] === 'games' && p[3] && p[4] === 'like' && req.method === 'POST') {
    if (!user) return json(res, 401, { error: '로그인이 필요해요' });
    const g = pubGame(p[3]); if (!g) return json(res, 404, { error: 'not found' });
    g.likes = g.likes || []; const i = g.likes.indexOf(user.uid); if (i >= 0) g.likes.splice(i, 1); else { g.likes.push(user.uid); if (g.owner !== user.uid) notify(g.owner, `❤️ ${SU(user.uid).name}님이 "${g.name}"을(를) 좋아해요!`); }
    save(); return json(res, 200, { liked: i < 0, likes: g.likes.length });
  }
  if (p[2] === 'liked' && req.method === 'GET') return json(res, 200, user ? live().filter(g => (g.likes || []).includes(user.uid)).map(g => g.slug) : []);
  if (p[2] === 'notifs') {
    if (!user) return json(res, 401, { error: '로그인이 필요해요' });
    const su = SU(user.uid), l = db.notifs[user.uid] || [];
    if (req.method === 'DELETE') { db.notifs[user.uid] = []; su.nread = Date.now(); save(); return json(res, 200, { ok: true }); }
    if (req.method === 'POST') { su.nread = Date.now(); save(); return json(res, 200, { ok: true }); }
    return json(res, 200, { unread: l.filter(n => n.at > (su.nread || 0)).length, list: [...l].reverse().slice(0, 30).map(n => ({ ...n, fresh: n.at > (su.nread || 0) })) });
  }
  if (p[2] === 'coins' && !p[3] && req.method === 'GET') {
    if (!user) return json(res, 401, { error: '로그인이 필요해요' });
    const su = SU(user.uid); if (!su.refCode) { su.refCode = crypto.randomBytes(4).toString('hex'); save(); } return json(res, 200, { ref: su.refCode, refN: su.refN || 0, coins: su.coins || 0, owned: su.owned || [], equip: su.eq || {}, log: (su.cl || []).slice(0, 15), mult: db.settings.coinMult === 2 ? 2 : 1, today: su.cd && su.cd.d === dayKey() ? su.cd.n : 0, checked: su.sday === dayKey(), streak: su.sday === dayKey() || su.sday === dayKey(Date.now() - 864e5) ? su.streak || 0 : 0, sale: saleOf(), claim: (() => { const { B } = badgeCalc(user.uid); return B.filter(b => b[3] && !(su.bc || []).includes(b[1])).length; })(), qdone: su.qday === dayKey(), spun: su.spd === dayKey(), items: shopList().filter(x => !x.off || (su.owned || []).includes(x.id)) });
  }
  if (p[2] === 'coins' && p[3] === 'spin' && req.method === 'POST') { // 🎰 lucky draw once a day
    if (!user) return json(res, 401, { error: '로그인이 필요해요' }); const su = SU(user.uid);
    if (su.spd === dayKey()) return json(res, 200, { got: 0, again: true, coins: su.coins || 0 }); su.spd = dayKey();
    const r = Math.random(), n = r < 0.5 ? 3 : r < 0.8 ? 5 : r < 0.95 ? 10 : 25; const g = coin(user.uid, n, '행운 뽑기 🎰'); save(); return json(res, 200, { got: g, coins: su.coins || 0 });
  }
  if (p[2] === 'coins' && p[3] === 'gift' && req.method === 'POST') { // 🎁 give coins to a friend: 1-20 each, 30 a day
    if (!user) return json(res, 401, { error: '로그인이 필요해요' }); const su = SU(user.uid), b = await body(req, 2e3) || {}, to = db.projects.studio.users[String(b.to || '')], n = Math.floor(Number(b.n));
    if (!to || to.id === user.uid || to.banned) return json(res, 400, { error: '받을 수 없는 사람이에요' }); if (!(n >= 1 && n <= 20)) return json(res, 400, { error: '1~20개만 보낼 수 있어요' });
    const d = dayKey(); if (!su.gd || su.gd.d !== d) su.gd = { d, n: 0 }; if (su.gd.n + n > 30) return json(res, 400, { error: '하루에 30개까지만 보낼 수 있어요' }); if ((su.coins || 0) < n) return json(res, 400, { error: '코인이 모자라요' });
    su.gd.n += n; coin(user.uid, -n, to.name + '에게 선물 🎁'); SU(to.id).coins = (SU(to.id).coins || 0) + n; (SU(to.id).cl = SU(to.id).cl || []).unshift({ at: Date.now(), n, why: su.name + '님의 선물 🎁' }); if (SU(to.id).cl.length > 30) SU(to.id).cl.length = 30;
    notify(to.id, `🎁 ${su.name}님이 코인 ${n}개를 선물했어요!`); save(); return json(res, 200, { ok: true, coins: su.coins || 0, left: 30 - su.gd.n });
  }
  if (p[2] === 'coins' && p[3] === 'quest' && req.method === 'POST') { // once a day (trust-based, small)
    if (!user) return json(res, 401, { error: '로그인이 필요해요' }); const su = SU(user.uid);
    if (su.qday === dayKey()) return json(res, 200, { got: 0, coins: su.coins || 0 }); su.qday = dayKey(); const g = coin(user.uid, 5, '오늘의 퀘스트'); save(); return json(res, 200, { got: g, coins: su.coins || 0 });
  }
  if (p[2] === 'coins' && p[3] === 'badges' && req.method === 'POST') { // +15 for each newly earned badge
    if (!user) return json(res, 401, { error: '로그인이 필요해요' }); const su = SU(user.uid), { B } = badgeCalc(user.uid); su.bc = su.bc || []; let got = 0, n = 0;
    for (const b of B) if (b[3] && !su.bc.includes(b[1])) { su.bc.push(b[1]); got += coin(user.uid, 15, b[0] + ' ' + b[1] + ' 배지'); n++; } save(); return json(res, 200, { badges: n, got, coins: su.coins || 0 });
  }
  if (p[2] === 'coins' && p[3] === 'top' && req.method === 'GET') return json(res, 200, Object.values(db.projects.studio.users).filter(u => u.coins > 0 && !u.banned).sort((a, z) => z.coins - a.coins).slice(0, 10).map(u => ({ name: u.name, av: u.avatar || '', tt: titleOf(u), nc: nameColor(u), coins: u.coins })));
  if (p[2] === 'shop' && p[3] === 'buy' && req.method === 'POST') {
    if (!user) return json(res, 401, { error: '로그인이 필요해요' });
    const b = await body(req, 300), it = shopList().find(x => x.id === (b && b.id)), su = SU(user.uid); if (!it || it.off) return json(res, 404, { error: '지금은 살 수 없어요' });
    if ((su.owned || []).includes(it.id)) return json(res, 400, { error: '이미 가지고 있어요' }); if ((su.coins || 0) < it.price) return json(res, 400, { error: '코인이 모자라요 🪙' });
    su.coins -= it.price; (su.owned = su.owned || []).push(it.id); (su.cl = su.cl || []).unshift({ at: Date.now(), n: -it.price, why: it.e + ' ' + it.name + ' 샀어요' }); if (su.cl.length > 30) su.cl.length = 30; save(); return json(res, 200, { coins: su.coins, owned: su.owned });
  }
  if (p[2] === 'shop' && p[3] === 'promote' && req.method === 'POST') { // 📣 24h promotion of my own game (40 coins, one at a time)
    if (!user) return json(res, 401, { error: '로그인이 필요해요' }); const b = await body(req, 300), [, g] = findGame(b && b.slug), su = SU(user.uid);
    if (!g || g.owner !== user.uid || !g.listed || g.hidden || g.pending) return json(res, 400, { error: '공개된 내 게임만 홍보할 수 있어요' });
    if (Object.values(db.projects).some(P => Object.values(P.games || {}).some(x => x.owner === user.uid && promoOn(x)))) return json(res, 400, { error: '이미 홍보 중인 게임이 있어요 (24시간)' });
    if ((su.coins || 0) < 40) return json(res, 400, { error: '코인이 모자라요 (40개 필요) 🪙' });
    su.coins -= 40; (su.cl = su.cl || []).unshift({ at: Date.now(), n: -40, why: '📣 ' + g.name + ' 홍보' }); if (su.cl.length > 30) su.cl.length = 30; g.promo = Date.now() + 864e5; logEv('admin', `게임 홍보: ${g.name}`); save(); return json(res, 200, { until: g.promo, coins: su.coins });
  }
  if (p[2] === 'shop' && p[3] === 'equip' && req.method === 'POST') { // titles only (avatars use /avatar)
    if (!user) return json(res, 401, { error: '로그인이 필요해요' }); const b = await body(req, 300), su = SU(user.uid), id = b && b.id;
    const kind = ['nc', 'bg'].includes(b && b.kind) ? b.kind : 'tt';
    if (id) { if (!new RegExp('^' + kind + ':').test(id) || !(su.owned || []).includes(id)) return json(res, 400, { error: '가지고 있는 것만 쓸 수 있어요' }); } (su.eq = su.eq || {})[kind] = id || ''; save(); return json(res, 200, { title: titleOf(su), color: nameColor(su), bg: bgOf(su) });
  }
  if (p[2] === 'checkin' && req.method === 'POST') { // daily attendance streak
    if (!user) return json(res, 401, { error: '로그인이 필요해요' });
    const su = SU(user.uid), today = dayKey(), yest = dayKey(Date.now() - 864e5);
    if (su.sday !== today) { su.streak = su.sday === yest ? (su.streak || 0) + 1 : 1; su.sday = today; su.best = Math.max(su.best || 0, su.streak); const got = coin(user.uid, 10 + Math.min(su.streak, 10) * 2, su.streak + '일 연속 출석'); save(); return json(res, 200, { streak: su.streak, fresh: true, coins: got }); }
    return json(res, 200, { streak: su.streak || 1, fresh: false });
  }
  if (p[2] === 'news' && req.method === 'GET') return json(res, 200, db.news.filter(n => n.at <= Date.now()).slice(0, 30).map(n => ({ id: n.id, at: n.at, title: n.title, text: n.text, pin: !!n.pin })));
  if (p[2] === 'bio' && req.method === 'POST') {
    if (!user) return json(res, 401, { error: '로그인이 필요해요' });
    const b = await body(req, 1e3); if (!b) return json(res, 400, { error: 'invalid json' });
    const t = clean(b.text, 60); if (t && /https?:|www\.|\d{3}[- ]?\d{3,4}[- ]?\d{4}|@\w+\.\w+/i.test(t)) return json(res, 400, { error: '주소·전화번호·이메일은 쓰면 안 돼요 🔒' });
    SU(user.uid).bio = t; save(); return json(res, 200, { bio: t });
  }
  if (p[2] === 'avatar' && req.method === 'POST') {
    if (!user) return json(res, 401, { error: '로그인이 필요해요' });
    const b = await body(req, 500); if (!b || (b.e && !AVATARS.includes(b.e) && !(SU(user.uid).owned || []).includes('av:' + b.e))) return json(res, 400, { error: '고를 수 없는 그림이에요' });
    SU(user.uid).avatar = b.e || ''; save(); return json(res, 200, { avatar: b.e || '', list: AVATARS });
  }
  if (p[2] === 'avatars' && req.method === 'GET') return json(res, 200, AVATARS);
  if (p[2] === 'favs') { // private bookmarks
    if (!user) return json(res, 401, { error: '로그인이 필요해요' });
    const su = SU(user.uid); su.favs = (su.favs || []).filter(s => findGame(s)[1]);
    if (req.method === 'GET') return json(res, 200, su.favs);
    if (req.method === 'POST' && p[3]) { const i = su.favs.indexOf(p[3]); if (i >= 0) su.favs.splice(i, 1); else if (pubGame(p[3])) { if (su.favs.length >= 100) return json(res, 400, { error: '보관함은 100개까지예요' }); su.favs.push(p[3]); } save(); return json(res, 200, { fav: su.favs.includes(p[3]) }); }
  }
  if (p[2] === 'user' && p[3] && req.method === 'GET') { // public creator page
    const tu = SU(p[3]); if (!tu || tu.banned) return json(res, 404, { error: 'not found' });
    const gs = live().filter(g => g.owner === p[3]);
    return json(res, 200, { id: tu.id, name: tu.name, tt: titleOf(tu), nc: nameColor(tu), bg: bgOf(tu), bio: tu.bio || '', avatar: tu.avatar || '', verified: !!tu.verified, days: Math.floor((Date.now() - tu.created) / 864e5), streak: tu.best || 0,
      games: gs.map(gameInfo), plays: gs.reduce((n, g) => n + (g.plays || 0), 0), likes: gs.reduce((n, g) => n + (g.likes || []).length, 0) });
  }
  if (p[2] === 'profile' && req.method === 'GET') {
    if (!user) return json(res, 401, { error: '로그인이 필요해요' });
    const { su, mine, plays, likes, cmts, fr, days, B } = badgeCalc(user.uid);
    return json(res, 200, { name: su.name, coins: su.coins || 0, tt: titleOf(su), claim: B.filter(b => b[3] && !(su.bc || []).includes(b[1])).length, bio: su.bio || '', avatar: su.avatar || '', streak: su.streak || 0, bestStreak: su.best || 0, id: su.id, days, games: mine.length, plays, likes, comments: cmts, friends: fr, verified: !!su.verified, badges: B.map(([ic, n, d, ok]) => ({ ic, n, d, ok })) });
  }
  if (p[2] === 'requests') { // "please make me this game" requests
    if (!user) return json(res, 401, { error: '로그인이 필요해요' });
    if (req.method === 'GET') return json(res, 200, db.requests.filter(r => r.uid === user.uid).map(r => ({ id: r.id, text: r.text, at: r.at, done: !!r.done })).reverse());
    if (req.method === 'POST') {
      if (SU(user.uid).muted) return json(res, 403, { error: '지금은 요청을 보낼 수 없어요' });
      if (limited('rq:' + user.uid, 3, 3600000)) return json(res, 429, { error: '요청은 한 시간에 3개까지 보낼 수 있어요' });
      const b = await body(req, 3e3), t = clean(b && b.text, 200); if (t.length < 4) return json(res, 400, { error: '어떤 게임인지 조금 더 자세히 써 주세요 (4글자 이상)' });
      if (hasBad(t)) return json(res, 400, { error: '쓸 수 없는 말이 들어 있어요' });
      if (db.requests.length >= 300) db.requests.shift();
      db.requests.push({ id: crypto.randomBytes(5).toString('hex'), uid: user.uid, name: SU(user.uid).name, text: t, at: Date.now(), done: false });
      post(user.uid, 'admin', '🎮 게임 요청: ' + t); logEv('upload', `${SU(user.uid).name} 게임 요청`); return json(res, 201, { ok: true });
    }
  }
  if (p[2] === 'password' && req.method === 'POST') {
    if (!user) return json(res, 401, { error: '로그인이 필요해요' });
    if (limited('pw:' + user.uid, 5, 600000)) return json(res, 429, { error: '잠시 후에 다시 해 주세요' });
    const b = await body(req, 2e3), su = SU(user.uid); if (!b || (await hash(String(b.old || ''), su.salt)) !== su.pw) return json(res, 403, { error: '지금 비밀번호가 틀렸어요' });
    if (String(b.new || '').length < 6) return json(res, 400, { error: '새 비밀번호는 6글자 이상이에요' });
    su.salt = crypto.randomBytes(16).toString('hex'); su.pw = await hash(String(b.new), su.salt); save(); return json(res, 200, { ok: true });
  }
  if (p[2] === 'account' && req.method === 'DELETE') {
    if (!user) return json(res, 401, { error: '로그인이 필요해요' });
    if (limited('pw:' + user.uid, 5, 600000)) return json(res, 429, { error: '잠시 후에 다시 해 주세요' });
    const b = await body(req, 2e3), su = SU(user.uid); if (!b || (await hash(String(b.password || ''), su.salt)) !== su.pw) return json(res, 403, { error: '비밀번호가 틀렸어요' });
    await removeUser(user.uid); return json(res, 200, { ok: true });
  }
  if (p[2] === 'games' && p[3] && p[4] === 'info' && req.method === 'POST') {
    const [, g] = findGame(p[3]); if (!g) return json(res, 404, { error: 'not found' });
    if (!user || g.owner !== user.uid) return json(res, 403, { error: 'forbidden' });
    const b = await body(req, 5e3); if (!b) return json(res, 400, { error: 'invalid json' });
    if (hasBad(b.desc) || hasBad(b.name)) return json(res, 400, { error: '쓸 수 없는 말이 들어 있어요' });
    if ('name' in b) { const n = clean(b.name, 40); if (n) g.name = n; } if ('desc' in b) g.desc = clean(b.desc, 120); if ('cat' in b) g.cat = cats().includes(b.cat) ? b.cat : '';
    save(); return json(res, 200, gameInfo(g));
  }
  if (p[2] === 'name' && req.method === 'POST') {
    if (!user) return json(res, 401, { error: '로그인이 필요해요' });
    const b = await body(req, 2e3), n = clean(b && b.name, 12); if (n.length < 1) return json(res, 400, { error: '별명을 써 주세요' });
    if (hasBad(n)) return json(res, 400, { error: '쓸 수 없는 말이 들어 있어요' });
    if (limited('nm:' + user.uid, 3, 3600000)) return json(res, 429, { error: '별명은 한 시간에 3번까지 바꿀 수 있어요' });
    SU(user.uid).name = n; for (const g of Object.values(db.projects).flatMap(P => Object.values(P.games || {}))) if (g.owner === user.uid) g.ownerName = n;
    save(); return json(res, 200, { name: n });
  }
  if (p[2] === 'games' && !p[3] && req.method === 'GET') { const mine = user ? Object.values(db.projects).flatMap(P => Object.values(P.games || {})).filter(g => g.owner === user.uid && g.pending && !g.hidden).map(gameInfo) : []; return json(res, 200, [...live().sort((a, z) => ((z.featured || promoOn(z)) ? 1 : 0) - ((a.featured || promoOn(a)) ? 1 : 0) || z.created - a.created).map(gameInfo), ...mine]); }
  if (p[2] === 'mine' && req.method === 'GET') {
    if (!user) return json(res, 401, { error: '로그인이 필요해요' });
    return json(res, 200, Object.values(db.projects).flatMap(P => Object.values(P.games || {})).filter(g => g.owner === user.uid).map(g => ({ ...gameInfo(g), days: days7(g), hidden: !!g.hidden })));
  }
  if (p[2] === 'games' && p[3] && p[4] === 'source' && req.method === 'GET') { // the editor loads your own game's code
    const [, g] = findGame(p[3]); if (!g) return json(res, 404, { error: 'not found' });
    if (!admin && !(user && g.owner === user.uid)) return json(res, 403, { error: 'forbidden' });
    const f = g.files['index.html'], buf = f.data ? Buffer.from(f.data, 'base64') : await blobGet(g.slug, f.id);
    return json(res, 200, { slug: g.slug, name: g.name, html: buf ? buf.toString('utf8') : '', multi: Object.keys(g.files).length > 1 });
  }
  if (p[2] === 'games' && p[3] && p[4] === 'report' && req.method === 'POST') {
    const [, g] = findGame(p[3]); if (!g || !g.listed) return json(res, 404, { error: 'not found' });
    const who = crypto.createHash('sha1').update(ip).digest('hex').slice(0, 8);
    const rb = await body(req, 1e3), reason = ['bug', 'bad', 'copy', 'etc'].includes(rb?.reason) ? rb.reason : 'etc';
    if (!(g.reports = g.reports || []).includes(who)) { g.reports.push(who); (g.rr = g.rr || []).push(reason); }
    logEv('report', `${g.name} (${g.slug}) 신고 ${g.reports.length}번째`);
    if (g.reports.length >= (db.settings.reportLimit || 3)) { g.hidden = true; logEv('hide', `${g.name} 자동 숨김 (신고 ${g.reports.length}번)`); } // hidden until the admin looks at it
    save(); return json(res, 200, { ok: true });
  }
  if (p[2] === 'games' && req.method === 'POST' && !p[3]) {
    if (!user) return json(res, 401, { error: '로그인이 필요해요' });
    if (!db.settings.uploadOpen) return json(res, 403, { error: '지금은 게임 올리기를 쉬고 있어요' });
    if (limited('up:' + user.uid, db.settings.uploadsPerHour, 3600000)) return json(res, 429, { error: '너무 자주 올렸어요. 잠시 후에 다시 해 주세요' });
    const maxMB = db.settings.maxUserGameMB;
    const b = await body(req, Math.round(maxMB * 1.4 * 1048576) + 2e5); if (!b) return json(res, 400, { error: 'invalid json' }); if (b.__tooBig) return json(res, 413, { error: `게임 전체 크기는 ${maxMB}MB까지예요` });
    const slug = String(b.slug || '').toLowerCase();
    if (!SLUG_RE.test(slug)) return json(res, 400, { error: '게임 주소는 영어 소문자·숫자·-(2~30자)만 가능해요' });
    const [oP, og] = findGame(slug);
    if (og && og.owner !== user.uid) return json(res, 409, { error: '이미 쓰는 주소예요' });
    const mine = Object.values(db.projects).flatMap(P => Object.values(P.games || {})).filter(g => g.owner === user.uid).length;
    if (!og && mine >= db.settings.maxUserGames) return json(res, 403, { error: `게임은 ${db.settings.maxUserGames}개까지 올릴 수 있어요. 하나를 지워 주세요` });
    if (hasBad(b.name) || hasBad(slug)) return json(res, 400, { error: '게임 이름에 쓸 수 없는 말이 들어 있어요' });
    const up = readUpload(b.files, maxMB * 1048576); if (up.err) return json(res, up.code, { error: up.err });
    const GP = oP || db.projects['g-' + slug] || newProject(String(b.name || slug).slice(0, 40), 'g-' + slug);
    incStat('uploads');
    logEv('upload', `${user.name}: ${String(b.name || slug).slice(0, 30)} (${slug}) ${og ? '수정' : '올림'}`);
    const pending = og ? !!og.pending : db.settings.requireApproval;
    await storeGame(GP, slug, b.name, up, { trusted: false, listed: !pending, pending, owner: user.uid, ownerName: SU(user.uid).name, coined: og?.coined || false, hidden: og?.hidden || false, plays: og?.plays || 0, featured: og?.featured || false, desc: b.desc !== undefined ? clean(b.desc, 120) : og?.desc || '', cat: cats().includes(b.cat) ? b.cat : og?.cat || '' });
    if (!pending) rewardGame(findGame(slug)[1]);
    if (pending && !og) logEv('upload', `승인 대기: ${String(b.name || slug).slice(0, 30)} (${slug})`);
    return json(res, 201, { slug, url: `/g/${slug}/`, pending });
  }
  if (p[2] === 'games' && p[3] && req.method === 'DELETE') {
    const [, g] = findGame(p[3]); if (!g) return json(res, 404, { error: 'not found' });
    if (!admin && !(user && g.owner === user.uid)) return json(res, 403, { error: 'forbidden' });
    logEv('delete', `${g.name} (${g.slug}) 삭제됨`);
    await dropGame(p[3]); return json(res, 200, { ok: true });
  }
  json(res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'); const p = u.pathname.split('/').filter(Boolean);
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type, x-api-key, x-admin-key', 'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS' }); return res.end(); }
  if (u.pathname === '/healthz') return json(res, 200, { ok: true, booting });
  if (booting) { res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'retry-after': '5' }); return res.end('<meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="5"><body style="font:18px system-ui;text-align:center;padding:40px;background:#0f1220;color:#eee">😴 서버가 깨어나는 중이에요…<br>잠깐만 기다리면 자동으로 열려요!'); }
  if (db.settings.blockedIps.length && !adminOf(req.headers['x-admin-key']) && db.settings.blockedIps.includes(ipOf(req)) && u.pathname !== '/admin.html') { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('접속할 수 없어요'); }
  if (db.settings.maintenance && !(u.pathname === '/admin.html' || u.pathname === '/gamebase.js' || p[1] === 'admin' || (p[1] === 'studio' && p[2] === 'site') || adminOf(req.headers['x-admin-key']))) {
    const msg = db.settings.maintMsg || '더 좋은 사이트로 고치는 중이에요. 잠시 후에 다시 와 주세요!';
    if (p[0] === 'api') return json(res, 503, { error: '점검 중이에요: ' + msg, maintenance: true });
    res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'retry-after': '600', 'cache-control': 'no-store' });
    return res.end(`<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>점검 중</title><body style="margin:0;background:#0f1220;color:#e6e8f0;font:18px system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center;padding:24px"><div><div style="font-size:64px">🔧</div><h2>점검 중이에요</h2><p style="color:#9fa8da;white-space:pre-wrap">${msg.replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</p><p style="color:#8a90b0;font-size:14px">잠시 후에 새로고침해 주세요</p></div></body>`);
  }
  if (p[0] === 'g' && p[1] && req.method === 'GET') return serveGame(req, res, u, p).catch(e => { console.error(e); res.headersSent || json(res, 500, { error: 'server error' }); });
  if (p[0] !== 'api') { // static
    let f = path.join(PUB, u.pathname === '/' ? 'index.html' : u.pathname);
    if (!f.startsWith(PUB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' }); return fs.createReadStream(f).pipe(res);
  }
  const ip = ipOf(req), authRoute = p[1] === 'auth' && req.method === 'POST';
  if (limited(ip + (authRoute ? ':auth' : ''), authRoute ? +process.env.AUTH_RATE_LIMIT || 120 : +process.env.RATE_LIMIT || db.settings.ipRate)) return json(res, 429, { error: 'rate limit exceeded' });
  const actor = adminOf(req.headers['x-admin-key']), admin = !!actor;
  if (actor && actor.role === 'staff' && actor.perms && p[1] === 'admin') { const need = permOf(p[2]); if (need && !actor.perms.includes(need)) return json(res, 403, { error: '이 직원은 이 기능을 쓸 수 없어요 (대표에게 권한을 받아요)' }); }
  if (actor && actor.role === 'staff') { // audit trail of what staff change (owner can read it)
    const st = db.staff.find(x => x.id === actor.id); if (st && Date.now() - (st.last || 0) > 6e4) { st.last = Date.now(); save(); }
    if (p[1] === 'admin' && (req.method !== 'GET' || /export|backup/.test(u.pathname))) { db.audit.push({ at: Date.now(), who: actor.name, m: req.method, path: u.pathname.slice(0, 120) }); if (db.audit.length > 500) db.audit.splice(0, db.audit.length - 500); save(); }
  }
  if (p[1] === 'admin' && p[2] === 'me') return admin ? json(res, 200, { role: actor.role, name: actor.name, perms: actor.perms || null }) : json(res, 401, { error: 'admin key required' });
  if (p[1] === 'admin' && (p[2] === 'staff' || p[2] === 'audit')) { // owner only: hiring staff
    if (!admin) return json(res, 401, { error: 'admin key required' });
    if (actor.role !== 'owner') return json(res, 403, { error: '대표 관리자만 할 수 있어요' });
    if (p[2] === 'audit' && req.method === 'DELETE') { db.audit = []; logEv('admin', '직원 활동 기록 지움'); save(); return json(res, 200, { ok: true }); }
    if (p[2] === 'audit') return json(res, 200, [...db.audit].reverse().slice(0, 200));
    if (req.method === 'GET' && !p[3]) return json(res, 200, db.staff.map(({ hash, ...s }) => ({ ...s, perms: s.perms || STAFF_PERMS, acts: db.audit.filter(a => a.who === s.name && a.at > Date.now() - 864e5).length, actsAll: db.audit.filter(a => a.who === s.name).length })));
    if (req.method === 'POST' && !p[3]) {
      const b = await body(req, 1e3), name = clean(b && b.name, 12); if (!name) return json(res, 400, { error: '직원 이름을 써 주세요' });
      if (db.staff.length >= 10) return json(res, 400, { error: '직원은 10명까지예요' }); if (db.staff.some(s => s.name === name)) return json(res, 409, { error: '같은 이름이 있어요' });
      const key = 'gbs_' + crypto.randomBytes(12).toString('hex'), s = { id: crypto.randomBytes(4).toString('hex'), name, hash: sha(key), created: Date.now(), last: 0, off: false };
      db.staff.push(s); logEv('admin', `직원 추가: ${name}`); save(); return json(res, 201, { id: s.id, name, key }); // the key is shown only once
    }
    const s = db.staff.find(x => x.id === p[3]); if (!s) return json(res, 404, { error: 'not found' });
    if (req.method === 'DELETE') { db.staff.splice(db.staff.indexOf(s), 1); logEv('admin', `직원 삭제: ${s.name}`); save(); return json(res, 200, { ok: true }); }
    if (req.method === 'POST' && p[4] === 'reset') { const key = 'gbs_' + crypto.randomBytes(12).toString('hex'); s.hash = sha(key); logEv('admin', `직원 열쇠 새로 만듦: ${s.name}`); save(); return json(res, 200, { key }); }
    if (req.method === 'POST' && p[4] === 'perms') { const b = await body(req, 500); const l = Array.isArray(b && b.perms) ? b.perms.filter(x => STAFF_PERMS.includes(x)) : null; if (!l) return json(res, 400, { error: 'invalid json' }); s.perms = l.length === STAFF_PERMS.length ? undefined : l; logEv('admin', `직원 권한: ${s.name} → ${l.join(',') || '없음'}`); save(); return json(res, 200, { perms: s.perms || STAFF_PERMS }); }
    if (req.method === 'POST' && p[4] === 'note') { const b = await body(req, 1e3); s.note = clean(b && b.text, 60); save(); return json(res, 200, { note: s.note }); }
    if (req.method === 'POST' && (p[4] === 'off' || p[4] === 'on')) { s.off = p[4] === 'off'; logEv('admin', `직원 ${s.off ? '일시 정지' : '다시 켬'}: ${s.name}`); save(); return json(res, 200, { off: s.off }); }
    return json(res, 404, { error: 'not found' });
  }
  let forced = null;
  if (p[1] === 'studio') {
    if (p[2] === 'auth') { if (p[3] === 'signup' && !db.settings.signupOpen) return json(res, 403, { error: '지금은 가입을 받지 않아요' }); p.splice(1, 1); forced = db.projects.studio; } // /api/studio/auth/* = normal auth, on the studio project
    else return studio(req, res, p, admin, ip).catch(e => { console.error(e); res.headersSent || json(res, 500, { error: 'server error' }); });
  }
  if (p[1] === 'admin' && p[2] === 'settings') {
    if (!admin) return json(res, 401, { error: 'admin key required' });
    if (req.method === 'PUT') { const nb = await body(req, 1e4); if (!nb || nb.__tooBig) return json(res, 400, { error: 'invalid json' });
      if ('signupOpen' in nb) db.settings.signupOpen = !!nb.signupOpen; if ('uploadOpen' in nb) db.settings.uploadOpen = !!nb.uploadOpen; if ('requireApproval' in nb) db.settings.requireApproval = !!nb.requireApproval; if ('inviteCode' in nb) db.settings.inviteCode = clean(nb.inviteCode, 20); if (nb.repopup) db.settings.popupV = (db.settings.popupV || 0) + 1; if ('bannerColor' in nb) db.settings.bannerColor = ['', 'blue', 'green', 'red'].includes(nb.bannerColor) ? nb.bannerColor : ''; if ('siteName' in nb) db.settings.siteName = clean(nb.siteName, 20); if ('tagline' in nb) db.settings.tagline = clean(nb.tagline, 60); if ('popup' in nb) db.settings.popup = clean(nb.popup, 200); if ('adminNotes' in nb) db.settings.adminNotes = String(nb.adminNotes || '').slice(0, 3000); if ('commentsOpen' in nb) db.settings.commentsOpen = !!nb.commentsOpen; if ('banner' in nb) db.settings.banner = clean(nb.banner, 200);
      if ('maintenance' in nb && !!nb.maintenance !== db.settings.maintenance) { db.settings.maintenance = !!nb.maintenance; logEv('admin', '점검 모드 ' + (db.settings.maintenance ? '켬' : '끔')); }
      if ('maintMsg' in nb) db.settings.maintMsg = clean(nb.maintMsg, 200);
      const num = (k, lo, hi) => { if (k in nb) { const v = Math.round(+nb[k]); if (v >= lo && v <= hi) db.settings[k] = v; } };
      num('maxChatFileMB', 1, 10); num('maxUserGames', 1, 20); num('maxUserGameMB', 1, 20); num('msgPerMin', 5, 120); num('uploadsPerHour', 1, 60); num('ipRate', 60, 3000); num('reportLimit', 1, 20);
      const list = (k, n, len) => { if (k in nb) { const arr = (Array.isArray(nb[k]) ? nb[k] : String(nb[k]).split(/[\n,]+/)).map(x => clean(x, len)).filter(Boolean); db.settings[k] = [...new Set(arr)].slice(0, n); } };
      list('cats', 8, 8); if ('pick' in nb) db.settings.pick = clean(nb.pick, 30); list('badWords', 100, 20); list('quickReplies', 10, 200);
      if ('blockedIps' in nb) { const ips = [...new Set((Array.isArray(nb.blockedIps) ? nb.blockedIps : String(nb.blockedIps).split(/[\s,]+/)).map(x => x.trim()).filter(Boolean))].slice(0, 50); if (ips.includes(ipOf(req))) return json(res, 400, { error: '지금 쓰고 있는 내 IP는 막을 수 없어요' }); db.settings.blockedIps = ips; }
      if ('welcomeMsg' in nb) db.settings.welcomeMsg = clean(nb.welcomeMsg, 300);
      logEv('admin', '설정을 바꿨어요'); save(); }
    return json(res, 200, db.settings);
  }
  if (p[1] === 'admin' && ['boards', 'board', 'daily', 'search', 'cleanup', 'security', 'seed', 'bulk', 'news', 'coins', 'shop', 'gdata', 'insights'].includes(p[2])) {
    if (!admin) return json(res, 401, { error: 'admin key required' });
    if (p[2] === 'insights' && req.method === 'GET') { // 📊 14-day activity, report reasons, sleeping accounts
      const daily = [...Array(14)].map((_, i) => { const k = dayKey(Date.now() - (13 - i) * 864e5), d = db.stats[k] || {}; return { day: k.slice(5), signups: d.signups || 0, plays: d.plays || 0, msgs: d.msgs || 0, uploads: d.uploads || 0 }; });
      const reasons = {}; for (const P of Object.values(db.projects)) for (const g of Object.values(P.games || {})) for (const r of (g.rr || [])) reasons[r] = (reasons[r] || 0) + 1;
      const cut = Date.now() - 30 * 864e5, sleepers = Object.values(db.projects.studio.users).filter(u => (u.last || u.created) < cut).sort((a, z) => (a.last || a.created) - (z.last || z.created));
      return json(res, 200, { daily, reasons: Object.entries(reasons).sort((a, z) => z[1] - a[1]).map(([r, n]) => ({ r, n })), sleepers: sleepers.length, sleeperList: sleepers.slice(0, 20).map(u => ({ id: u.id, name: u.name, last: u.last || 0, created: u.created })) });
    }
    const names = Object.fromEntries(Object.values(db.projects).map(x => [x.id, x.id === 'default' ? '기본 프로젝트' : x.id === 'studio' ? '만드는 사람들' : (Object.values(x.games || {})[0]?.name || x.name)]));
    if (p[2] === 'boards') return json(res, 200, Object.values(db.projects).flatMap(x => Object.entries(x.boards || {}).map(([name, bd]) => { const es = Object.values(bd.entries), top = es.sort((a, z) => bd.order === 'asc' ? a.score - z.score : z.score - a.score)[0];
      return { pid: x.id, project: names[x.id], board: name, order: bd.order, count: es.length, top: top ? { name: top.name, score: top.score } : null }; })));
    if (p[2] === 'board') { // ?pid=&name=[&uid=]
      const x = db.projects[u.searchParams.get('pid')], bd = x?.boards?.[u.searchParams.get('name')]; if (!bd) return json(res, 404, { error: 'not found' });
      if (req.method === 'GET') return json(res, 200, Object.values(bd.entries).sort((a, z) => bd.order === 'asc' ? a.score - z.score : z.score - a.score).slice(0, 100).map((e, i) => ({ rank: i + 1, ...e })));
      if (req.method === 'PUT') { const e = bd.entries[u.searchParams.get('uid')]; if (!e) return json(res, 404, { error: '그 점수를 찾을 수 없어요' }); const b = await body(req, 300), n = Number(b && b.score); if (!Number.isFinite(n) || Math.abs(n) > 1e12) return json(res, 400, { error: '올바른 점수를 써 주세요' });
        logEv('admin', `랭킹 점수 고침: ${u.searchParams.get('name')} ${e.name} ${e.score}→${n}`); e.score = n; save(); return json(res, 200, { ok: true }); }
      if (req.method === 'DELETE') { const uid2 = u.searchParams.get('uid'); if (uid2) { delete bd.entries[uid2]; logEv('admin', `랭킹 점수 삭제: ${u.searchParams.get('name')}`); } else { delete x.boards[u.searchParams.get('name')]; logEv('admin', `랭킹 초기화: ${u.searchParams.get('name')}`); } save(); return json(res, 200, { ok: true }); }
    }
    if (p[2] === 'daily') { const out = []; for (let i = 13; i >= 0; i--) { const k = new Date(Date.now() + 9 * 36e5 - i * 864e5).toISOString().slice(0, 10); out.push({ day: k, ...{ signups: 0, uploads: 0, plays: 0, msgs: 0 }, ...(db.stats[k] || {}) }); } return json(res, 200, out); }
    if (p[2] === 'search') {
      const q = (u.searchParams.get('q') || '').trim().toLowerCase(); if (q.length < 1) return json(res, 200, { users: [], games: [], log: [], chat: [] });
      const users = Object.values(db.projects.studio.users).filter(x => (x.name + ' ' + x.email).toLowerCase().includes(q)).slice(0, 10).map(x => ({ id: x.id, name: x.name, email: x.email }));
      const games = Object.values(db.projects).flatMap(x => Object.values(x.games || {})).filter(g => (g.name + ' ' + g.slug + ' ' + (g.ownerName || '')).toLowerCase().includes(q)).slice(0, 10).map(gameInfo);
      const log = db.log.filter(e => e.text.toLowerCase().includes(q)).slice(-10).reverse();
      const chat = []; for (const x of Object.values(db.projects.studio.users)) for (const m of thread('admin', x.id)) if (!m.bc && m.text && m.text.toLowerCase().includes(q)) chat.push({ uid: x.id, name: x.name, from: m.from, text: m.text.slice(0, 80), at: m.at });
      return json(res, 200, { users, games, log, chat: chat.sort((a, z) => z.at - a.at).slice(0, 10) });
    }
    if (p[2] === 'gdata') { // 🗂 game data tools
      const all = Object.values(db.projects).flatMap(P => Object.values(P.games || {}));
      if (p[3] === 'source' && req.method === 'GET') { // read a game's file (review / debugging)
        const slug = u.searchParams.get('slug') || '', [, g] = findGame(slug); if (!g) return json(res, 404, { error: 'not found' });
        const rel = u.searchParams.get('file') || 'index.html', f = g.files[rel]; if (!f) return json(res, 404, { error: '그 파일이 없어요', files: Object.keys(g.files) });
        if (!/^(text\/|application\/(json|javascript))/.test(f.type)) return json(res, 400, { error: '글자 파일만 볼 수 있어요', files: Object.keys(g.files) });
        const buf = await blobGet(slug, f.id); return json(res, 200, { file: rel, files: Object.keys(g.files), size: f.size, text: buf ? buf.toString('utf8').slice(0, 200000) : '', cut: !!buf && buf.length > 200000 });
      }
      if (p[3] === 'owner' && req.method === 'POST') { // 👤 hand a game over to another account (owner only)
        if (actor.role !== 'owner') return json(res, 403, { error: '사장만 할 수 있어요' }); const b = await body(req, 2e3) || {}, [, g] = findGame(b.slug), nu = db.projects.studio.users[String(b.to || '')];
        if (!g || !nu || nu.banned) return json(res, 404, { error: '게임이나 받을 사람을 못 찾았어요' }); const old = g.ownerName || '-'; g.owner = nu.id; g.ownerName = nu.name; if (g.pending === undefined) g.pending = false;
        logEv('admin', `게임 주인 바꿈: ${g.name} (${old} → ${nu.name})`); notify(nu.id, `🎮 "${g.name}" 게임이 내 계정으로 옮겨졌어요!`); save(); return json(res, 200, gameInfo(g));
      }
      if (p[3] === 'edit' && req.method === 'POST') { // fix a game's numbers and text
        const b = await body(req, 3e3); if (!b) return json(res, 400, { error: 'invalid json' }); const [, g] = findGame(b.slug); if (!g) return json(res, 404, { error: 'not found' }); const ch = [];
        if ('plays' in b) { const n = Math.round(Number(b.plays)); if (!(n >= 0 && n <= 1e9)) return json(res, 400, { error: '플레이 수는 0 이상이어야 해요' }); if (n !== (g.plays || 0)) { ch.push(`플레이 ${g.plays || 0}→${n}`); g.plays = n; } }
        if ('name' in b) { const n = clean(b.name, 40); if (n && n !== g.name) { ch.push('이름'); g.name = n; } } if ('desc' in b) { g.desc = clean(b.desc, 120); ch.push('설명'); } if ('cat' in b) { g.cat = cats().includes(b.cat) ? b.cat : ''; ch.push('카테고리'); }
        if ('hidden' in b) { g.hidden = !!b.hidden; ch.push(g.hidden ? '숨김' : '보임'); }
        logEv('admin', `게임 데이터 고침: ${g.name} (${ch.join(', ') || '변경 없음'})`); save(); return json(res, 200, gameInfo(g));
      }
      if (p[3] === 'source' && req.method === 'PUT') { // edit a game's text file (대표만)
        if (actor.role !== 'owner') return json(res, 403, { error: '게임 코드는 대표만 고칠 수 있어요' });
        const b = await body(req, 1.2e6); if (!b || b.__tooBig) return json(res, 400, { error: '파일이 너무 커요 (1MB까지)' }); const [, g] = findGame(b.slug); if (!g) return json(res, 404, { error: 'not found' });
        const f = g.files[b.file || 'index.html']; if (!f || !/^(text\/|application\/(json|javascript))/.test(f.type)) return json(res, 400, { error: '글자 파일만 고칠 수 있어요' });
        const text = String(b.text ?? ''); if (!text.trim()) return json(res, 400, { error: '비어 있으면 안 돼요' }); const buf = Buffer.from(text, 'utf8'); if (buf.length > 1e6) return json(res, 400, { error: '1MB까지예요' });
        await blobPut(g.slug, f.id, buf); g.size = (g.size ?? gameSize(g)) - (f.size || 0) + buf.length; f.size = buf.length; logEv('admin', `게임 코드 고침: ${g.name} / ${b.file || 'index.html'}`); save(); return json(res, 200, { size: buf.length });
      }
      if (p[3] === 'cleanup' && req.method === 'POST') { // leftovers of deleted games / empty boards
        const slugs = new Set(all.map(g => g.slug)); let comments = 0, boards = 0, projects = 0;
        for (const k of Object.keys(db.comments)) if (!slugs.has(k)) { delete db.comments[k]; comments++; }
        for (const P of Object.values(db.projects)) for (const [n, bd] of Object.entries(P.boards || {})) if (!Object.keys(bd.entries || {}).length) { delete P.boards[n]; boards++; }
        for (const id of Object.keys(db.projects)) if (id.startsWith('g-') && !(db.projects[id].games && Object.keys(db.projects[id].games).length) && !slugs.has(id.slice(2))) { delete db.projects[id]; projects++; }
        logEv('admin', `게임 데이터 청소 (댓글 ${comments}, 빈 랭킹 ${boards}, 빈 프로젝트 ${projects})`); save(); return json(res, 200, { comments, boards, projects });
      }
      if (req.method !== 'GET') return json(res, 404, { error: 'not found' });
      const cut7 = dayKey(Date.now() - 7 * 864e5);
      const table = all.map(g => { const i = gameInfo(g), d = days30(g); return { slug: g.slug, name: g.name, descText: g.desc || '', by: g.ownerName || '', cat: g.cat || '', plays: g.plays || 0, wk: i.wk, d30: d.reduce((a, b) => a + b, 0), days: d, likes: i.likes, comments: i.comments, rate: i.rate, rn: i.rn, reports: (g.reports || []).length, size: gameSize(g), files: Object.keys(g.files).length, hidden: !!g.hidden, pending: !!g.pending, created: g.created, desc: !!g.desc, trusted: !!g.trusted }; });
      const byOwner = {}; for (const t of table) byOwner[t.by || '(관리자)'] = (byOwner[t.by || '(관리자)'] || 0) + t.size;
      const rated = table.filter(t => t.rn >= 3 && t.rate < 2.5);
      const checks = { noDesc: table.filter(t => !t.desc).map(t => t.slug), noCat: table.filter(t => !t.cat).map(t => t.slug), lowRated: rated.map(t => t.slug), sleeping: table.filter(t => !t.pending && Date.now() - t.created > 7 * 864e5 && t.d30 === 0).map(t => t.slug), big: table.filter(t => t.size > 3 * 1048576).map(t => t.slug) };
      const sus = []; for (const P of Object.values(db.projects)) for (const [n, bd] of Object.entries(P.boards || {})) { const es = Object.values(bd.entries || {}); if (es.length < 4) continue;
        const sc = es.map(e => e.score).sort((a, z) => a - z), med = sc[Math.floor(sc.length / 2)] || 0, hi = bd.order === 'asc' ? null : sc[sc.length - 1];
        if (bd.order !== 'asc' && med > 0 && hi > med * 20) { const e = es.find(x => x.score === hi); sus.push({ pid: P.id, board: n, uid: e.uid || Object.keys(bd.entries).find(k => bd.entries[k] === e), name: e.name, score: hi, median: med }); } }
      let orphans = { comments: Object.keys(db.comments).filter(k => !table.some(t => t.slug === k)).length, boards: 0, projects: 0 };
      for (const P of Object.values(db.projects)) for (const bd of Object.values(P.boards || {})) if (!Object.keys(bd.entries || {}).length) orphans.boards++;
      for (const id of Object.keys(db.projects)) if (id.startsWith('g-') && !(db.projects[id].games && Object.keys(db.projects[id].games).length) && !table.some(t => 'g-' + t.slug === id)) orphans.projects++;
      return json(res, 200, { cats: cats(), table, storage: { total: table.reduce((n, t) => n + t.size, 0), byOwner: Object.entries(byOwner).sort((a, z) => z[1] - a[1]).slice(0, 8), biggest: [...table].sort((a, z) => z.size - a.size).slice(0, 5).map(t => ({ slug: t.slug, name: t.name, size: t.size })) }, checks, suspicious: sus, orphans });
    }
    if (p[2] === 'coins' && !p[3] && req.method === 'GET') {
      const us = Object.values(db.projects.studio.users);
      return json(res, 200, { welcome: db.settings.welcomeCoins || 0, sale: saleOf(), total: us.reduce((n, u) => n + (u.coins || 0), 0), mult: db.settings.coinMult === 2 ? 2 : 1, richest: us.filter(u => u.coins).sort((a, z) => z.coins - a.coins).slice(0, 5).map(u => ({ id: u.id, name: u.name, coins: u.coins })), items: shopList() });
    }
    if (p[2] === 'coins' && p[3] === 'user' && p[4] && req.method === 'GET') { const su = SU(p[4]); if (!su) return json(res, 404, { error: 'not found' }); return json(res, 200, { name: su.name, coins: su.coins || 0, log: su.cl || [], owned: su.owned || [], eq: su.eq || {}, gr: su.gr || 0 }); }
    if (p[2] === 'shop' && p[3] === 'give' && req.method === 'POST') { // hand out a shop item (contest prize)
      const b = await body(req, 300), su = b && SU(b.uid), it = SHOP.find(x => x.id === (b && b.id)); if (!su || !it) return json(res, 404, { error: '사람이나 상품을 찾을 수 없어요' });
      if (!(su.owned = su.owned || []).includes(it.id)) { su.owned.push(it.id); notify(su.id, `🎁 관리자가 "${it.e} ${it.name}"을(를) 선물했어요! 상점에서 써 봐요`); logEv('admin', `상품 선물: ${it.name} → ${su.name}`); save(); } return json(res, 200, { owned: su.owned });
    }
    if (p[2] === 'coins' && p[3] === 'grant' && req.method === 'POST') { // give or take coins
      const b = await body(req, 500), su = b && SU(b.uid), n = Math.round(Number(b && b.amount)); if (!su) return json(res, 404, { error: '그 사람을 찾을 수 없어요' }); if (!n || Math.abs(n) > 1000) return json(res, 400, { error: '코인은 -1000~1000개까지예요' });
      const before = su.coins || 0; su.coins = Math.max(0, before + n); (su.cl = su.cl || []).unshift({ at: Date.now(), n: su.coins - before, why: clean(b.reason, 30) || (n > 0 ? '관리자 선물 🎁' : '관리자 조정') }); if (su.cl.length > 30) su.cl.length = 30;
      if (n > 0) notify(su.id, `🪙 관리자가 코인 ${n}개를 선물했어요!`); logEv('admin', `코인 ${n > 0 ? '+' : ''}${n}: ${su.name}`); save(); return json(res, 200, { coins: su.coins });
    }
    if (p[2] === 'coins' && p[3] === 'grant-all' && req.method === 'POST') { // event gift for everyone
      const b = await body(req, 500), n = Math.round(Number(b && b.amount)); if (!(n >= 1 && n <= 50)) return json(res, 400, { error: '모두에게는 1~50개까지 줄 수 있어요' });
      const why = clean(b.reason, 30) || '관리자 선물 🎁'; let c = 0; for (const u of Object.values(db.projects.studio.users)) { if (u.banned) continue; u.coins = (u.coins || 0) + n; (u.cl = u.cl || []).unshift({ at: Date.now(), n, why }); if (u.cl.length > 30) u.cl.length = 30; notify(u.id, `🪙 ${why}: 코인 ${n}개를 받았어요!`); c++; }
      logEv('admin', `코인 모두에게 +${n} (${c}명)`); save(); return json(res, 200, { users: c });
    }
    if (p[2] === 'shop' && req.method === 'PUT') { // prices, hide items, coin multiplier
      const b = await body(req, 4e3); if (!b) return json(res, 400, { error: 'invalid json' }); const o = db.settings.shop = db.settings.shop || { off: [], price: {} }, ids = SHOP.map(x => x.id);
      if (Array.isArray(b.off)) o.off = b.off.filter(x => ids.includes(x)); if (b.price && typeof b.price === 'object') for (const [k, v] of Object.entries(b.price)) if (ids.includes(k)) { const n = Math.round(Number(v)); if (n >= 0 && n <= 9999) o.price[k] = n; }
      if ('sale' in b) o.sale = [20, 50].includes(Number(b.sale)) ? Number(b.sale) : 0;
      if ('mult' in b) db.settings.coinMult = Number(b.mult) === 2 ? 2 : 1; if ('welcome' in b) db.settings.welcomeCoins = Math.min(100, Math.max(0, Math.floor(Number(b.welcome)) || 0)); save(); return json(res, 200, { items: shopList(), welcome: db.settings.welcomeCoins || 0, mult: db.settings.coinMult, sale: saleOf() });
    }
    if (p[2] === 'news') { // 📰 news posts shown on the home page
      if (req.method === 'GET') return json(res, 200, db.news);
      if (req.method === 'POST' && !p[3]) { const b = await body(req, 4e3); const title = clean(b && b.title, 40), text = clean(b && b.text, 600); if (!title) return json(res, 400, { error: '제목을 써 주세요' });
        if (db.news.length >= 50) db.news.pop(); const id = (Math.max(0, ...db.news.map(n => n.id)) || 0) + 1; const when = Date.parse(b.at || ''); const at = when > Date.now() && when < Date.now() + 30 * 864e5 ? when : Date.now(); db.news.unshift({ id, at, title, text, by: actor.name, pin: false }); db.news.sort((a, z) => (z.pin ? 1 : 0) - (a.pin ? 1 : 0) || z.at - a.at); logEv('admin', `새소식: ${title}`); save(); return json(res, 201, { id }); }
      if (req.method === 'POST' && p[3] && p[4] === 'edit') { const n = db.news.find(x => String(x.id) === p[3]); if (!n) return json(res, 404, { error: 'not found' }); const b = await body(req, 4e3), t = clean(b && b.title, 40); if (!t) return json(res, 400, { error: '제목을 써 주세요' }); n.title = t; n.text = clean(b.text, 600); save(); return json(res, 200, { ok: true }); }
      if (req.method === 'POST' && p[3] && p[4] === 'pin') { const n = db.news.find(x => String(x.id) === p[3]); if (!n) return json(res, 404, { error: 'not found' }); n.pin = !n.pin; db.news.sort((a, z) => (z.pin ? 1 : 0) - (a.pin ? 1 : 0) || z.at - a.at); save(); return json(res, 200, { pin: n.pin }); }
      if (req.method === 'DELETE' && p[3]) { db.news = db.news.filter(n => String(n.id) !== p[3]); save(); return json(res, 200, { ok: true }); }
    }
    if (p[2] === 'bulk' && req.method === 'POST') { // one action on many games: filter = all | nocat | cat:<name> | pending-free
      const b = await body(req, 1e4); if (!b || b.__tooBig) return json(res, 400, { error: 'invalid json' });
      const f = String(b.filter || 'all'), act = String(b.action || ''); if (!['hide', 'show', 'feature', 'unfeature', 'cat', 'resetplays'].includes(act)) return json(res, 400, { error: '할 일을 골라요' });
      if (act === 'cat' && !cats().includes(b.cat)) return json(res, 400, { error: '카테고리를 골라요' });
      let n = 0;
      for (const P2 of Object.values(db.projects)) for (const g of Object.values(P2.games || {})) {
        if (g.pending) continue; if (f === 'nocat' ? g.cat : f.startsWith('cat:') ? g.cat !== f.slice(4) : f !== 'all') continue;
        if (act === 'hide') g.hidden = true; else if (act === 'show') g.hidden = false; else if (act === 'feature') g.featured = true; else if (act === 'unfeature') g.featured = false; else if (act === 'resetplays') { g.plays = 0; g.pd = {}; } else g.cat = b.cat; n++;
      }
      logEv('admin', `게임 한꺼번에 처리(${act}) ${n}개`); save(); return json(res, 200, { changed: n });
    }
    if (p[2] === 'seed' && req.method === 'POST') { // restore bundled starter games that were deleted
      const before = Object.keys(db.projects.default.games || {}).length; db.seeded = []; await seedGames();
      return json(res, 200, { added: Object.keys(db.projects.default.games || {}).length - before });
    }
    if (p[2] === 'cleanup') {
      const studioUsers = Object.values(db.projects.studio.users), gamesAll = Object.values(db.projects).flatMap(x => Object.values(x.games || {}));
      const inactive = studioUsers.filter(x => Date.now() - x.created > 30 * 864e5 && !gamesAll.some(g => g.owner === x.id) && !(db.chat.friends[x.id] || []).length && !(db.chat.msgs[tkey('admin', x.id)] || []).length);
      const fileBytes = Object.values(db.chat.files).reduce((n, f) => n + f.size, 0);
      if (req.method === 'GET') return json(res, 200, { inactiveUsers: inactive.length, chatFiles: Object.keys(db.chat.files).length, chatFileMB: +(fileBytes / 1048576).toFixed(1), logs: db.log.length, reports: gamesAll.filter(g => (g.reports || []).length && !g.hidden).length });
      const b2 = await body(req, 1e4); if (!b2 || b2.__tooBig) return json(res, 400, { error: 'invalid json' });
      if (b2.action === 'inactive-users') { for (const x of inactive) await removeUser(x.id); logEv('admin', `안 쓰는 계정 ${inactive.length}개 정리`); return json(res, 200, { done: inactive.length }); }
      if (b2.action === 'chat-files') { const ids = Object.keys(db.chat.files); for (const id of ids) { delete db.chat.files[id]; await blobDelOne('_chat', id); } logEv('admin', `채팅 파일 ${ids.length}개 정리`); save(); return json(res, 200, { done: ids.length }); }
      if (b2.action === 'log') { const n = db.log.length; db.log = []; logEv('admin', `활동 기록 ${n}개 지움`); return json(res, 200, { done: n }); }
      if (b2.action === 'reports') { let n = 0; for (const g of gamesAll) if ((g.reports || []).length && !g.hidden) { g.reports = []; n++; } logEv('admin', `신고 ${n}건 지움`); return json(res, 200, { done: n }); }
      return json(res, 400, { error: 'unknown action' });
    }
    if (p[2] === 'security' && req.method === 'POST' && p[3] === 'logout-all') { db.secret = crypto.randomBytes(32).toString('hex'); logEv('security', '모든 사람의 로그인을 풀었어요'); return json(res, 200, { ok: true }); }
    if (p[2] === 'security' && req.method === 'GET') return json(res, 200, { yourIp: ipOf(req), badWords: db.settings.badWords, blockedIps: db.settings.blockedIps });
    return json(res, 404, { error: 'not found' });
  }
  if (p[1] === 'admin' && p[2] === 'requests') {
    if (!admin) return json(res, 401, { error: 'admin key required' });
    if (req.method === 'GET') return json(res, 200, [...db.requests].reverse());
    const r = db.requests.find(x => x.id === p[3]); if (!r) return json(res, 404, { error: 'not found' });
    if (req.method === 'DELETE') { db.requests.splice(db.requests.indexOf(r), 1); save(); return json(res, 200, { ok: true }); }
    if (req.method === 'POST' && (p[4] === 'done' || p[4] === 'undo')) { const was = r.done; r.done = p[4] === 'done'; if (r.done && !was && SU(r.uid)) post('admin', r.uid, `✅ 요청한 게임("${r.text.slice(0, 40)}")을 만들었거나 확인했어요! 첫 화면에서 찾아봐요.`); save(); return json(res, 200, { ok: true }); }
  }
  if (p[1] === 'admin' && p[2] === 'ureports') {
    if (!admin) return json(res, 401, { error: 'admin key required' });
    if (req.method === 'GET') return json(res, 200, [...db.ureports].reverse());
    const r = db.ureports.find(x => x.id === p[3]); if (!r) return json(res, 404, { error: 'not found' });
    if (req.method === 'DELETE') { db.ureports.splice(db.ureports.indexOf(r), 1); save(); return json(res, 200, { ok: true }); }
    if (req.method === 'POST' && p[4] === 'done') { r.done = true; save(); return json(res, 200, { ok: true }); }
  }
  if (p[1] === 'admin' && p[2] === 'comments') {
    if (!admin) return json(res, 401, { error: 'admin key required' });
    if (req.method === 'GET') return json(res, 200, Object.entries(db.comments).flatMap(([slug, l]) => l.map(c => ({ slug, id: c.id, name: c.name, text: c.text, at: c.at, flags: (c.flags || []).length, hid: !!c.hid }))).sort((a, z) => (z.flags - a.flags) || z.at - a.at).slice(0, 100));
    if (req.method === 'POST' && p[3] && p[4] && p[5] === 'restore') { const c = (db.comments[p[3]] || []).find(x => x.id === p[4]); if (!c) return json(res, 404, { error: 'not found' }); c.hid = false; c.flags = []; save(); return json(res, 200, { ok: true }); }
    if (req.method === 'DELETE' && p[3] && p[4]) { const l = db.comments[p[3]] || [], i = l.findIndex(c => c.id === p[4]); if (i < 0) return json(res, 404, { error: 'not found' }); l.splice(i, 1); logEv('admin', `댓글 삭제 (${p[3]})`); save(); return json(res, 200, { ok: true }); }
    if (req.method === 'DELETE' && p[3]) { delete db.comments[p[3]]; logEv('admin', `댓글 모두 삭제 (${p[3]})`); save(); return json(res, 200, { ok: true }); }
  }
  if (p[1] === 'admin' && p[2] === 'events') {
    if (!admin) return json(res, 401, { error: 'admin key required' });
    if (req.method === 'GET') return json(res, 200, db.events);
    if (req.method === 'DELETE' && p[3]) { db.events = db.events.filter(e => e.id !== p[3]); logEv('admin', '이벤트 삭제'); return json(res, 200, { ok: true }); }
    if (req.method === 'POST') { const b3 = await body(req, 1e4); if (!b3 || b3.__tooBig) return json(res, 400, { error: 'invalid json' });
      const title = clean(b3.title, 40), endDay = String(b3.end || ''); if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(endDay)) return json(res, 400, { error: '제목과 끝나는 날짜(YYYY-MM-DD)가 필요해요' });
      const end = Date.parse(endDay + 'T23:59:59+09:00'), startDay = /^\d{4}-\d{2}-\d{2}$/.test(String(b3.start || '')) ? Date.parse(b3.start + 'T00:00:00+09:00') : Date.now();
      if (!(end > startDay)) return json(res, 400, { error: '끝나는 날짜가 시작보다 뒤여야 해요' }); if (db.events.length >= 20) return json(res, 400, { error: '이벤트는 20개까지만 만들 수 있어요' });
      const slug = findGame(String(b3.slug || ''))[1] ? String(b3.slug) : ''; db.events.push({ id: crypto.randomUUID(), title, text: clean(b3.text, 200), slug, start: startDay, end, createdAt: Date.now() }); logEv('admin', `이벤트 만듦: ${title}`); return json(res, 201, { ok: true }); }
  }
  if (p[1] === 'admin' && p[2] === 'export' && req.method === 'GET') { // CSV for spreadsheets (with BOM so Korean opens correctly)
    if (!admin) return json(res, 401, { error: 'admin key required' });
    const cell = v => { v = String(v ?? ''); if (/^[=+@-]/.test(v)) v = "'" + v; return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }, tm = t => t ? new Date(t + 9 * 36e5).toISOString().replace('T', ' ').slice(0, 16) : '';
    const gamesAll = Object.values(db.projects).flatMap(x => Object.values(x.games || {}));
    const tables = {
      users: [['이름', '이메일', '가입일', '마지막 접속', '정지', '경고', '게임 수'], ...Object.values(db.projects.studio.users).map(x => [x.name, x.email, tm(x.created), tm(x.last), x.banned ? 'O' : '', (x.warns || []).length, gamesAll.filter(g => g.owner === x.id).length])],
      games: [['주소', '이름', '만든 사람', '분류', '설명', '플레이', '신고', '공개', '숨김', '승인 대기', '크기(KB)', '올린 날'], ...gamesAll.map(g => [g.slug, g.name, g.ownerName, g.cat, g.desc, g.plays || 0, (g.reports || []).length, g.listed ? 'O' : '', g.hidden ? 'O' : '', g.pending ? 'O' : '', Math.round(gameSize(g) / 1024), tm(g.created)])],
      boards: [['프로젝트', '랭킹', '순위', '이름', '점수', '시간'], ...Object.values(db.projects).flatMap(x => Object.entries(x.boards || {}).flatMap(([n, bd]) => Object.values(bd.entries).sort((a, z) => bd.order === 'asc' ? a.score - z.score : z.score - a.score).map((e, i) => [x.id, n, i + 1, e.name, e.score, tm(e.at)])))],
      log: [['시간', '종류', '내용'], ...db.log.map(e => [tm(e.at), e.type, e.text])] };
    const t = tables[p[3]]; if (!t) return json(res, 404, { error: 'not found' });
    const out = '\ufeff' + t.map(r => r.map(cell).join(',')).join('\r\n');
    res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="gamebase-${p[3]}.csv"` }); return res.end(out);
  }
  if (p[1] === 'admin' && p[2] === 'log' && req.method === 'GET') return admin ? json(res, 200, [...db.log].reverse().slice(0, 150)) : json(res, 401, { error: 'admin key required' });
  if (p[1] === 'admin' && p[2] === 'backup' && req.method === 'GET') { // data backup (game files are not included; contains password hashes - keep it private)
    if (!admin) return json(res, 401, { error: 'admin key required' });
    db.settings.lastBackup = Date.now(); save(); const { adminKey, secret, staff, audit, ...rest } = db; const out = JSON.stringify({ exportedAt: new Date().toISOString(), ...rest });
    res.writeHead(200, { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="gamebase-backup.json"', 'content-length': Buffer.byteLength(out) }); return res.end(out);
  }
  if (p[1] === 'admin' && p[2] === 'stats' && req.method === 'GET') { // dashboard numbers
    if (!admin) return json(res, 401, { error: 'admin key required' });
    const games = Object.values(db.projects).flatMap(P => Object.values(P.games || {})), users = Object.values(db.projects.studio.users);
    return json(res, 200, { lastBackup: db.settings.lastBackup || 0, dbKB: dbKB(), uptime: Math.round(process.uptime()), users: users.length, games: games.length, listed: games.filter(g => g.listed && !g.hidden).length, hidden: games.filter(g => g.hidden).length,
      reported: games.filter(g => (g.reports || []).length && !g.hidden).length, unread: users.reduce((n, u) => n + unread('admin', u.id), 0), online: [...rooms.values()].reduce((n, m) => n + m.size, 0),
      recentUsers: users.sort((a, z) => z.created - a.created).slice(0, 5).map(u => ({ name: u.name, created: u.created })),
      recentGames: [...games].sort((a, z) => z.created - a.created).slice(0, 5).map(gameInfo),
      saveErr: { ...saveStat }, active1: users.filter(u => Date.now() - (u.last || 0) < 864e5).length, active7: users.filter(u => Date.now() - (u.last || 0) < 7 * 864e5).length, pending: games.filter(g => g.pending).length, requests: db.requests.filter(r => !r.done).length, ureports: db.ureports.filter(r => !r.done).length, likes: games.reduce((n, g) => n + (g.likes || []).length, 0), comments: Object.values(db.comments).reduce((n, l) => n + l.length, 0), flagged: Object.values(db.comments).reduce((n, l) => n + l.filter(c => (c.flags || []).length).length, 0), maintenance: db.settings.maintenance, reportedList: games.filter(g => (g.reports || []).length || g.hidden).length,
      topGames: [...games].sort((a, z) => (z.plays || 0) - (a.plays || 0)).filter(g => g.plays).slice(0, 5).map(gameInfo), plays: games.reduce((n, g) => n + (g.plays || 0), 0),
      server: { uptime: Math.round(process.uptime()), rssMB: Math.round(process.memoryUsage().rss / 1048576), storage: pool ? 'Postgres' : '파일(재시작하면 사라질 수 있어요)', gameMB: +(games.reduce((n, g) => n + gameSize(g), 0) / 1048576).toFixed(1), chatMsgs: Object.values(db.chat.msgs).reduce((n, l) => n + l.length, 0) } });
  }
  if (p[1] === 'admin' && p[2] === 'studio' && p[3] === 'users') { // creator accounts: list / delete (with their games and chats)
    if (!admin) return json(res, 401, { error: 'admin key required' });
    const games = Object.values(db.projects).flatMap(P => Object.values(P.games || {}));
    if (req.method === 'GET' && !p[4]) return json(res, 200, Object.values(db.projects.studio.users).sort((a, z) => z.created - a.created)
      .map(u => ({ id: u.id, name: u.name, email: u.email, created: u.created, last: u.last || 0, verified: !!u.verified, banned: !!u.banned, games: games.filter(g => g.owner === u.id).length, friends: (db.chat.friends[u.id] || []).length })));
    const tu = db.projects.studio.users[p[4]];
    if (req.method === 'GET' && tu && p[5] === 'activity') { const nm = tu.name; return json(res, 200, { log: (db.log || []).filter(e => String(e.text).includes(nm)).slice(-25).reverse(), coins: (tu.cl || []).slice(0, 15), coinTotal: tu.coins || 0, comments: Object.values(db.comments).reduce((n, l) => n + l.filter(c => c.uid === tu.id).length, 0), ratings: games.reduce((n, g) => n + ((g.rt || {})[tu.id] ? 1 : 0), 0), likes: games.reduce((n, g) => n + ((g.likes || []).includes(tu.id) ? 1 : 0), 0), invited: tu.refN || 0, joined: tu.refBy ? (SU(tu.refBy) || {}).name || '(탈퇴)' : '' }); }
    if (req.method === 'GET' && tu && !p[5]) return json(res, 200, { id: tu.id, name: tu.name, email: tu.email, created: tu.created, last: tu.last || 0, banned: !!tu.banned, muted: !!tu.muted, verified: !!tu.verified, note: tu.note || '', warns: tu.warns || [],
      friends: (db.chat.friends[tu.id] || []).length, msgs: (db.chat.msgs[tkey('admin', tu.id)] || []).length, games: games.filter(g => g.owner === tu.id).map(g => ({ ...gameInfo(g), hidden: !!g.hidden, reports: (g.reports || []).length })) });
    if (req.method === 'POST' && tu && p[5] === 'note') { const b3 = await body(req, 1e4); tu.note = clean(b3?.note, 300); save(); return json(res, 200, { ok: true }); }
    if (req.method === 'POST' && tu && (p[5] === 'warn' || p[5] === 'unwarn')) {
      if (p[5] === 'unwarn') { tu.warns = []; logEv('admin', `${tu.name} 경고 지움`); return json(res, 200, { warns: 0 }); }
      const b3 = await body(req, 1e4), why = clean(b3?.reason, 100) || '규칙을 지켜 주세요'; (tu.warns ||= []).push({ at: Date.now(), reason: why });
      post('admin', tu.id, `⚠️ 경고 ${tu.warns.length}/3: ${why}`); logEv('admin', `${tu.name} 경고 ${tu.warns.length}/3: ${why}`);
      if (tu.warns.length >= 3) { tu.banned = true; logEv('admin', `${tu.name} 경고 3번으로 자동 정지`); }
      save(); return json(res, 200, { warns: tu.warns.length, banned: !!tu.banned });
    }
    if (req.method === 'POST' && tu && (p[5] === 'verify' || p[5] === 'unverify')) { tu.verified = p[5] === 'verify'; logEv('admin', `${tu.name} ${tu.verified ? '인증 크리에이터 지정' : '인증 해제'}`); save(); return json(res, 200, { verified: !!tu.verified }); }
    if (req.method === 'POST' && tu && (p[5] === 'mute' || p[5] === 'unmute')) { tu.muted = p[5] === 'mute'; logEv('admin', `${tu.name} ${tu.muted ? '채팅·댓글 금지' : '금지 해제'}`); save(); return json(res, 200, { muted: !!tu.muted }); }
    if (req.method === 'POST' && tu && (p[5] === 'ban' || p[5] === 'unban')) { tu.banned = p[5] === 'ban'; logEv('admin', `${tu.name} 계정 ${tu.banned ? '정지' : '정지 해제'}`); return json(res, 200, { ok: true }); }
    if (req.method === 'POST' && tu && p[5] === 'password') { // temporary password for someone who forgot theirs (shown once)
      const tmp = crypto.randomBytes(4).toString('hex'); tu.salt = crypto.randomBytes(16).toString('hex'); tu.pw = await hash(tmp, tu.salt); logEv('admin', `${tu.name} 임시 비밀번호 발급`); return json(res, 200, { password: tmp });
    }
    if (req.method === 'DELETE' && p[4] && db.projects.studio.users[p[4]]) { await removeUser(p[4]); return json(res, 200, { ok: true }); }
    return json(res, 404, { error: 'not found' });
  }
  if (p[1] === 'admin' && p[2] === 'chat') return admin ? adminChat(req, res, p, actor.role === 'staff' ? actor.name : '').catch(e => { console.error(e); res.headersSent || json(res, 500, { error: 'server error' }); }) : json(res, 401, { error: 'admin key required' });
  if (p[1] === 'admin' && p[2] === 'allgames') { // every game on the server (admin only): list, hide/show, delete
    if (!admin) return json(res, 401, { error: 'admin key required' });
    const all = () => Object.values(db.projects).flatMap(P => Object.values(P.games || {}));
    if (req.method === 'GET') return json(res, 200, all().map(g => ({ ...gameInfo(g), days: days7(g), owner: g.owner, listed: !!g.listed, hidden: !!g.hidden, reports: (g.reports || []).length, rr: (g.rr || []).reduce((o, r) => (o[r] = (o[r] || 0) + 1, o), {}) })));
    const [, g] = findGame(p[3]); if (!g) return json(res, 404, { error: 'not found' });
    if (req.method === 'DELETE') { logEv('admin', `관리자가 게임 삭제: ${g.name} (${g.slug})`); await dropGame(p[3]); return json(res, 200, { ok: true }); }
    if (req.method === 'POST' && p[4] === 'preview') { const tok = crypto.randomBytes(8).toString('hex'); previews.set(tok, { slug: g.slug, exp: Date.now() + 6e5 }); return json(res, 200, { url: `/g/${g.slug}/?pv=${tok}` }); }
    if (req.method === 'POST' && (p[4] === 'approve' || p[4] === 'reject')) {
      if (p[4] === 'approve') { g.pending = false; rewardGame(g); g.listed = true; logEv('admin', `게임 승인: ${g.name}`); if (g.owner && SU(g.owner)) { post('admin', g.owner, `🎉 "${g.name}" 게임이 승인됐어요! 이제 첫 화면에 보여요.`); notify(g.owner, `🎉 "${g.name}" 게임이 승인됐어요!`); } save(); return json(res, 200, { ok: true }); }
      const b3 = await body(req, 1e4), why = clean(b3?.reason, 200); if (g.owner && SU(g.owner)) post('admin', g.owner, `😢 "${g.name}" 게임은 지금 올릴 수 없어요.${why ? ' 이유: ' + why : ''} 고쳐서 다시 올려 주세요!`);
      logEv('admin', `게임 거절: ${g.name}`); await dropGame(g.slug); return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p[4] === 'info') { const b3 = await body(req, 1e4); if (!b3 || b3.__tooBig) return json(res, 400, { error: 'invalid json' });
      if ('name' in b3) { const n = clean(b3.name, 40); if (n) g.name = n; } if ('desc' in b3) g.desc = clean(b3.desc, 120); if ('cat' in b3) g.cat = cats().includes(b3.cat) ? b3.cat : '';
      logEv('admin', `게임 정보 수정: ${g.name}`); save(); return json(res, 200, gameInfo(g)); }
    if (req.method === 'POST' && p[4] === 'resetplays') { g.plays = 0; g.pd = {}; logEv('admin', `플레이 수 초기화: ${g.name}`); save(); return json(res, 200, { ok: true }); }
    if (req.method === 'POST' && (p[4] === 'feature' || p[4] === 'unfeature')) { g.featured = p[4] === 'feature'; save(); return json(res, 200, { ok: true }); }
    if (req.method === 'POST' && (p[4] === 'hide' || p[4] === 'show')) { g.hidden = p[4] === 'hide'; if (!g.hidden) { g.reports = []; g.rr = []; } logEv('admin', `관리자가 게임 ${g.hidden ? '숨김' : '복구'}: ${g.name}`); return json(res, 200, { ok: true }); }
    return json(res, 404, { error: 'not found' });
  }
  if (p[1] === 'admin' && p[2] === 'projects') { // project management (admin only)
    if (!admin) return json(res, 401, { error: 'admin key required' });
    if (req.method === 'POST') { const nb = await body(req); if (!nb?.name) return json(res, 400, { error: 'name required' }); const np = newProject(String(nb.name).slice(0, 40)); save(); return json(res, 201, { id: np.id, name: np.name, apiKey: np.apiKey }); }
    return json(res, 200, Object.values(db.projects).filter(x => !x.id.startsWith('g-')).map(({ id, name, apiKey }) => ({ id, name, apiKey })));
  }
  const key = req.headers['x-api-key'] || u.searchParams.get('apiKey');
  const P = forced || (key ? projectByKey(key) : (admin && u.searchParams.get('project') && db.projects[u.searchParams.get('project')]) || db.projects.default);
  if (!P) return json(res, 401, { error: 'invalid api key' });
  const tok = (req.headers.authorization || '').replace('Bearer ', '');
  const user = verify(tok, P); const uid = user?.uid;
  if (p[1] === 'admin' && p[2] === 'games') return admin ? adminGames(req, res, p, P) : json(res, 401, { error: 'admin key required' });
  if (p[1] === 'files') return files(req, res, p, P, user, admin);
  const b = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await body(req) : {};
  if (b === null) return json(res, 400, { error: 'invalid json' });
  if (b.__tooBig) return json(res, 413, { error: 'request too large' });
  try {
    // --- auth ---
    if (p[1] === 'auth') {
      if (p[2] === 'signup' && req.method === 'POST') {
        const { email, password, name } = b;
        if (P.id === 'studio' && db.settings.inviteCode && String(b.code || '').trim() !== db.settings.inviteCode) return json(res, 403, { error: '초대 코드가 틀렸어요. 관리자에게 물어봐요' });
        if (P.id === 'studio' && hasBad(name)) return json(res, 400, { error: '닉네임에 쓸 수 없는 말이 들어 있어요' });
        if (!email || !password || password.length < 6) return json(res, 400, { error: 'email and password(6+) required' });
        if (Object.values(P.users).some(x => x.email === email.toLowerCase())) return json(res, 409, { error: 'email taken' });
        const id = crypto.randomUUID(), salt = crypto.randomBytes(16).toString('hex');
        const nu = { id, email: email.toLowerCase(), name: name || email.split('@')[0], salt, pw: await hash(password, salt), created: Date.now(), ...(P.id === 'studio' && b.agree ? { agreedAt: Date.now(), agreeVer: '2026-12-13' } : {}) };
        P.users[id] = nu; if (P.id === 'studio') { logEv('signup', nu.name + ' 가입'); incStat('signups');
          if (b.ref) { const inv = Object.values(P.users).find(x => x.refCode && x.refCode === String(b.ref).slice(0, 12)); // 👫 friend invite: +20 each, max 5 friends per person
            if (inv && inv.id !== id && !inv.banned && (inv.refN || 0) < 5) { inv.refN = (inv.refN || 0) + 1; nu.refBy = inv.id; const g1 = coin(id, 20, '친구 초대로 가입 🎉'), g2 = coin(inv.id, 20, nu.name + ' 초대 성공 👫'); if (g2) notify(inv.id, `👫 ${nu.name}님이 초대로 가입했어요! 코인 ${g2}개를 받았어요`); } } { const wc = Math.min(100, Math.max(0, Number(db.settings.welcomeCoins) || 0)); if (wc) coin(id, wc, '가입 선물 🎁'); } if (db.settings.welcomeMsg) post('admin', id, db.settings.welcomeMsg); } else save();
        return json(res, 201, { token: issue(P, nu), user: { id, email: nu.email, name: nu.name } });
      }
      if (p[2] === 'login' && req.method === 'POST') {
        if (limited('login:' + P.id + ':' + String(b.email || '').toLowerCase(), 8)) return json(res, 429, { error: 'too many attempts, try again in a minute' }); // per-account, so shared Wi-Fi isn't blocked
        const nu = Object.values(P.users).find(x => x.email === (b.email || '').toLowerCase());
        if (!nu || (await hash(b.password || '', nu.salt)) !== nu.pw) { if (P.id === 'studio') logEv('security', `로그인 실패: ${String(b.email || '').slice(0, 40)}`); return json(res, 401, { error: 'invalid credentials' }); }
        if (nu.banned) return json(res, 403, { error: '정지된 계정이에요' });
        return json(res, 200, { token: issue(P, nu), user: { id: nu.id, email: nu.email, name: nu.name } });
      }
      if (p[2] === 'me') return user ? json(res, 200, { id: uid, name: user.name }) : json(res, 401, { error: 'not signed in' });
    }
    // --- database ---
    if (p[1] === 'db' && p[2]) {
      const col = p[2], id = p[3], c = P.docs[col] || (P.docs[col] = {});
      if (!id && req.method === 'GET') {
        let list = Object.values(c).filter(d => allowed(P, 'read', col, d, uid, admin));
        for (const [k, v] of u.searchParams) if (!['orderBy', 'desc', 'limit'].includes(k)) list = list.filter(d => String(d[k]) === v);
        const ob = u.searchParams.get('orderBy'); if (ob) list.sort((a, z) => (a[ob] > z[ob] ? 1 : -1) * (u.searchParams.get('desc') ? -1 : 1));
        return json(res, 200, list.slice(0, +u.searchParams.get('limit') || 100));
      }
      if (!id && req.method === 'POST') {
        if (!allowed(P, 'write', col, null, uid, admin)) return json(res, 403, { error: 'forbidden' });
        const nid = crypto.randomUUID(), d = { ...b, _id: nid, _owner: uid || null, _created: Date.now(), _updated: Date.now() };
        c[nid] = d; save(); emitChange(P, col, nid, d); return json(res, 201, d);
      }
      if (id) {
        const d = c[id];
        if (req.method === 'GET') return d && allowed(P, 'read', col, d, uid, admin) ? json(res, 200, d) : json(res, d ? 403 : 404, { error: d ? 'forbidden' : 'not found' });
        if (['PUT', 'PATCH'].includes(req.method)) {
          if (d && !allowed(P, 'write', col, d, uid, admin)) return json(res, 403, { error: 'forbidden' });
          if (!d && !allowed(P, 'write', col, null, uid, admin)) return json(res, 403, { error: 'forbidden' });
          const base = d || { _id: id, _owner: uid || null, _created: Date.now() };
          const nd = { ...(req.method === 'PATCH' ? d : {}), ...b, _id: id, _owner: base._owner, _created: base._created, _updated: Date.now() };
          c[id] = nd; save(); emitChange(P, col, id, nd); return json(res, 200, nd);
        }
        if (req.method === 'DELETE') {
          if (!d) return json(res, 404, { error: 'not found' });
          if (!allowed(P, 'write', col, d, uid, admin)) return json(res, 403, { error: 'forbidden' });
          delete c[id]; save();
          for (const s of subs) if (s.P === P && s.col === col && (!s.id || s.id === id) && allowed(s.P, 'read', col, d, s.uid, s.admin)) s.ws.send(JSON.stringify({ type: 'change', col, id, doc: null }));
          return json(res, 200, { ok: true });
        }
      }
    }
    // --- leaderboards (best score kept; "order":"asc" for time-based boards) ---
    if (p[1] === 'boards' && p[2]) {
      const name = p[2], bd = P.boards[name] || (P.boards[name] = { order: 'desc', entries: {} });
      if (req.method === 'POST') {
        if (!user) return json(res, 401, { error: 'sign in required' });
        if (typeof b.score !== 'number') return json(res, 400, { error: 'score number required' });
        if (b.order) bd.order = b.order === 'asc' ? 'asc' : 'desc';
        const cur = bd.entries[uid], better = !cur || (bd.order === 'asc' ? b.score < cur.score : b.score > cur.score);
        if (better) bd.entries[uid] = { uid, name: user.name, score: b.score, at: Date.now() };
        save(); return json(res, 200, { best: bd.entries[uid].score, improved: better });
      }
      if (req.method === 'GET') {
        const top = Object.values(bd.entries).sort((a, z) => bd.order === 'asc' ? a.score - z.score : z.score - a.score)
          .slice(0, +u.searchParams.get('limit') || 10).map((e, i) => ({ rank: i + 1, ...e }));
        return json(res, 200, top);
      }
    }
    // --- admin console API ---
    if (p[1] === 'admin') {
      if (!admin) return json(res, 401, { error: 'admin key required' });
      if (p[2] === 'overview') return json(res, 200, {
        users: Object.values(P.users).map(({ id, email, name, created }) => ({ id, email, name, created })),
        collections: Object.fromEntries(Object.entries(P.docs).map(([k, v]) => [k, Object.keys(v).length])),
        boards: Object.fromEntries(Object.entries(P.boards).map(([k, v]) => [k, Object.keys(v.entries).length])),
        rules: Object.fromEntries(Object.keys({ ...P.docs, ...P.rules }).map(k => [k, rule(P, k)])),
        rooms: [...rooms].filter(([n]) => n.startsWith(P.id + ':')).map(([n, m]) => ({ name: n.slice(P.id.length + 1), players: m.size })) });
      if (p[2] === 'rules' && req.method === 'PUT') { P.rules[b.col] = { read: b.read, write: b.write }; save(); return json(res, 200, rule(P, b.col)); }
    }
    json(res, 404, { error: 'not found' });
  } catch (e) { console.error(e); json(res, 500, { error: 'server error' }); }
});

// ---------- WebSocket: subscriptions + rooms ----------
const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws, req) => {
  const u = new URL(req.url, 'http://x');
  const P = u.searchParams.get('apiKey') ? projectByKey(u.searchParams.get('apiKey')) : db.projects.default;
  if (!P) return ws.close(4401, 'invalid api key');
  if (db.settings.maintenance && !adminOf(u.searchParams.get('adminKey'))) return ws.close(4503, 'maintenance');
  const user = verify(u.searchParams.get('token'), P);
  const admin = !!adminOf(u.searchParams.get('adminKey'));
  const conn = { id: user?.uid || 'guest-' + crypto.randomBytes(4).toString('hex'), name: user?.name || u.searchParams.get('name') || 'guest', state: {}, ws };
  const mySubs = new Set(); let room = null;
  const send = o => ws.readyState === 1 && ws.send(JSON.stringify(o));
  const roster = r => [...rooms.get(r).values()].map(({ id, name, state }) => ({ id, name, state }));
  const broadcast = (r, o) => rooms.get(r)?.forEach(m => m.ws.send(JSON.stringify(o)));
  const leave = () => { if (!room) return; const m = rooms.get(room); m.delete(conn.id + ws._k);
    if (!m.size) rooms.delete(room); else broadcast(room, { type: 'room', room, event: 'leave', who: conn.id, players: roster(room) }); room = null; };
  ws._k = crypto.randomBytes(2).toString('hex');
  send({ type: 'hello', id: conn.id });
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.op === 'sub') {
      const s = { P, ws, col: m.col, id: m.id, uid: user?.uid, admin }; subs.add(s); mySubs.add(s);
      const c = P.docs[m.col] || {};
      const docs = (m.id ? [c[m.id]] : Object.values(c)).filter(d => d && allowed(P, 'read', m.col, d, s.uid, admin));
      send({ type: 'snapshot', col: m.col, id: m.id, docs });
    } else if (m.op === 'unsub') { for (const s of [...mySubs]) if (s.col === m.col && s.id === m.id) { subs.delete(s); mySubs.delete(s); } }
    else if (m.op === 'join') {
      leave(); room = P.id + ':' + String(m.room).slice(0, 40); if (!rooms.has(room)) rooms.set(room, new Map());
      const r = rooms.get(room); if (r.size >= Math.min(m.max || 16, 64)) { room = null; return send({ type: 'error', error: 'room full' }); }
      conn.state = m.state || {}; r.set(conn.id + ws._k, conn);
      broadcast(room, { type: 'room', room, event: 'join', who: conn.id, players: roster(room) });
    } else if (m.op === 'state' && room) { Object.assign(conn.state, m.data);
      broadcast(room, { type: 'room', room, event: 'state', who: conn.id, players: roster(room) });
    } else if (m.op === 'msg' && room) broadcast(room, { type: 'msg', room, from: conn.id, name: conn.name, data: m.data });
    else if (m.op === 'leave') leave();
  });
  ws.on('close', () => { leave(); for (const s of mySubs) subs.delete(s); });
});

if (require.main === module) {
  booting = true; // listen right away so the host's health check passes while the database wakes up
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`GameBase listening on http://localhost:${PORT} (loading data...)`);
    console.log('Storage: ' + (pool ? 'Postgres (persistent)' : 'JSON file ' + DATA_FILE));
  });
  ready.then(() => seedGames().catch(e => console.error('seed failed:', e.message))).then(() => { booting = false; console.log('GameBase running — data loaded'); console.log('Admin key: ' + (process.env.ADMIN_KEY ? '(from ADMIN_KEY env)' : db.adminKey)); })
    .catch(e => { console.error('startup failed:', e.message); process.exit(1); });
}
module.exports = { server, ready };
