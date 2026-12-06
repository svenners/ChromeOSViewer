import { getExtension } from './formats.js';
import {
  extractMp4MediaFragments,
  findNextBufferedRangeAfter,
  getBufferedAhead,
  getBufferedRangeAt,
  resolveSupportedMseMime,
} from './mp4Probe.js';

const FIRST_SEGMENT_SEC = 2;
const COPY_SEGMENT_SEC = 14;
const TRANSCODE_SEGMENT_SEC = 6;
const PARALLEL_TRANSCODE_WINDOW_SEC = 2;
const COPY_LOOKAHEAD_SEC = 45;
const TRANSCODE_LOOKAHEAD_SEC = 24;
const PARALLEL_LOOKAHEAD_SEC = 32;
const EVICT_BEHIND_SEC = 75;

export function isMseSupported() {
  return (
    typeof window !== 'undefined' &&
    'MediaSource' in window &&
    typeof window.MediaSource.isTypeSupported === 'function'
  );
}

/**
 * Resolves the target parallel FFmpeg worker pool size (1–8) from user preference ('auto' or integer)
 * and the device's reported logical CPU core count.
 */
export function resolveParallelWorkerCount(preferred = 'auto', hardwareCores = 4) {
  const num = Number(preferred);
  if (preferred !== 'auto' && Number.isFinite(num) && num >= 1) {
    return Math.max(1, Math.min(8, Math.round(num)));
  }
  const cores = Number.isFinite(hardwareCores) && hardwareCores > 0 ? hardwareCores : 4;
  return cores >= 6 ? 4 : cores >= 4 ? 3 : 2;
}

/**
 * Real-time progressive fMP4 streaming controller backed by FFmpeg.wasm + MediaSource Extensions.
 * - For MKV files of ANY size (including 9 GB–50 GB+ 4K HDR10/HEVC files), uses zero-copy
 *   Cue-aligned Matroska cluster slicing + hardware HEVC stream-copy when supported by ChromeOS.
 * - When a Chromebook lacks hardware HEVC decoding and falls back to software H.264 transcoding,
 *   automatically engages a parallel multi-worker GOP pool (2–4 FFmpeg Web Workers across CPU cores).
 * - Appends init segment (`ftyp+moov`) once and pure `moof+mdat` fragments thereafter so Chrome's
 *   hardware decoder never flushes or re-initializes between chunks.
 */
export class MseStreamPlayer {
  constructor(videoEl, ffmpegEngine) {
    this.video = videoEl;
    this.ffmpeg = ffmpegEngine;
    this.auxEngines = [];
    this.activeWorkerCount = 1;
    this.mediaSource = null;
    this.objectUrl = null;
    this.sourceBuffer = null;
    this.session = null;
    this.destroyed = false;
    this.generation = 0;
    this.nextStartSec = 0;
    this.nextClusterOffset = -1;
    this.lastAppendedEndSec = 0;
    this.justSought = false;
    this.totalDuration = 0;
    this.loopRunning = false;
    this.wakeResolve = null;
    this.stallTimer = null;
    this.onBufferUpdate = null;
    this.onStatus = null;
    this.onError = null;
    this.boundOnTimeUpdate = () => {
      this.#wakeLoop();
      this.#maybeJumpMicroGap();
    };
    this.boundOnSeeking = () => this.#handleSeeking();
    this.boundOnWaiting = () => {
      this.#wakeLoop();
      this.#maybeJumpMicroGap();
      this.#emitBufferUpdate(false, true);
    };
    this.boundOnPlaying = () => this.#emitBufferUpdate(false, false);
  }

