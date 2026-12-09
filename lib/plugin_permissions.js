'use strict';

const { validRange } = require('./semver');

const PLUGIN_ID_RE = /^[a-z0-9-]+$/;

/**
 * Authoritative capability registry.
 * Standard capabilities are low-risk UI / frame telemetry / local storage.
 * Protected capabilities require explicit user consent on install and on
 * permission escalation during update.
 */
const PERMISSIONS = Object.freeze({
  'ui:dock': {
    tier: 'standard',
    label: 'Overlay Dock Tab',
    description: 'Adds a panel or tab inside the Atrium overlay dock.',
  },
  'ui:overlay': {
    tier: 'standard',
    label: 'Game HUD Overlay',
    description: 'Draws a floating HUD surface over the running game.',
  },
  'ui:action': {
    tier: 'standard',
    label: 'Corner Quick Action',
    description: 'Pins a quick-action button in the bottom-right corner socket.',
  },
  'ui:notifications': {
    tier: 'standard',
    label: 'Notifications',
    description: 'Sends toast notifications through Atrium.',
  },
  'telemetry:frame-stats': {
    tier: 'standard',
    label: 'Frame Statistics',
    description: 'Reads FPS, frame times, and resolution metrics.',
  },
  storage: {
    tier: 'standard',
    label: 'Plugin Settings Storage',
    description: 'Saves plugin settings inside your Atrium profile.',
  },
  'telemetry:game-activity': {
    tier: 'protected',
    label: 'Screen Activity & Glow Telemetry',
    description: 'Samples downscaled (18×36) visual activity & brightness from your game screen.',
  },
  'process:external-app': {
    tier: 'protected',
    label: 'External Process Execution',
    description: 'Launches external applications or background daemons on your system.',
  },
  'secrets:keyring': {
    tier: 'protected',
    label: 'Secrets & System Keyring',
    description: 'Reads or stores credentials in Atrium secret files or the system keyring.',
  },
  'shell:control': {
    tier: 'protected',
    label: 'Shell & Compositor Control',
    description: 'Controls Atrium overlay mode, on-screen keyboard, upscaling, pacing, or ScreenCast.',
  },
  'input:game-touch': {
    tier: 'protected',
    label: 'Game Mode Touch Input',
    description:
      'Receives passive touchscreen taps on its visible surface in Game Mode via an isolated virtual seat (does not grab hardware or steal game focus).',
  },
  'webview:persistent-session': {
    tier: 'protected',
    label: 'Persistent Web Session & Login State',
    description:
      'Loads web origins in a persistent cookie/storage profile and checks login cookie presence (never reads cookie values).',
  },
  'surface:background-alive': {
    tier: 'protected',
    label: 'Background Surface Keep-Alive',
    description:
      'Keeps a surface active for background media while visually hidden and sends non-destructive anti-idle heartbeats.',
  },
});

const VALID_PERSISTENCE = new Set(['none', 'profile', 'filesystem']);

const REFERENCE_CAPABILITIES = Object.freeze({
  permissions: Object.fromEntries(
    Object.entries(PERMISSIONS).map(([id, meta]) => [
      id,
      `[${meta.tier.toUpperCase()}] ${meta.label} — ${meta.description}`,
    ])
  ),
  data_policy: {
    egress: '"none" OR array of allowed hostnames/IPs, e.g. ["discord.com", "127.0.0.1"]',
    persistence: '"none" | "profile" | "filesystem"',
    local_derived_signals: '"none" OR array of local derived signal names, e.g. ["game-activity-18x36"]',
  },
});

class PermissionDeniedError extends Error {
  constructor(pluginId, permission, api) {
    super(`PermissionDeniedError: plugin "${pluginId}" lacks "${permission}" required by ${api}`);
    this.name = 'PermissionDeniedError';
    this.pluginId = pluginId;
    this.permission = permission;
    this.api = api;
  }
}

function normalizeRepository(raw) {
  if (!raw) return null;
  let s = typeof raw === 'string' ? raw.trim() : typeof raw === 'object' && typeof raw.url === 'string' ? raw.url.trim() : '';
  if (!s) return null;
  s = s.replace(/^git\+/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  const ghMatch = s.match(/^(?:https?:\/\/)?github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/.*)?$/i);
  if (ghMatch) return ghMatch[1];
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) return s;
  return null;
}

