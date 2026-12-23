// Pure UI Motion trajectory verification evaluator (P4-B01 / P4-B02 / P4-B03).
// Compares re-analyzed HyperFrames render output (reanimate.ui-motion.v2) against either:
//   1. An independent ground-truth / independently measured reference (reanimate.ui-motion.reference.v1)
//      -> eligible for PASS / FAIL ("independent-reference-match")
//   2. The project's own motion-manifest.json (when no independent reference is supplied)
//      -> strictly "self-consistency-only" (passReferenceMatch=null, passUiMotion=null; NEVER reports reference PASS)

export interface UiMotionThresholds {
  maxMeanErrorAxisRatio: number; // default 0.02 (2% of axis size)
  maxTimingErrorFrames: number;  // default 1.0 frame
  minCoverage: number;           // default 0.95 (95% real observed tracked frames)
  maxEasingRmse: number;         // default 0.05
  requireEasingFamilyMatch: boolean;
}

export const DEFAULT_UI_MOTION_THRESHOLDS: UiMotionThresholds = {
  maxMeanErrorAxisRatio: 0.02,
  maxTimingErrorFrames: 1.0,
  minCoverage: 0.95,
  maxEasingRmse: 0.05,
  requireEasingFamilyMatch: true,
};

export interface IndependentUiReferenceSample {
  frame?: number;
  localTimeMs: number;
  frontPx: number | null;
}

export interface IndependentUiReferenceSegment {
  direction: "increasing" | "decreasing" | "static";
  localStartMs: number;
  localEndMs: number;
  easingFamily?: string;
}

export interface IndependentUiReference {
  schema: "reanimate.ui-motion.reference.v1";
  source: string; // e.g. "ground-truth-fixture", "source-formula", "independent-background-diff"
  kind: "progress-bar" | "scanner-sweep";
  axis: "x" | "y";
  axisSizePx: number;
  fps: number;
  maskReveal?: boolean;
  expectedDirection?: string;
  expectedTurnCount?: number;
  expectedSegments?: IndependentUiReferenceSegment[];
  samples: IndependentUiReferenceSample[];
}

function normalizeEasingFamily(name?: string | null): string {
  const s = String(name || "").trim().toLowerCase();
  if (!s || s === "none" || s === "linear") return "linear";
  if (s === "static" || s === "untracked") return s;
  if (s.includes("back") || s.includes("spring")) return "spring-back";
  if (s.includes("inout") || s.includes("in-out") || s.includes("in.out") || s.includes("cosine")) return "ease-in-out";
  if (s.includes("easein") || s.includes("ease-in") || s.endsWith(".in")) return "ease-in";
  if (s.includes("easeout") || s.includes("ease-out") || s.endsWith(".out")) return "ease-out";
  return s;
}

function interpTrackedAtTime(
  trackedPts: { t: number; v: number }[],
  tMs: number,
  maxGapMs: number
): number | null {
  if (!trackedPts.length) return null;
  if (tMs < trackedPts[0].t - maxGapMs * 0.6 || tMs > trackedPts[trackedPts.length - 1].t + maxGapMs * 0.6) {
    return null;
  }
  // Exact or near match
  let lo = 0;
  let hi = trackedPts.length - 1;
  if (tMs <= trackedPts[0].t) return trackedPts[0].v;
  if (tMs >= trackedPts[hi].t) return trackedPts[hi].v;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (trackedPts[mid].t <= tMs) lo = mid;
    else hi = mid;
  }
  const p0 = trackedPts[lo];
  const p1 = trackedPts[hi];
  const dt = p1.t - p0.t;
  if (dt <= 1e-6) return p0.v;
  // Never bridge across a tracking gap (> maxGapMs)
  if (dt > maxGapMs) {
    if (Math.abs(tMs - p0.t) <= maxGapMs * 0.4) return p0.v;
    if (Math.abs(tMs - p1.t) <= maxGapMs * 0.4) return p1.v;
    return null;
  }
  const alpha = (tMs - p0.t) / dt;
  return p0.v + alpha * (p1.v - p0.v);
}

