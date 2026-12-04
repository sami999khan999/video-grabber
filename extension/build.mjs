// Builds the ready-to-load extension folders from src/:
//   release/chrome   (Chrome, Edge, Brave, Opera: background service worker)
//   release/firefox  (Firefox 128+: background scripts, add-on id)
// Run with `node build.mjs` (no dependencies). The release folders are committed so anyone can
// load the extension without building it.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(root, "src");
const release = path.join(root, "release");

const base = JSON.parse(fs.readFileSync(path.join(src, "manifest.base.json"), "utf8"));

// Pins the Chrome extension's ID (lkfbocjngekkiecahfipagdlajbggeab) for unpacked installs, so the
// desktop app's native messaging host can name it in allowed_origins
const CHROME_KEY = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAyhx+wZ/mMBMBw/wJdXUD059d5uML6lOyrdp7QCWB6Axt2z+ljZBwsXwyo/RIYnPxODO5FxRggmRGfBrdJkC/XaZ6mg8P83f1oe7bdThaAy6P/ggaGonWHdm9gBSInwo7PyGfAbc6cZVkRDseyJ3MAUdh5EKt0peH20VXuelKpCd93vbWOmwGtNZA7Kt8PkrZOGTlkknegO2vQ/Zxi+WMlh9ajjyCAJRVyAz01UmOy2dgiropFR0+zPqOIwAGm0oedIKqttyU/9BfcCKvvjy7mLf4eToemuAL/aW5C0J8L0fFREVQkBp5saKAuC9oxb/uL4hkLwZUm+ZdlkAzz6wL9QIDAQAB";

const targets = {
  chrome: {
    ...base,
    key: CHROME_KEY,
    background: { service_worker: "background.js" },
    // Players in about:blank and srcdoc frames too
    content_scripts: base.content_scripts.map((c) => ({ ...c, match_origin_as_fallback: true })),
  },
  firefox: {
    ...base,
    background: { scripts: ["shared.js", "background.js"] },
    browser_specific_settings: {
      gecko: { id: "video-grabber@sami999", strict_min_version: "128.0" },
    },
  },
};

for (const [name, manifest] of Object.entries(targets)) {
  const out = path.join(release, name);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  for (const entry of fs.readdirSync(src)) {
    if (entry === "manifest.base.json") continue;
    fs.cpSync(path.join(src, entry), path.join(out, entry), { recursive: true });
  }
  fs.writeFileSync(path.join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`built release/${name} (v${manifest.version})`);
}
