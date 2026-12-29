// Popup: shows the qualities for the current tab, queues downloads, and lists live progress.
// Titles and thumbnails come from websites, so everything is built with text nodes (no innerHTML).

const $ = (id) => document.getElementById(id);

/** Tiny element builder: h("div", { class: "x" }, child, "text") */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "class") el.className = value;
    else el.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

const icon = (paths) => {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
};
const ICONS = {
  save: ["M12 3v12", "m7 10 5 5 5-5", "M5 21h14"],
  cancel: ["M18 6 6 18", "M6 6l12 12"],
  retry: ["M3 12a9 9 0 1 0 3-6.7L3 8", "M3 3v5h5"],
  bolt: ["M13 2 3 14h9l-1 8 10-12h-9l1-8z"],
  pause: ["M8 5v14", "M16 5v14"],
  stop: ["M6 6h12v12H6z"],
  play: ["M7 4v16l13-8z"],
  check: ["M20 6 9 17l-5-5"],
  chevron: ["m6 9 6 6 6-6"],
  gauge: ["m12 14 4-4", "M3.34 19a10 10 0 1 1 17.32 0"],
  copy: ["M8 8h12v12H8z", "M4 16V4h12"],
  external: ["M15 3h6v6", "M10 14 21 3", "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"],
};

// Only show pictures that come from a real web address
const safeImage = (url) => (url && /^https?:\/\//.test(url) ? `url("${url.replace(/["\\]/g, "")}")` : "");

const state = {
  server: "",
  autoSave: true,
  tabUrl: "",
  source: null,
  selectedFormats: new Set(),
  selectedEntries: new Set(),
  preset: "best",
  jobs: [],
  stream: null,
  // Server not answering: the popup shows the "off air" card and reconnects on its own
  offline: false,
  // The desktop app answers (files go straight to its folders) rather than the Docker server
  desktop: false,
  // Last link tuned in, so it can be looked up again once the server is back
  lastUrl: "",
  tabId: null,
  tabTitle: "",
  // What the background script saw this tab play
  detected: [],
  // Headers and login that go with the current source (for a detected stream)
  sourceExtra: {},
  allSites: false,
  // Jobs removed here that the server may still be listing
  removing: new Set(),
  // The source is this tab's page (or the video it plays), so it's kept for the next opening
  remember: false,
  // When the source was looked up
  sourceAt: 0,
  // The playlist "Only the playing one" left, with its choices, to go back to without a lookup
};

// --- start-up ------------------------------------------------------------------

async function init() {
  const settings = await VG.getSettings();
  state.server = settings.server;
  state.autoSave = settings.autoSave;
  $("server-label").textContent = new URL(state.server).host;

  $("open-options").addEventListener("click", () => chrome.runtime.openOptionsPage());
  $("open-station").addEventListener("click", openStation);
  $("grab").addEventListener("click", grab);
  $("clear").addEventListener("click", () => {
    const done = shownJobs().filter((j) => !VG.isActive(j));
    removeJobs(done, `Cleared ${done.length} finished`);
  });
  $("clear-all").addEventListener("click", () => {
    const all = shownJobs();
    removeJobs(all, `Removed ${all.length} download${all.length === 1 ? "" : "s"}`);
  });
  $("pause-all").addEventListener("click", () =>
    shownJobs().filter(VG.canPause).forEach((j) => run(VG.api(`/jobs/${j.id}/pause/`, { method: "POST" }))),
  );
  $("resume-all").addEventListener("click", () =>
    shownJobs()
      .filter((j) => j.status === "paused")
      .forEach((j) => run(VG.api(`/jobs/${j.id}/resume/`, { method: "POST" }))),
  );
  $("retry-failed").addEventListener("click", () => shownJobs().filter(failed).forEach(retryJob));
  $("undo").addEventListener("click", undoRemove);
  addEventListener("pagehide", () => pendingRemoval?.commit());
  // Paste (outside a text box) or drop a link anywhere in the popup to look it up
  const linkIn = (text) => text?.split(/\s+/).find((w) => /^https?:\/\/\S+$/i.test(w));
  const takeLink = (link) => {
    $("link").value = link;
    showTab("page");
    tune(link);
  };
  document.addEventListener("paste", (e) => {
    if (e.target.closest?.("input, textarea, [contenteditable]")) return;
    const link = linkIn(e.clipboardData?.getData("text"));
    if (!link) return;
    e.preventDefault();
    takeLink(link);
  });
  document.addEventListener("dragover", (e) => e.preventDefault());
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    const link = linkIn(e.dataTransfer?.getData("text/uri-list")) || linkIn(e.dataTransfer?.getData("text/plain"));
    if (link) takeLink(link);
  });
  setupSpeedMenu();
  $("link-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const link = $("link").value.trim();
    if (link) {
      showTab("page");
      tune(link);
    }
  });
  $("tab-page").addEventListener("click", () => showTab("page"));
  $("tab-jobs").addEventListener("click", () => showTab("jobs"));
  state.scrollbars = [GlassScroll.attach($("page-panel")), GlassScroll.attach($("jobs-panel"))];

  if (!(await VG.hasAccess(state.server))) {
    $("access").hidden = false;
    $("access-server").textContent = state.server;
    $("source").hidden = true;
    $("grant").addEventListener("click", async () => {
      if (await VG.requestAccess(state.server)) location.reload();
    });
    return;
  }

  checkServer();
  connectJobs();

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  state.tabUrl = tab?.url || "";
  state.tabId = tab?.id ?? null;
  state.tabTitle = tab?.title || "";
  state.allSites = await VG.hasAllSites();
  if (state.tabId != null) {
    state.detected = await VG.detectedMedia(state.tabId);
    renderDetected();
    // Streams under another name show up once the server has looked at them
    chrome.runtime.sendMessage({ type: "check-media", tabId: state.tabId }).catch(() => {});
    // Keep the list current while the popup is open
    chrome.storage.onChanged.addListener((changes, area) => {
      const change = changes[VG.mediaKey(state.tabId)];
      if (area !== "session" || !change) return;
      state.detected = VG.tidyMedia(change.newValue);
      renderDetected();
    });
  }
  const isWebPage = /^https?:\/\//.test(state.tabUrl) && !state.tabUrl.startsWith(state.server);
  const saved = isWebPage && (await recallPage());
  if (saved) await restorePage(saved);
  else if (isWebPage) tune(state.tabUrl, { pageTune: true });
  else renderSource({ placeholder: "Open a video or playlist page, or paste a link below." });
}

