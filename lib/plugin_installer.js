'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createWriteStream } = require('fs');
const { nativeAbiMismatch, USER_PLUGIN_MARK } = require('./plugin_manager');
const {
  validateManifest,
  analyzeSecurity,
  normalizeRepository,
  consentSignature,
} = require('./plugin_permissions');
const { satisfiesRange } = require('./semver');
const { parseRepoSource, fetchReleases, pickUpdateCandidate } = require('./plugin_registry');

function readAtriumVersion() {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8')
    );
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch (_) {
    return null;
  }
}

function listZipMembers(zipPath) {
  const r = spawnSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`cannot inspect zip archive: ${zipPath}`);
  }
  return r.stdout.split('\n').filter(Boolean);
}

function assertSafeZipMembers(names) {
  for (const name of names) {
    if (name.startsWith('/') || name.includes('\\') || name.split('/').includes('..')) {
      throw new Error(`refusing unsafe zip entry "${name}"`);
    }
  }
}

async function downloadZip(url, destPath, onProgress, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch API unavailable');
  }
  const headers = { 'User-Agent': 'lotus-atrium' };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token && /github\.com|githubusercontent\.com/i.test(url)) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetchImpl(url, { redirect: 'follow', headers });
  if (!res.ok || !res.body) {
    throw new Error(`download failed: HTTP ${res.status} (${url})`);
  }

  const total = Number(res.headers.get('content-length')) || 0;
  let got = 0;
  let lastPct = -1;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const out = createWriteStream(destPath, { mode: 0o600 });
  const reader = res.body.getReader();

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.byteLength;
      await new Promise((resolve, reject) => {
        out.write(Buffer.from(value), (err) => (err ? reject(err) : resolve()));
      });
      if (total > 0 && typeof onProgress === 'function') {
        const pct = Math.min(99, Math.floor((got / total) * 100));
        if (pct !== lastPct && (pct === 0 || pct === 99 || pct - lastPct >= 5)) {
          lastPct = pct;
          onProgress({ phase: 'download', message: `Downloading… ${pct}%`, percent: pct });
        }
      }
    }
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
  } catch (e) {
    try { out.destroy(); } catch (_) {}
    try { fs.unlinkSync(destPath); } catch (_) {}
    throw e;
  }
  if (typeof onProgress === 'function') {
    onProgress({ phase: 'download', message: 'Downloaded', percent: 100 });
  }
}

function stageFromLocalDir(dirPath) {
  const cleanupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-plugin-'));
  const stagingRoot = path.join(cleanupDir, 'plugin');
  fs.cpSync(dirPath, stagingRoot, {
    recursive: true,
    filter: (src) => path.basename(src) !== '.git',
  });
  return { stagingRoot, cleanupDir };
}

function stageFromZipFile(zipPath, existingCleanupDir = null) {
  const names = listZipMembers(zipPath);
  assertSafeZipMembers(names);
  const cleanupDir = existingCleanupDir || fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-plugin-'));
  const extractDir = path.join(cleanupDir, 'extracted');
  fs.mkdirSync(extractDir, { recursive: true });

  const extracted = spawnSync('unzip', ['-q', zipPath, '-d', extractDir], { encoding: 'utf8' });
  if (extracted.status !== 0) {
    throw new Error(`unzip failed: ${extracted.stderr || extracted.status}`);
  }

  let stagingRoot = extractDir;
  const top = fs.readdirSync(extractDir).filter((n) => n !== '__MACOSX');
  if (top.length === 1) {
    const innerDir = path.join(extractDir, top[0]);
    if (fs.statSync(innerDir).isDirectory() && fs.existsSync(path.join(innerDir, 'plugin.json'))) {
      stagingRoot = innerDir;
    }
  }
  return { stagingRoot, cleanupDir };
}

/**
 * Download/extract a plugin into a temporary staging directory, validate its
 * manifest + strict data_policy + ABI + Atrium version constraints, and return
 * a StagedPlugin object BEFORE committing to ~/.config/lotus-atrium/plugins.
 */
