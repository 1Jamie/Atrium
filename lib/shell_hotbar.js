'use strict';

function createHotbarHelper({ win, shellApi, profile, pinShellChrome, pushShellChrome }) {
  function pinnedHotbarIds() {
    if (!Array.isArray(profile.hotbar)) return [];
    return profile.hotbar.filter((id) => typeof id === 'string').slice(0, 5);
  }

  function pinnedHotbarActions() {
    const byId = new Map((shellApi._hotbarActions || []).map((a) => [a.id, a]));
    return pinnedHotbarIds()
      .map((id) => byId.get(id))
      .filter(Boolean);
  }

  function hotbarPickerPayload() {
    const pinned = pinnedHotbarIds();
    return {
      open: !!shellApi._hotbarPickerOpen,
      pinned,
      actions: (shellApi._hotbarActions || []).map((a) => ({
        id: a.id,
        pluginId: a.pluginId || a.id.split(':')[0] || '',
        label: a.label,
        icon: a.icon || null,
        badge: typeof a.badge === 'function' ? a.badge() : a.badge,
        pinned: pinned.includes(a.id),
      })),
    };
  }

  function pushHotbarPickerState() {
    if (!shellApi._hotbarPickerPane) return;
    try {
      if (typeof win.sendToPaneRenderer === 'function') {
        win.sendToPaneRenderer(
          'shell_hotbar_picker',
          'atrium-hotbar-picker-state',
          hotbarPickerPayload(),
          true
        );
      }
    } catch (_) {}
  }

  shellApi.openHotbarPicker = () => {
    if (typeof shellApi.ensureHotbarPickerPane === 'function') {
      shellApi.ensureHotbarPickerPane();
    }
    shellApi._hotbarPickerOpen = true;
    if (shellApi.mode === 'game') shellApi.setMode('overlay');
    pinShellChrome();
    pushHotbarPickerState();
    pushShellChrome({ immediate: true });
  };

  shellApi.closeHotbarPicker = () => {
    if (!shellApi._hotbarPickerOpen) return;
    shellApi._hotbarPickerOpen = false;
    pinShellChrome();
    pushHotbarPickerState();
    pushShellChrome({ immediate: true });
  };

  return {
    pinnedHotbarIds,
    pinnedHotbarActions,
    hotbarPickerPayload,
    pushHotbarPickerState,
  };
}

module.exports = { createHotbarHelper };
