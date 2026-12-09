'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { rgbaToPng, cropRgba } = require('../plugins/screenshot-snip/lib/png');
const { findSteamScreenshotDirs, createSteamWatcher } = require('../plugins/screenshot-snip/lib/steam_watcher');
const { activate, normalizeConfig, resolveSaveDir } = require('../plugins/screenshot-snip/host');

test('rgbaToPng and cropRgba produce valid PNG with cropped dimensions', () => {
  // 4x2 image: top row red, bottom row blue
  const buf = Buffer.alloc(4 * 2 * 4);
  for (let x = 0; x < 4; x += 1) {
    buf[x * 4 + 0] = 255;
    buf[x * 4 + 3] = 255;
    const bOff = (4 + x) * 4;
    buf[bOff + 2] = 255;
    buf[bOff + 3] = 255;
  }

  const cropped = cropRgba(buf, 4, 2, { x: 1, y: 1, width: 2, height: 1 });
  assert.equal(cropped.width, 2);
  assert.equal(cropped.height, 1);
  assert.equal(cropped.data[2], 255); // blue pixel
  assert.equal(cropped.data[0], 0);

  const png = rgbaToPng(cropped.data, cropped.width, cropped.height);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR');
  assert.equal(png.readUInt32BE(16), 2);
  assert.equal(png.readUInt32BE(20), 1);
});

