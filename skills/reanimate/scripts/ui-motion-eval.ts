// Pure UI Motion trajectory verification evaluator (P4-B01 / P4-B02 / P4-B03 / P4-B05).
// Evaluates re-analyzed HyperFrames render output (reanimate.ui-motion.v2) over a COMPLETE
// expected timebase grid (mirroring trajectory-eval.ts P0-B03), NEVER using raw sample count
// as the coverage denominator and NEVER allowing deleted/null/duplicate/single-frame/mismatched
// independent reference data to produce a false PASS.

export interface UiMotionThresholds {
  maxMeanErrorAxisRatio: number; // default 0.02 (2% of axis size)
  maxTimingErrorFrames: number;  // default 1.0 frame
  minCoverage: number;           // default 0.95 (95% real observed tracked frames)
  maxEasingRmse: number;         // default 0.05
  requireEasingFamilyMatch: boolean;
  gapMultiplier: number;         // default 1.75 (CFR gap detection)
  vfrGapMultiplier: number;      // default 2.25 (VFR gap detection)
}

export const DEFAULT_UI_MOTION_THRESHOLDS: UiMotionThresholds = {
  maxMeanErrorAxisRatio: 0.02,
  maxTimingErrorFrames: 1.0,
  minCoverage: 0.95,
  maxEasingRmse: 0.05,
  requireEasingFamilyMatch: true,
  gapMultiplier: 1.75,
  vfrGapMultiplier: 2.25,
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
  source: string;
  kind: "progress-bar" | "scanner-sweep";
  axis: "x" | "y";
  axisSizePx: number;
  fps: number;
  durationMs?: number;
  expectedFrameCount?: number;
  windowStartMs?: number;
  windowEndMs?: number;
  variableFrameRate?: boolean;
  maskReveal?: boolean;
  expectedDirection?: string;
  expectedTurnCount?: number;
  expectedSegments?: IndependentUiReferenceSegment[];
  samples: IndependentUiReferenceSample[];
}

export type UiTimebaseSource =
  | "metadata_fps"
  | "metadata_duration_framecount"
  | "inferred_median_dt"
  | "insufficient_data";

export interface UiGridCoverageBreakdown {
  expectedFrames: number;
  validFrames: number;
  explicitNullFrames: number;
  missingGapFrames: number;
  truncatedHeadFrames: number;
  truncatedTailFrames: number;
  duplicateTimestampCount: number;
  coverage: number;
  samplingDtMs: number;
  gapThresholdMs: number;
  timebaseSource: UiTimebaseSource;
}

interface ScalarPoint {
  t: number;
  v: number | null;
}

type ScalarSampleStatus =
  | { status: "valid"; v: number }
  | { status: "explicit_null" }
  | { status: "missing_gap" }
  | { status: "truncated_head" }
  | { status: "truncated_tail" };

