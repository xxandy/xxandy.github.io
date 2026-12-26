================================================================================
NANOdaw — AGENT-ORIENTED ARCHITECTURE & FUNCTIONAL SPECIFICATION
================================================================================
Last Updated: 2026-12-27 (Baseline Build: a16)
Production Origin: https://nanodaw.com/
Companion Agent Skill: .agents/skills/nanodaw/SKILL.md

PURPOSE OF THIS DOCUMENT
------------------------
This file is the canonical, living technical map of NANOdaw for AI coding agents
(Antigravity App, Antigravity CLI, Antigravity IDE, and other repo agents).
Keep this file accurate and concise whenever features, UI flows, data schemas,
API routes, or audio-engine invariants change.

================================================================================
1. SYSTEM OVERVIEW & ZERO-BUILD ARCHITECTURE
================================================================================
NANOdaw is a browser-based, offline-capable Progressive Web App (PWA) multitrack
digital audio workstation designed for zero-friction layering/overdubbing on
mobile (iOS/iPadOS Safari, Android Chrome) and desktop browsers, backed by an
optional Cloudflare Worker + D1 + R2 cloud account/storage/sharing layer.

Core Architectural Principles:
- ZERO BUILD STEP: Pure vanilla HTML5, CSS3, ES6+ JavaScript, Web Audio API,
  AudioWorklet, Canvas 2D, inline/dynamic SVG, and precompiled WebAssembly
  (`libflac`, `minimp3`, and a custom 259-byte WASM telemetry ring buffer).
  No bundler, transpiler, or `node_modules` is required to serve the app.
- OFFLINE-FIRST STUDIO: Recording, Beat-Sync alignment, Practice mode, Wave
  Edit mode, Click Track generation, multi-file audio/video import, and Local
  Save/Open (`.nanodaw` ZIP bundles) run 100% client-side and offline via
  `sw.js`. Only `/api/*` account/cloud/share endpoints require network access.
- BOUNDED MEMORY ON MOBILE:
  - Playback decodes and schedules tracks in fixed 20.0-second streaming chunks
    (`CHUNK_DURATION = 20.0`) with a 3-chunk lookahead window (~40-60s).
  - Recording uses pre-allocated `Float32Array(4096)` pools inside the
    AudioWorklet thread (`recorder-worklet.js`) for zero audio-thread GC pauses.
  - Lossless FLAC encoding runs in bounded 16,384-frame reusable scratch blocks.

================================================================================
2. WORKSPACE & REPOSITORY DIRECTORY MAP
================================================================================
Active Workspace Root (`nanodaw/`):
- `index.html`              Single-page application markup, modals, SVG defs,
                            landing greeting card, controls flip stage, and
                            inline SW version self-heal check.
- `styles.css`              Complete responsive desktop + mobile styling, 3D
                            card/toolbar flip transitions, folder-tab UI, dark
                            studio theme, and Wave Edit grid layout.
- `sw.js`                   Offline-first Service Worker (`APP_SHELL_VER`),
                            precaching 28 shell/WASM/worklet files, warming demo
                            stems with HTTP 206 Range support, bypassing `/api/*`.
- `manifest.webmanifest`    Installable PWA manifest (`/?new` shortcut, icons).
- `demo.json` & `stems/`    Built-in demo project descriptor & WAV stems.
- `icons/`                  PWA & Apple touch icons (`192`, `512`, `maskable`).
- `nanodaw_logo.svg`        Brand vector logo (source style for beamed note).
- `privacy.html`, `terms.html`, `data-deletion.html`
                            Static legal/OAuth compliance pages.
- `js/app.js`               Main application controller: UI orchestration,
                            flippable landing card & workflow popups, recording
                            state machine, Beat-Sync & Speaker-Bleed DSP,
                            Matchbox SVG countdown renderer, Practice game &
                            Score Card, Wave Edit operations & Undo stack,
                            file import/export (including video audio extraction),
                            tempo/tap-BPM dialog, and modal log downloader.
- `js/audio-engine.js`      `AudioEngine`: `AudioContext` lifecycle, iOS
                            `navigator.audioSession` routing & PlayAndRecord
                            makeup gain/limiter, 20s chunked multitrack playback,
                            output-latency/audible-clock tracking, FIFO bloat
                            self-healing, verified silence drain, aux oscillator
                            registry, and edit loop-preview playback.
- `js/recorder-worklet.js`  `NanodawRecorderProcessor` (`AudioWorkletProcessor`):
                            zero-allocation 4096-frame pooled capture, up to 16
                            discrete mono/stereo USB channels, realtime onset
                            detection, and audio-thread anomaly telemetry.
- `js/timeline-ui.js`       `TimelineUI`: windowed Hi-DPI canvas ruler & track
                            rendering, pinch-to-zoom, playhead follow/scrub,
                            draggable markers, selected-track mobile inspector
                            bar, Wave Edit pin/grid overlays, and sync lines.
- `js/state-manager.js`     `StateManager`: project model, track mute/solo/gain,
                            tempo/time-signature, markers, dirty-state tracking
                            (`UNSAVED_EDIT_EVENTS`), and URL hash sync.
- `js/waveform-cache.js`    `WaveformCache`: min/max peak extraction (80 pts/s)
                            and Hi-DPI canvas waveform painting with track offsets.
