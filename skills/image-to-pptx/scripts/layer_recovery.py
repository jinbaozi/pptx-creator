#!/usr/bin/env python3
"""Deterministic masks, local layer evidence, and guarded background repair.

This module intentionally does not perform semantic image generation.  It only
derives evidence from pixels supplied by the caller.  The public
``analyze_layers`` entry point returns JSON-compatible dictionaries so that the
image analyzer can attach the result to its existing source-bound report.

The implementation uses Pillow, NumPy and scikit-image.  OpenCV is not
required; no model, network request, or implicit asset download is made.
"""

from __future__ import annotations

import hashlib
import json
import math
from collections import Counter, deque
from dataclasses import dataclass
from statistics import median
from typing import Any, Iterable, Iterator, Mapping, Sequence

import numpy as np

try:  # Pillow is a declared Skill dependency, but keep imports graceful.
    from PIL import Image
except ImportError:  # pragma: no cover - exercised only in dependency errors
    Image = None  # type: ignore[assignment]


VERSION = "1.0.0"
DEFAULT_TOLERANCE = 24.0
DEFAULT_ALPHA_THRESHOLD = 8
DEFAULT_MIN_COMPONENT_AREA = 4
DEFAULT_MAX_HOLE_RATIO = 0.0025
DEFAULT_MAX_TOTAL_REPAIR_RATIO = 0.02
DEFAULT_MAX_CONTOUR_POINTS = 512


class LayerRecoveryError(ValueError):
    """Raised for invalid image or mask inputs."""


@dataclass(frozen=True)
class PixelBox:
    """Inclusive-left/top, exclusive-right/bottom pixel bounds."""

    x: int
    y: int
    w: int
    h: int

    @property
    def right(self) -> int:
        return self.x + self.w

    @property
    def bottom(self) -> int:
        return self.y + self.h

    @property
    def area(self) -> int:
        return max(0, self.w) * max(0, self.h)

    def as_dict(self) -> dict[str, int]:
        return {"x": int(self.x), "y": int(self.y), "w": int(self.w), "h": int(self.h)}


@dataclass(frozen=True)
class BackgroundRepairResult:
    """Result of a guarded repair pass.

    ``image`` and ``mask`` are Pillow objects for direct callers.  ``to_dict``
    deliberately omits them and is safe to pass to :mod:`json`.
    """

    image: Any
    mask: Any
    status: str
    repairs: tuple[dict[str, Any], ...]
    degradations: tuple[dict[str, Any], ...]
    provenance: dict[str, Any]

    @property
    def output(self) -> Any:
        """Alias used by callers that call the result an output image."""

        return self.image

    def to_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "repairs": [dict(item) for item in self.repairs],
            "degradations": [dict(item) for item in self.degradations],
            "provenance": dict(self.provenance),
        }

    def __iter__(self) -> Iterator[Any]:
        """Permit the convenient ``image, report = result`` form."""

        yield self.image
        yield self.to_dict()


def _require_pillow() -> None:
    if Image is None:  # pragma: no cover - depends on environment
        raise LayerRecoveryError("Pillow is required for layer recovery")


def _require_image(image: Any) -> Any:
    _require_pillow()
    if not isinstance(image, Image.Image):
        raise LayerRecoveryError("expected a PIL.Image.Image")
    width, height = image.size
    if width <= 0 or height <= 0:
        raise LayerRecoveryError("image dimensions must be positive")
    return image


def _coerce_rgb(color: Any) -> tuple[int, int, int]:
    if isinstance(color, str):
        value = color.strip().lstrip("#")
        named = {
            "black": "000000",
            "white": "FFFFFF",
            "red": "FF0000",
            "green": "008000",
            "blue": "0000FF",
            "yellow": "FFFF00",
            "gray": "808080",
            "grey": "808080",
            "transparent": "000000",
        }
        value = named.get(value.lower(), value)
        if len(value) == 3:
            value = "".join(char * 2 for char in value)
        if len(value) != 6:
            raise LayerRecoveryError(f"invalid RGB color: {color!r}")
        try:
            return tuple(int(value[index : index + 2], 16) for index in (0, 2, 4))  # type: ignore[return-value]
        except ValueError as error:
            raise LayerRecoveryError(f"invalid RGB color: {color!r}") from error
    try:
        values = tuple(int(round(float(value))) for value in color)
    except (TypeError, ValueError) as error:
        raise LayerRecoveryError(f"invalid RGB color: {color!r}") from error
    if len(values) != 3 or any(value < 0 or value > 255 for value in values):
        raise LayerRecoveryError(f"invalid RGB color: {color!r}")
    return values  # type: ignore[return-value]


def color_distance(left: Sequence[float], right: Sequence[float]) -> float:
    """Euclidean RGB distance, exposed for callers choosing tolerances."""

    values_left = tuple(float(value) for value in left)
    values_right = tuple(float(value) for value in right)
    if len(values_left) != len(values_right):
        raise LayerRecoveryError("colors must have equal dimensions")
    return math.sqrt(sum((a - b) ** 2 for a, b in zip(values_left, values_right)))


def _image_digest(image: Any) -> str:
    image = _require_image(image)
    # Include mode and dimensions so equal pixel bytes from different layouts
    # cannot accidentally share a provenance digest.
    digest = hashlib.sha256(f"{image.mode}\0{image.width}x{image.height}\0".encode("ascii", "replace"))
    digest.update(image.tobytes())
    return digest.hexdigest()


def image_digest(image: Any) -> str:
    """Return the stable digest used in repair and analysis provenance."""

    return _image_digest(image)


def _sample_edge(image: Any, *, max_samples: int = 2048) -> list[tuple[int, int, int]]:
    rgb = _require_image(image).convert("RGB")
    width, height = rgb.size
    # Keep sample count bounded for very large source images while retaining all
    # four edges and a deterministic order.
    perimeter = max(1, 2 * (width + height) - 4)
    stride = max(1, math.ceil(perimeter / max(1, max_samples)))
    points: list[tuple[int, int]] = []
    points.extend((x, 0) for x in range(0, width, stride))
    if height > 1:
        points.extend((x, height - 1) for x in range(0, width, stride))
    points.extend((0, y) for y in range(stride, max(stride, height - 1), stride))
    if width > 1:
        points.extend((width - 1, y) for y in range(stride, max(stride, height - 1), stride))
    pixels = rgb.load()
    return [tuple(int(value) for value in pixels[x, y]) for x, y in points]


