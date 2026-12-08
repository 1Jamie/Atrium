'use strict';

/**
 * Isolated plugin runtime executed inside either:
 *   1. A `bwrap` child process (newline-delimited JSON-RPC over stdin/stdout;
 *      console.log redirected to stderr so stdout carries only protocol frames)
 *   2. A `worker_threads` Worker (structured clone over parentPort)
 *
 * Holds zero direct references to Atrium's `shell` or `win`. Every host
 * capability flows over RPC through the main-thread Arbitrator.
 */

const fs = require('fs');
const Module = require('module');
const path = require('path');
const readline = require('readline');

let _lockedDown = false;

function makeAccessError(code, msg) {
  const err = new Error(msg);
  err.code = code;
  return err;
}

function isUnderRoot(targetPath, rootDir) {
  const abs = path.resolve(targetPath);
  const root = path.resolve(rootDir);
  return abs === root || abs.startsWith(root + path.sep);
}

/**
 * Enforce JS-level runtime lockdown before loading untrusted plugin host.js + node_modules:
 * - Blocks native .node addons via process.dlopen
 * - Blocks subprocesses & threads (child_process, worker_threads, cluster, vm, inspector)
 * - Deletes fetch/WebSocket & blocks net/http/https/tls/dgram/dns when data_policy.egress === "none"
 * - Jails fs & fs/promises to read-only pluginDir (+ writable dataDir only when persistence === "filesystem")
 *   and explicitly rejects /run, /run/user, /tmp, /etc, /proc, /dev.
 */