- `js/project-bundle.js`    `ProjectBundle`: zero-dependency `.nanodaw` PKZIP
                            STORE writer (table CRC-32) and STORE/DEFLATE reader.
- `js/flac-codec.js`        `FlacCodec`: lazy-loaded 16/24-bit FLAC WASM encoder
                            & decoder + WAV/FLAC header inspection (`libflac`).
- `js/mp3-decoder.js`       `Mp3BlockDecoder`: streaming 20s MP3 slice decoder
                            via `decoder.opt.wasm` (with embedded base64 WASM
                            fallback for offline/`file://` resilience).
- `js/lame.min.js`          Client-side MP3 encoder library.
- `js/profiler.js`          `zoomProfiler`: embedded WASM ring-buffer event
                            profiler + structured `diagLogs` JSON exporter.
- `js/cloud-client.js`      `NanodawCloudController`: auth UI (Email, Google,
                            Facebook), Cloud Open/Save/Version management,
                            unlisted share links, and Founder Admin Console UI.
- `docs/README.txt`         This agent-oriented specification (tracked in Git).
- `docs/e2e_physical_debugging_plan.md`
                            Hardware-in-the-loop E2E movie + Bluetooth stereo-split
                            debugging & Golden Run regression architecture plan.
- `AGENTS.md` & `.agents/skills/nanodaw/`
                            Agent rule & progressive-disclosure skill + scripts.

Local-Only / Git-Excluded Directories (NEVER copy to `.repo/`):
- `cloudflare/worker.js`    Cloudflare Worker backend (`/api/*` auth, D1, R2,
                            Cloudflare Email, unlisted shares, admin endpoints)
                            + `cloudflare/migrations/` D1 SQL schema migrations.
- `pvtdocs/`                Private business/pricing/scaling notes.
- `.repo/`                  Local clone of `xxandy/xxandy.github.io` (`main`),
                            where public client files mirror into `.repo/nanodaw/`.

================================================================================
3. COMPLETE FUNCTIONAL FEATURE MAP
================================================================================

3.1 Startup, Empty-Project State & Flippable Landing Greeting Card
------------------------------------------------------------------
- NANOdaw boots into a clean empty project (no auto-loaded demo at startup),
  keeping the browser URL bar cleanly at `https://nanodaw.com/` (no `:none:` or
  default `#z=60` query/hash pollution) so both `nanodaw.com` and `nanodaw.com/`
  resolve identically to the Landing Flippable Card.
  URL query `/?new` forces a blank project; `/?share=shr_...` loads a shared
  cloud project; `#...` restores URL-encoded project/view parameters.
- Empty-Project UI Guards (`0` tracks, outside active recording):
  - Transport **Play** (`#btnPlay`) and **Add Marker** (`#btnAddMarker`) are
    disabled and styled muted; `audio.play()` and `audio.seek()` clamp playhead
    position to `0`.
  - On mobile viewports, the bottom Selected-Track Inspector band is hidden
    when the project has `0` tracks to avoid empty-state clutter.
