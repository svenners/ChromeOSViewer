/**
 * Lightweight binary helpers for inspecting fragmented MP4 (fMP4) init segments
 * so MediaSource.addSourceBuffer() always receives the exact codec profile/level string.
 */

function hexByte(b) {
  return b.toString(16).padStart(2, '0');
}

function findFourCC(bytes, fourcc, start = 0, end = bytes.length) {
  const c0 = fourcc.charCodeAt(0);
  const c1 = fourcc.charCodeAt(1);
  const c2 = fourcc.charCodeAt(2);
  const c3 = fourcc.charCodeAt(3);
  const limit = Math.min(end, bytes.length) - 4;
  for (let i = Math.max(0, start); i <= limit; i += 1) {
    if (
      bytes[i] === c0 &&
      bytes[i + 1] === c1 &&
      bytes[i + 2] === c2 &&
      bytes[i + 3] === c3
    ) {
      return i;
    }
  }
  return -1;
}

/**
 * Inspects an fMP4 segment's moov/stsd boxes to derive the exact MSE MIME string.
 * Supports H.264 (avcC), VP9 (vpcC), AV1 (av1C), and AAC (mp4a).
 */
export function detectFmp4MimeType(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // Only scan the init portion (before first mdat, capped at 256 KB)
  const mdatPos = findFourCC(data, 'mdat', 0, Math.min(data.length, 262144));
  const scanEnd = mdatPos > 0 ? mdatPos : Math.min(data.length, 262144);

  const codecs = [];

  // H.264 AVC DecoderConfigurationRecord ('avcC')
  // Layout after 'avcC' (4 bytes): configurationVersion(1), AVCProfileIndication(1),
  // profile_compatibility(1), AVCLevelIndication(1)
  const avcCPos = findFourCC(data, 'avcC', 0, scanEnd);
  if (avcCPos !== -1 && avcCPos + 7 < data.length) {
    const profile = hexByte(data[avcCPos + 5]);
    const compat = hexByte(data[avcCPos + 6]);
    const level = hexByte(data[avcCPos + 7]);
    codecs.push(`avc1.${profile}${compat}${level}`);
  } else if (findFourCC(data, 'vpcC', 0, scanEnd) !== -1) {
    codecs.push('vp09.00.10.08');
  } else if (findFourCC(data, 'av1C', 0, scanEnd) !== -1) {
    codecs.push('av01.0.04M.08');
  }

  // Audio track detection ('mp4a' = AAC/MP3, 'Opus' = Opus)
  if (findFourCC(data, 'mp4a', 0, scanEnd) !== -1) {
    codecs.push('mp4a.40.2');
  } else if (findFourCC(data, 'Opus', 0, scanEnd) !== -1) {
    codecs.push('opus');
  }

  if (codecs.length === 0) {
    return 'video/mp4; codecs="avc1.640028, mp4a.40.2"';
  }
  return `video/mp4; codecs="${codecs.join(', ')}"`;
}

/**
 * Returns the buffered range containing `time` (with a small tolerance), or null.
 */
export function getBufferedRangeAt(buffered, time, tolerance = 0.35) {
  if (!buffered || typeof buffered.length !== 'number') return null;
  for (let i = 0; i < buffered.length; i += 1) {
    const start = buffered.start(i);
    const end = buffered.end(i);
    if (time >= start - tolerance && time <= end + tolerance) {
      return { start, end };
    }
  }
  return null;
}

/**
 * Computes how many seconds are currently buffered ahead of `time`.
 */
export function getBufferedAhead(buffered, time) {
  const range = getBufferedRangeAt(buffered, time, 0.4);
  if (!range) return 0;
  return Math.max(0, range.end - time);
}
