import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findPython } from './python-utils.mjs';
const script=fileURLToPath(new URL('../ooxml-tools.py',import.meta.url));
export async function runOoxmlTool(operation,pptxPath,payload){
 const python=await findPython();
 return new Promise((resolve,reject)=>{
  const child=execFile(python,[...(python==='py'?['-3']:[]),script,operation,pptxPath],{timeout:60000,maxBuffer:8*1024*1024},(error,stdout)=>{
   if(error)return reject(error);try{resolve(JSON.parse(stdout));}catch(error){reject(error);}
  });
  child.stdin.on('error',()=>{});child.stdin.end(JSON.stringify(payload));
 });
}
