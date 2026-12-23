// Independent ground-truth evaluator for reanimate.motion-scene.v1 (P4-3 .. P4-6).
// Strictly decoupled from the tracker: reads finished motion-scene.json and independent truth.json.
// Enforces full expected time grid, strict initialized-ID binding (no per-frame re-pairing),
// visibility-stratified coverage, continuous unwrapped rotation, press & spring bounce checks,
// 5-probe camera reprojection, and occlusion recovery lag.
//
// CLI usage:
//   bun motion-scene-eval.ts --scene <motion-scene.json> --truth <truth.json> [--out <dir>]

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { abs, ensureDir, parseArgs, readJson, usage, writeJson } from "./lib.ts";

export interface MotionSceneEvalThresholds {
  minVisibleCoverage: number;          // >= 0.95
  maxCenterErrorPx: number;            // <= 3.0 px
  maxScaleRelError: number;            // <= 0.03 (3%)
  maxAngleMeanAbsDeg: number;          // <= 3.0 deg
  maxTotalAngleErrorDeg: number;       // <= 5.0 deg
  maxPressMinScaleErr: number;         // <= 0.03
  maxPressTimingFrames: number;        // <= 1 frame
  maxBounceExtremaTimingFrames: number;// <= 1 frame
  maxBounceAmpAbsErr: number;          // <= 0.03
  maxSettleFramesErr: number;          // <= 3 frames
  minCameraValidRatio: number;         // >= 0.95
  maxCameraProbeErrorPx: number;       // <= 3.0 px
  maxWorldLocalErrorPx: number;        // <= 3.0 px
  maxScreenHudDriftPx: number;         // <= 2.0 px
  maxRecoveryLagFrames: number;        // <= 3 frames
  requireCameraCheck: boolean;
  requireBounceCheck: boolean;
}

export const DEFAULT_MOTION_SCENE_THRESHOLDS: MotionSceneEvalThresholds = {
  minVisibleCoverage: 0.95,
  maxCenterErrorPx: 3.0,
  maxScaleRelError: 0.03,
  maxAngleMeanAbsDeg: 3.0,
  maxTotalAngleErrorDeg: 5.0,
  maxPressMinScaleErr: 0.03,
  maxPressTimingFrames: 1.0,
  maxBounceExtremaTimingFrames: 1.0,
  maxBounceAmpAbsErr: 0.03,
  maxSettleFramesErr: 3.0,
  minCameraValidRatio: 0.95,
  maxCameraProbeErrorPx: 3.0,
  maxWorldLocalErrorPx: 3.0,
  maxScreenHudDriftPx: 2.0,
  maxRecoveryLagFrames: 3,
  requireCameraCheck: false,
  requireBounceCheck: false,
};

