'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const {
  PermissionDeniedError,
  validateManifest,
  analyzeSecurity,
  resolveGrantedPermissions,
  diffPermissionEscalation,
  consentSignature,
  needsLaunchPrompt,
} = require('../lib/plugin_permissions');
const { createPluginContext } = require('../lib/plugin_context');
const { loadPlugins, unloadPlugins } = require('../lib/plugin_manager');

let _xdgTmp = null;
let _prevXdg = null;

before(() => {
  _xdgTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-perm-xdg-'));
  _prevXdg = {
    config: process.env.XDG_CONFIG_HOME,
    cache: process.env.XDG_CACHE_HOME,
    data: process.env.XDG_DATA_HOME,
  };
  process.env.XDG_CONFIG_HOME = path.join(_xdgTmp, 'config');
  process.env.XDG_CACHE_HOME = path.join(_xdgTmp, 'cache');
  process.env.XDG_DATA_HOME = path.join(_xdgTmp, 'data');
});

after(() => {
  if (_prevXdg.config === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = _prevXdg.config;
  if (_prevXdg.cache === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = _prevXdg.cache;
  if (_prevXdg.data === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = _prevXdg.data;
  if (_xdgTmp) fs.rmSync(_xdgTmp, { recursive: true, force: true });
});

describe('plugin manifest strict data_policy and permissions', () => {
  it('rejects missing data_policy or missing explicit "none" fields', () => {
    const noPolicy = validateManifest({
      id: 'my-widget',
      version: '0.1.0',
      permissions: ['ui:dock'],
    });
    assert.equal(noPolicy.ok, false);
    assert.ok(noPolicy.errors.some((e) => e.includes('data_policy block is required')));

    const noEgress = validateManifest({
      id: 'my-widget',
      version: '0.1.0',
      permissions: ['ui:dock'],
      data_policy: {
        persistence: 'none',
        local_derived_signals: 'none',
      },
    });
    assert.equal(noEgress.ok, false);
    assert.ok(
      noEgress.errors.some((e) =>
        e.includes('data_policy.egress must be explicitly defined or set to "none"')
      )
    );

    const badActivity = validateManifest({
      id: 'my-widget',
      version: '0.1.0',
      permissions: ['telemetry:game-activity'],
      data_policy: {
        egress: 'none',
        persistence: 'none',
        local_derived_signals: 'none',
      },
    });
    assert.equal(badActivity.ok, false);
    assert.ok(badActivity.errors.some((e) => e.includes('local_derived_signals')));
  });

  it('flags air-gap violation when telemetry:game-activity is combined with network egress', () => {
    const manifest = {
      id: 'led-bridge',
      version: '1.0.0',
      permissions: ['ui:dock', 'telemetry:game-activity'],
      data_policy: {
        egress: ['127.0.0.1'],
        persistence: 'none',
        local_derived_signals: ['game-activity-18x36'],
      },
    };
    const v = validateManifest(manifest);
    assert.equal(v.ok, true);
    const sec = analyzeSecurity(v.normalized, { isBundled: false });
    assert.equal(sec.airgapViolation, true);
    assert.equal(sec.requiresConsent, true);
    assert.ok(sec.warnings[0].includes('CRITICAL AIR-GAP WARNING'));
  });

  it('requires consent for atrium-buddy and downloaded plugins, auto-grants core bundled shell modules', () => {
    const buddy = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../plugins/atrium-buddy/plugin.json'), 'utf8')
    );
    const buddyGrant = resolveGrantedPermissions(buddy, null, { isBundled: true });
    assert.equal(buddyGrant.allowed, false);
    assert.deepEqual(buddyGrant.missingProtected, ['telemetry:game-activity']);

    const scaling = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../plugins/scaling-sharpening/plugin.json'), 'utf8')
    );
    const scalingGrant = resolveGrantedPermissions(scaling, null, { isBundled: true });
    assert.equal(scalingGrant.allowed, true);
    assert.equal(scalingGrant.granted.has('shell:control'), true);

    const discordLike = {
      id: 'discord-sidecar',
      version: '0.5.0',
      permissions: ['ui:dock', 'process:external-app'],
      data_policy: { egress: ['discord.com'], persistence: 'filesystem', local_derived_signals: 'none' },
    };
    const discordGrant = resolveGrantedPermissions(discordLike, null, { isBundled: false });
    assert.equal(discordGrant.allowed, false);
    assert.deepEqual(discordGrant.missingProtected, ['process:external-app']);
  });

  it('validates all 6 bundled plugin manifests', () => {
    const pluginsDir = path.resolve(__dirname, '../plugins');
    for (const name of fs.readdirSync(pluginsDir)) {
      const m = JSON.parse(fs.readFileSync(path.join(pluginsDir, name, 'plugin.json'), 'utf8'));
      const res = validateManifest(m);
      assert.equal(res.ok, true, `${name} failed validation: ${res.errors.join(', ')}`);
    }
  });

  it('detects permission escalation on updates', () => {
    const prevEntry = {
      grantedPermissions: ['ui:dock', 'process:external-app'],
      egressPolicy: ['discord.com'],
      airgapAcknowledged: false,
    };
    const same = diffPermissionEscalation(prevEntry, {
      id: 'discord-sidecar',
      version: '0.5.1',
      permissions: ['ui:dock', 'ui:overlay', 'process:external-app'],
      data_policy: { egress: ['discord.com'], persistence: 'filesystem', local_derived_signals: 'none' },
    });
    assert.equal(same.escalated, false);

    const escalated = diffPermissionEscalation(prevEntry, {
      id: 'discord-sidecar',
      version: '0.6.0',
      permissions: ['ui:dock', 'process:external-app', 'telemetry:game-activity'],
      data_policy: {
        egress: ['discord.com'],
        persistence: 'filesystem',
        local_derived_signals: ['game-activity-18x36'],
      },
    });
    assert.equal(escalated.escalated, true);
    assert.deepEqual(escalated.newProtected, ['telemetry:game-activity']);
    assert.equal(escalated.newAirgapViolation, true);
  });

  it('triggers launch prompt for undecided plugins and suppresses re-prompting after dismissal unless perms escalate', () => {
    const buddy = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../plugins/atrium-buddy/plugin.json'), 'utf8')
    );
    assert.equal(needsLaunchPrompt(buddy, undefined, { isBundled: true }), true);

    const droppedIn = {
      id: 'dropped-plugin',
      version: '1.0.0',
      permissions: ['ui:dock', 'process:external-app'],
      data_policy: { egress: 'none', persistence: 'none', local_derived_signals: 'none' },
    };
    assert.equal(needsLaunchPrompt(droppedIn, undefined, { isBundled: false }), true);

    // Dismissing suppresses prompt on next launch
    const dismissedEntry = {
      enabled: true,
      consentDismissedSignature: consentSignature(droppedIn),
    };
    assert.equal(needsLaunchPrompt(droppedIn, dismissedEntry, { isBundled: false }), false);

    // Escalating permissions re-triggers the prompt
    const escalatedDropped = {
      ...droppedIn,
      permissions: ['ui:dock', 'process:external-app', 'shell:control'],
    };
    assert.equal(needsLaunchPrompt(escalatedDropped, dismissedEntry, { isBundled: false }), true);

    // Granted permissions never prompt
    const grantedEntry = {
      enabled: true,
      grantedPermissions: ['ui:dock', 'process:external-app'],
    };
    assert.equal(needsLaunchPrompt(droppedIn, grantedEntry, { isBundled: false }), false);

    // Reordering keys, permissions, egress hosts (with case/dupes), and signals keeps identical signature
    const a = {
      id: 'sig-test',
      version: '1.0.0',
      permissions: ['shell:control', 'ui:dock', 'process:external-app'],
      data_policy: {
        local_derived_signals: ['sig-b', 'sig-a'],
        persistence: 'none',
        egress: ['Discord.COM', '127.0.0.1'],
      },
    };
    const b = {
      data_policy: {
        egress: ['127.0.0.1', 'discord.com', 'discord.com'],
        persistence: 'filesystem',
        local_derived_signals: ['sig-a', 'sig-b', 'sig-a'],
      },
      permissions: ['process:external-app', 'ui:action', 'shell:control'],
      version: '1.0.1',
      id: 'sig-test',
    };
    assert.equal(consentSignature(a), consentSignature(b));
  });
});

