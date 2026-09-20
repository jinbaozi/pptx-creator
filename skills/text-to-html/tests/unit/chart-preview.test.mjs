import test from 'node:test';
import assert from 'node:assert/strict';
import { chartModel, renderChartPreview } from '../../scripts/lib/chart-preview.mjs';
const tokens = { colors: { primary:'#123456', accent:'#abcdef', positive:'#00aa00', text:'#111111', muted:'#777777', border:'#cccccc' }, fonts:{body:'Arial, sans-serif'} };
test('numeric domain, zero baseline and native axis share data-dependent ticks', () => {
  for (const values of [[0,0],[-12,20],[0.000001,0.000004],[10,100]]) {
    const m = chartModel({kind:'horizontalBar', data:values.map((value,i)=>({label:`类别${i}`,value}))}, tokens);
    assert.ok(m.low <= Math.min(0,...values)); assert.ok(m.high >= Math.max(0,...values));
    assert.ok(m.high > m.low); assert.ok(m.ticks.includes(0));
    assert.equal(m.spec.style.valAxisMinVal,m.low); assert.equal(m.spec.style.valAxisMaxVal,m.high);
    assert.equal(m.spec.style.palette[0],tokens.colors.primary);
  }
});
test('stacked domain sums positive and negative series independently', () => {
 const m=chartModel({kind:'stackedBar',data:[{label:'A',series:{one:6,two:8,three:-4}},{label:'B',series:{one:-5,two:2,three:-8}}]},tokens);
 assert.ok(m.high>=14); assert.ok(m.low<=-13);
 assert.throws(()=>chartModel({kind:'groupedBar',data:[{label:'A',series:{one:1}},{label:'B',series:{two:2}}]},tokens),/identical keys/);
});
test('every supported chart has static data-bearing SVG and updates with values', () => {
 for(const kind of ['horizontalBar','groupedBar','stackedBar','kpiGroup','sparkline','line','area']) {
  const chart={kind,data:[{label:'完整长标签不截断',value:2},{label:'B',value:5}]};
  const first=renderChartPreview(chart,tokens,'c').html;
  const second=renderChartPreview({...chart,data:[{label:'完整长标签不截断',value:3},{label:'B',value:5}]},tokens,'c').html;
  assert.match(first,/<svg/); assert.ok(first.includes('完整长标签不截断')); assert.notEqual(first,second);
  assert.ok(!first.includes('NaN')); assert.ok(!first.includes('<script'));
 }
});

test('multi-series horizontal bars occupy different rows and KPI retains every value', () => {
 const data=[{label:'A',series:{first:12,second:-7}},{label:'B',series:{first:8,second:23}}];
 const horizontal=renderChartPreview({kind:'horizontalBar',data},tokens,'c').html;
 const ys=[...horizontal.matchAll(/<rect[^>]* y="([^"]+)"/g)].map(match=>Number(match[1]));
 assert.equal(new Set(ys).size,4);
 const kpi=renderChartPreview({kind:'kpiGroup',data},tokens,'k').html;
 for(const value of ['12','-7','8','23']) assert.ok(kpi.includes(`>${value}</text>`));
 assert.throws(()=>chartModel({kind:'line',data:[]},tokens),/empty/);
 assert.throws(()=>chartModel({kind:'line',data:[{label:'X',value:Number.MIN_VALUE}]},tokens),/precision/);
});
