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
  who(ws) { try { return ws.deserializeAttachment() || {}; } catch (e) { return {}; } }
  async fetch(req) {
    const url = new URL(req.url);
    if (req.headers.get('Upgrade') === 'websocket') {
      // the front door already checked the sign-in or screen key and says who this is
      let who = {}; try { who = JSON.parse(req.headers.get('X-Who') || '{}'); } catch (e) {}
      if (!who.kind) return new Response('Not allowed', { status: 401 });
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.state.acceptWebSocket(server);
      server.serializeAttachment({ kind: who.kind, role: who.role, id: who.id, name: who.name, dev: '', since: Date.now(), net: who.net || '', asn: who.asn || 0 });
      const last = await this.state.storage.get('state');
      const me = this.who(server);
      // a controller only hears from a display on its own network
      if (last && !(me.kind === 'device' && me.role === 'ipad' && !this.devs('tv').some(t => sameNet(t, me)))) server.send(last);
      this.netNotice();
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === '/status') {
      // which screens are connected right now (for signed-in people only; checked at the front door)
      const devs = this.state.getWebSockets().map(w => this.who(w)).filter(a => a.kind === 'device');
      const list = devs.map(a => ({ role: a.role, dev: a.dev || a.name, since: a.since,
        // a controller is usable only if a display on its own network is connected
        sameNet: a.role === 'ipad' ? devs.some(t => t.role === 'tv' && sameNet(t, a)) : devs.some(t => t.role === 'ipad' && sameNet(t, a)) }));
      return new Response(JSON.stringify({ now: Date.now(), devices: list }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (url.pathname === '/kick') {   // a screen was unpaired: disconnect it now
      const id = url.searchParams.get('id');
      for (const w of this.state.getWebSockets()) if (this.who(w).id === id) { try { w.close(4001, 'unpaired'); } catch (e) {} }
      return new Response('ok');
    }
    if (url.pathname === '/reload' && req.method === 'POST') {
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
    const w = this.who(ws), editor = w.kind === 'user' && (w.role === 'admin' || w.role === 'editor');
    if (m.t === 'hello') { w.dev = String(m.dev || '').slice(0, 120); ws.serializeAttachment(w); return; }
    // who may say what: the iPad (or an editor) asks to show a partner; the TV reports what it shows;
    // editors announce saves. Anything else is dropped.
    const ok = (m.t === 'show' && ((w.kind === 'device' && w.role === 'ipad') || editor)) ||
      (m.t === 'state' && w.kind === 'device' && w.role === 'tv') ||
      ((m.t === 'saved' || m.t === 'upcancel') && editor);
    if (!ok) return;
    if (m.t === 'state') await this.state.storage.put('state', msg);
    // the iPad and the TV only reach each other on the same network; editors (signed in) are heard everywhere
    if (m.t === 'show' || m.t === 'state') {
      for (const s of this.state.getWebSockets()) {
        if (s === ws) continue; const o = this.who(s);
        if (o.kind === 'device' && w.kind === 'device' && !sameNet(o, w)) continue;
        try { s.send(msg); } catch (e) {}
      }
      return;
    }
    this.broadcast(msg, ws);
  }
  devs(role, skip) { return this.state.getWebSockets().filter(s => s !== skip).map(s => this.who(s)).filter(a => a.kind === 'device' && a.role === role); }
  // tell each controller whether a display on its network is connected
  netNotice(skip) {
    const tvs = this.devs('tv', skip);
    for (const s of this.state.getWebSockets()) {
      if (s === skip) continue; const a = this.who(s);
      if (a.kind === 'device' && a.role === 'ipad') { try { s.send(JSON.stringify({ t: 'net', tv: tvs.length > 0, ok: tvs.some(t => sameNet(t, a)) })); } catch (e) {} }
    }
  }
  broadcast(msg, from) {
    for (const w of this.state.getWebSockets()) if (w !== from) { try { w.send(msg); } catch (e) {} }
  }
  async webSocketClose(ws, code) { try { ws.close(code, 'closing'); } catch (e) {} this.netNotice(ws); }
  async webSocketError(ws) { try { ws.close(1011, 'error'); } catch (e) {} }
}

// A network is the full IPv4 address, or the first half (/64) of an IPv6 address: one Wi-Fi network shares these.
function netOf(ip) {
  if (!ip) return '';
  if (!ip.includes(':')) return 'v4:' + ip;
  let parts = ip.split('::'), head = parts[0] ? parts[0].split(':') : [], tail = parts[1] ? parts[1].split(':') : [];
  const full = parts.length > 1 ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  return 'v6:' + full.slice(0, 4).map(x => parseInt(x || '0', 16).toString(16)).join(':');
}
// same network: same address; if one screen reached us over IPv4 and the other over IPv6, the same internet provider counts
const sameNet = (a, b) => !!(a.net && b.net) && (a.net === b.net || (a.net.slice(0, 2) !== b.net.slice(0, 2) && a.asn && a.asn === b.asn));

// Only the church's own site may call the editor's server from a browser.
const ORIGINS = ['https://southmainbaptistchurch.github.io'];
let EXTRA = []; // set from env.EXTRA_ORIGINS for local testing only
const allowed = o => ORIGINS.includes(o) || EXTRA.includes(o);
const cors = req => {
  const o = req.headers.get('Origin') || '';
  return { 'Access-Control-Allow-Origin': allowed(o) ? o : ORIGINS[0], 'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Device-Key', 'Access-Control-Max-Age': '86400' };
};
const OPEN = { 'Access-Control-Allow-Origin': '*' }; // the live stream is public (it's what the TV plays)

// ask the accounts store who a sign-in or screen key belongs to
async function whoIs(env, b) {
  const r = await env.ACCOUNTS.get(env.ACCOUNTS.idFromName('main')).fetch(new Request('https://accounts/api/_who', { method: 'POST', body: JSON.stringify(b), headers: { 'Content-Type': 'application/json' } }));
  return r.ok ? r.json() : null;
}
const bearer = req => (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
const deny = (req, msg, status = 401) => new Response(msg, { status, headers: cors(req) });

export default {
  async fetch(req, env) {
    EXTRA = String(env.EXTRA_ORIGINS || '').split(',').filter(Boolean);
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: url.pathname === '/live.m3u8' ? OPEN : cors(req) });
    if (url.pathname === '/live.m3u8') {
      // the Focus loop as a live stream for ProDisplay (see live.js)
      const r = await env.LIVE.get(env.LIVE.idFromName('focus')).fetch(req);
      const h = new Headers(r.headers); for (const [k, v] of Object.entries(OPEN)) h.set(k, v);
      return new Response(r.body, { status: r.status, headers: h });
    }
    if (url.pathname === '/api/_who') return deny(req, 'Not found', 404);
    if (url.pathname.startsWith('/api/')) {
      // editor accounts and saving (see accounts.js)
      const r = await env.ACCOUNTS.get(env.ACCOUNTS.idFromName('main')).fetch(req);
      const h = new Headers(r.headers);
      for (const [k, v] of Object.entries(cors(req))) h.set(k, v);
      h.set('Cache-Control', 'no-store');
      return new Response(r.body, { status: r.status, headers: h });
    }
    const room = env.RELAY.get(env.RELAY.idFromName('main'));
    if (url.pathname === '/ws') {
      // screens connect with their own key, people with their sign-in; only from the church's site
      const o = req.headers.get('Origin');
      if (o && !allowed(o)) return deny(req, 'Not allowed', 403);
      const who = await whoIs(env, { session: url.searchParams.get('s') || '', device: url.searchParams.get('k') || '' });
      if (!who) return deny(req, 'Not paired or not signed in');
      const fwd = new Request(req, { headers: new Headers(req.headers) });
      // which network the screen is on: devices on the same Wi-Fi share one internet address
      const ip = (EXTRA.length && url.searchParams.get('testip')) || req.headers.get('CF-Connecting-IP') || '';
      who.net = netOf(ip); who.asn = (req.cf && req.cf.asn) || 0;
      fwd.headers.set('X-Who', JSON.stringify(who));
      return room.fetch(fwd);
    }
    if (url.pathname === '/status' || url.pathname === '/reload') {
      const who = await whoIs(env, { session: bearer(req) });
      if (!who || (url.pathname === '/reload' && who.role === 'viewer')) return deny(req, 'Please sign in.');
      const r = await room.fetch(new Request(url.origin + url.pathname, { method: url.pathname === '/reload' ? 'POST' : 'GET' }));
      return new Response(await r.text(), { status: r.status, headers: Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, cors(req)) });
    }
    return new Response('Mission Center relay is running', { headers: cors(req) });
  },
};