def _estimate_background(image: Any, *, tolerance: float = DEFAULT_TOLERANCE) -> dict[str, Any]:
    rgb = _require_image(image).convert("RGB")
    samples = _sample_edge(rgb)
    if not samples:
        samples = [tuple(int(value) for value in rgb.getpixel((0, 0)))]
    # Quantization makes anti-aliased edge colors vote for the same candidate;
    # medians restore a representative color without inventing a palette.
    bin_width = max(1, int(round(max(1.0, tolerance) / 3.0)))
    bins: Counter[tuple[int, int, int]] = Counter()
    for sample in samples:
        key = tuple(min(255, max(0, int(round(value / bin_width) * bin_width))) for value in sample)
        bins[key] += 1
    key, dominant_count = bins.most_common(1)[0]
    in_cluster = [sample for sample in samples if color_distance(sample, key) <= max(1.0, tolerance)]
    color = tuple(int(round(median([sample[index] for sample in in_cluster]))) for index in range(3))
    mean_distance = sum(color_distance(sample, color) for sample in in_cluster) / max(1, len(in_cluster))
    confidence = min(1.0, max(0.0, (dominant_count / max(1, len(samples))) * (1.0 - mean_distance / 255.0)))
    return {
        "rgb": color,
        "hex": "#{:02X}{:02X}{:02X}".format(*color),
        "samples": len(samples),
        "dominantShare": round(dominant_count / max(1, len(samples)), 6),
        "meanDistance": round(mean_distance, 4),
        "confidence": round(confidence, 6),
        "source": "edge-samples",
    }


def estimate_background_color(image: Any, *, tolerance: float = DEFAULT_TOLERANCE) -> tuple[int, int, int]:
    """Estimate a solid background color from deterministic edge samples."""

    return tuple(_estimate_background(image, tolerance=tolerance)["rgb"])  # type: ignore[return-value]


# Short aliases are intentionally kept for direct imports from older callers.
background_color = estimate_background_color


def _alpha_values(image: Any) -> Any:
    image = _require_image(image)
    if "A" in image.getbands():
        return image.getchannel("A")
    return None


def alpha_mask(image: Any, *, alpha_threshold: int = DEFAULT_ALPHA_THRESHOLD) -> Any:
    """Return a binary foreground mask from an image alpha channel.

    Images without alpha are treated as fully opaque; use ``foreground_mask``
    when RGB background subtraction is desired.
    """

    image = _require_image(image)
    if not 0 <= int(alpha_threshold) <= 255:
        raise LayerRecoveryError("alpha_threshold must be between 0 and 255")
    alpha = _alpha_values(image)
    if alpha is None:
        return Image.new("L", image.size, 255)
    threshold = int(alpha_threshold)
    return alpha.point(lambda value: 255 if value > threshold else 0, mode="L")


def foreground_mask(
    image: Any,
    *,
    background: Sequence[int] | str | None = None,
    tolerance: float = DEFAULT_TOLERANCE,
    alpha_threshold: int = DEFAULT_ALPHA_THRESHOLD,
) -> Any:
    """Build a conservative binary foreground mask.

    Explicit alpha is authoritative for transparent pixels.  Opaque RGB pixels
    are compared with a solid edge-derived background using ``tolerance``.
    """

    image = _require_image(image)
    if tolerance < 0:
        raise LayerRecoveryError("tolerance must be non-negative")
    # An existing alpha channel is stronger evidence than RGB edge subtraction
    # (transparent PNGs often carry arbitrary RGB bytes).  Callers can still
    # request RGB background subtraction explicitly by supplying ``background``.
    if _alpha_values(image) is not None and background is None:
        return alpha_mask(image, alpha_threshold=alpha_threshold)
    rgb = image.convert("RGB")
    bg = _coerce_rgb(background) if background is not None else estimate_background_color(rgb, tolerance=tolerance)
    alpha = _alpha_values(image)
    visible = rgb_distances(rgb, bg) > float(tolerance)
    if alpha is not None:
        visible &= np.asarray(alpha) > int(alpha_threshold)
    return Image.fromarray(visible.astype(np.uint8) * 255)


def rgb_distances(image: Image.Image, color: Sequence[int]) -> np.ndarray:
    """Compute Euclidean RGB distances in bounded strips with no uint8 wrap."""
    source = np.asarray(image)[..., :3]
    out = np.empty(source.shape[:2], dtype=np.float64)
    for y in range(0, image.height, 128):
        delta = np.subtract(source[y:y + 128], color, dtype=np.int32)
        np.sqrt(np.einsum("ijk,ijk->ij", delta, delta), out=out[y:y + 128], dtype=np.float64)
    return out


# ``build_*`` is a descriptive alias used by integration callers.
build_foreground_mask = foreground_mask
build_alpha_mask = alpha_mask


def _coerce_box(value: Any, width: int, height: int) -> PixelBox | None:
    if isinstance(value, PixelBox):
        box = value
    elif isinstance(value, Mapping):
        payload = value.get("pixelBox", value.get("box", value))
        if not isinstance(payload, Mapping):
            return None
        try:
            box = PixelBox(int(payload["x"]), int(payload["y"]), int(payload["w"]), int(payload["h"]))
        except (KeyError, TypeError, ValueError):
            return None
    elif all(hasattr(value, name) for name in ("x", "y", "w", "h")):
        try:
            box = PixelBox(int(value.x), int(value.y), int(value.w), int(value.h))
        except (TypeError, ValueError):
            return None
    else:
        try:
            x, y, w, h = value
            box = PixelBox(int(x), int(y), int(w), int(h))
        except (TypeError, ValueError):
            return None
    x = max(0, min(width, box.x))
    y = max(0, min(height, box.y))
    right = max(x, min(width, box.right))
    bottom = max(y, min(height, box.bottom))
    if right <= x or bottom <= y:
        return None
    return PixelBox(x, y, right - x, bottom - y)


