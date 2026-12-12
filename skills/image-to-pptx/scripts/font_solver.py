"""Offline font inventory, deterministic text tiers, and bounded font fitting.

The module deliberately has no network or package-manager path.  ``fontTools``
is the preferred parser and is declared as a strict runtime dependency.  A
fontconfig metadata fallback is retained for developer environments that have
not installed the package yet; it never invents coverage and marks the runtime
as degraded in the emitted inventory.
"""

from __future__ import annotations

import hashlib
import json
import math
import shutil
import statistics
import subprocess
import copy
from collections import Counter, defaultdict
from functools import lru_cache
from pathlib import Path
from typing import Any, Iterable

from PIL import features
from PIL import Image, ImageChops, ImageDraw, ImageFont

try:  # The requirements file pins this dependency in production.
    from fontTools.ttLib import TTFont
    import fontTools
except ImportError:  # pragma: no cover - exercised by developer environments
    TTFont = None
    fontTools = None


INVENTORY_VERSION = "1.0.0"
SOLVER_VERSION = "font-fit-v1"
METRIC_VERSION = "font-fit-metrics-v1"
FONT_DPI = 96
POINTS_PER_INCH = 72
PT_TO_PX = FONT_DPI / POINTS_PER_INCH
FONT_FAMILY_CAP = 6
FONT_SIZE_CAP = 5
FONT_WEIGHT_CAP = 3
FONT_SPACING_CAP = 3
FONT_LINE_HEIGHT_CAP = 4
FONT_WIDTH_CAP = 4
FONT_LAYOUT_TUPLE_CAP = 4
FONT_PAGE_BUDGET = 180
FONT_LINE_BUDGET = 36
FONT_TIER_REPRESENTATIVE_BUDGET = 24
_INVENTORY_BASE_CACHE: dict[str, dict[str, Any]] = {}
_FACE_TRUTH_CACHE: dict[str, dict[str, Any]] = {}
TIER_ORDER = [
    "Display Title",
    "Section Title",
    "Card Title",
    "Body",
    "Caption",
    "Footnote",
    "Badge",
]


def _file_version(path: Path):
    stat = path.stat()
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns


@lru_cache(maxsize=128)
def _font_digest(path: Path, version: tuple[int, ...]) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    if _file_version(path) != version:
        raise RuntimeError(f"font changed during hashing: {path}")
    return digest.hexdigest()


def _digest(path: Path) -> str:
    return _font_digest(path, _file_version(path))


def _stable_text(value: Any) -> str:
    return str(value or "").strip()


