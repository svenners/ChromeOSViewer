export const VIDEO_EXTENSIONS = [
  'mp4',
  'm4v',
  'mkv',
  'avi',
  'mpeg',
  'mpg',
  'mpe',
  'm2v',
  'vob',
  'ts',
  'm2ts',
  'mts',
  'webm',
  'mov',
  'flv',
  'wmv',
  'asf',
  'ogv',
  '3gp',
  '3g2',
  'rmvb',
];

export const SUBTITLE_EXTENSIONS = ['vtt', 'srt', 'ass', 'ssa'];

// Containers Chrome can usually play directly with hardware acceleration
const DIRECT_NATIVE_EXTS = new Set(['mp4', 'm4v', 'webm', 'mov', 'ogv']);

// MKV often plays natively if H.264/VP9/AV1 + AAC/Opus, but needs probing for AC3/DTS/subtitles
const HYBRID_INSPECT_EXTS = new Set(['mkv']);

// Video codecs universally safe to -c:v copy into an MP4/fMP4 container for Chrome MSE
const CHROME_SAFE_VIDEO_CODECS = new Set(['h264', 'avc1']);

// Audio codecs guaranteed to play cleanly via -c:a copy inside both native MP4 and MSE fMP4
const CHROME_SAFE_AUDIO_CODECS = new Set(['aac']);

// Audio codecs ChromeOS natively decodes inside an HTML5 <video> MKV without needing FFmpeg
const CHROME_NATIVE_MKV_AUDIO = new Set(['aac', 'opus', 'vorbis', 'mp3', 'flac']);

// Subtitle codecs FFmpeg can cleanly convert to WebVTT
const TEXT_SUBTITLE_CODECS = new Set([
  'subrip',
  'srt',
  'ass',
  'ssa',
  'webvtt',
  'mov_text',
  'text',
  'utf8',
]);

export function getExtension(filename = '') {
  const clean = String(filename).split('?')[0].split('#')[0];
  const idx = clean.lastIndexOf('.');
  if (idx === -1 || idx === clean.length - 1) return '';
  return clean.slice(idx + 1).toLowerCase();
}

export function getBaseName(filename = '') {
  const clean = String(filename).replace(/\\/g, '/').split('/').pop() || '';
  const idx = clean.lastIndexOf('.');
  return idx > 0 ? clean.slice(0, idx) : clean;
}

export function isVideoFile(filename = '', mimeType = '') {
  const ext = getExtension(filename);
  if (VIDEO_EXTENSIONS.includes(ext)) return true;
  if (mimeType && mimeType.startsWith('video/')) return true;
  return false;
}

export function isSubtitleFile(filename = '') {
  return SUBTITLE_EXTENSIONS.includes(getExtension(filename));
}

/**
 * Classifies how the player should initially attempt playback for a file.
 * - 'native': try HTML5 <video> immediately; fall back to FFmpeg on decode error
 * - 'hybrid': try HTML5 <video> AND inspect tracks / watch for unsupported audio (MKV)
 * - 'ffmpeg': container is not natively supported by Chrome (AVI, MPEG, FLV, WMV, TS, VOB)
 */
export function classifyFile(filename = '') {
  const ext = getExtension(filename);
  if (DIRECT_NATIVE_EXTS.has(ext)) {
    return { ext: ext.toUpperCase() || 'VIDEO', tier: 'native', label: 'Direct Native' };
  }
  if (HYBRID_INSPECT_EXTS.has(ext)) {
    return { ext: 'MKV', tier: 'hybrid', label: 'Hybrid Matroska' };
  }
  return {
    ext: ext.toUpperCase() || 'VIDEO',
    tier: 'ffmpeg',
    label: 'Universal Engine',
  };
}

export function parseFrameRate(rateStr) {
  if (!rateStr || rateStr === '0/0') return null;
  if (typeof rateStr === 'number') return rateStr;
  const parts = String(rateStr).split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (den > 0 && Number.isFinite(num)) {
      return Math.round((num / den) * 100) / 100;
    }
  }
  const n = Number(rateStr);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

/**
 * Normalizes raw ffprobe JSON into a concise structured summary for UI & strategy planning.
 */
