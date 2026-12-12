import { chromium } from 'playwright';
import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspectLayout, settlePage } from './qa.mjs';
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
export async function selectMeasuredComposition({plan, outputDir, documentFor, measure, browser: shared, timeoutMs = 90000}) {
  const candidates = plan.slides.map(slide => compositionCandidates(slide, plan.design?.policy ?? {}));
  const evidence = plan.slides.map(slide => ({slideId:slide.id, candidates:[]}));
  const tempPath = join(outputDir, '.composition-candidate.html');
  const browser = shared ?? await chromium.launch({headless:true, timeout:timeoutMs});
  let page;
  try {
    page = await browser.newPage({viewport:{width:1280,height:720}});
    await page.route(/^https?:/, route => route.abort());
    async function load(choices) {
      await writeFile(tempPath, documentFor(choices));
      await page.goto(pathToFileURL(tempPath).href, {waitUntil:'load',timeout:timeoutMs});
      await page.addStyleTag({content: ".pptx-slide { display:flex !important }"});
      await settlePage(page, timeoutMs);
    }
    for (let pass=0; pass<Math.max(...candidates.map(items=>items.length)); pass++) {
      const choices = Object.fromEntries(plan.slides.map((slide,index)=>[slide.id,candidates[index][pass % candidates[index].length]]));
      await load(choices);
      const indices = candidates.flatMap((list, i) => pass < list.length ? [i] : []);
      const batch = await page.evaluate(inspectLayout, indices);
      for (const [offset, inspected] of batch.entries()) {
        const index = indices[offset];
        const { spatial } = inspected;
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
    let measured;
    if (measure) {
      await load(choices);
      measured = await measure(page);
    }
    return {choices, doc: measured?.doc, report:{...(measured && { ir: measured.measurement }), version:'1.0.0',kind:'measured-composition',status:evidence.every(e=>e.candidates.find(c=>c.candidateId===e.selected).hardErrors===0)?'measured':'requires-revision',browserVersion:browser.version(),candidateCap:6,aestheticAssessment:'not-performed',slides:evidence}};
  } finally {
    try {
      if (shared) await page?.close();
      else await browser.close();
    } finally { await rm(tempPath, { force: true }); }
  }
}