async function checkServer() {
  try {
    const status = await VG.serverStatus({ fresh: true });
    state.desktop = VG.isDesktop(status);
    // The app runs on this computer: its name says more than an address
    $("server-label").textContent = state.desktop ? "Desktop app" : new URL(state.server).host;
    $("server-label").title = state.server;
    setLink(true);
    renderJobs();
    const parallel = status.max_parallel ? `${status.max_parallel} parallel` : "all at once";
    $("link-dot").title = `Connected · ${parallel} · ${status.cookies ? "cookies on" : "no cookies"}`;
    // Servers older than the speed limit don't send it
    if (status.speed_limit_kbps != null) renderSpeedLimit(status.speed_limit_kbps);
  } catch (err) {
    setLink(false);
    $("link-dot").title = err.message;
    if (err.offline) setOffline(true);
    else renderSource({ error: err.message });
  }
}

/** The Live / Offline pill in the header. */
function setLink(ok) {
  $("link-dot").className = `dot ${ok ? "ok" : "bad"}`;
  $("link-text").textContent = ok ? "Live" : "Offline";
}

function setOffline(on) {
  if (state.offline === on) return;
  state.offline = on;
  if (on) {
    state.source = null;
    renderOffline();
  }
  renderJobs();
  updateGrab();
}

/** Back on air: check the server again and look the last link up again. */
async function reconnect() {
  state.offline = false;
  renderSource({ placeholder: "Reconnecting…" });
  await checkServer();
  if (state.offline) return;
  renderJobs();
  if (state.lastUrl) tune(state.lastUrl);
  else renderSource({ placeholder: "Open a video or playlist page, or paste a link below." });
}

function renderOffline() {
  const box = $("source");
  const local = VG.isLocal(state.server);
  const note = h("p", { class: "meta start-note", "aria-live": "polite" });
  const start = async (e) => {
    const button = e.currentTarget;
    button.disabled = true;
    button.textContent = "Starting…";
    if (await VG.startApp()) return reconnect();
    button.disabled = false;
    button.textContent = "Start Video Grabber";
    note.textContent = "The Video Grabber app isn't installed on this computer (or couldn't start). Install it, or run the Docker server below.";
    docker.open = true;
  };
  const docker = h(
    "details",
    { class: "docker" },
    h("summary", {}, "Running it with Docker?"),
    h("pre", {}, "docker compose up -d"),
    h("p", { class: "meta" }, "in the project folder, or:"),
    h("pre", {}, VG.runCommand(state.server)),
  );
  if (!local) docker.open = true;
  box.replaceChildren(
    h(
      "div",
      { class: "offline" },
      h("div", { class: "off-tv" }, h("img", { src: "icons/icon-128.png", alt: "" }), h("span", { class: "sticker red" }, "Off air")),
      h("h1", { class: "title" }, "Video Grabber isn't running"),
      h("p", { class: "meta" }, `Nothing answers at ${state.server}. Start it and this popup reconnects by itself.`),
      h(
        "div",
        { class: "offline-actions" },
        local && h("button", { class: "btn yellow small", onclick: start }, "Start Video Grabber"),
        h("button", { class: `btn small ${local ? "" : "yellow"}`, onclick: reconnect }, "Try again"),
        h("button", { class: "btn small", onclick: () => chrome.runtime.openOptionsPage() }, "Settings"),
      ),
      note,
      docker,
    ),
  );
}

function openStation() {
  // The TV wall in a browser tab, at this link when there is one (the app serves it too)
  const link = state.source?.webpage_url || "";
  chrome.tabs.create({ url: link ? `${state.server}/?url=${encodeURIComponent(link)}` : state.server });
}

