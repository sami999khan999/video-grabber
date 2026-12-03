# Video Grabber Desktop: Rust app for Windows and Linux, plus an IDM-style extension

## Context

Today Video Grabber runs as a Docker container: Django + yt-dlp + a Next.js "TV wall" UI on `localhost:7845`. The browser extension is a remote control for that server.

The goal is an installable desktop app for **Windows and Linux** that works like IDM:
- it lives in the tray and starts with the system;
- files go straight into download folders;
- direct files download over several connections;
- it takes over ordinary browser downloads;
- it watches the clipboard;
- it has a scheduler.

The extension gets a **floating "Download this video" button on every playing video**. Every current feature stays: popup, playlists and mass grab, Load more, live progress, speed limit, priority, pause/resume, right-click menu, YouTube login sync, "any site" stream detection, badge and notifications.

Decisions already made:
- **Keep Docker.** The Docker/Django version stays as it is. The desktop app goes in a new `desktop/` folder and speaks the **same API**, so the extension and the web UI work with either.
- **Reuse the TV wall.** The app window shows the existing Next.js wall UI.
- **Overlay click.** It opens an inline quality menu on the video.
- **Extras.** Multi-connection downloads, catching browser downloads, clipboard watch and a scheduler.
- **Tools.** yt-dlp, ffmpeg and deno are downloaded on first run. yt-dlp then updates itself.
- **Packages.** Windows gets an NSIS `.exe` and an `.msi`. Linux gets an **AppImage and a `.deb`**.
- **Folders.** IDM-style category folders.
- **Launching.** The extension can **start the app** through native messaging, and the app also starts at login.

## Architecture

```
desktop/
  Cargo.toml              workspace
  engine/                 lib crate: jobs, yt-dlp runner, formats, limiter, proxy, segmented downloader,
                          scheduler, persistence, tools manager, axum API (all of the API lives here)
  server/                 tiny bin: runs the engine headless (dev + CI + contract tests, no GUI)
  app/ (src-tauri)        Tauri 2 shell: tray, window, autostart, single-instance, clipboard watch,
                          native-messaging registration, first-run tool download screen
```

**Key choices:**
- **yt-dlp runs as a separate program, controlled through its command line.** It is not embedded.
  - `-J --flat-playlist` gives info as JSON.
  - Downloads use `--newline --progress --progress-template "download:VGP %(progress)j %(info.format_id)j"` and `"postprocess:VGPP %(progress)j"`, plus `--print after_move:VGFILE %(filepath)j`.
  - Rust reads stdout line by line.
- **One throttling proxy covers speed limit, priority and total speed.**
  - The engine runs a local HTTP CONNECT proxy on `127.0.0.1:<random>`.
  - Each yt-dlp process gets `--proxy http://<jobId>:x@127.0.0.1:<port>`, so the proxy knows which job each tunnel belongs to.
  - Every byte flowing to yt-dlp passes through Rust. That gives a global limiter (port the GCRA scheme from `backend/apps/downloader/limits.py`), the priority "hold back the others" rule (port `_hold_back`), and the true total-speed meter (port `Throughput`).
  - Limit changes take effect at once, just as now. The proxy also does force-IPv4 (`FORCE_IPV4`).
- **Pause, resume and cancel.**
  - Pause and cancel kill the whole process tree: a process group on Linux, a Job Object on Windows (`command-group` crate).
  - Resume re-runs yt-dlp in the same work folder, and yt-dlp continues from its `.part` files, the same mechanism as today.
- **`disguise.py` becomes a yt-dlp plugin.** It strips image headers from fake-image HLS fragments. It ships as `yt_dlp_plugins/` and is loaded with `--plugin-dirs`; its import-time patch of `FragmentFD._append_fragment` is copied verbatim.
- **Direct files skip yt-dlp.** Detected MP4/MP3 files and caught browser downloads use a Rust **segmented downloader**:
  - It uses `reqwest` with Range requests, 8 connections by default (up to 16).
  - When a connection finishes early it takes half of another's remaining range.
  - Its state is a `.vgpart.json` sidecar, so downloads resume after a crash or reboot.
  - Its traffic goes through the same limiter.
- **The UI is served by the engine.**
  - axum serves `frontend/out` from the root, embedded with `rust-embed`, and the API from `/api/`.
  - The Tauri window just opens `http://127.0.0.1:7845/`. Being same-origin, it needs no CORS and no `NEXT_PUBLIC_API_BASE` change.
  - Desktop-only actions are **HTTP endpoints, not Tauri IPC**, so the same frontend code works with Docker: show in folder, pick a folder (the native dialog opens on the server side), open the app window.
