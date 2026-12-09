'use strict';

const { anchorRect } = require('./bounds');

const DEFAULT_HUD_W = 220;
const DEFAULT_HUD_H = 72;
/** @deprecated footer chrome removed; kept for callers that still read the export */
const FOOTER_CHROME = 0;

function disposable(fn) {
  let done = false;
  return {
    dispose() {
      if (done) return;
      done = true;
      try {
        fn();
      } catch (_) {}
    },
  };
}

/**
 * Attach registerContribution / registerGameOverlay / registerAction onto a PluginContext.
 */
function installPluginSdk(ctx) {
  if (!ctx || ctx.registerContribution) return ctx;
  const shell = ctx._rawShell || ctx.shell;
  const disposables = [];
  ctx._sdkDisposables = disposables;

  function requirePerm(perm, apiName) {
    if (typeof ctx._requirePermission === 'function') {
      ctx._requirePermission(perm, apiName);
    }
  }

  function track(d) {
    disposables.push(d);
    return d;
  }

  /**
   * Host-owned content contribution (nav cell). No coordinates.
   * content.kind: 'servo' | 'external'
   */
  ctx.registerContribution = async function registerContribution(spec = {}) {
    const id = spec.id;
    if (!id) throw new Error('registerContribution: missing id');
    const content = spec.content || {};
    const kind = content.kind || (content.entry ? 'servo' : content.command ? 'external' : null);
    if (kind !== 'servo' && kind !== 'external') {
      throw new Error(`registerContribution('${id}'): content.kind must be servo|external`);
    }
    requirePerm(kind === 'external' ? 'process:external-app' : 'ui:dock', `ctx.registerContribution(${kind})`);

    const slotKey = `${ctx.id}:${id}`;
    let ensure = null;

    if (kind === 'servo') {
      const entry = content.entry || spec.entry;
      if (!entry) throw new Error(`registerContribution('${id}'): servo needs entry`);
      let inflightEnsure = null;
      ensure = async () => {
        const existing = ctx.getPane(id);
        if (existing) return existing;
        if (inflightEnsure) return inflightEnsure;
        inflightEnsure = (async () => {
          const initialRect =
            (typeof shell.computeContributionRect === 'function' &&
              shell.computeContributionRect(slotKey, shell.win)) ||
            { x: 0, y: 0, width: 320, height: 240 };
          await ctx.createSurfacePane(id, {
            entry,
            defaultRect: initialRect,
            layer: 'drawer',
            visibility: 'overlay-only',
            interactive: 'overlay-only',
            reposition(p, w) {
              if (typeof shell.placeContributionPane === 'function') {
                shell.placeContributionPane(slotKey, p, w);
              }
            },
          });
          const pane = ctx.getPane(id);
          if (pane) pane.setVisible(false);
          return pane;
        })().finally(() => {
          inflightEnsure = null;
        });
        return inflightEnsure;
      };
      if (content.lazy === false) {
        await ensure();
      }
    } else {
      ensure = async () => {
        if (ctx.getPane(id)) return ctx.getPane(id);
        if (typeof content.ensure === 'function') {
          return content.ensure();
        }
        const spawn = content.spawn || content;
        const initialRect =
          (typeof shell.computeContributionRect === 'function' &&
            shell.computeContributionRect(slotKey, shell.win)) ||
          { x: 0, y: 0, width: 400, height: 600 };
        return ctx.createExternalPane(id, {
          command: spawn.command || spawn.cmd,
          args: spawn.args || [],
          env: spawn.env || {},
          defaultRect: initialRect,
          layer: 'drawer',
          visibility: 'overlay-only',
          interactive: 'overlay-only',
          clientSizing: spawn.clientSizing || content.clientSizing || 'dock',
          clientUpscale: spawn.clientUpscale || content.clientUpscale,
          dbus: spawn.dbus || content.dbus,
          reposition(p, w) {
            if (typeof shell.placeContributionPane === 'function') {
              shell.placeContributionPane(slotKey, p, w);
            }
          },
        });
      };
      if (content.lazy === false) {
        await ensure();
      }
    }

    shell.addDockSlot({
      key: slotKey,
      pluginId: ctx.id,
      localId: id,
      kind: kind === 'external' ? 'pane' : 'tab',
      contentKind: kind,
      label: spec.label || spec.title || id,
      headerLabel: spec.headerLabel || null,
      icon: spec.icon || null,
      sortKey: spec.sortKey != null ? spec.sortKey : spec.order != null ? spec.order : 100,
      order: spec.sortKey != null ? spec.sortKey : spec.order != null ? spec.order : 100,
      input: spec.input || { mode: kind === 'external' ? 'raw' : 'pointer' },
      headerActions: Array.isArray(spec.headerActions) ? spec.headerActions : [],
      onFocusChange: spec.onFocusChange || null,
      ensure,
    });

    const handle = {
      id: slotKey,
      dispose() {
        try {
          shell.removeDockSlot(slotKey);
        } catch (_) {}
        try {
          ctx.destroyPane(id);
        } catch (_) {}
      },
      update(partial = {}) {
        if (typeof shell.updateDockSlot === 'function') {
          shell.updateDockSlot(slotKey, partial);
        }
      },
      focus() {
        if (typeof shell.selectDockSlot === 'function') {
          return shell.selectDockSlot(slotKey);
        }
        return Promise.resolve();
      },
    };
    return track(handle);
  };

  /**
   * Game-mode floating surface. Plugin owns rest rect; shell owns well/hide.
   */
  ctx.registerGameOverlay = async function registerGameOverlay(spec = {}) {
    requirePerm('ui:overlay', 'ctx.registerGameOverlay');
    const id = spec.id || 'overlay';
    const entry = spec.entry;
    if (!entry) throw new Error('registerGameOverlay: missing entry');
    const anchor = spec.anchor || 'top-left';
    let restWidth = spec.width != null ? spec.width : null;
    let restHeight = spec.height != null ? spec.height : null;
    const win = shell.win;

    function computeRestRect(w = win) {
      if (typeof spec.layoutRect === 'function') {
        const r = Object.assign({}, spec.layoutRect(w));
        if (restWidth != null) r.width = restWidth;
        if (restHeight != null) r.height = restHeight;
        return r;
      }
      return anchorRect(w, anchor, restWidth || DEFAULT_HUD_W, restHeight || DEFAULT_HUD_H, {
        topChrome: 0,
        bottomChrome: 0,
        margin: 16,
      });
    }

    const layoutRect = (w = win) => computeRestRect(w);

    const rect = layoutRect(win);
    await ctx.createSurfacePane(id, {
      entry,
      defaultRect: rect,
      layer: 'hud',
      visibility: 'game-only',
      interactive: 'never',
      reposition(p, w) {
        // Only apply rest rect while in game mode; shell owns well placement.
        if (shell.mode !== 'game') return;
        const next = computeRestRect(w);
        p.setRect(next.x, next.y, next.width, next.height);
      },
    });

    if (typeof ctx._markGameOverlayPane === 'function') {
      ctx._markGameOverlayPane(id);
    }

    if (spec.defaultVisible === false) {
      const pane = ctx.getPane(id);
      if (pane) pane.setVisible(false);
    }

    if (shell._gameOverlays) {
      shell._gameOverlays.register({
        pluginId: ctx.id,
        localId: id,
        linkedContribution: spec.linkedContribution || null,
        anchor,
        width: restWidth || DEFAULT_HUD_W,
        height: restHeight || DEFAULT_HUD_H,
        layoutRect,
        wellFit: spec.wellFit === 'stretch' ? 'stretch' : 'natural',
        enabled: spec.defaultVisible !== false,
      });
    }

    const handle = {
      id: `${ctx.id}:${id}`,
      dispose() {
        try {
          if (shell._gameOverlays) shell._gameOverlays.unregister(ctx.id, id);
        } catch (_) {}
        try {
          ctx.destroyPane(id);
        } catch (_) {}
      },
      setRestSize(size = {}) {
        if (size && size.width != null) restWidth = size.width;
        if (size && size.height != null) restHeight = size.height;
        if (typeof shell.setOverlayRestSize === 'function') {
          shell.setOverlayRestSize(ctx.id, id, size);
        }
      },
      setShown(on) {
        if (shell._gameOverlays && typeof shell._gameOverlays.setEnabled === 'function') {
          shell._gameOverlays.setEnabled(ctx.id, id, !!on);
        }
        const pane = ctx.getPane(id);
        if (!on && pane) {
          try { pane.setVisible(false); } catch (_) {}
        }
        if (shell._dock && typeof shell._dock.syncOverlays === 'function') {
          shell._dock.syncOverlays({ animate: false }).catch(() => {});
        }
      },
    };
    return track(handle);
  };

  /**
   * Persistent surface contribution supporting Overlay modal placement,
   * Game Mode docked placement, background keep-alive, and passive Game Mode touch.
   */
  ctx.registerPersistentSurface = async function registerPersistentSurface(spec = {}) {
    const id = spec.id;
    if (!id) throw new Error('registerPersistentSurface: missing id');
    const kind = spec.kind || (spec.url ? 'servo-webview' : 'external');
    if (kind !== 'servo-webview' && kind !== 'external') {
      throw new Error(`registerPersistentSurface('${id}'): kind must be servo-webview|external`);
    }
    requirePerm(
      kind === 'external' ? 'process:external-app' : 'ui:dock',
      `ctx.registerPersistentSurface(${kind})`
    );
    if (kind === 'servo-webview') {
      requirePerm('webview:persistent-session', 'ctx.registerPersistentSurface(servo-webview)');
    }
    const keepAliveWhenHidden = spec.keepAliveWhenHidden !== false;
    const gameModeTouch = spec.gameModeTouch !== false;
    let gameModeVisible = !!spec.visibleInGameMode;
    let overlaySlot = spec.overlaySlot || 'modal_well';
    let keepAliveState = keepAliveWhenHidden;

    if (keepAliveWhenHidden) {
      requirePerm('surface:background-alive', 'ctx.registerPersistentSurface(keepAliveWhenHidden)');
    }
    if (gameModeTouch) {
      requirePerm('input:game-touch', 'ctx.registerPersistentSurface(gameModeTouch)');
    }

    const slotKey = `${ctx.id}:${id}`;
    const reposition = (p, w) => {
      if (typeof shell.placeContributionPane === 'function') {
        shell.placeContributionPane(slotKey, p, w);
      }
    };

    let ensure = null;
    if (kind === 'servo-webview') {
      ensure = async () => {
        if (ctx.getPane(id)) return ctx.getPane(id);
        const created = await ctx.createSurfacePane(id, {
          url: spec.url,
          defaultRect: { x: 0, y: 0, width: 420, height: 320 },
          layer: 'drawer',
          visibility: 'persistent',
          interactive: 'overlay-only',
          keepAliveWhenHidden: keepAliveState,
          gameModeTouch,
          gameModeVisible,
          overlaySlot,
          reposition,
        });
        const pane = created || ctx.getPane(id);
        if (pane && shell.mode !== 'game') pane.setVisible(false);
        return pane;
      };
    } else {
      ensure = async () => {
        if (ctx.getPane(id)) return ctx.getPane(id);
        return ctx.createExternalPane(id, {
          command: spec.command,
          args: spec.args || [],
          env: spec.env || {},
          matchAppId: spec.matchAppId || null,
          audioTag: spec.audioTag || null,
          defaultRect: { x: 0, y: 0, width: 420, height: 600 },
          layer: 'drawer',
          visibility: 'persistent',
          interactive: 'overlay-only',
          clientSizing: spec.clientSizing || 'dock',
          clientUpscale: spec.clientUpscale,
          dbus: spec.dbus,
          keepAliveWhenHidden: keepAliveState,
          gameModeTouch,
          gameModeVisible,
          overlaySlot,
          reposition,
        });
      };
    }

    const settingsPaneId = `${id}:settings`;
    let settingsOpen = false;
    let slotFocused = false;

    const getMainPane = () => ctx.getPane(id);
    const hideSettingsPane = () => {
      const sp = ctx.getPane(settingsPaneId);
      if (sp && sp.visible) {
        try { sp.setVisible(false); } catch (_) {}
      }
    };

    shell.addDockSlot({
      key: slotKey,
      pluginId: ctx.id,
      localId: id,
      kind: kind === 'external' ? 'pane' : 'tab',
      contentKind: kind === 'external' ? 'external' : 'servo',
      label: spec.label || spec.title || id,
      headerLabel: spec.headerLabel || null,
      icon: spec.icon || null,
      sortKey: spec.sortKey != null ? spec.sortKey : 100,
      order: spec.sortKey != null ? spec.sortKey : 100,
      input: spec.input || { mode: kind === 'external' ? 'raw' : 'pointer' },
      headerActions: Array.isArray(spec.headerActions) ? spec.headerActions : [],
      onFocusChange(focused) {
        slotFocused = !!focused;
        if (settingsOpen) {
          settingsOpen = false;
          hideSettingsPane();
        }
        if (typeof spec.onFocusChange === 'function') {
          spec.onFocusChange(slotFocused);
        }
      },
      ensure,
    });

    if ((kind === 'servo-webview' && spec.lazy !== true) || (kind === 'external' && spec.lazy === false)) {
      const created = await ensure();
      if (created && shell.mode !== 'game' && typeof shell.placeContributionPane === 'function') {
        shell.placeContributionPane(slotKey, created, shell.win);
      }
    }

    const handle = {
      id: slotKey,
      paneId: `plugin:${ctx.id}:${id}`,
      async setSettingsOpen(open) {
        const want = !!open;
        if (want) {
          if (!spec.settingsEntry) {
            throw new Error(`registerPersistentSurface('${id}'): settingsEntry not configured`);
          }
          if (!slotFocused && typeof shell.selectDockSlot === 'function') {
            await shell.selectDockSlot(slotKey);
          }
          const main = getMainPane();
          if (main && main.visible) {
            try { main.setVisible(false); } catch (_) {}
          }
          let settingsPane = ctx.getPane(settingsPaneId);
          if (!settingsPane) {
            settingsPane = await ctx.createSurfacePane(settingsPaneId, {
              entry: spec.settingsEntry,
              defaultRect: { x: 0, y: 0, width: 480, height: 640 },
              layer: 'drawer',
              visibility: 'overlay-only',
              interactive: 'overlay-only',
              closeOnGameMode: true,
              reposition(p, w) {
                if (typeof shell.placeContributionPane === 'function') {
                  shell.placeContributionPane(slotKey, p, w);
                }
              },
            });
          }
          if (settingsPane) {
            if (typeof shell.placeContributionPane === 'function') {
              shell.placeContributionPane(slotKey, settingsPane, shell.win);
            }
            settingsPane.setVisible(true);
          }
          settingsOpen = true;
          if (typeof shell.pushShellChrome === 'function') {
            shell.pushShellChrome({ immediate: true });
          }
          return;
        }

        settingsOpen = false;
        hideSettingsPane();
        if (shell.mode !== 'game' && slotFocused) {
          let main = getMainPane();
          if (!main && typeof ensure === 'function') {
            await ensure();
            main = getMainPane();
          }
          if (main) {
            if (typeof shell.placeContributionPane === 'function') {
              shell.placeContributionPane(slotKey, main, shell.win);
            }
            main.setVisible(true);
            try {
              if (main.raw && typeof main.raw.focus === 'function') {
                main.raw.focus();
              }
            } catch (_) {}
          }
        }
        if (typeof shell.pushShellChrome === 'function') {
          shell.pushShellChrome({ immediate: true });
        }
      },
      setGameModeState({ visible, keepAlive, slot } = {}) {
        if (visible !== undefined) gameModeVisible = !!visible;
        if (keepAlive !== undefined) keepAliveState = !!keepAlive;
        if (slot) overlaySlot = slot;
        const pane = ctx.getPane(id);
        if (pane && typeof pane.setGameModeState === 'function') {
          pane.setGameModeState({
            visible: gameModeVisible,
            keepAlive: keepAliveState,
            slot: overlaySlot,
          });
        }
      },
      sendActivityHeartbeat(x = 8, y = 8) {
        const pane = ctx.getPane(id);
        if (pane && typeof pane.sendActivityHeartbeat === 'function') {
          pane.sendActivityHeartbeat(x, y);
        }
      },
      update(partial = {}) {
        if (typeof shell.updateDockSlot === 'function') {
          shell.updateDockSlot(slotKey, partial);
        }
      },
      focus() {
        if (typeof shell.selectDockSlot === 'function') {
          return shell.selectDockSlot(slotKey);
        }
        return Promise.resolve();
      },
      dispose() {
        settingsOpen = false;
        try {
          shell.removeDockSlot(slotKey);
        } catch (_) {}
        try {
          ctx.destroyPane(settingsPaneId);
        } catch (_) {}
        try {
          ctx.destroyPane(id);
        } catch (_) {}
      },
    };
    return track(handle);
  };

  /**
   * Pin a quick action in the bottom-right socket (max 3 shown).
   */
  ctx.registerAction = function registerAction(spec = {}) {
    requirePerm('ui:action', 'ctx.registerAction');
    if (!spec.id) throw new Error('registerAction: missing id');
    if (typeof shell.registerHotbarAction !== 'function') {
      throw new Error('registerAction: shell socket unavailable');
    }
    const rec = shell.registerHotbarAction({
      id: `${ctx.id}:${spec.id}`,
      pluginId: ctx.id,
      label: spec.label || spec.id,
      icon: spec.icon || null,
      badge: spec.badge != null ? spec.badge : null,
      onTap: typeof spec.onTap === 'function' ? spec.onTap : () => {},
    });
    return track(rec);
  };

  /**
   * Subscribe to a shell event. Returned disposable is also dropped by disposeAll.
   * Controller / pad actions are not a shell event plugins can subscribe to.
   */
  ctx.subscribe = function subscribe(event, handler) {
    if (!event || typeof handler !== 'function') {
      throw new Error('subscribe: event and handler required');
    }
    shell.on(event, handler);
    return track(
      disposable(() => {
        shell.off(event, handler);
      })
    );
  };

  ctx.disposeAll = function disposeAll() {
    while (disposables.length) {
      const d = disposables.pop();
      try {
        d.dispose();
      } catch (_) {}
    }
    if (typeof ctx._disposeContext === 'function') {
      try {
        ctx._disposeContext();
      } catch (_) {}
    }
  };

  return ctx;
}

module.exports = {
  installPluginSdk,
  disposable,
  FOOTER_CHROME,
  DEFAULT_HUD_W,
  DEFAULT_HUD_H,
};
