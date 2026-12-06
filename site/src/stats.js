// Download counts and the emails people leave. /stats shows them to the owner (any user name, the
// password is the STATS_PASSWORD secret).

const NAMES = {
  windows: "Windows installer",
  "windows-msi": "Windows package (.msi)",
  linux: "Linux AppImage",
  "linux-deb": "Linux package (.deb)",
  chrome: "Extension: Chrome, Edge, Brave",
  firefox: "Extension: Firefox",
};
const BOT = /bot|crawl|spider|slurp|preview|monitor|curl|wget|python|headless|facebookexternalhit/i;
const PRIVATE = { "cache-control": "no-store", "x-robots-tag": "noindex" };

/** Count a download a person started (bots and page preloads don't count) */
export async function countDownload(request, env, what, version) {
  const ua = request.headers.get("user-agent") || "";
  if (request.method !== "GET" || !ua || BOT.test(ua) || /prefetch|prerender/i.test(request.headers.get("sec-purpose") || "")) return;
  try {
    await env.DB.prepare("INSERT INTO downloads (day, what, version, count) VALUES (date('now'), ?, ?, 1) ON CONFLICT DO UPDATE SET count = count + 1")
      .bind(what, version)
      .run();
  } catch (err) {
    console.error("Download not counted", err.message);
  }
}

const allowed = async (request, env, kind) => {
  const { success } = await env.LIMIT.limit({ key: `${kind}:${request.headers.get("cf-connecting-ip") || ""}` });
  return success;
};

// Set once an email is saved; /download/ needs it. Not a secret: it only stops the casual skip.
const EMAIL_COOKIE = "vg_email";

/** Whether this browser has left an email */
export const hasGivenEmail = (request) => new RegExp(`(?:^|;\\s*)${EMAIL_COOKIE}=1(?:;|$)`).test(request.headers.get("cookie") || "");

/** POST /api/email {email, what}: the email needed before a download */
export async function saveEmail(request, env) {
  const answer = (status, headers = {}) => new Response(null, { status, headers: { ...PRIVATE, ...headers } });
  if (request.method !== "POST") return answer(405);
  // Only from the site's own page
  if (request.headers.get("origin") !== new URL(request.url).origin) return answer(403);
  if (!(await allowed(request, env, "email"))) return answer(429);
  const text = await request.text();
  if (text.length > 1000) return answer(413);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return answer(400);
  }
  const email = String(body?.email ?? "").trim().toLowerCase();
  if (email.length > 254 || !/^\w[\w.+'-]*@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(email)) return answer(400);
  const what = Object.hasOwn(NAMES, body.what) ? body.what : "";
  await env.DB.prepare("INSERT OR IGNORE INTO emails (email, what, added) VALUES (?, ?, datetime('now'))").bind(email, what).run();
  return answer(204, { "set-cookie": `${EMAIL_COOKIE}=1; Max-Age=31536000; Path=/; Secure; HttpOnly; SameSite=Lax` });
}

/** Compared as hashes, so the time it takes says nothing */
async function isOwner(request, env) {
  const [scheme, value] = (request.headers.get("authorization") || "").split(" ");
  if (!env.STATS_PASSWORD || scheme !== "Basic" || !value) return false;
  let given;
  try {
    given = atob(value).split(":").slice(1).join(":");
  } catch {
    return false;
  }
  const hash = (s) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return crypto.subtle.timingSafeEqual(await hash(given), await hash(env.STATS_PASSWORD));
}

const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const number = (n) => Number(n || 0).toLocaleString("en");

export async function stats(request, env, path) {
  if (!(await isOwner(request, env))) {
    // Only wrong guesses use up the allowance
    if (request.headers.has("authorization") && !(await allowed(request, env, "stats"))) return new Response("Too many tries. Wait a minute.", { status: 429, headers: PRIVATE });
    return new Response("Password needed.", { status: 401, headers: { ...PRIVATE, "www-authenticate": 'Basic realm="Video Grabber stats", charset="UTF-8"' } });
  }
  const emails = (await env.DB.prepare("SELECT email, what, added FROM emails ORDER BY added DESC").all()).results;
  if (path === "/stats/emails.csv") {
    const rows = ["email,downloaded,added", ...emails.map((e) => [e.email, e.what, e.added].join(","))];
    return new Response(`${rows.join("\r\n")}\r\n`, { headers: { ...PRIVATE, "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="emails.csv"' } });
  }
  const since = (days) => `SUM(CASE WHEN day > date('now', '-${days} days') THEN count ELSE 0 END)`;
  const counts = (await env.DB.prepare(`SELECT what, ${since(1)} AS today, ${since(7)} AS week, ${since(30)} AS month, SUM(count) AS total FROM downloads GROUP BY what ORDER BY total DESC`).all()).results;
  const sum = (key) => counts.reduce((n, c) => n + c[key], 0);
  const row = (name, c, tag = "td") => `<tr><${tag}>${escape(name)}</${tag}>${[c.today, c.week, c.month, c.total].map((n) => `<${tag}>${number(n)}</${tag}>`).join("")}</tr>`;
  const all = { today: sum("today"), week: sum("week"), month: sum("month"), total: sum("total") };
  const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Downloads: Video Grabber</title>
<link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="/styles.css?v=7">
<style>
  .stats { width: min(900px, 100% - 32px); margin: 0 auto; padding: 48px 0; }
  .stats table { width: 100%; margin-bottom: 56px; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  .stats :is(td, th) { padding: 12px 8px; border-bottom: 1px solid rgba(255, 255, 255, .12); text-align: right; overflow-wrap: anywhere; }
  .stats :is(td, th):first-child { text-align: left; }
  .stats thead { color: var(--muted); font-size: 14px; }
  .stats tfoot { color: var(--yellow); }
  .stats .people td { text-align: left; }
  .stats h2.gold { margin-bottom: 16px; }
</style>
<div class="stage"></div><div class="stats">
<h2 class="gold">Downloads</h2>
<table><thead><tr><th>File</th><th>Today</th><th>7 days</th><th>30 days</th><th>All time</th></tr></thead>
<tbody>${counts.map((c) => row(NAMES[c.what] || c.what, c)).join("") || '<tr><td colspan="5">None yet.</td></tr>'}</tbody>
<tfoot>${row("All", all, "th")}</tfoot></table>
<h2 class="gold">Emails (${number(emails.length)})</h2>
${emails.length ? '<p><a href="/stats/emails.csv">Save as a spreadsheet (.csv)</a></p>' : "<p>None yet.</p>"}
<table class="people"><tbody>${emails.slice(0, 500).map((e) => `<tr><td>${escape(e.email)}</td><td>${escape(NAMES[e.what] || "")}</td><td>${escape(e.added.slice(0, 10))}</td></tr>`).join("")}</tbody></table>
</div></html>`;
  return new Response(page, { headers: { ...PRIVATE, "content-type": "text/html; charset=utf-8" } });
}
