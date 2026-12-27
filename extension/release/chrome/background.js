// Right-click menu, toolbar badge, notifications and auto-save.
// Chrome runs this as a service worker (load shared.js here); Firefox lists both files in the manifest.
if (typeof VG === "undefined" && typeof importScripts === "function") importScripts("shared.js");

const MENU = [
  { id: "best", title: "Best quality" },
  { id: "1080p", title: "Up to 1080p" },
  { id: "720p", title: "Up to 720p" },
  { id: "audio", title: "Audio only (M4A)" },
  { id: "audio-mp3", title: "Audio only (MP3)" },
];
const POLL_ALARM = "poll-jobs";

// Functions that read, change and write the same stored list take turns, or an update that
// arrives in between gets written away (live job updates and media requests come in bursts)
const makeSerial = () => {
  let turn = Promise.resolve();
  return (fn) => (...args) => {
    const result = turn.then(() => fn(...args));
    turn = result.catch(() => {});
    return result;
  };
};
const serial = makeSerial();
const serialMedia = makeSerial();

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "grab",
      title: "Grab with Video Grabber",
      contexts: ["page", "link", "video", "audio"],
    });
    for (const item of MENU) {
      chrome.contextMenus.create({ id: `grab:${item.id}`, parentId: "grab", title: item.title, contexts: ["page", "link", "video", "audio"] });
    }
  });
  chrome.action.setBadgeBackgroundColor({ color: "#ffd43b" });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!info.menuItemId.startsWith("grab:")) return;
  const formatId = info.menuItemId.slice(5);
  // A link wins over the page; a <video> src only when it's a real address (YouTube's are blob:)
  const src = info.srcUrl && /^https?:/.test(info.srcUrl) ? info.srcUrl : null;
  const url = info.linkUrl || src || info.pageUrl;
  const label = MENU.find((m) => m.id === formatId)?.title ?? formatId;
  try {
    if (VG.isYouTube(url)) await VG.freshYouTubeLogin();
    const cookies = await VG.cookieTextFor([url]);
    let items;
    let source;
    try {
      // Playlist links queue every video in them
      source = await VG.info({ url, cookies });
      items = source.kind === "playlist"
        ? source.entries.map((e) => ({ url: e.url, format_id: formatId, label, title: e.title, thumbnail: e.thumbnail, group: source.title }))
        : [{ url: source.webpage_url, format_id: formatId, label, title: source.title, thumbnail: source.thumbnail, cookies }];
    } catch (err) {
      // A site the server can't read: fall back to the video this tab was seen playing
      if (!err.offline && tab) await checkMaybes(tab.id);
      const [media] = err.offline || !tab ? [] : await VG.detectedMedia(tab.id);
      if (!media) throw err;
      source = { title: tab.title };
      items = [{
        url: media.url,
        format_id: formatId,
        label,
        title: tab.title,
        headers: media.headers,
        cookies: await VG.cookieTextFor([media.pageUrl, media.url]),
      }];
    }
    const { jobs } = await VG.api("/jobs/", { method: "POST", body: { items } });
    await track(jobs.map((j) => j.id));
    notify(
      "queued",
      source.kind === "playlist" ? `Queued ${items.length} videos` : "Queued",
      `${source.title || tab?.title || url} · ${label}`,
    );
  } catch (err) {
    notify("error", "Couldn't queue that", err.message);
  }
});

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message.type === "track") {
    track(message.ids).then(() => reply(true));
    return true;
  }
  if (message.type === "jobs") {
    // The popup has a live stream open and passes every update on
    handleJobs(message.jobs).then(() => reply(true));
    return true;
  }
  return false;
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== POLL_ALARM) return;
  try {
    const { jobs } = await VG.api("/jobs/");
    await handleJobs(jobs);
  } catch {
    // Server away for a moment: try again on the next tick
  }
});

/** Remember jobs this extension queued, so they can be saved and announced when they finish. */
const track = serial(async (ids) => {
  const { pending = {} } = await chrome.storage.local.get("pending");
  for (const id of ids) pending[id] = Date.now();
  await chrome.storage.local.set({ pending });
  // Chrome won't fire alarms more often than every 30 seconds
  chrome.alarms.create(POLL_ALARM, { periodInMinutes: 0.5 });
});

