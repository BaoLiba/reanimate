#!/usr/bin/env python3
"""
Optional OpenCV single-target video motion tracker for BaoLiba Reanimate (P1).

Streams video frames with O(1) frame memory (no full-video preload), reads real video timestamps
(via FFmpeg showinfo PTS when provided, or OpenCV CAP_PROP_POS_MSEC), tracks a single target
initialized from --roi x,y,w,h using normalized cross-correlation with subpixel peak refinement,
reports per-frame confidence, marks lost/occluded frames as "unknown" (null coordinates, never
zero-filled), and exports:
  - video-track.json  (full metadata, coordinate system, fps, dropped frames, per-frame confidence)
  - track.json        (capture.ts-compatible track for easing.ts --track)
  - series-<prop>.json ([[t_ms, value], ...] for easing.ts --series)
"""

from __future__ import annotations

import argparse
import ctypes
import json
import math
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Optional

# Ensure UTF-8 stdout/stderr regardless of Windows console/locale code page (e.g. CP1252 on CI runners).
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
                "hint": "Install optional tracking deps: python -m pip install opencv-python numpy",
            },
            ensure_ascii=False,
        )
        + "\n"
    )
    sys.exit(2)


def get_peak_memory_mb() -> Optional[float]:
    """Return process peak RSS / working set in MiB using OS primitives (no extra dependencies)."""
    try:
        if sys.platform == "win32":
            class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
                _fields_ = [
                    ("cb", ctypes.c_uint32),
                    ("PageFaultCount", ctypes.c_uint32),
                    ("PeakWorkingSetSize", ctypes.c_size_t),
                    ("WorkingSetSize", ctypes.c_size_t),
                    ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                    ("PagefileUsage", ctypes.c_size_t),
                    ("PeakPagefileUsage", ctypes.c_size_t),
                ]

            counters = PROCESS_MEMORY_COUNTERS()
            counters.cb = ctypes.sizeof(counters)
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.GetCurrentProcess.restype = ctypes.c_void_p
            get_mem = getattr(kernel32, "K32GetProcessMemoryInfo", None)
            if get_mem is None:
                psapi = ctypes.WinDLL("psapi", use_last_error=True)
                get_mem = psapi.GetProcessMemoryInfo
            get_mem.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32]
            get_mem.restype = ctypes.c_int
            handle = kernel32.GetCurrentProcess()
            if get_mem(handle, ctypes.byref(counters), counters.cb):
                return round(counters.PeakWorkingSetSize / (1024.0 * 1024.0), 2)
        else:
            import resource

            usage = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
            # macOS reports bytes, Linux reports KiB
            divisor = (1024.0 * 1024.0) if sys.platform == "darwin" else 1024.0
            return round(usage / divisor, 2)
    except Exception:
        return None
    return None


def parse_rect(raw: str, name: str) -> tuple[int, int, int, int]:
    parts = [p.strip() for p in raw.split(",")]
    if len(parts) != 4:
        raise ValueError(f"{name} must be x,y,w,h (got {raw!r})")
    x, y, w, h = (int(round(float(p))) for p in parts)
    if w <= 0 or h <= 0:
        raise ValueError(f"{name} width and height must be positive (got {w}x{h})")
    return x, y, w, h


def extract_pts_ms_with_ffmpeg(video_path: str, ffmpeg_bin: str) -> Optional[list[float]]:
    """Stream ffmpeg showinfo stderr line-by-line to extract per-frame presentation timestamps (ms)."""
    if not ffmpeg_bin or not os.path.exists(ffmpeg_bin):
        return None
    cmd = [
        ffmpeg_bin,
        "-hide_banner",
        "-i",
        video_path,
        "-vf",
        "showinfo",
        "-an",
        "-f",
        "null",
        "-",
    ]
    pts_re = re.compile(r"pts_time:([-+]?\d+(?:\.\d+)?)")
    pts_ms: list[float] = []
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    assert proc.stderr is not None
    try:
        for line in proc.stderr:
            match = pts_re.search(line)
            if match:
                pts_ms.append(round(float(match.group(1)) * 1000.0, 3))
    finally:
        proc.stderr.close()
        rc = proc.wait()
    if rc != 0:
        return None
    return pts_ms if pts_ms else None