def _font_files() -> tuple[list[tuple[Path, int, str, str, int, str]], dict[str, Any]]:
    command = shutil.which("fc-list")
    if not command:
        raise RuntimeError("fontconfig fc-list is not available on PATH")
    try:
        result = subprocess.run(
            [command, "--format=%{file}\t%{family}\t%{style}\t%{weight}\t%{charset}\t%{index}\n"],
            capture_output=True,
            text=True,
            check=False,
            timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise RuntimeError(f"cannot enumerate system fonts: {error}") from error
    if result.returncode != 0:
        raise RuntimeError(result.stderr.strip() or "fontconfig font enumeration failed")
    entries: dict[tuple[Path, int], tuple[str, str, int, str]] = {}
    for line in result.stdout.splitlines():
        fields = line.split("\t", 5)
        if len(fields) != 6:
            continue
        path = Path(fields[0].strip())
        if not path.is_file() or path.suffix.lower() not in {".ttf", ".otf", ".ttc", ".otc"}:
            continue
        family = _stable_text(fields[1]).split(",")[0] or path.stem
        subfamily = _stable_text(fields[2]).split(",")[0] or "Regular"
        try:
            fc_weight = int(float(fields[3]))
        except ValueError:
            fc_weight = 80
        weight = 700 if fc_weight >= 180 else 600 if fc_weight >= 120 else 500 if fc_weight >= 100 else 400
        try:
            face_index = int(fields[5])
        except ValueError:
            continue
        # Fontconfig encodes named variable instances in the upper bits.
        # FreeType and fontTools share the collection index in the low bits;
        # named instances need explicit axes before they can be measured.
        if face_index < 0 or face_index >> 16:
            continue
        entries[(path, face_index)] = (family, subfamily, weight, fields[4])
    paths = [(path, index, *entries[(path, index)]) for path, index in sorted(entries)]
    if not paths:
        raise RuntimeError("fontconfig reported no readable fonts")
    return paths, {"command": command, "status": "available", "version": "fontconfig"}


def _font_name(font: Any, identifiers: tuple[int, ...], fallback: str) -> str:
    for identifier in identifiers:
        for record in font["name"].names:
            if record.nameID != identifier:
                continue
            try:
                value = record.toUnicode().strip()
            except Exception:  # pragma: no cover - malformed font metadata
                continue
            if value:
                return value
    return fallback


def _parse_charset(value: str) -> set[int]:
    result: set[int] = set()
    for token in value.split():
        try:
            if "-" in token:
                start, end = (int(item, 16) for item in token.split("-", 1))
                result.update(range(start, end + 1))
            else:
                result.add(int(token, 16))
        except ValueError:
            continue
    return result


def _charset_flags(value: str) -> dict[str, bool]:
    """Inspect fontconfig charset ranges without expanding large CJK ranges."""

    latin = han = False
    digit_codes = set()
    for token in value.split():
        try:
            if "-" in token:
                start, end = (int(item, 16) for item in token.split("-", 1))
            else:
                start = end = int(token, 16)
        except ValueError:
            continue
        latin = latin or (start <= 0x41 <= end) or (start <= 0xE9 <= end)
        han = han or (start <= 0x4E00 <= end)
        digit_codes.update(code for code in range(max(0x30, start), min(0x39, end) + 1))
    return {"latin": bool(latin), "han": bool(han), "digits": len(digit_codes) == 10}


def _fontconfig_face(path: Path, face_index: int = 0) -> tuple[str, str, int, set[int]]:
    command = shutil.which("fc-query")
    if not command:
        return path.stem, "Regular", 400, set()
    try:
        result = subprocess.run(
            [command, f"--index={face_index}", "--format=%{family}\n%{style}\n%{weight}\n%{charset}\n", str(path)],
            capture_output=True,
            text=True,
            check=False,
            timeout=10,
        )
    except (OSError, subprocess.TimeoutExpired):
        return path.stem, "Regular", 400, set()
    lines = result.stdout.splitlines()
    family = _stable_text(lines[0] if lines else path.stem).split(",")[0]
    style = _stable_text(lines[1] if len(lines) > 1 else "Regular").split(",")[0]
    try:
        fc_weight = int(float(lines[2])) if len(lines) > 2 else 80
    except ValueError:
        fc_weight = 80
    weight = 700 if fc_weight >= 180 else 600 if fc_weight >= 120 else 500 if fc_weight >= 100 else 400
    charset = _parse_charset(" ".join(lines[3:]))
    return family or path.stem, style or "Regular", weight, charset


def _coverage(cmap: set[int]) -> dict[str, bool]:
    return {
        "latin": any(0x41 <= code <= 0x024F for code in cmap),
        "han": any(0x3400 <= code <= 0x9FFF for code in cmap),
        "digits": all(code in cmap for code in range(0x30, 0x3A)),
    }


def _face_record(path: Path, parse_fonttools: bool = True, face_index: int = 0) -> tuple[dict[str, Any], set[int]] | None:
    digest = _digest(path)
    postscript_name = ""
    if TTFont is not None and parse_fonttools:
        try:
            parsed = TTFont(str(path), lazy=True, fontNumber=face_index)
            cmap = set(parsed.getBestCmap() or {})
            if not cmap:
                return None
            family = _font_name(parsed, (16, 1), path.stem)
            subfamily = _font_name(parsed, (17, 2), "Regular")
            postscript_name = _font_name(parsed, (6,), "")
            os2 = parsed.get("OS/2")
            weight = int(getattr(os2, "usWeightClass", 400) or 400)
            weight = max(100, min(900, weight))
            parsed.close()
        except Exception:
            return None
    else:
        family, subfamily, weight, cmap = _fontconfig_face(path, face_index)
        if not cmap:
            return None
    face_digest = digest[:16]
    record = {
        "faceId": f"face-{face_digest}-{face_index}",
        "family": family,
        "selectionFamily": family,
        "actualFamily": family,
        "subfamily": subfamily,
        "pathEvidence": str(path),
        "pathDigest": digest,
        "faceIndex": face_index,
        "runtimeIdentity": f"{family}|{subfamily}|{digest}|{face_index}",
        "weight": weight,
        "os2WeightClass": weight if TTFont is not None and parse_fonttools else None,
        "weightSource": "OS/2" if TTFont is not None and parse_fonttools else "fontconfig",
        "glyphCount": len(cmap),
        "coverage": _coverage(cmap),
        "requiredGlyphCount": 0,
        "missingGlyphCount": 0,
        "requiredGlyphs": [],
        "missingGlyphs": [],
    }
    if postscript_name:
        record["postscriptName"] = postscript_name
    return record, cmap


def _fontconfig_preferences() -> list[str]:
    """Use the installed platform's generic families as a deterministic style prior.

    Character coverage remains the first criterion. File multiplicity and
    alphabetic order must not accidentally favor ornamental fonts.
    """
    command = shutil.which("fc-match")
    if not command:
        return []
    result = []
    for pattern in ("sans-serif", "Arial", "serif", "monospace", "sans-serif:lang=zh-cn", "serif:lang=zh-cn", "sans-serif:lang=zh-tw"):
        process = subprocess.run([command, "--format=%{family}", pattern], capture_output=True, text=True, timeout=10, check=False)
        family = process.stdout.strip().split(",")[0]
        if process.returncode == 0 and family and family not in result:
            result.append(family)
    return result


def discover_font_inventory(required_texts: Iterable[str] = (), preferred_families: Iterable[str] = ()) -> dict[str, Any]:
    """Discover local faces deterministically; never downloads or resolves remotely."""

    paths, fontconfig = _font_files()
    preferred_families = tuple(dict.fromkeys(preferred_families))
    if len(preferred_families) > FONT_FAMILY_CAP:
        raise RuntimeError("reviewed fonts exceed the six-family cap")
    required_texts = tuple(required_texts)
    required_codes = {ord(c) for text in (required_texts or ("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",)) for c in text if ord(c) >= 0x20}
    cache_key = repr((fontconfig["command"], [(str(p), i, _file_version(p)) for p, i, *_ in paths], sorted(required_codes), preferred_families))
    if cache_key in _INVENTORY_BASE_CACHE:
        inventory = copy.deepcopy(_INVENTORY_BASE_CACHE[cache_key])
        refresh_font_inventory(inventory, required_texts)
        return inventory
    metadata: list[tuple[Path, dict[str, Any], str]] = []
    for path, face_index, family, subfamily, weight, charset in paths:
        # Fontconfig already exposes family/style/weight/charset metadata.  Use
        # that cheap deterministic index to select the six families first;
        # parsing every CJK TTC through fontTools makes cold-start analysis
        # needlessly expensive.  The selected family representatives are then
        # parsed with fontTools below for strict runtime provenance.
        record = {"family": family, "faceIndex": face_index, "coverage": _charset_flags(charset),
                  "subfamily": subfamily, "weight": weight}
        metadata.append((path, record, charset))
    if not metadata:
        raise RuntimeError("no parseable local font faces")
    family_counts = Counter(record["family"] for _, record, _ in metadata)
    family_glyphs = {}
    for _, record, charset in metadata:
        family_glyphs.setdefault(record["family"], set()).update(_parse_charset(charset) & required_codes)
    preferences = _fontconfig_preferences()
    family_names = sorted(family_counts, key=lambda name: (-len(family_glyphs[name]), preferences.index(name) if name in preferences else len(preferences), name.casefold()))
    family_coverage = {
        family: {
            name: any(record["family"] == family and record["coverage"].get(name, False) for _, record, _ in metadata)
            for name in ("latin", "han", "digits")
        }
        for family in family_names
    }
    # Reserve a stable union for the three representative scripts, then fill
    # the remaining slots in deterministic family order.  Replacing the last
    # slot for each feature could otherwise evict an earlier reservation.
    reserved: list[str] = []
    for feature in ("latin", "han", "digits"):
        representative = next((family for family in family_names if family_coverage[family][feature]), None)
        if representative and representative not in reserved:
            reserved.append(representative)
    if any(family not in family_names for family in preferred_families):
        raise RuntimeError("reviewed font family is not installed in the Fontconfig inventory")
    candidates = list(dict.fromkeys([*preferred_families, *reserved, *family_names]))[:FONT_FAMILY_CAP]
    representative_paths = {
        family: next((path, record["faceIndex"]) for path, record, _ in metadata if record["family"] == family)
        for family in candidates
    }
    faces: list[dict[str, Any]] = []
    coverage: dict[str, set[int]] = {}
    for path, metadata_record, metadata_charset in metadata:
        if metadata_record["family"] not in candidates:
            continue
        index = metadata_record["faceIndex"]
        parsed = _face_record(path, face_index=index) if (path, index) in representative_paths.values() else None
        if parsed is not None:
            record, cmap = parsed
        else:
            cmap = _parse_charset(metadata_charset)
            digest = _digest(path)
            family, subfamily = metadata_record["family"], metadata_record["subfamily"]
            # Fontconfig weight is only a hint until the selected face is
            # verified by fontTools. Hash files only for retained families.
            record = {
                **metadata_record,
                "faceId": f"face-{digest[:16]}-{index}",
                "actualFamily": None,
                "pathEvidence": str(path),
                "pathDigest": digest,
                "runtimeIdentity": f"{family}|{subfamily}|{digest}|{index}",
                "os2WeightClass": None, "weightSource": "fontconfig", "glyphCount": 0,
                "requiredGlyphCount": 0, "missingGlyphCount": 0,
                "requiredGlyphs": [], "missingGlyphs": [],
            }
        # Keep selection alias and parsed typographic family separately.  The
        # alias remains the candidate-family key; ``family`` is actual truth
        # once fontTools has parsed this face.
        record["selectionFamily"] = metadata_record["family"]
        record.setdefault("actualFamily", record.get("family"))
        faces.append(record)
        coverage[record["faceId"]] = cmap
    if not faces:
        raise RuntimeError("no parseable candidate font faces")
    faces.sort(key=lambda item: (item["selectionFamily"].casefold(), item["weight"], item["faceId"]))
    inventory = {
        "version": INVENTORY_VERSION,
        "kind": "offline-font-inventory",
        "offline": True,
        "runtime": {
            "fontTools": {
                "status": "available" if fontTools is not None else "unavailable",
                "version": str(getattr(fontTools, "__version__", "missing")),
                "requirement": "fonttools>=4.55,<5",
            },
            "fontconfig": fontconfig,
            "shaping": {"engine":"Pillow-FreeType-RAQM" if features.check("raqm") else "Pillow-FreeType-basic", "raqm":features.check("raqm"), "collectionIndex":"explicit", "variableAxes":"default-only; named instances excluded"},
        },
        "candidateFamilies": candidates,
        "selectionEvidence": {"primary":"required-glyph-coverage","stylePrior":"fontconfig-generic-family-preferences","genericFamilies":preferences,"fileMultiplicityUsed":False,"reviewedFamilies":list(preferred_families)},
        "faces": faces,
        "requiredGlyphs": [],
        "requiredGlyphCount": 0,
        "coverageSummary": {"latin": 0, "han": 0, "digits": 0},
        "solver": {
            "version": SOLVER_VERSION,
            "familyCap": FONT_FAMILY_CAP,
            "sizeCap": FONT_SIZE_CAP,
            "weightCap": FONT_WEIGHT_CAP,
            "spacingCap": FONT_SPACING_CAP,
            "pageBudget": FONT_PAGE_BUDGET,
            "lineBudget": FONT_LINE_BUDGET,
        },
        "_coverage": coverage,
    }
    _INVENTORY_BASE_CACHE[cache_key] = copy.deepcopy(inventory)
    refresh_font_inventory(inventory, required_texts)
    return inventory


def refresh_font_inventory(inventory: dict[str, Any], required_texts: Iterable[str]) -> dict[str, Any]:
    texts = [str(text) for text in required_texts if str(text)]
    codepoints = sorted({ord(character) for text in texts for character in text if ord(character) >= 0x20})
    inventory["requiredGlyphs"] = [f"U+{codepoint:04X}" for codepoint in codepoints]
    inventory["requiredGlyphCount"] = len(codepoints)
    summary = {"latin": 0, "han": 0, "digits": 0}
    for face in inventory.get("faces", []):
        cmap = inventory.get("_coverage", {}).get(face["faceId"], set())
        required = [codepoint for codepoint in codepoints if codepoint in cmap]
        missing = [codepoint for codepoint in codepoints if codepoint not in cmap]
        face["requiredGlyphCount"] = len(required)
        face["missingGlyphCount"] = len(missing)
        face["requiredGlyphs"] = [f"U+{codepoint:04X}" for codepoint in required]
        face["missingGlyphs"] = [f"U+{codepoint:04X}" for codepoint in missing]
        for name, present in _coverage(cmap).items():
            if present:
                summary[name] += 1
    inventory["coverageSummary"] = summary
    return inventory


def serializable_inventory(inventory: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in inventory.items() if not key.startswith("_")}


def _ensure_face_truth(inventory: dict[str, Any], face: dict[str, Any]) -> tuple[dict[str, Any], set[int]]:
    """Parse one selected face with fontTools and update its auditable truth.

    Fontconfig metadata is intentionally only a cheap selection hint.  Any
    face that reaches measurement (and therefore any final selected face) is
    parsed here so family, cmap, and OS/2 weight all come from the actual
    runtime font file.
    """

    if TTFont is None:
        raise RuntimeError("fontTools is required for selected font face measurement")
    path = Path(str(face.get("pathEvidence", "")))
    if not path.is_file():
        raise RuntimeError(f"selected font face is unavailable: {path}")
    digest = _digest(path)
    if face.get("pathDigest") != digest:
        raise RuntimeError(f"selected font file differs from recorded digest: {path}")
    face_index = int(face.get("faceIndex", 0))
    cache_key = f"{path}\0{digest}\0{face_index}"
    cached = _FACE_TRUTH_CACHE.get(cache_key)
    if cached is None:
        try:
            parsed = TTFont(str(path), lazy=True, fontNumber=face_index)
            cmap = set(parsed.getBestCmap() or {})
            if not cmap:
                parsed.close()
                raise RuntimeError(f"selected font face has no cmap: {path}")
            family = _font_name(parsed, (16, 1), path.stem)
            subfamily = _font_name(parsed, (17, 2), "Regular")
            postscript_name = _font_name(parsed, (6,), "")
            os2 = parsed.get("OS/2")
            if os2 is None or not isinstance(getattr(os2, "usWeightClass", None), int):
                parsed.close()
                raise RuntimeError(f"selected font face has no OS/2 weight class: {path}")
            weight = max(100, min(900, int(os2.usWeightClass)))
            parsed.close()
        except RuntimeError:
            raise
        except Exception as error:
            raise RuntimeError(f"cannot parse selected font face {path}: {error}") from error
        cached = {
            "family": family,
            "subfamily": subfamily,
            "postscriptName": postscript_name,
            "weight": weight,
            "cmap": cmap,
            "coverage": _coverage(cmap),
            "digest": digest,
        }
        _FACE_TRUTH_CACHE[cache_key] = cached
    face["selectionFamily"] = face.get("selectionFamily", face.get("family", cached["family"]))
    face["actualFamily"] = cached["family"]
    face["family"] = cached["family"]
    face["subfamily"] = cached["subfamily"]
    if cached["postscriptName"]:
        face["postscriptName"] = cached["postscriptName"]
    face["pathDigest"] = cached["digest"]
    face["runtimeIdentity"] = f"{cached['family']}|{cached['subfamily']}|{cached['digest']}|{face_index}"
    face["weight"] = cached["weight"]
    face["os2WeightClass"] = cached["weight"]
    face["weightSource"] = "OS/2"
    face["glyphCount"] = len(cached["cmap"])
    face["coverage"] = cached["coverage"].copy()
    inventory.setdefault("_coverage", {})[face["faceId"]] = set(cached["cmap"])
    return face, set(cached["cmap"])


def _face_for(inventory: dict[str, Any], family: str, weight: int, text: str) -> dict[str, Any] | None:
    faces = [
        face for face in inventory.get("faces", [])
        if face.get("selectionFamily", face.get("family")) == family
    ]
    if not faces:
        return None
    wanted = {ord(character) for character in text if ord(character) >= 0x20}
    return min(
        faces,
        key=lambda face: (
            len(wanted - inventory.get("_coverage", {}).get(face["faceId"], set())),
            abs(int(face.get("weight", 400)) - weight),
            any(word in face.get("subfamily", "").casefold() for word in ("italic", "oblique")),
            face.get("subfamily", "").casefold(),
            face.get("faceId", ""),
        ),
    )


def classify_text_tier(line: dict[str, Any], page_height: int) -> tuple[str, str]:
    role = _stable_text(line.get("regionRole") or line.get("semanticRole") or line.get("role")).casefold()
    direct = {
        "title": "Display Title",
        "display-title": "Display Title",
        "section-title": "Section Title",
        "section": "Section Title",
        "card-title": "Card Title",
        "body": "Body",
        "text": "Body",
        "caption": "Caption",
        "footer": "Footnote",
        "footnote": "Footnote",
        "badge": "Badge",
        "label": "Badge",
    }
    # OCR often assigns the enclosing paragraph role to individual callouts.
    # Distinguish prominent caps and footer labels before sharing one font.
    text = str(line.get("text", ""))
    box = line.get("pixelBox", {})
    if role == "title" and len(text) >= 32 and not text.isupper() and box.get("w", 0) > 18 * box.get("h", 1):
        return "Body", "long-sentence-in-title-region"
    if len(text) > 4 and text.isupper():
        if role in ("body", "text"):
            return "Card Title", "uppercase-callout"
        if role == "label":
            return "Section Title", "uppercase-label"
        if role == "caption" and line.get("pixelBox", {}).get("y", 0) >= page_height * 0.8:
            return "Footnote", "uppercase-footer"
    if role in direct:
        return direct[role], f"role:{role}"
    height = max(1.0, float(line.get("pixelBox", {}).get("h", 1)))
    ratio = height / max(1.0, float(page_height))
    if ratio >= 0.055:
        return "Display Title", "relative-height>=0.055"
    if ratio >= 0.038:
        return "Section Title", "relative-height>=0.038"
    if ratio >= 0.026:
        return "Card Title", "relative-height>=0.026"
    if ratio <= 0.012:
        return "Footnote", "relative-height<=0.012"
    return "Body", "unknown-role-fallback"


def build_tier_requirements(lines: Iterable[dict[str, Any]], page_height: int) -> dict[str, dict[str, Any]]:
    """Collect required glyphs before any representative face is measured."""

    requirements: dict[str, dict[str, Any]] = {}
    for line in lines:
        if line.get("disposition") not in {None, "editable-text"}:
            continue
        text = str(line.get("text", ""))
        if not text:
            continue
        tier, _ = classify_text_tier(line, page_height)
        item = requirements.setdefault(tier, {"texts": [], "codepoints": set(), "representativeObjectId": None})
        item["texts"].append(text)
        item["codepoints"].update(ord(character) for character in text if ord(character) >= 0x20)
        if item["representativeObjectId"] is None and line.get("id"):
            item["representativeObjectId"] = str(line["id"])
    for item in requirements.values():
        item["texts"] = list(item["texts"])
        item["requiredText"] = "\n".join(item["texts"])
        item["codepoints"] = sorted(item["codepoints"])
    return requirements


def infer_alignment(line: dict[str, Any], box: dict[str, Any], page_width: int) -> tuple[str, str, str]:
    """Infer alignment from explicit evidence or stable page geometry."""

    explicit = line.get("align")
    if explicit in {"left", "center", "right", "justify"}:
        return explicit, "explicit", "line.align"
    x = float(box.get("x", 0))
    width = max(1.0, float(box.get("w", 1)))
    right = x + width
    center = x + width / 2.0
    tolerance = max(8.0, page_width * 0.08)
    if abs(center - page_width / 2.0) <= tolerance:
        return "center", "geometry", "box-center-near-page-center"
    if abs(page_width - right) <= tolerance:
        return "right", "geometry", "box-right-near-page-edge"
    role = _stable_text(line.get("regionRole") or line.get("semanticRole") or line.get("role")).casefold()
    if role in {"title", "display-title", "section-title"} and abs(center - page_width / 2.0) <= page_width * 0.18:
        return "center", "geometry-role", "title-box-near-page-center"
    return "left", "geometry", "default-left-box-origin"


def _target_mask(image: Image.Image, box: dict[str, Any], foreground: str = "") -> Image.Image:
    x, y = int(box["x"]), int(box["y"])
    w, h = max(1, int(box["w"])), max(1, int(box["h"]))
    crop = image.crop((x, y, x + w, y + h)).convert("RGB")
    # A tight OCR box can have more text than background on its own border.
    # Sample one pixel outside it, clipping the ring at page boundaries.
    halo = image.crop((max(0, x - 1), max(0, y - 1), min(image.width, x + w + 1),
                       min(image.height, y + h + 1))).convert("RGB")
    edge = list(halo.crop((0, 0, halo.width, 1)).getdata())
    edge.extend(halo.crop((0, halo.height - 1, halo.width, halo.height)).getdata())
    edge.extend(halo.crop((0, 0, 1, halo.height)).getdata())
    edge.extend(halo.crop((halo.width - 1, 0, halo.width, halo.height)).getdata())
    color, count = Counter(tuple(c // 8 for c in px) for px in edge).most_common(1)[0]
    bg = tuple(value * 8 + 4 for value in color)
    # Across two backgrounds, match the observed foreground to avoid treating
    # a chart boundary as a line of type.
    if count < len(edge) * 0.90 and foreground and len(foreground) == 7 and foreground.startswith("#"):
        fg = tuple(bytes.fromhex(foreground[1:]))
        tolerance = max(18, math.dist(fg, bg) * 0.55)
        values = bytes(255 if math.dist(px, fg) <= tolerance else 0 for px in crop.getdata())
    else:
        values = bytes(255 if math.dist(px, bg) >= 18 else 0 for px in crop.getdata())
    return Image.frombytes("L", crop.size, values)


def _target_ink_metrics(mask: Image.Image) -> dict[str, float]:
    area = max(1, mask.width * mask.height)
    ink = sum(mask.histogram()[96:])
    bbox = mask.getbbox() or (0, 0, 1, 1)
    bbox_area = max(1, (bbox[2] - bbox[0]) * (bbox[3] - bbox[1]))
    return {
        "targetInkDensity": round(ink / area, 6),
        "targetInkBboxRatio": round(ink / bbox_area, 6),
    }


def _wrap_text(lines: list[str], font: ImageFont.FreeTypeFont, spacing_px: float, max_width_px: int) -> list[str]:
    """Deterministically wrap explicit OCR lines for both Latin and Han text."""

    wrapped: list[str] = []
    limit = max(1.0, float(max_width_px))
    for source in lines:
        if not source or font.getlength(source) + (len(source) - 1) * spacing_px <= limit:
            wrapped.append(source)
            continue
        current = ""
        for character in source:
            proposed = current + character
            proposed_width = float(font.getlength(proposed)) + max(0, len(proposed) - 1) * spacing_px
            if current and proposed_width > limit:
                # Prefer a whitespace break for Latin while retaining a
                # character boundary for CJK and unspaced text.
                split_at = current.rfind(" ")
                if split_at > 0:
                    wrapped.append(current[:split_at])
                    current = current[split_at + 1:] + character
                else:
                    wrapped.append(current)
                    current = character
            else:
                current = proposed
        wrapped.append(current)
    return wrapped


def _measure_font_layout(
    path: str,
    size_pt: float,
    text: str,
    spacing_pt: float,
    line_height_pt: float,
    box_width_px: int,
    face_index: int = 0,
) -> dict[str, Any]:
    """Measure deterministic line wrapping without rasterizing a candidate.

    Reused typography tiers call this helper so their current text layout can
    change with the target box while consuming no candidate render or budget.
    """

    size_px = max(1, int(round(float(size_pt) * PT_TO_PX)))
    spacing_px = float(spacing_pt) * PT_TO_PX
    font = ImageFont.truetype(path, size_px, index=face_index)
    source_lines = text.splitlines() or [text]
    container_width = max(1, int(box_width_px))
    lines = _wrap_text(source_lines, font, spacing_px, max(1, container_width - 8))
    return {
        "renderedLineCount": int(len(lines)),
        "lineBreaks": list(lines),
        "textBoxWidthPx": container_width,
        "lineHeightPt": round(float(line_height_pt), 4),
        "provenance": "selected-font-layout",
    }


def _render_font_mask(
    path: str,
    size_pt: float,
    text: str,
    spacing_pt: float,
    line_height_pt: float | None = None,
    box_width_px: int | None = None,
    face_index: int = 0,
) -> tuple[Image.Image, dict[str, Any]]:
    size_px = max(1, int(round(float(size_pt) * PT_TO_PX)))
    spacing_px = float(spacing_pt) * PT_TO_PX
    font = ImageFont.truetype(path, size_px, index=face_index)
    source_lines = text.splitlines() or [text]
    natural_line_height = max(1, int(font.getbbox("Ag")[3] - font.getbbox("Ag")[1]))
    line_height = max(1, int(round(float(line_height_pt) * PT_TO_PX))) if line_height_pt is not None else natural_line_height
    wrap_width = max(1, int(box_width_px)) if box_width_px is not None else None
    lines = _wrap_text(source_lines, font, spacing_px, max(1, wrap_width - 8) if wrap_width is not None else 10**9)
    widths = []
    for line in lines:
        widths.append(float(font.getlength(line)) + max(0, len(line) - 1) * spacing_px)
    width = max(1, int(math.ceil(max(widths or [1])) + 8))
    if wrap_width is not None:
        width = max(width, wrap_width)
    height = max(1, int(math.ceil(line_height * len(lines) + 8)))
    mask = Image.new("L", (width, height), 0)
    draw = ImageDraw.Draw(mask)
    y = 4
    for line in lines:
        x = 4.0
        if spacing_px == 0:
            draw.text((x, y), line, font=font, fill=255)
        else:
            # Prefix advances retain kerning. Complex joining runs use zero
            # spacing candidates so shaping is never replaced by letter boxes.
            for index, character in enumerate(line):
                advance = float(font.getlength(line[:index + 1])) - float(font.getlength(character))
                draw.text((round(x + advance + index * spacing_px), y), character, font=font, fill=255)
        y += line_height
    bbox = mask.getbbox() or (0, 0, 1, 1)
    return mask, {
        "width": float(bbox[2] - bbox[0]),
        "height": float(bbox[3] - bbox[1]),
        "baseline": float(line_height),
        "lineCount": float(len(lines)),
        "renderedLineCount": int(len(lines)),
        "lineBreaks": [line for line in lines],
        "lineHeightPt": float(line_height / PT_TO_PX),
        "containerWidthPx": int(width),
        "bboxX": float(bbox[0]),
        "bboxY": float(bbox[1]),
        "fontSizePx": float(size_px),
        "charSpacingPx": float(spacing_px),
        "dpi": float(FONT_DPI),
        "ptToPx": float(PT_TO_PX),
    }


def _ink_overlap(rendered, ink):
    """Binary masks allow exact population moments from three pixel counts."""
    mask = rendered.crop(rendered.getbbox()).resize(ink.size, Image.Resampling.BILINEAR).point([0] * 96 + [255] * 160)
    n = ink.width * ink.height
    left = mask.histogram()[255]
    right = ink.histogram()[255]
    both = ImageChops.darker(mask, ink).histogram()[255]
    iou = both / max(1, left + right - both)
    a, b = 255 * left / n, 255 * right / n
    covariance = 255 ** 2 * both / n - a * b
    variance = a * (255 - a) + b * (255 - b)
    c1, c2 = 6.5025, 58.5225
    ssim = ((2 * a * b + c1) * (2 * covariance + c2)) / ((a * a + b * b + c1) * (variance + c2))
    return round(iou, 6), round(max(0, min(1, ssim)), 6)


@lru_cache(maxsize=192)
def _trial_metrics(digest, path, face_index, size, text, spacing, height, width, ink_size, pixels):
    """Cache only immutable raster observations, never per-object fitting decisions."""
    ink = Image.frombytes("L", ink_size, pixels)
    mask, metrics = _render_font_mask(path, size, text, spacing, height, width, face_index=face_index)
    return metrics, _ink_overlap(mask, ink)


def font_candidate_score(metrics: dict[str, float]) -> float:
    """Return a higher-is-better score used by both solver and tests."""

    score = (
        0.30 * float(metrics.get("inkBboxIou", 0.0))
        + 0.30 * float(metrics.get("localSsim", 0.0))
        + 0.12 * max(0.0, 1.0 - float(metrics.get("widthError", 1.0)))
        + 0.10 * max(0.0, 1.0 - float(metrics.get("heightError", 1.0)))
        + 0.06 * max(0.0, 1.0 - float(metrics.get("baselineError", 1.0)))
        + 0.06 * float(metrics.get("lineCountConsistency", 0.0))
        + 0.06 * float(metrics.get("ocrContentConsistency", 0.0))
    )
    # Shape similarity is measured on normalized masks. Discount a horizontal
    # scale error explicitly so narrower lookalikes cannot displace a true fit.
    return round(score / (1 + 2 * metrics.get("widthError", 0.0)), 6)


def _render_box_from_metrics(image, target_box, render_metrics, align="left"):
    """Enlarge around the measured anchor, reducing padding at slide edges."""
    anchor = {"right": 1, "center": 0.5}.get(align, 0)
    x = target_box["x"] + anchor * target_box["w"]
    available = x if anchor == 1 else image.width - x
    if anchor == 0.5:
        available = 2 * min(x, available)
    width = min(available, max(target_box["w"], render_metrics["width"] + 4))
    if anchor == 0.5 and (width - target_box["w"]) % 2:
        width -= 1
    height = min(image.height, max(target_box["h"], math.ceil(render_metrics["height"] + 4)))
    y = target_box["y"] - (height - target_box["h"]) / 2
    return {"x": round(x - anchor * width), "y": round(max(0, min(y, image.height - height))),
            "w": round(width), "h": round(height)}


def _ink_spacing(style, face, text, box, source_top):
    """Translate the observed ink top to an explicit first-line pitch in points."""
    if style["lineCount"] != 1:
        return
    size = style["fontSizePt"]
    font = ImageFont.truetype(face["pathEvidence"], round(size * PT_TO_PX), index=face.get("faceIndex", 0))
    baseline = source_top - font.getbbox(text, anchor="ls")[1]
    pitch = (baseline + 0.75 - box["y"]) / PT_TO_PX + size * 0.2
    if pitch > 0:
        style.update(valign="top", lineSpacingPt=round(pitch, 4), wrap=False)


def _ink_trials(inventory, families, text, weights, bbox, target_width, complex_run):
    """Estimate the local type size from shaped advances and observed ink."""
    width, height = bbox[2] - bbox[0], bbox[3] - bbox[1]
    face = _face_for(inventory, families[0], weights[0], text)
    sample = ImageFont.truetype(face["pathEvidence"], 48, index=face.get("faceIndex", 0))
    line = max(text.splitlines() or [text], key=len)
    size_px = min(96, max(8, round(48 * width / max(1, sample.getlength(line)))))
    glyphs = sample.getbbox(line)
    from_height = min(96, max(8, round(48 * height / max(1, glyphs[3] - glyphs[1]))))
    # Padded OCR boxes include ascender/descender whitespace. Match the ink
    # itself and allow for collapsed spaces between words in the OCR string.
    def fit(n):
        _, top, _, bottom = sample.font_variant(size=n).getbbox(line)
        return abs(bottom - top - height), abs(n - size_px)

    px = min(range(max(8, from_height - 3), min(96, from_height + 3) + 1), key=fit)
    natural = sample.font_variant(size=px).getlength(line)
    tracking = max(-0.75, min(1.5, (width - natural) / max(1, len(line) - 1) / PT_TO_PX))
    tracking = round(tracking, 3) if abs(tracking) > 0.15 else 0
    wide = round(1 + max(16, width * 0.05) / target_width, 4)
    low, high = (-0.4, 0.4)
    if tracking < 0:
        low, high = high, tracking
    elif tracking > 0:
        high = tracking
    if complex_run:
        low = high = tracking = 0
    # Bound face evaluations by testing four measured layout hypotheses
    # instead of the Cartesian product of all size, weight and tracking axes.
    return [
        (n / PT_TO_PX, weight, spacing, round(n * pitch / PT_TO_PX, 2), wide)
        for n, weight, spacing, pitch in (
            (size_px, weights[0], 0.0, 1.1),
            (max(8, size_px - 1), weights[1], low, 1.0),
            (min(96, size_px + 1), weights[2], high, 1.15),
            (px, weights[0], tracking, 1.2),
        )
    ]


def solve_text_style(
    image: Image.Image,
    target_box: dict[str, Any],
    text: str,
    line: dict[str, Any],
    inventory: dict[str, Any],
    page_budget: dict[str, int] | None = None,
    object_id: str | None = None,
    tier_requirements: dict[str, dict[str, Any]] | None = None,
    fixed_trial: tuple[float, int, float, float, float] | None = None,
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any], str]:
    state = page_budget or {"evaluated": 0, "limit": FONT_PAGE_BUDGET}
    state.setdefault("evaluated", 0)
    state.setdefault("limit", FONT_PAGE_BUDGET)
    target_mask = _target_mask(image, target_box, line.get("color", ""))
    target_ink = _target_ink_metrics(target_mask)
    target_bbox = target_mask.getbbox() or (0, 0, max(1, int(target_box["w"])), max(1, int(target_box["h"])))
    target_width = max(1.0, float(target_box["w"]))
    target_height = max(1.0, float(target_box["h"]))
    tier, tier_evidence = classify_text_tier(line, image.height)
    alignment, alignment_source, alignment_evidence = infer_alignment(line, target_box, image.width)
    object_ref = str(object_id or line.get("id") or f"font-{tier.casefold().replace(' ', '-')}-representative")
    tier_representatives = state.setdefault("tierRepresentatives", {})
    tier_representative_objects = state.setdefault("tierRepresentativeObjects", {})
    representative = tier_representatives.get(tier)
    representative_object_id = tier_representative_objects.get(tier) or object_ref
    tier_requirements = tier_requirements or state.get("tierRequirements", {})
    if tier_requirements:
        state["tierRequirements"] = tier_requirements
    letters = [character for character in text if character.isalpha()]
    uppercase = bool(letters) and sum(character.isupper() for character in letters) / len(letters) >= 0.85
    requested_weights = [700, 500, 400] if uppercase or len(text) <= 4 else [400, 500, 700]
    requested_weights = requested_weights[:FONT_WEIGHT_CAP]
    complex_run = any(0x0600 <= ord(char) <= 0x0DFF or char in "\u200c\u200d" for char in text)
    if complex_run and not features.check("raqm"):
        raise RuntimeError("RAQM/HarfBuzz is required to shape this complex text run")
    families = list(inventory.get("candidateFamilies", []))[:FONT_FAMILY_CAP]
    if not families:
        raise RuntimeError("font inventory has no candidate families")
    if representative:
        # A tier representative has already been measured against the local
        # visual target.  Reuse that measured truth for all later members;
        # this branch performs no render and consumes no page budget.
        selected = dict(representative)
        selected["metrics"] = dict(selected.get("metrics", {}))
        selected["metricProvenance"] = "tier-representative"
        render_metrics = dict(selected.get("renderMetrics", {}))
        reuse_width_scale = float(selected.get("textBoxWidthScale", 1.0))
        reuse_line_height = float(selected.get("lineHeightPt", selected["fontSizePt"]))
        face = next((item for item in inventory.get("faces", []) if item.get("faceId") == selected.get("faceId")), None)
        if face is None or not face.get("pathEvidence"):
            raise RuntimeError(f"representative face {selected.get('faceId', '')} is unavailable for deterministic layout")
        layout = _measure_font_layout(
            face["pathEvidence"],
            float(selected["fontSizePt"]),
            text,
            float(selected["charSpacingPt"]),
            reuse_line_height,
            max(1, int(round(float(target_box["w"]) * reuse_width_scale))),
            face_index=int(face.get("faceIndex", 0)),
        )
        reuse_line_count = int(layout["renderedLineCount"])
        reuse_box = {
            **target_box,
            "w": layout["textBoxWidthPx"],
            "h": max(1, int(round(max(float(target_box["h"]), reuse_line_count * reuse_line_height * PT_TO_PX + 8.0)))),
        }
        render_box = _render_box_from_metrics(image, target_box, {"width": reuse_box["w"], "height": reuse_box["h"]}, alignment)
        style = {
            "fontFamily": selected["family"],
            "fontSizePt": selected["fontSizePt"],
            "fontWeight": selected["weight"],
            "color": line.get("color") or "#111111",
            "bold": selected["weight"] >= 600,
            "charSpacingPt": selected["charSpacingPt"],
            "lineHeightPt": reuse_line_height,
            "textBoxWidthScale": reuse_width_scale,
            "textBoxWidthPx": layout["textBoxWidthPx"],
            "lineCount": reuse_line_count,
            "wrap": True,
            "align": alignment,
        }
        _ink_spacing(style, face, text, render_box, target_box["y"] + target_bbox[1])
        evidence = {
            "version": SOLVER_VERSION,
            "metricVersion": METRIC_VERSION,
            "dpi": FONT_DPI,
            "ptToPx": round(PT_TO_PX, 8),
            "tier": tier,
            "tierEvidence": tier_evidence,
            "representativeReuse": True,
            "representativeTierRef": tier,
            "representativeObjectId": representative_object_id,
            "alignmentProxy": alignment,
            "alignmentSource": alignment_source,
            "alignmentEvidence": alignment_evidence,
            "candidateCaps": {"families": FONT_FAMILY_CAP, "sizes": FONT_SIZE_CAP, "weights": FONT_WEIGHT_CAP, "spacing": FONT_SPACING_CAP, "lineHeight": FONT_LINE_HEIGHT_CAP, "boxWidth": FONT_WIDTH_CAP, "layoutTuples": FONT_LAYOUT_TUPLE_CAP},
            "budget": {"pageLimit": state["limit"], "pageEvaluated": state["evaluated"], "lineLimit": FONT_LINE_BUDGET, "lineEvaluated": 0},
            "selected": {
                "family": selected["family"],
                "selectionFamily": selected.get("selectionFamily", selected["family"]),
                "actualFamily": selected.get("actualFamily", selected["family"]),
                "faceId": selected["faceId"],
                "faceDigest": selected["faceDigest"],
                "fontSizePt": selected["fontSizePt"],
                "requestedWeight": selected["requestedWeight"],
                "weight": selected["weight"],
                "actualWeightClass": selected["actualWeightClass"],
                "charSpacingPt": selected["charSpacingPt"],
                "lineHeightPt": selected["lineHeightPt"],
                "textBoxWidthScale": selected["textBoxWidthScale"],
                "textBoxWidthPx": selected["textBoxWidthPx"],
                "renderedLineCount": selected.get("renderMetrics", {}).get("renderedLineCount", 0),
                "lineBreaks": selected.get("renderMetrics", {}).get("lineBreaks", []),
                "score": selected["score"],
                "scoreDirection": "higher-is-better",
                "missingGlyphs": [],
                "metrics": selected["metrics"],
                "metricProvenance": "tier-representative",
            },
            "targetMetrics": {**target_ink, "provenance": "current-line-observation"},
            "layout": layout,
            "evaluatedCandidates": 0,
            "evaluatedFamilies": [],
            "evaluatedFaceIds": [],
            "evaluatedSizes": [],
            "evaluatedRequestedWeights": [],
            "evaluatedSpacings": [],
            "evaluatedLineHeights": [],
            "evaluatedTextBoxWidthScales": [],
            "deferredCandidates": 0,
            "deferredReason": "representative-reuse",
        }
        return style, render_box, evidence, tier
    line_budget = min(FONT_TIER_REPRESENTATIVE_BUDGET, FONT_LINE_BUDGET)
    available = int(state["limit"]) - int(state["evaluated"])
    if available <= 0 or available < len(families):
        raise RuntimeError(
            f"font solver page budget exhausted before evaluating tier {tier}; "
            f"requiredFamilies={len(families)} available={max(0, available)}"
        )
    line_budget = min(line_budget, available)
    trials = [fixed_trial] if fixed_trial is not None else _ink_trials(
        inventory, families, text, requested_weights, target_bbox, target_width, complex_run
    )
    combinations = [(i, trial) for trial in trials for i in range(len(families))][:line_budget]
    candidates: list[dict[str, Any]] = []
    attempted = 0
    deferred = 0
    ink = target_mask.crop(target_bbox)
    # At most 6 MiB of reference masks per worker. Each trial still consumes
    # its normal budget and checks the current face identity and glyphs.
    compare = _trial_metrics if ink.width * ink.height <= 32768 else _trial_metrics.__wrapped__
    pixels = ink.tobytes()
    requirement = (tier_requirements or {}).get(tier, {})
    coverage_text = str(requirement.get("requiredText") or text)
    for family_index, (size, requested_weight, spacing, line_height_pt, width_scale) in combinations:
        family = families[family_index]
        box_width_px = max(1, int(round(float(target_box["w"]) * width_scale)))
        face = _face_for(inventory, family, requested_weight, coverage_text)
        if face is None:
            deferred += 1
            continue
        try:
            face, cmap = _ensure_face_truth(inventory, face)
        except RuntimeError:
            deferred += 1
            continue
        missing = sorted({ord(character) for character in coverage_text if ord(character) >= 0x20 and ord(character) not in cmap})
        if missing:
            # A candidate that cannot render the OCR text is evidence of a
            # deferred/missing-glyph branch, never an eligible final style.
            deferred += 1
            continue
        attempted += 1
        state["evaluated"] += 1
        try:
            render_metrics, (iou, similarity) = compare(
                face["pathDigest"], face["pathEvidence"], int(face.get("faceIndex", 0)),
                size, text, spacing, line_height_pt, box_width_px, ink.size, pixels)

        except (OSError, ValueError) as error:
            deferred += 1
            continue
        actual_weight = int(face["os2WeightClass"])
        metrics = {
            "inkBboxIou": round(iou, 6),
            "localSsim": similarity,
            "widthError": round(abs(render_metrics["width"] - max(1, target_bbox[2] - target_bbox[0])) / target_width, 6),
            "heightError": round(abs(render_metrics["height"] - max(1, target_bbox[3] - target_bbox[1])) / target_height, 6),
            "baselineError": round(abs(render_metrics["baseline"] - target_height * 0.8) / target_height, 6),
            "lineCountConsistency": 1.0 if int(render_metrics.get("renderedLineCount", render_metrics["lineCount"])) == len(text.splitlines() or [text]) else 0.0,
            "ocrContentConsistency": 1.0,
            "provenance": "line-measurement",
        }
        candidates.append(
            {
                "familyIndex": family_index,
                "family": face["family"],
                "selectionFamily": face.get("selectionFamily", family),
                "actualFamily": face.get("actualFamily", face["family"]),
                "faceId": face["faceId"],
                "faceDigest": face["pathDigest"],
                "fontSizePt": size,
                "requestedWeight": requested_weight,
                "weight": actual_weight,
                "actualWeightClass": actual_weight,
                "charSpacingPt": spacing,
                "lineHeightPt": line_height_pt,
                "textBoxWidthScale": width_scale,
                "textBoxWidthPx": box_width_px,
                "missingGlyphs": [],
                "metrics": metrics,
                "score": font_candidate_score(metrics),
                "renderMetrics": copy.deepcopy(render_metrics),
            }
        )
    if not candidates:
        raise RuntimeError(
            f"no local font candidate covers OCR text {text!r}; "
            f"evaluated={attempted} deferred={deferred} tier={tier}"
        )
    selected = max(candidates, key=lambda candidate: (candidate["score"], -candidate["familyIndex"]))
    render_metrics = selected["renderMetrics"]
    rendered_line_count = int(render_metrics.get("renderedLineCount", render_metrics.get("lineCount", 1)))
    line_breaks = [str(value) for value in render_metrics.get("lineBreaks", [])]
    if len(line_breaks) != rendered_line_count:
        line_breaks = (text.splitlines() or [text])[:rendered_line_count]
        if len(line_breaks) < rendered_line_count:
            line_breaks.extend([""] * (rendered_line_count - len(line_breaks)))
    layout = {
        "renderedLineCount": rendered_line_count,
        "lineBreaks": line_breaks,
        "textBoxWidthPx": int(selected["textBoxWidthPx"]),
        "lineHeightPt": round(float(selected["lineHeightPt"]), 4),
        "provenance": "selected-font-layout",
    }
    layout_height = max(float(target_box["h"]), rendered_line_count * float(selected["lineHeightPt"]) * PT_TO_PX + 8.0)
    render_box = _render_box_from_metrics(
        image,
        target_box,
        {"width": layout["textBoxWidthPx"], "height": layout_height}, alignment,
    )
    if tier not in tier_representatives:
        tier_representatives[tier] = dict(selected)
        tier_representative_objects[tier] = object_ref
    style = {
        "fontFamily": selected["family"],
        "fontSizePt": selected["fontSizePt"],
        "fontWeight": selected["weight"],
        "color": line.get("color") or "#111111",
        "bold": selected["weight"] >= 600,
        "charSpacingPt": selected["charSpacingPt"],
        "lineHeightPt": selected["lineHeightPt"],
        "textBoxWidthScale": selected["textBoxWidthScale"],
        "textBoxWidthPx": selected["textBoxWidthPx"],
        "lineCount": layout["renderedLineCount"],
        "wrap": True,
        "align": alignment,
    }
    chosen_face = next(face for face in inventory["faces"] if face["faceId"] == selected["faceId"])
    _ink_spacing(style, chosen_face, text, render_box, target_box["y"] + target_bbox[1])
    total_combinations = len(families) * math.prod(len(set(axis)) for axis in zip(*trials))
    evaluated_families = sorted({candidate["family"] for candidate in candidates}, key=str.casefold)
    evaluated_face_ids = sorted({candidate["faceId"] for candidate in candidates})
    if total_combinations > len(combinations):
        deferred_reason = (
            "page-budget-cap"
            if available < min(FONT_TIER_REPRESENTATIVE_BUDGET, FONT_LINE_BUDGET)
            else "tier-budget-cap"
        )
    elif deferred:
        deferred_reason = "missing-glyph-or-unreadable-face"
    else:
        deferred_reason = None
    evidence = {
        "version": SOLVER_VERSION,
        "metricVersion": METRIC_VERSION,
        "dpi": FONT_DPI,
        "ptToPx": round(PT_TO_PX, 8),
        "tier": tier,
        "tierEvidence": tier_evidence,
        "representativeReuse": bool(representative),
        "representativeTierRef": tier,
        "representativeObjectId": representative_object_id if representative else object_ref,
        "alignmentSource": alignment_source,
        "alignmentEvidence": alignment_evidence,
        "alignmentProxy": style["align"],
        "candidateCaps": {"families": FONT_FAMILY_CAP, "sizes": FONT_SIZE_CAP, "weights": FONT_WEIGHT_CAP, "spacing": FONT_SPACING_CAP, "lineHeight": FONT_LINE_HEIGHT_CAP, "boxWidth": FONT_WIDTH_CAP, "layoutTuples": FONT_LAYOUT_TUPLE_CAP},
        "budget": {"pageLimit": state["limit"], "pageEvaluated": state["evaluated"], "lineLimit": FONT_LINE_BUDGET, "lineEvaluated": attempted},
        "selected": {
            "family": selected["family"],
            "selectionFamily": selected.get("selectionFamily", families[selected["familyIndex"]]),
            "actualFamily": selected.get("actualFamily", selected["family"]),
            "faceId": selected["faceId"],
            "faceDigest": selected["faceDigest"],
            "fontSizePt": selected["fontSizePt"],
            "requestedWeight": selected["requestedWeight"],
            "weight": selected["weight"],
            "actualWeightClass": selected["actualWeightClass"],
            "charSpacingPt": selected["charSpacingPt"],
            "lineHeightPt": selected["lineHeightPt"],
            "textBoxWidthScale": selected["textBoxWidthScale"],
            "textBoxWidthPx": selected["textBoxWidthPx"],
            "renderedLineCount": selected["renderMetrics"].get("renderedLineCount", selected["renderMetrics"].get("lineCount", 0)),
            "lineBreaks": selected["renderMetrics"].get("lineBreaks", []),
            "score": selected["score"],
            "scoreDirection": "higher-is-better",
            "missingGlyphs": selected["missingGlyphs"],
            "metrics": selected["metrics"],
            "metricProvenance": "line-measurement",
        },
        "targetMetrics": {**target_ink, "provenance": "current-line-observation"},
        "layout": layout,
        "evaluatedCandidates": len(candidates),
        "evaluatedFamilies": evaluated_families,
        "evaluatedFaceIds": evaluated_face_ids,
        "evaluatedSizes": sorted({candidate["fontSizePt"] for candidate in candidates}),
        "evaluatedRequestedWeights": sorted({candidate["requestedWeight"] for candidate in candidates}),
        "evaluatedSpacings": sorted({candidate["charSpacingPt"] for candidate in candidates}),
        "evaluatedLineHeights": sorted({candidate["lineHeightPt"] for candidate in candidates}),
        "evaluatedTextBoxWidthScales": sorted({candidate["textBoxWidthScale"] for candidate in candidates}),
        "deferredCandidates": max(0, total_combinations - len(candidates)),
        "deferredReason": deferred_reason,
    }
    return style, render_box, evidence, tier


def _record_ink_offsets(member, face):
    """Keep only offsets supported by the selected face and source ink."""
    style, text = member["style"], member["text"]
    metadata = member.setdefault("metadata", {})
    metadata.pop("inkOriginOffsetPx", None)
    metadata.pop("unKernedPairs", None)
    metadata.pop("wordSpacingPt", None)
    if style.get("lineCount") != 1:
        return
    font = ImageFont.truetype(face["pathEvidence"], round(style["fontSizePt"] * PT_TO_PX), index=face.get("faceIndex", 0))
    ink = font.getmask(text).getbbox()
    if ink and style.get("align") == "left":
        metadata["inkOriginOffsetPx"] = ink[0]
    # OCR may collapse wider word gaps. If the entire shortfall is explained
    # by one extra advance per gap, preserve the recognized text verbatim.
    gaps = text.count(" ")
    if ink and gaps > 1 and text.isascii() and "  " not in text and style.get("charSpacingPt", 0) > 0:
        extra = (member["pixelBox"]["w"] - (ink[2] - ink[0])) / gaps
        if math.isclose(extra, font.getlength(" "), rel_tol=0.15):
            metadata["wordSpacingPt"] = round(extra / PT_TO_PX, 4)
    if not (ink and text.isascii() and text.isupper() and not style.get("charSpacingPt") and features.check("raqm")):
        return
    plain = font.getmask(text, features=["-kern"]).getbbox()
    width = member["pixelBox"]["w"]
    if plain and abs(plain[2] - plain[0] - width) <= abs(ink[2] - ink[0] - width):
        advances = [font.getlength(char) for char in text]
        pairs = [i for i in range(len(text) - 1)
                 if font.getlength(text[i:i + 2]) < advances[i] + advances[i + 1] - 1]
        if pairs:
            metadata["unKernedPairs"] = pairs


def apply_typography_tiers(
    objects: list[dict[str, Any]],
    lines: list[dict[str, Any]],
    page_size: tuple[int, int],
    inventory: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    line_by_id = {str(line.get("id")): line for line in lines}
    groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    reasons: dict[str, Counter[str]] = defaultdict(Counter)
    for obj in objects:
        if obj.get("type") != "text":
            continue
        line = line_by_id.get(str(obj.get("id")), {})
        tier, reason = classify_text_tier(line or {"pixelBox": obj.get("pixelBox", {})}, page_size[1])
        groups[tier].append(obj)
        reasons[tier][reason] += 1
    tiers = []
    for tier_name in TIER_ORDER:
        members = sorted(groups.get(tier_name, []), key=lambda item: str(item.get("id")))
        if not members:
            continue
        representatives = [
            item for item in members
            if not item.get("fontSolver", {}).get("representativeReuse", False)
        ]
        if len(representatives) != 1:
            raise RuntimeError(f"tier {tier_name} must have exactly one measured representative; got {len(representatives)}")
        representative = representatives[0]
        representative_solver = representative.get("fontSolver", {})
        representative_selected = representative_solver.get("selected", {})
        if not representative_selected:
            raise RuntimeError(f"tier {tier_name} representative has no selected font truth")
        family = str(representative_selected.get("family", ""))
        face_id = str(representative_selected.get("faceId", ""))
        weight = int(representative_selected.get("actualWeightClass", representative_selected.get("weight", 0)))
        base_size = float(representative_selected.get("fontSizePt", 0))
        spacing = float(representative_selected.get("charSpacingPt", 0))
        line_height = float(representative_selected.get("lineHeightPt", 0))
        width_scale = float(representative_selected.get("textBoxWidthScale", 0))
        if not family or not face_id or not (100 <= weight <= 900) or base_size <= 0 or line_height <= 0 or width_scale <= 0:
            raise RuntimeError(f"tier {tier_name} representative selected truth is incomplete")
        tier_face = None
        if inventory:
            tier_face = next((face for face in inventory.get("faces", []) if face.get("faceId") == face_id), None)
            if tier_face is None or tier_face.get("family") != family or tier_face.get("os2WeightClass") != weight:
                raise RuntimeError(f"tier {tier_name} representative face truth is inconsistent")
        tier_id = f"typography-tier-{tier_name.lower().replace(' ', '-') }"
        for member in members:
            member_solver = member.get("fontSolver", {})
            selected = member_solver.get("selected", {})
            style = member.get("style", {})
            expected = {
                "family": family,
                "faceId": face_id,
                "weight": weight,
                "actualWeightClass": weight,
                "fontSizePt": base_size,
                "charSpacingPt": spacing,
                "lineHeightPt": line_height,
                "textBoxWidthScale": width_scale,
            }
            actual = {
                "family": selected.get("family"),
                "faceId": selected.get("faceId"),
                "weight": selected.get("weight"),
                "actualWeightClass": selected.get("actualWeightClass"),
                "fontSizePt": selected.get("fontSizePt"),
                "charSpacingPt": selected.get("charSpacingPt"),
                "lineHeightPt": selected.get("lineHeightPt"),
                "textBoxWidthScale": selected.get("textBoxWidthScale"),
            }
            if actual != expected or style.get("fontFamily") != family or style.get("fontWeight") != weight or float(style.get("fontSizePt", 0)) != base_size or not isinstance(style.get("charSpacingPt"), (int, float)) or float(style["charSpacingPt"]) != spacing or float(style.get("lineHeightPt", 0)) != line_height or float(style.get("textBoxWidthScale", 0)) != width_scale:
                raise RuntimeError(f"tier {tier_name} member {member.get('id')} selected/style truth does not match representative")
            if member_solver.get("tier") != tier_name:
                raise RuntimeError(f"tier {tier_name} member {member.get('id')} solver tier mismatch")
            member["typographyTierRef"] = tier_id
            if tier_face:
                _record_ink_offsets(member, tier_face)
        line_heights = [float(item.get("style", {}).get("lineHeightPt", base_size * 1.2)) for item in members]
        line_height = round(float(representative.get("style", {}).get("lineHeightPt", statistics.median(line_heights))), 2)
        alignments = Counter(str(item.get("style", {}).get("align", "left")) for item in members)
        align = alignments.most_common(1)[0][0]
        alignment_sources = Counter(str(item.get("fontSolver", {}).get("alignmentSource", "unknown")) for item in members)
        heights = sorted(float(item.get("pixelBox", {}).get("h", 0)) for item in members)
        fit_ink: list[float] = []
        fit_ssim: list[float] = []
        width_errors: list[float] = []
        target_density: list[float] = []
        target_bbox_ratio: list[float] = []
        colors = Counter()
        layout_refs: list[str] = []
        for item in members:
            style = item.get("style", {})
            color = str(style.get("color", ""))
            if color:
                colors[color] += 1
            layout_ref = item.get("layoutGroupRef") or item.get("layoutGroupRefs")
            if isinstance(layout_ref, list):
                layout_refs.extend(str(value) for value in layout_ref if value)
            elif layout_ref:
                layout_refs.append(str(layout_ref))
            metrics = item.get("fontSolver", {}).get("selected", {}).get("metrics", {})
            target_metrics = item.get("fontSolver", {}).get("targetMetrics", {})
            if isinstance(metrics, dict):
                if isinstance(metrics.get("inkBboxIou"), (int, float)):
                    fit_ink.append(float(metrics["inkBboxIou"]))
                if isinstance(metrics.get("localSsim"), (int, float)):
                    fit_ssim.append(float(metrics["localSsim"]))
                if isinstance(metrics.get("widthError"), (int, float)):
                    width_errors.append(float(metrics["widthError"]))
                if isinstance(target_metrics.get("targetInkDensity"), (int, float)):
                    target_density.append(float(target_metrics["targetInkDensity"]))
                if isinstance(target_metrics.get("targetInkBboxRatio"), (int, float)):
                    target_bbox_ratio.append(float(target_metrics["targetInkBboxRatio"]))
        repeated_refs = sorted({ref for ref in layout_refs if layout_refs.count(ref) > 1})
        tiers.append(
            {
                "id": tier_id,
                "name": tier_name,
                "memberRefs": [str(item.get("id")) for item in members],
                "fontFamily": family,
                "fontWeight": weight,
                "baseFontSizePt": base_size,
                "lineHeightPt": line_height,
                "textBoxWidthScale": width_scale,
                "align": align,
                "faceId": face_id,
                "evidence": {
                    "signals": [{"name": name, "count": count} for name, count in sorted(reasons[tier_name].items())],
                    "memberCount": len(members),
                    "stableOrder": "object-id-ascending",
                    "heightDistribution": {"min": round(min(heights), 2), "median": round(statistics.median(heights), 2), "max": round(max(heights), 2)},
                    "inkStrokeProxy": {
                        "inkBboxIouMedian": round(statistics.median(fit_ink), 6) if fit_ink else None,
                        "localSsimMedian": round(statistics.median(fit_ssim), 6) if fit_ssim else None,
                        "widthErrorMedian": round(statistics.median(width_errors), 6) if width_errors else None,
                        "targetInkDensityMedian": round(statistics.median(target_density), 6) if target_density else None,
                        "targetInkBboxRatioMedian": round(statistics.median(target_bbox_ratio), 6) if target_bbox_ratio else None,
                    },
                    "styleColors": [{"value": value, "count": count} for value, count in sorted(colors.items())],
                    "alignmentProxy": [{"value": value, "count": count} for value, count in sorted(alignments.items())],
                    "alignmentSources": [{"value": value, "count": count} for value, count in sorted(alignment_sources.items())],
                    "layoutGroupRefs": sorted(set(layout_refs)),
                    "repeatedGroupRefs": repeated_refs,
                },
            }
        )
    return tiers

def remeasure_font_repairs(slide, image, inventory):
    """Consume bounded intents on an isolated candidate, never retag old metrics."""
    objects = {o["id"]: o for o in slide["objects"] if o["type"] == "text"}
    faces = {face["faceId"]: face for face in inventory["faces"]}
    budget = {"evaluated": 0, "limit": FONT_PAGE_BUDGET}
    for tier in slide["typographyTiers"]:
        members = [objects[ref] for ref in tier["memberRefs"]]
        requests = [obj["fontRepair"] for obj in members if "fontRepair" in obj]
        if not requests:
            continue
        # The on-disk contract allows a single measured representative per
        # tier. An incomplete edit may neither relabel nor change its siblings.
        if len(requests) != len(members) or any(r != requests[0] for r in requests):
            raise ValueError("partial or conflicting shared typography repair")
        members.sort(key=lambda o: o["fontSolver"]["representativeReuse"])
        old = members[0]["fontSolver"]["selected"]
        request = requests[0]
        size, spacing = request["fontSizePt"], request["charSpacingPt"]
        if (set(request) != {"fontSizePt", "charSpacingPt"} or
                not max(6, old["fontSizePt"] * 0.8 - 0.0001) <= size <= old["fontSizePt"] * 1.14 + 0.0001 or
                not -2 <= spacing <= 8 or not -1.5001 <= spacing - old["charSpacingPt"] <= 6.0001):
            raise ValueError("font repair exceeds bounds")
        face = dict(faces[old["faceId"]])
        fixed = {"candidateFamilies": [old["selectionFamily"]], "faces": [face]}
        trial = (size, old["requestedWeight"], spacing,
                 round(old["lineHeightPt"] * size / old["fontSizePt"], 2), old["textBoxWidthScale"])
        required = {tier["name"]: {"requiredText": "".join(o["text"] for o in members)}}
        lines = []
        for obj in members:
            style = obj["style"]
            if (style["fontSizePt"] != old["fontSizePt"] or style["charSpacingPt"] != old["charSpacingPt"]
                    or style["fontFamily"] != old["family"] or style["fontWeight"] != old["weight"]):
                raise ValueError("font repair does not match prior selected style")
            line = {"id": obj["id"], "role": tier["name"].lower().replace(" ", "-"),
                    "pixelBox": obj["pixelBox"], "align": style["align"], "color": style["color"]}
            measured, box, evidence, _ = solve_text_style(
                image, obj["pixelBox"], obj["text"], line, fixed, budget, obj["id"], required, fixed_trial=trial
            )
            if evidence["selected"]["faceDigest"] != old["faceDigest"]:
                raise ValueError("selected font digest changed during repair")
            style.pop("lineSpacingPt", None)
            style.pop("valign", None)
            style.update(measured)
            # Keep the calibrated origin including any requested translation.
            # Grow the height only if needed and never shift a box to hide overflow.
            render = obj["renderBox"]
            height = max(render["h"], box["h"])
            if render["y"] + height > image.height:
                raise ValueError("font repair exceeds slide bounds")
            render["h"] = height
            obj["fontSolver"] = evidence
            obj.pop("fontRepair")
            lines.append(line)
        [updated] = apply_typography_tiers(members, lines, image.size, fixed)
        if updated["id"] != tier["id"]:
            raise ValueError("font repair cannot change the source typography tier")
        tier.update(updated)
    if any("fontRepair" in o for o in slide["objects"]):
        raise ValueError("unresolved font repair target")