const handleJobs = serial(async (jobs) => {
  const settings = await VG.getSettings();
  const { pending = {} } = await chrome.storage.local.get("pending");
  const byId = new Map(jobs.map((j) => [j.id, j]));
  // The desktop app puts files in their folders and announces them itself
  const desktop = VG.isDesktop(await VG.serverStatus().catch(() => null));

  for (const id of Object.keys(pending)) {
    const job = byId.get(id);
    if (!job) {
      delete pending[id];
    } else if (job.status === "done") {
      delete pending[id];
      if (desktop) continue;
      if (settings.autoSave) saveFile(job, settings.server);
      notify(`done:${id}`, "Ready", `${job.title || job.url}${job.notice ? `\n${job.notice}` : ""}`);
    } else if (job.status === "error") {
      delete pending[id];
      if (desktop) continue;
      notify(`error:${id}`, "Download failed", `${job.title || job.url}\n${job.error || ""}`);
    } else if (job.status === "cancelled") {
      delete pending[id];
    }
  }
  await chrome.storage.local.set({ pending });

  const active = jobs.filter(VG.isActive).length;
  chrome.action.setBadgeText({ text: active ? String(active) : "" });
  if (!active && !Object.keys(pending).length) chrome.alarms.clear(POLL_ALARM);
});

function saveFile(job, server) {
  // The server names the file (Content-Disposition); the browser's download manager does the rest.
  // Never caught and handed back to the app (see "Catch browser downloads")
  passThrough.add(`${server}/api/jobs/${job.id}/file/`);
  chrome.downloads.download({ url: `${server}/api/jobs/${job.id}/file/` });
}

async function notify(id, title, message) {
  const { notify: enabled } = await VG.getSettings();
  if (!enabled) return;
  chrome.notifications.create(id, {
    type: "basic",
    iconUrl: chrome.runtime.getURL("icons/icon-128.png"),
    title,
    message: message.slice(0, 300),
  });
}

// --- videos playing on pages ---------------------------------------------------------
// The browser fetches the real file or stream a page plays. Remembering those per tab lets the
// popup offer them on sites the server can't read by itself. Only sites the user allowed are
// visible here (localhost always; every site once "Detect videos" is on in Settings).

