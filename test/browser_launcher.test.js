'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  CHROMIUM_LEAN_FLAGS,
  FIREFOX_LEAN_PREFS,
  detectInstalledBrowsers,
  buildIsolatedBrowserLaunch,
} = require('../lib/browser_launcher');

describe('browser_launcher', () => {
  it('detects native $PATH, Flatpak exports, and .desktop browsers without duplicates', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-browser-detect-'));
    try {
      const binDir = path.join(tmp, 'bin');
      const fpBinDir = path.join(tmp, 'flatpak-bin');
      const desktopDir = path.join(tmp, 'applications');
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(fpBinDir, { recursive: true });
      fs.mkdirSync(desktopDir, { recursive: true });

      const chromiumBin = path.join(binDir, 'chromium');
      fs.writeFileSync(chromiumBin, '#!/bin/sh\n');
      fs.chmodSync(chromiumBin, 0o755);

      const fpBrave = path.join(fpBinDir, 'com.brave.Browser');
      fs.writeFileSync(fpBrave, '#!/bin/sh\n');
      fs.chmodSync(fpBrave, 0o755);

      fs.writeFileSync(
        path.join(desktopDir, 'librewolf.desktop'),
        '[Desktop Entry]\nName=LibreWolf\nExec=/opt/librewolf/librewolf %u\n'
      );

      const operaBin = path.join(binDir, 'opera');
      fs.writeFileSync(operaBin, '#!/bin/sh\n');
      fs.chmodSync(operaBin, 0o755);

      const edgeBin = path.join(binDir, 'microsoft-edge');
      fs.writeFileSync(edgeBin, '#!/bin/sh\n');
      fs.chmodSync(edgeBin, 0o755);

      const fpZen = path.join(fpBinDir, 'app.zen_browser.zen');
      fs.writeFileSync(fpZen, '#!/bin/sh\n');
      fs.chmodSync(fpZen, 0o755);

      const found = detectInstalledBrowsers({
        pathDirs: [binDir],
        flatpakBinDirs: [fpBinDir],
        desktopDirs: [desktopDir],
      });

      assert.equal(found.length, 6);
      assert.deepEqual(
        found.map((b) => b.key),
        ['chromium:native', 'brave:flatpak', 'opera:native', 'microsoft-edge:native', 'librewolf:native', 'zen:flatpak']
      );
      assert.equal(found[4].command, '/opt/librewolf/librewolf');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('builds isolated Chromium native & Flatpak launches with app/class/ozone flags', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-chromium-launch-'));
    try {
      const profileDir = path.join(tmp, 'profiles', 'chromium');
      const nativeLaunch = buildIsolatedBrowserLaunch({
        browser: { id: 'chromium', family: 'chromium', installType: 'native', command: '/usr/bin/chromium' },
        url: 'https://m.youtube.com/',
        profileDir,
        appId: 'atrium-yt',
        audioTag: { mediaRole: 'music', applicationId: 'atrium.plugin.a-youtube' },
      });
      assert.equal(nativeLaunch.command, '/usr/bin/chromium');
      assert.deepEqual(nativeLaunch.args, [
        '--app=https://m.youtube.com/',
        `--user-data-dir=${profileDir}`,
        '--class=atrium-yt',
        '--ozone-platform=wayland',
        ...CHROMIUM_LEAN_FLAGS,
      ]);
      assert.equal(nativeLaunch.env['PULSE_PROP_media.role'], 'music');
      assert.equal(nativeLaunch.env['PULSE_PROP_application.id'], 'atrium.plugin.a-youtube');

      const nonLeanLaunch = buildIsolatedBrowserLaunch({
        browser: { id: 'chromium', family: 'chromium', installType: 'native', command: '/usr/bin/chromium' },
        url: 'https://m.youtube.com/',
        profileDir,
        appId: 'atrium-yt',
        lean: false,
      });
      assert.deepEqual(nonLeanLaunch.args, [
        '--app=https://m.youtube.com/',
        `--user-data-dir=${profileDir}`,
        '--class=atrium-yt',
        '--ozone-platform=wayland',
      ]);

      const fpLaunch = buildIsolatedBrowserLaunch({
        browser: {
          id: 'brave',
          family: 'chromium',
          installType: 'flatpak',
          command: 'flatpak',
          flatpakId: 'com.brave.Browser',
        },
        url: 'https://m.youtube.com/',
        profileDir,
        appId: 'atrium-yt',
      });
      assert.equal(fpLaunch.command, 'flatpak');
      assert.equal(fpLaunch.args[0], 'run');
      assert.equal(fpLaunch.args[1], `--filesystem=${profileDir}`);
      assert.equal(fpLaunch.args[2], 'com.brave.Browser');
      for (const flag of CHROMIUM_LEAN_FLAGS) {
        assert.ok(fpLaunch.args.includes(flag), `missing lean flag ${flag}`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('builds isolated Firefox launches and writes minimal userChrome.css + user.js', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-firefox-launch-'));
    try {
      const profileDir = path.join(tmp, 'profiles', 'firefox');
      const launch = buildIsolatedBrowserLaunch({
        browser: { id: 'firefox', family: 'firefox', installType: 'native', command: '/usr/bin/firefox' },
        url: 'https://m.youtube.com/',
        profileDir,
        appId: 'atrium-yt',
      });
      assert.equal(launch.command, '/usr/bin/firefox');
      assert.deepEqual(launch.args, [
        '-profile',
        profileDir,
        '--name',
        'atrium-yt',
        '--kiosk',
        '-new-instance',
        'https://m.youtube.com/',
      ]);
      assert.equal(launch.env.MOZ_ENABLE_WAYLAND, '1');
      const css = fs.readFileSync(path.join(profileDir, 'chrome', 'userChrome.css'), 'utf8');
      assert.ok(css.includes('#navigator-toolbox'));
      const userJs = fs.readFileSync(path.join(profileDir, 'user.js'), 'utf8');
      for (const key of Object.keys(FIREFOX_LEAN_PREFS)) {
        assert.ok(userJs.includes(`"${key}"`), `missing Firefox lean pref ${key}`);
      }
      // Second invocation is idempotent (no duplicate pref lines)
      buildIsolatedBrowserLaunch({
        browser: { id: 'firefox', family: 'firefox', installType: 'native', command: '/usr/bin/firefox' },
        url: 'https://m.youtube.com/',
        profileDir,
        appId: 'atrium-yt',
      });
      const userJsAgain = fs.readFileSync(path.join(profileDir, 'user.js'), 'utf8');
      assert.equal(userJsAgain, userJs);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('detects host system Flatpaks via flatpak-spawn and forwards Wayland env', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-host-fp-'));
    try {
      const binDir = path.join(tmp, 'bin');
      const hostFpDir = path.join(tmp, 'run-host-fp-bin');
      const profileDir = path.join(tmp, 'profile');
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(hostFpDir, { recursive: true });

      const fpFirefox = path.join(hostFpDir, 'org.mozilla.firefox');
      fs.writeFileSync(fpFirefox, '#!/bin/sh\n');
      fs.chmodSync(fpFirefox, 0o755);

      const withoutSpawn = detectInstalledBrowsers({
        pathDirs: [binDir],
        flatpakBinDirs: [],
        hostFlatpakBinDirs: [hostFpDir],
        desktopDirs: [],
        hasFlatpakSpawn: false,
      });
      assert.equal(withoutSpawn.length, 0);

      const withSpawn = detectInstalledBrowsers({
        pathDirs: [binDir],
        flatpakBinDirs: [],
        hostFlatpakBinDirs: [hostFpDir],
        desktopDirs: [],
        hasFlatpakSpawn: true,
      });
      assert.equal(withSpawn.length, 1);
      assert.equal(withSpawn[0].key, 'firefox:flatpak');
      assert.equal(withSpawn[0].hostFlatpak, true);
      assert.equal(withSpawn[0].command, 'flatpak-spawn');

      const launch = buildIsolatedBrowserLaunch({
        browser: withSpawn[0],
        url: 'https://www.youtube.com/',
        profileDir,
        appId: 'atrium-yt',
      });
      assert.equal(launch.command, 'sh');
      assert.equal(launch.args[0], '-c');
      assert.ok(launch.args[1].includes('flatpak-spawn --host'));
      assert.ok(launch.args[1].includes('WAYLAND_DISPLAY=$WAYLAND_DISPLAY'));
      assert.ok(launch.args[1].includes('XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR'));
      assert.ok(launch.args.includes('flatpak'));
      assert.ok(launch.args.includes('org.mozilla.firefox'));
      assert.ok(launch.args.includes('--env=MOZ_ENABLE_WAYLAND=1'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('detects host-exported Distrobox WebBrowser desktop files and preserves prefixArgs', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-distrobox-desktop-'));
    try {
      const desktopDir = path.join(tmp, 'applications');
      const profileDir = path.join(tmp, 'profile');
      fs.mkdirSync(desktopDir, { recursive: true });

      fs.writeFileSync(
        path.join(desktopDir, 'fedora-opera-gx.desktop'),
        [
          '[Desktop Entry]',
          'Name=Opera GX (on fedora)',
          'Exec=/usr/bin/distrobox-enter  -n fedora  --   opera-gx  %U',
          'Categories=Network;WebBrowser;',
        ].join('\n')
      );
      fs.writeFileSync(
        path.join(desktopDir, 'hidden-firefox.desktop'),
        [
          '[Desktop Entry]',
          'Name=Hidden Firefox',
          'Exec=/usr/bin/firefox %u',
          'Categories=Network;WebBrowser;',
          'NoDisplay=true',
        ].join('\n')
      );
      fs.writeFileSync(
        path.join(desktopDir, 'not-a-browser.desktop'),
        [
          '[Desktop Entry]',
          'Name=Firefox Helper',
          'Exec=/usr/bin/firefox --helper',
          'Categories=Utility;',
        ].join('\n')
      );

      const found = detectInstalledBrowsers({
        pathDirs: [],
        flatpakBinDirs: [],
        hostFlatpakBinDirs: [],
        desktopDirs: [desktopDir],
        hasFlatpakSpawn: false,
      });
      assert.equal(found.length, 1);
      assert.equal(found[0].key, 'opera:native');
      assert.equal(found[0].name, 'Opera GX (on fedora)');
      assert.equal(found[0].command, '/usr/bin/distrobox-enter');
      assert.deepEqual(found[0].prefixArgs, ['-n', 'fedora', '--', 'opera-gx']);

      const launch = buildIsolatedBrowserLaunch({
        browser: found[0],
        url: 'https://www.youtube.com/',
        profileDir,
        appId: 'atrium-yt',
      });
      assert.equal(launch.command, '/usr/bin/distrobox-enter');
      assert.deepEqual(launch.args.slice(0, 4), ['-n', 'fedora', '--', 'opera-gx']);
      assert.ok(launch.args.includes('--app=https://www.youtube.com/'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('launches Chromium and Firefox with normal user profile when profileDir is omitted', () => {
    const chromeLaunch = buildIsolatedBrowserLaunch({
      browser: {
        id: 'google-chrome',
        family: 'chromium',
        installType: 'flatpak',
        command: 'flatpak',
        flatpakId: 'com.google.Chrome',
      },
      url: 'https://m.youtube.com/',
      appId: 'atrium-yt',
    });
    assert.equal(chromeLaunch.command, 'flatpak');
    assert.ok(!chromeLaunch.args.some((a) => a.startsWith('--user-data-dir=')));
    assert.ok(!chromeLaunch.args.some((a) => a.startsWith('--filesystem=')));
    assert.ok(chromeLaunch.args.includes('--app=https://m.youtube.com/'));

    const firefoxLaunch = buildIsolatedBrowserLaunch({
      browser: {
        id: 'firefox',
        family: 'firefox',
        installType: 'flatpak',
        command: 'flatpak-spawn',
        flatpakId: 'org.mozilla.firefox',
        hostFlatpak: true,
      },
      url: 'https://m.youtube.com/',
      appId: 'atrium-yt',
    });
    assert.equal(firefoxLaunch.command, 'sh');
    assert.ok(!firefoxLaunch.args.includes('-profile'));
    assert.ok(!firefoxLaunch.args.some((a) => a.startsWith('--filesystem=')));
    assert.ok(firefoxLaunch.args.includes('-new-instance'));
  });
});
