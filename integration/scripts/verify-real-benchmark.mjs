#!/usr/bin/env node
// Verification tooling only; no runtime dependency from any Skill.
import {readFile,writeFile,lstat,realpath} from 'node:fs/promises';
import {resolve,dirname,join,isAbsolute,relative} from 'node:path';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
export function characterErrors(expected, actual) {
 const a=Array.from(expected.normalize('NFC')), b=Array.from(actual.normalize('NFC'));
 let previous=Array.from({length:b.length+1},(_,i)=>i);
 for(let i=1;i<=a.length;i++) {const row=[i];for(let j=1;j<=b.length;j++)row[j]=Math.min(row[j-1]+1,previous[j]+1,previous[j-1]+Number(a[i-1]!==b[j-1]));previous=row;}
 return {errors:previous[b.length],characters:a.length};
}
const p95=values=>values.length?[...values].sort((a,b)=>a-b)[Math.ceil(values.length*.95)-1]:null;
export async function verifyRealBenchmark(manifestPath,resultsPath=null,blindPath=null){
 const root=dirname(resolve(manifestPath)),manifest=JSON.parse(await readFile(manifestPath,'utf8')),findings=[],samples=manifest.samples??[];
 if(manifest.version!=='1.0.0')throw new Error('unsupported real corpus version');
 const seen=new Set(),decks=new Map(),truth=new Map(),sourceDigests=new Set();
 const realRoot=await realpath(root);
 for(const sample of samples){
  if(typeof sample.id!=='string'||!sample.id)findings.push('sample ID required');
  if(seen.has(sample.id))findings.push(`duplicate sample ${sample.id}`);seen.add(sample.id);
  if(sourceDigests.has(sample.source?.sha256))findings.push(`duplicate source page ${sample.id}`);sourceDigests.add(sample.source?.sha256);
  if(!sample.deckId||!['tuning','heldout'].includes(sample.split))findings.push(`invalid split ${sample.id}`);
  if(decks.has(sample.deckId)&&decks.get(sample.deckId)!==sample.split)findings.push(`deck leakage ${sample.deckId}`);decks.set(sample.deckId,sample.split);
  if(sample.synthetic!==false||!sample.rights?.basis||!sample.rights?.source||!sample.transcription?.reviewer) findings.push(`missing real-source/rights/transcription evidence ${sample.id}`);
  for(const ref of [sample.source,sample.transcription]){
   if(!ref?.path||isAbsolute(ref.path)||ref.path.split(/[\\/]/).includes('..')){findings.push(`unsafe path ${sample.id}`);continue;}
   try{
    const path=join(root,ref.path), resolved=await realpath(path);
    if((await lstat(path)).isSymbolicLink()||relative(realRoot,resolved).split(/[\\/]/).includes('..'))throw new Error('symlink/path escape');
    const bytes=await readFile(path);if(hash(bytes)!==ref.sha256)throw new Error('digest mismatch');
    if(ref===sample.transcription){const record=JSON.parse(bytes);if(record.version!=='1.0.0'||typeof record.text!=='string'||!record.text||record.reviewer!==ref.reviewer)throw new Error('invalid human transcription');truth.set(sample.id,record.text);}
   }
   catch(error){findings.push(`${sample.id}: ${error.message}`);}
  }
 }
 const heldout=samples.filter(sample=>sample.split==='heldout');
 if(samples.length<60)findings.push(`requires at least 60 authorized real pages; have ${samples.length}`);
 if(heldout.length<Math.ceil(samples.length/3))findings.push('requires at least one-third heldout pages grouped by deck');
 const categories=new Set(samples.flatMap(sample=>sample.categories??[]));
 for(const category of ['dense-chinese','bilingual','photography','complex-chart','borderless-table','low-resolution','special-font'])if(!categories.has(category))findings.push(`missing category ${category}`);
 let provider={status:'not-evaluated',defaultChangeAllowed:false};
 if(resultsPath){
  const results=JSON.parse(await readFile(resultsPath,'utf8'));
  const entries=heldout.map(sample=>results.samples?.find(result=>result.id===sample.id));
  const complete=entries.length>0&&entries.every(result=>result&&result.sourceSha256===samples.find(sample=>sample.id===result.id)?.source.sha256&&truth.has(result.id)&&typeof result.baselineText==='string'&&typeof result.candidateText==='string'&&[result.baselineMs,result.candidateMs].every(value=>Number.isFinite(value)&&value>0)&&typeof result.baselineCriticalCorrect==='boolean'&&typeof result.candidateCriticalCorrect==='boolean');
  if(!complete)findings.push('heldout results missing, unbound or nonnumeric');
  else{
   const chinese=entries.filter(item=>/\p{Script=Han}/u.test(truth.get(item.id)));
   const measured=chinese.map(item=>({id:item.id,baseline:characterErrors(truth.get(item.id),item.baselineText),candidate:characterErrors(truth.get(item.id),item.candidateText)}));
   const baseline=measured.reduce((sum,item)=>sum+item.baseline.errors,0),candidate=measured.reduce((sum,item)=>sum+item.candidate.errors,0);
   const characters=measured.reduce((sum,item)=>sum+item.baseline.characters,0);
   const reduction=baseline>0?1-candidate/baseline:null;
   const timeRatio=p95(entries.map(item=>item.candidateMs))/p95(entries.map(item=>item.baselineMs));
   const regressions=entries.filter(item=>item.baselineCriticalCorrect===true&&item.candidateCriticalCorrect!==true).length;
   const failures=entries.filter(item=>item.candidatePassed!==true).length;
   provider={status:'evaluated',sampleCount:entries.length,chineseSampleCount:chinese.length,transcriptionCharacters:characters,baselineCer:characters?baseline/characters:null,candidateCer:characters?candidate/characters:null,relativeCerReduction:reduction,p95RuntimeRatio:timeRatio,criticalRegressions:regressions,failureCount:failures,failureRate:entries.length?failures/entries.length:null,referenceCpu:results.referenceCpu??null,defaultChangeAllowed:findings.length===0&&!!results.referenceCpu&&!!results.baselineIdentity&&!!results.candidateIdentity&&chinese.length>0&&reduction>=.2&&timeRatio<=2&&regressions===0};
  }
 }
 let design={status:'not-evaluated',accepted:false};
 if(blindPath){
  const blind=JSON.parse(await readFile(blindPath,'utf8'));const pairs=blind.pairs??[];
  const valid=[],blindRoot=await realpath(dirname(resolve(blindPath)));
  for(const pair of pairs){
   const shape=pair.id&&['A','B'].includes(pair.newVersion)&&pair.votes?.length>=3&&new Set(pair.votes.map(v=>v.reviewer)).size===pair.votes.length&&pair.votes.every(v=>v.reviewer&&['A','B','tie'].includes(v.preference));
   if(!shape)continue;
   try{
    for(const prefix of ['content','a','b']){
     const file=pair[`${prefix}Path`],expected=pair[`${prefix}Sha256`];
     if(typeof file!=='string'||isAbsolute(file)||file.split(/[\\/]/).includes('..')||!/^[a-f0-9]{64}$/.test(expected??''))throw new Error('unbound review artifact');
     const target=await realpath(join(blindRoot,file));
     if(relative(blindRoot,target).split(/[\\/]/).includes('..')||hash(await readFile(target))!==expected)throw new Error('review artifact hash/path mismatch');
    }
    valid.push(pair);
   }catch{ /* Invalid/unavailable evidence cannot count toward acceptance. */ }
  }
  const wins=valid.filter(pair=>pair.votes.filter(v=>v.preference===pair.newVersion).length>pair.votes.length/2).length;
  design={status:'evaluated',pairs:valid.length,newVersionMajorityWins:wins,preferenceRate:valid.length?wins/valid.length:null,accepted:new Set(valid.map(pair=>pair.id)).size===valid.length&&new Set(valid.map(pair=>pair.contentSha256)).size===valid.length&&valid.length>=20&&valid.length===pairs.length&&wins/valid.length>=.7};
 }
 return {version:'1.0.0',kind:'real-benchmark-acceptance',corpusStatus:findings.length?'incomplete':'validated',realPageCount:samples.length,heldoutPageCount:heldout.length,findings,provider,design,passed:findings.length===0&&provider.defaultChangeAllowed&&design.accepted};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 const [manifest,output,results,blind]=process.argv.slice(2);if(!manifest||!output)throw new Error('usage: verify-real-benchmark.mjs corpus.json report.json [ocr-results.json] [blind-review.json]');
 const report=await verifyRealBenchmark(manifest,results,blind);await writeFile(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));if(!report.passed)process.exitCode=1;
}