// HLS, DASH, Smooth Streaming and HDS
const MANIFEST = /\.(m3u8|mpd|f4m)$|\.isml?\/manifest/i;
const MEDIA_FILE = /\.(mp4|webm|m4v|mov|mkv|ogv|flv|mp3|m4a|ogg|opus|wav)(?:$|[?#])/i;
const MANIFEST_TYPE = /mpegurl|dash\+xml|ms-sstr\+xml|f4m\+xml/i;
// Some players get their playlist under another name (master.txt, /playlist/abc): it looks like
// plain text from outside, so these are looked into once the user asks what's playing
const MAYBE_URL = /m3u8|mpd\b|hls|dash\b|playlist|chunklist|manifest|master|stream|\.txt\b/i;
const MAYBE_TYPE = /^($|text\/(plain|xml)|application\/(xml|octet-stream|force-download)|binary\/)/i;
const MAYBE_MAX_BYTES = 1024 * 1024;
const MEDIA_TYPE = /^(video|audio)\//i;
// Pieces of a stream, not the stream itself
const SEGMENT = /\.(ts|m4s|m4f|cmf[vat]|aac|vtt|srt|key)(?:$|[?#])|[?&](range|bytes)=\d|init\.mp4|\/(QualityLevels|Fragments)\(|Seg\d+-Frag\d+/i;
// YouTube's own servers (YouTube links work directly) and common ad hosts
const SKIP_HOST = /(^|\.)(googlevideo\.com|ytimg\.com|doubleclick\.net|googlesyndication\.com|imasdk\.googleapis\.com)$/i;
const MIN_FILE_BYTES = 512 * 1024; // smaller files are previews, sounds or ad snippets
const MAX_PER_TAB = 15; // of streams, of files and of maybes

const mediaKind = (url, type) => {
  if (/mpegurl/i.test(type)) return "hls";
  if (/dash\+xml/i.test(type)) return "dash";
  if (/ms-sstr/i.test(type)) return "smooth";
  if (/f4m/i.test(type)) return "hds";
  return /\.mpd$|format=mpd/i.test(url.pathname) ? "dash" : /\.f4m$/i.test(url.pathname) ? "hds" : /\.isml?\/manifest(?!.*m3u8)/i.test(url.pathname) ? "smooth" : "hls";
};

const header = (headers, name) => headers?.find((h) => h.name.toLowerCase() === name)?.value || "";

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0 || details.statusCode >= 400) return;
    let url;
    try {
      url = new URL(details.url);
    } catch {
      return;
    }
    if (!/^https?:$/.test(url.protocol) || SKIP_HOST.test(url.hostname)) return;

    const type = header(details.responseHeaders, "content-type");
    const manifest = MANIFEST.test(url.pathname) || MANIFEST_TYPE.test(type);
    const file = !manifest && (MEDIA_FILE.test(url.pathname) || MEDIA_TYPE.test(type));
    if (!manifest && (SEGMENT.test(details.url) || /mp2t/i.test(type))) return;

    // A partial (206) answer gives the full size after the slash in Content-Range
    const range = header(details.responseHeaders, "content-range").match(/\/(\d+)$/);
    const size = Number(range?.[1] || header(details.responseHeaders, "content-length")) || null;
    if (file && size && size < MIN_FILE_BYTES) return;

    const maybe =
      !manifest && !file && details.method === "GET" && details.type !== "media" &&
      MAYBE_URL.test(url.pathname + url.search) && (MAYBE_TYPE.test(type) || /m3u8/i.test(url.pathname)) && !(size > MAYBE_MAX_BYTES);
    if (!manifest && !file && !maybe) return;

    recordMedia(details, { kind: manifest ? mediaKind(url, type) : file ? "file" : "maybe", size });
  },
  { urls: ["<all_urls>"], types: ["media", "xmlhttprequest", "other"] },
  ["responseHeaders"],
);

const recordMedia = serialMedia(async (details, { kind, size }) => {
  const { server, detect } = await VG.getSettings();
  if (!detect || details.url.startsWith(server)) return;

  let tab;
  try {
    tab = await chrome.tabs.get(details.tabId);
  } catch {
    return;
  }
  // The page that asked for it: Firefox says so; in Chrome a sub-frame only gives its origin
  const pageUrl = details.documentUrl || (details.frameId === 0 ? tab.url : null) || (details.initiator ? `${details.initiator}/` : tab.url);
  const origin = (() => {
    try {
      return new URL(pageUrl).origin;
    } catch {
      return null;
    }
  })();

  const entry = {
    url: details.url,
    kind,
    ext: (details.url.match(/\.([a-z0-9]{2,5})(?:$|[?#])/i)?.[1] || "").toLowerCase(),
    size,
    pageUrl,
    title: tab.title || "",
    headers: { Referer: pageUrl, ...(origin ? { Origin: origin } : {}), "User-Agent": navigator.userAgent },
    seenAt: Date.now(),
  };

  const key = VG.mediaKey(details.tabId);
  const list = (await chrome.storage.session.get(key))[key] || [];
  // Same file with fresh tokens in the query counts once
  const id = details.url.split("?")[0];
  const known = list.find((m) => m.url.split("?")[0] === id);
  // Looked into before: live players ask for their playlist every few seconds
  if (kind === "maybe" && known) entry.kind = known.kind;
  const rest = list.filter((m) => m !== known);
  // Counted apart, or the pieces of a stream push the stream itself out
  const count = {};
  const group = (m) => (["file", "maybe", "no"].includes(m.kind) ? m.kind : "stream");
  const kept = [entry, ...rest].filter((m) => (count[group(m)] = (count[group(m)] || 0) + 1) <= MAX_PER_TAB);
  await chrome.storage.session.set({ [key]: kept });
});

/** With no stream in plain sight, find out which of the maybes is one. The server reads them. */
async function checkMaybes(tabId) {
  const key = VG.mediaKey(tabId);
  const all = (await chrome.storage.session.get(key))[key] || [];
  if (all.some((m) => !["file", "maybe", "no"].includes(m.kind))) return;
  // The list of qualities is asked for before the quality that plays
  const maybes = all.filter((m) => m.kind === "maybe").reverse().slice(0, 6);
  const kinds = new Map();
  await Promise.all(
    maybes.map(async (m) => {
      try {
        const cookies = await VG.cookieTextFor([m.pageUrl, m.url]);
        const { kind, formats } = await VG.info({ url: m.url, headers: m.headers, cookies });
        kinds.set(m.url, kind === "video" && formats?.length ? "stream" : "no");
      } catch (err) {
        if (!err.offline) kinds.set(m.url, "no");
      }
    }),
  );
  if (!kinds.size) return;
  await serialMedia(async () => {
    const list = (await chrome.storage.session.get(key))[key] || [];
    await chrome.storage.session.set({ [key]: list.map((m) => (m.kind === "maybe" && kinds.has(m.url) ? { ...m, kind: kinds.get(m.url) } : m)) });
  })();
}

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message.type !== "check-media") return false;
  checkMaybes(message.tabId).then(() => reply(true), () => reply(false));
  return true;
});

const forgetTab = serialMedia((tabId) => chrome.storage.session.remove([VG.mediaKey(tabId), VG.pageKey(tabId)]));
chrome.tabs.onRemoved.addListener((tabId) => forgetTab(tabId));
chrome.tabs.onUpdated.addListener((tabId, change) => {
  // A new page in the tab: what the old one played no longer applies
  if (change.url) forgetTab(tabId);
});

// --- YouTube login sync ----------------------------------------------------------------
// With "Keep it up to date" on, the server's YouTube cookies follow this browser's login:
// every 6 hours, and shortly after YouTube changes a login cookie.

const SYNC_ALARM = "sync-youtube";
const SYNC_SOON_ALARM = "sync-youtube-soon";

async function scheduleYouTubeSync() {
  const { syncYouTube } = await VG.getSettings();
  if (syncYouTube) chrome.alarms.create(SYNC_ALARM, { periodInMinutes: 360 });
  else {
    chrome.alarms.clear(SYNC_ALARM);
    chrome.alarms.clear(SYNC_SOON_ALARM);
  }
}

// Tell Video Grabber the extension is here, so it stops offering it
const sayHello = () =>
  VG.api("/extension/hello/", { method: "POST", body: { version: chrome.runtime.getManifest().version }, autoStart: false }).catch(() => {});
chrome.runtime.onStartup.addListener(sayHello);
chrome.runtime.onInstalled.addListener(sayHello);

chrome.runtime.onStartup.addListener(scheduleYouTubeSync);
chrome.runtime.onInstalled.addListener(async () => {
  await scheduleYouTubeSync();
  // Hand the login over straight away instead of at the first alarm
  await VG.freshYouTubeLogin();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.syncYouTube) scheduleYouTubeSync();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== SYNC_ALARM && alarm.name !== SYNC_SOON_ALARM) return;
  if ((await VG.getSettings()).syncYouTube) await VG.syncYouTubeLogin();
});