function mean(vals: number[]): number | null {
  if (!vals.length) return null;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

function round(v: number | null, d = 4): number | null {
  if (v === null || !Number.isFinite(v)) return null;
  const f = 10 ** d;
  return Math.round(v * f) / f;
}

function isFiniteNum(v: any): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** Extract press + bounce ground-truth features directly from a truth scale series (no fixture name hardcoding). */
export function extractTruthPressAndBounce(series: { frame: number; tMs: number; scale: number }[]) {
  if (series.length < 10) return null;
  const baseline = series[0].scale;
  let minIdx = 0;
  for (let i = 1; i < series.length; i++) {
    if (series[i].scale < series[minIdx].scale) minIdx = i;
  }
  const minScale = series[minIdx].scale;
  const depth = baseline - minScale;
  if (depth < 0.05) return null;

  // Press start: last frame at baseline before descending
  let pressStartIdx = minIdx;
  while (pressStartIdx > 0 && series[pressStartIdx].scale < baseline - 0.005) pressStartIdx--;
  // Hold end / release: last frame at trough plateau before rising
  let releaseIdx = minIdx;
  while (releaseIdx < series.length - 1 && series[releaseIdx + 1].scale <= minScale + 0.005) releaseIdx++;

  // Post-release extrema (strict local max > baseline + 0.015, then strict local min < baseline - 0.005)
  let overshootPeak: { frame: number; tMs: number; scale: number; amp: number } | null = null;
  let reverseValley: { frame: number; tMs: number; scale: number; amp: number } | null = null;

  for (let i = releaseIdx + 1; i < series.length - 1; i++) {
    const prev = series[i - 1].scale;
    const cur = series[i].scale;
    const next = series[i + 1].scale;
    if (!overshootPeak && cur >= prev && cur > next && cur > baseline + 0.015) {
      overshootPeak = { frame: series[i].frame, tMs: series[i].tMs, scale: cur, amp: cur - baseline };
    } else if (overshootPeak && !reverseValley && cur <= prev && cur < next && cur < baseline - 0.005) {
      reverseValley = { frame: series[i].frame, tMs: series[i].tMs, scale: cur, amp: baseline - cur };
      break;
    }
  }

  // Settle time: earliest frame where |scale - baseline| <= 0.02 sustained to end AND >= 5 frames
  let settleFrame: number | null = null;
  let settleMs: number | null = null;
  for (let i = releaseIdx + 1; i <= series.length - 5; i++) {
    let ok = true;
    for (let j = i; j < series.length; j++) {
      if (Math.abs(series[j].scale - baseline) > 0.02) {
        ok = false;
        break;
      }
    }
    if (ok) {
      settleFrame = series[i].frame;
      settleMs = series[i].tMs;
      break;
    }
  }

  return {
    baseline,
    minScale,
    depth,
    pressStartFrame: series[pressStartIdx].frame,
    pressStartMs: series[pressStartIdx].tMs,
    releaseFrame: series[releaseIdx].frame,
    releaseMs: series[releaseIdx].tMs,
    overshootPeak,
    reverseValley,
    settled: settleFrame !== null,
    settleFrame,
    settleMs,
  };
}

/** Extract press + bounce features from observed/fitted scale samples of a target. */
export function extractMeasuredBounceFeatures(
  samples: { frame: number; tMs: number; scale: number }[],
  baseline = 1.0,
  releaseFrameHint?: number | null
) {
  if (samples.length < 6) return null;
  let releaseIdx = 0;
  if (releaseFrameHint != null) {
    releaseIdx = samples.findIndex((s) => s.frame >= releaseFrameHint);
    if (releaseIdx < 0) releaseIdx = 0;
  } else {
    let minIdx = 0;
    for (let i = 1; i < samples.length; i++) {
      if (samples[i].scale < samples[minIdx].scale) minIdx = i;
    }
    releaseIdx = minIdx;
    while (releaseIdx < samples.length - 1 && samples[releaseIdx + 1].scale <= samples[minIdx].scale + 0.012) {
      releaseIdx++;
    }
  }

  let overshootPeak: { frame: number; tMs: number; scale: number; amp: number } | null = null;
  let reverseValley: { frame: number; tMs: number; scale: number; amp: number } | null = null;
  for (let i = Math.max(1, releaseIdx + 1); i < samples.length - 1; i++) {
    const prev = samples[i - 1].scale;
    const cur = samples[i].scale;
    const next = samples[i + 1].scale;
    if (!overshootPeak && cur >= prev && cur > next && cur > baseline + 0.015) {
      overshootPeak = { frame: samples[i].frame, tMs: samples[i].tMs, scale: cur, amp: cur - baseline };
    } else if (overshootPeak && !reverseValley && cur <= prev && cur < next && cur < baseline - 0.005) {
      reverseValley = { frame: samples[i].frame, tMs: samples[i].tMs, scale: cur, amp: baseline - cur };
      break;
    }
  }

  let settleFrame: number | null = null;
  let settleMs: number | null = null;
  for (let i = releaseIdx + 1; i <= samples.length - 5; i++) {
    let ok = true;
    for (let j = i; j < samples.length; j++) {
      if (Math.abs(samples[j].scale - baseline) > 0.02) {
        ok = false;
        break;
      }
    }
    if (ok) {
      settleFrame = samples[i].frame;
      settleMs = samples[i].tMs;
      break;
    }
  }

  return {
    overshootPeak,
    reverseValley,
    settled: settleFrame !== null,
    settleFrame,
    settleMs,
  };
}

function applyMatrix2x3(m: number[], x: number, y: number): [number, number] {
  return [m[0] * x + m[1] * y + m[2], m[3] * x + m[4] * y + m[5]];
}

function checkTimelineIntegrity(sceneFrames: any[], truthFrames: any[], fps: number) {
  const issues: string[] = [];
  const stepMs = 1000 / Math.max(1, fps);
  const seenTs: number[] = [];
  let dupCount = 0;
  let missingGaps = 0;

  for (let i = 0; i < sceneFrames.length; i++) {
    const t = Number(sceneFrames[i]?.sourceTimeMs ?? sceneFrames[i]?.tMs ?? NaN);
    if (!Number.isFinite(t)) {
      issues.push(`frame[${i}] has non-finite timestamp`);
      continue;
    }
    if (seenTs.length > 0) {
      const dt = t - seenTs[seenTs.length - 1];
      if (dt <= 0.5) dupCount++;
      else if (dt > stepMs * 1.75) missingGaps += Math.max(1, Math.round(dt / stepMs) - 1);
    }
    seenTs.push(t);
  }

  const truthLastMs = truthFrames.length ? Number(truthFrames[truthFrames.length - 1].tMs) : 0;
  const sceneLastMs = seenTs.length ? seenTs[seenTs.length - 1] : 0;
  const truncatedTailFrames = Math.max(0, Math.round((truthLastMs - sceneLastMs) / stepMs));
  const truthFirstMs = truthFrames.length ? Number(truthFrames[0].tMs) : 0;
  const sceneFirstMs = seenTs.length ? seenTs[0] : 0;
  const truncatedHeadFrames = Math.max(0, Math.round((sceneFirstMs - truthFirstMs) / stepMs));

  if (dupCount > 0) issues.push(`duplicate_timestamps:${dupCount}`);
  if (missingGaps > 0) issues.push(`missing_frame_gaps:${missingGaps}`);
  if (truncatedTailFrames > 0) issues.push(`truncated_tail_frames:${truncatedTailFrames}`);
  if (truncatedHeadFrames > 0) issues.push(`truncated_head_frames:${truncatedHeadFrames}`);

  return {
    expectedFrames: truthFrames.length,
    observedTimelineFrames: sceneFrames.length,
    duplicateTimestamps: dupCount,
    missingGapFrames: missingGaps,
    truncatedHeadFrames,
    truncatedTailFrames,
    passTimeline: issues.length === 0,
    issues,
  };
}

export function evaluateMotionSceneAgainstTruth(
  sceneDoc: any,
  truthDoc: any,
  overrides: Partial<MotionSceneEvalThresholds> = {}
) {
  const th: MotionSceneEvalThresholds = { ...DEFAULT_MOTION_SCENE_THRESHOLDS, ...overrides };
  const failReasons: string[] = [];

  if (!sceneDoc || sceneDoc.schema !== "reanimate.motion-scene.v1") {
    return {
      schema: "reanimate.motion-scene-eval.v1",
      pass: false,
      failReasons: [`invalid motion-scene schema: ${String(sceneDoc?.schema)}`],
    };
  }
  if (!truthDoc || !Array.isArray(truthDoc.frames) || truthDoc.frames.length === 0) {
    return {
      schema: "reanimate.motion-scene-eval.v1",
      pass: false,
      failReasons: ["invalid or empty truth document"],
    };
  }

  const width = Number(truthDoc.width);
  const height = Number(truthDoc.height);
  const fps = Number(truthDoc.fps || 30);
  const frameMs = 1000 / Math.max(1, fps);
  const truthFrames: any[] = truthDoc.frames;
  const sceneFrames: any[] = Array.isArray(sceneDoc.frames) ? sceneDoc.frames : [];

  // 1. Timeline integrity check (offset=0 expected grid)
  const timeline = checkTimelineIntegrity(sceneFrames, truthFrames, fps);
  if (!timeline.passTimeline) {
    failReasons.push(`timeline integrity failed: ${timeline.issues.join(", ")}`);
  }

  // Index scene frames by nearest timestamp (within half a frame) for offset=0 evaluation
  const sceneFrameByTruthIdx = new Map<number, any>();
  const tolMs = Math.max(2.0, frameMs * 0.45);
  for (let i = 0; i < truthFrames.length; i++) {
    const tt = Number(truthFrames[i].tMs);
    let best: any = null;
    let bestD = Infinity;
    for (const sf of sceneFrames) {
      const st = Number(sf.sourceTimeMs ?? sf.tMs);
      const d = Math.abs(st - tt);
      if (d < bestD) {
        bestD = d;
        best = sf;
      }
    }
    if (best && bestD <= tolMs) sceneFrameByTruthIdx.set(i, best);
  }

  // 2. Camera evaluation (5 probes: 4 corners + center)
  const truthHasCamera = truthFrames.some((f) => Array.isArray(f.camera) && f.camera.length === 6);
  const truthCameraAllNull = truthFrames.every((f) => f.camera === null || f.camera === undefined);
  const probes: [number, number][] = [
    [0, 0],
    [width - 1, 0],
    [0, height - 1],
    [width - 1, height - 1],
    [width * 0.5, height * 0.5],
  ];

  // Detect whether the truth camera actually moves (so static identity camera keeps layer ambiguity valid)
  let truthCamMaxDispPx = 0;
  for (const f of truthFrames) {
    if (!Array.isArray(f.camera) || f.camera.length !== 6) continue;
    for (const [px, py] of probes) {
      const [tx, ty] = applyMatrix2x3(f.camera, px, py);
      truthCamMaxDispPx = Math.max(truthCamMaxDispPx, Math.hypot(tx - px, ty - py));
    }
  }
  const truthCameraIsMoving = truthCamMaxDispPx >= 4.0;

  let camValidFrames = 0;
  let camNonNullOnBlank = 0;
  const probeErrors: number[] = [];

  for (let i = 0; i < truthFrames.length; i++) {
    const tCam = truthFrames[i].camera;
    const sf = sceneFrameByTruthIdx.get(i);
    const sCam = sf?.camera?.matrix ?? (Array.isArray(sf?.camera) ? sf.camera : null);

    if (truthCameraAllNull) {
      if (Array.isArray(sCam) && sCam.length === 6) {
        camNonNullOnBlank++;
      }
    } else if (Array.isArray(tCam) && tCam.length === 6) {
      if (Array.isArray(sCam) && sCam.length === 6 && sCam.every(isFiniteNum)) {
        camValidFrames++;
        for (const [px, py] of probes) {
          const [tx, ty] = applyMatrix2x3(tCam, px, py);
          const [sx, sy] = applyMatrix2x3(sCam, px, py);
          probeErrors.push(Math.hypot(sx - tx, sy - ty));
        }
      }
    }
  }

  const camValidRatio = truthHasCamera ? camValidFrames / Math.max(1, truthFrames.length) : 0;
  const camProbeMeanPx = mean(probeErrors);
  const camProbeMaxPx = probeErrors.length ? Math.max(...probeErrors) : null;

  let passCamera: boolean | null = null;
  const cameraFailReasons: string[] = [];
  if (th.requireCameraCheck) {
    if (truthCameraAllNull) {
      if (camNonNullOnBlank > 0) {
        cameraFailReasons.push(`blank/unobservable scene reported non-null camera on ${camNonNullOnBlank} frames`);
      }
      passCamera = cameraFailReasons.length === 0;
    } else if (truthHasCamera) {
      if (camValidRatio < th.minCameraValidRatio) {
        cameraFailReasons.push(`camera valid ratio ${(camValidRatio * 100).toFixed(1)}% < ${(th.minCameraValidRatio * 100).toFixed(1)}%`);
      }
      if (camProbeMeanPx === null || camProbeMeanPx > th.maxCameraProbeErrorPx) {
        cameraFailReasons.push(`camera 5-probe reprojection mean ${round(camProbeMeanPx, 3)}px > ${th.maxCameraProbeErrorPx}px`);
      }
      passCamera = cameraFailReasons.length === 0;
    }
    failReasons.push(...cameraFailReasons);
  }

  // 3. Per-target evaluation bound strictly by initialized ID (NEVER per-frame re-paired!)
  const truthTargetIds: string[] = Array.from(
    new Set(truthFrames.flatMap((f) => (f.objects ?? []).map((o: any) => String(o.id))))
  );
  const sceneTargets = sceneDoc.targets ?? {};
  const perTarget: Record<string, any> = {};

  for (const tid of truthTargetIds) {
    const tFail: string[] = [];
    const tDoc = sceneTargets[tid];
    if (!tDoc || !Array.isArray(tDoc.observations)) {
      tFail.push(`missing target ${tid} in motion-scene.json`);
      perTarget[tid] = { id: tid, pass: false, failReasons: tFail };
      failReasons.push(...tFail);
      continue;
    }

    // Index target observations by timestamp (offset=0)
    const obsByTruthIdx = new Map<number, any>();
    for (let i = 0; i < truthFrames.length; i++) {
      const tt = Number(truthFrames[i].tMs);
      let best: any = null;
      let bestD = Infinity;
      for (const ob of tDoc.observations) {
        const ot = Number(ob.sourceTimeMs ?? ob.tMs);
        const d = Math.abs(ot - tt);
        if (d < bestD) {
          bestD = d;
          best = ob;
        }
      }
      if (best && bestD <= tolMs) obsByTruthIdx.set(i, best);
    }

    let totalVis = 0, trackedVis = 0;
    let totalPartial = 0, trackedPartial = 0;
    let totalHidden = 0, trackedHidden = 0;
    let trackedAll = 0;

    const centerErrs: number[] = [];
    const scaleRelErrs: number[] = [];
    const angleAbsErrs: number[] = [];
    const localCenterErrs: number[] = [];
    const screenHudDrifts: number[] = [];

    const visTruthAngles: number[] = [];
    const visSceneAngles: number[] = [];
    const truthScaleSeries: { frame: number; tMs: number; scale: number }[] = [];
    const sceneScaleSeries: { frame: number; tMs: number; scale: number }[] = [];

    // Track occlusion recovery lag (after hidden/partial ends and visible resumes)
    let wasOccluded = false;
    let occlusionEndedAtVisCount = 0;
    let recoveredAfterOcclusion = true;
    let maxRecoveryLag = 0;
    let idSwitchSuspected = 0;

    let truthSpace: string | null = null;
    let firstHudTruthScreen: { x: number; y: number } | null = null;

    for (let i = 0; i < truthFrames.length; i++) {
      const f = truthFrames[i];
      const tObj = (f.objects ?? []).find((o: any) => String(o.id) === tid);
      if (!tObj) continue;
      truthSpace = tObj.space ?? truthSpace;
      const vis = String(tObj.visibility || "visible");
      const ob = obsByTruthIdx.get(i);
      const isTracked = ob?.status === "tracked" && ob?.screen != null;

      if (isTracked) trackedAll++;
      if (vis === "visible") {
        totalVis++;
        if (isTracked) trackedVis++;
      } else if (vis === "partial") {
        totalPartial++;
        if (isTracked) trackedPartial++;
      } else if (vis === "hidden") {
        totalHidden++;
        if (isTracked) trackedHidden++;
      }

      if (vis === "hidden") {
        wasOccluded = true;
        recoveredAfterOcclusion = false;
        occlusionEndedAtVisCount = 0;
      } else if (vis === "visible" && wasOccluded && !recoveredAfterOcclusion) {
        if (isTracked) {
          maxRecoveryLag = Math.max(maxRecoveryLag, occlusionEndedAtVisCount);
          recoveredAfterOcclusion = true;
        } else {
          occlusionEndedAtVisCount++;
        }
      }

      if (isFiniteNum(tObj.screen?.scale)) {
        truthScaleSeries.push({ frame: i, tMs: Number(f.tMs), scale: Number(tObj.screen.scale) });
      }
      if (isTracked && isFiniteNum(ob.screen?.scale)) {
        sceneScaleSeries.push({ frame: i, tMs: Number(f.tMs), scale: Number(ob.screen.scale) });
      }

      if (vis === "visible" && isTracked) {
        const sx = Number(ob.screen.x);
        const sy = Number(ob.screen.y);
        const tx = Number(tObj.screen.x);
        const ty = Number(tObj.screen.y);
        const cErr = Math.hypot(sx - tx, sy - ty);
        centerErrs.push(cErr);

        // Check if this tracked pose actually matches a DIFFERENT truth object (ID switch!)
        for (const other of f.objects ?? []) {
          if (String(other.id) === tid) continue;
          const dOther = Math.hypot(sx - Number(other.screen.x), sy - Number(other.screen.y));
          if (dOther < 12.0 && cErr > 25.0) {
            idSwitchSuspected++;
          }
        }

        const tScale = Number(tObj.screen.scale);
        const sScale = Number(ob.screen.scale);
        if (isFiniteNum(tScale) && tScale > 0 && isFiniteNum(sScale)) {
          scaleRelErrs.push(Math.abs(sScale - tScale) / tScale);
        }

        const tAng = Number(tObj.screen.angleDeg);
        const sAng = ob.screen.angleDeg;
        if (isFiniteNum(tAng) && isFiniteNum(sAng) && ob.validity?.angle !== false) {
          angleAbsErrs.push(Math.abs(sAng - tAng));
          visTruthAngles.push(tAng);
          visSceneAngles.push(sAng);
        }

        // Camera world/screen space checks
        if (th.requireCameraCheck && truthHasCamera) {
          if (tObj.space === "world" && tObj.local && ob.local) {
            const lErr = Math.hypot(Number(ob.local.x) - Number(tObj.local.x), Number(ob.local.y) - Number(tObj.local.y));
            localCenterErrs.push(lErr);
          } else if (tObj.space === "screen") {
            if (!firstHudTruthScreen) firstHudTruthScreen = { x: tx, y: ty };
            // Check whether target remained in screen space (not wrongly multiplied by camera)
            screenHudDrifts.push(Math.hypot(sx - tx, sy - ty));
          }
        }
      }
    }

    if (wasOccluded && !recoveredAfterOcclusion) {
      tFail.push(`target ${tid} never recovered after occlusion`);
    } else if (wasOccluded && maxRecoveryLag > th.maxRecoveryLagFrames) {
      tFail.push(`target ${tid} recovery lag ${maxRecoveryLag} frames > ${th.maxRecoveryLagFrames}`);
    }
    if (trackedHidden > 0) {
      tFail.push(`target ${tid} falsely reported tracked on ${trackedHidden}/${totalHidden} hidden frames`);
    }
    if (idSwitchSuspected > 0) {
      tFail.push(`target ${tid} exhibited ${idSwitchSuspected} frame(s) of identity swap onto another target`);
    }

    const visibleCov = totalVis > 0 ? trackedVis / totalVis : 1.0;
    const partialCov = totalPartial > 0 ? trackedPartial / totalPartial : null;
    const fullCov = trackedAll / Math.max(1, truthFrames.length);
    if (visibleCov < th.minVisibleCoverage) {
      tFail.push(`target ${tid} visible coverage ${(visibleCov * 100).toFixed(1)}% < ${(th.minVisibleCoverage * 100).toFixed(1)}%`);
    }

    const centerMean = mean(centerErrs);
    const scaleRelMean = mean(scaleRelErrs);
    const angleAbsMean = mean(angleAbsErrs);
    const truthTotalAngle = visTruthAngles.length >= 2 ? visTruthAngles[visTruthAngles.length - 1] - visTruthAngles[0] : null;
    const sceneTotalAngle = visSceneAngles.length >= 2 ? visSceneAngles[visSceneAngles.length - 1] - visSceneAngles[0] : null;
    const totalAngleErr = truthTotalAngle !== null && sceneTotalAngle !== null ? Math.abs(sceneTotalAngle - truthTotalAngle) : null;

    if (centerMean === null || centerMean > th.maxCenterErrorPx) {
      tFail.push(`target ${tid} center mean error ${round(centerMean, 3)}px > ${th.maxCenterErrorPx}px`);
    }
    if (scaleRelMean === null || scaleRelMean > th.maxScaleRelError) {
      tFail.push(`target ${tid} scale relative error ${round(scaleRelMean, 4)} > ${th.maxScaleRelError}`);
    }
    if (angleAbsMean !== null && angleAbsMean > th.maxAngleMeanAbsDeg) {
      tFail.push(`target ${tid} continuous angle mean abs error ${round(angleAbsMean, 3)}deg > ${th.maxAngleMeanAbsDeg}deg`);
    }
    if (totalAngleErr !== null && totalAngleErr > th.maxTotalAngleErrorDeg) {
      tFail.push(`target ${tid} total angle error ${round(totalAngleErr, 3)}deg (truth=${round(truthTotalAngle, 2)}, est=${round(sceneTotalAngle, 2)}) > ${th.maxTotalAngleErrorDeg}deg`);
    }

    // Press evaluation (when truth contains a press cycle)
    const truthPress = extractTruthPressAndBounce(truthScaleSeries);
    let pressEval: any = null;
    if (truthPress) {
      const pa = tDoc.pressAnalysis;
      if (!pa || !pa.detected) {
        tFail.push(`target ${tid} failed to detect button press`);
        pressEval = { detected: false, truth: truthPress, pass: false };
      } else {
        const minScaleErr = Math.abs(Number(pa.minScale) - truthPress.minScale);
        const pressStartErrF = Math.abs(Number(pa.pressStartFrame) - truthPress.pressStartFrame);
        const releaseErrF = Math.abs(Number(pa.releaseFrame) - truthPress.releaseFrame);
        const passPress =
          minScaleErr <= th.maxPressMinScaleErr &&
          pressStartErrF <= th.maxPressTimingFrames &&
          releaseErrF <= th.maxPressTimingFrames;
        if (minScaleErr > th.maxPressMinScaleErr) {
          tFail.push(`target ${tid} press minScale abs error ${round(minScaleErr, 4)} > ${th.maxPressMinScaleErr}`);
        }
        if (pressStartErrF > th.maxPressTimingFrames) {
          tFail.push(`target ${tid} press start frame error ${pressStartErrF} > ${th.maxPressTimingFrames}`);
        }
        if (releaseErrF > th.maxPressTimingFrames) {
          tFail.push(`target ${tid} press release frame error ${releaseErrF} > ${th.maxPressTimingFrames}`);
        }
        pressEval = {
          detected: true,
          truth: truthPress,
          measured: pa,
          minScaleErr: round(minScaleErr, 4),
          pressStartFrameErr: pressStartErrF,
          releaseFrameErr: releaseErrF,
          pass: passPress,
        };
      }
    }

    // Bounce / spring evaluation (when enabled and truth has overshoot/valley)
    let bounceEval: any = null;
    if (th.requireBounceCheck && truthPress && truthPress.overshootPeak) {
      const curveSpring = tDoc.curves?.scale?.spring ?? tDoc.curves?.scale;
      // Evaluate fitted curve samples if present, else fall back to observed scale series
      let evalSeries = sceneScaleSeries;
      if (Array.isArray(curveSpring?.sampled) && curveSpring.sampled.length >= 10) {
        evalSeries = curveSpring.sampled.map((p: any) => ({
          frame: Number(p.frame),
          tMs: Number(p.tMs),
          scale: Number(p.value),
        }));
      }
      const measB = extractMeasuredBounceFeatures(evalSeries, 1.0, tDoc.pressAnalysis?.releaseFrame ?? truthPress.releaseFrame);
      const bFails: string[] = [];
      if (!measB || !measB.overshootPeak) {
        bFails.push(`target ${tid} bounce missing overshoot peak (monotonic ease-out cannot pass)`);
      } else {
        const pkFrameErr = Math.abs(measB.overshootPeak.frame - truthPress.overshootPeak.frame);
        const pkAmpErr = Math.abs(measB.overshootPeak.scale - truthPress.overshootPeak.scale);
        if (pkFrameErr > th.maxBounceExtremaTimingFrames) {
          bFails.push(`target ${tid} overshoot peak timing error ${pkFrameErr} frames > ${th.maxBounceExtremaTimingFrames}`);
        }
        if (pkAmpErr > th.maxBounceAmpAbsErr) {
          bFails.push(`target ${tid} overshoot peak amplitude abs error ${round(pkAmpErr, 4)} > ${th.maxBounceAmpAbsErr}`);
        }
      }
      if (truthPress.reverseValley) {
        if (!measB || !measB.reverseValley) {
          bFails.push(`target ${tid} bounce missing reverse valley`);
        } else {
          const vlFrameErr = Math.abs(measB.reverseValley.frame - truthPress.reverseValley.frame);
          const vlAmpErr = Math.abs(measB.reverseValley.scale - truthPress.reverseValley.scale);
          if (vlFrameErr > th.maxBounceExtremaTimingFrames) {
            bFails.push(`target ${tid} reverse valley timing error ${vlFrameErr} frames > ${th.maxBounceExtremaTimingFrames}`);
          }
          if (vlAmpErr > th.maxBounceAmpAbsErr) {
            bFails.push(`target ${tid} reverse valley amplitude abs error ${round(vlAmpErr, 4)} > ${th.maxBounceAmpAbsErr}`);
          }
        }
      }
      if (truthPress.settled) {
        if (!measB || !measB.settled || measB.settleFrame === null || truthPress.settleFrame === null) {
          bFails.push(`target ${tid} failed to report settle time`);
        } else {
          const stErr = Math.abs(measB.settleFrame - truthPress.settleFrame);
          if (stErr > th.maxSettleFramesErr) {
            bFails.push(`target ${tid} settle frame error ${stErr} > ${th.maxSettleFramesErr}`);
          }
        }
      }
      tFail.push(...bFails);
      bounceEval = {
        truth: {
          overshootPeak: truthPress.overshootPeak,
          reverseValley: truthPress.reverseValley,
          settled: truthPress.settled,
          settleFrame: truthPress.settleFrame,
        },
        measured: measB,
        pass: bFails.length === 0,
        failReasons: bFails,
      };
    }

    // Camera local/screen space target check (enforced when camera actually moves; static camera may stay "ambiguous")
    let spaceEval: any = null;
    if (th.requireCameraCheck && truthHasCamera && truthCameraIsMoving) {
      const sFails: string[] = [];
      if (truthSpace === "world") {
        const lMean = mean(localCenterErrs);
        if (tDoc.resolvedSpace === "screen") {
          sFails.push(`world target ${tid} misclassified as screen`);
        }
        if (lMean === null || lMean > th.maxWorldLocalErrorPx) {
          sFails.push(`world target ${tid} compensated local center error ${round(lMean, 3)}px > ${th.maxWorldLocalErrorPx}px`);
        }
        spaceEval = { truthSpace, resolvedSpace: tDoc.resolvedSpace, localCenterMeanPx: round(lMean, 3), pass: sFails.length === 0 };
      } else if (truthSpace === "screen") {
        const hMean = mean(screenHudDrifts);
        if (tDoc.resolvedSpace === "world") {
          sFails.push(`screen HUD target ${tid} wrongly classified as world (must not apply camera matrix)`);
        }
        if (hMean === null || hMean > th.maxScreenHudDriftPx) {
          sFails.push(`screen HUD target ${tid} screen center drift ${round(hMean, 3)}px > ${th.maxScreenHudDriftPx}px`);
        }
        spaceEval = { truthSpace, resolvedSpace: tDoc.resolvedSpace, screenDriftMeanPx: round(hMean, 3), pass: sFails.length === 0 };
      }
      tFail.push(...sFails);
    }

    perTarget[tid] = {
      id: tid,
      truthSpace,
      resolvedSpace: tDoc.resolvedSpace,
      coverage: {
        fullClip: round(fullCov, 4),
        visible: round(visibleCov, 4),
        partial: round(partialCov, 4),
        hiddenTrackedFrames: trackedHidden,
        counts: { totalVis, trackedVis, totalPartial, trackedPartial, totalHidden, trackedHidden, trackedAll, totalFrames: truthFrames.length },
      },
      errors: {
        centerMeanPx: round(centerMean, 3),
        centerMaxPx: centerErrs.length ? round(Math.max(...centerErrs), 3) : null,
        scaleRelMean: round(scaleRelMean, 4),
        scaleRelMax: scaleRelErrs.length ? round(Math.max(...scaleRelErrs), 4) : null,
        angleMeanAbsDeg: round(angleAbsMean, 3),
        angleMaxAbsDeg: angleAbsErrs.length ? round(Math.max(...angleAbsErrs), 3) : null,
        truthTotalAngleDeg: round(truthTotalAngle, 2),
        estTotalAngleDeg: round(sceneTotalAngle, 2),
        totalAngleErrDeg: round(totalAngleErr, 3),
      },
      occlusion: {
        hadHiddenFrames: totalHidden > 0,
        recovered: recoveredAfterOcclusion,
        recoveryLagFrames: wasOccluded ? maxRecoveryLag : null,
        idSwitchSuspectedFrames: idSwitchSuspected,
      },
      press: pressEval,
      bounce: bounceEval,
      spaceEval,
      pass: tFail.length === 0,
      failReasons: tFail,
    };
    failReasons.push(...tFail);
  }

  return {
    schema: "reanimate.motion-scene-eval.v1",
    scene: truthDoc.scene ?? null,
    alignedBy: "timestamp_ms_offset_0",
    timeline,
    camera: {
      truthHasCamera,
      truthCameraAllNull,
      validFrames: camValidFrames,
      totalFrames: truthFrames.length,
      validRatio: round(camValidRatio, 4),
      nonNullOnBlankFrames: camNonNullOnBlank,
      probeMeanErrorPx: round(camProbeMeanPx, 3),
      probeMaxErrorPx: round(camProbeMaxPx, 3),
      pass: passCamera,
      failReasons: cameraFailReasons,
    },
    targets: perTarget,
    pass: failReasons.length === 0,
    failReasons,
  };
}

const HELP = `
motion-scene-eval.ts — independent ground-truth evaluator for reanimate.motion-scene.v1.

  bun motion-scene-eval.ts --scene <motion-scene.json> --truth <truth.json> [--out <dir>]
    --require-camera   enforce camera observability, 5-probe reprojection, and world/screen separation
    --require-bounce   enforce spring overshoot peak, reverse valley, and settle time thresholds
`;

if (import.meta.main) {
  const a = parseArgs(process.argv.slice(2));
  if (a.help || !a.scene || !a.truth) usage(HELP);
  const sceneDoc = readJson(abs(String(a.scene)));
  const truthDoc = readJson(abs(String(a.truth)));
  const report = evaluateMotionSceneAgainstTruth(sceneDoc, truthDoc, {
    requireCameraCheck: Boolean(a["require-camera"]),
    requireBounceCheck: Boolean(a["require-bounce"]),
  });
  if (a.out) {
    const outDir = ensureDir(abs(String(a.out)));
    writeJson(join(outDir, "motion-scene-eval.json"), report);
    writeFileSync(
      join(outDir, "motion-scene-eval.md"),
      `# Motion Scene Evaluation (${report.scene ?? "unknown"})\n\n- Verdict: **${report.pass ? "PASS" : "FAIL"}**\n` +
        (report.failReasons.length ? `- Fail Reasons:\n${report.failReasons.map((r: string) => `  - ${r}`).join("\n")}\n` : ""),
      "utf8"
    );
  }
  console.log(JSON.stringify(report, null, 2));
  if (!report.pass) process.exitCode = 1;
}