export function evaluateUiMotionAgainstReference(opts: {
  renderedAnalysis: any;
  manifest: any;
  independentReference?: IndependentUiReference | null;
  thresholds?: Partial<UiMotionThresholds>;
}) {
  const th: UiMotionThresholds = { ...DEFAULT_UI_MOTION_THRESHOLDS, ...(opts.thresholds || {}) };
  const ra = opts.renderedAnalysis;
  const manifest = opts.manifest;
  const ref = opts.independentReference ?? null;

  const fps = Number(ref?.fps || manifest.timebase?.fps || ra.video?.nominalFps || 25);
  const frameMs = 1000 / Math.max(1, fps);
  const timingTolMs = frameMs * th.maxTimingErrorFrames + 1.5;

  const axis: "x" | "y" = manifest.axis === "y" ? "y" : "x";
  const axisSizePx = Number(
    ref?.axisSizePx ||
    (axis === "x" ? manifest.inputResolution?.width : manifest.inputResolution?.height) ||
    (axis === "x" ? ra.video?.width : ra.video?.height) ||
    100
  );

  // Strictly real observed `tracked` points from the rendered video's active shot (NEVER `predicted` or `unknown`!)
  const shotObs: any[] = (ra.observations ?? []).filter((o: any) => o.status !== "shot_outside");
  const totalShotFrames = Math.max(1, shotObs.length);
  const trackedObs = shotObs.filter((o: any) => o.status === "tracked" && typeof o.frontPx === "number");
  const predictedCount = shotObs.filter((o: any) => o.status === "predicted").length;
  const unknownCount = shotObs.filter((o: any) => o.status === "unknown").length;
  const renderedObservedCoverage = +(trackedObs.length / totalShotFrames).toFixed(4);

  const trackedPts = trackedObs
    .map((o: any) => ({ t: Number(o.localTimeMs ?? o.tMs), v: Number(o.frontPx) }))
    .sort((a, b) => a.t - b.t);

  const renderedSegments: any[] = Array.isArray(ra.segments) ? ra.segments : [];
  const renderedTurnCount = Math.max(0, renderedSegments.length - 1);
  const renderedDirections = renderedSegments.map((s) => String(s.direction));
  const renderedStartMs = renderedSegments.length ? Number(renderedSegments[0].localStartMs ?? renderedSegments[0].startMs) : null;
  const renderedEndMs = renderedSegments.length ? Number(renderedSegments[renderedSegments.length - 1].localEndMs ?? renderedSegments[renderedSegments.length - 1].endMs) : null;
  const renderedDurationMs = renderedStartMs !== null && renderedEndMs !== null ? +(renderedEndMs - renderedStartMs).toFixed(3) : 0;
  const renderedEasingFamilies = renderedSegments.map((s) => normalizeEasingFamily(s.family || s.easingName));
  const renderedMaxRmse = renderedSegments.length
    ? Math.max(...renderedSegments.map((s) => Number(s.rmse ?? 0)))
    : 0;

  // 1. Self-consistency check against project manifest (always computed, NEVER counts as reference PASS!)
  const manifestSegs: any[] = Array.isArray(manifest.segments) ? manifest.segments : [];
  const manifestStartMs = manifestSegs.length ? Number(manifestSegs[0].localStartMs ?? manifestSegs[0].startMs) : 0;
  const manifestEndMs = manifestSegs.length ? Number(manifestSegs[manifestSegs.length - 1].localEndMs ?? manifestSegs[manifestSegs.length - 1].endMs) : 0;
  const manifestTurnCount = Math.max(0, manifestSegs.length - 1);
  const manifestDirs = manifestSegs.map((s) => String(s.direction));

  const selfStartErrMs = renderedStartMs !== null ? +(renderedStartMs - manifestStartMs).toFixed(2) : null;
  const selfEndErrMs = renderedEndMs !== null ? +(renderedEndMs - manifestEndMs).toFixed(2) : null;
  const selfDirectionMatch =
    manifestDirs.length === renderedDirections.length &&
    manifestDirs.every((d, idx) => d === renderedDirections[idx]);
  const selfTurnCountMatch = renderedTurnCount === manifestTurnCount;
  const selfMaskRevealMatch = manifest.kind === "scanner-sweep"
    ? Boolean(ra.maskReveal) === Boolean(manifest.maskReveal)
    : true;

  const selfFailReasons: string[] = [];
  if (renderedObservedCoverage < th.minCoverage) {
    selfFailReasons.push(`rendered observed coverage ${(renderedObservedCoverage * 100).toFixed(1)}% < ${(th.minCoverage * 100).toFixed(1)}%`);
  }
  if (!selfDirectionMatch) {
    selfFailReasons.push(`direction mismatch: manifest=${manifestDirs.join(",") || "none"}, rendered=${renderedDirections.join(",") || "none"}`);
  }
  if (!selfTurnCountMatch) {
    selfFailReasons.push(`turnCount mismatch: manifest=${manifestTurnCount}, rendered=${renderedTurnCount}`);
  }
  if (selfStartErrMs === null || Math.abs(selfStartErrMs) > timingTolMs) {
    selfFailReasons.push(`start timing error ${selfStartErrMs}ms exceeds ${timingTolMs.toFixed(1)}ms`);
  }
  if (selfEndErrMs === null || Math.abs(selfEndErrMs) > timingTolMs) {
    selfFailReasons.push(`end timing error ${selfEndErrMs}ms exceeds ${timingTolMs.toFixed(1)}ms`);
  }
  if (!selfMaskRevealMatch) {
    selfFailReasons.push(`maskReveal mismatch: manifest=${Boolean(manifest.maskReveal)}, rendered=${Boolean(ra.maskReveal)}`);
  }
  const passSelfConsistency = selfFailReasons.length === 0;

  // 2. If NO independent reference was supplied: strictly self-consistency-only!
  if (!ref) {
    return {
      verificationMode: "self-consistency-only" as const,
      referenceMatchStatus: "unverified_no_independent_reference" as const,
      referenceSource: null,
      kind: manifest.kind,
      axis,
      axisSizePx,
      fps,
      coverage: {
        renderedObservedFrames: trackedObs.length,
        renderedPredictedFrames: predictedCount,
        renderedUnknownFrames: unknownCount,
        renderedShotFrames: totalShotFrames,
        renderedObservedCoverage,
        overlapFrames: null,
        overlapCoverage: null,
        minRequiredCoverage: th.minCoverage,
        passCoverage: renderedObservedCoverage >= th.minCoverage,
      },
      frontError: null,
      timing: {
        manifestLocalStartMs: manifestStartMs,
        manifestLocalEndMs: manifestEndMs,
        renderedLocalStartMs: renderedStartMs,
        renderedLocalEndMs: renderedEndMs,
        renderedDurationMs,
        startErrorMs: selfStartErrMs,
        endErrorMs: selfEndErrMs,
        timingToleranceMs: +timingTolMs.toFixed(2),
      },
      segments: {
        renderedCount: renderedSegments.length,
        renderedTurnCount,
        renderedDirections,
        renderedEasingFamilies,
        maxEasingRmse: +renderedMaxRmse.toFixed(5),
        maskRevealManifest: Boolean(manifest.maskReveal),
        maskRevealRendered: Boolean(ra.maskReveal),
        maskRevealMatch: selfMaskRevealMatch,
      },
      passSelfConsistency,
      passReferenceMatch: null,
      passUiMotion: null,
      failReasons: [
        "no independent --ref-ui-ground-truth provided: verified self-consistency against project manifest only (reference match unverified; cannot report reference PASS)",
        ...selfFailReasons,
      ],
    };
  }

  // 3. Independent Reference Match!
  const refSamples = (ref.samples ?? []).filter((s) => typeof s.localTimeMs === "number");
  const refValidSamples = refSamples.filter((s) => typeof s.frontPx === "number");
  const expectedSamples = Math.max(1, refSamples.length);
  const refObservedCoverage = +(refValidSamples.length / expectedSamples).toFixed(4);

  const maxGapMs = frameMs * 1.75;
  const absDiffs: number[] = [];
  let matchedCount = 0;

  for (const s of refValidSamples) {
    const predVal = interpTrackedAtTime(trackedPts, Number(s.localTimeMs), maxGapMs);
    if (predVal !== null) {
      matchedCount += 1;
      absDiffs.push(Math.abs(predVal - Number(s.frontPx)));
    }
  }

  const overlapCoverage = +(matchedCount / expectedSamples).toFixed(4);
  const meanAbsErrorPx = absDiffs.length ? +(absDiffs.reduce((a, b) => a + b, 0) / absDiffs.length).toFixed(3) : null;
  const maxAbsErrorPx = absDiffs.length ? +Math.max(...absDiffs).toFixed(3) : null;
  const meanErrorAxisRatio = meanAbsErrorPx !== null ? +(meanAbsErrorPx / axisSizePx).toFixed(5) : null;
  const maxErrorAxisRatio = maxAbsErrorPx !== null ? +(maxAbsErrorPx / axisSizePx).toFixed(5) : null;

  const failReasons: string[] = [];

  const passCoverage =
    renderedObservedCoverage >= th.minCoverage &&
    refObservedCoverage >= th.minCoverage &&
    overlapCoverage >= th.minCoverage;
  if (!passCoverage) {
    failReasons.push(
      `real observed coverage below ${(th.minCoverage * 100).toFixed(1)}%: rendered=${(renderedObservedCoverage * 100).toFixed(1)}%, ref=${(refObservedCoverage * 100).toFixed(1)}%, overlap=${(overlapCoverage * 100).toFixed(1)}%`
    );
  }

  const passFront = meanErrorAxisRatio !== null && meanErrorAxisRatio <= th.maxMeanErrorAxisRatio;
  if (!passFront) {
    failReasons.push(
      `frontPx mean error ${meanAbsErrorPx ?? "N/A"}px (${meanErrorAxisRatio !== null ? (meanErrorAxisRatio * 100).toFixed(2) : "N/A"}% of ${axisSizePx}px) exceeds ${(th.maxMeanErrorAxisRatio * 100).toFixed(2)}%`
    );
  }

  // Segment direction, turn count, key timestamps, and easing family
  const expSegs = Array.isArray(ref.expectedSegments) ? ref.expectedSegments : [];
  const expTurnCount = ref.expectedTurnCount !== undefined
    ? Number(ref.expectedTurnCount)
    : expSegs.length > 0
      ? Math.max(0, expSegs.length - 1)
      : manifestTurnCount;
  const expDirs = expSegs.length > 0
    ? expSegs.map((s) => String(s.direction))
    : ref.expectedDirection
      ? (ref.expectedDirection === "ping-pong" ? ["increasing", "decreasing"] : [ref.expectedDirection])
      : manifestDirs;

  const turnCountMatch = renderedTurnCount === expTurnCount;
  if (!turnCountMatch) {
    failReasons.push(`turnCount mismatch: expected=${expTurnCount}, rendered=${renderedTurnCount}`);
  }
  const directionMatch =
    expDirs.length === renderedDirections.length &&
    expDirs.every((d, idx) => d === renderedDirections[idx]);
  if (!directionMatch) {
    failReasons.push(`direction sequence mismatch: expected=[${expDirs.join(",")}], rendered=[${renderedDirections.join(",")}]`);
  }

  const expStartMs = expSegs.length > 0 ? Number(expSegs[0].localStartMs) : manifestStartMs;
  const expEndMs = expSegs.length > 0 ? Number(expSegs[expSegs.length - 1].localEndMs) : manifestEndMs;
  const startErrorMs = renderedStartMs !== null ? +(renderedStartMs - expStartMs).toFixed(2) : null;
  const endErrorMs = renderedEndMs !== null ? +(renderedEndMs - expEndMs).toFixed(2) : null;

  const keyPointErrorsMs: { label: string; expectedMs: number; actualMs: number | null; errorMs: number | null }[] = [
    { label: "start", expectedMs: expStartMs, actualMs: renderedStartMs, errorMs: startErrorMs },
    { label: "end", expectedMs: expEndMs, actualMs: renderedEndMs, errorMs: endErrorMs },
  ];
  // Check turnaround key points for multi-segment / ping-pong motion
  for (let i = 0; i < expSegs.length - 1; i++) {
    const expTurnMs = Number(expSegs[i].localEndMs);
    const actTurnMs = renderedSegments[i] ? Number(renderedSegments[i].localEndMs ?? renderedSegments[i].endMs) : null;
    const errMs = actTurnMs !== null ? +(actTurnMs - expTurnMs).toFixed(2) : null;
    keyPointErrorsMs.push({ label: `turn_${i + 1}`, expectedMs: expTurnMs, actualMs: actTurnMs, errorMs: errMs });
  }

  const passTiming = keyPointErrorsMs.every((kp) => kp.errorMs !== null && Math.abs(kp.errorMs) <= timingTolMs);
  if (!passTiming) {
    const bad = keyPointErrorsMs
      .filter((kp) => kp.errorMs === null || Math.abs(kp.errorMs) > timingTolMs)
      .map((kp) => `${kp.label}=${kp.errorMs ?? "null"}ms`)
      .join(", ");
    failReasons.push(`key timestamp error exceeds ${timingTolMs.toFixed(1)}ms (1 frame): ${bad}`);
  }

  // Easing curve match
  const expFamilies = expSegs.map((s) => (s.easingFamily ? normalizeEasingFamily(s.easingFamily) : null));
  let easingFamilyMatch = true;
  if (th.requireEasingFamilyMatch && expFamilies.some((f) => f !== null)) {
    for (let i = 0; i < expFamilies.length; i++) {
      if (expFamilies[i] !== null && renderedEasingFamilies[i] !== expFamilies[i]) {
        easingFamilyMatch = false;
      }
    }
  }
  const passEasing = easingFamilyMatch && renderedMaxRmse <= th.maxEasingRmse;
  if (!easingFamilyMatch) {
    failReasons.push(`easing family mismatch: expected=[${expFamilies.join(",")}], rendered=[${renderedEasingFamilies.join(",")}]`);
  }
  if (renderedMaxRmse > th.maxEasingRmse) {
    failReasons.push(`easing curve RMSE ${renderedMaxRmse.toFixed(4)} exceeds ${th.maxEasingRmse}`);
  }

  // Mask reveal check (crucial for P4-B01 #8: maskReveal=false must NOT fabricate reveal!)
  const expectedMaskReveal = ref.maskReveal !== undefined ? Boolean(ref.maskReveal) : Boolean(manifest.maskReveal);
  const maskRevealMatch = manifest.kind === "scanner-sweep"
    ? (Boolean(ra.maskReveal) === expectedMaskReveal && Boolean(manifest.maskReveal) === expectedMaskReveal)
    : true;
  if (!maskRevealMatch) {
    failReasons.push(`maskReveal mismatch: expected=${expectedMaskReveal}, manifest=${Boolean(manifest.maskReveal)}, rendered=${Boolean(ra.maskReveal)}`);
  }

  const passReferenceMatch =
    passCoverage && passFront && turnCountMatch && directionMatch && passTiming && passEasing && maskRevealMatch;

  return {
    verificationMode: "independent-reference-match" as const,
    referenceMatchStatus: passReferenceMatch ? ("pass" as const) : ("fail" as const),
    referenceSource: ref.source,
    kind: manifest.kind,
    axis,
    axisSizePx,
    fps,
    coverage: {
      renderedObservedFrames: trackedObs.length,
      renderedPredictedFrames: predictedCount,
      renderedUnknownFrames: unknownCount,
      renderedShotFrames: totalShotFrames,
      renderedObservedCoverage,
      referenceObservedCoverage: refObservedCoverage,
      overlapFrames: matchedCount,
      overlapCoverage,
      minRequiredCoverage: th.minCoverage,
      passCoverage,
    },
    frontError: {
      meanAbsErrorPx,
      maxAbsErrorPx,
      meanErrorAxisRatio,
      maxErrorAxisRatio,
      maxAllowedAxisRatio: th.maxMeanErrorAxisRatio,
      passFront,
    },
    timing: {
      expectedLocalStartMs: expStartMs,
      expectedLocalEndMs: expEndMs,
      renderedLocalStartMs: renderedStartMs,
      renderedLocalEndMs: renderedEndMs,
      renderedDurationMs,
      startErrorMs,
      endErrorMs,
      keyPointErrorsMs,
      timingToleranceMs: +timingTolMs.toFixed(2),
      passTiming,
    },
    segments: {
      expectedCount: expSegs.length || expDirs.length,
      renderedCount: renderedSegments.length,
      expectedTurnCount: expTurnCount,
      renderedTurnCount,
      turnCountMatch,
      expectedDirections: expDirs,
      renderedDirections,
      directionMatch,
      expectedEasingFamilies: expFamilies,
      renderedEasingFamilies,
      easingFamilyMatch,
      maxEasingRmse: +renderedMaxRmse.toFixed(5),
      passEasing,
      maskRevealExpected: expectedMaskReveal,
      maskRevealManifest: Boolean(manifest.maskReveal),
      maskRevealRendered: Boolean(ra.maskReveal),
      maskRevealMatch,
    },
    passSelfConsistency,
    passReferenceMatch,
    passUiMotion: passReferenceMatch,
    failReasons,
  };
}
