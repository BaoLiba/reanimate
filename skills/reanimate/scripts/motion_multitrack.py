#!/usr/bin/env python3
"""
Unified single-pass multi-target tracker with 1-to-1 association, occlusion freeze,
evidence-based identity recovery, and ambiguity detection (P4-6).

Key design guarantees:
  - Single-pass streaming decode shared across all targets (shared frame gradients).
  - Canonical initFrame appearance models are frozen forever (NEVER polluted during occlusion).
  - Optimal 1-to-1 spatial + appearance + kinematic bipartite association prevents ID swaps.
  - Strict re-ID gate prevents false re-identification onto distractors or when a target exits.
  - Explicitly detects visually indistinguishable crossings and reports status="unknown",
    reason="identity_ambiguous" instead of fabricating a recovery or swapping IDs.
  - Never inherits targets across shot hard cuts (status="shot_outside").
"""

from __future__ import annotations

import itertools
import math
from dataclasses import dataclass
from typing import Any, Optional

import cv2  # type: ignore
import numpy as np  # type: ignore

from motion_similarity import (  # type: ignore
    SimilarityMatchResult,
    SimilarityPose,
    SimilarityTargetModel,
    prepare_frame_gradients,
    track_target_on_frame,
)


@dataclass
class TargetTrackState:
    model: SimilarityTargetModel
    shot_id: str
    shot_start: int
    shot_end: int
    shot_start_ms: float
    prev_pose: SimilarityPose
    vel: tuple[float, float, float, float]
    lost_streak: int
    ever_initialized_forward: bool
    last_tracked_frame: int
    ambiguous_lockout: bool = False


def _models_visually_indistinguishable(a: SimilarityTargetModel, b: SimilarityTargetModel) -> bool:
    """Return True if two frozen canonical models are visually nearly identical."""
    # Check aspect/size similarity
    size_diff = abs(a.w - b.w) / max(1.0, float(max(a.w, b.w))) + abs(a.h - b.h) / max(1.0, float(max(a.h, b.h)))
    if size_diff > 0.25:
        return False
    # Lab chromaticity Bhattacharyya coefficient
    bc_ab = float(np.sum(np.sqrt(np.maximum(0.0, a.hist_ab * b.hist_ab))))
    bc_l = float(np.sum(np.sqrt(np.maximum(0.0, a.hist_l * b.hist_l))))
    mean_diff = float(np.linalg.norm(a.mean_bgr - b.mean_bgr))
    if bc_ab < 0.88 or bc_l < 0.85 or mean_diff > 22.0:
        return False
    # Resize template b to a's grid and compute pixel MAE + NCC
    tb = cv2.resize(b.template_bgr, (a.gw, a.gh), interpolation=cv2.INTER_LINEAR)
    mae = float(np.mean(np.linalg.norm(a.template_bgr - tb, axis=2)))
    return mae < 26.0


def _reid_passes_strict_gate(model: SimilarityTargetModel, match: SimilarityMatchResult, min_conf: float) -> bool:
    """Strict evidence gate required to recover a target after occlusion or loss (prevents false re-ID)."""
    reid_conf = max(min_conf + 0.08, 0.72)
    if match.confidence < reid_conf:
        return False
    if match.color_sim < 0.72:
        return False
    if match.inlier_ratio < 0.58:
        return False
    if not model.is_flat_interior and match.ncc < 0.55:
        return False
    return True


def _tracked_passes_gate(model: SimilarityTargetModel, match: SimilarityMatchResult, min_conf: float) -> bool:
    """Normal frame-to-frame acceptance gate (rejects fully hidden or severely occluded frames)."""
    if match.confidence < min_conf:
        return False
    if match.color_sim < 0.55:
        return False
    if match.inlier_ratio < 0.42:
        return False
    if not model.is_flat_interior and match.ncc < 0.40:
        return False
    return True


