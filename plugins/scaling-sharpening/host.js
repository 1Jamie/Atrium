'use strict';

async function activate(ctx) {
  await ctx.registerContribution({
    id: 'scaling',
    label: 'Scaling',
    icon: '◈',
    sortKey: 30,
    content: { kind: 'servo', entry: 'ui/index.html' },
    input: { mode: 'pointer' },
  });

  function pushState() {
    const cfg = ctx.shell.getUpscale ? ctx.shell.getUpscale() : {};
    ctx.ipc.send('upscale-state', cfg);
  }

  ctx.ipc.on('upscale-get', () => pushState());
  ctx.ipc.on('upscale-set', (partial) => {
    if (!partial || typeof partial !== 'object') return;
    if (typeof ctx.shell.applyUpscale === 'function') {
      const next = ctx.shell.applyUpscale(partial, { persist: true });
      ctx.ipc.send('upscale-state', next);
      let details = next.mode;
      if (next.mode === 'anime4k') {
        details += ` (${next.anime4kMode.toUpperCase()}${next.anime4kPlusA ? '+A' : ''}, ${next.anime4kTier.toUpperCase()})`;
      } else if (next.mode === 'asgsr') {
        details += ` (floor=${Number(next.asgsrVarianceFloor).toFixed(3)} ceil=${Number(next.asgsrVarianceCeil).toFixed(3)} diag=${Number(next.asgsrDiagWeight).toFixed(2)} tangent=${Number(next.asgsrTangentShift).toFixed(2)} bite=${Number(next.asgsrEdgeSharpness).toFixed(2)} dither=${Number(next.asgsrDitherAmp).toFixed(2)} noise=${next.asgsrPerceptualNoise !== false ? Number(next.asgsrPerceptualNoiseAmp).toFixed(2) : 'off'})`;
      }
      if (next.sharpenRcas) details += ' +rcas';
      ctx.log('upscale →', details);
    }
  });

  ctx.subscribe('upscale-changed', (cfg) => {
    ctx.ipc.send('upscale-state', cfg);
  });

  if (typeof ctx.registerAction === 'function') {
    const UPSCALE_MODES = ['off', 'sgsr', 'asgsr', 'fsr1'];
    const UPSCALE_LABELS = {
      off: 'OFF',
      sgsr: 'SGSR',
      asgsr: 'A-SGSR',
      fsr1: 'FSR1',
    };
    const A4K_MODES = ['a', 'b', 'c'];
    const A4K_TIERS = ['s', 'm', 'l'];
    const PACING_MODES = ['auto', 'vrr', 'fixed'];
    ctx.registerAction({
      id: 'cycle-upscale',
      label: 'Upscaler',
      icon: '◈',
      badge: () => {
        const cur = ctx.shell.getUpscale ? ctx.shell.getUpscale() : {};
        if (cur.mode === 'anime4k') return 'OFF';
        return UPSCALE_LABELS[cur.mode] || 'OFF';
      },
      onTap() {
        if (typeof ctx.shell.applyUpscale !== 'function') return;
        const cur = ctx.shell.getUpscale ? ctx.shell.getUpscale() : {};
        const idx = UPSCALE_MODES.indexOf(cur.mode || 'off');
        // Leaving Anime4K via the standard cycler turns A4K off and steps into SGSR.
        const nextMode = idx < 0 ? 'sgsr' : UPSCALE_MODES[(idx + 1) % UPSCALE_MODES.length];
        const next = ctx.shell.applyUpscale({ mode: nextMode }, { persist: true });
        ctx.ipc.send('upscale-state', next);
      },
    });
    ctx.registerAction({
      id: 'toggle-anime4k',
      label: 'Anime4K',
      icon: '◆',
      badge: () => {
        const cur = ctx.shell.getUpscale ? ctx.shell.getUpscale() : {};
        return cur.mode === 'anime4k' ? 'ON' : 'OFF';
      },
      onTap() {
        if (typeof ctx.shell.applyUpscale !== 'function') return;
        const cur = ctx.shell.getUpscale ? ctx.shell.getUpscale() : {};
        const nextMode = cur.mode === 'anime4k' ? 'off' : 'anime4k';
        const next = ctx.shell.applyUpscale({ mode: nextMode }, { persist: true });
        ctx.ipc.send('upscale-state', next);
      },
    });
    ctx.registerAction({
      id: 'cycle-a4k-mode',
      label: 'A4K Mode',
      icon: '▤',
      badge: () => {
        const cur = ctx.shell.getUpscale ? ctx.shell.getUpscale() : {};
        return String(cur.anime4kMode || 'a').toUpperCase();
      },
      onTap() {
        if (typeof ctx.shell.applyUpscale !== 'function') return;
        const cur = ctx.shell.getUpscale ? ctx.shell.getUpscale() : {};
        const idx = A4K_MODES.indexOf(cur.anime4kMode || 'a');
        const nextMode = A4K_MODES[(idx + 1) % A4K_MODES.length];
        const next = ctx.shell.applyUpscale({ anime4kMode: nextMode }, { persist: true });
        ctx.ipc.send('upscale-state', next);
      },
    });
    ctx.registerAction({
      id: 'cycle-a4k-tier',
      label: 'A4K Tier',
      icon: '◉',
      badge: () => {
        const cur = ctx.shell.getUpscale ? ctx.shell.getUpscale() : {};
        return String(cur.anime4kTier || 'm').toUpperCase();
      },
      onTap() {
        if (typeof ctx.shell.applyUpscale !== 'function') return;
        const cur = ctx.shell.getUpscale ? ctx.shell.getUpscale() : {};
        const idx = A4K_TIERS.indexOf(cur.anime4kTier || 'm');
        const nextTier = A4K_TIERS[(idx + 1) % A4K_TIERS.length];
        const next = ctx.shell.applyUpscale({ anime4kTier: nextTier }, { persist: true });
        ctx.ipc.send('upscale-state', next);
      },
    });
    ctx.registerAction({
      id: 'toggle-rcas',
      label: 'RCAS Sharpen',
      icon: '✦',
      badge: () => {
        const cur = ctx.shell.getUpscale ? ctx.shell.getUpscale() : {};
        return cur.sharpenRcas ? 'ON' : 'OFF';
      },
      onTap() {
        if (typeof ctx.shell.applyUpscale !== 'function') return;
        const cur = ctx.shell.getUpscale ? ctx.shell.getUpscale() : {};
        const next = ctx.shell.applyUpscale({ sharpenRcas: !cur.sharpenRcas }, { persist: true });
        ctx.ipc.send('upscale-state', next);
      },
    });
    ctx.registerAction({
      id: 'cycle-pacing',
      label: 'Frame Pacing',
      icon: '◷',
      badge: () => {
        const cur = ctx.shell.getPacing ? ctx.shell.getPacing() : null;
        return cur ? String(cur).toUpperCase() : 'AUTO';
      },
      onTap() {
        if (typeof ctx.shell.setPacing !== 'function') return;
        const cur = ctx.shell.getPacing ? ctx.shell.getPacing() : 'auto';
        const idx = PACING_MODES.indexOf(cur);
        const next = PACING_MODES[(idx + 1) % PACING_MODES.length];
        ctx.shell.setPacing(next);
      },
    });
  }

  setTimeout(pushState, 400);
  ctx.log('scaling-sharpening contribution active');
}

async function deactivate(ctx) {
  if (ctx && typeof ctx.disposeAll === 'function') ctx.disposeAll();
}

module.exports = { activate, deactivate };
