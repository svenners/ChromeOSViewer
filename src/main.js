import './style.css';
import {
  classifyFile,
  formatFileSize,
  formatTime,
  formatTrackLabel,
  getBaseName,
  needsNativeAudioFix,
  planTranscodeStrategy,
} from './player/formats.js';
import {
  convertToVttText,
  createVttBlobUrl,
  findMatchingSubtitles,
  shiftVttTimestamps,
} from './player/subtitles.js';
import {
  clearResumePosition,
  getResumePosition,
  loadPreferences,
  savePreferences,
  saveResumePosition,
} from './player/storage.js';
import { FFmpegEngine } from './player/ffmpegEngine.js';
import { isMseSupported, MseStreamPlayer } from './player/mseStreamPlayer.js';
import { browserSupportsHevcMse } from './player/mp4Probe.js';
import { MkvAudioCompanion } from './player/mkvAudioCompanion.js';
import { AudioBoostController } from './player/audioBoost.js';
import {
  buildFilePickerAccept,
  extractDroppedFiles,
  partitionMediaFiles,
  pickVideoFiles,
  pickVideoFolder,
  registerLaunchQueue,
} from './player/fileSystem.js';
import { ICONS } from './player/icons.js';
import { generateDemoMedia } from './player/demoClip.js';

// ============================================================================
// DOM References
// ============================================================================

const $ = (id) => document.getElementById(id);

const els = {
  app: $('app'),
  fileInput: $('file-input'),
  folderInput: $('folder-input'),
  subtitleInput: $('subtitle-input'),
  topbar: $('topbar'),
  mediaTitleGroup: $('media-title-group'),
  mediaTitle: $('media-title'),
  engineBadge: $('engine-badge'),
  btnInstallPwa: $('btn-install-pwa'),
  btnOpenFiles: $('btn-open-files'),
  btnOpenFolder: $('btn-open-folder'),
  btnToggleInfo: $('btn-toggle-info'),
  btnTogglePlaylist: $('btn-toggle-playlist'),
  playlistCount: $('playlist-count'),
  btnShortcuts: $('btn-shortcuts'),
  stage: $('stage'),
  video: $('video-el'),
  emptyState: $('empty-state'),
  btnEmptyOpen: $('btn-empty-open'),
  btnEmptyFolder: $('btn-empty-folder'),
  btnDemoVideo: $('btn-demo-video'),
  dropOverlay: $('drop-overlay'),
  centerFeedback: $('center-feedback'),
  toastRegion: $('toast-region'),
  engineOverlay: $('engine-overlay'),
  engineOverlayTitle: $('engine-overlay-title'),
  engineOverlaySubtitle: $('engine-overlay-subtitle'),
  engineProgressFill: $('engine-progress-fill'),
  engineProgressPct: $('engine-progress-pct'),
  engineProgressDetail: $('engine-progress-detail'),
  btnCancelEngine: $('btn-cancel-engine'),
  controlsDock: $('controls-dock'),
  timelineWrapper: $('timeline-wrapper'),
  timelineTooltip: $('timeline-tooltip'),
  timelineTrack: $('timeline-track'),
  timelineBuffered: $('timeline-buffered'),
  timelineAbLoop: $('timeline-ab-loop'),
  timelineProgress: $('timeline-progress'),
  timelineThumb: $('timeline-thumb'),
  btnPrev: $('btn-prev'),
  btnPlayPause: $('btn-play-pause'),
  btnNext: $('btn-next'),
  btnSkipBack: $('btn-skip-back'),
  btnSkipForward: $('btn-skip-forward'),
  btnMute: $('btn-mute'),
  volumeSlider: $('volume-slider'),
  volumeReadout: $('volume-readout'),
  timeCurrent: $('time-current'),
  timeDuration: $('time-duration'),
  btnAbLoop: $('btn-ab-loop'),
  btnScreenshot: $('btn-screenshot'),
  btnSubtitles: $('btn-subtitles'),
  btnSettings: $('btn-settings'),
  btnPip: $('btn-pip'),
  btnFullscreen: $('btn-fullscreen'),
  popoverSubtitles: $('popover-subtitles'),
  btnLoadSubtitle: $('btn-load-subtitle'),
  subtitleTrackList: $('subtitle-track-list'),
  subtitleSizeGroup: $('subtitle-size-group'),
  btnSubDelayMinus: $('btn-sub-delay-minus'),
  btnSubDelayPlus: $('btn-sub-delay-plus'),
  subDelayValue: $('sub-delay-value'),
  popoverSettings: $('popover-settings'),
  speedGrid: $('speed-grid'),
  aspectGrid: $('aspect-grid'),
  loopModeGroup: $('loop-mode-group'),
  workerCountGrid: $('worker-count-grid'),
  workerCoresHint: $('worker-cores-hint'),
  btnForceTranscode: $('btn-force-transcode'),
  btnExportMp4: $('btn-export-mp4'),
  drawerPlaylist: $('drawer-playlist'),
  playlistSummary: $('playlist-summary'),
  btnClearPlaylist: $('btn-clear-playlist'),
  btnClosePlaylist: $('btn-close-playlist'),
  playlistFilter: $('playlist-filter'),
  playlistList: $('playlist-list'),
  drawerInfo: $('drawer-info'),
  infoEngineSubtitle: $('info-engine-subtitle'),
  btnCloseInfo: $('btn-close-info'),
  infoDrawerBody: $('info-drawer-body'),
  modalShortcuts: $('modal-shortcuts'),
  btnCloseShortcuts: $('btn-close-shortcuts'),
};

// ============================================================================
// Application State
// ============================================================================

const prefs = loadPreferences();
const ffmpegEngine = new FFmpegEngine();
const audioBoost = new AudioBoostController(els.video);

const state = {
  playlist: [], // [{ id, file, name, size, ext, tier, sidecarSubtitles: File[] }]
  currentIndex: -1,
  loadToken: 0,
  activeObjectUrl: null,
  activeStreamPlayer: null,
  activeAudioCompanion: null,
  convertedBlob: null,
  engineMode: 'idle', // 'idle' | 'native' | 'native-audio-companion' | 'live-stream' | 'remux' | 'audio-transcode' | 'full-transcode'
  streamStrategyLabel: null,
  streamWorkerCount: 1,
  probeSummary: null,
  selectedAudioIndex: 0,
  subtitles: [], // [{ id, label, source: 'external'|'embedded', vttText?, streamIndex?, url? }]
  activeSubtitleId: null,
  subtitleOffset: 0,
  abLoop: { a: null, b: null },
  aspectMode: prefs.aspectMode,
  loopMode: prefs.loopMode,
  playbackRate: prefs.playbackRate,
  subtitleSize: prefs.subtitleSize,
  workerCount: prefs.workerCount ?? 'auto',
  effectiveVolume: Math.min(2, (prefs.volume ?? 1) * (prefs.boost ?? 1)),
  lastNonZeroVolume: 1,
  hideControlsTimer: null,
  isScrubbing: false,
  deferredInstallPrompt: null,
  lastResumeSaveAt: 0,
  dragCounter: 0,
};

// ============================================================================
// Initialization
// ============================================================================

function hydrateIcons() {
  document.querySelectorAll('[data-icon]').forEach((node) => {
    const key = node.getAttribute('data-icon');
    if (ICONS[key]) {
      node.innerHTML = ICONS[key];
    }
  });
}

function initPreferencesUI() {
  els.fileInput.accept = buildFilePickerAccept();
  if (els.workerCoresHint && navigator.hardwareConcurrency) {
    els.workerCoresHint.textContent = `· ${navigator.hardwareConcurrency} cores`;
  }
  applyVolumeLevel(state.effectiveVolume, false);
  applyPlaybackRate(state.playbackRate, false);
  applyAspectMode(state.aspectMode, false);
  applyLoopMode(state.loopMode, false);
  applySubtitleSize(state.subtitleSize, false);
  applyWorkerCount(state.workerCount, false);
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator && import.meta.env.PROD) {
    navigator.serviceWorker.register('./sw.js').catch(() => {
      // Non-fatal in restricted environments
    });
  }
}

// ============================================================================
// Toasts & Visual Feedback
// ============================================================================

function showToast(message, options = {}) {
  const { actionLabel, onAction, duration = 3600 } = options;
  const toast = document.createElement('div');
  toast.className = 'toast';

  const text = document.createElement('span');
  text.textContent = message;
  toast.appendChild(text);

  if (actionLabel && typeof onAction === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = actionLabel;
    btn.addEventListener('click', () => {
      onAction();
      toast.remove();
    });
    toast.appendChild(btn);
  }

  els.toastRegion.innerHTML = '';
  els.toastRegion.appendChild(toast);

  window.setTimeout(() => {
    toast.remove();
  }, duration);
}

function flashCenterIcon(iconKey) {
  els.centerFeedback.innerHTML = ICONS[iconKey] || '';
  els.centerFeedback.classList.remove('is-flashing');
  // Force reflow to restart animation
  void els.centerFeedback.offsetWidth;
  els.centerFeedback.classList.add('is-flashing');
}

