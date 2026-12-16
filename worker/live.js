// A live stream for ProDisplay, made from the Focus loop.
// The loop is published as an ordinary video playlist (VOD), which ProDisplay reads once and never re-checks.
// This turns it into a never-ending live playlist that players keep re-reading: it repeats the loop forever,
// and when a new month or a Go Live publishes a new loop, it moves over to it by itself within about a minute.
//
// State lives in one Durable Object so every request sees the same timeline:
//   ver: id of the loop being played    segs: [{d, uri}]    base: ms when this loop started (g = 0)
//   seq: media sequence number of g = 0   disc: discontinuities already scrolled out before this loop
//   tag0: whether g = 0 carries a discontinuity (true after a switch)
const WINDOW = 6;           // segments listed in each playlist
const CHECK_MS = 60000;     // how often to look for a newly published loop

function parse(text, base) {
  const segs = [];
  let d = null;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith('#EXTINF:')) d = parseFloat(t.slice(8));
    else if (t && !t.startsWith('#') && d != null) { segs.push({ d, uri: new URL(t, base).href }); d = null; }
  }
  return segs;
}
async function hash(s) {
  const b = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].slice(0, 6).map(x => x.toString(16).padStart(2, '0')).join('');
}

export class Live {
  constructor(state, env) { this.state = state; this.env = env; this.s = null; }

  // where the timeline is at time `now`
  pos(s, now) {
    const n = s.segs.length, loop = s.segs.reduce((a, x) => a + x.d, 0);
    const el = Math.max(0, (now - s.base) / 1000), loops = Math.floor(el / loop);
    let within = el - loops * loop, i = 0;
    while (i < n - 1 && within >= s.segs[i].d) { within -= s.segs[i].d; i++; }
    return loops * n + i; // g of the segment playing now
  }
  removedBefore(s, gFirst) { // discontinuity tags that have scrolled out of the window
    if (gFirst <= 0) return 0;
    return (s.tag0 ? 1 : 0) + Math.floor((gFirst - 1) / s.segs.length);
  }

  async refresh(now) {
    if (!this.s) this.s = (await this.state.storage.get('s')) || null;
    if (this.s && now - (this.s.checked || 0) < (+this.env.CHECK_MS || CHECK_MS)) return;
    let text = null;
    try {
      const r = await fetch(this.env.VOD_URL + '?t=' + now, { cf: { cacheTtl: 0 } });
      if (r.ok) text = await r.text();
    } catch (e) {}
    if (!text) { if (this.s) { this.s.checked = now; } return; }
    const ver = await hash(text), segs = parse(text, this.env.VOD_URL).map(x => ({ d: x.d, uri: x.uri + '?v=' + ver }));
    if (!segs.length) return;
    if (!this.s) this.s = { ver, segs, base: now, seq: 0, disc: 0, tag0: false };
    else if (this.s.ver !== ver) {
      // a new loop was published: continue the numbering and switch over at the next segment
      const g = this.pos(this.s, now);
      const disc = this.s.disc + (this.s.tag0 ? 1 : 0) + Math.floor(g / this.s.segs.length);
      this.s = { ver, segs, base: now, seq: this.s.seq + g + 1, disc, tag0: true };
    }
    this.s.checked = now;
    await this.state.storage.put('s', this.s);
  }

  async fetch() {
    const now = Date.now();
    await this.refresh(now);
    const s = this.s;
    if (!s) return new Response('The Focus loop isn’t published yet.', { status: 503 });
    const n = s.segs.length, g = this.pos(s, now), gFirst = Math.max(0, g - WINDOW + 1);
    const target = Math.ceil(Math.max(...s.segs.map(x => x.d)));
    const out = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:' + target,
      '#EXT-X-MEDIA-SEQUENCE:' + (s.seq + gFirst), '#EXT-X-DISCONTINUITY-SEQUENCE:' + (s.disc + this.removedBefore(s, gFirst))];
    for (let k = gFirst; k <= g; k++) {
      const seg = s.segs[k % n];
      if (k % n === 0 && (k > 0 || s.tag0)) out.push('#EXT-X-DISCONTINUITY'); // the loop starts over, or a new loop begins
      out.push('#EXTINF:' + seg.d.toFixed(3) + ',', seg.uri);
    }
    return new Response(out.join('\n') + '\n', { headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' } });
  }
}
