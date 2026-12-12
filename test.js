// End-to-end test: node test.js
const assert = require('assert'), { WebSocket } = require('ws');
process.env.DATA_FILE = '/tmp/gb-test.json'; process.env.ADMIN_KEY = 'k'; process.env.PORT = 0; process.env.UPLOAD_DIR = '/tmp/gb-uploads';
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
