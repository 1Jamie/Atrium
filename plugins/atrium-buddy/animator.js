(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.OggyAnimator = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SPRITE_SPEC = Object.freeze({
    sheetWidth: 1000,
    sheetHeight: 1800,
    framesPerRow: 5,
    rowCount: 9,
    cellWidth: 200,
    cellHeight: 200,
    // Every sprite sits >= +68px from row top and bleeds at most +2px past row bottom.
    cropTopOffset: 60,
    cropHeight: 142,
  });

  const ROWS = Object.freeze({
    idle: { index: 0, name: 'idle', fps: 4.5, loop: true, posture: 'upright' },
    curious: { index: 1, name: 'curious', fps: 5.5, loop: true, posture: 'upright' },
    walk: { index: 2, name: 'walk', fps: 9.0, loop: true, posture: 'upright' },
    sleep: { index: 3, name: 'sleep', fps: 2.5, loop: true, posture: 'sleeping' },
    lay: { index: 4, name: 'lay', fps: 3.0, loop: true, posture: 'laying' },
    'enter-sleep': {
      index: 5,
      name: 'enter-sleep',
      fps: 8.5,
      loop: false,
      fromPosture: 'upright',
      toPosture: 'sleeping',
    },
    'exit-sleep': {
      index: 6,
      name: 'exit-sleep',
      fps: 8.5,
      loop: false,
      fromPosture: 'sleeping',
      toPosture: 'upright',
    },
    'enter-lay': {
      index: 7,
      name: 'enter-lay',
      fps: 8.5,
      loop: false,
      fromPosture: 'upright',
      toPosture: 'laying',
    },
    'exit-lay': {
      index: 8,
      name: 'exit-lay',
      fps: 8.5,
      loop: false,
      fromPosture: 'laying',
      toPosture: 'upright',
    },
  });

  const LOOP_STATES = new Set(['idle', 'curious', 'walk', 'sleep', 'lay']);

  function getCropRect(rowIndex, frameIndex) {
    const r = Math.max(0, Math.min(SPRITE_SPEC.rowCount - 1, rowIndex | 0));
    const c = Math.max(0, Math.min(SPRITE_SPEC.framesPerRow - 1, frameIndex | 0));
    const sx = c * SPRITE_SPEC.cellWidth;
    const sy = r * SPRITE_SPEC.cellHeight + SPRITE_SPEC.cropTopOffset;
    const sh = Math.min(SPRITE_SPEC.cropHeight, SPRITE_SPEC.sheetHeight - sy);
    return {
      sx,
      sy,
      sw: SPRITE_SPEC.cellWidth,
      sh,
    };
  }

  function nextTransitionFor(currentPosture, targetPosture) {
    if (currentPosture === targetPosture) return null;
    if (currentPosture === 'upright') {
      return targetPosture === 'sleeping' ? 'enter-sleep' : 'enter-lay';
    }
    if (currentPosture === 'laying') {
      return 'exit-lay';
    }
    if (currentPosture === 'sleeping') {
      return 'exit-sleep';
    }
    return null;
  }

  function createAnimator(initialState) {
    const startState = LOOP_STATES.has(initialState) ? initialState : 'idle';
    let posture = ROWS[startState].posture;
    let currentAnim = startState;
    let desiredState = startState;
    let frame = 0;
    let elapsed = 0;
    let walkFps = ROWS.walk.fps;
    let dirty = true;

    function beginAnim(animName) {
      currentAnim = animName;
      frame = 0;
      elapsed = 0;
      dirty = true;
    }

    function resolveNextFromPosture() {
      const targetPosture = ROWS[desiredState].posture;
      const trans = nextTransitionFor(posture, targetPosture);
      if (trans) {
        beginAnim(trans);
      } else if (currentAnim !== desiredState) {
        beginAnim(desiredState);
      }
    }

    function setDesiredState(nextState) {
      if (!LOOP_STATES.has(nextState)) return;
      desiredState = nextState;
      const spec = ROWS[currentAnim];
      if (!spec.loop) {
        // Let active transition finish before switching or chaining next step.
        return;
      }
      const targetPosture = ROWS[desiredState].posture;
      if (posture !== targetPosture) {
        resolveNextFromPosture();
      } else if (currentAnim !== desiredState) {
        beginAnim(desiredState);
      }
    }

    function setWalkFps(fps) {
      const n = Number(fps);
      if (Number.isFinite(n) && n >= 4 && n <= 16) {
        walkFps = n;
      }
    }

    function step(dtSec) {
      const dt = Math.max(0, Math.min(0.25, Number(dtSec) || 0));
      const spec = ROWS[currentAnim];
      const fps = currentAnim === 'walk' ? walkFps : spec.fps;
      const frameDur = 1 / fps;
      elapsed += dt;

      let changed = false;
      while (elapsed >= frameDur) {
        elapsed -= frameDur;
        if (spec.loop) {
          const nextFrame = (frame + 1) % SPRITE_SPEC.framesPerRow;
          if (nextFrame !== frame) {
            frame = nextFrame;
            changed = true;
          }
        } else if (frame + 1 < SPRITE_SPEC.framesPerRow) {
          frame += 1;
          changed = true;
        } else {
          posture = spec.toPosture;
          resolveNextFromPosture();
          changed = true;
          break;
        }
      }

      if (changed) dirty = true;
      return changed;
    }

    function consumeDirty() {
      const was = dirty;
      dirty = false;
      return was;
    }

    function getFrameInfo() {
      const spec = ROWS[currentAnim];
      return {
        anim: currentAnim,
        row: spec.index,
        frame,
        posture,
        desiredState,
        isTransition: !spec.loop,
        crop: getCropRect(spec.index, frame),
      };
    }

    return {
      setDesiredState,
      setWalkFps,
      step,
      consumeDirty,
      getFrameInfo,
      markDirty() {
        dirty = true;
      },
    };
  }

  return {
    SPRITE_SPEC,
    ROWS,
    LOOP_STATES,
    getCropRect,
    nextTransitionFor,
    createAnimator,
  };
});
