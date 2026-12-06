import { afterEach, describe, expect, it, vi } from 'vitest';
import { MseStreamPlayer } from '../src/player/mseStreamPlayer.js';

function makeFakeMp4Box(type, payloadSize = 8) {
  const size = 8 + payloadSize;
  const buf = new Uint8Array(size);
  const view = new DataView(buf.buffer);
  view.setUint32(0, size, false);
  for (let i = 0; i < 4; i += 1) {
    buf[4 + i] = type.charCodeAt(i);
  }
  return buf;
}

function makeFakeFmp4(markerByte) {
  const ftyp = makeFakeMp4Box('ftyp', 12);
  const moov = makeFakeMp4Box('moov', 24);
  const moof = makeFakeMp4Box('moof', 16);
  const mdat = makeFakeMp4Box('mdat', 48);
  mdat[8] = markerByte;

  const total = ftyp.length + moov.length + moof.length + mdat.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of [ftyp, moov, moof, mdat]) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

class FakeSourceBuffer extends EventTarget {
  constructor() {
    super();
    this.mode = 'segments';
    this.timestampOffset = 0;
    this.updating = false;
    this.appends = [];
    this.ranges = [];
    this.buffered = {
      get length() {
        return this._ranges.length;
      },
      start: (i) => this.ranges[i][0],
      end: (i) => this.ranges[i][1],
      _ranges: this.ranges,
    };
  }

  appendBuffer(data) {
    this.updating = true;
    const start = this.timestampOffset;
    const end = start + 4;
    this.appends.push({ start, byteLength: data.byteLength, data: new Uint8Array(data) });
    if (this.ranges.length === 0) {
      this.ranges.push([start, end]);
    } else {
      const last = this.ranges[this.ranges.length - 1];
      if (start <= last[1] + 0.5) {
        last[1] = Math.max(last[1], end);
      } else {
        this.ranges.push([start, end]);
      }
    }
    queueMicrotask(() => {
      this.updating = false;
      this.dispatchEvent(new Event('updateend'));
    });
  }

  remove() {
    queueMicrotask(() => this.dispatchEvent(new Event('updateend')));
  }
}

class FakeMediaSource extends EventTarget {
  static isTypeSupported() {
    return true;
  }

  constructor() {
    super();
    this.readyState = 'closed';
    this.duration = NaN;
    this.sourceBuffers = [];
  }

  addSourceBuffer() {
    const sb = new FakeSourceBuffer();
    this.sourceBuffers.push(sb);
    return sb;
  }

  endOfStream() {
    this.readyState = 'ended';
  }
}