// ============================================================================
// Controls Auto-Hide & Overlays Management
// ============================================================================

function hasOpenOverlay() {
  return (
    !els.popoverSubtitles.hidden ||
    !els.popoverSettings.hidden ||
    !els.drawerPlaylist.hidden ||
    !els.drawerInfo.hidden ||
    !els.modalShortcuts.hidden ||
    !els.engineOverlay.hidden
  );
}

function revealControls() {
  els.app.dataset.controlsVisible = 'true';
  clearTimeout(state.hideControlsTimer);

  if (state.currentIndex === -1 || els.video.paused || hasOpenOverlay() || state.isScrubbing) {
    return;
  }

  state.hideControlsTimer = window.setTimeout(() => {
    if (!els.video.paused && !hasOpenOverlay() && !state.isScrubbing) {
      els.app.dataset.controlsVisible = 'false';
    }
  }, 2600);
}

function closeAllPopovers() {
  els.popoverSubtitles.hidden = true;
  els.popoverSettings.hidden = true;
  els.btnSubtitles.setAttribute('aria-expanded', 'false');
  els.btnSettings.setAttribute('aria-expanded', 'false');
}

function closeAllDrawers() {
  els.drawerPlaylist.hidden = true;
  els.drawerInfo.hidden = true;
  els.btnTogglePlaylist.setAttribute('aria-expanded', 'false');
  els.btnToggleInfo.setAttribute('aria-expanded', 'false');
  els.btnTogglePlaylist.classList.remove('is-active');
  els.btnToggleInfo.classList.remove('is-active');
}

function togglePopover(targetPopover, triggerBtn) {
  const willOpen = targetPopover.hidden;
  closeAllPopovers();
  if (willOpen) {
    targetPopover.hidden = false;
    triggerBtn.setAttribute('aria-expanded', 'true');
  }
  revealControls();
}

function toggleDrawer(targetDrawer, triggerBtn) {
  const willOpen = targetDrawer.hidden;
  closeAllPopovers();
  closeAllDrawers();
  if (willOpen) {
    targetDrawer.hidden = false;
    triggerBtn.setAttribute('aria-expanded', 'true');
    triggerBtn.classList.add('is-active');
  }
  revealControls();
}

// ============================================================================
// Playlist & File Ingestion
// ============================================================================

async function ingestFiles(rawFiles, options = {}) {
  const { replaceQueue = false } = options;
  const { videos, subtitles } = partitionMediaFiles(rawFiles);

  if (videos.length === 0 && subtitles.length === 0) {
    showToast('No supported video or subtitle files found.');
    return;
  }

  // If user dropped/picked only subtitles while a video is loaded, attach them right away
  if (videos.length === 0 && subtitles.length > 0) {
    if (state.currentIndex === -1) {
      showToast('Open a video first before loading a subtitle file.');
      return;
    }
    for (const subFile of subtitles) {
      await addExternalSubtitleFile(subFile, true);
    }
    return;
  }

  if (replaceQueue) {
    state.playlist = [];
    state.currentIndex = -1;
  }

  const startIndex = state.playlist.length;
  for (const file of videos) {
    const info = classifyFile(file.name);
    const matchedSubs = findMatchingSubtitles(file.name, subtitles);
    state.playlist.push({
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      file,
      name: file.name,
      size: file.size,
      ext: info.ext,
      tier: info.tier,
      sidecarSubtitles: matchedSubs,
    });
  }

  // If exactly one video and one unmatched subtitle were picked together, pair them
  if (videos.length === 1 && subtitles.length === 1 && state.playlist[startIndex].sidecarSubtitles.length === 0) {
    state.playlist[startIndex].sidecarSubtitles.push(subtitles[0]);
  }

  renderPlaylist();

  if (state.currentIndex === -1 || replaceQueue || videos.length === 1) {
    await loadPlaylistItem(startIndex);
  } else {
    showToast(`Added ${videos.length} videos to playlist.`);
  }
}

function renderPlaylist() {
  const query = (els.playlistFilter.value || '').trim().toLowerCase();
  els.playlistList.innerHTML = '';

  const total = state.playlist.length;
  els.playlistSummary.textContent = `${total} ${total === 1 ? 'video' : 'videos'}`;
  els.playlistCount.textContent = String(total);
  els.playlistCount.hidden = total === 0;

  if (total === 0) {
    const emptyLi = document.createElement('li');
    emptyLi.className = 'info-empty';
    emptyLi.style.padding = '12px';
    emptyLi.textContent = 'No videos in queue. Open files or drop a folder to build a playlist.';
    els.playlistList.appendChild(emptyLi);
    return;
  }

  state.playlist.forEach((item, idx) => {
    if (query && !item.name.toLowerCase().includes(query)) return;

    const li = document.createElement('li');
    li.className = `playlist-item${idx === state.currentIndex ? ' is-active' : ''}`;
    li.dataset.index = String(idx);

    const main = document.createElement('div');
    main.className = 'playlist-item-main';

    const nameEl = document.createElement('div');
    nameEl.className = 'playlist-item-name';
    nameEl.textContent = item.name;
    nameEl.title = item.name;

    const metaEl = document.createElement('div');
    metaEl.className = 'playlist-item-meta';
    const subTag = item.sidecarSubtitles.length > 0 ? ` · CC` : '';
    metaEl.textContent = `${item.ext} · ${formatFileSize(item.size)}${subTag}`;

    main.append(nameEl, metaEl);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'playlist-item-remove';
    removeBtn.title = 'Remove from playlist';
    removeBtn.setAttribute('aria-label', `Remove ${item.name}`);
    removeBtn.innerHTML = ICONS.close;
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      removePlaylistItem(idx);
    });

    li.addEventListener('click', () => {
      loadPlaylistItem(idx);
    });

    li.append(main, removeBtn);
    els.playlistList.appendChild(li);
  });
}

function removePlaylistItem(index) {
  if (index < 0 || index >= state.playlist.length) return;
  const removingCurrent = index === state.currentIndex;
  state.playlist.splice(index, 1);

  if (state.playlist.length === 0) {
    resetToEmptyState();
    return;
  }

  if (removingCurrent) {
    const nextIdx = Math.min(index, state.playlist.length - 1);
    loadPlaylistItem(nextIdx);
  } else {
    if (index < state.currentIndex) state.currentIndex -= 1;
    renderPlaylist();
  }
}

function resetToEmptyState() {
  state.loadToken += 1;
  ffmpegEngine.cancel();
  hideEngineOverlay();
  cleanupMediaResources();
  state.playlist = [];
  state.currentIndex = -1;
  state.probeSummary = null;
  state.engineMode = 'idle';
  state.streamStrategyLabel = null;
  state.streamWorkerCount = 1;
  state.abLoop = { a: null, b: null };
  els.app.classList.add('is-empty');
  els.emptyState.hidden = false;
  els.controlsDock.hidden = true;
  els.mediaTitleGroup.hidden = true;
  els.btnExportMp4.hidden = true;
  renderPlaylist();
  renderMediaInfo();
  renderSubtitleMenu();
}

// ============================================================================
// Hybrid Playback Engine (Native Hardware + FFmpeg.wasm Compatibility)
// ============================================================================

function cleanupMediaResources() {
  if (state.activeStreamPlayer) {
    state.activeStreamPlayer.destroy().catch(() => {});
    state.activeStreamPlayer = null;
  }
  if (state.activeAudioCompanion) {
    state.activeAudioCompanion.destroy().catch(() => {});
    state.activeAudioCompanion = null;
  }

  els.video.pause();
  els.video.removeAttribute('src');
  els.video.load();

  if (state.activeObjectUrl) {
    URL.revokeObjectURL(state.activeObjectUrl);
    state.activeObjectUrl = null;
  }
  state.convertedBlob = null;

  clearActiveTrackElements();
  state.subtitles.forEach((s) => {
    if (s.url) URL.revokeObjectURL(s.url);
  });
  state.subtitles = [];
  state.activeSubtitleId = null;
  state.subtitleOffset = 0;
  els.subDelayValue.textContent = '0.0s';
}

function showEngineOverlay(title, subtitle, percent = 0, detail = 'Local · Offline') {
  els.engineOverlay.hidden = false;
  els.engineOverlayTitle.textContent = title;
  els.engineOverlaySubtitle.textContent = subtitle;
  els.engineProgressFill.style.width = `${percent}%`;
  els.engineProgressPct.textContent = `${percent}%`;
  els.engineProgressDetail.textContent = detail;
}

function hideEngineOverlay() {
  els.engineOverlay.hidden = true;
}

function updateEngineBadge(text, isFfmpeg = false) {
  els.engineBadge.textContent = text;
  els.engineBadge.classList.toggle('is-ffmpeg', isFfmpeg);
  els.engineBadge.hidden = !text;
}

