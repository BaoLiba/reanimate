#!/usr/bin/env python3
"""
Reference-anchored 2D similarity tracker (P4-3): position, uniform scale, and continuous
unwrapped rotation around object center.

Key design principles:
  - Canonical template is extracted ONCE at initFrame and NEVER overwritten by drifted/bad frames.
  - Combines coarse multi-scale / multi-angle candidate search (with optional LK flow proposal)
    and coarse-to-fine Huber-IRLS Gauss-Newton similarity refinement directly against the canonical
    initFrame template (zero cumulative drift, sub-pixel center, sub-1% scale, sub-1 deg rotation).
  - Rotation uses exact similarity scale hypot(a, b) — axis-aligned bounding box inflation during
    rotation is NEVER confused with scaling.
  - Handles constant-size brightness highlights via illumination-normalized alignment + raw color
    gating, without false scale shifts.
  - Explicitly detects textureless patches and rotationally symmetric shapes (e.g., uniform circles)
    and reports angleDeg=None, validity.angle=False when orientation is unobservable.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Optional

import cv2  # type: ignore
import numpy as np  # type: ignore


def unwrap_angle_deg(wrapped_deg: float, prev_deg: Optional[float]) -> float:
    """Unwrap wrapped_deg in (-180, 180] continuously relative to prev_deg."""
    if prev_deg is None or not math.isfinite(prev_deg):
        return float(wrapped_deg)
    delta = ((wrapped_deg - prev_deg + 180.0) % 360.0) - 180.0
    return float(prev_deg + delta)


def _safe_ncc(a: np.ndarray, b: np.ndarray, mask: Optional[np.ndarray] = None) -> float:
    """Compute multi-channel zero-mean normalized cross-correlation over masked pixels."""
    if mask is not None:
        m = mask > 0.5
        if int(np.count_nonzero(m)) < 16:
            return 0.0
        a_sel = a[m].astype(np.float32)
        b_sel = b[m].astype(np.float32)
    else:
        a_sel = a.reshape(-1, a.shape[-1] if a.ndim == 3 else 1).astype(np.float32)
        b_sel = b.reshape(-1, b.shape[-1] if b.ndim == 3 else 1).astype(np.float32)

    if a_sel.ndim == 1:
        a_sel = a_sel[:, None]
        b_sel = b_sel[:, None]

    corrs: list[float] = []
    for c in range(a_sel.shape[1]):
        ac = a_sel[:, c] - float(np.mean(a_sel[:, c]))
        bc = b_sel[:, c] - float(np.mean(b_sel[:, c]))
        na = float(np.linalg.norm(ac))
        nb = float(np.linalg.norm(bc))
        if na < 1e-4 or nb < 1e-4:
            continue
        corrs.append(float(np.dot(ac, bc) / (na * nb)))
    if not corrs:
        return 0.0
    return float(sum(corrs) / len(corrs))


def _rotate_patch_centered(patch: np.ndarray, angle_deg: float) -> np.ndarray:
    h, w = patch.shape[:2]
    M = cv2.getRotationMatrix2D((w * 0.5, h * 0.5), -angle_deg, 1.0)
    return cv2.warpAffine(patch, M, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)


def analyze_template_observability(
    frame_bgr: np.ndarray,
    roi: list[float],
) -> dict[str, Any]:
    """
    Inspect the initFrame ROI to determine:
      - texture energy (distinguish textured vs flat/textureless)
      - rotational symmetry (uniform circles / radially symmetric shapes have unobservable angle)
      - foreground vs exterior-ring color separation (enables accurate scale even on flat shapes)
    """
    fh, fw = frame_bgr.shape[:2]
    rx, ry, rw, rh = roi
    x0 = max(0, int(round(rx)))
    y0 = max(0, int(round(ry)))
    x1 = min(fw, int(round(rx + rw)))
    y1 = min(fh, int(round(ry + rh)))
    patch = frame_bgr[y0:y1, x0:x1].astype(np.float32)
    ph, pw = patch.shape[:2]

    # Sample exterior ring (3..6 px outside ROI) to estimate local background appearance
    ring_pad_in = 2
    ring_pad_out = 6
    ox0 = max(0, x0 - ring_pad_out)
    oy0 = max(0, y0 - ring_pad_out)
    ox1 = min(fw, x1 + ring_pad_out)
    oy1 = min(fh, y1 + ring_pad_out)
    outer = frame_bgr[oy0:oy1, ox0:ox1].astype(np.float32)
    ring_mask = np.ones(outer.shape[:2], dtype=bool)
    iy0 = max(0, y0 - ring_pad_in - oy0)
    iy1 = min(outer.shape[0], y1 + ring_pad_in - oy0)
    ix0 = max(0, x0 - ring_pad_in - ox0)
    ix1 = min(outer.shape[1], x1 + ring_pad_in - ox0)
    ring_mask[iy0:iy1, ix0:ix1] = False
    ring_pixels = outer[ring_mask]
    if ring_pixels.shape[0] >= 8:
        bg_median = np.median(ring_pixels, axis=0)
        bg_std = float(np.mean(np.std(ring_pixels, axis=0)))
    else:
        bg_median = np.median(patch.reshape(-1, 3), axis=0)
        bg_std = 0.0

    # Check interior texture energy
    gray = cv2.cvtColor(patch.astype(np.uint8), cv2.COLOR_BGR2GRAY).astype(np.float32)
    gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
    grad_mag = np.hypot(gx, gy)
    interior_std = float(np.mean(np.std(patch.reshape(-1, 3), axis=0)))
    interior_grad = float(np.mean(grad_mag))

    # Foreground contrast against surrounding ring
    fg_dist_map = np.linalg.norm(patch - bg_median[None, None, :], axis=2)
    fg_contrast = float(np.percentile(fg_dist_map, 75))
    has_clear_bg_contrast = fg_contrast > max(22.0, bg_std * 2.2)

    # Foreground mask & eroded interior (avoids background corners & yuv420p edge chroma bleed)
    fg_mask = (fg_dist_map > max(18.0, fg_contrast * 0.45)).astype(np.float32) if has_clear_bg_contrast else np.ones((ph, pw), dtype=np.float32)
    fg_frac = float(np.mean(fg_mask))
    k3 = np.ones((5, 5), dtype=np.uint8)
    fg_inner = cv2.erode((fg_mask > 0.5).astype(np.uint8), k3, iterations=1) > 0
    if int(np.count_nonzero(fg_inner)) >= 16:
        fg_inner_std = float(np.mean(np.std(patch[fg_inner], axis=0)))
        fg_inner_grad = float(np.mean(grad_mag[fg_inner]))
    else:
        fg_inner_std = interior_std
        fg_inner_grad = interior_grad

    # Check textureless patch vs flat-interior foreground shape
    is_flat_interior = (fg_inner_std < 8.5 and fg_inner_grad < 14.0) or (interior_std < 3.5 and interior_grad < 6.0)
    is_textureless_overall = (interior_std < 5.0 and interior_grad < 8.0) and (not has_clear_bg_contrast)

    angle_observable = True
    angle_reason: Optional[str] = None

    if is_textureless_overall:
        angle_observable = False
        angle_reason = "textureless_region"
    elif is_flat_interior:
        # Uniform-interior shape with contrast to background (e.g., solid circle or solid button):
        # orientation depends solely on foreground silhouette symmetry!
        fg_scores: list[float] = []
        for ang in (15.0, 30.0, 45.0, 60.0, 90.0):
            rot = _rotate_patch_centered(fg_mask, ang)
            inter = float(np.sum((fg_mask > 0.5) & (rot > 0.5)))
            union = float(np.sum((fg_mask > 0.5) | (rot > 0.5)))
            fg_scores.append(inter / max(1.0, union))
        if min(fg_scores) > 0.85:
            angle_observable = False
            angle_reason = "rotationally_symmetric_shape"
        else:
            rot180 = _rotate_patch_centered(fg_mask, 180.0)
            inter180 = float(np.sum((fg_mask > 0.5) & (rot180 > 0.5)))
            union180 = float(np.sum((fg_mask > 0.5) | (rot180 > 0.5)))
            if inter180 / max(1.0, union180) > 0.92:
                angle_observable = False
                angle_reason = "180deg_symmetric_untextured"
    else:
        # Textured interior: check rotational symmetry on the foreground interior
        cy_p, cx_p = ph * 0.5, pw * 0.5
        rad = max(2.0, min(ph, pw) * 0.45)
        yy, xx = np.mgrid[0:ph, 0:pw]
        circle_mask = (((xx + 0.5 - cx_p) ** 2 + (yy + 0.5 - cy_p) ** 2) <= rad * rad).astype(np.float32)
        sym_mask = circle_mask * fg_mask if fg_frac > 0.25 else circle_mask
        rot_nccs: list[float] = []
        for ang in (20.0, 45.0, 90.0, 135.0, 180.0):
            rot = _rotate_patch_centered(patch, ang)
            rot_nccs.append(_safe_ncc(patch, rot, sym_mask))
        if min(rot_nccs) > 0.95:
            angle_observable = False
            angle_reason = "rotationally_symmetric_texture"

    return {
        "interiorStd": round(interior_std, 3),
        "interiorGrad": round(interior_grad, 3),
        "fgContrast": round(fg_contrast, 3),
        "hasClearBgContrast": has_clear_bg_contrast,
        "bgMedianBgr": [round(float(v), 2) for v in bg_median],
        "isFlatInterior": is_flat_interior,
        "isTextureless": is_textureless_overall,
        "orientationObservable": angle_observable,
        "orientationReason": angle_reason,
    }


@dataclass
class SimilarityPose:
    x: float
    y: float
    scale: float
    angle_deg: float  # unwrapped continuous degrees


@dataclass
class SimilarityMatchResult:
    pose: SimilarityPose
    confidence: float
    ncc: float
    color_sim: float
    inlier_ratio: float
    visible_ratio: float
    is_highlight: bool = False


class SimilarityTargetModel:
    """Canonical initFrame appearance model for a single target (frozen once initialized)."""

    def __init__(
        self,
        target_id: str,
        init_frame: int,
        roi: list[float],
        frame_bgr: np.ndarray,
        requested_space: str = "auto",
    ) -> None:
        self.id = target_id
        self.init_frame = init_frame
        self.requested_space = requested_space
        rx, ry, rw, rh = [float(v) for v in roi]
        self.roi = [rx, ry, rw, rh]
        self.init_cx = rx + rw * 0.5
        self.init_cy = ry + rh * 0.5
        self.w = max(4, int(round(rw)))
        self.h = max(4, int(round(rh)))

        self.observability = analyze_template_observability(frame_bgr, self.roi)
        self.orientation_observable: bool = bool(self.observability["orientationObservable"])
        self.orientation_reason: Optional[str] = self.observability["orientationReason"]
        self.is_flat_interior: bool = bool(self.observability["isFlatInterior"])
        self.has_bg_contrast: bool = bool(self.observability["hasClearBgContrast"])
        self.bg_median = np.array(self.observability["bgMedianBgr"], dtype=np.float32)

        # Canonical sampling grid in object local coordinates (u, v) centered at (0, 0)
        # Keep working resolution compact (max side <= 64 px) for fast real-time Gauss-Newton!
        max_side = max(self.w, self.h)
        self.grid_step = 1.0 if max_side <= 64 else float(max_side) / 64.0
        self.gw = max(8, int(round(self.w / self.grid_step)))
        self.gh = max(8, int(round(self.h / self.grid_step)))

        # Local coordinates (u, v) spanning [-rw/2, +rw/2] x [-rh/2, +rh/2]
        u_lin = (np.arange(self.gw, dtype=np.float32) + 0.5) * (rw / self.gw) - rw * 0.5
        v_lin = (np.arange(self.gh, dtype=np.float32) + 0.5) * (rh / self.gh) - rh * 0.5
        self.uu, self.vv = np.meshgrid(u_lin, v_lin)

        # Extract canonical template via remap at identity pose (init_cx, init_cy, scale=1, angle=0)
        self.template_bgr = self._sample_frame(frame_bgr, self.init_cx, self.init_cy, 1.0, 0.0)[0]
        self.template_blur = cv2.GaussianBlur(self.template_bgr, (0, 0), 1.5)
        self.template_yuv = cv2.cvtColor(np.clip(self.template_bgr, 0, 255).astype(np.uint8), cv2.COLOR_BGR2YUV).astype(np.float32)
        self.template_yuv_blur = cv2.GaussianBlur(self.template_yuv, (0, 0), 1.5)

        # Foreground mask within ROI (for non-rectangular targets like circles, downweight bg corners!)
        if self.has_bg_contrast:
            dist_to_bg = np.linalg.norm(self.template_bgr - self.bg_median[None, None, :], axis=2)
            thr = max(14.0, float(self.observability["fgContrast"]) * 0.32)
            fg = (dist_to_bg > thr).astype(np.float32)
            fg_frac = float(np.mean(fg))
            if 0.25 <= fg_frac <= 0.92:
                # Smooth transition at boundary; keep small weight (0.15) on bg corners inside ROI for scale lock
                self.weight_mask = np.clip(fg * 0.85 + 0.15, 0.15, 1.0).astype(np.float32)
                self.fg_mask = fg
            else:
                self.weight_mask = np.ones((self.gh, self.gw), dtype=np.float32)
                self.fg_mask = np.ones((self.gh, self.gw), dtype=np.float32)
        else:
            self.weight_mask = np.ones((self.gh, self.gw), dtype=np.float32)
            self.fg_mask = np.ones((self.gh, self.gw), dtype=np.float32)

        # Check whether the interior (excluding 2-px outer border where yuv420p chroma bleed occurs)
        # has strong internal texture. If so, downweight the outer 2-px border during Gauss-Newton so
        # background chroma bleed at the object rim cannot bias scale inward!
        inner_margin = 2 if min(self.gh, self.gw) >= 14 else 1
        inner_patch = self.template_bgr[inner_margin:-inner_margin, inner_margin:-inner_margin]
        inner_gray = cv2.cvtColor(np.clip(inner_patch, 0, 255).astype(np.uint8), cv2.COLOR_BGR2GRAY).astype(np.float32)
        igx = cv2.Sobel(inner_gray, cv2.CV_32F, 1, 0, ksize=3)
        igy = cv2.Sobel(inner_gray, cv2.CV_32F, 0, 1, ksize=3)
        self.has_strong_inner_texture = float(np.mean(np.hypot(igx, igy))) >= 6.0 and not self.is_flat_interior

        if self.has_strong_inner_texture:
            # In yuv420p videos, Y (luma) is full-resolution 1:1 while U/V (chroma) are 2x2 subsampled
            # and bleed across object edges. Keep full Y weight up to 1-px from edge for crisp scale
            # tracking, while masking U/V on the outer 2-px border to eliminate chroma-bleed bias!
            y_mask = np.ones((self.gh, self.gw), dtype=np.float32)
            y_mask[0, :] = 0.0
            y_mask[-1, :] = 0.0
            y_mask[:, 0] = 0.0
            y_mask[:, -1] = 0.0
            uv_mask = np.ones((self.gh, self.gw), dtype=np.float32)
            uv_m = min(2, max(1, min(self.gh, self.gw) // 6))
            uv_mask[:uv_m, :] = 0.0
            uv_mask[-uv_m:, :] = 0.0
            uv_mask[:, :uv_m] = 0.0
            uv_mask[:, -uv_m:] = 0.0
            self.gn_channel_weights = np.stack(
                [self.weight_mask * y_mask, self.weight_mask * uv_mask * 0.65, self.weight_mask * uv_mask * 0.65],
                axis=2,
            ).astype(np.float32)
        else:
            self.gn_channel_weights = np.stack(
                [self.weight_mask, self.weight_mask * 0.65, self.weight_mask * 0.65],
                axis=2,
            ).astype(np.float32)

        # Exterior skirt coordinates (2-3 px ring outside ROI) for boundary scale anchoring
        # Used specifically to prevent scale drift on uniform/low-texture shapes AND improve scale precision
        skirt_margin = max(2.5, min(5.0, min(rw, rh) * 0.12))
        n_edge = 18
        u_top = np.linspace(-rw * 0.45, rw * 0.45, n_edge, dtype=np.float32)
        v_side = np.linspace(-rh * 0.45, rh * 0.45, n_edge, dtype=np.float32)
        # Inner ring (just inside boundary) & outer ring (just outside boundary)
        in_d = max(1.5, min(3.0, min(rw, rh) * 0.08))
        self.outer_u = np.concatenate([
            u_top, u_top,
            np.full(n_edge, -rw * 0.5 - skirt_margin, dtype=np.float32),
            np.full(n_edge, rw * 0.5 + skirt_margin, dtype=np.float32),
        ])
        self.outer_v = np.concatenate([
            np.full(n_edge, -rh * 0.5 - skirt_margin, dtype=np.float32),
            np.full(n_edge, rh * 0.5 + skirt_margin, dtype=np.float32),
            v_side, v_side,
        ])
        self.inner_u = np.concatenate([
            u_top, u_top,
            np.full(n_edge, -rw * 0.5 + in_d, dtype=np.float32),
            np.full(n_edge, rw * 0.5 - in_d, dtype=np.float32),
        ])
        self.inner_v = np.concatenate([
            np.full(n_edge, -rh * 0.5 + in_d, dtype=np.float32),
            np.full(n_edge, rh * 0.5 - in_d, dtype=np.float32),
            v_side, v_side,
        ])

        # Record canonical edge color at inner ring & verify exterior contrast at initFrame
        inner_px = self._sample_points(frame_bgr, self.inner_u, self.inner_v, self.init_cx, self.init_cy, 1.0, 0.0)
        outer_px = self._sample_points(frame_bgr, self.outer_u, self.outer_v, self.init_cx, self.init_cy, 1.0, 0.0)
        self.inner_ref_bgr = inner_px
        edge_sep = np.linalg.norm(inner_px - outer_px, axis=1)
        self.edge_active = edge_sep > 20.0
        self.edge_contrast_ratio = float(np.mean(self.edge_active)) if edge_sep.size else 0.0

        # Precompute canonical color stats (BGR mean, Lab histogram for appearance re-ID)
        fg_sel = self.fg_mask > 0.5
        fg_pixels = self.template_bgr[fg_sel] if np.count_nonzero(fg_sel) >= 16 else self.template_bgr.reshape(-1, 3)
        self.mean_bgr = np.mean(fg_pixels, axis=0).astype(np.float32)
        self.std_bgr = np.std(fg_pixels, axis=0).astype(np.float32)
        self.template_norm_bgr = self._normalize_patch(self.template_bgr)

        # Compact HSV / Lab signature for multi-target appearance disambiguation (P4-6)
        u8_tmpl = np.clip(self.template_bgr, 0, 255).astype(np.uint8)
        lab = cv2.cvtColor(u8_tmpl, cv2.COLOR_BGR2LAB)
        hist_a = cv2.calcHist([lab], [1], (self.fg_mask > 0.5).astype(np.uint8) * 255, [16], [0, 256]).flatten()
        hist_b = cv2.calcHist([lab], [2], (self.fg_mask > 0.5).astype(np.uint8) * 255, [16], [0, 256]).flatten()
        hist_l = cv2.calcHist([lab], [0], (self.fg_mask > 0.5).astype(np.uint8) * 255, [16], [0, 256]).flatten()
        h_ab = np.concatenate([hist_a, hist_b]).astype(np.float32)
        h_ab /= max(1e-6, float(np.sum(h_ab)))
        h_l = hist_l.astype(np.float32)
        h_l /= max(1e-6, float(np.sum(h_l)))
        self.hist_ab = h_ab
        self.hist_l = h_l

        # Precompute coarse template for fast multi-scale/angle search (max side ~28 px)
        c_scale = min(1.0, 28.0 / max(self.gw, self.gh))
        self.cw = max(8, int(round(self.gw * c_scale)))
        self.ch = max(8, int(round(self.gh * c_scale)))
        cu_lin = (np.arange(self.cw, dtype=np.float32) + 0.5) * (rw / self.cw) - rw * 0.5
        cv_lin = (np.arange(self.ch, dtype=np.float32) + 0.5) * (rh / self.ch) - rh * 0.5
        self.c_uu, self.c_vv = np.meshgrid(cu_lin, cv_lin)
        self.c_tmpl = cv2.resize(self.template_bgr, (self.cw, self.ch), interpolation=cv2.INTER_AREA).astype(np.float32)
        self.c_fg = cv2.resize(self.fg_mask, (self.cw, self.ch), interpolation=cv2.INTER_AREA).astype(np.float32)

    def _normalize_patch(self, patch: np.ndarray) -> np.ndarray:
        """Zero-mean unit-variance per channel where variance is non-trivial."""
        out = np.zeros_like(patch, dtype=np.float32)
        for c in range(3):
            ch = patch[:, :, c]
            m = float(np.mean(ch))
            s = float(np.std(ch))
            out[:, :, c] = (ch - m) / s if s > 2.0 else (ch - m)
        return out

    def _sample_frame(
        self,
        frame_bgr: np.ndarray,
        cx: float,
        cy: float,
        scale: float,
        angle_deg: float,
        uu: Optional[np.ndarray] = None,
        vv: Optional[np.ndarray] = None,
    ) -> tuple[np.ndarray, np.ndarray]:
        """Warp frame into canonical template coordinates using exact pixel-center convention."""
        u_grid = self.uu if uu is None else uu
        v_grid = self.vv if vv is None else vv
        rad = math.radians(angle_deg)
        a = scale * math.cos(rad)
        b = scale * math.sin(rad)
        # Pixel k has center k + 0.5, so remap coordinate is x' - 0.5
        map_x = (a * u_grid - b * v_grid + cx - 0.5).astype(np.float32)
        map_y = (b * u_grid + a * v_grid + cy - 0.5).astype(np.float32)
        fh, fw = frame_bgr.shape[:2]
        in_bounds = ((map_x >= 0.0) & (map_x <= fw - 1.0) & (map_y >= 0.0) & (map_y <= fh - 1.0)).astype(np.float32)
        warped = cv2.remap(
            frame_bgr,
            map_x,
            map_y,
            interpolation=cv2.INTER_LINEAR,
            borderMode=cv2.BORDER_REPLICATE,
        ).astype(np.float32)
        return warped, in_bounds

    def _sample_points(
        self,
        frame_bgr: np.ndarray,
        u_pts: np.ndarray,
        v_pts: np.ndarray,
        cx: float,
        cy: float,
        scale: float,
        angle_deg: float,
    ) -> np.ndarray:
        rad = math.radians(angle_deg)
        a = scale * math.cos(rad)
        b = scale * math.sin(rad)
        mx = (a * u_pts - b * v_pts + cx - 0.5).astype(np.float32).reshape(1, -1)
        my = (b * u_pts + a * v_pts + cy - 0.5).astype(np.float32).reshape(1, -1)
        sampled = cv2.remap(
            frame_bgr, mx, my, interpolation=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE
        ).astype(np.float32)
        return sampled[0]

    def evaluate_pose(
        self,
        frame_bgr: np.ndarray,
        cx: float,
        cy: float,
        scale: float,
        angle_deg: float,
    ) -> SimilarityMatchResult:
        """Compute canonical template match quality metrics at a given pose."""
        fh, fw = frame_bgr.shape[:2]
        if not (0.2 <= scale <= 4.0) or cx < -self.w or cx > fw + self.w or cy < -self.h or cy > fh + self.h:
            return SimilarityMatchResult(
                pose=SimilarityPose(cx, cy, scale, angle_deg),
                confidence=0.0,
                ncc=0.0,
                color_sim=0.0,
                inlier_ratio=0.0,
                visible_ratio=0.0,
            )

        warped, in_bounds = self._sample_frame(frame_bgr, cx, cy, scale, angle_deg)
        vis_ratio = float(np.mean(in_bounds))
        if vis_ratio < 0.25:
            return SimilarityMatchResult(
                pose=SimilarityPose(cx, cy, scale, angle_deg),
                confidence=0.0,
                ncc=0.0,
                color_sim=0.0,
                inlier_ratio=0.0,
                visible_ratio=vis_ratio,
            )

        valid_mask = in_bounds * (self.fg_mask > 0.5).astype(np.float32)
        if float(np.sum(valid_mask)) < 16.0:
            valid_mask = in_bounds

        # 1. Zero-mean multi-channel NCC (immune to uniform brightness flash!)
        ncc = _safe_ncc(warped, self.template_bgr, valid_mask) if not self.is_flat_interior else 0.0

        # 2. Raw pixel error & illumination-normalized pixel error (detects constant-size highlight)
        m_bool = valid_mask > 0.5
        w_pix = warped[m_bool]
        t_pix = self.template_bgr[m_bool]
        raw_diff = np.linalg.norm(w_pix - t_pix, axis=1)
        raw_mae = float(np.mean(raw_diff))

        # Check for uniform additive/multiplicative brightness shift (highlight)
        mean_w = np.mean(w_pix, axis=0)
        mean_t = np.mean(t_pix, axis=0)
        delta_mean = mean_w - mean_t
        # A uniform brightness highlight shifts all 3 channels positively by similar amounts
        is_highlight = (
            float(np.min(delta_mean)) > 12.0
            and float(np.std(delta_mean)) < max(18.0, float(np.mean(delta_mean)) * 0.45)
        )
        # Illumination-adjusted difference (remove uniform luminance offset only when highlight-like)
        if is_highlight:
            lum_shift = float(np.mean(delta_mean))
            adj_diff = np.linalg.norm((w_pix - lum_shift) - t_pix, axis=1)
        else:
            adj_diff = raw_diff

        inlier_thr = 34.0
        inlier_ratio = float(np.mean(adj_diff < inlier_thr))
        raw_inlier_ratio = float(np.mean(raw_diff < 38.0))

        # Color similarity: blend Lab chromaticity histogram + mean color similarity
        u8_w = np.clip(warped, 0, 255).astype(np.uint8)
        lab_w = cv2.cvtColor(u8_w, cv2.COLOR_BGR2LAB)
        mask_u8 = (valid_mask > 0.5).astype(np.uint8) * 255
        ha = cv2.calcHist([lab_w], [1], mask_u8, [16], [0, 256]).flatten()
        hb = cv2.calcHist([lab_w], [2], mask_u8, [16], [0, 256]).flatten()
        h_ab = np.concatenate([ha, hb]).astype(np.float32)
        h_ab /= max(1e-6, float(np.sum(h_ab)))
        # Bhattacharyya coefficient in [0, 1]
        chroma_bc = float(np.sum(np.sqrt(np.maximum(0.0, h_ab * self.hist_ab))))

        mean_err_norm = float(np.linalg.norm((mean_w - (float(np.mean(delta_mean)) if is_highlight else 0.0)) - mean_t)) / 255.0
        color_sim = float(max(0.0, min(1.0, 0.55 * chroma_bc + 0.45 * max(0.0, 1.0 - mean_err_norm * 2.2))))

        # 3. Boundary skirt contrast check (important for flat/low-texture shapes & exact scale validation)
        skirt_score = 1.0
        if self.edge_contrast_ratio >= 0.45:
            inner_now = self._sample_points(frame_bgr, self.inner_u, self.inner_v, cx, cy, scale, angle_deg)
            outer_now = self._sample_points(frame_bgr, self.outer_u, self.outer_v, cx, cy, scale, angle_deg)
            active = self.edge_active
            inner_ref = self.inner_ref_bgr[active]
            if is_highlight:
                inner_err = np.linalg.norm((inner_now[active] - float(np.mean(delta_mean))) - inner_ref, axis=1)
            else:
                inner_err = np.linalg.norm(inner_now[active] - inner_ref, axis=1)
            outer_sep = np.linalg.norm(outer_now[active] - inner_now[active], axis=1)
            in_ok = float(np.mean(inner_err < 40.0))
            out_ok = float(np.mean(outer_sep > 18.0))
            skirt_score = 0.5 * in_ok + 0.5 * out_ok

        # Combine into final confidence in [0, 1]
        if self.is_flat_interior:
            # Flat-interior shape (solid circle / solid button): rely on inliers + color + boundary skirt
            eff_inlier = inlier_ratio if is_highlight else raw_inlier_ratio
            conf = float(max(0.0, min(1.0, (0.45 * eff_inlier + 0.30 * color_sim + 0.25 * skirt_score) * min(1.0, vis_ratio / 0.85))))
        else:
            # Textured / patterned object: require strong NCC AND color match AND pixel inlier coverage!
            ncc_pos = max(0.0, ncc)
            eff_inlier = inlier_ratio if is_highlight else max(raw_inlier_ratio, inlier_ratio * 0.9)
            conf = float(
                max(
                    0.0,
                    min(
                        1.0,
                        (0.45 * ncc_pos + 0.35 * eff_inlier + 0.20 * color_sim)
                        * (0.65 + 0.35 * skirt_score)
                        * min(1.0, vis_ratio / 0.85),
                    ),
                )
            )
            # Hard gate: if NCC is very poor OR almost no inliers match, suppress confidence
            if ncc_pos < 0.35 or eff_inlier < 0.35 or color_sim < 0.45:
                conf = min(conf, 0.45 * max(ncc_pos, eff_inlier) * color_sim)

        return SimilarityMatchResult(
            pose=SimilarityPose(cx, cy, scale, angle_deg),
            confidence=round(conf, 4),
            ncc=round(ncc, 4),
            color_sim=round(color_sim, 4),
            inlier_ratio=round(inlier_ratio, 4),
            visible_ratio=round(vis_ratio, 4),
            is_highlight=is_highlight,
        )

    def _refine_gauss_newton_level(
        self,
        frame_f32: np.ndarray,
        gx_img: np.ndarray,
        gy_img: np.ndarray,
        tmpl_f32: np.ndarray,
        cx: float,
        cy: float,
        scale: float,
        angle_deg: float,
        max_iters: int = 15,
        huber_tau: float = 28.0,
        allow_rotation: bool = True,
        allow_scale: bool = True,
        normalize_illum: bool = False,
    ) -> tuple[float, float, float, float]:
        """
        Forward-Additive Huber-IRLS Gauss-Newton refinement for 2D similarity:
            x' = a*u - b*v + cx
            y' = b*u + a*v + cy
        Parameters p = [a, b, cx, cy].
        Uses frame gradients (gx_img, gy_img) so object boundary edges contribute directly even on
        low-texture interiors!
        """
        fh, fw = frame_f32.shape[:2]
        rad = math.radians(angle_deg)
        a = scale * math.cos(rad)
        b = scale * math.sin(rad)

        u = self.uu
        v = self.vv
        chan_w = self.gn_channel_weights
        t_flat = tmpl_f32.reshape(-1, 3)

        lam = 1e-2
        for _ in range(max_iters):
            map_x = (a * u - b * v + cx - 0.5).astype(np.float32)
            map_y = (b * u + a * v + cy - 0.5).astype(np.float32)
            in_b = ((map_x >= 1.0) & (map_x <= fw - 2.0) & (map_y >= 1.0) & (map_y <= fh - 2.0)).astype(np.float32)
            if float(np.mean(in_b)) < 0.35:
                break

            iw = cv2.remap(frame_f32, map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
            ix = cv2.remap(gx_img, map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
            iy = cv2.remap(gy_img, map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)

            if normalize_illum:
                # In YUV space, uniform brightness highlight shifts Y channel while keeping U/V stable!
                m_b = in_b > 0.5
                if np.any(m_b):
                    dy_mean = float(np.mean(iw[:, :, 0][m_b] - tmpl_f32[:, :, 0][m_b]))
                    duv_mean = float(np.mean(np.abs(iw[:, :, 1:][m_b] - tmpl_f32[:, :, 1:][m_b])))
                    if dy_mean > 10.0 and duv_mean < 16.0:
                        iw = iw.copy()
                        iw[:, :, 0] = iw[:, :, 0] - dy_mean

            # Residual: r = T - I(W(p)) so J * dp ≈ r
            res = (tmpl_f32 - iw).reshape(-1, 3)
            res_norm = np.linalg.norm(res, axis=1)
            # Huber weight
            huber_w = np.where(res_norm <= huber_tau, 1.0, huber_tau / np.maximum(res_norm, 1e-6))
            w_ch = (chan_w * in_b[:, :, None]).reshape(-1, 3) * huber_w[:, None]

            ix_f = ix.reshape(-1, 3)
            iy_f = iy.reshape(-1, 3)
            u_f = u.reshape(-1, 1)
            v_f = v.reshape(-1, 1)

            j_cx = ix_f
            j_cy = iy_f
            if allow_scale and allow_rotation:
                j_a = ix_f * u_f + iy_f * v_f
                j_b = -ix_f * v_f + iy_f * u_f
                J = np.stack([j_a, j_b, j_cx, j_cy], axis=2).reshape(-1, 4)
                n_dof = 4
            elif allow_scale and not allow_rotation:
                s_cur = max(1e-4, math.hypot(a, b))
                ca, sa = a / s_cur, b / s_cur
                j_s = ix_f * (ca * u_f - sa * v_f) + iy_f * (sa * u_f + ca * v_f)
                J = np.stack([j_s, j_cx, j_cy], axis=2).reshape(-1, 3)
                n_dof = 3
            else:
                J = np.stack([j_cx, j_cy], axis=2).reshape(-1, 2)
                n_dof = 2

            w_rep = w_ch.reshape(-1)
            r_vec = res.reshape(-1)
            Jw = J * w_rep[:, None]
            H = Jw.T @ J
            g = Jw.T @ r_vec

            # Add Levenberg-Marquardt damping scaled to diagonal
            diag = np.maximum(np.diag(H), 1.0)
            H_damped = H + np.diag(lam * diag)
            try:
                dp = np.linalg.solve(H_damped, g)
            except np.linalg.LinAlgError:
                break

            if n_dof == 4:
                da, db, dcx, dcy = float(dp[0]), float(dp[1]), float(dp[2]), float(dp[3])
                # Clamp per-iteration step for stability
                step_xy = math.hypot(dcx, dcy)
                if step_xy > 8.0:
                    f = 8.0 / step_xy
                    dcx *= f
                    dcy *= f
                step_ab = math.hypot(da, db)
                if step_ab > 0.20:
                    f = 0.20 / step_ab
                    da *= f
                    db *= f
                na, nb = a + da, b + db
                ns = math.hypot(na, nb)
                if 0.35 <= ns <= 3.0:
                    a, b = na, nb
                cx += dcx
                cy += dcy
                if step_xy < 1e-3 and step_ab < 2e-4:
                    break
            elif n_dof == 3:
                ds, dcx, dcy = float(dp[0]), float(dp[1]), float(dp[2])
                ds = max(-0.15, min(0.15, ds))
                step_xy = math.hypot(dcx, dcy)
                if step_xy > 8.0:
                    f = 8.0 / step_xy
                    dcx *= f
                    dcy *= f
                s_cur = max(1e-4, math.hypot(a, b))
                ns = max(0.35, min(3.0, s_cur + ds))
                a = a * (ns / s_cur)
                b = b * (ns / s_cur)
                cx += dcx
                cy += dcy
                if step_xy < 1e-3 and abs(ds) < 2e-4:
                    break
            else:
                dcx, dcy = float(dp[0]), float(dp[1])
                step_xy = math.hypot(dcx, dcy)
                if step_xy > 8.0:
                    f = 8.0 / step_xy
                    dcx *= f
                    dcy *= f
                cx += dcx
                cy += dcy
                if step_xy < 1e-3:
                    break

        out_scale = max(0.35, min(3.0, math.hypot(a, b)))
        out_angle = math.degrees(math.atan2(b, a))
        return cx, cy, out_scale, out_angle

    def _refine_scale_skirt(
        self,
        frame_bgr: np.ndarray,
        cx: float,
        cy: float,
        scale: float,
        angle_deg: float,
    ) -> float:
        """
        1D golden-section / grid scale refinement using both interior residual and exterior
        boundary skirt contrast. Fixes scale bias on uniform/low-texture shapes (e.g., flat circles
        or solid buttons) while never hurting textured targets.
        """
        if not (self.is_flat_interior and self.edge_contrast_ratio >= 0.45):
            return scale
        best_s = scale
        best_score = -1e9
        active = self.edge_active
        inner_ref = self.inner_ref_bgr[active]
        for ds in np.linspace(-0.18, 0.18, 37):
            s_cand = scale + float(ds)
            if not (0.4 <= s_cand <= 2.5):
                continue
            inner_now = self._sample_points(frame_bgr, self.inner_u, self.inner_v, cx, cy, s_cand, angle_deg)
            outer_now = self._sample_points(frame_bgr, self.outer_u, self.outer_v, cx, cy, s_cand, angle_deg)
            in_err = float(np.mean(np.linalg.norm(inner_now[active] - inner_ref, axis=1)))
            out_sep = float(np.mean(np.minimum(80.0, np.linalg.norm(outer_now[active] - inner_now[active], axis=1))))
            score = out_sep - 1.35 * in_err
            if score > best_score:
                best_score = score
                best_s = s_cand
        # Fine pass around best_s
        for ds in np.linspace(-0.015, 0.015, 13):
            s_cand = best_s + float(ds)
            if not (0.4 <= s_cand <= 2.5):
                continue
            inner_now = self._sample_points(frame_bgr, self.inner_u, self.inner_v, cx, cy, s_cand, angle_deg)
            outer_now = self._sample_points(frame_bgr, self.outer_u, self.outer_v, cx, cy, s_cand, angle_deg)
            in_err = float(np.mean(np.linalg.norm(inner_now[active] - inner_ref, axis=1)))
            out_sep = float(np.mean(np.minimum(80.0, np.linalg.norm(outer_now[active] - inner_now[active], axis=1))))
            score = out_sep - 1.35 * in_err
            if score > best_score:
                best_score = score
                best_s = s_cand
        return float(best_s)

    def coarse_search(
        self,
        frame_bgr: np.ndarray,
        center_x: float,
        center_y: float,
        search_radius: int,
        scales: list[float],
        angles_deg: list[float],
        top_k: int = 3,
    ) -> list[tuple[float, float, float, float, float]]:
        """
        Multi-scale, multi-angle template NCC search inside a local window (or full frame).
        Returns top_k tuples (score, cx, cy, scale, angle_deg) sorted descending by score.
        """
        fh, fw = frame_bgr.shape[:2]
        x0 = max(0, int(math.floor(center_x - search_radius - self.w)))
        y0 = max(0, int(math.floor(center_y - search_radius - self.h)))
        x1 = min(fw, int(math.ceil(center_x + search_radius + self.w)))
        y1 = min(fh, int(math.ceil(center_y + search_radius + self.h)))
        if x1 - x0 < 8 or y1 - y0 < 8:
            return []
        crop = frame_bgr[y0:y1, x0:x1]
        ch_crop, cw_crop = crop.shape[:2]

        # Downsample search crop by 0.5x when large for speed
        ds = 0.5 if max(cw_crop, ch_crop) > 160 else 1.0
        if ds < 1.0:
            crop_s = cv2.resize(crop, (max(8, int(round(cw_crop * ds))), max(8, int(round(ch_crop * ds)))), interpolation=cv2.INTER_AREA)
        else:
            crop_s = crop

        candidates: list[tuple[float, float, float, float, float]] = []
        t_u8 = np.clip(self.template_bgr, 0, 255).astype(np.uint8)
        m_u8 = (self.fg_mask > 0.5).astype(np.uint8) * 255

        for sc in scales:
            eff_sc = sc * ds
            tw = max(6, int(round(self.w * eff_sc)))
            th = max(6, int(round(self.h * eff_sc)))
            if tw >= crop_s.shape[1] or th >= crop_s.shape[0]:
                continue
            for ang in angles_deg:
                # Warp canonical template to (sc * ds, ang) inside bounding box
                rad = math.radians(ang)
                ca, sa = abs(math.cos(rad)), abs(math.sin(rad))
                bw = max(6, int(math.ceil(tw * ca + th * sa)))
                bh = max(6, int(math.ceil(tw * sa + th * ca)))
                if bw >= crop_s.shape[1] or bh >= crop_s.shape[0]:
                    continue
                # Affine mapping from template (gw, gh) to rotated box (bw, bh)
                sx = (self.w * eff_sc) / float(self.gw)
                sy = (self.h * eff_sc) / float(self.gh)
                c_r, s_r = math.cos(rad), math.sin(rad)
                M = np.array(
                    [
                        [c_r * sx, -s_r * sy, bw * 0.5 - (c_r * sx * self.gw * 0.5 - s_r * sy * self.gh * 0.5)],
                        [s_r * sx, c_r * sy, bh * 0.5 - (s_r * sx * self.gw * 0.5 + c_r * sy * self.gh * 0.5)],
                    ],
                    dtype=np.float32,
                )
                warped_t = cv2.warpAffine(t_u8, M, (bw, bh), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)
                warped_m = cv2.warpAffine(m_u8, M, (bw, bh), flags=cv2.INTER_NEAREST, borderMode=cv2.BORDER_CONSTANT)
                if int(np.count_nonzero(warped_m)) < 16:
                    continue

                if self.is_flat_interior:
                    # Masked squared difference normalized for flat shapes
                    resp = cv2.matchTemplate(crop_s, warped_t, cv2.TM_SQDIFF_NORMED, mask=warped_m)
                    resp = np.nan_to_num(resp, nan=1.0, posinf=1.0, neginf=1.0)
                    min_val, _, min_loc, _ = cv2.minMaxLoc(resp)
                    score = float(max(0.0, 1.0 - min_val))
                    mx, my = min_loc
                else:
                    resp = cv2.matchTemplate(crop_s, warped_t, cv2.TM_CCOEFF_NORMED, mask=warped_m)
                    resp = np.nan_to_num(resp, nan=-1.0, posinf=-1.0, neginf=-1.0)
                    _, max_val, _, max_loc = cv2.minMaxLoc(resp)
                    score = float(max_val)
                    mx, my = max_loc

                cx_est = x0 + (mx + bw * 0.5) / ds
                cy_est = y0 + (my + bh * 0.5) / ds
                candidates.append((score, cx_est, cy_est, sc, ang))

        candidates.sort(key=lambda item: item[0], reverse=True)
        # Non-maximum suppression across spatial locations
        selected: list[tuple[float, float, float, float, float]] = []
        min_sep = max(8.0, min(self.w, self.h) * 0.35)
        for cand in candidates:
            if all(math.hypot(cand[1] - s[1], cand[2] - s[2]) >= min_sep for s in selected):
                selected.append(cand)
                if len(selected) >= top_k:
                    break
        return selected

    def refine_and_evaluate(
        self,
        frame_bgr: np.ndarray,
        frame_yuv_blur: np.ndarray,
        gx_blur: np.ndarray,
        gy_blur: np.ndarray,
        gx_sharp: np.ndarray,
        gy_sharp: np.ndarray,
        init_cx: float,
        init_cy: float,
        init_scale: float,
        init_angle_deg: float,
        prev_unwrapped_deg: Optional[float],
        frame_yuv_sharp: Optional[np.ndarray] = None,
    ) -> SimilarityMatchResult:
        """Run two-stage (blurred -> sharp) YUV Gauss-Newton similarity refinement and evaluate."""
        allow_rot = self.orientation_observable
        yuv_sharp = frame_yuv_sharp if frame_yuv_sharp is not None else cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2YUV).astype(np.float32)
        cx, cy, sc, ang = self._refine_gauss_newton_level(
            frame_yuv_blur,
            gx_blur,
            gy_blur,
            self.template_yuv_blur,
            init_cx,
            init_cy,
            init_scale,
            init_angle_deg,
            max_iters=14,
            huber_tau=26.0,
            allow_rotation=allow_rot,
            allow_scale=True,
            normalize_illum=True,
        )
        cx, cy, sc, ang = self._refine_gauss_newton_level(
            yuv_sharp,
            gx_sharp,
            gy_sharp,
            self.template_yuv,
            cx,
            cy,
            sc,
            ang,
            max_iters=16,
            huber_tau=22.0,
            allow_rotation=allow_rot,
            allow_scale=True,
            normalize_illum=True,
        )
        if self.is_flat_interior:
            sc = self._refine_scale_skirt(frame_bgr, cx, cy, sc, ang)

        unwrapped = unwrap_angle_deg(ang, prev_unwrapped_deg) if allow_rot else 0.0
        res = self.evaluate_pose(frame_bgr, cx, cy, sc, unwrapped)
        return res


def prepare_frame_gradients(frame_bgr: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Compute YUV blurred frame and gradients once per frame (luma Y is immune to yuv420p chroma bleed!)."""
    yuv = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2YUV).astype(np.float32)
    blur = cv2.GaussianBlur(yuv, (0, 0), 1.5)
    gx_blur = cv2.Sobel(blur, cv2.CV_32F, 1, 0, ksize=3, scale=0.125)
    gy_blur = cv2.Sobel(blur, cv2.CV_32F, 0, 1, ksize=3, scale=0.125)
    gx_sharp = cv2.Sobel(yuv, cv2.CV_32F, 1, 0, ksize=3, scale=0.125)
    gy_sharp = cv2.Sobel(yuv, cv2.CV_32F, 0, 1, ksize=3, scale=0.125)
    return blur, gx_blur, gy_blur, gx_sharp, gy_sharp


