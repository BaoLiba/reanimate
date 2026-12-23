// Pure trajectory fitting and reference-trajectory comparison engine (P0-B02, P0-B03 & P2 automatic closed-loop).
// Zero external dependencies; safe to import from Bun or Node 22+.

export type EasingFamily = "static" | "linear" | "ease-in" | "ease-out" | "ease-in-out" | "spring-back";

export interface EasingCandidate {
  name: string;
  gsap: string;
  family: Exclude<EasingFamily, "static">;
  fn: (t: number) => number;
}

export const MOTION_EASINGS: EasingCandidate[] = [
  { name: "linear", gsap: "none", family: "linear", fn: (t) => t },
  { name: "easeInQuad", gsap: "power1.in", family: "ease-in", fn: (t) => t * t },
  { name: "easeInCubic", gsap: "power2.in", family: "ease-in", fn: (t) => t * t * t },
  { name: "easeInQuart", gsap: "power3.in", family: "ease-in", fn: (t) => t ** 4 },
  { name: "easeInQuint", gsap: "power4.in", family: "ease-in", fn: (t) => t ** 5 },
  { name: "easeOutQuad", gsap: "power1.out", family: "ease-out", fn: (t) => 1 - (1 - t) ** 2 },
  { name: "easeOutCubic", gsap: "power2.out", family: "ease-out", fn: (t) => 1 - (1 - t) ** 3 },
  { name: "easeOutQuart", gsap: "power3.out", family: "ease-out", fn: (t) => 1 - (1 - t) ** 4 },
  { name: "easeOutQuint", gsap: "power4.out", family: "ease-out", fn: (t) => 1 - (1 - t) ** 5 },
  { name: "easeOutExpo", gsap: "expo.out", family: "ease-out", fn: (t) => (t >= 1 ? 1 : 1 - 2 ** (-10 * t)) },
  { name: "easeInOutQuad", gsap: "power1.inOut", family: "ease-in-out", fn: (t) => (t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2) },
  { name: "easeInOutCubic", gsap: "power2.inOut", family: "ease-in-out", fn: (t) => (t < 0.5 ? 4 * t ** 3 : 1 - ((-2 * t + 2) ** 3) / 2) },
  { name: "easeInOutQuart", gsap: "power3.inOut", family: "ease-in-out", fn: (t) => (t < 0.5 ? 8 * t ** 4 : 1 - ((-2 * t + 2) ** 4) / 2) },
  {
    name: "easeOutBack",
    gsap: "back.out(1.7)",
    family: "spring-back",
    fn: (t) => {
      const c1 = 1.70158;
      const c3 = c1 + 1;
      return 1 + c3 * (t - 1) ** 3 + c1 * (t - 1) ** 2;
    },
  },
];

export function classifyEasingFamily(name: string): EasingFamily {
  const s = name.trim().toLowerCase();
  if (!s || s === "static") return "static";
  if (s === "linear" || s === "none") return "linear";
  if (s.includes("back") || s.includes("spring") || s.includes("elastic")) return "spring-back";
  if (s.includes("inout") || s.includes("in-out") || s === "ease") return "ease-in-out";
  if (s.includes("easein") || s.includes("ease-in") || s.endsWith(".in")) return "ease-in";
  if (s.includes("easeout") || s.includes("ease-out") || s.endsWith(".out") || s.includes("'expo'") || s.includes("material")) return "ease-out";
  return "linear";
}

export interface TrackPoint {
  t: number;
  x: number | null;
  y: number | null;
}

export interface TrackTimebaseMeta {
  fps?: number;
  durationMs?: number;
  frameCount?: number;
  startMs?: number;
  endMs?: number;
  variableFrameRate?: boolean;
}

export function extractTrackPoints(trackJson: any, selector?: string): TrackPoint[] {
  const sel = selector || trackJson?.selectors?.[0] || "#dot";
  const samples = Array.isArray(trackJson?.samples) ? trackJson.samples : [];
  return samples.map((s: any) => {
    const el = s?.els?.[sel];
    if (!el || typeof el.x !== "number" || typeof el.y !== "number" || !Number.isFinite(el.x) || !Number.isFinite(el.y)) {
      return { t: Number(s?.t ?? 0), x: null, y: null };
    }
    return { t: Number(s.t), x: Number(el.x), y: Number(el.y) };
  });
}

