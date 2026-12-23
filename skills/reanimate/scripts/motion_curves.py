#!/usr/bin/env python3
"""
Motion curve analysis for Reanimate P4-3 (button press detection) and P4-4 (spring bounce &
non-monotonic curve fitting).
Operates exclusively on tracked observations and real timestamps (supports CFR & VFR).
"""

from __future__ import annotations

import math
from typing import Any, Optional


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
        pose = (o.get("local") if use_local and o.get("local") is not None else o.get("screen"))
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

    # Estimate baseline scale from early stable frames (first ~15% or first 5 frames)
    early_n = max(3, min(8, len(pts) // 6))
    early_scales = sorted(p[3] for p in pts[:early_n])
    baseline = early_scales[len(early_scales) // 2]

    # Locate global minimum scale
    min_idx = min(range(len(pts)), key=lambda i: pts[i][3])
    min_frame, min_src_ms, min_loc_ms, min_scale = pts[min_idx]
    press_depth = baseline - min_scale

    # Require meaningful downward scale depression (>= 5% drop) AND subsequent rebound/recovery
    # (filters out static buttons, constant-size highlights, and pure shrinking drift without release)
    post_scales = [p[3] for p in pts[min_idx:]]
    max_after = max(post_scales) if post_scales else min_scale
    rebound = max_after - min_scale

    if press_depth < 0.05 or rebound < press_depth * 0.45:
        return {
            "detected": False,
            "classification": "none",
            "reason": "no_press_and_release_depression_observed",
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

    # Identify trough / hold plateau: contiguous frames around min_idx within min_scale + tol
    plateau_tol = max(0.012, press_depth * 0.08)
    hold_lo = min_idx
    while hold_lo > 0 and pts[hold_lo - 1][3] <= min_scale + plateau_tol:
        hold_lo -= 1
    hold_hi = min_idx
    while hold_hi < len(pts) - 1 and pts[hold_hi + 1][3] <= min_scale + plateau_tol:
        hold_hi += 1

    # Find press start: walk backward from hold_lo until scale returns near baseline
    # Use a threshold of 8% of press depth (at least 0.008) so press onset is exact to <= 1 frame
    depart_thr = baseline - max(0.008, press_depth * 0.08)
    press_idx = hold_lo
    while press_idx > 0 and pts[press_idx][3] < depart_thr:
        press_idx -= 1
    # Verify monotonic descent check: if press_idx is still slightly below baseline, step back 1 if neighbor is at baseline
    if press_idx > 0 and pts[press_idx][3] < baseline - 0.005 and abs(pts[press_idx - 1][3] - baseline) < 0.005:
        press_idx -= 1

    # Refine release frame: last frame still on hold plateau before clear upward velocity
    # Check if next frame jumps significantly upward (> 8% of press depth)
    release_idx = hold_hi
    if release_idx < len(pts) - 1:
        # Walk slightly backward if hold_hi already started rising meaningfully relative to plateau median
        plateau_vals = sorted(pts[i][3] for i in range(hold_lo, hold_hi + 1))
        plateau_med = plateau_vals[len(plateau_vals) // 2]
        while release_idx > hold_lo and (pts[release_idx][3] - plateau_med) > max(0.008, press_depth * 0.06):
            release_idx -= 1

    # Find recovery: first frame after release_idx where scale crosses back to >= baseline - 0.01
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