function validateNonEmptyStringArray(val) {
  if (!Array.isArray(val) || val.length === 0) return false;
  return val.every((item) => typeof item === 'string' && item.trim().length > 0);
}

/**
 * Strict manifest & "explicit none" data_policy validation.
 * Missing data_policy or omitted egress/persistence/local_derived_signals fails validation.
 *
 * @param {object} manifest
 * @returns {{ ok: boolean, errors: string[], normalized: object | null }}
 */
function validateManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, errors: ['Manifest Error: plugin.json must be a JSON object'], normalized: null };
  }

  const id = typeof manifest.id === 'string' ? manifest.id.trim() : '';
  if (!id || !PLUGIN_ID_RE.test(id)) {
    errors.push(`Manifest Error: id must match ${PLUGIN_ID_RE}`);
  }

  const version = typeof manifest.version === 'string' ? manifest.version.trim() : '';
  if (!version) {
    errors.push('Manifest Error: version is required');
  }

  if (manifest.host !== undefined && (typeof manifest.host !== 'string' || !manifest.host.trim())) {
    errors.push('Manifest Error: host must be a non-empty relative path when specified');
  }

  let repository = null;
  if (manifest.repository !== undefined) {
    repository = normalizeRepository(manifest.repository);
    if (!repository) {
      errors.push('Manifest Error: repository must be a GitHub owner/repo slug or GitHub URL');
    }
  }

  if (manifest.engines && typeof manifest.engines === 'object') {
    if (manifest.engines.atrium !== undefined) {
      const r = validRange(manifest.engines.atrium);
      if (!r.valid) {
        errors.push(`Manifest Error: invalid engines.atrium range (${r.error})`);
      }
    }
  }

  // Permissions array
  const permissions = [];
  if (!Array.isArray(manifest.permissions)) {
    errors.push('Manifest Error: permissions array is required (use [] if none needed)');
  } else {
    const seen = new Set();
    for (const p of manifest.permissions) {
      if (typeof p !== 'string' || !Object.prototype.hasOwnProperty.call(PERMISSIONS, p)) {
        errors.push(`Manifest Error: unknown permission "${String(p)}"`);
      } else if (!seen.has(p)) {
        seen.add(p);
        permissions.push(p);
      }
    }
  }

  // Strict "Explicit None" data_policy block
  const dp = manifest.data_policy;
  if (!dp || typeof dp !== 'object' || Array.isArray(dp)) {
    errors.push('Manifest Error: data_policy block is required');
  } else {
    if (dp.egress !== 'none' && !validateNonEmptyStringArray(dp.egress)) {
      errors.push('Manifest Error: data_policy.egress must be explicitly defined or set to "none"');
    }
    if (typeof dp.persistence !== 'string' || !VALID_PERSISTENCE.has(dp.persistence)) {
      errors.push(
        'Manifest Error: data_policy.persistence must be explicitly defined ("none", "profile", or "filesystem")'
      );
    }
    if (dp.local_derived_signals !== 'none' && !validateNonEmptyStringArray(dp.local_derived_signals)) {
      errors.push(
        'Manifest Error: data_policy.local_derived_signals must be explicitly defined or set to "none"'
      );
    } else if (
      permissions.includes('telemetry:game-activity') &&
      dp.local_derived_signals === 'none'
    ) {
      errors.push(
        'Manifest Error: telemetry:game-activity requires data_policy.local_derived_signals to list signals used (cannot be "none")'
      );
    }
    if (permissions.includes('webview:persistent-session')) {
      if (dp.persistence !== 'filesystem') {
        errors.push(
          'Manifest Error: webview:persistent-session requires data_policy.persistence to be "filesystem"'
        );
      }
      if (!validateNonEmptyStringArray(dp.egress)) {
        errors.push(
          'Manifest Error: webview:persistent-session requires a non-empty data_policy.egress allowlist'
        );
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, normalized: null };
  }

  return {
    ok: true,
    errors: [],
    normalized: {
      ...manifest,
      id,
      version,
      repository,
      permissions,
      data_policy: {
        egress: dp.egress === 'none' ? 'none' : dp.egress.map((s) => s.trim()),
        persistence: dp.persistence,
        local_derived_signals:
          dp.local_derived_signals === 'none'
            ? 'none'
            : dp.local_derived_signals.map((s) => s.trim()),
      },
    },
  };
}

