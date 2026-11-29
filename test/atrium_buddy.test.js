'use strict';

const fs = require('fs');
const path = require('path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const PLUGIN_DIR = path.resolve(__dirname, '../plugins/atrium-buddy');
const animatorMod = require(path.join(PLUGIN_DIR, 'animator'));
const behaviorMod = require(path.join(PLUGIN_DIR, 'behavior'));
const hostMod = require(path.join(PLUGIN_DIR, 'host'));

describe('atrium-buddy manifest and layout', () => {
  it('has a valid plugin.json and existing host/UI entries', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8'));
    assert.equal(manifest.id, 'atrium-buddy');
    assert.ok(manifest.name);
    assert.ok(manifest.version);
    assert.equal(manifest.host, 'host.js');
    assert.ok(fs.existsSync(path.join(PLUGIN_DIR, manifest.host)));
    assert.ok(fs.existsSync(path.join(PLUGIN_DIR, 'ui/index.html')));
    assert.ok(fs.existsSync(path.join(PLUGIN_DIR, 'ui/settings.html')));
    assert.ok(fs.existsSync(path.join(PLUGIN_DIR, 'oggy-animations.png')));
  });

  it('computes floor and corner overlay rects inside host bounds', () => {
    const win = { _logicalWidth: 1280, _logicalHeight: 720 };
    const floorCfg = hostMod.normalizeConfig({ placement: 'floor', size: 128 });
    const floorRect = hostMod.computeOverlayRect(win, floorCfg);
    assert.equal(floorRect.width, 1280 - 32);
    assert.equal(floorRect.x, 16);
    assert.ok(floorRect.y + floorRect.height <= 720);

    const cornerCfg = hostMod.normalizeConfig({ placement: 'bottom-right', size: 96 });
    const cornerRect = hostMod.computeOverlayRect(win, cornerCfg);
    assert.equal(cornerRect.width, 96 + 28);
    assert.equal(cornerRect.x + cornerRect.width, 1280 - 16);
  });
});

describe('atrium-buddy animator', () => {
  it('crops all 9 rows x 5 frames cleanly within 1000x1800', () => {
    const { SPRITE_SPEC, ROWS, getCropRect } = animatorMod;
    assert.equal(Object.keys(ROWS).length, 9);
    for (const row of Object.values(ROWS)) {
      for (let f = 0; f < SPRITE_SPEC.framesPerRow; f++) {
        const r = getCropRect(row.index, f);
        assert.ok(r.sx >= 0 && r.sx + r.sw <= SPRITE_SPEC.sheetWidth);
        assert.ok(r.sy >= 0 && r.sy + r.sh <= SPRITE_SPEC.sheetHeight);
        assert.ok(r.sh >= 140 && r.sh <= 142);
      }
    }
  });

  it('routes posture transitions upright <-> lay <-> sleep without snapping', () => {
    const anim = animatorMod.createAnimator('idle');

    // upright -> lay via enter-lay
    anim.setDesiredState('lay');
    assert.equal(anim.getFrameInfo().anim, 'enter-lay');
    for (let i = 0; i < 6; i++) anim.step(0.12);
    assert.equal(anim.getFrameInfo().anim, 'lay');
    assert.equal(anim.getFrameInfo().posture, 'laying');

    // lay -> sleep chains exit-lay -> enter-sleep -> sleep
    anim.setDesiredState('sleep');
    assert.equal(anim.getFrameInfo().anim, 'exit-lay');
    for (let i = 0; i < 6; i++) anim.step(0.12);
    assert.equal(anim.getFrameInfo().anim, 'enter-sleep');
    for (let i = 0; i < 6; i++) anim.step(0.12);
    assert.equal(anim.getFrameInfo().anim, 'sleep');
    assert.equal(anim.getFrameInfo().posture, 'sleeping');

    // sleep -> walk via exit-sleep
    anim.setDesiredState('walk');
    assert.equal(anim.getFrameInfo().anim, 'exit-sleep');
    for (let i = 0; i < 6; i++) anim.step(0.12);
    assert.equal(anim.getFrameInfo().anim, 'walk');
    assert.equal(anim.getFrameInfo().posture, 'upright');
  });
});