// --- tune in --------------------------------------------------------------------

/**
 * Look a link up on the server. `media` is a stream this tab was seen playing: it carries the
 * page's headers, and its title (yt-dlp only sees a file name there).
 */
async function tune(url, { media = null, pageTune = false, fresh = false } = {}) {
  state.lastUrl = url;
  if (state.offline) return;
  state.source = null;
  state.remember = pageTune;
  updateGrab();
  renderSource({ loading: url });
  try {
    if (VG.isYouTube(media ? media.pageUrl : url)) await VG.freshYouTubeLogin();
    const cookies = await VG.cookieTextFor(media ? [media.pageUrl, media.url] : [url]);
    state.sourceExtra = { ...(media ? { headers: media.headers } : {}), ...(cookies ? { cookies } : {}) };
    const source = await VG.info({ url, ...state.sourceExtra }, { fresh });
    if (media && source.kind === "video") {
      source.title = media.title || source.title;
      source.webpage_url = media.url;
    }
    if (state.lastUrl !== url) return; // tuned to something else meanwhile
    state.source = source;
    state.sourceAt = Date.now();
    if (source.kind === "video") {
      state.selectedFormats = new Set(source.formats.length ? [source.formats[0].format_id] : []);
    } else {
      state.selectedEntries = new Set(source.entries.map((e) => e.id));
    }
    renderSource({ source });
  } catch (err) {
    if (err.offline) setOffline(true);
    else if (pageTune && state.detected.length)
      // Not a dead end: the video this page plays is right below
      renderSource({ placeholder: "This site isn't supported directly, but the video it plays is below. Grab it from there." });
    else
      renderSource({
        error: err.message,
        hint: pageTune ? detectHint() : null,
        settings: pageTune && !state.allSites && !state.detected.length,
      });
  }
  updateGrab();
}

/** Fix YouTube's bot check: send this browser's login to the server, then try the link again. */
async function sendYouTubeLogin(button) {
  if (!(await VG.hasYouTube())) {
    // The permission prompt needs a full page; Settings has the button for it
    chrome.tabs.create({ url: chrome.runtime.getURL("options.html#youtube") });
    return;
  }
  button.disabled = true;
  button.textContent = "Sending…";
  const result = await chrome.runtime.sendMessage({ type: "sync-youtube" });
  if (!result.ok) {
    renderSource({ error: result.error });
    return;
  }
  if (state.lastUrl) tune(state.lastUrl, { pageTune: state.lastUrl === state.tabUrl, fresh: true });
}

/** What to try when the page itself isn't supported. */
function detectHint() {
  if (state.detected.length) return "This page's own link didn't work, but the video it plays is listed below. Grab it from there.";
  if (!state.allSites) return "Turn on \"Detect videos on any site\" in Settings, play the video for a moment, then open this popup again.";
  return "Play the video for a few seconds, then open this popup again: the stream it plays will show up here.";
}

const KIND = { hls: "HLS stream", dash: "DASH stream", smooth: "Smooth stream", hds: "HDS stream", stream: "Video stream", file: "Video file" };

function renderDetected() {
  const box = $("detected");
  box.hidden = state.detected.length === 0;
  if (box.hidden) return;
  box.replaceChildren(
    h("div", { class: "section-head" }, h("span", { class: "sticker lime" }, "Playing on this page"), h("span", { class: "meta" }, `${state.detected.length} found`)),
    h(
      "ul",
      { class: "media-list" },
      state.detected.map((m) => {
        const where = (() => {
          try {
            const u = new URL(m.url);
            return `${u.hostname}${u.pathname}`;
          } catch {
            return m.url;
          }
        })();
        return h(
          "li",
          { class: "media" },
          h(
            "div",
            { class: "media-info" },
            h("b", {}, `${KIND[m.kind]}${m.ext && m.kind === "file" ? ` · ${m.ext.toUpperCase()}` : ""}${m.size ? ` · ${VG.formatBytes(m.size)}` : ""}`),
            h("small", { title: m.url }, where),
          ),
          m.kind !== "file" && h("button", { class: "btn ghost", title: "List the qualities in this stream", onclick: () => tune(m.url, { media: m }) }, "Qualities"),
          h("button", { class: "btn small yellow", onclick: (e) => grabMedia(m, e.currentTarget) }, "Grab"),
        );
      }),
    ),
  );
}

async function grabMedia(media, button) {
  button.disabled = true;
  try {
    const cookies = await VG.cookieTextFor([media.pageUrl, media.url]);
    const item = { url: media.url, format_id: "best", label: KIND[media.kind], title: media.title || state.tabTitle, headers: media.headers };
    if (cookies) item.cookies = cookies;
    const { jobs } = await VG.api("/jobs/", { method: "POST", body: { items: [item] } });
    await chrome.runtime.sendMessage({ type: "track", ids: jobs.map((j) => j.id) });
    button.textContent = "Queued!";
    setTimeout(() => showTab("jobs"), 600);
  } catch (err) {
    if (err.offline) setOffline(true);
    else renderSource({ error: err.message });
    button.disabled = false;
  }
}

