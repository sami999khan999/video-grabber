// The floating "Download" button on playing videos, IDM-style. Registered by background.js on
// YouTube and, once "any site" is allowed, everywhere (every frame, so embedded players too).
// Everything it draws lives in a closed shadow root, so the page's styles and scripts can't touch it.
(() => {
  if (window.__videoGrabberOverlay) return;
  window.__videoGrabberOverlay = true;

  const MIN_WIDTH = 200;
  const MIN_HEIGHT = 120;
  const FADE_AFTER = 3000;
  const PRESETS = [
    { format_id: "best", label: "Best" },
    { format_id: "1080p", label: "1080p" },
    { format_id: "720p", label: "720p" },
    { format_id: "audio-mp3", label: "MP3" },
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

  const el = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (key === "class") node.className = value;
      else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value);
    }
    for (const child of children.flat()) if (child != null && child !== false) node.append(child);
    return node;
  };

  const STYLE = `
    :host { all: initial; }
    .wrap { position: fixed; z-index: 2147483647; font: 600 13px/1.2 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      color: #f4f1e8; transition: opacity .25s ease; display: flex; flex-direction: column; align-items: flex-end; gap: 6px; }
    .wrap.faded { opacity: 0; pointer-events: none; }
    .dl { display: inline-flex; align-items: center; gap: 7px; height: 34px; padding: 0 14px 0 10px; border-radius: 999px;
      background: linear-gradient(180deg, #262a31, #0f1114); border: 2.5px solid #08090b; color: #f4f1e8; cursor: pointer;
      box-shadow: inset 0 0 0 1.5px rgba(255,255,255,.12), 0 3px 0 #08090b, 0 6px 18px rgba(0,0,0,.45); font: inherit; font-weight: 800; }
    .dl:hover { background: linear-gradient(180deg, #2f343c, #15181c); }
    .dl:active { transform: translateY(2px); box-shadow: inset 0 0 0 1.5px rgba(255,255,255,.12), 0 1px 0 #08090b; }
    .badge { display: grid; place-items: center; width: 22px; height: 22px; border-radius: 50%; background: #ffd43b; color: #08090b; border: 2px solid #08090b; }
    .menu { min-width: 250px; max-width: 320px; max-height: min(60vh, 420px); overflow: auto; padding: 8px; border-radius: 14px;
      background: rgba(20,24,29,.97); border: 2.5px solid #08090b; box-shadow: 0 10px 30px rgba(0,0,0,.55), inset 0 0 0 1.5px rgba(255,255,255,.08); }
    .menu[hidden] { display: none; }
    .head { padding: 4px 6px 8px; font-weight: 800; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .sec { margin: 6px 6px 4px; font-size: 10px; letter-spacing: .08em; text-transform: uppercase; color: #8f99a6; }
    .row { display: flex; width: 100%; align-items: center; justify-content: space-between; gap: 10px; padding: 7px 8px; border: 0; border-radius: 9px;
      background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
    .row:hover, .row:focus-visible { background: rgba(255,212,59,.14); outline: none; }
    .row b { font-weight: 800; }
    .row small { color: #8f99a6; font-weight: 600; margin-left: 6px; }
    .row .size { color: #8f99a6; font-weight: 600; font-size: 12px; white-space: nowrap; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; padding: 2px 6px 6px; }
    .chip { padding: 6px 10px; border-radius: 999px; border: 2px solid #08090b; background: #ffd43b; color: #08090b; font: inherit; font-weight: 800; cursor: pointer; }
    .chip:hover { filter: brightness(1.08); }
    .note { padding: 8px; color: #c9ced6; font-weight: 500; }
    .note.error { color: #ff8a8a; }
    .note.ok { color: #b6f400; font-weight: 800; }
    .foot { display: flex; justify-content: flex-end; padding: 6px 6px 2px; border-top: 1px solid rgba(255,255,255,.08); margin-top: 6px; }
    .link { border: 0; background: none; color: #8f99a6; font: inherit; font-size: 11px; cursor: pointer; text-decoration: underline; }
    .spin { width: 14px; height: 14px; border: 2px solid #8f99a6; border-top-color: #ffd43b; border-radius: 50%; animation: spin .8s linear infinite; display: inline-block; vertical-align: -2px; margin-right: 8px; }
    @keyframes spin { to { transform: rotate(360deg); } }
  `;

  const ICON =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v12"/><path d="m6 11 6 6 6-6"/><path d="M5 21h14"/></svg>';

  function build() {
    host = document.createElement("video-grabber-button");
    const root = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = STYLE;
    const badge = el("span", { class: "badge" });
    badge.innerHTML = ICON; // a constant, never page data
    const button = el("button", { class: "dl", type: "button", title: "Download with Video Grabber" }, badge, "Download");
    const menu = el("div", { class: "menu", hidden: "" });
    const wrap = el("div", { class: "wrap faded" }, button, menu);
    root.append(style, wrap);
    parts = { wrap, button, menu };
    button.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      toggleMenu();
    });
    wrap.addEventListener("mouseenter", () => {
      hovering = true;
      wake();
    });
    wrap.addEventListener("mouseleave", () => {
      hovering = false;
      wake();
    });
    // Keep the player from reacting to clicks and keys meant for the menu
    for (const type of ["mousedown", "mouseup", "pointerdown", "pointerup", "dblclick", "keydown", "wheel"]) {
      wrap.addEventListener(type, (e) => e.stopPropagation());
    }
  }

  /** Where the button lives: inside a fullscreen player's element, or the page */
  function container() {
    const full = document.fullscreenElement || document.webkitFullscreenElement;
    return full && full.tagName !== "VIDEO" ? full : document.documentElement;
  }

  function mount() {
    if (!host) build();
    const parent = container();
    if (host.parentNode !== parent) parent.append(host);
  }

  function unmount() {
    cancelAnimationFrame(frame);
    frame = 0;
    closeMenu();
    host?.remove();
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
    const visible = r.width >= MIN_WIDTH && r.height >= MIN_HEIGHT && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
    if (!visible && !menuOpen) {
      parts.wrap.classList.add("faded");
    } else {
      const width = parts.button.offsetWidth || 120;
      const top = Math.max(8, Math.min(r.top + 12, innerHeight - 50));
      const right = Math.max(8, innerWidth - Math.min(r.right, innerWidth) + 12);
      parts.wrap.style.top = `${top}px`;
      parts.wrap.style.right = `${right}px`;
      parts.wrap.style.left = "auto";
      if (innerWidth - right - width < 8) parts.wrap.style.right = `${Math.max(8, innerWidth - width - 8)}px`;
    }
    frame = requestAnimationFrame(place);
  }

  /** Show the button, and fade it after a few quiet seconds (not while the menu is open) */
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
    parts.menu.replaceChildren();
    wake();
  }

  function toggleMenu() {
    if (menuOpen) return closeMenu();
    menuOpen = true;
    parts.menu.hidden = false;
    lookUp();
  }

  const send = (message) =>
    new Promise((resolve) => {
      try {
        const done = chrome.runtime.sendMessage(message, (reply) => resolve(reply || { ok: false, error: chrome.runtime.lastError?.message }));
        if (done && typeof done.then === "function") done.then(resolve, (err) => resolve({ ok: false, error: err.message }));
      } catch (err) {
        // The extension was updated or removed: this page's copy of the script is orphaned
        resolve({ ok: false, error: "Reload the page to use Video Grabber here." });
      }
    });

  function show(...nodes) {
    // Lists come in as arrays, and missing sections as null
    parts.menu.replaceChildren(...nodes.flat().filter(Boolean), footer());
  }

  function footer() {
    return el(
      "div",
      { class: "foot" },
      el("button", { class: "link", type: "button", onclick: hideHere }, `Hide on ${location.hostname || "this site"}`),
    );
  }

  async function hideHere() {
    await send({ type: "overlay-hide-site", host: location.hostname });
    enabled = false;
    unmount();
  }

  async function lookUp() {
    show(el("div", { class: "note" }, el("span", { class: "spin" }), "Finding the qualities\u2026"));
    const reply = await send({ type: "overlay-info", frameUrl: location.href, pageUrl: window.top === window ? location.href : null });
    if (!menuOpen) return;
    if (!reply?.ok) {
      const text = reply?.offline ? "Video Grabber isn't running. Start it, then try again." : reply?.error || "No video found here.";
      return show(
        el("div", { class: "note error" }, text),
        el("div", { class: "chips" }, el("button", { class: "chip", type: "button", onclick: lookUp }, "Try again")),
      );
    }
    render(reply.source);
  }

  function choiceRow(main, note, size, onclick) {
    return el(
      "button",
      { class: "row", type: "button", onclick },
      el("span", {}, el("b", {}, main), note ? el("small", {}, note) : null),
      el("span", { class: "size" }, size || ""),
    );
  }

  function render(source) {
    const head = el("div", { class: "head", title: source.title || "" }, source.title || document.title || "This video");
    if (source.kind === "playlist") {
      return show(
        head,
        el("div", { class: "sec" }, `Whole playlist \u00b7 ${source.entries.length} videos`),
        el("div", { class: "chips" }, PRESETS.map((p) => el("button", { class: "chip", type: "button", onclick: () => grab({ format_id: p.format_id, label: p.label }) }, p.label))),
        choiceRow("Pick videos\u2026", "opens the playlist", "", () => grab({ pick: true })),
      );
    }
    if (source.kind === "media") {
      return show(
        head,
        el("div", { class: "sec" }, "Playing on this page"),
        source.entries.map((m, index) =>
          choiceRow(KIND[m.kind] || "Video", m.ext ? m.ext.toUpperCase() : "", formatBytes(m.size), () => grab({ index, label: KIND[m.kind] || "Video" })),
        ),
      );
    }
    const videos = source.formats.filter((f) => f.type === "video");
    const audios = source.formats.filter((f) => f.type === "audio");
    const row = (f) =>
      choiceRow(f.quality, [f.note, f.ext?.toUpperCase()].filter(Boolean).join(" \u00b7 "), formatBytes(f.filesize), () =>
        grab({ format_id: f.format_id, label: f.format_id === "best" ? "Best" : f.quality }),
      );
    show(
      head,
      videos.length ? el("div", { class: "sec" }, "Video") : null,
      videos.map(row),
      audios.length ? el("div", { class: "sec" }, "Audio") : null,
      audios.map(row),
    );
  }

  async function grab(choice) {
    show(el("div", { class: "note" }, el("span", { class: "spin" }), "Sending it to Video Grabber\u2026"));
    const reply = await send({ type: "overlay-grab", choice });
    if (!reply?.ok) return show(el("div", { class: "note error" }, reply?.error || "Couldn't queue that."));
    show(el("div", { class: "note ok" }, reply.opened ? "Opened in Video Grabber" : reply.count > 1 ? `Queued ${reply.count} videos` : "Queued \u2713"));
    setTimeout(closeMenu, 1400);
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
