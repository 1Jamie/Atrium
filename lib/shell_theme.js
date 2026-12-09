'use strict';

function getBackdropBlurPreset(theme) {
  if (theme === 'theme4') {
    return { enabled: true, passes: 3, offset: 3.0, brightness: 0.84, noise: 0.014 };
  }
  if (theme === 'theme1') {
    return { enabled: true, passes: 2, offset: 1.5, brightness: 0.85, noise: 0.008 };
  }
  return null;
}

function createThemeHelper({ win, shellApi }) {
  let lastEmittedTheme = null;

  function pushThemeToAllPanes() {
    const theme = shellApi.getTheme();
    const blurCfg = getBackdropBlurPreset(theme);
    const chromePaneIds = [
      'main',
      'shell_stage',
      'shell_nav',
      'shell_hotbar',
      'shell_settings',
      'shell_hotbar_picker',
    ];
    if (typeof win.setPaneBackdropBlur === 'function') {
      for (const id of chromePaneIds) {
        try {
          win.setPaneBackdropBlur(id, blurCfg);
        } catch (_) {}
      }
    }
    if (theme !== lastEmittedTheme) {
      lastEmittedTheme = theme;
      shellApi.emit('theme', { theme });
    }
    if (typeof win.sendToPaneRenderer !== 'function') return;
    const payload = { theme };
    for (const id of chromePaneIds) {
      try {
        win.sendToPaneRenderer(id, 'atrium-theme', payload, true);
      } catch (_) {}
    }
    for (const { ctx } of shellApi._plugins.values()) {
      if (!ctx || typeof ctx._listPaneIds !== 'function') continue;
      for (const pid of ctx._listPaneIds()) {
        try {
          win.sendToPaneRenderer(pid, 'atrium-theme', payload, true);
        } catch (_) {}
      }
    }
  }

  return { getBackdropBlurPreset, pushThemeToAllPanes };
}

module.exports = { getBackdropBlurPreset, createThemeHelper };
