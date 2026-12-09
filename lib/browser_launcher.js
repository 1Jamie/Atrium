'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const KNOWN_BROWSERS = Object.freeze([
  {
    id: 'chromium',
    name: 'Chromium',
    family: 'chromium',
    bins: ['chromium', 'chromium-browser', 'chromium-freeworld'],
    desktopIds: ['chromium.desktop', 'org.chromium.Chromium.desktop'],
    flatpakIds: ['org.chromium.Chromium'],
  },
  {
    id: 'google-chrome',
    name: 'Google Chrome',
    family: 'chromium',
    bins: ['google-chrome', 'google-chrome-stable', 'google-chrome-beta', 'google-chrome-unstable'],
    desktopIds: ['google-chrome.desktop', 'com.google.Chrome.desktop'],
    flatpakIds: ['com.google.Chrome'],
  },
  {
    id: 'brave',
    name: 'Brave',
    family: 'chromium',
    bins: ['brave', 'brave-browser'],
    desktopIds: ['brave-browser.desktop', 'com.brave.Browser.desktop'],
    flatpakIds: ['com.brave.Browser'],
  },
  {
    id: 'vivaldi',
    name: 'Vivaldi',
    family: 'chromium',
    bins: ['vivaldi', 'vivaldi-stable', 'vivaldi-snapshot'],
    desktopIds: ['vivaldi-stable.desktop', 'vivaldi.desktop', 'com.vivaldi.Vivaldi.desktop'],
    flatpakIds: ['com.vivaldi.Vivaldi'],
  },
  {
    id: 'opera',
    name: 'Opera',
    family: 'chromium',
    bins: ['opera', 'opera-stable', 'opera-beta', 'opera-gx'],
    desktopIds: ['opera.desktop', 'opera-gx.desktop', 'com.opera.Opera.desktop'],
    flatpakIds: ['com.opera.Opera'],
  },
  {
    id: 'microsoft-edge',
    name: 'Microsoft Edge',
    family: 'chromium',
    bins: ['microsoft-edge', 'microsoft-edge-stable'],
    desktopIds: ['microsoft-edge.desktop', 'com.microsoft.Edge.desktop'],
    flatpakIds: ['com.microsoft.Edge'],
  },
  {
    id: 'ungoogled-chromium',
    name: 'Ungoogled Chromium',
    family: 'chromium',
    bins: ['ungoogled-chromium'],
    desktopIds: ['io.github.ungoogled_software.ungoogled_chromium.desktop'],
    flatpakIds: ['io.github.ungoogled_software.ungoogled_chromium'],
  },
  {
    id: 'firefox',
    name: 'Firefox',
    family: 'firefox',
    bins: ['firefox', 'firefox-esr', 'firefox-developer-edition'],
    desktopIds: ['firefox.desktop', 'firefox-esr.desktop', 'org.mozilla.firefox.desktop'],
    flatpakIds: ['org.mozilla.firefox'],
  },
  {
    id: 'librewolf',
    name: 'LibreWolf',
    family: 'firefox',
    bins: ['librewolf'],
    desktopIds: ['librewolf.desktop', 'io.gitlab.librewolf-community.desktop'],
    flatpakIds: ['io.gitlab.librewolf-community'],
  },
  {
    id: 'floorp',
    name: 'Floorp',
    family: 'firefox',
    bins: ['floorp'],
    desktopIds: ['floorp.desktop', 'one.ablaze.floorp.desktop'],
    flatpakIds: ['one.ablaze.floorp'],
  },
  {
    id: 'zen',
    name: 'Zen Browser',
    family: 'firefox',
    bins: ['zen-browser', 'zen'],
    desktopIds: ['app.zen_browser.zen.desktop', 'zen.desktop', 'zen-browser.desktop'],
    flatpakIds: ['app.zen_browser.zen'],
  },
  {
    id: 'waterfox',
    name: 'Waterfox',
    family: 'firefox',
    bins: ['waterfox', 'waterfox-g'],
    desktopIds: ['net.waterfox.waterfox.desktop', 'waterfox.desktop'],
    flatpakIds: ['net.waterfox.waterfox'],
  },
]);

const CHROMIUM_LEAN_FLAGS = Object.freeze([
  '--disable-default-apps',
  '--disable-translate',
  '--disable-domain-reliability',
  '--metrics-recording-only',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-features=Translate,BackForwardCache,MediaRouter,OptimizationHints,InterestFeedContentSuggestions',
  '--disk-cache-size=33554432',
]);

