import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
SPEC = importlib.util.spec_from_file_location("rebuild_reconstruction_plan", ROOT / "scripts" / "rebuild_reconstruction_plan.py")
REBUILD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(REBUILD)


class RebuildPlanPathTest(unittest.TestCase):
    def test_report_path_is_validated_before_any_write(self):
        with tempfile.TemporaryDirectory(prefix="image-rebuild-path-") as temporary:
            root = Path(temporary) / "package"
            root.mkdir()
            analysis = root / "analysis.json"
            analysis.write_text("{}\n", encoding="utf-8")
            outside = Path(temporary) / "escape.json"
            with self.assertRaises(REBUILD.ReconstructionPlanError) as context:
                REBUILD.rebuild(analysis, Path("../escape.json"), root)
            self.assertEqual(context.exception.code, "E_RECONSTRUCTION_PLAN")
            self.assertFalse(outside.exists())



class FontRebuildTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from PIL import Image, ImageDraw
        from font_solver import apply_typography_tiers, discover_font_inventory, solve_text_style

        cls.inventory = discover_font_inventory(["Actual text"])
        cls.image = Image.new("RGB", (640, 360), "white")
        box = {"x": 50, "y": 120, "w": 120, "h": 18}
        line = {"id": "text-1", "role": "body", "text": "Actual text", "pixelBox": box}
        ImageDraw.Draw(cls.image).text((50, 120), line["text"], fill="black")
        style, render, solver, _ = solve_text_style(
            cls.image, box, line["text"], line, cls.inventory, object_id=line["id"]
        )
        obj = {**line, "type": "text", "style": style, "renderBox": render, "fontSolver": solver}
        tiers = apply_typography_tiers([obj], [line], cls.image.size, cls.inventory)
        cls.slide = {"objects": [obj], "typographyTiers": tiers}

    def test_font_intent_remeasures_selected_layout_and_retains_translation(self):
        from copy import deepcopy
        candidate = deepcopy(self.slide)
        obj = candidate["objects"][0]
        before = obj["fontSolver"]["selected"]
        obj["renderBox"]["x"] += 3
        requested = round(before["fontSizePt"] * 1.013, 4)
        obj["fontRepair"] = {"fontSizePt": requested, "charSpacingPt": 0.15}
        REBUILD.remeasure_font_repairs(candidate, self.image, self.inventory)
        self.assertNotIn("fontRepair", obj)
        self.assertEqual(obj["fontSolver"]["evaluatedCandidates"], 1)
        self.assertEqual(obj["fontSolver"]["evaluatedSizes"], [requested])
        self.assertEqual(obj["fontSolver"]["selected"]["faceDigest"], before["faceDigest"])
        self.assertEqual(obj["fontSolver"]["selected"]["fontSizePt"], requested)
        self.assertEqual(obj["style"]["fontSizePt"], requested)
        self.assertEqual(obj["fontSolver"]["layout"]["lineHeightPt"], obj["style"]["lineHeightPt"])
        self.assertEqual(candidate["typographyTiers"][0]["baseFontSizePt"], requested)
        self.assertEqual(obj["renderBox"]["x"], self.slide["objects"][0]["renderBox"]["x"] + 3)

    def test_repair_rejects_stale_lineage_and_out_of_bounds_intents(self):
        from copy import deepcopy
        for kind in ("stale", "size", "spacing", "partial"):
            with self.subTest(kind=kind):
                candidate = deepcopy(self.slide)
                obj = candidate["objects"][0]
                size = obj["style"]["fontSizePt"]
                if kind == "partial":
                    candidate["objects"].append({**obj, "id": "text-2"})
                    candidate["typographyTiers"][0]["memberRefs"].append("text-2")
                if kind == "stale":
                    obj["fontSolver"]["selected"]["faceDigest"] = "0" * 64
                obj["fontRepair"] = {"fontSizePt": size * (2 if kind == "size" else 1),
                                     "charSpacingPt": -8 if kind == "spacing" else 0}
                with self.assertRaises(ValueError):
                    REBUILD.remeasure_font_repairs(candidate, self.image, self.inventory)

    def test_repair_requires_verified_local_source(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "source").write_bytes(b"changed")
            with self.assertRaises(REBUILD.ReconstructionPlanError):
                REBUILD._verified_file(root, "source", "0" * 64)


if __name__ == "__main__":
    unittest.main()
