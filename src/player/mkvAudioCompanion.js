import { MkvClusterReader } from './mkvClusterReader.js';
import { getBufferedAhead, getBufferedRangeAt } from './mp4Probe.js';

const FIRST_WINDOW_SEC = 4;
const NEXT_WINDOW_SEC = 8;
const LOOKAHEAD_TARGET_SEC = 28;
const EVICT_BEHIND_SEC = 75;
const AUDIO_MIME = 'audio/mp4; codecs="mp4a.40.2"';

/**
 * Synchronized MSE audio companion for Matroska (.mkv) files of ANY size (including 9 GB–50 GB+ 4K rips).
 * Keeps HTML5 <video> decoding video natively via hardware directly from disk (zero video RAM/CPU),
 * while slicing tiny clusters via File.slice() and converting only the audio track (-vn -c:a aac)
 * in real time into a tightly clock-synced <audio> MediaSource.
 */
export class MkvAudioCompanion {
  constructor(videoEl, ffmpegEngine) {
    this.video = videoEl;
    this.ffmpeg = ffmpegEngine;
    this.audio = document.createElement('audio');
    this.audio.preload = 'auto';
    this.mediaSource = null;
    this.objectUrl = null;
    this.sourceBuffer = null;
    this.reader = null;
    this.audioStreamIndex = 0;
    this.destroyed = false;
    this.generation = 0;
    this.nextClusterOffset = 0;
    this.loopRunning = false;
    this.wakeResolve = null;
    this.syncTimer = null;
    this.waitingForSeekAudio = false;
    this.onBufferUpdate = null;
    this.onError = null;

    this.boundOnPlay = () => this.#handleVideoPlay();
    this.boundOnPause = () => this.#handleVideoPause();
    this.boundOnSeeking = () => this.#handleVideoSeeking();
    this.boundOnRateChange = () => this.#handleVideoRateChange();
    this.boundOnTimeUpdate = () => this.#wakeLoop();
  }

  get audioElement() {
    return this.audio;
  }

  async start(file, options = {}) {
    const {
      audioStreamIndex = 0,
      volume = 1,
      muted = false,
      onStatus,
      onBufferUpdate,
      onError,
    } = options;

    if (
      typeof window === 'undefined' ||
      !('MediaSource' in window) ||
      !MediaSource.isTypeSupported(AUDIO_MIME)
    ) {
      throw new Error('Browser MSE does not support AAC audio companion');
    }

    this.audioStreamIndex = audioStreamIndex;
    this.onBufferUpdate = onBufferUpdate;
    this.onError = onError;
    this.audio.volume = Math.max(0, Math.min(1, volume));
    this.audio.muted = Boolean(muted);
    this.audio.playbackRate = this.video.playbackRate || 1;

    onStatus?.('Reading Matroska track index…');
    this.reader = await MkvClusterReader.open(file);
    if (this.destroyed) return null;

    await this.ffmpeg.ensureLoaded(onStatus);
    if (this.destroyed) return null;

    const currentTime = this.video.currentTime || 0;
    const initialOffset = this.reader.findClusterOffsetForTime(currentTime);
    const firstWindow = await this.reader.readClusterWindow(initialOffset, FIRST_WINDOW_SEC);
    if (!firstWindow || this.destroyed) {
      throw new Error('Could not read initial MKV cluster');
    }

    onStatus?.('Converting audio stream to AAC…');
    const firstAudioBytes = await this.ffmpeg.transcodeMiniMkvAudio(
      firstWindow.miniMkv,
      this.audioStreamIndex
    );
    if (this.destroyed) return null;

    this.mediaSource = new MediaSource();
    this.objectUrl = URL.createObjectURL(this.mediaSource);

    await new Promise((resolve, reject) => {
      const onOpen = () => {
        this.mediaSource.removeEventListener('sourceopen', onOpen);
        resolve();
      };
      this.mediaSource.addEventListener('sourceopen', onOpen, { once: true });
      this.audio.src = this.objectUrl;
      window.setTimeout(() => reject(new Error('Audio MediaSource failed to open')), 8000);
    });

    if (this.destroyed) return null;

    this.sourceBuffer = this.mediaSource.addSourceBuffer(AUDIO_MIME);
    this.sourceBuffer.mode = 'segments';

    const duration = this.reader.durationSec || this.video.duration || 0;
    if (duration > 0 && Number.isFinite(duration)) {
      try {
        this.mediaSource.duration = duration;
      } catch {
        // Ignore if not settable before first append
      }
    }

    await this.#appendAudio(firstAudioBytes, firstWindow.startTimeSec);
    if (this.destroyed) return null;

    this.nextClusterOffset = firstWindow.hasMore ? firstWindow.nextOffset : -1;

    // Mute native <video> so only the synchronized AAC companion outputs sound
    this.video.muted = true;

    this.video.addEventListener('play', this.boundOnPlay);
    this.video.addEventListener('pause', this.boundOnPause);
    this.video.addEventListener('seeking', this.boundOnSeeking);
    this.video.addEventListener('ratechange', this.boundOnRateChange);
    this.video.addEventListener('timeupdate', this.boundOnTimeUpdate);

    // Sync initial audio playhead to video playhead
    const syncTime = Math.max(firstWindow.startTimeSec, this.video.currentTime || 0);
    this.audio.currentTime = syncTime;
    if (!this.video.paused) {
      await this.#tryPlayAudio();
    }

    this.syncTimer = window.setInterval(() => this.#correctDrift(), 250);
    this.#emitBufferUpdate(!firstWindow.hasMore);

    if (!firstWindow.hasMore) {
      this.#finishStream();
    } else {
      this.#runStreamLoop();
    }

    return {
      durationSec: this.reader.durationSec,
      cueCount: this.reader.cues.length,
    };
  }

  setVolume(volume, muted) {
    this.audio.volume = Math.max(0, Math.min(1, Number(volume) || 0));
    this.audio.muted = Boolean(muted);
  }

  async #tryPlayAudio() {
    if (this.destroyed) return;
    try {
      await this.audio.play();
    } catch {
      // Autoplay restriction until next user interaction
    }
  }

