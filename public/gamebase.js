// GameBase client SDK  — usage: const gb = new GameBase('http://localhost:3000')
class GameBase {
  static _ls(op, k, v) { try { return op === 'get' ? localStorage.getItem(k) : op === 'set' ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch (e) { return null; } }
  constructor(url = location.origin, apiKey = '') { this.url = url.replace(/\/$/, ''); this.apiKey = apiKey; this.token = GameBase._ls('get', 'gb_token'); this.handlers = {}; }
  async _f(method, path, body) {
    const r = await fetch(this.url + '/api' + path, { method, headers: { 'content-type': 'application/json', ...(this.apiKey ? { 'x-api-key': this.apiKey } : {}), ...(this.token ? { authorization: 'Bearer ' + this.token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json(); if (!r.ok) throw new Error(j.error || r.status); return j;
  }
  // auth
  async signup(email, password, name) { return this._auth(await this._f('POST', '/auth/signup', { email, password, name })); }
  async login(email, password) { return this._auth(await this._f('POST', '/auth/login', { email, password })); }
  _auth(r) { this.token = r.token; GameBase._ls('set', 'gb_token', r.token); this.user = r.user; return r.user; }
  logout() { this.token = null; GameBase._ls('del', 'gb_token'); }
  me() { return this._f('GET', '/auth/me'); }
  // database
  collection(name) { const f = this._f.bind(this), q = o => o ? '?' + new URLSearchParams(o) : '';
    return { add: d => f('POST', `/db/${name}`, d), get: id => f('GET', `/db/${name}/${id}`), set: (id, d) => f('PUT', `/db/${name}/${id}`, d),
      update: (id, d) => f('PATCH', `/db/${name}/${id}`, d), remove: id => f('DELETE', `/db/${name}/${id}`), list: o => f('GET', `/db/${name}${q(o)}`),
      subscribe: (cb, id) => this._sub(name, id, cb) }; }
  // files (images/audio/json, 5MB max) -> returns {id, url}
  async uploadFile(file) {
    const r = await fetch(`${this.url}/api/files/${encodeURIComponent(file.name)}`, { method: 'PUT', body: file,
      headers: { 'content-type': file.type, ...(this.apiKey ? { 'x-api-key': this.apiKey } : {}), authorization: 'Bearer ' + this.token } });
    const j = await r.json(); if (!r.ok) throw new Error(j.error); return { ...j, url: `${this.url}${j.url}${this.apiKey ? '?apiKey=' + this.apiKey : ''}` };
  }
  // leaderboards
  submitScore(board, score, order) { return this._f('POST', `/boards/${board}`, { score, order }); }
  topScores(board, limit = 10) { return this._f('GET', `/boards/${board}?limit=${limit}`); }
  // realtime socket
  connect(name) {
    if (this.ws) return this.ready;
    const w = location.protocol === 'https:' || this.url.startsWith('https') ? 'wss' : 'ws';
    this.ws = new WebSocket(`${this.url.replace(/^http/, 'ws')}/ws?apiKey=${this.apiKey}&token=${this.token || ''}&name=${encodeURIComponent(name || 'guest')}`);
    this.ready = new Promise(r => this.ws.addEventListener('open', r));
    this.ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.type === 'hello') this.id = m.id; (this.handlers[m.type] || []).forEach(h => h(m)); });
    return this.ready;
  }
  on(type, fn) { (this.handlers[type] = this.handlers[type] || []).push(fn); }
  _send(o) { this.ws.send(JSON.stringify(o)); }
  async _sub(col, id, cb) { await this.connect(); const docs = new Map();
    const emit = () => cb([...docs.values()]);
    this.on('snapshot', m => { if (m.col === col && m.id === id) { docs.clear(); m.docs.forEach(d => docs.set(d._id, d)); emit(); } });
    this.on('change', m => { if (m.col === col && (!id || m.id === id)) { m.doc ? docs.set(m.id, m.doc) : docs.delete(m.id); emit(); } });
    this._send({ op: 'sub', col, id }); return () => this._send({ op: 'unsub', col, id }); }
  // rooms (ephemeral multiplayer)
  async joinRoom(room, state, max) { await this.connect(); this._send({ op: 'join', room, state, max }); }
  setState(data) { this._send({ op: 'state', data }); }
  sendMessage(data) { this._send({ op: 'msg', data }); }
  leaveRoom() { this._send({ op: 'leave' }); }
}
if (typeof module !== 'undefined') module.exports = GameBase;
