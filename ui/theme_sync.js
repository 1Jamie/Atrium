(function () {
  if (window.__atriumThemeSyncInstalled) return;
  window.__atriumThemeSyncInstalled = true;

  function applyTheme(theme) {
    if (!theme) return;
    document.documentElement.setAttribute('data-theme', String(theme));
  }

  if (!document.documentElement.getAttribute('data-theme')) {
    applyTheme('theme4');
  }

  window.addEventListener('atrium-theme', (e) => applyTheme(e.detail && e.detail.theme));
  window.addEventListener('atrium-shell-chrome', (e) => {
    if (e.detail && e.detail.theme) applyTheme(e.detail.theme);
  });

  const src = window.lotus?.on
    ? window.lotus
    : window.lotus?.ipc?.on
      ? window.lotus.ipc
      : null;
  if (src) {
    src.on('atrium-theme', (d) => applyTheme(d && d.theme));
    src.on('atrium-shell-chrome', (d) => {
      if (d && d.theme) applyTheme(d.theme);
    });
  }
})();