interface ResolvedScalarTimebase {
  dtMs: number;
  gapThresholdMs: number;
  startMs: number;
  endMs: number;
  source: UiTimebaseSource;
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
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

function dedupeSortedPoints(sorted: ScalarPoint[]): { unique: ScalarPoint[]; duplicateCount: number } {
  const unique: ScalarPoint[] = [];
  let duplicateCount = 0;
  for (const p of sorted) {
    if (unique.length > 0 && Math.abs(p.t - unique[unique.length - 1].t) <= 0.5) {
      duplicateCount += 1;
      continue;
    }
    unique.push(p);
  }
  return { unique, duplicateCount };
}

function resolveScalarTimebase(
  uniquePts: ScalarPoint[],
  meta: {
    fps?: number;
    durationMs?: number;
    expectedFrameCount?: number;
    windowStartMs?: number;
    windowEndMs?: number;
    variableFrameRate?: boolean;
  },
  th: UiMotionThresholds
): ResolvedScalarTimebase {
  const deltas: number[] = [];
  for (let i = 1; i < uniquePts.length; i++) {
    const d = uniquePts[i].t - uniquePts[i - 1].t;
    if (d > 0.5) deltas.push(d);
  }

  let dtMs = 0;
  let source: UiTimebaseSource = "insufficient_data";
  if (meta.fps && Number.isFinite(meta.fps) && meta.fps > 0) {
    dtMs = 1000 / meta.fps;
    source = "metadata_fps";
  } else if (meta.expectedFrameCount && meta.expectedFrameCount > 1 && meta.durationMs && meta.durationMs > 0) {
    dtMs = meta.durationMs / meta.expectedFrameCount;
    source = "metadata_duration_framecount";
  } else if (deltas.length > 0) {
    dtMs = median(deltas);
    source = "inferred_median_dt";
  }

  const startMs =
    meta.windowStartMs !== undefined && Number.isFinite(meta.windowStartMs)
      ? meta.windowStartMs
      : 0;

  let endMs = uniquePts.length ? uniquePts[uniquePts.length - 1].t : startMs;
  if (meta.windowEndMs !== undefined && Number.isFinite(meta.windowEndMs)) {
    endMs = Math.max(endMs, meta.windowEndMs);
  } else if (meta.expectedFrameCount && meta.expectedFrameCount > 1 && dtMs > 0) {
    endMs = Math.max(endMs, startMs + (meta.expectedFrameCount - 1) * dtMs);
  } else if (meta.durationMs !== undefined && Number.isFinite(meta.durationMs) && meta.durationMs > 0 && dtMs > 0) {
    endMs = Math.max(endMs, startMs + Math.max(0, meta.durationMs - dtMs));
  }

  // Detect VFR automatically if not explicitly declared when smooth cadence spread exists without huge drops
  let isVfr = Boolean(meta.variableFrameRate);
  if (!isVfr && deltas.length >= 4 && dtMs > 0) {
    const med = median(deltas);
    const maxD = Math.max(...deltas);
    const minD = Math.min(...deltas);
    if ((maxD - minD) / Math.max(1e-3, med) > 0.15 && maxD <= med * 1.65) {
      isVfr = true;
    }
  }
  const mult = isVfr ? th.vfrGapMultiplier : th.gapMultiplier;
  const gapThresholdMs = dtMs > 0 ? +(dtMs * mult).toFixed(3) : 0;

  return {
    dtMs: +dtMs.toFixed(4),
    gapThresholdMs,
    startMs: +startMs.toFixed(3),
    endMs: +endMs.toFixed(3),
    source,
  };
}

function sampleScalarAt(uniquePts: ScalarPoint[], t: number, tb: ResolvedScalarTimebase): ScalarSampleStatus {
  if (!uniquePts.length || tb.dtMs <= 0) return { status: "missing_gap" };
  const exactSnapMs = Math.min(2.0, Math.max(0.5, tb.dtMs * 0.25));
  const firstT = uniquePts[0].t;
  const lastT = uniquePts[uniquePts.length - 1].t;

  if (t < firstT - exactSnapMs) return { status: "truncated_head" };
  if (t > lastT + exactSnapMs) return { status: "truncated_tail" };

  let bestIdx = -1;
  let bestDist = Infinity;
  for (let i = 0; i < uniquePts.length; i++) {
    const dist = Math.abs(uniquePts[i].t - t);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
    if (uniquePts[i].t > t + exactSnapMs) break;
  }
  if (bestIdx >= 0 && bestDist <= exactSnapMs) {
    const p = uniquePts[bestIdx];
    return p.v !== null ? { status: "valid", v: p.v } : { status: "explicit_null" };
  }

  let lo = -1;
  for (let i = 0; i < uniquePts.length - 1; i++) {
    if (uniquePts[i].t <= t && uniquePts[i + 1].t >= t) {
      lo = i;
      break;
    }
  }
  if (lo < 0) return { status: "missing_gap" };

  const a = uniquePts[lo];
  const b = uniquePts[lo + 1];
  if (a.v === null || b.v === null) return { status: "explicit_null" };

  const dt = b.t - a.t;
  if (dt > tb.gapThresholdMs) return { status: "missing_gap" };
  if (dt <= 1e-9) return { status: "valid", v: a.v };

  const alpha = (t - a.t) / dt;
  return { status: "valid", v: a.v + (b.v - a.v) * alpha };
}

function buildExpectedGrid(windowStartMs: number, windowEndMs: number, stepMs: number): number[] {
  if (!(stepMs > 0) || windowEndMs < windowStartMs) return [];
  const span = windowEndMs - windowStartMs;
  const count = Math.floor(span / stepMs + 1e-6) + 1;
  const grid: number[] = [];
  for (let i = 0; i < count; i++) {
    grid.push(+(windowStartMs + i * stepMs).toFixed(3));
  }
  if (grid.length > 0 && windowEndMs - grid[grid.length - 1] > stepMs * 0.5) {
    grid.push(+windowEndMs.toFixed(3));
  }
  return grid;
}

export function validateIndependentUiReference(
  ref: any,
  manifest: any
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!ref || typeof ref !== "object") {
    return { valid: false, errors: ["independent reference payload is null or not an object"] };
  }
  if (ref.schema !== "reanimate.ui-motion.reference.v1") {
    errors.push(`invalid reference schema "${String(ref.schema)}" (expected "reanimate.ui-motion.reference.v1")`);
  }
  if (typeof ref.source !== "string" || !ref.source.trim()) {
    errors.push("reference.source must be a non-empty string identifying the independent measurement/fixture");
  }
  if (ref.kind !== "progress-bar" && ref.kind !== "scanner-sweep") {
    errors.push(`invalid reference.kind "${String(ref.kind)}" (expected "progress-bar" or "scanner-sweep")`);
  } else if (manifest?.kind && ref.kind !== manifest.kind) {
    errors.push(`reference.kind mismatch: reference="${ref.kind}" vs manifest="${manifest.kind}"`);
  }
  if (ref.axis !== "x" && ref.axis !== "y") {
    errors.push(`invalid reference.axis "${String(ref.axis)}" (expected "x" or "y")`);
  } else if (manifest?.axis && ref.axis !== manifest.axis) {
    errors.push(`reference.axis mismatch: reference="${ref.axis}" vs manifest="${manifest.axis}"`);
  }
  if (typeof ref.axisSizePx !== "number" || !Number.isFinite(ref.axisSizePx) || ref.axisSizePx <= 0) {
    errors.push(`invalid reference.axisSizePx "${String(ref.axisSizePx)}" (must be finite positive number)`);
  } else if (manifest?.inputResolution && (ref.axis === "x" || ref.axis === "y")) {
    const manifestAxisSize = ref.axis === "x" ? manifest.inputResolution.width : manifest.inputResolution.height;
    if (typeof manifestAxisSize === "number" && manifestAxisSize > 0 && Math.abs(ref.axisSizePx - manifestAxisSize) > 1.5) {
      errors.push(`reference.axisSizePx mismatch: reference=${ref.axisSizePx} vs manifest ${ref.axis}=${manifestAxisSize}`);
    }
  }
  if (typeof ref.fps !== "number" || !Number.isFinite(ref.fps) || ref.fps <= 0) {
    errors.push(`invalid reference.fps "${String(ref.fps)}" (must be finite positive number)`);
  }
  if (!Array.isArray(ref.samples)) {
    errors.push("reference.samples must be an array");
  } else {
    const axisBound = typeof ref.axisSizePx === "number" && ref.axisSizePx > 0 ? ref.axisSizePx : 1e6;
    for (let i = 0; i < ref.samples.length; i++) {
      const s = ref.samples[i];
      if (!s || typeof s !== "object") {
        errors.push(`reference.samples[${i}] must be an object`);
        break;
      }
      if (typeof s.localTimeMs !== "number" || !Number.isFinite(s.localTimeMs) || s.localTimeMs < -1e-3) {
        errors.push(`reference.samples[${i}].localTimeMs invalid (${String(s.localTimeMs)})`);
        break;
      }
      if (s.frontPx !== null && (typeof s.frontPx !== "number" || !Number.isFinite(s.frontPx) || s.frontPx < -axisBound || s.frontPx > axisBound * 2)) {
        errors.push(`reference.samples[${i}].frontPx out of valid numeric range (${String(s.frontPx)})`);
        break;
      }
    }
  }
  return { valid: errors.length === 0, errors };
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

