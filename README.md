# Mission Center loop

Renders the monthly Mission Focus loop for the Mission Center TVs and publishes it as an HLS stream for ProDisplay.

- `web/content.json`: this month's text, links and photo list (later filled from the Google Sheet)
- `web/media/`: photos and videos, 3840x2160 where possible
- `web/index.html`: the template (open with `?render=1` for the bare 1920x1080 stage)
- `scripts/render.mjs`: steps the template frame by frame in Chrome and encodes HLS + MP4

Every push to `main` re-renders at 4K with the Adobe Fonts kit and publishes to GitHub Pages:

- HLS link for ProDisplay: `https://<owner>.github.io/<repo>/hls/index.m3u8`
- Preview page: `https://<owner>.github.io/<repo>/`
- MP4 download: `https://<owner>.github.io/<repo>/loop.mp4`

The render stops without publishing if any Focus has too much text for the real fonts, or if the font kit fails to load.

Local test (1080p, first 8 seconds): `npm install && npm run render:test`