- Flippable Landing Greeting Card (rendered in the empty track canvas):
  - Top-center **Blue Beamed-Note Paperclip** (`#ndUnifiedNotePath`): left leg
    in front of card, right leg behind card; 3D-flips physically with the card
    (balls reverse direction cleanly on the back face) with a discreet `↑ flip`
    hint right below the top card edge.
  - Top-Right / Top-Left Account Badges:
    - Logged out: stylized diagonal top-right corner fold containing a login
      icon (signals incomplete/unsigned state).
    - Signed in (free): corner unfolds into a clean signed-in checkmark badge.
    - Signed in (premium): displays a single gold crown badge top-right.
  - Front Face Vertical Flow ("let you do it" priority):
    1. Primary action buttons at top: **Record** and **Open / Import**.
    2. **`workflow` icon group** (pill label centered at the 2nd fifth of the
       top border): 3 illustration-only buttons connected by discreet `→` arrows:
       - *Headphones*: opens full-screen graphic popup animating clean headphone
         monitoring to prevent speaker bleed into the mic.
       - *Sync & Rec* (green icon intersected by tiny red dot on left): opens
         animated popup showing 4 intro listen beats → arm rising into upright
         finger-snap animation for 4 sync beats → `REC` indicator lighting at
         top with flying music note ("Listen for intro beats, snap with sync
         beats, then sing on REC").
       - *Overdub* (stacked tracks icon): opens animated popup showing "you now"
         (left, routed to top red track) + "past take" ghost (right, routed to
         bottom blue track).
       - Clicking/tapping anywhere on or outside any workflow popup closes it
         immediately (no lateral card-to-card nav or "Done" button clutter).
    3. **`sign in` icon group** (shown only when logged out, horizontally
       aligned with the 3 workflow icons above, no inner dividers or boxes):
       **Google**, **Facebook**, and **Email (`@`)** buttons opening their
       respective auth flows.
    4. Full-width **Demo** button (with cloud icon) at the bottom to load the
       demo project on demand.
  - Back Face (secondary tips): Metronome/Tempo setup, deleting tracks, timeline
    markers, and the pin/marker-centric Wave Edit workflow.

3.2 Top Controls Bar, Project Title Row & Vertical Folder-Tab Flip
------------------------------------------------------------------
- Top Header Row (static, does not flip):
  - Brand logo, **Share** button, **Files And Settings** button (no separate
    File button — File actions live as tabs inside *Files And Settings*), and
    Account/Cloud status pill.
  - Build version badge (`#appVersionBadge`, e.g. `a16`) lives in the top-right
    header of the **Files And Settings** modal (removed from main toolbar).
  - **iOS / iPadOS 26–27+ Standalone PWA Top-Blur & Traffic-Light Protection (`a16`)**:
    - Explicit dark color scheme (`<meta name="color-scheme" content="dark">`,
      `html { color-scheme: dark; background-color: var(--bg-surface); }`) and
      `<meta name="apple-mobile-web-app-status-bar-style" content="default">`
      (replacing deprecated `black-translucent`, per WebKit Bug 317153).
    - Top-edge `WKScrollPocket` progressive-blur suppression sentinel
      (`#ndIosTopBlurFix`: `position: fixed; top: 0; height: 12px; -webkit-background-clip: text; background-color: var(--bg-surface)`)
      plus an opaque `position: fixed` top safe-area cap (`#ndAppHeaderSafeCap`)
      so WebKit's `LocalFrameView::fixedContainerEdges()` / `PageColorSampler`
      always engages a solid `#0e121a` top pocket without painting over UI.
    - Unified `--nd-effective-top-inset: max(env(safe-area-inset-top, 0px), var(--nd-ipad-window-chrome-top))`
      preserved across both desktop and `@media (max-width: 768px)` (never reset
      by shorthand `padding`), with zero-FOUC inline `<head>` detection setting
      `html.is-ipad-standalone-pwa { --nd-ipad-window-chrome-top: 36px; }` so
      iPadOS's top-left close/minimize/maximize traffic-light controls sit in a
      clean `#0e121a` titlebar strip above `.logo-icon-wrap`, the protruding
      pencil file-drawer tab, modals, Matchbox, and Recording HUD.
- Dedicated Thin Project Name Row (`.nd-project-name-row`):
  - Positioned directly below the folder-tab top line (`27px` desktop / `25px`
    mobile, `line-height: 1.45` so descenders like `"g"` never clip).
  - Left-anchored folder-tab flip switch + tightly-coupled cursor **Rename**
    accessory button immediately to the tab's right, followed by the project
    title (appending `(edit)` while in Wave Edit mode). Clicking Rename opens
    the project rename popup.
- 3D Vertical Flip Stage (`#ndControlsFlipStage`):
  - Flips vertically between Transport mode and Wave Edit mode via the straight-
    sided folder tab:
    - Transport face tab icon: Pencil (enter edit mode).
    - Wave Edit face tab icon: Faint-outlined diagonal pencil whose tip meets
      the top-right tip of a bold green checkmark (exit edit mode).
  - **Transport Face**:
    - Rewind-to-zero, Hero Play/Pause, Record, **Add Marker** (right of Record,
      left of Time box), Unified **Time + stacked Tempo / Time-Signature box**
      (clicking opens the Tempo & Time Signature / Tap-BPM dialog), and Zoom
      controls.
  - **Wave Edit Face**:
    - Row 1 (Display & Time): Unified `.time-display-box.wave-edit-time-box`
      (displays cyan `"no selection"` via `#editSelNoSelection` when 0 pins are
      selected, single pin time when 1 pin is selected, or `start → end (dur)`
      when 2 pins are selected) + right `.wave-edit-display-cluster` containing
      **Measure (`Bars`)** and **Beat** grid toggle buttons immediately to the
      left of the **Zoom Out / Zoom Fit / Zoom In** trio.
    - Row 2 (Edit Operations — 6 buttons):
      1. **Deselect** (`#btnEditDeselect` / `#btnMobileEditDeselect`, leftmost —
         clears both start and end selection pins)
      2. **Clear** (silences audio inside selected range on target tracks)
      3. **Delete** (ripple-deletes range and shifts downstream audio/markers)
      4. **Loop** (duplicates selected range N times, shifting downstream audio)
      5. **Move / Insert Gap** (shifts track offset or inserts silence at pin)
      6. **Undo** (restores pre-edit waveform/offset/marker snapshot)

3.3 Timeline UI, Markers & Mobile Track Inspector (`js/timeline-ui.js`)
-----------------------------------------------------------------------
- Windowed virtualized Canvas rendering (`getViewportWindow()`) supports zooming
  from `0.1 px/s` (multi-hour overview) up to `300 px/s` (sub-beat precision)
  with focal-point-preserving pinch-to-zoom and wheel zoom.
- Interactive Ruler & Playhead: click/drag scrubbing, auto-follow playhead
  during playback/recording, and color-coded draggable **Markers** (`addMarker`,
  rename/delete modal, double-tap/click seek).
- Track Headers (desktop) & Selected-Track Inspector Bar (mobile):
  - Track selector (`Prev` / `Next` or tap track lane), track name & non-zero
    start offset badge (`+1.25s`), **Mute**, **Solo**, **Delete Track** button,
    wide mobile horizontal **Volume slider** (with dB readout), and a narrow
    vertical mini **VU meter** (`AnalyserNode` peak bar).

3.4 Multitrack WebAudio Engine & Lifecycle Gates (`js/audio-engine.js`)
-----------------------------------------------------------------------
- **20-Second Streaming Chunks**:
  - Tracks are partitioned into 20s logical chunks. `scheduleTrackSources()`
    schedules `currentChunkIdx`, `+1`, and `+2` into `AudioBufferSourceNode`s
    locked onto a shared future `playbackStartTime` (`getPlaybackScheduleLeadSec`:
    45ms Android, 28ms iOS, 20ms Desktop) for sample-accurate multi-track sync.
  - Supports WAV/PCM `AudioBuffer` slices, on-demand `Mp3BlockDecoder` 20s chunk
    decoding, and decoded FLAC `AudioBuffer`s.
- **Dynamic Recording Horizon**:
  - During recording with existing tracks, playback/recording does NOT stop at
    the end of the longest existing track; `extendLiveRecordingHorizon()` grows
    project duration dynamically until the user presses Stop or reaches
    `maxSupportedDurationSec` (default 3600s local; 600s Free cloud plan check
    on Cloud Save).
- **iOS / Mobile Hardware Lifecycle & Audible Clock Architecture (`a9`/`a10`)**:
  - `navigator.audioSession.type`: switches cleanly between `'play-and-record'`
    (held whenever `isRecording || isRecordingMode || hasWarmCaptureLease`) and
    `'playback'` (deferred until post-record silence drain completes).
  - Non-USB iOS PlayAndRecord Makeup Routing (`applyRecordingMonitorRouting`):
    counteracts WebKit's `AVAudioSessionModeVideoChat` attenuation via a
    `recMonitorBoostGain` + `DynamicsCompressorNode` brickwall limiter (`-1.5 dB`
    threshold, `20:1` ratio), while keeping bit-exact unity routing in normal
    playback and on class-compliant USB audio interfaces.
  - `getOutputClockSnapshot()` & `getAudibleContextTime()`:
    - Computes WebAudio-to-speaker pipeline depth WITHOUT double-counting
      `outputLatency`: when `ctx.getOutputTimestamp()` is live, `renderAheadSec =
      ctx.currentTime - projectedCtxTime` already includes hardware + ring-buffer
      depth, so `totalLagSec = Math.max(renderAheadSec, baseLatency + outputLatency)`.
    - Applies dual-speed EMA smoothing (`alpha = 0.14` steady / `0.45` step) and
      monotonic clamping so visual countdown animations (`Matchbox`) stay locked
      to what the user actually hears out of speakers/headphones.
  - `prepareForTimedSession({ hasWarmStream, allowContextHeal })`:
    - Single pre-session gate for all Record and Practice sessions: cancels
      pending drains, awaits any `_inFlightSuspendPromise`, acquires capture
      session lease, restores unity `masterGain`, verifies `ctx.currentTime`
      advances across ~2 render quanta, and self-heals bloated idle contexts
      (`renderAheadSec > max(0.48, baseLat + outLat + 0.32)`) via
      `recycleAudioContextKeepTracks()` while preserving loaded track buffers.
  - Verified Audio-Clock Silence Drain (`_scheduleAudioClockVerifiedDrain`):
    - On stop/pause, applies a 15ms anti-click gain ramp, recalls future sources,
      pumps zero-filled buffers (`_startDrainSilencePump`), and waits until
      `ctx.currentTime` actually advances across the output latency cushion
      before calling `ctx.suspend()` (tracking `_inFlightSuspendPromise`).
  - Auxiliary Oscillator Registry (`activeAuxSources`):
    - Count-in and Beat-Sync metronome `OscillatorNode`s register via
      `registerAuxSource(osc, gain)`.
    - CRITICAL INVARIANT (`a10`): `scheduleTrackSources()` MUST call
      `this.stopAllSources(0, { preserveAux: true })` so `audio.play(downbeatTime)`
      replaces track `AudioBufferSourceNode`s WITHOUT killing pre-take sync or
      count-in oscillators (`Beats 1..8` / `Beats 1..4`). Explicit user stops/
      cancels (`audio.stop()`, `cancelRecording()`, `prepareForTimedSession()`)
      call `stopAllAuxSources()` to silence remaining scheduled beats immediately.

3.5 Recording Dialog, Beat-Sync, Bleed Defense & Matchbox Stage (`js/app.js`)
-----------------------------------------------------------------------------
- **Zero-Scroll Folder-Tab Record Modal (`#recordSetupModal`)**:
  - Top neutral folder tabs (`.nd-rec-folder-header` / `.nd-rec-folder-tab`,
    matching the main shuttle's folder-tab graphic language without red/blue
    button fills): **Record** tab vs **Click Track** generator tab.
  - Input device selector + discrete multi-channel selector (Mono Ch 1..16 or
    Stereo Pairs 1/2..15/16 for multi-channel USB interfaces; disables WebRTC
    `autoGainControl` automatically on multi-channel capture to prevent OS mono
    downmixing) + live input VU meter (`vuStream`, transferred directly into
    recording in 0ms when compatible).
  - Recording Mode Chooser:
    - **Beat Sync** (default):
      - Default source is **Click (Metronome Synth Beats)**, bidirectionally
        synced with the project's master tempo (changing BPM in Record modal
        updates project tempo and vice versa; includes Tap-BPM).
      - Optional **Guide Track** source: detects rhythmic peaks from a selected
        existing track (`resolveGuideSyncTimelinePeaks`).
      - Gear popover exposes advanced sync settings (First Sync Beat `F` default
        `5`, Sync Beats `N` default `4`, take-time metronome toggle & volume,
        auto-gain / internal boost, and the 3-state project **Countdown Landing**
        hand-tutorial setting: `First recording in every session` [default],
        `Always`, or `Never` — bidirectionally synced with *Files And Settings →
        Project → TIMING*).
    - **Free Rec**: 4-beat standard count-in prelude (`startStandardPrelude`)
      without tap-peak alignment.
  - Retake / New Track bar when tracks exist: allows armed replacement of an
    eligible track (auto-muting the old take during recording) or adding a new
    layered track.
  - Action Buttons: **Practice** (ear → clap → music-note sequence icon) and
    **Start Recording** (`● Start Recording` / `● Replace Track`).
