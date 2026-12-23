#!/usr/bin/env python3
"""
Motion curve analysis for Reanimate P4-3 (button press detection) and P4-4 (spring bounce &
non-monotonic curve fitting with monotonic vs damped-oscillator model comparison).
Operates strictly on tracked observations and real timestamps (supports CFR & VFR).
Never fabricates physical spring parameters when evidence is insufficient.
"""

from __future__ import annotations

import math
from typing import Any, Callable, Optional

import numpy as np  # type: ignore


MONOTONIC_EASINGS: list[tuple[str, str, Callable[[np.ndarray], np.ndarray]]] = [
    ("linear", "none", lambda u: u),
    ("easeInQuad", "power1.in", lambda u: u * u),
    ("easeInCubic", "power2.in", lambda u: u ** 3),
    ("easeOutQuad", "power1.out", lambda u: 1.0 - (1.0 - u) ** 2),
    ("easeOutCubic", "power2.out", lambda u: 1.0 - (1.0 - u) ** 3),
    ("easeOutQuart", "power3.out", lambda u: 1.0 - (1.0 - u) ** 4),
    ("easeOutExpo", "expo.out", lambda u: np.where(u >= 1.0, 1.0, 1.0 - np.power(2.0, -10.0 * u))),
    (
        "easeInOutQuad",
        "power1.inOut",
        lambda u: np.where(u < 0.5, 2.0 * u * u, 1.0 - ((-2.0 * u + 2.0) ** 2) / 2.0),
    ),
    (
        "easeInOutCubic",
        "power2.inOut",
        lambda u: np.where(u < 0.5, 4.0 * (u ** 3), 1.0 - ((-2.0 * u + 2.0) ** 3) / 2.0),
    ),
]


