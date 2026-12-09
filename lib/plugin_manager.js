'use strict';

const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');
const { createPluginContext } = require('./plugin_context');
const { resetLayerCounters } = require('./layers');
const {
  PLUGIN_ID_RE,
  validateManifest,
  resolveGrantedPermissions,
  reconcilePermissionSignature,
  analyzeSecurity,
} = require('./plugin_permissions');
const { detectBwrapSupport, launchIsolatedPlugin } = require('./plugin_isolated_host');

const FIRST_PARTY_IN_PROCESS_IDS = new Set(['discord-sidecar', 'edge-gestures', 'a-youtube']);

function resolveIsolationMode(rec, opts = {}) {
  const override = opts.override || rec?.manifest?.isolation;
  const bwrapOk =
    opts.sandboxAvailable !== undefined ? !!opts.sandboxAvailable : detectBwrapSupport().available;

  if (override === 'in-process') {
    if (rec?.bundled || FIRST_PARTY_IN_PROCESS_IDS.has(rec?.id)) return 'in-process';
    // Third-party plugins cannot opt out of isolation; run in worker at minimum
    return bwrapOk ? 'sandbox' : 'worker';
  }
  if (override === 'worker') return 'worker';
  if (override === 'sandbox') return bwrapOk ? 'sandbox' : 'worker';

  if (rec?.bundled || FIRST_PARTY_IN_PROCESS_IDS.has(rec?.id)) {
    return 'in-process';
  }
  return bwrapOk ? 'sandbox' : 'worker';
}

/**
 * @param {string} root
 * @returns {Array<{ name: string, dir: string, manifestPath: string, manifest: object, id: string }>}
 */
function readPluginDir(root, { bundled = false } = {}) {
  const out = [];
  if (!root || !fs.existsSync(root)) return out;
  for (const name of fs.readdirSync(root)) {
    const dir = path.join(root, name);
    let st;
    try {
      st = fs.statSync(dir);
    } catch (_) {
      continue;
    }
    if (!st.isDirectory()) continue;
    const manifestPath = path.join(dir, 'plugin.json');
    if (!fs.existsSync(manifestPath)) continue;
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (e) {
      console.warn(`[atrium] skip plugin ${name}: bad plugin.json (${e.message})`);
      continue;
    }
    const id = String(manifest.id || name);
    if (!PLUGIN_ID_RE.test(id)) {
      console.warn(`[atrium] skip plugin ${name}: id must match ${PLUGIN_ID_RE}`);
      continue;
    }
    const validation = validateManifest(manifest);
    const security = analyzeSecurity(validation.normalized || manifest, { isBundled: bundled });
    out.push({
      name,
      dir,
      manifestPath,
      manifest: validation.normalized || manifest,
      rawManifest: manifest,
      id,
      bundled,
      userInstalled: !bundled && isExplicitUserPlugin(dir),
      validation,
      security,
    });
  }
  return out;
}

/** Written by `atrium-dev install plugin`. Old auto-copies in config lack this. */
const USER_PLUGIN_MARK = '.atrium-user-plugin';

function isExplicitUserPlugin(dir) {
  return fs.existsSync(path.join(dir, USER_PLUGIN_MARK));
}

/**
 * Bundled plugins load from the package. A config copy overrides the same id
 * only when it was installed on purpose (marker file). Leftover copies from
 * the old ensureConfigLayout mirror are ignored — those still call registerTab
 * and launch Flatpak Discord.
 */
function collectPlugins(bundledDir, pluginsDir) {
  const byId = new Map();
  for (const rec of readPluginDir(bundledDir, { bundled: true })) byId.set(rec.id, rec);
  if (pluginsDir && path.resolve(pluginsDir) !== path.resolve(bundledDir || '')) {
    for (const rec of readPluginDir(pluginsDir, { bundled: false })) {
      if (byId.has(rec.id) && !isExplicitUserPlugin(rec.dir)) {
        console.warn(
          `[atrium] ignoring ${rec.dir} (stale copy of bundled ${rec.id})`
        );
        continue;
      }
      byId.set(rec.id, rec);
    }
  }
  return [...byId.values()];
}

function purgePluginRequireCache(pluginDir, req = require) {
  if (!pluginDir || !req || !req.cache) return;
  const resolvedRoot = path.resolve(pluginDir);
  const prefix = resolvedRoot + path.sep;
  for (const key of Object.keys(req.cache)) {
    if (key === resolvedRoot || key.startsWith(prefix)) {
      delete req.cache[key];
    }
  }
}

