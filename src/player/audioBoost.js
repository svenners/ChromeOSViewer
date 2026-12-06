/**
 * Provides clean 0%–200% audio boost via Web Audio API GainNode.
 * Supports both the primary <video> element and any synchronized companion <audio> element.
 */
export class AudioBoostController {
  constructor(videoElement) {
    this.video = videoElement;
    this.context = null;
    this.gainNode = null;
    this.attachedElements = new WeakSet();
    this.gain = 1;
  }

  ensureAttached(mediaElement = this.video) {
    if (!mediaElement) return false;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return false;

    try {
      if (!this.context) {
        this.context = new AudioCtx();
        this.gainNode = this.context.createGain();
        this.gainNode.gain.value = this.gain;
        this.gainNode.connect(this.context.destination);
      }

      if (!this.attachedElements.has(mediaElement)) {
        const source = this.context.createMediaElementSource(mediaElement);
        source.connect(this.gainNode);
        this.attachedElements.add(mediaElement);
      }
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

  setBoost(multiplier, activeElement = this.video) {
    const clamped = Math.max(1, Math.min(2, Number(multiplier) || 1));
    this.gain = clamped;

    if (clamped > 1) {
      this.ensureAttached(activeElement);
    }

    if (this.gainNode) {
      this.gainNode.gain.setValueAtTime(clamped, this.context.currentTime);
      this.resumeIfSuspended();
    }
    return clamped;
  }
}
