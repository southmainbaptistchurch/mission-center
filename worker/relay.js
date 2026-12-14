// Mission Center relay: passes messages between the iPad and the TV display in real time.
// One shared room. The iPad sends {t:'show', ...}; the TV sends {t:'state', ...} which is also kept,
// so a screen that (re)connects learns what's on right now. The editor POSTs /reload after saving partners.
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
    if (m.t === 'state') await this.state.storage.put('state', msg);
    this.broadcast(msg, ws);
  }
  broadcast(msg, from) {
    for (const w of this.state.getWebSockets()) if (w !== from) { try { w.send(msg); } catch (e) {} }
  }
  async webSocketClose(ws, code) { try { ws.close(code, 'closing'); } catch (e) {} }
  async webSocketError(ws) { try { ws.close(1011, 'error'); } catch (e) {} }
}

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const room = env.RELAY.get(env.RELAY.idFromName('main'));
    if (url.pathname === '/ws') return room.fetch(req);
    if (url.pathname === '/reload' && req.method === 'POST') {
      const r = await room.fetch(new Request(req.url, { method: 'POST' }));
      return new Response(await r.text(), { headers: CORS });
    }
    return new Response('Mission Center relay is running', { headers: CORS });
  },
};
