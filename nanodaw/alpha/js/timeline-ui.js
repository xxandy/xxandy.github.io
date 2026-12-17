/**
 * TimelineUI - Interactive multitrack timeline, responsive mobile track handles,
 * track selection, draggable markers, pinch-to-zoom, and selected track inspector.
 */
class TimelineUI {
  constructor(containerEl, stateManager, audioEngine, waveformCache) {
    this.container = containerEl;
    this.state = stateManager;
    this.audio = audioEngine;
    this.waveforms = waveformCache;

    // Viewport & Zoom settings
    this.pixelsPerSecond = this.state.zoom || 60; // Zoom level
    this.minZoomFloor = 0.1; // Supports fitting ~3+ hours on a 1200px screen
    this.minZoom = 0.1;
    this.maxZoom = 300;
    this.scrollLeft = 0;
    this.timelineWidth = 1000;
    this.followPlayhead = true;

    // DOM Elements
    this.rulerCanvas = document.getElementById('rulerCanvas');
    this.markerLayer = document.getElementById('markerLayer');
    this.tracksContainer = document.getElementById('tracksContainer');
    this.playheadLine = document.getElementById('playheadLine');
    this.playheadHandle = document.getElementById('playheadHandle');
    this.timelineScrollArea = document.getElementById('timelineScrollArea');
    this.timelineContent = document.getElementById('timelineContent');
    this.rulerWrap = document.getElementById('rulerWrap');

    // Windowed Viewport Rendering State
    this.activeWindow = null;
    this.rafWindowRenderId = null;

    // Selected Track Pane & Empty-State Launchpad DOM
    this.selectedTrackPane = document.getElementById('selectedTrackPane');
    this.studioLaunchpad = document.getElementById('studioLaunchpad');
    this.paneTrackDot = document.getElementById('paneTrackDot');
    this.paneTrackName = document.getElementById('paneTrackName');
    this.paneOffsetBadge = document.getElementById('paneOffsetBadge');
    this.paneBtnMute = document.getElementById('paneBtnMute');
    this.paneBtnSolo = document.getElementById('paneBtnSolo');
    this.paneBtnRerecord = document.getElementById('paneBtnRerecord');
    this.paneBtnDeleteTrack = document.getElementById('paneBtnDeleteTrack');
    this.paneVolSlider = document.getElementById('paneVolSlider');
    this.paneVolLabel = document.getElementById('paneVolLabel');
    this.paneVuMeter = document.getElementById('paneVuMeter');
    this.panePrevTrack = document.getElementById('panePrevTrack');
    this.paneNextTrack = document.getElementById('paneNextTrack');
    this.onRequestRetakeTrack = null;

    // Dragging / Touch Interaction State
    this.isDraggingPlayhead = false;
    this.draggingMarkerId = null;
    this.touchPinchInitialDist = null;
    this.touchPinchInitialZoom = null;
    this.touchPinchMidX = null;
    this.isPinching = false;
    this.pinchTargetZoom = null;
    this.pinchFocalTime = 0;
    this.pinchAnchorScreenX = 0;
    this.pinchCanvasFocalX = 0;
    this.pinchTracksOverlay = null;
    this.syncLinesData = null;
    this.syncLinesOverlay = null;
    this.swipedOpenTrackIndex = null;
    this.onRequestDeleteTrack = null;

    // Wave Editing Mode State (v99)
    this.isWaveEditMode = false;
    const gridPrefs = this._loadWaveEditGridPrefs();
    this.editShowBars = gridPrefs.showBars;
    this.editShowBeats = gridPrefs.showBeats;
    this.editSelectedTracks = new Set();
    this.editPins = []; // pins[0] = "From" (1st picked), pins[1] = "To" (2nd picked)
    this.editActionsLocked = false;
    this.editTracksOverlay = null;
    this._editRulerHits = [];
    this._editLaneSplitY = 25;
    this.onWaveEditSelectionChange = null;
    this.onWaveEditLockedInteraction = null;

    // Runtime flag for Option C (hardware-stretched waveform) vs Option A (dots only, waveform suppressed)
    let storedStretch = null;
    try {
      storedStretch = localStorage.getItem('nanodaw_pinch_stretch');
    } catch (_) {}
    this.pinchStretchWaveform = storedStretch !== null ? storedStretch === 'true' : true;

    // Canvas resize observer
    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    if (this.timelineScrollArea) {
      this.resizeObserver.observe(this.timelineScrollArea);
    }

    this.initEvents();
    this.initInspectorEvents();
    this.render();
  }

  isMobile() {
    return window.innerWidth <= 768;
  }

  getTrackHeaderWidth() {
    return this.isMobile() ? 44 : 240;
  }

  getTrackHeight() {
    return this.isMobile() ? 64 : 72;
  }

  getRulerHeight() {
    if (this.isWaveEditMode) {
      return this.isMobile() ? 48 : 52;
    }
    return this.isMobile() ? 28 : 34;
  }

