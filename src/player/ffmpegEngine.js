import FFmpegWorker from './ffmpegWorker.js?worker&inline';
import {
  formatFileSize,
  getExtension,
  parseFfmpegLogSummary,
  planTranscodeStrategy,
} from './formats.js';
import { MkvClusterReader } from './mkvClusterReader.js';
import { browserSupportsHevcMse } from './mp4Probe.js';

const MOUNT_DIR = '/work';
const CHUNK_SIZE = 16 * 1024 * 1024; // 16 MB chunks for safe, low-peak-RAM main-thread reads
const WORKERFS_THRESHOLD_BYTES = 350 * 1024 * 1024;
const MAX_MEMFS_FILE_BYTES = 480 * 1024 * 1024; // Avoid 32-bit WASM heap OOM on multi-GB non-MKV files
const KNOWN_WASM_UNCOMPRESSED_BYTES = 32_232_419; // Exact uncompressed size of @ffmpeg/core@0.12.10 wasm

function isWasmTrapError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    msg.includes('memory access out of bounds') ||
    msg.includes('out of memory') ||
    msg.includes('unreachable') ||
    msg.includes('runtimeerror') ||
    msg.includes('aborted')
  );
}

function isFileReaderSyncError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    msg.includes('filereadersync') ||
    msg.includes('readasarraybuffer') ||
    msg.includes('notreadableerror') ||
    msg.includes('requested file could not be read')
  );
}