export interface JointMotionFit {
  isStatic: boolean;
  startMs: number;
  endMs: number;
  durationMs: number;
  dx: number;
  dy: number;
  distancePx: number;
  easingName: string;
  gsapEase: string;
  family: EasingFamily;
  rmse: number;
  candidates: { name: string; gsap: string; family: EasingFamily; startMs: number; durationMs: number; rmse: number }[];
}

/**
 * Jointly fits (startMs, durationMs, easing) over the full tracked trajectory (including rest segments before
 * and after motion), so slow-start ease-in and ease-in-out curves are not clipped by a 1% departure floor.
 */
export function fitMotionCurveFromPoints(points: TrackPoint[], minMotionDistancePx = 10): JointMotionFit {
  const valid = points.filter((p): p is { t: number; x: number; y: number } => p.x !== null && p.y !== null);
  if (valid.length < 4) {
    return {
      isStatic: true,
      startMs: valid[0]?.t ?? 0,
      endMs: valid[0]?.t ?? 0,
      durationMs: 0,
      dx: 0,
      dy: 0,
      distancePx: 0,
      easingName: "static",
      gsapEase: "none",
      family: "static",
      rmse: 0,
      candidates: [],
    };
  }

  const first = valid[0];
  const last = valid[valid.length - 1];
  const dx = +(last.x - first.x).toFixed(2);
  const dy = +(last.y - first.y).toFixed(2);
  const dist = Math.hypot(dx, dy);

  if (dist < minMotionDistancePx) {
    return {
      isStatic: true,
      startMs: first.t,
      endMs: first.t,
      durationMs: 0,
      dx,
      dy,
      distancePx: +dist.toFixed(2),
      easingName: "static",
      gsapEase: "none",
      family: "static",
      rmse: 0,
      candidates: [],
    };
  }

  // Normalized 1D projection along travel direction
  const invDist2 = 1 / (dist * dist);
  const series: [number, number][] = valid.map((p) => [p.t, ((p.x - first.x) * dx + (p.y - first.y) * dy) * invDist2]);
  const tMin = series[0][0];
  const tMax = series[series.length - 1][0];

  // Rough visible window using 1% threshold
  let firstIdx = series.findIndex(([, y]) => Math.abs(y) > 0.01);
  if (firstIdx < 1) firstIdx = 1;
  let lastIdx = series.length - 1;
  for (let i = series.length - 2; i >= 0; i--) {
    if (Math.abs(series[i][1] - 1) > 0.01) {
      lastIdx = Math.min(series.length - 1, i + 1);
      break;
    }
  }
  const roughStart = series[Math.max(0, firstIdx - 1)][0];
  const roughEnd = series[lastIdx][0];

  const evalRmse = (fn: (u: number) => number, sMs: number, dMs: number): number => {
    let acc = 0;
    for (let i = 0; i < series.length; i++) {
      const [t, y] = series[i];
      const pred = t <= sMs ? 0 : t >= sMs + dMs ? 1 : fn((t - sMs) / dMs);
      const e = pred - y;
      acc += e * e;
    }
    return Math.sqrt(acc / series.length);
  };

  const sLo = Math.max(tMin, Math.floor((roughStart - 200) / 20) * 20);
  const sHi = Math.min(tMax - 40, Math.ceil((roughStart + 80) / 20) * 20);
  const eLo = Math.max(tMin + 40, Math.floor((roughEnd - 80) / 20) * 20);
  const eHi = Math.min(tMax, Math.ceil((roughEnd + 200) / 20) * 20);

  const candidates = MOTION_EASINGS.map((cand) => {
    let bestS = roughStart;
    let bestD = Math.max(40, roughEnd - roughStart);
    let bestErr = evalRmse(cand.fn, bestS, bestD);

    // Coarse search (20ms step)
    for (let s = sLo; s <= sHi; s += 20) {
      for (let e = Math.max(s + 40, eLo); e <= eHi; e += 20) {
        const d = e - s;
        const err = evalRmse(cand.fn, s, d);
        if (err < bestErr) {
          bestErr = err;
          bestS = s;
          bestD = d;
        }
      }
    }

    // Fine search (5ms step around coarse optimum)
    const fSLo = Math.max(tMin, bestS - 25);
    const fSHi = Math.min(tMax - 40, bestS + 25);
    const fDLo = Math.max(40, bestD - 30);
    const fDHi = Math.min(tMax - tMin, bestD + 30);
    for (let s = fSLo; s <= fSHi; s += 5) {
      for (let d = fDLo; d <= fDHi; d += 5) {
        const err = evalRmse(cand.fn, s, d);
        if (err < bestErr) {
          bestErr = err;
          bestS = s;
          bestD = d;
        }
      }
    }

    return {
      name: cand.name,
      gsap: cand.gsap,
      family: cand.family as EasingFamily,
      startMs: Math.round(bestS),
      durationMs: Math.round(bestD),
      rmse: +bestErr.toFixed(4),
    };
  });

  candidates.sort((a, b) => a.rmse - b.rmse);
  const top = candidates[0];
  return {
    isStatic: false,
    startMs: top.startMs,
    endMs: top.startMs + top.durationMs,
    durationMs: top.durationMs,
    dx,
    dy,
    distancePx: +dist.toFixed(2),
    easingName: top.name,
    gsapEase: top.gsap,
    family: top.family,
    rmse: top.rmse,
    candidates: candidates.slice(0, 5),
  };
}