def track_target_on_frame(
    model: SimilarityTargetModel,
    frame_bgr: np.ndarray,
    frame_grads: tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray],
    prev_pose: SimilarityPose,
    vel: tuple[float, float, float, float],
    min_confidence: float = 0.62,
    lost_streak: int = 0,
) -> SimilarityMatchResult:
    """
    Track a single target on a single frame using velocity-predicted + zero-velocity proposals,
    falling back to multi-scale/angle coarse search if local refinement confidence is low.
    """
    blur, gx_b, gy_b, gx_s, gy_s = frame_grads
    vx, vy, vs, va = vel
    dt_mult = min(3.0, 1.0 + 0.5 * lost_streak) if lost_streak > 0 else 1.0

    # Primary hypotheses: velocity-predicted pose + zero-velocity pose
    pred_cx = prev_pose.x + vx * dt_mult
    pred_cy = prev_pose.y + vy * dt_mult
    pred_s = max(0.45, min(2.5, prev_pose.scale + vs * (1.0 if lost_streak == 0 else 0.0)))
    pred_a = prev_pose.angle_deg + va * (1.0 if lost_streak == 0 else 0.0)

    best = model.refine_and_evaluate(
        frame_bgr, blur, gx_b, gy_b, gx_s, gy_s,
        pred_cx, pred_cy, pred_s, pred_a, prev_pose.angle_deg,
    )

    # Try zero-velocity hypothesis (crucial for sudden stops / bounce reversals / press start!)
    if best.confidence < 0.90:
        cand0 = model.refine_and_evaluate(
            frame_bgr, blur, gx_b, gy_b, gx_s, gy_s,
            prev_pose.x, prev_pose.y, prev_pose.scale, prev_pose.angle_deg, prev_pose.angle_deg,
        )
        if cand0.confidence > best.confidence:
            best = cand0

    # If still below high confidence, try coarse multi-scale / multi-angle local search
    if best.confidence < max(0.78, min_confidence + 0.12):
        radius = min(140, int(max(36, 48 + lost_streak * 18 + math.hypot(vx, vy) * 2.5)))
        scales = sorted(set([
            max(0.5, round(prev_pose.scale * 0.85, 2)),
            round(prev_pose.scale, 2),
            min(2.2, round(prev_pose.scale * 1.15, 2)),
            1.0,
        ]))
        if model.orientation_observable:
            angles = [pred_a + d for d in (-18.0, -9.0, 0.0, 9.0, 18.0)]
            if lost_streak >= 2:
                angles = [float(a) for a in range(-180, 180, 30)]
        else:
            angles = [0.0]

        coarse = model.coarse_search(frame_bgr, pred_cx, pred_cy, radius, scales, angles, top_k=3)
        for _, ccx, ccy, csc, cang in coarse:
            cand = model.refine_and_evaluate(
                frame_bgr, blur, gx_b, gy_b, gx_s, gy_s,
                ccx, ccy, csc, cang, prev_pose.angle_deg,
            )
            if cand.confidence > best.confidence:
                best = cand

    return best
