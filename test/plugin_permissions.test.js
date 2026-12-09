'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const {
  PERMISSIONS,
  PermissionDeniedError,
  validateManifest,
  analyzeSecurity,
  resolveGrantedPermissions,
  diffPermissionEscalation,
  consentSignature,
  reconcilePermissionSignature,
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
        'screenshot-snip',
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
        'screenshot-snip',
        'static-crosshair',
      ]);
      await unloadPlugins(shell);
    }
  });

  it('enforces protected permissions input:game-touch, webview:persistent-session, and surface:background-alive', () => {
    // webview:persistent-session requires persistence="filesystem" and non-"none" egress
    const badPersist = validateManifest({
      id: 'yt-bad-1',
      version: '0.1.0',
      permissions: ['ui:dock', 'webview:persistent-session'],
      data_policy: {
        egress: ['m.youtube.com'],
        persistence: 'profile',
        local_derived_signals: 'none',
      },
    });
    assert.equal(badPersist.ok, false);
    assert.ok(badPersist.errors.some((e) => e.includes('persistence to be "filesystem"')));

    const badEgress = validateManifest({
      id: 'yt-bad-2',
      version: '0.1.0',
      permissions: ['ui:dock', 'webview:persistent-session'],
      data_policy: {
        egress: 'none',
        persistence: 'filesystem',
        local_derived_signals: 'none',
      },
    });
    assert.equal(badEgress.ok, false);
    assert.ok(badEgress.errors.some((e) => e.includes('egress allowlist')));

    const good = validateManifest({
      id: 'a-youtube',
      version: '0.1.0',
      permissions: [
        'ui:dock',
        'webview:persistent-session',
        'surface:background-alive',
        'input:game-touch',
      ],
      data_policy: {
        egress: ['m.youtube.com'],
        persistence: 'filesystem',
        local_derived_signals: 'none',
      },
    });
    assert.equal(good.ok, true);
    const grant = resolveGrantedPermissions(good.normalized, null, { isBundled: false });
    assert.equal(grant.allowed, false);
    assert.deepEqual(grant.missingProtected.sort(), [
      'input:game-touch',
      'surface:background-alive',
      'webview:persistent-session',
    ]);
  });

  it('Arbitrator enforces egress allowlist, path jailing, and boolean-only cookie queries', async () => {
    const shell = Object.assign(new EventEmitter(), {
      mode: 'overlay',
      _telemetrySubs: [],
      _gameActivitySubs: [],
      _syncGameActivityProbe() {},
    });
    const win = {
      _logicalWidth: 1280,
      _logicalHeight: 720,
      hasCookies: () => ({ SID: true, SAPISID: false }),
    };
    const ctx = createPluginContext({
      pluginId: 'a-youtube',
      pluginDir: _xdgTmp,
      manifest: {
        id: 'a-youtube',
        version: '0.1.0',
        permissions: ['ui:dock', 'process:external-app', 'webview:persistent-session', 'surface:background-alive'],
        data_policy: {
          egress: ['m.youtube.com'],
          persistence: 'filesystem',
          local_derived_signals: 'none',
        },
      },
      win,
      shell,
      profile: { plugins: {}, panes: {} },
      Anchor: { None: 0 },
    });

    assert.deepEqual(ctx.webview.hasCookies('https://m.youtube.com/', ['SID', 'SAPISID']), {
      SID: true,
      SAPISID: false,
    });
    assert.throws(
      () => ctx.webview.hasCookies('https://evil.example.com/', ['SID']),
      PermissionDeniedError
    );
    assert.throws(
      () =>
        ctx.externalApps.buildBrowserLaunch({
          browser: { id: 'chromium', family: 'chromium', installType: 'native', command: '/usr/bin/chromium' },
          url: 'https://m.youtube.com/',
          profileSubdir: '../../etc',
        }),
      /escapes plugin data directory/
    );
  });

  it('persistent surface accepts mouse in Overlay Mode and is wl_touch-exclusive in Game Mode', async () => {
    const shell = Object.assign(new EventEmitter(), {
      mode: 'overlay',
      _telemetrySubs: [],
      _gameActivitySubs: [],
      _syncGameActivityProbe() {},
    });
    const panes = [];
    const win = {
      _logicalWidth: 1280,
      _logicalHeight: 720,
      createPane(id, opts) {
        const p = {
          id,
          visible: !!opts.visible,
          passthrough: !!opts.pointerPassthrough,
          keepAlive: false,
          gameModeTouch: false,
          setVisible(v) { this.visible = v; },
          setPassthrough(v) { this.passthrough = !!v; },
          setKeepAliveWhenHidden(v) { this.keepAlive = !!v; },
          setGameModeTouch(v) { this.gameModeTouch = !!v; },
          setRect() {},
          executeScript() {},
          remove() {},
        };
        panes.push(p);
        return p;
      },
    };
    const ctx = createPluginContext({
      pluginId: 'a-youtube',
      pluginDir: _xdgTmp,
      manifest: {
        id: 'a-youtube',
        version: '0.1.0',
        permissions: [
          'ui:dock',
          'webview:persistent-session',
          'surface:background-alive',
          'input:game-touch',
        ],
        data_policy: {
          egress: ['m.youtube.com'],
          persistence: 'filesystem',
          local_derived_signals: 'none',
        },
      },
      win,
      shell,
      profile: { plugins: {}, panes: {} },
      Anchor: { None: 0 },
    });

    await ctx.createSurfacePane('youtube', {
      url: 'https://m.youtube.com/',
      visibility: 'persistent',
      keepAliveWhenHidden: true,
      gameModeTouch: true,
      gameModeVisible: true,
    });
    const rawPane = panes[0];
    // Overlay mode: pointerPassthrough=false -> accepts full mouse + keyboard + touch
    assert.equal(rawPane.passthrough, false);

    // Game mode: pointerPassthrough=true (no mouse capture), gameModeTouch=true (touch-exclusive via wl_touch)
    shell.mode = 'game';
    ctx._applyShellMode('game');
    assert.equal(rawPane.passthrough, true);
    assert.equal(rawPane.gameModeTouch, true);
    assert.equal(rawPane.visible, true);

    // Returning to Overlay mode re-enables mouse input
    shell.mode = 'overlay';
    ctx._applyShellMode('overlay');
    assert.equal(rawPane.passthrough, false);
  });
});

