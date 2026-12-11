# RiverCam.io

Node / Express app that serves rivercam.io: visual river gauges for paddlers, built from cellular trail cameras.
It logs in to each camera account on the vendor's API, saves each camera's latest three photos, and renders a page per river with
the latest capture next to reference photos of known levels.

## Requirements

- Node 24 (Node 18+ works; `npm run dev` needs 18+ for `node --watch`)

```bash
npm install
```

## Config files

Copy each example and fill it in. All three are git-ignored.

- `.env_example` → `.env`: `NODE_PORT`, `NODE_ENV` and `CAMERA_API_BASE_URL` (the camera vendor's API base URL; the app requests `/user/login`, `/camera/{id}` and `/photo/all` under it). A `NODE_ENV` set on the command line (as the npm scripts do) wins over `.env`.
- `gauges_example.json` → `gauges.json`: states and reaches shown on the site, with optional `levels` reference photos (files in `public/images/levels/`). Set `"private": true` to keep a reach off the Rivers page; its page still works by URL.
- `users_example.json` → `users.json`: camera API accounts and which camera feeds which reach (`state_key` / `reach_key` must match `gauges.json`). Add `"offline": "message"` to an account to skip fetching and show that message on its reaches; remove that line for accounts that are online. Remove the `//` comment too, since `users.json` must be plain JSON.

Both JSON files are reloaded at the start of every hourly run, so edits take effect within the hour without a restart.

## Commands

### `npm run dev` — local development
Replays saved camera API responses from `fixtures/camera-api/` and serves images already in `public/images/gauges/`. Makes **no** camera API requests.

Restarts when `app.js`, `templates/`, `gauges.json`, `public/css/` or `public/js/` change, and open pages reload automatically.

### `npm run record` — capture fresh data for local work
Runs one real fetch from the camera API and saves:
- each camera's raw response to `fixtures/camera-api/{camera_id}.json`
- a copy of each downloaded image to `fixtures/images/` (signed image links expire after 24 hours)

The server keeps running afterwards; stop it with Ctrl+C once the log shows `FETCH COMPLETE`. Run it again whenever you want newer data.

Record skips downloading photos it already has (see [Fewer requests](#fewer-requests)), and skipped photos aren't copied to `fixtures/images/`. For a complete set, delete `data/capture-state.json` before recording:

```bash
rm data/capture-state.json && npm run record
```

### `npm run simulate` — test the fetch pipeline offline
Runs the real fetch → stage → swap code against a fake camera API built from your fixtures. No network requests. Requests are 100ms apart, so a run takes seconds, and a new run starts every 2 minutes.

Needs `npm run record` to have been run at least once (for the saved images).

Options (environment variables):
- `SIMULATE_FAILING_CAMERAS=id1,id2`: those cameras' requests fail, to check that they keep their previous images and data.
- `SIMULATE_UNCHANGED=1`: captures look unchanged between runs, to check that image downloads are skipped. By default every run looks like a new capture, so every camera downloads and swaps.

```bash
SIMULATE_FAILING_CAMERAS=CAMERA_ID_1 npm run simulate
```

Simulate shares `public/images/gauges/` and `data/capture-state.json` with your other local runs.

### `NODE_ENV=production npm start` — production
Fetches every hour on the hour. On startup it loads `data/capture-state.json` and waits for the cron; it only fetches immediately when there's no saved state yet. Logs to `debug.log`.

## How fetching works

### Spacing
Every outbound request (logins, photo lists, image downloads) runs one at a time, with a 2–3.5 second wait before each (`REQUEST_DELAY_MS` + random `REQUEST_JITTER_MS` in `app.js`). A full run of 10 accounts and 19 cameras takes about 4 minutes; a typical hourly run is about a minute.

### Fewer requests
- **Login tokens are reused.** Each account logs in once and keeps its token across runs. If the API rejects it (401/403), that account logs in again once and the camera is retried.
- **Unchanged photos aren't re-downloaded.** Every run asks for each camera's photo list. Images download only when the newest capture changed, or when the reach has no images yet.

### Staging and swap
Nothing live changes while a run is in progress.
1. New images download into `staging/gauges/`.
2. When the run finishes, each updated reach's staged folder replaces its live folder in `public/images/gauges/`, and its capture info (update cycle, last capture, capture times) is applied at the same moment.
3. A camera that fails, or only downloads some of its images, keeps its previous images and info, and is retried next run.

### Saved state
After each run, capture info and the downloaded capture dates are written to `data/capture-state.json`, and loaded again on startup. A restart shows the last good data immediately and doesn't re-download unchanged photos.

On a brand-new server (no `data/capture-state.json` yet), pages show N/A until the first run finishes.

Image URLs carry a version that only changes when that reach's images are swapped, so browsers cache photos until a new one arrives.

### Capture times
The camera API returns two dates per photo:
- `date`: when the upload reached the API. Can be hours late if the camera missed a connection.
- `originDate`: the camera's own clock, matching the stamp printed on the photo. It's local wall-clock time labelled as UTC.

The site uses `originDate` for the update cycle, the Previous / Oldest button labels and "Last capture", and displays it as-is so it matches the photo stamp. That assumes each camera's clock is set to its local time.

The update cycle is the gap between the newest two photos; with fewer than two it shows N/A. The API occasionally returns the same photo twice; duplicates are dropped.

## Folders

- `templates/`: Twig templates (`layout.twig` wraps every page).
- `public/css/styles.css`, `public/js/`: site styles and scripts, edited directly. There is no build step.
- `public/images/levels/`: reference level photos named in `gauges.json`.
- `public/images/gauges/`: live camera images (git-ignored, written by the app).
- `staging/`: in-progress downloads during a run (git-ignored, cleared at the start of each run).
- `data/capture-state.json`: saved capture info (git-ignored).
- `fixtures/`: recorded camera API responses and images for local work (git-ignored; holds camera IDs and signed URLs).

## Notes

- Twing 5 calls `util.isNullOrUndefined` / `util.isNumber`, which Node 23+ removed; `app.js` restores them before loading Twing. Upgrading to Twing 7 would remove the need, but its API is different.
- Twing caches compiled templates in memory, so template edits need a restart (`npm run dev` does this automatically).
