import { chromium } from 'playwright';
import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspectActiveSlide, settlePage } from './qa.mjs';
import { layoutVariantCatalog } from './layout-variants.mjs';

export function compositionCandidates(slide, policy) {
  const catalog = layoutVariantCatalog();
  const available = catalog[slide.layoutArchetype] ?? catalog[slide.type] ?? [slide.type];
  const approved = slide.composition?.allowedVariants ?? available.slice(0, policy.renderControls?.variantPool ?? 2);
  if (!approved.length || approved.some(id => !available.includes(id))) throw new Error(`Invalid composition variants for ${slide.id}`);
  return approved.slice(0, 3).flatMap(id => ['normal', 'compact'].map(spacing => ({ id, spacing, candidateId: `${id}/${spacing}` })));
}

export function rankComposition(candidates, previousId = null) {
  return [...candidates].sort((a,b) =>
    a.hardErrors - b.hardErrors || a.cost - b.cost
    || Number(a.id === previousId) - Number(b.id === previousId)
    || a.candidateId.localeCompare(b.candidateId));
}

/** Render each approved variant as real HTML. This is geometry selection,
 * never a claim of aesthetic preference or permission to rewrite content. */
export async function selectMeasuredComposition({plan, outputDir, documentFor, timeoutMs = 90000}) {
  const candidates = plan.slides.map(slide => compositionCandidates(slide, plan.design?.policy ?? {}));
  const evidence = plan.slides.map(slide => ({slideId:slide.id, candidates:[]}));
  const tempPath = join(outputDir, '.composition-candidate.html');
  const browser = await chromium.launch({headless:true});
  try {
    const page = await browser.newPage({viewport:{width:1280,height:720}});
    await page.route(/^https?:/, route => route.abort());
    for (let pass=0; pass<Math.max(...candidates.map(items=>items.length)); pass++) {
      const choices = Object.fromEntries(plan.slides.map((slide,index)=>[slide.id,candidates[index][pass % candidates[index].length]]));
      await writeFile(tempPath, documentFor(choices));
      await page.goto(pathToFileURL(tempPath).href, {waitUntil:'load',timeout:timeoutMs});
      await settlePage(page, timeoutMs);
      for (let index=0;index<plan.slides.length;index++) {
        if (pass>=candidates[index].length) continue;
        await page.evaluate(i=>window.__deck.goTo(i),index);
        await settlePage(page,timeoutMs);
        const inspected = await inspectActiveSlide(page);
        const spatial = await page.evaluate(() => {
          const slide=document.querySelector('.pptx-slide.is-active');
          const root=slide.getBoundingClientRect();
          const blocks=[...slide.querySelectorAll('[data-qa-box]')].filter(el=>!el.querySelector('[data-qa-box]'));
          const boxes=blocks.map(el=>el.getBoundingClientRect()).filter(b=>b.width>0&&b.height>0);
          const area=boxes.reduce((sum,b)=>sum+b.width*b.height,0);
          const center=area?boxes.reduce((sum,b)=>sum+(b.left-root.left+b.width/2)*b.width*b.height,0)/area/root.width:0.5;
          const cards=[...slide.querySelectorAll('.card')];
          const cardWaste=cards.map(el=>{
            const range=document.createRange();range.selectNodeContents(el);
            return Math.max(0,1-range.getBoundingClientRect().height/Math.max(1,el.getBoundingClientRect().height));
          });
          const textNodes=[...slide.querySelectorAll('[data-pptx-kind="text"]')];
          const textGeometry=textNodes.map(el=>{const rect=el.getBoundingClientRect();const css=getComputedStyle(el);return {id:el.getAttribute('data-pptx-id'),x:rect.x-root.x,y:rect.y-root.y,w:rect.width,h:rect.height,lines:Math.max(1,Math.round(rect.height/(parseFloat(css.lineHeight)||parseFloat(css.fontSize)*1.2))) };});
          const nearEdges=[];
          for(let a=0;a<boxes.length;a++) for(let b=a+1;b<boxes.length;b++) {
            const left=boxes[a],right=boxes[b];
            // Diagnose only nearly aligned edges; asymmetric layouts need not align.
            for(const delta of [Math.abs(left.left-right.left),Math.abs(left.top-right.top)])if(delta>1.5&&delta<12)nearEdges.push(delta);
          }
          const quadrantCoverage=[0,0,0,0];
          for(const b of boxes)for(let q=0;q<4;q++){
            const x=root.left+(q%2)*root.width/2,y=root.top+Math.floor(q/2)*root.height/2;
            quadrantCoverage[q]+=Math.max(0,Math.min(b.right,x+root.width/2)-Math.max(b.left,x))*Math.max(0,Math.min(b.bottom,y+root.height/2)-Math.max(b.top,y))/(root.width*root.height/4);
          }
          const imageArea=[...slide.querySelectorAll('img')].reduce((sum,el)=>{const b=el.getBoundingClientRect();return sum+b.width*b.height},0);
          return {textGeometry,alignmentDeviationPx:nearEdges.length?nearEdges.reduce((a,b)=>a+b,0)/nearEdges.length:0,quadrantBoxOccupancy:quadrantCoverage,imageAreaShare:imageArea/(root.width*root.height),occupiedBoxArea:area/(root.width*root.height),horizontalCenter:center,meanCardWhitespace:cardWaste.reduce((a,b)=>a+b,0)/Math.max(1,cardWaste.length)};
        });
        const choice=candidates[index][pass];
        const probe=inspected.visualProbe;
        // Different silhouettes keep different whitespace. Penalize internal
        // card waste and bad line breaks, not a universal page whitespace ratio.
        const cost=Number((Number(probe.titleOrphan)*30 + Math.max(0,probe.titleLineCount-2)*12
          + spatial.meanCardWhitespace*4 + spatial.alignmentDeviationPx*0.2 + (choice.spacing==='compact'?0.5:0)).toFixed(6));
        evidence[index].candidates.push({...choice,hardErrors:inspected.findings.length,cost,spatial,probe,findings:inspected.findings});
      }
    }
    let previousId=null;
    const choices={};
    for(const item of evidence){const best=rankComposition(item.candidates,previousId)[0];item.selected=best.candidateId;choices[item.slideId]=best;previousId=best.id;}
    return {choices,report:{version:'1.0.0',kind:'measured-composition',status:evidence.every(e=>e.candidates.find(c=>c.candidateId===e.selected).hardErrors===0)?'measured':'requires-revision',browserVersion:browser.version(),candidateCap:6,aestheticAssessment:'not-performed',slides:evidence}};
  } finally {await browser.close();await rm(tempPath,{force:true});}
}
