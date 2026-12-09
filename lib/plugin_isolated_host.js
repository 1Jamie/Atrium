'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn, spawnSync } = require('child_process');
const { Worker } = require('worker_threads');

function resolveRunnerPath({
  baseDir = __dirname,
  execPath = process.execPath,
  env = process.env,
  existsSync = fs.existsSync,
} = {}) {
  const candidates = [
    path.resolve(baseDir, 'plugin_isolated_runner.js'),
    path.resolve(baseDir, 'lib', 'plugin_isolated_runner.js'),
    env && env.ATRIUM_ROOT
      ? path.resolve(env.ATRIUM_ROOT, 'lib', 'plugin_isolated_runner.js')
      : null,
    execPath
      ? path.resolve(path.dirname(execPath), 'lib', 'plugin_isolated_runner.js')
      : null,
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch (_) {}
  }
  return candidates[0];
}

const RUNNER_PATH = resolveRunnerPath();
const DEFAULT_WORKER_HEAP_MB = 128;

let _bwrapCache = null;

function findNodeBinary() {
  const base = path.basename(process.execPath || '');
  if (/^node(?:\d+)?$/i.test(base) && fs.existsSync(process.execPath)) {
    return process.execPath;
  }
  const r = spawnSync('which', ['node'], { encoding: 'utf8', timeout: 1000 });
  if (r.status === 0 && r.stdout.trim()) {
    return r.stdout.trim().split('\n')[0];
  }
  return null;
}

function findBwrapBinary() {
  const r = spawnSync('which', ['bwrap'], { encoding: 'utf8', timeout: 1000 });
  if (r.status === 0 && r.stdout.trim()) {
    return r.stdout.trim().split('\n')[0];
  }
  if (fs.existsSync('/usr/bin/bwrap')) return '/usr/bin/bwrap';
  return null;
}

/**
 * Probe once whether `bwrap` synthetic root + `--unshare-net` + `node` work on this host,
 * and whether Node supports `--experimental-permission`.
 */
function detectBwrapSupport(force = false) {
  if (_bwrapCache && !force) return _bwrapCache;
  const bwrapPath = findBwrapBinary();
  const nodePath = findNodeBinary();
  if (!bwrapPath || !nodePath) {
    _bwrapCache = {
      available: false,
      bwrapPath,
      nodePath,
      permissionModel: false,
      reason: 'bwrap or node missing',
    };
    return _bwrapCache;
  }

  try {
    const st = fs.statSync(bwrapPath);
    if ((st.mode & 0o4000) !== 0) {
      _bwrapCache = {
        available: false,
        bwrapPath,
        nodePath,
        permissionModel: false,
        reason: 'refusing setuid bwrap binary',
      };
      return _bwrapCache;
    }
  } catch (_) {}

  const args = buildSyntheticRootBaseArgs(nodePath);
  args.push('--unshare-net', '--', nodePath, '-e', 'process.exit(0)');

  const probe = spawnSync(bwrapPath, args, { encoding: 'utf8', timeout: 2500 });
  const available = probe.status === 0;
  let permissionModel = false;
  if (available) {
    const permArgs = buildSyntheticRootBaseArgs(nodePath);
    permArgs.push(
      '--unshare-net',
      '--',
      nodePath,
      '--experimental-permission',
      '-e',
      'process.exit(typeof process.permission?.has === "function" ? 0 : 1)'
    );
    const permProbe = spawnSync(bwrapPath, permArgs, { encoding: 'utf8', timeout: 2500 });
    permissionModel = permProbe.status === 0;
  }

  _bwrapCache = {
    available,
    bwrapPath,
    nodePath,
    permissionModel,
    reason: available ? null : (probe.stderr || `exit ${probe.status}`).trim(),
  };
  return _bwrapCache;
}

function pluginDataDir(pluginId) {
  const xdg = process.env.XDG_DATA_HOME;
  const base = xdg ? xdg : path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'atrium', 'plugin-data', pluginId);
}

