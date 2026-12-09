'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  rgbaToPng,
  cropRgba,
  jpegToRgba,
  jpegToPng,
  pngToRgba,
  rgbaToDataUrl,
  makeThumbnailDataUrl,
} = require('./lib/png');
const { createSteamWatcher, findSteamScreenshotDirs } = require('./lib/steam_watcher');

const MAX_HISTORY = 10;

function expandHome(p) {
  if (!p || typeof p !== 'string') return path.join(os.homedir(), 'Pictures', 'Screenshots');
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function formatTimestamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    d.getFullYear() +
    pad(d.getMonth() + 1) +
    pad(d.getDate()) +
    '-' +
    pad(d.getHours()) +
    pad(d.getMinutes()) +
    pad(d.getSeconds())
  );
}

function resolveSystemScreenshotsDir(homeDir = os.homedir()) {
  if (process.env.XDG_PICTURES_DIR && process.env.XDG_PICTURES_DIR.trim()) {
    return path.join(expandHome(process.env.XDG_PICTURES_DIR.trim()), 'Screenshots');
  }
  return path.join(homeDir, 'Pictures', 'Screenshots');
}

function resolveSteamScreenshotsDir(homeDir = os.homedir()) {
  const appId = (process.env.SteamAppId || process.env.SteamGameId || '').trim();
  const userdataDir = path.join(homeDir, '.local', 'share', 'Steam', 'userdata');
  let firstUid = null;
  if (fs.existsSync(userdataDir)) {
    try {
      const entries = fs.readdirSync(userdataDir, { withFileTypes: true });
      for (const e of entries) {
        if (e.isDirectory() && /^\d+$/.test(e.name)) {
          firstUid = e.name;
          break;
        }
      }
    } catch (_) {}
  }
  if (firstUid && appId && /^\d+$/.test(appId)) {
    return path.join(userdataDir, firstUid, '760', 'remote', appId, 'screenshots');
  }
  const existing = findSteamScreenshotDirs(homeDir);
  if (existing.length > 0) return existing[0];
  if (firstUid) {
    return path.join(userdataDir, firstUid, '760', 'remote', '0', 'screenshots');
  }
  return resolveSystemScreenshotsDir(homeDir);
}

function defaultConfig() {
  return {
    saveMode: 'system',
    customSaveDir: resolveSystemScreenshotsDir(),
    saveToDisk: true,
    defaultGameLayer: 'game',
    syncSteamScreenshots: true,
    showToast: true,
  };
}

function normalizeConfig(raw) {
  const base = defaultConfig();
  const src = raw && typeof raw === 'object' ? raw : {};
  const saveMode =
    src.saveMode === 'steam' || src.saveMode === 'custom' || src.saveMode === 'system'
      ? src.saveMode
      : typeof src.saveDir === 'string' && src.saveDir.trim()
        ? 'custom'
        : base.saveMode;
  const customRaw =
    typeof src.customSaveDir === 'string' && src.customSaveDir.trim()
      ? src.customSaveDir.trim()
      : typeof src.saveDir === 'string' && src.saveDir.trim()
        ? src.saveDir.trim()
        : base.customSaveDir;
  return {
    saveMode,
    customSaveDir: customRaw,
    saveToDisk: src.saveToDisk !== undefined ? !!src.saveToDisk : base.saveToDisk,
    defaultGameLayer: src.defaultGameLayer === 'game-hud' ? 'game-hud' : 'game',
    syncSteamScreenshots:
      src.syncSteamScreenshots !== undefined ? !!src.syncSteamScreenshots : base.syncSteamScreenshots,
    showToast: src.showToast !== undefined ? !!src.showToast : base.showToast,
  };
}

function resolveSaveDir(cfg, homeDir = os.homedir()) {
  if (cfg.saveMode === 'steam') return resolveSteamScreenshotsDir(homeDir);
  if (cfg.saveMode === 'custom') return expandHome(cfg.customSaveDir);
  return resolveSystemScreenshotsDir(homeDir);
}

function readPngDimensions(pngBuf) {
  if (!Buffer.isBuffer(pngBuf) || pngBuf.length < 24) return { width: 0, height: 0 };
  if (pngBuf.subarray(12, 16).toString('ascii') !== 'IHDR') return { width: 0, height: 0 };
  return {
    width: pngBuf.readUInt32BE(16),
    height: pngBuf.readUInt32BE(20),
  };
}

