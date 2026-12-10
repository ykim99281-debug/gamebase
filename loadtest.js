// Load test: node loadtest.js [url] [users=100]   (start server with high RATE_LIMIT/AUTH_RATE_LIMIT first)
const { WebSocket } = require('ws');
const base = process.argv[2] || 'http://localhost:3333', N = +process.argv[3] || 100, wsb = base.replace('http', 'ws');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pct = (a, p) => a.length ? a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))] : NaN;
const J = async (m, p, b, tok) => { const r = await fetch(base + '/api' + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: b && JSON.stringify(b) }); return [r.status, await r.json().catch(() => ({}))]; };
const stat = (name, a, extra = '') => console.log(`${name.padEnd(34)} n=${String(a.length).padStart(6)}  p50=${pct(a, .5).toFixed(0)}ms p95=${pct(a, .95).toFixed(0)}ms max=${Math.max(...a, 0).toFixed(0)}ms ${extra}`);
const rss = async () => (await J('GET', '/healthz'))[1];

async function mkUsers(tag) {
  const t = Date.now(), us = [];
  const lat = [];
  await Promise.all([...Array(N)].map(async (_, i) => {
    const t0 = performance.now(); const [s, r] = await J('POST', '/auth/signup', { email: `${tag}${i}@t.com`, password: 'secret1', name: `${tag}${i}` });
    lat.push(performance.now() - t0); if (s === 201) us.push({ i, tok: r.token, id: r.user.id, name: r.user.name }); else console.log('signup fail', s, r);
  }));
  stat('signup (100 concurrent)', lat, `ok=${us.length}/${N}`); return us;
}
function connect(u) {
  return new Promise((res, rej) => { const ws = new WebSocket(`${wsb}/ws?token=${u.tok}`); u.ws = ws; u.h = [];
    ws.on('message', d => { const m = JSON.parse(d); u.h.forEach(f => f(m)); }); ws.on('open', () => res(u)); ws.on('error', rej); });
}
const send = (u, o) => u.ws.send(JSON.stringify(o));

async function roomTest(us, perRoom, hz, secs) {
  const rooms = Math.ceil(us.length / perRoom), lat = []; let recv = 0, errs = 0, full = 0;
  for (const u of us) { u.room = 'r' + Math.floor(u.i / perRoom); u.h = [m => { recv++; if (m.type === 'error') full++; if (m.type === 'room' && m.event === 'state' && m.who === u.id) { const ts = m.players.find(p => p.id === u.id)?.state.ts; if (ts) lat.push(Date.now() - ts); } }]; send(u, { op: 'join', room: u.room, max: perRoom }); }
  await sleep(500); const end = Date.now() + secs * 1000, sent = { n: 0 };
  await Promise.all(us.map(async u => { while (Date.now() < end) { send(u, { op: 'state', data: { ts: Date.now() } }); sent.n++; await sleep(1000 / hz); } }));
  await sleep(1000);
  stat(`rooms: ${rooms}x${perRoom}, ${hz} updates/s each`, lat, `sent=${sent.n} received=${recv} rejected(full)=${full}`);
}
async function dbTest(us, hz, secs) {
  await fetch(base + '/api/admin/rules', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-admin-key': 'lt' }, body: JSON.stringify({ col: 'lt', read: 'public', write: 'auth' }) });
  const lat = []; let recv = 0, writeErr = 0, writes = 0;
  for (const u of us) { u.h = [m => { if (m.type === 'change' && m.doc?.by === u.i) lat.push(Date.now() - m.doc.ts); if (m.type === 'change') recv++; }]; send(u, { op: 'sub', col: 'lt' }); }
  await sleep(500); const end = Date.now() + secs * 1000; const wl = [];
  await Promise.all(us.map(async u => { while (Date.now() < end) { const t0 = performance.now(); const [s] = await J('POST', '/db/lt', { by: u.i, ts: Date.now() }, u.tok); wl.push(performance.now() - t0); s === 201 ? writes++ : writeErr++; await sleep(1000 / hz); } }));
  await sleep(1500);
  stat(`db write HTTP latency (${hz}/s each)`, wl, `writes=${writes} errors=${writeErr}`);
  stat(`db write->own realtime event`, lat, `events delivered=${recv} (100 subs x writes)`);
}
(async () => {
  console.log(`== GameBase load test: ${N} users -> ${base}`);
  const us = await mkUsers('u' + Date.now().toString(36));
  const t0 = performance.now(); await Promise.all(us.map(connect)); console.log(`websocket connect x${us.length}: ${(performance.now() - t0).toFixed(0)}ms`);
  await roomTest(us, 10, 5, 15);   // typical: 10 rooms of 10
  for (const u of us) send(u, { op: 'leave' });
  await sleep(300);
  await roomTest(us, 64, 5, 10);   // worst: 64-player rooms (cap), 36 in a 2nd room
  for (const u of us) send(u, { op: 'leave' });
  await sleep(300);
  await dbTest(us, 1, 10);
  us.forEach(u => u.ws.close()); console.log('== done'); process.exit(0);
})();