async function loadPlaylistItem(index) {
  const item = state.playlist[index];
  if (!item) return;

  const token = ++state.loadToken;
  if (ffmpegEngine.busy) {
    ffmpegEngine.cancel();
  }

  cleanupMediaResources();

  state.currentIndex = index;
  state.probeSummary = null;
  state.streamStrategyLabel = null;
  state.streamWorkerCount = 1;
  state.selectedAudioIndex = 0;
  state.abLoop = { a: null, b: null };
  updateAbLoopUI();

  els.app.classList.remove('is-empty');
  els.emptyState.hidden = true;
  els.controlsDock.hidden = false;
  els.mediaTitleGroup.hidden = false;
  els.mediaTitle.textContent = item.name;
  els.mediaTitle.title = item.name;
  els.btnExportMp4.hidden = true;

  renderPlaylist();
  revealControls();

  // Load any sidecar subtitle files matched with this video
  for (let i = 0; i < item.sidecarSubtitles.length; i += 1) {
    await addExternalSubtitleFile(item.sidecarSubtitles[i], i === 0);
  }

  if (token !== state.loadToken) return;

  if (item.tier === 'ffmpeg') {
    await startFfmpegPlayback(item, token);
    return;
  }

  // Direct Native (MP4/WebM/MOV/OGV) or Hybrid Matroska (MKV)
  await startNativePlayback(item, token);
}

async function startNativePlayback(item, token) {
  state.engineMode = 'native';
  updateEngineBadge(`${item.ext} · Native`, false);
  renderMediaInfo();

  const objectUrl = URL.createObjectURL(item.file);
  state.activeObjectUrl = objectUrl;
  els.video.src = objectUrl;
  els.video.playbackRate = state.playbackRate;

  const outcome = await waitForVideoReady(els.video, token);
  if (token !== state.loadToken) return;

  if (!outcome.ok) {
    // Native decoding failed or yielded no video track — automatically engage FFmpeg.wasm!
    showToast(`${item.ext} needs compatibility engine — converting locally…`);
    await startFfmpegPlayback(item, token);
    return;
  }

  applyResumeIfAvailable(item.file);
  await tryPlayVideo();
  renderMediaInfo();
  updateMediaSession(item);

  // For MKV containers, probe tracks in the background to uncover AC-3/DTS audio & embedded subtitles
  if (item.tier === 'hybrid') {
    inspectHybridTracksInBackground(item, token);
  }
}

async function startMkvAudioCompanion(item, token, audioStreamIndex = 0) {
  if (state.activeAudioCompanion) {
    await state.activeAudioCompanion.destroy();
    state.activeAudioCompanion = null;
  }

  const companion = new MkvAudioCompanion(els.video, ffmpegEngine);
  state.activeAudioCompanion = companion;

  try {
    updateEngineBadge(`${item.ext} · Starting Audio…`, true);
    const baseVolume = Math.min(1, state.effectiveVolume);
    const isMuted = state.effectiveVolume === 0;

    await companion.start(item.file, {
      audioStreamIndex,
      volume: baseVolume,
      muted: isMuted,
      onStatus: (msg) => {
        if (token !== state.loadToken) return;
        updateEngineBadge(`${item.ext} · ${msg.slice(0, 24)}`, true);
      },
      onBufferUpdate: ({ complete }) => {
        if (token !== state.loadToken) return;
        updateEngineBadge(
          complete ? `${item.ext} · Native + Audio` : `${item.ext} · Native + Live Audio`,
          true
        );
      },
      onError: (err) => {
        if (token !== state.loadToken) return;
        const msg = err?.message || '';
        if (msg && !msg.toLowerCase().includes('closed') && !msg.toLowerCase().includes('terminated')) {
          showToast(`Audio stream notice: ${msg.slice(0, 140)}`, { duration: 4500 });
        }
      },
    });

    if (token !== state.loadToken || state.activeAudioCompanion !== companion) {
      await companion.destroy();
      return false;
    }

    state.engineMode = 'native-audio-companion';
    state.selectedAudioIndex = audioStreamIndex;
    applyVolumeLevel(state.effectiveVolume, false);
    updateEngineBadge(`${item.ext} · Native + Live Audio`, true);
    renderMediaInfo();
    showToast('Live AAC audio synced (zero-copy native video)');
    return true;
  } catch {
    await companion.destroy();
    if (state.activeAudioCompanion === companion) state.activeAudioCompanion = null;
    els.video.muted = state.effectiveVolume === 0;
    return false;
  }
}

async function inspectHybridTracksInBackground(item, token) {
  let switchedAudio = false;

  const engageAudioFix = async (reason, probe = state.probeSummary) => {
    if (switchedAudio || token !== state.loadToken || state.engineMode !== 'native') return;
    switchedAudio = true;
    showToast(`${reason} — starting live synced audio…`, { duration: 3600 });

    // Prefer zero-copy MkvAudioCompanion: keeps native hardware <video> directly from disk
    // (works effortlessly on 9 GB–50 GB+ 4K/1080p MKVs!) while streaming synced AAC audio.
    const companionOk = await startMkvAudioCompanion(item, token, state.selectedAudioIndex);
    if (companionOk || token !== state.loadToken) return;

    // Fallback to full cluster-sliced MSE video+audio stream if companion could not start
    await startFfmpegPlayback(item, token, {
      probeSummary: probe,
      audioStreamIndex: state.selectedAudioIndex,
    });
  };

  // Runtime silent-audio watchdog: if native MKV plays > 0.6s with zero decoded audio bytes, auto-fix!
  window.setTimeout(() => {
    if (switchedAudio || token !== state.loadToken || state.engineMode !== 'native') return;
    const decodedAudio = els.video.webkitAudioDecodedByteCount;
    const hasProbedAudio = !state.probeSummary || state.probeSummary.audioStreams.length > 0;
    if (
      typeof decodedAudio === 'number' &&
      decodedAudio === 0 &&
      hasProbedAudio &&
      !els.video.paused &&
      els.video.currentTime > 0.6
    ) {
      engageAudioFix('Silent MKV audio detected');
    }
  }, 1800);

  try {
    const probe = await ffmpegEngine.probeHeader(item.file);
    if (token !== state.loadToken) return;

    state.probeSummary = probe;
    registerEmbeddedSubtitles(probe);
    renderMediaInfo();

    if (needsNativeAudioFix(probe, state.selectedAudioIndex)) {
      const audioCodec = probe.audioStreams[state.selectedAudioIndex]?.codec?.toUpperCase() || 'Audio';
      await engageAudioFix(`${audioCodec} audio detected`, probe);
    }
  } catch {
    // Non-fatal; runtime silent-audio watchdog above still protects playback
  }
}

