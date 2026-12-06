import { describe, expect, it } from 'vitest';
import {
  detectFmp4MimeType,
  extractMp4MediaFragments,
  findNextBufferedRangeAfter,
  getBufferedAhead,
  getBufferedRangeAt,
} from '../src/player/mp4Probe.js';

function asciiBytes(str) {
  return Array.from(str, (c) => c.charCodeAt(0));
}

describe('mp4Probe & MSE buffer helpers', () => {
  it('detects exact H.264 avcC profile/level + AAC mp4a MIME string', () => {
    const bytes = new Uint8Array([
      ...asciiBytes('ftypisom'),
      ...asciiBytes('moov'),
      ...asciiBytes('avcC'),
      0x01,
      0x4d,
      0x40,
      0x1f,
      ...asciiBytes('mp4a'),
      0x00,
      ...asciiBytes('mdat'),
    ]);
    expect(detectFmp4MimeType(bytes)).toBe('video/mp4; codecs="avc1.4d401f, mp4a.40.2"');
  });

  it('detects HEVC hvcC Main 10 profile/level + AAC mp4a MIME string', () => {
    // hvcC: version=1, profile=2 (Main 10), compat=0x20000000 (bit-reversed -> 0x4), constraints=0xB0.., level=150 (5.0)
    const bytes = new Uint8Array([
      ...asciiBytes('ftypisom'),
      ...asciiBytes('moov'),
      ...asciiBytes('hvcC'),
      0x01, // +4 version
      0x02, // +5 space=0, tier=L, profile=2 (Main 10)
      0x20, 0x00, 0x00, 0x00, // +6..9 compat flags
      0xb0, 0x00, 0x00, 0x00, 0x00, 0x00, // +10..15 constraints
      150, // +16 level 5.0
      ...asciiBytes('mp4a'),
      ...asciiBytes('mdat'),
    ]);
    expect(detectFmp4MimeType(bytes)).toBe('video/mp4; codecs="hvc1.2.4.L150.B0, mp4a.40.2"');
  });

  it('returns video-only MIME string when no audio box exists', () => {
    const bytes = new Uint8Array([
      ...asciiBytes('ftypisom'),
      ...asciiBytes('avcC'),
      0x01,
      0x64,
      0x00,
      0x28,
      ...asciiBytes('mdat'),
    ]);
    expect(detectFmp4MimeType(bytes)).toBe('video/mp4; codecs="avc1.640028"');
  });

  it('computes buffered range membership, lookahead seconds, and micro-gap recovery', () => {
    const ranges = [
      [0, 2.95],
      [3.12, 9.0],
    ];
    const mockBuffered = {
      length: ranges.length,
      start: (i) => ranges[i][0],
      end: (i) => ranges[i][1],
    };

    expect(getBufferedRangeAt(mockBuffered, 1.5)).toEqual({ start: 0, end: 2.95 });
    expect(getBufferedAhead(mockBuffered, 1.5)).toBeCloseTo(1.45, 2);
    expect(findNextBufferedRangeAfter(mockBuffered, 2.95, 1.5)).toEqual({ start: 3.12, end: 9.0 });
    expect(findNextBufferedRangeAfter(mockBuffered, 9.0, 1.5)).toBeNull();
  });

  it('strips ftyp/moov init boxes and trailing mfra while preserving moof+mdat fragments', () => {
    const makeBox = (type, payloadLen) => {
      const size = 8 + payloadLen;
      const buf = new Uint8Array(size);
      new DataView(buf.buffer).setUint32(0, size, false);
      buf.set(asciiBytes(type), 4);
      return buf;
    };
    const parts = [
      makeBox('ftyp', 8),
      makeBox('moov', 12),
      makeBox('moof', 10),
      makeBox('mdat', 20),
      makeBox('mfra', 6),
    ];
    const full = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
    let off = 0;
    for (const p of parts) {
      full.set(p, off);
      off += p.length;
    }

    const mediaOnly = extractMp4MediaFragments(full);
    expect(mediaOnly.byteLength).toBe(18 + 28); // moof(18) + mdat(28)
    expect(String.fromCharCode(...mediaOnly.slice(4, 8))).toBe('moof');
  });
});