/**
 * Analyze security posture, consent requirements, and air-gap violations.
 *
 * Bundled core shell plugins (e.g. scaling-sharpening, screencast-picker) auto-grant
 * `shell:control` so the compositor works out-of-the-box, whereas `atrium-buddy`
 * (`telemetry:game-activity`) and all downloaded/user-installed plugins (including
 * first-party `discord-sidecar` & `edge-gestures`) require explicit user consent
 * whenever protected permissions are requested.
 */
function analyzeSecurity(manifest, { isBundled = false } = {}) {
  const perms = Array.isArray(manifest?.permissions) ? manifest.permissions : [];
  const standardPermissions = [];
  const protectedPermissions = [];

  for (const p of perms) {
    const meta = PERMISSIONS[p];
    if (!meta) continue;
    if (meta.tier === 'protected') protectedPermissions.push(p);
    else standardPermissions.push(p);
  }

  const dp = manifest?.data_policy || {};
  const egressHosts = Array.isArray(dp.egress) ? dp.egress : [];
  const hasEgress = egressHosts.length > 0;
  const persistence = dp.persistence || 'none';
  const localDerivedSignals = Array.isArray(dp.local_derived_signals)
    ? dp.local_derived_signals
    : [];

  const airgapViolation = perms.includes('telemetry:game-activity') && hasEgress;

  const warnings = [];
  if (airgapViolation) {
    warnings.push(
      `CRITICAL AIR-GAP WARNING: This plugin requests screen activity telemetry (telemetry:game-activity) AND network access (${egressHosts.join(', ')}). Combined, it could transmit derived screen activity outside your device.`
    );
  }

  let requiresConsent;
  if (isBundled) {
    requiresConsent = perms.includes('telemetry:game-activity') || airgapViolation;
  } else {
    requiresConsent = protectedPermissions.length > 0 || airgapViolation;
  }

  return {
    standardPermissions,
    protectedPermissions,
    hasEgress,
    egressHosts,
    persistence,
    localDerivedSignals,
    airgapViolation,
    requiresConsent,
    warnings,
  };
}

function sameStringList(a, b) {
  const la = Array.isArray(a) ? [...a].sort() : [];
  const lb = Array.isArray(b) ? [...b].sort() : [];
  if (la.length !== lb.length) return false;
  return la.every((v, i) => v === lb[i]);
}

/**
 * Determine effective granted permission set for a plugin given its profile entry.
 */
function resolveGrantedPermissions(
  manifest,
  profileEntry,
  { isBundled = false, registry = PERMISSIONS } = {}
) {
  const security = analyzeSecurity(manifest, { isBundled });
  const deniedSet = new Set(
    Array.isArray(profileEntry?.deniedPermissions) ? profileEntry.deniedPermissions : []
  );
  const granted = new Set(
    security.standardPermissions.filter((p) => !deniedSet.has(p))
  );

  if (!security.requiresConsent) {
    for (const p of security.protectedPermissions) {
      if (!deniedSet.has(p)) granted.add(p);
    }
    return {
      allowed: true,
      granted,
      missingProtected: [],
      needsAirgapAck: false,
      security,
    };
  }

  const prevGranted = new Set(
    Array.isArray(profileEntry?.grantedPermissions) ? profileEntry.grantedPermissions : []
  );

  // If bundled & not requiring consent for non-telemetry perms, allow those automatically
  const requiredProtected = isBundled
    ? security.protectedPermissions.filter((p) => p === 'telemetry:game-activity')
    : security.protectedPermissions;

  if (isBundled) {
    for (const p of security.protectedPermissions) {
      if (p !== 'telemetry:game-activity' && !deniedSet.has(p)) granted.add(p);
    }
  }

  const missingProtected = [];
  for (const p of requiredProtected) {
    if (prevGranted.has(p) && !deniedSet.has(p)) {
      granted.add(p);
    } else {
      missingProtected.push(p);
    }
  }

  // If egress hosts expanded since consent was granted, require re-consent
  let egressEscalated = false;
  if (!isBundled && security.hasEgress && profileEntry && profileEntry.egressPolicy !== undefined) {
    const prevEgress = profileEntry.egressPolicy;
    if (prevEgress === 'none') {
      egressEscalated = true;
    } else if (Array.isArray(prevEgress)) {
      const prevSet = new Set(prevEgress);
      if (security.egressHosts.some((h) => !prevSet.has(h))) {
        egressEscalated = true;
      }
    }
  }

  const needsAirgapAck = security.airgapViolation && profileEntry?.airgapAcknowledged !== true;
  const allowed = missingProtected.length === 0 && !needsAirgapAck && !egressEscalated;

  return {
    allowed,
    granted,
    missingProtected,
    needsAirgapAck,
    egressEscalated,
    security,
  };
}

