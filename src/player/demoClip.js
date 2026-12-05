/**
 * Synthesizes a smooth 5-second HD WebM sample video with ambient chime audio
 * and matching WebVTT subtitles completely offline so users can test player controls immediately.
 */
export async function generateDemoMedia() {
  const width = 960;
  const height = 540;
  const durationMs = 5000;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  const canvasStream = canvas.captureStream(30);

  // Add subtle harmonic chord via Web Audio API so volume/boost controls work audibly
  let audioCtx = null;
  let combinedStream = canvasStream;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      audioCtx = new AudioCtx();
      const dest = audioCtx.createMediaStreamDestination();
      const master = audioCtx.createGain();
      master.gain.setValueAtTime(0.001, audioCtx.currentTime);
      master.gain.exponentialRampToValueAtTime(0.12, audioCtx.currentTime + 0.5);
      master.gain.exponentialRampToValueAtTime(0.06, audioCtx.currentTime + 4.2);
      master.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 4.95);
      master.connect(dest);

      [261.63, 329.63, 392.0, 523.25].forEach((freq, idx) => {
        const osc = audioCtx.createOscillator();
        osc.type = idx % 2 === 0 ? 'sine' : 'triangle';
        osc.frequency.value = freq;
        osc.connect(master);
        osc.start();
        osc.stop(audioCtx.currentTime + durationMs / 1000);
      });

      combinedStream = new MediaStream([
        ...canvasStream.getVideoTracks(),
        ...dest.stream.getAudioTracks(),
      ]);
    }
  } catch {
    combinedStream = canvasStream;
  }

  const mimeCandidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
    'video/mp4',
  ];
  const mimeType = mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
  const recorder = new MediaRecorder(combinedStream, mimeType ? { mimeType } : undefined);
  const chunks = [];
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  const recordingDone = new Promise((resolve, reject) => {
    recorder.onstop = () => resolve();
    recorder.onerror = (e) => reject(e.error || new Error('MediaRecorder error'));
  });

  recorder.start(100);
  const start = performance.now();

  await new Promise((resolve) => {
    function renderFrame(now) {
      const elapsed = now - start;
      const t = Math.min(1, elapsed / durationMs);

      // Deep slate studio gradient
      const bg = ctx.createLinearGradient(0, 0, width, height);
      bg.addColorStop(0, '#0c111b');
      bg.addColorStop(0.5, '#121b2b');
      bg.addColorStop(1, '#090c12');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, width, height);

      // Smooth drifting luminous rings
      for (let i = 0; i < 3; i += 1) {
        const angle = t * Math.PI * 2 + i * 2.1;
        const cx = width * 0.5 + Math.cos(angle) * (130 + i * 35);
        const cy = height * 0.5 + Math.sin(angle * 1.2) * (65 + i * 20);
        const r = 110 + i * 28;
        const glow = ctx.createRadialGradient(cx, cy, 8, cx, cy, r);
        glow.addColorStop(0, i === 0 ? 'rgba(56, 189, 248, 0.36)' : 'rgba(148, 163, 184, 0.16)');
        glow.addColorStop(1, 'rgba(56, 189, 248, 0)');
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.fill();
      }

      // Precision HUD frame
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
      ctx.lineWidth = 1;
      ctx.strokeRect(36, 36, width - 72, height - 72);

      // Title
      ctx.fillStyle = '#f8fafc';
      ctx.font = '600 34px Inter, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('ChromeOS Viewer', width / 2, height / 2 - 14);

      ctx.fillStyle = '#94a3b8';
      ctx.font = '400 17px Inter, system-ui, sans-serif';
      ctx.fillText('Universal Offline Video Playback · MP4 · MKV · AVI · MPEG', width / 2, height / 2 + 22);

      // Live frame counter
      ctx.fillStyle = '#38bdf8';
      ctx.font = '500 14px "JetBrains Mono", monospace';
      ctx.fillText(`TC 00:00:0${Math.floor(elapsed / 1000)}.${String(Math.floor(elapsed % 1000)).padStart(3, '0')}`, width / 2, height - 64);

      // Bottom sweep progress bar
      ctx.fillStyle = 'rgba(255, 255, 255, 0.1)';
      ctx.fillRect(140, height - 92, width - 280, 4);
      ctx.fillStyle = '#38bdf8';
      ctx.fillRect(140, height - 92, (width - 280) * t, 4);

      if (elapsed < durationMs) {
        requestAnimationFrame(renderFrame);
      } else {
        resolve();
      }
    }
    requestAnimationFrame(renderFrame);
  });

  recorder.stop();
  await recordingDone;
  if (audioCtx) {
    try {
      await audioCtx.close();
    } catch {
      // Ignore
    }
  }

  const blob = new Blob(chunks, { type: mimeType || 'video/webm' });
  const ext = mimeType.includes('mp4') ? 'mp4' : 'webm';
  const videoFile = new File([blob], `ChromeOS_Viewer_Sample.${ext}`, {
    type: blob.type,
    lastModified: Date.now(),
  });

  const sampleVtt = `WEBVTT

00:00:00.200 --> 00:00:02.400
Welcome to ChromeOS Viewer — offline universal video playback.

00:00:02.500 --> 00:00:04.900
Supports MP4, MKV, AVI, MPEG, WebM, MOV, subtitles, and 200% audio boost.
`;
  const subtitleFile = new File([sampleVtt], 'ChromeOS_Viewer_Sample.vtt', {
    type: 'text/vtt',
  });

  return { videoFile, subtitleFile };
}
