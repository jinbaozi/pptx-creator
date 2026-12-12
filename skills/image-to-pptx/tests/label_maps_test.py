"""Pixel precision and traversal invariants for the shared label map."""

import sys
import unittest
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import analyze_images as analyze
import layer_recovery as layers


class LabelMapTest(unittest.TestCase):
    def test_seed_radius_is_inclusive_but_not_transitive(self):
        # Adjacent colors can be two radii apart while both belong to the seed.
        image = Image.new("RGB", (5, 1))
        image.putdata([(20, 0, 0), (10, 0, 0), (30, 0, 0), (40, 0, 0), (50, 0, 0)])
        parts = layers.connected_components(image, tolerance=10, connectivity=4, min_area=1)
        self.assertEqual([c["area"] for c in parts], [3, 2])
        self.assertEqual([c["meanColor"][0] for c in parts], [20, 45])

    def test_later_adjacent_region_cannot_claim_earlier_seed(self):
        image = Image.new("RGB", (2, 2))
        image.putdata([(10, 0, 0), (22, 0, 0), (20, 0, 0), (21, 0, 0)])
        parts = layers.connected_components(image, tolerance=10, connectivity=8, min_area=1)
        self.assertEqual([c["meanColor"][0] for c in parts], [15, 21.5])
        self.assertEqual(parts[0]["contour"], [[0, 0], [0, 1]])

    def test_strip_boundary_and_rgb_distance_threshold(self):
        image = Image.new("RGB", (31, 132), "white")
        draw = ImageDraw.Draw(image)
        draw.rectangle((3, 122, 24, 127), fill=(0, 0, 0))
        draw.rectangle((3, 128, 24, 131), fill=(6, 8, 0))
        shapes, _ = analyze.exact_color_components(image, (255, 255, 255), 10)
        self.assertEqual([s["pixelBox"] for s in shapes], [{"x": 3, "y": 122, "w": 22, "h": 10}])
        mask = analyze._background_mask(image, (0, 0, 0), 10)
        self.assertEqual(mask.histogram()[255], 220)
        self.assertEqual(analyze._background_mask(image, (0, 0, 0), 9).histogram()[255], 132)

    def test_modal_tie_uses_depth_first_order(self):
        # Depth-first visits the lower row before the second pixel in the top row.
        rgb = np.array([[[1, 0, 0], [2, 0, 0], [2, 0, 0]],
                        [[3, 0, 0], [3, 0, 0], [4, 0, 0]]], dtype=np.uint8)
        self.assertEqual(layers.representative_color(rgb, np.ones((2, 3), bool)), (3, 0, 0))

    def test_nested_residual_masks_and_holes(self):
        mask = Image.new("L", (9, 9))
        draw = ImageDraw.Draw(mask)
        draw.rectangle((1, 1, 7, 7), outline=128)
        draw.point((3, 3), 255)
        draw.point((4, 4), 128)
        draw.point((5, 5), 127)
        regions, union = analyze._residual_components(Image.new("RGB", mask.size), mask, (0, 0, 0), 2)
        self.assertEqual([r["_mask"].histogram()[255] for r in regions], [24, 2])
        self.assertEqual(union.histogram()[255], 26)
        self.assertEqual(layers.find_mask_holes(mask)[0]["area"], 23)

    def test_grid_includes_runs_at_image_edges(self):
        image = Image.new("RGB", (83, 87), "white")
        ImageDraw.Draw(image).rectangle((0, 0, 82, 86), outline="black")
        self.assertEqual(analyze._pixel_grid_positions(image, (255, 255, 255)),
                         ([0, 86], [0, 82], (0, 0, 84, 88)))
