// Renders the Mission Center loop to an HLS stream (and an MP4) by stepping the
// page's clock one frame at a time in headless Chrome and piping frames to ffmpeg.
//
//   node scripts/render.mjs [--scale 2] [--fps 30] [--out site] [--channel chrome]
//
// --scale 2 gives 3840x2160 (4K). --scale 1 gives 1920x1080 for quick tests.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const SCALE = +arg('scale', 2), FPS = +arg('fps', 30), OUT = arg('out', 'site'), CHANNEL = arg('channel', '');
const ROOT = path.resolve('web');
const W = 1920 * SCALE, H = 1080 * SCALE;

// tiny static server so the page can fetch content.json and media
const types = { '.html': 'text/html', '.json': 'application/json', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.woff2': 'font/woff2', '.woff': 'font/woff', '.otf': 'font/otf', '.ttf': 'font/ttf' };
const server = http.createServer((req, res) => {
  const p = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': types[path.extname(p).toLowerCase()] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(res);
}).listen(0);
const port = server.address().port;

const browser = await chromium.launch(CHANNEL ? { channel: CHANNEL } : {});
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: SCALE, bypassCSP: true }) // the page's protections are for browsers; the renderer drives it directly;
page.on('pageerror', e => console.error('page error:', e.message));
page.on('requestfailed', r => { if (/typekit/.test(r.url())) console.error('font request failed:', r.url().slice(0, 80), r.failure()?.errorText); });
page.on('response', r => { if (/typekit/.test(r.url()) && r.status() >= 400) console.error('font response', r.status(), r.url().slice(0, 80)); });
await page.goto(`http://localhost:${port}/index.html?render=1`);
await page.waitForFunction(() => window.__ready === true, null, { timeout: 120000 });
// never ship a blank loop: the 1920x1080 stage must actually be on screen
const box = await page.evaluate(() => { const r = document.querySelector('#st1') && document.querySelector('#st1').getBoundingClientRect(); return r ? [r.x, r.y, r.width, r.height].map(Math.round) : null; });
if (!box || box[2] !== 1920 || box[3] !== 1080 || box[0] !== 0 || box[1] !== 0) { console.error('Stopping: the slides are not on screen in render mode (stage ' + JSON.stringify(box) + ').'); process.exit(1); }
const { total, fonts, issues, fams, missing } = await page.evaluate(() => { const f = {}; document.fonts.forEach(x => { f[x.family + ' ' + x.weight + ' ' + x.style] = x.status; }); return { total: window.__total, fonts: window.__fonts, issues: window.__issues, fams: f, missing: window.__fontsMissing || [] }; });
console.log('font faces seen:', JSON.stringify(fams));
console.log(`fonts: ${fonts}`);
console.log(`loop length: ${total}s at ${FPS}fps, ${W}x${H}`);
const hard = issues.filter(i => !i.soft);
if (hard.length) {
  console.error('Stopping: text does not fit with these fonts:\n - ' + hard.map(i => i.msg).join('\n - '));
  process.exit(2);
}
if (process.env.REQUIRE_REAL_FONTS && missing.length) {
  console.error('Stopping: these styles are not in the Adobe Fonts web project: ' + missing.join(', ') + '. Add them at fonts.adobe.com > Web Projects, then re-run.');
  process.exit(4);
}
if (process.env.REQUIRE_REAL_FONTS && fonts === 'stand-ins') {
  console.error('Stopping: the Adobe Fonts kit did not load, so this render would use stand-in fonts.');
  process.exit(3);
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'hls'), { recursive: true });

// one encode, tee'd to an HLS playlist and an MP4
const ff = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
  '-c:v', 'libx264', '-preset', process.env.PRESET || 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-level:v', '5.2', '-maxrate', '40M', '-bufsize', '80M',
  '-g', String(FPS * 2), '-keyint_min', String(FPS * 2), '-sc_threshold', '0', '-movflags', '+faststart',
  '-f', 'tee', '-map', '0:v',
  `[f=hls:hls_time=4:hls_playlist_type=vod:hls_segment_filename=${OUT}/hls/seg_%03d.ts]${OUT}/hls/index.m3u8|[f=mp4:movflags=+faststart]${OUT}/loop.mp4`],
  { stdio: ['pipe', 'inherit', 'inherit'] });

const frames = Math.round(Math.min(total, +arg('seconds', total)) * FPS);
const t0 = Date.now();
for (let i = 0; i < frames; i++) {
  await page.evaluate(t => window.__renderAsync(t), i / FPS);
  const buf = await page.screenshot({ type: 'jpeg', quality: 95, clip: { x: 0, y: 0, width: 1920, height: 1080 } });
  if (!ff.stdin.write(buf)) await new Promise(r => ff.stdin.once('drain', r));
  if (i % (FPS * 5) === 0) console.log(`frame ${i}/${frames}  ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}
ff.stdin.end();
await new Promise(r => ff.on('close', r));
await browser.close(); server.close();

// a small page to preview the stream in any browser
fs.writeFileSync(path.join(OUT, 'index.html'), `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width">
<title>Mission Center loop</title><style>body{margin:0;background:#111;color:#ddd;font:15px system-ui}video{width:100%;display:block}p{padding:12px 16px}</style>
<video id=v controls autoplay muted loop playsinline></video>
<p>HLS link for ProDisplay: <b id=u></b><br>Rendered ${new Date().toISOString().slice(0,16).replace('T',' ')} UTC with ${fonts}.</p>
<script src="https://cdn.jsdelivr.net/npm/hls.js@1.5.13/dist/hls.min.js"></script>
<script>const src=new URL('hls/index.m3u8',location.href).href;document.getElementById('u').textContent=src;const v=document.getElementById('v');
if(v.canPlayType('application/vnd.apple.mpegurl'))v.src=src;else if(window.Hls){const h=new Hls();h.loadSource(src);h.attachMedia(v)}</script>`);
console.log(`done in ${((Date.now() - t0) / 1000).toFixed(0)}s -> ${OUT}/hls/index.m3u8 and ${OUT}/loop.mp4`);
