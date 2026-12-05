import { describe, expect, it } from 'vitest';
import {
  detectFmp4MimeType,
  getBufferedAhead,
  getBufferedRangeAt,
} from '../src/player/mp4Probe.js';

function asciiBytes(str) {
  return Array.from(str, (c) => c.charCodeAt(0));
}

describe('mp4Probe & MSE buffer helpers', () => {
  it('detects exact H.264 avcC profile/level + AAC mp4a MIME string', () => {
    // Minimal synthetic init header containing avcC (profile 0x4d, compat 0x40, level 0x1f) and mp4a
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

  it('computes buffered range membership and lookahead seconds', () => {
    const ranges = [
      [0, 12.5],
      [30, 42],
    ];
    const mockBuffered = {
      length: ranges.length,
      start: (i) => ranges[i][0],
      end: (i) => ranges[i][1],
    };

    expect(getBufferedRangeAt(mockBuffered, 5)).toEqual({ start: 0, end: 12.5 });
    expect(getBufferedRangeAt(mockBuffered, 20)).toBeNull();
    expect(getBufferedAhead(mockBuffered, 4.5)).toBeCloseTo(8.0, 2);
    expect(getBufferedAhead(mockBuffered, 20)).toBe(0);
  });
});
