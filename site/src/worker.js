// Video Grabber's website: the landing page (static files in public/) plus a few dynamic routes.
//
//   /api/latest                 the newest desktop release: version, notes, date and download links
//   /download/<what>            a redirect to that file on GitHub (windows, windows-msi, linux,
//                               linux-deb, chrome, firefox); "auto" picks by the visitor's system.
//                               Without an email on record it goes back to the page, which asks
//                               for one (/?get=<what>). The extension (chrome, firefox) needs the
//                               app's signed link instead (extension.js)
//   /api/extension/link         the signed link the app opens to hand out the extension
//   /extension                  the extension's page; ?key=… from that link unlocks it
//   /api/extension/state        whether this browser has it unlocked
//   /updates/latest.json        the desktop app's update feed (installed apps ask it twice a day)
//
//   /api/email                  the email needed before a download
//   /stats                      download counts and emails, for the owner (stats.js)
//
// GitHub stores "Video Grabber_1.0.0_…" as "Video.Grabber_1.0.0_…" (spaces become dots).
// Everything comes from the release workflow's "desktop-updates" feed on GitHub, read live and
// cached for a few minutes, so a new desktop-v* release shows up here without redeploying.
// Set the UPDATES_PAUSED variable to "1" to stop offering an update to installed apps (the
// download buttons keep working).

import { extensionLink, extensionState, extensionUnlocked, openExtensionLink } from "./extension.js";
import { countDownload, hasGivenEmail, saveEmail, stats } from "./stats.js";

const CACHE_SECONDS = 300;
/** Downloads that are the browser extension, handed out through the app */
const EXTENSION = ["chrome", "firefox"];

const github = (env) => `https://github.com/${env.GITHUB_REPO}`;
const feedUrl = (env) => `${github(env)}/releases/download/desktop-updates/latest.json`;
const releaseFile = (env, version, name) => `${github(env)}/releases/download/desktop-v${version}/${encodeURIComponent(name)}`;
const feedFile = (env, name) => `${github(env)}/releases/download/desktop-updates/${encodeURIComponent(name)}`;

/** The update feed tauri-action wrote, or null before the first desktop release */
async function readFeed(env, ctx) {
  const cache = caches.default;
  const key = new Request(`https://cache.internal/feed/${env.GITHUB_REPO}`);
  const hit = await cache.match(key);
  if (hit) return hit.status === 200 ? hit.json() : null;

  let feed = null;
  try {
    const res = await fetch(feedUrl(env), { headers: { "user-agent": "video-grabber-site" }, redirect: "follow" });
    if (res.ok) {
      const data = await res.json();
      if (data && typeof data.version === "string" && data.platforms) feed = data;
    }
  } catch {
    // GitHub unreachable: answer "nothing yet" for a short while
  }
  const stored = feed
    ? new Response(JSON.stringify(feed), { headers: { "content-type": "application/json", "cache-control": `max-age=${CACHE_SECONDS}` } })
    : new Response("null", { status: 404, headers: { "cache-control": "max-age=60" } });
  ctx.waitUntil(cache.put(key, stored));
  return feed;
}

const versionOf = (feed) => feed.version.replace(/^v/, "");

/** Where each download lives (the updater's own links where it has them, else the usual names) */
function downloads(env, feed) {
  const v = versionOf(feed);
  const p = feed.platforms || {};
  const from = (...keys) => keys.map((k) => p[k]?.url).find(Boolean);
  return {
    windows: from("windows-x86_64-nsis", "windows-x86_64") || releaseFile(env, v, `Video.Grabber_${v}_x64-setup.exe`),
    "windows-msi": from("windows-x86_64-msi") || releaseFile(env, v, `Video.Grabber_${v}_x64_en-US.msi`),
    linux: from("linux-x86_64-appimage", "linux-x86_64") || releaseFile(env, v, `Video.Grabber_${v}_amd64.AppImage`),
    "linux-deb": from("linux-x86_64-deb") || releaseFile(env, v, `Video.Grabber_${v}_amd64.deb`),
    // The release workflow keeps the newest extension under fixed names in the feed release
    chrome: feedFile(env, "video-grabber-extension-chrome.zip"),
    firefox: feedFile(env, "video-grabber-extension-firefox.zip"),
  };
}

/** The visitor's system from the User-Agent (Client Hints first) */
function systemOf(request) {
  const hint = (request.headers.get("sec-ch-ua-platform") || "").replace(/"/g, "").toLowerCase();
  const ua = (request.headers.get("user-agent") || "").toLowerCase();
  if (hint === "windows" || ua.includes("windows")) return "windows";
  if (hint === "linux" || (ua.includes("linux") && !ua.includes("android"))) return "linux";
  return null;
}

const json = (body, init = {}) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": `public, max-age=${CACHE_SECONDS}`, "access-control-allow-origin": "*", ...(init.headers || {}) },
  });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (path === "/api/latest") {
      const feed = await readFeed(env, ctx);
      if (!feed) return json({ available: false, releases: `${github(env)}/releases`, repo: github(env) }, { headers: { "cache-control": "public, max-age=60" } });
      return json({
        available: true,
        version: versionOf(feed),
        notes: feed.notes || "",
        date: feed.pub_date || null,
        downloads: downloads(env, feed),
        release: `${github(env)}/releases/tag/desktop-v${versionOf(feed)}`,
        repo: github(env),
      });
    }

    if (path.startsWith("/download/")) {
      let what = path.slice("/download/".length);
      const feed = await readFeed(env, ctx);
      // Nothing released yet: the releases page says so better than a 404
      if (!feed) return Response.redirect(`${github(env)}/releases`, 302);
      if (what === "auto") what = systemOf(request) || "";
      const target = downloads(env, feed)[what];
      if (!target) return Response.redirect(`${url.origin}/#download`, 302);
      if (EXTENSION.includes(what)) {
        // Only through the app's link
        if (!(await extensionUnlocked(request, env))) return new Response(null, { status: 302, headers: { location: `${url.origin}/extension`, "cache-control": "no-store" } });
      } else if (!hasGivenEmail(request)) {
        return new Response(null, { status: 302, headers: { location: `${url.origin}/?get=${what}#get`, "cache-control": "no-store" } });
      }
      ctx.waitUntil(countDownload(request, env, what, versionOf(feed)));
      return new Response(null, { status: 302, headers: { location: target, "cache-control": "no-store" } });
    }

    if (path === "/api/email") return saveEmail(request, env);
    if (path === "/api/extension/link") return extensionLink(request, env);
    if (path === "/api/extension/state") return extensionState(request, env);
    if (path === "/extension" && url.searchParams.has("key")) return openExtensionLink(request, env, url);
    if (path === "/stats" || path.startsWith("/stats/")) return stats(request, env, path);

    if (path === "/updates/latest.json") {
      // 204 = "no update" to the app's updater
      if (env.UPDATES_PAUSED === "1") return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      const feed = await readFeed(env, ctx);
      if (!feed) return new Response(null, { status: 204, headers: { "cache-control": "max-age=60" } });
      return json(feed);
    }

    return env.ASSETS.fetch(request);
  },
};
