// Mission Center editor accounts.
// One Durable Object holds the people who can use the editor, their sign-in sessions, invites,
// and the GitHub key the editor saves with. The editor never sees that key: it calls /api/gh/...
// here, and this passes the request on to GitHub for the mission-center repo only.
//
// Roles: 'admin' (everything, including Go Live and managing people) and 'editor' (edit and save).

const DAY = 86400000;
const SESSION_DAYS = 30, INVITE_DAYS = 7;

const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const rand = n => hex(crypto.getRandomValues(new Uint8Array(n)));
async function hashPw(pw, salt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: 100000 }, key, 256);
  return hex(bits);
}
const cleanEmail = e => String(e || '').trim().toLowerCase();
const okEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const pub = u => u && { email: u.email, name: u.name, role: u.role };

export class Accounts {
  constructor(state, env) { this.state = state; this.env = env; this.st = state.storage; }

  json(data, status = 200) { return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } }); }
  err(message, status = 400) { return this.json({ error: message }, status); }

  async users() { return (await this.st.get('users')) || {}; }
  async saveUsers(u) { await this.st.put('users', u); }

  async session(req) {
    const t = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    if (!t) return null;
    const s = await this.st.get('sess:' + t);
    if (!s || s.exp < Date.now()) { if (s) await this.st.delete('sess:' + t); return null; }
    const u = (await this.users())[s.email];
    if (!u) { await this.st.delete('sess:' + t); return null; }
    if (s.exp - Date.now() < (SESSION_DAYS - 1) * DAY) { s.exp = Date.now() + SESSION_DAYS * DAY; await this.st.put('sess:' + t, s); } // keep active people signed in
    return { token: t, user: u };
  }
  async newSession(email) {
    const t = rand(32);
    await this.st.put('sess:' + t, { email, exp: Date.now() + SESSION_DAYS * DAY });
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

    if (p === '/setup' && req.method === 'POST') {
      // the very first admin: allowed only while there are no accounts, and only with a GitHub key that can change the repo
      if (Object.keys(await this.users()).length) return this.err('The editor is already set up. Sign in instead.', 409);
      const b = await body(), email = cleanEmail(b.email), name = String(b.name || '').trim().slice(0, 60);
      if (!okEmail(email)) return this.err('Enter a valid email.');
      if (!name) return this.err('Enter your name.');
      if (String(b.password || '').length < 8) return this.err('Use a password of at least 8 characters.');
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
      if (String(b.password || '').length < 8) return this.err('Use a password of at least 8 characters.');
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

    if (p === '/me') return this.json({ user: pub(me), key: !!(await this.st.get('ghkey')) });
    if (p === '/logout' && req.method === 'POST') { await this.st.delete('sess:' + s.token); return this.json({ ok: true }); }
    if (p === '/password' && req.method === 'POST') {
      const b = await body();
      if ((await hashPw(String(b.old || ''), me.salt)) !== me.hash) return this.err('Your current password isn’t right.', 401);
      if (String(b.password || '').length < 8) return this.err('Use a password of at least 8 characters.');
      const users = await this.users(), salt = rand(16);
      users[me.email] = Object.assign({}, me, { salt, hash: await hashPw(b.password, salt) });
      await this.saveUsers(users);
      return this.json({ ok: true });
    }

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
      const b = await body(), email = cleanEmail(b.email), role = b.role === 'admin' ? 'admin' : 'editor';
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
      u.role = b.role === 'admin' ? 'admin' : 'editor';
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
    if (p === '/ghkey' && req.method === 'POST') {
      const b = await body(), bad = await this.checkKey(String(b.ghKey || ''));
      if (bad) return this.err(bad);
      await this.st.put('ghkey', String(b.ghKey));
      return this.json({ ok: true });
    }
    return this.err('Not found.', 404);
  }

  // GitHub, on behalf of a signed-in person. Only this repo, only what the editor uses.
  async github(req, url, path, me) {
    const key = await this.st.get('ghkey');
    if (!key) return this.err('The editor has no GitHub key yet. An admin can add one in Settings.', 503);
    const m = req.method;
    const allowed = m === 'GET' ||
      (m === 'POST' && /^\/git\/(blobs|trees|commits)$/.test(path)) ||
      (m === 'PATCH' && path === '/git/refs/heads/main');
    if (!allowed) return this.err('Not allowed.', 403);
    let payload;
    if (m !== 'GET') {
      payload = await req.text();
      if (path === '/git/trees') {
        let t; try { t = JSON.parse(payload); } catch (e) { return this.err('Bad request.'); }
        if (me.role !== 'admin' && (t.tree || []).some(x => x.path === 'web/content.json'))
          return this.err('Only an admin can Go Live.', 403);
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
