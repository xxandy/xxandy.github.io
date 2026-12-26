/**
 * StateManager - Handles project state, URL serialization/deserialization,
 * unsaved project edit tracking, and synchronizing editable parameters
 * (mute, volume, solo, markers, playhead) with the browser URL.
 */

/**
 * Extensible registry of state change events that count as unsaved local edits
 * ("lost local changes" requiring confirmation before opening a project or starting over).
 * View/playback parameters (playhead, zoom, track selection, volume, mute, solo) are excluded.
 * Add new waveform/clip/arrangement edit event names here as features expand.
 */
const UNSAVED_EDIT_EVENTS = new Set([
  'track_added',          // Recording a take or generating a metronome track
  'track_deleted',        // Deleting a track
  'marker_added',         // Adding a timeline marker
  'marker_updated',       // Renaming or repositioning a timeline marker
  'marker_deleted',       // Deleting a timeline marker
  'waveform_edited',      // Destructive waveform edits (Clear, Delete, Loop, Insert Gap)
  'track_offset_changed', // Non-destructive track start offset shifts (Move)
  'project_meter_changed' // Project tempo (BPM) or time signature changes
]);

class StateManager {
  constructor() {
    this.project = null;
    this.projectUrl = '';
    this.tracksState = []; // Array of { volume: number, mute: boolean, solo: boolean }
    this.markers = [];     // Array of { id: string, name: string, time: number, color: string }
    this.currentTime = 0;
    this.selectedTrackIndex = 0;
    this.zoom = 60; // Pixels per second zoom factor
    this.isNewProject = false;
    this.isNoneProject = false;
    this.isLocalBundle = false;
    this.isProjectNamed = false;
    this.cloudProjectId = null;
    this.cloudProjectName = null;
    this.sharedCapabilityToken = null;
    this.hasUnsavedChanges = false;
    this.unsavedEditReasons = new Set();
    this.suppressUrlSync = false;
    this.listeners = new Set();
    this.debounceTimer = null;
  }

  markUnsavedEdit(reason = 'manual_edit') {
    this.hasUnsavedChanges = true;
    if (reason) {
      this.unsavedEditReasons.add(String(reason));
    }
  }

  clearUnsavedChanges() {
    this.hasUnsavedChanges = false;
    this.unsavedEditReasons.clear();
  }

  restoreUnsavedSnapshot(hasUnsaved, reasonsIterable) {
    this.hasUnsavedChanges = Boolean(hasUnsaved);
    this.unsavedEditReasons = new Set(reasonsIterable || []);
  }

  getProjectTempo() {
    const raw = Number(this.project && (this.project.tempo ?? this.project.bpm));
    return (!isNaN(raw) && raw >= 20 && raw <= 300) ? raw : 120;
  }

  getProjectTimeSignature() {
    const ts = this.project && this.project.timeSignature;
    if (Array.isArray(ts) && ts.length >= 2) {
      const num = Math.max(1, Math.min(16, parseInt(ts[0], 10) || 4));
      const denRaw = parseInt(ts[1], 10) || 4;
      const den = [2, 4, 8, 16].includes(denRaw) ? denRaw : 4;
      return [num, den];
    }
    return [4, 4];
  }

  normalizeCountdownLandingMode(rawVal) {
    const v = String(rawVal || '').trim().toLowerCase();
    if (v === 'always' || v === 'never' || v === 'first_in_session') {
      return v;
    }
    return 'first_in_session';
  }

  getProjectCountdownLanding() {
    return this.normalizeCountdownLandingMode(this.project && this.project.countdownLanding);
  }

