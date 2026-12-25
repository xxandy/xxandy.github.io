# NANOdaw Testing, Git Sync & Cloudflare Deployment Runbook

## 1. Static Build & DSP/SVG Unit Verification

Always run before committing or deploying:

```powershell
node .agents/skills/nanodaw/scripts/verify_build.js
```

`verify_build.js` checks:
- `js/app.js` non-truncation (`>= 14000` lines, zero diff-preview truncation markers).
- `vm.Script` JS syntax across all 12 client/SW scripts plus `cloudflare/worker.js` (when present locally).
- Zero duplicate static `id="..."` attributes in `index.html`, clean resolution of all `document.getElementById(...)` calls across `app.js`, `timeline-ui.js`, and `cloud-client.js`, clean SVG `url(#...)` / `href="#..."` resolution, and exact `#ndUnifiedNotePath` vector integrity.
- Version string lockstep across `js/app.js`, `index.html`, `sw.js`, and `cloudflare/worker.js`.
- DSP unit tests for `detectListenWindowBleedFromPcm` (clean headphone pass, 4-beat speaker bleed detection, single bump immunity, steady AC hum immunity) and `buildLiveMatchboxSvg` across all countdown states.

---

## 2. Headless Chrome WebAudio Testing Rules (Prevent Hangs)

When running automated headless Chrome tests via Chrome DevTools Protocol (CDP):
1. **Always add an unref'd process watchdog at line 1** (`setTimeout(() => process.exit(2), 14000).unref()`).
2. **Navigate to `http://localhost:<port>/`** (not `127.0.0.1`, so secure-context `getUserMedia` / `AudioWorklet` APIs behave identically to production) with Chrome flags:
   `--headless=new --autoplay-policy=no-user-gesture-required --use-fake-ui-for-media-stream --use-fake-device-for-media-stream --no-first-run`.
3. **Wait for `document.readyState === 'complete'`** (do not poll `window.__NANODAW_APP_VER` alone, because `__NANODAW_APP_VER` executes at top-of-file before `DOMContentLoaded` attaches click listeners).
4. **Dispatch one trusted CDP `Input.dispatchMouseEvent` (`mousePressed` + `mouseReleased`)** before clicking `#btnRecord` or `#btnPlay`.
5. When opening `#recordSetupModal`, wait until `!btnStartRecordingAction.disabled` (or `!btnStartPracticeAction.disabled` in Beat-Sync mode) before clicking Start/Practice.

---

## 3. Syncing & Pushing to GitHub (`.repo/nanodaw`)

`.repo` is a local clone of `origin/main` where NANOdaw's public client files live under `.repo/nanodaw/`:

1. Copy modified public files (`index.html`, `styles.css`, `sw.js`, `manifest.webmanifest`, `demo.json`, `nanodaw_logo.svg`, legal HTML pages, `js/*`, `icons/*`, `stems/*`, `docs/README.txt`, `AGENTS.md`, `.agents/skills/nanodaw/*`) into `.repo/nanodaw/`.
2. **Never** copy `cloudflare/`, `pvtdocs/`, or `projects/` into `.repo/`.
3. Commit and push from `.repo`:
   ```powershell
   git -C .repo status -s
   git -C .repo add nanodaw
   git -C .repo commit -m "aN: <concise summary>"
   git -C .repo push origin main
   ```

---

## 4. Deploying Static Assets + Worker to Cloudflare (`https://nanodaw.com/`)

Follow Cloudflare Workers best practices (`observability.enabled = true`, `observability.traces.enabled = true`, and preserve all bindings):

1. **Generate the 33-file public asset manifest** (stores state in OS temp dir):
   ```powershell
   node .agents/skills/nanodaw/scripts/cf_assets_deploy.js manifest
   ```
2. **Create an `assets-upload-session`** via the Cloudflare MCP `execute` tool:
   - `POST /accounts/${accountId}/workers/scripts/nanodaw/assets-upload-session` with `{ manifest }` from step 1.
   - Save `{ accountId, jwt, buckets }` to `$env:TEMP\nanodaw_cf_upload_session.json`.
3. **Upload changed asset buckets** (if `buckets.length > 0`; if `buckets.length === 0`, `jwt` is already the completion JWT):
   ```powershell
   node .agents/skills/nanodaw/scripts/cf_assets_deploy.js upload
   ```
   Reads `completionJwt` from `$env:TEMP\nanodaw_cf_completion_jwt.json`.
4. **Update Worker `nanodaw` & Preserve All 9 Bindings** via Cloudflare MCP `execute`:
   - `GET /accounts/${accountId}/workers/scripts/nanodaw/settings`
   - `GET /accounts/${accountId}/workers/scripts/nanodaw/content/v2` (update `APP_VERSION` or upload updated `cloudflare/worker.js`)
   - Build `metadata`:
     - `main_module: "worker.js"`
     - Preserve `compatibility_date`, `compatibility_flags`, non-secret `bindings` (`ADMIN_EMAILS`, `ASSETS`, `CLOUD_BUCKET`, `DB`, `EMAIL`), and **`keep_bindings: ["secret_text", "secret_key"]`** (preserves `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `META_APP_ID`, `META_APP_SECRET`).
     - Attach `assets: { jwt: completionJwt, config: { run_worker_first: ["/api/*"] } }`.
     - Ensure `observability` has both `enabled: true` and `traces: { enabled: true }` (and `logs: { enabled: true }`).
   - `PUT /accounts/${accountId}/workers/scripts/nanodaw` (`FormData` with `metadata` + `worker.js`).
5. **Purge Zone Cache & Verify Live Production:**
   - Query `GET /zones?name=nanodaw.com` for the zone ID, then `POST /zones/${zoneId}/purge_cache` with `{ purge_everything: true }`.
   - Wait ~1.5–2.5 seconds for edge propagation and run:
     ```powershell
     node .agents/skills/nanodaw/scripts/verify_live.js
     ```