  /**
   * Starts streaming `file` onto `this.video`. Resolves as soon as the first playable segment
   * is appended so playback begins immediately without waiting for full-file conversion.
   */
  async start(file, options = {}) {
    const {
      probeSummary = null,
      audioStreamIndex = 0,
      forceFullTranscode = false,
      knownDuration = 0,
      workerCount = 'auto',
      onStatus,
      onLoadProgress,
      onBufferUpdate,
      onError,
    } = options;

    this.onStatus = onStatus;
    this.onBufferUpdate = onBufferUpdate;
    this.onError = onError;

    const ext = getExtension(file.name);
    if (ext === 'mkv') {
      try {
        this.session = await this.ffmpeg.openMkvClusterStreamSession(file, {
          probeSummary,
          audioStreamIndex,
          forceFullTranscode,
          knownDuration,
          onStatus,
          onLoadProgress,
        });
      } catch {
        this.session = await this.ffmpeg.openStreamSession(file, {
          probeSummary,
          audioStreamIndex,
          forceFullTranscode,
          knownDuration,
          onStatus,
          onLoadProgress,
        });
      }
    } else {
      this.session = await this.ffmpeg.openStreamSession(file, {
        probeSummary,
        audioStreamIndex,
        forceFullTranscode,
        knownDuration,
        onStatus,
        onLoadProgress,
      });
    }

    if (this.destroyed) {
      await this.session.close();
      return null;
    }

    this.totalDuration = this.session.duration || knownDuration || 0;

    const initialLen =
      this.totalDuration > 0 && this.totalDuration <= FIRST_SEGMENT_SEC + 2
        ? Math.ceil(this.totalDuration) + 1
        : FIRST_SEGMENT_SEC;

    onStatus?.(`Starting live stream (${this.session.strategy.label})…`);
    let firstChunk = this.session.isClusterMode
      ? await this.session.encodeClusterAtOffset(
          this.session.reader.firstClusterOffset,
          initialLen
        )
      : await this.session.encodeSegment(0, initialLen);

    if (this.destroyed) return null;

    let mimeType = resolveSupportedMseMime(firstChunk.data);

    // If hardware-copied codec (e.g. Dolby Vision HEVC profile) is rejected by this Chromebook's MSE,
    // automatically fall back to universal H.264 transcoding for Segment 0 and subsequent chunks.
    if (!MediaSource.isTypeSupported(mimeType) && this.session.strategy.mode !== 'full-transcode') {
      onStatus?.('Hardware codec unsupported — switching to H.264 stream…');
      if (typeof this.session.promoteToFullTranscode === 'function') {
        this.session.promoteToFullTranscode();
        firstChunk = this.session.isClusterMode
          ? await this.session.encodeClusterAtOffset(
              this.session.reader.firstClusterOffset,
              initialLen
            )
          : await this.session.encodeSegment(0, initialLen);
        if (this.destroyed) return null;
        mimeType = resolveSupportedMseMime(firstChunk.data);
      }
    }

    if (!MediaSource.isTypeSupported(mimeType)) {
      throw new Error(`Browser MSE does not support codec ${mimeType}`);
    }

    this.mediaSource = new MediaSource();
    this.objectUrl = URL.createObjectURL(this.mediaSource);

    await new Promise((resolve, reject) => {
      const onOpen = () => {
        this.mediaSource.removeEventListener('sourceopen', onOpen);
        resolve();
      };
      this.mediaSource.addEventListener('sourceopen', onOpen, { once: true });
      this.video.src = this.objectUrl;
      window.setTimeout(() => reject(new Error('MediaSource failed to open')), 8000);
    });

    if (this.destroyed) return null;

    this.sourceBuffer = this.mediaSource.addSourceBuffer(mimeType);
    this.sourceBuffer.mode = 'segments';

    if (this.totalDuration > 0 && Number.isFinite(this.totalDuration)) {
      try {
        this.mediaSource.duration = this.totalDuration;
      } catch {
        // Duration may be set after first append
      }
    }

    const firstStartSec = firstChunk.startTimeSec ?? 0;
    await this.#appendChunk(firstChunk.data, firstStartSec, firstChunk.usedCopyTs);
    if (this.sourceBuffer.buffered.length > 0) {
      this.lastAppendedEndSec = this.sourceBuffer.buffered.end(this.sourceBuffer.buffered.length - 1);
    }

    if (this.session.isClusterMode) {
      this.nextClusterOffset = firstChunk.hasMore ? firstChunk.nextOffset : -1;
      if (!firstChunk.hasMore) {
        this.#finishStream();
      }
    } else if (this.totalDuration > 0 && initialLen >= this.totalDuration) {
      this.#finishStream();
    } else if (this.totalDuration <= 0 && this.sourceBuffer.buffered.length > 0) {
      this.nextStartSec = this.sourceBuffer.buffered.end(0);
    } else {
      this.nextStartSec = Math.min(this.totalDuration || initialLen, initialLen);
    }

    this.video.addEventListener('timeupdate', this.boundOnTimeUpdate);
    this.video.addEventListener('seeking', this.boundOnSeeking);
    this.video.addEventListener('waiting', this.boundOnWaiting);
    this.video.addEventListener('playing', this.boundOnPlaying);
    this.stallTimer = window.setInterval(() => {
      if (this.destroyed || this.video.paused) return;
      if (this.video.readyState < 3) {
        this.#maybeJumpMicroGap();
        this.#wakeLoop();
      }
    }, 250);

    // When software-transcoding a cluster-sliced MKV (e.g. Chromebook without hardware HEVC),
    // engage a parallel multi-worker GOP pool so consecutive Cue-aligned GOPs encode simultaneously
    // across CPU cores without requiring SharedArrayBuffer/COOP/COEP.
    const useParallelPool =
      this.session.isClusterMode &&
      this.session.strategy.mode === 'full-transcode' &&
      this.nextClusterOffset >= 0 &&
      typeof this.session.encodeWindowOnEngine === 'function' &&
      typeof this.session.spawnAuxiliaryEngine === 'function';

    if (useParallelPool) {
      const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
      const poolSize = resolveParallelWorkerCount(workerCount, cores);
      this.activeWorkerCount = poolSize;
      for (let i = 1; i < poolSize; i += 1) {
        const aux = this.session.spawnAuxiliaryEngine();
        this.auxEngines.push(aux);
        aux.ensureLoaded().catch(() => {
          // Non-fatal; will retry on demand or fall back to primary worker
        });
      }
    } else {
      this.activeWorkerCount = 1;
    }

    this.#emitBufferUpdate(false, false);
    this.#runStreamLoop();

    return {
      url: this.objectUrl,
      strategy: this.session.strategy,
      probeSummary: this.session.probeSummary,
      mimeType,
      workerCount: this.activeWorkerCount,
    };
  }

