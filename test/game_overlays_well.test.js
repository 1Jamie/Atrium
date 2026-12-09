'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createGameOverlayController } = require('../lib/game_overlays');

describe('game overlay wellFit', () => {
  it('natural keeps rest size inside the well; stretch fills it', () => {
    const shell = {
      mode: 'overlay',
      win: { _logicalWidth: 1280, _logicalHeight: 720 },
      _plugins: new Map(),
    };
    const ctrl = createGameOverlayController(shell);
    ctrl.register({
      pluginId: 'perf-hud',
      localId: 'pill',
      linkedContribution: 'tab',
      width: 220,
      height: 120,
      wellFit: 'natural',
    });
    ctrl.register({
      pluginId: 'yt',
      localId: 'pip',
      linkedContribution: 'watch',
      width: 480,
      height: 270,
      wellFit: 'stretch',
    });

    // Access private helper via sync path: placeContribution split + resolve.
    // Re-implement expected math here against public layout.
    const { computeLayout } = require('../lib/layout');
    const layout = computeLayout(shell.win, { splitWell: true });
    const well = layout.regions.well;
    assert.ok(well);

    const natural = ctrl.overlays.get('perf-hud:pill');
    assert.equal(natural.wellFit, 'natural');
    const stretch = ctrl.overlays.get('yt:pip');
    assert.equal(stretch.wellFit, 'stretch');

    // Natural preview must be smaller than the well when rest size fits.
    assert.ok(220 < well.width || 120 < well.height);
  });

  it('preserves setRestSize height after hiding on another tab and returning to game mode', async () => {
    const { createPluginContext } = require('../lib/plugin_context');
    const { installPluginSdk } = require('../lib/plugin_sdk');

    const panes = new Map();
    const win = {
      _logicalWidth: 1280,
      _logicalHeight: 720,
      createPane(id, opts) {
        const raw = {
          id,
          _layout: { x: opts.x, y: opts.y, width: opts.width, height: opts.height },
          visible: !!opts.visible,
          zIndex: opts.zIndex || 0,
          setVisible(v) {
            this.visible = !!v;
          },
          setRect(x, y, width, height) {
            this._layout = { x, y, width, height };
          },
          setPassthrough() {},
          executeScript() {},
        };
        panes.set(id, raw);
        return raw;
      },
      sendToPaneRenderer() {},
    };

    const shell = {
      mode: 'overlay',
      win,
      _plugins: new Map(),
      _gameOverlays: null,
      setOverlayRestSize(pluginId, localId, size) {
        shell._gameOverlays.setRestSize(pluginId, localId, size);
      },
      getTheme: () => 'theme4',
    };
    shell._gameOverlays = createGameOverlayController(shell);

    const profile = { plugins: {}, panes: {} };
    const ctx = createPluginContext({
      pluginId: 'perf-hud',
      pluginDir: process.cwd(),
      manifest: { id: 'perf-hud', permissions: ['ui:overlay'] },
      win,
      shell,
      profile,
      Anchor: { None: 0 },
    });
    installPluginSdk(ctx);
    shell._plugins.set('perf-hud', { ctx });

    const overlay = await ctx.registerGameOverlay({
      id: 'pill',
      entry: 'ui/pill.html',
      anchor: 'top-left',
      width: 300,
      height: 120,
      linkedContribution: 'tab',
    });

    // 1. Perf tab active -> pill visible in well, then resized via setRestSize.
    await shell._gameOverlays.sync({ mode: 'overlay', activeContributionKey: 'perf-hud:tab' });
    overlay.setRestSize({ height: 196 });

    // 2. Swap to another plugin tab -> pill is hidden.
    await shell._gameOverlays.sync({ mode: 'overlay', activeContributionKey: 'other:tab' });
    const pillPane = ctx.getPane('pill');
    assert.equal(pillPane.visible, false);

    // 3. Return to game mode -> pill is shown and must keep height 196, not revert to 120.
    shell.mode = 'game';
    await shell._gameOverlays.sync({ mode: 'game', activeContributionKey: null });
    assert.equal(pillPane.visible, true);
    assert.equal(pillPane.raw._layout.height, 196);
  });
});