- **Security.**
  - The API binds to `127.0.0.1` only.
  - Requests are rejected unless the `Host` header is `127.0.0.1`/`localhost` (this stops DNS-rebinding attacks).
  - CORS allows only the app's own origin and `chrome-extension://…` / `moz-extension://…` origins.
  - POST bodies must be `application/json` or multipart. This forces a CORS preflight, so other websites can't trigger downloads.

## Phases

### Phase 1: engine with full API parity (the extension and web UI work unchanged)
1. **Scaffold the `desktop/` workspace.** Add a `tools` module that finds or downloads yt-dlp (`yt-dlp_linux` / `yt-dlp.exe`), ffmpeg (yt-dlp/FFmpeg-Builds) and deno into the app data dir. It checks SHA-256 files and runs `yt-dlp -U` once a day. yt-dlp gets `--ffmpeg-location` and `--js-runtimes deno:<path>`.
2. **Port `services.py` → `engine/src/info.rs`.**
   - Cover all of it: the 10-minute info cache keyed by (url, start); per-height `h<N>` formats via `_likely_pick`; the "best" entry; the audio choices (`audio`, `audio-opus`, `audio-mp3`); the size estimate; portrait using the short side.
   - Port yt-dlp's `get_compatible_ext` (mp4 vs mkv) exactly. Read the codec set from yt-dlp's source.
   - Port playlist building, Mix and feed handling (`mix_video_url`, `playing_playlist`, endless lists 100 at a time with `next_start`/`start`), and `current`.
3. **Port `ytdlp.py`.**
   - Cookies (stored file vs. per-request text in a temp file, deleted after the request).
   - Anonymous-first, then a retry with the login (`SIGN_IN_NEEDED` regex, empty-playlist fallthrough).
   - `player_client=default,web_safari`.
   - `clean_headers`, `parse_cookie_text` and `clean_error`, with the exact messages.
4. **Port `jobs.py` → `engine/src/jobs.rs`.** It uses tokio. Port all of the following:
   - Job fields and statuses, exactly the JSON from `jobs.py:173-197`.
   - The dispatcher: `MAX_PARALLEL_DOWNLOADS` (default 4), with the priority job taking a slot of its own.
   - The 2-attempt retry on 403 or network errors.
   - The progress formula `(index+fraction)/streams*100` capped at 99. Stream changes are detected by filename change, which is the "no restart" fix.
   - The stage names, the "Got 720p instead of 1080p" notice, pause/resume/cancel/remove/retry/clear semantics, and the politeness gate (`politeness.py`).
   - Format selector strings, copied verbatim from `jobs.py:45-92`.
5. **Persistence (new on desktop).**
   - Jobs go to `jobs.json` in the app data dir, so history and queued or paused jobs survive a restart.
   - Settings go to `settings.json`. Cookies stay in the same files as today.
   - The TTL sweep only drops old entries from the list. **It never deletes the user's files.** "Remove" deletes files only for unfinished jobs.
6. **Files and categories.**
   - Each job works in `<category dir>/.vg-work/<id>/`, then moves its result into the category folder.
   - Name clashes get ` (1)`, ` (2)` suffixes. File names are cleaned the same way as `safe_title`.
   - Categories, each folder changeable in settings:

     | Folder | Contents |
     |---|---|
     | Video | video downloads |
     | Music | audio formats |
     | Programs | exe, msi, deb, AppImage, rpm |
     | Compressed | zip, rar, 7z, tar.* |
     | Documents | pdf, doc*, xls*, ppt*, epub |
     | Other | everything else |

     They all live under `~/Downloads/Video Grabber/`.
   - `/jobs/<id>/file/` still serves the file, for remote use.
7. **The API in axum.** Every route in `backend/apps/downloader/urls.py` with the same shapes, status codes, trailing slashes and both error shapes:
   - SSE with `retry: 2000`, the full list `{jobs, speed}` at most 4 times a second, and a `: ping` every 15 s.
   - `Content-Disposition` exposed to the browser.
   - **Additions that Docker simply lacks:**
     - `/api/status/` gains `app: "desktop"`, `version`, `features: ["direct","reveal","schedule","folders","catch"]`, `saves_to_disk: true`.
     - New endpoints: `POST /api/jobs/<id>/reveal/`, `POST /api/app/show/ {url?}`, `POST /api/pick-folder/`.
     - Job items may carry `mode: "direct"`, `filename` and `size`.
     - `/api/settings/` gains `folders`, `schedule`, `catch` and `clipboard`.

