'use strict';

const PICKER_W = 420;
const PICKER_H = 280;

function findResolveScreenCastPick(shell) {
  if (shell && typeof shell.resolveScreenCastPick === 'function') {
    return (id, accepted) => shell.resolveScreenCastPick(id, accepted);
  }
  // Prefer an already-loaded native/lotus export (SEA already dlopened .node).
  const cache = require.cache || {};
  for (const key of Object.keys(cache)) {
    const exp = cache[key] && cache[key].exports;
    if (exp && typeof exp.resolveScreenCastPick === 'function') {
      return (id, accepted) => exp.resolveScreenCastPick(id, !!accepted);
    }
  }
  // Last resort: absolute .node next to atrium-host (may fail if NAPI already loaded).
  const path = require('path');
  const root = process.env.ATRIUM_ROOT || path.dirname(process.execPath);
  for (const name of ['lotus.linux-x64-gnu.node', 'lotus.linux-arm64-gnu.node']) {
    const p = path.join(root, name);
    try {
      const native = require(p);
      if (typeof native.resolveScreenCastPick === 'function') {
        return (id, accepted) => native.resolveScreenCastPick(id, !!accepted);
      }
    } catch (_) {}
  }
  return null;
}

function resolveScreenCastPick(shell, id, accepted) {
  const fn = findResolveScreenCastPick(shell);
  if (!fn) {
    throw new Error('resolveScreenCastPick missing — rebuild atrium / @lotus-gui/core');
  }
  return fn(id, accepted);
}

function pickerRect(win) {
  const w = Math.max(1, win._logicalWidth || win.width || 1280);
  const h = Math.max(1, win._logicalHeight || win.height || 720);
  const width = Math.min(PICKER_W, Math.max(320, w - 48));
  const height = Math.min(PICKER_H, Math.max(220, h - 48));
  return {
    x: Math.max(24, Math.floor((w - width) / 2)),
    y: Math.max(24, Math.floor((h - height) / 2)),
    width,
    height,
  };
}

async function activate(ctx) {
  const win = ctx.shell.win;
  let activeId = null;
  let restoreMode = null;

  async function ensurePickerPane() {
    const existing = typeof ctx.getPane === 'function' ? ctx.getPane('picker') : null;
    if (existing) return existing;
    const p = await ctx.createSurfacePane('picker', {
      entry: 'ui/index.html',
      defaultRect: pickerRect(win),
      layer: 'shell',
      zIndex: 995,
      // Always painted; interactive even in game mode so Go Live can consent.
      visibility: 'always',
      interactive: 'always',
      reposition(pane, w) {
        const next = pickerRect(w);
        pane.setRect(next.x, next.y, next.width, next.height);
      },
    });
    return p || (typeof ctx.getPane === 'function' ? ctx.getPane('picker') : null);
  }

  function hidePicker() {
    const p = typeof ctx.getPane === 'function' ? ctx.getPane('picker') : null;
    if (p) {
      try {
        p.setVisible(false);
      } catch (_) {}
    }
    if (typeof ctx.destroyPane === 'function') {
      try {
        ctx.destroyPane('picker');
      } catch (_) {}
    }
    if (restoreMode && typeof ctx.shell.setMode === 'function') {
      try {
        ctx.shell.setMode(restoreMode);
      } catch (_) {}
    }
    restoreMode = null;
    activeId = null;
  }

  function resolve(accepted) {
    const id = activeId;
    if (!id) return;
    activeId = null;
    try {
      resolveScreenCastPick(ctx.shell, id, !!accepted);
    } catch (e) {
      ctx.log('resolveScreenCastPick failed:', e && e.message);
    }
    hidePicker();
  }

  ctx.ipc.on('share', () => resolve(true));
  ctx.ipc.on('cancel', () => resolve(false));

  const onPick = async (payload) => {
    const id = payload && payload.id;
    if (!id) return;
    // Replace any in-flight pick.
    if (activeId && activeId !== id) {
      try {
        resolveScreenCastPick(ctx.shell, activeId, false);
      } catch (_) {}
    }
    activeId = id;

    // Release host pointer grab so the modal can receive clicks in Game Mode.
    if (typeof ctx.shell.setMode === 'function') {
      const mode = ctx.shell.mode;
      if (mode === 'game') {
        restoreMode = 'game';
        try {
          ctx.shell.setMode('overlay');
        } catch (_) {}
      }
    }

    const pane = await ensurePickerPane();
    if (!pane) return;

    const next = pickerRect(win);
    try {
      pane.setRect(next.x, next.y, next.width, next.height);
      pane.setVisible(true);
      pane.setPassthrough(false);
    } catch (_) {}

    ctx.ipc.send('prompt', {
      id,
      appId: (payload && payload.appId) || '',
      sources: (payload && payload.sources) || [],
    });
  };

  ctx.subscribe('screencast-pick', onPick);
  ctx.log('screencast picker ready');
}

async function deactivate(ctx) {
  if (ctx && typeof ctx.disposeAll === 'function') ctx.disposeAll();
}

module.exports = { activate, deactivate };