async function startFfmpegPlayback(item, token, options = {}) {
  const {
    probeSummary = state.probeSummary,
    audioStreamIndex = 0,
    forceFullTranscode = false,
    preferFullConvert = false,
  } = options;

  if (state.activeAudioCompanion) {
    await state.activeAudioCompanion.destroy();
    state.activeAudioCompanion = null;
    els.video.muted = state.effectiveVolume === 0;
  }

  if (state.activeStreamPlayer) {
    await state.activeStreamPlayer.destroy();
    state.activeStreamPlayer = null;
  }

  const knownDuration = Number.isFinite(els.video.duration) ? els.video.duration : 0;

  // Prefer real-time progressive MSE streaming (instant start after first 4s chunk, no full-file wait!)
  if (!preferFullConvert && isMseSupported()) {
    const alreadyWarm = ffmpegEngine.isLoaded;
    showEngineOverlay(
      `Streaming ${item.ext} video`,
      alreadyWarm ? 'Starting real-time stream…' : 'Loading offline media engine…',
      alreadyWarm ? 60 : 8,
      alreadyWarm ? 'First chunk · ~1–2s' : formatFileSize(item.size)
    );

    const streamPlayer = new MseStreamPlayer(els.video, ffmpegEngine);
    state.activeStreamPlayer = streamPlayer;

    try {
      const result = await streamPlayer.start(item.file, {
        probeSummary,
        audioStreamIndex,
        forceFullTranscode,
        knownDuration,
        workerCount: state.workerCount,
        onStatus: (statusText) => {
          if (token !== state.loadToken) return;
          els.engineOverlaySubtitle.textContent = statusText;
        },
        onLoadProgress: ({ percent, detail }) => {
          if (token !== state.loadToken) return;
          const clamped = Math.max(4, Math.min(95, percent));
          els.engineProgressFill.style.width = `${clamped}%`;
          els.engineProgressPct.textContent = `${clamped}%`;
          if (detail) els.engineProgressDetail.textContent = detail;
        },
        onBufferUpdate: ({ bufferedEnd, duration, complete, isBuffering }) => {
          if (token !== state.loadToken) return;
          updateTimelineUI();
          if (isBuffering && !complete) {
            updateEngineBadge(`${item.ext} · Buffering next chunk…`, true);
          } else if (complete) {
            updateEngineBadge(`${item.ext} · Live Stream`, true);
          } else if (duration > 0) {
            updateEngineBadge(
              `${item.ext} · Streaming (${formatTime(bufferedEnd)} / ${formatTime(duration)})`,
              true
            );
          } else {
            updateEngineBadge(`${item.ext} · Live Stream`, true);
          }
        },
        onError: (streamErr) => {
          if (token !== state.loadToken) return;
          const msg = streamErr?.message || '';
          if (msg && !msg.toLowerCase().includes('closed') && !msg.toLowerCase().includes('terminated')) {
            showToast(`Stream notice: ${msg.slice(0, 140)}`, { duration: 4500 });
          }
        },
      });

      if (!result || token !== state.loadToken) {
        await streamPlayer.destroy();
        if (state.activeStreamPlayer === streamPlayer) state.activeStreamPlayer = null;
        return;
      }

      hideEngineOverlay();
      if (state.activeObjectUrl) {
        URL.revokeObjectURL(state.activeObjectUrl);
        state.activeObjectUrl = null;
      }

      state.engineMode = 'live-stream';
      state.streamStrategyLabel = result.strategy?.label || null;
      state.streamWorkerCount = result.workerCount || 1;
      state.selectedAudioIndex = audioStreamIndex;
      if (result.probeSummary) {
        state.probeSummary = result.probeSummary;
        registerEmbeddedSubtitles(result.probeSummary);
      }

      els.btnExportMp4.hidden = false;
      els.video.playbackRate = state.playbackRate;
      updateEngineBadge(`${item.ext} · Live Stream`, true);

      applyResumeIfAvailable(item.file);
      await tryPlayVideo();
      renderMediaInfo();
      updateMediaSession(item);
      const workerTag =
        result.workerCount > 1 ? ` (${result.workerCount}× parallel workers)` : '';
      showToast(`Live streaming via ${result.strategy.label}${workerTag}`);
      return;
    } catch (mseErr) {
      await streamPlayer.destroy();
      if (state.activeStreamPlayer === streamPlayer) state.activeStreamPlayer = null;
      if (token !== state.loadToken) return;
      const errMsg = String(mseErr?.message || '');
      if (errMsg.toLowerCase().includes('terminated')) {
        hideEngineOverlay();
        return;
      }
      // Gracefully fall back to full-file MP4 conversion if MSE rejected this container/codec
      els.engineOverlaySubtitle.textContent = 'Switching to compatibility conversion…';
    }
  }

  showEngineOverlay(
    `Converting ${item.ext} video`,
    'Starting offline FFmpeg WebAssembly engine…',
    4,
    formatFileSize(item.size)
  );

  try {
    const result = await ffmpegEngine.preparePlayableMp4(item.file, {
      probeSummary,
      audioStreamIndex,
      forceFullTranscode,
      knownDuration,
      onStatus: (statusText) => {
        if (token !== state.loadToken) return;
        els.engineOverlaySubtitle.textContent = statusText;
      },
      onProgress: ({ percent, timeSec, detailOverride, strategy }) => {
        if (token !== state.loadToken) return;
        const clamped = Math.max(2, Math.min(99, percent));
        els.engineProgressFill.style.width = `${clamped}%`;
        els.engineProgressPct.textContent = `${percent}%`;
        els.engineProgressDetail.textContent =
          detailOverride || `${strategy.label} · ${formatTime(timeSec)}`;
      },
    });

    if (token !== state.loadToken) {
      URL.revokeObjectURL(result.url);
      return;
    }

    hideEngineOverlay();

    if (state.activeObjectUrl) {
      URL.revokeObjectURL(state.activeObjectUrl);
    }

    state.activeObjectUrl = result.url;
    state.convertedBlob = result.blob;
    state.engineMode = result.strategy.mode;
    state.selectedAudioIndex = audioStreamIndex;

    if (result.probeSummary) {
      state.probeSummary = result.probeSummary;
      registerEmbeddedSubtitles(result.probeSummary);
    }

    els.btnExportMp4.hidden = false;
    updateEngineBadge(`${item.ext} · ${result.strategy.label}`, true);

    els.video.src = result.url;
    els.video.playbackRate = state.playbackRate;

    const ready = await waitForVideoReady(els.video, token);
    if (token !== state.loadToken) return;

    if (!ready.ok) {
      showToast('Converted stream could not be played. Try Compatibility Transcode in settings.');
      return;
    }

    applyResumeIfAvailable(item.file);
    await tryPlayVideo();
    renderMediaInfo();
    updateMediaSession(item);
    showToast(`Ready via ${result.strategy.label}`);
  } catch (err) {
    if (token !== state.loadToken) return;
    hideEngineOverlay();
    const msg = err?.message || 'Unable to decode this file.';
    if (!msg.toLowerCase().includes('terminated')) {
      showToast(`Playback error: ${msg.slice(0, 180)}`, { duration: 7000 });
    }
  }
}

function waitForVideoReady(video, token) {
  return new Promise((resolve) => {
    let settled = false;

    const finish = (ok, reason = '') => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ok, reason });
    };

    const onLoadedMetadata = () => {
      if (token !== state.loadToken) {
        finish(false, 'stale');
        return;
      }
      // If video has zero dimensions, container may hold an unsupported video codec
      if (video.videoWidth === 0 && video.videoHeight === 0) {
        finish(false, 'no-video-track');
        return;
      }
      finish(true);
    };

    const onError = () => {
      finish(false, 'media-error');
    };

    const timer = window.setTimeout(() => {
      finish(false, 'timeout');
    }, 15000);

    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener('loadedmetadata', onLoadedMetadata);
      video.removeEventListener('error', onError);
    };

    video.addEventListener('loadedmetadata', onLoadedMetadata, { once: true });
    video.addEventListener('error', onError, { once: true });
  });
}

async function tryPlayVideo() {
  try {
    await audioBoost.resumeIfSuspended();
    await els.video.play();
  } catch {
    // Autoplay may be blocked before gesture; user can press Play
  }
}

function applyResumeIfAvailable(file) {
  const resume = getResumePosition(file);
  if (!resume) return;
  if (Number.isFinite(els.video.duration) && resume.time < els.video.duration - 4) {
    els.video.currentTime = resume.time;
    showToast(`Resumed at ${formatTime(resume.time)}`, {
      actionLabel: 'Start over',
      onAction: () => {
        els.video.currentTime = 0;
        clearResumePosition(file);
      },
      duration: 5000,
    });
  }
}

// ============================================================================
// Subtitles (External SRT/VTT/ASS & Embedded MKV Extraction)
// ============================================================================

function clearActiveTrackElements() {
  els.video.querySelectorAll('track').forEach((t) => t.remove());
}