function lockdownRuntime(init) {
  if (_lockedDown) return;
  _lockedDown = true;

  // 1. Block native C++ .node addons
  try {
    Object.defineProperty(process, 'dlopen', {
      value() {
        throw makeAccessError('ERR_DLOPEN_DISABLED', 'Native addons blocked in isolated plugin runtime');
      },
      writable: false,
      configurable: false,
    });
  } catch (_) {}

  const dp = init.manifest?.data_policy || {};
  const egressBlocked = !dp.egress || dp.egress === 'none';

  // 2. Neuter network globals when egress === "none"
  if (egressBlocked) {
    for (const g of ['fetch', 'WebSocket', 'EventSource']) {
      try {
        Object.defineProperty(globalThis, g, {
          value: undefined,
          writable: false,
          configurable: false,
        });
      } catch (_) {
        globalThis[g] = undefined;
      }
    }
  }

  // 3. Build jailed fs proxy for worker fallback / defense-in-depth
  const pluginRoot = path.resolve(init.pluginDir);
  const dataRoot = dp.persistence === 'filesystem' && init.dataDir ? path.resolve(init.dataDir) : null;
  const sealedPrefixes = ['/run', '/tmp', '/proc', '/dev', '/etc'];

  function checkFsAccess(rawPath, mode = 'read') {
    if (typeof rawPath !== 'string') {
      if (Buffer.isBuffer(rawPath)) rawPath = rawPath.toString('utf8');
      else if (rawPath instanceof URL) rawPath = rawPath.pathname;
      else throw makeAccessError('EACCES', 'EACCES: non-path fs argument blocked in isolated plugin');
    }
    const abs = path.resolve(rawPath);
    for (const prefix of sealedPrefixes) {
      if (abs === prefix || abs.startsWith(prefix + path.sep)) {
        // Allow pluginDir itself only if the plugin is staged inside /tmp in tests/staging,
        // while blocking arbitrary /tmp or /run/user paths!
        if (isUnderRoot(abs, pluginRoot)) break;
        if (dataRoot && isUnderRoot(abs, dataRoot)) break;
        throw makeAccessError('EACCES', `EACCES: access to sealed path "${abs}" denied`);
      }
    }
    if (mode === 'read') {
      if (isUnderRoot(abs, pluginRoot)) return abs;
      if (dataRoot && isUnderRoot(abs, dataRoot)) return abs;
      throw makeAccessError('EACCES', `EACCES: read access outside plugin directory denied (${abs})`);
    }
    if (isUnderRoot(abs, pluginRoot)) {
      throw makeAccessError('EROFS', `EROFS: plugin directory is read-only (${abs})`);
    }
    if (dataRoot && isUnderRoot(abs, dataRoot)) return abs;
    throw makeAccessError('EACCES', `EACCES: write access denied (${abs})`);
  }

  const rawFs = { ...fs };
  const rawPromises = fs.promises;

  const READ_ONE = new Set([
    'readFileSync', 'readFile', 'readdirSync', 'readdir', 'statSync', 'stat',
    'lstatSync', 'lstat', 'realpathSync', 'realpath', 'accessSync', 'access',
    'readlinkSync', 'readlink', 'createReadStream',
  ]);
  const WRITE_ONE = new Set([
    'writeFileSync', 'writeFile', 'appendFileSync', 'appendFile', 'mkdirSync', 'mkdir',
    'unlinkSync', 'unlink', 'rmSync', 'rm', 'rmdirSync', 'rmdir', 'chmodSync', 'chmod',
    'truncateSync', 'truncate', 'createWriteStream',
  ]);
  const TWO_PATH = new Set(['renameSync', 'rename', 'copyFileSync', 'copyFile', 'cpSync', 'cp', 'linkSync', 'link']);

  function wrapFsNamespace(target, { isPromises = false } = {}) {
    return new Proxy(target, {
      get(obj, prop) {
        if (prop === 'promises' && !isPromises) return jailedFsPromises;
        const val = Reflect.get(obj, prop, obj);
        if (typeof val !== 'function') return val;
        if (prop === 'existsSync') {
          return (p) => {
            try {
              checkFsAccess(p, 'read');
              return val.call(obj, p);
            } catch (_) {
              return false;
            }
          };
        }
        if (prop === 'openSync' || prop === 'open') {
          return (p, flags, ...rest) => {
            const f = typeof flags === 'string' ? flags : 'r';
            const mode = /[wa+]/i.test(f) ? 'write' : 'read';
            checkFsAccess(p, mode);
            return val.call(obj, p, flags, ...rest);
          };
        }
        if (READ_ONE.has(prop)) {
          return (p, ...rest) => {
            checkFsAccess(p, 'read');
            return val.call(obj, p, ...rest);
          };
        }
        if (WRITE_ONE.has(prop)) {
          return (p, ...rest) => {
            checkFsAccess(p, 'write');
            return val.call(obj, p, ...rest);
          };
        }
        if (TWO_PATH.has(prop)) {
          return (src, dest, ...rest) => {
            checkFsAccess(src, 'read');
            checkFsAccess(dest, 'write');
            return val.call(obj, src, dest, ...rest);
          };
        }
        return val.bind(obj);
      },
    });
  }

  const jailedFsPromises = wrapFsNamespace(rawPromises, { isPromises: true });
  const jailedFs = wrapFsNamespace(rawFs, { isPromises: false });

  // 4. Intercept Module._load to block dangerous Node built-ins across host.js + node_modules
  const ALWAYS_BLOCKED = new Set([
    'child_process',
    'worker_threads',
    'cluster',
    'vm',
    'inspector',
    'inspector/promises',
    'trace_events',
  ]);
  const NET_BLOCKED = new Set([
    'net',
    'http',
    'https',
    'http2',
    'tls',
    'dgram',
    'dns',
    'dns/promises',
    'undici',
  ]);

  const origLoad = Module._load;
  Module._load = function arbitratedLoad(request, parent, isMain) {
    const clean = typeof request === 'string' ? request.replace(/^node:/, '') : '';
    if (ALWAYS_BLOCKED.has(clean)) {
      throw makeAccessError(
        'EACCES',
        `EACCES: module "${request}" is blocked in isolated plugins (use manifest permissions + ctx)`
      );
    }
    if (egressBlocked && NET_BLOCKED.has(clean)) {
      throw makeAccessError(
        'EACCES',
        `EACCES: network module "${request}" blocked (data_policy.egress is "none")`
      );
    }
    if (clean === 'fs') return jailedFs;
    if (clean === 'fs/promises') return jailedFsPromises;
    return origLoad.apply(this, arguments);
  };
}

