'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  defaultSettings,
  resolveSettings,
  defaultProfile,
  resetProfile,
  defaultKeybinds,
} = require('../lib/profile');

describe('profile settings', () => {
  it('provides expected defaults', () => {
    const s = defaultSettings();
    assert.equal(s.theme, 'theme4');
    assert.equal(s.touchNative, true);
    assert.equal(s.touchDebounceMs, 200);
    assert.equal(s.touchRotation, 'auto');
    assert.equal(s.evdevMouse, true);
    assert.equal(s.mouseSensitivity, 1.0);
    assert.equal(s.pacing, 'auto');
  });

  it('clamps and normalizes invalid values in resolveSettings', () => {
    const resolved = resolveSettings({
      settings: {
        theme: 'THEME1',
        touchNative: false,
        touchDebounceMs: 99999,
        touchRotation: 'bad',
        evdevMouse: 0,
        mouseSensitivity: 12.5,
        pacing: 'VRR',
      },
    });
    assert.equal(resolved.theme, 'theme1');
    assert.equal(resolveSettings({ settings: { theme: 'THEME3' } }).theme, 'theme3');
    assert.equal(resolveSettings({ settings: { theme: 'THEME4' } }).theme, 'theme4');
    assert.equal(resolveSettings({ settings: { theme: 'THEME5' } }).theme, 'theme5');
    assert.equal(resolved.touchNative, false);
    assert.equal(resolved.touchDebounceMs, 2000);
    assert.equal(resolved.touchRotation, 'auto');
    assert.equal(resolved.evdevMouse, false);
    assert.equal(resolved.mouseSensitivity, 5.0);
    assert.equal(resolved.pacing, 'vrr');
  });

  it('resetProfile restores settings, keybinds, plugins, games, and panes in-place', () => {
    const p = {
      version: 2,
      mode: 'overlay',
      plugins: { 'perf-hud': { enabled: false, storage: { foo: 1 } } },
      games: { EldenRing: { mode: 'sgsr' } },
      keybinds: { 'toggle-mode': { key: 'F9' } },
      settings: { touchNative: false, pacing: 'fixed' },
      hotbar: ['static-crosshair:toggle'],
      panes: { 'x:y': { x: 1, y: 2, width: 3, height: 4, visible: true } },
    };
    const out = resetProfile(p);
    assert.equal(out, p);
    assert.deepEqual(p.plugins, {});
    assert.deepEqual(p.games, {});
    assert.deepEqual(p.hotbar, []);
    assert.deepEqual(p.panes, {});
    assert.deepEqual(p.keybinds, defaultKeybinds());
    assert.deepEqual(p.settings, defaultSettings());
    assert.deepEqual(p, defaultProfile());
  });
});
