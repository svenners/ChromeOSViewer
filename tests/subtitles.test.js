import { describe, expect, it } from 'vitest';
import {
  assToVtt,
  findMatchingSubtitles,
  shiftVttTimestamps,
  srtToVtt,
} from '../src/player/subtitles.js';

describe('subtitles conversion & sync', () => {
  it('converts SRT cues to valid WebVTT and strips override tags', () => {
    const srt = `\uFEFF1\r\n00:00:01,500 --> 00:00:04,250\r\n{\\an8}Hello ChromeOS!\r\nSecond line.\r\n\r\n2\r\n00:00:05,000 --> 00:00:07,000\r\nNext cue.`;
    const vtt = srtToVtt(srt);
    expect(vtt).toContain('WEBVTT');
    expect(vtt).toContain('00:00:01.500 --> 00:00:04.250');
    expect(vtt).toContain('Hello ChromeOS!\nSecond line.');
    expect(vtt).not.toContain('{\\an8}');
  });

  it('converts ASS dialogue lines to WebVTT', () => {
    const ass = `[Script Info]
Title: Test

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:02.50,0:00:05.75,Default,,0,0,0,,{\\i1}Line one\\NLine two`;
    const vtt = assToVtt(ass);
    expect(vtt).toContain('00:00:02.500 --> 00:00:05.750');
    expect(vtt).toContain('Line one\nLine two');
    expect(vtt).not.toContain('{\\i1}');
  });

  it('shifts WebVTT timestamps forward and clamps negative shifts at zero', () => {
    const vtt = `WEBVTT\n\n00:00:01.000 --> 00:00:03.500\nSample\n`;
    expect(shiftVttTimestamps(vtt, 1.5)).toContain('00:00:02.500 --> 00:00:05.000');
    expect(shiftVttTimestamps(vtt, -2.0)).toContain('00:00:00.000 --> 00:00:01.500');
  });

  it('matches sidecar subtitles by video basename', () => {
    const subs = [
      { name: 'Inception.srt' },
      { name: 'Inception.en.vtt' },
      { name: 'Interstellar.srt' },
    ];
    const matched = findMatchingSubtitles('Inception.mkv', subs);
    expect(matched.map((f) => f.name)).toEqual(['Inception.srt', 'Inception.en.vtt']);
  });
});
