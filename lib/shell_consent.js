'use strict';

function buildConsentPayload(manifest, security, describePermission, extra = {}) {
  const dp = manifest.data_policy || {};
  return {
    id: manifest.id,
    name: manifest.name || manifest.title || manifest.id,
    version: manifest.version || '',
    sourceRepo: extra.sourceRepo || manifest.repository || null,
    isUpdate: !!extra.isUpdate,
    pendingToken: extra.pendingToken || null,
    pluginId: extra.pluginId || null,
    queueIndex: extra.queueIndex || 0,
    queueTotal: extra.queueTotal || 0,
    protectedPermissions: security.protectedPermissions.map((id) => ({
      id,
      ...describePermission(id),
    })),
    standardPermissions: security.standardPermissions.map((id) => ({
      id,
      ...describePermission(id),
    })),
    dataPolicy: dp,
    airgapViolation: !!security.airgapViolation,
    warnings: security.warnings || [],
  };
}

function createConsentHelper({
  ipcMain,
  shellApi,
  profile,
  saveProfile,
  analyzeSecurity,
  consentSignature,
  needsLaunchPrompt,
  describePermission,
  getPluginList,
  pushSettingsState,
  sendToSettings,
}) {
  let launchConsentPrompt = null;
  let launchConsentQueue = [];
  let launchConsentTotal = 0;
  let launchConsentReturnToGame = false;

  function triggerLaunchConsentCheck() {
    const pluginList = getPluginList();
    const undecided = [];
    for (const rec of pluginList) {
      const st = shellApi._pluginStates.get(rec.id);
      if (!st || st.status !== 'pending-consent') continue;
      if (!needsLaunchPrompt(rec.manifest, profile.plugins?.[rec.id], { isBundled: !!rec.bundled })) {
        continue;
      }
      const sec = st.security || analyzeSecurity(rec.manifest, { isBundled: !!rec.bundled });
      undecided.push({
        id: rec.id,
        name: rec.manifest.name || rec.manifest.title || rec.id,
        version: rec.manifest.version || '',
        protectedPermissions: sec.protectedPermissions.map((id) => ({
          id,
          ...describePermission(id),
        })),
        airgapViolation: !!sec.airgapViolation,
      });
    }
    if (!undecided.length) return;
    launchConsentReturnToGame = shellApi.mode === 'game';
    launchConsentPrompt = { plugins: undecided };
    shellApi.openSettings();
  }

  function advanceLaunchConsentQueue() {
    const pluginList = getPluginList();
    while (launchConsentQueue.length > 0) {
      const nextId = launchConsentQueue.shift();
      const rec = pluginList.find((p) => p.id === nextId);
      if (!rec) continue;
      const sec = rec.security || analyzeSecurity(rec.manifest, { isBundled: !!rec.bundled });
      sendToSettings(
        'atrium-plugin-consent-required',
        buildConsentPayload(rec.manifest, sec, describePermission, {
          pluginId: nextId,
          queueIndex: launchConsentTotal - launchConsentQueue.length,
          queueTotal: launchConsentTotal,
        })
      );
      return;
    }
    if (launchConsentTotal > 0) {
      launchConsentTotal = 0;
      if (launchConsentReturnToGame) {
        launchConsentReturnToGame = false;
        shellApi.closeSettings();
        shellApi.setMode('game');
      }
    }
  }

  ipcMain.on('atrium-launch-consent-action', (payload) => {
    const action = payload && payload.action;
    if (!launchConsentPrompt || !Array.isArray(launchConsentPrompt.plugins)) return;
    const items = launchConsentPrompt.plugins;
    launchConsentPrompt = null;

    if (action === 'review') {
      launchConsentQueue = items.map((p) => p.id);
      launchConsentTotal = launchConsentQueue.length;
      pushSettingsState();
      advanceLaunchConsentQueue();
      return;
    }

    const pluginList = getPluginList();
    for (const item of items) {
      const rec = pluginList.find((p) => p.id === item.id);
      if (!rec) continue;
      if (!profile.plugins[item.id]) {
        profile.plugins[item.id] = { enabled: true, storage: {} };
      }
      profile.plugins[item.id].consentDismissedSignature = consentSignature(rec.manifest);
    }
    saveProfile(profile, { immediate: true });
    pushSettingsState();
    shellApi.closeSettings();
    if (launchConsentReturnToGame) {
      launchConsentReturnToGame = false;
      shellApi.setMode('game');
    }
  });

  return {
    buildConsentPayload: (manifest, security, extra) =>
      buildConsentPayload(manifest, security, describePermission, extra),
    triggerLaunchConsentCheck,
    advanceLaunchConsentQueue,
    getLaunchConsentPrompt: () => launchConsentPrompt,
    hasActiveLaunchQueue: () => launchConsentTotal > 0,
  };
}

module.exports = { buildConsentPayload, createConsentHelper };