  #handleVideoPlay() {
    if (this.destroyed) return;
    this.video.muted = true;
    this.audio.playbackRate = this.video.playbackRate || 1;
    const t = this.video.currentTime || 0;
    if (this.sourceBuffer && getBufferedRangeAt(this.sourceBuffer.buffered, t, 0.5)) {
      if (Math.abs((this.audio.currentTime || 0) - t) > 0.12) {
        this.audio.currentTime = t;
      }
      this.#tryPlayAudio();
    } else {
      this.#wakeLoop();
    }
  }

  #handleVideoPause() {
    if (this.destroyed) return;
    this.audio.pause();
  }

  #handleVideoRateChange() {
    if (this.destroyed) return;
    this.audio.playbackRate = this.video.playbackRate || 1;
  }

  #handleVideoSeeking() {
    if (this.destroyed || !this.reader || !this.sourceBuffer) return;
    const target = this.video.currentTime || 0;
    const existing = getBufferedRangeAt(this.sourceBuffer.buffered, target, 0.45);
    if (existing) {
      this.audio.currentTime = target;
      if (!this.video.paused) this.#tryPlayAudio();
      this.#wakeLoop();
      return;
    }

    // Jump cluster cursor immediately to the sought timestamp using 64-bit Cues index
    this.audio.pause();
    this.generation += 1;
    this.nextClusterOffset = this.reader.findClusterOffsetForTime(target);
    this.waitingForSeekAudio = true;
    this.#wakeLoop();
  }

  #correctDrift() {
    if (this.destroyed || !this.sourceBuffer || this.video.paused) return;
    const vTime = this.video.currentTime || 0;
    const range = getBufferedRangeAt(this.sourceBuffer.buffered, vTime, 0.45);
    if (!range) {
      if (!this.audio.paused) this.audio.pause();
      this.#wakeLoop();
      return;
    }

    if (this.audio.paused) {
      this.audio.currentTime = vTime;
      this.#tryPlayAudio();
      return;
    }

    const drift = Math.abs((this.audio.currentTime || 0) - vTime);
    if (drift > 0.14) {
      this.audio.currentTime = vTime;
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

  async #appendAudio(uint8Data, startTimeSec) {
    if (this.destroyed || !this.sourceBuffer || this.mediaSource?.readyState !== 'open') return;
    await this.#waitForBufferIdle();
    if (this.destroyed || !this.sourceBuffer || this.mediaSource?.readyState !== 'open') return;

    this.sourceBuffer.timestampOffset = startTimeSec;

    await new Promise((resolve, reject) => {
      const onEnd = () => {
        cleanup();
        resolve();
      };
      const onErr = (e) => {
        cleanup();
        reject(e?.error || new Error('Audio SourceBuffer append failed'));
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
        // Ignore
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
    this.onBufferUpdate({
      bufferedEnd,
      aheadSec: getBufferedAhead(buffered, this.video.currentTime || 0),
      duration: this.reader?.durationSec || this.video.duration || bufferedEnd,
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

  async #runStreamLoop() {
    if (this.loopRunning) return;
    this.loopRunning = true;

    try {
      while (!this.destroyed && this.reader) {
        if (this.nextClusterOffset < 0) {
          this.#finishStream();
          await this.#waitForWake(2500);
          continue;
        }

        const current = this.video.currentTime || 0;
        const ahead = this.sourceBuffer
          ? getBufferedAhead(this.sourceBuffer.buffered, current)
          : 0;

        if (!this.waitingForSeekAudio && ahead >= LOOKAHEAD_TARGET_SEC) {
          await this.#waitForWake(1000);
          continue;
        }

        await this.#evictOldBuffer();
        if (this.destroyed) break;

        const myGen = this.generation;
        const offset = this.nextClusterOffset;

        let win;
        try {
          win = await this.reader.readClusterWindow(offset, NEXT_WINDOW_SEC);
        } catch (err) {
          if (this.destroyed) break;
          if (myGen !== this.generation) continue;
          this.onError?.(err);
          break;
        }

        if (this.destroyed) break;
        if (myGen !== this.generation) continue;

        if (!win) {
          this.nextClusterOffset = -1;
          this.#finishStream();
          continue;
        }

        let audioBytes;
        try {
          audioBytes = await this.ffmpeg.transcodeMiniMkvAudio(
            win.miniMkv,
            this.audioStreamIndex
          );
        } catch (err) {
          if (this.destroyed) break;
          if (myGen !== this.generation) continue;
          this.onError?.(err);
          break;
        }

        if (this.destroyed) break;
        if (myGen !== this.generation) continue;

        if (audioBytes && audioBytes.byteLength >= 64) {
          try {
            await this.#appendAudio(audioBytes, win.startTimeSec);
          } catch (appendErr) {
            if (this.destroyed) break;
            if (appendErr?.name === 'QuotaExceededError') {
              await this.#evictOldBuffer();
              continue;
            }
            this.onError?.(appendErr);
            break;
          }
        }

        if (myGen === this.generation) {
          this.nextClusterOffset = win.hasMore ? win.nextOffset : -1;
          this.waitingForSeekAudio = false;
          this.#emitBufferUpdate(!win.hasMore);

          // Resume synced audio right away after a seek finishes decoding
          const vTime = this.video.currentTime || 0;
          if (!this.video.paused && getBufferedRangeAt(this.sourceBuffer.buffered, vTime, 0.5)) {
            if (Math.abs((this.audio.currentTime || 0) - vTime) > 0.14) {
              this.audio.currentTime = vTime;
            }
            this.#tryPlayAudio();
          }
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

    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }

    this.video.removeEventListener('play', this.boundOnPlay);
    this.video.removeEventListener('pause', this.boundOnPause);
    this.video.removeEventListener('seeking', this.boundOnSeeking);
    this.video.removeEventListener('ratechange', this.boundOnRateChange);
    this.video.removeEventListener('timeupdate', this.boundOnTimeUpdate);

    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();

    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }

    this.sourceBuffer = null;
    this.mediaSource = null;
    this.reader = null;
  }
}
