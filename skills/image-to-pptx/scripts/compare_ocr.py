#!/usr/bin/env python3
"""Compare source OCR engines offline; agreement is not transcription truth."""
import argparse
import hashlib
import json
from pathlib import Path
import re
from PIL import Image
from analyze_images import ocr_lines, TesseractProvider, validate_ocr_runtime
from offline_providers import RapidOcrProvider, offline_network


def critical_tokens(text):
    return re.findall(r'[−–-]?\d+(?:[.,:/-]\d+)*(?:[%％]|亿元|万元|元|年|月|日|人|个|万|亿)?', text)


def compare_lines(primary, secondary):
    matches=[];assigned=set();ambiguous=set()
    for index,line in enumerate(primary):
        box=line['pixelBox'];candidates=[]
        for other_index,other in enumerate(secondary):
            b=other['pixelBox'];cx=b['x']+b['w']/2;cy=b['y']+b['h']/2
            if box['x']-2<=cx<=box['x']+box['w']+2 and box['y']-2<=cy<=box['y']+box['h']+2:
                candidates.append((other_index,other))
        candidates.sort(key=lambda item:(item[1]['pixelBox']['y'],item[1]['pixelBox']['x'],item[0]))
        text=' '.join(item['text'] for _,item in candidates)
        conflict=' '.join(text.split())!=' '.join(line['text'].split())
        ambiguous.update(number+1 for number,_ in candidates if number in assigned)
        assigned.update(number for number,_ in candidates)
        matches.append({'primaryLine':index+1,'pixelBox':box,'primaryText':line['text'],'secondaryText':text,
            'primaryConfidence':line['confidence'],'secondaryConfidences':[item['confidence'] for _,item in candidates],
            'textAgreement':not conflict,'criticalTokensAgree':critical_tokens(line['text'])==critical_tokens(text),
            'secondaryLines':[number+1 for number,_ in candidates]})
    unmatched=[index+1 for index in range(len(secondary)) if index not in assigned]
    return {'regions':matches,'unmatchedSecondaryLines':unmatched,'ambiguousSecondaryLines':sorted(ambiguous),
        'status':'conflicts-require-review' if unmatched or ambiguous or any(not item['textAgreement'] for item in matches) else 'engines-consistent',
        'textCorrectness':'not-independently-verified','confidenceComparison':'not-calibrated-not-averaged',
        'readingOrder':'not-inferred-from-text-agreement'}


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source',type=Path);parser.add_argument('--model-manifest',type=Path,required=True)
    parser.add_argument('--langs',default='chi_sim+eng');parser.add_argument('--output',type=Path,required=True)
    args=parser.parse_args()
    if args.output.exists():raise ValueError('Output evidence already exists')
    validate_ocr_runtime(args.langs)
    rapid=RapidOcrProvider(args.model_manifest,args.langs.split('+'))
    with Image.open(args.source) as source:image=source.convert('RGB')
    with offline_network():
        _,first=ocr_lines(image,args.langs,0.7,provider=rapid)
        _,second=ocr_lines(image,args.langs,0.7,provider=TesseractProvider())
    report={'version':'1.0.0','kind':'independent-source-ocr-comparison','sourceSha256':hashlib.sha256(args.source.read_bytes()).hexdigest(),
        'primaryProvider':rapid.name,'secondaryProvider':'tesseract','runtimeVersions':rapid.runtime_versions,
        'modelResources':rapid.resources,**compare_lines(first,second)}
    args.output.parent.mkdir(parents=True,exist_ok=True)
    args.output.write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    print(json.dumps({'status':report['status'],'regions':len(report['regions']),'output':str(args.output)},ensure_ascii=False))


if __name__=='__main__':main()