def subpixel_offset(patch_3x3: Any) -> tuple[float, float]:
    """2D separable quadratic peak interpolation around the maximum of a 3x3 response patch."""
    if patch_3x3.shape != (3, 3):
        return 0.0, 0.0
    dx = 0.0
    dy = 0.0
    denom_x = float(patch_3x3[1, 0] - 2.0 * patch_3x3[1, 1] + patch_3x3[1, 2])
    if abs(denom_x) > 1e-9:
        dx = 0.5 * float(patch_3x3[1, 0] - patch_3x3[1, 2]) / denom_x
        dx = max(-0.5, min(0.5, dx))
    denom_y = float(patch_3x3[0, 1] - 2.0 * patch_3x3[1, 1] + patch_3x3[2, 1])
    if abs(denom_y) > 1e-9:
        dy = 0.5 * float(patch_3x3[0, 1] - patch_3x3[2, 1]) / denom_y
        dy = max(-0.5, min(0.5, dy))
    return dx, dy


def match_template_multichannel(search_bgr: Any, tmpl_bgr: Any) -> tuple[float, float, float]:
    """
    Match template inside search_bgr using BGR-averaged TM_CCOEFF_NORMED.
    Returns (best_x_rel, best_y_rel, confidence in [0, 1]).
    """
    sh, sw = search_bgr.shape[:2]
    th, tw = tmpl_bgr.shape[:2]
    if sh < th or sw < tw:
        return 0.0, 0.0, 0.0

    # Handle constant/flat template safely (TM_CCOEFF_NORMED can return NaN or 0 on zero variance)
    if float(np.std(tmpl_bgr)) < 1e-3:
        return 0.0, 0.0, 0.0

    # Combine normalized cross-correlation across BGR channels (tracks color AND luminance)
    resp_sum = None
    valid_channels = 0
    for c in range(3):
        tc = tmpl_bgr[:, :, c]
        if float(np.std(tc)) < 1e-3:
            continue
        sc = search_bgr[:, :, c]
        r = cv2.matchTemplate(sc, tc, cv2.TM_CCOEFF_NORMED)
        r = np.nan_to_num(r, nan=-1.0, posinf=-1.0, neginf=-1.0)
        resp_sum = r if resp_sum is None else (resp_sum + r)
        valid_channels += 1

    if resp_sum is None or valid_channels == 0:
        return 0.0, 0.0, 0.0

    resp = resp_sum / float(valid_channels)
    _, max_val, _, max_loc = cv2.minMaxLoc(resp)
    mx, my = max_loc

    # Also penalize severe mean-color shift (e.g., template matched a different-colored silhouette)
    cand = search_bgr[my : my + th, mx : mx + tw]
    if cand.shape == tmpl_bgr.shape:
        mean_diff = float(np.mean(np.abs(cand.astype(np.float32) - tmpl_bgr.astype(np.float32)))) / 255.0
        color_factor = max(0.0, 1.0 - mean_diff * 2.0)
        confidence = float(max(0.0, min(1.0, max_val * color_factor)))
    else:
        confidence = float(max(0.0, min(1.0, max_val)))

    # Subpixel refinement around integer peak
    sx, sy = 0.0, 0.0
    rh, rw = resp.shape
    if 1 <= mx < rw - 1 and 1 <= my < rh - 1:
        sx, sy = subpixel_offset(resp[my - 1 : my + 2, mx - 1 : mx + 2])

    return float(mx) + sx, float(my) + sy, confidence


