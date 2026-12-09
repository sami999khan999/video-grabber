<div align="center">

<img src="extension/src/icons/icon.svg" width="96" alt="">

# Video Grabber

**Any video, straight to your disk.**

Videos, whole playlists and audio from YouTube and about 1,800 other sites, in up to 4K, with a download button right on the video and every download live on its own TV. A desktop app for Windows and Linux, a Docker server, and an extension for Chrome and Firefox; it all runs on your own machine.

![yt-dlp](https://img.shields.io/badge/yt--dlp-FFmpeg-1a1b26?style=for-the-badge&logo=youtube&logoColor=f7768e&labelColor=292e42) ![Django](https://img.shields.io/badge/Django-5.2-1a1b26?style=for-the-badge&logo=django&logoColor=9ece6a&labelColor=292e42) ![Next.js](https://img.shields.io/badge/Next.js-16-1a1b26?style=for-the-badge&logo=nextdotjs&logoColor=c0caf5&labelColor=292e42) ![Tauri](https://img.shields.io/badge/Tauri-desktop-1a1b26?style=for-the-badge&logo=tauri&logoColor=e0af68&labelColor=292e42) ![Docker](https://img.shields.io/badge/Docker-sami999%2Fvideo--grabber-1a1b26?style=for-the-badge&logo=docker&logoColor=6b8fe0&labelColor=292e42)

[**Download**](https://video-grabber.prodigycorp.workers.dev) &nbsp;·&nbsp; [**Features**](#features) &nbsp;·&nbsp; [**Screenshots**](#screenshots) &nbsp;·&nbsp; [**Getting started**](#getting-started) &nbsp;·&nbsp; [**How it works**](#how-it-works) &nbsp;·&nbsp; [**Development**](#development)

</div>

<p align="center"><img src="docs/readme/divider.svg" width="100%" height="48" alt=""></p>

<h3 align="center">Features</h3>
<p align="center">A wall of TVs for yt-dlp.</p>

<table>
  <tr>
    <td width="33%" align="center" valign="top"><b>Any quality</b><br><sub>Every resolution from 144p to 4K and up, with 60 fps, HDR and an estimated size; or M4A, Opus, MP3.</sub></td>
    <td width="33%" align="center" valign="top"><b>Whole playlists</b><br><sub>Every video with its thumbnail: tick the ones you want, one quality cap for all.</sub></td>
    <td width="33%" align="center" valign="top"><b>Live on a TV</b><br><sub>Percent, speed, ETA and the merge step for each download, pushed as they happen.</sub></td>
  </tr>
  <tr>
    <td align="center" valign="top"><b>Parallel, with priority</b><br><sub>Four at a time; prioritise one and the rest slow down. Pause, resume, retry.</sub></td>
    <td align="center" valign="top"><b>Speed limit</b><br><sub>A cap for all downloads together, followed at once, so the network stays usable.</sub></td>
    <td align="center" valign="top"><b>Almost any site</b><br><sub>Sites yt-dlp knows by name, and with the extension, whatever a page is playing.</sub></td>
  </tr>
  <tr>
    <td align="center" valign="top"><b>Button on the video</b><br><sub>The extension puts a download button on every playing video, qualities included.</sub></td>
    <td align="center" valign="top"><b>Past the bot check</b><br><sub>Your YouTube login, used only when YouTube insists it needs one.</sub></td>
    <td align="center" valign="top"><b>Desktop extras</b><br><sub>Files into folders, a tray icon, a scheduler and a clipboard watch.</sub></td>
  </tr>
</table>

<p align="center"><img src="docs/readme/divider.svg" width="100%" height="48" alt=""></p>

<h3 align="center">Screenshots</h3>
<p align="center">The station, and the extension.</p>

<p align="center"><img src="docs/screenshots/hero.png" width="100%" alt="A pile of TVs and speakers, each busy TV showing a download's thumbnail and live progress"></p>

<table>
  <tr>
    <td width="50%" align="center"><img src="docs/screenshots/formats.png" alt="Every resolution from 4K down to 144p, plus audio"><br><b>Pick any quality</b><br><sub>4K down to 144p, or audio only</sub></td>
    <td width="50%" align="center"><img src="docs/screenshots/playlist.png" alt="A playlist with per-video toggles"><br><b>Whole playlists</b><br><sub>choose the videos, one quality for all</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="docs/screenshots/extension-video.png" width="260" alt="The extension's popup on a video"><br><b>The extension</b><br><sub>every quality for the tab you're on</sub></td>
    <td align="center"><img src="docs/screenshots/extension-anysite.png" width="260" alt="The popup on a site yt-dlp doesn't know"><br><b>Any site</b><br><sub>grabs what the page is playing</sub></td>
  </tr>
</table>

<p align="center"><img src="docs/readme/divider.svg" width="100%" height="48" alt=""></p>

<h3 align="center">Getting started</h3>
<p align="center">The desktop app, or one container on port 7845.</p>

> [!NOTE]
> The desktop app is in the <a href="https://github.com/sami999khan999/video-grabber/releases?q=desktop-v&expanded=true">desktop releases</a>: a Windows installer, an AppImage or a .deb. On first start it fetches yt-dlp, FFmpeg and Deno. The extension, the desktop app and everything else are in <a href="docs/guide.md">docs/guide.md</a>.

```sh
docker run -d --name video-grabber -p 7845:7845 \
  -v video-grabber-data:/data \
  sami999/video-grabber:latest
# open http://localhost:7845, paste a link, Tune in, Grab
```

> [!WARNING]
> The app has no login: anyone who can open the page can queue downloads and use the YouTube account behind its cookies. Keep it on your own machine or network.

<p align="center"><img src="docs/readme/divider.svg" width="100%" height="48" alt=""></p>

<h3 align="center">How it works</h3>
<p align="center">yt-dlp does the real work; the server paces it and streams its progress.</p>

```mermaid
flowchart LR
    B["Browser"] -- "POST /api/info, /api/jobs" --> D["Django API"]
    D -- "events: /api/jobs/stream" --> B
    D --> P["Job pool"]
    P --> Y["yt-dlp + Deno"]
    Y --> F["FFmpeg: merge, MP3"]
    F --> T[("/downloads, kept 6 h")]
    T -- "GET /api/jobs/:id/file" --> B
```

<table>
  <tr>
    <td width="33%" align="center" valign="top"><b>Lookup</b><br><sub>yt-dlp says what a link offers; choices are heights, so they survive YouTube changing its formats.</sub></td>
    <td width="33%" align="center" valign="top"><b>Polite mode</b><br><sub>Random gaps between a site's downloads and pauses between requests, so it looks like a person.</sub></td>
    <td width="33%" align="center" valign="top"><b>Cookies last</b><br><sub>Requests go without your login first, and repeat with it only if YouTube demands it.</sub></td>
  </tr>
</table>

<p align="center"><img src="docs/readme/divider.svg" width="100%" height="48" alt=""></p>

<h3 align="center">Configuration</h3>
<p align="center">Environment variables on the container; all of them, and the API, in <a href="docs/guide.md">the guide</a>.</p>

```sh
MAX_PARALLEL_DOWNLOADS=4     # at once; the rest wait, priority first
SPEED_LIMIT_KBPS=0           # starting total limit (0 = none)
POLITE_MODE=1                # pace traffic per site
JOB_TTL_HOURS=6              # how long finished files stay
COOKIES_FILE=                # a mounted cookies.txt, if none was uploaded
```

<p align="center"><img src="docs/readme/divider.svg" width="100%" height="48" alt=""></p>

<h3 align="center">Development</h3>
<p align="center">Python 3.11, FFmpeg, Deno, Node 20+ and pnpm.</p>

```sh
cd backend && pip install -r requirements.txt && python manage.py runserver 8000
cd frontend && pnpm install && pnpm dev          # the UI on :3000, talking to :8000
docker build -t video-grabber .                  # the image; --no-cache for the newest yt-dlp
```

```
backend/      Django API: the job pool, lookups, yt-dlp runner
frontend/     Next.js: the TV wall, served by Django as a static export
desktop/      the desktop app (Tauri) and its native engine
extension/    the Chrome and Firefox extension
site/         the download page
```

<p align="center"><img src="docs/readme/divider.svg" width="100%" height="48" alt=""></p>

<h3 align="center">Video Grabber</h3>
<p align="center"><a href="#video-grabber">Back to top</a> &nbsp;·&nbsp; <a href="https://video-grabber.prodigycorp.workers.dev">Download</a> &nbsp;·&nbsp; <a href="docs/guide.md">The guide</a> &nbsp;·&nbsp; <a href="https://hub.docker.com/r/sami999/video-grabber">Docker Hub</a></p>
<p align="center"><sub>Built on <a href="https://github.com/yt-dlp/yt-dlp">yt-dlp</a>, <a href="https://ffmpeg.org">FFmpeg</a> and <a href="https://deno.com">Deno</a>. The video in the screenshots is Big Buck Bunny © Blender Foundation, <a href="https://creativecommons.org/licenses/by/3.0/">CC BY 3.0</a>. Only download what you have the right to.</sub></p>
<p align="center"><sub>Made by <a href="https://github.com/sami999khan999">sami999khan999</a></sub></p>
