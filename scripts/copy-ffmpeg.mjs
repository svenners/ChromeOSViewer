import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const sourceDir = resolve(rootDir, 'node_modules/@ffmpeg/core/dist/esm');
const targetDir = resolve(rootDir, 'public/ffmpeg');

const files = ['ffmpeg-core.js', 'ffmpeg-core.wasm'];

mkdirSync(targetDir, { recursive: true });

for (const file of files) {
  const src = resolve(sourceDir, file);
  const dest = resolve(targetDir, file);
  if (!existsSync(src)) {
    console.warn(`[copy-ffmpeg] Missing ${src}; skipping.`);
    continue;
  }
  copyFileSync(src, dest);
}

console.log('[copy-ffmpeg] Synced FFmpeg core assets to public/ffmpeg/');