def detect_dropped_frames(timestamps_ms: list[float], nominal_fps: float) -> list[dict[str, Any]]:
    if len(timestamps_ms) < 2 or nominal_fps <= 0:
        return []
    expected_dt = 1000.0 / nominal_fps
    dropped: list[dict[str, Any]] = []
    for i in range(1, len(timestamps_ms)):
        dt = timestamps_ms[i] - timestamps_ms[i - 1]
        if dt > expected_dt * 1.5:
            missing = max(1, int(round(dt / expected_dt)) - 1)
            dropped.append(
                {
                    "afterFrame": i - 1,
                    "beforeFrame": i,
                    "prevMs": round(timestamps_ms[i - 1], 3),
                    "currMs": round(timestamps_ms[i], 3),
                    "gapMs": round(dt, 3),
                    "estimatedMissingFrames": missing,
                }
            )
    return dropped


def compute_motion_window(observations: list[dict[str, Any]], move_eps_px: float = 0.5) -> dict[str, Any]:
    tracked = [o for o in observations if o["status"] == "tracked"]
    if len(tracked) < 2:
        return {
            "firstFrame": None,
            "lastFrame": None,
            "startMs": None,
            "endMs": None,
            "durationMs": 0.0,
        }
    x0, y0 = tracked[0]["x"], tracked[0]["y"]
    x_end, y_end = tracked[-1]["x"], tracked[-1]["y"]

    first_idx: Optional[int] = None
    for i in range(1, len(tracked)):
        dist = math.hypot(tracked[i]["x"] - x0, tracked[i]["y"] - y0)
        if dist > move_eps_px:
            first_idx = i
            break

    last_idx: Optional[int] = None
    for i in range(len(tracked) - 2, -1, -1):
        dist = math.hypot(tracked[i]["x"] - x_end, tracked[i]["y"] - y_end)
        if dist > move_eps_px:
            last_idx = min(len(tracked) - 1, i + 1)
            break

    if first_idx is None or last_idx is None:
        return {
            "firstFrame": None,
            "lastFrame": None,
            "startMs": None,
            "endMs": None,
            "durationMs": 0.0,
        }

    # Departure occurs between tracked[first_idx - 1] and tracked[first_idx]
    start_obs = tracked[first_idx - 1]
    end_obs = tracked[last_idx]
    return {
        "firstFrame": start_obs["frame"],
        "lastFrame": end_obs["frame"],
        "startMs": round(start_obs["tMs"], 3),
        "endMs": round(end_obs["tMs"], 3),
        "durationMs": round(end_obs["tMs"] - start_obs["tMs"], 3),
    }


def collect_tracking_breaks(observations: list[dict[str, Any]]) -> list[dict[str, Any]]:
    breaks: list[dict[str, Any]] = []
    cur_start: Optional[dict[str, Any]] = None
    prev: Optional[dict[str, Any]] = None
    for obs in observations:
        if obs["status"] != "tracked":
            if cur_start is None:
                cur_start = obs
        else:
            if cur_start is not None and prev is not None:
                breaks.append(
                    {
                        "fromFrame": cur_start["frame"],
                        "toFrame": prev["frame"],
                        "fromMs": cur_start["tMs"],
                        "toMs": prev["tMs"],
                        "lostCount": prev["frame"] - cur_start["frame"] + 1,
                    }
                )
                cur_start = None
        prev = obs
    if cur_start is not None and prev is not None:
        breaks.append(
            {
                "fromFrame": cur_start["frame"],
                "toFrame": prev["frame"],
                "fromMs": cur_start["tMs"],
                "toMs": prev["tMs"],
                "lostCount": prev["frame"] - cur_start["frame"] + 1,
            }
        )
    return breaks


def sample_init_template(video_path: str, init_frame: int, rx: int, ry: int, rw: int, rh: int) -> tuple[Any, int, int]:
    """Extract the template patch at init_frame > 0 with O(1) frame memory."""
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        raise RuntimeError(f"OpenCV failed to open video: {video_path}")
    try:
        idx = 0
        while True:
            ok, frame = cap.read()
            if not ok or frame is None:
                raise ValueError(f"--init-frame {init_frame} out of range (decoded {idx} frames)")
            if idx == init_frame:
                h, w = frame.shape[:2]
                if rx < 0 or ry < 0 or rx + rw > w or ry + rh > h:
                    raise ValueError(f"--roi {rx},{ry},{rw},{rh} exceeds video bounds {w}x{h}")
                return frame[ry : ry + rh, rx : rx + rw].copy(), w, h
            idx += 1
    finally:
        cap.release()


