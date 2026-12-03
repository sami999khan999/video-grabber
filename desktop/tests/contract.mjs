#!/usr/bin/env node
// API contract test: runs one request script against the Django server and the desktop engine
// and compares status codes, JSON keys and value types (and the SSE frames). The desktop answers
// may carry extra keys; missing keys, other types and other status codes fail.
//
//   node desktop/tests/contract.mjs [django=http://127.0.0.1:8000] [desktop=http://127.0.0.1:7845]
//
// It changes state on both servers (cookies, speed limit, jobs): point it at throwaway instances.

const [DJANGO = "http://127.0.0.1:8000", DESKTOP = "http://127.0.0.1:7845"] = process.argv.slice(2);
const VIDEO = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
const COOKIES = "# Netscape HTTP Cookie File\n.example.com\tTRUE\t/\tFALSE\t0\tsid\tabc\n";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(base, method, path, { json, form, raw, headers } = {}) {
  const init = { method, headers: { ...headers }, redirect: "manual" };
  if (json !== undefined) {
    init.body = JSON.stringify(json);
    init.headers["Content-Type"] = "application/json";
  } else if (form) {
    init.body = form;
  } else if (raw) {
    init.body = raw.body;
    init.headers["Content-Type"] = raw.type;
  }
  const res = await fetch(base + "/api" + path, init);
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { _text: text.slice(0, 60) };
  }
  return { status: res.status, body, headers: res.headers };
}

/** Shape of a JSON value: types, keys, the first element of arrays */
function shape(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return v.length ? [shape(v[0])] : [];
  if (typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, shape(v[k])]));
  return typeof v;
}

const problems = [];
const notes = new Set();

/** Compare shapes; null on one side and a value on the other is fine (optional fields) */
function compare(where, a, b, path = "") {
  if (a === "null" || b === "null") return;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length && b.length) compare(where, a[0], b[0], path + "[]");
    return;
  }
  if (typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    for (const k of Object.keys(a)) {
      if (!(k in b)) problems.push(`${where}: desktop lacks ${path}.${k}`);
      else compare(where, a[k], b[k], `${path}.${k}`);
    }
    for (const k of Object.keys(b)) if (!(k in a)) notes.add(`${where.split(" #")[0]}: desktop adds ${path}.${k}`);
    return;
  }
  if (JSON.stringify(a) !== JSON.stringify(b)) problems.push(`${where}: ${path || "body"} is ${JSON.stringify(a)} in Django, ${JSON.stringify(b)} in desktop`);
}

// Context timestamps and view names differ by nature
const scrub = (body) => {
  if (body && typeof body === "object" && body.context) return { ...body, context: { ...body.context, timestamp: "", handler: null } };
  return body;
};

