import {it,expect} from 'vitest';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import JSZip from 'jszip';
import {parseBoundedPath} from '../scripts/lib/svg-path.mjs';
import {auditSourceContent} from '../scripts/lib/source-content-audit.mjs';
import {verifyOfficeEvidence} from '../scripts/lib/office-evidence.mjs';
const hash=b=>createHash('sha256').update(b).digest('hex');
it('path parsing rejects arcs and excessive paths, retains relative Bezier controls',()=>{
 expect(parseBoundedPath('M0 0 c10 20 30 40 50 60 q10 20 30 40 z')[1].points).toEqual([{x:10,y:20},{x:30,y:40},{x:50,y:60}]);
 expect(parseBoundedPath('M0 0 A10 20 0 0 1 20 30')).toBeNull();
 expect(parseBoundedPath('M0 0 C1 2 3')).toBeNull();
});
it('source audit catches omitted text independently of the manifest',async()=>{
 const root=await mkdtemp(join(tmpdir(),'source-audit-'));try{
 const zip=new JSZip();zip.file('ppt/slides/slide1.xml','<p:spTree><p:sp><p:nvSpPr><p:cNvPr id="1" name="t"/></p:nvSpPr><p:txBody><a:p><a:r><a:t>12.5%</a:t></a:r></a:p></p:txBody></p:sp></p:spTree>');
 const pptxPath=join(root,'test.pptx');await writeFile(pptxPath,await zip.generateAsync({type:'nodebuffer'}));
 const manifest={slides:[{id:'s',elements:[]}]};
 const measurements={sourceContent:[{slideIndex:0,ownerId:'t',text:'12.5%'},{slideIndex:0,ownerId:'missing',text:'Important conclusion'}]};
 const report=await auditSourceContent({measurements,manifest,pptxPath});expect(report.passed).toBe(false);expect(report.slides[0].nativeCharacters).toBe(5);expect(report.slides[0].trace[1].status).toBe('unrestored');
 }finally{await rm(root,{recursive:true,force:true});}
});
it('PowerPoint evidence requires matching PPTX, PNG, fonts and size',async()=>{
 const root=await mkdtemp(join(tmpdir(),'office-evidence-'));try{
  const zip=new JSZip();zip.file('ppt/slides/slide1.xml','<p:sld/>');zip.file('ppt/presentation.xml','<p:presentation><p:sldSz cx="914400" cy="914400"/></p:presentation>');
  const pptx=await zip.generateAsync({type:'nodebuffer'}),pptxPath=join(root,'test.pptx');await writeFile(pptxPath,pptx);
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6L9sAAAAASUVORK5CYII=','base64');await writeFile(join(root,'slide-001.png'),png);
  const record={version:'1.0.0',target:'powerpoint',pptxSha256:hash(pptx),applicationVersion:'fixture-only',exportMethod:'test',exportedAt:'2026-09-20',fonts:[{name:'fixture',sha256:'a'.repeat(64)}],slideSizeEmu:{width:914400,height:914400},exportSize:{width:1,height:1},pages:[{index:1,path:'slide-001.png',sha256:hash(png),width:1,height:1}]};
  await writeFile(join(root,'office-evidence.json'),JSON.stringify(record));expect((await verifyOfficeEvidence(pptxPath,root)).passed).toBe(true);
  record.pptxSha256='0'.repeat(64);await writeFile(join(root,'office-evidence.json'),JSON.stringify(record));expect((await verifyOfficeEvidence(pptxPath,root)).passed).toBe(false);
 }finally{await rm(root,{recursive:true,force:true});}
});
it('source audit accepts text-free slides but blocks duplicate text and missing notes',async()=>{
 const root=await mkdtemp(join(tmpdir(),'source-audit-'));try{
 const xml=text=>`<p:spTree><p:sp><p:nvSpPr><p:cNvPr id="1" name="t"/></p:nvSpPr><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree>`;
 const zip=new JSZip(),pptxPath=join(root,'test.pptx'),manifest={slides:[{id:'s',elements:[]}]};
 zip.file('ppt/slides/slide1.xml',xml(''));
 await writeFile(pptxPath,await zip.generateAsync({type:'nodebuffer'}));
 expect((await auditSourceContent({measurements:{sourceContent:[]},manifest,pptxPath})).passed).toBe(true);
 const missing=await auditSourceContent({measurements:{sourceContent:[],sourceObjects:[{slideIndex:0,id:'lost-table',kind:'table'}]},manifest,pptxPath});
 expect(missing.passed).toBe(false);expect(missing.slides[0].objectTrace[0].status).toBe('missing');
 zip.file('ppt/slides/slide1.xml',xml('重复重复'));await writeFile(pptxPath,await zip.generateAsync({type:'nodebuffer'}));
 const measurements={sourceContent:[{slideIndex:0,ownerId:'t',text:'重复'}]};
 const report=await auditSourceContent({measurements,manifest,pptxPath});
 expect(report.passed).toBe(false);expect(report.slides[0].duplicateOutput).toHaveLength(1);
 zip.file('ppt/slides/slide1.xml',xml('重复'));await writeFile(pptxPath,await zip.generateAsync({type:'nodebuffer'}));
 measurements.sourceNotes=[{slideIndex:0,text:'不得丢失的备注'}];
 expect((await auditSourceContent({measurements,manifest,pptxPath})).slides[0].notes.status).toBe('missing');
 }finally{await rm(root,{recursive:true,force:true});}
});
