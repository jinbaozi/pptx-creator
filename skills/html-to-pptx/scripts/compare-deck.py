#!/usr/bin/env python3
"""Compare source HTML slide screenshots with rendered PPTX slides.

Pillow decodes RGB pixels and NumPy aggregates fixed-size tiles. The
comparator refuses to resize either image: a dimension mismatch means that
the source and candidate are not comparable evidence and therefore fails the
gate.  The report retains the historical mean RGB-channel difference while
adding normalized MAE, global SSIM, and a deterministic worst-tile diagnostic.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
from functools import lru_cache
from pathlib import Path
import numpy as np

from PIL import Image, ImageChops, ImageStat


DEFAULT_THRESHOLD = 48.0
DEFAULT_SSIM_THRESHOLD = 0.85
DEFAULT_NORMALIZED_MAE_THRESHOLD = 12.0 / 255.0
DEFAULT_WORST_TILE_MAE_THRESHOLD = 0.20
DEFAULT_BAD_PIXEL_THRESHOLD = 0.10
DEFAULT_BAD_PIXEL_RATIO = 0.80
DEFAULT_TILE_SIZE = 64


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def tile_means(values: np.ndarray, size: int) -> np.ndarray:
    """Include partial edge tiles and keep row-major ordering for tied scores."""
    height, width = values.shape
    rows = np.arange(0, height, size)
    cols = np.arange(0, width, size)
    counts = np.minimum(size, height - rows)[:, None] * np.minimum(size, width - cols)
    return np.add.reduceat(np.add.reduceat(values, rows, axis=0), cols, axis=1) / counts


def image_metrics(reference, candidate, difference, tile_size, bad_pixel_threshold):
    delta = np.asarray(difference).sum(axis=2) / 765.0
    tile_mae = tile_means(delta, tile_size).round(6)
    row, col = np.unravel_index(tile_mae.argmax(), tile_mae.shape)
    x, y = int(col * tile_size), int(row * tile_size)
    tile = delta[y:y + tile_size, x:x + tile_size]
    worst = {"x": x, "y": y, "width": tile.shape[1], "height": tile.shape[0],
             "mae": float(tile_mae[row, col]), "badPixelRatio": round(float((tile > bad_pixel_threshold).mean()), 6)}

    weights = np.array([299., 587., 114.])
    left = (np.asarray(reference) @ weights) / 1000.
    right = (np.asarray(candidate) @ weights) / 1000.
    mu, nu = tile_means(left, 8), tile_means(right, 8)
    variance = tile_means(left * left + right * right, 8) - mu * mu - nu * nu
    covariance = tile_means(left * right, 8) - mu * nu
    c1, c2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2
    score = ((2 * mu * nu + c1) * (2 * covariance + c2)
             / ((mu * mu + nu * nu + c1) * (variance + c2)))
    return float(score.clip(0, 1).mean()), worst


def compare_images(
    reference: Image.Image,
    candidate: Image.Image,
    diff_path: Path,
    *,
    tile_size: int,
    bad_pixel_threshold: float,
) -> dict:
    size_match = reference.size == candidate.size
    result = {
        "diff": None,
        "referenceSize": {"width": reference.width, "height": reference.height},
        "candidateSize": {"width": candidate.width, "height": candidate.height},
        "sizeMatch": size_match,
    }
    if not size_match:
        result.update({"meanAbsChannelDiff": None, "normalizedMae": None, "similarity": None, "ssim": None, "worstTile": None, "worstTileMae": None, "worstTileBadPixelRatio": None, "passed": False, "failureReason": "source and candidate image dimensions must match exactly"})
        return result
    difference = ImageChops.difference(reference, candidate)
    difference.save(diff_path)
    mean = sum(ImageStat.Stat(difference).mean) / 3.0
    normalized_mae = mean / 255.0
    ssim, worst_tile = image_metrics(reference, candidate, difference, tile_size, bad_pixel_threshold)
    result.update({
        "diff": str(diff_path.resolve()),
        "meanAbsChannelDiff": round(mean, 4),
        "normalizedMae": round(normalized_mae, 8),
        "similarity": round(max(0.0, 1.0 - normalized_mae), 6),
        "ssim": round(ssim, 8),
        "worstTile": worst_tile,
        "worstTileMae": worst_tile["mae"],
        "worstTileBadPixelRatio": worst_tile["badPixelRatio"],
    })
    return result


def compare(
    reference_path: Path,
    candidate_path: Path,
    diff_path: Path,
    *,
    tile_size: int,
    bad_pixel_threshold: float,
) -> dict:
    with Image.open(reference_path) as reference_image, Image.open(candidate_path) as candidate_image:
        reference = reference_image.convert("RGB")
        candidate = candidate_image.convert("RGB")
        result = {
            "reference": str(reference_path.resolve()),
            "candidate": str(candidate_path.resolve()),
            "referenceSha256": sha256(reference_path),
            "candidateSha256": sha256(candidate_path),
        }
        result.update(compare_images(reference, candidate, diff_path, tile_size=tile_size, bad_pixel_threshold=bad_pixel_threshold))
        return result


def _load_component_regions(path: Path) -> list[dict]:
    """Validate deterministic component regions before touching any image."""

    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise SystemExit(f"invalid component JSON: {error}") from error
    components = payload.get("components") if isinstance(payload, dict) else payload
    if not isinstance(components, list):
        raise SystemExit("component JSON must contain a components array")
    seen: set[str] = set()
    validated: list[dict] = []
    for component in components:
        if not isinstance(component, dict):
            raise SystemExit("component entries must be objects")
        component_id = str(component.get("id", ""))
        if (
            not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", component_id)
            or component_id in {".", ".."}
            or ".." in component_id
            or "/" in component_id
            or "\\" in component_id
        ):
            raise SystemExit(f"invalid component id: {component_id!r}")
        if component_id in seen:
            raise SystemExit(f"duplicate component id: {component_id}")
        seen.add(component_id)
        raw_slide_index = component.get("slideIndex")
        if isinstance(raw_slide_index, bool) or not isinstance(raw_slide_index, (int, float)) or not math.isfinite(raw_slide_index) or not float(raw_slide_index).is_integer():
            raise SystemExit(f"invalid component slideIndex for {component_id}")
        try:
            slide_index = int(raw_slide_index)
        except (TypeError, ValueError, OverflowError) as error:
            raise SystemExit(f"invalid component slideIndex for {component_id}") from error
        box = component.get("box")
        if not isinstance(box, dict):
            raise SystemExit(f"component {component_id} requires a box")
        try:
            x = float(box["x"])
            y = float(box["y"])
            width = float(box.get("w", box.get("width")))
            height = float(box.get("h", box.get("height")))
        except (KeyError, TypeError, ValueError) as error:
            raise SystemExit(f"invalid component box for {component_id}") from error
        if not all(math.isfinite(value) for value in (x, y, width, height)) or width <= 0 or height <= 0:
            raise SystemExit(f"invalid component box for {component_id}")
        validated.append({"id": component_id, "slideIndex": slide_index, "box": {"x": x, "y": y, "w": width, "h": height}, "kind": component.get("kind"), "source": component.get("source")})
    return validated


def _clip_component_box(component: dict, size: tuple[int, int]) -> tuple[int, int, int, int] | None:
    width, height = size
    box = component["box"]
    left = max(0.0, box["x"])
    top = max(0.0, box["y"])
    right = min(float(width), box["x"] + box["w"])
    bottom = min(float(height), box["y"] + box["h"])
    if right <= left or bottom <= top:
        return None
    return (
        max(0, int(math.floor(left))),
        max(0, int(math.floor(top))),
        min(width, int(math.ceil(right))),
        min(height, int(math.ceil(bottom))),
    )


def compare_components(
    source_paths: list[Path],
    render_paths: list[Path],
    components_path: Path,
    output_path: Path,
    *,
    ssim_threshold: float,
    normalized_mae_threshold: float,
    tile_size: int,
    bad_pixel_threshold: float,
) -> dict:
    components = _load_component_regions(components_path)
    component_diff_dir = output_path.parent / "component-diff"
    component_summary_dir = output_path.parent / "components"
    component_diff_dir.mkdir(parents=True, exist_ok=True)
    component_summary_dir.mkdir(parents=True, exist_ok=True)
    if not components:
        summary = {"status": "unavailable", "reason": "no-key-components", "count": 0, "passed": False}
        (component_summary_dir / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
        return {"version": "2.0.0", "ssimMetric": {"algorithm": "tiled-grayscale-ssim", "version": "1.0.0", "windowSize": 8, "dataRange": 255, "gaussianWeights": False}, "status": "unavailable", "reason": "no-key-components", "components": [], "summary": summary}
    reports = []
    @lru_cache(maxsize=1)
    def slide_images(index):
        with Image.open(source_paths[index]) as source_image, Image.open(render_paths[index]) as render_image:
            return source_image.convert("RGB"), render_image.convert("RGB")

    for component in components:
        index = component["slideIndex"]
        if index < 0 or index >= len(source_paths) or index >= len(render_paths):
            raise SystemExit(f"component {component['id']} references invalid slideIndex {index}")
        source, render = slide_images(index)
        if source.size != render.size:
            reports.append({"id": component["id"], "slideIndex": index, "sizeMatch": False, "passed": False, "failureReason": "source and candidate slide dimensions must match exactly"})
            continue
        clipped = _clip_component_box(component, source.size)
        if clipped is None:
            raise SystemExit(f"component {component['id']} box lies outside slide bounds")
        left, top, right, bottom = clipped
        source_crop = source.crop((left, top, right, bottom))
        render_crop = render.crop((left, top, right, bottom))
        diff_path = component_diff_dir / f"component-{component['id']}.png"
        result = compare_images(source_crop, render_crop, diff_path, tile_size=tile_size, bad_pixel_threshold=bad_pixel_threshold)
        result.update({"id": component["id"], "slideIndex": index, "kind": component.get("kind"), "box": {"x": left, "y": top, "w": right - left, "h": bottom - top}})
        result["passed"] = bool(result.get("sizeMatch") and result.get("ssim") is not None and result["ssim"] >= ssim_threshold and result.get("normalizedMae") is not None and result["normalizedMae"] <= normalized_mae_threshold)
        result["ssimThreshold"] = ssim_threshold
        result["normalizedMaeThreshold"] = normalized_mae_threshold
        reports.append(result)
    summary = {
        "status": "passed" if reports and all(report.get("passed") for report in reports) else "failed",
        "count": len(reports),
        "minimumSsim": min((report.get("ssim") for report in reports if report.get("ssim") is not None), default=None),
        "maximumNormalizedMae": max((report.get("normalizedMae") for report in reports if report.get("normalizedMae") is not None), default=None),
        "passed": bool(reports and all(report.get("passed") for report in reports)),
    }
    result = {"version": "2.0.0", "ssimMetric": {"algorithm": "tiled-grayscale-ssim", "version": "1.0.0", "windowSize": 8, "dataRange": 255, "gaussianWeights": False}, "status": summary["status"], "components": reports, "summary": summary, "summaryPath": str((component_summary_dir / "summary.json").resolve())}
    (component_summary_dir / "summary.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    return result


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("source_dir", type=Path)
    parser.add_argument("render_dir", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--components", type=Path, default=None)
    parser.add_argument("--threshold", type=float, default=DEFAULT_THRESHOLD)
    parser.add_argument("--ssim-threshold", type=float, default=DEFAULT_SSIM_THRESHOLD)
    parser.add_argument("--normalized-mae-threshold", type=float, default=None)
    parser.add_argument("--component-ssim-threshold", type=float, default=None)
    parser.add_argument("--component-normalized-mae-threshold", type=float, default=None)
    parser.add_argument("--worst-tile-mae-threshold", type=float, default=DEFAULT_WORST_TILE_MAE_THRESHOLD)
    parser.add_argument("--bad-pixel-threshold", type=float, default=DEFAULT_BAD_PIXEL_THRESHOLD)
    parser.add_argument("--bad-pixel-ratio", type=float, default=DEFAULT_BAD_PIXEL_RATIO)
    parser.add_argument("--tile-size", type=int, default=DEFAULT_TILE_SIZE)
    args = parser.parse_args()
    if args.threshold < 0 or args.ssim_threshold < 0 or args.ssim_threshold > 1 or args.component_ssim_threshold is not None and (args.component_ssim_threshold < 0 or args.component_ssim_threshold > 1):
        raise SystemExit("thresholds must be non-negative and SSIM must be within 0..1")
    if args.normalized_mae_threshold is None:
        args.normalized_mae_threshold = DEFAULT_NORMALIZED_MAE_THRESHOLD
    if args.component_ssim_threshold is None:
        args.component_ssim_threshold = args.ssim_threshold
    if args.component_normalized_mae_threshold is None:
        args.component_normalized_mae_threshold = args.normalized_mae_threshold
    if args.normalized_mae_threshold < 0 or args.component_normalized_mae_threshold < 0 or args.worst_tile_mae_threshold < 0:
        raise SystemExit("MAE thresholds must be non-negative")
    if args.bad_pixel_threshold < 0 or args.bad_pixel_threshold > 1 or args.bad_pixel_ratio < 0 or args.bad_pixel_ratio > 1:
        raise SystemExit("bad-pixel thresholds must be within 0..1")
    if args.tile_size < 1:
        raise SystemExit("tile size must be positive")

    source_paths = sorted(args.source_dir.glob("*.png"))
    render_paths = sorted(args.render_dir.glob("slide-*.png"))
    if not source_paths:
        raise SystemExit("no source HTML screenshots were found")
    if len(source_paths) != len(render_paths):
        raise SystemExit(
            f"slide count mismatch: source={len(source_paths)} render={len(render_paths)}"
        )

    diff_dir = args.output.parent / "visual-diff"
    diff_dir.mkdir(parents=True, exist_ok=True)
    slides = [
        compare(
            source,
            candidate,
            diff_dir / f"slide-{index + 1:03d}.png",
            tile_size=args.tile_size,
            bad_pixel_threshold=args.bad_pixel_threshold,
        )
        for index, (source, candidate) in enumerate(zip(source_paths, render_paths))
    ]
    size_match = all(slide["sizeMatch"] for slide in slides)
    available = [slide for slide in slides if slide["sizeMatch"]]
    maximum = max((slide["meanAbsChannelDiff"] for slide in available), default=None)
    mean = (
        sum(slide["meanAbsChannelDiff"] for slide in available) / len(available)
        if available
        else None
    )
    minimum_similarity = min((slide["similarity"] for slide in available), default=None)
    minimum_ssim = min((slide["ssim"] for slide in available), default=None)
    maximum_normalized_mae = max((slide["normalizedMae"] for slide in available), default=None)
    worst_tile = max(
        (
            {"slideIndex": index, **slide["worstTile"]}
            for index, slide in enumerate(slides)
            if slide["sizeMatch"] and slide["worstTile"]
        ),
        key=lambda tile: tile["mae"],
        default=None,
    )
    catastrophic_tile = bool(
        worst_tile
        and worst_tile["mae"] > args.worst_tile_mae_threshold
        and worst_tile["badPixelRatio"] > args.bad_pixel_ratio
    )
    passed = bool(
        size_match
        and available
        and maximum <= args.threshold
        and minimum_ssim >= args.ssim_threshold
        and maximum_normalized_mae <= args.normalized_mae_threshold
        and not catastrophic_tile
    )
    report = {
        "version": "2.0.0", "ssimMetric": {"algorithm": "tiled-grayscale-ssim", "version": "1.0.0", "windowSize": 8, "dataRange": 255, "gaussianWeights": False},
        "threshold": args.threshold,
        "ssimThreshold": args.ssim_threshold,
        "normalizedMaeThreshold": args.normalized_mae_threshold,
        "worstTileMaeThreshold": args.worst_tile_mae_threshold,
        "badPixelThreshold": args.bad_pixel_threshold,
        "badPixelRatioThreshold": args.bad_pixel_ratio,
        "tileSize": args.tile_size,
        "slides": slides,
        "summary": {
            "slideCount": len(slides),
            "sizeMatch": size_match,
            "meanAbsChannelDiff": round(mean, 4) if mean is not None else None,
            "maxMeanAbsChannelDiff": round(maximum, 4) if maximum is not None else None,
            "minimumSimilarity": round(minimum_similarity, 6) if minimum_similarity is not None else None,
            "minimumSsim": round(minimum_ssim, 8) if minimum_ssim is not None else None,
            "maximumNormalizedMae": round(maximum_normalized_mae, 8) if maximum_normalized_mae is not None else None,
            "worstTile": worst_tile,
            "catastrophicWorstTile": catastrophic_tile,
            "passed": passed,
        },
    }
    if args.components is not None:
        component_report = compare_components(
            source_paths,
            render_paths,
            args.components,
            args.output,
            ssim_threshold=args.component_ssim_threshold,
            normalized_mae_threshold=args.component_normalized_mae_threshold,
            tile_size=args.tile_size,
            bad_pixel_threshold=args.bad_pixel_threshold,
        )
        report["components"] = component_report
        report["summary"]["components"] = component_report["summary"]
        passed = bool(passed and component_report["summary"].get("passed", False))
        report["summary"]["passed"] = passed
    if not size_match:
        report["summary"]["failureReason"] = "source and candidate image dimensions must match exactly"
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False))
    raise SystemExit(0 if passed else 2)


if __name__ == "__main__":
    main()