function nativeAbiMismatch(manifest) {
  const want = manifest && manifest.engines && manifest.engines.modules;
  if (want == null || want === '') return null;
  const have = String(process.versions.modules);
  if (String(want) !== have) {
    return `native ABI modules ${want} != runtime ${have}`;
  }
  return null;
}

/**
 * Discover + activate atrium plugins from a plugins directory.
 */
async function loadPlugins({
  pluginsDir,
  bundledDir,
  win,
  shell,
  profile,
  Anchor,
  disabled = new Set(),
}) {
  resetLayerCounters();
  const loaded = [];

  const dirs = collectPlugins(bundledDir, pluginsDir);

  for (const rec of dirs) {
    const entry = await activatePlugin(rec, {
      win,
      shell,
      profile,
      Anchor,
      disabled,
    });
    if (entry) loaded.push(entry);
  }

  return loaded;
}

function setPluginState(shell, pluginId, state) {
  if (!shell) return;
  if (!shell._pluginStates) shell._pluginStates = new Map();
  shell._pluginStates.set(pluginId, state);
}

async function activatePlugin(rec, deps) {
  const { win, shell, profile, Anchor, disabled } = deps;
  const { dir, manifest } = rec;
  const pluginId = rec.id;
  if (!pluginId || shell._plugins.has(pluginId)) return null;
  if (disabled && disabled.has(pluginId)) {
    setPluginState(shell, pluginId, { status: 'disabled' });
    console.log(`[atrium] plugin disabled: ${pluginId}`);
    return null;
  }
  if (profile.plugins?.[pluginId]?.enabled === false) {
    setPluginState(shell, pluginId, { status: 'disabled' });
    console.log(`[atrium] plugin disabled: ${pluginId}`);
    return null;
  }

  const validation = rec.validation || validateManifest(manifest);
  if (!validation.ok) {
    const errMsg = validation.errors.join('; ');
    setPluginState(shell, pluginId, { status: 'error', error: errMsg });
    console.warn(`[atrium] skip plugin ${pluginId}: ${errMsg}`);
    return null;
  }

  const abi = nativeAbiMismatch(manifest);
  if (abi) {
    setPluginState(shell, pluginId, { status: 'error', error: abi });
    console.warn(`[atrium] skip plugin ${pluginId}: ${abi}`);
    return null;
  }

  if (profile?.plugins?.[pluginId]) {
    const recRes = reconcilePermissionSignature(manifest, profile.plugins[pluginId], {
      isBundled: !!rec.bundled,
    });
    if (recRes.changed && typeof deps.saveProfile === 'function') {
      deps.saveProfile(profile);
    }
  }

  const grantRes = resolveGrantedPermissions(manifest, profile.plugins?.[pluginId], {
    isBundled: !!rec.bundled,
  });
  if (!grantRes.allowed) {
    setPluginState(shell, pluginId, {
      status: 'pending-consent',
      security: grantRes.security,
      missingProtected: grantRes.missingProtected,
      needsAirgapAck: grantRes.needsAirgapAck,
      egressEscalated: grantRes.egressEscalated,
    });
    console.log(`[atrium] plugin awaiting consent: ${pluginId}`);
    return null;
  }

  const ctx = createPluginContext({
    pluginId,
    pluginDir: dir,
    manifest,
    win,
    shell,
    profile,
    Anchor,
    grantedPermissions: grantRes.granted,
    dataPolicy: manifest.data_policy,
  });

  for (const btn of manifest.shellButtons || []) {
    shell.registerButton({
      id: `${pluginId}:${btn.id || 'btn'}`,
      label: btn.label,
      shortcut: btn.shortcut,
      action: btn.action,
      pluginId,
      onClick: () => {
        if (typeof btn.action === 'string' && btn.action.startsWith('toggle-pane:')) {
          const localId = btn.action.slice('toggle-pane:'.length);
          const slotKey = `${pluginId}:${localId}`;
          if (shell.getDockSlot && shell.getDockSlot(slotKey)) {
            shell.toggleDockSlot(slotKey);
          } else {
            shell._togglePluginPane(pluginId, localId);
          }
        }
      },
    });
  }

  let mod = null;
  const isolationMode = manifest.host
    ? resolveIsolationMode(rec, {
        override: deps.isolationMode,
        sandboxAvailable: deps.sandboxAvailable,
      })
    : 'in-process';

  const entry = { pluginId, ctx, manifest, dir, mod: null, isolated: null, isolation: isolationMode };
  // Register entry before mod.activate so any IPC emitted during pane mounting finds entry.ctx
  shell._plugins.set(pluginId, entry);

  try {
    if (manifest.host && isolationMode !== 'in-process') {
      const hostPath = path.join(dir, manifest.host);
      const isolated = await launchIsolatedPlugin({
        pluginId,
        pluginDir: dir,
        hostPath,
        manifest,
        ctx,
        profile,
        mode: isolationMode,
        onCrash(err) {
          shell._plugins.delete(pluginId);
          setPluginState(shell, pluginId, {
            status: 'error',
            error: err.message,
            isolation: isolationMode,
          });
          console.error(`[atrium] isolated plugin ${pluginId} crashed:`, err.message);
          try {
            if (typeof shell.dropPluginButtons === 'function') shell.dropPluginButtons(pluginId);
          } catch (_) {}
          try {
            if (typeof ctx.disposeAll === 'function') ctx.disposeAll();
          } catch (_) {}
        },
      });
      entry.isolated = isolated;
      await isolated.activate();
      await ctx._autoMountManifestPanes();
    } else if (manifest.host) {
      const hostPath = path.join(dir, manifest.host);
      const req = createRequire(process.execPath);
      purgePluginRequireCache(dir, req);
      purgePluginRequireCache(dir, require);
      try {
        delete req.cache[req.resolve(hostPath)];
      } catch (_) {}
      mod = req(hostPath);
      entry.mod = mod;
      if (typeof mod.activate === 'function') {
        await mod.activate(ctx);
      }
      await ctx._autoMountManifestPanes();
    } else {
      await ctx._autoMountManifestPanes();
    }
  } catch (e) {
    shell._plugins.delete(pluginId);
    setPluginState(shell, pluginId, { status: 'error', error: e.message, isolation: isolationMode });
    console.error(`[atrium] plugin ${pluginId} failed to activate:`, e);
    try {
      if (entry.isolated) entry.isolated.terminate();
    } catch (_) {}
    try {
      if (typeof shell.dropPluginButtons === 'function') shell.dropPluginButtons(pluginId);
    } catch (_) {}
    try {
      if (typeof ctx.disposeAll === 'function') ctx.disposeAll();
    } catch (_) {}
    return null;
  }

  setPluginState(shell, pluginId, { status: 'active', isolation: isolationMode });
  console.log(`[atrium] activated plugin ${pluginId} (${isolationMode})`);
  return entry;
}