class PermissionDeniedError extends Error {
  constructor(pluginId, permission, api) {
    super(`PermissionDeniedError: plugin "${pluginId}" lacks "${permission}" required by ${api}`);
    this.name = 'PermissionDeniedError';
    this.pluginId = pluginId;
    this.permission = permission;
    this.api = api;
  }
}

function makeTransport() {
  let parentPort = null;
  try {
    const wt = require('worker_threads');
    if (!wt.isMainThread && wt.parentPort) parentPort = wt.parentPort;
  } catch (_) {}

  if (parentPort) {
    return {
      kind: 'worker',
      send(msg) {
        parentPort.postMessage(msg);
      },
      onMessage(fn) {
        parentPort.on('message', fn);
      },
    };
  }

  // Child process / bwrap stdio mode: reserve stdout strictly for JSON-RPC frames.
  const rawWrite = process.stdout.write.bind(process.stdout);
  const stderrLog = (...args) => {
    const line = args
      .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' ');
    process.stderr.write(line + '\n');
  };
  console.log = stderrLog;
  console.info = stderrLog;

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const handlers = new Set();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (_) {
      return;
    }
    for (const h of handlers) h(parsed);
  });

  return {
    kind: 'stdio',
    send(msg) {
      rawWrite(JSON.stringify(msg) + '\n');
    },
    onMessage(fn) {
      handlers.add(fn);
    },
  };
}

function serializeError(err) {
  return {
    name: (err && err.name) || 'Error',
    message: (err && err.message) || String(err),
    permission: err && err.permission ? err.permission : undefined,
    api: err && err.api ? err.api : undefined,
    stack: err && err.stack ? String(err.stack) : undefined,
  };
}

function hydrateError(errObj) {
  if (!errObj || typeof errObj !== 'object') return new Error(String(errObj));
  if (errObj.name === 'PermissionDeniedError') {
    return new PermissionDeniedError(
      errObj.pluginId || 'plugin',
      errObj.permission || 'unknown',
      errObj.api || 'rpc'
    );
  }
  const e = new Error(errObj.message || 'RPC error');
  e.name = errObj.name || 'Error';
  return e;
}

