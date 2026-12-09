'use strict';

const { createBehaviorEngine } = require('./behavior');
const { SPRITE_SPEC } = require('./animator');

const SIZES = [96, 128, 164];
const PLACEMENTS = ['floor', 'bottom-right', 'bottom-left'];

const DEFAULTS = {
  enabled: true,
  placement: 'floor',
  size: 128,
  sensitivity: 1.0,
  sleepAfterSec: 25,
  opacity: 1.0,
  showMoodBadge: false,
};

function clamp(v, lo, hi, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const sizeNum = Math.round(Number(src.size));
  const size = SIZES.includes(sizeNum) ? sizeNum : DEFAULTS.size;
  const placement = PLACEMENTS.includes(src.placement) ? src.placement : DEFAULTS.placement;
  return {
    enabled: src.enabled !== false,
    placement,
    size,
    sensitivity: clamp(src.sensitivity, 0.5, 2.0, DEFAULTS.sensitivity),
    sleepAfterSec: Math.round(clamp(src.sleepAfterSec, 10, 60, DEFAULTS.sleepAfterSec)),
    opacity: clamp(src.opacity, 0.5, 1.0, DEFAULTS.opacity),
    showMoodBadge: !!src.showMoodBadge,
  };
}

function computeOverlaySize(win, cfg) {
  const hostW = Math.max(320, Number(win?._logicalWidth) || 1280);
  const spriteW = cfg.size;
  const spriteH = Math.round(spriteW * (SPRITE_SPEC.cropHeight / SPRITE_SPEC.cellWidth));
  const height = spriteH + 22;
  if (cfg.placement === 'floor') {
    return {
      width: Math.max(240, hostW - 32),
      height,
    };
  }
  return {
    width: spriteW + 28,
    height,
  };
}

function computeOverlayRect(win, cfg) {
  const hostW = Math.max(320, Number(win?._logicalWidth) || 1280);
  const hostH = Math.max(240, Number(win?._logicalHeight) || 720);
  const { width, height } = computeOverlaySize(win, cfg);
  const margin = 16;
  const y = Math.max(0, hostH - height - 8);
  if (cfg.placement === 'floor') {
    return { x: margin, y, width, height };
  }
  if (cfg.placement === 'bottom-left') {
    return { x: margin, y, width, height };
  }
  return { x: Math.max(margin, hostW - width - margin), y, width, height };
}