describe('affected-only permission signature reconciliation', () => {
  it('auto-denies new unused Atrium permissions and advances approvedSignature without re-prompting', () => {
    const manifest = {
      id: 'sample-plugin',
      version: '1.0.0',
      permissions: ['ui:dock', 'shell:control'],
      data_policy: {
        egress: 'none',
        persistence: 'profile',
        local_derived_signals: 'none',
      },
    };
    const oldRegistry = {
      'ui:dock': PERMISSIONS['ui:dock'],
      'shell:control': PERMISSIONS['shell:control'],
    };
    const newRegistry = {
      ...oldRegistry,
      'future:new-cap': { tier: 'protected', label: 'New Cap', description: 'Future' },
    };

    const profileEntry = {
      enabled: true,
      grantedPermissions: ['ui:dock', 'shell:control'],
      deniedPermissions: [],
      approvedSignature: consentSignature(manifest, oldRegistry),
      egressPolicy: 'none',
      airgapAcknowledged: false,
    };

    const res = reconcilePermissionSignature(manifest, profileEntry, {
      isBundled: false,
      registry: newRegistry,
    });
    assert.equal(res.changed, true);
    assert.equal(res.affected, false);
    assert.deepEqual(res.newlyDenied, ['future:new-cap']);
    assert.deepEqual(profileEntry.deniedPermissions, ['future:new-cap']);
    assert.equal(profileEntry.approvedSignature, consentSignature(manifest, newRegistry));
  });

  it('triggers re-consent when plugin requests a new protected permission or used permission tier escalates', () => {
    const manifest = {
      id: 'sample-plugin',
      version: '1.0.0',
      permissions: ['ui:dock', 'shell:control'],
      data_policy: {
        egress: 'none',
        persistence: 'profile',
        local_derived_signals: 'none',
      },
    };
    const oldRegistry = {
      'ui:dock': { tier: 'standard' },
      'shell:control': { tier: 'protected' },
    };
    const escalatedRegistry = {
      'ui:dock': { tier: 'protected' },
      'shell:control': { tier: 'protected' },
    };

    const prevSig = consentSignature(manifest, oldRegistry);
    const profileEntry = {
      enabled: true,
      grantedPermissions: ['ui:dock', 'shell:control'],
      deniedPermissions: [],
      approvedSignature: prevSig,
      egressPolicy: 'none',
    };

    // 1. Plugin itself requests a new protected permission
    const updatedManifest = {
      ...manifest,
      permissions: ['ui:dock', 'shell:control', 'process:external-app'],
    };
    const selfChange = reconcilePermissionSignature(updatedManifest, profileEntry, {
      isBundled: false,
    });
    assert.equal(selfChange.affected, true);
    assert.equal(profileEntry.approvedSignature, prevSig);

    // 2. A permission this plugin DOES use changes tier
    const tierChange = reconcilePermissionSignature(manifest, profileEntry, {
      isBundled: false,
      registry: escalatedRegistry,
    });
    assert.equal(tierChange.affected, true);
    assert.equal(profileEntry.approvedSignature, prevSig);
  });

  it('never grants permissions present in deniedPermissions', () => {
    const manifest = {
      id: 'sample-plugin',
      version: '1.0.0',
      permissions: ['ui:dock', 'storage'],
      data_policy: {
        egress: 'none',
        persistence: 'profile',
        local_derived_signals: 'none',
      },
    };
    const res = resolveGrantedPermissions(manifest, {
      enabled: true,
      grantedPermissions: ['ui:dock', 'storage'],
      deniedPermissions: ['storage'],
    });
    assert.equal(res.granted.has('ui:dock'), true);
    assert.equal(res.granted.has('storage'), false);
  });
});