def analyze_button_press(
    observations: list[dict[str, Any]],
    fps: float = 30.0,
    use_local: bool = False,
) -> dict[str, Any]:
    """
    Detect visual button press/hold/release/recovery from valid tracked scale observations.
    Never claims physical interaction without interaction logs -> explicitly labels
    classification="visual_press_candidate" when detected.
    """
    pts: list[tuple[int, float, float, float]] = []  # (frame, sourceTimeMs, localTimeMs, scale)
    for o in observations:
        if o.get("status") != "tracked":
            continue
        val = o.get("validity") or {}
        if not val.get("scale", False):
            continue
        pose = o.get("local") if use_local and o.get("local") is not None else o.get("screen")
        if not pose or pose.get("scale") is None:
            continue
        sc = float(pose["scale"])
        if not math.isfinite(sc):
            continue
        pts.append((int(o["frame"]), float(o["sourceTimeMs"]), float(o["localTimeMs"]), sc))

    if len(pts) < 6:
        return {
            "detected": False,
            "classification": "none",
            "reason": "insufficient_tracked_scale_samples",
            "interactionLogPresent": False,
            "baselineScale": None,
            "minScale": None,
            "pressDepth": None,
            "pressStartFrame": None,
            "pressStartMs": None,
            "holdStartFrame": None,
            "holdStartMs": None,
            "minScaleFrame": None,
            "minScaleMs": None,
            "releaseFrame": None,
            "releaseMs": None,
            "recoveryFrame": None,
            "recoveryMs": None,
            "holdDurationMs": None,
        }

    early_n = max(3, min(8, len(pts) // 6))
    early_scales = sorted(p[3] for p in pts[:early_n])
    baseline = early_scales[len(early_scales) // 2]

    min_idx = min(range(len(pts)), key=lambda i: pts[i][3])
    min_frame, min_src_ms, min_loc_ms, min_scale = pts[min_idx]
    press_depth = baseline - min_scale

    # Reject single-frame spike outliers (e.g. 1-frame glare) by checking neighborhood support
    neighbor_vals = [pts[j][3] for j in range(max(0, min_idx - 1), min(len(pts), min_idx + 2)) if j != min_idx]
    has_temporal_support = bool(neighbor_vals) and min(neighbor_vals) < baseline - max(0.035, press_depth * 0.45)

    post_scales = [p[3] for p in pts[min_idx:]]
    max_after = max(post_scales) if post_scales else min_scale
    rebound = max_after - min_scale

    if press_depth < 0.05 or rebound < press_depth * 0.45 or not has_temporal_support:
        return {
            "detected": False,
            "classification": "none",
            "reason": "no_sustained_press_and_release_depression_observed",
            "interactionLogPresent": False,
            "baselineScale": round(baseline, 4),
            "minScale": round(min_scale, 4),
            "pressDepth": round(press_depth, 4),
            "pressStartFrame": None,
            "pressStartMs": None,
            "holdStartFrame": None,
            "holdStartMs": None,
            "minScaleFrame": min_frame,
            "minScaleMs": round(min_loc_ms, 3),
            "releaseFrame": None,
            "releaseMs": None,
            "recoveryFrame": None,
            "recoveryMs": None,
            "holdDurationMs": None,
        }

    plateau_tol = max(0.012, press_depth * 0.08)
    hold_lo = min_idx
    while hold_lo > 0 and pts[hold_lo - 1][3] <= min_scale + plateau_tol:
        hold_lo -= 1
    hold_hi = min_idx
    while hold_hi < len(pts) - 1 and pts[hold_hi + 1][3] <= min_scale + plateau_tol:
        hold_hi += 1

    depart_thr = baseline - max(0.008, press_depth * 0.08)
    press_idx = hold_lo
    while press_idx > 0 and pts[press_idx][3] < depart_thr:
        press_idx -= 1
    if press_idx > 0 and pts[press_idx][3] < baseline - 0.005 and abs(pts[press_idx - 1][3] - baseline) < 0.005:
        press_idx -= 1

    release_idx = hold_hi
    if release_idx < len(pts) - 1:
        plateau_vals = sorted(pts[i][3] for i in range(hold_lo, hold_hi + 1))
        plateau_med = plateau_vals[len(plateau_vals) // 2]
        while release_idx > hold_lo and (pts[release_idx][3] - plateau_med) > max(0.008, press_depth * 0.06):
            release_idx -= 1

    recovery_idx: Optional[int] = None
    for i in range(release_idx + 1, len(pts)):
        if pts[i][3] >= baseline - 0.01:
            recovery_idx = i
            break

    hold_dur_ms = round(pts[release_idx][2] - pts[hold_lo][2], 3)

    return {
        "detected": True,
        "classification": "visual_press_candidate",
        "reason": "visual_scale_depression_and_release_without_interaction_log",
        "interactionLogPresent": False,
        "baselineScale": round(baseline, 4),
        "minScale": round(min_scale, 4),
        "pressDepth": round(press_depth, 4),
        "pressStartFrame": pts[press_idx][0],
        "pressStartMs": round(pts[press_idx][2], 3),
        "pressStartSourceMs": round(pts[press_idx][1], 3),
        "holdStartFrame": pts[hold_lo][0],
        "holdStartMs": round(pts[hold_lo][2], 3),
        "minScaleFrame": min_frame,
        "minScaleMs": round(min_loc_ms, 3),
        "releaseFrame": pts[release_idx][0],
        "releaseMs": round(pts[release_idx][2], 3),
        "releaseSourceMs": round(pts[release_idx][1], 3),
        "recoveryFrame": pts[recovery_idx][0] if recovery_idx is not None else None,
        "recoveryMs": round(pts[recovery_idx][2], 3) if recovery_idx is not None else None,
        "holdDurationMs": hold_dur_ms,
    }


def _extract_extrema(
    frames: list[int],
    times_ms: list[float],
    values: list[float],
    steady: float,
    min_prominence: float = 0.012,
) -> list[dict[str, Any]]:
    """
    Extract verified local peaks and valleys with 3-point parabolic sub-frame refinement.
    Filters out 1-frame isolated spike glitches that lack neighborhood slope coherence.
    """
    n = len(values)
    if n < 3:
        return []
    extrema: list[dict[str, Any]] = []
    for i in range(1, n - 1):
        v_prev, v_cur, v_next = values[i - 1], values[i], values[i + 1]
        is_peak = v_cur >= v_prev and v_cur > v_next and (v_cur - steady) >= min_prominence
        is_valley = v_cur <= v_prev and v_cur < v_next and (steady - v_cur) >= min_prominence
        if not (is_peak or is_valley):
            continue

        # Check temporal continuity (not across a huge missing gap!)
        dt_l = times_ms[i] - times_ms[i - 1]
        dt_r = times_ms[i + 1] - times_ms[i]
        med_dt = float(np.median(np.diff(times_ms))) if n >= 3 else 33.33
        if dt_l > med_dt * 2.2 or dt_r > med_dt * 2.2:
            continue

        # Reject isolated 1-frame glare spike where BOTH neighbors sit right at steady state
        # while the single frame jumps sharply away and immediately drops back
        if is_peak:
            left_supp = v_prev - steady
            right_supp = v_next - steady
            if (v_cur - steady) > 0.04 and left_supp < (v_cur - steady) * 0.22 and right_supp < (v_cur - steady) * 0.22:
                continue
        else:
            left_supp = steady - v_prev
            right_supp = steady - v_next
            if (steady - v_cur) > 0.04 and left_supp < (steady - v_cur) * 0.22 and right_supp < (steady - v_cur) * 0.22:
                continue

        # Parabolic vertex refinement
        denom = v_prev - 2.0 * v_cur + v_next
        sub_idx = 0.0
        refined_val = v_cur
        if abs(denom) > 1e-9:
            sub_idx = max(-0.5, min(0.5, 0.5 * (v_prev - v_next) / denom))
            refined_val = v_cur - 0.25 * (v_prev - v_next) * sub_idx
        refined_ms = times_ms[i] + sub_idx * (dt_r if sub_idx >= 0 else dt_l)

        extrema.append(
            {
                "kind": "peak" if is_peak else "valley",
                "index": i,
                "frame": int(frames[i]),
                "tMs": round(float(times_ms[i]), 3),
                "refinedMs": round(float(refined_ms), 3),
                "value": round(float(v_cur), 5),
                "refinedValue": round(float(refined_val), 5),
                "amplitudeFromSteady": round(abs(float(v_cur) - steady), 5),
            }
        )
    return extrema


def _detect_settle_time(
    frames: list[int],
    times_ms: list[float],
    values: list[float],
    steady: float,
    tol: float = 0.02,
    min_sustained_frames: int = 5,
) -> dict[str, Any]:
    """
    Settle time is strictly defined as entering |v(t) - steady| <= tol and remaining inside
    continuously through the end of the clip for at least min_sustained_frames frames.
    """
    n = len(values)
    if n < min_sustained_frames:
        return {
            "settled": False,
            "settleFrame": None,
            "settleTimeMs": None,
            "tolerance": tol,
            "minSustainedFrames": min_sustained_frames,
            "reason": "not_observed",
        }
    for i in range(0, n - min_sustained_frames + 1):
        if all(abs(values[j] - steady) <= tol for j in range(i, n)):
            return {
                "settled": True,
                "settleFrame": int(frames[i]),
                "settleTimeMs": round(float(times_ms[i]), 3),
                "tolerance": tol,
                "minSustainedFrames": min_sustained_frames,
                "reason": "sustained_within_band_to_end",
            }
    return {
        "settled": False,
        "settleFrame": None,
        "settleTimeMs": None,
        "tolerance": tol,
        "minSustainedFrames": min_sustained_frames,
        "reason": "not_observed",
    }


def _fit_monotonic_segment(
    t_ms: np.ndarray,
    y: np.ndarray,
    start_val: float,
    end_val: float,
) -> dict[str, Any]:
    """Fit best monotonic easing from start_val -> end_val over real timestamps t_ms."""
    if len(t_ms) < 2 or abs(end_val - start_val) < 1e-6:
        return {
            "easingName": "static",
            "gsapEase": "none",
            "startMs": round(float(t_ms[0]), 3) if len(t_ms) else 0.0,
            "durationMs": 0.0,
            "rmse": 0.0,
        }
    t0 = float(t_ms[0])
    span = max(1.0, float(t_ms[-1] - t0))
    best_rmse = float("inf")
    best_name = "linear"
    best_gsap = "none"
    best_dur = span

    # Search candidate durations (easing may finish before clip end)
    dur_candidates = np.unique(
        np.clip(
            np.concatenate([
                np.linspace(max(30.0, span * 0.08), span, 28),
                np.array([span]),
            ]),
            30.0,
            span * 1.2,
        )
    )
    for name, gsap_name, fn in MONOTONIC_EASINGS:
        for dur in dur_candidates:
            u = np.clip((t_ms - t0) / float(dur), 0.0, 1.0)
            pred = start_val + (end_val - start_val) * fn(u)
            rmse = float(np.sqrt(np.mean((pred - y) ** 2)))
            if rmse < best_rmse:
                best_rmse = rmse
                best_name = name
                best_gsap = gsap_name
                best_dur = float(dur)

    # Fine duration search around optimum
    lo = max(20.0, best_dur - span * 0.06)
    hi = min(span * 1.25, best_dur + span * 0.06)
    fn_best = next(fn for n, _, fn in MONOTONIC_EASINGS if n == best_name)
    for dur in np.linspace(lo, hi, 21):
        u = np.clip((t_ms - t0) / float(dur), 0.0, 1.0)
        pred = start_val + (end_val - start_val) * fn_best(u)
        rmse = float(np.sqrt(np.mean((pred - y) ** 2)))
        if rmse < best_rmse:
            best_rmse = rmse
            best_dur = float(dur)

    return {
        "easingName": best_name,
        "gsapEase": best_gsap,
        "startMs": round(t0, 3),
        "durationMs": round(best_dur, 3),
        "rmse": round(best_rmse, 5),
    }


def _solve_damped_spring_ab(
    dt_s: np.ndarray,
    y_rel: np.ndarray,
    alpha: float,
    omega_d: float,
    anchor_a: Optional[float] = None,
) -> tuple[float, float, float]:
    """Closed-form linear least squares for (A, B) in e^(-alpha*t)*(A*cos(w*t) + B*sin(w*t)).
    When anchor_a is provided (measured displacement at release dt=0), softly anchors A to anchor_a
    to prevent (A, alpha) collinearity from over-estimating damping rate alpha."""
    env = np.exp(-alpha * dt_s)
    phi1 = env * np.cos(omega_d * dt_s)
    phi2 = env * np.sin(omega_d * dt_s)
    # 2x2 normal equations with optional continuity anchor on A at dt=0
    anchor_w = 25.0 if anchor_a is not None else 0.0
    h11 = float(np.dot(phi1, phi1)) + anchor_w + 1e-10
    h12 = float(np.dot(phi1, phi2))
    h22 = float(np.dot(phi2, phi2)) + 1e-10
    g1 = float(np.dot(phi1, y_rel)) + (anchor_w * float(anchor_a) if anchor_a is not None else 0.0)
    g2 = float(np.dot(phi2, y_rel))
    det = h11 * h22 - h12 * h12
    if abs(det) < 1e-12:
        return 0.0, 0.0, float("inf")
    A = (h22 * g1 - h12 * g2) / det
    B = (h11 * g2 - h12 * g1) / det
    pred = A * phi1 + B * phi2
    rmse = float(np.sqrt(np.mean((pred - y_rel) ** 2)))
    return A, B, rmse


def _fit_damped_spring(
    t_ms: np.ndarray,
    y: np.ndarray,
    steady: float,
    release_ms: float,
    anchor_a: Optional[float] = None,
) -> dict[str, Any]:
    """
    Global coarse-to-fine fit of y(t) = steady + exp(-alpha*dt)*(A*cos(wd*dt) + B*sin(wd*dt))
    over real timestamps t_ms >= release_ms (dt in seconds).
    """
    dt_s = np.maximum(0.0, (t_ms - release_ms) / 1000.0)
    y_rel = y - steady
    eff_anchor = float(y_rel[0]) if anchor_a is None and len(y_rel) > 0 else anchor_a
    anchor_w = 25.0 if eff_anchor is not None else 0.0

    best = (float("inf"), 3.0, 12.0, 0.0, 0.0)  # (rmse, alpha, wd, A, B)

    # Coarse 2D grid over damping rate alpha (0.3..18) and angular frequency wd (3..45 rad/s)
    alphas = np.geomspace(0.3, 18.0, 22)
    omegas = np.linspace(3.0, 45.0, 43)
    for alpha in alphas:
        env = np.exp(-float(alpha) * dt_s)
        for wd in omegas:
            phi1 = env * np.cos(float(wd) * dt_s)
            phi2 = env * np.sin(float(wd) * dt_s)
            h11 = float(np.dot(phi1, phi1)) + anchor_w + 1e-10
            h12 = float(np.dot(phi1, phi2))
            h22 = float(np.dot(phi2, phi2)) + 1e-10
            g1 = float(np.dot(phi1, y_rel)) + (anchor_w * float(eff_anchor) if eff_anchor is not None else 0.0)
            g2 = float(np.dot(phi2, y_rel))
            det = h11 * h22 - h12 * h12
            if abs(det) < 1e-12:
                continue
            A = (h22 * g1 - h12 * g2) / det
            B = (h11 * g2 - h12 * g1) / det
            pred = A * phi1 + B * phi2
            rmse = float(np.sqrt(np.mean((pred - y_rel) ** 2)))
            if rmse < best[0]:
                best = (rmse, float(alpha), float(wd), A, B)

    # Coordinate refinement (multi-step zoom around global coarse optimum)
    rmse, alpha, wd, A, B = best
    step_a = max(0.25, alpha * 0.25)
    step_w = 1.0
    for _ in range(18):
        improved = False
        for da in (-step_a, 0.0, step_a):
            for dw in (-step_w, 0.0, step_w):
                if da == 0.0 and dw == 0.0:
                    continue
                na = max(0.05, min(30.0, alpha + da))
                nw = max(1.0, min(80.0, wd + dw))
                cA, cB, c_rmse = _solve_damped_spring_ab(dt_s, y_rel, na, nw, anchor_a=eff_anchor)
                if c_rmse < rmse - 1e-7:
                    rmse, alpha, wd, A, B = c_rmse, na, nw, cA, cB
                    improved = True
        if not improved:
            step_a *= 0.5
            step_w *= 0.5
            if step_a < 1e-3 and step_w < 1e-3:
                break

    omega_n = math.hypot(alpha, wd)
    zeta = alpha / max(1e-9, omega_n)
    return {
        "steadyValue": round(steady, 5),
        "releaseTimeMs": round(release_ms, 3),
        "dampingRateAlpha": round(alpha, 5),
        "dampedAngularFreqRadS": round(wd, 5),
        "naturalAngularFreqRadS": round(omega_n, 5),
        "dampingRatioZeta": round(zeta, 5),
        "frequencyHz": round(wd / (2.0 * math.pi), 5),
        "coeffA": round(A, 5),
        "coeffB": round(B, 5),
        "rmse": round(rmse, 5),
    }


def eval_spring_value(params: dict[str, Any], t_ms: float) -> float:
    dt_s = max(0.0, (t_ms - float(params["releaseTimeMs"])) / 1000.0)
    alpha = float(params["dampingRateAlpha"])
    wd = float(params["dampedAngularFreqRadS"])
    A = float(params["coeffA"])
    B = float(params["coeffB"])
    steady = float(params["steadyValue"])
    return steady + math.exp(-alpha * dt_s) * (A * math.cos(wd * dt_s) + B * math.sin(wd * dt_s))


def fit_scalar_curve_with_spring(
    frames: list[int],
    times_ms: list[float],
    values: list[float],
    all_timeline_frames: list[tuple[int, float]],
    press_info: Optional[dict[str, Any]] = None,
    steady_hint: Optional[float] = None,
) -> dict[str, Any]:
    """
    Analyze a 1D tracked scalar series (e.g. scale, x, y, angleDeg) over real timestamps:
      - Detect static vs monotonic vs damped-spring vs piecewise-keyframe fallback
      - Compare monotonic model vs damped-spring model with explicit RMSEs & selection reason
      - Extract extrema, overshoot, decay ratio, and settle time
      - Never force physical spring parameters when evidence is insufficient (e.g. brief glare,
        missing peak, no overshoot, or too few observations)
    """
    n = len(values)
    if n < 4:
        return {
            "modelChoice": "insufficient_data",
            "selectionReason": "fewer_than_4_tracked_samples",
            "confidence": 0.0,
            "steadyValue": steady_hint,
            "monotonicModel": None,
            "springModel": None,
            "physicalParams": None,
            "extrema": [],
            "overshoot": 0.0,
            "decayRatio": None,
            "settle": _detect_settle_time([], [], [], steady_hint if steady_hint is not None else 0.0),
            "piecewiseKeyframes": [],
            "sampled": [],
        }

    v_arr = np.array(values, dtype=np.float64)
    t_arr = np.array(times_ms, dtype=np.float64)
    v_range = float(np.max(v_arr) - np.min(v_arr))
    if v_range < 1e-3:
        const_val = float(np.median(v_arr))
        return {
            "modelChoice": "static",
            "selectionReason": "negligible_variation",
            "confidence": 1.0,
            "steadyValue": round(const_val, 5),
            "monotonicModel": {"easingName": "static", "gsapEase": "none", "rmse": 0.0},
            "springModel": None,
            "physicalParams": None,
            "extrema": [],
            "overshoot": 0.0,
            "decayRatio": None,
            "settle": _detect_settle_time(frames, times_ms, values, const_val),
            "piecewiseKeyframes": [
                {"tMs": round(times_ms[0], 3), "value": round(const_val, 5), "ease": "none"},
                {"tMs": round(times_ms[-1], 3), "value": round(const_val, 5), "ease": "none"},
            ],
            "sampled": [{"frame": f, "tMs": round(tm, 3), "value": round(const_val, 5)} for f, tm in all_timeline_frames],
        }

    # Determine steady target value and release point (from press analysis if present, else full series)
    has_press = bool(press_info and press_info.get("detected"))
    if has_press:
        steady = float(steady_hint if steady_hint is not None else (press_info.get("baselineScale") or 1.0))
        rel_frame = int(press_info["releaseFrame"])
        rel_idx = next((i for i, f in enumerate(frames) if f >= rel_frame), 0)
        rel_ms = float(times_ms[rel_idx])
    else:
        tail_k = max(3, min(8, n // 5))
        steady = float(steady_hint if steady_hint is not None else np.median(v_arr[-tail_k:]))
        # Check if curve starts at a displaced value and returns toward steady
        rel_idx = 0
        rel_ms = float(times_ms[0])

    post_frames = frames[rel_idx:]
    post_times = times_ms[rel_idx:]
    post_vals = values[rel_idx:]
    post_t_arr = np.array(post_times, dtype=np.float64)
    post_v_arr = np.array(post_vals, dtype=np.float64)

    # Fit monotonic model on post-release (or whole active) segment
    start_val = float(post_vals[0])
    end_val = float(steady if has_press else post_vals[-1])
    # Refine active window for general non-press monotonic motions (like turn x/scale/angle)
    if not has_press:
        eps = max(v_range * 0.01, 1e-3)
        start_v0 = float(values[0])
        end_v0 = float(values[-1])
        first_chg = next((i for i in range(1, n) if abs(values[i] - start_v0) > eps), 1)
        last_chg = n - 1
        for i in range(n - 2, -1, -1):
            if abs(values[i] - end_v0) > eps:
                last_chg = min(n - 1, i + 1)
                break
        seg_s = max(0, first_chg - 1)
        seg_e = max(seg_s + 1, last_chg)
        mono = _fit_monotonic_segment(t_arr[seg_s : seg_e + 1], v_arr[seg_s : seg_e + 1], start_v0, end_v0)
        mono["activeStartMs"] = round(float(times_ms[seg_s]), 3)
        mono["activeEndMs"] = round(float(times_ms[seg_e]), 3)
        mono["fromValue"] = round(start_v0, 5)
        mono["toValue"] = round(end_v0, 5)
    else:
        mono = _fit_monotonic_segment(post_t_arr, post_v_arr, start_val, steady)
        mono["activeStartMs"] = round(rel_ms, 3)
        mono["activeEndMs"] = round(rel_ms + float(mono["durationMs"]), 3)
        mono["fromValue"] = round(start_val, 5)
        mono["toValue"] = round(steady, 5)

    # Extract post-release extrema & settle time
    min_prom = max(0.012, v_range * 0.04)
    extrema = _extract_extrema(post_frames, post_times, post_vals, steady, min_prominence=min_prom)
    settle = _detect_settle_time(post_frames, post_times, post_vals, steady, tol=0.02, min_sustained_frames=5)

    # Check direction of initial return to measure genuine overshoot (crossing steady to opposite side!)
    init_sign = 1.0 if (start_val - steady) >= 0 else -1.0
    opposite_extrema = [
        e for e in extrema if (e["kind"] == "peak" and init_sign < 0) or (e["kind"] == "valley" and init_sign > 0)
    ]
    same_extrema = [
        e for e in extrema if (e["kind"] == "valley" and init_sign < 0) or (e["kind"] == "peak" and init_sign > 0)
    ]
    first_overshoot = opposite_extrema[0] if opposite_extrema else None
    first_reverse = next((e for e in same_extrema if first_overshoot and e["index"] > first_overshoot["index"]), None)

    overshoot_amp = float(first_overshoot["amplitudeFromSteady"]) if first_overshoot else 0.0
    decay_ratio = (
        round(float(first_reverse["amplitudeFromSteady"]) / max(1e-6, overshoot_amp), 4)
        if first_overshoot and first_reverse
        else None
    )

    # Check if there is a large observation gap right in the critical early post-release window (missing peak!)
    med_dt = float(np.median(np.diff(times_ms))) if n >= 3 else 33.33
    early_window_end = rel_ms + 700.0
    max_early_gap_ms = 0.0
    for i in range(1, len(post_times)):
        if post_times[i - 1] <= early_window_end:
            max_early_gap_ms = max(max_early_gap_ms, post_times[i] - post_times[i - 1])
    missing_peak_gap = max_early_gap_ms > max(90.0, med_dt * 3.0)

    # Fit damped spring model when we have enough post-release points and non-trivial initial displacement
    spring_fit: Optional[dict[str, Any]] = None
    if len(post_times) >= 8 and abs(start_val - steady) >= 0.04:
        spring_fit = _fit_damped_spring(post_t_arr, post_v_arr, steady, rel_ms)

    # Honest model selection: damped-spring vs monotonic vs piecewise-keyframe-fallback
    mono_rmse = float(mono["rmse"])
    spring_rmse = float(spring_fit["rmse"]) if spring_fit is not None else float("inf")

    if (
        spring_fit is not None
        and not missing_peak_gap
        and first_overshoot is not None
        and overshoot_amp >= 0.02
        and spring_rmse <= max(0.025, v_range * 0.06)
        and spring_rmse < mono_rmse * 0.65
    ):
        model_choice = "damped-spring"
        selection_reason = (
            f"damped_spring_preferred (overshoot={overshoot_amp:.4f}, springRmse={spring_rmse:.5f} < monotonicRmse={mono_rmse:.5f})"
        )
        physical_params = spring_fit
        conf = round(max(0.0, min(1.0, 1.0 - spring_rmse / max(0.05, v_range))), 4)
    elif overshoot_amp < 0.02 and not missing_peak_gap and mono_rmse <= max(0.03, v_range * 0.06):
        model_choice = "monotonic"
        selection_reason = f"no_overshoot_monotonic_preferred (monotonicRmse={mono_rmse:.5f})"
        physical_params = None
        conf = round(max(0.0, min(1.0, 1.0 - mono_rmse / max(0.05, v_range))), 4)
    else:
        model_choice = "piecewise-keyframe-fallback"
        if missing_peak_gap:
            selection_reason = f"insufficient_evidence_missing_peak_gap ({max_early_gap_ms:.1f}ms gap); physical_params omitted"
        elif overshoot_amp >= 0.02 and spring_rmse >= mono_rmse * 0.65:
            selection_reason = f"low_spring_fit_confidence (springRmse={spring_rmse:.5f}, monoRmse={mono_rmse:.5f}); physical_params omitted"
        else:
            selection_reason = f"non_parametric_piecewise_fallback (monoRmse={mono_rmse:.5f})"
        physical_params = None
        conf = round(max(0.1, min(0.75, 1.0 - min(mono_rmse, spring_rmse) / max(0.05, v_range))), 4)

    # Build piecewise keyframes (always available for editing/fallback)
    keyframes: list[dict[str, Any]] = []
    if has_press:
        ps_ms = float(press_info["pressStartMs"])
        hs_ms = float(press_info["holdStartMs"])
        min_sc = float(press_info["minScale"])
        keyframes.append({"tMs": round(times_ms[0], 3), "value": round(steady, 5), "ease": "none", "tag": "rest_start"})
        if ps_ms > times_ms[0] + 1.0:
            keyframes.append({"tMs": round(ps_ms, 3), "value": round(steady, 5), "ease": "none", "tag": "press_start"})
        keyframes.append({"tMs": round(hs_ms, 3), "value": round(min_sc, 5), "ease": "none", "tag": "hold_start"})
        if rel_ms > hs_ms + 1.0:
            keyframes.append({"tMs": round(rel_ms, 3), "value": round(min_sc, 5), "ease": "none", "tag": "release"})
        for ex in extrema[:4]:
            keyframes.append({"tMs": ex["tMs"], "value": ex["value"], "ease": "sine.inOut", "tag": ex["kind"]})
        if settle["settled"] and settle["settleTimeMs"] is not None:
            keyframes.append({"tMs": settle["settleTimeMs"], "value": round(steady, 5), "ease": "power1.out", "tag": "settled"})
        if times_ms[-1] > keyframes[-1]["tMs"] + 1.0:
            keyframes.append({"tMs": round(times_ms[-1], 3), "value": round(steady, 5), "ease": "none", "tag": "end"})
    else:
        keyframes.append({"tMs": round(times_ms[0], 3), "value": round(values[0], 5), "ease": "none", "tag": "start"})
        if mono["activeStartMs"] > times_ms[0] + 1.0:
            keyframes.append({"tMs": mono["activeStartMs"], "value": round(values[0], 5), "ease": "none", "tag": "motion_start"})
        keyframes.append({"tMs": mono["activeEndMs"], "value": round(values[-1], 5), "ease": mono["gsapEase"], "tag": "motion_end"})
        if times_ms[-1] > mono["activeEndMs"] + 1.0:
            keyframes.append({"tMs": round(times_ms[-1], 3), "value": round(values[-1], 5), "ease": "none", "tag": "end"})

    # Sample the selected fitted model across the timeline for independent verification!
    sampled: list[dict[str, Any]] = []
    if has_press:
        ps_ms = float(press_info["pressStartMs"])
        hs_ms = float(press_info["holdStartMs"])
        min_sc = float(press_info["minScale"])
        fn_mono = next((fn for name, _, fn in MONOTONIC_EASINGS if name == mono["easingName"]), lambda u: u)
        mono_dur = max(1.0, float(mono["durationMs"]))
        for f_i, tm in all_timeline_frames:
            if tm <= ps_ms:
                val = steady
            elif tm < hs_ms:
                u = (tm - ps_ms) / max(1.0, hs_ms - ps_ms)
                val = steady + (min_sc - steady) * u
            elif tm <= rel_ms:
                val = min_sc
            elif model_choice == "damped-spring" and physical_params is not None:
                val = eval_spring_value(physical_params, tm)
            elif model_choice == "monotonic":
                u = max(0.0, min(1.0, (tm - rel_ms) / mono_dur))
                val = min_sc + (steady - min_sc) * float(fn_mono(np.array([u]))[0])
            else:
                # Piecewise linear/cosine interpolation over tracked samples
                val = float(np.interp(tm, t_arr, v_arr))
            sampled.append({"frame": int(f_i), "tMs": round(float(tm), 3), "value": round(float(val), 5)})
    else:
        fn_mono = next((fn for name, _, fn in MONOTONIC_EASINGS if name == mono["easingName"]), lambda u: u)
        s_ms = float(mono["activeStartMs"])
        dur = max(1.0, float(mono["durationMs"]))
        v0, v1 = float(mono["fromValue"]), float(mono["toValue"])
        for f_i, tm in all_timeline_frames:
            if model_choice == "monotonic":
                if tm <= s_ms:
                    val = v0
                elif tm >= s_ms + dur:
                    val = v1
                else:
                    u = (tm - s_ms) / dur
                    val = v0 + (v1 - v0) * float(fn_mono(np.array([u]))[0])
            else:
                val = float(np.interp(tm, t_arr, v_arr))
            sampled.append({"frame": int(f_i), "tMs": round(float(tm), 3), "value": round(float(val), 5)})

    return {
        "modelChoice": model_choice,
        "selectionReason": selection_reason,
        "confidence": conf,
        "steadyValue": round(steady, 5),
        "monotonicModel": mono,
        "springModel": spring_fit,
        "physicalParams": physical_params,
        "extrema": extrema,
        "overshootPeak": first_overshoot,
        "reverseValley": first_reverse,
        "overshoot": round(overshoot_amp, 5),
        "decayRatio": decay_ratio,
        "settle": settle,
        "piecewiseKeyframes": keyframes,
        "sampled": sampled,
    }


def fit_target_curves(
    observations: list[dict[str, Any]],
    press_info: Optional[dict[str, Any]],
    use_local: bool = False,
) -> dict[str, Any]:
    """Fit x, y, scale, and angleDeg curves over active-shot tracked observations."""
    in_shot = [o for o in observations if o.get("status") != "shot_outside"]
    timeline = [(int(o["frame"]), float(o["localTimeMs"])) for o in in_shot]

    def _collect(prop: str, valid_key: str) -> tuple[list[int], list[float], list[float]]:
        fs: list[int] = []
        ts: list[float] = []
        vs: list[float] = []
        for o in in_shot:
            if o.get("status") != "tracked":
                continue
            if not (o.get("validity") or {}).get(valid_key, False):
                continue
            pose = o.get("local") if use_local and o.get("local") is not None else o.get("screen")
            if not pose or pose.get(prop) is None:
                continue
            val = float(pose[prop])
            if not math.isfinite(val):
                continue
            fs.append(int(o["frame"]))
            ts.append(float(o["localTimeMs"]))
            vs.append(val)
        return fs, ts, vs

    fx, tx, vx = _collect("x", "position")
    fy, ty, vy = _collect("y", "position")
    fs, ts, vs = _collect("scale", "scale")
    fa, ta, va = _collect("angleDeg", "angle")

    return {
        "coordinateBasis": "local" if use_local else "screen",
        "x": fit_scalar_curve_with_spring(fx, tx, vx, timeline, press_info=None, steady_hint=None),
        "y": fit_scalar_curve_with_spring(fy, ty, vy, timeline, press_info=None, steady_hint=None),
        "scale": fit_scalar_curve_with_spring(
            fs,
            ts,
            vs,
            timeline,
            press_info=press_info,
            steady_hint=1.0 if (press_info and press_info.get("detected")) else None,
        ),
        "angleDeg": fit_scalar_curve_with_spring(fa, ta, va, timeline, press_info=None, steady_hint=None)
        if len(va) >= 4
        else {
            "modelChoice": "unobservable",
            "selectionReason": "orientation_unobservable_or_insufficient_samples",
            "confidence": 0.0,
            "physicalParams": None,
            "sampled": [],
        },
    }
