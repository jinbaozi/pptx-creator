"""Recover visible ink from dense, antialiased and mixed-background labels."""

import sys
import unittest
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from analyze_images import Box, foreground_color  # noqa: E402

SOURCES = ROOT / "tests" / "fixtures" / "visual-benchmark-matrix" / "sources"


class ForegroundTest(unittest.TestCase):
    def test_dense_infographic_crops_retain_the_observed_solid_strokes(self):
        # The glyphs occupy more pixels than the white card in these OCR crops.
        examples = {
            "en-info-01": [
                (Box(31, 105, 60, 10), "#64748B"),
                (Box(31, 129, 49, 20), "#2F80ED"),
                (Box(235, 129, 49, 20), "#16A085"),
                (Box(28, 15, 263, 37), "#FFFFFF"),
            ],
            "zh-dense-01": [
                (Box(32, 152, 49, 20), "#12355B"),
                (Box(239, 152, 49, 20), "#12355B"),
                (Box(28, 16, 197, 47), "#FFFFFF"),
            ],
            "mixed-language-01": [
                (Box(41, 111, 95, 16), "#334155"),
                (Box(516, 241, 34, 16), "#C75B39"),
            ],
        }
        for sample, observations in examples.items():
            with Image.open(SOURCES / f"{sample}.png") as source:
                image = source.convert("RGB")
            for box, expected in observations:
                with self.subTest(sample=sample, box=box):
                    self.assertEqual(foreground_color(image, box), expected)

    def test_label_crossing_a_bar_excludes_both_backgrounds(self):
        image = Image.new("RGB", (130, 32), "#FFFDF8")
        draw = ImageDraw.Draw(image)
        draw.rectangle((15, 0, 129, 31), fill="#9F482C")
        for x in range(6, 120, 8):
            draw.rectangle((x, 6, x + 1, 25), fill="#2C2A29")
        self.assertEqual(foreground_color(image, Box(6, 6, 115, 20)), "#2C2A29")

    def test_ignore_a_single_extreme_outlier_and_light_antialiasing(self):
        image = Image.new("RGB", (108, 28), "white")
        draw = ImageDraw.Draw(image)
        draw.rectangle((15, 6, 92, 22), fill="#BCCCE2")
        draw.rectangle((15, 9, 92, 10), fill="#5067A5")
        draw.point((16, 7), fill="black")
        self.assertEqual(foreground_color(image, Box(8, 3, 90, 21)), "#5067A5")


if __name__ == "__main__":
    unittest.main()
