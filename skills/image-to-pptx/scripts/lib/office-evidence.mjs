import { readFile, lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import JSZip from 'jszip';
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
export async function verifyOfficeEvidence(pptxPath,directory,target='powerpoint') {
 try {
  if(!pptxPath) throw new Error('PPTX input is required to bind target evidence');
  const record=JSON.parse((await readFile(join(directory,'office-evidence.json'),'utf8')).replace(/^\uFEFF/,''));
  const bytes=await readFile(pptxPath);
  if(record.version!=='1.0.0'||record.target!==target||record.pptxSha256!==digest(bytes))throw new Error('target or PPTX digest mismatch');
  if(!record.applicationVersion||!record.exportMethod||!record.exportedAt||!Array.isArray(record.fonts)||!record.fonts.length)throw new Error('application/export/font provenance missing');
  if(record.fonts.some(font=>!font.name||!/^[a-f0-9]{64}$/.test(font.sha256??'')))throw new Error('font digest missing');
  const zip=await JSZip.loadAsync(bytes);
  const slideCount=Object.keys(zip.files).filter(name=>/^ppt\/slides\/slide\d+\.xml$/.test(name)).length;
  if(slideCount<1)throw new Error('PPTX has no slides');
  if(!Array.isArray(record.pages)||record.pages.length!==slideCount)throw new Error('page count mismatch');
  const listed=[];
  for(const [index,page] of record.pages.entries()){
   if(page.index!==index+1||!/^slide-\d+\.png$/.test(page.path)||listed.includes(page.path))throw new Error('unsafe/duplicate page identity');
   listed.push(page.path);const path=join(directory,page.path);if((await lstat(path)).isSymbolicLink())throw new Error('page symlink');
   const png=await readFile(path);if(png.length<24||!png.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw new Error('invalid PNG');
   if(digest(png)!==page.sha256||png.readUInt32BE(16)!==page.width||png.readUInt32BE(20)!==page.height)throw new Error('PNG hash/dimensions mismatch');
   if(page.width!==record.exportSize.width||page.height!==record.exportSize.height)throw new Error('inconsistent export size');
  }
  const actual=(await readdir(directory)).filter(name=>/\.png$/i.test(name)).sort();
  if(JSON.stringify(actual)!==JSON.stringify([...listed].sort()))throw new Error('unbound PNG pages');
  const presentation=await zip.file('ppt/presentation.xml').async('string');
  const size=presentation.match(/<p:sldSz\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"/);
  if(!size||Number(size[1])!==record.slideSizeEmu?.width||Number(size[2])!==record.slideSizeEmu?.height)throw new Error('slide size mismatch');
  return {status:'verified',passed:true,record,editValidation:record.editValidation??{status:'not-performed'}};
 }catch(error){return {status:'unverified',passed:false,reason:error.message};}
}