const FIREFOX_LEAN_PREFS = Object.freeze({
  'toolkit.legacyUserProfileCustomizations.stylesheets': true,
  'dom.ipc.processCount': 1,
  'browser.sessionhistory.max_total_viewers': 0,
  'browser.cache.memory.capacity': 32768,
  'browser.cache.disk.capacity': 32768,
  'media.ffmpeg.vaapi.enabled': true,
  'toolkit.telemetry.enabled': false,
  'datareporting.healthreport.uploadEnabled': false,
  'extensions.pocket.enabled': false,
  'browser.shell.checkDefaultBrowser': false,
  'browser.startup.homepage_override.mstone': 'ignore',
  'browser.tabs.warnOnClose': false,
});

function isExecutable(fsImpl, filePath) {
  try {
    fsImpl.accessSync(filePath, fs.constants.X_OK);
    const st = fsImpl.statSync(filePath);
    return st.isFile();
  } catch (_) {
    return false;
  }
}

const DESKTOP_FIELD_CODES = new Set([
  '%u',
  '%U',
  '%f',
  '%F',
  '%i',
  '%c',
  '%k',
  '%d',
  '%D',
  '%n',
  '%N',
  '%v',
  '%m',
]);

function splitExecArgs(execLine) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let inToken = false;
  for (let i = 0; i < execLine.length; i += 1) {
    const ch = execLine[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < execLine.length) {
        cur += execLine[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      inToken = true;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) {
        if (!DESKTOP_FIELD_CODES.has(cur)) tokens.push(cur);
        cur = '';
        inToken = false;
      }
    } else if (ch === '\\' && i + 1 < execLine.length) {
      cur += execLine[i + 1];
      i += 1;
      inToken = true;
    } else {
      cur += ch;
      inToken = true;
    }
  }
  if (inToken && !DESKTOP_FIELD_CODES.has(cur)) {
    tokens.push(cur);
  }
  return tokens;
}

function parseDesktopEntry(fsImpl, desktopPath) {
  try {
    const raw = fsImpl.readFileSync(desktopPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    let inEntry = false;
    let name = '';
    let execLine = '';
    let categories = [];
    let noDisplay = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (trimmed.startsWith('[')) {
        inEntry = trimmed === '[Desktop Entry]';
        continue;
      }
      if (!inEntry) continue;
      if (trimmed.startsWith('Name=')) {
        name = trimmed.slice(5).trim();
      } else if (trimmed.startsWith('Exec=')) {
        execLine = trimmed.slice(5).trim();
      } else if (trimmed.startsWith('Categories=')) {
        categories = trimmed
          .slice(11)
          .split(';')
          .map((c) => c.trim())
          .filter(Boolean);
      } else if (trimmed.startsWith('NoDisplay=')) {
        noDisplay = trimmed.slice(10).trim().toLowerCase() === 'true';
      }
    }
    const execTokens = splitExecArgs(execLine);
    if (!execTokens.length) return null;
    return { name, execTokens, categories, noDisplay };
  } catch (_) {
    return null;
  }
}

function extractTargetBinFromExecTokens(execTokens) {
  if (!Array.isArray(execTokens) || !execTokens.length) return '';
  if (path.basename(execTokens[0]) === 'distrobox-enter') {
    const dashIdx = execTokens.indexOf('--');
    if (dashIdx !== -1 && execTokens[dashIdx + 1]) {
      return path.basename(execTokens[dashIdx + 1]);
    }
  }
  return path.basename(execTokens[0]);
}

function uniqueStrings(items) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

/**
 * Auto-detect installed browsers via $PATH, .desktop entries, and Flatpak exports
 * (including host system Flatpaks when running inside a container via flatpak-spawn).
 */
