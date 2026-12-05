# Cutline

A video cutter and captioner that runs entirely in the browser. It takes a file or a stream link and exports an MP4 of up to 2:00 with burned-in captions. It has no server component, and the video is never uploaded.

## Deploy to Vercel

The site is plain static files. `npm run build` copies the app and the two pinned libraries (from npm) into `dist/`; there is no bundling and no server code. `vercel.json` already sets the install/build commands and output directory, so importing this repo in Vercel (or `npx vercel deploy --prod`) just works.

You can also push the folder to a Git repo and import it in Vercel. Any other static host (Netlify, Cloudflare Pages, S3) works as well. To run it locally, use `npx serve .` and open http://localhost:3000. ES modules need http://, so opening `index.html` as a `file://` page won't work.

## How it works

- `js/source.js` opens a `File` or URL with [mediabunny](https://mediabunny.dev) (WebCodecs). It reads byte ranges on demand, so file size doesn't matter. HLS `.m3u8` playlists are supported. Preview uses a `<video>` element, with hls.js for HLS in browsers that lack native support.
- `js/analyze.js` builds the filmstrip and detects scene shifts in passes:
  - Key frames first, which are cheap to decode.
  - Then optional denser passes: Fine (every ¼ s), Every frame, or "Scan view" for the zoomed-in range.
  - Then each detected cut is pinned to the exact frame.
  - Scores use a colour histogram plus a 16×9 brightness grid, compared against a time-based local threshold.
  - It also finds dissolves and fades, and ignores single flashes.
- `js/story.js` is the script-first **Story** mode. Each script line is a slot sized to its reading time (`[3s]` fixes a length; a line of just `—` is a shot with no caption). Slots are filled with shots from anywhere in the source (F at the playhead) and played back as a playlist in output order; unfilled time is black. Editing the script keeps the shots already chosen.
- `js/ranges.js` holds the kept-segment interval set (**Trim** mode) and the source ⇄ output time mapping.
- `js/captions.js` handles auto timing (adjustable reading speed, 12 chars/s by default) and draws captions on a canvas. The same function draws the preview and the export.
- `js/fonts.js` lists the open-licence (SIL OFL) caption fonts. They are copied from `@fontsource/*` at build time and served from this site. Chrome and Edge can also use installed fonts via the Local Font Access API.
- `js/style.js` holds caption styles and presets, saved in the `cutline_style` cookie.
- `js/export.js` resamples the segments (Trim ranges or Story slots) to constant fps, applies the crop, burns in the captions, and encodes H.264 MP4 with WebCodecs. Audio is ignored on import and not exported.

The project state for each video (kept ranges, story script and slots, markers, captions) autosaves to `localStorage`.

## Browser support

Chrome or Edge (best), Safari 17+, and Firefox 130+.
Stream links only work if the host sends CORS headers.

Vendored: mediabunny 1.66 (MPL-2.0), hls.js (Apache-2.0). Licenses are in `vendor/`.

## Privacy

Nothing you open, cut or caption is sent to the server that hosts this app.

- **Requests to the app's own server:** only `GET` requests for its static files (HTML, CSS, JS). They have no request bodies and no query strings. There's no API, no serverless function, no analytics, and no third-party script or font. The caption fonts are served from this site.
- **Video:** local files are read with `File`/`Blob` APIs and never uploaded. A stream link is fetched by the browser straight from the host you pasted. It doesn't go through this server.
- **What stays on the device:**
  - `localStorage`: the autosaved edit for each video (kept segments, markers, captions).
  - The `cutline_style` cookie: caption style preferences only. Note that browsers attach cookies to every request to the site.
- **Enforced by headers** (`vercel.json`):
  - A strict Content-Security-Policy: scripts only from this origin, no inline or eval scripts, no form posts, no framing.
  - `Referrer-Policy: no-referrer`, so stream hosts don't learn the app's URL.
  - A Permissions-Policy that disables camera, microphone and location.
- **The host:** like any web host, the hosting platform itself (e.g. Vercel) sees standard request metadata (IP address, user agent, path) for those static file requests. The app can't change that.