function renderSource({ loading, error, hint, settings, placeholder, source }) {
  const box = $("source");
  box.replaceChildren();

  if (loading) {
    box.append(h("div", { class: "placeholder" }, h("span", { class: "spinner" }), "Reading the page…"));
    return;
  }
  if (placeholder) {
    box.append(
      h(
        "div",
        { class: "placeholder" },
        h("div", { class: "tv big" }, h("div", { class: "tv-screen static" }, h("span", { class: "sticker light" }, "No signal")), tvFoot()),
        h("p", {}, placeholder),
      ),
    );
    return;
  }
  if (error) {
    const cookies = /cookies/i.test(error) && /bot|sign/i.test(error);
    box.append(
      ...[
        // Color bars and a gold headline, like a channel that lost its signal
        h(
          "div",
          { class: "lost" },
          h("div", { class: "tv big red" }, h("div", { class: "tv-screen bars" }, h("span", { class: "sticker red" }, "Lost")), tvFoot()),
          h("h1", { class: "title" }, cookies ? "YouTube wants a login" : "No signal here"),
          h("p", { class: "lost-msg" }, error),
        ),
        cookies && h("p", { class: "meta" }, "The server needs your YouTube login. The extension can send it from this browser:"),
        cookies && h("button", { class: "btn small yellow", onclick: (e) => sendYouTubeLogin(e.currentTarget) }, "Send my YouTube login"),
        hint && h("p", { class: "tip" }, h("span", { class: "sticker yellow" }, "Tip"), h("span", {}, hint)),
        settings && h("button", { class: "btn small yellow", onclick: () => chrome.runtime.openOptionsPage() }, "Open Settings"),
      ].filter(Boolean),
    );
    return;
  }

  if (source.kind === "video") renderVideo(box, source);
  else renderPlaylist(box, source);
}

/** Knobs and a red light under a TV screen. */
const tvFoot = () => h("div", { class: "tv-foot" }, h("span", { class: "knob" }), h("span", { class: "led" }), h("span", { class: "knob" }));

/** Small picture beside the kind, title and details: the list below gets the room. */
function sourceHead(source, kind, tone, meta) {
  return h(
    "div",
    { class: "src-head" },
    h("div", { class: `tv ${tone}` }, h("div", { class: "tv-screen", style: `background-image:${safeImage(source.thumbnail)}` }), tvFoot()),
    h(
      "div",
      { class: "src-text" },
      h("span", { class: `sticker ${tone}` }, kind),
      h("h1", { class: "title", title: source.title }, source.title),
      h("p", { class: "meta" }, meta.filter(Boolean).join(" · ")),
    ),
  );
}

function renderVideo(box, source) {
  box.append(sourceHead(source, "Single video", "yellow", [source.uploader, source.duration ? VG.formatDuration(source.duration) : ""]));

  const bank = (label, formats) => {
    if (!formats.length) return;
    box.append(h("div", { class: "group-label" }, label));
    box.append(
      h(
        "div",
        { class: "chips" },
        formats.map((f) =>
          h(
            "button",
            {
              class: "chip",
              "aria-pressed": String(state.selectedFormats.has(f.format_id)),
              title: [f.quality, f.note, f.ext.toUpperCase()].filter(Boolean).join(" · "),
              onclick: (e) => {
                const on = !state.selectedFormats.has(f.format_id);
                if (on) state.selectedFormats.add(f.format_id);
                else state.selectedFormats.delete(f.format_id);
                e.currentTarget.setAttribute("aria-pressed", String(on));
                updateGrab();
              },
            },
            h("span", { class: "chip-top" }, h("b", {}, f.quality), f.filesize ? h("small", { class: "size" }, `~${VG.formatBytes(f.filesize)}`) : ""),
            h("small", {}, [f.note, f.ext.toUpperCase()].filter(Boolean).join(" · ")),
          ),
        ),
      ),
    );
  };
  bank("Video + sound", source.formats.filter((f) => f.type === "video"));
  bank("Audio only", source.formats.filter((f) => f.type === "audio"));
}