function detectInstalledBrowsers(opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const env = opts.env || process.env;
  const home = opts.home || os.homedir();
  const pathDirs = opts.pathDirs
    ? [...opts.pathDirs]
    : uniqueStrings([
        ...String(env.PATH || '')
          .split(path.delimiter)
          .filter(Boolean),
        '/snap/bin',
      ]);
  const hasFlatpakSpawn =
    typeof opts.hasFlatpakSpawn === 'boolean'
      ? opts.hasFlatpakSpawn
      : pathDirs.some((d) => isExecutable(fsImpl, path.join(d, 'flatpak-spawn')));
  const flatpakBinDirs = opts.flatpakBinDirs || [
    '/var/lib/flatpak/exports/bin',
    path.join(home, '.local', 'share', 'flatpak', 'exports', 'bin'),
  ];
  const hostFlatpakBinDirs = opts.hostFlatpakBinDirs || ['/run/host/var/lib/flatpak/exports/bin'];
  const xdgDataAppDirs = String(env.XDG_DATA_DIRS || '')
    .split(path.delimiter)
    .filter(Boolean)
    .map((d) => path.join(d, 'applications'));
  const desktopDirs = opts.desktopDirs
    ? [...opts.desktopDirs]
    : uniqueStrings([
        ...xdgDataAppDirs,
        '/usr/share/applications',
        '/usr/local/share/applications',
        path.join(home, '.local', 'share', 'applications'),
        '/var/lib/flatpak/exports/share/applications',
        path.join(home, '.local', 'share', 'flatpak', 'exports', 'share', 'applications'),
        '/var/lib/snapd/desktop/applications',
        ...(hasFlatpakSpawn ? ['/run/host/var/lib/flatpak/exports/share/applications'] : []),
      ]);

  const found = [];
  const seenKeys = new Set();

  function addCandidate(entry) {
    const key = `${entry.id}:${entry.installType}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    found.push(entry);
  }

  for (const spec of KNOWN_BROWSERS) {
    // 1. Native $PATH binaries
    for (const binName of spec.bins) {
      let resolved = null;
      for (const dir of pathDirs) {
        const candidate = path.join(dir, binName);
        if (isExecutable(fsImpl, candidate)) {
          resolved = candidate;
          break;
        }
      }
      if (resolved) {
        addCandidate({
          id: spec.id,
          name: spec.name,
          family: spec.family,
          installType: 'native',
          command: resolved,
          prefixArgs: [],
          flatpakId: null,
          hostFlatpak: false,
          desktopFile: null,
          key: `${spec.id}:native`,
        });
        break;
      }
    }

    // 2. Flatpak exports/bin (local exports first, then host exports via flatpak-spawn)
    const fpDirPairs = [
      ...flatpakBinDirs.map((dir) => ({ dir, isHost: false })),
      ...(hasFlatpakSpawn ? hostFlatpakBinDirs.map((dir) => ({ dir, isHost: true })) : []),
    ];
    for (const fpId of spec.flatpakIds) {
      for (const { dir: fpDir, isHost } of fpDirPairs) {
        const fpBin = path.join(fpDir, fpId);
        if (isExecutable(fsImpl, fpBin)) {
          addCandidate({
            id: spec.id,
            name: `${spec.name} (Flatpak)`,
            family: spec.family,
            installType: 'flatpak',
            command: isHost ? 'flatpak-spawn' : 'flatpak',
            prefixArgs: [],
            flatpakId: fpId,
            hostFlatpak: isHost,
            desktopFile: null,
            key: `${spec.id}:flatpak`,
          });
          break;
        }
      }
    }

    // 3. Exact .desktop entries fallback (if neither PATH nor exports/bin already caught it)
    for (const dDir of desktopDirs) {
      for (const dFile of spec.desktopIds) {
        const fullDesktop = path.join(dDir, dFile);
        if (!fsImpl.existsSync(fullDesktop)) continue;
        const isFlatpakDesktop =
          dDir.includes('flatpak') || spec.flatpakIds.some((id) => dFile === `${id}.desktop`);
        if (isFlatpakDesktop) {
          const fpId = spec.flatpakIds.find((id) => dFile === `${id}.desktop`) || spec.flatpakIds[0];
          const isHost = dDir.startsWith('/run/host/');
          if (fpId && (!isHost || hasFlatpakSpawn)) {
            addCandidate({
              id: spec.id,
              name: `${spec.name} (Flatpak)`,
              family: spec.family,
              installType: 'flatpak',
              command: isHost ? 'flatpak-spawn' : 'flatpak',
              prefixArgs: [],
              flatpakId: fpId,
              hostFlatpak: isHost,
              desktopFile: fullDesktop,
              key: `${spec.id}:flatpak`,
            });
          }
        } else {
          const entry = parseDesktopEntry(fsImpl, fullDesktop);
          if (entry && !entry.noDisplay && path.basename(entry.execTokens[0]) !== 'flatpak') {
            addCandidate({
              id: spec.id,
              name: spec.name,
              family: spec.family,
              installType: 'native',
              command: entry.execTokens[0],
              prefixArgs: entry.execTokens.slice(1),
              flatpakId: null,
              hostFlatpak: false,
              desktopFile: fullDesktop,
              key: `${spec.id}:native`,
            });
          }
        }
      }
    }
  }

  // 4. Scan desktopDirs for WebBrowser .desktop files (catches host-exported Distrobox/custom browsers)
  for (const dDir of desktopDirs) {
    let files = [];
    try {
      files = fsImpl.readdirSync(dDir);
    } catch (_) {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith('.desktop')) continue;
      const fullDesktop = path.join(dDir, file);
      const entry = parseDesktopEntry(fsImpl, fullDesktop);
      if (!entry || entry.noDisplay || !entry.categories.includes('WebBrowser')) continue;
      if (path.basename(entry.execTokens[0]) === 'flatpak') continue;
      const targetBin = extractTargetBinFromExecTokens(entry.execTokens).toLowerCase();
      if (!targetBin) continue;
      const matchedSpec = KNOWN_BROWSERS.find((spec) =>
        spec.bins.some((bin) => bin.toLowerCase() === targetBin)
      );
      if (!matchedSpec) continue;
      addCandidate({
        id: matchedSpec.id,
        name: entry.name || matchedSpec.name,
        family: matchedSpec.family,
        installType: 'native',
        command: entry.execTokens[0],
        prefixArgs: entry.execTokens.slice(1),
        flatpakId: null,
        hostFlatpak: false,
        desktopFile: fullDesktop,
        key: `${matchedSpec.id}:native`,
      });
    }
  }

  return found;
}

function ensureFirefoxMinimalChrome(profileDir, fsImpl = fs, { lean = true } = {}) {
  const chromeDir = path.join(profileDir, 'chrome');
  fsImpl.mkdirSync(chromeDir, { recursive: true });
  const cssPath = path.join(chromeDir, 'userChrome.css');
  const cssRule = '#navigator-toolbox { visibility: collapse !important; }\n';
  let existingCss = '';
  try {
    if (fsImpl.existsSync(cssPath)) existingCss = fsImpl.readFileSync(cssPath, 'utf8');
  } catch (_) {}
  if (!existingCss.includes('#navigator-toolbox')) {
    fsImpl.writeFileSync(cssPath, existingCss + cssRule, 'utf8');
  }

  const userJsPath = path.join(profileDir, 'user.js');
  const prefsToApply = lean
    ? FIREFOX_LEAN_PREFS
    : { 'toolkit.legacyUserProfileCustomizations.stylesheets': true };
  let existingUserJs = '';
  try {
    if (fsImpl.existsSync(userJsPath)) existingUserJs = fsImpl.readFileSync(userJsPath, 'utf8');
  } catch (_) {}
  let additions = '';
  for (const [key, val] of Object.entries(prefsToApply)) {
    if (!existingUserJs.includes(`"${key}"`)) {
      additions += `user_pref(${JSON.stringify(key)}, ${JSON.stringify(val)});\n`;
    }
  }
  if (additions) {
    const prefix = existingUserJs && !existingUserJs.endsWith('\n') ? '\n' : '';
    fsImpl.writeFileSync(userJsPath, existingUserJs + prefix + additions, 'utf8');
  }
}

function buildFlatpakLaunch({
  profileDir = null,
  flatpakId,
  extraFlatpakArgs = [],
  browserArgs,
  env,
  hostFlatpak = false,
  matchAppId,
  family,
}) {
  const sessionTag = process.env.LOTUS_NEST_SESSION;
  const flatpakArgs = [
    'run',
    ...(profileDir ? [`--filesystem=${profileDir}`] : []),
    ...(sessionTag ? [`--env=LOTUS_NEST_SESSION=${sessionTag}`] : []),
    ...extraFlatpakArgs,
    flatpakId,
    ...browserArgs,
  ];
  if (hostFlatpak) {
    const hostEnvFlags = Object.entries(env).map(([k, v]) => `--env=${k}=${v}`);
    if (sessionTag) hostEnvFlags.push(`--env=LOTUS_NEST_SESSION=${sessionTag}`);
    return {
      command: 'sh',
      args: [
        '-c',
        'exec flatpak-spawn --host --env="WAYLAND_DISPLAY=$WAYLAND_DISPLAY" --env="XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR" "$@"',
        '_',
        ...hostEnvFlags,
        'flatpak',
        ...flatpakArgs,
      ],
      env,
      matchAppId,
      family,
      installType: 'flatpak',
    };
  }
  return {
    command: 'flatpak',
    args: flatpakArgs,
    env,
    matchAppId,
    family,
    installType: 'flatpak',
  };
}

/**
 * Build isolated Wayland launch args & profile setup for Chromium or Firefox family browsers.
 * When `profileDir` is omitted (`null`/`undefined`), launches the browser with its normal
 * default user data directory and keystores so existing logins/cookies work automatically.
 */
function buildIsolatedBrowserLaunch({
  browser,
  url,
  profileDir = null,
  appId = 'atrium-app',
  audioTag = null,
  lean = true,
  fsImpl = fs,
}) {
  if (!browser || typeof browser !== 'object') {
    throw new Error('buildIsolatedBrowserLaunch: browser descriptor required');
  }
  let parsed;
  try {
    parsed = new URL(String(url || ''));
  } catch (_) {
    throw new Error('buildIsolatedBrowserLaunch: valid URL required');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`buildIsolatedBrowserLaunch: unsupported URL scheme "${parsed.protocol}"`);
  }
  const hasCustomProfile = typeof profileDir === 'string' && profileDir.trim().length > 0;
  const resolvedProfileDir = hasCustomProfile ? profileDir.trim() : null;

  const safeUrl = parsed.toString();
  const safeAppId = String(appId || 'atrium-app').replace(/[^A-Za-z0-9._-]/g, '-');
  if (resolvedProfileDir) {
    fsImpl.mkdirSync(resolvedProfileDir, { recursive: true });
  }

  const env = {};
  if (audioTag && typeof audioTag === 'object') {
    if (audioTag.mediaRole) env['PULSE_PROP_media.role'] = String(audioTag.mediaRole);
    if (audioTag.applicationId) env['PULSE_PROP_application.id'] = String(audioTag.applicationId);
  }
  const prefixArgs = Array.isArray(browser.prefixArgs) ? browser.prefixArgs : [];

  if (browser.family === 'chromium') {
    const browserArgs = [
      `--app=${safeUrl}`,
      ...(resolvedProfileDir ? [`--user-data-dir=${resolvedProfileDir}`] : []),
      `--class=${safeAppId}`,
      '--ozone-platform=wayland',
      ...(lean !== false ? CHROMIUM_LEAN_FLAGS : []),
    ];
    if (browser.installType === 'flatpak' && browser.flatpakId) {
      return buildFlatpakLaunch({
        profileDir: resolvedProfileDir,
        flatpakId: browser.flatpakId,
        browserArgs,
        env,
        hostFlatpak: browser.hostFlatpak === true,
        matchAppId: safeAppId,
        family: 'chromium',
      });
    }
    return {
      command: browser.command,
      args: [...prefixArgs, ...browserArgs],
      env,
      matchAppId: safeAppId,
      family: 'chromium',
      installType: 'native',
    };
  }

  if (browser.family === 'firefox') {
    if (resolvedProfileDir) {
      ensureFirefoxMinimalChrome(resolvedProfileDir, fsImpl, { lean: lean !== false });
    }
    env.MOZ_ENABLE_WAYLAND = '1';
    env.GTK_CSD = '0';
    env.MOZ_GTK_TITLEBAR_DECORATION = 'none';
    const browserArgs = [
      ...(resolvedProfileDir ? ['-profile', resolvedProfileDir] : []),
      '--name',
      safeAppId,
      '--kiosk',
      '-new-instance',
      safeUrl,
    ];
    if (browser.installType === 'flatpak' && browser.flatpakId) {
      return buildFlatpakLaunch({
        profileDir: resolvedProfileDir,
        flatpakId: browser.flatpakId,
        extraFlatpakArgs: [
          '--env=MOZ_ENABLE_WAYLAND=1',
          '--env=GTK_CSD=0',
          '--env=MOZ_GTK_TITLEBAR_DECORATION=none',
        ],
        browserArgs,
        env,
        hostFlatpak: browser.hostFlatpak === true,
        matchAppId: safeAppId,
        family: 'firefox',
      });
    }
    return {
      command: browser.command,
      args: [...prefixArgs, ...browserArgs],
      env,
      matchAppId: safeAppId,
      family: 'firefox',
      installType: 'native',
    };
  }

  throw new Error(`buildIsolatedBrowserLaunch: unsupported browser family "${browser.family}"`);
}

module.exports = {
  KNOWN_BROWSERS,
  CHROMIUM_LEAN_FLAGS,
  FIREFOX_LEAN_PREFS,
  parseDesktopEntry,
  extractTargetBinFromExecTokens,
  detectInstalledBrowsers,
  buildIsolatedBrowserLaunch,
  ensureFirefoxMinimalChrome,
};
