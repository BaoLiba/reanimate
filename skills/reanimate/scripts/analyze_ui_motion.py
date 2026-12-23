#!/usr/bin/env python3
"""
P4-2 / P4-B02 / P4-B03 Specialized UI Progress Bar & Scanner Sweep Motion Analyzer.

Supports:
  - Horizontal & vertical progress bars (L->R, R->L, T->B, B->T)
  - Health bars (growing, draining/decreasing, and fluctuating multi-segment motion)
  - Scanner bands, glowing sweeps, and mask reveals (monotonic or bidirectional ping-pong)

Key invariants:
  - ZERO hardcoded clip parameters.
  - Preserves BOTH sourceTimeMs (real video PTS) and localTimeMs (= sourceTimeMs - activeShot.sourceStartMs),
    accounting for VFR and trailing last-frame duration.
  - Computes real observation coverage strictly from `status == "tracked"` frames; NEVER hardcodes 1.0,
    NEVER marks zero-signal/occluded/disappeared frames as "tracked", and NEVER counts "predicted" frames
    in observed coverage.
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


def _trimmed_axis_profile(roi_bgr: Any, axis: str, strip_mode: str) -> tuple[Any, Any, Any, Any]:
    """
    Collapse the perpendicular axis into 1D profiles of length L (rw for axis='x', rh for axis='y').
    Returns (bgr_1d [L,3], luma_1d [L], chroma_1d [L], intensity_2d [perp, L]) as float32.
    """
    arr = roi_bgr.astype(np.float32)
    if axis == "y":
        arr = np.transpose(arr, (1, 0, 2))  # (perp=w, L=h, 3)

    perp_n = arr.shape[0]
    b2, g2, r2 = arr[:, :, 0], arr[:, :, 1], arr[:, :, 2]
    luma_2d = 0.114 * b2 + 0.587 * g2 + 0.299 * r2
    chroma_2d = np.maximum(np.maximum(r2, g2), b2) - np.minimum(np.minimum(r2, g2), b2)
    intensity_2d = luma_2d + 0.6 * chroma_2d

    if strip_mode == "center":
        p0 = int(round(perp_n * 0.25))
        p1 = max(p0 + 1, int(round(perp_n * 0.75)))
        sub = arr[p0:p1]
        bgr_1d = np.mean(sub, axis=0)
    else:
        if perp_n >= 8:
            sorted_arr = np.sort(arr, axis=0)
            q1 = perp_n // 4
            q3 = max(q1 + 1, (3 * perp_n) // 4)
            bgr_1d = np.mean(sorted_arr[q1:q3], axis=0)
        else:
            bgr_1d = np.median(arr, axis=0)

    b, g, r = bgr_1d[:, 0], bgr_1d[:, 1], bgr_1d[:, 2]
    luma_1d = 0.114 * b + 0.587 * g + 0.299 * r
    chroma_1d = np.maximum(np.maximum(r, g), b) - np.minimum(np.minimum(r, g), b)
    return bgr_1d, luma_1d, chroma_1d, intensity_2d


def _smooth_1d(arr: Any, k: int = 3) -> Any:
    if k <= 1 or len(arr) < k:
        return arr.copy()
    kernel = np.ones(k, dtype=np.float32) / float(k)
    return np.convolve(np.pad(arr, (k // 2, k - 1 - k // 2), mode="edge"), kernel, mode="valid")


def _classify_frame_states(
    raw_fronts: list[Optional[float]],
    raw_confs: list[float],
    raw_valid: list[bool],
    raw_reasons: list[Optional[str]],
    max_brief_gap: int = 2,
) -> tuple[list[str], list[Optional[float]], list[Optional[float]], list[Optional[str]]]:
    """
    P4-B03 state classifier for frames strictly inside the active shot:
      - tracked:   raw observation passed signal/coherence checks
      - predicted: brief interior disappearance (<= max_brief_gap frames) bounded by valid tracked
                   observations on both sides; linearly interpolated for convenience ONLY and NEVER
                   counted toward observed coverage
      - unknown:   zero/weak signal, sustained occlusion/disappearance (> max_brief_gap), leading
                   pre-appearance frames, or unrecovered tail loss

    Returns (statuses, final_fronts, predicted_fronts, reasons).
    """
    t_len = len(raw_valid)
    tracked_indices = [i for i in range(t_len) if raw_valid[i] and raw_fronts[i] is not None]
    statuses: list[str] = ["unknown"] * t_len
    final_fronts: list[Optional[float]] = [None] * t_len
    predicted_fronts: list[Optional[float]] = [None] * t_len
    reasons: list[Optional[str]] = list(raw_reasons)

    if not tracked_indices:
        for i in range(t_len):
            if reasons[i] is None:
                reasons[i] = "no_valid_signal"
        return statuses, final_fronts, predicted_fronts, reasons

    first_t = tracked_indices[0]
    last_t = tracked_indices[-1]

    for i in tracked_indices:
        statuses[i] = "tracked"
        final_fronts[i] = raw_fronts[i]
        reasons[i] = None

    # Walk contiguous invalid runs inside [0..t_len-1]
    i = 0
    while i < t_len:
        if raw_valid[i]:
            i += 1
            continue
        run_start = i
        while i < t_len and not raw_valid[i]:
            i += 1
        run_end = i - 1
        run_len = run_end - run_start + 1

        if run_end < first_t:
            for k in range(run_start, run_end + 1):
                statuses[k] = "unknown"
                final_fronts[k] = None
                reasons[k] = raw_reasons[k] or "target_not_appeared_inferred"
        elif run_start > last_t:
            for k in range(run_start, run_end + 1):
                statuses[k] = "unknown"
                final_fronts[k] = None
                reasons[k] = raw_reasons[k] or "sustained_occlusion_or_loss"
        elif run_len <= max_brief_gap:
            # Brief interior disappearance that reappears: mark explicitly as `predicted` (never `tracked`!)
            left_idx = run_start - 1
            right_idx = run_end + 1
            v_left = raw_fronts[left_idx]
            v_right = raw_fronts[right_idx]
            for k in range(run_start, run_end + 1):
                statuses[k] = "predicted"
                if v_left is not None and v_right is not None:
                    alpha = float(k - left_idx) / float(right_idx - left_idx)
                    pred_v = round(v_left + alpha * (v_right - v_left), 2)
                else:
                    pred_v = None
                predicted_fronts[k] = pred_v
                final_fronts[k] = None  # Keep real observed frontPx strictly null on non-tracked frames
                reasons[k] = f"brief_disappearance_predicted ({raw_reasons[k] or 'signal_lost'})"
        else:
            # Sustained disappearance / occlusion (> max_brief_gap frames)
            for k in range(run_start, run_end + 1):
                statuses[k] = "unknown"
                final_fronts[k] = None
                reasons[k] = raw_reasons[k] or "sustained_disappearance_or_occlusion"

    return statuses, final_fronts, predicted_fronts, reasons


def _detect_progress_bar_series(
    bgr_seq: Any,  # [T, L, 3]
    luma_seq: Any,  # [T, L]
    chroma_seq: Any,  # [T, L]
    origin_px: float,
    anchor_hint: str = "auto",
) -> dict[str, Any]:
    """
    Detect leading edge (front position in px & progress %) for a horizontal/vertical progress or health bar.
    Honest per-frame validity: rejects all-black, static-only, random reflection glare, and local occlusion.
    """
    t_len, l_len = luma_seq.shape
    if t_len < 2 or l_len < 4:
        return {
            "ok": False,
            "reason": "insufficient_frames_or_roi",
            "frontsPx": [None] * t_len,
            "progressPct": [None] * t_len,
            "confidences": [0.0] * t_len,
            "valid": [False] * t_len,
            "reasons": ["insufficient_frames_or_roi"] * t_len,
        }

    feat = np.concatenate([bgr_seq, chroma_seq[:, :, None]], axis=2)  # [T, L, 4]
    p_low = np.percentile(feat, 5, axis=0)  # [L, 4]
    p_high = np.percentile(feat, 95, axis=0)  # [L, 4]
    span_vec = p_high - p_low  # [L, 4]
    span_norm = np.linalg.norm(span_vec, axis=1)  # [L]
    max_delta = float(np.max(span_norm))
    if max_delta < 12.0:
        reason = "no_signal_black_or_static" if float(np.max(luma_seq)) < 15.0 else "static_no_motion_contrast"
        return {
            "ok": False,
            "reason": reason,
            "frontsPx": [None] * t_len,
            "progressPct": [None] * t_len,
            "confidences": [0.0] * t_len,
            "valid": [False] * t_len,
            "reasons": [reason] * t_len,
        }

    # Active interior bins along the bar axis (excluding static borders)
    active_thresh = max(12.0, 0.30 * max_delta)
    active_bins = np.where(span_norm >= active_thresh)[0]
    if len(active_bins) < 3:
        active_bins = np.arange(l_len)

    splits = np.where(np.diff(active_bins) > max(3, int(l_len * 0.02)))[0] + 1
    runs = np.split(active_bins, splits)
    best_run = max(runs, key=len)
    span_start = int(best_run[0])
    span_end = int(best_run[-1])
    span_len = max(1, span_end - span_start)

    sub_feat = feat[:, span_start : span_end + 1, :]  # [T, S, 4]
    # Use robust 10th/90th per-bin prototypes to characterize empty vs filled colors
    bin_low = np.percentile(sub_feat, 10, axis=0)  # [S, 4]
    bin_high = np.percentile(sub_feat, 90, axis=0)  # [S, 4]
    mean_low_rgb = np.median(bin_low, axis=0)
    mean_high_rgb = np.median(bin_high, axis=0)
    global_dir = mean_high_rgb - mean_low_rgb
    g_norm = float(np.linalg.norm(global_dir))
    if g_norm < 12.0:
        return {
            "ok": False,
            "reason": "degenerate_bar_contrast",
            "frontsPx": [None] * t_len,
            "progressPct": [None] * t_len,
            "confidences": [0.0] * t_len,
            "valid": [False] * t_len,
            "reasons": ["degenerate_bar_contrast"] * t_len,
        }

    u_dir = global_dir / g_norm
    diff_from_low = sub_feat - mean_low_rgb[None, None, :]  # [T, S, 4]
    proj = np.tensordot(diff_from_low, u_dir, axes=([2], [0]))  # [T, S]

    # Orthogonal color residual detects foreign-color occluders & glare flashes on top of the bar!
    # Also compute distance to the clamped segment [0, g_norm] along u_dir so out-of-range flashes
    # (e.g., pure white glare over a colored bar) also show high residual!
    proj_clamped = np.clip(proj, -0.15 * g_norm, 1.15 * g_norm)
    recon = mean_low_rgb[None, None, :] + proj_clamped[:, :, None] * u_dir[None, None, :]
    color_residual = np.linalg.norm(sub_feat - recon, axis=2)  # [T, S]
    # Baseline residual across clean frames (median across time per bin) to tolerate natural bar gradients/textures
    base_res = np.percentile(color_residual, 25, axis=0)  # [S]
    excess_residual = np.maximum(0.0, color_residual - (base_res[None, :] + 22.0))
    # Threshold for a bin to be considered color-occluded or glare-corrupted
    occ_thresh = max(32.0, 0.30 * g_norm)
    occluded_bin_ratios = np.mean(excess_residual > occ_thresh, axis=1)  # [T]

    # Normalize projection globally to [0, 1] using 2nd and 98th percentile
    q_lo = float(np.percentile(proj, 2))
    q_hi = float(np.percentile(proj, 98))
    if q_hi - q_lo < 1e-3:
        return {
            "ok": False,
            "reason": "degenerate_bar_projection",
            "frontsPx": [None] * t_len,
            "progressPct": [None] * t_len,
            "confidences": [0.0] * t_len,
            "valid": [False] * t_len,
            "reasons": ["degenerate_bar_projection"] * t_len,
        }
    occ = np.clip((proj - q_lo) / (q_hi - q_lo), 0.0, 1.0)  # [T, S]

    def eval_config(occ_mat: Any, from_start: bool) -> tuple[float, list[float], list[float], list[float], list[float]]:
        s_n = occ_mat.shape[1]
        fronts: list[float] = []
        confs: list[float] = []
        mses: list[float] = []
        viol_ratios: list[float] = []
        for t in range(t_len):
            row = _smooth_1d(occ_mat[t], k=min(5, max(1, s_n // 40 * 2 + 1)))
            if not from_start:
                row = row[::-1]
            csum = np.concatenate([[0.0], np.cumsum(row)])
            idx_arr = np.arange(s_n + 1, dtype=np.float32)
            score_b = 2.0 * csum - idx_arr
            best_b = int(np.argmax(score_b))

            sub_b = float(best_b)
            if 0 < best_b < s_n:
                v_l = float(row[best_b - 1])
                v_r = float(row[best_b])
                if v_l > v_r + 0.05:
                    frac = max(0.0, min(1.0, (v_l - 0.5) / (v_l - v_r)))
                    sub_b = (best_b - 1) + frac
            sub_b = max(0.0, min(float(s_n - 1), sub_b))

            ideal = np.zeros(s_n, dtype=np.float32)
            if best_b > 0:
                ideal[:best_b] = 1.0
            abs_err = np.abs(row - ideal)
            mse = float(np.mean(abs_err * abs_err))
            viol = float(np.mean(abs_err > 0.35))
            mses.append(mse)
            viol_ratios.append(viol)
            occ_pen = float(occluded_bin_ratios[t])
            conf = max(0.0, min(1.0, (1.0 - mse * 3.0) * max(0.0, 1.0 - occ_pen * 2.5)))

            pos_in_span = sub_b if from_start else (float(s_n - 1) - sub_b)
            fronts.append(pos_in_span)
            confs.append(conf)
        # Rank candidates by median MSE (robust against a few occluded frames!)
        return float(np.median(mses)), fronts, confs, mses, viol_ratios

    candidates = []
    if anchor_hint in ("auto", "start"):
        candidates.append(("start", False, *eval_config(occ, True)))
        candidates.append(("start", True, *eval_config(1.0 - occ, True)))
    if anchor_hint in ("auto", "end"):
        candidates.append(("end", False, *eval_config(occ, False)))
        candidates.append(("end", True, *eval_config(1.0 - occ, False)))

    candidates.sort(key=lambda c: (round(c[2], 4), 1 if c[1] else 0, 0 if c[0] == "start" else 1))
    anchor, inverted, med_mse, fronts_span, confs, mses, viol_ratios = candidates[0]

    # Per-frame validity check: reject occluded / glare-corrupted / incoherent frames!
    raw_valid: list[bool] = []
    raw_reasons: list[Optional[str]] = []
    raw_fronts_px: list[Optional[float]] = []
    raw_pcts: list[Optional[float]] = []

    for t in range(t_len):
        mse = mses[t]
        viol = viol_ratios[t]
        occ_r = float(occluded_bin_ratios[t])
        c = confs[t]
        if occ_r >= 0.12:
            raw_valid.append(False)
            raw_reasons.append(f"bar_local_occlusion_or_glare (occludedBins={occ_r:.2f})")
            raw_fronts_px.append(None)
            raw_pcts.append(None)
        elif mse >= 0.10 or viol >= 0.12 or c < 0.55:
            raw_valid.append(False)
            raw_reasons.append(f"bar_step_mismatch_or_occlusion (mse={mse:.3f}, viol={viol:.2f}, conf={c:.2f})")
            raw_fronts_px.append(None)
            raw_pcts.append(None)
        else:
            f_span = fronts_span[t]
            raw_valid.append(True)
            raw_reasons.append(None)
            raw_fronts_px.append(round(origin_px + span_start + f_span, 2))
            if anchor == "start":
                raw_pcts.append(round(100.0 * f_span / float(span_len), 2))
            else:
                raw_pcts.append(round(100.0 * (float(span_len) - f_span) / float(span_len), 2))

    # Reject pure random noise/reflection videos where step MSE stays terrible or front flickers erratically
    valid_count = sum(1 for v in raw_valid if v)
    if valid_count >= 4:
        valid_f = [raw_fronts_px[t] for t in range(t_len) if raw_valid[t] and raw_fronts_px[t] is not None]
        diffs = [valid_f[i + 1] - valid_f[i] for i in range(len(valid_f) - 1)]
        big_steps = [d for d in diffs if abs(d) > max(4.0, span_len * 0.03)]
        if len(big_steps) >= 4:
            flips = sum(1 for i in range(len(big_steps) - 1) if big_steps[i] * big_steps[i + 1] < 0)
            flip_ratio = flips / float(len(big_steps) - 1)
            if flip_ratio > 0.55:
                # Erratic random back-and-forth flickering (random reflection noise, not a real bar)
                for t in range(t_len):
                    raw_valid[t] = False
                    raw_fronts_px[t] = None
                    raw_pcts[t] = None
                    confs[t] = round(confs[t] * 0.25, 4)
                    raw_reasons[t] = f"erratic_random_reflection_noise (flipRatio={flip_ratio:.2f})"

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
        "meanStepMse": round(float(np.mean(mses)), 5),
        "medianStepMse": round(med_mse, 5),
        "maskReveal": False,
        "frontsPx": raw_fronts_px,
        "progressPct": raw_pcts,
        "confidences": [round(c, 4) for c in confs],
        "valid": raw_valid,
        "reasons": raw_reasons,
    }


def _detect_scanner_sweep_series(
    bgr_seq: Any,  # [T, L, 3]
    luma_seq: Any,  # [T, L]
    chroma_seq: Any,  # [T, L]
    intensity_2d_seq: Any,  # [T, perp, L]
    origin_px: float,
) -> dict[str, Any]:
    """
    Detect moving bright scanner centerline & mask-reveal state without hardcoding color or period.
    Strict P4-B03 validity:
      - Requires real temporal excess above static median (rejects static highlights & all-black)
      - Requires spatial band-pass prominence (rejects uniform whole-frame flashes)
      - Requires perpendicular coherence across ROI width/height (rejects localized random reflections)
      - Evaluates raw frame signal BEFORE accepting DP positions (disappeared frames are NEVER tracked!)
      - Rejects erratic random-reflection jumps lacking local temporal continuity
    """
    t_len, l_len = luma_seq.shape
    if t_len < 2 or l_len < 8:
        return {
            "ok": False,
            "reason": "insufficient_frames_or_roi",
            "frontsPx": [None] * t_len,
            "progressPct": [None] * t_len,
            "confidences": [0.0] * t_len,
            "valid": [False] * t_len,
            "reasons": ["insufficient_frames_or_roi"] * t_len,
        }

    intensity = luma_seq + 0.6 * chroma_seq  # [T, L]
    max_int = float(np.max(intensity))
    if max_int < 15.0:
        return {
            "ok": False,
            "reason": "no_signal_black_frame",
            "frontsPx": [None] * t_len,
            "progressPct": [None] * t_len,
            "confidences": [0.0] * t_len,
            "valid": [False] * t_len,
            "reasons": ["no_signal_black_frame"] * t_len,
        }

    temp_median = np.median(intensity, axis=0)  # [L]
    temp_excess = np.maximum(0.0, intensity - temp_median[None, :])  # [T, L]
    max_temp_excess = float(np.max(temp_excess))
    if max_temp_excess < 10.0:
        return {
            "ok": False,
            "reason": "static_highlight_no_motion",
            "frontsPx": [None] * t_len,
            "progressPct": [None] * t_len,
            "confidences": [0.0] * t_len,
            "valid": [False] * t_len,
            "reasons": ["static_highlight_no_motion"] * t_len,
        }

    # 2D perpendicular background median to measure true perpendicular coherence of any candidate beam
    bg_2d_med = np.median(intensity_2d_seq, axis=0)  # [perp, L]

    win = max(7, int(round(l_len * 0.14)) | 1)
    half = win // 2
    kernel = np.ones(win, dtype=np.float32) / float(win)
    bp_mat = np.zeros((t_len, l_len), dtype=np.float32)
    response = np.zeros((t_len, l_len), dtype=np.float32)

    for t in range(t_len):
        row = intensity[t]
        bg = np.convolve(np.pad(row, (half, half), mode="edge"), kernel, mode="valid")
        bp = np.maximum(0.0, row - bg)
        bp_mat[t] = bp
        # Strictly gate response by temporal excess so static bright stripes NEVER generate fake response!
        te = temp_excess[t]
        gate = np.clip((te - 5.0) / 15.0, 0.0, 1.0)
        resp = bp * gate
        response[t] = _smooth_1d(resp, k=3)

    max_per_t = np.max(response, axis=1)
    # Use 80th percentile of positive frames (or 90th overall) as reference peak strength
    pos_peaks = max_per_t[max_per_t >= 6.0]
    if len(pos_peaks) == 0:
        return {
            "ok": False,
            "reason": "no_moving_scanner_band",
            "frontsPx": [None] * t_len,
            "progressPct": [None] * t_len,
            "confidences": [0.0] * t_len,
            "valid": [False] * t_len,
            "reasons": ["no_moving_scanner_band"] * t_len,
        }
    global_peak = float(np.percentile(pos_peaks, 85))
    if global_peak < 6.0:
        return {
            "ok": False,
            "reason": "weak_scanner_signal",
            "frontsPx": [None] * t_len,
            "progressPct": [None] * t_len,
            "confidences": [0.0] * t_len,
            "valid": [False] * t_len,
            "reasons": ["weak_scanner_signal"] * t_len,
        }

    # Check raw per-frame signal BEFORE Viterbi so zero-signal frames contribute 0 emission (and don't corrupt path)
    norm_resp = response / max(global_peak, 1e-3)
    frame_has_raw = max_per_t >= max(6.0, 0.22 * global_peak)
    dp_emit = np.where(frame_has_raw[:, None], norm_resp, 0.0)

    max_step = max(8, int(round(l_len * 0.25)))
    jump_lambda = 0.25 / float(max_step * max_step)

    dp = np.zeros((t_len, l_len), dtype=np.float32)
    back = np.zeros((t_len, l_len), dtype=np.int32)
    dp[0] = dp_emit[0]
    for t in range(1, t_len):
        prev_dp = dp[t - 1]
        # Allow slightly softer transition penalty when bridging across zero-signal frames
        lam = jump_lambda if frame_has_raw[t] else (jump_lambda * 0.35)
        for p in range(l_len):
            lo = max(0, p - max_step)
            hi = min(l_len, p + max_step + 1)
            dist = np.arange(lo, hi, dtype=np.float32) - float(p)
            scores = prev_dp[lo:hi] - lam * (dist * dist)
            best_rel = int(np.argmax(scores))
            dp[t, p] = dp_emit[t, p] + float(scores[best_rel])
            back[t, p] = lo + best_rel

    path = [0] * t_len
    path[-1] = int(np.argmax(dp[-1]))
    for t in range(t_len - 2, -1, -1):
        path[t] = int(back[t + 1, path[t + 1]])

    # Evaluate raw observation at path[t] (strictly rejecting disappeared / weak / localized-reflection frames!)
    cand_rel: list[Optional[float]] = []
    confs: list[float] = []
    raw_valid: list[bool] = []
    raw_reasons: list[Optional[str]] = []

    for t in range(t_len):
        p = path[t]
        row = response[t]
        peak_val = float(row[p])
        bp_val = float(bp_mat[t, p])
        te_val = float(temp_excess[t, p])
        med_r = float(np.median(row))
        snr = max(0.0, (peak_val - med_r) / max(1.0, global_peak))

        # Perpendicular coherence: fraction of pixels across the perpendicular strip at line p
        # that exhibit real temporal excess >= 10.0 above the 2D static background median
        p_lo = max(0, p - 1)
        p_hi = min(l_len, p + 2)
        slice_excess = np.max(intensity_2d_seq[t, :, p_lo:p_hi] - bg_2d_med[:, p_lo:p_hi], axis=1)
        perp_cov = float(np.mean(slice_excess >= 10.0))

        # Raw confidence fuses SNR and perpendicular coherence
        raw_conf = max(0.0, min(1.0, snr * min(1.0, perp_cov / 0.50)))
        confs.append(round(raw_conf, 4))

        if peak_val < max(6.0, 0.22 * global_peak) or te_val < 8.0 or bp_val < 5.0:
            cand_rel.append(None)
            raw_valid.append(False)
            raw_reasons.append(f"scanner_signal_absent (resp={peak_val:.1f}, te={te_val:.1f})")
        elif perp_cov < 0.35:
            cand_rel.append(None)
            raw_valid.append(False)
            raw_reasons.append(f"localized_reflection_not_band (perpCov={perp_cov:.2f})")
        elif snr < 0.22:
            cand_rel.append(None)
            raw_valid.append(False)
            raw_reasons.append(f"low_scanner_snr (snr={snr:.2f})")
        else:
            sub = float(p)
            if 1 <= p < l_len - 1:
                y0, y1, y2 = float(row[p - 1]), float(row[p]), float(row[p + 1])
                denom = y0 - 2.0 * y1 + y2
                if abs(denom) > 1e-6 and y1 >= y0 and y1 >= y2:
                    delta = 0.5 * (y0 - y2) / denom
                    sub = float(p) + max(-0.5, min(0.5, delta))
            cand_rel.append(sub)
            raw_valid.append(True)
            raw_reasons.append(None)

    # Temporal continuity filter: reject erratic random full-width flashes that jump incoherently every frame
    valid_idx = [t for t in range(t_len) if raw_valid[t] and cand_rel[t] is not None]
    if len(valid_idx) >= 4:
        # Check whether the raw independent per-frame peaks match the smooth path OR jump erratically
        raw_arg = [int(np.argmax(response[t])) for t in valid_idx]
        raw_jumps = [raw_arg[i + 1] - raw_arg[i] for i in range(len(raw_arg) - 1)]
        big_jumps = [d for d in raw_jumps if abs(d) > max(4.0, l_len * 0.03)]
        large_discont = sum(1 for d in raw_jumps if abs(d) > max_step)
        if len(big_jumps) >= 4:
            flips = sum(1 for i in range(len(big_jumps) - 1) if big_jumps[i] * big_jumps[i + 1] < 0)
            flip_ratio = flips / float(len(big_jumps) - 1)
            discont_ratio = large_discont / float(max(1, len(raw_jumps)))
            if flip_ratio > 0.55 and discont_ratio > 0.20:
                for t in range(t_len):
                    cand_rel[t] = None
                    raw_valid[t] = False
                    confs[t] = round(confs[t] * 0.2, 4)
                    raw_reasons[t] = f"incoherent_random_reflection (flipRatio={flip_ratio:.2f}, discont={discont_ratio:.2f})"
        # Also drop isolated single-frame glares far from both neighbors
        for idx_pos, t in enumerate(valid_idx):
            if not raw_valid[t] or cand_rel[t] is None:
                continue
            has_close_neighbor = False
            for nb in (t - 1, t + 1):
                if 0 <= nb < t_len and raw_valid[nb] and cand_rel[nb] is not None:
                    if abs(cand_rel[t] - cand_rel[nb]) <= max_step:
                        has_close_neighbor = True
                        break
            if not has_close_neighbor:
                cand_rel[t] = None
                raw_valid[t] = False
                confs[t] = round(confs[t] * 0.3, 4)
                raw_reasons[t] = "isolated_flash_no_temporal_continuity"

    tracked_rels = [cand_rel[t] for t in range(t_len) if raw_valid[t] and cand_rel[t] is not None]
    if not tracked_rels:
        return {
            "ok": False,
            "reason": raw_reasons[0] or "no_coherent_scanner_signal",
            "frontsPx": [None] * t_len,
            "progressPct": [None] * t_len,
            "confidences": confs,
            "valid": [False] * t_len,
            "reasons": raw_reasons,
        }

    min_f = min(tracked_rels)
    max_f = max(tracked_rels)
    span = max(1.0, max_f - min_f)

    # Check persistent mask reveal ONLY between tracked top and bottom extreme frames
    tracked_pairs = [(t, cand_rel[t]) for t in range(t_len) if raw_valid[t] and cand_rel[t] is not None]
    t_top = min(tracked_pairs, key=lambda pair: pair[1])[0]
    t_bot = max(tracked_pairs, key=lambda pair: pair[1])[0]
    mid_lo = int(round(min_f + span * 0.25))
    mid_hi = max(mid_lo + 1, int(round(min_f + span * 0.75)))
    persistent_delta = float(
        np.mean(np.abs(bgr_seq[t_bot, mid_lo:mid_hi] - bgr_seq[t_top, mid_lo:mid_hi])) / 255.0
    )
    mask_reveal = persistent_delta >= 0.06

    fronts_px: list[Optional[float]] = [
        round(origin_px + f, 2) if (raw_valid[t] and f is not None) else None
        for t, f in enumerate(cand_rel)
    ]
    pcts: list[Optional[float]] = [
        round(100.0 * (f - min_f) / span, 2) if (raw_valid[t] and f is not None) else None
        for t, f in enumerate(cand_rel)
    ]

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
        "confidences": confs,
        "valid": raw_valid,
        "reasons": raw_reasons,
    }


def _fit_monotonic_segment(
    times_ms: list[float],
    values: list[float],
    frame_indices: list[int],
    start_idx: int,
    end_idx: int,
) -> dict[str, Any]:
    """
    Jointly fit (startMs, durationMs, easing) on a monotonic segment [start_idx..end_idx]
    consisting strictly of real tracked observations.
    """
    seg_t = times_ms[start_idx : end_idx + 1]
    seg_v = values[start_idx : end_idx + 1]
    seg_f = frame_indices[start_idx : end_idx + 1]
    n = len(seg_t)
    v0 = seg_v[0]
    v1 = seg_v[-1]
    delta = v1 - v0
    direction = "increasing" if delta >= 0 else "decreasing"

    if n < 3 or abs(delta) < 1e-3:
        return {
            "direction": "static",
            "startFrame": seg_f[0],
            "endFrame": seg_f[-1],
            "sourceStartMs": round(seg_t[0], 3),
            "sourceEndMs": round(seg_t[-1], 3),
            "durationMs": round(seg_t[-1] - seg_t[0], 3),
            "fromPx": round(v0, 2),
            "toPx": round(v1, 2),
            "spanPx": round(abs(delta), 2),
            "easingName": "static",
            "gsapEase": "none",
            "family": "static",
            "rmse": 0.0,
        }

    norm_v = [(v - v0) / delta for v in seg_v]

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
    start_cands = list(range(max(0, dep_idx - pad_start), dep_idx + 1))
    end_cands = list(range(arr_idx, min(n - 1, arr_idx + pad_end) + 1))

    best_score = float("inf")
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
            # Tiny tie-breaker prevents S-curves from padding into dead-flat holds on true linear ramps
            # without biasing gentle cosine/cubic turnarounds
            flat_pad = sum(1 for k in range(si, dep_idx) if norm_v[k] <= 0.002) + sum(
                1 for k in range(arr_idx + 1, ei + 1) if norm_v[k] >= 0.998
            )
            stretch_pen = 0.0005 * flat_pad / float(max(1, n))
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
                fam_pen = 0.0 if family == "linear" else 0.0008
                score = rmse + fam_pen + stretch_pen
                if score < best_score - 1e-6:
                    best_score = score
                    best_res = (si, ei, name, gsap_ease, family, rmse)

    assert best_res is not None
    si, ei, name, gsap_ease, family, rmse = best_res
    return {
        "direction": direction,
        "startFrame": seg_f[si],
        "endFrame": seg_f[ei],
        "sourceStartMs": round(seg_t[si], 3),
        "sourceEndMs": round(seg_t[ei], 3),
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
    frame_indices: list[int],
    shot_start_ms: float,
) -> tuple[list[dict[str, Any]], str]:
    """
    Partition real tracked 1D observations into monotonic segments, recording BOTH
    sourceStartMs/sourceEndMs AND localStartMs/localEndMs (= source - shot_start_ms).
    """
    n = len(fronts_px)
    if n < 3:
        return [], "static"

    min_v = min(fronts_px)
    max_v = max(fronts_px)
    total_range = max_v - min_v
    if total_range < 4.0:
        return [], "static"

    smooth = _smooth_1d(np.array(fronts_px, dtype=np.float32), k=3).tolist()
    hyst = max(4.0, total_range * 0.08)

    turn_indices = [0]
    mode = 0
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
        fit = _fit_monotonic_segment(times_ms, fronts_px, frame_indices, a, b)
        src_start = fit["sourceStartMs"]
        src_end = fit["sourceEndMs"]
        loc_start = round(src_start - shot_start_ms, 3)
        loc_end = round(src_end - shot_start_ms, 3)
        segments.append(
            {
                "index": len(segments),
                "direction": fit["direction"],
                "startFrame": fit["startFrame"],
                "endFrame": fit["endFrame"],
                "startMs": src_start,
                "endMs": src_end,
                "sourceStartMs": src_start,
                "sourceEndMs": src_end,
                "localStartMs": loc_start,
                "localEndMs": loc_end,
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


def _estimate_last_frame_duration_ms(timestamps_ms: list[float], nominal_fps: float) -> tuple[float, bool]:
    """
    Compute trailing last-frame duration from real PTS intervals and detect VFR.
    For CFR 25fps: 40.0ms. For VFR: median valid positive frame delta (or trailing positive delta if stable).
    """
    dts = [
        round(timestamps_ms[i] - timestamps_ms[i - 1], 4)
        for i in range(1, len(timestamps_ms))
        if timestamps_ms[i] > timestamps_ms[i - 1] + 1e-6
    ]
    if not dts:
        fallback = round(1000.0 / nominal_fps, 3) if nominal_fps > 0 else 40.0
        return fallback, False
    med_dt = float(np.median(dts))
    # Detect VFR: spread > 15% of median frame interval across non-outlier intervals
    p10 = float(np.percentile(dts, 10))
    p90 = float(np.percentile(dts, 90))
    is_vfr = len(dts) >= 4 and ((p90 - p10) / max(1e-3, med_dt) > 0.15)
    # Use trailing interval if close to normal VFR cadence, else median to avoid drop-frame skew
    tail_dt = dts[-1]
    last_dur = tail_dt if (0.5 * med_dt <= tail_dt <= 1.5 * med_dt) else med_dt
    return round(last_dur, 3), is_vfr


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

    cap = cv2.VideoCapture(abs_path)
    if not cap.isOpened():
        raise RuntimeError(f"OpenCV failed to open video: {abs_path}")
    nominal_fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
    width = int(round(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0))
    height = int(round(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0))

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

    vid_last_frame_dur_ms, is_vfr = _estimate_last_frame_duration_ms(timestamps_ms, nominal_fps)
    pts_span_ms = round(timestamps_ms[-1] - timestamps_ms[0], 3) if frame_count > 1 else 0.0
    total_video_duration_ms = round(pts_span_ms + vid_last_frame_dur_ms, 3)
    measured_fps = round(((frame_count - 1) * 1000.0 / pts_span_ms), 3) if pts_span_ms > 0 else nominal_fps

    # Resolve active shot range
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

    shot_timestamps = timestamps_ms[shot_start : shot_end + 1]
    shot_last_frame_dur_ms, shot_is_vfr = _estimate_last_frame_duration_ms(shot_timestamps, nominal_fps)
    shot_source_start_ms = timestamps_ms[shot_start]
    shot_source_last_frame_ms = timestamps_ms[shot_end]
    # True inclusive shot end: either next shot's first frame PTS (if contiguous) or lastFrameStart + lastFrameDuration
    if shot_end + 1 < frame_count and timestamps_ms[shot_end + 1] > shot_source_last_frame_ms:
        next_gap = round(timestamps_ms[shot_end + 1] - shot_source_last_frame_ms, 3)
        if 0.25 * shot_last_frame_dur_ms <= next_gap <= 2.5 * shot_last_frame_dur_ms:
            shot_last_frame_dur_ms = next_gap
    shot_source_end_ms = round(shot_source_last_frame_ms + shot_last_frame_dur_ms, 3)
    shot_duration_ms = round(shot_source_end_ms - shot_source_start_ms, 3)

    rx, ry, rw, rh = roi if roi is not None else (0, 0, width, height)
    if rx < 0 or ry < 0 or rx + rw > width or ry + rh > height:
        raise ValueError(f"--roi {rx},{ry},{rw},{rh} exceeds video bounds {width}x{height}")

    resolved_kind = kind
    if resolved_kind == "auto":
        aspect = rw / float(max(1, rh))
        resolved_kind = "progress-bar" if (aspect >= 2.5 or aspect <= 0.4) else "scanner-sweep"

    resolved_axis = axis
    if resolved_axis == "auto":
        if resolved_kind == "progress-bar":
            resolved_axis = "x" if rw >= rh else "y"
        else:
            resolved_axis = "y" if rh >= rw else "x"

    strip_mode = "center" if resolved_kind == "progress-bar" else "trimmed"

    # Streaming pass to collect compact profiles strictly inside [shot_start..shot_end]
    cap = cv2.VideoCapture(abs_path)
    bgr_list: list[Any] = []
    luma_list: list[Any] = []
    chroma_list: list[Any] = []
    int2d_list: list[Any] = []
    shot_times_ms: list[float] = []
    idx = 0
    try:
        while True:
            ok, frame = cap.read()
            if not ok or frame is None:
                break
            if shot_start <= idx <= shot_end:
                patch = frame[ry : ry + rh, rx : rx + rw]
                b1, l1, c1, i2d = _trimmed_axis_profile(patch, resolved_axis, strip_mode)
                bgr_list.append(b1)
                luma_list.append(l1)
                chroma_list.append(c1)
                int2d_list.append(i2d)
                shot_times_ms.append(timestamps_ms[idx])
            if idx > shot_end:
                break
            idx += 1
    finally:
        cap.release()

    bgr_seq = np.stack(bgr_list, axis=0)
    luma_seq = np.stack(luma_list, axis=0)
    chroma_seq = np.stack(chroma_list, axis=0)
    int2d_seq = np.stack(int2d_list, axis=0)
    origin_px = float(rx if resolved_axis == "x" else ry)

    if resolved_kind == "progress-bar":
        det = _detect_progress_bar_series(bgr_seq, luma_seq, chroma_seq, origin_px, anchor_hint=anchor)
    else:
        det = _detect_scanner_sweep_series(bgr_seq, luma_seq, chroma_seq, int2d_seq, origin_px)

    raw_fronts: list[Optional[float]] = det["frontsPx"]
    raw_pcts: list[Optional[float]] = det["progressPct"]
    raw_confs: list[float] = det["confidences"]
    raw_valid: list[bool] = det["valid"]
    raw_reasons: list[Optional[str]] = det["reasons"]

    statuses, final_fronts, predicted_fronts, reasons = _classify_frame_states(
        raw_fronts=raw_fronts,
        raw_confs=raw_confs,
        raw_valid=raw_valid,
        raw_reasons=raw_reasons,
        max_brief_gap=2,
    )

    # Compute instantaneous velocity strictly across consecutive `tracked` observations
    shot_n = shot_end - shot_start + 1
    vels_px: list[Optional[float]] = [None] * shot_n
    tracked_k = [k for k in range(shot_n) if statuses[k] == "tracked" and final_fronts[k] is not None]
    for pos_i, k in enumerate(tracked_k):
        if len(tracked_k) < 2:
            vels_px[k] = 0.0
        elif pos_i == 0:
            kn = tracked_k[1]
            dt = max(1e-3, (shot_times_ms[kn] - shot_times_ms[k]) / 1000.0)
            vels_px[k] = round((final_fronts[kn] - final_fronts[k]) / dt, 2)  # type: ignore[operator]
        elif pos_i == len(tracked_k) - 1:
            kp = tracked_k[-2]
            dt = max(1e-3, (shot_times_ms[k] - shot_times_ms[kp]) / 1000.0)
            vels_px[k] = round((final_fronts[k] - final_fronts[kp]) / dt, 2)  # type: ignore[operator]
        else:
            kp, kn = tracked_k[pos_i - 1], tracked_k[pos_i + 1]
            dt = max(1e-3, (shot_times_ms[kn] - shot_times_ms[kp]) / 1000.0)
            vels_px[k] = round((final_fronts[kn] - final_fronts[kp]) / dt, 2)  # type: ignore[operator]

    # Segment motion strictly from real `tracked` observations (never predicted/unknown!)
    tracked_times = [shot_times_ms[k] for k in tracked_k]
    tracked_fronts = [float(final_fronts[k]) for k in tracked_k]  # type: ignore[arg-type]
    tracked_pcts = [float(raw_pcts[k]) if raw_pcts[k] is not None else 0.0 for k in tracked_k]
    tracked_frames_abs = [shot_start + k for k in tracked_k]

    if tracked_fronts:
        segments, pattern = segment_motion_series(
            tracked_times, tracked_fronts, tracked_pcts, tracked_frames_abs, shot_start_ms=shot_source_start_ms
        )
    else:
        segments, pattern = [], "untracked"

    # Build full-video observations with BOTH sourceTimeMs & localTimeMs and honest statuses
    observations: list[dict[str, Any]] = []
    status_counts = {"tracked": 0, "predicted": 0, "unknown": 0, "shot_outside": 0}
    for f in range(frame_count):
        src_t = timestamps_ms[f]
        if shot_start <= f <= shot_end:
            k = f - shot_start
            st = statuses[k]
            status_counts[st] += 1
            loc_t = round(src_t - shot_source_start_ms, 3)
            fpx = final_fronts[k]
            observations.append(
                {
                    "frame": f,
                    "tMs": src_t,
                    "sourceTimeMs": src_t,
                    "localTimeMs": loc_t,
                    "frontPx": fpx,
                    "frontRelPx": round(fpx - origin_px, 2) if fpx is not None else None,
                    "predictedFrontPx": predicted_fronts[k],
                    "progressPct": raw_pcts[k] if st == "tracked" else None,
                    "velocityPxPerS": vels_px[k],
                    "confidence": raw_confs[k],
                    "rawConfidence": raw_confs[k],
                    "status": st,
                    "reason": reasons[k],
                }
            )
        else:
            status_counts["shot_outside"] += 1
            observations.append(
                {
                    "frame": f,
                    "tMs": src_t,
                    "sourceTimeMs": src_t,
                    "localTimeMs": None,
                    "frontPx": None,
                    "frontRelPx": None,
                    "predictedFrontPx": None,
                    "progressPct": None,
                    "velocityPxPerS": None,
                    "confidence": 0.0,
                    "rawConfidence": 0.0,
                    "status": "shot_outside",
                    "reason": "shot_boundary_outside",
                }
            )

    observed_frames = status_counts["tracked"]
    predicted_frames = status_counts["predicted"]
    unknown_frames = status_counts["unknown"]
    # P4-B03: Coverage counts strictly real `tracked` observations over the ENTIRE active shot (untrimmed)!
    active_shot_coverage = round(observed_frames / float(max(1, shot_n)), 4)
    full_video_coverage = round(observed_frames / float(max(1, frame_count)), 4)

    mask_reveal = bool(det.get("maskReveal", False))
    if resolved_kind == "progress-bar":
        primitive = "scaleX" if resolved_axis == "x" else "scaleY"
    else:
        primitive = "clip-path+beam" if mask_reveal else "beam-only"

    src_start_ms = segments[0]["sourceStartMs"] if segments else (tracked_times[0] if tracked_times else shot_source_start_ms)
    src_end_ms = segments[-1]["sourceEndMs"] if segments else (tracked_times[-1] if tracked_times else shot_source_last_frame_ms)
    loc_start_ms = round(src_start_ms - shot_source_start_ms, 3)
    loc_end_ms = round(src_end_ms - shot_source_start_ms, 3)
    primary_ease = segments[0]["easingName"] if segments else ("untracked" if not tracked_fronts else "static")
    primary_gsap = segments[0]["gsapEase"] if segments else "none"
    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)

    active_span_px = det.get("activeSpanPx") or {
        "start": round(origin_px, 2),
        "end": round(origin_px + (rw if resolved_axis == "x" else rh), 2),
        "lengthPx": rw if resolved_axis == "x" else rh,
    }
    tracked_confs = [raw_confs[k] for k in tracked_k]

    return {
        "schema": "reanimate.ui-motion.v2",
        "kind": resolved_kind,
        "axis": resolved_axis,
        "anchor": det.get("anchor", "start"),
        "pattern": pattern,
        "maskReveal": mask_reveal,
        "hyperframesPrimitive": primitive,
        "elapsedMs": elapsed_ms,
        "video": {
            "input": os.path.basename(abs_path),
            "width": width,
            "height": height,
            "nominalFps": round(nominal_fps, 3),
            "measuredFps": measured_fps,
            "frameCount": frame_count,
            "ptsSpanMs": pts_span_ms,
            "lastFrameDurationMs": vid_last_frame_dur_ms,
            "durationMs": pts_span_ms,
            "totalDurationMs": total_video_duration_ms,
            "isVariableFrameRate": is_vfr,
            "timestampSource": timestamp_source,
        },
        "roi": {"x": rx, "y": ry, "w": rw, "h": rh},
        "activeSpanPx": active_span_px,
        "activeShot": {
            "startFrame": shot_start,
            "endFrame": shot_end,
            "startMs": shot_source_start_ms,
            "endMs": shot_source_end_ms,
            "sourceStartMs": shot_source_start_ms,
            "sourceLastFrameMs": shot_source_last_frame_ms,
            "sourceEndMs": shot_source_end_ms,
            "lastFrameDurationMs": shot_last_frame_dur_ms,
            "durationMs": shot_duration_ms,
            "localStartMs": 0.0,
            "localEndMs": shot_duration_ms,
            "isVariableFrameRate": shot_is_vfr,
            "frameCount": shot_n,
            "totalVideoFrames": frame_count,
        },
        "summary": {
            "startMs": src_start_ms,
            "endMs": src_end_ms,
            "sourceStartMs": src_start_ms,
            "sourceEndMs": src_end_ms,
            "localStartMs": loc_start_ms,
            "localEndMs": loc_end_ms,
            "durationMs": round(src_end_ms - src_start_ms, 3),
            "minFrontPx": round(min(tracked_fronts), 2) if tracked_fronts else None,
            "maxFrontPx": round(max(tracked_fronts), 2) if tracked_fronts else None,
            "spanPx": round(max(tracked_fronts) - min(tracked_fronts), 2) if tracked_fronts else 0.0,
            "startPct": tracked_pcts[0] if tracked_pcts else None,
            "endPct": tracked_pcts[-1] if tracked_pcts else None,
            "segmentCount": len(segments),
            "turnCount": max(0, len(segments) - 1),
            "primaryEasing": primary_ease,
            "primaryGsapEase": primary_gsap,
            "meanConfidence": round(float(np.mean(raw_confs)), 4) if raw_confs else 0.0,
            "meanTrackedConfidence": round(float(np.mean(tracked_confs)), 4) if tracked_confs else 0.0,
            "observedFrames": observed_frames,
            "predictedFrames": predicted_frames,
            "unknownFrames": unknown_frames,
            "shotOutsideFrames": status_counts["shot_outside"],
            "statusCounts": status_counts,
            "activeShotCoverage": active_shot_coverage,
            "fullVideoCoverage": full_video_coverage,
            "coverageNote": "activeShotCoverage and fullVideoCoverage count strictly real `tracked` observations; `predicted` and `unknown` frames are excluded and activeShot is never shortened",
            "signalFailureReason": det.get("reason") if not det.get("ok") else None,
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

    # Export both source-time and local-time easing.ts series (strictly `tracked` observations!)
    series_src = [[o["sourceTimeMs"], o["frontPx"]] for o in result["observations"] if o["status"] == "tracked" and o["frontPx"] is not None]
    series_loc = [[o["localTimeMs"], o["frontPx"]] for o in result["observations"] if o["status"] == "tracked" and o["frontPx"] is not None and o["localTimeMs"] is not None]
    series_path = out_dir / "series-front.json"
    series_local_path = out_dir / "series-front-local.json"
    series_path.write_text(json.dumps(series_src) + "\n", encoding="utf-8")
    series_local_path.write_text(json.dumps(series_loc) + "\n", encoding="utf-8")

    sys.stdout.write(
        json.dumps(
            {
                "out": str(out_dir),
                "uiMotionFile": str(ui_motion_path),
                "seriesFile": str(series_path),
                "seriesLocalFile": str(series_local_path),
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
