import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearResumePosition,
  getResumePosition,
  loadPreferences,
  savePreferences,
  saveResumePosition,
} from '../src/player/storage.js';

describe('storage & resume playback', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('persists and merges user preferences', () => {
    expect(loadPreferences().playbackRate).toBe(1);
    savePreferences({ playbackRate: 1.5, subtitleSize: 'large' });
    const next = loadPreferences();
    expect(next.playbackRate).toBe(1.5);
    expect(next.subtitleSize).toBe('large');
    expect(next.aspectMode).toBe('contain');
  });

  it('stores resume position and ignores near-start or completed files', () => {
    const file = { name: 'movie.mkv', size: 123456 };
    saveResumePosition(file, 3, 600);
    expect(getResumePosition(file)).toBeNull();

    saveResumePosition(file, 145, 600);
    expect(getResumePosition(file)?.time).toBe(145);

    saveResumePosition(file, 590, 600);
    expect(getResumePosition(file)).toBeNull();

    saveResumePosition(file, 200, 600);
    clearResumePosition(file);
    expect(getResumePosition(file)).toBeNull();
  });
});