async function deactivatePlugin(shell, pluginId) {
  if (!shell || !shell._plugins) return;
  const entry = shell._plugins.get(pluginId);
  if (!entry) return;
  try {
    if (entry.isolated) {
      await entry.isolated.deactivate();
    } else if (entry.mod && typeof entry.mod.deactivate === 'function') {
      await entry.mod.deactivate(entry.ctx);
    }
  } catch (e) {
    console.warn(`[atrium] ${pluginId} deactivate failed:`, e.message);
  }
  try {
    if (typeof shell.dropPluginButtons === 'function') shell.dropPluginButtons(pluginId);
  } catch (_) {}
  try {
    if (entry.ctx && typeof entry.ctx.disposeAll === 'function') {
      entry.ctx.disposeAll();
    }
  } catch (e) {
    console.warn(`[atrium] ${pluginId} disposeAll failed:`, e.message);
  }
  shell._plugins.delete(pluginId);
  setPluginState(shell, pluginId, { status: 'disabled' });
  if (shell._dock && typeof shell._dock.syncOverlays === 'function') {
    shell._dock.syncOverlays({ animate: false }).catch(() => {});
  }
  console.log(`[atrium] unloaded plugin ${pluginId}`);
}

async function unloadPlugins(shell) {
  if (!shell || !shell._plugins) return;
  for (const pluginId of [...shell._plugins.keys()].reverse()) {
    await deactivatePlugin(shell, pluginId);
  }
}

module.exports = {
  loadPlugins,
  unloadPlugins,
  activatePlugin,
  deactivatePlugin,
  collectPlugins,
  purgePluginRequireCache,
  resolveIsolationMode,
  nativeAbiMismatch,
  PLUGIN_ID_RE,
  USER_PLUGIN_MARK,
  FIRST_PARTY_IN_PROCESS_IDS,
};
