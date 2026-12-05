import FFmpegWorker from './ffmpegWorker.js?worker&inline';
import {
  formatFileSize,
  getExtension,
  parseFfmpegLogSummary,
  parseProbeSummary,
  planTranscodeStrategy,
} from './formats.js';

const MOUNT_DIR = '/work';
const CHUNK_SIZE = 16 * 1024 * 1024; // 16 MB chunks for safe, low-peak-RAM main-thread reads
const WORKERFS_THRESHOLD_BYTES = 350 * 1024 * 1024; // Only try WORKERFS for very large files (>350 MB)

function isFileReaderSyncError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    msg.includes('filereadersync') ||
    msg.includes('readasarraybuffer') ||
    msg.includes('notreadableerror') ||
    msg.includes('requested file could not be read')
  );
}

async function fetchBinaryWithProgress(url, onProgress) {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url} (HTTP ${res.status})`);
  }

  const total = Number(res.headers.get('content-length')) || 0;
  if (!res.body || !total) {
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
  }

  get isLoaded() {
    return this.loaded && Boolean(this.worker);
  }

  #createWorker() {
    const worker = new FFmpegWorker();

    worker.onmessage = ({ data: msg }) => {
      if (!msg) return;
      if (msg.type === 'LOG') {
        const text = msg.data?.message;
        if (text) {
          this.lastLogs.push(text);
          if (this.lastLogs.length > 80) this.lastLogs.shift();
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
        entry.reject(new Error(msg.data || 'FFmpeg worker error'));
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
   * Loads the locally-served FFmpeg WebAssembly core on the main thread with live byte-level
   * progress and transfers it zero-copy into the inline Web Worker.
   */
  async ensureLoaded(onStatus, onLoadProgress) {
    if (this.loaded && this.worker) return;
    if (this.loadingPromise) return this.loadingPromise;

    this.loadingPromise = (async () => {
      let coreBlobURL = null;
      try {
        onStatus?.('Loading offline FFmpeg engine…');
        const baseHref = window.location.href;
        const coreURL = new URL('./ffmpeg/ffmpeg-core.js', baseHref).href;
        const wasmURL = new URL('./ffmpeg/ffmpeg-core.wasm', baseHref).href;

        const [coreRes, wasmBinary] = await Promise.all([
          fetch(coreURL, { credentials: 'same-origin' }),
          fetchBinaryWithProgress(wasmURL, (loaded, total) => {
            if (total > 0) {
              const ratio = Math.min(1, loaded / total);
              const detail = `Engine ${formatFileSize(loaded)} / ${formatFileSize(total)}`;
              onStatus?.(`Loading offline FFmpeg engine (${Math.round(ratio * 100)}%)…`);
              onLoadProgress?.({ percent: Math.max(2, Math.round(ratio * 14)), detail });
            }
          }),
        ]);

        if (!coreRes.ok) {
          throw new Error(`Failed to fetch FFmpeg core script (HTTP ${coreRes.status})`);
        }

        const coreJs = await coreRes.text();
        coreBlobURL = URL.createObjectURL(new Blob([coreJs], { type: 'text/javascript' }));

        onStatus?.('Compiling WebAssembly codecs…');
        onLoadProgress?.({ percent: 16, detail: 'Initializing WASM…' });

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
   * Immediately terminates the active worker (cancels in-flight transcodes cleanly).
   */
  cancel() {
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
   * Works reliably on ChromeOS Google Drive / Files app / FileSystemFileHandle files
   * where FileReaderSync inside a Blob Worker throws NotReadableError.
   */
  async #stageFileInMemfs(file, onStatus) {
    const ext = getExtension(file.name) || 'bin';
    const path = `/input_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.${ext}`;
    const total = file.size || 0;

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

  /**
   * Provides an input path inside FFmpeg's virtual filesystem.
   * Uses reliable main-thread chunked MEMFS staging by default (safe on ChromeOS Files / DriveFS / Blob Workers),
   * and tries WORKERFS only for very large files (>350 MB) with automatic MEMFS fallback if FileReaderSync fails.
   */
  async #withStagedFile(file, callback, onStatus) {
    const tryWorkerFs =
      !this.workerFsFailed &&
      (file.size || 0) > WORKERFS_THRESHOLD_BYTES &&
      typeof file.name === 'string' &&
      file.name.length > 0;

    if (tryWorkerFs) {
      let mounted = false;
      try {
        try {
          await this.#call('CREATE_DIR', { path: MOUNT_DIR });
        } catch {
          // Directory may already exist
        }
        mounted = Boolean(
          await this.#call('MOUNT', {
            fsType: 'WORKERFS',
            options: { files: [file] },
            mountPoint: MOUNT_DIR,
          })
        );
        if (mounted) {
          return await callback(`${MOUNT_DIR}/${file.name}`);
        }
      } catch (err) {
        if (!isFileReaderSyncError(err)) {
          throw err;
        }
        this.workerFsFailed = true;
      } finally {
        if (mounted) {
          try {
            await this.#call('UNMOUNT', { mountPoint: MOUNT_DIR });
          } catch {
            // Ignore cleanup
          }
        }
      }
    }

    const memfsPath = await this.#stageFileInMemfs(file, onStatus);
    try {
      return await callback(memfsPath);
    } finally {
      try {
        await this.#call('DELETE_FILE', { path: memfsPath });
      } catch {
        // Ignore cleanup
      }
    }
  }

  async #probeAtPath(inputPath, onStatus) {
    onStatus?.('Inspecting video, audio & subtitle streams…');
    const outFile = `/probe_${Date.now()}.json`;

    try {
      const exitCode = await this.#call('FFPROBE', {
        args: [
          '-v',
          'quiet',
          '-print_format',
          'json',
          '-show_format',
          '-show_streams',
          '-o',
          outFile,
          inputPath,
        ],
      });

      if (exitCode === 0) {
        const raw = await this.#call('READ_FILE', { path: outFile, encoding: 'utf8' });
        const parsed = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw));
        const summary = parseProbeSummary(parsed);
        if (summary.videoStreams.length > 0 || summary.audioStreams.length > 0) {
          return summary;
        }
      }
    } catch (err) {
      if (isFileReaderSyncError(err)) throw err;
      // Fall through to ffmpeg -i log parser
    } finally {
      try {
        await this.#call('DELETE_FILE', { path: outFile });
      } catch {
        // Ignore cleanup
      }
    }

    // Fallback: inspect streams via `ffmpeg -i` stderr log
    this.lastLogs = [];
    await this.#call('EXEC', { args: ['-i', inputPath] });
    const fallbackSummary = parseFfmpegLogSummary(this.lastLogs);
    if (!fallbackSummary) {
      throw new Error('Could not inspect media streams');
    }
    return fallbackSummary;
  }

  /**
   * Probes media container & stream codecs using ffprobe (with ffmpeg -i log fallback).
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
   * Remuxes or transcodes a video into a Chrome-playable MP4 Blob.
   * Stages the input file ONCE for both probing and conversion.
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
              if (isFileReaderSyncError(err)) throw err;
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
              const args = ['-i', inputPath, '-map', '0:v:0'];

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
