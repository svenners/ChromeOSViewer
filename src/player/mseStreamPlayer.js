import { detectFmp4MimeType, getBufferedAhead, getBufferedRangeAt } from './mp4Probe.js';

const FIRST_SEGMENT_SEC = 2;
const NEXT_SEGMENT_SEC = 6;
const LOOKAHEAD_TARGET_SEC = 20;
const EVICT_BEHIND_SEC = 55;

export function isMseSupported() {
  return (
    typeof window !== 'undefined' &&
    'MediaSource' in window &&
    typeof window.MediaSource.isTypeSupported === 'function'
  );
}

/**
 * Real-time progressive fMP4 streaming controller backed by FFmpeg.wasm + MediaSource Extensions.
 * Encodes short fragmented-MP4 segments on demand so AVI, MPEG, MKV, FLV, and WMV videos start
 * playing within ~1–2 seconds with live lookahead buffering and instant random seeking.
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
    this.totalDuration = 0;
    this.loopRunning = false;
    this.wakeResolve = null;
    this.onBufferUpdate = null;
    this.onStatus = null;
    this.onError = null;
    this.useCopyTimestamps = false;
    this.boundOnTimeUpdate = () => this.#wakeLoop();
    this.boundOnSeeking = () => this.#handleSeeking();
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

    this.session = await this.ffmpeg.openStreamSession(file, {
      probeSummary,
      audioStreamIndex,
      forceFullTranscode,
      knownDuration,
      onStatus,
      onLoadProgress,
    });

    if (this.destroyed) {
      await this.session.close();
      return null;
    }

    this.totalDuration = this.session.duration || knownDuration || 0;
    this.useCopyTimestamps = this.session.strategy.mode !== 'full-transcode';

    // Encode Segment 0 first so we can inspect its exact init box codecs before creating SourceBuffer
    const initialLen =
      this.totalDuration > 0 && this.totalDuration <= FIRST_SEGMENT_SEC + 2
        ? Math.ceil(this.totalDuration) + 1
        : FIRST_SEGMENT_SEC;

    onStatus?.(`Starting live stream (${this.session.strategy.label})…`);
    const firstChunk = await this.session.encodeSegment(0, initialLen);

    if (this.destroyed) return null;

    const mimeType = detectFmp4MimeType(firstChunk.data);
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

    await this.#appendChunk(firstChunk.data, 0, firstChunk.usedCopyTs);

    // Update totalDuration if container had unknown duration and ended within segment 0
    if (this.totalDuration > 0 && initialLen >= this.totalDuration) {
      this.#finishStream();
    } else if (this.totalDuration <= 0 && this.sourceBuffer.buffered.length > 0) {
      // Unknown header duration (e.g. raw stream) — continue streaming until empty segment
      this.nextStartSec = this.sourceBuffer.buffered.end(0);
    } else {
      this.nextStartSec = Math.min(this.totalDuration || initialLen, initialLen);
    }

    this.video.addEventListener('timeupdate', this.boundOnTimeUpdate);
    this.video.addEventListener('seeking', this.boundOnSeeking);

    this.#emitBufferUpdate();

    // Start background progressive streaming loop (non-blocking!)
    this.#runStreamLoop();

    return {
      url: this.objectUrl,
      strategy: this.session.strategy,
      probeSummary: this.session.probeSummary,
      mimeType,
    };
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
      this.#emitBufferUpdate(true);
    };
    if (this.sourceBuffer?.updating) {
      this.sourceBuffer.addEventListener('updateend', end, { once: true });
    } else {
      end();
    }
  }

  #emitBufferUpdate(complete = false) {
    if (!this.onBufferUpdate || !this.sourceBuffer) return;
    const buffered = this.sourceBuffer.buffered;
    const bufferedEnd = buffered.length > 0 ? buffered.end(buffered.length - 1) : 0;
    const current = this.video.currentTime || 0;
    this.onBufferUpdate({
      bufferedEnd,
      aheadSec: getBufferedAhead(buffered, current),
      duration: this.totalDuration || bufferedEnd,
      complete,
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
      // Target is already buffered; make sure lookahead continues from end of this range
      if (inBuffer.end < this.totalDuration - 0.5 && this.nextStartSec < inBuffer.end) {
        this.nextStartSec = Math.floor(inBuffer.end);
      }
      this.#wakeLoop();
      return;
    }

    // Jump streaming cursor directly to seek position
    this.generation += 1;
    this.nextStartSec = Math.max(0, Math.floor(target));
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

        // Check if we have reached the end of the file
        if (this.totalDuration > 0 && this.nextStartSec >= this.totalDuration - 0.25) {
          this.#finishStream();
          await this.#waitForWake(2500);
          continue;
        }

        // Pause background encoding if we already have >= LOOKAHEAD_TARGET_SEC buffered ahead
        const current = this.video.currentTime || 0;
        const ahead = this.sourceBuffer
          ? getBufferedAhead(this.sourceBuffer.buffered, current)
          : 0;

        if (ahead >= LOOKAHEAD_TARGET_SEC && this.nextStartSec > current) {
          await this.#waitForWake(1000);
          continue;
        }

        await this.#evictOldBuffer();
        if (this.destroyed) break;

        const myGen = this.generation;
        const startSec = this.nextStartSec;
        const remaining =
          this.totalDuration > 0 ? Math.max(1, this.totalDuration - startSec) : NEXT_SEGMENT_SEC;
        const segLen =
          remaining <= NEXT_SEGMENT_SEC + 1.5 ? Math.ceil(remaining) + 0.5 : NEXT_SEGMENT_SEC;

        let chunk;
        try {
          chunk = await this.session.encodeSegment(startSec, segLen);
        } catch (err) {
          if (this.destroyed) break;
          if (myGen !== this.generation) continue;
          // If seeking past EOF produced an empty segment, mark stream complete
          if (startSec > 0 && String(err?.message || '').includes('empty')) {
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

        try {
          await this.#appendChunk(chunk.data, startSec, chunk.usedCopyTs);
        } catch (appendErr) {
          if (this.destroyed) break;
          // Handle QuotaExceededError by evicting aggressively and retrying once
          if (appendErr?.name === 'QuotaExceededError') {
            await this.#evictOldBuffer();
            continue;
          }
          this.onError?.(appendErr);
          break;
        }

        if (myGen === this.generation) {
          // Advance cursor based on encoded segment duration
          const bufferedRange = getBufferedRangeAt(this.sourceBuffer.buffered, startSec + 0.5, 1.5);
          if (this.totalDuration <= 0 && bufferedRange && bufferedRange.end <= startSec + 0.2) {
            this.#finishStream();
            break;
          }
          this.nextStartSec = startSec + NEXT_SEGMENT_SEC;
          this.#emitBufferUpdate(false);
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

    this.video.removeEventListener('timeupdate', this.boundOnTimeUpdate);
    this.video.removeEventListener('seeking', this.boundOnSeeking);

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