def _propose_for_target(
    state: TargetTrackState,
    frame_bgr: np.ndarray,
    frame_grads: tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray],
    min_confidence: float,
    width: int,
    height: int,
) -> list[SimilarityMatchResult]:
    """Generate 1..3 spatial candidate match proposals for a single target on the current frame."""
    model = state.model
    blur, gx_b, gy_b, gx_s, gy_s = frame_grads
    vx, vy, vs, va = state.vel
    proposals: list[SimilarityMatchResult] = []

    if state.lost_streak == 0:
        primary = track_target_on_frame(
            model=model,
            frame_bgr=frame_bgr,
            frame_grads=frame_grads,
            prev_pose=state.prev_pose,
            vel=state.vel,
            min_confidence=min_confidence,
            lost_streak=0,
        )
        proposals.append(primary)
        return proposals

    # Lost / occluded recovery:
    # 1. Try kinematic extrapolation along constant velocity (clamped to frame interior)
    pred_cx = state.prev_pose.x + vx * (state.lost_streak + 1)
    pred_cy = state.prev_pose.y + vy * (state.lost_streak + 1)
    if -model.w <= pred_cx <= width + model.w and -model.h <= pred_cy <= height + model.h:
        cand_pred = model.refine_and_evaluate(
            frame_bgr, blur, gx_b, gy_b, gx_s, gy_s,
            max(4.0, min(width - 5.0, pred_cx)),
            max(4.0, min(height - 5.0, pred_cy)),
            state.prev_pose.scale,
            state.prev_pose.angle_deg,
            state.prev_pose.angle_deg,
        )
        proposals.append(cand_pred)

    # 2. Try coarse search along kinematic corridor AND wider / full-frame fallback for long occlusions
    scales = sorted(set([round(state.prev_pose.scale, 2), 1.0]))
    if model.orientation_observable:
        angles = [state.prev_pose.angle_deg]
        if state.lost_streak >= 3:
            angles = [state.prev_pose.angle_deg + d for d in (-30.0, 0.0, 30.0)]
    else:
        angles = [0.0]

    # Search around predicted position first
    search_cx = max(0.0, min(float(width), pred_cx))
    search_cy = max(0.0, min(float(height), pred_cy))
    corridor_r = min(max(width, height), int(max(70, 50 + state.lost_streak * 14)))
    coarse = model.coarse_search(frame_bgr, search_cx, search_cy, corridor_r, scales, angles, top_k=3)

    # If lost >= 3 frames and corridor didn't find a strong hit, search whole frame!
    if state.lost_streak >= 3 and (not coarse or coarse[0][0] < 0.70):
        full_r = max(width, height)
        full_coarse = model.coarse_search(frame_bgr, width * 0.5, height * 0.5, full_r, scales, angles, top_k=4)
        coarse.extend(full_coarse)

    min_sep = max(12.0, min(model.w, model.h) * 0.4)
    for _, ccx, ccy, csc, cang in coarse:
        if any(math.hypot(ccx - p.pose.x, ccy - p.pose.y) < min_sep * 0.5 for p in proposals):
            continue
        cand = model.refine_and_evaluate(
            frame_bgr, blur, gx_b, gy_b, gx_s, gy_s,
            ccx, ccy, csc, cang, state.prev_pose.angle_deg,
        )
        proposals.append(cand)

    # Deduplicate spatially close proposals keeping highest confidence
    proposals.sort(key=lambda r: r.confidence, reverse=True)
    dedup: list[SimilarityMatchResult] = []
    for p in proposals:
        if all(math.hypot(p.pose.x - q.pose.x, p.pose.y - q.pose.y) >= min_sep for q in dedup):
            dedup.append(p)
            if len(dedup) >= 3:
                break
    return dedup