def classify_unknown_and_shot_coverage(
    observations: list[dict[str, Any]],
    init_frame: int,
    shot_info: Optional[dict[str, Any]],
) -> tuple[Optional[dict[str, Any]], Optional[dict[str, Any]], dict[str, int]]:
    """
    P4-1 / P4-B03: Annotate every observation with shotIndex and classify unknown frames into:
      - shot_boundary_outside:        frame belongs to a different shot than init_frame's shot (from shot detector)
      - target_not_appeared_inferred: inside active shot, before target first becomes tracked
                                      (inferred from temporal position only, NOT physical presence detection)
      - target_occluded_inferred:     inside active shot, temporary loss between first and last tracked frame
                                      (inferred from temporal recovery only, NOT physical occlusion recognition)
      - tracking_failed:              inside active shot, unrecovered loss (tail loss or no sustained lock)

    Preserves full-video trackingRatio AND reports activeShot coverage over the ENTIRE detected shot
    (NEVER trimming tracking_failed frames post-hoc to inflate coverage).
    """
    frame_count = len(observations)
    shots = (shot_info or {}).get("shots") or [
        {
            "shotIndex": 0,
            "startFrame": 0,
            "endFrame": max(0, frame_count - 1),
            "startMs": observations[0]["tMs"] if observations else 0.0,
            "endMs": observations[-1]["tMs"] if observations else 0.0,
            "durationMs": (observations[-1]["tMs"] - observations[0]["tMs"]) if frame_count > 1 else 0.0,
            "frameCount": frame_count,
            "startConfidence": 1.0,
        }
    ]

    # Map frame -> shotIndex
    frame_to_shot: dict[int, int] = {}
    init_shot = shots[0]
    for s in shots:
        for f in range(s["startFrame"], s["endFrame"] + 1):
            frame_to_shot[f] = s["shotIndex"]
        if s["startFrame"] <= init_frame <= s["endFrame"]:
            init_shot = s

    s_start = int(init_shot["startFrame"])
    s_end = int(init_shot["endFrame"])
    in_shot_tracked = [
        o["frame"]
        for o in observations
        if s_start <= o["frame"] <= s_end and o["status"] == "tracked"
    ]
    first_in_shot = in_shot_tracked[0] if in_shot_tracked else None
    last_in_shot = in_shot_tracked[-1] if in_shot_tracked else None

    reason_counts = {
        "shot_boundary_outside": 0,
        "target_not_appeared_inferred": 0,
        "target_occluded_inferred": 0,
        "tracking_failed": 0,
    }
    shot_reason_counts = {
        "target_not_appeared_inferred": 0,
        "target_occluded_inferred": 0,
        "tracking_failed": 0,
    }

    for o in observations:
        f = int(o["frame"])
        o["shotIndex"] = frame_to_shot.get(f, 0)
        if o["status"] == "tracked":
            o["reason"] = None
            o["reasonBasis"] = None
            continue
        if f < s_start or f > s_end:
            reason = "shot_boundary_outside"
            basis = "shot_boundary_detector"
        elif first_in_shot is None or len(in_shot_tracked) <= 1:
            reason = "tracking_failed"
            basis = "temporal_position_inferred"
        elif f < first_in_shot:
            reason = "target_not_appeared_inferred"
            basis = "temporal_position_inferred"
        elif f > last_in_shot:
            reason = "tracking_failed"
            basis = "temporal_position_inferred"
        else:
            reason = "target_occluded_inferred"
            basis = "temporal_position_inferred"
        o["reason"] = reason
        o["reasonBasis"] = basis
        reason_counts[reason] += 1
        if reason in shot_reason_counts:
            shot_reason_counts[reason] += 1

    shot_frame_count = max(1, s_end - s_start + 1)
    shot_tracked_count = len(in_shot_tracked)
    shot_unknown_count = shot_frame_count - shot_tracked_count

    active_shot_summary = {
        "shotIndex": int(init_shot["shotIndex"]),
        "startFrame": s_start,
        "endFrame": s_end,
        "startMs": init_shot["startMs"],
        "endMs": init_shot["endMs"],
        "durationMs": round(float(init_shot["endMs"]) - float(init_shot["startMs"]), 3),
        "frameCount": shot_frame_count,
        "trackedFrames": shot_tracked_count,
        "unknownFrames": shot_unknown_count,
        "coverage": round(shot_tracked_count / float(shot_frame_count), 4),
        "unknownReasonCounts": shot_reason_counts,
        "reasonInferenceNote": "target_not_appeared_inferred and target_occluded_inferred are inferred strictly from temporal tracking order inside the shot, not physical occlusion recognition",
        "basis": "auto-detected-shot-boundary-untrimmed",
    }

    # Effective action interval: spans from first appearance inside the active shot through the end
    # of the active shot (so unrecovered tail tracking_failed frames remain honestly in the denominator!).
    eff_start = first_in_shot if first_in_shot is not None else s_start
    eff_end = s_end
    eff_frame_count = max(1, eff_end - eff_start + 1)
    eff_tracked = sum(
        1 for o in observations if eff_start <= o["frame"] <= eff_end and o["status"] == "tracked"
    )
    eff_unknown = eff_frame_count - eff_tracked
    effective_action = {
        "startFrame": eff_start,
        "endFrame": eff_end,
        "startMs": observations[eff_start]["tMs"] if observations else 0.0,
        "endMs": observations[eff_end]["tMs"] if observations else 0.0,
        "durationMs": round(observations[eff_end]["tMs"] - observations[eff_start]["tMs"], 3)
        if observations
        else 0.0,
        "frameCount": eff_frame_count,
        "trackedFrames": eff_tracked,
        "unknownFrames": eff_unknown,
        "coverage": round(eff_tracked / float(eff_frame_count), 4),
        "includesUnrecoveredTailLoss": shot_reason_counts["tracking_failed"] > 0,
        "basis": "first-appearance-to-shot-end-preserving-tail-failures",
    }

    return active_shot_summary, effective_action, reason_counts


