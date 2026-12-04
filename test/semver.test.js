'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  parseVersion,
  compareVersions,
  isNewer,
  isPrerelease,
  satisfiesRange,
} = require('../lib/semver');
const { pickUpdateCandidate } = require('../lib/plugin_registry');

describe('semver prerelease stage ordering', () => {
  it('orders devel < alpha < beta < pre < rc < stable on the same triple', () => {
    const ordered = [
      '0.5.0-devel.6',
      '0.5.0-alpha.1',
      '0.5.0-beta.1',
      '0.5.0-beta.2',
      '0.5.0-beta.10',
      '0.5.0-beta20',
      '0.5.0-pre.1',
      '0.5.0-rc.1',
      '0.5.0',
    ];
    for (let i = 0; i < ordered.length - 1; i++) {
      const a = ordered[i];
      const b = ordered[i + 1];
      assert.equal(compareVersions(a, b), -1, `expected ${a} < ${b}`);
      assert.equal(compareVersions(b, a), 1, `expected ${b} > ${a}`);
      assert.equal(isNewer(a, b), true, `expected isNewer(${a}, ${b})`);
      assert.equal(isNewer(b, a), false);
    }
  });

  it('strips v prefix and ignores +build metadata for precedence', () => {
    assert.equal(compareVersions('v1.2.3+build.1', '1.2.3+build.99'), 0);
    assert.equal(parseVersion('V0.5.0-devel.6').raw, '0.5.0-devel.6');
    assert.equal(isPrerelease('0.5.0-devel.6'), true);
    assert.equal(isPrerelease('0.5.0'), false);
  });

  it('evaluates version ranges', () => {
    assert.equal(satisfiesRange('0.5.0', '>=0.5.0-devel.1'), true);
    assert.equal(satisfiesRange('0.5.0-beta.1', '>=0.5.0-devel.1 <0.6.0'), true);
    assert.equal(satisfiesRange('0.5.0-devel.1', '^0.5.0'), false);
    assert.equal(satisfiesRange('0.5.2', '^0.5.0'), true);
    assert.equal(satisfiesRange('0.6.0', '^0.5.0'), false);
    assert.equal(satisfiesRange('1.0.0', '^0.5.0 || >=1.0.0'), true);
  });

  it('prefers stable updates by default, and graduates prerelease users to rc/stable', () => {
    const releases = [
      { version: '0.6.0-devel.1', tag: 'v0.6.0-devel.1', prerelease: true, zip: { url: 'u0' } },
      { version: '0.5.0', tag: 'v0.5.0', prerelease: false, zip: { url: 'u1' } },
      { version: '0.5.0-rc.1', tag: 'v0.5.0-rc.1', prerelease: true, zip: { url: 'u2' } },
      { version: '0.5.0-beta.2', tag: 'v0.5.0-beta.2', prerelease: true, zip: { url: 'u3' } },
    ];

    // Stable user on 0.4.0 gets 0.5.0 (ignores 0.6.0-devel.1)
    assert.equal(pickUpdateCandidate(releases, { installedVersion: '0.4.0' }).version, '0.5.0');

    // Stable user already on 0.5.0 sees no update
    assert.equal(pickUpdateCandidate(releases, { installedVersion: '0.5.0' }), null);

    // Prerelease user on 0.5.0-beta.1 graduates to 0.6.0-devel.1 when prereleases are included
    assert.equal(
      pickUpdateCandidate(releases, { installedVersion: '0.5.0-beta.1' }).version,
      '0.6.0-devel.1'
    );
  });
});