function renderPlaylist(box, source) {
  const url = source.webpage_url || "";
  const [kind, tone] = /[?&]list=RD/.test(url) ? ["Mix", "pink"] : /youtube\.com\/(feed\/|$)/.test(url) ? ["Feed", "lime"] : ["Playlist", "teal"];
  const count = `${source.entries.length}${source.next_start ? "+" : ""} videos`;
  const allOn = source.entries.every((e) => state.selectedEntries.has(e.id));

  box.append(
    sourceHead(source, kind, tone, [source.uploader, count]),
    h("div", { class: "group-label" }, "Quality for every video"),
    h(
      "div",
      { class: "chips presets", role: "radiogroup", "aria-label": "Quality for every video" },
      VG.PRESETS.map((p) =>
        h(
          "button",
          {
            class: "chip",
            role: "radio",
            "aria-checked": String(state.preset === p.id),
            onclick: () => {
              state.preset = p.id;
              for (const el of box.querySelectorAll(".presets .chip")) el.setAttribute("aria-checked", String(el.textContent === p.label));
              updateGrab();
            },
          },
          p.label,
        ),
      ),
    ),
    h(
      "div",
      { class: "list-tools" },
      h(
        "button",
        {
          class: "btn ghost",
          onclick: () => {
            state.selectedEntries = allOn ? new Set() : new Set(source.entries.map((e) => e.id));
            redrawSource();
          },
        },
        allOn ? "Select none" : "Select all",
      ),
      h("span", { id: "selected-count", class: "meta" }),
      // box.append would print a missing button as the text "undefined"
      source.current
        ? h(
            "button",
            {
              class: "btn ghost",
              title: "Tick only the video that was playing",
              // It is already in the list: no need to look it up again
              onclick: () => {
                state.selectedEntries = new Set([source.current]);
                redrawSource();
                document.querySelector(".entry .now")?.closest(".entry").scrollIntoView({ block: "center" });
              },
            },
            "Only the playing one",
          )
        : "",
    ),
    h(
      "ul",
      { class: "entries" },
      source.entries.map((entry, i) =>
        h(
          "li",
          {},
          h(
            "button",
            {
              class: "entry",
              role: "checkbox",
              "aria-checked": String(state.selectedEntries.has(entry.id)),
              title: entry.title,
              onclick: (e) => {
                const on = !state.selectedEntries.has(entry.id);
                if (on) state.selectedEntries.add(entry.id);
                else state.selectedEntries.delete(entry.id);
                e.currentTarget.setAttribute("aria-checked", String(on));
                updateGrab();
              },
            },
            h("span", { class: "num" }, i + 1),
            h("div", { class: "mini", style: `background-image:${safeImage(entry.thumbnail)}` }),
            h(
              "span",
              { class: "entry-text" },
              h("span", { class: "entry-title" }, entry.title),
              h(
                "small",
                {},
                entry.id === source.current ? h("b", { class: "now" }, "Now playing") : "",
                [entry.duration ? VG.formatDuration(entry.duration) : "", entry.uploader].filter(Boolean).join(" · "),
              ),
            ),
            h("div", { class: "check" }),
          ),
        ),
      ),
    ),
    // History, feeds and Mixes come 100 at a time
    source.next_start
      ? h("button", { class: "btn load-more", onclick: (e) => loadMore(e.currentTarget) }, "Load more", h("span", { class: "count" }, `${source.entries.length} shown`))
      : "",
  );
}

// --- memory -------------------------------------------------------------------
// What this tab's page was looked up as, and the choices made there: opening the popup again
// shows it at once instead of asking the server (and the site) for it again

const PAGE_MEMORY_MS = 10 * 60 * 1000;

async function recallPage() {
  if (state.tabId == null) return null;
  const key = VG.pageKey(state.tabId);
  const saved = (await chrome.storage.session.get(key))[key];
  // A new page in the tab, or an old lookup: look it up again
  return saved && saved.tabUrl === state.tabUrl && Date.now() - saved.at < PAGE_MEMORY_MS ? saved : null;
}

function rememberPage() {
  if (!state.remember || !state.source || state.tabId == null) return;
  const saved = {
    tabUrl: state.tabUrl,
    lastUrl: state.lastUrl,
    at: state.sourceAt,
    source: state.source,
    selectedFormats: [...state.selectedFormats],
    selectedEntries: [...state.selectedEntries],
    preset: state.preset,
  };
  chrome.storage.session.set({ [VG.pageKey(state.tabId)]: saved }).catch(() => {});
}

async function restorePage(saved) {
  state.lastUrl = saved.lastUrl;
  // The login isn't kept with it; a later lookup ("Load more") needs it again
  const cookies = await VG.cookieTextFor([saved.lastUrl]);
  state.sourceExtra = cookies ? { cookies } : {};
  state.remember = true;
  state.source = saved.source;
  state.sourceAt = saved.at;
  state.selectedFormats = new Set(saved.selectedFormats);
  state.selectedEntries = new Set(saved.selectedEntries);
  state.preset = saved.preset;
  renderSource({ source: state.source });
  updateGrab();
}

/** Draw the current source again, keeping the place in the panel. */
function redrawSource() {
  const panel = $("page-panel");
  const scrolled = panel.scrollTop;
  renderSource({ source: state.source });
  panel.scrollTop = scrolled;
  updateGrab();
}

/** Fetch the next page of an endless list and add it below, selected like the rest. */
async function loadMore(button) {
  const source = state.source;
  button.disabled = true;
  button.firstChild.textContent = "Loading…";
  try {
    const more = await VG.info({ url: source.webpage_url, start: source.next_start, ...state.sourceExtra });
    if (state.source !== source) return; // tuned to something else meanwhile
    const known = new Set(source.entries.map((e) => e.id));
    const added = more.entries.filter((e) => !known.has(e.id));
    source.entries.push(...added);
    added.forEach((e) => state.selectedEntries.add(e.id));
    source.next_start = more.next_start;
    redrawSource();
  } catch (err) {
    button.disabled = false;
    button.firstChild.textContent = "Load more";
    button.title = err.message;
  }
}

// --- grab ---------------------------------------------------------------------

