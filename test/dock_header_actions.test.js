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
});
