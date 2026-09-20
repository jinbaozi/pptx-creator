import JSZip from 'jszip';
import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { createHash } from 'node:crypto';
import { isNativeChartElement } from './chart-renderer.mjs';
import { parsePptxObjectTree } from './pptx-object-tree.mjs';
const canonical = value => String(value ?? '').replace(/\s+/gu,'');

/** Independent browser text inventory -> emitted OOXML. Consume every match
 * once, so splitting paragraphs or repeating a text object cannot inflate it. */
export async function auditSourceContent({measurements, manifest, pptxPath}) {
  const zip=await JSZip.loadAsync(await readFile(pptxPath));
  const slides=[];
  for(const [index,slide] of manifest.slides.entries()) {
    const xml=await zip.file(`ppt/slides/slide${index+1}.xml`)?.async('string') ?? '';
    const allObjects=parsePptxObjectTree(xml).flat;
    const objects=allObjects.filter(object=>!object.isGroup);
    const available=objects.map(object=>({id:object.name,remaining:canonical(object.text),original:canonical(object.text)}));
    const sources=(measurements.sourceContent ?? []).filter(item=>item.slideIndex===index);
    const trace=[];
    let total=0,restored=0;
    for(const source of sources) {
      const text=canonical(source.text);
      if(!text) continue;
      const chart=(slide.elements ?? []).find(e=>e.id===source.structuredOwnerId && e.type==='chart' && isNativeChartElement(e));
      if(chart) {trace.push({...source,status:'chart-semantic-audit',targetIds:[chart.id]});continue;}
      const characterCount=Array.from(text).length;
      total+=characterCount;
      const preferred=available.filter(item=>item.id===source.ownerId);
      const pools=[...preferred,...available.filter(item=>!preferred.includes(item))];
      let target=pools.find(item=>item.remaining.includes(text));
      if(target) {
        target.remaining=target.remaining.replace(text,''); restored+=characterCount;
        trace.push({...source,status:'native-text',targetIds:[target.id],characters:characterCount});
      } else {
        // A run may cross native boxes; consume the ordered output stream.
        const stream=available.map(item=>item.remaining).join('');
        const start=stream.indexOf(text);
        if(start>=0) {
          let offset=0;const targetIds=[];
          for(const item of available){const end=offset+item.remaining.length;const a=Math.max(0,start-offset),b=Math.min(item.remaining.length,start+text.length-offset);if(b>a){targetIds.push(item.id);item.remaining=item.remaining.slice(0,a)+item.remaining.slice(b);}offset=end;}
          restored+=characterCount;trace.push({...source,status:'native-text',targetIds,characters:characterCount});
        } else trace.push({...source,status:'unrestored',targetIds:[],characters:characterCount});
      }
    }
    const objectTrace=(measurements.sourceObjects??[]).filter(item=>item.slideIndex===index).map(source=>{
      const targets=allObjects.filter(object=>object.name===source.id||object.name===`${source.id}-box`||object.name?.startsWith(`${source.id}__chart__`));
      const entry=(slide.elements??[]).find(element=>element.id===source.id);
      const representation=entry?.type==='cropped-asset'?'local-raster':entry?.type==='chart'&&!isNativeChartElement(entry)?'editable-geometry':source.kind==='image'?'replaceable-media':'native-object';
      return {...source,targetIds:targets.map(item=>item.name),representation,status:targets.length?'represented':'missing'};
    });
    const unmatchedOutput=available.filter(item=>item.remaining).map(item=>({id:item.id,text:item.remaining}));
    const sourceTexts = sources.map(item=>canonical(item.text)).filter(Boolean);
    const duplicateOutput = unmatchedOutput.filter(item=>sourceTexts.some(text=>item.text===text));
    const expectedNotes = canonical((measurements.sourceNotes ?? []).find(item=>item.slideIndex===index)?.text);
    const rels = await zip.file(`ppt/slides/_rels/slide${index+1}.xml.rels`)?.async('string') ?? '';
    const notesRel = [...rels.matchAll(/<Relationship\b[^>]*>/g)].map(match=>match[0]).find(rel=>/Type="[^"]*\/notesSlide"/.test(rel));
    const notesTarget = notesRel?.match(/Target="([^"]+)"/)?.[1];
    const notesXml = notesTarget ? await zip.file(posix.normalize(posix.join('ppt/slides',notesTarget)))?.async('string') ?? '' : '';
    const actualNotes = canonical(parsePptxObjectTree(notesXml).flat.filter(item=>!item.isGroup).map(item=>item.text ?? '').join(''));
    const notes = {sourceCharacters:Array.from(expectedNotes).length,status:expectedNotes ? (actualNotes.includes(expectedNotes)?'retained':'missing'):'not-applicable',passed:!expectedNotes||actualNotes.includes(expectedNotes)};
    const owners = [...new Set(sources.map(item=>item.structuredOwnerId??item.ownerId??item.id))];
    const restoredOwners = owners.filter(id=>trace.filter(item=>(item.structuredOwnerId??item.ownerId??item.id)===id).every(item=>item.status!=='unrestored'));
    slides.push({slideId:slide.id,sourceCharacters:total,nativeCharacters:restored,nativeCharacterRetention:total?restored/total:null,
      sourceObjectCount:owners.length,nativeSourceObjectCount:restoredOwners.length,nativeSourceObjectRetention:owners.length?restoredOwners.length/owners.length:null,
      unmatchedOutput,duplicateOutput,notes,trace,objectTrace,objectInventoryScope:'explicit-semantic-DOM-plus-tables-and-images',passed:objectTrace.every(item=>item.status==='represented')&&restored===total&&duplicateOutput.length===0&&notes.passed});
  }
  return {version:'1.0.0',kind:'source-content-audit',characterUnit:'non-whitespace-unicode-code-point',sourceHtmlSha256:measurements.sourceSha256??null,pptxSha256:createHash('sha256').update(await readFile(pptxPath)).digest('hex'),
    status:measurements.sourceContent?'measured':'unavailable',passed:!!measurements.sourceContent&&slides.every(slide=>slide.passed),slides};
}