function buildSyntheticRootBaseArgs(nodePath) {
  const home = os.homedir();
  const absNode = path.resolve(nodePath);
  const nodeDir = path.dirname(absNode);

  const args = [
    '--die-with-parent',
    '--new-session',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--clearenv',
    '--setenv', 'PATH', '/usr/bin:/bin',
    '--setenv', 'NODE_ENV', 'production',
    '--setenv', 'HOME', '/tmp',
    '--setenv', 'TMPDIR', '/tmp',
    '--ro-bind', '/usr', '/usr',
  ];

  for (const sysPath of ['/bin', '/lib', '/lib64', '/sbin']) {
    try {
      const st = fs.lstatSync(sysPath);
      if (st.isSymbolicLink()) {
        args.push('--symlink', fs.readlinkSync(sysPath), sysPath);
      } else if (st.isDirectory()) {
        args.push('--ro-bind', sysPath, sysPath);
      }
    } catch (_) {}
  }

  args.push('--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/run');

  // If Node lives outside /usr (e.g. nvm, fnm, linuxbrew, /opt), expose its prefix read-only.
  if (!absNode.startsWith('/usr/')) {
    const nodePrefix = path.resolve(nodeDir, '..');
    const bindTarget =
      nodePrefix !== '/' && nodePrefix !== home && !nodePrefix.startsWith('/tmp')
        ? nodePrefix
        : nodeDir;
    args.push('--ro-bind', bindTarget, bindTarget);
  }

  return args;
}

/**
 * Build hardened bubblewrap arguments for OS-level isolation:
 * - Synthetic root (/usr + symlinks only, no host /, no /etc by default)
 * - --clearenv with minimal safe environment
 * - --tmpfs /run sealing /run/user/$UID sockets (D-Bus, Wayland, PipeWire, Discord IPC)
 * - Read-only plugin directory
 * - Kernel network namespace isolation (--unshare-net) when egress === "none"
 * - Node --experimental-permission (denies child_process, worker, addons, and host fs)
 * - Dedicated writable plugin-data dir only when persistence === "filesystem"
 */
function buildBwrapArgs({
  pluginId,
  pluginDir,
  runnerPath = RUNNER_PATH,
  dataPolicy = null,
  dataDir = null,
  nodePath = findNodeBinary(),
  permissionModel = true,
  maxOldGenerationSizeMb = DEFAULT_WORKER_HEAP_MB,
}) {
  const absPlugin = path.resolve(pluginDir);
  const absRunner = path.resolve(runnerPath);
  const absNode = path.resolve(nodePath);

  const args = buildSyntheticRootBaseArgs(absNode);

  args.push('--ro-bind', absRunner, absRunner);
  args.push('--ro-bind', absPlugin, absPlugin);

  // Air-gap network namespace when egress is "none"; otherwise expose minimal DNS/TLS config.
  if (!dataPolicy || dataPolicy.egress === 'none') {
    args.push('--unshare-net');
  } else {
    for (const etcPath of ['/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/ssl', '/etc/pki']) {
      if (fs.existsSync(etcPath)) {
        args.push('--ro-bind', etcPath, etcPath);
      }
    }
  }

  // Writable persistent directory only when persistence === "filesystem"
  let resolvedDataDir = null;
  if (dataPolicy && dataPolicy.persistence === 'filesystem') {
    resolvedDataDir = path.resolve(dataDir || pluginDataDir(pluginId));
    fs.mkdirSync(resolvedDataDir, { recursive: true });
    args.push('--bind', resolvedDataDir, resolvedDataDir);
  }

  args.push('--', absNode, `--max-old-space-size=${maxOldGenerationSizeMb}`);
  if (permissionModel) {
    args.push(
      '--experimental-permission',
      `--allow-fs-read=${absRunner}`,
      `--allow-fs-read=${absPlugin}`
    );
    if (resolvedDataDir) {
      args.push(`--allow-fs-read=${resolvedDataDir}`, `--allow-fs-write=${resolvedDataDir}`);
    }
  }
  args.push(absRunner);
  return args;
}

