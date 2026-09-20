import hashlib
import json
from pathlib import Path
import socket
import sys
import tempfile
import unittest
from PIL import Image
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
from offline_providers import load_resources, offline_network, RapidOcrProvider
from corrections import load_corrections, correct_lines
from raster_coverage import raster_coverage

class OfflineProviderTest(unittest.TestCase):
    def test_resources_are_local_hashed_language_bound_and_attributed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);(root/'model.onnx').write_bytes(b'fixture')
            item={'id':'recognition','path':'model.onnx','sha256':hashlib.sha256(b'fixture').hexdigest(),'source':'https://example.com/model','version':'test','license':'MIT'}
            record={'version':'1.0.0','provider':'rapidocr-onnxruntime','languages':['eng'],'resources':[item]}
            manifest=root/'models.json';manifest.write_text(json.dumps(record))
            self.assertEqual(load_resources(manifest,'rapidocr-onnxruntime',['eng'])[1]['recognition'],str((root/'model.onnx').resolve()))
            with self.assertRaisesRegex(ValueError,'LANGUAGE'):load_resources(manifest,'rapidocr-onnxruntime',['chi_sim'])
            for field,value,code in [('sha256','0'*64,'DIGEST'),('path','../outside','PATH'),('license','','PROVENANCE')]:
                bad=json.loads(json.dumps(record));bad['resources'][0][field]=value;manifest.write_text(json.dumps(bad))
                with self.assertRaisesRegex(ValueError,code):load_resources(manifest,'rapidocr-onnxruntime',['eng'])

    def test_network_is_blocked_and_restored(self):
        original=socket.socket.connect
        with offline_network():
            with socket.socket() as handle:
                with self.assertRaisesRegex(RuntimeError,'OFFLINE_NETWORK'):handle.connect(('127.0.0.1',9))
        self.assertIs(socket.socket.connect,original)

    def test_rapid_result_preserves_text_and_does_not_compare_engine_scores(self):
        import numpy as np
        provider=RapidOcrProvider.__new__(RapidOcrProvider);provider.np=np;provider.resources={'languages':['eng']}
        provider.engine=lambda image:([[[[1,2],[40,2],[40,20],[1,20]],'-12.5%',.87]],None)
        result=provider.recognize(Image.new('RGB',(100,30)),'eng',11)
        self.assertEqual(result['text'],['-12.5%']);self.assertEqual(result['conf'],[87.]);self.assertEqual(result['left'],[1])

    def test_corrections_reject_stale_source_text_and_bounds(self):
        with tempfile.TemporaryDirectory() as tmp:
            source=Path(tmp)/'source.png';Image.new('RGB',(100,100)).save(source)
            entry={'sourceSha256':hashlib.sha256(source.read_bytes()).hexdigest(),'objectId':'slide-001-text-001','expectedText':'12.5','text':'-12.5%','reason':'transcribed from original','reviewer':'fixture reviewer'}
            document={'version':'1.0.0','corrections':[entry]}
            path=Path(tmp)/'corrections.json';path.write_text(json.dumps(document));document=load_corrections(path)
            lines=[{'text':'12.5','pixelBox':{'x':1,'y':1,'w':20,'h':10},'confidence':.4}]
            correct_lines(lines,source,'slide-001',(100,100),document)
            self.assertEqual(lines[0]['text'],'-12.5%');self.assertEqual(lines[0]['confidence'],.4)
            with self.assertRaisesRegex(ValueError,'STALE'):correct_lines(lines,source,'slide-001',(100,100),document)

    def test_alpha_coverage_is_separate_from_bounding_box_budget(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);image=Image.new('RGBA',(10,10),(0,0,0,0));image.putpixel((0,0),(0,0,0,255));image.save(root/'crop.png')
            report=raster_coverage([{'id':'s','objects':[{'id':'a','type':'image','asset':'crop.png','pixelBox':{'x':0,'y':0,'w':10,'h':10}}]}],root,(100,100))
            self.assertEqual(report['pages'][0]['boundingBoxUnionShare'],.01)
            self.assertEqual(report['pages'][0]['alphaUnionShare'],.0001)