chrome.cookies.onChanged.addListener(async ({ cookie }) => {
  if (!cookie.domain.endsWith("youtube.com") || !VG.YOUTUBE_LOGIN_COOKIES.includes(cookie.name)) return;
  if (!(await VG.getSettings()).syncYouTube) return;
  // Logging in or out changes several cookies at once: sync once, a minute later
  chrome.alarms.create(SYNC_SOON_ALARM, { delayInMinutes: 1 });
});

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message.type !== "sync-youtube") return false;
  VG.syncYouTubeLogin().then(reply);
  return true;
});

// --- the floating "Download" button on videos ---------------------------------------------
// overlay.js runs on every site (manifest content script). It asks here for the formats; the
// lookup works like the right-click menu.

/** The overlay's lookups, kept for the click that follows (per tab) */
const overlayKey = (tabId) => `overlay:${tabId}`;

/** Look up what a player plays: the link of a hover preview, or else the frame's page (an embedded player), the tab's page, then the stream seen. */
async function overlayInfo({ pageUrl, frameUrl, linkUrl, player, fresh = false }, tab) {
  // Looked up alongside, so a site the server can't read doesn't take twice as long
  const seen = linkUrl ? Promise.resolve(null) : playingSource(tab, player, fresh).catch(() => null);
  // A frame can't see the address of the page around it; the tab can
  const candidates = [...new Set((linkUrl ? [linkUrl] : [frameUrl, pageUrl || tab.url]).filter((u) => /^https?:/.test(u || "")))];
  let lastError = null;
  for (const url of candidates) {
    try {
      if (VG.isYouTube(url)) await VG.freshYouTubeLogin();
      const cookies = await VG.cookieTextFor([url]);
      const source = await VG.info({ url, cookies }, { fresh });
      await chrome.storage.session.set({ [overlayKey(tab.id)]: { source, cookies } });
      return { ok: true, source };
    } catch (err) {
      if (err.offline) return { ok: false, offline: true, error: err.message };
      lastError = err;
    }
  }
  // A site the server can't read: the video the tab was seen playing
  const source = await seen;
  if (source) {
    await chrome.storage.session.set({ [overlayKey(tab.id)]: { source } });
    return { ok: true, source };
  }
  return { ok: false, error: lastError?.message || "No video found here." };
}

