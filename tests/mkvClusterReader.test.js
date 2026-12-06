import { describe, expect, it } from 'vitest';
import {
  MkvClusterReader,
  readEbmlId,
  readEbmlSize,
} from '../src/player/mkvClusterReader.js';

describe('MkvClusterReader & 64-bit EBML VINT parsing', () => {
  it('parses standard 4-byte EBML IDs', () => {
    const buf = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x18, 0x53, 0x80, 0x67]);
    expect(readEbmlId(buf, 0)).toEqual({ id: 0x1a45dfa3, length: 4 });
    expect(readEbmlId(buf, 4)).toEqual({ id: 0x18538067, length: 4 });
  });

  it('parses > 4 GB (64-bit) EBML sizes accurately without 32-bit overflow', () => {
    // 8-byte VINT representing 9,500,000,000 bytes (~9.5 GB = 0x02363E7F00)
    // Leading byte: 0x01 (marker for 8-byte VINT) followed by 7 bytes of 9_500_000_000
    const ninePointFiveGb = new Uint8Array([0x01, 0x00, 0x00, 0x02, 0x36, 0x3e, 0x7f, 0x00]);
    const parsed = readEbmlSize(ninePointFiveGb, 0);
    expect(parsed).toEqual({ size: 9_500_000_000, length: 8, unknown: false });

    // Unknown size sentinel (0x01FFFFFFFFFFFFFF)
    const unknown = new Uint8Array([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    expect(readEbmlSize(unknown, 0)).toEqual({ size: -1, length: 8, unknown: true });
  });

  it('binary-searches 64-bit cue offsets for 9 GB+ movies accurately', () => {
    const fakeReader = new MkvClusterReader({ size: 10_000_000_000 }, {
      segmentDataOffset: 48,
      firstClusterOffset: 4096,
      timestampScale: 1_000_000,
      durationSec: 7200,
      miniHeader: new Uint8Array(64),
      cues: [
        { timeSec: 0, offset: 4096 },
        { timeSec: 1800, offset: 2_500_000_000 },
        { timeSec: 3600, offset: 5_000_000_000 },
        { timeSec: 5400, offset: 7_500_000_000 },
        { timeSec: 7100, offset: 9_800_000_000 },
      ],
    });

    expect(fakeReader.findClusterOffsetForTime(0)).toBe(4096);
    expect(fakeReader.findClusterOffsetForTime(3750)).toBe(5_000_000_000);
    expect(fakeReader.findClusterOffsetForTime(7150)).toBe(9_800_000_000);
  });
});
