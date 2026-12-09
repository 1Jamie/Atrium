'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  PERF_DETAIL_LEVELS,
  detectDetailLevel,
  nextDetailFields,
  readChildren,
  classifyStackRole,
} = require('../plugins/perf-hud/host');

describe('perf-hud 4-level detail quick action', () => {
  it('cycles L1 -> L2 -> L3 -> L4 -> L1 while preserving opacity and showPill', () => {
    assert.equal(PERF_DETAIL_LEVELS.length, 4);

    let cfg = {
      ...PERF_DETAIL_LEVELS[0].fields,
      showPill: true,
      opacity: 0.65,
      hint: true,
    };
    assert.equal(PERF_DETAIL_LEVELS[detectDetailLevel(cfg)].badge, 'L1');
    assert.equal(cfg.fps, true);
    assert.equal(cfg.frametime, false);

    cfg = nextDetailFields(cfg);
    assert.equal(PERF_DETAIL_LEVELS[detectDetailLevel(cfg)].badge, 'L2');
    assert.equal(cfg.frametime, true);
    assert.equal(cfg.cpu, true);
    assert.equal(cfg.ram, true);
    assert.equal(cfg.lows, false);

    cfg = nextDetailFields(cfg);
    assert.equal(PERF_DETAIL_LEVELS[detectDetailLevel(cfg)].badge, 'L3');
    assert.equal(cfg.lows, true);
    assert.equal(cfg.surf, true);
    assert.equal(cfg.graph, true);
    assert.equal(cfg.self, false);

    cfg = nextDetailFields(cfg);
    assert.equal(PERF_DETAIL_LEVELS[detectDetailLevel(cfg)].badge, 'L4');
    assert.equal(cfg.self, true);
    assert.equal(cfg.pool, true);

    cfg = nextDetailFields(cfg);
    assert.equal(PERF_DETAIL_LEVELS[detectDetailLevel(cfg)].badge, 'L1');
    assert.equal(cfg.opacity, 0.65);
    assert.equal(cfg.showPill, true);
  });

  it('infers nearest tier for custom manual field combinations', () => {
    // Only fps + cpu -> tier L2 (index 1) -> next tap goes to L3
    const customBasic = {
      fps: true,
      frametime: false,
      lows: false,
      cpu: true,
      ram: false,
      self: false,
      pool: false,
      surf: false,
      graph: false,
    };
    assert.equal(detectDetailLevel(customBasic), 1);
    assert.equal(detectDetailLevel(nextDetailFields(customBasic)), 2);

    // Self enabled without pool -> tier L4 (index 3) -> next tap wraps to L1
    const customVerbose = { ...customBasic, self: true };
    assert.equal(detectDetailLevel(customVerbose), 3);
    assert.equal(detectDetailLevel(nextDetailFields(customVerbose)), 0);
  });
});

describe('perf-hud stack memory helpers', () => {
  it('reads child PIDs across all threads in /proc/<pid>/task/*/children', () => {
    const fakeFs = {
      readdirSync(dir) {
        assert.equal(dir, '/proc/100/task');
        return ['100', '101', '102'];
      },
      readFileSync(file) {
        if (file === '/proc/100/task/100/children') return '200\n';
        if (file === '/proc/100/task/101/children') return '201 202 ';
        if (file === '/proc/100/task/102/children') return '201\n';
        throw new Error('ENOENT');
      },
    };
    assert.deepEqual(readChildren(100, fakeFs), [200, 201, 202]);
  });

  it('classifies host node vs plugin and external app subtrees without double-counting', () => {
    assert.equal(classifyStackRole('node /app/main.js', null, { isHostNode: true }), 'node');
    assert.equal(
      classifyStackRole('chromium --app=https://discord.com/app --class=atrium-discord', null),
      'plugins'
    );
    assert.equal(classifyStackRole('/usr/lib/chromium/chrome --type=renderer', 'plugins'), 'plugins');
    assert.equal(classifyStackRole('/tmp/.mount_ghostty/AppRun', null), 'plugins');
    assert.equal(classifyStackRole('bwrap --ro-bind / / node runner.js', null), 'plugins');
    assert.equal(classifyStackRole('node worker.js', 'plugins'), 'plugins');
  });
});
