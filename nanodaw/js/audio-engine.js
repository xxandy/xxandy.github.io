/**
 * AudioEngine - High performance Web Audio multitrack playback engine
 * Features:
 * - 100% sample-accurate multitrack synchronization using a single master AudioContext.
 * - iOS 16.4+ / iOS 17 / iOS 18 navigator.audioSession.type = 'playback' (bypasses silent switch).
 * - Lazy AudioContext instantiation on first trusted user interaction (prevents iOS pre-gesture lockup).
 * - OfflineAudioContext decoding pipeline (zero pre-gesture context poisoning).
 * - Direct parallel audio graph routing (source -> trackGain -> masterGain -> destination).
 * - Direct gain value assignments (no stalled clock automation ramps).
 */
/**
 * TrackDataLoader - Handles Range-based partial chunk fetching and full-stream caching
 */
class TrackDataLoader {
  constructor(trackIndex, url, audioEngine, preloadedBytes = null) {
    this.trackIndex = trackIndex;
    this.url = url;
    this.audioEngine = audioEngine;
    this.fullBuffer = null;
    this.fetchPromise = null;
    this.totalBytes = 0;

    if (preloadedBytes) {
      this.fullBuffer = preloadedBytes instanceof Uint8Array ? preloadedBytes : new Uint8Array(preloadedBytes);
      this.totalBytes = this.fullBuffer.byteLength;
    }
  }

  async ensureBuffer() {
    if (this.fullBuffer) return this.fullBuffer;
    if (this.fetchPromise) return this.fetchPromise;
    if (!this.url) throw new Error(`Track ${this.trackIndex + 1} has no audio source URL or preloaded buffer`);

    this.fetchPromise = (async () => {
      const res = await fetch(this.url);
      if (!res.ok) throw new Error(`HTTP ${res.status} loading ${this.url}`);
      const buf = await res.arrayBuffer();
      this.fullBuffer = new Uint8Array(buf);
      this.totalBytes = this.fullBuffer.byteLength;
      const trk = this.audioEngine && this.audioEngine.tracks ? this.audioEngine.tracks[this.trackIndex] : null;
      if (trk && !trk.sourceBytes && !trk.waveformDirty && !trk.isVideoSource) {
        trk.sourceBytes = this.fullBuffer;
        if (typeof window !== 'undefined' && window.FlacCodec && typeof window.FlacCodec.detectAudioFormatInfo === 'function') {
          const info = window.FlacCodec.detectAudioFormatInfo(this.fullBuffer);
          if (info.format) trk.sourceFormat = info.format;
          if (info.bitDepth) trk.sourceBitDepth = info.bitDepth;
        }
      }
      return this.fullBuffer;
    })();
    return this.fetchPromise;
  }

  /**
   * Fast header parser to determine exact audio duration from buffer bytes
   */
  detectDuration(buf) {
    if (!buf || buf.length < 32) return null;

    // 0. Native FLAC STREAMINFO header ('fLaC')
    if (buf.length >= 42 && buf[0] === 0x66 && buf[1] === 0x4C && buf[2] === 0x61 && buf[3] === 0x43) {
      if (typeof window !== 'undefined' && window.FlacCodec && typeof window.FlacCodec.parseFlacStreamInfo === 'function') {
        const info = window.FlacCodec.parseFlacStreamInfo(buf);
        if (info && info.duration > 0) return info.duration;
      }
      const base = 8;
      const sampleRate = (buf[base + 10] << 12) | (buf[base + 11] << 4) | (buf[base + 12] >> 4);
      const totalSamples = ((buf[base + 13] & 0x0F) * 0x100000000) +
        (((buf[base + 14] << 24) >>> 0) + (buf[base + 15] << 16) + (buf[base + 16] << 8) + buf[base + 17]);
      if (sampleRate > 0 && totalSamples > 0) {
        return totalSamples / sampleRate;
      }
    }

    // 1. WAV header
    if (buf.length >= 44 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) { // 'RIFF'
      let offset = 12;
      let sampleRate = 44100;
      let channels = 2;
      let bitsPerSample = 16;
      let dataSize = 0;
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      while (offset < buf.length - 8) {
        const id = String.fromCharCode(buf[offset], buf[offset+1], buf[offset+2], buf[offset+3]);
        const size = view.getUint32(offset + 4, true);
        if (id === 'fmt ') {
          channels = view.getUint16(offset + 10, true);
          sampleRate = view.getUint32(offset + 12, true);
          bitsPerSample = view.getUint16(offset + 22, true);
        } else if (id === 'data') {
          dataSize = size;
          break;
        }
        offset += 8 + size;
      }
      if (dataSize > 0 && sampleRate > 0 && channels > 0) {
        return dataSize / (sampleRate * channels * (bitsPerSample / 8));
      }
    }

    // 2. MP3 Xing / Info header (standard in LAME, FFmpeg, Lavf)
    const limit = Math.min(buf.length - 16, 8192);
    for (let i = 0; i < limit; i++) {
      if ((buf[i] === 0x58 && buf[i+1] === 0x69 && buf[i+2] === 0x6e && buf[i+3] === 0x67) || // 'Xing'
          (buf[i] === 0x49 && buf[i+1] === 0x6e && buf[i+2] === 0x66 && buf[i+3] === 0x6f)) {  // 'Info'
        const view = new DataView(buf.buffer, buf.byteOffset + i, 16);
        const flags = view.getUint32(4, false);
        if (flags & 1) {
          const frames = view.getUint32(8, false);
          let sampleRate = 44100;
          for (let h = Math.max(0, i - 160); h <= i; h++) {
            if (buf[h] === 0xFF && (buf[h+1] & 0xE0) === 0xE0) {
              const srIdx = (buf[h+2] >> 2) & 0x03;
              const rates = [44100, 48000, 32000];
              if (rates[srIdx]) sampleRate = rates[srIdx];
              break;
            }
          }
          return (frames * 1152) / sampleRate;
        }
      }
    }

    // 3. MP3 CBR from first valid MPEG frame
    for (let i = 0; i < limit; i++) {
      if (buf[i] === 0xFF && (buf[i+1] & 0xFE) === 0xFA) { // MPEG-1 Layer 3
        const brIdx = (buf[i+2] >> 4) & 0x0F;
        const bitrates = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
        const kbps = bitrates[brIdx];
        if (kbps > 0) {
          return (buf.length * 8) / (kbps * 1000);
        }
      }
    }

    // 4. WASM decoder seek fallback
    if (window.mp3Decoder && typeof window.mp3Decoder.getDuration === 'function') {
      try {
        const dur = window.mp3Decoder.getDuration(buf);
        if (dur > 0) return dur;
      } catch (e) {}
    }

    return null;
  }
}

class AudioEngine {
  constructor(stateManager) {
    this.state = stateManager;
    this.audioCtx = null;
    this.masterGain = null;
    this.recMonitorBoostGain = null;
    this.recMonitorLimiter = null;
    this.recMonitorCompensationActive = false;
    this.recMonitorMakeupLinear = 2.5; // +8.0 dB clean makeup gain to counteract iOS AVAudioSessionModeVideoChat ducking
    this.masterAnalyser = null;
    this.masterVolume = 1.0;
    this.tracks = []; // Array of { index, name, url, offset, duration, buffer, gainNode, analyserNode, sourceNode, color }

    this.isPlaying = false;
    this.isRecording = false;
    this.isRecordingMode = false;
    this.isRecordingBusy = false;
    this.maxSupportedDurationSec = 3600; // 60:00 maximum project & single-take timeline length supported by NANOdaw
    this.liveRecordingHorizonSec = 0;    // Dynamic timeline runway horizon while recording past existing tracks
    this._maxRecordingDurationEmitted = false;
    this.playheadPosition = 0; // In seconds
    this.playbackStartTime = 0; // audioCtx.currentTime when playback started
    this.playbackStartOffset = 0; // Playhead position when playback started

    this.isLooping = false;
    this.loopStart = 0;
    this.loopEnd = 0;

    // In-Edit Selection Loop Preview State (isolated from non-edit playheadPosition & state.currentTime)
    this.isEditPreviewPlaying = false;
    this.editPreviewPlayheadPosition = 0;
    this.editPreviewStartTime = 0;
    this.editPreviewRange = null; // { t1, t2, dur }
    this.editPreviewTrackSet = new Set();
    this.editPreviewScheduledKeys = new Set();
    this.editPreviewIterGains = new Set();
    this.editPreviewRafId = null;
    this.editPreviewTimerId = null;

    this.rafId = null;
    this.playheadHeartbeatId = null;
    this._lastTrackerStepMs = 0;
    this.drainTimerId = null;
    this.isDrainingRecordSession = false;
    this._drainSilenceBaselineCtxTime = 0;
    this._drainRequiredSilenceSec = 0.75;
    this.drainSilenceZeroBuffer = null;
    this.drainSilenceZeroSr = 0;
    this.drainSilenceSource = null;
    this.drainSilenceGain = null;
    this.onBeforePlaybackStart = null;
    this.eventListeners = new Map();
    this.activeSources = new Set();
    this.activeAuxSources = new Set();
    this.playbackEpoch = 0;
    this.hasWarmCaptureLease = false;
    this._inFlightSuspendPromise = null;
    this._smoothedOutputLagSec = null;
    this._lastAudibleCtxTime = 0;

    // Record-dialog continuous silent playback loop & recording engine priming state
    this.dialogSilenceBuffer = null;
    this.dialogSilenceBufferSampleRate = 0;
    this.dialogSilenceSource = null;
    this.dialogSilenceGain = null;
    this.isDialogSilencePlaying = false;

    const ua = (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent : '';
    this.isAndroidPlatform = /Android/i.test(ua);
    this.isIOSPlatform = /iPad|iPhone|iPod/.test(ua) || (typeof navigator !== 'undefined' && navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    this._analyserScratch = new Uint8Array(256);
    this._lastRafPerfMs = 0;
    this._telemetryFrameCounter = 0;

    // Subscribe to state updates
    this.state.subscribe((type, payload) => this.handleStateChange(type, payload));

    // Declare playback audio session immediately
    this.setPlaybackAudioSession();

    // Initialize lazy user touch unlock listeners
    this.initTouchUnlockListeners();
  }

  setPlaybackAudioSession() {
    if (this.isRecording || this.isRecordingMode || this.hasWarmCaptureLease) {
      this.setPlayAndRecordAudioSession();
      return;
    }
    if (this.isDrainingRecordSession) {
      // Defer switching iOS AVAudioSession from 'play-and-record' to 'playback' until CARingBuffer & Bluetooth FIFO
      // finish flushing with 0.0 silence (preventing CoreAudio's ~1.9s route-switch stall from freezing music in FIFO).
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.audioSession) {
      const prevType = navigator.audioSession.type;
      try {
        if (prevType !== 'playback') {
          navigator.audioSession.type = 'playback';
          if (typeof window !== 'undefined' && window.zoomProfiler && window.zoomProfiler.logDiag) {
            window.zoomProfiler.logDiag('AUDIO_SESSION_TYPE_CHANGED', {
              from: prevType || 'unset',
              to: navigator.audioSession.type,
              isRecording: this.isRecording,
              isRecordingMode: this.isRecordingMode
            }, { stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_AUDIO_SESSION_SET : undefined, extraData: 1 });
          }
        }
      } catch (e) {
        console.warn('Setting navigator.audioSession failed:', e);
        if (typeof window !== 'undefined' && window.zoomProfiler && window.zoomProfiler.logDiag) {
          window.zoomProfiler.logDiag('AUDIO_SESSION_TYPE_ERROR', {
            attempted: 'playback',
            prevType: prevType || 'unset',
            error: e && e.message ? e.message : String(e)
          }, { level: 'warn' });
        }
      }
    }
  }

  setPlayAndRecordAudioSession() {
    if (typeof navigator !== 'undefined' && navigator.audioSession) {
      const prevType = navigator.audioSession.type;
      try {
        if (prevType !== 'play-and-record') {
          navigator.audioSession.type = 'play-and-record';
          if (typeof window !== 'undefined' && window.zoomProfiler && window.zoomProfiler.logDiag) {
            window.zoomProfiler.logDiag('AUDIO_SESSION_TYPE_CHANGED', {
              from: prevType || 'unset',
              to: navigator.audioSession.type,
              isRecording: this.isRecording,
              isRecordingMode: this.isRecordingMode
            }, { stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_AUDIO_SESSION_SET : undefined, extraData: 2 });
          }
        }
      } catch (e) {
        console.warn('Setting navigator.audioSession play-and-record failed:', e);
        if (typeof window !== 'undefined' && window.zoomProfiler && window.zoomProfiler.logDiag) {
          window.zoomProfiler.logDiag('AUDIO_SESSION_TYPE_ERROR', {
            attempted: 'play-and-record',
            prevType: prevType || 'unset',
            error: e && e.message ? e.message : String(e)
          }, { level: 'warn' });
        }
      }
    }
  }

  _startDrainSilencePump() {
    const ctx = this.audioCtx;
    if (!ctx || ctx.state !== 'running') return;
    if (this.drainSilenceSource && this.drainSilenceGain) return;
    this._stopDrainSilencePump();
    try {
      const sr = ctx.sampleRate || 48000;
      if (!this.drainSilenceZeroBuffer || this.drainSilenceZeroSr !== sr) {
        this.drainSilenceZeroBuffer = ctx.createBuffer(1, Math.max(128, Math.round(sr * 0.25)), sr);
        this.drainSilenceZeroSr = sr;
      }
      const g = ctx.createGain();
      g.gain.value = 0;
      g.connect(ctx.destination);
      const src = ctx.createBufferSource();
      src.buffer = this.drainSilenceZeroBuffer;
      src.loop = true;
      src.connect(g);
      src.start(0);
      this.drainSilenceGain = g;
      this.drainSilenceSource = src;
    } catch (_) {
      this._stopDrainSilencePump();
    }
  }

  _stopDrainSilencePump() {
    if (this.drainSilenceSource) {
      try { this.drainSilenceSource.stop(0); } catch (_) {}
      try { this.drainSilenceSource.disconnect(); } catch (_) {}
      this.drainSilenceSource = null;
    }
    if (this.drainSilenceGain) {
      try { this.drainSilenceGain.disconnect(); } catch (_) {}
      this.drainSilenceGain = null;
    }
  }

  cancelPendingDrain() {
    if (this.drainTimerId) {
      clearTimeout(this.drainTimerId);
      this.drainTimerId = null;
    }
    this._stopDrainSilencePump();
  }

  resetAudibleClockTracking() {
    this._smoothedOutputLagSec = null;
    this._lastAudibleCtxTime = 0;
  }

  setCaptureSessionLease(active) {
    const next = Boolean(active);
    if (next) {
      this.cancelPendingDrain();
      this.hasWarmCaptureLease = true;
      this.isDrainingRecordSession = false;
      this.isRecordingMode = true;
      this.setPlayAndRecordAudioSession();
    } else {
      this.hasWarmCaptureLease = false;
      if (!this.isRecording) {
        this.isRecordingMode = false;
        if (!this.isDrainingRecordSession) {
          this.setPlaybackAudioSession();
        }
      }
    }
  }

  registerAuxSource(sourceNode, gainNode = null) {
    if (!sourceNode) return;
    if (!this.activeAuxSources) this.activeAuxSources = new Set();
    const entry = { source: sourceNode, gain: gainNode };
    this.activeAuxSources.add(entry);
    const prevEnded = sourceNode.onended;
    sourceNode.onended = (ev) => {
      this.activeAuxSources.delete(entry);
      try { sourceNode.disconnect(); } catch (_) {}
      if (gainNode) {
        try { gainNode.disconnect(); } catch (_) {}
      }
      if (typeof prevEnded === 'function') {
        try { prevEnded.call(sourceNode, ev); } catch (_) {}
      }
    };
  }

  stopAllAuxSources() {
    if (!this.activeAuxSources || this.activeAuxSources.size === 0) return;
    for (const entry of Array.from(this.activeAuxSources)) {
      if (entry && entry.source) {
        try {
          entry.source.onended = null;
          entry.source.stop(0);
          entry.source.disconnect();
        } catch (_) {}
      }
      if (entry && entry.gain) {
        try { entry.gain.disconnect(); } catch (_) {}
      }
    }
    this.activeAuxSources.clear();
  }

  notifyAudioSessionSwitchedDuringDrain(postSwitchSilenceSec = 0.48) {
    if (this.audioCtx) {
      this._drainSilenceBaselineCtxTime = this.audioCtx.currentTime || 0;
      this._drainRequiredSilenceSec = Math.max(0.35, Number(postSwitchSilenceSec) || 0.48);
      if (this.drainTimerId && this.audioCtx.state === 'running') {
        this._startDrainSilencePump();
      }
    }
  }

  _scheduleAudioClockVerifiedDrain(currentEpoch, estLatSec = 0, reason = 'stop') {
    const requiredSilenceSec = Math.max(0.75, Math.min(1.85, (Number(estLatSec) || 0) + 0.50));
    const wallStartMs = performance.now();
    this._drainSilenceBaselineCtxTime = this.audioCtx ? (this.audioCtx.currentTime || 0) : 0;
    this._drainRequiredSilenceSec = requiredSilenceSec;
    let polls = 0;

    if (this.audioCtx && this.audioCtx.state === 'running') {
      this._startDrainSilencePump();
    }

    const disconnectIdleTrackNodes = () => {
      this.tracks.forEach((track) => {
        if (track) {
          if (track.gainNode) {
            try { track.gainNode.disconnect(); } catch (_) {}
            track.gainNode = null;
          }
          if (track.analyserNode) {
            try { track.analyserNode.disconnect(); } catch (_) {}
            track.analyserNode = null;
          }
        }
      });
    };

    const checkDrain = () => {
      this.drainTimerId = null;
      if (this.isPlaying || this.isEditPreviewPlaying || this.playbackEpoch !== currentEpoch) {
        this._stopDrainSilencePump();
        return;
      }
      if (this.isDialogSilencePlaying || this.isRecording || this.isRecordingMode || this.hasWarmCaptureLease) {
        this._stopDrainSilencePump();
        return;
      }

      polls++;
      const wallMs = performance.now() - wallStartMs;

      // Wait while pre-session-switch silence flush is still active (up to 4.8s safety cap)
      if (this.isDrainingRecordSession && wallMs < 4800) {
        this.drainTimerId = setTimeout(checkDrain, 110);
        return;
      }

      const ctx = this.audioCtx;
      if (!ctx || (ctx.state !== 'running' && ctx.state !== 'interrupted')) {
        this._stopDrainSilencePump();
        disconnectIdleTrackNodes();
        return;
      }

      const curCtxTime = ctx.currentTime || 0;
      const baseline = this._drainSilenceBaselineCtxTime || 0;
      const renderedSilenceSec = Math.max(0, curCtxTime - baseline);
      const neededSec = this._drainRequiredSilenceSec || requiredSilenceSec;

      // CRITICAL: Never suspend AudioContext on a wall-clock timeout while iOS CoreAudio has ctx.currentTime
      // stalled mid-route-switch! Wait until ctx.currentTime has ACTUALLY rendered neededSec of 0.0 silence.
      if (ctx.state === 'running' && renderedSilenceSec < neededSec && wallMs < 4800) {
        this._startDrainSilencePump();
        this.drainTimerId = setTimeout(checkDrain, 120);
        return;
      }

      this._stopDrainSilencePump();
      disconnectIdleTrackNodes();

      if (typeof window !== 'undefined' && window.zoomProfiler && typeof window.zoomProfiler.logDiag === 'function') {
        window.zoomProfiler.logDiag('AUDIO_DRAIN_COMPLETE', {
          reason,
          wallMs: Math.round(wallMs),
          renderedSilenceSec: Number(renderedSilenceSec.toFixed(3)),
          requiredSilenceSec: Number(neededSec.toFixed(3)),
          polls,
          ctxStateBeforeSuspend: ctx.state,
          ctxTime: Number(curCtxTime.toFixed(4))
        });
      }

      if (!this.isRecording && !this.isRecordingMode && !this.hasWarmCaptureLease && !this.isDialogSilencePlaying && !this.isDrainingRecordSession && (ctx.state === 'running' || ctx.state === 'interrupted')) {
        try {
          const p = ctx.suspend().catch(() => {}).finally(() => {
            if (this._inFlightSuspendPromise === p) {
              this._inFlightSuspendPromise = null;
            }
          });
          this._inFlightSuspendPromise = p;
        } catch (_) {}
      }
    };

    const initialWaitMs = Math.round(Math.max(420, Math.min(1100, requiredSilenceSec * 900)));
    this.drainTimerId = setTimeout(checkDrain, initialWaitMs);
  }

  /**
   * Snapshot Web Audio render clock vs hardware speaker output clock without double-counting outputLatency.
   * When getOutputTimestamp() reports a live hardware frame, renderAheadSec = ctx.currentTime - projectedCtxTime
   * directly measures the full WebAudio-to-hardware pipeline depth (including any CARingBuffer / PushPullFIFO bloat).
   */
  getOutputClockSnapshot() {
    const ctx = this.audioCtx;
    if (!ctx) {
      return {
        ctxTime: 0,
        projectedCtxTime: null,
        renderAheadSec: 0,
        baseLatSec: 0,
        outputLatSec: 0,
        totalLagSec: 0,
        hasTimestamp: false
      };
    }
    const ctxTime = Number(ctx.currentTime) || 0;
    const baseLat = (typeof ctx.baseLatency === 'number' && Number.isFinite(ctx.baseLatency) && ctx.baseLatency > 0) ? ctx.baseLatency : 0;
    const outLat = (typeof ctx.outputLatency === 'number' && Number.isFinite(ctx.outputLatency) && ctx.outputLatency > 0) ? ctx.outputLatency : 0;
    let hasTimestamp = false;
    let projectedCtxTime = null;
    let renderAheadSec = 0;

    if (typeof ctx.getOutputTimestamp === 'function') {
      try {
        const ts = ctx.getOutputTimestamp();
        if (ts && typeof ts.contextTime === 'number' && ts.contextTime > 0 && typeof ts.performanceTime === 'number' && ts.performanceTime > 0) {
          const nowPerf = performance.now();
          projectedCtxTime = Math.min(ctxTime, ts.contextTime + Math.max(0, (nowPerf - ts.performanceTime) / 1000));
          renderAheadSec = Math.max(0, Math.min(2.5, ctxTime - projectedCtxTime));
          hasTimestamp = true;
        }
      } catch (_) {}
    }

    const staticLatSec = Math.max(0, baseLat + outLat);
    const totalLagSec = Math.max(0, Math.min(2.0, Math.max(renderAheadSec, staticLatSec)));
    return {
      ctxTime,
      projectedCtxTime,
      renderAheadSec,
      baseLatSec: baseLat,
      outputLatSec: outLat,
      totalLagSec,
      hasTimestamp
    };
  }

  /**
   * Estimate current system + Bluetooth output pipeline latency in seconds using Web Audio APIs.
   * Used to keep visible playhead and countdown animations aligned to audible output and to size drain windows.
   */
  getEstimatedOutputLatencySec() {
    return this.getOutputClockSnapshot().totalLagSec;
  }

  /**
   * Smooth, strictly monotonic audible speaker time on the AudioContext timeline.
   * Drives time-critical countdown visuals (Matchbox sync animation) so visual beats coincide with heard sound
   * regardless of device output latency, Bluetooth profile, or WebAudio FIFO depth.
   */
  getAudibleContextTime() {
    const ctx = this.audioCtx;
    if (!ctx) return 0;
    const snap = this.getOutputClockSnapshot();
    if (this._smoothedOutputLagSec === null || !Number.isFinite(this._smoothedOutputLagSec)) {
      this._smoothedOutputLagSec = snap.totalLagSec;
    } else {
      const delta = snap.totalLagSec - this._smoothedOutputLagSec;
      const alpha = Math.abs(delta) > 0.12 ? 0.45 : 0.14;
      this._smoothedOutputLagSec += alpha * delta;
    }
    const rawAudible = Math.max(0, snap.ctxTime - this._smoothedOutputLagSec);
    if (rawAudible > this._lastAudibleCtxTime) {
      this._lastAudibleCtxTime = rawAudible;
    }
    return this._lastAudibleCtxTime;
  }

  async ensureContextRunning() {
    this.cancelPendingDrain();
    if (this._inFlightSuspendPromise) {
      try { await this._inFlightSuspendPromise; } catch (_) {}
    }
    const ctx = this.getOrCreateAudioContext();
    if (!ctx) return { ctx: null, wasAlreadyRunning: false };
    const wasAlreadyRunning = (ctx.state === 'running');
    if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
      try { await ctx.resume(); } catch (_) {}
      this.resetAudibleClockTracking();
    }
    return { ctx, wasAlreadyRunning };
  }

  /**
   * Emergency self-healing context recycle (preserving all loaded tracks and their context-independent AudioBuffers)
   * if an idle AudioContext ever accumulates severe internal ring-buffer bloat (>320ms excess beyond base+output latency).
   */
  async recycleAudioContextKeepTracks(reason = 'fifo_bloat') {
    if (this.isPlaying || this.isEditPreviewPlaying) return this.audioCtx;
    this.cancelPendingDrain();
    this.stopDialogSilenceLoop();
    this.stopAllSources(0);
    if (this._inFlightSuspendPromise) {
      try { await this._inFlightSuspendPromise; } catch (_) {}
    }
    if (this.audioCtx) {
      try { await this.audioCtx.close(); } catch (_) {}
    }
    this.audioCtx = null;
    this.masterGain = null;
    this.recMonitorBoostGain = null;
    this.recMonitorLimiter = null;
    this.masterAnalyser = null;
    this.dialogSilenceBuffer = null;
    this.dialogSilenceBufferSampleRate = 0;
    this.drainSilenceZeroBuffer = null;
    this.drainSilenceZeroSr = 0;
    this.silentBufferUnlocked = false;
    this.resetAudibleClockTracking();

    this.tracks.forEach((track) => {
      if (track) {
        track.gainNode = null;
        track.analyserNode = null;
        track.sourceNode = null;
        if (track.sourceNodes) track.sourceNodes.clear();
      }
    });

    const freshCtx = this.getOrCreateAudioContext();
    this.ensureAudioContextUnlocked();
    if (freshCtx && (freshCtx.state === 'suspended' || freshCtx.state === 'interrupted')) {
      try { await freshCtx.resume(); } catch (_) {}
    }
    if (typeof window !== 'undefined' && window.zoomProfiler && typeof window.zoomProfiler.logDiag === 'function') {
      window.zoomProfiler.logDiag('AUDIO_CTX_FIFO_HEALED', {
        reason,
        sampleRate: freshCtx ? freshCtx.sampleRate : null,
        state: freshCtx ? freshCtx.state : 'none'
      }, { level: 'warn', forcePersist: true });
    }
    return freshCtx;
  }

  /**
   * Single engine-owned pre-session gate for all timed Record & Practice sessions (from Setup Modal or Score Card).
   * Cancels drains, awaits any in-flight suspend, enters play-and-record, restores unity masterGain, verifies live
   * audio-clock advancement, heals bloated idle FIFOs if detected, and seeds the audible clock tracker.
   */
  async prepareForTimedSession(options = {}) {
    const hasWarmStream = Boolean(options && options.hasWarmStream);
    const allowContextHeal = options && options.allowContextHeal !== undefined ? Boolean(options.allowContextHeal) : !hasWarmStream;

    if (this.isEditPreviewPlaying) {
      this.stopEditPreviewLoop();
    }
    this.cancelPendingDrain();
    this.stopAllAuxSources();
    if (!this.isPlaying) {
      this.stopAllSources(0);
    }
    this.setCaptureSessionLease(true);
    this.isRecording = true;

    let { ctx, wasAlreadyRunning } = await this.ensureContextRunning();
    if (!ctx) return { ctx: null, wasAlreadyRunning: false, clockSnapshot: this.getOutputClockSnapshot() };

    this.ensureAudioContextUnlocked();
    if (this.masterGain) {
      try {
        this.masterGain.gain.cancelScheduledValues(0);
        this.masterGain.gain.value = this.masterVolume;
        if (ctx.state === 'running') {
          this.masterGain.gain.setValueAtTime(this.masterVolume, ctx.currentTime);
        }
      } catch (_) {}
    }

    // Verify hardware render clock advances cleanly across ~2 render quanta before scheduling deterministic count-in beats
    const t0Ctx = ctx.currentTime || 0;
    const t0Perf = performance.now();
    let polls = 0;
    while ((ctx.currentTime - t0Ctx) < 0.012 && (performance.now() - t0Perf) < 180) {
      polls++;
      if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
        try { await ctx.resume(); } catch (_) {}
      }
      await new Promise((r) => setTimeout(r, 10));
    }

    let snap = this.getOutputClockSnapshot();
    const maxExpectedAhead = Math.max(0.48, (snap.baseLatSec + snap.outputLatSec) + 0.32);
    if (allowContextHeal && !hasWarmStream && !this.isPlaying && snap.hasTimestamp && snap.renderAheadSec > maxExpectedAhead) {
      ctx = await this.recycleAudioContextKeepTracks(`render_ahead_${Math.round(snap.renderAheadSec * 1000)}ms`);
      wasAlreadyRunning = false;
      snap = this.getOutputClockSnapshot();
    }

    this._smoothedOutputLagSec = snap.totalLagSec;
    this._lastAudibleCtxTime = Math.max(0, snap.ctxTime - snap.totalLagSec);

    return { ctx, wasAlreadyRunning, clockWaitPolls: polls, clockSnapshot: snap };
  }