export function parseProbeSummary(probeJson) {
  const streams = Array.isArray(probeJson?.streams) ? probeJson.streams : [];
  const format = probeJson?.format || {};

  const videoStreams = streams
    .filter((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1)
    .map((s, idx) => ({
      index: s.index,
      relativeIndex: idx,
      codec: (s.codec_name || 'unknown').toLowerCase(),
      codecLong: s.codec_long_name || s.codec_name || 'Unknown',
      width: s.width || 0,
      height: s.height || 0,
      pixFmt: s.pix_fmt || '',
      fps: parseFrameRate(s.avg_frame_rate) || parseFrameRate(s.r_frame_rate),
      bitRate: Number(s.bit_rate) || 0,
    }));

  const audioStreams = streams
    .filter((s) => s.codec_type === 'audio')
    .map((s, idx) => ({
      index: s.index,
      relativeIndex: idx,
      codec: (s.codec_name || 'unknown').toLowerCase(),
      codecLong: s.codec_long_name || s.codec_name || 'Unknown',
      channels: s.channels || 0,
      channelLayout: s.channel_layout || '',
      sampleRate: Number(s.sample_rate) || 0,
      language: s.tags?.language || s.tags?.LANGUAGE || '',
      title: s.tags?.title || s.tags?.TITLE || '',
      isDefault: Boolean(s.disposition?.default),
    }));

  const subtitleStreams = streams
    .filter((s) => s.codec_type === 'subtitle')
    .map((s, idx) => {
      const codec = (s.codec_name || 'unknown').toLowerCase();
      return {
        index: s.index,
        relativeIndex: idx,
        codec,
        language: s.tags?.language || s.tags?.LANGUAGE || '',
        title: s.tags?.title || s.tags?.TITLE || '',
        extractable: TEXT_SUBTITLE_CODECS.has(codec),
        isDefault: Boolean(s.disposition?.default),
      };
    });

  return {
    formatName: format.format_name || '',
    formatLong: format.format_long_name || '',
    duration: Number(format.duration) || 0,
    size: Number(format.size) || 0,
    bitRate: Number(format.bit_rate) || 0,
    videoStreams,
    audioStreams,
    subtitleStreams,
  };
}

/**
 * Determines the fastest reliable FFmpeg strategy to produce a Chrome-playable MP4.
 * Prioritizes lossless stream copy when codecs are already Chrome-compatible.
 */
export function planTranscodeStrategy(probeSummary, options = {}) {
  const { forceFullTranscode = false, audioStreamIndex = 0, allowHevcCopy = false } = options;
  const video = probeSummary?.videoStreams?.[0] || null;
  const definitelyNoAudio = Boolean(probeSummary && probeSummary.audioStreams.length === 0);
  const audio =
    probeSummary?.audioStreams?.[audioStreamIndex] || probeSummary?.audioStreams?.[0] || null;

  const videoCodec = video?.codec || 'unknown';
  const audioCodec = audio?.codec || null;
  const pixFmt = (video?.pixFmt || '').toLowerCase();

  // 10-bit H.264 (yuv420p10le) is not universally supported in hardware decoders
  const is10BitH264 = videoCodec === 'h264' && pixFmt.includes('10');
  const isHevc = videoCodec === 'hevc' || videoCodec === 'h265';
  const canCopyVideo =
    !forceFullTranscode &&
    Boolean(video) &&
    ((CHROME_SAFE_VIDEO_CODECS.has(videoCodec) && !is10BitH264) || (allowHevcCopy && isHevc));

  const copyVideoArgs = isHevc ? ['-c:v', 'copy', '-tag:v', 'hvc1'] : ['-c:v', 'copy'];

  const canCopyAudio =
    !forceFullTranscode &&
    (definitelyNoAudio || (Boolean(audio) && CHROME_SAFE_AUDIO_CODECS.has(audioCodec)));

  const targetAudioIdx = definitelyNoAudio ? -1 : audio ? audio.relativeIndex : audioStreamIndex;

  if (canCopyVideo && canCopyAudio) {
    return {
      mode: 'remux',
      label: 'Fast Remux',
      description: `Lossless container remux (${videoCodec.toUpperCase()}${audioCodec ? ' + ' + audioCodec.toUpperCase() : ''})`,
      videoArgs: copyVideoArgs,
      audioArgs: definitelyNoAudio ? ['-an'] : ['-c:a', 'copy'],
      audioStreamIndex: targetAudioIdx,
      needsAudioFix: false,
    };
  }

  if (canCopyVideo && !canCopyAudio) {
    return {
      mode: 'audio-transcode',
      label: 'Fast Audio Convert',
      description: `Keeping ${videoCodec.toUpperCase()} video, converting ${(audioCodec || 'audio').toUpperCase()} audio to AAC`,
      videoArgs: copyVideoArgs,
      audioArgs: ['-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-ar', '48000'],
      audioStreamIndex: targetAudioIdx,
      needsAudioFix: true,
    };
  }

  return {
    mode: 'full-transcode',
    label: 'Universal Transcode',
    description: `Converting ${videoCodec.toUpperCase()}${audioCodec ? ' + ' + audioCodec.toUpperCase() : ''} to H.264 / AAC MP4`,
    videoArgs: [
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '23',
      '-pix_fmt',
      'yuv420p',
    ],
    audioArgs: definitelyNoAudio
      ? ['-an']
      : ['-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000'],
    audioStreamIndex: targetAudioIdx,
    needsAudioFix: !canCopyAudio,
  };
}

/**
 * Returns true if the probed media has an audio stream whose codec ChromeOS cannot
 * natively play inside HTML5 <video> (e.g., AC-3, E-AC-3, DTS, TrueHD, PCM, MP2, WMA).
 */
export function needsNativeAudioFix(probeSummary, audioStreamIndex = 0) {
  const streams = probeSummary?.audioStreams;
  if (!Array.isArray(streams) || streams.length === 0) return false;
  const audio = streams[audioStreamIndex] || streams[0];
  if (!audio?.codec) return false;
  return !CHROME_NATIVE_MKV_AUDIO.has(audio.codec.toLowerCase());
}

export function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (hrs > 0) return `${hrs}:${pad(mins)}:${pad(secs)}`;
  return `${mins}:${pad(secs)}`;
}

