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
const COPY_LOOKAHEAD_SEC = 45;
const TRANSCODE_LOOKAHEAD_SEC = 24;
const EVICT_BEHIND_SEC = 75;

export function isMseSupported() {
  return (
    typeof window !== 'undefined' &&
    'MediaSource' in window &&
    typeof window.MediaSource.isTypeSupported === 'function'
  );
}

/**
 * Real-time progressive fMP4 streaming controller backed by FFmpeg.wasm + MediaSource Extensions.
 * - For MKV files of ANY size (including 9 GB–50 GB+ 4K HDR10/HEVC files), uses zero-copy
 *   Cue-aligned Matroska cluster slicing + hardware HEVC stream-copy when supported by ChromeOS.
 * - Appends init segment (`ftyp+moov`) once and pure `moof+mdat` fragments thereafter so Chrome's
 *   hardware decoder never flushes or re-initializes between chunks.
 */
export class MseStreamPlayer {
  constructor(videoEl, ffmpegEngine) {
    this.video = videoEl;
    this.ffmpeg = ffmpegEngine;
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

    this.#emitBufferUpdate(false, false);
    this.#runStreamLoop();

    return {
      url: this.objectUrl,
      strategy: this.session.strategy,
      probeSummary: this.session.probeSummary,
      mimeType,
    };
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

  async #runStreamLoop() {
    if (this.loopRunning) return;
    this.loopRunning = true;

    try {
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