function pendingItems() {
  const source = state.source;
  if (!source) return [];
  if (source.kind === "video") {
    return source.formats
      .filter((f) => state.selectedFormats.has(f.format_id))
      .map((f) => ({
        url: source.webpage_url,
        format_id: f.format_id,
        label: f.format_id === "best" ? "best" : `${f.quality} ${f.ext}`,
        title: source.title,
        thumbnail: source.thumbnail,
        ...state.sourceExtra,
      }));
  }
  const label = VG.PRESETS.find((p) => p.id === state.preset)?.label ?? state.preset;
  return source.entries
    .filter((e) => state.selectedEntries.has(e.id))
    .map((e) => ({ url: e.url, format_id: state.preset, label, title: e.title, thumbnail: e.thumbnail, group: source.title }));
}

function updateGrab() {
  // Every change to what's chosen comes through here
  rememberPage();
  const items = state.offline ? [] : pendingItems();
  const counter = $("selected-count");
  if (counter && state.source?.kind === "playlist") counter.textContent = `${state.selectedEntries.size} selected`;
  $("grab").disabled = items.length === 0;
  $("grab-count").textContent = `x${items.length}`;
  $("grab-label").textContent =
    state.source?.kind === "playlist" ? `Grab ${VG.PRESETS.find((p) => p.id === state.preset)?.label}` : "Grab";
}

async function grab() {
  const items = pendingItems();
  if (!items.length) return;
  $("grab").disabled = true;
  try {
    const { jobs } = await VG.api("/jobs/", { method: "POST", body: { items } });
    await chrome.runtime.sendMessage({ type: "track", ids: jobs.map((j) => j.id) });
    // Untick what was just queued, so a Grab after "Load more" takes only the new videos
    if (state.source?.kind === "playlist") {
      const queued = new Set(items.map((i) => i.url));
      state.source.entries.forEach((e) => queued.has(e.url) && state.selectedEntries.delete(e.id));
      redrawSource();
    }
    $("grab-label").textContent = "Queued!";
    // Show them coming in
    setTimeout(() => {
      updateGrab();
      showTab("jobs");
    }, 600);
  } catch (err) {
    renderSource({ error: err.message });
    updateGrab();
  }
}

// --- live jobs -------------------------------------------------------------------

function connectJobs() {
  const stream = new EventSource(`${state.server}/api/jobs/stream/`);
  state.stream = stream;
  // EventSource keeps retrying while the server is down; its first success means it's back
  stream.onopen = () => {
    setLink(true);
    if (state.offline) reconnect();
  };
  stream.onerror = () => {
    setLink(false);
    if (stream.readyState !== EventSource.OPEN) setOffline(true);
  };
  stream.onmessage = (event) => {
    state.jobs = JSON.parse(event.data).jobs;
    renderJobs();
    // The background script saves and announces finished downloads
    chrome.runtime.sendMessage({ type: "jobs", jobs: state.jobs }).catch(() => {});
  };
}

const LOOK = {
  queued: ["Standby", "dark"],
  starting: ["Tuning", "teal"],
  downloading: ["Live", "yellow"],
  processing: ["Mixing", "pink"],
  merging: ["Mixing", "pink"],
  paused: ["Paused", "teal"],
  done: ["Ready", "lime"],
  error: ["Lost", "red"],
  cancelled: ["Dropped", "dark"],
};

/** "page" (what this tab offers) or "jobs" (the downloads). */
// --- speed limit ---------------------------------------------------------------

// KB/s for all downloads together; 0 is no limit
const SPEED_LIMITS = [0, 256, 512, 1024, 2048, 5120, 10240, 20480, 51200];
const formatLimit = (kbps) => (kbps < 1024 ? `${kbps} KB/s` : `${+(kbps / 1024).toFixed(1)} MB/s`);

function renderSpeedLimit(kbps) {
  state.speedLimit = kbps;
  // A limit set elsewhere that isn't one of the choices still shows
  const choices = [...new Set([...SPEED_LIMITS, kbps])].sort((a, b) => a - b);
  $("speed-list").replaceChildren(
    ...choices.map((n) =>
      h(
        "li",
        {},
        h(
          "button",
          { class: "menu-item", role: "option", "aria-selected": String(n === kbps), onclick: () => pickSpeedLimit(n) },
          h("span", {}, n ? formatLimit(n) : "No limit"),
          n === kbps ? icon(ICONS.check) : null,
        ),
      ),
    ),
  );
  $("speed-btn").replaceChildren(
    icon(ICONS.gauge),
    h("span", {}, kbps ? `Max ${formatLimit(kbps)}` : "No speed limit"),
    icon(ICONS.chevron),
  );
  $("speed-wrap").classList.toggle("on", kbps > 0);
  $("speed-wrap").hidden = false;
}

function openSpeedMenu(open) {
  $("speed-menu").hidden = !open;
  $("speed-btn").setAttribute("aria-expanded", String(open));
  // The current choice takes focus, so the arrow keys start from it
  if (open) $("speed-list").querySelector('[aria-selected="true"]')?.focus();
}

