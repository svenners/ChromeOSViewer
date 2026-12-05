import { getBaseName, getExtension } from './formats.js';

/**
 * Converts SubRip (.srt) text into WebVTT format.
 */
export function srtToVtt(srtText) {
  const normalized = String(srtText || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();

  if (!normalized) return 'WEBVTT\n\n';

  const blocks = normalized.split(/\n{2,}/);
  const vttBlocks = ['WEBVTT'];

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trimEnd());
    if (lines.length === 0) continue;

    // Optional numeric cue index on first line
    let startIdx = 0;
    if (/^\d+$/.test(lines[0].trim()) && lines.length > 1) {
      startIdx = 1;
    }

    const timeLine = lines[startIdx];
    if (!timeLine || !timeLine.includes('-->')) continue;

    const convertedTime = timeLine.replace(/(\d{1,2}:\d{2}:\d{2}),(\d{3})/g, (_, hms, ms) => {
      const padded = hms.length === 7 ? `0${hms}` : hms;
      return `${padded}.${ms}`;
    });

    const payload = lines
      .slice(startIdx + 1)
      .join('\n')
      // Strip ASS-style override tags sometimes embedded in SRT files
      .replace(/\{\\[^}]+\}/g, '');

    vttBlocks.push(`${convertedTime}\n${payload}`);
  }

  return `${vttBlocks.join('\n\n')}\n`;
}

function parseAssTimestamp(raw) {
  // Format: H:MM:SS.cc (centiseconds)
  const match = String(raw || '').trim().match(/^(\d+):(\d{2}):(\d{2})[.,](\d{1,3})$/);
  if (!match) return null;
  const hrs = match[1].padStart(2, '0');
  const mins = match[2];
  const secs = match[3];
  const frac = match[4].length === 2 ? `${match[4]}0` : match[4].padEnd(3, '0').slice(0, 3);
  return `${hrs}:${mins}:${secs}.${frac}`;
}

/**
 * Converts Advanced SubStation Alpha (.ass / .ssa) dialogue events into WebVTT.
 */
export function assToVtt(assText) {
  const lines = String(assText || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n');

  let inEvents = false;
  let formatFields = null;
  const cues = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('[')) {
      inEvents = line.toLowerCase() === '[events]';
      continue;
    }

    if (!inEvents) continue;

    if (line.toLowerCase().startsWith('format:')) {
      formatFields = line
        .slice(7)
        .split(',')
        .map((f) => f.trim().toLowerCase());
      continue;
    }

    if (line.toLowerCase().startsWith('dialogue:')) {
      const body = line.slice(9).trim();
      const fields = formatFields || [
        'layer',
        'start',
        'end',
        'style',
        'name',
        'marginl',
        'marginr',
        'marginv',
        'effect',
        'text',
      ];
      const textIdx = fields.indexOf('text');
      const startIdx = fields.indexOf('start');
      const endIdx = fields.indexOf('end');
      if (textIdx === -1 || startIdx === -1 || endIdx === -1) continue;

      const parts = [];
      let cursor = 0;
      for (let i = 0; i < textIdx; i += 1) {
        const comma = body.indexOf(',', cursor);
        if (comma === -1) break;
        parts.push(body.slice(cursor, comma).trim());
        cursor = comma + 1;
      }
      parts.push(body.slice(cursor));

      const start = parseAssTimestamp(parts[startIdx]);
      const end = parseAssTimestamp(parts[endIdx]);
      if (!start || !end) continue;

      const text = (parts[textIdx] || '')
        .replace(/\{[^}]*\}/g, '')
        .replace(/\\N/g, '\n')
        .replace(/\\n/g, '\n')
        .replace(/\\h/g, ' ')
        .trim();

      if (!text) continue;
      cues.push(`${start} --> ${end}\n${text}`);
    }
  }

  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}

function vttTimestampToSeconds(ts) {
  const parts = ts.split(':');
  if (parts.length === 3) {
    return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
  }
  if (parts.length === 2) {
    return Number(parts[0]) * 60 + Number(parts[1]);
  }
  return 0;
}

function secondsToVttTimestamp(sec) {
  const clamped = Math.max(0, sec);
  const hrs = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = Math.floor(clamped % 60);
  const ms = Math.round((clamped - Math.floor(clamped)) * 1000);
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

/**
 * Shifts all cue timestamps in a WebVTT document by offsetSeconds.
 */
export function shiftVttTimestamps(vttText, offsetSeconds) {
  if (!offsetSeconds) return vttText;
  return String(vttText || '').replace(
    /(\d{1,2}:\d{2}:\d{2}\.\d{3}|\d{2}:\d{2}\.\d{3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}\.\d{3}|\d{2}:\d{2}\.\d{3})/g,
    (_, startStr, endStr) => {
      const nextStart = vttTimestampToSeconds(startStr) + offsetSeconds;
      const nextEnd = Math.max(nextStart + 0.05, vttTimestampToSeconds(endStr) + offsetSeconds);
      return `${secondsToVttTimestamp(nextStart)} --> ${secondsToVttTimestamp(nextEnd)}`;
    }
  );
}

/**
 * Normalizes any supported subtitle text (.vtt, .srt, .ass, .ssa) to WebVTT string.
 */
export function convertToVttText(text, filename = 'subtitle.vtt') {
  const ext = getExtension(filename);
  if (ext === 'srt') return srtToVtt(text);
  if (ext === 'ass' || ext === 'ssa') return assToVtt(text);
  const clean = String(text || '').replace(/^\uFEFF/, '');
  return clean.startsWith('WEBVTT') ? clean : `WEBVTT\n\n${clean}`;
}

export function createVttBlobUrl(vttText) {
  const blob = new Blob([vttText], { type: 'text/vtt;charset=utf-8' });
  return URL.createObjectURL(blob);
}

/**
 * Matches sidecar subtitle files to a video filename (e.g. "Movie.mkv" -> "Movie.srt", "Movie.en.vtt").
 */
export function findMatchingSubtitles(videoFilename, subtitleFiles = []) {
  const videoBase = getBaseName(videoFilename).toLowerCase();
  if (!videoBase) return [];

  return subtitleFiles.filter((subFile) => {
    const subBase = getBaseName(subFile.name).toLowerCase();
    return subBase === videoBase || subBase.startsWith(`${videoBase}.`);
  });
}
