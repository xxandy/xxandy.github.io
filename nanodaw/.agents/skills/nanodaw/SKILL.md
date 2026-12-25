---
name: nanodaw
description: >-
  Architecture reference, audio-engine invariants, verification suite, Git .repo
  sync, and Cloudflare Workers deployment runbook for NANOdaw (nanodaw.com).
  Activate whenever implementing features, fixing bugs, writing WebAudio/UI
  tests, bumping versions, or deploying NANOdaw, and whenever updating NANOdaw's
  living documentation in docs/README.txt.
---

# NANOdaw Development, Verification & Deployment Skill

NANOdaw is a zero-build, offline-first PWA multitrack audio studio (`index.html`, `styles.css`, `sw.js`, `js/*`) paired with a Cloudflare Worker + D1 + R2 backend (`cloudflare/worker.js`).

## 1. Load the Living System Specification

1. Read [docs/README.txt](../../../docs/README.txt) for the complete functional map of NANOdaw (UI surfaces, 3D flip landing card & toolbar folder-tab flip, 20s chunked WebAudio streaming engine, AudioWorklet multi-channel capture, Beat-Sync & Listen-window speaker-bleed DSP, Matchbox SVG countdown, Practice mode & warm Score Card stream handoff, Wave Edit pin workflow, codecs/video import, `.nanodaw` ZIP format, PWA Service Worker, WASM profiler, and Cloud/Auth API routes).
2. For version-bumping, `.repo` Git mirroring, Cloudflare Workers Static Assets + Worker `PUT` deployment, and headless Chrome WebAudio testing, read [references/deploy-and-verify.md](./references/deploy-and-verify.md).

## 2. Core Guardrails (Read Before Editing)

- **`js/app.js` Integrity Check (OneDrive / Diff Preview Guard):** Before and after editing `js/app.js`, verify its line count (`>= 14000` lines) and run `node .agents/skills/nanodaw/scripts/verify_build.js`. If `js/app.js` is ever externally truncated, restore immediately from `.repo/nanodaw/js/app.js` before editing.
- **Audio-Engine Invariants (`js/audio-engine.js` & `js/app.js`):**
  - `scheduleTrackSources()` MUST pass `{ preserveAux: true }` to `stopAllSources(0, { preserveAux: true })` so `audio.play(downbeatTime)` never kills pre-take sync beats (`Beats 1..8`) or Free-Rec count-in beats (`Beats 1..4`).
  - `getOutputClockSnapshot()` MUST use `Math.max(renderAheadSec, baseLatSec + outputLatSec)` (never add `outputLatency` onto `renderAheadSec`) and countdown animations MUST read `audio.getAudibleContextTime()`.
  - Keep `warmScoreCardStream`, `hasWarmCaptureLease`, and `AudioContext` running while `#practiceScoreCard` is visible; release them when closing the Score Card or Record Setup modal.
- **6-Point Version Lockstep (`aN` build series):** Whenever bumping the build version (e.g. `a10` → `a11`), update all 6 places together:
  1. `js/app.js` (`window.__NANODAW_APP_VER = 'aN';`)
  2. `index.html` (`styles.css?v=aN`, `js/app.js?v=aN`, `#appVersionBadge`, and inline SW heal check)
  3. `sw.js` (`const APP_SHELL_VER = 'aN';`)
  4. `cloudflare/worker.js` (`const APP_VERSION = "aN";`)
- **Public Git vs. Private Backend & Merchant Secret Limits:** Mirror only public client files and `docs/README.txt` to `.repo/nanodaw/` — never `cloudflare/`, `pvtdocs/`, `.env*`, Cloudflare Account IDs, or `projects/`. All OAuth and merchant/billing secrets (`GOOGLE_CLIENT_*`, `META_APP_*`, `sk_live_*`, `rk_live_*`, `whsec_*`, merchant passwords) must live **only** in Cloudflare Worker encrypted `secret_text`/`secret_key` bindings, and all webhook/entitlement/ledger logic must stay server-side in `cloudflare/worker.js` (or a dedicated private repo per Section 5 of [docs/README.txt](../../../docs/README.txt)).

## 3. Standard Verification & Maintenance Workflow

1. **Run Static Build & Unit Verifier:**
   ```powershell
   node .agents/skills/nanodaw/scripts/verify_build.js
   ```
2. **Run Headless Chrome Runtime Checks (when touching audio, recording, or UI state):**
   Follow the CDP harness rules in [references/deploy-and-verify.md](./references/deploy-and-verify.md) (always include a hard `setTimeout(() => process.exit(2), 14000).unref()` watchdog, use `http://localhost:<port>/`, wait for `document.readyState === 'complete'`, and send a trusted mouse click first).
3. **Keep `docs/README.txt` & This Skill Current:**
   Whenever a task modifies NANOdaw features, UI controls, routes, or engine invariants, update [docs/README.txt](../../../docs/README.txt) (and this skill if workflows/checks changed) before committing.
4. **Deploy & Verify Live (when requested):**
   Follow [references/deploy-and-verify.md](./references/deploy-and-verify.md) using [scripts/cf_assets_deploy.js](./scripts/cf_assets_deploy.js) and [scripts/verify_live.js](./scripts/verify_live.js).