function setupSpeedMenu() {
  $("speed-btn").addEventListener("click", () => openSpeedMenu($("speed-menu").hidden));
  document.addEventListener("pointerdown", (e) => {
    if (!$("speed-wrap").contains(e.target)) openSpeedMenu(false);
  });
  $("speed-wrap").addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("speed-menu").hidden) {
      e.preventDefault();
      openSpeedMenu(false);
      $("speed-btn").focus();
    }
    if ((e.key !== "ArrowDown" && e.key !== "ArrowUp") || $("speed-menu").hidden) return;
    e.preventDefault();
    const items = [...$("speed-list").querySelectorAll("button")];
    const at = items.indexOf(document.activeElement);
    items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
  });
}

async function pickSpeedLimit(kbps) {
  openSpeedMenu(false);
  if (kbps === state.speedLimit) return;
  $("speed-btn").disabled = true;
  try {
    const { speed_limit_kbps } = await VG.api("/settings/", { method: "POST", body: { speed_limit_kbps: kbps } });
    renderSpeedLimit(speed_limit_kbps);
    $("speed-btn").title = "The most all downloads together may use";
  } catch (err) {
    // Back to what the server has, with the reason on hover
    $("speed-btn").title = err.message;
    checkServer();
  } finally {
    $("speed-btn").disabled = false;
  }
}

function showTab(name) {
  const jobs = name === "jobs";
  $("tab-page").setAttribute("aria-selected", String(!jobs));
  $("tab-jobs").setAttribute("aria-selected", String(jobs));
  $("page-panel").hidden = jobs;
  $("jobs-panel").hidden = !jobs;
  // Grabbing is about this page; the downloads have their own buttons
  $("grab-bar").hidden = jobs;
  state.scrollbars?.forEach((s) => s.update());
}

// The list is rebuilt on every progress tick; rebuilding it between a press and its release
// would swallow the click, so a rebuild waits until the button is let go
let pressing = false;
let renderLater = false;
addEventListener("pointerdown", (e) => {
  if (e.target.closest?.("#jobs")) pressing = true;
}, true);
addEventListener("pointerup", () => {
  if (!pressing) return;
  pressing = false;
  // After the click that follows this release
  setTimeout(() => renderLater && renderJobs());
}, true);
addEventListener("pointercancel", () => (pressing = false), true);

function renderJobs() {
  if (pressing) {
    renderLater = true;
    return;
  }
  renderLater = false;
  const list = $("jobs");
  const jobs = shownJobs().sort(VG.byPriority);
  const active = jobs.filter(VG.isActive).length;
  $("jobs-count").hidden = !jobs.length;
  // Running ones when there are any, otherwise everything listed
  $("jobs-count").textContent = active || jobs.length;
  $("jobs-count").classList.toggle("live", active > 0);
  $("pause-all").hidden = state.offline || jobs.filter(VG.canPause).length < 2;
  $("resume-all").hidden = state.offline || jobs.filter((j) => j.status === "paused").length < 2;
  $("retry-failed").hidden = state.offline || jobs.filter(failed).length < 2;
  $("clear").disabled = state.offline || !jobs.some((j) => !VG.isActive(j));
  $("clear-all").disabled = state.offline || !jobs.length;
  if (state.offline) {
    list.replaceChildren(h("li", { class: "empty" }, h("span", { class: "sticker red" }, "Off air"), h("span", {}, "Server offline. Downloads show up here once it's back.")));
    return;
  }
  if (!jobs.length) {
    list.replaceChildren(h("li", { class: "empty" }, h("span", { class: "sticker dark" }, "Dead air"), h("span", {}, "Nothing downloading. Pick something on This page and hit Grab.")));
    return;
  }
  list.replaceChildren(...jobs.map(jobRow));
}