test('createSteamWatcher discovers Steam screenshot dirs, ignores thumbnails, and deduplicates', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-steam-'));
  const shotsDir = path.join(tmp, '.local', 'share', 'Steam', 'userdata', '12345', '760', 'remote', '2073250', 'screenshots');
  const thumbDir = path.join(shotsDir, 'thumbnails');
  fs.mkdirSync(thumbDir, { recursive: true });

  try {
    const found = findSteamScreenshotDirs(tmp);
    assert.deepEqual(found, [shotsDir]);

    const seen = [];
    const watcher = createSteamWatcher({
      homeDir: tmp,
      debounceMs: 40,
      rescanMs: 60000,
      onScreenshot: (filePath) => seen.push(filePath),
    });

    const shotPath = path.join(shotsDir, '20261208_1.png');
    fs.writeFileSync(shotPath, rgbaToPng(Buffer.alloc(4, 255), 1, 1));
    fs.writeFileSync(path.join(thumbDir, '20261208_1.png'), 'thumb');

    await new Promise((r) => setTimeout(r, 150));
    watcher.stop();

    assert.equal(seen.length, 1);
    assert.equal(seen[0], shotPath);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('screenshot-snip host handles hotkeys, crop confirm, save, clipboard, and cleanup', async () => {
  const tmpSave = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-shots-'));
  const storageMap = new Map([
    ['config', { saveDir: tmpSave, saveToDisk: true, syncSteamScreenshots: false, showToast: true }],
  ]);
  const hotkeyHandlers = new Map();
  const clipboardWrites = [];
  const notifications = [];
  let gameMode = true;
  let overlayOpen = false;
  const ipcHandlers = new Map();
  const ipcSends = [];
  const panes = new Map();
  const fakePane = (name) => {
    const p = {
      setVisible() {},
      setRect() {},
    };
    panes.set(name, p);
    return p;
  };

  const rgba2x2 = Buffer.alloc(2 * 2 * 4, 200);
  const ctx = {
    id: 'screenshot-snip',
    log: () => {},
    storage: {
      get: (k, d) => (storageMap.has(k) ? storageMap.get(k) : d),
      set: (k, v) => storageMap.set(k, v),
    },
    ipc: {
      on: (ch, fn) => {
        ipcHandlers.set(ch, fn);
        return { dispose: () => ipcHandlers.delete(ch) };
      },
      send: (ch, data) => ipcSends.push({ ch, data }),
    },
    notify: (n) => notifications.push(n),
    registerAction: () => {},
    registerContribution: async ({ id }) => ({ slotKey: `screenshot-snip:${id}`, dispose() {} }),
    createSurfacePane: async (id) => fakePane(id),
    destroyPane: (id) => panes.delete(id),
    getPane: (id) => panes.get(id) || null,
    shell: {
      win: {
        _logicalWidth: 2,
        _logicalHeight: 2,
        setGameMode: (v) => { gameMode = v; },
      },
      isOverlayOpen: () => overlayOpen,
      onHostHotkey: (id, fn) => {
        hotkeyHandlers.set(id, fn);
        return () => hotkeyHandlers.delete(id);
      },
      captureNestFrame: async ({ layers }) => {
        const out = {};
        for (const l of layers) out[l] = Buffer.from(rgba2x2);
        return { width: 2, height: 2, format: 'rgba8', layers: out };
      },
      setNestClipboardImage: async (buf) => {
        clipboardWrites.push(buf);
        return true;
      },
    },
  };

  try {
    const mod = await activate(ctx);
    assert.equal(panes.has('snip-overlay'), false);
    assert.equal(hotkeyHandlers.has('screenshot-snip:open'), true);
    assert.equal(hotkeyHandlers.has('screenshot-snip:quick'), true);
    assert.equal(hotkeyHandlers.has('screenshot-snip:full'), true);

    // 1. Open snip overlay in Game Mode -> defaults to 'game', temporarily exits game mode
    await hotkeyHandlers.get('screenshot-snip:open')();
    assert.equal(gameMode, false);
    const openMsg = ipcSends.find((m) => m.ch === 'snip:open');
    assert.equal(openMsg.data.activeLayer, 'game');

    // Confirm crop -> restores gameMode, writes PNG, pushes clipboard, emits toast
    await ipcHandlers.get('snip:confirm')({
      layer: 'game',
      rect: { x: 0, y: 0, width: 1, height: 1 },
      copy: true,
      save: true,
    });
    assert.equal(gameMode, true);
    assert.equal(clipboardWrites.length, 1);
    assert.equal(notifications.length, 1);
    assert.equal(fs.readdirSync(tmpSave).length, 1);

    // 2. Quick capture (Shift+PrintScreen) in Overlay Mode -> skips overlay, saves + copies
    overlayOpen = true;
    await hotkeyHandlers.get('screenshot-snip:quick')();
    assert.equal(clipboardWrites.length, 2);
    assert.equal(fs.readdirSync(tmpSave).length, 2);

    // 3. Re-open history entry in cropper & confirm crop
    const stateMsg = [...ipcSends].reverse().find((m) => m.ch === 'snip:state');
    assert.ok(stateMsg && stateMsg.data.history.length >= 1);
    const histId = stateMsg.data.history[0].id;
    await ipcHandlers.get('snip:open-history')({ id: histId });
    await ipcHandlers.get('snip:confirm')({
      layer: 'full',
      rect: { x: 0, y: 0, width: 1, height: 1 },
      copy: true,
      save: false,
    });
    assert.equal(clipboardWrites.length, 3);

    mod.deactivate();
    assert.equal(hotkeyHandlers.size, 0);
  } finally {
    fs.rmSync(tmpSave, { recursive: true, force: true });
  }
});

test('normalizeConfig and resolveSaveDir handle system, steam, and custom modes', () => {
  const c = normalizeConfig({ defaultGameLayer: 'invalid', saveToDisk: false });
  assert.equal(c.saveMode, 'system');
  assert.equal(c.defaultGameLayer, 'game');
  assert.equal(c.saveToDisk, false);
  assert.equal(c.syncSteamScreenshots, true);

  const custom = normalizeConfig({ saveMode: 'custom', customSaveDir: '/tmp/custom-shots' });
  assert.equal(resolveSaveDir(custom), '/tmp/custom-shots');

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-steam-dir-'));
  try {
    const steamShots = path.join(tmpHome, '.local', 'share', 'Steam', 'userdata', '999', '760', 'remote', '2073250', 'screenshots');
    fs.mkdirSync(steamShots, { recursive: true });
    const steamCfg = normalizeConfig({ saveMode: 'steam' });
    assert.equal(resolveSaveDir(steamCfg, tmpHome), steamShots);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
