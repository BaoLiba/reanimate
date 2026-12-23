#!/usr/bin/env python3
"""
Per-shot 2D similarity camera motion estimation & compensation (P4-5).

Convention:
  screen = camera * local
  camera matrix is row-major [a, c, tx, b, d, ty] (2x3 similarity: c = -b, d = a)
  mapping reference scene plane (shot startFrame) -> current screen frame.

Key guarantees:
  - Independent initialization per shot; resets on shot cuts, NEVER interpolates across cuts.
  - Excludes tracked target boxes, fixed HUDs, and dynamic foreground via spatial mask + RANSAC.
  - Keyframe-warped LK refinement eliminates cumulative drift over long clips.
  - Strict observability gates: insufficient background texture (blank), foreground-dominated
    frames, strong parallax / high residual, or degenerate/singular matrices report
    observable=False, matrix=None with an explicit reason (never fabricates fake camera motion).
"""

from __future__ import annotations

import math
from typing import Any, Optional

import cv2  # type: ignore
import numpy as np  # type: ignore


def mat2x3_to_3x3(m: np.ndarray) -> np.ndarray:
    out = np.eye(3, dtype=np.float64)
    out[:2, :] = m
    return out


def mat3x3_to_rowmajor6(M: np.ndarray) -> list[float]:
    return [
        round(float(M[0, 0]), 6),
        round(float(M[0, 1]), 6),
        round(float(M[0, 2]), 4),
        round(float(M[1, 0]), 6),
        round(float(M[1, 1]), 6),
        round(float(M[1, 2]), 4),
    ]


def invert_camera_pose(
    cam_mat: list[float],
    screen_pose: dict[str, Any],
    cam_angle_unwrapped_deg: Optional[float] = None,
) -> Optional[dict[str, Any]]:
    """Apply inverse of row-major [a, c, tx, b, d, ty] to recover local pose from screen pose."""
    a, c, tx, b, d, ty = [float(v) for v in cam_mat]
    det = a * d - b * c
    if not math.isfinite(det) or abs(det) < 1e-6:
        return None
    cam_scale = math.hypot(a, b)
    if cam_scale < 1e-6:
        return None
    sx = float(screen_pose["x"])
    sy = float(screen_pose["y"])
    dx = sx - tx
    dy = sy - ty
    lx = (d * dx - c * dy) / det
    ly = (-b * dx + a * dy) / det
    l_scale = float(screen_pose["scale"]) / cam_scale
    cam_ang = (
        cam_angle_unwrapped_deg
        if cam_angle_unwrapped_deg is not None
        else math.degrees(math.atan2(b, a))
    )
    s_ang = screen_pose.get("angleDeg")
    l_ang = round(float(s_ang) - cam_ang, 3) if s_ang is not None else None
    return {
        "x": round(lx, 3),
        "y": round(ly, 3),
        "scale": round(l_scale, 5),
        "angleDeg": l_ang,
    }


def _build_exclusion_mask(
    width: int,
    height: int,
    target_boxes: list[tuple[float, float, float, float]],
    pad_px: int = 10,
) -> tuple[np.ndarray, float]:
    """Return uint8 mask (255=allowed background, 0=excluded target) and allowed area ratio."""
    mask = np.full((height, width), 255, dtype=np.uint8)
    for x0, y0, x1, y1 in target_boxes:
        ix0 = max(0, int(math.floor(x0 - pad_px)))
        iy0 = max(0, int(math.floor(y0 - pad_px)))
        ix1 = min(width, int(math.ceil(x1 + pad_px)))
        iy1 = min(height, int(math.ceil(y1 + pad_px)))
        if ix1 > ix0 and iy1 > iy0:
            mask[iy0:iy1, ix0:ix1] = 0
    area_ratio = float(np.count_nonzero(mask)) / float(max(1, width * height))
    return mask, area_ratio