- **Full-Screen "Practice Landing" (Countdown Landing) & Matchbox Stage (`#matchboxSyncOverlay`)**:
  - **Practice Landing Prelude (`runPracticeLandingPrelude` / `buildPracticeLandingSvg`)**:
    - Full-screen visual short tutorial associating finger snaps with match
      ignition: a ~3× tall upright 2-shaded snapping hand on the right animates
      twice (after a `750 ms` pre-snap pause) to ignite two slender, tall side-
      by-side matches on its left via bottom-left radiating sound waves, holds
      both burning matches for `750 ms`, cross-dissolves into the closed
      Matchbox, and pauses `500 ms` on the closed Matchbox before the flap
      lifts and the first match pops up (includes a discreet `Skip →` button).
    - Triggered according to the project-scoped `countdownLanding` setting
      (`state.project.countdownLanding`, persisted in `project.json` inside
      `.nanodaw` archives):
      - `'first_in_session'` (**default**): plays upon entering the **Practice**
        game from the Record dialog, and plays on the **first Beat-Sync real
        recording in the current browser session** if Practice has not yet run
        in this page session (displaying the discreet caption `"see this again
        in the practice option"`). Tracked purely in JS memory so refreshing the
        browser resets session state and shows it again on the first recording.
      - `'always'`: plays before every Beat-Sync recording and Practice run.
      - `'never'`: skips the Practice Landing prelude completely.
  - Driven at 60fps by `getSessionRawBeatFloat(session)` using
    `audio.getAudibleContextTime()`.
  - Visual Choreography (`buildLiveMatchboxSvg`):
    - Tall matchbox body with a front-covering top lid flap (`LISTEN` printed in
      matchbox-brand typography on the front). Holds closed and still for
      `500 ms` after appearing before the countdown motion starts.
    - Flap unfolds vertically upward around Beat `0.54` as **Match 1** (closeup
      wooden neck + red head) rises around Beat `0.80` on the left; **Matches 2,
      3, and 4** rise on Listen Beats 2, 3, and 4.
    - At **`15%` between Beat 4 and Beat 5** (`rawBeatFloat >= 4.15`), `LISTEN`
      switches to **`SNAP ALONG`** (with no vertical divider line to its left),
      accompanied on the left by an upright 2-shaded chromolithograph hand
      (proportional thumb & fingers, index finger & front palm mount in the
      same front z-plane as the thumb) that snaps in sync with Beats `5..8`
      (rotating thumb clockwise and whipping middle finger counter-clockwise
      onto the left thumb base while radiating golden sound waves from the
      bottom-left impact zone).
    - During Sync Beats `5..8`, each match from left to right either ignites
      into an animated multi-layered flame (tap peak detected) or carbonizes
      with rising smoke wisps (missed peak).
    - At **Beat 9** (downbeat / Practice completion):
      - **Real Recording (`!session.isPractice`)**: If all `4/4` peaks were
        detected, all 4 flames converge into a **Flaming Beamed Music Note**
        that pops and fades out before auto-dismissing; if `< 4/4` peaks were
        detected, all matches snuff to smoked-out state and emit a **Vanishing
        Smoke Cloud** before auto-dismissing.
      - **Practice Mode (`session.isPractice`)**:
        - Matchbox front brand replaces `SNAP ALONG` with **`GREAT!`** (no bleed
          or issue, all beats detected) or **`FAILED`** (any missed beat,
          speaker bleed, or guide issue).
        - If speaker bleed (or a guide issue) occurred, **all matches enter and
          remain in the black/smoking state** until the user tries again or
          exits Practice.
        - Otherwise (clean success or missed beats), **detected matches remain
          burning** and **missed matches remain black/smoking** continuously
          until the user tries again, starts recording, or exits Practice.