  setProjectCountdownLanding(mode) {
    if (!this.project) {
      this.project = {
        projectId: this._makeShortId(6),
        title: 'Untitled Project',
        countdownLanding: 'first_in_session',
        tracks: [],
        markers: []
      };
    }
    const prevMode = this.getProjectCountdownLanding();
    const nextMode = this.normalizeCountdownLandingMode(mode);
    const changed = prevMode !== nextMode;
    this.project.countdownLanding = nextMode;
    if (changed) {
      const hasProjectContent = ((this.project.tracks && this.project.tracks.length > 0) || (this.markers && this.markers.length > 0));
      if (hasProjectContent) {
        this.markUnsavedEdit('project_countdown_landing_changed');
      }
      this.notify('project_countdown_landing_changed', { countdownLanding: nextMode });
    }
    return { countdownLanding: nextMode, changed };
  }

  setProjectTempoAndMeter(bpm, timeSignature) {
    if (!this.project) {
      this.project = { projectId: this._makeShortId(6), title: 'Untitled Project', tracks: [], markers: [] };
    }
    const prevTempo = this.getProjectTempo();
    const prevTs = this.getProjectTimeSignature();

    let nextTempo = prevTempo;
    if (bpm !== undefined && bpm !== null && !isNaN(Number(bpm))) {
      nextTempo = Math.max(20, Math.min(300, Math.round(Number(bpm) * 100) / 100));
    }

    let nextTs = prevTs;
    if (Array.isArray(timeSignature) && timeSignature.length >= 2) {
      const num = Math.max(1, Math.min(16, parseInt(timeSignature[0], 10) || prevTs[0]));
      const denRaw = parseInt(timeSignature[1], 10) || prevTs[1];
      const den = [2, 4, 8, 16].includes(denRaw) ? denRaw : prevTs[1];
      nextTs = [num, den];
    }

    const changed = Math.abs(nextTempo - prevTempo) > 1e-4 || nextTs[0] !== prevTs[0] || nextTs[1] !== prevTs[1];
    this.project.tempo = nextTempo;
    this.project.bpm = nextTempo;
    this.project.timeSignature = nextTs;

    if (changed) {
      this.notify('project_meter_changed', { tempo: nextTempo, timeSignature: nextTs });
    }
    return { tempo: nextTempo, timeSignature: nextTs, changed };
  }

  _makeShortId(len = 6) {
    if (typeof window !== 'undefined' && window.ProjectBundle && typeof window.ProjectBundle.generateShortId === 'function') {
      return window.ProjectBundle.generateShortId(len);
    }
    let out = '';
    while (out.length < len) {
      out += Math.random().toString(36).slice(2);
    }
    return out.slice(0, len);
  }

  isPlaceholderProjectTitle(title) {
    const t = String(title || '').trim();
    if (!t) return true;
    const lower = t.toLowerCase();
    return lower === 'new project (empty)' || lower === 'untitled project' || lower === 'untitled';
  }

  setProjectTitle(newTitle) {
    const trimmed = String(newTitle || '').trim();
    if (!trimmed) return this.project ? this.project.title : '';
    if (!this.project) {
      this.project = { projectId: this._makeShortId(6), title: trimmed, tracks: [], markers: [] };
    } else {
      this.project.title = trimmed;
    }
    this.isProjectNamed = !this.isPlaceholderProjectTitle(trimmed);
    this.notify('project_title_changed', { title: trimmed, isProjectNamed: this.isProjectNamed });
    return trimmed;
  }

  setProjectSource(projectUrlOrPath, options = {}) {
    const isNone = Boolean(options.isNoneProject || projectUrlOrPath === ':none:');
    this.isNoneProject = isNone;
    this.isNewProject = false;
    this.isLocalBundle = Boolean(options.isLocalBundle && !isNone);
    this.cloudProjectId = (!isNone && options.cloudProjectId) ? String(options.cloudProjectId) : null;
    this.cloudProjectName = (!isNone && options.cloudProjectName) ? String(options.cloudProjectName) : null;
    this.sharedCapabilityToken = (!isNone && options.sharedCapabilityToken) ? String(options.sharedCapabilityToken) : null;
    this.projectUrl = isNone ? ':none:' : String(projectUrlOrPath || '');
    this.scheduleUrlUpdate();
  }

