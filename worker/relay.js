// Mission Center relay: passes messages between the iPad and the TV display in real time.
// One shared room. The iPad sends {t:'show', ...}; the TV sends {t:'state', ...} which is also kept,
// so a screen that (re)connects learns what's on right now. The editor POSTs /reload after saving partners.
export { Accounts } from './accounts.js';
export { Live } from './live.js';

export class Relay {
  constructor(state) {
    this.state = state;
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }
  async fetch(req) {
    if (req.headers.get('Upgrade') === 'websocket') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.state.acceptWebSocket(server);
      const last = await this.state.storage.get('state');
      if (last) server.send(last);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (new URL(req.url).pathname === '/status') {
      // which screens are connected right now, for the editor's settings page
      const list = this.state.getWebSockets().map(w => { try { return w.deserializeAttachment(); } catch (e) { return null; } }).filter(Boolean);
      return new Response(JSON.stringify({ now: Date.now(), devices: list }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (req.method === 'POST') {
      this.broadcast(JSON.stringify({ t: 'reload', at: Date.now() }), null);
      return new Response('ok');
    }
    return new Response('Mission Center relay', { status: 200 });
  }
  async webSocketMessage(ws, msg) {
    if (typeof msg !== 'string' || msg.length > 4000) return;
    let m;
    try { m = JSON.parse(msg); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    if (m.t === 'hello') {
      // a screen says what it is; kept with its connection (survives the relay sleeping) and not passed on
      const a = { role: String(m.role || '').slice(0, 10), dev: String(m.dev || '').slice(0, 120), since: Date.now() };
      ws.serializeAttachment(a);
      return;
    }
    if (m.t === 'state') await this.state.storage.put('state', msg);
    this.broadcast(msg, ws);
  }
  broadcast(msg, from) {
    for (const w of this.state.getWebSockets()) if (w !== from) { try { w.send(msg); } catch (e) {} }
  }
  async webSocketClose(ws, code) { try { ws.close(code, 'closing'); } catch (e) {} }
  async webSocketError(ws) { try { ws.close(1011, 'error'); } catch (e) {} }
}

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Max-Age': '86400' };

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (url.pathname === '/live.m3u8') {
      // the Focus loop as a live stream for ProDisplay (see live.js)
      const r = await env.LIVE.get(env.LIVE.idFromName('focus')).fetch(req);
      const h = new Headers(r.headers); for (const [k, v] of Object.entries(CORS)) h.set(k, v);
      return new Response(r.body, { status: r.status, headers: h });
    }
    if (url.pathname.startsWith('/api/')) {
      // editor accounts and saving (see accounts.js)
      const acc = env.ACCOUNTS.get(env.ACCOUNTS.idFromName('main'));
      const r = await acc.fetch(req);
      const h = new Headers(r.headers);
      for (const [k, v] of Object.entries(CORS)) h.set(k, v);
      h.set('Cache-Control', 'no-store');
      return new Response(r.body, { status: r.status, headers: h });
    }
    const room = env.RELAY.get(env.RELAY.idFromName('main'));
    if (url.pathname === '/ws') return room.fetch(req);
    if (url.pathname === '/status') {
      const r = await room.fetch(new Request(url.origin + '/status'));
      return new Response(await r.text(), { headers: Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, CORS) });
    }
    if (url.pathname === '/reload' && req.method === 'POST') {
      const r = await room.fetch(new Request(req.url, { method: 'POST' }));
      return new Response(await r.text(), { headers: CORS });
    }
    return new Response('Mission Center relay is running', { headers: CORS });
  },
};