- **Listen-Window Speaker-Bleed Defense (`Beats 1..4`)**:
  - Two-tier detector checks whether the speaker's `Beats 1..4` clicks leaked
    into the microphone before the user starts tapping on Beat 5:
    1. Realtime AudioWorklet transient periodicity & causal acoustic-lag check
       (`checkLiveListenTransientForBleed`).
    2. Authoritative raw-PCM Listen-window scan right before Beat 5 and post-
       sync (`detectListenWindowBleedFromPcm`), requiring `>= 3` periodic high-
       crest click transients at tight causal lag consistency (`<= 38ms` spread)
       so single mic bumps or steady room hum/fan noise never false-trigger.
  - Behavior split:
    - **Practice Mode**: Never displays `"LOSS"`; states the issue with brief
      wording (`SPEAKER BLEED INTO MIC` — use headphones or lower volume),
      marks the matchbox `FAILED`, and keeps all matches smoking.
    - **Real Recording**: Speaker bleed NEVER blocks or aborts a take; instead,
      small red warning print `"caution: speaker bleeding into mic"` appears
      under `LISTEN` on the matchbox front.
- **Gamified Practice Mode & Warm Score Card Handoff**:
  - Discards captured audio at Beat `9.48` and displays `#practiceScoreCard`
    stacked cleanly above `#matchboxStageSvg` with brief status wording (zero
    `"LOSS"` terminology) and actions: **AGAIN**, **RECORD NOW** (on `GREAT!`),
    or **SETUP**.
  - `parkWarmScoreCardStream()` keeps the mic `MediaStream`, `'play-and-record'`
    session lease, and running `AudioContext` warm while the Score Card is open
    (up to a safety timeout, released immediately on Close/Dismiss) so
    `Practice Again`, `Record Now`, and `Setup` launch in ~0ms without cold
    `getUserMedia()` or CoreAudio route-switch stalls.