  setZoom(zoom) {
    const clamped = Math.max(15, Math.min(300, Math.round(zoom)));
    if (this.zoom !== clamped) {
      this.zoom = clamped;
      this.notify('zoom_changed', { zoom: this.zoom });
    }
  }

  selectTrack(index) {
    const maxIdx = (this.project?.tracks?.length || 1) - 1;
    this.selectedTrackIndex = Math.max(0, Math.min(maxIdx, index));
    this.notify('track_selected', { index: this.selectedTrackIndex });
  }

  subscribe(callback) {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  notify(changeType, payload) {
    if (typeof window !== 'undefined' && window.zoomProfiler && window.zoomProfiler.logEvent && window.PROFILER_STEP) {
      const STEP = window.PROFILER_STEP;
      const OP = window.PROFILER_OP;
      switch (changeType) {
        case 'project_loaded':
          window.zoomProfiler.logEvent(STEP.PROJECT_LOAD, { opType: OP ? OP.PROJECT : 7 });
          break;
        case 'track_volume':
          window.zoomProfiler.logEvent(STEP.TRACK_VOLUME, {
            opType: OP ? OP.MIXER : 6,
            trackIndex: payload?.index,
            extraData: Math.round((payload?.volume || 0) * 100)
          });
          break;
        case 'track_mute':
          window.zoomProfiler.logEvent(STEP.TRACK_MUTE, {
            opType: OP ? OP.MIXER : 6,
            trackIndex: payload?.index,
            extraData: payload?.mute ? 1 : 0
          });
          break;
        case 'track_solo':
          window.zoomProfiler.logEvent(STEP.TRACK_SOLO, {
            opType: OP ? OP.MIXER : 6,
            trackIndex: payload?.index,
            extraData: payload?.solo ? 1 : 0
          });
          break;
        case 'track_selected':
          window.zoomProfiler.logEvent(STEP.TRACK_SELECT, {
            opType: OP ? OP.MIXER : 6,
            trackIndex: payload?.index
          });
          break;
        case 'marker_added':
          window.zoomProfiler.logEvent(STEP.MARKER_ADD, {
            opType: OP ? OP.MARKER : 8,
            extraData: Math.round((payload?.marker?.time || 0) * 100)
          });
          break;
        case 'marker_updated':
          window.zoomProfiler.logEvent(STEP.MARKER_UPDATE, {
            opType: OP ? OP.MARKER : 8,
            extraData: Math.round((payload?.marker?.time || 0) * 100)
          });
          break;
        case 'marker_deleted':
          window.zoomProfiler.logEvent(STEP.MARKER_DELETE, {
            opType: OP ? OP.MARKER : 8
          });
          break;
      }
    }
    if (UNSAVED_EDIT_EVENTS.has(changeType)) {
      this.markUnsavedEdit(changeType);
    }
    this.listeners.forEach(cb => cb(changeType, payload));
    this.scheduleUrlUpdate();
  }

  /**
   * Load project data and merge with URL parameters (URL hash overrides project JSON values)
   */
  initProject(projectData, projectUrl, isNew = false, options = {}) {
    if (projectData) {
      if (typeof projectData.tempo === 'undefined' && typeof projectData.bpm === 'number') {
        projectData.tempo = projectData.bpm;
      } else if (typeof projectData.bpm === 'undefined' && typeof projectData.tempo === 'number') {
        projectData.bpm = projectData.tempo;
      }
      if (!Array.isArray(projectData.timeSignature) || projectData.timeSignature.length < 2) {
        projectData.timeSignature = [4, 4];
      }
      projectData.countdownLanding = this.normalizeCountdownLandingMode(projectData.countdownLanding);
      if (!projectData.projectId) {
        projectData.projectId = this._makeShortId(6);
      }
      if (Array.isArray(projectData.tracks)) {
        projectData.tracks.forEach((t) => {
          if (t && !t.trackId) {
            t.trackId = this._makeShortId(4);
          }
        });
      }
    }
    this.project = projectData;
    this.isNewProject = Boolean(isNew);
    this.isNoneProject = Boolean((options && options.isNoneProject) || isNew || projectUrl === ':none:');
    this.projectUrl = this.isNoneProject ? ':none:' : String(projectUrl || '');
    this.isLocalBundle = Boolean(options && options.isLocalBundle && !this.isNoneProject);
    this.cloudProjectId = (!this.isNoneProject && options && options.cloudProjectId) ? String(options.cloudProjectId) : null;
    this.cloudProjectName = (!this.isNoneProject && options && options.cloudProjectName) ? String(options.cloudProjectName) : null;
    this.sharedCapabilityToken = (!this.isNoneProject && options && options.sharedCapabilityToken) ? String(options.sharedCapabilityToken) : null;
    this.isProjectNamed = (options && typeof options.isProjectNamed === 'boolean')
      ? options.isProjectNamed
      : (!this.isNoneProject && !this.isPlaceholderProjectTitle(projectData && projectData.title));

    // 1. Restore baseline playhead time, zoom, selected track, mixer state & markers from project JSON
    if (!this.isNewProject && projectData && typeof projectData.playheadTime === 'number' && !isNaN(projectData.playheadTime) && projectData.playheadTime >= 0) {
      this.currentTime = projectData.playheadTime;
    } else {
      this.currentTime = 0;
    }

    if (projectData && typeof projectData.zoom === 'number' && !isNaN(projectData.zoom) && projectData.zoom >= 10 && projectData.zoom <= 500) {
      this.zoom = Math.round(projectData.zoom);
    }

    const tracks = (projectData && projectData.tracks) || [];
    const maxTrackIdx = Math.max(0, tracks.length - 1);
    if (projectData && typeof projectData.selectedTrackIndex === 'number' && projectData.selectedTrackIndex >= 0) {
      this.selectedTrackIndex = Math.min(maxTrackIdx, projectData.selectedTrackIndex | 0);
    } else {
      this.selectedTrackIndex = 0;
    }

    this.tracksState = tracks.map((track) => ({
      volume: typeof track.volume === 'number' ? track.volume : 1.0,
      mute: Boolean(track.mute),
      solo: Boolean(track.solo)
    }));

    // Base markers from project JSON
    this.markers = ((projectData && projectData.markers) || []).map((m, idx) => ({
      id: 'm_' + idx + '_' + Math.random().toString(36).substr(2, 6),
      name: m.name || `Marker ${idx + 1}`,
      time: Math.max(0, Number(m.time) || 0),
      color: m.color || this.getMarkerColor(idx)
    }));

    this._baselineTempo = this.getProjectTempo();

    // 2. Parse URL hash so any URL parameters override the project JSON baseline
    const hashSource = (options && typeof options.hashOverride === 'string')
      ? options.hashOverride
      : window.location.hash;
    this.parseUrlHash(hashSource);
    if (tracks.length === 0) {
      this.currentTime = 0;
    }

    this.clearUnsavedChanges();
    this.suppressUrlSync = Boolean(options && options.suppressUrlUpdate);
    this.notify('project_loaded', { project: this.project });
  }

  getMarkerColor(index) {
    const palette = ['#00f2fe', '#38ef7d', '#ff758c', '#c471ed', '#f7797d', '#fbb034', '#4facfe'];
    return palette[index % palette.length];
  }

  /**
   * Parse state from URL hash (overrides project JSON baseline)
   */
  parseUrlHash(rawHash = window.location.hash) {
    const hash = String(rawHash || '').replace(/^#/, '');
    if (!hash) return;

    const params = new URLSearchParams(hash);

    // 1. Playhead time (ignored when starting/reloading a ?new session, which must always start at 0)
    if (!this.isNewProject && params.has('t')) {
      const t = parseFloat(params.get('t'));
      if (!isNaN(t) && t >= 0) {
        this.currentTime = t;
      }
    }

    // 2. Volumes: "1.0,0.8,0.5,..."
    if (params.has('v')) {
      const vols = params.get('v').split(',');
      vols.forEach((val, idx) => {
        if (this.tracksState[idx]) {
          const num = parseFloat(val);
          if (!isNaN(num) && num >= 0 && num <= 2.0) {
            this.tracksState[idx].volume = num;
          }
        }
      });
    }

    // 3. Mutes: "0,1,0,..." (1 = muted)
    if (params.has('m')) {
      const mutes = params.get('m').split(',');
      mutes.forEach((val, idx) => {
        if (this.tracksState[idx]) {
          this.tracksState[idx].mute = val === '1' || val === 'true';
        }
      });
    }

    // 4. Solos: "0,1,0,..." (1 = soloed)
    if (params.has('s')) {
      const solos = params.get('s').split(',');
      solos.forEach((val, idx) => {
        if (this.tracksState[idx]) {
          this.tracksState[idx].solo = val === '1' || val === 'true';
        }
      });
    }

    // 5. Markers: "Intro@0;Verse 1@14.5;Chorus@36.2" (empty markers= explicitly clears JSON markers)
    if (params.has('markers')) {
      const rawMarkerParam = params.get('markers');
      if (rawMarkerParam === '') {
        this.markers = [];
      } else {
        const markerStrs = rawMarkerParam.split(';');
        if (markerStrs.length > 0 && markerStrs[0] !== '') {
          const loadedMarkers = [];
          markerStrs.forEach((item, idx) => {
            const atIdx = item.lastIndexOf('@');
            if (atIdx !== -1) {
              const rawName = decodeURIComponent(item.substring(0, atIdx));
              const timeVal = parseFloat(item.substring(atIdx + 1));
              if (!isNaN(timeVal) && timeVal >= 0) {
                loadedMarkers.push({
                  id: 'm_url_' + idx + '_' + Math.random().toString(36).substr(2, 6),
                  name: rawName.trim() || `Marker ${idx + 1}`,
                  time: timeVal,
                  color: this.getMarkerColor(idx)
                });
              }
            }
          });
          loadedMarkers.sort((a, b) => a.time - b.time);
          this.markers = loadedMarkers;
        }
      }
    }

    // 6. Zoom factor: "z=75"
    if (params.has('z')) {
      const zVal = parseFloat(params.get('z'));
      if (!isNaN(zVal) && zVal >= 10 && zVal <= 500) {
        this.zoom = Math.round(zVal);
      }
    }

    // 7. Project tempo override: "bpm=128"
    if (params.has('bpm') && this.project) {
      const bpmVal = parseFloat(params.get('bpm'));
      if (!isNaN(bpmVal) && bpmVal >= 20 && bpmVal <= 300) {
        const rounded = Math.round(bpmVal * 100) / 100;
        this.project.tempo = rounded;
        this.project.bpm = rounded;
      }
    }
  }

  /**
   * Build URL representation of project source (:none:, local file path, cloud:<name>, ?share=shr_..., or remote URL) + editable parameters
   */
  buildShareableUrl(includeCurrentTime = true, overrideShareToken = null) {
    const url = new URL(window.location.href);
    const activeShareToken = overrideShareToken || this.sharedCapabilityToken;

    if (activeShareToken) {
      url.search = '';
      url.searchParams.set('share', activeShareToken);
    } else if (this.isNoneProject || this.projectUrl === ':none:') {
      const defaultEmptyBpm = 120;
      const curBpm = (this.project && Number(this.project.tempo)) || defaultEmptyBpm;
      const hasCustomEmptyBpm = Math.abs(curBpm - defaultEmptyBpm) > 1e-4;
      // Keep root URL clean (https://nanodaw.com/) on an untouched empty landing project so browser history
      // and omnibox autocomplete treat both nanodaw.com and nanodaw.com/ identically as the landing card.
      url.search = hasCustomEmptyBpm ? `?bpm=${encodeURIComponent(curBpm)}` : '';
    } else if (this.cloudProjectName) {
      url.search = '';
      url.searchParams.set('project', `cloud:${this.cloudProjectName}`);
    } else if (this.projectUrl) {
      if (/^file:\/\//i.test(this.projectUrl)) {
        const rest = this.projectUrl.replace(/^file:\/\//i, '');
        url.search = `?project=file://${encodeURIComponent(rest)}`;
      } else {
        url.search = '';
        url.searchParams.set('project', this.projectUrl);
      }
    }

    const hashParams = new URLSearchParams();
    const jsonTracks = (this.project && Array.isArray(this.project.tracks)) ? this.project.tracks : [];

    // Volume
    if (this.tracksState.length > 0) {
      const volStr = this.tracksState.map(t => Number(t.volume.toFixed(2))).join(',');
      hashParams.set('v', volStr);
    }

    // Mutes (also emit when overriding a JSON muted track back to unmuted)
    if (this.tracksState.some(t => t.mute) || jsonTracks.some(t => t && t.mute)) {
      const muteStr = this.tracksState.map(t => t.mute ? '1' : '0').join(',');
      hashParams.set('m', muteStr);
    }

    // Solos (also emit when overriding a JSON soloed track back to unsoloed)
    if (this.tracksState.some(t => t.solo) || jsonTracks.some(t => t && t.solo)) {
      const soloStr = this.tracksState.map(t => t.solo ? '1' : '0').join(',');
      hashParams.set('s', soloStr);
    }

    // Markers (also emit empty markers= when overriding non-empty JSON markers to empty)
    const jsonHadMarkers = Boolean(this.project && Array.isArray(this.project.markers) && this.project.markers.length > 0);
    if (this.markers.length > 0 || jsonHadMarkers) {
      const markerStr = this.markers
        .map(m => `${encodeURIComponent(m.name)}@${Number(m.time.toFixed(2))}`)
        .join(';');
      hashParams.set('markers', markerStr);
    }

    // Zoom factor (omit default 60 on an empty 0-track, 0-marker landing project so root URL stays clean https://nanodaw.com/)
    const isEmptyLandingDefaultZoom = (this.isNoneProject || this.projectUrl === ':none:')
      && this.tracksState.length === 0
      && this.markers.length === 0
      && Math.round(this.zoom) === 60;
    if (this.zoom && !isEmptyLandingDefaultZoom) {
      hashParams.set('z', Math.round(this.zoom));
    }

    // Project tempo override (when modified from loaded JSON baseline on non-:none: projects)
    if (!this.isNoneProject && this.projectUrl !== ':none:' && this._baselineTempo !== undefined) {
      const curTempo = this.getProjectTempo();
      if (Math.abs(curTempo - this._baselineTempo) > 1e-4) {
        hashParams.set('bpm', Math.round(curTempo * 100) / 100);
      }
    }

    // Playhead time (also emit t=0 when overriding a non-zero JSON playheadTime back to 0)
    const jsonHadPlayhead = Boolean(this.project && typeof this.project.playheadTime === 'number' && this.project.playheadTime > 0);
    if (includeCurrentTime && (this.currentTime > 0 || jsonHadPlayhead)) {
      hashParams.set('t', Number(this.currentTime.toFixed(2)));
    }

    url.hash = hashParams.toString();
    return url.toString();
  }

  /**
   * Synchronize current state to browser address bar smoothly
   */
  scheduleUrlUpdate() {
    if (this.suppressUrlSync) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      if (!this.project || this.suppressUrlSync) return;
      const shareUrl = this.buildShareableUrl(true);
      window.history.replaceState(null, '', shareUrl);
    }, 150);
  }

  // --- Actions ---

  setTrackVolume(trackIndex, volume) {
    if (!this.tracksState[trackIndex]) return;
    this.tracksState[trackIndex].volume = Math.max(0, Math.min(2.0, volume));
    this.notify('track_volume', { index: trackIndex, volume: this.tracksState[trackIndex].volume });
  }

  toggleTrackMute(trackIndex) {
    if (!this.tracksState[trackIndex]) return;
    this.tracksState[trackIndex].mute = !this.tracksState[trackIndex].mute;
    this.notify('track_mute', { index: trackIndex, mute: this.tracksState[trackIndex].mute });
  }

  toggleTrackSolo(trackIndex) {
    if (!this.tracksState[trackIndex]) return;
    this.tracksState[trackIndex].solo = !this.tracksState[trackIndex].solo;
    this.notify('track_solo', { index: trackIndex, solo: this.tracksState[trackIndex].solo });
  }

  unmuteAll() {
    this.tracksState.forEach((t, i) => {
      t.mute = false;
    });
    this.notify('all_unmuted', {});
  }

  clearAllSolos() {
    this.tracksState.forEach((t, i) => {
      t.solo = false;
    });
    this.notify('solos_cleared', {});
  }

  addMarker(name, time) {
    const newMarker = {
      id: 'm_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
      name: (name || `Marker ${this.markers.length + 1}`).trim(),
      time: Math.max(0, Number(time) || 0),
      color: this.getMarkerColor(this.markers.length)
    };
    this.markers.push(newMarker);
    this.markers.sort((a, b) => a.time - b.time);
    this.notify('marker_added', { marker: newMarker, markers: this.markers });
    return newMarker;
  }

  updateMarker(id, updates) {
    const marker = this.markers.find(m => m.id === id);
    if (!marker) return;

    let changed = false;
    if (typeof updates.name === 'string') {
      const nextName = updates.name.trim() || marker.name;
      if (nextName !== marker.name) {
        marker.name = nextName;
        changed = true;
      }
    }
    if (typeof updates.time === 'number') {
      const nextTime = Math.max(0, updates.time);
      if (Math.abs(nextTime - marker.time) > 1e-6) {
        marker.time = nextTime;
        changed = true;
      }
    }
    if (updates.color && updates.color !== marker.color) {
      marker.color = updates.color;
      changed = true;
    }
    if (!changed) return;

    this.markers.sort((a, b) => a.time - b.time);
    this.notify('marker_updated', { marker, markers: this.markers });
  }

  deleteMarker(id) {
    const index = this.markers.findIndex(m => m.id === id);
    if (index === -1) return;
    const removed = this.markers.splice(index, 1)[0];
    this.notify('marker_deleted', { marker: removed, markers: this.markers });
  }

  /**
   * Shift manual project markers to the right of a selection when ALL tracks are ripple-edited.
   *  - mode === 'delete': markers at t >= t2 shift left by -(t2 - t1); markers in (t1, t2) snap to t1
   *  - mode === 'loop':   markers at t >= t2 shift right by +addedSeconds
   *  - mode === 'gap':    markers at t > t1  shift right by +addedSeconds
   */
  shiftMarkersForRippleEdit(mode, t1, t2, deltaOrAddedSeconds) {
    if (!Array.isArray(this.markers) || this.markers.length === 0) return false;
    let changed = false;
    const dur = Math.max(0, t2 - t1);

    if (mode === 'delete' && dur > 0) {
      this.markers.forEach((m) => {
        if (m.time >= t2 - 1e-6) {
          m.time = Math.max(0, Number((m.time - dur).toFixed(4)));
          changed = true;
        } else if (m.time > t1 + 1e-6) {
          m.time = Math.max(0, Number(t1.toFixed(4)));
          changed = true;
        }
      });
    } else if (mode === 'loop' && deltaOrAddedSeconds > 0) {
      this.markers.forEach((m) => {
        if (m.time >= t2 - 1e-6) {
          m.time = Math.max(0, Number((m.time + deltaOrAddedSeconds).toFixed(4)));
          changed = true;
        }
      });
    } else if (mode === 'gap' && deltaOrAddedSeconds > 0) {
      this.markers.forEach((m) => {
        if (m.time > t1 + 1e-6) {
          m.time = Math.max(0, Number((m.time + deltaOrAddedSeconds).toFixed(4)));
          changed = true;
        }
      });
    }

    if (changed) {
      this.markers.sort((a, b) => a.time - b.time);
      this.notify('marker_updated', { markers: this.markers });
    }
    return changed;
  }

  restoreMarkersSnapshot(markersSnapshot) {
    this.markers = (markersSnapshot || []).map((m) => ({
      id: m.id,
      name: m.name,
      time: m.time,
      color: m.color
    }));
    this.listeners.forEach(cb => cb('markers_restored', { markers: this.markers }));
    this.scheduleUrlUpdate();
  }

  setCurrentTime(t) {
    this.currentTime = Math.max(0, t);
    this.scheduleUrlUpdate();
  }

  getProjectDuration() {
    if (!this.project || !this.project.tracks || this.project.tracks.length === 0) return 30;
    let hasExplicit = false;
    let maxDur = 0;
    this.project.tracks.forEach(t => {
      const offset = Number(t.offset) || 0;
      if (typeof t.duration === 'number' && t.duration > 0) {
        hasExplicit = true;
        if (offset + t.duration > maxDur) {
          maxDur = offset + t.duration;
        }
      }
    });
    if (hasExplicit) return Math.max(maxDur, 5);
    return 266;
  }

  insertTrack(trackData, trackState = { volume: 1.0, mute: false, solo: false }, insertIndex = null) {
    if (!this.project) {
      this.project = { projectId: this._makeShortId(6), title: 'Untitled Project', tracks: [], markers: [] };
    }
    if (!this.project.tracks) {
      this.project.tracks = [];
    }
    if (trackData && !trackData.trackId) {
      trackData.trackId = this._makeShortId(4);
    }
    const idx = (insertIndex !== null && insertIndex !== undefined && insertIndex >= 0 && insertIndex <= this.project.tracks.length)
      ? insertIndex
      : this.project.tracks.length;
    this.project.tracks.splice(idx, 0, trackData);
    this.tracksState.splice(idx, 0, trackState);
    this.selectedTrackIndex = idx;
    this.notify('track_added', { track: trackData, index: idx });
    return idx;
  }

  addTrack(trackData, trackState = { volume: 1.0, mute: false, solo: false }) {
    return this.insertTrack(trackData, trackState, null);
  }

  deleteTrack(trackIndex) {
    if (!this.project || !Array.isArray(this.project.tracks)) return null;
    if (trackIndex < 0 || trackIndex >= this.project.tracks.length) return null;

    const removed = this.project.tracks.splice(trackIndex, 1)[0];
    this.tracksState.splice(trackIndex, 1);

    if (this.project.tracks.length === 0) {
      this.selectedTrackIndex = 0;
    } else if (trackIndex < this.selectedTrackIndex) {
      this.selectedTrackIndex = Math.max(0, this.selectedTrackIndex - 1);
    } else if (this.selectedTrackIndex >= this.project.tracks.length) {
      this.selectedTrackIndex = this.project.tracks.length - 1;
    }

    this.notify('track_deleted', {
      track: removed,
      index: trackIndex,
      selectedTrackIndex: this.selectedTrackIndex
    });
    return removed;
  }
}

StateManager.UNSAVED_EDIT_EVENTS = UNSAVED_EDIT_EVENTS;
