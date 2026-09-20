"""Source-bound review edits, applied before ownership, font fitting and QA."""
from pathlib import Path
import hashlib
import json
import math
import re

def load_corrections(path):
    data=json.loads(Path(path).read_text(encoding='utf-8'))
    if set(data)!={'version','corrections'} or data.get('version')!='1.0.0' or not isinstance(data.get('corrections'),list): raise ValueError('E_CORRECTION_SCHEMA')
    seen=set()
    for entry in data['corrections']:
        allowed={'sourceSha256','objectId','expectedText','reason','reviewer','text','pixelBox','fontFamily','readingOrder'}
        if set(entry)-allowed or not {'sourceSha256','objectId','expectedText','reason','reviewer'}.issubset(entry): raise ValueError('E_CORRECTION_SCHEMA')
        if any(not isinstance(entry[key],str) or not entry[key].strip() for key in ('objectId','reason','reviewer')): raise ValueError('E_CORRECTION_PROVENANCE')
        if not isinstance(entry['sourceSha256'],str) or not re.fullmatch(r'[a-f0-9]{64}',entry['sourceSha256']) or not isinstance(entry['expectedText'],str): raise ValueError('E_CORRECTION_SCHEMA')
        if 'fontFamily' in entry and (not isinstance(entry['fontFamily'],str) or not entry['fontFamily'].strip()): raise ValueError('E_CORRECTION_FONT')
        if not set(entry).intersection({'text','pixelBox','fontFamily','readingOrder'}): raise ValueError('E_CORRECTION_EMPTY')
        identity=(entry['sourceSha256'],entry['objectId'])
        if identity in seen: raise ValueError('E_CORRECTION_DUPLICATE')
        seen.add(identity)
    return data

def correct_lines(lines, source, slide_id, image_size, document):
    digest=hashlib.sha256(Path(source).read_bytes()).hexdigest()
    changes=[entry for entry in document['corrections'] if entry['sourceSha256']==digest]
    targets={f'{slide_id}-text-{index:03d}':line for index,line in enumerate(lines,1)}
    applied=[]
    for entry in changes:
        if entry['objectId'] not in targets:raise ValueError('E_CORRECTION_TARGET')
        line=targets[entry['objectId']]
        if line['text']!=entry['expectedText']:raise ValueError('E_CORRECTION_STALE_TEXT')
        if 'text' in entry:
            if not isinstance(entry['text'],str) or not entry['text'].strip():raise ValueError('E_CORRECTION_TEXT')
            line['text']=entry['text']
        if 'pixelBox' in entry:
            box=entry['pixelBox'];w,h=image_size
            if not isinstance(box,dict) or set(box)!=set('xywh') or any(isinstance(v,bool) or not isinstance(v,(float,int)) or not math.isfinite(v) for v in box.values()):raise ValueError('E_CORRECTION_BOX')
            if min(box['x'],box['y'])<0 or min(box['w'],box['h'])<=0 or box['x']+box['w']>w or box['y']+box['h']>h:raise ValueError('E_CORRECTION_BOUNDS')
            line['pixelBox']={key:round(value) for key,value in box.items()}
            if min(line['pixelBox']['w'],line['pixelBox']['h'])<1:raise ValueError('E_CORRECTION_BOX: subpixel region')
        if 'readingOrder' in entry:
            if isinstance(entry['readingOrder'],bool) or not isinstance(entry['readingOrder'],int) or entry['readingOrder']<1:raise ValueError('E_CORRECTION_ORDER')
            line['readingOrder']=entry['readingOrder']
        # Keep raw engine confidence intact. A correction is separately
        # evidenced and does not manufacture OCR confidence.
        applied.append(entry)
    return applied
