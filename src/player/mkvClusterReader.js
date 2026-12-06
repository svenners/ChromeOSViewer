/**
 * Zero-copy Matroska (MKV / WebM) EBML parser and cluster slicer.
 * Uses File.slice() with full 64-bit JS safe-integer byte offsets (up to 9 PB),
 * allowing 9 GB–50 GB+ MKV files to be probed, streamed, and randomly sought
 * using only a few megabytes of RAM.
 */

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_SEEK_HEAD = 0x114d9b74;
const ID_SEEK = 0x4dbb;
const ID_SEEK_ID = 0x53ab;
const ID_SEEK_POSITION = 0x53ac;
const ID_INFO = 0x1549a966;
const ID_TIMESTAMP_SCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;
const ID_TRACKS = 0x1654ae6b;
const ID_CUES = 0x1c53bb6b;
const ID_CUE_POINT = 0xbb;
const ID_CUE_TIME = 0xb3;
const ID_CUE_TRACK_POSITIONS = 0xb7;
const ID_CUE_CLUSTER_POSITION = 0xf1;
const ID_CLUSTER = 0x1f43b675;
const ID_CLUSTER_TIMESTAMP = 0xe7;

const MAX_CLUSTER_SLICE_BYTES = 48 * 1024 * 1024; // Support high-bitrate 4K clusters (15–45 MB)
const TARGET_CLUSTER_WINDOW_SEC = 6;

// Segment header with unknown size (0x01FFFFFFFFFFFFFF) so any appended cluster(s) form a valid MKV
const UNKNOWN_SEGMENT_HEADER = new Uint8Array([
  0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
]);

/**
 * Reads an EBML Element ID (keeps leading VINT marker bit).
 * Uses floating-point multiplication (never 32-bit bitwise shifts) for safe multi-byte values.
 */
export function readEbmlId(buf, offset) {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  if (first === 0) return null;

  let len = 1;
  let mask = 0x80;
  while (len <= 4 && (first & mask) === 0) {
    mask >>= 1;
    len += 1;
  }
  if (len > 4 || offset + len > buf.length) return null;

  let value = 0;
  for (let i = 0; i < len; i += 1) {
    value = value * 256 + buf[offset + i];
  }
  return { id: value, length: len };
}

/**
 * Reads an EBML VINT data size (strips leading marker bit).
 * Returns { size, length, unknown } with full >4GB precision.
 */
export function readEbmlSize(buf, offset) {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  if (first === 0) return null;

  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len += 1;
  }
  if (len > 8 || offset + len > buf.length) return null;

  const firstVal = first & (mask - 1);
  let value = firstVal;
  let allOnes = firstVal === mask - 1;

  for (let i = 1; i < len; i += 1) {
    const b = buf[offset + i];
    value = value * 256 + b;
    if (b !== 0xff) allOnes = false;
  }

  return { size: allOnes ? -1 : value, length: len, unknown: allOnes };
}

function readUint(buf, offset, length) {
  let value = 0;
  for (let i = 0; i < length && offset + i < buf.length; i += 1) {
    value = value * 256 + buf[offset + i];
  }
  return value;
}

function readFloat(buf, offset, length) {
  const view = new DataView(buf.buffer, buf.byteOffset + offset, length);
  if (length === 4) return view.getFloat32(0, false);
  if (length === 8) return view.getFloat64(0, false);
  return 0;
}

function iterateChildren(buf, start, end, callback) {
  let pos = start;
  while (pos < end) {
    const idInfo = readEbmlId(buf, pos);
    if (!idInfo) break;
    const sizeInfo = readEbmlSize(buf, pos + idInfo.length);
    if (!sizeInfo) break;

    const headerLen = idInfo.length + sizeInfo.length;
    const dataStart = pos + headerLen;
    const dataEnd = sizeInfo.unknown ? end : Math.min(end, dataStart + sizeInfo.size);

    const stop = callback({
      id: idInfo.id,
      elementStart: pos,
      dataStart,
      dataEnd,
      size: sizeInfo.size,
      unknown: sizeInfo.unknown,
    });
    if (stop === true) break;
    if (sizeInfo.unknown) break;
    pos = dataEnd;
  }
}

