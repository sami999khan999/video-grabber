// Helpers shared by the popup, the options page and the background script.
// A classic script (no modules) so Chrome's service worker and Firefox's event page can both load it.

/* eslint-disable no-unused-vars */
var VG = (() => {
  const DEFAULTS = {
    server: "http://localhost:7845",
    autoSave: true,
    notify: true,
    // Pass the user's login for the video's site along with a download (off unless they opt in)
    sendCookies: false,
    // Keep the server's YouTube cookies in step with this browser's login, so history, feeds,
    // private playlists and the bot check just work
    syncYouTube: true,
    // The floating "Download" button on playing videos, and the sites it stays off
    overlay: true,
    overlayHidden: [],
    // Hand video files the browser would download to the desktop app (several connections)
    catchDownloads: true,
    // Notice the video files and streams pages play (kept in the browser until Grab)
    detect: true,
  };

  // The desktop app's native messaging host (it starts the app when the extension asks)
  const NATIVE_HOST = "com.videograbber.app";

  // --- YouTube login -------------------------------------------------------------------

  // Only youtube.com is read for the YouTube login, nothing else
  const YOUTUBE = { origins: ["https://*.youtube.com/*"] };
  const hasYouTube = () => chrome.permissions.contains(YOUTUBE);
  const requestYouTube = () => chrome.permissions.request(YOUTUBE);
  // Present only while someone is logged in to YouTube in this browser
  const YOUTUBE_LOGIN_COOKIES = ["LOGIN_INFO", "SAPISID", "__Secure-3PAPISID", "__Secure-3PSID"];

  /**
   * Send this browser's YouTube login to the server, where it replaces the stored cookies
   * (the same slot a manual cookies.txt upload uses). Remembers how it went in lastYouTubeSync.
   */
  const syncYouTubeLogin = async () => {
    const record = async (result) => {
      await chrome.storage.local.set({ lastYouTubeSync: { ...result, at: Date.now() } });
      return result;
    };
    if (!(await hasYouTube())) {
      return record({ ok: false, error: "The extension isn't allowed to read YouTube's cookies yet. Turn it on in Settings." });
    }
    const cookies = await chrome.cookies.getAll({ domain: "youtube.com" });
    if (!cookies.some((c) => YOUTUBE_LOGIN_COOKIES.includes(c.name))) {
      return record({ ok: false, error: "You're not logged in to YouTube in this browser. Log in on youtube.com, then try again." });
    }
    try {
      const result = await api("/cookies/", { method: "POST", body: { content: toCookieText(cookies), origin: "extension" } });
      return record({ ok: true, count: result.count });
    } catch (err) {
      return record({ ok: false, error: err.message });
    }
  };

  const isYouTube = (url) => {
    try {
      const host = new URL(url).hostname;
      return host === "youtube.com" || host.endsWith(".youtube.com") || host === "youtu.be";
    } catch {
      return false;
    }
  };

  /**
   * Before looking up a YouTube link: make sure the server has this browser's current login.
   * YouTube rotates login cookies often, so a copy only minutes old can already be dead; this
   * resends it unless it went out in the last two minutes. Quietly does nothing when sync is off,
   * the browser hasn't allowed reading YouTube's cookies, or nobody is logged in.
   */
  const freshYouTubeLogin = async () => {
    if (!(await getSettings()).syncYouTube || !(await hasYouTube())) return null;
    const { lastYouTubeSync: last } = await chrome.storage.local.get("lastYouTubeSync");
    if (last?.ok && Date.now() - last.at < 2 * 60 * 1000) return last;
    return syncYouTubeLogin();
  };

  // Every site is in the manifest (the download button works everywhere); seeing what pages play is
  // a switch on top. Firefox lets people withdraw site access, so it's checked too.
  const ALL_SITES = { origins: ["http://*/*", "https://*/*"] };
  const hasAllSites = async () => (await getSettings()).detect && (await chrome.permissions.contains(ALL_SITES));
  const requestAllSites = async () => {
    const granted = await chrome.permissions.request(ALL_SITES);
    if (granted) await chrome.storage.local.set({ detect: true });
    return granted;
  };

  // Videos the background script saw a tab load, newest first
  const mediaKey = (tabId) => `media:${tabId}`;
  // What the popup looked this tab's page up as (see popup.js)
  const pageKey = (tabId) => `page:${tabId}`;
  /** Without what turned out not to be a video, and without the numbered pieces of a stream */
  const tidyMedia = (list = []) => {
    const media = list.filter((m) => m.kind !== "maybe" && m.kind !== "no");
    if (media.every((m) => m.kind === "file")) return media;
    const shape = (m) => m.url.split("?")[0].replace(/\d+/g, "#");
    const count = {};
    for (const m of media) if (m.kind === "file") count[shape(m)] = (count[shape(m)] || 0) + 1;
    return media.filter((m) => m.kind !== "file" || count[shape(m)] < 3);
  };
  const detectedMedia = async (tabId) => tidyMedia((await chrome.storage.session.get(mediaKey(tabId)))[mediaKey(tabId)]);

  /**
   * The browser's cookies for these addresses as a Netscape cookies.txt, for one download.
   * Null when the user hasn't opted in, or there are none.
   */
  const cookieTextFor = async (urls) => {
    if (!(await getSettings()).sendCookies) return null;
    const found = new Map();
    for (const url of new Set(urls.filter((u) => /^https?:/.test(u)))) {
      let cookies = [];
      try {
        cookies = await chrome.cookies.getAll({ url });
      } catch {
        continue; // no permission for that site
      }
      for (const c of cookies) found.set(`${c.domain}|${c.path}|${c.name}`, c);
    }
    return found.size ? toCookieText([...found.values()]) : null;
  };

  /** Browser cookies as a Netscape cookies.txt, the format yt-dlp reads. */
  function toCookieText(cookies) {
    const lines = cookies.map((c) => {
      const domain = c.hostOnly ? c.domain.replace(/^\./, "") : c.domain.startsWith(".") ? c.domain : `.${c.domain}`;
      return [domain, c.hostOnly ? "FALSE" : "TRUE", c.path, c.secure ? "TRUE" : "FALSE", Math.floor(c.expirationDate || 0), c.name, c.value].join("\t");
    });
    return ["# Netscape HTTP Cookie File", ...lines, ""].join("\n");
  }

  const getSettings = async () => ({ ...DEFAULTS, ...(await chrome.storage.local.get(Object.keys(DEFAULTS))) });

  const normalizeServer = (value) => {
    const url = new URL(value.trim());
    if (!/^https?:$/.test(url.protocol)) throw new Error("The server address must start with http:// or https://");
    return url.origin;
  };

  const originPattern = (server) => `${new URL(server).origin}/*`;

  // Firefox (and Chrome for servers other than localhost) needs the user to allow the address
  const hasAccess = (server) => chrome.permissions.contains({ origins: [originPattern(server)] });
  const requestAccess = (server) => chrome.permissions.request({ origins: [originPattern(server)] });

  const readError = async (res, fallback) => {
    try {
      const data = await res.json();
      if (typeof data.error === "string") return data.error;
      return data.error?.details || fallback;
    } catch {
      return fallback;
    }
  };

  const isLocal = (server) => {
    try {
      return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(server).hostname);
    } catch {
      return false;
    }
  };

  /**
   * Start the desktop app through native messaging (it answers once its server is up).
   * Resolves to true when it runs; false when there is no desktop app on this computer.
   */
  const startApp = async () => {
    try {
      const reply = await chrome.runtime.sendNativeMessage(NATIVE_HOST, { type: "start" });
      return !!reply?.ok;
    } catch {
      return false;
    }
  };

  // When the extension last tried to start the app on its own (once a minute at most)
  let lastAutoStart = 0;

  /** Call the Video Grabber API on the configured server. */
  const api = async (path, { method = "GET", body, autoStart = true } = {}) => {
    const { server } = await getSettings();
    const send = () =>
      fetch(`${server}/api${path}`, {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
    let res;
    try {
      res = await send();
    } catch {
      // The desktop app may simply not be running yet: start it once, then try again
      if (autoStart && isLocal(server) && Date.now() - lastAutoStart > 60_000) {
        lastAutoStart = Date.now();
        if (await startApp()) {
          try {
            res = await send();
          } catch {
            // fall through to the offline error
          }
        }
      }
    }
    if (!res) {
      const err = new Error(`Can't reach Video Grabber at ${server}. Is it running?`);
      err.offline = true;
      throw err;
    }
    if (!res.ok) throw new Error(await readError(res, `The server answered ${res.status}.`));
    return res.status === 204 ? null : res.json();
  };

  // --- lookups -----------------------------------------------------------------------
  // What the server found at a link, kept a while: the popup and the Download button opened
  // again show it at once instead of asking the server (and the site) all over. A link it
  // couldn't read is kept for less. Session storage: gone when the browser closes.
  const INFO_KEPT_MS = 10 * 60 * 1000;
  const INFO_FAILED_MS = 2 * 60 * 1000;
  const INFO_PREFIX = "info:";

  /** Drop the lookups that are past their time (now and then, not on every one) */
  let infoTidied = 0;
  const tidyInfo = async () => {
    if (Date.now() - infoTidied < 60_000) return;
    infoTidied = Date.now();
    const all = await chrome.storage.session.get(null);
    const old = Object.keys(all).filter((k) => k.startsWith(INFO_PREFIX) && Date.now() - (all[k]?.at || 0) > INFO_KEPT_MS);
    if (old.length) await chrome.storage.session.remove(old);
  };

  /**
   * Look a link up on the server (POST /info/), or take the answer it gave a moment ago.
   * The login sent along isn't part of what's looked up; `fresh` asks again regardless.
   */
  const info = async (body, { fresh = false } = {}) => {
    const { server } = await getSettings();
    const key = INFO_PREFIX + JSON.stringify([server, body.url, body.start || 0, body.headers?.Referer || ""]);
    if (!fresh) {
      const kept = (await chrome.storage.session.get(key).catch(() => ({})))[key];
      if (kept && Date.now() - kept.at < (kept.error ? INFO_FAILED_MS : INFO_KEPT_MS)) {
        if (kept.error) throw new Error(kept.error);
        return kept.source;
      }
    }
    let source;
    try {
      source = await api("/info/", { method: "POST", body });
    } catch (err) {
      // Nothing is learned about the link while the server is away
      if (!err.offline) chrome.storage.session.set({ [key]: { at: Date.now(), error: err.message } }).catch(() => {});
      throw err;
    }
    // A huge playlist may not fit: then it's simply asked for again next time
    await chrome.storage.session.set({ [key]: { at: Date.now(), source } }).catch(() => {});
    tidyInfo().catch(() => {});
    return source;
  };

  const ACTIVE = ["queued", "starting", "downloading", "processing", "merging", "paused"];
  const isActive = (job) => ACTIVE.includes(job.status);
  /** A live stream being recorded: it can't be paused, only stopped and saved */
  const isRecording = (job) => !!job.live && job.status === "downloading";
  // Running or waiting, so it can still be paused (not while the file is being joined)
  const canPause = (job) => ["queued", "starting", "downloading"].includes(job.status) && !isRecording(job);

  const RANK = { downloading: 0, merging: 1, processing: 1, starting: 2, queued: 3, paused: 3, error: 4, done: 5, cancelled: 6 };
  // The priority download on top, then by status, newest first
  const byPriority = (a, b) =>
    Number(!!b.priority) - Number(!!a.priority) || RANK[a.status] - RANK[b.status] || b.created_at - a.created_at;

  const formatBytes = (bytes) => {
    if (!bytes) return "--";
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
    if (seconds == null) return "--:--";
    const total = Math.max(0, Math.floor(seconds));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return `${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${String(s).padStart(2, "0")}`;
  };

  // Playlists get one quality for every video (same choices as the web app)
  const PRESETS = [
    { id: "best", label: "Best" },
    { id: "2160p", label: "4K" },
    { id: "1440p", label: "1440p" },
    { id: "1080p", label: "1080p" },
    { id: "720p", label: "720p" },
    { id: "480p", label: "480p" },
    { id: "audio", label: "M4A" },
    { id: "audio-mp3", label: "MP3" },
  ];

  /**
   * What kind of server answers: the desktop app saves files itself and has extra features.
   * Remembered for a minute so every popup and download doesn't ask again.
   */
  let statusCache = null;
  const serverStatus = async ({ fresh = false } = {}) => {
    const { server } = await getSettings();
    if (!fresh && statusCache && statusCache.server === server && Date.now() - statusCache.at < 60_000) return statusCache.status;
    const status = await api("/status/", { autoStart: false });
    statusCache = { server, at: Date.now(), status };
    return status;
  };
  const isDesktop = (status) => status?.app === "desktop";
  const hasFeature = (status, name) => isDesktop(status) && (status.features || []).includes(name);

  // The command that starts a server for the given address (host port = the one in the address)
  const runCommand = (server) => {
    const port = new URL(server).port || "7845";
    return `docker run -d -p ${port}:7845 -v video-grabber-data:/data sami999/video-grabber`;
  };

  // "3 min ago" style, for sync times
  const timeAgo = (ms) => {
    const minutes = Math.round((Date.now() - ms) / 60000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
  };

  return {
    YOUTUBE, hasYouTube, requestYouTube, YOUTUBE_LOGIN_COOKIES, syncYouTubeLogin, timeAgo,
    ALL_SITES, hasAllSites, requestAllSites, mediaKey, pageKey, detectedMedia, tidyMedia, cookieTextFor,
    runCommand, NATIVE_HOST, startApp, isLocal, serverStatus, isDesktop, hasFeature, toCookieText,
    DEFAULTS, getSettings, normalizeServer, hasAccess, requestAccess, api, info,
    isActive, canPause, isRecording, byPriority, isYouTube, freshYouTubeLogin, formatBytes, formatDuration, PRESETS,
  };
})();
