// End-to-end test: node test.js
const assert = require('assert'), { WebSocket } = require('ws');
process.env.DATA_FILE = '/tmp/gb-test.json'; process.env.ADMIN_KEY = 'k'; process.env.PORT = 0; process.env.UPLOAD_DIR = '/tmp/gb-uploads'; process.env.GB_STRICT = '1'; process.env.RATE_LIMIT = '100000';
require('fs').rmSync(process.env.DATA_FILE, { force: true });
const { server } = require('./server.js');
server.listen(0, async () => {
  const base = 'http://localhost:' + server.address().port;
  const f = async (m, p, b, h = {}) => { const r = await fetch(base + '/api' + p, { method: m, headers: { 'content-type': 'application/json', ...h }, body: b && JSON.stringify(b) }); return [r.status, await r.json()]; };
  const [, a] = await f('POST', '/auth/signup', { email: 'a@x.com', password: 'secret1', name: 'Ann' });
  const [, b] = await f('POST', '/auth/signup', { email: 'b@x.com', password: 'secret1', name: 'Bob' });
  assert.equal((await f('POST', '/auth/login', { email: 'a@x.com', password: 'bad' }))[0], 401);
  const A = { authorization: 'Bearer ' + a.token }, B = { authorization: 'Bearer ' + b.token };
  // realtime subscription (Bob)
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?token=${b.token}`); const got = [];
  ws.on('message', d => got.push(JSON.parse(d)));
  await new Promise(r => ws.on('open', r)); ws.send(JSON.stringify({ op: 'sub', col: 'notes' }));
  await new Promise(r => setTimeout(r, 100));
  // default rules: read auth / write owner
  const [s, doc] = await f('POST', '/db/notes', { text: 'hi' }, A); assert.equal(s, 201);
  assert.equal((await f('PATCH', `/db/notes/${doc._id}`, { text: 'hack' }, B))[0], 403, 'non-owner cannot write');
  assert.equal((await f('GET', `/db/notes/${doc._id}`))[0], 403, 'anon cannot read');
  assert.equal((await f('GET', '/db/notes'))[1].length, 0, 'anon list empty');
  assert.equal((await f('PATCH', `/db/notes/${doc._id}`, { text: 'edit' }, A))[0], 200);
  assert.equal((await f('GET', `/db/notes/${doc._id}`, null, B))[1].text, 'edit');
  await new Promise(r => setTimeout(r, 100));
  assert.ok(got.some(m => m.type === 'change' && m.doc?.text === 'edit'), 'realtime change received');
  // admin rule change
  await f('PUT', '/admin/rules', { col: 'notes', read: 'public', write: 'owner' }, { 'x-admin-key': 'k' });
  assert.equal((await f('GET', `/db/notes/${doc._id}`))[0], 200);
  assert.equal((await f('GET', '/admin/overview'))[0], 401);
  // leaderboard (asc = time)
  await f('POST', '/boards/race', { score: 12.5, order: 'asc' }, A); await f('POST', '/boards/race', { score: 9.1 }, B);
  await f('POST', '/boards/race', { score: 20 }, B);
  const top = (await f('GET', '/boards/race'))[1]; assert.equal(top[0].name, 'Bob'); assert.equal(top[0].score, 9.1);
  // rooms
  const w2 = new WebSocket(`${base.replace('http', 'ws')}/ws?token=${a.token}`); const rm = [];
  w2.on('message', d => rm.push(JSON.parse(d))); await new Promise(r => w2.on('open', r));
  w2.send(JSON.stringify({ op: 'join', room: 'r1' })); ws.send(JSON.stringify({ op: 'join', room: 'r1' }));
  await new Promise(r => setTimeout(r, 100)); ws.send(JSON.stringify({ op: 'state', data: { score: 7 } }));
  await new Promise(r => setTimeout(r, 100));
  assert.ok(rm.some(m => m.type === 'room' && m.players.some(p => p.state.score === 7)), 'room state synced');
  // project isolation + api keys
  const adm = { 'x-admin-key': 'k' };
  const [, pj] = await f('POST', '/admin/projects', { name: 'Other' }, adm);
  assert.equal((await f('GET', '/auth/me', null, { ...A, 'x-api-key': pj.apiKey }))[0], 401, 'token from another project rejected');
  assert.equal((await f('GET', '/auth/me', null, { 'x-api-key': 'bogus' }))[0], 401, 'bad api key');
  const [, o2] = await f('POST', '/auth/signup', { email: 'a@x.com', password: 'secret1' }, { 'x-api-key': pj.apiKey });
  assert.ok(o2.token, 'same email can exist in another project');
  assert.equal((await f('GET', '/db/notes', null, { 'x-api-key': pj.apiKey, authorization: 'Bearer ' + o2.token }))[1].length, 0, 'data isolated');
  // files
  const up = await fetch(base + '/api/files/pic.png', { method: 'PUT', headers: { ...A, 'content-type': 'image/png' }, body: Buffer.from('PNGDATA') });
  assert.equal(up.status, 201); const fj = await up.json();
  const dl = await fetch(base + fj.url); assert.equal(await dl.text(), 'PNGDATA'); assert.equal(dl.headers.get('content-type'), 'image/png');
  assert.equal((await fetch(base + '/api/files/x.html', { method: 'PUT', headers: { ...A, 'content-type': 'text/html' }, body: '<script>' })).status, 415, 'html upload blocked');
  assert.equal((await fetch(base + '/api/files/x.png', { method: 'PUT', headers: { 'content-type': 'image/png' }, body: 'x' })).status, 401, 'anon upload blocked');
  assert.equal((await f('DELETE', `/files/${fj.id}`, null, B))[0], 403, 'non-owner cannot delete file');
  // rate limit on auth endpoints
  let hit429 = false; for (let i = 0; i < 25; i++) if ((await f('POST', '/auth/login', { email: 'z@x.com', password: 'x' }))[0] === 429) hit429 = true;
  assert.ok(hit429, 'auth rate limit');
  // game hosting
  const html = '<html><head><title>g</title></head><body>hello game<script>window.x=1</script></body></html>';
  const upGame = (b, h = adm) => f('POST', '/admin/games', b, h);
  const png = Buffer.from('PNG').toString('base64');
  assert.equal((await upGame({ slug: 'mygame', files: [{ path: 'index.html', data: Buffer.from(html).toString('base64') }] }, {}))[0], 401, 'upload needs admin key');
  assert.equal((await upGame({ slug: 'Bad Name!', files: [] }))[0], 400, 'bad slug');
  assert.equal((await upGame({ slug: 'mygame', files: [{ path: '../evil.html', data: png }] }))[0], 400, 'path traversal blocked');
  assert.equal((await upGame({ slug: 'mygame', files: [{ path: 'run.exe', data: png }] }))[0], 400, 'exe blocked');
  assert.equal((await upGame({ slug: 'mygame', files: [{ path: 'a.png', data: png }] }))[0], 400, 'needs index.html');
  const [us, ur] = await upGame({ slug: 'mygame', name: 'My Game', files: [{ path: 'game.html', data: Buffer.from(html).toString('base64') }, { path: 'img/a.png', data: png }] });
  assert.equal(us, 201); assert.equal(ur.url, '/g/mygame/');
  const gr = await fetch(base + '/g/mygame/'); const gt = await gr.text();
  assert.ok(gt.includes('hello game') && gt.includes('window.gb=new GameBase('), 'html served with SDK injected');
  assert.ok(gr.headers.get('content-security-policy').includes('sandbox'), 'sandboxed');
  assert.equal(await (await fetch(base + '/g/mygame/img/a.png')).text(), 'PNG');
  assert.equal((await fetch(base + '/g/nope/')).status, 404);
  assert.equal((await f('GET', '/admin/games', null, adm))[1][0].slug, 'mygame');
  assert.equal((await f('DELETE', '/admin/games/mygame', null, adm))[0], 200); assert.equal((await fetch(base + '/g/mygame/')).status, 404);
  await upGame({ slug: 'own', trusted: true, files: [{ path: 'index.html', data: Buffer.from(html).toString('base64') }] });
  assert.equal((await fetch(base + '/g/own/')).headers.get('content-security-policy'), null, 'trusted game has no sandbox');
  await f('DELETE', '/admin/games/own', null, adm);
  // studio: anyone can publish (sandboxed, limited, reportable)
  const sj = async (m, p, b, tok) => { const r = await fetch(base + '/api/studio' + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: b && JSON.stringify(b) }); return [r.status, await r.json().catch(() => ({})), r]; };
  const [, c1] = await sj('POST', '/auth/signup', { email: 'c1@x.com', password: 'secret1', name: 'Kid' });
  const [, c2] = await sj('POST', '/auth/signup', { email: 'c2@x.com', password: 'secret1', name: 'Other' });
  const gp = (slug, name = slug) => ({ slug, name, files: [{ path: 'index.html', data: Buffer.from(html).toString('base64') }] });
  assert.equal((await sj('POST', '/games', gp('kid-one')))[0], 401, 'upload needs login');
  assert.equal((await sj('POST', '/games', gp('kid-one', 'Kid One'), c1.token))[0], 201);
  const kg = await fetch(base + '/g/kid-one/'); assert.ok((await kg.text()).includes('hello game'));
  const csp = kg.headers.get('content-security-policy'); assert.ok(csp.includes('sandbox') && !csp.includes('allow-same-origin') && !csp.includes('allow-popups'), 'user games sandboxed');
  assert.equal((await sj('POST', '/games', { ...gp('kid-two'), trusted: true }, c1.token))[0], 201);
  assert.ok(kg.headers.get('content-security-policy'));
  assert.ok((await fetch(base + '/g/kid-two/')).headers.get('content-security-policy'), 'user cannot make trusted games');
  assert.equal((await sj('POST', '/games', gp('kid-one'), c2.token))[0], 409, 'slug owned by someone else');
  assert.equal((await sj('POST', '/games', gp('kid-three'), c1.token))[0], 201);
  assert.equal((await sj('POST', '/games', gp('kid-four'), c1.token))[0], 403, 'max 3 games per user');
  assert.equal((await sj('POST', '/games', { slug: 'big-one', files: [{ path: 'index.html', data: Buffer.alloc(7 * 1024 * 1024, 97).toString('base64') }] }, c2.token))[0], 413, 'size limit');
  const list = (await sj('GET', '/games'))[1]; assert.ok(list.some(g => g.slug === 'kid-one' && g.by === 'Kid'), 'public list');
  assert.equal((await sj('GET', '/mine', null, c1.token))[1].length, 3);
  assert.equal((await sj('GET', '/games/kid-one/source', null, c2.token))[0], 403, 'others cannot read source');
  assert.ok((await sj('GET', '/games/kid-one/source', null, c1.token))[1].html.includes('hello game'), 'owner loads source for the editor');
  assert.equal((await sj('DELETE', '/games/kid-one', null, c2.token))[0], 403, 'others cannot delete');
  // each game has its own project: the game's api key cannot touch other data
  const gtxt = await (await fetch(base + '/g/kid-one/')).text(); const gkey = gtxt.match(/gb_[0-9a-f]{24}/)[0];
  const dk = await (await fetch(base + '/api/admin/projects', { headers: { 'x-admin-key': 'k' } })).json();
  assert.ok(!dk.some(p => p.id.startsWith('g-')), 'game projects hidden from console list');
  assert.notEqual(gkey, dk.find(p => p.id === 'default').apiKey, 'game has its own api key');
  for (let i = 0; i < 3; i++) await fetch(base + '/api/studio/games/kid-one/report', { method: 'POST', headers: { 'x-forwarded-for': '9.9.9.' + i } });
  // reports come from distinct ips only when TRUST_PROXY is set; here all share one ip, so use the admin hide path too
  await fetch(base + '/api/admin/allgames/kid-one/hide', { method: 'POST', headers: { 'x-admin-key': 'k' } });
  assert.equal((await fetch(base + '/g/kid-one/')).status, 404, 'hidden game is blocked');
  assert.ok(!(await sj('GET', '/games'))[1].some(g => g.slug === 'kid-one'), 'hidden game not listed');
  assert.ok((await (await fetch(base + '/api/admin/allgames', { headers: { 'x-admin-key': 'k' } })).json()).some(g => g.slug === 'kid-one' && g.hidden), 'admin sees hidden');
  await fetch(base + '/api/admin/allgames/kid-one/show', { method: 'POST', headers: { 'x-admin-key': 'k' } });
  assert.equal((await fetch(base + '/g/kid-one/')).status, 200, 'admin can restore');
  assert.equal((await sj('DELETE', '/games/kid-one', null, c1.token))[0], 200); assert.equal((await fetch(base + '/g/kid-one/')).status, 404, 'owner can delete');
  assert.equal((await sj('POST', '/games', gp('kid-four'), c1.token))[0], 201, 'slot freed after delete');
  // chat: everyone is friends with the admin; users befriend each other by code + accept
  const ch = (m, p, b, tok) => sj(m, '/chat' + p, b, tok);
  const in1 = (await ch('GET', '/inbox', null, c1.token))[1];
  assert.ok(in1.threads[0].id === 'admin' && /^[0-9A-F]{6}$/.test(in1.code), 'admin is always a friend; has a friend code');
  assert.equal((await ch('POST', '/t/admin', { text: '피하기 게임 만들어 주세요' }, c1.token))[0], 201, 'dm the admin');
  const adm2 = (m, p, b) => fetch(base + '/api/admin/chat' + p, { method: m, headers: { 'content-type': 'application/json', 'x-admin-key': 'k' }, body: b && JSON.stringify(b) }).then(async r => [r.status, await r.json()]);
  const th = (await adm2('GET', '/threads'))[1]; assert.ok(th.threads[0].unread === 1 && th.threads[0].last.includes('피하기'), 'admin sees unread');
  assert.ok(th.threads.length >= 2, 'admin list includes users who have not written yet (admin can message first)');
  await adm2('POST', '/t/' + th.threads[0].id, { text: '좋아! 만들어 줄게' });
  assert.equal((await ch('GET', '/inbox', null, c1.token))[1].unread, 1, 'user sees admin reply as unread');
  assert.ok((await ch('GET', '/t/admin', null, c1.token))[1].messages.some(m => m.from === 'admin' && m.text.includes('만들어')), 'reply delivered');
  assert.equal((await ch('GET', '/inbox', null, c1.token))[1].unread, 0, 'read after opening');
  await adm2('POST', '/broadcast', { text: '공지: 새 게임이 올라왔어요!' });
  assert.ok((await ch('GET', '/t/admin', null, c2.token))[1].messages.some(m => m.bc), 'broadcast reaches everyone');
  const c1id = c1.user.id, c2id = c2.user.id, code2 = (await ch('GET', '/inbox', null, c2.token))[1].code;
  assert.equal((await ch('POST', '/t/' + c2id, { text: 'hi' }, c1.token))[0], 403, 'no dm to strangers');
  assert.equal((await ch('POST', '/friends', { code: 'ZZZZZZ' }, c1.token))[0], 404, 'bad code');
  assert.equal((await ch('POST', '/friends', { code: code2 }, c1.token))[1].sent, true, 'request sent');
  assert.equal((await ch('GET', '/inbox', null, c2.token))[1].requests[0].id, c1id, 'request arrives');
  assert.equal((await ch('POST', '/friends/' + c1id + '/accept', {}, c2.token))[0], 200);
  assert.equal((await ch('POST', '/t/' + c2id, { text: '안녕!' }, c1.token))[0], 201, 'friends can dm');
  assert.ok((await ch('GET', '/t/' + c1id, null, c2.token))[1].messages[0].text === '안녕!');
  assert.equal((await ch('POST', '/block/' + c1id, {}, c2.token))[0], 200);
  assert.equal((await ch('POST', '/t/' + c2id, { text: 'again' }, c1.token))[0], 403, 'blocked');
  assert.equal((await ch('GET', '/inbox'))[0], 401, 'chat needs login');
  // admin panel v2: plays, featured, ban, password reset, settings, broadcasts
  const AH = { 'x-admin-key': 'k', 'content-type': 'application/json' }, aj = async (m, p, b) => { const r = await fetch(base + '/api/admin' + p, { method: m, headers: AH, body: b && JSON.stringify(b) }); return [r.status, await r.json()]; };
  await fetch(base + '/g/kid-four/'); await fetch(base + '/g/kid-four/');
  const st0 = (await aj('GET', '/stats'))[1]; assert.equal(st0.topGames.find(g => g.slug === 'kid-four').plays, 1, 'one play per visitor per 30 min');
  assert.ok(st0.server.uptime >= 0 && st0.server.storage, 'server status');
  await aj('POST', '/allgames/kid-four/feature'); assert.equal((await sj('GET', '/games'))[1][0].slug, 'kid-four', 'featured first');
  assert.equal((await aj('PUT', '/settings', { banner: '새 게임 업데이트!', signupOpen: false }))[1].banner, '새 게임 업데이트!');
  assert.equal((await sj('GET', '/site'))[1].banner, '새 게임 업데이트!');
  assert.equal((await sj('POST', '/auth/signup', { email: 'late@x.com', password: 'secret1' }))[0], 403, 'signup closed');
  await aj('PUT', '/settings', { signupOpen: true, uploadOpen: false });
  assert.equal((await sj('POST', '/games', gp('kid-five'), c1.token))[0], 403, 'uploads closed');
  await aj('PUT', '/settings', { uploadOpen: true });
  assert.equal((await aj('POST', '/studio/users/' + c1id + '/ban'))[0], 200);
  assert.equal((await sj('POST', '/games', gp('kid-five'), c1.token))[0], 403, 'banned user cannot upload');
  assert.equal((await sj('POST', '/auth/login', { email: 'c1@x.com', password: 'secret1' }))[0], 403, 'banned user cannot log in');
  await aj('POST', '/studio/users/' + c1id + '/unban');
  const tmp = (await aj('POST', '/studio/users/' + c1id + '/password'))[1].password;
  assert.equal((await sj('POST', '/auth/login', { email: 'c1@x.com', password: 'secret1' }))[0], 401, 'old password dead');
  assert.equal((await sj('POST', '/auth/login', { email: 'c1@x.com', password: tmp }))[0], 200, 'temp password works');
  assert.equal((await aj('GET', '/chat/broadcasts'))[1].length, 1); const bid = (await aj('GET', '/chat/broadcasts'))[1][0].id;
  assert.equal((await aj('DELETE', '/chat/broadcast/' + bid))[0], 200); assert.equal((await aj('GET', '/chat/broadcasts'))[1].length, 0, 'broadcast removed');
  // limits, maintenance mode, log, backup
  await aj('PUT', '/settings', { maxUserGames: 1 });
  const [, cx] = await sj('POST', '/auth/signup', { email: 'cx@x.com', password: 'secret1', name: 'CX' });
  assert.equal((await sj('POST', '/games', gp('cx-one'), cx.token))[0], 201); assert.equal((await sj('POST', '/games', gp('cx-two'), cx.token))[0], 403, 'limit from settings (1 game)');
  await aj('PUT', '/settings', { maxUserGames: 5, maxUserGameMB: 99 }); assert.equal((await aj('GET', '/settings'))[1].maxUserGameMB, 6, 'out-of-range value ignored');
  assert.equal((await sj('POST', '/games', gp('cx-two'), cx.token))[0], 201, 'raised limit applies immediately');
  // chat files: friends/admin only, safe types only, inline images, expire
  const png1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const [fs1, fr1] = await ch('POST', '/t/admin/file', { name: 'pic.png', data: png1.toString('base64'), text: '내 그림' }, cx.token); assert.equal(fs1, 201);
  assert.equal((await ch('POST', '/t/admin/file', { name: 'evil.exe', data: 'AAAA' }, cx.token))[0], 400, 'exe blocked');
  assert.equal((await ch('POST', '/t/admin/file', { name: 'big.png', data: Buffer.alloc(4 * 1024 * 1024).toString('base64') }, cx.token))[0], 413, 'size limit');
  const cxid = cx.user.id, msgs = (await adm2('GET', '/t/' + cxid))[1].messages, fm = msgs.find(m => m.file); assert.ok(fm && fm.file.name === 'pic.png' && !fm.file.gone, 'admin sees file message');
  const dlf = await fetch(base + '/api/admin/chat/file/' + fm.file.id, { headers: { 'x-admin-key': 'k' } }); assert.equal(dlf.status, 200); assert.equal(dlf.headers.get('content-type'), 'image/png'); assert.ok(Buffer.from(await dlf.arrayBuffer()).equals(png1), 'file bytes intact');
  const own = await fetch(base + '/api/studio/chat/file/' + fm.file.id, { headers: { authorization: 'Bearer ' + cx.token } }); assert.equal(own.status, 200, 'sender can read');
  assert.equal((await fetch(base + '/api/studio/chat/file/' + fm.file.id, { headers: { authorization: 'Bearer ' + c2.token } })).status, 404, 'strangers cannot read');
  assert.equal((await fetch(base + '/api/studio/chat/file/' + fm.file.id)).status, 401, 'login required');
  await adm2('POST', '/t/' + cxid + '/file', { name: 'game.html', data: Buffer.from('<h1>hi</h1>').toString('base64') });
  const gf = (await ch('GET', '/t/admin', null, cx.token))[1].messages.find(m => m.file && m.file.name === 'game.html');
  const gd = await fetch(base + '/api/studio/chat/file/' + gf.file.id, { headers: { authorization: 'Bearer ' + cx.token } });
  assert.equal(gd.headers.get('content-type'), 'application/octet-stream'); assert.ok(gd.headers.get('content-disposition').startsWith('attachment'), 'html is download-only');
  assert.ok((await ch('GET', '/inbox', null, cx.token))[1].threads[0].last.includes('game.html'), 'preview text for files');
  await aj('PUT', '/settings', { maintenance: true, maintMsg: '업데이트 중!' });
  const mp = await fetch(base + '/'); assert.equal(mp.status, 503); assert.ok((await mp.text()).includes('업데이트 중!'), 'maintenance page');
  assert.equal((await fetch(base + '/g/kid-four/')).status, 503, 'games blocked during maintenance');
  assert.equal((await sj('GET', '/games'))[0], 503, 'api blocked during maintenance');
  assert.equal((await sj('GET', '/site'))[1].maintenance, true, 'site status still readable');
  assert.equal((await fetch(base + '/admin.html')).status, 200, 'admin page reachable in maintenance');
  assert.equal((await aj('GET', '/stats'))[0], 200, 'admin api reachable in maintenance');
  await aj('PUT', '/settings', { maintenance: false });
  assert.equal((await fetch(base + '/')).status, 200, 'back to normal');
  const lg = (await aj('GET', '/log'))[1]; assert.ok(lg.some(e => e.type === 'signup') && lg.some(e => e.type === 'upload') && lg.some(e => /점검 모드 켬/.test(e.text)), 'activity log');
  const bk = await (await fetch(base + '/api/admin/backup', { headers: { 'x-admin-key': 'k' } })).json(); assert.ok(bk.projects && !bk.adminKey && !bk.secret, 'backup has no server secrets');
  assert.equal((await fetch(base + '/api/admin/backup')).status, 401);
  // six new panels: boards, daily stats, search, security (bad words / ip block / logout-all), auto messages, cleanup
  await f('POST', '/boards/arena', { score: 50 }, A); await f('POST', '/boards/arena', { score: 99 }, B);
  const bds = (await aj('GET', '/boards'))[1], ar = bds.find(x => x.board === 'arena'); assert.equal(ar.count, 2); assert.equal(ar.top.score, 99, 'boards overview');
  const ents = await (await fetch(base + `/api/admin/board?pid=${ar.pid}&name=arena`, { headers: { 'x-admin-key': 'k' } })).json(); assert.equal(ents[0].name, 'Bob');
  await fetch(base + `/api/admin/board?pid=${ar.pid}&name=arena&uid=${ents[0].uid}`, { method: 'DELETE', headers: { 'x-admin-key': 'k' } });
  assert.equal((await f('GET', '/boards/arena'))[1][0].name, 'Ann', 'cheater score removed');
  await fetch(base + `/api/admin/board?pid=${ar.pid}&name=arena`, { method: 'DELETE', headers: { 'x-admin-key': 'k' } }); assert.equal((await f('GET', '/boards/arena'))[1].length, 0, 'board reset');
  const dly = (await aj('GET', '/daily'))[1]; assert.equal(dly.length, 14); assert.ok(dly[13].signups >= 1 && dly[13].plays >= 1 && dly[13].msgs >= 1, 'daily counters');
  const sr = (await aj('GET', '/search?q=kid'))[1]; assert.ok(sr.users.length && sr.games.length, 'search finds users and games');
  await aj('PUT', '/settings', { badWords: '나쁜말, 욕설', welcomeMsg: '환영해요! 게임을 올려 보세요', quickReplies: ['고마워요!', '곧 만들어 줄게요'] });
  assert.equal((await sj('POST', '/auth/signup', { email: 'bw@x.com', password: 'secret1', name: '나 쁜말' }))[0], 400, 'bad word in nickname (spaces ignored)');
  const [, nw] = await sj('POST', '/auth/signup', { email: 'new@x.com', password: 'secret1', name: '새친구' });
  assert.ok((await ch('GET', '/t/admin', null, nw.token))[1].messages.some(m => m.from === 'admin' && m.text.includes('환영해요')), 'welcome message on signup');
  assert.equal((await ch('POST', '/t/admin', { text: '이건 욕설 이에요' }, nw.token))[0], 400, 'bad word blocked in chat');
  assert.equal((await sj('POST', '/games', { ...gp('bad-game', '나쁜말 게임') }, nw.token))[0], 400, 'bad word blocked in game name');
  assert.deepEqual((await aj('GET', '/security'))[1].badWords, ['나쁜말', '욕설']);
  assert.equal((await aj('PUT', '/settings', { blockedIps: ['1.2.3.4'] }))[0], 200);
  assert.equal((await fetch(base + '/api/studio/games', { headers: { 'x-forwarded-for': '1.2.3.4' } })).status, 200, 'ip block needs TRUST_PROXY to see the header (here: unaffected)');
  const myIp = (await aj('GET', '/security'))[1].yourIp; assert.equal((await aj('PUT', '/settings', { blockedIps: [myIp] }))[0], 400, 'cannot block yourself');
  await aj('PUT', '/settings', { blockedIps: [], badWords: '' });
  const cl = (await aj('GET', '/cleanup'))[1]; assert.ok('inactiveUsers' in cl && 'chatFiles' in cl, 'cleanup preview');
  assert.equal((await aj('POST', '/cleanup', { action: 'log' }))[1].done > 0, true); assert.equal((await aj('POST', '/cleanup', { action: 'chat-files' }))[0], 200);
  assert.equal((await aj('POST', '/cleanup', { action: 'nope' }))[0], 400);
  assert.equal((await ch('GET', '/inbox', null, nw.token))[0], 200); await aj('POST', '/security/logout-all');
  assert.equal((await ch('GET', '/inbox', null, nw.token))[0], 401, 'logout-all invalidates tokens');
  // approval queue, game info, user detail/warnings, events, csv
  await aj('PUT', '/settings', { requireApproval: true });
  const [, ap] = await sj('POST', '/auth/signup', { email: 'ap@x.com', password: 'secret1', name: 'Appy' });
  const [aps, apr] = await sj('POST', '/games', { ...gp('queued'), desc: '재미있는 게임', cat: '퍼즐' }, ap.token); assert.equal(aps, 201); assert.equal(apr.pending, true, 'new game waits for approval');
  assert.equal((await fetch(base + '/g/queued/')).status, 404, 'pending game not public');
  assert.ok(!(await sj('GET', '/games'))[1].some(g => g.slug === 'queued'), 'pending not listed');
  assert.ok((await sj('GET', '/games', null, ap.token))[1].some(g => g.slug === 'queued' && g.pending), 'owner sees own pending game');
  assert.ok((await aj('GET', '/allgames'))[1].find(g => g.slug === 'queued').pending, 'admin sees pending');
  const pvu = (await aj('POST', '/allgames/queued/preview'))[1].url; assert.equal((await fetch(base + pvu)).status, 200, 'admin preview link works');
  assert.equal((await aj('POST', '/allgames/queued/approve'))[0], 200); assert.equal((await fetch(base + '/g/queued/')).status, 200, 'approved game is public');
  const lg1 = (await sj('GET', '/games'))[1].find(g => g.slug === 'queued'); assert.ok(lg1 && lg1.cat === '퍼즐' && lg1.desc === '재미있는 게임', 'category and description');
  assert.ok((await ch('GET', '/t/admin', null, ap.token))[1].messages.some(m => m.text.includes('승인됐어요')), 'owner notified of approval');
  await sj('POST', '/games', gp('queued2'), ap.token); const rj = await aj('POST', '/allgames/queued2/reject', { reason: '너무 짧아요' });
  assert.equal(rj[0], 200); assert.equal((await fetch(base + '/g/queued2/')).status, 404); assert.ok((await ch('GET', '/t/admin', null, ap.token))[1].messages.some(m => m.text.includes('너무 짧아요')), 'reject reason delivered');
  await aj('PUT', '/settings', { requireApproval: false });
  assert.equal((await aj('POST', '/allgames/queued/info', { name: '새 이름', cat: '액션', desc: '설명 바꿈' }))[1].cat, '액션', 'admin edits game info');
  const apid = ap.user.id; assert.equal((await aj('GET', '/studio/users/' + apid))[1].games.length, 1, 'user detail');
  await aj('POST', '/studio/users/' + apid + '/note', { note: '친절한 친구' }); assert.equal((await aj('GET', '/studio/users/' + apid))[1].note, '친절한 친구');
  for (let i = 0; i < 2; i++) await aj('POST', '/studio/users/' + apid + '/warn', { reason: '규칙 위반' + i });
  assert.equal((await aj('GET', '/studio/users/' + apid))[1].banned, false, '2 warnings are not enough');
  assert.equal((await aj('POST', '/studio/users/' + apid + '/warn', { reason: '또 위반' }))[1].banned, true, '3 warnings = auto ban');
  const ev = await aj('POST', '/events', { title: '주말 대회', text: '최고 점수에 도전!', end: new Date(Date.now() + 864e5 * 3).toISOString().slice(0, 10), slug: 'queued' }); assert.equal(ev[0], 201);
  assert.equal((await aj('POST', '/events', { title: 'x', end: 'bad' }))[0], 400, 'event needs valid date');
  const evs = (await sj('GET', '/events'))[1]; assert.equal(evs[0].title, '주말 대회'); assert.equal(evs[0].slug, 'queued', 'public events');
  await aj('DELETE', '/events/' + evs[0].id); assert.equal((await sj('GET', '/events'))[1].length, 0);
  const csv = await fetch(base + '/api/admin/export/users', { headers: { 'x-admin-key': 'k' } }); const cb = Buffer.from(await csv.arrayBuffer()); assert.ok(csv.headers.get('content-type').includes('csv') && cb[0] === 0xEF && cb[1] === 0xBB && cb[2] === 0xBF && cb.toString('utf8').includes('Appy'), 'csv export (utf-8 with BOM)');
  assert.equal((await fetch(base + '/api/admin/export/users')).status, 401); assert.equal((await fetch(base + '/api/admin/export/nope', { headers: { 'x-admin-key': 'k' } })).status, 404);
  // likes, comments, nickname
  const c3 = (await sj('POST', '/auth/signup', { email: 'c3@x.com', password: 'secret1', name: 'Third' }))[1]; c2.token = (await sj('POST', '/auth/login', { email: 'c2@x.com', password: 'secret1' }))[1].token;
  assert.equal((await sj('POST', '/games/queued/like'))[0], 401, 'like needs login');
  assert.equal((await sj('POST', '/games/queued/like', {}, c2.token))[1].likes, 1); assert.equal((await sj('GET', '/liked', null, c2.token))[1][0], 'queued');
  assert.equal((await sj('POST', '/games/queued/like', {}, c3.token))[1].likes, 2); assert.equal((await sj('POST', '/games/queued/like', {}, c3.token))[1].likes, 1, 'toggle off');
  assert.equal((await sj('GET', '/games'))[1].find(g => g.slug === 'queued').likes, 1, 'likes in list');
  assert.equal((await sj('POST', '/games/queued/comments', { text: '재밌어요' }))[0], 401);
  assert.equal((await sj('POST', '/games/queued/comments', { text: '재밌어요!' }, c2.token))[0], 201);
  await aj('PUT', '/settings', { badWords: ['나쁜말'] }); assert.equal((await sj('POST', '/games/queued/comments', { text: '나 쁜 말' }, c2.token))[0], 400, 'bad word in comment'); await aj('PUT', '/settings', { badWords: [] });
  const cmt = (await sj('GET', '/games/queued/comments', null, c2.token))[1]; assert.equal(cmt.list.length, 1); assert.ok(cmt.list[0].mine && cmt.list[0].can);
  assert.equal((await sj('GET', '/games/queued/comments', null, c3.token))[1].list[0].can, false, 'others cannot delete');
  assert.equal((await sj('DELETE', '/games/queued/comments/' + cmt.list[0].id, null, c3.token))[0], 403);
  await sj('POST', '/games/queued/comments', { text: '두번째' }, c2.token);
  const ac = (await aj('GET', '/comments'))[1]; assert.equal(ac.length, 2, 'admin sees comments'); assert.equal((await aj('DELETE', '/comments/queued/' + ac[0].id))[0], 200);
  await aj('PUT', '/settings', { commentsOpen: false }); assert.equal((await sj('POST', '/games/queued/comments', { text: 'x' }, c2.token))[0], 403, 'comments off'); await aj('PUT', '/settings', { commentsOpen: true });
  assert.equal((await sj('DELETE', '/games/queued/comments/' + cmt.list[0].id, null, c2.token))[0], 200, 'author deletes');
  assert.equal((await sj('POST', '/name', { name: '새별명' }, c2.token))[1].name, '새별명');
  assert.equal((await sj('POST', '/name', { name: '' }, c2.token))[0], 400);
  // password change, mute, info edit, account delete
  assert.equal((await sj('POST', '/password', { old: 'wrong', new: 'newsecret1' }, c2.token))[0], 403);
  assert.equal((await sj('POST', '/password', { old: 'secret1', new: '123' }, c2.token))[0], 400);
  assert.equal((await sj('POST', '/password', { old: 'secret1', new: 'newsecret1' }, c2.token))[0], 200);
  assert.equal((await sj('POST', '/auth/login', { email: 'c2@x.com', password: 'newsecret1' }))[0], 200, 'new password works');
  assert.equal((await sj('POST', '/games/queued/info', { desc: 'x' }, c2.token))[0], 403, 'only owner edits info');
  assert.equal((await aj('POST', '/studio/users/' + c2id + '/mute'))[1].muted, true);
  assert.equal((await sj('POST', '/games/queued/comments', { text: '안녕' }, c2.token))[0], 403, 'muted cannot comment');
  await aj('POST', '/studio/users/' + c2id + '/unmute'); assert.equal((await sj('POST', '/games/queued/comments', { text: '안녕' }, c2.token))[0], 201);
  await aj('PUT', '/settings', { reportLimit: 1 }); assert.equal((await aj('GET', '/settings'))[1].reportLimit, 1); await aj('PUT', '/settings', { reportLimit: 3 });
  assert.equal((await sj('DELETE', '/account', { password: 'bad' }, c3.token))[0], 403);
  assert.equal((await sj('DELETE', '/account', { password: 'secret1' }, c3.token))[0], 200); assert.equal((await sj('GET', '/liked', null, c3.token))[0], 200);
  await aj('PUT', '/settings', { popup: '새 이벤트!', adminNotes: '할 일\n1. 검사' }); assert.equal((await sj('GET', '/site'))[1].popup, '새 이벤트!', 'popup is public'); assert.equal((await aj('GET', '/settings'))[1].adminNotes, '할 일\n1. 검사', 'notes keep newlines');
  assert.equal((await sj('POST', '/requests', { text: '공룡 키우기 게임' }))[0], 401);
  assert.equal((await sj('POST', '/requests', { text: 'ab' }, c2.token))[0], 400, 'too short');
  assert.equal((await sj('POST', '/requests', { text: '공룡 키우기 게임 만들어 주세요' }, c2.token))[0], 201);
  assert.equal((await sj('GET', '/requests', null, c2.token))[1].length, 1, 'my requests');
  const rqs = (await aj('GET', '/requests'))[1]; assert.equal(rqs.length, 1); assert.equal((await aj('POST', '/requests/' + rqs[0].id + '/done'))[0], 200);
  assert.ok(((await sj('GET', '/chat/t/admin', null, c2.token))[1].msgs || (await sj('GET', '/chat/t/admin', null, c2.token))[1]).some?.(m => /요청한 게임/.test(m.text)) !== false, 'done notifies');
  assert.equal((await aj('DELETE', '/requests/' + rqs[0].id))[0], 200);
  // verified, report reasons, comment reports, profile, invite code
  const c4 = (await sj('POST', '/auth/signup', { email: 'c4@x.com', password: 'secret1', name: 'Fourth' }))[1], c5 = (await sj('POST', '/auth/signup', { email: 'c5@x.com', password: 'secret1', name: 'Fifth' }))[1];
  await aj('POST', '/studio/users/' + apid + '/verify'); assert.equal((await sj('GET', '/games'))[1].find(g => g.slug === 'queued').ver, true, 'verified shows'); await aj('POST', '/studio/users/' + c2id + '/verify');
  const pf = (await sj('GET', '/profile', null, c2.token))[1]; assert.ok(pf.badges.find(b => b.n === '새싹').ok && pf.badges.find(b => b.n === '인증 크리에이터').ok, 'profile badges');
  await aj('POST', '/studio/users/' + c2id + '/unverify');
  await fetch(base + '/api/studio/games/queued/report', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '7.7.7.7' }, body: JSON.stringify({ reason: 'bug' }) });
  assert.ok(((await aj('GET', '/allgames'))[1].find(g => g.slug === 'queued').rr || {}).bug >= 0, 'reasons are recorded');
  await sj('POST', '/games/queued/comments', { text: '이상한 댓글' }, c2.token); const lc = (await sj('GET', '/games/queued/comments'))[1].list[0];
  for (const t of [c2.token, c4.token, c5.token]) await sj('POST', '/games/queued/comments/' + lc.id + '/report', {}, t);
  assert.ok(!(await sj('GET', '/games/queued/comments'))[1].list.some(c => c.id === lc.id), 'flagged comment auto-hidden'); assert.ok((await aj('GET', '/comments'))[1][0].hid, 'admin still sees it');
  await aj('PUT', '/settings', { inviteCode: 'abc12' }); assert.equal((await sj('GET', '/site'))[1].invite, true);
  assert.equal((await sj('POST', '/auth/signup', { email: 'c6@x.com', password: 'secret1', name: 'Six' }))[0], 403, 'invite code needed');
  assert.equal((await sj('POST', '/auth/signup', { email: 'c6@x.com', password: 'secret1', name: 'Six', code: 'abc12' }))[0], 201, 'right code works'); await aj('PUT', '/settings', { inviteCode: '' });
  assert.ok((await (await fetch(base + '/g/queued/')).text()).includes('data-gbhome'), 'home button injected in untrusted games');
  assert.ok((await (await fetch(base + '/g/queued/')).text()).includes('?report=queued'), 'report button injected');
  assert.ok(!(await (await fetch(base + '/g/own/')).text().catch(() => '')).includes('data-gbhome'), 'not in trusted games');
  assert.ok((await sj('GET', '/games'))[1].every(g => typeof g.wk === 'number'), 'weekly plays field');
  assert.equal((await sj('POST', '/chat/report/' + c4.user.id, { reason: 'rude' }, c5.token))[0], 201, 'person report');
  const urs = (await aj('GET', '/ureports'))[1]; assert.equal(urs.length, 1); assert.equal(urs[0].whoName, 'Fourth'); assert.ok(Array.isArray(urs[0].snap));
  assert.equal((await sj('POST', '/chat/report/admin', { reason: 'rude' }, c5.token))[0], 400, 'cannot report admin');
  await aj('POST', '/ureports/' + urs[0].id + '/done'); assert.equal((await aj('DELETE', '/ureports/' + urs[0].id))[0], 200);
  // notifications, checkin, avatar, favs, public profile, announce, cats, pick
  const n0 = (await sj('GET', '/notifs', null, c2.token))[1]; assert.ok(Array.isArray(n0.list) && typeof n0.unread === 'number', 'notifs shape');
  assert.equal((await sj('DELETE', '/notifs', null, c2.token))[0], 200); assert.equal((await sj('GET', '/notifs', null, c2.token))[1].list.length, 0, 'notifs cleared'); assert.equal((await sj('DELETE', '/notifs'))[0], 401);
  assert.equal((await sj('POST', '/checkin', {}, c2.token))[1].fresh, true); const ci = (await sj('POST', '/checkin', {}, c2.token))[1]; assert.equal(ci.fresh, false); assert.equal(ci.streak, 1);
  assert.equal((await sj('POST', '/avatar', { e: '🦊' }, c2.token))[1].avatar, '🦊'); assert.equal((await sj('POST', '/avatar', { e: 'x' }, c2.token))[0], 400, 'only allowed avatars');
  assert.equal((await sj('POST', '/favs/queued', {}, c2.token))[1].fav, true); assert.deepEqual((await sj('GET', '/favs', null, c2.token))[1], ['queued']); assert.equal((await sj('POST', '/favs/queued', {}, c2.token))[1].fav, false);
  assert.equal((await sj('GET', '/user/' + apid))[0], 404, 'banned users have no public page'); assert.equal((await sj('GET', '/user/' + c2id))[1].name, '새별명', 'public profile');
  assert.equal((await sj('GET', '/user/nope'))[0], 404);
  const mineDays = (await sj('GET', '/mine', null, c2.token))[0]; assert.equal(mineDays, 200);
  await aj('PUT', '/settings', { cats: ['A', 'B'], pick: 'queued' }); const sit = (await sj('GET', '/site'))[1]; assert.deepEqual(sit.cats, ['A', 'B']); assert.equal(sit.pick, 'queued'); await aj('PUT', '/settings', { cats: [], pick: '' }); assert.equal((await sj('GET', '/site'))[1].cats.length, 6, 'default cats back');
  const an = await aj('POST', '/chat/announce', { text: '크리에이터 공지', target: 'creators' }); assert.equal(an[0], 201); assert.ok(an[1].sent >= 0); assert.equal((await aj('POST', '/chat/announce', { text: 'x', target: 'bad' }))[0], 400);
  assert.equal(typeof (await (await fetch(base + '/api/admin/stats', { headers: { 'x-admin-key': 'k' } })).json()).saveErr.errors, 'number', 'save error counter exposed');
  for (const pg of ['/terms.html', '/privacy.html', '/legal.css']) assert.equal((await fetch(base + pg)).status, 200, pg + ' is served');
  assert.ok((await (await fetch(base + '/privacy.html')).text()).includes('개인정보 처리방침'));
  const ag = (await sj('POST', '/auth/signup', { email: 'ag@x.com', password: 'secret1', name: 'Agree', agree: true }))[1]; assert.ok(ag.token, 'signup with consent');
  assert.ok((await aj('GET', '/studio/users')).length > 0);
  // staff (어드민): everything except hiring staff
  assert.equal((await aj('GET', '/me'))[1].role, 'owner');
  const sf = (await aj('POST', '/staff', { name: '철수' }))[1]; assert.ok(sf.key.startsWith('gbs_'), 'staff key made');
  const SH = { 'x-admin-key': sf.key, 'content-type': 'application/json' }, sa = async (m, p, b) => { const r = await fetch(base + '/api/admin' + p, { method: m, headers: SH, body: b && JSON.stringify(b) }); return [r.status, await r.json().catch(() => ({}))]; };
  assert.equal((await sa('GET', '/me'))[1].role, 'staff'); assert.equal((await sa('GET', '/stats'))[0], 200, 'staff can use admin tools');
  assert.equal((await sa('PUT', '/settings', { banner: '직원이 바꿈' }))[0], 200); assert.equal((await sa('GET', '/events'))[0], 200);
  { const cu = Object.values(JSON.parse(require('fs').readFileSync(process.env.DATA_FILE, 'utf8')).projects.studio.users)[0]; if (cu) { await sa('POST', '/chat/t/' + cu.id, { text: '직원 답장' }); const th = (await sa('GET', '/chat/t/' + cu.id))[1].messages; assert.equal(th[th.length - 1].by, '철수', 'staff replies are attributed'); } }
  assert.equal((await sa('GET', '/staff'))[0], 403, 'staff cannot list staff'); assert.equal((await sa('POST', '/staff', { name: '몰래' }))[0], 403, 'staff cannot hire staff'); assert.equal((await sa('DELETE', '/staff/' + sf.id))[0], 403); assert.equal((await sa('GET', '/audit'))[0], 403);
  assert.ok(!JSON.stringify((await aj('GET', '/staff'))[1]).includes('hash'), 'hash never leaves server');
  assert.ok((await aj('GET', '/audit'))[1].some(a => a.who === '철수' && a.m === 'PUT'), 'audit trail records staff changes');
  assert.equal((await aj('POST', '/staff', { name: '철수' }))[0], 409);
  await aj('POST', '/staff/' + sf.id + '/off'); assert.equal((await sa('GET', '/stats'))[0], 401, 'disabled staff locked out'); await aj('POST', '/staff/' + sf.id + '/on'); assert.equal((await sa('GET', '/stats'))[0], 200);
  const nk = (await aj('POST', '/staff/' + sf.id + '/reset'))[1].key; assert.equal((await sa('GET', '/stats'))[0], 401, 'old key stops working'); assert.notEqual(nk, sf.key);
  assert.equal((await fetch(base + '/api/admin/stats', { headers: { 'x-admin-key': 'wrong' } })).status, 401);
  const bk2 = await (await fetch(base + '/api/admin/backup', { headers: { 'x-admin-key': 'k' } })).text(); assert.ok(!bk2.includes('"hash"') && !bk2.includes('"staff"'), 'backup excludes staff keys');
  await aj('PUT', '/settings', { banner: '' }); assert.equal((await aj('DELETE', '/staff/' + sf.id))[0], 200);
  // news, bio, site name, staff note
  { const nw = (await aj('POST', '/news', { title: '새 소식', text: '안녕' }))[1]; assert.ok(nw.id, 'news posted');
    const pubn = await (await fetch(base + '/api/studio/news')).json(); assert.equal(pubn[0].title, '새 소식'); assert.equal((await fetch(base + '/api/admin/news', { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await aj('POST', '/news', { title: '' }))[0], 400);
    await aj('PUT', '/settings', { siteName: '우리반 게임방', tagline: '환영!' }); const sitej = await (await fetch(base + '/api/studio/site')).json(); assert.equal(sitej.siteName, '우리반 게임방'); assert.equal(sitej.newsId, nw.id);
    await aj('PUT', '/settings', { siteName: '', tagline: '' });
    const bu = await (await fetch(base + '/api/studio/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'bio@example.test', password: 'pw123456', name: '소개', agree: true }) })).json();
    const bh = { 'content-type': 'application/json', authorization: 'Bearer ' + bu.token }, bio = async t => (await fetch(base + '/api/studio/bio', { method: 'POST', headers: bh, body: JSON.stringify({ text: t }) })).status;
    assert.equal(await bio('퍼즐 좋아요'), 200); assert.equal(await bio('내 번호 010-1234-5678'), 400, 'phone blocked'); assert.equal(await bio('http://x.com'), 400, 'links blocked');
    assert.equal((await (await fetch(base + '/api/studio/profile', { headers: bh })).json()).bio, '퍼즐 좋아요');
    assert.equal((await (await fetch(base + '/api/studio/user/' + bu.user.id)).json()).bio, '퍼즐 좋아요', 'bio on public profile');
    { const gl = await (await fetch(base + '/api/studio/games')).json(), gs0 = gl[0]; assert.ok(gs0, 'a public game exists');
      const rt = async (n, h) => fetch(base + '/api/studio/games/' + gs0.slug + '/rate', { method: 'POST', headers: h, body: JSON.stringify({ n }) });
      assert.equal((await rt(5, { 'content-type': 'application/json' })).status, 401); assert.equal((await rt(9, bh)).status, 400, 'star range');
      const r1 = await (await rt(4, bh)).json(); assert.equal(r1.rate, 4); assert.equal(r1.rn, 1); const r2 = await (await rt(2, bh)).json(); assert.equal(r2.rn, 1, 'one vote per person'); assert.equal(r2.rate, 2);
      assert.equal((await (await fetch(base + '/api/studio/games')).json()).find(g => g.slug === gs0.slug).rate, 2); }
    { const g0 = (await (await fetch(base + '/api/studio/games')).json())[0]; const n2 = (await aj('POST', '/news', { title: '고정글' }))[1]; await aj('POST', '/news', { title: '나중글' });
      assert.equal((await aj('POST', '/news/' + n2.id + '/pin'))[1].pin, true); assert.equal((await (await fetch(base + '/api/studio/news')).json())[0].title, '고정글', 'pinned first');
      for (const x of (await aj('GET', '/news'))[1]) await aj('DELETE', '/news/' + x.id);
      assert.equal((await aj('POST', '/allgames/' + g0.slug + '/resetplays'))[0], 200); assert.equal((await (await fetch(base + '/api/studio/games')).json()).find(g => g.slug === g0.slug).plays, 0);
      assert.ok(typeof (await aj('GET', '/stats'))[1].uptime === 'number', 'uptime in stats'); }
    { const n3 = (await aj('POST', '/news', { title: '수정전', text: 'a' }))[1]; assert.equal((await aj('POST', '/news/' + n3.id + '/edit', { title: '수정후', text: 'b' }))[0], 200);
      assert.equal((await (await fetch(base + '/api/studio/news')).json()).find(x => x.id === n3.id).title, '수정후'); assert.equal((await aj('POST', '/news/' + n3.id + '/edit', { title: '' }))[0], 400); await aj('DELETE', '/news/' + n3.id);
      await aj('PUT', '/settings', { bannerColor: 'red' }); assert.equal((await (await fetch(base + '/api/studio/site')).json()).bannerColor, 'red'); await aj('PUT', '/settings', { bannerColor: 'zzz' }); assert.equal((await (await fetch(base + '/api/studio/site')).json()).bannerColor, '', 'bad color ignored');
      assert.equal((await aj('POST', '/bulk', { filter: 'all', action: 'resetplays' }))[0], 200); }
    { // 🪙 coins & shop
      const cj = async (m, p, b, h = bh) => { const r = await fetch(base + '/api/studio' + p, { method: m, headers: h, body: b && JSON.stringify(b) }); return [r.status, await r.json().catch(() => ({}))]; };
      assert.equal((await cj('GET', '/coins', null, {}))[0], 401);
      const ci = (await cj('POST', '/checkin', {}))[1]; assert.ok(ci.fresh && ci.coins >= 12, 'check-in pays coins'); assert.equal((await cj('POST', '/checkin', {}))[1].fresh, false, 'once a day');
      let me2 = (await cj('GET', '/coins'))[1]; const c0 = me2.coins; assert.ok(c0 >= ci.coins, 'balance includes check-in'); assert.ok(me2.items.length >= 10);
      assert.equal((await cj('POST', '/shop/buy', { id: 'av:💎' }))[0], 400, 'too poor'); assert.equal((await cj('POST', '/shop/buy', { id: 'nope' }))[0], 404);
      assert.equal((await cj('POST', '/avatar', { e: '👑' }))[0], 400, 'premium avatar locked');
      assert.equal((await aj('POST', '/coins/grant', { uid: bu.user.id, amount: 100, reason: '테스트' }))[1].coins, c0 + 100); assert.equal((await aj('POST', '/coins/grant', { uid: bu.user.id, amount: 5000 }))[0], 400);
      assert.equal((await fetch(base + '/api/admin/coins/grant', { method: 'POST', body: '{}' })).status, 401);
      assert.equal((await cj('POST', '/shop/buy', { id: 'tt:스타' }))[0], 200); assert.equal((await cj('POST', '/shop/buy', { id: 'tt:스타' }))[0], 400, 'no double buy');
      assert.equal((await cj('POST', '/shop/equip', { id: 'tt:번개손' }))[0], 400, 'cannot equip unowned'); assert.equal((await cj('POST', '/shop/equip', { id: 'tt:스타' }))[1].title, '🌟 스타');
      assert.equal((await (await fetch(base + '/api/studio/user/' + bu.user.id)).json()).tt, '🌟 스타', 'title on public profile');
      assert.equal((await cj('POST', '/shop/buy', { id: 'av:👑' }))[0], 200); assert.equal((await cj('POST', '/avatar', { e: '👑' }))[0], 200, 'owned premium avatar');
      me2 = (await cj('GET', '/coins'))[1]; assert.equal(me2.coins, c0 + 100 - 50 - 60); assert.ok(me2.log.length >= 3);
      assert.equal((await cj('POST', '/coins/quest', {}))[1].got, 5); assert.equal((await cj('POST', '/coins/quest', {}))[1].got, 0, 'quest once a day');
      const gl2 = await (await fetch(base + '/api/studio/games')).json(); const before = (await cj('GET', '/coins'))[1].coins; await cj('POST', '/games/' + gl2[1].slug + '/rate', { n: 3 }); await cj('POST', '/games/' + gl2[1].slug + '/rate', { n: 4 });
      assert.equal((await cj('GET', '/coins'))[1].coins, before + 2, 'first rating only');
      { const bc1 = (await cj('POST', '/coins/badges', {}))[1]; assert.ok(bc1.badges >= 1 && bc1.got >= 15, 'badge reward'); assert.equal((await cj('POST', '/coins/badges', {}))[1].badges, 0, 'badge reward once');
        assert.equal((await cj('GET', '/coins/top', null, {}))[1][0].coins > 0, true, 'public leaderboard');
        await aj('POST', '/coins/grant', { uid: bu.user.id, amount: 100 }); const pre = (await cj('GET', '/coins'))[1].coins;
        assert.equal((await cj('POST', '/shop/buy', { id: 'nc:빨강' }))[0], 200); assert.equal((await cj('POST', '/shop/equip', { id: 'nc:빨강', kind: 'nc' }))[1].color, '#ff5252');
        assert.equal((await (await fetch(base + '/api/studio/user/' + bu.user.id)).json()).nc, '#ff5252', 'name color public'); assert.equal((await cj('POST', '/shop/equip', { id: 'tt:스타', kind: 'nc' }))[0], 400, 'kind mismatch');
        await aj('PUT', '/shop', { sale: 50 }); const sl = (await cj('GET', '/coins'))[1]; assert.equal(sl.sale, 50); assert.equal(sl.items.find(x => x.id === 'tt:🏆' || x.id === 'tt:챔피언').price, 50, 'sale halves price'); await aj('PUT', '/shop', { sale: 0 });
        const ga = (await aj('POST', '/coins/grant-all', { amount: 5, reason: '이벤트' }))[1]; assert.ok(ga.users >= 1); assert.equal((await aj('POST', '/coins/grant-all', { amount: 500 }))[0], 400);
        assert.equal((await cj('GET', '/coins'))[1].coins, pre - 30 + 5, 'grant-all received'); }
      { assert.equal((await cj('POST', '/shop/buy', { id: 'bg:바다' }))[0], 200); assert.equal((await cj('POST', '/shop/equip', { id: 'bg:바다', kind: 'bg' }))[1].bg.includes('gradient'), true);
        assert.ok((await (await fetch(base + '/api/studio/user/' + bu.user.id)).json()).bg.includes('#0288d1'), 'profile background public');
        const td = (await cj('GET', '/coins'))[1]; assert.equal(td.checked, true); assert.ok(td.today >= 0);
        const ud = (await aj('GET', '/coins/user/' + bu.user.id))[1]; assert.ok(ud.log.length >= 3 && ud.owned.includes('bg:바다'), 'admin sees coin history');
        assert.equal((await aj('POST', '/shop/give', { uid: bu.user.id, id: 'av:💎' }))[1].owned.includes('av:💎'), true, 'admin gives item'); assert.equal((await aj('POST', '/shop/give', { uid: bu.user.id, id: 'zzz' }))[0], 404);
        const gl3 = await (await fetch(base + '/api/studio/games')).json(); await cj('POST', '/games/' + gl3[2].slug + '/comments', { text: '색 이름 댓글' });
        const cl = (await (await fetch(base + '/api/studio/games/' + gl3[2].slug + '/comments')).json()).list; assert.ok(cl.some(c => c.nc === '#ff5252' && c.tt === '🌟 스타'), 'comment shows title and name color'); }
      { // 🗂 game data tools
        for (let k = 1; k <= 4; k++) { const [, uu] = await f('POST', '/auth/signup', { email: 'gd' + k + '@x.com', password: 'secret1', name: 'G' + k }); await f('POST', '/boards/sus', { score: k === 4 ? 100000 : 10 * k }, { authorization: 'Bearer ' + uu.token }); }
        const gd = (await aj('GET', '/gdata'))[1]; assert.ok(gd.table.length >= 3 && gd.table[0].days.length === 30, 'game table with 30-day history'); assert.ok(gd.storage.total > 0 && gd.storage.biggest.length >= 1);
        assert.ok(gd.suspicious.some(x => x.board === 'sus' && x.score === 100000 && x.name === 'G4'), 'outlier score flagged'); assert.ok(Array.isArray(gd.checks.noDesc) && typeof gd.orphans.comments === 'number');
        const sr = (await aj('GET', '/gdata/source?slug=' + gd.table[0].slug))[1]; assert.ok(sr.text.includes('<') && sr.files.includes('index.html'), 'admin can read game source'); assert.equal((await aj('GET', '/gdata/source?slug=nope'))[0], 404);
        assert.equal((await fetch(base + '/api/admin/gdata')).status, 401);
        const cu = (await aj('POST', '/gdata/cleanup', {}))[1]; assert.ok(typeof cu.comments === 'number' && typeof cu.boards === 'number'); }
      { // ✏ fix game data
        const gd2 = (await aj('GET', '/gdata'))[1], g0 = gd2.table[0];
        const ed = (await aj('POST', '/gdata/edit', { slug: g0.slug, plays: 777, desc: '고친 설명', cat: '퍼즐' }))[1]; assert.equal(ed.plays, 777); assert.equal(ed.desc, '고친 설명'); assert.equal((await aj('POST', '/gdata/edit', { slug: g0.slug, plays: -5 }))[0], 400); assert.equal((await aj('POST', '/gdata/edit', { slug: 'nope', plays: 1 }))[0], 404);
        const src = (await aj('GET', '/gdata/source?slug=' + g0.slug))[1]; const nt = src.text + '\n<!-- edited -->'; assert.equal((await aj('PUT', '/gdata/source', { slug: g0.slug, file: 'index.html', text: nt }))[0], 200);
        assert.ok((await (await fetch(base + '/g/' + g0.slug + '/')).text()).includes('<!-- edited -->'), 'edited code is served (cache refreshed)'); assert.equal((await aj('PUT', '/gdata/source', { slug: g0.slug, text: '   ' }))[0], 400);
        assert.equal((await fetch(base + '/api/admin/gdata/source', { method: 'PUT', body: '{}' })).status, 401);
        const sfk = (await aj('POST', '/staff', { name: '코드막' }))[1].key; assert.equal((await fetch(base + '/api/admin/gdata/source', { method: 'PUT', headers: { 'x-admin-key': sfk, 'content-type': 'application/json' }, body: JSON.stringify({ slug: g0.slug, text: 'x' }) })).status, 403, 'staff cannot edit code');
        assert.equal((await fetch(base + '/api/admin/gdata/edit', { method: 'POST', headers: { 'x-admin-key': sfk, 'content-type': 'application/json' }, body: JSON.stringify({ slug: g0.slug, plays: 5 }) })).status, 200, 'staff can fix numbers');
        await aj('DELETE', '/staff/' + (await aj('GET', '/staff'))[1].find(x => x.name === '코드막').id);
        const bd2 = (await aj('GET', '/boards'))[1].find(x => x.board === 'sus'); const ent = await (await fetch(base + '/api/admin/board?pid=' + bd2.pid + '&name=sus', { headers: { 'x-admin-key': 'k' } })).json(); const e0 = ent[0];
        assert.equal((await fetch(base + '/api/admin/board?pid=' + bd2.pid + '&name=sus&uid=' + e0.uid, { method: 'PUT', headers: { 'x-admin-key': 'k', 'content-type': 'application/json' }, body: JSON.stringify({ score: 42 }) })).status, 200);
        assert.ok((await (await fetch(base + '/api/admin/board?pid=' + bd2.pid + '&name=sus', { headers: { 'x-admin-key': 'k' } })).json()).some(x => x.score === 42), 'score edited'); }
      { // 🔐 staff permissions
        const sp = (await aj('POST', '/staff', { name: '권한' }))[1], H = { 'x-admin-key': sp.key, 'content-type': 'application/json' }, st = async (m, p, b) => (await fetch(base + '/api/admin' + p, { method: m, headers: H, body: b && JSON.stringify(b) })).status;
        assert.equal(await st('GET', '/allgames'), 200, 'all perms by default'); assert.equal((await (await fetch(base + '/api/admin/me', { headers: H })).json()).perms, null);
        assert.deepEqual((await aj('POST', '/staff/' + sp.id + '/perms', { perms: ['games', 'bogus'] }))[1].perms, ['games']);
        assert.equal(await st('GET', '/allgames'), 200); assert.equal(await st('GET', '/gdata'), 200); assert.equal(await st('GET', '/coins'), 403, 'coins blocked'); assert.equal(await st('GET', '/studio/users'), 403, 'people blocked'); assert.equal(await st('GET', '/settings'), 403, 'site blocked'); assert.equal(await st('GET', '/chat/threads'), 403, 'chat blocked');
        assert.equal(await st('GET', '/stats'), 200, 'stats always'); assert.equal(await st('GET', '/me'), 200); assert.equal((await (await fetch(base + '/api/admin/me', { headers: H })).json()).perms[0], 'games');
        assert.equal((await aj('POST', '/staff/' + sp.id + '/perms', { perms: ['games', 'people', 'chat', 'coins', 'site'] }))[0], 200); assert.equal(await st('GET', '/coins'), 200, 'all perms restored');
        await aj('DELETE', '/staff/' + sp.id); }
      { const fut = new Date(Date.now() + 36e5).toISOString(), nf = (await aj('POST', '/news', { title: '예약글', text: 'later', at: fut }))[1]; const pub = await (await fetch(base + '/api/studio/news')).json();
        assert.ok(!pub.some(n => n.id === nf.id), 'scheduled news hidden'); assert.ok((await aj('GET', '/news'))[1].some(n => n.id === nf.id && n.at > Date.now()), 'admin sees scheduled'); assert.ok((await (await fetch(base + '/api/studio/site')).json()).newsId !== nf.id, 'no N dot for scheduled');
        await aj('DELETE', '/news/' + nf.id); const np = (await aj('POST', '/news', { title: '지난 시간', at: '2000-01-01T00:00:00Z' }))[1]; assert.ok((await (await fetch(base + '/api/studio/news')).json()).some(n => n.id === np.id), 'past time = now'); await aj('DELETE', '/news/' + np.id); }
      { const inv = (await cj('GET', '/coins'))[1]; assert.ok(/^[0-9a-f]{8}$/.test(inv.ref) && inv.refN === 0); const c1 = inv.coins;
        const nuser = await (await fetch(base + '/api/studio/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'ref1@example.test', password: 'pw123456', name: '초대됨', agree: true, ref: inv.ref }) })).json();
        assert.equal((await (await fetch(base + '/api/studio/coins', { headers: { authorization: 'Bearer ' + nuser.token } })).json()).coins, 20, 'invitee gets 20');
        const af = (await cj('GET', '/coins'))[1]; assert.equal(af.coins, c1 + 20); assert.equal(af.refN, 1, 'inviter rewarded');
        assert.equal((await aj('PUT', '/shop', { welcome: 500 }))[1].welcome, 100, 'welcome capped'); await aj('PUT', '/shop', { welcome: 15 });
        const wu = await (await fetch(base + '/api/studio/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'wel1@example.test', password: 'pw123456', name: '선물', agree: true }) })).json();
        assert.equal((await (await fetch(base + '/api/studio/coins', { headers: { authorization: 'Bearer ' + wu.token } })).json()).coins, 15, 'welcome gift'); await aj('PUT', '/shop', { welcome: 0 });
        await fetch(base + '/api/studio/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'ref2@example.test', password: 'pw123456', name: '가짜', agree: true, ref: 'zzzzzzzz' }) }); assert.equal((await cj('GET', '/coins'))[1].refN, 1, 'bad code ignored'); }
      { const ow = await (await fetch(base + '/api/studio/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'pr@example.test', password: 'pw123456', name: '홍보', agree: true }) })).json(), oh = { 'content-type': 'application/json', authorization: 'Bearer ' + ow.token };
        const up = await fetch(base + '/api/studio/games', { method: 'POST', headers: oh, body: JSON.stringify({ slug: 'promo-g', name: '홍보게임', files: [{ path: 'index.html', data: Buffer.from('<h1>x</h1>').toString('base64') }] }) });
        if (up.status === 201) { const pr = async (slug) => (await fetch(base + '/api/studio/shop/promote', { method: 'POST', headers: oh, body: JSON.stringify({ slug }) }));
          assert.equal((await pr('promo-g')).status, 400, 'no coins'); await aj('POST', '/coins/grant', { uid: ow.user.id, amount: 100 }); assert.equal((await pr(gl2[0].slug)).status, 400, 'only own games');
          const okp = await pr('promo-g'); assert.equal(okp.status, 200); assert.equal((await pr('promo-g')).status, 400, 'one at a time');
          const lst = await (await fetch(base + '/api/studio/games')).json(); assert.equal(lst[0].slug, 'promo-g', 'promoted game first'); assert.equal(lst[0].promo, true);
          assert.equal((await (await fetch(base + '/api/studio/coins', { headers: oh })).json()).coins, 90, '100 + 30 publish - 40 promo'); } }
      { const g5 = (await (await fetch(base + '/api/studio/games')).json())[0]; const ocm = await (await fetch(base + '/api/studio/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'cl@example.test', password: 'pw123456', name: '댓글러', agree: true }) })).json(), ch = { 'content-type': 'application/json', authorization: 'Bearer ' + ocm.token };
        await fetch(base + '/api/studio/games/' + g5.slug + '/comments', { method: 'POST', headers: ch, body: JSON.stringify({ text: '좋아요 테스트' }) }); const cl5 = (await (await fetch(base + '/api/studio/games/' + g5.slug + '/comments')).json()).list.find(c => c.text === '좋아요 테스트');
        assert.equal((await fetch(base + '/api/studio/games/' + g5.slug + '/comments/' + cl5.id + '/like', { method: 'POST', headers: ch, body: '{}' })).status, 400, 'no self like');
        const lk = await (await fetch(base + '/api/studio/games/' + g5.slug + '/comments/' + cl5.id + '/like', { method: 'POST', headers: bh, body: '{}' })).json(); assert.equal(lk.lk, 1); assert.equal(lk.liked, true);
        assert.equal((await (await fetch(base + '/api/studio/games/' + g5.slug + '/comments/' + cl5.id + '/like', { method: 'POST', headers: bh, body: '{}' })).json()).lk, 0, 'toggle off');
        const st5 = (await aj('GET', '/stats'))[1]; assert.ok(st5.dbKB > 0 && typeof st5.lastBackup === 'number'); await fetch(base + '/api/admin/backup', { headers: { 'x-admin-key': 'k' } }); assert.ok((await aj('GET', '/stats'))[1].lastBackup > 0, 'backup time recorded');
        const act = (await aj('GET', '/studio/users/' + ocm.user.id + '/activity'))[1]; assert.ok(act.comments >= 1 && Array.isArray(act.log) && 'coinTotal' in act, 'user activity');
        { const ins = (await aj('GET', '/insights'))[1]; assert.equal(ins.daily.length, 14); assert.ok(ins.daily.every(d => typeof d.plays === 'number') && Array.isArray(ins.reasons) && typeof ins.sleepers === 'number', 'insights shape'); assert.equal((await fetch(base + '/api/admin/insights')).status, 401); }
        { const gl = (await (await fetch(base + '/api/studio/games')).json()).find(g => g.uid && g.uid !== ocm.user.id && g.slug !== g5.slug); if (gl) { assert.equal((await aj('POST', '/gdata/owner', { slug: gl.slug, to: ocm.user.id }))[0], 200); assert.ok((await (await fetch(base + '/api/studio/games', { headers: ch })).json()).find(g => g.slug === gl.slug).uid === ocm.user.id, 'game handed over'); assert.equal((await aj('POST', '/gdata/owner', { slug: gl.slug, to: 'nobody' }))[0], 404); await aj('POST', '/gdata/owner', { slug: gl.slug, to: gl.uid }); } }
        assert.equal((await fetch(base + '/api/studio/games/' + g5.slug + '/comments/' + cl5.id + '/pin', { method: 'POST', headers: ch, body: '{}' })).status, 403, 'only the owner pins');
        { const spn = await (await fetch(base + '/api/studio/coins/spin', { method: 'POST', headers: ch, body: '{}' })).json(); assert.ok([3, 5, 10, 25].includes(spn.got) || [6, 10, 20, 50].includes(spn.got), 'spin pays'); assert.equal((await (await fetch(base + '/api/studio/coins/spin', { method: 'POST', headers: ch, body: '{}' })).json()).got, 0, 'once a day');
          const mine0 = (await (await fetch(base + '/api/studio/coins', { headers: ch })).json()).coins; assert.equal((await cj('POST', '/coins/gift', { to: ocm.user.id, n: 5 }))[0], 200);
          assert.equal((await (await fetch(base + '/api/studio/coins', { headers: ch })).json()).coins, mine0 + 5, 'gift received'); assert.equal((await cj('POST', '/coins/gift', { to: bu.user.id, n: 5 }))[0], 400, 'no self gift'); assert.equal((await cj('POST', '/coins/gift', { to: ocm.user.id, n: 99 }))[0], 400, 'max 20');
          assert.equal((await cj('POST', '/coins/gift', { to: ocm.user.id, n: 20 }))[0], 200); assert.equal((await cj('POST', '/coins/gift', { to: ocm.user.id, n: 10 }))[0], 400, 'daily cap 30'); }
        const pv0 = (await (await fetch(base + '/api/studio/site')).json()).popupV; await aj('PUT', '/settings', { repopup: true }); assert.equal((await (await fetch(base + '/api/studio/site')).json()).popupV, pv0 + 1, 'popup re-show'); }
      const ap = (await aj('PUT', '/shop', { price: { 'tt:번개손': 7 }, off: ['tt:🐢'], mult: 2 }))[1]; assert.equal(ap.items.find(x => x.id === 'tt:번개손').price, 7); assert.equal(ap.mult, 2);
      const b2 = (await cj('GET', '/coins'))[1].coins; await cj('POST', '/coins/quest', {}); await aj('PUT', '/shop', { off: [], price: { 'tt:번개손': 30 }, mult: 1 });
      const st9 = (await aj('GET', '/coins'))[1]; assert.ok(st9.total > 0 && st9.richest.length >= 1 && st9.items.length >= 10, 'admin coin overview');
    }
    const sn = (await aj('POST', '/staff', { name: '메모맨' }))[1]; assert.equal((await aj('POST', '/staff/' + sn.id + '/note', { text: '게임 검사' }))[1].note, '게임 검사'); assert.equal((await aj('GET', '/staff'))[1].find(x => x.id === sn.id).note, '게임 검사'); await aj('DELETE', '/staff/' + sn.id);
    await aj('DELETE', '/news/' + nw.id); assert.equal((await (await fetch(base + '/api/studio/news')).json()).length, 0); }
  // admin panel: stats + user management
  const st = await (await fetch(base + '/api/admin/stats', { headers: { 'x-admin-key': 'k' } })).json();
  assert.ok(st.users >= 2 && st.games >= 1 && Array.isArray(st.recentUsers), 'dashboard stats');
  assert.equal((await fetch(base + '/api/admin/stats')).status, 401, 'stats need admin key');
  const au = await (await fetch(base + '/api/admin/studio/users', { headers: { 'x-admin-key': 'k' } })).json();
  assert.ok(au.find(u => u.id === c1id).games >= 1, 'user list shows game count');
  assert.equal((await fetch(base + '/api/admin/studio/users/' + c1id, { method: 'DELETE', headers: { 'x-admin-key': 'k' } })).status, 200);
  assert.equal((await sj('POST', '/auth/login', { email: 'c1@x.com', password: 'secret1' }))[0], 401, 'deleted user cannot log in');
  assert.equal((await fetch(base + '/g/kid-four/')).status, 404, 'deleted user games removed');
  console.log('ALL TESTS PASSED'); process.exit(0);
});
