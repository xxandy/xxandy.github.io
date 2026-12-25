# NANOdaw Full Physical-Path E2E Debugging & "Golden Run" Regression Plan

**Status:** Approved Architecture & Hardware Plan (Pre-Implementation)  
**Date:** 2026-12-25 (Baseline Build: `a11`)  
**Companion System Spec:** [README.txt](./README.txt)

---

## 1. Goals & Motivation

Real-time browser DAW bugs on mobile hardware (iOS/iPadOS Safari, Android Chrome, and Bluetooth A2DP/HFP routes) regularly cross four asynchronous clock boundaries that pure software unit tests and OS screen recorders cannot observe:
1. **Physical Human Input:** Stylus touching glass, finger snaps/claps in air, and voice into the microphone.
2. **Browser Main-Thread & DOM Event Delivery:** OS touch digitizer → `pointerdown` / `click` handlers → `requestAnimationFrame` SVG/Canvas updates.
3. **WebAudio & AudioWorklet Engine:** `AudioContext.currentTime`, `getOutputTimestamp()`, `NanodawRecorderProcessor` chunk capture, and `AVAudioSession` (`play-and-record` vs. `playback`) transitions.
4. **Hardware Bluetooth & Display Output:** Actual acoustic/electrical audio arriving after Bluetooth packet buffering, and actual pixels illuminating on the screen.

This plan defines a **zero-custom-PCB, smartphone-filmed Hardware-in-the-Loop (HIL) debugging and regression pipeline** (`Option B` + `Hardware Alternative A`) to:
- Capture **ground-truth debug traces** for real-time audio/visual sync bugs (such as 2nd/3rd-session buffer/FIFO lag or missing count-in oscillators).
- Build a repeatable **E2E physical regression pipeline** fusing real-world signals (stylus taps, air claps, Bluetooth audio output, and filmed screen frames) with NANOdaw's internal `nanodaw_telemetry_profile_v2` JSON trace.
- Archive compact **Golden Run templates (`< 50 KB` JSON)** from known-good releases to compare automatically against candidate runs after risky audio-engine changes.

---

## 2. Survey of Existing Off-the-Shelf Tools (and Why NANOdaw Uses Option B)