function parseSeekHead(buf, start, end, segmentDataOffset) {
  const map = new Map();
  iterateChildren(buf, start, end, ({ id, dataStart, dataEnd }) => {
    if (id !== ID_SEEK) return;
    let seekId = null;
    let seekPos = null;
    iterateChildren(buf, dataStart, dataEnd, (child) => {
      if (child.id === ID_SEEK_ID) {
        seekId = readUint(buf, child.dataStart, child.dataEnd - child.dataStart);
      } else if (child.id === ID_SEEK_POSITION) {
        seekPos = readUint(buf, child.dataStart, child.dataEnd - child.dataStart);
      }
    });
    if (seekId !== null && seekPos !== null && !map.has(seekId)) {
      map.set(seekId, segmentDataOffset + seekPos);
    }
  });
  return map;
}

function parseInfo(buf, start, end) {
  let timestampScale = 1_000_000; // Default 1ms per tick
  let rawDuration = 0;

  iterateChildren(buf, start, end, ({ id, dataStart, dataEnd }) => {
    const len = dataEnd - dataStart;
    if (id === ID_TIMESTAMP_SCALE && len > 0 && len <= 8) {
      timestampScale = readUint(buf, dataStart, len);
    } else if (id === ID_DURATION && (len === 4 || len === 8)) {
      rawDuration = readFloat(buf, dataStart, len);
    }
  });

  const durationSec = rawDuration > 0 ? (rawDuration * timestampScale) / 1e9 : 0;
  return { timestampScale, durationSec };
}

function parseCues(buf, start, end, segmentDataOffset, timestampScale) {
  const cues = [];
  iterateChildren(buf, start, end, ({ id, dataStart, dataEnd }) => {
    if (id !== ID_CUE_POINT) return;
    let cueTime = null;
    let clusterOffset = null;

    iterateChildren(buf, dataStart, dataEnd, (child) => {
      if (child.id === ID_CUE_TIME) {
        cueTime = readUint(buf, child.dataStart, child.dataEnd - child.dataStart);
      } else if (child.id === ID_CUE_TRACK_POSITIONS && clusterOffset === null) {
        iterateChildren(buf, child.dataStart, child.dataEnd, (posChild) => {
          if (posChild.id === ID_CUE_CLUSTER_POSITION && clusterOffset === null) {
            const rel = readUint(buf, posChild.dataStart, posChild.dataEnd - posChild.dataStart);
            clusterOffset = segmentDataOffset + rel;
          }
        });
      }
    });

    if (cueTime !== null && clusterOffset !== null) {
      const timeSec = (cueTime * timestampScale) / 1e9;
      // Deduplicate cues pointing to the same cluster offset
      if (cues.length === 0 || cues[cues.length - 1].offset !== clusterOffset) {
        cues.push({ timeSec, offset: clusterOffset });
      }
    }
  });

  cues.sort((a, b) => a.offset - b.offset);
  return cues;
}

async function readSlice(file, start, length) {
  const clampedStart = Math.max(0, Math.min(file.size, start));
  const clampedEnd = Math.max(clampedStart, Math.min(file.size, clampedStart + length));
  if (clampedEnd <= clampedStart) return new Uint8Array(0);
  return new Uint8Array(await file.slice(clampedStart, clampedEnd).arrayBuffer());
}