  const manifestFps = Number(manifest.timebase?.fps || ra.video?.nominalFps || 25);
  const axis: "x" | "y" = manifest.axis === "y" ? "y" : "x";
  const manifestAxisSizePx = Number(
    (axis === "x" ? manifest.inputResolution?.width : manifest.inputResolution?.height) ||
    (axis === "x" ? ra.video?.width : ra.video?.height) ||
    100
  );

  // Strictly real observed `tracked` points from the rendered video's active shot.
  // `predicted` and `unknown` frames become explicit nulls (NEVER counted in observed coverage or bridged!).
  const shotObs: any[] = (ra.observations ?? []).filter((o: any) => o.status !== "shot_outside");
  const totalShotFrames = Math.max(1, shotObs.length);
  const trackedObs = shotObs.filter((o: any) => o.status === "tracked" && typeof o.frontPx === "number" && Number.isFinite(o.frontPx));
  const predictedCount = shotObs.filter((o: any) => o.status === "predicted").length;
  const unknownCount = shotObs.filter((o: any) => o.status === "unknown").length;
  const renderedObservedCoverage = +(trackedObs.length / totalShotFrames).toFixed(4);

  const renderedRawPts: ScalarPoint[] = shotObs
    .map((o: any) => ({
      t: Number(o.localTimeMs ?? o.tMs),
      v: o.status === "tracked" && typeof o.frontPx === "number" && Number.isFinite(o.frontPx) ? Number(o.frontPx) : null,
    }))
    .sort((a, b) => a.t - b.t);
  const { unique: renderedUniquePts, duplicateCount: renderedDupCount } = dedupeSortedPoints(renderedRawPts);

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
  const manifestFrameMs = 1000 / Math.max(1, manifestFps);
  const selfTimingTolMs = manifestFrameMs * th.maxTimingErrorFrames + 1.5;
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
  if (selfStartErrMs === null || Math.abs(selfStartErrMs) > selfTimingTolMs) {
    selfFailReasons.push(`start timing error ${selfStartErrMs}ms exceeds ${selfTimingTolMs.toFixed(1)}ms`);
  }
  if (selfEndErrMs === null || Math.abs(selfEndErrMs) > selfTimingTolMs) {
    selfFailReasons.push(`end timing error ${selfEndErrMs}ms exceeds ${selfTimingTolMs.toFixed(1)}ms`);
  }
  if (!selfMaskRevealMatch) {
    selfFailReasons.push(`maskReveal mismatch: manifest=${Boolean(manifest.maskReveal)}, rendered=${Boolean(ra.maskReveal)}`);
  }
  const passSelfConsistency = selfFailReasons.length === 0;