function bootstrap() {
  const transport = makeTransport();
  let nextRpcId = 1;
  const pendingRpc = new Map();

  let state = null;
  let pluginMod = null;
  let pluginCtx = null;

  const ipcListeners = new Map(); // channel -> Set<fn>
  const shellEventListeners = new Map(); // event -> Set<fn>
  const frameStatsListeners = new Set();
  const gameActivityListeners = new Set();
  const actionHandlers = new Map(); // handleId -> fn
  const headerActionHandlers = new Map(); // `${slotKey}:${actionId}` -> fn
  const focusChangeHandlers = new Map(); // slotKey -> fn
  const trackedDisposables = [];

  function serializeHeaderActions(actions) {
    if (!Array.isArray(actions)) return { serialized: undefined, clickMap: [] };
    const serialized = [];
    const clickMap = [];
    for (const a of actions) {
      if (!a || !a.id) continue;
      serialized.push({
        id: a.id,
        label: a.label,
        title: a.title,
        icon: a.icon ?? null,
        active: Boolean(typeof a.active === 'function' ? a.active() : a.active),
      });
      if (typeof a.onClick === 'function') {
        clickMap.push([a.id, a.onClick]);
      }
    }
    return { serialized, clickMap };
  }

  function applySlotActionHandlers(slotKey, clickMap) {
    const prefix = `${slotKey}:`;
    for (const k of Array.from(headerActionHandlers.keys())) {
      if (k.startsWith(prefix)) headerActionHandlers.delete(k);
    }
    for (const [actId, fn] of clickMap) {
      headerActionHandlers.set(`${slotKey}:${actId}`, fn);
    }
  }

  function serializePartialUpdate(slotKey, partial = {}) {
    const next = { ...(partial || {}) };
    if (Array.isArray(partial.headerActions)) {
      const { serialized, clickMap } = serializeHeaderActions(partial.headerActions);
      applySlotActionHandlers(slotKey, clickMap);
      next.headerActions = serialized;
    }
    return next;
  }

  function callHost(method, params = {}) {
    const id = nextRpcId++;
    return new Promise((resolve, reject) => {
      pendingRpc.set(id, { resolve, reject });
      transport.send({ type: 'rpc-req', id, method, params });
    });
  }

  function buildIsolatedContext(init) {
    const permSet = new Set(Array.isArray(init.permissions) ? init.permissions : []);
    const storageData =
      init.initialStorage && typeof init.initialStorage === 'object'
        ? { ...init.initialStorage }
        : {};

    function checkLocalPerm(perm, apiName) {
      if (!permSet.has(perm)) {
        throw new PermissionDeniedError(init.pluginId, perm, apiName);
      }
    }

    function track(d) {
      trackedDisposables.push(d);
      return d;
    }

    const ctx = {
      id: init.pluginId,
      dir: init.pluginDir,
      manifest: init.manifest,
      isolation: init.isolation,
      grantedPermissions: new Set(permSet),
      dataPolicy: init.manifest?.data_policy || null,
      log(...args) {
        process.stderr.write(`[atrium:${init.pluginId}] ${args.map(String).join(' ')}\n`);
      },
      storage: {
        get(key, fallback) {
          checkLocalPerm('storage', 'ctx.storage.get');
          const v = storageData[key];
          return v === undefined ? fallback : v;
        },
        set(key, value) {
          checkLocalPerm('storage', 'ctx.storage.set');
          storageData[key] = value;
          callHost('storage.set', { key, value }).catch(() => {});
        },
      },
      ipc: {
        send(channel, data) {
          callHost('ipc.send', { channel, data }).catch(() => {});
        },
        on(channel, handler) {
          if (!channel || typeof handler !== 'function') {
            throw new Error('ipc.on: channel and handler required');
          }
          let set = ipcListeners.get(channel);
          const isFirst = !set;
          if (!set) {
            set = new Set();
            ipcListeners.set(channel, set);
          }
          set.add(handler);
          if (isFirst) callHost('ipc.subscribe', { channel }).catch(() => {});
          return track({
            dispose() {
              set.delete(handler);
              if (set.size === 0) {
                ipcListeners.delete(channel);
                callHost('ipc.unsubscribe', { channel }).catch(() => {});
              }
            },
          });
        },
      },
      telemetry: {
        onFrameStats(cb) {
          checkLocalPerm('telemetry:frame-stats', 'ctx.telemetry.onFrameStats');
          if (typeof cb !== 'function') throw new Error('onFrameStats: handler required');
          const isFirst = frameStatsListeners.size === 0;
          frameStatsListeners.add(cb);
          if (isFirst) callHost('telemetry.subscribeFrameStats', {}).catch(() => {});
          return track({
            dispose() {
              frameStatsListeners.delete(cb);
              if (frameStatsListeners.size === 0) {
                callHost('telemetry.unsubscribeFrameStats', {}).catch(() => {});
              }
            },
          });
        },
        onGameActivity(cb, opts = {}) {
          checkLocalPerm('telemetry:game-activity', 'ctx.telemetry.onGameActivity');
          if (typeof cb !== 'function') throw new Error('onGameActivity: handler required');
          const isFirst = gameActivityListeners.size === 0;
          gameActivityListeners.add(cb);
          if (isFirst) {
            callHost('telemetry.subscribeGameActivity', { intervalMs: opts?.intervalMs }).catch(() => {});
          }
          return track({
            dispose() {
              gameActivityListeners.delete(cb);
              if (gameActivityListeners.size === 0) {
                callHost('telemetry.unsubscribeGameActivity', {}).catch(() => {});
              }
            },
          });
        },
      },
      notify(opts = {}) {
        checkLocalPerm('ui:notifications', 'ctx.notify');
        return callHost('notify', { opts });
      },
      getDataDir() {
        if (!init.dataDir) {
          throw new Error(`${init.pluginId}: data_policy.persistence must be "filesystem"`);
        }
        return init.dataDir;
      },
      webview: {
        hasCookies(url, names = []) {
          checkLocalPerm('webview:persistent-session', 'ctx.webview.hasCookies');
          return callHost('webview.hasCookies', { url, names });
        },
      },
      externalApps: {
        detectBrowsers() {
          checkLocalPerm('process:external-app', 'ctx.externalApps.detectBrowsers');
          return callHost('externalApps.detectBrowsers', {});
        },
        buildBrowserLaunch(opts = {}) {
          checkLocalPerm('process:external-app', 'ctx.externalApps.buildBrowserLaunch');
          return callHost('externalApps.buildBrowserLaunch', { opts });
        },
      },
      audio: {
        isStreamPlaying(applicationId) {
          checkLocalPerm('surface:background-alive', 'ctx.audio.isStreamPlaying');
          return callHost('audio.isStreamPlaying', { applicationId });
        },
      },
      async registerPersistentSurface(spec = {}) {
        const kind = spec.kind || (spec.url ? 'servo-webview' : 'external');
        checkLocalPerm(
          kind === 'external' ? 'process:external-app' : 'ui:dock',
          `ctx.registerPersistentSurface(${kind})`
        );
        if (kind === 'servo-webview') {
          checkLocalPerm('webview:persistent-session', 'ctx.registerPersistentSurface(servo-webview)');
        }
        if (spec.keepAliveWhenHidden !== false) {
          checkLocalPerm('surface:background-alive', 'ctx.registerPersistentSurface(keepAliveWhenHidden)');
        }
        if (spec.gameModeTouch !== false) {
          checkLocalPerm('input:game-touch', 'ctx.registerPersistentSurface(gameModeTouch)');
        }
        const { serialized, clickMap } = serializeHeaderActions(spec.headerActions);
        const res = await callHost('registerPersistentSurface', {
          spec: {
            id: spec.id,
            label: spec.label,
            headerLabel: spec.headerLabel,
            title: spec.title,
            icon: spec.icon,
            sortKey: spec.sortKey,
            input: spec.input,
            kind,
            url: spec.url,
            command: spec.command,
            args: spec.args,
            env: spec.env,
            matchAppId: spec.matchAppId,
            audioTag: spec.audioTag,
            clientSizing: spec.clientSizing,
            clientUpscale: spec.clientUpscale,
            dbus: spec.dbus,
            lazy: spec.lazy,
            overlaySlot: spec.overlaySlot,
            visibleInGameMode: spec.visibleInGameMode,
            keepAliveWhenHidden: spec.keepAliveWhenHidden,
            gameModeTouch: spec.gameModeTouch,
            settingsEntry: spec.settingsEntry,
            headerActions: serialized,
            hasFocusChange: typeof spec.onFocusChange === 'function',
          },
        });
        applySlotActionHandlers(res.id, clickMap);
        if (typeof spec.onFocusChange === 'function') {
          focusChangeHandlers.set(res.id, spec.onFocusChange);
        }
        const handle = {
          id: res.id,
          paneId: res.paneId,
          setSettingsOpen(open) {
            return callHost('persistentSurface.setSettingsOpen', { id: res.id, open: !!open });
          },
          setGameModeState(state = {}) {
            if (state.keepAlive !== undefined) {
              checkLocalPerm('surface:background-alive', 'persistentSurface.setGameModeState');
            }
            return callHost('persistentSurface.setGameModeState', { id: res.id, state });
          },
          sendActivityHeartbeat(x = 8, y = 8) {
            checkLocalPerm('surface:background-alive', 'persistentSurface.sendActivityHeartbeat');
            return callHost('persistentSurface.sendActivityHeartbeat', { id: res.id, x, y });
          },
          update(partial = {}) {
            return callHost('persistentSurface.update', {
              id: res.id,
              partial: serializePartialUpdate(res.id, partial),
            });
          },
          focus() {
            return callHost('persistentSurface.focus', { id: res.id });
          },
          dispose() {
            applySlotActionHandlers(res.id, []);
            focusChangeHandlers.delete(res.id);
            return callHost('persistentSurface.dispose', { id: res.id });
          },
        };
        return track(handle);
      },
      async registerContribution(spec = {}) {
        const kind = spec.content?.kind || (spec.content?.entry ? 'servo' : spec.content?.command ? 'external' : 'servo');
        checkLocalPerm(
          kind === 'external' ? 'process:external-app' : 'ui:dock',
          `ctx.registerContribution(${kind})`
        );
        const { serialized, clickMap } = serializeHeaderActions(spec.headerActions);
        const res = await callHost('registerContribution', {
          spec: {
            id: spec.id,
            label: spec.label,
            headerLabel: spec.headerLabel,
            title: spec.title,
            icon: spec.icon,
            sortKey: spec.sortKey,
            order: spec.order,
            input: spec.input,
            content: spec.content,
            headerActions: serialized,
            hasFocusChange: typeof spec.onFocusChange === 'function',
          },
        });
        applySlotActionHandlers(res.id, clickMap);
        if (typeof spec.onFocusChange === 'function') {
          focusChangeHandlers.set(res.id, spec.onFocusChange);
        }
        const handle = {
          id: res.id,
          update(partial = {}) {
            return callHost('contribution.update', {
              id: res.id,
              partial: serializePartialUpdate(res.id, partial),
            });
          },
          focus() {
            return callHost('contribution.focus', { id: res.id });
          },
          dispose() {
            applySlotActionHandlers(res.id, []);
            focusChangeHandlers.delete(res.id);
            return callHost('contribution.dispose', { id: res.id });
          },
        };
        return track(handle);
      },
      async registerGameOverlay(spec = {}) {
        checkLocalPerm('ui:overlay', 'ctx.registerGameOverlay');
        const res = await callHost('registerGameOverlay', {
          spec: {
            id: spec.id,
            entry: spec.entry,
            anchor: spec.anchor,
            width: spec.width,
            height: spec.height,
            linkedContribution: spec.linkedContribution,
            wellFit: spec.wellFit,
            defaultVisible: spec.defaultVisible,
          },
        });
        const handle = {
          id: res.id,
          setShown(on) {
            return callHost('gameOverlay.setShown', { id: res.id, on: !!on });
          },
          setRestSize(size = {}) {
            return callHost('gameOverlay.setRestSize', { id: res.id, size });
          },
          dispose() {
            return callHost('gameOverlay.dispose', { id: res.id });
          },
        };
        return track(handle);
      },
      registerAction(spec = {}) {
        checkLocalPerm('ui:action', 'ctx.registerAction');
        if (!spec.id) throw new Error('registerAction: missing id');
        const actionId = `${init.pluginId}:${spec.id}`;
        if (typeof spec.onTap === 'function') {
          actionHandlers.set(actionId, spec.onTap);
        }
        callHost('registerAction', {
          spec: {
            id: spec.id,
            label: spec.label,
            icon: spec.icon,
            badge: spec.badge,
          },
        }).catch(() => {});
        return track({
          id: actionId,
          dispose() {
            actionHandlers.delete(actionId);
            callHost('action.dispose', { id: actionId }).catch(() => {});
          },
        });
      },
      subscribe(event, handler) {
        if (!event || typeof handler !== 'function') {
          throw new Error('subscribe: event and handler required');
        }
        let set = shellEventListeners.get(event);
        const isFirst = !set;
        if (!set) {
          set = new Set();
          shellEventListeners.set(event, set);
        }
        set.add(handler);
        if (isFirst) callHost('shell.subscribe', { event }).catch(() => {});
        return track({
          dispose() {
            set.delete(handler);
            if (set.size === 0) {
              shellEventListeners.delete(event);
              callHost('shell.unsubscribe', { event }).catch(() => {});
            }
          },
        });
      },
      shellControl: {
        setMode(mode) {
          checkLocalPerm('shell:control', 'ctx.shellControl.setMode');
          return callHost('shellControl.setMode', { mode });
        },
        toggleOsk() {
          checkLocalPerm('shell:control', 'ctx.shellControl.toggleOsk');
          return callHost('shellControl.toggleOsk', {});
        },
        applyOsk(visible) {
          checkLocalPerm('shell:control', 'ctx.shellControl.applyOsk');
          return callHost('shellControl.applyOsk', { visible: !!visible });
        },
        dispatchAction(action) {
          checkLocalPerm('shell:control', 'ctx.shellControl.dispatchAction');
          return callHost('shellControl.dispatchAction', { action });
        },
      },
      disposeAll() {
        while (trackedDisposables.length) {
          const d = trackedDisposables.pop();
          try {
            d.dispose();
          } catch (_) {}
        }
      },
    };
    return ctx;
  }

  function dispatchEvent(msg) {
    if (msg.kind === 'ipc') {
      const set = ipcListeners.get(msg.key);
      if (!set) return;
      for (const fn of set) {
        try { fn(msg.data); } catch (_) {}
      }
      return;
    }
    if (msg.kind === 'frame-stats') {
      for (const fn of frameStatsListeners) {
        try { fn(msg.data); } catch (_) {}
      }
      return;
    }
    if (msg.kind === 'game-activity') {
      for (const fn of gameActivityListeners) {
        try { fn(msg.data); } catch (_) {}
      }
      return;
    }
    if (msg.kind === 'shell-event') {
      const set = shellEventListeners.get(msg.key);
      if (!set) return;
      for (const fn of set) {
        try { fn(msg.data); } catch (_) {}
      }
      return;
    }
    if (msg.kind === 'action-tap') {
      const fn = actionHandlers.get(msg.key);
      if (fn) {
        try { fn(msg.data); } catch (_) {}
      }
      return;
    }
    if (msg.kind === 'header-action') {
      const fn = headerActionHandlers.get(msg.key);
      if (fn) {
        try { fn(); } catch (_) {}
      }
      return;
    }
    if (msg.kind === 'slot-focus-change') {
      const fn = focusChangeHandlers.get(msg.key);
      if (fn) {
        try { fn(!!(msg.data && msg.data.focused)); } catch (_) {}
      }
    }
  }

  transport.onMessage(async (msg) => {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'rpc-res') {
      const p = pendingRpc.get(msg.id);
      if (!p) return;
      pendingRpc.delete(msg.id);
      if (msg.error) p.reject(hydrateError(msg.error));
      else p.resolve(msg.result);
      return;
    }

    if (msg.type === 'event') {
      dispatchEvent(msg);
      return;
    }

    if (msg.type === 'init') {
      state = msg.payload;
      pluginCtx = buildIsolatedContext(state);
      transport.send({ type: 'init-ack', ok: true });
      return;
    }

    if (msg.type === 'lifecycle') {
      const { reqId, op } = msg;
      try {
        if (op === 'activate') {
          if (state.hostPath && fs.existsSync(state.hostPath)) {
            const hostEntry = path.resolve(state.hostPath);
            lockdownRuntime(state);
            pluginMod = require(hostEntry);
            if (pluginMod && typeof pluginMod.activate === 'function') {
              await pluginMod.activate(pluginCtx);
            }
          }
          transport.send({ type: 'lifecycle-res', reqId, ok: true });
        } else if (op === 'deactivate') {
          if (pluginMod && typeof pluginMod.deactivate === 'function') {
            await pluginMod.deactivate(pluginCtx);
          }
          if (pluginCtx && typeof pluginCtx.disposeAll === 'function') {
            pluginCtx.disposeAll();
          }
          transport.send({ type: 'lifecycle-res', reqId, ok: true });
        }
      } catch (err) {
        transport.send({ type: 'lifecycle-res', reqId, ok: false, error: serializeError(err) });
      }
    }
  });

  process.on('uncaughtException', (err) => {
    try {
      transport.send({ type: 'fatal', error: serializeError(err) });
    } catch (_) {}
    process.exit(1);
  });

  process.on('unhandledRejection', (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    try {
      transport.send({ type: 'fatal', error: serializeError(err) });
    } catch (_) {}
    process.exit(1);
  });

  transport.send({ type: 'ready' });
}

bootstrap();
