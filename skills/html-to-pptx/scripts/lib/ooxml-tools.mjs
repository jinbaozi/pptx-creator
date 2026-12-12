import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findPython } from './python-utils.mjs';
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import JSZip from "jszip";

// Keep the original archive intact until every requested transformation and
// the final ZIP directory have been written successfully.
export async function rewriteSlides(bytes, outputPath, transforms) {
  const zip = await JSZip.loadAsync(bytes);
  for (const [index, transform] of transforms) {
    const path = `ppt/slides/slide${index + 1}.xml`;
    const part = zip.file(path);
    if (!part) throw new Error(`missing slide XML: ${path}`);
    zip.file(path, transform(await part.async("string")));
  }
  const temporary = `${outputPath}.${randomUUID()}.tmp`;
  try {
    // Store each entry size in its local header. LibreOffice rejects data descriptors.
    await pipeline(zip.generateNodeStream({ streamFiles: false }), createWriteStream(temporary, { flags: "wx" }));
    await rename(temporary, outputPath);
  } finally {
    await rm(temporary, { force: true });
  }
}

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