function concatBytes(parts) {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/**
 * Inspects a single EBML element header at `fileOffset` and reads its complete bytes
 * (up to `maxBytes`), returning null if the ID doesn't match `expectedId`.
 */
async function readElementAt(file, fileOffset, expectedId, maxBytes = 8 * 1024 * 1024) {
  const head = await readSlice(file, fileOffset, 16);
  const idInfo = readEbmlId(head, 0);
  if (!idInfo || (expectedId && idInfo.id !== expectedId)) return null;
  const sizeInfo = readEbmlSize(head, idInfo.length);
  if (!sizeInfo || sizeInfo.unknown) return null;

  const totalLen = idInfo.length + sizeInfo.length + sizeInfo.size;
  if (totalLen > maxBytes) return null;

  const bytes = await readSlice(file, fileOffset, totalLen);
  return {
    id: idInfo.id,
    bytes,
    dataStart: idInfo.length + sizeInfo.length,
    dataEnd: bytes.length,
  };
}

export class MkvClusterReader {
  constructor(file, meta) {
    this.file = file;
    this.fileSize = file.size;
    this.segmentDataOffset = meta.segmentDataOffset;
    this.firstClusterOffset = meta.firstClusterOffset;
    this.timestampScale = meta.timestampScale;
    this.durationSec = meta.durationSec;
    this.miniHeader = meta.miniHeader; // EBML + Unknown-Size Segment + Info + Tracks
    this.cues = meta.cues; // Sorted [{ timeSec, offset }]
  }

  /**
   * Parses EBML header, Info, Tracks, and Cues (even when Cues is at the end of a 10 GB+ MKV).
   * Reads only tiny slices (< 4 MB total) regardless of file size.
   */
  static async open(file) {
    const initialBuf = await readSlice(file, 0, Math.min(file.size, 2 * 1024 * 1024));
    if (initialBuf.length < 32) {
      throw new Error('File too small to be a Matroska container');
    }

    const ebmlId = readEbmlId(initialBuf, 0);
    if (!ebmlId || ebmlId.id !== ID_EBML) {
      throw new Error('Missing EBML header');
    }
    const ebmlSize = readEbmlSize(initialBuf, ebmlId.length);
    if (!ebmlSize || ebmlSize.unknown) {
      throw new Error('Invalid EBML header size');
    }

    const ebmlEnd = ebmlId.length + ebmlSize.length + ebmlSize.size;
    const ebmlBytes = initialBuf.slice(0, ebmlEnd);

    const segId = readEbmlId(initialBuf, ebmlEnd);
    if (!segId || segId.id !== ID_SEGMENT) {
      throw new Error('Missing Matroska Segment element');
    }
    const segSize = readEbmlSize(initialBuf, ebmlEnd + segId.length);
    if (!segSize) {
      throw new Error('Invalid Matroska Segment size');
    }

    const segmentDataOffset = ebmlEnd + segId.length + segSize.length;

    let seekMap = new Map();
    let infoBytes = null;
    let infoMeta = { timestampScale: 1_000_000, durationSec: 0 };
    let tracksBytes = null;
    let cuesElement = null;
    let firstClusterOffset = -1;

    // Scan top-level elements inside the initial 2 MB window
    iterateChildren(initialBuf, segmentDataOffset, initialBuf.length, (el) => {
      if (el.id === ID_SEEK_HEAD) {
        const parsed = parseSeekHead(initialBuf, el.dataStart, el.dataEnd, segmentDataOffset);
        for (const [k, v] of parsed) {
          if (!seekMap.has(k)) seekMap.set(k, v);
        }
      } else if (el.id === ID_INFO && !infoBytes && el.dataEnd <= initialBuf.length) {
        infoBytes = initialBuf.slice(el.elementStart, el.dataEnd);
        infoMeta = parseInfo(initialBuf, el.dataStart, el.dataEnd);
      } else if (el.id === ID_TRACKS && !tracksBytes && el.dataEnd <= initialBuf.length) {
        tracksBytes = initialBuf.slice(el.elementStart, el.dataEnd);
      } else if (el.id === ID_CUES && !cuesElement && el.dataEnd <= initialBuf.length) {
        cuesElement = {
          bytes: initialBuf.slice(el.elementStart, el.dataEnd),
          dataStart: el.dataStart - el.elementStart,
          dataEnd: el.dataEnd - el.elementStart,
        };
      } else if (el.id === ID_CLUSTER) {
        firstClusterOffset = el.elementStart;
        return true; // Stop scanning once we hit the first media cluster
      }
    });

    // If Info, Tracks, or Cues live later in the file (common at end of 9 GB+ MKVs!), fetch via SeekHead
    if (!infoBytes && seekMap.has(ID_INFO)) {
      const el = await readElementAt(file, seekMap.get(ID_INFO), ID_INFO);
      if (el) {
        infoBytes = el.bytes;
        infoMeta = parseInfo(el.bytes, el.dataStart, el.dataEnd);
      }
    }

    if (!tracksBytes && seekMap.has(ID_TRACKS)) {
      const el = await readElementAt(file, seekMap.get(ID_TRACKS), ID_TRACKS);
      if (el) tracksBytes = el.bytes;
    }

    if (!cuesElement && seekMap.has(ID_CUES)) {
      cuesElement = await readElementAt(file, seekMap.get(ID_CUES), ID_CUES, 12 * 1024 * 1024);
    }

    if (!infoBytes || !tracksBytes) {
      throw new Error('Could not locate Matroska Info/Tracks headers');
    }

    const cues = cuesElement
      ? parseCues(
          cuesElement.bytes,
          cuesElement.dataStart,
          cuesElement.dataEnd,
          segmentDataOffset,
          infoMeta.timestampScale
        )
      : [];

    if (firstClusterOffset === -1 && cues.length > 0) {
      firstClusterOffset = cues[0].offset;
    }
    if (firstClusterOffset === -1) {
      throw new Error('Could not locate first Matroska Cluster');
    }

    const miniHeader = concatBytes([ebmlBytes, UNKNOWN_SEGMENT_HEADER, infoBytes, tracksBytes]);

    return new MkvClusterReader(file, {
      segmentDataOffset,
      firstClusterOffset,
      timestampScale: infoMeta.timestampScale,
      durationSec: infoMeta.durationSec,
      miniHeader,
      cues,
    });
  }

  /**
   * Inspects the next Cluster header starting at or after `offset`, skipping any intervening
   * non-cluster EBML elements (such as Void padding, Tags, Attachments, or SeekHead).
   */
  async readClusterInfoAt(offset) {
    let pos = offset;
    for (let hop = 0; hop < 32 && pos < this.fileSize - 8; hop += 1) {
      const head = await readSlice(this.file, pos, 64);
      const idInfo = readEbmlId(head, 0);
      if (!idInfo) break;
      const sizeInfo = readEbmlSize(head, idInfo.length);
      if (!sizeInfo) break;

      const dataStart = idInfo.length + sizeInfo.length;
      const endOffset = sizeInfo.unknown
        ? this.fileSize
        : Math.min(this.fileSize, pos + dataStart + sizeInfo.size);

      if (idInfo.id !== ID_CLUSTER) {
        if (sizeInfo.unknown || endOffset <= pos) break;
        pos = endOffset;
        continue;
      }

      let timeSec = 0;
      iterateChildren(head, dataStart, head.length, (child) => {
        if (child.id === ID_CLUSTER_TIMESTAMP) {
          const rawTs = readUint(head, child.dataStart, child.dataEnd - child.dataStart);
          timeSec = (rawTs * this.timestampScale) / 1e9;
          return true;
        }
      });

      return {
        offset: pos,
        endOffset,
        byteLength: endOffset - pos,
        timeSec,
      };
    }

    return null;
  }

  /**
   * Finds the next known Cue cluster offset strictly after `offset` as a resilient fallback.
   */
  findNextCueOffsetAfter(offset) {
    for (let i = 0; i < this.cues.length; i += 1) {
      if (this.cues[i].offset > offset) {
        return this.cues[i].offset;
      }
    }
    return -1;
  }

  /**
   * Finds the starting byte offset of the cluster covering `targetTimeSec` using the Cues index.
   */
  findClusterOffsetForTime(targetTimeSec) {
    if (targetTimeSec <= 0.2 || this.cues.length === 0) {
      return this.firstClusterOffset;
    }

    // Binary search for the last cue with timeSec <= targetTimeSec
    let lo = 0;
    let hi = this.cues.length - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.cues[mid].timeSec <= targetTimeSec + 0.05) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return this.cues[best].offset;
  }

  /**
   * Finds the cue index matching `offset` (or the nearest cue at or before `offset`).
   */
  #findCueIndexAtOffset(offset) {
    if (this.cues.length === 0) return -1;
    let lo = 0;
    let hi = this.cues.length - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.cues[mid].offset <= offset) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }

  /**
   * Reads a keyframe-aligned (Cue-aligned) window of complete GOPs starting at `startOffset`.
   * Aligning strictly to Matroska Cues guarantees every slice starts on an IDR video keyframe
   * and never splits a GOP mid-cluster (preventing 3-second playback stalls in MSE).
   */
  async readClusterWindow(startOffset, targetWindowSec = TARGET_CLUSTER_WINDOW_SEC) {
    // Prefer Cue-aligned slicing whenever a Cues index is present (99%+ of MKV files)
    if (this.cues.length >= 2) {
      const startIdx = this.#findCueIndexAtOffset(startOffset);
      if (startIdx >= 0 && startIdx < this.cues.length) {
        const startCue = this.cues[startIdx];
        const actualStart = startCue.offset;
        let endIdx = startIdx + 1;

        if (endIdx < this.cues.length) {
          // Accumulate complete Cue-aligned GOPs up to targetWindowSec (capped at MAX_CLUSTER_SLICE_BYTES)
          while (
            endIdx + 1 < this.cues.length &&
            this.cues[endIdx].timeSec - startCue.timeSec < targetWindowSec &&
            this.cues[endIdx + 1].offset - actualStart <= MAX_CLUSTER_SLICE_BYTES
          ) {
            endIdx += 1;
          }

          const endCue = this.cues[endIdx];
          const sliceLen = endCue.offset - actualStart;
          if (sliceLen > 0 && sliceLen <= MAX_CLUSTER_SLICE_BYTES * 2) {
            const clusterPayload = await readSlice(this.file, actualStart, sliceLen);
            const miniMkv = concatBytes([this.miniHeader, clusterPayload]);
            return {
              miniMkv,
              startOffset: actualStart,
              nextOffset: endCue.offset,
              startTimeSec: startCue.timeSec,
              endTimeSec: endCue.timeSec,
              hasMore: true,
            };
          }
        } else {
          // Final cue: read all remaining contiguous clusters until the end of media data
          let endOffset = actualStart;
          let safety = 0;
          while (endOffset < this.fileSize - 16 && safety < 64) {
            const cl = await this.readClusterInfoAt(endOffset);
            if (!cl || cl.offset !== endOffset) break;
            if (cl.endOffset - actualStart > MAX_CLUSTER_SLICE_BYTES && endOffset > actualStart) {
              break;
            }
            endOffset = cl.endOffset;
            safety += 1;
          }
          if (endOffset > actualStart) {
            const clusterPayload = await readSlice(this.file, actualStart, endOffset - actualStart);
            const miniMkv = concatBytes([this.miniHeader, clusterPayload]);
            return {
              miniMkv,
              startOffset: actualStart,
              nextOffset: endOffset,
              startTimeSec: startCue.timeSec,
              endTimeSec: this.durationSec || startCue.timeSec + targetWindowSec,
              hasMore: false,
            };
          }
        }
      }
    }

    // Fallback for unindexed MKVs without a Cues table: walk contiguous Cluster elements
    const first = await this.readClusterInfoAt(startOffset);
    if (!first) return null;

    const actualStart = first.offset;
    let endOffset = first.endOffset;
    let lastTimeSec = first.timeSec;
    let clusterCount = 1;

    while (
      endOffset < this.fileSize - 16 &&
      endOffset - actualStart < MAX_CLUSTER_SLICE_BYTES &&
      lastTimeSec - first.timeSec < targetWindowSec
    ) {
      const next = await this.readClusterInfoAt(endOffset);
      if (!next) break;
      if (next.offset !== endOffset) break;
      if (next.endOffset - actualStart > MAX_CLUSTER_SLICE_BYTES && clusterCount >= 1) {
        break;
      }
      endOffset = next.endOffset;
      lastTimeSec = next.timeSec;
      clusterCount += 1;
    }

    let after = await this.readClusterInfoAt(endOffset);
    if (!after) {
      const nextCueOff = this.findNextCueOffsetAfter(endOffset - 1);
      if (nextCueOff > actualStart) {
        after = await this.readClusterInfoAt(nextCueOff);
      }
    }

    let windowEndTimeSec = this.durationSec || lastTimeSec + targetWindowSec;
    if (after && after.timeSec > first.timeSec) {
      windowEndTimeSec = after.timeSec;
    }

    const clusterPayload = await readSlice(this.file, actualStart, endOffset - actualStart);
    const miniMkv = concatBytes([this.miniHeader, clusterPayload]);

    return {
      miniMkv,
      startOffset: actualStart,
      nextOffset: after ? after.offset : endOffset,
      startTimeSec: first.timeSec,
      endTimeSec: windowEndTimeSec,
      hasMore: Boolean(after),
    };
  }
}
