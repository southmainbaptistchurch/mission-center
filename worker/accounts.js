// Mission Center editor accounts.
// One Durable Object holds the people who can use the editor, their sign-in sessions, invites,
// and the GitHub key the editor saves with. The editor never sees that key: it calls /api/gh/...
// here, and this passes the request on to GitHub for the mission-center repo only.
//
// Roles: 'admin' (everything, including Go Live and managing people), 'editor' (edit and save),
// and 'viewer' (can look at everything, can't change anything).

const DAY = 86400000;
const SESSION_DAYS = 30, INVITE_DAYS = 7;

const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const rand = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const PAIR_MIN = 15;
async function hashPw(pw, salt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: 100000 }, key, 256);
  return hex(bits);
}
// Same rules as an Apple Account password: 8+ characters, upper and lower case letters, a number,
// no character three times in a row, and not a common password.
const COMMON = new Set(['password','password1','password12','password123','password1234','passw0rd','p@ssw0rd','p@ssword','qwerty123','qwertyuiop','qwerty12','1q2w3e4r','1qaz2wsx','abc12345','abcd1234','letmein1','welcome1','welcome123','iloveyou1','admin123','administrator1','changeme1','trustno1','football1','baseball1','sunshine1','princess1','monkey123','dragon123','master123','superman1','jesus123','jesuslovesme','godisgood1','blessed1','church123','faith123','grace123','hallelujah1','mission123','missions1','southmain1','summer2026','winter2026','spring2026','fall2026','december2026','christmas1','christmas2026','zaq12wsx','asdf1234','asdfghjk1','11111111a','aa123456','a1234567','a12345678','q1w2e3r4','1234qwer','12345678a','12345abc']);
export function pwProblem(pw) {
  pw = String(pw || '');
  if (pw.length < 8) return 'Use at least 8 characters.';
  if (!/[a-z]/.test(pw) || !/[A-Z]/.test(pw)) return 'Use both uppercase and lowercase letters.';
  if (!/[0-9]/.test(pw)) return 'Include at least one number.';
  if (/(.)\1\1/.test(pw)) return 'Don’t repeat the same character three times in a row.';
  if (COMMON.has(pw.toLowerCase())) return 'That password is too common. Choose another.';
  return '';
}
const cleanEmail = e => String(e || '').trim().toLowerCase();
const okEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const ROLES = ['admin', 'editor', 'viewer'];
const roleOf = r => ROLES.includes(r) ? r : 'editor';
const pub = u => u && { email: u.email, name: u.name, role: u.role };

// ---- signing in to GitHub as the church's GitHub App (short-lived keys made on demand)
const b64u = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const derLen = n => n < 128 ? [n] : n < 256 ? [0x81, n] : n < 65536 ? [0x82, n >> 8, n & 255] : [0x83, n >> 16, (n >> 8) & 255, n & 255];
function pemToPkcs8(pem) {
  const body = Uint8Array.from(atob(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), c => c.charCodeAt(0));
  if (!/BEGIN RSA PRIVATE KEY/.test(pem)) return body; // already PKCS#8
  // GitHub gives an RSA (PKCS#1) key; wrap it the way Web Crypto expects
  const alg = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const oct = [0x04, ...derLen(body.length)], ver = [0x02, 0x01, 0x00];
  const inner = ver.length + alg.length + oct.length + body.length;
  const out = new Uint8Array([0x30, ...derLen(inner), ...ver, ...alg, ...oct, ...body]);
  return out;
}
async function appJwt(appId, pem) {
  const key = await crypto.subtle.importKey('pkcs8', pemToPkcs8(pem), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const now = Math.floor(Date.now() / 1000);
  const data = b64u(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))) + '.' + b64u(enc.encode(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) })));
  return data + '.' + b64u(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(data)));
}

export class Accounts {
  constructor(state, env) { this.state = state; this.env = env; this.st = state.storage; this.appTok = null; }