| Tool / Approach | How It Works | Strengths | Why It Doesn't Solve NANOdaw E2E Alone |
| :--- | :--- | :--- | :--- |
| **Google WALT** ([github.com/google/walt](https://github.com/google/walt)) | Open-source Teensy microcontroller + accelerometer tap probe + photodiode + TRRS audio loopback; syncs hardware clock to Android/ChromeOS clock (`< 1 ms`). | Proves the Option B principle: clock-locking external sensors to internal OS timestamps isolates touch, audio, and draw stages. | Requires custom DIY PCB/probes; Android/ChromeOS native test app only (no iOS Safari / WebAudio PWA support; only tests synthetic blank screens, not multi-step UI workflows). |
| **OSLTT / Antmicro HIL Probes / NVIDIA LDAT** ([github.com/OSRTT/OSLTT](https://github.com/OSRTT/OSLTT)) | RP2040/MCU with photodiode + mic/switch trigger for click-to-photon and click-to-audio latency. | Ready-made open hardware for single-trigger display/audio lag. | Single-point trigger only — no semantic knowledge of *which* NANOdaw button was tapped, and no multi-take workflow diffing. |
| **Enterprise Robotic QA Rigs** (OptoFidelity Touch&Test, Head Acoustics) | High-speed camera + calibrated mic + robotic capacitive stylus + golden-run diff suites. | Full multi-step physical UI + audio regression testing on real iOS/Android phones. | $50k+ lab equipment; overkill when a human stylus session + synced telemetry achieves sub-millisecond timing. |
| **Slo-Mo Camera + Acoustic Tap Benchmarks** (*IsItSnappy* on iOS, Dan Luu touch-lag studies) | Second phone films at `120/240 fps` while mic records the physical stylus/finger impact click. | Zero extra hardware; works on any iOS/Android device. | Relies on tedious manual frame-counting in a video editor because the movie is not clock-locked to internal app events. |

### The NANOdaw Sweet Spot (`Option B` + `Alternative A`)
By combining **(1) a dual-chirp + screen-flash sync slate** inside NANOdaw's existing `zoomProfiler` ([js/profiler.js](../js/profiler.js)) with **(2) a discrete 2-channel stereo movie** recorded on a second smartphone (`Left = electrical Bluetooth output`, `Right = room air stylus clicks + claps`), we get WALT-grade `< 1 ms` clock synchronization and semantic UI workflow diffing using off-the-shelf consumer audio gear.

---

## 3. Physical Hardware Setup (`Alternative A`: Electrical Bluetooth Tap + Stereo Split Movie)

### 3.1 Signal & Wiring Topology

The **Device Under Test (DUT)** running NANOdaw must **not** have any USB audio interface plugged into it (which would override iOS/Android Bluetooth routing). Instead, the 2-channel USB audio interface connects to the **Filming Smartphone**, recording a discrete stereo `.mov`/`.mp4` track where **Left (`Ch 1`)** and **Right (`Ch 2`)** share the exact same `48 kHz` ADC clock (`0.00 ms` inter-channel skew):

```text
+-----------------------------------+
| DEVICE UNDER TEST (iPhone / iPad  |
| or Android running NANOdaw)       |
|  - Input: Built-in Mic (or BT HFP)|
|  - Output: Bluetooth (A2DP / HFP) |
+-----------------+-----------------+
                  |  Wireless Bluetooth
                  v
+-----------------------------------+
| Bluetooth Receiver / Portable DAC |
| (with 3.5mm Analog Stereo Out)    |
+-----------------+-----------------+
                  |
        [3.5mm TRS Stereo Y-Splitter]
           /                     \
          v                       v
+-------------------+   [3.5mm TRS -> Dual 1/4" TS Breakout Cable]
| Wired Headphones  |   (Plug ONLY Left/White TS into Ch 1 Line-In;
| (Worn by Tester   |    leave Right/Red TS unplugged — see Note!)
|  — zero bleed!)   |             |
+-------------------+             |   +-------------------------------+
                                  |   | Desk "Air" Microphone         |
                                  |   | (10–15 cm from DUT glass:     |
                                  |   |  stylus clicks + claps/voice) |
                                  |   +---------------+---------------+
                                  v                   v
                        +---------------------------------------+
                        |   2-Channel USB Audio Interface       |
                        |  Ch 1 (Left)  = Pure NANOdaw BT Audio |
                        |  Ch 2 (Right) = Pure Air / Stylus     |
                        +-------------------+-------------------+
                                            |  USB-C
                                            v
                        +---------------------------------------+
                        | Filming Smartphone (60 / 120 fps)     |
                        | Running Blackmagic Camera (Free):     |
                        |  - Video: Framed on DUT screen        |
                        |  - Audio: Stereo 48 kHz PCM (Ch1/Ch2) |
                        +---------------------------------------+
```

### 3.2 Why This Topology Eliminates Common Failure Modes
- **True Bluetooth Stack Exercised:** The DUT talks over real wireless Bluetooth (`AVAudioSessionCategoryPlayAndRecord` / A2DP / HFP) with real packet buffering and route switches.
- **Infinite L/R Signal Separation:** Loud `100 dB` finger snaps or stylus clicks in the room (`Ch 2`) never leak into the electrical NANOdaw output feed (`Ch 1`), and backing tracks/metronome beats (`Ch 1`) never mask quiet stylus taps (`Ch 2`).
- **Zero Wear-Sensor or Earcup-Seal Issues:** Unlike placing a mic inside AirPods/ANC earcups, there are no optical wear-detection auto-pauses and zero open-cup metronome leakage into the DUT's microphone.
- **Superior to OS Screen Recording:** Built-in screen recorders (`ReplayKit`) tap digital audio *before* the Bluetooth stack, missing Bluetooth latency and CoreAudio route-switch stalls entirely.

### 3.3 Critical Wiring & Camera App Checklist

1. **CRITICAL — Avoid Balanced TRS Phase Cancellation on `Ch 1`:**
   - NANOdaw's sync chirps and metronome clicks are **center-panned (`L === R`)**.
   - **NEVER** use a stereo `3.5mm TRS` → single `1/4" TRS` cable into a balanced mono `1/4"` Line-In jack on a USB audio interface! A balanced mono input computes `Tip (Left) − Ring (Right)`, which cancels center-panned mono beeps to silence!
   - **DO** use a **`3.5mm TRS Stereo` → `Dual 1/4" TS Mono` breakout cable** (plugging **only** the Left/White unbalanced `1/4" TS` plug into `Input 1` set to `Line`, leaving the Right/Red plug hanging free). If `Input 1` is an XLR-only mic preamp without a `Line` pad, insert an inline `-25 dB` to `-35 dB` attenuator pad.
2. **Use *Blackmagic Camera* (Free on iOS & Android) on the Filming Phone:**
   - Stock phone camera apps sometimes auto-sum external 2-channel USB interfaces to mono or revert to the built-in phone mic.
   - In **Blackmagic Camera → Settings → Audio**: set Audio Source to your USB Audio Interface, Format to `Linear PCM (48 kHz)`, verify independent **Ch 1 (L)** and **Ch 2 (R)** VU meters move separately, and lock Video to `60 fps` (or `120 fps` for `8.3 ms` visual frame resolution).
3. **Desk "Air" Mic Placement (`Ch 2`):**
   - Place the air mic on the desk **`10–15 cm` from the edge of the DUT screen**, angled across the glass. Proximity to the glass boosts the high-frequency (`2.5–12 kHz`) stylus-tip click by `+15–20 dB` without clipping on finger snaps.
   - Prefer a hard-tip active/capacitive stylus (e.g., Apple Pencil or POM/plastic disc stylus) over a soft spongy rubber tip so every tap produces a crisp `< 2 ms` acoustic transient.

### 3.4 Recommended Bluetooth Receivers with `3.5mm` Analog Stereo Out (Where to Buy)

Any Bluetooth receiver with a standard **`3.5mm` unbalanced analog stereo output** works. Below are four proven options across budget and diagnostic tiers:

1. **FiiO BTR11** *(Best Ultra-Budget / Compact Pick — ~$19 USD / ~¥3,300 JPY)*
   - Bluetooth 5.3 (SBC, AAC, LDAC), dedicated `3.5mm` stereo headphone output, ~13g clip-on body, 15-hour battery, USB-C charging.
   - Official Specs: https://www.fiio.com/btr11_parameters
   - Amazon US: https://www.amazon.com/s?k=FiiO+BTR11
   - Amazon Japan: https://www.amazon.co.jp/s?k=FiiO+BTR11
   - e☆earphone (JP): https://www.e-earphone.jp/products/search?keyword=FiiO+BTR11

2. **Qudelix-5K** *(Best Engineering / Diagnostic Reference Pick — ~$109 USD / ~¥17,000–19,000 JPY)*
   - Qualcomm QCC5124 Bluetooth DAC/Amp with `3.5mm` unbalanced stereo out (`+` built-in HFP mic) **AND** a companion iOS/Android/Chrome diagnostic app that displays the **exact live negotiated Bluetooth codec (AAC / SBC / aptX / LDAC vs. HFP voice mode), live sample rate (`48 kHz` vs. `16 kHz` HFP drop), bitrate, and exact internal buffer latency in milliseconds**.
   - Official Store & Specs: https://www.qudelix.com/products/qudelix-5k
   - Amazon US: https://www.amazon.com/s?k=Qudelix-5K
   - Amazon Japan: https://www.amazon.co.jp/s?k=Qudelix-5K

3. **FiiO BTR13** *(Mid-Range Pick with Built-in OLED Status Screen — ~$65–70 USD / ~¥11,500 JPY)*
   - Qualcomm QCC5125 + dual CS43131 DACs, `3.5mm` unbalanced stereo out (plus `4.4mm`), built-in `0.96"` color screen showing active Bluetooth codec and sample rate directly on the device, physical `BT / PC / Phone` mode switch.
   - Official Page / e☆earphone (JP): https://www.e-earphone.jp/products/521137
   - Amazon US: https://www.amazon.com/s?k=FiiO+BTR13
   - Amazon Japan: https://www.amazon.co.jp/s?k=FiiO+BTR13

4. **UGREEN Bluetooth 5.3 / 5.4 `3.5mm` Aux Audio Receiver** *(Simple Car/Aux Dongle Pick — ~$14–18 USD / ~¥2,000 JPY)*
   - Straightforward Bluetooth-to-`3.5mm` female stereo receiver (ensure you pick the **Receiver (RX)** model with a female `3.5mm` jack or use a female-to-female coupler for the Y-splitter).
   - Amazon US: https://www.amazon.com/s?k=UGREEN+Bluetooth+5.3+Aux+Receiver+3.5mm
   - Amazon Japan: https://www.amazon.co.jp/s?k=UGREEN+Bluetooth+5.3+%E3%83%AC%E3%82%B7%E3%83%BC%E3%83%90%E3%83%BC+3.5mm

**Companion Cables Checklist (~$10–15 total):**
- **3.5mm TRS Male → Dual 3.5mm TRS Female Stereo Y-Splitter:**
  - Amazon US: https://www.amazon.com/s?k=3.5mm+TRS+stereo+headphone+Y+splitter
  - Amazon JP: https://www.amazon.co.jp/s?k=3.5mm+%E3%82%B9%E3%83%86%E3%83%AC%E3%82%AA+%E5%88%86%E5%B2%90%E3%82%B1%E3%83%BC%E3%83%96%E3%83%AB+3%E6%A5%B5
- **3.5mm TRS Stereo Male → Dual 1/4" (6.35mm) TS Mono Breakout Cable** *(Hosa CMP-153 or UGREEN 3.5mm to Dual 6.35mm TS)*:
  - Amazon US: https://www.amazon.com/s?k=3.5mm+TRS+to+dual+1%2F4+TS+breakout+cable
  - Amazon JP: https://www.amazon.co.jp/s?k=3.5mm+6.35mm+%E3%83%87%E3%83%A5%E3%82%A2%E3%83%AB+TS+%E5%A4%89%E6%8F%9B%E3%82%B1%E3%83%BC%E3%83%96%E3%83%AB

---

## 4. In-App Four-Clock Sync & Telemetry Design (`Option B`)

### 4.1 Start & End Sync Slates (Locking JS, WebAudio, Movie Audio & Movie Video)
When **E2E Sync Capture** is armed (via **Files And Settings → Project → Diagnostics** or `?e2e=1`):
1. **Start Slate** (when capture begins) and **End Slate** (when tapping the tiny corner `[● E2E · Finish & Save]` pill):
   - **Acoustic Dual-Chirp (`Ch 1`):** Emits two `25 ms` linear FM sweeps (`1.8 kHz → 4.2 kHz`, Hann-windowed) spaced exactly `180 ms` apart on `AudioContext`, logging exact `ctxStartTime`, `audibleCtxTime`, and `performance.now()`.
     - *Why Start + End dual chirps:* FFT matched-filtering on `Ch 1` locks the movie's `48 kHz` sample clock to NANOdaw's clock within **`±0.05 ms` (~2 samples)** and linearly cancels any crystal clock drift (`10–50 ppm`) across multi-minute sessions.
   - **Visual Sync Flash (Video):** Flips a compact high-contrast corner slate patch (`#00f0ff` cyan ↔ `#ff00aa` magenta) on the exact `requestAnimationFrame` of Chirp 1 and Chirp 2.
     - *Why visual flash + chirp together:* Directly measures and removes the filming phone's internal **Audio-to-Video PTS mux offset (`~15–45 ms`)** for that exact `.mov`/`.mp4` file!

### 4.2 Zero-Overhead Interaction & Milestone Extensions in `js/profiler.js`
While E2E mode is active, `nanodaw_telemetry_profile_v2` appends three compact arrays:
- `e2eSlates[]`: `{ kind: "start" | "end", chirp1CtxTime, chirp2CtxTime, flashRafPerfMs }`
- `e2eInteractions[]`: Passive global capture listener for `pointerdown`, `pointerup`, `click`, and `change`:
  - `{ seq, type, targetId, semanticAction, xNorm, yNorm, eventTimeStampMs, perfMs, audioCtxTime, audibleCtxTime }`
- `e2eMilestones[]`: Ground-truth internal engine outputs:
  - Scheduled metronome/count-in `OscillatorNode` starts (`beatIndex`, `freqHz`, `scheduledCtxTime`, `isPreTake`)
  - `audio.play` `playbackStartTime` & `playheadOffset`
  - Matchbox visual state transitions (`LISTEN`, `TAP ALONG`, `Beat-9 climax`, `GREAT!`, `FAILED`) with `rafPerfMs` and `rawBeatFloat`.

---

## 5. Local Movie + Profile Fusion Analyzer (`tools/e2e_movie_analyzer.py`)

Runs locally on Windows using Python (`ffmpeg` + `numpy` + `scipy` + `opencv-python`):

```powershell
python tools/e2e_movie_analyzer.py analyze --video run.mov --profile nanodaw_profile.json --out run_e2e.json
```

### 5.1 Four-Stage Analysis Pipeline
1. **Clock Calibration (`Ch 1` + Video Slate Patch):**
   - Extracts `48 kHz` 2-channel float32 WAV via `ffmpeg`.
   - Cross-correlates `Ch 1` against the reference `1.8–4.2 kHz` chirp template to solve the linear clock map $t_{\text{movie}} = \alpha \cdot t_{\text{perf}} + \beta$, and detects the cyan/magenta slate frames via OpenCV to solve $t_{\text{video\_pts\_offset}}$.
2. **Physical Stylus-on-Glass & Finger-Snap Detection (`Ch 2` Air Stream):**
   - Applies a `2.5 kHz` 4th-order Butterworth high-pass filter + short-time energy / spectral-flux onset detector on `Ch 2`.
   - For each `pointerdown` in `e2eInteractions[]`, locates the preceding physical stylus impact impulse in `[-120 ms, +15 ms]`, yielding **`t_glass_sec`** (`±0.2 ms` precision) paired with the exact DOM `semanticAction` (`"btnRecord"`, `"btnStartPracticeAction"`, `"btnPlay"`, etc.).
   - Scans remaining unmatched sharp impulses on `Ch 2` outside sync-tap windows and checks OpenCV stylus proximity to the screen to flag **`UNHANDLED_PHYSICAL_TAP`** events (catching frozen UI or missed touch targets).
3. **Audible Bluetooth Output Verification (`Ch 1` Headphone Stream):**
   - Runs narrowband Goertzel / matched-filter energy detection at `1320 Hz` (downbeat accent) and `880 Hz` (subdivision click) plus broadband RMS onset detection for track playback on `Ch 1`.
   - Verifies that **every expected pre-take and take metronome beat actually exited the Bluetooth receiver** (`audible_beats_detected / expected_beats`) and measures true Bluetooth output arrival time **`t_bt_audio_sec`**.
4. **Screen Homography & Visual Response Timing (Video Stream):**
   - Locks onto NANOdaw's dark studio viewport corners via `cv2.findHomography` and measures the exact video frame **`t_pixel_sec`** where modals open, `#btnPlay` flips to Pause, playhead begins moving, and Matchbox matches rise/ignite or flip `LISTEN` → `TAP ALONG` → `GREAT!/FAILED`.

### 5.2 Computed Physical-Path Health Metrics
- **`touch_to_js_ms`** (`t_js_pointerdown - t_glass`): Touch digitizer + browser main-thread input delay.
- **`tap_to_bt_sound_ms`** (`t_bt_audio_onset - t_glass`): True physical stylus tap on Play/Start → sound arriving at ears over Bluetooth.
- **`bt_render_to_ear_lag_ms`** (`t_bt_audio_beat - t_scheduled_ctx_beat`): Real hardware Bluetooth + CoreAudio/AAudio output pipeline depth vs. `AudioEngine.getOutputClockSnapshot().totalLagSec`.
- **`matchbox_audio_visual_skew_ms`** (`t_pixel_match_event - t_bt_audio_beat`): Direct physical measurement of visual-vs-audible beat synchronization (`0 ms` = frame-perfect sync at the ear!).
- **`multi_session_drift_ms`**: Delta in `bt_render_to_ear_lag_ms` and `matchbox_audio_visual_skew_ms` from Session 1 → Session 2 → Session 3 within the same run (catches ring-buffer / FIFO accumulation regressions).

---

## 6. "Golden Run" Baseline Templates & Regression Comparison

Each analyzed session emits a self-contained **`nanodaw_e2e_run_v1.json` (`< 50 KB`)** storing device metadata, normalized action steps, per-beat audio/visual skew vectors, and statistical summaries (`median`, `p95`, `max`) — allowing golden baselines to be versioned indefinitely without storing multi-hundred-MB video files.

### 6.1 Standard Golden Test Scenarios
1. **`golden_bt_practice_and_overdub` (Primary Regression Gate):**
   - `Open Record` → `Practice` (tap 4 sync beats on `Ch 2` → verify `GREAT!` & 4 burning matches) → wait `2s` on Score Card → `Practice Again` → `Record Now` (verify all 8 pre-take sync beats audible on `Ch 1` + record short vocal/clap take) → `Stop` → `Play` overdubbed mix → `Record` 2nd layered track → `Stop` → `Play`.
2. **`golden_bt_bleed_and_partial_miss`:**
   - Verify Practice partial-miss (`3/4` taps → `FAILED`, 3 burning + 1 smoking) and mid-countdown `Cancel` (0 trailing metronome beats on `Ch 1` after cancel tap on `Ch 2`).
3. **`golden_transport_and_wave_edit`:**
   - `Play` → `Pause` → `Flip Folder Tab to Wave Edit` → `Place 2 Ruler Pins` → `Loop Preview` → `Deselect` → `Flip Back to Transport`.

### 6.2 Sequence-Aligned Regression Comparator
```powershell
python tools/e2e_movie_analyzer.py compare docs/golden_runs/ios_bt_btr11_a11.json candidate_run.json
```
- Uses sequence alignment over `semanticAction` steps (so human pacing variations between days do not matter) and outputs a **PASS / WARN / FAIL** report against golden tolerances:
  - **Missing audible sync/count-in beats on `Ch 1`:** `FAIL` (must be `100%` of scheduled beats before cancel/stop).
  - **`|matchbox_audio_visual_skew_ms|` median > `35 ms` (or `+25 ms` worse than Golden):** `FAIL`.
  - **`multi_session_drift_ms` (Run 3 vs. Run 1) > `30 ms`:** `FAIL`.
  - **`unhandled_physical_taps > 0` or `worklet_anomalies > 0`:** `FAIL`.

---

## 7. Phased Implementation Roadmap (When Ready to Build)

- **Phase 1 — Hardware Validation Utility (`tools/check_e2e_stereo_rig.py`):**
  Quick 10-second `.mov` sanity checker confirming `Ch 1` and `Ch 2` are discrete stereo (`< -35 dB` cross-talk), `Ch 1` has no balanced-TRS phase cancellation, and `Ch 2` stylus clicks exceed `+18 dB` crest factor.
- **Phase 2 — In-App E2E Sync Capture Mode (`js/profiler.js` + `js/app.js` + `index.html`):**
  Opt-in toggle in *Files And Settings → Project → Diagnostics* (and `?e2e=1`), Start/End Dual-Chirp + Visual Flash slate generator, floating `[● E2E · Finish & Save]` pill, and `e2eInteractions` / `e2eMilestones` logging.
- **Phase 3 — Offline Stereo Movie + Profile Analyzer (`tools/e2e_movie_analyzer.py`):**
  `ffmpeg` extractor, chirp cross-correlator, `Ch 2` stylus/clap transient detector, `Ch 1` beat/playback detector, OpenCV homography visual verifier, and `nanodaw_e2e_run_v1.json` generator.
- **Phase 4 — Golden Run Diff & Headless Replay Bridge:**
  `compare` subcommand with `PASS / WARN / FAIL` exit codes + optional export of any recorded stylus session into a headless Chrome CDP replay script.