/** The streams and files the tab was seen playing, one entry per quality; the player's own come first */
async function playingSource(tab, player, fresh = false) {
  await checkMaybes(tab.id);
  const media = (await VG.detectedMedia(tab.id)).sort((a, b) => (a.kind === "file") - (b.kind === "file")).slice(0, 6);
  const found = await Promise.all(
    media.map(async (m) => {
      if (m.kind === "file") return { m, formats: [], duration: 0 };
      try {
        const cookies = await VG.cookieTextFor([m.pageUrl, m.url]);
        const { formats = [], duration = 0, live = false } = await VG.info({ url: m.url, headers: m.headers, cookies }, { fresh });
        return { m, formats, duration, live };
      } catch {
        return { m, formats: [], duration: 0 };
      }
    }),
  );
  // A live stream has no length
  const sameLength = (a, b) => (a.live && b.live) || (a.duration > 0 && b.duration > 0 && Math.abs(a.duration - b.duration) <= 3);
  const listed = (s) => s.formats.filter((f) => f.type === "video" && f.format_id !== "best");
  const playing = (s) => !!player && sameLength(s, player);
  // A player loads the list of qualities and then the one it picked: that one is in the list already
  const streams = found.filter((s) => listed(s).length || !found.some((o) => listed(o).length && sameLength(o, s)));
  if (!streams.length) return null;

  // What the player shows is the quality of a stream that doesn't say; wide films count by their width
  const shown = player?.height ? `${player.width >= player.height ? Math.max(player.height, Math.round((player.width * 9) / 16)) : player.width}p` : "";
  const entries = streams
    .sort((a, b) => playing(b) - playing(a))
    .flatMap((s) => {
      const base = { url: s.m.url, kind: s.m.kind, headers: s.m.headers, pageUrl: s.m.pageUrl, other: streams.some(playing) && !playing(s), ...(s.live ? { note: "Records until you stop it" } : {}) };
      const audio = s.formats.filter((f) => f.type === "audio").map((f) => ({ ...base, ...f, size: f.filesize, note: base.note || f.note }));
      const videos = listed(s).map((f) => ({ ...base, ...f, size: f.filesize, note: base.note || f.note }));
      if (videos.length) return [...videos, ...audio];
      const quality = playing(s) || streams.length === 1 ? shown : "";
      return [{ ...base, type: "video", format_id: "best", quality: quality || "Video", ext: s.m.kind === "file" ? s.m.ext : "mp4", size: s.m.size && s.m.kind === "file" ? s.m.size : s.formats[0]?.filesize }, ...audio];
    });
  return { kind: "media", title: tab.title, live: !!streams[0].live, duration: streams[0].duration || player?.duration || 0, entries };
}