/**
 * Compare an installed profile grant against a candidate update manifest to see
 * whether the update escalates protected permissions, network egress, or air-gap risk.
 */
function diffPermissionEscalation(prevProfileEntry, nextManifest) {
  const nextSec = analyzeSecurity(nextManifest, { isBundled: false });
  const prevGranted = new Set(
    Array.isArray(prevProfileEntry?.grantedPermissions) ? prevProfileEntry.grantedPermissions : []
  );

  const newProtected = nextSec.protectedPermissions.filter((p) => !prevGranted.has(p));

  const prevEgress = prevProfileEntry?.egressPolicy;
  const prevEgressSet = new Set(Array.isArray(prevEgress) ? prevEgress : []);
  const newEgressHosts = nextSec.hasEgress
    ? nextSec.egressHosts.filter((h) => !prevEgressSet.has(h))
    : [];

  const newAirgapViolation =
    nextSec.airgapViolation && prevProfileEntry?.airgapAcknowledged !== true;

  const escalated =
    newProtected.length > 0 || newEgressHosts.length > 0 || newAirgapViolation;

  return {
    escalated,
    newProtected,
    newEgressHosts,
    newAirgapViolation,
    security: nextSec,
  };
}

function describePermission(id) {
  return PERMISSIONS[id] || { tier: 'protected', label: id, description: id };
}

function permissionRegistrySnapshot(registry = PERMISSIONS) {
  const out = {};
  for (const id of Object.keys(registry || {}).sort()) {
    out[id] = registry[id]?.tier || 'protected';
  }
  return out;
}

/**
 * Deterministic signature of a plugin's sensitive posture (protected permissions,
 * network egress, derived local signals) + the Atrium permission registry surface.
 */
function consentSignature(manifest, registry = PERMISSIONS) {
  const perms = Array.isArray(manifest?.permissions) ? manifest.permissions : [];
  const prot = perms
    .filter((p) => registry?.[p]?.tier === 'protected')
    .filter((p, i, a) => a.indexOf(p) === i)
    .sort();
  const dp = manifest?.data_policy || {};
  const egressHosts = Array.isArray(dp.egress) ? dp.egress : [];
  const egress = egressHosts.length > 0
    ? [...new Set(egressHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean))].sort()
    : 'none';
  const localSignals = Array.isArray(dp.local_derived_signals) ? dp.local_derived_signals : [];
  const signals = localSignals.length
    ? [...new Set(localSignals.map((s) => String(s).trim()).filter(Boolean))].sort()
    : 'none';
  return JSON.stringify({
    protected: prot,
    egress,
    signals,
    registry: permissionRegistrySnapshot(registry),
  });
}

/**
 * Reconcile a plugin's stored `approvedSignature` against the current manifest
 * and Atrium `PERMISSIONS` registry.
 *
 * When a signature mismatch is caused solely by Atrium adding new permissions
 * that this plugin does not request or touch, those unused permissions are
 * recorded in `profileEntry.deniedPermissions` and `approvedSignature` is
 * silently updated — avoiding unnecessary re-consent prompts.
 */
