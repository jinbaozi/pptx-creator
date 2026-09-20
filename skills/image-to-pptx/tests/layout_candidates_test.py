import sys
import unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
from layout_candidates import TableTopology, normalize_layout_results

class LayoutCandidatesTest(unittest.TestCase):
    def test_merged_table_preserves_topology_and_independent_ocr_ownership(self):
        page={'result':{'res':{'table_res_list':[{'pred_html':'<table><tr><th colspan="2">总计</th></tr><tr><td>收入</td><td>-12.5%</td></tr></table>',
          'cell_box_list':[[0,0,100,20],[0,20,50,40],[50,20,100,40]]}]}}}
        lines=[{'text':'总计','pixelBox':{'x':10,'y':2,'w':30,'h':10}}, {'text':'收入','pixelBox':{'x':4,'y':22,'w':30,'h':10}}, {'text':'-12.5%','pixelBox':{'x':52,'y':22,'w':44,'h':10}}]
        result=normalize_layout_results([page],'slide-001',lines,(100,100))
        table=result['componentCandidates'][0]
        self.assertEqual((table['rows'],table['columns']),(2,2))
        self.assertEqual(table['data']['cells'][0]['colspan'],2)
        self.assertEqual(len(table['memberIds']),3)
        self.assertTrue(all(cell['textAgreement'] for cell in table['data']['cells']))
        self.assertFalse(table['nativeEligible'])
        self.assertEqual(table['factStatus'],'inferred')
    def test_invalid_bounds_and_ambiguous_ownership_are_rejected(self):
        with self.assertRaisesRegex(ValueError,'BOUNDS'):
            normalize_layout_results([{'result':{'parsing_res_list':[{'block_bbox':[0,0,200,20]}]}}],'s',[],(100,100))
        page={'result':{'table_res_list':[{'pred_html':'<tr><td>A</td><td>B</td></tr>','cell_box_list':[[0,0,50,20],[0,0,50,20]]}]}}
        with self.assertRaisesRegex(ValueError,'ownership'):
            normalize_layout_results([page],'s',[{'text':'A','pixelBox':{'x':1,'y':1,'w':10,'h':10}}],(100,100))
    def test_invalid_span_is_rejected(self):
        parser=TableTopology()
        with self.assertRaisesRegex(ValueError,'span'):parser.feed('<tr><td rowspan="0">X</td></tr>')
