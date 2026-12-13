// Persistence test: data must survive a server restart when DATABASE_URL (Postgres) is set. Uses pg-mem (in-memory Postgres).
const assert = require('assert'), path = require('path');
const { newDb } = require('pg-mem');
const mem = newDb(); const adapter = mem.adapters.createPg();
require.cache[require.resolve('pg')] = { id: 'pg', filename: 'pg', loaded: true, exports: adapter }; // server.js gets the fake pg
process.env.GB_STRICT = '1'; process.env.DATABASE_URL = 'postgres://localhost/test'; process.env.ADMIN_KEY = 'k'; process.env.UPLOAD_DIR = '/tmp/gb-uploads-pg';

async function boot() {
  delete require.cache[require.resolve('./server.js')]; // fresh process-like start; same "database"
  const { server, ready } = require('./server.js'); await ready;
  await new Promise(r => server.listen(0, r)); const base = 'http://localhost:' + server.address().port;
  const f = async (m, p, b, h = {}) => { const r = await fetch(base + '/api' + p, { method: m, headers: { 'content-type': 'application/json', ...h }, body: b && JSON.stringify(b) }); return [r.status, await r.json()]; };
  return { server, f };
}
(async () => {
  let { server, f } = await boot();
  const [, u] = await f('POST', '/auth/signup', { email: 'keep@x.com', password: 'secret1', name: 'Keeper' });
  const A = { authorization: 'Bearer ' + u.token };
  const [, doc] = await f('POST', '/db/notes', { text: 'still here' }, A);
  await f('POST', '/boards/race', { score: 9.5, order: 'asc' }, A);
  const gdata = Buffer.from('<html><body>persisted game</body></html>').toString('base64');
  assert.equal((await f('POST', '/admin/games', { slug: 'pgame', files: [{ path: 'index.html', data: gdata }] }, { 'x-admin-key': 'k' }))[0], 201);
  await new Promise(r => setTimeout(r, 500)); // debounced save
  const { Pool } = adapter; const rows = (await new Pool().query('select data from gamebase_state where id = 1')).rows;
  assert.equal(rows.length, 1, 'state row saved in Postgres');
  server.close(); server.closeAllConnections?.();

  ({ server, f } = await boot()); // "restart"
  assert.equal((await f('POST', '/auth/login', { email: 'keep@x.com', password: 'secret1' }))[0], 200, 'account survived restart');
  assert.equal((await f('GET', `/db/notes/${doc._id}`, null, A))[1].text, 'still here', 'old token valid + doc survived');
  assert.equal((await f('GET', '/boards/race'))[1][0].score, 9.5, 'leaderboard survived');
  const gp = await (await fetch(server.address && `http://localhost:${server.address().port}/g/pgame/`)).text();
  assert.ok(gp.includes('persisted game'), 'hosted game files survived restart (blobs in Postgres)');
  console.log('PG PERSISTENCE TEST PASSED'); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
