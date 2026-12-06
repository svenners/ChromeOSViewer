/**
 * Lightweight binary helpers for inspecting fragmented MP4 (fMP4) init segments
 * so MediaSource.addSourceBuffer() always receives the exact codec profile/level string
 * (supporting H.264 avcC, HEVC/H.265 hvcC, VP9 vpcC, AV1 av1C, AAC mp4a, and Opus).
 */

function hexByte(b) {
  return b.toString(16).padStart(2, '0');
}

function reverseByteBits(b) {
  let out = 0;
  for (let i = 0; i < 8; i += 1) {
    out = (out << 1) | ((b >> i) & 1);
  }
  return out;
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
 * Checks whether this ChromeOS device supports hardware-accelerated HEVC (H.265) in MSE fMP4.
 */
export function browserSupportsHevcMse() {
  if (
    typeof window === 'undefined' ||
    !('MediaSource' in window) ||
    typeof window.MediaSource.isTypeSupported !== 'function'
  ) {
    return false;
  }
  return (
    window.MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"') ||
    window.MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L120.90"') ||
    window.MediaSource.isTypeSupported('video/mp4; codecs="hvc1.2.4.L150.B0"') ||
    window.MediaSource.isTypeSupported('video/mp4; codecs="hvc1.2.4.H150.B0"') ||
    window.MediaSource.isTypeSupported('video/mp4; codecs="hev1.1.6.L93.B0"') ||
    window.MediaSource.isTypeSupported('video/mp4; codecs="hev1.1.6.L120.90"')
  );
}

/**
 * Parses an ISO/IEC 14496-15 HEVCDecoderConfigurationRecord ('hvcC') into an RFC 6381 codec string.
 */
export function parseHvcCCodec(data, hvcCPos) {
  if (hvcCPos === -1 || hvcCPos + 16 >= data.length) return null;
  // Layout after 'hvcC' (4 bytes):
  // +4: configurationVersion (1)
  // +5: general_profile_space(2) | general_tier_flag(1) | general_profile_idc(5)
  // +6..9: general_profile_compatibility_flags (32-bit)
  // +10..15: general_constraint_indicator_flags (6 bytes)
  // +16: general_level_idc (1)
  const b5 = data[hvcCPos + 5];
  const profileSpaceIdx = (b5 >> 6) & 0x03;
  const profileSpace = ['', 'A', 'B', 'C'][profileSpaceIdx] || '';
  const tier = (b5 >> 5) & 0x01 ? 'H' : 'L';
  const profileIdc = b5 & 0x1f;

  // RFC 6381 specifies reversed bit order across the 32-bit compatibility flags
  const compatVal =
    ((reverseByteBits(data[hvcCPos + 9]) << 24) >>> 0) +
    (reverseByteBits(data[hvcCPos + 8]) << 16) +
    (reverseByteBits(data[hvcCPos + 7]) << 8) +
    reverseByteBits(data[hvcCPos + 6]);
  const compatHex = (compatVal >>> 0).toString(16).toUpperCase();

  const levelIdc = data[hvcCPos + 16];

  const constraints = [];
  for (let i = 0; i < 6; i += 1) {
    constraints.push(data[hvcCPos + 10 + i]);
  }
  while (constraints.length > 1 && constraints[constraints.length - 1] === 0) {
    constraints.pop();
  }
  const constraintSuffix = constraints.map((c) => c.toString(16).toUpperCase()).join('.');

  return `hvc1.${profileSpace}${profileIdc}.${compatHex}.${tier}${levelIdc}.${constraintSuffix}`;
}

/**
 * Inspects an fMP4 segment's moov/stsd boxes to derive the exact MSE MIME string.
 * Supports H.264 (avcC), HEVC/H.265 (hvcC), VP9 (vpcC), AV1 (av1C), and AAC (mp4a).
 */
export function detectFmp4MimeType(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const mdatPos = findFourCC(data, 'mdat', 0, Math.min(data.length, 262144));
  const scanEnd = mdatPos > 0 ? mdatPos : Math.min(data.length, 262144);

  const codecs = [];

  const avcCPos = findFourCC(data, 'avcC', 0, scanEnd);
  const hvcCPos = findFourCC(data, 'hvcC', 0, scanEnd);

  if (avcCPos !== -1 && avcCPos + 7 < data.length) {
    const profile = hexByte(data[avcCPos + 5]);
    const compat = hexByte(data[avcCPos + 6]);
    const level = hexByte(data[avcCPos + 7]);
    codecs.push(`avc1.${profile}${compat}${level}`);
  } else if (hvcCPos !== -1) {
    const parsedHevc = parseHvcCCodec(data, hvcCPos) || 'hvc1.1.6.L120.90';
    codecs.push(parsedHevc);
  } else if (findFourCC(data, 'vpcC', 0, scanEnd) !== -1) {
    codecs.push('vp09.00.10.08');
  } else if (findFourCC(data, 'av1C', 0, scanEnd) !== -1) {
    codecs.push('av01.0.04M.08');
  }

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
 * Resolves a browser-supported MSE MIME type from detected fMP4 init bytes,
 * trying exact codec string first and falling back to standard HEVC profile strings if needed.
 */
export function resolveSupportedMseMime(bytes) {
  const exact = detectFmp4MimeType(bytes);
  if (typeof MediaSource === 'undefined' || MediaSource.isTypeSupported(exact)) {
    return exact;
  }

  // Some ChromeOS builds reject exotic HEVC constraint bytes while accepting standard Main/Main10
  if (exact.includes('hvc1.')) {
    const hasAudio = exact.includes('mp4a.40.2');
    const audioSuffix = hasAudio ? ', mp4a.40.2' : '';
    const fallbacks = [
      `video/mp4; codecs="hvc1.2.4.H150.B0${audioSuffix}"`,
      `video/mp4; codecs="hvc1.2.4.L150.B0${audioSuffix}"`,
      `video/mp4; codecs="hvc1.2.4.L153.B0${audioSuffix}"`,
      `video/mp4; codecs="hvc1.1.6.L120.90${audioSuffix}"`,
      `video/mp4; codecs="hev1.2.4.H150.B0${audioSuffix}"`,
      `video/mp4; codecs="hev1.2.4.L150.B0${audioSuffix}"`,
      `video/mp4; codecs="hev1.1.6.L120.90${audioSuffix}"`,
    ];
    for (const candidate of fallbacks) {
      if (MediaSource.isTypeSupported(candidate)) return candidate;
    }
  }

  return exact;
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
 * Finds the next buffered range starting strictly after `time` within `maxGapSec`.
 */
export function findNextBufferedRangeAfter(buffered, time, maxGapSec = 1.5) {
  if (!buffered || typeof buffered.length !== 'number') return null;
  for (let i = 0; i < buffered.length; i += 1) {
    const start = buffered.start(i);
    const end = buffered.end(i);
    if (start > time && start - time <= maxGapSec && end > start + 0.1) {
      return { start, end };
    }
  }
  return null;
}

/**
 * Strips duplicate top-level `ftyp`/`moov` init boxes and trailing `mfra` boxes from
 * subsequent fMP4 chunks, returning only the contiguous `moof` + `mdat` media fragments.
 * Prevents Chrome's hardware HEVC/H.264 decoder from flushing and re-initializing at chunk boundaries.
 */
export function extractMp4MediaFragments(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (data.byteLength < 16) return data;

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let pos = 0;
  let firstMoofStart = -1;
  let lastMediaEnd = -1;

  while (pos + 8 <= data.byteLength) {
    let size = view.getUint32(pos, false);
    const type = String.fromCharCode(
      data[pos + 4],
      data[pos + 5],
      data[pos + 6],
      data[pos + 7]
    );

    if (size === 1 && pos + 16 <= data.byteLength) {
      // 64-bit extended box size
      const hi = view.getUint32(pos + 8, false);
      const lo = view.getUint32(pos + 12, false);
      size = hi * 4294967296 + lo;
    } else if (size === 0) {
      size = data.byteLength - pos;
    }

    if (size < 8 || pos + size > data.byteLength) break;

    if (type === 'moof' && firstMoofStart === -1) {
      firstMoofStart = pos;
    }
    if (type === 'moof' || type === 'mdat') {
      lastMediaEnd = pos + size;
    }

    pos += size;
  }

  if (firstMoofStart >= 0 && lastMediaEnd > firstMoofStart) {
    return data.subarray(firstMoofStart, lastMediaEnd);
  }
  return data;
}

/**
 * Computes how many seconds are currently buffered ahead of `time`.
 */
export function getBufferedAhead(buffered, time) {
  const range = getBufferedRangeAt(buffered, time, 0.4);
  if (!range) return 0;
  return Math.max(0, range.end - time);
}
