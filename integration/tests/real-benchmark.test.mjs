import {it,expect} from 'vitest';
import {mkdtemp,writeFile,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {verifyRealBenchmark,characterErrors} from '../scripts/verify-real-benchmark.mjs';
const digest=value=>createHash('sha256').update(value).digest('hex');
it('CER counts Unicode characters and preserves critical punctuation',()=>{
 expect(characterErrors('中文-12.5%','中文12.5%')).toEqual({errors:1,characters:8});
 expect(characterErrors('𠮷野','吉野')).toEqual({errors:1,characters:2});
});
it('empirical promotion rejects missing evidence and split leakage',async()=>{
 const root=await mkdtemp(join(tmpdir(),'real-benchmark-test-'));
 try{
  // Deliberately fake fixture bytes exercise the verifier; no real corpus is supplied.
  const image=Buffer.from('TEST FIXTURE ONLY'),truth=JSON.stringify({version:'1.0.0',text:'中文-12.5%',reviewer:'fixture'});
  await writeFile(join(root,'source.png'),image);await writeFile(join(root,'truth.json'),truth);
  const categories=['dense-chinese','bilingual','photography','complex-chart','borderless-table','low-resolution','special-font'];
  const samples=Array.from({length:60},(_,i)=>({id:`s${i}`,deckId:`d${i}`,split:i<20?'heldout':'tuning',synthetic:false,rights:{basis:'unit-test-fixture',source:'local-test'},categories,
   source:{path:'source.png',sha256:digest(image)},transcription:{path:'truth.json',sha256:digest(truth),reviewer:'fixture'}}));
  const path=join(root,'corpus.json');await writeFile(path,JSON.stringify({version:'1.0.0',samples}));
  expect((await verifyRealBenchmark(path)).provider.defaultChangeAllowed).toBe(false);
  samples[20].deckId='d0';await writeFile(path,JSON.stringify({version:'1.0.0',samples}));
  expect((await verifyRealBenchmark(path)).findings).toContain('deck leakage d0');
  samples[20].deckId='d20';samples[0].source.path='escape/source.png';
  await symlink(tmpdir(),join(root,'escape'));await writeFile(path,JSON.stringify({version:'1.0.0',samples}));
  expect((await verifyRealBenchmark(path)).passed).toBe(false);
 }finally{await rm(root,{recursive:true,force:true});}
});
it('recomputes CER and enforces the exact blind preference and CPU boundaries',async()=>{
 const root=await mkdtemp(join(tmpdir(),'benchmark-boundary-fixture-'));
 try{
  const samples=[],results=[],pairs=[];
  const categories=['dense-chinese','bilingual','photography','complex-chart','borderless-table','low-resolution','special-font'];
  for(let i=0;i<60;i++){
   // Synthetic test bytes only, never a deliverable real-page corpus.
   const source=`TEST ONLY ${i}`,text=`中文${i} -12.5%`,truth=JSON.stringify({version:'1.0.0',text,reviewer:'fixture'});
   await writeFile(join(root,`s${i}.png`),source);await writeFile(join(root,`s${i}.json`),truth);
   samples.push({id:`s${i}`,deckId:`d${i}`,split:i<20?'heldout':'tuning',synthetic:false,rights:{basis:'test-only',source:'fixture'},categories,source:{path:`s${i}.png`,sha256:digest(source)},transcription:{path:`s${i}.json`,sha256:digest(truth),reviewer:'fixture'}});
   if(i<20){
    results.push({id:`s${i}`,sourceSha256:digest(source),baselineText:text.replace('文','丈'),candidateText:text,baselineMs:100,candidateMs:200,baselineCriticalCorrect:true,candidateCriticalCorrect:true,candidatePassed:true});
    await writeFile(join(root,`b${i}.png`),`B TEST ONLY ${i}`);
    pairs.push({id:`p${i}`,contentPath:`s${i}.json`,contentSha256:digest(truth),aPath:`s${i}.png`,aSha256:digest(source),bPath:`b${i}.png`,bSha256:digest(`B TEST ONLY ${i}`),newVersion:'A',votes:[{reviewer:'one',preference:i<14?'A':'B'},{reviewer:'two',preference:i<14?'A':'B'},{reviewer:'three',preference:'B'}]});
   }
  }
  const corpus=join(root,'corpus.json'),ocr=join(root,'ocr.json'),blind=join(root,'blind.json');
  await writeFile(corpus,JSON.stringify({version:'1.0.0',samples}));
  const resultRecord={referenceCpu:'test-only',baselineIdentity:'baseline-fixture',candidateIdentity:'candidate-fixture',samples:results};
  await writeFile(ocr,JSON.stringify(resultRecord));await writeFile(blind,JSON.stringify({pairs}));
  const accepted=await verifyRealBenchmark(corpus,ocr,blind);expect(accepted.passed).toBe(true);expect(accepted.provider.relativeCerReduction).toBe(1);expect(accepted.design.preferenceRate).toBe(.7);
  results.forEach(item=>item.candidateMs=201);await writeFile(ocr,JSON.stringify(resultRecord));
  expect((await verifyRealBenchmark(corpus,ocr,blind)).provider.defaultChangeAllowed).toBe(false);
  await writeFile(join(root,'b0.png'),'TAMPERED');
  expect((await verifyRealBenchmark(corpus,ocr,blind)).design.accepted).toBe(false);
 }finally{await rm(root,{recursive:true,force:true});}
});
