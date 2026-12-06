// The browser extension comes from the app: the desktop app (or the Docker server's page) asks
// /api/extension/link for a signed link and opens it in the browser. The link's key, signed with
// the EXTENSION_KEY secret, is good for KEY_MINUTES; /extension turns it into a cookie, and
// /download/chrome and /download/firefox need that cookie.
//
// Anyone can ask for a link, the same way the app does; this only stops the casual skip (the
// zips themselves stay on GitHub Releases).

const KEY_MINUTES = 30;
const COOKIE = "vg_ext";
const FROM = ["desktop", "docker"];
const PRIVATE = { "cache-control": "no-store", "x-robots-tag": "noindex" };

const encoder = new TextEncoder();
const toBase64Url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromBase64Url = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

const hmacKey = (env) => crypto.subtle.importKey("raw", encoder.encode(env.EXTENSION_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

/** "<expires>.<from>.<signature>", expires in unix seconds */
async function makeKey(env, from) {
  const payload = `${Math.floor(Date.now() / 1000) + KEY_MINUTES * 60}.${from}`;
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(env), encoder.encode(payload));
  return `${payload}.${toBase64Url(signature)}`;
}

/** The key's expiry (unix seconds) when it is genuine and still good, else 0 */
async function checkKey(env, key) {
  if (!env.EXTENSION_KEY || typeof key !== "string" || key.length > 200) return 0;
  const [expires, from, signature, extra] = key.split(".");
  if (extra !== undefined || !/^\d{10}$/.test(expires) || !FROM.includes(from) || !signature) return 0;
  let given;
  try {
    given = fromBase64Url(signature);
  } catch {
    return 0;
  }
  // verify() compares in constant time
  const genuine = await crypto.subtle.verify("HMAC", await hmacKey(env), given, encoder.encode(`${expires}.${from}`));
  const left = Number(expires) - Math.floor(Date.now() / 1000);
  return genuine && left > 0 && left <= KEY_MINUTES * 60 ? Number(expires) : 0;
}

const cookieKey = (request) => (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`))?.[1];

/** Whether this browser came through the app's link (and it hasn't run out) */
export const extensionUnlocked = async (request, env) => (await checkKey(env, cookieKey(request))) > 0;

/** POST /api/extension/link {from: "desktop" | "docker", version}: what the app opens */
export async function extensionLink(request, env) {
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...PRIVATE, "content-type": "application/json; charset=utf-8" } });
  if (request.method !== "POST") return json({ error: "POST only." }, 405);
  if (!env.EXTENSION_KEY) return json({ error: "The extension can't be handed out right now." }, 503);
  const { success } = await env.LIMIT.limit({ key: `ext:${request.headers.get("cf-connecting-ip") || ""}` });
  if (!success) return json({ error: "Too many tries. Wait a minute." }, 429);
  let body = {};
  try {
    body = JSON.parse((await request.text()).slice(0, 1000) || "{}");
  } catch {
    // a link all the same
  }
  const from = FROM.includes(body?.from) ? body.from : "desktop";
  const key = await makeKey(env, from);
  return json({ url: `${new URL(request.url).origin}/extension?key=${encodeURIComponent(key)}`, minutes: KEY_MINUTES });
}

/** GET /extension?key=…: the key becomes a cookie, and the address loses it */
export async function openExtensionLink(request, env, url) {
  const key = url.searchParams.get("key");
  const expires = await checkKey(env, key);
  const headers = { ...PRIVATE, location: `${url.origin}/extension${expires ? "" : "?expired"}` };
  if (expires) {
    const seconds = expires - Math.floor(Date.now() / 1000);
    headers["set-cookie"] = `${COOKIE}=${key}; Max-Age=${seconds}; Path=/; Secure; HttpOnly; SameSite=Lax`;
  }
  return new Response(null, { status: 302, headers });
}

/** GET /api/extension/state: what the page shows */
export async function extensionState(request, env) {
  const expires = await checkKey(env, cookieKey(request));
  const minutes = expires ? Math.max(1, Math.round((expires - Date.now() / 1000) / 60)) : 0;
  return new Response(JSON.stringify({ unlocked: expires > 0, minutes }), { headers: { ...PRIVATE, "content-type": "application/json; charset=utf-8" } });
}