export function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let value = bytes;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 100 || idx === 0 ? Math.round(value) : value.toFixed(1)} ${units[idx]}`;
}

export function formatTrackLabel(track, fallbackPrefix = 'Track') {
  const parts = [];
  if (track.title) parts.push(track.title);
  if (track.language && track.language !== 'und') {
    parts.push(track.language.toUpperCase());
  }
  if (track.codec) {
    parts.push(track.codec.toUpperCase());
  }
  if (track.channels) {
    const ch = track.channels === 6 ? '5.1' : track.channels === 8 ? '7.1' : `${track.channels}ch`;
    parts.push(ch);
  }
  return parts.length > 0 ? parts.join(' · ') : `${fallbackPrefix} ${track.relativeIndex + 1}`;
}

/**
 * Parses video/audio/subtitle stream info from `ffmpeg -v info -i ...` stderr logs.
 * Stops at `Output #0` so output mapping lines are never double-counted.
 */
export function parseFfmpegLogSummary(logs = []) {
  const videoStreams = [];
  const audioStreams = [];
  const subtitleStreams = [];
  let duration = 0;

  for (const line of logs) {
    if (/^\s*Output\s+#0\b/i.test(line)) break;

    const durMatch = line.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (durMatch) {
      duration = Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3]);
    }

    const streamMatch = line.match(
      /Stream\s+#\d+:(\d+)(?:\[[^\]]+\])?(?:\((\w+)\))?.*?:\s*(Video|Audio|Subtitle):\s*([a-zA-Z0-9_]+)/i
    );
    if (!streamMatch) continue;

    const index = Number(streamMatch[1]);
    const language = streamMatch[2] || '';
    const type = streamMatch[3].toLowerCase();
    const codec = streamMatch[4].toLowerCase();

    if (type === 'video') {
      const resMatch = line.match(/,\s*(\d{2,5})x(\d{2,5})\b/);
      const fpsMatch = line.match(/(\d+(?:\.\d+)?)\s*fps\b/i);
      const pixMatch = line.match(/,\s*(yuv[a-z0-9]+|rgb[a-z0-9]+|nv12)\b/i);
      videoStreams.push({
        index,
        relativeIndex: videoStreams.length,
        codec,
        codecLong: codec.toUpperCase(),
        width: resMatch ? Number(resMatch[1]) : 0,
        height: resMatch ? Number(resMatch[2]) : 0,
        pixFmt: pixMatch ? pixMatch[1] : '',
        fps: fpsMatch ? Number(fpsMatch[1]) : null,
        bitRate: 0,
      });
    } else if (type === 'audio') {
      const channels = /5\.1/i.test(line) ? 6 : /7\.1/i.test(line) ? 8 : /mono/i.test(line) ? 1 : 2;
      audioStreams.push({
        index,
        relativeIndex: audioStreams.length,
        codec,
        codecLong: codec.toUpperCase(),
        channels,
        channelLayout: '',
        sampleRate: 0,
        language,
        title: '',
        isDefault: audioStreams.length === 0,
      });
    } else if (type === 'subtitle') {
      subtitleStreams.push({
        index,
        relativeIndex: subtitleStreams.length,
        codec,
        language,
        title: '',
        extractable: TEXT_SUBTITLE_CODECS.has(codec),
        isDefault: false,
      });
    }
  }

  if (!videoStreams.length && !audioStreams.length && !subtitleStreams.length) {
    return null;
  }

  return {
    formatName: '',
    formatLong: '',
    duration,
    size: 0,
    bitRate: 0,
    videoStreams,
    audioStreams,
    subtitleStreams,
  };
}