  // 2. No independent reference -> strictly self-consistency-only!
  if (!ref) {
    return {
      verificationMode: "self-consistency-only" as const,
      verificationStatus: "unverified" as const,
      referenceMatchStatus: "unverified_no_independent_reference" as const,
      referenceSource: null,
      kind: manifest.kind,
      axis,
      axisSizePx: manifestAxisSizePx,
      fps: manifestFps,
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
        timingToleranceMs: +selfTimingTolMs.toFixed(2),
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

  // 3. Validate reference schema, kind, axis, axisSizePx, fps, and sample values (P4-B05 #8-#10)
  const validation = validateIndependentUiReference(ref, manifest);
  if (!validation.valid) {
    return {
      verificationMode: "independent-reference-match" as const,
      verificationStatus: "invalid" as const,
      referenceMatchStatus: "invalid_reference" as const,
      referenceSource: typeof ref.source === "string" ? ref.source : null,
      kind: manifest.kind,
      axis,
      axisSizePx: manifestAxisSizePx,
      fps: manifestFps,
      coverage: null,
      frontError: null,
      timing: null,
      segments: null,
      passSelfConsistency,
      passReferenceMatch: false,
      passUiMotion: false,
      failReasons: validation.errors.map((e) => `invalid independent reference: ${e}`),
    };
  }

  // 4. Build COMPLETE expected timebase grid (P4-B05 #1-#7: NEVER use refSamples.length as denominator!)
  const refFps = Number(ref.fps);
  const axisSizePx = Number(ref.axisSizePx);
  const sortedRefPts: ScalarPoint[] = ref.samples
    .map((s) => ({ t: Number(s.localTimeMs), v: s.frontPx === null ? null : Number(s.frontPx) }))
    .sort((a, b) => a.t - b.t);
  const { unique: refUniquePts, duplicateCount: refDupCount } = dedupeSortedPoints(sortedRefPts);
  const refUniqueValidCount = refUniquePts.filter((p) => p.v !== null).length;

  const refTb = resolveScalarTimebase(
    refUniquePts,
    {
      fps: refFps,
      durationMs: ref.durationMs,
      expectedFrameCount: ref.expectedFrameCount,
      windowStartMs: ref.windowStartMs ?? 0,
      windowEndMs: ref.windowEndMs,
      variableFrameRate: ref.variableFrameRate,
    },
    th
  );
  const cloneTb = resolveScalarTimebase(
    renderedUniquePts,
    {
      fps: manifestFps,
      durationMs: Number(manifest.timebase?.totalDurationMs || ra.activeShot?.durationMs || 0) || undefined,
      expectedFrameCount: shotObs.length > 1 ? shotObs.length : undefined,
      windowStartMs: 0,
      variableFrameRate: Boolean(ra.activeShot?.isVariableFrameRate ?? ra.video?.isVariableFrameRate),
    },
    th
  );

  // Coarser cadence when comparing legitimate cross-framerate streams (e.g. 25fps vs 30fps)
  const evalStepMs =
    refTb.dtMs > 0 && cloneTb.dtMs > 0
      ? Math.max(refTb.dtMs, cloneTb.dtMs)
      : Math.max(refTb.dtMs, cloneTb.dtMs);
  const crossFramerate =
    refTb.dtMs > 0 && cloneTb.dtMs > 0 && Math.abs(refTb.dtMs - cloneTb.dtMs) / Math.max(refTb.dtMs, cloneTb.dtMs) > 0.05;

  // Expected evaluation window spans the full intended timeline (never shortened to a truncated ref subset!)
  const windowStartMs = Math.min(refTb.startMs, cloneTb.startMs);
  const windowEndMs = Math.max(refTb.endMs, cloneTb.endMs);
  const grid = buildExpectedGrid(windowStartMs, windowEndMs, evalStepMs);

  const refBreakdown: UiGridCoverageBreakdown = {
    expectedFrames: grid.length,
    validFrames: 0,
    explicitNullFrames: 0,
    missingGapFrames: 0,
    truncatedHeadFrames: 0,
    truncatedTailFrames: 0,
    duplicateTimestampCount: refDupCount,
    coverage: 0,
    samplingDtMs: refTb.dtMs,
    gapThresholdMs: refTb.gapThresholdMs,
    timebaseSource: refTb.source,
  };
  const renderedBreakdown: UiGridCoverageBreakdown = {
    expectedFrames: grid.length,
    validFrames: 0,
    explicitNullFrames: 0,
    missingGapFrames: 0,
    truncatedHeadFrames: 0,
    truncatedTailFrames: 0,
    duplicateTimestampCount: renderedDupCount,
    coverage: 0,
    samplingDtMs: cloneTb.dtMs,
    gapThresholdMs: cloneTb.gapThresholdMs,
    timebaseSource: cloneTb.source,
  };

  let matchedCount = 0;
  const absDiffs: number[] = [];

  for (const t of grid) {
    const rs = sampleScalarAt(refUniquePts, t, refTb);
    const cs = sampleScalarAt(renderedUniquePts, t, cloneTb);

    if (rs.status === "valid") refBreakdown.validFrames++;
    else if (rs.status === "explicit_null") refBreakdown.explicitNullFrames++;
    else if (rs.status === "missing_gap") refBreakdown.missingGapFrames++;
    else if (rs.status === "truncated_head") refBreakdown.truncatedHeadFrames++;
    else if (rs.status === "truncated_tail") refBreakdown.truncatedTailFrames++;

    if (cs.status === "valid") renderedBreakdown.validFrames++;
    else if (cs.status === "explicit_null") renderedBreakdown.explicitNullFrames++;
    else if (cs.status === "missing_gap") renderedBreakdown.missingGapFrames++;
    else if (cs.status === "truncated_head") renderedBreakdown.truncatedHeadFrames++;
    else if (cs.status === "truncated_tail") renderedBreakdown.truncatedTailFrames++;

    if (rs.status === "valid" && cs.status === "valid") {
      matchedCount += 1;
      absDiffs.push(Math.abs(cs.v - rs.v));
    }
  }

  const expectedGridFrames = grid.length;
  refBreakdown.coverage = expectedGridFrames > 0 ? +(refBreakdown.validFrames / expectedGridFrames).toFixed(4) : 0;
  renderedBreakdown.coverage = expectedGridFrames > 0 ? +(renderedBreakdown.validFrames / expectedGridFrames).toFixed(4) : 0;
  const overlapCoverage = expectedGridFrames > 0 ? +(matchedCount / expectedGridFrames).toFixed(4) : 0;

  // Reject duplicate timestamps and insufficient unique reference observations as UNVERIFIED / INVALID!
  const insufficientRefData =
    expectedGridFrames < 2 ||
    refUniquePts.length < 2 ||
    refUniqueValidCount < 2 ||
    refTb.dtMs <= 0 ||
    cloneTb.dtMs <= 0;

  if (insufficientRefData || refDupCount > 0) {
    const reasons: string[] = [];
    if (refDupCount > 0) {
      reasons.push(
        `invalid independent reference: detected ${refDupCount} duplicate timestamp(s) (${refUniquePts.length} unique timestamps out of ${sortedRefPts.length} raw samples)`
      );
    }
    if (insufficientRefData) {
      reasons.push(
        `insufficient independent reference observations to verify (uniqueValid=${refUniqueValidCount}, expectedGrid=${expectedGridFrames})`
      );
    }
    const isDupInvalid = refDupCount > 0;
    return {
      verificationMode: "independent-reference-match" as const,
      verificationStatus: isDupInvalid ? ("invalid" as const) : ("unverified" as const),
      referenceMatchStatus: isDupInvalid ? ("invalid_reference" as const) : ("unverified_insufficient_data" as const),
      referenceSource: ref.source,
      kind: manifest.kind,
      axis,
      axisSizePx,
      fps: refFps,
      timebase: {
        windowStartMs,
        windowEndMs,
        evalStepMs: +evalStepMs.toFixed(4),
        expectedGridFrames,
        refTimebaseSource: refTb.source,
        renderedTimebaseSource: cloneTb.source,
        crossFramerate,
      },
      coverage: {
        renderedObservedFrames: trackedObs.length,
        renderedPredictedFrames: predictedCount,
        renderedUnknownFrames: unknownCount,
        renderedShotFrames: totalShotFrames,
        renderedObservedCoverage,
        referenceObservedCoverage: refBreakdown.coverage,
        overlapFrames: matchedCount,
        overlapCoverage,
        expectedGridFrames,
        reference: refBreakdown,
        rendered: renderedBreakdown,
        minRequiredCoverage: th.minCoverage,
        passCoverage: false,
      },
      frontError: null,
      timing: null,
      segments: null,
      passSelfConsistency,
      passReferenceMatch: false,
      passUiMotion: false,
      failReasons: reasons,
    };
  }

  const meanAbsErrorPx = absDiffs.length ? +(absDiffs.reduce((a, b) => a + b, 0) / absDiffs.length).toFixed(3) : null;
  const maxAbsErrorPx = absDiffs.length ? +Math.max(...absDiffs).toFixed(3) : null;
  const meanErrorAxisRatio = meanAbsErrorPx !== null ? +(meanAbsErrorPx / axisSizePx).toFixed(5) : null;
  const maxErrorAxisRatio = maxAbsErrorPx !== null ? +(maxAbsErrorPx / axisSizePx).toFixed(5) : null;

  const failReasons: string[] = [];

  const passCoverage =
    renderedObservedCoverage >= th.minCoverage &&
    renderedBreakdown.coverage >= th.minCoverage &&
    refBreakdown.coverage >= th.minCoverage &&
    overlapCoverage >= th.minCoverage;
  if (!passCoverage) {
    failReasons.push(
      `real observed coverage below ${(th.minCoverage * 100).toFixed(1)}%: rendered=${(renderedObservedCoverage * 100).toFixed(1)}% (grid=${(renderedBreakdown.coverage * 100).toFixed(1)}%, null=${renderedBreakdown.explicitNullFrames}, gap=${renderedBreakdown.missingGapFrames}, headTrunc=${renderedBreakdown.truncatedHeadFrames}, tailTrunc=${renderedBreakdown.truncatedTailFrames}), ref=${(refBreakdown.coverage * 100).toFixed(1)}% (null=${refBreakdown.explicitNullFrames}, gap=${refBreakdown.missingGapFrames}, headTrunc=${refBreakdown.truncatedHeadFrames}, tailTrunc=${refBreakdown.truncatedTailFrames}), overlap=${(overlapCoverage * 100).toFixed(1)}% (${matchedCount}/${expectedGridFrames})`
    );
  }

  const passFront = meanErrorAxisRatio !== null && meanErrorAxisRatio <= th.maxMeanErrorAxisRatio;
  if (!passFront) {
    failReasons.push(
      `frontPx mean error ${meanAbsErrorPx ?? "N/A"}px (${meanErrorAxisRatio !== null ? (meanErrorAxisRatio * 100).toFixed(2) : "N/A"}% of ${axisSizePx}px) exceeds ${(th.maxMeanErrorAxisRatio * 100).toFixed(2)}%`
    );
  }

  const frameMs = evalStepMs;
  const timingTolMs = frameMs * th.maxTimingErrorFrames + 1.5;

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
    verificationStatus: passReferenceMatch ? ("verified_pass" as const) : ("verified_fail" as const),
    referenceMatchStatus: passReferenceMatch ? ("pass" as const) : ("fail" as const),
    referenceSource: ref.source,
    kind: manifest.kind,
    axis,
    axisSizePx,
    fps: refFps,
    timebase: {
      windowStartMs,
      windowEndMs,
      evalStepMs: +evalStepMs.toFixed(4),
      expectedGridFrames,
      refTimebaseSource: refTb.source,
      renderedTimebaseSource: cloneTb.source,
      crossFramerate,
    },
    coverage: {
      renderedObservedFrames: trackedObs.length,
      renderedPredictedFrames: predictedCount,
      renderedUnknownFrames: unknownCount,
      renderedShotFrames: totalShotFrames,
      renderedObservedCoverage,
      referenceObservedCoverage: refBreakdown.coverage,
      overlapFrames: matchedCount,
      overlapCoverage,
      expectedGridFrames,
      reference: refBreakdown,
      rendered: renderedBreakdown,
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