function reconcilePermissionSignature(
  manifest,
  profileEntry,
  { isBundled = false, registry = PERMISSIONS } = {}
) {
  if (!manifest || !profileEntry || typeof profileEntry !== 'object') {
    return { changed: false, affected: false, newlyDenied: [] };
  }
  const currentSig = consentSignature(manifest, registry);
  const prevSig = profileEntry.approvedSignature;

  // Legacy entries without approvedSignature: seed if already allowed.
  if (!prevSig) {
    const grantRes = resolveGrantedPermissions(manifest, profileEntry, { isBundled, registry });
    if (grantRes.allowed) {
      profileEntry.approvedSignature = currentSig;
      return { changed: true, affected: false, newlyDenied: [] };
    }
    return { changed: false, affected: true, newlyDenied: [] };
  }

  if (prevSig === currentSig) {
    return { changed: false, affected: false, newlyDenied: [] };
  }

  let prevParsed = null;
  try {
    prevParsed = JSON.parse(prevSig);
  } catch (_) {
    return { changed: true, affected: true, newlyDenied: [] };
  }

  const curParsed = JSON.parse(currentSig);
  const requestedSet = new Set(Array.isArray(manifest.permissions) ? manifest.permissions : []);
  const prevRegistry = prevParsed && typeof prevParsed.registry === 'object' && prevParsed.registry
    ? prevParsed.registry
    : {};
  const curRegistry = curParsed.registry || {};

  // Check whether any permission THIS plugin uses changed tier.
  for (const p of requestedSet) {
    if (prevRegistry[p] && prevRegistry[p] !== curRegistry[p]) {
      return { changed: true, affected: true, newlyDenied: [] };
    }
  }

  // Check whether the plugin itself changed its sensitive posture (protected perms, egress, signals).
  if (
    !sameStringList(prevParsed.protected, curParsed.protected) ||
    JSON.stringify(prevParsed.egress) !== JSON.stringify(curParsed.egress) ||
    JSON.stringify(prevParsed.signals) !== JSON.stringify(curParsed.signals)
  ) {
    return { changed: true, affected: true, newlyDenied: [] };
  }

  // Check escalation against grantedPermissions / egressPolicy / airgapAcknowledged.
  const grantRes = resolveGrantedPermissions(manifest, profileEntry, { isBundled, registry });
  if (!grantRes.allowed) {
    return { changed: true, affected: true, newlyDenied: [] };
  }

  // Unaffected: Atrium's global permission surface changed where this plugin does not touch.
  const newlyDenied = Object.keys(curRegistry).filter(
    (id) => !Object.prototype.hasOwnProperty.call(prevRegistry, id) && !requestedSet.has(id)
  );
  if (newlyDenied.length > 0) {
    const denied = new Set(
      Array.isArray(profileEntry.deniedPermissions) ? profileEntry.deniedPermissions : []
    );
    for (const id of newlyDenied) denied.add(id);
    profileEntry.deniedPermissions = [...denied].sort();
  }
  profileEntry.approvedSignature = currentSig;
  return { changed: true, affected: false, newlyDenied };
}

/**
 * True when a plugin is waiting for user consent at launch AND the user has not
 * already dismissed/declined the prompt for this exact permission signature.
 */
function needsLaunchPrompt(manifest, profileEntry, { isBundled = false } = {}) {
  if (!manifest || profileEntry?.enabled === false) return false;
  if (profileEntry) {
    reconcilePermissionSignature(manifest, profileEntry, { isBundled });
  }
  const grantRes = resolveGrantedPermissions(manifest, profileEntry, { isBundled });
  if (grantRes.allowed) return false;
  const sig = consentSignature(manifest);
  return profileEntry?.consentDismissedSignature !== sig;
}

module.exports = {
  PLUGIN_ID_RE,
  PERMISSIONS,
  VALID_PERSISTENCE,
  REFERENCE_CAPABILITIES,
  PermissionDeniedError,
  normalizeRepository,
  validateManifest,
  analyzeSecurity,
  resolveGrantedPermissions,
  diffPermissionEscalation,
  describePermission,
  consentSignature,
  reconcilePermissionSignature,
  permissionRegistrySnapshot,
  needsLaunchPrompt,
  sameStringList,
};
