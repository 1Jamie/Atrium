'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULTS,
  clampConfig,
  resolveUpscaleConfig,
  writeProfileGame,
  readProfileGame,
  labelForBadge,
  parseMode,
  parseAnime4kMode,
  parseAnime4kTier,
} = require('../lib/upscale');

test('upscale parsing helpers', () => {
  assert.equal(parseMode('anime4k'), 'anime4k');
  assert.equal(parseMode('a4k'), 'anime4k');
  assert.equal(parseMode('sgsr'), 'sgsr');
  assert.equal(parseMode('asgsr'), 'asgsr');
  assert.equal(parseMode('a-sgsr'), 'asgsr');
  assert.equal(parseMode('a_sgsr'), 'asgsr');
  assert.equal(parseMode('fsr1'), 'fsr1');
  assert.equal(parseMode('off'), 'off');
  assert.equal(parseMode('invalid'), null);

  assert.equal(parseAnime4kMode('a'), 'a');
  assert.equal(parseAnime4kMode('Mode_B'), 'b');
  assert.equal(parseAnime4kMode('C'), 'c');
  assert.equal(parseAnime4kMode('x'), null);

  assert.equal(parseAnime4kTier('s'), 's');
  assert.equal(parseAnime4kTier('fast'), 's');
  assert.equal(parseAnime4kTier('m'), 'm');
  assert.equal(parseAnime4kTier('balanced'), 'm');
  assert.equal(parseAnime4kTier('l'), 'l');
  assert.equal(parseAnime4kTier('high'), 'l');
  assert.equal(parseAnime4kTier('vl'), 'vl');
  assert.equal(parseAnime4kTier('ul'), 'ul');
  assert.equal(parseAnime4kTier('unknown'), null);
});

test('clampConfig with Anime4K', () => {
  const base = clampConfig({});
  assert.equal(base.mode, 'off');
  assert.equal(base.anime4kMode, 'a');
  assert.equal(base.anime4kTier, 'm');
  assert.equal(base.anime4kPlusA, false);
  assert.equal(base.asgsrVarianceFloor, DEFAULTS.asgsrVarianceFloor);
  assert.equal(base.asgsrVarianceCeil, DEFAULTS.asgsrVarianceCeil);
  assert.equal(base.asgsrDiagWeight, DEFAULTS.asgsrDiagWeight);
  assert.equal(base.asgsrDitherAmp, DEFAULTS.asgsrDitherAmp);

  const custom = clampConfig({
    mode: 'anime4k',
    anime4kMode: 'b',
    anime4kTier: 'l',
    anime4kPlusA: true,
    sharpenRcas: true,
  });
  assert.equal(custom.mode, 'anime4k');
  assert.equal(custom.anime4kMode, 'b');
  assert.equal(custom.anime4kTier, 'l');
  assert.equal(custom.anime4kPlusA, true);
  assert.equal(custom.sharpenRcas, true);
});

test('clampConfig with Petal-SR (asgsr) knobs', () => {
  assert.equal(DEFAULTS.asgsrVarianceFloor, 0.02);
  assert.equal(DEFAULTS.asgsrVarianceCeil, 0.07);
  assert.equal(DEFAULTS.asgsrDiagWeight, 0.45);
  assert.equal(DEFAULTS.asgsrDitherAmp, 0.3);
  assert.equal(DEFAULTS.asgsrTangentShift, 0.4);
  assert.equal(DEFAULTS.asgsrEdgeSharpness, 0.9);
  assert.equal(DEFAULTS.asgsrPerceptualNoise, false);
  assert.equal(DEFAULTS.asgsrPerceptualNoiseAmp, 0.03);
  assert.equal(DEFAULTS.rcasSharpnessStops, 0.15);

  const ok = clampConfig({
    mode: 'asgsr',
    asgsrVarianceFloor: 0.02,
    asgsrVarianceCeil: 0.08,
    asgsrDiagWeight: 0.35,
    asgsrDitherAmp: 1.25,
    asgsrTangentShift: 0.5,
    asgsrEdgeSharpness: 0.6,
  });
  assert.equal(ok.mode, 'asgsr');
  assert.equal(ok.asgsrVarianceFloor, 0.02);
  assert.equal(ok.asgsrVarianceCeil, 0.08);
  assert.equal(ok.asgsrDiagWeight, 0.35);
  assert.equal(ok.asgsrDitherAmp, 1.25);
  assert.equal(ok.asgsrTangentShift, 0.5);
  assert.equal(ok.asgsrEdgeSharpness, 0.6);

  const clamped = clampConfig({
    mode: 'asgsr',
    asgsrVarianceFloor: -1,
    asgsrVarianceCeil: 9,
    asgsrDiagWeight: 4,
    asgsrDitherAmp: Number.NaN,
    asgsrTangentShift: 4,
    asgsrEdgeSharpness: Number.NaN,
  });
  // Invalid (<0 / NaN) resets to defaults; oversize clamps to max.
  assert.equal(clamped.asgsrVarianceFloor, DEFAULTS.asgsrVarianceFloor);
  assert.equal(clamped.asgsrVarianceCeil, 0.15);
  assert.equal(clamped.asgsrDiagWeight, 1);
  assert.equal(clamped.asgsrDitherAmp, DEFAULTS.asgsrDitherAmp);
  assert.equal(clamped.asgsrTangentShift, 1);
  assert.equal(clamped.asgsrEdgeSharpness, DEFAULTS.asgsrEdgeSharpness);

  const noiseOff = clampConfig({ mode: 'asgsr', asgsrPerceptualNoise: false });
  assert.equal(noiseOff.asgsrPerceptualNoise, false);
  const noiseAmp = clampConfig({ mode: 'asgsr', asgsrPerceptualNoiseAmp: 0.5 });
  assert.equal(noiseAmp.asgsrPerceptualNoiseAmp, 0.1);

  const ordered = clampConfig({
    mode: 'asgsr',
    asgsrVarianceFloor: 0.09,
    asgsrVarianceCeil: 0.02,
  });
  assert.equal(ordered.asgsrVarianceFloor, 0.09);
  assert.equal(ordered.asgsrVarianceCeil, 0.09);
});

