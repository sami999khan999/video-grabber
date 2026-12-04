// The floating download button on playing videos. Declared in the manifest for every site (and
// every frame, so embedded players too). Everything it draws lives in a closed shadow root, built
// from DOM nodes only (YouTube and others refuse raw HTML through Trusted Types), so the page's
// styles and scripts can't touch it.
(() => {
  if (window.__videoGrabberOverlay) return;
  window.__videoGrabberOverlay = true;

  const MIN_WIDTH = 200;
  const MIN_HEIGHT = 120;
  const FADE_AFTER = 2500;
  const INSET = 10;
  const PRESETS = [
    { format_id: "best", label: "Best", note: "Highest quality" },
    { format_id: "1080p", label: "1080p", note: "Full HD" },
    { format_id: "720p", label: "720p", note: "HD, smaller" },
    { format_id: "audio-mp3", label: "MP3", note: "Audio only" },
  ];
  const KIND = { hls: "HLS stream", dash: "DASH stream", file: "Video file" };

  let enabled = false;
  let video = null; // the player the button sits on
  let host = null;
  let parts = null;
  let fadeTimer = 0;
  let frame = 0;
  let menuOpen = false;
  let hovering = false;
  // Playlist menus: the playing video only, or every video
  let scope = "current";

  const formatBytes = (bytes) => {
    if (!bytes) return "";
    const units = ["B", "KB", "MB", "GB"];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }
    return `${value.toFixed(value >= 100 || unit === 0 ? 0 : 1)} ${units[unit]}`;
  };

  const formatDuration = (seconds) => {
    if (!seconds) return "";
    const s = Math.floor(seconds);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const pad = (n) => String(n).padStart(2, "0");
    return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
  };

  const el = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value == null || value === false) continue;
      if (key === "class") node.className = value;
      else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? "" : value);
    }
    for (const child of children.flat()) if (child != null && child !== false) node.append(child);
    return node;
  };

  /** A stroked 24x24 icon from path data (no innerHTML) */
  const SVG = "http://www.w3.org/2000/svg";
  const icon = (paths, size = 16) => {
    const svg = document.createElementNS(SVG, "svg");
    for (const [k, v] of Object.entries({ width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2.6, "stroke-linecap": "round", "stroke-linejoin": "round" })) {
      svg.setAttribute(k, String(v));
    }
    for (const d of paths) {
      const path = document.createElementNS(SVG, "path");
      path.setAttribute("d", d);
      svg.append(path);
    }
    return svg;
  };
  const ICONS = {
    download: ["M12 4v11", "m7 10 5 5 5-5", "M5 20h14"],
    check: ["M20 6 9 17l-5-5"],
    close: ["M18 6 6 18", "M6 6l12 12"],
    list: ["M8 6h13", "M8 12h13", "M8 18h13", "M3 6h.01", "M3 12h.01", "M3 18h.01"],
    alert: ["M12 9v4", "M12 17h.01", "M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"],
  };

  const STYLE = `
    :host { all: initial; position: fixed; top: 0; left: 0; width: 0; height: 0; }
    * { box-sizing: border-box; }
    .wrap { position: fixed; z-index: 2147483647; display: flex; flex-direction: column; align-items: flex-end; gap: 8px;
      font: 500 13px/1.3 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #f4f1e8;
      transition: opacity .2s ease; }
    .wrap.left { align-items: flex-start; }
    .wrap.faded { opacity: 0; }
    .wrap.faded .dl { pointer-events: none; }

    .dl { display: inline-flex; flex-direction: row-reverse; align-items: center; height: 30px; min-width: 30px; padding: 0; border-radius: 999px;
      border: 1.5px solid rgba(255,255,255,.18); background: rgba(12,14,18,.78); color: #ffd43b; cursor: pointer;
      backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px); box-shadow: 0 4px 14px rgba(0,0,0,.4);
      font: inherit; font-weight: 700; overflow: hidden; transition: background .15s, border-color .15s; }
    .dl .ic { display: grid; place-items: center; width: 27px; height: 27px; flex: none; }
    .dl .tx { max-width: 0; opacity: 0; white-space: nowrap; color: #f4f1e8; font-size: 12.5px;
      transition: max-width .2s ease, opacity .15s ease, padding .2s ease; }
    .dl:hover, .dl.open { background: rgba(12,14,18,.92); border-color: rgba(255,212,59,.7); }
    .dl:hover .tx, .dl.open .tx { max-width: 90px; opacity: 1; padding-left: 11px; }
    .dl:focus-visible { outline: 2px solid #ffd43b; outline-offset: 2px; }

    .menu { width: 288px; max-height: min(70vh, 460px); display: flex; flex-direction: column; border-radius: 16px; overflow: hidden;
      background: rgba(18,21,26,.97); border: 1px solid rgba(255,255,255,.1);
      box-shadow: 0 18px 50px rgba(0,0,0,.55), 0 0 0 1px rgba(0,0,0,.4); }
    .menu[hidden] { display: none; }
    .head { display: flex; gap: 10px; align-items: flex-start; padding: 12px 12px 10px; border-bottom: 1px solid rgba(255,255,255,.07); }
    .thumb { width: 64px; height: 36px; flex: none; border-radius: 6px; background: #0a0c0f center/cover no-repeat; }
    .titles { min-width: 0; flex: 1; }
    .title { font-weight: 700; font-size: 13px; line-height: 1.25; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
    .sub { margin-top: 2px; font-size: 11.5px; color: #8f99a6; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .x { flex: none; display: grid; place-items: center; width: 24px; height: 24px; border: 0; border-radius: 6px; background: transparent; color: #8f99a6; cursor: pointer; }
    .x:hover { background: rgba(255,255,255,.08); color: #f4f1e8; }

    .body { padding: 10px 12px 12px; overflow: auto; scrollbar-width: thin; scrollbar-color: rgba(255,255,255,.2) transparent; }
    .seg { display: grid; grid-template-columns: 1fr 1fr; gap: 3px; padding: 3px; margin-bottom: 10px; border-radius: 10px; background: rgba(255,255,255,.06); }
    .seg button { height: 28px; border: 0; border-radius: 8px; background: transparent; color: #aeb6c0; font: inherit; font-weight: 700; font-size: 12px; cursor: pointer; }
    .seg button[aria-pressed="true"] { background: #ffd43b; color: #08090b; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
    .preset { display: flex; flex-direction: column; align-items: flex-start; gap: 1px; padding: 8px 10px; border-radius: 10px;
      border: 1px solid rgba(255,255,255,.08); background: rgba(255,255,255,.04); color: inherit; font: inherit; cursor: pointer; text-align: left; }
    .preset b { font-size: 14px; font-weight: 800; }
    .preset small { font-size: 11px; color: #8f99a6; }
    .preset:hover, .preset:focus-visible { border-color: rgba(255,212,59,.6); background: rgba(255,212,59,.1); outline: none; }

    .sec { margin: 10px 2px 4px; font-size: 10.5px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: #6f7883; }
    .sec:first-child { margin-top: 0; }
    .row { display: flex; width: 100%; align-items: center; gap: 8px; padding: 7px 8px; border: 0; border-radius: 8px;
      background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
    .row:hover, .row:focus-visible { background: rgba(255,212,59,.12); outline: none; }
    .row .q { font-weight: 800; min-width: 54px; }
    .row .n { flex: 1; min-width: 0; color: #8f99a6; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .row .s { color: #8f99a6; font-size: 12px; white-space: nowrap; }

    .foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; border-top: 1px solid rgba(255,255,255,.07); }
    .link { display: inline-flex; align-items: center; gap: 5px; border: 0; padding: 0; background: none; color: #aeb6c0; font: inherit; font-size: 12px; cursor: pointer; }
    .link:hover { color: #ffd43b; }
    .link.quiet { color: #6f7883; }

    .state { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 22px 14px; text-align: center; color: #c9ced6; }
    .state.ok { color: #b6f400; font-weight: 700; }
    .state.err { color: #ff9b9b; }
    .retry { margin-top: 2px; padding: 6px 14px; border: 0; border-radius: 999px; background: #ffd43b; color: #08090b; font: inherit; font-weight: 800; cursor: pointer; }
    .spin { width: 18px; height: 18px; border: 2px solid rgba(255,255,255,.15); border-top-color: #ffd43b; border-radius: 50%; animation: spin .8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
  `;

  function build() {
    host = document.createElement("video-grabber-button");
    const root = host.attachShadow({ mode: "closed" });
    // A constructed stylesheet isn't subject to the page's style-src CSP the way a <style> is
    let style = null;
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(STYLE);
      root.adoptedStyleSheets = [sheet];
    } catch {
      style = document.createElement("style");
      style.textContent = STYLE;
    }
    const button = el(
      "button",
      { class: "dl", type: "button", title: "Download with Video Grabber", "aria-label": "Download with Video Grabber", "aria-haspopup": "menu" },
      el("span", { class: "ic" }, icon(ICONS.download, 16)),
      el("span", { class: "tx" }, "Download"),
    );
    const menu = el("div", { class: "menu", role: "menu", hidden: true });
    const wrap = el("div", { class: "wrap faded" }, button, menu);
    root.append(...(style ? [style] : []), wrap);
    parts = { wrap, button, menu };
    button.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      toggleMenu();
    });
    // Over the button or its menu it never fades
    wrap.addEventListener("pointerenter", () => {
      hovering = true;
      wake();
    });
    wrap.addEventListener("pointerleave", () => {
      hovering = false;
      wake();
    });
    // Keep the player from reacting to clicks, keys and hovers meant for the button
    for (const type of ["mousedown", "mouseup", "pointerdown", "pointerup", "click", "dblclick", "keydown", "wheel", "contextmenu"]) {
      wrap.addEventListener(type, (e) => e.stopPropagation());
    }
    // Inside a preview's link, a click must not open it
    wrap.addEventListener("click", (e) => e.preventDefault());
  }

  /** The link around a hover preview (a thumbnail that plays), which says what video it is */
  function previewLink(v) {
    const link = v?.closest("a[href]");
    if (!link || !/^https?:/.test(link.href)) return null;
    return link.href.split("#")[0] === location.href.split("#")[0] ? null : link;
  }

  /**
   * Where the button lives: inside a fullscreen player's element, or the page. On a hover preview
   * it's inside the preview's link: anywhere else, reaching for it would leave the preview and end it.
   */
  function container() {
    const link = host.showPopover && previewLink(video);
    if (link) return link;
    const full = document.fullscreenElement || document.webkitFullscreenElement;
    return full && full.tagName !== "VIDEO" ? full : document.documentElement;
  }

  function mount() {
    if (!host) build();
    const parent = container();
    if (host.parentNode === parent) return;
    const preview = parent.tagName === "A";
    host.remove();
    hovering = false;
    if (preview) host.setAttribute("popover", "manual");
    else host.removeAttribute("popover");
    parent.append(host);
    // The top layer, so the preview's edges don't clip the menu
    if (preview) host.showPopover();
    // Previews keep their own controls (YouTube's mute) in the right corner
    parts.wrap.classList.toggle("left", preview);
  }

  function unmount() {
    cancelAnimationFrame(frame);
    frame = 0;
    closeMenu();
    host?.remove();
    hovering = false;
    video = null;
  }

  const bigEnough = (v) => {
    const r = v.getBoundingClientRect();
    return r.width >= MIN_WIDTH && r.height >= MIN_HEIGHT;
  };

  function follow(v) {
    if (!enabled || !(v instanceof HTMLVideoElement) || !bigEnough(v)) return;
    if (video !== v) closeMenu();
    video = v;
    mount();
    wake();
    if (!frame) frame = requestAnimationFrame(place);
  }

  /** Keep the button on the player's top-right corner as it scrolls, resizes or goes fullscreen */
  function place() {
    frame = 0;
    if (!video || !video.isConnected || !enabled) return unmount();
    const r = video.getBoundingClientRect();
    // A preview that ended: the page hides its player and keeps it for the next one
    if (!r.width && !r.height) return unmount();
    const visible = r.width >= MIN_WIDTH && r.height >= MIN_HEIGHT && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
    if (!visible && !menuOpen && !hovering) {
      parts.wrap.classList.add("faded");
    } else {
      // Clamp to the window: a player taller or wider than the view keeps the button in sight
      const top = Math.max(INSET, Math.min(r.top + INSET, innerHeight - 48));
      const right = Math.max(INSET, innerWidth - Math.min(r.right, innerWidth) + INSET);
      const left = parts.wrap.classList.contains("left");
      parts.wrap.style.top = `${top}px`;
      parts.wrap.style.right = left ? "auto" : `${right}px`;
      parts.wrap.style.left = left ? `${Math.max(INSET, r.left + INSET)}px` : "auto";
    }
    frame = requestAnimationFrame(place);
  }

  /** Show the button, and fade it after a few quiet seconds (never while hovered or open) */
  function wake() {
    if (!parts) return;
    parts.wrap.classList.remove("faded");
    clearTimeout(fadeTimer);
    fadeTimer = setTimeout(() => {
      if (!menuOpen && !hovering) parts.wrap.classList.add("faded");
    }, FADE_AFTER);
  }

  function closeMenu() {
    if (!parts) return;
    menuOpen = false;
    parts.menu.hidden = true;
    parts.button.classList.remove("open");
    parts.button.setAttribute("aria-expanded", "false");
    parts.menu.replaceChildren();
    wake();
  }

  function toggleMenu() {
    if (menuOpen) return closeMenu();
    menuOpen = true;
    parts.menu.hidden = false;
    parts.button.classList.add("open");
    parts.button.setAttribute("aria-expanded", "true");
    scope = "current";
    lookUp();
  }

  const send = (message) =>
    new Promise((resolve) => {
      try {
        const done = chrome.runtime.sendMessage(message, (reply) => resolve(reply || { ok: false, error: chrome.runtime.lastError?.message }));
        if (done && typeof done.then === "function") done.then(resolve, (err) => resolve({ ok: false, error: err.message }));
      } catch {
        // The extension was updated or removed: this page's copy of the script is orphaned
        resolve({ ok: false, error: "Reload the page to use Video Grabber here." });
      }
    });

  // --- the menu ----------------------------------------------------------------------------

  function header(title, sub, thumbnail) {
    return el(
      "div",
      { class: "head" },
      thumbnail && /^https?:\/\//.test(thumbnail) ? thumb(thumbnail) : null,
      el("div", { class: "titles" }, el("div", { class: "title", title }, title), sub ? el("div", { class: "sub" }, sub) : null),
      el("button", { class: "x", type: "button", "aria-label": "Close", onclick: closeMenu }, icon(ICONS.close, 14)),
    );
  }

  function thumb(url) {
    const node = el("div", { class: "thumb" });
    node.style.backgroundImage = `url("${url.replace(/["\\]/g, "")}")`;
    return node;
  }

  function footer(...left) {
    return el(
      "div",
      { class: "foot" },
      el("div", {}, ...left),
      el("button", { class: "link quiet", type: "button", onclick: hideHere }, `Hide on ${location.hostname.replace(/^www\./, "") || "this site"}`),
    );
  }

  function show(...nodes) {
    parts.menu.replaceChildren(...nodes.flat().filter(Boolean));
  }

  function state(kind, text, action) {
    return el(
      "div",
      { class: `state ${kind}` },
      kind === "busy" ? el("div", { class: "spin" }) : icon(kind === "ok" ? ICONS.check : ICONS.alert, 20),
      el("div", {}, text),
      action || null,
    );
  }

  async function hideHere() {
    await send({ type: "overlay-hide-site", host: location.hostname });
    enabled = false;
    unmount();
  }

  async function lookUp() {
    show(header(document.title || "This video"), el("div", { class: "body" }, state("busy", "Finding the qualities\u2026")));
    const reply = await send({ type: "overlay-info", frameUrl: location.href, pageUrl: window.top === window ? location.href : null, linkUrl: previewLink(video)?.href });
    if (!menuOpen) return;
    if (!reply?.ok) {
      const text = reply?.offline ? "Video Grabber isn't running. Start it, then try again." : reply?.error || "No video found here.";
      return show(
        header(document.title || "This video"),
        el("div", { class: "body" }, state("err", text, el("button", { class: "retry", type: "button", onclick: lookUp }, "Try again"))),
        footer(),
      );
    }
    render(reply.source);
  }

  function presetGrid(onPick) {
    return el(
      "div",
      { class: "grid" },
      PRESETS.map((p) => el("button", { class: "preset", type: "button", onclick: () => onPick(p) }, el("b", {}, p.label), el("small", {}, p.note))),
    );
  }

  function render(source) {
    if (source.kind === "playlist") return renderPlaylist(source);
    if (source.kind === "media") {
      return show(
        header(source.title || document.title || "This video", "Playing on this page"),
        el(
          "div",
          { class: "body" },
          source.entries.map((m, index) =>
            row(KIND[m.kind] || "Video", m.ext ? m.ext.toUpperCase() : "", formatBytes(m.size), () => grab({ index, label: KIND[m.kind] || "Video" })),
          ),
        ),
        footer(),
      );
    }
    const videos = source.formats.filter((f) => f.type === "video");
    const audios = source.formats.filter((f) => f.type === "audio");
    const formatRow = (f) =>
      row(f.format_id === "best" ? "Best" : f.quality, [f.format_id === "best" ? f.quality : f.note, f.ext?.toUpperCase()].filter(Boolean).join(" \u00b7 "), formatBytes(f.filesize), () =>
        grab({ format_id: f.format_id, label: f.format_id === "best" ? "Best" : f.quality }),
      );
    show(
      header(source.title, [source.uploader, formatDuration(source.duration)].filter(Boolean).join(" \u00b7 "), source.thumbnail),
      el(
        "div",
        { class: "body" },
        videos.length ? el("div", { class: "sec" }, "Video") : null,
        videos.map(formatRow),
        audios.length ? el("div", { class: "sec" }, "Audio only") : null,
        audios.map(formatRow),
      ),
      footer(),
    );
  }

  /** A playlist (or a video playing inside one): this video or all of them, in one of four qualities */
  function renderPlaylist(source) {
    const current = source.current ? source.entries.find((e) => e.id === source.current) : null;
    if (!current) scope = "all";
    const count = source.entries.length;
    const playing = scope === "current" && current;
    const segButton = (id, text) =>
      el(
        "button",
        {
          type: "button",
          "aria-pressed": String(scope === id),
          onclick: () => {
            scope = id;
            renderPlaylist(source);
          },
        },
        text,
      );
    show(
      header(
        playing ? current.title : source.title,
        playing ? `From ${source.title}` : `${count} video${count === 1 ? "" : "s"}${source.next_start ? "+" : ""}`,
        playing ? current.thumbnail : source.thumbnail,
      ),
      el(
        "div",
        { class: "body" },
        current ? el("div", { class: "seg", role: "group", "aria-label": "What to download" }, segButton("current", "This video"), segButton("all", `All ${count}`)) : null,
        presetGrid((p) => grab({ format_id: p.format_id, label: p.label, scope: playing ? "current" : "all" })),
      ),
      footer(el("button", { class: "link", type: "button", onclick: () => grab({ pick: true }) }, icon(ICONS.list, 13), "Pick videos\u2026")),
    );
  }

  function row(main, note, size, onclick) {
    return el(
      "button",
      { class: "row", type: "button", role: "menuitem", onclick },
      el("span", { class: "q" }, main),
      el("span", { class: "n" }, note || ""),
      el("span", { class: "s" }, size || ""),
    );
  }

  async function grab(choice) {
    show(el("div", { class: "body" }, state("busy", "Sending it to Video Grabber\u2026")));
    const reply = await send({ type: "overlay-grab", choice });
    if (!menuOpen) return;
    if (!reply?.ok) {
      return show(el("div", { class: "body" }, state("err", reply?.error || "Couldn't queue that.", el("button", { class: "retry", type: "button", onclick: lookUp }, "Back"))));
    }
    show(el("div", { class: "body" }, state("ok", reply.opened ? "Opened in Video Grabber" : reply.count > 1 ? `Queued ${reply.count} videos` : "Queued")));
    setTimeout(closeMenu, 1300);
  }

  // --- watching the page ---------------------------------------------------------------------

  // Media events don't bubble, but they do pass the document on the way down
  for (const type of ["play", "playing"]) {
    document.addEventListener(type, (e) => follow(e.target), true);
  }

  // Moving over a playing video brings the button back (or moves it there)
  let lastMove = 0;
  document.addEventListener(
    "mousemove",
    (e) => {
      if (!enabled || e.timeStamp - lastMove < 100) return;
      lastMove = e.timeStamp;
      // Over the button itself: it's already up
      if (host && e.composedPath().includes(host)) return wake();
      const inside = (v) => {
        const r = v.getBoundingClientRect();
        return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      };
      if (video && inside(video)) return wake();
      const other = [...document.getElementsByTagName("video")].find((v) => !v.paused && bigEnough(v) && inside(v));
      if (other) follow(other);
    },
    { passive: true, capture: true },
  );

  for (const type of ["fullscreenchange", "webkitfullscreenchange"]) {
    document.addEventListener(type, () => {
      if (host?.isConnected) mount();
    });
  }

  // Clicks elsewhere and Escape close the menu
  document.addEventListener(
    "click",
    (e) => {
      if (menuOpen && !e.composedPath().includes(host)) closeMenu();
      // Alt-click on a link: the browser downloads it itself, the app doesn't take it over
      if (e.altKey) {
        const link = e.target.closest?.("a[href]");
        if (link) send({ type: "catch-bypass", url: link.href });
      }
    },
    true,
  );
  document.addEventListener("keydown", (e) => e.key === "Escape" && menuOpen && closeMenu(), true);

  function applySettings({ overlay = true, overlayHidden = [] }) {
    const was = enabled;
    enabled = overlay !== false && !overlayHidden.includes(location.hostname);
    if (!enabled) unmount();
    else if (!was) [...document.getElementsByTagName("video")].filter((v) => !v.paused).forEach(follow);
  }

  chrome.storage.local.get(["overlay", "overlayHidden"]).then(applySettings, () => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || (!changes.overlay && !changes.overlayHidden)) return;
    chrome.storage.local.get(["overlay", "overlayHidden"]).then(applySettings, () => {});
  });
})();
