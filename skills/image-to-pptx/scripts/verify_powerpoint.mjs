#!/usr/bin/env node
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {verifyOfficeEvidence} from './lib/office-evidence.mjs';
import {validateOutput} from './validate_output.mjs';
const run=promisify(execFile),script=fileURLToPath(new URL('./measure_visual.py',import.meta.url));

export async function verifyPowerPoint(packageRoot,evidenceDir,outputDir){
 const root=resolve(packageRoot),output=resolve(outputDir);
 const validation=await validateOutput(root);
 const target=await verifyOfficeEvidence(validation.pptx,resolve(evidenceDir));
 await mkdir(output,{recursive:false});
 let visual=null;
 if(target.passed){
  const python=process.env.IMAGE_TO_PPTX_PYTHON||'python3';
  const visualPath=join(output,'visual-report.json');
  try{
   await run(python,[script,join(root,'analysis.json'),resolve(evidenceDir),'--package-root',root,'--diff-dir',join(output,'diff'),'--output',visualPath],{timeout:180000,maxBuffer:4*1024*1024});
  }catch(error){
   // The measurement CLI may exit nonzero for an honest quality failure.
   if(!Number.isInteger(error.code))throw error;
  }
  visual=JSON.parse(await readFile(visualPath,'utf8'));
 }
 const bytes=await readFile(validation.pptx);
 const report={version:'1.0.0',kind:'powerpoint-target-verification',pptxSha256:createHash('sha256').update(bytes).digest('hex'),
  sourceDeliveryStatus:validation.deliveryStatus,targetEvidence:target,visual,
  targetVisualPassed:target.passed&&visual?.status==='passed',editValidation:target.editValidation??{status:'not-performed'},
  releaseAccepted:false,releaseNote:'Independent target evidence does not replace original QA or the actual edit/save/reopen test.'};
 await writeFile(join(output,'powerpoint-report.json'),JSON.stringify(report,null,2)+'\n');return report;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 const [root,evidence,output]=process.argv.slice(2);if(!root||!evidence||!output)throw new Error('usage: verify_powerpoint.mjs package-root powerpoint-export new-report-directory');
 const report=await verifyPowerPoint(root,evidence,output);console.log(JSON.stringify({targetVisualPassed:report.targetVisualPassed,output}));if(!report.targetVisualPassed)process.exitCode=1;
}
