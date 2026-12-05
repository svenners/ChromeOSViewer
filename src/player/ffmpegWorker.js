/**
 * Self-contained inline ESM Web Worker for FFmpeg.wasm.
 * Receives pre-fetched coreBlobURL and zero-copy transferred wasmBinary from the main thread,
 * and supports chunked MEMFS file streaming so ChromeOS files (Google Drive, Files app, USB,
 * FileSystemFileHandle) never hit FileReaderSync permission errors inside Blob Workers.
 */

let core = null;

async function handleLoad({ coreBlobURL, wasmBinary }) {
  if (core) return false;

  const mod = await import(/* @vite-ignore */ coreBlobURL);
  const createFFmpegCore = mod?.default || self.createFFmpegCore;
  if (typeof createFFmpegCore !== 'function') {
    throw new Error('FFmpeg core module did not export createFFmpegCore');
  }

  core = await createFFmpegCore({
    wasmBinary: wasmBinary instanceof Uint8Array ? wasmBinary : new Uint8Array(wasmBinary),
    locateFile: (path) => path,
  });

  core.setLogger((data) => {
    self.postMessage({ type: 'LOG', data });
  });

  core.setProgress((data) => {
    self.postMessage({ type: 'PROGRESS', data });
  });

  return true;
}

function writeChunk({ path, data, position, create }) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (create) {
    try {
      core.FS.unlink(path);
    } catch {
      // File may not exist yet
    }
    const stream = core.FS.open(path, 'w+');
    try {
      if (bytes.byteLength > 0) {
        core.FS.write(stream, bytes, 0, bytes.byteLength, 0);
      }
    } finally {
      core.FS.close(stream);
    }
    return true;
  }

  const stream = core.FS.open(path, 'r+');
  try {
    core.FS.write(stream, bytes, 0, bytes.byteLength, position);
  } finally {
    core.FS.close(stream);
  }
  return true;
}

self.onmessage = async ({ data: { id, type, data } }) => {
  const transfer = [];
  try {
    if (type !== 'LOAD' && !core) {
      throw new Error('FFmpeg core is not loaded yet');
    }

    let result;
    switch (type) {
      case 'LOAD':
        result = await handleLoad(data);
        break;
      case 'EXEC':
        core.setTimeout(data.timeout ?? -1);
        core.exec(...data.args);
        result = core.ret;
        core.reset();
        break;
      case 'FFPROBE':
        core.setTimeout(data.timeout ?? -1);
        core.ffprobe(...data.args);
        result = core.ret;
        core.reset();
        break;
      case 'WRITE_FILE':
        core.FS.writeFile(data.path, data.data);
        result = true;
        break;
      case 'WRITE_CHUNK':
        result = writeChunk(data);
        break;
      case 'READ_FILE':
        result = core.FS.readFile(data.path, data.encoding ? { encoding: data.encoding } : undefined);
        break;
      case 'DELETE_FILE':
        core.FS.unlink(data.path);
        result = true;
        break;
      case 'CREATE_DIR':
        core.FS.mkdir(data.path);
        result = true;
        break;
      case 'MOUNT': {
        const fs = core.FS.filesystems?.[data.fsType];
        if (!fs) {
          result = false;
        } else {
          core.FS.mount(fs, data.options, data.mountPoint);
          result = true;
        }
        break;
      }
      case 'UNMOUNT':
        core.FS.unmount(data.mountPoint);
        result = true;
        break;
      default:
        throw new Error(`Unknown worker command: ${type}`);
    }

    if (result instanceof Uint8Array) {
      transfer.push(result.buffer);
    }

    self.postMessage({ id, type: 'OK', data: result }, transfer);
  } catch (err) {
    self.postMessage({
      id,
      type: 'ERROR',
      data: err instanceof Error ? err.message : String(err),
    });
  }
};