export interface TrajectoryThresholds {
  maxMeanAbsRatio: number;
  maxAbsRatio: number;
  maxNormalizedRmse: number;
  minCoverage: number;
  minMotionDistancePx: number;
  staticMeanAbsPx: number;
  staticMaxAbsPx: number;
  requireEasingFamilyMatch: boolean;
  gapMultiplier: number;
  vfrGapMultiplier: number;
}

export const DEFAULT_TRAJECTORY_THRESHOLDS: TrajectoryThresholds = {
  maxMeanAbsRatio: 0.05,
  maxAbsRatio: 0.10,
  maxNormalizedRmse: 0.05,
  minCoverage: 0.95,
  minMotionDistancePx: 10,
  staticMeanAbsPx: 2,
  staticMaxAbsPx: 4,
  requireEasingFamilyMatch: true,
  gapMultiplier: 1.75,
  vfrGapMultiplier: 2.25,
};

export interface AxisMetrics {
  refRangePx: number;
  cloneRangePx: number;
  motionDistancePx: number;
  isStaticAxis: boolean;
  meanAbsDiffPx: number;
  maxAbsDiffPx: number;
  rmsePx: number;
  normalizedRmse: number;
  limits: {
    meanAbsDiffPx: number;
    maxAbsDiffPx: number;
    normalizedRmse: number;
  };
  pass: boolean;
}

export type TimebaseSource =
  | "metadata_fps"
  | "metadata_duration_framecount"
  | "inferred_median_dt"
  | "insufficient_data";

export interface TrackCoverageBreakdown {
  expectedFrames: number;
  validFrames: number;
  explicitNullFrames: number;
  missingGapFrames: number;
  truncatedHeadFrames: number;
  truncatedTailFrames: number;
  coverage: number;
  samplingDtMs: number;
  gapThresholdMs: number;
  timebaseSource: TimebaseSource;
}

export interface ReferenceTrajectoryComparison {
  alignedBy: "timestamp_ms_offset_0";
  verificationStatus: "verified_pass" | "verified_fail" | "unverified";
  thresholds: TrajectoryThresholds;
  timebase: {
    windowStartMs: number;
    windowEndMs: number;
    evalStepMs: number;
    expectedGridFrames: number;
    refTimebaseSource: TimebaseSource;
    cloneTimebaseSource: TimebaseSource;
    crossFramerate: boolean;
  };
  coverage: {
    reference: TrackCoverageBreakdown;
    clone: TrackCoverageBreakdown;
    effectiveOverlapFrames: number;
    effectiveOverlapCoverage: number;
    minRequiredCoverage: number;
    passCoverage: boolean;
  };
  // Backward-compatible summary fields (based on complete expected timebase grid, never omitted samples)
  expectedFrames: number;
  matchedFrames: number;
  missingCloneFrames: number;
  missingRefFrames: number;
  validCoverage: number;
  passCoverage: boolean;
  x: AxisMetrics;
  y: AxisMetrics;
  combined2d: AxisMetrics;
  easing: {
    reference: { name: string; family: EasingFamily; startMs: number; durationMs: number; rmse: number };
    clone: { name: string; family: EasingFamily; startMs: number; durationMs: number; rmse: number };
    familyMatch: boolean;
  };
  passReferenceMatch: boolean;
  failReasons: string[];
}