def _solve_one_to_one_assignment(
    score_matrix: np.ndarray,
    valid_matrix: np.ndarray,
) -> tuple[dict[int, int], float, Optional[float]]:
    """
    Solve optimal 1-to-1 assignment maximizing total score where valid_matrix[i, j] is True.
    Each target i can be assigned to at most one detection j (or unassigned = -1).
    Returns (best_assignment, best_score, second_best_score_or_None).
    """
    n_targets, n_dets = score_matrix.shape
    if n_targets == 0 or n_dets == 0:
        return {}, 0.0, None

    if n_targets <= 6 and n_dets <= 8:
        # Exact optimal search over all valid 1-to-1 assignments (tiny search space!)
        best_score = -1e9
        second_score = -1e9
        best_map: dict[int, int] = {}

        # Choices for each target i: -1 (unassigned) or valid det j
        choices_per_target: list[list[int]] = []
        for i in range(n_targets):
            c = [-1] + [j for j in range(n_dets) if valid_matrix[i, j]]
            choices_per_target.append(c)

        used = [False] * n_dets
        cur_map: dict[int, int] = {}

        def dfs(idx: int, acc: float) -> None:
            nonlocal best_score, second_score, best_map
            if idx == n_targets:
                if acc > best_score + 1e-9:
                    second_score = best_score
                    best_score = acc
                    best_map = dict(cur_map)
                elif acc > second_score + 1e-9:
                    second_score = acc
                return
            for j in choices_per_target[idx]:
                if j == -1:
                    dfs(idx + 1, acc)
                elif not used[j]:
                    used[j] = True
                    cur_map[idx] = j
                    dfs(idx + 1, acc + float(score_matrix[idx, j]))
                    del cur_map[idx]
                    used[j] = False

        dfs(0, 0.0)
        return best_map, best_score, (second_score if second_score > -1e8 else None)

    # Greedy fallback for larger target counts
    pairs: list[tuple[float, int, int]] = []
    for i in range(n_targets):
        for j in range(n_dets):
            if valid_matrix[i, j]:
                pairs.append((float(score_matrix[i, j]), i, j))
    pairs.sort(reverse=True)
    used_t: set[int] = set()
    used_d: set[int] = set()
    assign: dict[int, int] = {}
    total = 0.0
    for sc, i, j in pairs:
        if i not in used_t and j not in used_d:
            assign[i] = j
            used_t.add(i)
            used_d.add(j)
            total += sc
    return assign, total, None


def _make_obs_entry(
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
        "local": None,
        "predicted": pred_dict,
    }