  hasApp() { return !!(this.env.GH_APP_ID && this.env.GH_APP_KEY); }
  // the key used for GitHub: the GitHub App when it's set up, otherwise the pasted personal key
  async ghKey() {
    if (this.hasApp()) {
      if (this.appTok && this.appTok.exp - Date.now() > 5 * 60000) return this.appTok.t;
      try {
        const jwt = await appJwt(this.env.GH_APP_ID, this.env.GH_APP_KEY);
        const h = { Authorization: 'Bearer ' + jwt, Accept: 'application/vnd.github+json', 'User-Agent': 'mission-center-editor' };
        let inst = await this.st.get('appinst');
        if (!inst) {
          const r = await fetch(this.env.GITHUB_API + '/repos/' + this.env.OWNER + '/' + this.env.REPO + '/installation', { headers: h });
          if (!r.ok) throw new Error('install ' + r.status);
          inst = (await r.json()).id; await this.st.put('appinst', inst);
        }
        const r = await fetch(this.env.GITHUB_API + '/app/installations/' + inst + '/access_tokens', { method: 'POST', headers: h });
        if (!r.ok) { if (r.status === 404) await this.st.delete('appinst'); throw new Error('token ' + r.status); }
        const j = await r.json();
        this.appTok = { t: j.token, exp: Date.parse(j.expires_at) || Date.now() + 3600000 };
        return this.appTok.t;
      } catch (e) { this.appErr = e.message; /* fall back to the personal key below */ }
    }
    return this.st.get('ghkey');
  }

