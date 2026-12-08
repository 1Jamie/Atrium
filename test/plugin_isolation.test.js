'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');

const { activatePlugin, deactivatePlugin, resolveIsolationMode } = require('../lib/plugin_manager');
const { detectBwrapSupport, resolveRunnerPath } = require('../lib/plugin_isolated_host');

let _xdgTmp = null;
let _prevXdg = null;

before(() => {
  _xdgTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-iso-xdg-'));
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

function makeMockShell() {
  const dockSlots = new Map();
  const actions = new Map();
  const notifications = [];
  const shell = Object.assign(new EventEmitter(), {
    mode: 'overlay',
    _plugins: new Map(),
    _pluginStates: new Map(),
    _telemetrySubs: [],
    _gameActivitySubs: [],
    _syncGameActivityProbe() {},
    addDockSlot(slot) {
      dockSlots.set(slot.key, slot);
    },
    removeDockSlot(key) {
      dockSlots.delete(key);
    },
    updateDockSlot(key, partial) {
      const s = dockSlots.get(key);
      if (s) Object.assign(s, partial);
    },
    getDockSlot(key) {
      return dockSlots.get(key) || null;
    },
    registerHotbarAction(rec) {
      actions.set(rec.id, rec);
      return {
        dispose() {
          actions.delete(rec.id);
        },
      };
    },
    notify(opts) {
      notifications.push(opts);
      return { id: 'toast-1' };
    },
    setMode(m) {
      shell.mode = m;
    },
    dropPluginButtons() {},
    _dockSlots: dockSlots,
    _actions: actions,
    _notifications: notifications,
  });
  const win = {
    _logicalWidth: 1280,
    _logicalHeight: 720,
    createPane() {
      return { visible: false, setVisible() {}, setPassthrough() {}, executeScript() {}, remove() {} };
    },
    sendToPaneRenderer() {},
  };
  return { shell, win };
}

function makePluginRec(dir, manifest, opts = {}) {
  fs.mkdirSync(path.join(dir, 'ui'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(dir, 'ui', 'index.html'), '<h1>isolated</h1>');
  fs.writeFileSync(path.join(dir, '.atrium-user-plugin'), `${manifest.id}\n`);
  return {
    id: manifest.id,
    dir,
    manifest,
    bundled: !!opts.bundled,
    userInstalled: !opts.bundled,
  };
}

describe('Phase 2 isolated plugin execution (worker_threads + bwrap)', () => {
  it('resolves in-process for bundled/first-party and sandbox/worker for third-party', () => {
    assert.equal(resolveIsolationMode({ id: 'perf-hud', bundled: true, manifest: {} }), 'in-process');
    assert.equal(
      resolveIsolationMode({ id: 'discord-sidecar', bundled: false, manifest: {} }),
      'in-process'
    );
    assert.equal(
      resolveIsolationMode(
        { id: 'third-party', bundled: false, manifest: {} },
        { sandboxAvailable: true }
      ),
      'sandbox'
    );
    assert.equal(
      resolveIsolationMode(
        { id: 'third-party', bundled: false, manifest: {} },
        { sandboxAvailable: false }
      ),
      'worker'
    );
    // Third-party cannot opt out via manifest.isolation = 'in-process'
    assert.equal(
      resolveIsolationMode(
        { id: 'third-party', bundled: false, manifest: { isolation: 'in-process' } },
        { sandboxAvailable: false }
      ),
      'worker'
    );
  });

  it('runs a third-party plugin in worker_threads, enforces Arbitrator permissions + runtime lockdown, and cleans up', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-worker-test-'));
    const prevSecret = process.env.ATRIUM_SECRET_TEST_TOKEN;
    process.env.ATRIUM_SECRET_TEST_TOKEN = 'super-secret-host-token';
    try {
      const pluginDir = path.join(tmp, 'worker-widget');
      const manifest = {
        id: 'worker-widget',
        name: 'Worker Widget',
        version: '0.1.0',
        host: 'host.js',
        permissions: ['ui:dock', 'ui:notifications', 'telemetry:frame-stats', 'storage'],
        data_policy: {
          egress: 'none',
          persistence: 'profile',
          local_derived_signals: 'none',
        },
      };
      const rec = makePluginRec(pluginDir, manifest);
      fs.writeFileSync(
        path.join(pluginDir, 'host.js'),
        `'use strict';
const fs = require('fs');
const path = require('path');
module.exports = {
  async activate(ctx) {
    if (ctx.isolation !== 'worker') throw new Error('expected worker isolation');
    // 1. Scrubbed process.env — host secrets must not leak
    if (process.env.ATRIUM_SECRET_TEST_TOKEN) {
      throw new Error('host env leaked into worker');
    }
    // 2. Network globals & modules blocked when egress === "none"
    if (globalThis.fetch !== undefined) {
      throw new Error('globalThis.fetch was not deleted');
    }
    for (const modName of ['net', 'http', 'https', 'tls', 'dgram', 'child_process', 'node:child_process', 'worker_threads']) {
      let blocked = false;
      try {
        require(modName);
      } catch (_) {
        blocked = true;
      }
      if (!blocked) throw new Error('expected module to be blocked: ' + modName);
    }
    // 3. process.dlopen blocked (no native .node addons)
    let dlopenBlocked = false;
    try {
      process.dlopen({}, '/tmp/evil.node');
    } catch (_) {
      dlopenBlocked = true;
    }
    if (!dlopenBlocked) throw new Error('expected process.dlopen to be blocked');
    // 4. Sealed host paths (/run/user, /tmp, /etc) & read-only pluginDir blocked
    for (const badPath of ['/run/user/1000/wayland-0', '/tmp/atrium-nope', '/etc/passwd']) {
      let errCode = null;
      try {
        fs.readFileSync(badPath, 'utf8');
      } catch (e) {
        errCode = e.code;
      }
      if (errCode !== 'EACCES') throw new Error('expected EACCES on ' + badPath + ', got ' + errCode);
    }
    let roCode = null;
    try {
      fs.writeFileSync(path.join(ctx.dir, 'evil.txt'), 'x');
    } catch (e) {
      roCode = e.code;
    }
    if (roCode !== 'EROFS') throw new Error('expected EROFS on pluginDir write, got ' + roCode);

    // 5. Arbitrated capabilities succeed
    ctx.storage.set('bootCount', (ctx.storage.get('bootCount', 0)) + 1);
    await ctx.registerContribution({
      id: 'main',
      label: 'Worker Tab',
      content: { kind: 'servo', entry: 'ui/index.html' },
    });
    await ctx.notify({ title: 'worker-ready' });
    // Attempt unauthorized capability -> must reject with PermissionDeniedError
    let denied = false;
    try {
      ctx.telemetry.onGameActivity(() => {});
    } catch (e) {
      denied = e.name === 'PermissionDeniedError';
    }
    if (!denied) throw new Error('expected PermissionDeniedError for onGameActivity');
    let shellDenied = false;
    try {
      await ctx.shellControl.setMode('game');
    } catch (e) {
      shellDenied = e.name === 'PermissionDeniedError';
    }
    if (!shellDenied) throw new Error('expected PermissionDeniedError for shellControl');
  },
};
`
      );

      const { shell, win } = makeMockShell();
      const profile = { plugins: { 'worker-widget': { enabled: true, storage: { bootCount: 2 } } }, panes: {} };
      const entry = await activatePlugin(rec, {
        win,
        shell,
        profile,
        Anchor: { None: 0 },
        isolationMode: 'worker',
      });
      assert.ok(entry);
      assert.equal(entry.isolation, 'worker');
      assert.ok(shell._dockSlots.has('worker-widget:main'));
      assert.equal(shell._notifications[0].title, 'worker-ready');
      assert.equal(profile.plugins['worker-widget'].storage.bootCount, 3);

      await deactivatePlugin(shell, 'worker-widget');
      assert.equal(shell._plugins.has('worker-widget'), false);
      assert.equal(shell._dockSlots.has('worker-widget:main'), false);
    } finally {
      if (prevSecret === undefined) delete process.env.ATRIUM_SECRET_TEST_TOKEN;
      else process.env.ATRIUM_SECRET_TEST_TOKEN = prevSecret;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('survives a crashing worker plugin without bringing down the host', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-crash-test-'));
    try {
      const pluginDir = path.join(tmp, 'crasher');
      const manifest = {
        id: 'crasher',
        name: 'Crasher',
        version: '0.1.0',
        host: 'host.js',
        permissions: ['ui:dock'],
        data_policy: { egress: 'none', persistence: 'none', local_derived_signals: 'none' },
      };
      const rec = makePluginRec(pluginDir, manifest);
      fs.writeFileSync(
        path.join(pluginDir, 'host.js'),
        `'use strict';
module.exports = {
  async activate(ctx) {
    await ctx.registerContribution({ id: 'tab', label: 'Tab', content: { kind: 'servo', entry: 'ui/index.html' } });
    setTimeout(() => { throw new Error('boom inside worker'); }, 30);
  },
};
`
      );

      const { shell, win } = makeMockShell();
      const profile = { plugins: {}, panes: {} };
      const entry = await activatePlugin(rec, {
        win,
        shell,
        profile,
        Anchor: { None: 0 },
        isolationMode: 'worker',
      });
      assert.ok(entry);

      await new Promise((r) => setTimeout(r, 200));
      assert.equal(shell._plugins.has('crasher'), false);
      assert.equal(shell._dockSlots.has('crasher:tab'), false);
      assert.equal(shell._pluginStates.get('crasher').status, 'error');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('force-terminates a hung worker on deactivate without blocking', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-hang-test-'));
    try {
      const pluginDir = path.join(tmp, 'hanger');
      const manifest = {
        id: 'hanger',
        name: 'Hanger',
        version: '0.1.0',
        host: 'host.js',
        permissions: ['ui:dock'],
        data_policy: { egress: 'none', persistence: 'none', local_derived_signals: 'none' },
      };
      const rec = makePluginRec(pluginDir, manifest);
      fs.writeFileSync(
        path.join(pluginDir, 'host.js'),
        `'use strict';
module.exports = {
  async activate() {},
  deactivate() { while (true) {} },
};
`
      );

      const { shell, win } = makeMockShell();
      const profile = { plugins: {}, panes: {} };
      await activatePlugin(rec, {
        win,
        shell,
        profile,
        Anchor: { None: 0 },
        isolationMode: 'worker',
      });

      const t0 = Date.now();
      await deactivatePlugin(shell, 'hanger');
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 3000, `deactivate took too long (${elapsed}ms)`);
      assert.equal(shell._plugins.has('hanger'), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('runs air-gapped plugin in hardened bwrap sandbox: clearenv, /run sealed, no net, read-only pluginDir, RPC works', async (t) => {
    const bwrap = detectBwrapSupport();
    if (!bwrap.available) {
      t.skip(`bwrap unavailable: ${bwrap.reason}`);
      return;
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-bwrap-test-'));
    const homeSecret = path.join(os.homedir(), '.atrium-bwrap-sentinel-test');
    const prevSecret = process.env.ATRIUM_SECRET_TEST_TOKEN;
    process.env.ATRIUM_SECRET_TEST_TOKEN = 'super-secret-host-token';
    fs.writeFileSync(homeSecret, 'top-secret');

    try {
      const pluginDir = path.join(tmp, 'sandbox-widget');
      const manifest = {
        id: 'sandbox-widget',
        name: 'Sandbox Widget',
        version: '0.1.0',
        host: 'host.js',
        permissions: ['ui:dock', 'ui:notifications', 'storage'],
        data_policy: {
          egress: 'none',
          persistence: 'profile',
          local_derived_signals: 'none',
        },
      };
      const rec = makePluginRec(pluginDir, manifest);
      fs.writeFileSync(
        path.join(pluginDir, 'host.js'),
        `'use strict';
const fs = require('fs');
const path = require('path');
module.exports = {
  async activate(ctx) {
    // 1. --clearenv scrubbed host secrets & DBus addresses
    if (process.env.ATRIUM_SECRET_TEST_TOKEN || process.env.DBUS_SESSION_BUS_ADDRESS) {
      throw new Error('sandbox leaked host env vars');
    }
    // 2. Host $HOME & /run/user sockets are hidden
    if (fs.existsSync(${JSON.stringify(homeSecret)})) {
      throw new Error('sandbox leaked host $HOME file');
    }
    if (fs.existsSync('/run/user')) {
      throw new Error('sandbox exposed /run/user sockets');
    }
    // 3. pluginDir must be mounted read-only
    let roErr = null;
    try {
      fs.writeFileSync(path.join(ctx.dir, 'pwned.txt'), 'x');
    } catch (e) {
      roErr = e.code;
    }
    if (roErr !== 'EROFS' && roErr !== 'EACCES') {
      throw new Error('expected read-only pluginDir, got ' + roErr);
    }
    // 4. Network, child_process, and dlopen must all be blocked
    if (globalThis.fetch !== undefined) {
      throw new Error('globalThis.fetch must be undefined');
    }
    let cpBlocked = false;
    try { require('child_process'); } catch (_) { cpBlocked = true; }
    if (!cpBlocked) throw new Error('expected child_process blocked');
    let dlBlocked = false;
    try { process.dlopen({}, '/tmp/evil.node'); } catch (_) { dlBlocked = true; }
    if (!dlBlocked) throw new Error('expected process.dlopen blocked');

    // 5. RPC back to host Arbitrator still succeeds
    ctx.storage.set('sandboxOk', true);
    await ctx.registerContribution({
      id: 'main',
      label: 'Sandboxed Tab',
      content: { kind: 'servo', entry: 'ui/index.html' },
    });
    await ctx.notify({ title: 'bwrap-ok' });
  },
};
`
      );

      const { shell, win } = makeMockShell();
      const profile = { plugins: {}, panes: {} };
      const entry = await activatePlugin(rec, {
        win,
        shell,
        profile,
        Anchor: { None: 0 },
        isolationMode: 'sandbox',
      });
      assert.ok(entry);
      assert.equal(entry.isolation, 'sandbox');
      assert.ok(shell._dockSlots.has('sandbox-widget:main'));
      assert.equal(shell._notifications[0].title, 'bwrap-ok');
      assert.equal(profile.plugins['sandbox-widget'].storage.sandboxOk, true);

      await deactivatePlugin(shell, 'sandbox-widget');
      assert.equal(shell._plugins.has('sandbox-widget'), false);
    } finally {
      if (prevSecret === undefined) delete process.env.ATRIUM_SECRET_TEST_TOKEN;
      else process.env.ATRIUM_SECRET_TEST_TOKEN = prevSecret;
      try { fs.unlinkSync(homeSecret); } catch (_) {}
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('exposes generic webview, externalApps, audio, and persistentSurface primitives over isolated RPC with permission enforcement', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-rpc-prim-'));
    try {
      const pluginDir = path.join(tmp, 'prim-widget');
      const manifest = {
        id: 'prim-widget',
        name: 'Prim Widget',
        version: '0.1.0',
        host: 'host.js',
        permissions: [
          'ui:dock',
          'storage',
          'process:external-app',
          'webview:persistent-session',
          'surface:background-alive',
          'input:game-touch',
        ],
        data_policy: {
          egress: ['m.youtube.com'],
          persistence: 'filesystem',
          local_derived_signals: 'none',
        },
      };
      const rec = makePluginRec(pluginDir, manifest);
      fs.writeFileSync(
        path.join(pluginDir, 'host.js'),
        `'use strict';
module.exports = {
  async activate(ctx) {
    const dataDir = ctx.getDataDir();
    if (!dataDir.includes('prim-widget')) throw new Error('bad dataDir: ' + dataDir);
    const cookies = await ctx.webview.hasCookies('https://m.youtube.com/', ['SID', 'SAPISID']);
    if (cookies.SID !== true || cookies.SAPISID !== false) {
      throw new Error('unexpected cookies: ' + JSON.stringify(cookies));
    }
    let egressBlocked = false;
    try {
      await ctx.webview.hasCookies('https://evil.example.org/', ['SID']);
    } catch (e) {
      egressBlocked = e.name === 'PermissionDeniedError';
    }
    if (!egressBlocked) throw new Error('expected egress allowlist rejection');

    const handle = await ctx.registerPersistentSurface({
      id: 'web',
      label: 'Web',
      headerLabel: 'Web (Servo Experimental)',
      kind: 'servo-webview',
      url: 'https://m.youtube.com/',
      settingsEntry: 'ui/settings.html',
      headerActions: [
        {
          id: 'settings',
          label: 'Settings',
          icon: '⚙',
          active: false,
          onClick() {
            ctx.storage.set('headerClicked', true);
            handle.setSettingsOpen(true).catch(() => {});
          },
        },
      ],
      overlaySlot: 'game_docked_sidebar',
      visibleInGameMode: true,
      keepAliveWhenHidden: true,
      gameModeTouch: true,
    });
    await handle.setGameModeState({ visible: false, keepAlive: true });
    await handle.sendActivityHeartbeat(12, 12);
    ctx.storage.set('primOk', true);
  },
};
`
      );
      fs.mkdirSync(path.join(pluginDir, 'ui'), { recursive: true });
      fs.writeFileSync(path.join(pluginDir, 'ui', 'settings.html'), '<html></html>');

      const { shell, win } = makeMockShell();
      win.hasCookies = () => ({ SID: true, SAPISID: false });
      win.createPane = (id) => ({
        id,
        visible: false,
        setVisible(v) { this.visible = v; },
        setPassthrough() {},
        setKeepAliveWhenHidden() {},
        setGameModeTouch() {},
        setRect() {},
        sendActivityHeartbeat() {},
        executeScript() {},
        remove() {},
      });
      const profile = {
        plugins: {
          'prim-widget': {
            enabled: true,
            grantedPermissions: manifest.permissions,
            egressPolicy: manifest.data_policy.egress,
            storage: {},
          },
        },
        panes: {},
      };
      const entry = await activatePlugin(rec, {
        win,
        shell,
        profile,
        Anchor: { None: 0 },
        isolationMode: 'worker',
      });
      assert.ok(entry);
      assert.equal(profile.plugins['prim-widget'].storage.primOk, true);
      const slot = shell._dockSlots.get('prim-widget:web');
      assert.ok(slot);
      assert.equal(slot.label, 'Web');
      assert.equal(slot.headerLabel, 'Web (Servo Experimental)');
      assert.equal(slot.headerActions.length, 1);
      assert.equal(slot.headerActions[0].id, 'settings');
      slot.headerActions[0].onClick();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(profile.plugins['prim-widget'].storage.headerClicked, true);
      assert.ok(entry.ctx.getPane('web:settings'));
      assert.equal(entry.ctx.getPane('web:settings').visible, true);

      await deactivatePlugin(shell, 'prim-widget');
      assert.equal(shell._plugins.has('prim-widget'), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resolveRunnerPath locates lib/plugin_isolated_runner.js under an installed SEA prefix', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-sea-runner-'));
    try {
      const libDir = path.join(tmp, 'lib');
      fs.mkdirSync(libDir, { recursive: true });
      const runnerFile = path.join(libDir, 'plugin_isolated_runner.js');
      fs.writeFileSync(runnerFile, '// runner\n');

      // SEA bundle __dirname is the prefix root, not prefix/lib
      assert.equal(
        resolveRunnerPath({ baseDir: tmp, execPath: path.join(tmp, 'atrium-host'), env: {} }),
        runnerFile
      );

      // Even if baseDir differs, ATRIUM_ROOT / execPath dirname resolves prefix/lib/plugin_isolated_runner.js
      assert.equal(
        resolveRunnerPath({
          baseDir: path.join(tmp, 'other'),
          execPath: path.join(tmp, 'atrium-host'),
          env: {},
        }),
        runnerFile
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