### Phase 2: Tauri desktop shell
- **Window and tray.**
  - Tray menu: Open, Pause all / Resume all, speed limit presets, Quit.
  - Closing the window hides it to the tray.
  - Single-instance plugin: a second launch focuses the running window.
  - Autostart plugin, on by default.
- **Notifications** when a download is done or fails, with "Open folder" and "Open file".
- **First-run screen** that downloads the tools with a progress bar. A settings section shows the yt-dlp version and an "Update now" button.
- **Native messaging host.** The app binary runs with `--native-messaging` and acts as the host.
  - On every start the app (re)writes the host manifests:
    - **Linux:** `~/.config/{google-chrome,chromium,BraveSoftware/Brave-Browser,microsoft-edge,vivaldi}/NativeMessagingHosts/` and `~/.mozilla/native-messaging-hosts/`.
    - **Windows:** HKCU registry keys for Chrome, Edge, Brave and Firefox.
  - When called, the host starts the app detached if port 7845 doesn't answer, waits until it is ready, and replies `{ok}`.
- **Frontend changes, all gated on `status.app === "desktop"`.** Docker behaviour stays the same.
  - The auto browser-save in `frontend/src/hooks/use-jobs.ts:28` is turned off. The "Save" button becomes "Show in folder" (`src/lib/api.ts` `saveJobFile`, `JobsPanel.tsx:146`).
  - New settings menu with download folders, scheduler, catch-downloads rules and clipboard on/off.
  - Cookie wording changed (`CookiesPanel.tsx:144,154`).

### Phase 3: extension, desktop-aware plus the floating video button
- **Desktop awareness** (`extension/src/shared.js`, `popup.js`, `options.js`, `options.html`).
  - When `status.app === "desktop"`:
    - auto-save and "Save file" become "Show in folder" (`background.js:144-147`, `popup.js:867`);
    - "Open station" calls `/api/app/show/` (`popup.js:212`).
  - The offline card says "Start Video Grabber" with a **Start** button (native messaging), and keeps the Docker commands under "Running it with Docker?" (`popup.js:195-199`, `shared.js:146,197-201`, `options.js:29-36,63`, `options.html:270-284`).
  - `VG.api` tries a native-messaging launch once when the server is offline, then retries.
  - Add the `"nativeMessaging"` permission, and a fixed `key` in the Chrome manifest so the extension ID stays stable for the host manifest. In `extension/build.mjs`, set the key in the chrome target only.
- **Floating button** (new `extension/src/overlay.js` + `overlay.css`).
  - It is registered with `chrome.scripting.registerContentScripts`, with `allFrames: true` and `matchAboutBlank`.
  - It runs on YouTube always (the extension already has permission there) and on every site once the existing "any site" permission is granted (`VG.ALL_SITES`). Setting: "Show download button on videos" (default on), plus a "Hide on this site" list.
  - **Behaviour:**
    - A capture-phase `play`/`playing` listener on `document` catches every `<video>`, including ones added later.
    - The button is a closed **shadow-DOM** element placed at the video's top-right. It follows scroll, resize and fullscreen (it is re-attached inside `document.fullscreenElement`) and fades after 3 s without mouse movement, like IDM.
    - Videos smaller than 200×120 are skipped.
  - **Click flow.**
    - The content script asks the background for options: `{type:"overlay-info", pageUrl, frameUrl}`.
    - The background reuses the context-menu logic in `background.js:41-83`:
      1. `freshYouTubeLogin()`;
      2. `POST /info/` with the page or frame URL;
      3. if that fails, the detected streams for `sender.tab.id` (`VG.detectedMedia`).
    - It returns the formats, and the inline menu shows them (4K…144p, M4A/Opus/MP3, file sizes).
    - Picking one sends `{type:"overlay-grab", items}`. The background then runs `POST /jobs/`, `track` and `notify`.
    - For playlists the menu adds "Whole playlist ▸ Best / 1080p / 720p / MP3" (this queues every entry) and "Pick videos…", which opens the app window's playlist picker through `/api/app/show/?url=`.
- **Catch browser downloads** (`background.js`, only when `features` includes `catch` and the app is online).
  - `chrome.downloads.onCreated` fires for each download. It is caught when it matches the extension list in settings and is ≥ 1 MB; unknown size is caught too. Any running server is skipped.
  - Caught downloads are cancelled and erased in the browser, then sent as `mode:"direct"` with the referrer, cookies for that URL and the filename. If the app refuses, the extension re-issues `chrome.downloads.download`.
  - Alt-click (or the toggle) bypasses catching.
