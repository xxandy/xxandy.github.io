/**
 * NanoDAW - Main Application Controller
 * Handles project loading, transport controls, modals, keyboard shortcuts,
 * native OS sharing, and toast notifications.
 */

window.__NANODAW_APP_VER = 'a1';

document.addEventListener('DOMContentLoaded', async () => {
  const state = new StateManager();
  const audio = new AudioEngine(state);
  const waveforms = new WaveformCache();

  // Instantiate UI
  const timelineEl = document.getElementById('timelineApp');
  const timeline = new TimelineUI(timelineEl, state, audio, waveforms);
  window.__nanodaw = { state, audio, waveforms, timeline };

  // Toast helper
  function showToast(message, type = 'info', duration = 3000) {
    const toast = document.getElementById('appToast');
    if (!toast) return;
    toast.textContent = message;
    toast.className = `app-toast show toast-${type}`;
    setTimeout(() => {
      toast.classList.remove('show');
    }, duration);
  }

  // Loading overlay helper
  const loadingOverlay = document.getElementById('loadingOverlay');
  const loadingText = document.getElementById('loadingText');
  const loadingProgress = document.getElementById('loadingProgress');

  function setLoading(isLoading, text = 'Loading project...', progress = 0) {
    if (!loadingOverlay) return;
    if (isLoading) {
      loadingOverlay.classList.remove('hidden');
      if (loadingText) loadingText.textContent = text;
      if (loadingProgress) loadingProgress.style.width = `${progress}%`;
    } else {
      loadingOverlay.classList.add('hidden');
    }
  }

  // Hoisted shared controller state & early DOM handles (declared prior to any hoisted helper or startup await to eliminate TDZ)
  let isRecording = false;
  let isRecordingStarting = false;
  let isProcessingTake = false;
  let recordingState = 'idle'; // 'idle', 'sync_preroll', 'pass2_prelude', 'recording_take'
  let recordingFlowEpoch = 0;
  let recStream = null;
  let recAudioCtx = null;
  let recMicSource = null;
  let recScriptProcessor = null;
  let recWorkletNode = null;
  let recSilentGain = null;
  let recStreamHealthTimerId = null;
  let vuStream = null;
  let vuIsStarting = false;
  let vuSource = null;
  let vuSplitter = null;
  let vuAnalyser = null;
  let vuAnalysers = [];
  let vuDiagCleanupTrackListeners = null;
  let workletInitPromise = null;
  let workletInitCtx = null;
  let workletSettledCtx = null;
  let transportRecModeActive = false;
  let cloudController = null;
  let syncOverlayTimingUI = null;
  let openEditLauncherDialog = null;
  let pendingRetakeTarget = null;
  let activeRetakeSession = null;
  let activeBackingMuteSnapshot = null;
  let isPracticeSyncDryRun = false;
  let lastCompletedTakeMeta = null;
  let headphonesConfirmedSession = false;
  let lastEnumeratedAudioOutputs = [];
  let hudCoachRafId = null;
  let hudCoachSession = null;
  let dismissPostTakeReviewBar = () => {};
  const localReopenHintBanner = document.getElementById('localReopenHintBanner');
  const overlayBtnGetProfile = document.getElementById('overlayBtnGetProfile');
  const profileEventCountEl = document.getElementById('profileEventCount');

  // Register PWA Service Worker immediately before any async startup work so installed PWAs always check for updates
  if ('serviceWorker' in navigator && (window.location.protocol === 'https:' || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('sw.js').catch((err) => {
      console.warn('[PWA] Service Worker registration skipped:', err);
    });
  }

  function refreshProfileBadgeCount() {
    if (!profileEventCountEl || !window.zoomProfiler) return;
    const evCount = window.zoomProfiler.getEventCount ? window.zoomProfiler.getEventCount() : 0;
    const diagCount = window.zoomProfiler.getDiagCount ? window.zoomProfiler.getDiagCount() : 0;
    profileEventCountEl.textContent = diagCount > 0 ? `${evCount} ev + ${diagCount} rec` : `${evCount}`;
  }

  function triggerProfileDownload(triggerSource = 'manual') {
    if (!window.zoomProfiler) {
      showToast('Profiler not initialized', 'error');
      return;
    }
    const ctxRef = audio.audioCtx;
    const fileDlgEl = document.getElementById('fileDialog');
    const cloudProjDlgEl = document.getElementById('cloudProjectsDialog');
    const loadingVisible = Boolean(loadingOverlay && !loadingOverlay.classList.contains('hidden'));
    const uiSnapshot = {
      triggerSource,
      appVersion: window.__NANODAW_APP_VER || 'unknown',
      projectTitle: state.project ? state.project.title : 'untitled',
      projectSource: state.projectUrl || ':none:',
      trackCount: audio.tracks ? audio.tracks.length : 0,
      currentZoom: timeline.pixelsPerSecond,
      navigatorOnLine: typeof navigator !== 'undefined' ? navigator.onLine : true,
      loadingOverlayVisible: loadingVisible,
      loadingText: loadingVisible && loadingText ? loadingText.textContent : null,
      fileDialogOpen: Boolean(fileDlgEl && fileDlgEl.open),
      cloudProjectsDialogOpen: Boolean(cloudProjDlgEl && cloudProjDlgEl.open),
      cloudSaveBusy: Boolean(cloudController && cloudController.isCloudSaveBusy()),
      activeFileOpStage: window.zoomProfiler.activeFileOp ? window.zoomProfiler.activeFileOp.currentStage : null,
      audioCtxState: ctxRef ? ctxRef.state : 'none',
      audioCtxSampleRate: ctxRef ? ctxRef.sampleRate : null,
      audioCtxCurrentTime: ctxRef ? Number((ctxRef.currentTime || 0).toFixed(4)) : null
    };
    if (typeof window.zoomProfiler.logDiag === 'function') {
      window.zoomProfiler.logDiag('DIAG_LOG_EXPORT_REQUESTED', {
        triggerSource,
        loadingOverlayVisible: uiSnapshot.loadingOverlayVisible,
        loadingText: uiSnapshot.loadingText,
        activeFileOpStage: uiSnapshot.activeFileOpStage,
        navigatorOnLine: uiSnapshot.navigatorOnLine
      });
    }
    const res = window.zoomProfiler.downloadProfile(uiSnapshot);
    if (res && res.success) {
      const diagSuffix = res.totalDiag ? `, ${res.totalDiag} diag logs` : '';
      showToast(`Log saved: ${res.totalEvents} events${diagSuffix}`, 'success', 3500);
      refreshProfileBadgeCount();
    } else {
      showToast(res ? res.message : 'No telemetry recorded yet.', 'info', 3000);
    }
  }
  window.__triggerNanodawProfileDownload = triggerProfileDownload;

  // Wire Download-Logs buttons immediately at startup (prior to project load awaits so stuck-load diagnostics always work)
  if (overlayBtnGetProfile) {
    overlayBtnGetProfile.addEventListener('click', () => {
      triggerProfileDownload('tools_overlay');
    });
  }

  document.addEventListener('click', (e) => {
    const logBtn = e.target && typeof e.target.closest === 'function'
      ? e.target.closest('[data-download-diag-log]')
      : null;
    if (!logBtn) return;
    e.preventDefault();
    e.stopPropagation();
    const src = logBtn.getAttribute('data-download-diag-log') || 'modal_overlay';
    triggerProfileDownload(src);
  });

  // Track loading & chunk streaming events
  audio.on('tracks_initialized', ({ tracks }) => {
    setLoading(false);
    timeline.render();
    if (state.currentTime > 0) {
      timeline.scrollToTime(state.currentTime);
    }
  });

  audio.on('initial_playback_ready', () => {
    setLoading(false);
    showToast('Ready to play! Streaming remaining tracks...', 'info', 2500);
  });

  audio.on('all_chunks_completed', () => {
    showToast('All audio tracks fully decoded into memory', 'success', 2500);
  });

  audio.on('track_loaded', ({ loadedCount, total, track }) => {
    const pct = Math.round((loadedCount / total) * 100);
    setLoading(true, `Loaded ${track.name} (${loadedCount}/${total})`, pct);
  });

  audio.on('all_tracks_loaded', () => {
    setLoading(false);
    timeline.render();
    if (state.currentTime > 0) {
      timeline.scrollToTime(state.currentTime);
    }
    showToast(`Loaded ${audio.tracks.length} tracks successfully`, 'success');
  });

  const projectTitleEl = document.getElementById('projectTitle');
  function syncHeaderProjectTitle(rawTitle) {
    const clean = String(rawTitle || '').trim() || 'Untitled Project';
    document.title = `NANOdaw - ${clean}`;
    if (projectTitleEl) {
      projectTitleEl.textContent = clean;
      projectTitleEl.title = `Project: ${clean} (Click to rename)`;
    }
  }

  state.subscribe((changeType, payload) => {
    if (changeType === 'project_title_changed' && payload && payload.title) {
      syncHeaderProjectTitle(payload.title);
    }
  });

  let pendingUrlHashOverride = null;
  let pendingStartupLocalPrompt = null;
  let pendingLocalPromptActive = false;
  let openFileDialogFn = null;
  let closeFileDialogFn = null;
  let confirmDiscardUnsavedChangesFn = null;
  let refreshProfileBadgeCountFn = refreshProfileBadgeCount;

  function looksLikeLocalDiskPath(str) {
    const s = String(str || '').trim();
    if (!s || s === ':none:') return false;
    if (/^[a-zA-Z]:[\\/]/.test(s)) return true; // Windows C:\... or D:/...
    if (/^file:\/\//i.test(s)) return true;
    if (/^\/(?:Users|home|storage|sdcard|var|private|mnt)\//i.test(s)) return true;
    return false;
  }

  function normalizeLocalProjectRef(rawPathOrName) {
    const s = String(rawPathOrName || '').trim() || 'project.nanodaw';
    if (looksLikeLocalDiskPath(s)) return s;
    return `file://${s}`;
  }

  function formatLocalProjectDisplayName(rawTarget) {
    return String(rawTarget || '').trim().replace(/^file:\/\/\/?/i, '');
  }

  function applyLoadedProjectAudioPrefs(projectData) {
    if (!projectData) return;
    if (typeof projectData.masterVolume === 'number' && !isNaN(projectData.masterVolume)) {
      const mv = Math.max(0, Math.min(1.5, projectData.masterVolume));
      audio.setMasterVolume(mv);
      const mSlider = document.getElementById('masterVolSlider');
      const mVal = document.getElementById('masterVolVal');
      const oSlider = document.getElementById('overlayMasterVol');
      const oVal = document.getElementById('overlayMasterVolVal');
      const dbText = timeline.formatGainDb(mv);
      if (mSlider) mSlider.value = mv;
      if (mVal) mVal.textContent = dbText;
      if (oSlider) oSlider.value = mv;
      if (oVal) oVal.textContent = dbText;
    }
    if (typeof projectData.isLooping === 'boolean') {
      audio.setLoop(projectData.isLooping);
      const bLoop = document.getElementById('btnLoop');
      const oLoop = document.getElementById('overlayBtnLoop');
      if (bLoop) bLoop.classList.toggle('active', audio.isLooping);
      if (oLoop) oLoop.textContent = audio.isLooping ? 'Loop: ON' : 'Loop: OFF';
    }
  }

  function finalizeLoadedTimelineState() {
    if (state.zoom && timeline && typeof timeline.applyZoom === 'function') {
      timeline.applyZoom(state.zoom);
    }
    if (state.currentTime > 0) {
      audio.seek(state.currentTime);
      timeline.scrollToTime(state.currentTime);
    } else {
      audio.seek(0);
      if (timeline.scrollToStart) timeline.scrollToStart();
    }
    timeline.render();
    timeline.renderWaveforms();
    timeline.updateInspectorPane();
  }

  async function initEmptyNoneProject(tempo = 90, isExplicitNew = false, extraOpts = {}) {
    dismissPostTakeReviewBar();
    if (audio && audio.isPlaying) {
      audio.stop();
    }
    if (waveforms && typeof waveforms.clear === 'function') {
      waveforms.clear();
    }
    const emptyProj = {
      title: 'New Project (Empty)',
      tempo,
      timeSignature: [4, 4],
      playheadTime: 0,
      zoom: 60,
      tracks: [],
      markers: []
    };
    syncHeaderProjectTitle('New Project (Empty)');
    state.initProject(emptyProj, ':none:', isExplicitNew, {
      isNoneProject: true,
      isProjectNamed: false,
      suppressUrlUpdate: Boolean(extraOpts && extraOpts.suppressUrlUpdate)
    });
    await audio.loadProjectTracks(emptyProj, window.location.href);
    finalizeLoadedTimelineState();
    setLoading(false);
  }

  async function promptLocalProjectPickerOnStartup(rawTarget) {
    const savedHash = window.location.hash;
    await initEmptyNoneProject(90, false, { suppressUrlUpdate: true });
    pendingUrlHashOverride = savedHash || null;
    pendingLocalPromptActive = true;
    const displayPath = formatLocalProjectDisplayName(rawTarget);
    const baseName = displayPath.replace(/^.*[\\/]/, '') || displayPath;
    const promptMsg = `Local project "${displayPath}" is specified in the URL. Pick it below to load from disk (your URL playhead, zoom, and mix settings will be applied).`;
    const promptOpts = { targetFilename: baseName, autoTriggerPicker: true };
    if (openFileDialogFn) {
      openFileDialogFn('open', promptMsg, promptOpts);
    } else {
      pendingStartupLocalPrompt = { tab: 'open', message: promptMsg, options: promptOpts };
    }
  }

  function logAppFileDiag(stage, detail = {}, level = 'info', stepKey = 'FILE_LOAD') {
    if (!window.zoomProfiler) return;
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

  function beginAppFileOp(kind, meta = {}) {
    if (window.zoomProfiler && typeof window.zoomProfiler.beginFileOp === 'function') {
      return window.zoomProfiler.beginFileOp(kind, meta);
    }
    return null;
  }

  function endAppFileOp(status = 'completed', summary = {}) {
    if (window.zoomProfiler && typeof window.zoomProfiler.endFileOp === 'function') {
      window.zoomProfiler.endFileOp(status, summary);
    }
  }

  async function loadArchiveBytesIntoTimeline(rawU8, opts = {}) {
    if (typeof isRecordingBusy === 'function' && isRecordingBusy()) {
      showToast('Stop recording before opening another project.', 'warning', 3200);
      return;
    }
    dismissPostTakeReviewBar();
    const ownsFileOp = !opts._managedByParentFileOp;
    if (ownsFileOp) {
      beginAppFileOp('archive_open', {
        archiveName: opts.archiveName || 'project.nanodaw',
        bytes: rawU8 ? rawU8.byteLength : 0
      });
    }
    try {
      if (audio && audio.isPlaying) {
        audio.stop();
      }
      if (!opts.preserveCurrentHash) {
        state.suppressUrlSync = false;
        window.history.replaceState(null, '', window.location.pathname);
      }
      if (waveforms && typeof waveforms.clear === 'function') {
        waveforms.clear();
      }
      setLoading(true, 'Unpacking .nanodaw archive...', 45);
      const unpackT0 = performance.now();
      logAppFileDiag('ARCHIVE_UNPACK_START', {
        archiveName: opts.archiveName || 'project.nanodaw',
        bytes: rawU8 ? rawU8.byteLength : 0
      });
      const unpacked = await window.ProjectBundle.unpackProjectZip(rawU8, {
        archiveName: opts.archiveName || 'project.nanodaw'
      });
      const projectData = unpacked.projectData;
      if (opts.overrideTitle) {
        projectData.title = opts.overrideTitle;
      }
      const finalTitle = projectData.title || 'Untitled Project';
      logAppFileDiag('ARCHIVE_UNPACK_DONE', {
        title: finalTitle,
        trackCount: Array.isArray(projectData.tracks) ? projectData.tracks.length : 0,
        generatedDescriptor: Boolean(unpacked.generatedDescriptor),
        unpackMs: Number((performance.now() - unpackT0).toFixed(1))
      });
      syncHeaderProjectTitle(finalTitle);

      const srcUrl = opts.sourceUrl || window.location.href;
      const srcOpts = Object.assign({
        isLocalBundle: false,
        isProjectNamed: !state.isPlaceholderProjectTitle(finalTitle)
      }, opts.sourceOptions || {});

      state.initProject(projectData, srcUrl, false, srcOpts);
      isNewProjectSession = false;

      applyLoadedProjectAudioPrefs(projectData);
      const baseUrl = new URL('.', window.location.href).href;
      await audio.loadProjectTracks(projectData, baseUrl, unpacked.trackAssetsByIndex);
      setLoading(false);
      finalizeLoadedTimelineState();
      if (ownsFileOp) {
        endAppFileOp('completed', {
          title: finalTitle,
          trackCount: audio.tracks ? audio.tracks.length : 0
        });
      }
    } catch (err) {
      if (ownsFileOp) {
        endAppFileOp('error', {
          archiveName: opts.archiveName || 'project.nanodaw',
          error: err && err.message ? err.message : String(err)
        });
      }
      throw err;
    }
  }

  // --- Load Project (Supports web .nanodaw archives [with or without project.json], cloud:<name>, web .json files, and local file-picker prompts!) ---
  async function loadProjectFromUrl(urlOrPath, options = {}) {
    if (typeof isRecordingBusy === 'function' && isRecordingBusy()) {
      showToast('Stop recording before opening another project.', 'warning', 3200);
      return;
    }
    dismissPostTakeReviewBar();
    if (audio && audio.isPlaying) {
      audio.stop();
    }
    const rawTarget = String(urlOrPath || '').trim();
    if (!rawTarget || rawTarget === ':none:') {
      state.suppressUrlSync = false;
      await initEmptyNoneProject(90, false);
      return;
    }

    if (/^cloud:/i.test(rawTarget) && cloudController) {
      const cloudName = rawTarget.replace(/^cloud:/i, '').trim();
      const ok = await cloudController.loadCloudProjectByName(cloudName, options);
      if (!ok) {
        await initEmptyNoneProject(90, false, { suppressUrlUpdate: true });
      }
      return;
    }

    const preserveCurrentHash = Boolean(options.preserveCurrentHash);
    if (!preserveCurrentHash) {
      // User explicitly chose a new remote URL or Demo from File -> Open: clear old project's URL hash first
      state.suppressUrlSync = false;
      window.history.replaceState(null, '', window.location.pathname);
    }

    try {
      const isExplicitRemoteHttp = /^https?:\/\//i.test(rawTarget);

      // 1. If the query parameter specifies a local file (file://..., C:\..., /Users/...), open the file picker immediately at startup
      if (!isExplicitRemoteHttp && looksLikeLocalDiskPath(rawTarget)) {
        await promptLocalProjectPickerOnStartup(rawTarget);
        return;
      }

      // 2. Fetch web project over HTTP/HTTPS (supports remote .nanodaw archives, audio-only .nanodaw/.zip archives, and .json definitions)
      const cleanPath = rawTarget.split('?')[0].split('#')[0].toLowerCase();
      const looksLikeArchive = cleanPath.endsWith('.nanodaw') || cleanPath.endsWith('.zip');
      beginAppFileOp('url_open', {
        target: rawTarget,
        looksLikeArchive
      });
      setLoading(true, looksLikeArchive ? 'Downloading .nanodaw archive...' : 'Fetching project...', 10);

      const fullUrl = new URL(rawTarget, window.location.href).href;
      const fetchT0 = performance.now();
      const res = await fetch(fullUrl, { cache: 'no-cache' });
      if (!res.ok) {
        // Fallback if a bare local filename (?project=my-song.nanodaw) was typed without file:// and isn't hosted online
        if (res.status === 404 && !isExplicitRemoteHttp && /\.(?:nanodaw|zip|json)$/i.test(cleanPath) && cleanPath !== 'demo.json') {
          endAppFileOp('local_picker_redirect', { target: rawTarget, status: 404 });
          await promptLocalProjectPickerOnStartup(rawTarget);
          return;
        }
        throw new Error(`Failed to load project: HTTP ${res.status}`);
      }

      const rawBuf = await res.arrayBuffer();
      const rawU8 = new Uint8Array(rawBuf);
      const isBundle = Boolean(window.ProjectBundle && typeof window.ProjectBundle.isZipBytes === 'function' && window.ProjectBundle.isZipBytes(rawU8));
      logAppFileDiag('URL_FETCH_DONE', {
        status: res.status,
        bytes: rawU8.byteLength,
        isBundle,
        fetchMs: Number((performance.now() - fetchT0).toFixed(1))
      });
      if (waveforms && typeof waveforms.clear === 'function') {
        waveforms.clear();
      }

      if (isBundle) {
        setLoading(true, 'Unpacking .nanodaw archive...', 45);
        const unpackT0 = performance.now();
        const unpacked = await window.ProjectBundle.unpackProjectZip(rawU8, { archiveName: rawTarget });
        const projectData = unpacked.projectData;
        logAppFileDiag('ARCHIVE_UNPACK_DONE', {
          title: projectData.title || 'Untitled Project',
          trackCount: Array.isArray(projectData.tracks) ? projectData.tracks.length : 0,
          generatedDescriptor: Boolean(unpacked.generatedDescriptor),
          unpackMs: Number((performance.now() - unpackT0).toFixed(1))
        });
        syncHeaderProjectTitle(projectData.title || 'Untitled Project');

        state.initProject(projectData, fullUrl, false, {
          isLocalBundle: false,
          isProjectNamed: !state.isPlaceholderProjectTitle(projectData.title)
        });
        isNewProjectSession = false;

        applyLoadedProjectAudioPrefs(projectData);
        const baseUrl = new URL('.', fullUrl).href;
        await audio.loadProjectTracks(projectData, baseUrl, unpacked.trackAssetsByIndex);
      } else {
        const text = new TextDecoder('utf-8').decode(rawU8);
        const projectData = JSON.parse(text);
        logAppFileDiag('PROJECT_JSON_PARSED', {
          title: projectData.title || 'Untitled Project',
          trackCount: Array.isArray(projectData.tracks) ? projectData.tracks.length : 0
        });
        syncHeaderProjectTitle(projectData.title || 'Untitled Project');

        state.initProject(projectData, fullUrl, false);
        isNewProjectSession = false;

        applyLoadedProjectAudioPrefs(projectData);
        const baseUrl = new URL('.', fullUrl).href;
        await audio.loadProjectTracks(projectData, baseUrl);
      }

      endAppFileOp('completed', {
        target: rawTarget,
        isBundle,
        trackCount: audio.tracks ? audio.tracks.length : 0
      });
      setLoading(false);
      finalizeLoadedTimelineState();

    } catch (err) {
      console.error('Error loading project:', err);
      endAppFileOp('error', {
        target: rawTarget,
        error: err && err.message ? err.message : String(err)
      });
      setLoading(false);
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        await initEmptyNoneProject(90, false, { suppressUrlUpdate: true });
        showToast('Offline mode active — ready for local projects, recording, and media import.', 'info', 4200);
        return;
      }
      showToast(`Error: ${err.message}`, 'error', 5000);
    }
  }

  // Instantiate Cloud Account, Versioning, Share & Admin Controller
  if (window.NanodawCloudController && typeof window.NanodawCloudController.create === 'function') {
    cloudController = window.NanodawCloudController.create({
      state,
      audio,
      showToast,
      setLoading,
      confirmDiscardUnsavedChanges: (opts, cb) => (
        confirmDiscardUnsavedChangesFn ? confirmDiscardUnsavedChangesFn(opts, cb) : cb()
      ),
      loadArchiveBytesIntoTimeline,
      openFileDialog: (...args) => openFileDialogFn && openFileDialogFn(...args),
      closeFileDialog: () => closeFileDialogFn && closeFileDialogFn(),
      refreshProfileBadgeCount: () => refreshProfileBadgeCountFn && refreshProfileBadgeCountFn(),
      syncOverlayTimingUI: (...args) => typeof syncOverlayTimingUI === 'function' && syncOverlayTimingUI(...args)
    });
    window.__nanodaw.cloud = cloudController;
    // Kick off non-blocking session & recent-projects fetch in parallel with initial timeline startup
    cloudController.refreshSessionAndProjects();
  }

  // Determine which project to load initially (:none:, ?new, ?share=shr_..., ?project=cloud:..., local file, or remote URL)
  const urlParams = new URLSearchParams(window.location.search);
  const rawStartupShare = (urlParams.get('share') || '').trim();
  const rawStartupProject = urlParams.get('project');
  const isExplicitNewQuery = urlParams.has('new') || /(?:^\?|&)new(?=&|$)/i.test(window.location.search);
  let isNewProjectSession = Boolean(isExplicitNewQuery || rawStartupProject === ':none:');

  try {
    if (rawStartupShare && /^shr_[A-Za-z0-9_-]{20,80}$/.test(rawStartupShare) && cloudController) {
      const ok = await cloudController.loadSharedCapabilityProject(rawStartupShare, { preserveCurrentHash: true });
      if (!ok) {
        await initEmptyNoneProject(90, false);
      }
    } else if (isNewProjectSession || !rawStartupProject) {
      const tempo = parseInt(urlParams.get('bpm') || '90', 10) || 90;
      await initEmptyNoneProject(tempo, isExplicitNewQuery, { suppressUrlUpdate: !isExplicitNewQuery && !rawStartupProject });
    } else {
      await loadProjectFromUrl(rawStartupProject, { preserveCurrentHash: true });
    }
  } catch (startupErr) {
    console.error('[Startup] Unhandled project startup error:', startupErr);
    if (window.zoomProfiler && typeof window.zoomProfiler.logDiag === 'function') {
      window.zoomProfiler.logDiag('STARTUP_PROJECT_LOAD_EXCEPTION', {
        message: startupErr && startupErr.message ? startupErr.message : String(startupErr),
        stack: startupErr && startupErr.stack ? String(startupErr.stack).slice(0, 600) : undefined
      }, { level: 'error', forcePersist: true });
    }
    setLoading(false);
    showToast(`Startup load error: ${startupErr && startupErr.message ? startupErr.message : startupErr}`, 'error', 6000);
  }

  if (cloudController) {
    cloudController.checkStartupAuthParams();
  }

  // Warn before closing/reloading tab whenever unsaved track or marker edits exist
  window.addEventListener('beforeunload', (e) => {
    if (state.hasUnsavedChanges) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  // --- Transport Controls ---
  const transportPlayRecSlot = document.getElementById('transportPlayRecSlot');
  const btnPlay = document.getElementById('btnPlay');
  const btnRewind = document.getElementById('btnRewind');
  const btnLoop = document.getElementById('btnLoop');
  const btnPrevMarker = document.getElementById('btnPrevMarker');
  const btnNextMarker = document.getElementById('btnNextMarker');
  const btnEditMenu = document.getElementById('btnEditMenu');
  const masterVolSlider = document.getElementById('masterVolSlider');
  const masterVolVal = document.getElementById('masterVolVal');

  if (btnPlay) {
    btnPlay.addEventListener('click', () => {
      if (isProcessingTake) return;
      if (isRecording) {
        stopRecording();
      } else if (isRecordingStarting || transportRecModeActive) {
        cancelRecording('stopped_during_start');
      } else {
        audio.togglePlay();
      }
    });
  }

  function handleRewind() {
    if (isRecordingBusy()) {
      showToast('Stop recording before rewinding.', 'info', 2000);
      return;
    }
    audio.seek(0);
    if (timeline && timeline.scrollToStart) {
      timeline.scrollToStart();
    }
  }

  if (btnRewind) {
    btnRewind.addEventListener('click', () => {
      handleRewind();
    });
  }

  if (btnLoop) {
    btnLoop.addEventListener('click', () => {
      audio.setLoop(!audio.isLooping);
      btnLoop.classList.toggle('active', audio.isLooping);
      showToast(audio.isLooping ? 'Loop Mode: Enabled' : 'Loop Mode: Disabled', 'info');
    });
  }

  // Marker Jump Prev / Next
  function jumpToRelativeMarker(direction) {
    if (isRecordingBusy()) {
      showToast('Stop recording before jumping to markers.', 'info', 2000);
      return;
    }
    const markers = state.markers;
    if (!markers || markers.length === 0) return;

    const currentTime = audio.playheadPosition;
    const threshold = 0.3; // seconds tolerance

    if (direction === -1) {
      // Find previous marker
      for (let i = markers.length - 1; i >= 0; i--) {
        if (markers[i].time < currentTime - threshold) {
          audio.seek(markers[i].time);
          if (timeline && timeline.scrollToMarker) timeline.scrollToMarker(markers[i].time);
          showToast(`Jumped to: ${markers[i].name}`, 'info', 1500);
          return;
        }
      }
      // If at start, jump to first marker or 0
      audio.seek(0);
      if (timeline && timeline.scrollToMarker) timeline.scrollToMarker(0);
    } else {
      // Find next marker
      for (let i = 0; i < markers.length; i++) {
        if (markers[i].time > currentTime + threshold) {
          audio.seek(markers[i].time);
          if (timeline && timeline.scrollToMarker) timeline.scrollToMarker(markers[i].time);
          showToast(`Jumped to: ${markers[i].name}`, 'info', 1500);
          return;
        }
      }
    }
  }

  if (btnPrevMarker) {
    btnPrevMarker.addEventListener('click', () => jumpToRelativeMarker(-1));
  }

  if (btnNextMarker) {
    btnNextMarker.addEventListener('click', () => jumpToRelativeMarker(1));
  }

  // Pencil Edit & Markers Launcher Button (wired in Wave Editing Mode controller below)
  if (btnEditMenu) {
    btnEditMenu.addEventListener('click', () => {
      if (isRecordingBusy()) {
        showToast('Stop recording before editing tracks or markers.', 'info', 2200);
        return;
      }
      if (typeof openEditLauncherDialog === 'function') {
        openEditLauncherDialog({ focusMarkerInput: false });
      }
    });
  }

  // Master Volume
  function updateMasterVolume(vol) {
    audio.setMasterVolume(vol);
    if (masterVolSlider) masterVolSlider.value = vol;
    if (masterVolVal) masterVolVal.textContent = timeline.formatGainDb(vol);

    const overlayVol = document.getElementById('overlayMasterVol');
    const overlayVolVal = document.getElementById('overlayMasterVolVal');
    if (overlayVol) overlayVol.value = vol;
    if (overlayVolVal) overlayVolVal.textContent = timeline.formatGainDb(vol);
  }

  if (masterVolSlider) {
    masterVolSlider.addEventListener('input', (e) => {
      updateMasterVolume(parseFloat(e.target.value));
    });
  }

  // Tools Overlay (Mobile Drawer)
  const btnToggleTools = document.getElementById('btnToggleTools');
  const toolsOverlay = document.getElementById('toolsOverlay');
  const btnCloseToolsOverlay = document.getElementById('btnCloseToolsOverlay');
  const overlayMasterVol = document.getElementById('overlayMasterVol');
  const overlayBtnLoop = document.getElementById('overlayBtnLoop');
  const overlayZoomIn = document.getElementById('overlayZoomIn');
  const overlayZoomOut = document.getElementById('overlayZoomOut');
  const overlayZoomFit = document.getElementById('overlayZoomFit');

  if (btnToggleTools && toolsOverlay) {
    btnToggleTools.addEventListener('click', () => {
      toolsOverlay.classList.remove('hidden');
      refreshProfileBadgeCount();
      if (typeof syncOverlayTimingUI === 'function') {
        syncOverlayTimingUI(true);
        syncRecordModalTemposFromProject();
      }
      if (cloudController) {
        cloudController.refreshSessionAndProjects();
      }
    });
  }

  if (btnCloseToolsOverlay && toolsOverlay) {
    btnCloseToolsOverlay.addEventListener('click', () => {
      toolsOverlay.classList.add('hidden');
    });
  }

  if (toolsOverlay) {
    toolsOverlay.addEventListener('click', (e) => {
      if (e.target === toolsOverlay) {
        toolsOverlay.classList.add('hidden');
      }
    });
  }

  if (overlayMasterVol) {
    overlayMasterVol.addEventListener('input', (e) => {
      updateMasterVolume(parseFloat(e.target.value));
    });
  }

  if (overlayBtnLoop) {
    overlayBtnLoop.addEventListener('click', () => {
      if (btnLoop) btnLoop.click();
      overlayBtnLoop.textContent = audio.isLooping ? 'Loop: ON' : 'Loop: OFF';
    });
  }

  if (overlayZoomIn) {
    overlayZoomIn.addEventListener('click', () => {
      if (btnZoomIn) btnZoomIn.click();
      else timeline.applyZoom(timeline.pixelsPerSecond * 1.3);
      if (profileEventCountEl && window.zoomProfiler) {
        profileEventCountEl.textContent = window.zoomProfiler.getEventCount();
      }
    });
  }
  if (overlayZoomOut) {
    overlayZoomOut.addEventListener('click', () => {
      if (btnZoomOut) btnZoomOut.click();
      else timeline.applyZoom(timeline.pixelsPerSecond / 1.3);
      if (profileEventCountEl && window.zoomProfiler) {
        profileEventCountEl.textContent = window.zoomProfiler.getEventCount();
      }
    });
  }
  if (overlayZoomFit) {
    overlayZoomFit.addEventListener('click', () => {
      if (btnZoomFit) btnZoomFit.click();
      toolsOverlay.classList.add('hidden');
      if (profileEventCountEl && window.zoomProfiler) {
        profileEventCountEl.textContent = window.zoomProfiler.getEventCount();
      }
    });
  }

  // Pinch Feedback Stretch Toggle in Overlay
  const overlayBtnTogglePinchStretch = document.getElementById('overlayBtnTogglePinchStretch');
  function updatePinchStretchBtnUI() {
    if (!overlayBtnTogglePinchStretch) return;
    const isStretch = timeline.pinchStretchWaveform;
    overlayBtnTogglePinchStretch.textContent = isStretch 
      ? 'Waveform Stretch: ON' 
      : 'Waveform Stretch: OFF (Dots Only)';
    overlayBtnTogglePinchStretch.style.color = isStretch ? '#38bdf8' : 'var(--text-secondary)';
    overlayBtnTogglePinchStretch.style.borderColor = isStretch ? 'rgba(56, 189, 248, 0.4)' : 'var(--border-subtle)';
  }
  updatePinchStretchBtnUI();

  if (overlayBtnTogglePinchStretch) {
    overlayBtnTogglePinchStretch.addEventListener('click', () => {
      const next = !timeline.pinchStretchWaveform;
      timeline.setPinchStretchWaveform(next);
      updatePinchStretchBtnUI();
      showToast(next ? 'Pinch: Hardware Stretch ON (Option C)' : 'Pinch: Dots Only (Option A, no waveform stretch)', 'info', 2500);
    });
  }

  // Global runtime helpers
  window.setPinchStretch = (enabled) => {
    const val = timeline.setPinchStretchWaveform(enabled);
    updatePinchStretchBtnUI();
    return val;
  };
  window.getPinchStretch = () => timeline.pinchStretchWaveform;

  function isRealtimeTracingEnabled() {
    return Boolean(
      window.zoomProfiler &&
      typeof window.zoomProfiler.isRealtimeTracing === 'function' &&
      window.zoomProfiler.isRealtimeTracing()
    );
  }

  const overlayBtnToggleTracingMode = document.getElementById('overlayBtnToggleTracingMode');
  function updateTracingModeBtnUI() {
    if (!overlayBtnToggleTracingMode) return;
    const isRealtime = isRealtimeTracingEnabled();
    overlayBtnToggleTracingMode.textContent = isRealtime ? 'Realtime Audio' : 'Interactive';
    overlayBtnToggleTracingMode.style.color = isRealtime ? '#38bdf8' : 'var(--text-secondary)';
    overlayBtnToggleTracingMode.style.borderColor = isRealtime ? 'rgba(56, 189, 248, 0.4)' : 'var(--border-subtle)';
  }

  function applyTracingMode(mode, announceToast = false) {
    const applied = (window.zoomProfiler && typeof window.zoomProfiler.setTracingMode === 'function')
      ? window.zoomProfiler.setTracingMode(mode)
      : 'interactive';
    const isRealtime = applied === 'realtime';
    updateTracingModeBtnUI();
    if (typeof recWorkletNode !== 'undefined' && recWorkletNode && recWorkletNode.port) {
      try {
        recWorkletNode.port.postMessage({ type: 'set_config', realtimeTracing: isRealtime });
      } catch (_) {}
    }
    if (typeof isRecording !== 'undefined' && isRecording) {
      if (isRealtime && !recStreamHealthTimerId) {
        recStreamHealthTimerId = setInterval(() => {
          if (!isRecording || !isRealtimeTracingEnabled()) return;
          if (!audio.isPlaying && typeof audio.sampleStreamHealthTick === 'function') {
            audio.sampleStreamHealthTick(0);
          }
        }, 62);
      } else if (!isRealtime && recStreamHealthTimerId) {
        clearInterval(recStreamHealthTimerId);
        recStreamHealthTimerId = null;
      }
    }
    if (announceToast) {
      showToast(
        isRealtime
          ? 'Tracing: Realtime Audio (stream & buffer diagnostics ON)'
          : 'Tracing: Interactive (zero active-stream overhead)',
        'info',
        2600
      );
    }
    return applied;
  }
  updateTracingModeBtnUI();

  if (overlayBtnToggleTracingMode) {
    overlayBtnToggleTracingMode.addEventListener('click', () => {
      const nextMode = isRealtimeTracingEnabled() ? 'interactive' : 'realtime';
      applyTracingMode(nextMode, true);
    });
  }

  window.setTracingMode = (mode) => applyTracingMode(mode, false);
  window.getTracingMode = () => (
    window.zoomProfiler && typeof window.zoomProfiler.getTracingMode === 'function'
      ? window.zoomProfiler.getTracingMode()
      : 'interactive'
  );

  // Zoom Controls
  const btnZoomIn = document.getElementById('btnZoomIn');
  const btnZoomOut = document.getElementById('btnZoomOut');
  const btnZoomFit = document.getElementById('btnZoomFit');

  if (btnZoomIn) {
    btnZoomIn.addEventListener('click', () => {
      if (window.zoomProfiler && window.ZOOM_OP) {
        window.zoomProfiler.startOp(window.ZOOM_OP.ZOOM_IN);
      }
      timeline.applyZoom(timeline.pixelsPerSecond * 1.3);
      if (window.zoomProfiler) {
        window.zoomProfiler.endOp();
      }
    });
  }
  if (btnZoomOut) {
    btnZoomOut.addEventListener('click', () => {
      if (window.zoomProfiler && window.ZOOM_OP) {
        window.zoomProfiler.startOp(window.ZOOM_OP.ZOOM_OUT);
      }
      timeline.applyZoom(timeline.pixelsPerSecond / 1.3);
      if (window.zoomProfiler) {
        window.zoomProfiler.endOp();
      }
    });
  }
  if (btnZoomFit) {
    btnZoomFit.addEventListener('click', () => {
      if (window.zoomProfiler && window.ZOOM_OP) {
        window.zoomProfiler.startOp(window.ZOOM_OP.ZOOM_FIT);
      }
      const fitZoom = timeline.computeProjectMinZoom();
      timeline.applyZoom(fitZoom);
      if (timeline.timelineScrollArea) {
        timeline.timelineScrollArea.scrollLeft = 0;
        timeline.scrollLeft = 0;
      }
      if (window.zoomProfiler) {
        window.zoomProfiler.endOp();
      }
    });
  }

  // Playback & Recording state UI changes: Toggle hero button between Play (green triangle) and Stop (red square)
  function updatePlayButtonUI(isPlaying) {
    if (!btnPlay) return;
    const showStop = Boolean(isPlaying || transportRecModeActive || isRecording);
    if (showStop) {
      btnPlay.classList.add('playing');
      btnPlay.title = (transportRecModeActive || isRecording) ? 'Stop Recording (Space)' : 'Stop (Space)';
      btnPlay.setAttribute('aria-label', (transportRecModeActive || isRecording) ? 'Stop recording' : 'Stop playback');
      btnPlay.innerHTML = `
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
          <rect x="5" y="5" width="14" height="14" rx="2"/>
        </svg>
      `;
    } else {
      btnPlay.classList.remove('playing');
      btnPlay.title = 'Play (Space)';
      btnPlay.setAttribute('aria-label', 'Play');
      btnPlay.innerHTML = `
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
          <polygon points="6 4 20 12 6 20 6 4"/>
        </svg>
      `;
    }
  }

  function setTransportRecordingUI(active) {
    transportRecModeActive = Boolean(active);
    if (transportPlayRecSlot) {
      transportPlayRecSlot.classList.toggle('recording-mode', transportRecModeActive);
    }
    updatePlayButtonUI(audio.isPlaying);
  }

  // --- Screen Wake Lock Management (prevent auto-lock during playback) ---
  let wakeLockSentinel = null;

  async function requestWakeLock() {
    if ('wakeLock' in navigator) {
      try {
        if (!wakeLockSentinel) {
          wakeLockSentinel = await navigator.wakeLock.request('screen');
          wakeLockSentinel.addEventListener('release', () => {
            wakeLockSentinel = null;
          });
        }
      } catch (err) {
        // Can reject if battery saver is active, window not visible, or permission denied
        console.warn('[WakeLock] Unable to acquire screen wake lock:', err);
      }
    }
  }

  async function releaseWakeLock() {
    if (wakeLockSentinel) {
      try {
        await wakeLockSentinel.release();
      } catch (err) {}
      wakeLockSentinel = null;
    }
  }

  // When tab becomes visible again while audio is playing or recording, re-acquire the wake lock
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState === 'visible' && ((audio && audio.isPlaying) || isRecording || isRecordingStarting)) {
      await requestWakeLock();
    }
  });

  audio.on('playback_started', () => {
    updatePlayButtonUI(true);
    requestWakeLock();
  });
  audio.on('playback_stopped', () => {
    updatePlayButtonUI(false);
    if (!isRecording && !isRecordingStarting) {
      releaseWakeLock();
    }
  });
  audio.on('playback_paused', () => {
    updatePlayButtonUI(false);
    if (!isRecording && !isRecordingStarting) {
      releaseWakeLock();
    }
  });

  // --- Native OS Share & Clipboard Fallback ---
  const btnShare = document.getElementById('btnShare');
  const shareModal = document.getElementById('shareModal');
  const shareUrlInput = document.getElementById('shareUrlInput');
  const btnCopyShareUrl = document.getElementById('btnCopyShareUrl');
  const btnCloseShareModal = document.getElementById('btnCloseShareModal');

  async function handleShare() {
    if (cloudController && await cloudController.handleHeaderShareClick()) {
      return;
    }
    const shareUrl = state.buildShareableUrl(true);
    const title = state.project?.title || 'NANOdaw Session';
    const text = `Listen to "${title}" multitrack recording on NANOdaw with customized mix and markers:`;

    if (navigator.share) {
      try {
        await navigator.share({
          title: `NANOdaw - ${title}`,
          text: text,
          url: shareUrl
        });
        showToast('Shared successfully!', 'success');
        return;
      } catch (err) {
        if (err.name !== 'AbortError') {
          console.warn('Native share failed, falling back to clipboard/modal:', err);
        } else {
          return; // User cancelled share dialog
        }
      }
    }

    // Fallback: copy to clipboard directly
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(shareUrl);
        showToast('Mix link copied to clipboard!', 'success', 4000);
      } else {
        throw new Error('Clipboard API unavailable');
      }
    } catch (clipErr) {
      // Fallback: Open Share Modal for manual copy
      if (shareModal && shareUrlInput) {
        shareUrlInput.value = shareUrl;
        shareModal.classList.remove('hidden');
        shareUrlInput.select();
      }
    }
  }

  if (btnShare) {
    btnShare.addEventListener('click', handleShare);
  }

  if (btnCopyShareUrl && shareUrlInput) {
    btnCopyShareUrl.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(shareUrlInput.value);
        showToast('Link copied to clipboard!', 'success');
        shareModal.classList.add('hidden');
      } catch (e) {
        shareUrlInput.select();
        document.execCommand('copy');
        showToast('Link copied to clipboard!', 'success');
        shareModal.classList.add('hidden');
      }
    });
  }

  if (btnCloseShareModal && shareModal) {
    btnCloseShareModal.addEventListener('click', () => shareModal.classList.add('hidden'));
  }

  // --- File Dialog -> Open Tab Controls & Unsaved Edits Confirmation ---
  const btnLoadRemoteProject = document.getElementById('btnLoadRemoteProject');
  const projectUrlInput = document.getElementById('projectUrlInput');
  const btnStartOver = document.getElementById('btnStartOver');
  const jsonFileInput = document.getElementById('jsonFileInput');
  const appendMediaFileInput = document.getElementById('appendMediaFileInput');
  const btnAppendMediaTracks = document.getElementById('btnAppendMediaTracks');
  const localBundleDropzone = document.getElementById('localBundleDropzone');

  const unsavedChangesConfirmDialog = document.getElementById('unsavedChangesConfirmDialog');
  const unsavedChangesConfirmDesc = document.getElementById('unsavedChangesConfirmDesc');
  const btnConfirmDiscardChanges = document.getElementById('btnConfirmDiscardChanges');
  let pendingUnsavedConfirmAction = null;
  let bypassUnsavedCheckForNextPickerClick = false;
  let allowNextPickedFileWithoutReconfirm = false;

  if (unsavedChangesConfirmDialog && !('closedBy' in HTMLDialogElement.prototype)) {
    const isOutsideConfirm = (e) => {
      const r = unsavedChangesConfirmDialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutsideConfirm = false;
    unsavedChangesConfirmDialog.addEventListener('pointerdown', (e) => {
      pressedOutsideConfirm = isOutsideConfirm(e);
    });
    unsavedChangesConfirmDialog.addEventListener('pointerup', (e) => {
      if (pressedOutsideConfirm && isOutsideConfirm(e)) {
        unsavedChangesConfirmDialog.close();
      }
    });
  }

  if (btnConfirmDiscardChanges && unsavedChangesConfirmDialog) {
    btnConfirmDiscardChanges.addEventListener('click', (e) => {
      e.preventDefault();
      const action = pendingUnsavedConfirmAction;
      pendingUnsavedConfirmAction = null;
      unsavedChangesConfirmDialog.returnValue = '';
      unsavedChangesConfirmDialog.close();
      if (typeof action === 'function') {
        action();
      }
    });
  }

  if (unsavedChangesConfirmDialog) {
    unsavedChangesConfirmDialog.addEventListener('close', () => {
      const choice = unsavedChangesConfirmDialog.returnValue;
      unsavedChangesConfirmDialog.returnValue = '';
      const action = pendingUnsavedConfirmAction;
      pendingUnsavedConfirmAction = null;
      if (choice === 'discard' && typeof action === 'function') {
        action();
      }
    });
  }

  function confirmDiscardUnsavedChanges(options, onConfirm) {
    if (!state.hasUnsavedChanges) {
      onConfirm();
      return;
    }
    const actionLabel = (options && options.actionLabel) || 'Discard & Continue';
    const targetPhrase = (options && options.targetPhrase) || 'open another project';
    const descText = `You have unsaved edits to waveforms/tracks or markers that will be lost if you ${targetPhrase}. Save your project (.nanodaw) first to keep them.`;

    if (unsavedChangesConfirmDialog && typeof unsavedChangesConfirmDialog.showModal === 'function') {
      if (unsavedChangesConfirmDesc) {
        unsavedChangesConfirmDesc.textContent = descText;
      }
      if (btnConfirmDiscardChanges) {
        btnConfirmDiscardChanges.textContent = actionLabel;
      }
      pendingUnsavedConfirmAction = onConfirm;
      unsavedChangesConfirmDialog.returnValue = '';
      unsavedChangesConfirmDialog.showModal();
    } else if (confirm(`${descText}\n\nDiscard unsaved edits and continue?`)) {
      onConfirm();
    }
  }
  confirmDiscardUnsavedChangesFn = confirmDiscardUnsavedChanges;

  function closeFileDialogIfOpen() {
    const dlg = document.getElementById('fileDialog');
    if (dlg && dlg.open) dlg.close();
    if (localReopenHintBanner) {
      localReopenHintBanner.hidden = true;
      localReopenHintBanner.textContent = '';
    }
  }

  async function performStartOver() {
    pendingLocalPromptActive = false;
    pendingUrlHashOverride = null;
    state.suppressUrlSync = false;
    isNewProjectSession = true;
    if (audio && audio.isPlaying) {
      audio.stop();
    }
    closeFileDialogIfOpen();
    window.history.replaceState(null, '', window.location.pathname);
    applyLoadedProjectAudioPrefs({ masterVolume: 1.0, isLooping: false });
    await initEmptyNoneProject(90, true);
    showToast('Started over with a new empty project', 'info', 2500);
  }

  if (btnStartOver) {
    btnStartOver.addEventListener('click', () => {
      if (isRecordingBusy()) {
        showToast('Stop recording before starting over.', 'warning', 3000);
        return;
      }
      confirmDiscardUnsavedChanges(
        { actionLabel: 'Discard & Start Over', targetPhrase: 'start over with a new empty project' },
        () => { performStartOver(); }
      );
    });
  }

  if (btnLoadRemoteProject && projectUrlInput) {
    const submitRemoteUrl = () => {
      if (isRecordingBusy()) {
        showToast('Stop recording before loading another project.', 'warning', 3000);
        return;
      }
      const url = projectUrlInput.value.trim();
      if (url) {
        confirmDiscardUnsavedChanges(
          { actionLabel: 'Discard & Load URL', targetPhrase: 'load a remote project' },
          () => {
            pendingLocalPromptActive = false;
            pendingUrlHashOverride = null;
            state.suppressUrlSync = false;
            closeFileDialogIfOpen();
            loadProjectFromUrl(url, { preserveCurrentHash: false });
          }
        );
      }
    };
    btnLoadRemoteProject.addEventListener('click', submitRemoteUrl);
    projectUrlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        submitRemoteUrl();
      }
    });
  }

  function isProjectDescriptorOrArchiveFile(file) {
    if (!file) return false;
    const lowerName = String(file.name || '').toLowerCase().trim();
    const mime = String(file.type || '').toLowerCase();
    if (lowerName.endsWith('.nanodaw') || lowerName.endsWith('.zip') || lowerName.endsWith('.json')) {
      return true;
    }
    if (mime === 'application/json' || mime === 'application/zip' || mime === 'application/x-zip-compressed') {
      return true;
    }
    return false;
  }

  function stripMediaFileExtension(filename) {
    if (window.ProjectBundle && typeof window.ProjectBundle.stripAudioExtension === 'function') {
      return window.ProjectBundle.stripAudioExtension(filename);
    }
    const base = String(filename || '').replace(/^.*[\\/]/, '');
    return base.replace(/\.[^.]+$/, '').trim() || 'Track';
  }

  /**
   * Import 1 or more standalone audio and/or video files (extracting audio streams from video files
   * and discarding compressed video bytes so only PCM samples are stored).
   * - mode === 'replace': initializes a clean multitrack project with 1 track per file.
   * - mode === 'append': appends 1 track per file to the currently open project.
   */
  async function importLocalMediaFiles(files, options = {}) {
    if (isRecordingBusy()) {
      showToast('Stop recording before importing media files.', 'warning', 3200);
      return;
    }
    const fileArr = Array.from(files || []).filter(Boolean);
    if (fileArr.length === 0) return;
    if (audio && audio.isPlaying) {
      audio.stop();
    }

    const appendToCurrent = Boolean(options.append);
    const palette = (window.ProjectBundle && Array.isArray(window.ProjectBundle.AUTO_TRACK_PALETTE))
      ? window.ProjectBundle.AUTO_TRACK_PALETTE
      : ['#00f2fe', '#38ef7d', '#ff758c', '#f7797d', '#c471ed', '#fbb034', '#38bdf8', '#a78bfa'];

    if (!appendToCurrent) {
      pendingLocalPromptActive = false;
      pendingUrlHashOverride = null;
      state.suppressUrlSync = false;
    }

    const decodedTracks = [];
    const failedFiles = [];

    beginAppFileOp(appendToCurrent ? 'media_append' : 'media_import', {
      fileCount: fileArr.length,
      append: appendToCurrent,
      files: fileArr.slice(0, 12).map((f) => ({ name: f.name, bytes: f.size || 0 }))
    });

    try {
      for (let i = 0; i < fileArr.length; i++) {
        const f = fileArr[i];
        const isVid = audio._isVideoPathOrMime(f.name || '', f.type || '');
        const actionVerb = isVid ? 'Extracting audio from' : 'Importing';
        const pct = Math.min(92, Math.round(15 + ((i / fileArr.length) * 75)));
        setLoading(
          true,
          fileArr.length > 1
            ? `(${i + 1}/${fileArr.length}) ${actionVerb} "${f.name}"...`
            : `${actionVerb} "${f.name}"...`,
          pct
        );

        try {
          const extracted = await audio.extractAudioFromMediaFile(f);
          decodedTracks.push({
            fileName: f.name,
            trackName: stripMediaFileExtension(f.name),
            audioBuffer: extracted.audioBuffer,
            isVideo: extracted.isVideo,
            sourceBytes: extracted.sourceBytes,
            sourceFormat: extracted.sourceFormat,
            sourceBitDepth: extracted.sourceBitDepth
          });
        } catch (fileErr) {
          console.warn(`Media import failed for "${f.name}":`, fileErr);
          failedFiles.push({ name: f.name, error: fileErr?.message || String(fileErr) });
        }
      }

      if (decodedTracks.length === 0) {
        const firstReason = failedFiles[0] ? failedFiles[0].error : 'Unsupported media format.';
        endAppFileOp('error', {
          importedCount: 0,
          failedCount: failedFiles.length,
          error: firstReason
        });
        setLoading(false);
        showToast(`Could not import media: ${firstReason}`, 'error', 5200);
        return;
      }

      closeFileDialogIfOpen();

      if (!appendToCurrent) {
        const detectedTempo = (window.ProjectBundle && typeof window.ProjectBundle.detectBpmHint === 'function')
          ? window.ProjectBundle.detectBpmHint(decodedTracks.map(t => t.fileName))
          : 120;
        const derivedTitle = decodedTracks.length === 1
          ? decodedTracks[0].trackName
          : `Imported Session (${decodedTracks.length} tracks)`;

        await initEmptyNoneProject(detectedTempo, false);
        if (decodedTracks.length === 1 && decodedTracks[0].trackName) {
          state.setProjectTitle(derivedTitle);
          syncHeaderProjectTitle(derivedTitle);
        }
        isNewProjectSession = false;
      }

      const colorOffset = audio.tracks ? audio.tracks.length : 0;
      let videoExtractedCount = 0;
      for (let i = 0; i < decodedTracks.length; i++) {
        const item = decodedTracks[i];
        if (item.isVideo) videoExtractedCount++;
        const color = palette[(colorOffset + i) % palette.length];
        audio.addImportedMediaTrack({
          name: item.trackName,
          audioBuffer: item.audioBuffer,
          offset: 0,
          color,
          sourceBytes: item.sourceBytes,
          sourceFormat: item.sourceFormat,
          sourceBitDepth: item.sourceBitDepth
        });
      }

      state.markUnsavedEdit('media_imported');
      finalizeLoadedTimelineState();
      endAppFileOp('completed', {
        importedCount: decodedTracks.length,
        videoExtractedCount,
        failedCount: failedFiles.length
      });
      setLoading(false);

      const n = decodedTracks.length;
      const vidSuffix = videoExtractedCount > 0
        ? ` (${videoExtractedCount} extracted from video)`
        : '';
      const failSuffix = failedFiles.length > 0
        ? ` — ${failedFiles.length} skipped (${failedFiles[0].error})`
        : '';
      showToast(
        `${appendToCurrent ? 'Added' : 'Imported'} ${n} track${n === 1 ? '' : 's'}${vidSuffix}${failSuffix}`,
        failedFiles.length > 0 ? 'warning' : 'success',
        4200
      );
    } catch (err) {
      console.error('Failed to import media files:', err);
      endAppFileOp('error', {
        error: err && err.message ? err.message : String(err)
      });
      setLoading(false);
      showToast(`Import failed: ${err.message}`, 'error', 5000);
    } finally {
      if (jsonFileInput) jsonFileInput.value = '';
      if (appendMediaFileInput) appendMediaFileInput.value = '';
    }
  }

  async function handleLocalProjectFiles(fileList) {
    if (isRecordingBusy()) {
      showToast('Stop recording before opening files.', 'warning', 3200);
      return;
    }
    const files = Array.from(fileList || []).filter(Boolean);
    if (files.length === 0) return;

    // Multi-file selection (or single audio/video media file) -> import 1 track per media file!
    if (files.length > 1 || !isProjectDescriptorOrArchiveFile(files[0])) {
      const targetPhrase = files.length === 1
        ? `import "${files[0].name}" as a new session`
        : `import ${files.length} media files as a new session`;
      if (state.hasUnsavedChanges && !allowNextPickedFileWithoutReconfirm) {
        confirmDiscardUnsavedChanges(
          { actionLabel: 'Discard & Import', targetPhrase },
          () => {
            allowNextPickedFileWithoutReconfirm = true;
            handleLocalProjectFiles(files);
          }
        );
        return;
      }
      allowNextPickedFileWithoutReconfirm = false;

      // Double-check if a single extensionless/unknown file actually starts with PKZIP magic bytes (.nanodaw)
      if (files.length === 1) {
        try {
          const headerSlice = new Uint8Array(await files[0].slice(0, 4).arrayBuffer());
          if (window.ProjectBundle && window.ProjectBundle.isZipBytes(headerSlice)) {
            allowNextPickedFileWithoutReconfirm = true;
            await handleLocalProjectFile(files[0]);
            return;
          }
        } catch (_) {}
      }

      const mediaOnly = files.filter((f) => !isProjectDescriptorOrArchiveFile(f));
      if (mediaOnly.length > 0) {
        await importLocalMediaFiles(mediaOnly, { append: false });
        return;
      }
    }

    await handleLocalProjectFile(files[0]);
  }

  async function handleLocalProjectFile(file) {
    if (!file) return;
    if (isRecordingBusy()) {
      showToast('Stop recording before opening a project file.', 'warning', 3200);
      return;
    }
    if (audio && audio.isPlaying) {
      audio.stop();
    }
    if (state.hasUnsavedChanges && !allowNextPickedFileWithoutReconfirm) {
      confirmDiscardUnsavedChanges(
        { actionLabel: 'Discard & Open File', targetPhrase: `open "${file.name}"` },
        () => {
          allowNextPickedFileWithoutReconfirm = true;
          handleLocalProjectFile(file);
        }
      );
      return;
    }
    allowNextPickedFileWithoutReconfirm = false;

    // Best path available from browser File / FileSystem runtime (full path in desktop shells, or file://<filename> when OS path is hidden)
    const rawFilePath = String(file.path || file.webkitRelativePath || file.name || 'project.nanodaw').trim();
    const localFilePath = normalizeLocalProjectRef(rawFilePath);
    const hashOverrideToApply = pendingUrlHashOverride !== null ? pendingUrlHashOverride : '';
    pendingLocalPromptActive = false;
    pendingUrlHashOverride = null;
    state.suppressUrlSync = false;

    try {
      beginAppFileOp('local_file_open', {
        fileName: file.name,
        byteSize: file.size || 0
      });
      setLoading(true, `Opening "${file.name}"...`, 20);
      const readT0 = performance.now();
      const rawBuf = await file.arrayBuffer();
      const rawU8 = new Uint8Array(rawBuf);
      const isBundle = Boolean(window.ProjectBundle && typeof window.ProjectBundle.isZipBytes === 'function' && window.ProjectBundle.isZipBytes(rawU8));
      logAppFileDiag('LOCAL_FILE_READ_DONE', {
        fileName: file.name,
        bytes: rawU8.byteLength,
        isBundle,
        readMs: Number((performance.now() - readT0).toFixed(1))
      });
      if (waveforms && typeof waveforms.clear === 'function') {
        waveforms.clear();
      }

      if (isBundle) {
        setLoading(true, 'Unpacking local .nanodaw archive...', 50);
        const unpackT0 = performance.now();
        const unpacked = await window.ProjectBundle.unpackProjectZip(rawU8, { archiveName: file.name });
        const projectData = unpacked.projectData;
        const fallbackTitle = (window.ProjectBundle.stripArchiveExtension
          ? window.ProjectBundle.stripArchiveExtension(file.name)
          : String(file.name || '').replace(/\.(?:nanodaw\.zip|nanodaw|zip)$/i, '').trim());
        if (state.isPlaceholderProjectTitle(projectData.title) && fallbackTitle) {
          projectData.title = fallbackTitle;
        }
        logAppFileDiag('ARCHIVE_UNPACK_DONE', {
          title: projectData.title || fallbackTitle || 'Local Project',
          trackCount: Array.isArray(projectData.tracks) ? projectData.tracks.length : 0,
          generatedDescriptor: Boolean(unpacked.generatedDescriptor),
          unpackMs: Number((performance.now() - unpackT0).toFixed(1))
        });

        closeFileDialogIfOpen();
        window.history.replaceState(null, '', window.location.pathname);
        syncHeaderProjectTitle(projectData.title || fallbackTitle || 'Local Project');

        state.initProject(projectData, localFilePath, false, {
          isLocalBundle: true,
          isProjectNamed: !state.isPlaceholderProjectTitle(projectData.title),
          hashOverride: hashOverrideToApply
        });
        isNewProjectSession = false;

        applyLoadedProjectAudioPrefs(projectData);
        await audio.loadProjectTracks(projectData, window.location.href, unpacked.trackAssetsByIndex);
        finalizeLoadedTimelineState();
        endAppFileOp('completed', {
          fileName: file.name,
          isBundle: true,
          trackCount: audio.tracks ? audio.tracks.length : 0
        });
        setLoading(false);

        const autoGenSuffix = unpacked.generatedDescriptor ? ' (descriptor auto-generated from audio)' : '';
        showToast(`Opened "${projectData.title}" (${audio.tracks.length} track${audio.tracks.length === 1 ? '' : 's'})${autoGenSuffix}`, 'success', 3600);
      } else {
        const text = new TextDecoder('utf-8').decode(rawU8);
        const projectData = JSON.parse(text);
        logAppFileDiag('PROJECT_JSON_PARSED', {
          fileName: file.name,
          title: projectData.title || file.name,
          trackCount: Array.isArray(projectData.tracks) ? projectData.tracks.length : 0
        });
        closeFileDialogIfOpen();

        window.history.replaceState(null, '', window.location.pathname);
        syncHeaderProjectTitle(projectData.title || file.name);
        state.initProject(projectData, localFilePath, false, {
          isLocalBundle: true,
          isProjectNamed: !state.isPlaceholderProjectTitle(projectData.title),
          hashOverride: hashOverrideToApply
        });
        isNewProjectSession = false;

        applyLoadedProjectAudioPrefs(projectData);
        await audio.loadProjectTracks(projectData, window.location.href);
        finalizeLoadedTimelineState();
        endAppFileOp('completed', {
          fileName: file.name,
          isBundle: false,
          trackCount: audio.tracks ? audio.tracks.length : 0
        });
        setLoading(false);
      }
    } catch (err) {
      console.error('Failed to open local project file:', err);
      endAppFileOp('error', {
        fileName: file.name,
        error: err && err.message ? err.message : String(err)
      });
      setLoading(false);
      showToast(`Failed to open project: ${err.message}`, 'error', 5000);
    } finally {
      if (jsonFileInput) jsonFileInput.value = '';
    }
  }

  if (jsonFileInput) {
    jsonFileInput.addEventListener('click', (e) => {
      if (bypassUnsavedCheckForNextPickerClick) {
        bypassUnsavedCheckForNextPickerClick = false;
        return;
      }
      if (state.hasUnsavedChanges) {
        e.preventDefault();
        confirmDiscardUnsavedChanges(
          { actionLabel: 'Discard & Open File', targetPhrase: 'open a local project file' },
          () => {
            bypassUnsavedCheckForNextPickerClick = true;
            allowNextPickedFileWithoutReconfirm = true;
            jsonFileInput.click();
          }
        );
      }
    });
    jsonFileInput.addEventListener('cancel', () => {
      allowNextPickedFileWithoutReconfirm = false;
    });
    jsonFileInput.addEventListener('change', (e) => {
      const files = e.target.files ? Array.from(e.target.files) : [];
      if (files.length > 0) handleLocalProjectFiles(files);
    });
  }

  if (btnAppendMediaTracks && appendMediaFileInput) {
    btnAppendMediaTracks.addEventListener('click', () => {
      if (isRecordingBusy()) {
        showToast('Stop recording before adding tracks.', 'warning', 3000);
        return;
      }
      appendMediaFileInput.click();
    });
    appendMediaFileInput.addEventListener('change', (e) => {
      const files = e.target.files ? Array.from(e.target.files) : [];
      if (files.length > 0) {
        importLocalMediaFiles(files, { append: true });
      }
    });
  }

  if (localBundleDropzone) {
    ['dragenter', 'dragover'].forEach((evtName) => {
      localBundleDropzone.addEventListener(evtName, (e) => {
        e.preventDefault();
        e.stopPropagation();
        localBundleDropzone.classList.add('drag-over');
      });
    });
    ['dragleave', 'drop'].forEach((evtName) => {
      localBundleDropzone.addEventListener(evtName, (e) => {
        e.preventDefault();
        e.stopPropagation();
        localBundleDropzone.classList.remove('drag-over');
      });
    });
    localBundleDropzone.addEventListener('drop', (e) => {
      const files = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
      if (files.length > 0) {
        const phrase = files.length === 1 ? `open "${files[0].name}"` : `import ${files.length} files`;
        confirmDiscardUnsavedChanges(
          { actionLabel: 'Discard & Open', targetPhrase: phrase },
          () => {
            allowNextPickedFileWithoutReconfirm = true;
            handleLocalProjectFiles(files);
          }
        );
      }
    });
  }

  // --- Recording Engine & 2-Pass Sync Controller ---
  const btnRecord = document.getElementById('btnRecord');
  const recordSetupModal = document.getElementById('recordSetupModal');
  const btnCloseRecordSetupModal = document.getElementById('btnCloseRecordSetupModal');
  const btnCancelRecordSetup = document.getElementById('btnCancelRecordSetup');
  const recordDeviceSelect = document.getElementById('recordDeviceSelect');
  const recordChannelSelect = document.getElementById('recordChannelSelect');
  const recordChannelStatusBadge = document.getElementById('recordChannelStatusBadge');
  const record2PassSync = document.getElementById('record2PassSync');
  const container2PassSync = document.getElementById('container2PassSync');
  const containerSinglePass = document.getElementById('containerSinglePass');
  const guideModeSynth = document.getElementById('guideModeSynth');
  const guideModeTrack = document.getElementById('guideModeTrack');
  const guideSynthSubOptions = document.getElementById('guideSynthSubOptions');
  const guideTrackSubOptions = document.getElementById('guideTrackSubOptions');
  const syncSynthTempo = document.getElementById('syncSynthTempo');
  const syncMetronomeOn = document.getElementById('syncMetronomeOn');
  const syncMetronomeVolume = document.getElementById('syncMetronomeVolume');
  const syncGuideTrackRow = document.getElementById('syncGuideTrackRow');
  const syncGuideTrackLabel = document.getElementById('syncGuideTrackLabel');
  const syncGuideTrackSelect = document.getElementById('syncGuideTrackSelect');
  const singleMetronomeOn = document.getElementById('singleMetronomeOn');
  const singleMetronomeSubOptions = document.getElementById('singleMetronomeSubOptions');
  const singleMetronomeTempo = document.getElementById('singleMetronomeTempo');
  const singleMetronomeVolume = document.getElementById('singleMetronomeVolume');
  const startRecBtnWrap = document.getElementById('startRecBtnWrap');
  const btnStartRecordingAction = document.getElementById('btnStartRecordingAction');
  const guideTrackEmptyHintPopup = document.getElementById('guideTrackEmptyHintPopup');

  // Metronome Tab Elements
  const tabBtnRecord = document.getElementById('tabBtnRecord');
  const tabBtnMetronome = document.getElementById('tabBtnMetronome');
  const tabContentRecord = document.getElementById('tabContentRecord');
  const tabContentMetronome = document.getElementById('tabContentMetronome');
  const recordModalHeaderTitle = document.getElementById('recordModalHeaderTitle');
  const syncTrackFirstBeat = document.getElementById('syncTrackFirstBeat');
  const syncTrackNumBeats = document.getElementById('syncTrackNumBeats');

  if (syncTrackNumBeats) {
    const onBeatsChange = () => {
      if (typeof refreshPeakTriangleShades === 'function') {
        refreshPeakTriangleShades();
      }
      if (typeof updateSyncSequencePreview === 'function') {
        updateSyncSequencePreview();
      }
    };
    syncTrackNumBeats.addEventListener('input', onBeatsChange);
    syncTrackNumBeats.addEventListener('change', onBeatsChange);
  }
  if (syncTrackFirstBeat) {
    const onFirstBeatChange = () => {
      if (typeof updateSyncSequencePreview === 'function') {
        updateSyncSequencePreview();
      }
    };
    syncTrackFirstBeat.addEventListener('input', onFirstBeatChange);
    syncTrackFirstBeat.addEventListener('change', onFirstBeatChange);
  }

  const metroTrackName = document.getElementById('metroTrackName');
  const metroTempo = document.getElementById('metroTempo');
  const metroBeatsPerMeasure = document.getElementById('metroBeatsPerMeasure');
  const metroDuration = document.getElementById('metroDuration');
  const btnGoMetronome = document.getElementById('btnGoMetronome');
  const btnCancelMetronome = document.getElementById('btnCancelMetronome');
  const recordTabFooterActions = document.getElementById('recordTabFooterActions');
  const metroTabFooterActions = document.getElementById('metroTabFooterActions');
  const vuPermDeniedOverlay = document.getElementById('vuPermDeniedOverlay');
  const btnVuPermStripTrigger = document.getElementById('btnVuPermStripTrigger');
  const btnVuPermConfirmBanner = document.getElementById('btnVuPermConfirmBanner');
  const vuPermBannerText = document.getElementById('vuPermBannerText');
  const recordAutoGain = document.getElementById('recordAutoGain');
  const recordAutoGainBadge = document.getElementById('recordAutoGainBadge');

  // Microphone permission state, full-duplex dialog readiness & two-tap VU permission-denied UX state
  let micPermissionState = 'unknown'; // 'unknown' | 'granted' | 'denied' | 'error'
  let vuPermArmed = false;
  let vuPermHardBlockedShown = false;
  let vuPermDisarmTimerId = null;
  let vuPermRetryInFlight = false;
  let dialogFullDuplexClockVerified = false;
  let dialogBackingDecodeWaitTimedOut = false;
  let duplexVerifyTimerId = null;
  let reusableEnumeratedStream = null;
  let isBlockingEnumerateInFlight = false;
  let devicesDirtySinceLastEnumerate = true;

  function isRecordingBusy() {
    return Boolean(isRecording || isRecordingStarting || isProcessingTake);
  }

  function syncRecordingBusyFlag() {
    if (audio) {
      audio.isRecordingBusy = isRecordingBusy();
    }
  }

  function disposeReusableEnumeratedStream() {
    if (reusableEnumeratedStream) {
      try {
        reusableEnumeratedStream.getTracks().forEach(t => t.stop());
      } catch (_) {}
      reusableEnumeratedStream = null;
    }
  }

  function isMicPermissionDeniedError(err) {
    if (!err) return false;
    const name = String(err.name || '');
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') return true;
    const msg = String(err.message || '').toLowerCase();
    return msg.includes('permission denied') || msg.includes('not allowed by the user agent');
  }

  function isRecordSetupModalOpen() {
    return Boolean(
      recordSetupModal &&
      !recordSetupModal.classList.contains('hidden') &&
      recordSetupModal.style.display !== 'none'
    );
  }

  function isVuCaptureLive() {
    if (!vuStream || !vuStream.active || !vuSource || !vuAnalyser) return false;
    const tracks = typeof vuStream.getAudioTracks === 'function' ? vuStream.getAudioTracks() : [];
    return tracks.length > 0 && tracks[0].readyState === 'live';
  }

  function isDialogPlaybackSilenceLive() {
    return Boolean(
      audio &&
      audio.audioCtx &&
      audio.audioCtx.state === 'running' &&
      audio.isDialogSilencePlaying &&
      audio.dialogSilenceSource
    );
  }

  function isRecordDialogEngineReady() {
    if (micPermissionState !== 'granted') return false;
    if (isBlockingEnumerateInFlight || vuIsStarting || vuPermRetryInFlight) return false;
    if (!isVuCaptureLive()) return false;
    if (!isDialogPlaybackSilenceLive()) return false;
    if (workletInitPromise && workletSettledCtx !== audio.audioCtx) return false;
    if (!dialogBackingDecodeWaitTimedOut && audio && typeof audio.arePlayheadChunksDecoded === 'function') {
      if (!audio.arePlayheadChunksDecoded(audio.playheadPosition || 0)) return false;
    }
    return Boolean(dialogFullDuplexClockVerified);
  }

  function invalidateDialogEngineReady() {
    if (duplexVerifyTimerId) {
      clearTimeout(duplexVerifyTimerId);
      duplexVerifyTimerId = null;
    }
    dialogFullDuplexClockVerified = false;
    dialogBackingDecodeWaitTimedOut = false;
    if (typeof syncStartRecordingButtonState === 'function') {
      syncStartRecordingButtonState();
    }
  }

  function scheduleFullDuplexReadinessCheck() {
    if (duplexVerifyTimerId) {
      clearTimeout(duplexVerifyTimerId);
      duplexVerifyTimerId = null;
    }
    let baselineCtxTime = null;
    let prioritizedPlayheadDecode = false;
    const pollStartMs = performance.now();
    dialogBackingDecodeWaitTimedOut = false;
    const tick = () => {
      duplexVerifyTimerId = null;
      if (!isRecordSetupModalOpen() || isRecording || isRecordingStarting) return;
      if (micPermissionState === 'denied' || micPermissionState === 'error') {
        dialogFullDuplexClockVerified = false;
        syncStartRecordingButtonState();
        return;
      }

      if (audio.isDialogSilencePlaying && audio.audioCtx && (audio.audioCtx.state === 'suspended' || audio.audioCtx.state === 'interrupted')) {
        audio.audioCtx.resume().catch(() => {});
      }

      const workletReady = !workletInitPromise || workletSettledCtx === audio.audioCtx;
      const prereqsLive = (
        micPermissionState === 'granted' &&
        !isBlockingEnumerateInFlight &&
        !vuIsStarting &&
        !vuPermRetryInFlight &&
        workletReady &&
        isVuCaptureLive() &&
        isDialogPlaybackSilenceLive()
      );

      if (!prereqsLive) {
        baselineCtxTime = null;
        dialogFullDuplexClockVerified = false;
        syncStartRecordingButtonState();
        duplexVerifyTimerId = setTimeout(tick, 16);
        return;
      }

      const curTime = Number(audio.audioCtx.currentTime || 0);
      if (baselineCtxTime === null) {
        baselineCtxTime = curTime;
        duplexVerifyTimerId = setTimeout(tick, 12);
        return;
      }

      // 15ms (720 samples @ 48kHz) resolves on the very first 1024-frame (21.33ms) iOS CoreAudio hardware callback
      // while guaranteeing full-duplex audio render callbacks are actively advancing.
      const advancedSec = curTime - baselineCtxTime;
      if (advancedSec >= 0.015) {
        if (!dialogFullDuplexClockVerified) {
          dialogFullDuplexClockVerified = true;
          recDiag('REC_DIALOG_FULL_DUPLEX_READY', {
            ctxTimeAdvanceSec: Number(advancedSec.toFixed(4)),
            sampleRate: audio.audioCtx.sampleRate
          });
        }
        const chunksReady = !audio || typeof audio.arePlayheadChunksDecoded !== 'function' || audio.arePlayheadChunksDecoded(audio.playheadPosition || 0);
        if (!chunksReady && (performance.now() - pollStartMs) < 2400) {
          if (!prioritizedPlayheadDecode && typeof audio.prioritizeSeek === 'function') {
            prioritizedPlayheadDecode = true;
            audio.prioritizeSeek(audio.playheadPosition || 0);
          }
          syncStartRecordingButtonState();
          duplexVerifyTimerId = setTimeout(tick, 24);
          return;
        }
        if (!chunksReady) {
          dialogBackingDecodeWaitTimedOut = true;
        }
        syncStartRecordingButtonState();
        return;
      }

      duplexVerifyTimerId = setTimeout(tick, 12);
    };

    // Sample baselineCtxTime immediately (0ms delay) when prerequisites are already live
    tick();
  }

  function syncRecordDialogMonitorCompensation() {
    if (typeof audio.setRecordingMonitorCompensation !== 'function') return;
    if (!isRecordSetupModalOpen() && !isRecording) {
      audio.setRecordingMonitorCompensation(false);
      return;
    }
    const rawLabel = typeof getSelectedDeviceRawLabel === 'function' ? getSelectedDeviceRawLabel() : '';
    const flags = classifyInputDeviceLabel(rawLabel);
    const enableBoost = Boolean(isIOSorIPad() && !flags.isUsb);
    audio.setRecordingMonitorCompensation(enableBoost);
  }

  function syncRecordDialogSilencePlayback() {
    if (isRecordSetupModalOpen() && !isRecording) {
      syncRecordDialogMonitorCompensation();
      if (typeof audio.startDialogSilenceLoop === 'function') {
        audio.startDialogSilenceLoop();
      }
    } else if (typeof audio.stopDialogSilenceLoop === 'function') {
      audio.stopDialogSilenceLoop();
    }
  }

  function isIOSorIPad() {
    const ua = navigator.userAgent || '';
    const isIOSPlatform = /iPad|iPhone|iPod/.test(ua);
    const isIPadOS = (typeof navigator !== 'undefined' && navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    return isIOSPlatform || isIPadOS;
  }

  function computeDeviceSafeMaxRecordingSec() {
    const devMem = (typeof navigator !== 'undefined' && typeof navigator.deviceMemory === 'number' && navigator.deviceMemory > 0)
      ? navigator.deviceMemory
      : null;
    const ua = (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent : '';
    const isMobile = isIOSorIPad() || /Android|Mobile/i.test(ua);
    if (devMem !== null && devMem <= 2) return 1200; // 20:00 safe cap on <= 2 GB RAM devices
    if (isMobile || (devMem !== null && devMem <= 4)) return 1800; // 30:00 safe cap on mobile / 4 GB devices
    return 3600; // 60:00 cap on desktop (>= 8 GB or unspecified desktop)
  }

  if (audio) {
    audio.maxSupportedDurationSec = computeDeviceSafeMaxRecordingSec();
  }

  // Classify input device labels across Android (where Chromium names USB interfaces "USB headset"),
  // iOS/macOS CoreAudio, Windows WDM/WASAPI, and Linux ALSA/PipeWire.
  function classifyInputDeviceLabel(rawLabel) {
    const label = String(rawLabel || '').trim();
    const isUsb = /\busb\b|m-audio|\bair\s*192|scarlett|focusrite|behringer|\bumc\d|steinberg|\bur\d|motu|presonus|audient|\bssl\b|volt\s*\d|rubix|zoom\s+[hlu]\d|tascam|line\s*6|helix|irig|apogee|rode|shure|yeti|analogue\s*\d|analog\s*\d|external\s*audio/i.test(label);
    const isWiredHeadset = !isUsb && /\bwired\s*headset\b|\bheadset\s*microphone\b|\bearpods\b/i.test(label);
    const isBt = !isUsb && !isWiredHeadset && !/\busb\b|\bwired\b/i.test(label) && /bluetooth|hands-free|\bhfp\b|\bsco\b|powerbeat|airpod|galaxy\s*buds|pixel\s*buds|wh-|wf-|bose|wireless|headset/i.test(label);
    const isInternal = !isUsb && !isBt && !isWiredHeadset && /built-in|internal|phone|iphone|ipad|speakerphone|camcorder|front|back|^default\b|microphone$/i.test(label);
    return { isUsb, isBt, isWiredHeadset, isInternal };
  }

  // Detect 1-based hardware pair numbering in WDM endpoint names such as "Analogue 3 + 4 (M-Audio AIR 192|14)" or "Line 5/6"
  function getHardwarePairBaseChannel(deviceLabel) {
    const clean = String(deviceLabel || '').replace(/^[^\w(]+/, '');
    const m = clean.match(/\b(?:in(?:put)?s?|line|analog(?:ue)?|mic|ch(?:annel)?s?)\s*(\d{1,2})\s*(?:\+|\/|-|&|and)\s*(\d{1,2})\b/i)
      || clean.match(/^(\d{1,2})\s*(?:\+|\/|-|&)\s*(\d{1,2})\b/);
    if (m) {
      const n1 = parseInt(m[1], 10);
      const n2 = parseInt(m[2], 10);
      if (n1 >= 1 && n1 <= 31 && n2 === n1 + 1) {
        return n1;
      }
    }
    return 1;
  }

  const CHANNEL_PREF_STORAGE_KEY = 'nanodaw_channel_sel_v1';
  const BUILTIN_MIC_ID_STORAGE_KEY = 'nanodaw_builtin_mic_id_v1';
  const deviceRawLabelById = new Map();
  let userManuallySelectedDeviceId = null;

  function loadCachedBuiltInMicId() {
    try {
      return localStorage.getItem(BUILTIN_MIC_ID_STORAGE_KEY) || '';
    } catch (_) {
      return '';
    }
  }

  function saveCachedBuiltInMicId(deviceId) {
    if (!deviceId) return;
    try {
      localStorage.setItem(BUILTIN_MIC_ID_STORAGE_KEY, String(deviceId));
    } catch (_) {}
  }

  function getSelectedDeviceRawLabel() {
    if (!recordDeviceSelect) return '';
    const id = recordDeviceSelect.value || '';
    if (deviceRawLabelById.has(id)) return deviceRawLabelById.get(id) || '';
    const opt = recordDeviceSelect.selectedOptions && recordDeviceSelect.selectedOptions[0];
    return opt ? opt.textContent : '';
  }

  function normalizeDevicePrefKey(deviceLabel) {
    const clean = String(deviceLabel || 'default').toLowerCase().replace(/\s+/g, ' ').trim();
    return clean.slice(0, 80) || 'default';
  }

  function saveChannelSelectionPref(deviceLabel, selValue) {
    try {
      const raw = localStorage.getItem(CHANNEL_PREF_STORAGE_KEY);
      const map = raw ? JSON.parse(raw) : {};
      map[normalizeDevicePrefKey(deviceLabel)] = String(selValue);
      localStorage.setItem(CHANNEL_PREF_STORAGE_KEY, JSON.stringify(map));
    } catch (_) {}
  }

  function loadChannelSelectionPref(deviceLabel) {
    try {
      const raw = localStorage.getItem(CHANNEL_PREF_STORAGE_KEY);
      if (!raw) return null;
      const map = JSON.parse(raw);
      return map[normalizeDevicePrefKey(deviceLabel)] || null;
    } catch (_) {
      return null;
    }
  }

  function parseChannelSelection(val) {
    const s = String(val || 'mono:0').trim();
    if (s === 'auto') {
      return { raw: 'auto', mode: 'auto', ch: 0, left: 0, right: 1, neededChannels: 2 };
    }
    if (s.startsWith('stereo:')) {
      const parts = s.split(':');
      const left = Math.max(0, parseInt(parts[1], 10) || 0);
      const right = Math.max(0, parseInt(parts[2], 10) || (left + 1));
      return {
        raw: `stereo:${left}:${right}`,
        mode: 'stereo',
        ch: left,
        left,
        right,
        neededChannels: Math.max(left, right) + 1
      };
    }
    if (s.startsWith('mono:')) {
      const ch = Math.max(0, parseInt(s.split(':')[1], 10) || 0);
      return { raw: `mono:${ch}`, mode: 'mono', ch, left: ch, right: ch, neededChannels: ch + 1 };
    }
    return { raw: 'mono:0', mode: 'mono', ch: 0, left: 0, right: 0, neededChannels: 1 };
  }

  let vuStreamTotalCh = 1;
  let vuStreamMaxCapCh = 1;

  function updateChannelStatusBadge(hintText = null) {
    if (!recordChannelStatusBadge) return;
    if (hintText) {
      recordChannelStatusBadge.textContent = hintText;
      recordChannelStatusBadge.classList.add('signal-hint');
      return;
    }
    recordChannelStatusBadge.classList.remove('signal-hint');
    const sel = parseChannelSelection(recordChannelSelect ? recordChannelSelect.value : 'mono:0');
    const modeTag = sel.mode === 'stereo' ? 'Stereo L/R' : (sel.mode === 'auto' ? 'Auto Mono' : 'Mono');
    if (vuStreamMaxCapCh > vuStreamTotalCh) {
      recordChannelStatusBadge.textContent = `${vuStreamTotalCh}/${vuStreamMaxCapCh} ch · ${modeTag}`;
    } else {
      recordChannelStatusBadge.textContent = `${vuStreamTotalCh} ch active · ${modeTag}`;
    }
  }

  function populateChannelSelectOptions({ streamChannels = 1, maxCapChannels = 1, deviceLabel = '', preserveValue = true } = {}) {
    if (!recordChannelSelect) return;
    const prevValue = preserveValue ? recordChannelSelect.value : null;
    const savedPref = loadChannelSelectionPref(deviceLabel);
    const totalCh = Math.min(16, Math.max(1, streamChannels | 0, maxCapChannels | 0));
    const baseNum = getHardwarePairBaseChannel(deviceLabel);

    vuStreamTotalCh = Math.max(1, streamChannels | 0);
    vuStreamMaxCapCh = totalCh;

    recordChannelSelect.innerHTML = '';

    // 1. Individual discrete mono streams: Input 1 (Mono), Input 2 (Mono), ..., Input N (Mono)
    for (let c = 0; c < totalCh; c++) {
      const opt = document.createElement('option');
      opt.value = `mono:${c}`;
      const hwNum = baseNum + c;
      opt.textContent = `Input ${hwNum} (Mono)`;
      recordChannelSelect.appendChild(opt);
    }

    // 2. Paired stereo streams: Stereo 1/2 (1 = L, 2 = R), Stereo 3/4 (3 = L, 4 = R), ...
    if (totalCh >= 2) {
      for (let c = 0; c + 1 < totalCh; c += 2) {
        const opt = document.createElement('option');
        opt.value = `stereo:${c}:${c + 1}`;
        const hwL = baseNum + c;
        const hwR = baseNum + c + 1;
        opt.textContent = `Stereo ${hwL}/${hwR} (${hwL} = L, ${hwR} = R)`;
        recordChannelSelect.appendChild(opt);
      }

      // 3. Smart auto-detect option for quick plug-and-play mono capture
      const autoOpt = document.createElement('option');
      autoOpt.value = 'auto';
      autoOpt.textContent = 'Auto-Detect Active Input (Mono)';
      recordChannelSelect.appendChild(autoOpt);
    }

    const validValues = new Set(Array.from(recordChannelSelect.options).map(o => o.value));
    if (prevValue && validValues.has(prevValue)) {
      recordChannelSelect.value = prevValue;
    } else if (savedPref && validValues.has(savedPref)) {
      recordChannelSelect.value = savedPref;
    } else {
      recordChannelSelect.value = 'mono:0';
    }

    updateChannelStatusBadge();
  }

  let autoGainUserOverridden = false;
  function initAutoGainDefault() {
    if (!recordAutoGain) return;
    if (!autoGainUserOverridden) {
      const devInfo = classifyInputDeviceLabel(getSelectedDeviceRawLabel());
      // Keep OS Auto Gain OFF by default on ALL platforms (including iPad/iOS, Android, and USB interfaces)
      // so WebKit uses raw RemoteIO instead of VoiceProcessingIO (AUVoiceIO), which otherwise ducks playback volume!
      recordAutoGain.checked = false;
      if (recordAutoGainBadge) {
        recordAutoGainBadge.textContent = devInfo.isUsb ? 'AUTO (USB OFF)' : 'AUTO (OFF)';
      }
    }
  }

  if (recordAutoGain) {
    initAutoGainDefault();
    recordAutoGain.addEventListener('change', () => {
      autoGainUserOverridden = true;
      if (recordAutoGain.checked && recordChannelSelect) {
        const sel = parseChannelSelection(recordChannelSelect.value);
        if (sel.neededChannels > 1) {
          recordChannelSelect.value = 'mono:0';
          showToast('Auto Gain uses mono voice processing — switched input to Input 1 (Mono).', 'info', 3500);
        }
      }
      if (recordAutoGainBadge) {
        recordAutoGainBadge.textContent = recordAutoGain.checked ? 'MANUAL (ON)' : 'MANUAL (OFF)';
      }
      recDiag('REC_AUTOGAIN_TOGGLED', { autoGain: recordAutoGain.checked }, { forcePersist: true });
      if (activeRecordModalTab === 'record') {
        startVUMonitor(true);
      }
    });
  }

  const recordInternalGain = document.getElementById('recordInternalGain');
  const recordInternalGainBadge = document.getElementById('recordInternalGainBadge');

  if (recordInternalGain) {
    // ALWAYS off by default
    recordInternalGain.checked = false;
    recordInternalGain.addEventListener('change', () => {
      if (recordInternalGainBadge) {
        if (recordInternalGain.checked) {
          recordInternalGainBadge.textContent = 'ON';
          recordInternalGainBadge.style.background = 'rgba(6, 182, 212, 0.2)';
          recordInternalGainBadge.style.color = 'var(--accent-cyan)';
          recordInternalGainBadge.style.borderColor = 'rgba(6, 182, 212, 0.4)';
        } else {
          recordInternalGainBadge.textContent = 'OFF';
          recordInternalGainBadge.style.background = 'rgba(255, 255, 255, 0.08)';
          recordInternalGainBadge.style.color = 'var(--text-secondary)';
          recordInternalGainBadge.style.borderColor = 'var(--border-color)';
        }
      }
    });
  }

  let activeRecordModalTab = 'record'; // 'record' or 'metronome'
  let activeSyncSession = null;

  const recordingHUD = document.getElementById('recordingHUD');
  const hudRecStatusText = document.getElementById('hudRecStatusText');
  const hudTimer = document.getElementById('hudTimer');
  const hudSyncTriangles = document.getElementById('hudSyncTriangles');
  const hudLiveAlert = document.getElementById('hudLiveAlert');
  const btnRecModalGetLog = document.getElementById('btnRecModalGetLog');
  const btnHudGetLog = document.getElementById('btnHudGetLog');

  if (btnRecModalGetLog) {
    btnRecModalGetLog.addEventListener('click', (e) => {
      e.stopPropagation();
      triggerProfileDownload('record_modal');
    });
  }
  if (btnHudGetLog) {
    const preDumpHudTelemetry = () => {
      if (isRecording && isRealtimeTracingEnabled() && recWorkletNode && recWorkletNode.port) {
        try {
          recWorkletNode.port.postMessage({ type: 'ping_diag' });
          recWorkletNode.port.postMessage({ type: 'dump_stream_telemetry' });
        } catch (_) {}
      }
    };
    btnHudGetLog.addEventListener('pointerdown', preDumpHudTelemetry, { passive: true });
    btnHudGetLog.addEventListener('touchstart', preDumpHudTelemetry, { passive: true });
    btnHudGetLog.addEventListener('click', (e) => {
      e.stopPropagation();
      triggerProfileDownload('recording_hud');
    });
  }

  if (window.zoomProfiler && typeof window.zoomProfiler.setStreamActiveChecker === 'function') {
    window.zoomProfiler.setStreamActiveChecker(() => Boolean(isRecording || audio.isPlaying));
  }

  let pass2ClickEvents = [];
  let hudTimerIntervalId = null;
  let takeStartTime = 0;
  let recordedTakesCount = 0;
  let detectedIntervalSec = 0;
  let totalPass2Samples = 0;
  let pass2StreamStartTime = null;
  let pass2DownbeatScheduledTime = null;
  let recordingStartPlayhead = 0;

  // --- Recording Stream & Pipeline Realtime Diagnostics ---
  let recDiagCleanupTrackListeners = null;
  let recDiagWatchdogId = null;
  let recLastChunkPerfMs = 0;
  let recChunksReceivedTotal = 0;
  let recFirstChunkLogged = false;
  let recPipelineAttachPerfMs = 0;
  let lastWorkletDiagReport = null;

  function recDiag(stage, detail = {}, options = {}) {
    if (window.zoomProfiler && typeof window.zoomProfiler.logDiag === 'function') {
      window.zoomProfiler.logDiag(stage, detail, options);
    }
  }

  function inspectAudioCtx(ctx) {
    if (!ctx) return { exists: false };
    return {
      exists: true,
      state: ctx.state,
      sampleRate: ctx.sampleRate,
      currentTime: Number((ctx.currentTime || 0).toFixed(4)),
      baseLatency: typeof ctx.baseLatency === 'number' ? Number(ctx.baseLatency.toFixed(5)) : null,
      outputLatency: typeof ctx.outputLatency === 'number' ? Number(ctx.outputLatency.toFixed(5)) : null,
      destChannelCount: ctx.destination ? ctx.destination.channelCount : null,
      destMaxChannelCount: ctx.destination ? ctx.destination.maxChannelCount : null,
      destChannelCountMode: ctx.destination ? ctx.destination.channelCountMode : null,
      audioSessionType: (typeof navigator !== 'undefined' && navigator.audioSession) ? (navigator.audioSession.type || 'unset') : 'unsupported'
    };
  }

  function inspectMediaStream(stream) {
    if (!stream) return { exists: false };
    const tracks = stream.getAudioTracks ? stream.getAudioTracks() : [];
    return {
      exists: true,
      id: stream.id ? String(stream.id).slice(0, 16) : null,
      active: Boolean(stream.active),
      trackCount: tracks.length,
      tracks: tracks.map((t, idx) => {
        let settings = null;
        let capabilities = null;
        let constraints = null;
        try { if (typeof t.getSettings === 'function') settings = t.getSettings(); } catch (_) {}
        try { if (typeof t.getCapabilities === 'function') capabilities = t.getCapabilities(); } catch (_) {}
        try { if (typeof t.getConstraints === 'function') constraints = t.getConstraints(); } catch (_) {}
        return {
          idx,
          label: t.label || '',
          readyState: t.readyState,
          enabled: t.enabled,
          muted: t.muted,
          settings: settings ? {
            sampleRate: settings.sampleRate,
            sampleSize: settings.sampleSize,
            channelCount: settings.channelCount,
            latency: settings.latency,
            echoCancellation: settings.echoCancellation,
            autoGainControl: settings.autoGainControl,
            noiseSuppression: settings.noiseSuppression,
            deviceIdPrefix: settings.deviceId ? String(settings.deviceId).slice(0, 12) : undefined
          } : null,
          capabilities: capabilities ? {
            sampleRate: capabilities.sampleRate,
            sampleSize: capabilities.sampleSize,
            channelCount: capabilities.channelCount,
            latency: capabilities.latency,
            echoCancellation: capabilities.echoCancellation,
            autoGainControl: capabilities.autoGainControl,
            noiseSuppression: capabilities.noiseSuppression
          } : null,
          constraints
        };
      })
    };
  }

  function attachStreamTrackListeners(stream, role = 'recording') {
    if (!stream || !stream.getAudioTracks) return () => {};
    const cleanups = [];
    stream.getAudioTracks().forEach((track, idx) => {
      let sustainedMuteTimerId = null;
      const clearSustainedMuteTimer = () => {
        if (sustainedMuteTimerId !== null) {
          clearTimeout(sustainedMuteTimerId);
          sustainedMuteTimerId = null;
        }
      };
      const onMute = () => {
        recDiag('REC_MIC_TRACK_MUTED', {
          role,
          idx,
          label: track.label,
          readyState: track.readyState,
          muted: track.muted,
          recordingState,
          ctx: inspectAudioCtx(recAudioCtx || audio.audioCtx)
        }, {
          level: 'warn',
          stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_TRACK_EVENT : undefined,
          extraData: 1,
          forcePersist: true
        });
        if (role === 'recording' && isRecording && recStream === stream) {
          clearSustainedMuteTimer();
          sustainedMuteTimerId = setTimeout(() => {
            sustainedMuteTimerId = null;
            if (isRecording && recStream === stream && track.muted && track.readyState === 'live') {
              setHudSyncWarning('Microphone input is muted by OS/hardware.', true);
              showToast('⚠️ Microphone input muted by system or hardware — recording may contain silence.', 'warning', 5500);
            }
          }, 1200);
        }
      };
      const onUnmute = () => {
        clearSustainedMuteTimer();
        recDiag('REC_MIC_TRACK_UNMUTED', {
          role,
          idx,
          label: track.label,
          readyState: track.readyState,
          muted: track.muted,
          recordingState
        }, {
          stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_TRACK_EVENT : undefined,
          extraData: 2,
          forcePersist: true
        });
        if (role === 'recording' && isRecording && recStream === stream) {
          if (!activeSyncSession || !activeSyncSession.warnedMissedBeat) {
            clearHudSyncFeedback();
            if (hudRecStatusText && recordingState === 'recording_take') {
              hudRecStatusText.textContent = 'REC';
            }
          }
        }
      };
      const onEnded = () => {
        clearSustainedMuteTimer();
        recDiag('REC_MIC_TRACK_ENDED', {
          role,
          idx,
          label: track.label,
          readyState: track.readyState,
          muted: track.muted,
          recordingState,
          ctx: inspectAudioCtx(recAudioCtx || audio.audioCtx)
        }, {
          level: 'error',
          stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_TRACK_EVENT : undefined,
          extraData: 3,
          forcePersist: true
        });
        if (role === 'recording' && isRecording && recStream === stream) {
          setHudSyncWarning('Microphone disconnected — saving take.', true);
          showToast('⚠️ Microphone disconnected during recording — stopping and saving take.', 'warning', 6000);
          stopRecording();
        } else if (role === 'vu' && isRecordSetupModalOpen() && vuStream === stream && !isRecording && !isRecordingStarting) {
          startVUMonitor(true);
        }
      };
      track.addEventListener('mute', onMute);
      track.addEventListener('unmute', onUnmute);
      track.addEventListener('ended', onEnded);
      cleanups.push(() => {
        clearSustainedMuteTimer();
        track.removeEventListener('mute', onMute);
        track.removeEventListener('unmute', onUnmute);
        track.removeEventListener('ended', onEnded);
      });
    });
    return () => cleanups.forEach(fn => { try { fn(); } catch (_) {} });
  }

  audio.on('engine_reset', () => {
    workletInitPromise = null;
    workletInitCtx = null;
    workletSettledCtx = null;
    clearPendingWorkletFlushes('engine_reset');
    invalidateDialogEngineReady();
    if (!isRecording && !isRecordingStarting && !isProcessingTake) {
      stopVUMonitor(false);
      if (isRecordSetupModalOpen()) {
        syncRecordDialogSilencePlayback();
        if (activeRecordModalTab === 'record' && micPermissionState !== 'denied') {
          startVUMonitor(true);
        }
      }
    }
  });

  audio.on('audio_context_statechange', ({ state: ctxState }) => {
    if (!isRecording) return;
    if (ctxState === 'interrupted' || ctxState === 'suspended') {
      setHudSyncWarning(`Audio interrupted (${ctxState}) — resuming...`, true);
      showToast('⚠️ Audio interrupted by system — attempting automatic resume...', 'warning', 5000);
      if (recAudioCtx && (typeof document === 'undefined' || document.visibilityState === 'visible')) {
        recAudioCtx.resume().catch(() => {});
      }
    } else if (ctxState === 'running') {
      if (!activeSyncSession || !activeSyncSession.warnedMissedBeat) {
        clearHudSyncFeedback();
        if (hudRecStatusText && recordingState === 'recording_take') {
          hudRecStatusText.textContent = 'REC';
        }
      }
    }
  });

  function stopRecordingWatchdog() {
    if (recDiagWatchdogId) {
      clearInterval(recDiagWatchdogId);
      recDiagWatchdogId = null;
    }
    if (recStreamHealthTimerId) {
      clearInterval(recStreamHealthTimerId);
      recStreamHealthTimerId = null;
    }
  }

  function startRecordingWatchdog() {
    stopRecordingWatchdog();
    let lastCtxTime = recAudioCtx ? recAudioCtx.currentTime : 0;
    let lastChunks = recChunksReceivedTotal;
    let tickIndex = 0;
    let consecutiveChunkStalls = 0;
    let warnedChunkStall = false;

    // Sample WebAudio output cushion & clock continuity at ~16Hz only when Realtime Audio tracing is enabled
    if (isRealtimeTracingEnabled()) {
      recStreamHealthTimerId = setInterval(() => {
        if (!isRecording || !isRealtimeTracingEnabled()) return;
        if (!audio.isPlaying && typeof audio.sampleStreamHealthTick === 'function') {
          audio.sampleStreamHealthTick(0);
        }
      }, 62);
    }

    recDiagWatchdogId = setInterval(() => {
      if (!isRecording) {
        stopRecordingWatchdog();
        return;
      }
      tickIndex++;
      const realtimeActive = isRealtimeTracingEnabled();
      if (realtimeActive && recWorkletNode && recWorkletNode.port) {
        try { recWorkletNode.port.postMessage({ type: 'ping_diag' }); } catch (_) {}
      }

      const curCtxTime = recAudioCtx ? recAudioCtx.currentTime : 0;
      const ctxDelta = Number((curCtxTime - lastCtxTime).toFixed(4));
      const chunksDelta = recChunksReceivedTotal - lastChunks;
      lastCtxTime = curCtxTime;
      lastChunks = recChunksReceivedTotal;

      const isClockStalled = (recAudioCtx && recAudioCtx.state === 'running' && ctxDelta < 0.02);
      const isChunkStalled = (tickIndex >= 2 && chunksDelta === 0 && (recordingState === 'sync_preroll' || recordingState === 'pass2_prelude' || recordingState === 'recording_take'));
      if (chunksDelta > 0) {
        consecutiveChunkStalls = 0;
      } else if (isChunkStalled) {
        consecutiveChunkStalls++;
        if (consecutiveChunkStalls >= 3 && !warnedChunkStall && isRecording) {
          warnedChunkStall = true;
          setHudSyncWarning('No audio arriving from microphone — check input.', true);
          showToast('⚠️ No audio arriving from microphone — check your input device or cable.', 'warning', 6000);
          if (recAudioCtx && (recAudioCtx.state === 'suspended' || recAudioCtx.state === 'interrupted')) {
            recAudioCtx.resume().catch(() => {});
          }
        }
      }

      if (!isClockStalled && !isChunkStalled && !realtimeActive) {
        return;
      }

      const trk = (recStream && recStream.getAudioTracks && recStream.getAudioTracks()[0]) || null;
      const snapshot = {
        tick: tickIndex,
        recordingState,
        ctxState: recAudioCtx ? recAudioCtx.state : 'none',
        ctxTime: Number(curCtxTime.toFixed(4)),
        ctxDeltaSec: ctxDelta,
        chunksDelta,
        chunksTotal: recChunksReceivedTotal,
        capturedSamples: totalPass2Samples,
        streamActive: recStream ? Boolean(recStream.active) : false,
        trackReadyState: trk ? trk.readyState : 'none',
        trackMuted: trk ? trk.muted : null,
        isPlaying: Boolean(audio.isPlaying),
        playhead: Number((audio.playheadPosition || 0).toFixed(3)),
        worklet: lastWorkletDiagReport
      };

      if (isClockStalled || isChunkStalled) {
        recDiag('REC_STREAM_STALL_DETECTED', {
          ...snapshot,
          isClockStalled,
          isChunkStalled
        }, {
          level: 'warn',
          stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_STREAM_STALL : undefined,
          extraData: isClockStalled ? 1 : 2,
          forcePersist: true
        });
      } else {
        recDiag('REC_HEARTBEAT', snapshot, {
          stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_WORKLET_HEARTBEAT : undefined,
          extraData: chunksDelta
        });
      }
    }, 1000);
  }

  let vuStartEpoch = 0;
  let pendingVuRestartRequest = null;
  let lastKnownAudioInputSignature = null;
  let activeEnumeratePromise = null;

  function buildAudioInputSignature(devices) {
    if (!Array.isArray(devices)) return '';
    return devices
      .filter(d => d.kind === 'audioinput')
      .map(d => `${d.deviceId || ''}:${(d.label || '').trim()}`)
      .sort()
      .join('|');
  }

  if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
    navigator.mediaDevices.addEventListener('devicechange', async () => {
      // Capture in-flight probe/VU flags BEFORE awaiting enumerateDevices()!
      // On first-ever iOS Safari getUserMedia(), WebKit unlocks device labels ("" -> "iPhone Microphone")
      // and fires a synthetic 'devicechange' while activeEnumeratePromise / vuIsStarting is in progress.
      const enumWasInFlight = Boolean(activeEnumeratePromise);
      const vuWasStarting = Boolean(vuIsStarting || vuPermRetryInFlight);

      let devs = [];
      let summary = [];
      try {
        devs = await navigator.mediaDevices.enumerateDevices();
        summary = devs
          .filter(d => d.kind === 'audioinput' || d.kind === 'audiooutput')
          .map(d => ({ kind: d.kind, label: d.label || '(unlabeled)', idPrefix: d.deviceId ? d.deviceId.slice(0, 10) : '' }));
      } catch (_) {}

      const newInputSig = buildAudioInputSignature(devs);
      const inputsChanged = (lastKnownAudioInputSignature === null) || (newInputSig !== lastKnownAudioInputSignature);
      const vuLive = Boolean(vuStream && vuStream.active && vuStream.getAudioTracks && vuStream.getAudioTracks().length > 0 && vuStream.getAudioTracks()[0].readyState === 'live');
      const modalOpen = Boolean(!isRecording && !isRecordingStarting && recordSetupModal && !recordSetupModal.classList.contains('hidden') && recordSetupModal.style.display !== 'none');

      // iOS/iPadOS Safari fires a synthetic 'devicechange' on first-time permission/label unlock and ~50–450ms
      // after every getUserMedia() route switch. Never let a synthetic devicechange race an active enumeration
      // or tear down an in-flight startVUMonitor()!
      let ignoredReason = null;
      if (modalOpen) {
        if (enumWasInFlight || activeEnumeratePromise) {
          ignoredReason = 'self_enumerate_probe_in_progress';
        } else if (vuWasStarting || vuIsStarting || vuPermRetryInFlight) {
          if (!inputsChanged) {
            ignoredReason = 'self_gum_in_progress';
          }
        } else if (!inputsChanged && vuLive) {
          ignoredReason = 'inputs_unchanged_stream_live';
        }
      }

      recDiag('MEDIA_DEVICES_CHANGED', {
        isRecording,
        recordingState,
        inputsChanged,
        vuLive,
        vuIsStarting,
        enumWasInFlight,
        ignoredReason,
        devices: summary,
        ctx: inspectAudioCtx(recAudioCtx || audio.audioCtx)
      }, {
        level: isRecording ? 'warn' : 'info',
        stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_TRACK_EVENT : undefined,
        extraData: 9,
        forcePersist: true
      });

      if (!modalOpen) {
        if (inputsChanged) {
          devicesDirtySinceLastEnumerate = true;
          if (isRecording && recStream) {
            const recTrack = recStream.getAudioTracks ? recStream.getAudioTracks()[0] : null;
            const recDevId = recTrack && typeof recTrack.getSettings === 'function' ? (recTrack.getSettings().deviceId || '') : '';
            const activeInputs = devs.filter(d => d.kind === 'audioinput');
            const devRemoved = Boolean(
              !recTrack ||
              recTrack.readyState === 'ended' ||
              (recDevId && recDevId !== 'default' && activeInputs.length > 0 && !activeInputs.some(d => d.deviceId === recDevId))
            );
            if (devRemoved) {
              setHudSyncWarning('Recording input disconnected — saving take.', true);
              showToast('⚠️ Recording input device disconnected — stopping and saving take.', 'warning', 6000);
              stopRecording();
            } else {
              showToast('⚠️ Audio devices changed during recording — verify headphone/mic routing.', 'warning', 4500);
            }
          }
        }
        return;
      }
      if (ignoredReason) {
        return;
      }

      // Real hot-plug support (e.g. USB-C audio interface plugged in or unplugged while Record Setup modal is open)
      const enumRes = await refreshAudioInputDevices();
      if (
        isRecordSetupModalOpen() &&
        !isRecording &&
        !isRecordingStarting &&
        activeRecordModalTab === 'record' &&
        (!enumRes || !enumRes.permissionDenied) &&
        micPermissionState !== 'denied'
      ) {
        const vuLiveNow = Boolean(vuStream && vuStream.active && vuStream.getAudioTracks && vuStream.getAudioTracks().length > 0 && vuStream.getAudioTracks()[0].readyState === 'live');
        const activeTrackDevIdNow = vuLiveNow ? (vuStream.getAudioTracks()[0].getSettings?.()?.deviceId || '') : '';
        const nextSelectedDevId = recordDeviceSelect ? recordDeviceSelect.value : '';
        const deviceSwitched = Boolean(nextSelectedDevId && activeTrackDevIdNow && nextSelectedDevId !== activeTrackDevIdNow);
        if (vuIsStarting) {
          if (deviceSwitched) {
            pendingVuRestartRequest = { forceRestart: true };
          }
          return;
        }
        const shouldForceRestart = !vuLiveNow || deviceSwitched;
        startVUMonitor(shouldForceRestart);
      }
    });
  }

  // --- High-Performance Batched Zero-Allocation Recording Store ---
  class BatchedAudioStore {
    constructor(segmentSize = 524288, initialSegments = 4) {
      this.segmentSize = segmentSize; // ~11.88 sec per segment at 44.1kHz (2 MB)
      this.activeSegments = [];
      this.standbySegments = [];
      this.totalSamples = 0;
      this.currentSegWriteIndex = 0;
      this.baseSampleOffset = 0;

      for (let i = 0; i < initialSegments; i++) {
        this.standbySegments.push(new Float32Array(this.segmentSize));
      }
    }

    prepareAheadOfTime(minStandby = 4) {
      while (this.standbySegments.length < minStandby) {
        this.standbySegments.push(new Float32Array(this.segmentSize));
      }
    }

    ensureStandbyCapacity() {
      // Proactively ensure at least 2 standby segments (~24s headroom) are ready in advance
      while (this.standbySegments.length < 2) {
        this.standbySegments.push(new Float32Array(this.segmentSize));
      }
    }

    reset(maxRetainedStandby = 4) {
      const cap = Math.max(0, maxRetainedStandby | 0);
      while (this.activeSegments.length > 0) {
        const seg = this.activeSegments.pop();
        if (this.standbySegments.length < cap) {
          this.standbySegments.push(seg);
        }
      }
      if (this.standbySegments.length > cap) {
        this.standbySegments.length = cap;
      }
      this.totalSamples = 0;
      this.currentSegWriteIndex = 0;
      this.baseSampleOffset = 0;
      if (cap > 0) {
        this.prepareAheadOfTime(Math.min(4, cap));
      }
    }

    append(chunk, validLength) {
      const len = validLength !== undefined ? validLength : chunk.length;
      let srcOffset = 0;

      while (srcOffset < len) {
        if (this.activeSegments.length === 0 || this.currentSegWriteIndex >= this.segmentSize) {
          if (this.standbySegments.length === 0) {
            this.standbySegments.push(new Float32Array(this.segmentSize));
          }
          const nextSeg = this.standbySegments.shift();
          this.activeSegments.push(nextSeg);
          this.currentSegWriteIndex = 0;
          this.ensureStandbyCapacity();
        }

        const currentSeg = this.activeSegments[this.activeSegments.length - 1];
        const spaceLeft = this.segmentSize - this.currentSegWriteIndex;
        const copyLen = Math.min(len - srcOffset, spaceLeft);

        currentSeg.set(chunk.subarray(srcOffset, srcOffset + copyLen), this.currentSegWriteIndex);
        this.currentSegWriteIndex += copyLen;
        srcOffset += copyLen;
        this.totalSamples += copyLen;

        // Proactively allocate next buffer early when passing half segment
        if (this.currentSegWriteIndex > this.segmentSize / 2) {
          this.ensureStandbyCapacity();
        }
      }
    }

    copyRangeTo(dst, startSample = 0, count = null) {
      if (!dst || dst.length === 0) return 0;
      const maxCount = count !== null ? Math.max(0, count | 0) : dst.length;
      const start = Math.max(this.baseSampleOffset, startSample | 0);
      const end = Math.min(this.totalSamples, start + Math.min(dst.length, maxCount));
      if (end <= start) return 0;

      let dstOffset = 0;
      let segStartGlobal = this.baseSampleOffset;

      for (let s = 0; s < this.activeSegments.length; s++) {
        const seg = this.activeSegments[s];
        const segLen = (s === this.activeSegments.length - 1) ? this.currentSegWriteIndex : this.segmentSize;
        const segEndGlobal = segStartGlobal + segLen;

        if (segEndGlobal > start && segStartGlobal < end) {
          const segLocalStart = Math.max(0, start - segStartGlobal);
          const segLocalEnd = Math.min(segLen, end - segStartGlobal);
          const copyCount = segLocalEnd - segLocalStart;
          dst.set(seg.subarray(segLocalStart, segLocalEnd), dstOffset);
          dstOffset += copyCount;
        }
        segStartGlobal = segEndGlobal;
        if (segStartGlobal >= end) break;
      }
      return dstOffset;
    }

    consumePrefixUpTo(consumedGlobalSample, maxRetainedStandby = 4) {
      const target = Math.max(0, consumedGlobalSample | 0);
      while (
        this.activeSegments.length > 1 &&
        (this.baseSampleOffset + this.segmentSize) <= target
      ) {
        const oldSeg = this.activeSegments.shift();
        this.baseSampleOffset += this.segmentSize;
        if (this.standbySegments.length < maxRetainedStandby) {
          this.standbySegments.push(oldSeg);
        }
      }
    }

    toFlatArray(startSample = 0, endSample = null) {
      const end = (endSample !== null && endSample <= this.totalSamples) ? endSample : this.totalSamples;
      const start = Math.max(this.baseSampleOffset, startSample);
      const count = Math.max(0, end - start);
      if (count === 0) return new Float32Array(0);

      const out = new Float32Array(count);
      this.copyRangeTo(out, start, count);
      return out;
    }
  }

  const pass2AudioStore = new BatchedAudioStore();
  const pass2AudioStoreR = new BatchedAudioStore();
  let activeRecordingChannelConfig = { raw: 'mono:0', mode: 'mono', ch: 0, left: 0, right: 0, neededChannels: 1 };

  // Combine Left & Right PCM using max-signed-amplitude for sync tap detection (zero -6 dB loss, zero phase cancellation)
  function combineStereoForPeakDetection(pcmL, pcmR) {
    if (!pcmR || pcmR.length === 0) return pcmL;
    const len = Math.min(pcmL.length, pcmR.length);
    const out = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const a = pcmL[i];
      const b = pcmR[i];
      out[i] = Math.abs(a) >= Math.abs(b) ? a : b;
    }
    return out;
  }

  function hasRecordedStreamAnomalies(workletDiag = null) {
    const d = workletDiag || lastWorkletDiagReport;
    if (!d) return false;
    return Boolean(
      (d.boundaryJumpCount && d.boundaryJumpCount > 0) ||
      (d.zeroDropBlockCount && d.zeroDropBlockCount > 0) ||
      (d.quantumTimeGapCount && d.quantumTimeGapCount > 0) ||
      (d.poolMisses && d.poolMisses > 0)
    );
  }

  // NANOdaw Intelligent Transient Pop & Glitch Suppressor (In-Place, zero heap copy)
  // Gated so it only runs when Internal Gain / Noise Suppression is enabled OR when audio-thread stream telemetry reported discontinuities.
  function suppressAudioGlitchesInPlace(pcm, sampleRate = 44100) {
    if (!pcm || pcm.length < 64) return 0;
    const len = pcm.length;
    const winSize = Math.max(32, Math.round(sampleRate * 0.005));
    let i = 2;
    let repaired = 0;

    while (i < len - 32) {
      const d = Math.abs(pcm[i] - pcm[i - 1]);
      if (d > 0.18) {
        const s0 = Math.max(0, i - winSize);
        const s1 = Math.max(1, i - 4);
        let sumSq = 0;
        let count = 0;
        for (let j = s0; j < s1; j++) {
          sumSq += pcm[j] * pcm[j];
          count++;
        }
        const localRms = count > 0 ? Math.sqrt(sumSq / count) : 0.05;

        if (d > Math.max(0.08, localRms * 3.8)) {
          const burstStart = i - 1;
          const maxBurstLen = Math.round(sampleRate * 0.0025);
          let burstEnd = Math.min(len - 1, burstStart + maxBurstLen);
          let calmCount = 0;

          for (let j = burstStart + 1; j < Math.min(len - 2, burstStart + maxBurstLen + 20); j++) {
            const dj = Math.abs(pcm[j] - pcm[j - 1]);
            if (dj < Math.max(0.06, localRms * 1.8)) {
              calmCount++;
              if (calmCount >= 5) {
                burstEnd = j - 4;
                break;
              }
            } else {
              calmCount = 0;
            }
          }

          const blen = burstEnd - burstStart;
          if (blen > 0) {
            const y0 = pcm[burstStart];
            const y1 = pcm[burstEnd];
            for (let k = 0; k < blen; k++) {
              const mu = k / blen;
              const w = 0.5 * (1 - Math.cos(Math.PI * mu));
              pcm[burstStart + k] = (1 - w) * y0 + w * y1;
            }
            repaired++;
            i = burstEnd + 10;
            continue;
          }
        }
      }
      i++;
    }

    if (repaired > 0) {
      console.log(`[NANOdaw Glitch Suppressor] Repaired ${repaired} stream discontinuity event(s).`);
    }
    return repaired;
  }

  // Stereo-linked In-Place Glitch Suppressor (repairs L & R jointly over identical sample spans to preserve stereo phase)
  function suppressStereoAudioGlitchesInPlace(pcmL, pcmR, sampleRate = 44100) {
    if (!pcmL || !pcmR || pcmL.length < 64 || pcmR.length < 64) return 0;
    const len = Math.min(pcmL.length, pcmR.length);
    const winSize = Math.max(32, Math.round(sampleRate * 0.005));
    let i = 2;
    let repaired = 0;

    while (i < len - 32) {
      const dL = Math.abs(pcmL[i] - pcmL[i - 1]);
      const dR = Math.abs(pcmR[i] - pcmR[i - 1]);
      const d = dL >= dR ? dL : dR;
      if (d > 0.18) {
        const s0 = Math.max(0, i - winSize);
        const s1 = Math.max(1, i - 4);
        let sumSq = 0;
        let count = 0;
        for (let j = s0; j < s1; j++) {
          const aL = Math.abs(pcmL[j]);
          const aR = Math.abs(pcmR[j]);
          const m = aL >= aR ? aL : aR;
          sumSq += m * m;
          count++;
        }
        const localRms = count > 0 ? Math.sqrt(sumSq / count) : 0.05;

        if (d > Math.max(0.08, localRms * 3.8)) {
          const burstStart = i - 1;
          const maxBurstLen = Math.round(sampleRate * 0.0025);
          let burstEnd = Math.min(len - 1, burstStart + maxBurstLen);
          let calmCount = 0;

          for (let j = burstStart + 1; j < Math.min(len - 2, burstStart + maxBurstLen + 20); j++) {
            const dj = Math.max(Math.abs(pcmL[j] - pcmL[j - 1]), Math.abs(pcmR[j] - pcmR[j - 1]));
            if (dj < Math.max(0.06, localRms * 1.8)) {
              calmCount++;
              if (calmCount >= 5) {
                burstEnd = j - 4;
                break;
              }
            } else {
              calmCount = 0;
            }
          }

          const blen = burstEnd - burstStart;
          if (blen > 0) {
            const y0L = pcmL[burstStart];
            const y1L = pcmL[burstEnd];
            const y0R = pcmR[burstStart];
            const y1R = pcmR[burstEnd];
            for (let k = 0; k < blen; k++) {
              const mu = k / blen;
              const w = 0.5 * (1 - Math.cos(Math.PI * mu));
              pcmL[burstStart + k] = (1 - w) * y0L + w * y1L;
              pcmR[burstStart + k] = (1 - w) * y0R + w * y1R;
            }
            repaired++;
            i = burstEnd + 10;
            continue;
          }
        }
      }
      i++;
    }
    return repaired;
  }

  function suppressAudioGlitches(pcm, sampleRate = 44100) {
    if (!pcm || pcm.length < 64) return pcm;
    const out = new Float32Array(pcm);
    suppressAudioGlitchesInPlace(out, sampleRate);
    return out;
  }

  function computeInternalGainBiquadCoeffs(sampleRate = 44100) {
    const f_hp = 80, q_hp = 0.7071;
    const w0_hp = 2 * Math.PI * f_hp / sampleRate;
    const cos_hp = Math.cos(w0_hp);
    const alpha_hp = Math.sin(w0_hp) / (2 * q_hp);
    const a0_hp = 1 + alpha_hp;

    const f_lp = 10500, q_lp = 0.7071;
    const w0_lp = 2 * Math.PI * f_lp / sampleRate;
    const cos_lp = Math.cos(w0_lp);
    const alpha_lp = Math.sin(w0_lp) / (2 * q_lp);
    const a0_lp = 1 + alpha_lp;

    return {
      b0_hp: ((1 + cos_hp) / 2) / a0_hp,
      b1_hp: (-(1 + cos_hp)) / a0_hp,
      b2_hp: ((1 + cos_hp) / 2) / a0_hp,
      a1_hp: (-2 * cos_hp) / a0_hp,
      a2_hp: (1 - alpha_hp) / a0_hp,
      b0_lp: ((1 - cos_lp) / 2) / a0_lp,
      b1_lp: (1 - cos_lp) / a0_lp,
      b2_lp: ((1 - cos_lp) / 2) / a0_lp,
      a1_lp: (-2 * cos_lp) / a0_lp,
      a2_lp: (1 - alpha_lp) / a0_lp
    };
  }

  function filterBiquadsInPlaceWithState(buf, coeffs, state) {
    const { b0_hp, b1_hp, b2_hp, a1_hp, a2_hp, b0_lp, b1_lp, b2_lp, a1_lp, a2_lp } = coeffs;
    let { x1_h, x2_h, y1_h, y2_h, x1_l, x2_l, y1_l, y2_l } = state;
    const len = buf.length;
    for (let i = 0; i < len; i++) {
      const s = buf[i];
      const hp = b0_hp * s + b1_hp * x1_h + b2_hp * x2_h - a1_hp * y1_h - a2_hp * y2_h;
      x2_h = x1_h; x1_h = s; y2_h = y1_h; y1_h = hp;
      const lp = b0_lp * hp + b1_lp * x1_l + b2_lp * x2_l - a1_lp * y1_l - a2_lp * y2_l;
      x2_l = x1_l; x1_l = hp; y2_l = y1_l; y2_l = lp;
      buf[i] = lp;
    }
    state.x1_h = x1_h; state.x2_h = x2_h; state.y1_h = y1_h; state.y2_h = y2_h;
    state.x1_l = x1_l; state.x2_l = x2_l; state.y1_l = y1_l; state.y2_l = y2_l;
  }

  function applyStartMicroFadeInPlace(bufL, bufR, sampleRate) {
    const rampSamples = Math.min(bufL.length, Math.round(sampleRate * 0.005));
    for (let i = 0; i < rampSamples; i++) {
      const g = 0.5 * (1 - Math.cos(Math.PI * (i / rampSamples)));
      bufL[i] *= g;
      if (bufR) bufR[i] *= g;
    }
  }

  /**
   * Stream-materialize 20-second AudioBuffer chunks directly from BatchedAudioStore segments,
   * releasing consumed segments progressively so peak stop-time memory stays ~1x instead of 5-7x.
   * Returns null (and resets stores to 4 standby segments) if the trimmed take is shorter than 0.1s.
   */
  function materializeRecordedTakeChunksFromStores({
    ctx,
    storeL = pass2AudioStore,
    storeR = pass2AudioStoreR,
    trimSamples = 0,
    isStereoTake = false,
    sampleRate = 48000,
    useInternalGain = false,
    streamAnomalies = false,
    targetPeak = 0.75
  }) {
    const startL = Math.max(0, trimSamples | 0);
    const availL = Math.max(0, storeL.totalSamples - startL);
    const hasStereo = Boolean(isStereoTake && storeR && storeR.totalSamples > startL);
    const availR = hasStereo ? Math.max(0, storeR.totalSamples - startL) : 0;
    const totalFrames = hasStereo ? Math.min(availL, availR) : availL;
    const minSamples = Math.round(sampleRate * 0.1);

    if (totalFrames < minSamples) {
      storeL.reset(4);
      if (storeR) storeR.reset(4);
      return null;
    }

    const CHUNK_DURATION = 20.0;
    const chunkMaxFrames = Math.max(1, Math.round(CHUNK_DURATION * sampleRate));
    const numChunks = Math.max(1, Math.ceil(totalFrames / chunkMaxFrames));
    const channels = hasStereo ? 2 : 1;
    const duration = totalFrames / sampleRate;
    const shouldSuppressGlitches = Boolean(useInternalGain || streamAnomalies);

    const coeffs = useInternalGain ? computeInternalGainBiquadCoeffs(sampleRate) : null;
    const bqStateL = { x1_h: 0, x2_h: 0, y1_h: 0, y2_h: 0, x1_l: 0, x2_l: 0, y1_l: 0, y2_l: 0 };
    const bqStateR = { x1_h: 0, x2_h: 0, y1_h: 0, y2_h: 0, x1_l: 0, x2_l: 0, y1_l: 0, y2_l: 0 };
    const attackCoeff = useInternalGain ? Math.exp(-1 / (0.002 * sampleRate)) : 0;
    const releaseCoeff = useInternalGain ? Math.exp(-1 / (0.080 * sampleRate)) : 0;
    let gateThreshold = 0.003;
    let currentGain = 1.0;
    let globalMaxAmp = 0;

    const chunks = [];

    for (let k = 0; k < numChunks; k++) {
      const relStart = k * chunkMaxFrames;
      const relEnd = Math.min(totalFrames, relStart + chunkMaxFrames);
      const chunkFrames = Math.max(1, relEnd - relStart);
      const chunkStartSec = relStart / sampleRate;
      const chunkDurSec = chunkFrames / sampleRate;

      const chunkBuf = (audio && typeof audio._allocateAudioBuffer === 'function')
        ? audio._allocateAudioBuffer(channels, chunkFrames, sampleRate)
        : ctx.createBuffer(channels, chunkFrames, sampleRate);

      const dstL = chunkBuf.getChannelData(0);
      storeL.copyRangeTo(dstL, startL + relStart, chunkFrames);
      storeL.consumePrefixUpTo(startL + relEnd, 4);

      let dstR = null;
      if (channels === 2) {
        dstR = chunkBuf.getChannelData(1);
        storeR.copyRangeTo(dstR, startL + relStart, chunkFrames);
        storeR.consumePrefixUpTo(startL + relEnd, 4);
      }

      if (shouldSuppressGlitches) {
        if (channels === 2 && dstR) {
          suppressStereoAudioGlitchesInPlace(dstL, dstR, sampleRate);
        } else {
          suppressAudioGlitchesInPlace(dstL, sampleRate);
        }
      }

      if (useInternalGain) {
        filterBiquadsInPlaceWithState(dstL, coeffs, bqStateL);
        if (dstR) {
          filterBiquadsInPlaceWithState(dstR, coeffs, bqStateR);
        }

        if (k === 0) {
          let sumSq = 0;
          const sampleLimit = Math.min(chunkFrames, sampleRate);
          for (let i = 0; i < sampleLimit; i++) {
            const m = dstR ? Math.max(Math.abs(dstL[i]), Math.abs(dstR[i])) : Math.abs(dstL[i]);
            sumSq += m * m;
          }
          const estRms = sampleLimit > 0 ? Math.sqrt(sumSq / sampleLimit) : 0;
          gateThreshold = Math.max(0.003, estRms * 1.4);
        }

        if (dstR) {
          for (let i = 0; i < chunkFrames; i++) {
            const linkedAbs = Math.max(Math.abs(dstL[i]), Math.abs(dstR[i]));
            const tgt = linkedAbs > gateThreshold ? 1.0 : 0.20;
            currentGain = tgt > currentGain
              ? (attackCoeff * currentGain + (1 - attackCoeff) * tgt)
              : (releaseCoeff * currentGain + (1 - releaseCoeff) * tgt);
            dstL[i] *= currentGain;
            dstR[i] *= currentGain;
            const postMax = Math.max(Math.abs(dstL[i]), Math.abs(dstR[i]));
            if (postMax > globalMaxAmp) globalMaxAmp = postMax;
          }
        } else {
          for (let i = 0; i < chunkFrames; i++) {
            const absVal = Math.abs(dstL[i]);
            const tgt = absVal > gateThreshold ? 1.0 : 0.20;
            currentGain = tgt > currentGain
              ? (attackCoeff * currentGain + (1 - attackCoeff) * tgt)
              : (releaseCoeff * currentGain + (1 - releaseCoeff) * tgt);
            dstL[i] *= currentGain;
            const postAbs = Math.abs(dstL[i]);
            if (postAbs > globalMaxAmp) globalMaxAmp = postAbs;
          }
        }

        chunks.push({
          index: k,
          startTime: chunkStartSec,
          duration: chunkDurSec,
          status: 'decoded',
          buffer: chunkBuf,
          minPeaks: null,
          maxPeaks: null,
          totalPoints: 0
        });
      } else {
        if (k === 0) {
          applyStartMicroFadeInPlace(dstL, dstR, sampleRate);
        }
        const peaks = audio.computeBufferSlicePeaks(chunkBuf, 0, chunkFrames, chunkDurSec);
        chunks.push({
          index: k,
          startTime: chunkStartSec,
          duration: chunkDurSec,
          status: 'decoded',
          buffer: chunkBuf,
          minPeaks: peaks.minPeaks,
          maxPeaks: peaks.maxPeaks,
          totalPoints: peaks.totalPoints
        });
      }
    }

    // Release any remaining recording segments down to the 4-segment standby cap immediately!
    storeL.reset(4);
    if (storeR) storeR.reset(4);

    if (useInternalGain) {
      let normGain = 1.0;
      let clampAfterScale = false;
      if (globalMaxAmp >= 0.003 && globalMaxAmp < targetPeak) {
        normGain = Math.min(25.0, targetPeak / globalMaxAmp);
        clampAfterScale = true;
      } else if (globalMaxAmp > 0.98) {
        normGain = 0.95 / globalMaxAmp;
      }

      for (let k = 0; k < chunks.length; k++) {
        const c = chunks[k];
        const dstL = c.buffer.getChannelData(0);
        const dstR = c.buffer.numberOfChannels > 1 ? c.buffer.getChannelData(1) : null;
        const len = c.buffer.length;

        if (normGain !== 1.0) {
          if (clampAfterScale) {
            for (let i = 0; i < len; i++) {
              dstL[i] = Math.max(-1.0, Math.min(1.0, dstL[i] * normGain));
              if (dstR) dstR[i] = Math.max(-1.0, Math.min(1.0, dstR[i] * normGain));
            }
          } else {
            for (let i = 0; i < len; i++) {
              dstL[i] *= normGain;
              if (dstR) dstR[i] *= normGain;
            }
          }
        }

        if (k === 0) {
          applyStartMicroFadeInPlace(dstL, dstR, sampleRate);
        }

        const peaks = audio.computeBufferSlicePeaks(c.buffer, 0, len, c.duration);
        c.minPeaks = peaks.minPeaks;
        c.maxPeaks = peaks.maxPeaks;
        c.totalPoints = peaks.totalPoints;
      }
    }

    return {
      chunks,
      duration,
      totalFrames,
      channels,
      sampleRate
    };
  }

  // Kept as lightweight in-place wrappers for compatibility; rejects <0.1s takes (returns null instead of 1s silent padding)
  function processInternalGainAndNoiseSuppression(pcm, sampleRate = 44100, targetPeak = 0.75) {
    if (!pcm || pcm.length === 0) return pcm;
    const out = new Float32Array(pcm);
    suppressAudioGlitchesInPlace(out, sampleRate);
    const coeffs = computeInternalGainBiquadCoeffs(sampleRate);
    const st = { x1_h: 0, x2_h: 0, y1_h: 0, y2_h: 0, x1_l: 0, x2_l: 0, y1_l: 0, y2_l: 0 };
    filterBiquadsInPlaceWithState(out, coeffs, st);
    const len = out.length;
    let sumSq = 0;
    const sampleLimit = Math.min(len, sampleRate);
    for (let i = 0; i < sampleLimit; i++) sumSq += out[i] * out[i];
    const gateThreshold = Math.max(0.003, Math.sqrt(sumSq / sampleLimit) * 1.4);
    let currentGain = 1.0;
    const attackCoeff = Math.exp(-1 / (0.002 * sampleRate));
    const releaseCoeff = Math.exp(-1 / (0.080 * sampleRate));
    let maxAmp = 0;
    for (let i = 0; i < len; i++) {
      const tgt = Math.abs(out[i]) > gateThreshold ? 1.0 : 0.20;
      currentGain = tgt > currentGain
        ? (attackCoeff * currentGain + (1 - attackCoeff) * tgt)
        : (releaseCoeff * currentGain + (1 - releaseCoeff) * tgt);
      out[i] *= currentGain;
      const a = Math.abs(out[i]);
      if (a > maxAmp) maxAmp = a;
    }
    if (maxAmp >= 0.003 && maxAmp < targetPeak) {
      const gain = Math.min(25.0, targetPeak / maxAmp);
      for (let i = 0; i < len; i++) out[i] = Math.max(-1.0, Math.min(1.0, out[i] * gain));
    } else if (maxAmp > 0.98) {
      const gain = 0.95 / maxAmp;
      for (let i = 0; i < len; i++) out[i] *= gain;
    }
    return out;
  }

  function buildRecordedTakeAudioBuffer(ctx, pcmL, pcmR, isStereoTake, sampleRate) {
    const minSamples = Math.round(sampleRate * 0.1);
    if (!pcmL || pcmL.length < minSamples) return null;
    let finalL = pcmL;
    let finalR = null;
    if (isStereoTake && pcmR && pcmR.length >= minSamples) {
      const commonLen = Math.min(finalL.length, pcmR.length);
      finalL = finalL.subarray(0, commonLen);
      finalR = pcmR.subarray(0, commonLen);
    }
    applyStartMicroFadeInPlace(finalL, finalR, sampleRate);
    const channels = (isStereoTake && finalR) ? 2 : 1;
    const buf = ctx.createBuffer(channels, finalL.length, sampleRate);
    buf.getChannelData(0).set(finalL);
    if (channels === 2 && finalR) {
      buf.getChannelData(1).set(finalR);
    }
    return buf;
  }

  const RECORDER_WORKLET_URL = 'js/recorder-worklet.js?v=a1';

  // Quietly pre-warm recorder-worklet.js into browser HTTP cache at idle (creates zero AudioContext!)
  // so first-open AudioWorklet.addModule() loads from cache (~15-25ms) instead of network (~386ms).
  if (typeof window !== 'undefined' && typeof window.fetch === 'function') {
    const prewarmWorkletScript = () => {
      try {
        const p = window.fetch(RECORDER_WORKLET_URL, { credentials: 'same-origin' });
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) {}
    };
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(prewarmWorkletScript, { timeout: 1500 });
    } else {
      setTimeout(prewarmWorkletScript, 600);
    }
  }

  async function ensureRecorderWorklet(ctx) {
    if (!ctx || !ctx.audioWorklet || typeof ctx.audioWorklet.addModule !== 'function') {
      workletSettledCtx = ctx || null;
      recDiag('REC_WORKLET_UNSUPPORTED', { ctx: inspectAudioCtx(ctx) }, {
        level: 'warn',
        stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_WORKLET_LOAD : undefined,
        extraData: 0
      });
      return false;
    }
    if (workletInitPromise && workletInitCtx === ctx) return await workletInitPromise;

    workletInitCtx = ctx;
    workletInitPromise = (async () => {
      const t0 = performance.now();
      recDiag('REC_WORKLET_ADDMODULE_START', { url: RECORDER_WORKLET_URL, ctx: inspectAudioCtx(ctx) }, {
        stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_WORKLET_LOAD : undefined,
        phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.START : 0,
        forcePersist: true
      });
      try {
        await ctx.audioWorklet.addModule(RECORDER_WORKLET_URL);
        const dur = Number((performance.now() - t0).toFixed(2));
        console.log(`[Recorder] AudioWorklet registered from ${RECORDER_WORKLET_URL}`);
        recDiag('REC_WORKLET_ADDMODULE_OK', { source: 'external_file', durationMs: dur, ctxState: ctx.state }, {
          stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_WORKLET_LOAD : undefined,
          phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.END : 1,
          duration: dur,
          extraData: 1
        });
        return true;
      } catch (err1) {
        console.warn('[Recorder] External worklet file load failed, attempting Blob URL:', err1);
        recDiag('REC_WORKLET_EXTERNAL_FAILED', {
          error: err1 && err1.message ? err1.message : String(err1)
        }, { level: 'warn', forcePersist: true });
        try {
          const inlineWorkletCode = `
            class NanodawRecorderProcessor extends AudioWorkletProcessor {
              constructor() {
                super();
                this.chunkSize = 4096;
                this.bufferPool = [];
                this.bufferPoolR = [];
                for (let i = 0; i < 24; i++) {
                  this.bufferPool.push(new Float32Array(this.chunkSize));
                  this.bufferPoolR.push(new Float32Array(this.chunkSize));
                }
                this.activeBuffer = this.bufferPool.pop();
                this.activeBufferR = this.bufferPoolR.pop();
                this.monoScratch = new Float32Array(512);
                this.writeIndex = 0;
                this.isRecording = true;
                this.terminated = false;
                this.totalSamplesProcessed = 0;
                this.channelMode = 'mono';
                this.selectedChannel = 0;
                this.stereoLeftChannel = 0;
                this.stereoRightChannel = 1;
                this.detectTransients = false;
                this.transientThreshold = 0.0631;
                this.onsetRatio = 1.65;
                this.lastTransientSample = -999999;
                this.ambientFloor = 0.003;
                this.maxTrackedChannels = 16;
                this.channelEnvs = new Float32Array(this.maxTrackedChannels);
                this.channelPeaks = new Float32Array(this.maxTrackedChannels);
                this.processCalls = 0;
                this.emptyInputCalls = 0;
                this.lastInputChannels = 0;
                this.chunksPosted = 0;
                this.poolMisses = 0;
                this.ch0Peak = 0;
                this.ch1Peak = 0;
                this.firstProcessReported = false;

                this.port.onmessage = (e) => {
                  const data = e.data;
                  if (!data) return;
                  if (data.type === 'recycle_buffer') {
                    if (data.buffer && data.buffer.byteLength === this.chunkSize * 4 && this.bufferPool.length < 32) {
                      this.bufferPool.push(new Float32Array(data.buffer));
                    }
                    if (data.bufferR && data.bufferR.byteLength === this.chunkSize * 4 && this.bufferPoolR.length < 32) {
                      this.bufferPoolR.push(new Float32Array(data.bufferR));
                    }
                  } else if (data.type === 'set_config') {
                    if (typeof data.channelMode === 'string' && (data.channelMode === 'mono' || data.channelMode === 'stereo' || data.channelMode === 'auto')) {
                      if (data.channelMode !== this.channelMode && this.writeIndex > 0) this.flushPartial();
                      this.channelMode = data.channelMode;
                    }
                    if (typeof data.selectedChannel === 'number' && data.selectedChannel >= 0) this.selectedChannel = data.selectedChannel | 0;
                    if (typeof data.stereoLeftChannel === 'number' && data.stereoLeftChannel >= 0) this.stereoLeftChannel = data.stereoLeftChannel | 0;
                    if (typeof data.stereoRightChannel === 'number' && data.stereoRightChannel >= 0) this.stereoRightChannel = data.stereoRightChannel | 0;
                    if (typeof data.detectTransients === 'boolean') this.detectTransients = data.detectTransients;
                    if (typeof data.transientThreshold === 'number' && data.transientThreshold > 0) this.transientThreshold = data.transientThreshold;
                    if (typeof data.onsetRatio === 'number' && data.onsetRatio > 1.0) this.onsetRatio = data.onsetRatio;
                    if (typeof data.isRecording === 'boolean') this.isRecording = data.isRecording;
                    if (typeof data.resetSampleCounter === 'boolean' && data.resetSampleCounter) {
                      this.totalSamplesProcessed = 0;
                      this.lastTransientSample = -999999;
                      this.ambientFloor = 0.003;
                      this.writeIndex = 0;
                      this.processCalls = 0;
                      this.emptyInputCalls = 0;
                      this.chunksPosted = 0;
                      this.poolMisses = 0;
                      this.ch0Peak = 0;
                      this.ch1Peak = 0;
                      this.channelEnvs.fill(0);
                      this.channelPeaks.fill(0);
                      this.firstProcessReported = false;
                    }
                  } else if (data.type === 'flush') {
                    this.flushPartial();
                    this.port.postMessage({
                      type: 'flush_ack',
                      flushId: data.flushId || 0,
                      totalSamplesProcessed: this.totalSamplesProcessed,
                      chunksPosted: this.chunksPosted
                    });
                  } else if (data.type === 'terminate') {
                    this.isRecording = false;
                    this.terminated = true;
                    this.writeIndex = 0;
                    this.activeBuffer = null;
                    this.activeBufferR = null;
                    this.bufferPool.length = 0;
                    this.bufferPoolR.length = 0;
                  } else if (data.type === 'ping_diag') {
                    const reportedCh = Math.min(this.maxTrackedChannels, Math.max(2, this.lastInputChannels));
                    const peaksSnap = [];
                    for (let c = 0; c < reportedCh; c++) peaksSnap.push(this.channelPeaks[c]);
                    this.port.postMessage({
                      type: 'worklet_diag',
                      processCalls: this.processCalls,
                      emptyInputCalls: this.emptyInputCalls,
                      inputChannels: this.lastInputChannels,
                      channelMode: this.channelMode,
                      selectedChannel: this.selectedChannel,
                      stereoPair: this.channelMode === 'stereo' ? [this.stereoLeftChannel, this.stereoRightChannel] : null,
                      chunksPosted: this.chunksPosted,
                      poolLen: this.bufferPool.length,
                      poolRLen: this.bufferPoolR.length,
                      poolMisses: this.poolMisses,
                      totalSamples: this.totalSamplesProcessed,
                      ch0Peak: this.ch0Peak,
                      ch1Peak: this.ch1Peak,
                      channelPeaks: peaksSnap,
                      transientThreshold: this.transientThreshold,
                      workletSampleRate: typeof sampleRate === 'number' ? sampleRate : 0,
                      workletCurrentTime: typeof currentTime === 'number' ? currentTime : 0
                    });
                    this.ch0Peak = 0;
                    this.ch1Peak = 0;
                    this.channelPeaks.fill(0);
                  }
                };
              }

              flushPartial() {
                if (this.writeIndex > 0 && this.activeBuffer) {
                  const validSamples = this.writeIndex;
                  const toSend = this.activeBuffer;
                  const nextBuf = this.bufferPool.pop();
                  if (!nextBuf) this.poolMisses++;
                  this.activeBuffer = nextBuf || new Float32Array(this.chunkSize);
                  if (this.channelMode === 'stereo') {
                    const toSendR = this.activeBufferR || new Float32Array(this.chunkSize);
                    const nextBufR = this.bufferPoolR.pop();
                    if (!nextBufR) this.poolMisses++;
                    this.activeBufferR = nextBufR || new Float32Array(this.chunkSize);
                    this.writeIndex = 0;
                    this.chunksPosted++;
                    this.port.postMessage({
                      type: 'audio_chunk',
                      buffer: toSend,
                      bufferR: toSendR,
                      channels: 2,
                      length: validSamples,
                      sampleOffset: this.totalSamplesProcessed - validSamples
                    }, [toSend.buffer, toSendR.buffer]);
                  } else {
                    this.writeIndex = 0;
                    this.chunksPosted++;
                    this.port.postMessage({
                      type: 'audio_chunk',
                      buffer: toSend,
                      channels: 1,
                      length: validSamples,
                      sampleOffset: this.totalSamplesProcessed - validSamples
                    }, [toSend.buffer]);
                  }
                }
              }

              process(inputs) {
                if (this.terminated) return false;
                if (!this.isRecording) return true;
                this.processCalls++;
                const in0 = inputs[0];
                const chCount = in0 ? in0.length : 0;
                this.lastInputChannels = chCount;
                const ch0 = chCount > 0 ? in0[0] : null;
                if (!this.firstProcessReported) {
                  this.firstProcessReported = true;
                  const clampedChannels = (chCount > 0) && (
                    this.channelMode === 'stereo'
                      ? (this.stereoLeftChannel >= chCount || this.stereoRightChannel >= chCount)
                      : (this.channelMode === 'mono' ? (this.selectedChannel >= chCount) : false)
                  );
                  this.port.postMessage({
                    type: 'worklet_first_process',
                    inputCount: inputs.length,
                    channelCount: chCount,
                    channelMode: this.channelMode,
                    selectedChannel: this.selectedChannel,
                    stereoPair: this.channelMode === 'stereo' ? [this.stereoLeftChannel, this.stereoRightChannel] : null,
                    clampedChannels,
                    frameLen: ch0 ? ch0.length : 0,
                    workletSampleRate: typeof sampleRate === 'number' ? sampleRate : 0,
                    workletCurrentTime: typeof currentTime === 'number' ? currentTime : 0
                  });
                }
                if (!ch0 || ch0.length === 0) {
                  this.emptyInputCalls++;
                  return true;
                }

                const len = ch0.length;
                const trackedCh = Math.min(this.maxTrackedChannels, chCount);
                for (let c = 0; c < trackedCh; c++) {
                  const chArr = in0[c];
                  if (!chArr || chArr.length < len) continue;
                  let pk = this.channelPeaks[c];
                  let env = this.channelEnvs[c];
                  for (let i = 0; i < len; i++) {
                    const a = Math.abs(chArr[i]);
                    if (a > pk) pk = a;
                    env = a > env ? a : env * 0.9992;
                  }
                  this.channelPeaks[c] = pk;
                  this.channelEnvs[c] = env;
                }
                this.ch0Peak = this.channelPeaks[0];
                this.ch1Peak = trackedCh > 1 ? this.channelPeaks[1] : 0;

                let srcL = ch0;
                let srcR = null;
                let detectSrc = ch0;

                if (this.channelMode === 'stereo') {
                  const idxL = Math.max(0, Math.min(this.stereoLeftChannel, chCount - 1));
                  const idxR = Math.max(0, Math.min(this.stereoRightChannel, chCount - 1));
                  srcL = (in0[idxL] && in0[idxL].length === len) ? in0[idxL] : ch0;
                  srcR = (in0[idxR] && in0[idxR].length === len) ? in0[idxR] : srcL;
                  if (this.detectTransients) {
                    if (this.monoScratch.length < len) this.monoScratch = new Float32Array(len);
                    for (let i = 0; i < len; i++) {
                      const sL = srcL[i];
                      const sR = srcR[i];
                      this.monoScratch[i] = Math.abs(sL) >= Math.abs(sR) ? sL : sR;
                    }
                    detectSrc = this.monoScratch;
                  }
                } else if (this.channelMode === 'mono') {
                  const idxM = Math.max(0, Math.min(this.selectedChannel, chCount - 1));
                  srcL = (in0[idxM] && in0[idxM].length === len) ? in0[idxM] : ch0;
                  detectSrc = srcL;
                } else {
                  if (trackedCh > 1) {
                    let bestIdx = 0;
                    let secondIdx = 1;
                    if (this.channelEnvs[1] > this.channelEnvs[0]) { bestIdx = 1; secondIdx = 0; }
                    for (let c = 2; c < trackedCh; c++) {
                      const envC = this.channelEnvs[c];
                      if (envC > this.channelEnvs[bestIdx]) { secondIdx = bestIdx; bestIdx = c; }
                      else if (envC > this.channelEnvs[secondIdx]) { secondIdx = c; }
                    }
                    const bestEnv = this.channelEnvs[bestIdx];
                    const secondEnv = this.channelEnvs[secondIdx];
                    const chBest = (in0[bestIdx] && in0[bestIdx].length === len) ? in0[bestIdx] : ch0;
                    const chSec = (in0[secondIdx] && in0[secondIdx].length === len) ? in0[secondIdx] : ch0;
                    if (bestEnv > secondEnv * 2.4 && bestEnv > 0.0008) {
                      srcL = chBest;
                    } else {
                      if (this.monoScratch.length < len) this.monoScratch = new Float32Array(len);
                      for (let i = 0; i < len; i++) this.monoScratch[i] = 0.5 * (chBest[i] + chSec[i]);
                      srcL = this.monoScratch;
                    }
                  }
                  detectSrc = srcL;
                }

                if (this.detectTransients) {
                  let peak = 0;
                  let peakOffset = 0;
                  let maxDiff = 0;
                  let sumSq = 0;
                  for (let i = 0; i < len; i++) {
                    const val = detectSrc[i];
                    const absVal = Math.abs(val);
                    if (absVal > peak) { peak = absVal; peakOffset = i; }
                    sumSq += val * val;
                    if (i > 0) {
                      const d = Math.abs(val - detectSrc[i - 1]);
                      if (d > maxDiff) maxDiff = d;
                    }
                  }
                  const rms = Math.sqrt(sumSq / len);
                  const thresh = this.transientThreshold;
                  if (peak < thresh) {
                    this.ambientFloor = 0.94 * this.ambientFloor + 0.06 * rms;
                  } else {
                    this.ambientFloor = 0.992 * this.ambientFloor + 0.008 * Math.min(rms, thresh * 0.5);
                  }
                  const sr = (typeof sampleRate === 'number' && sampleRate > 8000) ? sampleRate : 44100;
                  const refractSamples = Math.round(0.135 * sr);
                  const eventSamplePos = this.totalSamplesProcessed + peakOffset;
                  if (peak >= thresh && (peak >= this.ambientFloor * this.onsetRatio || maxDiff >= thresh * 0.16)) {
                    if (eventSamplePos - this.lastTransientSample > refractSamples) {
                      this.lastTransientSample = eventSamplePos;
                      this.port.postMessage({ type: 'transient', samplePos: eventSamplePos, peak: peak });
                    }
                  }
                }

                let readIdx = 0;
                const isStereo = (this.channelMode === 'stereo' && srcR !== null);
                while (readIdx < len) {
                  if (!this.activeBuffer) {
                    const nextBuf = this.bufferPool.pop();
                    if (!nextBuf) this.poolMisses++;
                    this.activeBuffer = nextBuf || new Float32Array(this.chunkSize);
                    this.writeIndex = 0;
                  }
                  if (isStereo && !this.activeBufferR) {
                    const nextBufR = this.bufferPoolR.pop();
                    if (!nextBufR) this.poolMisses++;
                    this.activeBufferR = nextBufR || new Float32Array(this.chunkSize);
                  }
                  const available = this.chunkSize - this.writeIndex;
                  const toCopy = Math.min(len - readIdx, available);
                  if (isStereo) {
                    for (let i = 0; i < toCopy; i++) {
                      this.activeBuffer[this.writeIndex + i] = srcL[readIdx + i];
                      this.activeBufferR[this.writeIndex + i] = srcR[readIdx + i];
                    }
                  } else {
                    for (let i = 0; i < toCopy; i++) {
                      this.activeBuffer[this.writeIndex + i] = srcL[readIdx + i];
                    }
                  }
                  this.writeIndex += toCopy;
                  readIdx += toCopy;
                  this.totalSamplesProcessed += toCopy;

                  if (this.writeIndex >= this.chunkSize) {
                    const fullBuf = this.activeBuffer;
                    const nextBuf = this.bufferPool.pop();
                    if (!nextBuf) this.poolMisses++;
                    this.activeBuffer = nextBuf || new Float32Array(this.chunkSize);
                    if (isStereo) {
                      const fullBufR = this.activeBufferR;
                      const nextBufR = this.bufferPoolR.pop();
                      if (!nextBufR) this.poolMisses++;
                      this.activeBufferR = nextBufR || new Float32Array(this.chunkSize);
                      this.writeIndex = 0;
                      this.chunksPosted++;
                      this.port.postMessage({
                        type: 'audio_chunk',
                        buffer: fullBuf,
                        bufferR: fullBufR,
                        channels: 2,
                        length: this.chunkSize,
                        sampleOffset: this.totalSamplesProcessed - this.chunkSize
                      }, [fullBuf.buffer, fullBufR.buffer]);
                    } else {
                      this.writeIndex = 0;
                      this.chunksPosted++;
                      this.port.postMessage({
                        type: 'audio_chunk',
                        buffer: fullBuf,
                        channels: 1,
                        length: this.chunkSize,
                        sampleOffset: this.totalSamplesProcessed - this.chunkSize
                      }, [fullBuf.buffer]);
                    }
                  }
                }
                return true;
              }
            }
            registerProcessor('nanodaw-recorder-processor', NanodawRecorderProcessor);
          `;
          const blob = new Blob([inlineWorkletCode], { type: 'application/javascript' });
          const blobUrl = URL.createObjectURL(blob);
          await ctx.audioWorklet.addModule(blobUrl);
          URL.revokeObjectURL(blobUrl);
          const dur = Number((performance.now() - t0).toFixed(2));
          console.log('[Recorder] AudioWorklet registered from inline Blob URL');
          recDiag('REC_WORKLET_ADDMODULE_OK', { source: 'inline_blob', durationMs: dur, ctxState: ctx.state }, {
            stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_WORKLET_LOAD : undefined,
            phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.END : 1,
            duration: dur,
            extraData: 2
          });
          return true;
        } catch (err2) {
          const dur = Number((performance.now() - t0).toFixed(2));
          console.warn('[Recorder] AudioWorklet unavailable, falling back to ScriptProcessor:', err2);
          recDiag('REC_WORKLET_FALLBACK_SCRIPTPROCESSOR', {
            durationMs: dur,
            error: err2 && err2.message ? err2.message : String(err2)
          }, {
            level: 'warn',
            stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_WORKLET_LOAD : undefined,
            phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.END : 1,
            duration: dur,
            extraData: 3,
            forcePersist: true
          });
          return false;
        }
      } finally {
        workletSettledCtx = ctx;
        if (typeof syncStartRecordingButtonState === 'function') {
          syncStartRecordingButtonState();
        }
      }
    })();

    return await workletInitPromise;
  }

  let activeTargetStore = pass2AudioStore;
  let activeTargetStoreR = pass2AudioStoreR;
  let activeTransientCallback = null;
  let workletFlushSeqId = 0;
  const pendingWorkletFlushResolvers = new Map();

  function clearPendingWorkletFlushes(reason = 'reset') {
    if (pendingWorkletFlushResolvers.size === 0) return;
    for (const [, entry] of pendingWorkletFlushResolvers) {
      if (entry.timerId) clearTimeout(entry.timerId);
      try { entry.resolve({ acked: false, reason }); } catch (_) {}
    }
    pendingWorkletFlushResolvers.clear();
  }

  function flushWorkletAndAwaitAck(node, timeoutMs = 320) {
    if (!node || !node.port) {
      return Promise.resolve({ acked: false, reason: 'no_worklet' });
    }
    const flushId = ++workletFlushSeqId;
    return new Promise((resolve) => {
      const timerId = setTimeout(() => {
        pendingWorkletFlushResolvers.delete(flushId);
        resolve({ acked: false, flushId, reason: 'timeout' });
      }, Math.max(40, timeoutMs));
      pendingWorkletFlushResolvers.set(flushId, { resolve, timerId });
      try {
        node.port.postMessage({ type: 'flush', flushId });
      } catch (err) {
        clearTimeout(timerId);
        pendingWorkletFlushResolvers.delete(flushId);
        resolve({ acked: false, flushId, reason: err && err.message ? err.message : 'post_failed' });
      }
    });
  }

  function isSampleRateMismatchError(err) {
    if (!err) return false;
    const name = String(err.name || '');
    const msg = String(err.message || '');
    return (
      /sample[\s-]*rate|different\s+sample|connecting\s+AudioNodes\s+from\s+AudioContexts/i.test(msg) ||
      name === 'NotSupportedError'
    );
  }

  async function attachRecordingPipeline({ detectTransients = false, targetStore = pass2AudioStore, targetStoreR = pass2AudioStoreR, onTransient = null, flowEpoch = null }) {
    activeTargetStore = targetStore;
    activeTargetStoreR = targetStoreR;
    activeTransientCallback = onTransient;
    recPipelineAttachPerfMs = performance.now();
    recLastChunkPerfMs = 0;
    recFirstChunkLogged = false;
    const chCfg = activeRecordingChannelConfig || { mode: 'mono', ch: 0, left: 0, right: 1, neededChannels: 1 };

    recDiag('REC_PIPELINE_ATTACH_START', {
      recordingState,
      detectTransients: Boolean(detectTransients),
      channelConfig: chCfg,
      hadMicSource: Boolean(recMicSource),
      hadWorkletNode: Boolean(recWorkletNode),
      ctx: inspectAudioCtx(recAudioCtx),
      stream: inspectMediaStream(recStream)
    }, {
      stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_PIPELINE_ATTACH : undefined,
      phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.START : 0,
      forcePersist: true
    });

    if (!recMicSource && recStream && recAudioCtx) {
      try {
        recMicSource = recAudioCtx.createMediaStreamSource(recStream);
      } catch (msErr) {
        if (isSampleRateMismatchError(msErr) && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
          recDiag('REC_MEDIA_STREAM_SOURCE_SR_MISMATCH_RETRY', {
            error: msErr && msErr.message ? msErr.message : String(msErr),
            ctxSampleRate: recAudioCtx.sampleRate,
            stream: inspectMediaStream(recStream)
          }, { level: 'warn', forcePersist: true });
          const retryDevId = recordDeviceSelect ? recordDeviceSelect.value : '';
          const retryAutoGain = Boolean(recordAutoGain && recordAutoGain.checked && (chCfg.neededChannels || 1) <= 1);
          if (recDiagCleanupTrackListeners) {
            try { recDiagCleanupTrackListeners(); } catch (_) {}
            recDiagCleanupTrackListeners = null;
          }
          try { recStream.getTracks().forEach(t => t.stop()); } catch (_) {}
          recStream = await navigator.mediaDevices.getUserMedia({
            audio: {
              ...(retryDevId ? { deviceId: { ideal: retryDevId } } : {}),
              channelCount: { ideal: chCfg.neededChannels || 1 },
              echoCancellation: false,
              autoGainControl: retryAutoGain,
              noiseSuppression: false
            }
          });
          if ((flowEpoch !== null && flowEpoch !== recordingFlowEpoch) || !isRecording || !recAudioCtx || recAudioCtx.state === 'closed') {
            try { recStream.getTracks().forEach(t => t.stop()); } catch (_) {}
            recStream = null;
            return false;
          }
          recDiagCleanupTrackListeners = attachStreamTrackListeners(recStream, 'recording');
          try {
            recMicSource = recAudioCtx.createMediaStreamSource(recStream);
          } catch (msErr2) {
            if (isSampleRateMismatchError(msErr2)) {
              throw new Error(`Microphone sample rate does not match audio output (${recAudioCtx.sampleRate} Hz). Match input/output sample rates in system audio settings or select another input.`);
            }
            throw msErr2;
          }
        } else {
          throw msErr;
        }
      }
      try {
        recMicSource.channelInterpretation = 'discrete';
      } catch (_) {}
      recDiag('REC_MEDIA_STREAM_SOURCE_CREATED', {
        channelCount: recMicSource.channelCount,
        channelCountMode: recMicSource.channelCountMode,
        channelInterpretation: recMicSource.channelInterpretation,
        numberOfOutputs: recMicSource.numberOfOutputs
      });
    }
    if (!recSilentGain && recAudioCtx) {
      recSilentGain = recAudioCtx.createGain();
      recSilentGain.gain.value = 0.00001; // Avoid Chromium silent node pruning
    }

    const workletOk = await ensureRecorderWorklet(recAudioCtx);
    if ((flowEpoch !== null && flowEpoch !== recordingFlowEpoch) || !isRecording || !recAudioCtx || recAudioCtx.state === 'closed' || !recMicSource || !recSilentGain) {
      recDiag('REC_PIPELINE_ATTACH_CANCELLED', {
        flowEpoch,
        currentEpoch: recordingFlowEpoch,
        isRecording
      });
      return false;
    }
    if (workletOk) {
      if (!recWorkletNode) {
        try {
          recWorkletNode = new AudioWorkletNode(recAudioCtx, 'nanodaw-recorder-processor', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            channelCountMode: 'max',
            channelInterpretation: 'discrete'
          });
        } catch (_) {
          recWorkletNode = new AudioWorkletNode(recAudioCtx, 'nanodaw-recorder-processor');
        }
        try {
          recWorkletNode.channelCountMode = 'max';
          recWorkletNode.channelInterpretation = 'discrete';
        } catch (_) {}

        recWorkletNode.onprocessorerror = (errEvt) => {
          recDiag('REC_WORKLET_PROCESSOR_ERROR', {
            message: errEvt && errEvt.message ? errEvt.message : String(errEvt),
            recordingState,
            ctx: inspectAudioCtx(recAudioCtx)
          }, {
            level: 'error',
            stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_ERROR : undefined,
            forcePersist: true
          });
        };
        recMicSource.connect(recWorkletNode);
        recWorkletNode.connect(recSilentGain);
        recSilentGain.connect(recAudioCtx.destination);
        window.__nanodaw_worklet = recWorkletNode;

        recWorkletNode.port.onmessage = (e) => {
          const data = e.data;
          if (!data) return;

          if (data.type === 'worklet_first_process') {
            if (typeof data.workletCurrentTime === 'number' && data.workletCurrentTime > 0) {
              pass2StreamStartTime = data.workletCurrentTime;
              if (activeSyncSession) {
                activeSyncSession.streamStartTime = data.workletCurrentTime;
                if (activeSyncSession.mode === 'synth') {
                  for (let k = 0; k < activeSyncSession.numBeats; k++) {
                    activeSyncSession.expSyncBufferSec[k] = Math.max(
                      0,
                      (activeSyncSession.beat1CtxTime - data.workletCurrentTime) + ((activeSyncSession.firstBeat - 1) + k) * activeSyncSession.dt
                    );
                  }
                } else if (activeSyncSession.mode === 'track') {
                  const playLead = Math.max(0, (activeSyncSession.beat1CtxTime || data.workletCurrentTime) - data.workletCurrentTime);
                  const baseStartPlayhead = typeof activeSyncSession.startPlayhead === 'number'
                    ? activeSyncSession.startPlayhead
                    : recordingStartPlayhead;
                  for (let k = 0; k < activeSyncSession.numBeats; k++) {
                    const baseRelSec = (activeSyncSession.refTimelineSec && activeSyncSession.refTimelineSec[k] !== undefined)
                      ? Math.max(0, activeSyncSession.refTimelineSec[k] - baseStartPlayhead)
                      : ((activeSyncSession.firstBeat - 1) + k) * activeSyncSession.dt;
                    activeSyncSession.expSyncBufferSec[k] = Math.max(0, baseRelSec + playLead);
                  }
                }
              }
            }
            if (data.clampedChannels && isRecording) {
              recDiag('REC_WORKLET_CHANNEL_CLAMPED', {
                channelCount: data.channelCount,
                requestedMode: data.channelMode,
                selectedChannel: data.selectedChannel,
                stereoPair: data.stereoPair
              }, { level: 'warn', forcePersist: true });
              activeRecordingChannelConfig = { raw: 'mono:0', mode: 'mono', ch: 0, left: 0, right: 0, neededChannels: 1 };
              if (recWorkletNode && recWorkletNode.port) {
                try {
                  recWorkletNode.port.postMessage({
                    type: 'set_config',
                    channelMode: 'mono',
                    selectedChannel: 0
                  });
                } catch (_) {}
              }
              showToast(`Selected channel exceeds active input (${data.channelCount} ch) — recording Input 1 (Mono).`, 'warning', 5000);
            }
            recDiag('REC_WORKLET_FIRST_PROCESS', {
              recordingState,
              sinceAttachMs: Number((performance.now() - recPipelineAttachPerfMs).toFixed(2)),
              inputCount: data.inputCount,
              channelCount: data.channelCount,
              channelMode: data.channelMode,
              selectedChannel: data.selectedChannel,
              stereoPair: data.stereoPair,
              clampedChannels: Boolean(data.clampedChannels),
              frameLen: data.frameLen,
              workletSampleRate: data.workletSampleRate,
              workletCurrentTime: Number((data.workletCurrentTime || 0).toFixed(4))
            }, { forcePersist: true });
          } else if (data.type === 'flush_ack') {
            const pending = pendingWorkletFlushResolvers.get(data.flushId || 0);
            if (pending) {
              if (pending.timerId) clearTimeout(pending.timerId);
              pendingWorkletFlushResolvers.delete(data.flushId || 0);
              pending.resolve({
                acked: true,
                flushId: data.flushId || 0,
                totalSamplesProcessed: data.totalSamplesProcessed,
                chunksPosted: data.chunksPosted
              });
            }
          } else if (data.type === 'worklet_diag') {
            lastWorkletDiagReport = {
              processCalls: data.processCalls,
              emptyInputCalls: data.emptyInputCalls,
              inputChannels: data.inputChannels,
              channelMode: data.channelMode,
              selectedChannel: data.selectedChannel,
              stereoPair: data.stereoPair,
              chunksPosted: data.chunksPosted,
              poolLen: data.poolLen,
              poolRLen: data.poolRLen,
              minPoolAvailable: data.minPoolAvailable,
              poolMisses: data.poolMisses,
              quantumTimeGapCount: data.quantumTimeGapCount,
              zeroDropBlockCount: data.zeroDropBlockCount,
              boundaryJumpCount: data.boundaryJumpCount,
              maxQuantumTimeDeltaMs: data.maxQuantumTimeDeltaMs,
              totalSamples: data.totalSamples,
              ch0Peak: Number((data.ch0Peak || 0).toFixed(5)),
              ch1Peak: Number((data.ch1Peak || 0).toFixed(5)),
              channelPeaks: Array.isArray(data.channelPeaks) ? data.channelPeaks.map(v => Number((v || 0).toFixed(5))) : undefined,
              transientThreshold: data.transientThreshold ? Number(data.transientThreshold.toFixed(5)) : undefined,
              workletSampleRate: data.workletSampleRate,
              workletCurrentTime: Number((data.workletCurrentTime || 0).toFixed(4))
            };
          } else if (data.type === 'worklet_stream_telemetry') {
            if (window.zoomProfiler && typeof window.zoomProfiler.recordWorkletStreamTelemetry === 'function') {
              window.zoomProfiler.recordWorkletStreamTelemetry({
                summary: data.summary,
                anomalies: data.anomalies
              });
            }
            recDiag('REC_WORKLET_STREAM_SUMMARY', data.summary || {}, {
              level: (data.summary && data.summary.totalAnomaliesLogged > 0) ? 'warn' : 'info'
            });
          } else if (data.type === 'transient') {
            if (activeTransientCallback) {
              const now = recAudioCtx ? recAudioCtx.currentTime : (performance.now() / 1000);
              activeTransientCallback(now, data.samplePos);
            }
          } else if (data.type === 'audio_chunk') {
            const chunk = data.buffer;
            const chunkR = data.bufferR || null;
            const len = data.length || chunk.length;
            recChunksReceivedTotal++;

            let chunkArrivePerfMs = 0;
            let chunkPeak = 0;
            const realtimeChunkTrace = isRealtimeTracingEnabled();
            if (realtimeChunkTrace || !recFirstChunkLogged) {
              chunkArrivePerfMs = performance.now();
              const interChunkMs = recLastChunkPerfMs > 0 ? Math.max(0, chunkArrivePerfMs - recLastChunkPerfMs) : 0;
              recLastChunkPerfMs = chunkArrivePerfMs;
              const stride = len > 512 ? 8 : 2;
              for (let i = 0; i < len; i += stride) {
                const a = chunk[i] < 0 ? -chunk[i] : chunk[i];
                if (a > chunkPeak) chunkPeak = a;
                if (chunkR) {
                  const aR = chunkR[i] < 0 ? -chunkR[i] : chunkR[i];
                  if (aR > chunkPeak) chunkPeak = aR;
                }
              }
              if (realtimeChunkTrace && window.zoomProfiler && typeof window.zoomProfiler.recordRecChunkArrival === 'function') {
                const sr = (recAudioCtx && recAudioCtx.sampleRate) ? recAudioCtx.sampleRate : 48000;
                const nominalMs = (len / sr) * 1000;
                window.zoomProfiler.recordRecChunkArrival(
                  chunkArrivePerfMs,
                  interChunkMs,
                  recAudioCtx ? recAudioCtx.currentTime : 0,
                  len,
                  chunkPeak,
                  nominalMs
                );
              }
            }

            if (!recFirstChunkLogged) {
              recFirstChunkLogged = true;
              const sinceAttachMs = Number((chunkArrivePerfMs - recPipelineAttachPerfMs).toFixed(2));
              recDiag('REC_WORKLET_FIRST_CHUNK', {
                recordingState,
                sinceAttachMs,
                chunkLen: len,
                channels: data.channels || 1,
                sampleOffset: data.sampleOffset,
                firstPeak: Number(chunkPeak.toFixed(5)),
                ctxTime: recAudioCtx ? Number(recAudioCtx.currentTime.toFixed(4)) : null
              }, {
                stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_WORKLET_FIRST_CHUNK : undefined,
                duration: sinceAttachMs,
                extraData: len,
                forcePersist: true
              });
            }

            if (pass2StreamStartTime === null && recAudioCtx) {
              pass2StreamStartTime = recAudioCtx.currentTime;
            }
            totalPass2Samples += len;

            if (activeTargetStore) {
              activeTargetStore.append(chunk, len);
            }
            if (chunkR && activeTargetStoreR) {
              activeTargetStoreR.append(chunkR, len);
            }

            // Zero-allocation: recycle the transferred buffer(s) back to worklet's standby pool
            try {
              if (chunkR) {
                recWorkletNode.port.postMessage(
                  { type: 'recycle_buffer', buffer: chunk, bufferR: chunkR },
                  [chunk.buffer, chunkR.buffer]
                );
              } else {
                recWorkletNode.port.postMessage(
                  { type: 'recycle_buffer', buffer: chunk },
                  [chunk.buffer]
                );
              }
            } catch (_) {}
          }
        };
      }

      recWorkletNode.port.postMessage({
        type: 'set_config',
        isRecording: true,
        realtimeTracing: isRealtimeTracingEnabled(),
        channelMode: chCfg.mode,
        selectedChannel: chCfg.ch,
        stereoLeftChannel: chCfg.left,
        stereoRightChannel: chCfg.right,
        detectTransients: !!detectTransients,
        transientThreshold: getPeakThresholdLinear(),
        onsetRatio: getPeakOnsetRatio(),
        resetSampleCounter: true
      });

      const attachDur = Number((performance.now() - recPipelineAttachPerfMs).toFixed(2));
      recDiag('REC_PIPELINE_ATTACH_COMPLETE', {
        mode: 'AudioWorkletNode',
        recordingState,
        durationMs: attachDur,
        channelConfig: chCfg,
        workletChannelCount: recWorkletNode.channelCount,
        workletChannelCountMode: recWorkletNode.channelCountMode,
        workletChannelInterpretation: recWorkletNode.channelInterpretation,
        workletNumberOfInputs: recWorkletNode.numberOfInputs,
        transientThresholdDb: peakSensDb,
        ctxState: recAudioCtx ? recAudioCtx.state : null
      }, {
        stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_PIPELINE_ATTACH : undefined,
        phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.END : 1,
        duration: attachDur,
        extraData: 1,
        forcePersist: true
      });

    } else {
      // Robust fallback to 4096-sample discrete ScriptProcessorNode
      if (!recScriptProcessor) {
        const streamTracks = recStream && recStream.getAudioTracks ? recStream.getAudioTracks() : [];
        const trkCh = (streamTracks[0] && typeof streamTracks[0].getSettings === 'function')
          ? (streamTracks[0].getSettings().channelCount || 0)
          : 0;
        const rawInCh = Math.max(trkCh, recMicSource ? (recMicSource.channelCount || 2) : 2, chCfg.neededChannels || 1);
        // ScriptProcessorNode requires power-of-2 or valid channel counts (1, 2, 4, 6, 8)
        const spInCh = rawInCh > 4 ? 8 : (rawInCh > 2 ? 4 : Math.max(1, Math.min(2, rawInCh)));
        recScriptProcessor = recAudioCtx.createScriptProcessor(4096, spInCh, 1);
        try { recScriptProcessor.channelInterpretation = 'discrete'; } catch (_) {}
        recMicSource.connect(recScriptProcessor);
        recScriptProcessor.connect(recSilentGain);
        recSilentGain.connect(recAudioCtx.destination);
        window.__nanodaw_processor = recScriptProcessor;
      }

      const spEnvs = new Float32Array(16);
      let spCompScratch = new Float32Array(4096);
      let spMixScratch = new Float32Array(4096);
      let spLastTransientMs = 0;

      recScriptProcessor.onaudioprocess = (e) => {
        const numCh = e.inputBuffer.numberOfChannels;
        const ch0 = e.inputBuffer.getChannelData(0);
        const len = ch0.length;
        for (let c = 0; c < Math.min(16, numCh); c++) {
          const arr = e.inputBuffer.getChannelData(c);
          let env = spEnvs[c];
          for (let i = 0; i < len; i++) {
            const a = Math.abs(arr[i]);
            env = a > env ? a : env * 0.9992;
          }
          spEnvs[c] = env;
        }

        let inputL = ch0;
        let inputR = null;
        let detectArr = ch0;

        if (chCfg.mode === 'stereo') {
          const idxL = Math.min(chCfg.left, numCh - 1);
          const idxR = Math.min(chCfg.right, numCh - 1);
          inputL = e.inputBuffer.getChannelData(idxL);
          inputR = e.inputBuffer.getChannelData(idxR);
          if (spCompScratch.length < len) spCompScratch = new Float32Array(len);
          for (let i = 0; i < len; i++) {
            spCompScratch[i] = Math.abs(inputL[i]) >= Math.abs(inputR[i]) ? inputL[i] : inputR[i];
          }
          detectArr = spCompScratch;
        } else if (chCfg.mode === 'mono') {
          const idxM = Math.min(chCfg.ch, numCh - 1);
          inputL = e.inputBuffer.getChannelData(idxM);
          detectArr = inputL;
        } else if (numCh > 1) {
          let best = 0, sec = 1;
          if (spEnvs[1] > spEnvs[0]) { best = 1; sec = 0; }
          for (let c = 2; c < Math.min(16, numCh); c++) {
            if (spEnvs[c] > spEnvs[best]) { sec = best; best = c; }
            else if (spEnvs[c] > spEnvs[sec]) { sec = c; }
          }
          if (spEnvs[best] > spEnvs[sec] * 2.4 && spEnvs[best] > 0.0008) {
            inputL = e.inputBuffer.getChannelData(best);
          } else {
            const cA = e.inputBuffer.getChannelData(best);
            const cB = e.inputBuffer.getChannelData(sec);
            if (spMixScratch.length < len) spMixScratch = new Float32Array(len);
            for (let i = 0; i < len; i++) spMixScratch[i] = 0.5 * (cA[i] + cB[i]);
            inputL = spMixScratch;
          }
          detectArr = inputL;
        }

        recChunksReceivedTotal++;

        if (!recFirstChunkLogged) {
          recFirstChunkLogged = true;
          const sinceAttachMs = Number((performance.now() - recPipelineAttachPerfMs).toFixed(2));
          recDiag('REC_SCRIPTPROC_FIRST_CHUNK', {
            recordingState,
            sinceAttachMs,
            chunkLen: len,
            inputChannels: numCh,
            channelConfig: chCfg,
            sampleRate: e.inputBuffer.sampleRate
          }, {
            stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_WORKLET_FIRST_CHUNK : undefined,
            duration: sinceAttachMs,
            extraData: len,
            forcePersist: true
          });
        }

        const prevSamples = totalPass2Samples;
        if (pass2StreamStartTime === null && recAudioCtx) {
          pass2StreamStartTime = recAudioCtx.currentTime;
        }
        totalPass2Samples += len;

        if (activeTargetStore) {
          activeTargetStore.append(inputL, len);
        }
        if (inputR && activeTargetStoreR) {
          activeTargetStoreR.append(inputR, len);
        }

        if (detectTransients && activeTransientCallback) {
          let peak = 0;
          let peakOff = 0;
          for (let i = 0; i < len; i++) {
            const a = Math.abs(detectArr[i]);
            if (a > peak) { peak = a; peakOff = i; }
          }
          const thresh = getPeakThresholdLinear();
          const nowMs = performance.now();
          if (peak >= thresh && nowMs - spLastTransientMs > 135) {
            spLastTransientMs = nowMs;
            const now = recAudioCtx ? recAudioCtx.currentTime : (nowMs / 1000);
            activeTransientCallback(now, prevSamples + peakOff);
          }
        }
      };

      const attachDur = Number((performance.now() - recPipelineAttachPerfMs).toFixed(2));
      recDiag('REC_PIPELINE_ATTACH_COMPLETE', {
        mode: 'ScriptProcessorNode',
        recordingState,
        channelConfig: chCfg,
        durationMs: attachDur,
        ctxState: recAudioCtx ? recAudioCtx.state : null
      }, {
        stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_PIPELINE_ATTACH : undefined,
        phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.END : 1,
        duration: attachDur,
        extraData: 2,
        forcePersist: true
      });
    }
    return true;
  }

  // Unified Just-In-Time Live Metronome (handles both early pre-take/sync beats and optional during-take metronome)
  let liveMetronomeIntervalId = null;
  let liveMetronomeGainNode = null;
  let liveMetronomeScheduledOscs = [];

  function parseDbToLinear(dbStr, defaultDb = 0) {
    if (!dbStr) return 1.0;
    const cleaned = String(dbStr).replace(/db/i, '').trim();
    const num = parseFloat(cleaned);
    const val = isNaN(num) ? defaultDb : num;
    const clamped = Math.max(-48, Math.min(6, val));
    return Math.pow(10, clamped / 20);
  }

  function startLiveMetronome(startTime, tempo, linearVolume = 1.0, options = {}) {
    stopLiveMetronome();
    if (!recAudioCtx || recAudioCtx.state === 'closed') return;
    const dt = 60 / tempo;
    const preTakeBeats = Math.max(0, options.preTakeBeats | 0);
    const firstSyncBeatIdx = typeof options.firstSyncBeatIdx === 'number' ? options.firstSyncBeatIdx : -1;
    const takeEnabled = options.takeEnabled !== undefined ? Boolean(options.takeEnabled) : true;
    const monitorTarget = (typeof audio.getMonitorOutputNode === 'function' ? audio.getMonitorOutputNode() : null) || recAudioCtx.destination;

    if (takeEnabled) {
      try {
        liveMetronomeGainNode = recAudioCtx.createGain();
        liveMetronomeGainNode.gain.setValueAtTime(linearVolume, recAudioCtx.currentTime);
        liveMetronomeGainNode.connect(monitorTarget);
      } catch (e) {
        console.warn('Metronome gain error:', e);
        return;
      }
    }

    const trackScheduledOsc = (osc) => {
      if (!osc) return;
      osc.onended = () => {
        const idx = liveMetronomeScheduledOscs.indexOf(osc);
        if (idx >= 0) liveMetronomeScheduledOscs.splice(idx, 1);
        try { osc.disconnect(); } catch (_) {}
      };
      liveMetronomeScheduledOscs.push(osc);
    };

    // 1. Schedule ALL deterministic pre-take beats (0 .. preTakeBeats - 1) immediately up-front on the AudioContext timeline
    //    so main-thread GC pauses or background-tab timer throttling can never drop count-in or sync beats!
    for (let b = 0; b < preTakeBeats; b++) {
      const beatWhen = startTime + b * dt;
      let freq = (b % 4 === 0) ? 1600 : 1050;
      let dur = 0.055;
      if (b === preTakeBeats - 1) {
        freq = 1850; // Crisp cue on final sync beat immediately preceding take downbeat (F + N)
        dur = 0.068;
      } else if (firstSyncBeatIdx >= 0 && b === firstSyncBeatIdx) {
        freq = 1500; // Clear cue on first sync beat (F)
        dur = 0.060;
      }
      trackScheduledOsc(playSynthBeep(beatWhen, freq, dur, null, 0.80));
    }

    if (!takeEnabled) {
      return;
    }

    // 2. Ongoing take beats (from beat F + N onwards): wide 650ms lookahead routed through monitorTarget (consistent iOS monitor gain)
    let beatIndex = preTakeBeats;
    let nextBeatTime = startTime + preTakeBeats * dt;
    const scheduleAheadSec = 0.65;

    function scheduleTakeBeats() {
      if (!isRecording || (recordingState !== 'sync_preroll' && recordingState !== 'pass2_prelude' && recordingState !== 'recording_take')) {
        stopLiveMetronome();
        return;
      }
      if (!liveMetronomeGainNode) return;
      const now = recAudioCtx ? recAudioCtx.currentTime : 0;
      while (nextBeatTime < now - 0.1) {
        nextBeatTime += dt;
        beatIndex++;
      }
      while (nextBeatTime < now + scheduleAheadSec) {
        const takeBeatIdx = beatIndex - preTakeBeats;
        const freq = (takeBeatIdx % 4 === 0) ? 1600 : 1100;
        trackScheduledOsc(playSynthBeep(nextBeatTime, freq, 0.045, liveMetronomeGainNode, 0.80));
        nextBeatTime += dt;
        beatIndex++;
      }
    }

    scheduleTakeBeats();
    liveMetronomeIntervalId = setInterval(scheduleTakeBeats, 50);
  }

  function stopLiveMetronome() {
    if (liveMetronomeIntervalId) {
      clearInterval(liveMetronomeIntervalId);
      liveMetronomeIntervalId = null;
    }
    if (liveMetronomeScheduledOscs.length > 0) {
      for (const osc of liveMetronomeScheduledOscs) {
        try { osc.stop(0); } catch (_) {}
        try { osc.disconnect(); } catch (_) {}
      }
      liveMetronomeScheduledOscs = [];
    }
    if (liveMetronomeGainNode) {
      try { liveMetronomeGainNode.disconnect(); } catch (_) {}
      liveMetronomeGainNode = null;
    }
  }

  const GUIDE_HINT_DURATION_MS = 3600;
  let guideHintTimerId = null;
  let supportsDiscreteDisplayTransition;

  function canTransitionDisplay() {
    if (supportsDiscreteDisplayTransition !== undefined) return supportsDiscreteDisplayTransition;
    if (typeof window === 'undefined' || !window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
      return false;
    }
    const probe = document.createElement('div');
    probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
    document.body.appendChild(probe);
    getComputedStyle(probe).display;
    probe.style.display = 'none';
    supportsDiscreteDisplayTransition = getComputedStyle(probe).display === 'block';
    probe.remove();
    return supportsDiscreteDisplayTransition;
  }

  function hasOnlyNoneGuideOption() {
    return !syncGuideTrackSelect || syncGuideTrackSelect.options.length <= 1;
  }

  function isGuideTrackRequirementMet() {
    const isNanodawSync = record2PassSync ? record2PassSync.checked : true;
    const isTrackOption = guideModeTrack ? guideModeTrack.checked : false;
    if (!(isNanodawSync && isTrackOption)) return true;
    const gVal = syncGuideTrackSelect ? syncGuideTrackSelect.value : '';
    if (gVal === '') return false;
    const gIdx = parseInt(gVal, 10);
    return Number.isInteger(gIdx) && gIdx >= 0 && Boolean(audio.tracks && audio.tracks[gIdx]);
  }

  function isPlayheadAtMaxRecordingLimit() {
    const maxSec = (typeof getMaxRecordingTimelineSec === 'function')
      ? getMaxRecordingTimelineSec()
      : ((audio && Number(audio.maxSupportedDurationSec) > 0) ? Number(audio.maxSupportedDurationSec) : 3600);
    return (audio.playheadPosition || 0) >= (maxSec - 0.5);
  }

  function canStartRecordingFromModal() {
    if (isRecordingBusy()) return false;
    if (isPlayheadAtMaxRecordingLimit()) return false;
    if (!isRecordDialogEngineReady()) return false;
    return isGuideTrackRequirementMet();
  }

  function syncStartRecordingButtonState() {
    if (!btnStartRecordingAction || isRecording || isRecordingStarting) return;
    const engineReady = isRecordDialogEngineReady();
    const guideOk = isGuideTrackRequirementMet();
    const atLimit = isPlayheadAtMaxRecordingLimit();
    const canStart = !isProcessingTake && !atLimit && engineReady && guideOk;
    btnStartRecordingAction.disabled = !canStart;
    btnStartRecordingAction.setAttribute('aria-busy', (!engineReady || isProcessingTake) ? 'true' : 'false');
    const startLabel = pendingRetakeTarget ? `Replace "${pendingRetakeTarget.trackName}"` : 'Start Recording';
    btnStartRecordingAction.textContent = (engineReady && !isProcessingTake) ? startLabel : `⏳ ${startLabel}`;
    const btnPracticeEl = document.getElementById('btnPracticeSyncDryRun');
    if (btnPracticeEl) {
      const syncOn = record2PassSync ? record2PassSync.checked : true;
      const canPractice = Boolean(canStart && syncOn);
      btnPracticeEl.disabled = !canPractice;
      btnPracticeEl.title = !syncOn
        ? 'Enable NANOdaw Beat Sync to practice 4 sync taps'
        : (canPractice ? '8-beat dry run: practice listening 4 beats & tapping 4 beats without adding a track' : btnStartRecordingAction.title || 'Waiting for microphone & playback engine...');
    }
    if (canStart) {
      btnStartRecordingAction.title = '';
    } else if (isProcessingTake) {
      btnStartRecordingAction.title = 'Finalizing previous recording...';
    } else if (atLimit) {
      const maxMins = Math.round(((audio && audio.maxSupportedDurationSec) || 3600) / 60);
      btnStartRecordingAction.title = `Playhead is at the maximum ${maxMins}:00 length — rewind or seek earlier to record`;
    } else if (micPermissionState === 'denied') {
      btnStartRecordingAction.title = 'Microphone permission is denied — allow microphone access first';
    } else if (!engineReady) {
      btnStartRecordingAction.title = 'Initializing playback and recording engine...';
    } else {
      btnStartRecordingAction.title = 'Select or generate a Guide Track first, or choose Count-in Click + Tap Sync';
    }
  }

  function positionGuideTrackEmptyHintPopup() {
    if (!guideTrackEmptyHintPopup) return;
    const anchor = syncGuideTrackSelect || syncGuideTrackRow;
    const vw = window.innerWidth || 360;
    const vh = window.innerHeight || 640;
    const popupW = guideTrackEmptyHintPopup.offsetWidth || Math.min(280, vw - 24);
    if (!anchor || typeof anchor.getBoundingClientRect !== 'function') {
      guideTrackEmptyHintPopup.dataset.placement = 'top';
      guideTrackEmptyHintPopup.style.left = `${Math.max(12, Math.round((vw - popupW) * 0.5))}px`;
      guideTrackEmptyHintPopup.style.top = '120px';
      guideTrackEmptyHintPopup.style.bottom = 'auto';
      return;
    }
    const rect = anchor.getBoundingClientRect();
    const minLeft = 12;
    const maxLeft = Math.max(minLeft, vw - popupW - 12);
    const left = Math.max(minLeft, Math.min(maxLeft, Math.round(rect.left)));
    const anchorCenterX = rect.left + Math.max(24, rect.width) * 0.5;
    const arrowX = Math.max(16, Math.min(popupW - 16, Math.round(anchorCenterX - left)));

    guideTrackEmptyHintPopup.style.left = `${left}px`;
    guideTrackEmptyHintPopup.style.setProperty('--hint-arrow-x', `${arrowX}px`);

    if (rect.top < 96) {
      guideTrackEmptyHintPopup.dataset.placement = 'bottom';
      guideTrackEmptyHintPopup.style.top = `${Math.round(rect.bottom + 8)}px`;
      guideTrackEmptyHintPopup.style.bottom = 'auto';
    } else {
      guideTrackEmptyHintPopup.dataset.placement = 'top';
      guideTrackEmptyHintPopup.style.bottom = `${Math.round(vh - rect.top + 8)}px`;
      guideTrackEmptyHintPopup.style.top = 'auto';
    }
  }

  async function hideGuideTrackEmptyHintPopup(immediate = false) {
    if (guideHintTimerId) {
      clearTimeout(guideHintTimerId);
      guideHintTimerId = null;
    }
    if (!guideTrackEmptyHintPopup || guideTrackEmptyHintPopup.hidden) {
      if (guideTrackEmptyHintPopup) guideTrackEmptyHintPopup.removeAttribute('data-closing');
      return;
    }
    if (immediate) {
      guideTrackEmptyHintPopup.removeAttribute('data-closing');
      guideTrackEmptyHintPopup.hidden = true;
      return;
    }

    if (canTransitionDisplay()) {
      guideTrackEmptyHintPopup.hidden = true;
    } else {
      guideTrackEmptyHintPopup.setAttribute('data-closing', '');
    }

    const animations = typeof guideTrackEmptyHintPopup.getAnimations === 'function'
      ? guideTrackEmptyHintPopup.getAnimations()
      : [];
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, 400))
      ]);
    }

    if (guideTrackEmptyHintPopup.hasAttribute('data-closing')) {
      guideTrackEmptyHintPopup.removeAttribute('data-closing');
      guideTrackEmptyHintPopup.hidden = true;
    }
  }

  function showGuideTrackEmptyHintPopup() {
    if (!guideTrackEmptyHintPopup) return;
    if (guideHintTimerId) {
      clearTimeout(guideHintTimerId);
      guideHintTimerId = null;
    }
    guideTrackEmptyHintPopup.removeAttribute('data-closing');
    guideTrackEmptyHintPopup.hidden = false;
    positionGuideTrackEmptyHintPopup();
    guideHintTimerId = setTimeout(() => {
      guideHintTimerId = null;
      hideGuideTrackEmptyHintPopup(false);
    }, GUIDE_HINT_DURATION_MS);
  }

  function updateRecordModalToggles() {
    const isNanodawSync = record2PassSync ? record2PassSync.checked : true;
    if (container2PassSync) container2PassSync.style.display = isNanodawSync ? 'flex' : 'none';
    if (containerSinglePass) containerSinglePass.style.display = isNanodawSync ? 'none' : 'flex';

    if (isNanodawSync) {
      const isSynth = guideModeSynth ? guideModeSynth.checked : true;
      if (guideSynthSubOptions) guideSynthSubOptions.style.display = isSynth ? 'flex' : 'none';
      if (guideTrackSubOptions) guideTrackSubOptions.style.display = isSynth ? 'none' : 'flex';
      if (isSynth) {
        hideGuideTrackEmptyHintPopup(true);
      }
      const takeMetroOn = syncMetronomeOn ? syncMetronomeOn.checked : true;
      if (syncMetronomeVolume) syncMetronomeVolume.disabled = !takeMetroOn;
      const volWrap = document.getElementById('syncMetronomeVolWrap');
      if (volWrap) volWrap.style.opacity = takeMetroOn ? '1' : '0.45';
    } else {
      hideGuideTrackEmptyHintPopup(true);
      const isSingleMetro = singleMetronomeOn ? singleMetronomeOn.checked : false;
      if (singleMetronomeSubOptions) singleMetronomeSubOptions.style.display = isSingleMetro ? 'flex' : 'none';
    }
    if (typeof refreshPeakTriangleShades === 'function') {
      refreshPeakTriangleShades();
    }
    if (typeof updatePeakSensitivityUI === 'function') {
      updatePeakSensitivityUI();
    }
    if (typeof updateSyncSequencePreview === 'function') {
      updateSyncSequencePreview();
    }
    if (typeof updateRecordHeadphoneAssistant === 'function') {
      updateRecordHeadphoneAssistant();
    }
    if (typeof updateRecordOverdubStrip === 'function') {
      updateRecordOverdubStrip();
    }
    if (typeof updateRecordRetakeBanner === 'function') {
      updateRecordRetakeBanner();
    }
    syncStartRecordingButtonState();
  }

  function switchRecordModalTab(tab) {
    activeRecordModalTab = tab;
    hideGuideTrackEmptyHintPopup(true);
    if (tab === 'metronome') {
      if (tabBtnRecord) {
        tabBtnRecord.style.background = 'transparent';
        tabBtnRecord.style.color = 'var(--text-secondary)';
      }
      if (tabBtnMetronome) {
        tabBtnMetronome.style.background = '#38bdf8';
        tabBtnMetronome.style.color = '#0f172a';
      }
      if (tabContentRecord) tabContentRecord.style.display = 'none';
      if (tabContentMetronome) tabContentMetronome.style.display = 'flex';
      if (recordTabFooterActions) recordTabFooterActions.style.display = 'none';
      if (metroTabFooterActions) metroTabFooterActions.style.display = 'flex';
      if (recordModalHeaderTitle) {
        recordModalHeaderTitle.innerHTML = '<span style="display:inline-block; width:12px; height:12px; border-radius:50%; background:#38bdf8; box-shadow:0 0 8px #38bdf8;"></span> Metronome Track Generator';
      }
      if (metroTrackName) metroTrackName.value = getNextAvailableMetronomeName();
      if (metroTempo) metroTempo.value = String(getAuthoritativeProjectTempo());
    } else {
      if (tabBtnRecord) {
        tabBtnRecord.style.background = '#ef4444';
        tabBtnRecord.style.color = '#fff';
      }
      if (tabBtnMetronome) {
        tabBtnMetronome.style.background = 'transparent';
        tabBtnMetronome.style.color = 'var(--text-secondary)';
      }
      if (tabContentRecord) tabContentRecord.style.display = 'flex';
      if (tabContentMetronome) tabContentMetronome.style.display = 'none';
      if (recordTabFooterActions) recordTabFooterActions.style.display = 'flex';
      if (metroTabFooterActions) metroTabFooterActions.style.display = 'none';
      if (recordModalHeaderTitle) {
        recordModalHeaderTitle.innerHTML = '<span style="display:inline-block; width:12px; height:12px; border-radius:50%; background:#ef4444; box-shadow:0 0 8px #ef4444;"></span> Record / Metronome Setup';
      }
      updateRecordModalToggles();
    }
  }

  function getNextAvailableMetronomeName() {
    const existingTracks = audio.tracks || [];
    const usedNumbers = new Set();
    const pattern = /^metronome\s*(\d+)$/i;
    for (const t of existingTracks) {
      const match = (t.name || '').trim().match(pattern);
      if (match) {
        const num = parseInt(match[1], 10);
        if (num > 0) usedNumbers.add(num);
      }
    }
    let n = 1;
    while (usedNumbers.has(n)) {
      n++;
    }
    return `Metronome ${n}`;
  }

  function parseDurationToSeconds(str) {
    if (!str) return 180;
    const s = String(str).trim();
    if (s.includes(':')) {
      const parts = s.split(':');
      const mins = parseInt(parts[0], 10) || 0;
      const secs = parseFloat(parts[1]) || 0;
      const total = mins * 60 + secs;
      return total > 0 ? total : 180;
    }
    const val = parseFloat(s);
    return (!isNaN(val) && val > 0) ? val : 180;
  }

  function generateMetronomeAudioBuffer(tempo, beatsPerMeasure, totalSeconds) {
    const tBpm = Math.max(30, Math.min(300, parseInt(tempo, 10) || 90));
    const bPerMeas = Math.max(1, Math.min(32, parseInt(beatsPerMeasure, 10) || 4));
    const durSec = Math.max(1, Math.min(3600, parseFloat(totalSeconds) || 180));
    const ctx = audio.getOrCreateAudioContext() || new (window.AudioContext || window.webkitAudioContext)();
    const sampleRate = ctx.sampleRate || 44100;
    const totalFrames = Math.ceil(durSec * sampleRate);
    const buffer = ctx.createBuffer(1, totalFrames, sampleRate);
    const pcm = buffer.getChannelData(0);

    const dt = 60 / tBpm;
    const numBeats = Math.floor(durSec / dt);

    for (let i = 0; i < numBeats; i++) {
      const isAccent = (i % bPerMeas === 0);
      const freq = isAccent ? 2200 : 1100;
      const amp = isAccent ? 0.85 : 0.60;
      const decayCoeff = isAccent ? 0.008 : 0.005;
      const s0 = Math.round(i * dt * sampleRate);
      const clickSamples = Math.min(totalFrames - s0, Math.round(0.040 * sampleRate));

      for (let s = 0; s < clickSamples; s++) {
        const timeSec = s / sampleRate;
        const env = Math.exp(-timeSec / decayCoeff);
        const phase = (timeSec * freq) % 1;
        const tri = 2 * Math.abs(2 * (phase - Math.floor(phase + 0.5))) - 1;
        const sampleVal = pcm[s0 + s] + tri * env * amp;
        pcm[s0 + s] = Math.max(-1.0, Math.min(1.0, sampleVal));
      }
    }
    return buffer;
  }

  function getAuthoritativeProjectTempo() {
    const raw = (state && typeof state.getProjectTempo === 'function')
      ? state.getProjectTempo()
      : Number(state.project && (state.project.tempo ?? state.project.bpm));
    return (Number.isFinite(raw) && raw >= 30 && raw <= 260) ? Math.round(raw) : 120;
  }

  function syncRecordModalTemposFromProject() {
    const bpmStr = String(getAuthoritativeProjectTempo());
    if (syncSynthTempo && document.activeElement !== syncSynthTempo) {
      syncSynthTempo.value = bpmStr;
    }
    if (singleMetronomeTempo && document.activeElement !== singleMetronomeTempo) {
      singleMetronomeTempo.value = bpmStr;
    }
    if (metroTempo && document.activeElement !== metroTempo) {
      metroTempo.value = bpmStr;
    }
  }

  function commitRecordModalTempoInput(inputEl, { normalizeInputValue = false } = {}) {
    if (!inputEl) return getAuthoritativeProjectTempo();
    const raw = Number(inputEl.value);
    if (!normalizeInputValue) {
      // Live typing / spinner arrows: push immediately once value is in valid 30..260 BPM range
      // without mutating inputEl.value mid-keystroke (so typing "1" -> "12" -> "128" works smoothly).
      if (Number.isFinite(raw) && raw >= 30 && raw <= 260) {
        const nextBpm = Math.round(raw);
        state.setProjectTempoAndMeter(nextBpm);
        return nextBpm;
      }
      return getAuthoritativeProjectTempo();
    }
    const clampedBpm = (Number.isFinite(raw) && raw > 0)
      ? Math.max(30, Math.min(260, Math.round(raw)))
      : getAuthoritativeProjectTempo();
    inputEl.value = String(clampedBpm);
    state.setProjectTempoAndMeter(clampedBpm);
    syncRecordModalTemposFromProject();
    return clampedBpm;
  }

  [syncSynthTempo, singleMetronomeTempo, metroTempo].forEach((inp) => {
    if (!inp) return;
    inp.addEventListener('input', () => {
      commitRecordModalTempoInput(inp, { normalizeInputValue: false });
    });
    inp.addEventListener('change', () => {
      commitRecordModalTempoInput(inp, { normalizeInputValue: true });
    });
    inp.addEventListener('blur', () => {
      commitRecordModalTempoInput(inp, { normalizeInputValue: true });
    });
    inp.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        commitRecordModalTempoInput(inp, { normalizeInputValue: true });
        inp.blur();
      }
    });
  });

  function populateSyncGuideTracks() {
    if (!syncGuideTrackSelect) return;
    syncGuideTrackSelect.innerHTML = '<option value="">None</option>';

    const metroTracks = [];
    const otherTracks = [];

    audio.tracks.forEach((track, idx) => {
      const projTrk = state.project?.tracks?.[idx];
      const isMetro = Boolean(
        track.isMetronome ||
        track.isGeneratedMetronome ||
        projTrk?.isMetronome ||
        projTrk?.isGeneratedMetronome
      );
      if (isMetro) {
        metroTracks.push({ track, idx });
      } else {
        otherTracks.push({ track, idx });
      }
    });

    // Metronome* tracks are prioritized at the top of the dropdown
    metroTracks.forEach(({ track, idx }) => {
      const opt = document.createElement('option');
      opt.value = String(idx);
      const trkTempo = track.tempo || state.project?.tracks?.[idx]?.tempo;
      const bpmLabel = trkTempo ? ` (${trkTempo} BPM)` : '';
      opt.textContent = `⏱️ Track ${idx + 1}: ${track.name || 'Metronome'}${bpmLabel}`;
      syncGuideTrackSelect.appendChild(opt);
    });

    // Followed by standard project tracks
    otherTracks.forEach(({ track, idx }) => {
      const opt = document.createElement('option');
      opt.value = String(idx);
      opt.textContent = `Track ${idx + 1}: ${track.name || 'Track'}`;
      syncGuideTrackSelect.appendChild(opt);
    });

    // Auto-select first Metronome* track if present; otherwise first available track; otherwise "None"
    if (metroTracks.length > 0) {
      syncGuideTrackSelect.value = String(metroTracks[0].idx);
    } else if (otherTracks.length > 0) {
      syncGuideTrackSelect.value = String(otherTracks[0].idx);
    } else {
      syncGuideTrackSelect.value = '';
    }

    // Always reflect the authoritative Project Tempo (same BPM shown in Master Controls)
    syncRecordModalTemposFromProject();
    if (!hasOnlyNoneGuideOption()) {
      hideGuideTrackEmptyHintPopup(true);
    }
    syncStartRecordingButtonState();
  }

  if (syncGuideTrackSelect) {
    const interceptEmptyGuideSelect = (e) => {
      if (hasOnlyNoneGuideOption()) {
        e.preventDefault();
        if (typeof syncGuideTrackSelect.focus === 'function') {
          try { syncGuideTrackSelect.focus({ preventScroll: true }); } catch (_) { syncGuideTrackSelect.focus(); }
        }
        showGuideTrackEmptyHintPopup();
      }
    };

    syncGuideTrackSelect.addEventListener('mousedown', interceptEmptyGuideSelect);
    syncGuideTrackSelect.addEventListener('touchstart', interceptEmptyGuideSelect, { passive: false });
    syncGuideTrackSelect.addEventListener('click', interceptEmptyGuideSelect);
    syncGuideTrackSelect.addEventListener('keydown', (e) => {
      if (hasOnlyNoneGuideOption() && (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        showGuideTrackEmptyHintPopup();
      }
    });

    syncGuideTrackSelect.addEventListener('change', () => {
      const gIdx = parseInt(syncGuideTrackSelect.value, 10);
      if (!isNaN(gIdx) && audio.tracks[gIdx]) {
        hideGuideTrackEmptyHintPopup(true);
        const trk = audio.tracks[gIdx];
        const trkTempo = Number(trk.tempo || state.project?.tracks?.[gIdx]?.tempo);
        if (Number.isFinite(trkTempo) && trkTempo >= 30 && trkTempo <= 260) {
          state.setProjectTempoAndMeter(Math.round(trkTempo));
          syncRecordModalTemposFromProject();
        }
      }
      syncStartRecordingButtonState();
    });
  }

  if (syncGuideTrackLabel) {
    syncGuideTrackLabel.addEventListener('click', (e) => {
      if (hasOnlyNoneGuideOption()) {
        e.preventDefault();
        if (syncGuideTrackSelect && typeof syncGuideTrackSelect.focus === 'function') {
          try { syncGuideTrackSelect.focus({ preventScroll: true }); } catch (_) { syncGuideTrackSelect.focus(); }
        }
        showGuideTrackEmptyHintPopup();
      }
    });
  }

  if (startRecBtnWrap) {
    startRecBtnWrap.addEventListener('pointerdown', () => {
      if (
        btnStartRecordingAction &&
        btnStartRecordingAction.disabled &&
        isRecordDialogEngineReady() &&
        !isGuideTrackRequirementMet() &&
        hasOnlyNoneGuideOption()
      ) {
        showGuideTrackEmptyHintPopup();
      }
    });
  }

  document.addEventListener('pointerdown', (e) => {
    if (!guideTrackEmptyHintPopup || guideTrackEmptyHintPopup.hidden) return;
    const target = e.target;
    if (syncGuideTrackRow && typeof syncGuideTrackRow.contains === 'function' && syncGuideTrackRow.contains(target)) return;
    if (startRecBtnWrap && typeof startRecBtnWrap.contains === 'function' && startRecBtnWrap.contains(target)) return;
    hideGuideTrackEmptyHintPopup(true);
  });

  if (record2PassSync) record2PassSync.addEventListener('change', updateRecordModalToggles);
  if (guideModeSynth) guideModeSynth.addEventListener('change', updateRecordModalToggles);
  if (guideModeTrack) guideModeTrack.addEventListener('change', updateRecordModalToggles);
  if (syncMetronomeOn) syncMetronomeOn.addEventListener('change', updateRecordModalToggles);
  if (singleMetronomeOn) singleMetronomeOn.addEventListener('change', updateRecordModalToggles);

  function closeRecordSetupModalCleanly(via = 'close') {
    recDiag('REC_MODAL_CLOSED', { via });
    restorePendingRetakeTargetOnCancel();
    hideGuideTrackEmptyHintPopup(true);
    disarmVuPermBanner();
    invalidateDialogEngineReady();
    disposeReusableEnumeratedStream();
    if (typeof audio.stopDialogSilenceLoop === 'function') {
      audio.stopDialogSilenceLoop();
    }
    stopVUMonitor();
    if (recordSetupModal) {
      recordSetupModal.classList.add('hidden');
      recordSetupModal.style.display = 'none';
    }
    if (typeof audio.setRecordingMonitorCompensation === 'function') {
      audio.setRecordingMonitorCompensation(false);
    }
    audio.isRecordingMode = false;
    audio.setPlaybackAudioSession();
  }

  // Tab Switcher and Metronome Generation Listeners
  if (tabBtnRecord) {
    tabBtnRecord.addEventListener('click', () => {
      switchRecordModalTab('record');
      syncRecordDialogSilencePlayback();
      if (micPermissionState !== 'denied') {
        startVUMonitor();
      }
    });
  }
  if (tabBtnMetronome) {
    tabBtnMetronome.addEventListener('click', () => {
      switchRecordModalTab('metronome');
      syncRecordDialogSilencePlayback();
    });
  }

  if (btnCancelMetronome && recordSetupModal) {
    btnCancelMetronome.addEventListener('click', () => {
      closeRecordSetupModalCleanly('cancel_metronome_btn');
    });
  }

  if (btnGoMetronome) {
    btnGoMetronome.addEventListener('click', () => {
      const trackName = (metroTrackName?.value || '').trim() || getNextAvailableMetronomeName();
      const tempo = commitRecordModalTempoInput(metroTempo, { normalizeInputValue: true });
      const beatsPerMeasure = parseInt(metroBeatsPerMeasure?.value, 10) || 4;
      const durSec = parseDurationToSeconds(metroDuration?.value || '03:00');

      const metroBuffer = generateMetronomeAudioBuffer(tempo, beatsPerMeasure, durSec);

      // Insert at the TOP of the project (index 0) with full metronome metadata
      const trackData = audio.addRecordedTrack(trackName, metroBuffer, 0, '#38bdf8', 0, {
        isMetronome: true,
        tempo,
        beatsPerMeasure
      });
      if (trackData) {
        trackData.tempo = tempo;
        trackData.isMetronome = true;
        trackData.beatsPerMeasure = beatsPerMeasure;
      }

      // Synchronize tempo state everywhere so Master Controls, Record tab, and Track Sync share the identical Project Tempo!
      state.setProjectTempoAndMeter(tempo);
      syncRecordModalTemposFromProject();

      // Re-render project in the background
      timeline.render();
      timeline.renderWaveforms();
      timeline.updateInspectorPane();

      // Refresh Guide Track list, select the newly generated metronome track, and switch back to Audio Record tab (keeping modal open!)
      populateSyncGuideTracks();
      if (guideModeTrack) {
        guideModeTrack.checked = true;
      }
      if (syncGuideTrackSelect) {
        syncGuideTrackSelect.value = '0';
      }
      if (metroTrackName) {
        metroTrackName.value = getNextAvailableMetronomeName();
      }
      resetPreRecTapTest();
      switchRecordModalTab('record');
      syncStartRecordingButtonState();
      syncRecordDialogSilencePlayback();
      if (micPermissionState !== 'denied') {
        startVUMonitor();
      }

      const m = Math.floor(durSec / 60);
      const s = String(Math.floor(durSec % 60)).padStart(2, '0');
      showToast(`Created "${trackName}" (${tempo} BPM, ${m}:${s}) — ready to record!`, 'success', 4000);
    });
  }

  async function refreshAudioInputDevices({ backgroundVerify = false } = {}) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      recDiag('REC_ENUMERATE_UNSUPPORTED', {}, { level: 'warn' });
      return;
    }
    if (activeEnumeratePromise) {
      if (!backgroundVerify && !isBlockingEnumerateInFlight) {
        isBlockingEnumerateInFlight = true;
        syncStartRecordingButtonState();
      }
      return await activeEnumeratePromise;
    }
    isBlockingEnumerateInFlight = !backgroundVerify;
    activeEnumeratePromise = (async () => {
    const enumStart = performance.now();
    let probePermissionDenied = false;
    let heldProbeStream = null;
    try {
      // Ensure iOS audioSession is in play-and-record mode BEFORE enumerating/probing
      audio.isRecordingMode = true;
      audio.setPlayAndRecordAudioSession();

      recDiag('REC_ENUMERATE_START', {
        backgroundVerify,
        ctx: inspectAudioCtx(audio.audioCtx)
      }, {
        stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_ENUMERATE_DEVICES : undefined,
        phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.START : 0
      });

      const prevInputSignature = lastKnownAudioInputSignature;
      let devices = await navigator.mediaDevices.enumerateDevices();
      let audioInputs = devices.filter(d => d.kind === 'audioinput');
      if (audioInputs.length > 0 && audioInputs[0].label) {
        const currentSig = buildAudioInputSignature(devices);
        micPermissionState = 'granted';
        setVUMeterPermissionDeniedUI(false);
        if (
          backgroundVerify &&
          prevInputSignature &&
          currentSig === prevInputSignature &&
          recordDeviceSelect &&
          recordDeviceSelect.options.length > 0 &&
          deviceRawLabelById.size > 0
        ) {
          devicesDirtySinceLastEnumerate = false;
          const verifyDur = Number((performance.now() - enumStart).toFixed(2));
          recDiag('REC_ENUMERATE_WARM_VERIFIED', {
            durationMs: verifyDur,
            unchanged: true,
            inputCount: audioInputs.length
          }, {
            stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_ENUMERATE_DEVICES : undefined,
            phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.END : 1,
            duration: verifyDur,
            extraData: audioInputs.length
          });
          syncRecordDialogMonitorCompensation();
          return { permissionDenied: false, unchanged: true };
        }
        lastKnownAudioInputSignature = currentSig;
      }

      // If device labels are blank, prompt briefly for mic permission.
      // CRITICAL ON iOS/iPadOS + BLUETOOTH: Pass cached built-in mic deviceId if available so Safari opens
      // "iPad Microphone" directly and NEVER negotiates Bluetooth HFP Hands-Free Call Mode on the headset mic!
      if (audioInputs.length > 0 && !audioInputs[0].label) {
        const probeStart = performance.now();
        const useAutoGain = recordAutoGain ? recordAutoGain.checked : false;
        const targetSampleRate = audio.audioCtx ? audio.audioCtx.sampleRate : undefined;
        const cachedBuiltInId = loadCachedBuiltInMicId();
        const probeConstraints = {
          audio: {
            sampleRate: targetSampleRate ? { ideal: targetSampleRate } : undefined,
            channelCount: { ideal: 1 },
            echoCancellation: false,
            autoGainControl: useAutoGain,
            noiseSuppression: false
          }
        };
        if (cachedBuiltInId) {
          probeConstraints.audio.deviceId = { ideal: cachedBuiltInId };
        }
        recDiag('REC_PERMISSION_PROBE_START', {
          cachedBuiltInIdPrefix: cachedBuiltInId ? cachedBuiltInId.slice(0, 12) : null,
          constraints: probeConstraints
        }, {
          stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_PERMISSION_PROBE : undefined,
          phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.START : 0,
          forcePersist: true
        });

        const recoverFromBluetoothHfpProbe = async (probedLabel) => {
          const flags = classifyInputDeviceLabel(probedLabel);
          if (!isIOSorIPad() || flags.isInternal || flags.isUsb) return;
          // An uncached first-time probe grabbed a Bluetooth headset mic (e.g. "💀skeletor"), which switches
          // iPadOS Bluetooth from stereo A2DP into quiet 16kHz HFP Call Mode! Force CoreAudio back to A2DP
          // by briefly leaving 'play-and-record' -> 'playback' while zero mic tracks are open!
          try {
            if (audio.audioCtx && audio.audioCtx.state === 'running') {
              await audio.audioCtx.suspend();
            }
          } catch (_) {}
          if (typeof navigator !== 'undefined' && navigator.audioSession) {
            try { navigator.audioSession.type = 'auto'; } catch (_) {}
            try { navigator.audioSession.type = 'playback'; } catch (_) {}
          }
          await new Promise(r => setTimeout(r, 220));
          if (!isRecordSetupModalOpen() && !isRecording && !isRecordingStarting) {
            audio.setPlaybackAudioSession();
            return;
          }
          audio.setPlayAndRecordAudioSession();
          if (audio.isDialogSilencePlaying && audio.audioCtx && (audio.audioCtx.state === 'suspended' || audio.audioCtx.state === 'interrupted')) {
            audio.audioCtx.resume().catch(() => {});
          }
          recDiag('REC_PERMISSION_PROBE_BT_HFP_RECOVERED', { probedLabel }, { forcePersist: true });
        };

        try {
          if (typeof navigator !== 'undefined' && navigator.audioSession) {
            try { navigator.audioSession.type = 'play-and-record'; } catch (_) {}
          }
          const tempStream = await navigator.mediaDevices.getUserMedia(probeConstraints);
          const probeSpec = inspectMediaStream(tempStream);
          const probedLabel = tempStream.getAudioTracks?.()?.[0]?.label || '';
          const probeFlags = classifyInputDeviceLabel(probedLabel);
          const needsBtRecovery = Boolean(isIOSorIPad() && !probeFlags.isInternal && !probeFlags.isUsb);
          if (needsBtRecovery) {
            tempStream.getTracks().forEach(t => t.stop());
          } else {
            // Keep probe stream alive to hand directly into startVUMonitor() without a 2nd getUserMedia() spin-up!
            heldProbeStream = tempStream;
          }
          const probeDur = Number((performance.now() - probeStart).toFixed(2));
          micPermissionState = 'granted';
          setVUMeterPermissionDeniedUI(false);
          recDiag('REC_PERMISSION_PROBE_OK', { durationMs: probeDur, keptAliveForVu: !needsBtRecovery, stream: probeSpec }, {
            stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_PERMISSION_PROBE : undefined,
            phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.END : 1,
            duration: probeDur
          });
          if (needsBtRecovery) {
            await recoverFromBluetoothHfpProbe(probedLabel);
          }
          devices = await navigator.mediaDevices.enumerateDevices();
          audioInputs = devices.filter(d => d.kind === 'audioinput');
        } catch (e1) {
          if (isMicPermissionDeniedError(e1)) {
            // Single-strike protection: NEVER retry getUserMedia when user or browser denied microphone permission!
            probePermissionDenied = true;
            recDiag('REC_PERMISSION_PROBE_DENIED', {
              durationMs: Number((performance.now() - probeStart).toFixed(2)),
              error: e1 && e1.message ? e1.message : String(e1),
              name: e1 && e1.name ? e1.name : undefined
            }, { level: 'warn', forcePersist: true });
            setVUMeterPermissionDeniedUI(true);
          } else {
            recDiag('REC_PERMISSION_PROBE_RETRY_BASIC', {
              error: e1 && e1.message ? e1.message : String(e1),
              name: e1 && e1.name ? e1.name : undefined,
              constraint: e1 && e1.constraint ? e1.constraint : undefined
            }, { level: 'warn', forcePersist: true });
            try {
              let fallbackStream = null;
              try {
                fallbackStream = await navigator.mediaDevices.getUserMedia({
                  audio: { echoCancellation: false, autoGainControl: false, noiseSuppression: false }
                });
              } catch (eFb1) {
                if (isMicPermissionDeniedError(eFb1)) throw eFb1;
                fallbackStream = await navigator.mediaDevices.getUserMedia({ audio: true });
              }
              const fbSpec = inspectMediaStream(fallbackStream);
              const fbLabel = fallbackStream.getAudioTracks?.()?.[0]?.label || '';
              const fbFlags = classifyInputDeviceLabel(fbLabel);
              const fbNeedsBtRecovery = Boolean(isIOSorIPad() && !fbFlags.isInternal && !fbFlags.isUsb);
              if (fbNeedsBtRecovery) {
                fallbackStream.getTracks().forEach(t => t.stop());
              } else {
                heldProbeStream = fallbackStream;
              }
              const probeDur = Number((performance.now() - probeStart).toFixed(2));
              micPermissionState = 'granted';
              setVUMeterPermissionDeniedUI(false);
              recDiag('REC_PERMISSION_PROBE_FALLBACK_OK', { durationMs: probeDur, keptAliveForVu: !fbNeedsBtRecovery, stream: fbSpec }, {
                stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_PERMISSION_PROBE : undefined,
                phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.END : 1,
                duration: probeDur
              });
              if (fbNeedsBtRecovery) {
                await recoverFromBluetoothHfpProbe(fbLabel);
              }
              devices = await navigator.mediaDevices.enumerateDevices();
              audioInputs = devices.filter(d => d.kind === 'audioinput');
            } catch (e2) {
              console.warn('Mic permission probe failed:', e2);
              if (isMicPermissionDeniedError(e2)) {
                probePermissionDenied = true;
                setVUMeterPermissionDeniedUI(true);
              }
              recDiag('REC_PERMISSION_PROBE_FAILED', {
                error: e2 && e2.message ? e2.message : String(e2),
                name: e2 && e2.name ? e2.name : undefined,
                permissionDenied: probePermissionDenied
              }, { level: 'error', forcePersist: true });
            }
          }
        }
      }

      lastKnownAudioInputSignature = buildAudioInputSignature(devices);
      if (audioInputs.length > 0 && Boolean(audioInputs[0].label)) {
        devicesDirtySinceLastEnumerate = false;
      }
      const audioOutputs = devices.filter(d => d.kind === 'audiooutput');
      lastEnumeratedAudioOutputs = audioOutputs.map(o => (o && o.label ? String(o.label).trim() : '')).filter(Boolean);

      if (recordDeviceSelect) {
        recordDeviceSelect.innerHTML = '';
        deviceRawLabelById.clear();
        if (audioInputs.length === 0) {
          const opt = document.createElement('option');
          opt.value = '';
          opt.textContent = '📱 Built-in Phone Mic (44.1kHz CD Quality)';
          recordDeviceSelect.appendChild(opt);
          deviceRawLabelById.set('', 'Built-in Phone Mic');
          populateChannelSelectOptions({ streamChannels: 1, maxCapChannels: 1, deviceLabel: 'Built-in Phone Mic', preserveValue: true });
          recDiag('REC_ENUMERATE_COMPLETE', {
            durationMs: Number((performance.now() - enumStart).toFixed(2)),
            inputCount: 0,
            outputCount: audioOutputs.length
          }, {
            stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_ENUMERATE_DEVICES : undefined,
            phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.END : 1,
            extraData: 0
          });
        } else {
          // Identify USB Audio Interfaces (including Android Chrome's "USB headset" label for AIR 192|8 & AIR 192|14),
          // Built-in Phone Mic, Wired Headset, and Bluetooth Headset.
          let preferredDeviceId = null;

          const classified = audioInputs.map((dev, idx) => {
            const label = dev.label || `Microphone ${idx + 1}`;
            const flags = classifyInputDeviceLabel(label);
            deviceRawLabelById.set(dev.deviceId, label);
            return { dev, label, ...flags };
          });

          const usbDevice = classified.find(c => c.isUsb);
          const builtIn = classified.find(c => c.isInternal) || classified.find(c => !c.isBt && !c.isUsb) || classified[0];
          if (builtIn && builtIn.isInternal && builtIn.dev && builtIn.dev.deviceId) {
            saveCachedBuiltInMicId(builtIn.dev.deviceId);
          }
          const manualStillPresent = userManuallySelectedDeviceId
            ? classified.find(c => c.dev.deviceId === userManuallySelectedDeviceId)
            : null;

          // Priority: 1) User's manual selection if still connected, 2) Connected USB Audio Interface, 3) Built-in Mic (keeps BT A2DP!)
          const chosen = manualStillPresent || usbDevice || builtIn || classified[0];
          if (chosen) {
            preferredDeviceId = chosen.dev.deviceId;
          }

          classified.forEach((item) => {
            const opt = document.createElement('option');
            opt.value = item.dev.deviceId;

            if (item.isUsb) {
              opt.textContent = `🎛️ ${item.label} (USB Audio Interface)`;
            } else if (item.isWiredHeadset) {
              opt.textContent = `🎙️ ${item.label} (Wired Headset)`;
            } else if (item.isInternal || (!usbDevice && builtIn && item.dev.deviceId === builtIn.dev.deviceId && !item.isBt)) {
              opt.textContent = `📱 ${item.label || 'Built-in Phone Mic'} (44.1kHz CD Quality — Recommended)`;
            } else if (item.isBt) {
              opt.textContent = `🎧 ${item.label} (16kHz Bluetooth Voice Mode)`;
            } else {
              opt.textContent = `🎤 ${item.label}`;
            }

            recordDeviceSelect.appendChild(opt);
          });

          if (preferredDeviceId) {
            recordDeviceSelect.value = preferredDeviceId;
          }

          // Refresh Auto Gain default based on selected device (OFF for USB interfaces & Android, ON for built-in iOS mic)
          initAutoGainDefault();

          const selRawLabel = getSelectedDeviceRawLabel();
          const selFlags = classifyInputDeviceLabel(selRawLabel);
          const savedPref = loadChannelSelectionPref(selRawLabel);
          const prefNeeded = savedPref ? parseChannelSelection(savedPref).neededChannels : 1;
          const vuStillLiveOnChosen = Boolean(
            vuStream &&
            vuStream.active &&
            vuStream.getAudioTracks &&
            vuStream.getAudioTracks().length > 0 &&
            vuStream.getAudioTracks()[0].readyState === 'live' &&
            (!preferredDeviceId ||
              !(vuStream.getAudioTracks()[0].getSettings?.()?.deviceId) ||
              vuStream.getAudioTracks()[0].getSettings().deviceId === preferredDeviceId)
          );
          const preservedStreamCh = vuStillLiveOnChosen ? getStreamActualChannels(vuStream) : 1;
          const preservedMaxCapCh = vuStillLiveOnChosen
            ? Math.max(preservedStreamCh, getStreamMaxCapChannels(vuStream, selRawLabel), selFlags.isUsb ? Math.max(2, prefNeeded) : 1)
            : (selFlags.isUsb ? Math.max(2, prefNeeded) : 1);
          populateChannelSelectOptions({
            streamChannels: preservedStreamCh,
            maxCapChannels: preservedMaxCapCh,
            deviceLabel: selRawLabel,
            preserveValue: true
          });
          if (typeof updateRecordHeadphoneAssistant === 'function') {
            updateRecordHeadphoneAssistant();
          }
          if (typeof syncRecordAdvancedDrawerForDevice === 'function') {
            syncRecordAdvancedDrawerForDevice(selFlags, preservedMaxCapCh);
          }

          const enumDur = Number((performance.now() - enumStart).toFixed(2));
          recDiag('REC_ENUMERATE_COMPLETE', {
            durationMs: enumDur,
            inputCount: classified.length,
            outputCount: audioOutputs.length,
            inputs: classified.map(c => ({
              label: c.label,
              idPrefix: c.dev.deviceId ? String(c.dev.deviceId).slice(0, 12) : '',
              groupPrefix: c.dev.groupId ? String(c.dev.groupId).slice(0, 10) : '',
              isUsb: c.isUsb,
              isWiredHeadset: c.isWiredHeadset,
              isBt: c.isBt,
              isInternal: c.isInternal
            })),
            outputs: audioOutputs.map(o => ({
              label: o.label || '(unlabeled)',
              idPrefix: o.deviceId ? String(o.deviceId).slice(0, 12) : ''
            })),
            autoSelectedLabel: chosen ? chosen.label : null,
            autoSelectedIsUsb: chosen ? chosen.isUsb : false,
            autoSelectedIdPrefix: preferredDeviceId ? String(preferredDeviceId).slice(0, 12) : null
          }, {
            stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_ENUMERATE_DEVICES : undefined,
            phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.END : 1,
            duration: enumDur,
            extraData: classified.length,
            forcePersist: true
          });
        }
      }
      // Hand off heldProbeStream to startVUMonitor() if modal is still open and device matches (saves a full 2nd getUserMedia cycle)
      if (heldProbeStream) {
        const selectedIdNow = recordDeviceSelect ? recordDeviceSelect.value : '';
        const heldTrack = heldProbeStream.getAudioTracks?.()?.[0];
        const heldDevId = heldTrack?.getSettings?.()?.deviceId || '';
        const canAdopt = (
          isRecordSetupModalOpen() &&
          heldProbeStream.active &&
          heldTrack &&
          heldTrack.readyState === 'live' &&
          (!selectedIdNow || !heldDevId || heldDevId === selectedIdNow || audioInputs.length <= 1)
        );
        if (canAdopt) {
          disposeReusableEnumeratedStream();
          reusableEnumeratedStream = heldProbeStream;
          heldProbeStream = null;
        } else {
          try { heldProbeStream.getTracks().forEach(t => t.stop()); } catch (_) {}
          heldProbeStream = null;
        }
      }
      syncRecordDialogMonitorCompensation();
      return { permissionDenied: probePermissionDenied, unchanged: false };
    } catch (err) {
      if (heldProbeStream) {
        try { heldProbeStream.getTracks().forEach(t => t.stop()); } catch (_) {}
        heldProbeStream = null;
      }
      console.warn('Failed to enumerate audio devices:', err);
      recDiag('REC_ENUMERATE_ERROR', {
        error: err && err.message ? err.message : String(err)
      }, { level: 'error', forcePersist: true });
      return { permissionDenied: probePermissionDenied, unchanged: false };
    } finally {
      activeEnumeratePromise = null;
      isBlockingEnumerateInFlight = false;
      syncStartRecordingButtonState();
    }
    })();
    return await activeEnumeratePromise;
  }

  // --- Real-Time VU Meter, Pre-Recording Peak Check & Superimposed Sensitivity Slider ---
  const PEAK_SENS_STORAGE_KEY = 'nanodaw_peak_sens_db_v1';
  const VU_MIN_DB = -54;
  const SENS_MIN_DB = -50;
  const SENS_MAX_DB = -3;

  let peakSensDb = -24; // Default -24 dBFS (0.0631 linear): detects AIR taps down to ~12% amplitude while rejecting -32 dB room/handling bumps
  try {
    const savedSens = Number(localStorage.getItem(PEAK_SENS_STORAGE_KEY));
    if (Number.isFinite(savedSens) && savedSens >= SENS_MIN_DB && savedSens <= SENS_MAX_DB) {
      peakSensDb = Math.round(savedSens);
    }
  } catch (_) {}

  const MAX_PEAK_TRIANGLES = 10;
  const PEAK_TRIANGLE_FADE_START_SLOT = 5; // 6th triangle (0-indexed slot 5) begins fading toward 0 at the 11th (slot 10)
  const PEAK_TRIANGLE_IDLE_MS = 6000;
  let vuTapTestCount = 0;
  let vuFlashTimerId = null;
  let vuTriangleIdleTimerId = null;
  let vuTriangleFadeEpoch = 0;
  let activePeakTriangles = [];

  function isPeakSyncConfigured() {
    return Boolean(record2PassSync && record2PassSync.checked);
  }

  function getPeakThresholdLinear() {
    return Math.pow(10, peakSensDb / 20);
  }

  function getPeakOnsetRatio() {
    // Lower threshold (more eager) -> 1.45x ambient floor; higher threshold (less eager) -> 2.00x ambient floor
    const norm = (peakSensDb - SENS_MIN_DB) / (SENS_MAX_DB - SENS_MIN_DB);
    return 1.45 + Math.max(0, Math.min(1, norm)) * 0.55;
  }

  function getPeakSensitivityPercent() {
    // -50 dB = 100% sensitivity (most eager), -3 dB = 0% sensitivity (least eager), -24 dB = 55%
    return Math.round(((SENS_MAX_DB - peakSensDb) / (SENS_MAX_DB - SENS_MIN_DB)) * 100);
  }

  function updateVUMeterModeLayout() {
    const sel = parseChannelSelection(recordChannelSelect ? recordChannelSelect.value : 'mono:0');
    const isStereo = sel.mode === 'stereo';
    const vuContainer = document.getElementById('recordVUMeterContainer');
    const trackR = document.getElementById('recordVUMeterTrackR');
    const modeLabel = document.getElementById('recordVUModeLabel');
    if (vuContainer) {
      vuContainer.classList.toggle('stereo-active', isStereo);
    }
    if (trackR) {
      trackR.style.display = isStereo ? 'flex' : 'none';
    }
    if (modeLabel) {
      modeLabel.textContent = isStereo ? 'L · R' : 'VU';
    }
  }

  function updatePeakSensitivityUI() {
    const syncActive = isPeakSyncConfigured();
    const vuContainer = document.getElementById('recordVUMeterContainer');
    const peakRow = document.getElementById('vuPeakRow');
    const peakBadge = document.getElementById('recordVUPeakBadge');
    const trailEl = document.getElementById('vuPeakTriangleTrail');
    const sensZoneFill = document.getElementById('vuSensZoneFill');
    const sensZoneFillR = document.getElementById('vuSensZoneFillR');
    const sensOverlay = document.getElementById('peakSensitivityOverlay');
    const sensLine = document.getElementById('vuSensThresholdLine');
    const sensSlider = document.getElementById('peakSensitivitySlider');
    const sensReadoutWrap = document.getElementById('vuSensReadoutWrap');
    const sensReadout = document.getElementById('recordVUSensReadout');

    const pctFromBottom = Math.max(0, Math.min(100, ((peakSensDb - VU_MIN_DB) / -VU_MIN_DB) * 100));
    const sensPct = getPeakSensitivityPercent();

    updateVUMeterModeLayout();
    if (vuContainer) {
      vuContainer.classList.toggle('sync-active', syncActive);
    }
    if (peakRow) peakRow.style.display = syncActive ? 'flex' : 'none';
    if (peakBadge) peakBadge.style.display = syncActive ? 'inline-block' : 'none';
    if (trailEl) trailEl.style.display = syncActive ? 'block' : 'none';
    if (!syncActive && activePeakTriangles.length > 0) {
      resetPreRecTapTest();
    }
    if (sensZoneFill) {
      sensZoneFill.style.display = syncActive ? 'block' : 'none';
      sensZoneFill.style.bottom = `${pctFromBottom.toFixed(1)}%`;
    }
    if (sensZoneFillR) {
      sensZoneFillR.style.display = syncActive ? 'block' : 'none';
      sensZoneFillR.style.bottom = `${pctFromBottom.toFixed(1)}%`;
    }
    if (sensOverlay) {
      sensOverlay.style.display = syncActive ? 'block' : 'none';
    }
    if (sensLine) {
      sensLine.style.bottom = `${pctFromBottom.toFixed(1)}%`;
    }
    if (sensSlider) {
      sensSlider.value = String(peakSensDb);
      sensSlider.setAttribute('aria-valuetext', `${peakSensDb} dB threshold (${sensPct}% sensitivity)`);
    }
    if (sensReadoutWrap) {
      sensReadoutWrap.style.display = syncActive ? 'flex' : 'none';
    }
    if (!syncActive && typeof hideThresholdDragLabel === 'function') {
      hideThresholdDragLabel(true);
    }
    if (sensReadout) {
      sensReadout.style.display = syncActive ? 'block' : 'none';
      sensReadout.textContent = `${peakSensDb}dB`;
    }

    if (recWorkletNode) {
      try {
        recWorkletNode.port.postMessage({
          type: 'set_config',
          transientThreshold: getPeakThresholdLinear(),
          onsetRatio: getPeakOnsetRatio()
        });
      } catch (_) {}
    }
  }

  function setPeakSensitivityDb(rawDb) {
    if (!Number.isFinite(rawDb)) return;
    const clamped = Math.max(SENS_MIN_DB, Math.min(SENS_MAX_DB, Math.round(rawDb)));
    if (clamped === peakSensDb) {
      updatePeakSensitivityUI();
      return;
    }
    peakSensDb = clamped;
    clearPeakTrianglesImmediate();
    try {
      localStorage.setItem(PEAK_SENS_STORAGE_KEY, String(peakSensDb));
    } catch (_) {}
    updatePeakSensitivityUI();
  }

  function getPeakTriangleSlotAlpha(slotIdx) {
    if (slotIdx < PEAK_TRIANGLE_FADE_START_SLOT) return 1;
    const fadeSpan = (MAX_PEAK_TRIANGLES - PEAK_TRIANGLE_FADE_START_SLOT) + 1; // 6 equal steps: 5/6, 4/6, 3/6, 2/6, 1/6, 0
    const remaining = (MAX_PEAK_TRIANGLES - slotIdx) / fadeSpan;
    return Math.max(0, Math.min(1, remaining));
  }

  function getSyncColorCycleLength() {
    const n = syncTrackNumBeats ? parseInt(syncTrackNumBeats.value, 10) : 4;
    if (!Number.isFinite(n) || n < 1) return 4;
    return Math.min(16, Math.max(1, n));
  }

  // Generate N highly distinct shades sweeping from vivid yellow-lime through chartreuse & neon emerald to deep jade-green
  function getPeakTriangleGreenShade(stepIdx, cycleLen) {
    if (cycleLen <= 1) {
      return 'hsl(118 94% 54%)';
    }
    if (cycleLen === 2) {
      return ((((stepIdx % 2) + 2) % 2) === 0)
        ? 'hsl(58 98% 61%)'   // Bright yellow-lime
        : 'hsl(152 90% 42%)'; // Rich emerald-green
    }
    const t = (((stepIdx % cycleLen) + cycleLen) % cycleLen) / (cycleLen - 1);
    const hue = Math.round(54 + t * 120);   // 54° (bright yellow-lime) -> 94° (chartreuse) -> 134° (emerald) -> 174° (deep jade-green)
    const sat = Math.round(98 - t * 10);    // 98% -> 88%
    const light = Math.round(63 - t * 25);  // 63% -> 38% (all high contrast on dark VU strip)
    return `hsl(${hue} ${sat}% ${light}%)`;
  }

  function createPeakTriangleElement(beatSeqIdx, cycleLen) {
    const el = document.createElement('span');
    el.className = 'vu-peak-tri';
    el.dataset.peakSeq = String(beatSeqIdx);
    el.style.setProperty('--tri-color', getPeakTriangleGreenShade(beatSeqIdx, cycleLen));
    el.style.setProperty('--tri-slot', '0');
    el.style.setProperty('--tri-alpha', '1');
    el.innerHTML = '<svg viewBox="0 0 11 9" width="11" height="9" aria-hidden="true" focusable="false"><polygon points="0.8,4.5 10.2,0.7 10.2,8.3" fill="currentColor" stroke="rgba(2, 44, 34, 0.85)" stroke-width="0.85" stroke-linejoin="round"/></svg>';
    return el;
  }

  function refreshPeakTriangleShades() {
    const cycleLen = getSyncColorCycleLength();
    for (let i = 0; i < activePeakTriangles.length; i++) {
      const el = activePeakTriangles[i];
      const seq = parseInt(el.dataset.peakSeq, 10) || 0;
      el.style.setProperty('--tri-color', getPeakTriangleGreenShade(seq, cycleLen));
    }
  }

  function clearPeakTrianglesImmediate() {
    vuTapTestCount = 0;
    vuTriangleFadeEpoch++;
    if (vuTriangleIdleTimerId) {
      clearTimeout(vuTriangleIdleTimerId);
      vuTriangleIdleTimerId = null;
    }
    activePeakTriangles = [];
    const trailEl = document.getElementById('vuPeakTriangleTrail');
    if (trailEl) {
      trailEl.removeAttribute('data-closing');
      trailEl.innerHTML = '';
    }
  }

  async function removeOverflowTriangle(el) {
    if (!el || !el.isConnected) return;
    el.setAttribute('data-closing', '');
    const anims = typeof el.getAnimations === 'function' ? el.getAnimations() : [];
    if (anims.length > 0) {
      await Promise.race([
        Promise.allSettled(anims.map(a => a.finished)),
        new Promise(r => setTimeout(r, 350))
      ]);
    }
    if (el.isConnected) el.remove();
  }

  async function fadeOutAllPeakTriangles() {
    vuTriangleIdleTimerId = null;
    const trailEl = document.getElementById('vuPeakTriangleTrail');
    if (!trailEl || activePeakTriangles.length === 0) {
      vuTapTestCount = 0;
      return;
    }
    const myEpoch = ++vuTriangleFadeEpoch;
    trailEl.setAttribute('data-closing', '');
    const anims = activePeakTriangles.flatMap(el => (typeof el.getAnimations === 'function' ? el.getAnimations() : []));
    if (anims.length > 0) {
      await Promise.race([
        Promise.allSettled(anims.map(a => a.finished)),
        new Promise(r => setTimeout(r, 600))
      ]);
    }
    if (myEpoch === vuTriangleFadeEpoch) {
      trailEl.removeAttribute('data-closing');
      trailEl.innerHTML = '';
      activePeakTriangles = [];
      vuTapTestCount = 0;
    }
  }

  function resetPreRecTapTest() {
    clearPeakTrianglesImmediate();
    if (vuFlashTimerId) {
      clearTimeout(vuFlashTimerId);
      vuFlashTimerId = null;
    }
    const vuContainer = document.getElementById('recordVUMeterContainer');
    const peakBadge = document.getElementById('recordVUPeakBadge');
    const sensLine = document.getElementById('vuSensThresholdLine');
    if (vuContainer) vuContainer.classList.remove('peak-hit');
    if (peakBadge) peakBadge.classList.remove('detected');
    if (sensLine) sensLine.classList.remove('detected');
    const vuHintEl = document.getElementById('vuTapTestHint');
    if (vuHintEl) {
      vuHintEl.classList.remove('is-verified');
      vuHintEl.innerHTML = '<span>&#128079; Tap near your mic now to verify the <strong>PEAK</strong> badge flashes on the right &rarr;</span>';
    }
    hideThresholdDragLabel(true);
  }

  function flashPreRecPeakDetected() {
    const vuHintEl = document.getElementById('vuTapTestHint');
    if (vuHintEl && !vuHintEl.classList.contains('is-verified')) {
      vuHintEl.classList.add('is-verified');
      vuHintEl.innerHTML = '<span>&#10003; <strong>PEAK</strong> trigger verified! Your mic &amp; tap sensitivity are ready.</span>';
    }
    const trailEl = document.getElementById('vuPeakTriangleTrail');
    if (trailEl && trailEl.hasAttribute('data-closing')) {
      vuTriangleFadeEpoch++;
      trailEl.removeAttribute('data-closing');
      trailEl.innerHTML = '';
      activePeakTriangles = [];
      vuTapTestCount = 0;
    }

    const beatSeqIdx = vuTapTestCount;
    vuTapTestCount++;
    const cycleLen = getSyncColorCycleLength();

    if (trailEl) {
      // Scroll existing triangles down by 1 row and taper alpha from the 6th triangle (slot 5) onwards
      for (let i = 0; i < activePeakTriangles.length; i++) {
        const nextSlot = i + 1;
        activePeakTriangles[i].style.setProperty('--tri-slot', String(nextSlot));
        activePeakTriangles[i].style.setProperty('--tri-alpha', getPeakTriangleSlotAlpha(nextSlot).toFixed(4));
      }

      // Insert new left-pointing triangle at row 0 directly to the left of [PEAK]
      const triEl = createPeakTriangleElement(beatSeqIdx, cycleLen);
      trailEl.prepend(triEl);
      activePeakTriangles.unshift(triEl);

      // Cap at maximum of 10 triangles
      while (activePeakTriangles.length > MAX_PEAK_TRIANGLES) {
        const oldest = activePeakTriangles.pop();
        removeOverflowTriangle(oldest);
      }
    }

    // Fade out & clear all triangles if no peaks are detected for 6 seconds
    if (vuTriangleIdleTimerId) {
      clearTimeout(vuTriangleIdleTimerId);
    }
    vuTriangleIdleTimerId = setTimeout(fadeOutAllPeakTriangles, PEAK_TRIANGLE_IDLE_MS);

    const vuContainer = document.getElementById('recordVUMeterContainer');
    const peakBadge = document.getElementById('recordVUPeakBadge');
    const sensLine = document.getElementById('vuSensThresholdLine');

    if (vuContainer) vuContainer.classList.add('peak-hit');
    if (peakBadge) peakBadge.classList.add('detected');
    if (sensLine) sensLine.classList.add('detected');

    if (vuFlashTimerId) clearTimeout(vuFlashTimerId);
    vuFlashTimerId = setTimeout(() => {
      if (vuContainer) vuContainer.classList.remove('peak-hit');
      if (peakBadge) peakBadge.classList.remove('detected');
      if (sensLine) sensLine.classList.remove('detected');
      vuFlashTimerId = null;
    }, 260);
  }

  function showThresholdDragLabel() {
    const labelEl = document.getElementById('vuThresholdDragLabel');
    const readoutEl = document.getElementById('recordVUSensReadout');
    if (readoutEl) readoutEl.classList.add('dragging');
    if (!labelEl) return;
    labelEl.removeAttribute('data-closing');
    labelEl.hidden = false;
  }

  async function hideThresholdDragLabel(immediate = false) {
    const labelEl = document.getElementById('vuThresholdDragLabel');
    const readoutEl = document.getElementById('recordVUSensReadout');
    if (readoutEl) readoutEl.classList.remove('dragging');
    if (!labelEl || labelEl.hidden) return;
    if (immediate) {
      labelEl.removeAttribute('data-closing');
      labelEl.hidden = true;
      return;
    }
    if (canTransitionDisplay()) {
      labelEl.hidden = true;
    } else {
      labelEl.setAttribute('data-closing', '');
    }
    const anims = typeof labelEl.getAnimations === 'function' ? labelEl.getAnimations() : [];
    if (anims.length > 0) {
      await Promise.race([
        Promise.allSettled(anims.map(a => a.finished)),
        new Promise(r => setTimeout(r, 400))
      ]);
    }
    if (labelEl.hasAttribute('data-closing')) {
      labelEl.removeAttribute('data-closing');
      labelEl.hidden = true;
    }
  }

  // Wire superimposed Peak Detection Sensitivity Slider (pointer drag + keyboard accessible range)
  (function initPeakSensitivityControls() {
    const sensOverlay = document.getElementById('peakSensitivityOverlay');
    const sensSlider = document.getElementById('peakSensitivitySlider');
    const stackWrap = document.getElementById('vuMeterStackWrap');
    let isPointerDraggingSens = false;

    function updateFromClientY(clientY) {
      const refEl = stackWrap || sensOverlay;
      if (!refEl) return;
      const rect = refEl.getBoundingClientRect();
      if (!rect || rect.height <= 0) return;
      const fracFromBottom = 1 - ((clientY - rect.top) / rect.height);
      const rawDb = VU_MIN_DB + Math.max(0, Math.min(1, fracFromBottom)) * (-VU_MIN_DB);
      setPeakSensitivityDb(rawDb);
    }

    if (sensOverlay) {
      sensOverlay.addEventListener('pointerdown', (e) => {
        if (!isPeakSyncConfigured()) return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        isPointerDraggingSens = true;
        e.preventDefault();
        try { sensOverlay.setPointerCapture(e.pointerId); } catch (_) {}
        if (sensSlider) {
          try { sensSlider.focus({ preventScroll: true }); } catch (_) {}
        }
        clearPeakTrianglesImmediate();
        showThresholdDragLabel();
        updateFromClientY(e.clientY);
      });

      sensOverlay.addEventListener('pointermove', (e) => {
        if (!isPointerDraggingSens) return;
        e.preventDefault();
        updateFromClientY(e.clientY);
      });

      const endDrag = () => {
        if (isPointerDraggingSens) {
          isPointerDraggingSens = false;
          hideThresholdDragLabel(false);
          recDiag('REC_PEAK_SENS_ADJUSTED', {
            peakSensDb,
            thresholdLinear: Number(getPeakThresholdLinear().toFixed(5)),
            sensitivityPct: getPeakSensitivityPercent()
          });
        }
      };
      sensOverlay.addEventListener('pointerup', endDrag);
      sensOverlay.addEventListener('pointercancel', endDrag);
      sensOverlay.addEventListener('lostpointercapture', endDrag);
      window.addEventListener('pointerup', endDrag);
      window.addEventListener('blur', endDrag);
    }

    if (sensSlider) {
      sensSlider.addEventListener('input', () => {
        if (!isPointerDraggingSens) {
          setPeakSensitivityDb(Number(sensSlider.value));
        }
      });
      sensSlider.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
          e.preventDefault();
          clearPeakTrianglesImmediate();
          showThresholdDragLabel();
          setPeakSensitivityDb(peakSensDb + 1);
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
          e.preventDefault();
          clearPeakTrianglesImmediate();
          showThresholdDragLabel();
          setPeakSensitivityDb(peakSensDb - 1);
        } else if (e.key === 'Home') {
          e.preventDefault();
          clearPeakTrianglesImmediate();
          showThresholdDragLabel();
          setPeakSensitivityDb(SENS_MIN_DB);
        } else if (e.key === 'End') {
          e.preventDefault();
          clearPeakTrianglesImmediate();
          showThresholdDragLabel();
          setPeakSensitivityDb(SENS_MAX_DB);
        }
      });
      sensSlider.addEventListener('keyup', () => {
        if (!isPointerDraggingSens) {
          hideThresholdDragLabel(false);
        }
      });
      sensSlider.addEventListener('blur', () => {
        if (!isPointerDraggingSens) {
          hideThresholdDragLabel(false);
        }
      });
    }

    updatePeakSensitivityUI();
  })();

  let vuAnimId = null;
  let vuPeakHold = 0;
  let vuPeakHoldTime = 0;
  let vuPeakHoldR = 0;
  let vuPeakHoldTimeR = 0;
  let vuClipTime = 0;
  let vuFastEnv = 0;
  let vuFastEnvR = 0;
  let vuAmbientFloor = 0.003;
  let vuLastTransientMs = 0;
  let vuLastCtxTime = 0;
  let vuHintLastUpdateMs = 0;
  const VU_FFT_SIZE = 2048;
  const vuChannelBuffers = [new Float32Array(VU_FFT_SIZE), new Float32Array(VU_FFT_SIZE)];
  const vuChannelEnvs = new Float32Array(16);
  const vuMonoScratch = new Float32Array(VU_FFT_SIZE);

  function ensureVuChannelBuffers(count) {
    const target = Math.min(16, Math.max(2, count | 0));
    while (vuChannelBuffers.length < target) {
      vuChannelBuffers.push(new Float32Array(VU_FFT_SIZE));
    }
  }

  function getStreamActualChannels(stream) {
    if (!stream || !stream.getAudioTracks) return 1;
    const trk = stream.getAudioTracks()[0];
    if (!trk) return 1;
    try {
      if (typeof trk.getSettings === 'function') {
        const s = trk.getSettings();
        if (s && typeof s.channelCount === 'number' && s.channelCount >= 1) {
          return s.channelCount | 0;
        }
      }
    } catch (_) {}
    return 1;
  }

  function getStreamMaxCapChannels(stream, deviceLabel = '') {
    let maxCap = getStreamActualChannels(stream);
    if (stream && stream.getAudioTracks && stream.getAudioTracks()[0]) {
      const trk = stream.getAudioTracks()[0];
      try {
        if (typeof trk.getCapabilities === 'function') {
          const caps = trk.getCapabilities();
          if (caps && caps.channelCount && typeof caps.channelCount.max === 'number' && caps.channelCount.max > maxCap) {
            maxCap = caps.channelCount.max | 0;
          }
        }
      } catch (_) {}
    }
    // On iOS Safari, if a USB interface (e.g. AIR 192|8 or AIR 192|14) was probed at 1ch and WebKit omits channelCount.max,
    // expose at least 2 channels (or 4 for 192|14) so the user can select Input 2 / Stereo 1/2 / Stereo 3/4!
    if (maxCap < 2) {
      const flags = classifyInputDeviceLabel(deviceLabel);
      if (flags.isUsb) {
        maxCap = /192\s*\|\s*14|\b14\b|umc404|umc1820|18i|8pre|4\s*ch/i.test(deviceLabel) ? 4 : 2;
      }
    }
    return Math.min(16, Math.max(1, maxCap));
  }

  function computeTargetIdealChannelCount(deviceLabel, useAutoGain, channelSel) {
    const flags = classifyInputDeviceLabel(deviceLabel);
    if (useAutoGain || flags.isBt) return 1;
    const needed = (channelSel && channelSel.neededChannels) ? channelSel.neededChannels : 1;
    if (isIOSorIPad() || flags.isInternal || flags.isWiredHeadset) {
      // Built-in phone/tablet mics & wired TRRS headsets on both iOS and Android: request clean native 1ch mono
      // unless user explicitly selected stereo/multi-ch (avoids Android AudioFlinger synthetic stereo upmixing/resampling!)
      return needed > 1 ? needed : 1;
    }
    // USB Audio Interfaces (AIR 192|8, AIR 192|14, "USB headset") -> ideal: 8; desktop external line-in -> ideal: 2+
    return flags.isUsb ? Math.max(8, needed) : Math.max(2, needed);
  }

  async function acquireMultiChannelMicStream({ deviceId = '', deviceLabel = '', useAutoGain = false, channelSel = null, targetSampleRate = undefined, exactDevice = false, diagPrefix = 'REC_GUM' } = {}) {
    const idealCh = computeTargetIdealChannelCount(deviceLabel, useAutoGain, channelSel);
    const gumStart = performance.now();

    const attempt1 = {
      audio: {
        sampleRate: targetSampleRate ? { ideal: targetSampleRate } : undefined,
        channelCount: { ideal: idealCh },
        echoCancellation: false,
        autoGainControl: Boolean(useAutoGain),
        noiseSuppression: false
      }
    };
    if (deviceId) {
      attempt1.audio.deviceId = exactDevice ? { exact: deviceId } : { ideal: deviceId };
    }

    recDiag(`${diagPrefix}_ATTEMPT_1_START`, {
      deviceLabel,
      idealChannels: idealCh,
      constraints: attempt1
    }, {
      stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_GUM_REQUEST : undefined,
      phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.START : 0,
      forcePersist: true
    });

    try {
      const s1 = await navigator.mediaDevices.getUserMedia(attempt1);
      const gumDur = Number((performance.now() - gumStart).toFixed(2));
      recDiag(`${diagPrefix}_ATTEMPT_1_OK`, {
        durationMs: gumDur,
        idealChannels: idealCh,
        stream: inspectMediaStream(s1)
      }, {
        stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_GUM_REQUEST : undefined,
        phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.END : 1,
        duration: gumDur,
        forcePersist: true
      });
      return s1;
    } catch (e1) {
      recDiag(`${diagPrefix}_ATTEMPT_1_FAILED`, {
        name: e1 && e1.name ? e1.name : undefined,
        message: e1 && e1.message ? e1.message : String(e1),
        constraint: e1 && e1.constraint ? e1.constraint : undefined
      }, { level: 'warn', forcePersist: true });

      // Never run constraint fallbacks on permission denial or when zero hardware exists on non-exact queries
      // (if exactDevice was true and that specific device was unplugged, allow Attempt 2 with ideal fallback).
      if (isMicPermissionDeniedError(e1) || (!exactDevice && e1 && (e1.name === 'NotFoundError' || e1.name === 'DevicesNotFoundError'))) {
        throw e1;
      }

      try {
        const fbCh = idealCh > 2 ? 2 : 1;
        const attempt2 = {
          audio: {
            sampleRate: targetSampleRate ? { ideal: targetSampleRate } : undefined,
            channelCount: { ideal: fbCh },
            echoCancellation: false,
            autoGainControl: Boolean(useAutoGain),
            noiseSuppression: false
          }
        };
        if (deviceId) {
          attempt2.audio.deviceId = { ideal: deviceId };
        }
        recDiag(`${diagPrefix}_ATTEMPT_2_START`, { constraints: attempt2 }, { forcePersist: true });
        const s2 = await navigator.mediaDevices.getUserMedia(attempt2);
        const gumDur = Number((performance.now() - gumStart).toFixed(2));
        recDiag(`${diagPrefix}_ATTEMPT_2_OK`, {
          durationMs: gumDur,
          stream: inspectMediaStream(s2)
        }, {
          stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_GUM_REQUEST : undefined,
          phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.END : 1,
          duration: gumDur,
          forcePersist: true
        });
        return s2;
      } catch (e2) {
        recDiag(`${diagPrefix}_ATTEMPT_2_FAILED`, {
          name: e2 && e2.name ? e2.name : undefined,
          message: e2 && e2.message ? e2.message : String(e2),
          constraint: e2 && e2.constraint ? e2.constraint : undefined
        }, { level: 'warn', forcePersist: true });
        if (isMicPermissionDeniedError(e2) || (e2 && (e2.name === 'NotFoundError' || e2.name === 'DevicesNotFoundError'))) {
          throw e2;
        }
        const attempt3NoDsp = {
          audio: {
            echoCancellation: false,
            autoGainControl: Boolean(useAutoGain),
            noiseSuppression: false
          }
        };
        recDiag(`${diagPrefix}_ATTEMPT_3_START`, { constraints: attempt3NoDsp }, { forcePersist: true });
        let s3 = null;
        try {
          s3 = await navigator.mediaDevices.getUserMedia(attempt3NoDsp);
        } catch (e3) {
          if (isMicPermissionDeniedError(e3) || (e3 && (e3.name === 'NotFoundError' || e3.name === 'DevicesNotFoundError'))) {
            throw e3;
          }
          s3 = await navigator.mediaDevices.getUserMedia({ audio: true });
        }
        const gumDur = Number((performance.now() - gumStart).toFixed(2));
        recDiag(`${diagPrefix}_ATTEMPT_3_OK`, {
          durationMs: gumDur,
          stream: inspectMediaStream(s3)
        }, {
          stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_GUM_REQUEST : undefined,
          phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.END : 1,
          duration: gumDur,
          forcePersist: true
        });
        return s3;
      }
    }
  }

  function verifyAcquiredStreamDevice(stream, requestedDeviceId = '', requestedLabel = '') {
    if (!stream || !stream.getAudioTracks) return { matched: true, actualDeviceId: '', actualLabel: '' };
    const trk = stream.getAudioTracks()[0];
    if (!trk) return { matched: true, actualDeviceId: '', actualLabel: '' };
    const settings = typeof trk.getSettings === 'function' ? (trk.getSettings() || {}) : {};
    const actualDeviceId = settings.deviceId || '';
    const actualLabel = trk.label || deviceRawLabelById.get(actualDeviceId) || 'Default Microphone';
    if (
      requestedDeviceId &&
      actualDeviceId &&
      requestedDeviceId !== 'default' &&
      actualDeviceId !== 'default' &&
      actualDeviceId !== requestedDeviceId
    ) {
      recDiag('REC_GUM_DEVICE_FALLBACK_MISMATCH', {
        requestedIdPrefix: String(requestedDeviceId).slice(0, 12),
        actualIdPrefix: String(actualDeviceId).slice(0, 12),
        requestedLabel,
        actualLabel
      }, { level: 'warn', forcePersist: true });
      if (recordDeviceSelect && Array.from(recordDeviceSelect.options).some(o => o.value === actualDeviceId)) {
        recordDeviceSelect.value = actualDeviceId;
      }
      showToast(`⚠️ Selected input unavailable — switched to "${actualLabel}".`, 'warning', 5000);
      return { matched: false, actualDeviceId, actualLabel };
    }
    return { matched: true, actualDeviceId, actualLabel };
  }

  function disarmVuPermBanner() {
    if (vuPermDisarmTimerId) {
      clearTimeout(vuPermDisarmTimerId);
      vuPermDisarmTimerId = null;
    }
    vuPermArmed = false;
    vuPermHardBlockedShown = false;
    const vuContainer = document.getElementById('recordVUMeterContainer');
    if (vuContainer) {
      vuContainer.classList.remove('perm-armed');
    }
    if (btnVuPermConfirmBanner) {
      btnVuPermConfirmBanner.hidden = true;
      btnVuPermConfirmBanner.classList.remove('is-hard-blocked');
    }
    if (vuPermBannerText) {
      vuPermBannerText.textContent = 'Tap again to allow';
    }
    if (btnVuPermStripTrigger) {
      btnVuPermStripTrigger.setAttribute(
        'aria-label',
        'Microphone permission denied. Tap to arm microphone permission request'
      );
    }
  }

  function setVUMeterPermissionDeniedUI(isDenied) {
    const vuContainer = document.getElementById('recordVUMeterContainer');
    const dbEl = document.getElementById('recordVUMeterDb');
    if (isDenied) {
      micPermissionState = 'denied';
      disarmVuPermBanner();
      if (vuContainer) {
        vuContainer.classList.add('perm-denied');
        vuContainer.style.opacity = '1';
        vuContainer.style.filter = 'none';
        vuContainer.style.pointerEvents = 'auto';
      }
      if (vuPermDeniedOverlay) {
        vuPermDeniedOverlay.hidden = false;
      }
      if (dbEl) {
        dbEl.textContent = 'DENIED';
      }
    } else {
      disarmVuPermBanner();
      if (vuContainer) {
        vuContainer.classList.remove('perm-denied', 'perm-armed');
      }
      if (vuPermDeniedOverlay) {
        vuPermDeniedOverlay.hidden = true;
      }
    }
    syncStartRecordingButtonState();
  }

  async function handleVuPermDeniedTap(e) {
    if (e) {
      e.stopPropagation();
    }
    if (vuPermRetryInFlight || micPermissionState !== 'denied') return;

    // If showing hard-blocked browser settings hint, a tap dismisses back to Step 1 (keeps 2-tap safety intact)
    if (vuPermHardBlockedShown) {
      disarmVuPermBanner();
      return;
    }

    // 1st Tap: Arm the protruding left banner ("🎙️ Tap again to allow") without calling getUserMedia yet
    if (!vuPermArmed) {
      vuPermArmed = true;
      const vuContainer = document.getElementById('recordVUMeterContainer');
      if (vuContainer) {
        vuContainer.classList.add('perm-armed');
      }
      if (vuPermBannerText) {
        vuPermBannerText.textContent = 'Tap again to allow';
      }
      if (btnVuPermConfirmBanner) {
        btnVuPermConfirmBanner.classList.remove('is-hard-blocked');
        btnVuPermConfirmBanner.hidden = false;
      }
      if (btnVuPermStripTrigger) {
        btnVuPermStripTrigger.setAttribute('aria-label', 'Tap again to allow microphone access');
      }
      if (vuPermDisarmTimerId) clearTimeout(vuPermDisarmTimerId);
      vuPermDisarmTimerId = setTimeout(() => {
        disarmVuPermBanner();
      }, 5500);
      recDiag('REC_PERM_RETRY_ARMED', {});
      return;
    }

    // 2nd Tap: Request microphone permission synchronously inside the user tap gesture!
    if (vuPermDisarmTimerId) {
      clearTimeout(vuPermDisarmTimerId);
      vuPermDisarmTimerId = null;
    }
    vuPermArmed = false;
    vuPermRetryInFlight = true;

    const useAutoGain = recordAutoGain ? recordAutoGain.checked : false;
    const targetSampleRate = audio.audioCtx ? audio.audioCtx.sampleRate : undefined;
    const cachedBuiltInId = loadCachedBuiltInMicId();
    const retryConstraints = {
      audio: {
        sampleRate: targetSampleRate ? { ideal: targetSampleRate } : undefined,
        channelCount: { ideal: 1 },
        echoCancellation: false,
        autoGainControl: useAutoGain,
        noiseSuppression: false
      }
    };
    if (cachedBuiltInId) {
      retryConstraints.audio.deviceId = { ideal: cachedBuiltInId };
    }

    audio.isRecordingMode = true;
    audio.setPlayAndRecordAudioSession();
    const t0 = performance.now();
    // Invoke getUserMedia synchronously before any await so iOS WebKit preserves transient user activation!
    const gumPromise = (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function')
      ? navigator.mediaDevices.getUserMedia(retryConstraints)
      : Promise.reject(new Error('getUserMedia unsupported'));

    try {
      const stream = await gumPromise;
      const durMs = Number((performance.now() - t0).toFixed(2));
      const probedLabel = stream.getAudioTracks?.()?.[0]?.label || '';
      const probeFlags = classifyInputDeviceLabel(probedLabel);
      const needsBtBounce = Boolean(isIOSorIPad() && !probeFlags.isInternal && !probeFlags.isUsb);
      if (needsBtBounce) {
        stream.getTracks().forEach(t => t.stop());
      } else {
        disposeReusableEnumeratedStream();
        reusableEnumeratedStream = stream;
      }
      micPermissionState = 'granted';
      setVUMeterPermissionDeniedUI(false);
      recDiag('REC_PERM_RETRY_GRANTED', { durationMs: durMs, reusedStream: !needsBtBounce }, { forcePersist: true });
      await refreshAudioInputDevices();
      if (isRecordSetupModalOpen() && activeRecordModalTab === 'record') {
        await startVUMonitor(true);
      }
    } catch (err) {
      const elapsedMs = Number((performance.now() - t0).toFixed(2));
      if (isMicPermissionDeniedError(err)) {
        micPermissionState = 'denied';
        let permApiDenied = false;
        if (navigator.permissions && typeof navigator.permissions.query === 'function') {
          try {
            const pStatus = await navigator.permissions.query({ name: 'microphone' });
            permApiDenied = Boolean(pStatus && pStatus.state === 'denied');
          } catch (_) {}
        }
        const isHardBlocked = elapsedMs < 135 || permApiDenied;
        recDiag('REC_PERM_RETRY_DENIED', {
          elapsedMs,
          permApiDenied,
          isHardBlocked,
          name: err && err.name ? err.name : undefined
        }, { level: 'warn', forcePersist: true });

        if (isHardBlocked) {
          vuPermHardBlockedShown = true;
          const hintMsg = isIOSorIPad()
            ? 'Blocked in Safari: tap [≡]/aA → Website Settings → Microphone → Allow'
            : 'Blocked by browser: allow Microphone in address-bar site settings';
          if (vuPermBannerText) {
            vuPermBannerText.textContent = hintMsg;
          }
          if (btnVuPermConfirmBanner) {
            btnVuPermConfirmBanner.classList.add('is-hard-blocked');
            btnVuPermConfirmBanner.hidden = false;
          }
          vuPermDisarmTimerId = setTimeout(() => {
            disarmVuPermBanner();
          }, 6000);
        } else {
          disarmVuPermBanner();
        }
      } else {
        micPermissionState = 'error';
        setVUMeterPermissionDeniedUI(false);
        setVUMeterGrayedOut(true);
        showToast(`Microphone error: ${err && err.message ? err.message : String(err)}`, 'error', 4500);
      }
    } finally {
      vuPermRetryInFlight = false;
      syncStartRecordingButtonState();
    }
  }

  if (btnVuPermStripTrigger) {
    btnVuPermStripTrigger.addEventListener('click', handleVuPermDeniedTap);
  }
  if (btnVuPermConfirmBanner) {
    btnVuPermConfirmBanner.addEventListener('click', handleVuPermDeniedTap);
  }
  document.addEventListener('pointerdown', (e) => {
    if (!vuPermArmed && !vuPermHardBlockedShown) return;
    if (vuPermDeniedOverlay && vuPermDeniedOverlay.contains(e.target)) return;
    disarmVuPermBanner();
  }, true);

  function setVUMeterGrayedOut(isGray) {
    const vuContainer = document.getElementById('recordVUMeterContainer');
    const dbEl = document.getElementById('recordVUMeterDb');
    if (vuContainer) {
      if (micPermissionState === 'denied') {
        vuContainer.classList.add('perm-denied');
        vuContainer.style.opacity = '1';
        vuContainer.style.filter = 'none';
        vuContainer.style.pointerEvents = 'auto';
        if (dbEl) dbEl.textContent = 'DENIED';
        return;
      }
      if (isGray) {
        vuContainer.style.opacity = '0.35';
        vuContainer.style.filter = 'grayscale(1)';
        vuContainer.style.pointerEvents = 'none';
        if (dbEl) dbEl.textContent = 'INIT';
      } else {
        vuContainer.style.opacity = '1';
        vuContainer.style.filter = 'none';
        vuContainer.style.pointerEvents = 'auto';
        if (dbEl && (dbEl.textContent === 'INIT' || dbEl.textContent === 'DENIED')) {
          dbEl.textContent = '-∞';
        }
      }
    }
  }

  async function startVUMonitor(forceRestart = false) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
    const modal = document.getElementById('recordSetupModal');
    if (!modal || modal.classList.contains('hidden') || modal.style.display === 'none') return;

    const currentSel = parseChannelSelection(recordChannelSelect ? recordChannelSelect.value : 'mono:0');
    const existingStreamCh = vuStream ? getStreamActualChannels(vuStream) : 0;
    const needsMoreChannels = Boolean(
      vuStream &&
      currentSel.neededChannels > existingStreamCh &&
      vuStreamMaxCapCh >= currentSel.neededChannels
    );

    // CRITICAL: Check vuIsStarting BEFORE calling stopVUMonitor()!
    // Otherwise a concurrent startVUMonitor(true) (e.g. from iOS Safari's synthetic devicechange during
    // await stabilizeOutputAfterCaptureInit()) would set vuStream = null and return early, crashing the
    // in-flight startVUMonitor() at ctx.createMediaStreamSource(vuStream)!
    if (vuIsStarting) {
      if (forceRestart || needsMoreChannels) {
        pendingVuRestartRequest = { forceRestart: true };
      }
      return;
    }

    if (forceRestart || needsMoreChannels) {
      stopVUMonitor(false);
    }

    // If stream is already healthy and analyser is running with enough channels, keep it alive seamlessly
    if (!forceRestart && !needsMoreChannels && vuStream && vuStream.active && vuAnalyser && vuStream.getAudioTracks().length > 0 && vuStream.getAudioTracks()[0].readyState === 'live') {
      setVUMeterGrayedOut(false);
      updatePeakSensitivityUI();
      updateChannelStatusBadge();
      syncRecordDialogSilencePlayback();
      scheduleFullDuplexReadinessCheck();
      if (!vuAnimId) {
        vuAnimId = requestAnimationFrame(renderVU);
      }
      return;
    }

    const myVuEpoch = ++vuStartEpoch;
    vuIsStarting = true;
    pendingVuRestartRequest = null;
    invalidateDialogEngineReady();
    setVUMeterGrayedOut(true);
    const vuStartPerf = performance.now();

    try {
      const selectedDeviceId = recordDeviceSelect ? recordDeviceSelect.value : '';
      const rawDeviceLabel = getSelectedDeviceRawLabel();
      const selectedOptionText = (recordDeviceSelect && recordDeviceSelect.selectedOptions && recordDeviceSelect.selectedOptions[0])
        ? recordDeviceSelect.selectedOptions[0].textContent
        : rawDeviceLabel;
      const useAutoGain = recordAutoGain ? recordAutoGain.checked : false;
      const vuCtx = audio.getOrCreateAudioContext();
      const targetSampleRate = vuCtx ? vuCtx.sampleRate : undefined;

      // Adopt pre-opened enumeration probe stream directly if it is live and matches device + channel count (zero 2nd getUserMedia stall!)
      let stream = null;
      if (reusableEnumeratedStream) {
        const candidate = reusableEnumeratedStream;
        reusableEnumeratedStream = null;
        const candTrack = candidate.getAudioTracks?.()?.[0];
        const candDevId = candTrack?.getSettings?.()?.deviceId || '';
        const candCh = getStreamActualChannels(candidate);
        const matchesDevice = !selectedDeviceId || !candDevId || candDevId === selectedDeviceId;
        if (candidate.active && candTrack && candTrack.readyState === 'live' && matchesDevice && candCh >= currentSel.neededChannels) {
          stream = candidate;
          recDiag('REC_VU_ADOPTED_PROBE_STREAM', {
            deviceLabel: candTrack.label || rawDeviceLabel,
            channels: candCh
          });
        } else {
          try { candidate.getTracks().forEach(t => t.stop()); } catch (_) {}
        }
      }

      if (!stream) {
        recDiag('REC_VU_GUM_START', {
          forceRestart,
          selectedOptionText,
          rawDeviceLabel,
          channelSelection: currentSel,
          selectedDeviceIdPrefix: selectedDeviceId ? String(selectedDeviceId).slice(0, 12) : '',
          ctx: inspectAudioCtx(vuCtx)
        }, {
          stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_VU_START : undefined,
          phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.START : 0,
          forcePersist: true
        });

        stream = await acquireMultiChannelMicStream({
          deviceId: selectedDeviceId,
          deviceLabel: rawDeviceLabel || selectedOptionText,
          useAutoGain,
          channelSel: currentSel,
          targetSampleRate,
          exactDevice: Boolean(selectedDeviceId),
          diagPrefix: 'REC_VU_GUM'
        });
      }
      const gumDur = Number((performance.now() - vuStartPerf).toFixed(2));
      const currentModal = document.getElementById('recordSetupModal');
      if (
        myVuEpoch !== vuStartEpoch ||
        !currentModal ||
        currentModal.classList.contains('hidden') ||
        currentModal.style.display === 'none'
      ) {
        try { stream.getTracks().forEach(t => t.stop()); } catch (_) {}
        recDiag('REC_VU_ABORTED_MODAL_CLOSED', { gumDur, epochSuperseded: myVuEpoch !== vuStartEpoch });
        return;
      }

      const ctx = audio.getOrCreateAudioContext();
      if (!ctx) {
        try { stream.getTracks().forEach(t => t.stop()); } catch (_) {}
        recDiag('REC_VU_NO_AUDIO_CTX', {}, { level: 'error', forcePersist: true });
        return;
      }
      if (isIOSorIPad() && typeof audio.stabilizeOutputAfterCaptureInit === 'function') {
        const stabStart = performance.now();
        await audio.stabilizeOutputAfterCaptureInit();
        recDiag('REC_VU_IOS_OUTPUT_STABILIZED', {
          durationMs: Number((performance.now() - stabStart).toFixed(2)),
          ctxState: ctx.state
        });
      } else if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
        const resStart = performance.now();
        recDiag('REC_VU_CTX_RESUME_START', { stateBefore: ctx.state }, { forcePersist: true });
        try { await ctx.resume(); } catch (reErr) {
          recDiag('REC_VU_CTX_RESUME_ERROR', { error: reErr && reErr.message ? reErr.message : String(reErr) }, { level: 'warn', forcePersist: true });
        }
        recDiag('REC_VU_CTX_RESUME_DONE', { stateAfter: ctx.state, durationMs: Number((performance.now() - resStart).toFixed(2)) });
      }

      if (
        myVuEpoch !== vuStartEpoch ||
        !currentModal ||
        currentModal.classList.contains('hidden') ||
        currentModal.style.display === 'none'
      ) {
        try { stream.getTracks().forEach(t => t.stop()); } catch (_) {}
        return;
      }

      // Tear down any previous VU graph & commit vuStream synchronously right before createMediaStreamSource(stream)
      if (vuSource) {
        try { vuSource.disconnect(); } catch (_) {}
        vuSource = null;
      }
      if (vuSplitter) {
        try { vuSplitter.disconnect(); } catch (_) {}
        vuSplitter = null;
      }
      if (vuAnalysers.length > 0) {
        vuAnalysers.forEach(a => { try { a.disconnect(); } catch (_) {} });
        vuAnalysers = [];
      }
      vuAnalyser = null;
      if (vuStream && vuStream !== stream) {
        try { vuStream.getTracks().forEach(t => t.stop()); } catch (_) {}
      }

      verifyAcquiredStreamDevice(stream, selectedDeviceId, rawDeviceLabel || selectedOptionText);

      try {
        vuSource = ctx.createMediaStreamSource(stream);
      } catch (vuMsErr) {
        if (isSampleRateMismatchError(vuMsErr) && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
          recDiag('REC_VU_SR_MISMATCH_RETRY', {
            error: vuMsErr && vuMsErr.message ? vuMsErr.message : String(vuMsErr),
            ctxSampleRate: ctx.sampleRate,
            stream: inspectMediaStream(stream)
          }, { level: 'warn', forcePersist: true });
          try { stream.getTracks().forEach(t => t.stop()); } catch (_) {}
          stream = await navigator.mediaDevices.getUserMedia({
            audio: {
              ...(selectedDeviceId ? { deviceId: { ideal: selectedDeviceId } } : {}),
              channelCount: { ideal: currentSel.neededChannels || 1 },
              echoCancellation: false,
              autoGainControl: Boolean(useAutoGain && (currentSel.neededChannels || 1) <= 1),
              noiseSuppression: false
            }
          });
          if (myVuEpoch !== vuStartEpoch || !isRecordSetupModalOpen()) {
            try { stream.getTracks().forEach(t => t.stop()); } catch (_) {}
            return;
          }
          try {
            vuSource = ctx.createMediaStreamSource(stream);
          } catch (vuMsErr2) {
            try { stream.getTracks().forEach(t => t.stop()); } catch (_) {}
            if (isSampleRateMismatchError(vuMsErr2)) {
              showToast(`Microphone sample rate does not match audio output (${ctx.sampleRate} Hz). Match sample rates in OS audio settings.`, 'error', 6000);
            }
            throw vuMsErr2;
          }
        } else {
          try { stream.getTracks().forEach(t => t.stop()); } catch (_) {}
          throw vuMsErr;
        }
      }
      if (vuDiagCleanupTrackListeners) {
        try { vuDiagCleanupTrackListeners(); } catch (_) {}
        vuDiagCleanupTrackListeners = null;
      }
      vuStream = stream;
      vuDiagCleanupTrackListeners = attachStreamTrackListeners(vuStream, 'vu');
      try {
        vuSource.channelInterpretation = 'discrete';
      } catch (_) {}

      // Read actual stream channels from MediaStreamTrack settings (do NOT use vuSource.channelCount, which Web Audio
      // defaults to 2 even on 1-channel mono built-in mics, causing false Stereo 1/2 options & iOS route reconfigs!)
      const detectedStreamCh = Math.min(16, Math.max(1, getStreamActualChannels(vuStream)));
      const maxCapCh = Math.max(detectedStreamCh, getStreamMaxCapChannels(vuStream, rawDeviceLabel || selectedOptionText));
      const splitterCh = Math.max(2, detectedStreamCh);

      vuSplitter = ctx.createChannelSplitter(splitterCh);
      try {
        vuSplitter.channelInterpretation = 'discrete';
      } catch (_) {}

      ensureVuChannelBuffers(detectedStreamCh);
      vuAnalysers = [];
      for (let c = 0; c < detectedStreamCh; c++) {
        const an = ctx.createAnalyser();
        an.fftSize = VU_FFT_SIZE;
        an.smoothingTimeConstant = 0.0;
        vuAnalysers.push(an);
      }
      vuAnalyser = vuAnalysers[0];
      vuSource.connect(vuSplitter);
      for (let c = 0; c < detectedStreamCh; c++) {
        vuSplitter.connect(vuAnalysers[c], c);
      }

      populateChannelSelectOptions({
        streamChannels: detectedStreamCh,
        maxCapChannels: maxCapCh,
        deviceLabel: rawDeviceLabel || selectedOptionText,
        preserveValue: true
      });

      // If the restored saved preference requires >1 channel on iOS (where initial probe was 1ch), upgrade stream once seamlessly via finally queue
      const postPopulateSel = parseChannelSelection(recordChannelSelect ? recordChannelSelect.value : 'mono:0');
      if (isIOSorIPad() && postPopulateSel.neededChannels > detectedStreamCh && maxCapCh >= postPopulateSel.neededChannels && !forceRestart) {
        pendingVuRestartRequest = { forceRestart: true };
        return;
      }

      vuFastEnv = 0;
      vuFastEnvR = 0;
      vuPeakHold = 0;
      vuPeakHoldR = 0;
      vuAmbientFloor = 0.003;
      vuLastTransientMs = 0;
      vuLastCtxTime = ctx.currentTime;
      vuChannelEnvs.fill(0);

      const totalVuInitMs = Number((performance.now() - vuStartPerf).toFixed(2));
      recDiag('REC_VU_READY', {
        gumDurationMs: gumDur,
        totalInitMs: totalVuInitMs,
        detectedStreamCh,
        maxCapCh,
        channelSelection: postPopulateSel,
        peakSensDb,
        stream: inspectMediaStream(vuStream),
        ctx: inspectAudioCtx(ctx)
      }, {
        stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_VU_START : undefined,
        phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.END : 1,
        duration: totalVuInitMs,
        forcePersist: true
      });

      // Audio stack connected: clear any denied state, ungray VU meter, start full-duplex play(silence) & verify readiness
      micPermissionState = 'granted';
      setVUMeterPermissionDeniedUI(false);
      setVUMeterGrayedOut(false);
      updatePeakSensitivityUI();
      syncRecordDialogSilencePlayback();
      if (isRecordSetupModalOpen() && !isRecording && audio.isDialogSilencePlaying && ctx.state !== 'running') {
        ctx.resume().catch(() => {});
      }
      scheduleFullDuplexReadinessCheck();

      if (vuAnimId) {
        cancelAnimationFrame(vuAnimId);
        vuAnimId = null;
      }
      vuAnimId = requestAnimationFrame(renderVU);
    } catch (err) {
      console.warn('VU meter monitoring stream not available:', err);
      const isPermDenied = isMicPermissionDeniedError(err);
      recDiag('REC_VU_ERROR', {
        name: err && err.name ? err.name : undefined,
        message: err && err.message ? err.message : String(err),
        constraint: err && err.constraint ? err.constraint : undefined,
        permissionDenied: isPermDenied,
        durationMs: Number((performance.now() - vuStartPerf).toFixed(2))
      }, {
        level: 'error',
        stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_ERROR : undefined,
        forcePersist: true
      });
      invalidateDialogEngineReady();
      if (isPermDenied) {
        setVUMeterPermissionDeniedUI(true);
      } else {
        micPermissionState = 'error';
        setVUMeterPermissionDeniedUI(false);
        setVUMeterGrayedOut(true);
      }
    } finally {
      vuIsStarting = false;
      syncStartRecordingButtonState();
      if (
        pendingVuRestartRequest &&
        isRecordSetupModalOpen() &&
        !isRecording &&
        !isRecordingStarting &&
        activeRecordModalTab === 'record'
      ) {
        const req = pendingVuRestartRequest;
        pendingVuRestartRequest = null;
        startVUMonitor(Boolean(req.forceRestart));
      }
    }
  }

  function levelToVuPercent(linearVal) {
    if (linearVal <= 0.0001) return 0;
    const db = 20 * Math.log10(linearVal);
    if (db <= VU_MIN_DB) return 0;
    return Math.min(100, Math.max(0, ((db - VU_MIN_DB) / -VU_MIN_DB) * 100));
  }

  function renderVU() {
    const modal = document.getElementById('recordSetupModal');
    if (!vuAnalyser || vuAnalysers.length === 0 || !modal || modal.classList.contains('hidden') || modal.style.display === 'none') {
      stopVUMonitor();
      return;
    }

    if (activeRecordModalTab === 'record') {
      const ctx = audio.audioCtx;
      const sr = (ctx && ctx.sampleRate) ? ctx.sampleRate : 44100;
      const curCtxTime = ctx ? ctx.currentTime : (performance.now() / 1000);
      const elapsedSec = vuLastCtxTime > 0 ? Math.max(0.003, curCtxTime - vuLastCtxTime) : 0.020;
      vuLastCtxTime = curCtxTime;

      // Scan every newly-arrived sample since the previous rAF tick (zero dropped transients between frames)
      const inspectLen = Math.min(VU_FFT_SIZE, Math.max(256, Math.round(elapsedSec * sr)));
      const startIdx = VU_FFT_SIZE - inspectLen;
      const numAn = vuAnalysers.length;
      ensureVuChannelBuffers(numAn);

      const perChPeak = new Float32Array(numAn);
      const perChRms = new Float32Array(numAn);

      for (let c = 0; c < numAn; c++) {
        const buf = vuChannelBuffers[c];
        vuAnalysers[c].getFloatTimeDomainData(buf);
        let pk = 0;
        let sq = 0;
        let env = vuChannelEnvs[c];
        for (let i = startIdx; i < VU_FFT_SIZE; i++) {
          const a = Math.abs(buf[i]);
          if (a > pk) pk = a;
          sq += buf[i] * buf[i];
          env = a > env ? a : env * 0.9992;
        }
        perChPeak[c] = pk;
        perChRms[c] = Math.sqrt(sq / inspectLen);
        vuChannelEnvs[c] = env;
      }

      const sel = parseChannelSelection(recordChannelSelect ? recordChannelSelect.value : 'mono:0');
      const now = performance.now();

      let detectArr = vuChannelBuffers[0];
      let barPeakL = 0;
      let barRmsL = 0;
      let barPeakR = 0;
      let barRmsR = 0;
      const isStereo = sel.mode === 'stereo';

      if (isStereo) {
        const idxL = Math.min(sel.left, numAn - 1);
        const idxR = Math.min(sel.right, numAn - 1);
        const bufL = vuChannelBuffers[idxL];
        const bufR = vuChannelBuffers[idxR];
        barPeakL = perChPeak[idxL];
        barRmsL = perChRms[idxL];
        barPeakR = perChPeak[idxR];
        barRmsR = perChRms[idxR];
        for (let i = startIdx; i < VU_FFT_SIZE; i++) {
          vuMonoScratch[i] = Math.abs(bufL[i]) >= Math.abs(bufR[i]) ? bufL[i] : bufR[i];
        }
        detectArr = vuMonoScratch;
      } else if (sel.mode === 'mono') {
        const idxM = Math.min(sel.ch, numAn - 1);
        detectArr = vuChannelBuffers[idxM];
        barPeakL = perChPeak[idxM];
        barRmsL = perChRms[idxM];
      } else {
        // 'auto' mode across all active channels
        if (numAn > 1) {
          let best = 0;
          let sec = 1;
          if (vuChannelEnvs[1] > vuChannelEnvs[0]) { best = 1; sec = 0; }
          for (let c = 2; c < numAn; c++) {
            if (vuChannelEnvs[c] > vuChannelEnvs[best]) { sec = best; best = c; }
            else if (vuChannelEnvs[c] > vuChannelEnvs[sec]) { sec = c; }
          }
          if (vuChannelEnvs[best] > vuChannelEnvs[sec] * 2.4 && vuChannelEnvs[best] > 0.0008) {
            detectArr = vuChannelBuffers[best];
          } else {
            const bA = vuChannelBuffers[best];
            const bB = vuChannelBuffers[sec];
            for (let i = startIdx; i < VU_FFT_SIZE; i++) {
              vuMonoScratch[i] = 0.5 * (bA[i] + bB[i]);
            }
            detectArr = vuMonoScratch;
          }
        }
      }

      // Live hint if another unselected input channel has strong signal while selected channel is quiet
      if (numAn > 1 && now - vuHintLastUpdateMs > 220) {
        vuHintLastUpdateMs = now;
        const activeSignalPeak = isStereo ? Math.max(barPeakL, barPeakR) : (sel.mode === 'mono' ? barPeakL : Math.max(...perChPeak));
        let otherStrongCh = -1;
        let otherMax = 0;
        if (sel.mode !== 'auto' && activeSignalPeak < 0.006) {
          for (let c = 0; c < numAn; c++) {
            const isSelected = isStereo ? (c === sel.left || c === sel.right) : (c === sel.ch);
            if (!isSelected && perChPeak[c] > 0.035 && perChPeak[c] > otherMax) {
              otherMax = perChPeak[c];
              otherStrongCh = c;
            }
          }
        }
        if (otherStrongCh >= 0) {
          const hwNum = getHardwarePairBaseChannel(getSelectedDeviceRawLabel()) + otherStrongCh;
          updateChannelStatusBadge(`⚡ Signal on Input ${hwNum}`);
        } else {
          updateChannelStatusBadge(null);
        }
      }

      let peak = 0;
      let maxDiff = 0;
      let sumSq = 0;
      for (let i = startIdx; i < VU_FFT_SIZE; i++) {
        const val = detectArr[i];
        const abs = Math.abs(val);
        if (abs > peak) peak = abs;
        sumSq += val * val;
        if (i > startIdx) {
          const d = Math.abs(val - detectArr[i - 1]);
          if (d > maxDiff) maxDiff = d;
        }
      }

      const rms = Math.sqrt(sumSq / inspectLen);
      if (sel.mode === 'auto') {
        barPeakL = peak;
        barRmsL = rms;
      }

      // Left / Mono envelope & peak hold
      vuFastEnv = barPeakL >= vuFastEnv ? barPeakL : Math.max(barRmsL, vuFastEnv * 0.85);
      if (barPeakL > vuPeakHold || now - vuPeakHoldTime > 850) {
        vuPeakHold = barPeakL;
        vuPeakHoldTime = now;
      } else {
        vuPeakHold = Math.max(0, vuPeakHold * 0.94 - 0.002);
      }

      // Right envelope & peak hold (when in Stereo mode)
      if (isStereo) {
        vuFastEnvR = barPeakR >= vuFastEnvR ? barPeakR : Math.max(barRmsR, vuFastEnvR * 0.85);
        if (barPeakR > vuPeakHoldR || now - vuPeakHoldTimeR > 850) {
          vuPeakHoldR = barPeakR;
          vuPeakHoldTimeR = now;
        } else {
          vuPeakHoldR = Math.max(0, vuPeakHoldR * 0.94 - 0.002);
        }
      } else {
        vuFastEnvR = 0;
        vuPeakHoldR = 0;
      }

      // Live Pre-Recording Peak Detection Check (identical rule & threshold to NanodawRecorderProcessor)
      if (isPeakSyncConfigured()) {
        const thresh = getPeakThresholdLinear();
        const onsetRatio = getPeakOnsetRatio();
        if (peak < thresh) {
          vuAmbientFloor = 0.92 * vuAmbientFloor + 0.08 * rms;
        } else {
          vuAmbientFloor = 0.985 * vuAmbientFloor + 0.015 * Math.min(rms, thresh * 0.5);
        }
        if (peak >= thresh && (peak >= vuAmbientFloor * onsetRatio || maxDiff >= thresh * 0.16)) {
          if (now - vuLastTransientMs > 135) {
            vuLastTransientMs = now;
            flashPreRecPeakDetected(peak);
          }
        }
      }

      const vuPctL = levelToVuPercent(vuFastEnv);
      const peakPctL = levelToVuPercent(vuPeakHold);

      const barEl = document.getElementById('recordVUMeterBar');
      const peakEl = document.getElementById('recordVUMeterPeak');
      const barElR = document.getElementById('recordVUMeterBarR');
      const peakElR = document.getElementById('recordVUMeterPeakR');
      const clipEl = document.getElementById('recordVUClipIndicator');
      const dbEl = document.getElementById('recordVUMeterDb');

      if (barEl) barEl.style.height = `${vuPctL.toFixed(1)}%`;
      if (peakEl) {
        if (peakPctL > 2) {
          peakEl.style.display = 'block';
          peakEl.style.bottom = `${peakPctL.toFixed(1)}%`;
        } else {
          peakEl.style.display = 'none';
        }
      }

      if (isStereo) {
        const vuPctR = levelToVuPercent(vuFastEnvR);
        const peakPctR = levelToVuPercent(vuPeakHoldR);
        if (barElR) barElR.style.height = `${vuPctR.toFixed(1)}%`;
        if (peakElR) {
          if (peakPctR > 2) {
            peakElR.style.display = 'block';
            peakElR.style.bottom = `${peakPctR.toFixed(1)}%`;
          } else {
            peakElR.style.display = 'none';
          }
        }
      }

      const maxInstantPeak = isStereo ? Math.max(barPeakL, barPeakR) : barPeakL;
      if (maxInstantPeak >= 0.98) {
        vuClipTime = now;
      }
      if (clipEl) {
        if (now - vuClipTime < 600) {
          clipEl.style.background = '#ef4444';
          clipEl.style.boxShadow = '0 0 6px #ef4444';
        } else {
          clipEl.style.background = 'rgba(239, 68, 68, 0.25)';
          clipEl.style.boxShadow = 'none';
        }
      }

      if (dbEl) {
        const maxHold = isStereo ? Math.max(vuPeakHold, vuPeakHoldR) : vuPeakHold;
        const maxFast = isStereo ? Math.max(vuFastEnv, vuFastEnvR) : vuFastEnv;
        const refLin = maxHold > 0.0003 ? maxHold : maxFast;
        const displayDb = refLin > 0.0001 ? 20 * Math.log10(refLin) : -100;
        if (displayDb <= -50) {
          dbEl.textContent = '-∞';
        } else {
          dbEl.textContent = `${Math.round(displayDb)}`;
        }
      }
      if (dialogFullDuplexClockVerified && (!isVuCaptureLive() || !isDialogPlaybackSilenceLive())) {
        invalidateDialogEngineReady();
        scheduleFullDuplexReadinessCheck();
      }
    }

    vuAnimId = requestAnimationFrame(renderVU);
  }

  function stopVUMonitor(preserveStream = false) {
    vuStartEpoch++;
    pendingVuRestartRequest = null;
    if (!preserveStream) {
      invalidateDialogEngineReady();
    }
    const hadStream = Boolean(vuStream);
    if (vuAnimId) {
      cancelAnimationFrame(vuAnimId);
      vuAnimId = null;
    }
    if (vuSource) {
      try { vuSource.disconnect(); } catch (_) {}
      vuSource = null;
    }
    if (vuSplitter) {
      try { vuSplitter.disconnect(); } catch (_) {}
      vuSplitter = null;
    }
    if (vuAnalysers.length > 0) {
      vuAnalysers.forEach(a => { try { a.disconnect(); } catch (_) {} });
      vuAnalysers = [];
    }
    vuAnalyser = null;
    if (vuDiagCleanupTrackListeners && !preserveStream) {
      try { vuDiagCleanupTrackListeners(); } catch (_) {}
      vuDiagCleanupTrackListeners = null;
    }
    if (!preserveStream && vuStream) {
      try {
        vuStream.getTracks().forEach(t => t.stop());
      } catch (_) {}
      vuStream = null;
    }
    if (hadStream || preserveStream) {
      recDiag('REC_VU_STOP', { preserveStream, hadStream }, {
        stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_VU_STOP : undefined,
        extraData: preserveStream ? 1 : 0
      });
    }
    const barEl = document.getElementById('recordVUMeterBar');
    const peakEl = document.getElementById('recordVUMeterPeak');
    const barElR = document.getElementById('recordVUMeterBarR');
    const peakElR = document.getElementById('recordVUMeterPeakR');
    const clipEl = document.getElementById('recordVUClipIndicator');
    const dbEl = document.getElementById('recordVUMeterDb');
    if (barEl) barEl.style.height = '0%';
    if (peakEl) peakEl.style.display = 'none';
    if (barElR) barElR.style.height = '0%';
    if (peakElR) peakElR.style.display = 'none';
    if (clipEl) {
      clipEl.style.background = 'rgba(239, 68, 68, 0.25)';
      clipEl.style.boxShadow = 'none';
    }
    if (dbEl) dbEl.textContent = '-∞';
    resetPreRecTapTest();
    setVUMeterGrayedOut(true);
  }

  if (recordDeviceSelect) {
    recordDeviceSelect.addEventListener('change', () => {
      userManuallySelectedDeviceId = recordDeviceSelect.value || null;
      const optText = (recordDeviceSelect.selectedOptions && recordDeviceSelect.selectedOptions[0])
        ? recordDeviceSelect.selectedOptions[0].textContent
        : '';
      const rawLabel = getSelectedDeviceRawLabel();
      initAutoGainDefault();
      populateChannelSelectOptions({
        streamChannels: 1,
        maxCapChannels: classifyInputDeviceLabel(rawLabel).isUsb ? 2 : 1,
        deviceLabel: rawLabel,
        preserveValue: false
      });
      recDiag('REC_DEVICE_SELECT_CHANGED', {
        deviceIdPrefix: recordDeviceSelect.value ? String(recordDeviceSelect.value).slice(0, 12) : '',
        rawLabel,
        optionText: optText
      }, { forcePersist: true });
      resetPreRecTapTest();
      if (typeof updateRecordHeadphoneAssistant === 'function') {
        updateRecordHeadphoneAssistant();
      }
      if (typeof syncRecordAdvancedDrawerForDevice === 'function') {
        syncRecordAdvancedDrawerForDevice(classifyInputDeviceLabel(rawLabel), classifyInputDeviceLabel(rawLabel).isUsb ? 2 : 1);
      }
      syncRecordDialogMonitorCompensation();
      startVUMonitor(true);
    });
  }

  if (recordChannelSelect) {
    recordChannelSelect.addEventListener('change', () => {
      const sel = parseChannelSelection(recordChannelSelect.value);
      const rawLabel = getSelectedDeviceRawLabel();
      saveChannelSelectionPref(rawLabel, sel.raw);

      // If user picks Input 2+ or a Stereo pair while OS Auto Gain was manually forced ON, disable Auto Gain so OS doesn't downmix to mono
      let mustRestartStream = false;
      if (sel.neededChannels > 1 && recordAutoGain && recordAutoGain.checked) {
        recordAutoGain.checked = false;
        if (recordAutoGainBadge) recordAutoGainBadge.textContent = 'AUTO (MULTI-CH OFF)';
        showToast('Disabled Auto Gain to preserve discrete multi-channel USB inputs.', 'info', 3500);
        mustRestartStream = true;
      }

      if (vuStream && sel.neededChannels > getStreamActualChannels(vuStream)) {
        mustRestartStream = true;
      }

      recDiag('REC_CHANNEL_SELECT_CHANGED', {
        selection: sel,
        deviceLabel: rawLabel,
        currentStreamCh: vuStream ? getStreamActualChannels(vuStream) : 0,
        mustRestartStream
      }, { forcePersist: true });

      vuFastEnv = 0;
      vuFastEnvR = 0;
      vuPeakHold = 0;
      vuPeakHoldR = 0;
      resetPreRecTapTest();
      updatePeakSensitivityUI();
      updateChannelStatusBadge();

      if (mustRestartStream) {
        startVUMonitor(true);
      }
    });
  }

  // Maximum number of upside-down HUD sync triangles displayed horizontally (easy to adjust as HUD space evolves)
  const MAX_HUD_SYNC_TRIANGLES = 12;

  function createHudTriangleElement(kind = 'green', phase = 'sync') {
    const span = document.createElement('span');
    span.className = `hud-sync-tri ${kind === 'red' ? 'tri-red' : 'tri-green'}`;
    span.dataset.phase = phase;
    const strokeColor = kind === 'red' ? 'rgba(69, 10, 10, 0.9)' : 'rgba(2, 44, 34, 0.88)';
    span.innerHTML = `<svg viewBox="0 0 12 10" width="12" height="10" aria-hidden="true" focusable="false"><polygon points="0.8,1.0 11.2,1.0 6.0,9.2" fill="currentColor" stroke="${strokeColor}" stroke-width="0.9" stroke-linejoin="round"/></svg>`;
    return span;
  }

  function setHudTriangleKind(el, kind = 'green') {
    if (!el) return;
    el.classList.toggle('tri-red', kind === 'red');
    el.classList.toggle('tri-green', kind !== 'red');
    const poly = el.querySelector('polygon');
    if (poly) {
      poly.setAttribute('stroke', kind === 'red' ? 'rgba(69, 10, 10, 0.9)' : 'rgba(2, 44, 34, 0.88)');
    }
  }

  async function removeHudTriangleSmooth(el) {
    if (!el || !el.isConnected) return;
    el.setAttribute('data-closing', '');
    const anims = typeof el.getAnimations === 'function' ? el.getAnimations() : [];
    if (anims.length > 0) {
      await Promise.race([
        Promise.allSettled(anims.map(a => a.finished)),
        new Promise(r => setTimeout(r, 220))
      ]);
    }
    if (el.isConnected) el.remove();
  }

  function clearHudTrianglesImmediate() {
    if (hudSyncTriangles) {
      hudSyncTriangles.innerHTML = '';
    }
  }

  function initHudPreSyncTriangles(preSyncCount = 0) {
    clearHudSyncFeedback();
    if (!hudSyncTriangles) return;
    hudSyncTriangles.innerHTML = '';
    const visibleCount = Math.min(MAX_HUD_SYNC_TRIANGLES, Math.max(0, preSyncCount | 0));
    for (let i = 0; i < visibleCount; i++) {
      hudSyncTriangles.appendChild(createHudTriangleElement('green', 'presync'));
    }
  }

  function syncHudPreSyncRemaining(remainingPreSyncBeats) {
    if (!hudSyncTriangles) return;
    const targetVisible = Math.min(MAX_HUD_SYNC_TRIANGLES, Math.max(0, remainingPreSyncBeats | 0));
    const active = Array.from(hudSyncTriangles.querySelectorAll('.hud-sync-tri[data-phase="presync"]:not([data-closing])'));
    while (active.length > targetVisible) {
      const rightmost = active.pop();
      removeHudTriangleSmooth(rightmost);
    }
  }

  function clearHudPreSyncResidue() {
    if (!hudSyncTriangles) return;
    hudSyncTriangles.querySelectorAll('.hud-sync-tri[data-phase="presync"]').forEach(el => el.remove());
  }

  function enforceHudSyncTriangleCap() {
    if (!hudSyncTriangles) return;
    const syncEls = Array.from(hudSyncTriangles.querySelectorAll('.hud-sync-tri[data-phase="sync"]'));
    while (syncEls.length > MAX_HUD_SYNC_TRIANGLES) {
      const oldest = syncEls.shift();
      if (oldest && oldest.isConnected) oldest.remove();
    }
  }

  function clearHudSyncFeedback() {
    if (recordingHUD) {
      recordingHUD.classList.remove('sync-warning', 'sync-locked');
    }
    if (hudLiveAlert) {
      hudLiveAlert.textContent = '';
    }
  }

  function setHudSyncWarning(message, announce = false) {
    if (recordingHUD) {
      recordingHUD.classList.remove('sync-locked');
      recordingHUD.classList.add('sync-warning');
    }
    if (hudRecStatusText) {
      hudRecStatusText.textContent = 'SYNC';
    }
    if (announce && hudLiveAlert && message) {
      hudLiveAlert.textContent = message;
    }
  }

  // High-precision transient peak finder with support for claimed beat exclusion
  function findTransientPeak(pcm, start, end, excludedRanges = []) {
    const s0 = Math.max(0, start);
    const s1 = Math.min(pcm.length, end);
    let bestIdx = -1;
    let maxMetric = -1;
    let peakAbs = 0;
    let sumSq = 0;
    let validCount = 0;

    function isExcluded(idx) {
      if (!excludedRanges || excludedRanges.length === 0) return false;
      for (let i = 0; i < excludedRanges.length; i++) {
        const r = excludedRanges[i];
        if (idx >= r.start && idx <= r.end) return true;
      }
      return false;
    }

    for (let s = s0; s < s1; s++) {
      const v = pcm[s];
      const amp = Math.abs(v);
      sumSq += v * v;
      if (isExcluded(s)) continue;
      validCount++;
      const diff = s > 0 ? Math.abs(v - pcm[s - 1]) : 0;
      const metric = amp * 0.65 + diff * 0.35;
      if (metric > maxMetric) {
        maxMetric = metric;
        bestIdx = s;
        peakAbs = amp;
      }
    }
    const rms = Math.sqrt(sumSq / Math.max(1, s1 - s0)) || 1e-9;
    return {
      idx: bestIdx >= 0 ? bestIdx : s0,
      peakAbs: bestIdx >= 0 ? peakAbs : 0,
      crest: (bestIdx >= 0 && rms > 0) ? (peakAbs / rms) : 0,
      found: bestIdx >= 0
    };
  }

  /**
   * Extracts prominent, refractory-separated transient candidates from raw PCM
   * for global multi-beat rhythmic sequence locking.
   */
  function extractTapCandidates(pcm, sampleRate, s0, s1, minPeakLinear) {
    const start = Math.max(0, Math.floor(s0));
    const end = Math.min(pcm.length, Math.ceil(s1));
    if (end - start < 32) return [];

    const blockLen = Math.max(16, Math.round(0.008 * sampleRate)); // 8ms analysis blocks
    const numBlocks = Math.ceil((end - start) / blockLen);
    const bPeaks = new Float32Array(numBlocks);
    const bPeakIdx = new Int32Array(numBlocks);
    const bRms = new Float32Array(numBlocks);
    const bDiff = new Float32Array(numBlocks);

    for (let b = 0; b < numBlocks; b++) {
      const bs = start + b * blockLen;
      const be = Math.min(end, bs + blockLen);
      let pk = 0;
      let pkIdx = bs;
      let sq = 0;
      let md = 0;
      for (let i = bs; i < be; i++) {
        const v = pcm[i];
        const a = Math.abs(v);
        if (a > pk) { pk = a; pkIdx = i; }
        sq += v * v;
        if (i > start) {
          const d = Math.abs(v - pcm[i - 1]);
          if (d > md) md = d;
        }
      }
      bPeaks[b] = pk;
      bPeakIdx[b] = pkIdx;
      bRms[b] = Math.sqrt(sq / Math.max(1, be - bs));
      bDiff[b] = md;
    }

    // Estimate ambient noise floor from lower quartile of block RMS
    const sortedRms = Array.from(bRms).sort((a, b) => a - b);
    let ambient = sortedRms[Math.floor(sortedRms.length * 0.25)] || 0.001;
    ambient = Math.max(0.0005, Math.min(ambient, minPeakLinear * 0.45));

    const onsetRatio = getPeakOnsetRatio();
    const rawHits = [];
    for (let b = 0; b < numBlocks; b++) {
      const pk = bPeaks[b];
      const md = bDiff[b];
      if (pk < minPeakLinear) {
        ambient = 0.94 * ambient + 0.06 * bRms[b];
        continue;
      }
      const prevPk = b > 0 ? bPeaks[b - 1] : 0;
      const nextPk = b + 1 < numBlocks ? bPeaks[b + 1] : 0;
      // Local maximum block or sharp rising edge above threshold
      if (pk >= prevPk && pk >= nextPk * 0.92 && (pk >= ambient * onsetRatio || md >= minPeakLinear * 0.14)) {
        const refineRadius = Math.round(0.018 * sampleRate);
        const rs = Math.max(start, bPeakIdx[b] - refineRadius);
        const re = Math.min(end, bPeakIdx[b] + refineRadius);
        let bestSample = bPeakIdx[b];
        let bestMetric = -1;
        let bestAbs = pk;
        for (let i = rs; i < re; i++) {
          const a = Math.abs(pcm[i]);
          const d = i > 0 ? Math.abs(pcm[i] - pcm[i - 1]) : 0;
          const m = a * 0.70 + d * 0.30;
          if (m > bestMetric) {
            bestMetric = m;
            bestSample = i;
            bestAbs = a;
          }
        }
        rawHits.push({
          idx: bestSample,
          sec: bestSample / sampleRate,
          peakAbs: bestAbs,
          metric: bestMetric,
          prominence: bestAbs / Math.max(0.0005, ambient)
        });
      }
    }

    // Refractory merge (135ms): keep strongest transient within each tap's physical decay
    const refractSamples = Math.round(0.135 * sampleRate);
    const merged = [];
    for (let i = 0; i < rawHits.length; i++) {
      const h = rawHits[i];
      if (merged.length === 0) {
        merged.push(h);
      } else {
        const prev = merged[merged.length - 1];
        if (h.idx - prev.idx < refractSamples) {
          if (h.metric > prev.metric) {
            merged[merged.length - 1] = h;
          }
        } else {
          merged.push(h);
        }
      }
    }

    // Cap to top 32 candidates by amplitude, then restore chronological order
    if (merged.length > 32) {
      merged.sort((a, b) => b.peakAbs - a.peakAbs);
      merged.length = 32;
      merged.sort((a, b) => a.idx - b.idx);
    }
    return merged;
  }

  /**
   * Finds the globally optimal rhythmic sequence of `numBeats` tap peaks near `expFirstSec` with beat spacing ~`dt`.
   * Immune to early room/handling bumps and greedy first-beat mislocks.
   */
  function findBestTapSequence(pcm, sampleRate, expFirstSec, dt, numBeats, thresholdLinear) {
    const winStartSec = Math.max(0, expFirstSec - 1.40 * dt);
    const winEndSec = Math.min(pcm.length / sampleRate, expFirstSec + (numBeats + 1.85) * dt);
    const s0 = Math.round(winStartSec * sampleRate);
    const s1 = Math.round(winEndSec * sampleRate);
    if (s1 - s0 < Math.round(0.1 * sampleRate)) return { peaksSec: [], peaksIdx: [], candidatesCount: 0 };

    // Try user sensitivity threshold first, then a 0.60x soft-tap fallback (still well above noise floor)
    const multipliers = [1.0, 0.60];
    for (let mIdx = 0; mIdx < multipliers.length; mIdx++) {
      const effThresh = Math.max(0.005, thresholdLinear * multipliers[mIdx]);
      const cands = extractTapCandidates(pcm, sampleRate, s0, s1, effThresh);
      if (cands.length < numBeats) continue;

      if (numBeats === 1) {
        let best = null;
        let bestScore = -1e9;
        for (const c of cands) {
          const distBeats = Math.abs(c.sec - expFirstSec) / dt;
          if (distBeats > 1.5) continue;
          const sc = Math.log10(Math.max(1e-4, c.peakAbs)) * 2.0 - distBeats * 0.35;
          if (sc > bestScore) { bestScore = sc; best = c; }
        }
        if (best) return { peaksSec: [best.sec], peaksIdx: [best.idx], candidatesCount: cands.length };
        continue;
      }

      const minStep = 0.48 * dt;
      const maxStep = 1.65 * dt;
      const firstMinSec = Math.max(0, expFirstSec - 1.35 * dt);
      const firstMaxSec = expFirstSec + 2.20 * dt;

      let bestSeq = null;
      let bestScore = -1e9;
      const seq = new Array(numBeats);

      function evaluateSeq() {
        let sumAmpDb = 0;
        let minAmp = 1e9;
        let maxAmp = 0;
        let sumStep = 0;
        const steps = [];
        for (let k = 0; k < numBeats; k++) {
          const a = seq[k].peakAbs;
          sumAmpDb += 20 * Math.log10(Math.max(1e-4, a));
          if (a < minAmp) minAmp = a;
          if (a > maxAmp) maxAmp = a;
          if (k > 0) {
            const st = seq[k].sec - seq[k - 1].sec;
            steps.push(st);
            sumStep += st;
          }
        }
        const meanAmpDb = sumAmpDb / numBeats; // e.g., -6 dB for strong taps vs -32 dB for handling noise
        const anchorDist = Math.abs(seq[0].sec - expFirstSec) / dt;

        if (steps.length === 0) {
          // Special case N = 1: single-beat sequence has 0 inter-beat intervals; score purely by tap strength & anchor proximity
          const singleScore = (meanAmpDb * 0.35) - (anchorDist * 0.35);
          if (singleScore > bestScore) {
            bestScore = singleScore;
            bestSeq = seq.slice();
          }
          return;
        }

        const meanStep = sumStep / steps.length;
        let stepVar = 0;
        for (let i = 0; i < steps.length; i++) {
          const diff = steps[i] - meanStep;
          stepVar += diff * diff;
        }
        const relJitter = Math.sqrt(stepVar / steps.length) / Math.max(0.05, meanStep);
        const tempoErr = Math.abs(meanStep - dt) / dt;
        const ampSpreadDb = 20 * Math.log10(Math.max(1, maxAmp / Math.max(1e-4, minAmp)));

        // Higher amplitude, tight rhythm regularity, consistent tap strength, and proximity to expected Beat 5
        const score =
          (meanAmpDb * 0.35) -
          (relJitter * 14.0) -
          (tempoErr * 4.5) -
          (Math.max(0, ampSpreadDb - 4.0) * 0.22) -
          (anchorDist * 0.25);

        if (score > bestScore) {
          bestScore = score;
          bestSeq = seq.slice();
        }
      }

      let dfsVisits = 0;
      const maxDfsVisits = 12000;
      function dfs(depth) {
        if (dfsVisits >= maxDfsVisits) return;
        dfsVisits++;
        if (depth === numBeats) {
          evaluateSeq();
          return;
        }
        const prev = seq[depth - 1];
        const prevStep = depth >= 2 ? (seq[depth - 1].sec - seq[depth - 2].sec) : null;
        for (let i = 0; i < cands.length; i++) {
          if (dfsVisits >= maxDfsVisits) break;
          const c = cands[i];
          if (c.idx <= prev.idx) continue;
          const step = c.sec - prev.sec;
          if (step < minStep) continue;
          if (step > maxStep) break;
          if (prevStep !== null && Math.abs(step - prevStep) > 0.36 * Math.max(step, prevStep)) continue;
          seq[depth] = c;
          dfs(depth + 1);
        }
      }

      for (let i = 0; i < cands.length; i++) {
        if (dfsVisits >= maxDfsVisits) break;
        const c0 = cands[i];
        if (c0.sec < firstMinSec || c0.sec > firstMaxSec) continue;
        seq[0] = c0;
        dfs(1);
      }

      if (bestSeq && bestSeq.length === numBeats) {
        return {
          peaksSec: bestSeq.map(c => c.sec),
          peaksIdx: bestSeq.map(c => c.idx),
          candidatesCount: cands.length
        };
      }
    }

    return { peaksSec: [], peaksIdx: [], candidatesCount: 0 };
  }

  /**
   * Unified tap-peak detector shared across BOTH NANOdaw Sync modes (Track Sync & Metronome Synth Beats)
   * and across BOTH early live verification and stop-time alignment.
   */
  function detectSyncTapPeaks(pcm, sampleRate, expFirstSec, dt, numBeats, thresholdLinear) {
    const seqRes = findBestTapSequence(pcm, sampleRate, expFirstSec, dt, numBeats, thresholdLinear);
    if (seqRes.peaksSec.length === numBeats) {
      return {
        peaksSec: seqRes.peaksSec.slice(),
        candidatesCount: seqRes.candidatesCount,
        method: 'sequence_lock'
      };
    }

    // Fallback: anchored claimed-range transient search respecting user sensitivity threshold
    const peaksSec = [];
    const claimedRanges = [];
    const exclRadius = Math.round(0.25 * dt * sampleRate);
    const fallbackMinPeak = Math.max(0.006, thresholdLinear * 0.60);
    let lastPeakSample = null;

    for (let k = 0; k < numBeats; k++) {
      let s0, s1;
      if (lastPeakSample === null) {
        s0 = Math.max(0, Math.round((expFirstSec - 0.75 * dt) * sampleRate));
        s1 = Math.min(pcm.length, Math.round((expFirstSec + 1.25 * dt) * sampleRate));
      } else {
        const center = lastPeakSample + Math.round(dt * sampleRate);
        s0 = Math.max(lastPeakSample + Math.round(0.38 * dt * sampleRate), center - Math.round(0.45 * dt * sampleRate));
        s1 = Math.min(pcm.length, center + Math.round(0.45 * dt * sampleRate));
      }
      if (s0 >= s1) continue;

      const pk = findTransientPeak(pcm, s0, s1, claimedRanges);
      if (pk.found && pk.peakAbs >= fallbackMinPeak && pk.crest >= 1.75) {
        peaksSec.push(pk.idx / sampleRate);
        lastPeakSample = pk.idx;
        claimedRanges.push({
          start: Math.max(0, pk.idx - exclRadius),
          end: Math.min(pcm.length - 1, pk.idx + exclRadius)
        });
      }
    }

    return {
      peaksSec,
      candidatesCount: seqRes.candidatesCount,
      method: 'anchored_fallback'
    };
  }

  function playSynthBeep(time, freq = 900, dur = 0.08, destNode = null, volume = 0.8) {
    if (!recAudioCtx) return null;
    try {
      const osc = recAudioCtx.createOscillator();
      const g = recAudioCtx.createGain();
      osc.type = 'triangle'; // Richer harmonics than sine, clearly audible on mobile phone speakers
      const playTime = Math.max(recAudioCtx.currentTime, time);
      osc.frequency.setValueAtTime(freq, playTime);
      const startGain = Math.max(0.0001, volume);
      g.gain.setValueAtTime(startGain, playTime);
      g.gain.exponentialRampToValueAtTime(0.0001, playTime + dur);
      osc.connect(g);
      const targetOut = destNode || (typeof audio.getMonitorOutputNode === 'function' ? audio.getMonitorOutputNode() : null) || recAudioCtx.destination;
      g.connect(targetOut);
      osc.start(playTime);
      osc.stop(playTime + dur + 0.02);
      return osc;
    } catch (e) {
      console.warn('Synth beep error:', e);
      return null;
    }
  }

  function playClickBuffer(time, clickBuf) {
    if (!recAudioCtx || !clickBuf) return;
    try {
      const src = recAudioCtx.createBufferSource();
      src.buffer = clickBuf;
      const g = recAudioCtx.createGain();
      g.gain.setValueAtTime(3.0, time); // Boost user click playback for mobile audibility
      src.connect(g);
      g.connect(recAudioCtx.destination);
      src.start(time);
    } catch (e) {
      console.warn('User click playback error:', e);
    }
  }

  let maxDurationAutoStopTriggered = false;
  let activePreludeTimerIds = [];
  let activeRecordingDeviceLabel = '';
  let activeRecordingInputLatencySec = 0;
  let escapeDiscardArmedUntil = 0;
  const SYNC_LATENCY_CAL_STORAGE_KEY = 'nanodaw_sync_lat_cal_v1';

  function saveCalibratedDeviceLatencySec(deviceLabel, roundTripSec) {
    const val = Number(roundTripSec);
    if (!Number.isFinite(val) || val < 0.005 || val > 1.25) return;
    try {
      const raw = localStorage.getItem(SYNC_LATENCY_CAL_STORAGE_KEY);
      const map = raw ? JSON.parse(raw) : {};
      map[normalizeDevicePrefKey(deviceLabel)] = Number(val.toFixed(4));
      localStorage.setItem(SYNC_LATENCY_CAL_STORAGE_KEY, JSON.stringify(map));
    } catch (_) {}
  }

  function loadCalibratedDeviceLatencySec(deviceLabel) {
    try {
      const raw = localStorage.getItem(SYNC_LATENCY_CAL_STORAGE_KEY);
      if (!raw) return null;
      const map = JSON.parse(raw);
      const val = Number(map[normalizeDevicePrefKey(deviceLabel)]);
      return (Number.isFinite(val) && val >= 0.005 && val <= 1.25) ? val : null;
    } catch (_) {
      return null;
    }
  }

  function extractStreamInputLatencySec(stream) {
    if (!stream || !stream.getAudioTracks) return 0;
    const trk = stream.getAudioTracks()[0];
    if (!trk || typeof trk.getSettings !== 'function') return 0;
    try {
      const s = trk.getSettings();
      const lat = Number(s && s.latency);
      if (Number.isFinite(lat) && lat > 0 && lat < 1.0) return lat;
    } catch (_) {}
    return 0;
  }

  function estimateRoundTripAudioLatencySec(ctx, streamOrTrackLatencySec = 0, deviceLabel = '') {
    const calibrated = loadCalibratedDeviceLatencySec(deviceLabel);
    const outLat = (ctx && typeof ctx.outputLatency === 'number' && ctx.outputLatency > 0)
      ? ctx.outputLatency
      : ((audio && typeof audio.getEstimatedOutputLatencySec === 'function' ? audio.getEstimatedOutputLatencySec() : 0) || 0.040);
    const baseLat = (ctx && typeof ctx.baseLatency === 'number' && ctx.baseLatency > 0) ? ctx.baseLatency : 0.010;
    const reportedInLat = (typeof streamOrTrackLatencySec === 'number' && streamOrTrackLatencySec > 0)
      ? streamOrTrackLatencySec
      : extractStreamInputLatencySec(streamOrTrackLatencySec);
    const defaultInLat = (audio && audio.isAndroidPlatform) ? 0.032 : 0.014;
    const systemEstimate = baseLat + outLat + (reportedInLat > 0 ? reportedInLat : defaultInLat);
    if (calibrated !== null && Math.abs(calibrated - systemEstimate) < 0.45) {
      return calibrated;
    }
    return Math.max(0.010, Math.min(1.25, systemEstimate));
  }

  function getMaxRecordingTimelineSec() {
    return (audio && Number(audio.maxSupportedDurationSec) > 0)
      ? Number(audio.maxSupportedDurationSec)
      : 3600;
  }

  function triggerMaxRecordingDurationAutoStop(source = 'playhead') {
    if (!isRecording || maxDurationAutoStopTriggered) return;
    maxDurationAutoStopTriggered = true;
    const maxSec = getMaxRecordingTimelineSec();
    const maxMins = Math.round(maxSec / 60);
    recDiag('REC_MAX_DURATION_AUTO_STOP', {
      source,
      maxDurationSec: maxSec,
      recordingStartPlayhead: Number((recordingStartPlayhead || 0).toFixed(3)),
      playheadPosition: Number((audio.playheadPosition || 0).toFixed(3)),
      capturedSamples: pass2AudioStore.totalSamples
    }, { level: 'info', forcePersist: true });
    showToast(`Reached maximum NANOdaw length (${maxMins}:00) — stopping and saving recording.`, 'info', 5500);
    stopRecording();
  }

  function startHudTimer() {
    if (hudTimerIntervalId) clearInterval(hudTimerIntervalId);
    if (hudTimer) hudTimer.textContent = '00:00.0';
    hudTimerIntervalId = setInterval(() => {
      if (recordingState !== 'recording_take') return;
      const elapsedSec = (performance.now() - takeStartTime) / 1000;
      const mins = Math.floor(elapsedSec / 60);
      const secs = Math.floor(elapsedSec % 60);
      const tenths = Math.floor((elapsedSec * 10) % 10);
      if (hudTimer) {
        hudTimer.textContent = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
      }
      if (isRecording && !maxDurationAutoStopTriggered && (recordingStartPlayhead + elapsedSec) >= getMaxRecordingTimelineSec()) {
        triggerMaxRecordingDurationAutoStop('hud_timer');
      }
    }, 100);
  }

  function clearActiveSyncTimers() {
    if (activeSyncSession && Array.isArray(activeSyncSession.scheduledTimerIds)) {
      for (const tid of activeSyncSession.scheduledTimerIds) {
        clearTimeout(tid);
      }
      activeSyncSession.scheduledTimerIds = [];
    }
    if (activePreludeTimerIds.length > 0) {
      for (const tid of activePreludeTimerIds) {
        clearTimeout(tid);
      }
      activePreludeTimerIds = [];
    }
  }

  let pendingPostRecordRelease = null;

  function flushPendingPostRecordReleaseImmediate(opts = {}) {
    const forRecordModal = Boolean(opts && opts.forRecordModal);
    if (!pendingPostRecordRelease) {
      if (forRecordModal) {
        audio.isDrainingRecordSession = false;
      }
      return;
    }
    const pending = pendingPostRecordRelease;
    pendingPostRecordRelease = null;
    if (pending.timerId) {
      clearTimeout(pending.timerId);
    }
    if (pending.stream) {
      try {
        pending.stream.getTracks().forEach(t => t.stop());
      } catch (_) {}
    }
    const ctxRef = audio.audioCtx || recAudioCtx;
    const curCtx = ctxRef ? (ctxRef.currentTime || 0) : 0;
    const renderedSec = Math.max(0, curCtx - pending.startCtxTime);
    const wallMs = Math.round(performance.now() - pending.startPerfMs);

    audio.isDrainingRecordSession = false;
    recDiag('REC_POST_STOP_SESSION_RELEASED', {
      reason: pending.reason,
      earlyFlush: true,
      forRecordModal,
      wallMs,
      preSwitchSilenceSec: Number(renderedSec.toFixed(3)),
      targetSilenceSec: Number(pending.targetSilenceSec.toFixed(3)),
      ctxTime: Number(curCtx.toFixed(4))
    });

    if (!forRecordModal && !isRecording && !isRecordingStarting && !isRecordSetupModalOpen()) {
      audio.isRecording = false;
      audio.isRecordingMode = false;
      if (typeof audio.setRecordingMonitorCompensation === 'function') {
        audio.setRecordingMonitorCompensation(false);
      }
      audio.setPlaybackAudioSession();
      if (typeof audio.notifyAudioSessionSwitchedDuringDrain === 'function') {
        audio.notifyAudioSessionSwitchedDuringDrain(0.45);
      }
    }
  }

  audio.onBeforePlaybackStart = () => {
    flushPendingPostRecordReleaseImmediate({ forRecordModal: false });
  };

  function schedulePostRecordSessionRelease(streamToRelease, reason = 'rec_stop') {
    if (pendingPostRecordRelease) {
      flushPendingPostRecordReleaseImmediate({ forRecordModal: true });
    }
    const ctxRef = audio.audioCtx || recAudioCtx;
    const estLatSec = (typeof audio.getEstimatedOutputLatencySec === 'function')
      ? audio.getEstimatedOutputLatencySec()
      : 0.16;
    // Pump pure 0.0 silence across the full PlayAndRecord output latency + CARingBuffer cushion
    // BEFORE stopping the mic MediaStreamTrack or switching iOS AVAudioSession back to 'playback'.
    const targetSilenceSec = Math.max(0.55, Math.min(1.05, estLatSec + 0.30));
    const startPerfMs = performance.now();
    const startCtxTime = ctxRef ? (ctxRef.currentTime || 0) : 0;
    audio.isDrainingRecordSession = true;

    const recordState = {
      timerId: null,
      stream: streamToRelease || null,
      startPerfMs,
      startCtxTime,
      targetSilenceSec,
      reason
    };
    pendingPostRecordRelease = recordState;

    const pollRelease = () => {
      if (pendingPostRecordRelease !== recordState) return;
      const curCtx = ctxRef ? (ctxRef.currentTime || 0) : 0;
      const renderedSec = Math.max(0, curCtx - startCtxTime);
      const wallMs = performance.now() - startPerfMs;

      if (ctxRef && ctxRef.state === 'running' && renderedSec < targetSilenceSec && wallMs < 1150) {
        recordState.timerId = setTimeout(pollRelease, 85);
        return;
      }

      pendingPostRecordRelease = null;
      if (recordState.stream) {
        try {
          recordState.stream.getTracks().forEach(t => t.stop());
        } catch (_) {}
      }

      audio.isDrainingRecordSession = false;
      recDiag('REC_POST_STOP_SESSION_RELEASED', {
        reason,
        earlyFlush: false,
        wallMs: Math.round(wallMs),
        preSwitchSilenceSec: Number(renderedSec.toFixed(3)),
        targetSilenceSec: Number(targetSilenceSec.toFixed(3)),
        ctxTime: Number(curCtx.toFixed(4))
      });

      if (!isRecording && !isRecordingStarting && !isRecordSetupModalOpen()) {
        audio.isRecording = false;
        audio.isRecordingMode = false;
        if (typeof audio.setRecordingMonitorCompensation === 'function') {
          audio.setRecordingMonitorCompensation(false);
        }
        audio.setPlaybackAudioSession();
        if (typeof audio.notifyAudioSessionSwitchedDuringDrain === 'function') {
          audio.notifyAudioSessionSwitchedDuringDrain(0.48);
        }
      }
    };

    recordState.timerId = setTimeout(pollRelease, 90);
  }

  function cleanupRecordingNodes(options = {}) {
    const deferSessionAndStreamRelease = Boolean(options && options.deferSessionAndStreamRelease);
    const shouldCloseModal = Boolean(options && options.closeModal);
    stopRecordingWatchdog();
    stopLiveMetronome();
    clearActiveSyncTimers();
    stopHudStageCoach();
    clearPendingWorkletFlushes('cleanup');
    clearHudSyncFeedback();
    clearHudTrianglesImmediate();
    if (recDiagCleanupTrackListeners) {
      try { recDiagCleanupTrackListeners(); } catch (_) {}
      recDiagCleanupTrackListeners = null;
    }
    if (hudTimerIntervalId) {
      clearInterval(hudTimerIntervalId);
      hudTimerIntervalId = null;
    }

    if (recWorkletNode) {
      try {
        recWorkletNode.port.postMessage({ type: 'set_config', isRecording: false, detectTransients: false });
        recWorkletNode.port.postMessage({ type: 'terminate' });
        recWorkletNode.disconnect();
      } catch (_) {}
      recWorkletNode = null;
    }

    if (recScriptProcessor) {
      try {
        recScriptProcessor.onaudioprocess = null;
        recScriptProcessor.disconnect();
      } catch (_) {}
      recScriptProcessor = null;
    }

    if (recSilentGain) {
      try { recSilentGain.disconnect(); } catch (_) {}
      recSilentGain = null;
    }

    if (recMicSource) {
      try { recMicSource.disconnect(); } catch (_) {}
      recMicSource = null;
    }

    const deferredStream = deferSessionAndStreamRelease ? recStream : null;
    if (!deferSessionAndStreamRelease && recStream) {
      try {
        recStream.getTracks().forEach(t => t.stop());
      } catch (_) {}
    }
    recStream = null;

    window.__nanodaw_processor = null;
    window.__nanodaw_stream = null;
    window.__nanodaw_mic = null;

    if (recordingHUD) {
      recordingHUD.classList.add('hidden');
      recordingHUD.style.display = 'none';
    }
    if (shouldCloseModal && recordSetupModal) {
      recordSetupModal.classList.add('hidden');
      recordSetupModal.style.display = 'none';
    }
    hideGuideTrackEmptyHintPopup(true);
    if (btnRecord) btnRecord.classList.remove('recording');
    isRecording = false;
    isRecordingStarting = false;
    escapeDiscardArmedUntil = 0;
    recordingFlowEpoch++;
    recordingState = 'idle';
    syncRecordingBusyFlag();
    if (btnStartRecordingAction) {
      syncStartRecordingButtonState();
    }
    setTransportRecordingUI(false);
    pass2StreamStartTime = null;
    pass2DownbeatScheduledTime = null;
    activeSyncSession = null;

    audio.isRecording = false;
    audio.isRecordingMode = false;

    if (deferSessionAndStreamRelease) {
      schedulePostRecordSessionRelease(deferredStream, options.releaseReason || 'rec_stop');
    } else {
      flushPendingPostRecordReleaseImmediate({ forRecordModal: false });
      audio.isDrainingRecordSession = false;
      if (typeof audio.setRecordingMonitorCompensation === 'function') {
        audio.setRecordingMonitorCompensation(false);
      }
      audio.setPlaybackAudioSession();
    }
  }

  function cancelRecording(reason = 'user_cancelled') {
    recordingFlowEpoch++;
    isRecordingStarting = false;
    isRecording = false;
    escapeDiscardArmedUntil = 0;
    syncRecordingBusyFlag();
    recDiag('REC_CANCELLED', {
      reason,
      recordingState,
      capturedSamples: totalPass2Samples,
      chunksTotal: recChunksReceivedTotal
    }, { level: 'warn', forcePersist: true });
    if (window.zoomProfiler && typeof window.zoomProfiler.endRecSession === 'function') {
      window.zoomProfiler.endRecSession('cancelled', { reason, capturedSamples: totalPass2Samples });
    }
    stopLiveMetronome();
    clearActiveSyncTimers();
    audio.isDrainingRecordSession = true;
    audio.isRecording = false;
    audio.isRecordingMode = false;
    if (typeof audio.resetLiveRecordingHorizon === 'function') {
      audio.resetLiveRecordingHorizon();
    }
    audio.stop();
    cleanupRecordingNodes({ deferSessionAndStreamRelease: true, releaseReason: 'cancel_recording', closeModal: false });
    restoreTemporaryRecordingMutes();
    restoreActiveRetakeOnAbort();
    isPracticeSyncDryRun = false;
    pass2AudioStore.reset(4);
    pass2AudioStoreR.reset(4);
    audio.seek(Math.min(recordingStartPlayhead, audio.getTotalDuration()), { allowDuringRecording: true });
    if (!audio.isPlaying && !isRecording && !isRecordingStarting) {
      releaseWakeLock();
    }
    timeline.render();
    showToast('Recording cancelled', 'info');
  }

  /**
   * Resolves the N reference sync beat timeline timestamps (in seconds) for a Guide Track.
   * Shared by both live early-warning verification and stop-time alignment.
   */
  async function resolveGuideSyncTimelinePeaks(guideIdx, firstBeat, numBeats, fallbackTempo, startPlayhead) {
    const guideTrack = audio.tracks[guideIdx];
    if (!guideTrack) {
      return { ok: false, peaksTimelineSec: [], tempo: fallbackTempo, dt: 60 / fallbackTempo, guideName: 'Guide' };
    }
    const guideName = guideTrack.name || 'Guide';
    const guideOffset = Number(guideTrack.offset) || 0;
    const projTrk = state.project?.tracks?.[guideIdx];
    const explicitMetroTempo = Number(guideTrack.tempo || projTrk?.tempo);
    const guideIsMetro = Boolean(
      (guideTrack.isMetronome || guideTrack.isGeneratedMetronome || projTrk?.isMetronome || projTrk?.isGeneratedMetronome) &&
      Number.isFinite(explicitMetroTempo) &&
      explicitMetroTempo >= 30
    );
    const tempo = (guideIsMetro ? explicitMetroTempo : null) || guideTrack.tempo || projTrk?.tempo || state.project?.tempo || state.project?.bpm || fallbackTempo || 90;
    const dt = 60 / Math.max(30, tempo);

    if (guideIsMetro) {
      const peaksTimelineSec = [];
      const startBeatIdx = Math.max(0, Math.ceil((startPlayhead - guideOffset - 0.02) / dt));
      for (let k = 0; k < numBeats; k++) {
        const beatIdx = startBeatIdx + (firstBeat - 1) + k;
        peaksTimelineSec.push(guideOffset + beatIdx * dt);
      }
      return { ok: peaksTimelineSec.length === numBeats, peaksTimelineSec, tempo, dt, guideName, guideIsMetro: true };
    }

    let guideBuffer = null;
    try {
      guideBuffer = await audio.getTrackAudioBuffer(guideIdx);
    } catch (e) {
      console.warn('Could not load guide track audio buffer for sync:', e);
    }
    if (!guideBuffer) {
      return { ok: false, peaksTimelineSec: [], tempo, dt, guideName, guideIsMetro: false };
    }

    const guidePCM = guideBuffer.numberOfChannels > 1
      ? combineStereoForPeakDetection(guideBuffer.getChannelData(0), guideBuffer.getChannelData(1))
      : guideBuffer.getChannelData(0);
    const guideSR = guideBuffer.sampleRate;
    const peaksTimelineSec = [];

    const expGuideFirstSec = Math.max(0, (startPlayhead + (firstBeat - 1) * dt) - guideOffset);
    const guideSeq = findBestTapSequence(guidePCM, guideSR, expGuideFirstSec, dt, numBeats, Math.min(0.025, getPeakThresholdLinear() * 0.6));
    if (guideSeq.peaksSec.length === numBeats) {
      for (let k = 0; k < numBeats; k++) {
        peaksTimelineSec.push(guideOffset + guideSeq.peaksSec[k]);
      }
    } else {
      const guideClaimedRanges = [];
      const exclRadiusGuide = Math.round(0.25 * dt * guideSR);
      const searchWinSecGuide = 0.70 * dt;
      let lastMetroPeakSample = null;
      for (let k = 0; k < numBeats; k++) {
        let s0, s1;
        if (lastMetroPeakSample === null) {
          const expTimelineSec = startPlayhead + (firstBeat - 1) * dt;
          const expGuideRelSec = expTimelineSec - guideOffset;
          if (expGuideRelSec < -0.2 || expGuideRelSec > guideBuffer.duration + 0.2) continue;
          s0 = Math.max(0, Math.round((expGuideRelSec - searchWinSecGuide) * guideSR));
          s1 = Math.min(guidePCM.length, Math.round((expGuideRelSec + searchWinSecGuide) * guideSR));
        } else {
          const center = lastMetroPeakSample + Math.round(dt * guideSR);
          s0 = Math.max(lastMetroPeakSample + Math.round(0.35 * dt * guideSR), center - Math.round(0.45 * dt * guideSR));
          s1 = Math.min(guidePCM.length, center + Math.round(0.45 * dt * guideSR));
        }
        if (s0 >= s1) continue;

        const pk = findTransientPeak(guidePCM, s0, s1, guideClaimedRanges);
        if (pk.found && pk.peakAbs >= 0.008 && pk.crest >= 1.2) {
          peaksTimelineSec.push(guideOffset + (pk.idx / guideSR));
          lastMetroPeakSample = pk.idx;
          guideClaimedRanges.push({
            start: Math.max(0, pk.idx - exclRadiusGuide),
            end: Math.min(guidePCM.length - 1, pk.idx + exclRadiusGuide)
          });
        }
      }
    }

    return { ok: peaksTimelineSec.length === numBeats, peaksTimelineSec, tempo, dt, guideName, guideIsMetro: false };
  }

  /**
   * Unified Single-Pass NANOdaw Sync Recording Flow.
   * Handles BOTH:
   *  - mode === 'track': Backing Track / Metronome Sync (with a Guide Track)
   *  - mode === 'synth': Metronome Synth Beats (just-in-time metronome, no guide track required;
   *    records F + N - 1 pre-take beats for peak sync, then begins real take at downbeat of F + N)
   * Includes live per-beat and post-sync-window early warnings for missed peaks.
   */
  async function startNanodawSyncRecording({ mode, guideTrackIdx = null, flowEpoch = null }) {
    const isSuperseded = () => Boolean((flowEpoch !== null && flowEpoch !== recordingFlowEpoch) || !isRecording);
    const firstBeat = Math.max(1, Math.min(64, parseInt(syncTrackFirstBeat?.value, 10) || 5));
    const numBeats = Math.max(1, Math.min(16, parseInt(syncTrackNumBeats?.value, 10) || 4));
    const preTakeBeats = (firstBeat - 1) + numBeats;
    const synthTempoInput = (mode === 'synth' && syncSynthTempo)
      ? commitRecordModalTempoInput(syncSynthTempo, { normalizeInputValue: true })
      : getAuthoritativeProjectTempo();

    let tempo = synthTempoInput;
    let dt = 60 / tempo;
    let guideName = 'Synth Metronome';
    let refTimelineSec = [];
    let guideMissingError = null;
    const guideTrackId = (mode === 'track' && guideTrackIdx !== null && audio.tracks && audio.tracks[guideTrackIdx])
      ? (audio.tracks[guideTrackIdx].trackId || null)
      : null;

    if (mode === 'track') {
      const guideRes = await resolveGuideSyncTimelinePeaks(guideTrackIdx, firstBeat, numBeats, synthTempoInput, recordingStartPlayhead);
      if (isSuperseded()) return;
      tempo = guideRes.tempo;
      dt = guideRes.dt;
      guideName = guideRes.guideName;
      refTimelineSec = guideRes.peaksTimelineSec;
      if (!guideRes.ok) {
        guideMissingError = `⚠️ Guide "${guideName}" has ${refTimelineSec.length}/${numBeats} beats at beats ${firstBeat}–${firstBeat + numBeats - 1}! Stop & choose a rhythmic guide.`;
      }
    } else {
      // Option 2 (Metronome Synth Beats): beat F + N coincides with recordingStartPlayhead,
      // so sync beat k (0..N-1) corresponds to virtual timeline position recordingStartPlayhead - (N - k) * dt.
      for (let k = 0; k < numBeats; k++) {
        refTimelineSec.push(recordingStartPlayhead - (numBeats - k) * dt);
      }
    }

    detectedIntervalSec = dt;

    pass2AudioStore.reset();
    pass2AudioStore.prepareAheadOfTime(4);
    pass2AudioStoreR.reset();
    if (activeRecordingChannelConfig && activeRecordingChannelConfig.mode === 'stereo') {
      pass2AudioStoreR.prepareAheadOfTime(4);
    }
    pass2ClickEvents = [];
    totalPass2Samples = 0;
    pass2StreamStartTime = recAudioCtx ? recAudioCtx.currentTime : null;
    pass2DownbeatScheduledTime = null;
    recordingState = (mode === 'synth') ? 'sync_preroll' : 'recording_take';

    if (hudRecStatusText) hudRecStatusText.textContent = 'SYNC';
    if (hudTimer) hudTimer.textContent = '00:00.0';
    initHudPreSyncTriangles(firstBeat - 1);

    // Beat F (k = 0) is the wide-window anchor beat so high playback/Bluetooth latency (e.g. 300–850ms on Android)
    // is absorbed cleanly on Beat F; subsequent beats (F+1 .. F+N-1) use a tighter window anchored to Beat F's arrival.
    const anchorEarlySec = Math.min(0.38 * dt, 0.22);
    const anchorLateSec = Math.min(2.10 * dt, Math.max(0.85, 1.45 * dt));
    const tightEarlySec = Math.min(0.40 * dt, 0.30);
    const tightLateSec = Math.min(0.44 * dt, 0.30);

    const session = {
      mode,
      guideTrackIdx: mode === 'track' ? guideTrackIdx : null,
      guideTrackId,
      guideName,
      deviceLabel: activeRecordingDeviceLabel,
      startPlayhead: recordingStartPlayhead,
      tempo,
      dt,
      firstBeat,
      numBeats,
      preTakeBeats,
      streamStartTime: pass2StreamStartTime || 0,
      beat1CtxTime: 0,
      downbeatCtxTime: null,
      expSyncBufferSec: new Array(numBeats).fill(0),
      refTimelineSec,
      guideMissingError,
      anchorLatencySec: null,
      liveTapMatched: new Array(numBeats).fill(false),
      syncSlotStates: new Array(numBeats).fill('pending'), // 'pending' | 'detected' | 'missed'
      syncSlotEls: new Array(numBeats).fill(null),
      beatFlushTimerIds: new Array(numBeats).fill(null),
      beatMissTimerIds: new Array(numBeats).fill(null),
      verifyFlushTimerId: null,
      verifyTimerId: null,
      liveTapTimesSec: [],
      warnedMissedBeat: false,
      earlyVerifiedResult: null,
      scheduledTimerIds: []
    };
    activeSyncSession = session;

    const scheduleSessionTimer = (fn, delayMs) => {
      const tid = setTimeout(() => {
        if (!isRecording || activeSyncSession !== session) return;
        fn();
      }, Math.max(0, delayMs));
      session.scheduledTimerIds.push(tid);
      return tid;
    };

    const cancelBeatTimers = (k) => {
      if (session.beatFlushTimerIds[k] !== null) {
        clearTimeout(session.beatFlushTimerIds[k]);
        session.beatFlushTimerIds[k] = null;
      }
      if (session.beatMissTimerIds[k] !== null) {
        clearTimeout(session.beatMissTimerIds[k]);
        session.beatMissTimerIds[k] = null;
      }
    };

    const recordSyncBeatVisual = (beatIdx, status) => {
      if (beatIdx < 0 || beatIdx >= numBeats) return;
      clearHudPreSyncResidue();

      // Ensure any earlier pending sync beats (0 .. beatIdx - 1) are placed in their rightful slots as missed (red)
      for (let j = 0; j < beatIdx; j++) {
        if (session.syncSlotStates[j] === 'pending') {
          session.syncSlotStates[j] = 'missed';
          if (hudSyncTriangles) {
            const missEl = createHudTriangleElement('red', 'sync');
            missEl.dataset.syncSlot = String(j);
            hudSyncTriangles.appendChild(missEl);
            session.syncSlotEls[j] = missEl;
          }
        }
      }

      if (status === 'detected') {
        session.liveTapMatched[beatIdx] = true;
        notifyHudStageCoachTapDetected(session.liveTapMatched.filter(Boolean).length, numBeats);
      }

      const prevState = session.syncSlotStates[beatIdx];
      if (prevState === 'pending') {
        session.syncSlotStates[beatIdx] = status;
        if (hudSyncTriangles) {
          const triEl = createHudTriangleElement(status === 'detected' ? 'green' : 'red', 'sync');
          triEl.dataset.syncSlot = String(beatIdx);
          hudSyncTriangles.appendChild(triEl);
          session.syncSlotEls[beatIdx] = triEl;
          enforceHudSyncTriangleCap();
        }
      } else if (prevState === 'missed' && status === 'detected') {
        session.syncSlotStates[beatIdx] = 'detected';
        if (session.syncSlotEls[beatIdx]) {
          setHudTriangleKind(session.syncSlotEls[beatIdx], 'green');
        }
      } else if (prevState === 'detected' && status === 'missed' && !session.liveTapMatched[beatIdx]) {
        session.syncSlotStates[beatIdx] = 'missed';
        if (session.syncSlotEls[beatIdx]) {
          setHudTriangleKind(session.syncSlotEls[beatIdx], 'red');
        }
      }
    };

    let scheduleBeatMissCheck = () => {};
    let schedulePostSyncVerification = () => {};

    const lockRealtimeAnchor = (latencySec, anchorBeatIdx = 0) => {
      if (session.anchorLatencySec !== null) return;
      session.anchorLatencySec = latencySec;
      recDiag('REC_NANODAW_SYNC_LIVE_ANCHOR', {
        mode,
        anchorBeatIdx,
        anchorBeatNumber: firstBeat + anchorBeatIdx,
        anchorLatencyMs: Math.round(latencySec * 1000)
      });

      // Tighten and anchor all remaining sync beats (anchorBeatIdx + 1 .. numBeats - 1) to Beat F's measured arrival latency
      for (let k = anchorBeatIdx + 1; k < numBeats; k++) {
        if (session.liveTapMatched[k]) continue;
        const anchoredExpK = session.expSyncBufferSec[k] + latencySec;
        scheduleBeatMissCheck(k, anchoredExpK, tightEarlySec, tightLateSec);
      }

      // Ensure authoritative post-sync verification waits until after the final anchored beat's window completes
      schedulePostSyncVerification(Math.max(0, latencySec) + tightLateSec + 0.18);
    };

    const attached = await attachRecordingPipeline({
      detectTransients: true,
      targetStore: pass2AudioStore,
      targetStoreR: pass2AudioStoreR,
      flowEpoch,
      onTransient: (now, samplePos) => {
        if (!isRecording || activeSyncSession !== session) return;
        const sr = recAudioCtx ? recAudioCtx.sampleRate : 44100;
        const secInBuf = samplePos / sr;
        const firstExp = session.expSyncBufferSec[0] || 0;
        const lastExp = session.expSyncBufferSec[numBeats - 1] || (firstExp + (numBeats - 1) * dt);
        if (secInBuf < Math.max(0, firstExp - anchorEarlySec - 0.08)) return;
        const maxTail = Math.max(anchorLateSec, session.anchorLatencySec !== null ? session.anchorLatencySec : 0) + tightLateSec + 0.30;
        if (secInBuf > lastExp + maxTail) return;

        pass2ClickEvents.push({ ctxTime: now, samplePos });
        session.liveTapTimesSec.push(secInBuf);

        let bestK = -1;

        if (session.syncSlotStates[0] === 'pending') {
          // Beat F (k = 0) is the anchor beat: seek across the full wide latency window without letting Beat F+1 steal it
          const min0 = Math.max(0, firstExp - anchorEarlySec);
          const max0 = firstExp + anchorLateSec;
          if (secInBuf >= min0 && secInBuf <= max0) {
            bestK = 0;
          }
        } else if (session.anchorLatencySec !== null) {
          // Subsequent beats (F+1 .. F+N-1): tighter window anchored directly by Beat F's arrival latency
          let bestDist = Infinity;
          for (let k = 1; k < numBeats; k++) {
            if (session.liveTapMatched[k]) continue;
            const anchoredExpK = session.expSyncBufferSec[k] + session.anchorLatencySec;
            const minK = anchoredExpK - tightEarlySec;
            const maxK = anchoredExpK + tightLateSec;
            if (secInBuf >= minK && secInBuf <= maxK) {
              const dist = Math.abs(secInBuf - anchoredExpK);
              if (dist < bestDist) {
                bestDist = dist;
                bestK = k;
              }
            }
          }
        } else {
          // Fallback if Beat F timed out completely with zero tap: let the first heard beat establish the latency anchor
          for (let k = 1; k < numBeats; k++) {
            if (session.liveTapMatched[k] || session.syncSlotStates[k] !== 'pending') continue;
            const expK = session.expSyncBufferSec[k];
            if (secInBuf >= Math.max(0, expK - anchorEarlySec) && secInBuf <= expK + anchorLateSec) {
              bestK = k;
              break;
            }
          }
        }

        if (bestK >= 0) {
          cancelBeatTimers(bestK);
          recordSyncBeatVisual(bestK, 'detected');
          if (session.anchorLatencySec === null) {
            lockRealtimeAnchor(secInBuf - session.expSyncBufferSec[bestK], bestK);
          }
        }
        recDiag('REC_NANODAW_SYNC_LIVE_TAP', {
          mode,
          matchedBeatIdx: bestK,
          secInBuf: Number(secInBuf.toFixed(3)),
          anchorLatencySec: session.anchorLatencySec !== null ? Number(session.anchorLatencySec.toFixed(3)) : null,
          samplePos
        });
      }
    });
    if (!attached || isSuperseded()) return;

    window.__nanodaw_stream = recStream;
    window.__nanodaw_mic = recMicSource;

    const nowAfterAttach = recAudioCtx ? recAudioCtx.currentTime : 0;
    if (pass2StreamStartTime === null) {
      pass2StreamStartTime = nowAfterAttach;
    }
    session.streamStartTime = pass2StreamStartTime;

    if (mode === 'track') {
      session.beat1CtxTime = nowAfterAttach;
      for (let k = 0; k < numBeats; k++) {
        session.expSyncBufferSec[k] = refTimelineSec[k] !== undefined
          ? Math.max(0, refTimelineSec[k] - recordingStartPlayhead)
          : ((firstBeat - 1) + k) * dt;
      }

      if (hudRecStatusText) hudRecStatusText.textContent = 'SYNC';

      if (Math.abs((audio.playheadPosition || 0) - recordingStartPlayhead) > 0.001) {
        audio.seek(recordingStartPlayhead, { allowDuringRecording: true });
      }
      recDiag('REC_NANODAW_SYNC_BEGIN', {
        mode: 'track',
        guideTrackIdx,
        guideName,
        tempo,
        firstBeat,
        numBeats,
        playhead: recordingStartPlayhead,
        channelConfig: activeRecordingChannelConfig,
        ctx: inspectAudioCtx(recAudioCtx)
      }, {
        stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_TAKE_START : undefined,
        extraData: guideTrackIdx,
        forcePersist: true
      });
      audio.play();
      const playSchedLeadSec = Math.max(0, (audio.playbackStartTime || nowAfterAttach) - session.streamStartTime);
      session.beat1CtxTime = audio.playbackStartTime || nowAfterAttach;
      for (let k = 0; k < numBeats; k++) {
        const baseRelSec = refTimelineSec[k] !== undefined
          ? Math.max(0, refTimelineSec[k] - recordingStartPlayhead)
          : ((firstBeat - 1) + k) * dt;
        session.expSyncBufferSec[k] = baseRelSec + playSchedLeadSec;
      }
      takeStartTime = performance.now();
      startHudTimer();
      startHudStageCoach({
        ctx: recAudioCtx,
        beat1CtxTime: session.beat1CtxTime,
        dt,
        firstBeat,
        numBeats,
        isSyncMode: true,
        isPracticeDryRun: isPracticeSyncDryRun
      });

      if (isPracticeSyncDryRun) {
        const dryRunEndSec = (session.expSyncBufferSec[numBeats - 1] || ((firstBeat - 1 + numBeats - 1) * dt)) + dt + 0.22;
        scheduleSessionTimer(() => {
          if (isRecording && isPracticeSyncDryRun) stopRecording();
        }, dryRunEndSec * 1000);
      }

      if (guideMissingError) {
        session.warnedMissedBeat = true;
        setHudSyncWarning(guideMissingError, true);
        showToast(guideMissingError, 'warning', 7000);
      }
    } else {
      // Option 2: Metronome Synth Beats (Just-In-Time Metronome, single-pass, no guide track required)
      const beat1CtxTime = nowAfterAttach + 0.35; // Brief lead-in so initial (F - 1) green triangles are visible before Beat 1
      const downbeatCtxTime = beat1CtxTime + preTakeBeats * dt; // Beat F + N downbeat!
      session.beat1CtxTime = beat1CtxTime;
      session.downbeatCtxTime = downbeatCtxTime;
      pass2DownbeatScheduledTime = downbeatCtxTime;

      for (let k = 0; k < numBeats; k++) {
        session.expSyncBufferSec[k] = Math.max(0, (beat1CtxTime - session.streamStartTime) + ((firstBeat - 1) + k) * dt);
      }

      const takeMetroEnabled = Boolean(syncMetronomeOn && syncMetronomeOn.checked);
      const takeMetroVol = parseDbToLinear(syncMetronomeVolume ? syncMetronomeVolume.value : '0dB');

      // Early beats (1 .. F + N - 1) ALWAYS play the just-in-time metronome;
      // from beat F + N onwards, metronome continues ONLY if takeMetroEnabled is true (at takeMetroVol).
      startLiveMetronome(beat1CtxTime, tempo, takeMetroVol, {
        preTakeBeats,
        firstSyncBeatIdx: firstBeat - 1,
        takeEnabled: takeMetroEnabled
      });

      // Start playhead timeline & any existing project tracks right at the Beat F + N downbeat (recordingStartPlayhead)!
      // In Practice Sync dry-run mode, skip playing existing tracks and auto-finish right after the 4 sync taps!
      if (!isPracticeSyncDryRun) {
        if (Math.abs((audio.playheadPosition || 0) - recordingStartPlayhead) > 0.001) {
          audio.seek(recordingStartPlayhead, { allowDuringRecording: true });
        }
        audio.play(downbeatCtxTime);
      }

      startHudStageCoach({
        ctx: recAudioCtx,
        beat1CtxTime,
        dt,
        firstBeat,
        numBeats,
        isSyncMode: true,
        isPracticeDryRun: isPracticeSyncDryRun
      });

      if (hudRecStatusText) hudRecStatusText.textContent = isPracticeSyncDryRun ? 'TEST' : 'SYNC';
      if (hudTimer) hudTimer.textContent = '00:00.0';

      recDiag('REC_NANODAW_SYNC_BEGIN', {
        mode: 'synth',
        isPracticeSyncDryRun,
        tempo,
        firstBeat,
        numBeats,
        preTakeBeats,
        takeStartBeat: preTakeBeats + 1,
        takeMetroEnabled,
        playhead: recordingStartPlayhead,
        channelConfig: activeRecordingChannelConfig,
        ctx: inspectAudioCtx(recAudioCtx)
      }, {
        stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_TAKE_START : undefined,
        forcePersist: true
      });

      const downbeatDelayMs = (downbeatCtxTime - (recAudioCtx ? recAudioCtx.currentTime : nowAfterAttach)) * 1000;
      if (isPracticeSyncDryRun) {
        // Auto-stop dry run ~220ms after the Beat F+N downbeat so all N sync taps (including Bluetooth latency) are captured & scored!
        const estRtSec = estimateRoundTripAudioLatencySec(recAudioCtx, activeRecordingInputLatencySec, activeRecordingDeviceLabel);
        const dryRunStopDelayMs = Math.max(100, downbeatDelayMs + Math.round((Math.min(0.65, estRtSec) + 0.24) * 1000));
        scheduleSessionTimer(() => {
          if (isRecording && isPracticeSyncDryRun) {
            stopRecording();
          }
        }, dryRunStopDelayMs);
      } else {
        // Transition to live take recording on the downbeat of Beat F + N!
        scheduleSessionTimer(() => {
          recordingState = 'recording_take';
          takeStartTime = performance.now();
          startHudTimer();
          if (!session.warnedMissedBeat && hudRecStatusText) {
            hudRecStatusText.textContent = 'REC';
          }
          recDiag('REC_SYNTH_SYNC_TAKE_DOWNBEAT', {
            takeStartBeat: preTakeBeats + 1,
            ctxTime: recAudioCtx ? Number(recAudioCtx.currentTime.toFixed(4)) : null,
            scheduledDownbeatTime: Number(downbeatCtxTime.toFixed(4)),
            prerollSamples: pass2AudioStore.totalSamples
          }, { forcePersist: true });
        }, downbeatDelayMs);
      }
    }

    startRecordingWatchdog();

    // --- Unified Pre-Sync Countdown (3.a & 3.b): (F - 1) green triangles, disappearing 1 per beat from the right down to 0 ---
    const refNowCtx = recAudioCtx ? recAudioCtx.currentTime : nowAfterAttach;
    const firstSyncStreamTime = session.streamStartTime + (session.expSyncBufferSec[0] || ((firstBeat - 1) * dt));
    for (let b = 0; b < firstBeat - 1; b++) {
      const preSyncBeatStreamTime = firstSyncStreamTime - ((firstBeat - 1) - b) * dt;
      const rawPreDelayMs = (preSyncBeatStreamTime - refNowCtx) * 1000;
      // When Beat 1 is at t=0 in Track Sync mode, keep a brief 160ms visual beat so the initial count is seen before Beat 1 pops it
      const preDelayMs = (b === 0 && rawPreDelayMs < 160) ? Math.min(160, Math.max(40, dt * 280)) : rawPreDelayMs;
      const remainingAfterBeat = (firstBeat - 1) - (b + 1);
      scheduleSessionTimer(() => {
        syncHudPreSyncRemaining(remainingAfterBeat);
      }, preDelayMs);
    }

    // --- Unified Sync Beat Cues & Latency-Anchored Realtime Green/Red Triangles (3.c) ---
    // Clear pre-sync countdown residue right when Beat F begins
    const firstCueDelayMs = (firstSyncStreamTime - refNowCtx) * 1000;
    scheduleSessionTimer(() => {
      clearHudPreSyncResidue();
    }, firstCueDelayMs);

    scheduleBeatMissCheck = (k, centerBufSec, earlyHalfSec, lateHalfSec, retryCount = 0) => {
      cancelBeatTimers(k);
      const beatNumber = firstBeat + k;
      const nowCtx = recAudioCtx ? recAudioCtx.currentTime : refNowCtx;
      const deadlineStreamTime = session.streamStartTime + centerBufSec + lateHalfSec;
      const minRetryDelayMs = retryCount > 0 ? 125 : 0;
      const checkDelayMs = Math.max(minRetryDelayMs, (deadlineStreamTime - nowCtx) * 1000);
      const flushDelayMs = Math.max(0, checkDelayMs - 25);

      session.beatFlushTimerIds[k] = scheduleSessionTimer(() => {
        if (!session.liveTapMatched[k] && recWorkletNode) {
          try { recWorkletNode.port.postMessage({ type: 'flush' }); } catch (_) {}
        }
      }, flushDelayMs);

      session.beatMissTimerIds[k] = scheduleSessionTimer(() => {
        session.beatFlushTimerIds[k] = null;
        session.beatMissTimerIds[k] = null;
        if (session.liveTapMatched[k]) return;

        if (session.guideMissingError) {
          recordSyncBeatVisual(k, 'missed');
          return;
        }

        // Verify against captured raw PCM slice around centerBufSec before declaring a missed beat
        const sr = recAudioCtx ? recAudioCtx.sampleRate : 44100;
        const minWindowEndSamples = Math.round((centerBufSec + lateHalfSec - 0.015) * sr);
        if (pass2AudioStore.totalSamples < minWindowEndSamples && retryCount < 4) {
          if (recWorkletNode) {
            try { recWorkletNode.port.postMessage({ type: 'flush' }); } catch (_) {}
          }
          scheduleBeatMissCheck(k, centerBufSec, earlyHalfSec, lateHalfSec, retryCount + 1);
          return;
        }
        const s0 = Math.max(0, Math.round((centerBufSec - earlyHalfSec) * sr));
        const s1 = Math.min(pass2AudioStore.totalSamples, Math.round((centerBufSec + lateHalfSec + 0.03) * sr));
        if (s1 > s0 + 32) {
          const subL = pass2AudioStore.toFlatArray(s0, s1);
          const isSt = (activeRecordingChannelConfig && activeRecordingChannelConfig.mode === 'stereo' && pass2AudioStoreR.totalSamples >= s1);
          const subPCM = isSt ? combineStereoForPeakDetection(subL, pass2AudioStoreR.toFlatArray(s0, s1)) : subL;
          const minPk = Math.max(0.006, getPeakThresholdLinear() * 0.60);
          const pk = findTransientPeak(subPCM, 0, subPCM.length);
          if (pk.found && pk.peakAbs >= minPk && pk.crest >= 1.75) {
            const pkSec = (s0 + pk.idx) / sr;
            recordSyncBeatVisual(k, 'detected');
            if (session.anchorLatencySec === null) {
              lockRealtimeAnchor(pkSec - session.expSyncBufferSec[k], k);
            }
            return;
          }
        }

        recordSyncBeatVisual(k, 'missed');
        const heardSoFar = session.liveTapMatched.slice(0, k + 1).filter(Boolean).length;
        const warnMsg = `Missed sync tap on beat ${beatNumber} (${heardSoFar} of ${k + 1} detected).`;
        const firstWarning = !session.warnedMissedBeat;
        session.warnedMissedBeat = true;
        setHudSyncWarning(warnMsg, firstWarning);
        if (firstWarning) {
          showToast(`⚠️ Missed sync tap on beat ${beatNumber}! Stop now to retry or lower threshold.`, 'warning', 5500);
        }
        recDiag('REC_SYNC_EARLY_BEAT_MISSED', {
          mode,
          missedBeatNumber: beatNumber,
          syncIndex: k,
          heardSoFar,
          anchorLatencySec: session.anchorLatencySec !== null ? Number(session.anchorLatencySec.toFixed(3)) : null,
          peakSensDb
        }, { level: 'warn', forcePersist: true });

        // If Beat F (k = 0) expired its entire wide window with zero tap, arm wide fallback checks for remaining beats
        if (k === 0 && session.anchorLatencySec === null) {
          for (let m = 1; m < numBeats; m++) {
            if (!session.liveTapMatched[m] && session.beatMissTimerIds[m] === null) {
              scheduleBeatMissCheck(m, session.expSyncBufferSec[m], anchorEarlySec, anchorLateSec);
            }
          }
        }
      }, checkDelayMs);
    };

    // --- Authoritative Post-Sync-Window Verification on Raw Captured PCM ---
    const lastSyncStreamSec = session.streamStartTime + (session.expSyncBufferSec[numBeats - 1] || ((preTakeBeats - 1) * dt));
    schedulePostSyncVerification = (waitAfterLastSyncSec) => {
      if (session.verifyFlushTimerId !== null) {
        clearTimeout(session.verifyFlushTimerId);
        session.verifyFlushTimerId = null;
      }
      if (session.verifyTimerId !== null) {
        clearTimeout(session.verifyTimerId);
        session.verifyTimerId = null;
      }

      const nowCtx = recAudioCtx ? recAudioCtx.currentTime : refNowCtx;
      const targetStreamSec = lastSyncStreamSec + waitAfterLastSyncSec;
      const verifyFlushDelayMs = Math.max(0, (targetStreamSec - nowCtx) * 1000 - 30);
      const verifyDelayMs = Math.max(0, (targetStreamSec - nowCtx) * 1000);

      session.verifyFlushTimerId = scheduleSessionTimer(() => {
        if (recWorkletNode) {
          try { recWorkletNode.port.postMessage({ type: 'flush' }); } catch (_) {}
        }
      }, verifyFlushDelayMs);

      session.verifyTimerId = scheduleSessionTimer(() => {
        session.verifyFlushTimerId = null;
        session.verifyTimerId = null;
        if (recWorkletNode) {
          try { recWorkletNode.port.postMessage({ type: 'set_config', detectTransients: false }); } catch (_) {}
        }
        if (session.guideMissingError) return;

        const sr = recAudioCtx ? recAudioCtx.sampleRate : 44100;
        const expFirstSec = session.expSyncBufferSec[0] || 0;
        const maxWindowSample = Math.min(
          pass2AudioStore.totalSamples,
          Math.round((expFirstSec + (numBeats + 2.0) * dt) * sr)
        );
        const sliceL = pass2AudioStore.toFlatArray(0, maxWindowSample);
        const isSt = (activeRecordingChannelConfig && activeRecordingChannelConfig.mode === 'stereo' && pass2AudioStoreR.totalSamples > 0);
        const sliceR = isSt ? pass2AudioStoreR.toFlatArray(0, Math.min(maxWindowSample, pass2AudioStoreR.totalSamples)) : null;
        const detectPCM = sliceR ? combineStereoForPeakDetection(sliceL, sliceR) : sliceL;

        const res = detectSyncTapPeaks(detectPCM, sr, expFirstSec, dt, numBeats, getPeakThresholdLinear());
        if (res.peaksSec.length === numBeats) {
          const estLatSec = res.peaksSec[0] - expFirstSec;
          const estLatMs = Math.round(estLatSec * 1000);
          if (mode === 'synth' && estLatSec > 0.005 && estLatSec < 1.25) {
            saveCalibratedDeviceLatencySec(session.deviceLabel || activeRecordingDeviceLabel, estLatSec);
          }
          session.earlyVerifiedResult = {
            ok: true,
            foundCount: numBeats,
            peaksSec: res.peaksSec,
            estLatencyMs: estLatMs,
            reason: null
          };
          session.warnedMissedBeat = false;
          for (let k = 0; k < numBeats; k++) {
            cancelBeatTimers(k);
            recordSyncBeatVisual(k, 'detected');
          }
          clearHudSyncFeedback();
          if (recordingHUD) recordingHUD.classList.add('sync-locked');
          if (hudRecStatusText && recordingState === 'recording_take') {
            hudRecStatusText.textContent = 'REC';
          }
          scheduleSessionTimer(() => {
            if (recordingHUD) recordingHUD.classList.remove('sync-locked');
            if (hudRecStatusText && !session.warnedMissedBeat) {
              hudRecStatusText.textContent = 'REC';
            }
          }, 1400);
          recDiag('REC_SYNC_EARLY_VERIFY_LOCKED', {
            mode,
            numBeats,
            method: res.method,
            estLatencyMs: estLatMs,
            peaksSec: res.peaksSec.map(v => Number(v.toFixed(4)))
          }, { forcePersist: true });
        } else {
          const foundCount = res.peaksSec.length;
          const failMsg = `Sync incomplete: ${foundCount} of ${numBeats} peaks detected.`;
          session.earlyVerifiedResult = {
            ok: false,
            foundCount,
            peaksSec: res.peaksSec,
            estLatencyMs: null,
            reason: failMsg
          };
          for (let k = 0; k < numBeats; k++) {
            cancelBeatTimers(k);
            if (!session.liveTapMatched[k]) {
              recordSyncBeatVisual(k, 'missed');
            }
          }
          const firstWarn = !session.warnedMissedBeat;
          session.warnedMissedBeat = true;
          setHudSyncWarning(failMsg, firstWarn);
          if (firstWarn) {
            showToast(`⚠️ Sync incomplete: only ${foundCount} of ${numBeats} tap peaks detected! Stop now to retry.`, 'warning', 8000);
          }
          recDiag('REC_SYNC_EARLY_VERIFY_FAILED', {
            mode,
            foundCount,
            numBeats,
            peakSensDb,
            peaksSec: res.peaksSec.map(v => Number(v.toFixed(4)))
          }, { level: 'warn', forcePersist: true });
        }
      }, verifyDelayMs);
    };

    // Initially arm Beat F (k = 0) with the wide anchor window; once Beat F arrives, lockRealtimeAnchor()
    // immediately schedules tighter anchored windows for F+1 .. F+N-1 and tightens post-sync verification!
    scheduleBeatMissCheck(0, session.expSyncBufferSec[0] || 0, anchorEarlySec, anchorLateSec);
    schedulePostSyncVerification(anchorLateSec + tightLateSec + 0.20);
  }

  async function startRecordingFlow() {
    if (isRecording) {
      stopRecording();
      return;
    }
    if (isProcessingTake) {
      showToast('Finalizing previous recording — please wait a moment.', 'info', 2500);
      return;
    }

    const maxTimelineSec = getMaxRecordingTimelineSec();
    if ((audio.playheadPosition || 0) >= maxTimelineSec - 0.5) {
      const maxMins = Math.round(maxTimelineSec / 60);
      isRecordingStarting = false;
      syncRecordingBusyFlag();
      audio.isRecording = false;
      audio.isRecordingMode = false;
      cleanupRecordingNodes({ closeModal: false });
      showToast(`Playhead is at the maximum ${maxMins}:00 project length. Rewind or seek earlier to record.`, 'warning', 4500);
      return;
    }
    maxDurationAutoStopTriggered = false;

    const deviceId = recordDeviceSelect ? recordDeviceSelect.value : '';
    const rawDeviceLabel = getSelectedDeviceRawLabel();
    const selectedOptionText = (recordDeviceSelect && recordDeviceSelect.selectedOptions && recordDeviceSelect.selectedOptions[0])
      ? recordDeviceSelect.selectedOptions[0].textContent
      : rawDeviceLabel;
    activeRecordingDeviceLabel = rawDeviceLabel || selectedOptionText || 'Microphone';
    activeRecordingInputLatencySec = 0;
    activeRecordingChannelConfig = parseChannelSelection(recordChannelSelect ? recordChannelSelect.value : 'mono:0');
    const useNanodawSync = record2PassSync ? record2PassSync.checked : true;
    const isTrackGuide = guideModeTrack ? guideModeTrack.checked : false;
    const selectedGuideTrackIdx = syncGuideTrackSelect ? syncGuideTrackSelect.value : '';
    let useAutoGain = recordAutoGain ? recordAutoGain.checked : false;
    if (activeRecordingChannelConfig.neededChannels > 1 && useAutoGain) {
      // Never enable WebRTC AutoGain when capturing discrete multi-channel inputs (prevents mono downmixing on Android/Desktop)
      useAutoGain = false;
    }
    const useInternalGain = Boolean(recordInternalGain && recordInternalGain.checked);

    recChunksReceivedTotal = 0;
    recFirstChunkLogged = false;
    lastWorkletDiagReport = null;

    if (window.zoomProfiler && typeof window.zoomProfiler.beginRecSession === 'function') {
      window.zoomProfiler.beginRecSession({
        selectedDeviceIdPrefix: deviceId ? String(deviceId).slice(0, 12) : '',
        selectedDeviceLabel: rawDeviceLabel || selectedOptionText,
        channelSelection: activeRecordingChannelConfig,
        useAutoGain,
        useInternalGain,
        useNanodawSync,
        guideMode: useNanodawSync ? (isTrackGuide ? 'track_sync' : 'synth_beats_sync') : 'no_sync',
        selectedGuideTrackIdx,
        startPlayhead: Number((audio.playheadPosition || 0).toFixed(3)),
        hadPrewarmedStream: Boolean(recStream && recStream.active)
      });
    }

    const myFlowEpoch = ++recordingFlowEpoch;
    isRecordingStarting = true;
    syncRecordingBusyFlag();
    requestWakeLock();
    const isFlowCancelled = () => (myFlowEpoch !== recordingFlowEpoch);

    try {
      // 1. Flush any lingering post-stop session release and enter recording mode ('play-and-record')
      flushPendingPostRecordReleaseImmediate({ forRecordModal: true });
      audio.isDrainingRecordSession = false;
      audio.isRecordingMode = true;
      audio.isRecording = true;
      audio.setPlayAndRecordAudioSession();
      recordingStartPlayhead = audio.playheadPosition || 0;

      // Clear previous sync lines when a new recording begins
      if (timeline && timeline.clearSyncLines) {
        timeline.clearSyncLines();
      }

      // 2. Obtain master AudioContext and ensure it is active
      recAudioCtx = audio.getOrCreateAudioContext();
      recDiag('REC_FLOW_CTX_OBTAINED', inspectAudioCtx(recAudioCtx), {
        stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_AUDIO_CTX_INIT : undefined,
        extraData: recAudioCtx ? recAudioCtx.sampleRate : 0,
        forcePersist: true
      });

      if (recAudioCtx.state === 'suspended' || recAudioCtx.state === 'interrupted') {
        const resumeStart = performance.now();
        recDiag('REC_FLOW_CTX_RESUME_START', { stateBefore: recAudioCtx.state }, {
          stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_AUDIO_CTX_RESUME : undefined,
          phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.START : 0,
          forcePersist: true
        });
        await recAudioCtx.resume();
        if (isFlowCancelled()) return;
        const resumeDur = Number((performance.now() - resumeStart).toFixed(2));
        recDiag('REC_FLOW_CTX_RESUME_DONE', {
          durationMs: resumeDur,
          ctx: inspectAudioCtx(recAudioCtx)
        }, {
          stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_AUDIO_CTX_RESUME : undefined,
          phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.END : 1,
          duration: resumeDur,
          forcePersist: true
        });
      }
      const targetSampleRate = recAudioCtx ? recAudioCtx.sampleRate : undefined;

      // 3. Acquire mic stream: reuse pre-warmed stream transferred from VU meter monitor if active, matches selected device, & has enough channels!
      const hasLiveStream = Boolean(recStream && recStream.active && recStream.getAudioTracks().length > 0 && recStream.getAudioTracks()[0].readyState === 'live');
      const existingTrackDevId = hasLiveStream ? (recStream.getAudioTracks()[0].getSettings?.()?.deviceId || '') : '';
      const matchesRequestedDevice = !deviceId || !existingTrackDevId || deviceId === 'default' || existingTrackDevId === deviceId;
      const existingCh = hasLiveStream ? getStreamActualChannels(recStream) : 0;
      const isStreamSufficient = hasLiveStream && matchesRequestedDevice && (existingCh >= activeRecordingChannelConfig.neededChannels);
      if (hasLiveStream && !isStreamSufficient) {
        recDiag('REC_FLOW_STREAM_UPGRADE_NEEDED', {
          existingCh,
          matchesRequestedDevice,
          neededChannels: activeRecordingChannelConfig.neededChannels,
          channelSelection: activeRecordingChannelConfig
        }, { forcePersist: true });
        try { recStream.getTracks().forEach(t => t.stop()); } catch (_) {}
        recStream = null;
      }

      if (isStreamSufficient) {
        const streamSpec = inspectMediaStream(recStream);
        const actualSR = streamSpec.tracks?.[0]?.settings?.sampleRate || 0;
        recDiag('REC_FLOW_STREAM_REUSED', {
          stream: streamSpec,
          channelSelection: activeRecordingChannelConfig,
          ctxSampleRate: targetSampleRate,
          sampleRateMismatch: Boolean(actualSR && targetSampleRate && actualSR !== targetSampleRate)
        }, {
          stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_STREAM_REUSED : undefined,
          extraData: actualSR,
          forcePersist: true
        });
      } else {
        recStream = await acquireMultiChannelMicStream({
          deviceId,
          deviceLabel: rawDeviceLabel || selectedOptionText,
          useAutoGain,
          channelSel: activeRecordingChannelConfig,
          targetSampleRate,
          exactDevice: Boolean(deviceId),
          diagPrefix: 'REC_FLOW_GUM'
        });
        if (isFlowCancelled()) {
          if (recStream) {
            try { recStream.getTracks().forEach(t => t.stop()); } catch (_) {}
            recStream = null;
          }
          return;
        }
        if (isIOSorIPad() && typeof audio.stabilizeOutputAfterCaptureInit === 'function') {
          const stabStart = performance.now();
          await audio.stabilizeOutputAfterCaptureInit();
          if (isFlowCancelled()) return;
          recDiag('REC_FLOW_IOS_OUTPUT_STABILIZED', {
            durationMs: Number((performance.now() - stabStart).toFixed(2)),
            ctxState: recAudioCtx ? recAudioCtx.state : 'none'
          }, { forcePersist: true });
        }
      }

      // Verify acquired stream's actual deviceId and real hardware channel count against user selection (M3 & M4)
      const devVerify = verifyAcquiredStreamDevice(recStream, deviceId, activeRecordingDeviceLabel);
      if (devVerify.actualLabel) {
        activeRecordingDeviceLabel = devVerify.actualLabel;
      }
      const actualStreamCh = getStreamActualChannels(recStream);
      if (actualStreamCh < activeRecordingChannelConfig.neededChannels) {
        const fallbackSelStr = (actualStreamCh >= 2 && activeRecordingChannelConfig.mode === 'stereo') ? 'stereo:0:1' : 'mono:0';
        const prevCfg = activeRecordingChannelConfig;
        activeRecordingChannelConfig = parseChannelSelection(fallbackSelStr);
        if (recordChannelSelect && Array.from(recordChannelSelect.options).some(o => o.value === fallbackSelStr)) {
          recordChannelSelect.value = fallbackSelStr;
        }
        recDiag('REC_CHANNEL_DOWNGRADED_TO_HARDWARE', {
          requested: prevCfg,
          actualStreamCh,
          applied: activeRecordingChannelConfig
        }, { level: 'warn', forcePersist: true });
        showToast(
          `⚠️ Selected channel (${prevCfg.raw}) exceeds active stream (${actualStreamCh} ch) — recording ${activeRecordingChannelConfig.mode === 'stereo' ? 'Stereo 1/2' : 'Input 1 (Mono)'}.`,
          'warning',
          5200
        );
      }
      activeRecordingInputLatencySec = extractStreamInputLatencySec(recStream);

      // Ensure backing-track chunks at recordingStartPlayhead are decoded before scheduling take downbeat (M16)
      if (audio.tracks && audio.tracks.length > 0 && typeof audio.ensurePlayheadChunksReady === 'function') {
        await audio.ensurePlayheadChunksReady(recordingStartPlayhead, 1800);
        if (isFlowCancelled()) {
          if (recStream) {
            try { recStream.getTracks().forEach(t => t.stop()); } catch (_) {}
            recStream = null;
          }
          return;
        }
      }

      // Attach track-level mute / unmute / ended listeners for live USB disconnect / route-change tracking
      if (recDiagCleanupTrackListeners) {
        try { recDiagCleanupTrackListeners(); } catch (_) {}
      }
      recDiagCleanupTrackListeners = attachStreamTrackListeners(recStream, 'recording');

      const activeStreamSpec = inspectMediaStream(recStream);
      const firstTrackSettings = activeStreamSpec.tracks?.[0]?.settings || {};
      recDiag('REC_TRACK_SETTINGS_SNAPSHOT', {
        trackSettings: firstTrackSettings,
        channelSelection: activeRecordingChannelConfig,
        ctx: inspectAudioCtx(recAudioCtx)
      }, {
        stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_TRACK_SETTINGS : undefined,
        extraData: firstTrackSettings.sampleRate || 0,
        forcePersist: true
      });

      isRecording = true;
      isRecordingStarting = false;
      syncRecordingBusyFlag();
      const activeDevFlags = classifyInputDeviceLabel(rawDeviceLabel || selectedOptionText);
      const enableIosRecMonitorBoost = Boolean(isIOSorIPad() && !activeDevFlags.isUsb);
      if (typeof audio.setRecordingMonitorCompensation === 'function') {
        audio.setRecordingMonitorCompensation(enableIosRecMonitorBoost);
      }
      recDiag('REC_MONITOR_COMPENSATION_STATE', {
        enabled: enableIosRecMonitorBoost,
        isUsb: activeDevFlags.isUsb,
        deviceLabel: rawDeviceLabel || selectedOptionText
      });

      // Stop the dialog silent loop and always give the main AudioEngine ~150ms of silent breathing room during the state transition
      if (typeof audio.stopDialogSilenceLoop === 'function') {
        audio.stopDialogSilenceLoop();
      }
      if (typeof audio.primeEngineForRecording === 'function') {
        const primeStart = performance.now();
        await audio.primeEngineForRecording(150);
        if (isFlowCancelled() || !isRecording) return;
        recDiag('REC_ENGINE_PRIMED_SILENCE', {
          durationMs: Number((performance.now() - primeStart).toFixed(2)),
          targetPrimeMs: 150
        }, { forcePersist: true });
      }

      setTransportRecordingUI(true);
      if (btnRecord) btnRecord.classList.add('recording');
      if (recordingHUD) {
        recordingHUD.classList.remove('hidden');
        recordingHUD.style.display = 'flex';
      }

      if (useNanodawSync) {
        if (isTrackGuide) {
          if (selectedGuideTrackIdx !== '') {
            await startNanodawSyncRecording({ mode: 'track', guideTrackIdx: parseInt(selectedGuideTrackIdx, 10), flowEpoch: myFlowEpoch });
          } else {
            recDiag('REC_ABORT_NO_GUIDE_TRACK', {}, { level: 'warn', forcePersist: true });
            if (window.zoomProfiler && typeof window.zoomProfiler.endRecSession === 'function') {
              window.zoomProfiler.endRecSession('aborted', { reason: 'no_guide_track_selected' });
            }
            audio.isRecording = false;
            audio.isRecordingMode = false;
            if (typeof audio.resetLiveRecordingHorizon === 'function') {
              audio.resetLiveRecordingHorizon();
            }
            audio.setPlaybackAudioSession();
            cleanupRecordingNodes({ closeModal: false });
            if (!audio.isPlaying) releaseWakeLock();
            showToast('Please select a guide track, generate a Metronome track, or choose Metronome Synth Beats.', 'warning', 4500);
            return;
          }
        } else {
          await startNanodawSyncRecording({ mode: 'synth', flowEpoch: myFlowEpoch });
        }
      } else {
        await startStandardPrelude(myFlowEpoch);
      }
    } catch (err) {
      console.error('Failed to start recording:', err);
      recDiag('REC_FLOW_FATAL_ERROR', {
        name: err && err.name ? err.name : undefined,
        message: err && err.message ? err.message : String(err),
        stack: err && err.stack ? String(err.stack).slice(0, 500) : undefined,
        ctx: inspectAudioCtx(recAudioCtx)
      }, {
        level: 'error',
        stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_ERROR : undefined,
        forcePersist: true
      });
      if (window.zoomProfiler && typeof window.zoomProfiler.endRecSession === 'function') {
        window.zoomProfiler.endRecSession('error', { error: err && err.message ? err.message : String(err) });
      }
      audio.isRecording = false;
      audio.isRecordingMode = false;
      if (typeof audio.resetLiveRecordingHorizon === 'function') {
        audio.resetLiveRecordingHorizon();
      }
      audio.setPlaybackAudioSession();
      cleanupRecordingNodes({ closeModal: false });
      restoreTemporaryRecordingMutes();
      restoreActiveRetakeOnAbort();
      isPracticeSyncDryRun = false;
      if (!audio.isPlaying) releaseWakeLock();
      showToast(`Microphone error: ${err.message}`, 'error', 4500);
    }
  }

  // --- Standard Recording Mode (Without NANOdaw Sync: 4 count-in synth clicks, system-latency placement) ---
  async function startStandardPrelude(flowEpoch = null) {
    const isSuperseded = () => Boolean((flowEpoch !== null && flowEpoch !== recordingFlowEpoch) || !isRecording);
    if (!recAudioCtx || recAudioCtx.state === 'closed') {
      recAudioCtx = audio.getOrCreateAudioContext();
    }
    if (recAudioCtx.state === 'suspended' || recAudioCtx.state === 'interrupted') {
      await recAudioCtx.resume();
      if (isSuperseded()) return;
    }

    const tempo = (singleMetronomeOn && singleMetronomeOn.checked && singleMetronomeTempo)
      ? commitRecordModalTempoInput(singleMetronomeTempo, { normalizeInputValue: true })
      : getAuthoritativeProjectTempo();
    const dt = 60 / tempo;
    detectedIntervalSec = dt;

    pass2AudioStore.reset(4);
    pass2AudioStore.prepareAheadOfTime(4);
    pass2AudioStoreR.reset(4);
    if (activeRecordingChannelConfig && activeRecordingChannelConfig.mode === 'stereo') {
      pass2AudioStoreR.prepareAheadOfTime(4);
    }
    pass2ClickEvents = [];
    totalPass2Samples = 0;
    pass2StreamStartTime = recAudioCtx ? recAudioCtx.currentTime : null;
    recordingState = 'pass2_prelude';

    if (hudRecStatusText) hudRecStatusText.textContent = 'REC';
    if (hudTimer) hudTimer.textContent = '00:00.0';
    initHudPreSyncTriangles(4);

    const attached = await attachRecordingPipeline({
      detectTransients: false,
      targetStore: pass2AudioStore,
      targetStoreR: pass2AudioStoreR,
      flowEpoch
    });
    if (!attached || isSuperseded()) return;

    window.__nanodaw_stream = recStream;
    window.__nanodaw_mic = recMicSource;

    startRecordingWatchdog();
    clearActiveSyncTimers();

    const startPreludeTime = recAudioCtx.currentTime + 0.35;
    startHudStageCoach({
      ctx: recAudioCtx,
      beat1CtxTime: startPreludeTime,
      dt,
      firstBeat: 5,
      numBeats: 0,
      isSyncMode: false,
      isPracticeDryRun: false
    });
    recDiag('REC_STD_PRELUDE_START', {
      tempoBpm: tempo,
      dtSec: Number(dt.toFixed(4)),
      startPreludeTime: Number(startPreludeTime.toFixed(4)),
      ctx: inspectAudioCtx(recAudioCtx)
    }, {
      stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_PASS2_START : undefined,
      forcePersist: true
    });
    for (let i = 0; i < 4; i++) {
      const beatTime = startPreludeTime + i * dt;
      playSynthBeep(beatTime, i === 3 ? 1800 : 900, 0.08);

      const delayMs = Math.max(0, (beatTime - recAudioCtx.currentTime) * 1000);
      const remaining = 4 - (i + 1);
      const preTid = setTimeout(() => {
        if (isSuperseded() || recordingState !== 'pass2_prelude') return;
        syncHudPreSyncRemaining(remaining);
      }, delayMs);
      activePreludeTimerIds.push(preTid);
    }

    const downbeatTime = startPreludeTime + 4 * dt;
    pass2DownbeatScheduledTime = downbeatTime;

    if (Math.abs((audio.playheadPosition || 0) - recordingStartPlayhead) > 0.001) {
      audio.seek(recordingStartPlayhead, { allowDuringRecording: true });
    }
    audio.play(downbeatTime);

    // Live metronome during take if requested in non-sync mode
    const shouldSingleMetro = (singleMetronomeOn && singleMetronomeOn.checked);
    if (shouldSingleMetro) {
      const metroVol = parseDbToLinear(singleMetronomeVolume ? singleMetronomeVolume.value : '0dB');
      startLiveMetronome(downbeatTime, tempo, metroVol);
    }

    const downbeatDelay = Math.max(0, (downbeatTime - recAudioCtx.currentTime) * 1000);
    const downbeatTid = setTimeout(() => {
      if (isSuperseded() || recordingState !== 'pass2_prelude') return;
      recordingState = 'recording_take';
      clearHudPreSyncResidue();
      recDiag('REC_TAKE_LIVE_DOWNBEAT', {
        mode: 'no_sync',
        ctxTime: recAudioCtx ? Number(recAudioCtx.currentTime.toFixed(4)) : null,
        scheduledDownbeatTime: Number(downbeatTime.toFixed(4)),
        preludeSamplesCaptured: pass2AudioStore.totalSamples
      }, {
        stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_TAKE_START : undefined,
        forcePersist: true
      });
      if (hudRecStatusText) hudRecStatusText.textContent = 'REC';
      takeStartTime = performance.now();
      startHudTimer();

      if (shouldSingleMetro && !liveMetronomeIntervalId) {
        const metroVol = parseDbToLinear(singleMetronomeVolume ? singleMetronomeVolume.value : '0dB');
        startLiveMetronome(recAudioCtx.currentTime, tempo, metroVol);
      }
    }, downbeatDelay);
    activePreludeTimerIds.push(downbeatTid);
  }

  // --- Stop Recording & Add New Track (Zero-Extra-Copy Chunked Materialization & Immutable Snapshot) ---
  async function stopRecording() {
    if (!isRecording) return;
    const stopStartPerf = performance.now();
    const stateAtStop = recordingState;
    recDiag('REC_STOP_BEGIN', {
      stateAtStop,
      pass2Samples: pass2AudioStore.totalSamples,
      pass2SamplesR: pass2AudioStoreR.totalSamples,
      channelConfig: activeRecordingChannelConfig,
      chunksReceived: recChunksReceivedTotal,
      lastWorkletDiag: lastWorkletDiagReport,
      ctx: inspectAudioCtx(recAudioCtx)
    }, {
      stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_STOP_BEGIN : undefined,
      phase: window.PROFILER_PHASE ? window.PROFILER_PHASE.START : 0,
      forcePersist: true
    });

    recordingFlowEpoch++;
    isRecordingStarting = false;
    isRecording = false; // Immediately disable to prevent re-entrant calls
    isProcessingTake = true;
    escapeDiscardArmedUntil = 0;
    syncRecordingBusyFlag();
    setTransportRecordingUI(false);

    // CRITICAL: Keep iOS AVAudioSession in 'play-and-record' while stopping & draining backing-track playback FIRST!
    // Switching navigator.audioSession.type to 'playback' before CARingBuffer drains causes CoreAudio to freeze
    // ctx.currentTime for ~1.9s mid-route-switch, trapping ~300-600ms of music in the output FIFO!
    audio.isDrainingRecordSession = true;
    audio.isRecording = false;
    audio.isRecordingMode = false;

    stopLiveMetronome();
    clearActiveSyncTimers();
    audio.stop();

    // 1. Immediately hide all recording overlays and stop timer
    if (recordingHUD) {
      recordingHUD.classList.add('hidden');
      recordingHUD.style.display = 'none';
    }
    if (btnRecord) btnRecord.classList.remove('recording');
    if (hudTimerIntervalId) {
      clearInterval(hudTimerIntervalId);
      hudTimerIntervalId = null;
    }

    // 2. Snapshot ALL mutable timing, channel, guide, and DSP parameters BEFORE any await!
    const startPlayheadSnap = Number(recordingStartPlayhead) || 0;
    const useInternalGainSnap = Boolean(recordInternalGain && recordInternalGain.checked);
    const sampleRateSnap = (recAudioCtx && recAudioCtx.sampleRate) ? recAudioCtx.sampleRate : 44100;
    const ctxSnap = recAudioCtx;
    const deviceLabelSnap = activeRecordingDeviceLabel;
    const inputLatencySecSnap = activeRecordingInputLatencySec;
    const scheduledDownbeatTime = pass2DownbeatScheduledTime;
    const streamStartTime = pass2StreamStartTime;
    const dtSnap = detectedIntervalSec > 0 ? detectedIntervalSec : (60 / getAuthoritativeProjectTempo());
    const recChCfg = { ...(activeRecordingChannelConfig || { raw: 'mono:0', mode: 'mono', ch: 0, left: 0, right: 0, neededChannels: 1 }) };
    const isStereoTake = (recChCfg.mode === 'stereo');
    const syncSessionSnapshot = activeSyncSession
      ? {
          ...activeSyncSession,
          expSyncBufferSec: Array.isArray(activeSyncSession.expSyncBufferSec) ? activeSyncSession.expSyncBufferSec.slice() : [],
          refTimelineSec: Array.isArray(activeSyncSession.refTimelineSec) ? activeSyncSession.refTimelineSec.slice() : []
        }
      : null;

    // 3. Flush trailing partial buffer from AudioWorklet and await explicit flush_ack (M1)
    let flushAck = { acked: false, reason: 'no_worklet' };
    if (recWorkletNode) {
      try {
        if (isRealtimeTracingEnabled()) {
          recWorkletNode.port.postMessage({ type: 'ping_diag' });
        }
        flushAck = await flushWorkletAndAwaitAck(recWorkletNode, 320);
        if (isRealtimeTracingEnabled() && recWorkletNode) {
          recWorkletNode.port.postMessage({ type: 'dump_stream_telemetry' });
        }
      } catch (_) {}
    } else {
      await new Promise(r => setTimeout(r, 24));
    }
    const workletDiagSnap = lastWorkletDiagReport;
    const streamAnomaliesSnap = hasRecordedStreamAnomalies(workletDiagSnap);

    recDiag('REC_STOP_FLUSHED', {
      flushAck,
      pass2SamplesAfterFlush: pass2AudioStore.totalSamples,
      pass2SamplesRAfterFlush: pass2AudioStoreR.totalSamples,
      chunksReceived: recChunksReceivedTotal,
      streamAnomaliesSnap,
      lastWorkletDiag: workletDiagSnap
    }, { forcePersist: true });

    // 4. Disconnect & terminate capture graph nodes immediately while deferring MediaStreamTrack.stop() & 'playback' session switch
    cleanupRecordingNodes({ deferSessionAndStreamRelease: true, releaseReason: 'stop_recording', closeModal: false });

    let endSessionLogged = false;
    const logRecSessionEnd = (outcome, meta = {}) => {
      endSessionLogged = true;
      if (window.zoomProfiler && typeof window.zoomProfiler.endRecSession === 'function') {
        window.zoomProfiler.endRecSession(outcome, meta);
      }
    };

    const isDryRunSnap = Boolean(isPracticeSyncDryRun);
    isPracticeSyncDryRun = false;
    restoreTemporaryRecordingMutes();

    const stopCtx = {
      startPlayheadSnap,
      useInternalGainSnap,
      sampleRateSnap,
      ctxSnap,
      deviceLabelSnap,
      inputLatencySecSnap,
      scheduledDownbeatTime,
      streamStartTime,
      dtSnap,
      recChCfg,
      isStereoTake,
      streamAnomaliesSnap,
      stopStartPerf,
      isDryRunSnap,
      logRecSessionEnd
    };

    try {
      // Practice Sync Dry Run: Score the N sync taps & calibrate latency without adding any track!
      if (isDryRunSnap && syncSessionSnapshot) {
        await evaluatePracticeSyncDryRun(syncSessionSnapshot, stopCtx);
        return;
      }

      // Discard cleanly if stopped during pre-take count-in / sync preroll before the real downbeat (M7)
      if (syncSessionSnapshot && syncSessionSnapshot.mode === 'synth' && stateAtStop === 'sync_preroll') {
        const startBeatNum = syncSessionSnapshot.preTakeBeats + 1;
        recDiag('REC_SYNTH_STOPPED_BEFORE_TAKE_DOWNBEAT', {
          takeStartBeat: startBeatNum,
          capturedSamples: pass2AudioStore.totalSamples
        }, { level: 'info', forcePersist: true });
        logRecSessionEnd('stopped_during_preroll', { takeStartBeat: startBeatNum });
        restoreActiveRetakeOnAbort();
        audio.seek(startPlayheadSnap, { allowDuringRecording: true });
        showToast(`Stopped before beat ${startBeatNum} downbeat — take discarded.`, 'info', 3500);
        return;
      }

      if (!syncSessionSnapshot && stateAtStop === 'pass2_prelude') {
        recDiag('REC_STD_STOPPED_DURING_PRELUDE', {
          capturedSamples: pass2AudioStore.totalSamples
        }, { level: 'info', forcePersist: true });
        logRecSessionEnd('stopped_during_prelude', { capturedSamples: pass2AudioStore.totalSamples });
        restoreActiveRetakeOnAbort();
        audio.seek(startPlayheadSnap, { allowDuringRecording: true });
        showToast('Stopped during count-in — take discarded.', 'info', 3500);
        return;
      }

      if (pass2AudioStore.totalSamples > 0) {
        if (syncSessionSnapshot) {
          await processNanodawSyncTake(syncSessionSnapshot, stopCtx);
          return;
        }

        // Non-sync mode: single-pass 4-beep count-in using calibrated or system+input round-trip latency (M13)
        const ctx = audio.getOrCreateAudioContext() || ctxSnap;
        const sysLatency = estimateRoundTripAudioLatencySec(ctx, inputLatencySecSnap, deviceLabelSnap);
        let projectedDownbeatSample = 0;
        if (scheduledDownbeatTime && streamStartTime && scheduledDownbeatTime > streamStartTime) {
          projectedDownbeatSample = Math.round((scheduledDownbeatTime - streamStartTime + sysLatency) * sampleRateSnap);
        } else {
          projectedDownbeatSample = Math.round((0.35 + 4 * dtSnap + sysLatency) * sampleRateSnap);
        }

        const trimSamples = Math.max(0, projectedDownbeatSample);
        const materialized = materializeRecordedTakeChunksFromStores({
          ctx,
          storeL: pass2AudioStore,
          storeR: pass2AudioStoreR,
          trimSamples,
          isStereoTake,
          sampleRate: sampleRateSnap,
          useInternalGain: useInternalGainSnap,
          streamAnomalies: streamAnomaliesSnap
        });

        if (!materialized) {
          logRecSessionEnd('too_short', { capturedSamples: pass2AudioStore.totalSamples });
          restoreActiveRetakeOnAbort();
          audio.seek(startPlayheadSnap, { allowDuringRecording: true });
          showToast('Recording was too short to save.', 'info', 3500);
          return;
        }

        const finalized = commitRecordedTakeOrReplaceRetake({
          defaultNamePrefix: 'Recorded Take',
          chunks: materialized.chunks,
          duration: materialized.duration,
          offsetSec: startPlayheadSnap,
          preferredInsertIdx: null
        });
        const takeName = finalized.takeName;

        const totalStopDur = Number((performance.now() - stopStartPerf).toFixed(2));
        const takeDurationSec = Number(materialized.duration.toFixed(3));
        recDiag('REC_STOP_COMPLETE', {
          takeName,
          takeDurationSec,
          channels: materialized.channels,
          channelConfig: recChCfg,
          sampleRate: sampleRateSnap,
          offsetSec: startPlayheadSnap,
          sysLatencyMs: Math.round(sysLatency * 1000),
          stopProcessingMs: totalStopDur
        }, {
          stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_STOP_COMPLETE : undefined,
          duration: totalStopDur,
          forcePersist: true
        });
        logRecSessionEnd('completed', {
          takeName,
          takeDurationSec,
          channels: materialized.channels,
          sampleRate: sampleRateSnap,
          stopProcessingMs: totalStopDur
        });

        const chTag = materialized.channels === 2 ? ' · Stereo' : '';
        showToast(`${finalized.wasReplaced ? 'Replaced' : 'Added'} "${takeName}" (${materialized.duration.toFixed(1)}s${chTag})!`, 'success', 4000);
        audio.seek(startPlayheadSnap, { allowDuringRecording: true });
        timeline.render();
        timeline.renderWaveforms();
        timeline.updateInspectorPane();
        if (timeline.scrollToStart) timeline.scrollToStart();
        showPostTakeReviewBar({
          trackId: finalized.trackId,
          trackName,
          offsetSec: startPlayheadSnap,
          durationSec: materialized.duration
        });
      } else {
        restoreActiveRetakeOnAbort();
        logRecSessionEnd('empty_capture', { capturedSamples: 0 });
      }
    } catch (procErr) {
      console.error('Error finalizing recorded take:', procErr);
      recDiag('REC_STOP_PROCESSING_ERROR', {
        message: procErr && procErr.message ? procErr.message : String(procErr),
        remainingSamples: pass2AudioStore.totalSamples
      }, { level: 'error', forcePersist: true });

      let salvaged = false;
      try {
        if (pass2AudioStore.totalSamples >= Math.round(sampleRateSnap * 0.1)) {
          const ctx = audio.getOrCreateAudioContext() || ctxSnap;
          const rawMat = materializeRecordedTakeChunksFromStores({
            ctx,
            storeL: pass2AudioStore,
            storeR: pass2AudioStoreR,
            trimSamples: 0,
            isStereoTake,
            sampleRate: sampleRateSnap,
            useInternalGain: false,
            streamAnomalies: false
          });
          if (rawMat) {
            recordedTakesCount++;
            const salvageName = `Recorded Take ${recordedTakesCount} (Raw)`;
            audio.addRecordedTrackChunks(salvageName, rawMat.chunks, rawMat.duration, startPlayheadSnap, '#ef4444');
            timeline.render();
            timeline.renderWaveforms();
            timeline.updateInspectorPane();
            salvaged = true;
            logRecSessionEnd('salvaged_raw_after_error', { takeName: salvageName, error: String(procErr) });
            showToast(`⚠️ Sync/DSP failed (${procErr.message}) — saved raw take "${salvageName}".`, 'warning', 6000);
          }
        }
      } catch (_) {}

      if (!salvaged) {
        restoreActiveRetakeOnAbort();
        logRecSessionEnd('processing_error', { error: procErr && procErr.message ? procErr.message : String(procErr) });
        showToast(`Error processing recording: ${procErr && procErr.message ? procErr.message : procErr}`, 'error', 5500);
      }
    } finally {
      pass2AudioStore.reset(4);
      pass2AudioStoreR.reset(4);
      if (typeof audio.resetLiveRecordingHorizon === 'function') {
        audio.resetLiveRecordingHorizon();
      }
      isProcessingTake = false;
      syncRecordingBusyFlag();
      syncStartRecordingButtonState();
      if (!endSessionLogged) {
        logRecSessionEnd('completed_cleanup');
      }
      if (!audio.isPlaying && !isRecording && !isRecordingStarting) {
        releaseWakeLock();
      }
      timeline.render();
    }
  }

  /**
   * Unified Single-Pass NANOdaw Sync Take Alignment & Post-Processing.
   * Extracts ONLY the short sync-search prefix (~4-8s) for peak detection, then streams 20-second
   * AudioBuffer chunks directly from BatchedAudioStore segments without flattening the full take.
   */
  async function processNanodawSyncTake(syncSession, stopCtx) {
    const { mode, firstBeat, numBeats, preTakeBeats } = syncSession;
    const {
      startPlayheadSnap,
      useInternalGainSnap,
      sampleRateSnap: sampleRate,
      ctxSnap,
      deviceLabelSnap,
      inputLatencySecSnap,
      isStereoTake,
      streamAnomaliesSnap,
      stopStartPerf,
      logRecSessionEnd
    } = stopCtx;
    const isTrackMode = (mode === 'track');
    const totalRawSamplesL = pass2AudioStore.totalSamples;

    let resolvedGuideIdx = syncSession.guideTrackIdx;
    if (isTrackMode && syncSession.guideTrackId && Array.isArray(audio.tracks)) {
      const byId = audio.tracks.findIndex(t => t && t.trackId === syncSession.guideTrackId);
      if (byId >= 0) resolvedGuideIdx = byId;
    }

    if (totalRawSamplesL < Math.round(sampleRate * 0.1)) {
      pass2AudioStore.reset(4);
      pass2AudioStoreR.reset(4);
      restoreActiveRetakeOnAbort();
      logRecSessionEnd('too_short', { totalRawSamplesL });
      showToast('Recording was too short to save.', 'info', 3500);
      return;
    }

    let tempo = syncSession.tempo || 90;
    let dt = syncSession.dt || (60 / tempo);
    let guideName = syncSession.guideName || 'Synth Metronome';
    let refTimelineSec = [];
    let guideOk = true;

    if (isTrackMode) {
      const guideRes = await resolveGuideSyncTimelinePeaks(resolvedGuideIdx, firstBeat, numBeats, tempo, startPlayheadSnap);
      tempo = guideRes.tempo;
      dt = guideRes.dt;
      guideName = guideRes.guideName;
      refTimelineSec = guideRes.peaksTimelineSec;
      guideOk = guideRes.ok;
    } else {
      for (let k = 0; k < numBeats; k++) {
        refTimelineSec.push(startPlayheadSnap - (numBeats - k) * dt);
      }
    }

    const expFirstTakeSec = isTrackMode
      ? (refTimelineSec.length > 0 ? Math.max(0, refTimelineSec[0] - startPlayheadSnap) : ((firstBeat - 1) * dt))
      : (syncSession.expSyncBufferSec && syncSession.expSyncBufferSec.length > 0
          ? syncSession.expSyncBufferSec[0]
          : (0.35 + (firstBeat - 1) * dt));

    // Extract ONLY the bounded sync-search window (~4-8s) instead of flattening the entire multi-minute take!
    const maxSyncSearchSamples = Math.min(
      totalRawSamplesL,
      Math.round((expFirstTakeSec + (numBeats + 1.95) * dt) * sampleRate)
    );
    const searchSliceL = pass2AudioStore.toFlatArray(0, maxSyncSearchSamples);
    const searchSliceR = (isStereoTake && pass2AudioStoreR.totalSamples > 0)
      ? pass2AudioStoreR.toFlatArray(0, Math.min(maxSyncSearchSamples, pass2AudioStoreR.totalSamples))
      : null;
    const detectSlicePCM = (searchSliceR && searchSliceR.length > 0)
      ? combineStereoForPeakDetection(searchSliceL, searchSliceR)
      : searchSliceL;
    const userThreshLinear = getPeakThresholdLinear();

    const detRes = detectSyncTapPeaks(detectSlicePCM, sampleRate, expFirstTakeSec, dt, numBeats, userThreshLinear);
    const takePeaksSec = detRes.peaksSec;
    const takeOk = (takePeaksSec.length === numBeats);

    recDiag('REC_NANODAW_SYNC_PEAKS', {
      mode,
      tempo,
      dtSec: Number(dt.toFixed(4)),
      firstBeat,
      numBeats,
      isStereoTake,
      peakSensDb,
      thresholdLinear: Number(userThreshLinear.toFixed(5)),
      expFirstTakeSec: Number(expFirstTakeSec.toFixed(3)),
      method: detRes.method,
      candidatesCount: detRes.candidatesCount,
      refTimelineSec: refTimelineSec.map(v => Number(v.toFixed(4))),
      takePeaksSec: takePeaksSec.map(v => Number(v.toFixed(4)))
    }, { forcePersist: true });

    const ctx = audio.getOrCreateAudioContext() || ctxSnap;

    // Failure Handling if N distinct sync peaks were not detected
    if (!guideOk || !takeOk) {
      let reason = '';
      if (isTrackMode && !guideOk && !takeOk) {
        reason = `Could not detect all ${numBeats} required sync peaks in BOTH guide track "${guideName}" (detected ${refTimelineSec.length} of ${numBeats}) and your recording (detected ${takePeaksSec.length} of ${numBeats}).`;
      } else if (isTrackMode && !guideOk) {
        reason = `Could not detect all ${numBeats} distinct peaks in guide track "${guideName}" at beats ${firstBeat}–${firstBeat + numBeats - 1} (detected ${refTimelineSec.length} of ${numBeats}). Make sure the guide track has clear beats at those positions.`;
      } else {
        reason = `Could not detect all ${numBeats} distinct tap peaks in your recording (detected ${takePeaksSec.length} of ${numBeats} around beats ${firstBeat}–${firstBeat + numBeats - 1} at ${peakSensDb} dB threshold). Try lowering the sensitivity slider on the VU meter or tapping closer to the mic.`;
      }

      if (isTrackMode) {
        const added = fallbackAddTrackFromStores(0, resolvedGuideIdx, stopCtx);
        if (added) {
          const alertMsg = `NANOdaw Sync Notice:\n\n${reason}\n\nThe track has been added directly below "${guideName}" at playhead (${startPlayheadSnap.toFixed(2)}s) without alignment shift.`;
          setTimeout(() => { alert(alertMsg); }, 50);
          showToast('Sync incomplete: track placed without shift', 'warning', 6000);
        } else {
          logRecSessionEnd('too_short_fallback', { totalRawSamplesL });
          showToast('Recording was too short to save.', 'info', 3500);
        }
      } else {
        const sysLatency = estimateRoundTripAudioLatencySec(ctx, inputLatencySecSnap, deviceLabelSnap);
        const nominalDownbeatSec = (syncSession.downbeatCtxTime && syncSession.streamStartTime !== null)
          ? Math.max(0, (syncSession.downbeatCtxTime - syncSession.streamStartTime) + sysLatency)
          : ((0.35 + preTakeBeats * dt) + sysLatency);
        const fbTrim = Math.min(totalRawSamplesL, Math.max(0, Math.round(nominalDownbeatSec * sampleRate)));
        if (totalRawSamplesL <= fbTrim + Math.round(0.1 * sampleRate)) {
          pass2AudioStore.reset(4);
          pass2AudioStoreR.reset(4);
          restoreActiveRetakeOnAbort();
          logRecSessionEnd('sync_missed_no_take_audio', { foundPeaks: takePeaksSec.length, numBeats });
          showToast(`Sync missed (${takePeaksSec.length}/${numBeats}) and no audio recorded after beat ${preTakeBeats + 1}.`, 'warning', 5500);
          return;
        }
        const added = fallbackAddTrackFromStores(fbTrim, null, stopCtx);
        if (added) {
          const alertMsg = `NANOdaw Sync Notice:\n\n${reason}\n\nPre-roll beats 1–${preTakeBeats} were trimmed using round-trip audio latency and the take (from beat ${preTakeBeats + 1}) was placed at playhead (${startPlayheadSnap.toFixed(2)}s).`;
          setTimeout(() => { alert(alertMsg); }, 50);
          showToast('Sync incomplete: placed using round-trip latency fallback', 'warning', 6000);
        }
      }
      return;
    }

    // Save measured per-device round-trip latency from clean NANOdaw Sync lock (M13)
    if (!isTrackMode && syncSession.expSyncBufferSec && syncSession.expSyncBufferSec.length === numBeats) {
      let latSum = 0;
      for (let k = 0; k < numBeats; k++) {
        latSum += (takePeaksSec[k] - syncSession.expSyncBufferSec[k]);
      }
      const meanMeasuredLatSec = latSum / numBeats;
      if (meanMeasuredLatSec > 0.005 && meanMeasuredLatSec < 1.25) {
        saveCalibratedDeviceLatencySec(deviceLabelSnap, meanMeasuredLatSec);
      }
    }

    // Unified Success Alignment across ALL N detected sync beats
    let offsetSum = 0;
    for (let k = 0; k < numBeats; k++) {
      offsetSum += (refTimelineSec[k] - takePeaksSec[k]);
    }
    const targetOffset = offsetSum / numBeats;

    let trimSamples = 0;
    let trimmedSec = 0;
    let finalOffset = 0;

    if (isTrackMode) {
      const lastTapSec = takePeaksSec[numBeats - 1];
      const tapDecayMargin = Math.min(0.20, 0.35 * dt);
      const calibEndSec = lastTapSec + tapDecayMargin;
      if (totalRawSamplesL / sampleRate > calibEndSec + 0.1) {
        trimSamples = Math.round(calibEndSec * sampleRate);
      }
      trimmedSec = trimSamples / sampleRate;
      finalOffset = targetOffset + trimmedSec;
    } else {
      const downbeatTakeSec = startPlayheadSnap - targetOffset;
      trimSamples = Math.max(0, Math.round(downbeatTakeSec * sampleRate));
      if (totalRawSamplesL <= trimSamples + Math.round(0.1 * sampleRate)) {
        pass2AudioStore.reset(4);
        pass2AudioStoreR.reset(4);
        restoreActiveRetakeOnAbort();
        logRecSessionEnd('stopped_before_downbeat_audio', { preTakeBeats });
        audio.seek(startPlayheadSnap, { allowDuringRecording: true });
        showToast(`Stopped before recording past beat ${preTakeBeats + 1} downbeat — nothing saved.`, 'info', 4000);
        return;
      }
      trimmedSec = trimSamples / sampleRate;
      finalOffset = targetOffset + trimmedSec;
      if (Math.abs(finalOffset - startPlayheadSnap) < (1.5 / sampleRate)) {
        finalOffset = startPlayheadSnap;
      }
    }

    if (finalOffset < 0) {
      const extraTrim = Math.min(Math.max(0, totalRawSamplesL - trimSamples), Math.round(-finalOffset * sampleRate));
      trimSamples += extraTrim;
      trimmedSec += extraTrim / sampleRate;
      finalOffset = 0;
    }

    const materialized = materializeRecordedTakeChunksFromStores({
      ctx,
      storeL: pass2AudioStore,
      storeR: pass2AudioStoreR,
      trimSamples,
      isStereoTake,
      sampleRate,
      useInternalGain: useInternalGainSnap,
      streamAnomalies: streamAnomaliesSnap
    });

    if (!materialized) {
      restoreActiveRetakeOnAbort();
      logRecSessionEnd('too_short_after_trim', { totalRawSamplesL, trimSamples });
      audio.seek(startPlayheadSnap, { allowDuringRecording: true });
      showToast('Recording was too short to save.', 'info', 3500);
      return;
    }

    const defaultInsertIdx = (isTrackMode && resolvedGuideIdx !== null && resolvedGuideIdx >= 0) ? (resolvedGuideIdx + 1) : null;
    const finalized = commitRecordedTakeOrReplaceRetake({
      defaultNamePrefix: 'Recorded Take',
      chunks: materialized.chunks,
      duration: materialized.duration,
      offsetSec: finalOffset,
      preferredInsertIdx: defaultInsertIdx
    });
    const takeName = finalized.takeName;
    const insertIdx = finalized.insertedIndex;

    audio.seek(startPlayheadSnap, { allowDuringRecording: true });
    timeline.render();
    timeline.renderWaveforms();

    if (isTrackMode && resolvedGuideIdx !== null && resolvedGuideIdx >= 0) {
      const recPeaksTimelineSec = takePeaksSec.map(tSec => finalOffset + (tSec - trimmedSec));
      timeline.setSyncLines({
        metroTrackIndex: resolvedGuideIdx,
        recTrackIndex: insertIdx,
        metroPeaksTimelineSec: refTimelineSec,
        recPeaksTimelineSec
      });
    } else {
      timeline.clearSyncLines();
    }

    timeline.updateInspectorPane();
    if (timeline.scrollToStart) timeline.scrollToStart();
    showPostTakeReviewBar({
      trackId: finalized.trackId,
      trackName,
      offsetSec: finalOffset,
      durationSec: materialized.duration
    });

    const chTag = materialized.channels === 2 ? ' (Stereo)' : '';
    if (isTrackMode) {
      showToast(`Sync locked! "${takeName}"${chTag} aligned with "${guideName}" (${numBeats} beats)!`, 'success', 5000);
    } else {
      showToast(`Sync locked! "${takeName}"${chTag} synchronized at beat ${preTakeBeats + 1} downbeat!`, 'success', 5000);
    }

    const takeDurationSec = Number(materialized.duration.toFixed(3));
    const totalStopDur = Number((performance.now() - stopStartPerf).toFixed(2));
    recDiag('REC_NANODAW_SYNC_COMPLETE', {
      mode,
      takeName,
      takeDurationSec,
      channels: materialized.channels,
      sampleRate,
      finalOffset: Number(finalOffset.toFixed(4)),
      trimmedSec: Number(trimmedSec.toFixed(4)),
      syncBeats: numBeats,
      stopProcessingMs: totalStopDur
    }, {
      stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_STOP_COMPLETE : undefined,
      duration: totalStopDur,
      forcePersist: true
    });
    logRecSessionEnd(`completed_${mode}_sync`, {
      takeName,
      takeDurationSec,
      channels: materialized.channels,
      sampleRate,
      finalOffset: Number(finalOffset.toFixed(4))
    });
  }

  function fallbackAddTrackFromStores(trimSamples, guideIdx, stopCtx) {
    const {
      startPlayheadSnap,
      useInternalGainSnap,
      sampleRateSnap: sampleRate,
      ctxSnap,
      isStereoTake,
      streamAnomaliesSnap,
      logRecSessionEnd
    } = stopCtx;
    const ctx = audio.getOrCreateAudioContext() || ctxSnap;
    const materialized = materializeRecordedTakeChunksFromStores({
      ctx,
      storeL: pass2AudioStore,
      storeR: pass2AudioStoreR,
      trimSamples,
      isStereoTake,
      sampleRate,
      useInternalGain: useInternalGainSnap,
      streamAnomalies: streamAnomaliesSnap
    });
    if (!materialized) {
      restoreActiveRetakeOnAbort();
      return false;
    }

    const defaultInsertIdx = (guideIdx !== null && guideIdx !== undefined && guideIdx >= 0) ? guideIdx + 1 : audio.tracks.length;
    const finalized = commitRecordedTakeOrReplaceRetake({
      defaultNamePrefix: 'Recorded Take',
      chunks: materialized.chunks,
      duration: materialized.duration,
      offsetSec: startPlayheadSnap,
      preferredInsertIdx: defaultInsertIdx
    });
    const takeName = finalized.takeName;

    const takeDurationSec = Number(materialized.duration.toFixed(3));
    recDiag('REC_NANODAW_SYNC_FALLBACK_ADDED', {
      takeName,
      takeDurationSec,
      channels: materialized.channels,
      sampleRate,
      guideIdx
    }, {
      level: 'warn',
      stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_STOP_COMPLETE : undefined,
      forcePersist: true
    });
    logRecSessionEnd('completed_fallback_unshifted', {
      takeName,
      takeDurationSec,
      channels: materialized.channels,
      sampleRate
    });

    timeline.clearSyncLines();
    audio.seek(startPlayheadSnap, { allowDuringRecording: true });
    timeline.render();
    timeline.renderWaveforms();
    timeline.updateInspectorPane();
    showPostTakeReviewBar({
      trackId: finalized.trackId,
      trackName,
      offsetSec: startPlayheadSnap,
      durationSec: materialized.duration
    });
    return true;
  }

  if (btnRecord) {
    btnRecord.addEventListener('click', () => {
      if (isRecording) {
        stopRecording();
        return;
      }
      if (isRecordingStarting) {
        cancelRecording('record_btn_during_start');
        return;
      }
      if (isProcessingTake) {
        showToast('Finalizing previous recording — please wait a moment.', 'info', 2500);
        return;
      }
      if (isRecordSetupModalOpen()) {
        return;
      }
      {
        recDiag('REC_MODAL_OPEN', {
          playhead: Number((audio.playheadPosition || 0).toFixed(3)),
          trackCount: audio.tracks ? audio.tracks.length : 0,
          ctx: inspectAudioCtx(audio.audioCtx)
        }, {
          stepId: window.PROFILER_STEP ? window.PROFILER_STEP.REC_MODAL_OPEN : undefined,
          forcePersist: true
        });
        if (audio.isPlaying) {
          audio.pause();
        }
        flushPendingPostRecordReleaseImmediate({ forRecordModal: true });
        invalidateDialogEngineReady();
        disposeReusableEnumeratedStream();
        if (micPermissionState === 'denied') {
          micPermissionState = 'unknown';
        }
        setVUMeterPermissionDeniedUI(false);
        audio.isRecordingMode = true;
        audio.setPlayAndRecordAudioSession();
        populateSyncGuideTracks();
        resetPreRecTapTest();
        updateRecordModalToggles();
        initAutoGainDefault();
        switchRecordModalTab('record');

        // Lock Start Recording with hourglass immediately until play(silence), record capture, and permissions are all live
        hideGuideTrackEmptyHintPopup(true);
        syncStartRecordingButtonState();

        // Proactively pre-allocate standby buffers, unlock AudioContext on user gesture, and pre-warm AudioWorklet!
        pass2AudioStore.prepareAheadOfTime(4);
        pass2AudioStoreR.prepareAheadOfTime(2);
        const preCtx = audio.getOrCreateAudioContext();
        audio.ensureAudioContextUnlocked();
        if (preCtx) {
          ensureRecorderWorklet(preCtx).finally(() => {
            syncStartRecordingButtonState();
          });
        }

        // Pre-warm chunk decoding for all tracks at current playhead so multi-track playback starts instantly
        if (audio.prioritizeSeek) {
          audio.prioritizeSeek(audio.playheadPosition || 0);
        }

        if (recordSetupModal) {
          recordSetupModal.classList.remove('hidden');
          recordSetupModal.style.display = 'flex';
          setVUMeterGrayedOut(true);
          // Start silent playback loop immediately inside the synchronous user tap gesture
          // (already in 'play-and-record' mode) so output & input initialize concurrently!
          syncRecordDialogSilencePlayback();
          syncStartRecordingButtonState();

          const canFastStartWarmVu = Boolean(
            micPermissionState === 'granted' &&
            !devicesDirtySinceLastEnumerate &&
            lastKnownAudioInputSignature &&
            recordDeviceSelect &&
            recordDeviceSelect.options.length > 0 &&
            deviceRawLabelById.size > 0
          );

          if (canFastStartWarmVu) {
            // Warm open fast-path: skip the 233ms pre-GUM enumerateDevices() IPC stall on iOS and open the known mic immediately!
            startVUMonitor().then(() => {
              if (!isRecordSetupModalOpen() || isRecording || isRecordingStarting) return;
              if (micPermissionState === 'denied') return;
              // Verify in background (~6ms once PlayAndRecord is active) whether any USB/headset hardware changed silently while closed
              refreshAudioInputDevices({ backgroundVerify: true }).then((res) => {
                if (!isRecordSetupModalOpen() || isRecording || isRecordingStarting) return;
                syncRecordDialogMonitorCompensation();
                if ((!res || !res.permissionDenied) && micPermissionState !== 'denied' && activeRecordModalTab === 'record') {
                  const vuLiveNow = isVuCaptureLive();
                  const activeTrackDevId = vuLiveNow ? (vuStream.getAudioTracks()[0].getSettings?.()?.deviceId || '') : '';
                  const nextSelectedDevId = recordDeviceSelect ? recordDeviceSelect.value : '';
                  if (!vuLiveNow || (res && !res.unchanged && nextSelectedDevId && activeTrackDevId && nextSelectedDevId !== activeTrackDevId)) {
                    startVUMonitor(true);
                  }
                }
              });
            });
          } else {
            refreshAudioInputDevices().then((res) => {
              if (!isRecordSetupModalOpen() || isRecording || isRecordingStarting) return;
              syncRecordDialogMonitorCompensation();
              if ((!res || !res.permissionDenied) && micPermissionState !== 'denied') {
                startVUMonitor();
              } else {
                // Even if mic permission was denied, keep dialog silent playback warm for Metronome Track tab & retry
                syncRecordDialogSilencePlayback();
                syncStartRecordingButtonState();
              }
            });
          }
        }
      }
    });
  }

  if (btnCloseRecordSetupModal && recordSetupModal) {
    btnCloseRecordSetupModal.addEventListener('click', () => {
      closeRecordSetupModalCleanly('close_btn');
    });
  }
  if (btnCancelRecordSetup && recordSetupModal) {
    btnCancelRecordSetup.addEventListener('click', () => {
      closeRecordSetupModalCleanly('cancel_btn');
    });
  }
  if (btnStartRecordingAction) {
    btnStartRecordingAction.addEventListener('click', () => {
      if (isPlayheadAtMaxRecordingLimit()) {
        const maxMins = Math.round(getMaxRecordingTimelineSec() / 60);
        showToast(`Playhead is at the maximum ${maxMins}:00 project length. Rewind or seek earlier to record.`, 'warning', 4500);
        syncStartRecordingButtonState();
        return;
      }
      // Guard: Strictly block starting until play(silence), record capture, and mic permissions are all ready (plus Option 1 Guide Track)
      if (!canStartRecordingFromModal()) {
        if (isRecordDialogEngineReady() && !isGuideTrackRequirementMet() && hasOnlyNoneGuideOption()) {
          showGuideTrackEmptyHintPopup();
        }
        syncStartRecordingButtonState();
        return;
      }

      beginModalRecordingStart({ practiceDryRun: false });
    });
  }

  function beginModalRecordingStart({ practiceDryRun = false } = {}) {
    isPracticeSyncDryRun = Boolean(practiceDryRun);
    dismissPostTakeReviewBar();
    activeRetakeSession = (!isPracticeSyncDryRun && pendingRetakeTarget) ? { ...pendingRetakeTarget } : null;
    if (isPracticeSyncDryRun) {
      restorePendingRetakeTargetOnCancel();
    } else {
      pendingRetakeTarget = null;
    }

    // Apply temporary "Mute existing tracks for this take" override if checked
    const muteBackingEl = document.getElementById('recordMuteBackingTracks');
    if (!isPracticeSyncDryRun && muteBackingEl && muteBackingEl.checked && audio.tracks && audio.tracks.length > 0) {
      activeBackingMuteSnapshot = [];
      for (let i = 0; i < audio.tracks.length; i++) {
        const t = audio.tracks[i];
        if (!t || (activeRetakeSession && t.trackId === activeRetakeSession.trackId)) continue;
        const wasMuted = Boolean(state.tracksState[i]?.mute);
        activeBackingMuteSnapshot.push({ trackId: t.trackId, prevMuted: wasMuted });
        if (!wasMuted) {
          state.toggleTrackMute(i);
        }
      }
    } else {
      activeBackingMuteSnapshot = null;
    }

    isRecordingStarting = true;
    syncRecordingBusyFlag();
    hideGuideTrackEmptyHintPopup(true);
    disarmVuPermBanner();
    invalidateDialogEngineReady();
    disposeReusableEnumeratedStream();
    if (typeof audio.stopDialogSilenceLoop === 'function') {
      audio.stopDialogSilenceLoop();
    }

    // 1. Immediate visual feedback on the button
    if (btnStartRecordingAction) {
      btnStartRecordingAction.textContent = '⏳ Initializing...';
      btnStartRecordingAction.disabled = true;
    }
    const btnPracticeEl = document.getElementById('btnPracticeSyncDryRun');
    if (btnPracticeEl) btnPracticeEl.disabled = true;

    // 2. Transfer active VU stream to recStream ONLY if it matches selected device AND satisfies selected channel count! (M3)
    const sel = parseChannelSelection(recordChannelSelect ? recordChannelSelect.value : 'mono:0');
    const selectedDevId = recordDeviceSelect ? recordDeviceSelect.value : '';
    const vuStreamLive = Boolean(vuStream && vuStream.active && vuStream.getAudioTracks().length > 0 && vuStream.getAudioTracks()[0].readyState === 'live');
    const vuTrackDevId = vuStreamLive ? (vuStream.getAudioTracks()[0].getSettings?.()?.deviceId || '') : '';
    const vuMatchesDevice = !selectedDevId || !vuTrackDevId || selectedDevId === 'default' || vuTrackDevId === selectedDevId;
    const canTransferVuStream = vuStreamLive && vuMatchesDevice && (getStreamActualChannels(vuStream) >= sel.neededChannels);
    recDiag('REC_START_BTN_CLICK', {
      practiceDryRun: isPracticeSyncDryRun,
      channelSelection: sel,
      transferredVuStream: canTransferVuStream,
      vuStreamChannels: vuStreamLive ? getStreamActualChannels(vuStream) : 0,
      vuStreamSpec: vuStreamLive ? inspectMediaStream(vuStream) : null,
      ctx: inspectAudioCtx(audio.audioCtx)
    }, { forcePersist: true });

    if (canTransferVuStream) {
      recStream = vuStream;
      vuStream = null;
      stopVUMonitor(true);
    } else {
      stopVUMonitor(false);
    }

    // 3. Close the modal
    if (recordSetupModal) {
      recordSetupModal.classList.add('hidden');
      recordSetupModal.style.display = 'none';
    }

    // 4. Immediate visual feedback: Show recording HUD with SYNC/REC badge, initial (F - 1) green triangles & wide Stop button!
    setTransportRecordingUI(true);
    if (recordingHUD) {
      recordingHUD.classList.remove('hidden');
      recordingHUD.style.display = 'flex';
    }
    const isSyncEnabled = record2PassSync ? record2PassSync.checked : true;
    if (hudRecStatusText) {
      hudRecStatusText.textContent = isPracticeSyncDryRun ? 'TEST' : (isSyncEnabled ? 'SYNC' : 'REC');
    }
    if (hudTimer) {
      hudTimer.textContent = '00:00.0';
    }
    if (isSyncEnabled) {
      const fInit = Math.max(1, Math.min(64, parseInt(syncTrackFirstBeat?.value, 10) || 5));
      initHudPreSyncTriangles(fInit - 1);
    } else {
      initHudPreSyncTriangles(4);
    }

    // 5. Kick off recording flow
    startRecordingFlow();
  }

  // =========================================================================
  // NANOdaw Alpha (a1) UX Controllers:
  // - Empty-State Studio Launchpad, Header + New & ? Guide Light-Dismiss Dialog
  // - Record Dialog Smart Assistants (Sequence Preview, Tap Tempo, Headphones/BT, Overdubs, <details>)
  // - Beat-Synced Arrow-to-Target (Beat 5 Hit) & Concentric Outward Ripples (Beat 6+) Stage Coach
  // - Practice Sync Dry Run, Post-Take Review Bar & Non-Destructive In-Place ↻ Re-record
  // =========================================================================
  const btnHeaderNew = document.getElementById('btnHeaderNew');
  const btnHeaderGuide = document.getElementById('btnHeaderGuide');
  const studioGuideDialog = document.getElementById('studioGuideDialog');
  const btnCloseStudioGuide = document.getElementById('btnCloseStudioGuide');
  const btnGuideGotIt = document.getElementById('btnGuideGotIt');
  const btnGuidePracticeSync = document.getElementById('btnGuidePracticeSync');

  const btnLaunchpadRecord = document.getElementById('btnLaunchpadRecord');
  const btnLaunchpadPracticeSync = document.getElementById('btnLaunchpadPracticeSync');
  const btnLaunchpadOpen = document.getElementById('btnLaunchpadOpen');
  const btnLaunchpadDemo = document.getElementById('btnLaunchpadDemo');

  const postTakeReviewBar = document.getElementById('postTakeReviewBar');
  const postTakeLabel = document.getElementById('postTakeLabel');
  const btnPostTakePlayReview = document.getElementById('btnPostTakePlayReview');
  const postTakePlayBtnText = document.getElementById('postTakePlayBtnText');
  const btnPostTakeRetake = document.getElementById('btnPostTakeRetake');
  const btnPostTakeKeep = document.getElementById('btnPostTakeKeep');

  const recordRetakeBanner = document.getElementById('recordRetakeBanner');
  const recordRetakeBannerText = document.getElementById('recordRetakeBannerText');
  const btnCancelRetakeTarget = document.getElementById('btnCancelRetakeTarget');
  const recordHeadphoneBanner = document.getElementById('recordHeadphoneBanner');
  const recordHpTitle = document.getElementById('recordHpTitle');
  const recordHpDesc = document.getElementById('recordHpDesc');
  const btnSwitchToBuiltInMic = document.getElementById('btnSwitchToBuiltInMic');
  const btnAckHeadphones = document.getElementById('btnAckHeadphones');
  const recordOverdubStrip = document.getElementById('recordOverdubStrip');
  const recordOverdubSummaryText = document.getElementById('recordOverdubSummaryText');
  const recordMuteBackingTracks = document.getElementById('recordMuteBackingTracks');
  const syncSeqListenStep = document.getElementById('syncSeqListenStep');
  const syncSeqTapStep = document.getElementById('syncSeqTapStep');
  const syncSeqPlayStep = document.getElementById('syncSeqPlayStep');
  const btnRecordTapTempo = document.getElementById('btnRecordTapTempo');
  const recordAdvancedDetails = document.getElementById('recordAdvancedDetails');
  const btnPracticeSyncDryRun = document.getElementById('btnPracticeSyncDryRun');

  const hudStageCoach = document.getElementById('hudStageCoach');
  const hudCoachPhasePill = document.getElementById('hudCoachPhasePill');
  const hudCoachHeadline = document.getElementById('hudCoachHeadline');
  const hudCoachCountBadge = document.getElementById('hudCoachCountBadge');
  const hudCoachSubtext = document.getElementById('hudCoachSubtext');
  const hudTargetArenaWrap = document.getElementById('hudTargetArenaWrap');
  const hudFlightTrailActive = document.getElementById('hudFlightTrailActive');
  const hudFlightBeatPips = document.getElementById('hudFlightBeatPips');
  const hudFlyingArrow = document.getElementById('hudFlyingArrow');
  const hudTargetAura = document.getElementById('hudTargetAura');
  const hudImpactBurst = document.getElementById('hudImpactBurst');
  const hudRippleRing1 = document.getElementById('hudRippleRing1');
  const hudRippleRing2 = document.getElementById('hudRippleRing2');
  const hudRippleRing3 = document.getElementById('hudRippleRing3');

  // Light-dismiss Safari fallback for <dialog closedby="any"> (per modern-web-guidance light-dismiss-a-dialog)
  if (studioGuideDialog && !('closedBy' in HTMLDialogElement.prototype)) {
    studioGuideDialog.addEventListener('click', (event) => {
      if (event.target !== studioGuideDialog) return;
      const rect = studioGuideDialog.getBoundingClientRect();
      const isDialogContent = (
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width
      );
      if (isDialogContent) return;
      studioGuideDialog.close();
    });
  }

  function openStudioGuideModal() {
    if (!studioGuideDialog) return;
    studioGuideDialog.returnValue = '';
    if (!studioGuideDialog.open && typeof studioGuideDialog.showModal === 'function') {
      studioGuideDialog.showModal();
    }
  }

  if (btnHeaderGuide) btnHeaderGuide.addEventListener('click', openStudioGuideModal);
  if (btnCloseStudioGuide) btnCloseStudioGuide.addEventListener('click', () => studioGuideDialog?.close());
  if (btnGuideGotIt) btnGuideGotIt.addEventListener('click', () => studioGuideDialog?.close());

  if (btnHeaderNew) {
    btnHeaderNew.addEventListener('click', () => {
      if (isRecordingBusy()) {
        showToast('Stop recording before starting a new project.', 'info', 2200);
        return;
      }
      confirmDiscardUnsavedChanges(
        { actionLabel: 'Discard & Start New', targetPhrase: 'start a new empty project' },
        () => { performStartOver(); }
      );
    });
  }

  if (btnLaunchpadRecord) {
    btnLaunchpadRecord.addEventListener('click', () => {
      if (btnRecord) btnRecord.click();
    });
  }

  function openRecordDialogForPracticeSync() {
    if (studioGuideDialog && studioGuideDialog.open) studioGuideDialog.close();
    if (record2PassSync) record2PassSync.checked = true;
    if (guideModeSynth) guideModeSynth.checked = true;
    if (!isRecordSetupModalOpen() && btnRecord) {
      btnRecord.click();
    } else {
      updateRecordModalToggles();
    }
    showToast('Check your live VU meter, then tap "🎯 Practice Sync" at bottom-left!', 'info', 3600);
  }

  if (btnLaunchpadPracticeSync) btnLaunchpadPracticeSync.addEventListener('click', openRecordDialogForPracticeSync);
  if (btnGuidePracticeSync) btnGuidePracticeSync.addEventListener('click', openRecordDialogForPracticeSync);

  if (btnLaunchpadOpen) {
    btnLaunchpadOpen.addEventListener('click', () => {
      if (openFileDialogFn) openFileDialogFn('open');
    });
  }

  if (btnLaunchpadDemo) {
    btnLaunchpadDemo.addEventListener('click', () => {
      if (isRecordingBusy()) return;
      loadProjectFromUrl('demo.json', { preserveCurrentHash: false });
    });
  }

  if (btnPracticeSyncDryRun) {
    btnPracticeSyncDryRun.addEventListener('click', () => {
      if (!canStartRecordingFromModal()) {
        syncStartRecordingButtonState();
        return;
      }
      if (record2PassSync && !record2PassSync.checked) {
        record2PassSync.checked = true;
        updateRecordModalToggles();
      }
      beginModalRecordingStart({ practiceDryRun: true });
    });
  }

  // --- Record Dialog Dynamic Beat Sequence Preview, Tap Tempo, Headphones/BT, Overdubs & <details> ---
  function updateSyncSequencePreview() {
    const firstBeat = Math.max(1, Math.min(64, parseInt(syncTrackFirstBeat?.value, 10) || 5));
    const numBeats = Math.max(1, Math.min(16, parseInt(syncTrackNumBeats?.value, 10) || 4));
    const listenCount = firstBeat - 1;
    const listenArrowEl = syncSeqListenStep ? syncSeqListenStep.nextElementSibling : null;
    if (syncSeqListenStep) {
      syncSeqListenStep.hidden = listenCount <= 0;
      if (listenCount > 0) {
        const rangeStr = listenCount === 1 ? 'Beat 1' : `Beats 1\u2013${listenCount}`;
        syncSeqListenStep.textContent = `\uD83D\uDC42 ${rangeStr}: Listen`;
      }
    }
    if (listenArrowEl && listenArrowEl.classList.contains('sync-seq-arrow')) {
      listenArrowEl.hidden = listenCount <= 0;
    }
    if (syncSeqTapStep) {
      const tapRange = numBeats === 1 ? `Beat ${firstBeat}` : `Beats ${firstBeat}\u2013${firstBeat + numBeats - 1}`;
      syncSeqTapStep.textContent = `\uD83C\uDFAF ${tapRange}: Tap mic ${numBeats}\u00D7`;
    }
    if (syncSeqPlayStep) {
      syncSeqPlayStep.textContent = `\uD83D\uDD34 Beat ${firstBeat + numBeats}: Play!`;
    }
  }

  [syncTrackFirstBeat, syncTrackNumBeats].forEach((inp) => {
    if (!inp) return;
    inp.addEventListener('input', () => {
      updateSyncSequencePreview();
      if (typeof refreshPeakTriangleShades === 'function') refreshPeakTriangleShades();
    });
    inp.addEventListener('change', () => {
      updateSyncSequencePreview();
      if (typeof refreshPeakTriangleShades === 'function') refreshPeakTriangleShades();
    });
  });

  let recTapTempoStamps = [];
  if (btnRecordTapTempo) {
    btnRecordTapTempo.addEventListener('click', () => {
      const now = performance.now();
      if (recTapTempoStamps.length > 0 && (now - recTapTempoStamps[recTapTempoStamps.length - 1]) > 2400) {
        recTapTempoStamps = [];
      }
      recTapTempoStamps.push(now);
      if (recTapTempoStamps.length > 6) recTapTempoStamps.shift();
      if (recTapTempoStamps.length >= 2) {
        let sum = 0;
        for (let i = 1; i < recTapTempoStamps.length; i++) {
          sum += (recTapTempoStamps[i] - recTapTempoStamps[i - 1]);
        }
        const avgMs = sum / (recTapTempoStamps.length - 1);
        const bpm = Math.max(30, Math.min(260, Math.round(60000 / Math.max(150, avgMs))));
        if (syncSynthTempo) {
          syncSynthTempo.value = String(bpm);
          commitRecordModalTempoInput(syncSynthTempo, { normalizeInputValue: true });
        } else {
          state.setProjectTempoAndMeter(bpm);
          syncRecordModalTemposFromProject();
        }
        btnRecordTapTempo.textContent = `${bpm} BPM`;
      } else {
        btnRecordTapTempo.textContent = 'Tap again...';
      }
    });
  }

  function findBuiltInMicOptionId() {
    if (!recordDeviceSelect) return '';
    for (const opt of Array.from(recordDeviceSelect.options)) {
      const raw = deviceRawLabelById.get(opt.value) || opt.textContent || '';
      const flags = classifyInputDeviceLabel(raw);
      if (flags.isInternal || (!flags.isBt && !flags.isUsb)) {
        return opt.value;
      }
    }
    return '';
  }

  function updateRecordHeadphoneAssistant() {
    if (!recordHeadphoneBanner) return;
    const rawLabel = getSelectedDeviceRawLabel();
    const flags = classifyInputDeviceLabel(rawLabel);
    const hasHeadphoneOutLabel = Array.isArray(lastEnumeratedAudioOutputs) && lastEnumeratedAudioOutputs.some((lbl) => (
      /headphone|headset|airpod|buds|earphone|earpod|usb|external|dac|scarlett|air\s*192|focusrite|behringer|steinberg|motu|presonus|bluetooth|wh-|wf-|bose/i.test(lbl)
    ));
    const builtInId = findBuiltInMicOptionId();

    if (flags.isBt && builtInId && recordDeviceSelect && recordDeviceSelect.value !== builtInId) {
      recordHeadphoneBanner.classList.remove('is-ok');
      recordHeadphoneBanner.classList.add('is-warning');
      if (recordHpTitle) recordHpTitle.textContent = 'Bluetooth headset mic active (16 kHz call quality)';
      if (recordHpDesc) recordHpDesc.textContent = 'Keep Bluetooth for listening in your ears, and switch Input to Built-in Mic for full 44.1/48 kHz studio audio.';
      if (btnSwitchToBuiltInMic) btnSwitchToBuiltInMic.hidden = false;
      if (btnAckHeadphones) btnAckHeadphones.hidden = true;
      return;
    }

    if (flags.isUsb || flags.isWiredHeadset || hasHeadphoneOutLabel || headphonesConfirmedSession) {
      recordHeadphoneBanner.classList.remove('is-warning');
      recordHeadphoneBanner.classList.add('is-ok');
      if (recordHpTitle) {
        recordHpTitle.textContent = flags.isUsb
          ? 'USB Audio Interface ready'
          : (flags.isWiredHeadset ? 'Wired headset active — zero speaker bleed' : 'Headphones ready — zero speaker bleed');
      }
      if (recordHpDesc) {
        recordHpDesc.textContent = 'Click & backing tracks stay isolated in your headphones for clean beat sync.';
      }
      if (btnSwitchToBuiltInMic) btnSwitchToBuiltInMic.hidden = true;
      if (btnAckHeadphones) btnAckHeadphones.hidden = true;
      return;
    }

    recordHeadphoneBanner.classList.remove('is-ok');
    recordHeadphoneBanner.classList.add('is-warning');
    if (recordHpTitle) recordHpTitle.textContent = 'Connect headphones before recording';
    if (recordHpDesc) recordHpDesc.textContent = 'Speaker clicks & backing tracks leaking into your mic can disrupt beat sync.';
    if (btnSwitchToBuiltInMic) btnSwitchToBuiltInMic.hidden = true;
    if (btnAckHeadphones) btnAckHeadphones.hidden = false;
  }

  if (btnAckHeadphones) {
    btnAckHeadphones.addEventListener('click', () => {
      headphonesConfirmedSession = true;
      updateRecordHeadphoneAssistant();
    });
  }

  if (btnSwitchToBuiltInMic && recordDeviceSelect) {
    btnSwitchToBuiltInMic.addEventListener('click', () => {
      const builtInId = findBuiltInMicOptionId();
      if (!builtInId) return;
      recordDeviceSelect.value = builtInId;
      recordDeviceSelect.dispatchEvent(new Event('change'));
      showToast('Switched input to Built-in Mic (full quality) while keeping headphone playback!', 'success', 3400);
    });
  }

  function updateRecordOverdubStrip() {
    if (!recordOverdubStrip) return;
    const totalTracks = audio.tracks ? audio.tracks.length : 0;
    if (totalTracks === 0) {
      recordOverdubStrip.hidden = true;
      return;
    }
    recordOverdubStrip.hidden = false;
    const muteAllForTake = Boolean(recordMuteBackingTracks && recordMuteBackingTracks.checked);
    const hasAnySolo = state.tracksState.some(s => s && s.solo);
    const audibleNames = [];
    for (let i = 0; i < totalTracks; i++) {
      const trk = audio.tracks[i];
      if (!trk) continue;
      if (pendingRetakeTarget && trk.trackId === pendingRetakeTarget.trackId) continue;
      const st = state.tracksState[i] || { mute: false, solo: false };
      const audible = hasAnySolo ? st.solo : !st.mute;
      if (audible) audibleNames.push(state.project?.tracks?.[i]?.name || trk.name || `Track ${i + 1}`);
    }

    if (recordOverdubSummaryText) {
      if (muteAllForTake || audibleNames.length === 0) {
        recordOverdubSummaryText.textContent = '\uD83D\uDD07 Existing tracks muted during this take (click only)';
      } else {
        const preview = audibleNames.slice(0, 2).join(', ') + (audibleNames.length > 2 ? `\u2026` : '');
        recordOverdubSummaryText.textContent = `\uD83C\uDFA7 Playing in headphones: ${audibleNames.length} track${audibleNames.length === 1 ? '' : 's'} (${preview})`;
      }
    }
  }

  if (recordMuteBackingTracks) {
    recordMuteBackingTracks.addEventListener('change', updateRecordOverdubStrip);
  }

  const REC_ADV_OPEN_STORAGE_KEY = 'nanodaw_rec_adv_open_v1';
  let userToggledRecAdv = false;
  if (recordAdvancedDetails) {
    try {
      const savedOpen = localStorage.getItem(REC_ADV_OPEN_STORAGE_KEY);
      if (savedOpen === '1') {
        recordAdvancedDetails.open = true;
        userToggledRecAdv = true;
      }
    } catch (_) {}
    recordAdvancedDetails.addEventListener('toggle', () => {
      userToggledRecAdv = true;
      try {
        localStorage.setItem(REC_ADV_OPEN_STORAGE_KEY, recordAdvancedDetails.open ? '1' : '0');
      } catch (_) {}
    });
  }

  function syncRecordAdvancedDrawerForDevice(devFlags, maxCh = 1) {
    if (!recordAdvancedDetails) return;
    const nonDefaultSync = (parseInt(syncTrackFirstBeat?.value, 10) || 5) !== 5 || (parseInt(syncTrackNumBeats?.value, 10) || 4) !== 4;
    if ((devFlags && devFlags.isUsb) || maxCh >= 2 || nonDefaultSync) {
      recordAdvancedDetails.open = true;
    } else if (!userToggledRecAdv) {
      recordAdvancedDetails.open = false;
    }
  }

  // --- Non-Destructive In-Place ↻ Re-record & Post-Take Review Bar ---
  function setTrackMutedByIndex(idx, shouldMute) {
    if (idx < 0 || !state.tracksState[idx]) return;
    if (Boolean(state.tracksState[idx].mute) !== Boolean(shouldMute)) {
      state.toggleTrackMute(idx);
    }
  }

  function updateRecordRetakeBanner() {
    if (!recordRetakeBanner) return;
    if (!pendingRetakeTarget) {
      recordRetakeBanner.hidden = true;
      return;
    }
    recordRetakeBanner.hidden = false;
    if (recordRetakeBannerText) {
      recordRetakeBannerText.textContent = `Re-recording "${pendingRetakeTarget.trackName}" \u2014 old take is auto-muted while you record and replaced when done (Cancel keeps old take).`;
    }
  }

  function restorePendingRetakeTargetOnCancel() {
    if (!pendingRetakeTarget) return;
    const target = pendingRetakeTarget;
    pendingRetakeTarget = null;
    const idx = audio.tracks ? audio.tracks.findIndex(t => t && t.trackId === target.trackId) : -1;
    if (idx >= 0) {
      setTrackMutedByIndex(idx, target.prevMuted);
    }
    updateRecordRetakeBanner();
    updateRecordOverdubStrip();
    syncStartRecordingButtonState();
  }

  function restoreActiveRetakeOnAbort() {
    if (!activeRetakeSession) return;
    const target = activeRetakeSession;
    activeRetakeSession = null;
    const idx = audio.tracks ? audio.tracks.findIndex(t => t && t.trackId === target.trackId) : -1;
    if (idx >= 0) {
      setTrackMutedByIndex(idx, target.prevMuted);
    }
  }

  function restoreTemporaryRecordingMutes() {
    if (!Array.isArray(activeBackingMuteSnapshot) || activeBackingMuteSnapshot.length === 0) {
      activeBackingMuteSnapshot = null;
      return;
    }
    for (const item of activeBackingMuteSnapshot) {
      const idx = audio.tracks ? audio.tracks.findIndex(t => t && t.trackId === item.trackId) : -1;
      if (idx >= 0) {
        setTrackMutedByIndex(idx, item.prevMuted);
      }
    }
    activeBackingMuteSnapshot = null;
  }

  function commitRecordedTakeOrReplaceRetake({ defaultNamePrefix = 'Recorded Take', chunks, duration, offsetSec, preferredInsertIdx = null }) {
    if (activeRetakeSession) {
      const retake = activeRetakeSession;
      activeRetakeSession = null;
      const oldIdx = audio.tracks ? audio.tracks.findIndex(t => t && t.trackId === retake.trackId) : -1;
      const insertAt = oldIdx >= 0 ? oldIdx : preferredInsertIdx;
      const takeName = retake.trackName || `${defaultNamePrefix} ${++recordedTakesCount}`;
      const color = retake.trackColor || '#ef4444';
      const added = audio.addRecordedTrackChunks(takeName, chunks, duration, offsetSec, color, insertAt);
      if (oldIdx >= 0) {
        // Inserting at oldIdx shifted the old track down to oldIdx + 1 — delete old track cleanly!
        audio.deleteTrack(oldIdx + 1);
        state.selectTrack(oldIdx);
      }
      const actualIdx = audio.tracks.findIndex(t => t === added);
      return {
        takeName,
        trackId: added ? added.trackId : null,
        insertedIndex: actualIdx >= 0 ? actualIdx : (insertAt ?? 0),
        wasReplaced: oldIdx >= 0
      };
    }

    recordedTakesCount++;
    const takeName = `${defaultNamePrefix} ${recordedTakesCount}`;
    const added = audio.addRecordedTrackChunks(takeName, chunks, duration, offsetSec, '#ef4444', preferredInsertIdx);
    const actualIdx = audio.tracks.findIndex(t => t === added);
    return {
      takeName,
      trackId: added ? added.trackId : null,
      insertedIndex: actualIdx >= 0 ? actualIdx : Math.max(0, audio.tracks.length - 1),
      wasReplaced: false
    };
  }

  if (btnCancelRetakeTarget) {
    btnCancelRetakeTarget.addEventListener('click', () => {
      restorePendingRetakeTargetOnCancel();
      showToast('Switched to recording onto a new track.', 'info', 2200);
    });
  }

  timeline.onRequestRetakeTrack = (trackIndex) => {
    if (isRecordingBusy()) {
      showToast('Stop recording before starting a retake.', 'warning', 2500);
      return;
    }
    const trk = audio.tracks?.[trackIndex];
    const projTrk = state.project?.tracks?.[trackIndex];
    if (!trk) return;

    dismissPostTakeReviewBar();
    restorePendingRetakeTargetOnCancel();

    const startOffset = Math.max(0, Number(projTrk?.offset ?? trk.offset) || 0);
    const prevMuted = Boolean(state.tracksState[trackIndex]?.mute);
    pendingRetakeTarget = {
      trackId: trk.trackId,
      trackIndex,
      trackName: projTrk?.name || trk.name || `Track ${trackIndex + 1}`,
      trackColor: projTrk?.color || trk.color || '#ef4444',
      startOffset,
      prevMuted
    };

    if (!prevMuted) {
      setTrackMutedByIndex(trackIndex, true);
    }
    audio.seek(startOffset);
    if (!isRecordSetupModalOpen() && btnRecord) {
      btnRecord.click();
    } else {
      updateRecordModalToggles();
    }
  };

  function showPostTakeReviewBar({ trackId, trackName, offsetSec, durationSec }) {
    lastCompletedTakeMeta = {
      trackId,
      trackName,
      offsetSec: Math.max(0, Number(offsetSec) || 0),
      durationSec: Math.max(0, Number(durationSec) || 0)
    };
    if (!postTakeReviewBar) return;
    if (postTakeLabel) {
      postTakeLabel.textContent = `Recorded "${trackName}" (${lastCompletedTakeMeta.durationSec.toFixed(1)}s)`;
    }
    if (postTakePlayBtnText) {
      postTakePlayBtnText.textContent = 'Play Review';
    }
    postTakeReviewBar.hidden = false;
  }

  dismissPostTakeReviewBar = () => {
    lastCompletedTakeMeta = null;
    if (postTakeReviewBar) postTakeReviewBar.hidden = true;
  };

  if (btnPostTakePlayReview) {
    btnPostTakePlayReview.addEventListener('click', () => {
      if (!lastCompletedTakeMeta || isRecordingBusy()) return;
      if (audio.isPlaying) {
        audio.stop();
        if (postTakePlayBtnText) postTakePlayBtnText.textContent = 'Play Review';
      } else {
        const reviewStart = Math.max(0, lastCompletedTakeMeta.offsetSec - 1.0);
        audio.seek(reviewStart);
        audio.play();
        if (postTakePlayBtnText) postTakePlayBtnText.textContent = 'Stop Review';
      }
    });
  }

  audio.on('playback_stopped', () => {
    if (postTakePlayBtnText && postTakeReviewBar && !postTakeReviewBar.hidden) {
      postTakePlayBtnText.textContent = 'Play Review';
    }
  });

  if (btnPostTakeRetake) {
    btnPostTakeRetake.addEventListener('click', () => {
      if (!lastCompletedTakeMeta || isRecordingBusy()) return;
      const meta = { ...lastCompletedTakeMeta };
      dismissPostTakeReviewBar();
      if (audio.isPlaying) audio.stop();
      const idx = audio.tracks ? audio.tracks.findIndex(t => t && t.trackId === meta.trackId) : -1;
      if (idx >= 0) {
        audio.deleteTrack(idx);
      }
      audio.seek(meta.offsetSec);
      timeline.render();
      timeline.updateInspectorPane();
      if (btnRecord) btnRecord.click();
    });
  }

  if (btnPostTakeKeep) {
    btnPostTakeKeep.addEventListener('click', () => {
      dismissPostTakeReviewBar();
    });
  }

  // --- Practice Sync Dry-Run Scorer (Evaluates N taps & calibrates latency without adding a track) ---
  async function evaluatePracticeSyncDryRun(syncSession, stopCtx) {
    const { mode, firstBeat, numBeats } = syncSession;
    const { sampleRateSnap: sampleRate, isStereoTake, deviceLabelSnap, logRecSessionEnd } = stopCtx;
    const totalRawSamplesL = pass2AudioStore.totalSamples;

    let dt = syncSession.dt || (60 / (syncSession.tempo || 90));
    let expFirstSec = (syncSession.expSyncBufferSec && syncSession.expSyncBufferSec.length > 0)
      ? syncSession.expSyncBufferSec[0]
      : (0.35 + (firstBeat - 1) * dt);

    if (mode === 'track' && syncSession.guideTrackIdx !== null) {
      const guideRes = await resolveGuideSyncTimelinePeaks(syncSession.guideTrackIdx, firstBeat, numBeats, syncSession.tempo || 90, stopCtx.startPlayheadSnap);
      dt = guideRes.dt;
      if (guideRes.peaksTimelineSec.length > 0) {
        expFirstSec = Math.max(0, guideRes.peaksTimelineSec[0] - stopCtx.startPlayheadSnap);
      }
    }

    const sliceL = pass2AudioStore.toFlatArray(0, totalRawSamplesL);
    const sliceR = (isStereoTake && pass2AudioStoreR.totalSamples > 0)
      ? pass2AudioStoreR.toFlatArray(0, Math.min(totalRawSamplesL, pass2AudioStoreR.totalSamples))
      : null;
    const pcm = (sliceR && sliceR.length > 0) ? combineStereoForPeakDetection(sliceL, sliceR) : sliceL;
    const det = detectSyncTapPeaks(pcm, sampleRate, expFirstSec, dt, numBeats, getPeakThresholdLinear());
    const found = det.peaksSec.length;

    if (found === numBeats) {
      let latSum = 0;
      for (let k = 0; k < numBeats; k++) {
        const expK = (syncSession.expSyncBufferSec && syncSession.expSyncBufferSec[k] !== undefined)
          ? syncSession.expSyncBufferSec[k]
          : (expFirstSec + k * dt);
        latSum += (det.peaksSec[k] - expK);
      }
      const meanLatSec = latSum / numBeats;
      if (mode === 'synth' && meanLatSec > 0.005 && meanLatSec < 1.25) {
        saveCalibratedDeviceLatencySec(deviceLabelSnap, meanLatSec);
      }
      const latMs = Math.max(0, Math.round(meanLatSec * 1000));
      logRecSessionEnd('practice_sync_locked', { found, numBeats, measuredLatencyMs: latMs });
      showToast(`\uD83C\uDFAF Practice Sync Locked! ${numBeats}/${numBeats} taps detected (${latMs} ms delay calibrated) \u2014 ready to record!`, 'success', 5600);
    } else {
      logRecSessionEnd('practice_sync_incomplete', { found, numBeats });
      showToast(`Practice Sync detected ${found} of ${numBeats} taps. Tap sharper/closer to your mic or drag the VU threshold slider down.`, 'warning', 6200);
    }
    audio.seek(stopCtx.startPlayheadSnap, { allowDuringRecording: true });
  }

  // --- Beat-Synced Arrow-to-Target & Outward Concentric Ripple Stage Coach (#hudStageCoach) ---
  const HUD_ARROW_START_X = 36;
  const HUD_TARGET_X = 222;
  const HUD_CENTER_Y = 29;

  function buildHudFlightWaypoints(listenBeats) {
    if (!hudFlightBeatPips) return [];
    hudFlightBeatPips.innerHTML = '';
    const pips = [];
    const count = Math.max(0, listenBeats | 0);
    if (count === 0) return pips;

    for (let b = 1; b <= count; b++) {
      const frac = (b - 1) / count;
      const x = HUD_ARROW_START_X + frac * (HUD_TARGET_X - HUD_ARROW_START_X);
      const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      g.setAttribute('transform', `translate(${x.toFixed(2)}, ${HUD_CENTER_Y})`);

      const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      dot.setAttribute('cx', '0');
      dot.setAttribute('cy', '0');
      dot.setAttribute('r', '3.2');
      dot.setAttribute('fill', '#1e293b');
      dot.setAttribute('stroke', 'rgba(148, 163, 184, 0.55)');
      dot.setAttribute('stroke-width', '1.3');
      g.appendChild(dot);

      if (count <= 8) {
        const lbl = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        lbl.setAttribute('x', '0');
        lbl.setAttribute('y', '16');
        lbl.setAttribute('text-anchor', 'middle');
        lbl.setAttribute('fill', 'rgba(148, 163, 184, 0.72)');
        lbl.setAttribute('font-size', '8.5');
        lbl.setAttribute('font-weight', '700');
        lbl.setAttribute('font-family', 'JetBrains Mono, monospace');
        lbl.textContent = String(b);
        g.appendChild(lbl);
      }

      hudFlightBeatPips.appendChild(g);
      pips.push({ dot, beatNum: b });
    }
    return pips;
  }

  function resetHudRippleRings() {
    [hudRippleRing1, hudRippleRing2, hudRippleRing3, hudImpactBurst].forEach((ring) => {
      if (ring) ring.setAttribute('opacity', '0');
    });
  }

  function renderHudStageCoachAtBeat(beatFloat, sessionOverride = null) {
    const sess = sessionOverride || hudCoachSession;
    if (!sess || !hudStageCoach) return null;

    const { firstBeat, numBeats, isSyncMode, isPracticeDryRun, reducedMotion } = sess;
    const listenSpan = Math.max(0, firstBeat - 1);
    const downbeatNum = firstBeat + numBeats;

    // 1. Phase 1: LISTEN & FOCUS (Beats 1 .. F - 1, arrow flying closer and closer, hitting target right at Beat F!)
    if (beatFloat < firstBeat) {
      hudStageCoach.hidden = false;
      if (hudTargetArenaWrap) hudTargetArenaWrap.hidden = false;
      hudStageCoach.dataset.coachPhase = 'listen';
      resetHudRippleRings();

      const clampedBeat = Math.max(1, beatFloat);
      const curIdx = listenSpan > 0 ? Math.min(listenSpan - 1, Math.floor(clampedBeat - 1)) : 0;
      const withinBeat = listenSpan > 0 ? Math.max(0, Math.min(1, (clampedBeat - 1) - curIdx)) : 1;
      // Beat-accented surge so the arrow visibly thrusts closer with each beat click while arriving at x=222 exactly at Beat F
      const surgedWithin = 1 - Math.pow(1 - withinBeat, 1.65);
      const progressU = listenSpan > 0
        ? Math.max(0, Math.min(1, (curIdx + surgedWithin) / listenSpan))
        : 1;

      const arrowX = reducedMotion
        ? (HUD_ARROW_START_X + ((listenSpan > 0 ? (curIdx / listenSpan) : 1) * (HUD_TARGET_X - HUD_ARROW_START_X)))
        : (HUD_ARROW_START_X + progressU * (HUD_TARGET_X - HUD_ARROW_START_X));

      if (hudFlyingArrow) {
        hudFlyingArrow.setAttribute('transform', `translate(${arrowX.toFixed(2)}, ${HUD_CENTER_Y})`);
      }
      if (hudFlightTrailActive) {
        hudFlightTrailActive.setAttribute('x2', arrowX.toFixed(2));
      }
      if (hudTargetAura) {
        hudTargetAura.setAttribute('opacity', (0.28 + 0.64 * progressU).toFixed(3));
      }

      if (Array.isArray(sess.pips)) {
        for (let i = 0; i < sess.pips.length; i++) {
          const lit = (i <= curIdx && beatFloat >= 0.98);
          sess.pips[i].dot.setAttribute('fill', lit ? '#38bdf8' : '#1e293b');
          sess.pips[i].dot.setAttribute('stroke', lit ? '#bae6fd' : 'rgba(148, 163, 184, 0.55)');
        }
      }

      const beatsRemaining = Math.max(1, Math.ceil(firstBeat - clampedBeat));
      if (hudCoachPhasePill) {
        hudCoachPhasePill.textContent = isSyncMode ? '1 \u00B7 LISTEN' : 'COUNT-IN';
      }
      if (hudCoachHeadline) {
        hudCoachHeadline.textContent = isSyncMode
          ? (beatsRemaining === 1
              ? `GET READY \u2014 Tap mic on NEXT beat!`
              : `Listen to the beat \u2014 arrow hits on Beat ${firstBeat}`)
          : (beatsRemaining === 1 ? 'GET READY \u2014 Play on NEXT beat!' : 'Count-in \u2014 arrow hits on downbeat');
      }
      if (hudCoachCountBadge) {
        hudCoachCountBadge.textContent = String(beatsRemaining);
      }
      if (hudCoachSubtext) {
        hudCoachSubtext.textContent = isSyncMode
          ? 'Don\u2019t tap yet \u2014 jump in right when the arrow strikes the target!'
          : 'Feel the tempo \u2014 recording begins right when the arrow hits the target!';
      }
      return { phase: 'listen', arrowX, progressU, beatsRemaining };
    }

    // Lock arrow tip dead-center in bullseye (x = 222) from Beat F onwards!
    if (hudFlyingArrow) {
      hudFlyingArrow.setAttribute('transform', `translate(${HUD_TARGET_X}, ${HUD_CENTER_Y})`);
    }
    if (hudFlightTrailActive) {
      hudFlightTrailActive.setAttribute('x2', String(HUD_TARGET_X));
    }
    if (hudTargetAura) {
      hudTargetAura.setAttribute('opacity', '0.95');
    }
    if (Array.isArray(sess.pips)) {
      for (let i = 0; i < sess.pips.length; i++) {
        sess.pips[i].dot.setAttribute('fill', '#34d399');
        sess.pips[i].dot.setAttribute('stroke', '#a7f3d0');
      }
    }

    // 2. Phase 2: SYNC TAPS (Beats F .. F + N - 1)
    //    - Beat F (5th beat): Arrow hits target bullseye with impact flash!
    //    - Beat F + 1 (6th beat) onwards: Target's concentric circles expand outwards on EVERY beat!
    if (isSyncMode && numBeats > 0 && beatFloat < downbeatNum) {
      hudStageCoach.hidden = false;
      if (hudTargetArenaWrap) hudTargetArenaWrap.hidden = false;
      hudStageCoach.dataset.coachPhase = 'tap';

      const tapRel = beatFloat - firstBeat; // 0..1 on Beat 5 (F), 1..2 on Beat 6 (F+1), 2..3 on Beat 7, 3..4 on Beat 8
      const tapIdx = Math.min(numBeats - 1, Math.max(0, Math.floor(tapRel)));
      const beatFrac = tapRel - Math.floor(tapRel); // 0.0 -> 1.0 within current beat

      let rippleRadii = [0, 0, 0];
      if (tapIdx === 0) {
        // 5th beat (Beat F): Crisp bullseye arrow strike!
        if (hudImpactBurst) {
          const burstR = reducedMotion ? 14 : (5.5 + beatFrac * 20);
          hudImpactBurst.setAttribute('r', burstR.toFixed(2));
          hudImpactBurst.setAttribute('opacity', ((1 - beatFrac) * 0.96).toFixed(3));
        }
        [hudRippleRing1, hudRippleRing2, hudRippleRing3].forEach((rEl) => {
          if (rEl) rEl.setAttribute('opacity', '0');
        });
      } else {
        // 6th beat (Beat F + 1) onwards: Concentric target circles expand radially outwards with each beat!
        if (hudImpactBurst) hudImpactBurst.setAttribute('opacity', '0');
        const r1 = reducedMotion ? 9 : (6 + beatFrac * 21);
        const r2 = reducedMotion ? 14 : (11.5 + beatFrac * 23);
        const r3 = reducedMotion ? 19 : (17 + beatFrac * 25);
        rippleRadii = [r1, r2, r3];
        if (hudRippleRing1) {
          hudRippleRing1.setAttribute('r', r1.toFixed(2));
          hudRippleRing1.setAttribute('opacity', ((1 - beatFrac) * 0.95).toFixed(3));
        }
        if (hudRippleRing2) {
          hudRippleRing2.setAttribute('r', r2.toFixed(2));
          hudRippleRing2.setAttribute('opacity', ((1 - beatFrac) * 0.80).toFixed(3));
        }
        if (hudRippleRing3) {
          hudRippleRing3.setAttribute('r', r3.toFixed(2));
          hudRippleRing3.setAttribute('opacity', ((1 - beatFrac) * 0.62).toFixed(3));
        }
      }

      if (hudCoachPhasePill) {
        hudCoachPhasePill.textContent = isPracticeDryRun ? '2 \u00B7 PRACTICE TAP!' : '2 \u00B7 TAP MIC!';
      }
      if (hudCoachHeadline) {
        hudCoachHeadline.textContent = `TAP / CLAP MIC ON BEAT! (${tapIdx + 1} of ${numBeats})`;
      }
      if (hudCoachCountBadge) {
        hudCoachCountBadge.textContent = `${tapIdx + 1}/${numBeats}`;
      }
      if (hudCoachSubtext) {
        hudCoachSubtext.textContent = sess.detectedTapCount > 0
          ? `\u2713 Heard ${sess.detectedTapCount}/${numBeats} sync taps \u2014 keep tapping steady!`
          : 'Tap sharply near your microphone right on each beat!';
      }
      return { phase: 'tap', arrowX: HUD_TARGET_X, tapIdx, beatNumber: firstBeat + tapIdx, rippleRadii };
    }

    // 3. Phase 3: TAKE DOWNBEAT (Beat F + N onwards -> PLAY / SING NOW!)
    resetHudRippleRings();
    if (isPracticeDryRun) {
      hudStageCoach.dataset.coachPhase = 'tap';
      if (hudCoachPhasePill) hudCoachPhasePill.textContent = 'VERIFYING';
      if (hudCoachHeadline) hudCoachHeadline.textContent = 'Scoring your sync taps...';
      if (hudCoachCountBadge) hudCoachCountBadge.textContent = `${sess.detectedTapCount}/${numBeats}`;
      return { phase: 'practice_verify', arrowX: HUD_TARGET_X };
    }

    const beatsPastDownbeat = beatFloat - downbeatNum;
    if (beatsPastDownbeat * sess.dt > 2.6) {
      // Collapse stage coach after 2.6s into the active take so waveforms remain completely unobstructed
      hudStageCoach.hidden = true;
      return { phase: 'play_collapsed', arrowX: HUD_TARGET_X };
    }

    hudStageCoach.hidden = false;
    if (hudTargetArenaWrap) hudTargetArenaWrap.hidden = true;
    hudStageCoach.dataset.coachPhase = 'play';
    if (hudCoachPhasePill) hudCoachPhasePill.textContent = '3 \u00B7 PLAY NOW!';
    if (hudCoachHeadline) {
      hudCoachHeadline.textContent = isSyncMode
        ? 'PLAY / SING NOW! (Sync taps auto-trimmed)'
        : 'RECORDING \u2014 PLAY / SING NOW!';
    }
    if (hudCoachCountBadge) hudCoachCountBadge.textContent = 'REC';
    if (hudCoachSubtext) {
      hudCoachSubtext.textContent = 'Live take in progress \u2014 press Stop when finished.';
    }
    return { phase: 'play', arrowX: HUD_TARGET_X };
  }

  function stopHudStageCoach() {
    if (hudCoachRafId !== null) {
      cancelAnimationFrame(hudCoachRafId);
      hudCoachRafId = null;
    }
    hudCoachSession = null;
    resetHudRippleRings();
    if (hudStageCoach) {
      hudStageCoach.hidden = true;
    }
  }

  function notifyHudStageCoachTapDetected(detectedCount, totalCount) {
    if (!hudCoachSession) return;
    hudCoachSession.detectedTapCount = detectedCount;
    if (hudCoachSubtext && hudStageCoach && hudStageCoach.dataset.coachPhase === 'tap') {
      hudCoachSubtext.textContent = `\u2713 Heard ${detectedCount}/${totalCount} sync taps!`;
    }
  }

  function startHudStageCoach({ ctx, beat1CtxTime, dt, firstBeat = 5, numBeats = 4, isSyncMode = true, isPracticeDryRun = false }) {
    stopHudStageCoach();
    if (!hudStageCoach) return;
    const reducedMotion = Boolean(
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
    const pips = buildHudFlightWaypoints(Math.max(0, firstBeat - 1));
    const rawOutLat = ctx ? ((Number(ctx.outputLatency) || 0) + (Number(ctx.baseLatency) || 0)) : 0;
    const visualLatSec = Math.min(0.42, Math.max(0, rawOutLat));

    const sess = {
      ctx,
      beat1CtxTime,
      dt: Math.max(0.15, Number(dt) || 0.5),
      firstBeat: Math.max(1, firstBeat | 0),
      numBeats: Math.max(0, numBeats | 0),
      isSyncMode: Boolean(isSyncMode),
      isPracticeDryRun: Boolean(isPracticeDryRun),
      reducedMotion,
      visualLatSec,
      detectedTapCount: 0,
      pips
    };
    hudCoachSession = sess;
    hudStageCoach.hidden = false;
    if (hudTargetArenaWrap) hudTargetArenaWrap.hidden = false;

    const stepFrame = () => {
      if (hudCoachSession !== sess || !isRecording) {
        hudCoachRafId = null;
        return;
      }
      const nowCtx = sess.ctx ? (sess.ctx.currentTime || 0) : sess.beat1CtxTime;
      const heardSec = (nowCtx - sess.visualLatSec) - sess.beat1CtxTime;
      const beatFloat = 1 + (heardSec / sess.dt);
      const stateOut = renderHudStageCoachAtBeat(beatFloat, sess);
      if (stateOut && stateOut.phase === 'play_collapsed') {
        hudCoachRafId = null;
        return;
      }
      hudCoachRafId = requestAnimationFrame(stepFrame);
    };

    renderHudStageCoachAtBeat(1.0, sess);
    hudCoachRafId = requestAnimationFrame(stepFrame);
  }

  // Expose deterministic frame stepper for automated beat-by-beat verification
  window.__nanodawTestCoach = {
    startHudStageCoach,
    renderHudStageCoachAtBeat,
    stopHudStageCoach,
    buildHudFlightWaypoints
  };
  updateSyncSequencePreview();
  if (recordSetupModal) {
    recordSetupModal.addEventListener('click', (e) => {
      if (e.target === recordSetupModal) {
        closeRecordSetupModalCleanly('backdrop_click');
      }
    });
  }

  // Auto-finish take ONLY when reaching the maximum project length supported by NANOdaw (recording past existing tracks extends the project)
  audio.on('max_recording_duration_reached', () => {
    if (isRecording) {
      triggerMaxRecordingDurationAutoStop('audio_engine');
    }
  });

  // --- Native <dialog> Light-Dismiss Polyfill Helper for Safari ---
  function attachDialogLightDismissFallback(dlg) {
    if (!dlg || ('closedBy' in HTMLDialogElement.prototype)) return;
    const isOutside = (e) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dlg.addEventListener('pointerdown', (e) => {
      pressedOutside = isOutside(e);
    });
    dlg.addEventListener('pointerup', (e) => {
      if (pressedOutside && isOutside(e)) {
        dlg.close();
      }
    });
  }

  // --- Header Project Rename Dialog Controller ---
  const renameProjectDialog = document.getElementById('renameProjectDialog');
  const renameProjectForm = document.getElementById('renameProjectForm');
  const renameProjectInput = document.getElementById('renameProjectInput');
  const btnCloseRenameDialog = document.getElementById('btnCloseRenameDialog');
  const btnCancelRenameProject = document.getElementById('btnCancelRenameProject');

  attachDialogLightDismissFallback(renameProjectDialog);

  if (renameProjectDialog) {
    renameProjectDialog.addEventListener('close', () => {
      renameProjectDialog.returnValue = '';
    });
  }

  if (projectTitleEl && renameProjectDialog && renameProjectInput) {
    projectTitleEl.addEventListener('click', () => {
      const currentTitle = state.project ? state.project.title : '';
      renameProjectInput.value = state.isPlaceholderProjectTitle(currentTitle) ? '' : currentTitle;
      renameProjectInput.placeholder = 'Enter project name...';
      renameProjectDialog.returnValue = '';
      if (typeof renameProjectDialog.showModal === 'function') {
        renameProjectDialog.showModal();
        renameProjectInput.focus();
        renameProjectInput.select();
      }
    });
  }
  if (btnCloseRenameDialog && renameProjectDialog) {
    btnCloseRenameDialog.addEventListener('click', () => renameProjectDialog.close());
  }
  if (btnCancelRenameProject && renameProjectDialog) {
    btnCancelRenameProject.addEventListener('click', () => renameProjectDialog.close());
  }
  if (renameProjectForm && renameProjectInput && renameProjectDialog) {
    renameProjectForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const nextName = renameProjectInput.value.trim();
      if (!nextName || state.isPlaceholderProjectTitle(nextName)) {
        renameProjectInput.focus();
        return;
      }
      state.setProjectTitle(nextName);
      renameProjectDialog.close();
      showToast(`Project renamed to "${nextName}"`, 'success', 2400);
    });
  }

  // --- Unified File Dialog Controller (Tabs: Open | Local Save | Cloud Save) ---
  const btnFile = document.getElementById('btnFile');
  const fileDialog = document.getElementById('fileDialog');
  const btnCloseFileDialog = document.getElementById('btnCloseFileDialog');
  const fileTabOpen = document.getElementById('fileTabOpen');
  const fileTabSave = document.getElementById('fileTabSave');
  const fileTabCloudSave = document.getElementById('fileTabCloudSave');
  const filePanelOpen = document.getElementById('filePanelOpen');
  const filePanelSave = document.getElementById('filePanelSave');
  const filePanelCloudSave = document.getElementById('filePanelCloudSave');
  const btnCancelAudioExport = document.getElementById('btnCancelAudioExport');
  const exportForm = document.getElementById('exportForm');
  const exportProjectNameInput = document.getElementById('exportProjectNameInput');
  const exportProjectNameError = document.getElementById('exportProjectNameError');
  const exportKindBundle = document.getElementById('exportKindBundle');
  const exportKindAudio = document.getElementById('exportKindAudio');
  const exportPanelBundle = document.getElementById('exportPanelBundle');
  const exportPanelAudio = document.getElementById('exportPanelAudio');
  const bundleModeFlac16 = document.getElementById('bundleModeFlac16');
  const bundleModeFlac24 = document.getElementById('bundleModeFlac24');
  const bundleModeMp3 = document.getElementById('bundleModeMp3');
  const audioExportTarget = document.getElementById('audioExportTarget');
  const mixFormatFlac = document.getElementById('mixFormatFlac');
  const mixFormatWav = document.getElementById('mixFormatWav');
  const mixFormatMp3 = document.getElementById('mixFormatMp3');
  const mixBitDepthGroup = document.getElementById('mixBitDepthGroup');
  const mixDepth16 = document.getElementById('mixDepth16');
  const mixDepth24 = document.getElementById('mixDepth24');
  const exportInfoBox = document.getElementById('exportInfoBox');
  const audioExportProgress = document.getElementById('audioExportProgress');
  const audioExportProgressText = document.getElementById('audioExportProgressText');
  const btnStartAudioExport = document.getElementById('btnStartAudioExport');

  let exportInFlight = false;
  let exportNameFieldTouched = false;
  let activeFileTab = 'open'; // 'open' | 'save'

  attachDialogLightDismissFallback(fileDialog);

  function setFileDialogTab(tabName, moveFocusToTab = false) {
    const normalized = (tabName === 'save' || tabName === 'cloud-save') ? tabName : 'open';
    activeFileTab = normalized;
    const isOpen = normalized === 'open';
    const isSave = normalized === 'save';
    const isCloudSave = normalized === 'cloud-save';

    if (fileTabOpen) {
      fileTabOpen.setAttribute('aria-selected', isOpen ? 'true' : 'false');
      fileTabOpen.tabIndex = isOpen ? 0 : -1;
    }
    if (fileTabSave) {
      fileTabSave.setAttribute('aria-selected', isSave ? 'true' : 'false');
      fileTabSave.tabIndex = isSave ? 0 : -1;
    }
    if (fileTabCloudSave) {
      fileTabCloudSave.setAttribute('aria-selected', isCloudSave ? 'true' : 'false');
      fileTabCloudSave.tabIndex = isCloudSave ? 0 : -1;
    }
    if (filePanelOpen) filePanelOpen.hidden = !isOpen;
    if (filePanelSave) filePanelSave.hidden = !isSave;
    if (filePanelCloudSave) filePanelCloudSave.hidden = !isCloudSave;

    if (isSave) {
      if (window.FlacCodec && typeof window.FlacCodec.ensureLibFlac === 'function') {
        window.FlacCodec.ensureLibFlac().catch(() => {});
      }
      populateAudioExportTargets();
      updateExportDialogUI();
    } else if (isCloudSave && cloudController) {
      cloudController.prepareCloudSaveTab();
    } else if (isOpen && cloudController) {
      cloudController.refreshSessionAndProjects();
    }

    if (moveFocusToTab) {
      const targetBtn = isCloudSave ? fileTabCloudSave : (isSave ? fileTabSave : fileTabOpen);
      if (targetBtn) targetBtn.focus();
    }
  }

  if (fileTabOpen) {
    fileTabOpen.addEventListener('click', () => setFileDialogTab('open', false));
  }
  if (fileTabSave) {
    fileTabSave.addEventListener('click', () => setFileDialogTab('save', false));
  }
  if (fileTabCloudSave) {
    fileTabCloudSave.addEventListener('click', () => setFileDialogTab('cloud-save', false));
  }

  // Accessible keyboard roving tabindex (selection follows focus on ArrowLeft / ArrowRight / Home / End)
  const fileTabOrder = ['open', 'save', 'cloud-save'];
  [fileTabOpen, fileTabSave, fileTabCloudSave].forEach((tabBtn) => {
    if (!tabBtn) return;
    tabBtn.addEventListener('keydown', (e) => {
      const curIdx = Math.max(0, fileTabOrder.indexOf(activeFileTab));
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setFileDialogTab(fileTabOrder[(curIdx + 1) % fileTabOrder.length], true);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setFileDialogTab(fileTabOrder[(curIdx - 1 + fileTabOrder.length) % fileTabOrder.length], true);
      } else if (e.key === 'Home') {
        e.preventDefault();
        setFileDialogTab('open', true);
      } else if (e.key === 'End') {
        e.preventDefault();
        setFileDialogTab('cloud-save', true);
      }
    });
  });

  if (fileDialog) {
    fileDialog.addEventListener('close', () => {
      fileDialog.returnValue = '';
      if (localReopenHintBanner) {
        localReopenHintBanner.hidden = true;
        localReopenHintBanner.textContent = '';
      }
    });
  }

  function getSelectedExportKind() {
    return (exportKindAudio && exportKindAudio.checked) ? 'audio' : 'bundle';
  }

  function getSelectedBundleAudioSpec() {
    if (bundleModeMp3 && bundleModeMp3.checked) return { format: 'mp3', bitDepth: null };
    if (bundleModeFlac24 && bundleModeFlac24.checked) return { format: 'flac', bitDepth: 24 };
    return { format: 'flac', bitDepth: 16 };
  }

  function getSelectedMixAudioSpec() {
    const format = (mixFormatMp3 && mixFormatMp3.checked)
      ? 'mp3'
      : ((mixFormatWav && mixFormatWav.checked) ? 'wav' : 'flac');
    const bitDepth = (mixDepth24 && mixDepth24.checked) ? 24 : 16;
    return { format, bitDepth };
  }

  function clearExportNameError() {
    if (exportProjectNameInput) {
      exportProjectNameInput.removeAttribute('aria-invalid');
    }
    if (exportProjectNameError) {
      exportProjectNameError.textContent = '';
    }
  }

  function validateExportProjectName(showError = true) {
    if (!exportProjectNameInput) return { valid: true, name: 'nanodaw-project' };
    const val = exportProjectNameInput.value.trim();
    if (!val || state.isPlaceholderProjectTitle(val)) {
      if (showError) {
        exportProjectNameInput.setAttribute('aria-invalid', 'true');
        if (exportProjectNameError) {
          exportProjectNameError.textContent = 'Please choose a Project Name to unify your saved archive.';
        }
      }
      return { valid: false, name: '' };
    }
    clearExportNameError();
    return { valid: true, name: val };
  }

  function populateAudioExportTargets() {
    if (!audioExportTarget) return;
    const prevVal = audioExportTarget.value;
    audioExportTarget.innerHTML = '';

    const mixOpt = document.createElement('option');
    mixOpt.value = 'mix';
    mixOpt.textContent = 'Full mix (applies volume / mute / solo)';
    audioExportTarget.appendChild(mixOpt);

    audio.tracks.forEach((track, idx) => {
      const opt = document.createElement('option');
      opt.value = String(idx);
      const offsetSec = (track.offset || 0).toFixed(2);
      opt.textContent = `Track ${idx + 1}: ${track.name} (offset: ${offsetSec}s)`;
      audioExportTarget.appendChild(opt);
    });

    if (prevVal && Array.from(audioExportTarget.options).some(o => o.value === prevVal)) {
      audioExportTarget.value = prevVal;
    }
  }

  function updateExportDialogUI() {
    const kind = getSelectedExportKind();
    const isBundle = kind === 'bundle';

    if (exportPanelBundle) exportPanelBundle.hidden = !isBundle;
    if (exportPanelAudio) exportPanelAudio.hidden = isBundle;

    const mixSpec = getSelectedMixAudioSpec();
    if (mixBitDepthGroup) {
      mixBitDepthGroup.hidden = (mixSpec.format === 'mp3');
    }

    if (btnStartAudioExport && !exportInFlight) {
      btnStartAudioExport.textContent = isBundle ? 'Save Project (.nanodaw)' : 'Download Audio';
    }

    if (!exportInfoBox) return;
    const rawName = exportProjectNameInput ? exportProjectNameInput.value.trim() : '';
    const slug = (window.ProjectBundle && window.ProjectBundle.slugifyName)
      ? window.ProjectBundle.slugifyName(rawName || 'my-project', 'my-project')
      : 'my-project';

    if (isBundle) {
      const bSpec = getSelectedBundleAudioSpec();
      const tracks = audio.tracks || [];
      let passCount = 0;
      for (let i = 0; i < tracks.length; i++) {
        const t = tracks[i];
        if (!t || t.waveformDirty || !t.sourceBytes) continue;
        if (t.sourceFormat === 'mp3') passCount++;
        else if (bSpec.format === 'flac' && t.sourceFormat === 'flac' && t.sourceBitDepth === bSpec.bitDepth) passCount++;
      }
      const encCount = Math.max(0, tracks.length - passCount);
      const fmtDesc = bSpec.format === 'mp3' ? '192 kbps MP3' : `${bSpec.bitDepth}-bit lossless FLAC`;
      const passNote = tracks.length === 0
        ? 'Saves project manifest (playhead, zoom, markers, tempo).'
        : (passCount > 0
          ? `${passCount} untouched track${passCount === 1 ? '' : 's'} pass through with zero re-encoding; ${encCount} encode as ${fmtDesc}.`
          : `Encodes ${encCount} track${encCount === 1 ? '' : 's'} as ${fmtDesc} (raw unpadded clips + exact timeline state).`);
      exportInfoBox.textContent = `Saves "${slug}.nanodaw" (${tracks.length} track${tracks.length === 1 ? '' : 's'}). ${passNote}`;
    } else {
      const targetVal = audioExportTarget ? audioExportTarget.value : 'mix';
      const depthSuffix = mixSpec.format === 'mp3' ? '' : `_${mixSpec.bitDepth}bit`;
      if (targetVal === 'mix') {
        exportInfoBox.textContent = `Saves "${slug}_full-mix${depthSuffix}.${mixSpec.format}" — renders all active project tracks mixed together with volume, mute, and solo settings.`;
      } else {
        const idx = parseInt(targetVal, 10);
        const track = audio.tracks[idx];
        const offsetSec = (track?.offset || 0).toFixed(2);
        exportInfoBox.textContent = `Exports DAW stem for "${track?.name || 'Track'}" preceded with sample-accurate silence (${offsetSec}s) and a soft amplitude ramp (volume/mute/solo bypassed).`;
      }
    }
  }

  function closeFileDialog() {
    if (exportInFlight || (cloudController && cloudController.isCloudSaveBusy())) return;
    if (fileDialog && fileDialog.open) {
      fileDialog.close();
    }
  }
  closeFileDialogFn = closeFileDialog;

  function openFileDialog(initialTab = 'open', reopenPromptMessage = '', promptOptions = {}) {
    if (!fileDialog) return;
    if (isRecordingBusy()) {
      showToast('Stop recording before opening the File menu.', 'warning', 3000);
      return;
    }
    populateAudioExportTargets();
    exportNameFieldTouched = false;
    clearExportNameError();

    const curTitle = state.project ? state.project.title : '';
    const hasUserTitle = state.isProjectNamed && !state.isPlaceholderProjectTitle(curTitle);
    if (exportProjectNameInput) {
      exportProjectNameInput.value = hasUserTitle ? curTitle : '';
    }

    const pref = state.project && state.project.bundleAudioPreference;
    if (pref) {
      if (pref.format === 'mp3' && bundleModeMp3) bundleModeMp3.checked = true;
      else if (pref.format === 'flac' && pref.bitDepth === 24 && bundleModeFlac24) bundleModeFlac24.checked = true;
      else if (bundleModeFlac16) bundleModeFlac16.checked = true;
    }

    const dropzoneTitleEl = localBundleDropzone ? localBundleDropzone.querySelector('.local-bundle-title') : null;
    if (dropzoneTitleEl) {
      dropzoneTitleEl.textContent = (promptOptions && promptOptions.targetFilename)
        ? `Pick "${promptOptions.targetFilename}"`
        : 'Open Project or Audio / Video Files';
    }

    if (localReopenHintBanner) {
      if (reopenPromptMessage) {
        localReopenHintBanner.textContent = reopenPromptMessage;
        localReopenHintBanner.hidden = false;
      } else {
        localReopenHintBanner.textContent = '';
        localReopenHintBanner.hidden = true;
      }
    }

    setFileDialogTab(initialTab, false);
    fileDialog.returnValue = '';
    if (!fileDialog.open && typeof fileDialog.showModal === 'function') {
      fileDialog.showModal();
    }
    if (initialTab === 'save' && !hasUserTitle && exportProjectNameInput) {
      exportProjectNameInput.focus();
    } else if (initialTab === 'open' && promptOptions && promptOptions.autoTriggerPicker && jsonFileInput) {
      try { jsonFileInput.focus(); } catch (_) {}
      try { jsonFileInput.click(); } catch (_) {}
    }
  }
  openFileDialogFn = openFileDialog;

  if (fileDialog) {
    fileDialog.addEventListener('close', () => {
      const dropzoneTitleEl = localBundleDropzone ? localBundleDropzone.querySelector('.local-bundle-title') : null;
      if (dropzoneTitleEl) {
        dropzoneTitleEl.textContent = 'Open Project or Audio / Video Files';
      }
      if (localReopenHintBanner) {
        localReopenHintBanner.hidden = true;
        localReopenHintBanner.textContent = '';
      }
      if (pendingLocalPromptActive) {
        pendingLocalPromptActive = false;
        pendingUrlHashOverride = null;
        state.suppressUrlSync = false;
        state.scheduleUrlUpdate();
      }
    });
  }

  if (pendingStartupLocalPrompt) {
    const promptSnap = pendingStartupLocalPrompt;
    pendingStartupLocalPrompt = null;
    openFileDialog(promptSnap.tab || 'open', promptSnap.message || '', promptSnap.options || {});
  }

  if (btnFile && fileDialog) {
    btnFile.addEventListener('click', () => {
      openFileDialog(activeFileTab, '');
    });
  }

  if (btnCloseFileDialog) {
    btnCloseFileDialog.addEventListener('click', closeFileDialog);
  }
  if (btnCancelAudioExport) {
    btnCancelAudioExport.addEventListener('click', closeFileDialog);
  }

  if (exportProjectNameInput) {
    exportProjectNameInput.addEventListener('input', () => {
      if (exportProjectNameInput.hasAttribute('aria-invalid') && exportProjectNameInput.value.trim()) {
        validateExportProjectName(false);
      }
      updateExportDialogUI();
    });
    exportProjectNameInput.addEventListener('blur', () => {
      if (exportNameFieldTouched && exportProjectNameInput.value.trim()) {
        validateExportProjectName(true);
      }
      exportNameFieldTouched = true;
    });
  }

  [
    exportKindBundle, exportKindAudio,
    bundleModeFlac16, bundleModeFlac24, bundleModeMp3,
    audioExportTarget,
    mixFormatFlac, mixFormatWav, mixFormatMp3,
    mixDepth16, mixDepth24
  ].forEach((ctrl) => {
    if (ctrl) ctrl.addEventListener('change', updateExportDialogUI);
  });

  if (exportForm) {
    exportForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (exportInFlight) return;

      const nameCheck = validateExportProjectName(true);
      if (!nameCheck.valid) {
        if (exportProjectNameInput) exportProjectNameInput.focus();
        return;
      }

      // Commit user-chosen project name across header & project state
      state.setProjectTitle(nameCheck.name);

      const kind = getSelectedExportKind();
      if (kind === 'audio' && (!audio.tracks || audio.tracks.length === 0)) {
        showToast('No audio tracks available to export yet.', 'warning', 3500);
        return;
      }

      exportInFlight = true;
      if (btnStartAudioExport) btnStartAudioExport.disabled = true;
      if (audioExportProgress) {
        audioExportProgress.hidden = false;
      }

      beginAppFileOp(kind === 'bundle' ? 'local_bundle_save' : 'local_audio_export', {
        projectTitle: nameCheck.name,
        kind,
        trackCount: audio.tracks ? audio.tracks.length : 0
      });

      try {
        let blob;
        let filename;
        let toastMsg;

        if (kind === 'bundle') {
          const bSpec = getSelectedBundleAudioSpec();
          if (audioExportProgressText) {
            audioExportProgressText.textContent = 'Preparing .nanodaw archive...';
          }
          const res = await audio.exportProjectBundle({
            projectTitle: nameCheck.name,
            format: bSpec.format,
            bitDepth: bSpec.bitDepth || 16,
            onProgress: (info) => {
              if (audioExportProgressText && info && info.detail) {
                audioExportProgressText.textContent = info.detail;
              }
            }
          });
          blob = res.blob;
          filename = res.filename;

          // Saving the entire project archive resets unsaved-local-changes flag & updates ?project=<localFile>
          state.clearUnsavedChanges();
          if (state.isNoneProject || state.isLocalBundle) {
            state.suppressUrlSync = false;
            state.setProjectSource(normalizeLocalProjectRef(filename), { isLocalBundle: true, isNoneProject: false });
            isNewProjectSession = false;
          }

          const st = res.stats;
          const summaryBits = [];
          if (st.passthroughCount > 0) summaryBits.push(`${st.passthroughCount} untouched`);
          if (st.encodedCount > 0) summaryBits.push(`${st.encodedCount} encoded`);
          const detailSuffix = summaryBits.length > 0 ? ` (${summaryBits.join(', ')})` : '';
          toastMsg = `Saved "${filename}"${detailSuffix}`;
        } else {
          const mixSpec = getSelectedMixAudioSpec();
          const targetVal = audioExportTarget ? audioExportTarget.value : 'mix';
          const fmtLabel = mixSpec.format === 'mp3'
            ? 'MP3 (192k)'
            : `${mixSpec.bitDepth}-bit ${mixSpec.format.toUpperCase()}`;
          if (audioExportProgressText) {
            audioExportProgressText.textContent = `Rendering ${fmtLabel} audio...`;
          }

          const res = targetVal === 'mix'
            ? await audio.exportFullMix(mixSpec.format, mixSpec.bitDepth)
            : await audio.exportTrack(parseInt(targetVal, 10), mixSpec.format, mixSpec.bitDepth);
          blob = res.blob;
          filename = res.filename;
          toastMsg = `Exported "${filename}" successfully!`;
        }

        const dlUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = dlUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(dlUrl), 30000);

        endAppFileOp('completed', {
          filename,
          byteSize: blob ? blob.size : 0
        });
        exportInFlight = false;
        if (fileDialog && fileDialog.open) {
          fileDialog.close();
        }
        showToast(toastMsg, 'success', 3800);
      } catch (err) {
        console.error('Save failed:', err);
        endAppFileOp('error', {
          error: err && err.message ? err.message : String(err)
        });
        showToast(`Save failed: ${err.message}`, 'error', 5000);
      } finally {
        exportInFlight = false;
        if (btnStartAudioExport) btnStartAudioExport.disabled = false;
        if (audioExportProgress) audioExportProgress.hidden = true;
        updateExportDialogUI();
      }
    });
  }

  // --- Irreversible Delete Track Confirmation Controller (Native <dialog>) ---
  const deleteTrackConfirmDialog = document.getElementById('deleteTrackConfirmDialog');
  const deleteTrackConfirmDesc = document.getElementById('deleteTrackConfirmDesc');
  let pendingDeleteTrackIndex = null;

  if (deleteTrackConfirmDialog && !('closedBy' in HTMLDialogElement.prototype)) {
    const isOutsideDialog = (e, dlg) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    deleteTrackConfirmDialog.addEventListener('pointerdown', (e) => {
      pressedOutside = isOutsideDialog(e, deleteTrackConfirmDialog);
    });
    deleteTrackConfirmDialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && isOutsideDialog(e, deleteTrackConfirmDialog)) {
        deleteTrackConfirmDialog.close();
      }
    });
  }

  if (deleteTrackConfirmDialog) {
    deleteTrackConfirmDialog.addEventListener('close', () => {
      const choice = deleteTrackConfirmDialog.returnValue;
      deleteTrackConfirmDialog.returnValue = '';
      const idx = pendingDeleteTrackIndex;
      pendingDeleteTrackIndex = null;

      if (timeline && typeof timeline.closeAllMobileDeleteRows === 'function') {
        timeline.closeAllMobileDeleteRows();
      }

      if (choice === 'delete' && idx !== null && idx >= 0 && idx < audio.tracks.length) {
        if (isRecordingBusy()) {
          showToast('Stop recording before deleting a track.', 'warning', 3000);
          return;
        }
        const removed = audio.deleteTrack(idx);
        const removedName = removed?.name || `Track ${idx + 1}`;
        showToast(`Deleted "${removedName}"`, 'info', 2500);
      }
    });
  }

  timeline.onRequestDeleteTrack = (trackIndex) => {
    if (isRecordingBusy()) {
      showToast('Stop recording before deleting a track.', 'warning', 3000);
      return;
    }
    const track = state.project?.tracks?.[trackIndex] || audio.tracks?.[trackIndex];
    if (!track) return;

    pendingDeleteTrackIndex = trackIndex;
    const trackLabel = track.name || `Track ${trackIndex + 1}`;
    if (deleteTrackConfirmDesc) {
      deleteTrackConfirmDesc.textContent = `Permanently delete "${trackLabel}"? This action is irreversible and cannot be undone.`;
    }

    if (deleteTrackConfirmDialog && typeof deleteTrackConfirmDialog.showModal === 'function') {
      deleteTrackConfirmDialog.returnValue = '';
      deleteTrackConfirmDialog.showModal();
    } else if (confirm(`Permanently delete "${trackLabel}"? This action cannot be undone.`)) {
      pendingDeleteTrackIndex = null;
      if (timeline && typeof timeline.closeAllMobileDeleteRows === 'function') {
        timeline.closeAllMobileDeleteRows();
      }
      audio.deleteTrack(trackIndex);
      showToast(`Deleted "${trackLabel}"`, 'info', 2500);
    }
  };

  // =========================================================================
  // DETAILED WAVE EDITING MODE CONTROLLER (v99)
  // =========================================================================
  const waveEditModeBadge = document.getElementById('waveEditModeBadge');
  const waveEditToolbar = document.getElementById('waveEditToolbar');
  const waveEditMobileOpsBar = document.getElementById('waveEditMobileOpsBar');
  const btnExitWaveEdit = document.getElementById('btnExitWaveEdit');
  const editSelStartDisplay = document.getElementById('editSelStartDisplay');
  const editSelDurDisplay = document.getElementById('editSelDurDisplay');
  const editSelStartShort = document.getElementById('editSelStartShort');
  const editSelDurShort = document.getElementById('editSelDurShort');
  const btnClearEditPins = document.getElementById('btnClearEditPins');

  const btnEditTempoMeter = document.getElementById('btnEditTempoMeter');
  const editTempoMeterFull = document.getElementById('editTempoMeterFull');
  const editTempoMeterShort = document.getElementById('editTempoMeterShort');
  const btnEditPreviewPlay = document.getElementById('btnEditPreviewPlay');

  const btnToggleBarsDesktop = document.getElementById('btnToggleBarsDesktop');
  const btnToggleBeatsDesktop = document.getElementById('btnToggleBeatsDesktop');
  const btnToggleBarsMobile = document.getElementById('btnToggleBarsMobile');
  const btnToggleBeatsMobile = document.getElementById('btnToggleBeatsMobile');

  const desktopEdit5BtnGroup = document.getElementById('desktopEdit5BtnGroup');
  const desktopEditUndoKeepGroup = document.getElementById('desktopEditUndoKeepGroup');
  const desktopAppliedOpLabel = document.getElementById('desktopAppliedOpLabel');
  const btnDesktopEditUndo = document.getElementById('btnDesktopEditUndo');
  const btnDesktopEditKeep = document.getElementById('btnDesktopEditKeep');

  const mobileEdit5BtnGroup = document.getElementById('mobileEdit5BtnGroup');
  const mobileEditUndoKeepGroup = document.getElementById('mobileEditUndoKeepGroup');
  const mobileAppliedOpLabel = document.getElementById('mobileAppliedOpLabel');
  const btnMobileEditUndo = document.getElementById('btnMobileEditUndo');
  const btnMobileEditKeep = document.getElementById('btnMobileEditKeep');

  const btnEditClear = document.getElementById('btnEditClear');
  const btnEditDelete = document.getElementById('btnEditDelete');
  const btnEditLoop = document.getElementById('btnEditLoop');
  const btnEditGap = document.getElementById('btnEditGap');
  const btnEditMove = document.getElementById('btnEditMove');

  const btnMobileEditClear = document.getElementById('btnMobileEditClear');
  const btnMobileEditDelete = document.getElementById('btnMobileEditDelete');
  const btnMobileEditLoop = document.getElementById('btnMobileEditLoop');
  const btnMobileEditGap = document.getElementById('btnMobileEditGap');
  const btnMobileEditMove = document.getElementById('btnMobileEditMove');

  const editTracksCountLabel = document.getElementById('editTracksCountLabel');
  const btnEditTracksAll = document.getElementById('btnEditTracksAll');
  const btnEditTracksNone = document.getElementById('btnEditTracksNone');
  const btnEditTracksMobileToggle = document.getElementById('btnEditTracksMobileToggle');

  // Wave Edit Dialogs
  const editLauncherDialog = document.getElementById('editLauncherDialog');
  const btnCloseEditLauncher = document.getElementById('btnCloseEditLauncher');
  const launcherPlayheadTime = document.getElementById('launcherPlayheadTime');
  const editLauncherMarkerName = document.getElementById('editLauncherMarkerName');
  const btnLauncherAddMarker = document.getElementById('btnLauncherAddMarker');
  const btnEnterWaveEditMode = document.getElementById('btnEnterWaveEditMode');

  const tempoMeterDialog = document.getElementById('tempoMeterDialog');
  const btnCloseTempoMeter = document.getElementById('btnCloseTempoMeter');
  const btnCancelTempoMeter = document.getElementById('btnCancelTempoMeter');
  const btnApplyTempoMeter = document.getElementById('btnApplyTempoMeter');
  const editTempoBpmInput = document.getElementById('editTempoBpmInput');
  const btnEditTapTempoPad = document.getElementById('btnEditTapTempoPad');
  const editTapTempoSub = document.getElementById('editTapTempoSub');
  const editSigNumInput = document.getElementById('editSigNumInput');
  const editSigDenSelect = document.getElementById('editSigDenSelect');

  const editParamDialog = document.getElementById('editParamDialog');
  const editParamDialogTitle = document.getElementById('editParamDialogTitle');
  const editParamDialogLabel = document.getElementById('editParamDialogLabel');
  const editParamNInput = document.getElementById('editParamNInput');
  const editParamPreviewText = document.getElementById('editParamPreviewText');
  const btnCloseEditParam = document.getElementById('btnCloseEditParam');
  const btnCancelEditParam = document.getElementById('btnCancelEditParam');
  const btnApplyEditParam = document.getElementById('btnApplyEditParam');

  let isWaveEditActive = false;
  let pendingWaveEditUndo = null;
  let waveEditOpInFlight = false;
  let activeEditParamMode = 'loop'; // 'loop' | 'gap'
  let tapTempoTimestamps = [];

  function stopWaveEditPreviewIfPlaying() {
    if (audio && audio.isEditPreviewPlaying && typeof audio.stopEditPreviewLoop === 'function') {
      audio.stopEditPreviewLoop();
    }
  }

  function updateEditPreviewPlayButtonUI(isPlaying) {
    if (!btnEditPreviewPlay) return;
    if (isPlaying) {
      btnEditPreviewPlay.classList.add('playing');
      btnEditPreviewPlay.title = 'Stop Selection Loop (Space)';
      btnEditPreviewPlay.setAttribute('aria-label', 'Stop selection loop preview');
      btnEditPreviewPlay.innerHTML = `
        <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <rect x="5" y="5" width="14" height="14" rx="2"/>
        </svg>
      `;
    } else {
      btnEditPreviewPlay.classList.remove('playing');
      btnEditPreviewPlay.title = 'Loop Play Selection (Space)';
      btnEditPreviewPlay.setAttribute('aria-label', 'Loop play selected range and tracks');
      btnEditPreviewPlay.innerHTML = `
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <polygon points="6 4 20 12 6 20 6 4"/>
        </svg>
      `;
    }
  }

  audio.on('edit_preview_started', () => {
    updateEditPreviewPlayButtonUI(true);
    requestWakeLock();
  });
  audio.on('edit_preview_stopped', () => {
    updateEditPreviewPlayButtonUI(false);
    if (!audio.isPlaying) {
      releaseWakeLock();
    }
  });

  function handleToggleWaveEditPreviewPlay() {
    if (!isWaveEditActive) return;
    if (audio.isEditPreviewPlaying) {
      audio.stopEditPreviewLoop();
      return;
    }
    const range = timeline.getWaveEditRange();
    if (!range || !timeline.editSelectedTracks || timeline.editSelectedTracks.size === 0) return;
    audio.startEditPreviewLoop(range.t1, range.t2, timeline.editSelectedTracks);
  }

  if (btnEditPreviewPlay) {
    btnEditPreviewPlay.addEventListener('click', handleToggleWaveEditPreviewPlay);
  }

  function getNormalizedProjectMeter() {
    const bpm = state.getProjectTempo ? state.getProjectTempo() : 120;
    const rawSig = state.getProjectTimeSignature ? state.getProjectTimeSignature() : [4, 4];
    const num = Array.isArray(rawSig) ? (Number(rawSig[0]) || 4) : (Number(rawSig?.num) || 4);
    const den = Array.isArray(rawSig) ? (Number(rawSig[1]) || 4) : (Number(rawSig?.den) || 4);
    return { bpm, num, den };
  }

  function attachDialogBackdropFallback(dlg) {
    if (!dlg || ('closedBy' in HTMLDialogElement.prototype)) return;
    const isOutside = (ev) => {
      const r = dlg.getBoundingClientRect();
      return ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom;
    };
    let pressedOut = false;
    dlg.addEventListener('pointerdown', (ev) => { pressedOut = isOutside(ev); });
    dlg.addEventListener('pointerup', (ev) => {
      if (pressedOut && isOutside(ev)) dlg.close();
    });
  }
  attachDialogBackdropFallback(editLauncherDialog);
  attachDialogBackdropFallback(tempoMeterDialog);
  attachDialogBackdropFallback(editParamDialog);

  // Roving-tabindex fallback for role="toolbar" when native focusgroup is unsupported
  function getVisibleToolbarStops(toolbarEl) {
    if (!toolbarEl || toolbarEl.hidden) return [];
    const candidates = Array.from(toolbarEl.querySelectorAll('button'));
    return candidates.filter((btn) => {
      if (btn.disabled || btn.hidden) return false;
      let cur = btn;
      while (cur && cur !== toolbarEl) {
        if (cur.hidden) return false;
        const cs = window.getComputedStyle(cur);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        cur = cur.parentElement;
      }
      return true;
    });
  }

  function syncToolbarRovingStops(toolbarEl, preferredEl = null) {
    if (!toolbarEl || ('focusGroup' in HTMLElement.prototype)) return;
    const stops = getVisibleToolbarStops(toolbarEl);
    if (stops.length === 0) return;
    const activeTarget = (preferredEl && stops.includes(preferredEl))
      ? preferredEl
      : (stops.find((el) => el.tabIndex === 0) || stops[0]);
    stops.forEach((el) => {
      el.tabIndex = el === activeTarget ? 0 : -1;
    });
  }

  function installToolbarRovingFallback(toolbarEl) {
    if (!toolbarEl || ('focusGroup' in HTMLElement.prototype)) return;
    toolbarEl.addEventListener('keydown', (ev) => {
      if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(ev.key)) return;
      const stops = getVisibleToolbarStops(toolbarEl);
      if (stops.length === 0) return;
      const curIdx = Math.max(0, stops.indexOf(document.activeElement));
      let nextIdx = curIdx;
      if (ev.key === 'ArrowRight') nextIdx = (curIdx + 1) % stops.length;
      else if (ev.key === 'ArrowLeft') nextIdx = (curIdx - 1 + stops.length) % stops.length;
      else if (ev.key === 'Home') nextIdx = 0;
      else if (ev.key === 'End') nextIdx = stops.length - 1;
      ev.preventDefault();
      stops.forEach((el, idx) => { el.tabIndex = idx === nextIdx ? 0 : -1; });
      stops[nextIdx].focus();
    });
  }
  installToolbarRovingFallback(waveEditToolbar);
  installToolbarRovingFallback(waveEditMobileOpsBar);

  function formatCompactEditTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '--:--.-';
    const mins = Math.floor(sec / 60);
    const rem = sec - (mins * 60);
    return `${String(mins).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
  }

  function formatCompactEditDur(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '--.-s';
    if (sec < 60) return `${sec.toFixed(1).padStart(4, '0')}s`;
    return formatCompactEditTime(sec);
  }

  function syncWaveEditGridToggleButtons() {
    const barsOn = Boolean(timeline.editShowBars);
    const beatsOn = Boolean(timeline.editShowBeats);
    [btnToggleBarsDesktop, btnToggleBarsMobile].forEach((b) => {
      if (b) b.setAttribute('aria-pressed', barsOn ? 'true' : 'false');
    });
    [btnToggleBeatsDesktop, btnToggleBeatsMobile].forEach((b) => {
      if (b) b.setAttribute('aria-pressed', beatsOn ? 'true' : 'false');
    });
  }

  function syncWaveEditTempoBadge() {
    const { bpm, num, den } = getNormalizedProjectMeter();
    if (editTempoMeterFull) editTempoMeterFull.textContent = `${bpm} BPM \u00B7 ${num}/${den}`;
    if (editTempoMeterShort) editTempoMeterShort.textContent = `${bpm}\u00B7${num}/${den}`;
  }

  function setMutuallyExclusiveUndoKeepUI(opLabelOrNull) {
    const hasPendingUndo = Boolean(opLabelOrNull);
    if (desktopEdit5BtnGroup) desktopEdit5BtnGroup.hidden = hasPendingUndo;
    if (mobileEdit5BtnGroup) mobileEdit5BtnGroup.hidden = hasPendingUndo;

    if (desktopEditUndoKeepGroup) desktopEditUndoKeepGroup.hidden = !hasPendingUndo;
    if (mobileEditUndoKeepGroup) mobileEditUndoKeepGroup.hidden = !hasPendingUndo;

    if (hasPendingUndo) {
      const caption = `${opLabelOrNull} applied`;
      if (desktopAppliedOpLabel) desktopAppliedOpLabel.textContent = caption;
      if (mobileAppliedOpLabel) mobileAppliedOpLabel.textContent = caption;
      syncToolbarRovingStops(waveEditToolbar, btnDesktopEditUndo);
      syncToolbarRovingStops(waveEditMobileOpsBar, btnMobileEditUndo);
    } else {
      syncToolbarRovingStops(waveEditToolbar);
      syncToolbarRovingStops(waveEditMobileOpsBar);
    }
  }

  function updateWaveEditToolbarState(sel) {
    const pins = sel ? sel.pins : (timeline.editPins || []);
    const range = sel ? sel.range : timeline.getWaveEditRange();
    const selectedTracks = sel ? sel.selectedTracks : timeline.editSelectedTracks;
    const totalTracks = sel ? sel.totalTracks : (state.project?.tracks?.length || 0);
    const selCount = selectedTracks ? selectedTracks.size : 0;
    const locked = Boolean(sel ? sel.locked : timeline.editActionsLocked);

    // 1. Start + Duration Readout
    if (range) {
      if (editSelStartDisplay) editSelStartDisplay.textContent = timeline.formatTimecode(range.t1);
      if (editSelDurDisplay) editSelDurDisplay.textContent = timeline.formatTimecode(range.dur);
      if (editSelStartShort) editSelStartShort.textContent = formatCompactEditTime(range.t1);
      if (editSelDurShort) editSelDurShort.textContent = formatCompactEditDur(range.dur);
      if (btnClearEditPins) btnClearEditPins.disabled = locked;
    } else if (pins.length === 1) {
      if (editSelStartDisplay) editSelStartDisplay.textContent = timeline.formatTimecode(pins[0].time);
      if (editSelDurDisplay) editSelDurDisplay.textContent = 'Pick 2nd';
      if (editSelStartShort) editSelStartShort.textContent = formatCompactEditTime(pins[0].time);
      if (editSelDurShort) editSelDurShort.textContent = '2nd\u2026';
      if (btnClearEditPins) btnClearEditPins.disabled = locked;
    } else {
      if (editSelStartDisplay) editSelStartDisplay.textContent = '--:--.---';
      if (editSelDurDisplay) editSelDurDisplay.textContent = '--:--.---';
      if (editSelStartShort) editSelStartShort.textContent = '--:--.-';
      if (editSelDurShort) editSelDurShort.textContent = '--.-s';
      if (btnClearEditPins) btnClearEditPins.disabled = true;
    }

    // 2. Synchronize Move button's blue triangle direction with the waveform selection's "From" triangle!
    const pointLeft = Boolean(range && !range.fromIsLeft);
    document.querySelectorAll('.move-tri-svg').forEach((svg) => {
      svg.classList.toggle('is-left', pointLeft);
    });

    // 3. Ruler Corner Track Count & All / None buttons
    if (editTracksCountLabel) {
      editTracksCountLabel.textContent = `${selCount}/${totalTracks}`;
    }
    if (btnEditTracksAll) {
      btnEditTracksAll.disabled = Boolean(locked || totalTracks === 0 || selCount === totalTracks);
    }
    if (btnEditTracksNone) {
      btnEditTracksNone.disabled = Boolean(locked || selCount === 0);
    }
    if (btnEditTracksMobileToggle) {
      const allSelected = totalTracks > 0 && selCount === totalTracks;
      btnEditTracksMobileToggle.textContent = allSelected ? 'None' : 'All';
      btnEditTracksMobileToggle.disabled = Boolean(locked || totalTracks === 0);
    }

    // 4. In-Edit Selection Loop Preview Play / Stop button visibility & live track/range sync
    const hasSelection = Boolean(range && selCount > 0);
    if (btnEditPreviewPlay) {
      const wasHidden = btnEditPreviewPlay.hidden;
      btnEditPreviewPlay.hidden = !hasSelection;
      if (wasHidden !== btnEditPreviewPlay.hidden) {
        syncToolbarRovingStops(waveEditToolbar);
      }
    }
    if (audio.isEditPreviewPlaying) {
      if (!hasSelection) {
        stopWaveEditPreviewIfPlaying();
      } else if (
        audio.editPreviewRange &&
        (Math.abs(audio.editPreviewRange.t1 - range.t1) > 1e-4 || Math.abs(audio.editPreviewRange.t2 - range.t2) > 1e-4)
      ) {
        // Selection markers changed -> stop preview cleanly so next press starts from the new left marker
        stopWaveEditPreviewIfPlaying();
      } else {
        // Track jewels changed while range stayed fixed -> update audible mix of selected tracks live!
        audio.updateEditPreviewTracks(selectedTracks);
      }
    }

    // 5. 5 Edit Action Buttons aria-disabled state
    const canRunOps = Boolean(!locked && range && selCount > 0);
    [
      btnEditClear, btnEditDelete, btnEditLoop, btnEditGap, btnEditMove,
      btnMobileEditClear, btnMobileEditDelete, btnMobileEditLoop, btnMobileEditGap, btnMobileEditMove
    ].forEach((btn) => {
      if (btn) btn.setAttribute('aria-disabled', canRunOps ? 'false' : 'true');
    });
  }

  timeline.onWaveEditSelectionChange = (sel) => {
    updateWaveEditToolbarState(sel);
  };
  timeline.onWaveEditLockedInteraction = () => {
    if (pendingWaveEditUndo) {
      showToast(`Choose "Undo" or "Keep" on "${pendingWaveEditUndo.opLabel} applied" first.`, 'info', 2200);
    }
  };

  function enterWaveEditMode() {
    if (isRecording || isRecordingStarting) {
      showToast('Stop recording before entering Wave Editing Mode.', 'warning', 3000);
      return;
    }
    dismissPostTakeReviewBar();
    if (audio.isPlaying) {
      audio.stop();
    }
    if (toolsOverlay) {
      toolsOverlay.classList.add('hidden');
    }

    isWaveEditActive = true;
    pendingWaveEditUndo = null;
    setMutuallyExclusiveUndoKeepUI(null);

    document.body.classList.add('is-wave-edit-mode');
    if (waveEditModeBadge) waveEditModeBadge.hidden = false;
    if (waveEditToolbar) waveEditToolbar.hidden = false;
    if (waveEditMobileOpsBar) waveEditMobileOpsBar.hidden = false;

    syncWaveEditGridToggleButtons();
    syncWaveEditTempoBadge();

    // Initial track selection = ONLY the track that was selected in Play mode
    timeline.setWaveEditMode(true, state.selectedTrackIndex);
    syncToolbarRovingStops(waveEditToolbar, btnExitWaveEdit);
    syncToolbarRovingStops(waveEditMobileOpsBar);
  }

  function exitWaveEditMode() {
    if (!isWaveEditActive) return;
    stopWaveEditPreviewIfPlaying();
    isWaveEditActive = false;
    pendingWaveEditUndo = null;
    setMutuallyExclusiveUndoKeepUI(null);
    if (btnEditPreviewPlay) btnEditPreviewPlay.hidden = true;

    if (tempoMeterDialog && tempoMeterDialog.open) tempoMeterDialog.close();
    if (editParamDialog && editParamDialog.open) editParamDialog.close();

    document.body.classList.remove('is-wave-edit-mode');
    if (waveEditModeBadge) waveEditModeBadge.hidden = true;
    if (waveEditToolbar) waveEditToolbar.hidden = true;
    if (waveEditMobileOpsBar) waveEditMobileOpsBar.hidden = true;

    timeline.setWaveEditMode(false);

    const totalDur = audio.getTotalDuration();
    if (audio.playheadPosition > totalDur) {
      audio.seek(Math.max(0, totalDur));
    }
    timeline.updatePlayheadPosition();
  }

  // Exit Wave Editing Mode cleanly if another project is loaded & keep Master Controls TIMING + Record dialog tempos in sync
  state.subscribe((type) => {
    if (type === 'project_loaded') {
      syncWaveEditTempoBadge();
      if (typeof syncOverlayTimingUI === 'function') syncOverlayTimingUI(true);
      syncRecordModalTemposFromProject();
      if (isWaveEditActive) {
        exitWaveEditMode();
      }
    } else if (type === 'project_meter_changed') {
      syncWaveEditTempoBadge();
      if (typeof syncOverlayTimingUI === 'function') syncOverlayTimingUI(false);
      syncRecordModalTemposFromProject();
    }
  });

  // Pencil Edit & Markers Launcher Dialog Wiring
  openEditLauncherDialog = ({ focusMarkerInput = false } = {}) => {
    if (isRecording || isRecordingStarting) {
      showToast('Stop recording before opening Edit & Markers.', 'warning', 2800);
      return;
    }
    if (isWaveEditActive) return;
    const curTime = audio.playheadPosition || 0;
    if (launcherPlayheadTime) {
      launcherPlayheadTime.textContent = timeline.formatTimecode(curTime);
    }
    if (editLauncherMarkerName) {
      editLauncherMarkerName.value = `Section ${(state.markers ? state.markers.length : 0) + 1}`;
    }
    if (editLauncherDialog && typeof editLauncherDialog.showModal === 'function') {
      editLauncherDialog.showModal();
      requestAnimationFrame(() => {
        if (focusMarkerInput && editLauncherMarkerName) {
          editLauncherMarkerName.focus();
          editLauncherMarkerName.select();
        } else if (btnEnterWaveEditMode) {
          btnEnterWaveEditMode.focus();
        }
      });
    } else {
      enterWaveEditMode();
    }
  };

  function submitLauncherNewMarker() {
    const curTime = audio.playheadPosition || 0;
    const rawName = editLauncherMarkerName ? editLauncherMarkerName.value.trim() : '';
    const finalName = rawName || `Section ${(state.markers ? state.markers.length : 0) + 1}`;
    state.addMarker(finalName, curTime);
    if (editLauncherDialog && editLauncherDialog.open) {
      editLauncherDialog.close();
    }
    showToast(`Marker "${finalName}" added`, 'success', 2200);
  }

  if (btnCloseEditLauncher) {
    btnCloseEditLauncher.addEventListener('click', () => editLauncherDialog?.close());
  }
  if (btnLauncherAddMarker) {
    btnLauncherAddMarker.addEventListener('click', submitLauncherNewMarker);
  }
  if (editLauncherMarkerName) {
    editLauncherMarkerName.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        submitLauncherNewMarker();
      }
    });
  }
  if (btnEnterWaveEditMode) {
    btnEnterWaveEditMode.addEventListener('click', () => {
      if (editLauncherDialog && editLauncherDialog.open) {
        editLauncherDialog.close();
      }
      enterWaveEditMode();
    });
  }
  if (btnExitWaveEdit) {
    btnExitWaveEdit.addEventListener('click', exitWaveEditMode);
  }
  if (btnClearEditPins) {
    btnClearEditPins.addEventListener('click', () => timeline.clearEditPins());
  }

  // Light-Blue Icon-Only Bars (◆) & Single-Dot Beats (•) Toggles
  function handleToggleBars() {
    const next = !timeline.editShowBars;
    timeline.setEditGridVisibility({ showBars: next });
    syncWaveEditGridToggleButtons();
  }
  function handleToggleBeats() {
    const next = !timeline.editShowBeats;
    timeline.setEditGridVisibility({ showBeats: next });
    syncWaveEditGridToggleButtons();
  }
  [btnToggleBarsDesktop, btnToggleBarsMobile].forEach((b) => b?.addEventListener('click', handleToggleBars));
  [btnToggleBeatsDesktop, btnToggleBeatsMobile].forEach((b) => b?.addEventListener('click', handleToggleBeats));

  // Ruler Corner All / None Track Selection Buttons
  if (btnEditTracksAll) {
    btnEditTracksAll.addEventListener('click', () => timeline.selectAllEditTracks());
  }
  if (btnEditTracksNone) {
    btnEditTracksNone.addEventListener('click', () => timeline.clearAllEditTracks());
  }
  if (btnEditTracksMobileToggle) {
    btnEditTracksMobileToggle.addEventListener('click', () => {
      const totalTracks = state.project?.tracks?.length || 0;
      if (totalTracks > 0 && timeline.editSelectedTracks.size === totalTracks) {
        timeline.clearAllEditTracks();
      } else {
        timeline.selectAllEditTracks();
      }
    });
  }

  // Tempo, Tap Tempo & Time Signature Dialog Wiring
  function openTempoMeterModal() {
    if (pendingWaveEditUndo) {
      showToast(`Choose "Undo" or "Keep" on "${pendingWaveEditUndo.opLabel} applied" first.`, 'info', 2200);
      return;
    }
    const { bpm, num, den } = getNormalizedProjectMeter();
    if (editTempoBpmInput) editTempoBpmInput.value = String(bpm);
    if (editSigNumInput) editSigNumInput.value = String(num);
    if (editSigDenSelect) editSigDenSelect.value = String(den);
    tapTempoTimestamps = [];
    if (editTapTempoSub) editTapTempoSub.textContent = 'Tap 3+ times';
    if (tempoMeterDialog && typeof tempoMeterDialog.showModal === 'function') {
      tempoMeterDialog.showModal();
    }
  }

  if (btnEditTempoMeter) {
    btnEditTempoMeter.addEventListener('click', openTempoMeterModal);
  }
  if (btnCloseTempoMeter) {
    btnCloseTempoMeter.addEventListener('click', () => tempoMeterDialog?.close());
  }
  if (btnCancelTempoMeter) {
    btnCancelTempoMeter.addEventListener('click', () => tempoMeterDialog?.close());
  }
  if (btnEditTapTempoPad) {
    btnEditTapTempoPad.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      const now = performance.now();
      if (tapTempoTimestamps.length > 0 && (now - tapTempoTimestamps[tapTempoTimestamps.length - 1]) > 2500) {
        tapTempoTimestamps = [];
      }
      tapTempoTimestamps.push(now);
      if (tapTempoTimestamps.length > 7) {
        tapTempoTimestamps.shift();
      }
      if (tapTempoTimestamps.length >= 2) {
        let sumMs = 0;
        for (let i = 1; i < tapTempoTimestamps.length; i++) {
          sumMs += (tapTempoTimestamps[i] - tapTempoTimestamps[i - 1]);
        }
        const avgMs = sumMs / (tapTempoTimestamps.length - 1);
        const tappedBpm = Math.max(30, Math.min(260, Math.round(60000 / Math.max(1, avgMs))));
        if (editTempoBpmInput) editTempoBpmInput.value = String(tappedBpm);
        if (editTapTempoSub) editTapTempoSub.textContent = `${tappedBpm} BPM (${tapTempoTimestamps.length} taps)`;
      } else if (editTapTempoSub) {
        editTapTempoSub.textContent = 'Keep tapping\u2026';
      }
    });
  }
  if (btnApplyTempoMeter) {
    btnApplyTempoMeter.addEventListener('click', () => {
      const nextBpm = Math.max(30, Math.min(260, Math.round(Number(editTempoBpmInput?.value) || 120)));
      const nextNum = Math.max(1, Math.min(12, Math.round(Number(editSigNumInput?.value) || 4)));
      const rawDen = Number(editSigDenSelect?.value) || 4;
      const nextDen = [2, 4, 8].includes(rawDen) ? rawDen : 4;
      state.setProjectTempoAndMeter(nextBpm, [nextNum, nextDen]);
      syncWaveEditTempoBadge();
      if (tempoMeterDialog && tempoMeterDialog.open) {
        tempoMeterDialog.close();
      }
      showToast(`Grid updated: ${nextBpm} BPM \u00B7 ${nextNum}/${nextDen}`, 'info', 2200);
    });
  }

  // Inline TIMING Section inside Master Controls (#toolsOverlay)
  const overlayTempoBpmInput = document.getElementById('overlayTempoBpmInput');
  const btnOverlayTapTempoPad = document.getElementById('btnOverlayTapTempoPad');
  const overlayTapTempoSub = document.getElementById('overlayTapTempoSub');
  const overlaySigNumInput = document.getElementById('overlaySigNumInput');
  const overlaySigDenSelect = document.getElementById('overlaySigDenSelect');
  let overlayTapTempoTimestamps = [];

  syncOverlayTimingUI = (resetTap = false) => {
    const { bpm, num, den } = getNormalizedProjectMeter();
    if (overlayTempoBpmInput && document.activeElement !== overlayTempoBpmInput) {
      overlayTempoBpmInput.value = String(bpm);
      overlayTempoBpmInput.removeAttribute('aria-invalid');
    }
    if (overlaySigNumInput && document.activeElement !== overlaySigNumInput) {
      overlaySigNumInput.value = String(num);
      overlaySigNumInput.removeAttribute('aria-invalid');
    }
    if (overlaySigDenSelect && document.activeElement !== overlaySigDenSelect) {
      overlaySigDenSelect.value = String(den);
    }
    if (resetTap) {
      overlayTapTempoTimestamps = [];
      if (overlayTapTempoSub) overlayTapTempoSub.textContent = 'Tap 3+ times';
    }
  };
  syncOverlayTimingUI(true);
  syncRecordModalTemposFromProject();

  function commitOverlayTimingSettings({ showFeedbackToast = true } = {}) {
    if (pendingWaveEditUndo) {
      syncOverlayTimingUI(false);
      showToast(`Choose "Undo" or "Keep" on "${pendingWaveEditUndo.opLabel} applied" first.`, 'info', 2200);
      return;
    }
    const cur = getNormalizedProjectMeter();
    const rawBpm = Number(overlayTempoBpmInput?.value);
    const rawNum = Number(overlaySigNumInput?.value);
    const rawDen = Number(overlaySigDenSelect?.value) || cur.den;

    const nextBpm = Number.isFinite(rawBpm) && rawBpm > 0
      ? Math.max(30, Math.min(260, Math.round(rawBpm)))
      : cur.bpm;
    const nextNum = Number.isFinite(rawNum) && rawNum > 0
      ? Math.max(1, Math.min(12, Math.round(rawNum)))
      : cur.num;
    const nextDen = [2, 4, 8].includes(rawDen) ? rawDen : 4;

    if (overlayTempoBpmInput) {
      overlayTempoBpmInput.value = String(nextBpm);
      overlayTempoBpmInput.removeAttribute('aria-invalid');
    }
    if (overlaySigNumInput) {
      overlaySigNumInput.value = String(nextNum);
      overlaySigNumInput.removeAttribute('aria-invalid');
    }
    if (overlaySigDenSelect) {
      overlaySigDenSelect.value = String(nextDen);
    }

    const res = state.setProjectTempoAndMeter(nextBpm, [nextNum, nextDen]);
    syncWaveEditTempoBadge();
    if (showFeedbackToast && res && res.changed) {
      showToast(`Timing: ${nextBpm} BPM \u00B7 ${nextNum}/${nextDen}`, 'info', 1800);
    }
  }

  [overlayTempoBpmInput, overlaySigNumInput].forEach((inp) => {
    if (!inp) return;
    inp.addEventListener('input', () => {
      inp.removeAttribute('aria-invalid');
    });
    inp.addEventListener('change', () => {
      commitOverlayTimingSettings({ showFeedbackToast: true });
    });
    inp.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        commitOverlayTimingSettings({ showFeedbackToast: true });
        inp.blur();
      }
    });
  });

  if (overlaySigDenSelect) {
    overlaySigDenSelect.addEventListener('change', () => {
      commitOverlayTimingSettings({ showFeedbackToast: true });
    });
  }

  if (btnOverlayTapTempoPad) {
    btnOverlayTapTempoPad.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      if (pendingWaveEditUndo) {
        showToast(`Choose "Undo" or "Keep" on "${pendingWaveEditUndo.opLabel} applied" first.`, 'info', 2200);
        return;
      }
      const now = performance.now();
      if (overlayTapTempoTimestamps.length > 0 && (now - overlayTapTempoTimestamps[overlayTapTempoTimestamps.length - 1]) > 2500) {
        overlayTapTempoTimestamps = [];
      }
      overlayTapTempoTimestamps.push(now);
      if (overlayTapTempoTimestamps.length > 7) {
        overlayTapTempoTimestamps.shift();
      }
      if (overlayTapTempoTimestamps.length >= 2) {
        let sumMs = 0;
        for (let i = 1; i < overlayTapTempoTimestamps.length; i++) {
          sumMs += (overlayTapTempoTimestamps[i] - overlayTapTempoTimestamps[i - 1]);
        }
        const avgMs = sumMs / (overlayTapTempoTimestamps.length - 1);
        const tappedBpm = Math.max(30, Math.min(260, Math.round(60000 / Math.max(1, avgMs))));
        if (overlayTempoBpmInput) overlayTempoBpmInput.value = String(tappedBpm);
        if (overlayTapTempoSub) overlayTapTempoSub.textContent = `${tappedBpm} BPM (${overlayTapTempoTimestamps.length} taps)`;
        commitOverlayTimingSettings({ showFeedbackToast: false });
      } else if (overlayTapTempoSub) {
        overlayTapTempoSub.textContent = 'Keep tapping\u2026';
      }
    });
  }

  // 1-Level Undo Snapshot Capture & 2-Step Undo / Keep Execution
  function getValidatedWaveEditContext() {
    if (waveEditOpInFlight) return null;
    stopWaveEditPreviewIfPlaying();
    if (pendingWaveEditUndo) {
      showToast(`Choose "Undo" or "Keep" on "${pendingWaveEditUndo.opLabel} applied" first.`, 'info', 2200);
      return null;
    }
    const range = timeline.getWaveEditRange();
    if (!range) {
      showToast('Pick 2 markers on the ruler first to define a selection.', 'info', 2500);
      return null;
    }
    const targetIndices = Array.from(timeline.editSelectedTracks)
      .filter((idx) => idx >= 0 && idx < audio.tracks.length)
      .sort((a, b) => a - b);
    if (targetIndices.length === 0) {
      showToast('Select at least 1 track jewel on the left first.', 'info', 2500);
      return null;
    }
    const allTracksSelected = audio.tracks.length > 0 && targetIndices.length === audio.tracks.length;
    return { range, targetIndices, allTracksSelected };
  }

  function captureWaveEditUndoSnapshot(opLabel, targetIndices) {
    return {
      opLabel,
      trackSnapshots: targetIndices.map((idx) => ({
        trackIndex: idx,
        snapshot: audio.captureTrackEditSnapshot(idx)
      })),
      markersSnapshot: (state.markers || []).map((m) => ({ ...m })),
      pinsSnapshot: (timeline.editPins || []).map((p) => ({ ...p })),
      unsavedHasChanges: Boolean(state.hasUnsavedChanges),
      unsavedReasons: Array.from(state.unsavedEditReasons || [])
    };
  }

  function activatePendingUndoConfirmation(snapshot) {
    pendingWaveEditUndo = snapshot;
    setMutuallyExclusiveUndoKeepUI(snapshot.opLabel);
    timeline.setEditActionsLocked(true);
    timeline.render();
  }

  function performWaveEditUndo() {
    if (!pendingWaveEditUndo || waveEditOpInFlight) return;
    stopWaveEditPreviewIfPlaying();
    const snap = pendingWaveEditUndo;
    pendingWaveEditUndo = null;

    snap.trackSnapshots.forEach((entry) => {
      audio.restoreTrackEditSnapshot(entry.snapshot);
      const trk = audio.tracks[entry.trackIndex];
      if (trk && waveforms && typeof waveforms.invalidateTrack === 'function') {
        waveforms.invalidateTrack(trk.id);
      }
    });

    state.restoreMarkersSnapshot(snap.markersSnapshot);
    state.restoreUnsavedSnapshot(snap.unsavedHasChanges, snap.unsavedReasons);

    setMutuallyExclusiveUndoKeepUI(null);
    timeline.setEditActionsLocked(false);
    timeline.setEditPins(snap.pinsSnapshot);
    timeline.render();
    showToast(`Undid ${snap.opLabel}`, 'info', 2200);
  }

  function performWaveEditKeep() {
    if (!pendingWaveEditUndo || waveEditOpInFlight) return;
    stopWaveEditPreviewIfPlaying();
    const opLabel = pendingWaveEditUndo.opLabel;
    pendingWaveEditUndo = null;
    setMutuallyExclusiveUndoKeepUI(null);
    timeline.setEditActionsLocked(false);
    updateWaveEditToolbarState(null);
    showToast(`Kept ${opLabel}`, 'success', 1800);
  }

  [btnDesktopEditUndo, btnMobileEditUndo].forEach((b) => b?.addEventListener('click', performWaveEditUndo));
  [btnDesktopEditKeep, btnMobileEditKeep].forEach((b) => b?.addEventListener('click', performWaveEditKeep));

  // Operation 1: Clear Selection (Silence in-place with 3ms anti-click cosine fades)
  async function executeWaveEditClear() {
    const ctx = getValidatedWaveEditContext();
    if (!ctx) return;
    const { range, targetIndices } = ctx;
    const snap = captureWaveEditUndoSnapshot('Clear', targetIndices);

    waveEditOpInFlight = true;
    try {
      const results = await Promise.all(targetIndices.map((idx) => audio.clearTrackRange(idx, range.t1, range.t2)));
      let modifiedAny = false;
      results.forEach((res, i) => {
        if (res && res.changed) modifiedAny = true;
        const trk = audio.tracks[targetIndices[i]];
        if (trk && waveforms && typeof waveforms.invalidateTrack === 'function') {
          waveforms.invalidateTrack(trk.id);
        }
      });
      if (!modifiedAny) {
        state.markUnsavedEdit('track_waveform_edited');
      }
      activatePendingUndoConfirmation(snap);
    } catch (err) {
      console.error('Clear operation failed:', err);
      showToast(`Clear failed: ${err.message}`, 'error', 4000);
    } finally {
      waveEditOpInFlight = false;
    }
  }

  // Operation 2: Delete Selection (Excise [t1, t2] and ripple right audio earlier)
  async function executeWaveEditDelete() {
    const ctx = getValidatedWaveEditContext();
    if (!ctx) return;
    const { range, targetIndices, allTracksSelected } = ctx;
    const snap = captureWaveEditUndoSnapshot('Delete', targetIndices);

    waveEditOpInFlight = true;
    try {
      const results = await Promise.all(targetIndices.map((idx) => audio.deleteTrackRange(idx, range.t1, range.t2)));
      let modifiedAny = false;
      results.forEach((res, i) => {
        if (res && res.changed) modifiedAny = true;
        const trk = audio.tracks[targetIndices[i]];
        if (trk && waveforms && typeof waveforms.invalidateTrack === 'function') {
          waveforms.invalidateTrack(trk.id);
        }
      });
      if (!modifiedAny) {
        state.markUnsavedEdit('track_waveform_edited');
      }

      // Manual markers to the right move ONLY when ALL tracks are selected
      if (allTracksSelected) {
        state.shiftMarkersForRippleEdit('delete', range.t1, range.t2, range.dur);
      }

      timeline.setEditPins([{
        kind: range.fromPin.kind || 'measure',
        id: 'splice_pin',
        label: 'Splice',
        time: range.t1
      }]);
      activatePendingUndoConfirmation(snap);
    } catch (err) {
      console.error('Delete operation failed:', err);
      showToast(`Delete failed: ${err.message}`, 'error', 4000);
    } finally {
      waveEditOpInFlight = false;
    }
  }

  // Operation 5: Move (Non-destructive signed start-offset shift from "From" marker to "To" marker)
  function executeWaveEditMove() {
    const ctx = getValidatedWaveEditContext();
    if (!ctx) return;
    const { range, targetIndices } = ctx;
    const snap = captureWaveEditUndoSnapshot('Move', targetIndices);

    targetIndices.forEach((idx) => {
      audio.moveTrackOffset(idx, range.moveDelta);
    });

    activatePendingUndoConfirmation(snap);
  }

  // Operations 3 & 4: Loop Selection & Insert Gap Parameter Dialog
  function updateEditParamPreview() {
    const range = timeline.getWaveEditRange();
    const dur = range ? range.dur : 0;
    const rawVal = Number(editParamNInput ? editParamNInput.value : 0);
    const n = activeEditParamMode === 'loop'
      ? Math.max(0, Math.floor(Number.isFinite(rawVal) ? rawVal : 0))
      : Math.max(0, Number.isFinite(rawVal) ? rawVal : 0);

    if (!editParamPreviewText) return;
    if (n <= 0) {
      editParamPreviewText.textContent = '0 selected \u2192 no-op (audio & markers remain unchanged).';
      return;
    }
    const addedSec = n * dur;
    const allSel = audio.tracks.length > 0 && timeline.editSelectedTracks.size === audio.tracks.length;
    const markerNote = allSel
      ? ' Manual markers to the right will shift right.'
      : ' Manual markers stay fixed (not all tracks selected).';
    if (activeEditParamMode === 'loop') {
      editParamPreviewText.textContent = `Inserts +${n} extra ${n === 1 ? 'copy' : 'copies'} (+${addedSec.toFixed(2)}s), pushing right audio later.${markerNote}`;
    } else {
      editParamPreviewText.textContent = `Inserts ${n}\u00D7 blank silence (+${addedSec.toFixed(2)}s) at ${timeline.formatTimecode(range ? range.t1 : 0)}, pushing audio right.${markerNote}`;
    }
  }

  function openEditParamModal(mode) {
    const ctx = getValidatedWaveEditContext();
    if (!ctx) return;
    activeEditParamMode = mode === 'gap' ? 'gap' : 'loop';

    if (editParamDialogTitle) {
      editParamDialogTitle.textContent = activeEditParamMode === 'loop' ? 'Loop Selection' : 'Insert Gap in Selection';
    }
    if (editParamDialogLabel) {
      editParamDialogLabel.textContent = activeEditParamMode === 'loop'
        ? 'Additional copies to insert (0 = no-op, 1 = add 1 copy)'
        : 'Blank duration multiplier n (0 = no-op, 1 = add 1\u00D7 selection silence)';
    }
    if (editParamNInput) {
      editParamNInput.step = activeEditParamMode === 'loop' ? '1' : '0.5';
      editParamNInput.value = '1';
    }
    updateEditParamPreview();
    if (editParamDialog && typeof editParamDialog.showModal === 'function') {
      editParamDialog.showModal();
      requestAnimationFrame(() => {
        editParamNInput?.focus();
        editParamNInput?.select();
      });
    }
  }

  async function applyEditParamModal() {
    const ctx = getValidatedWaveEditContext();
    if (!ctx) {
      editParamDialog?.close();
      return;
    }
    const { range, targetIndices, allTracksSelected } = ctx;
    const rawVal = Number(editParamNInput ? editParamNInput.value : 0);

    if (activeEditParamMode === 'loop') {
      const copies = Math.floor(Number.isFinite(rawVal) ? rawVal : 0);
      editParamDialog?.close();
      if (copies <= 0) {
        showToast('Loop count 0 \u2014 no changes applied.', 'info', 2000);
        return;
      }
      const snap = captureWaveEditUndoSnapshot('Loop', targetIndices);
      waveEditOpInFlight = true;
      try {
        await Promise.all(targetIndices.map((idx) => audio.loopTrackRange(idx, range.t1, range.t2, copies)));
        targetIndices.forEach((idx) => {
          const trk = audio.tracks[idx];
          if (trk && waveforms && typeof waveforms.invalidateTrack === 'function') {
            waveforms.invalidateTrack(trk.id);
          }
        });
        if (allTracksSelected) {
          state.shiftMarkersForRippleEdit('loop', range.t1, range.t2, copies * range.dur);
        }
        timeline.reanchorEditGridPins(false);
        activatePendingUndoConfirmation(snap);
      } catch (err) {
        console.error('Loop operation failed:', err);
        showToast(`Loop failed: ${err.message}`, 'error', 4000);
      } finally {
        waveEditOpInFlight = false;
      }
    } else {
      const mult = Number.isFinite(rawVal) ? rawVal : 0;
      editParamDialog?.close();
      if (mult <= 0) {
        showToast('Gap multiplier 0 \u2014 no changes applied.', 'info', 2000);
        return;
      }
      const addedSec = mult * range.dur;
      const snap = captureWaveEditUndoSnapshot('Insert Gap', targetIndices);
      waveEditOpInFlight = true;
      try {
        await Promise.all(targetIndices.map((idx) => audio.insertGapInTrack(idx, range.t1, range.t2, mult)));
        targetIndices.forEach((idx) => {
          const trk = audio.tracks[idx];
          if (trk && waveforms && typeof waveforms.invalidateTrack === 'function') {
            waveforms.invalidateTrack(trk.id);
          }
        });
        if (allTracksSelected) {
          state.shiftMarkersForRippleEdit('gap', range.t1, range.t2, addedSec);
        }
        timeline.reanchorEditGridPins(false);
        activatePendingUndoConfirmation(snap);
      } catch (err) {
        console.error('Insert Gap operation failed:', err);
        showToast(`Insert Gap failed: ${err.message}`, 'error', 4000);
      } finally {
        waveEditOpInFlight = false;
      }
    }
  }

  [btnEditClear, btnMobileEditClear].forEach((b) => b?.addEventListener('click', executeWaveEditClear));
  [btnEditDelete, btnMobileEditDelete].forEach((b) => b?.addEventListener('click', executeWaveEditDelete));
  [btnEditLoop, btnMobileEditLoop].forEach((b) => b?.addEventListener('click', () => openEditParamModal('loop')));
  [btnEditGap, btnMobileEditGap].forEach((b) => b?.addEventListener('click', () => openEditParamModal('gap')));
  [btnEditMove, btnMobileEditMove].forEach((b) => b?.addEventListener('click', executeWaveEditMove));

  if (editParamNInput) {
    editParamNInput.addEventListener('input', updateEditParamPreview);
    editParamNInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        applyEditParamModal();
      }
    });
  }
  document.querySelectorAll('.btn-edit-param-preset').forEach((pill) => {
    pill.addEventListener('click', () => {
      if (editParamNInput) {
        editParamNInput.value = pill.dataset.preset || '1';
        updateEditParamPreview();
      }
    });
  });
  if (btnCloseEditParam) btnCloseEditParam.addEventListener('click', () => editParamDialog?.close());
  if (btnCancelEditParam) btnCancelEditParam.addEventListener('click', () => editParamDialog?.close());
  if (btnApplyEditParam) btnApplyEditParam.addEventListener('click', applyEditParamModal);

  // --- Keyboard Shortcuts ---
  window.addEventListener('keydown', (e) => {
    // Allow native modal <dialog> controls (Esc, Enter, Space) to work without interference
    if (document.querySelector('dialog[open]')) return;

    // Treat div-based modals (#recordSetupModal, #toolsOverlay, #shareModal) as full modals for keyboard shortcuts (H3)
    if (isRecordSetupModalOpen()) {
      if (e.code === 'Escape') {
        e.preventDefault();
        closeRecordSetupModalCleanly('escape_key');
      }
      return;
    }
    const toolsOverlayEl = document.getElementById('toolsOverlay');
    if (toolsOverlayEl && !toolsOverlayEl.classList.contains('hidden') && toolsOverlayEl.style.display !== 'none') {
      if (e.code === 'Escape') {
        e.preventDefault();
        document.getElementById('btnCloseToolsOverlay')?.click();
      }
      return;
    }
    if (shareModal && !shareModal.classList.contains('hidden') && shareModal.style.display !== 'none') {
      if (e.code === 'Escape') {
        e.preventDefault();
        btnCloseShareModal?.click();
      }
      return;
    }

    // Ignore when typing inside an input
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;

    if (isProcessingTake) {
      if (['Space', 'KeyR', 'Escape', 'Enter', 'Home', 'KeyL', 'BracketLeft', 'BracketRight', 'KeyM'].includes(e.code)) {
        e.preventDefault();
      }
      return;
    }

    if (isWaveEditActive) {
      if (e.code === 'Space') {
        const focusedInteractive = e.target && e.target.closest && e.target.closest('button, [role="checkbox"], input, select, textarea, a');
        if (!focusedInteractive && btnEditPreviewPlay && !btnEditPreviewPlay.hidden) {
          e.preventDefault();
          handleToggleWaveEditPreviewPlay();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ' && !e.shiftKey) {
        if (pendingWaveEditUndo) {
          e.preventDefault();
          performWaveEditUndo();
        }
        return;
      }
      if (e.code === 'Escape') {
        if (!pendingWaveEditUndo && timeline.editPins && timeline.editPins.length > 0) {
          e.preventDefault();
          timeline.clearEditPins();
        }
        return;
      }
      if (e.code === 'Equal' || e.code === 'NumpadAdd') {
        e.preventDefault();
        btnZoomIn?.click();
      } else if (e.code === 'Minus' || e.code === 'NumpadSubtract') {
        e.preventDefault();
        btnZoomOut?.click();
      } else if (e.code === 'Digit0' || e.code === 'KeyF') {
        e.preventDefault();
        btnZoomFit?.click();
      }
      return;
    }

    switch (e.code) {
      case 'Space':
        e.preventDefault();
        if (isRecording) {
          stopRecording();
        } else if (isRecordingStarting || transportRecModeActive) {
          cancelRecording('space_during_start');
        } else {
          audio.togglePlay();
        }
        break;
      case 'KeyR':
        e.preventDefault();
        if (isRecording) {
          stopRecording();
        } else if (isRecordingStarting || transportRecModeActive) {
          cancelRecording('key_r_during_start');
        } else {
          if (btnRecord) btnRecord.click();
        }
        break;
      case 'Escape':
        e.preventDefault();
        if (isRecordingStarting || (transportRecModeActive && !isRecording)) {
          cancelRecording('escape_during_start');
          break;
        }
        if (isRecording) {
          // Require 2nd Escape press within 3s to discard an active live take (M15); allow single-press cancel during pre-take count-in
          if (recordingState === 'recording_take' && performance.now() > escapeDiscardArmedUntil) {
            escapeDiscardArmedUntil = performance.now() + 3000;
            showToast('⚠️ Press Esc again within 3s to discard take (or press Space to stop & save).', 'warning', 3200);
          } else {
            escapeDiscardArmedUntil = 0;
            cancelRecording('escape_confirmed');
          }
          break;
        }
        if (!audio.isPlaying) {
          if (!isRecordingBusy() && !isRecordSetupModalOpen() && !audio.isRecordingMode) {
            if (audio.hardReset()) {
              showToast('Audio Engine Reset', 'info', 1500);
            }
          }
        } else {
          audio.stop();
        }
        break;
      case 'Enter':
      case 'Home':
        e.preventDefault();
        if (!isRecordingBusy()) {
          handleRewind();
        }
        break;
      case 'KeyL':
        e.preventDefault();
        if (!isRecordingBusy() && btnLoop) btnLoop.click();
        break;
      case 'BracketLeft':
        e.preventDefault();
        if (!isRecordingBusy()) jumpToRelativeMarker(-1);
        break;
      case 'BracketRight':
        e.preventDefault();
        if (!isRecordingBusy()) jumpToRelativeMarker(1);
        break;
      case 'KeyM':
        if (e.shiftKey && !isRecordingBusy()) {
          e.preventDefault();
          openEditLauncherDialog({ focusMarkerInput: true });
        }
        break;
      case 'Equal':
      case 'NumpadAdd':
        e.preventDefault();
        if (btnZoomIn) btnZoomIn.click();
        break;
      case 'Minus':
      case 'NumpadSubtract':
        e.preventDefault();
        if (btnZoomOut) btnZoomOut.click();
        break;
      case 'Digit0':
      case 'KeyF':
        e.preventDefault();
        if (btnZoomFit) btnZoomFit.click();
        break;
    }
  });

  // Legacy btnExportProject removed — unified into #btnExport & #exportDialog above

  // --- Logo Tap Expand / Collapse for Mobile & Touch ---
  const logoWrap = document.querySelector('.logo-icon-wrap');
  if (logoWrap) {
    logoWrap.addEventListener('click', (e) => {
      e.stopPropagation();
      logoWrap.classList.toggle('expanded');
    });

    // Collapse when clicking or tapping anywhere outside the logo
    document.addEventListener('pointerdown', (e) => {
      if (logoWrap.classList.contains('expanded') && !logoWrap.contains(e.target)) {
        logoWrap.classList.remove('expanded');
      }
    });
  }

  // --- Desktop .nanodaw File Handler ---
  if ('launchQueue' in window && window.launchQueue && typeof window.launchQueue.setConsumer === 'function') {
    window.launchQueue.setConsumer(async (launchParams) => {
      if (!launchParams || !launchParams.files || launchParams.files.length === 0) return;
      try {
        const pickedFiles = [];
        for (const handle of launchParams.files) {
          if (handle && typeof handle.getFile === 'function') {
            pickedFiles.push(await handle.getFile());
          }
        }
        if (pickedFiles.length > 0) {
          await handleLocalProjectFiles(pickedFiles);
        }
      } catch (err) {
        console.warn('[PWA] launchQueue file open error:', err);
      }
    });
  }
});