- **Post-Take Sync Alignment & Latency Calibration**:
  - Beat 5 (`firstBeat`) uses a wide latency anchor window (`anchorLateSec`
    absorbs up to 850ms+ Android/Bluetooth output lag); Beats 6–8 lock onto
    Beat 5's measured arrival latency with tight windows (`extractTapCandidates`
    + `detectSyncTapPeaks`).
  - Measured round-trip latency is saved per input device label in
    `localStorage`, pre-take sync clicks are trimmed cleanly at the calculated
    downbeat sample, and the resulting track is aligned to `recordingStartPlayhead`.

3.6 Wave Edit Mode & Non-Destructive / Destructive Operations
-------------------------------------------------------------
- Entered by flipping the top folder tab (`toggleWaveEditMode`).
- Ruler displays interactive candidate snap ticks (Measure bars, Beat subdivisions,
  Markers, and Track start/end edges). Tapping sets up to 2 selection pins
  (`timeline.getWaveEditRange()` -> `{ pinCount, start, end, duration }`).
- Each track row displays a target checkbox so edits apply to one or multiple
  selected tracks simultaneously.
- Audition Loop Preview (`audio.startEditPreviewLoop(start, end, trackIndices)`):
  loops the selected `[start, end]` range seamlessly with micro-fades.
- Undo Stack: captures track PCM/FLAC/buffer snapshots, track offsets, and
  marker positions prior to Clear, Delete, Loop, or Move/Insert-Gap edits.

3.7 Multi-File Audio/Video Import, Codecs & `.nanodaw` Format
-------------------------------------------------------------
- **Import Capabilities**:
  - Opening `.nanodaw` / `.zip` bundles replaces the current project (after an
    unsaved-changes confirmation if `state.hasUnsavedChanges` is true).
  - Selecting **one or multiple audio/video files** (via Open/Import or
    `Add tracks` at the bottom-right of the Open tab) creates **one track per
    imported file**.
  - **Video Audio Extraction**: Importing video files (`.mp4`, `.mov`, `.webm`,
    `.mkv`, `.m4v`, `video/*`) decodes the embedded audio stream via WebAudio
    `decodeAudioData`. When the source container is a video or lossy stream,
    NANOdaw does NOT store bulky compressed video container bytes — it treats
    the extracted audio as pure PCM samples (encoded losslessly to FLAC when
    bundled into `.nanodaw`).
- **`.nanodaw` Archive Format (`js/project-bundle.js`)**:
  - Standard PKZIP archive (`STORE` method 0 on write; `STORE` + `DEFLATE`
    method 8 supported on read):
    - `project.json`: project title, `tempo`, `timeSignature`,
      `countdownLanding` (`'first_in_session'` | `'always'` | `'never'`),
      `markers[]`, and `tracks[]` (`name`, `file`, `codec`, `offset`,
      `duration`, `volume`, `mute`, `solo`, optional `peaks`).
    - `tracks/<filename>.flac` / `.mp3` / `.wav`: individual track audio assets.

3.8 Files And Settings Modal, Cloud Storage, Auth & Unlisted Sharing
--------------------------------------------------------------------
- **Files And Settings Modal (`#masterControlsModal`)**:
  - Header displays `"Files And Settings"` and `#appVersionBadge` (`a10`).
  - 4 Tabs:
    1. **Project** (formerly Controls): Master Volume, Unmute All / Clear Solos,
       TIMING group (Project Tempo, Tap Tempo, Time Signature, and **Countdown
       Landing** 3-state selector), Diagnostics / Profiler trace download
       (timeline zoom slider intentionally removed from here in favor of main
       toolbar zoom controls).
    2. **Open**: Cloud projects list (with expandable `.v1/.v2` backup restore/
       delete controls), local `.nanodaw` / multi-audio / video file picker,
       and **Add tracks** button positioned at the bottom-right (built-in demo
       button removed from Open tab; Demo lives on the Landing Card).
    3. **Local Save**: Download `.nanodaw` bundle locally or export stereo
       mixdown (WAV / MP3).
    4. **Cloud Save**: Save current project to NANOdaw Cloud R2/D1 with atomic
       overwrite backup rotation.
