import sys
import unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
from compare_ocr import compare_lines, critical_tokens

class OcrComparisonTest(unittest.TestCase):
    def test_critical_numbers_disagree_even_when_both_engine_confidences_are_high(self):
        a={'text':'营收 -12.5%','confidence':.99,'pixelBox':{'x':0,'y':0,'w':100,'h':20}}
        b={**a,'text':'营收 12.5%','confidence':.98}
        report=compare_lines([a],[b])
        self.assertEqual(report['status'],'conflicts-require-review')
        self.assertFalse(report['regions'][0]['criticalTokensAgree'])
        self.assertEqual(report['regions'][0]['primaryConfidence'],.99)
    def test_agreement_is_not_ground_truth_and_omitted_regions_remain_visible(self):
        a={'text':'合计 20万元','confidence':.8,'pixelBox':{'x':0,'y':0,'w':100,'h':20}}
        report=compare_lines([a],[a])
        self.assertEqual(report['status'],'engines-consistent')
        self.assertEqual(report['textCorrectness'],'not-independently-verified')
        extra={**a,'pixelBox':{'x':0,'y':30,'w':100,'h':20}}
        self.assertEqual(compare_lines([a],[a,extra])['unmatchedSecondaryLines'],[2])
        self.assertEqual(critical_tokens('2026-09-20，−1.2亿元'),['2026-09-20','−1.2亿元'])
