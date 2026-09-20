import test from 'node:test';
import assert from 'node:assert/strict';
import {compositionCandidates,rankComposition} from '../../scripts/lib/composition.mjs';
test('composition candidates respect approved variants, stay bounded and reject unknown variants',()=>{
 const slide={id:'s',layoutArchetype:'executive-summary'};
 assert.equal(compositionCandidates(slide,{renderControls:{variantPool:3}}).length,6);
 assert.equal(compositionCandidates({...slide,composition:{allowedVariants:['summary-flat']}},{}).length,2);
 assert.throws(()=>compositionCandidates({...slide,composition:{allowedVariants:['invented']}},{}),/Invalid/);
});
test('hard geometry gates dominate measured preference and diversity breaks only ties',()=>{
 const candidates=[{id:'a',candidateId:'a/normal',hardErrors:1,cost:0},{id:'b',candidateId:'b/normal',hardErrors:0,cost:12},{id:'c',candidateId:'c/normal',hardErrors:0,cost:12}];
 assert.equal(rankComposition(candidates,'b')[0].id,'c');assert.deepEqual(rankComposition(candidates),rankComposition(candidates));
});