  _loadWaveEditGridPrefs() {
    try {
      const raw = localStorage.getItem('nanodaw_wave_edit_grid_prefs');
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          showBars: typeof parsed.showBars === 'boolean' ? parsed.showBars : true,
          showBeats: typeof parsed.showBeats === 'boolean' ? parsed.showBeats : false
        };
      }
    } catch (_) {}
    return { showBars: true, showBeats: false };
  }

  _saveWaveEditGridPrefs() {
    try {
      localStorage.setItem('nanodaw_wave_edit_grid_prefs', JSON.stringify({
        showBars: Boolean(this.editShowBars),
        showBeats: Boolean(this.editShowBeats)
      }));
    } catch (_) {}
  }

  formatTrackOffset(offset) {
    const val = Number(offset) || 0;
    if (Math.abs(val) <= 1e-3) return 't0 (0.0s)';
    return `${val > 0 ? '+' : ''}${val.toFixed(2)}s`;
  }

  isRecordingLocked() {
    return Boolean(this.audio && (this.audio.isRecording || this.audio.isRecordingBusy));
  }

  initEvents() {
    // Scroll event on timeline
    this.timelineScrollArea.addEventListener('scroll', () => {
      this.scrollLeft = this.timelineScrollArea.scrollLeft;
      if (this.scrollLeft > 3 && this.swipedOpenTrackIndex !== null) {
        this.closeAllMobileDeleteRows();
      }
      this.updatePlayheadPosition();
      this.checkWindowedScroll();
    }, { passive: true });

    // Close swiped-open mobile delete action if user taps outside the revealed delete button or row
    document.addEventListener('pointerdown', (e) => {
      if (this.swipedOpenTrackIndex === null) return;
      if (e.target.closest('.track-mobile-delete-btn')) return;
      const openRow = this.tracksContainer?.querySelector(`.track-row[data-index="${this.swipedOpenTrackIndex}"]`);
      if (!openRow || !openRow.contains(e.target)) {
        this.closeAllMobileDeleteRows();
      }
    }, { passive: true });

    // Middle mouse button "hand scroll" (drag horizontally) in desktop mode
    this.timelineScrollArea.addEventListener('mousedown', (e) => {
      if (e.button === 1) { // Middle click / wheel button
        e.preventDefault();
        e.stopPropagation();
        const startX = e.clientX;
        const startScrollLeft = this.timelineScrollArea.scrollLeft;
        this.isMiddlePanning = true;
        document.body.classList.add('is-middle-panning');

        const onMouseMove = (moveEvent) => {
          if (!this.isMiddlePanning) return;
          moveEvent.preventDefault();
          const dx = moveEvent.clientX - startX;
          // Drag right -> reveal left content (scrollLeft decreases)
          this.timelineScrollArea.scrollLeft = startScrollLeft - dx;
          this.scrollLeft = this.timelineScrollArea.scrollLeft;
        };

        const onMouseUp = (upEvent) => {
          if (upEvent.button === 1 || (upEvent.buttons & 4) === 0) {
            this.isMiddlePanning = false;
            document.body.classList.remove('is-middle-panning');
            window.removeEventListener('mousemove', onMouseMove);
            window.removeEventListener('mouseup', onMouseUp);
            window.removeEventListener('pointerup', onMouseUp);
          }
        };

        window.addEventListener('mousemove', onMouseMove);
        window.addEventListener('mouseup', onMouseUp);
        window.addEventListener('pointerup', onMouseUp);
      }
    });

    // Prevent default browser autoscroll indicator on middle click
    this.timelineScrollArea.addEventListener('auxclick', (e) => {
      if (e.button === 1) {
        e.preventDefault();
        e.stopPropagation();
      }
    });

    // Zoom via Ctrl + Wheel or trackpad pinch
    this.timelineScrollArea.addEventListener('wheel', (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        // Exponential zoom scaling for smooth micro & macro control
        const zoomFactor = e.deltaY < 0 ? 1.15 : (1 / 1.15);
        if (window.zoomProfiler && window.ZOOM_OP) {
          window.zoomProfiler.startOp(e.deltaY < 0 ? window.ZOOM_OP.ZOOM_IN : window.ZOOM_OP.ZOOM_OUT);
        }
        this.applyZoom(this.pixelsPerSecond * zoomFactor, e.clientX);
        if (window.zoomProfiler) {
          window.zoomProfiler.endOp();
        }
      } else if (e.shiftKey) {
        e.preventDefault();
        // Adaptive horizontal scroll step scaled by zoom density
        const scrollFactor = Math.min(2.0, Math.max(0.3, Math.sqrt(this.pixelsPerSecond / 40)));
        this.timelineScrollArea.scrollLeft += e.deltaY * scrollFactor;
      }
    }, { passive: false });

    // Touch events for mobile pinch-to-zoom
    this.timelineScrollArea.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        if (this.swipedOpenTrackIndex !== null) {
          this.closeAllMobileDeleteRows();
        }
        this.startPinch(e);
      }
    }, { passive: true });

    this.timelineScrollArea.addEventListener('touchmove', (e) => {
      if (e.touches.length === 2) {
        e.preventDefault(); // Prevent iOS Safari from interfering with page zoom
        this.updatePinch(e);
      }
    }, { passive: false });

    this.timelineScrollArea.addEventListener('touchend', (e) => {
      if (e.touches.length < 2 && this.isPinching) {
        this.endPinch();
      }
    });

    this.timelineScrollArea.addEventListener('touchcancel', () => {
      if (this.isPinching) {
        this.endPinch();
      }
    });

    // Ruler click / drag for playhead scrub (or 2-lane marker pin selection in Wave Editing Mode)
    const rulerTarget = this.rulerWrap || this.rulerCanvas;
    if (rulerTarget) {
      rulerTarget.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        if (this.isWaveEditMode || this.isRecordingLocked()) return;
        const rect = rulerTarget.getBoundingClientRect();
        const clickX = e.clientX - rect.left;
        const time = Math.max(0, clickX / this.pixelsPerSecond);
        
        this.isDraggingPlayhead = true;
        this.audio.seek(time);
        
        let rafScrubId = null;
        const onMouseMove = (moveEvent) => {
          if (!this.isDraggingPlayhead) return;
          if (rafScrubId) return;
          rafScrubId = requestAnimationFrame(() => {
            rafScrubId = null;
            if (!this.isDraggingPlayhead) return;
            const currentRect = rulerTarget.getBoundingClientRect();
            const moveX = moveEvent.clientX - currentRect.left;
            const scrubTime = Math.max(0, moveX / this.pixelsPerSecond);
            this.audio.seek(scrubTime);
          });
        };

        const onMouseUp = () => {
          this.isDraggingPlayhead = false;
          if (rafScrubId) {
            cancelAnimationFrame(rafScrubId);
            rafScrubId = null;
          }
          window.removeEventListener('mousemove', onMouseMove);
          window.removeEventListener('mouseup', onMouseUp);
        };

        window.addEventListener('mousemove', onMouseMove);
        window.addEventListener('mouseup', onMouseUp);
      });

      rulerTarget.addEventListener('click', (e) => {
        if (!this.isWaveEditMode) return;
        this.handleWaveEditRulerClick(e, rulerTarget);
      });

      // Double click ruler to add marker (Play mode only)
      rulerTarget.addEventListener('dblclick', (e) => {
        if (this.isWaveEditMode || this.isRecordingLocked()) return;
        const rect = rulerTarget.getBoundingClientRect();
        const clickX = e.clientX - rect.left;
        const time = Math.max(0, clickX / this.pixelsPerSecond);
        const markerName = prompt('Enter name for new marker:', `Marker ${this.state.markers.length + 1}`);
        if (markerName !== null) {
          this.state.addMarker(markerName, time);
        }
      });
    }

    // Playhead line / handle dragging (disabled in Wave Editing Mode so non-edit playhead is never altered)
    if (this.playheadHandle) {
      this.playheadHandle.addEventListener('mousedown', (e) => {
        if (e.button !== 0 || this.isWaveEditMode || this.isRecordingLocked()) return;
        e.stopPropagation();
        this.isDraggingPlayhead = true;
        const startX = e.clientX;
        const startTime = this.audio.playheadPosition;

        let rafScrubId = null;
        const onMouseMove = (moveEvent) => {
          if (!this.isDraggingPlayhead) return;
          if (rafScrubId) return;
          rafScrubId = requestAnimationFrame(() => {
            rafScrubId = null;
            if (!this.isDraggingPlayhead) return;
            const deltaX = moveEvent.clientX - startX;
            const newTime = Math.max(0, startTime + (deltaX / this.pixelsPerSecond));
            this.audio.seek(newTime);
          });
        };

        const onMouseUp = () => {
          this.isDraggingPlayhead = false;
          if (rafScrubId) {
            cancelAnimationFrame(rafScrubId);
            rafScrubId = null;
          }
          window.removeEventListener('mousemove', onMouseMove);
          window.removeEventListener('mouseup', onMouseUp);
        };

        window.addEventListener('mousemove', onMouseMove);
        window.addEventListener('mouseup', onMouseUp);
      });
    }

    // Audio Engine time updates
    this.audio.on('time_update', ({ time }) => {
      this.updatePlayheadPosition();
      this.checkAutoScroll(time);
    });

    this.audio.on('playback_started', () => this.updatePlayheadPosition());
    this.audio.on('playback_paused', () => this.updatePlayheadPosition());
    this.audio.on('playback_stopped', () => this.updatePlayheadPosition());
    this.audio.on('recording_horizon_extended', () => {
      this.updateTimelineDimensions();
      this.updateViewportWindow();
      this.renderRuler();
      this.renderWaveforms();
      this.renderMarkerElements();
      this.updatePlayheadPosition();
    });

    // In-Edit Selection Loop Preview playhead events (isolated from regular playhead)
    this.audio.on('edit_preview_started', ({ time }) => {
      document.body.classList.add('is-edit-preview-playing');
      this.updateEditPreviewPlayheadPosition(time);
    });
    this.audio.on('edit_preview_time_update', ({ time }) => {
      this.updateEditPreviewPlayheadPosition(time);
    });
    this.audio.on('edit_preview_stopped', () => {
      document.body.classList.remove('is-edit-preview-playing');
      if (this.playheadLine && this.isWaveEditMode) {
        this.playheadLine.style.display = 'none';
      }
    });

    // Chunk-based streaming & progressive decoding events
    this.audio.on('tracks_initialized', () => {
      this.render();
    });

    this.audio.on('chunk_loading', ({ trackIndex }) => {
      this.renderWaveformForTrack(trackIndex);
      this.updateTrackStatus(trackIndex);
    });

    this.audio.on('chunk_decoded', ({ trackIndex }) => {
      this.renderWaveformForTrack(trackIndex);
      this.updateTrackStatus(trackIndex);
    });

    this.audio.on('chunk_error', ({ trackIndex }) => {
      this.renderWaveformForTrack(trackIndex);
      this.updateTrackStatus(trackIndex);
    });

    this.audio.on('track_duration_updated', () => {
      this.updateTimelineDimensions();
      this.renderRuler();
      this.renderWaveforms();
    });

    this.audio.on('track_added', () => {
      this.swipedOpenTrackIndex = null;
      this.updateTimelineDimensions();
      this.render();
      this.renderRuler();
      this.renderWaveforms();
      this.updateInspectorPane();
    });

    this.audio.on('track_deleted', ({ trackIndex }) => {
      this.swipedOpenTrackIndex = null;
      if (this.syncLinesData) {
        const { metroTrackIndex, recTrackIndex } = this.syncLinesData;
        if (trackIndex === metroTrackIndex || trackIndex === recTrackIndex) {
          this.clearSyncLines();
        } else {
          if (metroTrackIndex > trackIndex) this.syncLinesData.metroTrackIndex--;
          if (recTrackIndex > trackIndex) this.syncLinesData.recTrackIndex--;
        }
      }
      this.updateTimelineDimensions();
      this.render();
      this.renderRuler();
      this.renderWaveforms();
      this.updateInspectorPane();
    });

    // State changes
    this.state.subscribe((type, payload) => {
      if (type === 'project_loaded') {
        if (this.state.zoom && this.state.zoom !== this.pixelsPerSecond) {
          this.pixelsPerSecond = this.state.zoom;
          this.updateTimelineDimensions();
        }
        this.render();
        this.updateInspectorPane();
      } else if (type === 'track_volume') {
        const { index, volume } = payload;
        const slider = this.tracksContainer?.querySelector(`.track-vol-slider[data-index="${index}"]`);
        if (slider && parseFloat(slider.value) !== volume) {
          slider.value = volume;
        }
        const label = slider?.parentElement?.querySelector('.vol-label');
        if (label) {
          label.textContent = this.formatGainDb(volume);
        }
        if (index === this.state.selectedTrackIndex) {
          this.updateInspectorPane();
        }
      } else if (type === 'track_mute' || type === 'track_solo' || type === 'all_unmuted' || type === 'solos_cleared') {
        this.updateTrackControlStates();
        this.renderWaveforms();
        this.updateInspectorPane();
      } else if (type === 'track_selected') {
        if (this.tracksContainer) {
          this.tracksContainer.querySelectorAll('.track-row').forEach(row => {
            const idx = parseInt(row.dataset.index, 10);
            row.classList.toggle('track-selected', idx === this.state.selectedTrackIndex);
          });
        }
        this.renderWaveforms();
        this.updateInspectorPane();
      } else if (type === 'zoom_changed') {
        if (payload.zoom && payload.zoom !== this.pixelsPerSecond) {
          this.applyZoom(payload.zoom);
        }
      } else if (type === 'marker_added' || type === 'marker_updated' || type === 'marker_deleted' || type === 'markers_bulk_updated' || type === 'markers_restored') {
        if (this.isWaveEditMode) {
          this.reanchorEditGridPins(false);
        }
        this.renderMarkerElements();
        this.renderRuler();
        if (this.isWaveEditMode) {
          this.renderEditTracksOverlay();
          this.notifyWaveEditSelectionChanged();
        }
      } else if (type === 'project_meter_changed') {
        if (this.isWaveEditMode) {
          this.reanchorEditGridPins(true);
        } else {
          this.renderRuler();
        }
      }
    });
  }

  initInspectorEvents() {
    if (this.paneBtnMute) {
      this.paneBtnMute.addEventListener('click', () => {
        this.state.toggleTrackMute(this.state.selectedTrackIndex);
      });
    }
    if (this.paneBtnSolo) {
      this.paneBtnSolo.addEventListener('click', () => {
        this.state.toggleTrackSolo(this.state.selectedTrackIndex);
      });
    }
    if (this.paneVolSlider) {
      this.paneVolSlider.addEventListener('input', (e) => {
        const val = parseFloat(e.target.value);
        this.state.setTrackVolume(this.state.selectedTrackIndex, val);
        if (this.paneVolLabel) {
          this.paneVolLabel.textContent = this.formatGainDb(val);
        }
      });
    }
    if (this.panePrevTrack) {
      this.panePrevTrack.addEventListener('click', () => {
        const current = this.state.selectedTrackIndex;
        const total = this.state.project?.tracks?.length || 1;
        this.state.selectTrack((current - 1 + total) % total);
      });
    }
    if (this.paneNextTrack) {
      this.paneNextTrack.addEventListener('click', () => {
        const current = this.state.selectedTrackIndex;
        const total = this.state.project?.tracks?.length || 1;
        this.state.selectTrack((current + 1) % total);
      });
    }
    if (this.paneBtnDeleteTrack) {
      this.paneBtnDeleteTrack.addEventListener('click', () => {
        if (this.isRecordingLocked()) return;
        const tracks = this.state.project?.tracks || [];
        if (tracks.length === 0) return;
        this.requestDeleteTrack(this.state.selectedTrackIndex);
      });
    }
    if (this.paneBtnRerecord) {
      this.paneBtnRerecord.addEventListener('click', () => {
        if (this.isRecordingLocked()) return;
        const tracks = this.state.project?.tracks || [];
        if (tracks.length === 0) return;
        if (typeof this.onRequestRetakeTrack === 'function') {
          this.onRequestRetakeTrack(this.state.selectedTrackIndex);
        }
      });
    }
  }

  updateEmptyLaunchpadVisibility() {
    const tracks = this.state.project?.tracks || [];
    const isEmpty = tracks.length === 0;
    if (this.studioLaunchpad) {
      this.studioLaunchpad.hidden = !isEmpty || this.isWaveEditMode;
    }
    if (this.selectedTrackPane && !this.isWaveEditMode) {
      this.selectedTrackPane.hidden = isEmpty;
    }
  }

  updateInspectorPane() {
    this.updateEmptyLaunchpadVisibility();
    const idx = this.state.selectedTrackIndex;
    const tracks = this.state.project?.tracks || [];
    const track = tracks[idx];
    const trackState = this.state.tracksState[idx] || { volume: 1.0, mute: false, solo: false };

    if (!track) {
      if (this.paneTrackDot) {
        this.paneTrackDot.style.background = '#475569';
        this.paneTrackDot.style.boxShadow = 'none';
      }
      if (this.paneTrackName) this.paneTrackName.textContent = 'No Tracks';
      if (this.paneOffsetBadge) this.paneOffsetBadge.textContent = '—';
      if (this.paneBtnMute) {
        this.paneBtnMute.classList.remove('active');
        this.paneBtnMute.disabled = true;
      }
      if (this.paneBtnSolo) {
        this.paneBtnSolo.classList.remove('active');
        this.paneBtnSolo.disabled = true;
      }
      if (this.paneBtnRerecord) this.paneBtnRerecord.disabled = true;
      if (this.paneBtnDeleteTrack) this.paneBtnDeleteTrack.disabled = true;
      if (this.paneVolSlider) {
        this.paneVolSlider.value = 1.0;
        this.paneVolSlider.disabled = true;
      }
      if (this.paneVolLabel) this.paneVolLabel.textContent = '0.0 dB';
      if (this.panePrevTrack) this.panePrevTrack.disabled = true;
      if (this.paneNextTrack) this.paneNextTrack.disabled = true;
      return;
    }

    if (this.paneBtnMute) this.paneBtnMute.disabled = false;
    if (this.paneBtnSolo) this.paneBtnSolo.disabled = false;
    if (this.paneBtnRerecord) this.paneBtnRerecord.disabled = false;
    if (this.paneBtnDeleteTrack) this.paneBtnDeleteTrack.disabled = false;
    if (this.paneVolSlider) this.paneVolSlider.disabled = false;
    if (this.panePrevTrack) this.panePrevTrack.disabled = tracks.length <= 1;
    if (this.paneNextTrack) this.paneNextTrack.disabled = tracks.length <= 1;

    if (this.paneTrackDot) {
      this.paneTrackDot.style.background = track.color || '#00f2fe';
      this.paneTrackDot.style.boxShadow = `0 0 6px ${track.color || '#00f2fe'}`;
    }
    if (this.paneTrackName) {
      this.paneTrackName.textContent = track.name || `Track ${idx + 1}`;
    }
    if (this.paneOffsetBadge) {
      this.paneOffsetBadge.textContent = this.formatTrackOffset(track.offset);
    }
    if (this.paneBtnMute) {
      this.paneBtnMute.classList.toggle('active', trackState.mute);
    }
    if (this.paneBtnSolo) {
      this.paneBtnSolo.classList.toggle('active', trackState.solo);
    }
    if (this.paneVolSlider) {
      this.paneVolSlider.value = trackState.volume;
    }
    if (this.paneVolLabel) {
      this.paneVolLabel.textContent = this.formatGainDb(trackState.volume);
    }
  }

  handleResize() {
    if (!this.isMobile() && this.swipedOpenTrackIndex !== null) {
      this.closeAllMobileDeleteRows();
    }
    this.maxZoom = this.computeProjectMaxZoom();
    this.minZoom = this.computeProjectMinZoom();

    // If current zoom exceeds the newly recomputed maxZoom (e.g. switching from desktop to mobile),
    // automatically zoom out to respect the new safe memory limit.
    if (this.pixelsPerSecond > this.maxZoom) {
      this.applyZoom(this.maxZoom);
      return;
    }
    if (this.pixelsPerSecond < this.minZoom) {
      this.applyZoom(this.minZoom);
      return;
    }

    this.updateTimelineDimensions();
    this.renderRuler();
    this.renderWaveforms();
    this.updatePlayheadPosition();
    this.renderMarkerElements();
  }

  computeProjectMinZoom() {
    const totalDur = Math.max(this.audio.getTotalDuration(), 5);
    const headerWidth = this.getTrackHeaderWidth();
    const visibleW = Math.max(100, this.timelineScrollArea.clientWidth - headerWidth - 30);
    const fitLevel = visibleW / totalDur;
    return Math.max(this.minZoomFloor, fitLevel);
  }

  computeProjectMaxZoom() {
    // With windowed viewport rendering, memory is strictly O(1) (<1MB per track)
    // and canvas dimensions never exceed ~2500px, so we can support deep audio inspection (300 px/s)
    const minZoomLevel = this.computeProjectMinZoom();
    return Math.max(minZoomLevel, 300);
  }

  getViewportWindow() {
    const scrollLeft = this.timelineScrollArea ? this.timelineScrollArea.scrollLeft : 0;
    const clientWidth = this.timelineScrollArea ? this.timelineScrollArea.clientWidth : 1200;
    const headerWidth = this.getTrackHeaderWidth();
    const visibleWaveWidth = Math.max(100, clientWidth - headerWidth);

    // If project fits within visible wave area, full timeline is visible without overscan
    if (this.timelineWidth <= visibleWaveWidth + 100) {
      return {
        startX: 0,
        width: this.timelineWidth,
        startSec: 0,
        endSec: Math.max(10, this.audio.getTotalDuration()),
        overscan: 0,
        visibleWaveWidth
      };
    }

    // Overscan margin: 50% of visible waveform width on either side (minimum 300px)
    const overscan = Math.max(300, Math.round(visibleWaveWidth * 0.5));
    const startX = Math.max(0, Math.floor(scrollLeft - overscan));
    const endX = Math.min(this.timelineWidth, Math.ceil(scrollLeft + visibleWaveWidth + overscan));
    const width = Math.max(100, endX - startX);

    const startSec = Math.max(0, startX / this.pixelsPerSecond);
    const endSec = Math.min(Math.max(10, this.audio.getTotalDuration()), endX / this.pixelsPerSecond);

    return { startX, width, startSec, endSec, overscan, visibleWaveWidth };
  }

  updateViewportWindow() {
    this.activeWindow = this.getViewportWindow();
    return this.activeWindow;
  }

  checkWindowedScroll() {
    if (!this.activeWindow || !this.timelineScrollArea) return;

    const scrollLeft = this.timelineScrollArea.scrollLeft;
    const headerWidth = this.getTrackHeaderWidth();
    const visibleWaveWidth = Math.max(100, this.timelineScrollArea.clientWidth - headerWidth);

    const distToLeft = scrollLeft - this.activeWindow.startX;
    const distToRight = (this.activeWindow.startX + this.activeWindow.width) - (scrollLeft + visibleWaveWidth);
    const threshold = Math.max(80, this.activeWindow.overscan * 0.25);

    if (distToLeft < threshold || distToRight < threshold) {
      if (this.rafWindowRenderId) return;
      this.rafWindowRenderId = requestAnimationFrame(() => {
        this.rafWindowRenderId = null;
        if (window.zoomProfiler && window.zoomProfiler.logEvent && window.PROFILER_STEP) {
          window.zoomProfiler.logEvent(window.PROFILER_STEP.WINDOW_SCROLL, {
            opType: window.PROFILER_OP ? window.PROFILER_OP.SCROLL : 9,
            extraData: Math.round(this.timelineScrollArea ? this.timelineScrollArea.scrollLeft : 0)
          });
        }
        this.updateViewportWindow();
        this.renderRuler();
        this.renderWaveforms();
      });
    }
  }

  updateTimelineDimensions() {
    this.maxZoom = this.computeProjectMaxZoom();
    this.minZoom = this.computeProjectMinZoom();

    // Safety clamp zoom level within dynamic bounds (preserve active zoom scale without jump while live recording)
    if (!this.audio.isRecording) {
      if (this.pixelsPerSecond > this.maxZoom) {
        this.pixelsPerSecond = this.maxZoom;
        this.state.setZoom(this.pixelsPerSecond);
      } else if (this.pixelsPerSecond < this.minZoom) {
        this.pixelsPerSecond = this.minZoom;
        this.state.setZoom(this.pixelsPerSecond);
      }
    }

    const headerWidth = this.getTrackHeaderWidth();
    const totalDuration = Math.max(this.audio.getTotalDuration(), 10);
    const availableW = Math.max(100, this.timelineScrollArea.clientWidth - headerWidth - 10);
    const projectContentW = totalDuration * this.pixelsPerSecond;
    const visibleWaveAreaW = projectContentW <= availableW ? availableW : (projectContentW + 100);

    this.timelineWidth = Math.round(Math.max(100, visibleWaveAreaW));

    if (this.timelineContent) {
      this.timelineContent.style.setProperty('--timeline-width', `${this.timelineWidth}px`);
    }

    if (this.markerLayer) {
      this.markerLayer.style.width = `${this.timelineWidth}px`;
    }
  }

  setPinchStretchWaveform(enabled) {
    this.pinchStretchWaveform = !!enabled;
    try {
      localStorage.setItem('nanodaw_pinch_stretch', this.pinchStretchWaveform ? 'true' : 'false');
    } catch (_) {}
    return this.pinchStretchWaveform;
  }

  startPinch(e) {
    if (e.touches.length !== 2) return;
    const t1 = e.touches[0];
    const t2 = e.touches[1];
    this.touchPinchInitialDist = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
    this.touchPinchInitialZoom = this.pixelsPerSecond;
    this.touchPinchMidX = (t1.clientX + t2.clientX) / 2;
    this.isPinching = true;

    // In pinch mode, do not display full marker elements/labels
    if (this.markerLayer) {
      this.markerLayer.style.display = 'none';
    }

    const rect = this.timelineScrollArea.getBoundingClientRect();
    const headerWidth = this.getTrackHeaderWidth();
    const originX = this.touchPinchMidX - rect.left;

    if (originX <= headerWidth) {
      this.pinchFocalTime = 0;
      this.pinchAnchorScreenX = headerWidth;
    } else {
      this.pinchFocalTime = Math.max(0, (this.scrollLeft + originX - headerWidth) / this.pixelsPerSecond);
      this.pinchAnchorScreenX = originX;
    }

    const win = this.activeWindow || this.getViewportWindow();
    const canvasCssStartX = win ? win.startX : 0;
    const canvasCssWidth = win ? win.width : this.timelineWidth;
    this.pinchCanvasFocalX = (this.pinchFocalTime * this.pixelsPerSecond) - canvasCssStartX;

    // Do NOT apply GPU stretching to ruler canvas - it recomputes in realtime
    if (this.rulerCanvas) {
      this.rulerCanvas.style.transform = 'none';
      this.rulerCanvas.style.transformOrigin = '';
    }

    this.ensurePinchTracksOverlay(canvasCssStartX, canvasCssWidth);

    if (window.zoomProfiler && window.ZOOM_OP) {
      window.zoomProfiler.startOp(window.ZOOM_OP.PINCH);
      if (window.zoomProfiler.logEvent && window.PROFILER_STEP) {
        window.zoomProfiler.logEvent(window.PROFILER_STEP.PINCH_START, {
          opType: window.PROFILER_OP ? window.PROFILER_OP.PINCH : 4,
          extraData: Math.round(this.pixelsPerSecond)
        });
      }
    }
  }

  updatePinch(e) {
    if (!this.isPinching || e.touches.length !== 2 || !this.touchPinchInitialDist) return;
    const t1 = e.touches[0];
    const t2 = e.touches[1];
    const currentDist = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
    if (currentDist <= 0) return;

    const ratio = currentDist / this.touchPinchInitialDist;
    this.maxZoom = this.computeProjectMaxZoom();
    this.minZoom = this.computeProjectMinZoom();
    const clampedZoom = Math.max(this.minZoom, Math.min(this.maxZoom, this.touchPinchInitialZoom * ratio));
    const effectiveRatio = clampedZoom / this.touchPinchInitialZoom;
    this.pinchTargetZoom = clampedZoom;

    // 1. Hardware CSS transform on waveform tracks (Option C vs Option A)
    const canvases = this.tracksContainer ? this.tracksContainer.querySelectorAll('.track-canvas') : [];
    if (this.pinchStretchWaveform) {
      canvases.forEach(c => {
        c.style.transformOrigin = `${this.pinchCanvasFocalX}px 0`;
        c.style.transform = `scaleX(${effectiveRatio})`;
        c.style.opacity = '1';
      });
    } else {
      // Option A: Waveforms dimmed/suppressed, cue dots on ruler are the primary visual
      canvases.forEach(c => {
        c.style.transform = 'none';
        c.style.opacity = '0.12';
      });
    }

    // 2. Scale beat-matching sync lines SVG overlay & wave-edit selection overlay smoothly with pinch
    if (this.syncLinesOverlay) {
      const headerWidth = this.getTrackHeaderWidth();
      const focalPixelX = headerWidth + (this.pinchFocalTime * this.touchPinchInitialZoom);
      this.syncLinesOverlay.style.transformOrigin = `${focalPixelX}px 0`;
      this.syncLinesOverlay.style.transform = `scaleX(${effectiveRatio})`;
    }
    if (this.editTracksOverlay && this.isWaveEditMode) {
      this.editTracksOverlay.style.transformOrigin = `${this.pinchCanvasFocalX}px 0`;
      this.editTracksOverlay.style.transform = `scaleX(${effectiveRatio})`;
    }

    // 3. Timeline ruler recomputes timestamps and draws cue dots in realtime (NO GPU stretching)
    if (this.rulerCanvas) {
      this.rulerCanvas.style.transform = 'none';
    }
    this.renderRuler(clampedZoom, true);
  }

  endPinch() {
    if (!this.isPinching) return;
    this.isPinching = false;

    // Reset sync lines & edit selection overlay transforms so they redraw sharply at final zoom
    if (this.syncLinesOverlay) {
      this.syncLinesOverlay.style.transform = '';
      this.syncLinesOverlay.style.transformOrigin = '';
    }
    if (this.editTracksOverlay) {
      this.editTracksOverlay.style.transform = '';
      this.editTracksOverlay.style.transformOrigin = '';
    }

    // Hide uncached tracks cue overlay
    if (this.pinchTracksOverlay) {
      this.pinchTracksOverlay.style.display = 'none';
      const ctx = this.pinchTracksOverlay.getContext('2d');
      ctx.clearRect(0, 0, this.pinchTracksOverlay.width, this.pinchTracksOverlay.height);
    }

    // Restore marker elements layer (only outside Wave Editing Mode)
    if (this.markerLayer) {
      this.markerLayer.style.display = this.isWaveEditMode ? 'none' : '';
    }

    // Reset all CSS transforms & opacities on track canvases
    const canvases = this.tracksContainer ? this.tracksContainer.querySelectorAll('.track-canvas') : [];
    canvases.forEach(c => {
      c.style.transform = '';
      c.style.transformOrigin = '';
      c.style.opacity = '';
    });
    if (this.rulerCanvas) {
      this.rulerCanvas.style.transform = '';
      this.rulerCanvas.style.transformOrigin = '';
    }

    // Execute single clean rasterization at the final zoom (renders final waveforms & clean ruler)
    if (this.pinchTargetZoom && Math.abs(this.pinchTargetZoom - this.touchPinchInitialZoom) > 0.05) {
      this.applyZoom(this.pinchTargetZoom, this.touchPinchMidX);
    } else {
      this.renderRuler(); // Clean up cue dots if zoom did not change significantly
      this.renderMarkerElements();
    }

    if (window.zoomProfiler) {
      if (window.zoomProfiler.logEvent && window.PROFILER_STEP) {
        window.zoomProfiler.logEvent(window.PROFILER_STEP.PINCH_END, {
          opType: window.PROFILER_OP ? window.PROFILER_OP.PINCH : 4,
          extraData: Math.round(this.pixelsPerSecond)
        });
      }
      window.zoomProfiler.endOp();
    }

    this.touchPinchInitialDist = null;
    this.touchPinchInitialZoom = null;
    this.touchPinchMidX = null;
    this.pinchTargetZoom = null;
  }

  ensurePinchTracksOverlay(canvasCssStartX, canvasCssWidth) {
    if (!this.pinchTracksOverlay) {
      this.pinchTracksOverlay = document.createElement('canvas');
      this.pinchTracksOverlay.id = 'pinchTracksOverlay';
      this.pinchTracksOverlay.className = 'pinch-tracks-overlay';
      if (this.timelineContent) {
        this.timelineContent.appendChild(this.pinchTracksOverlay);
      }
    }
    const headerWidth = this.getTrackHeaderWidth();
    const tracksH = this.tracksContainer ? this.tracksContainer.offsetHeight : 0;
    const tracksTop = this.tracksContainer ? this.tracksContainer.offsetTop : 0;
    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.min(32768, Math.round(canvasCssWidth * dpr));
    const targetH = Math.min(32768, Math.round(tracksH * dpr));

    if (this.pinchTracksOverlay.width !== targetW || this.pinchTracksOverlay.height !== targetH) {
      this.pinchTracksOverlay.width = targetW;
      this.pinchTracksOverlay.height = targetH;
    }
    this.pinchTracksOverlay.style.position = 'absolute';
    this.pinchTracksOverlay.style.top = `${tracksTop}px`;
    this.pinchTracksOverlay.style.left = `${headerWidth + canvasCssStartX}px`;
    this.pinchTracksOverlay.style.width = `${canvasCssWidth}px`;
    this.pinchTracksOverlay.style.height = `${tracksH}px`;
    this.pinchTracksOverlay.style.pointerEvents = 'none';
    this.pinchTracksOverlay.style.zIndex = '20';
    this.pinchTracksOverlay.style.display = 'block';

    const ctx = this.pinchTracksOverlay.getContext('2d');
    ctx.clearRect(0, 0, this.pinchTracksOverlay.width, this.pinchTracksOverlay.height);
  }

  renderPinchTracksOverlay({ zoom, timeToX, stepSec, startTick, endTick, canvasCssStartX, canvasCssWidth }) {
    const isZoomOut = this.isPinching && this.touchPinchInitialZoom && zoom < this.touchPinchInitialZoom;
    if (!isZoomOut) {
      if (this.pinchTracksOverlay) {
        this.pinchTracksOverlay.style.display = 'none';
        const ctx = this.pinchTracksOverlay.getContext('2d');
        ctx.clearRect(0, 0, this.pinchTracksOverlay.width, this.pinchTracksOverlay.height);
      }
      return;
    }

    this.ensurePinchTracksOverlay(canvasCssStartX, canvasCssWidth);

    const rows = this.tracksContainer ? this.tracksContainer.querySelectorAll('.track-row') : [];
    if (rows.length === 0) return;

    const containerRect = this.tracksContainer.getBoundingClientRect();
    const centerYs = [];
    for (let i = 0; i < rows.length; i++) {
      const rowRect = rows[i].getBoundingClientRect();
      centerYs.push((rowRect.top - containerRect.top) + (rowRect.height / 2));
    }

    const dpr = window.devicePixelRatio || 1;
    const tracksH = this.tracksContainer.offsetHeight;
    const ctx = this.pinchTracksOverlay.getContext('2d');

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, canvasCssWidth, tracksH);
    ctx.translate(-canvasCssStartX, 0);

    const effectiveRatio = zoom / this.touchPinchInitialZoom;
    const focalX = this.pinchCanvasFocalX || 0;
    const scaledCanvasLeft = canvasCssStartX + focalX * (1 - effectiveRatio);
    const scaledCanvasRight = canvasCssStartX + focalX + (canvasCssWidth - focalX) * effectiveRatio;

    ctx.fillStyle = '#38bdf8';
    ctx.shadowColor = 'rgba(56, 189, 248, 0.9)';
    ctx.shadowBlur = 5;

    for (let t = startTick; t <= endTick; t += stepSec) {
      const x = timeToX(t);
      if (x < canvasCssStartX - 10 || x > canvasCssStartX + canvasCssWidth + 10) continue;

      // Draw blue circles ONLY on portions where waveforms aren't cached
      const isUncached = !this.pinchStretchWaveform || (x < scaledCanvasLeft - 2 || x > scaledCanvasRight + 2);
      if (!isUncached) continue;

      for (let j = 0; j < centerYs.length; j++) {
        ctx.beginPath();
        ctx.arc(x, centerYs[j], 3, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    ctx.shadowBlur = 0;
    ctx.restore();
  }

  applyZoom(newZoom, originClientX = null) {
    const profiler = window.zoomProfiler;
    const STEP = window.ZOOM_STEP;
    const OP = window.ZOOM_OP;

    let autoStartedOp = false;
    if (profiler && (!profiler.activeStepStarts || profiler.activeStepStarts.size === 0)) {
      profiler.startOp(OP ? OP.ZOOM_IN : 1);
      autoStartedOp = true;
    }

    if (profiler && STEP) profiler.startStep(STEP.COMPUTE_BOUNDS);
    this.maxZoom = this.computeProjectMaxZoom();
    this.minZoom = this.computeProjectMinZoom();

    const clampedZoom = Math.max(this.minZoom, Math.min(this.maxZoom, newZoom));
    if (clampedZoom === this.pixelsPerSecond) {
      if (profiler && STEP) profiler.endStep(STEP.COMPUTE_BOUNDS);
      if (autoStartedOp && profiler) profiler.endOp();
      return;
    }
    if (profiler && STEP) profiler.endStep(STEP.COMPUTE_BOUNDS);

    if (profiler && STEP) profiler.startStep(STEP.CALC_FOCAL_ANCHOR);
    const headerWidth = this.getTrackHeaderWidth();
    const clientWidth = this.timelineScrollArea.clientWidth;
    const visibleWaveW = Math.max(10, clientWidth - headerWidth);

    let focalTime;
    let anchorScreenX;

    if (originClientX !== null) {
      const rect = this.timelineScrollArea.getBoundingClientRect();
      const originX = originClientX - rect.left;

      if (originX <= headerWidth) {
        // Pointer is over the left sticky track headers or margin.
        // Pin the focal point strictly to Time 0:00 at the left bound of the waveform lane.
        focalTime = 0;
        anchorScreenX = headerWidth;
      } else {
        // Pointer is over the waveform timeline.
        focalTime = Math.max(0, (this.scrollLeft + originX - headerWidth) / this.pixelsPerSecond);
        anchorScreenX = originX;
      }
    } else {
      // Zoom via button or shortcut.
      // If the timeline is at the left bound (scrollLeft <= 2) or the project fits within the visible wave area:
      // anchor at Time 0:00 so the project start never expands/scrolls into or behind the track headers.
      if (this.scrollLeft <= 2) {
        focalTime = 0;
        anchorScreenX = headerWidth;
      } else {
        // Anchor to the visual center of the visible waveform lane
        anchorScreenX = headerWidth + (visibleWaveW / 2);
        focalTime = Math.max(0, (this.scrollLeft + anchorScreenX - headerWidth) / this.pixelsPerSecond);
      }
    }
    if (profiler && STEP) profiler.endStep(STEP.CALC_FOCAL_ANCHOR);

    if (profiler && STEP) profiler.startStep(STEP.UPDATE_DIMENSIONS);
    this.pixelsPerSecond = clampedZoom;
    this.state.setZoom(this.pixelsPerSecond);
    this.updateTimelineDimensions();
    if (profiler && STEP) profiler.endStep(STEP.UPDATE_DIMENSIONS);

    if (profiler && STEP) profiler.startStep(STEP.DOM_SCROLL_UPDATE);
    const targetScrollLeft = (focalTime * this.pixelsPerSecond) + headerWidth - anchorScreenX;
    this.timelineScrollArea.scrollLeft = Math.max(0, targetScrollLeft);
    this.scrollLeft = this.timelineScrollArea.scrollLeft;
    if (profiler && STEP) profiler.endStep(STEP.DOM_SCROLL_UPDATE);

    if (profiler && STEP) profiler.startStep(STEP.UPDATE_VIEWPORT_WIN);
    this.updateViewportWindow();
    if (profiler && STEP) profiler.endStep(STEP.UPDATE_VIEWPORT_WIN);

    if (profiler && STEP) profiler.startStep(STEP.RENDER_RULER_TOTAL);
    this.renderRuler();
    if (profiler && STEP) profiler.endStep(STEP.RENDER_RULER_TOTAL);

    if (profiler && STEP) profiler.startStep(STEP.RENDER_WAVEFORMS_TOTAL);
    this.renderWaveforms();
    if (profiler && STEP) profiler.endStep(STEP.RENDER_WAVEFORMS_TOTAL);

    if (profiler && STEP) profiler.startStep(STEP.UPDATE_PLAYHEAD);
    this.updatePlayheadPosition();
    this.renderMarkerElements();
    if (profiler && STEP) profiler.endStep(STEP.UPDATE_PLAYHEAD);

    if (autoStartedOp && profiler) {
      profiler.endOp();
    }
  }

  checkAutoScroll(time) {
    if (!this.followPlayhead || !this.audio.isPlaying || this.isMiddlePanning) return;

    const headerWidth = this.getTrackHeaderWidth();
    const playheadX = headerWidth + (time * this.pixelsPerSecond);
    const viewLeft = this.scrollLeft;
    const viewWidth = this.timelineScrollArea.clientWidth;
    const viewRight = viewLeft + viewWidth;

    if (playheadX > viewRight - 80) {
      this.timelineScrollArea.scrollLeft = Math.max(0, playheadX - 120);
    } else if (playheadX < viewLeft + headerWidth) {
      this.timelineScrollArea.scrollLeft = Math.max(0, playheadX - headerWidth - 40);
    }
  }

  scrollToStart() {
    if (!this.timelineScrollArea) return;
    this.timelineScrollArea.scrollLeft = 0;
    this.scrollLeft = 0;
    this.updateViewportWindow();
    this.renderRuler();
    this.renderWaveforms();
    this.updatePlayheadPosition();
  }

  scrollToTime(time) {
    if (!this.timelineScrollArea) return;
    const headerWidth = this.getTrackHeaderWidth();
    const playheadX = headerWidth + (time * this.pixelsPerSecond);
    const viewWidth = this.timelineScrollArea.clientWidth;
    if (playheadX > viewWidth - 80 || playheadX < headerWidth + 40) {
      this.timelineScrollArea.scrollLeft = Math.max(0, playheadX - (viewWidth / 2));
      this.scrollLeft = this.timelineScrollArea.scrollLeft;
      this.updateViewportWindow();
      this.renderRuler();
      this.renderWaveforms();
    }
  }

  scrollToMarker(time) {
    if (!this.timelineScrollArea) return;
    const markerCanvasX = time * this.pixelsPerSecond;
    // Lead pixels: enough margin before the marker pin so that the entire tag label shows
    const leadPaddingPixels = 90;
    const targetScrollLeft = Math.max(0, markerCanvasX - leadPaddingPixels);
    this.timelineScrollArea.scrollLeft = targetScrollLeft;
    this.scrollLeft = targetScrollLeft;
    this.updateViewportWindow();
    this.renderRuler();
    this.renderWaveforms();
    this.updatePlayheadPosition();
  }

  renderRuler(overrideZoom = null, isPinching = false) {
    if (!this.rulerCanvas) return;

    const zoom = overrideZoom || this.pixelsPerSecond;
    const profiler = window.zoomProfiler;
    const STEP = window.ZOOM_STEP;

    const win = this.activeWindow || this.getViewportWindow();
    const dpr = window.devicePixelRatio || 1;
    const canvasCssWidth = win ? win.width : this.timelineWidth;
    const canvasCssStartX = win ? win.startX : 0;
    const height = this.getRulerHeight();

    const maxDim = 32768;
    const targetW = Math.min(maxDim, Math.round(canvasCssWidth * dpr));
    const targetH = Math.min(maxDim, Math.round(height * dpr));

    // Do NOT resize canvas backing store during pinch to prevent Metal texture stalls
    if (!isPinching) {
      if (profiler && STEP) profiler.startStep(STEP.RULER_CANVAS_RESIZE, 255, targetW);
      if (this.rulerCanvas.width !== targetW || this.rulerCanvas.height !== targetH) {
        this.rulerCanvas.width = targetW;
        this.rulerCanvas.height = targetH;
      }

      this.rulerCanvas.style.width = `${canvasCssWidth}px`;
      this.rulerCanvas.style.height = `${height}px`;
      this.rulerCanvas.style.left = `${canvasCssStartX}px`;
      if (profiler && STEP) profiler.endStep(STEP.RULER_CANVAS_RESIZE, 255, targetW);
    }

    if (profiler && STEP) profiler.startStep(STEP.RULER_CANVAS_PAINT);
    const ctx = this.rulerCanvas.getContext('2d');
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, canvasCssWidth, height);

    // Ruler Background
    ctx.fillStyle = 'rgba(14, 18, 26, 0.98)';
    ctx.fillRect(0, 0, canvasCssWidth, height);

    if (win) {
      ctx.translate(-canvasCssStartX, 0);
    }

    if (this.isWaveEditMode) {
      this.renderWaveEditRuler({
        ctx,
        zoom,
        isPinching,
        win,
        canvasCssStartX,
        canvasCssWidth,
        height
      });
      ctx.restore();
      if (profiler && STEP) profiler.endStep(STEP.RULER_CANVAS_PAINT);
      if (this.pinchTracksOverlay) {
        this.pinchTracksOverlay.style.display = 'none';
      }
      return;
    }

    // Bottom border line
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(canvasCssStartX, height - 0.5);
    ctx.lineTo(canvasCssStartX + canvasCssWidth, height - 0.5);
    ctx.stroke();

    // Adaptive Step Interval Ladder:
    // Ensures ticks always maintain between ~70px and 160px gap across all zoom levels
    const TIME_INTERVALS = [
      0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, // seconds
      60, 120, 300, 600, 900, 1800, 3600       // 1m, 2m, 5m, 10m, 15m, 30m, 1h
    ];
    const minPixelGap = 80;
    const minTimeGap = minPixelGap / zoom;
    let stepSec = TIME_INTERVALS.find(intv => intv >= minTimeGap) || 3600;

    let startSec, endSec, timeToX;

    if (isPinching && this.isPinching) {
      // Anchored strictly to pinch focal point in realtime
      const headerWidth = this.getTrackHeaderWidth();
      const focalScreenX = this.pinchAnchorScreenX;
      const focalTime = this.pinchFocalTime;
      const focalTimelineX = (focalScreenX - headerWidth) + this.scrollLeft;

      timeToX = (t) => focalTimelineX + ((t - focalTime) * zoom);
      startSec = Math.max(0, focalTime - ((focalTimelineX - canvasCssStartX) / zoom));
      endSec = focalTime + ((canvasCssWidth - (focalTimelineX - canvasCssStartX)) / zoom);
    } else {
      const totalSeconds = this.timelineWidth / zoom;
      startSec = win ? win.startSec : 0;
      endSec = win ? win.endSec : totalSeconds;
      timeToX = (t) => t * zoom;
    }

    const startTick = Math.max(0, Math.floor(startSec / stepSec) * stepSec);
    const endTick = Math.ceil(endSec / stepSec) * stepSec;

    ctx.font = '9px "JetBrains Mono", monospace';
    ctx.fillStyle = '#94a3b8';
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.15)';

    for (let t = startTick; t <= endTick; t += stepSec) {
      const x = timeToX(t);
      if (x < canvasCssStartX - 10 || x > canvasCssStartX + canvasCssWidth + 10) continue;

      const isMajor = Math.abs(t % (stepSec * 5)) < 0.001 || t === 0 || stepSec >= 300;

      ctx.beginPath();
      ctx.moveTo(x, height);
      ctx.lineTo(x, isMajor ? height - 10 : height - 5);
      ctx.stroke();

      // Format time label adaptively:
      let timeLabel = '';
      if (stepSec >= 3600) {
        const hrs = Math.floor(t / 3600);
        const mins = Math.floor((t % 3600) / 60);
        timeLabel = `${hrs}h${mins > 0 ? ` ${mins}m` : ''}`;
      } else if (stepSec >= 60) {
        const mins = Math.floor(t / 60);
        const secs = Math.floor(t % 60);
        timeLabel = secs === 0 ? `${mins}m` : `${mins}:${secs.toString().padStart(2, '0')}`;
      } else if (stepSec >= 1) {
        const mins = Math.floor(t / 60);
        const secs = Math.floor(t % 60);
        timeLabel = `${mins}:${secs.toString().padStart(2, '0')}`;
      } else {
        const mins = Math.floor(t / 60);
        const secs = Math.floor(t % 60);
        const millis = Math.floor((t % 1) * 10);
        timeLabel = `${mins}:${secs.toString().padStart(2, '0')}.${millis}`;
      }

      ctx.fillText(timeLabel, x + 3, 12);

      // Visual cue dots only on the time ruler at the top during pinch
      if (isPinching) {
        ctx.beginPath();
        ctx.arc(x, height - 13, 3, 0, Math.PI * 2);
        ctx.fillStyle = '#38bdf8';
        ctx.shadowColor = 'rgba(56, 189, 248, 0.9)';
        ctx.shadowBlur = 5;
        ctx.fill();
        ctx.shadowBlur = 0;
      }
    }

    // Simplified marker indicators on ruler during pinch mode:
    // A circle (slightly larger than scroll indicator) with a thin line pointing down,
    // both colored the same color as the marker.
    if (isPinching && this.state.markers && this.state.markers.length > 0) {
      const markerRadius = 4.5;
      const circleY = height - 13;

      this.state.markers.forEach(marker => {
        const mx = timeToX(marker.time);
        if (mx < canvasCssStartX - 15 || mx > canvasCssStartX + canvasCssWidth + 15) return;

        const markerColor = marker.color || '#38bdf8';

        // Thin line pointing down to the bottom of the ruler bar
        ctx.beginPath();
        ctx.strokeStyle = markerColor;
        ctx.lineWidth = 1;
        ctx.moveTo(mx, circleY);
        ctx.lineTo(mx, height);
        ctx.stroke();

        // Circle colored the same color as the marker
        ctx.beginPath();
        ctx.arc(mx, circleY, markerRadius, 0, Math.PI * 2);
        ctx.fillStyle = markerColor;
        ctx.shadowColor = markerColor;
        ctx.shadowBlur = 4;
        ctx.fill();
        ctx.shadowBlur = 0;
      });
    }

    ctx.restore();
    if (profiler && STEP) profiler.endStep(STEP.RULER_CANVAS_PAINT);

    // Render blue circles on uncached portions of tracks during pinch-to-zoom-out
    if (isPinching && this.isPinching) {
      this.renderPinchTracksOverlay({
        zoom,
        timeToX,
        stepSec,
        startTick,
        endTick,
        canvasCssStartX,
        canvasCssWidth
      });
    } else if (this.pinchTracksOverlay) {
      this.pinchTracksOverlay.style.display = 'none';
      const pctx = this.pinchTracksOverlay.getContext('2d');
      pctx.clearRect(0, 0, this.pinchTracksOverlay.width, this.pinchTracksOverlay.height);
    }
  }

  renderMarkerElements() {
    if (!this.markerLayer || this.isPinching) return;
    if (this.isWaveEditMode) {
      this.markerLayer.innerHTML = '';
      this.markerLayer.style.display = 'none';
      this.updateMarkerPillBar();
      return;
    }
    this.markerLayer.style.display = '';
    this.markerLayer.innerHTML = '';

    const markers = this.state.markers;
    markers.forEach((marker) => {
      const markerX = (marker.time * this.pixelsPerSecond);

      const el = document.createElement('div');
      el.className = 'marker-flag';
      el.dataset.id = marker.id;
      el.style.left = `${markerX}px`;
      el.style.borderColor = marker.color;

      if (markerX < 60) {
        el.classList.add('marker-align-left');
      } else if (markerX > this.timelineWidth - 120) {
        el.classList.add('marker-align-right');
      } else {
        el.classList.add('marker-align-center');
      }

      const mins = Math.floor(marker.time / 60);
      const secs = (marker.time % 60).toFixed(1).padStart(4, '0');

      el.innerHTML = `
        <div class="marker-tag" style="background: ${marker.color}22; border-color: ${marker.color}">
          <span class="marker-dot" style="background: ${marker.color}"></span>
          <span class="marker-name">${this.escapeHtml(marker.name)}</span>
          <span class="marker-time">${mins}:${secs}</span>
          <button class="marker-del-btn" title="Delete Marker" data-del="${marker.id}">&times;</button>
        </div>
        <div class="marker-guide-line" style="border-color: ${marker.color}55"></div>
      `;

      el.addEventListener('click', (e) => {
        if (this.isRecordingLocked()) return;
        if (e.target.closest('.marker-del-btn')) {
          e.stopPropagation();
          const delId = e.target.closest('.marker-del-btn').dataset.del;
          if (confirm(`Delete marker "${marker.name}"?`)) {
            this.state.deleteMarker(delId);
          }
          return;
        }

        this.audio.seek(marker.time);
        this.scrollToMarker(marker.time);
      });

      const tag = el.querySelector('.marker-tag');
      tag.addEventListener('dblclick', (e) => {
        if (this.isRecordingLocked()) return;
        e.stopPropagation();
        const newName = prompt('Rename marker:', marker.name);
        if (newName !== null) {
          this.state.updateMarker(marker.id, { name: newName });
        }
      });

      tag.addEventListener('mousedown', (e) => {
        if (this.isRecordingLocked()) return;
        if (e.target.closest('.marker-del-btn')) return;
        e.stopPropagation();

        this.draggingMarkerId = marker.id;
        const startClientX = e.clientX;
        const originalTime = marker.time;

        const onMouseMove = (moveEvent) => {
          if (this.draggingMarkerId !== marker.id) return;
          const deltaX = moveEvent.clientX - startClientX;
          const newTime = Math.max(0, originalTime + (deltaX / this.pixelsPerSecond));
          const currentX = newTime * this.pixelsPerSecond;
          el.style.left = `${currentX}px`;
          el.classList.toggle('marker-align-left', currentX < 60);
          el.classList.toggle('marker-align-right', currentX > this.timelineWidth - 120);
          el.classList.toggle('marker-align-center', currentX >= 60 && currentX <= this.timelineWidth - 120);
          this.state.updateMarker(marker.id, { time: newTime });
        };

        const onMouseUp = () => {
          this.draggingMarkerId = null;
          window.removeEventListener('mousemove', onMouseMove);
          window.removeEventListener('mouseup', onMouseUp);
        };

        window.addEventListener('mousemove', onMouseMove);
        window.addEventListener('mouseup', onMouseUp);
      });

      this.markerLayer.appendChild(el);
    });

    this.updateMarkerPillBar();
  }

  updateMarkerPillBar() {
    const navBar = document.querySelector('.marker-nav-bar');
    const pillContainer = document.getElementById('markerPillList');
    const markers = this.state.markers;

    if (!markers || markers.length === 0) {
      if (navBar) navBar.classList.add('hidden');
      if (pillContainer) pillContainer.innerHTML = '';
      return;
    }

    if (navBar) navBar.classList.remove('hidden');
    if (!pillContainer) return;

    pillContainer.innerHTML = '';

    markers.forEach(m => {
      const pill = document.createElement('button');
      pill.className = 'marker-pill';
      const mins = Math.floor(m.time / 60);
      const secs = Math.floor(m.time % 60).toString().padStart(2, '0');
      
      pill.innerHTML = `
        <span class="pill-dot" style="background:${m.color}"></span>
        <span class="pill-title">${this.escapeHtml(m.name)}</span>
        <span class="pill-time">${mins}:${secs}</span>
      `;

      pill.addEventListener('click', () => {
        if (this.isRecordingLocked()) return;
        this.audio.seek(m.time);
        this.scrollToMarker(m.time);
      });

      pillContainer.appendChild(pill);
    });
  }

  /**
   * Render all track rows, sidebar cells (desktop controls + mobile handles), and wave canvases
   */
  render() {
    if (!this.tracksContainer) return;

    this.updateTimelineDimensions();
    this.tracksContainer.innerHTML = '';

    const tracks = this.state.project?.tracks || [];
    const hasAnySolo = this.state.tracksState.some(s => s && s.solo);
    const selectedIdx = this.state.selectedTrackIndex;
    const trackHeight = this.getTrackHeight();

    tracks.forEach((t, index) => {
      const trackState = this.state.tracksState[index] || { volume: 1.0, mute: false, solo: false };
      const loadedTrack = this.audio.tracks[index];
      const color = t.color || '#00f2fe';
      const offset = Number(t.offset) || 0;
      const isSelected = index === selectedIdx;
      const isEditSelected = this.editSelectedTracks.has(index);

      const isDimmed = this.isWaveEditMode
        ? false
        : (hasAnySolo ? !trackState.solo : trackState.mute);

      const row = document.createElement('div');
      const editRowClass = this.isWaveEditMode
        ? (isEditSelected ? 'edit-track-selected' : 'edit-track-excluded')
        : '';
      row.className = `track-row ${isDimmed ? 'track-dimmed' : ''} ${!this.isWaveEditMode && isSelected ? 'track-selected' : ''} ${editRowClass}`.trim();
      row.dataset.index = index;

      // Mobile Swipe-Right Revealed Delete Button (tucked on the left at x=0, revealed when sliding track right at t=0)
      const mobileDeleteBtn = document.createElement('button');
      mobileDeleteBtn.type = 'button';
      mobileDeleteBtn.className = 'track-mobile-delete-btn';
      mobileDeleteBtn.dataset.index = index;
      mobileDeleteBtn.tabIndex = -1;
      mobileDeleteBtn.title = `Delete ${t.name || `Track ${index + 1}`}`;
      mobileDeleteBtn.setAttribute('aria-label', `Delete ${t.name || `Track ${index + 1}`}`);
      mobileDeleteBtn.innerHTML = `
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="3 6 5 6 21 6"></polyline>
          <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path>
          <path d="M10 11v6"></path>
          <path d="M14 11v6"></path>
          <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path>
        </svg>
      `;
      row.appendChild(mobileDeleteBtn);

      // Handle track selection when row is clicked
      row.addEventListener('click', (e) => {
        if (this.isWaveEditMode) {
          return;
        }
        if (row._suppressClickUntil && performance.now() < row._suppressClickUntil) {
          e.stopPropagation();
          return;
        }
        if (this.swipedOpenTrackIndex !== null && !e.target.closest('.track-mobile-delete-btn')) {
          this.closeAllMobileDeleteRows();
          return;
        }
        if (this.state.selectedTrackIndex !== index) {
          this.state.selectTrack(index);
        }
      });

      // Sticky Sidebar Cell (contains Desktop Header AND Mobile Handle - toggled via CSS)
      const sidebarCell = document.createElement('div');
      sidebarCell.className = 'track-sidebar-cell';
      sidebarCell.style.borderLeft = `4px solid ${color}`;
      if (this.isWaveEditMode) {
        sidebarCell.setAttribute('role', 'checkbox');
        sidebarCell.setAttribute('aria-checked', isEditSelected ? 'true' : 'false');
        sidebarCell.setAttribute('aria-label', `Include ${t.name || `Track ${index + 1}`} in waveform edit selection`);
        sidebarCell.tabIndex = 0;
        sidebarCell.title = `Click to ${isEditSelected ? 'exclude' : 'include'} ${t.name || `Track ${index + 1}`} in edit selection`;
        sidebarCell.addEventListener('keydown', (ke) => {
          if (!this.isWaveEditMode) return;
          if (ke.key === ' ' || ke.key === 'Enter') {
            ke.preventDefault();
            this.toggleEditTrackSelection(index);
          }
        });
      }

      // In Wave Editing Mode: clicking sidebar cell (desktop header or mobile jewel) toggles track in edit selection.
      // In Play Mode (mobile only): first click selects track; when already selected, next click toggles mute.
      sidebarCell.addEventListener('click', (e) => {
        if (this.isWaveEditMode) {
          e.stopPropagation();
          this.toggleEditTrackSelection(index);
          return;
        }
        if (this.isMobile()) {
          e.stopPropagation();
          if (row._suppressClickUntil && performance.now() < row._suppressClickUntil) {
            return;
          }
          if (this.swipedOpenTrackIndex !== null) {
            this.closeAllMobileDeleteRows();
            return;
          }
          if (this.state.selectedTrackIndex === index) {
            this.state.toggleTrackMute(index);
          } else {
            this.state.selectTrack(index);
          }
        }
      });

      const offsetStr = this.formatTrackOffset(offset);

      // Determine initial status text
      let statusText = 'Loading...';
      let isChunkLoading = false;
      if (loadedTrack?.chunks && loadedTrack.chunks.length > 0) {
        const total = loadedTrack.chunks.length;
        const decoded = loadedTrack.chunks.filter(c => c.status === 'decoded').length;
        if (decoded === total) {
          statusText = `${loadedTrack.duration.toFixed(1)}s`;
        } else {
          const decodedSec = Math.min(loadedTrack.duration, decoded * 20);
          statusText = `${Math.round(decodedSec)}s / ${Math.round(loadedTrack.duration)}s`;
          isChunkLoading = loadedTrack.chunks.some(c => c.status === 'loading');
        }
      } else if (loadedTrack?.buffer) {
        statusText = `${loadedTrack.duration.toFixed(1)}s`;
      }

      const checkSvgDesktop = `
        <svg class="jewel-check-svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#04111d" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12"></polyline>
        </svg>
      `;
      const checkSvgMobile = `
        <svg class="jewel-check-svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="#04111d" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12"></polyline>
        </svg>
      `;

      // 1. Desktop Track Header content
      const desktopHeader = document.createElement('div');
      desktopHeader.className = 'desktop-track-header';
      desktopHeader.innerHTML = `
        <div class="track-info">
          <div class="track-title-row">
            <span class="track-name" title="${this.escapeHtml(t.name)}">${this.escapeHtml(t.name)}</span>
            <span class="track-offset-badge" title="Start Offset from t0">${offsetStr}</span>
          </div>
          <div class="track-sub-info">
            <span class="track-status ${isChunkLoading ? 'loading-pulse' : ''}" id="track_status_${index}">${statusText}</span>
            <span class="track-vu-meter" id="vu_${index}">
              <span class="vu-led"></span>
              <span class="vu-led"></span>
              <span class="vu-led"></span>
              <span class="vu-led"></span>
              <span class="vu-led"></span>
            </span>
          </div>
        </div>
        <div class="track-edit-jewel-wrap" aria-hidden="true">
          <span class="track-edit-jewel ${isEditSelected ? 'is-selected' : 'is-excluded'}" style="background: ${color}; color: ${color};">
            ${checkSvgDesktop}
          </span>
        </div>
        <div class="track-controls">
          <div class="btn-group">
            <button type="button" class="btn-ctrl btn-mute ${trackState.mute ? 'active' : ''}" data-action="mute" data-index="${index}" title="Mute Track (M)">M</button>
            <button type="button" class="btn-ctrl btn-solo ${trackState.solo ? 'active' : ''}" data-action="solo" data-index="${index}" title="Solo Track (S)">S</button>
            <button type="button" class="btn-ctrl btn-delete-track" data-action="delete" data-index="${index}" title="Delete Track" aria-label="Delete ${this.escapeHtml(t.name)}">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path>
                <path d="M10 11v6"></path>
                <path d="M14 11v6"></path>
                <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path>
              </svg>
            </button>
          </div>
          <div class="fader-group">
            <input type="range" class="track-vol-slider" min="0" max="1.5" step="0.01" value="${trackState.volume}" data-index="${index}" title="Volume: ${Math.round(trackState.volume * 100)}%">
            <span class="vol-label">${this.formatGainDb(trackState.volume)}</span>
          </div>
        </div>
      `;

      // 2. Mobile Track Handle content
      const mobileHandle = document.createElement('div');
      mobileHandle.className = 'mobile-track-handle';
      mobileHandle.innerHTML = `
        <span class="track-handle-dot ${trackState.mute ? 'muted' : ''} ${isEditSelected ? 'is-edit-selected' : 'is-edit-excluded'}" style="background: ${color}; color: ${color};" title="Track ${index + 1}: ${trackState.mute ? 'Muted' : 'Active'}">${checkSvgMobile}</span>
        <span class="track-handle-num">${index + 1}</span>
      `;

      sidebarCell.appendChild(desktopHeader);
      sidebarCell.appendChild(mobileHandle);
      row.appendChild(sidebarCell);

      // Right Track Waveform Canvas Lane
      const lane = document.createElement('div');
      lane.className = 'track-lane';

      const canvas = document.createElement('canvas');
      canvas.className = 'track-canvas';
      canvas.dataset.index = index;
      lane.appendChild(canvas);

      row.appendChild(lane);
      this.attachMobileRowSwipeGesture(row, index);
      this.tracksContainer.appendChild(row);
    });

    this.bindTrackControlEvents();
    this.renderWaveforms();
    this.renderRuler();
    this.renderMarkerElements();
    this.updatePlayheadPosition();
    this.updateInspectorPane();
  }

  setRowSwipeOffset(rowEl, px, isDragging) {
    if (!rowEl) return;
    const revealW = 44;
    const clamped = Math.max(0, px);
    const progress = Math.min(1, clamped / revealW);
    rowEl.style.setProperty('--swipe-x', `${clamped.toFixed(1)}px`);
    rowEl.style.setProperty('--swipe-progress', progress.toFixed(3));
    rowEl.classList.toggle('swipe-dragging', Boolean(isDragging));
    const isOpen = !isDragging && clamped >= revealW - 0.5;
    rowEl.classList.toggle('swipe-delete-open', isOpen);
    const btn = rowEl.querySelector('.track-mobile-delete-btn');
    if (btn) btn.tabIndex = isOpen ? 0 : -1;
  }

  openMobileDeleteRow(trackIndex) {
    if (!this.tracksContainer) return;
    this.tracksContainer.querySelectorAll('.track-row').forEach(r => {
      const rIdx = parseInt(r.dataset.index, 10);
      if (rIdx === trackIndex) {
        this.setRowSwipeOffset(r, 44, false);
      } else {
        this.setRowSwipeOffset(r, 0, false);
      }
    });
    this.swipedOpenTrackIndex = trackIndex;
  }

  closeAllMobileDeleteRows() {
    if (this.tracksContainer) {
      this.tracksContainer.querySelectorAll('.track-row').forEach(r => {
        this.setRowSwipeOffset(r, 0, false);
      });
    }
    this.swipedOpenTrackIndex = null;
  }

  attachMobileRowSwipeGesture(row, index) {
    const revealW = 44;
    let startX = 0;
    let startY = 0;
    let startScrollLeft = 0;
    let wasOpen = false;
    let baseOffset = 0;
    let currentOffset = 0;
    let gestureMode = null; // null | 'swipe' | 'native'
    let active = false;

    const beginGesture = (clientX, clientY) => {
      if (!this.isMobile() || this.isWaveEditMode || this.isPinching || (this.audio && this.audio.isRecording)) return false;
      if (this.swipedOpenTrackIndex !== null && this.swipedOpenTrackIndex !== index) {
        this.closeAllMobileDeleteRows();
      }
      startX = clientX;
      startY = clientY;
      startScrollLeft = this.timelineScrollArea ? this.timelineScrollArea.scrollLeft : 0;
      wasOpen = (this.swipedOpenTrackIndex === index);
      baseOffset = wasOpen ? revealW : 0;
      currentOffset = baseOffset;
      gestureMode = null;
      active = true;
      return true;
    };

    const moveGesture = (clientX, clientY, preventDefaultFn) => {
      if (!active || !this.isMobile() || this.isPinching) return;
      const dx = clientX - startX;
      const dy = clientY - startY;

      if (gestureMode === null) {
        if (Math.hypot(dx, dy) < 7) return;
        if (Math.abs(dy) >= Math.abs(dx)) {
          gestureMode = 'native';
          return;
        }
        const curScrollLeft = this.timelineScrollArea ? this.timelineScrollArea.scrollLeft : 0;
        if (wasOpen) {
          gestureMode = 'swipe';
        } else if (dx > 0 && startScrollLeft <= 2 && curScrollLeft <= 2) {
          // Parked at the beginning of the timeline (t=0) and sliding track to the right!
          gestureMode = 'swipe';
        } else {
          gestureMode = 'native';
          return;
        }
      }

      if (gestureMode === 'swipe') {
        if (preventDefaultFn) preventDefaultFn();
        const raw = baseOffset + dx;
        const damped = raw <= revealW ? Math.max(0, raw) : revealW + (raw - revealW) * 0.22;
        currentOffset = damped;
        this.setRowSwipeOffset(row, damped, true);
      }
    };

    const endGesture = () => {
      if (!active) return;
      active = false;
      if (gestureMode === 'swipe') {
        row._suppressClickUntil = performance.now() + 260;
        const shouldOpen = wasOpen ? (currentOffset > revealW * 0.65) : (currentOffset >= revealW * 0.45);
        if (shouldOpen) {
          this.openMobileDeleteRow(index);
        } else {
          this.closeAllMobileDeleteRows();
        }
      }
      gestureMode = null;
    };

    row.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1 || (e.target && e.target.closest && e.target.closest('.track-mobile-delete-btn'))) return;
      beginGesture(e.touches[0].clientX, e.touches[0].clientY);
    }, { passive: true });

    row.addEventListener('touchmove', (e) => {
      if (!active || e.touches.length !== 1) {
        if (active) {
          active = false;
          if (gestureMode === 'swipe') this.closeAllMobileDeleteRows();
        }
        return;
      }
      moveGesture(e.touches[0].clientX, e.touches[0].clientY, () => {
        if (e.cancelable) e.preventDefault();
      });
    }, { passive: false });

    row.addEventListener('touchend', endGesture);
    row.addEventListener('touchcancel', () => {
      if (active) {
        active = false;
        this.closeAllMobileDeleteRows();
        gestureMode = null;
      }
    });

    // Also support mouse drag when testing mobile viewport width (<= 768px) on desktop
    row.addEventListener('mousedown', (e) => {
      if (!this.isMobile() || e.button !== 0 || e.target.closest('.track-mobile-delete-btn') || e.target.closest('.track-vol-slider')) return;
      if (!beginGesture(e.clientX, e.clientY)) return;
      const onMouseMove = (me) => moveGesture(me.clientX, me.clientY, () => me.preventDefault());
      const onMouseUp = () => {
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
        endGesture();
      };
      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    });
  }

  requestDeleteTrack(trackIndex) {
    if (typeof this.onRequestDeleteTrack === 'function') {
      this.onRequestDeleteTrack(trackIndex);
    }
  }

  bindTrackControlEvents() {
    this.tracksContainer.querySelectorAll('.btn-mute').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.dataset.index, 10);
        this.state.toggleTrackMute(idx);
      });
    });

    this.tracksContainer.querySelectorAll('.btn-solo').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.dataset.index, 10);
        this.state.toggleTrackSolo(idx);
      });
    });

    this.tracksContainer.querySelectorAll('.btn-delete-track, .track-mobile-delete-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.dataset.index, 10);
        this.requestDeleteTrack(idx);
      });
    });

    this.tracksContainer.querySelectorAll('.track-vol-slider').forEach(slider => {
      ['mousedown', 'pointerdown', 'touchstart', 'click'].forEach(evt => {
        slider.addEventListener(evt, (e) => e.stopPropagation());
      });

      slider.addEventListener('input', (e) => {
        const idx = parseInt(slider.dataset.index, 10);
        const val = parseFloat(slider.value);
        this.state.setTrackVolume(idx, val);
        const label = slider.parentElement.querySelector('.vol-label');
        if (label) label.textContent = this.formatGainDb(val);
      });
    });
  }

  updateTrackControlStates() {
    if (!this.tracksContainer) return;
    const hasAnySolo = this.state.tracksState.some(s => s && s.solo);

    this.tracksContainer.querySelectorAll('.track-row').forEach(row => {
      const idx = parseInt(row.dataset.index, 10);
      const trackState = this.state.tracksState[idx] || { volume: 1.0, mute: false, solo: false };
      const isDimmed = hasAnySolo ? !trackState.solo : trackState.mute;

      row.classList.toggle('track-dimmed', isDimmed);

      const btnMute = row.querySelector('.btn-mute');
      if (btnMute) btnMute.classList.toggle('active', trackState.mute);

      const btnSolo = row.querySelector('.btn-solo');
      if (btnSolo) btnSolo.classList.toggle('active', trackState.solo);

      const handleDot = row.querySelector('.track-handle-dot');
      if (handleDot) handleDot.classList.toggle('muted', trackState.mute);
    });
  }

  renderWaveforms() {
    if (!this.tracksContainer) return;

    const win = this.getViewportWindow();
    this.activeWindow = win;

    const canvases = this.tracksContainer.querySelectorAll('.track-canvas');
    const hasAnySolo = this.state.tracksState.some(s => s && s.solo);
    const selectedIdx = this.state.selectedTrackIndex;
    const trackHeight = this.getTrackHeight();

    canvases.forEach(canvas => {
      const idx = parseInt(canvas.dataset.index, 10);
      const loadedTrack = this.audio.tracks[idx];
      const trackState = this.state.tracksState[idx] || { volume: 1.0, mute: false, solo: false };
      const isEditSel = this.editSelectedTracks.has(idx);
      const isDimmed = this.isWaveEditMode ? !isEditSel : (hasAnySolo ? !trackState.solo : trackState.mute);
      const isSelected = this.isWaveEditMode ? isEditSel : (idx === selectedIdx);

      this.waveforms.renderTrackCanvas(
        canvas,
        loadedTrack,
        this.pixelsPerSecond,
        this.timelineWidth,
        trackHeight,
        {
          isMuted: this.isWaveEditMode ? false : trackState.mute,
          isSoloed: this.isWaveEditMode ? false : trackState.solo,
          isDimmed,
          isSelected,
          window: win
        }
      );
    });
    this.renderSyncLines();
    this.renderEditTracksOverlay();
  }

  renderWaveformForTrack(trackIndex) {
    if (!this.tracksContainer) return;
    const canvas = this.tracksContainer.querySelector(`.track-canvas[data-index="${trackIndex}"]`);
    if (!canvas) return;

    const win = this.activeWindow || this.getViewportWindow();
    const loadedTrack = this.audio.tracks[trackIndex];
    const trackState = this.state.tracksState[trackIndex] || { volume: 1.0, mute: false, solo: false };
    const hasAnySolo = this.state.tracksState.some(s => s && s.solo);
    const isEditSel = this.editSelectedTracks.has(trackIndex);
    const isDimmed = this.isWaveEditMode ? !isEditSel : (hasAnySolo ? !trackState.solo : trackState.mute);
    const isSelected = this.isWaveEditMode ? isEditSel : (trackIndex === this.state.selectedTrackIndex);
    const trackHeight = this.getTrackHeight();

    this.waveforms.renderTrackCanvas(
      canvas,
      loadedTrack,
      this.pixelsPerSecond,
      this.timelineWidth,
      trackHeight,
      {
        isMuted: this.isWaveEditMode ? false : trackState.mute,
        isSoloed: this.isWaveEditMode ? false : trackState.solo,
        isDimmed,
        isSelected,
        window: win
      }
    );
    this.renderSyncLines();
    this.renderEditTracksOverlay();
  }

  // =========================================================================
  // WAVE EDITING MODE (v99) — 2-Lane Ruler, From->To Crosshair, Track Jewels
  // =========================================================================

  setWaveEditMode(enabled, initialSelectedTrackIndex = null) {
    const next = Boolean(enabled);
    this.isWaveEditMode = next;
    this.editActionsLocked = false;
    this.closeAllMobileDeleteRows();

    if (next) {
      this.clearSyncLines();
      this.editSelectedTracks.clear();
      const totalTracks = this.state.project?.tracks?.length || 0;
      const initIdx = Number.isInteger(initialSelectedTrackIndex)
        ? initialSelectedTrackIndex
        : this.state.selectedTrackIndex;
      if (totalTracks > 0 && initIdx >= 0 && initIdx < totalTracks) {
        this.editSelectedTracks.add(initIdx);
      }
      this.editPins = [];
    } else {
      this.editPins = [];
      this._editRulerHits = [];
      if (this.editTracksOverlay) {
        this.editTracksOverlay.style.display = 'none';
      }
    }

    this.render();
    this.notifyWaveEditSelectionChanged();
  }

  setEditActionsLocked(locked) {
    this.editActionsLocked = Boolean(locked);
    this.notifyWaveEditSelectionChanged();
  }

  setEditGridVisibility({ showBars, showBeats }) {
    if (typeof showBars === 'boolean') this.editShowBars = showBars;
    if (typeof showBeats === 'boolean') this.editShowBeats = showBeats;
    this._saveWaveEditGridPrefs();
    if (this.isWaveEditMode) {
      this.renderRuler();
      this.renderEditTracksOverlay();
      this.notifyWaveEditSelectionChanged();
    }
  }

  toggleEditTrackSelection(index) {
    if (!this.isWaveEditMode) return;
    if (this.editActionsLocked) {
      if (typeof this.onWaveEditLockedInteraction === 'function') {
        this.onWaveEditLockedInteraction();
      }
      return;
    }
    const totalTracks = this.state.project?.tracks?.length || 0;
    if (index < 0 || index >= totalTracks) return;
    if (this.editSelectedTracks.has(index)) {
      this.editSelectedTracks.delete(index);
    } else {
      this.editSelectedTracks.add(index);
    }
    this._syncEditTrackRowDomStates();
    this.renderWaveforms();
    this.notifyWaveEditSelectionChanged();
  }

  selectAllEditTracks() {
    if (!this.isWaveEditMode) return;
    if (this.editActionsLocked) {
      if (typeof this.onWaveEditLockedInteraction === 'function') {
        this.onWaveEditLockedInteraction();
      }
      return;
    }
    const totalTracks = this.state.project?.tracks?.length || 0;
    this.editSelectedTracks.clear();
    for (let i = 0; i < totalTracks; i++) {
      this.editSelectedTracks.add(i);
    }
    this._syncEditTrackRowDomStates();
    this.renderWaveforms();
    this.notifyWaveEditSelectionChanged();
  }

  clearAllEditTracks() {
    if (!this.isWaveEditMode) return;
    if (this.editActionsLocked) {
      if (typeof this.onWaveEditLockedInteraction === 'function') {
        this.onWaveEditLockedInteraction();
      }
      return;
    }
    this.editSelectedTracks.clear();
    this._syncEditTrackRowDomStates();
    this.renderWaveforms();
    this.notifyWaveEditSelectionChanged();
  }

  _syncEditTrackRowDomStates() {
    if (!this.tracksContainer) return;
    this.tracksContainer.querySelectorAll('.track-row').forEach((row) => {
      const idx = parseInt(row.dataset.index, 10);
      const isSel = this.editSelectedTracks.has(idx);
      const tName = this.state.project?.tracks?.[idx]?.name || `Track ${idx + 1}`;
      row.classList.toggle('edit-track-selected', isSel);
      row.classList.toggle('edit-track-excluded', !isSel);
      const sidebar = row.querySelector('.track-sidebar-cell');
      if (sidebar && this.isWaveEditMode) {
        sidebar.setAttribute('aria-checked', isSel ? 'true' : 'false');
        sidebar.title = `Click to ${isSel ? 'exclude' : 'include'} ${tName} in edit selection`;
      }
      const deskJewel = row.querySelector('.track-edit-jewel');
      if (deskJewel) {
        deskJewel.classList.toggle('is-selected', isSel);
        deskJewel.classList.toggle('is-excluded', !isSel);
      }
      const mobDot = row.querySelector('.track-handle-dot');
      if (mobDot) {
        mobDot.classList.toggle('is-edit-selected', isSel);
        mobDot.classList.toggle('is-edit-excluded', !isSel);
      }
    });
  }

  clearEditPins() {
    if (this.editActionsLocked) {
      if (typeof this.onWaveEditLockedInteraction === 'function') {
        this.onWaveEditLockedInteraction();
      }
      return;
    }
    this.editPins = [];
    if (this.isWaveEditMode) {
      this.renderRuler();
      this.renderEditTracksOverlay();
      this.notifyWaveEditSelectionChanged();
    }
  }

  setEditPins(pins) {
    this.editPins = Array.isArray(pins) ? pins.map((p) => ({ ...p })) : [];
    if (this.isWaveEditMode) {
      this.renderRuler();
      this.renderEditTracksOverlay();
      this.notifyWaveEditSelectionChanged();
    }
  }

  _getEditMeter() {
    const bpm = this.state.getProjectTempo ? this.state.getProjectTempo() : 120;
    const rawSig = this.state.getProjectTimeSignature ? this.state.getProjectTimeSignature() : [4, 4];
    const num = Array.isArray(rawSig) ? (Number(rawSig[0]) || 4) : (Number(rawSig?.num) || 4);
    const den = Array.isArray(rawSig) ? (Number(rawSig[1]) || 4) : (Number(rawSig?.den) || 4);
    return { bpm, num, den };
  }

  reanchorEditGridPins(shouldRedraw = true) {
    const { bpm, num: sigNum, den: sigDen } = this._getEditMeter();
    const beatSec = (60 / bpm) * (4 / sigDen);
    const barSec = sigNum * beatSec;

    const nextPins = [];
    for (const p of this.editPins) {
      if (p.kind === 'measure' && Number.isInteger(p.barIdx) && p.barIdx >= 1) {
        nextPins.push({
          ...p,
          time: Number(((p.barIdx - 1) * barSec).toFixed(6))
        });
      } else if (p.kind === 'beat' && Number.isInteger(p.barIdx) && p.barIdx >= 1) {
        const clampedBeat = Math.max(1, Math.min(sigNum, p.beatIdx || 2));
        if (clampedBeat === 1) {
          nextPins.push({
            kind: 'measure',
            id: `bar_${p.barIdx}`,
            barIdx: p.barIdx,
            beatIdx: 1,
            label: `M${p.barIdx}`,
            time: Number(((p.barIdx - 1) * barSec).toFixed(6))
          });
        } else {
          nextPins.push({
            ...p,
            id: `beat_${p.barIdx}_${clampedBeat}`,
            beatIdx: clampedBeat,
            label: `${p.barIdx}.${clampedBeat}`,
            time: Number((((p.barIdx - 1) * barSec) + ((clampedBeat - 1) * beatSec)).toFixed(6))
          });
        }
      } else if (p.kind === 'manual') {
        const found = (this.state.markers || []).find((m) => m.id === p.id);
        if (found) {
          nextPins.push({
            ...p,
            label: found.name,
            time: found.time
          });
        }
      } else {
        nextPins.push({ ...p });
      }
    }
    this.editPins = nextPins;
    if (shouldRedraw && this.isWaveEditMode) {
      this.renderRuler();
      this.renderEditTracksOverlay();
      this.notifyWaveEditSelectionChanged();
    }
  }

  getWaveEditRange() {
    if (!this.editPins || this.editPins.length < 2) return null;
    const fromPin = this.editPins[0];
    const toPin = this.editPins[1];
    const t1 = Math.min(fromPin.time, toPin.time);
    const t2 = Math.max(fromPin.time, toPin.time);
    const dur = t2 - t1;
    if (!Number.isFinite(dur) || dur < 1e-4) return null;
    return {
      t1,
      t2,
      dur,
      fromPin,
      toPin,
      fromTime: fromPin.time,
      toTime: toPin.time,
      moveDelta: toPin.time - fromPin.time,
      fromIsLeft: fromPin.time < toPin.time
    };
  }

  notifyWaveEditSelectionChanged() {
    if (typeof this.onWaveEditSelectionChange === 'function') {
      this.onWaveEditSelectionChange({
        isWaveEditMode: this.isWaveEditMode,
        pins: this.editPins.slice(),
        range: this.getWaveEditRange(),
        selectedTracks: new Set(this.editSelectedTracks),
        totalTracks: this.state.project?.tracks?.length || 0,
        showBars: this.editShowBars,
        showBeats: this.editShowBeats,
        locked: this.editActionsLocked
      });
    }
  }

  _isEditCandidatePinned(candidate) {
    return this.editPins.some((p) =>
      (p.id && candidate.id && p.id === candidate.id) ||
      (p.kind === candidate.kind && Math.abs(p.time - candidate.time) < 1e-3)
    );
  }

  _drawRoundedRectPath(ctx, x, y, w, h, r) {
    if (typeof ctx.roundRect === 'function') {
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, r);
      return;
    }
    const radius = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + w - radius, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
    ctx.lineTo(x + w, y + h - radius);
    ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
    ctx.lineTo(x + radius, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
  }

  renderWaveEditRuler({ ctx, zoom, isPinching, win, canvasCssStartX, canvasCssWidth, height }) {
    const compact = this.isMobile();
    const laneSplitY = compact ? 23 : 25;
    this._editLaneSplitY = laneSplitY;
    const hits = [];

    let startSec;
    let endSec;
    let timeToX;
    if (isPinching && this.isPinching) {
      const headerWidth = this.getTrackHeaderWidth();
      const focalScreenX = this.pinchAnchorScreenX;
      const focalTime = this.pinchFocalTime;
      const focalTimelineX = (focalScreenX - headerWidth) + this.scrollLeft;
      timeToX = (t) => focalTimelineX + ((t - focalTime) * zoom);
      startSec = Math.max(0, focalTime - ((focalTimelineX - canvasCssStartX) / zoom));
      endSec = focalTime + ((canvasCssWidth - (focalTimelineX - canvasCssStartX)) / zoom);
    } else {
      const totalSeconds = this.timelineWidth / zoom;
      startSec = win ? win.startSec : 0;
      endSec = win ? win.endSec : totalSeconds;
      timeToX = (t) => t * zoom;
    }

    // Subtle horizontal divider separating Top Lane (Manual Flags) and Bottom Lane (◆ Mx / • Beats)
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.15)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(canvasCssStartX, laneSplitY + 0.5);
    ctx.lineTo(canvasCssStartX + canvasCssWidth, laneSplitY + 0.5);
    ctx.stroke();

    // Bottom border line
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
    ctx.beginPath();
    ctx.moveTo(canvasCssStartX, height - 0.5);
    ctx.lineTo(canvasCssStartX + canvasCssWidth, height - 0.5);
    ctx.stroke();

    // Cyan selection range wash across both ruler lanes
    const range = this.getWaveEditRange();
    if (range) {
      const x1 = timeToX(range.t1);
      const x2 = timeToX(range.t2);
      const visX1 = Math.max(canvasCssStartX - 2, x1);
      const visX2 = Math.min(canvasCssStartX + canvasCssWidth + 2, x2);
      if (visX2 > visX1) {
        ctx.fillStyle = 'rgba(56, 189, 248, 0.16)';
        ctx.fillRect(visX1, 0, visX2 - visX1, height);
      }
    }

    const { bpm, num: sigNum, den: sigDen } = this._getEditMeter();
    const beatSec = (60 / bpm) * (4 / sigDen);
    const barSec = sigNum * beatSec;
    const pxPerBeat = beatSec * zoom;
    const pxPerBar = barSec * zoom;
    const maxTimelineSec = Math.max(endSec, this.timelineWidth / zoom);

    const firstBarIdx = Math.max(1, Math.floor(Math.max(0, startSec - barSec) / barSec) + 1);
    const lastBarIdx = Math.min(
      Math.ceil(maxTimelineSec / barSec) + 1,
      Math.ceil((endSec + barSec) / barSec) + 1
    );

    const botDotY = height - 10;
    const diamondY = height - 11;

    // 1. Bottom Lane: Light-Blue single-dot Beat markers (•) when Beats ON and pxPerBeat >= 14
    if (this.editShowBeats && pxPerBeat >= 14) {
      for (let barIdx = firstBarIdx; barIdx <= lastBarIdx; barIdx++) {
        const barTime = (barIdx - 1) * barSec;
        for (let b = 2; b <= sigNum; b++) {
          const t = barTime + (b - 1) * beatSec;
          if (t > maxTimelineSec + 1e-5) break;
          const x = timeToX(t);
          if (x < canvasCssStartX - 16 || x > canvasCssStartX + canvasCssWidth + 16) continue;

          const candidate = {
            kind: 'beat',
            id: `beat_${barIdx}_${b}`,
            barIdx,
            beatIdx: b,
            label: `${barIdx}.${b}`,
            time: Number(t.toFixed(6))
          };
          const pinned = this._isEditCandidatePinned(candidate);

          ctx.strokeStyle = pinned ? '#38bdf8' : 'rgba(125, 211, 252, 0.35)';
          ctx.lineWidth = pinned ? 2 : 1;
          ctx.beginPath();
          ctx.moveTo(x, botDotY + 3);
          ctx.lineTo(x, height);
          ctx.stroke();

          ctx.fillStyle = pinned ? '#38bdf8' : 'rgba(125, 211, 252, 0.82)';
          ctx.beginPath();
          ctx.arc(x, botDotY, pinned ? 4.2 : 2.7, 0, Math.PI * 2);
          ctx.fill();

          if (pinned) {
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.arc(x, botDotY, 5.5, 0, Math.PI * 2);
            ctx.stroke();
          }

          if (!isPinching) {
            hits.push({ ...candidate, lane: 'bottom', hitX: x, anchorX: x, hitY: botDotY });
          }
        }
      }
    }

    // 2. Bottom Lane: Light-Blue Measure diamonds (◆) with bottom-justified Mx text
    if (this.editShowBars) {
      const barStride = pxPerBar >= 12 ? 1 : (pxPerBar >= 6 ? 2 : (pxPerBar >= 3 ? 4 : Math.max(8, Math.ceil(24 / Math.max(0.5, pxPerBar)))));
      const labelStride = pxPerBar >= 38 ? 1 : (pxPerBar >= 20 ? 2 : (pxPerBar >= 10 ? 4 : Math.max(8, barStride)));

      for (let barIdx = firstBarIdx; barIdx <= lastBarIdx; barIdx++) {
        const t = (barIdx - 1) * barSec;
        if (t > maxTimelineSec + 1e-5) break;
        const candidate = {
          kind: 'measure',
          id: `bar_${barIdx}`,
          barIdx,
          beatIdx: 1,
          label: `M${barIdx}`,
          time: Number(t.toFixed(6))
        };
        const pinned = this._isEditCandidatePinned(candidate);
        if (!pinned && ((barIdx - 1) % barStride !== 0)) continue;

        const x = timeToX(t);
        if (x < canvasCssStartX - 60 || x > canvasCssStartX + canvasCssWidth + 24) continue;

        ctx.strokeStyle = pinned ? '#38bdf8' : 'rgba(56, 189, 248, 0.44)';
        ctx.lineWidth = pinned ? 2 : 1;
        ctx.beginPath();
        ctx.moveTo(x, laneSplitY + 3);
        ctx.lineTo(x, height);
        ctx.stroke();

        ctx.fillStyle = pinned ? '#7dd3fc' : '#38bdf8';
        ctx.beginPath();
        ctx.moveTo(x, diamondY - 4.5);
        ctx.lineTo(x + 4.5, diamondY);
        ctx.lineTo(x, diamondY + 4.5);
        ctx.lineTo(x - 4.5, diamondY);
        ctx.closePath();
        ctx.fill();

        if (pinned) {
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }

        let labelW = 0;
        const showLabel = pinned || ((barIdx - 1) % labelStride === 0 && (!compact || pxPerBar >= 28));
        if (showLabel) {
          ctx.font = '700 11px "JetBrains Mono", monospace';
          labelW = ctx.measureText(candidate.label).width;
          if (pinned) {
            ctx.fillStyle = 'rgba(56, 189, 248, 0.22)';
            this._drawRoundedRectPath(ctx, x - 6, height - 20, labelW + 16, 17, 4);
            ctx.fill();
          }
          ctx.fillStyle = pinned ? '#e0f2fe' : '#bae6fd';
          ctx.fillText(candidate.label, x + 6, height - 6);
        }

        if (!isPinching) {
          hits.push({
            ...candidate,
            lane: 'bottom',
            anchorX: x,
            hitX: x + (labelW ? labelW * 0.35 : 0),
            hitY: diamondY
          });
        }
      }
    } else if (!this.editShowBeats) {
      // Both Bars and Beats OFF: render subtle passive time ticks in bottom lane for spatial reference
      const TIME_INTERVALS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
      const stepSec = TIME_INTERVALS.find((intv) => intv >= 80 / zoom) || 600;
      const startTick = Math.max(0, Math.floor(startSec / stepSec) * stepSec);
      const endTick = Math.ceil(endSec / stepSec) * stepSec;
      ctx.font = '9px "JetBrains Mono", monospace';
      ctx.fillStyle = '#64748b';
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.2)';
      ctx.lineWidth = 1;
      for (let t = startTick; t <= endTick; t += stepSec) {
        const x = timeToX(t);
        if (x < canvasCssStartX - 20 || x > canvasCssStartX + canvasCssWidth + 20) continue;
        ctx.beginPath();
        ctx.moveTo(x, height);
        ctx.lineTo(x, height - 7);
        ctx.stroke();
        const mins = Math.floor(t / 60);
        const secs = Math.floor(t % 60).toString().padStart(2, '0');
        ctx.fillText(`${mins}:${secs}`, x + 3, height - 6);
      }
    }

    // 3. Top Lane: Manual Project Marker Flag Boxes (0..laneSplitY, zero overlap with Mx!)
    const manualMarkers = this.state.markers || [];
    manualMarkers.forEach((m) => {
      const x = timeToX(m.time);
      if (x < canvasCssStartX - 100 || x > canvasCssStartX + canvasCssWidth + 30) return;

      const markerColor = m.color || '#38bdf8';
      const candidate = {
        kind: 'manual',
        id: m.id,
        label: m.name || 'Marker',
        time: m.time,
        color: markerColor
      };
      const pinned = this._isEditCandidatePinned(candidate);

      ctx.save();
      ctx.strokeStyle = pinned ? '#ffffff' : markerColor;
      ctx.lineWidth = pinned ? 2 : 1.5;
      ctx.globalAlpha = pinned ? 0.95 : 0.55;
      ctx.beginPath();
      ctx.moveTo(x, 3);
      ctx.lineTo(x, height);
      ctx.stroke();
      ctx.restore();

      ctx.font = '700 11px Inter, sans-serif';
      const maxChars = compact ? 7 : 11;
      const rawName = candidate.label;
      const textStr = rawName.length > maxChars ? `${rawName.slice(0, maxChars - 1)}…` : rawName;
      const textW = ctx.measureText(textStr).width;
      const boxW = Math.ceil(textW + 14);
      const boxH = compact ? 17 : 18;
      const boxX = Math.min(Math.max(2, this.timelineWidth - boxW - 2), Math.max(2, x - 2));
      const boxY = 3;

      ctx.fillStyle = pinned ? markerColor : '#131c2e';
      ctx.strokeStyle = pinned ? '#ffffff' : markerColor;
      ctx.lineWidth = pinned ? 2 : 1.5;
      this._drawRoundedRectPath(ctx, boxX, boxY, boxW, boxH, 4);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = pinned ? '#04111d' : '#f8fafc';
      ctx.fillText(textStr, boxX + 6, boxY + (compact ? 12 : 13));

      if (!isPinching) {
        hits.push({
          ...candidate,
          lane: 'top',
          anchorX: x,
          boxX,
          boxW,
          hitX: boxX + (boxW / 2),
          hitY: boxY + (boxH / 2)
        });
      }
    });

    if (!isPinching) {
      this._editRulerHits = hits;
    }
  }

  handleWaveEditRulerClick(e, rulerTarget) {
    if (!this.isWaveEditMode) return;
    if (this.editActionsLocked) {
      if (typeof this.onWaveEditLockedInteraction === 'function') {
        this.onWaveEditLockedInteraction();
      }
      return;
    }

    const rect = rulerTarget.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const clickY = e.clientY - rect.top;
    const splitY = this._editLaneSplitY || (this.isMobile() ? 23 : 25);
    const preferredLane = clickY < splitY ? 'top' : 'bottom';
    const hits = this._editRulerHits || [];

    const findBestInLane = (lane) => {
      let best = null;
      let bestDist = 26;
      for (let i = 0; i < hits.length; i++) {
        const m = hits[i];
        if (m.lane !== lane) continue;
        let d;
        if (m.lane === 'top' && clickX >= m.boxX - 3 && clickX <= m.boxX + m.boxW + 3) {
          d = 0;
        } else {
          d = Math.abs((m.anchorX != null ? m.anchorX : m.hitX) - clickX);
          const altD = Math.abs(m.hitX - clickX);
          if (altD < d) d = altD;
        }
        if (d <= bestDist) {
          bestDist = d;
          best = m;
        }
      }
      return best;
    };

    const best = findBestInLane(preferredLane) || findBestInLane(preferredLane === 'top' ? 'bottom' : 'top');
    if (!best) return;

    const makePin = (m) => ({
      kind: m.kind,
      id: m.id,
      label: m.label,
      time: m.time,
      barIdx: m.barIdx || null,
      beatIdx: m.beatIdx || null
    });

    const existingIdx = this.editPins.findIndex((p) =>
      (p.id && best.id && p.id === best.id) ||
      (p.kind === best.kind && Math.abs(p.time - best.time) < 1e-3)
    );

    if (existingIdx !== -1) {
      this.editPins.splice(existingIdx, 1);
    } else if (this.editPins.length === 0) {
      // 1st picked marker = "From"
      this.editPins.push(makePin(best));
    } else if (this.editPins.length === 1) {
      // 2nd picked marker = "To"
      this.editPins.push(makePin(best));
    } else {
      // Replace whichever pin (From = pins[0] or To = pins[1]) is closer in time, preserving its From/To role
      const d0 = Math.abs(this.editPins[0].time - best.time);
      const d1 = Math.abs(this.editPins[1].time - best.time);
      const slot = d0 <= d1 ? 0 : 1;
      this.editPins[slot] = makePin(best);
    }

    this.renderRuler();
    this.renderEditTracksOverlay();
    this.notifyWaveEditSelectionChanged();
  }

  ensureEditTracksOverlay(canvasCssStartX, canvasCssWidth) {
    if (!this.editTracksOverlay) {
      this.editTracksOverlay = document.createElement('canvas');
      this.editTracksOverlay.id = 'editTracksOverlay';
      this.editTracksOverlay.className = 'edit-tracks-overlay';
      if (this.timelineContent) {
        this.timelineContent.appendChild(this.editTracksOverlay);
      }
    }
    const headerWidth = this.getTrackHeaderWidth();
    const contentRect = this.timelineContent ? this.timelineContent.getBoundingClientRect() : null;
    const containerRect = this.tracksContainer ? this.tracksContainer.getBoundingClientRect() : null;
    const tracksH = containerRect
      ? Math.round(containerRect.height)
      : (this.tracksContainer ? this.tracksContainer.offsetHeight : 0);
    const tracksTop = (contentRect && containerRect)
      ? Math.round(containerRect.top - contentRect.top)
      : (this.tracksContainer ? this.tracksContainer.offsetTop : 0);
    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.max(1, Math.min(32768, Math.round(canvasCssWidth * dpr)));
    const targetH = Math.max(1, Math.min(32768, Math.round(Math.max(1, tracksH) * dpr)));

    if (this.editTracksOverlay.width !== targetW || this.editTracksOverlay.height !== targetH) {
      this.editTracksOverlay.width = targetW;
      this.editTracksOverlay.height = targetH;
    }
    this.editTracksOverlay.style.position = 'absolute';
    this.editTracksOverlay.style.top = `${tracksTop}px`;
    this.editTracksOverlay.style.left = `${headerWidth + canvasCssStartX}px`;
    this.editTracksOverlay.style.width = `${canvasCssWidth}px`;
    this.editTracksOverlay.style.height = `${tracksH}px`;
    this.editTracksOverlay.style.pointerEvents = 'none';
    this.editTracksOverlay.style.zIndex = '24';
    this.editTracksOverlay.style.display = tracksH > 0 ? 'block' : 'none';
    return this.editTracksOverlay;
  }

  renderEditTracksOverlay() {
    if (!this.isWaveEditMode || !this.tracksContainer) {
      if (this.editTracksOverlay) {
        this.editTracksOverlay.style.display = 'none';
      }
      return;
    }

    const tracksH = this.tracksContainer.offsetHeight || 0;
    if (tracksH <= 0) {
      if (this.editTracksOverlay) this.editTracksOverlay.style.display = 'none';
      return;
    }

    const win = this.activeWindow || this.getViewportWindow();
    const canvasCssStartX = win ? win.startX : 0;
    const canvasCssWidth = win ? win.width : this.timelineWidth;
    const overlay = this.ensureEditTracksOverlay(canvasCssStartX, canvasCssWidth);
    const dpr = window.devicePixelRatio || 1;
    const ctx = overlay.getContext('2d');

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, canvasCssWidth, tracksH);
    ctx.translate(-canvasCssStartX, 0);

    const zoom = this.pixelsPerSecond;
    const startSec = win ? win.startSec : 0;
    const endSec = win ? win.endSec : (this.timelineWidth / zoom);
    const maxTimelineSec = Math.max(endSec, this.timelineWidth / zoom);

    const { bpm, num: sigNum, den: sigDen } = this._getEditMeter();
    const beatSec = (60 / bpm) * (4 / sigDen);
    const barSec = sigNum * beatSec;
    const pxPerBeat = beatSec * zoom;
    const pxPerBar = barSec * zoom;

    const firstBarIdx = Math.max(1, Math.floor(Math.max(0, startSec - barSec) / barSec) + 1);
    const lastBarIdx = Math.min(
      Math.ceil(maxTimelineSec / barSec) + 1,
      Math.ceil((endSec + barSec) / barSec) + 1
    );

    // 1. Subtle vertical grid lines for Bars (dashed) and Beats (dotted)
    if (this.editShowBeats && pxPerBeat >= 18) {
      ctx.strokeStyle = 'rgba(125, 211, 252, 0.07)';
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 4]);
      for (let barIdx = firstBarIdx; barIdx <= lastBarIdx; barIdx++) {
        const barTime = (barIdx - 1) * barSec;
        for (let b = 2; b <= sigNum; b++) {
          const t = barTime + (b - 1) * beatSec;
          const bx = t * zoom;
          if (bx < canvasCssStartX - 2 || bx > canvasCssStartX + canvasCssWidth + 2) continue;
          ctx.beginPath();
          ctx.moveTo(bx, 0);
          ctx.lineTo(bx, tracksH);
          ctx.stroke();
        }
      }
      ctx.setLineDash([]);
    }

    if (this.editShowBars && pxPerBar >= 8) {
      const barStride = pxPerBar >= 12 ? 1 : 2;
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.13)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      for (let barIdx = firstBarIdx; barIdx <= lastBarIdx; barIdx++) {
        if ((barIdx - 1) % barStride !== 0) continue;
        const bx = ((barIdx - 1) * barSec) * zoom;
        if (bx < canvasCssStartX - 2 || bx > canvasCssStartX + canvasCssWidth + 2) continue;
        ctx.beginPath();
        ctx.moveTo(bx, 0);
        ctx.lineTo(bx, tracksH);
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }

    // 2. Subtle manual project marker vertical guide lines
    (this.state.markers || []).forEach((m) => {
      const mx = m.time * zoom;
      if (mx < canvasCssStartX - 2 || mx > canvasCssStartX + canvasCssWidth + 2) return;
      ctx.save();
      ctx.strokeStyle = m.color || '#38bdf8';
      ctx.globalAlpha = 0.25;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(mx, 0);
      ctx.lineTo(mx, tracksH);
      ctx.stroke();
      ctx.restore();
    });

    // 3. Pinned marker boundary lines across all tracks
    this.editPins.forEach((p) => {
      const px = p.time * zoom;
      if (px < canvasCssStartX - 4 || px > canvasCssStartX + canvasCssWidth + 4) return;
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.68)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, tracksH);
      ctx.stroke();
    });

    // 4. 2D Crosshair Selection Boxes + Inward-Pointing Blue "From" Direction Triangle
    const range = this.getWaveEditRange();
    if (range) {
      const x1 = range.t1 * zoom;
      const x2 = range.t2 * zoom;
      if (x2 >= canvasCssStartX - 20 && x1 <= canvasCssStartX + canvasCssWidth + 20) {
        const compact = this.isMobile();
        const containerRect = this.tracksContainer.getBoundingClientRect();
        const rows = this.tracksContainer.querySelectorAll('.track-row');
        rows.forEach((row) => {
          const idx = parseInt(row.dataset.index, 10);
          // Measure row position relative to tracksContainer (NOT row.offsetTop, which is relative to
          // timelineContent and would double-count the ruler height since editTracksOverlay starts at tracksTop!)
          const rowRect = row.getBoundingClientRect();
          const rowTop = rowRect.top - containerRect.top;
          const rowH = rowRect.height || this.getTrackHeight();
          const isSel = this.editSelectedTracks.has(idx);

          if (isSel) {
            // Match exact vertical bounds of WaveformCache track card (y = 4 .. height - 4)
            const boxTop = rowTop + 4;
            const boxH = Math.max(4, rowH - 8);
            const visLeft = Math.max(canvasCssStartX - 4, x1);
            const visRight = Math.min(canvasCssStartX + canvasCssWidth + 4, x2);
            if (visRight > visLeft) {
              ctx.fillStyle = 'rgba(56, 189, 248, 0.22)';
              ctx.fillRect(visLeft, boxTop, visRight - visLeft, boxH);
            }

            // Horizontal top & bottom borders across visible window + vertical edges at x1 / x2
            ctx.strokeStyle = '#38bdf8';
            ctx.lineWidth = 2;
            if (visRight > visLeft) {
              ctx.beginPath();
              ctx.moveTo(visLeft, boxTop);
              ctx.lineTo(visRight, boxTop);
              ctx.moveTo(visLeft, boxTop + boxH);
              ctx.lineTo(visRight, boxTop + boxH);
              ctx.stroke();
            }
            if (x1 >= canvasCssStartX - 4 && x1 <= canvasCssStartX + canvasCssWidth + 4) {
              ctx.beginPath();
              ctx.moveTo(x1, boxTop);
              ctx.lineTo(x1, boxTop + boxH);
              ctx.stroke();
            }
            if (x2 >= canvasCssStartX - 4 && x2 <= canvasCssStartX + canvasCssWidth + 4) {
              ctx.beginPath();
              ctx.moveTo(x2, boxTop);
              ctx.lineTo(x2, boxTop + boxH);
              ctx.stroke();
            }

            // Small blue triangle vertically centered on the "From" edge, pointing horizontally inwards!
            const midY = rowTop + (rowH / 2);
            const triW = Math.min(11, Math.max(6, (x2 - x1) * 0.35));
            const triHalfH = compact ? 5.5 : 6.5;

            if (range.fromIsLeft) {
              if (x1 >= canvasCssStartX - 16 && x1 <= canvasCssStartX + canvasCssWidth + 16) {
                ctx.save();
                ctx.fillStyle = '#38bdf8';
                ctx.shadowColor = 'rgba(56, 189, 248, 0.75)';
                ctx.shadowBlur = 6;
                ctx.beginPath();
                ctx.moveTo(x1 + 1, midY - triHalfH);
                ctx.lineTo(x1 + 1 + triW, midY);
                ctx.lineTo(x1 + 1, midY + triHalfH);
                ctx.closePath();
                ctx.fill();
                ctx.restore();
              }
            } else {
              if (x2 >= canvasCssStartX - 16 && x2 <= canvasCssStartX + canvasCssWidth + 16) {
                ctx.save();
                ctx.fillStyle = '#38bdf8';
                ctx.shadowColor = 'rgba(56, 189, 248, 0.75)';
                ctx.shadowBlur = 6;
                ctx.beginPath();
                ctx.moveTo(x2 - 1, midY - triHalfH);
                ctx.lineTo(x2 - 1 - triW, midY);
                ctx.lineTo(x2 - 1, midY + triHalfH);
                ctx.closePath();
                ctx.fill();
                ctx.restore();
              }
            }
          } else {
            const visLeft = Math.max(canvasCssStartX - 4, x1);
            const visRight = Math.min(canvasCssStartX + canvasCssWidth + 4, x2);
            if (visRight > visLeft) {
              ctx.fillStyle = 'rgba(8, 12, 20, 0.36)';
              ctx.fillRect(visLeft, rowTop, visRight - visLeft, rowH);
            }
          }
        });
      }
    }

    ctx.restore();
  }

  ensureSyncLinesOverlay() {
    if (!this.syncLinesOverlay) {
      this.syncLinesOverlay = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      this.syncLinesOverlay.id = 'syncLinesOverlay';
      this.syncLinesOverlay.setAttribute('class', 'sync-lines-overlay');
      this.syncLinesOverlay.style.position = 'absolute';
      this.syncLinesOverlay.style.top = '0';
      this.syncLinesOverlay.style.left = '0';
      this.syncLinesOverlay.style.width = '100%';
      this.syncLinesOverlay.style.height = '100%';
      this.syncLinesOverlay.style.pointerEvents = 'none';
      this.syncLinesOverlay.style.zIndex = '25';
      if (this.timelineContent) {
        this.timelineContent.appendChild(this.syncLinesOverlay);
      }
    }
    return this.syncLinesOverlay;
  }

  setSyncLines(data) {
    this.syncLinesData = data;
    this.renderSyncLines();
  }

  clearSyncLines() {
    this.syncLinesData = null;
    if (this.syncLinesOverlay) {
      this.syncLinesOverlay.innerHTML = '';
      this.syncLinesOverlay.style.display = 'none';
    }
  }

  renderSyncLines() {
    if (!this.syncLinesData || !this.tracksContainer) {
      if (this.syncLinesOverlay) this.syncLinesOverlay.style.display = 'none';
      return;
    }

    const { metroTrackIndex, recTrackIndex, metroPeaksTimelineSec, recPeaksTimelineSec } = this.syncLinesData;
    if (!metroPeaksTimelineSec || !recPeaksTimelineSec || metroPeaksTimelineSec.length === 0) {
      if (this.syncLinesOverlay) this.syncLinesOverlay.style.display = 'none';
      return;
    }

    const metroRow = this.tracksContainer.querySelector(`.track-row[data-index="${metroTrackIndex}"]`);
    const recRow = this.tracksContainer.querySelector(`.track-row[data-index="${recTrackIndex}"]`);
    if (!metroRow || !recRow) {
      if (this.syncLinesOverlay) this.syncLinesOverlay.style.display = 'none';
      return;
    }

    const overlay = this.ensureSyncLinesOverlay();
    overlay.style.display = 'block';
    overlay.innerHTML = '';

    const headerWidth = this.getTrackHeaderWidth();
    const tracksTop = this.tracksContainer.offsetTop || 0;

    const metroY = tracksTop + metroRow.offsetTop + (metroRow.offsetHeight / 2);
    const recY = tracksTop + recRow.offsetTop + (recRow.offsetHeight / 2);

    const n = Math.min(metroPeaksTimelineSec.length, recPeaksTimelineSec.length);
    for (let k = 0; k < n; k++) {
      const tm = metroPeaksTimelineSec[k];
      const tr = recPeaksTimelineSec[k];
      const xm = headerWidth + (tm * this.pixelsPerSecond);
      const xr = headerWidth + (tr * this.pixelsPerSecond);

      const isAnchor = (k === 0);
      const strokeColor = isAnchor ? '#10b981' : '#f59e0b'; // Emerald for anchor peak, Amber for follow peaks

      // 1. Dotted line linking metronome peak to recorded peak
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      line.setAttribute('x1', xm.toFixed(1));
      line.setAttribute('y1', metroY.toFixed(1));
      line.setAttribute('x2', xr.toFixed(1));
      line.setAttribute('y2', recY.toFixed(1));
      line.setAttribute('stroke', strokeColor);
      line.setAttribute('stroke-width', isAnchor ? '2.5' : '1.8');
      line.setAttribute('stroke-dasharray', isAnchor ? '5 3' : '4 4');
      line.setAttribute('stroke-linecap', 'round');
      line.setAttribute('opacity', '0.9');
      overlay.appendChild(line);

      // 2. Circle marker on metronome track peak
      const circM = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      circM.setAttribute('cx', xm.toFixed(1));
      circM.setAttribute('cy', metroY.toFixed(1));
      circM.setAttribute('r', isAnchor ? '4.5' : '3.5');
      circM.setAttribute('fill', '#38bdf8');
      circM.setAttribute('stroke', strokeColor);
      circM.setAttribute('stroke-width', '1.5');
      overlay.appendChild(circM);

      // 3. Circle marker on recorded track peak
      const circR = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      circR.setAttribute('cx', xr.toFixed(1));
      circR.setAttribute('cy', recY.toFixed(1));
      circR.setAttribute('r', isAnchor ? '4.5' : '3.5');
      circR.setAttribute('fill', '#ef4444');
      circR.setAttribute('stroke', strokeColor);
      circR.setAttribute('stroke-width', '1.5');
      overlay.appendChild(circR);

      // 4. Tiny SVG Anchor above Peak 1 (drawn with vector lines, no font)
      if (isAnchor) {
        const topY = Math.min(metroY, recY);
        const anchorG = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        const anchorY = topY - 14;
        anchorG.setAttribute('transform', `translate(${xm.toFixed(1)}, ${anchorY.toFixed(1)})`);
        anchorG.setAttribute('stroke', '#10b981');
        anchorG.setAttribute('fill', 'none');
        anchorG.setAttribute('stroke-linecap', 'round');
        anchorG.setAttribute('stroke-linejoin', 'round');

        // Ring at top
        const ring = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        ring.setAttribute('cx', '0');
        ring.setAttribute('cy', '-5');
        ring.setAttribute('r', '2.2');
        ring.setAttribute('stroke-width', '1.5');
        anchorG.appendChild(ring);

        // Stock (crossbar)
        const stock = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        stock.setAttribute('x1', '-5');
        stock.setAttribute('y1', '-2.2');
        stock.setAttribute('x2', '5');
        stock.setAttribute('y2', '-2.2');
        stock.setAttribute('stroke-width', '1.6');
        anchorG.appendChild(stock);

        // Shank (vertical shaft)
        const shank = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        shank.setAttribute('x1', '0');
        shank.setAttribute('y1', '-3');
        shank.setAttribute('x2', '0');
        shank.setAttribute('y2', '5.5');
        shank.setAttribute('stroke-width', '1.6');
        anchorG.appendChild(shank);

        // Curved arms / crown (U-shaped arc curving upward)
        const arms = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        arms.setAttribute('d', 'M -5.5 2 Q -5.5 6.5, 0 6.5 Q 5.5 6.5, 5.5 2');
        arms.setAttribute('stroke-width', '1.6');
        anchorG.appendChild(arms);

        // Flukes (pointed tips on the ends of the arms)
        const leftFluke = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        leftFluke.setAttribute('d', 'M -7 3.5 L -5.5 1.5 L -4 3.5');
        leftFluke.setAttribute('stroke-width', '1.2');
        anchorG.appendChild(leftFluke);

        const rightFluke = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        rightFluke.setAttribute('d', 'M 4 3.5 L 5.5 1.5 L 7 3.5');
        rightFluke.setAttribute('stroke-width', '1.2');
        anchorG.appendChild(rightFluke);

        overlay.appendChild(anchorG);
      }
    }
  }

  updateTrackStatus(trackIndex) {
    const statusEl = document.getElementById(`track_status_${trackIndex}`);
    if (!statusEl) return;
    const loadedTrack = this.audio.tracks[trackIndex];
    if (!loadedTrack) return;

    if (loadedTrack.chunks && loadedTrack.chunks.length > 0) {
      const total = loadedTrack.chunks.length;
      const decoded = loadedTrack.chunks.filter(c => c.status === 'decoded').length;
      if (decoded === total) {
        statusEl.textContent = `${loadedTrack.duration.toFixed(1)}s`;
        statusEl.classList.remove('loading-pulse');
      } else {
        const decodedSec = Math.min(loadedTrack.duration, decoded * 20);
        statusEl.textContent = `${Math.round(decodedSec)}s / ${Math.round(loadedTrack.duration)}s`;
        if (loadedTrack.chunks.some(c => c.status === 'loading')) {
          statusEl.classList.add('loading-pulse');
        } else {
          statusEl.classList.remove('loading-pulse');
        }
      }
    } else if (loadedTrack.buffer) {
      statusEl.textContent = `${loadedTrack.duration.toFixed(1)}s`;
      statusEl.classList.remove('loading-pulse');
    } else {
      statusEl.textContent = 'Loading...';
    }
  }

  updateEditPreviewPlayheadPosition(previewTime) {
    if (!this.isWaveEditMode || !this.playheadLine) return;
    if (!this.audio || !this.audio.isEditPreviewPlaying) {
      this.playheadLine.style.display = 'none';
      return;
    }
    const time = Math.max(0, Number(previewTime) || 0);
    const headerWidth = this.getTrackHeaderWidth();
    const playheadX = headerWidth + (time * this.pixelsPerSecond);
    this.playheadLine.style.transform = `translateX(${playheadX}px)`;
    const isBehindSidebar = playheadX < (this.scrollLeft + headerWidth - 1);
    this.playheadLine.style.display = isBehindSidebar ? 'none' : 'block';
  }

  updatePlayheadPosition() {
    if (this.isWaveEditMode) {
      if (this.audio && this.audio.isEditPreviewPlaying) {
        this.updateEditPreviewPlayheadPosition(this.audio.editPreviewPlayheadPosition);
      } else if (this.playheadLine) {
        this.playheadLine.style.display = 'none';
      }
      return;
    }

    const time = (this.audio && this.audio.playheadPosition !== undefined && this.audio.playheadPosition > 0)
      ? this.audio.playheadPosition
      : (this.state.currentTime || 0);
    const headerWidth = this.getTrackHeaderWidth();
    const playheadX = headerWidth + (time * this.pixelsPerSecond);

    if (this.playheadLine) {
      this.playheadLine.style.transform = `translateX(${playheadX}px)`;
      const isBehindSidebar = playheadX < (this.scrollLeft + headerWidth - 1);
      this.playheadLine.style.display = isBehindSidebar ? 'none' : 'block';
    }

    const timeDisplay = document.getElementById('timeDisplay');
    if (timeDisplay) {
      timeDisplay.textContent = this.formatTimecode(time);
    }

    this.updateVUMeters();
  }

  updateVUMeters() {
    if (!this.audio.isPlaying) {
      if (this._vuLedsWereLit) {
        document.querySelectorAll('.vu-led.lit').forEach(led => led.classList.remove('lit'));
        this._vuLedsWereLit = false;
      }
      return;
    }

    const nowMs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    if (this._lastVuUiUpdateMs && (nowMs - this._lastVuUiUpdateMs) < 48) {
      return;
    }
    this._lastVuUiUpdateMs = nowMs;
    this._vuLedsWereLit = true;

    // Update desktop track-header VU meters only when not in compact mobile layout
    if (!this.isMobile()) {
      this.audio.tracks.forEach((track, idx) => {
        const vuMeter = document.getElementById(`vu_${idx}`);
        if (!vuMeter) return;
        const peak = this.audio.getTrackPeak(idx);
        const leds = vuMeter._cachedLeds || (vuMeter._cachedLeds = vuMeter.querySelectorAll('.vu-led'));
        const litCount = Math.floor(peak * (leds.length + 1));
        for (let i = 0; i < leds.length; i++) {
          leds[i].classList.toggle('lit', i < litCount);
        }
      });
    }

    // Update Selected Track Inspector Pane VU meter
    if (this.paneVuMeter) {
      const selectedIdx = this.state.selectedTrackIndex;
      const selectedPeak = this.audio.getTrackPeak(selectedIdx);
      const paneLeds = this.paneVuMeter._cachedLeds || (this.paneVuMeter._cachedLeds = this.paneVuMeter.querySelectorAll('.vu-led'));
      const litCount = Math.floor(selectedPeak * (paneLeds.length + 1));
      for (let i = 0; i < paneLeds.length; i++) {
        paneLeds[i].classList.toggle('lit', i < litCount);
      }
    }
  }

  formatTimecode(seconds) {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    const millis = Math.floor((seconds % 1) * 1000);
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}.${millis.toString().padStart(3, '0')}`;
  }

  formatGainDb(gain) {
    if (gain <= 0.001) return '-inf dB';
    const db = 20 * Math.log10(gain);
    return (db >= 0 ? '+' : '') + db.toFixed(1) + ' dB';
  }

  escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str || '';
    return div.innerHTML;
  }
}