async function activate(ctx) {
  let cfg = normalizeConfig(ctx.storage.get('buddy', {}));
  const engine = createBehaviorEngine({
    sensitivity: cfg.sensitivity,
    sleepAfterSec: cfg.sleepAfterSec,
  });

  let activitySub = null;
  let lastSignalAt = 0;
  let lastIngestAt = 0;
  let lastTickAt = Date.now();
  let lastPushed = null;
  let lastStatePushAt = 0;
  let lastStatsPushAt = 0;
  let overlay = null;

  function settingsVisible() {
    const pane = ctx.getPane('settings');
    return !!(pane && pane.visible);
  }

  function petVisible() {
    const pane = ctx.getPane('pet');
    return !!(pane && pane.visible);
  }

  function pushConfig() {
    ctx.ipc.send('buddy-config', cfg);
  }

  function pushState(force = false) {
    const now = Date.now();
    const st = engine.getState();
    const targetQuant = Math.round(st.targetX * 20) / 20;
    const energyQuant = Math.round(st.energy * 5) / 5;
    const moodChanged =
      force ||
      !lastPushed ||
      lastPushed.mood !== st.mood ||
      lastPushed.overrideMood !== st.overrideMood;
    const kinematicsChanged =
      !moodChanged &&
      (Math.abs(lastPushed.targetX - targetQuant) >= 0.08 ||
        Math.abs(lastPushed.energy - energyQuant) >= 0.2);

    if (
      (petVisible() || settingsVisible() || force) &&
      (moodChanged || (kinematicsChanged && now - lastStatePushAt >= 500))
    ) {
      lastStatePushAt = now;
      lastPushed = {
        mood: st.mood,
        overrideMood: st.overrideMood,
        targetX: targetQuant,
        energy: energyQuant,
      };
      ctx.ipc.send('buddy-state', {
        mood: st.mood,
        energy: st.energy,
        targetX: st.targetX,
        targetY: st.targetY,
        overrideMood: st.overrideMood,
        quietSec: st.quietSec,
      });
    }

    if (settingsVisible() && (force || now - lastStatsPushAt >= 240)) {
      lastStatsPushAt = now;
      ctx.ipc.send('stats', {
        mood: st.mood,
        energy: st.energy,
        targetX: st.targetX,
        targetY: st.targetY,
        quietSec: st.quietSec,
        overrideMood: st.overrideMood,
        signals: st.signals,
      });
    }
  }

  function syncOverlayRect() {
    if (!overlay) return;
    const { width, height } = computeOverlaySize(ctx.shell.win, cfg);
    overlay.setRestSize({ width, height });
    overlay.setShown(cfg.enabled);
    if (ctx.shell.mode === 'game') {
      const pane = ctx.getPane('pet');
      if (pane && cfg.enabled) {
        const rect = computeOverlayRect(ctx.shell.win, cfg);
        try {
          pane.setRect(rect.x, rect.y, rect.width, rect.height);
        } catch (_) {}
      }
    }
  }

  function syncProbeSubscription() {
    if (cfg.enabled && !activitySub) {
      if (ctx.telemetry && typeof ctx.telemetry.onGameActivity === 'function') {
        lastSignalAt = Date.now();
        lastIngestAt = 0;
        activitySub = ctx.telemetry.onGameActivity(
          (signals) => {
            const now = Date.now();
            const dtSec = lastIngestAt > 0 ? (now - lastIngestAt) / 1000 : 0.25;
            lastIngestAt = now;
            lastSignalAt = now;
            engine.ingest(signals, dtSec);
            pushState(false);
          },
          { intervalMs: 250 }
        );
      }
    } else if (!cfg.enabled && activitySub) {
      activitySub.dispose();
      activitySub = null;
    }
  }

  overlay = await ctx.registerGameOverlay({
    id: 'pet',
    entry: 'ui/index.html',
    anchor: 'bottom-right',
    ...computeOverlaySize(ctx.shell.win, cfg),
    defaultVisible: cfg.enabled,
    layoutRect: (win) => computeOverlayRect(win, cfg),
  });

  await ctx.registerContribution({
    id: 'settings',
    label: 'Oggy',
    icon: '◆',
    sortKey: 95,
    content: { kind: 'servo', entry: 'ui/settings.html' },
    input: { mode: 'pointer' },
    onFocusChange(focused) {
      if (focused) {
        pushConfig();
        pushState(true);
      }
    },
  });

  if (typeof ctx.registerAction === 'function') {
    ctx.registerAction({
      id: 'toggle',
      label: 'Oggy',
      icon: '◆',
      badge: () => (cfg.enabled ? 'ON' : 'OFF'),
      onTap() {
        cfg = normalizeConfig(Object.assign({}, cfg, { enabled: !cfg.enabled }));
        ctx.storage.set('buddy', cfg);
        syncOverlayRect();
        syncProbeSubscription();
        pushConfig();
        pushState(true);
      },
    });
  }

  ctx.ipc.on('get', () => {
    pushConfig();
    pushState(true);
  });

  ctx.ipc.on('set', (partial) => {
    if (!partial || typeof partial !== 'object') return;
    cfg = normalizeConfig(Object.assign({}, cfg, partial));
    ctx.storage.set('buddy', cfg);
    engine.setConfig({
      sensitivity: cfg.sensitivity,
      sleepAfterSec: cfg.sleepAfterSec,
    });
    syncOverlayRect();
    syncProbeSubscription();
    pushConfig();
    pushState(true);
  });

  ctx.ipc.on('override-mood', (payload) => {
    const m = payload && payload.mood;
    const dur = payload && payload.durationSec != null ? Number(payload.durationSec) : 10;
    engine.setOverrideMood(m, dur);
    pushState(true);
  });

  const onResize = () => {
    syncOverlayRect();
  };
  if (ctx.shell.win && typeof ctx.shell.win.on === 'function') {
    ctx.shell.win.on('resized', onResize);
    ctx.shell.win.on('resize', onResize);
  }

  const tickTimer = setInterval(() => {
    const now = Date.now();
    const dtSec = Math.max(0.05, Math.min(1.0, (now - lastTickAt) / 1000));
    lastTickAt = now;
    if (!cfg.enabled) return;

    // If no game activity sample arrived recently (e.g. game stopped presenting),
    // decay signals smoothly so quiet sleep timers continue advancing.
    if (now - lastSignalAt >= 450) {
      engine.tick(dtSec);
    }
    pushState(false);
  }, 250);
  if (typeof tickTimer.unref === 'function') tickTimer.unref();

  ctx._buddyCleanup = () => {
    clearInterval(tickTimer);
    if (activitySub) {
      activitySub.dispose();
      activitySub = null;
    }
    if (ctx.shell.win && typeof ctx.shell.win.off === 'function') {
      ctx.shell.win.off('resized', onResize);
      ctx.shell.win.off('resize', onResize);
    }
  };
  if (Array.isArray(ctx._sdkDisposables)) {
    ctx._sdkDisposables.push({ dispose: ctx._buddyCleanup });
  }

  syncOverlayRect();
  syncProbeSubscription();
  setTimeout(() => {
    pushConfig();
    pushState(true);
  }, 400);
  ctx.log('atrium-buddy active');
}

async function deactivate(ctx) {
  if (ctx && typeof ctx._buddyCleanup === 'function') {
    try {
      ctx._buddyCleanup();
    } catch (_) {}
    ctx._buddyCleanup = null;
  }
  if (ctx && typeof ctx.disposeAll === 'function') ctx.disposeAll();
}

module.exports = {
  activate,
  deactivate,
  normalizeConfig,
  computeOverlaySize,
  computeOverlayRect,
};
