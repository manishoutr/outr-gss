const fs=require('fs'),vm=require('vm'),assert=require('assert');
const w=fs.readFileSync(__dirname+'/../src/worker.js','utf8'),s=fs.readFileSync(__dirname+'/spectator.js','utf8');
const stored=vm.runInNewContext('('+w.slice(w.indexOf('export function cricketStoredResult')).replace('export ','').trim()+')');
const esc=s=>String(s).replace(/</g,'&lt;'),ctx={esc,escn:esc};
vm.runInNewContext(s.slice(s.indexOf('  function cricketResultText'),s.indexOf('  function cricketCard')),ctx);
let n=0;function eq(a,b){assert.equal(a,b);n++}
for(const type of ['nr','no result','tie']){const m={teams:[{name:'A'},{name:'B'}],result:{type}};eq(stored(m).winner,null);eq(stored(m).text,type==='tie'?'Match tied':'No result');eq(ctx.cricketResultText(m),type==='tie'?'Match tied':'No result')}
for(const r of [{type:'defend'}, {winner:8,margin:'3 runs'}, {winner:0}, {winner:0,margin:'undefined'}, {winner:null,margin:'3 runs'}]){const m={teams:[{name:'A'},{name:'B'}],result:r};eq(stored(m).winner,null);eq(stored(m).text,'Result unavailable - invalid recorded data');eq(ctx.cricketResultText(m),'Result unavailable - invalid recorded data')}
for(const margin of ['3 runs','2 wickets','walkover','forfeit','super over']){const m={teams:[{name:'A'},{name:'B'}],result:{winner:0,margin}};eq(stored(m).text,'A won by '+margin);eq(ctx.cricketResultText(m),'A won by '+margin)}
for(const value of ['? won by undefined','null won',undefined,''])eq(ctx.recordedResultText(value),'Result unavailable - invalid recorded data');
eq(ctx.recordedResultText('A won by 3 runs'),'A won by 3 runs');
console.log('result-safety PASS '+n+' assertions');

const E=require('./engine.js'),S=require('./standings.js');
const state={status:'completed',context:'pool',config:{oversPerInnings:2,ballsPerOver:6,playersPerSide:11},teams:[{name:'A'},{name:'B'}],innings:[{battingTeam:0,deliveries:[{batRuns:6}],status:'complete'},{battingTeam:1,deliveries:[{batRuns:0}],status:'complete'}],result:{type:'no result'}};
const rows=S.compute([state],[{name:'A'},{name:'B'}],E);assert.equal(rows.A.pts,1);assert.equal(rows.A.nr,1);assert.equal(rows.A.rf,0);console.log('client no-result alias PASS3');

state.result={type:'defend',winner:null};const invalid=S.compute([state],[{name:'A'},{name:'B'}],E);assert.equal(invalid.A.p,0);assert.equal(invalid.B.w,0);console.log('client invalid-winner no-standings PASS2');

state.result={type:'defend',winner:0};const badMargin=S.compute([state],[{name:'A'},{name:'B'}],E);assert.equal(badMargin.A.p,0);console.log('client invalid-margin no-standings PASS1');
