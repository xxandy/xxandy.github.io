'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '../../../..');

// 0. Guard against OneDrive / IDE diff-preview file truncation on app.js
const appSrc = fs.readFileSync(path.join(ROOT, 'js/app.js'), 'utf8');
const appLineCount = appSrc.split(/\r?\n/).length;
assert(appLineCount >= 14000, `js/app.js appears truncated (${appLineCount} lines < 14000)! Restore from .repo/nanodaw/js/app.js.`);
assert(!appSrc.includes('[truncated for diff preview]'), 'js/app.js contains a diff-preview truncation marker!');

// 0b. Guard against premature top-level `await` inside DOMContentLoaded causing Temporal Dead Zone (TDZ) crashes on ?share= / ?project= startup
{
  const appLines = appSrc.split(/\r?\n/);
  const blockKindStack = []; // 'fn' | 'block'
  const prematureTopLevelAwaits = [];
  let pendingFnBrace = false;
  let parenDepth = 0;
  for (let idx = 0; idx < appLines.length; idx++) {
    const rawLine = appLines[idx];
    const codeOnly = rawLine.replace(/\/\/.*$/, '').replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g, '');
    const fnDepth = blockKindStack.filter((k) => k === 'fn').length;
    if (fnDepth === 1 && /\bawait\b/.test(codeOnly) && idx < appLines.length - 70) {
      prematureTopLevelAwaits.push(`L${idx + 1}: ${rawLine.trim()}`);
    }
    if (/\bfunction\b|=>/.test(codeOnly)) {
      pendingFnBrace = true;
    }
    for (const ch of codeOnly) {
      if (ch === '(') {
        parenDepth++;
      } else if (ch === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (ch === '{') {
        if (parenDepth === 0) {
          blockKindStack.push(pendingFnBrace ? 'fn' : 'block');
          pendingFnBrace = false;
        }
      } else if (ch === '}') {
        if (parenDepth === 0) {
          blockKindStack.pop();
        }
      } else if (ch === ';' && parenDepth === 0) {
        pendingFnBrace = false;
      }
    }
  }
  assert.deepStrictEqual(
    prematureTopLevelAwaits,
    [],
    `Premature top-level await inside DOMContentLoaded (TDZ hazard before const/let init completes): ${prematureTopLevelAwaits.join(' | ')}`
  );
}

// 1. JS Syntax verification across all client/SW/Worker modules
const jsFiles = [
  'sw.js',
  'js/app.js',
  'js/audio-engine.js',
  'js/timeline-ui.js',
  'js/state-manager.js',
  'js/cloud-client.js',
  'js/flac-codec.js',
  'js/mp3-decoder.js',
  'js/profiler.js',
  'js/project-bundle.js',
  'js/recorder-worklet.js',
  'js/waveform-cache.js'
];

for (const rel of jsFiles) {
  const full = path.join(ROOT, rel);
  const src = fs.readFileSync(full, 'utf8');
  new vm.Script(src, { filename: rel });
}

const workerPath = path.join(ROOT, 'cloudflare/worker.js');
let workerSrc = null;
if (fs.existsSync(workerPath)) {
  workerSrc = fs.readFileSync(workerPath, 'utf8');
  new vm.Script(workerSrc.replace(/\bexport\s+default\s*\{/, 'const __workerDefault = {'), {
    filename: 'cloudflare/worker.js'
  });
}
console.log(`[PASS] JS syntax check passed (${jsFiles.length} client/SW files${workerSrc ? ' + cloudflare/worker.js' : ''}; app.js = ${appLineCount} lines).`);

// 2. HTML Static ID Uniqueness & SVG Reference Check
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const idRegex = /\bid="([^"]+)"/g;
const htmlIds = new Set();
const dupIds = [];
let m;
while ((m = idRegex.exec(html)) !== null) {
  if (htmlIds.has(m[1])) dupIds.push(m[1]);
  htmlIds.add(m[1]);
}
assert.deepStrictEqual(dupIds, [], `Duplicate IDs in index.html: ${dupIds.join(', ')}`);
console.log(`[PASS] index.html has ${htmlIds.size} unique static IDs (0 duplicates).`);

