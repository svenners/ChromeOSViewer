# ChromeOS Viewer

An offline-ready **Progressive Web App (PWA)** video player designed for **ChromeOS** that plays most video formats locally in your browser — including **MP4, MKV, AVI, MPEG/MPG, MOV, WebM, TS/M2TS, FLV, WMV, OGV, VOB, and 3GP** — with zero cloud uploads.

## How Playback Works

ChromeOS Viewer uses a **hybrid two-tier playback engine**:

1. **Native Hardware Acceleration (Instant)** — Plays browser-supported containers (`MP4`, `WebM`, `MOV`, `OGV`, and compatible `MKV`) directly via `<video>` for minimal battery and CPU usage.
2. **Real-Time Progressive MSE Streaming (Offline FFmpeg WebAssembly)** — Pre-cached in the Service Worker and silently pre-warmed in the background after app boot. For non-native formats (`AVI`, `MPEG-1/2`, `FLV`, `WMV`, `VOB`, `TS`, or `MKV` with `AC-3`/`DTS`/`TrueHD` audio), it streams short fragmented-MP4 chunks live into `MediaSource` so playback starts immediately without waiting for the full file to convert—with lookahead buffering, automatic memory eviction, and instant random seeking:
   - **Fast Remux** (`-c:v copy -c:a copy`) when codecs are already Chrome-compatible inside a non-native container
   - **Fast Audio Convert** (`-c:v copy -c:a aac`) for `MKV`/`AVI` files with H.264 video + AC-3/DTS audio
   - **Universal Transcode** (fast `libx264` + `aac`) for legacy MPEG-2, DivX/Xvid, MJPEG, and WMV streams
   - Also lets you optionally **Save Converted MP4** on demand.

## Features

- **ChromeOS Files Integration**: Declares `file_handlers` in `public/manifest.webmanifest` and listens to `window.launchQueue` so once installed as a PWA, you can open videos directly from the ChromeOS Files app (**Open with → ChromeOS Viewer**).
- **Offline Ready**: Service Worker caches the app shell and local FFmpeg WASM core for full offline playback.
- **Subtitles**: Supports external `.srt`, `.vtt`, `.ass`, and `.ssa` files (auto-paired when opening folders), on-demand extraction of embedded MKV/MP4 subtitle tracks, text size control, and `±0.5s` timing sync offset.
- **Playlists & Resume**: Open individual files, drag-and-drop folders, filter your queue, and automatically resume from your last playback position.
- **Cinema Controls**: Auto-hiding controls, hover timestamp scrubbing, **200% Audio Boost** (Web Audio `GainNode`), playback speed (`0.25×`–`2×`), aspect ratio/crop modes, A-B loop, frame-by-frame stepping, PNG screenshot capture, Picture-in-Picture, and Chromebook hardware media keys (`MediaSession` API).

## Development

```bash
npm install
npm run dev
```

`npm install`, `npm run dev`, and `npm run build` automatically run `scripts/copy-ffmpeg.mjs` to sync the locally installed `@ffmpeg/core` WebAssembly files into `public/ffmpeg/` for offline serving.

### Tests & Production Build

```bash
npm test
npm run build
npm run preview
```

## Installing on ChromeOS

1. Host the `dist/` folder over HTTPS (e.g., GitHub Pages, Cloudflare Pages, Netlify, or `localhost`).
2. Open the site in Chrome on your Chromebook and click **Install App** in the top bar (or the install icon in Chrome's address bar).
3. In the ChromeOS **Files** app, right-click any `.mp4`, `.mkv`, `.avi`, or `.mpeg` file and choose **Open with → ChromeOS Viewer**.
