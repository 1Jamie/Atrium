'use strict';

const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { EventEmitter } = require('events');
const PKG = require('../package.json');
const { ServoWindow, Anchor, ipcMain, resolveScreenCastPick } = require('@lotus-gui/core');
const {
  ensureConfigLayout,
  loadProfile,
  saveProfile,
  pluginsDir,
  resolveKeybinds,
  defaultKeybinds,
  resolveSettings,
  resetProfile,
  composeResourceRoot,
  mirrorPluginResource,
  removePluginResource,
} = require('./profile');
const {
  loadPlugins,
  unloadPlugins,
  collectPlugins,
  activatePlugin,
  deactivatePlugin,
  purgePluginRequireCache,
} = require('./plugin_manager');
const {
  analyzeSecurity,
  describePermission,
  diffPermissionEscalation,
  consentSignature,
  needsLaunchPrompt,
} = require('./plugin_permissions');
const {
  FIRST_PARTY_PLUGINS,
  fetchReleases,
  pickUpdateCandidate,
} = require('./plugin_registry');
const {
  stagePluginSource,
  commitStagedPlugin,
  removeInstalledPlugin,
} = require('./plugin_installer');
const { zIndexForLayer } = require('./layers');
const { createDockController } = require('./dock');
const { createGameOverlayController } = require('./game_overlays');
const { computeLayout } = require('./layout');
const { triggerOsk } = require('./osk');
const {
  resolveUpscaleConfig,
  writeProfileGame,
  labelForBadge,
  clampConfig,
} = require('./upscale');

/**
 * Start the Atrium shell: region-owned chrome, game pane, plugin host.
 */