/** The script; `ctx` keeps ids between steps on one server */
const steps = [
  ["status", (b) => call(b, "GET", "/status/")],
  ["settings get", (b) => call(b, "GET", "/settings/")],
  ["settings set", (b) => call(b, "POST", "/settings/", { json: { speed_limit_kbps: 512 } })],
  ["settings bad", (b) => call(b, "POST", "/settings/", { json: { speed_limit_kbps: "abc" } })],
  ["settings reset", (b) => call(b, "POST", "/settings/", { json: { speed_limit_kbps: 0 } })],
  ["cookies empty", (b) => call(b, "POST", "/cookies/", { json: { content: "" } })],
  ["cookies junk", (b) => call(b, "POST", "/cookies/", { json: { content: "nothing here" } })],
  ["cookies json", (b) => call(b, "POST", "/cookies/", { json: { content: COOKIES, origin: "extension" } })],
  [
    "cookies file",
    (b) => {
      const form = new FormData();
      form.append("file", new Blob([COOKIES]), "cookies.txt");
      return call(b, "POST", "/cookies/", { form });
    },
  ],
  ["status with cookies", (b) => call(b, "GET", "/status/")],
  ["cookies delete", (b) => call(b, "DELETE", "/cookies/")],
  ["info no url", (b) => call(b, "POST", "/info/", { json: {} })],
  ["info bad url", (b) => call(b, "POST", "/info/", { json: { url: "not a link" } })],
  ["info bad cookies", (b) => call(b, "POST", "/info/", { json: { url: VIDEO, cookies: 5 } })],
  ["info video", (b) => call(b, "POST", "/info/", { json: { url: VIDEO } })],
  ["info GET", (b) => call(b, "GET", "/info/")],
  ["no slash", (b) => call(b, "GET", "/status")],
  ["text/plain", (b) => call(b, "POST", "/jobs/", { raw: { type: "text/plain", body: "x" } })],
  ["jobs list", (b) => call(b, "GET", "/jobs/")],
  ["jobs no items", (b) => call(b, "POST", "/jobs/", { json: {} })],
  ["jobs item without url", (b) => call(b, "POST", "/jobs/", { json: { items: [{ format_id: "best" }] } })],
  ["jobs bad cookies", (b) => call(b, "POST", "/jobs/", { json: { items: [{ url: VIDEO, cookies: "junk" }] } })],
  [
    "jobs create",
    async (b, ctx) => {
      const r = await call(b, "POST", "/jobs/", { json: { items: [{ url: VIDEO, format_id: "h1080", label: "1080p", title: "Zoo" }] } });
      ctx.id = r.body?.jobs?.[0]?.id;
      return r;
    },
  ],
  ["priority on", (b, ctx) => call(b, "POST", `/jobs/${ctx.id}/priority/`, { json: {} })],
  ["priority off", (b, ctx) => call(b, "POST", `/jobs/${ctx.id}/priority/`, { json: { on: false } })],
  ["pause", (b, ctx) => call(b, "POST", `/jobs/${ctx.id}/pause/`)],
  [
    "resume",
    async (b, ctx) => {
      for (let i = 0; i < 100; i++) {
        const r = await call(b, "GET", "/jobs/");
        if (r.body.jobs.find((j) => j.id === ctx.id)?.status === "paused") break;
        await sleep(100);
      }
      return call(b, "POST", `/jobs/${ctx.id}/resume/`);
    },
  ],
  ["retry running", (b, ctx) => call(b, "POST", `/jobs/${ctx.id}/retry/`)],
  ["cancel", (b, ctx) => call(b, "POST", `/jobs/${ctx.id}/cancel/`)],
  [
    "retry cancelled",
    async (b, ctx) => {
      for (let i = 0; i < 100; i++) {
        const r = await call(b, "GET", "/jobs/");
        if (r.body.jobs.find((j) => j.id === ctx.id)?.status === "cancelled") break;
        await sleep(100);
      }
      const r = await call(b, "POST", `/jobs/${ctx.id}/retry/`);
      ctx.retried = r.body?.id;
      return r;
    },
  ],
  ["cancel missing", (b) => call(b, "POST", "/jobs/nope/cancel/")],
  ["pause missing", (b) => call(b, "POST", "/jobs/nope/pause/")],
  ["delete missing", (b) => call(b, "DELETE", "/jobs/nope/")],
  ["file missing", (b) => call(b, "GET", "/jobs/nope/file/")],
  [
    "mp3 download",
    async (b, ctx) => {
      const r = await call(b, "POST", "/jobs/", { json: { items: [{ url: VIDEO, format_id: "audio-mp3", label: "MP3" }] } });
      ctx.mp3 = r.body.jobs[0].id;
      for (let i = 0; i < 600; i++) {
        const l = await call(b, "GET", "/jobs/");
        const j = l.body.jobs.find((j) => j.id === ctx.mp3);
        if (["done", "error", "cancelled"].includes(j.status)) return l;
        await sleep(250);
      }
      throw new Error("the MP3 never finished");
    },
  ],
  [
    "file",
    async (b, ctx) => {
      const res = await fetch(`${b}/api/jobs/${ctx.mp3}/file/`);
      const bytes = (await res.arrayBuffer()).byteLength;
      return { status: res.status, body: { disposition: res.headers.get("content-disposition"), type: res.headers.get("content-type"), nonEmpty: bytes > 1000 }, headers: res.headers };
    },
  ],
  [
    "stream",
    async (b) => {
      const ctrl = new AbortController();
      const res = await fetch(`${b}/api/jobs/stream/`, { signal: ctrl.signal });
      const reader = res.body.getReader();
      let text = "";
      while (!text.includes("\ndata: ") || !text.slice(text.indexOf("\ndata: ")).includes("\n\n")) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      ctrl.abort();
      const frames = text.split("\n\n").filter(Boolean);
      const data = JSON.parse(frames.find((f) => f.startsWith("data: ")).slice(6));
      return { status: res.status, body: { first: frames[0], data, type: res.headers.get("content-type"), cache: res.headers.get("cache-control") }, headers: res.headers };
    },
  ],
  ["delete", (b, ctx) => call(b, "DELETE", `/jobs/${ctx.mp3}/`)],
  [
    "clear",
    async (b) => {
      if (process.env.DEBUG) console.log("\n", b, (await call(b, "GET", "/jobs/")).body.jobs.map((j) => `${j.label} ${j.status} ${j.format_id}`));
      return call(b, "POST", "/jobs/clear/", { json: { all: true } });
    },
  ],
  [
    "cors preflight",
    async (b) => {
      const res = await fetch(`${b}/api/jobs/`, {
        method: "OPTIONS",
        headers: { Origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" },
      });
      return { status: res.status, body: { origin: res.headers.get("access-control-allow-origin"), credentials: res.headers.get("access-control-allow-credentials") }, headers: res.headers };
    },
  ],
  [
    "cors expose",
    async (b) => {
      const res = await fetch(`${b}/api/status/`, { headers: { Origin: "moz-extension://0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0" } });
      return { status: res.status, body: { expose: res.headers.get("access-control-expose-headers") }, headers: res.headers };
    },
  ],
];

// Values that must match exactly, not just their type
const EXACT = new Set(["info GET", "text/plain", "settings bad", "cookies empty", "cookies junk", "info no url", "info bad url", "info bad cookies", "jobs no items", "jobs item without url", "jobs bad cookies", "retry running", "cancel missing", "pause missing", "delete missing", "cors preflight", "cors expose", "clear"]);

const ctx = { django: {}, desktop: {} };
for (const [name, step] of steps) {
  const [a, b] = [await step(DJANGO, ctx.django), await step(DESKTOP, ctx.desktop)];
  // Django's exception handler sends its error bodies (405, 415, …) with status 200, the code
  // only inside the body; the desktop sends the real status with the same body
  const djangoStatus = a.status === 200 && a.body?.ok === false ? a.body.error?.status_code : a.status;
  if (djangoStatus !== b.status) problems.push(`${name}: status ${a.status} in Django, ${b.status} in desktop`);
  else if (djangoStatus !== a.status) notes.add(`${name}: Django says ${a.status} for its ${djangoStatus} error; desktop says ${b.status}`);
  if (name === "no slash") {
    const [la, lb] = [a.headers.get("location"), b.headers.get("location")];
    if (la !== lb) problems.push(`${name}: redirects to ${la} in Django, ${lb} in desktop`);
    continue;
  }
  if (name === "file missing") continue; // Django answers with an HTML page; only the status counts
  if (name === "file") {
    const da = a.body.disposition?.replace(/".*"|''.*/, "…"), db = b.body.disposition?.replace(/".*"|''.*/, "…");
    if (da !== db || a.body.type !== b.body.type || !b.body.nonEmpty) problems.push(`file: ${JSON.stringify(a.body)} vs ${JSON.stringify(b.body)}`);
    continue;
  }
  if (name === "stream") {
    if (a.body.first !== b.body.first || a.body.type !== b.body.type || a.body.cache !== b.body.cache) problems.push(`stream: ${a.body.first}/${a.body.type} vs ${b.body.first}/${b.body.type}`);
    compare("stream data", shape(a.body.data), shape(b.body.data));
    continue;
  }
  if (EXACT.has(name)) {
    const [ea, eb] = [JSON.stringify(scrub(a.body)), JSON.stringify(scrub(b.body))];
    if (ea !== eb) problems.push(`${name}: ${ea} in Django, ${eb} in desktop`);
  } else {
    compare(name, shape(a.body), shape(b.body));
  }
  process.stdout.write(".");
}

console.log(`\n${steps.length} steps.`);
for (const n of notes) console.log("  note:", n);
if (problems.length) {
  console.log(`\n${problems.length} differences:`);
  for (const p of problems) console.log("  ✗", p);
  process.exit(1);
}
console.log("Same contract.");