function serializeRpcError(err) {
  return {
    name: (err && err.name) || 'Error',
    message: (err && err.message) || String(err),
    pluginId: err && err.pluginId ? err.pluginId : undefined,
    permission: err && err.permission ? err.permission : undefined,
    api: err && err.api ? err.api : undefined,
  };
}

/**
 * Launch an isolated plugin (in `sandbox` bwrap mode or `worker` worker_threads mode)
 * and wire its RPC requests directly into the main-thread Arbitrator `ctx`.
 */
async function launchIsolatedPlugin({
  pluginId,
  pluginDir,
  hostPath,
  manifest,
  ctx,
  profile,
  mode = 'worker',
  bwrapInfo = null,
  maxOldGenerationSizeMb = DEFAULT_WORKER_HEAP_MB,
  onCrash = null,
}) {
  const initialStorage =
    profile?.plugins?.[pluginId]?.storage && typeof profile.plugins[pluginId].storage === 'object'
      ? { ...profile.plugins[pluginId].storage }
      : {};

  const permissions = Array.from(ctx.grantedPermissions || manifest.permissions || []);

  let child = null;
  let worker = null;
  let closed = false;
  let crashingReported = false;

  const contributions = new Map();
  const persistentSurfaces = new Map();
  const overlays = new Map();
  const actions = new Map();
  const ipcSubs = new Map();
  const shellSubs = new Map();
  let frameStatsSub = null;
  let gameActivitySub = null;

  const pendingLifecycle = new Map();
  let nextLifecycleId = 1;
  let readyResolve;
  let readyReject;
  const readyPromise = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  let initAckResolve;
  const initAckPromise = new Promise((resolve) => {
    initAckResolve = resolve;
  });

  function cleanupHostHandles() {
    for (const d of contributions.values()) {
      try { d.dispose(); } catch (_) {}
    }
    contributions.clear();
    for (const d of persistentSurfaces.values()) {
      try { d.dispose(); } catch (_) {}
    }
    persistentSurfaces.clear();
    for (const d of overlays.values()) {
      try { d.dispose(); } catch (_) {}
    }
    overlays.clear();
    for (const d of actions.values()) {
      try { d.dispose(); } catch (_) {}
    }
    actions.clear();
    for (const d of ipcSubs.values()) {
      try { d.dispose(); } catch (_) {}
    }
    ipcSubs.clear();
    for (const d of shellSubs.values()) {
      try { d.dispose(); } catch (_) {}
    }
    shellSubs.clear();
    if (frameStatsSub) {
      try { frameStatsSub.dispose(); } catch (_) {}
      frameStatsSub = null;
    }
    if (gameActivitySub) {
      try { gameActivitySub.dispose(); } catch (_) {}
      gameActivitySub = null;
    }
  }

  function hydrateHeaderActions(slotKey, rawActions) {
    if (!Array.isArray(rawActions)) return [];
    return rawActions
      .filter((a) => a && a.id)
      .map((a) => ({
        id: a.id,
        label: a.label,
        title: a.title,
        icon: a.icon ?? null,
        active: !!a.active,
        onClick: () => {
          sendMsg({
            type: 'event',
            kind: 'header-action',
            key: `${slotKey}:${a.id}`,
          });
        },
      }));
  }

  function prepareSlotSpec(rawSpec = {}) {
    const spec = { ...(rawSpec || {}) };
    const slotKey = `${ctx.id}:${spec.id}`;
    if (Array.isArray(spec.headerActions)) {
      spec.headerActions = hydrateHeaderActions(slotKey, spec.headerActions);
    }
    if (spec.hasFocusChange) {
      spec.onFocusChange = (focused) => {
        sendMsg({
          type: 'event',
          kind: 'slot-focus-change',
          key: slotKey,
          data: { focused: !!focused },
        });
      };
    }
    return spec;
  }

  function hydrateSlotUpdate(slotKey, rawPartial = {}) {
    const partial = { ...(rawPartial || {}) };
    if (Array.isArray(partial.headerActions)) {
      partial.headerActions = hydrateHeaderActions(slotKey, partial.headerActions);
    }
    return partial;
  }

  function sendMsg(msg) {
    if (closed) return;
    if (worker) {
      worker.postMessage(msg);
    } else if (child && child.stdin && !child.stdin.destroyed) {
      child.stdin.write(JSON.stringify(msg) + '\n');
    }
  }

  async function dispatchRpc(method, params = {}) {
    switch (method) {
      case 'storage.set':
        ctx.storage.set(params.key, params.value);
        return true;

      case 'ipc.send':
        ctx.ipc.send(params.channel, params.data);
        return true;

      case 'ipc.subscribe': {
        const ch = params.channel;
        if (!ipcSubs.has(ch)) {
          ipcSubs.set(
            ch,
            ctx.ipc.on(ch, (data) => {
              sendMsg({ type: 'event', kind: 'ipc', key: ch, data });
            })
          );
        }
        return true;
      }

      case 'ipc.unsubscribe': {
        const sub = ipcSubs.get(params.channel);
        if (sub) {
          sub.dispose();
          ipcSubs.delete(params.channel);
        }
        return true;
      }

      case 'telemetry.subscribeFrameStats':
        if (!frameStatsSub) {
          frameStatsSub = ctx.telemetry.onFrameStats((stats) => {
            sendMsg({ type: 'event', kind: 'frame-stats', data: stats });
          });
        }
        return true;

      case 'telemetry.unsubscribeFrameStats':
        if (frameStatsSub) {
          frameStatsSub.dispose();
          frameStatsSub = null;
        }
        return true;

      case 'telemetry.subscribeGameActivity':
        if (!gameActivitySub) {
          gameActivitySub = ctx.telemetry.onGameActivity(
            (signals) => {
              sendMsg({ type: 'event', kind: 'game-activity', data: signals });
            },
            { intervalMs: params.intervalMs }
          );
        }
        return true;

      case 'telemetry.unsubscribeGameActivity':
        if (gameActivitySub) {
          gameActivitySub.dispose();
          gameActivitySub = null;
        }
        return true;

      case 'notify':
        return ctx.notify(params.opts || {});

      case 'registerContribution': {
        const handle = await ctx.registerContribution(prepareSlotSpec(params.spec || {}));
        contributions.set(handle.id, handle);
        return { id: handle.id };
      }

      case 'contribution.update': {
        const h = contributions.get(params.id);
        if (h) h.update(hydrateSlotUpdate(params.id, params.partial || {}));
        return true;
      }

      case 'contribution.focus': {
        const h = contributions.get(params.id);
        if (h) await h.focus();
        return true;
      }

      case 'contribution.dispose': {
        const h = contributions.get(params.id);
        if (h) {
          h.dispose();
          contributions.delete(params.id);
        }
        return true;
      }

      case 'registerGameOverlay': {
        const handle = await ctx.registerGameOverlay(params.spec || {});
        overlays.set(handle.id, handle);
        return { id: handle.id };
      }

      case 'gameOverlay.setShown': {
        const h = overlays.get(params.id);
        if (h) h.setShown(!!params.on);
        return true;
      }

      case 'gameOverlay.setRestSize': {
        const h = overlays.get(params.id);
        if (h) h.setRestSize(params.size || {});
        return true;
      }

      case 'gameOverlay.dispose': {
        const h = overlays.get(params.id);
        if (h) {
          h.dispose();
          overlays.delete(params.id);
        }
        return true;
      }

      case 'registerAction': {
        const spec = params.spec || {};
        const actionId = `${pluginId}:${spec.id}`;
        const handle = ctx.registerAction({
          ...spec,
          onTap() {
            sendMsg({ type: 'event', kind: 'action-tap', key: actionId });
          },
        });
        actions.set(actionId, handle);
        return { id: actionId };
      }

      case 'action.dispose': {
        const h = actions.get(params.id);
        if (h) {
          h.dispose();
          actions.delete(params.id);
        }
        return true;
      }

      case 'shell.subscribe': {
        const ev = params.event;
        if (!shellSubs.has(ev)) {
          shellSubs.set(
            ev,
            ctx.subscribe(ev, (data) => {
              sendMsg({ type: 'event', kind: 'shell-event', key: ev, data });
            })
          );
        }
        return true;
      }

      case 'shell.unsubscribe': {
        const sub = shellSubs.get(params.event);
        if (sub) {
          sub.dispose();
          shellSubs.delete(params.event);
        }
        return true;
      }

      case 'shellControl.setMode':
        return ctx.shell.setMode(params.mode);

      case 'shellControl.toggleOsk':
        return ctx.shell.toggleOsk();

      case 'shellControl.applyOsk':
        return ctx.shell.applyOsk(!!params.visible);

      case 'shellControl.dispatchAction':
        return ctx.shell.dispatchAction(params.action);

      case 'getDataDir':
        return ctx.getDataDir();

      case 'externalApps.detectBrowsers':
        return ctx.externalApps.detectBrowsers();

      case 'externalApps.buildBrowserLaunch':
        return ctx.externalApps.buildBrowserLaunch(params.opts || {});

      case 'webview.hasCookies':
        return ctx.webview.hasCookies(params.url, params.names || []);

      case 'audio.isStreamPlaying':
        return ctx.audio.isStreamPlaying(params.applicationId);

      case 'registerPersistentSurface': {
        const handle = await ctx.registerPersistentSurface(prepareSlotSpec(params.spec || {}));
        persistentSurfaces.set(handle.id, handle);
        return { id: handle.id, paneId: handle.paneId };
      }

      case 'persistentSurface.setSettingsOpen': {
        const h = persistentSurfaces.get(params.id);
        if (h && typeof h.setSettingsOpen === 'function') {
          await h.setSettingsOpen(!!params.open);
        }
        return true;
      }

      case 'persistentSurface.setGameModeState': {
        const h = persistentSurfaces.get(params.id);
        if (h) h.setGameModeState(params.state || {});
        return true;
      }

      case 'persistentSurface.sendActivityHeartbeat': {
        const h = persistentSurfaces.get(params.id);
        if (h) h.sendActivityHeartbeat(params.x, params.y);
        return true;
      }

      case 'persistentSurface.update': {
        const h = persistentSurfaces.get(params.id);
        if (h) h.update(hydrateSlotUpdate(params.id, params.partial || {}));
        return true;
      }

      case 'persistentSurface.focus': {
        const h = persistentSurfaces.get(params.id);
        if (h) await h.focus();
        return true;
      }

      case 'persistentSurface.dispose': {
        const h = persistentSurfaces.get(params.id);
        if (h) {
          h.dispose();
          persistentSurfaces.delete(params.id);
        }
        return true;
      }

      default:
        throw new Error(`Unknown isolated plugin RPC method: ${method}`);
    }
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      readyResolve();
      return;
    }
    if (msg.type === 'init-ack') {
      initAckResolve();
      return;
    }
    if (msg.type === 'lifecycle-res') {
      const p = pendingLifecycle.get(msg.reqId);
      if (!p) return;
      pendingLifecycle.delete(msg.reqId);
      if (msg.ok) p.resolve();
      else {
        const err = new Error(msg.error?.message || 'Plugin lifecycle error');
        err.name = msg.error?.name || 'Error';
        p.reject(err);
      }
      return;
    }
    if (msg.type === 'rpc-req') {
      dispatchRpc(msg.method, msg.params)
        .then((result) => sendMsg({ type: 'rpc-res', id: msg.id, result }))
        .catch((err) => sendMsg({ type: 'rpc-res', id: msg.id, error: serializeRpcError(err) }));
      return;
    }
    if (msg.type === 'fatal') {
      const err = new Error(msg.error?.message || 'Isolated plugin crashed');
      err.name = msg.error?.name || 'Error';
      reportCrash(err);
    }
  }

  function reportCrash(err) {
    if (crashingReported || closed) return;
    crashingReported = true;
    for (const p of pendingLifecycle.values()) {
      p.reject(err);
    }
    pendingLifecycle.clear();
    readyReject(err);
    cleanupHostHandles();
    if (typeof onCrash === 'function') {
      try { onCrash(err); } catch (_) {}
    }
  }

  let rl = null;
  if (mode === 'sandbox') {
    const info = bwrapInfo || detectBwrapSupport();
    if (!info.available) {
      throw new Error(`bwrap sandbox requested but unavailable: ${info.reason || 'unknown'}`);
    }
    const args = buildBwrapArgs({
      pluginId,
      pluginDir,
      runnerPath: RUNNER_PATH,
      dataPolicy: manifest.data_policy,
      nodePath: info.nodePath,
      permissionModel: !!info.permissionModel,
      maxOldGenerationSizeMb: DEFAULT_WORKER_HEAP_MB,
    });
    child = spawn(info.bwrapPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const t = line.trim();
      if (!t) return;
      try {
        handleMessage(JSON.parse(t));
      } catch (_) {}
    });
    child.stderr.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) console.log(text);
    });
    child.on('error', (err) => reportCrash(err));
    child.on('exit', (code, signal) => {
      if (!closed && !crashingReported) {
        reportCrash(new Error(`sandbox exited unexpectedly (code=${code}, signal=${signal})`));
      }
    });
  } else {
    worker = new Worker(RUNNER_PATH, {
      env: {
        NODE_ENV: 'production',
        PATH: '/usr/bin:/bin',
        HOME: '/nonexistent',
        TMPDIR: '/nonexistent',
      },
      resourceLimits: { maxOldGenerationSizeMb },
    });
    worker.on('message', handleMessage);
    worker.on('error', (err) => reportCrash(err));
    worker.on('exit', (code) => {
      if (!closed && !crashingReported) {
        reportCrash(new Error(`worker exited unexpectedly (code=${code})`));
      }
    });
  }

  await readyPromise;

  const dataDir =
    manifest.data_policy?.persistence === 'filesystem' ? pluginDataDir(pluginId) : null;
  if (dataDir) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  sendMsg({
    type: 'init',
    payload: {
      pluginId,
      pluginDir,
      dataDir,
      hostPath,
      manifest,
      initialStorage,
      permissions,
      isolation: mode,
    },
  });
  await initAckPromise;

  function sendLifecycle(op, timeoutMs = 0) {
    const reqId = nextLifecycleId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          pendingLifecycle.delete(reqId);
          reject(new Error(`isolated plugin ${op} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      pendingLifecycle.set(reqId, {
        resolve: (v) => {
          if (timer) clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          if (timer) clearTimeout(timer);
          reject(e);
        },
      });
      sendMsg({ type: 'lifecycle', reqId, op });
    });
  }

  function terminate() {
    if (closed) return;
    closed = true;
    for (const p of pendingLifecycle.values()) {
      p.reject(new Error('isolated plugin terminated'));
    }
    pendingLifecycle.clear();
    cleanupHostHandles();
    if (worker) {
      worker.terminate().catch(() => {});
      worker = null;
    }
    if (rl) {
      try { rl.close(); } catch (_) {}
      rl = null;
    }
    if (child) {
      try { child.stdin?.destroy(); } catch (_) {}
      try { child.stdout?.destroy(); } catch (_) {}
      try { child.stderr?.destroy(); } catch (_) {}
      try { child.kill('SIGKILL'); } catch (_) {}
      child = null;
    }
  }

  return {
    mode,
    activate() {
      return sendLifecycle('activate');
    },
    async deactivate(timeoutMs = 1500) {
      if (closed) return;
      try {
        await sendLifecycle('deactivate', timeoutMs);
      } catch (_) {
        // Hung or crashed plugin — force terminate immediately below
      } finally {
        terminate();
      }
    },
    terminate,
  };
}

module.exports = {
  RUNNER_PATH,
  resolveRunnerPath,
  DEFAULT_WORKER_HEAP_MB,
  detectBwrapSupport,
  buildBwrapArgs,
  pluginDataDir,
  launchIsolatedPlugin,
};