async function startShell(cfg) {
  function packageRoot() {
    if (process.env.ATRIUM_ROOT) return path.resolve(process.env.ATRIUM_ROOT);
    const execDir = path.dirname(process.execPath);
    if (
      fs.existsSync(path.join(execDir, 'ui')) &&
      fs.existsSync(path.join(execDir, 'plugins'))
    ) {
      return execDir;
    }
    return path.join(__dirname, '..');
  }

  const atriumPackageRoot = packageRoot();
  // User plugins (Discord) load Atrium libs from this path. The launcher
  // exports it; node main.js does not.
  process.env.ATRIUM_ROOT = atriumPackageRoot;
  const bundledPluginsDir = path.join(atriumPackageRoot, 'plugins');
  const layout = ensureConfigLayout();
  const profile = loadProfile();
  let pluginList = collectPlugins(bundledPluginsDir, layout.pluginsDir);
  function refreshPluginList() {
    pluginList = collectPlugins(bundledPluginsDir, layout.pluginsDir);
    return pluginList;
  }
  const resourceRoot = composeResourceRoot(
    atriumPackageRoot,
    pluginList.map((p) => ({ id: p.id, dir: p.dir }))
  );

  const shellZ = zIndexForLayer('shell');
  // Stage surface sits under contribution content (drawer 300–699) and under
  // shell chrome (900+). Ghostty/Chat must paint above this backdrop.
  const stageZ = 280;
  const winW = cfg.width || 1280;
  const winH = cfg.height || 720;
    const initialLayout = computeLayout({
    _logicalWidth: winW,
    _logicalHeight: winH,
  });

  const gameLabel = cfg.gameLabel || 'game';

  const win = new ServoWindow({
    id: 'atrium-hud-window',
    root: resourceRoot,
    index: 'ui/status.html',
    width: winW,
    height: winH,
    title: `Atrium — ${gameLabel}`,
    wmClass: 'lotus-atrium',
    frameless: cfg.gameMode,
    transparent: !cfg.gameMode,
    visible: false,
    panes: [
      {
        id: 'main',
        url: 'lotus-resource://localhost/ui/status.html',
        x: initialLayout.regions.header.x,
        y: initialLayout.regions.header.y,
        width: initialLayout.regions.header.width,
        height: initialLayout.regions.header.height,
        zIndex: shellZ,
        visible: !!(cfg.startHudMode),
        anchor: Anchor.None,
        dockOrder: 0,
      },
    ],
    autoResizeMain: false,
  });

  const shellApi = new EventEmitter();
  shellApi.win = win;
  shellApi._packageRoot = atriumPackageRoot;
  shellApi._resourceRoot = resourceRoot;
  shellApi.mode = cfg.startHudMode ? 'overlay' : 'game';
  shellApi._plugins = new Map();
  shellApi._pluginStates = new Map();
  shellApi._pluginUpdates = new Map();
  shellApi._telemetrySubs = [];
  shellApi._gameActivitySubs = [];
  shellApi._syncGameActivityProbe = () => {
    const subs = shellApi._gameActivitySubs;
    const want = subs.length > 0;
    let minInterval = 250;
    for (const s of subs) {
      if (s.intervalMs > 0 && s.intervalMs < minInterval) {
        minInterval = s.intervalMs;
      }
    }
    try {
      if (typeof win.setGameActivityProbe === 'function') {
        win.setGameActivityProbe(want, minInterval);
      }
    } catch (e) {
      console.warn('[atrium] setGameActivityProbe failed:', e.message);
    }
  };
  shellApi._buttons = [];
  shellApi._claimedShortcuts = new Map(); // shortcut → pluginId
  shellApi._surfaceSize = null;
  shellApi.footerChrome = 0;
  /** Last input class: 'mouse' | 'keyboard'. Overlay is pointer/keyboard/touch. */
  shellApi.lastInputDevice = 'mouse';
  shellApi._navPane = null;
  shellApi._hotbarPane = null;
  shellApi._settingsPane = null;
  shellApi._settingsOpen = false;
  shellApi._settingsClosing = false;
  shellApi._hotbarPickerPane = null;
  shellApi._hotbarPickerOpen = false;
  let _settingsCloseTimer = null;
  let _capturingHotkey = false;
  shellApi._footerPane = null;
  shellApi._stagePane = null;
  shellApi._hotbarActions = []; // future pin registry
  shellApi._discordStatus = { inVc: false, screenSharing: false };
  shellApi._screencastActive = false;
  shellApi._gameOverlays = createGameOverlayController(shellApi);

  function pinShellChrome() {
    const L = computeLayout(win);
    const show = shellApi.mode !== 'game';
    try {
      const pane = shellApi._stagePane;
      if (pane) {
        const s = L.regions.stage;
        pane.setRect(s.x, s.y, s.width, s.height);
        pane.zIndex = stageZ;
        pane.setVisible(show);
      }
    } catch (e) {
      console.warn('[atrium] pin stage failed:', e.message);
    }
    try {
      const s = L.regions.header;
      win.pane.setRect(s.x, s.y, s.width, s.height);
      win.pane.zIndex = shellZ;
      win.pane.setVisible(show);
    } catch (e) {
      console.warn('[atrium] pin header failed:', e.message);
    }
    try {
      // Footer strip folded into the header — keep any legacy pane hidden.
      const pane = shellApi._footerPane;
      if (pane) pane.setVisible(false);
    } catch (e) {
      console.warn('[atrium] pin footer failed:', e.message);
    }
    try {
      const pane = shellApi._navPane;
      if (pane) {
        const n = L.regions.nav;
        pane.setRect(n.x, n.y, n.width, n.height);
        pane.zIndex = shellZ;
        pane.setVisible(show);
      }
    } catch (e) {
      console.warn('[atrium] pin nav failed:', e.message);
    }
    try {
      const pane = shellApi._hotbarPane;
      if (pane) {
        const h = L.regions.hotbar;
        const gearW = 36;
        pane.setRect(h.x - gearW, h.y, h.width + gearW, h.height);
        pane.zIndex = shellZ;
        pane.setVisible(show);
      }
    } catch (e) {
      console.warn('[atrium] pin hotbar failed:', e.message);
    }
    try {
      const pane = shellApi._settingsPane;
      if (pane) {
        pane.setRect(0, 0, L.bounds.width, L.bounds.height);
        pane.zIndex = 995;
        pane.setVisible(show && (shellApi._settingsOpen || shellApi._settingsClosing));
      }
    } catch (e) {
      console.warn('[atrium] pin settings failed:', e.message);
    }
    try {
      const pane = shellApi._hotbarPickerPane;
      if (pane) {
        pane.setRect(0, 0, L.bounds.width, L.bounds.height);
        pane.zIndex = 994;
        pane.setVisible(show && shellApi._hotbarPickerOpen);
      }
    } catch (e) {
      console.warn('[atrium] pin hotbar picker failed:', e.message);
    }
  }

  function pinShellBar() {
    pinShellChrome();
  }

  /** Recompute chrome + plugin panes for the current atrium resolution. */
  function refitOverlays(reason) {
    pinShellChrome();
    for (const { ctx } of shellApi._plugins.values()) {
      try {
        ctx._onWindowResized();
      } catch (e) {
        console.warn('[atrium] overlay refit failed:', e.message);
      }
    }
    if (shellApi._dock && typeof shellApi._dock.syncOverlays === 'function') {
      shellApi._dock.syncOverlays({ animate: false }).catch(() => {});
    }
    if (reason) {
      console.log(
        `[atrium] overlay refit (${reason}) → ${win._logicalWidth || '?'}x${win._logicalHeight || '?'}`
      );
    }
  }
  shellApi.refitOverlays = refitOverlays;
  shellApi.placeContributionPane = (slotKey, pane, w) => {
    if (shellApi._dock && typeof shellApi._dock.placeContributionPane === 'function') {
      shellApi._dock.placeContributionPane(slotKey, pane, w || win);
    }
  };
  shellApi.gameLabel = gameLabel;
  // SEA plugins cannot require('@lotus-gui/core'); expose NAPI for ScreenCast picker.
  shellApi.resolveScreenCastPick = (id, accepted) => {
    if (typeof resolveScreenCastPick !== 'function') {
      throw new Error('resolveScreenCastPick missing — rebuild @lotus-gui/core');
    }
    return resolveScreenCastPick(id, !!accepted);
  };

  function pluginCatalog() {
    return pluginList
      .map((p) => {
        const m = p.manifest || {};
        const sec = p.security || analyzeSecurity(m, { isBundled: !!p.bundled });
        const st = shellApi._pluginStates.get(p.id);
        const enabled = profile.plugins?.[p.id]?.enabled !== false;
        const status = st?.status || (shellApi._plugins.has(p.id) ? 'active' : enabled ? 'inactive' : 'disabled');
        return {
          id: p.id,
          name: m.name || m.title || p.id,
          version: m.version || '',
          enabled,
          bundled: !!p.bundled,
          userInstalled: !!p.userInstalled,
          repository: m.repository || null,
          permissions: Array.isArray(m.permissions) ? m.permissions : [],
          dataPolicy: m.data_policy || null,
          protectedPermissions: sec.protectedPermissions.map((id) => ({
            id,
            ...describePermission(id),
          })),
          airgapViolation: !!sec.airgapViolation,
          status,
          isolation: st?.isolation || shellApi._plugins.get(p.id)?.isolation || null,
          error: st?.error || null,
          updateAvailable: shellApi._pluginUpdates.get(p.id) || null,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  function availableFirstPartyPlugins() {
    const installedIds = new Set(pluginList.map((p) => p.id));
    return FIRST_PARTY_PLUGINS.filter((fp) => !installedIds.has(fp.id));
  }

  shellApi.getTheme = () => resolveSettings(profile).theme;
  let _lastEmittedTheme = null;

  function getBackdropBlurPreset(theme) {
    if (theme === 'theme4') {
      return { enabled: true, passes: 3, offset: 3.0, brightness: 0.84, noise: 0.014 };
    }
    if (theme === 'theme1') {
      return { enabled: true, passes: 2, offset: 1.5, brightness: 0.85, noise: 0.008 };
    }
    return null;
  }

  function pushThemeToAllPanes() {
    const theme = shellApi.getTheme();
    const blurCfg = getBackdropBlurPreset(theme);
    const chromePaneIds = [
      'main',
      'shell_stage',
      'shell_nav',
      'shell_hotbar',
      'shell_settings',
      'shell_hotbar_picker',
    ];
    if (typeof win.setPaneBackdropBlur === 'function') {
      for (const id of chromePaneIds) {
        try {
          win.setPaneBackdropBlur(id, blurCfg);
        } catch (_) {}
      }
    }
    if (theme !== _lastEmittedTheme) {
      _lastEmittedTheme = theme;
      shellApi.emit('theme', { theme });
    }
    if (typeof win.sendToPaneRenderer !== 'function') return;
    const payload = { theme };
    for (const id of chromePaneIds) {
      try {
        win.sendToPaneRenderer(id, 'atrium-theme', payload, true);
      } catch (_) {}
    }
    for (const { ctx } of shellApi._plugins.values()) {
      if (!ctx || typeof ctx._listPaneIds !== 'function') continue;
      for (const pid of ctx._listPaneIds()) {
        try {
          win.sendToPaneRenderer(pid, 'atrium-theme', payload, true);
        } catch (_) {}
      }
    }
  }

  shellApi.setDiscordStatus = (partial = {}) => {
    const prev = shellApi._discordStatus || { inVc: false, screenSharing: false };
    const next = {
      inVc: partial.inVc !== undefined ? !!partial.inVc : prev.inVc,
      screenSharing: partial.screenSharing !== undefined ? !!partial.screenSharing : prev.screenSharing,
    };
    if (next.inVc === prev.inVc && next.screenSharing === prev.screenSharing) return;
    shellApi._discordStatus = next;
    shellApi.emit('discord-status', {
      inVc: next.inVc,
      screenSharing: !!(shellApi._screencastActive || next.screenSharing),
    });
    pushShellChrome({ immediate: true });
  };

  shellApi.getDiscordStatus = () => ({
    inVc: !!(shellApi._discordStatus && shellApi._discordStatus.inVc),
    screenSharing: !!(
      shellApi._screencastActive ||
      (shellApi._discordStatus && shellApi._discordStatus.screenSharing)
    ),
  });

  shellApi.getPacing = () => resolveSettings(profile).pacing;

  shellApi.setPacing = (policy) => {
    const p = String(policy || 'auto').toLowerCase();
    const next = ['auto', 'vrr', 'fixed'].includes(p) ? p : 'auto';
    profile.settings = resolveSettings({
      settings: { ...resolveSettings(profile), pacing: next },
    });
    saveProfile(profile, { immediate: true });
    applySettingsToWindow({ fromBoot: false });
    pushSettingsState();
    pushShellChrome({ immediate: true });
    return next;
  };

  function pinnedHotbarIds() {
    if (!Array.isArray(profile.hotbar)) return [];
    return profile.hotbar.filter((id) => typeof id === 'string').slice(0, 5);
  }

  function pinnedHotbarActions() {
    const byId = new Map((shellApi._hotbarActions || []).map((a) => [a.id, a]));
    return pinnedHotbarIds()
      .map((id) => byId.get(id))
      .filter(Boolean);
  }

  function hotbarPickerPayload() {
    const pinned = pinnedHotbarIds();
    return {
      open: !!shellApi._hotbarPickerOpen,
      pinned,
      actions: (shellApi._hotbarActions || []).map((a) => ({
        id: a.id,
        pluginId: a.pluginId || a.id.split(':')[0] || '',
        label: a.label,
        icon: a.icon || null,
        badge: typeof a.badge === 'function' ? a.badge() : a.badge,
        pinned: pinned.includes(a.id),
      })),
    };
  }

  function pushHotbarPickerState() {
    if (!shellApi._hotbarPickerPane) return;
    try {
      if (typeof win.sendToPaneRenderer === 'function') {
        win.sendToPaneRenderer(
          'shell_hotbar_picker',
          'atrium-hotbar-picker-state',
          hotbarPickerPayload(),
          true
        );
      }
    } catch (_) {}
  }

  shellApi.openHotbarPicker = () => {
    shellApi._hotbarPickerOpen = true;
    if (shellApi.mode === 'game') shellApi.setMode('overlay');
    pinShellChrome();
    pushHotbarPickerState();
    pushShellChrome({ immediate: true });
  };

  shellApi.closeHotbarPicker = () => {
    if (!shellApi._hotbarPickerOpen) return;
    shellApi._hotbarPickerOpen = false;
    pinShellChrome();
    pushHotbarPickerState();
    pushShellChrome({ immediate: true });
  };

  function applySettingsToWindow(opts = {}) {
    const fromBoot = !!opts.fromBoot;
    const s = resolveSettings(profile);
    profile.settings = s;
    const inputCfg = {};
    if (!fromBoot || process.env.ATRIUM_EVDEV_TOUCH === undefined) {
      inputCfg.touchNative = s.touchNative;
    }
    if (!fromBoot || process.env.ATRIUM_TOUCH_POINTER_DEBOUNCE_MS === undefined) {
      inputCfg.touchDebounceMs = s.touchDebounceMs;
    }
    if (!fromBoot || process.env.ATRIUM_TOUCH_ROTATION === undefined) {
      inputCfg.touchRotation = s.touchRotation;
    }
    if (!fromBoot || process.env.ATRIUM_EVDEV_MOUSE === undefined) {
      inputCfg.evdevMouse = s.evdevMouse;
    }
    if (!fromBoot || process.env.ATRIUM_MOUSE_SENSITIVITY === undefined) {
      inputCfg.mouseSensitivity = s.mouseSensitivity;
    }
    if (Object.keys(inputCfg).length > 0 && typeof win.setAtriumInputConfig === 'function') {
      try {
        win.setAtriumInputConfig(inputCfg);
      } catch (e) {
        console.warn('[atrium] setAtriumInputConfig failed:', e.message);
      }
    }
    if ((!fromBoot || process.env.ATRIUM_PACING === undefined) && typeof win.setPacingPolicy === 'function') {
      try {
        win.setPacingPolicy(s.pacing);
      } catch (e) {
        console.warn('[atrium] setPacingPolicy failed:', e.message);
      }
    }
  }

  function settingsPayload() {
    return {
      open: !!shellApi._settingsOpen,
      version: String(PKG.version || '0.5.0-rc.0'),
      repoUrl: 'https://github.com/1Jamie/Atrium',
      settings: resolveSettings(profile),
      keybinds: resolveKeybinds(profile),
      defaultKeybinds: defaultKeybinds(),
      plugins: pluginCatalog(),
      availableFirstParty: availableFirstPartyPlugins(),
      launchPrompt: launchConsentPrompt,
      envLocked: {
        touchNative: process.env.ATRIUM_EVDEV_TOUCH !== undefined,
        pacing: process.env.ATRIUM_PACING !== undefined,
      },
    };
  }

  function sendToSettings(channel, payload) {
    if (!shellApi._settingsPane) return;
    try {
      if (typeof win.sendToPaneRenderer === 'function') {
        win.sendToPaneRenderer('shell_settings', channel, payload, true);
      }
    } catch (_) {}
  }

  function pushSettingsState() {
    sendToSettings('atrium-settings-state', settingsPayload());
  }

  function buildConsentPayload(manifest, security, extra = {}) {
    const dp = manifest.data_policy || {};
    return {
      id: manifest.id,
      name: manifest.name || manifest.title || manifest.id,
      version: manifest.version || '',
      sourceRepo: extra.sourceRepo || manifest.repository || null,
      isUpdate: !!extra.isUpdate,
      pendingToken: extra.pendingToken || null,
      pluginId: extra.pluginId || null,
      queueIndex: extra.queueIndex || 0,
      queueTotal: extra.queueTotal || 0,
      protectedPermissions: security.protectedPermissions.map((id) => ({
        id,
        ...describePermission(id),
      })),
      standardPermissions: security.standardPermissions.map((id) => ({
        id,
        ...describePermission(id),
      })),
      dataPolicy: dp,
      airgapViolation: !!security.airgapViolation,
      warnings: security.warnings || [],
    };
  }

  function finishSettingsClose() {
    if (_settingsCloseTimer) {
      clearTimeout(_settingsCloseTimer);
      _settingsCloseTimer = null;
    }
    shellApi._settingsClosing = false;
    pinShellChrome();
  }

  shellApi.openSettings = () => {
    if (_settingsCloseTimer) {
      clearTimeout(_settingsCloseTimer);
      _settingsCloseTimer = null;
    }
    shellApi._settingsClosing = false;
    shellApi._settingsOpen = true;
    if (shellApi.mode === 'game') {
      shellApi.setMode('overlay');
    }
    pinShellChrome();
    pushSettingsState();
    pushShellChrome({ immediate: true });
  };

  shellApi.closeSettings = (opts = {}) => {
    if (!shellApi._settingsOpen && !shellApi._settingsClosing) return;
    shellApi._settingsOpen = false;
    if (_capturingHotkey) {
      _capturingHotkey = false;
      installHostHotkeys();
    }
    if (opts.immediate) {
      finishSettingsClose();
      pushShellChrome({ immediate: true });
      return;
    }
    shellApi._settingsClosing = true;
    pushSettingsState();
    pushShellChrome({ immediate: true });
    if (_settingsCloseTimer) clearTimeout(_settingsCloseTimer);
    _settingsCloseTimer = setTimeout(finishSettingsClose, 260);
  };

  shellApi.toggleSettings = () => {
    if (shellApi._settingsOpen) shellApi.closeSettings();
    else shellApi.openSettings();
  };

  const upscaleResolved = resolveUpscaleConfig({
    profile,
    gameLabel,
    cli: {
      upscale: cfg.upscale,
      sharpen: cfg.sharpen,
      sgsrThreshold: cfg.sgsrThreshold,
      sgsrSharpness: cfg.sgsrSharpness,
      sgsrEdgeDirection: cfg.sgsrEdgeDirection,
      rcasSharpness: cfg.rcasSharpness,
      anime4kMode: cfg.anime4kMode,
      anime4kTier: cfg.anime4kTier,
      anime4kPlusA: cfg.anime4kPlusA,
    },
  });
  shellApi._upscale = upscaleResolved.config;
  shellApi._upscaleSource = upscaleResolved.source;

  shellApi.getUpscale = () => ({ ...shellApi._upscale });
  shellApi.upscaleBadge = () => labelForBadge(shellApi._upscale);
  shellApi.applyUpscale = (partial = {}, opts = {}) => {
    const next = clampConfig({ ...shellApi._upscale, ...partial });
    shellApi._upscale = next;
    try {
      if (typeof win.setHostUpscale !== 'function') {
        console.warn('[atrium] setHostUpscale missing on window — GL upscaler not updated');
      } else {
        win.setHostUpscale(next);
      }
    } catch (e) {
      console.warn('[atrium] setHostUpscale failed:', e.message);
    }
    if (opts.persist !== false) {
      writeProfileGame(profile, gameLabel, next);
      saveProfile(profile);
    }
    shellApi.emit('upscale-changed', next);
    pushShellChrome({ immediate: true });
    return next;
  };

  let _chromePushTimer = null;
  let _oskActive = false;
  let _lastClock = '';

  function formatClock() {
    return new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  function pushShellChromeNow() {
    _chromePushTimer = null;
    const nowClock = formatClock();
    _lastClock = nowClock;
    const surf = shellApi._surfaceSize || {};
    const stats = shellApi._lastStats || {};
    const hostW = win._logicalWidth || cfg.width || null;
    const hostH = win._logicalHeight || cfg.height || null;
    const active =
      dock.activeSlotIndex >= 0 ? dock.slots[dock.activeSlotIndex] : null;
    const accent =
      typeof dock.accentForSlot === 'function'
        ? dock.accentForSlot(active)
        : 'perf';
    const payload = {
      mode: shellApi.mode,
      fullscreen: !!cfg.fullscreen,
      game: gameLabel,
      accent,
      theme: shellApi.getTheme(),
      dock: dock.chromeSlots(),
      nav: dock.navChrome(),
      hotbar: {
        slots: pinnedHotbarActions().map((a) => ({
          id: a.id,
          label: a.label,
          icon: a.icon || null,
          badge: typeof a.badge === 'function' ? a.badge() : a.badge,
        })),
      },
      activeSlotIndex: dock.activeSlotIndex,
      inputDevice: shellApi.lastInputDevice || 'mouse',
      status: {
        width: stats.width || surf.w || cfg.gameWidth || null,
        height: stats.height || surf.h || cfg.gameHeight || null,
        hostWidth: hostW,
        hostHeight: hostH,
        refreshHz: stats.refresh_hz || cfg.refreshHz || null,
        pacing: stats.pacing_policy || null,
        upscale: labelForBadge(shellApi._upscale),
        upscaleMode: shellApi._upscale.mode,
        tabLabel: active ? (active.headerLabel || active.label) : null,
        chatConnected:
          accent === 'chat' &&
          !!active &&
          String(active.pluginId || '').includes('discord') &&
          String(active.localId || '') === 'app',
        discordInVc: !!(shellApi._discordStatus && shellApi._discordStatus.inVc),
        discordScreenSharing: !!(
          shellApi._screencastActive ||
          (shellApi._discordStatus && shellApi._discordStatus.screenSharing)
        ),
        oskActive: !!_oskActive,
        settingsOpen: !!shellApi._settingsOpen,
        clock: nowClock,
      },
      buttons: shellApi._buttons.map((b) => ({
        id: b.id,
        label: b.label,
        shortcut: b.shortcut || null,
        pluginId: b.pluginId || null,
        action: b.action || null,
      })),
    };
    // Lotus pane WS (msgpack) — not evaluate_javascript.
    try {
      if (typeof win.sendToPaneRenderer === 'function') {
        win.sendToPaneRenderer('main', 'atrium-shell-chrome', payload, true);
        if (shellApi._stagePane) {
          win.sendToPaneRenderer('shell_stage', 'atrium-shell-chrome', payload, true);
        }
        if (shellApi._navPane) {
          win.sendToPaneRenderer('shell_nav', 'atrium-shell-chrome', payload, true);
        }
        if (shellApi._hotbarPane) {
          win.sendToPaneRenderer('shell_hotbar', 'atrium-shell-chrome', payload, true);
        }
        if (shellApi._settingsPane && shellApi._settingsOpen) {
          pushSettingsState();
        }
        if (shellApi._hotbarPickerPane && shellApi._hotbarPickerOpen) {
          pushHotbarPickerState();
        }
        // Active contribution (Scaling/Perf) — accent + host dims for pipeline.
        if (active && active.contentKind === 'servo') {
          const entry = shellApi._plugins.get(active.pluginId);
          const pane = entry && entry.ctx.getPane(active.localId);
          const paneId = pane && (pane.id || pane.paneId);
          if (paneId) {
            win.sendToPaneRenderer(paneId, 'atrium-shell-chrome', payload, true);
          }
        }
      } else if (typeof win.sendToRenderer === 'function') {
        win.sendToRenderer('atrium-shell-chrome', payload, true);
      }
    } catch (_) {}
  }

  /** Coalesce dock/status/footer chrome pushes (tab swap + mode flip). */
  function pushShellChrome(opts = {}) {
    if (opts.immediate) {
      if (_chromePushTimer) {
        clearTimeout(_chromePushTimer);
        _chromePushTimer = null;
      }
      pushShellChromeNow();
      return;
    }
    if (_chromePushTimer) return;
    _chromePushTimer = setTimeout(pushShellChromeNow, 32);
  }
  shellApi.pushShellChrome = pushShellChrome;

  const _clockTick = setInterval(() => {
    if (shellApi.mode === 'game') return;
    if (formatClock() !== _lastClock) pushShellChrome();
  }, 15000);
  if (typeof _clockTick.unref === 'function') _clockTick.unref();

  const dock = createDockController(shellApi, { pushChrome: pushShellChrome });
  shellApi.addDockSlot = (s) => dock.addDockSlot(s);
  shellApi.updateDockSlot = (key, partial) => dock.updateSlot(key, partial);
  shellApi.setOverlayRestSize = (pluginId, localId, size) => {
    if (shellApi._gameOverlays && typeof shellApi._gameOverlays.setRestSize === 'function') {
      shellApi._gameOverlays.setRestSize(pluginId, localId, size || {});
    }
  };
  shellApi.registerHotbarAction = (action) => {
    if (!action || !action.id) throw new Error('registerHotbarAction: missing id');
    const list = shellApi._hotbarActions;
    const existing = list.findIndex((a) => a.id === action.id);
    if (existing >= 0) list.splice(existing, 1, action);
    else list.push(action);
    pushShellChrome();
    return {
      dispose() {
        const i = list.findIndex((a) => a.id === action.id);
        if (i >= 0) list.splice(i, 1);
        pushShellChrome();
      },
    };
  };
  shellApi.removeDockSlot = (key) => dock.removeDockSlot(key);
  shellApi.selectDockSlot = (key) => dock.selectDockSlot(key);
  shellApi.toggleDockSlot = (key) => dock.toggleDockSlot(key);
  shellApi.cycleDock = (delta) => dock.cycleDock(delta);
  shellApi.focusActiveSlot = () => dock.focusActiveSlot();
  shellApi.getDockSlot = (key) => dock.getSlot(key);
  shellApi.dispatchAction = (a) => dock.dispatchAction(a);
  shellApi._dock = dock;

  shellApi.dropPluginButtons = (pluginId) => {
    shellApi._buttons = (shellApi._buttons || []).filter((b) => {
      if (b.pluginId !== pluginId) return true;
      if (b.shortcut && shellApi._claimedShortcuts.get(b.shortcut) === pluginId) {
        shellApi._claimedShortcuts.delete(b.shortcut);
      }
      return false;
    });
    shellApi._hotbarActions = (shellApi._hotbarActions || []).filter((a) => {
      return !(typeof a.id === 'string' && a.id.startsWith(`${pluginId}:`));
    });
  };

  shellApi.registerButton = (btn) => {
    const id = btn.id || `btn-${shellApi._buttons.length}`;
    const shortcut = btn.shortcut || null;
    if (shortcut) {
      if (shellApi._claimedShortcuts.has(shortcut)) {
        console.warn(
          `[atrium] shortcut ${shortcut} already claimed by ${shellApi._claimedShortcuts.get(shortcut)}; ignoring ${btn.pluginId || 'shell'}`
        );
      } else {
        shellApi._claimedShortcuts.set(shortcut, btn.pluginId || 'shell');
      }
    }
    shellApi._buttons.push({ ...btn, id });
    pushShellChrome();
  };

  function applyOsk(active) {
    _oskActive = !!active;
    try {
      if (typeof win.setOskActive === 'function') win.setOskActive(_oskActive);
    } catch (e) {
      console.warn('[atrium] osk window state failed:', e.message);
    }
  }

  // Header keyboard button. Gamescope + a steam binary opens Steam's keyboard.
  // Anywhere else this is a no-op.
  shellApi.toggleOsk = () => {
    try {
      const result = triggerOsk();
      applyOsk(!!(result && result.active));
    } catch (e) {
      console.warn('[atrium] osk trigger failed:', e.message);
      applyOsk(false);
    }
    pushShellChrome({ immediate: true });
  };
  shellApi.on('osk-toggle', () => {
    shellApi.toggleOsk();
  });

  shellApi.setMode = (mode) => {
    const next = mode === 'edit' ? 'edit' : mode === 'overlay' ? 'overlay' : 'game';
    const changed = next !== shellApi.mode;
    const prev = shellApi.mode;
    shellApi.mode = next;
    if (next === 'game') {
      shellApi._settingsOpen = false;
      shellApi._settingsClosing = false;
      shellApi._hotbarPickerOpen = false;
      if (_settingsCloseTimer) {
        clearTimeout(_settingsCloseTimer);
        _settingsCloseTimer = null;
      }
      _capturingHotkey = false;
      applyOsk(false);
    }
    // Always sync rust game_mode. The pad watcher is read-only (Start+Select
    // chord only) and must not be left thinking the overlay still owns input.
    try {
      if (next === 'game') {
        win.setPadKeyForwardPane(null);
        if (typeof win.setPadSpatialFocusPane === 'function') {
          win.setPadSpatialFocusPane(null);
        }
      }
    } catch (_) {}
    win.setGameMode(next === 'game');
    if (!changed) return;
    // Shell chrome is overlay-only — hide completely in game so HUD owns the glass.
    try {
      pinShellChrome();
    } catch (_) {}
    // Re-arm hotkeys: only F12 (toggle-mode) steals keys while the game has focus.
    installHostHotkeys();
    const animateOverlays = prev === 'game' || next === 'game';
    if (next === 'game') {
      dock.hideAllDockSurfaces().catch(() => {});
    }
    for (const { ctx } of shellApi._plugins.values()) {
      ctx._applyShellMode(next);
    }
    if (next === 'game') {
      dock.syncOverlays({ animate: animateOverlays }).catch(() => {});
    } else if (dock.slots.length && dock.activeSlotIndex < 0) {
      dock.cycleDock(1).catch(() => {});
    } else {
      dock.focusActiveSlot({ animateOverlays }).catch(() => {});
    }
    shellApi.emit('mode-changed', next);
    pushShellChrome();
    profile.mode = next;
    saveProfile(profile);
  };

  shellApi._togglePluginPane = (pluginId, localId) => {
    const slotKey = `${pluginId}:${localId}`;
    if (dock.getSlot(slotKey)) {
      dock.toggleDockSlot(slotKey);
      return;
    }
    const entry = shellApi._plugins.get(pluginId);
    if (!entry) return;
    if (shellApi.mode === 'game') {
      shellApi.setMode('overlay');
    }
    if (typeof entry.ctx._onTogglePane === 'function') {
      try {
        entry.ctx._onTogglePane(localId);
      } catch (e) {
        console.warn(`[atrium] ${pluginId} _onTogglePane failed:`, e.message);
      }
      return;
    }
    const handle = entry.ctx.getPane(localId);
    if (!handle) return;
    handle.toggleVisibility();
  };

  // Unified in-process toast bus. Surfaces/plugins call notify(); the
  // notifications plugin renders. No system D-Bus — atrium-local only.
  let _notifySeq = 1;
  shellApi.notify = (opts = {}) => {
    const id = opts.id || _notifySeq++;
    const payload = {
      id,
      title: String(opts.title || opts.summary || ''),
      body: String(opts.body || ''),
      icon: opts.icon || null,
      urgency: opts.urgency || 'normal', // low | normal | critical
      timeoutMs:
        opts.timeoutMs != null
          ? Number(opts.timeoutMs)
          : opts.urgency === 'critical'
            ? 8000
            : 4500,
      source: opts.source || null,
      actions: Array.isArray(opts.actions) ? opts.actions : [],
      at: Date.now(),
    };
    shellApi.emit('notify', payload);
    return id;
  };

  function toggleFullscreen() {
    // Nested Steam Game Mode already owns the full output — no windowed toggle.
    if (cfg.gameMode) return;
    cfg._fullscreenOn = !cfg._fullscreenOn;
    try {
      win.setFullscreen(!!cfg._fullscreenOn);
    } catch (e) {
      console.warn('[atrium] fullscreen toggle failed:', e.message);
    }
    pushShellChrome();
  }

  function handleHostHotkey(id) {
    if (_capturingHotkey) return;
    if (id === 'toggle-mode') {
      shellApi.dispatchAction({ action: 'ToggleOverlay' });
      return;
    }
    if (id === 'toggle-fullscreen') {
      toggleFullscreen();
      return;
    }
    if (id === 'dock-prev') {
      shellApi.dispatchAction({ action: 'TabPrev' });
      return;
    }
    if (id === 'dock-next') {
      shellApi.dispatchAction({ action: 'TabNext' });
      return;
    }
    if (id === 'dock-back') {
      if (shellApi._settingsOpen) {
        shellApi.closeSettings();
        return;
      }
      if (shellApi._hotbarPickerOpen) {
        shellApi.closeHotbarPicker();
        return;
      }
      shellApi.dispatchAction({ action: 'Back' });
      return;
    }
    if (typeof id === 'string' && id.endsWith(':toggle')) {
      const pluginId = id.slice(0, -':toggle'.length);
      const appKey = `${pluginId}:app`;
      const mainKey = `${pluginId}:main`;
      const tabKey = `${pluginId}:tab`;
      if (shellApi.getDockSlot(appKey)) shellApi.toggleDockSlot(appKey);
      else if (shellApi.getDockSlot(tabKey)) shellApi.toggleDockSlot(tabKey);
      else if (shellApi.getDockSlot(mainKey)) shellApi.toggleDockSlot(mainKey);
      else shellApi._togglePluginPane(pluginId, 'app');
    }
  }

  function installHostHotkeys() {
    const binds = resolveKeybinds(profile);
    const gameInput = shellApi.mode === 'game';
    try {
      win.clearHostHotkeys();
    } catch (_) {}
    if (_capturingHotkey) return;
    // Dock chrome stays on F-keys / Escape (see defaultKeybinds) — never KeyQ/KeyE.
    const overlayBinds = {
      ...binds,
      'dock-prev': binds['dock-prev'] || { key: 'F7' },
      'dock-next': binds['dock-next'] || { key: 'F8' },
      'dock-back': binds['dock-back'] || { key: 'Escape' },
    };
    for (const [id, spec] of Object.entries(overlayBinds)) {
      if (!spec || !spec.key) continue;
      if (cfg.gameMode && id === 'toggle-fullscreen') continue;
      // Game input: only F12 (toggle-mode) may consume keys.
      if (gameInput && id !== 'toggle-mode') continue;
      try {
        win.registerHostHotkey({
          id,
          key: spec.key,
          modifiers: spec.modifiers || {},
        });
      } catch (e) {
        console.warn(`[atrium] registerHostHotkey ${id} failed:`, e.message);
      }
    }
  }

  // Built-in mode control (dock slots come from plugins).
  shellApi.registerButton({
    id: 'mode',
    label: 'Game · F12',
    shortcut: 'F12',
    pluginId: 'shell',
    onClick: () => handleHostHotkey('toggle-mode'),
  });
  if (!cfg.gameMode) {
    shellApi.registerButton({
      id: 'fullscreen',
      label: 'Full · F11',
      shortcut: 'F11',
      pluginId: 'shell',
      onClick: () => handleHostHotkey('toggle-fullscreen'),
    });
  }

  win.once('ready-to-show', async () => {
    win.show();
    const L0 = computeLayout(win);
    try {
      const s = L0.regions.stage;
      shellApi._stagePane = win.createPane('shell_stage', {
        url: 'lotus-resource://localhost/ui/stage.html',
        x: s.x,
        y: s.y,
        width: s.width,
        height: s.height,
        zIndex: stageZ,
        visible: shellApi.mode !== 'game',
        anchor: Anchor.None,
        pointerPassthrough: true,
      });
    } catch (e) {
      console.warn('[atrium] shell_stage pane failed:', e.message);
    }
    shellApi._footerPane = null;
    try {
      const n = L0.regions.nav;
      shellApi._navPane = win.createPane('shell_nav', {
        url: 'lotus-resource://localhost/ui/nav.html',
        x: n.x,
        y: n.y,
        width: n.width,
        height: n.height,
        zIndex: shellZ,
        visible: shellApi.mode !== 'game',
        anchor: Anchor.None,
        pointerPassthrough: false,
      });
    } catch (e) {
      console.warn('[atrium] shell_nav pane failed:', e.message);
    }
    try {
      shellApi._settingsPane = win.createPane('shell_settings', {
        url: 'lotus-resource://localhost/ui/settings.html',
        x: 0,
        y: 0,
        width: L0.bounds.width,
        height: L0.bounds.height,
        zIndex: 995,
        visible: false,
        anchor: Anchor.None,
        pointerPassthrough: false,
      });
    } catch (e) {
      console.warn('[atrium] shell_settings pane failed:', e.message);
    }
    try {
      shellApi._hotbarPickerPane = win.createPane('shell_hotbar_picker', {
        url: 'lotus-resource://localhost/ui/hotbar_picker.html',
        x: 0,
        y: 0,
        width: L0.bounds.width,
        height: L0.bounds.height,
        zIndex: 994,
        visible: false,
        anchor: Anchor.None,
        pointerPassthrough: false,
      });
    } catch (e) {
      console.warn('[atrium] shell_hotbar_picker pane failed:', e.message);
    }
    try {
      const h = L0.regions.hotbar;
      const gearW = 36;
      shellApi._hotbarPane = win.createPane('shell_hotbar', {
        url: 'lotus-resource://localhost/ui/hotbar.html',
        x: h.x - gearW,
        y: h.y,
        width: h.width + gearW,
        height: h.height,
        zIndex: shellZ,
        visible: shellApi.mode !== 'game',
        anchor: Anchor.None,
        pointerPassthrough: false,
      });
    } catch (e) {
      console.warn('[atrium] shell_hotbar pane failed:', e.message);
    }
    pinShellChrome();
    if (!cfg.sizeExplicit) {
      const w = win._logicalWidth || cfg.width;
      const h = win._logicalHeight || cfg.height;
      if (w > 0 && h > 0 && (w !== cfg.gameWidth || h !== cfg.gameHeight)) {
        cfg.gameWidth = w;
        cfg.gameHeight = h;
        process.env.ATRIUM_GAME_WIDTH = String(w);
        process.env.ATRIUM_GAME_HEIGHT = String(h);
        console.log(`[lotus-atrium] absorbed host size ${w}x${h}`);
        pinShellBar();
    pushThemeToAllPanes();
      }
    }
    if (cfg.fullscreen) {
      try {
        win.setFullscreen(true);
        cfg._fullscreenOn = true;
      } catch (e) {
        console.warn('[lotus-atrium] fullscreen failed:', e.message);
      }
    }

    // Host hotkeys may register before nest is ready (EC3).
    installHostHotkeys();
    applySettingsToWindow({ fromBoot: true });

    // Shell owns the game pane — must be first external pane (primary).
    // createExternalAppPane + setGameMode share the winit FIFO (EC4).
    win.createExternalAppPane('game_surface', {
      command: cfg.command,
      args: cfg.args,
      anchor: Anchor.Fill,
      zIndex: 0,
      visible: true,
    });
    // Re-pin after game docks in — layout churn can stretch main.
    pinShellBar();
    pushThemeToAllPanes();

    win.setGameMode(shellApi.mode === 'game');

    // Fan-out nest:hotkey + telemetry (+ surface-size refits).
    // Wire IPC before loading plugins so plugin telemetry/stats and hotkeys are active on startup.
    wireWindowIpc(win, shellApi, {
      refitOverlays,
      cfg,
      onHostHotkey: handleHostHotkey,
    });

    const disabled = new Set();
    shellApi._sessionDisabled = disabled;
    if (!cfg.discord) disabled.add('discord-sidecar');

    if (process.env.ATRIUM_NO_PLUGINS === '1') {
      console.log('[atrium] ATRIUM_NO_PLUGINS=1 — skipping all plugins (leak A/B)');
    } else {
      // ATRIUM_ONLY_PLUGIN=id — leak A/B: load just that plugin (comma-separated OK).
      const only = (process.env.ATRIUM_ONLY_PLUGIN || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (only.length) {
        for (const id of [
          'discord-sidecar',
          'notifications',
          'perf-hud',
          'scaling-sharpening',
          'static-crosshair',
          'atrium-buddy',
        ]) {
          if (!only.includes(id)) disabled.add(id);
        }
        console.log(`[atrium] ATRIUM_ONLY_PLUGIN=${only.join(',')} — disabled=${[...disabled].join(',')}`);
      }
      await loadPlugins({
        pluginsDir: layout.pluginsDir,
        bundledDir: bundledPluginsDir,
        win,
        shell: shellApi,
        profile,
        Anchor,
        disabled,
      });
    }
    pinShellBar();
    pushThemeToAllPanes();

    // Apply resolved upscaler (CLI/env > per-game profile > default). Shaders lazy-link.
    console.log(
      `[atrium] upscale ${shellApi._upscale.mode}` +
        (shellApi._upscale.sharpenRcas ? '+rcas' : '') +
        `  (source=${shellApi._upscaleSource})`
    );
    shellApi.applyUpscale(shellApi._upscale, { persist: false });

    setTimeout(() => {
      pinShellBar();
      pushThemeToAllPanes();
      pushShellChrome();
      triggerLaunchConsentCheck();
    }, 350);
  });

  const onHostResize = (payload) => {
    if (payload && payload.logicalWidth && payload.logicalHeight) {
      win._logicalWidth = payload.logicalWidth;
      win._logicalHeight = payload.logicalHeight;
    } else if (payload && payload.width && payload.height) {
      const scale = win._scaleFactor || 1;
      win._logicalWidth = Math.round(payload.width / scale);
      win._logicalHeight = Math.round(payload.height / scale);
    }
    refitOverlays('host-resize');
  };
  win.on('resized', onHostResize);
  win.on('resize', onHostResize);

  let _shuttingDown = false;
  let _shutdownExitTimer = null;
  const requestGracefulClose = (signalName) => {
    if (_shuttingDown) {
      process.exit(0);
    }
    _shuttingDown = true;
    console.log(`[atrium] received ${signalName}; shutting down window & nested children`);
    try {
      if (typeof win.close === 'function') win.close();
    } catch (_) {}
    _shutdownExitTimer = setTimeout(() => process.exit(0), 1500);
    _shutdownExitTimer.unref?.();
  };
  process.on('SIGINT', () => requestGracefulClose('SIGINT'));
  process.on('SIGTERM', () => requestGracefulClose('SIGTERM'));

  win.on('closed', () => {
    _shuttingDown = true;
    saveProfile(profile, { immediate: true });
    unloadPlugins(shellApi).catch(() => {});
    setTimeout(() => process.exit(0), 600);
  });

  // Lotus ipcMain emits (payload, clientId) — NOT Electron's (event, payload).
  ipcMain.on('set-game-mode', (gameMode) => {
    shellApi.setMode(gameMode ? 'game' : 'overlay');
  });
  ipcMain.on('set-fullscreen', (enabled) => {
    win.setFullscreen(!!enabled);
    cfg._fullscreenOn = !!enabled;
    pushShellChrome();
  });
  let pluginToggleChain = Promise.resolve();
  const pendingInstalls = new Map();
  let nextPendingId = 1;
  let launchConsentPrompt = null;
  let launchConsentQueue = [];
  let launchConsentTotal = 0;
  let launchConsentReturnToGame = false;

  function triggerLaunchConsentCheck() {
    const undecided = [];
    for (const rec of pluginList) {
      const st = shellApi._pluginStates.get(rec.id);
      if (!st || st.status !== 'pending-consent') continue;
      if (!needsLaunchPrompt(rec.manifest, profile.plugins?.[rec.id], { isBundled: !!rec.bundled })) {
        continue;
      }
      const sec = st.security || analyzeSecurity(rec.manifest, { isBundled: !!rec.bundled });
      undecided.push({
        id: rec.id,
        name: rec.manifest.name || rec.manifest.title || rec.id,
        version: rec.manifest.version || '',
        protectedPermissions: sec.protectedPermissions.map((id) => ({
          id,
          ...describePermission(id),
        })),
        airgapViolation: !!sec.airgapViolation,
      });
    }
    if (!undecided.length) return;
    launchConsentReturnToGame = shellApi.mode === 'game';
    launchConsentPrompt = { plugins: undecided };
    shellApi.openSettings();
  }

  function advanceLaunchConsentQueue() {
    while (launchConsentQueue.length > 0) {
      const nextId = launchConsentQueue.shift();
      const rec = pluginList.find((p) => p.id === nextId);
      if (!rec) continue;
      const sec = rec.security || analyzeSecurity(rec.manifest, { isBundled: !!rec.bundled });
      sendToSettings(
        'atrium-plugin-consent-required',
        buildConsentPayload(rec.manifest, sec, {
          pluginId: nextId,
          queueIndex: launchConsentTotal - launchConsentQueue.length,
          queueTotal: launchConsentTotal,
        })
      );
      return;
    }
    if (launchConsentTotal > 0) {
      launchConsentTotal = 0;
      if (launchConsentReturnToGame) {
        launchConsentReturnToGame = false;
        shellApi.closeSettings();
        shellApi.setMode('game');
      }
    }
  }

  ipcMain.on('atrium-launch-consent-action', (payload) => {
    const action = payload && payload.action;
    if (!launchConsentPrompt || !Array.isArray(launchConsentPrompt.plugins)) return;
    const items = launchConsentPrompt.plugins;
    launchConsentPrompt = null;

    if (action === 'review') {
      launchConsentQueue = items.map((p) => p.id);
      launchConsentTotal = launchConsentQueue.length;
      pushSettingsState();
      advanceLaunchConsentQueue();
      return;
    }

    // Dismiss ("Not Now") — record signature so we don't nag on every launch
    for (const item of items) {
      const rec = pluginList.find((p) => p.id === item.id);
      if (!rec) continue;
      if (!profile.plugins[item.id]) {
        profile.plugins[item.id] = { enabled: true, storage: {} };
      }
      profile.plugins[item.id].consentDismissedSignature = consentSignature(rec.manifest);
    }
    saveProfile(profile, { immediate: true });
    pushSettingsState();
    shellApi.closeSettings();
    if (launchConsentReturnToGame) {
      launchConsentReturnToGame = false;
      shellApi.setMode('game');
    }
  });

  async function finalizeAndActivatePlugin(staged, { grantedPermissions, airgapAcknowledged, isUpdate }) {
    if (isUpdate && shellApi._plugins.has(staged.id)) {
      await deactivatePlugin(shellApi, staged.id);
    }
    const prevRec = pluginList.find((p) => p.id === staged.id);
    const dest = commitStagedPlugin(staged, {
      pluginsDir: layout.pluginsDir,
      profile,
      grantedPermissions,
      airgapAcknowledged,
    });
    saveProfile(profile, { immediate: true });
    mirrorPluginResource(staged.id, dest);
    if (prevRec) purgePluginRequireCache(prevRec.dir);
    purgePluginRequireCache(dest);
    refreshPluginList();
    shellApi._pluginUpdates.delete(staged.id);
    const nextRec = pluginList.find((p) => p.id === staged.id);
    if (nextRec) {
      await activatePlugin(nextRec, {
        win,
        shell: shellApi,
        profile,
        Anchor,
        disabled: shellApi._sessionDisabled || new Set(),
      });
    }
    if (shellApi._dock && typeof shellApi._dock.focusActiveSlot === 'function') {
      await shellApi._dock.focusActiveSlot({ animateOverlays: false });
    }
    pushThemeToAllPanes();
    pushSettingsState();
    pushShellChrome({ immediate: true });
  }

  ipcMain.on('atrium-plugin-enabled', (payload) => {
    const id = payload && payload.id;
    if (typeof id !== 'string' || !/^[a-z0-9-]+$/.test(id)) return;
    const rec = pluginList.find((p) => p.id === id);
    if (!rec) return;
    const enabled = !!payload.enabled;
    pluginToggleChain = pluginToggleChain
      .then(async () => {
        if (!profile.plugins[id]) profile.plugins[id] = { enabled: true, storage: {} };
        profile.plugins[id].enabled = enabled;
        saveProfile(profile, { immediate: true });
        if (enabled) {
          await activatePlugin(rec, {
            win,
            shell: shellApi,
            profile,
            Anchor,
            disabled: shellApi._sessionDisabled || new Set(),
          });
          const st = shellApi._pluginStates.get(id);
          if (st && st.status === 'pending-consent') {
            sendToSettings(
              'atrium-plugin-consent-required',
              buildConsentPayload(rec.manifest, st.security, { pluginId: id })
            );
          }
        } else {
          await deactivatePlugin(shellApi, id);
        }
        if (shellApi._dock && typeof shellApi._dock.focusActiveSlot === 'function') {
          await shellApi._dock.focusActiveSlot({ animateOverlays: false });
        }
        pushSettingsState();
        pushShellChrome({ immediate: true });
      })
      .catch((e) => {
        console.warn(`[atrium] plugin toggle ${id} failed:`, e.message);
        pushSettingsState();
        pushShellChrome({ immediate: true });
      });
  });

  ipcMain.on('atrium-plugin-review', (payload) => {
    const id = payload && payload.id;
    if (typeof id !== 'string') return;
    const rec = pluginList.find((p) => p.id === id);
    if (!rec) return;
    const sec = rec.security || analyzeSecurity(rec.manifest, { isBundled: !!rec.bundled });
    sendToSettings(
      'atrium-plugin-consent-required',
      buildConsentPayload(rec.manifest, sec, { pluginId: id })
    );
  });

  ipcMain.on('atrium-plugin-install-request', (payload) => {
    const source = payload && typeof payload.source === 'string' ? payload.source.trim() : '';
    if (!source) return;
    const includePrereleases = !!(payload && payload.includePrereleases);
    pluginToggleChain = pluginToggleChain
      .then(async () => {
        sendToSettings('atrium-plugin-progress', {
          phase: 'start',
          source,
          message: `Preparing ${source}…`,
          percent: 0,
        });
        const staged = await stagePluginSource(source, {
          includePrereleases,
          onProgress: (ev) => sendToSettings('atrium-plugin-progress', { ...ev, source }),
        });
        const isUpdate = pluginList.some((p) => p.id === staged.id);
        if (staged.security.requiresConsent) {
          const pendingToken = `pending-${nextPendingId++}`;
          pendingInstalls.set(pendingToken, { staged, isUpdate });
          sendToSettings('atrium-plugin-progress', {
            phase: 'consent',
            source,
            message: `Review permissions for ${staged.manifest.name || staged.id}`,
            percent: 100,
          });
          sendToSettings(
            'atrium-plugin-consent-required',
            buildConsentPayload(staged.manifest, staged.security, {
              pendingToken,
              sourceRepo: staged.sourceRepo,
              isUpdate,
            })
          );
          return;
        }
        await finalizeAndActivatePlugin(staged, {
          grantedPermissions: staged.manifest.permissions,
          airgapAcknowledged: false,
          isUpdate,
        });
        sendToSettings('atrium-plugin-progress', {
          phase: 'done',
          source,
          message: `Installed ${staged.manifest.name || staged.id} ${staged.manifest.version}`,
          percent: 100,
        });
      })
      .catch((e) => {
        console.warn(`[atrium] plugin install failed (${source}):`, e.message);
        sendToSettings('atrium-plugin-progress', {
          phase: 'error',
          source,
          message: e.message,
          percent: null,
        });
      });
  });

  ipcMain.on('atrium-plugin-consent-response', (payload) => {
    if (!payload || typeof payload !== 'object') return;
    const { pendingToken, pluginId, approved, airgapAcknowledged } = payload;
    pluginToggleChain = pluginToggleChain
      .then(async () => {
        if (pendingToken && pendingInstalls.has(pendingToken)) {
          const item = pendingInstalls.get(pendingToken);
          pendingInstalls.delete(pendingToken);
          if (!approved) {
            item.staged.cleanup();
            sendToSettings('atrium-plugin-progress', {
              phase: 'cancelled',
              message: `Cancelled install of ${item.staged.id}`,
              percent: null,
            });
            return;
          }
          if (item.staged.security.airgapViolation && !airgapAcknowledged) {
            item.staged.cleanup();
            sendToSettings('atrium-plugin-progress', {
              phase: 'error',
              message: 'Air-gap warning acknowledgment required.',
              percent: null,
            });
            return;
          }
          await finalizeAndActivatePlugin(item.staged, {
            grantedPermissions: item.staged.manifest.permissions,
            airgapAcknowledged: !!airgapAcknowledged,
            isUpdate: item.isUpdate,
          });
          sendToSettings('atrium-plugin-progress', {
            phase: 'done',
            message: `Installed ${item.staged.manifest.name || item.staged.id} ${item.staged.manifest.version}`,
            percent: 100,
          });
          return;
        }

        if (typeof pluginId === 'string') {
          const rec = pluginList.find((p) => p.id === pluginId);
          if (!rec) return;
          if (!profile.plugins[pluginId]) {
            profile.plugins[pluginId] = { enabled: true, storage: {} };
          }
          if (!approved) {
            profile.plugins[pluginId].enabled = false;
            profile.plugins[pluginId].consentDismissedSignature = consentSignature(rec.manifest);
            saveProfile(profile, { immediate: true });
            await deactivatePlugin(shellApi, pluginId);
            pushSettingsState();
            pushShellChrome({ immediate: true });
            if (launchConsentTotal > 0) advanceLaunchConsentQueue();
            return;
          }
          const sec = rec.security || analyzeSecurity(rec.manifest, { isBundled: !!rec.bundled });
          if (sec.airgapViolation && !airgapAcknowledged) {
            return;
          }
          profile.plugins[pluginId].enabled = true;
          profile.plugins[pluginId].grantedPermissions = [...rec.manifest.permissions];
          profile.plugins[pluginId].airgapAcknowledged = sec.airgapViolation ? !!airgapAcknowledged : false;
          profile.plugins[pluginId].egressPolicy = rec.manifest.data_policy?.egress || 'none';
          delete profile.plugins[pluginId].consentDismissedSignature;
          saveProfile(profile, { immediate: true });
          await activatePlugin(rec, {
            win,
            shell: shellApi,
            profile,
            Anchor,
            disabled: shellApi._sessionDisabled || new Set(),
          });
          if (shellApi._dock && typeof shellApi._dock.focusActiveSlot === 'function') {
            await shellApi._dock.focusActiveSlot({ animateOverlays: false });
          }
          pushSettingsState();
          pushShellChrome({ immediate: true });
          if (launchConsentTotal > 0) advanceLaunchConsentQueue();
        }
      })
      .catch((e) => {
        console.warn('[atrium] consent handling failed:', e.message);
        sendToSettings('atrium-plugin-progress', {
          phase: 'error',
          message: e.message,
          percent: null,
        });
        pushSettingsState();
      });
  });

  ipcMain.on('atrium-plugin-check-updates', (payload) => {
    const force = !!(payload && payload.force);
    pluginToggleChain = pluginToggleChain
      .then(async () => {
        sendToSettings('atrium-plugin-progress', {
          phase: 'query',
          message: 'Checking plugin releases…',
          percent: null,
        });
        let found = 0;
        for (const rec of pluginList) {
          const repo = rec.manifest?.repository;
          if (!repo) continue;
          try {
            const releases = await fetchReleases(repo, {
              force,
              pluginId: rec.id,
              assetPattern: rec.manifest?.releaseAsset || null,
            });
            const cand = pickUpdateCandidate(releases, {
              installedVersion: rec.manifest.version,
            });
            if (cand) {
              shellApi._pluginUpdates.set(rec.id, {
                version: cand.version,
                tag: cand.tag,
                url: cand.zip.url,
              });
              found++;
            } else {
              shellApi._pluginUpdates.delete(rec.id);
            }
          } catch (e) {
            console.warn(`[atrium] update check failed for ${rec.id}:`, e.message);
          }
        }
        sendToSettings('atrium-plugin-progress', {
          phase: 'done',
          message: found > 0 ? `${found} plugin update(s) available` : 'All plugins are up to date',
          percent: 100,
        });
        pushSettingsState();
      })
      .catch((e) => {
        sendToSettings('atrium-plugin-progress', {
          phase: 'error',
          message: e.message,
          percent: null,
        });
      });
  });

  ipcMain.on('atrium-plugin-update', (payload) => {
    const id = payload && payload.id;
    if (typeof id !== 'string') return;
    const rec = pluginList.find((p) => p.id === id);
    if (!rec || !rec.manifest?.repository) return;
    pluginToggleChain = pluginToggleChain
      .then(async () => {
        sendToSettings('atrium-plugin-progress', {
          phase: 'download',
          message: `Downloading update for ${rec.manifest.name || id}…`,
          percent: 0,
        });
        const staged = await stagePluginSource(rec.manifest.repository, {
          force: true,
          includePrereleases: false,
          onProgress: (ev) => sendToSettings('atrium-plugin-progress', ev),
        });
        const esc = diffPermissionEscalation(profile.plugins?.[id], staged.manifest);
        if (esc.escalated) {
          const pendingToken = `pending-${nextPendingId++}`;
          pendingInstalls.set(pendingToken, { staged, isUpdate: true });
          sendToSettings(
            'atrium-plugin-consent-required',
            buildConsentPayload(staged.manifest, staged.security, {
              pendingToken,
              sourceRepo: staged.sourceRepo,
              isUpdate: true,
            })
          );
          return;
        }
        await finalizeAndActivatePlugin(staged, {
          grantedPermissions: staged.manifest.permissions,
          airgapAcknowledged: !!profile.plugins?.[id]?.airgapAcknowledged,
          isUpdate: true,
        });
        sendToSettings('atrium-plugin-progress', {
          phase: 'done',
          message: `Updated ${staged.manifest.name || id} to ${staged.manifest.version}`,
          percent: 100,
        });
      })
      .catch((e) => {
        console.warn(`[atrium] plugin update failed (${id}):`, e.message);
        sendToSettings('atrium-plugin-progress', {
          phase: 'error',
          message: e.message,
          percent: null,
        });
      });
  });

  ipcMain.on('atrium-plugin-remove', (payload) => {
    const id = payload && payload.id;
    if (typeof id !== 'string' || !/^[a-z0-9-]+$/.test(id)) return;
    pluginToggleChain = pluginToggleChain
      .then(async () => {
        await deactivatePlugin(shellApi, id);
        removeInstalledPlugin(id, { pluginsDir: layout.pluginsDir, profile });
        saveProfile(profile, { immediate: true });
        removePluginResource(id);
        const oldRec = pluginList.find((p) => p.id === id);
        if (oldRec) purgePluginRequireCache(oldRec.dir);
        shellApi._pluginUpdates.delete(id);
        shellApi._pluginStates.delete(id);
        refreshPluginList();
        if (shellApi._dock && typeof shellApi._dock.focusActiveSlot === 'function') {
          await shellApi._dock.focusActiveSlot({ animateOverlays: false });
        }
        pushSettingsState();
        pushShellChrome({ immediate: true });
      })
      .catch((e) => {
        console.warn(`[atrium] plugin remove failed (${id}):`, e.message);
        pushSettingsState();
      });
  });
  ipcMain.on('atrium-settings-close', () => {
    shellApi.closeSettings();
  });
  ipcMain.on('atrium-open-external', (payload) => {
    const url = payload && typeof payload.url === 'string' ? payload.url.trim() : '';
    if (!/^https:\/\/github\.com\/1Jamie\/[A-Za-z0-9._/-]+$/.test(url)) return;
    execFile('xdg-open', [url], { timeout: 3000 }, () => {});
  });
  ipcMain.on('atrium-settings-closed', () => {
    finishSettingsClose();
  });
  ipcMain.on('atrium-settings-update', (partial) => {
    if (!partial || typeof partial !== 'object') return;
    const prevTheme = shellApi.getTheme();
    profile.settings = resolveSettings({
      settings: { ...resolveSettings(profile), ...partial },
    });
    saveProfile(profile, { immediate: true });
    applySettingsToWindow({ fromBoot: false });
    if (shellApi.getTheme() !== prevTheme) {
      pushThemeToAllPanes();
      pushShellChrome({ immediate: true });
    }
    pushSettingsState();
  });
  ipcMain.on('atrium-hotkey-capture', (payload) => {
    _capturingHotkey = !!(payload && payload.active);
    installHostHotkeys();
  });
  ipcMain.on('atrium-settings-rebind', (payload) => {
    _capturingHotkey = false;
    if (payload && typeof payload.id === 'string') {
      if (!profile.keybinds || typeof profile.keybinds !== 'object') {
        profile.keybinds = defaultKeybinds();
      }
      if (payload.reset) {
        const defs = defaultKeybinds();
        if (defs[payload.id]) profile.keybinds[payload.id] = defs[payload.id];
      } else if (typeof payload.key === 'string' && payload.key) {
        profile.keybinds[payload.id] = {
          key: payload.key,
          modifiers:
            payload.modifiers && typeof payload.modifiers === 'object' ? payload.modifiers : {},
        };
      }
      saveProfile(profile, { immediate: true });
    }
    installHostHotkeys();
    pushSettingsState();
  });
  ipcMain.on('atrium-settings-reset', () => {
    pluginToggleChain = pluginToggleChain
      .then(async () => {
        resetProfile(profile);
        saveProfile(profile, { immediate: true });
        applySettingsToWindow({ fromBoot: false });
        shellApi.applyUpscale(
          resolveUpscaleConfig({ profile, gameLabel, cli: {} }).config,
          { persist: false }
        );
        installHostHotkeys();
        for (const rec of pluginList) {
          const isLoaded = shellApi._plugins.has(rec.id);
          if (!isLoaded) {
            await activatePlugin(rec, {
              win,
              shell: shellApi,
              profile,
              Anchor,
              disabled: shellApi._sessionDisabled || new Set(),
            });
          }
        }
        if (shellApi._dock && typeof shellApi._dock.focusActiveSlot === 'function') {
          await shellApi._dock.focusActiveSlot({ animateOverlays: false });
        }
        pushThemeToAllPanes();
        pushSettingsState();
        pushShellChrome({ immediate: true });
      })
      .catch((e) => {
        console.warn('[atrium] settings reset failed:', e.message);
        pushThemeToAllPanes();
        pushSettingsState();
        pushShellChrome({ immediate: true });
      });
  });
  ipcMain.on('atrium-hotbar-picker-close', () => {
    shellApi.closeHotbarPicker();
  });
  ipcMain.on('atrium-hotbar-pin', (payload) => {
    const id = payload && payload.id;
    if (typeof id !== 'string' || !id) return;
    const cur = pinnedHotbarIds();
    const idx = cur.indexOf(id);
    if (payload.pinned === false || (payload.pinned === undefined && idx >= 0)) {
      if (idx >= 0) cur.splice(idx, 1);
    } else if (idx < 0) {
      if (cur.length >= 5) cur.shift();
      cur.push(id);
    }
    profile.hotbar = cur;
    saveProfile(profile, { immediate: true });
    pushHotbarPickerState();
    pushShellChrome({ immediate: true });
  });
  ipcMain.on('atrium-hotbar-reorder', (payload) => {
    const order = payload && Array.isArray(payload.order) ? payload.order : null;
    if (!order) return;
    const registered = new Set((shellApi._hotbarActions || []).map((a) => a.id));
    const next = [];
    for (const id of order) {
      if (typeof id === 'string' && registered.has(id) && !next.includes(id)) {
        next.push(id);
        if (next.length >= 5) break;
      }
    }
    profile.hotbar = next;
    saveProfile(profile, { immediate: true });
    pushHotbarPickerState();
    pushShellChrome({ immediate: true });
  });
  ipcMain.on('atrium-shell-button', (buttonId) => {
    const id = typeof buttonId === 'string' ? buttonId : buttonId?.id;
    if (typeof id === 'string' && id.startsWith('dock:')) {
      shellApi.selectDockSlot(id.slice('dock:'.length));
      return;
    }
    if (id === 'dismiss') {
      shellApi.setMode('game');
      return;
    }
    if (id === 'osk') {
      shellApi.toggleOsk();
      return;
    }
    if (id === 'settings' || id === 'plugins') {
      shellApi.toggleSettings();
      return;
    }
    if (typeof id === 'string' && id.startsWith('tab-action:')) {
      const actionKey = id.slice('tab-action:'.length);
      for (const slot of dock.slots) {
        if (!slot || !Array.isArray(slot.headerActions)) continue;
        const act = slot.headerActions.find((a) => a && `${slot.key}:${a.id}` === actionKey);
        if (act && typeof act.onClick === 'function') {
          try {
            act.onClick();
          } catch (e) {
            console.warn('[atrium] tab action failed:', e.message);
          }
          pushShellChrome({ immediate: true });
          break;
        }
      }
      return;
    }
    if (id === 'nav:prev') {
      dock.navPageDelta(-1).catch(() => {});
      return;
    }
    if (id === 'nav:next') {
      dock.navPageDelta(1).catch(() => {});
      return;
    }
    if (typeof id === 'string' && id.startsWith('hotbar:')) {
      const actionId = id.slice('hotbar:'.length);
      if (actionId === 'plus') {
        shellApi.openHotbarPicker();
        shellApi.emit('hotbar-plus');
        return;
      }
      const action = (shellApi._hotbarActions || []).find((a) => a.id === actionId);
      if (action && typeof action.onTap === 'function') {
        try {
          action.onTap();
        } catch (e) {
          console.warn('[atrium] hotbar action failed:', e.message);
        }
        pushShellChrome({ immediate: true });
      }
      return;
    }
    const btn = shellApi._buttons.find((b) => b.id === id);
    if (btn?.onClick) btn.onClick();
    else if (btn?.action?.startsWith('toggle-pane:') && btn.pluginId) {
      shellApi._togglePluginPane(btn.pluginId, btn.action.slice('toggle-pane:'.length));
    }
  });
  ipcMain.on('atrium-shell-metrics', () => {
    // Region sizes come from lib/layout.js — ignore content-sized metric reports.
  });
  ipcMain.on('atrium-plugin-ipc', (msg) => {
    if (!msg || !msg.plugin) return;
    // Surfaces can push toasts without round-tripping their own host handler.
    if (msg.channel === 'notify' || msg.channel === '__notify') {
      shellApi.notify({ ...(msg.data || {}), source: msg.plugin });
      return;
    }
    const entry = shellApi._plugins.get(msg.plugin);
    if (entry) entry.ctx._handleHostIpc(msg.channel, msg.data);
  });
  ipcMain.on('atrium-notify', (payload) => {
    const p = payload || {};
    // Prefer stable dbus id when the host bridge paired Notify↔return.
    if (p.dbusId != null && p.id == null) {
      p.id = `dbus:${p.dbusId}`;
    }
    shellApi.notify(p);
  });
  ipcMain.on('atrium-notify-closed', (payload) => {
    shellApi.emit('notify-closed', payload || {});
  });
  ipcMain.on('atrium-notify-action', (payload) => {
    shellApi.emit('notify-action', payload || {});
  });
  // Gamescope ScreenCast Start() → top-level share picker (no GNOME/KDE chooser).
  ipcMain.on('atrium-screencast-pick', (payload) => {
    shellApi.emit('screencast-pick', payload || {});
  });
  ipcMain.on('atrium-screencast-state', (payload) => {
    const active = !!(payload && payload.active);
    if (shellApi._screencastActive === active) return;
    shellApi._screencastActive = active;
    shellApi.emit('screencast-state', { active });
    shellApi.emit('discord-status', {
      inVc: !!(shellApi._discordStatus && shellApi._discordStatus.inVc),
      screenSharing: !!(
        shellApi._screencastActive ||
        (shellApi._discordStatus && shellApi._discordStatus.screenSharing)
      ),
    });
    pushShellChrome({ immediate: true });
  });
  return { win, shell: shellApi, profile };
}

function wireWindowIpc(win, shellApi, opts = {}) {
  const refitOverlays = opts.refitOverlays || (() => {});
  const cfg = opts.cfg || {};
  const onHostHotkey = opts.onHostHotkey || (() => {});
  // Renderer events arrive on the window; shell.html forwards nest:hotkey / stats to Node.
  ipcMain.on('nest-hotkey', (payload) => {
    const id = payload && payload.id;
    if (id) onHostHotkey(id);
  });
  ipcMain.on('nest-controller-action', (payload) => {
    // Pad is the Start+Select chord only. Anything else is ignored so plugins
    // never see Nav, Confirm, or other controller actions.
    if (!payload || payload.action !== 'ToggleOverlay') return;
    try {
      shellApi.dispatchAction({
        action: 'ToggleOverlay',
        modeHandled: payload.modeHandled,
        gameMode: payload.gameMode,
      });
    } catch (e) {
      console.warn('[atrium] controller-action failed:', e.message);
    }
  });
  ipcMain.on('nest-input-device', (payload) => {
    const device = payload && payload.device;
    // Overlay navigation is pointer and keyboard. Ignore controller as an input class.
    if (device !== 'mouse' && device !== 'keyboard' && device !== 'touch') return;
    if (shellApi.lastInputDevice === device) return;
    shellApi.lastInputDevice = device;
    try {
      if (typeof shellApi.pushShellChrome === 'function') {
        shellApi.pushShellChrome({ immediate: true });
      }
    } catch (_) {}
  });
  function emitGameActivity(signals) {
    if (!signals || typeof signals !== 'object') return;
    for (const sub of [...shellApi._gameActivitySubs]) {
      try {
        sub.cb(signals);
      } catch (_) {}
    }
  }
  ipcMain.on('atrium-forward-stats', (stats) => {
    if (!stats || typeof stats !== 'object') return;
    let gameActivity = null;
    let frameStats = stats;
    if (stats.game_activity && typeof stats.game_activity === 'object') {
      gameActivity = stats.game_activity;
      frameStats = Object.assign({}, stats);
      delete frameStats.game_activity;
    }
    shellApi._lastStats = frameStats;
    for (const cb of shellApi._telemetrySubs) {
      try {
        cb(frameStats);
      } catch (_) {}
    }
    if (gameActivity) emitGameActivity(gameActivity);

    // Nested game buffer size (ATRIUM_GAME_* / Steam game res). Independent of the
    // host window: game is SGSR'd into the Fill pane; overlay HUD stays at host /
    // display resolution. Never resize the lotus window to match the game buffer
    // (that collapsed overlays to 900p when Steam game res ≠ display).
    const sw = Number(stats.width) | 0;
    const sh = Number(stats.height) | 0;
    if (sw < 640 || sh < 360) return;
    const prev = shellApi._surfaceSize;
    if (prev && prev.w === sw && prev.h === sh) return;
    shellApi._surfaceSize = { w: sw, h: sh };
    win._gameSurface = { width: sw, height: sh };
    // Keep nest env in sync if the primary client renegotiated (rare).
    if (sw > 0 && sh > 0) {
      cfg.gameWidth = sw;
      cfg.gameHeight = sh;
      process.env.ATRIUM_GAME_WIDTH = String(sw);
      process.env.ATRIUM_GAME_HEIGHT = String(sh);
    }
    console.log(
      `[atrium] game surface ${sw}x${sh} (host ${win._logicalWidth || '?'}x${win._logicalHeight || '?'})`
    );
  });
  ipcMain.on('atrium-forward-mode', (data) => {
    if (data && data.game_mode !== undefined) {
      const mode = data.game_mode ? 'game' : 'overlay';
      if (mode !== shellApi.mode) {
        shellApi.mode = mode;
        for (const { ctx } of shellApi._plugins.values()) {
          ctx._applyShellMode(mode);
        }
        shellApi.emit('mode-changed', mode);
        pushChromeSafe(win, shellApi);
        refitOverlays('mode-change');
      }
    }
  });
  ipcMain.on('nest-external-exit', (payload) => {
    shellApi.emit('nest:external-exit', payload || {});
  });
  ipcMain.on('atrium-game-activity', emitGameActivity);
}

function pushChromeSafe(win, shellApi) {
  if (typeof shellApi.pushShellChrome === 'function') {
    try {
      shellApi.pushShellChrome();
      return;
    } catch (_) {}
  }
  try {
    const dock = shellApi._dock;
    const payload = {
      mode: shellApi.mode,
      dock: dock ? dock.chromeSlots() : [],
      nav: dock && dock.navChrome ? dock.navChrome() : null,
      activeSlotIndex: dock ? dock.activeSlotIndex : -1,
      buttons: shellApi._buttons.map((b) => ({
        id: b.id,
        label: b.label,
        shortcut: b.shortcut || null,
        pluginId: b.pluginId || null,
        action: b.action || null,
      })),
    };
    if (typeof win.sendToPaneRenderer === 'function') {
      win.sendToPaneRenderer('main', 'atrium-shell-chrome', payload, true);
      if (shellApi._navPane) {
        win.sendToPaneRenderer('shell_nav', 'atrium-shell-chrome', payload, true);
      }
      if (shellApi._hotbarPane) {
        win.sendToPaneRenderer('shell_hotbar', 'atrium-shell-chrome', payload, true);
      }
    } else if (typeof win.sendToRenderer === 'function') {
      win.sendToRenderer('atrium-shell-chrome', payload, true);
    }
  } catch (_) {}
}

module.exports = { startShell };
