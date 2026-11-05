import assert from 'node:assert/strict';import {cricketMvp as score}from './mvp.mjs';
const make=()=>({config:{ballsPerOver:6,powerplayOvers:0},teams:[{name:'A',players:['Bat','Other']},{name:'B',players:['Bowl','Keep']}],innings:[{battingTeam:0,number:1,deliveries:[]}]});
const del=(o={})=>({striker:'Bat',nonStriker:'Other',bowler:'Bowl',batRuns:0,extraRuns:0,over:1,...o});const pts=(m,n)=>score(m).rows.find(p=>p.name===n);
let m=make();m.innings[0].deliveries=Array.from({length:10},(_,i)=>del({batRuns:i<5?6:4,over:Math.floor(i/6)+1}));assert.equal(pts(m,'Bat').batting,50+15+10+10); // 50 runs, 5x6+5x4, highest50/SR200
m=make();m.innings[0].deliveries=[del({wicket:{type:'bowled',batsmanOut:'Bat'}})];assert.equal(pts(m,'Bat').batting,-5);assert.equal(pts(m,'Bowl').bowling,25);
m=make();m.innings[0].deliveries=Array.from({length:12},(_,i)=>del({over:Math.floor(i/6)+1}));assert.equal(pts(m,'Bowl').bowling,34); //2 maidens24+econ10
m=make();m.innings[0].deliveries=[del({wicket:{type:'run out',batsmanOut:'Bat',fielder:'Keep',runoutType:'direct'}})];assert.equal(pts(m,'Keep').fielding,12);assert.equal(pts(m,'Bowl').bowling,0);
m.innings[0].deliveries[0].wicket.runoutType='assisted';assert.equal(pts(m,'Keep').fielding,6);delete m.innings[0].deliveries[0].wicket.runoutType;assert.equal(pts(m,'Keep').fielding,0);assert(score(m).warnings.length);
m.innings[0].deliveries[0].wicket={type:'caught',batsmanOut:'Bat',fielder:'Keep'};assert.equal(pts(m,'Keep').fielding,8);m.innings[0].deliveries[0].wicket.type='stumped';assert.equal(pts(m,'Keep').fielding,12);
m=make();m.innings[0].deliveries=[del({batRuns:0})];assert.equal(pts(m,'Bat').batting,0);assert(score(m).leaders.length>1); //no duck for unbeaten0
m.teams[0].players.push('Bat');assert(score(m).warnings.includes('Unresolved player attribution'));
assert.deepEqual(score(null).rows,[]);console.log('MVP arithmetic,highest bands,duck,economy,min-overs,fielding,runout ambiguity,tie,duplicate PASS');
// Independent synthetic boundaries: no rates before minimum and highest bands.
m=make();m.innings[0].deliveries=Array.from({length:9},()=>del({batRuns:6}));assert.equal(pts(m,'Bat').batting,54+18+10); // no SR before 10balls
m=make();m.innings[0].deliveries=Array.from({length:10},()=>del({batRuns:3}));assert.equal(pts(m,'Bat').batting,30+5+10);
m=make();m.innings[0].deliveries=Array.from({length:5},(_,i)=>del({striker:i?'Other':'Bat',wicket:{type:'bowled',batsmanOut:i?'Other':'Bat'}}));assert.equal(pts(m,'Bowl').bowling,100+25+25);
m=make();m.innings[0].deliveries=[del({batRuns:6})];m.innings[0].superOver=true;assert.equal(score(m).rows.length,0);
m=make();m.innings[0].deliveries=[del({batRuns:'6'})];assert(score(m).warnings.includes('Invalid recorded innings'));
console.log('MVP rate minimum,30 milestone,5-wicket band,super-over exclusion,malformed record PASS5');