  /**
   * Live-adjusts the parallel FFmpeg worker pool size during active software MKV transcoding
   * without interrupting playback. Returns the resulting active worker count (or null if not in
   * parallel software-transcode mode).
   */
  setWorkerCount(preferred = 'auto') {
    if (
      this.destroyed ||
      !this.session?.isClusterMode ||
      this.session.strategy.mode !== 'full-transcode' ||
      typeof this.session.spawnAuxiliaryEngine !== 'function'
    ) {
      return null;
    }

    const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
    const targetPoolSize = resolveParallelWorkerCount(preferred, cores);
    const targetAuxCount = Math.max(0, targetPoolSize - 1);

    if (targetAuxCount > this.auxEngines.length) {
      const toAdd = targetAuxCount - this.auxEngines.length;
      for (let i = 0; i < toAdd; i += 1) {
        const aux = this.session.spawnAuxiliaryEngine();
        this.auxEngines.push(aux);
        aux.ensureLoaded().catch(() => {
          // Non-fatal; will retry on demand or fall back to primary worker
        });
      }
    } else if (targetAuxCount < this.auxEngines.length) {
      const removed = this.auxEngines.splice(targetAuxCount);
      for (const aux of removed) {
        try {
          aux.cancel();
        } catch {
          // Ignore cleanup
        }
      }
    }

    this.activeWorkerCount = 1 + this.auxEngines.length;
    this.#wakeLoop();
    return this.activeWorkerCount;
  }