async function stagePluginSource(source, opts = {}) {
  const notify = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const parsedSource = parseRepoSource(source);

  let stagingRoot = null;
  let cleanupDir = null;
  let sourceRepo = null;
  let releaseTag = null;

  try {
    if (parsedSource.kind === 'local') {
      if (!fs.existsSync(parsedSource.path)) {
        throw new Error(`not found: ${parsedSource.path}`);
      }
      notify({ phase: 'stage', message: 'Reading local plugin…', percent: null });
      const st = fs.statSync(parsedSource.path);
      if (st.isDirectory()) {
        ({ stagingRoot, cleanupDir } = stageFromLocalDir(parsedSource.path));
      } else {
        ({ stagingRoot, cleanupDir } = stageFromZipFile(parsedSource.path));
      }
    } else if (parsedSource.kind === 'zip-url') {
      cleanupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-plugin-'));
      const zipPath = path.join(cleanupDir, 'plugin.zip');
      notify({ phase: 'download', message: 'Downloading plugin archive…', percent: 0 });
      await downloadZip(parsedSource.url, zipPath, notify, opts.fetch);
      notify({ phase: 'extract', message: 'Extracting archive…', percent: null });
      ({ stagingRoot } = stageFromZipFile(zipPath, cleanupDir));
    } else if (parsedSource.kind === 'github') {
      sourceRepo = parsedSource.repo;
      notify({ phase: 'query', message: `Checking ${sourceRepo} releases…`, percent: null });
      const releases = await fetchReleases(sourceRepo, {
        force: !!opts.force,
        cachePath: opts.cachePath,
        fetch: opts.fetch,
      });
      // For fresh installs from a repo URL, allow prereleases if no stable release exists
      let rel = pickUpdateCandidate(releases, {
        includePrereleases: !!opts.includePrereleases,
        tag: parsedSource.tag,
      });
      if (!rel && !parsedSource.tag) {
        rel = pickUpdateCandidate(releases, { includePrereleases: true });
      }
      if (!rel || !rel.zip || !rel.zip.url) {
        throw new Error(`no installable release .zip found for ${sourceRepo}`);
      }
      releaseTag = rel.tag;
      cleanupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-plugin-'));
      const zipPath = path.join(cleanupDir, rel.zip.name || 'plugin.zip');
      notify({
        phase: 'download',
        message: `Downloading ${sourceRepo} (${rel.tag})…`,
        percent: 0,
      });
      await downloadZip(rel.zip.url, zipPath, notify, opts.fetch);
      notify({ phase: 'extract', message: 'Extracting plugin…', percent: null });
      ({ stagingRoot } = stageFromZipFile(zipPath, cleanupDir));
    }

    const manifestPath = path.join(stagingRoot, 'plugin.json');
    if (!fs.existsSync(manifestPath)) {
      throw new Error('Manifest Error: plugin archive has no plugin.json');
    }
    let rawManifest;
    try {
      rawManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (e) {
      throw new Error(`Manifest Error: invalid plugin.json (${e.message})`);
    }

    const validation = validateManifest(rawManifest);
    if (!validation.ok) {
      throw new Error(validation.errors.join('\n'));
    }
    const manifest = validation.normalized;

    const abiErr = nativeAbiMismatch(manifest);
    if (abiErr) {
      throw new Error(`ABI mismatch: ${abiErr}`);
    }

    if (manifest.engines && manifest.engines.atrium) {
      const atriumVer = opts.atriumVersion || readAtriumVersion();
      if (atriumVer && !satisfiesRange(atriumVer, manifest.engines.atrium)) {
        throw new Error(
          `Plugin ${manifest.id} requires Atrium ${manifest.engines.atrium} (running ${atriumVer})`
        );
      }
    }

    if (!sourceRepo && manifest.repository) {
      sourceRepo = normalizeRepository(manifest.repository);
    }

    const security = analyzeSecurity(manifest, { isBundled: false });

    return {
      id: manifest.id,
      manifest,
      security,
      stagingRoot,
      cleanupDir,
      sourceRepo,
      releaseTag,
      cleanup() {
        if (cleanupDir) {
          try {
            fs.rmSync(cleanupDir, { recursive: true, force: true });
          } catch (_) {}
          cleanupDir = null;
        }
      },
    };
  } catch (err) {
    if (cleanupDir) {
      try {
        fs.rmSync(cleanupDir, { recursive: true, force: true });
      } catch (_) {}
    }
    throw err;
  }
}

/**
 * Commit a validated & consented staged plugin into ~/.config/lotus-atrium/plugins/<id>
 * and record granted permissions + data policy snapshot in profile.plugins[id].
 */
function commitStagedPlugin(staged, { pluginsDir, profile, grantedPermissions = null, airgapAcknowledged = false }) {
  if (!staged || !staged.id || !staged.stagingRoot) {
    throw new Error('commitStagedPlugin: invalid staged plugin');
  }
  const dest = path.join(pluginsDir, staged.id);
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(staged.stagingRoot, dest, { recursive: true });
  fs.writeFileSync(path.join(dest, USER_PLUGIN_MARK), `${staged.id}\n`);

  if (profile) {
    if (!profile.plugins || typeof profile.plugins !== 'object') profile.plugins = {};
    const prev = profile.plugins[staged.id] || {};
    const grants = Array.isArray(grantedPermissions)
      ? [...new Set(grantedPermissions)]
      : [...staged.manifest.permissions];

    const prevDenied = Array.isArray(prev.deniedPermissions) ? prev.deniedPermissions : [];
    const grantSet = new Set(grants);
    const nextDenied = prevDenied.filter((p) => !grantSet.has(p));

    profile.plugins[staged.id] = {
      ...prev,
      enabled: true,
      storage: prev.storage && typeof prev.storage === 'object' ? prev.storage : {},
      grantedPermissions: grants,
      deniedPermissions: nextDenied,
      approvedSignature: consentSignature(staged.manifest),
      airgapAcknowledged: staged.security.airgapViolation ? !!airgapAcknowledged : false,
      sourceRepo: staged.sourceRepo || staged.manifest.repository || prev.sourceRepo || null,
      installedVersion: staged.manifest.version,
      egressPolicy: staged.manifest.data_policy.egress,
    };
  }

  staged.cleanup();
  return dest;
}

function removeInstalledPlugin(pluginId, { pluginsDir, profile }) {
  if (!pluginId || !/^[a-z0-9-]+$/.test(pluginId)) {
    throw new Error(`invalid plugin id: ${pluginId}`);
  }
  const dest = path.join(pluginsDir, pluginId);
  fs.rmSync(dest, { recursive: true, force: true });
  if (profile && profile.plugins && profile.plugins[pluginId]) {
    delete profile.plugins[pluginId];
  }
  return dest;
}

module.exports = {
  stagePluginSource,
  commitStagedPlugin,
  removeInstalledPlugin,
  listZipMembers,
  assertSafeZipMembers,
  readAtriumVersion,
};