  /**
   * Exact Web Audio render-head position (ahead of audible output by output latency).
   * Used internally for chunk lookahead scheduling so audio buffers never underrun.
   */
  getRenderPlayheadPosition() {
    if (this.isPlaying && this.audioCtx) {
      const elapsed = Math.max(0, this.audioCtx.currentTime - this.playbackStartTime);
      return this.playbackStartOffset + elapsed;
    }
    return this.playheadPosition;
  }

  /**
   * Ensure WebKit / iOS CoreAudio WebAudio output routing and unity master gain are active after getUserMedia()
   * configures AVAudioSessionCategoryPlayAndRecord — without forcing a ~800ms ctx.suspend() + ctx.resume() stall
   * when AudioContext is already running in play-and-record mode.
   */
  async stabilizeOutputAfterCaptureInit() {
    const ctx = this.getOrCreateAudioContext();
    if (!ctx || this.isPlaying) return;
    this.setPlayAndRecordAudioSession();
    try {
      if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
        await ctx.resume();
      }
    } catch (_) {}
    this.applyRecordingMonitorRouting();
    if (this.masterGain) {
      try {
        this.masterGain.gain.cancelScheduledValues(0);
        this.masterGain.gain.value = this.masterVolume;
        if (ctx.state === 'running') {
          this.masterGain.gain.setValueAtTime(this.masterVolume, ctx.currentTime);
        }
      } catch (_) {}
    }
    this.updateAllGains();
  }

  initTouchUnlockListeners() {
    const unlockHandler = (evt) => {
      const targetEl = (evt && evt.target && typeof evt.target.closest === 'function') ? evt.target : null;
      if (!this.isRecording && !this.isRecordingMode && targetEl && targetEl.closest('#btnRecord')) {
        // Defer creating/resuming AudioContext until #btnRecord's click handler sets 'play-and-record'
        // so iOS CoreAudio never boots a 'playback' AudioUnit on touchstart 45ms before reconfiguring to 'play-and-record'.
        return;
      }
      if (this.isRecording || this.isRecordingMode) {
        this.setPlayAndRecordAudioSession();
      } else {
        this.setPlaybackAudioSession();
      }
      // Once the initial WebKit gesture unlock has succeeded, do NOT resume a stopped/suspended AudioContext
      // on casual pointer/seek touches — prevents waking CoreAudio outside explicit play/record actions.
      if (!this.silentBufferUnlocked || this.isPlaying || this.isRecording || this.isRecordingMode) {
        this.ensureAudioContextUnlocked();
      }
    };

    ['touchstart', 'touchend', 'pointerdown', 'mousedown', 'click', 'keydown'].forEach(evt => {
      window.addEventListener(evt, unlockHandler, { capture: true, passive: true });
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        if (this.isRecording || this.isRecordingMode) {
          this.setPlayAndRecordAudioSession();
        } else {
          this.setPlaybackAudioSession();
        }
        if (this.audioCtx && (this.isPlaying || this.isRecording || this.isDialogSilencePlaying)) {
          if (this.audioCtx.state === 'suspended' || this.audioCtx.state === 'interrupted') {
            this.audioCtx.resume().catch(() => {});
          }
        }
      }
    });
  }

  /**
   * Platform-tuned AudioContext buffer headroom (seconds):
   * - Android: 55ms (~20 WebAudio 128-frame quanta in Chromium's PushPullFIFO) to absorb big.LITTLE CPU governor dips
   * - iOS/iPadOS: 30ms (~10-11 quanta, up from 2.67ms 'interactive') for extra headroom on older iPhones/iPads
   * - Desktop: 25ms (~1024 frames) for glitch-free multitrack mixing
   */
  getTargetAudioLatencyHint() {
    if (this.isAndroidPlatform) return 0.055;
    if (this.isIOSPlatform) return 0.030;
    return 0.025;
  }

  /**
   * Future schedule lead-in (seconds) when starting/seeking multitrack playback so every track's
   * AudioBufferSourceNode.start(when, offset) locks onto the exact same future hardware sample frame.
   */
  getPlaybackScheduleLeadSec() {
    if (this.isAndroidPlatform) return 0.045;
    if (this.isIOSPlatform) return 0.028;
    return 0.020;
  }

  /**
   * Zero-allocation stream health probe: measures WebAudio output FIFO cushion via getOutputTimestamp(),
   * minimum decoded chunk lookahead across active tracks, and main-thread rAF frame gap.
   */
  sampleStreamHealthTick(rafGapMs = 0) {
    if (
      typeof window === 'undefined' ||
      !window.zoomProfiler ||
      typeof window.zoomProfiler.isRealtimeTracing !== 'function' ||
      !window.zoomProfiler.isRealtimeTracing() ||
      typeof window.zoomProfiler.recordOutputTick !== 'function'
    ) return;
    const ctx = this.audioCtx;
    if (!ctx || ctx.state !== 'running') return;

    const nowPerf = performance.now();
    let cushionMs = -1;
    if (typeof ctx.getOutputTimestamp === 'function') {
      try {
        const ts = ctx.getOutputTimestamp();
        if (ts && typeof ts.contextTime === 'number' && ts.contextTime > 0 && typeof ts.performanceTime === 'number' && ts.performanceTime > 0) {
          const projectedCtx = ts.contextTime + Math.max(0, (nowPerf - ts.performanceTime) / 1000);
          cushionMs = Math.max(0, (ctx.currentTime - projectedCtx) * 1000);
        }
      } catch (_) {}
    }

    let minLookaheadSec = -1;
    if (this.isPlaying && this.tracks && this.tracks.length > 0) {
      const renderPos = this.getRenderPlayheadPosition();
      const states = this.state ? this.state.tracksState : null;
      let hasAnySolo = false;
      if (states) {
        for (let i = 0; i < states.length; i++) {
          if (states[i] && states[i].solo) { hasAnySolo = true; break; }
        }
      }
      for (let i = 0; i < this.tracks.length; i++) {
        const trk = this.tracks[i];
        if (!trk || !trk.chunks || trk.chunks.length === 0) continue;
        const st = states && states[i] ? states[i] : null;
        if (st && (st.mute || (hasAnySolo && !st.solo))) continue;
        const trkEnd = (trk.offset || 0) + (trk.duration || 0);
        if (renderPos >= trkEnd - 0.02) continue;
        const rel = Math.max(0, renderPos - (trk.offset || 0));
        const curIdx = this.getTrackChunkIndexAtTime(trk, rel);
        let contiguousEndRel = rel;
        let foundDecoded = false;
        for (let k = curIdx; k < trk.chunks.length; k++) {
          const c = trk.chunks[k];
          if (c && c.status === 'decoded' && c.buffer) {
            contiguousEndRel = c.startTime + c.duration;
            foundDecoded = true;
          } else {
            break;
          }
        }
        if (!foundDecoded) {
          minLookaheadSec = 0;
          break;
        }
        const ahead = (contiguousEndRel >= (trk.duration || 0) - 0.05) ? 999 : Math.max(0, contiguousEndRel - rel);
        if (minLookaheadSec < 0 || ahead < minLookaheadSec) {
          minLookaheadSec = ahead;
        }
      }
    }

    const modeFlag = (this.isPlaying ? 1 : 0) | (this.isRecording ? 2 : 0);
    if (modeFlag === 0) return;
    window.zoomProfiler.recordOutputTick(nowPerf, ctx.currentTime, cushionMs, rafGapMs, minLookaheadSec, modeFlag);
  }

  /**
   * Lazily instantiate and unlock the master AudioContext inside a user gesture
   */
  getOrCreateAudioContext() {
    if (!this.audioCtx) {
      const AudioCtxClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtxClass) {
        console.error('Web Audio API is not supported in this browser.');
        return null;
      }
      const targetLatencyHint = this.getTargetAudioLatencyHint();
      let appliedHint = targetLatencyHint;
      try {
        this.audioCtx = new AudioCtxClass({ latencyHint: targetLatencyHint });
      } catch (_) {
        const categoryFallback = this.isAndroidPlatform ? 'playback' : 'balanced';
        appliedHint = categoryFallback;
        try {
          this.audioCtx = new AudioCtxClass({ latencyHint: categoryFallback });
        } catch (__) {
          appliedHint = 'default';
          try {
            this.audioCtx = new AudioCtxClass();
          } catch (___) {
            this.audioCtx = null;
          }
        }
      }

      if (this.audioCtx) {
        const ctxRef = this.audioCtx;
        if (typeof window !== 'undefined' && window.zoomProfiler && window.zoomProfiler.logDiag) {
          window.zoomProfiler.logDiag('AUDIO_CTX_CREATED', {
            state: ctxRef.state,
            sampleRate: ctxRef.sampleRate,
            requestedLatencyHint: appliedHint,
            baseLatency: typeof ctxRef.baseLatency === 'number' ? Number(ctxRef.baseLatency.toFixed(5)) : null,
            outputLatency: typeof ctxRef.outputLatency === 'number' ? Number(ctxRef.outputLatency.toFixed(5)) : null,
            destChannelCount: ctxRef.destination ? ctxRef.destination.channelCount : null,
            destMaxChannelCount: ctxRef.destination ? ctxRef.destination.maxChannelCount : null,
            destChannelCountMode: ctxRef.destination ? ctxRef.destination.channelCountMode : null
          }, {
            stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_AUDIO_CTX_INIT : undefined,
            extraData: ctxRef.sampleRate || 0
          });
        }
        ctxRef.addEventListener('statechange', () => {
          if (typeof window !== 'undefined' && window.zoomProfiler && window.zoomProfiler.logDiag) {
            const stateCode = ctxRef.state === 'running' ? 1 : ctxRef.state === 'suspended' ? 2 : ctxRef.state === 'interrupted' ? 3 : 4;
            window.zoomProfiler.logDiag('AUDIO_CTX_STATECHANGE', {
              state: ctxRef.state,
              currentTime: Number((ctxRef.currentTime || 0).toFixed(4)),
              sampleRate: ctxRef.sampleRate,
              destChannelCount: ctxRef.destination ? ctxRef.destination.channelCount : null,
              destMaxChannelCount: ctxRef.destination ? ctxRef.destination.maxChannelCount : null,
              isRecording: this.isRecording,
              isRecordingMode: this.isRecordingMode,
              isPlaying: this.isPlaying
            }, {
              level: ctxRef.state === 'interrupted' ? 'warn' : 'info',
              stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_AUDIO_CTX_STATE : undefined,
              extraData: stateCode,
              forcePersist: this.isRecording || this.isRecordingMode
            });
          }
          this.emit('audio_context_statechange', {
            state: ctxRef.state,
            currentTime: Number((ctxRef.currentTime || 0).toFixed(4))
          });
          if (
            (this.isRecording || (this.isDialogSilencePlaying && (this.isRecordingMode || this.isRecording))) &&
            (ctxRef.state === 'suspended' || ctxRef.state === 'interrupted') &&
            (typeof document === 'undefined' || document.visibilityState === 'visible')
          ) {
            ctxRef.resume().catch(() => {});
          }
        });
      }

      this.masterGain = this.audioCtx.createGain();
      this.masterGain.gain.value = this.masterVolume;

      this.recMonitorBoostGain = this.audioCtx.createGain();
      this.recMonitorBoostGain.gain.value = 1.0;

      if (typeof this.audioCtx.createDynamicsCompressor === 'function') {
        this.recMonitorLimiter = this.audioCtx.createDynamicsCompressor();
        try {
          const t0 = this.audioCtx.currentTime || 0;
          this.recMonitorLimiter.threshold.setValueAtTime(-1.5, t0);
          this.recMonitorLimiter.knee.setValueAtTime(3.0, t0);
          this.recMonitorLimiter.ratio.setValueAtTime(20.0, t0);
          this.recMonitorLimiter.attack.setValueAtTime(0.001, t0);
          this.recMonitorLimiter.release.setValueAtTime(0.060, t0);
        } catch (_) {}
      }

      this.masterAnalyser = this.audioCtx.createAnalyser();
      this.masterAnalyser.fftSize = 128;
      this.masterAnalyser.smoothingTimeConstant = 0.8;

      // Apply clean output routing (bit-exact direct to destination unless iOS PlayAndRecord makeup is active)
      this.masterGain.connect(this.masterAnalyser);
      this.applyRecordingMonitorRouting();

      // Connect any existing tracks to the new audio graph
      this.reconnectAllTrackNodes();
    }

    return this.audioCtx;
  }

  /**
   * Wire masterGain either directly to destination (bit-exact 1.0 unity in normal playback & USB interfaces)
   * or through the limiter-protected makeup stage on iOS non-USB routes during recording (counteracting
   * WebKit's hardcoded AVAudioSessionModeVideoChat attenuation in MediaSessionManagerCocoa).
   */
  applyRecordingMonitorRouting() {
    if (!this.audioCtx || !this.masterGain) return;
    try { this.masterGain.disconnect(); } catch (_) {}
    if (this.masterAnalyser) {
      try { this.masterGain.connect(this.masterAnalyser); } catch (_) {}
    }
    if (this.recMonitorBoostGain) {
      try { this.recMonitorBoostGain.disconnect(); } catch (_) {}
    }
    if (this.recMonitorLimiter) {
      try { this.recMonitorLimiter.disconnect(); } catch (_) {}
    }

    if (this.recMonitorCompensationActive && this.recMonitorBoostGain) {
      this.recMonitorBoostGain.gain.value = this.recMonitorMakeupLinear;
      this.masterGain.connect(this.recMonitorBoostGain);
      if (this.recMonitorLimiter) {
        this.recMonitorBoostGain.connect(this.recMonitorLimiter);
        this.recMonitorLimiter.connect(this.audioCtx.destination);
      } else {
        this.recMonitorBoostGain.connect(this.audioCtx.destination);
      }
    } else {
      if (this.recMonitorBoostGain) {
        this.recMonitorBoostGain.gain.value = 1.0;
      }
      this.masterGain.connect(this.audioCtx.destination);
    }
  }

  setRecordingMonitorCompensation(enabled) {
    const next = Boolean(enabled);
    if (this.recMonitorCompensationActive === next) return;
    this.recMonitorCompensationActive = next;
    this.applyRecordingMonitorRouting();
  }

  /**
   * Create and cache a 2-second silent AudioBuffer (-140 dBFS alternating sub-LSB dither so
   * CoreAudio / Bluetooth output hardware never power-gates the stream, while remaining 100%
   * inaudible with zero acoustic bleed into beat/peak detection).
   */
  getOrCreateDialogSilenceBuffer() {
    const ctx = this.getOrCreateAudioContext();
    if (!ctx) return null;
    const sr = ctx.sampleRate || 44100;
    if (this.dialogSilenceBuffer && this.dialogSilenceBufferSampleRate === sr) {
      return this.dialogSilenceBuffer;
    }

    const frames = Math.max(1, Math.round(sr * 2.0));
    const buf = ctx.createBuffer(1, frames, sr);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < frames; i++) {
      ch[i] = (i & 1) ? 1e-7 : -1e-7;
    }

    this.dialogSilenceBuffer = buf;
    this.dialogSilenceBufferSampleRate = sr;
    return buf;
  }

  /**
   * Continuously play silence in a loop through NANOdaw's main masterGain bus while the
   * Record dialog is open (on either Audio Record or Metronome Track tab).
   * Keeps AudioContext + PlayAndRecord output pipeline active so iOS users can adjust
   * record-time playback volume in the dialog and avoids cold-starting the engine on Record.
   */
  startDialogSilenceLoop() {
    this.cancelPendingDrain();
    const ctx = this.getOrCreateAudioContext();
    if (!ctx || !this.masterGain) return false;

    this.ensureAudioContextUnlocked();
    if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
      ctx.resume().catch(() => {});
    }

    if (!this.isPlaying && this.masterGain) {
      try {
        this.masterGain.gain.cancelScheduledValues(0);
        this.masterGain.gain.value = this.masterVolume;
        if (ctx.state === 'running') {
          this.masterGain.gain.setValueAtTime(this.masterVolume, ctx.currentTime);
        }
      } catch (_) {}
    }

    if (this.isDialogSilencePlaying && this.dialogSilenceSource && this.dialogSilenceGain) {
      return true;
    }

    this.stopDialogSilenceLoop();

    const silenceBuf = this.getOrCreateDialogSilenceBuffer();
    if (!silenceBuf) return false;

    const gainNode = ctx.createGain();
    gainNode.gain.value = 1.0;
    gainNode.connect(this.masterGain);

    const src = ctx.createBufferSource();
    src.buffer = silenceBuf;
    src.loop = true;
    src.connect(gainNode);
    try {
      src.start(0);
    } catch (_) {
      try { gainNode.disconnect(); } catch (__) {}
      return false;
    }

    this.dialogSilenceSource = src;
    this.dialogSilenceGain = gainNode;
    this.isDialogSilencePlaying = true;
    return true;
  }

  /**
   * Stop the Record-dialog silent loop cleanly without suspending AudioContext.
   */
  stopDialogSilenceLoop() {
    this.isDialogSilencePlaying = false;
    if (this.dialogSilenceSource) {
      try { this.dialogSilenceSource.stop(0); } catch (_) {}
      try { this.dialogSilenceSource.disconnect(); } catch (_) {}
      this.dialogSilenceSource = null;
    }
    if (this.dialogSilenceGain) {
      try { this.dialogSilenceGain.disconnect(); } catch (_) {}
      this.dialogSilenceGain = null;
    }
  }

  /**
   * Give NANOdaw's main AudioEngine output pipeline ~150ms of active silent breathing room
   * via masterGain during the state transition into real recording.
   */
  async primeEngineForRecording(durationMs = 150) {
    const ctx = this.getOrCreateAudioContext();
    if (!ctx || !this.masterGain) return;

    this.ensureAudioContextUnlocked();
    if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
      try {
        await ctx.resume();
      } catch (_) {}
    }

    const durSec = Math.max(0.02, durationMs / 1000);
    const sr = ctx.sampleRate || 44100;
    const frames = Math.max(1, Math.round(sr * durSec));
    const buf = ctx.createBuffer(1, frames, sr);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < frames; i++) {
      ch[i] = (i & 1) ? 1e-7 : -1e-7;
    }

    const primeGain = ctx.createGain();
    primeGain.gain.value = 1.0;
    primeGain.connect(this.masterGain);

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(primeGain);
    try {
      src.start(0);
    } catch (_) {
      try { primeGain.disconnect(); } catch (__) {}
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, Math.round(durSec * 1000)));
    try { src.stop(0); } catch (_) {}
    try { src.disconnect(); } catch (_) {}
    try { primeGain.disconnect(); } catch (_) {}
  }

  getMonitorOutputNode() {
    const ctx = this.getOrCreateAudioContext();
    if (!ctx) return null;
    if (this.recMonitorCompensationActive && this.recMonitorBoostGain) {
      return this.recMonitorBoostGain;
    }
    return ctx.destination;
  }

  ensureAudioContextUnlocked() {
    const ctx = this.getOrCreateAudioContext();
    if (!ctx) return;

    if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
      ctx.resume().catch(() => {});
    }

    // Play micro 1-sample silent buffer directly to destination to activate iOS WebKit audio pipeline
    if (!this.silentBufferUnlocked) {
      try {
        const buffer = ctx.createBuffer(1, 1, 22050);
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(ctx.destination);
        source.start(0);
        this.silentBufferUnlocked = true;
      } catch (e) {}
    }
  }

  reconnectAllTrackNodes() {
    if (!this.audioCtx || !this.masterGain) return;

    this.tracks.forEach((track, index) => {
      if (!track) return;

      if (!track.gainNode) {
        const gainNode = this.audioCtx.createGain();
        const trackState = this.state.tracksState[index] || { volume: 1.0, mute: false, solo: false };
        gainNode.gain.value = typeof trackState.volume === 'number' ? trackState.volume : 1.0;

        const analyserNode = this.audioCtx.createAnalyser();
        analyserNode.fftSize = 64;
        analyserNode.smoothingTimeConstant = 0.6;

        // Direct parallel connection
        gainNode.connect(this.masterGain);
        gainNode.connect(analyserNode);

        track.gainNode = gainNode;
        track.analyserNode = analyserNode;
      }
    });

    this.updateAllGains();
  }

  on(event, callback) {
    if (!this.eventListeners.has(event)) {
      this.eventListeners.set(event, new Set());
    }
    this.eventListeners.get(event).add(callback);
    return () => this.eventListeners.get(event).delete(callback);
  }

  emit(event, data) {
    if (this.eventListeners.has(event)) {
      this.eventListeners.get(event).forEach(cb => cb(data));
    }
  }

  _logIoDiag(stage, detail = {}, level = 'info', stepKey = 'FILE_LOAD') {
    if (typeof window !== 'undefined' && window.zoomProfiler) {
      const steps = window.PROFILER_STEP || {};
      const ops = window.PROFILER_OP || {};
      const opts = {
        level,
        opType: ops.PROJECT || 7,
        stepId: steps[stepKey] || steps.FILE_LOAD
      };
      if (window.zoomProfiler.activeFileOp && typeof window.zoomProfiler.stageFileOp === 'function') {
        window.zoomProfiler.stageFileOp(stage, detail, opts);
      } else if (typeof window.zoomProfiler.logDiag === 'function') {
        window.zoomProfiler.logDiag(stage, detail, opts);
      }
    }
  }

  /**
   * Decode an ArrayBuffer without requiring an active output AudioContext.
   * Preserves native sampleRate for pre-gesture OfflineAudioContext decodes and automatically falls back
   * to self-hosted libflac WASM when decoding 16/24-bit FLAC on environments without native FLAC support.
   */
  decodeAudio(arrayBuffer, options = {}) {
    const u8 = new Uint8Array(arrayBuffer);
    const isFlac = u8.length >= 4 && u8[0] === 0x66 && u8[1] === 0x4C && u8[2] === 0x61 && u8[3] === 0x43;
    let detectedSr = null;
    if (typeof window !== 'undefined' && window.FlacCodec && typeof window.FlacCodec.detectAudioFormatInfo === 'function') {
      const info = window.FlacCodec.detectAudioFormatInfo(u8);
      if (info && info.sampleRate > 0) detectedSr = info.sampleRate;
    }

    const tryFlacWasmFallback = (origErr) => {
      if (isFlac && !options.detachInput && typeof window !== 'undefined' && window.FlacCodec && typeof window.FlacCodec.decodeFlacToAudioBuffer === 'function') {
        this._logIoDiag('DECODE_AUDIO_FLAC_WASM_FALLBACK', {
          byteLength: u8.byteLength,
          detectedSr,
          reason: origErr && origErr.message ? origErr.message : String(origErr || 'native_decode_failed')
        }, 'info', 'AUDIO_DECODE');
        return window.FlacCodec.decodeFlacToAudioBuffer(u8, this.audioCtx);
      }
      return Promise.reject(origErr || new Error('decodeAudioData failed'));
    };

    return new Promise((resolve, reject) => {
      const OfflineCtx = typeof window !== 'undefined' ? (window.OfflineAudioContext || window.webkitOfflineAudioContext) : undefined;
      const AudioCtxClass = typeof window !== 'undefined' ? (window.AudioContext || window.webkitAudioContext) : undefined;
      const fallbackSr = detectedSr || 48000;

      const decodeCtx = this.audioCtx || (OfflineCtx ? new OfflineCtx(1, 1, fallbackSr) : (AudioCtxClass ? new AudioCtxClass() : null));
      if (!decodeCtx || typeof decodeCtx.decodeAudioData !== 'function') {
        tryFlacWasmFallback(new Error('Audio decoder not available')).then(resolve, reject);
        return;
      }

      // Avoid duplicating large video ArrayBuffers in RAM when caller specifies detachInput: true
      const bufferForDecode = (options && options.detachInput && !isFlac) ? arrayBuffer : arrayBuffer.slice(0);
      let isSettled = false;
      const timeoutMs = (options && options.timeoutMs) || 12000;
      const watchdog = setTimeout(() => {
        if (!isSettled) {
          this._logIoDiag('DECODE_AUDIO_WATCHDOG_TIMEOUT', {
            timeoutMs,
            byteLength: u8.byteLength,
            isFlac,
            detectedSr,
            ctxType: decodeCtx === this.audioCtx ? 'AudioContext' : 'OfflineAudioContext',
            ctxState: decodeCtx.state || 'unknown'
          }, 'warn', 'AUDIO_DECODE');
          onError(new Error(`Browser audio decoder timed out after ${Math.round(timeoutMs / 1000)}s`));
        }
      }, timeoutMs);

      const onSuccess = (decoded) => {
        if (!isSettled) {
          isSettled = true;
          clearTimeout(watchdog);
          resolve(decoded);
        }
      };

      const onError = (err) => {
        if (!isSettled) {
          isSettled = true;
          clearTimeout(watchdog);
          tryFlacWasmFallback(err).then(resolve, reject);
        }
      };

      try {
        const promise = decodeCtx.decodeAudioData(bufferForDecode, onSuccess, onError);
        if (promise && typeof promise.then === 'function') {
          promise.then(onSuccess).catch(onError);
        }
      } catch (e) {
        onError(e);
      }
    });
  }

  _isVideoPathOrMime(pathOrUrl, mimeType = '') {
    if (mimeType && /^video\//i.test(String(mimeType).trim())) return true;
    const clean = String(pathOrUrl || '').split('?')[0].split('#')[0].toLowerCase();
    return /\.(?:mp4|mov|m4v|webm|mkv|avi|3gp|ogv|mts|m2ts)$/i.test(clean);
  }

  _isLikelyMp3Stream(bytes, formatHint = null) {
    if (formatHint === 'mp3') return true;
    if (formatHint && formatHint !== 'mp3') return false;
    if (!bytes || bytes.length < 4) return false;
    // Exclude RIFF (WAV), fLaC, OggS, FORM (AIFF), EBML (WebM/MKV), and ISO-BMFF ('ftyp' at offset 4)
    if (
      (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) ||
      (bytes[0] === 0x66 && bytes[1] === 0x4C && bytes[2] === 0x61 && bytes[3] === 0x43) ||
      (bytes[0] === 0x4F && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) ||
      (bytes[0] === 0x46 && bytes[1] === 0x4F && bytes[2] === 0x52 && bytes[3] === 0x4D) ||
      (bytes[0] === 0x1A && bytes[1] === 0x45 && bytes[2] === 0xDF && bytes[3] === 0xA3) ||
      (bytes.length >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70)
    ) {
      return false;
    }
    // ID3v2 header
    if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return true;
    // MPEG audio frame sync (exclude ADTS AAC where layer bits (b1 & 0x06) === 0)
    if (bytes[0] === 0xFF && (bytes[1] & 0xE0) === 0xE0 && (bytes[1] & 0x06) !== 0x00) {
      return true;
    }
    return false;
  }

  _inferAudioFormatFromPath(pathOrUrl) {
    const clean = String(pathOrUrl || '').split('?')[0].split('#')[0].toLowerCase();
    if (clean.endsWith('.flac')) return 'flac';
    if (clean.endsWith('.mp3')) return 'mp3';
    if (clean.endsWith('.wav')) return 'wav';
    return null;
  }

  /**
   * Mark a track's PCM samples as modified by a destructive waveform edit so subsequent bundle exports re-encode it.
   */
  markTrackWaveformDirty(trackIndex) {
    const track = this.tracks[trackIndex];
    if (!track) return;
    track.waveformDirty = true;
    track.sourceBytes = null;
    if (this.state && typeof this.state.markUnsavedEdit === 'function') {
      this.state.markUnsavedEdit('waveform_edited');
    }
  }

  /**
   * Load project tracks using fixed 20-second streaming blocks, minimp3.wasm, and optional preloaded bundle assets
   */
  async loadProjectTracks(project, baseUrl, preloadedAssetsByIndex = null) {
    const wasPlaying = this.isPlaying;
    if (this.isEditPreviewPlaying) {
      this.stopEditPreviewLoop();
    }
    this.cancelPendingDrain();
    this.isPlaying = false;
    this.playbackEpoch++;
    this.resetLiveRecordingHorizon();
    this.stopAllSources();
    this.stopPlayheadTracker();
    if (Array.isArray(this.tracks)) {
      this.tracks.forEach((oldTrack) => {
        if (!oldTrack) return;
        oldTrack._deleted = true;
        if (oldTrack.gainNode) {
          try { oldTrack.gainNode.disconnect(); } catch (_) {}
          oldTrack.gainNode = null;
        }
        if (oldTrack.analyserNode) {
          try { oldTrack.analyserNode.disconnect(); } catch (_) {}
          oldTrack.analyserNode = null;
        }
      });
    }
    this.tracks = [];
    if (wasPlaying) {
      this.emit('playback_stopped', { time: 0 });
    }
    const targetPlayhead = (this.state && this.state.currentTime > 0) ? this.state.currentTime : 0;

    // Ensure minimp3 WebAssembly decoder is initialized
    if (window.mp3Decoder) {
      try {
        await window.mp3Decoder.init();
      } catch (e) {
        console.warn('WASM MP3 Decoder init warning:', e);
      }
    }

    const rawTracks = project.tracks || [];
    const defaultDuration = (this.state && this.state.getProjectDuration) ? this.state.getProjectDuration() : 266.0;
    const CHUNK_DURATION = 20.0;

    this._logIoDiag('TRACKS_LOAD_INIT', {
      title: project.title || 'Untitled',
      trackCount: rawTracks.length,
      preloadedCount: (preloadedAssetsByIndex && typeof preloadedAssetsByIndex.size === 'number') ? preloadedAssetsByIndex.size : 0,
      targetPlayhead: Number(targetPlayhead.toFixed(3))
    }, 'info', 'FILE_LOAD');

    // 1. Immediately instantiate all track structures & 20s chunk blocks
    for (let index = 0; index < rawTracks.length; index++) {
      const t = rawTracks[index];
      const trackId = t.trackId || (this.state && this.state._makeShortId ? this.state._makeShortId(4) : Math.random().toString(36).slice(2, 6));
      t.trackId = trackId;

      const preloaded = (preloadedAssetsByIndex && typeof preloadedAssetsByIndex.get === 'function')
        ? preloadedAssetsByIndex.get(index)
        : null;
      const preloadedBytes = preloaded && preloaded.bytes ? preloaded.bytes : null;

      let resolvedUrl = t.url || '';
      if (!preloadedBytes && resolvedUrl) {
        try {
          resolvedUrl = new URL(t.url, baseUrl).href;
        } catch (e) {
          resolvedUrl = t.url;
        }
      }

      const isVideoSource = Boolean(
        t.isVideoSource ||
        (preloaded && preloaded.isVideoSource) ||
        this._isVideoPathOrMime(preloaded ? preloaded.filename : resolvedUrl)
      );

      let detectedInfo = null;
      if (!isVideoSource && preloadedBytes && typeof window !== 'undefined' && window.FlacCodec && typeof window.FlacCodec.detectAudioFormatInfo === 'function') {
        detectedInfo = window.FlacCodec.detectAudioFormatInfo(preloadedBytes);
      }

      const offset = Number(t.offset) || 0;
      let explicitDur = (typeof t.duration === 'number' && t.duration > 0) ? t.duration : null;
      if (!explicitDur && detectedInfo && typeof detectedInfo.duration === 'number' && detectedInfo.duration > 0) {
        explicitDur = detectedInfo.duration;
      }
      const hasExplicitDuration = Boolean(explicitDur && explicitDur > 0);
      const trackDuration = Math.max(0.05, hasExplicitDuration ? explicitDur : defaultDuration);
      const numChunks = Math.max(1, Math.ceil(trackDuration / CHUNK_DURATION));
      const chunks = [];

      for (let k = 0; k < numChunks; k++) {
        chunks.push({
          index: k,
          startTime: k * CHUNK_DURATION,
          duration: Math.min(CHUNK_DURATION, trackDuration - k * CHUNK_DURATION),
          status: 'undecoded', // 'undecoded' | 'loading' | 'decoded' | 'error'
          buffer: null,
          minPeaks: null,
          maxPeaks: null,
          totalPoints: 0
        });
      }

      const sourceFormat = (detectedInfo && detectedInfo.format) ||
        (preloaded && preloaded.format) ||
        t.format ||
        this._inferAudioFormatFromPath(preloaded ? preloaded.filename : resolvedUrl);
      const sourceBitDepth = (detectedInfo && detectedInfo.bitDepth) ||
        (preloaded && preloaded.bitDepth) ||
        (typeof t.bitDepth === 'number' ? t.bitDepth : null);

      // For video sources, never retain compressed video bytes in the project — treat extracted audio strictly as PCM samples
      const retainPreloadedSource = Boolean(preloadedBytes && !isVideoSource && (sourceFormat === 'mp3' || sourceFormat === 'flac'));

      const trackData = {
        index,
        trackId,
        name: t.name || `Track ${index + 1}`,
        url: isVideoSource ? '' : resolvedUrl,
        offset,
        duration: trackDuration,
        hasExplicitDuration,
        durationDetected: Boolean(detectedInfo && detectedInfo.duration > 0),
        chunks,
        loader: new TrackDataLoader(index, resolvedUrl, this, preloadedBytes),
        mp3Decoder: isVideoSource ? null : new Mp3BlockDecoder(),
        fullAudioBuffer: null,
        fullAudioPromise: null,
        sourceBytes: retainPreloadedSource ? preloadedBytes : null,
        sourceFormat: retainPreloadedSource ? (sourceFormat || null) : null,
        sourceBitDepth: retainPreloadedSource ? (sourceBitDepth || null) : null,
        isVideoSource,
        waveformDirty: isVideoSource || Boolean(preloadedBytes && !retainPreloadedSource),
        sourceNodes: new Map(),
        gainNode: null,
        analyserNode: null,
        sourceNode: null,
        color: t.color || '#00f2fe',
        ...((t.isMetronome || t.isGeneratedMetronome) ? {
          isMetronome: true,
          isGeneratedMetronome: true,
          tempo: t.tempo,
          ...(t.beatsPerMeasure ? { beatsPerMeasure: t.beatsPerMeasure } : {})
        } : {})
      };

      this.tracks[index] = trackData;
    }

    // Connect nodes if AudioContext is already active
    this.reconnectAllTrackNodes();

    // Default loop region
    const totalDuration = this.getTotalDuration();
    this.loopStart = 0;
    this.loopEnd = totalDuration;

    // 2. Immediately emit tracks_initialized so UI shell renders in <50ms!
    this.emit('tracks_initialized', { tracks: this.tracks, totalDuration });

    // Restore initial playhead position
    if (targetPlayhead > 0) {
      this.seek(targetPlayhead);
    } else {
      this.playheadPosition = 0;
      this.emit('time_update', { time: 0 });
    }

    // 3. Start progressive chunk streaming and decoding in background
    this.startBackgroundChunkStreaming(targetPlayhead);

    return this.tracks;
  }

  /**
   * Background loader: decodes initial chunk across all tracks in parallel, then streams rest
   */
  async startBackgroundChunkStreaming(initialPlayhead = 0) {
    const streamT0 = performance.now();
    const CHUNK_DURATION = 20.0;
    const targetChunkIdx = Math.floor(initialPlayhead / CHUNK_DURATION);

    // Phase 1: Concurrently decode Chunk 0 (or target chunk) for ALL tracks!
    const initialPromises = this.tracks.map(t => {
      const k = (targetChunkIdx < t.chunks.length) ? targetChunkIdx : 0;
      return this.decodeTrackChunk(t.index, k);
    });
    await Promise.all(initialPromises);

    if (this.tracks.length > 0) {
      this._logIoDiag('TRACKS_INITIAL_CHUNKS_READY', {
        trackCount: this.tracks.length,
        initialChunkIdx: targetChunkIdx,
        elapsedMs: Number((performance.now() - streamT0).toFixed(1))
      }, 'info', 'AUDIO_DECODE');
    }

    this.emit('initial_playback_ready', { time: initialPlayhead });

    // Phase 2: Stream remaining chunks progressively across tracks (deferring non-urgent main-thread WASM decodes
    // while recording or playing with >= 35s already buffered ahead to avoid mobile CPU/GC contention)
    const maxChunks = Math.max(0, ...this.tracks.map(t => t.chunks ? t.chunks.length : 0));
    for (let k = 0; k < maxChunks; k++) {
      for (let t of this.tracks) {
        while (t.chunks && t.chunks[k] && t.chunks[k].status === 'undecoded') {
          if (this.isRecording || this.isPlaying) {
            const renderPos = this.getRenderPlayheadPosition();
            const chunkTimelineStart = (t.offset || 0) + t.chunks[k].startTime;
            if (this.isRecording && !this.isPlaying) {
              await new Promise(r => setTimeout(r, 220));
              continue;
            }
            if (chunkTimelineStart - renderPos > 35.0) {
              await new Promise(r => setTimeout(r, 200));
              continue;
            }
          }
          await this.decodeTrackChunk(t.index, k);
          await new Promise(r => setTimeout(r, (this.isPlaying || this.isRecording) ? 28 : 10));
          break;
        }
      }
    }

    if (this.tracks.length > 0) {
      this._logIoDiag('TRACKS_ALL_CHUNKS_DECODED', {
        trackCount: this.tracks.length,
        totalElapsedMs: Number((performance.now() - streamT0).toFixed(1))
      }, 'info', 'AUDIO_DECODE');
    }

    this.emit('all_chunks_completed');
  }

  /**
   * Compute waveform peaks from Float32Array channel data
   */
  computePeaks(channelData, duration, pointsPerSec = 80) {
    const totalPoints = Math.max(10, Math.floor(duration * pointsPerSec));
    const samplesPerPoint = Math.max(1, Math.floor(channelData.length / totalPoints));
    const minPeaks = new Float32Array(totalPoints);
    const maxPeaks = new Float32Array(totalPoints);

    for (let p = 0; p < totalPoints; p++) {
      let min = 1.0;
      let max = -1.0;
      const start = p * samplesPerPoint;
      const end = Math.min((p + 1) * samplesPerPoint, channelData.length);
      for (let s = start; s < end; s += 4) {
        const val = channelData[s];
        if (val < min) min = val;
        if (val > max) max = val;
      }
      minPeaks[p] = min === 1.0 ? 0 : min;
      maxPeaks[p] = max === -1.0 ? 0 : max;
    }
    return { minPeaks, maxPeaks, totalPoints };
  }

  /**
   * Compute waveform peaks across ALL channels of an AudioBuffer slice (so Right-only stereo signals render properly)
   */
  computeBufferSlicePeaks(audioBuffer, startFrame, endFrame, duration, pointsPerSec = 80) {
    const numChannels = Math.max(1, audioBuffer.numberOfChannels || 1);
    if (numChannels === 1) {
      return this.computePeaks(audioBuffer.getChannelData(0).subarray(startFrame, endFrame), duration, pointsPerSec);
    }
    const sliceLen = Math.max(0, endFrame - startFrame);
    const totalPoints = Math.max(10, Math.floor(duration * pointsPerSec));
    const samplesPerPoint = Math.max(1, Math.floor(sliceLen / totalPoints));
    const minPeaks = new Float32Array(totalPoints);
    const maxPeaks = new Float32Array(totalPoints);
    const channels = [];
    for (let ch = 0; ch < numChannels; ch++) {
      channels.push(audioBuffer.getChannelData(ch).subarray(startFrame, endFrame));
    }

    for (let p = 0; p < totalPoints; p++) {
      let min = 1.0;
      let max = -1.0;
      const start = p * samplesPerPoint;
      const end = Math.min((p + 1) * samplesPerPoint, sliceLen);
      for (let ch = 0; ch < numChannels; ch++) {
        const chArr = channels[ch];
        for (let s = start; s < end; s += 4) {
          const val = chArr[s];
          if (val < min) min = val;
          if (val > max) max = val;
        }
      }
      minPeaks[p] = min === 1.0 ? 0 : min;
      maxPeaks[p] = max === -1.0 ? 0 : max;
    }
    return { minPeaks, maxPeaks, totalPoints };
  }

  /**
   * Apply smooth half-cosine micro-fade out on the tail of an audio buffer
   */
  applyBufferMicroFadeEnd(audioBuffer, fadeSeconds = 0.05) {
    if (!audioBuffer) return;
    const numChannels = audioBuffer.numberOfChannels;
    const sampleRate = audioBuffer.sampleRate;
    const fadeSamples = Math.min(audioBuffer.length, Math.floor(sampleRate * fadeSeconds));
    if (fadeSamples <= 0) return;
    const startIdx = audioBuffer.length - fadeSamples;

    for (let ch = 0; ch < numChannels; ch++) {
      const data = audioBuffer.getChannelData(ch);
      for (let i = 0; i < fadeSamples; i++) {
        const progress = i / fadeSamples;
        const gain = 0.5 * (1 + Math.cos(Math.PI * progress));
        data[startIdx + i] *= gain;
      }
    }
  }

  /**
   * Apply smooth half-cosine micro-fade in on the head of an audio buffer
   */
  applyBufferMicroFadeStart(audioBuffer, fadeSeconds = 0.005) {
    if (!audioBuffer) return;
    const numChannels = audioBuffer.numberOfChannels;
    const sampleRate = audioBuffer.sampleRate;
    const fadeSamples = Math.min(audioBuffer.length, Math.floor(sampleRate * fadeSeconds));
    if (fadeSamples <= 0) return;

    for (let ch = 0; ch < numChannels; ch++) {
      const data = audioBuffer.getChannelData(ch);
      for (let i = 0; i < fadeSamples; i++) {
        const progress = i / fadeSamples;
        const gain = 0.5 * (1 - Math.cos(Math.PI * progress));
        data[i] *= gain;
      }
    }
  }

  /**
   * Ensure track chunks exist up to current track duration
   */
  syncTrackChunks(track) {
    const CHUNK_DURATION = 20.0;
    const numChunks = Math.ceil(track.duration / CHUNK_DURATION);
    while (track.chunks.length < numChunks) {
      const k = track.chunks.length;
      track.chunks.push({
        index: k,
        startTime: k * CHUNK_DURATION,
        duration: Math.min(CHUNK_DURATION, track.duration - k * CHUNK_DURATION),
        status: 'undecoded',
        buffer: null,
        minPeaks: null,
        maxPeaks: null,
        totalPoints: 0
      });
    }
    if (track.chunks.length > numChunks) {
      track.chunks.length = numChunks;
    }
    if (numChunks > 0) {
      track.chunks[numChunks - 1].duration = track.duration - (numChunks - 1) * CHUNK_DURATION;
    }
  }

  /**
   * Find index of chunk that contains the given relative track time
   */
  getTrackChunkIndexAtTime(track, relTime) {
    if (!track.chunks || track.chunks.length === 0) return 0;
    for (let i = 0; i < track.chunks.length; i++) {
      const c = track.chunks[i];
      if (relTime < c.startTime + c.duration) {
        return i;
      }
    }
    return Math.max(0, track.chunks.length - 1);
  }

  /**
   * Decode a specific 20-second chunk for a track
   */
  async decodeTrackChunk(trackIndex, chunkIndex) {
    const track = this.tracks[trackIndex];
    if (!track || track._deleted || !track.chunks || !track.chunks[chunkIndex]) return;
    const chunk = track.chunks[chunkIndex];
    if (chunk.status === 'decoded') return chunk;
    if (chunk.decodePromise) return chunk.decodePromise;

    chunk.status = 'loading';
    this.emit('chunk_loading', { trackIndex: track.index, chunkIndex });

    chunk.decodePromise = (async () => {
      const _chunkDecodeStart = performance.now();
      if (typeof window !== 'undefined' && window.zoomProfiler && window.zoomProfiler.logEvent && window.PROFILER_STEP) {
        window.zoomProfiler.logEvent(window.PROFILER_STEP.CHUNK_DECODE_START, {
          opType: window.PROFILER_OP ? window.PROFILER_OP.PROJECT : 7,
          trackIndex: track.index,
          extraData: chunkIndex
        });
      }
      const isInitialMilestone = !track._loggedInitialDecode;
      if (isInitialMilestone) {
        track._loggedInitialDecode = true;
        this._logIoDiag('TRACK_INITIAL_DECODE_START', {
          trackIndex: track.index,
          chunkIndex,
          name: track.name,
          format: track.sourceFormat || (track.isVideoSource ? 'video' : 'stream')
        }, 'info', 'AUDIO_DECODE');
      }
      try {
        const bytes = (!track.fullAudioBuffer && track.loader) ? await track.loader.ensureBuffer() : (track.loader ? track.loader.fullBuffer : null);
        if (track._deleted) return null;
        if (bytes && !track.sourceBytes && !track.waveformDirty && !track.isVideoSource) {
          track.sourceBytes = bytes;
          if (typeof window !== 'undefined' && window.FlacCodec && typeof window.FlacCodec.detectAudioFormatInfo === 'function') {
            const info = window.FlacCodec.detectAudioFormatInfo(bytes);
            if (info.format) track.sourceFormat = info.format;
            if (info.bitDepth) track.sourceBitDepth = info.bitDepth;
          }
        }
        this.ensureAudioContextUnlocked();

        // Detect actual media duration if not explicitly specified in project JSON
        if (bytes && !track.hasExplicitDuration && !track.durationDetected && !track.isVideoSource && track.loader) {
          const detectedDur = track.loader.detectDuration(bytes);
          if (detectedDur && detectedDur > 1.0) {
            track.duration = detectedDur;
            track.durationDetected = true;
            this.syncTrackChunks(track);
            this.emit('track_duration_updated', {
              trackIndex: track.index,
              duration: track.duration,
              totalDuration: this.getTotalDuration()
            });
          }
        }

        // Feature flag: USE_NATIVE_DECODER
        // Kept in codebase as fallback for future reference, but disabled for now
        // so minimp3.wasm is the primary audio engine across all platforms (including iOS).
        const USE_NATIVE_DECODER = false;
        let decodedViaNative = false;

        if (USE_NATIVE_DECODER) {
          try {
            if (!track.fullAudioBuffer) {
              if (!track.fullAudioPromise) {
                track.fullAudioPromise = this.decodeAudio(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
              }
              track.fullAudioBuffer = await track.fullAudioPromise;
            }

            const fullBuf = track.fullAudioBuffer;
            if (fullBuf) {
              // Detect actual media duration from full decoded buffer
              if (!track.hasExplicitDuration || !track.durationDetected) {
                if (Math.abs(track.duration - fullBuf.duration) > 0.05) {
                  track.duration = fullBuf.duration;
                  track.durationDetected = true;
                  this.syncTrackChunks(track);
                  this.emit('track_duration_updated', {
                    trackIndex,
                    duration: track.duration,
                    totalDuration: this.getTotalDuration()
                  });
                }
              }

              const startFrame = Math.floor(chunk.startTime * fullBuf.sampleRate);
              const endFrame = Math.min(fullBuf.length, Math.floor((chunk.startTime + chunk.duration) * fullBuf.sampleRate));
              const frames = Math.max(0, endFrame - startFrame);
              let chunkBuf = null;
              if (this.audioCtx && frames > 0) {
                chunkBuf = this.audioCtx.createBuffer(fullBuf.numberOfChannels, frames, fullBuf.sampleRate);
                for (let ch = 0; ch < fullBuf.numberOfChannels; ch++) {
                  chunkBuf.getChannelData(ch).set(fullBuf.getChannelData(ch).subarray(startFrame, endFrame));
                }
              }
              chunk.buffer = chunkBuf;
              chunk.duration = frames / fullBuf.sampleRate;
              const p = this.computeBufferSlicePeaks(fullBuf, startFrame, endFrame, chunk.duration);
              chunk.minPeaks = p.minPeaks;
              chunk.maxPeaks = p.maxPeaks;
              chunk.totalPoints = p.totalPoints;
              chunk.status = 'decoded';
              decodedViaNative = true;
            }
          } catch (nativeErr) {
            console.warn(`Native audio decode failed for track ${trackIndex}, falling back to minimp3:`, nativeErr);
          }
        }

        if (!decodedViaNative) {
          // Route MP3 streams to minimp3.wasm, and route WAV, FLAC, M4A/AAC, Ogg/Opus, AIFF, and video containers (MP4/MOV/WebM) to decodeAudio
          const useMp3Wasm = Boolean(!track.isVideoSource && bytes && this._isLikelyMp3Stream(bytes, track.sourceFormat));

          if (!useMp3Wasm) {
            if (!track.fullAudioBuffer) {
              if (!track.fullAudioPromise) {
                if (!bytes) throw new Error(`Missing media bytes for track "${track.name}"`);
                const rawSlice = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
                track.fullAudioPromise = this.decodeAudio(rawSlice, { detachInput: Boolean(track.isVideoSource) });
              }
              track.fullAudioBuffer = await track.fullAudioPromise;
              // For video files (or non-passthrough containers), immediately release compressed container bytes so only PCM samples remain
              if (track.isVideoSource) {
                track.sourceBytes = null;
                track.sourceFormat = null;
                track.sourceBitDepth = null;
                track.waveformDirty = true;
                if (track.loader) {
                  track.loader.fullBuffer = null;
                  track.loader.fetchPromise = null;
                }
                track.loader = null;
              }
            }
            const fullBuf = track.fullAudioBuffer;
            if (!track.durationDetected && fullBuf && Math.abs(track.duration - fullBuf.duration) > 0.02) {
              track.duration = fullBuf.duration;
              track.durationDetected = true;
              this.syncTrackChunks(track);
              this.emit('track_duration_updated', {
                trackIndex: track.index,
                duration: track.duration,
                totalDuration: this.getTotalDuration()
              });
            }
            const startFrame = Math.floor(chunk.startTime * fullBuf.sampleRate);
            const endFrame = Math.min(fullBuf.length, Math.floor((chunk.startTime + chunk.duration) * fullBuf.sampleRate));
            const frames = Math.max(0, endFrame - startFrame);
            let chunkBuf = null;
            if (frames > 0) {
              chunkBuf = this._allocateAudioBuffer(fullBuf.numberOfChannels, frames, fullBuf.sampleRate);
              for (let ch = 0; ch < fullBuf.numberOfChannels; ch++) {
                chunkBuf.getChannelData(ch).set(fullBuf.getChannelData(ch).subarray(startFrame, endFrame));
              }
            }
            chunk.buffer = chunkBuf;
            chunk.duration = frames / fullBuf.sampleRate;
            const p = this.computeBufferSlicePeaks(fullBuf, startFrame, endFrame, chunk.duration);
            chunk.minPeaks = p.minPeaks;
            chunk.maxPeaks = p.maxPeaks;
            chunk.totalPoints = p.totalPoints;
            chunk.status = 'decoded';
          } else {
            // MP3 audio stream: decode via track.mp3Decoder
            if (!track.mp3Decoder) {
              track.mp3Decoder = new Mp3BlockDecoder();
            }
            if (!track.mp3Decoder.wasm) {
              await track.mp3Decoder.init();
            }

            // Ensure any preceding chunks 0 ... chunkIndex - 1 are decoded sequentially first
            // to keep the IMDCT synthesis filterbank and bit-reservoir perfectly primed!
            for (let p = 0; p < chunkIndex; p++) {
              const prevChunk = track.chunks[p];
              if (prevChunk && prevChunk.status !== 'decoded') {
                await this.decodeTrackChunk(trackIndex, p);
              }
            }

            // Compute exact contiguous starting time
            let targetStartTime = 0.0;
            if (chunkIndex > 0) {
              const prev = track.chunks[chunkIndex - 1];
              if (prev && prev.status === 'decoded') {
                targetStartTime = prev.startTime + prev.duration;
              } else {
                targetStartTime = chunk.startTime;
              }
            }

            const decoded = track.mp3Decoder.decodeChunk(bytes, 20.0, targetStartTime, this.audioCtx);
            chunk.startTime = targetStartTime;
            chunk.buffer = decoded.audioBuffer;
            chunk.duration = decoded.duration;
            chunk.minPeaks = decoded.minPeaks;
            chunk.maxPeaks = decoded.maxPeaks;
            chunk.totalPoints = decoded.totalPoints;
            chunk.status = 'decoded';

            // Pre-align the start time of the subsequent chunk so there is 0 gap
            if (chunkIndex + 1 < track.chunks.length) {
              track.chunks[chunkIndex + 1].startTime = chunk.startTime + chunk.duration;
            }
          }
        }

        // Smooth buffer boundaries: micro-fade in on start chunk, micro-fade out on final chunk
        if (chunk.buffer) {
          if (chunkIndex === 0) {
            this.applyBufferMicroFadeStart(chunk.buffer, 0.005);
          }
          if (chunkIndex === track.chunks.length - 1) {
            this.applyBufferMicroFadeEnd(chunk.buffer, 0.05);
          }
        }

        if (track._deleted) return null;
        this.emit('chunk_decoded', { trackIndex: track.index, chunkIndex, chunk });

        if (typeof window !== 'undefined' && window.zoomProfiler && window.zoomProfiler.logEvent && window.PROFILER_STEP) {
          window.zoomProfiler.logEvent(window.PROFILER_STEP.CHUNK_DECODE_END, {
            opType: window.PROFILER_OP ? window.PROFILER_OP.PROJECT : 7,
            trackIndex,
            duration: performance.now() - _chunkDecodeStart,
            extraData: chunkIndex
          });
        }

        if (isInitialMilestone) {
          this._logIoDiag('TRACK_INITIAL_DECODE_DONE', {
            trackIndex: track.index,
            chunkIndex,
            name: track.name,
            format: track.sourceFormat || (track.isVideoSource ? 'video-pcm' : 'stream'),
            durationSec: Number((track.duration || 0).toFixed(2)),
            elapsedMs: Number((performance.now() - _chunkDecodeStart).toFixed(1))
          }, 'info', 'AUDIO_DECODE');
        }

        // If currently playing, seamlessly schedule this newly ready chunk if within 2-chunk lookahead!
        if (this.isPlaying) {
          const relTime = Math.max(0, this.getRenderPlayheadPosition() - track.offset);
          const currentChunkIdx = this.getTrackChunkIndexAtTime(track, relTime);
          if (chunkIndex >= currentChunkIdx && chunkIndex <= currentChunkIdx + 2) {
            this.scheduleSingleChunk(track, chunk);
          }
        }
        chunk.decodePromise = null;
        return chunk;
      } catch (err) {
        console.warn(`Failed decoding track ${trackIndex} chunk ${chunkIndex}:`, err);
        this._logIoDiag('TRACK_CHUNK_DECODE_ERROR', {
          trackIndex,
          chunkIndex,
          name: track.name,
          error: err && err.message ? err.message : String(err)
        }, 'error', 'AUDIO_DECODE');
        chunk.status = 'error';
        chunk.decodePromise = null;
        this.emit('chunk_error', { trackIndex, chunkIndex, error: err.message });
      }
    })();

    return chunk.decodePromise;
  }

  /**
   * React immediately to user seek by prioritizing chunks around the playhead
   */
  prioritizeSeek(targetTime) {
    this.tracks.forEach((track, trackIndex) => {
      if (!track || !track.chunks) return;
      const relTime = Math.max(0, targetTime - track.offset);
      const targetChunkIdx = this.getTrackChunkIndexAtTime(track, relTime);

      // Prioritize target chunk and next 2 chunks (~40-60s ahead)
      for (let k of [targetChunkIdx, targetChunkIdx + 1, targetChunkIdx + 2]) {
        if (track.chunks[k] && track.chunks[k].status === 'undecoded') {
          this.decodeTrackChunk(trackIndex, k);
        }
      }
    });
  }

  /**
   * Check synchronously whether all audible backing-track chunks overlapping [targetTime, targetTime + 6s] are decoded
   */
  arePlayheadChunksDecoded(targetTime = 0) {
    if (!this.tracks || this.tracks.length === 0) return true;
    const states = this.state ? this.state.tracksState : null;
    const hasSolo = Array.isArray(states) && states.some(s => s && s.solo);
    for (let i = 0; i < this.tracks.length; i++) {
      const track = this.tracks[i];
      if (!track || track._deleted || !track.chunks || track.chunks.length === 0) continue;
      const st = states && states[i] ? states[i] : null;
      if (st && (st.mute || (hasSolo && !st.solo))) continue;
      const offset = Number(track.offset) || 0;
      const end = offset + (Number(track.duration) || 0);
      if (targetTime >= end - 0.02 || targetTime + 8.0 < offset) continue;
      const rel = Math.max(0, targetTime - offset);
      const idx = this.getTrackChunkIndexAtTime(track, rel);
      const c0 = track.chunks[idx];
      if (c0 && c0.status !== 'decoded' && c0.status !== 'error') return false;
      if (c0 && (rel > (c0.startTime + c0.duration - 6.0))) {
        const c1 = track.chunks[idx + 1];
        if (c1 && c1.status !== 'decoded' && c1.status !== 'error') return false;
      }
    }
    return true;
  }

  /**
   * Ensure initial backing-track chunks around targetTime are decoded before scheduling a recording downbeat
   */
  async ensurePlayheadChunksReady(targetTime = 0, timeoutMs = 1800) {
    if (!this.tracks || this.tracks.length === 0) return true;
    const states = this.state ? this.state.tracksState : null;
    const hasSolo = Array.isArray(states) && states.some(s => s && s.solo);
    const pending = [];

    for (let i = 0; i < this.tracks.length; i++) {
      const track = this.tracks[i];
      if (!track || track._deleted || !track.chunks || track.chunks.length === 0) continue;
      const st = states && states[i] ? states[i] : null;
      if (st && (st.mute || (hasSolo && !st.solo))) continue;
      const offset = Number(track.offset) || 0;
      const end = offset + (Number(track.duration) || 0);
      if (targetTime >= end - 0.02 || targetTime + 12.0 < offset) continue;

      const rel = Math.max(0, targetTime - offset);
      const idx = this.getTrackChunkIndexAtTime(track, rel);
      for (const k of [idx, idx + 1]) {
        const ch = track.chunks[k];
        if (!ch || ch.status === 'decoded' || ch.status === 'error') continue;
        if (k === idx + 1 && rel <= (track.chunks[idx].startTime + track.chunks[idx].duration - 6.0)) continue;
        pending.push(this.decodeTrackChunk(i, k));
      }
    }

    if (pending.length === 0) return true;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise(resolve => setTimeout(resolve, Math.max(100, timeoutMs)))
    ]);
    return this.arePlayheadChunksDecoded(targetTime);
  }

  getTrackContentEnd() {
    let maxEnd = 0;
    this.tracks.forEach(t => {
      if (t) {
        const end = (t.offset || 0) + (t.duration || 0);
        if (end > maxEnd) maxEnd = end;
      }
    });
    if (maxEnd === 0 && this.state) {
      maxEnd = this.state.getProjectDuration();
    }
    return maxEnd;
  }

  resetLiveRecordingHorizon() {
    this.liveRecordingHorizonSec = 0;
    this._maxRecordingDurationEmitted = false;
  }

  extendLiveRecordingHorizon(playheadSec = 0) {
    const maxDur = this.maxSupportedDurationSec || 3600;
    const currentTotal = this.getTotalDuration();
    if (playheadSec >= currentTotal - 8 && currentTotal < maxDur) {
      const nextHorizon = Math.min(
        maxDur,
        Math.max(currentTotal + 30, Math.ceil((playheadSec + 30) / 30) * 30)
      );
      if (nextHorizon > this.liveRecordingHorizonSec) {
        this.liveRecordingHorizonSec = nextHorizon;
        this.emit('recording_horizon_extended', {
          totalDuration: this.getTotalDuration(),
          playhead: playheadSec
        });
        return true;
      }
    }
    return false;
  }

  getTotalDuration() {
    let maxEnd = this.getTrackContentEnd();
    if ((this.isRecording || this.liveRecordingHorizonSec > 0) && this.liveRecordingHorizonSec > maxEnd) {
      maxEnd = Math.min(this.maxSupportedDurationSec || 3600, this.liveRecordingHorizonSec);
    }
    return Math.max(maxEnd, 5);
  }

  /**
   * Apply effective gain / mute / solo to all tracks
   */
  updateAllGains() {
    if (!this.audioCtx) return;
    const states = this.state.tracksState;

    if (this.isEditPreviewPlaying) {
      this.tracks.forEach((track, index) => {
        if (!track || !track.gainNode) return;
        const trackState = states[index] || { volume: 1.0, mute: false, solo: false };
        const isSelectedForEdit = Boolean(this.editPreviewTrackSet && this.editPreviewTrackSet.has(index));
        const vol = typeof trackState.volume === 'number' ? trackState.volume : 1.0;
        track.gainNode.gain.value = isSelectedForEdit ? vol : 0;
      });
      return;
    }

    const hasAnySolo = states.some(s => s && s.solo);

    this.tracks.forEach((track, index) => {
      if (!track || !track.gainNode) return;
      const trackState = states[index] || { volume: 1.0, mute: false, solo: false };

      let targetGain = typeof trackState.volume === 'number' ? trackState.volume : 1.0;

      if (hasAnySolo) {
        if (!trackState.solo) targetGain = 0;
      } else if (trackState.mute) {
        targetGain = 0;
      }

      track.gainNode.gain.value = targetGain;
    });
  }

  handleStateChange(type, payload) {
    if (type === 'track_volume' || type === 'track_mute' || type === 'track_solo' ||
        type === 'all_unmuted' || type === 'solos_cleared') {
      this.updateAllGains();
    }
  }

  setMasterVolume(vol) {
    const clamped = Math.max(0, Math.min(2.0, vol));
    this.masterVolume = clamped;
    if (this.masterGain) {
      if (this.audioCtx) {
        try {
          this.masterGain.gain.cancelScheduledValues(this.audioCtx.currentTime);
        } catch (_) {}
      }
      this.masterGain.gain.value = clamped;
    }
    if (typeof window !== 'undefined' && window.zoomProfiler && window.zoomProfiler.logEvent && window.PROFILER_STEP) {
      window.zoomProfiler.logEvent(window.PROFILER_STEP.MASTER_VOLUME, {
        opType: window.PROFILER_OP ? window.PROFILER_OP.MIXER : 6,
        extraData: Math.round(clamped * 100)
      });
    }
  }

  /**
   * Start multitrack playback from current playhead position
   */
  play(when = null) {
    if (!this.isRecording && !this.isRecordingMode && (!this.tracks || this.tracks.length === 0)) {
      this.playheadPosition = 0;
      if (this.state) this.state.setCurrentTime(0);
      this.emit('time_update', { time: 0 });
      return;
    }
    if (typeof this.onBeforePlaybackStart === 'function') {
      try { this.onBeforePlaybackStart(); } catch (_) {}
    }
    if (this.isEditPreviewPlaying) {
      this.stopEditPreviewLoop();
    }
    this.cancelPendingDrain();
    this.setPlaybackAudioSession();
    this.ensureAudioContextUnlocked();

    if (!this.audioCtx) return;
    if (this.isPlaying) return;

    if (this._inFlightSuspendPromise) {
      this._inFlightSuspendPromise.then(() => {
        if (this.audioCtx && (this.isPlaying || this.isRecording || this.isRecordingMode || this.hasWarmCaptureLease)) {
          this.audioCtx.resume().catch(() => {});
        }
      });
    }
    if (this.audioCtx.state === 'suspended' || this.audioCtx.state === 'interrupted') {
      this.audioCtx.resume().catch(() => {});
      this.resetAudibleClockTracking();
    }

    // Reconnect track audio nodes cleanly and restore exact master volume (both direct property & AudioParam timeline)
    this.reconnectAllTrackNodes();
    if (this.masterGain) {
      try {
        this.masterGain.gain.cancelScheduledValues(0);
        this.masterGain.gain.value = this.masterVolume;
        this.masterGain.gain.setValueAtTime(this.masterVolume, this.audioCtx.currentTime);
      } catch (e) {}
    }

    if (this.isRecording) {
      const maxDur = this.maxSupportedDurationSec || 3600;
      this._maxRecordingDurationEmitted = false;
      this.playheadPosition = Math.max(0, Math.min(maxDur - 0.05, this.playheadPosition));
      this.extendLiveRecordingHorizon(this.playheadPosition);
    } else {
      this.resetLiveRecordingHorizon();
      const totalDur = this.getTotalDuration();
      if (this.playheadPosition >= totalDur) {
        this.playheadPosition = 0;
      }
    }

    this.playbackEpoch++;
    this.isPlaying = true;
    const leadSec = this.getPlaybackScheduleLeadSec();
    const startAudioTime = (typeof when === 'number' && when >= this.audioCtx.currentTime)
      ? when
      : (this.audioCtx.currentTime + leadSec);
    this.playbackStartTime = startAudioTime;
    this.playbackStartOffset = this.playheadPosition;
    this._lastRafPerfMs = 0;
    this._telemetryFrameCounter = 0;
    if (typeof window !== 'undefined' && window.zoomProfiler && typeof window.zoomProfiler.resetStreamWindow === 'function') {
      window.zoomProfiler.resetStreamWindow();
    }

    // Ensure chunks at playhead are prioritized
    this.prioritizeSeek(this.playheadPosition);

    this.scheduleTrackSources();
    this.startPlayheadTracker();
    this.emit('playback_started', { time: this.playheadPosition });

    if (typeof window !== 'undefined' && window.zoomProfiler && window.zoomProfiler.logEvent && window.PROFILER_STEP) {
      window.zoomProfiler.logEvent(window.PROFILER_STEP.AUDIO_PLAY, {
        opType: window.PROFILER_OP ? window.PROFILER_OP.TRANSPORT : 5,
        extraData: Math.round(this.playheadPosition * 100)
      });
    }
  }

  /**
   * Schedule a single 20s chunk into Web Audio
   */
  scheduleSingleChunk(track, chunk) {
    if (!this.audioCtx || !this.isPlaying || !chunk.buffer || !track.gainNode) return;

    const chunkStart = track.offset + chunk.startTime;
    const chunkEnd = chunkStart + chunk.duration;
    const currentPlayhead = this.getRenderPlayheadPosition();

    if (currentPlayhead >= chunkEnd) return; // In the past

    if (!track.sourceNodes) track.sourceNodes = new Map();
    // Prevent double-scheduling of the exact same chunk
    if (track.sourceNodes.has(chunk.index)) return;

    try {
      const source = this.audioCtx.createBufferSource();
      source.buffer = chunk.buffer;
      source.connect(track.gainNode);
      track.sourceNodes.set(chunk.index, source);
      if (this.activeSources) this.activeSources.add(source);

      const audioNow = this.audioCtx.currentTime;
      const chunkAudioStartTime = this.playbackStartTime + (chunkStart - this.playbackStartOffset);
      // Lock onto playbackStartTime when starting/seeking in the future, or add a 4ms IPC cushion on mid-stream catch-up
      const effectiveStartWhen = this.playbackStartTime >= audioNow
        ? this.playbackStartTime
        : (audioNow + 0.004);

      if (chunkAudioStartTime >= effectiveStartWhen) {
        // Scheduled in the future at the exact hardware timestamp
        source._scheduledStartTime = chunkAudioStartTime;
        source.start(chunkAudioStartTime, 0);
      } else {
        // Starts mid-chunk at effectiveStartWhen with sample-exact buffer offset across all tracks
        const offsetInChunk = effectiveStartWhen - chunkAudioStartTime;
        if (offsetInChunk < chunk.duration) {
          source._scheduledStartTime = effectiveStartWhen;
          source.start(effectiveStartWhen, Math.max(0, offsetInChunk));
        } else {
          if (this.activeSources) this.activeSources.delete(source);
          track.sourceNodes.delete(chunk.index);
          try { source.disconnect(); } catch (e) {}
          return;
        }
      }

      source.onended = () => {
        if (this.activeSources) this.activeSources.delete(source);
        try { source.disconnect(); } catch (e) {}
        // Only delete from map if this exact source node is still registered
        if (track.sourceNodes && track.sourceNodes.get(chunk.index) === source) {
          track.sourceNodes.delete(chunk.index);
        }
      };
    } catch (e) {
      console.warn('Error scheduling chunk:', e);
    }
  }

  /**
   * Schedule track sources using bounded lookahead (current chunk + immediate next chunk)
   */
  scheduleTrackSources(options = {}) {
    if (!this.audioCtx) return;
    this.reconnectAllTrackNodes();
    if (!(options && options.skipStopAll)) {
      this.stopAllSources(0, { preserveAux: true });
    }

    const currentPos = this.playheadPosition;
    const CHUNK_DURATION = 20.0;

    this.tracks.forEach(track => {
      if (!track || !track.gainNode) return;

      if (track.chunks && track.chunks.length > 0) {
        const relTime = Math.max(0, currentPos - track.offset);
        const currentChunkIdx = this.getTrackChunkIndexAtTime(track, relTime);

        // Schedule current and next 2 chunks (~40-60s queued ahead in WebAudio)
        for (let k of [currentChunkIdx, currentChunkIdx + 1, currentChunkIdx + 2]) {
          const chunk = track.chunks[k];
          if (chunk && chunk.status === 'decoded' && chunk.buffer) {
            this.scheduleSingleChunk(track, chunk);
          }
        }
      } else if (track.buffer) {
        const offset = track.offset;
        const duration = track.duration;
        const trackEnd = offset + duration;
        if (this.playheadPosition < trackEnd) {
          const source = this.audioCtx.createBufferSource();
          source.buffer = track.buffer;
          source.connect(track.gainNode);
          track.sourceNode = source;
          if (this.activeSources) this.activeSources.add(source);

          source.onended = () => {
            if (this.activeSources) this.activeSources.delete(source);
            try { source.disconnect(); } catch (e) {}
            if (track.sourceNode === source) {
              track.sourceNode = null;
            }
          };

          const audioRefTime = Math.max(this.audioCtx.currentTime + 0.004, this.playbackStartTime);
          const playheadAtRef = this.playbackStartOffset + Math.max(0, audioRefTime - this.playbackStartTime);
          if (playheadAtRef < offset) {
            const startAt = audioRefTime + (offset - playheadAtRef);
            source._scheduledStartTime = startAt;
            source.start(startAt, 0);
          } else if (playheadAtRef - offset < duration) {
            source._scheduledStartTime = audioRefTime;
            source.start(audioRefTime, playheadAtRef - offset);
          }
        }
      }
    });
  }

  /**
   * Lookahead maintenance called during animation frame tick
   */
  checkScheduleLookahead() {
    if (!this.isPlaying || !this.audioCtx) return;
    const renderPos = this.getRenderPlayheadPosition();

    this.tracks.forEach(track => {
      if (!track || !track.chunks || !track.gainNode) return;
      const relTime = Math.max(0, renderPos - track.offset);
      const currentChunkIdx = this.getTrackChunkIndexAtTime(track, relTime);

      // Ensure current and next 2 chunks are scheduled ahead of time
      for (let off = 0; off <= 2; off++) {
        const idx = currentChunkIdx + off;
        const cand = track.chunks[idx];
        if (cand && cand.status === 'decoded' && cand.buffer) {
          if (!track.sourceNodes || !track.sourceNodes.has(idx)) {
            this.scheduleSingleChunk(track, cand);
          }
        }
      }

      // Clean up past chunk source nodes (safe threshold: more than 1 chunk in past, so current boundary is never cut)
      if (track.sourceNodes) {
        for (const [idx, source] of track.sourceNodes) {
          if (idx < currentChunkIdx - 1) {
            try {
              source.onended = null;
              source.disconnect();
            } catch (e) {}
            if (this.activeSources) this.activeSources.delete(source);
            track.sourceNodes.delete(idx);
          }
        }
      }
    });
  }

  pause() {
    this.stop();
  }

  /**
   * Natural end-of-song stop: lets all already-enqueued OS / Bluetooth audio finish draining to speakers
   * without chopping the tail or suspending AudioContext mid-drain (so zero buffered audio is trapped).
   */
  finishPlaybackAtEnd(totalDur) {
    if (!this.isPlaying) return;
    this.cancelPendingDrain();
    this.isPlaying = false;
    this.playbackEpoch++;
    const currentEpoch = this.playbackEpoch;

    this.stopPlayheadTracker();
    this.playheadPosition = totalDur;
    this.state.setCurrentTime(totalDur);
    this.emit('playback_stopped', { time: totalDur });
    this.emit('time_update', { time: totalDur });

    // Keep AudioContext running (while finished sources naturally emit 0.0 silence) until audioCtx.currentTime
    // has demonstrably rendered enough silent frames to flush OS / WebKit CARingBuffer / Bluetooth A2DP buffers.
    const estLatSec = this.getEstimatedOutputLatencySec();
    setTimeout(() => {
      if (this.isPlaying || this.isEditPreviewPlaying || this.playbackEpoch !== currentEpoch) return;
      this.stopAllSources(0, { preserveAux: this.isRecording });
      if (!this.isDialogSilencePlaying && this.masterGain) {
        try { this.masterGain.gain.value = 0; } catch (_) {}
      }
      this._scheduleAudioClockVerifiedDrain(currentEpoch, estLatSec, 'natural_end');
    }, 24);
  }

  /**
   * Manual Stop: immediately recalls all recallable future/active Web Audio sources, then keeps AudioContext
   * pumping pure digital 0.0 silence until any un-recallable OS / Bluetooth output FIFO buffers fully drain.
   * Guarantees zero leftover buffered audio can ever play unsolicited on a later seek or touch.
   */
  stop() {
    const wasPlaying = this.isPlaying;
    const hadActiveSources = Boolean(
      (this.activeSources && this.activeSources.size > 0) ||
      (this.activeAuxSources && this.activeAuxSources.size > 0)
    );
    if (!wasPlaying && !hadActiveSources) {
      if (this.isDialogSilencePlaying || this.isRecording || this.isRecordingMode || this.hasWarmCaptureLease) {
        if (this.masterGain && this.audioCtx) {
          try {
            this.masterGain.gain.cancelScheduledValues(0);
            this.masterGain.gain.value = this.masterVolume;
            if (this.audioCtx.state === 'running') {
              this.masterGain.gain.setValueAtTime(this.masterVolume, this.audioCtx.currentTime);
            }
          } catch (_) {}
        }
        return;
      }
      if (!this.audioCtx || this.audioCtx.state === 'suspended') {
        return;
      }
    }
    this.cancelPendingDrain();
    this.isPlaying = false;
    this.playbackEpoch++;
    const currentEpoch = this.playbackEpoch;

    // 1. Stop playhead tracker immediately so UI and timecode freeze on current audible position
    this.stopPlayheadTracker();

    // 2. Preserve playhead position (do NOT reset to 0)
    this.state.setCurrentTime(this.playheadPosition);
    this.emit('playback_stopped', { time: this.playheadPosition });
    this.emit('time_update', { time: this.playheadPosition });

    if (typeof window !== 'undefined' && window.zoomProfiler && window.zoomProfiler.logEvent && window.PROFILER_STEP) {
      window.zoomProfiler.logEvent(window.PROFILER_STEP.AUDIO_PAUSE, {
        opType: window.PROFILER_OP ? window.PROFILER_OP.TRANSPORT : 5,
        extraData: Math.round(this.playheadPosition * 100)
      });
    }

    // 3. Immediately stop any auxiliary count-in/metronome oscillators, recall future scheduled lookahead sources
    //    before they emit a single sample, and apply a fast 15ms anti-click ramp to 0 on currently-playing track sources.
    this.stopAllAuxSources();
    const estLatSec = this.getEstimatedOutputLatencySec();
    if (this.masterGain && this.audioCtx && this.audioCtx.state === 'running') {
      try {
        const now = this.audioCtx.currentTime;
        const recallFutureSource = (source) => {
          if (source && typeof source._scheduledStartTime === 'number' && source._scheduledStartTime > now + 0.005) {
            try {
              source.onended = null;
              source.stop(0);
              source.disconnect();
            } catch (_) {}
            if (this.activeSources) this.activeSources.delete(source);
            return true;
          }
          return false;
        };
        if (this.activeSources) {
          for (const source of Array.from(this.activeSources)) {
            recallFutureSource(source);
          }
        }
        this.tracks.forEach(track => {
          if (!track) return;
          if (track.sourceNodes) {
            for (const [idx, source] of Array.from(track.sourceNodes.entries())) {
              if (recallFutureSource(source)) {
                track.sourceNodes.delete(idx);
              }
            }
          }
          if (track.sourceNode && recallFutureSource(track.sourceNode)) {
            track.sourceNode = null;
          }
        });
        this.masterGain.gain.cancelScheduledValues(now);
        this.masterGain.gain.setValueAtTime(this.masterGain.gain.value, now);
        this.masterGain.gain.linearRampToValueAtTime(0, now + 0.015);
        this.stopAllSources(now + 0.020);
      } catch (e) {
        this.stopAllSources(0);
      }
    } else {
      this.stopAllSources(0);
    }

    // 4. Disconnect all Web Audio source nodes right after the 20ms anti-click ramp so output is pure 0.0 silence,
    //    then pump verified audio-clock silence through CARingBuffer / Bluetooth FIFO before suspending AudioContext!
    setTimeout(() => {
      if (this.isPlaying || this.isEditPreviewPlaying || this.playbackEpoch !== currentEpoch) return;
      this.stopAllSources(0, { preserveAux: this.isRecording });
      if (!this.isDialogSilencePlaying) {
        if (this.masterGain) {
          try { this.masterGain.gain.value = 0; } catch (_) {}
        }
        if (!this.isRecording && !this.isRecordingMode && !this.isDrainingRecordSession && this.recMonitorCompensationActive) {
          this.setRecordingMonitorCompensation(false);
        }
        this._scheduleAudioClockVerifiedDrain(currentEpoch, estLatSec, 'manual_stop');
      } else if (this.masterGain && this.audioCtx) {
        try {
          this.masterGain.gain.cancelScheduledValues(0);
          this.masterGain.gain.value = this.masterVolume;
          if (this.audioCtx.state === 'running') {
            this.masterGain.gain.setValueAtTime(this.masterVolume, this.audioCtx.currentTime);
          }
        } catch (_) {}
      }
    }, 28);
  }

  /**
   * Hard reset: complete teardown of AudioContext and graph
   * Called when Stop button is clicked while stopped or on double-tap
   */
  hardReset(force = false) {
    if (!force && (this.isRecording || this.isRecordingMode || this.isRecordingBusy)) {
      return false;
    }
    if (this.isEditPreviewPlaying) {
      this.stopEditPreviewLoop();
    }
    this.isDrainingRecordSession = false;
    this.hasWarmCaptureLease = false;
    this._inFlightSuspendPromise = null;
    this.resetAudibleClockTracking();
    this.resetLiveRecordingHorizon();
    this.cancelPendingDrain();
    this.stopDialogSilenceLoop();
    this._stopDrainSilencePump();
    this.stopAllAuxSources();
    this.dialogSilenceBuffer = null;
    this.dialogSilenceBufferSampleRate = 0;
    this.drainSilenceZeroBuffer = null;
    this.drainSilenceZeroSr = 0;
    this.stop();

    if (this.audioCtx) {
      try {
        this.audioCtx.close().catch(() => {});
      } catch (e) {}
      this.audioCtx = null;
      this.masterGain = null;
      this.recMonitorBoostGain = null;
      this.recMonitorLimiter = null;
      this.masterAnalyser = null;
      this.silentBufferUnlocked = false;
    }

    this.tracks.forEach(track => {
      if (track) {
        track.gainNode = null;
        track.analyserNode = null;
        track.sourceNode = null;
        if (track.sourceNodes) track.sourceNodes.clear();
        track.fullAudioBuffer = null;
        track.fullAudioPromise = null;
        track.mp3Decoder = null;
      }
    });

    this.emit('engine_reset');
    return true;
  }

  stopAllSources(stopTime = 0, options = {}) {
    const isScheduled = typeof stopTime === 'number' && stopTime > 0;
    const includeAux = !(options && options.preserveAux);

    // 1. Terminate all globally tracked active sources across the engine
    if (this.activeSources) {
      for (const source of this.activeSources) {
        try {
          if (isScheduled) {
            source.stop(stopTime);
          } else {
            source.onended = null;
            source.stop(0);
            source.disconnect();
          }
        } catch (e) {}
      }
      if (!isScheduled) {
        this.activeSources.clear();
      }
    }

    if (!isScheduled && includeAux) {
      this.stopAllAuxSources();
    }
    if (!isScheduled && this.editPreviewIterGains && this.editPreviewIterGains.size > 0) {
      for (const g of this.editPreviewIterGains) {
        try { g.disconnect(); } catch (_) {}
      }
      this.editPreviewIterGains.clear();
    }

    // 2. Clean all track source maps
    this.tracks.forEach(track => {
      if (!track) return;
      if (track.sourceNodes) {
        for (const [idx, source] of track.sourceNodes) {
          try {
            if (isScheduled) {
              source.stop(stopTime);
            } else {
              source.onended = null;
              source.stop(0);
              source.disconnect();
            }
          } catch (e) {}
        }
        if (!isScheduled) {
          track.sourceNodes.clear();
        }
      }
      if (track.sourceNode) {
        try {
          if (isScheduled) {
            track.sourceNode.stop(stopTime);
          } else {
            track.sourceNode.onended = null;
            track.sourceNode.stop(0);
            track.sourceNode.disconnect();
          }
        } catch (e) {}
        if (!isScheduled) {
          track.sourceNode = null;
        }
      }
    });
  }

  seek(timeInSeconds, options = {}) {
    if ((this.isRecording || this.isRecordingBusy) && !(options && options.allowDuringRecording)) {
      return;
    }
    const noTracksIdle = (!this.tracks || this.tracks.length === 0) && !this.isRecording && !this.isRecordingMode;
    const totalDur = noTracksIdle ? 0 : this.getTotalDuration();
    const targetTime = noTracksIdle ? 0 : Math.max(0, Math.min(totalDur, timeInSeconds));

    this.playheadPosition = targetTime;
    this.state.setCurrentTime(targetTime);

    if (typeof window !== 'undefined' && window.zoomProfiler && window.zoomProfiler.logEvent && window.PROFILER_STEP) {
      window.zoomProfiler.logEvent(window.PROFILER_STEP.AUDIO_SEEK, {
        opType: window.PROFILER_OP ? window.PROFILER_OP.TRANSPORT : 5,
        extraData: Math.round(targetTime * 100)
      });
    }

    // Immediately trigger priority decode for the seek target!
    this.prioritizeSeek(targetTime);

    if (this.isPlaying && this.audioCtx) {
      this.playbackEpoch++;
      if (typeof window !== 'undefined' && window.zoomProfiler && typeof window.zoomProfiler.resetStreamWindow === 'function') {
        window.zoomProfiler.resetStreamWindow();
      }
      if (this.audioCtx.state === 'running' && this.masterGain) {
        try {
          const now = this.audioCtx.currentTime;
          const fadeOutEnd = now + 0.007;
          const detachAndFadeStop = (source) => {
            if (!source) return;
            try {
              if (typeof source._scheduledStartTime === 'number' && source._scheduledStartTime > now + 0.002) {
                source.onended = null;
                source.stop(0);
                source.disconnect();
              } else {
                source.onended = () => {
                  try { source.disconnect(); } catch (_) {}
                };
                source.stop(fadeOutEnd + 0.002);
              }
            } catch (_) {}
          };

          if (this.activeSources) {
            for (const src of Array.from(this.activeSources)) {
              detachAndFadeStop(src);
            }
            this.activeSources.clear();
          }
          this.tracks.forEach((track) => {
            if (!track) return;
            if (track.sourceNodes) {
              for (const [, src] of track.sourceNodes) {
                detachAndFadeStop(src);
              }
              track.sourceNodes.clear();
            }
            if (track.sourceNode) {
              detachAndFadeStop(track.sourceNode);
              track.sourceNode = null;
            }
          });

          this.masterGain.gain.cancelScheduledValues(now);
          this.masterGain.gain.setValueAtTime(this.masterGain.gain.value, now);
          this.masterGain.gain.linearRampToValueAtTime(0.0001, fadeOutEnd);

          this.playbackStartTime = now + Math.max(0.012, this.getPlaybackScheduleLeadSec());
          this.playbackStartOffset = this.playheadPosition;
          this.scheduleTrackSources({ skipStopAll: true });

          const fadeInStart = Math.max(fadeOutEnd, this.playbackStartTime - 0.001);
          this.masterGain.gain.setValueAtTime(0.0001, fadeInStart);
          this.masterGain.gain.linearRampToValueAtTime(this.masterVolume, this.playbackStartTime + 0.006);
        } catch (_) {
          this.playbackStartTime = this.audioCtx.currentTime + this.getPlaybackScheduleLeadSec();
          this.playbackStartOffset = this.playheadPosition;
          this.scheduleTrackSources();
        }
      } else {
        this.playbackStartTime = this.audioCtx.currentTime + this.getPlaybackScheduleLeadSec();
        this.playbackStartOffset = this.playheadPosition;
        this.scheduleTrackSources();
      }
    }

    this.emit('time_update', { time: targetTime });
  }

  togglePlay() {
    if (this.isPlaying) {
      this.stop();
    } else {
      this.play();
    }
  }

  setLoop(enabled, start = 0, end = null) {
    this.isLooping = enabled;
    this.loopStart = Math.max(0, start);
    this.loopEnd = end !== null ? end : this.getTotalDuration();
    if (typeof window !== 'undefined' && window.zoomProfiler && window.zoomProfiler.logEvent && window.PROFILER_STEP) {
      window.zoomProfiler.logEvent(window.PROFILER_STEP.AUDIO_LOOP_TOGGLE, {
        opType: window.PROFILER_OP ? window.PROFILER_OP.TRANSPORT : 5,
        extraData: enabled ? 1 : 0
      });
    }
    this.emit('loop_changed', { isLooping: this.isLooping, start: this.loopStart, end: this.loopEnd });
  }

  /**
   * Seamless loop transition: blends tail of loop into loop head with continuous voice handover
   */
  performSeamlessLoop() {
    if (!this.isPlaying || !this.audioCtx) return;

    const loopStart = this.loopStart || 0;
    const now = this.audioCtx.currentTime;

    // 1. Gently stop ALL active tail source nodes (including any source from targetChunkIdx) with a 20ms tail-off
    //    and detach them from activeSources/sourceNodes so zero nodes are ever orphaned or doubled on wrap
    const stopLoopTailSource = (source) => {
      if (!source) return;
      if (this.activeSources) this.activeSources.delete(source);
      try {
        if (typeof source._scheduledStartTime === 'number' && source._scheduledStartTime > now + 0.002) {
          source.onended = null;
          source.stop(0);
          source.disconnect();
        } else {
          source.onended = () => {
            try { source.disconnect(); } catch (_) {}
          };
          source.stop(now + 0.02);
        }
      } catch (e) {}
    };

    this.tracks.forEach(track => {
      if (!track) return;
      if (track.sourceNodes) {
        for (const [, source] of track.sourceNodes) {
          stopLoopTailSource(source);
        }
        track.sourceNodes.clear();
      }
      if (track.sourceNode) {
        stopLoopTailSource(track.sourceNode);
        track.sourceNode = null;
      }
    });

    // 2. Advance playback timing reference cleanly
    this.playbackEpoch++;
    this.playbackStartTime = now;
    this.playbackStartOffset = loopStart;
    this.playheadPosition = loopStart;

    // 3. Schedule target head chunk (honoring per-track offset) immediately starting seamlessly at 'now'
    this.tracks.forEach(track => {
      if (!track || !track.gainNode) return;
      const trackOffset = Number(track.offset) || 0;
      if (track.chunks && track.chunks.length > 0) {
        const relLoop = Math.max(0, loopStart - trackOffset);
        const trackTargetChunkIdx = this.getTrackChunkIndexAtTime(track, relLoop);
        for (const k of [trackTargetChunkIdx, trackTargetChunkIdx + 1]) {
          const headChunk = track.chunks[k];
          if (headChunk && headChunk.status === 'decoded' && headChunk.buffer) {
            this.scheduleSingleChunk(track, headChunk);
          }
        }
      } else if (track.buffer) {
        const dur = Number(track.duration) || track.buffer.duration || 0;
        if (loopStart < trackOffset + dur) {
          const source = this.audioCtx.createBufferSource();
          source.buffer = track.buffer;
          source.connect(track.gainNode);
          track.sourceNode = source;
          if (this.activeSources) this.activeSources.add(source);
          source.onended = () => {
            if (this.activeSources) this.activeSources.delete(source);
            try { source.disconnect(); } catch (e) {}
            if (track.sourceNode === source) track.sourceNode = null;
          };
          if (loopStart < trackOffset) {
            const startAt = now + (trackOffset - loopStart);
            source._scheduledStartTime = startAt;
            source.start(startAt, 0);
          } else {
            source._scheduledStartTime = now;
            source.start(now, loopStart - trackOffset);
          }
        }
      }
    });

    this.emit('time_update', { time: loopStart });
  }

  /**
   * High frequency loop to update playhead position and handle end of playback / loop
   * Backed by a low-rate setInterval heartbeat so background/throttled tabs never stall chunk lookahead,
   * loop wrap, end-of-song drain, or live recording timeline runway extension.
   */
  startPlayheadTracker() {
    this._lastRafPerfMs = performance.now();
    this._lastTrackerStepMs = this._lastRafPerfMs;
    this._telemetryFrameCounter = 0;

    const stepPlayhead = (fromRaf = true) => {
      if (!this.isPlaying || !this.audioCtx) return false;
      const nowPerf = performance.now();
      this._lastTrackerStepMs = nowPerf;

      if (fromRaf && window.zoomProfiler && typeof window.zoomProfiler.isRealtimeTracing === 'function' && window.zoomProfiler.isRealtimeTracing()) {
        const rafGapMs = this._lastRafPerfMs > 0 ? Math.max(0, nowPerf - this._lastRafPerfMs) : 0;
        this._lastRafPerfMs = nowPerf;
        this._telemetryFrameCounter++;
        if ((this._telemetryFrameCounter % 3) === 1 || rafGapMs > 28) {
          this.sampleStreamHealthTick(rafGapMs);
        }
      }

      const rawElapsed = Math.max(0, this.audioCtx.currentTime - this.playbackStartTime);
      const renderPos = this.playbackStartOffset + rawElapsed;

      // Offset visible playhead by system-reported output latency during normal playback so UI aligns closer to heard sound
      const outputLatSec = this.isRecording ? 0 : this.getEstimatedOutputLatencySec();
      const audibleElapsed = Math.max(0, rawElapsed - outputLatSec);
      const audiblePos = this.playbackStartOffset + audibleElapsed;

      if (this.isRecording) {
        const maxDur = this.maxSupportedDurationSec || 3600;
        const trackContentEnd = this.getTrackContentEnd();

        if (audiblePos >= maxDur) {
          this.playheadPosition = maxDur;
          this.emit('time_update', { time: this.playheadPosition });
          if (!this._maxRecordingDurationEmitted) {
            this._maxRecordingDurationEmitted = true;
            this.emit('max_recording_duration_reached', { maxDurationSec: maxDur, time: maxDur });
          }
          return false;
        }

        this.playheadPosition = audiblePos;
        this.extendLiveRecordingHorizon(audiblePos);

        // Schedule lookahead chunks only while Web Audio render head is still within existing tracks' content duration
        if (renderPos < trackContentEnd) {
          this.checkScheduleLookahead();
          this.prioritizeSeek(renderPos + 24.0);
        }

        this.emit('time_update', { time: this.playheadPosition });
        return true;
      }

      const totalDur = this.getTotalDuration();
      const endThreshold = this.isLooping ? this.loopEnd : totalDur;

      if (this.isLooping) {
        if (renderPos >= endThreshold) {
          this.performSeamlessLoop();
          return true;
        }
        this.playheadPosition = Math.min(endThreshold, audiblePos);
      } else {
        if (audiblePos >= endThreshold) {
          this.finishPlaybackAtEnd(totalDur);
          return false;
        }
        this.playheadPosition = Math.min(totalDur, audiblePos);
      }

      // Check lookahead scheduling using the Web Audio render head (only while renderPos is still inside project duration)
      if (renderPos < totalDur) {
        this.checkScheduleLookahead();
        this.prioritizeSeek(renderPos + 24.0);
      }

      this.emit('time_update', { time: this.playheadPosition });
      return true;
    };

    const rafTick = () => {
      if (stepPlayhead(true) && this.isPlaying) {
        this.rafId = requestAnimationFrame(rafTick);
      }
    };

    if (this.rafId) cancelAnimationFrame(this.rafId);
    if (this.playheadHeartbeatId) {
      clearInterval(this.playheadHeartbeatId);
      this.playheadHeartbeatId = null;
    }
    this.rafId = requestAnimationFrame(rafTick);
    this.playheadHeartbeatId = setInterval(() => {
      if (!this.isPlaying || !this.audioCtx) return;
      if (performance.now() - this._lastTrackerStepMs >= 165) {
        stepPlayhead(false);
      }
    }, 180);
  }

  stopPlayheadTracker() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.playheadHeartbeatId) {
      clearInterval(this.playheadHeartbeatId);
      this.playheadHeartbeatId = null;
    }
    this._lastRafPerfMs = 0;
    this._lastTrackerStepMs = 0;
    if (typeof window !== 'undefined' && window.zoomProfiler && typeof window.zoomProfiler.resetStreamWindow === 'function') {
      window.zoomProfiler.resetStreamWindow();
    }
  }

  /**
   * Get real-time peak levels for VU meters (zero-allocation reusable scratch buffer)
   */
  getTrackPeak(index) {
    const track = this.tracks[index];
    if (!track || !track.analyserNode || !this.isPlaying) return 0;

    const binCount = track.analyserNode.frequencyBinCount || 32;
    if (!this._analyserScratch || this._analyserScratch.length < binCount) {
      this._analyserScratch = new Uint8Array(Math.max(256, binCount));
    }
    const data = this._analyserScratch.subarray(0, binCount);
    track.analyserNode.getByteTimeDomainData(data);

    let maxVal = 0;
    for (let i = 0; i < binCount; i++) {
      const val = Math.abs((data[i] - 128) / 128);
      if (val > maxVal) maxVal = val;
    }
    return maxVal;
  }

  getMasterPeak() {
    if (!this.masterAnalyser || !this.isPlaying) return 0;
    const binCount = this.masterAnalyser.frequencyBinCount || 64;
    if (!this._analyserScratch || this._analyserScratch.length < binCount) {
      this._analyserScratch = new Uint8Array(Math.max(256, binCount));
    }
    const data = this._analyserScratch.subarray(0, binCount);
    this.masterAnalyser.getByteTimeDomainData(data);

    let maxVal = 0;
    for (let i = 0; i < binCount; i++) {
      const val = Math.abs((data[i] - 128) / 128);
      if (val > maxVal) maxVal = val;
    }
    return maxVal;
  }

  /**
   * Add a recorded audio buffer as a new track
   */
  addRecordedTrack(name, audioBuffer, offset = 0, color = '#ef4444', insertIndex = null, extraMetadata = {}) {
    this.resetLiveRecordingHorizon();
    const CHUNK_DURATION = 20.0;
    const duration = audioBuffer.duration;
    const numChunks = Math.max(1, Math.ceil(duration / CHUNK_DURATION));
    const chunks = [];
    const sampleRate = audioBuffer.sampleRate;

    for (let k = 0; k < numChunks; k++) {
      const chunkStartSec = k * CHUNK_DURATION;
      const chunkDurSec = Math.min(CHUNK_DURATION, duration - chunkStartSec);
      const startSample = Math.floor(chunkStartSec * sampleRate);
      const endSample = Math.min(audioBuffer.length, Math.floor((chunkStartSec + chunkDurSec) * sampleRate));
      const chunkSamples = Math.max(1, endSample - startSample);

      let chunkBuffer = null;
      if (numChunks === 1 && startSample === 0 && endSample === audioBuffer.length) {
        // Single-chunk take (<= 20s): reuse audioBuffer directly with zero duplicate allocation
        chunkBuffer = audioBuffer;
      } else if (chunkSamples > 0) {
        chunkBuffer = this._allocateAudioBuffer(audioBuffer.numberOfChannels, chunkSamples, sampleRate);
        for (let ch = 0; ch < audioBuffer.numberOfChannels; ch++) {
          chunkBuffer.getChannelData(ch).set(audioBuffer.getChannelData(ch).subarray(startSample, endSample));
        }
      }

      const peaks = this.computeBufferSlicePeaks(audioBuffer, startSample, endSample, chunkDurSec);

      chunks.push({
        index: k,
        startTime: chunkStartSec,
        duration: chunkDurSec,
        status: 'decoded',
        buffer: chunkBuffer,
        minPeaks: peaks.minPeaks,
        maxPeaks: peaks.maxPeaks,
        totalPoints: peaks.totalPoints
      });
    }

    return this.addRecordedTrackChunks(name, chunks, duration, offset, color, insertIndex, {
      ...extraMetadata,
      ...(numChunks === 1 ? { _singleChunkAudioBuffer: audioBuffer } : {})
    });
  }

  /**
   * Add a recorded track directly from pre-sliced 20-second AudioBuffer chunks (zero duplicate monolithic fullAudioBuffer)
   */
  addRecordedTrackChunks(name, chunks, duration, offset = 0, color = '#ef4444', insertIndex = null, extraMetadata = {}) {
    this.resetLiveRecordingHorizon();
    const cleanMeta = { ...(extraMetadata || {}) };
    const singleBuf = cleanMeta._singleChunkAudioBuffer || null;
    delete cleanMeta._singleChunkAudioBuffer;

    const idx = (insertIndex !== null && insertIndex !== undefined && insertIndex >= 0 && insertIndex <= this.tracks.length)
      ? insertIndex
      : this.tracks.length;

    const trackId = cleanMeta.trackId ||
      (this.state && this.state._makeShortId ? this.state._makeShortId(4) : Math.random().toString(36).slice(2, 6));

    const trackData = {
      index: idx,
      trackId,
      name: name || `Take ${idx + 1}`,
      url: '',
      offset: Math.max(0, Number(offset) || 0),
      duration,
      hasExplicitDuration: true,
      durationDetected: true,
      chunks,
      loader: null,
      mp3Decoder: null,
      fullAudioBuffer: singleBuf,
      fullAudioPromise: singleBuf ? Promise.resolve(singleBuf) : null,
      sourceBytes: null,
      sourceFormat: null,
      sourceBitDepth: null,
      waveformDirty: true,
      sourceNodes: new Map(),
      gainNode: null,
      analyserNode: null,
      sourceNode: null,
      color: color || '#ef4444',
      ...cleanMeta
    };

    this.tracks.splice(idx, 0, trackData);
    this.tracks.forEach((t, i) => { t.index = i; });
    this.reconnectAllTrackNodes();

    const totalDuration = this.getTotalDuration();
    if (this.loopEnd < totalDuration) this.loopEnd = totalDuration;

    if (this.state) {
      this.state.insertTrack({
        trackId,
        name: trackData.name,
        url: '',
        offset: trackData.offset,
        duration,
        color: trackData.color,
        ...cleanMeta
      }, { volume: 1.0, mute: false, solo: false }, idx);
    }

    this.emit('track_added', { trackIndex: idx, track: trackData, totalDuration });
    return trackData;
  }

  /**
   * Probe an HTMLVideoElement when decodeAudioData rejects on a video container to distinguish
   * silent videos (no audio stream) from unsupported codecs, and extract via captureStream when playable.
   */
  async _fallbackExtractAudioViaVideoElement(file, origErr) {
    if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      throw new Error(`Could not extract audio from "${file.name}": ${origErr?.message || origErr}`);
    }

    const blobUrl = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'auto';
    video.muted = false;
    video.volume = 0.0001; // Keep audio track active without audible speaker bleed during fallback capture
    video.playsInline = true;

    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out reading video container metadata')), 8000);
        video.onloadedmetadata = () => {
          clearTimeout(timer);
          resolve();
        };
        video.onerror = () => {
          clearTimeout(timer);
          reject(new Error('Unsupported video container or corrupted file'));
        };
        video.src = blobUrl;
      });

      if (
        video.mozHasAudio === false ||
        (video.audioTracks && typeof video.audioTracks.length === 'number' && video.audioTracks.length === 0)
      ) {
        throw new Error(`"${file.name}" does not contain an audio stream.`);
      }

      const captureFn = video.captureStream || video.mozCaptureStream;
      if (typeof captureFn === 'function' && typeof MediaRecorder !== 'undefined') {
        const stream = captureFn.call(video);
        const audioTracks = stream.getAudioTracks();
        if (!audioTracks || audioTracks.length === 0) {
          throw new Error(`"${file.name}" does not contain an audio stream.`);
        }
        const audioOnlyStream = new MediaStream(audioTracks);
        const mimeCand = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find(
          (m) => typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(m)
        ) || '';
        const recorder = mimeCand ? new MediaRecorder(audioOnlyStream, { mimeType: mimeCand }) : new MediaRecorder(audioOnlyStream);
        const chunks = [];
        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunks.push(ev.data);
        };

        const recDone = new Promise((resolve, reject) => {
          recorder.onstop = () => resolve();
          recorder.onerror = (ev) => reject(ev.error || new Error('MediaRecorder audio extraction failed'));
        });

        recorder.start();
        video.playbackRate = Math.min(4.0, Math.max(1.0, (video.duration && video.duration <= 60) ? 2.0 : 1.0));
        video.playbackRate = 1.0; // Keep pitch/timing 1:1 exact
        await video.play();
        await new Promise((resolve) => {
          video.onended = resolve;
          video.onerror = resolve;
        });
        if (recorder.state !== 'inactive') recorder.stop();
        await recDone;

        const capturedBlob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
        const capturedAb = await capturedBlob.arrayBuffer();
        return await this.decodeAudio(capturedAb, { detachInput: true });
      }

      throw new Error(`Could not decode audio stream in "${file.name}" (${origErr?.message || 'unsupported audio codec'}).`);
    } finally {
      try { video.pause(); } catch (_) {}
      try { video.removeAttribute('src'); video.load(); } catch (_) {}
      try { URL.revokeObjectURL(blobUrl); } catch (_) {}
    }
  }

  /**
   * Extract and decode the audio stream from any standalone audio or video File/Blob.
   * - Video files (.mp4, .mov, .m4v, .webm, .mkv, video/*): extracts ONLY the decoded PCM AudioBuffer
   *   and immediately discards the compressed container bytes (treated like WAV samples, sourceBytes = null).
   * - Standalone .mp3 / .flac files: preserves untouched sourceBytes for Smart-Hybrid zero-transcode pass-through.
   * - Standalone .wav / .m4a / .aac / .ogg / .opus / .aiff files: keeps only decoded PCM samples (sourceBytes = null).
   */
  async extractAudioFromMediaFile(file) {
    if (!file) throw new Error('No media file provided.');
    const t0 = performance.now();
    const filename = String(file.name || 'Imported Track');
    const isVideo = this._isVideoPathOrMime(filename, file.type || '');
    this._logIoDiag('MEDIA_EXTRACT_START', {
      filename,
      byteSize: file.size || 0,
      mime: file.type || '',
      isVideo
    }, 'info', 'AUDIO_DECODE');

    try {
      const ab = await file.arrayBuffer();

      if (isVideo) {
        let audioBuffer;
        let usedVideoElementFallback = false;
        try {
          audioBuffer = await this.decodeAudio(ab, { detachInput: true });
        } catch (err) {
          usedVideoElementFallback = true;
          audioBuffer = await this._fallbackExtractAudioViaVideoElement(file, err);
        }
        if (!audioBuffer || audioBuffer.length === 0) {
          throw new Error(`"${filename}" contains no audible audio samples.`);
        }
        this._logIoDiag('MEDIA_EXTRACT_DONE', {
          filename,
          isVideo: true,
          usedVideoElementFallback,
          sampleRate: audioBuffer.sampleRate,
          channels: audioBuffer.numberOfChannels,
          durationSec: Number(audioBuffer.duration.toFixed(2)),
          elapsedMs: Number((performance.now() - t0).toFixed(1))
        }, 'info', 'AUDIO_DECODE');
        return {
          audioBuffer,
          isVideo: true,
          sourceBytes: null,
          sourceFormat: null,
          sourceBitDepth: null
        };
      }

      // Standalone audio file
      const u8 = new Uint8Array(ab);
      let detected = null;
      if (typeof window !== 'undefined' && window.FlacCodec && typeof window.FlacCodec.detectAudioFormatInfo === 'function') {
        detected = window.FlacCodec.detectAudioFormatInfo(u8);
      }
      const fmt = (detected && detected.format) || this._inferAudioFormatFromPath(filename);
      const keepCompressed = (fmt === 'mp3' || fmt === 'flac');

      let audioBuffer;
      if (keepCompressed) {
        // decodeAudio slices internally when detachInput is false, keeping u8 intact for Smart-Hybrid pass-through
        audioBuffer = await this.decodeAudio(ab, { detachInput: false });
        this._logIoDiag('MEDIA_EXTRACT_DONE', {
          filename,
          isVideo: false,
          keptCompressedFormat: fmt,
          sampleRate: audioBuffer.sampleRate,
          channels: audioBuffer.numberOfChannels,
          durationSec: Number(audioBuffer.duration.toFixed(2)),
          elapsedMs: Number((performance.now() - t0).toFixed(1))
        }, 'info', 'AUDIO_DECODE');
        return {
          audioBuffer,
          isVideo: false,
          sourceBytes: u8,
          sourceFormat: fmt,
          sourceBitDepth: (detected && detected.bitDepth) || null
        };
      }

      // WAV, M4A, AAC, OGG, OPUS, AIFF: store only decoded PCM samples in the project
      audioBuffer = await this.decodeAudio(ab, { detachInput: true });
      this._logIoDiag('MEDIA_EXTRACT_DONE', {
        filename,
        isVideo: false,
        keptCompressedFormat: null,
        sampleRate: audioBuffer.sampleRate,
        channels: audioBuffer.numberOfChannels,
        durationSec: Number(audioBuffer.duration.toFixed(2)),
        elapsedMs: Number((performance.now() - t0).toFixed(1))
      }, 'info', 'AUDIO_DECODE');
      return {
        audioBuffer,
        isVideo: false,
        sourceBytes: null,
        sourceFormat: null,
        sourceBitDepth: null
      };
    } catch (err) {
      this._logIoDiag('MEDIA_EXTRACT_ERROR', {
        filename,
        isVideo,
        error: err && err.message ? err.message : String(err)
      }, 'error', 'AUDIO_DECODE');
      throw err;
    }
  }

  /**
   * Append an imported audio or video-extracted track to the timeline.
   * Video-extracted audio (even from lossy codecs inside MP4/MOV/WebM) stores only PCM samples (sourceBytes = null).
   */
  addImportedMediaTrack(options = {}) {
    const {
      name,
      audioBuffer,
      offset = 0,
      color = '#00f2fe',
      insertIndex = null,
      sourceBytes = null,
      sourceFormat = null,
      sourceBitDepth = null
    } = options;

    const track = this.addRecordedTrack(name, audioBuffer, offset, color, insertIndex);
    if (track && sourceBytes && sourceBytes.byteLength > 0 && (sourceFormat === 'mp3' || sourceFormat === 'flac')) {
      track.sourceBytes = sourceBytes;
      track.sourceFormat = sourceFormat;
      track.sourceBitDepth = sourceBitDepth || null;
      track.waveformDirty = false;
    } else if (track) {
      track.sourceBytes = null;
      track.sourceFormat = null;
      track.sourceBitDepth = null;
      track.waveformDirty = true;
    }
    return track;
  }

  /**
   * Irreversibly delete a track at trackIndex, stopping & disconnecting its Web Audio nodes
   */
  deleteTrack(trackIndex) {
    if (trackIndex < 0 || trackIndex >= this.tracks.length) return null;
    const removedTrack = this.tracks[trackIndex];
    if (removedTrack) {
      removedTrack._deleted = true;
      if (removedTrack.sourceNodes) {
        for (const [, src] of removedTrack.sourceNodes) {
          try {
            src.onended = null;
            src.stop(0);
          } catch (_) {}
          try { src.disconnect(); } catch (_) {}
          if (this.activeSources) this.activeSources.delete(src);
        }
        removedTrack.sourceNodes.clear();
      }
      if (removedTrack.sourceNode) {
        try {
          removedTrack.sourceNode.onended = null;
          removedTrack.sourceNode.stop(0);
        } catch (_) {}
        try { removedTrack.sourceNode.disconnect(); } catch (_) {}
        if (this.activeSources) this.activeSources.delete(removedTrack.sourceNode);
        removedTrack.sourceNode = null;
      }
      if (removedTrack.gainNode) {
        try { removedTrack.gainNode.disconnect(); } catch (_) {}
        removedTrack.gainNode = null;
      }
      if (removedTrack.analyserNode) {
        try { removedTrack.analyserNode.disconnect(); } catch (_) {}
        removedTrack.analyserNode = null;
      }
      removedTrack.chunks = [];
      removedTrack.fullAudioBuffer = null;
      removedTrack.fullAudioPromise = null;
      removedTrack.sourceBytes = null;
      if (removedTrack.loader) {
        removedTrack.loader.fullBuffer = null;
        removedTrack.loader.fetchPromise = null;
      }
      removedTrack.mp3Decoder = null;
    }

    this.tracks.splice(trackIndex, 1);
    this.tracks.forEach((t, i) => {
      if (t) t.index = i;
    });

    if (this.state && typeof this.state.deleteTrack === 'function') {
      this.state.deleteTrack(trackIndex);
    }

    const totalDuration = this.getTotalDuration();
    if (this.tracks.length === 0) {
      if (this.isPlaying) {
        this.stop();
      }
      this.loopEnd = 0;
      this.playheadPosition = 0;
      if (this.state) this.state.setCurrentTime(0);
    } else {
      if (this.loopEnd > totalDuration || this.loopEnd <= 0) {
        this.loopEnd = totalDuration;
      }
      if (this.playheadPosition > totalDuration) {
        this.seek(0);
      }
      this.updateAllGains();
    }

    this.emit('track_deleted', { trackIndex, removedTrack, totalDuration });
    return removedTrack;
  }

  /**
   * Retrieve full AudioBuffer for any track (project audio or recorded take)
   */
  async getTrackAudioBuffer(trackIndex) {
    const track = this.tracks[trackIndex];
    if (!track) throw new Error(`Track ${trackIndex} not found`);

    if (track.fullAudioBuffer) {
      return track.fullAudioBuffer;
    }

    if (track.loader) {
      try {
        const bytes = await track.loader.ensureBuffer();
        if (bytes && bytes.length > 0) {
          const raw = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
          const decoded = await this.decodeAudio(raw);
          track.fullAudioBuffer = decoded;
          return decoded;
        }
      } catch (e) {
        console.warn(`Direct decodeAudio failed for track ${trackIndex}, will stitch decoded chunks:`, e);
      }
    }

    if (track.chunks && track.chunks.length > 0) {
      for (let k = 0; k < track.chunks.length; k++) {
        if (track.chunks[k].status !== 'decoded') {
          await this.decodeTrackChunk(trackIndex, k);
        }
      }

      const firstChunk = track.chunks.find(c => c.buffer);
      if (!firstChunk) throw new Error(`No decoded audio data for track ${trackIndex}`);

      const sampleRate = firstChunk.buffer.sampleRate;
      const numChannels = firstChunk.buffer.numberOfChannels;
      const totalFrames = track.chunks.reduce((acc, c) => acc + (c.buffer ? c.buffer.length : 0), 0);

      const ctx = this.getOrCreateAudioContext() || new (window.AudioContext || window.webkitAudioContext)();
      const stitched = ctx.createBuffer(numChannels, totalFrames, sampleRate);

      let frameOffset = 0;
      for (const chunk of track.chunks) {
        if (!chunk.buffer) continue;
        for (let ch = 0; ch < numChannels; ch++) {
          stitched.getChannelData(ch).set(chunk.buffer.getChannelData(ch), frameOffset);
        }
        frameOffset += chunk.buffer.length;
      }
      if (stitched.duration <= 45) {
        track.fullAudioBuffer = stitched;
      }
      return stitched;
    }

    throw new Error(`Unable to load audio for track ${trackIndex}`);
  }

  /**
   * Encode AudioBuffer to 16-bit or 24-bit PCM WAV Uint8Array / Blob
   */
  audioBufferToWavBytes(buffer, requestedBitDepth = 16) {
    const numChannels = buffer.numberOfChannels;
    const sampleRate = buffer.sampleRate;
    const format = 1; // PCM
    const bitDepth = requestedBitDepth === 24 ? 24 : 16;
    const numFrames = buffer.length;
    const bytesPerSample = bitDepth / 8;
    const blockAlign = numChannels * bytesPerSample;
    const dataSize = numFrames * blockAlign;
    const headerSize = 44;
    const totalSize = headerSize + dataSize;
    const arrayBuffer = new ArrayBuffer(totalSize);
    const view = new DataView(arrayBuffer);
    const u8 = new Uint8Array(arrayBuffer);

    function writeString(offset, string) {
      for (let i = 0; i < string.length; i++) {
        view.setUint8(offset + i, string.charCodeAt(i));
      }
    }

    writeString(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeString(8, 'WAVE');
    writeString(12, 'fmt ');
    view.setUint32(16, 16, true); // Subchunk1Size
    view.setUint16(20, format, true); // AudioFormat PCM
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * blockAlign, true); // ByteRate
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitDepth, true);
    writeString(36, 'data');
    view.setUint32(40, dataSize, true);

    const channels = [];
    for (let ch = 0; ch < numChannels; ch++) {
      channels.push(buffer.getChannelData(ch));
    }

    let offset = 44;
    if (bitDepth === 24) {
      for (let i = 0; i < numFrames; i++) {
        for (let ch = 0; ch < numChannels; ch++) {
          let s = channels[ch][i];
          s = s >= 1.0 ? 1.0 : (s <= -1.0 ? -1.0 : s);
          const int24 = s < 0
            ? Math.max(-8388608, Math.round(s * 8388608))
            : Math.min(8388607, Math.round(s * 8388607));
          u8[offset] = int24 & 0xFF;
          u8[offset + 1] = (int24 >> 8) & 0xFF;
          u8[offset + 2] = (int24 >> 16) & 0xFF;
          offset += 3;
        }
      }
    } else {
      for (let i = 0; i < numFrames; i++) {
        for (let ch = 0; ch < numChannels; ch++) {
          let sample = channels[ch][i];
          sample = Math.max(-1, Math.min(1, sample));
          const intSample = sample < 0 ? Math.max(-32768, Math.round(sample * 0x8000)) : Math.min(32767, Math.round(sample * 0x7FFF));
          view.setInt16(offset, intSample, true);
          offset += 2;
        }
      }
    }

    return u8;
  }

  audioBufferToWav(buffer, bitDepth = 16) {
    const bytes = this.audioBufferToWavBytes(buffer, bitDepth);
    return new Blob([bytes], { type: 'audio/wav' });
  }

  /**
   * Encode AudioBuffer to MP3 Uint8Array / Blob using lamejs
   */
  audioBufferToMp3Bytes(buffer, kbps = 192) {
    if (typeof lamejs === 'undefined') {
      throw new Error('MP3 encoder (lamejs) is not loaded.');
    }
    const numChannels = buffer.numberOfChannels;
    const sampleRate = buffer.sampleRate;
    const mp3encoder = new lamejs.Mp3Encoder(numChannels, sampleRate, kbps);
    const mp3Data = [];
    let totalBytes = 0;
    const numFrames = buffer.length;
    const chunkSize = 1152;

    const left = buffer.getChannelData(0);
    const right = numChannels > 1 ? buffer.getChannelData(1) : left;

    for (let i = 0; i < numFrames; i += chunkSize) {
      const end = Math.min(i + chunkSize, numFrames);
      const len = end - i;
      const leftChunk = new Int16Array(len);
      const rightChunk = new Int16Array(len);

      for (let j = 0; j < len; j++) {
        let sL = Math.max(-1, Math.min(1, left[i + j]));
        leftChunk[j] = sL < 0 ? sL * 0x8000 : sL * 0x7FFF;
        if (numChannels > 1) {
          let sR = Math.max(-1, Math.min(1, right[i + j]));
          rightChunk[j] = sR < 0 ? sR * 0x8000 : sR * 0x7FFF;
        } else {
          rightChunk[j] = leftChunk[j];
        }
      }

      const mp3buf = (numChannels === 1)
        ? mp3encoder.encodeBuffer(leftChunk)
        : mp3encoder.encodeBuffer(leftChunk, rightChunk);
      if (mp3buf.length > 0) {
        const chunkU8 = new Uint8Array(mp3buf.buffer, mp3buf.byteOffset, mp3buf.byteLength);
        const copy = new Uint8Array(chunkU8.byteLength);
        copy.set(chunkU8);
        mp3Data.push(copy);
        totalBytes += copy.byteLength;
      }
    }

    const tail = mp3encoder.flush();
    if (tail.length > 0) {
      const tailU8 = new Uint8Array(tail.buffer, tail.byteOffset, tail.byteLength);
      const copy = new Uint8Array(tailU8.byteLength);
      copy.set(tailU8);
      mp3Data.push(copy);
      totalBytes += copy.byteLength;
    }

    const merged = new Uint8Array(totalBytes);
    let pos = 0;
    for (let i = 0; i < mp3Data.length; i++) {
      merged.set(mp3Data[i], pos);
      pos += mp3Data[i].byteLength;
    }
    return merged;
  }

  audioBufferToMp3(buffer, kbps = 192) {
    const bytes = this.audioBufferToMp3Bytes(buffer, kbps);
    return new Blob([bytes], { type: 'audio/mpeg' });
  }

  /**
   * Encode AudioBuffer to 16-bit or 24-bit native FLAC Uint8Array / Blob via lazy-loaded libflac WASM
   */
  async audioBufferToFlacBytes(buffer, bitDepth = 16) {
    if (typeof window === 'undefined' || !window.FlacCodec || typeof window.FlacCodec.encodeAudioBufferToFlac !== 'function') {
      throw new Error('FLAC codec (flac-codec.js) is not loaded.');
    }
    return await window.FlacCodec.encodeAudioBufferToFlac(buffer, {
      bitDepth: bitDepth === 24 ? 24 : 16,
      compressionLevel: 5
    });
  }

  async audioBufferToFlac(buffer, bitDepth = 16) {
    const bytes = await this.audioBufferToFlacBytes(buffer, bitDepth);
    return new Blob([bytes], { type: 'audio/flac' });
  }

  async _encodeBufferByFormat(buffer, format = 'flac', bitDepth = 16) {
    const cleanFmt = String(format || 'flac').toLowerCase();
    const cleanDepth = bitDepth === 24 ? 24 : 16;
    if (cleanFmt === 'mp3') {
      return { blob: this.audioBufferToMp3(buffer, 192), ext: 'mp3', depthSuffix: '' };
    }
    if (cleanFmt === 'flac') {
      const blob = await this.audioBufferToFlac(buffer, cleanDepth);
      return { blob, ext: 'flac', depthSuffix: `_${cleanDepth}bit` };
    }
    return { blob: this.audioBufferToWav(buffer, cleanDepth), ext: 'wav', depthSuffix: `_${cleanDepth}bit` };
  }

  /**
   * Export Full Mix applying volume, mute, and solo settings (supports FLAC 16/24-bit, WAV 16/24-bit, MP3 192k)
   */
  async exportFullMix(format = 'flac', bitDepth = 16) {
    const t0 = performance.now();
    const slugFn = (typeof window !== 'undefined' && window.ProjectBundle && window.ProjectBundle.slugifyName)
      ? window.ProjectBundle.slugifyName
      : (s) => String(s || 'nanodaw-mix').replace(/[\s/\\:]+/g, '_');
    const projectSlug = slugFn(this.state?.project?.title || 'nanodaw-mix', 'nanodaw-mix');
    const tracks = this.tracks;
    if (!tracks || tracks.length === 0) throw new Error('No tracks available to export');

    this._logIoDiag('MIX_EXPORT_START', {
      format,
      bitDepth,
      trackCount: tracks.length
    }, 'info', 'AUDIO_ENCODE');

    const trackBuffers = [];
    let maxEndSec = 0;
    let highestSr = this.audioCtx?.sampleRate || 0;

    for (let i = 0; i < tracks.length; i++) {
      const buf = await this.getTrackAudioBuffer(i);
      trackBuffers[i] = buf;
      if (buf.sampleRate > highestSr) highestSr = buf.sampleRate;
      const endSec = (tracks[i].offset || 0) + buf.duration;
      if (endSec > maxEndSec) maxEndSec = endSec;
    }

    const sampleRate = highestSr || 48000;
    const totalSamples = Math.max(sampleRate, Math.ceil(maxEndSec * sampleRate));
    const OfflineCtxClass = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const offlineCtx = new OfflineCtxClass(2, totalSamples, sampleRate);

    const states = this.state.tracksState;
    const hasAnySolo = states.some(s => s && s.solo);

    for (let i = 0; i < tracks.length; i++) {
      const trackState = states[i] || { volume: 1.0, mute: false, solo: false };
      if (trackState.mute) continue;
      if (hasAnySolo && !trackState.solo) continue;

      const effectiveVolume = (typeof trackState.volume === 'number' ? trackState.volume : 1.0) * this.masterVolume;
      if (effectiveVolume <= 0.001) continue;

      const buf = trackBuffers[i];
      const source = offlineCtx.createBufferSource();
      source.buffer = buf;

      const gain = offlineCtx.createGain();
      gain.gain.value = effectiveVolume;

      source.connect(gain);
      gain.connect(offlineCtx.destination);

      const rawOffsetSec = Number(tracks[i].offset) || 0;
      if (rawOffsetSec >= 0) {
        source.start(rawOffsetSec);
      } else {
        const skipSec = -rawOffsetSec;
        if (skipSec < buf.duration) {
          source.start(0, skipSec);
        }
      }
    }

    const rendered = await offlineCtx.startRendering();
    const { blob, ext, depthSuffix } = await this._encodeBufferByFormat(rendered, format, bitDepth);
    const filename = `${projectSlug}_full-mix${depthSuffix}.${ext}`;
    this._logIoDiag('MIX_EXPORT_DONE', {
      filename,
      format: ext,
      bitDepth,
      outBytes: blob.size,
      durationSec: Number(rendered.duration.toFixed(2)),
      elapsedMs: Number((performance.now() - t0).toFixed(1))
    }, 'info', 'AUDIO_ENCODE');
    return { blob, filename };
  }

  /**
   * Export individual track stem preceded with sample-accurate silence and amplitude ramp (FLAC 16/24, WAV 16/24, MP3)
   */
  async exportTrack(trackIndex, format = 'flac', bitDepth = 16) {
    const t0 = performance.now();
    const track = this.tracks[trackIndex];
    if (!track) throw new Error(`Track ${trackIndex} not found`);

    this._logIoDiag('STEM_EXPORT_START', {
      trackIndex,
      trackName: track.name,
      format,
      bitDepth
    }, 'info', 'AUDIO_ENCODE');

    const slugFn = (typeof window !== 'undefined' && window.ProjectBundle && window.ProjectBundle.slugifyName)
      ? window.ProjectBundle.slugifyName
      : (s) => String(s || 'track').replace(/[\s/\\:]+/g, '_');
    const projectSlug = slugFn(this.state?.project?.title || 'nanodaw', 'nanodaw');
    const trackSlug = slugFn(track.name || `track-${trackIndex + 1}`, `track-${trackIndex + 1}`);

    const rawBuffer = await this.getTrackAudioBuffer(trackIndex);
    const rawOffsetSec = Number(track.offset) || 0;
    const sampleRate = rawBuffer.sampleRate;
    const numChannels = rawBuffer.numberOfChannels;
    const skipSamples = rawOffsetSec < 0
      ? Math.min(rawBuffer.length, Math.round((-rawOffsetSec) * sampleRate))
      : 0;
    const offsetSamples = rawOffsetSec > 0 ? Math.round(rawOffsetSec * sampleRate) : 0;
    const activeSrcSamples = Math.max(0, rawBuffer.length - skipSamples);
    const totalSamples = Math.max(1, offsetSamples + activeSrcSamples);

    const OfflineCtxClass = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const offlineCtx = new OfflineCtxClass(numChannels, totalSamples, sampleRate);
    const outBuffer = offlineCtx.createBuffer(numChannels, totalSamples, sampleRate);

    // Pre-offset silence (when offset > 0) or clipped start at t=0 (when offset < 0) with a smooth 15ms cosine ramp
    const rampSeconds = 0.015;
    const rampSamples = Math.min(activeSrcSamples, Math.round(sampleRate * rampSeconds));

    for (let ch = 0; ch < numChannels; ch++) {
      const srcData = rawBuffer.getChannelData(ch);
      const dstData = outBuffer.getChannelData(ch);
      if (activeSrcSamples > 0) {
        dstData.set(srcData.subarray(skipSamples, skipSamples + activeSrcSamples), offsetSamples);
      }

      // Amplitude ramp to soften the start transition
      for (let i = 0; i < rampSamples; i++) {
        const gain = 0.5 * (1 - Math.cos(Math.PI * (i / rampSamples)));
        dstData[offsetSamples + i] *= gain;
      }
    }

    const { blob, ext, depthSuffix } = await this._encodeBufferByFormat(outBuffer, format, bitDepth);
    const filename = `${projectSlug}_${trackSlug}_offset_${rawOffsetSec.toFixed(2)}s${depthSuffix}.${ext}`;
    this._logIoDiag('STEM_EXPORT_DONE', {
      trackIndex,
      trackName: track.name,
      filename,
      format: ext,
      bitDepth,
      outBytes: blob.size,
      elapsedMs: Number((performance.now() - t0).toFixed(1))
    }, 'info', 'AUDIO_ENCODE');
    return { blob, filename };
  }

  /**
   * Package complete multitrack project into a single self-contained <projectSlug>.nanodaw archive.
   * Implements Smart Hybrid & Zero-Transcode Pass-Through:
   *  - Untouched MP3 tracks pass their original sourceBytes straight through in BOTH MP3 and FLAC bundle modes.
   *  - Untouched FLAC tracks at matching bitDepth pass their original sourceBytes straight through with 0 re-encoding.
   *  - New recordings / WAV tracks / edited waveforms encode raw unpadded clip audio once and cache sourceBytes.
   */
  async exportProjectBundle(options = {}) {
    if (typeof window === 'undefined' || !window.ProjectBundle) {
      throw new Error('ProjectBundle packager (project-bundle.js) is not loaded.');
    }

    const PB = window.ProjectBundle;
    const targetFormat = String(options.format || 'flac').toLowerCase() === 'mp3' ? 'mp3' : 'flac';
    const targetBitDepth = options.bitDepth === 24 ? 24 : 16;
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

    const projectTitle = String(options.projectTitle || this.state?.project?.title || 'Untitled Project').trim() || 'Untitled Project';
    const projectSlug = PB.slugifyName(projectTitle, 'nanodaw-project');
    const projectId = this.state?.project?.projectId || PB.generateShortId(6);
    if (this.state && this.state.project) {
      this.state.project.projectId = projectId;
    }

    const tracks = this.tracks || [];
    const manifestTracks = [];
    const zipEntries = [];
    let passthroughCount = 0;
    let encodedCount = 0;
    const bundleT0 = performance.now();

    this._logIoDiag('BUNDLE_EXPORT_START', {
      projectTitle,
      trackCount: tracks.length,
      targetFormat,
      targetBitDepth
    }, 'info', 'FILE_SAVE');

    for (let i = 0; i < tracks.length; i++) {
      const track = tracks[i];
      if (!track) continue;

      if (!track.trackId) {
        track.trackId = PB.generateShortId(4);
      }
      if (this.state?.project?.tracks?.[i]) {
        this.state.project.tracks[i].trackId = track.trackId;
      }

      // Ensure sourceBytes are populated if track came from a URL/bundle loader and was never modified
      if (!track.sourceBytes && !track.waveformDirty && track.loader) {
        try {
          const loadedBytes = await track.loader.ensureBuffer();
          if (loadedBytes && loadedBytes.byteLength > 0) {
            track.sourceBytes = loadedBytes;
            if (window.FlacCodec && typeof window.FlacCodec.detectAudioFormatInfo === 'function') {
              const info = window.FlacCodec.detectAudioFormatInfo(loadedBytes);
              if (info.format) track.sourceFormat = info.format;
              if (info.bitDepth) track.sourceBitDepth = info.bitDepth;
            }
          }
        } catch (_) {}
      }

      const hasCleanSource = Boolean(!track.waveformDirty && track.sourceBytes && track.sourceBytes.byteLength > 0);
      let outBytes = null;
      let outExt = targetFormat;
      let outBitDepth = targetFormat === 'flac' ? targetBitDepth : null;

      if (hasCleanSource && track.sourceFormat === 'mp3') {
        // Smart Hybrid + Zero-Transcode: untouched MP3 passes straight through in BOTH MP3 and FLAC bundle modes!
        outBytes = track.sourceBytes;
        outExt = 'mp3';
        outBitDepth = null;
        passthroughCount++;
        if (onProgress) {
          onProgress({
            stage: 'passthrough',
            trackIndex: i,
            totalTracks: tracks.length,
            trackName: track.name,
            detail: `Keeping original MP3 (${track.name})`
          });
        }
      } else if (
        targetFormat === 'flac' &&
        hasCleanSource &&
        track.sourceFormat === 'flac' &&
        track.sourceBitDepth === targetBitDepth
      ) {
        // Zero-Transcode FLAC pass-through when bit-depth matches
        outBytes = track.sourceBytes;
        outExt = 'flac';
        outBitDepth = targetBitDepth;
        passthroughCount++;
        if (onProgress) {
          onProgress({
            stage: 'passthrough',
            trackIndex: i,
            totalTracks: tracks.length,
            trackName: track.name,
            detail: `Keeping original ${targetBitDepth}-bit FLAC (${track.name})`
          });
        }
      } else if (targetFormat === 'mp3') {
        if (onProgress) {
          onProgress({
            stage: 'encoding',
            trackIndex: i,
            totalTracks: tracks.length,
            trackName: track.name,
            detail: `Encoding "${track.name}" to MP3 (192 kbps)...`
          });
        }
        const rawBuf = await this.getTrackAudioBuffer(i);
        outBytes = this.audioBufferToMp3Bytes(rawBuf, 192);
        outExt = 'mp3';
        outBitDepth = null;
        encodedCount++;

        // Preserve lossless FLAC sourceBytes in RAM if track already has clean lossless source; otherwise cache MP3 bytes
        const hasLosslessInRam = Boolean(hasCleanSource && track.sourceFormat === 'flac');
        if (!hasLosslessInRam) {
          track.sourceBytes = outBytes;
          track.sourceFormat = 'mp3';
          track.sourceBitDepth = null;
          track.waveformDirty = false;
        }
      } else {
        if (onProgress) {
          onProgress({
            stage: 'encoding',
            trackIndex: i,
            totalTracks: tracks.length,
            trackName: track.name,
            detail: `Encoding "${track.name}" to ${targetBitDepth}-bit FLAC...`
          });
        }
        const rawBuf = await this.getTrackAudioBuffer(i);
        outBytes = await this.audioBufferToFlacBytes(rawBuf, targetBitDepth);
        outExt = 'flac';
        outBitDepth = targetBitDepth;
        encodedCount++;

        // Preserve higher 24-bit clean FLAC in RAM if user exports a 16-bit copy; otherwise cache newly encoded FLAC
        const hasHigherFlacInRam = Boolean(hasCleanSource && track.sourceFormat === 'flac' && track.sourceBitDepth === 24 && targetBitDepth === 16);
        if (!hasHigherFlacInRam) {
          track.sourceBytes = outBytes;
          track.sourceFormat = 'flac';
          track.sourceBitDepth = targetBitDepth;
          track.waveformDirty = false;
        }
      }

      const numStr = String(i + 1).padStart(2, '0');
      const trkSlug = PB.slugifyName(track.name || `track-${numStr}`, `track-${numStr}`);
      const bundleRelPath = `tracks/t${numStr}_${track.trackId}_${trkSlug}.${outExt}`;

      this._logIoDiag(
        (hasCleanSource && (track.sourceFormat === 'mp3' || (targetFormat === 'flac' && track.sourceFormat === 'flac' && track.sourceBitDepth === targetBitDepth)))
          ? 'BUNDLE_TRACK_PASSTHROUGH'
          : 'BUNDLE_TRACK_ENCODED',
        {
          trackIndex: i,
          name: track.name,
          format: outExt,
          bitDepth: outBitDepth,
          bytes: outBytes ? outBytes.byteLength : 0
        },
        'info',
        'AUDIO_ENCODE'
      );

      zipEntries.push({
        name: bundleRelPath,
        data: outBytes
      });

      const tState = this.state?.tracksState?.[i] || { volume: 1.0, mute: false, solo: false };
      manifestTracks.push({
        trackId: track.trackId,
        name: track.name || `Track ${i + 1}`,
        url: bundleRelPath,
        bundleFile: bundleRelPath,
        format: outExt,
        bitDepth: outBitDepth,
        offset: Number((track.offset || 0).toFixed(4)),
        duration: Number((track.duration || 0).toFixed(4)),
        volume: Number((typeof tState.volume === 'number' ? tState.volume : 1.0).toFixed(3)),
        mute: Boolean(tState.mute),
        solo: Boolean(tState.solo),
        color: track.color || '#00f2fe',
        ...(track.isGeneratedMetronome ? { isGeneratedMetronome: true, tempo: track.tempo } : {})
      });
    }

    const tempoVal = this.state?.project?.tempo || this.state?.project?.bpm || 120;
    const rawPlayhead = this.isPlaying
      ? this.playheadPosition
      : (typeof this.state?.currentTime === 'number' ? this.state.currentTime : this.playheadPosition);
    const savedPlayheadTime = Number(Math.max(0, rawPlayhead || 0).toFixed(3));
    const savedZoom = Math.round(this.state?.zoom || 60);

    const manifest = {
      nanodawBundleVersion: 1,
      projectId,
      title: projectTitle,
      tempo: tempoVal,
      bpm: tempoVal,
      timeSignature: this.state?.project?.timeSignature || [4, 4],
      countdownLanding: (this.state && typeof this.state.getProjectCountdownLanding === 'function')
        ? this.state.getProjectCountdownLanding()
        : (this.state?.project?.countdownLanding || 'first_in_session'),
      playheadTime: savedPlayheadTime,
      zoom: savedZoom,
      selectedTrackIndex: this.state?.selectedTrackIndex || 0,
      masterVolume: Number((typeof this.masterVolume === 'number' ? this.masterVolume : 1.0).toFixed(3)),
      isLooping: Boolean(this.isLooping),
      exportedAt: new Date().toISOString(),
      bundleAudioPreference: {
        format: targetFormat,
        bitDepth: targetFormat === 'flac' ? targetBitDepth : null
      },
      tracks: manifestTracks,
      markers: (this.state?.markers || []).map(m => ({
        name: m.name,
        time: Number(m.time.toFixed(3)),
        color: m.color
      }))
    };

    const allEntries = [
      { name: 'project.json', data: JSON.stringify(manifest, null, 2) },
      ...zipEntries
    ];

    if (onProgress) {
      onProgress({
        stage: 'packaging',
        trackIndex: tracks.length,
        totalTracks: tracks.length,
        detail: 'Packaging .nanodaw archive...'
      });
    }

    const zipBytes = PB.buildProjectZip(allEntries);
    const filename = `${projectSlug}.nanodaw`;
    const blob = new Blob([zipBytes], { type: 'application/octet-stream' });

    this._logIoDiag('BUNDLE_EXPORT_DONE', {
      filename,
      trackCount: manifestTracks.length,
      passthroughCount,
      encodedCount,
      totalBytes: zipBytes.byteLength,
      elapsedMs: Number((performance.now() - bundleT0).toFixed(1))
    }, 'info', 'FILE_SAVE');

    // Saving the entire project resets the unsaved-local-changes flag
    if (this.state && typeof this.state.clearUnsavedChanges === 'function') {
      this.state.clearUnsavedChanges();
    }

    return {
      blob,
      zipBytes,
      filename,
      manifest,
      stats: {
        trackCount: manifestTracks.length,
        passthroughCount,
        encodedCount,
        totalBytes: zipBytes.byteLength
      }
    };
  }

  // =========================================================================
  // Detailed Edit Mode — Sample-Accurate Waveform Operations & 1-Level Undo
  // =========================================================================

  _allocateAudioBuffer(numChannels, numFrames, sampleRate) {
    const ch = Math.max(1, numChannels | 0);
    const len = Math.max(1, numFrames | 0);
    const sr = sampleRate || this.audioCtx?.sampleRate || 48000;
    if (this.audioCtx && typeof this.audioCtx.createBuffer === 'function') {
      return this.audioCtx.createBuffer(ch, len, sr);
    }
    const OfflineCtxClass = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (OfflineCtxClass) {
      const tmp = new OfflineCtxClass(ch, 1, sr);
      return tmp.createBuffer(ch, len, sr);
    }
    const ctx = this.getOrCreateAudioContext();
    return ctx.createBuffer(ch, len, sr);
  }

  _applyCosineFadeIn(samples, startIdx, maxCount) {
    if (!samples || maxCount <= 1) return;
    const avail = Math.min(maxCount, samples.length - startIdx);
    if (avail <= 1) return;
    for (let i = 0; i < avail; i++) {
      const g = 0.5 * (1 - Math.cos(Math.PI * (i / avail)));
      samples[startIdx + i] *= g;
    }
  }

  _applyCosineFadeOut(samples, endExclusiveIdx, maxCount) {
    if (!samples || maxCount <= 1) return;
    const avail = Math.min(maxCount, endExclusiveIdx);
    if (avail <= 1) return;
    const base = endExclusiveIdx - avail;
    for (let i = 0; i < avail; i++) {
      const g = 0.5 * (1 + Math.cos(Math.PI * ((i + 1) / avail)));
      samples[base + i] *= g;
    }
  }

  /**
   * Capture a lightweight 1-level undo snapshot for a track before running an edit operation.
   * Because edit operations allocate new AudioBuffers instead of mutating in-place, retaining
   * references to existing AudioBuffers costs zero extra sample cloning.
   */
  captureTrackEditSnapshot(trackIndex) {
    const track = this.tracks[trackIndex];
    if (!track) return null;
    return {
      trackIndex,
      offset: Number(track.offset) || 0,
      duration: Number(track.duration) || 0,
      hasExplicitDuration: track.hasExplicitDuration,
      durationDetected: track.durationDetected,
      fullAudioBuffer: track.fullAudioBuffer || null,
      fullAudioPromise: track.fullAudioPromise || null,
      chunks: Array.isArray(track.chunks) ? track.chunks.map((c) => ({ ...c })) : [],
      loader: track.loader || null,
      mp3Decoder: track.mp3Decoder || null,
      sourceBytes: track.sourceBytes || null,
      sourceFormat: track.sourceFormat || null,
      sourceBitDepth: track.sourceBitDepth || null,
      waveformDirty: Boolean(track.waveformDirty)
    };
  }

  /**
   * Restore a track from its 1-level undo snapshot (reverting buffers, chunks, signed offset, and Smart-Hybrid sourceBytes).
   */
  restoreTrackEditSnapshot(snap) {
    if (!snap) return false;
    const track = this.tracks[snap.trackIndex];
    if (!track) return false;

    track.offset = snap.offset;
    track.duration = snap.duration;
    track.hasExplicitDuration = snap.hasExplicitDuration;
    track.durationDetected = snap.durationDetected;
    track.fullAudioBuffer = snap.fullAudioBuffer;
    track.fullAudioPromise = snap.fullAudioPromise;
    track.chunks = snap.chunks.map((c) => ({ ...c }));
    track.loader = snap.loader;
    track.mp3Decoder = snap.mp3Decoder;
    track.sourceBytes = snap.sourceBytes;
    track.sourceFormat = snap.sourceFormat;
    track.sourceBitDepth = snap.sourceBitDepth;
    track.waveformDirty = snap.waveformDirty;

    if (this.state?.project?.tracks?.[snap.trackIndex]) {
      this.state.project.tracks[snap.trackIndex].offset = track.offset;
      this.state.project.tracks[snap.trackIndex].duration = track.duration;
    }
    this.loopEnd = this.getTotalDuration();
    return true;
  }

  _rebuildTrackFromAudioBuffer(trackIndex, newAudioBuffer, newOffset) {
    const track = this.tracks[trackIndex];
    if (!track || !newAudioBuffer) return false;

    const CHUNK_DURATION = 20.0;
    const duration = newAudioBuffer.duration;
    const sampleRate = newAudioBuffer.sampleRate;
    const numChannels = newAudioBuffer.numberOfChannels;
    const numChunks = Math.max(1, Math.ceil(Math.max(0.001, duration) / CHUNK_DURATION));
    const chunks = [];

    for (let k = 0; k < numChunks; k++) {
      const chunkStartSec = k * CHUNK_DURATION;
      const chunkDurSec = Math.max(0.001, Math.min(CHUNK_DURATION, duration - chunkStartSec));
      const startSample = Math.min(newAudioBuffer.length, Math.floor(chunkStartSec * sampleRate));
      const endSample = Math.min(newAudioBuffer.length, Math.max(startSample + 1, Math.round((chunkStartSec + chunkDurSec) * sampleRate)));
      const chunkSamples = Math.max(1, endSample - startSample);

      const chunkBuffer = this._allocateAudioBuffer(numChannels, chunkSamples, sampleRate);
      for (let ch = 0; ch < numChannels; ch++) {
        chunkBuffer.getChannelData(ch).set(newAudioBuffer.getChannelData(ch).subarray(startSample, startSample + chunkSamples));
      }

      const peaks = this.computeBufferSlicePeaks(newAudioBuffer, startSample, startSample + chunkSamples, chunkDurSec);
      chunks.push({
        index: k,
        startTime: chunkStartSec,
        duration: chunkDurSec,
        status: 'decoded',
        buffer: chunkBuffer,
        minPeaks: peaks.minPeaks,
        maxPeaks: peaks.maxPeaks,
        totalPoints: peaks.totalPoints
      });
    }

    track.offset = Number(Number(newOffset || 0).toFixed(6));
    track.duration = duration;
    track.hasExplicitDuration = true;
    track.durationDetected = true;
    track.chunks = chunks;
    track.loader = null;
    track.mp3Decoder = null;
    track.fullAudioBuffer = newAudioBuffer;
    track.fullAudioPromise = Promise.resolve(newAudioBuffer);

    this.markTrackWaveformDirty(trackIndex);

    if (this.state?.project?.tracks?.[trackIndex]) {
      this.state.project.tracks[trackIndex].offset = track.offset;
      this.state.project.tracks[trackIndex].duration = duration;
    }

    const totalDuration = this.getTotalDuration();
    if (this.loopEnd < totalDuration || this.loopEnd > totalDuration) {
      this.loopEnd = totalDuration;
    }
    return true;
  }

  /**
   * 3) Clear Selection: Silence audio inside [t1, t2] in-place without shifting timeline length or offset.
   */
  async clearTrackRange(trackIndex, t1, t2) {
    const track = this.tracks[trackIndex];
    if (!track || !(t2 > t1)) return { changed: false };

    const buf = await this.getTrackAudioBuffer(trackIndex);
    const O = Number(track.offset) || 0;
    const sr = buf.sampleRate;
    const N = buf.length;
    const L = buf.duration;

    if (t2 <= O || t1 >= O + L) {
      return { changed: false };
    }

    const s1 = Math.max(0, Math.min(N, Math.round((t1 - O) * sr)));
    const s2 = Math.max(s1, Math.min(N, Math.round((t2 - O) * sr)));
    if (s2 <= s1) return { changed: false };

    const fadeLen = Math.max(2, Math.round(sr * 0.003)); // 3ms raised-cosine micro-fade
    const outBuf = this._allocateAudioBuffer(buf.numberOfChannels, N, sr);

    for (let ch = 0; ch < buf.numberOfChannels; ch++) {
      const dst = outBuf.getChannelData(ch);
      dst.set(buf.getChannelData(ch));
      for (let i = s1; i < s2; i++) dst[i] = 0;
      if (s1 > 0) this._applyCosineFadeOut(dst, s1, fadeLen);
      if (s2 < N) this._applyCosineFadeIn(dst, s2, fadeLen);
    }

    this._rebuildTrackFromAudioBuffer(trackIndex, outBuf, O);
    return { changed: true };
  }

  /**
   * 4) Delete Selection: Excise [t1, t2] and pull all audio right of t2 earlier to t1.
   */
  async deleteTrackRange(trackIndex, t1, t2) {
    const track = this.tracks[trackIndex];
    if (!track || !(t2 > t1)) return { changed: false };

    const O = Number(track.offset) || 0;
    const D = t2 - t1;

    // Entire deleted span is strictly before track start -> pure offset shift left by D!
    if (t2 <= O) {
      track.offset = Number((O - D).toFixed(6));
      if (this.state?.project?.tracks?.[trackIndex]) {
        this.state.project.tracks[trackIndex].offset = track.offset;
      }
      if (this.state && typeof this.state.markUnsavedEdit === 'function') {
        this.state.markUnsavedEdit('track_offset_changed');
      }
      this.loopEnd = this.getTotalDuration();
      return { changed: true, offsetOnly: true };
    }

    const buf = await this.getTrackAudioBuffer(trackIndex);
    const sr = buf.sampleRate;
    const N = buf.length;
    const L = buf.duration;

    // Entire deleted span is strictly after track end -> untouched
    if (t1 >= O + L) {
      return { changed: false };
    }

    const fadeLen = Math.max(2, Math.round(sr * 0.003));

    // Selection covers entire track clip -> leave minimal silent stub at t1
    if (t1 <= O && t2 >= O + L) {
      const stubLen = Math.max(1, Math.round(sr * 0.005));
      const stubBuf = this._allocateAudioBuffer(buf.numberOfChannels, stubLen, sr);
      this._rebuildTrackFromAudioBuffer(trackIndex, stubBuf, t1);
      return { changed: true };
    }

    // Selection trims front of clip (t1 < O < t2 < O + L) and pulls new start to t1
    if (t1 < O && t2 < O + L) {
      const cutSample = Math.max(0, Math.min(N - 1, Math.round((t2 - O) * sr)));
      const remLen = Math.max(1, N - cutSample);
      const outBuf = this._allocateAudioBuffer(buf.numberOfChannels, remLen, sr);
      for (let ch = 0; ch < buf.numberOfChannels; ch++) {
        const dst = outBuf.getChannelData(ch);
        dst.set(buf.getChannelData(ch).subarray(cutSample, cutSample + remLen));
        this._applyCosineFadeIn(dst, 0, fadeLen);
      }
      this._rebuildTrackFromAudioBuffer(trackIndex, outBuf, t1);
      return { changed: true };
    }

    // Selection starts inside clip (O <= t1 < O + L)
    const s1 = Math.max(0, Math.min(N, Math.round((t1 - O) * sr)));
    const s2 = Math.max(s1, Math.min(N, Math.round((t2 - O) * sr)));
    const headLen = s1;
    const tailLen = Math.max(0, N - s2);
    const outLen = Math.max(1, headLen + tailLen);
    const outBuf = this._allocateAudioBuffer(buf.numberOfChannels, outLen, sr);

    for (let ch = 0; ch < buf.numberOfChannels; ch++) {
      const src = buf.getChannelData(ch);
      const dst = outBuf.getChannelData(ch);
      if (headLen > 0) {
        dst.set(src.subarray(0, headLen), 0);
        this._applyCosineFadeOut(dst, headLen, fadeLen);
      }
      if (tailLen > 0) {
        dst.set(src.subarray(s2, s2 + tailLen), headLen);
        this._applyCosineFadeIn(dst, headLen, fadeLen);
      }
    }

    this._rebuildTrackFromAudioBuffer(trackIndex, outBuf, O);
    return { changed: true };
  }

  /**
   * 5) Loop Selection: Insert `addedCopies` (integer n >= 0; 0 = no-op) additional copies of [t1, t2] at t2,
   *    pushing all waveform data after t2 right by n * (t2 - t1).
   */
  async loopTrackRange(trackIndex, t1, t2, addedCopies) {
    const track = this.tracks[trackIndex];
    const copies = Math.floor(Number(addedCopies) || 0);
    if (!track || !(t2 > t1) || copies <= 0) return { changed: false };

    const O = Number(track.offset) || 0;
    const D = t2 - t1;

    // Looping silence strictly ahead of track start pushes track offset right by copies * D
    if (t2 <= O) {
      track.offset = Number((O + copies * D).toFixed(6));
      if (this.state?.project?.tracks?.[trackIndex]) {
        this.state.project.tracks[trackIndex].offset = track.offset;
      }
      if (this.state && typeof this.state.markUnsavedEdit === 'function') {
        this.state.markUnsavedEdit('track_offset_changed');
      }
      this.loopEnd = this.getTotalDuration();
      return { changed: true, offsetOnly: true };
    }

    const buf = await this.getTrackAudioBuffer(trackIndex);
    const sr = buf.sampleRate;
    const N = buf.length;
    const L = buf.duration;

    // Selection is strictly after track ends -> nothing to repeat or push on this track
    if (t1 >= O + L) {
      return { changed: false };
    }

    const fadeLen = Math.max(2, Math.round(sr * 0.003));
    const newOffset = Math.min(O, t1);
    const cellLen = Math.max(1, Math.round(D * sr));
    const headLen = O < t1 ? Math.min(N, Math.max(0, Math.round((t1 - O) * sr))) : 0;
    const tailStart = O + L > t2 ? Math.max(0, Math.min(N, Math.round((t2 - O) * sr))) : N;
    const tailLen = Math.max(0, N - tailStart);
    const totalPlays = 1 + copies;
    const outLen = Math.max(1, headLen + totalPlays * cellLen + tailLen);
    const outBuf = this._allocateAudioBuffer(buf.numberOfChannels, outLen, sr);

    // Overlap between timeline [t1, t2] and buffer [O, O + L]
    const overlapTimelineStart = Math.max(t1, O);
    const overlapTimelineEnd = Math.min(t2, O + L);
    const cellWriteOffset = Math.max(0, Math.min(cellLen, Math.round((overlapTimelineStart - t1) * sr)));
    const srcReadStart = Math.max(0, Math.min(N, Math.round((overlapTimelineStart - O) * sr)));
    const copyCount = overlapTimelineEnd > overlapTimelineStart
      ? Math.max(0, Math.min(cellLen - cellWriteOffset, N - srcReadStart, Math.round((overlapTimelineEnd - overlapTimelineStart) * sr)))
      : 0;

    for (let ch = 0; ch < buf.numberOfChannels; ch++) {
      const src = buf.getChannelData(ch);
      const dst = outBuf.getChannelData(ch);

      if (headLen > 0) {
        dst.set(src.subarray(0, headLen), 0);
        this._applyCosineFadeOut(dst, headLen, fadeLen);
      }

      const cell = new Float32Array(cellLen);
      if (copyCount > 0) {
        cell.set(src.subarray(srcReadStart, srcReadStart + copyCount), cellWriteOffset);
        this._applyCosineFadeIn(cell, cellWriteOffset, fadeLen);
        this._applyCosineFadeOut(cell, cellWriteOffset + copyCount, fadeLen);
      }

      let writePos = headLen;
      for (let p = 0; p < totalPlays; p++) {
        dst.set(cell, writePos);
        writePos += cellLen;
      }

      if (tailLen > 0) {
        dst.set(src.subarray(tailStart, tailStart + tailLen), writePos);
        this._applyCosineFadeIn(dst, writePos, fadeLen);
      }
    }

    this._rebuildTrackFromAudioBuffer(trackIndex, outBuf, newOffset);
    return { changed: true };
  }

  /**
   * 6) Insert Gap: Insert blank silence of duration n * (t2 - t1) at t1 (n = 0 is a no-op),
   *    pushing all waveform starting at t1 later in time.
   */
  async insertGapInTrack(trackIndex, t1, t2, gapMultiplier) {
    const track = this.tracks[trackIndex];
    const mult = Number(gapMultiplier) || 0;
    if (!track || !(t2 > t1) || mult <= 0) return { changed: false };

    const O = Number(track.offset) || 0;
    const D = t2 - t1;
    const gapSec = mult * D;

    // Gap starts at or before track start -> pure offset push right by gapSec!
    if (t1 <= O) {
      track.offset = Number((O + gapSec).toFixed(6));
      if (this.state?.project?.tracks?.[trackIndex]) {
        this.state.project.tracks[trackIndex].offset = track.offset;
      }
      if (this.state && typeof this.state.markUnsavedEdit === 'function') {
        this.state.markUnsavedEdit('track_offset_changed');
      }
      this.loopEnd = this.getTotalDuration();
      return { changed: true, offsetOnly: true };
    }

    const buf = await this.getTrackAudioBuffer(trackIndex);
    const sr = buf.sampleRate;
    const N = buf.length;
    const L = buf.duration;

    // Gap inserted at or after track end -> untouched
    if (t1 >= O + L) {
      return { changed: false };
    }

    const fadeLen = Math.max(2, Math.round(sr * 0.003));
    const splitSample = Math.max(0, Math.min(N, Math.round((t1 - O) * sr)));
    const gapSamples = Math.max(1, Math.round(gapSec * sr));
    const outLen = N + gapSamples;
    const outBuf = this._allocateAudioBuffer(buf.numberOfChannels, outLen, sr);

    for (let ch = 0; ch < buf.numberOfChannels; ch++) {
      const src = buf.getChannelData(ch);
      const dst = outBuf.getChannelData(ch);
      if (splitSample > 0) {
        dst.set(src.subarray(0, splitSample), 0);
        this._applyCosineFadeOut(dst, splitSample, fadeLen);
      }
      const tailLen = N - splitSample;
      if (tailLen > 0) {
        const tailDstStart = splitSample + gapSamples;
        dst.set(src.subarray(splitSample, N), tailDstStart);
        this._applyCosineFadeIn(dst, tailDstStart, fadeLen);
      }
    }

    this._rebuildTrackFromAudioBuffer(trackIndex, outBuf, O);
    return { changed: true };
  }

  /**
   * 7) Move Track Offset: Strictly NON-DESTRUCTIVE signed start-time shift by deltaSeconds = t_to - t_from.
   *    Even when track.offset becomes negative (< 0), pre-zero samples remain intact in the underlying audio buffer
   *    and in saved .nanodaw archives so subsequent rightward Moves can reveal them again.
   */
  moveTrackOffset(trackIndex, deltaSeconds) {
    const track = this.tracks[trackIndex];
    const delta = Number(deltaSeconds) || 0;
    if (!track || Math.abs(delta) < 1e-6) return { changed: false };

    track.offset = Number(((Number(track.offset) || 0) + delta).toFixed(6));
    if (this.state?.project?.tracks?.[trackIndex]) {
      this.state.project.tracks[trackIndex].offset = track.offset;
    }
    if (this.state && typeof this.state.markUnsavedEdit === 'function') {
      this.state.markUnsavedEdit('track_offset_changed');
      this.state.scheduleUrlUpdate();
    }
    this.loopEnd = this.getTotalDuration();
    return { changed: true, offset: track.offset };
  }

  // =========================================================================
  // IN-EDIT SELECTION LOOP PREVIEW (v104)
  // Sample-accurate [t1, t2] loop over selected tracks ONLY.
  // Strictly isolated: NEVER mutates this.playheadPosition or state.currentTime.
  // =========================================================================

  startEditPreviewLoop(t1, t2, selectedTrackIndices) {
    if (typeof this.onBeforePlaybackStart === 'function') {
      try { this.onBeforePlaybackStart(); } catch (_) {}
    }
    const startSec = Math.max(0, Number(t1) || 0);
    const endSec = Math.max(startSec, Number(t2) || 0);
    const dur = endSec - startSec;
    if (!(dur > 1e-4)) return false;

    const selSet = new Set(
      Array.from(selectedTrackIndices || []).filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < this.tracks.length)
    );
    if (selSet.size === 0) return false;

    if (this.isPlaying) {
      this.stop();
    }
    if (this.isEditPreviewPlaying) {
      this._clearEditPreviewTimers();
      this.stopAllSources(0);
    }

    this.cancelPendingDrain();
    this.setPlaybackAudioSession();
    this.ensureAudioContextUnlocked();
    if (!this.audioCtx) return false;

    if (this.audioCtx.state === 'suspended' || this.audioCtx.state === 'interrupted') {
      this.audioCtx.resume().catch(() => {});
    }

    this.playbackEpoch++;
    this.isEditPreviewPlaying = true;
    this.editPreviewRange = { t1: startSec, t2: endSec, dur };
    this.editPreviewTrackSet = selSet;
    this.editPreviewPlayheadPosition = startSec;
    this.editPreviewScheduledKeys.clear();

    // Connect track nodes and apply edit-selection gains (selected tracks audible, unselected muted)
    this.reconnectAllTrackNodes();
    this.updateAllGains();

    if (this.masterGain) {
      try {
        this.masterGain.gain.cancelScheduledValues(0);
        this.masterGain.gain.value = this.masterVolume;
        this.masterGain.gain.setValueAtTime(this.masterVolume, this.audioCtx.currentTime);
      } catch (_) {}
    }

    const leadSec = this.getPlaybackScheduleLeadSec();
    this.editPreviewStartTime = this.audioCtx.currentTime + leadSec;

    // Prioritize decoding chunks overlapping the start of the selection
    this.prioritizeSeek(startSec);
    this._maintainEditPreviewLookahead();
    this._startEditPreviewTracker();

    this.emit('edit_preview_started', {
      time: startSec,
      t1: startSec,
      t2: endSec
    });
    return true;
  }

  updateEditPreviewTracks(selectedTrackIndices) {
    if (!this.isEditPreviewPlaying) return;
    const selSet = new Set(
      Array.from(selectedTrackIndices || []).filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < this.tracks.length)
    );
    if (selSet.size === 0) {
      this.stopEditPreviewLoop();
      return;
    }
    this.editPreviewTrackSet = selSet;
    this.updateAllGains();
  }

  _clearEditPreviewTimers() {
    if (this.editPreviewRafId) {
      cancelAnimationFrame(this.editPreviewRafId);
      this.editPreviewRafId = null;
    }
    if (this.editPreviewTimerId) {
      clearInterval(this.editPreviewTimerId);
      this.editPreviewTimerId = null;
    }
  }

  _maintainEditPreviewLookahead() {
    if (!this.isEditPreviewPlaying || !this.audioCtx || !this.editPreviewRange) return;
    const { t1, t2, dur } = this.editPreviewRange;
    const audioNow = this.audioCtx.currentTime;
    const elapsedSinceOrigin = audioNow - this.editPreviewStartTime;
    const currentIter = Math.max(0, Math.floor(elapsedSinceOrigin / dur));

    // Prune completed iteration keys so memory stays O(1) across infinite loops
    if (currentIter > 1 && this.editPreviewScheduledKeys.size > 64) {
      const minKeepPrefix = currentIter - 1;
      for (const key of Array.from(this.editPreviewScheduledKeys)) {
        const iterNum = parseInt(key.split(':')[0], 10);
        if (iterNum < minKeepPrefix) {
          this.editPreviewScheduledKeys.delete(key);
        }
      }
    }

    // Keep at least 350ms of hardware audio lookahead pre-scheduled across loop seams (capped to 6 iterations for ultra-short selections)
    const horizonTime = Math.max(this.editPreviewStartTime + 0.35, audioNow + 0.35);
    const maxFutureIter = currentIter + 6;

    for (let k = currentIter; k <= maxFutureIter; k++) {
      const iterAudioStart = this.editPreviewStartTime + (k * dur);
      if (k > currentIter && iterAudioStart > horizonTime) break;
      this._scheduleEditPreviewIterationChunks(k, iterAudioStart, t1, t2, dur, audioNow);
    }

    // Keep progressive chunk decoder warm inside [t1, t2] for long multi-chunk selections
    const curLoopOffset = elapsedSinceOrigin > 0 ? (elapsedSinceOrigin % dur) : 0;
    const targetPriTime = t1 + curLoopOffset;
    if (dur > 18.0) {
      this.prioritizeSeek(Math.min(t2, targetPriTime + 20.0));
    }
  }

  _scheduleEditPreviewIterationChunks(iterIdx, iterAudioStart, t1, t2, dur, audioNow) {
    const iterAudioEnd = iterAudioStart + dur;
    if (iterAudioEnd <= audioNow + 0.004) return;

    const fadeSec = Math.min(0.003, dur * 0.15);

    for (let tIdx = 0; tIdx < this.tracks.length; tIdx++) {
      const track = this.tracks[tIdx];
      if (!track || !track.gainNode) continue;
      const trackOffset = Number(track.offset) || 0;

      if (track.chunks && track.chunks.length > 0) {
        for (let cIdx = 0; cIdx < track.chunks.length; cIdx++) {
          const chunk = track.chunks[cIdx];
          if (!chunk) continue;
          const chunkStart = trackOffset + chunk.startTime;
          const chunkEnd = chunkStart + chunk.duration;
          if (chunkEnd <= t1 + 1e-5 || chunkStart >= t2 - 1e-5) continue;

          const key = `${iterIdx}:${tIdx}:${cIdx}`;
          if (this.editPreviewScheduledKeys.has(key)) continue;

          if (chunk.status !== 'decoded' || !chunk.buffer) {
            if (chunk.status === 'pending') {
              this.decodeTrackChunk(tIdx, cIdx).catch(() => {});
            }
            continue;
          }

          const overlapStart = Math.max(t1, chunkStart);
          const overlapEnd = Math.min(t2, chunkEnd);
          const overlapDur = overlapEnd - overlapStart;
          if (!(overlapDur > 1e-4)) continue;

          const targetWhen = iterAudioStart + (overlapStart - t1);
          const targetEnd = targetWhen + overlapDur;
          if (targetEnd <= audioNow + 0.004) {
            this.editPreviewScheduledKeys.add(key);
            continue;
          }

          const effectiveWhen = Math.max(targetWhen, audioNow + 0.004);
          const lateSkip = Math.max(0, effectiveWhen - targetWhen);
          const offsetInChunk = Math.max(0, (overlapStart - chunkStart) + lateSkip);
          const playDur = Math.max(0, Math.min(overlapDur - lateSkip, chunk.buffer.duration - offsetInChunk));
          if (!(playDur > 1e-4)) {
            this.editPreviewScheduledKeys.add(key);
            continue;
          }

          this._spawnEditPreviewSource(track, chunk.buffer, effectiveWhen, offsetInChunk, playDur, iterAudioStart, iterAudioEnd, fadeSec);
          this.editPreviewScheduledKeys.add(key);
        }
      } else {
        const singleBuf = track.buffer || track.fullAudioBuffer;
        if (!singleBuf) continue;
        const key = `${iterIdx}:${tIdx}:single`;
        if (this.editPreviewScheduledKeys.has(key)) continue;

        const clipStart = trackOffset;
        const clipEnd = trackOffset + singleBuf.duration;
        if (clipEnd <= t1 + 1e-5 || clipStart >= t2 - 1e-5) continue;

        const overlapStart = Math.max(t1, clipStart);
        const overlapEnd = Math.min(t2, clipEnd);
        const overlapDur = overlapEnd - overlapStart;
        if (!(overlapDur > 1e-4)) continue;

        const targetWhen = iterAudioStart + (overlapStart - t1);
        const targetEnd = targetWhen + overlapDur;
        if (targetEnd <= audioNow + 0.004) {
          this.editPreviewScheduledKeys.add(key);
          continue;
        }

        const effectiveWhen = Math.max(targetWhen, audioNow + 0.004);
        const lateSkip = Math.max(0, effectiveWhen - targetWhen);
        const offsetInBuf = Math.max(0, (overlapStart - clipStart) + lateSkip);
        const playDur = Math.max(0, Math.min(overlapDur - lateSkip, singleBuf.duration - offsetInBuf));
        if (playDur > 1e-4) {
          this._spawnEditPreviewSource(track, singleBuf, effectiveWhen, offsetInBuf, playDur, iterAudioStart, iterAudioEnd, fadeSec);
        }
        this.editPreviewScheduledKeys.add(key);
      }
    }
  }

  _spawnEditPreviewSource(track, buffer, when, offset, playDur, iterAudioStart, iterAudioEnd, fadeSec) {
    if (!this.audioCtx || !track.gainNode) return;
    try {
      const envGain = this.audioCtx.createGain();
      envGain.connect(track.gainNode);
      this.editPreviewIterGains.add(envGain);

      if (fadeSec > 1e-4) {
        const startsAtLoopHead = Math.abs(when - iterAudioStart) < 0.006;
        const endsAtLoopTail = Math.abs((when + playDur) - iterAudioEnd) < 0.006;
        if (startsAtLoopHead) {
          envGain.gain.setValueAtTime(0, when);
          envGain.gain.linearRampToValueAtTime(1, when + fadeSec);
        } else {
          envGain.gain.setValueAtTime(1, when);
        }
        if (endsAtLoopTail && (when + playDur - fadeSec) > (when + fadeSec)) {
          envGain.gain.setValueAtTime(1, when + playDur - fadeSec);
          envGain.gain.linearRampToValueAtTime(0, when + playDur);
        }
      } else {
        envGain.gain.value = 1;
      }

      const source = this.audioCtx.createBufferSource();
      source.buffer = buffer;
      source._scheduledStartTime = when;
      source.connect(envGain);
      if (this.activeSources) this.activeSources.add(source);

      source.onended = () => {
        if (this.activeSources) this.activeSources.delete(source);
        this.editPreviewIterGains.delete(envGain);
        try { source.disconnect(); } catch (_) {}
        try { envGain.disconnect(); } catch (_) {}
      };

      source.start(when, offset, playDur);
    } catch (e) {
      console.warn('Error scheduling edit preview loop source:', e);
    }
  }

  _startEditPreviewTracker() {
    this._clearEditPreviewTimers();

    // Background lookahead heartbeat (keeps loop seamless even if rAF pauses briefly during mobile touch gestures)
    this.editPreviewTimerId = setInterval(() => {
      if (!this.isEditPreviewPlaying) return;
      this._maintainEditPreviewLookahead();
    }, 80);

    const tick = () => {
      if (!this.isEditPreviewPlaying || !this.audioCtx || !this.editPreviewRange) return;

      this._maintainEditPreviewLookahead();

      const { t1, t2, dur } = this.editPreviewRange;
      const rawElapsed = this.audioCtx.currentTime - this.editPreviewStartTime;
      const outputLatSec = this.getEstimatedOutputLatencySec();
      const audibleElapsed = rawElapsed - outputLatSec;

      const loopPos = audibleElapsed <= 0
        ? t1
        : (t1 + (audibleElapsed % dur));

      this.editPreviewPlayheadPosition = Math.max(t1, Math.min(t2, loopPos));
      this.emit('edit_preview_time_update', {
        time: this.editPreviewPlayheadPosition,
        t1,
        t2
      });

      this.editPreviewRafId = requestAnimationFrame(tick);
    };

    this.editPreviewRafId = requestAnimationFrame(tick);
  }

  stopEditPreviewLoop() {
    if (!this.isEditPreviewPlaying) return;
    this.cancelPendingDrain();
    this._clearEditPreviewTimers();

    this.isEditPreviewPlaying = false;
    this.editPreviewRange = null;
    this.editPreviewScheduledKeys.clear();
    this.playbackEpoch++;
    const currentEpoch = this.playbackEpoch;

    // Restore normal Play-mode mute/solo/volume gains without touching this.playheadPosition or state.currentTime
    this.updateAllGains();
    this.emit('edit_preview_stopped', { preservedPlayhead: this.playheadPosition });

    const estLatSec = this.getEstimatedOutputLatencySec();
    if (this.masterGain && this.audioCtx && this.audioCtx.state === 'running') {
      try {
        const now = this.audioCtx.currentTime;
        if (this.activeSources) {
          for (const source of Array.from(this.activeSources)) {
            if (source && typeof source._scheduledStartTime === 'number' && source._scheduledStartTime > now + 0.005) {
              try {
                source.onended = null;
                source.stop(0);
                source.disconnect();
              } catch (_) {}
              this.activeSources.delete(source);
            }
          }
        }
        this.masterGain.gain.cancelScheduledValues(now);
        this.masterGain.gain.setValueAtTime(this.masterGain.gain.value, now);
        this.masterGain.gain.linearRampToValueAtTime(0, now + 0.015);
        this.stopAllSources(now + 0.020);
      } catch (_) {
        this.stopAllSources(0);
      }
    } else {
      this.stopAllSources(0);
    }

    setTimeout(() => {
      if (this.isPlaying || this.isEditPreviewPlaying || this.playbackEpoch !== currentEpoch) return;
      this.stopAllSources(0, { preserveAux: this.isRecording });
      if (!this.isDialogSilencePlaying && this.masterGain) {
        try { this.masterGain.gain.value = 0; } catch (_) {}
      }
      this._scheduleAudioClockVerifiedDrain(currentEpoch, estLatSec, 'edit_preview_stop');
    }, 28);
  }
}