  /**
   * Smoothly nudges past tiny MSE cluster/B-frame micro-gaps (e.g. 50–400ms) so playback never stalls.
   */
  #maybeJumpMicroGap() {
    if (this.destroyed || !this.sourceBuffer || this.video.paused) return;
    if (this.video.readyState >= 3) return;
    const current = this.video.currentTime || 0;
    const nextRange = findNextBufferedRangeAfter(this.sourceBuffer.buffered, current, 1.5);
    if (nextRange) {
      this.video.currentTime = nextRange.start + 0.02;
    }
  }

  async #waitForBufferIdle() {
    if (!this.sourceBuffer || !this.sourceBuffer.updating) return;
    await new Promise((resolve) => {
      const done = () => {
        this.sourceBuffer?.removeEventListener('updateend', done);
        resolve();
      };
      this.sourceBuffer.addEventListener('updateend', done, { once: true });
    });
  }

  async #appendChunk(uint8Data, startSec, usedCopyTs) {
    if (this.destroyed || !this.sourceBuffer || this.mediaSource?.readyState !== 'open') return;
    await this.#waitForBufferIdle();
    if (this.destroyed || !this.sourceBuffer || this.mediaSource?.readyState !== 'open') return;

    this.sourceBuffer.timestampOffset = usedCopyTs ? 0 : startSec;

    await new Promise((resolve, reject) => {
      const onEnd = () => {
        cleanup();
        resolve();
      };
      const onErr = (e) => {
        cleanup();
        reject(e?.error || new Error('SourceBuffer append failed'));
      };
      const cleanup = () => {
        this.sourceBuffer?.removeEventListener('updateend', onEnd);
        this.sourceBuffer?.removeEventListener('error', onErr);
      };
      this.sourceBuffer.addEventListener('updateend', onEnd, { once: true });
      this.sourceBuffer.addEventListener('error', onErr, { once: true });
      try {
        this.sourceBuffer.appendBuffer(uint8Data);
      } catch (err) {
        cleanup();
        reject(err);
      }
    });
  }

  async #evictOldBuffer() {
    if (!this.sourceBuffer || this.mediaSource?.readyState !== 'open') return;
    const current = this.video.currentTime || 0;
    const cutoff = current - EVICT_BEHIND_SEC;
    if (cutoff <= 5) return;

    const buffered = this.sourceBuffer.buffered;
    if (buffered.length === 0) return;
    const firstStart = buffered.start(0);
    if (firstStart < cutoff - 5) {
      await this.#waitForBufferIdle();
      if (this.destroyed || !this.sourceBuffer || this.mediaSource?.readyState !== 'open') return;
      try {
        this.sourceBuffer.remove(firstStart, cutoff);
        await this.#waitForBufferIdle();
      } catch {
        // Ignore eviction errors
      }
    }
  }

  #finishStream() {
    if (this.destroyed || !this.mediaSource || this.mediaSource.readyState !== 'open') return;
    const end = () => {
      if (this.destroyed || !this.mediaSource || this.mediaSource.readyState !== 'open') return;
      try {
        this.mediaSource.endOfStream();
      } catch {
        // Ignore if already ended
      }
      this.#emitBufferUpdate(true, false);
    };
    if (this.sourceBuffer?.updating) {
      this.sourceBuffer.addEventListener('updateend', end, { once: true });
    } else {
      end();
    }
  }

  #emitBufferUpdate(complete = false, isBuffering = false) {
    if (!this.onBufferUpdate || !this.sourceBuffer) return;
    const buffered = this.sourceBuffer.buffered;
    const bufferedEnd = buffered.length > 0 ? buffered.end(buffered.length - 1) : 0;
    const current = this.video.currentTime || 0;
    this.onBufferUpdate({
      bufferedEnd,
      aheadSec: getBufferedAhead(buffered, current),
      duration: this.totalDuration || bufferedEnd,
      complete,
      isBuffering,
    });
  }

  #wakeLoop() {
    if (this.wakeResolve) {
      const fn = this.wakeResolve;
      this.wakeResolve = null;
      fn();
    }
  }

  #waitForWake(timeoutMs = 1500) {
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.wakeResolve = null;
        resolve();
      };
      const timer = window.setTimeout(done, timeoutMs);
      this.wakeResolve = done;
    });
  }

  #handleSeeking() {
    if (this.destroyed || !this.sourceBuffer) return;
    const target = this.video.currentTime || 0;
    const inBuffer = getBufferedRangeAt(this.sourceBuffer.buffered, target, 0.5);
    if (inBuffer) {
      if (!this.session?.isClusterMode && inBuffer.end < this.totalDuration - 0.5 && this.nextStartSec < inBuffer.end) {
        this.nextStartSec = Math.floor(inBuffer.end);
      }
      this.#wakeLoop();
      return;
    }

    this.generation += 1;
    this.justSought = true;
    if (this.session?.isClusterMode) {
      this.nextClusterOffset = this.session.reader.findClusterOffsetForTime(target);
    } else {
      this.nextStartSec = Math.max(0, Math.floor(target));
    }
    this.#wakeLoop();
  }

  async #appendClusterChunk(chunk, expectedGen) {
    let appendOffset = chunk.startTimeSec;

    // Stitch consecutive segments seamlessly with zero micro-gap!
    if (!this.justSought && !chunk.usedCopyTs && this.lastAppendedEndSec > 0) {
      const delta = appendOffset - this.lastAppendedEndSec;
      if (delta > 0 && delta <= 0.5) {
        appendOffset = this.lastAppendedEndSec;
      }
    }

    // Strip duplicate ftyp/moov init boxes so Chrome's hardware decoder NEVER flushes/re-inits!
    const mediaFragment = extractMp4MediaFragments(chunk.data);

    try {
      await this.#appendChunk(mediaFragment, appendOffset, chunk.usedCopyTs);
    } catch (appendErr) {
      if (this.destroyed) return false;
      if (appendErr?.name === 'QuotaExceededError') {
        await this.#evictOldBuffer();
        if (this.destroyed || expectedGen !== this.generation) return true;
        await this.#appendChunk(mediaFragment, appendOffset, chunk.usedCopyTs);
      } else {
        this.onError?.(appendErr);
        return false;
      }
    }

    if (expectedGen === this.generation && !this.destroyed && this.sourceBuffer) {
      this.justSought = false;
      const range = getBufferedRangeAt(this.sourceBuffer.buffered, appendOffset + 0.25, 0.8);
      if (range) {
        this.lastAppendedEndSec = range.end;
      }
      this.nextClusterOffset = chunk.hasMore ? chunk.nextOffset : -1;
      this.#emitBufferUpdate(!chunk.hasMore, false);
      this.#maybeJumpMicroGap();
    }

    return true;
  }

  /**
   * Ordered parallel multi-worker GOP pipeline for software-transcoded MKV streams.
   * Dispatches consecutive Cue-aligned GOP windows to 2–4 FFmpeg Web Workers concurrently
   * and appends finished fMP4 fragments in strict playback order.
   */
  async #runParallelClusterLoop() {
    const workerJobToken = new Map();
    let nextJobToken = 1;
    let queue = [];
    let loopGen = this.generation;
    let dispatchOffset = this.nextClusterOffset;
    let eofDispatched = dispatchOffset < 0;

    const getWorkers = () => [this.ffmpeg, ...this.auxEngines];
    const findIdleWorker = () => getWorkers().find((w) => !workerJobToken.has(w)) || null;
    const calcQueuedSec = () => queue.reduce((sum, item) => sum + item.windowDurationSec, 0);

    const resetForGeneration = () => {
      loopGen = this.generation;
      queue = [];
      dispatchOffset = this.nextClusterOffset;
      eofDispatched = dispatchOffset < 0;
      // Immediately cancel stale auxiliary encodes on seek so new target begins without waiting
      for (const aux of this.auxEngines) {
        if (workerJobToken.has(aux)) {
          aux.cancel();
          workerJobToken.delete(aux);
        }
      }
    };

    while (!this.destroyed && this.session) {
      if (this.generation !== loopGen) {
        resetForGeneration();
      }

      if (this.mediaSource?.readyState === 'ended') {
        await this.#waitForWake(2500);
        continue;
      }

      if (eofDispatched && queue.length === 0) {
        this.#finishStream();
        await this.#waitForWake(2500);
        continue;
      }

      const current = this.video.currentTime || 0;
      const bufferedAhead = this.sourceBuffer
        ? getBufferedAhead(this.sourceBuffer.buffered, current)
        : 0;
      const activePoolSize = getWorkers().length;
      const lookaheadTarget = Math.max(PARALLEL_LOOKAHEAD_SEC, activePoolSize * 6);

      // 1. Dispatch consecutive Cue-aligned GOP windows to every idle worker up to lookahead target
      while (
        !this.destroyed &&
        this.generation === loopGen &&
        !eofDispatched &&
        dispatchOffset >= 0 &&
        queue.length < activePoolSize * 2 &&
        (this.justSought || bufferedAhead + calcQueuedSec() < lookaheadTarget)
      ) {
        const worker = findIdleWorker();
        if (!worker) break;

        let win;
        try {
          win = await this.session.reader.readClusterWindow(
            dispatchOffset,
            PARALLEL_TRANSCODE_WINDOW_SEC
          );
        } catch {
          if (this.destroyed || this.generation !== loopGen) break;
          eofDispatched = true;
          break;
        }

        if (this.destroyed || this.generation !== loopGen) break;

        if (!win) {
          eofDispatched = true;
          break;
        }

        dispatchOffset = win.hasMore ? win.nextOffset : -1;
        if (!win.hasMore) {
          eofDispatched = true;
        }

        const myJobToken = nextJobToken++;
        const myGen = loopGen;
        const winDur = Math.max(1, (win.endTimeSec || 0) - (win.startTimeSec || 0));
        workerJobToken.set(worker, myJobToken);

        const jobPromise = this.session
          .encodeWindowOnEngine(worker, win)
          .then((chunk) => ({ ok: true, chunk }))
          .catch((err) => ({ ok: false, err }))
          .finally(() => {
            if (workerJobToken.get(worker) === myJobToken) {
              workerJobToken.delete(worker);
            }
            this.#wakeLoop();
          });

        queue.push({
          token: myJobToken,
          worker,
          promise: jobPromise,
          gen: myGen,
          windowDurationSec: winDur,
          win,
        });
      }

      if (this.destroyed) break;
      if (this.generation !== loopGen) continue;

      if (queue.length === 0) {
        if (eofDispatched) {
          this.#finishStream();
          await this.#waitForWake(2500);
        } else if (!this.justSought && bufferedAhead >= PARALLEL_LOOKAHEAD_SEC) {
          await this.#waitForWake(1000);
        } else {
          await this.#waitForWake(200);
        }
        continue;
      }

      // 2. Wait for the head of the ordered queue, waking early if a seek occurs or another worker frees up
      const head = queue[0];
      const outcome = await Promise.race([
        head.promise.then((res) => ({ kind: 'job', res })),
        this.#waitForWake(60_000).then(() => ({ kind: 'wake' })),
      ]);

      if (this.destroyed) break;
      if (this.generation !== loopGen) continue;
      if (outcome.kind === 'wake') continue;

      queue.shift();
      const { ok, chunk, err } = outcome.res;

      if (!ok) {
        if (this.destroyed || this.generation !== loopGen) continue;
        const msg = String(err?.message || '');
        if (msg.includes('empty')) {
          eofDispatched = true;
          continue;
        }
        // If an auxiliary worker failed (e.g. transient memory pressure), retry once on primary worker
        if (head.worker !== this.ffmpeg && head.win) {
          try {
            const retryChunk = await this.session.encodeWindowOnEngine(this.ffmpeg, head.win);
            if (this.destroyed || this.generation !== loopGen) continue;
            await this.#evictOldBuffer();
            if (this.destroyed || this.generation !== loopGen) continue;
            const okAppend = await this.#appendClusterChunk(retryChunk, loopGen);
            if (!okAppend) break;
            continue;
          } catch (retryErr) {
            if (this.destroyed || this.generation !== loopGen) continue;
            this.onError?.(retryErr);
            break;
          }
        }
        this.onError?.(err);
        break;
      }

      if (!chunk?.data || chunk.data.byteLength < 64) {
        eofDispatched = true;
        continue;
      }

      await this.#evictOldBuffer();
      if (this.destroyed || this.generation !== loopGen) continue;

      const appended = await this.#appendClusterChunk(chunk, loopGen);
      if (!appended) break;
    }
  }

  async #runStreamLoop() {
    if (this.loopRunning) return;
    this.loopRunning = true;

    try {
      if (this.auxEngines.length > 0 && this.session?.isClusterMode) {
        await this.#runParallelClusterLoop();
        return;
      }

      while (!this.destroyed && this.session) {
        if (this.mediaSource?.readyState === 'ended') {
          await this.#waitForWake(2500);
          continue;
        }

        if (this.session.isClusterMode) {
          if (this.nextClusterOffset < 0) {
            this.#finishStream();
            await this.#waitForWake(2500);
            continue;
          }
        } else if (this.totalDuration > 0 && this.nextStartSec >= this.totalDuration - 0.25) {
          this.#finishStream();
          await this.#waitForWake(2500);
          continue;
        }

        const isFastCopy = this.session.strategy.mode !== 'full-transcode';
        const lookaheadTarget = isFastCopy ? COPY_LOOKAHEAD_SEC : TRANSCODE_LOOKAHEAD_SEC;
        const segmentWindowSec = isFastCopy ? COPY_SEGMENT_SEC : TRANSCODE_SEGMENT_SEC;

        const current = this.video.currentTime || 0;
        const ahead = this.sourceBuffer
          ? getBufferedAhead(this.sourceBuffer.buffered, current)
          : 0;

        if (!this.justSought && ahead >= lookaheadTarget && (this.session.isClusterMode || this.nextStartSec > current)) {
          await this.#waitForWake(1000);
          continue;
        }

        await this.#evictOldBuffer();
        if (this.destroyed) break;

        const myGen = this.generation;
        const startSec = this.nextStartSec;
        const clusterOffset = this.nextClusterOffset;

        let chunk;
        try {
          if (this.session.isClusterMode) {
            chunk = await this.session.encodeClusterAtOffset(clusterOffset, segmentWindowSec);
          } else {
            const remaining =
              this.totalDuration > 0 ? Math.max(1, this.totalDuration - startSec) : segmentWindowSec;
            const segLen =
              remaining <= segmentWindowSec + 1.5 ? Math.ceil(remaining) + 0.5 : segmentWindowSec;
            chunk = await this.session.encodeSegment(startSec, segLen);
          }
        } catch (err) {
          if (this.destroyed) break;
          if (myGen !== this.generation) continue;
          if (String(err?.message || '').includes('empty')) {
            this.#finishStream();
            break;
          }
          this.onError?.(err);
          break;
        }

        if (this.destroyed) break;
        if (myGen !== this.generation) continue;

        if (!chunk?.data || chunk.data.byteLength < 64) {
          this.#finishStream();
          break;
        }

        let appendOffset = this.session.isClusterMode ? chunk.startTimeSec : startSec;

        // Stitch consecutive segments seamlessly with zero micro-gap!
        if (!this.justSought && !chunk.usedCopyTs && this.lastAppendedEndSec > 0) {
          const delta = appendOffset - this.lastAppendedEndSec;
          if (delta > 0 && delta <= 0.5) {
            appendOffset = this.lastAppendedEndSec;
          }
        }

        // Strip duplicate ftyp/moov init boxes so Chrome's hardware decoder NEVER flushes/re-inits!
        const mediaFragment = extractMp4MediaFragments(chunk.data);

        try {
          await this.#appendChunk(mediaFragment, appendOffset, chunk.usedCopyTs);
        } catch (appendErr) {
          if (this.destroyed) break;
          if (appendErr?.name === 'QuotaExceededError') {
            await this.#evictOldBuffer();
            continue;
          }
          this.onError?.(appendErr);
          break;
        }

        if (myGen === this.generation) {
          this.justSought = false;
          const range = getBufferedRangeAt(this.sourceBuffer.buffered, appendOffset + 0.25, 0.8);
          if (range) {
            this.lastAppendedEndSec = range.end;
          }

          if (this.session.isClusterMode) {
            this.nextClusterOffset = chunk.hasMore ? chunk.nextOffset : -1;
            this.#emitBufferUpdate(!chunk.hasMore, false);
          } else {
            const bufferedRange = getBufferedRangeAt(this.sourceBuffer.buffered, startSec + 0.5, 1.5);
            if (this.totalDuration <= 0 && bufferedRange && bufferedRange.end <= startSec + 0.2) {
              this.#finishStream();
              break;
            }
            this.nextStartSec = startSec + segmentWindowSec;
            this.#emitBufferUpdate(false, false);
          }

          this.#maybeJumpMicroGap();
        }
      }
    } finally {
      this.loopRunning = false;
    }
  }

  async destroy() {
    this.destroyed = true;
    this.generation += 1;
    this.#wakeLoop();

    for (const aux of this.auxEngines) {
      try {
        aux.cancel();
      } catch {
        // Ignore cleanup
      }
    }
    this.auxEngines = [];
    this.activeWorkerCount = 1;

    if (this.stallTimer) {
      clearInterval(this.stallTimer);
      this.stallTimer = null;
    }

    this.video.removeEventListener('timeupdate', this.boundOnTimeUpdate);
    this.video.removeEventListener('seeking', this.boundOnSeeking);
    this.video.removeEventListener('waiting', this.boundOnWaiting);
    this.video.removeEventListener('playing', this.boundOnPlaying);

    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }

    const session = this.session;
    this.session = null;
    if (session) {
      try {
        await session.close();
      } catch {
        // Ignore cleanup
      }
    }

    this.sourceBuffer = null;
    this.mediaSource = null;
  }
}