/** Queue what was picked in the overlay's menu */
async function overlayGrab({ choice }, tab) {
  const saved = (await chrome.storage.session.get(overlayKey(tab.id)))[overlayKey(tab.id)];
  if (!saved) throw new Error("Look the video up again.");
  const { source, cookies } = saved;
  const status = await VG.serverStatus().catch(() => null);
  let items;
  if (choice.pick) {
    // The TV wall's playlist picker, in a tab next to this one
    const link = source.webpage_url;
    chrome.tabs.create({ url: `${(await VG.getSettings()).server}/?url=${encodeURIComponent(link)}`, index: tab.index + 1 });
    return { ok: true, opened: true };
  }
  const current = source.kind === "playlist" && choice.scope === "current" && source.entries.find((e) => e.id === source.current);
  if (current) {
    // Just the video playing inside the playlist (a Mix, an album)
    items = [{ url: current.url, format_id: choice.format_id, label: choice.label, title: current.title, thumbnail: current.thumbnail, cookies }];
  } else if (source.kind === "playlist") {
    items = source.entries.map((e) => ({ url: e.url, format_id: choice.format_id, label: choice.label, title: e.title, thumbnail: e.thumbnail, group: source.title }));
  } else if (source.kind === "media") {
    const m = source.entries[choice.index];
    const direct = m.kind === "file" && VG.hasFeature(status, "direct");
    items = [{
      url: m.url,
      format_id: m.format_id,
      label: choice.label,
      title: source.title || tab.title,
      headers: m.headers,
      cookies: await VG.cookieTextFor([m.pageUrl, m.url]),
      ...(direct ? { mode: "direct", filename: fileNameFor(source.title || tab.title, m.ext), size: m.size || undefined } : {}),
    }];
  } else {
    items = [{ url: source.webpage_url, format_id: choice.format_id, label: choice.label, title: source.title, thumbnail: source.thumbnail, cookies }];
  }
  const { jobs } = await VG.api("/jobs/", { method: "POST", body: { items } });
  await track(jobs.map((j) => j.id));
  notify("queued", items.length > 1 ? `Queued ${items.length} videos` : "Queued", `${(current && current.title) || source.title || tab.title} · ${choice.label}`);
  return { ok: true, count: jobs.length };
}

const fileNameFor = (title, ext) => {
  const name = (title || "video").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 150) || "video";
  return ext ? `${name}.${ext}` : name;
};

/** The theme's fonts for the overlay, as base64 (messages carry JSON only) */
const overlayFonts = () =>
  Promise.all(
    [
      { file: "rubik.woff2", family: "VG Rubik", weight: "500 900" },
      { file: "playfair-italic.woff2", family: "VG Playfair", weight: "900", style: "italic" },
    ].map(async ({ file, ...font }) => {
      const bytes = new Uint8Array(await (await fetch(chrome.runtime.getURL(`fonts/${file}`))).arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return { ...font, data: btoa(binary) };
    }),
  );

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  const tab = sender.tab;
  if (!tab) return false;
  const run = (work) => {
    work.then(reply, (err) => reply({ ok: false, error: err.message, offline: !!err.offline }));
    return true;
  };
  if (message.type === "overlay-info") return run(overlayInfo(message, tab));
  if (message.type === "overlay-fonts") return run(overlayFonts().then((fonts) => ({ ok: true, fonts })));
  if (message.type === "overlay-grab") return run(overlayGrab(message, tab));
  if (message.type === "overlay-hide-site") {
    return run(
      (async () => {
        const { overlayHidden } = await VG.getSettings();
        const host = message.host;
        if (host && !overlayHidden.includes(host)) await chrome.storage.local.set({ overlayHidden: [...overlayHidden, host] });
        return { ok: true };
      })(),
    );
  }
  if (message.type === "catch-bypass") {
    // Alt-click on a link: let the browser download it itself
    passThrough.add(message.url);
    setTimeout(() => passThrough.delete(message.url), 15_000);
    reply(true);
    return false;
  }
  return false;
});

// --- catch video downloads -----------------------------------------------------------------
// With the desktop app running, video files the browser would download go to the app instead:
// it fetches them over several connections into its Video folder. Everything else stays with the
// browser. Alt-click on a link, or the switch in Settings, keeps a video in the browser too.

// Addresses the browser should download itself (re-issued downloads, auto-saves, alt-clicks)
const passThrough = new Set();
let catchRules = null;

