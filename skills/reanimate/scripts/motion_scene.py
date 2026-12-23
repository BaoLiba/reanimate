#!/usr/bin/env python3
"""
Motion-scene orchestrator (reanimate.motion-scene.v1) for P4-3..P4-6.
Reuses real FFmpeg PTS decoding, shot boundary detection, and peak RSS accounting
from existing track_video.py / detect_shots.py.

Never reads truth.json or any reference file during analysis.
"""

from __future__ import annotations

import argparse
import json
import math
import os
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
                "hint": "Install optional tracking deps: python -m pip install opencv-python numpy",
            },
            ensure_ascii=False,
        )
        + "\n"
    )
    sys.exit(2)

SCRIPT_DIR = str(Path(__file__).resolve().parent)
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from track_video import detect_dropped_frames, extract_pts_ms_with_ffmpeg, get_peak_memory_mb  # type: ignore
from motion_targets import load_and_validate_targets, validate_targets_against_video  # type: ignore
from motion_similarity import (  # type: ignore
    SimilarityPose,
    SimilarityTargetModel,
    prepare_frame_gradients,
    track_target_on_frame,
)
from motion_curves import analyze_button_press, fit_target_curves  # type: ignore
from motion_camera import (  # type: ignore
    classify_target_space,
    estimate_shot_cameras,
    invert_camera_pose,
    render_camera_side_by_side,
)
from motion_multitrack import track_multiple_targets_single_pass  # type: ignore

MOTION_SCENE_SCHEMA = "reanimate.motion-scene.v1"


