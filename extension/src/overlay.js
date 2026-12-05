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
  const BUTTON = 36; // its height, as in .dl
  const PRESETS = [
    { format_id: "best", label: "Best", note: "Highest quality" },
    { format_id: "1080p", label: "1080p", note: "Full HD" },
    { format_id: "720p", label: "720p", note: "HD, smaller" },
    { format_id: "audio-mp3", label: "MP3", note: "Audio only" },
  ];

  let enabled = false;
  let video = null; // the player, or the thumbnail image, the button sits on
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

  // The app's look (frontend/src/app/wall.css) in small
  const STYLE = `
    :host { all: initial; position: fixed; top: 0; left: 0; width: 0; height: 0; }
    * { box-sizing: border-box; }
    .wrap { --ink: #08090b; --paper: #f4f1e8; --muted: #8f99a6; --yellow: #ffd43b; --gold: linear-gradient(180deg, #ffe680, #ffc61a);
      position: fixed; z-index: 2147483647; display: flex; flex-direction: column; align-items: flex-end; gap: 10px;
      font: 600 13px/1.35 "VG Rubik", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--paper);
      transition: opacity .2s ease; }
    .wrap.faded { opacity: 0; }
    .wrap.faded .dl { pointer-events: none; }
    button { font: inherit; color: inherit; cursor: pointer; }
    :focus-visible { outline: 2px solid var(--yellow); outline-offset: 2px; }

    .dl { display: inline-flex; flex-direction: row-reverse; align-items: center; height: 36px; padding: 0; border-radius: 999px; overflow: hidden;
      border: 2.5px solid var(--ink); background: linear-gradient(180deg, #262a31, #0f1114); box-shadow: inset 0 0 0 1.5px rgba(255,255,255,.14), 0 3px 0 var(--ink), 0 6px 16px rgba(0,0,0,.4); }
    .dl .ic { display: grid; place-items: center; width: 31px; height: 31px; flex: none; border-radius: 50%; background: var(--gold); color: var(--ink); box-shadow: inset 0 0 0 1.5px rgba(255,255,255,.6); }
    .dl .tx { max-width: 0; opacity: 0; white-space: nowrap; font-size: 13px; font-weight: 800;
      transition: max-width .2s ease, opacity .15s ease, padding .2s ease; }
    .dl:hover .tx, .dl:focus-visible .tx, .dl.open .tx { max-width: 110px; opacity: 1; padding: 0 9px 0 14px; }
    .dl:active { transform: translateY(2px); }

    /* On thumbnails the button sits bottom left: it opens to the right, the menu to where there's room */
    .wrap.left { align-items: flex-start; }
    .wrap.left .dl { flex-direction: row; }
    .wrap.left .dl:is(:hover, :focus-visible, .open) .tx { padding: 0 14px 0 9px; }
    .wrap.up { flex-direction: column-reverse; }

    .menu { position: relative; width: 312px; max-height: min(70vh, 480px); display: flex; flex-direction: column; border-radius: 20px; overflow: hidden;
      background: linear-gradient(180deg, #1d2128, #0d0f13); border: 2.5px solid var(--ink);
      box-shadow: inset 0 0 0 1.5px rgba(255,255,255,.1), 0 5px 0 var(--ink), 0 18px 40px rgba(0,0,0,.55); animation: in .14s ease-out; }
    @keyframes in { from { opacity: 0; transform: translateY(-6px) scale(.98); } }
    .menu[hidden] { display: none; }
    .menu::before { content: ""; flex: none; height: 8px; border-bottom: 2.5px solid var(--ink); background: repeating-linear-gradient(-45deg, var(--yellow) 0 10px, var(--ink) 10px 20px); }
    .head { flex: none; display: flex; gap: 11px; align-items: flex-start; padding: 13px 12px 12px 14px; }
    .thumb { width: 72px; height: 42px; flex: none; border-radius: 9px; border: 2px solid var(--ink); background: #0a0c0f center/cover no-repeat; }
    .titles { min-width: 0; flex: 1; }
    .title { font: italic 900 18px/1.25 "VG Playfair", Georgia, serif; color: #ffd84a; overflow-wrap: anywhere;
      display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; padding-right: 2px; }
    .sub { margin-top: 3px; font-size: 12px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .x { flex: none; display: grid; place-items: center; width: 30px; height: 30px; padding: 0; border-radius: 50%; border: 2px solid var(--ink);
      background: linear-gradient(180deg, #262a31, #0f1114); box-shadow: inset 0 0 0 1.5px rgba(255,255,255,.12); }
    .x:hover { color: var(--yellow); }

    .scroller { position: relative; display: flex; flex-direction: column; flex: 0 1 auto; min-height: 0; }
    .body { min-height: 0; padding: 2px 12px 14px; overflow: auto; overscroll-behavior: contain; }
    .menu > .scroller:nth-child(1) .body { padding-top: 12px; }
    .seg { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; padding: 4px; margin-bottom: 10px; border-radius: 999px; background: #0a0c0f; box-shadow: inset 0 0 0 1.5px rgba(255,255,255,.08); }
    .seg button { height: 30px; border: 0; border-radius: 999px; background: transparent; color: #aeb6c0; font-weight: 800; font-size: 12.5px; }
    .seg button[aria-pressed="true"] { background: var(--gold); color: var(--ink); box-shadow: inset 0 0 0 1.5px rgba(255,255,255,.6); }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .preset, .row { border: 2px solid var(--ink); background: linear-gradient(180deg, #262b33, #14171c); box-shadow: inset 0 0 0 1.5px rgba(255,255,255,.07); text-align: left; }
    .preset { display: flex; flex-direction: column; align-items: flex-start; gap: 1px; padding: 9px 13px; border-radius: 14px; }
    .preset b { font-size: 16px; font-weight: 900; }
    .preset small { font-size: 11.5px; color: var(--muted); }

    .sec { margin: 12px 4px 6px; font-size: 13px; font-weight: 800; color: var(--muted); }
    .sec:first-child { margin-top: 0; }
    .row { display: flex; width: 100%; align-items: center; gap: 9px; min-height: 40px; margin-bottom: 6px; padding: 5px 13px; border-radius: 13px; }
    .row:last-child { margin-bottom: 0; }
    .row .q { font-size: 14px; font-weight: 900; min-width: 54px; }
    .row .n { flex: 1; min-width: 0; color: var(--muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .row .s { font-size: 12px; color: #c9ced6; white-space: nowrap; font-variant-numeric: tabular-nums; }
    :is(.row, .preset):is(:hover, :focus-visible) { background: var(--gold); color: var(--ink); box-shadow: inset 0 0 0 1.5px rgba(255,255,255,.6); }
    :is(.row, .preset):is(:hover, :focus-visible) :is(.n, .s, small) { color: rgba(8,9,11,.72); }

    .foot { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 15px 12px; border-top: 2px solid var(--ink); background: rgba(0,0,0,.25); }
    .link { display: inline-flex; align-items: center; gap: 5px; border: 0; padding: 0; background: none; font-size: 12px; font-weight: 700; }
    .link:hover { color: var(--yellow); }
    .link.quiet { color: var(--muted); }
    .link.quiet:hover { color: var(--paper); }

    .state { display: flex; flex-direction: column; align-items: center; gap: 12px; padding: 14px 10px 10px; text-align: center; font-weight: 700; overflow-wrap: anywhere; }
    .state.ok { color: #b6f400; font-size: 16px; font-weight: 900; }
    .state.err { color: #ffc2c2; }
    .state.err svg { color: #ff3d3d; }
    .retry { height: 36px; padding: 0 18px; border: 2.5px solid var(--ink); border-radius: 999px; background: var(--gold); color: var(--ink); box-shadow: inset 0 0 0 1.5px rgba(255,255,255,.6), 0 3px 0 var(--ink); font-weight: 800; }
    .retry:hover { filter: brightness(1.08); }

    /* A little TV looking for its channel */
    .tv { width: 82px; height: 64px; padding: 6px 6px 13px; border-radius: 13px; border: 2.5px solid var(--ink); background: #d6d8dd; position: relative;
      box-shadow: inset 0 2px 0 rgba(255,255,255,.6), inset 0 -4px 0 rgba(0,0,0,.2), 4px 5px 0 rgba(0,0,0,.45); }
    .tv::after { content: ""; position: absolute; right: 9px; bottom: 3px; width: 7px; height: 7px; border-radius: 50%; background: #2a2f37; box-shadow: -11px 0 0 #2a2f37; }
    .tv i { display: block; height: 100%; border-radius: 8px; border: 2px solid var(--ink);
      background: linear-gradient(90deg, #c0c0c0 0 14.3%, #c0c000 0 28.6%, #00c0c0 0 42.9%, #00c000 0 57.1%, #c000c0 0 71.4%, #c00000 0 85.7%, #0000c0 0) 0 0 / 70px 100%; animation: tune 1.1s steps(7) infinite; }
    @keyframes tune { to { background-position: 70px 0; } }

    /* The glass scrollbar (glass-scroll.js), as in the app */
    .gs-hide-native { scrollbar-width: none; }
    .gs-hide-native::-webkit-scrollbar { display: none; }
    .gs-root { position: absolute; z-index: 5; pointer-events: none; opacity: 0; transition: opacity .3s ease; }
    .gs-root[data-overflow="true"][data-visible="true"] { opacity: 1; }
    .gs-thumb { position: absolute; top: 0; right: 3px; width: 6px; border-radius: 999px; background: rgba(205,207,217,.4);
      box-shadow: inset 0 0 0 1px rgba(255,255,255,.14), 0 1px 3px rgba(0,0,0,.45); pointer-events: auto; cursor: grab; touch-action: none;
      transition: width .18s ease, right .18s ease, background-color .18s ease; }
    .gs-root[data-overflow="false"] .gs-thumb { display: none; }
    .gs-root:is([data-hovering="true"], [data-dragging="true"]) .gs-thumb { right: 2px; width: 8px; background: rgba(205,207,217,.6); }
    .gs-root[data-dragging="true"] .gs-thumb { background: rgba(255,212,59,.8); cursor: grabbing; }

    @media (prefers-reduced-motion: reduce) { .menu, .tv i { animation: none; } }
  `;

  // The theme's fonts come through the background page: a page's own rules can't block them then,
  // and the extension needn't expose its files to every site
  let fontsAsked = false;
  async function loadFonts() {
    if (fontsAsked) return;
    fontsAsked = true;
    const reply = await send({ type: "overlay-fonts" });
    for (const { family, data, ...style } of reply?.fonts || []) {
      try {
        document.fonts.add(new FontFace(family, Uint8Array.from(atob(data), (c) => c.charCodeAt(0)), style));
      } catch {
        // The system's font does
      }
    }
  }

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
      loadFonts();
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

  const YOUTUBE_VIDEO = /youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/)([\w-]+)/;

  /** The link around a thumbnail or the preview playing on it, which says what video it is */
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
    parts.wrap.className = preview ? "wrap left" : "wrap";
    parts.wrap.removeAttribute("style");
    parts.menu.removeAttribute("style");
    host.remove();
    hovering = false;
    if (preview) host.setAttribute("popover", "manual");
    else host.removeAttribute("popover");
    parent.append(host);
    // The top layer, so the preview's edges don't clip the menu
    if (preview) host.showPopover();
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

  const videoId = (node) => YOUTUBE_VIDEO.exec(previewLink(node)?.href)?.[1];

  /** The YouTube thumbnail at a point: its image, inside the link to the video */
  function thumbnailAt(x, y) {
    if (!/(^|\.)youtube\.com$/.test(location.hostname)) return null;
    for (const node of document.elementsFromPoint(x, y)) {
      const link = node.closest("a[href]");
      const image = link && YOUTUBE_VIDEO.test(link.href) && [...link.querySelectorAll("img")].find(bigEnough);
      if (image && previewLink(image)) return image;
    }
    return null;
  }

  function follow(v) {
    if (!enabled || !(v instanceof HTMLVideoElement || v instanceof HTMLImageElement) || !bigEnough(v)) return;
    // A thumbnail that starts playing is still the same video: its menu stays open
    if (video !== v && !(video && videoId(v) && videoId(v) === videoId(video))) closeMenu();
    video = v;
    mount();
    wake();
    if (!frame) frame = requestAnimationFrame(place);
  }

  /** A thumbnail's bottom-left corner: the site's own buttons and the length take the others */
  function placeOnThumbnail(r) {
    const { wrap, menu } = parts;
    const top = Math.max(INSET, Math.min(r.bottom - INSET - BUTTON, innerHeight - INSET - BUTTON));
    const left = Math.max(INSET, r.left + INSET);
    const above = top - 2 * INSET;
    const below = innerHeight - top - BUTTON - 2 * INSET;
    // An open menu doesn't jump to the other side while the page scrolls
    if (!menuOpen) wrap.classList.toggle("up", above > below);
    const up = wrap.classList.contains("up");
    wrap.style.top = up ? "auto" : `${top}px`;
    wrap.style.bottom = up ? `${innerHeight - top - BUTTON}px` : "auto";
    wrap.style.left = `${left}px`;
    wrap.style.right = "auto";
    menu.style.maxHeight = `${Math.max(160, Math.min(480, up ? above : below))}px`;
    menu.style.marginLeft = `${Math.min(0, document.documentElement.clientWidth - INSET - 312 - left)}px`;
  }

  /** Keep the button in the player's top-right corner as it scrolls, resizes or goes fullscreen */
  function place() {
    frame = 0;
    if (!video || !video.isConnected || !enabled) return unmount();
    const r = video.getBoundingClientRect();
    // A preview that ended: the page hides its player and keeps it for the next one
    if (!r.width && !r.height) return unmount();
    const visible = r.width >= MIN_WIDTH && r.height >= MIN_HEIGHT && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
    if (!visible && !menuOpen && !hovering) {
      parts.wrap.classList.add("faded");
    } else if (host.hasAttribute("popover")) {
      placeOnThumbnail(r);
    } else {
      // Clamp to the window: a player taller or wider than the view keeps the button in sight
      const top = Math.max(INSET, Math.min(r.top + INSET, innerHeight - 48));
      const right = Math.max(INSET, innerWidth - Math.min(r.right, innerWidth) + INSET);
      parts.wrap.style.top = `${top}px`;
      parts.wrap.style.right = `${right}px`;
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
    loadFonts();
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
      el("button", { class: "x", type: "button", "aria-label": "Close", onclick: closeMenu }, icon(ICONS.close, 13)),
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
    const body = parts.menu.querySelector(".body");
    if (!body) return;
    const scroller = el("div", { class: "scroller" });
    body.replaceWith(scroller);
    scroller.append(body);
    GlassScroll.attach(body);
  }

  function state(kind, text, action) {
    return el(
      "div",
      { class: `state ${kind}` },
      kind === "busy" ? el("div", { class: "tv" }, el("i")) : icon(kind === "ok" ? ICONS.check : ICONS.alert, 20),
      el("div", {}, text),
      action || null,
    );
  }

  async function hideHere() {
    await send({ type: "overlay-hide-site", host: location.hostname });
    enabled = false;
    unmount();
  }

  /** `fresh` (Try again) asks the server again instead of taking what it said a moment ago */
  async function lookUp(fresh = false) {
    show(header(document.title || "This video"), el("div", { class: "body" }, state("busy", "Finding the qualities\u2026")));
    const reply = await send({ type: "overlay-info", fresh, frameUrl: location.href, pageUrl: window.top === window ? location.href : null, linkUrl: previewLink(video)?.href, player: { width: video?.videoWidth, height: video?.videoHeight, duration: video?.duration, live: video?.duration === Infinity } });
    if (!menuOpen) return;
    if (!reply?.ok) {
      const text = reply?.offline ? "Video Grabber isn't running. Start it, then try again." : reply?.error || "No video found here.";
      return show(
        header(document.title || "This video"),
        el("div", { class: "body" }, state("err", text, el("button", { class: "retry", type: "button", onclick: () => lookUp(true) }, "Try again"))),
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
      const entries = source.entries.map((m, index) => ({ ...m, index }));
      const section = (name, list) =>
        list.length
          ? [
              el("div", { class: "sec" }, name),
              list.map((m) => row(m.quality, [m.note, m.ext?.toUpperCase()].filter(Boolean).join(" \u00b7 "), formatBytes(m.size), () => grab({ index: m.index, label: m.quality }))),
            ]
          : [];
      const main = entries.filter((m) => !m.other);
      return show(
        header(source.title || document.title || "This video", source.live ? "Live now" : formatDuration(source.duration) || "Playing on this page"),
        el(
          "div",
          { class: "body" },
          [
            section("Video", main.filter((m) => m.type === "video")),
            section("Audio only", main.filter((m) => m.type === "audio")),
            section("Also on this page", entries.filter((m) => m.other && m.type === "video")),
          ].flat(2),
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
      header(source.title, [source.uploader, source.live ? "Live now" : formatDuration(source.duration)].filter(Boolean).join(" \u00b7 "), source.thumbnail),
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

  /** The pointer rests or moves at a point: the video or thumbnail there gets the button */
  function pointAt(x, y) {
    if (!enabled) return;
    const inside = (v) => {
      const r = v.getBoundingClientRect();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    };
    const onThumbnail = video instanceof HTMLImageElement;
    if (video && !onThumbnail && inside(video)) return wake();
    const other = [...document.getElementsByTagName("video")].find((v) => (!v.paused || v.played.length) && bigEnough(v) && inside(v));
    if (other) return follow(other);
    if (menuOpen) return;
    const thumbnail = thumbnailAt(x, y);
    if (thumbnail) follow(thumbnail);
    else if (onThumbnail) unmount();
  }

  // Ten looks a second are enough; the last position always gets one
  let moved = null;
  document.addEventListener(
    "mousemove",
    (e) => {
      if (!enabled) return;
      const waiting = moved;
      // Over the button itself: it's already up
      moved = { x: e.clientX, y: e.clientY, onButton: !!host && e.composedPath().includes(host) };
      if (waiting) return;
      setTimeout(() => {
        const { x, y, onButton } = moved;
        moved = null;
        if (onButton) wake();
        else pointAt(x, y);
      }, 100);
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