describe('MseStreamPlayer parallel multi-worker GOP pool', () => {
  const originalMediaSource = window.MediaSource;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  afterEach(() => {
    window.MediaSource = originalMediaSource;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it('dispatches consecutive GOP windows across parallel workers and appends in strict playback order', async () => {
    window.MediaSource = FakeMediaSource;
    globalThis.MediaSource = FakeMediaSource;

    let activeMs = null;
    URL.createObjectURL = vi.fn((ms) => {
      activeMs = ms;
      queueMicrotask(() => {
        ms.readyState = 'open';
        ms.dispatchEvent(new Event('sourceopen'));
      });
      return 'blob:fake-mse';
    });
    URL.revokeObjectURL = vi.fn();

    const videoEl = new EventTarget();
    videoEl.currentTime = 0;
    videoEl.paused = false;
    videoEl.readyState = 4;

    const windows = [
      { startOffset: 0, nextOffset: 100, startTimeSec: 0, endTimeSec: 4, hasMore: true, marker: 10 },
      { startOffset: 100, nextOffset: 200, startTimeSec: 4, endTimeSec: 8, hasMore: true, marker: 20 },
      { startOffset: 200, nextOffset: 300, startTimeSec: 8, endTimeSec: 12, hasMore: true, marker: 30 },
      { startOffset: 300, nextOffset: -1, startTimeSec: 12, endTimeSec: 16, hasMore: false, marker: 40 },
    ];

    const auxEngines = [];
    const concurrentWorkersSeen = new Set();
    let inFlight = 0;
    let maxConcurrency = 0;

    const fakePrimaryEngine = {
      id: 'primary',
      async openMkvClusterStreamSession() {
        return {
          isClusterMode: true,
          duration: 16,
          strategy: { mode: 'full-transcode', label: 'Universal Transcode' },
          probeSummary: null,
          reader: {
            firstClusterOffset: 0,
            async readClusterWindow(offset) {
              return windows.find((w) => w.startOffset === offset) || null;
            },
          },
          async encodeClusterAtOffset(offset) {
            const win = windows.find((w) => w.startOffset === offset);
            return {
              data: makeFakeFmp4(win.marker),
              usedCopyTs: false,
              startTimeSec: win.startTimeSec,
              endTimeSec: win.endTimeSec,
              nextOffset: win.nextOffset,
              hasMore: win.hasMore,
            };
          },
          async encodeWindowOnEngine(engine, win) {
            concurrentWorkersSeen.add(engine.id);
            inFlight += 1;
            maxConcurrency = Math.max(maxConcurrency, inFlight);

            // Deliberately make earlier window (4s) finish SLOWER than later windows (8s, 12s)
            // to verify strict FIFO append ordering!
            const delayMs = win.startTimeSec === 4 ? 70 : win.startTimeSec === 8 ? 15 : 5;
            await new Promise((r) => setTimeout(r, delayMs));
            inFlight -= 1;

            return {
              data: makeFakeFmp4(win.marker),
              usedCopyTs: false,
              startTimeSec: win.startTimeSec,
              endTimeSec: win.endTimeSec,
              nextOffset: win.nextOffset,
              hasMore: win.hasMore,
            };
          },
          spawnAuxiliaryEngine() {
            const aux = {
              id: `aux-${auxEngines.length + 1}`,
              canceled: false,
              ensureLoaded: vi.fn(async () => {}),
              cancel: vi.fn(() => {
                aux.canceled = true;
              }),
            };
            auxEngines.push(aux);
            return aux;
          },
          async close() {},
        };
      },
    };

    const player = new MseStreamPlayer(videoEl, fakePrimaryEngine);
    const result = await player.start({ name: 'test-4k.mkv', size: 20_000_000_000 });

    expect(result.workerCount).toBeGreaterThanOrEqual(2);
    expect(auxEngines.length).toBe(result.workerCount - 1);

    // Wait for all 4 windows to finish encoding and appending
    await new Promise((r) => setTimeout(r, 220));

    const sb = activeMs.sourceBuffers[0];
    expect(sb.appends.length).toBe(4);
    expect(sb.appends.map((a) => a.start)).toEqual([0, 4, 8, 12]);
    // Verify multiple workers actually encoded concurrently
    expect(maxConcurrency).toBeGreaterThanOrEqual(2);
    expect(concurrentWorkersSeen.size).toBeGreaterThanOrEqual(2);

    // Chunks >= 1 should have stripped ftyp/moov and start directly with 'moof'
    for (let i = 1; i < sb.appends.length; i += 1) {
      const fourcc = String.fromCharCode(...sb.appends[i].data.slice(4, 8));
      expect(fourcc).toBe('moof');
    }

    await player.destroy();
    for (const aux of auxEngines) {
      expect(aux.cancel).toHaveBeenCalledTimes(1);
    }
  });

  it('resolves user worker preferences and supports live scaling via setWorkerCount()', async () => {
    const { resolveParallelWorkerCount } = await import('../src/player/mseStreamPlayer.js');
    expect(resolveParallelWorkerCount('auto', 2)).toBe(2);
    expect(resolveParallelWorkerCount('auto', 4)).toBe(3);
    expect(resolveParallelWorkerCount('auto', 8)).toBe(4);
    expect(resolveParallelWorkerCount(6, 8)).toBe(6);
    expect(resolveParallelWorkerCount('8', 8)).toBe(8);
    expect(resolveParallelWorkerCount(16, 8)).toBe(8);

    window.MediaSource = FakeMediaSource;
    globalThis.MediaSource = FakeMediaSource;
    URL.createObjectURL = vi.fn((ms) => {
      queueMicrotask(() => {
        ms.readyState = 'open';
        ms.dispatchEvent(new Event('sourceopen'));
      });
      return 'blob:fake-mse-scale';
    });
    URL.revokeObjectURL = vi.fn();

    const videoEl = new EventTarget();
    videoEl.currentTime = 0;
    videoEl.paused = false;
    videoEl.readyState = 4;

    const auxEngines = [];
    const fakePrimaryEngine = {
      async openMkvClusterStreamSession() {
        return {
          isClusterMode: true,
          duration: 100,
          strategy: { mode: 'full-transcode', label: 'Universal Transcode' },
          probeSummary: null,
          reader: {
            firstClusterOffset: 0,
            async readClusterWindow() {
              return null;
            },
          },
          async encodeClusterAtOffset() {
            return {
              data: makeFakeFmp4(1),
              usedCopyTs: false,
              startTimeSec: 0,
              endTimeSec: 4,
              nextOffset: 100,
              hasMore: true,
            };
          },
          async encodeWindowOnEngine() {
            return {
              data: makeFakeFmp4(2),
              usedCopyTs: false,
              startTimeSec: 4,
              endTimeSec: 8,
              nextOffset: -1,
              hasMore: false,
            };
          },
          spawnAuxiliaryEngine() {
            const aux = {
              ensureLoaded: vi.fn(async () => {}),
              cancel: vi.fn(),
            };
            auxEngines.push(aux);
            return aux;
          },
          async close() {},
        };
      },
    };

    const player = new MseStreamPlayer(videoEl, fakePrimaryEngine);
    const result = await player.start({ name: 'test-4k.mkv', size: 20_000_000_000 }, { workerCount: 6 });
    expect(result.workerCount).toBe(6);
    expect(auxEngines.length).toBe(5);

    // Live scale UP to 8 workers
    expect(player.setWorkerCount(8)).toBe(8);
    expect(auxEngines.length).toBe(7);

    // Live scale DOWN to 4 workers (3 excess aux engines canceled cleanly)
    expect(player.setWorkerCount(4)).toBe(4);
    expect(auxEngines.slice(3).every((a) => a.cancel.mock.calls.length === 1)).toBe(true);

    await player.destroy();
  });
});
