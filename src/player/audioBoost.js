/**
 * Provides clean 0%–200% audio boost via Web Audio API GainNode.
 * Lazily attaches to the HTMLMediaElement only when boost > 1 or resumed on user gesture.
 */
export class AudioBoostController {
  constructor(videoElement) {
    this.video = videoElement;
    this.context = null;
    this.source = null;
    this.gainNode = null;
    this.gain = 1;
  }

  ensureAttached() {
    if (this.context) return true;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return false;

    try {
      this.context = new AudioCtx();
      this.source = this.context.createMediaElementSource(this.video);
      this.gainNode = this.context.createGain();
      this.gainNode.gain.value = this.gain;
      this.source.connect(this.gainNode);
      this.gainNode.connect(this.context.destination);
      return true;
    } catch {
      return false;
    }
  }

  async resumeIfSuspended() {
    if (this.context && this.context.state === 'suspended') {
      try {
        await this.context.resume();
      } catch {
        // Ignore autoplay restriction errors
      }
    }
  }

  setBoost(multiplier) {
    const clamped = Math.max(1, Math.min(2, Number(multiplier) || 1));
    this.gain = clamped;

    if (clamped > 1) {
      this.ensureAttached();
    }

    if (this.gainNode) {
      this.gainNode.gain.setValueAtTime(clamped, this.context.currentTime);
      this.resumeIfSuspended();
    }
    return clamped;
  }
}
