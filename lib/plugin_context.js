'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { zIndexForLayer } = require('./layers');
const { getPaneRect, setPaneRect, pluginStorage } = require('./profile');
const { clampRect, windowBounds } = require('./bounds');
const { safeDockedRect } = require('./layout');
const { resolveExternalClientOptions } = require('./external_client');
const { installPluginSdk } = require('./plugin_sdk');
const { PermissionDeniedError } = require('./plugin_permissions');
const { detectInstalledBrowsers, buildIsolatedBrowserLaunch } = require('./browser_launcher');
const { isStreamPlaying } = require('./audio_monitor');

function defaultPluginDataDir(pluginId) {
  const xdg = process.env.XDG_DATA_HOME;
  const base = xdg ? xdg : path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'atrium', 'plugin-data', pluginId);
}

/**
 * Build a namespaced PluginContext for one plugin.
 */
function createPluginContext({
  pluginId,
  pluginDir,
  manifest,
  win,
  shell,
  profile,
  Anchor,
  grantedPermissions = null,
  dataPolicy = null,
}) {
  const panes = new Map(); // localId → { pane, meta }
  const ipcHandlers = new Map(); // channel → Set<handler>
  const lastIpc = new Map(); // channel → last payload (flushed on reshown)
  const rawStorage = pluginStorage(profile, pluginId);
  const effectivePolicy = dataPolicy || (manifest && manifest.data_policy) || null;
  const effectiveGrants =
    grantedPermissions instanceof Set
      ? grantedPermissions
      : new Set(Array.isArray(manifest && manifest.permissions) ? manifest.permissions : []);

  function hasPermission(perm) {
    if (!effectiveGrants.has(perm)) return false;
    if (Array.isArray(manifest && manifest.permissions) && !manifest.permissions.includes(perm)) {
      return false;
    }
    return true;
  }

  function requirePermission(perm, apiName) {
    if (hasPermission(perm)) return;
    console.warn(`[atrium:arbitrator] DENIED ${pluginId} -> ${apiName} (missing "${perm}")`);
    throw new PermissionDeniedError(pluginId, perm, apiName);
  }

  function requireAnyPermission(perms, apiName) {
    for (const p of perms) {
      if (hasPermission(p)) return;
    }
    const label = perms.join(' | ');
    console.warn(`[atrium:arbitrator] DENIED ${pluginId} -> ${apiName} (missing one of [${label}])`);
    throw new PermissionDeniedError(pluginId, perms[0], apiName);
  }

  function assertEgressAllowed(urlStr, apiName) {
    let parsed;
    try {
      parsed = new URL(String(urlStr || ''));
    } catch (_) {
      throw new Error(`${apiName}: invalid URL`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(`${apiName}: unsupported protocol "${parsed.protocol}"`);
    }
    const egress = effectivePolicy?.egress;
    if (!Array.isArray(egress) || egress.length === 0) {
      throw new PermissionDeniedError(pluginId, 'webview:persistent-session', `${apiName} (egress is "none")`);
    }
    const host = parsed.hostname.toLowerCase();
    const allowed = egress.some((entry) => {
      const h = String(entry || '').trim().toLowerCase();
      return h && (host === h || host.endsWith('.' + h));
    });
    if (!allowed) {
      throw new PermissionDeniedError(
        pluginId,
        'webview:persistent-session',
        `${apiName} (host "${host}" not in data_policy.egress)`
      );
    }
    return parsed.toString();
  }

  function resolvePluginDataPath(subpath = '') {
    if (!effectivePolicy || effectivePolicy.persistence !== 'filesystem') {
      throw new Error(`${pluginId}: data_policy.persistence must be "filesystem" to access plugin data dir`);
    }
    const root = path.resolve(defaultPluginDataDir(pluginId));
    fs.mkdirSync(root, { recursive: true });
    if (!subpath) return root;
    const rel = String(subpath);
    if (path.isAbsolute(rel)) {
      throw new Error(`${pluginId}: profileSubdir must be relative`);
    }
    const resolved = path.resolve(root, rel);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      throw new Error(`${pluginId}: path escapes plugin data directory`);
    }
    return resolved;
  }

  const storage = {
    get(key, fallback) {
      requirePermission('storage', 'ctx.storage.get');
      return rawStorage.get(key, fallback);
    },
    set(key, value) {
      requirePermission('storage', 'ctx.storage.set');
      return rawStorage.set(key, value);
    },
  };

  const SHELL_CONTROL_METHODS = new Set([
    'setMode',
    'toggleOsk',
    'applyOsk',
    'applyUpscale',
    'setPacing',
    'dispatchAction',
    'resolveScreenCastPick',
    'isOverlayOpen',
    'captureNestFrame',
    'setNestClipboardImage',
    'setHudVisible',
    'setHudGameLayout',
    'onModalEscape',
    'onHostHotkey',
  ]);

  const shellProxy = shell
    ? new Proxy(shell, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, target);
          if (typeof val !== 'function') return val;
          if (SHELL_CONTROL_METHODS.has(prop)) {
            return (...args) => {
              requirePermission('shell:control', `ctx.shell.${String(prop)}`);
              return val.apply(target, args);
            };
          }
          if (prop === 'notify') {
            return (...args) => {
              requirePermission('ui:notifications', 'ctx.shell.notify');
              return val.apply(target, args);
            };
          }
          return val.bind(target);
        },
      })
    : shell;

  function prefixedId(localId) {
    return localId;
  }

  function resolvePaneId(localId, opts = {}) {
    if (opts.rawPaneId) return opts.rawPaneId;
    return `plugin:${pluginId}:${localId}`;
  }

  // Coalesce hot stats onto the Lotus pane WS (msgpack). Never use
  // evaluate_javascript for plugin IPC — Servo retains MozJS arenas under
  // saturation (~14–30MB/min historically). ATRIUM_NO_STATS_IPC still skips.
  const STATS_FLUSH_MS = Number(process.env.ATRIUM_STATS_FLUSH_MS) > 0
    ? Number(process.env.ATRIUM_STATS_FLUSH_MS)
    : 250;
  let statsFlushTimer = null;
  let pendingStats = null;

  function deliverIpcNow(pane, paneId, channel, data) {
    if (!pane || !paneId) return;
    // Track-1 pane WebSocket only — never evaluate_javascript for plugin IPC.
    // (Eval retained MozJS arenas under saturation; tokio/axum WS does not.)
    if (typeof win.sendToPaneRenderer !== 'function') {
      ctx.log('sendToPaneRenderer missing — drop ipc', channel);
      return;
    }
    try {
      win.sendToPaneRenderer(
        paneId,
        'atrium-plugin-host',
        { channel, data },
        channel === 'stats' || channel === 'action'
      );
    } catch (e) {
      ctx.log('pane WS ipc failed:', e.message);
    }
  }

  function flushPendingStats() {
    statsFlushTimer = null;
    const data = pendingStats;
    pendingStats = null;
    if (!data) return;
    for (const { pane, meta } of panes.values()) {
      if (!pane || !pane.visible) continue;
      try {
        deliverIpcNow(pane, meta.paneId, 'stats', data);
      } catch (e) {
        ctx.log('stats ipc send failed:', e.message);
      }
    }
  }

  const EPHEMERAL_IPC_CHANNELS = new Set([
    'stats',
    'toast',
    'toast-closed',
    'toast-action',
    'action',
    'notify',
  ]);

  function deliverIpc(pane, paneId, channel, data) {
    if (!pane) return;
    if (channel === 'stats') {
      if (process.env.ATRIUM_NO_STATS_IPC === '1') return;
      pendingStats = data;
      if (statsFlushTimer != null) return;
      statsFlushTimer = setTimeout(flushPendingStats, STATS_FLUSH_MS);
      return;
    }
    deliverIpcNow(pane, paneId, channel, data);
  }

  /** Push cached IPC + wake the surface after hide→show. */
  function flushPaneAfterShow(pane, paneId, meta) {
    if (!pane || !pane.visible) return;
    if (meta && typeof meta.injectBridge === 'function') {
      try {
        meta.injectBridge();
      } catch (_) {}
    }
    for (const [channel, data] of lastIpc) {
      // Live telemetry resumes on the next frame — replaying last stats on
      // every LB/RB tab swap is a stutter source.
      if (channel === 'stats') continue;
      // Ephemeral one-shots — replaying a toast when the game-only surface
      // comes back after closing the overlay looks like "notify on close".
      if (
        channel === 'toast' ||
        channel === 'toast-closed' ||
        channel === 'toast-action' ||
        channel === 'action' ||
        channel === 'notify'
      ) {
        continue;
      }
      try {
        deliverIpc(pane, paneId, channel, data);
      } catch (e) {
        ctx.log('ipc flush failed:', e.message);
      }
    }
    if (paneId && typeof win.sendToPaneRenderer === 'function') {
      try {
        if (typeof shell.getTheme === 'function') {
          win.sendToPaneRenderer(paneId, 'atrium-theme', { theme: shell.getTheme() }, true);
        }
        win.sendToPaneRenderer(paneId, 'atrium-pane-shown', {}, true);
        return;
      } catch (_) {}
    }
    try {
      pane.executeScript(`window.dispatchEvent(new Event('atrium-pane-shown'));`);
    } catch (_) {}
  }

  function applyModeFlags(pane, meta, mode) {
    if (!pane) return;
    const interactive = meta.interactive || 'overlay-only';
    if (interactive === 'never') {
      pane.setPassthrough(true);
    } else if (interactive === 'overlay-only') {
      pane.setPassthrough(mode === 'game');
    } else {
      pane.setPassthrough(false);
    }
    // Game-only: rest over the game, hidden while the shell overlay is open.
    // Linked overlays are driven by shell._gameOverlays.sync instead.
    if (meta.visibility === 'game-only') {
      if (meta.managedByGameOverlay) return;
      const want = mode === 'game' ? meta.userVisible !== false : false;
      const wasVisible = !!pane.visible;
      if (pane.visible !== want) pane.setVisible(want);
      if (want && !wasVisible) flushPaneAfterShow(pane, meta.paneId, meta);
      return;
    }
    if (meta.visibility === 'persistent') {
      const inGame = mode === 'game';
      const want = inGame ? !!meta.gameModeVisible : !!meta.userVisible;
      // In Game Mode, persistent surfaces are strictly touch-exclusive via wl_touch
      // (`gameModeTouch`), never intercepting pointer/mouse. In Overlay Mode they
      // accept full mouse, keyboard, and touch input.
      pane.setPassthrough(inGame);
      if (typeof pane.setKeepAliveWhenHidden === 'function') {
        pane.setKeepAliveWhenHidden(!!meta.keepAliveWhenHidden);
      }
      if (typeof pane.setGameModeTouch === 'function') {
        pane.setGameModeTouch(!!meta.gameModeTouch);
      }
      if (inGame && want) {
        const docked = safeDockedRect(win, meta.overlaySlot || 'game_docked_mini');
        pane.setRect(docked.x, docked.y, docked.width, docked.height);
      } else if (!inGame && want && typeof meta.reposition === 'function') {
        try {
          meta.reposition(pane, win);
        } catch (_) {}
      }
      const wasVisible = !!pane.visible;
      if (pane.visible !== want) pane.setVisible(want);
      if (want && !wasVisible) flushPaneAfterShow(pane, meta.paneId, meta);
      return;
    }
    if (meta.visibility === 'overlay-only') {
      if (mode === 'game' && meta.closeOnGameMode) {
        meta.userVisible = false;
      }
      const want = mode === 'game' ? false : !!meta.userVisible;
    // Skip no-op SetPaneVisible — a second call flickered the pane open and closed.
      const wasVisible = !!pane.visible;
      if (pane.visible !== want) {
        pane.setVisible(want);
      }
      if (want && !wasVisible) {
        flushPaneAfterShow(pane, meta.paneId, meta);
      }
    }
  }

  const ctx = {
    id: pluginId,
    dir: pluginDir,
    manifest,
    grantedPermissions: new Set(effectiveGrants),
    dataPolicy: effectivePolicy,
    _rawShell: shell,
    _requirePermission: requirePermission,
    _requireAnyPermission: requireAnyPermission,
    _hasPermission: hasPermission,
    log(...args) {
      console.log(`[atrium:${pluginId}]`, ...args);
    },
    storage,
    shell: shellProxy,
    ipc: {
      send(channel, data) {
        if (!EPHEMERAL_IPC_CHANNELS.has(channel)) {
          lastIpc.set(channel, data);
        }
        for (const { pane, meta } of panes.values()) {
          // Never push into a hidden Servo pane — it wedges telemetry until restart.
          if (!pane || !pane.visible) continue;
          try {
            deliverIpc(pane, meta.paneId, channel, data);
          } catch (e) {
            ctx.log('ipc send failed:', e.message);
          }
        }
      },
      on(channel, handler) {
        if (!channel || typeof handler !== 'function') {
          throw new Error('ipc.on: channel and handler required');
        }
        let set = ipcHandlers.get(channel);
        if (!set) {
          set = new Set();
          ipcHandlers.set(channel, set);
        }
        set.add(handler);
        return {
          dispose() {
            set.delete(handler);
            if (set.size === 0) ipcHandlers.delete(channel);
          },
        };
      },
    },
    telemetry: {
      onFrameStats(cb) {
        requirePermission('telemetry:frame-stats', 'ctx.telemetry.onFrameStats');
        if (typeof cb !== 'function') {
          throw new Error('onFrameStats: handler required');
        }
        const subs = shell._telemetrySubs;
        subs.push(cb);
        const handle = {
          dispose() {
            const i = subs.indexOf(cb);
            if (i >= 0) subs.splice(i, 1);
          },
        };
        if (Array.isArray(ctx._sdkDisposables)) {
          ctx._sdkDisposables.push(handle);
        }
        return handle;
      },
      onGameActivity(cb, opts = {}) {
        requirePermission('telemetry:game-activity', 'ctx.telemetry.onGameActivity');
        if (effectivePolicy && effectivePolicy.local_derived_signals === 'none') {
          throw new PermissionDeniedError(
            pluginId,
            'telemetry:game-activity',
            'ctx.telemetry.onGameActivity (local_derived_signals is "none")'
          );
        }
        if (typeof cb !== 'function') {
          throw new Error('onGameActivity: handler required');
        }
        if (!Array.isArray(shell._gameActivitySubs)) {
          shell._gameActivitySubs = [];
        }
        const rawMs = Number(opts && opts.intervalMs);
        const intervalMs = Number.isFinite(rawMs)
          ? Math.max(100, Math.min(2000, Math.round(rawMs)))
          : 250;
        const entry = { cb, intervalMs };
        shell._gameActivitySubs.push(entry);
        if (typeof shell._syncGameActivityProbe === 'function') {
          shell._syncGameActivityProbe();
        }
        let disposed = false;
        const handle = {
          dispose() {
            if (disposed) return;
            disposed = true;
            const subs = shell._gameActivitySubs;
            const i = Array.isArray(subs) ? subs.indexOf(entry) : -1;
            if (i >= 0) subs.splice(i, 1);
            if (typeof shell._syncGameActivityProbe === 'function') {
              shell._syncGameActivityProbe();
            }
          },
        };
        if (Array.isArray(ctx._sdkDisposables)) {
          ctx._sdkDisposables.push(handle);
        }
        return handle;
      },
    },

    /** Push a toast into the unified atrium notification surface. */
    notify(opts = {}) {
      requirePermission('ui:notifications', 'ctx.notify');
      if (typeof shell.notify !== 'function') {
        ctx.log('notify: shell.notify unavailable');
        return null;
      }
      return shell.notify({ ...opts, source: opts.source || pluginId });
    },

    getDataDir() {
      return resolvePluginDataPath('');
    },

    webview: {
      hasCookies(url, names = []) {
        requirePermission('webview:persistent-session', 'ctx.webview.hasCookies');
        const safeUrl = assertEgressAllowed(url, 'ctx.webview.hasCookies');
        const safeNames = Array.isArray(names) ? names.map((n) => String(n)) : [];
        if (typeof win.hasCookies !== 'function') {
          const fallback = {};
          for (const n of safeNames) fallback[n] = false;
          return fallback;
        }
        const raw = win.hasCookies(safeUrl, safeNames) || {};
        const out = {};
        for (const n of safeNames) {
          out[n] = !!raw[n];
        }
        return out;
      },
    },

    externalApps: {
      detectBrowsers() {
        requirePermission('process:external-app', 'ctx.externalApps.detectBrowsers');
        return detectInstalledBrowsers();
      },
      buildBrowserLaunch(opts = {}) {
        requirePermission('process:external-app', 'ctx.externalApps.buildBrowserLaunch');
        const safeUrl = assertEgressAllowed(opts.url, 'ctx.externalApps.buildBrowserLaunch');
        const profileDir = opts.profileSubdir ? resolvePluginDataPath(opts.profileSubdir) : null;
        let browser = opts.browser || null;
        if (!browser && opts.browserId) {
          const all = detectInstalledBrowsers();
          browser =
            all.find((b) => b.key === opts.browserId || b.id === opts.browserId) || null;
        }
        if (!browser) {
          throw new Error('buildBrowserLaunch: specified browser not detected');
        }
        return buildIsolatedBrowserLaunch({
          browser,
          url: safeUrl,
          profileDir,
          appId: opts.appId || `atrium-${pluginId}`,
          audioTag: opts.audioTag || null,
        });
      },
    },

    audio: {
      isStreamPlaying(applicationId) {
        requirePermission('surface:background-alive', 'ctx.audio.isStreamPlaying');
        return isStreamPlaying(applicationId);
      },
    },

    getPane(localId) {
      const entry = panes.get(localId);
      return entry ? wrapPaneHandle(localId, entry.pane, entry.meta) : null;
    },

    _listPaneIds() {
      const out = [];
      for (const { pane, meta } of panes.values()) {
        if (meta && meta.kind === 'external') continue;
        const pid = pane && (pane.id || pane.paneId);
        if (pid) out.push(pid);
      }
      return out;
    },

    _markGameOverlayPane(localId) {
      const entry = panes.get(localId);
      if (entry && entry.meta) entry.meta.managedByGameOverlay = true;
    },

    /** Tear down a pane (Servo or external) and drop the plugin handle. */
    destroyPane(localId) {
      const entry = panes.get(localId);
      if (!entry) return;
      if (entry.meta && typeof entry.meta.cleanupTimers === 'function') {
        try {
          entry.meta.cleanupTimers();
        } catch (_) {}
      }
      try {
        if (typeof entry.pane.remove === 'function') {
          entry.pane.remove();
        } else {
          win.removePane(entry.meta.paneId);
        }
      } catch (e) {
        ctx.log('destroyPane failed:', e.message);
      }
      panes.delete(localId);
    },

    async createSurfacePane(localId, options = {}) {
      requireAnyPermission(['ui:dock', 'ui:overlay'], 'ctx.createSurfacePane');
      const paneId = resolvePaneId(localId, options);
      const layer = options.layer || 'hud';
      const zIndex = zIndexForLayer(layer, options.zIndex);
      const keepAliveWhenHidden = !!options.keepAliveWhenHidden;
      const gameModeTouch = !!options.gameModeTouch;
      if (keepAliveWhenHidden) {
        requirePermission('surface:background-alive', 'ctx.createSurfacePane(keepAliveWhenHidden)');
      }
      if (gameModeTouch) {
        requirePermission('input:game-touch', 'ctx.createSurfacePane(gameModeTouch)');
      }

      let surfaceUrl;
      let isExternalUrl = false;
      if (options.url) {
        requirePermission('webview:persistent-session', 'ctx.createSurfacePane(url)');
        surfaceUrl = assertEgressAllowed(options.url, 'ctx.createSurfacePane(url)');
        isExternalUrl = true;
      } else {
        const entry = options.entry || (manifest.panes?.[localId]?.entry);
        if (!entry) throw new Error(`createSurfacePane('${localId}'): missing entry`);
        // Prefer lotus-resource:// under the package root so window.lotus mounts
        // (pane→host IPC). file:// is opaque and never gets the bridge.
        const absEntry = path.resolve(pluginDir, entry);
        const pluginRoot = path.resolve(pluginDir);
        if (absEntry !== pluginRoot && !absEntry.startsWith(pluginRoot + path.sep)) {
          throw new Error(`createSurfacePane('${localId}'): entry escapes plugin dir`);
        }
        const relEntry = entry.split(path.sep).join('/');
        surfaceUrl = `lotus-resource://localhost/plugins/${pluginId}/${relEntry}`;
      }
      // Always size from the live host window — each atrium session (game +
      // resolution) is its own layout; never restore geometry from a prior run.
      const saved = getPaneRect(profile, pluginId, localId);
      const def = options.defaultRect || manifest.panes?.[localId]?.defaultRect || {};
      const rect = clampRect(
        {
          x: def.x ?? 20,
          y: def.y ?? 20,
          width: def.width ?? 280,
          height: def.height ?? 200,
        },
        windowBounds(win)
      );
      const visibility = options.visibility || manifest.panes?.[localId]?.visibility || 'always';
      const interactive =
        options.interactive || manifest.panes?.[localId]?.interactive || 'overlay-only';
      let startVisible;
      if (visibility === 'overlay-only') {
        startVisible = shell.mode !== 'game';
      } else if (visibility === 'game-only') {
        startVisible = shell.mode === 'game' && saved?.visible !== false;
      } else {
        startVisible = saved?.visible !== false;
      }

      const pane = win.createPane(paneId, {
        url: surfaceUrl,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        zIndex,
        anchor: Anchor.None,
        visible: startVisible,
        pointerPassthrough: interactive === 'never',
      });

      // Inject AtriumPlugin bridge with staggered retries across startup load spikes.
      // Host→pane traffic uses lotus WS (atrium-plugin-host); evaluate_javascript is only for this bootstrap.
      const bridgeScript = `
        (function(){
          if (!document.documentElement.getAttribute('data-theme')) {
            document.documentElement.setAttribute('data-theme', ${JSON.stringify(
              typeof shell?.getTheme === 'function' ? shell.getTheme() : 'theme4'
            )});
          }
          if (window.AtriumPlugin && window.AtriumPlugin._lotusWired) return;
          const _h = window.AtriumPlugin && window.AtriumPlugin._h || {};
          const _pending = [];
          function lotusIpc() {
            return window.lotus?.ipc || window.lotus || null;
          }
          function flushPending() {
            const ipc = lotusIpc();
            if (!ipc || !ipc.send) return;
            while (_pending.length) {
              const m = _pending.shift();
              try { ipc.send(m.channel, m.data); } catch (e) {}
            }
          }
          function sendHost(channel, data) {
            const ipc = lotusIpc();
            const payload = {
              plugin: ${JSON.stringify(pluginId)},
              channel: channel,
              data: data
            };
            if (ipc && ipc.send) {
              ipc.send('atrium-plugin-ipc', payload);
              return;
            }
            _pending.push({ channel: 'atrium-plugin-ipc', data: payload });
          }
          function emitHost(ch, data) {
            const fns = _h[ch] || [];
            for (let i = 0; i < fns.length; i++) {
              try { fns[i](data); } catch (e) {}
            }
            // Skip CustomEvent once AtriumPlugin.on() handlers are wired — detail
            // clones retain MozJS arenas under continuous telemetry and double-fire.
            if (fns.length) return;
            try {
              window.dispatchEvent(new CustomEvent(
                'plugin:' + ${JSON.stringify(pluginId)} + ':' + ch,
                { detail: data }
              ));
            } catch (e) {}
          }
          window.AtriumPlugin = {
            id: ${JSON.stringify(pluginId)},
            pane: ${JSON.stringify(localId)},
            _h: _h,
            on(ch, fn) { (_h[ch] = _h[ch] || []).push(fn); },
            _emit(ch, data) { emitHost(ch, data); },
            send(ch, data) { sendHost(ch, data); },
            notify(opts) { sendHost('notify', opts || {}); },
            _lotusWired: false
          };
          function wireLotusHost() {
            const lotus = lotusIpc();
            if (!lotus || typeof lotus.on !== 'function' || window.AtriumPlugin._lotusWired) {
              return !!(lotus && lotus.send);
            }
            window.AtriumPlugin._lotusWired = true;
            // Eager WS so host→pane msgpack is not stuck in WS_PENDING.
            try {
              if (typeof lotus._connectWs === 'function') lotus._connectWs();
            } catch (e) {}
            lotus.on('atrium-plugin-host', function(msg) {
              if (!msg || typeof msg !== 'object') return;
              emitHost(msg.channel, msg.data);
            });
            lotus.on('atrium-pane-shown', function() {
              try { window.dispatchEvent(new Event('atrium-pane-shown')); } catch (e) {}
            });
            lotus.on('atrium-theme', function(msg) {
              try {
                if (msg && msg.theme) document.documentElement.setAttribute('data-theme', String(msg.theme));
              } catch (e) {}
            });
            lotus.on('atrium-shell-chrome', function(msg) {
              try {
                if (msg && msg.theme) document.documentElement.setAttribute('data-theme', String(msg.theme));
              } catch (e) {}
            });
            flushPending();
            return true;
          }
          let tries = 0;
          const wait = setInterval(function() {
            if (wireLotusHost() || ++tries > 50) clearInterval(wait);
          }, 100);
          wireLotusHost();
          // Shared theme + theme sync. Touch/pointer only — no spatial pad cursor.
          try {
            if (!document.getElementById('atrium-theme')) {
              const l = document.createElement('link');
              l.id = 'atrium-theme';
              l.rel = 'stylesheet';
              l.href = 'lotus-resource://localhost/ui/theme.css';
              document.head.appendChild(l);
            }
            if (!document.getElementById('atrium-theme-sync') && !window.__atriumThemeSyncInstalled) {
              const ts = document.createElement('script');
              ts.id = 'atrium-theme-sync';
              ts.src = 'lotus-resource://localhost/ui/theme_sync.js';
              (document.head || document.documentElement).appendChild(ts);
            }
          } catch (e) {}
          // Click-and-drag scrolling for interactive panes (handles Gamescope emulated touch).
          if (${JSON.stringify(interactive)} !== 'never') {
            try {
              if (!document.getElementById('atrium-drag-scroll')) {
                const s = document.createElement('script');
                s.id = 'atrium-drag-scroll';
                s.src = 'lotus-resource://localhost/ui/drag_scroll.js';
                (document.head || document.documentElement).appendChild(s);
              }
            } catch (e) {}
          }
          // Enforce air-gapped CSP on Servo surface panes when data_policy.egress === "none".
          if (${JSON.stringify(effectivePolicy?.egress === 'none')}) {
            try {
              if (!document.querySelector('meta[http-equiv="Content-Security-Policy"]')) {
                const m = document.createElement('meta');
                m.httpEquiv = 'Content-Security-Policy';
                m.content = "default-src 'self' lotus-resource: 'unsafe-inline' data:; connect-src 'none';";
                (document.head || document.documentElement).prepend(m);
              }
            } catch (e) {}
          }
        })();
      `;

      const injectTimers = [];
      let destroyed = false;

      function tryInjectBridge() {
        if (!pane || destroyed) return;
        try {
          pane.executeScript(bridgeScript);
        } catch (_) {}
      }

      // Schedule injection across cold startup / high CPU intervals (lotus-resource:// only)
      if (!isExternalUrl) {
        const delays = [80, 200, 450, 900, 1800, 3000];
        for (const d of delays) {
          injectTimers.push(setTimeout(tryInjectBridge, d));
        }
      }

      if (keepAliveWhenHidden && typeof pane.setKeepAliveWhenHidden === 'function') {
        pane.setKeepAliveWhenHidden(true);
      }
      if (gameModeTouch && typeof pane.setGameModeTouch === 'function') {
        pane.setGameModeTouch(true);
      }

      const meta = {
        localId,
        paneId,
        cleanupTimers() {
          destroyed = true;
          while (injectTimers.length) {
            clearTimeout(injectTimers.pop());
          }
        },
        layer,
        visibility,
        interactive,
        userVisible: startVisible,
        closeOnGameMode: !!options.closeOnGameMode,
        keepAliveWhenHidden,
        gameModeTouch,
        gameModeVisible: !!options.gameModeVisible,
        overlaySlot: options.overlaySlot || 'game_docked_sidebar',
        reposition: options.reposition,
        injectBridge: isExternalUrl ? null : tryInjectBridge,
      };
      panes.set(localId, { pane, meta });
      applyModeFlags(pane, meta, shell.mode);
      return wrapPaneHandle(localId, pane, meta);
    },

    async createExternalPane(localId, options = {}) {
      requirePermission('process:external-app', 'ctx.createExternalPane');
      const keepAliveWhenHidden = !!options.keepAliveWhenHidden;
      const gameModeTouch = !!options.gameModeTouch;
      if (keepAliveWhenHidden) {
        requirePermission('surface:background-alive', 'ctx.createExternalPane(keepAliveWhenHidden)');
      }
      if (gameModeTouch) {
        requirePermission('input:game-touch', 'ctx.createExternalPane(gameModeTouch)');
      }
      const paneId = resolvePaneId(localId, options);
      const layer = options.layer || 'drawer';
      const zIndex = zIndexForLayer(layer, options.zIndex);
      // Geometry is always recomputed for this host size (Discord drawer, etc.).
      // Profile only remembers userVisible — not x/y/w/h from another game/res.
      const saved = getPaneRect(profile, pluginId, localId);
      const def = options.defaultRect || {};
      const { x, y, width, height } = clampRect(
        {
          x: def.x ?? 0,
          y: def.y ?? 56,
          width: def.width ?? 400,
          height: def.height ?? 600,
        },
        windowBounds(win)
      );
      const visibility = options.visibility || 'overlay-only';
      const interactive = options.interactive || 'overlay-only';
      const startVisible =
        visibility === 'overlay-only' ? false : saved?.visible !== false;

      const dbus = options.dbus || {};
      const env =
        options.env && typeof options.env === 'object' && !Array.isArray(options.env)
          ? options.env
          : {};
      const clientOpts = resolveExternalClientOptions(
        { ...options, _winForReference: win },
        width,
        height
      );
      const pane = win.createExternalAppPane(paneId, {
        command: options.command,
        args: options.args || [],
        x,
        y,
        width,
        height,
        zIndex,
        anchor: Anchor.None,
        visible: startVisible,
        pointerPassthrough: interactive === 'never',
        clientSizing:
          clientOpts.clientSizing === 'fixed'
            ? { width: clientOpts.clientWidth, height: clientOpts.clientHeight }
            : 'dock',
        clientUpscale: clientOpts.clientUpscale,
        resizable: options.resizable,
        env,
        matchAppId: options.matchAppId || null,
        keepAliveWhenHidden,
        gameModeTouch,
        audioTag: options.audioTag || null,
        dbus: {
          notifications: dbus.notifications || 'off',
          notificationApps: Array.isArray(dbus.notificationApps)
            ? dbus.notificationApps
            : [],
        },
      });

      const meta = {
        localId,
        paneId,
        cleanupTimers() {
          destroyed = true;
          while (injectTimers.length) {
            clearTimeout(injectTimers.pop());
          }
        },
        layer,
        visibility,
        interactive,
        userVisible: saved?.visible === true,
        keepAliveWhenHidden,
        gameModeTouch,
        gameModeVisible: !!options.gameModeVisible,
        overlaySlot: options.overlaySlot || 'game_docked_sidebar',
        reposition: options.reposition,
        clientSizing: clientOpts.clientSizing,
        clientUpscale: clientOpts.clientUpscale,
      };
      panes.set(localId, { pane, meta });
      applyModeFlags(pane, meta, shell.mode);
      return wrapPaneHandle(localId, pane, meta);
    },

    _applyShellMode(mode) {
      for (const { pane, meta } of panes.values()) {
        applyModeFlags(pane, meta, mode);
      }
    },

    _onWindowResized() {
      for (const { pane, meta } of panes.values()) {
        try {
          if (typeof meta.reposition === 'function') {
            meta.reposition(pane, win);
          } else {
            // Absolute panes without a reposition hook still get clamped.
            const b = windowBounds(win);
            const cur = {
              x: pane._layout?.x ?? 0,
              y: pane._layout?.y ?? 0,
              width: pane._layout?.width ?? b.width,
              height: pane._layout?.height ?? b.height,
            };
            const next = clampRect(cur, b);
            if (
              next.x !== cur.x ||
              next.y !== cur.y ||
              next.width !== cur.width ||
              next.height !== cur.height
            ) {
              pane.setRect(next.x, next.y, next.width, next.height);
            }
          }
        } catch (e) {
          ctx.log('reposition failed:', e.message);
        }
      }
    },

    _handleHostIpc(channel, data) {
      const set = ipcHandlers.get(channel);
      if (!set) return;
      for (const fn of set) {
        try {
          fn(data);
        } catch (e) {
          ctx.log('ipc handler failed:', e.message);
        }
      }
    },
  };

  function wrapPaneHandle(localId, pane, meta) {
    return {
      id: meta.paneId,
      localId,
      get visible() {
        return pane.visible;
      },
      /**
       * Mirror visibility already applied by the host.
       * Must NOT call pane.setVisible — that re-enters SetPaneVisible.
       */
      syncHostVisible(v) {
        const want = !!v;
        meta.userVisible = want;
        pane.visible = want;
        // Host visibility sync — refit the drawer to the current host size so a
        // profile rect from a larger resolution cannot sit past the right edge.
        if (want && typeof meta.reposition === 'function') {
          try {
            meta.reposition(
              {
                setRect: (x, y, width, height) => {
                  pane.setRect(x, y, width, height);
                  setPaneRect(profile, pluginId, localId, {
                    x,
                    y,
                    width,
                    height,
                    visible: want,
                  });
                },
              },
              win
            );
            return;
          } catch (e) {
            ctx.log('syncHostVisible reposition failed:', e.message);
          }
        }
        setPaneRect(profile, pluginId, localId, {
          x: pane._layout?.x ?? 0,
          y: pane._layout?.y ?? 0,
          width: pane._layout?.width ?? 0,
          height: pane._layout?.height ?? 0,
          visible: want,
        });
      },
      setVisible(v) {
        if (meta.visibility === 'persistent' && shell.mode === 'game') {
          const wantGame = !!meta.gameModeVisible;
          if (pane.visible !== wantGame) pane.setVisible(wantGame);
          return;
        }
        const wasVisible = !!pane.visible;
        meta.userVisible = !!v;
        // If the user wants it shown while still in game mode, flip to overlay
        // first — otherwise overlay-only panes would be force-hidden and look
        // like "can't open/close Discord".
        if (meta.visibility === 'overlay-only' && meta.userVisible && shell.mode === 'game') {
          shell.setMode('overlay');
        }
        // Refit before show so a 1920-era saved drawer cannot open off-screen
        // on a 1600×900 (or gamescope-absorbed) host.
        if (meta.userVisible && typeof meta.reposition === 'function') {
          try {
            meta.reposition(
              {
                setRect: (x, y, width, height) => {
                  const cur = pane._layout;
                  if (
                    cur &&
                    cur.x === x &&
                    cur.y === y &&
                    cur.width === width &&
                    cur.height === height
                  ) {
                    return;
                  }
                  pane.setRect(x, y, width, height);
                  setPaneRect(profile, pluginId, localId, {
                    x,
                    y,
                    width,
                    height,
                    visible: meta.userVisible,
                  });
                },
              },
              win
            );
          } catch (e) {
            ctx.log('pre-show reposition failed:', e.message);
          }
        }
        if (meta.visibility === 'overlay-only' && shell.mode === 'game') {
          if (pane.visible) pane.setVisible(false);
        } else if (pane.visible !== !!meta.userVisible) {
          pane.setVisible(!!meta.userVisible);
        }
        // Visibility-only dock swaps: update in-memory profile without forcing
        // a geometry rewrite when the rect did not change.
        const lay = pane._layout || {};
        const prev = getPaneRect(profile, pluginId, localId);
        if (
          !prev ||
          prev.visible !== meta.userVisible ||
          prev.x !== (lay.x ?? 0) ||
          prev.y !== (lay.y ?? 0) ||
          prev.width !== (lay.width ?? 0) ||
          prev.height !== (lay.height ?? 0)
        ) {
          setPaneRect(profile, pluginId, localId, {
            x: lay.x ?? 0,
            y: lay.y ?? 0,
            width: lay.width ?? 0,
            height: lay.height ?? 0,
            visible: meta.userVisible,
          });
        }
        if (pane.visible && !wasVisible) {
          flushPaneAfterShow(pane, meta.paneId, meta);
        }
      },
      toggleVisibility() {
        const next = !(pane.visible || meta.userVisible);
        this.setVisible(next);
        return next;
      },
      setRect(x, y, width, height) {
        const next = clampRect({ x, y, width, height }, windowBounds(win));
        pane.setRect(next.x, next.y, next.width, next.height);
        setPaneRect(profile, pluginId, localId, {
          x: next.x,
          y: next.y,
          width: next.width,
          height: next.height,
          visible: meta.userVisible,
        });
      },
      setClientSize(width, height) {
        if (meta.clientSizing !== 'fixed' || typeof pane.setClientSize !== 'function') {
          return;
        }
        pane.setClientSize(width, height);
      },
      setKeepAliveWhenHidden(enabled) {
        requirePermission('surface:background-alive', 'pane.setKeepAliveWhenHidden');
        meta.keepAliveWhenHidden = !!enabled;
        if (typeof pane.setKeepAliveWhenHidden === 'function') {
          pane.setKeepAliveWhenHidden(meta.keepAliveWhenHidden);
        }
      },
      setGameModeTouch(enabled) {
        requirePermission('input:game-touch', 'pane.setGameModeTouch');
        meta.gameModeTouch = !!enabled;
        if (typeof pane.setGameModeTouch === 'function') {
          pane.setGameModeTouch(meta.gameModeTouch);
        }
      },
      setGameModeState({ visible, keepAlive, slot } = {}) {
        if (keepAlive !== undefined) {
          requirePermission('surface:background-alive', 'pane.setGameModeState(keepAlive)');
          meta.keepAliveWhenHidden = !!keepAlive;
        }
        if (visible !== undefined) {
          meta.gameModeVisible = !!visible;
        }
        if (slot) {
          meta.overlaySlot = slot;
        }
        applyModeFlags(pane, meta, shell.mode);
      },
      sendActivityHeartbeat(x = 8, y = 8) {
        requirePermission('surface:background-alive', 'pane.sendActivityHeartbeat');
        if (typeof pane.sendActivityHeartbeat === 'function') {
          pane.sendActivityHeartbeat(x, y);
        }
      },
      on() {
        /* WindowCreated deferred */
      },
      raw: pane,
    };
  }

  // Auto-create declarative surface panes from manifest (UI-only / default surfaces).
  // Skip when the host already registered this id through the SDK.
  ctx._autoMountManifestPanes = async () => {
    const decls = manifest.panes || {};
    for (const [localId, decl] of Object.entries(decls)) {
      if (decl.type === 'external') continue;
      if (panes.has(localId)) continue;
      if (decl.sdk === true) continue;
      await ctx.createSurfacePane(localId, {
        entry: decl.entry,
        defaultRect: decl.defaultRect,
        layer: decl.layer || 'hud',
        visibility: decl.visibility,
        interactive: decl.interactive,
      });
    }
  };

  ctx._disposeContext = () => {
    if (statsFlushTimer != null) {
      clearTimeout(statsFlushTimer);
      statsFlushTimer = null;
    }
    pendingStats = null;
    for (const localId of Array.from(panes.keys())) {
      try {
        ctx.destroyPane(localId);
      } catch (_) {}
    }
    panes.clear();
    ipcHandlers.clear();
    lastIpc.clear();
  };

  installPluginSdk(ctx);
  return ctx;
}

module.exports = { createPluginContext };