async function catchSettings() {
  if (catchRules && Date.now() - catchRules.at < 60_000) return catchRules.value;
  const value = await VG.api("/settings/", { autoStart: false });
  catchRules = { at: Date.now(), value: value.catch || null };
  return catchRules.value;
}

// Video Grabber is for video: archives, installers, documents and the like always stay with the
// browser, whatever list the app has. The same list as VIDEO_EXTENSIONS in the engine's settings.rs.
const VIDEO_EXT = new Set(["mp4", "mkv", "webm", "avi", "mov", "m4v", "flv", "wmv", "mpg", "mpeg", "ts", "m2ts", "3gp", "ogv", "mts", "vob", "f4v", "asf", "rm", "rmvb", "divx", "mxf"]);

const extensionOf = (name) => (name.toLowerCase().match(/\.(tar\.(?:gz|xz|bz2|zst)|[a-z0-9]{1,8})$/)?.[1] || "").replace(/^tar\./, "");
const baseName = (path) => (path || "").split(/[\\/]/).pop();

/** Should the app take this download? Then the name to give it */
async function shouldCatch(item) {
  const url = item.finalUrl || item.url;
  if (!/^https?:/.test(url) || item.byExtensionId === chrome.runtime.id) return null;
  if (passThrough.has(url) || passThrough.has(item.url)) {
    passThrough.delete(url);
    passThrough.delete(item.url);
    return null;
  }
  const settings = await VG.getSettings();
  if (!settings.catchDownloads || url.startsWith(settings.server)) return null;
  let rules;
  try {
    if (!VG.hasFeature(await VG.serverStatus(), "catch")) return null;
    rules = await catchSettings();
  } catch {
    return null; // the app isn't running: the browser keeps the download
  }
  if (!rules?.enabled) return null;
  const name = baseName(item.filename) || baseName(decodeURIComponent(new URL(url).pathname));
  const ext = extensionOf(name);
  if (!ext || !VIDEO_EXT.has(ext) || !rules.extensions.includes(ext)) return null;
  if (item.mime && !/^(video\/|application\/(octet-stream|x-mpegurl|vnd\.apple\.mpegurl|x-matroska|mp4))/i.test(item.mime)) return null;
  const size = item.totalBytes > 0 ? item.totalBytes : item.fileSize > 0 ? item.fileSize : 0;
  if (size && size < (rules.min_size_mb || 0) * 1024 * 1024) return null;
  return { url, name, ext, size };
}

if (chrome.downloads.onDeterminingFilename) {
  // Chrome: decide once the server has named the file (download.php?id=1 → setup.exe)
  chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
    shouldCatch(item).then(async (caught) => {
      if (caught) await handOver(item, caught);
      suggest();
    }, () => suggest());
    return true;
  });
} else {
  chrome.downloads.onCreated.addListener(async (item) => {
    const caught = await shouldCatch(item);
    if (caught) await handOver(item, caught);
  });
}

async function handOver(item, { url, name, ext, size }) {
  // Take it from the browser before it writes much
  try {
    await chrome.downloads.cancel(item.id);
    await chrome.downloads.erase({ id: item.id });
  } catch {
    return;
  }
  const headers = { "User-Agent": navigator.userAgent };
  if (item.referrer) headers.Referer = item.referrer;
  let cookies = null;
  try {
    // Downloads behind a login need it; it only goes to the app on this computer
    const found = await chrome.cookies.getAll({ url });
    if (found.length) cookies = VG.toCookieText(found);
  } catch {
    // no permission for that site
  }
  const item_ = { url, mode: "direct", label: ext.toUpperCase(), title: name, headers, ...(name ? { filename: name } : {}), ...(size ? { size } : {}), ...(cookies ? { cookies } : {}) };
  try {
    const { jobs } = await VG.api("/jobs/", { method: "POST", body: { items: [item_] } });
    await track(jobs.map((j) => j.id));
    notify("caught", "Downloading in Video Grabber", name || url);
  } catch (err) {
    // The app said no: give the download back to the browser
    passThrough.add(url);
    chrome.downloads.download({ url, ...(name ? { filename: name } : {}) });
    notify("catch-failed", "Downloading in the browser instead", err.message);
  }
}
