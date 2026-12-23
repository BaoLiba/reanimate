#!/usr/bin/env python3
"""
Target specification parser and validator for Reanimate P4 motion-scene analysis.
Supports `reanimate.targets.v1` and single-target `--roi` initialization.
Rejects duplicate IDs, out-of-bounds ROIs, invalid frames, invalid spaces, and conflicting options.
"""

from __future__ import annotations

import json
import math
import os
from typing import Any, Optional

VALID_SPACES = {"auto", "screen", "world"}
TARGETS_SCHEMA = "reanimate.targets.v1"


def _is_finite_number(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))


def parse_roi_string(raw: str) -> list[float]:
    parts = [p.strip() for p in str(raw).split(",")]
    if len(parts) != 4:
        raise ValueError(f"--roi must be x,y,w,h (got {raw!r})")
    vals: list[float] = []
    for p in parts:
        try:
            v = float(p)
        except ValueError as exc:
            raise ValueError(f"--roi contains non-numeric value {p!r}") from exc
        if not math.isfinite(v):
            raise ValueError(f"--roi contains non-finite value {p!r}")
        vals.append(v)
    if vals[2] <= 0 or vals[3] <= 0:
        raise ValueError(f"--roi width and height must be > 0 (got {vals[2]}x{vals[3]})")
    return vals


def load_and_validate_targets(
    targets_path: Optional[str],
    roi_raw: Optional[str],
    init_frame: int = 0,
    space_override: Optional[str] = None,
    single_id: str = "T0",
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """
    Parse target specifications from either --targets or --roi (mutually exclusive).
    Returns (targets, provenance).
    """
    if targets_path and roi_raw:
        raise ValueError("Mutually exclusive options: provide either --targets or --roi, not both.")
    if not targets_path and not roi_raw:
        raise ValueError("Either --targets <reanimate.targets.v1> or --roi x,y,w,h is required.")

    if space_override is not None and space_override not in VALID_SPACES:
        raise ValueError(f"Invalid --space {space_override!r}; expected one of {sorted(VALID_SPACES)}")

    targets: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    provenance: dict[str, Any] = {
        "initializationMode": "assisted_initial_boxes",
        "assistedInitialization": True,
        "manualInputs": [],
    }

    if targets_path:
        abs_path = os.path.abspath(targets_path)
        if not os.path.exists(abs_path):
            raise FileNotFoundError(f"Targets file not found: {abs_path}")
        with open(abs_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if not isinstance(data, dict):
            raise ValueError("Targets file root must be a JSON object.")
        schema = data.get("schema")
        if schema != TARGETS_SCHEMA:
            raise ValueError(f"Invalid targets schema {schema!r}; expected {TARGETS_SCHEMA!r}")
        raw_list = data.get("targets")
        if not isinstance(raw_list, list) or len(raw_list) == 0:
            raise ValueError("targets.targets must be a non-empty array.")

        provenance["targetsFile"] = os.path.basename(abs_path)
        provenance["manualInputs"].append("targets_file")

        for idx, item in enumerate(raw_list):
            if not isinstance(item, dict):
                raise ValueError(f"targets[{idx}] must be an object.")
            tid = item.get("id")
            if not isinstance(tid, str) or not tid.strip():
                raise ValueError(f"targets[{idx}].id must be a non-empty string.")
            tid = tid.strip()
            if tid in seen_ids:
                raise ValueError(f"Duplicate target id {tid!r} in targets file.")
            seen_ids.add(tid)

            ifr = item.get("initFrame", 0)
            if not isinstance(ifr, int) or isinstance(ifr, bool) or ifr < 0:
                raise ValueError(f"targets[{idx}] ({tid}).initFrame must be a non-negative integer (got {ifr!r}).")

            roi = item.get("roi")
            if not isinstance(roi, list) or len(roi) != 4 or not all(_is_finite_number(v) for v in roi):
                raise ValueError(f"targets[{idx}] ({tid}).roi must be [x, y, w, h] of finite numbers.")
            rx, ry, rw, rh = [float(v) for v in roi]
            if rw <= 0 or rh <= 0:
                raise ValueError(f"targets[{idx}] ({tid}).roi width/height must be positive (got {rw}x{rh}).")

            raw_space = item.get("space", "auto")
            if raw_space not in VALID_SPACES:
                raise ValueError(
                    f"targets[{idx}] ({tid}).space must be one of {sorted(VALID_SPACES)} (got {raw_space!r})."
                )
            eff_space = space_override if space_override is not None else raw_space
            if raw_space != "auto" or space_override is not None:
                provenance["manualInputs"].append(f"space:{tid}={eff_space}")

            targets.append(
                {
                    "id": tid,
                    "initFrame": ifr,
                    "roi": [rx, ry, rw, rh],
                    "requestedSpace": eff_space,
                }
            )
    else:
        if not isinstance(init_frame, int) or isinstance(init_frame, bool) or init_frame < 0:
            raise ValueError(f"--init-frame must be a non-negative integer (got {init_frame!r}).")
        roi = parse_roi_string(roi_raw or "")
        eff_space = space_override if space_override is not None else "auto"
        provenance["manualInputs"].append("cli_roi")
        if init_frame != 0:
            provenance["manualInputs"].append(f"cli_init_frame:{init_frame}")
        if eff_space != "auto":
            provenance["manualInputs"].append(f"cli_space:{eff_space}")
        targets.append(
            {
                "id": single_id,
                "initFrame": init_frame,
                "roi": roi,
                "requestedSpace": eff_space,
            }
        )

    return targets, provenance


def validate_targets_against_video(
    targets: list[dict[str, Any]],
    width: int,
    height: int,
    frame_count: int,
) -> None:
    """Validate every target ROI and initFrame against decoded video dimensions and frame count."""
    if width <= 0 or height <= 0:
        raise ValueError(f"Invalid video dimensions {width}x{height}.")
    if frame_count <= 0:
        raise ValueError("Video has zero frames.")
    for t in targets:
        tid = t["id"]
        ifr = int(t["initFrame"])
        if ifr < 0 or ifr >= frame_count:
            raise ValueError(
                f"Target {tid!r} initFrame {ifr} is out of video frame range [0, {frame_count - 1}]."
            )
        rx, ry, rw, rh = t["roi"]
        if rx < -0.5 or ry < -0.5 or rx + rw > width + 0.5 or ry + rh > height + 0.5:
            raise ValueError(
                f"Target {tid!r} roi [{rx}, {ry}, {rw}, {rh}] exceeds video bounds {width}x{height}."
            )
