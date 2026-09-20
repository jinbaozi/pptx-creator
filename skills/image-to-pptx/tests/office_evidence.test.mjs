import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {verifyOfficeEvidence} from '../scripts/lib/office-evidence.mjs';

test('missing or stale target-software evidence stays unverified',async()=>{
 const root=await mkdtemp(join(tmpdir(),'image-office-evidence-'));
 try{
  const file=join(root,'candidate.pptx');await writeFile(file,'fixture');
  assert.equal((await verifyOfficeEvidence(file,root)).status,'unverified');
  await writeFile(join(root,'office-evidence.json'),JSON.stringify({version:'1.0.0',target:'powerpoint',pptxSha256:'0'.repeat(64)}));
  const report=await verifyOfficeEvidence(file,root);assert.equal(report.passed,false);assert.match(report.reason,/digest/);
 }finally{await rm(root,{recursive:true,force:true});}
});
