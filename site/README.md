# Video Grabber website

The landing page with the downloads, and the desktop app's update feed: a Cloudflare Worker
with static assets. Live at https://video-grabber.prodigycorp.workers.dev.

| Path | What |
|---|---|
| `/` | The page (`public/`) |
| `/api/latest` | The newest desktop release: version, notes, date, download links |
| `/download/<what>` | Redirect to the file on GitHub: `windows`, `windows-msi`, `linux`, `linux-deb`, `chrome`, `firefox`, or `auto` (by the visitor's system) |
| `/stats` | Download counts and the emails people left (password: the `STATS_PASSWORD` secret) |
| `/updates/latest.json` | The update feed the desktop app asks first (GitHub's copy is the fallback) |

Everything is read live from the `desktop-updates` release that the Desktop release workflow
refreshes, so a new `desktop-v*` tag shows up here without a deploy.

## Shipping an update

1. Bump `version` in `desktop/Cargo.toml`, commit, and push a tag `desktop-v<version>`.
2. The Desktop release workflow builds the installers and refreshes the feed.
3. Installed apps find it within 12 hours (60 s after a start), install it when no download is
   running, and restart.

**Holding a bad release back:** set `UPDATES_PAUSED` to `"1"` in `wrangler.jsonc` and deploy
(or change the variable in the Cloudflare dashboard). The feed then answers "no update" (204),
which stops the app's check before it reaches GitHub; the download buttons keep working. Set it
back to `"0"` to resume.

## Counts and emails

They are in the D1 database `video-grabber`. After adding a file to `migrations/`:
`npx wrangler d1 migrations apply video-grabber --remote`. To change the `/stats` password:
`npx wrangler secret put STATS_PASSWORD`.

## Working on it

```sh
npm install
npx wrangler dev      # http://localhost:8787
npx wrangler deploy   # or push to main: the Website workflow deploys site/ changes
```

The workflow needs the repository secrets `CLOUDFLARE_API_TOKEN` (a token from the "Edit
Cloudflare Workers" template) and `CLOUDFLARE_ACCOUNT_ID`.
