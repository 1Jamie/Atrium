'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseVersion, compareVersions, isNewer, isPrerelease } = require('./semver');

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

const FIRST_PARTY_PLUGINS = Object.freeze([
  {
    id: 'discord-sidecar',
    name: 'Discord Sidecar',
    description: 'Discord, Vesktop & Discordo chat, voice, and screen share',
    repository: '1Jamie/atrium-discord',
  },
  {
    id: 'edge-gestures',
    name: 'Edge Gestures',
    description: 'Passive touchscreen edge-swipe daemon & OSK trigger',
    repository: '1Jamie/atrium-edge-gestures',
  },
]);

function defaultReleasesCachePath() {
  const xdg = process.env.XDG_CACHE_HOME;
  const base = xdg ? xdg : path.join(os.homedir(), '.cache');
  return path.join(base, 'lotus-atrium', 'plugin-releases.json');
}

/**
 * Parse a plugin install source string into one of:
 * - { kind: 'local', path }
 * - { kind: 'zip-url', url }
 * - { kind: 'github', repo, tag }
 */
function parseRepoSource(input) {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) throw new Error('plugin source is empty');

  // Local file or directory takes precedence if it exists or looks like a filesystem path
  if (
    raw.startsWith('/') ||
    raw.startsWith('./') ||
    raw.startsWith('../') ||
    raw.startsWith('~/') ||
    fs.existsSync(raw)
  ) {
    const resolved = raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : path.resolve(raw);
    return { kind: 'local', path: resolved };
  }

  // Direct zip URL (excluding GitHub repo root/tag pages)
  if (/^https?:\/\//i.test(raw) && /\.zip(?:[?#].*)?$/i.test(raw)) {
    return { kind: 'zip-url', url: raw };
  }

  // GitHub release tag URL: https://github.com/owner/repo/releases/tag/v1.0.0
  const tagMatch = raw.match(
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)\/releases\/tag\/([^/?#]+)/i
  );
  if (tagMatch) {
    return {
      kind: 'github',
      repo: tagMatch[1].replace(/\.git$/i, ''),
      tag: decodeURIComponent(tagMatch[2]),
    };
  }

  // GitHub repo URL: https://github.com/owner/repo[.git] or git+https://...
  const cleaned = raw.replace(/^git\+/, '');
  const repoUrlMatch = cleaned.match(
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#].*)?$/i
  );
  if (repoUrlMatch) {
    return { kind: 'github', repo: repoUrlMatch[1], tag: null };
  }

  // Short owner/repo slug
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleaned)) {
    return { kind: 'github', repo: cleaned.replace(/\.git$/i, ''), tag: null };
  }

  throw new Error(`unrecognized plugin source: ${raw}`);
}

/**
 * Prefer "<id>-<version>.zip", then assetPattern match, then "<id>*.zip", then first ".zip".
 */
function pickZipAsset(assets, pluginId, version, assetPattern = null) {
  if (!Array.isArray(assets)) return null;
  const prefer =
    pluginId && version ? `${String(pluginId)}-${String(version)}`.toLowerCase() + '.zip' : null;
  const idPrefix = pluginId ? String(pluginId).toLowerCase() : null;
  const pat = assetPattern ? String(assetPattern).toLowerCase() : null;

  let patternHit = null;
  let idPrefixHit = null;
  let anyZip = null;

  for (const a of assets) {
    if (!a || typeof a.name !== 'string') continue;
    const name = a.name;
    const lower = name.toLowerCase();
    if (!lower.endsWith('.zip')) continue;
    const url = a.browser_download_url || a.url;
    if (!url) continue;

    const row = {
      name,
      url,
      size: Number(a.size) || 0,
    };
    if (prefer && lower === prefer) return row;
    if (pat && !patternHit && lower.includes(pat)) patternHit = row;
    if (idPrefix && !idPrefixHit && lower.startsWith(idPrefix)) idPrefixHit = row;
    if (!anyZip) anyZip = row;
  }

  return patternHit || idPrefixHit || anyZip;
}

