'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDockController } = require('../lib/dock');

describe('dock headerActions', () => {
  it('stores and updates headerActions on dock slots', () => {
    let chromePushes = 0;
    const dock = createDockController(
      {
        mode: 'overlay',
        win: { _logicalWidth: 1280, _logicalHeight: 720 },
        _plugins: new Map(),
      },
      {
        pushChrome() {
          chromePushes++;
        },
      }
    );

    const actions = [{ id: 'settings', label: 'Settings', icon: '⚙', onClick() {} }];
    dock.addDockSlot({
      key: 'discord-sidecar:app',
      pluginId: 'discord-sidecar',
      localId: 'app',
      kind: 'pane',
      contentKind: 'external',
      label: 'Chat',
      headerLabel: 'Chat (Official Discord)',
      sortKey: 10,
      headerActions: actions,
    });

    const slot = dock.getSlot('discord-sidecar:app');
    assert.equal(slot.headerActions.length, 1);
    assert.equal(slot.headerActions[0].id, 'settings');

    const nav = dock.navChrome();
    assert.equal(nav.rows[0].type, 'plugin');
    assert.equal(nav.rows[0].label, 'Chat');
    assert.equal(dock.chromeSlots()[0].headerLabel, 'Chat (Official Discord)');
    assert.equal(nav.rows[0].actions.length, 1);
    assert.equal(nav.rows[0].actions[0].id, 'discord-sidecar:app:settings');
    assert.equal(nav.rows[0].actions[0].icon, '⚙');

    const prevPushes = chromePushes;
    dock.updateSlot('discord-sidecar:app', { headerActions: [], headerLabel: 'Chat (Vesktop)' });
    assert.equal(dock.chromeSlots()[0].headerLabel, 'Chat (Vesktop)');
    assert.equal(slot.headerActions.length, 0);
    assert.equal(dock.navChrome().rows[0].actions.length, 0);
    assert.equal(chromePushes, prevPushes + 1);
  });

  it('hides previous dock pane and notifies unfocus before awaiting lazy ensure()', async () => {
    function makePane() {
      const p = {
        visible: false,
        rect: null,
        setVisible(v) {
          p.visible = !!v;
        },
        setRect(x, y, width, height) {
          p.rect = { x, y, width, height };
        },
      };
      return p;
    }

    const scalingPane = makePane();
    let discordPane = null;
    const focusEvents = [];
    let chromePushes = 0;

    const plugins = new Map([
      [
        'scaling-sharpening',
        {
          ctx: {
            getPane(id) {
              return id === 'scaling' ? scalingPane : null;
            },
          },
        },
      ],
      [
        'discord-sidecar',
        {
          ctx: {
            getPane(id) {
              return id === 'app' ? discordPane : null;
            },
          },
        },
      ],
    ]);

    const dock = createDockController(
      {
        mode: 'overlay',
        win: { _logicalWidth: 1280, _logicalHeight: 720 },
        _plugins: plugins,
      },
      {
        pushChrome() {
          chromePushes++;
        },
      }
    );

    let resolveEnsure;
    const ensureCalled = new Promise((resolve) => {
      dock.addDockSlot({
        key: 'scaling-sharpening:scaling',
        pluginId: 'scaling-sharpening',
        localId: 'scaling',
        kind: 'pane',
        label: 'Scaling',
        sortKey: 10,
        onFocusChange(focused) {
          focusEvents.push(['scaling', focused]);
        },
      });
      dock.addDockSlot({
        key: 'discord-sidecar:app',
        pluginId: 'discord-sidecar',
        localId: 'app',
        kind: 'pane',
        contentKind: 'external',
        label: 'Chat',
        sortKey: 20,
        onFocusChange(focused) {
          focusEvents.push(['discord', focused]);
        },
        ensure() {
          resolve();
          return new Promise((r) => {
            resolveEnsure = () => {
              discordPane = makePane();
              r(discordPane);
            };
          });
        },
      });
    });

    await dock.selectDockSlot('scaling-sharpening:scaling');
    assert.equal(scalingPane.visible, true);
    assert.deepEqual(focusEvents, [['scaling', true]]);

    const pushesBeforeSwitch = chromePushes;
    const switchPromise = dock.selectDockSlot('discord-sidecar:app');
    await ensureCalled;

    // Wait a microtask tick for syncOverlays + pushChrome before ensure() resolves
    await Promise.resolve();

    assert.equal(scalingPane.visible, false);
    assert.deepEqual(focusEvents, [
      ['scaling', true],
      ['scaling', false],
    ]);
    assert.ok(chromePushes > pushesBeforeSwitch);

    resolveEnsure();
    await switchPromise;

    assert.equal(scalingPane.visible, false);
    assert.equal(discordPane.visible, true);
    assert.deepEqual(focusEvents, [
      ['scaling', true],
      ['scaling', false],
      ['discord', true],
    ]);
  });
});