async function addExternalSubtitleFile(file, activate = true) {
  try {
    const rawText = await file.text();
    const vttText = convertToVttText(rawText, file.name);
    const track = {
      id: `ext_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      label: file.name,
      source: 'external',
      vttText,
      url: null,
    };
    state.subtitles.push(track);
    if (activate) {
      activateSubtitleTrack(track.id);
      showToast(`Loaded subtitles: ${file.name}`);
    } else {
      renderSubtitleMenu();
    }
  } catch {
    showToast(`Could not parse subtitle file: ${file.name}`);
  }
}

function registerEmbeddedSubtitles(probeSummary) {
  if (!probeSummary?.subtitleStreams?.length) {
    renderSubtitleMenu();
    return;
  }

  // Avoid duplicates if probed twice
  const existingStreams = new Set(
    state.subtitles.filter((s) => s.source === 'embedded').map((s) => s.streamIndex)
  );

  probeSummary.subtitleStreams.forEach((stream) => {
    if (!stream.extractable || existingStreams.has(stream.relativeIndex)) return;
    state.subtitles.push({
      id: `emb_${stream.relativeIndex}`,
      label: formatTrackLabel(stream, 'Subtitle'),
      source: 'embedded',
      streamIndex: stream.relativeIndex,
      vttText: null,
      url: null,
    });
  });

  renderSubtitleMenu();
}

async function activateSubtitleTrack(trackId) {
  clearActiveTrackElements();

  if (!trackId) {
    state.activeSubtitleId = null;
    els.btnSubtitles.classList.remove('is-active');
    renderSubtitleMenu();
    return;
  }

  const track = state.subtitles.find((t) => t.id === trackId);
  if (!track) return;

  // Lazy-extract embedded MKV/MP4 subtitle stream via FFmpeg.wasm
  if (track.source === 'embedded' && !track.vttText) {
    const item = state.playlist[state.currentIndex];
    if (!item) return;
    showToast('Extracting embedded subtitles…', { duration: 2500 });
    try {
      track.vttText = await ffmpegEngine.extractSubtitle(item.file, track.streamIndex);
    } catch {
      showToast('Could not extract this embedded subtitle track.');
      return;
    }
  }

  if (track.url) URL.revokeObjectURL(track.url);
  const shifted = shiftVttTimestamps(track.vttText, state.subtitleOffset);
  track.url = createVttBlobUrl(shifted);

  const trackEl = document.createElement('track');
  trackEl.kind = 'subtitles';
  trackEl.label = track.label;
  trackEl.src = track.url;
  trackEl.default = true;
  els.video.appendChild(trackEl);

  // Force showing mode on newly added text track
  window.requestAnimationFrame(() => {
    Array.from(els.video.textTracks).forEach((tt, idx, arr) => {
      tt.mode = idx === arr.length - 1 ? 'showing' : 'disabled';
    });
  });

  state.activeSubtitleId = track.id;
  els.btnSubtitles.classList.add('is-active');
  renderSubtitleMenu();
}

function renderSubtitleMenu() {
  els.subtitleTrackList.innerHTML = '';

  const offBtn = document.createElement('button');
  offBtn.type = 'button';
  offBtn.className = `popover-item${state.activeSubtitleId === null ? ' is-active' : ''}`;
  offBtn.innerHTML = `<span>Off</span>`;
  offBtn.addEventListener('click', () => activateSubtitleTrack(null));
  els.subtitleTrackList.appendChild(offBtn);

  state.subtitles.forEach((sub) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `popover-item${state.activeSubtitleId === sub.id ? ' is-active' : ''}`;

    const labelSpan = document.createElement('span');
    labelSpan.textContent = sub.label;
    labelSpan.style.overflow = 'hidden';
    labelSpan.style.textOverflow = 'ellipsis';
    labelSpan.style.whiteSpace = 'nowrap';

    const tag = document.createElement('span');
    tag.className = 'popover-item-tag';
    tag.textContent = sub.source === 'embedded' ? 'EMBED' : 'FILE';

    btn.append(labelSpan, tag);
    btn.addEventListener('click', () => activateSubtitleTrack(sub.id));
    els.subtitleTrackList.appendChild(btn);
  });
}

function adjustSubtitleDelay(delta) {
  state.subtitleOffset = Math.round((state.subtitleOffset + delta) * 10) / 10;
  els.subDelayValue.textContent = `${state.subtitleOffset > 0 ? '+' : ''}${state.subtitleOffset.toFixed(1)}s`;
  if (state.activeSubtitleId) {
    activateSubtitleTrack(state.activeSubtitleId);
  }
}

// ============================================================================
// Media Info & Track Inspector Drawer
// ============================================================================

function renderMediaInfo() {
  const item = state.playlist[state.currentIndex];
  if (!item) {
    els.infoEngineSubtitle.textContent = 'No media loaded';
    els.infoDrawerBody.innerHTML = `<div class="info-empty">Load a video to inspect container, codec, and track details.</div>`;
    return;
  }

  const modeLabels = {
    native: 'Native Hardware Playback',
    'native-audio-companion': 'Native Video + Live AAC Audio (Zero-Copy)',
    'live-stream': 'Real-Time FFmpeg Stream (MSE)',
    remux: 'FFmpeg Fast Remux',
    'audio-transcode': 'FFmpeg Audio Convert',
    'full-transcode': 'FFmpeg Universal Transcode',
  };

  els.infoEngineSubtitle.textContent = modeLabels[state.engineMode] || 'Active';

  const probe = state.probeSummary;
  const vStream = probe?.videoStreams?.[0];
  const aStream = probe?.audioStreams?.[state.selectedAudioIndex] || probe?.audioStreams?.[0];

  const width = els.video.videoWidth || vStream?.width || 0;
  const height = els.video.videoHeight || vStream?.height || 0;
  const resolution = width && height ? `${width} × ${height}` : 'Detecting…';
  const rawDuration = Number.isFinite(els.video.duration) && els.video.duration > 0
    ? els.video.duration
    : probe?.duration || 0;
  const durationLabel = rawDuration > 0 ? formatTime(rawDuration) : 'Calculating…';

  const isHevcSource = vStream && (vStream.codec === 'hevc' || vStream.codec === 'h265');
  const hwHevcSupported = isHevcSource ? browserSupportsHevcMse() : false;
  const pipelineLabel = state.streamStrategyLabel
    ? state.streamWorkerCount > 1
      ? `${state.streamStrategyLabel} (${state.streamWorkerCount}× Workers)`
      : state.streamStrategyLabel
    : null;

  els.infoDrawerBody.innerHTML = '';

  const overview = document.createElement('section');
  overview.innerHTML = `
    <h3 class="info-section-title">File & Stream</h3>
    <div class="info-kv-list">
      <div class="info-kv"><span>File</span><span class="mono-text">${escapeHtml(item.name)}</span></div>
      <div class="info-kv"><span>Format</span><span class="mono-text">${escapeHtml(item.ext)}</span></div>
      <div class="info-kv"><span>Size</span><span class="mono-text">${formatFileSize(item.size)}</span></div>
      <div class="info-kv"><span>Resolution</span><span class="mono-text">${resolution}</span></div>
      <div class="info-kv"><span>Duration</span><span class="mono-text">${durationLabel}</span></div>
      ${vStream ? `<div class="info-kv"><span>Video Codec</span><span class="mono-text">${escapeHtml(vStream.codec.toUpperCase())}${vStream.fps ? ` · ${vStream.fps} fps` : ''}</span></div>` : ''}
      ${aStream ? `<div class="info-kv"><span>Audio Codec</span><span class="mono-text">${escapeHtml(formatTrackLabel(aStream, 'Audio'))}</span></div>` : ''}
      ${pipelineLabel ? `<div class="info-kv"><span>Engine Pipeline</span><span class="mono-text">${escapeHtml(pipelineLabel)}</span></div>` : ''}
      ${isHevcSource ? `<div class="info-kv"><span>Hardware HEVC</span><span class="mono-text">${hwHevcSupported ? 'Supported' : 'Unavailable (Software)'}</span></div>` : ''}
    </div>
  `;
  els.infoDrawerBody.appendChild(overview);

  // Audio tracks section (when probed)
  if (probe?.audioStreams?.length > 1) {
    const audioSec = document.createElement('section');
    const title = document.createElement('h3');
    title.className = 'info-section-title';
    title.textContent = `Audio Tracks (${probe.audioStreams.length})`;

    const list = document.createElement('div');
    list.className = 'track-btn-list';

    probe.audioStreams.forEach((stream) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `track-btn${stream.relativeIndex === state.selectedAudioIndex ? ' is-active' : ''}`;
      btn.innerHTML = `<span>${escapeHtml(formatTrackLabel(stream, 'Audio'))}</span><span class="mono-text">#${stream.relativeIndex + 1}</span>`;
      btn.addEventListener('click', async () => {
        if (
          stream.relativeIndex === state.selectedAudioIndex &&
          state.engineMode !== 'native'
        ) {
          return;
        }
        // Instant zero-copy audio track switching for MKVs playing natively!
        if (
          item.ext === 'MKV' &&
          (state.engineMode === 'native' || state.engineMode === 'native-audio-companion')
        ) {
          const ok = await startMkvAudioCompanion(item, state.loadToken, stream.relativeIndex);
          if (ok) return;
        }
        startFfmpegPlayback(item, state.loadToken, {
          probeSummary: probe,
          audioStreamIndex: stream.relativeIndex,
        });
      });
      list.appendChild(btn);
    });

    audioSec.append(title, list);
    els.infoDrawerBody.appendChild(audioSec);
  }

  // Deep inspection & engine action buttons
  const actionsSec = document.createElement('section');
  const actionsTitle = document.createElement('h3');
  actionsTitle.className = 'info-section-title';
  actionsTitle.textContent = 'Engine Actions';

  const actionStack = document.createElement('div');
  actionStack.className = 'track-btn-list';

  if (!probe) {
    const probeBtn = document.createElement('button');
    probeBtn.type = 'button';
    probeBtn.className = 'btn-full-action';
    probeBtn.textContent = 'Inspect Codecs & Embedded Tracks';
    probeBtn.addEventListener('click', async () => {
      probeBtn.disabled = true;
      probeBtn.textContent = 'Inspecting streams…';
      try {
        const result = await ffmpegEngine.probeHeader(item.file, (status) => {
          probeBtn.textContent = status;
        });
        state.probeSummary = result;
        registerEmbeddedSubtitles(result);
        renderMediaInfo();
      } catch (err) {
        showToast(`Stream inspection failed: ${err?.message || 'Unknown error'}`);
        probeBtn.disabled = false;
        probeBtn.textContent = 'Inspect Codecs & Embedded Tracks';
      }
    });
    actionStack.appendChild(probeBtn);
  }

  const transcodeBtn = document.createElement('button');
  transcodeBtn.type = 'button';
  transcodeBtn.className = 'btn-full-action';
  transcodeBtn.textContent =
    item.ext === 'MKV' && state.engineMode === 'native'
      ? 'Enable Live Synced Audio (Zero-Copy)'
      : 'Fix Audio / Re-encode via FFmpeg';
  transcodeBtn.addEventListener('click', async () => {
    if (item.ext === 'MKV' && state.engineMode === 'native') {
      const ok = await startMkvAudioCompanion(item, state.loadToken, state.selectedAudioIndex);
      if (ok) return;
    }
    startFfmpegPlayback(item, state.loadToken, {
      probeSummary: state.probeSummary,
      audioStreamIndex: state.selectedAudioIndex,
    });
  });
  actionStack.appendChild(transcodeBtn);

  if (state.convertedBlob) {
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn-full-action';
    saveBtn.textContent = 'Save Browser-Compatible MP4';
    saveBtn.addEventListener('click', exportConvertedMp4);
    actionStack.appendChild(saveBtn);
  }

  actionsSec.append(actionsTitle, actionStack);
  els.infoDrawerBody.appendChild(actionsSec);
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ============================================================================
// Playback Controls, Volume/Boost, Speed, Aspect Ratio, A-B Loop, Screenshot
// ============================================================================