async function fetchBinaryWithProgress(url, onProgress, fallbackUncompressedSize = 0) {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url} (HTTP ${res.status})`);
  }

  const headerLen = Number(res.headers.get('content-length')) || 0;
  const isCompressed = Boolean(res.headers.get('content-encoding'));
  // When hosts (e.g., GitHub Pages) serve gzipped .wasm, Content-Length is the compressed size
  // while getReader() yields uncompressed bytes — use the known uncompressed size to avoid >100% display.
  const expectedTotal =
    isCompressed || (fallbackUncompressedSize && headerLen > 0 && headerLen < fallbackUncompressedSize * 0.6)
      ? fallbackUncompressedSize || headerLen
      : headerLen || fallbackUncompressedSize;

  if (!res.body) {
    const buf = await res.arrayBuffer();
    onProgress?.(buf.byteLength, buf.byteLength);
    return new Uint8Array(buf);
  }

  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    const total = Math.max(expectedTotal, loaded);
    onProgress?.(loaded, total);
  }

  const merged = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

let sharedAssetsPromise = null;
let sharedAssetsEvictTimer = null;

async function fetchSharedEngineAssets(onStatus, onLoadProgress) {
  if (!sharedAssetsPromise) {
    sharedAssetsPromise = (async () => {
      onStatus?.('Loading offline media engine…');
      const baseHref = window.location.href;
      const coreURL = new URL('./ffmpeg/ffmpeg-core.js', baseHref).href;
      const wasmURL = new URL('./ffmpeg/ffmpeg-core.wasm', baseHref).href;

      const [coreRes, wasmBytes] = await Promise.all([
        fetch(coreURL, { credentials: 'same-origin' }),
        fetchBinaryWithProgress(
          wasmURL,
          (loaded, total) => {
            if (total > 0) {
              const ratio = Math.min(1, loaded / total);
              const detail = `Engine ${formatFileSize(loaded)} / ${formatFileSize(total)}`;
              onStatus?.(`Loading offline media engine (${Math.round(ratio * 100)}%)…`);
              onLoadProgress?.({ percent: Math.max(2, Math.round(ratio * 40)), detail });
            }
          },
          KNOWN_WASM_UNCOMPRESSED_BYTES
        ),
      ]);

      if (!coreRes.ok) {
        throw new Error(`Failed to fetch FFmpeg core script (HTTP ${coreRes.status})`);
      }

      const coreJs = await coreRes.text();
      return { coreJs, wasmBytes };
    })().catch((err) => {
      sharedAssetsPromise = null;
      throw err;
    });
  }

  const assets = await sharedAssetsPromise;
  if (typeof window !== 'undefined') {
    clearTimeout(sharedAssetsEvictTimer);
    sharedAssetsEvictTimer = window.setTimeout(() => {
      sharedAssetsPromise = null;
    }, 60_000);
  }
  return assets;
}

export class FFmpegEngine {
  constructor() {
    this.worker = null;
    this.loaded = false;
    this.loadingPromise = null;
    this.busy = false;
    this.lastLogs = [];
    this.nextId = 1;
    this.pending = new Map();
    this.progressListeners = new Set();
    this.workerFsFailed = false;
    this.activeSessionId = 0;
  }

  get isLoaded() {
    return this.loaded && Boolean(this.worker);
  }

  #resetCorruptedWorker() {
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // Ignore terminate errors
      }
    }
    this.worker = null;
    this.loaded = false;
    this.loadingPromise = null;
  }

  #createWorker() {
    const worker = new FFmpegWorker();

    worker.onmessage = ({ data: msg }) => {
      if (!msg) return;
      if (msg.type === 'LOG') {
        const text = msg.data?.message;
        if (text) {
          this.lastLogs.push(text);
          if (this.lastLogs.length > 120) this.lastLogs.shift();
        }
        return;
      }
      if (msg.type === 'PROGRESS') {
        this.progressListeners.forEach((fn) => fn(msg.data));
        return;
      }

      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.type === 'ERROR') {
        const err = new Error(msg.data || 'FFmpeg worker error');
        if (isWasmTrapError(err)) {
          this.#resetCorruptedWorker();
        }
        entry.reject(err);
      } else {
        entry.resolve(msg.data);
      }
    };

    const handleFatal = (event) => {
      const reason =
        event?.message ||
        event?.error?.message ||
        'FFmpeg WebAssembly worker failed to initialize';
      this.#rejectAllPending(new Error(reason));
      this.loaded = false;
      this.loadingPromise = null;
      this.worker = null;
    };

    worker.onerror = handleFatal;
    worker.onmessageerror = handleFatal;
    return worker;
  }

  #rejectAllPending(err) {
    for (const [, entry] of this.pending) {
      entry.reject(err);
    }
    this.pending.clear();
  }

  #call(type, data = {}, transfer = []) {
    if (!this.worker) {
      return Promise.reject(new Error('FFmpeg worker is not active'));
    }
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, type, data }, transfer);
    });
  }

  /**
   * Silently preloads and compiles FFmpeg WebAssembly in the background so opening
   * AVI/MPEG/MKV files has zero engine startup delay.
   */
  prewarm() {
    if (this.loaded || this.loadingPromise) return;
    this.ensureLoaded().catch(() => {
      // Non-fatal; will retry on demand if needed
    });
  }

  /**
   * Loads the locally-served FFmpeg WebAssembly core on the main thread with accurate
   * progress and transfers it zero-copy into the inline Web Worker.
   */
  async ensureLoaded(onStatus, onLoadProgress) {
    if (this.loaded && this.worker) return;
    if (this.loadingPromise) return this.loadingPromise;

    this.loadingPromise = (async () => {
      let coreBlobURL = null;
      try {
        const { coreJs, wasmBytes } = await fetchSharedEngineAssets(onStatus, onLoadProgress);
        const wasmBinary = new Uint8Array(wasmBytes);
        coreBlobURL = URL.createObjectURL(new Blob([coreJs], { type: 'text/javascript' }));

        onStatus?.('Initializing WebAssembly codecs…');
        onLoadProgress?.({ percent: 45, detail: 'Compiling codecs…' });

        this.worker = this.#createWorker();
        await this.#call('LOAD', { coreBlobURL, wasmBinary }, [wasmBinary.buffer]);
        this.loaded = true;
      } finally {
        if (coreBlobURL) URL.revokeObjectURL(coreBlobURL);
      }
    })();

    try {
      await this.loadingPromise;
    } catch (err) {
      this.loadingPromise = null;
      this.loaded = false;
      if (this.worker) {
        try {
          this.worker.terminate();
        } catch {
          // Ignore
        }
        this.worker = null;
      }
      throw err;
    }
  }

  /**
   * Immediately terminates the active worker (cancels in-flight jobs cleanly).
   */
  cancel() {
    this.activeSessionId += 1;
    this.#rejectAllPending(new Error('FFmpeg operation terminated'));
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // Ignore terminate errors
      }
    }
    this.worker = null;
    this.loaded = false;
    this.loadingPromise = null;
    this.busy = false;
  }

  /**
   * Streams a File from the main thread into FFmpeg's MEMFS in 16 MB chunks.
   */
  async #stageFileInMemfs(file, onStatus) {
    const ext = getExtension(file.name) || 'bin';
    const path = `/input_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.${ext}`;
    const total = file.size || 0;

    if (total > MAX_MEMFS_FILE_BYTES) {
      throw new Error(
        `This ${formatFileSize(total)} ${ext.toUpperCase()} file exceeds browser WASM memory (${formatFileSize(MAX_MEMFS_FILE_BYTES)} limit for full-file staging).`
      );
    }

    if (total <= CHUNK_SIZE) {
      const buf = new Uint8Array(await file.arrayBuffer());
      await this.#call('WRITE_FILE', { path, data: buf }, [buf.buffer]);
      return path;
    }

    let offset = 0;
    let isFirst = true;
    while (offset < total) {
      const end = Math.min(total, offset + CHUNK_SIZE);
      const sliceBuf = new Uint8Array(await file.slice(offset, end).arrayBuffer());
      await this.#call(
        'WRITE_CHUNK',
        { path, data: sliceBuf, position: offset, create: isFirst },
        [sliceBuf.buffer]
      );
      offset = end;
      isFirst = false;
      if (total > 32 * 1024 * 1024) {
        onStatus?.(`Reading file (${formatFileSize(offset)} / ${formatFileSize(total)})…`);
      }
    }

    return path;
  }

  async #mountOrStage(file, onStatus) {
    const tryWorkerFs =
      !this.workerFsFailed &&
      (file.size || 0) > WORKERFS_THRESHOLD_BYTES &&
      typeof file.name === 'string' &&
      file.name.length > 0;

    if (tryWorkerFs) {
      try {
        try {
          await this.#call('CREATE_DIR', { path: MOUNT_DIR });
        } catch {
          // Directory may already exist
        }
        const mounted = Boolean(
          await this.#call('MOUNT', {
            fsType: 'WORKERFS',
            options: { files: [file] },
            mountPoint: MOUNT_DIR,
          })
        );
        if (mounted) {
          return { inputPath: `${MOUNT_DIR}/${file.name}`, mounted: true, memfsPath: null };
        }
      } catch {
        // Fall through to MEMFS staging
      }
    }

    const memfsPath = await this.#stageFileInMemfs(file, onStatus);
    return { inputPath: memfsPath, mounted: false, memfsPath };
  }

  async #cleanupStaged({ mounted, memfsPath }) {
    if (mounted) {
      try {
        await this.#call('UNMOUNT', { mountPoint: MOUNT_DIR });
      } catch {
        // Ignore cleanup
      }
    }
    if (memfsPath) {
      try {
        await this.#call('DELETE_FILE', { path: memfsPath });
      } catch {
        // Ignore cleanup
      }
    }
  }

  async #withStagedFile(file, callback, onStatus) {
    let staged = await this.#mountOrStage(file, onStatus);
    try {
      return await callback(staged.inputPath);
    } catch (err) {
      if (staged.mounted && isFileReaderSyncError(err)) {
        this.workerFsFailed = true;
        await this.#cleanupStaged(staged);
        staged = {
          inputPath: await this.#stageFileInMemfs(file, onStatus),
          mounted: false,
          memfsPath: null,
        };
        staged.memfsPath = staged.inputPath;
        return await callback(staged.inputPath);
      }
      throw err;
    } finally {
      await this.#cleanupStaged(staged);
    }
  }

  /**
   * Inspects streams cleanly via `ffmpeg -v info -i <file> -t 0.01 -c copy -f null -`.
   * Avoids `@ffmpeg/core`'s non-reentrant `ffprobe` entrypoint which corrupts global log state
   * and can trigger WASM `memory access out of bounds` traps on AVI/MKV containers.
   */
  async #probeAtPath(inputPath, onStatus) {
    onStatus?.('Inspecting video, audio & subtitle streams…');
    this.lastLogs = [];

    try {
      await this.#call('EXEC', {
        args: ['-v', 'info', '-i', inputPath, '-t', '0.01', '-c', 'copy', '-f', 'null', '-'],
      });
    } catch (err) {
      if (isFileReaderSyncError(err) || isWasmTrapError(err)) throw err;
    }

    const summary = parseFfmpegLogSummary(this.lastLogs);
    if (!summary) {
      throw new Error('Could not inspect media streams');
    }
    return summary;
  }

  /**
   * Probes media container & stream codecs cleanly without invoking ffprobe.
   */
  async probe(file, onStatus, onLoadProgress) {
    await this.ensureLoaded(onStatus, onLoadProgress);
    return this.#withStagedFile(
      file,
      (inputPath) => this.#probeAtPath(inputPath, onStatus),
      onStatus
    );
  }

  /**
   * Fast header-only probe (reads at most the first 4 MB) for instant MKV track/codec inspection
   * without staging a multi-hundred-MB file into memory.
   */
  async probeHeader(file, onStatus, onLoadProgress) {
    await this.ensureLoaded(onStatus, onLoadProgress);
    const maxHeaderBytes = 4 * 1024 * 1024;
    const sampleFile =
      (file.size || 0) > maxHeaderBytes
        ? new File([file.slice(0, maxHeaderBytes)], file.name, { type: file.type })
        : file;
    return this.#withStagedFile(
      sampleFile,
      (inputPath) => this.#probeAtPath(inputPath, onStatus),
      onStatus
    );
  }

  /**
   * Converts ONLY the audio track of a small mini-MKV cluster slice (4–20 MB) to fragmented AAC MP4.
   * Allows streaming AC-3 / DTS / E-AC-3 / TrueHD audio from 9 GB–50 GB+ MKVs using minimal RAM.
   */
  async transcodeMiniMkvAudio(miniMkvBytes, audioStreamIndex = 0) {
    await this.ensureLoaded();
    const runOnce = async () => {
      const uid = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const inPath = `/mkv_in_${uid}.mkv`;
      const outPath = `/mkv_aud_${uid}.mp4`;
      const copy = new Uint8Array(miniMkvBytes);

      try {
        await this.#call('WRITE_FILE', { path: inPath, data: copy }, [copy.buffer]);
        const args = [
          '-v',
          'error',
          '-i',
          inPath,
          '-map',
          `0:a:${Math.max(0, audioStreamIndex)}?`,
          '-vn',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-ac',
          '2',
          '-ar',
          '48000',
          '-avoid_negative_ts',
          'make_zero',
          '-movflags',
          'frag_keyframe+empty_moov+default_base_moof',
          '-f',
          'mp4',
          outPath,
        ];

        const exitCode = await this.#call('EXEC', { args });
        if (exitCode !== 0) {
          throw new Error(`Audio slice conversion failed (code ${exitCode})`);
        }
        const data = await this.#call('READ_FILE', { path: outPath });
        return data instanceof Uint8Array ? data : new Uint8Array(data);
      } finally {
        if (this.loaded) {
          try {
            await this.#call('DELETE_FILE', { path: inPath });
          } catch {
            // Ignore cleanup
          }
          try {
            await this.#call('DELETE_FILE', { path: outPath });
          } catch {
            // Ignore cleanup
          }
        }
      }
    };

    try {
      return await runOnce();
    } catch (err) {
      if (isWasmTrapError(err)) {
        await this.ensureLoaded();
        return await runOnce();
      }
      throw err;
    }
  }

  /**
   * Encodes a pre-sliced standalone mini-MKV window (`win`) into a fragmented MP4 chunk.
   * Stateless per call so multiple FFmpegEngine instances can encode consecutive Cue-aligned
   * GOP windows in parallel across Chromebook CPU cores.
   */
  async encodeMiniMkvWindow(win, options = {}) {
    const {
      strategy,
      includeAudio = true,
      sourceWidth = 0,
      sourceVideoCodec = '',
    } = options;

    await this.ensureLoaded();

    const runWithStrategy = async (activeStrategy) => {
      const uid = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const inPath = `/mkvc_in_${uid}.mkv`;
      const outPath = `/mkvc_out_${uid}.mp4`;
      const isCopyVideo = activeStrategy.mode !== 'full-transcode';
      const targetAudioIdx =
        activeStrategy.audioStreamIndex >= 0 ? activeStrategy.audioStreamIndex : 0;
      const copy = new Uint8Array(win.miniMkv);

      const args = ['-v', 'error'];

      // When software-decoding 4K HEVC/high-res video in WASM, enable fast decode flags (~25% faster)
      if (!isCopyVideo && (sourceWidth > 1920 || sourceVideoCodec === 'hevc' || sourceVideoCodec === 'h265')) {
        args.push('-flags2', 'fast', '-skip_loop_filter', 'all');
      }

      args.push('-i', inPath, '-map', '0:v:0');
      if (includeAudio) {
        args.push('-map', `0:a:${targetAudioIdx}?`);
      }

      if (isCopyVideo) {
        args.push(...activeStrategy.videoArgs);
        if (includeAudio) {
          args.push(
            ...(activeStrategy.mode === 'remux'
              ? ['-c:a', 'copy']
              : ['-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-ar', '48000'])
          );
        } else {
          args.push('-an');
        }
      } else {
        if (sourceWidth > 1920) {
          args.push('-vf', 'scale=854:-2:flags=fast_bilinear');
        } else if (sourceWidth > 1280) {
          args.push('-vf', 'scale=1280:-2:flags=fast_bilinear');
        }
        args.push(
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-tune',
          'zerolatency',
          '-profile:v',
          'baseline',
          '-crf',
          '27',
          '-x264-params',
          'rc-lookahead=0:ref=1:bframes=0:subme=0:me=dia:trellis=0:aq-mode=0:weightp=0',
          '-pix_fmt',
          'yuv420p',
          '-g',
          '30',
          '-keyint_min',
          '30',
          '-sc_threshold',
          '0'
        );
        if (includeAudio) {
          args.push('-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000');
        } else {
          args.push('-an');
        }
      }

      args.push(
        '-avoid_negative_ts',
        'make_zero',
        '-movflags',
        'frag_keyframe+empty_moov+default_base_moof',
        '-f',
        'mp4',
        outPath
      );

      try {
        await this.#call('WRITE_FILE', { path: inPath, data: copy }, [copy.buffer]);
        const exitCode = await this.#call('EXEC', { args });
        if (exitCode !== 0) {
          throw new Error(`Cluster segment encode failed (code ${exitCode})`);
        }
        const data = await this.#call('READ_FILE', { path: outPath });
        if (!data || data.byteLength < 64) {
          throw new Error('Encoded segment was empty');
        }
        return {
          data: data instanceof Uint8Array ? data : new Uint8Array(data),
          usedCopyTs: false,
          startTimeSec: win.startTimeSec,
          endTimeSec: win.endTimeSec,
          nextOffset: win.hasMore ? win.nextOffset : -1,
          hasMore: win.hasMore,
        };
      } finally {
        if (this.loaded) {
          try {
            await this.#call('DELETE_FILE', { path: inPath });
          } catch {
            // Ignore
          }
          try {
            await this.#call('DELETE_FILE', { path: outPath });
          } catch {
            // Ignore
          }
        }
      }
    };

    try {
      return await runWithStrategy(strategy);
    } catch (err) {
      if (isWasmTrapError(err)) {
        await this.ensureLoaded();
        return await runWithStrategy(strategy);
      }
      throw err;
    }
  }

  /**
   * Opens a zero-copy cluster-sliced video+audio streaming session for large MKV files.
   * Supports parallel multi-worker GOP transcoding when software transcoding is required.
   */
  async openMkvClusterStreamSession(file, options = {}) {
    const {
      probeSummary: existingProbe = null,
      audioStreamIndex = 0,
      forceFullTranscode = false,
      knownDuration = 0,
      onStatus,
      onLoadProgress,
    } = options;

    await this.ensureLoaded(onStatus, onLoadProgress);
    const reader = await MkvClusterReader.open(file);
    const sessionId = ++this.activeSessionId;

    let probeSummary = existingProbe;
    if (!probeSummary) {
      try {
        probeSummary = await this.probeHeader(file, onStatus);
      } catch {
        probeSummary = null;
      }
    }

    let strategy = planTranscodeStrategy(probeSummary, {
      forceFullTranscode,
      audioStreamIndex,
      allowHevcCopy: browserSupportsHevcMse(),
    });

    const duration = reader.durationSec || probeSummary?.duration || knownDuration || 0;
    const definitelyNoAudio = Boolean(probeSummary && probeSummary.audioStreams.length === 0);
    const includeAudio = !definitelyNoAudio;
    const sourceWidth = probeSummary?.videoStreams?.[0]?.width || 0;
    const sourceVideoCodec = probeSummary?.videoStreams?.[0]?.codec || '';
    let closed = false;

    const encodeWindowOnEngine = async (engineInstance, win) => {
      if (closed || sessionId !== this.activeSessionId) {
        throw new Error('Stream session closed');
      }
      try {
        return await engineInstance.encodeMiniMkvWindow(win, {
          strategy,
          includeAudio,
          sourceWidth,
          sourceVideoCodec,
        });
      } catch (err) {
        if (win.startTimeSec <= 0.5 && strategy.mode !== 'full-transcode') {
          strategy = planTranscodeStrategy(probeSummary, {
            forceFullTranscode: true,
            audioStreamIndex,
          });
          return await engineInstance.encodeMiniMkvWindow(win, {
            strategy,
            includeAudio,
            sourceWidth,
            sourceVideoCodec,
          });
        }
        throw err;
      }
    };

    const encodeClusterAt = async (startTimeOrOffset, windowSec, isOffset = false) => {
      const offset = isOffset
        ? startTimeOrOffset
        : reader.findClusterOffsetForTime(startTimeOrOffset);
      const win = await reader.readClusterWindow(offset, windowSec);
      if (!win) {
        throw new Error('Encoded segment was empty');
      }
      return encodeWindowOnEngine(this, win);
    };

    return {
      sessionId,
      isClusterMode: true,
      reader,
      probeSummary,
      get strategy() {
        return strategy;
      },
      promoteToFullTranscode: () => {
        strategy = planTranscodeStrategy(probeSummary, {
          forceFullTranscode: true,
          audioStreamIndex,
        });
      },
      duration,
      encodeSegment: (startSec, durationSec) => encodeClusterAt(startSec, durationSec, false),
      encodeClusterAtOffset: (offset, windowSec) => encodeClusterAt(offset, windowSec, true),
      encodeWindowOnEngine,
      spawnAuxiliaryEngine: () => new FFmpegEngine(),
      close: async () => {
        closed = true;
      },
    };
  }

  /**
   * Opens a persistent real-time streaming session for a video file.
   * Stages the input file once and encodes short fragmented-MP4 chunks on demand for MSE.
   */
  async openStreamSession(file, options = {}) {
    const {
      probeSummary: existingProbe = null,
      audioStreamIndex = 0,
      forceFullTranscode = false,
      knownDuration = 0,
      onStatus,
      onLoadProgress,
    } = options;

    await this.ensureLoaded(onStatus, onLoadProgress);

    const sessionId = ++this.activeSessionId;
    let staged = await this.#mountOrStage(file, onStatus);
    let closed = false;

    const restageIfNeeded = async (err) => {
      if (staged.mounted && isFileReaderSyncError(err)) {
        this.workerFsFailed = true;
        await this.#cleanupStaged(staged);
        const memfsPath = await this.#stageFileInMemfs(file, onStatus);
        staged = { inputPath: memfsPath, mounted: false, memfsPath };
        return true;
      }
      return false;
    };

    let probeSummary = existingProbe;
    if (!probeSummary) {
      try {
        probeSummary = await this.#probeAtPath(staged.inputPath, onStatus);
      } catch (err) {
        if (isWasmTrapError(err)) {
          // Worker was auto-reset; reload fresh worker and restage once
          await this.ensureLoaded(onStatus, onLoadProgress);
          staged = await this.#mountOrStage(file, onStatus);
          probeSummary = null;
        } else if (await restageIfNeeded(err)) {
          try {
            probeSummary = await this.#probeAtPath(staged.inputPath, onStatus);
          } catch {
            probeSummary = null;
          }
        } else {
          probeSummary = null;
        }
      }
    }

    let strategy = planTranscodeStrategy(probeSummary, {
      forceFullTranscode,
      audioStreamIndex,
    });

    const duration = probeSummary?.duration || knownDuration || 0;
    // Only strip audio when probe succeeded AND confirmed zero audio streams.
    // If probeSummary is null, ALWAYS map `0:a:0?` so audio plays when present!
    const definitelyNoAudio = Boolean(probeSummary && probeSummary.audioStreams.length === 0);
    const includeAudio = !definitelyNoAudio;
    const sourceWidth = probeSummary?.videoStreams?.[0]?.width || 0;

    const encodeSegment = async (startSec, durationSec) => {
      if (closed || sessionId !== this.activeSessionId || !this.loaded) {
        throw new Error('Stream session closed');
      }

      const runWithStrategy = async (activeStrategy) => {
        const outPath = `/seg_${sessionId}_${Math.round(startSec * 100)}.mp4`;
        const isCopyVideo = activeStrategy.mode !== 'full-transcode';
        const targetAudioIdx = activeStrategy.audioStreamIndex >= 0 ? activeStrategy.audioStreamIndex : 0;

        const args = ['-v', 'error'];
        if (startSec > 0) {
          args.push('-ss', startSec.toFixed(3));
        }
        args.push('-i', staged.inputPath, '-t', durationSec.toFixed(3));
        args.push('-map', '0:v:0');

        if (includeAudio) {
          args.push('-map', `0:a:${targetAudioIdx}?`);
        }

        if (isCopyVideo) {
          args.push('-c:v', 'copy');
          if (includeAudio) {
            if (activeStrategy.mode === 'remux') {
              args.push('-c:a', 'copy');
            } else {
              args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-ar', '48000');
            }
          } else {
            args.push('-an');
          }
          args.push('-copyts', '-start_at_zero');
        } else {
          if (sourceWidth > 1280) {
            args.push('-vf', 'scale=1280:-2');
          }
          args.push(
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-tune',
            'zerolatency',
            '-profile:v',
            'main',
            '-crf',
            '25',
            '-x264-params',
            'rc-lookahead=0:ref=1:bframes=0:subme=0:me=dia:trellis=0:aq-mode=0:weightp=0',
            '-pix_fmt',
            'yuv420p',
            '-g',
            '30',
            '-keyint_min',
            '30',
            '-sc_threshold',
            '0'
          );
          if (includeAudio) {
            args.push('-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000');
          } else {
            args.push('-an');
          }
          args.push('-avoid_negative_ts', 'make_zero');
        }

        args.push(
          '-movflags',
          'frag_keyframe+empty_moov+default_base_moof',
          '-f',
          'mp4',
          outPath
        );

        try {
          const exitCode = await this.#call('EXEC', { args });
          if (exitCode !== 0) {
            const tail = this.lastLogs.slice(-3).join(' | ');
            throw new Error(`Segment encode failed (code ${exitCode}). ${tail}`);
          }
          const data = await this.#call('READ_FILE', { path: outPath });
          if (!data || data.byteLength < 64) {
            throw new Error('Encoded segment was empty');
          }
          return {
            data: data instanceof Uint8Array ? data : new Uint8Array(data),
            usedCopyTs: isCopyVideo,
          };
        } finally {
          if (this.loaded) {
            try {
              await this.#call('DELETE_FILE', { path: outPath });
            } catch {
              // Ignore cleanup
            }
          }
        }
      };

      try {
        return await runWithStrategy(strategy);
      } catch (err) {
        if (isWasmTrapError(err)) {
          throw err;
        }
        if (await restageIfNeeded(err)) {
          return await runWithStrategy(strategy);
        }
        // If stream-copy segment 0 fails (e.g. non-MP4-compatible codec in AVI/MPEG),
        // seamlessly promote the session to universal H.264/AAC streaming.
        if (startSec === 0 && strategy.mode !== 'full-transcode' && this.loaded) {
          strategy = planTranscodeStrategy(probeSummary, {
            forceFullTranscode: true,
            audioStreamIndex,
          });
          return await runWithStrategy(strategy);
        }
        throw err;
      }
    };

    const close = async () => {
      if (closed) return;
      closed = true;
      await this.#cleanupStaged(staged);
    };

    return {
      sessionId,
      probeSummary,
      get strategy() {
        return strategy;
      },
      duration,
      encodeSegment,
      close,
    };
  }

  /**
   * Full-file MP4 conversion (used for on-demand "Save Converted MP4" or browsers without MSE).
   */
  async preparePlayableMp4(file, options = {}) {
    const {
      probeSummary: existingProbe = null,
      audioStreamIndex = 0,
      forceFullTranscode = false,
      knownDuration = 0,
      onStatus,
      onProgress,
    } = options;

    this.busy = true;
    this.lastLogs = [];

    try {
      await this.ensureLoaded(onStatus, ({ percent, detail }) => {
        onProgress?.({
          percent,
          timeSec: 0,
          detailOverride: detail,
          strategy: { label: 'Loading Engine' },
        });
      });

      return await this.#withStagedFile(
        file,
        async (inputPath) => {
          let probeSummary = existingProbe;
          if (!probeSummary) {
            try {
              probeSummary = await this.#probeAtPath(inputPath, onStatus);
            } catch (err) {
              if (isFileReaderSyncError(err) || isWasmTrapError(err)) throw err;
              probeSummary = null;
            }
          }

          const effectiveDuration = probeSummary?.duration || knownDuration || 0;

          const strategy = planTranscodeStrategy(probeSummary, {
            forceFullTranscode,
            audioStreamIndex,
          });

          const runConvert = async (activeStrategy) => {
            onStatus?.(`${activeStrategy.label}: ${activeStrategy.description}`);
            const outputPath = `/output_${Date.now()}.mp4`;

            const handleProgress = ({ progress, time }) => {
              const timeSec = time ? time / 1_000_000 : 0;
              let ratio = progress || 0;
              if (ratio <= 0 && effectiveDuration > 0 && timeSec > 0) {
                ratio = Math.min(0.99, timeSec / effectiveDuration);
              }
              const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));
              onProgress?.({
                percent: pct,
                timeSec,
                strategy: activeStrategy,
              });
            };

            this.progressListeners.add(handleProgress);

            try {
              const args = ['-v', 'error', '-i', inputPath, '-map', '0:v:0'];

              if (activeStrategy.audioStreamIndex >= 0) {
                args.push('-map', `0:a:${activeStrategy.audioStreamIndex}?`);
              }

              args.push(
                ...activeStrategy.videoArgs,
                ...activeStrategy.audioArgs,
                '-movflags',
                '+faststart',
                '-f',
                'mp4',
                outputPath
              );

              const exitCode = await this.#call('EXEC', { args });
              if (exitCode !== 0) {
                const tail = this.lastLogs.slice(-4).join(' | ');
                throw new Error(`FFmpeg conversion failed (code ${exitCode}). ${tail}`);
              }

              const data = await this.#call('READ_FILE', { path: outputPath });
              const blob = new Blob([data.buffer || data], { type: 'video/mp4' });
              return {
                blob,
                url: URL.createObjectURL(blob),
                strategy: activeStrategy,
                probeSummary,
              };
            } finally {
              this.progressListeners.delete(handleProgress);
              try {
                await this.#call('DELETE_FILE', { path: outputPath });
              } catch {
                // Ignore cleanup
              }
            }
          };

          try {
            return await runConvert(strategy);
          } catch (firstErr) {
            if (isFileReaderSyncError(firstErr)) throw firstErr;
            if (strategy.mode !== 'full-transcode' && this.loaded) {
              const fallbackStrategy = planTranscodeStrategy(probeSummary, {
                forceFullTranscode: true,
                audioStreamIndex,
              });
              onStatus?.('Retrying with full universal compatibility transcode…');
              return await runConvert(fallbackStrategy);
            }
            throw firstErr;
          }
        },
        onStatus
      );
    } finally {
      this.busy = false;
    }
  }

  /**
   * Extracts an embedded text subtitle stream (e.g., SRT/ASS inside MKV) to WebVTT text.
   */
  async extractSubtitle(file, subtitleRelativeIndex = 0, onStatus) {
    await this.ensureLoaded(onStatus);
    onStatus?.('Extracting embedded subtitle track…');
    const outputPath = `/sub_${Date.now()}.vtt`;

    return this.#withStagedFile(
      file,
      async (inputPath) => {
        try {
          const exitCode = await this.#call('EXEC', {
            args: [
              '-i',
              inputPath,
              '-map',
              `0:s:${subtitleRelativeIndex}`,
              '-f',
              'webvtt',
              outputPath,
            ],
          });

          if (exitCode !== 0) {
            throw new Error(`Subtitle extraction failed (code ${exitCode})`);
          }

          const raw = await this.#call('READ_FILE', { path: outputPath, encoding: 'utf8' });
          return typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
        } finally {
          try {
            await this.#call('DELETE_FILE', { path: outputPath });
          } catch {
            // Ignore cleanup
          }
        }
      },
      onStatus
    );
  }
}