def _extract_grid_features(
    gray: np.ndarray,
    mask: np.ndarray,
    grid_cols: int = 4,
    grid_rows: int = 3,
    per_cell: int = 28,
) -> tuple[np.ndarray, int]:
    """Extract spatially distributed Shi-Tomasi corners across a grid_cols x grid_rows grid."""
    h, w = gray.shape[:2]
    # Quick texture check on unmasked pixels: uniform/blank backgrounds have tiny gradient energy
    unmasked = mask > 0
    if int(np.count_nonzero(unmasked)) < 64:
        return np.empty((0, 2), dtype=np.float32), 0
    gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
    gmag = np.hypot(gx, gy)
    if float(np.percentile(gmag[unmasked], 90)) < 8.0:
        return np.empty((0, 2), dtype=np.float32), 0

    pts_all: list[np.ndarray] = []
    occupied_cells = 0
    cw = w / float(grid_cols)
    ch = h / float(grid_rows)
    for r in range(grid_rows):
        for c in range(grid_cols):
            x0 = int(round(c * cw))
            x1 = int(round((c + 1) * cw))
            y0 = int(round(r * ch))
            y1 = int(round((r + 1) * ch))
            cell_mask = mask[y0:y1, x0:x1]
            if int(np.count_nonzero(cell_mask)) < 32:
                continue
            cell_gray = gray[y0:y1, x0:x1]
            corners = cv2.goodFeaturesToTrack(
                cell_gray,
                maxCorners=per_cell,
                qualityLevel=0.02,
                minDistance=6,
                mask=cell_mask,
                blockSize=5,
            )
            if corners is not None and len(corners) > 0:
                pts = corners.reshape(-1, 2).astype(np.float32)
                pts[:, 0] += float(x0)
                pts[:, 1] += float(y0)
                pts_all.append(pts)
                if len(pts) >= 2:
                    occupied_cells += 1
    if not pts_all:
        return np.empty((0, 2), dtype=np.float32), 0
    return np.vstack(pts_all), occupied_cells


def _spatial_coverage(pts: np.ndarray, width: int, height: int, grid_cols: int = 4, grid_rows: int = 3) -> tuple[float, float]:
    """Return (occupied_grid_cell_ratio, bounding_box_area_ratio)."""
    if len(pts) < 3:
        return 0.0, 0.0
    cols = np.clip((pts[:, 0] / max(1.0, float(width)) * grid_cols).astype(int), 0, grid_cols - 1)
    rows = np.clip((pts[:, 1] / max(1.0, float(height)) * grid_rows).astype(int), 0, grid_rows - 1)
    cells = set(zip(rows.tolist(), cols.tolist()))
    grid_cov = len(cells) / float(grid_cols * grid_rows)
    bw = float(np.max(pts[:, 0]) - np.min(pts[:, 0]))
    bh = float(np.max(pts[:, 1]) - np.min(pts[:, 1]))
    area_cov = (bw * bh) / float(max(1, width * height))
    return grid_cov, area_cov


def _lk_fb_track(
    img_a: np.ndarray,
    img_b: np.ndarray,
    pts_a: np.ndarray,
    init_b: Optional[np.ndarray] = None,
    fb_thresh: float = 1.2,
) -> tuple[np.ndarray, np.ndarray]:
    """Forward-backward pyramidal LK tracking. Returns matched (src_pts, dst_pts)."""
    if len(pts_a) < 4:
        return np.empty((0, 2), dtype=np.float32), np.empty((0, 2), dtype=np.float32)
    p0 = pts_a.reshape(-1, 1, 2).astype(np.float32)
    if init_b is not None:
        p1_init = init_b.reshape(-1, 1, 2).astype(np.float32)
        p1, st1, _ = cv2.calcOpticalFlowPyrLK(
            img_a,
            img_b,
            p0,
            p1_init,
            winSize=(21, 21),
            maxLevel=3,
            criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 30, 0.01),
            flags=cv2.OPTFLOW_USE_INITIAL_FLOW,
        )
    else:
        p1, st1, _ = cv2.calcOpticalFlowPyrLK(
            img_a,
            img_b,
            p0,
            None,
            winSize=(21, 21),
            maxLevel=3,
            criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 30, 0.01),
        )
    if p1 is None or st1 is None:
        return np.empty((0, 2), dtype=np.float32), np.empty((0, 2), dtype=np.float32)

    p0_back, st2, _ = cv2.calcOpticalFlowPyrLK(
        img_b,
        img_a,
        p1,
        None,
        winSize=(21, 21),
        maxLevel=3,
        criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 30, 0.01),
    )
    if p0_back is None or st2 is None:
        return np.empty((0, 2), dtype=np.float32), np.empty((0, 2), dtype=np.float32)

    fb_err = np.linalg.norm(p0.reshape(-1, 2) - p0_back.reshape(-1, 2), axis=1)
    h, w = img_b.shape[:2]
    p1_2d = p1.reshape(-1, 2)
    ok = (
        (st1.reshape(-1) == 1)
        & (st2.reshape(-1) == 1)
        & (fb_err <= fb_thresh)
        & (p1_2d[:, 0] >= 2.0)
        & (p1_2d[:, 0] <= w - 3.0)
        & (p1_2d[:, 1] >= 2.0)
        & (p1_2d[:, 1] <= h - 3.0)
    )
    return p0.reshape(-1, 2)[ok], p1_2d[ok]


