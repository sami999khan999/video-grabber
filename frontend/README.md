# Video Grabber web UI

The TV wall: a Next.js app exported as static files (`output: "export"`). The Docker image serves
them from Django, and the desktop app embeds them in its engine. Both answer the same API on the
same origin, under `/api`.

```sh
pnpm install
pnpm dev                                # http://localhost:3000, talks to http://127.0.0.1:8000/api
NEXT_PUBLIC_API_BASE=/api pnpm build    # static files in out/
pnpm lint
```

`pnpm dev` expects an API on port 8000: the Django server (`python manage.py runserver` in
`backend/`) or the desktop engine (`VG_PORT=8000 cargo run -p vg-server` in `desktop/`). Set
`NEXT_PUBLIC_API_BASE` to point elsewhere, such as `http://127.0.0.1:7845/api` for a running
desktop app.

The desktop-only parts (Settings, Show in folder, the first-run tools setup) appear when
`/api/status/` says `"app": "desktop"`.