def main() -> int:
    t_wall_start = time.perf_counter()
    parser = argparse.ArgumentParser(description="OpenCV single-target video motion tracker")
    parser.add_argument("--in", dest="input_path", required=True, help="Input video file path")
    parser.add_argument("--roi", required=True, help="Initial target ROI x,y,w,h in source pixels")
    parser.add_argument("--out", required=True, help="Output directory")
    parser.add_argument("--search-region", default=None, help="Optional restricted search region x,y,w,h")
    parser.add_argument("--search-margin", type=int, default=64, help="Local search margin (px) around last tracked box; <=0 searches whole region")
    parser.add_argument("--init-frame", type=int, default=0, help="0-based frame index where --roi is sampled (default: 0)")
    parser.add_argument("--min-confidence", type=float, default=0.65, help="Minimum confidence [0..1] to accept observation (default: 0.65)")
    parser.add_argument("--selector", default="#target", help="Selector name written into track.json (default: #target)")
    parser.add_argument("--prop", default="x", choices=["x", "y", "cx", "cy", "dx", "dy"], help="Property for easing.ts --series export (default: x)")
    parser.add_argument("--ffmpeg", default=None, help="Path to ffmpeg binary for exact PTS extraction")
    parser.add_argument("--no-detect-shots", action="store_true", help="Disable P4-1 automatic shot boundary detection")
    parser.add_argument("--min-shot-frames", type=int, default=6, help="Minimum frames between consecutive shot cuts")
    parser.add_argument("--print-series", action="store_true", help="Print easing.ts --series JSON array to stdout instead of summary")
    args = parser.parse_args()

    video_path = os.path.abspath(args.input_path)
    if not os.path.exists(video_path):
        sys.stderr.write(f"Input video not found: {video_path}\n")
        return 1

    if args.init_frame < 0:
        sys.stderr.write(f"--init-frame must be >= 0 (got {args.init_frame})\n")
        return 1

    rx, ry, rw, rh = parse_rect(args.roi, "--roi")
    search_region = parse_rect(args.search_region, "--search-region") if args.search_region else None

    # Pre-read exact PTS timestamps with streaming ffmpeg showinfo when available
    ffmpeg_pts = extract_pts_ms_with_ffmpeg(video_path, args.ffmpeg) if args.ffmpeg else None

    template: Any = None
    width = 0
    height = 0
    if args.init_frame > 0:
        try:
            template, width, height = sample_init_template(video_path, args.init_frame, rx, ry, rw, rh)
        except (RuntimeError, ValueError) as exc:
            sys.stderr.write(f"{exc}\n")
            return 1

    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        sys.stderr.write(f"OpenCV failed to open video: {video_path}\n")
        return 1

    nominal_fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
    if width <= 0 or height <= 0:
        width = int(round(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0))
        height = int(round(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0))

    last_x = float(rx)
    last_y = float(ry)
    origin_x = float(rx)
    origin_y = float(ry)
    gx0, gy0, gx1, gy1 = 0, 0, 0, 0

    cv_pos_ms: list[float] = []
    observations: list[dict[str, Any]] = []
    frame_idx = 0

    try:
        while True:
            ok, frame = cap.read()
            if not ok or frame is None:
                break
            cv_pos_ms.append(float(cap.get(cv2.CAP_PROP_POS_MSEC)))

            if frame_idx == 0:
                fh, fw = frame.shape[:2]
                if width <= 0 or height <= 0:
                    width, height = fw, fh
                if rx < 0 or ry < 0 or rx + rw > width or ry + rh > height:
                    sys.stderr.write(f"--roi {rx},{ry},{rw},{rh} exceeds video bounds {width}x{height}\n")
                    return 1
                if search_region is not None:
                    gx0 = max(0, search_region[0])
                    gy0 = max(0, search_region[1])
                    gx1 = min(width, search_region[0] + search_region[2])
                    gy1 = min(height, search_region[1] + search_region[3])
                else:
                    gx0, gy0, gx1, gy1 = 0, 0, width, height
                if template is None:
                    template = frame[ry : ry + rh, rx : rx + rw].copy()

            if frame_idx == args.init_frame:
                bx, by, conf = float(rx), float(ry), 1.0
            else:
                # Try local search window first for speed/stability, fallback to full search region if low confidence
                best = (0.0, 0.0, 0.0)
                if args.search_margin > 0:
                    lx0 = max(gx0, int(math.floor(last_x)) - args.search_margin)
                    ly0 = max(gy0, int(math.floor(last_y)) - args.search_margin)
                    lx1 = min(gx1, int(math.ceil(last_x)) + rw + args.search_margin)
                    ly1 = min(gy1, int(math.ceil(last_y)) + rh + args.search_margin)
                    if lx1 - lx0 >= rw and ly1 - ly0 >= rh:
                        rx_rel, ry_rel, rconf = match_template_multichannel(frame[ly0:ly1, lx0:lx1], template)
                        best = (lx0 + rx_rel, ly0 + ry_rel, rconf)

                if best[2] < args.min_confidence:
                    fx_rel, fy_rel, fconf = match_template_multichannel(frame[gy0:gy1, gx0:gx1], template)
                    if fconf > best[2]:
                        best = (gx0 + fx_rel, gy0 + fy_rel, fconf)

                bx, by, conf = best

            if conf >= args.min_confidence:
                last_x, last_y = bx, by
                dx = bx - origin_x
                dy = by - origin_y
                observations.append(
                    {
                        "frame": frame_idx,
                        "tMs": 0.0,
                        "x": round(bx, 2),
                        "y": round(by, 2),
                        "w": rw,
                        "h": rh,
                        "cx": round(bx + rw / 2.0, 2),
                        "cy": round(by + rh / 2.0, 2),
                        "dx": round(dx, 2),
                        "dy": round(dy, 2),
                        "confidence": round(conf, 4),
                        "status": "tracked",
                    }
                )
            else:
                # Tracking interrupted: explicitly mark unknown with null coordinates, never zero-fill.
                observations.append(
                    {
                        "frame": frame_idx,
                        "tMs": 0.0,
                        "x": None,
                        "y": None,
                        "w": None,
                        "h": None,
                        "cx": None,
                        "cy": None,
                        "dx": None,
                        "dy": None,
                        "confidence": round(conf, 4),
                        "status": "unknown",
                    }
                )
            frame_idx += 1
    finally:
        cap.release()

    frame_count = len(observations)
    if frame_count == 0:
        sys.stderr.write(f"No frames decoded from video: {video_path}\n")
        return 1

    # Resolve real timestamps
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
                # Guard against backend EOF reset to 0.0
                timestamps_ms.append(round(timestamps_ms[-1] + expected_dt, 3))
                timestamp_source = "opencv_pos_msec_with_eof_guard"

    for i, t_ms in enumerate(timestamps_ms):
        observations[i]["tMs"] = t_ms

    duration_ms = round(timestamps_ms[-1] - timestamps_ms[0], 3) if frame_count > 1 else 0.0
    measured_fps = round(((frame_count - 1) * 1000.0 / duration_ms), 3) if duration_ms > 0 else nominal_fps
    effective_fps = nominal_fps if nominal_fps > 0 else measured_fps
    dropped_frames = detect_dropped_frames(timestamps_ms, effective_fps)

    # P4-1: Automatic shot boundary detection & unknown-frame reason classification
    shot_info: Optional[dict[str, Any]] = None
    if not args.no_detect_shots:
        try:
            script_dir = str(Path(__file__).resolve().parent)
            if script_dir not in sys.path:
                sys.path.insert(0, script_dir)
            from detect_shots import detect_shots_in_video  # type: ignore

            shot_info = detect_shots_in_video(
                video_path=video_path,
                ffmpeg_bin=args.ffmpeg,
                use_pyscenedetect=True,
                min_shot_frames=args.min_shot_frames,
                precomputed_timestamps_ms=timestamps_ms,
            )
        except Exception as exc:
            shot_info = {"schema": "reanimate.shots.v1", "error": str(exc), "cuts": [], "shots": []}

    active_shot_summary, effective_action, unknown_reason_counts = classify_unknown_and_shot_coverage(
        observations=observations,
        init_frame=args.init_frame,
        shot_info=shot_info,
    )

    tracked_obs = [o for o in observations if o["status"] == "tracked"]
    unknown_obs = [o for o in observations if o["status"] != "tracked"]
    disp_dx = round(tracked_obs[-1]["x"] - tracked_obs[0]["x"], 2) if len(tracked_obs) >= 2 else 0.0
    disp_dy = round(tracked_obs[-1]["y"] - tracked_obs[0]["y"], 2) if len(tracked_obs) >= 2 else 0.0
    disp_dist = round(math.hypot(disp_dx, disp_dy), 2)
    motion_win = compute_motion_window(observations)
    breaks = collect_tracking_breaks(observations)

    out_dir = Path(os.path.abspath(args.out))
    out_dir.mkdir(parents=True, exist_ok=True)

    elapsed_ms = round((time.perf_counter() - t_wall_start) * 1000.0, 1)
    peak_mem_mb = get_peak_memory_mb()

    # 1. video-track.json (full structured output)
    video_track = {
        "kind": "video-track",
        "tracker": {
            "backend": "opencv-template-ncc-subpixel",
            "decodeMode": "streaming-single-frame",
            "opencvVersion": cv2.__version__,
            "minConfidence": args.min_confidence,
            "searchRegion": {"x": gx0, "y": gy0, "w": gx1 - gx0, "h": gy1 - gy0},
            "searchMarginPx": args.search_margin,
            "elapsedMs": elapsed_ms,
            "peakMemoryMb": peak_mem_mb,
        },
        "coordinateSystem": {
            "origin": "top-left",
            "xAxis": "right",
            "yAxis": "down",
            "positionUnit": "px",
            "timeUnit": "ms",
        },
        "video": {
            "input": os.path.basename(video_path),
            "width": width,
            "height": height,
            "nominalFps": round(nominal_fps, 3),
            "measuredFps": measured_fps,
            "frameCount": frame_count,
            "durationMs": duration_ms,
            "timestampSource": timestamp_source,
            "droppedFrameCount": sum(d["estimatedMissingFrames"] for d in dropped_frames),
            "droppedFrames": dropped_frames,
        },
        "roi": {"x": rx, "y": ry, "w": rw, "h": rh, "initFrame": args.init_frame},
        "shots": shot_info,
        "summary": {
            "trackedFrames": len(tracked_obs),
            "unknownFrames": len(unknown_obs),
            "trackingRatio": round(len(tracked_obs) / float(frame_count), 4),
            "unknownReasonCounts": unknown_reason_counts,
            "activeShot": active_shot_summary,
            "effectiveActionInterval": effective_action,
            "minConfidence": round(min((o["confidence"] for o in observations), default=0.0), 4),
            "meanTrackedConfidence": round(
                sum(o["confidence"] for o in tracked_obs) / float(len(tracked_obs)), 4
            )
            if tracked_obs
            else 0.0,
            "displacement": {"dx": disp_dx, "dy": disp_dy, "distancePx": disp_dist},
            "motionWindow": motion_win,
            "trackingBreaks": breaks,
        },
        "observations": observations,
    }
    video_track_path = out_dir / "video-track.json"
    video_track_path.write_text(json.dumps(video_track, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    # 2. series-<prop>.json (directly readable by easing.ts --series; skips unknown frames)
    series_pairs = [[o["tMs"], o[args.prop]] for o in observations if o["status"] == "tracked" and o[args.prop] is not None]
    series_path = out_dir / f"series-{args.prop}.json"
    series_path.write_text(json.dumps(series_pairs) + "\n", encoding="utf-8")

    # 3. track.json (compatible with capture.ts / easing.ts --track; null on unknown frames)
    samples = []
    for o in observations:
        if o["status"] == "tracked":
            el_val: Any = {
                "x": o["x"],
                "y": o["y"],
                "w": o["w"],
                "h": o["h"],
                "opacity": 1,
                "transform": f"matrix(1, 0, 0, 1, {o['dx']}, {o['dy']})",
                "confidence": o["confidence"],
                "status": "tracked",
            }
        else:
            el_val = None
        samples.append({"t": o["tMs"], "scrollY": 0, "els": {args.selector: el_val}})

    track_json = {
        "selectors": [args.selector],
        "playbackRate": 1,
        "source": "video-track",
        "coordinateSystem": video_track["coordinateSystem"],
        "note": "t in ms from video start; null element entries indicate unknown/lost tracking (never zero-filled)",
        "samples": samples,
    }
    track_path = out_dir / "track.json"
    track_path.write_text(json.dumps(track_json, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    if args.print_series:
        sys.stdout.write(json.dumps(series_pairs) + "\n")
    else:
        sys.stdout.write(
            json.dumps(
                {
                    "out": str(out_dir),
                    "videoTrackFile": str(video_track_path),
                    "trackFile": str(track_path),
                    "seriesFile": str(series_path),
                    "selector": args.selector,
                    "prop": args.prop,
                    "tracker": {
                        "decodeMode": "streaming-single-frame",
                        "elapsedMs": elapsed_ms,
                        "peakMemoryMb": peak_mem_mb,
                    },
                    "video": video_track["video"],
                    "summary": video_track["summary"],
                },
                indent=2,
                ensure_ascii=False,
            )
            + "\n"
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