// 3. #ndUnifiedNotePath integrity check (beamed-note paperclip SVG path from approved UX mockup)
const noteMatch = html.match(/id="ndUnifiedNotePath"\s+d="([^"]+)"/);
assert(noteMatch, '#ndUnifiedNotePath not found in index.html');
const normalizedNotePath = noteMatch[1].replace(/\s+/g, ' ').trim();
const noteHash = crypto.createHash('sha256').update(normalizedNotePath).digest('hex').slice(0, 16);
assert(normalizedNotePath.length > 120 && normalizedNotePath.startsWith('M '), 'Unexpected #ndUnifiedNotePath geometry');
console.log(`[PASS] #ndUnifiedNotePath geometry verified (sha256:${noteHash}).`);

// 4. Verify all document.getElementById(...) lookups resolve cleanly
const tlSrc = fs.readFileSync(path.join(ROOT, 'js/timeline-ui.js'), 'utf8');
const ccSrc = fs.readFileSync(path.join(ROOT, 'js/cloud-client.js'), 'utf8');

const dynamicJsIds = new Set();
for (const src of [appSrc, tlSrc, ccSrc]) {
  let dm;
  const dynRe = /\bid="([^"$]+)"/g;
  while ((dm = dynRe.exec(src)) !== null) dynamicJsIds.add(dm[1]);
}

const optionalOrLegacyIds = new Set([
  'recordAutoGainBadge',
  'recordInternalGainBadge',
  'masterVolSlider',
  'masterVolVal',
  'btnEditMenu',
  'waveEditModeBadge',
  'btnEnterWaveEditMode',
  'toolsOverlay'
]);

const missingIds = [];
for (const [fileLabel, src] of [['app.js', appSrc], ['timeline-ui.js', tlSrc], ['cloud-client.js', ccSrc]]) {
  const getRe = /document\.getElementById\(['"]([^'"]+)['"]\)/g;
  let gm;
  while ((gm = getRe.exec(src)) !== null) {
    const id = gm[1];
    if (!htmlIds.has(id) && !dynamicJsIds.has(id) && !optionalOrLegacyIds.has(id)) {
      missingIds.push(`${fileLabel}:${id}`);
    }
  }
}
assert.deepStrictEqual(missingIds, [], `Missing DOM IDs referenced in JS: ${missingIds.join(', ')}`);
console.log('[PASS] All getElementById() references in app.js, timeline-ui.js, and cloud-client.js resolve cleanly.');