test('labelForBadge formatting for Anime4K', () => {
  assert.equal(parseMode('petal-sr'), 'asgsr');
  assert.equal(DEFAULTS.asgsrVarianceFloor, 0.02);
  assert.equal(DEFAULTS.asgsrVarianceCeil, 0.07);
  assert.equal(DEFAULTS.asgsrDiagWeight, 0.45);
  assert.equal(DEFAULTS.asgsrTangentShift, 0.4);
  assert.equal(DEFAULTS.asgsrEdgeSharpness, 0.9);
  assert.equal(DEFAULTS.asgsrDitherAmp, 0.3);
  assert.equal(DEFAULTS.asgsrPerceptualNoise, false);

  assert.equal(labelForBadge({ mode: 'asgsr' }), 'Petal-SR');
  assert.equal(labelForBadge({ mode: 'asgsr', sharpenRcas: true }), 'Petal-SR+CAS');
  assert.equal(
    labelForBadge({ mode: 'anime4k', anime4kMode: 'a', anime4kTier: 'm' }),
    'A4K A (M)'
  );
  assert.equal(
    labelForBadge({ mode: 'anime4k', anime4kMode: 'b', anime4kTier: 's', anime4kPlusA: true }),
    'A4K B+A (S)'
  );
  assert.equal(
    labelForBadge({
      mode: 'anime4k',
      anime4kMode: 'c',
      anime4kTier: 'l',
      sharpenRcas: true,
    }),
    'A4K C (L)+CAS'
  );
  assert.equal(
    labelForBadge({
      mode: 'anime4k',
      anime4kMode: 'a',
      anime4kTier: 'vl',
      anime4kPlusA: true,
      sharpenRcas: true,
    }),
    'A4K A+A (VL)+CAS'
  );
});

test('resolveUpscaleConfig with CLI flags', () => {
  const profile = { games: {} };
  const res = resolveUpscaleConfig({
    profile,
    gameLabel: 'TestGame',
    cli: {
      upscale: 'anime4k',
      anime4kMode: 'b',
      anime4kTier: 's',
      anime4kPlusA: true,
    },
  });
  assert.equal(res.source, 'cli');
  assert.equal(res.launchOverride, true);
  assert.equal(res.config.mode, 'anime4k');
  assert.equal(res.config.anime4kMode, 'b');
  assert.equal(res.config.anime4kTier, 's');
  assert.equal(res.config.anime4kPlusA, true);
});

test('profile persistence for Anime4K', () => {
  const profile = { games: {} };
  const saved = writeProfileGame(profile, 'Cyberpunk 2077', {
    mode: 'anime4k',
    anime4kMode: 'a',
    anime4kTier: 'l',
    anime4kPlusA: true,
  });
  assert.equal(saved.mode, 'anime4k');
  assert.equal(saved.anime4kTier, 'l');

  const loaded = readProfileGame(profile, 'Cyberpunk 2077');
  assert.deepEqual(loaded, saved);
});