def _compute_last_frame_duration_ms(timestamps_ms: list[float], nominal_fps: float) -> tuple[float, bool]:
    if len(timestamps_ms) < 2:
        dt = (1000.0 / nominal_fps) if nominal_fps > 0 else (1000.0 / 30.0)
        return round(dt, 3), False
    deltas = [timestamps_ms[i] - timestamps_ms[i - 1] for i in range(1, len(timestamps_ms)) if timestamps_ms[i] > timestamps_ms[i - 1]]
    if not deltas:
        dt = (1000.0 / nominal_fps) if nominal_fps > 0 else (1000.0 / 30.0)
        return round(dt, 3), False
    s_deltas = sorted(deltas)
    med = s_deltas[len(s_deltas) // 2]
    is_vfr = (max(s_deltas) - min(s_deltas)) / max(1e-3, med) > 0.12
    last_dt = deltas[-1] if deltas[-1] <= med * 2.5 else med
    return round(last_dt, 3), is_vfr


def _resolve_shots(
    video_path: str,
    ffmpeg_bin: Optional[str],
    timestamps_ms: list[float],
    last_frame_dur_ms: float,
    detect_shots: bool,
    min_shot_frames: int,
) -> tuple[list[dict[str, Any]], Optional[dict[str, Any]]]:
    n = len(timestamps_ms)
    shot_info: Optional[dict[str, Any]] = None
    if detect_shots:
        try:
            from detect_shots import detect_shots_in_video  # type: ignore

            shot_info = detect_shots_in_video(
                video_path=video_path,
                ffmpeg_bin=ffmpeg_bin,
                use_pyscenedetect=True,
                min_shot_frames=min_shot_frames,
                precomputed_timestamps_ms=timestamps_ms,
            )
        except Exception as exc:
            shot_info = {"schema": "reanimate.shots.v1", "error": str(exc), "cuts": [], "shots": []}

    raw_shots = (shot_info or {}).get("shots") or [
        {
            "shotIndex": 0,
            "startFrame": 0,
            "endFrame": max(0, n - 1),
            "startMs": timestamps_ms[0] if n else 0.0,
            "endMs": timestamps_ms[-1] if n else 0.0,
            "frameCount": n,
            "startConfidence": 1.0,
        }
    ]
    shots: list[dict[str, Any]] = []
    for s in raw_shots:
        sf = int(s["startFrame"])
        ef = int(s["endFrame"])
        src_start = timestamps_ms[sf] if sf < n else float(s.get("startMs", 0.0))
        src_last = timestamps_ms[ef] if ef < n else float(s.get("endMs", src_start))
        shot_last_dt = (
            (timestamps_ms[ef + 1] - timestamps_ms[ef])
            if ef + 1 < n and timestamps_ms[ef + 1] > timestamps_ms[ef]
            else last_frame_dur_ms
        )
        src_end = round(src_last + shot_last_dt, 3)
        shots.append(
            {
                "shotId": f"shot-{int(s['shotIndex'])}",
                "shotIndex": int(s["shotIndex"]),
                "startFrame": sf,
                "endFrame": ef,
                "frameCount": ef - sf + 1,
                "sourceStartMs": round(src_start, 3),
                "sourceLastFrameMs": round(src_last, 3),
                "sourceEndMs": src_end,
                "lastFrameDurationMs": round(shot_last_dt, 3),
                "durationMs": round(src_end - src_start, 3),
                "startConfidence": round(float(s.get("startConfidence", 1.0)), 4),
            }
        )
    return shots, shot_info


def _sample_init_frames(video_path: str, needed_frames: set[int]) -> tuple[dict[int, np.ndarray], int, int, int, float, list[float]]:
    """
    Pass 1 (lightweight): extract only the requested initFrame images (typically frame 0),
    plus exact video dimensions, frameCount, nominalFps, and OpenCV POS_MSEC timestamps.
    """
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        raise RuntimeError(f"OpenCV failed to open video: {video_path}")
    init_imgs: dict[int, np.ndarray] = {}
    cv_pos_ms: list[float] = []
    nominal_fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
    width = int(round(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0))
    height = int(round(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0))
    idx = 0
    try:
        while True:
            ok, frame = cap.read()
            if not ok or frame is None:
                break
            cv_pos_ms.append(float(cap.get(cv2.CAP_PROP_POS_MSEC)))
            if idx == 0:
                height, width = frame.shape[:2]
            if idx in needed_frames:
                init_imgs[idx] = frame.copy()
            idx += 1
    finally:
        cap.release()
    return init_imgs, width, height, idx, nominal_fps, cv_pos_ms


def _resolve_timestamps(
    ffmpeg_pts: Optional[list[float]],
    cv_pos_ms: list[float],
    frame_count: int,
    nominal_fps: float,
) -> tuple[list[float], str]:
    if ffmpeg_pts and len(ffmpeg_pts) == frame_count:
        base = ffmpeg_pts[0]
        return [round(t - base, 3) for t in ffmpeg_pts], "ffmpeg_pts"
    expected_dt = (1000.0 / nominal_fps) if nominal_fps > 0 else (1000.0 / 30.0)
    raw0 = cv_pos_ms[0] if cv_pos_ms else 0.0
    out: list[float] = []
    source = "opencv_pos_msec"
    for i, raw_t in enumerate(cv_pos_ms):
        t_rel = raw_t - raw0
        if i == 0:
            out.append(0.0)
        elif t_rel > out[-1] + 1e-6:
            out.append(round(t_rel, 3))
        else:
            out.append(round(out[-1] + expected_dt, 3))
            source = "opencv_pos_msec_with_eof_guard"
    return out, source


def _make_obs(
    frame_idx: int,
    src_ms: float,
    loc_ms: float,
    tid: str,
    shot_id: str,
    space: str,
    status: str,
    confidence: float,
    reason: Optional[str],
    pose: Optional[SimilarityPose],
    angle_observable: bool,
    predicted: Optional[SimilarityPose] = None,
) -> dict[str, Any]:
    if status == "tracked" and pose is not None:
        screen_dict: Optional[dict[str, Any]] = {
            "x": round(pose.x, 3),
            "y": round(pose.y, 3),
            "scale": round(pose.scale, 5),
            "angleDeg": round(pose.angle_deg, 3) if angle_observable else None,
        }
        validity = {"position": True, "scale": True, "angle": bool(angle_observable)}
    else:
        screen_dict = None
        validity = {"position": False, "scale": False, "angle": False}

    pred_dict: Optional[dict[str, Any]] = None
    if predicted is not None and status != "tracked":
        pred_dict = {
            "x": round(predicted.x, 3),
            "y": round(predicted.y, 3),
            "scale": round(predicted.scale, 5),
            "angleDeg": round(predicted.angle_deg, 3) if angle_observable else None,
        }

    return {
        "frame": frame_idx,
        "sourceTimeMs": round(src_ms, 3),
        "localTimeMs": round(loc_ms, 3),
        "id": tid,
        "shotId": shot_id,
        "space": space,
        "status": status,
        "confidence": round(confidence, 4),
        "reason": reason,
        "validity": validity,
        "screen": screen_dict,
        "local": None,  # Populated when camera compensation is active & target is in world space (P4-5)
        "predicted": pred_dict,
    }


def _track_single_target_pass(
    video_path: str,
    model: SimilarityTargetModel,
    shots: list[dict[str, Any]],
    timestamps_ms: list[float],
    min_confidence: float,
) -> list[dict[str, Any]]:
    """
    Track a single target inside its active shot (streaming forward from initFrame, and optional
    backward pass inside active shot if initFrame > shot.startFrame).
    """
    frame_count = len(timestamps_ms)
    # Find target's active shot
    active_shot = shots[0]
    for s in shots:
        if s["startFrame"] <= model.init_frame <= s["endFrame"]:
            active_shot = s
            break
    s_start = active_shot["startFrame"]
    s_end = active_shot["endFrame"]
    shot_id = active_shot["shotId"]
    shot_start_ms = active_shot["sourceStartMs"]

    # Map frame -> shotId
    frame_shot_id: dict[int, str] = {}
    for s in shots:
        for f in range(s["startFrame"], s["endFrame"] + 1):
            frame_shot_id[f] = s["shotId"]

    obs_by_frame: dict[int, dict[str, Any]] = {}
    req_space = model.requested_space

    # Mark all frames outside active shot as shot_outside immediately
    for f in range(frame_count):
        if f < s_start or f > s_end:
            src_ms = timestamps_ms[f]
            obs_by_frame[f] = _make_obs(
                frame_idx=f,
                src_ms=src_ms,
                loc_ms=round(src_ms - shot_start_ms, 3),
                tid=model.id,
                shot_id=frame_shot_id.get(f, "shot-0"),
                space=req_space,
                status="shot_outside",
                confidence=0.0,
                reason="shot_boundary_outside",
                pose=None,
                angle_observable=model.orientation_observable,
            )

    # Stream video once for forward tracking from init_frame..s_end, and buffer pre-init frames in active shot if any
    pre_init_frames: dict[int, np.ndarray] = {}
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        raise RuntimeError(f"OpenCV failed to open video: {video_path}")

    init_pose = SimilarityPose(model.init_cx, model.init_cy, 1.0, 0.0)
    prev_pose = init_pose
    vel = (0.0, 0.0, 0.0, 0.0)
    lost_streak = 0
    f_idx = 0
    try:
        while f_idx <= s_end:
            ok, frame = cap.read()
            if not ok or frame is None:
                break
            if s_start <= f_idx < model.init_frame:
                pre_init_frames[f_idx] = frame.copy()
            elif f_idx == model.init_frame:
                src_ms = timestamps_ms[f_idx]
                obs_by_frame[f_idx] = _make_obs(
                    frame_idx=f_idx,
                    src_ms=src_ms,
                    loc_ms=round(src_ms - shot_start_ms, 3),
                    tid=model.id,
                    shot_id=shot_id,
                    space=req_space,
                    status="tracked",
                    confidence=1.0,
                    reason=None,
                    pose=init_pose,
                    angle_observable=model.orientation_observable,
                )
            elif model.init_frame < f_idx <= s_end:
                src_ms = timestamps_ms[f_idx]
                grads = prepare_frame_gradients(frame)
                match = track_target_on_frame(
                    model=model,
                    frame_bgr=frame,
                    frame_grads=grads,
                    prev_pose=prev_pose,
                    vel=vel,
                    min_confidence=min_confidence,
                    lost_streak=lost_streak,
                )
                if match.confidence >= min_confidence:
                    # Update smooth velocity
                    new_vel = (
                        match.pose.x - prev_pose.x,
                        match.pose.y - prev_pose.y,
                        match.pose.scale - prev_pose.scale,
                        match.pose.angle_deg - prev_pose.angle_deg,
                    )
                    if lost_streak == 0:
                        vel = tuple(0.65 * nv + 0.35 * ov for nv, ov in zip(new_vel, vel))  # type: ignore
                    else:
                        vel = (0.0, 0.0, 0.0, 0.0)
                    prev_pose = match.pose
                    lost_streak = 0
                    obs_by_frame[f_idx] = _make_obs(
                        frame_idx=f_idx,
                        src_ms=src_ms,
                        loc_ms=round(src_ms - shot_start_ms, 3),
                        tid=model.id,
                        shot_id=shot_id,
                        space=req_space,
                        status="tracked",
                        confidence=match.confidence,
                        reason=None,
                        pose=match.pose,
                        angle_observable=model.orientation_observable,
                    )
                else:
                    lost_streak += 1
                    pred_pose = SimilarityPose(
                        prev_pose.x + vel[0] * lost_streak,
                        prev_pose.y + vel[1] * lost_streak,
                        prev_pose.scale,
                        prev_pose.angle_deg,
                    )
                    obs_by_frame[f_idx] = _make_obs(
                        frame_idx=f_idx,
                        src_ms=src_ms,
                        loc_ms=round(src_ms - shot_start_ms, 3),
                        tid=model.id,
                        shot_id=shot_id,
                        space=req_space,
                        status="unknown",
                        confidence=match.confidence,
                        reason="low_confidence_or_occluded",
                        pose=None,
                        angle_observable=model.orientation_observable,
                        predicted=pred_pose,
                    )
            f_idx += 1
    finally:
        cap.release()

    # Optional backward pass for frames in [s_start, init_frame - 1] inside active shot
    if pre_init_frames:
        prev_pose = init_pose
        vel = (0.0, 0.0, 0.0, 0.0)
        lost_streak = 0
        for bf in range(model.init_frame - 1, s_start - 1, -1):
            src_ms = timestamps_ms[bf]
            frame = pre_init_frames.get(bf)
            if frame is None:
                continue
            grads = prepare_frame_gradients(frame)
            match = track_target_on_frame(
                model=model,
                frame_bgr=frame,
                frame_grads=grads,
                prev_pose=prev_pose,
                vel=vel,
                min_confidence=min_confidence,
                lost_streak=lost_streak,
            )
            if match.confidence >= min_confidence:
                new_vel = (
                    match.pose.x - prev_pose.x,
                    match.pose.y - prev_pose.y,
                    match.pose.scale - prev_pose.scale,
                    match.pose.angle_deg - prev_pose.angle_deg,
                )
                vel = tuple(0.65 * nv + 0.35 * ov for nv, ov in zip(new_vel, vel)) if lost_streak == 0 else (0.0, 0.0, 0.0, 0.0)  # type: ignore
                prev_pose = match.pose
                lost_streak = 0
                obs_by_frame[bf] = _make_obs(
                    frame_idx=bf,
                    src_ms=src_ms,
                    loc_ms=round(src_ms - shot_start_ms, 3),
                    tid=model.id,
                    shot_id=shot_id,
                    space=req_space,
                    status="tracked",
                    confidence=match.confidence,
                    reason=None,
                    pose=match.pose,
                    angle_observable=model.orientation_observable,
                )
            else:
                lost_streak += 1
                obs_by_frame[bf] = _make_obs(
                    frame_idx=bf,
                    src_ms=src_ms,
                    loc_ms=round(src_ms - shot_start_ms, 3),
                    tid=model.id,
                    shot_id=shot_id,
                    space=req_space,
                    status="unknown",
                    confidence=match.confidence,
                    reason="target_not_appeared_or_lost",
                    pose=None,
                    angle_observable=model.orientation_observable,
                )

    return [obs_by_frame[f] for f in range(frame_count)]


def main() -> int:
    t_wall_start = time.perf_counter()
    parser = argparse.ArgumentParser(description="Reanimate P4 motion-scene analyzer (similarity / camera / multi-target)")
    parser.add_argument("--in", dest="input_path", required=True, help="Input video file path")
    parser.add_argument("--out", required=True, help="Output directory")
    parser.add_argument("--targets", default=None, help="Path to reanimate.targets.v1 JSON file")
    parser.add_argument("--roi", default=None, help="Single-target ROI x,y,w,h (mutually exclusive with --targets)")
    parser.add_argument("--init-frame", type=int, default=0, help="0-based initFrame for --roi mode")
    parser.add_argument("--space", default=None, choices=["auto", "screen", "world"], help="Optional space override")
    parser.add_argument("--motion", default="similarity", choices=["similarity", "translation"], help="Motion model")
    parser.add_argument("--camera", default="auto", choices=["auto", "off", "on"], help="Camera compensation mode")
    parser.add_argument("--camera-compare-out", default=None, help="Optional path to write side-by-side OFF vs ON camera comparison MP4")
    parser.add_argument("--min-confidence", type=float, default=0.62, help="Minimum confidence [0..1] to accept observation")
    parser.add_argument("--no-detect-shots", action="store_true", help="Disable automatic shot boundary detection")
    parser.add_argument("--min-shot-frames", type=int, default=6, help="Minimum frames between consecutive shot cuts")
    parser.add_argument("--ffmpeg", default=None, help="Path to ffmpeg binary for exact PTS extraction")
    args = parser.parse_args()

    video_path = os.path.abspath(args.input_path)
    if not os.path.exists(video_path):
        sys.stderr.write(f"Input video not found: {video_path}\n")
        return 1

    try:
        targets, provenance = load_and_validate_targets(
            targets_path=args.targets,
            roi_raw=args.roi,
            init_frame=args.init_frame,
            space_override=args.space,
        )
    except Exception as exc:
        sys.stderr.write(f"Invalid target configuration: {exc}\n")
        return 1

    provenance["motionModel"] = args.motion
    provenance["cameraMode"] = args.camera

    ffmpeg_pts = extract_pts_ms_with_ffmpeg(video_path, args.ffmpeg) if args.ffmpeg else None

    needed_init_frames = {int(t["initFrame"]) for t in targets}
    try:
        init_imgs, width, height, frame_count, nominal_fps, cv_pos_ms = _sample_init_frames(
            video_path, needed_init_frames
        )
        validate_targets_against_video(targets, width, height, frame_count)
    except Exception as exc:
        sys.stderr.write(f"{exc}\n")
        return 1

    timestamps_ms, timestamp_source = _resolve_timestamps(ffmpeg_pts, cv_pos_ms, frame_count, nominal_fps)
    last_frame_dur_ms, is_vfr = _compute_last_frame_duration_ms(timestamps_ms, nominal_fps)
    total_duration_ms = round((timestamps_ms[-1] - timestamps_ms[0]) + last_frame_dur_ms, 3) if frame_count else 0.0
    measured_fps = (
        round(((frame_count - 1) * 1000.0 / (timestamps_ms[-1] - timestamps_ms[0])), 3)
        if frame_count > 1 and timestamps_ms[-1] > timestamps_ms[0]
        else round(nominal_fps, 3)
    )
    effective_fps = nominal_fps if nominal_fps > 0 else measured_fps
    dropped_frames = detect_dropped_frames(timestamps_ms, effective_fps) if not is_vfr else []

    shots, shot_info = _resolve_shots(
        video_path=video_path,
        ffmpeg_bin=args.ffmpeg,
        timestamps_ms=timestamps_ms,
        last_frame_dur_ms=last_frame_dur_ms,
        detect_shots=not args.no_detect_shots,
        min_shot_frames=args.min_shot_frames,
    )

    # Build canonical models from frozen initFrame images
    models: list[SimilarityTargetModel] = []
    for t in targets:
        ifr = int(t["initFrame"])
        if ifr not in init_imgs:
            sys.stderr.write(f"Failed to read initFrame {ifr} for target {t['id']!r}\n")
            return 1
        models.append(
            SimilarityTargetModel(
                target_id=t["id"],
                init_frame=ifr,
                roi=t["roi"],
                frame_bgr=init_imgs[ifr],
                requested_space=t["requestedSpace"],
            )
        )

    # P4-6: Unified single-pass multi-target tracking with 1-to-1 association & occlusion recovery
    raw_obs_by_id = track_multiple_targets_single_pass(
        video_path=video_path,
        models=models,
        shots=shots,
        timestamps_ms=timestamps_ms,
        width=width,
        height=height,
        min_confidence=args.min_confidence,
    )
    target_boxes_by_frame: dict[int, list[tuple[float, float, float, float]]] = {}
    for model in models:
        obs_list = raw_obs_by_id[model.id]
        # Record per-frame bounding boxes for camera foreground exclusion mask
        for o in obs_list:
            if o["status"] == "tracked" and o["screen"] is not None:
                sc = float(o["screen"]["scale"])
                rad = math.hypot(model.w * 0.5, model.h * 0.5) * sc
                cx, cy = float(o["screen"]["x"]), float(o["screen"]["y"])
                target_boxes_by_frame.setdefault(int(o["frame"]), []).append((cx - rad, cy - rad, cx + rad, cy + rad))
            elif o["frame"] == model.init_frame:
                rx, ry, rw, rh = model.roi
                target_boxes_by_frame.setdefault(int(o["frame"]), []).append((rx, ry, rx + rw, ry + rh))

    # P4-5: Estimate per-shot camera motion when camera mode != "off"
    camera_records: list[dict[str, Any]] = []
    camera_summary: dict[str, Any]
    if args.camera == "off":
        camera_records = [
            {
                "observable": False,
                "matrix": None,
                "scale": None,
                "angleDeg": None,
                "inlierCount": 0,
                "totalMatches": 0,
                "inlierRatio": 0.0,
                "spatialCoverage": 0.0,
                "areaCoverage": 0.0,
                "reprojectionResidualPx": None,
                "reason": "camera_disabled_by_flag",
            }
            for _ in range(frame_count)
        ]
        camera_summary = {
            "mode": "off",
            "status": "disabled",
            "validFrames": 0,
            "totalFrames": frame_count,
            "validRatio": 0.0,
            "meanReprojectionResidualPx": None,
            "maxReprojectionResidualPx": None,
            "failureReasonCounts": {"camera_disabled_by_flag": frame_count},
        }
    else:
        camera_records, cam_est_summary = estimate_shot_cameras(
            video_path=video_path,
            shots=shots,
            width=width,
            height=height,
            target_boxes_by_frame=target_boxes_by_frame,
        )
        camera_summary = {"mode": args.camera, **cam_est_summary}

    if args.camera_compare_out:
        render_camera_side_by_side(video_path, camera_records, os.path.abspath(args.camera_compare_out), fps=effective_fps)

    # Resolve target spaces (world / screen / ambiguous), apply inverse camera for world targets,
    # and run press & spring curve analysis in the appropriate coordinate frame!
    target_outputs: dict[str, dict[str, Any]] = {}
    for model in models:
        obs_list = raw_obs_by_id[model.id]
        resolved_space, space_reason = classify_target_space(
            observations=obs_list,
            camera_records=camera_records,
            width=width,
            height=height,
            requested_space=model.requested_space,
        )
        for o in obs_list:
            o["space"] = resolved_space
            f_i = int(o["frame"])
            cam_rec = camera_records[f_i] if f_i < len(camera_records) else None
            if (
                resolved_space == "world"
                and o["status"] == "tracked"
                and o["screen"] is not None
                and cam_rec is not None
                and cam_rec.get("observable")
                and cam_rec.get("matrix") is not None
            ):
                o["local"] = invert_camera_pose(cam_rec["matrix"], o["screen"], cam_rec.get("angleDeg"))
            else:
                o["local"] = None

        active_shot = shots[0]
        for s in shots:
            if s["startFrame"] <= model.init_frame <= s["endFrame"]:
                active_shot = s
                break
        in_shot = [o for o in obs_list if o["status"] != "shot_outside"]
        tracked_in_shot = [o for o in in_shot if o["status"] == "tracked"]
        tracked_all = [o for o in obs_list if o["status"] == "tracked"]

        use_local_curves = resolved_space == "world" and any(o["local"] is not None for o in tracked_in_shot)
        press_info = analyze_button_press(obs_list, fps=effective_fps, use_local=use_local_curves)
        curves_info = fit_target_curves(obs_list, press_info=press_info, use_local=use_local_curves)

        total_angle_deg = None
        if model.orientation_observable and len(tracked_in_shot) >= 2:
            a0 = tracked_in_shot[0]["screen"]["angleDeg"]
            a1 = tracked_in_shot[-1]["screen"]["angleDeg"]
            if a0 is not None and a1 is not None:
                total_angle_deg = round(a1 - a0, 3)

        target_outputs[model.id] = {
            "id": model.id,
            "initFrame": model.init_frame,
            "roi": model.roi,
            "rotationOrigin": {"cx": round(model.init_cx, 3), "cy": round(model.init_cy, 3), "mode": "object_center"},
            "requestedSpace": model.requested_space,
            "resolvedSpace": resolved_space,
            "spaceReason": space_reason,
            "activeShotId": active_shot["shotId"],
            "observability": model.observability,
            "summary": {
                "totalFrames": frame_count,
                "activeShotFrames": len(in_shot),
                "trackedFrames": len(tracked_all),
                "activeShotTrackedFrames": len(tracked_in_shot),
                "fullVideoCoverage": round(len(tracked_all) / max(1, frame_count), 4),
                "activeShotCoverage": round(len(tracked_in_shot) / max(1, len(in_shot)), 4),
                "meanTrackedConfidence": round(
                    sum(o["confidence"] for o in tracked_in_shot) / max(1, len(tracked_in_shot)), 4
                )
                if tracked_in_shot
                else 0.0,
                "totalAngleDeg": total_angle_deg,
            },
            "pressAnalysis": press_info,
            "curves": curves_info,
            "observations": obs_list,
        }

    # Build frame-level timeline entries with camera records
    frame_to_shot = {}
    for s in shots:
        for f in range(s["startFrame"], s["endFrame"] + 1):
            frame_to_shot[f] = s

    frames_meta: list[dict[str, Any]] = []
    for f in range(frame_count):
        s = frame_to_shot.get(f, shots[0])
        src_ms = timestamps_ms[f]
        frames_meta.append(
            {
                "frame": f,
                "shotId": s["shotId"],
                "sourceTimeMs": round(src_ms, 3),
                "localTimeMs": round(src_ms - s["sourceStartMs"], 3),
                "camera": camera_records[f] if f < len(camera_records) else None,
            }
        )

    out_dir = Path(os.path.abspath(args.out))
    out_dir.mkdir(parents=True, exist_ok=True)
    elapsed_ms = round((time.perf_counter() - t_wall_start) * 1000.0, 1)
    peak_mem_mb = get_peak_memory_mb()

    scene_doc = {
        "schema": MOTION_SCENE_SCHEMA,
        "units": {
            "position": "px",
            "scale": "ratio",
            "angle": "deg",
            "time": "ms",
            "coordinateOrigin": "top-left",
            "xAxis": "right",
            "yAxis": "down",
            "angleDirection": "clockwise_positive",
        },
        "tracker": {
            "backend": "opencv-similarity-ic-gn",
            "motionModel": args.motion,
            "cameraMode": args.camera,
            "opencvVersion": cv2.__version__,
            "minConfidence": args.min_confidence,
            "elapsedMs": elapsed_ms,
            "peakMemoryMb": peak_mem_mb,
        },
        "video": {
            "input": os.path.basename(video_path),
            "width": width,
            "height": height,
            "nominalFps": round(nominal_fps, 3),
            "measuredFps": measured_fps,
            "frameCount": frame_count,
            "durationMs": total_duration_ms,
            "lastFrameDurationMs": last_frame_dur_ms,
            "isVariableFrameRate": is_vfr,
            "timestampSource": timestamp_source,
            "droppedFrameCount": sum(d["estimatedMissingFrames"] for d in dropped_frames),
            "droppedFrames": dropped_frames,
        },
        "shots": shots,
        "shotDetector": shot_info,
        "camera": camera_summary,
        "frames": frames_meta,
        "targetOrder": [t["id"] for t in targets],
        "targets": target_outputs,
        "provenance": provenance,
    }

    scene_path = out_dir / "motion-scene.json"
    scene_path.write_text(json.dumps(scene_doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    # Emit compact stdout summary
    sys.stdout.write(
        json.dumps(
            {
                "schema": MOTION_SCENE_SCHEMA,
                "out": str(out_dir),
                "motionSceneFile": str(scene_path),
                "frameCount": frame_count,
                "targets": {
                    tid: {
                        "activeShotCoverage": tdoc["summary"]["activeShotCoverage"],
                        "totalAngleDeg": tdoc["summary"]["totalAngleDeg"],
                        "pressDetected": tdoc["pressAnalysis"]["detected"],
                        "pressMinScale": tdoc["pressAnalysis"]["minScale"],
                    }
                    for tid, tdoc in target_outputs.items()
                },
                "elapsedMs": elapsed_ms,
                "peakMemoryMb": peak_mem_mb,
            },
            indent=2,
            ensure_ascii=False,
        )
        + "\n"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