def track_multiple_targets_single_pass(
    video_path: str,
    models: list[SimilarityTargetModel],
    shots: list[dict[str, Any]],
    timestamps_ms: list[float],
    width: int,
    height: int,
    min_confidence: float = 0.62,
) -> dict[str, list[dict[str, Any]]]:
    """
    Track 1..N targets in a SINGLE streaming video decode pass with 1-to-1 association,
    occlusion freeze, strict evidence-based re-ID, and indistinguishable-crossing ambiguity reporting.
    """
    frame_count = len(timestamps_ms)
    frame_shot_id: dict[int, str] = {}
    for s in shots:
        for f in range(s["startFrame"], s["endFrame"] + 1):
            frame_shot_id[f] = s["shotId"]

    # Initialize per-target state
    states: list[TargetTrackState] = []
    obs_by_id: dict[str, dict[int, dict[str, Any]]] = {}
    for m in models:
        active_shot = shots[0]
        for s in shots:
            if s["startFrame"] <= m.init_frame <= s["endFrame"]:
                active_shot = s
                break
        st = TargetTrackState(
            model=m,
            shot_id=active_shot["shotId"],
            shot_start=int(active_shot["startFrame"]),
            shot_end=int(active_shot["endFrame"]),
            shot_start_ms=float(active_shot["sourceStartMs"]),
            prev_pose=SimilarityPose(m.init_cx, m.init_cy, 1.0, 0.0),
            vel=(0.0, 0.0, 0.0, 0.0),
            lost_streak=0,
            ever_initialized_forward=False,
            last_tracked_frame=m.init_frame,
        )
        states.append(st)
        obs_by_id[m.id] = {}
        # Pre-fill shot_outside frames
        for f in range(frame_count):
            if f < st.shot_start or f > st.shot_end:
                src_ms = timestamps_ms[f]
                obs_by_id[m.id][f] = _make_obs_entry(
                    frame_idx=f,
                    src_ms=src_ms,
                    loc_ms=round(src_ms - st.shot_start_ms, 3),
                    tid=m.id,
                    shot_id=frame_shot_id.get(f, "shot-0"),
                    space=m.requested_space,
                    status="shot_outside",
                    confidence=0.0,
                    reason="shot_boundary_outside",
                    pose=None,
                    angle_observable=m.orientation_observable,
                )

    # Precompute pairwise visual similarity between models (for indistinguishable-crossing ambiguity guard)
    n_models = len(models)
    visually_similar_pairs: set[tuple[int, int]] = set()
    for i in range(n_models):
        for k in range(i + 1, n_models):
            if _models_visually_indistinguishable(models[i], models[k]):
                visually_similar_pairs.add((i, k))
                visually_similar_pairs.add((k, i))

    # Track whether any visually-similar pair has collided/overlapped closely in space
    collided_similar_pairs: set[tuple[int, int]] = set()
    pre_init_frames: dict[int, np.ndarray] = {}
    need_pre_init = any(st.model.init_frame > st.shot_start for st in states)

    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        raise RuntimeError(f"OpenCV failed to open video: {video_path}")

    f_idx = 0
    try:
        while f_idx < frame_count:
            ok, frame = cap.read()
            if not ok or frame is None:
                break
            src_ms = timestamps_ms[f_idx]

            # Buffer frames that fall before some target's initFrame inside its active shot
            if need_pre_init and any(st.shot_start <= f_idx < st.model.init_frame for st in states):
                pre_init_frames[f_idx] = frame.copy()

            # Partition active targets on this frame
            init_now_indices: list[int] = []
            track_now_indices: list[int] = []
            for idx, st in enumerate(states):
                if f_idx < st.shot_start or f_idx > st.shot_end:
                    continue
                if f_idx == st.model.init_frame:
                    init_now_indices.append(idx)
                elif f_idx > st.model.init_frame:
                    track_now_indices.append(idx)

            # Record exact initFrame anchors
            for idx in init_now_indices:
                st = states[idx]
                init_pose = SimilarityPose(st.model.init_cx, st.model.init_cy, 1.0, 0.0)
                st.prev_pose = init_pose
                st.vel = (0.0, 0.0, 0.0, 0.0)
                st.lost_streak = 0
                st.ever_initialized_forward = True
                st.last_tracked_frame = f_idx
                obs_by_id[st.model.id][f_idx] = _make_obs_entry(
                    frame_idx=f_idx,
                    src_ms=src_ms,
                    loc_ms=round(src_ms - st.shot_start_ms, 3),
                    tid=st.model.id,
                    shot_id=st.shot_id,
                    space=st.model.requested_space,
                    status="tracked",
                    confidence=1.0,
                    reason=None,
                    pose=init_pose,
                    angle_observable=st.model.orientation_observable,
                )

            if track_now_indices:
                # Compute frame gradients ONCE for all active targets!
                grads = prepare_frame_gradients(frame)

                # Step 1: Collect candidate detections from all active targets
                raw_dets: list[tuple[int, SimilarityMatchResult]] = []
                for idx in track_now_indices:
                    st = states[idx]
                    props = _propose_for_target(st, frame, grads, min_confidence, width, height)
                    for p in props:
                        raw_dets.append((idx, p))

                # Step 2: Cluster spatially overlapping proposals into unique physical detection slots
                # (enforces strict 1-to-1 exclusion: two targets CANNOT both claim the same blob!)
                det_slots: list[SimilarityMatchResult] = []
                # Sort by confidence descending so strongest physical blobs define slot centers
                for _, cand in sorted(raw_dets, key=lambda x: x[1].confidence, reverse=True):
                    if cand.confidence < min_confidence * 0.65:
                        continue
                    merged = False
                    for slot in det_slots:
                        sep_thr = max(14.0, min(width, height) * 0.055)
                        if math.hypot(cand.pose.x - slot.pose.x, cand.pose.y - slot.pose.y) < sep_thr:
                            merged = True
                            break
                    if not merged:
                        det_slots.append(cand)

                # Step 3: Build (n_active x n_slots) association matrix evaluating EACH target's
                # frozen canonical model on EACH detection slot!
                n_act = len(track_now_indices)
                n_slots = len(det_slots)
                score_mat = np.full((n_act, n_slots), -1e6, dtype=np.float64)
                valid_mat = np.zeros((n_act, n_slots), dtype=bool)
                eval_cache: dict[tuple[int, int], SimilarityMatchResult] = {}

                for a_i, t_idx in enumerate(track_now_indices):
                    st = states[t_idx]
                    m = st.model
                    pred_cx = st.prev_pose.x + st.vel[0] * (st.lost_streak + 1)
                    pred_cy = st.prev_pose.y + st.vel[1] * (st.lost_streak + 1)
                    speed = math.hypot(st.vel[0], st.vel[1])
                    # Spatial gate grows gracefully with speed and lost_streak
                    max_gate = max(65.0, 45.0 + speed * 3.0 + st.lost_streak * 22.0)

                    for s_j, slot in enumerate(det_slots):
                        dist_pred = math.hypot(slot.pose.x - pred_cx, slot.pose.y - pred_cy)
                        dist_prev = math.hypot(slot.pose.x - st.prev_pose.x, slot.pose.y - st.prev_pose.y)
                        dist_eff = min(dist_pred, dist_prev) if st.lost_streak == 0 else dist_pred
                        # Allow full-frame re-ID only when lost >= 3 frames AND strict appearance gate passes
                        if dist_eff > max_gate and st.lost_streak < 3:
                            continue

                        # Refine slot pose specifically against target m's frozen canonical model
                        blur, gx_b, gy_b, gx_s, gy_s = grads
                        ev = m.refine_and_evaluate(
                            frame, blur, gx_b, gy_b, gx_s, gy_s,
                            slot.pose.x, slot.pose.y, slot.pose.scale,
                            slot.pose.angle_deg if m.orientation_observable else 0.0,
                            st.prev_pose.angle_deg,
                        )
                        # Ensure refined result stayed anchored to this physical slot (didn't jump to another slot!)
                        if math.hypot(ev.pose.x - slot.pose.x, ev.pose.y - slot.pose.y) > max(20.0, max(m.w, m.h) * 0.65):
                            ev = m.evaluate_pose(frame, slot.pose.x, slot.pose.y, slot.pose.scale, st.prev_pose.angle_deg)

                        eval_cache[(a_i, s_j)] = ev
                        passes = (
                            _reid_passes_strict_gate(m, ev, min_confidence)
                            if st.lost_streak > 0
                            else _tracked_passes_gate(m, ev, min_confidence)
                        )
                        if not passes:
                            continue

                        # Combined association score: appearance confidence + color + gentle kinematic prior
                        sigma_d = max(35.0, 28.0 + st.lost_streak * 14.0)
                        kin_bonus = 0.22 * math.exp(-0.5 * (dist_eff / sigma_d) ** 2)
                        score_mat[a_i, s_j] = ev.confidence + 0.15 * ev.color_sim + kin_bonus
                        valid_mat[a_i, s_j] = True

                # Step 4: Solve optimal 1-to-1 assignment
                assignment, _, _ = _solve_one_to_one_assignment(score_mat, valid_mat)

                # Step 5: Indistinguishable-appearance crossing ambiguity check!
                # If two visually identical targets collide / overlap spatially, their identities
                # become genuinely indistinguishable after collision unless separated by clear appearance.
                ambiguous_targets: set[int] = set()
                for a_i in range(n_act):
                    ti = track_now_indices[a_i]
                    for a_k in range(a_i + 1, n_act):
                        tk = track_now_indices[a_k]
                        if (ti, tk) not in visually_similar_pairs:
                            continue
                        si, sk = states[ti], states[tk]
                        # Check proximity of predicted/assigned poses
                        pi = eval_cache[(a_i, assignment[a_i])].pose if a_i in assignment else SimilarityPose(
                            si.prev_pose.x + si.vel[0] * (si.lost_streak + 1),
                            si.prev_pose.y + si.vel[1] * (si.lost_streak + 1),
                            si.prev_pose.scale,
                            si.prev_pose.angle_deg,
                        )
                        pk = eval_cache[(a_k, assignment[a_k])].pose if a_k in assignment else SimilarityPose(
                            sk.prev_pose.x + sk.vel[0] * (sk.lost_streak + 1),
                            sk.prev_pose.y + sk.vel[1] * (sk.lost_streak + 1),
                            sk.prev_pose.scale,
                            sk.prev_pose.angle_deg,
                        )
                        sep = math.hypot(pi.x - pk.x, pi.y - pk.y)
                        collide_rad = max(si.model.w, si.model.h, sk.model.w, sk.model.h) * 0.95
                        if sep < collide_rad:
                            collided_similar_pairs.add((min(ti, tk), max(ti, tk)))
                        if (min(ti, tk), max(ti, tk)) in collided_similar_pairs:
                            # Visually identical objects overlapped -> check if appearance actually distinguishes them
                            if a_i in assignment and a_k in assignment:
                                di, dk = assignment[a_i], assignment[a_k]
                                stay_app = eval_cache[(a_i, di)].confidence + eval_cache[(a_k, dk)].confidence
                                ev_ik = eval_cache.get((a_i, dk))
                                ev_ki = eval_cache.get((a_k, di))
                                if ev_ik is not None and ev_ki is not None:
                                    swap_app = ev_ik.confidence + ev_ki.confidence
                                    if abs(stay_app - swap_app) < 0.12:
                                        ambiguous_targets.add(ti)
                                        ambiguous_targets.add(tk)
                                        si.ambiguous_lockout = True
                                        sk.ambiguous_lockout = True
                            elif sep < collide_rad or si.ambiguous_lockout or sk.ambiguous_lockout:
                                ambiguous_targets.add(ti)
                                ambiguous_targets.add(tk)
                                si.ambiguous_lockout = True
                                sk.ambiguous_lockout = True

                # Step 6: Commit frame observations and update states
                for a_i, t_idx in enumerate(track_now_indices):
                    st = states[t_idx]
                    m = st.model
                    if t_idx in ambiguous_targets or st.ambiguous_lockout:
                        st.lost_streak += 1
                        pred_pose = SimilarityPose(
                            st.prev_pose.x + st.vel[0] * st.lost_streak,
                            st.prev_pose.y + st.vel[1] * st.lost_streak,
                            st.prev_pose.scale,
                            st.prev_pose.angle_deg,
                        )
                        obs_by_id[m.id][f_idx] = _make_obs_entry(
                            frame_idx=f_idx,
                            src_ms=src_ms,
                            loc_ms=round(src_ms - st.shot_start_ms, 3),
                            tid=m.id,
                            shot_id=st.shot_id,
                            space=m.requested_space,
                            status="unknown",
                            confidence=0.0,
                            reason="identity_ambiguous",
                            pose=None,
                            angle_observable=m.orientation_observable,
                            predicted=pred_pose,
                        )
                    elif a_i in assignment:
                        s_j = assignment[a_i]
                        ev = eval_cache[(a_i, s_j)]
                        dt_f = max(1, f_idx - st.last_tracked_frame)
                        new_vel = (
                            (ev.pose.x - st.prev_pose.x) / dt_f,
                            (ev.pose.y - st.prev_pose.y) / dt_f,
                            (ev.pose.scale - st.prev_pose.scale) / dt_f,
                            (ev.pose.angle_deg - st.prev_pose.angle_deg) / dt_f,
                        )
                        if st.lost_streak == 0:
                            st.vel = tuple(0.65 * nv + 0.35 * ov for nv, ov in zip(new_vel, st.vel))  # type: ignore
                        else:
                            st.vel = new_vel
                        st.prev_pose = ev.pose
                        st.lost_streak = 0
                        st.last_tracked_frame = f_idx
                        obs_by_id[m.id][f_idx] = _make_obs_entry(
                            frame_idx=f_idx,
                            src_ms=src_ms,
                            loc_ms=round(src_ms - st.shot_start_ms, 3),
                            tid=m.id,
                            shot_id=st.shot_id,
                            space=m.requested_space,
                            status="tracked",
                            confidence=ev.confidence,
                            reason=None,
                            pose=ev.pose,
                            angle_observable=m.orientation_observable,
                        )
                    else:
                        st.lost_streak += 1
                        pred_pose = SimilarityPose(
                            st.prev_pose.x + st.vel[0] * st.lost_streak,
                            st.prev_pose.y + st.vel[1] * st.lost_streak,
                            st.prev_pose.scale,
                            st.prev_pose.angle_deg,
                        )
                        # Best rejected confidence for diagnostic reporting
                        best_rej_conf = max(
                            (eval_cache[(a_i, sj)].confidence for sj in range(n_slots) if (a_i, sj) in eval_cache),
                            default=0.0,
                        )
                        obs_by_id[m.id][f_idx] = _make_obs_entry(
                            frame_idx=f_idx,
                            src_ms=src_ms,
                            loc_ms=round(src_ms - st.shot_start_ms, 3),
                            tid=m.id,
                            shot_id=st.shot_id,
                            space=m.requested_space,
                            status="unknown",
                            confidence=best_rej_conf,
                            reason="low_confidence_or_occluded",
                            pose=None,
                            angle_observable=m.orientation_observable,
                            predicted=pred_pose,
                        )

            f_idx += 1
    finally:
        cap.release()

    # Optional backward pass for targets with initFrame > shot.startFrame (born late or initialized mid-shot)
    if pre_init_frames:
        for st in states:
            if st.model.init_frame <= st.shot_start:
                continue
            m = st.model
            prev_pose = SimilarityPose(m.init_cx, m.init_cy, 1.0, 0.0)
            vel = (0.0, 0.0, 0.0, 0.0)
            lost_streak = 0
            for bf in range(m.init_frame - 1, st.shot_start - 1, -1):
                src_ms = timestamps_ms[bf]
                frame = pre_init_frames.get(bf)
                if frame is None:
                    continue
                grads = prepare_frame_gradients(frame)
                match = track_target_on_frame(
                    model=m,
                    frame_bgr=frame,
                    frame_grads=grads,
                    prev_pose=prev_pose,
                    vel=vel,
                    min_confidence=min_confidence,
                    lost_streak=lost_streak,
                )
                if _tracked_passes_gate(m, match, min_confidence):
                    new_vel = (
                        match.pose.x - prev_pose.x,
                        match.pose.y - prev_pose.y,
                        match.pose.scale - prev_pose.scale,
                        match.pose.angle_deg - prev_pose.angle_deg,
                    )
                    vel = tuple(0.65 * nv + 0.35 * ov for nv, ov in zip(new_vel, vel)) if lost_streak == 0 else (0.0, 0.0, 0.0, 0.0)  # type: ignore
                    prev_pose = match.pose
                    lost_streak = 0
                    obs_by_id[m.id][bf] = _make_obs_entry(
                        frame_idx=bf,
                        src_ms=src_ms,
                        loc_ms=round(src_ms - st.shot_start_ms, 3),
                        tid=m.id,
                        shot_id=st.shot_id,
                        space=m.requested_space,
                        status="tracked",
                        confidence=match.confidence,
                        reason=None,
                        pose=match.pose,
                        angle_observable=m.orientation_observable,
                    )
                else:
                    lost_streak += 1
                    obs_by_id[m.id][bf] = _make_obs_entry(
                        frame_idx=bf,
                        src_ms=src_ms,
                        loc_ms=round(src_ms - st.shot_start_ms, 3),
                        tid=m.id,
                        shot_id=st.shot_id,
                        space=m.requested_space,
                        status="unknown",
                        confidence=match.confidence,
                        reason="target_not_appeared",
                        pose=None,
                        angle_observable=m.orientation_observable,
                    )

    # Finalize ordered observation lists & refine unknown reasons honestly
    result: dict[str, list[dict[str, Any]]] = {}
    for st in states:
        tid = st.model.id
        ordered = [obs_by_id[tid][f] for f in range(frame_count)]
        in_shot_tracked = [o["frame"] for o in ordered if o["status"] == "tracked"]
        first_t = in_shot_tracked[0] if in_shot_tracked else None
        last_t = in_shot_tracked[-1] if in_shot_tracked else None
        for o in ordered:
            if o["status"] != "unknown":
                continue
            if o["reason"] == "identity_ambiguous":
                continue
            f = int(o["frame"])
            if first_t is None:
                o["reason"] = "tracking_failed"
            elif f < first_t:
                o["reason"] = "target_not_appeared"
            elif f < last_t:
                o["reason"] = "target_occluded"
            else:
                pred = o.get("predicted")
                if pred and (pred["x"] < 0 or pred["x"] > width or pred["y"] < 0 or pred["y"] > height):
                    o["reason"] = "target_left_frame"
                else:
                    o["reason"] = "tracking_failed"
        result[tid] = ordered

    return result
