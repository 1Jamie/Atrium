'use strict';

async function activate(ctx) {
  await ctx.registerContribution({
    id: 'scaling',
    label: 'Scaling',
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

  setTimeout(pushState, 400);
  ctx.log('scaling-sharpening contribution active');
}

async function deactivate(ctx) {
  if (ctx && typeof ctx.disposeAll === 'function') ctx.disposeAll();
}

module.exports = { activate, deactivate };
