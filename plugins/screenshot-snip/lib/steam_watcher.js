'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * Discover Steam screenshot directories:
 * ~/.local/share/Steam/userdata/<id>/760/remote/<appid>/screenshots
 */
function findSteamScreenshotDirs(homeDir = os.homedir()) {
  const userdataDir = path.join(homeDir, '.local', 'share', 'Steam', 'userdata');
  const dirs = [];
  if (!fs.existsSync(userdataDir)) return dirs;

  let userEntries = [];
  try {
    userEntries = fs.readdirSync(userdataDir, { withFileTypes: true });
  } catch (_) {
    return dirs;
  }

  for (const u of userEntries) {
    if (!u.isDirectory()) continue;
    const remoteDir = path.join(userdataDir, u.name, '760', 'remote');
    if (!fs.existsSync(remoteDir)) continue;
    let appEntries = [];
    try {
      appEntries = fs.readdirSync(remoteDir, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const a of appEntries) {
      if (!a.isDirectory()) continue;
      const shotsDir = path.join(remoteDir, a.name, 'screenshots');
      if (fs.existsSync(shotsDir)) {
        dirs.push(shotsDir);
      }
    }
  }
  return dirs;
}

function isImageFile(name) {
  if (!name) return false;
  const ext = path.extname(name).toLowerCase();
  return ext === '.jpg' || ext === '.jpeg' || ext === '.png';
}

/**
 * Watch Steam screenshot folders and emit new flushed full-resolution files.
 */
function createSteamWatcher({
  homeDir = os.homedir(),
  debounceMs = 150,
  rescanMs = 15000,
  onScreenshot,
} = {}) {
  const watchers = new Map();
  const timers = new Map();
  let lastSyncedKey = null;
  let stopped = false;

  function emitIfReady(fullPath) {
    if (stopped || !isImageFile(fullPath)) return;
    let st;
    try {
      st = fs.statSync(fullPath);
    } catch (_) {
      return;
    }
    if (!st.isFile() || st.size === 0) return;
    const key = `${fullPath}:${Math.floor(st.mtimeMs)}:${st.size}`;
    if (key === lastSyncedKey) return;
    lastSyncedKey = key;
    if (typeof onScreenshot === 'function') {
      onScreenshot(fullPath, st);
    }
  }

  function scheduleCheck(fullPath, delay) {
    if (stopped || !isImageFile(fullPath)) return;
    const prev = timers.get(fullPath);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      timers.delete(fullPath);
      emitIfReady(fullPath);
    }, delay);
    if (typeof t.unref === 'function') t.unref();
    timers.set(fullPath, t);
  }

  function watchDir(dirPath, onFile) {
    if (stopped || watchers.has(dirPath) || !fs.existsSync(dirPath)) return;
    try {
      const w = fs.watch(dirPath, { persistent: false }, (_eventType, filename) => {
        if (!filename) return;
        onFile(String(filename));
      });
      watchers.set(dirPath, w);
    } catch (_) {}
  }

  function scanAndAttach() {
    if (stopped) return;
    for (const shotsDir of findSteamScreenshotDirs(homeDir)) {
      watchDir(shotsDir, (name) => {
        if (name === 'thumbnails') return;
        scheduleCheck(path.join(shotsDir, name), debounceMs);
      });
      const thumbDir = path.join(shotsDir, 'thumbnails');
      watchDir(thumbDir, (name) => {
        // Steam writes the thumbnail after flushing the full-res screenshot.
        scheduleCheck(path.join(shotsDir, name), 25);
      });
    }
  }

  scanAndAttach();
  const rescanTimer = setInterval(scanAndAttach, rescanMs);
  if (typeof rescanTimer.unref === 'function') rescanTimer.unref();

  return {
    rescan: scanAndAttach,
    stop() {
      stopped = true;
      clearInterval(rescanTimer);
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      for (const w of watchers.values()) {
        try {
          w.close();
        } catch (_) {}
      }
      watchers.clear();
    },
  };
}

module.exports = {
  findSteamScreenshotDirs,
  createSteamWatcher,
};