def _filter_by_mask(pts_src: np.ndarray, pts_dst: np.ndarray, mask_dst: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    if len(pts_dst) == 0:
        return pts_src, pts_dst
    h, w = mask_dst.shape[:2]
    xs = np.clip(np.round(pts_dst[:, 0]).astype(int), 0, w - 1)
    ys = np.clip(np.round(pts_dst[:, 1]).astype(int), 0, h - 1)
    keep = mask_dst[ys, xs] > 0
    return pts_src[keep], pts_dst[keep]


def _fit_similarity_ransac(
    src_pts: np.ndarray,
    dst_pts: np.ndarray,
    reproj_thresh: float = 2.0,
) -> tuple[Optional[np.ndarray], np.ndarray, float]:
    """Fit 2x3 similarity transform src -> dst via RANSAC. Returns (M_2x3, inlier_mask_bool, mean_reproj_err)."""
    if len(src_pts) < 6:
        return None, np.zeros(len(src_pts), dtype=bool), float("inf")
    M, inliers = cv2.estimateAffinePartial2D(
        src_pts,
        dst_pts,
        method=cv2.RANSAC,
        ransacReprojThreshold=reproj_thresh,
        maxIters=2000,
        confidence=0.995,
        refineIters=15,
    )
    if M is None or inliers is None:
        return None, np.zeros(len(src_pts), dtype=bool), float("inf")
    inlier_bool = inliers.reshape(-1).astype(bool)
    if int(np.count_nonzero(inlier_bool)) < 6:
        return None, inlier_bool, float("inf")

    # Compute exact inlier reprojection residual
    ones = np.ones((len(src_pts), 1), dtype=np.float64)
    pred = (np.hstack([src_pts.astype(np.float64), ones]) @ M.T)
    errs = np.linalg.norm(pred - dst_pts.astype(np.float64), axis=1)
    mean_err = float(np.mean(errs[inlier_bool]))
    return M.astype(np.float64), inlier_bool, mean_err


def _make_camera_record(
    observable: bool,
    matrix: Optional[list[float]],
    inlier_count: int,
    total_points: int,
    spatial_coverage: float,
    area_coverage: float,
    reproj_residual_px: Optional[float],
    reason: Optional[str],
    unwrapped_angle_deg: Optional[float] = None,
) -> dict[str, Any]:
    inlier_ratio = round(inlier_count / float(max(1, total_points)), 4) if total_points > 0 else 0.0
    scale = None
    if matrix is not None:
        scale = round(math.hypot(matrix[0], matrix[3]), 6)
    return {
        "observable": observable,
        "matrix": matrix,
        "scale": scale,
        "angleDeg": round(unwrapped_angle_deg, 4) if (observable and unwrapped_angle_deg is not None) else None,
        "inlierCount": int(inlier_count),
        "totalMatches": int(total_points),
        "inlierRatio": inlier_ratio,
        "spatialCoverage": round(spatial_coverage, 4),
        "areaCoverage": round(area_coverage, 4),
        "reprojectionResidualPx": round(reproj_residual_px, 4) if reproj_residual_px is not None else None,
        "reason": reason,
    }


def estimate_shot_cameras(
    video_path: str,
    shots: list[dict[str, Any]],
    width: int,
    height: int,
    target_boxes_by_frame: dict[int, list[tuple[float, float, float, float]]],
    min_inliers: int = 16,
    min_inlier_ratio: float = 0.50,
    min_spatial_coverage: float = 0.33,
    min_area_coverage: float = 0.18,
    max_reproj_residual_px: float = 2.5,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """
    Stream the video once and estimate per-frame 2D similarity camera matrices independently
    for each shot. Resets cleanly on every shot boundary.
    """
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        raise RuntimeError(f"OpenCV failed to open video for camera estimation: {video_path}")

    shot_starts = {int(s["startFrame"]): s for s in shots}
    frame_records: list[dict[str, Any]] = []

    # Per-shot state
    kf_gray: Optional[np.ndarray] = None
    kf_pts: np.ndarray = np.empty((0, 2), dtype=np.float32)
    M_kf = np.eye(3, dtype=np.float64)
    prev_gray: Optional[np.ndarray] = None
    prev_mask: Optional[np.ndarray] = None
    prev_pts: np.ndarray = np.empty((0, 2), dtype=np.float32)
    M_prev = np.eye(3, dtype=np.float64)
    prev_cam_angle: Optional[float] = None
    shot_observable = False
    shot_fail_reason: Optional[str] = None
    cur_shot_indices: list[int] = []

    frame_idx = 0
    try:
        while True:
            ok, frame = cap.read()
            if not ok or frame is None:
                break
            gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
            boxes = target_boxes_by_frame.get(frame_idx, [])
            cur_mask, allowed_area_ratio = _build_exclusion_mask(width, height, boxes, pad_px=10)

            if frame_idx in shot_starts or prev_gray is None:
                # Reset camera state at shot start (NEVER interpolate across shots!)
                cur_shot_indices = [frame_idx]
                M_kf = np.eye(3, dtype=np.float64)
                M_prev = np.eye(3, dtype=np.float64)
                prev_cam_angle = 0.0
                kf_gray = gray.copy()
                prev_gray = gray
                prev_mask = cur_mask

                if allowed_area_ratio < 0.30:
                    shot_observable = False
                    shot_fail_reason = "foreground_dominated"
                    kf_pts = np.empty((0, 2), dtype=np.float32)
                    prev_pts = kf_pts
                    frame_records.append(
                        _make_camera_record(False, None, 0, 0, 0.0, 0.0, None, shot_fail_reason)
                    )
                else:
                    kf_pts, occ_cells = _extract_grid_features(gray, cur_mask)
                    prev_pts = kf_pts
                    g_cov, a_cov = _spatial_coverage(kf_pts, width, height)
                    if len(kf_pts) < min_inliers or occ_cells < 4 or g_cov < min_spatial_coverage or a_cov < min_area_coverage:
                        shot_observable = False
                        shot_fail_reason = "insufficient_background_texture"
                        frame_records.append(
                            _make_camera_record(
                                False, None, len(kf_pts), len(kf_pts), g_cov, a_cov, None, shot_fail_reason
                            )
                        )
                    else:
                        shot_observable = True
                        shot_fail_reason = None
                        frame_records.append(
                            _make_camera_record(
                                True,
                                [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
                                len(kf_pts),
                                len(kf_pts),
                                g_cov,
                                a_cov,
                                0.0,
                                None,
                                unwrapped_angle_deg=0.0,
                            )
                        )
                frame_idx += 1
                continue

            cur_shot_indices.append(frame_idx)

            if not shot_observable:
                frame_records.append(
                    _make_camera_record(False, None, 0, 0, 0.0, 0.0, None, shot_fail_reason or "shot_camera_unobservable")
                )
                prev_gray = gray
                prev_mask = cur_mask
                frame_idx += 1
                continue

            if allowed_area_ratio < 0.30:
                frame_records.append(
                    _make_camera_record(False, None, 0, 0, 0.0, 0.0, None, "foreground_dominated")
                )
                prev_gray = gray
                prev_mask = cur_mask
                frame_idx += 1
                continue

            # Refresh frame-to-frame feature points if sparse
            if len(prev_pts) < 60 and prev_mask is not None:
                prev_pts, _ = _extract_grid_features(prev_gray, prev_mask)

            # Step A: Incremental frame-to-frame LK prediction (prev -> cur)
            src_step, dst_step = _lk_fb_track(prev_gray, gray, prev_pts, fb_thresh=1.2)
            src_step, dst_step = _filter_by_mask(src_step, dst_step, cur_mask)
            M_step_2x3, inl_step, err_step = _fit_similarity_ransac(src_step, dst_step, reproj_thresh=2.0)

            if M_step_2x3 is None:
                frame_records.append(
                    _make_camera_record(
                        False, None, int(np.count_nonzero(inl_step)), len(src_step), 0.0, 0.0, None, "insufficient_frame_matches"
                    )
                )
                prev_gray = gray
                prev_mask = cur_mask
                prev_pts, _ = _extract_grid_features(gray, cur_mask)
                frame_idx += 1
                continue

            M_pred = mat2x3_to_3x3(M_step_2x3) @ M_prev

            # Step B: Keyframe-warped LK anchor correction (eliminates cumulative drift!)
            M_est = M_pred
            best_inliers = int(np.count_nonzero(inl_step))
            best_total = len(src_step)
            best_err = err_step
            best_pts_dst = dst_step[inl_step]

            if kf_gray is not None and len(kf_pts) >= min_inliers:
                # Relative transform from current keyframe to current frame
                try:
                    M_rel_pred = M_pred @ np.linalg.inv(M_kf)
                except np.linalg.LinAlgError:
                    M_rel_pred = np.eye(3, dtype=np.float64)

                # Project keyframe points into current frame
                ones = np.ones((len(kf_pts), 1), dtype=np.float64)
                proj = (np.hstack([kf_pts.astype(np.float64), ones]) @ M_rel_pred[:2, :].T).astype(np.float32)
                in_b = (
                    (proj[:, 0] >= 6.0)
                    & (proj[:, 0] <= width - 7.0)
                    & (proj[:, 1] >= 6.0)
                    & (proj[:, 1] <= height - 7.0)
                )
                if int(np.count_nonzero(in_b)) >= min_inliers:
                    kf_vis = kf_pts[in_b]
                    proj_vis = proj[in_b]
                    # Filter projected points outside target mask
                    xs = np.clip(np.round(proj_vis[:, 0]).astype(int), 0, width - 1)
                    ys = np.clip(np.round(proj_vis[:, 1]).astype(int), 0, height - 1)
                    unm = cur_mask[ys, xs] > 0
                    kf_vis = kf_vis[unm]
                    proj_vis = proj_vis[unm]

                    if len(kf_vis) >= min_inliers:
                        # Warp keyframe into current frame geometry -> removes zoom/roll distortion before LK!
                        kf_warped = cv2.warpAffine(
                            kf_gray,
                            M_rel_pred[:2, :].astype(np.float32),
                            (width, height),
                            flags=cv2.INTER_LINEAR,
                            borderMode=cv2.BORDER_REPLICATE,
                        )
                        p_w, p_c = _lk_fb_track(kf_warped, gray, proj_vis, init_b=proj_vis, fb_thresh=1.0)
                        if len(p_w) >= min_inliers:
                            # Map matched warped points back to original keyframe coords via inverse M_rel_pred
                            try:
                                M_rel_inv = np.linalg.inv(M_rel_pred)
                                ones_w = np.ones((len(p_w), 1), dtype=np.float64)
                                kf_matched = (np.hstack([p_w.astype(np.float64), ones_w]) @ M_rel_inv[:2, :].T).astype(np.float32)
                                kf_matched, p_c = _filter_by_mask(kf_matched, p_c, cur_mask)
                                M_rel_2x3, inl_kf, err_kf = _fit_similarity_ransac(kf_matched, p_c, reproj_thresh=2.0)
                                if M_rel_2x3 is not None and int(np.count_nonzero(inl_kf)) >= min_inliers:
                                    M_est = mat2x3_to_3x3(M_rel_2x3) @ M_kf
                                    best_inliers = int(np.count_nonzero(inl_kf))
                                    best_total = len(kf_matched)
                                    best_err = err_kf
                                    best_pts_dst = p_c[inl_kf]
                            except np.linalg.LinAlgError:
                                pass

            # Step C: Observability & geometric validity gates
            a, c_val, tx = float(M_est[0, 0]), float(M_est[0, 1]), float(M_est[0, 2])
            b, d_val, ty = float(M_est[1, 0]), float(M_est[1, 1]), float(M_est[1, 2])
            det = a * d_val - b * c_val
            sc = math.hypot(a, b)
            inlier_ratio = best_inliers / float(max(1, best_total))
            g_cov, a_cov = _spatial_coverage(best_pts_dst, width, height)

            fail_reason: Optional[str] = None
            if not (math.isfinite(det) and det > 1e-4 and 0.25 <= sc <= 4.0):
                fail_reason = "degenerate_camera_matrix"
            elif best_inliers < min_inliers or g_cov < min_spatial_coverage or a_cov < min_area_coverage:
                fail_reason = "insufficient_spatial_coverage"
            elif inlier_ratio < min_inlier_ratio or best_err > max_reproj_residual_px:
                fail_reason = "high_reprojection_residual_or_parallax"
            else:
                # Check for severe secondary conflicting rigid motion (e.g., foreground occupying >50% of background)
                if inlier_ratio < 0.68 and (best_total - best_inliers) >= 14:
                    fail_reason = "conflicting_foreground_or_parallax"

            if fail_reason is not None:
                frame_records.append(
                    _make_camera_record(
                        False, None, best_inliers, best_total, g_cov, a_cov, best_err if math.isfinite(best_err) else None, fail_reason
                    )
                )
            else:
                # Also check sudden physically implausible inter-frame jump (> 25% frame width or > 25% scale jump in 1 frame)
                step_scale = math.hypot(M_step_2x3[0, 0], M_step_2x3[1, 0])
                step_shift = math.hypot(M_step_2x3[0, 2], M_step_2x3[1, 2])
                if step_scale < 0.78 or step_scale > 1.28 or step_shift > max(width, height) * 0.35:
                    frame_records.append(
                        _make_camera_record(
                            False, None, best_inliers, best_total, g_cov, a_cov, best_err, "sudden_camera_jump_rejected"
                        )
                    )
                else:
                    M_prev = M_est
                    ang_wrapped = math.degrees(math.atan2(b, a))
                    if prev_cam_angle is not None:
                        delta = ((ang_wrapped - prev_cam_angle + 180.0) % 360.0) - 180.0
                        unwrapped = prev_cam_angle + delta
                    else:
                        unwrapped = ang_wrapped
                    prev_cam_angle = unwrapped
                    frame_records.append(
                        _make_camera_record(
                            True,
                            mat3x3_to_rowmajor6(M_est),
                            best_inliers,
                            best_total,
                            g_cov,
                            a_cov,
                            best_err,
                            None,
                            unwrapped_angle_deg=unwrapped,
                        )
                    )
                    # Promote new chained keyframe if visible overlap with current keyframe gets small
                    if kf_pts.shape[0] > 0 and best_inliers < max(min_inliers * 1.5, len(kf_pts) * 0.30):
                        kf_gray = gray.copy()
                        kf_pts, _ = _extract_grid_features(gray, cur_mask)
                        M_kf = M_est.copy()

            prev_gray = gray
            prev_mask = cur_mask
            prev_pts = best_pts_dst if len(best_pts_dst) >= 50 else _extract_grid_features(gray, cur_mask)[0]
            frame_idx += 1
    finally:
        cap.release()

    # Post-check each shot: if almost no non-initial frames succeeded in a shot, mark frame 0 unobservable too
    for s in shots:
        sf, ef = int(s["startFrame"]), int(s["endFrame"])
        if ef <= sf or sf >= len(frame_records):
            continue
        sub = frame_records[sf + 1 : min(ef + 1, len(frame_records))]
        if sub and sum(1 for r in sub if r["observable"]) < max(1, int(len(sub) * 0.25)):
            if frame_records[sf]["observable"]:
                # Inherit dominant failure reason from shot
                reasons = [r["reason"] for r in sub if r["reason"]]
                dom_reason = reasons[0] if reasons else "shot_camera_unobservable"
                frame_records[sf] = _make_camera_record(False, None, 0, 0, 0.0, 0.0, None, dom_reason)

    valid_frames = sum(1 for r in frame_records if r["observable"])
    total_frames = len(frame_records)
    valid_ratio = round(valid_frames / float(max(1, total_frames)), 4)
    residuals = [r["reprojectionResidualPx"] for r in frame_records if r["observable"] and r["reprojectionResidualPx"] is not None]
    fail_counts: dict[str, int] = {}
    for r in frame_records:
        if not r["observable"] and r["reason"]:
            fail_counts[r["reason"]] = fail_counts.get(r["reason"], 0) + 1

    summary = {
        "status": "observable" if valid_ratio >= 0.5 else "unobservable",
        "validFrames": valid_frames,
        "totalFrames": total_frames,
        "validRatio": valid_ratio,
        "meanReprojectionResidualPx": round(float(np.mean(residuals)), 4) if residuals else None,
        "maxReprojectionResidualPx": round(float(np.max(residuals)), 4) if residuals else None,
        "failureReasonCounts": fail_counts,
    }
    return frame_records, summary


def classify_target_space(
    observations: list[dict[str, Any]],
    camera_records: list[dict[str, Any]],
    width: int,
    height: int,
    requested_space: str = "auto",
) -> tuple[str, str]:
    """
    Resolve coordinate space (screen | world | ambiguous) for a target.
    - Respects explicit requested_space ("screen" or "world").
    - When camera is unobservable -> "screen" (preserves screen coords, local=None).
    - When camera is static or target has <= 1 tracked frame -> "ambiguous" (honestly preserves ambiguity).
    - When camera moves significantly -> compares screen vs local motion energy & camera coupling!
    """
    if requested_space in ("screen", "world"):
        return requested_space, f"explicit_requested_{requested_space}"

    # Check camera motion over active shot frames where target is tracked
    tracked_pairs: list[tuple[dict[str, Any], dict[str, Any]]] = []
    for o in observations:
        if o.get("status") != "tracked" or o.get("screen") is None:
            continue
        f = int(o["frame"])
        if 0 <= f < len(camera_records) and camera_records[f]["observable"] and camera_records[f]["matrix"] is not None:
            tracked_pairs.append((o, camera_records[f]))

    if len(tracked_pairs) < 2:
        # Check if camera is unobservable across the shot
        any_obs_cam = any(
            0 <= int(o["frame"]) < len(camera_records) and camera_records[int(o["frame"])]["observable"]
            for o in observations
            if o.get("status") != "shot_outside"
        )
        if not any_obs_cam:
            return "screen", "camera_unobservable_keep_screen"
        return "ambiguous", "insufficient_frames_to_disambiguate_space"

    # Measure camera motion magnitude across the 5 screen probes
    probes = [(0.0, 0.0), (width - 1.0, 0.0), (0.0, height - 1.0), (width - 1.0, height - 1.0), (width * 0.5, height * 0.5)]
    max_probe_disp = 0.0
    cam_scales: list[float] = []
    cam_angles: list[float] = []
    for _, cam in tracked_pairs:
        a, c, tx, b, d, ty = cam["matrix"]
        cam_scales.append(math.hypot(a, b))
        cam_angles.append(float(cam["angleDeg"] or 0.0))
        for px, py in probes:
            nx = a * px + c * py + tx
            ny = b * px + d * py + ty
            max_probe_disp = max(max_probe_disp, math.hypot(nx - px, ny - py))

    cam_scale_span = max(cam_scales) - min(cam_scales)
    cam_angle_span = max(cam_angles) - min(cam_angles)
    if max_probe_disp < 4.0 and cam_scale_span < 0.025 and cam_angle_span < 1.5:
        return "ambiguous", "camera_static_cannot_disambiguate_layer"

    # Collect screen & candidate-local trajectories
    sx = np.array([float(o["screen"]["x"]) for o, _ in tracked_pairs], dtype=np.float64)
    sy = np.array([float(o["screen"]["y"]) for o, _ in tracked_pairs], dtype=np.float64)
    ss = np.array([float(o["screen"]["scale"]) for o, _ in tracked_pairs], dtype=np.float64)
    has_ang = all(o["screen"].get("angleDeg") is not None for o, _ in tracked_pairs)
    sa = np.array([float(o["screen"]["angleDeg"]) for o, _ in tracked_pairs], dtype=np.float64) if has_ang else None

    locals_list = [
        invert_camera_pose(cam["matrix"], o["screen"], cam.get("angleDeg"))
        for o, cam in tracked_pairs
    ]
    valid_locals = [lp for lp in locals_list if lp is not None]
    if len(valid_locals) < 2:
        return "screen", "camera_inversion_failed"

    lx = np.array([float(lp["x"]) for lp in valid_locals], dtype=np.float64)
    ly = np.array([float(lp["y"]) for lp in valid_locals], dtype=np.float64)
    ls = np.array([float(lp["scale"]) for lp in valid_locals], dtype=np.float64)
    la = np.array([float(lp["angleDeg"]) for lp in valid_locals], dtype=np.float64) if has_ang else None

    # 1. Screen-pinned check: nearly zero screen displacement while local displacement is large
    screen_pos_disp = float(np.max(np.hypot(sx - sx[0], sy - sy[0])))
    local_pos_disp = float(np.max(np.hypot(lx - lx[0], ly - ly[0])))
    if screen_pos_disp < 3.5 and local_pos_disp > max(6.0, screen_pos_disp * 2.5):
        return "screen", f"screen_stationary_under_camera_motion (screenDisp={screen_pos_disp:.2f}px, localDisp={local_pos_disp:.2f}px)"

    # 2. World-pinned check: nearly zero local displacement while screen displacement is large
    if local_pos_disp < 4.5 and screen_pos_disp > max(6.0, local_pos_disp * 2.5):
        return "world", f"world_stationary_under_camera_motion (localDisp={local_pos_disp:.2f}px, screenDisp={screen_pos_disp:.2f}px)"

    # 3. Moving target: compare linear-trajectory residual + scale/angle camera coupling!
    def _linear_fit_rmse(arr: np.ndarray) -> float:
        t = np.linspace(0.0, 1.0, len(arr))
        coef = np.polyfit(t, arr, 1)
        pred = coef[0] * t + coef[1]
        return float(np.sqrt(np.mean((arr - pred) ** 2)))

    screen_pos_nonlin = math.hypot(_linear_fit_rmse(sx), _linear_fit_rmse(sy))
    local_pos_nonlin = math.hypot(_linear_fit_rmse(lx), _linear_fit_rmse(ly))

    # Score world vs screen: lower score wins!
    score_screen = screen_pos_nonlin
    score_world = local_pos_nonlin

    if has_ang and sa is not None and la is not None and cam_angle_span >= 1.5:
        score_screen += _linear_fit_rmse(sa) * 1.5
        score_world += _linear_fit_rmse(la) * 1.5

    if cam_scale_span >= 0.03:
        # Compare scale deviation from smooth linear trend
        score_screen += _linear_fit_rmse(ss) * 40.0
        score_world += _linear_fit_rmse(ls) * 40.0
        # Extra bonus if local scale is nearly constant (~1.0) while screen scale tracks camera zoom!
        if float(np.std(ls)) < float(np.std(ss)) * 0.45:
            score_world -= 3.0
        elif float(np.std(ss)) < float(np.std(ls)) * 0.45:
            score_screen -= 3.0

    if score_world + 0.5 < score_screen:
        return "world", f"camera_coupled_world_motion (worldResidual={score_world:.3f} < screenResidual={score_screen:.3f})"
    if score_screen + 0.5 < score_world:
        return "screen", f"camera_decoupled_screen_motion (screenResidual={score_screen:.3f} < worldResidual={score_world:.3f})"
    return "ambiguous", f"insufficient_separation (worldResidual={score_world:.3f}, screenResidual={score_screen:.3f})"


def render_camera_side_by_side(
    video_path: str,
    camera_records: list[dict[str, Any]],
    out_video_path: str,
    fps: float = 30.0,
) -> bool:
    """
    Export a side-by-side comparison video:
      LEFT:  Original uncompensated video (camera OFF)
      RIGHT: Camera-compensated stabilized scene plane (inv(camera) applied, camera ON)
    """
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        return False
    w = int(round(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0))
    h = int(round(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0))
    if w <= 0 or h <= 0:
        cap.release()
        return False

    fourcc = cv2.VideoWriter_fourcc(*"mp4v")
    writer = cv2.VideoWriter(out_video_path, fourcc, max(1.0, fps), (w * 2, h))
    idx = 0
    try:
        while True:
            ok, frame = cap.read()
            if not ok or frame is None:
                break
            left = frame.copy()
            cv2.putText(left, "Camera Comp: OFF", (10, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (255, 255, 255), 2, cv2.LINE_AA)

            rec = camera_records[idx] if idx < len(camera_records) else None
            if rec and rec.get("observable") and rec.get("matrix"):
                M = np.array(rec["matrix"], dtype=np.float64).reshape(2, 3)
                M3 = mat2x3_to_3x3(M)
                try:
                    Minv = np.linalg.inv(M3)[:2, :].astype(np.float32)
                    right = cv2.warpAffine(frame, Minv, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)
                    label = f"Camera Comp: ON (inliers={rec['inlierCount']}, err={rec['reprojectionResidualPx']}px)"
                except np.linalg.LinAlgError:
                    right = frame.copy()
                    label = "Camera Comp: SINGULAR"
            else:
                right = frame.copy()
                reason = rec.get("reason") if rec else "off"
                label = f"Camera Comp: UNOBSERVABLE ({reason})"
            cv2.putText(right, label, (10, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (100, 255, 160), 2, cv2.LINE_AA)
            writer.write(np.hstack([left, right]))
            idx += 1
    finally:
        cap.release()
        writer.release()
    return idx > 0
