'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');

const { parseRepoSource, pickZipAsset } = require('../lib/plugin_registry');
const {
  stagePluginSource,
  commitStagedPlugin,
  removeInstalledPlugin,
} = require('../lib/plugin_installer');
const { validateManifest } = require('../lib/plugin_permissions');
const { purgePluginRequireCache } = require('../lib/plugin_manager');
const { mirrorPluginResource, removePluginResource, resourceRootDir } = require('../lib/profile');
const { createPluginScaffold } = require('../scripts/create-plugin');

describe('plugin registry and installer', () => {
  it('parses owner/repo, GitHub URLs, release tag URLs, and zip URLs', () => {
    assert.deepEqual(parseRepoSource('1Jamie/atrium-discord'), {
      kind: 'github',
      repo: '1Jamie/atrium-discord',
      tag: null,
    });
    assert.deepEqual(parseRepoSource('https://github.com/1Jamie/atrium-edge-gestures.git'), {
      kind: 'github',
      repo: '1Jamie/atrium-edge-gestures',
      tag: null,
    });
    assert.deepEqual(parseRepoSource('https://github.com/1Jamie/atrium-discord/releases/tag/v0.5.0'), {
      kind: 'github',
      repo: '1Jamie/atrium-discord',
      tag: 'v0.5.0',
    });
    assert.deepEqual(parseRepoSource('https://example.com/plugin-1.0.0.zip'), {
      kind: 'zip-url',
      url: 'https://example.com/plugin-1.0.0.zip',
    });
  });

  it('picks preferred zip asset and falls back when repo name differs from plugin id', () => {
    const assets = [
      { name: 'checksums.txt', browser_download_url: 'https://x/c' },
      { name: 'discord-sidecar-0.5.0.zip', browser_download_url: 'https://x/d' },
      { name: 'other.zip', browser_download_url: 'https://x/o' },
    ];
    assert.equal(pickZipAsset(assets, 'discord-sidecar', '0.5.0').name, 'discord-sidecar-0.5.0.zip');
    assert.equal(pickZipAsset(assets, null, null).name, 'discord-sidecar-0.5.0.zip');
  });

  it('stages, rejects missing data_policy, commits, mirrors resources, purges cache, and removes', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-inst-test-'));
    const prevCache = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = path.join(tmp, 'cache');

    try {
      // Missing data_policy must fail during staging
      const badDir = path.join(tmp, 'bad-plugin');
      fs.mkdirSync(badDir, { recursive: true });
      fs.writeFileSync(
        path.join(badDir, 'plugin.json'),
        JSON.stringify({ id: 'bad-plugin', version: '0.1.0', permissions: ['ui:dock'] })
      );
      await assert.rejects(() => stagePluginSource(badDir), /data_policy block is required/);

      // Valid zipped plugin
      const srcDir = path.join(tmp, 'my-widget');
      fs.mkdirSync(path.join(srcDir, 'ui'), { recursive: true });
      fs.writeFileSync(
        path.join(srcDir, 'plugin.json'),
        JSON.stringify({
          id: 'my-widget',
          name: 'My Widget',
          version: '1.0.0',
          host: 'host.js',
          repository: 'owner/my-widget',
          permissions: ['ui:dock'],
          data_policy: {
            egress: 'none',
            persistence: 'none',
            local_derived_signals: 'none',
          },
        })
      );
      fs.writeFileSync(path.join(srcDir, 'host.js'), 'module.exports = { version: 1 };\n');
      fs.writeFileSync(path.join(srcDir, 'ui', 'index.html'), '<h1>hi</h1>');

      const zipPath = path.join(tmp, 'my-widget-1.0.0.zip');
      const zr = spawnSync('zip', ['-r', zipPath, '.'], { cwd: srcDir });
      assert.equal(zr.status, 0);

      const staged = await stagePluginSource(zipPath);
      assert.equal(staged.id, 'my-widget');
      assert.equal(staged.security.requiresConsent, false);

      const pluginsRoot = path.join(tmp, 'plugins');
      const profile = { plugins: {} };
      const dest = commitStagedPlugin(staged, { pluginsDir: pluginsRoot, profile });
      assert.ok(fs.existsSync(path.join(dest, '.atrium-user-plugin')));
      assert.equal(profile.plugins['my-widget'].installedVersion, '1.0.0');

      // Resource mirroring for live hot-install
      mirrorPluginResource('my-widget', dest);
      const mirroredHtml = path.join(resourceRootDir(), 'plugins', 'my-widget', 'ui', 'index.html');
      assert.equal(fs.readFileSync(mirroredHtml, 'utf8'), '<h1>hi</h1>');

      // require.cache purge for hot-update
      const loaded = require(path.join(dest, 'host.js'));
      assert.equal(loaded.version, 1);
      purgePluginRequireCache(dest);
      assert.equal(require.cache[path.join(dest, 'host.js')], undefined);

      // Remove cleanly
      removeInstalledPlugin('my-widget', { pluginsDir: pluginsRoot, profile });
      removePluginResource('my-widget');
      assert.equal(fs.existsSync(dest), false);
      assert.equal(fs.existsSync(mirroredHtml), false);
      assert.equal(profile.plugins['my-widget'], undefined);
    } finally {
      if (prevCache === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevCache;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('scaffolds a valid plugin with explicit none data_policy and _reference_capabilities', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-scaffold-'));
    try {
      const dest = createPluginScaffold('cool-widget', path.join(tmp, 'cool-widget'));
      const manifest = JSON.parse(fs.readFileSync(path.join(dest, 'plugin.json'), 'utf8'));
      assert.ok(manifest._reference_capabilities);
      assert.ok(manifest._reference_capabilities.permissions['telemetry:game-activity']);
      assert.equal(manifest.data_policy.egress, 'none');
      assert.equal(manifest.data_policy.persistence, 'none');
      assert.equal(manifest.data_policy.local_derived_signals, 'none');
      const res = validateManifest(manifest);
      assert.equal(res.ok, true, res.errors.join(', '));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
