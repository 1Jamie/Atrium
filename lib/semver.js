'use strict';

/**
 * SemVer parser, prerelease-stage comparator, and range evaluator.
 *
 * Prerelease stage precedence on the same major.minor.patch:
 *   devel / dev / nightly / canary / snapshot  (0)
 *   < alpha / a                                (1)
 *   < beta / b                                 (2)
 *   < pre / preview                            (3)
 *   < rc                                       (4)
 *   < stable release (no prerelease)
 *
 * Splits attached numeric suffixes (e.g. "beta2" -> ["beta", 2]) and compares
 * numeric segments numerically so beta.10 > beta.2 and beta10 > beta2.
 */

const STAGE_RANK = Object.freeze({
  dev: 0,
  devel: 0,
  nightly: 0,
  canary: 0,
  snapshot: 0,
  alpha: 1,
  a: 1,
  beta: 2,
  b: 2,
  pre: 3,
  preview: 3,
  rc: 4,
});

/**
 * @param {string} raw
 * @returns {{ major: number, minor: number, patch: number, pre: string|null, raw: string } | null}
 */
function parseVersion(raw) {
  if (typeof raw !== 'string') return null;
  let body = raw.trim().replace(/^[vV]/, '');
  if (!body) return null;

  const plusIdx = body.indexOf('+');
  if (plusIdx >= 0) body = body.slice(0, plusIdx);
  if (!body) return null;

  const dashIdx = body.indexOf('-');
  const core = dashIdx >= 0 ? body.slice(0, dashIdx) : body;
  const pre = dashIdx >= 0 ? body.slice(dashIdx + 1) : null;

  if (!core || !/^\d+(?:\.\d+){0,2}$/.test(core)) return null;
  const parts = core.split('.').map((p) => Number(p));
  if (parts.some((n) => !Number.isSafeInteger(n) || n < 0)) return null;

  if (pre !== null) {
    if (!pre || !/^[0-9A-Za-z.-]+$/.test(pre)) return null;
  }

  const [major, minor = 0, patch = 0] = parts;
  return {
    major,
    minor,
    patch,
    pre,
    raw: `${major}.${minor}.${patch}${pre ? `-${pre}` : ''}`,
  };
}

function tokenizePrerelease(pre) {
  const tokens = [];
  for (const dotPart of pre.split('.')) {
    if (!dotPart) continue;
    // Split letter/number boundaries: "beta2" -> ["beta", "2"], "rc10a" -> ["rc", "10", "a"]
    const matches = dotPart.match(/[A-Za-z]+|\d+|[^A-Za-z\d]+/g);
    if (!matches) continue;
    for (const m of matches) {
      if (/^\d+$/.test(m)) {
        tokens.push({ isNum: true, num: Number(m), str: m });
      } else {
        tokens.push({ isNum: false, str: m.toLowerCase(), raw: m });
      }
    }
  }
  return tokens;
}

function comparePreTokens(aPre, bPre) {
  if (aPre === bPre) return 0;
  if (aPre == null) return 1;
  if (bPre == null) return -1;

  const left = tokenizePrerelease(aPre);
  const right = tokenizePrerelease(bPre);
  const len = Math.max(left.length, right.length);

  for (let i = 0; i < len; i++) {
    const x = left[i];
    const y = right[i];
    if (!x) return -1;
    if (!y) return 1;

    if (x.isNum && y.isNum) {
      if (x.num !== y.num) return x.num < y.num ? -1 : 1;
      continue;
    }
    if (x.isNum !== y.isNum) {
      // Numeric identifiers rank below alphanumeric ones in SemVer
      return x.isNum ? -1 : 1;
    }

    // Channel stage rank on the leading prerelease identifier (or any stage keyword)
    const rx = Object.prototype.hasOwnProperty.call(STAGE_RANK, x.str) ? STAGE_RANK[x.str] : null;
    const ry = Object.prototype.hasOwnProperty.call(STAGE_RANK, y.str) ? STAGE_RANK[y.str] : null;
    if (rx !== null && ry !== null) {
      if (rx !== ry) return rx < ry ? -1 : 1;
      continue;
    }
    if (rx !== null || ry !== null) {
      // Known stage tokens rank explicitly against unknown strings lexically only if neither matched;
      // if one is a known stage, compare lexically with stage names cleanly.
      if (x.str !== y.str) return x.str < y.str ? -1 : 1;
    }

    if (x.str !== y.str) return x.str < y.str ? -1 : 1;
  }
  return 0;
}