- **No feature removed.** Popup, playlists, Load more, presets, context menu, badge, notifications and YouTube sync all keep working.
- The version becomes **2.0.0**, and the release folders are rebuilt with `node extension/build.mjs`.

### Phase 4: IDM extras in the engine
- **Segmented downloader** (`engine/src/direct.rs`), as described in the architecture. Detected "Video file" media (`kind: "file"`) and caught downloads use it. The per-job speed shown is real and the progress is smooth.
- **Clipboard watch** (Tauri, polling with `arboard` once a second).
  - A copied http(s) link is offered when it is either a site yt-dlp supports (a cheap check: known host list, with `/info/` on demand) or a direct file with a catchable extension.
  - The offer is a small notification ("Download?"). Clicking it opens the window with `?url=`; the wall already handles `?url=` in `page.tsx:112-117`.
  - It can be turned off in settings.
- **Scheduler** (`engine/src/schedule.rs`).
  - Settings: days, start and stop times, and "only scheduled jobs" vs "whole queue".
  - Outside the window, queued jobs stay `queued` with the stage "Scheduled for 02:00". At the stop time, running jobs are paused, and they resume at the next start.
  - Option when the queue empties: nothing, sleep or shut down.
  - A "Start at…" choice is added to the grab menu in the wall.

### Phase 5: packaging and release
- **Tauri bundles:**
  - Windows: NSIS `.exe` (per-user, no admin needed) and `.msi`. The WebView2 bootstrapper is embedded.
  - Linux: AppImage and `.deb`. The `.deb` depends on `libwebkit2gtk-4.1-0` and `libayatana-appindicator3-1`.
- **GitHub Actions** `desktop-release.yml` runs `tauri-action` on ubuntu-22.04 and windows-latest for each `desktop-v*` tag, and attaches the installers and the extension zip to the GitHub Release.
- **`tauri-plugin-updater`** updates the app itself from GitHub Releases.
- **README:**
  - A "Desktop app" section next to the Docker quick start.
  - An extension README update covering the overlay and catching downloads.
  - A note that unsigned Windows builds show a SmartScreen prompt.

## Reused as-is or ported verbatim
- Format selector strings, presets, MP3 postprocessor: `backend/apps/downloader/jobs.py:45-92`
- Info and format building: `backend/apps/downloader/services.py`
- Cookie, header and error logic: `backend/apps/downloader/ytdlp.py`, `jobs.py:95-124`
- Limiter and meter: `backend/apps/downloader/limits.py`. Politeness: `politeness.py`. Fragment fix: `disguise.py` (as a plugin).
- Wall UI: `frontend/` (already `output: "export"`, `next.config.ts:5`)
- Extension: context-menu grab flow `background.js:41-83`, `VG.detectedMedia`, `cookieTextFor`, `freshYouTubeLogin`, and the `track`/`notify` handlers

## Verification
1. **Unit tests** (`cargo test -p engine`):
   - Format building against saved `yt-dlp -J` fixtures (YouTube video, portrait Short, playlist, Mix, a generic site), with expected output produced by the Python `services.py` from the same fixtures.
   - `get_compatible_ext`, `clean_error`, `parse_cookie_text`, `clean_headers`.
   - Progress parsing from recorded yt-dlp output lines.
   - The GCRA limiter.
   - The segmented downloader against an in-process axum file server that supports Range requests, with a resume test that kills it partway through.
2. **API contract test** (`desktop/tests/contract.mjs`): runs the same request script against Django (`backend`, port 8000) and `desktop/server` (port 7845), and compares JSON keys, types and status codes for every route, including SSE frames.
3. **Manual end-to-end on Linux (CachyOS) and on a Windows VM, using the AppImage, `.deb` and NSIS builds:**
   - First run downloads the tools.
   - A 1080p YouTube video lands in `Video/`.
   - An MP3 lands in `Music/`.
   - A playlist and a Mix work, including Load more.
   - Pause, resume, priority and the speed limit change running downloads live.
   - A restart keeps the job list.
   - The extension offline card's **Start** button launches the app.
   - The overlay button appears on YouTube, on an embedded player in an iframe and on a generic HLS site; its menu queues the right quality.
   - A `.zip` browser download is caught and downloads over 8 connections.
   - A copied link brings up the clipboard offer.
   - The scheduler holds and starts the queue.
4. **Docker regression:** the Docker image is unchanged. The extension 2.0.0 and the frontend still work against it (no desktop features shown).
