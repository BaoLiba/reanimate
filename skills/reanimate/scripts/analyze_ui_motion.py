#!/usr/bin/env python3
"""
P4-2 Specialized UI Progress Bar & Scanner Sweep Motion Analyzer for BaoLiba Reanimate.

Supports:
  - Horizontal & vertical progress bars (left-to-right, right-to-left, top-to-bottom, bottom-to-top)
  - Health bars (growing, draining/decreasing, and fluctuating multi-segment motion)
  - Scanner bands, glowing sweeps, and mask reveals (monotonic or bidirectional ping-pong)

Uses general pixel-signal analysis (background-difference projection, adaptive color/chroma/luma
segmentation, 1D band-pass spatial peak + edge localization) with ZERO hardcoded clip parameters.
Integrates P4-1 shot boundary detection to avoid cross-cut corruption while reporting full-video
and active-shot context honestly.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
from pathlib import Path
from typing import Any, Callable, Optional

for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(encoding="utf-8", errors="strict")
        except Exception:
            pass

try:
    import cv2  # type: ignore
    import numpy as np  # type: ignore
except ImportError as exc:
    sys.stderr.write(
        json.dumps(
            {
                "error": "optional_dependency_missing",
                "dependency": "opencv-python / numpy",
                "detail": str(exc),
                "hint": "Install optional tracking deps: python -m pip install opencv-python-headless numpy",
            },
            ensure_ascii=False,
        )
        + "\n"
    )
    sys.exit(2)


EASING_CANDIDATES: list[tuple[str, str, str, Callable[[float], float]]] = [
    ("linear", "none", "linear", lambda u: u),
    ("easeInQuad", "power1.in", "ease-in", lambda u: u * u),
    ("easeInCubic", "power2.in", "ease-in", lambda u: u * u * u),
    ("easeOutQuad", "power1.out", "ease-out", lambda u: 1.0 - (1.0 - u) ** 2),
    ("easeOutCubic", "power2.out", "ease-out", lambda u: 1.0 - (1.0 - u) ** 3),
    ("easeOutExpo", "expo.out", "ease-out", lambda u: 1.0 if u >= 1.0 else 1.0 - (2.0 ** (-10.0 * u))),
    ("easeInOutSine", "sine.inOut", "ease-in-out", lambda u: 0.5 - 0.5 * math.cos(math.pi * u)),
    (
        "easeInOutQuad",
        "power1.inOut",
        "ease-in-out",
        lambda u: 2.0 * u * u if u < 0.5 else 1.0 - ((-2.0 * u + 2.0) ** 2) / 2.0,
    ),
    (
        "easeInOutCubic",
        "power2.inOut",
        "ease-in-out",
        lambda u: 4.0 * (u ** 3) if u < 0.5 else 1.0 - ((-2.0 * u + 2.0) ** 3) / 2.0,
    ),
    (
        "easeOutBack",
        "back.out(1.7)",
        "spring-back",
        lambda u: 1.0 + 2.70158 * ((u - 1.0) ** 3) + 1.70158 * ((u - 1.0) ** 2),
    ),
]


def parse_rect(raw: str, name: str) -> tuple[int, int, int, int]:
    parts = [p.strip() for p in raw.split(",")]
    if len(parts) != 4:
        raise ValueError(f"{name} must be x,y,w,h (got {raw!r})")
    x, y, w, h = (int(round(float(p))) for p in parts)
    if w <= 0 or h <= 0:
        raise ValueError(f"{name} width and height must be positive (got {w}x{h})")
    return x, y, w, h


def _trimmed_axis_profile(roi_bgr: Any, axis: str, strip_mode: str) -> tuple[Any, Any, Any]:
    """
    Collapse the perpendicular axis into 1D profiles of length L (rw for axis='x', rh for axis='y').
    Returns (bgr_1d [L,3], luma_1d [L], chroma_1d [L]) as float32.
    """
    h, w = roi_bgr.shape[:2]
    arr = roi_bgr.astype(np.float32)
    # Orient so axis 0 is the perpendicular dimension and axis 1 is the motion axis L
    if axis == "y":
        arr = np.transpose(arr, (1, 0, 2))  # shape (w, h, 3) -> perp=w, L=h

    perp_n = arr.shape[0]
    if strip_mode == "center":
        # Central 50% strip avoids outer decorative borders of progress bars
        p0 = int(round(perp_n * 0.25))
        p1 = max(p0 + 1, int(round(perp_n * 0.75)))
        sub = arr[p0:p1]
        bgr_1d = np.mean(sub, axis=0)
    else:
        # Scanner sweep: trimmed median/mean across perpendicular axis ignores localized static bright objects
        if perp_n >= 8:
            # Sort along perpendicular axis and average middle 50% (Q1..Q3) for smooth outlier rejection
            sorted_arr = np.sort(arr, axis=0)
            q1 = perp_n // 4
            q3 = max(q1 + 1, (3 * perp_n) // 4)
            bgr_1d = np.mean(sorted_arr[q1:q3], axis=0)
        else:
            bgr_1d = np.median(arr, axis=0)

    b, g, r = bgr_1d[:, 0], bgr_1d[:, 1], bgr_1d[:, 2]
    luma_1d = 0.114 * b + 0.587 * g + 0.299 * r
    chroma_1d = np.maximum(np.maximum(r, g), b) - np.minimum(np.minimum(r, g), b)
    return bgr_1d, luma_1d, chroma_1d


def _smooth_1d(arr: Any, k: int = 3) -> Any:
    if k <= 1 or len(arr) < k:
        return arr.copy()
    kernel = np.ones(k, dtype=np.float32) / float(k)
    return np.convolve(np.pad(arr, (k // 2, k - 1 - k // 2), mode="edge"), kernel, mode="valid")


def _detect_progress_bar_series(
    bgr_seq: Any,  # [T, L, 3]
    luma_seq: Any,  # [T, L]
    chroma_seq: Any,  # [T, L]
    origin_px: float,
    anchor_hint: str = "auto",
) -> dict[str, Any]:
    """
    Detect leading edge (front position in px & progress %) for a horizontal/vertical progress or health bar.
    Works for growing, draining (health bar), reversed, and fluctuating bars without hardcoded colors.
    """
    t_len, l_len = luma_seq.shape
    if t_len < 2 or l_len < 4:
        return {"ok": False, "error": "insufficient frames or ROI length for progress-bar analysis"}

    # Combine BGR + chroma into a 4-channel feature per (t, p)
    feat = np.concatenate([bgr_seq, chroma_seq[:, :, None]], axis=2)  # [T, L, 4]
    p_low = np.percentile(feat, 5, axis=0)  # [L, 4]
    p_high = np.percentile(feat, 95, axis=0)  # [L, 4]
    span_vec = p_high - p_low  # [L, 4]
    span_norm = np.linalg.norm(span_vec, axis=1)  # [L]
    max_delta = float(np.max(span_norm))
    if max_delta < 12.0:
        return {"ok": False, "error": f"bar region shows insufficient temporal contrast (maxDelta={max_delta:.2f})"}

    # Identify active interior bins along the bar axis (excluding static end caps / borders)
    active_thresh = max(12.0, 0.30 * max_delta)
    active_bins = np.where(span_norm >= active_thresh)[0]
    if len(active_bins) < 3:
        active_bins = np.arange(l_len)

    # Keep the largest contiguous active run (ignoring isolated border text or corner sparkles)
    splits = np.where(np.diff(active_bins) > max(3, int(l_len * 0.02)))[0] + 1
    runs = np.split(active_bins, splits)
    best_run = max(runs, key=len)
    span_start = int(best_run[0])
    span_end = int(best_run[-1])
    span_len = max(1, span_end - span_start)

    # Determine polarities (which extreme state is 'filled' vs 'empty'):
    # Project each frame's active bins onto the dominant color-change direction across the bar.
    sub_feat = feat[:, span_start : span_end + 1, :]  # [T, S, 4]
    # Use global color direction across active span so every bin shares consistent sign!
    mean_low_rgb = np.median(p_low[span_start : span_end + 1], axis=0)
    mean_high_rgb = np.median(p_high[span_start : span_end + 1], axis=0)
    global_dir = mean_high_rgb - mean_low_rgb
    g_norm = float(np.linalg.norm(global_dir))
    if g_norm < 1e-3:
        # Fallback to per-bin unsigned distance from frame-min baseline
        proj = np.linalg.norm(sub_feat - p_low[span_start : span_end + 1][None, :, :], axis=2)
    else:
        u_dir = global_dir / g_norm
        proj = np.tensordot(sub_feat - mean_low_rgb[None, None, :], u_dir, axes=([2], [0]))  # [T, S]

    # Normalize projection globally to [0, 1] using 2nd and 98th percentile across all (t, s)
    q_lo = float(np.percentile(proj, 2))
    q_hi = float(np.percentile(proj, 98))
    if q_hi - q_lo < 1e-3:
        return {"ok": False, "error": "degenerate bar projection"}
    occ = np.clip((proj - q_lo) / (q_hi - q_lo), 0.0, 1.0)  # [T, S]

    # Decide fill polarity and anchor end ('start' vs 'end'):
    # For a standard bar anchored at one end, the anchored end stays consistently filled (higher occupancy
    # than the far end) across partial frames! Check both polarities (occ vs 1-occ) for clean step-edge score.
    def eval_config(occ_mat: Any, from_start: bool) -> tuple[float, list[float], list[float]]:
        s_n = occ_mat.shape[1]
        fronts: list[float] = []
        confs: list[float] = []
        step_errors: list[float] = []
        for t in range(t_len):
            row = _smooth_1d(occ_mat[t], k=min(5, max(1, s_n // 40 * 2 + 1)))
            if not from_start:
                row = row[::-1]
            # Find best step-function boundary b in [0..s_n] minimizing SSE to [1..1, 0..0]
            # Prefix sums allow exact O(S) optimal step-edge localization!
            csum = np.concatenate([[0.0], np.cumsum(row)])
            total_sum = float(csum[-1])
            idx_arr = np.arange(s_n + 1, dtype=np.float32)
            # Cost(b) = sum_{i<b} (1 - row[i])^2 + sum_{i>=b} row[i]^2
            #         = const + b - 2 * csum[b]
            score_b = 2.0 * csum - idx_arr  # maximize this!
            best_b = int(np.argmax(score_b))

            # Subpixel refinement around best_b using linear crossing of 0.5
            sub_b = float(best_b)
            if 0 < best_b < s_n:
                v_l = float(row[best_b - 1])
                v_r = float(row[best_b])
                if v_l > v_r + 0.05:
                    frac = max(0.0, min(1.0, (v_l - 0.5) / (v_l - v_r)))
                    sub_b = (best_b - 1) + frac
            sub_b = max(0.0, min(float(s_n - 1), sub_b))

            # Step fit R^2 / cleanliness as confidence
            left_err = float(np.sum((1.0 - row[:best_b]) ** 2)) if best_b > 0 else 0.0
            right_err = float(np.sum(row[best_b:] ** 2)) if best_b < s_n else 0.0
            mse = (left_err + right_err) / float(s_n)
            step_errors.append(mse)
            conf = max(0.0, min(1.0, 1.0 - mse * 3.0))

            pos_in_span = sub_b if from_start else (float(s_n - 1) - sub_b)
            fronts.append(pos_in_span)
            confs.append(conf)
        return float(np.mean(step_errors)), fronts, confs

    candidates = []
    if anchor_hint in ("auto", "start"):
        candidates.append(("start", False, *eval_config(occ, True)))
        candidates.append(("start", True, *eval_config(1.0 - occ, True)))
    if anchor_hint in ("auto", "end"):
        candidates.append(("end", False, *eval_config(occ, False)))
        candidates.append(("end", True, *eval_config(1.0 - occ, False)))

    # Pick lowest step-function MSE (tie-break: non-inverted bright fill, anchor=start)
    candidates.sort(key=lambda c: (round(c[2], 4), 1 if c[1] else 0, 0 if c[0] == "start" else 1))
    anchor, inverted, mean_mse, fronts_span, confs = candidates[0]

    # Convert span-relative front to source pixel coordinates & percentage
    fronts_px = [round(origin_px + span_start + f, 2) for f in fronts_span]
    if anchor == "start":
        pcts = [round(100.0 * f / float(span_len), 2) for f in fronts_span]
    else:
        pcts = [round(100.0 * (float(span_len) - f) / float(span_len), 2) for f in fronts_span]

    return {
        "ok": True,
        "anchor": anchor,
        "invertedPolarity": inverted,
        "activeSpanRel": {"start": span_start, "end": span_end, "lengthPx": span_len},
        "activeSpanPx": {
            "start": round(origin_px + span_start, 2),
            "end": round(origin_px + span_end, 2),
            "lengthPx": span_len,
        },
        "meanStepMse": round(mean_mse, 5),
        "maskReveal": False,
        "frontsPx": fronts_px,
        "progressPct": pcts,
        "confidences": [round(c, 4) for c in confs],
    }


def _detect_scanner_sweep_series(
    bgr_seq: Any,  # [T, L, 3]
    luma_seq: Any,  # [T, L]
    chroma_seq: Any,  # [T, L]
    origin_px: float,
) -> dict[str, Any]:
    """
    Detect moving bright scanner centerline & mask-reveal state without hardcoding color or period.
    Uses 1D band-pass (removes mask step) + temporal median excess (removes static highlights)
    + Viterbi dynamic programming for smooth, flicker-proof centerline tracking.
    """
    t_len, l_len = luma_seq.shape
    if t_len < 2 or l_len < 8:
        return {"ok": False, "error": "insufficient frames or ROI length for scanner-sweep analysis"}

    # Combined luminance + saturation intensity captures white/cyan/gold/red glowing laser beams
    intensity = luma_seq + 0.6 * chroma_seq  # [T, L]
    temp_median = np.median(intensity, axis=0)  # [L]
    temp_excess = np.maximum(0.0, intensity - temp_median[None, :])  # [T, L]

    # 1D spatial band-pass: subtract wide moving average (~14% of length) to isolate narrow scan bar
    win = max(7, int(round(l_len * 0.14)) | 1)
    half = win // 2
    kernel = np.ones(win, dtype=np.float32) / float(win)
    response = np.zeros((t_len, l_len), dtype=np.float32)

    for t in range(t_len):
        row = intensity[t]
        bg = np.convolve(np.pad(row, (half, half), mode="edge"), kernel, mode="valid")
        bp = np.maximum(0.0, row - bg)
        # Fuse band-pass peak with temporal excess (so static glowing elements don't hijack the peak)
        resp = bp * (0.35 + 0.65 * (temp_excess[t] / (float(np.max(temp_excess[t])) + 1e-3)))
        # Mild 3-tap smoothing for subpixel stability
        response[t] = _smooth_1d(resp, k=3)

    # Normalize each frame's response and run lightweight DP (Viterbi) to prevent single-frame outlier jumps
    max_per_t = np.max(response, axis=1)
    global_peak = float(np.percentile(max_per_t, 90))
    if global_peak < 3.0:
        return {"ok": False, "error": f"no moving scanner band detected (peakResponse={global_peak:.2f})"}

    norm_resp = response / max(global_peak, 1e-3)
    # Penalty weight for spatial jump per frame (allows fast sweeps up to ~25% of frame per frame)
    max_step = max(8, int(round(l_len * 0.25)))
    jump_lambda = 0.25 / float(max_step * max_step)

    dp = np.zeros((t_len, l_len), dtype=np.float32)
    back = np.zeros((t_len, l_len), dtype=np.int32)
    dp[0] = norm_resp[0]
    for t in range(1, t_len):
        prev_dp = dp[t - 1]
        for p in range(l_len):
            lo = max(0, p - max_step)
            hi = min(l_len, p + max_step + 1)
            dist = np.arange(lo, hi, dtype=np.float32) - float(p)
            scores = prev_dp[lo:hi] - jump_lambda * (dist * dist)
            best_rel = int(np.argmax(scores))
            dp[t, p] = norm_resp[t, p] + float(scores[best_rel])
            back[t, p] = lo + best_rel

    path = [0] * t_len
    path[-1] = int(np.argmax(dp[-1]))
    for t in range(t_len - 2, -1, -1):
        path[t] = int(back[t + 1, path[t + 1]])

    # Quadratic subpixel peak refinement around DP path
    fronts_rel: list[float] = []
    confs: list[float] = []
    for t in range(t_len):
        p = path[t]
        row = response[t]
        sub = float(p)
        if 1 <= p < l_len - 1:
            y0, y1, y2 = float(row[p - 1]), float(row[p]), float(row[p + 1])
            denom = y0 - 2.0 * y1 + y2
            if abs(denom) > 1e-6 and y1 >= y0 and y1 >= y2:
                delta = 0.5 * (y0 - y2) / denom
                sub = float(p) + max(-0.5, min(0.5, delta))
        fronts_rel.append(sub)
        med_r = float(np.median(row))
        snr = (float(row[p]) - med_r) / max(1.0, global_peak)
        confs.append(max(0.0, min(1.0, snr)))

    min_f = min(fronts_rel)
    max_f = max(fronts_rel)
    span = max(1.0, max_f - min_f)

    # Check whether the scanner produces a persistent mask reveal (before vs after pass differs away from beam)
    t_top = int(np.argmin(fronts_rel))
    t_bot = int(np.argmax(fronts_rel))
    mid_lo = int(round(min_f + span * 0.25))
    mid_hi = max(mid_lo + 1, int(round(min_f + span * 0.75)))
    persistent_delta = float(
        np.mean(np.abs(bgr_seq[t_bot, mid_lo:mid_hi] - bgr_seq[t_top, mid_lo:mid_hi])) / 255.0
    )
    mask_reveal = persistent_delta >= 0.06

    fronts_px = [round(origin_px + f, 2) for f in fronts_rel]
    pcts = [round(100.0 * (f - min_f) / span, 2) for f in fronts_rel]

    return {
        "ok": True,
        "anchor": "start",
        "invertedPolarity": False,
        "activeSpanRel": {"start": round(min_f, 2), "end": round(max_f, 2), "lengthPx": round(span, 2)},
        "activeSpanPx": {
            "start": round(origin_px + min_f, 2),
            "end": round(origin_px + max_f, 2),
            "lengthPx": round(span, 2),
        },
        "maskReveal": mask_reveal,
        "persistentRevealDelta": round(persistent_delta, 4),
        "frontsPx": fronts_px,
        "progressPct": pcts,
        "confidences": [round(c, 4) for c in confs],
    }


def _fit_monotonic_segment(
    times_ms: list[float],
    values: list[float],
    start_idx: int,
    end_idx: int,
) -> dict[str, Any]:
    """
    Jointly fit (startMs, durationMs, easing) on a monotonic segment [start_idx..end_idx],
    trimming flat head/tail rests cleanly so start/end times match within <= 1 frame.
    """
    seg_t = times_ms[start_idx : end_idx + 1]
    seg_v = values[start_idx : end_idx + 1]
    n = len(seg_t)
    v0 = seg_v[0]
    v1 = seg_v[-1]
    delta = v1 - v0
    direction = "increasing" if delta >= 0 else "decreasing"

    if n < 3 or abs(delta) < 1e-3:
        return {
            "direction": "static",
            "startFrameOffset": start_idx,
            "endFrameOffset": end_idx,
            "startMs": round(seg_t[0], 3),
            "endMs": round(seg_t[-1], 3),
            "durationMs": round(seg_t[-1] - seg_t[0], 3),
            "fromPx": round(v0, 2),
            "toPx": round(v1, 2),
            "spanPx": round(abs(delta), 2),
            "easingName": "static",
            "gsapEase": "none",
            "family": "static",
            "rmse": 0.0,
        }

    # Normalize to [0, 1]
    norm_v = [(v - v0) / delta for v in seg_v]

    # Locate approximate departure (>0.8%) and arrival (>99.2%) indices, then run a wide joint search
    # so slow-start (easeInCubic) and slow-settle (easeOutCubic/easeOutExpo) tails are never clipped.
    dep_idx = 0
    for i in range(1, n):
        if norm_v[i] > 0.008:
            dep_idx = max(0, i - 1)
            break
    arr_idx = n - 1
    for i in range(n - 2, -1, -1):
        if norm_v[i] < 0.992:
            arr_idx = min(n - 1, i + 1)
            break

    pad_start = max(4, n // 5)
    pad_end = max(6, n // 4)
    start_cands = list(range(max(0, dep_idx - pad_start), min(n - 1, dep_idx + 2) + 1))
    end_cands = list(range(max(1, arr_idx - 2), min(n - 1, arr_idx + pad_end) + 1))

    best_rmse = float("inf")
    best_res: Optional[tuple[int, int, str, str, str, float]] = None

    for si in start_cands:
        for ei in end_cands:
            if ei <= si + 1:
                continue
            t_s = seg_t[si]
            t_e = seg_t[ei]
            dur = t_e - t_s
            if dur <= 1e-3:
                continue
            for name, gsap_ease, family, fn in EASING_CANDIDATES:
                sq_err = 0.0
                for k in range(n):
                    tk = seg_t[k]
                    if tk <= t_s:
                        pred = 0.0
                    elif tk >= t_e:
                        pred = 1.0
                    else:
                        u = (tk - t_s) / dur
                        pred = fn(u)
                    err = norm_v[k] - pred
                    sq_err += err * err
                rmse = math.sqrt(sq_err / float(n))
                if rmse < best_rmse - 1e-6:
                    best_rmse = rmse
                    best_res = (si, ei, name, gsap_ease, family, rmse)

    assert best_res is not None
    si, ei, name, gsap_ease, family, rmse = best_res
    return {
        "direction": direction,
        "startFrameOffset": start_idx + si,
        "endFrameOffset": start_idx + ei,
        "startMs": round(seg_t[si], 3),
        "endMs": round(seg_t[ei], 3),
        "durationMs": round(seg_t[ei] - seg_t[si], 3),
        "fromPx": round(v0, 2),
        "toPx": round(v1, 2),
        "spanPx": round(abs(delta), 2),
        "easingName": name,
        "gsapEase": gsap_ease,
        "family": family,
        "rmse": round(rmse, 5),
    }


def segment_motion_series(
    times_ms: list[float],
    fronts_px: list[float],
    pcts: list[float],
    base_frame_idx: int,
) -> tuple[list[dict[str, Any]], str]:
    """
    Automatically partition a 1D front trajectory into monotonic segments (handling ping-pong
    sweeps, health-bar drain/refill, and single-phase progress bars) and fit each segment.
    """
    n = len(fronts_px)
    if n < 3:
        return [], "static"

    min_v = min(fronts_px)
    max_v = max(fronts_px)
    total_range = max_v - min_v
    if total_range < 4.0:
        return [], "static"

    # Light smoothing ONLY to find robust turn-points (extrema) with hysteresis >= 8% of range
    smooth = _smooth_1d(np.array(fronts_px, dtype=np.float32), k=3).tolist()
    hyst = max(4.0, total_range * 0.08)

    turn_indices = [0]
    mode = 0  # 0=unknown, +1=increasing, -1=decreasing
    ext_idx = 0
    ext_val = smooth[0]

    for i in range(1, n):
        v = smooth[i]
        if mode == 0:
            if v >= ext_val + hyst:
                mode = 1
                ext_idx, ext_val = i, v
            elif v <= ext_val - hyst:
                mode = -1
                ext_idx, ext_val = i, v
        elif mode == 1:
            if v >= ext_val:
                ext_idx, ext_val = i, v
            elif v <= ext_val - hyst:
                # Reversal peak found near ext_idx; refine to exact raw extremum within ±2 frames
                lo = max(turn_indices[-1] + 1, ext_idx - 2)
                hi = min(n - 1, ext_idx + 2)
                raw_peak = max(range(lo, hi + 1), key=lambda k: fronts_px[k])
                if raw_peak > turn_indices[-1] + 1:
                    turn_indices.append(raw_peak)
                mode = -1
                ext_idx, ext_val = i, v
        else:
            if v <= ext_val:
                ext_idx, ext_val = i, v
            elif v >= ext_val + hyst:
                lo = max(turn_indices[-1] + 1, ext_idx - 2)
                hi = min(n - 1, ext_idx + 2)
                raw_trough = min(range(lo, hi + 1), key=lambda k: fronts_px[k])
                if raw_trough > turn_indices[-1] + 1:
                    turn_indices.append(raw_trough)
                mode = 1
                ext_idx, ext_val = i, v

    if turn_indices[-1] < n - 1:
        turn_indices.append(n - 1)

    segments: list[dict[str, Any]] = []
    for seg_i in range(len(turn_indices) - 1):
        a = turn_indices[seg_i]
        b = turn_indices[seg_i + 1]
        if b - a < 2 or abs(fronts_px[b] - fronts_px[a]) < max(3.0, total_range * 0.05):
            continue
        fit = _fit_monotonic_segment(times_ms, fronts_px, a, b)
        sf = base_frame_idx + fit["startFrameOffset"]
        ef = base_frame_idx + fit["endFrameOffset"]
        segments.append(
            {
                "index": len(segments),
                "direction": fit["direction"],
                "startFrame": sf,
                "endFrame": ef,
                "startMs": fit["startMs"],
                "endMs": fit["endMs"],
                "durationMs": fit["durationMs"],
                "fromPx": fit["fromPx"],
                "toPx": fit["toPx"],
                "fromPct": round(pcts[a], 2),
                "toPct": round(pcts[b], 2),
                "spanPx": fit["spanPx"],
                "easingName": fit["easingName"],
                "gsapEase": fit["gsapEase"],
                "family": fit["family"],
                "rmse": fit["rmse"],
            }
        )

    if not segments:
        return [], "static"
    if len(segments) == 1:
        pattern = "monotonic-increasing" if segments[0]["direction"] == "increasing" else "monotonic-decreasing"
    elif len(segments) == 2 and segments[0]["direction"] != segments[1]["direction"]:
        pattern = "ping-pong"
    else:
        pattern = "multi-segment"
    return segments, pattern


def analyze_ui_motion_video(
    video_path: str,
    kind: str = "auto",
    roi: Optional[tuple[int, int, int, int]] = None,
    axis: str = "auto",
    anchor: str = "auto",
    init_frame: int = 0,
    detect_shots: bool = True,
    shot_frames: Optional[tuple[int, int]] = None,
    ffmpeg_bin: Optional[str] = None,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    abs_path = os.path.abspath(video_path)
    if not os.path.exists(abs_path):
        raise FileNotFoundError(f"Input video not found: {abs_path}")

    script_dir = str(Path(__file__).resolve().parent)
    if script_dir not in sys.path:
        sys.path.insert(0, script_dir)
    from detect_shots import _extract_pts_ms_with_ffmpeg, detect_shots_in_video  # type: ignore

    ffmpeg_pts = _extract_pts_ms_with_ffmpeg(abs_path, ffmpeg_bin) if ffmpeg_bin else None

    # Probe video metadata
    cap = cv2.VideoCapture(abs_path)
    if not cap.isOpened():
        raise RuntimeError(f"OpenCV failed to open video: {abs_path}")
    nominal_fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
    width = int(round(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0))
    height = int(round(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0))

    # Count frames & get fallback timestamps if needed
    cv_pos_ms: list[float] = []
    frame_count = 0
    while True:
        ok, frame = cap.read()
        if not ok or frame is None:
            break
        if frame_count == 0 and (width <= 0 or height <= 0):
            height, width = frame.shape[:2]
        cv_pos_ms.append(float(cap.get(cv2.CAP_PROP_POS_MSEC)))
        frame_count += 1
    cap.release()

    if frame_count == 0:
        raise RuntimeError(f"No frames decoded from video: {abs_path}")

    # Resolve timestamps
    timestamp_source = "opencv_pos_msec"
    timestamps_ms: list[float] = []
    if ffmpeg_pts and len(ffmpeg_pts) == frame_count:
        base_pts = ffmpeg_pts[0]
        timestamps_ms = [round(t - base_pts, 3) for t in ffmpeg_pts]
        timestamp_source = "ffmpeg_pts"
    else:
        expected_dt = (1000.0 / nominal_fps) if nominal_fps > 0 else 40.0
        raw0 = cv_pos_ms[0] if cv_pos_ms else 0.0
        for i, raw_t in enumerate(cv_pos_ms):
            t_rel = raw_t - raw0
            if i == 0:
                timestamps_ms.append(0.0)
            elif t_rel > timestamps_ms[-1] + 1e-6:
                timestamps_ms.append(round(t_rel, 3))
            else:
                timestamps_ms.append(round(timestamps_ms[-1] + expected_dt, 3))
                timestamp_source = "opencv_pos_msec_with_eof_guard"

    duration_ms = round(timestamps_ms[-1] - timestamps_ms[0], 3) if frame_count > 1 else 0.0
    measured_fps = round(((frame_count - 1) * 1000.0 / duration_ms), 3) if duration_ms > 0 else nominal_fps

    # Resolve active shot range (using P4-1 shot detector unless explicitly overridden)
    shot_info = None
    if shot_frames is not None:
        shot_start = max(0, min(frame_count - 1, shot_frames[0]))
        shot_end = max(shot_start, min(frame_count - 1, shot_frames[1]))
    elif detect_shots:
        shot_info = detect_shots_in_video(
            video_path=abs_path,
            ffmpeg_bin=ffmpeg_bin,
            use_pyscenedetect=True,
            precomputed_timestamps_ms=timestamps_ms,
        )
        chosen = shot_info["shots"][0]
        for s in shot_info["shots"]:
            if s["startFrame"] <= init_frame <= s["endFrame"]:
                chosen = s
                break
        shot_start, shot_end = int(chosen["startFrame"]), int(chosen["endFrame"])
    else:
        shot_start, shot_end = 0, frame_count - 1

    rx, ry, rw, rh = roi if roi is not None else (0, 0, width, height)
    if rx < 0 or ry < 0 or rx + rw > width or ry + rh > height:
        raise ValueError(f"--roi {rx},{ry},{rw},{rh} exceeds video bounds {width}x{height}")

    # Resolve kind & axis automatically when set to 'auto'
    resolved_kind = kind
    if resolved_kind == "auto":
        aspect = rw / float(max(1, rh))
        resolved_kind = "progress-bar" if (aspect >= 2.5 or aspect <= 0.4) else "scanner-sweep"

    resolved_axis = axis
    if resolved_axis == "auto":
        if resolved_kind == "progress-bar":
            resolved_axis = "x" if rw >= rh else "y"
        else:
            # For scanner-sweep, check later or pick longer dimension if clearly vertical/horizontal
            resolved_axis = "y" if rh >= rw else "x"

    strip_mode = "center" if resolved_kind == "progress-bar" else "trimmed"

    # Streaming pass to collect compact 1D profiles strictly inside [shot_start..shot_end]
    cap = cv2.VideoCapture(abs_path)
    bgr_list: list[Any] = []
    luma_list: list[Any] = []
    chroma_list: list[Any] = []
    shot_times_ms: list[float] = []
    idx = 0
    try:
        while True:
            ok, frame = cap.read()
            if not ok or frame is None:
                break
            if shot_start <= idx <= shot_end:
                patch = frame[ry : ry + rh, rx : rx + rw]
                b1, l1, c1 = _trimmed_axis_profile(patch, resolved_axis, strip_mode)
                bgr_list.append(b1)
                luma_list.append(l1)
                chroma_list.append(c1)
                shot_times_ms.append(timestamps_ms[idx])
            if idx > shot_end:
                break
            idx += 1
    finally:
        cap.release()

    bgr_seq = np.stack(bgr_list, axis=0)
    luma_seq = np.stack(luma_list, axis=0)
    chroma_seq = np.stack(chroma_list, axis=0)
    origin_px = float(rx if resolved_axis == "x" else ry)

    if resolved_kind == "progress-bar":
        det = _detect_progress_bar_series(bgr_seq, luma_seq, chroma_seq, origin_px, anchor_hint=anchor)
    else:
        det = _detect_scanner_sweep_series(bgr_seq, luma_seq, chroma_seq, origin_px)

    if not det.get("ok"):
        raise RuntimeError(f"UI motion analysis failed ({resolved_kind}): {det.get('error')}")

    fronts_px: list[float] = det["frontsPx"]
    pcts: list[float] = det["progressPct"]
    confs: list[float] = det["confidences"]

    # Instantaneous velocity (px/s and %/s)
    vels_px: list[float] = []
    for k in range(len(fronts_px)):
        if len(fronts_px) < 2:
            vels_px.append(0.0)
        elif k == 0:
            dt = max(1e-3, (shot_times_ms[1] - shot_times_ms[0]) / 1000.0)
            vels_px.append(round((fronts_px[1] - fronts_px[0]) / dt, 2))
        elif k == len(fronts_px) - 1:
            dt = max(1e-3, (shot_times_ms[-1] - shot_times_ms[-2]) / 1000.0)
            vels_px.append(round((fronts_px[-1] - fronts_px[-2]) / dt, 2))
        else:
            dt = max(1e-3, (shot_times_ms[k + 1] - shot_times_ms[k - 1]) / 1000.0)
            vels_px.append(round((fronts_px[k + 1] - fronts_px[k - 1]) / dt, 2))

    segments, pattern = segment_motion_series(shot_times_ms, fronts_px, pcts, base_frame_idx=shot_start)

    # Build full-video observations (marking frames outside active shot explicitly as shot_outside)
    observations: list[dict[str, Any]] = []
    for f in range(frame_count):
        if shot_start <= f <= shot_end:
            k = f - shot_start
            observations.append(
                {
                    "frame": f,
                    "tMs": timestamps_ms[f],
                    "frontPx": fronts_px[k],
                    "frontRelPx": round(fronts_px[k] - origin_px, 2),
                    "progressPct": pcts[k],
                    "velocityPxPerS": vels_px[k],
                    "confidence": confs[k],
                    "status": "tracked",
                }
            )
        else:
            observations.append(
                {
                    "frame": f,
                    "tMs": timestamps_ms[f],
                    "frontPx": None,
                    "frontRelPx": None,
                    "progressPct": None,
                    "velocityPxPerS": None,
                    "confidence": 0.0,
                    "status": "shot_outside",
                }
            )

    # Summary timing from segments
    start_ms = segments[0]["startMs"] if segments else shot_times_ms[0]
    end_ms = segments[-1]["endMs"] if segments else shot_times_ms[-1]
    primary_ease = segments[0]["easingName"] if segments else "static"
    primary_gsap = segments[0]["gsapEase"] if segments else "none"
    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)

    return {
        "schema": "reanimate.ui-motion.v1",
        "kind": resolved_kind,
        "axis": resolved_axis,
        "anchor": det["anchor"],
        "pattern": pattern,
        "maskReveal": bool(det.get("maskReveal", False)),
        "hyperframesPrimitive": (
            ("scaleX" if resolved_axis == "x" else "scaleY")
            if resolved_kind == "progress-bar"
            else "clip-path+beam"
        ),
        "elapsedMs": elapsed_ms,
        "video": {
            "input": os.path.basename(abs_path),
            "width": width,
            "height": height,
            "nominalFps": round(nominal_fps, 3),
            "measuredFps": measured_fps,
            "frameCount": frame_count,
            "durationMs": duration_ms,
            "timestampSource": timestamp_source,
        },
        "roi": {"x": rx, "y": ry, "w": rw, "h": rh},
        "activeSpanPx": det["activeSpanPx"],
        "activeShot": {
            "startFrame": shot_start,
            "endFrame": shot_end,
            "startMs": timestamps_ms[shot_start],
            "endMs": timestamps_ms[shot_end],
            "frameCount": shot_end - shot_start + 1,
            "totalVideoFrames": frame_count,
        },
        "summary": {
            "startMs": start_ms,
            "endMs": end_ms,
            "durationMs": round(end_ms - start_ms, 3),
            "minFrontPx": round(min(fronts_px), 2),
            "maxFrontPx": round(max(fronts_px), 2),
            "spanPx": round(max(fronts_px) - min(fronts_px), 2),
            "startPct": pcts[0],
            "endPct": pcts[-1],
            "segmentCount": len(segments),
            "primaryEasing": primary_ease,
            "primaryGsapEase": primary_gsap,
            "meanConfidence": round(float(np.mean(confs)), 4),
            "activeShotCoverage": 1.0,
            "fullVideoCoverage": round((shot_end - shot_start + 1) / float(frame_count), 4),
        },
        "segments": segments,
        "observations": observations,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="P4-2 UI progress bar & scanner sweep analyzer")
    parser.add_argument("--in", dest="input_path", required=True, help="Input video or GIF path")
    parser.add_argument("--out", required=True, help="Output directory")
    parser.add_argument("--kind", default="auto", choices=["auto", "progress-bar", "scanner-sweep"])
    parser.add_argument("--roi", default=None, help="Optional ROI x,y,w,h in source pixels")
    parser.add_argument("--axis", default="auto", choices=["auto", "x", "y"])
    parser.add_argument("--anchor", default="auto", choices=["auto", "start", "end"], help="Fill origin anchor for progress bars")
    parser.add_argument("--init-frame", type=int, default=0, help="Frame index selecting active shot (default: 0)")
    parser.add_argument("--shot-frames", default=None, help="Optional explicit start,end frame range")
    parser.add_argument("--no-detect-shots", action="store_true", help="Analyze full video without shot boundary clipping")
    parser.add_argument("--ffmpeg", default=None, help="Path to ffmpeg binary for exact PTS extraction")
    args = parser.parse_args()

    roi_rect = parse_rect(args.roi, "--roi") if args.roi else None
    shot_range = None
    if args.shot_frames:
        parts = [int(p.strip()) for p in args.shot_frames.split(",")]
        if len(parts) != 2:
            raise ValueError("--shot-frames must be start,end")
        shot_range = (parts[0], parts[1])

    result = analyze_ui_motion_video(
        video_path=args.input_path,
        kind=args.kind,
        roi=roi_rect,
        axis=args.axis,
        anchor=args.anchor,
        init_frame=args.init_frame,
        detect_shots=not args.no_detect_shots,
        shot_frames=shot_range,
        ffmpeg_bin=args.ffmpeg,
    )

    out_dir = Path(os.path.abspath(args.out))
    out_dir.mkdir(parents=True, exist_ok=True)
    ui_motion_path = out_dir / "ui-motion.json"
    ui_motion_path.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    # Also write easing.ts-compatible series-front.json
    series = [[o["tMs"], o["frontPx"]] for o in result["observations"] if o["status"] == "tracked" and o["frontPx"] is not None]
    series_path = out_dir / "series-front.json"
    series_path.write_text(json.dumps(series) + "\n", encoding="utf-8")

    sys.stdout.write(
        json.dumps(
            {
                "out": str(out_dir),
                "uiMotionFile": str(ui_motion_path),
                "seriesFile": str(series_path),
                "kind": result["kind"],
                "axis": result["axis"],
                "anchor": result["anchor"],
                "pattern": result["pattern"],
                "maskReveal": result["maskReveal"],
                "hyperframesPrimitive": result["hyperframesPrimitive"],
                "activeShot": result["activeShot"],
                "summary": result["summary"],
                "segments": result["segments"],
            },
            indent=2,
            ensure_ascii=False,
        )
        + "\n"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