/**
 * Compare two versions (strings or parsed objects).
 * Returns -1, 0, or 1; returns null if either side is unparsable.
 */
function compareVersions(a, b) {
  const va = typeof a === 'object' && a !== null && 'major' in a ? a : parseVersion(a);
  const vb = typeof b === 'object' && b !== null && 'major' in b ? b : parseVersion(b);
  if (!va || !vb) return null;

  for (const field of ['major', 'minor', 'patch']) {
    if (va[field] !== vb[field]) return va[field] < vb[field] ? -1 : 1;
  }
  return comparePreTokens(va.pre, vb.pre);
}

function isNewer(installed, candidate) {
  const cmp = compareVersions(candidate, installed);
  return cmp !== null && cmp > 0;
}

function isPrerelease(raw) {
  const v = typeof raw === 'object' && raw !== null && 'major' in raw ? raw : parseVersion(raw);
  return !!(v && v.pre);
}

function caretUpper(v) {
  if (v.major > 0) return { major: v.major + 1, minor: 0, patch: 0, pre: null };
  if (v.minor > 0) return { major: 0, minor: v.minor + 1, patch: 0, pre: null };
  return { major: 0, minor: 0, patch: v.patch + 1, pre: null };
}

const OPS = new Set(['=', '==', '>', '>=', '<', '<=', '^']);

function matchToken(version, token) {
  const m = token.match(/^([=<>^]*)(.*)$/);
  if (!m) return { ok: false, error: `invalid range token "${token}"` };
  const op = m[1] || '=';
  const rest = m[2];
  if (!OPS.has(op)) return { ok: false, error: `unknown comparator "${op}" in range` };
  const target = parseVersion(rest);
  if (!target) return { ok: false, error: `unparsable version "${rest}" in range` };

  const order = compareVersions(version, target);
  if (op === '=' || op === '==') return { ok: order === 0 };
  if (op === '>') return { ok: order > 0 };
  if (op === '>=') return { ok: order >= 0 };
  if (op === '<') return { ok: order < 0 };
  if (op === '<=') return { ok: order <= 0 };
  return { ok: order >= 0 && compareVersions(version, caretUpper(target)) < 0 };
}

function matchAlternative(version, alt) {
  const tokens = alt.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return { ok: false, error: 'empty range alternative' };
  let ok = true;
  for (const t of tokens) {
    const res = matchToken(version, t);
    if (res.error) return res;
    if (!res.ok) ok = false;
  }
  return { ok };
}

function satisfiesRange(version, range) {
  const parsed = typeof version === 'object' && version !== null && 'major' in version
    ? version
    : parseVersion(version);
  if (!parsed) return false;
  if (range == null || range === '') return true;
  if (typeof range !== 'string') return false;

  const alternatives = range.split('||');
  for (const alt of alternatives) {
    const res = matchAlternative(parsed, alt);
    if (res.error) return false;
    if (res.ok) return true;
  }
  return false;
}

function validRange(range) {
  if (range == null || range === '') return { valid: true };
  if (typeof range !== 'string') return { valid: false, error: 'range must be a string' };
  const alternatives = range.split('||');
  for (const alt of alternatives) {
    const res = matchAlternative(parseVersion('0.0.0'), alt);
    if (res.error) return { valid: false, error: res.error };
  }
  return { valid: true };
}

module.exports = {
  STAGE_RANK,
  parseVersion,
  compareVersions,
  isNewer,
  isPrerelease,
  satisfiesRange,
  validRange,
};