function togglePlayPause(flash = true) {
  if (state.currentIndex === -1) return;
  if (els.video.paused) {
    tryPlayVideo();
    if (flash) flashCenterIcon('play');
  } else {
    els.video.pause();
    if (flash) flashCenterIcon('pause');
  }
}

function seekBy(seconds) {
  if (!Number.isFinite(els.video.duration)) return;
  const next = Math.max(0, Math.min(els.video.duration, els.video.currentTime + seconds));
  els.video.currentTime = next;
  revealControls();
}

function stepFrame(direction) {
  if (!Number.isFinite(els.video.duration)) return;
  els.video.pause();
  const fps = state.probeSummary?.videoStreams?.[0]?.fps || 30;
  const frameDuration = 1 / Math.max(10, Math.min(120, fps));
  els.video.currentTime = Math.max(
    0,
    Math.min(els.video.duration, els.video.currentTime + direction * frameDuration)
  );
  showToast(`Frame ${direction > 0 ? '+1' : '-1'} (${formatTime(els.video.currentTime)})`, {
    duration: 1200,
  });
}

function applyVolumeLevel(level, persist = true) {
  const clamped = Math.max(0, Math.min(2, Number(level) || 0));
  state.effectiveVolume = clamped;
  if (clamped > 0) state.lastNonZeroVolume = clamped;

  const baseVolume = Math.min(1, clamped);
  const boost = clamped > 1 ? clamped : 1;

  if (state.activeAudioCompanion) {
    els.video.muted = true;
    state.activeAudioCompanion.setVolume(baseVolume, clamped === 0);
    audioBoost.setBoost(boost, state.activeAudioCompanion.audioElement);
  } else {
    els.video.muted = clamped === 0;
    els.video.volume = baseVolume;
    audioBoost.setBoost(boost, els.video);
  }

  els.volumeSlider.value = String(clamped);
  const pct = Math.round(clamped * 100);
  els.volumeReadout.textContent = `${pct}%`;
  els.volumeReadout.classList.toggle('is-boosted', pct > 100);

  const iconKey = clamped === 0 ? 'volumeMute' : clamped < 0.55 ? 'volumeLow' : 'volumeHigh';
  els.btnMute.querySelector('.icon-slot').innerHTML = ICONS[iconKey];

  if (persist) {
    savePreferences({ volume: baseVolume, boost });
  }
}

function toggleMute() {
  if (els.video.muted || state.effectiveVolume === 0) {
    applyVolumeLevel(state.lastNonZeroVolume || 1);
  } else {
    applyVolumeLevel(0);
  }
}

function applyPlaybackRate(rate, persist = true) {
  const clamped = Math.max(0.25, Math.min(2, Number(rate) || 1));
  state.playbackRate = clamped;
  els.video.playbackRate = clamped;
  els.btnSettings.textContent = `${clamped}×`;

  els.speedGrid.querySelectorAll('button').forEach((btn) => {
    btn.classList.toggle('is-active', Number(btn.dataset.speed) === clamped);
  });

  if (persist) savePreferences({ playbackRate: clamped });
}

function applyAspectMode(mode, persist = true) {
  state.aspectMode = mode;
  els.video.classList.remove('aspect-cover', 'aspect-16-9', 'aspect-4-3', 'aspect-21-9');
  if (mode === 'cover') els.video.classList.add('aspect-cover');
  if (mode === '16/9') els.video.classList.add('aspect-16-9');
  if (mode === '4/3') els.video.classList.add('aspect-4-3');
  if (mode === '21/9') els.video.classList.add('aspect-21-9');

  els.aspectGrid.querySelectorAll('button').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.aspect === mode);
  });

  if (persist) savePreferences({ aspectMode: mode });
}

function applyLoopMode(mode, persist = true) {
  state.loopMode = mode;
  els.video.loop = mode === 'one';

  els.loopModeGroup.querySelectorAll('button').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.loop === mode);
  });

  if (persist) savePreferences({ loopMode: mode });
}

function applySubtitleSize(size, persist = true) {
  state.subtitleSize = size;
  els.app.dataset.subSize = size;
  els.subtitleSizeGroup.querySelectorAll('button').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.subSize === size);
  });
  if (persist) savePreferences({ subtitleSize: size });
}

function applyWorkerCount(pref, persist = true) {
  const normalized = pref === 'auto' ? 'auto' : Math.max(1, Math.min(8, Number(pref) || 4));
  state.workerCount = normalized;

  if (els.workerCountGrid) {
    els.workerCountGrid.querySelectorAll('button[data-workers]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.workers === String(normalized));
    });
  }

  if (persist) savePreferences({ workerCount: normalized });

  if (state.activeStreamPlayer) {
    const liveCount = state.activeStreamPlayer.setWorkerCount(normalized);
    if (liveCount !== null) {
      state.streamWorkerCount = liveCount;
      renderMediaInfo();
      if (persist) {
        showToast(`Software workers: ${liveCount}× (updated live)`);
      }
      return;
    }
  }

  if (persist) {
    const label = normalized === 'auto' ? 'Auto' : `${normalized}×`;
    showToast(`Software workers set to ${label}`);
  }
}

function cycleAbLoop() {
  if (!Number.isFinite(els.video.duration) || els.video.duration <= 0) return;
  const now = els.video.currentTime;

  if (state.abLoop.a === null) {
    state.abLoop.a = now;
    showToast(`Loop point A set at ${formatTime(now)}`);
  } else if (state.abLoop.b === null) {
    if (now <= state.abLoop.a + 0.3) {
      showToast('Point B must be after point A.');
      return;
    }
    state.abLoop.b = now;
    showToast(`A-B Loop active: ${formatTime(state.abLoop.a)} → ${formatTime(state.abLoop.b)}`);
  } else {
    state.abLoop = { a: null, b: null };
    showToast('A-B Loop cleared');
  }

  updateAbLoopUI();
}

function updateAbLoopUI() {
  const { a, b } = state.abLoop;
  const duration = els.video.duration || 0;

  els.btnAbLoop.classList.toggle('is-active', a !== null);
  els.btnAbLoop.textContent = a !== null && b === null ? 'A–?' : 'A-B';

  if (a !== null && b !== null && duration > 0) {
    const leftPct = (a / duration) * 100;
    const widthPct = ((b - a) / duration) * 100;
    els.timelineAbLoop.style.left = `${leftPct}%`;
    els.timelineAbLoop.style.width = `${widthPct}%`;
    els.timelineAbLoop.hidden = false;
  } else {
    els.timelineAbLoop.hidden = true;
  }
}

function captureScreenshot() {
  if (!els.video.videoWidth || !els.video.videoHeight) return;
  const canvas = document.createElement('canvas');
  canvas.width = els.video.videoWidth;
  canvas.height = els.video.videoHeight;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(els.video, 0, 0, canvas.width, canvas.height);

  canvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const item = state.playlist[state.currentIndex];
    const base = item ? getBaseName(item.name) : 'frame';
    a.href = url;
    a.download = `${base}_${formatTime(els.video.currentTime).replace(/:/g, '-')}.png`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 2000);
    showToast('Screenshot saved');
  }, 'image/png');
}

