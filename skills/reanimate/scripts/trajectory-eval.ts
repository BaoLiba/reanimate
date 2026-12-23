// Pure trajectory fitting and reference-trajectory comparison engine (P0-B02 & P2 automatic closed-loop).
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

export interface ReferenceTrajectoryComparison {
  alignedBy: "timestamp_ms_offset_0";
  thresholds: TrajectoryThresholds;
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

function interpolateRefAt(refPoints: TrackPoint[], t: number): { x: number; y: number } | null {
  if (!refPoints.length) return null;
  // Exact match check (within 0.5 ms)
  for (let i = 0; i < refPoints.length; i++) {
    if (Math.abs(refPoints[i].t - t) <= 0.5) {
      const p = refPoints[i];
      return p.x !== null && p.y !== null ? { x: p.x, y: p.y } : null;
    }
  }
  // Find bracketing samples [lo, hi] without bridging across unknown/null gaps
  let lo = -1;
  for (let i = 0; i < refPoints.length - 1; i++) {
    if (refPoints[i].t <= t && refPoints[i + 1].t >= t) {
      lo = i;
      break;
    }
  }
  if (lo < 0) return null;
  const a = refPoints[lo];
  const b = refPoints[lo + 1];
  if (a.x === null || a.y === null || b.x === null || b.y === null) return null;
  const dt = b.t - a.t;
  if (dt <= 1e-9) return { x: a.x, y: a.y };
  const alpha = (t - a.t) / dt;
  return {
    x: a.x + (b.x - a.x) * alpha,
    y: a.y + (b.y - a.y) * alpha,
  };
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
 * Align clone and reference trajectories at exact timestamp t (offset = 0, never auto-shifted)
 * and evaluate X, Y, 2D positional errors, valid trajectory coverage, and easing family match.
 */
export function evaluateTrajectoryAgainstReference(
  clonePoints: TrackPoint[],
  refPoints: TrackPoint[],
  overrides: Partial<TrajectoryThresholds> = {}
): ReferenceTrajectoryComparison {
  const th: TrajectoryThresholds = { ...DEFAULT_TRAJECTORY_THRESHOLDS, ...overrides };
  const sortedRef = [...refPoints].sort((a, b) => a.t - b.t);
  const sortedClone = [...clonePoints].sort((a, b) => a.t - b.t);

  const refMinT = sortedRef.length ? sortedRef[0].t - 0.5 : Infinity;
  const refMaxT = sortedRef.length ? sortedRef[sortedRef.length - 1].t + 0.5 : -Infinity;

  let expectedFrames = 0;
  let matchedFrames = 0;
  let missingCloneFrames = 0;
  let missingRefFrames = 0;

  const diffsX: number[] = [];
  const diffsY: number[] = [];
  const diffs2d: number[] = [];

  for (const cp of sortedClone) {
    if (cp.t < refMinT || cp.t > refMaxT) continue;
    expectedFrames++;
    if (cp.x === null || cp.y === null) {
      missingCloneFrames++;
      continue;
    }
    const rp = interpolateRefAt(sortedRef, cp.t);
    if (!rp) {
      missingRefFrames++;
      continue;
    }
    matchedFrames++;
    const dx = cp.x - rp.x;
    const dy = cp.y - rp.y;
    diffsX.push(dx);
    diffsY.push(dy);
    diffs2d.push(Math.hypot(dx, dy));
  }

  const validCoverage = expectedFrames > 0 ? +(matchedFrames / expectedFrames).toFixed(4) : 0;
  const passCoverage = expectedFrames > 0 && validCoverage >= th.minCoverage;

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
  const familyMatch = !th.requireEasingFamilyMatch || refFit.family === cloneFit.family;

  const failReasons: string[] = [];
  if (!passCoverage) {
    failReasons.push(`valid coverage ${(validCoverage * 100).toFixed(1)}% < ${(th.minCoverage * 100).toFixed(1)}% (matched ${matchedFrames}/${expectedFrames})`);
  }
  if (!xMetrics.pass) {
    failReasons.push(`X trajectory mismatch: mean=${xMetrics.meanAbsDiffPx}px (limit ${xMetrics.limits.meanAbsDiffPx}px), max=${xMetrics.maxAbsDiffPx}px (limit ${xMetrics.limits.maxAbsDiffPx}px), nRMSE=${xMetrics.normalizedRmse} (limit ${xMetrics.limits.normalizedRmse})`);
  }
  if (!yMetrics.pass) {
    failReasons.push(`Y trajectory mismatch: mean=${yMetrics.meanAbsDiffPx}px (limit ${yMetrics.limits.meanAbsDiffPx}px), max=${yMetrics.maxAbsDiffPx}px (limit ${yMetrics.limits.maxAbsDiffPx}px), nRMSE=${yMetrics.normalizedRmse} (limit ${yMetrics.limits.normalizedRmse})`);
  }
  if (!d2Metrics.pass) {
    failReasons.push(`2D trajectory mismatch: mean=${d2Metrics.meanAbsDiffPx}px (limit ${d2Metrics.limits.meanAbsDiffPx}px), max=${d2Metrics.maxAbsDiffPx}px (limit ${d2Metrics.limits.maxAbsDiffPx}px), nRMSE=${d2Metrics.normalizedRmse} (limit ${d2Metrics.limits.normalizedRmse})`);
  }
  if (!familyMatch) {
    failReasons.push(`easing family mismatch: ref=${refFit.family} (${refFit.easingName}) vs clone=${cloneFit.family} (${cloneFit.easingName})`);
  }

  return {
    alignedBy: "timestamp_ms_offset_0",
    thresholds: th,
    expectedFrames,
    matchedFrames,
    missingCloneFrames,
    missingRefFrames,
    validCoverage,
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
    passReferenceMatch: failReasons.length === 0,
    failReasons,
  };
}
