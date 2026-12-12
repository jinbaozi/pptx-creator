import json
import sys
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from font_solver import (  # noqa: E402
    apply_typography_tiers,
    build_tier_requirements,
    classify_text_tier,
    discover_font_inventory,
    font_candidate_score,
    serializable_inventory,
    solve_text_style,
    infer_alignment,
    _render_font_mask,
)
import font_solver  # noqa: E402


class FontSolverTest(unittest.TestCase):
    def test_trial_reuses_only_identical_reference_ink_and_face(self):
        compare = font_solver._trial_metrics
        compare.cache_clear()
        self.addCleanup(compare.cache_clear)
        args = ("font.ttf", 0, 18, "M", 0, 22, 28, (2, 2))
        mask = Image.new("L", (2, 2), 255)
        pixels = mask.tobytes()
        with patch.object(font_solver, "_render_font_mask", return_value=(mask, {})) as render:
            first = compare("a", *args, pixels)
            self.assertEqual(first, compare("a", *args, pixels))
            self.assertEqual(render.call_count, 1)
            compare("b", *args, pixels)
            compare("a", *args, bytes([0, 255, 255, 255]))
            self.assertEqual(render.call_count, 3)

    def test_digest_cache_invalidates_on_same_size_file_replacement(self):
        from os import utime
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as folder:
            font = Path(folder) / "same-name.ttf"
            font.write_bytes(b"old")
            mtime = font.stat().st_mtime_ns
            before = font_solver._digest(font)
            updated = font.with_suffix(".replacement")
            updated.write_bytes(b"new")
            utime(updated, ns=(mtime, mtime))
            updated.replace(font)
            self.assertNotEqual(font_solver._digest(font), before)
            with self.assertRaisesRegex(RuntimeError, "recorded digest"):
                font_solver._ensure_face_truth({}, {"pathEvidence": str(font), "pathDigest": before})

    def test_inventory_is_offline_stable_and_capped(self):
        first = serializable_inventory(discover_font_inventory(["Title 42 汉"]))
        second = serializable_inventory(discover_font_inventory(["Title 42 汉"]))
        self.assertEqual(
            json.dumps(first, ensure_ascii=False, sort_keys=True),
            json.dumps(second, ensure_ascii=False, sort_keys=True),
        )
        self.assertTrue(first["offline"])
        self.assertLessEqual(len(first["candidateFamilies"]), 6)
        self.assertEqual(first["runtime"]["fontTools"]["status"], "available")
        self.assertGreater(first["requiredGlyphCount"], 0)
        self.assertTrue(any(face["missingGlyphCount"] >= 0 for face in first["faces"]))

    def test_reviewed_family_enters_the_bounded_local_inventory(self):
        baseline=discover_font_inventory(["Title 42"])
        family=baseline["candidateFamilies"][-1]
        reviewed=discover_font_inventory(["Title 42"],preferred_families=[family])
        self.assertEqual(reviewed["candidateFamilies"][0],family)
        self.assertLessEqual(len(reviewed["candidateFamilies"]),6)
        with self.assertRaisesRegex(RuntimeError,"not installed"):
            discover_font_inventory(["Title 42"],preferred_families=["NONEXISTENT_REVIEWED_TEST_FONT_123"])

    def test_solver_budget_and_real_font_metrics(self):
        inventory = discover_font_inventory()
        image = Image.new("RGB", (320, 100), "white")
        draw = ImageDraw.Draw(image)
        draw.text((20, 20), "Title 42", fill="black")
        style, render_box, evidence, tier = solve_text_style(
            image,
            {"x": 10, "y": 10, "w": 240, "h": 50},
            "Title 42",
            {"pixelBox": {"x": 10, "y": 10, "w": 240, "h": 50}, "regionRole": "title"},
            inventory,
            page_budget={"evaluated": 0, "limit": 180},
        )
        self.assertIn(evidence["selected"]["selectionFamily"], inventory["candidateFamilies"])
        self.assertGreater(render_box["w"], 0)
        self.assertEqual(tier, "Display Title")
        self.assertLessEqual(evidence["candidateCaps"]["families"], 6)
        self.assertLessEqual(evidence["candidateCaps"]["sizes"], 5)
        self.assertLessEqual(evidence["candidateCaps"]["weights"], 3)
        self.assertLessEqual(evidence["candidateCaps"]["spacing"], 3)
        self.assertLessEqual(evidence["candidateCaps"]["lineHeight"], font_solver.FONT_LINE_HEIGHT_CAP)
        self.assertLessEqual(evidence["candidateCaps"]["boxWidth"], font_solver.FONT_WIDTH_CAP)
        self.assertLessEqual(evidence["candidateCaps"]["layoutTuples"], font_solver.FONT_LAYOUT_TUPLE_CAP)
        self.assertLessEqual(evidence["budget"]["pageEvaluated"], 180)
        self.assertIn("localSsim", evidence["selected"]["metrics"])
        self.assertGreaterEqual(len(evidence["evaluatedFamilies"]), min(2, len(inventory["candidateFamilies"])))
        self.assertTrue(evidence["evaluatedFaceIds"])
        self.assertGreater(len(evidence["evaluatedSizes"]), 1)
        self.assertGreaterEqual(len(evidence["evaluatedRequestedWeights"]), 3)
        self.assertGreaterEqual(len(evidence["evaluatedSpacings"]), 3)
        self.assertEqual(evidence["deferredReason"], "tier-budget-cap")
        self.assertEqual(evidence["dpi"], 96)
        self.assertAlmostEqual(evidence["ptToPx"], 96 / 72)
        self.assertEqual(evidence["selected"]["weight"], evidence["selected"]["actualWeightClass"])
        selected_face = next(face for face in inventory["faces"] if face["faceId"] == evidence["selected"]["faceId"])
        self.assertEqual(evidence["selected"]["faceDigest"], selected_face["pathDigest"])
        _, render_metrics = _render_font_mask(selected_face["pathEvidence"], 12, "A", 0)
        self.assertEqual(render_metrics["fontSizePx"], 16)
        self.assertIn("targetInkDensity", evidence["targetMetrics"])
        self.assertEqual(evidence["targetMetrics"]["provenance"], "current-line-observation")
        self.assertEqual(evidence["selected"]["metrics"]["provenance"], "line-measurement")
        self.assertEqual(evidence["layout"]["provenance"], "selected-font-layout")
        self.assertEqual(evidence["layout"]["renderedLineCount"], len(evidence["layout"]["lineBreaks"]))
        self.assertEqual(evidence["layout"]["lineHeightPt"], evidence["selected"]["lineHeightPt"])
        self.assertIn("alignmentSource", evidence)
        limited_state = {"evaluated": 174, "limit": 180}
        _, _, limited_evidence, _ = solve_text_style(
            image,
            {"x": 10, "y": 10, "w": 240, "h": 50},
            "Title 42",
            {"pixelBox": {"x": 10, "y": 10, "w": 240, "h": 50}, "regionRole": "title"},
            inventory,
            page_budget=limited_state,
        )
        self.assertEqual(limited_evidence["deferredReason"], "page-budget-cap")

    def test_tiers_fallback_and_score_direction(self):
        self.assertEqual(classify_text_tier({"pixelBox": {"x": 0, "y": 0, "w": 40, "h": 12}}, 720)[0], "Body")
        self.assertGreater(
            font_candidate_score({"inkBboxIou": 0.9, "localSsim": 0.9, "widthError": 0.1, "heightError": 0.1, "baselineError": 0.1, "lineCountConsistency": 1, "ocrContentConsistency": 1}),
            font_candidate_score({"inkBboxIou": 0.2, "localSsim": 0.2, "widthError": 0.8, "heightError": 0.8, "baselineError": 0.8, "lineCountConsistency": 0, "ocrContentConsistency": 0}),
        )
        objects = [{
            "id": "text-001", "type": "text", "style": {"fontFamily": "A", "fontSizePt": 20, "fontWeight": 700, "charSpacingPt": 0, "lineHeightPt": 24, "textBoxWidthScale": 1, "align": "left"},
            "fontSolver": {"version": "font-fit-v1", "tier": "Display Title", "representativeReuse": False, "alignmentSource": "explicit", "selected": {"family": "A", "selectionFamily": "A", "actualFamily": "A", "faceId": "face-a", "faceDigest": "a" * 64, "fontSizePt": 20, "requestedWeight": 700, "weight": 700, "actualWeightClass": 700, "charSpacingPt": 0, "lineHeightPt": 24, "textBoxWidthScale": 1, "metrics": {"inkBboxIou": 0.8, "localSsim": 0.8, "widthError": 0.1, "provenance": "line-measurement"}, "metricProvenance": "line-measurement"}},
        }]
        tiers = apply_typography_tiers(objects, [{"id": "text-001", "pixelBox": {"x": 0, "y": 0, "w": 100, "h": 60}, "role": "title"}], (1280, 720))
        self.assertEqual(tiers[0]["name"], "Display Title")
        self.assertEqual(objects[0]["typographyTierRef"], tiers[0]["id"])

    def test_dense_page_reuses_one_representative_per_tier(self):
        inventory = discover_font_inventory()
        image = Image.new("RGB", (1280, 720), "white")
        lines = []
        roles = ("title", "section-title", "card-title", "body", "caption", "footer", "badge")
        for index in range(35):
            role = roles[index % len(roles)]
            lines.append({
                "id": f"text-{index:03d}",
                "text": f"Item {index}",
                "role": role,
                "disposition": "editable-text",
                "pixelBox": {"x": 20 + (index % 5) * 220, "y": 20 + (index // 5) * 80, "w": 180, "h": 30},
            })
        requirements = build_tier_requirements(lines, image.height)
        state = {"evaluated": 0, "limit": 180}
        fake_metrics = {"width": 32.0, "height": 18.0, "baseline": 18.0, "lineCount": 1.0, "bboxX": 0.0, "bboxY": 0.0}
        measured = {}
        with patch.object(font_solver, "_render_font_mask", return_value=(Image.new("L", (32, 18), 255), fake_metrics)):
            for line in lines:
                _, _, evidence, tier = solve_text_style(
                    image, line["pixelBox"], line["text"], line, inventory,
                    page_budget=state, object_id=line["id"], tier_requirements=requirements,
                )
                measured.setdefault(tier, []).append(evidence)
        self.assertLessEqual(state["evaluated"], font_solver.FONT_PAGE_BUDGET)
        self.assertEqual(set(measured), set(font_solver.TIER_ORDER))
        for evidence_list in measured.values():
            self.assertEqual(sum(not item["representativeReuse"] for item in evidence_list), 1)
            expected_candidates = min(
                font_solver.FONT_TIER_REPRESENTATIVE_BUDGET,
                len(inventory["candidateFamilies"]) * evidence_list[0]["candidateCaps"]["layoutTuples"],
            )
            self.assertLessEqual(sum(item["evaluatedCandidates"] for item in evidence_list), expected_candidates)
            self.assertGreater(sum(item["evaluatedCandidates"] for item in evidence_list), 0)
            self.assertEqual(sum(item["representativeReuse"] for item in evidence_list), len(evidence_list) - 1)

    def test_apply_tiers_rejects_member_truth_mutation_and_infers_alignment(self):
        base = {
            "id": "text-001", "type": "text", "pixelBox": {"x": 0, "y": 0, "w": 100, "h": 60},
            "style": {"fontFamily": "A", "fontSizePt": 20, "fontWeight": 700, "charSpacingPt": 0, "lineHeightPt": 24, "textBoxWidthScale": 1, "align": "center"},
            "fontSolver": {"tier": "Display Title", "representativeReuse": False, "selected": {
                "family": "A", "selectionFamily": "A", "actualFamily": "A", "faceId": "face-a", "faceDigest": "a" * 64,
                "fontSizePt": 20, "requestedWeight": 700, "weight": 700, "actualWeightClass": 700, "charSpacingPt": 0,
                "lineHeightPt": 24, "textBoxWidthScale": 1,
                "metrics": {"inkBboxIou": 0.8, "localSsim": 0.8, "widthError": 0.1, "provenance": "line-measurement"},
            }},
        }
        second = deepcopy(base)
        second["id"] = "text-002"
        second["fontSolver"]["representativeReuse"] = True
        second["fontSolver"]["selected"]["faceId"] = "face-b"
        with self.assertRaises(RuntimeError):
            apply_typography_tiers([base, second], [
                {"id": "text-001", "role": "title", "pixelBox": base["pixelBox"]},
                {"id": "text-002", "role": "title", "pixelBox": second["pixelBox"]},
            ], (1280, 720))
        self.assertEqual(infer_alignment({"role": "title"}, {"x": 440, "y": 10, "w": 400, "h": 40}, 1280)[0], "center")
        self.assertEqual(infer_alignment({"role": "label"}, {"x": 1120, "y": 10, "w": 120, "h": 20}, 1280)[0], "right")

    def test_wrap_metrics_are_deterministic_for_narrow_box(self):
        inventory = discover_font_inventory(["A narrow English sentence"])
        face = inventory["faces"][0]
        first_mask, first_metrics = _render_font_mask(face["pathEvidence"], 12, "A narrow English sentence", 0, 14, 70)
        second_mask, second_metrics = _render_font_mask(face["pathEvidence"], 12, "A narrow English sentence", 0, 14, 70)
        self.assertEqual(first_metrics["renderedLineCount"], second_metrics["renderedLineCount"])
        self.assertEqual(first_metrics["lineBreaks"], second_metrics["lineBreaks"])
        self.assertGreater(first_metrics["renderedLineCount"], 1)
        self.assertEqual(first_metrics["renderedLineCount"], len(first_metrics["lineBreaks"]))
        self.assertEqual(first_mask.size, second_mask.size)

    def test_representative_reuse_is_zero_cost_at_page_limit(self):
        inventory = discover_font_inventory(["One line"])
        image = Image.new("RGB", (400, 120), "white")
        state = {"evaluated": 0, "limit": font_solver.FONT_PAGE_BUDGET}
        line = {"id": "body-001", "text": "One line", "role": "body", "pixelBox": {"x": 10, "y": 10, "w": 220, "h": 36}}
        requirements = build_tier_requirements([line], image.height)
        _, _, measured, tier = solve_text_style(image, line["pixelBox"], line["text"], line, inventory, page_budget=state, object_id=line["id"], tier_requirements=requirements)
        state["evaluated"] = state["limit"]
        line2 = {**line, "id": "body-002", "text": "Another very long reuse line that wraps repeatedly", "pixelBox": {"x": 20, "y": 60, "w": 70, "h": 24}}
        with patch.object(font_solver, "_render_font_mask", side_effect=AssertionError("reuse must not render")):
            style, render_box, reused, reused_tier = solve_text_style(image, line2["pixelBox"], line2["text"], line2, inventory, page_budget=state, object_id=line2["id"], tier_requirements=requirements)
        self.assertEqual(reused_tier, tier)
        self.assertTrue(reused["representativeReuse"])
        self.assertEqual(reused["evaluatedCandidates"], 0)
        self.assertEqual(state["evaluated"], state["limit"])
        self.assertEqual(reused["representativeObjectId"], line["id"])
        for key in ("evaluatedFamilies", "evaluatedFaceIds", "evaluatedSizes", "evaluatedRequestedWeights", "evaluatedSpacings", "evaluatedLineHeights", "evaluatedTextBoxWidthScales"):
            self.assertEqual(reused[key], [])
        for style_key, selected_key in (("fontFamily", "family"), ("fontSizePt", "fontSizePt"), ("fontWeight", "weight"), ("charSpacingPt", "charSpacingPt"), ("lineHeightPt", "lineHeightPt"), ("textBoxWidthScale", "textBoxWidthScale")):
            self.assertEqual(style[style_key], measured["selected"][selected_key])
        self.assertEqual(reused["selected"]["family"], measured["selected"]["family"])
        self.assertEqual(reused["selected"]["fontSizePt"], measured["selected"]["fontSizePt"])
        self.assertEqual(reused["targetMetrics"]["provenance"], "current-line-observation")
        self.assertEqual(style["textBoxWidthPx"], reused["layout"]["textBoxWidthPx"])
        self.assertGreater(reused["layout"]["renderedLineCount"], 1)
        self.assertEqual(reused["layout"]["renderedLineCount"], len(reused["layout"]["lineBreaks"]))
        self.assertGreater(render_box["h"], line2["pixelBox"]["h"])
        self.assertGreater(render_box["w"], 0)

    def test_distinct_title_and_caption_keep_separate_glyph_requirements(self):
        lines = [{"text": text, "regionRole": "title", "disposition": "editable-text", "pixelBox": {"h": height}}
                 for text, height in [("Headline", 26), ("Subtitle", 13), ("Detail", 12)]]
        requirements = build_tier_requirements(lines, 360)
        self.assertEqual(requirements["Display Title"]["texts"], ["Headline"])
        self.assertEqual(requirements["Caption"]["texts"], ["Subtitle", "Detail"])
        self.assertEqual([line["regionRole"] for line in lines], ["title"] * 3)

    def test_low_confidence_local_crop_is_not_a_tier_glyph_requirement(self):
        lines = [
            {"id": "keep", "text": "editable", "role": "body", "disposition": "editable-text", "pixelBox": {"x": 0, "y": 0, "w": 80, "h": 20}},
            {"id": "drop", "text": "uncertain", "role": "body", "disposition": "local-crop", "pixelBox": {"x": 0, "y": 30, "w": 80, "h": 20}},
        ]
        requirements = build_tier_requirements(lines, 720)
        self.assertEqual(requirements["Body"]["texts"], ["editable"])
        self.assertNotIn("uncertain", requirements["Body"]["requiredText"])

    def test_selection_alias_can_render_with_actual_family_truth(self):
        inventory = discover_font_inventory(["Alias text"])
        aliased = deepcopy(inventory)
        alias = "Selection Alias"
        aliased["candidateFamilies"] = [alias]
        for face in aliased["faces"]:
            face["selectionFamily"] = alias
            face["actualFamily"] = face["family"]
        image = Image.new("RGB", (320, 100), "white")
        line = {"id": "alias-001", "text": "Alias text", "role": "body", "pixelBox": {"x": 10, "y": 10, "w": 220, "h": 40}}
        style, _, evidence, _ = solve_text_style(image, line["pixelBox"], line["text"], line, aliased, page_budget={"evaluated": 0, "limit": font_solver.FONT_PAGE_BUDGET}, object_id=line["id"], tier_requirements=build_tier_requirements([line], image.height))
        self.assertEqual(style["fontFamily"], evidence["selected"]["actualFamily"])
        self.assertNotIn(style["fontFamily"], aliased["candidateFamilies"])
        self.assertEqual(evidence["selected"]["selectionFamily"], alias)
        self.assertNotEqual(evidence["selected"]["actualFamily"], alias)


class MeasuredAnchorTest(unittest.TestCase):
    def test_expansion_preserves_each_observed_anchor(self):
        image = Image.new("RGB", (1280, 720))
        box = {"x": 104, "y": 344, "w": 394, "h": 27}
        measured = {"width": 552, "height": 45}
        for alignment, ratio in [("left", 0), ("center", 0.5), ("right", 1)]:
            actual = font_solver._render_box_from_metrics(image, box, measured, alignment)
            self.assertEqual(actual["x"] + ratio * actual["w"], box["x"] + ratio * box["w"])
            self.assertGreaterEqual(actual["x"], 0)
            self.assertLessEqual(actual["x"] + actual["w"], image.width)
        self.assertEqual(font_solver._render_box_from_metrics(image, box, measured)["w"], 556)

    def test_metric_and_uppercase_footer_do_not_reuse_body_or_caption(self):
        line = {"role": "body", "text": "83% REPEAT ORDERS", "pixelBox": {"y": 180}}
        self.assertNotEqual(classify_text_tier(line, 720)[0], "Body")
        line.update(role="caption", text="Q2 REVIEW", pixelBox={"y": 620})
        self.assertEqual(classify_text_tier(line, 720)[0], "Footnote")


    def test_caption_and_short_labels_do_not_inherit_display_size(self):
        subtitle = {"role": "title", "text": "Operating costs fell after the second review.",
                    "pixelBox": {"w": 484, "h": 18}}
        self.assertEqual(classify_text_tier(subtitle, 720)[0], "Body")
        label = {"role": "label", "text": "Q3"}
        heading = {**label, "text": "YEAR TOTAL"}
        self.assertNotEqual(classify_text_tier(label, 720)[0], classify_text_tier(heading, 720)[0])

    def test_dense_ink_and_chart_edges_use_source_colours(self):
        image = Image.new("RGB", (60, 32), "white")
        draw = ImageDraw.Draw(image)
        box = {"x": 5, "y": 8, "w": 40, "h": 16}
        draw.rectangle((5, 8, 44, 23), outline="black", width=2)
        mask = font_solver._target_mask(image, box)
        self.assertEqual(mask.getpixel((0, 0)), 255)
        self.assertEqual(mask.getpixel((3, 3)), 0)
        draw.rectangle((0, 0, 30, 31), fill="#BB7722")
        draw.rectangle((17, 12, 21, 19), fill="black")
        mask = font_solver._target_mask(image, box, "#000000")
        self.assertEqual(mask.getpixel((13, 6)), 255)
        self.assertEqual(mask.getpixel((22, 6)), 0)
        self.assertEqual(mask.getpixel((32, 6)), 0)


class CollectionFaceTest(unittest.TestCase):
    def test_collection_faces_have_distinct_identities_and_matching_renderer_indices(self):
        from tempfile import TemporaryDirectory
        from fontTools.ttLib import TTFont, TTCollection
        from PIL import ImageFont
        candidate = next((path for path, index, *_ in font_solver._font_files()[0] if path.suffix.lower() == '.ttf' and index == 0), None)
        self.assertIsNotNone(candidate)
        with TemporaryDirectory() as directory:
            collection = TTCollection()
            collection.fonts = [TTFont(candidate), TTFont(candidate)]
            for index, font in enumerate(collection.fonts):
                for name in font['name'].names:
                    if name.nameID in (1, 16): name.string = f'Audit Face {index}'.encode(name.getEncoding())
                font['name'].setName(f'Audit-Face-{index}', 6, 3, 1, 0x409)
                for name in font['name'].names:
                    if name.nameID == 6: name.string = f'Audit-Face-{index}'.encode(name.getEncoding())
                font['OS/2'].usWeightClass = 400 + index * 300
            path = Path(directory) / 'two-faces.ttc'; collection.save(path)
            first, _ = font_solver._face_record(path, face_index=0)
            second, _ = font_solver._face_record(path, face_index=1)
            self.assertNotEqual(first['faceId'], second['faceId'])
            self.assertEqual(first['pathDigest'], second['pathDigest'])
            self.assertEqual(second['family'], 'Audit Face 1')
            self.assertEqual(second['os2WeightClass'], 700)
            self.assertEqual(first['postscriptName'], 'Audit-Face-0')
            for _ in range(2):
                face, _ = font_solver._ensure_face_truth({}, second)
                self.assertEqual(face['postscriptName'], 'Audit-Face-1')
            with patch.object(ImageFont, 'truetype', wraps=ImageFont.truetype) as loader:
                font_solver._render_font_mask(str(path), 20, 'AV 42', 0, face_index=1)
                self.assertEqual(loader.call_args.kwargs['index'], 1)


if __name__ == "__main__":
    unittest.main()
