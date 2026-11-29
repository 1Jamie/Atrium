'use strict';

const MOODS = Object.freeze(['sleep', 'chill', 'idle', 'curious', 'excited']);

const MIN_DWELL = Object.freeze({
  sleep: 3.0,
  chill: 2.5,
  idle: 1.5,
  curious: 2.2,
  excited: 2.8,
});

function clamp(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}

function clamp01(v) {
  return clamp(v, 0, 1);
}

function ema(prev, target, dt, tau) {
  if (!(tau > 0)) return target;
  const alpha = 1 - Math.exp(-dt / tau);
  return prev + (target - prev) * alpha;
}

function normalizeConfig(cfg = {}) {
  const sensitivity = clamp(cfg.sensitivity != null ? cfg.sensitivity : 1.0, 0.5, 2.0);
  const sleepAfterSec = clamp(cfg.sleepAfterSec != null ? cfg.sleepAfterSec : 25, 10, 60);
  const layAfterSec = Math.max(6, Math.round(sleepAfterSec * 0.32));
  return { sensitivity, sleepAfterSec, layAfterSec };
}

function createBehaviorEngine(initialCfg = {}) {
  let config = normalizeConfig(initialCfg);

  let mood = 'idle';
  let moodAgeSec = 0;
  let quietSec = 0;
  let pendingMood = null;
  let pendingSec = 0;

  let fastActivity = 0;
  let slowActivity = 0;
  let ambientBaseline = 0;
  let smoothConcentration = 0;
  let smoothBrightnessSpike = 0;
  let smoothPersistence = 0;
  let smoothCentroidShift = 0;
  let smoothCentroidX = 0.5;
  let smoothCentroidY = 0.5;

  const AMBIENT_CAP = 0.26;

  let overrideMood = null;
  let overrideRemainingSec = 0;

  let lastSignals = {
    meanDelta: 0,
    deltaVariance: 0,
    concentration: 0,
    peakDelta: 0,
    activeRatio: 0,
    brightness: 0,
    brightnessChange: 0,
    centroidX: 0.5,
    centroidY: 0.5,
    centroidConfidence: 0,
    persistence: 0,
    staticFrame: true,
    sampleSeq: 0,
  };

  function setConfig(nextCfg = {}) {
    config = normalizeConfig({ ...config, ...nextCfg });
  }

  function setOverrideMood(nextMood, durationSec = 8) {
    if (!nextMood || nextMood === 'auto' || !MOODS.includes(nextMood)) {
      overrideMood = null;
      overrideRemainingSec = 0;
      return;
    }
    overrideMood = nextMood;
    overrideRemainingSec = clamp(durationSec, 1, 60);
    mood = nextMood;
    moodAgeSec = 0;
    pendingMood = null;
    pendingSec = 0;
    if (nextMood === 'idle') quietSec = 0;
    if (nextMood === 'chill') quietSec = config.layAfterSec;
    if (nextMood === 'sleep') quietSec = config.sleepAfterSec;
  }

  function commitMood(nextMood) {
    if (nextMood === mood) return;
    mood = nextMood;
    moodAgeSec = 0;
    pendingMood = null;
    pendingSec = 0;
  }

  function computeScores() {
    const curiousScore = clamp01(
      fastActivity * 0.65 + smoothConcentration * 0.45 + smoothBrightnessSpike * 0.85
    );
    const excitedScore = clamp01(
      slowActivity * 0.55 + smoothPersistence * 0.65 + fastActivity * 0.25
    );
    const novelty = clamp01(
      Math.max(0, fastActivity - ambientBaseline * 1.15) * 1.4 +
        smoothBrightnessSpike * 0.9 +
        smoothCentroidShift * 0.9
    );
    return { curiousScore, excitedScore, novelty };
  }

  function evaluateTargetMood() {
    const { excitedScore, novelty } = computeScores();

    if (mood === 'sleep') {
      const wakeFromSleep =
        novelty >= 0.30 ||
        fastActivity >= 0.36 ||
        smoothBrightnessSpike >= 0.28 ||
        excitedScore >= 0.45;
      if (!wakeFromSleep) return 'sleep';
      return excitedScore >= 0.58 && slowActivity >= 0.36 ? 'excited' : 'curious';
    }

    if (mood === 'excited') {
      if (excitedScore >= 0.36 && slowActivity >= 0.24) return 'excited';
      if (novelty >= 0.22 && smoothConcentration >= 0.28) return 'curious';
      return 'idle';
    }

    if (mood === 'curious') {
      if (excitedScore >= 0.58 && slowActivity >= 0.36 && smoothPersistence >= 0.42) {
        return 'excited';
      }
      if (novelty >= 0.14 || (fastActivity >= 0.22 && smoothConcentration >= 0.28)) {
        return 'curious';
      }
      return 'idle';
    }

    // mood is 'idle' or 'chill'
    if (excitedScore >= 0.58 && slowActivity >= 0.36 && smoothPersistence >= 0.42) {
      return 'excited';
    }
    if (
      novelty >= 0.24 &&
      (fastActivity >= 0.16 || smoothBrightnessSpike >= 0.20) &&
      (smoothConcentration >= 0.30 ||
        smoothBrightnessSpike >= 0.20 ||
        smoothCentroidShift >= 0.14)
    ) {
      return 'curious';
    }
    if (mood === 'chill' && (novelty >= 0.20 || fastActivity >= 0.30)) {
      return 'idle';
    }
    if (quietSec >= config.sleepAfterSec) return 'sleep';
    if (quietSec >= config.layAfterSec) return 'chill';
    return mood === 'chill' ? 'chill' : 'idle';
  }

  function stepStateMachine(dt) {
    moodAgeSec += dt;

    if (overrideMood) {
      overrideRemainingSec -= dt;
      if (overrideRemainingSec <= 0) {
        overrideMood = null;
        overrideRemainingSec = 0;
      } else {
        mood = overrideMood;
        return;
      }
    }

    const candidate = evaluateTargetMood();
    if (candidate === mood) {
      pendingMood = null;
      pendingSec = 0;
      return;
    }

    // Settling transitions (idle -> chill -> sleep) already waited on quietSec.
    const isSettling =
      (mood === 'idle' && candidate === 'chill') ||
      (mood === 'chill' && candidate === 'sleep') ||
      (mood === 'idle' && candidate === 'sleep');

    if (isSettling) {
      commitMood(candidate);
      return;
    }

    const minDwell = MIN_DWELL[mood] || 1.5;
    const isStrongWake =
      mood === 'sleep' && (fastActivity >= 0.36 || smoothBrightnessSpike >= 0.28);
    if (!isStrongWake && moodAgeSec < minDwell) {
      pendingMood = null;
      pendingSec = 0;
      return;
    }

    const needDebounce = candidate === 'curious' && smoothBrightnessSpike >= 0.22 ? 0.2 : 0.35;
    if (pendingMood === candidate) {
      pendingSec += dt;
      if (pendingSec >= needDebounce) {
        commitMood(candidate);
      }
    } else {
      pendingMood = candidate;
      pendingSec = dt;
    }
  }

  function ingest(signals = {}, dtSec = 0.2) {
    const dt = clamp(dtSec, 0.01, 2.0);
    const s = { ...lastSignals, ...signals };
    lastSignals = s;

    const meanDelta = clamp01(s.meanDelta);
    const activeRatio = clamp01(s.activeRatio);
    const peakDelta = clamp01(s.peakDelta);
    const concentration = clamp01(s.concentration);
    const brightnessChange = clamp(s.brightnessChange, -1, 1);
    const persistence = clamp01(s.persistence);
    const centroidConf = clamp01(s.centroidConfidence);

    const sens = config.sensitivity;
    const isNoise =
      !!s.staticFrame ||
      (activeRatio < 0.008 && meanDelta < 0.004 && Math.abs(brightnessChange) < 0.04);

    const instActivity = isNoise
      ? 0
      : clamp01(
          (Math.max(0, meanDelta - 0.006) * 10.0 + Math.max(0, peakDelta - 0.12) * 0.18) * sens
        );
    const spike = isNoise ? 0 : clamp01(Math.abs(brightnessChange) * 1.6 * sens);

    fastActivity = ema(fastActivity, instActivity, dt, 0.45);
    slowActivity = ema(slowActivity, instActivity, dt, 3.2);

    const ambientTarget = Math.min(instActivity, AMBIENT_CAP);
    const ambientTau = ambientTarget > ambientBaseline ? 8.0 : 3.0;
    ambientBaseline = ema(ambientBaseline, ambientTarget, dt, ambientTau);

    smoothConcentration = ema(
      smoothConcentration,
      isNoise ? 0 : concentration,
      dt,
      isNoise ? 1.2 : 0.7
    );
    smoothBrightnessSpike = Math.max(
      ema(smoothBrightnessSpike, 0, dt, 0.9),
      spike
    );
    smoothPersistence = ema(smoothPersistence, clamp01(persistence * sens), dt, 1.4);

    let instCentroidShift = 0;
    if (!isNoise && centroidConf > 0.05) {
      const nextCx = clamp01(s.centroidX);
      const nextCy = clamp01(s.centroidY);
      if (centroidConf > 0.15) {
        instCentroidShift = clamp01(
          Math.hypot(nextCx - smoothCentroidX, nextCy - smoothCentroidY) * 2.2
        );
      }
      const cTau = 0.55 / clamp(centroidConf, 0.25, 1.0);
      smoothCentroidX = clamp01(ema(smoothCentroidX, nextCx, dt, cTau));
      smoothCentroidY = clamp01(ema(smoothCentroidY, nextCy, dt, cTau));
    }
    smoothCentroidShift = Math.max(
      ema(smoothCentroidShift, 0, dt, 1.0),
      instCentroidShift
    );

    const { excitedScore, novelty } = computeScores();
    const isCalmOrHabituated =
      isNoise || (fastActivity < 0.26 && novelty < 0.12 && smoothPersistence < 0.28);

    if (isCalmOrHabituated) {
      quietSec += dt;
    } else if (mood === 'sleep') {
      const wakeFromSleep =
        novelty >= 0.30 ||
        fastActivity >= 0.36 ||
        smoothBrightnessSpike >= 0.28 ||
        excitedScore >= 0.45;
      if (wakeFromSleep) {
        quietSec = 0;
      }
    } else if (fastActivity < 0.34 && novelty < 0.22 && smoothPersistence < 0.38) {
      quietSec = Math.max(0, quietSec - dt * 1.5);
    } else {
      quietSec = 0;
    }

    stepStateMachine(dt);
    return getState();
  }

  function tick(dtSec = 0.25) {
    const dt = clamp(dtSec, 0.01, 2.0);
    fastActivity = ema(fastActivity, 0, dt, 0.45);
    slowActivity = ema(slowActivity, 0, dt, 3.2);
    ambientBaseline = ema(ambientBaseline, 0, dt, 3.0);
    smoothConcentration = ema(smoothConcentration, 0, dt, 1.2);
    smoothBrightnessSpike = ema(smoothBrightnessSpike, 0, dt, 0.9);
    smoothPersistence = ema(smoothPersistence, 0, dt, 1.4);
    smoothCentroidShift = ema(smoothCentroidShift, 0, dt, 1.0);
    quietSec += dt;
    stepStateMachine(dt);
    return getState();
  }

  function getState() {
    const { excitedScore, novelty } = computeScores();
    return {
      mood,
      energy: clamp01(Math.max(fastActivity, excitedScore)),
      targetX: smoothCentroidX,
      targetY: smoothCentroidY,
      quietSec,
      overrideMood,
      signals: {
        ...lastSignals,
        fastActivity,
        slowActivity,
        ambientBaseline,
        novelty,
        smoothCentroidShift,
        smoothConcentration,
        smoothBrightnessSpike,
        smoothPersistence,
      },
    };
  }

  return {
    MOODS,
    setConfig,
    setOverrideMood,
    ingest,
    tick,
    getState,
  };
}

module.exports = {
  MOODS,
  normalizeConfig,
  createBehaviorEngine,
};