describe('atrium-buddy behavior state machine', () => {
  it('ignores blinking-cursor micro-noise and lets quiet settling proceed', () => {
    const eng = behaviorMod.createBehaviorEngine({ sleepAfterSec: 20 });
    for (let i = 0; i < 30; i++) {
      const st = eng.ingest(
        {
          meanDelta: 0.002,
          activeRatio: 0.002,
          concentration: 0.9,
          brightnessChange: 0.001,
          centroidX: 0.1,
          centroidConfidence: 0.1,
          persistence: 0,
          staticFrame: false,
        },
        0.2
      );
      assert.ok(
        st.mood === 'idle' || st.mood === 'chill',
        `blinking cursor should never trigger active mood, got ${st.mood}`
      );
      if (i < 25) assert.equal(st.mood, 'idle');
    }
    assert.equal(eng.getState().mood, 'chill');
  });

  it('transitions idle -> chill -> sleep during extended quiet', () => {
    const eng = behaviorMod.createBehaviorEngine({ sleepAfterSec: 15 });
    let sawChill = false;
    let st;
    for (let i = 0; i < 90; i++) {
      st = eng.tick(0.2);
      if (st.mood === 'chill') sawChill = true;
    }
    assert.ok(sawChill, 'expected chill before sleep');
    assert.equal(st.mood, 'sleep');

    // Small flicker should NOT wake from sleep
    const afterSmall = eng.ingest(
      {
        meanDelta: 0.005,
        activeRatio: 0.02,
        concentration: 0.5,
        brightnessChange: 0.01,
        centroidX: 0.2,
        centroidConfidence: 0.5,
        persistence: 0.05,
        staticFrame: false,
      },
      0.2
    );
    assert.equal(afterSmall.mood, 'sleep');
  });

  it('becomes curious on localized motion and tracks centroid', () => {
    const eng = behaviorMod.createBehaviorEngine();
    let st;
    for (let i = 0; i < 12; i++) {
      st = eng.ingest(
        {
          meanDelta: 0.03,
          activeRatio: 0.06,
          peakDelta: 0.35,
          concentration: 0.8,
          brightnessChange: 0.02,
          centroidX: 0.15,
          centroidY: 0.3,
          centroidConfidence: 0.9,
          persistence: 0.15,
          staticFrame: false,
        },
        0.2
      );
    }
    assert.equal(st.mood, 'curious');
    assert.ok(st.targetX < 0.25, `expected targetX near 0.15, got ${st.targetX}`);
  });

  it('becomes excited on sustained broad activity and holds via hysteresis', () => {
    const eng = behaviorMod.createBehaviorEngine();
    let st;
    for (let i = 0; i < 30; i++) {
      st = eng.ingest(
        {
          meanDelta: 0.12,
          activeRatio: 0.65,
          concentration: 0.2,
          brightnessChange: 0.08,
          centroidX: 0.75,
          centroidConfidence: 0.7,
          persistence: 0.85,
          staticFrame: false,
        },
        0.2
      );
    }
    assert.equal(st.mood, 'excited');

    // Brief single-tick drop should not instantly drop excited due to dwell/hysteresis
    const brief = eng.ingest({ staticFrame: true }, 0.2);
    assert.equal(brief.mood, 'excited');
  });

  it('habituates to rhythmic title-screen micro-motion and wakes on gameplay', () => {
    const eng = behaviorMod.createBehaviorEngine({ sleepAfterSec: 25 });
    let sawChill = false;
    let st;
    for (let i = 0; i < 200; i++) {
      st = eng.ingest(
        {
          meanDelta: 0.015,
          activeRatio: 0.14,
          peakDelta: 0.14,
          concentration: 0.55,
          brightnessChange: 0.005,
          centroidX: 0.5,
          centroidY: 0.55,
          centroidConfidence: 0.6,
          persistence: 0.08,
          staticFrame: false,
        },
        0.2
      );
      assert.notEqual(st.mood, 'excited', 'title-screen bobbing should never make Oggy excited');
      if (st.mood === 'chill') sawChill = true;
    }
    assert.ok(sawChill, 'expected Oggy to lay down (chill) during steady title-screen loop');
    assert.equal(st.mood, 'sleep', 'expected Oggy to fall asleep after habituating');

    // Sudden gameplay start wakes Oggy right up
    let woke = false;
    for (let i = 0; i < 15; i++) {
      st = eng.ingest(
        {
          meanDelta: 0.12,
          activeRatio: 0.55,
          peakDelta: 0.7,
          concentration: 0.35,
          brightnessChange: i === 0 ? 0.3 : 0.08,
          centroidX: 0.25,
          centroidY: 0.4,
          centroidConfidence: 0.9,
          persistence: 0.75,
          staticFrame: false,
        },
        0.2
      );
      if (st.mood === 'curious' || st.mood === 'excited') woke = true;
    }
    assert.ok(woke, `expected gameplay burst to wake Oggy, got ${st.mood}`);
  });

  it('supports manual overrideMood and reverting to auto', () => {
    const eng = behaviorMod.createBehaviorEngine();
    eng.setOverrideMood('sleep', 5);
    assert.equal(eng.getState().mood, 'sleep');
    eng.setOverrideMood('auto');
    assert.equal(eng.getState().overrideMood, null);
  });

  it('renders buddy overlay and settings preview with CSS sprite viewport shift (no Canvas2D / rAF)', () => {
    for (const rel of ['ui/index.html', 'ui/settings.html']) {
      const html = fs.readFileSync(path.join(PLUGIN_DIR, rel), 'utf8');
      assert.equal(html.includes('<canvas'), false, `${rel} must not use <canvas>`);
      assert.equal(html.includes("getContext('2d')"), false, `${rel} must not use 2D context`);
      assert.equal(html.includes('drawImage'), false, `${rel} must not call drawImage`);
      assert.equal(html.includes('requestAnimationFrame'), false, `${rel} must not spin rAF`);
      assert.ok(html.includes('oggy-animations.png'), `${rel} must reference sprite sheet`);
      assert.ok(html.includes('translate3d'), `${rel} must shift sprite via translate3d`);
    }
  });
});
