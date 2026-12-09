'use strict';

const { execFile } = require('child_process');

function registerShellSettingsIpc({
  ipcMain,
  win,
  shellApi,
  Anchor,
  layout,
  profile,
  resolveSettings,
  saveProfile,
  resetProfile,
  defaultKeybinds,
  analyzeSecurity,
  consentSignature,
  diffPermissionEscalation,
  activatePlugin,
  deactivatePlugin,
  stagePluginSource,
  commitStagedPlugin,
  removeInstalledPlugin,
  mirrorPluginResource,
  removePluginResource,
  purgePluginRequireCache,
  fetchReleases,
  pickUpdateCandidate,
  getPluginList,
  refreshPluginList,
  applySettingsToWindow,
  pushThemeToAllPanes,
  pushSettingsState,
  sendToSettings,
  pushShellChrome,
  finishSettingsClose,
  installHostHotkeys,
  setCapturingHotkey,
  pinnedHotbarIds,
  pushHotbarPickerState,
  consent,
  defaultUpscaleConfig,
}) {
  let pluginToggleChain = Promise.resolve();
  const pendingInstalls = new Map();
  let nextPendingId = 1;

  async function finalizeAndActivatePlugin(staged, { grantedPermissions, airgapAcknowledged, isUpdate }) {
    if (isUpdate && shellApi._plugins.has(staged.id)) {
      await deactivatePlugin(shellApi, staged.id);
    }
    const prevRec = getPluginList().find((p) => p.id === staged.id);
    const dest = commitStagedPlugin(staged, {
      pluginsDir: layout.pluginsDir,
      profile,
      grantedPermissions,
      airgapAcknowledged,
    });
    saveProfile(profile, { immediate: true });
    mirrorPluginResource(staged.id, dest);
    if (prevRec) purgePluginRequireCache(prevRec.dir);
    purgePluginRequireCache(dest);
    refreshPluginList();
    shellApi._pluginUpdates.delete(staged.id);
    const nextRec = getPluginList().find((p) => p.id === staged.id);
    if (nextRec) {
      await activatePlugin(nextRec, {
        win,
        shell: shellApi,
        profile,
        Anchor,
        disabled: shellApi._sessionDisabled || new Set(),
      });
    }
    if (shellApi._dock && typeof shellApi._dock.focusActiveSlot === 'function') {
      await shellApi._dock.focusActiveSlot({ animateOverlays: false });
    }
    pushThemeToAllPanes();
    pushSettingsState();
    pushShellChrome({ immediate: true });
  }

  ipcMain.on('atrium-plugin-enabled', (payload) => {
    const id = payload && payload.id;
    if (typeof id !== 'string' || !/^[a-z0-9-]+$/.test(id)) return;
    const rec = getPluginList().find((p) => p.id === id);
    if (!rec) return;
    const enabled = !!payload.enabled;
    pluginToggleChain = pluginToggleChain
      .then(async () => {
        if (!profile.plugins[id]) profile.plugins[id] = { enabled: true, storage: {} };
        profile.plugins[id].enabled = enabled;
        saveProfile(profile, { immediate: true });
        if (enabled) {
          await activatePlugin(rec, {
            win,
            shell: shellApi,
            profile,
            Anchor,
            disabled: shellApi._sessionDisabled || new Set(),
          });
          const st = shellApi._pluginStates.get(id);
          if (st && st.status === 'pending-consent') {
            sendToSettings(
              'atrium-plugin-consent-required',
              consent.buildConsentPayload(rec.manifest, st.security, { pluginId: id })
            );
          }
        } else {
          await deactivatePlugin(shellApi, id);
        }
        if (shellApi._dock && typeof shellApi._dock.focusActiveSlot === 'function') {
          await shellApi._dock.focusActiveSlot({ animateOverlays: false });
        }
        pushSettingsState();
        pushShellChrome({ immediate: true });
      })
      .catch((e) => {
        console.warn(`[atrium] plugin toggle ${id} failed:`, e.message);
        pushSettingsState();
        pushShellChrome({ immediate: true });
      });
  });

  ipcMain.on('atrium-plugin-reorder', (payload) => {
    const id = payload && payload.id;
    const dir = payload && payload.direction;
    if (typeof id !== 'string' || !/^[a-z0-9-]+$/.test(id)) return;
    if (dir !== 'up' && dir !== 'down') return;
    const catalog = typeof shellApi.pluginCatalog === 'function' ? shellApi.pluginCatalog() : [];
    const tabIds = catalog.filter((p) => p.hasDockTab).map((p) => p.id);
    const idx = tabIds.indexOf(id);
    if (idx < 0) return;
    const swapIdx = dir === 'up' ? idx - 1 : idx + 1;
    if (swapIdx < 0 || swapIdx >= tabIds.length) return;
    const nextOrder = tabIds.slice();
    const tmp = nextOrder[idx];
    nextOrder[idx] = nextOrder[swapIdx];
    nextOrder[swapIdx] = tmp;
    profile.pluginOrder = nextOrder;
    saveProfile(profile, { immediate: true });
    if (shellApi._dock && typeof shellApi._dock.reorderSlots === 'function') {
      shellApi._dock.reorderSlots();
    }
    pushSettingsState();
    pushShellChrome({ immediate: true });
  });

  ipcMain.on('atrium-plugin-review', (payload) => {
    const id = payload && payload.id;
    if (typeof id !== 'string') return;
    const rec = getPluginList().find((p) => p.id === id);
    if (!rec) return;
    const sec = rec.security || analyzeSecurity(rec.manifest, { isBundled: !!rec.bundled });
    sendToSettings(
      'atrium-plugin-consent-required',
      consent.buildConsentPayload(rec.manifest, sec, { pluginId: id })
    );
  });

  ipcMain.on('atrium-plugin-install-request', (payload) => {
    const source = payload && typeof payload.source === 'string' ? payload.source.trim() : '';
    if (!source) return;
    const includePrereleases = !!(payload && payload.includePrereleases);
    pluginToggleChain = pluginToggleChain
      .then(async () => {
        sendToSettings('atrium-plugin-progress', {
          phase: 'start',
          source,
          message: `Preparing ${source}…`,
          percent: 0,
        });
        const staged = await stagePluginSource(source, {
          includePrereleases,
          onProgress: (ev) => sendToSettings('atrium-plugin-progress', { ...ev, source }),
        });
        const isUpdate = getPluginList().some((p) => p.id === staged.id);
        if (staged.security.requiresConsent) {
          const pendingToken = `pending-${nextPendingId++}`;
          pendingInstalls.set(pendingToken, { staged, isUpdate });
          sendToSettings(
            'atrium-plugin-consent-required',
            consent.buildConsentPayload(staged.manifest, staged.security, {
              pendingToken,
              sourceRepo: staged.sourceRepo,
              isUpdate,
            })
          );
          return;
        }
        await finalizeAndActivatePlugin(staged, {
          grantedPermissions: staged.manifest.permissions,
          airgapAcknowledged: false,
          isUpdate,
        });
        sendToSettings('atrium-plugin-progress', {
          phase: 'done',
          source,
          message: `Installed ${staged.manifest.name || staged.id} ${staged.manifest.version}`,
          percent: 100,
        });
      })
      .catch((e) => {
        console.warn(`[atrium] plugin install failed (${source}):`, e.message);
        sendToSettings('atrium-plugin-progress', {
          phase: 'error',
          source,
          message: e.message,
          percent: null,
        });
      });
  });

  ipcMain.on('atrium-plugin-consent-response', (payload) => {
    if (!payload || typeof payload !== 'object') return;
    const { pendingToken, pluginId, approved, airgapAcknowledged } = payload;
    pluginToggleChain = pluginToggleChain
      .then(async () => {
        if (pendingToken && pendingInstalls.has(pendingToken)) {
          const item = pendingInstalls.get(pendingToken);
          pendingInstalls.delete(pendingToken);
          if (!approved) {
            item.staged.cleanup();
            sendToSettings('atrium-plugin-progress', {
              phase: 'cancelled',
              message: `Cancelled install of ${item.staged.id}`,
              percent: null,
            });
            return;
          }
          if (item.staged.security.airgapViolation && !airgapAcknowledged) {
            item.staged.cleanup();
            sendToSettings('atrium-plugin-progress', {
              phase: 'error',
              message: 'Air-gap warning acknowledgment required.',
              percent: null,
            });
            return;
          }
          await finalizeAndActivatePlugin(item.staged, {
            grantedPermissions: item.staged.manifest.permissions,
            airgapAcknowledged: !!airgapAcknowledged,
            isUpdate: item.isUpdate,
          });
          sendToSettings('atrium-plugin-progress', {
            phase: 'done',
            message: `Installed ${item.staged.manifest.name || item.staged.id} ${item.staged.manifest.version}`,
            percent: 100,
          });
          return;
        }

        if (typeof pluginId === 'string') {
          const rec = getPluginList().find((p) => p.id === pluginId);
          if (!rec) return;
          if (!profile.plugins[pluginId]) {
            profile.plugins[pluginId] = { enabled: true, storage: {} };
          }
          if (!approved) {
            profile.plugins[pluginId].enabled = false;
            profile.plugins[pluginId].consentDismissedSignature = consentSignature(rec.manifest);
            saveProfile(profile, { immediate: true });
            await deactivatePlugin(shellApi, pluginId);
            pushSettingsState();
            pushShellChrome({ immediate: true });
            if (consent.hasActiveLaunchQueue()) consent.advanceLaunchConsentQueue();
            return;
          }
          const sec = rec.security || analyzeSecurity(rec.manifest, { isBundled: !!rec.bundled });
          if (sec.airgapViolation && !airgapAcknowledged) {
            return;
          }
          profile.plugins[pluginId].enabled = true;
          profile.plugins[pluginId].grantedPermissions = [...rec.manifest.permissions];
          const grantSet = new Set(rec.manifest.permissions);
          if (Array.isArray(profile.plugins[pluginId].deniedPermissions)) {
            profile.plugins[pluginId].deniedPermissions = profile.plugins[pluginId].deniedPermissions.filter(
              (p) => !grantSet.has(p)
            );
          }
          profile.plugins[pluginId].approvedSignature = consentSignature(rec.manifest);
          profile.plugins[pluginId].airgapAcknowledged = sec.airgapViolation ? !!airgapAcknowledged : false;
          profile.plugins[pluginId].egressPolicy = rec.manifest.data_policy?.egress || 'none';
          delete profile.plugins[pluginId].consentDismissedSignature;
          saveProfile(profile, { immediate: true });
          await activatePlugin(rec, {
            win,
            shell: shellApi,
            profile,
            Anchor,
            disabled: shellApi._sessionDisabled || new Set(),
          });
          if (shellApi._dock && typeof shellApi._dock.focusActiveSlot === 'function') {
            await shellApi._dock.focusActiveSlot({ animateOverlays: false });
          }
          pushSettingsState();
          pushShellChrome({ immediate: true });
          if (consent.hasActiveLaunchQueue()) consent.advanceLaunchConsentQueue();
        }
      })
      .catch((e) => {
        console.warn('[atrium] consent handling failed:', e.message);
        sendToSettings('atrium-plugin-progress', {
          phase: 'error',
          message: e.message,
          percent: null,
        });
        pushSettingsState();
      });
  });

  ipcMain.on('atrium-plugin-check-updates', (payload) => {
    const force = !!(payload && payload.force);
    pluginToggleChain = pluginToggleChain
      .then(async () => {
        sendToSettings('atrium-plugin-progress', {
          phase: 'query',
          message: 'Checking plugin releases…',
          percent: null,
        });
        let found = 0;
        for (const rec of getPluginList()) {
          const repo = rec.manifest?.repository;
          if (!repo) continue;
          try {
            const releases = await fetchReleases(repo, {
              force,
              pluginId: rec.id,
              assetPattern: rec.manifest?.releaseAsset || null,
            });
            const cand = pickUpdateCandidate(releases, {
              installedVersion: rec.manifest.version,
            });
            if (cand) {
              shellApi._pluginUpdates.set(rec.id, {
                version: cand.version,
                tag: cand.tag,
                url: cand.zip.url,
              });
              found++;
            } else {
              shellApi._pluginUpdates.delete(rec.id);
            }
          } catch (e) {
            console.warn(`[atrium] update check failed for ${rec.id}:`, e.message);
          }
        }
        sendToSettings('atrium-plugin-progress', {
          phase: 'done',
          message: found > 0 ? `${found} plugin update(s) available` : 'All plugins are up to date',
          percent: 100,
        });
        pushSettingsState();
      })
      .catch((e) => {
        sendToSettings('atrium-plugin-progress', {
          phase: 'error',
          message: e.message,
          percent: null,
        });
      });
  });

  ipcMain.on('atrium-plugin-update', (payload) => {
    const id = payload && payload.id;
    if (typeof id !== 'string') return;
    const rec = getPluginList().find((p) => p.id === id);
    if (!rec || !rec.manifest?.repository) return;
    pluginToggleChain = pluginToggleChain
      .then(async () => {
        sendToSettings('atrium-plugin-progress', {
          phase: 'download',
          message: `Downloading update for ${rec.manifest.name || id}…`,
          percent: 0,
        });
        const staged = await stagePluginSource(rec.manifest.repository, {
          force: true,
          includePrereleases: false,
          onProgress: (ev) => sendToSettings('atrium-plugin-progress', ev),
        });
        const esc = diffPermissionEscalation(profile.plugins?.[id], staged.manifest);
        if (esc.escalated) {
          const pendingToken = `pending-${nextPendingId++}`;
          pendingInstalls.set(pendingToken, { staged, isUpdate: true });
          sendToSettings(
            'atrium-plugin-consent-required',
            consent.buildConsentPayload(staged.manifest, staged.security, {
              pendingToken,
              sourceRepo: staged.sourceRepo,
              isUpdate: true,
            })
          );
          return;
        }
        await finalizeAndActivatePlugin(staged, {
          grantedPermissions: staged.manifest.permissions,
          airgapAcknowledged: !!profile.plugins?.[id]?.airgapAcknowledged,
          isUpdate: true,
        });
        sendToSettings('atrium-plugin-progress', {
          phase: 'done',
          message: `Updated ${staged.manifest.name || id} to ${staged.manifest.version}`,
          percent: 100,
        });
      })
      .catch((e) => {
        console.warn(`[atrium] plugin update failed (${id}):`, e.message);
        sendToSettings('atrium-plugin-progress', {
          phase: 'error',
          message: e.message,
          percent: null,
        });
      });
  });

  ipcMain.on('atrium-plugin-remove', (payload) => {
    const id = payload && payload.id;
    if (typeof id !== 'string' || !/^[a-z0-9-]+$/.test(id)) return;
    pluginToggleChain = pluginToggleChain
      .then(async () => {
        await deactivatePlugin(shellApi, id);
        removeInstalledPlugin(id, { pluginsDir: layout.pluginsDir, profile });
        saveProfile(profile, { immediate: true });
        removePluginResource(id);
        const oldRec = getPluginList().find((p) => p.id === id);
        if (oldRec) purgePluginRequireCache(oldRec.dir);
        shellApi._pluginUpdates.delete(id);
        shellApi._pluginStates.delete(id);
        refreshPluginList();
        if (shellApi._dock && typeof shellApi._dock.focusActiveSlot === 'function') {
          await shellApi._dock.focusActiveSlot({ animateOverlays: false });
        }
        pushSettingsState();
        pushShellChrome({ immediate: true });
      })
      .catch((e) => {
        console.warn(`[atrium] plugin remove failed (${id}):`, e.message);
        pushSettingsState();
      });
  });

  ipcMain.on('atrium-settings-ready', () => {
    pushThemeToAllPanes();
    pushSettingsState();
  });

  ipcMain.on('atrium-settings-close', () => {
    shellApi.closeSettings();
  });

  ipcMain.on('atrium-open-external', (payload) => {
    const url = payload && typeof payload.url === 'string' ? payload.url.trim() : '';
    if (!/^https:\/\/github\.com\/1Jamie\/[A-Za-z0-9._/-]+$/.test(url)) return;
    execFile('xdg-open', [url], { timeout: 3000 }, () => {});
  });

  ipcMain.on('atrium-settings-closed', () => {
    finishSettingsClose();
  });

  ipcMain.on('atrium-settings-update', (partial) => {
    if (!partial || typeof partial !== 'object') return;
    const prevTheme = shellApi.getTheme();
    profile.settings = resolveSettings({
      settings: { ...resolveSettings(profile), ...partial },
    });
    saveProfile(profile, { immediate: true });
    applySettingsToWindow({ fromBoot: false });
    if (shellApi.getTheme() !== prevTheme) {
      pushThemeToAllPanes();
      pushShellChrome({ immediate: true });
    }
    pushSettingsState();
  });

  ipcMain.on('atrium-hotkey-capture', (payload) => {
    setCapturingHotkey(!!(payload && payload.active));
    installHostHotkeys();
  });

  ipcMain.on('atrium-settings-rebind', (payload) => {
    setCapturingHotkey(false);
    if (payload && typeof payload.id === 'string') {
      if (!profile.keybinds || typeof profile.keybinds !== 'object') {
        profile.keybinds = defaultKeybinds();
      }
      if (payload.reset) {
        const defs = defaultKeybinds();
        if (defs[payload.id]) profile.keybinds[payload.id] = defs[payload.id];
      } else if (typeof payload.key === 'string' && payload.key) {
        profile.keybinds[payload.id] = {
          key: payload.key,
          modifiers:
            payload.modifiers && typeof payload.modifiers === 'object' ? payload.modifiers : {},
        };
      }
      saveProfile(profile, { immediate: true });
    }
    installHostHotkeys();
    pushSettingsState();
  });

  ipcMain.on('atrium-settings-reset', () => {
    pluginToggleChain = pluginToggleChain
      .then(async () => {
        resetProfile(profile);
        saveProfile(profile, { immediate: true });
        applySettingsToWindow({ fromBoot: false });
        shellApi.applyUpscale(defaultUpscaleConfig(), { persist: false });
        installHostHotkeys();
        for (const rec of getPluginList()) {
          const isLoaded = shellApi._plugins.has(rec.id);
          if (!isLoaded) {
            await activatePlugin(rec, {
              win,
              shell: shellApi,
              profile,
              Anchor,
              disabled: shellApi._sessionDisabled || new Set(),
            });
          }
        }
        if (shellApi._dock && typeof shellApi._dock.focusActiveSlot === 'function') {
          await shellApi._dock.focusActiveSlot({ animateOverlays: false });
        }
        pushThemeToAllPanes();
        pushSettingsState();
        pushShellChrome({ immediate: true });
      })
      .catch((e) => {
        console.warn('[atrium] settings reset failed:', e.message);
        pushThemeToAllPanes();
        pushSettingsState();
        pushShellChrome({ immediate: true });
      });
  });

  ipcMain.on('atrium-hotbar-picker-ready', () => {
    pushThemeToAllPanes();
    pushHotbarPickerState();
  });

  ipcMain.on('atrium-hotbar-picker-close', () => {
    shellApi.closeHotbarPicker();
  });

  ipcMain.on('atrium-hotbar-pin', (payload) => {
    const id = payload && payload.id;
    if (typeof id !== 'string' || !id) return;
    const cur = pinnedHotbarIds();
    const idx = cur.indexOf(id);
    if (payload.pinned === false || (payload.pinned === undefined && idx >= 0)) {
      if (idx >= 0) cur.splice(idx, 1);
    } else if (idx < 0) {
      if (cur.length >= 5) cur.shift();
      cur.push(id);
    }
    profile.hotbar = cur;
    saveProfile(profile, { immediate: true });
    pushHotbarPickerState();
    pushShellChrome({ immediate: true });
  });

  ipcMain.on('atrium-hotbar-reorder', (payload) => {
    const order = payload && Array.isArray(payload.order) ? payload.order : null;
    if (!order) return;
    const registered = new Set((shellApi._hotbarActions || []).map((a) => a.id));
    const next = [];
    for (const id of order) {
      if (typeof id === 'string' && registered.has(id) && !next.includes(id)) {
        next.push(id);
        if (next.length >= 5) break;
      }
    }
    profile.hotbar = next;
    saveProfile(profile, { immediate: true });
    pushHotbarPickerState();
    pushShellChrome({ immediate: true });
  });
}

module.exports = { registerShellSettingsIpc };
