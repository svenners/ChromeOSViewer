import { isSubtitleFile, isVideoFile, SUBTITLE_EXTENSIONS, VIDEO_EXTENSIONS } from './formats.js';

export function buildFilePickerAccept() {
  return [
    ...VIDEO_EXTENSIONS.map((ext) => `.${ext}`),
    ...SUBTITLE_EXTENSIONS.map((ext) => `.${ext}`),
  ].join(',');
}

/**
 * Registers ChromeOS File Handling Launch Queue consumer so opening videos
 * from the ChromeOS Files app launches directly into ChromeOS Viewer.
 */
export function registerLaunchQueue(onFiles) {
  if (!('launchQueue' in window) || typeof window.launchQueue?.setConsumer !== 'function') {
    return false;
  }

  window.launchQueue.setConsumer(async (launchParams) => {
    if (!launchParams?.files?.length) return;
    const files = [];
    for (const handle of launchParams.files) {
      try {
        const file = await handle.getFile();
        if (file) files.push(file);
      } catch {
        // Ignore unreadable handles
      }
    }
    if (files.length > 0) {
      onFiles(files);
    }
  });

  return true;
}

/**
 * Opens the native ChromeOS file picker (falls back to hidden file input if unavailable).
 */
export async function pickVideoFiles(fallbackInput) {
  if (typeof window.showOpenFilePicker === 'function') {
    try {
      const handles = await window.showOpenFilePicker({
        multiple: true,
        types: [
          {
            description: 'Video & Subtitle Files',
            accept: {
              'video/*': VIDEO_EXTENSIONS.map((e) => `.${e}`),
              'text/plain': SUBTITLE_EXTENSIONS.map((e) => `.${e}`),
            },
          },
        ],
      });
      const files = await Promise.all(handles.map((h) => h.getFile()));
      return files;
    } catch (err) {
      if (err?.name === 'AbortError') return [];
    }
  }

  if (fallbackInput) {
    fallbackInput.value = '';
    fallbackInput.click();
  }
  return [];
}

/**
 * Opens a local folder using File System Access API (falls back to webkitdirectory input).
 */
export async function pickVideoFolder(fallbackFolderInput) {
  if (typeof window.showDirectoryPicker === 'function') {
    try {
      const dirHandle = await window.showDirectoryPicker({ mode: 'read' });
      const files = [];
      await collectDirectoryFiles(dirHandle, files, 0);
      return files;
    } catch (err) {
      if (err?.name === 'AbortError') return [];
    }
  }

  if (fallbackFolderInput) {
    fallbackFolderInput.value = '';
    fallbackFolderInput.click();
  }
  return [];
}

async function collectDirectoryFiles(dirHandle, out, depth) {
  if (depth > 3) return;
  for await (const entry of dirHandle.values()) {
    if (entry.kind === 'file') {
      if (isVideoFile(entry.name) || isSubtitleFile(entry.name)) {
        try {
          out.push(await entry.getFile());
        } catch {
          // Skip unreadable files
        }
      }
    } else if (entry.kind === 'directory') {
      await collectDirectoryFiles(entry, out, depth + 1);
    }
  }
}

/**
 * Extracts all video and subtitle files from a drag-and-drop DataTransfer,
 * including recursively scanning dropped folders on ChromeOS.
 */
export async function extractDroppedFiles(dataTransfer) {
  const items = Array.from(dataTransfer?.items || []);
  const files = [];

  const readEntry = (entry, depth = 0) =>
    new Promise((resolve) => {
      if (!entry || depth > 3) {
        resolve();
        return;
      }
      if (entry.isFile) {
        entry.file(
          (f) => {
            files.push(f);
            resolve();
          },
          () => resolve()
        );
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        const readAll = () => {
          reader.readEntries(
            async (entries) => {
              if (!entries.length) {
                resolve();
                return;
              }
              for (const child of entries) {
                await readEntry(child, depth + 1);
              }
              readAll();
            },
            () => resolve()
          );
        };
        readAll();
      } else {
        resolve();
      }
    });

  const entries = items
    .map((item) => (typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null))
    .filter(Boolean);

  if (entries.length > 0) {
    for (const entry of entries) {
      await readEntry(entry, 0);
    }
    return files;
  }

  return Array.from(dataTransfer?.files || []);
}

export function partitionMediaFiles(fileList) {
  const videos = [];
  const subtitles = [];

  for (const file of Array.from(fileList || [])) {
    if (isVideoFile(file.name, file.type)) {
      videos.push(file);
    } else if (isSubtitleFile(file.name)) {
      subtitles.push(file);
    }
  }

  videos.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return { videos, subtitles };
}