- **Discreet Modal Diagnostic Log Button**:
  - Modal loading/saving progress overlays include a discreet Download-Logs
    button wired independently of blocked async promises so interactive JSON
    debug traces (`ioDiag` / `recDiag` + WASM profiler dump) can always be
    downloaded even if a cloud/file decode operation stalls.
- **Cloudflare Worker Backend (`cloudflare/worker.js` — `/api/*`)**:
  - Auth Routes:
    - `GET /api/health` -> `{ ok: true, service: "nanodaw", version: APP_VERSION }`
    - `GET /api/auth/session`, `POST /api/auth/register`, `POST /api/auth/login`,
      `POST /api/auth/logout`, `GET /api/auth/verify-email`,
      `POST /api/auth/resend-verification`, `POST /api/auth/password/forgot`,
      `POST /api/auth/password/reset`
    - Popup OAuth 2.0: `GET /api/auth/google/start` & `/callback`,
      `GET /api/auth/facebook/start` & `/callback`
  - Cloud Project & Storage Routes:
    - `GET /api/account/ledger`
    - `GET /api/cloud/projects`
    - `POST /api/cloud/save/init` -> single `PUT /api/cloud/save/:uplId`
      (`< 25 MiB`) or chunked 10 MiB `PUT /api/cloud/save/:uplId/part/:partNum`
      (`>= 25 MiB`) -> `POST /api/cloud/save/:uplId/commit` (rotates previous
      head to `.v1`, `.v2`, ... atomically in D1 + R2).
    - `GET /api/cloud/download/version/:verId`, `GET /api/cloud/download/by-name`
    - `DELETE /api/cloud/projects/:prjId`,
      `DELETE /api/cloud/projects/:prjId/backups`,
      `DELETE /api/cloud/versions/:verId`
    - Free-tier server & client guards: `150 MiB` total storage quota and
      `10:00` (`600s`) max single-track duration on Free accounts.
  - Two-Tier Privacy & Unlisted Capability Sharing:
    - Projects are strictly private by default.
    - `POST/DELETE /api/cloud/projects/:prjId/share` mints or revokes a 256-bit
      capability token (`?share=shr_...`), served read-only via
      `GET /api/share/:shareToken`.
  - Founder Admin Console (`/api/admin/overview`, `/api/admin/users`,
    `POST /api/admin/users/:usrId/grant-credit`), gated by verified email
    membership in `env.ADMIN_EMAILS`.

================================================================================
4. CRITICAL ENGINEERING INVARIANTS & REGRESSION TRAPS
================================================================================
1. NEVER KILL AUX OSCILLATORS DURING `scheduleTrackSources()`:
   `audio.play(downbeatTime)` calls `scheduleTrackSources()`, which calls
   `stopAllSources(0, { preserveAux: true })`. Removing `{ preserveAux: true }`
   will silently kill all 8 pre-take Beat-Sync oscillators (`Beats 1..8`) and
   all 4 Free-Rec count-in oscillators (`Beats 1..4`) during real recordings!
2. NEVER DOUBLE-COUNT `AudioContext.outputLatency`:
   In `getOutputClockSnapshot()`, `renderAheadSec = ctx.currentTime - projectedCtx`
   from `getOutputTimestamp()` ALREADY spans the hardware + ring-buffer pipeline.
   Use `Math.max(renderAheadSec, baseLat + outLat)` — never add `outLat` on top
   of `renderAheadSec`, or countdown visuals will lag behind heard beats.
3. KEEP MIC STREAM & `play-and-record` WARM ACROSS PRACTICE SCORE CARD:
   Do not suspend `AudioContext` or stop `warmScoreCardStream` when Practice
   finishes and `#practiceScoreCard` is visible; release them only when the
   user closes/dismisses the Score Card or Record Setup modal. On cold 2nd+
   modal opens, let `getUserMedia()` finish configuring CoreAudio before calling
   `ctx.resume()`.
4. VERSION BUMP SYNCHRONIZATION (`aN` SERIES):
   Every deployed build version bump (`a10` -> `a11`, etc.) MUST update ALL 6
   version locations in lockstep:
   - `js/app.js`: `window.__NANODAW_APP_VER = 'aN';`
   - `index.html`: `styles.css?v=aN`, `js/app.js?v=aN`, `#appVersionBadge` text
     (`>aN</span>`), and inline SW self-heal comparison (`=== 'aN'`).
   - `sw.js`: `const APP_SHELL_VER = 'aN';`
   - `cloudflare/worker.js`: `const APP_VERSION = "aN";`
5. WORKSPACE FILE INTEGRITY & `.repo` BOUNDARY:
   - Always check `(Get-Content "js\app.js").Count` (~14,200+ lines) and run
     `.agents/skills/nanodaw/scripts/verify_build.js` before syncing to `.repo`
     or deploying to Cloudflare (guards against external OneDrive/diff-preview
     truncation).
   - Sync client files + `docs/README.txt` to `.repo/nanodaw/`, commit & push
     `main`. NEVER copy `cloudflare/` or `pvtdocs/` into `.repo/`.
6. HEADLESS CHROME WEBAUDIO TESTS:
   - Always include a top-level `setTimeout(() => process.exit(2), 14000).unref()`
     watchdog, serve on `http://localhost:<port>/`, wait for
     `document.readyState === 'complete'`, and dispatch a trusted CDP mouse
     click before starting WebAudio/Record flows so tests never hang.
