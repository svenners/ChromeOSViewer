import { describe, expect, it } from 'vitest';
import {
  classifyFile,
  formatFileSize,
  formatTime,
  formatTrackLabel,
  isSubtitleFile,
  isVideoFile,
  needsNativeAudioFix,
  parseFfmpegLogSummary,
  parseProbeSummary,
  planTranscodeStrategy,
} from '../src/player/formats.js';

describe('formats & classification', () => {
  it('recognizes common ChromeOS video containers', () => {
    for (const file of [
      'movie.mp4',
      'clip.AVI',
      'archive.mpeg',
      'dvd.mpg',
      'anime.mkv',
      'cam.mov',
      'stream.ts',
      'old.wmv',
      'clip.flv',
      'web.webm',
    ]) {
      expect(isVideoFile(file)).toBe(true);
    }
    expect(isVideoFile('notes.txt')).toBe(false);
    expect(isSubtitleFile('movie.srt')).toBe(true);
    expect(isSubtitleFile('movie.ass')).toBe(true);
    expect(isSubtitleFile('movie.vtt')).toBe(true);
  });

  it('classifies mp4/webm as native, mkv as hybrid, and avi/mpeg as ffmpeg', () => {
    expect(classifyFile('demo.mp4').tier).toBe('native');
    expect(classifyFile('demo.webm').tier).toBe('native');
    expect(classifyFile('demo.mkv').tier).toBe('hybrid');
    expect(classifyFile('demo.avi').tier).toBe('ffmpeg');
    expect(classifyFile('demo.mpeg').tier).toBe('ffmpeg');
    expect(classifyFile('demo.mpg').tier).toBe('ffmpeg');
  });

  it('plans lossless fast remux when H.264 + AAC are inside AVI/MKV', () => {
    const probe = parseProbeSummary({
      format: { format_name: 'avi', duration: '120.5', size: '50000000' },
      streams: [
        { index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, pix_fmt: 'yuv420p', avg_frame_rate: '24000/1001' },
        { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2 },
      ],
    });
    const plan = planTranscodeStrategy(probe);
    expect(plan.mode).toBe('remux');
    expect(plan.videoArgs).toEqual(['-c:v', 'copy']);
    expect(plan.audioArgs).toEqual(['-c:a', 'copy']);
    expect(plan.needsAudioFix).toBe(false);
    expect(probe.videoStreams[0].fps).toBe(23.98);
  });

  it('plans fast audio-only transcode for MKV with H.264 + AC3/DTS audio', () => {
    const probe = parseProbeSummary({
      streams: [
        { index: 0, codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p' },
        { index: 1, codec_type: 'audio', codec_name: 'ac3', channels: 6, tags: { language: 'eng' } },
        { index: 2, codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'eng', title: 'English' } },
      ],
    });
    const plan = planTranscodeStrategy(probe);
    expect(plan.mode).toBe('audio-transcode');
    expect(plan.videoArgs).toEqual(['-c:v', 'copy']);
    expect(plan.audioArgs).toContain('aac');
    expect(plan.needsAudioFix).toBe(true);
    expect(probe.subtitleStreams[0].extractable).toBe(true);
    expect(formatTrackLabel(probe.audioStreams[0])).toContain('5.1');
  });

  it('plans full universal transcode for MPEG-2, DivX/MPEG-4, or 10-bit H.264', () => {
    const mpegProbe = parseProbeSummary({
      streams: [
        { index: 0, codec_type: 'video', codec_name: 'mpeg2video', pix_fmt: 'yuv420p' },
        { index: 1, codec_type: 'audio', codec_name: 'mp2', channels: 2 },
      ],
    });
    expect(planTranscodeStrategy(mpegProbe).mode).toBe('full-transcode');

    const tenBitProbe = parseProbeSummary({
      streams: [
        { index: 0, codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p10le' },
        { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2 },
      ],
    });
    expect(planTranscodeStrategy(tenBitProbe).mode).toBe('full-transcode');
  });

  it('formats durations and file sizes cleanly', () => {
    expect(formatTime(65)).toBe('1:05');
    expect(formatTime(3661)).toBe('1:01:01');
    expect(formatTime(-5)).toBe('0:00');
    expect(formatFileSize(1536)).toBe('1.5 KB');
    expect(formatFileSize(1024 * 1024 * 250)).toBe('250 MB');
  });

  it('parses stream metadata from ffmpeg -v info logs and stops before Output #0', () => {
    const logs = [
      '  Duration: 00:01:32.45, start: 0.000000, bitrate: 1842 kb/s',
      '  Stream #0:0(eng): Video: h264 (High), yuv420p, 1920x1080, 23.98 fps',
      '  Stream #0:1(eng): Audio: ac3, 48000 Hz, 5.1(side), fltp, 384 kb/s',
      '  Stream #0:2(eng): Subtitle: subrip',
      "Output #0, null, to 'pipe:':",
      '  Stream #0:0(eng): Video: h264 (High), yuv420p, 1920x1080, 23.98 fps',
      '  Stream #0:1(eng): Audio: ac3, 48000 Hz, 5.1(side), fltp, 384 kb/s',
    ];
    const summary = parseFfmpegLogSummary(logs);
    expect(summary?.duration).toBeCloseTo(92.45, 1);
    expect(summary?.videoStreams).toHaveLength(1);
    expect(summary?.audioStreams).toHaveLength(1);
    expect(summary?.videoStreams[0]).toMatchObject({ codec: 'h264', width: 1920, height: 1080, fps: 23.98 });
    expect(summary?.audioStreams[0]).toMatchObject({ codec: 'ac3', channels: 6, language: 'eng' });
    expect(summary?.subtitleStreams[0]).toMatchObject({ codec: 'subrip', extractable: true });
    expect(planTranscodeStrategy(summary).mode).toBe('audio-transcode');
  });

  it('preserves audio (never passes -an) when probeSummary is null and converts AVI MP3 to AAC', () => {
    const unknownPlan = planTranscodeStrategy(null);
    expect(unknownPlan.audioStreamIndex).toBe(0);
    expect(unknownPlan.audioArgs).toContain('aac');
    expect(unknownPlan.audioArgs).not.toContain('-an');

    const aviMp3Probe = parseProbeSummary({
      streams: [
        { index: 0, codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p' },
        { index: 1, codec_type: 'audio', codec_name: 'mp3', channels: 2 },
      ],
    });
    const aviPlan = planTranscodeStrategy(aviMp3Probe);
    expect(aviPlan.mode).toBe('audio-transcode');
    expect(aviPlan.audioArgs).toContain('aac');
  });

  it('detects MKV audio codecs needing automatic audio conversion vs native-safe codecs', () => {
    expect(needsNativeAudioFix({ audioStreams: [{ codec: 'ac3' }] })).toBe(true);
    expect(needsNativeAudioFix({ audioStreams: [{ codec: 'eac3' }] })).toBe(true);
    expect(needsNativeAudioFix({ audioStreams: [{ codec: 'dts' }] })).toBe(true);
    expect(needsNativeAudioFix({ audioStreams: [{ codec: 'truehd' }] })).toBe(true);
    expect(needsNativeAudioFix({ audioStreams: [{ codec: 'aac' }] })).toBe(false);
    expect(needsNativeAudioFix({ audioStreams: [{ codec: 'opus' }] })).toBe(false);
    expect(needsNativeAudioFix({ audioStreams: [{ codec: 'flac' }] })).toBe(false);
    expect(needsNativeAudioFix({ audioStreams: [] })).toBe(false);
  });

  it('uses lossless HEVC copy (-tag:v hvc1) + AAC convert when hardware HEVC MSE is supported', () => {
    const hevcEac3Probe = parseProbeSummary({
      streams: [
        { index: 0, codec_type: 'video', codec_name: 'hevc', width: 3840, height: 2160, pix_fmt: 'yuv420p10le' },
        { index: 1, codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'eng' } },
      ],
    });
    const hwPlan = planTranscodeStrategy(hevcEac3Probe, { allowHevcCopy: true });
    expect(hwPlan.mode).toBe('audio-transcode');
    expect(hwPlan.videoArgs).toEqual(['-c:v', 'copy', '-tag:v', 'hvc1']);
    expect(hwPlan.audioArgs).toContain('aac');

    const swPlan = planTranscodeStrategy(hevcEac3Probe, { allowHevcCopy: false });
    expect(swPlan.mode).toBe('full-transcode');
  });
});
