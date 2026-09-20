"""Validate model geometry and map it into the existing component-candidate IR.

OCR model text is retained for review. It never replaces the independent OCR
stream merely because the layout model has a higher raw confidence.
"""
import math
from html.parser import HTMLParser

class TableTopology(HTMLParser):
    def __init__(self):
        super().__init__();self.row=-1;self.column=0;self.used=set();self.cells=[];self.current=None
    def handle_starttag(self,tag,attrs):
        if tag=='tr': self.row+=1;self.column=0
        if tag not in ('td','th'):return
        if self.row<0:raise ValueError('E_LAYOUT_TABLE: cell outside row')
        attrs=dict(attrs);rowspan=int(attrs.get('rowspan','1'));colspan=int(attrs.get('colspan','1'))
        if not 1<=rowspan<=100 or not 1<=colspan<=100:raise ValueError('E_LAYOUT_TABLE: invalid span')
        while (self.row,self.column) in self.used:self.column+=1
        self.current={'row':self.row,'column':self.column,'rowspan':rowspan,'colspan':colspan,'text':''}
        for row in range(self.row,self.row+rowspan):
            for column in range(self.column,self.column+colspan):
                if (row,column) in self.used:raise ValueError('E_LAYOUT_TABLE: overlapping cells')
                self.used.add((row,column))
        self.cells.append(self.current);self.column+=colspan
    def handle_data(self,value):
        if self.current is not None:self.current['text']+=value
    def handle_endtag(self,tag):
        if tag in ('td','th'):self.current=None

def box(raw,size):
    if not isinstance(raw,(list,tuple)) or len(raw)!=4 or any(not isinstance(v,(int,float)) or not math.isfinite(v) for v in raw):raise ValueError('E_LAYOUT_BOX')
    x,y,right,bottom=raw
    if min(x,y)<0 or right<=x or bottom<=y or right>size[0] or bottom>size[1]:raise ValueError('E_LAYOUT_BOUNDS')
    result={'x':round(x),'y':round(y),'w':round(right-x),'h':round(bottom-y)}
    if min(result['w'],result['h'])<1:raise ValueError('E_LAYOUT_BOX: subpixel region')
    return result

def inside(inner,outer):
    return inner['x']>=outer['x']-2 and inner['y']>=outer['y']-2 and inner['x']+inner['w']<=outer['x']+outer['w']+2 and inner['y']+inner['h']<=outer['y']+outer['h']+2

def normalize_layout_results(results,slide_id,lines,size):
    candidates=[];regions=[];tables=[]
    for page in results:
        result=page.get('result',{});result=result.get('res',result)
        for index,block in enumerate(result.get('parsing_res_list',[])):
            bounds=box(block['block_bbox'],size)
            regions.append({'id':f'{slide_id}-model-region-{len(regions)+1:03d}','pixelBox':bounds,'role':block.get('block_label','unknown'),'readingOrder':index+1,'textCandidate':block.get('block_content',''),'status':'candidate-unapproved'})
        for table in result.get('table_res_list',[]):
            topology=TableTopology();topology.feed(table.get('pred_html',''))
            boxes=table.get('cell_box_list',[])
            if not topology.cells or len(boxes)!=len(topology.cells):raise ValueError('E_LAYOUT_TABLE: cell topology/geometry count mismatch')
            for cell,coordinates in zip(topology.cells,boxes):
                if len(coordinates)==8:coordinates=[min(coordinates[0::2]),min(coordinates[1::2]),max(coordinates[0::2]),max(coordinates[1::2])]
                cell['pixelBox']=box(coordinates,size)
                cell['ocrObjectIds']=[f'{slide_id}-text-{i:03d}' for i,line in enumerate(lines,1) if inside(line['pixelBox'],cell['pixelBox'])]
                cell['independentOcrText']=' '.join(line['text'] for line in lines if inside(line['pixelBox'],cell['pixelBox']))
                cell['textAgreement']=''.join(cell['text'].split())==''.join(cell['independentOcrText'].split())
            member_ids=[ref for cell in topology.cells for ref in cell['ocrObjectIds']]
            if len(member_ids)!=len(set(member_ids)):raise ValueError('E_LAYOUT_TABLE: ambiguous text ownership')
            x=min(cell['pixelBox']['x'] for cell in topology.cells);y=min(cell['pixelBox']['y'] for cell in topology.cells)
            right=max(cell['pixelBox']['x']+cell['pixelBox']['w'] for cell in topology.cells);bottom=max(cell['pixelBox']['y']+cell['pixelBox']['h'] for cell in topology.cells)
            item={'id':f'{slide_id}-model-table-{len(tables)+1:03d}','type':'table','objectType':'table','pixelBox':{'x':x,'y':y,'w':right-x,'h':bottom-y},'memberIds':member_ids,'rows':max(cell['row']+cell['rowspan'] for cell in topology.cells),'columns':max(cell['column']+cell['colspan'] for cell in topology.cells),'closedGrid':False,'cellAssignment':'validated-model-geometry-and-independent-ocr','data':{'cells':topology.cells},'dataStatus':'not-recovered','nativeEligible':False,'renderedAs':'observed-member-objects','confidence':0.0,'factStatus':'inferred','provenance':'local-PP-StructureV3-candidate; not approved as source truth'}
            candidates.append(item);tables.append(item)
    return {'version':'1.0.0','regions':regions,'tables':tables,'componentCandidates':candidates}
