'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');

const { getBackdropBlurPreset, createThemeHelper } = require('../lib/shell_theme');
const { createHotbarHelper } = require('../lib/shell_hotbar');
const { buildConsentPayload, createConsentHelper } = require('../lib/shell_consent');
const { registerShellSettingsIpc } = require('../lib/shell_settings_ipc');

test('shell_theme — backdrop blur presets and pane theme broadcast', () => {
  assert.equal(getBackdropBlurPreset('theme1').passes, 2);
  assert.equal(getBackdropBlurPreset('theme4').passes, 3);
  assert.equal(getBackdropBlurPreset('theme2'), null);

  const blurs = [];
  const sent = [];
  const win = {
    setPaneBackdropBlur: (id, cfg) => blurs.push([id, cfg]),
    sendToPaneRenderer: (id, ch, payload) => sent.push([id, ch, payload]),
  };
  const shellApi = new EventEmitter();
  shellApi.getTheme = () => 'theme4';
  shellApi._plugins = new Map([['p1', { ctx: { _listPaneIds: () => ['plugin_p1'] } }]]);

  let emitted = null;
  shellApi.on('theme', (e) => {
    emitted = e.theme;
  });

  const { pushThemeToAllPanes } = createThemeHelper({ win, shellApi });
  pushThemeToAllPanes();

  assert.equal(emitted, 'theme4');
  assert.ok(blurs.some(([id, cfg]) => id === 'main' && cfg && cfg.passes === 3));
  assert.ok(sent.some(([id, ch, p]) => id === 'plugin_p1' && ch === 'atrium-theme' && p.theme === 'theme4'));
});

test('shell_hotbar — pins up to 5 actions and builds picker payload', () => {
  const sent = [];
  const win = {
    sendToPaneRenderer: (id, ch, payload) => sent.push([id, ch, payload]),
  };
  const shellApi = {
    mode: 'game',
    _hotbarPickerPane: {},
    _hotbarPickerOpen: false,
    _hotbarActions: [
      { id: 'perf:toggle', label: 'Perf', badge: () => 'L2' },
      { id: 'scale:cycle', label: 'Scale', badge: 'SGSR' },
    ],
    setMode(m) {
      this.mode = m;
    },
  };
  const profile = { hotbar: ['perf:toggle', 'a', 'b', 'c', 'd', 'extra'] };
  let pinned = 0;
  let pushed = 0;
  const helper = createHotbarHelper({
    win,
    shellApi,
    profile,
    pinShellChrome: () => {
      pinned++;
    },
    pushShellChrome: () => {
      pushed++;
    },
  });

  assert.deepEqual(helper.pinnedHotbarIds(), ['perf:toggle', 'a', 'b', 'c', 'd']);
  assert.equal(helper.pinnedHotbarActions().length, 1);

  shellApi.openHotbarPicker();
  assert.equal(shellApi.mode, 'overlay');
  assert.equal(shellApi._hotbarPickerOpen, true);
  assert.equal(pinned, 1);
  assert.equal(pushed, 1);
  assert.equal(sent[0][1], 'atrium-hotbar-picker-state');
  assert.equal(sent[0][2].actions[0].badge, 'L2');

  shellApi.closeHotbarPicker();
  assert.equal(shellApi._hotbarPickerOpen, false);
});

test('shell_consent — builds payload and runs launch consent queue', () => {
  const ipcMain = new EventEmitter();
  const sent = [];
  const shellApi = {
    mode: 'game',
    _pluginStates: new Map([['buddy', { status: 'pending-consent' }]]),
    openSettings() {
      this._opened = true;
    },
    closeSettings() {
      this._closed = true;
    },
    setMode(m) {
      this.mode = m;
    },
  };
  const profile = { plugins: {} };
  const manifest = {
    id: 'buddy',
    name: 'Buddy',
    version: '0.5.0',
    data_policy: { egress: 'none' },
  };
  const sec = {
    protectedPermissions: ['ui:overlay'],
    standardPermissions: ['storage'],
    airgapViolation: false,
    warnings: [],
  };

  const payload = buildConsentPayload(manifest, sec, (id) => ({ title: id }), { pluginId: 'buddy' });
  assert.equal(payload.id, 'buddy');
  assert.equal(payload.protectedPermissions[0].title, 'ui:overlay');

  const consent = createConsentHelper({
    ipcMain,
    shellApi,
    profile,
    saveProfile: () => {},
    analyzeSecurity: () => sec,
    consentSignature: () => 'sig-1',
    needsLaunchPrompt: () => true,
    describePermission: (id) => ({ title: id }),
    getPluginList: () => [{ id: 'buddy', manifest, security: sec, bundled: true }],
    pushSettingsState: () => {},
    sendToSettings: (ch, p) => sent.push([ch, p]),
  });

  consent.triggerLaunchConsentCheck();
  assert.equal(shellApi._opened, true);
  assert.equal(consent.getLaunchConsentPrompt().plugins.length, 1);

  ipcMain.emit('atrium-launch-consent-action', { action: 'review' });
  assert.equal(consent.hasActiveLaunchQueue(), true);
  assert.equal(sent[0][0], 'atrium-plugin-consent-required');
  assert.equal(sent[0][1].queueIndex, 1);
  assert.equal(sent[0][1].queueTotal, 1);

  consent.advanceLaunchConsentQueue();
  assert.equal(consent.hasActiveLaunchQueue(), false);
  assert.equal(shellApi._closed, true);
  assert.equal(shellApi.mode, 'game');
});

test('shell_settings_ipc — ready handshakes push picker and settings state', () => {
  const ipcMain = new EventEmitter();
  let themes = 0;
  let settings = 0;
  let pickers = 0;

  registerShellSettingsIpc({
    ipcMain,
    win: {},
    shellApi: {},
    Anchor: {},
    layout: {},
    profile: { plugins: {} },
    resolveSettings: () => ({}),
    saveProfile: () => {},
    resetProfile: () => {},
    defaultKeybinds: {},
    analyzeSecurity: () => ({}),
    consentSignature: () => '',
    diffPermissionEscalation: () => ({ escalated: false }),
    activatePlugin: async () => {},
    deactivatePlugin: async () => {},
    stagePluginSource: async () => ({}),
    commitStagedPlugin: () => '',
    removeInstalledPlugin: () => {},
    mirrorPluginResource: () => {},
    removePluginResource: () => {},
    purgePluginRequireCache: () => {},
    fetchReleases: async () => [],
    pickUpdateCandidate: () => null,
    getPluginList: () => [],
    refreshPluginList: () => {},
    applySettingsToWindow: () => {},
    pushThemeToAllPanes: () => {
      themes++;
    },
    pushSettingsState: () => {
      settings++;
    },
    sendToSettings: () => {},
    pushShellChrome: () => {},
    finishSettingsClose: () => {},
    installHostHotkeys: () => {},
    setCapturingHotkey: () => {},
    pinnedHotbarIds: () => [],
    pushHotbarPickerState: () => {
      pickers++;
    },
    consent: {},
    defaultUpscaleConfig: () => ({}),
  });

  ipcMain.emit('atrium-hotbar-picker-ready');
  assert.equal(themes, 1);
  assert.equal(pickers, 1);
  assert.equal(settings, 0);

  ipcMain.emit('atrium-settings-ready');
  assert.equal(themes, 2);
  assert.equal(pickers, 1);
  assert.equal(settings, 1);
});
