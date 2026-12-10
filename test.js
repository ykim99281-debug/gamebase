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
  console.log('ALL TESTS PASSED'); process.exit(0);
});
