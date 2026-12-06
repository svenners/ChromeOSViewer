const PREFS_KEY = 'chromeos_viewer_prefs_v1';
const RESUME_KEY = 'chromeos_viewer_resume_v1';
const MAX_RESUME_ENTRIES = 120;

const DEFAULT_PREFS = {
  volume: 1,
  boost: 1,
  playbackRate: 1,
  aspectMode: 'contain',
  loopMode: 'off', // 'off' | 'one' | 'all'
  subtitleSize: 'medium', // 'small' | 'medium' | 'large'
  workerCount: 'auto', // 'auto' | 2 | 4 | 6 | 8
};

function safeRead(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function safeWrite(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

export function loadPreferences() {
  return { ...DEFAULT_PREFS, ...safeRead(PREFS_KEY, {}) };
}

export function savePreferences(partial) {
  const next = { ...loadPreferences(), ...partial };
  safeWrite(PREFS_KEY, next);
  return next;
}

export function getMediaFingerprint(file) {
  if (!file) return '';
  return `${file.name}::${file.size || 0}`;
}

export function getResumePosition(file) {
  const key = getMediaFingerprint(file);
  if (!key) return null;
  const map = safeRead(RESUME_KEY, {});
  const entry = map[key];
  if (!entry || typeof entry.time !== 'number') return null;
  // Don't resume if near start or essentially finished
  if (entry.time < 5) return null;
  if (entry.duration > 0 && entry.time / entry.duration > 0.96) return null;
  return entry;
}

export function saveResumePosition(file, time, duration) {
  const key = getMediaFingerprint(file);
  if (!key || !Number.isFinite(time) || time < 0) return;

  const map = safeRead(RESUME_KEY, {});

  // If completed (> 96%), clear resume marker
  if (duration > 0 && time / duration > 0.96) {
    delete map[key];
    safeWrite(RESUME_KEY, map);
    return;
  }

  map[key] = {
    time: Math.floor(time),
    duration: Math.floor(duration || 0),
    updatedAt: Date.now(),
  };

  // Prune oldest entries if exceeding cap
  const entries = Object.entries(map);
  if (entries.length > MAX_RESUME_ENTRIES) {
    entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
    const pruned = Object.fromEntries(entries.slice(0, MAX_RESUME_ENTRIES));
    safeWrite(RESUME_KEY, pruned);
    return;
  }

  safeWrite(RESUME_KEY, map);
}

export function clearResumePosition(file) {
  const key = getMediaFingerprint(file);
  if (!key) return;
  const map = safeRead(RESUME_KEY, {});
  delete map[key];
  safeWrite(RESUME_KEY, map);
}