type SampleStatus =
  | { status: "valid"; x: number; y: number }
  | { status: "explicit_null" }
  | { status: "missing_gap" }
  | { status: "truncated_head" }
  | { status: "truncated_tail" };

interface ResolvedTrackTimebase {
  dtMs: number;
  gapThresholdMs: number;
  startMs: number;
  endMs: number;
  source: TimebaseSource;
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function resolveTrackTimebase(
  sortedPts: TrackPoint[],
  meta: TrackTimebaseMeta | undefined,
  th: TrajectoryThresholds
): ResolvedTrackTimebase {
  const deltas: number[] = [];
  for (let i = 1; i < sortedPts.length; i++) {
    const d = sortedPts[i].t - sortedPts[i - 1].t;
    if (d > 0.5) deltas.push(d);
  }

  let dtMs = 0;
  let source: TimebaseSource = "insufficient_data";
  if (meta?.fps && Number.isFinite(meta.fps) && meta.fps > 0) {
    dtMs = 1000 / meta.fps;
    source = "metadata_fps";
  } else if (meta?.frameCount && meta.frameCount > 1 && meta?.durationMs && meta.durationMs > 0) {
    dtMs = meta.durationMs / (meta.frameCount - 1);
    source = "metadata_duration_framecount";
  } else if (deltas.length > 0) {
    dtMs = median(deltas);
    source = "inferred_median_dt";
  }

  const startMs =
    meta?.startMs !== undefined && Number.isFinite(meta.startMs)
      ? meta.startMs
      : sortedPts.length
        ? sortedPts[0].t
        : 0;

  let endMs = sortedPts.length ? sortedPts[sortedPts.length - 1].t : startMs;
  if (meta?.endMs !== undefined && Number.isFinite(meta.endMs)) {
    endMs = Math.max(endMs, meta.endMs);
  } else if (meta?.durationMs !== undefined && Number.isFinite(meta.durationMs) && meta.durationMs > 0) {
    endMs = Math.max(endMs, startMs + meta.durationMs);
  } else if (meta?.frameCount && meta.frameCount > 1 && dtMs > 0) {
    endMs = Math.max(endMs, startMs + (meta.frameCount - 1) * dtMs);
  }

  const mult = meta?.variableFrameRate ? th.vfrGapMultiplier : th.gapMultiplier;
  const gapThresholdMs = dtMs > 0 ? +(dtMs * mult).toFixed(3) : 0;

  return {
    dtMs: +dtMs.toFixed(4),
    gapThresholdMs,
    startMs,
    endMs,
    source,
  };
}

/**
 * Sample a sorted track at exact timestamp t without bridging across explicit nulls or dropped-frame gaps.
 * Distinguishes valid samples, explicit null entries, real missing-frame gaps, and head/tail truncation.
 */
function sampleTrackAt(sortedPts: TrackPoint[], t: number, tb: ResolvedTrackTimebase): SampleStatus {
  if (!sortedPts.length || tb.dtMs <= 0) return { status: "missing_gap" };
  const exactSnapMs = Math.min(2.0, Math.max(0.5, tb.dtMs * 0.25));
  const firstT = sortedPts[0].t;
  const lastT = sortedPts[sortedPts.length - 1].t;

  if (t < firstT - exactSnapMs) return { status: "truncated_head" };
  if (t > lastT + exactSnapMs) return { status: "truncated_tail" };

  // 1. Exact timestamp match (binary/linear scan on nearest point within snap tolerance)
  let bestIdx = -1;
  let bestDist = Infinity;
  for (let i = 0; i < sortedPts.length; i++) {
    const dist = Math.abs(sortedPts[i].t - t);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
    if (sortedPts[i].t > t + exactSnapMs) break;
  }
  if (bestIdx >= 0 && bestDist <= exactSnapMs) {
    const p = sortedPts[bestIdx];
    return p.x !== null && p.y !== null ? { status: "valid", x: p.x, y: p.y } : { status: "explicit_null" };
  }

  // 2. Find tight bracketing samples [lo, lo + 1] with a.t <= t <= b.t
  let lo = -1;
  for (let i = 0; i < sortedPts.length - 1; i++) {
    if (sortedPts[i].t <= t && sortedPts[i + 1].t >= t) {
      lo = i;
      break;
    }
  }
  if (lo < 0) return { status: "missing_gap" };

  const a = sortedPts[lo];
  const b = sortedPts[lo + 1];
  if (a.x === null || a.y === null || b.x === null || b.y === null) {
    return { status: "explicit_null" };
  }

  const dt = b.t - a.t;
  if (dt > tb.gapThresholdMs) {
    // Do NOT interpolate across missing/dropped frame holes
    return { status: "missing_gap" };
  }
  if (dt <= 1e-9) return { status: "valid", x: a.x, y: a.y };

  const alpha = (t - a.t) / dt;
  return {
    status: "valid",
    x: a.x + (b.x - a.x) * alpha,
    y: a.y + (b.y - a.y) * alpha,
  };
}

function buildExpectedGrid(windowStartMs: number, windowEndMs: number, stepMs: number): number[] {
  if (!(stepMs > 0) || windowEndMs < windowStartMs) return [];
  const span = windowEndMs - windowStartMs;
  const count = Math.floor(span / stepMs + 1e-6) + 1;
  const grid: number[] = [];
  for (let i = 0; i < count; i++) {
    grid.push(+(windowStartMs + i * stepMs).toFixed(3));
  }
  // Include windowEndMs if within a significant fraction (> 0.5 step) past the last grid point
  if (grid.length > 0 && windowEndMs - grid[grid.length - 1] > stepMs * 0.5) {
    grid.push(+windowEndMs.toFixed(3));
  }
  return grid;
}

function computeRange(vals: number[]): number {
  if (vals.length < 2) return 0;
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of vals) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return +(hi - lo).toFixed(2);
}