function jobRow(job) {
  const recording = VG.isRecording(job);
  const [tag, tone] = recording ? ["Recording", "red"] : LOOK[job.status];
  const active = VG.isActive(job);
  const mixing = job.status === "merging" || job.status === "processing";
  const info =
    job.status === "downloading"
      ? [recording ? VG.formatBytes(job.downloaded_bytes) : "", job.speed ? `${VG.formatBytes(job.speed)}/s` : "", job.eta != null ? `eta ${VG.formatDuration(job.eta)}` : "", job.stream ? `stream ${job.stream}` : ""]
          .filter(Boolean)
          .join(" · ")
      : job.status === "done"
        ? VG.formatBytes(job.filesize)
        : mixing
          ? job.stage
          : job.status === "queued"
            ? job.stage || "waiting for a slot"
            : job.status === "paused"
              ? "picks up where it stopped"
              : "";

  const button = (title, iconName, onclick, extra = {}) =>
    h("button", { class: "icon-btn", title, "aria-label": title, onclick, ...extra }, icon(ICONS[iconName]));

  return h(
    "li",
    { class: "job" },
    h("div", { class: "mini", style: `background-image:${safeImage(job.thumbnail)}` }),
    h("div", { class: "job-title", title: job.title || job.url }, job.title || job.url),
    h(
      "div",
      { class: "job-actions" },
      recording && button("Stop and save", "stop", () => run(VG.api(`/jobs/${job.id}/stop/`, { method: "POST" })), { class: "icon-btn on" }),
      (VG.canPause(job) || job.status === "paused") &&
        button(
          job.status === "paused" ? "Resume" : "Pause",
          job.status === "paused" ? "play" : "pause",
          () => run(VG.api(`/jobs/${job.id}/${job.status === "paused" ? "resume" : "pause"}/`, { method: "POST" })),
          { class: `icon-btn ${job.status === "paused" ? "on" : ""}` },
        ),
      VG.canPause(job) &&
        button(
          job.priority ? "Stop prioritizing" : "Prioritize: download this one first, slow the others down",
          "bolt",
          () => run(VG.api(`/jobs/${job.id}/priority/`, { method: "POST", body: { on: !job.priority } })),
          { class: `icon-btn ${job.priority ? "on" : ""}`, "aria-pressed": String(!!job.priority) },
        ),
      job.status === "done" &&
        (state.desktop
          ? button("Show in folder", "save", () => run(VG.api(`/jobs/${job.id}/reveal/`, { method: "POST" })))
          : button("Save file", "save", () => chrome.downloads.download({ url: `${state.server}/api/jobs/${job.id}/file/` }))),
      (job.status === "error" || job.status === "cancelled") &&
        button("Retry", "retry", () => retryJob(job)),
      button(recording ? "Throw the recording away" : active ? "Stop and remove" : "Remove", "cancel", () =>
        removeJobs([job], `Removed ${job.title ? `"${job.title}"` : "the download"}`),
      ),
    ),
    h(
      "div",
      { class: "job-line" },
      h("span", { class: `sticker ${tone}` }, tag),
      h("span", {}, job.label),
      h("span", { class: "info" }, info),
      h("button", { class: "link-btn", title: "Copy the link", "aria-label": "Copy link", onclick: (e) => copyLink(e.currentTarget, job.url) }, icon(ICONS.copy)),
      /^https?:\/\//.test(job.url) &&
        h("button", { class: "link-btn", title: "Open the page it came from", "aria-label": "Open page", onclick: () => chrome.tabs.create({ url: job.url }) }, icon(ICONS.external)),
    ),
    job.status === "error"
      ? h("div", { class: "error" }, job.error || "Failed")
      : job.status !== "cancelled" &&
          h(
            "div",
            { class: "progress" },
            h("div", { class: `meter ${job.status === "done" ? "done" : ""} ${mixing ? "mixing" : ""}` }, h("span", { style: `width:${mixing ? 100 : job.progress}%` })),
            h("span", { class: "pct" }, recording ? "" : `${Math.floor(job.progress)}%`),
          ),
    job.notice && h("div", { class: "notice" }, job.notice),
  );
}

function run(promise) {
  promise.catch((err) => renderSource({ error: err.message }));
}

const failed = (j) => j.status === "error" || j.status === "cancelled";
const shownJobs = () => state.jobs.filter((j) => !state.removing.has(j.id));

function retryJob(job) {
  run(VG.api(`/jobs/${job.id}/retry/`, { method: "POST" }).then((j) => chrome.runtime.sendMessage({ type: "track", ids: [j.id] })));
}

async function copyLink(btn, url) {
  try {
    await navigator.clipboard.writeText(url);
  } catch {
    return;
  }
  btn.replaceChildren(icon(ICONS.check));
  btn.title = "Copied";
  setTimeout(() => {
    btn.replaceChildren(icon(ICONS.copy));
    btn.title = "Copy the link";
  }, 1500);
}

// A removal is hidden right away and sent after a few seconds, so it can be taken back.
// Closing the popup sends it at once.
let pendingRemoval = null;

function removeJobs(jobs, text) {
  if (!jobs.length) return;
  pendingRemoval?.commit();
  const ids = jobs.map((j) => j.id);
  ids.forEach((id) => state.removing.add(id));
  renderJobs();
  const removal = {
    ids,
    timer: setTimeout(() => removal.commit(), 5000),
    commit() {
      clearTimeout(removal.timer);
      if (pendingRemoval === removal) {
        pendingRemoval = null;
        $("undo-bar").hidden = true;
      }
      // Sent straight away (no settings lookup first), so it still leaves when the popup closes
      Promise.all(
        ids.map((id) =>
          fetch(`${state.server}/api/jobs/${id}/`, { method: "DELETE", keepalive: true }).then((res) => {
            if (!res.ok && res.status !== 404) throw new Error(`Couldn't remove it (the server answered ${res.status}).`);
          }),
        ),
      ).catch((err) => {
        ids.forEach((id) => state.removing.delete(id));
        renderJobs();
        renderSource({ error: err.message });
      });
    },
  };
  pendingRemoval = removal;
  $("undo-text").textContent = text;
  $("undo-bar").hidden = false;
}

function undoRemove() {
  if (!pendingRemoval) return;
  clearTimeout(pendingRemoval.timer);
  pendingRemoval.ids.forEach((id) => state.removing.delete(id));
  pendingRemoval = null;
  $("undo-bar").hidden = true;
  renderJobs();
}

init();