async function exportConvertedMp4() {
  const item = state.playlist[state.currentIndex];
  if (!item) return;

  if (!state.convertedBlob) {
    showToast('Converting full video to MP4 for download…');
    await startFfmpegPlayback(item, state.loadToken, {
      probeSummary: state.probeSummary,
      audioStreamIndex: state.selectedAudioIndex,
      preferFullConvert: true,
    });
    if (!state.convertedBlob) return;
  }

  const base = getBaseName(item.name);
  const url = URL.createObjectURL(state.convertedBlob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${base}.mp4`;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  showToast(`Saved ${base}.mp4`);
}

async function togglePip() {
  if (!document.pictureInPictureEnabled || els.video.readyState < 1) {
    showToast('Picture-in-Picture is not available right now.');
    return;
  }
  try {
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture();
    } else {
      await els.video.requestPictureInPicture();
    }
  } catch {
    showToast('Could not enter Picture-in-Picture.');
  }
}

async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await els.app.requestFullscreen();
    }
  } catch {
    // Ignore fullscreen denial
  }
}

function playNextTrack() {
  if (state.playlist.length === 0) return;
  if (state.currentIndex + 1 < state.playlist.length) {
    loadPlaylistItem(state.currentIndex + 1);
  } else if (state.loopMode === 'all') {
    loadPlaylistItem(0);
  }
}

function playPrevTrack() {
  if (state.playlist.length === 0) return;
  if (els.video.currentTime > 3) {
    els.video.currentTime = 0;
    return;
  }
  if (state.currentIndex > 0) {
    loadPlaylistItem(state.currentIndex - 1);
  } else if (state.loopMode === 'all') {
    loadPlaylistItem(state.playlist.length - 1);
  }
}

// ============================================================================
// ChromeOS Media Session API (Hardware Media Keys & Shelf Widget)
// ============================================================================

function updateMediaSession(item) {
  if (!('mediaSession' in navigator) || !item) return;

  navigator.mediaSession.metadata = new MediaMetadata({
    title: getBaseName(item.name),
    artist: `${item.ext} · ChromeOS Viewer`,
    album: formatFileSize(item.size),
    artwork: [
      { src: './icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: './icons/icon-512.png', sizes: '512x512', type: 'image/png' },
    ],
  });

  const actions = [
    ['play', () => tryPlayVideo()],
    ['pause', () => els.video.pause()],
    ['seekbackward', (d) => seekBy(-(d.seekOffset || 10))],
    ['seekforward', (d) => seekBy(d.seekOffset || 10)],
    ['previoustrack', () => playPrevTrack()],
    ['nexttrack', () => playNextTrack()],
    [
      'seekto',
      (d) => {
        if (Number.isFinite(d.seekTime)) els.video.currentTime = d.seekTime;
      },
    ],
  ];

  actions.forEach(([action, handler]) => {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {
      // Unsupported media session action
    }
  });
}

// ============================================================================
// Timeline Scrubbing
// ============================================================================

function getFractionFromPointer(clientX) {
  const rect = els.timelineTrack.getBoundingClientRect();
  if (!rect.width) return 0;
  return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
}

function updateTimelineUI() {
  const duration = els.video.duration || 0;
  const current = els.video.currentTime || 0;
  const pct = duration > 0 ? (current / duration) * 100 : 0;

  els.timelineProgress.style.width = `${pct}%`;
  els.timelineThumb.style.left = `${pct}%`;
  els.timelineTrack.setAttribute('aria-valuenow', String(Math.round(pct)));
  els.timeCurrent.textContent = formatTime(current);
  els.timeDuration.textContent = formatTime(duration);

  if (els.video.buffered.length > 0 && duration > 0) {
    const end = els.video.buffered.end(els.video.buffered.length - 1);
    els.timelineBuffered.style.width = `${Math.min(100, (end / duration) * 100)}%`;
  }
}

function setupTimelineEvents() {
  const scrubToEvent = (e) => {
    const frac = getFractionFromPointer(e.clientX);
    const duration = els.video.duration || 0;
    if (duration > 0) {
      els.video.currentTime = frac * duration;
      updateTimelineUI();
    }
  };

  els.timelineTrack.addEventListener('pointerdown', (e) => {
    state.isScrubbing = true;
    els.timelineTrack.classList.add('is-dragging');
    els.timelineTrack.setPointerCapture(e.pointerId);
    scrubToEvent(e);
  });

  els.timelineTrack.addEventListener('pointermove', (e) => {
    const frac = getFractionFromPointer(e.clientX);
    const duration = els.video.duration || 0;
    if (duration > 0) {
      els.timelineTooltip.hidden = false;
      els.timelineTooltip.style.left = `${frac * 100}%`;
      els.timelineTooltip.textContent = formatTime(frac * duration);
    }
    if (state.isScrubbing) {
      scrubToEvent(e);
    }
  });

  els.timelineTrack.addEventListener('pointerup', () => {
    state.isScrubbing = false;
    els.timelineTrack.classList.remove('is-dragging');
    revealControls();
  });

  els.timelineWrapper.addEventListener('pointerleave', () => {
    if (!state.isScrubbing) {
      els.timelineTooltip.hidden = true;
    }
  });
}

// ============================================================================
// Event Wiring
// ============================================================================

function bindEvents() {
  // Video element lifecycle
  els.video.addEventListener('play', () => {
    els.btnPlayPause.querySelector('.icon-slot').innerHTML = ICONS.pause;
    els.btnPlayPause.setAttribute('aria-label', 'Pause');
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
    revealControls();
  });

  els.video.addEventListener('pause', () => {
    els.btnPlayPause.querySelector('.icon-slot').innerHTML = ICONS.play;
    els.btnPlayPause.setAttribute('aria-label', 'Play');
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
    revealControls();
  });

  els.video.addEventListener('timeupdate', () => {
    // Enforce A-B loop segment
    if (
      state.abLoop.a !== null &&
      state.abLoop.b !== null &&
      els.video.currentTime >= state.abLoop.b
    ) {
      els.video.currentTime = state.abLoop.a;
    }

    updateTimelineUI();

    // Persist resume position every 3 seconds
    const now = Date.now();
    const item = state.playlist[state.currentIndex];
    if (item && now - state.lastResumeSaveAt > 3000) {
      state.lastResumeSaveAt = now;
      saveResumePosition(item.file, els.video.currentTime, els.video.duration);
    }
  });

  const refreshMetadataUI = () => {
    updateTimelineUI();
    updateAbLoopUI();
    renderMediaInfo();
  };

  els.video.addEventListener('loadedmetadata', refreshMetadataUI);
  els.video.addEventListener('durationchange', refreshMetadataUI);

  els.video.addEventListener('progress', updateTimelineUI);

  els.video.addEventListener('ended', () => {
    const item = state.playlist[state.currentIndex];
    if (item) clearResumePosition(item.file);
    if (state.loopMode === 'one') {
      els.video.currentTime = 0;
      tryPlayVideo();
      return;
    }
    playNextTrack();
  });

  // Click stage to toggle play/pause; double-click to toggle fullscreen
  let clickTimer = null;
  els.video.addEventListener('click', () => {
    if (!els.popoverSubtitles.hidden || !els.popoverSettings.hidden) {
      closeAllPopovers();
      return;
    }
    clearTimeout(clickTimer);
    clickTimer = window.setTimeout(() => togglePlayPause(true), 180);
  });

  els.video.addEventListener('dblclick', () => {
    clearTimeout(clickTimer);
    toggleFullscreen();
  });

  // Mouse / touch activity reveals controls
  ['pointermove', 'pointerdown'].forEach((ev) => {
    els.app.addEventListener(ev, revealControls, { passive: true });
  });

  // File & folder opening triggers
  const openFilesHandler = async () => {
    const files = await pickVideoFiles(els.fileInput);
    if (files.length > 0) await ingestFiles(files);
  };

  const openFolderHandler = async () => {
    const files = await pickVideoFolder(els.folderInput);
    if (files.length > 0) await ingestFiles(files, { replaceQueue: true });
  };

  els.btnOpenFiles.addEventListener('click', openFilesHandler);
  els.btnEmptyOpen.addEventListener('click', openFilesHandler);
  els.btnOpenFolder.addEventListener('click', openFolderHandler);
  els.btnEmptyFolder.addEventListener('click', openFolderHandler);

  els.fileInput.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (files.length > 0) await ingestFiles(files);
  });

  els.folderInput.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (files.length > 0) await ingestFiles(files, { replaceQueue: true });
  });

  els.btnLoadSubtitle.addEventListener('click', () => {
    els.subtitleInput.value = '';
    els.subtitleInput.click();
  });

  els.subtitleInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (file) await addExternalSubtitleFile(file, true);
  });

  // Offline demo video generator
  els.btnDemoVideo.addEventListener('click', async () => {
    els.btnDemoVideo.disabled = true;
    showToast('Generating offline sample clip…', { duration: 4000 });
    try {
      const { videoFile, subtitleFile } = await generateDemoMedia();
      await ingestFiles([videoFile, subtitleFile], { replaceQueue: true });
    } catch {
      showToast('MediaRecorder is unavailable in this browser context.');
    } finally {
      els.btnDemoVideo.disabled = false;
    }
  });

  // Cancel FFmpeg stream or transcode
  els.btnCancelEngine.addEventListener('click', () => {
    state.loadToken += 1;
    if (state.activeStreamPlayer) {
      state.activeStreamPlayer.destroy().catch(() => {});
      state.activeStreamPlayer = null;
    }
    if (state.activeAudioCompanion) {
      state.activeAudioCompanion.destroy().catch(() => {});
      state.activeAudioCompanion = null;
    }
    ffmpegEngine.cancel();
    hideEngineOverlay();
    showToast('Canceled');
  });

  // Transport controls
  els.btnPlayPause.addEventListener('click', () => togglePlayPause(false));
  els.btnPrev.addEventListener('click', playPrevTrack);
  els.btnNext.addEventListener('click', playNextTrack);
  els.btnSkipBack.addEventListener('click', () => seekBy(-10));
  els.btnSkipForward.addEventListener('click', () => seekBy(10));
  els.btnMute.addEventListener('click', toggleMute);
  els.volumeSlider.addEventListener('input', (e) => applyVolumeLevel(e.target.value));
  els.btnAbLoop.addEventListener('click', cycleAbLoop);
  els.btnScreenshot.addEventListener('click', captureScreenshot);
  els.btnPip.addEventListener('click', togglePip);
  els.btnFullscreen.addEventListener('click', toggleFullscreen);

  document.addEventListener('fullscreenchange', () => {
    const isFs = Boolean(document.fullscreenElement);
    els.btnFullscreen.querySelector('.icon-slot').innerHTML = isFs
      ? ICONS.exitFullscreen
      : ICONS.fullscreen;
  });

  // Popovers & Drawers
  els.btnSubtitles.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePopover(els.popoverSubtitles, els.btnSubtitles);
  });

  els.btnSettings.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePopover(els.popoverSettings, els.btnSettings);
  });

  els.btnTogglePlaylist.addEventListener('click', () => {
    toggleDrawer(els.drawerPlaylist, els.btnTogglePlaylist);
  });

  els.btnToggleInfo.addEventListener('click', () => {
    toggleDrawer(els.drawerInfo, els.btnToggleInfo);
  });

  els.btnClosePlaylist.addEventListener('click', closeAllDrawers);
  els.btnCloseInfo.addEventListener('click', closeAllDrawers);
  els.btnClearPlaylist.addEventListener('click', resetToEmptyState);
  els.playlistFilter.addEventListener('input', renderPlaylist);

  // Settings popover controls
  els.speedGrid.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-speed]');
    if (btn) applyPlaybackRate(Number(btn.dataset.speed));
  });

  els.aspectGrid.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-aspect]');
    if (btn) applyAspectMode(btn.dataset.aspect);
  });

  els.loopModeGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-loop]');
    if (btn) applyLoopMode(btn.dataset.loop);
  });

  if (els.workerCountGrid) {
    els.workerCountGrid.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-workers]');
      if (btn) applyWorkerCount(btn.dataset.workers);
    });
  }

  els.subtitleSizeGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-sub-size]');
    if (btn) applySubtitleSize(btn.dataset.subSize);
  });

  els.btnSubDelayMinus.addEventListener('click', () => adjustSubtitleDelay(-0.5));
  els.btnSubDelayPlus.addEventListener('click', () => adjustSubtitleDelay(0.5));

  els.btnForceTranscode.addEventListener('click', () => {
    const item = state.playlist[state.currentIndex];
    if (!item) return;
    closeAllPopovers();
    startFfmpegPlayback(item, state.loadToken, {
      probeSummary: state.probeSummary,
      audioStreamIndex: state.selectedAudioIndex,
    });
  });

  els.btnExportMp4.addEventListener('click', exportConvertedMp4);

  // Shortcuts modal
  els.btnShortcuts.addEventListener('click', () => {
    closeAllPopovers();
    els.modalShortcuts.hidden = !els.modalShortcuts.hidden;
  });

  els.btnCloseShortcuts.addEventListener('click', () => {
    els.modalShortcuts.hidden = true;
  });

  els.modalShortcuts.addEventListener('click', (e) => {
    if (e.target === els.modalShortcuts) els.modalShortcuts.hidden = true;
  });

  // Close popovers when clicking outside
  document.addEventListener('click', (e) => {
    if (
      !els.popoverSubtitles.hidden &&
      !els.popoverSubtitles.contains(e.target) &&
      !els.btnSubtitles.contains(e.target)
    ) {
      els.popoverSubtitles.hidden = true;
      els.btnSubtitles.setAttribute('aria-expanded', 'false');
    }
    if (
      !els.popoverSettings.hidden &&
      !els.popoverSettings.contains(e.target) &&
      !els.btnSettings.contains(e.target)
    ) {
      els.popoverSettings.hidden = true;
      els.btnSettings.setAttribute('aria-expanded', 'false');
    }
  });

  // Full-window drag and drop (videos, folders, subtitles)
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    state.dragCounter += 1;
    els.dropOverlay.hidden = false;
  });

  window.addEventListener('dragover', (e) => {
    e.preventDefault();
  });

  window.addEventListener('dragleave', (e) => {
    e.preventDefault();
    state.dragCounter = Math.max(0, state.dragCounter - 1);
    if (state.dragCounter === 0) {
      els.dropOverlay.hidden = true;
    }
  });

  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    state.dragCounter = 0;
    els.dropOverlay.hidden = true;
    const files = await extractDroppedFiles(e.dataTransfer);
    if (files.length > 0) await ingestFiles(files);
  });

  // PWA Install Prompt on ChromeOS
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    els.btnInstallPwa.hidden = false;
  });

  els.btnInstallPwa.addEventListener('click', async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    const { outcome } = await state.deferredInstallPrompt.userChoice;
    if (outcome === 'accepted') {
      els.btnInstallPwa.hidden = true;
      showToast('ChromeOS Viewer installed — open videos right from Files app!');
    }
    state.deferredInstallPrompt = null;
  });

  window.addEventListener('appinstalled', () => {
    els.btnInstallPwa.hidden = true;
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (e.target.matches('input, textarea, select')) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    const key = e.key;

    if (key === 'Escape') {
      closeAllPopovers();
      closeAllDrawers();
      els.modalShortcuts.hidden = true;
      return;
    }

    if (key === '?') {
      e.preventDefault();
      els.modalShortcuts.hidden = !els.modalShortcuts.hidden;
      return;
    }

    if (key === 'o' || key === 'O') {
      e.preventDefault();
      openFilesHandler();
      return;
    }

    if (key === 'q' || key === 'Q') {
      e.preventDefault();
      toggleDrawer(els.drawerPlaylist, els.btnTogglePlaylist);
      return;
    }

    if (key === 'i' || key === 'I') {
      e.preventDefault();
      toggleDrawer(els.drawerInfo, els.btnToggleInfo);
      return;
    }

    if (state.currentIndex === -1) return;

    switch (key) {
      case ' ':
      case 'k':
      case 'K':
        e.preventDefault();
        togglePlayPause(true);
        break;
      case 'ArrowLeft':
        e.preventDefault();
        seekBy(-5);
        break;
      case 'ArrowRight':
        e.preventDefault();
        seekBy(5);
        break;
      case 'j':
      case 'J':
        e.preventDefault();
        seekBy(-10);
        break;
      case 'l':
      case 'L':
        e.preventDefault();
        seekBy(10);
        break;
      case 'ArrowUp':
        e.preventDefault();
        applyVolumeLevel(state.effectiveVolume + 0.1);
        showToast(`Volume ${Math.round(state.effectiveVolume * 100)}%`, { duration: 1000 });
        break;
      case 'ArrowDown':
        e.preventDefault();
        applyVolumeLevel(state.effectiveVolume - 0.1);
        showToast(`Volume ${Math.round(state.effectiveVolume * 100)}%`, { duration: 1000 });
        break;
      case 'm':
      case 'M':
        e.preventDefault();
        toggleMute();
        break;
      case 'f':
      case 'F':
        e.preventDefault();
        toggleFullscreen();
        break;
      case 'p':
        e.preventDefault();
        togglePip();
        break;
      case 'P':
        e.preventDefault();
        playPrevTrack();
        break;
      case 'n':
      case 'N':
        e.preventDefault();
        playNextTrack();
        break;
      case 'c':
      case 'C':
        e.preventDefault();
        togglePopover(els.popoverSubtitles, els.btnSubtitles);
        break;
      case 's':
      case 'S':
        e.preventDefault();
        captureScreenshot();
        break;
      case '[':
        e.preventDefault();
        applyPlaybackRate(Math.max(0.25, Math.round((state.playbackRate - 0.25) * 100) / 100));
        showToast(`Speed ${state.playbackRate}×`, { duration: 1000 });
        break;
      case ']':
        e.preventDefault();
        applyPlaybackRate(Math.min(2, Math.round((state.playbackRate + 0.25) * 100) / 100));
        showToast(`Speed ${state.playbackRate}×`, { duration: 1000 });
        break;
      case ',':
        e.preventDefault();
        stepFrame(-1);
        break;
      case '.':
        e.preventDefault();
        stepFrame(1);
        break;
      default:
        if (/^[0-9]$/.test(key) && Number.isFinite(els.video.duration)) {
          e.preventDefault();
          els.video.currentTime = (Number(key) / 10) * els.video.duration;
        }
        break;
    }
  });
}

// ============================================================================
// Boot
// ============================================================================

hydrateIcons();
initPreferencesUI();
setupTimelineEvents();
bindEvents();
renderPlaylist();
renderSubtitleMenu();
registerServiceWorker();

// Wire ChromeOS Files app "Open with ChromeOS Viewer" launch queue
registerLaunchQueue((files) => {
  ingestFiles(files, { replaceQueue: true });
});

// Silently pre-warm the offline FFmpeg engine during idle time so AVI/MPEG/MKV start immediately
const schedulePrewarm = () => {
  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(() => ffmpegEngine.prewarm(), { timeout: 3000 });
  } else {
    window.setTimeout(() => ffmpegEngine.prewarm(), 1200);
  }
};
window.setTimeout(schedulePrewarm, 1000);