function parseReleaseEntry(doc, pluginId = null, assetPattern = null) {
  if (!doc || typeof doc !== 'object' || !doc.tag_name) return null;
  if (doc.draft === true) return null;
  const parsed = parseVersion(String(doc.tag_name));
  if (!parsed) return null;

  const zip = pickZipAsset(doc.assets, pluginId, parsed.raw, assetPattern);
  if (!zip) return null;

  return {
    version: parsed.raw,
    tag: String(doc.tag_name),
    prerelease: doc.prerelease === true || !!parsed.pre,
    zip,
    name: typeof doc.name === 'string' && doc.name ? doc.name : parsed.raw,
    publishedAt: doc.published_at || doc.created_at || null,
  };
}

function readCache(cachePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch (_) {
    return {};
  }
}

function writeCache(cachePath, data) {
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(data, null, 2));
  } catch (_) {}
}

function githubHeaders(etag = null) {
  const headers = {
    'User-Agent': 'lotus-atrium',
    Accept: 'application/vnd.github+json',
  };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (etag) headers['If-None-Match'] = etag;
  return headers;
}

/**
 * Fetch and SemVer-sort GitHub releases for `owner/repo` with ETag + 6h TTL cache.
 */
async function fetchReleases(repo, opts = {}) {
  const cachePath = opts.cachePath || defaultReleasesCachePath();
  const ttlMs = Number.isFinite(opts.ttlMs) ? opts.ttlMs : CACHE_TTL_MS;
  const force = !!opts.force;
  const fetchImpl = opts.fetch || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch API unavailable in this Node runtime');
  }

  const cache = readCache(cachePath);
  const entry = cache[repo];
  const now = Date.now();
  if (!force && entry && Array.isArray(entry.releases) && now - (entry.fetchedAt || 0) < ttlMs) {
    return entry.releases;
  }

  const url = `https://api.github.com/repos/${repo}/releases?per_page=100`;
  const res = await fetchImpl(url, {
    headers: githubHeaders(entry && entry.etag),
  });

  if (res.status === 304 && entry && Array.isArray(entry.releases)) {
    cache[repo] = { ...entry, fetchedAt: now };
    writeCache(cachePath, cache);
    return entry.releases;
  }

  if (!res.ok) {
    if (entry && Array.isArray(entry.releases)) {
      return entry.releases;
    }
    let detail = `HTTP ${res.status}`;
    try {
      const errBody = await res.json();
      if (errBody && errBody.message) detail = `${detail}: ${errBody.message}`;
    } catch (_) {}
    throw new Error(`GitHub releases query failed for ${repo} (${detail})`);
  }

  const docs = await res.json();
  if (!Array.isArray(docs)) {
    throw new Error(`Unexpected GitHub releases payload for ${repo}`);
  }

  const parsed = [];
  for (const doc of docs) {
    const rel = parseReleaseEntry(doc, opts.pluginId || null, opts.assetPattern || null);
    if (rel) parsed.push(rel);
  }
  parsed.sort((a, b) => compareVersions(b.version, a.version));

  const nextEtag = res.headers && typeof res.headers.get === 'function' ? res.headers.get('etag') : null;
  cache[repo] = {
    fetchedAt: now,
    etag: nextEtag || null,
    releases: parsed,
  };
  writeCache(cachePath, cache);
  return parsed;
}

/**
 * Pick the best target release for install or update.
 * Defaults to stable releases unless `includePrereleases` is true or
 * the currently installed version is already a prerelease.
 */
function pickUpdateCandidate(releases, { installedVersion = null, includePrereleases = false, tag = null } = {}) {
  if (!Array.isArray(releases) || releases.length === 0) return null;

  if (tag) {
    const exact = releases.find((r) => r.tag === tag || r.version === tag.replace(/^[vV]/, ''));
    return exact || null;
  }

  const allowPre = !!includePrereleases || (installedVersion ? isPrerelease(installedVersion) : false);
  const pool = allowPre ? releases : releases.filter((r) => !r.prerelease);
  const candidates = pool.length ? pool : releases;

  const sorted = [...candidates].sort((a, b) => compareVersions(b.version, a.version));
  const best = sorted[0];
  if (!best) return null;

  if (installedVersion && !isNewer(installedVersion, best.version)) {
    return null;
  }
  return best;
}

module.exports = {
  CACHE_TTL_MS,
  FIRST_PARTY_PLUGINS,
  defaultReleasesCachePath,
  parseRepoSource,
  pickZipAsset,
  parseReleaseEntry,
  fetchReleases,
  pickUpdateCandidate,
};
