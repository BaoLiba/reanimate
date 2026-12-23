#!/usr/bin/env python3
"""
P4-1 Shot boundary detector for BaoLiba Reanimate.

Prefers PySceneDetect (scenedetect) when installed and fuses it with streaming O(1)-memory
OpenCV multi-cue detection (HSV histogram difference + Gaussian SSIM drop + frame motion jump)
so shot boundaries work reliably on both Windows and Linux with or without PySceneDetect.

Outputs structured shots.json with cut frame indices, real PTS timestamps, confidence scores,
signal breakdowns, and contiguous shot intervals.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Optional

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


def _extract_pts_ms_with_ffmpeg(video_path: str, ffmpeg_bin: Optional[str]) -> Optional[list[float]]:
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
            m = pts_re.search(line)
            if m:
                pts_ms.append(round(float(m.group(1)) * 1000.0, 3))
    finally:
        proc.stderr.close()
        rc = proc.wait()
    if rc != 0:
        return None
    return pts_ms if pts_ms else None


def _fast_ssim(gray_a: Any, gray_b: Any) -> float:
    """Wang et al. luminance/contrast/structure SSIM on downscaled grayscale frames."""
    a = gray_a.astype(np.float32)
    b = gray_b.astype(np.float32)
    c1 = (0.01 * 255.0) ** 2
    c2 = (0.03 * 255.0) ** 2
    mu_a = cv2.GaussianBlur(a, (7, 7), 1.5)
    mu_b = cv2.GaussianBlur(b, (7, 7), 1.5)
    mu_a2 = mu_a * mu_a
    mu_b2 = mu_b * mu_b
    mu_ab = mu_a * mu_b
    sigma_a2 = cv2.GaussianBlur(a * a, (7, 7), 1.5) - mu_a2
    sigma_b2 = cv2.GaussianBlur(b * b, (7, 7), 1.5) - mu_b2
    sigma_ab = cv2.GaussianBlur(a * b, (7, 7), 1.5) - mu_ab
    num = (2.0 * mu_ab + c1) * (2.0 * sigma_ab + c2)
    den = (mu_a2 + mu_b2 + c1) * (sigma_a2 + sigma_b2 + c2)
    ssim_map = num / np.maximum(den, 1e-6)
    val = float(np.mean(ssim_map))
    return max(-1.0, min(1.0, val))


def _hsv_hist(hsv_img: Any) -> Any:
    hist_hs = cv2.calcHist([hsv_img], [0, 1], None, [16, 16], [0, 180, 0, 256]).astype(np.float32)
    s_hs = float(np.sum(hist_hs))
    if s_hs > 1e-9:
        hist_hs /= s_hs
    hist_v = cv2.calcHist([hsv_img], [2], None, [16], [0, 256]).astype(np.float32)
    s_v = float(np.sum(hist_v))
    if s_v > 1e-9:
        hist_v /= s_v
    return hist_hs, hist_v


def _hist_diff(h1: tuple[Any, Any], h2: tuple[Any, Any]) -> float:
    hs_corr = float(cv2.compareHist(h1[0], h2[0], cv2.HISTCMP_CORREL))
    v_corr = float(cv2.compareHist(h1[1], h2[1], cv2.HISTCMP_CORREL))
    hs_diff = max(0.0, min(1.0, 1.0 - max(0.0, hs_corr)))
    v_diff = max(0.0, min(1.0, 1.0 - max(0.0, v_corr)))
    return 0.7 * hs_diff + 0.3 * v_diff


def _try_pyscenedetect_cuts(video_path: str, threshold: float = 27.0) -> tuple[bool, set[int], Optional[str]]:
    """Use PySceneDetect ContentDetector if installed; returns (available, cut_frame_set, version)."""
    try:
        import scenedetect  # type: ignore
        from scenedetect import ContentDetector, SceneManager, open_video  # type: ignore
    except Exception:
        return False, set(), None

    version = getattr(scenedetect, "__version__", "unknown")
    try:
        video = open_video(video_path)
        manager = SceneManager()
        manager.add_detector(ContentDetector(threshold=threshold))
        manager.detect_scenes(video=video, show_progress=False)
        scene_list = manager.get_scene_list()
        cuts: set[int] = set()
        for idx, (start_tc, _end_tc) in enumerate(scene_list):
            if idx == 0:
                continue
            fnum = getattr(start_tc, "frame_num", None)
            cuts.add(int(fnum if fnum is not None else start_tc.get_frames()))
        return True, cuts, str(version)
    except Exception:
        return True, set(), str(version)


def detect_shots_in_video(
    video_path: str,
    ffmpeg_bin: Optional[str] = None,
    use_pyscenedetect: bool = True,
    min_shot_frames: int = 6,
    hist_threshold: float = 0.34,
    ssim_drop_threshold: float = 0.45,
    motion_threshold: float = 0.14,
    pyscene_threshold: float = 27.0,
    precomputed_timestamps_ms: Optional[list[float]] = None,
) -> dict[str, Any]:
    """
    Detect shot boundaries in video_path with O(1) streaming frame memory.
    Combines PySceneDetect (if available) with HSV histogram diff, SSIM drop, and motion jump.
    """
    t0 = time.perf_counter()
    abs_path = os.path.abspath(video_path)
    if not os.path.exists(abs_path):
        raise FileNotFoundError(f"Input video not found: {abs_path}")

    pyscene_available = False
    pyscene_cuts: set[int] = set()
    pyscene_version: Optional[str] = None
    if use_pyscenedetect:
        pyscene_available, pyscene_cuts, pyscene_version = _try_pyscenedetect_cuts(
            abs_path, threshold=pyscene_threshold
        )

    ffmpeg_pts = (
        precomputed_timestamps_ms
        if precomputed_timestamps_ms is not None
        else (_extract_pts_ms_with_ffmpeg(abs_path, ffmpeg_bin) if ffmpeg_bin else None)
    )

    cap = cv2.VideoCapture(abs_path)
    if not cap.isOpened():
        raise RuntimeError(f"OpenCV failed to open video: {abs_path}")

    nominal_fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
    width = int(round(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0))
    height = int(round(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0))

    cv_pos_ms: list[float] = []
    pair_metrics: list[dict[str, Any]] = []
    window_metrics: list[dict[str, Any]] = []
    prev_gray: Any = None
    prev_hist: Optional[tuple[Any, Any]] = None
    ring_w = 6
    ring_grays: list[Any] = []
    ring_hists: list[tuple[Any, Any]] = []
    frame_idx = 0

    try:
        while True:
            ok, frame = cap.read()
            if not ok or frame is None:
                break
            cv_pos_ms.append(float(cap.get(cv2.CAP_PROP_POS_MSEC)))
            if frame_idx == 0 and (width <= 0 or height <= 0):
                height, width = frame.shape[:2]

            # Downscale to <=160px on long side for fast, noise-resistant multi-cue scoring
            fh, fw = frame.shape[:2]
            scale = min(1.0, 160.0 / float(max(fw, fh, 1)))
            if scale < 1.0:
                small = cv2.resize(
                    frame,
                    (max(16, int(round(fw * scale))), max(16, int(round(fh * scale)))),
                    interpolation=cv2.INTER_AREA,
                )
            else:
                small = frame

            gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
            hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV)
            cur_hist = _hsv_hist(hsv)

            if prev_gray is not None and prev_hist is not None:
                h_diff = _hist_diff(prev_hist, cur_hist)
                ssim_val = _fast_ssim(prev_gray, gray)
                ssim_drop = max(0.0, min(1.0, 1.0 - max(0.0, ssim_val)))
                motion_mad = float(np.mean(np.abs(gray.astype(np.float32) - prev_gray.astype(np.float32)))) / 255.0
                pair_metrics.append(
                    {
                        "frame": frame_idx,
                        "histDiff": h_diff,
                        "ssimDrop": ssim_drop,
                        "motionJump": motion_mad,
                        "pyscenedetect": frame_idx in pyscene_cuts,
                    }
                )
            if len(ring_grays) >= ring_w:
                h_w = _hist_diff(ring_hists[0], cur_hist)
                s_w = max(0.0, min(1.0, 1.0 - max(0.0, _fast_ssim(ring_grays[0], gray))))
                window_metrics.append({"frame": frame_idx, "startFrame": frame_idx - ring_w, "histDiffW": h_w, "ssimDropW": s_w})
                ring_grays.pop(0)
                ring_hists.pop(0)
            ring_grays.append(gray)
            ring_hists.append(cur_hist)
            prev_gray = gray
            prev_hist = cur_hist
            frame_idx += 1
    finally:
        cap.release()

    frame_count = frame_idx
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

    # Adaptive local baseline to avoid false cuts during continuous high-motion camera pans
    motions = [m["motionJump"] for m in pair_metrics]
    ssim_drops = [m["ssimDrop"] for m in pair_metrics]
    candidates: list[dict[str, Any]] = []

    for idx, pm in enumerate(pair_metrics):
        f = pm["frame"]
        h_diff = pm["histDiff"]
        s_drop = pm["ssimDrop"]
        m_jump = pm["motionJump"]
        py_hit = pm["pyscenedetect"]

        # Rolling neighborhood baseline (exclude ±1 around current frame)
        lo = max(0, idx - 8)
        hi = min(len(pair_metrics), idx + 9)
        nbr_m = [motions[k] for k in range(lo, hi) if abs(k - idx) > 1]
        nbr_s = [ssim_drops[k] for k in range(lo, hi) if abs(k - idx) > 1]
        base_m = float(np.median(nbr_m)) if nbr_m else 0.0
        base_s = float(np.median(nbr_s)) if nbr_s else 0.0

        motion_ratio = m_jump / max(0.015, base_m)
        ssim_spike = s_drop - base_s

        # Multi-cue decision: requires strong color/structure discontinuity OR PySceneDetect corroboration
        strong_cv_cut = (
            (h_diff >= hist_threshold and s_drop >= ssim_drop_threshold and m_jump >= motion_threshold * 0.75)
            or (s_drop >= 0.65 and m_jump >= motion_threshold and ssim_spike >= 0.25 and motion_ratio >= 2.0)
            or (h_diff >= 0.55 and s_drop >= 0.35 and ssim_spike >= 0.20)
        )
        pyscene_corroborated = py_hit and (
            (s_drop >= 0.30 and m_jump >= motion_threshold * 0.6)
            or (h_diff >= 0.22 and s_drop >= 0.28)
        )

        if strong_cv_cut or pyscene_corroborated:
            weighted = (
                0.42 * min(1.0, h_diff / 0.45)
                + 0.38 * min(1.0, s_drop / 0.60)
                + 0.20 * min(1.0, m_jump / 0.22)
                + (0.10 if py_hit else 0.0)
            )
            score = min(1.0, max(weighted, 0.75 * max(h_diff, s_drop)))
            candidates.append(
                {
                    "frame": f,
                    "tMs": timestamps_ms[f],
                    "prevFrame": f - 1,
                    "prevMs": timestamps_ms[f - 1],
                    "transitionType": "hard_cut",
                    "confidence": round(score, 4),
                    "signals": {
                        "histDiff": round(h_diff, 4),
                        "ssimDrop": round(s_drop, 4),
                        "motionJump": round(m_jump, 4),
                        "motionRatio": round(motion_ratio, 3),
                        "ssimSpike": round(ssim_spike, 4),
                        "pyscenedetect": py_hit,
                    },
                }
            )

    # Gradual dissolve / crossfade detector (6-frame window): catches smooth transitions
    # between distinct scenes that single-frame hard-cut detectors miss, while rejecting pans.
    hard_cut_frames = [c["frame"] for c in candidates]
    dissolve_runs: list[list[dict[str, Any]]] = []
    cur_run: list[dict[str, Any]] = []
    for wm in window_metrics:
        if wm["histDiffW"] >= 0.35 and wm["ssimDropW"] >= 0.72:
            if not cur_run or wm["frame"] <= cur_run[-1]["frame"] + 2:
                cur_run.append(wm)
            else:
                dissolve_runs.append(cur_run)
                cur_run = [wm]
    if cur_run:
        dissolve_runs.append(cur_run)

    for run in dissolve_runs:
        peak_wm = max(run, key=lambda x: x["ssimDropW"] + x["histDiffW"])
        peak_f = int(peak_wm["frame"])
        if any(abs(peak_f - hf) <= max(ring_w, min_shot_frames) for hf in hard_cut_frames):
            continue
        # Verify at least one side of the dissolve is relatively stable (distinguishes scene dissolve from camera pan)
        pre_lo = max(0, run[0]["startFrame"] - 4)
        pre_hi = max(pre_lo + 1, run[0]["startFrame"])
        post_lo = min(len(pair_metrics) - 1, run[-1]["frame"] + 1)
        post_hi = min(len(pair_metrics), post_lo + 4)
        pre_s = float(np.median([pair_metrics[k]["ssimDrop"] for k in range(pre_lo, pre_hi)])) if pre_hi > pre_lo else 1.0
        post_s = float(np.median([pair_metrics[k]["ssimDrop"] for k in range(post_lo, post_hi)])) if post_hi > post_lo else 1.0
        if min(pre_s, post_s) > 0.08:
            continue
        # Pinpoint dissolve onset (first frame inside transition where 1-frame motion/hist rises)
        onset_f = int(run[0]["startFrame"])
        for pm in pair_metrics:
            pf = pm["frame"]
            if run[0]["startFrame"] <= pf <= peak_f and (pm["motionJump"] >= 0.02 or pm["histDiff"] >= 0.04 or pm["ssimDrop"] >= 0.02):
                onset_f = pf
                break
        d_score = min(1.0, 0.50 * min(1.0, peak_wm["histDiffW"] / 0.45) + 0.50 * min(1.0, peak_wm["ssimDropW"] / 0.85))
        candidates.append(
            {
                "frame": onset_f,
                "tMs": timestamps_ms[onset_f],
                "prevFrame": max(0, onset_f - 1),
                "prevMs": timestamps_ms[max(0, onset_f - 1)],
                "transitionType": "dissolve",
                "dissolveEndFrame": min(frame_count - 1, run[-1]["frame"]),
                "confidence": round(d_score, 4),
                "signals": {
                    "histDiffW": round(peak_wm["histDiffW"], 4),
                    "ssimDropW": round(peak_wm["ssimDropW"], 4),
                    "preStableSsimDrop": round(pre_s, 4),
                    "postStableSsimDrop": round(post_s, 4),
                    "pyscenedetect": False,
                },
            }
        )
    candidates.sort(key=lambda c: c["frame"])

    # Non-maximum suppression across minimum shot length window
    cuts: list[dict[str, Any]] = []
    for cand in candidates:
        if not cuts:
            cuts.append(cand)
        else:
            if cand["frame"] - cuts[-1]["frame"] < max(1, min_shot_frames):
                if cand["confidence"] > cuts[-1]["confidence"]:
                    cuts[-1] = cand
            else:
                cuts.append(cand)

    # Drop cuts too close to clip head or tail (e.g. single stray frame)
    cuts = [c for c in cuts if c["frame"] >= 1 and c["frame"] <= frame_count - 1]

    # Build contiguous shot list
    shots: list[dict[str, Any]] = []
    boundaries = [0] + [c["frame"] for c in cuts] + [frame_count]
    for s_idx in range(len(boundaries) - 1):
        sf = boundaries[s_idx]
        ef = boundaries[s_idx + 1] - 1
        start_conf = 1.0 if s_idx == 0 else cuts[s_idx - 1]["confidence"]
        shots.append(
            {
                "shotIndex": s_idx,
                "startFrame": sf,
                "endFrame": ef,
                "startMs": timestamps_ms[sf],
                "endMs": timestamps_ms[ef],
                "durationMs": round(timestamps_ms[ef] - timestamps_ms[sf], 3),
                "frameCount": ef - sf + 1,
                "startConfidence": round(start_conf, 4),
            }
        )

    backend = (
        f"pyscenedetect({pyscene_version})+cv-multicue"
        if (use_pyscenedetect and pyscene_available)
        else "cv-multicue-hist-ssim-motion"
    )
    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)

    return {
        "schema": "reanimate.shots.v1",
        "backend": backend,
        "pyscenedetectAvailable": pyscene_available,
        "pyscenedetectVersion": pyscene_version,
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
        "cutCount": len(cuts),
        "shotCount": len(shots),
        "cuts": cuts,
        "shots": shots,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="P4-1 shot boundary detector (PySceneDetect + OpenCV multi-cue)")
    parser.add_argument("--in", dest="input_path", required=True, help="Input video file path")
    parser.add_argument("--out", default=None, help="Optional output directory or JSON path")
    parser.add_argument("--ffmpeg", default=None, help="Path to ffmpeg binary for exact PTS extraction")
    parser.add_argument("--min-shot-frames", type=int, default=6, help="Minimum frames between consecutive cuts")
    parser.add_argument("--no-pyscenedetect", action="store_true", help="Force OpenCV multi-cue detector only")
    args = parser.parse_args()

    result = detect_shots_in_video(
        video_path=args.input_path,
        ffmpeg_bin=args.ffmpeg,
        use_pyscenedetect=not args.no_pyscenedetect,
        min_shot_frames=args.min_shot_frames,
    )

    if args.out:
        out_p = Path(os.path.abspath(args.out))
        if out_p.suffix.lower() == ".json":
            out_p.parent.mkdir(parents=True, exist_ok=True)
            out_p.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        else:
            out_p.mkdir(parents=True, exist_ok=True)
            (out_p / "shots.json").write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    sys.stdout.write(json.dumps(result, indent=2, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