7. NO PREMATURE TOP-LEVEL `await` IN `DOMContentLoaded` (`js/app.js` TDZ GUARD):
   - All `const`/`let` DOM bindings, `state.subscribe` handlers, and UI event
     listeners inside `DOMContentLoaded` MUST initialize synchronously BEFORE
     the deferred async startup project load (`?share=shr_...`, `?project=...`,
     or `initEmptyNoneProject`) at the bottom of `DOMContentLoaded`. Placing an
     `await` mid-`DOMContentLoaded` causes Temporal Dead Zone (`ReferenceError`)
     crashes when hoisted helpers like `updatePlayButtonUI` run on load finish.

================================================================================
5. SECURITY BOUNDARIES, SECRET PROTECTION & MERCHANT / BILLING EXPANSION PLAN
================================================================================

5.1 Current Three-Layer Secret Isolation Model (OAuth & Auth)
-------------------------------------------------------------
Because public client files currently mirror to a public GitHub repository
(`.repo/nanodaw/` -> `xxandy/xxandy.github.io`), NANOdaw enforces three layers
of secret isolation:

1. ZERO SECRETS ON DISK OR IN GIT:
   - Literal values for `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
     `META_APP_ID`, and `META_APP_SECRET` are NEVER stored in source files,
     `.env` files, scripts, or docs.
   - They exist solely as encrypted Cloudflare Worker `secret_text` bindings
     (`env.*`) and are preserved across Worker updates via
     `keep_bindings: ["secret_text", "secret_key"]`.
2. 100% SERVER-SIDE OAUTH HANDSHAKE:
   - Public frontend code (`js/cloud-client.js`) never embeds OAuth credentials;
     it opens `/api/auth/google/start` or `/api/auth/facebook/start`.
   - The Cloudflare Worker executes the OAuth redirect and `client_secret`
     exchange server-side and issues an `HttpOnly` session cookie (`nanodaw_sid`).
3. STRICT PUBLIC-REPO EXCLUSION:
   - `cloudflare/` (`worker.js` and D1 SQL migrations), `pvtdocs/`, `.env*`,
     Cloudflare Account IDs, and local `projects/` MUST NEVER be copied or
     committed into `.repo/`.

5.2 Hard Limits for Merchant Accounts & Payment Expansion
---------------------------------------------------------
As NANOdaw expands to paid plans, storage credits, and merchant accounts
(e.g., Stripe, GMO, or similar payment processors), agents MUST strictly
enforce what may vs. must never enter public files or public Git history:

ALLOWED IN PUBLIC CLIENT CODE (`index.html`, `styles.css`, `js/*`):
- Only code and assets that every visitor's browser already downloads from
  `https://nanodaw.com/`:
  - Upgrade / Buy-Credits UI modals, plan/quota badges, and credit ledger views.
  - Authenticated `fetch` / navigation calls to server-side billing endpoints
    (e.g., `POST /api/billing/checkout`, `POST /api/billing/portal`).
  - A payment provider's *publishable* client key (`pk_live_...` / `pk_test_...`)
    ONLY if an embedded client widget requires it. Prefer server-created Hosted
    Checkout session URLs so zero merchant keys are needed in frontend JS.

STRICTLY FORBIDDEN IN PUBLIC CLIENT CODE OR PUBLIC GITHUB (`.repo/`):
- ALL merchant secret keys, restricted API keys, webhook signing secrets, and
  merchant shop/site credentials (e.g., `sk_live_...`, `sk_test_...`,
  `rk_live_...`, `whsec_...`, merchant passwords, private keys):
  - MUST be stored exclusively in Cloudflare Worker encrypted `secret_text` /
    `secret_key` bindings (`env.*`) — NEVER in `worker.js`, client JS, scripts,
    test fixtures, or documentation.
- ALL server-side payment & entitlement logic (`cloudflare/`):
  - Webhook signature verification, payment-to-credit ledger mutations, quota/
    tier upgrade logic, D1 billing schema migrations, anti-abuse/rate-limit
    thresholds, and Founder Admin Console routes.
- ALL private commercial, pricing, fee, and margin documents (`pvtdocs/`).

5.3 Repository Strategy Options Prior to Merchant Launch
--------------------------------------------------------
Because `https://nanodaw.com/` is served directly by Cloudflare Workers +
Workers Static Assets (and does NOT depend on GitHub Pages to run in
production), choose one of two sanctioned Git backup topologies before enabling
live merchant billing:

- OPTION A — Split Public Frontend + Private Backend Repo:
  Keep public client assets in `xxandy.github.io/nanodaw`, and track
  `cloudflare/` + `pvtdocs/` in a separate **strictly Private** GitHub
  repository so backend billing code and D1 migrations have versioned off-PC
  backup without public exposure (with all secret values still stored only in
  Cloudflare encrypted bindings).
- OPTION B — Unified Private Monorepo:
  Migrate the entire NANOdaw repository (client + `cloudflare/` + `pvtdocs/`)
  to a single **strictly Private** GitHub repository if public client mirroring
  on `xxandy.github.io` is no longer desired (continuing to keep all OAuth and
  merchant secrets exclusively in Cloudflare encrypted bindings).
================================================================================