function buildAxisMetrics(
  diffs: number[],
  refRangePx: number,
  cloneRangePx: number,
  th: TrajectoryThresholds
): AxisMetrics {
  const motionDistancePx = +Math.max(refRangePx, cloneRangePx).toFixed(2);
  const isStaticAxis = motionDistancePx < th.minMotionDistancePx;
  const n = diffs.length;
  const absDiffs = diffs.map(Math.abs);
  const meanAbsDiffPx = n ? +(absDiffs.reduce((s, v) => s + v, 0) / n).toFixed(3) : Infinity;
  const maxAbsDiffPx = n ? +Math.max(...absDiffs).toFixed(3) : Infinity;
  const rmsePx = n ? +Math.sqrt(diffs.reduce((s, v) => s + v * v, 0) / n).toFixed(3) : Infinity;

  const normScale = Math.max(motionDistancePx, th.minMotionDistancePx);
  const normalizedRmse = n ? +(rmsePx / normScale).toFixed(4) : Infinity;

  const meanLimit = isStaticAxis
    ? th.staticMeanAbsPx
    : +Math.max(th.staticMeanAbsPx, motionDistancePx * th.maxMeanAbsRatio).toFixed(3);
  const maxLimit = isStaticAxis
    ? th.staticMaxAbsPx
    : +Math.max(th.staticMaxAbsPx, motionDistancePx * th.maxAbsRatio).toFixed(3);
  const nrmseLimit = isStaticAxis
    ? +(th.staticMeanAbsPx / normScale).toFixed(4)
    : th.maxNormalizedRmse;

  const pass =
    n > 0 &&
    meanAbsDiffPx <= meanLimit &&
    maxAbsDiffPx <= maxLimit &&
    (isStaticAxis ? rmsePx <= th.staticMeanAbsPx : normalizedRmse <= th.maxNormalizedRmse);

  return {
    refRangePx,
    cloneRangePx,
    motionDistancePx,
    isStaticAxis,
    meanAbsDiffPx,
    maxAbsDiffPx,
    rmsePx,
    normalizedRmse,
    limits: {
      meanAbsDiffPx: meanLimit,
      maxAbsDiffPx: maxLimit,
      normalizedRmse: nrmseLimit,
    },
    pass,
  };
}