async function activate(ctx) {
  let cfg = normalizeConfig(ctx.storage.get('config', {}));
  let history = [];
  let activeSnapshot = null;
  let pendingOverlayPayload = null;
  let overlayOpenOnTrigger = false;
  let restoreGameModeOnClose = false;
  let steamWatcher = null;
  let snipPane = null;
  let unsubModalEscape = null;
  const unsubHotkeys = [];
  const ipcSubs = [];

  function onIpc(channel, handler) {
    const sub = ctx.ipc.on(channel, handler);
    if (sub && typeof sub.dispose === 'function') {
      ipcSubs.push(sub);
    }
  }

  function saveConfig(next) {
    cfg = normalizeConfig({ ...cfg, ...next });
    ctx.storage.set('config', cfg);
    syncSteamWatcher();
    pushDockState();
  }

  function pushDockState() {
    ctx.ipc.send('snip:state', {
      config: {
        ...cfg,
        resolvedSaveDir: resolveSaveDir(cfg),
      },
      history: history.map((item) => ({
        id: item.id,
        source: item.source,
        timestamp: item.timestamp,
        width: item.width,
        height: item.height,
        filePath: item.filePath,
        thumbnailUrl: item.thumbnailUrl,
      })),
    });
  }

  function addHistoryEntry(entry) {
    history.unshift(entry);
    if (history.length > MAX_HISTORY) {
      history.length = MAX_HISTORY;
    }
    pushDockState();
  }

  function writePngToDisk(pngBuffer) {
    const dir = resolveSaveDir(cfg);
    fs.mkdirSync(dir, { recursive: true });
    let name = `atrium-${formatTimestamp()}.png`;
    let outPath = path.join(dir, name);
    let idx = 1;
    while (fs.existsSync(outPath)) {
      name = `atrium-${formatTimestamp()}-${idx}.png`;
      outPath = path.join(dir, name);
      idx += 1;
    }
    fs.writeFileSync(outPath, pngBuffer);
    return outPath;
  }

  async function finalizeCapture({
    pngBuffer,
    rgbaBuffer = null,
    width,
    height,
    source,
    filePath = null,
    copy = true,
    save = true,
    toastTitle,
  }) {
    let savedPath = filePath;
    if (save && cfg.saveToDisk && !savedPath) {
      savedPath = writePngToDisk(pngBuffer);
    }
    if (copy && typeof ctx.shell.setNestClipboardImage === 'function') {
      await ctx.shell.setNestClipboardImage(pngBuffer);
    }
    const thumbUrl = rgbaBuffer
      ? makeThumbnailDataUrl(rgbaBuffer, width, height, 320)
      : `data:image/png;base64,${pngBuffer.toString('base64')}`;

    addHistoryEntry({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      source,
      timestamp: Date.now(),
      width,
      height,
      filePath: savedPath,
      pngBuffer,
      thumbnailUrl: thumbUrl,
    });
    if (cfg.showToast && typeof ctx.notify === 'function') {
      ctx.notify({
        title: toastTitle || 'Snip copied to clipboard',
        body: savedPath ? path.basename(savedPath) : `${width}×${height}`,
        appName: 'Screenshot & Snip',
      });
    }
    return savedPath;
  }

  let snipEnsurePromise = null;

  async function ensureSnipPane() {
    const existing = typeof ctx.getPane === 'function' ? ctx.getPane('snip-overlay') : null;
    if (existing) {
      snipPane = existing;
      return existing;
    }
    if (snipEnsurePromise) return snipEnsurePromise;
    snipEnsurePromise = (async () => {
      const created = await ctx.createSurfacePane('snip-overlay', {
        entry: 'ui/overlay.html',
        defaultRect: winBounds(),
        layer: 'shell',
        zIndex: 1000,
        visibility: 'always',
        interactive: 'always',
        defaultVisible: false,
        reposition(p) {
          const b = winBounds();
          p.setRect(b.x, b.y, b.width, b.height);
        },
      });
      snipPane =
        created || (typeof ctx.getPane === 'function' ? ctx.getPane('snip-overlay') : null);
      if (snipPane) snipPane.setVisible(false);
      return snipPane;
    })().finally(() => {
      snipEnsurePromise = null;
    });
    return snipEnsurePromise;
  }

  function closeSnipOverlay() {
    activeSnapshot = null;
    pendingOverlayPayload = null;
    if (unsubModalEscape) {
      try {
        unsubModalEscape();
      } catch (_) {}
      unsubModalEscape = null;
    }
    if (snipPane) {
      try {
        snipPane.setVisible(false);
      } catch (_) {}
    }
    if (typeof ctx.destroyPane === 'function') {
      try {
        ctx.destroyPane('snip-overlay');
      } catch (_) {}
    }
    snipPane = null;
    if (typeof ctx.shell.setHudVisible === 'function') {
      ctx.shell.setHudVisible(true);
    }
    if (restoreGameModeOnClose && ctx.shell.win && typeof ctx.shell.win.setGameMode === 'function') {
      restoreGameModeOnClose = false;
      ctx.shell.win.setGameMode(true);
    }
  }

  function winBounds() {
    const w = Math.max(1, ctx.shell.win?._logicalWidth || ctx.shell.win?.width || 1280);
    const h = Math.max(1, ctx.shell.win?._logicalHeight || ctx.shell.win?.height || 720);
    return { x: 0, y: 0, width: w, height: h };
  }

  async function openSnipOverlay(preferredLayer = null) {
    if (typeof ctx.shell.captureNestFrame !== 'function') {
      ctx.log('captureNestFrame unavailable on shell');
      return;
    }
    overlayOpenOnTrigger =
      typeof ctx.shell.isOverlayOpen === 'function' ? ctx.shell.isOverlayOpen() : false;

    let layers = {};
    let width = 0;
    let height = 0;
    if (overlayOpenOnTrigger && typeof ctx.shell.setHudGameLayout === 'function') {
      const fullSnap = await ctx.shell.captureNestFrame({
        layers: ['full'],
        format: 'rgba8',
      });
      if (fullSnap && fullSnap.layers && fullSnap.layers.full) {
        layers.full = fullSnap.layers.full;
        width = fullSnap.width;
        height = fullSnap.height;
      }
      await ctx.shell.setHudGameLayout(true);
      const gameSnap = await ctx.shell.captureNestFrame({
        layers: ['game', 'game-hud'],
        format: 'rgba8',
      });
      if (gameSnap && gameSnap.layers) {
        if (gameSnap.layers.game) layers.game = gameSnap.layers.game;
        if (gameSnap.layers['game-hud']) layers['game-hud'] = gameSnap.layers['game-hud'];
        width = width || gameSnap.width;
        height = height || gameSnap.height;
      }
    } else {
      const snap = await ctx.shell.captureNestFrame({
        layers: ['game', 'game-hud', 'full'],
        format: 'rgba8',
      });
      layers = snap && snap.layers ? snap.layers : {};
      width = snap ? snap.width : 0;
      height = snap ? snap.height : 0;
    }

    const defaultLayer = preferredLayer || cfg.defaultGameLayer;
    const chosenLayer = layers[defaultLayer]
      ? defaultLayer
      : layers.full
        ? 'full'
        : Object.keys(layers)[0];
    if (!chosenLayer) return;

    const previewUrl = rgbaToDataUrl(layers[chosenLayer], width, height);
    activeSnapshot = {
      width,
      height,
      layers,
      encodedPreviews: { [chosenLayer]: previewUrl },
    };

    if (typeof ctx.shell.setHudVisible === 'function') {
      ctx.shell.setHudVisible(false);
    }
    if (!overlayOpenOnTrigger && ctx.shell.win && typeof ctx.shell.win.setGameMode === 'function') {
      restoreGameModeOnClose = true;
      ctx.shell.win.setGameMode(false);
    } else {
      restoreGameModeOnClose = false;
    }
    if (typeof ctx.shell.onModalEscape === 'function') {
      if (unsubModalEscape) unsubModalEscape();
      unsubModalEscape = ctx.shell.onModalEscape(() => closeSnipOverlay());
    }

    pendingOverlayPayload = {
      width,
      height,
      activeLayer: chosenLayer,
      availableLayers: Object.keys(layers),
      previewUrl,
    };

    const pane = await ensureSnipPane();
    if (pane) {
      const b = winBounds();
      pane.setRect(b.x, b.y, b.width, b.height);
      pane.setVisible(true);
      ctx.ipc.send('snip:open', pendingOverlayPayload);
    }
  }

  async function quickCapture(forceFull = false) {
    if (typeof ctx.shell.captureNestFrame !== 'function') return;
    const targetLayer = forceFull ? 'full' : cfg.defaultGameLayer;
    const snap = await ctx.shell.captureNestFrame({
      layers: [targetLayer],
      format: 'rgba8',
    });
    const buf = snap && snap.layers && snap.layers[targetLayer];
    if (!buf) return;
    const pngBuffer = rgbaToPng(buf, snap.width, snap.height);
    await finalizeCapture({
      pngBuffer,
      rgbaBuffer: buf,
      width: snap.width,
      height: snap.height,
      source: 'snip',
      copy: true,
      save: true,
      toastTitle: forceFull ? 'Full frame copied to clipboard' : 'Screenshot copied to clipboard',
    });
  }

  function handleSteamFile(filePath) {
    try {
      const raw = fs.readFileSync(filePath);
      const ext = path.extname(filePath).toLowerCase();
      let pngBuffer;
      let rgbaBuffer = null;
      let width = 0;
      let height = 0;
      if (ext === '.png') {
        pngBuffer = raw;
        const dims = readPngDimensions(raw);
        width = dims.width;
        height = dims.height;
      } else {
        const decoded = jpegToRgba(raw);
        rgbaBuffer = decoded.data;
        width = decoded.width;
        height = decoded.height;
        pngBuffer = rgbaToPng(rgbaBuffer, width, height);
      }
      finalizeCapture({
        pngBuffer,
        rgbaBuffer,
        width,
        height,
        source: 'steam',
        filePath,
        copy: true,
        save: false,
        toastTitle: 'Steam screenshot copied to clipboard',
      }).catch((e) => {
        ctx.log('steam sync failed:', e.message);
      });
    } catch (e) {
      ctx.log('steam read failed:', e.message);
    }
  }

  function syncSteamWatcher() {
    if (steamWatcher) {
      steamWatcher.stop();
      steamWatcher = null;
    }
    if (cfg.syncSteamScreenshots) {
      steamWatcher = createSteamWatcher({
        debounceMs: 150,
        onScreenshot: handleSteamFile,
      });
    }
  }

  onIpc('snip:overlay-ready', () => {
    if (pendingOverlayPayload) {
      ctx.ipc.send('snip:open', pendingOverlayPayload);
    }
  });

  onIpc('snip:request-layer', ({ layer } = {}) => {
    if (!activeSnapshot || !activeSnapshot.layers || !activeSnapshot.layers[layer]) return;
    if (!activeSnapshot.encodedPreviews[layer]) {
      activeSnapshot.encodedPreviews[layer] = rgbaToDataUrl(
        activeSnapshot.layers[layer],
        activeSnapshot.width,
        activeSnapshot.height
      );
    }
    ctx.ipc.send('snip:layer-data', {
      layer,
      previewUrl: activeSnapshot.encodedPreviews[layer],
    });
  });

  onIpc('snip:confirm', async (payload = {}) => {
    const snap = activeSnapshot;
    const layer = payload.layer || 'full';
    const copy = payload.copy !== false;
    const save = payload.save !== false;
    const rect = payload.rect || null;
    closeSnipOverlay();
    if (!snap || !snap.layers || !snap.layers[layer]) return;

    const srcBuf = snap.layers[layer];
    let outBuf = srcBuf;
    let outW = snap.width;
    let outH = snap.height;
    if (rect && rect.width > 0 && rect.height > 0) {
      const cropped = cropRgba(srcBuf, snap.width, snap.height, rect);
      outBuf = cropped.data;
      outW = cropped.width;
      outH = cropped.height;
    }
    const pngBuffer = rgbaToPng(outBuf, outW, outH);
    await finalizeCapture({
      pngBuffer,
      rgbaBuffer: outBuf,
      width: outW,
      height: outH,
      source: 'snip',
      copy,
      save,
      toastTitle:
        save && cfg.saveToDisk ? 'Snip saved & copied to clipboard' : 'Snip copied to clipboard',
    });
  });

  onIpc('snip:cancel', () => {
    closeSnipOverlay();
  });

  await ctx.registerContribution({
    id: 'gallery',
    label: 'Screenshots',
    slot: 'dock',
    content: {
      kind: 'servo',
      entry: 'ui/dock.html',
    },
  });

  onIpc('snip:ready', () => pushDockState());
  onIpc('snip:trigger', () => {
    openSnipOverlay().catch((e) => ctx.log('openSnipOverlay failed:', e.message));
  });
  onIpc('snip:quick', ({ forceFull } = {}) => {
    quickCapture(!!forceFull).catch((e) => ctx.log('quickCapture failed:', e.message));
  });
  onIpc('snip:save-config', (next) => saveConfig(next));
  onIpc('snip:copy-history', async ({ id } = {}) => {
    const item = history.find((h) => h.id === id);
    if (!item || !item.pngBuffer) return;
    if (typeof ctx.shell.setNestClipboardImage === 'function') {
      await ctx.shell.setNestClipboardImage(item.pngBuffer);
    }
    if (cfg.showToast && typeof ctx.notify === 'function') {
      ctx.notify({
        title: 'Screenshot copied to clipboard',
        body: item.filePath ? path.basename(item.filePath) : `${item.width}×${item.height}`,
        appName: 'Screenshot & Snip',
      });
    }
  });
  onIpc('snip:open-history', async ({ id } = {}) => {
    const item = history.find((h) => h.id === id);
    if (!item) return;
    const pane = await ensureSnipPane();
    if (!pane) return;
    let decoded;
    try {
      decoded = pngToRgba(item.pngBuffer);
    } catch (_) {
      return;
    }
    const b = winBounds();
    const previewUrl = `data:image/png;base64,${item.pngBuffer.toString('base64')}`;
    activeSnapshot = {
      width: decoded.width,
      height: decoded.height,
      layers: { full: decoded.data },
      encodedPreviews: { full: previewUrl },
    };
    if (typeof ctx.shell.setHudVisible === 'function') {
      ctx.shell.setHudVisible(false);
    }
    if (typeof ctx.shell.onModalEscape === 'function') {
      if (unsubModalEscape) unsubModalEscape();
      unsubModalEscape = ctx.shell.onModalEscape(() => closeSnipOverlay());
    }
    pendingOverlayPayload = {
      width: decoded.width,
      height: decoded.height,
      activeLayer: 'full',
      availableLayers: ['full'],
      previewUrl,
    };
    pane.setRect(b.x, b.y, b.width, b.height);
    pane.setVisible(true);
    ctx.ipc.send('snip:open', pendingOverlayPayload);
  });

  if (typeof ctx.registerAction === 'function') {
    ctx.registerAction({
      id: 'snip',
      label: 'Screenshot & Snip',
      onTrigger: () => openSnipOverlay().catch((e) => ctx.log('openSnipOverlay failed:', e.message)),
    });
  }

  if (typeof ctx.shell.onHostHotkey === 'function') {
    unsubHotkeys.push(
      ctx.shell.onHostHotkey('screenshot-snip:open', () =>
        openSnipOverlay().catch((e) => ctx.log('openSnipOverlay failed:', e.message))
      )
    );
    unsubHotkeys.push(
      ctx.shell.onHostHotkey('screenshot-snip:quick', () =>
        quickCapture(false).catch((e) => ctx.log('quickCapture failed:', e.message))
      )
    );
    unsubHotkeys.push(
      ctx.shell.onHostHotkey('screenshot-snip:full', () =>
        quickCapture(true).catch((e) => ctx.log('quickCapture failed:', e.message))
      )
    );
  }

  syncSteamWatcher();

  return {
    deactivate() {
      closeSnipOverlay();
      if (steamWatcher) {
        steamWatcher.stop();
        steamWatcher = null;
      }
      for (const off of unsubHotkeys) {
        try {
          off();
        } catch (_) {}
      }
      unsubHotkeys.length = 0;
      for (const sub of ipcSubs) {
        try {
          sub.dispose();
        } catch (_) {}
      }
      ipcSubs.length = 0;
      history = [];
    },
  };
}

module.exports = {
  activate,
  normalizeConfig,
  resolveSaveDir,
};