  json(data, status = 200) { return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } }); }
  err(message, status = 400) { return this.json({ error: message }, status); }

  async users() { return (await this.st.get('users')) || {}; }
  async device(key) {
    if (!key) return null;
    const hk = 'dev:' + await sha(key), d = await this.st.get(hk);
    if (d && Date.now() - (d.seen || 0) > 3600000) { d.seen = Date.now(); await this.st.put(hk, d); }
    return d || null;
  }
  async saveUsers(u) { await this.st.put('users', u); }

  async session(req) {
    const t = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    return t ? this.sessionFor(t) : null;
  }
  async sessionFor(t) {
    const hk = 'sess:' + await sha(t);
    let s = await this.st.get(hk);
    if (!s) { const old = await this.st.get('sess:' + t); if (old) { s = old; await this.st.put(hk, s); await this.st.delete('sess:' + t); } } // older sessions were stored unhashed
    if (!s || s.exp < Date.now()) { if (s) await this.st.delete(hk); return null; }
    const u = (await this.users())[s.email];
    if (!u) { await this.st.delete(hk); return null; }
    if (s.exp - Date.now() < (SESSION_DAYS - 1) * DAY) { s.exp = Date.now() + SESSION_DAYS * DAY; await this.st.put(hk, s); } // keep active people signed in
    return { key: hk, user: u };
  }
  async newSession(email) {
    const t = rand(32);
    await this.st.put('sess:' + await sha(t), { email, exp: Date.now() + SESSION_DAYS * DAY });
    return t;
  }

  // check a GitHub key can make changes to the repo
  async checkKey(key) {
    const r = await fetch(this.env.GITHUB_API + '/repos/' + this.env.OWNER + '/' + this.env.REPO, {
      headers: { Authorization: 'Bearer ' + key, Accept: 'application/vnd.github+json', 'User-Agent': 'mission-center-editor' } });
    if (!r.ok) return 'GitHub didn’t accept that key (' + r.status + ').';
    const j = await r.json();
    if (!j.permissions || !j.permissions.push) return 'That key can’t make changes to ' + this.env.REPO + '.';
    return '';
  }

  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname.replace(/^\/api/, '');
    const body = async () => { try { return await req.json(); } catch (e) { return {}; } };

    // ---- open to everyone
    if (p === '/state') {
      const u = await this.users();
      return this.json({ setup: Object.keys(u).length > 0, key: !!(await this.st.get('ghkey')) });
    }

    // ---- used only inside the relay to check a sign-in or a screen's key (the front door refuses it from outside)
    if (p === '/_who' && req.method === 'POST') {
      const b = await body();
      if (b.session) { const s = await this.sessionFor(String(b.session)); if (s) return this.json({ kind: 'user', role: s.user.role, name: s.user.name, id: s.user.email }); }
      if (b.device) { const d = await this.device(String(b.device)); if (d) return this.json({ kind: 'device', role: d.role, name: d.name, id: d.id }); }
      return this.err('Not signed in.', 401);
    }
    // ---- screens (TV display, iPad controller): a one-time code from an admin gives the screen its own key
    if (p === '/device' && req.method === 'GET') {
      const d = await this.device(req.headers.get('X-Device-Key') || '');
      return d ? this.json({ role: d.role, name: d.name }) : this.err('This screen isn’t paired.', 401);
    }
    if (p === '/pair/claim' && req.method === 'POST') {
      const f = (await this.st.get('pairfail')) || { n: 0, t: 0 };
      if (f.n >= 10 && Date.now() - f.t < PAIR_MIN * 60000) return this.err('Too many wrong codes. Wait 15 minutes, then generate a new code.', 429);
      const b = await body(), code = String(b.code || '').replace(/\D/g, ''), pk = 'pair:' + code, pr = code.length === 6 && await this.st.get(pk);
      if (pr && pr.exp < Date.now()) return this.err('That code expired. Generate a new one in the editor.', 401);
      if (!pr) {
        await this.st.put('pairfail', { n: (Date.now() - f.t < PAIR_MIN * 60000 ? f.n : 0) + 1, t: Date.now() });
        return this.err('That code didn’t work. Check it, or generate a new one in the editor.', 401);
      }
      // one code pairs one TV display and one iPad controller; the screen says which it is
      const role = b.role === 'ipad' || b.role === 'tv' ? b.role : (pr.role || 'tv'), used = pr.used || [];
      if (used.includes(role)) return this.err(role === 'tv' ? 'This code was already used for a display. Generate a new code in the editor.' : 'This code was already used for a controller. Generate a new code in the editor.', 400);
      used.push(role);
      await this.st.put(pk, { ...pr, used }); // kept until it expires, so a reused code gets a clear message
      const key = rand(32), id = rand(6), d = { id, role, name: String(b.name || '').slice(0, 120) || (role === 'tv' ? 'TV display' : 'Controller'), created: Date.now(), seen: Date.now() };
      const hk = 'dev:' + await sha(key);
      await this.st.put(hk, d); await this.st.put('devid:' + id, hk);
      return this.json({ key, role: d.role });
    }

    if (p === '/setup' && req.method === 'POST') {
      // the very first admin: allowed only while there are no accounts, and only with a GitHub key that can change the repo
      if (Object.keys(await this.users()).length) return this.err('The editor is already set up. Sign in instead.', 409);
      const b = await body(), email = cleanEmail(b.email), name = String(b.name || '').trim().slice(0, 60);
      if (!okEmail(email)) return this.err('Enter a valid email.');
      if (!name) return this.err('Enter your name.');
      { const bad = pwProblem(b.password); if (bad) return this.err(bad); }
      const bad = await this.checkKey(String(b.ghKey || ''));
      if (bad) return this.err(bad);
      const salt = rand(16);
      await this.saveUsers({ [email]: { email, name, role: 'admin', salt, hash: await hashPw(b.password, salt), since: Date.now() } });
      await this.st.put('ghkey', String(b.ghKey));
      return this.json({ token: await this.newSession(email), user: { email, name, role: 'admin' } });
    }

    if (p === '/login' && req.method === 'POST') {
      const b = await body(), email = cleanEmail(b.email);
      const lk = 'fail:' + email, f = (await this.st.get(lk)) || { n: 0, t: 0 };
      if (f.n >= 8 && Date.now() - f.t < 15 * 60000) return this.err('Too many tries. Wait 15 minutes and try again.', 429);
      const u = (await this.users())[email];
      if (!u || (await hashPw(String(b.password || ''), u.salt)) !== u.hash) {
        await this.st.put(lk, { n: (Date.now() - f.t < 15 * 60000 ? f.n : 0) + 1, t: Date.now() });
        return this.err('That email and password don’t match.', 401);
      }
      await this.st.delete(lk);
      return this.json({ token: await this.newSession(email), user: pub(u) });
    }

    if (p === '/invite' && req.method === 'GET') {
      const inv = await this.st.get('inv:' + url.searchParams.get('code'));
      if (!inv || inv.exp < Date.now()) return this.err('This invite link has expired or was already used. Ask an admin for a new one.', 404);
      return this.json({ email: inv.email, name: inv.name, reset: !!(await this.users())[inv.email] });
    }

    if (p === '/accept' && req.method === 'POST') {
      const b = await body(), k = 'inv:' + b.code, inv = await this.st.get(k);
      if (!inv || inv.exp < Date.now()) return this.err('This invite link has expired or was already used. Ask an admin for a new one.', 404);
      { const bad = pwProblem(b.password); if (bad) return this.err(bad); }
      const users = await this.users(), old = users[inv.email], salt = rand(16);
      const name = String(b.name || inv.name || '').trim().slice(0, 60) || inv.email;
      users[inv.email] = { email: inv.email, name, role: old ? old.role : inv.role, salt, hash: await hashPw(b.password, salt), since: old ? old.since : Date.now() };
      await this.saveUsers(users);
      await this.st.delete(k);
      return this.json({ token: await this.newSession(inv.email), user: pub(users[inv.email]) });
    }

    // ---- signed in
    const s = await this.session(req);
    if (!s) return this.err('Please sign in again.', 401);
    const me = s.user, admin = me.role === 'admin';

    if (p === '/me') return this.json({ user: pub(me), key: !!(await this.st.get('ghkey')), app: this.hasApp(), appOk: this.hasApp() ? !!(await this.ghKey()) && !this.appErr : false });
    if (p === '/logout' && req.method === 'POST') { await this.st.delete(s.key); return this.json({ ok: true }); }
    if (p === '/logout-all' && req.method === 'POST') {
      for (const [k, v] of await this.st.list({ prefix: 'sess:' })) if (v.email === me.email) await this.st.delete(k);
      return this.json({ ok: true });
    }
    if (p === '/password' && req.method === 'POST') {
      const b = await body();
      if ((await hashPw(String(b.old || ''), me.salt)) !== me.hash) return this.err('Your current password isn’t right.', 401);
      { const bad = pwProblem(b.password); if (bad) return this.err(bad); }
      const users = await this.users(), salt = rand(16);
      users[me.email] = Object.assign({}, me, { salt, hash: await hashPw(b.password, salt) });
      await this.saveUsers(users);
      return this.json({ ok: true });
    }

    if (p === '/load') return this.load();
    if (p.startsWith('/gh')) return this.github(req, url, p.slice(3), me);

    // ---- admins
    if (!admin) return this.err('Only an admin can do that.', 403);

    if (p === '/users' && req.method === 'GET') {
      const users = Object.values(await this.users()).map(u => Object.assign(pub(u), { since: u.since }));
      const inv = [...(await this.st.list({ prefix: 'inv:' })).values()].filter(i => i.exp > Date.now())
        .map(i => ({ email: i.email, name: i.name, role: i.role, exp: i.exp }));
      return this.json({ users, invites: inv });
    }
    if (p === '/invite' && req.method === 'POST') {
      const b = await body(), email = cleanEmail(b.email), role = roleOf(b.role);
      if (!okEmail(email)) return this.err('Enter a valid email.');
      for (const [k, v] of await this.st.list({ prefix: 'inv:' })) if (v.email === email) await this.st.delete(k); // one live invite per person
      const code = rand(16);
      await this.st.put('inv:' + code, { email, name: String(b.name || '').trim().slice(0, 60), role, by: me.email, exp: Date.now() + INVITE_DAYS * DAY });
      return this.json({ code });
    }
    if (p === '/users/role' && req.method === 'POST') {
      const b = await body(), users = await this.users(), u = users[cleanEmail(b.email)];
      if (!u) return this.err('No one with that email.', 404);
      if (u.email === me.email) return this.err('You can’t change your own role.');
      u.role = roleOf(b.role);
      await this.saveUsers(users);
      return this.json({ ok: true });
    }
    if (p === '/users/remove' && req.method === 'POST') {
      const b = await body(), email = cleanEmail(b.email), users = await this.users();
      if (email === me.email) return this.err('You can’t remove yourself.');
      delete users[email];
      await this.saveUsers(users);
      for (const [k, v] of await this.st.list({ prefix: 'sess:' })) if (v.email === email) await this.st.delete(k);
      for (const [k, v] of await this.st.list({ prefix: 'inv:' })) if (v.email === email) await this.st.delete(k);
      return this.json({ ok: true });
    }
    if (p === '/pair' && req.method === 'POST') {
      for (const [k, v] of await this.st.list({ prefix: 'pair:' })) if (!v || v.exp < Date.now()) await this.st.delete(k); // clear out old codes
      let code; do { code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000)); } while (await this.st.get('pair:' + code));
      await this.st.put('pair:' + code, { used: [], by: me.email, exp: Date.now() + PAIR_MIN * 60000 });
      return this.json({ code, minutes: PAIR_MIN });
    }
    if (p === '/devices' && req.method === 'GET') {
      const out = [];
      for (const [, hk] of await this.st.list({ prefix: 'devid:' })) { const d = await this.st.get(hk); if (d) out.push(d); }
      return this.json({ devices: out.sort((a, b) => a.created - b.created) });
    }
    if (p === '/devices/remove' && req.method === 'POST') {
      const b = await body(), id = String(b.id || ''), hk = await this.st.get('devid:' + id);
      if (hk) { await this.st.delete(hk); await this.st.delete('devid:' + id); }
      try { await this.env.RELAY.get(this.env.RELAY.idFromName('main')).fetch(new Request('https://relay/kick?id=' + encodeURIComponent(id), { method: 'POST' })); } catch (e) {}
      return this.json({ ok: true });
    }
    if (p === '/ghkey/remove' && req.method === 'POST') {
      if (!this.hasApp() || !(await this.ghKey()) || this.appErr) return this.err('Set up the GitHub App first, so saving keeps working.');
      await this.st.delete('ghkey'); return this.json({ ok: true });
    }
    if (p === '/ghkey' && req.method === 'POST') {
      const b = await body(), bad = await this.checkKey(String(b.ghKey || ''));
      if (bad) return this.err(bad);
      await this.st.put('ghkey', String(b.ghKey));
      return this.json({ ok: true });
    }
    return this.err('Not found.', 404);
  }

  // Everything the editor needs when it opens, fetched from GitHub side by side here (one trip for the browser).
  async load() {
    const key = await this.ghKey();
    if (!key) return this.err('The editor has no GitHub key yet. An admin can add one in Settings.', 503);
    const base = this.env.GITHUB_API + '/repos/' + this.env.OWNER + '/' + this.env.REPO;
    const get = async path => {
      const r = await fetch(base + path, { headers: { Authorization: 'Bearer ' + key, Accept: 'application/vnd.github+json', 'User-Agent': 'mission-center-editor' } });
      if (r.status === 404) return null;
      if (r.status === 401) throw new Error('key');
      if (!r.ok) throw new Error('GitHub said ' + r.status);
      return r.json();
    };
    const file = async path => { const f = await get('/contents/' + path); return f ? { sha: f.sha, content: f.content } : null; };
    try {
      const [dir, sdir, content, partners, commits] = await Promise.all([
        get('/contents/months'), get('/contents/scheduled'), file('web/content.json'), file('partners/partners.json'),
        get('/commits?path=web/content.json&per_page=1').catch(() => [])]);
      const names = (dir || []).map(f => f.name).filter(n => /^\d{4}-\d{2}\.json$/.test(n));
      const months = {};
      const snames = (sdir || []).map(f => f.name).filter(n => /^\d{4}-\d{2}\.json$/.test(n));
      const scheduled = {};
      await Promise.all([...names.map(async n => { months['months/' + n] = await file('months/' + n); }),
        ...snames.map(async n => { scheduled['scheduled/' + n] = await file('scheduled/' + n); })]);
      return this.json({ months, scheduled, content, partners, liveCommit: (commits && commits[0]) || null });
    } catch (e) {
      if (e.message === 'key') { this.appTok = null; return this.err('The editor’s GitHub key stopped working (it may have expired). An admin can add a new one in Settings.', 502); }
      return this.err(e.message, 502);
    }
  }

  // GitHub, on behalf of a signed-in person. Only this repo, only what the editor uses.
  async github(req, url, path, me) {
    const key = await this.ghKey();
    if (!key) return this.err('The editor has no GitHub key yet. An admin can add one in Settings.', 503);
    const m = req.method;
    if (m !== 'GET' && me.role === 'viewer') return this.err('Viewers can look but not change anything.', 403);
    if (m === 'POST' && /^\/actions\/runs\/\d+\/cancel$/.test(path) && me.role !== 'admin') return this.err('Only an admin can cancel an upload.', 403);
    const allowed = m === 'GET' ||
      (m === 'POST' && /^\/git\/(blobs|trees|commits)$/.test(path)) ||
      (m === 'POST' && /^\/actions\/runs\/\d+\/cancel$/.test(path)) ||
      (m === 'PATCH' && path === '/git/refs/heads/main');
    if (!allowed) return this.err('Not allowed.', 403);
    let payload;
    if (m === 'POST' && path === '/git/blobs') payload = req.body; // photos and videos: passed straight through, not read here
    else if (m !== 'GET') {
      payload = await req.text();
      if (path === '/git/trees') {
        let t; try { t = JSON.parse(payload); } catch (e) { return this.err('Bad request.'); }
        if (me.role !== 'admin' && (t.tree || []).some(x => x.path === 'web/content.json' || x.path === 'web/brand.json' || String(x.path).startsWith('web/brand/') || String(x.path).startsWith('scheduled/')))
          return this.err('Only an admin can Go Live or schedule a month.', 403);
      }
      if (path === '/git/commits') {
        // sign each save with the person's name
        let c; try { c = JSON.parse(payload); } catch (e) { return this.err('Bad request.'); }
        c.message = String(c.message || 'Save').replace(/\s*\([^)]*\)\s*$/, '') + ' (' + me.name + ')';
        payload = JSON.stringify(c);
      }
    }
    const r = await fetch(this.env.GITHUB_API + '/repos/' + this.env.OWNER + '/' + this.env.REPO + path + url.search, {
      method: m, body: payload,
      headers: { Authorization: 'Bearer ' + key, Accept: 'application/vnd.github+json', 'User-Agent': 'mission-center-editor',
        ...(payload ? { 'Content-Type': 'application/json' } : {}) } });
    if (r.status === 401) return this.err('The editor’s GitHub key stopped working (it may have expired). An admin can add a new one in Settings.', 502);
    return new Response(r.body, { status: r.status, headers: { 'Content-Type': r.headers.get('Content-Type') || 'application/json' } });
  }
}