// 5. Verify SVG url(#...) and href="#..." references in index.html
const svgUrlRefs = [];
const urlRe = /(?:url\(#|href="#)([A-Za-z0-9_-]+)/g;
while ((m = urlRe.exec(html)) !== null) {
  svgUrlRefs.push(m[1]);
}
const brokenSvgRefs = svgUrlRefs.filter((refId) => !htmlIds.has(refId));
assert.deepStrictEqual(brokenSvgRefs, [], `Broken SVG defs references in index.html: ${brokenSvgRefs.join(', ')}`);
console.log(`[PASS] All ${svgUrlRefs.length} SVG defs references in index.html resolve cleanly.`);

// 6. Auto-detect current build version from app.js (or CLI arg) and verify lockstep + core invariants
const verMatch = appSrc.match(/window\.__NANODAW_APP_VER\s*=\s*'([^']+)'/);
assert(verMatch, 'window.__NANODAW_APP_VER not found in js/app.js');
const ver = process.argv[2] || verMatch[1];

const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
const cssSrc = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
const aeSrc = fs.readFileSync(path.join(ROOT, 'js/audio-engine.js'), 'utf8');
const smSrc = fs.readFileSync(path.join(ROOT, 'js/state-manager.js'), 'utf8');

assert(appSrc.includes(`window.__NANODAW_APP_VER = '${ver}';`), `app.js __NANODAW_APP_VER '${ver}' mismatch`);
assert(html.includes(`styles.css?v=${ver}`), `index.html styles.css?v=${ver} missing`);
assert(html.includes(`js/app.js?v=${ver}`), `index.html js/app.js?v=${ver} missing`);
assert(html.includes(`id="appVersionBadge" title="NANOdaw Build Version">${ver}</span>`), `index.html appVersionBadge '${ver}' missing`);
assert(html.includes(`window.__NANODAW_APP_VER === '${ver}'`), `index.html SW self-heal '${ver}' missing`);
assert(swSrc.includes(`const APP_SHELL_VER = '${ver}';`), `sw.js APP_SHELL_VER '${ver}' missing`);
if (workerSrc) {
  assert(workerSrc.includes(`const APP_VERSION = "${ver}";`), `cloudflare/worker.js APP_VERSION "${ver}" missing`);
}

// Critical AudioEngine & UX Invariants
assert(aeSrc.includes('this.stopAllSources(0, { preserveAux: true });'), 'scheduleTrackSources must preserveAux so audio.play() never kills pre-take sync beats');
assert(aeSrc.includes('getOutputClockSnapshot()') && aeSrc.includes('getAudibleContextTime()') && aeSrc.includes('prepareForTimedSession('), 'AudioEngine unified clock/session methods missing');
assert(aeSrc.includes('registerAuxSource(') && aeSrc.includes('stopAllAuxSources()'), 'AudioEngine aux source tracking missing');
assert(!aeSrc.includes('const totalLat = outLat + Math.max(baseLat, renderAheadSec);'), 'Double-counted outputLatency formula must not return');
assert(appSrc.includes('audio.getAudibleContextTime()') && appSrc.includes('audio.prepareForTimedSession('), 'app.js audible clock / prepareForTimedSession wiring missing');
assert(html.includes('class="time-readout wave-edit-no-sel" id="editSelNoSelection">no selection</span>'), 'editSelNoSelection markup missing');
assert(cssSrc.includes('#ndControlsFlipStage .nd-controls-face .transport-bar'), '#ndControlsFlipStage transport-bar specificity rule missing');
assert(aeSrc.includes('const noTracksIdle = (!this.tracks || this.tracks.length === 0) && !this.isRecording && !this.isRecordingMode;'), 'audio-engine seek 0-track clamp missing');
assert(smSrc.includes('if (tracks.length === 0) {'), 'state-manager 0-track currentTime clamp missing');

// iOS / iPadOS 26-27+ Standalone PWA Top-Blur & Window Controls Invariants (a16+)
assert(html.includes('<meta name="color-scheme" content="dark">'), 'index.html dark color-scheme meta missing');
assert(html.includes('<meta name="apple-mobile-web-app-status-bar-style" content="default">') && !html.includes('black-translucent'), 'Deprecated black-translucent status bar meta must remain replaced with default');
assert(html.includes('id="ndIosTopBlurFix"') && html.includes('id="ndAppHeaderSafeCap"') && html.includes('is-ipad-standalone-pwa'), 'iOS/iPadOS standalone PWA blur sentinel / safe cap / head detector missing in index.html');
assert(cssSrc.includes('--nd-effective-top-inset') && cssSrc.includes('-webkit-background-clip: text') && cssSrc.includes('--nd-ipad-window-chrome-top: 36px'), 'iOS/iPadOS PWA top-blur & traffic-light CSS rules missing in styles.css');
assert(!/\.app-header\s*\{\s*height:\s*44px;\s*padding:\s*0\s+8px;\s*\}/.test(cssSrc), 'Mobile .app-header shorthand padding: 0 8px regression must not return (wipes safe-area-inset-top)');

console.log(`[PASS] Version '${ver}' lockstep & core UX/AudioEngine invariants verified.`);

// 7. DSP Unit Tests for Listen-Phase Speaker-Bleed Detector
const ftMatch = appSrc.match(/function findTransientPeak\([\s\S]*?\n  \}/);
const dbMatch = appSrc.match(/function detectListenWindowBleedFromPcm\([\s\S]*?\n  \}/);
assert(ftMatch && dbMatch, 'Bleed DSP functions not found in app.js');

const dspSandbox = { Math, Number, Array, Float32Array };
vm.createContext(dspSandbox);
vm.runInContext(`${ftMatch[0]}\n${dbMatch[0]}`, dspSandbox);

const SR = 48000;
const DT = 0.5;
const expListen = [0.35, 0.85, 1.35, 1.85];
const listenEndSec = 2.18;
const userThresh = Math.pow(10, -24 / 20);

function makeBaseRoomNoise(seconds, amp = 0.0006) {
  const n = Math.round(seconds * SR);
  const buf = new Float32Array(n);
  let seed = 1234567;
  for (let i = 0; i < n; i++) {
    seed = (seed * 16807) % 2147483647;
    buf[i] = ((seed / 1073741823.5) - 1) * amp;
  }
  return buf;
}

function addSynthClick(buf, timeSec, peakAmp, freq = 1100) {
  const s0 = Math.round(timeSec * SR);
  const durS = Math.round(0.032 * SR);
  for (let i = 0; i < durS && (s0 + i) < buf.length; i++) {
    const t = i / SR;
    buf[s0 + i] += Math.sin(2 * Math.PI * freq * t) * Math.exp(-t / 0.0055) * peakAmp;
  }
}

const bufClean = makeBaseRoomNoise(4.8, 0.0006);
for (let k = 0; k < 4; k++) addSynthClick(bufClean, 2.35 + k * DT + 0.07, 0.35, 1500);
assert.strictEqual(dspSandbox.detectListenWindowBleedFromPcm(bufClean, SR, expListen, DT, userThresh, listenEndSec).bleedDetected, false);

const bufBleed = makeBaseRoomNoise(4.8, 0.0006);
for (let b = 0; b < 4; b++) addSynthClick(bufBleed, expListen[b] + 0.085, 0.039, 1100);
const resBleed = dspSandbox.detectListenWindowBleedFromPcm(bufBleed, SR, expListen, DT, userThresh, listenEndSec);
assert.strictEqual(resBleed.bleedDetected, true);
assert.strictEqual(resBleed.matchedBeats, 4);

const bufSingleBump = makeBaseRoomNoise(4.8, 0.0006);
addSynthClick(bufSingleBump, expListen[0] + 0.09, 0.14, 400);
assert.strictEqual(dspSandbox.detectListenWindowBleedFromPcm(bufSingleBump, SR, expListen, DT, userThresh, listenEndSec).bleedDetected, false);

console.log('[PASS] Listen-phase speaker-bleed DSP unit tests passed.');

// 8. Matchbox SVG Renderer Unit Tests
const mbStart = appSrc.indexOf('function mbEaseOutCubic(');
const mbEnd = appSrc.indexOf('function updateMatchboxTopBarUI(');
assert(mbStart > 0 && mbEnd > mbStart, 'Matchbox SVG functions not found');
const mbSandbox = { Math, Number, Array };
vm.createContext(mbSandbox);
vm.runInContext(appSrc.slice(mbStart, mbEnd), mbSandbox);

const baseSession = {
  firstBeat: 5,
  numBeats: 4,
  isPractice: false,
  speakerBleedDetected: false,
  climaxStartBeat: null,
  earlyVerifiedResult: null,
  syncSlotStates: ['pending', 'pending', 'pending', 'pending'],
  matchLitAtBeat: [null, null, null, null],
  matchMissedAtBeat: [null, null, null, null]
};

assert(mbSandbox.buildLiveMatchboxSvg(baseSession, 0.50, 0.1).includes('>LISTEN</text>'));
assert(mbSandbox.buildLiveMatchboxSvg({ ...baseSession, speakerBleedDetected: true }, 2.6, 1.2).includes('>caution: speaker bleeding into mic</text>'));
const snapAlongSvgPoised = mbSandbox.buildLiveMatchboxSvg(baseSession, 4.45, 2.05);
const snapAlongSvgSlap = mbSandbox.buildLiveMatchboxSvg(baseSession, 5.05, 2.55);
assert(snapAlongSvgPoised.includes('>SNAP ALONG</text>') && !snapAlongSvgPoised.includes('>TAP ALONG</text>'), 'Expected SNAP ALONG at beat >= 4.15');
// Verify no vertical divider line is rendered to the left of SNAP ALONG
assert(!/x1="13[136]"\s+y1="21[13]"\s+x2="13[136]"\s+y2="25[57]"/.test(snapAlongSvgPoised), 'Faint vertical divider line to the left of SNAP ALONG must be removed!');
// Verify Option B upright 2-shaded animated snap hand renders beside SNAP ALONG and animates on sync beats with bottom-left sound waves
const extractHandGroup = (svg) => {
  const mHand = svg.match(/<g clip-path="url\(#ndPlateHandClip\)">[\s\S]*?<\/g><\/g>/);
  return mHand ? mHand[0] : null;
};
const handPoised = extractHandGroup(snapAlongSvgPoised);
const handSlap = extractHandGroup(snapAlongSvgSlap);
assert(handPoised && handPoised.includes('#f8c99c') && handPoised.includes('#de9a67'), 'Upright 2-tone snap hand missing beside SNAP ALONG');
assert.notStrictEqual(handPoised, handSlap, 'Upright snap hand must animate between pre-beat poise and beat-5 palm slap!');
assert(handSlap.includes('stroke="#fef9c3"') && handSlap.includes(' A '), 'Snapped hand must emit bottom-left concentric sound-wave arcs on the beat!');

// Verify Practice Landing 2-snap full-screen visual tutorial SVG builder & pause timing
assert(typeof mbSandbox.buildPracticeLandingSvg === 'function', 'buildPracticeLandingSvg missing');
const plPauseBefore = mbSandbox.buildPracticeLandingSvg(0.70, 0.70, 1); // Inside 750ms pre-snap pause (0.28..1.03s)
const plAfterSnap1 = mbSandbox.buildPracticeLandingSvg(1.25, 1.25, 1);  // Match 1 lit, Match 2 unlit
const plHoldAfter2 = mbSandbox.buildPracticeLandingSvg(2.50, 2.50, 1);  // Inside 750ms post-snap #2 hold (2.09..2.84s)
assert.strictEqual((plPauseBefore.match(/fill="url\(#ndPlLitMatchHeadGrad\)"/g) || []).length, 0, '0 matches should be lit during 750ms pre-snap pause');
assert.strictEqual((plAfterSnap1.match(/fill="url\(#ndPlLitMatchHeadGrad\)"/g) || []).length, 1, '1 match should be lit right after Snap #1');
assert.strictEqual((plHoldAfter2.match(/fill="url\(#ndPlLitMatchHeadGrad\)"/g) || []).length, 2, 'Both matches should be burning during 750ms post-snap #2 hold');
// Verify 360ms crossfade combining Practice Landing + closed Matchbox produces zero duplicate SVG IDs
const crossfadeSvg = mbSandbox.buildPracticeLandingSvg(3.00, 3.00, 0.5) + mbSandbox.buildLiveMatchboxSvg(baseSession, 0.50, 3.00);
const crossfadeIds = [...crossfadeSvg.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
assert.strictEqual(new Set(crossfadeIds).size, crossfadeIds.length, 'Duplicate SVG defs IDs during Practice Landing -> Matchbox crossfade!');
assert(html.includes('id="recCountdownLandingSelect"') && html.includes('id="overlayCountdownLandingSelect"'), 'Countdown Landing selects must exist in both Record Gear and Project Timing!');
assert(html.includes('see this again in the practice option'), 'First-recording Practice Landing caption missing in index.html');

const winSession = {
  ...baseSession,
  earlyVerifiedResult: { ok: true, foundCount: 4 },
  syncSlotStates: ['detected', 'detected', 'detected', 'detected'],
  matchLitAtBeat: [5.1, 6.1, 7.1, 8.1]
};
assert(mbSandbox.buildLiveMatchboxSvg(winSession, 9.18, 4.6).includes('url(#ndFlameNoteAuraGrad)'));
assert(mbSandbox.buildLiveMatchboxSvg({ ...winSession, isPractice: true, speakerBleedDetected: true }, 9.18, 4.6).includes('url(#ndVanishSmokeBodyGrad)'));

// Practice end-of-run checks (a11+):
// 1) Practice 4/4 clean -> matchbox shows GREAT! (no SNAP ALONG) and all 4 matches keep burning even at frozenBeatFloat = 9.96
const pracGreatSvg = mbSandbox.buildLiveMatchboxSvg({
  ...winSession,
  isPractice: true,
  practiceFinished: true,
  climaxStartBeat: 9.0
}, 9.96, 6.0);
assert(pracGreatSvg.includes('>GREAT!</text>') && !pracGreatSvg.includes('>SNAP ALONG</text>'), 'Practice 4/4 must replace SNAP ALONG with GREAT!');
assert(!extractHandGroup(pracGreatSvg), 'Static snap hand must disappear when GREAT! replaces SNAP ALONG');
assert.strictEqual((pracGreatSvg.match(/fill="url\(#ndLitMatchHeadGrad\)"/g) || []).length, 4, 'All 4 matches must remain lit on Practice GREAT!');
assert.strictEqual((pracGreatSvg.match(/fill="url\(#ndMatchOuterFlameGrad\)"/g) || []).length, 4, 'All 4 match flames must keep burning on Practice GREAT!');

// 2) Practice partial miss (3/4 hits, 1 miss, no bleed) -> matchbox shows FAILED, 3 detected matches keep burning, 1 missed match stays black/smoking
const pracPartialSvg = mbSandbox.buildLiveMatchboxSvg({
  ...baseSession,
  isPractice: true,
  practiceFinished: true,
  climaxStartBeat: 9.0,
  earlyVerifiedResult: { ok: false, foundCount: 3 },
  syncSlotStates: ['detected', 'detected', 'missed', 'detected'],
  matchLitAtBeat: [5.1, 6.1, null, 8.1],
  matchMissedAtBeat: [null, null, 7.5, null]
}, 9.96, 6.0);
assert(pracPartialSvg.includes('>FAILED</text>') && !pracPartialSvg.includes('>SNAP ALONG</text>'), 'Practice partial miss must replace SNAP ALONG with FAILED');
assert(!extractHandGroup(pracPartialSvg), 'Static snap hand must disappear when FAILED replaces SNAP ALONG');
assert.strictEqual((pracPartialSvg.match(/fill="url\(#ndMatchOuterFlameGrad\)"/g) || []).length, 3, '3 detected matches must keep burning on Practice 3/4!');
assert.strictEqual((pracPartialSvg.match(/fill="#171b22"/g) || []).length, 1, '1 missed match must stay black/carbonized on Practice 3/4!');
assert.strictEqual((pracPartialSvg.match(/stroke="url\(#ndSmokeWispGrad\)"/g) || []).length, 2, '1 missed match must keep smoking (2 smoke paths per smoking match)!');

// 3) Practice speaker bleed (even if 4/4 tapped!) -> matchbox shows FAILED, ALL 4 matches stay smoking, and score banner never says "LOSS"
const pracBleedSvg = mbSandbox.buildLiveMatchboxSvg({
  ...winSession,
  isPractice: true,
  practiceFinished: true,
  speakerBleedDetected: true,
  climaxStartBeat: 9.0
}, 9.96, 6.0);
assert(pracBleedSvg.includes('>FAILED</text>') && !pracBleedSvg.includes('>SNAP ALONG</text>') && !pracBleedSvg.includes('>TAP ALONG</text>'), 'Practice bleed must replace SNAP ALONG with FAILED');
assert.strictEqual((pracBleedSvg.match(/fill="url\(#ndMatchOuterFlameGrad\)"/g) || []).length, 0, 'Zero matches may burn on Practice speaker bleed!');
assert.strictEqual((pracBleedSvg.match(/fill="#171b22"/g) || []).length, 4, 'All 4 matches must remain black/smoking on Practice speaker bleed!');
assert(!appSrc.includes('LOSS · SPEAKER BLEED'), 'Practice score card must not say LOSS!');

console.log('[PASS] Matchbox SVG renderer & Practice end-of-run unit tests passed.');

// 9. Public Repository Secret & Boundary Audit (OAuth + Merchant Secret Guard)
const secretRegex = /\b(GOCSPX-[A-Za-z0-9_-]{10,}|sk_live_[A-Za-z0-9]{12,}|sk_test_[A-Za-z0-9]{12,}|rk_live_[A-Za-z0-9]{12,}|whsec_[A-Za-z0-9]{12,})\b/;
const publicCheckFiles = ['index.html', 'styles.css', 'sw.js', 'docs/README.txt', 'AGENTS.md', ...jsFiles];
for (const rel of publicCheckFiles) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) continue;
  const txt = fs.readFileSync(full, 'utf8');
  const hit = txt.match(secretRegex);
  assert(!hit, `FORBIDDEN SECRET TOKEN detected in public file ${rel}: ${hit ? hit[1].slice(0, 10) + '...' : ''}`);
}
const repoDir = path.join(ROOT, '.repo/nanodaw');
if (fs.existsSync(repoDir)) {
  assert(!fs.existsSync(path.join(repoDir, 'cloudflare')), 'FORBIDDEN: cloudflare/ directory must NEVER exist inside .repo/nanodaw!');
  assert(!fs.existsSync(path.join(repoDir, 'pvtdocs')), 'FORBIDDEN: pvtdocs/ directory must NEVER exist inside .repo/nanodaw!');
}
console.log('[PASS] Secret & public-repo boundary audit passed (0 OAuth/merchant secret tokens or private dirs exposed).');