/**
 * Align clone and reference trajectories over the COMPLETE expected timebase grid (offset = 0, never auto-shifted)
 * and evaluate reference coverage, clone coverage, effective overlap coverage, X/Y/2D positional errors, and easing family.
 *
 * Unlike naive point-list iteration, deleted frames, head/tail truncation, and explicit null frames all reduce
 * coverage honestly and are NEVER masked by interpolating across missing gaps.
 */
export function evaluateTrajectoryAgainstReference(
  clonePoints: TrackPoint[],
  refPoints: TrackPoint[],
  overrides: Partial<TrajectoryThresholds> = {},
  meta?: { ref?: TrackTimebaseMeta; clone?: TrackTimebaseMeta }
): ReferenceTrajectoryComparison {
  const th: TrajectoryThresholds = { ...DEFAULT_TRAJECTORY_THRESHOLDS, ...overrides };
  const sortedRef = [...refPoints].sort((a, b) => a.t - b.t);
  const sortedClone = [...clonePoints].sort((a, b) => a.t - b.t);

  const refTb = resolveTrackTimebase(sortedRef, meta?.ref, th);
  const cloneTb = resolveTrackTimebase(sortedClone, meta?.clone, th);

  // Use the coarser nominal sampling step when comparing different frame rates (e.g. 25fps vs 30fps or 60Hz DOM vs 25fps video)
  // so legitimate cross-framerate comparison evaluates at the shared observable cadence without inventing phantom frames.
  const evalStepMs =
    refTb.dtMs > 0 && cloneTb.dtMs > 0
      ? Math.max(refTb.dtMs, cloneTb.dtMs)
      : Math.max(refTb.dtMs, cloneTb.dtMs);
  const crossFramerate =
    refTb.dtMs > 0 && cloneTb.dtMs > 0 && Math.abs(refTb.dtMs - cloneTb.dtMs) / Math.max(refTb.dtMs, cloneTb.dtMs) > 0.05;

  const windowStartMs = Math.min(refTb.startMs, cloneTb.startMs);
  const windowEndMs = Math.max(refTb.endMs, cloneTb.endMs);
  const grid = buildExpectedGrid(windowStartMs, windowEndMs, evalStepMs);

  const refBreakdown: TrackCoverageBreakdown = {
    expectedFrames: grid.length,
    validFrames: 0,
    explicitNullFrames: 0,
    missingGapFrames: 0,
    truncatedHeadFrames: 0,
    truncatedTailFrames: 0,
    coverage: 0,
    samplingDtMs: refTb.dtMs,
    gapThresholdMs: refTb.gapThresholdMs,
    timebaseSource: refTb.source,
  };
  const cloneBreakdown: TrackCoverageBreakdown = {
    expectedFrames: grid.length,
    validFrames: 0,
    explicitNullFrames: 0,
    missingGapFrames: 0,
    truncatedHeadFrames: 0,
    truncatedTailFrames: 0,
    coverage: 0,
    samplingDtMs: cloneTb.dtMs,
    gapThresholdMs: cloneTb.gapThresholdMs,
    timebaseSource: cloneTb.source,
  };

  let matchedFrames = 0;
  const diffsX: number[] = [];
  const diffsY: number[] = [];
  const diffs2d: number[] = [];

  for (const t of grid) {
    const r = sampleTrackAt(sortedRef, t, refTb);
    const c = sampleTrackAt(sortedClone, t, cloneTb);

    if (r.status === "valid") refBreakdown.validFrames++;
    else if (r.status === "explicit_null") refBreakdown.explicitNullFrames++;
    else if (r.status === "missing_gap") refBreakdown.missingGapFrames++;
    else if (r.status === "truncated_head") refBreakdown.truncatedHeadFrames++;
    else if (r.status === "truncated_tail") refBreakdown.truncatedTailFrames++;

    if (c.status === "valid") cloneBreakdown.validFrames++;
    else if (c.status === "explicit_null") cloneBreakdown.explicitNullFrames++;
    else if (c.status === "missing_gap") cloneBreakdown.missingGapFrames++;
    else if (c.status === "truncated_head") cloneBreakdown.truncatedHeadFrames++;
    else if (c.status === "truncated_tail") cloneBreakdown.truncatedTailFrames++;

    if (r.status === "valid" && c.status === "valid") {
      matchedFrames++;
      const dx = c.x - r.x;
      const dy = c.y - r.y;
      diffsX.push(dx);
      diffsY.push(dy);
      diffs2d.push(Math.hypot(dx, dy));
    }
  }

  const expectedFrames = grid.length;
  refBreakdown.coverage = expectedFrames > 0 ? +(refBreakdown.validFrames / expectedFrames).toFixed(4) : 0;
  cloneBreakdown.coverage = expectedFrames > 0 ? +(cloneBreakdown.validFrames / expectedFrames).toFixed(4) : 0;
  const effectiveOverlapCoverage = expectedFrames > 0 ? +(matchedFrames / expectedFrames).toFixed(4) : 0;

  const missingRefFrames = expectedFrames - refBreakdown.validFrames;
  const missingCloneFrames = expectedFrames - cloneBreakdown.validFrames;

  const insufficientData = expectedFrames < 2 || refTb.dtMs <= 0 || cloneTb.dtMs <= 0 || matchedFrames < 2;
  const passCoverage =
    !insufficientData &&
    refBreakdown.coverage >= th.minCoverage &&
    cloneBreakdown.coverage >= th.minCoverage &&
    effectiveOverlapCoverage >= th.minCoverage;

  const refValid = sortedRef.filter((p): p is { t: number; x: number; y: number } => p.x !== null && p.y !== null);
  const cloneValid = sortedClone.filter((p): p is { t: number; x: number; y: number } => p.x !== null && p.y !== null);

  const refRangeX = computeRange(refValid.map((p) => p.x));
  const cloneRangeX = computeRange(cloneValid.map((p) => p.x));
  const refRangeY = computeRange(refValid.map((p) => p.y));
  const cloneRangeY = computeRange(cloneValid.map((p) => p.y));
  const refDist2d = +Math.hypot(refRangeX, refRangeY).toFixed(2);
  const cloneDist2d = +Math.hypot(cloneRangeX, cloneRangeY).toFixed(2);

  const xMetrics = buildAxisMetrics(diffsX, refRangeX, cloneRangeX, th);
  const yMetrics = buildAxisMetrics(diffsY, refRangeY, cloneRangeY, th);
  const d2Metrics = buildAxisMetrics(diffs2d, refDist2d, cloneDist2d, th);

  const refFit = fitMotionCurveFromPoints(sortedRef, th.minMotionDistancePx);
  const cloneFit = fitMotionCurveFromPoints(sortedClone, th.minMotionDistancePx);
  const familyMatch = !insufficientData && (!th.requireEasingFamilyMatch || refFit.family === cloneFit.family);

  const failReasons: string[] = [];
  if (insufficientData) {
    failReasons.push(
      `insufficient trajectory data to verify (expectedGrid=${expectedFrames}, matched=${matchedFrames}, refSource=${refTb.source}, cloneSource=${cloneTb.source})`
    );
  }
  if (!passCoverage) {
    const details: string[] = [];
    if (refBreakdown.coverage < th.minCoverage) {
      details.push(
        `ref=${(refBreakdown.coverage * 100).toFixed(1)}% (null=${refBreakdown.explicitNullFrames}, gap=${refBreakdown.missingGapFrames}, headTrunc=${refBreakdown.truncatedHeadFrames}, tailTrunc=${refBreakdown.truncatedTailFrames})`
      );
    }
    if (cloneBreakdown.coverage < th.minCoverage) {
      details.push(
        `clone=${(cloneBreakdown.coverage * 100).toFixed(1)}% (null=${cloneBreakdown.explicitNullFrames}, gap=${cloneBreakdown.missingGapFrames}, headTrunc=${cloneBreakdown.truncatedHeadFrames}, tailTrunc=${cloneBreakdown.truncatedTailFrames})`
      );
    }
    details.push(`overlap=${(effectiveOverlapCoverage * 100).toFixed(1)}% (${matchedFrames}/${expectedFrames})`);
    failReasons.push(`valid coverage below ${(th.minCoverage * 100).toFixed(1)}%: ${details.join("; ")}`);
  }
  if (!insufficientData && !xMetrics.pass) {
    failReasons.push(
      `X trajectory mismatch: mean=${xMetrics.meanAbsDiffPx}px (limit ${xMetrics.limits.meanAbsDiffPx}px), max=${xMetrics.maxAbsDiffPx}px (limit ${xMetrics.limits.maxAbsDiffPx}px), nRMSE=${xMetrics.normalizedRmse} (limit ${xMetrics.limits.normalizedRmse})`
    );
  }
  if (!insufficientData && !yMetrics.pass) {
    failReasons.push(
      `Y trajectory mismatch: mean=${yMetrics.meanAbsDiffPx}px (limit ${yMetrics.limits.meanAbsDiffPx}px), max=${yMetrics.maxAbsDiffPx}px (limit ${yMetrics.limits.maxAbsDiffPx}px), nRMSE=${yMetrics.normalizedRmse} (limit ${yMetrics.limits.normalizedRmse})`
    );
  }
  if (!insufficientData && !d2Metrics.pass) {
    failReasons.push(
      `2D trajectory mismatch: mean=${d2Metrics.meanAbsDiffPx}px (limit ${d2Metrics.limits.meanAbsDiffPx}px), max=${d2Metrics.maxAbsDiffPx}px (limit ${d2Metrics.limits.maxAbsDiffPx}px), nRMSE=${d2Metrics.normalizedRmse} (limit ${d2Metrics.limits.normalizedRmse})`
    );
  }
  if (!insufficientData && !familyMatch) {
    failReasons.push(`easing family mismatch: ref=${refFit.family} (${refFit.easingName}) vs clone=${cloneFit.family} (${cloneFit.easingName})`);
  }

  const passReferenceMatch = !insufficientData && failReasons.length === 0;
  const verificationStatus: "verified_pass" | "verified_fail" | "unverified" = insufficientData
    ? "unverified"
    : passReferenceMatch
      ? "verified_pass"
      : "verified_fail";

  return {
    alignedBy: "timestamp_ms_offset_0",
    verificationStatus,
    thresholds: th,
    timebase: {
      windowStartMs: +windowStartMs.toFixed(3),
      windowEndMs: +windowEndMs.toFixed(3),
      evalStepMs: +evalStepMs.toFixed(4),
      expectedGridFrames: expectedFrames,
      refTimebaseSource: refTb.source,
      cloneTimebaseSource: cloneTb.source,
      crossFramerate,
    },
    coverage: {
      reference: refBreakdown,
      clone: cloneBreakdown,
      effectiveOverlapFrames: matchedFrames,
      effectiveOverlapCoverage,
      minRequiredCoverage: th.minCoverage,
      passCoverage,
    },
    expectedFrames,
    matchedFrames,
    missingCloneFrames,
    missingRefFrames,
    validCoverage: effectiveOverlapCoverage,
    passCoverage,
    x: xMetrics,
    y: yMetrics,
    combined2d: d2Metrics,
    easing: {
      reference: {
        name: refFit.easingName,
        family: refFit.family,
        startMs: refFit.startMs,
        durationMs: refFit.durationMs,
        rmse: refFit.rmse,
      },
      clone: {
        name: cloneFit.easingName,
        family: cloneFit.family,
        startMs: cloneFit.startMs,
        durationMs: cloneFit.durationMs,
        rmse: cloneFit.rmse,
      },
      familyMatch,
    },
    passReferenceMatch,
    failReasons,
  };
}