describe('PluginContext runtime capability arbitrator', () => {
  function makeHarness(permissions, dataPolicy) {
    const shell = Object.assign(new EventEmitter(), {
      mode: 'overlay',
      _telemetrySubs: [],
      _gameActivitySubs: [],
      _syncGameActivityProbe() {},
      addDockSlot() {},
      registerHotbarAction() { return { dispose() {} }; },
      setMode() {},
      toggleOsk() {},
      notify() {},
    });
    const win = {
      _logicalWidth: 1280,
      _logicalHeight: 720,
      createPane() { return { visible: false, setVisible() {}, setPassthrough() {}, executeScript() {} }; },
    };
    const profile = { plugins: {}, panes: {} };
    const manifest = {
      id: 'test-plugin',
      version: '0.1.0',
      permissions,
      data_policy: dataPolicy || {
        egress: 'none',
        persistence: 'none',
        local_derived_signals: 'none',
      },
    };
    return createPluginContext({
      pluginId: 'test-plugin',
      pluginDir: '/tmp/test-plugin',
      manifest,
      win,
      shell,
      profile,
      Anchor: { None: 0 },
      grantedPermissions: new Set(permissions),
      dataPolicy: manifest.data_policy,
    });
  }

  it('rejects undeclared/ungranted capabilities with PermissionDeniedError', async () => {
    const ctx = makeHarness(['ui:dock']);
    assert.throws(() => ctx.telemetry.onGameActivity(() => {}), PermissionDeniedError);
    assert.throws(() => ctx.telemetry.onFrameStats(() => {}), PermissionDeniedError);
    assert.throws(() => ctx.notify({ title: 'hi' }), PermissionDeniedError);
    assert.throws(() => ctx.storage.get('k'), PermissionDeniedError);
    assert.throws(() => ctx.registerAction({ id: 'a', label: 'A' }), PermissionDeniedError);
    assert.throws(() => ctx.shell.setMode('game'), PermissionDeniedError);
    assert.throws(() => ctx.shell.toggleOsk(), PermissionDeniedError);
    await assert.rejects(() => ctx.registerGameOverlay({ id: 'hud', entry: 'ui/index.html' }), PermissionDeniedError);
    await assert.rejects(() => ctx.createExternalPane('app', { command: 'true' }), PermissionDeniedError);
  });

  it('allows explicitly granted capabilities', () => {
    const ctx = makeHarness(
      ['telemetry:game-activity', 'shell:control', 'storage'],
      { egress: 'none', persistence: 'profile', local_derived_signals: ['game-activity-18x36'] }
    );
    const sub = ctx.telemetry.onGameActivity(() => {});
    sub.dispose();
    ctx.shell.setMode('game');
    ctx.storage.set('foo', 'bar');
    assert.equal(ctx.storage.get('foo'), 'bar');
  });

  it('activates all 6 bundled plugins with zero PermissionDeniedErrors (and holds atrium-buddy until consented)', async () => {
    const bundledDir = path.resolve(__dirname, '../plugins');
    const makeShellAndWin = () => {
      const shell = Object.assign(new EventEmitter(), {
        mode: 'overlay',
        _plugins: new Map(),
        _pluginStates: new Map(),
        _telemetrySubs: [],
        _gameActivitySubs: [],
        _syncGameActivityProbe() {},
        _dock: { syncOverlays: async () => {} },
        addDockSlot() {},
        removeDockSlot() {},
        updateDockSlot() {},
        getDockSlot() { return null; },
        registerHotbarAction() { return { dispose() {} }; },
        dropPluginButtons() {},
        getUpscale() { return { mode: 'off' }; },
        applyUpscale(v) { return v; },
        getPacing() { return 'auto'; },
        setPacing() {},
        setMode(m) { shell.mode = m; },
      });
      const win = Object.assign(new EventEmitter(), {
        _logicalWidth: 1280,
        _logicalHeight: 720,
        createPane() {
          return {
            visible: false,
            setVisible() {},
            setPassthrough() {},
            setRect() {},
            executeScript() {},
            remove() {},
          };
        },
        sendToPaneRenderer() {},
      });
      shell.win = win;
      return { shell, win };
    };

    // 1. Fresh profile: 5 core bundled plugins activate; atrium-buddy stays pending-consent
    {
      const { shell, win } = makeShellAndWin();
      const profile = { plugins: {}, panes: {} };
      const loaded = await loadPlugins({
        bundledDir,
        pluginsDir: null,
        win,
        shell,
        profile,
        Anchor: { None: 0 },
      });
      const ids = loaded.map((e) => e.pluginId).sort();
      assert.deepEqual(ids, [
        'notifications',
        'perf-hud',
        'scaling-sharpening',
        'screencast-picker',
        'static-crosshair',
      ]);
      assert.equal(shell._pluginStates.get('atrium-buddy').status, 'pending-consent');
      await unloadPlugins(shell);
    }

    // 2. With atrium-buddy consent granted: all 6 bundled plugins activate cleanly
    {
      const { shell, win } = makeShellAndWin();
      const profile = {
        plugins: {
          'atrium-buddy': {
            enabled: true,
            grantedPermissions: ['telemetry:game-activity'],
            storage: {},
          },
        },
        panes: {},
      };
      const loaded = await loadPlugins({
        bundledDir,
        pluginsDir: null,
        win,
        shell,
        profile,
        Anchor: { None: 0 },
      });
      const ids = loaded.map((e) => e.pluginId).sort();
      assert.deepEqual(ids, [
        'atrium-buddy',
        'notifications',
        'perf-hud',
        'scaling-sharpening',
        'screencast-picker',
        'static-crosshair',
      ]);
      await unloadPlugins(shell);
    }
  });
});
