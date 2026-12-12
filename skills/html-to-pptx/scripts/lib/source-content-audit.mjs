import JSZip from 'jszip';
import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { createHash } from 'node:crypto';
import { expandChartElement, isNativeChartElement } from './chart-renderer.mjs';
import { parsePptxObjectTree } from './pptx-object-tree.mjs';
const canonical = value => String(value ?? '').replace(/\s+/gu,'');

// SVG backgrounds can contain data labels that are not DOM text. Derive the
// expected editable objects from the original HTML marker, never from the
// renderer projection. A matching legend must not cover missing table text.
function geometryCharts(root, measurements) {
  const charts = new Map();
  if (!root) return charts;
  const markers = root.querySelectorAll("[data-pptx-chart]");
  if (!markers.length) return charts;
  const byId = new Map(measurements.elements.map(item => [item.id, item]));
  for (const node of markers) {
    const id = node.getAttribute("data-pptx-id") ?? node.getAttribute("data-id") ?? node.id;
    const box = byId.get(id);
    if (!box) throw new Error("Missing source chart measurement: " + id);
    const { kind, data, style, renderMode, mode } = JSON.parse(node.getAttribute("data-pptx-chart"));
    const marker = { id, type: "chart", kind, data, style, renderMode: renderMode ?? mode ?? style?.renderMode,
      x: box.x, y: box.y, w: box.w, h: box.h };
    if (isNativeChartElement(marker)) continue;
    const children = expandChartElement(marker);
    if (!charts.has(box.slideIndex)) charts.set(box.slideIndex, []);
    charts.get(box.slideIndex).push({ id, children });
  }
  return charts;
}

function auditGeometryChart({ id, children }, objects) {
  const expected = new Map(children.map(child => [child.id, child.text ?? ""]));
  const unique = expected.size === children.length;
  const invalid = [];
  for (const object of objects) {
    if (!object.name.startsWith(id + "__chart__")) continue;
    // Deletion makes repeated IDs fail, even if both strings are identical.
    if (object.kind !== "sp" || object.text !== expected.get(object.name)) invalid.push(object.name);
    expected.delete(object.name);
  }
  const missing = [...expected.keys()];
  return { id, count: children.length, missing, invalid,
    passed: unique && children.length > 0 && missing.length === 0 && invalid.length === 0 };
}

/** Independent browser text inventory -> emitted OOXML. Consume every match
 * once, so splitting paragraphs or repeating a text object cannot inflate it. */
export async function auditSourceContent({measurements, manifest, pptxPath, sourceRoot}) {
  const bytes = await readFile(pptxPath);
  const zip = await JSZip.loadAsync(bytes);
  const charts = geometryCharts(sourceRoot, measurements);
  const slides=[];
  for(const [index,slide] of manifest.slides.entries()) {
    const xml=await zip.file(`ppt/slides/slide${index+1}.xml`)?.async('string') ?? '';
    const allObjects=parsePptxObjectTree(xml).flat;
    const objects=allObjects.filter(object=>!object.isGroup);
    const available = [], chartPools = new Map();
    const geometry = charts.get(index) ?? [];
    const chartAudit = geometry.map(chart => auditGeometryChart(chart, objects));
    for (const chart of geometry) chartPools.set(chart.id, []);
    for (const object of objects) {
      const chart = geometry.find(c => object.name.startsWith(c.id + "__chart__"));
      const pool = chart ? chartPools.get(chart.id) : available;
      pool.push({ id: object.name, remaining: canonical(object.text) });
    }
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
      const pool = chartPools.get(source.structuredOwnerId) ?? available;
      const preferred = source.structuredOwnerId ?? source.ownerId;
      const target = pool.find(item => item.id === preferred && item.remaining.includes(text))
        ?? pool.find(item => item.remaining.includes(text));
      if(target) {
        target.remaining=target.remaining.replace(text,''); restored+=characterCount;
        trace.push({...source,status:'native-text',targetIds:[target.id],characters:characterCount});
      } else {
        // A run may cross native boxes; consume the ordered output stream.
        const stream=pool.map(item=>item.remaining).join('');
        const start=stream.indexOf(text);
        if(start>=0) {
          let offset=0;const targetIds=[];
          for(const item of pool){const end=offset+item.remaining.length;const a=Math.max(0,start-offset),b=Math.min(item.remaining.length,start+text.length-offset);if(b>a){targetIds.push(item.id);item.remaining=item.remaining.slice(0,a)+item.remaining.slice(b);}offset=end;}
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
    const sourceTexts = new Set(sources.map(item => canonical(item.text)));
    for (const chart of geometry) for (const child of chart.children) sourceTexts.add(canonical(child.text));
    const duplicateOutput = unmatchedOutput.filter(item => sourceTexts.has(item.text));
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
      unmatchedOutput,duplicateOutput,notes,trace,objectTrace,chartAudit,objectInventoryScope:'explicit-semantic-DOM-plus-tables-and-images',passed:chartAudit.every(chart=>chart.passed)&&objectTrace.every(item=>item.status==='represented')&&restored===total&&duplicateOutput.length===0&&notes.passed});
  }
  return {version:'1.0.0',kind:'source-content-audit',characterUnit:'non-whitespace-unicode-code-point',sourceHtmlSha256:measurements.sourceSha256??null,pptxSha256:createHash('sha256').update(bytes).digest('hex'),
    status:measurements.sourceContent?'measured':'unavailable',passed:!!measurements.sourceContent&&slides.every(slide=>slide.passed),slides};
}
