#!/usr/bin/env python3
"""Prepare the pinned bundled RapidOCR resources from an already installed wheel.

This explicit provisioning command never installs packages or downloads files.
"""
import argparse
import hashlib
from importlib import util
from importlib.metadata import version
import json
from pathlib import Path


def prepare(output):
    if output.exists():raise ValueError('Output directory must not exist')
    if version('rapidocr-onnxruntime')!='1.4.4':raise ValueError('rapidocr-onnxruntime==1.4.4 is required')
    profile=json.loads((Path(__file__).resolve().parents[1]/'references'/'rapidocr-1.4.4-models.json').read_text())
    package=Path(util.find_spec('rapidocr_onnxruntime').origin).parent
    resources={}
    for entry in profile['resources']:
        if entry['id']=='dictionary':continue
        content=(package/'models'/entry['path']).read_bytes()
        if hashlib.sha256(content).hexdigest()!=entry['sha256']:raise ValueError(f"E_MODEL_DIGEST: installed {entry['id']} differs from pinned profile")
        resources[entry['path']]=content
    import onnxruntime as ort
    ort.disable_telemetry_events()
    options=ort.SessionOptions();options.intra_op_num_threads=1;options.inter_op_num_threads=1
    recognition=next(entry for entry in profile['resources'] if entry['id']=='recognition')
    session=ort.InferenceSession(resources[recognition['path']],sess_options=options,providers=['CPUExecutionProvider'])
    dictionary='\n'.join(session.get_modelmeta().custom_metadata_map['character'].splitlines())+'\n'
    entry=next(entry for entry in profile['resources'] if entry['id']=='dictionary')
    if hashlib.sha256(dictionary.encode()).hexdigest()!=entry['sha256']:raise ValueError('E_MODEL_DICTIONARY: embedded dictionary differs from pinned profile')
    resources[entry['path']]=dictionary.encode()
    output.mkdir(parents=True,exist_ok=False)
    for name,content in resources.items():(output/name).write_bytes(content)
    (output/'models.json').write_text(json.dumps(profile,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    return output/'models.json'


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('output',type=Path)
    print(prepare(parser.parse_args().output))