def _binary_mask(mask: Any, *, threshold: int = 128) -> Any:
    _require_pillow()
    if not isinstance(mask, Image.Image):
        raise LayerRecoveryError("expected a PIL image mask")
    if mask.mode != "L":
        mask = mask.convert("L")
    return mask.point(lambda value: 255 if value >= int(threshold) else 0, mode="L")


def _sampled_contour(points: Sequence[tuple[int, int]], max_points: int) -> list[list[int]]:
    if max_points <= 0 or len(points) <= max_points:
        return [[int(x), int(y)] for x, y in points]
    stride = math.ceil(len(points) / max_points)
    sampled = points[::stride][:max_points]
    return [[int(x), int(y)] for x, y in sampled]


def _seed_labels(rgb: np.ndarray, tolerance: float, connectivity: int) -> np.ndarray:
    """Contract exact-color islands, then flood their graph in raster order.

    A pixel within tolerance of the seed makes its whole connected, identical
    island eligible. A possible edge inside the flood joins two colors at most
    twice the tolerance apart. Never use neighbor distance for admission.
    """
    from skimage.measure import label

    packed = rgb @ np.array([65536, 256, 1], dtype=np.int32)
    labels = label(packed, background=-1, connectivity=connectivity // 4).astype(np.int64, copy=False)
    if not tolerance or not labels.size:
        return labels
    del packed
    size = int(labels.max()) + 1
    edges = []
    limit = math.ceil(min(3 * 255**2, 4 * tolerance * tolerance))
    steps = [(1, 0), (0, 1)]
    if connectivity == 8:
        steps += [(1, 1), (-1, 1)]
    height, width = labels.shape
    for dx, dy in steps:
        for y in range(0, height - dy, 128):
            stop = min(y + 128, height - dy)
            left = np.s_[y:stop, max(0, -dx):width - max(0, dx)]
            right = np.s_[y + dy:stop + dy, max(0, dx):width + min(0, dx)]
            changed = np.nonzero(labels[left] != labels[right])
            delta = np.subtract(rgb[left][changed], rgb[right][changed], dtype=np.int32)
            near = np.einsum("ij,ij->i", delta, delta) <= limit
            if not near.any():
                continue
            idx = tuple(axis[near] for axis in changed)
            a, b = labels[left][idx], labels[right][idx]
            # Collapse duplicate boundary pairs before accumulating the next strip.
            edges.append(np.unique(np.minimum(a, b) * size + np.maximum(a, b)))
    if not edges:
        return labels

    # Compress adjacency into sorted integer arrays, avoiding one Python set
    # and a color tuple per pixel on highly textured pages.
    i, j = np.divmod(np.unique(np.concatenate(edges)), size)
    del edges
    pairs = np.sort(np.concatenate((i * size + j, j * size + i)))
    rows, neighbors = np.divmod(pairs, size)
    del pairs, i, j
    counts = np.bincount(rows, minlength=size)
    del rows
    offsets = np.concatenate(([0], counts.cumsum()))
    colors = np.empty((size, 3), dtype=np.uint8)
    colors[labels] = rgb
    mapping = np.arange(size, dtype=np.int32)
    for seed in np.flatnonzero(counts).tolist():
        if mapping[seed] != seed:
            continue
        pending = [seed]
        while pending:
            current = pending.pop()
            for other in neighbors[offsets[current]:offsets[current + 1]].tolist():
                # Earlier seeds and their members are already owned.
                if other <= seed or mapping[other] != other:
                    continue
                if math.dist(colors[seed], colors[other]) <= tolerance:
                    mapping[other] = seed
                    pending.append(other)
    return mapping[labels]


def component_regions(source: np.ndarray, min_area: int, connectivity: int = 8, tolerance: float = 0):
    """Yield tight boxes and local masks in order of each first pixel."""
    from skimage.measure import label, regionprops

    if connectivity not in (4, 8):
        raise LayerRecoveryError("connectivity must be 4 or 8")
    if source.ndim == 3:
        labels = _seed_labels(source, tolerance, connectivity)
    else:
        labels = label(source, connectivity=connectivity // 4)
    if min_area > 1:
        small = np.bincount(labels.ravel()) < min_area
        labels[small[labels]] = 0
    for region in regionprops(labels):
        y, x, bottom, right = region.bbox
        yield PixelBox(x, y, right - x, bottom - y), region.image


def fit_surfaces(image, background):
    """Fit observed smooth surfaces to one bounded contour and at most two RGB stops."""
    from PIL import ImageDraw
    from skimage.measure import approximate_polygon, find_contours
    from skimage.morphology import dilation

    rgb = np.asarray(image, dtype=np.int16)
    height, width = rgb.shape[:2]
    smooth = np.ones((height, width), dtype=bool)
    for axis in (0, 1):
        similar = np.max(np.abs(np.diff(rgb, axis=axis)), axis=-1) <= 10
        along = smooth.T if axis else smooth
        along[1:] &= similar.T if axis else similar
        along[:-1] &= similar.T if axis else similar

    def color(values):
        return "#%02X%02X%02X" % tuple(np.rint(values).clip(0, 255).astype(int))

    layers = []
    for box, active in component_regions(smooth, max(100, width * height // 500), 4):
        if min(box.w, box.h) < 6:
            continue
        # Fit on a deterministic subsample, then verify actual support pixel by pixel.
        y, x = np.nonzero(active)
        step = max(1, len(y) // 3000)
        design = np.column_stack((x[::step] + box.x, y[::step] + box.y, np.ones(len(y[::step]))))
        samples = rgb[y[::step] + box.y, x[::step] + box.x]
        plane = np.linalg.lstsq(design, samples, rcond=None)[0]
        error = np.linalg.norm(samples - design @ plane, axis=1)
        if np.percentile(error, 95) > 14:
            continue
        start, top = max(0, box.x - 1), max(0, box.y - 1)
        end, bottom = min(width, box.right + 1), min(height, box.bottom + 1)
        w, h = end - start, bottom - top
        # A linear gradient must have a single direction shared by the RGB channels.
        direction = plane[:2, np.argmax(np.linalg.norm(plane[:2], axis=0))]
        angle = math.atan2(direction[1], direction[0])
        dx, dy = math.cos(angle), math.sin(angle)
        span = abs(dx) * w + abs(dy) * h
        center = np.array([start + (w-1)/2, top + (h-1)/2, 1]) @ plane
        change = (dx * plane[0] + dy * plane[1]) * span
        gradient = np.linalg.norm(change) > 14
        if not gradient:
            center = np.median(samples, axis=0)
            if np.linalg.norm(center - background) <= 12:
                continue
        output = {"type": "shape", "shape": "rect", "fill": True, "color": color(center),
                  "borderWidthPx": 0, "pixelBox": {"x": start, "y": top, "w": w, "h": h}}
        expected = center
        if gradient:
            low, high = center - change/2, center + change/2
            if min(low.min(), high.min()) < -1 or max(low.max(), high.max()) > 256:
                continue
            output["gradient"] = {"type": "linear", "angle": round(math.degrees(angle) % 360, 3),
                                  "stops": [{"position": i, "color": color(v)} for i, v in enumerate((low, high))]}
            rows, cols = np.ogrid[:h, :w]
            dist = ((cols - (w-1)/2)*dx + (rows - (h-1)/2)*dy) / span
            expected = center + dist[..., None] * change
        mask = np.zeros((h, w), bool)
        mask[box.y-top:box.bottom-top, box.x-start:box.right-start] = active
        matching = np.linalg.norm(rgb[top:bottom, start:end] - expected, axis=2) < 16
        support = dilation(mask) & matching
        output["confidence"] = round(float((support & mask).sum() / mask.sum()), 4)
        if output["confidence"] < .95:
            continue
        # Only trace the exterior. Its interior occluders retain independent layers.
        boundary = max(find_contours(np.pad(support, 1), .5), key=len)
        points = approximate_polygon(boundary, tolerance=1.25)[:-1] - .5
        if not 3 <= len(points) <= 64:
            continue
        vertices = [{"x": float(x)+start, "y": float(y)+top} for y, x in points]
        # The counters in editable glyphs also belong to the fitted underlay.
        inside = Image.new("1", (w, h))
        ImageDraw.Draw(inside).polygon([(float(x), float(y)) for y, x in points], fill=1)
        support |= matching & np.asarray(inside)
        output["polygon"] = vertices
        output["metadata"] = {"traceContour": True}
        output["_surfaceMask"] = Image.fromarray(support.astype(np.uint8)*255)
        layers.append(output)
    # A thin frame around a panel can span most of the page, while covering
    # very few pixels. Fit only measured edge runs, leaving other ink unclaimed.
    remaining = rgb_distances(image, background) > 12
    for item in layers:
        x, y, w, h = (item["pixelBox"][k] for k in ("x", "y", "w", "h"))
        remaining[y:y+h, x:x+w] &= np.asarray(item["_surfaceMask"]) == 0
    for b, active in component_regions(remaining, min(width, height)):
        if active.mean() > .08 or min(b.w, b.h) < min(width, height)*.15:
            continue
        patch = rgb[b.y:b.bottom,b.x:b.right]
        ys = np.flatnonzero(active.mean(axis=1) > .85)
        xs = np.flatnonzero(active.mean(axis=0) > .85)
        if len(xs) and len(ys) and np.ptp(xs) > .9*b.w and np.ptp(ys) > .9*b.h:
            # JPEG ringing often extends several pixels beyond all four edges.
            line = np.zeros_like(active)
            line[ys,:] = line[:,xs] = True
            outline = {"x": b.x+int(xs[0]), "y": b.y+int(ys[0]),
                       "w": int(np.ptp(xs))+1, "h": int(np.ptp(ys))+1}
            layers.append({"type": "shape", "shape": "rect", "pixelBox": outline,
                           "fill": False, "color": color(np.median(patch[line & active], axis=0)),
                           "borderWidthPx": max(1,round((len(xs)+len(ys))/4)),
                           "confidence": round(float(active[line].mean()),4),
                           "_surfaceMask": Image.fromarray((line & active).astype(np.uint8)*255)
                                .crop((xs[0],ys[0],xs[-1]+1,ys[-1]+1))})
        else:
            # Trace an open, interrupted border as a filled narrow path.
            middle = np.median(patch[active], axis=0)
            close = active & (np.linalg.norm(patch - middle, axis=2) < 25)
            for local, mask in component_regions(close, int(active.sum()*.45), 4):
                contours = find_contours(np.pad(mask, 1), .5)
                if sum(len(c) > 20 for c in contours) != 1:
                    continue
                boundary = max(contours, key=len)
                points = approximate_polygon(boundary, tolerance=.8)[:-1] - .5
                if not 3 <= len(points) <= 64:
                    continue
                x, y = b.x+local.x, b.y+local.y
                layers.append({"type": "shape", "shape": "rect", "fill": True, "color": color(middle),
                               "borderWidthPx": 0, "confidence": round(float(mask.sum()/active.sum()),4),
                               "pixelBox": {"x": x, "y": y, "w": local.w, "h": local.h},
                               "metadata": {"traceContour": True},
                               "polygon": [{"x": float(u)+x,"y": float(v)+y} for v,u in points],
                               "_surfaceMask": Image.fromarray(mask.astype(np.uint8)*255)})
    return sorted(layers, key=lambda item: -item["pixelBox"]["w"] * item["pixelBox"]["h"])


def _visit(mask: np.ndarray, connectivity: int, *, depth_first: bool = False):
    """Keep the original traversal order for contour sampling and palette ties."""
    width = mask.shape[1] + 2
    offsets = (-1, 1, -width, width)
    neighbors = offsets if connectivity == 4 else offsets + (-width - 1, width - 1, -width + 1, width + 1)
    active = np.pad(mask, 1).tobytes()
    start = active.index(1)
    unvisited = bytearray(active)
    unvisited[start] = 0
    queue = deque([start])
    take = queue.pop if depth_first else queue.popleft
    while queue:
        i = take()
        boundary = False
        for step in neighbors:
            j = i + step
            if unvisited[j]:
                unvisited[j] = 0
                queue.append(j)
            elif not active[j] and step in offsets:
                boundary = True
        if boundary or depth_first:
            yield i % width - 1, i // width - 1


def representative_color(rgb: np.ndarray, mask: np.ndarray) -> tuple[int, int, int]:
    """Return the modal color, retaining the bounded seed-first palette on ties."""
    codes = rgb[mask] @ np.array([65536, 256, 1], dtype=np.int32)
    colors, counts = np.unique(codes, return_counts=True)
    if len(colors) <= 512 and np.count_nonzero(counts == counts.max()) == 1:
        winner = int(colors[counts.argmax()])
        return winner >> 16, winner >> 8 & 255, winner & 255
    sample = Counter()
    for x, y in _visit(mask, 4, depth_first=True):
        color = tuple(rgb[y, x].tolist())
        if len(sample) < 512 or color in sample:
            sample[color] += 1
    return sample.most_common(1)[0][0]


def _records(source, min_area, connectivity, max_contour_points, tolerance=0):
    records = []
    for box, mask in component_regions(source, min_area, connectivity, tolerance):
        ys, xs = np.nonzero(mask)
        area = len(xs)
        contour = [(x + box.x, y + box.y) for x, y in _visit(mask, connectivity)]
        record = {
            "area": area,
            "centroid": {"x": round((int(xs.sum()) + box.x * area) / area, 4),
                         "y": round((int(ys.sum()) + box.y * area) / area, 4)},
            "fillRatio": round(area / box.area, 6),
            "perimeterPx": len(contour),
            "contour": _sampled_contour(contour, max_contour_points),
            "box": box.as_dict(), "pixelBox": box.as_dict()
        }
        record["maskConfidence"] = record["fillRatio"]
        if source.ndim == 3:
            totals = source[box.y:box.bottom, box.x:box.right][mask].sum(axis=0)
            record["meanColor"] = [round(int(value) / area, 4) for value in totals]
        records.append(record)
    records.sort(key=lambda item: (item["box"]["y"], item["box"]["x"], -item["area"]))
    for index, item in enumerate(records, 1):
        item["id"] = f"component-{index:03d}"
    return records


def label_components(
    mask: Any,
    *,
    threshold: int = 128,
    connectivity: int = 8,
    min_area: int = DEFAULT_MIN_COMPONENT_AREA,
    max_contour_points: int = DEFAULT_MAX_CONTOUR_POINTS,
) -> list[dict[str, Any]]:
    """Label binary mask components and return deterministic JSON records."""
    binary = np.asarray(_binary_mask(mask, threshold=threshold), dtype=bool)
    if min_area < 1:
        raise LayerRecoveryError("min_area must be positive")
    return _records(binary, min_area, connectivity, max_contour_points)


def _color_components(
    image: Any,
    *,
    tolerance: float = DEFAULT_TOLERANCE,
    connectivity: int = 4,
    min_area: int = DEFAULT_MIN_COMPONENT_AREA,
    max_contour_points: int = DEFAULT_MAX_CONTOUR_POINTS,
) -> list[dict[str, Any]]:
    source = _require_image(image).convert("RGB")
    if tolerance < 0:
        raise LayerRecoveryError("tolerance must be non-negative")
    return _records(np.asarray(source), min_area, connectivity, max_contour_points, tolerance)


def connected_components(
    source: Any,
    *,
    tolerance: float = DEFAULT_TOLERANCE,
    connectivity: int = 8,
    min_area: int = DEFAULT_MIN_COMPONENT_AREA,
    max_contour_points: int = DEFAULT_MAX_CONTOUR_POINTS,
) -> list[dict[str, Any]]:
    """Label a mask or an image using deterministic, tolerance-aware flooding.

    Pillow ``L`` masks are treated as binary masks.  RGB/RGBA images use color
    distance to the component seed, which is useful for simple flat assets and
    does not require OpenCV.
    """

    _require_pillow()
    if isinstance(source, Image.Image) and source.mode in {"1", "L", "LA", "I", "F"}:
        return label_components(
            source,
            connectivity=connectivity,
            min_area=min_area,
            max_contour_points=max_contour_points,
        )
    return _color_components(
        source,
        tolerance=tolerance,
        connectivity=connectivity,
        min_area=min_area,
        max_contour_points=max_contour_points,
    )


tolerant_components = connected_components
extract_components = connected_components
find_connected_components = connected_components


def contours(mask: Any, *, threshold: int = 128, connectivity: int = 8, min_area: int = 1) -> list[list[list[int]]]:
    """Return bounded row-major contour point lists for a binary mask."""

    return [item["contour"] for item in label_components(mask, threshold=threshold, connectivity=connectivity, min_area=min_area)]


find_contours = contours


def _intersection(left: PixelBox, right: PixelBox) -> int:
    return max(0, min(left.right, right.right) - max(left.x, right.x)) * max(
        0, min(left.bottom, right.bottom) - max(left.y, right.y)
    )


def _contains(outer: PixelBox, inner: PixelBox) -> bool:
    return (
        outer.x <= inner.x
        and outer.y <= inner.y
        and outer.right >= inner.right
        and outer.bottom >= inner.bottom
        and outer.area > inner.area
    )


def _layer_records(components: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    for index, item in enumerate(components):
        box = _coerce_box(item, 10**12, 10**12)
        if box is None:
            continue
        identifier = str(item.get("id") or f"component-{index + 1:03d}")
        explicit_z: float | None
        try:
            explicit_z = float(item["z"]) if item.get("z") is not None else None
        except (TypeError, ValueError):
            explicit_z = None
        item_type = str(item.get("type") or item.get("role") or "component").lower()
        records.append(
            {
                "id": identifier,
                "box": box,
                "area": int(item.get("area") or box.area),
                "type": item_type,
                "explicitZ": explicit_z,
                "source": item,
            }
        )
    return records


def infer_layers(components: Sequence[Mapping[str, Any]], *, image_size: tuple[int, int] | None = None) -> dict[str, Any]:
    """Infer conservative occlusion edges and a stable back-to-front order.

    Pixel evidence cannot prove hidden geometry.  Edges are therefore emitted
    only for bounding-box containment, explicit source ``z`` values, or a
    text-overlap convention; uncertain partial overlaps are recorded with low
    confidence but never used to fabricate content.
    """

    records = _layer_records(components)
    role_rank = {"background": 0, "image": 10, "photo": 10, "shape": 20, "component": 20, "connector": 30, "line": 30, "text": 40}
    base_key = lambda record: (
        record["explicitZ"] is None,
        record["explicitZ"] if record["explicitZ"] is not None else role_rank.get(record["type"], 20),
        -record["area"],
        record["box"].y,
        record["box"].x,
        record["id"],
    )
    edge_map: dict[tuple[str, str], dict[str, Any]] = {}

    def add_edge(behind: dict[str, Any], front: dict[str, Any], confidence: float, reason: str) -> None:
        if behind["id"] == front["id"]:
            return
        key = (behind["id"], front["id"])
        candidate = {
            "behind": behind["id"],
            "front": front["id"],
            "confidence": round(float(confidence), 6),
            "reason": reason,
            "factStatus": "inferred",
        }
        previous = edge_map.get(key)
        if previous is None or candidate["confidence"] > previous["confidence"]:
            edge_map[key] = candidate

    for index, left in enumerate(records):
        for right in records[index + 1 :]:
            if left["explicitZ"] is not None and right["explicitZ"] is not None and left["explicitZ"] != right["explicitZ"]:
                add_edge(left, right, 1.0, "explicit-z") if left["explicitZ"] < right["explicitZ"] else add_edge(right, left, 1.0, "explicit-z")
                continue
            overlap = _intersection(left["box"], right["box"])
            if overlap <= 0:
                continue
            if _contains(left["box"], right["box"]):
                add_edge(left, right, 0.88, "strict-containment")
            elif _contains(right["box"], left["box"]):
                add_edge(right, left, 0.88, "strict-containment")
            elif left["type"] == "text" or right["type"] == "text":
                text, other = (left, right) if left["type"] == "text" else (right, left)
                add_edge(other, text, 0.72, "text-overlap")
            else:
                ratio = overlap / max(1, min(left["box"].area, right["box"].area))
                if ratio >= 0.20:
                    behind, front = (left, right) if left["area"] >= right["area"] else (right, left)
                    add_edge(behind, front, min(0.65, 0.45 + ratio / 5.0), "partial-overlap-area-order")

    # Stable topological sort: high-confidence evidence is represented by edges,
    # while queue tie-breaking remains deterministic for disconnected objects.
    by_id = {record["id"]: record for record in records}
    outgoing: dict[str, set[str]] = {record["id"]: set() for record in records}
    incoming: dict[str, set[str]] = {record["id"]: set() for record in records}
    for edge in edge_map.values():
        if edge["behind"] in outgoing and edge["front"] in incoming:
            outgoing[edge["behind"]].add(edge["front"])
            incoming[edge["front"]].add(edge["behind"])
    queue = sorted((identifier for identifier, dependencies in incoming.items() if not dependencies), key=lambda identifier: base_key(by_id[identifier]))
    order: list[str] = []
    while queue:
        identifier = queue.pop(0)
        order.append(identifier)
        for child in sorted(outgoing[identifier], key=lambda value: base_key(by_id[value])):
            incoming[child].discard(identifier)
            if not incoming[child]:
                queue.append(child)
        queue.sort(key=lambda value: base_key(by_id[value]))
    cycle = len(order) != len(records)
    if cycle:
        # A contradictory inferred graph is unsafe to resolve semantically.  Use
        # only the documented stable fallback and expose the finding to callers.
        remaining = sorted((identifier for identifier in by_id if identifier not in order), key=lambda identifier: base_key(by_id[identifier]))
        order.extend(remaining)

    layers: list[dict[str, Any]] = []
    for z, identifier in enumerate(order):
        source = by_id[identifier]["source"]
        item = {key: value for key, value in source.items() if key not in {"z", "pixelBox", "box"}}
        box_dict = by_id[identifier]["box"].as_dict()
        item.update({"id": identifier, "box": box_dict, "pixelBox": box_dict, "z": z})
        item["maskConfidence"] = round(float(source.get("maskConfidence", source.get("confidence", 0.5))), 6)
        layers.append(item)

    findings: list[dict[str, Any]] = []
    if cycle:
        findings.append({"code": "OCCLUSION_CYCLE", "severity": "degraded", "message": "Inferred occlusion edges contained a cycle; stable fallback order used", "factStatus": "inferred"})
    return {
        "layers": layers,
        "occlusionEdges": sorted(edge_map.values(), key=lambda edge: (edge["behind"], edge["front"])),
        "stableOrder": order,
        "findings": findings,
        "stable": not cycle,
    }


stable_z_order = infer_layers
infer_occlusion = infer_layers
infer_occlusion_layers = infer_layers
build_occlusion_graph = infer_layers


def find_mask_holes(mask: Any, *, threshold: int = 128, connectivity: int = 4, min_area: int = 1) -> list[dict[str, Any]]:
    """Find enclosed background regions in a binary foreground mask."""

    binary = _binary_mask(mask, threshold=threshold)
    holes = [{"box": box.as_dict(), "pixelBox": box.as_dict(), "area": area}
             for box, mask in _holes(binary, connectivity)
             if (area := int(mask.sum())) >= min_area]
    holes.sort(key=lambda item: (item["box"]["y"], item["box"]["x"], -item["area"]))
    for index, hole in enumerate(holes, 1):
        hole["id"] = f"hole-{index:03d}"
    return holes


def _holes(binary, connectivity):
    for box, region in component_regions(np.asarray(binary) < 128, 1, connectivity):
        if box.x and box.y and box.right < binary.width and box.bottom < binary.height:
            yield box, region


def _hole_points(mask: Any, *, threshold: int = 128, connectivity: int = 4):
    """Yield only enclosed regions; pixel order is immaterial to repair."""
    for box, local in _holes(_binary_mask(mask, threshold=threshold), connectivity):
        ys, xs = np.nonzero(local)
        yield {"area": len(xs), "box": box}, list(zip((xs + box.x).tolist(), (ys + box.y).tolist()))


def _median_color(colors: Sequence[Sequence[int]]) -> tuple[int, int, int] | None:
    if not colors:
        return None
    return tuple(int(round(median([int(color[index]) for color in colors]))) for index in range(3))  # type: ignore[return-value]


def _ring_colors(image: Any, points: set[tuple[int, int]], box: PixelBox) -> list[tuple[int, int, int]]:
    rgb = image.convert("RGB")
    pixels = rgb.load()
    colors: list[tuple[int, int, int]] = []
    # A one-pixel ring around the component's bounds is intentionally used: it
    # avoids touching arbitrary pixels far away and remains deterministic.
    for y in range(max(0, box.y - 1), min(rgb.height, box.bottom + 1)):
        for x in range(max(0, box.x - 1), min(rgb.width, box.right + 1)):
            if (x, y) in points:
                continue
            if x in (box.x - 1, box.right) or y in (box.y - 1, box.bottom):
                colors.append(tuple(int(value) for value in pixels[x, y]))
    return colors


def _box_intersects_any(box: PixelBox, boxes: Iterable[Any], width: int, height: int) -> bool:
    return any((candidate := _coerce_box(value, width, height)) is not None and _intersection(box, candidate) > 0 for value in boxes)


def _set_pixels(image: Any, points: Sequence[tuple[int, int]], color: tuple[int, int, int]) -> Any:
    output = image.copy()
    if "A" in output.getbands():
        rgba = output.convert("RGBA")
        pixels = rgba.load()
        for x, y in points:
            pixels[x, y] = (color[0], color[1], color[2], 255)
        return rgba.convert(output.mode)
    rgb = output.convert("RGB")
    pixels = rgb.load()
    for x, y in points:
        pixels[x, y] = color
    return rgb.convert(output.mode)


def repair_background_holes(
    image: Any,
    mask: Any | None = None,
    *,
    text_boxes: Iterable[Any] = (),
    background: Sequence[int] | str | None = None,
    tolerance: float = DEFAULT_TOLERANCE,
    max_hole_ratio: float = DEFAULT_MAX_HOLE_RATIO,
    max_hole_area: int | None = None,
    max_total_ratio: float = DEFAULT_MAX_TOTAL_REPAIR_RATIO,
    source_ref: str | None = None,
    source_sha256: str | None = None,
) -> BackgroundRepairResult:
    """Repair only enclosed, flat, non-text holes; otherwise fail closed.

    The repair is a solid local median-color fill.  Large, boundary-touching,
    text-overlapping, or high-variance regions are returned as explicit
    degradations and left unchanged.
    """

    source = _require_image(image)
    if tolerance < 0 or max_hole_ratio < 0 or max_total_ratio < 0:
        raise LayerRecoveryError("tolerance and hole ratios must be non-negative")
    binary = _binary_mask(mask if mask is not None else foreground_mask(source, background=background, tolerance=tolerance))
    hole_candidates = _hole_points(binary)
    output = source.copy()
    repair_mask = Image.new("L", source.size, 0)
    repairs: list[dict[str, Any]] = []
    degradations: list[dict[str, Any]] = []
    repaired_area = 0
    # Keep tiny unit-test/assets useful while retaining a ratio guard on normal
    # slides.  The explicit keyword limits still take precedence when a caller
    # needs stricter policy.
    area_limit = max_hole_area if max_hole_area is not None else max(16, int(round(source.width * source.height * max_hole_ratio)))
    total_limit = max(64, int(round(source.width * source.height * max_total_ratio)))
    text_boxes_list = list(text_boxes)
    digest = source_sha256 or _image_digest(source)

    for index, (hole, points) in enumerate(hole_candidates, 1):
        box = hole["box"]
        area = int(hole["area"])
        record_base = {
            "id": f"repair-hole-{index:03d}",
            "box": box.as_dict(),
            "pixelBox": box.as_dict(),
            "area": area,
            "factStatus": "observed",
        }
        reason: str | None = None
        # Text exclusion is checked first so a text-overlapping region is never
        # silently summarized as merely "large"; this preserves the strongest
        # safety reason in the audit trail.
        if _box_intersects_any(box, text_boxes_list, source.width, source.height):
            reason = "text-overlap"
        elif area > area_limit:
            reason = "hole-too-large"
        elif repaired_area + area > total_limit:
            reason = "repair-area-budget-exceeded"
        else:
            ring = _ring_colors(source, set(points), box)
            candidate = _coerce_rgb(background) if background is not None else _median_color(ring)
            if candidate is None or len(ring) < 4:
                reason = "insufficient-background-evidence"
            else:
                spread = max(color_distance(color, candidate) for color in ring)
                if spread > max(1.0, tolerance * 1.5):
                    reason = "background-variance-too-high"
        if reason is not None:
            degradation = {
                **record_base,
                "status": "degraded",
                "reason": reason,
                "editabilityImpact": "unrepaired-region",
                "repairAttempted": True,
                "provenance": {"sourceRef": source_ref, "sourceSha256": digest, "algorithm": "local-median-fill", "version": VERSION},
            }
            degradations.append(degradation)
            continue

        # ``candidate`` and ``ring`` are assigned in the safe branch above.
        points_tuple = tuple(points)
        output = _set_pixels(output, points_tuple, candidate)  # type: ignore[arg-type]
        repair_pixels = repair_mask.load()
        for x, y in points_tuple:
            repair_pixels[x, y] = 255
        repaired_area += area
        repairs.append(
            {
                **record_base,
                "status": "repaired",
                "method": "local-median-fill",
                "fillColor": "#{:02X}{:02X}{:02X}".format(*candidate),  # type: ignore[arg-type]
                "fillRgb": list(candidate),  # type: ignore[arg-type]
                "confidence": round(max(0.0, min(1.0, 1.0 - spread / max(1.0, tolerance * 1.5))), 6),
                "provenance": {"sourceRef": source_ref, "sourceSha256": digest, "algorithm": "local-median-fill", "version": VERSION},
            }
        )

    if repairs and degradations:
        status = "partial"
    elif repairs:
        status = "repaired"
    elif degradations:
        status = "degraded"
    else:
        status = "unchanged"
    provenance = {
        "sourceRef": source_ref,
        "sourceSha256": digest,
        "algorithm": "local-median-fill",
        "version": VERSION,
        "maskDigest": hashlib.sha256(binary.tobytes()).hexdigest(),
        "parameters": {
            "tolerance": float(tolerance),
            "maxHoleRatio": float(max_hole_ratio),
            "maxHoleArea": int(area_limit),
            "maxTotalRatio": float(max_total_ratio),
        },
    }
    return BackgroundRepairResult(output, repair_mask, status, tuple(repairs), tuple(degradations), provenance)


repair_background = repair_background_holes
controlled_background_repair = repair_background_holes
recover_background = repair_background_holes


# One immutable observation per worker, with no image object or page identity.
# A hit rehydrates a private report. Repairs and caller masks never share data.
_LAST_OBSERVATION: tuple[tuple, bytes] | None = None
_MAX_OBSERVATION_BYTES = 2 * 1024 * 1024


def analyze_layers(
    image: Any,
    *,
    mask: Any | None = None,
    text_boxes: Iterable[Any] = (),
    background: Sequence[int] | str | None = None,
    tolerance: float = DEFAULT_TOLERANCE,
    alpha_threshold: int = DEFAULT_ALPHA_THRESHOLD,
    min_component_area: int = DEFAULT_MIN_COMPONENT_AREA,
    repair: bool = True,
    source_ref: str | None = None,
    source_sha256: str | None = None,
) -> dict[str, Any]:
    """Analyze one image into a JSON-serializable layer evidence record."""

    global _LAST_OBSERVATION
    source = _require_image(image)
    digest = _image_digest(source)
    provenance = {
        "sourceRef": source_ref,
        "sourceSha256": source_sha256 or digest,
        "imageDigest": digest,
        "algorithm": "layer-recovery",
        "version": VERSION,
        "coordinateSpace": "pixels",
        "parameters": {
            "tolerance": float(tolerance),
            "alphaThreshold": int(alpha_threshold),
            "minComponentArea": int(min_component_area),
            "repair": bool(repair),
        },
    }
    cacheable = not repair and mask is None and source.mode == "RGB"
    explicit = _coerce_rgb(background) if background is not None else None
    key = (digest, explicit, tolerance, alpha_threshold, min_component_area)
    previous = _LAST_OBSERVATION
    if cacheable and previous is not None and previous[0] == key:
        return {**json.loads(previous[1]), "provenance": provenance}

    estimate = _estimate_background(source, tolerance=tolerance)
    effective_background = explicit or tuple(estimate["rgb"])
    effective_mask = _binary_mask(mask) if mask is not None else foreground_mask(source, background=effective_background, tolerance=tolerance, alpha_threshold=alpha_threshold)
    components = label_components(effective_mask, min_area=min_component_area)
    layer_info = infer_layers(components, image_size=source.size)
    repair_result = repair_background_holes(
        source,
        effective_mask,
        text_boxes=text_boxes,
        background=effective_background,
        tolerance=tolerance,
        source_ref=source_ref,
        source_sha256=source_sha256,
    ) if repair else BackgroundRepairResult(source, Image.new("L", source.size, 0), "disabled", (), (), {"sourceRef": source_ref, "sourceSha256": source_sha256 or digest, "algorithm": "local-median-fill", "version": VERSION})

    findings = list(layer_info["findings"])
    for record in repair_result.repairs:
        findings.append({"code": "BACKGROUND_REPAIR_APPLIED", "severity": "info", "componentId": record["id"], "message": "Small enclosed non-text hole repaired with local median color", "factStatus": "observed"})
    for record in repair_result.degradations:
        findings.append({"code": "BACKGROUND_REPAIR_BLOCKED", "severity": "degraded", "componentId": record["id"], "reason": record["reason"], "message": "Unsafe hole left unchanged (fail-closed)", "factStatus": "observed"})

    foreground_pixels = sum(effective_mask.histogram()[128:])
    mask_digest = hashlib.sha256(effective_mask.tobytes()).hexdigest()
    background_record = {
        "mode": "solid",
        "color": estimate["hex"] if background is None else "#{:02X}{:02X}{:02X}".format(*effective_background),
        "rgb": list(effective_background),
        "asset": None,
        "source": estimate["source"] if background is None else "caller",
        "confidence": estimate["confidence"],
        "repairStatus": repair_result.status,
        "repair": {
            "status": repair_result.status,
            "appliedCount": len(repair_result.repairs),
            "blockedCount": len(repair_result.degradations),
        },
    }
    report = {
        "version": VERSION,
        "kind": "image-layer-analysis",
        "background": background_record,
        "mask": {
            "mode": "L",
            "size": {"width": source.width, "height": source.height},
            "digest": mask_digest,
            "foregroundPixels": foreground_pixels,
            "foregroundShare": round(foreground_pixels / max(1, source.width * source.height), 6),
            "source": "alpha" if _alpha_values(source) is not None else "edge-background-distance",
        },
        "components": components,
        "layers": layer_info["layers"],
        "occlusionEdges": layer_info["occlusionEdges"],
        "stableOrder": layer_info["stableOrder"],
        "findings": findings,
        "repairs": [dict(item) for item in repair_result.repairs],
        "degradations": [dict(item) for item in repair_result.degradations],
    }
    if cacheable:
        encoded = json.dumps(report, separators=(",", ":")).encode()
        if len(encoded) <= _MAX_OBSERVATION_BYTES:
            _LAST_OBSERVATION = key, encoded
    report["provenance"] = provenance
    return report


analyze_image_layers = analyze_layers


__all__ = [
    "VERSION",
    "LayerRecoveryError",
    "PixelBox",
    "BackgroundRepairResult",
    "color_distance",
    "image_digest",
    "estimate_background_color",
    "background_color",
    "alpha_mask",
    "build_alpha_mask",
    "foreground_mask",
    "build_foreground_mask",
    "label_components",
    "connected_components",
    "tolerant_components",
    "extract_components",
    "find_connected_components",
    "contours",
    "find_contours",
    "infer_layers",
    "stable_z_order",
    "infer_occlusion",
    "infer_occlusion_layers",
    "build_occlusion_graph",
    "find_mask_holes",
    "repair_background_holes",
    "repair_background",
    "controlled_background_repair",
    "recover_background",
    "analyze_layers",
    "analyze_image_layers",
]
