/* Execute the owning worker standings method, not the shared client calculator.
   DB fixture returns prefiltered rows; SQL filtering itself is not proven here. */
const fs=require('fs'),vm=require('vm'),assert=require('assert');
const source=fs.readFileSync(__dirname+'/../src/worker.js','utf8');
const start=source.indexOf('  async standings(ed, cfg) {'),end=source.indexOf('\n\n  broadcast(',start);
const owner=vm.runInNewContext('({'+source.slice(start,end)+'})',{Standings:require('./standings.js')});
const inn=(mid,seq,name,runs,balls,all=0,quota=60)=>({match_id:mid,seq,team_name:name,team_id:name,runs,legal_balls:balls,all_out:all,quota_balls:quota});
async function table(rows,results){owner.env={DB:{prepare(sql){let values;return{bind(...v){values=v;return this},async all(){if(sql.startsWith('SELECT i.*'))return{results:rows};return{results:[]}},async first(){return results[values[0]]}}}}};return(await owner.standings({id:'ed'},{})).table}
(async()=>{
const results={win:{winner:'A',state_json:JSON.stringify({result:{type:'defend',margin:'3 runs'}})},nr:{winner:null,state_json:JSON.stringify({result:{type:'nr'}})},tie:{winner:null,state_json:JSON.stringify({result:{type:'tie'}})}};
const decisive=[inn('win',1,'A',60,60),inn('win',2,'B',30,60)];
const base=await table(decisive,results);assert.equal(base.find(x=>x.team==='A').nrr,3);
const mixed=await table([...decisive,inn('nr',1,'A',120,30),inn('nr',2,'B',1,6)],results),a=mixed.find(x=>x.team==='A'),b=mixed.find(x=>x.team==='B');
assert.equal(a.nrr,3,'NR innings must not change A NRR');assert.equal(b.nrr,-3,'NR innings must not change B NRR');assert.equal(a.pts,3);assert.equal(b.pts,1);assert.equal(a.p,2);assert.equal(a.nr,1);assert.equal(a.runsFor,60);assert.equal(a.ballsFor,60);
results.nr.state_json=JSON.stringify({result:{type:'no result'}});
const rain=await table([...decisive,inn('nr',1,'A',120,30),inn('nr',2,'B',1,6)],results);assert.equal(rain.find(x=>x.team==='A').nrr,3);assert.equal(rain.find(x=>x.team==='A').pts,3);
const nr=await table([inn('nr',1,'A',120,30),inn('nr',2,'B',1,6)],results);assert(nr.every(x=>x.nrr===0&&x.runsFor===0&&x.ballsFor===0&&x.nr===1&&x.pts===1));
const tie=await table([inn('tie',1,'A',30,30),inn('tie',2,'B',30,60)],results);assert.equal(tie.find(x=>x.team==='A').nrr,3);assert(tie.every(x=>x.pts===1&&x.t===1));
results.win.state_json=JSON.stringify({result:{type:'defend'}});const invalidMargin=await table(decisive,results);assert.equal(invalidMargin.length,0);results.win.state_json=JSON.stringify({result:{type:'defend',margin:'3 runs'}});
const allout=await table([inn('win',1,'A',60,30,1,60),inn('win',2,'B',30,60)],results);assert.equal(allout.find(x=>x.team==='A').nrr,3);
results.bad={winner:null,state_json:JSON.stringify({result:{type:'defend',margin:'3 runs'}})};const bad=await table([inn('bad',1,'A',30,30),inn('bad',2,'B',20,30)],results);assert.equal(bad.length,0);
console.log('server-standings: PASS decisive, mixed NR exclusion, NR-only exclusion, tie NRR, all-out quota (19 assertions)');
})().catch(e=>{console.error(e.message);process.exit(1)});
