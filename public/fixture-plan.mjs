import {doubleElimination} from './double-elimination.mjs';
import {swissRound} from './swiss.mjs';
/* Deterministic fixture drafts. Input order is explicit and token-bound. */
export function fixturePlan({format,teamIds,prefix,pools,swissHistory,swissRounds}){
 if(!['round_robin','knockout','ipl_playoffs','swiss','double_elimination'].includes(format))throw Error('Choose round robin, knockout, IPL playoffs or Swiss.');
 if(!Array.isArray(teamIds)||teamIds.length<2||teamIds.length>32||teamIds.some(x=>typeof x!=='string'||!x)||new Set(teamIds).size!==teamIds.length)throw Error('Choose 2-32 distinct teams.');
 if(typeof prefix!=='string'||!prefix.trim()||prefix.length>60)throw Error('A unique label prefix (1-60 characters) is required.');
 prefix=prefix.trim();const fixtures=[],slots=[];
 function league(ids,pool,pre){const ring=ids.slice();if(ring.length%2)ring.push(null);const count=ring.length;for(let round=1;round<count;round++){for(let i=0;i<count/2;i++){const a=ring[i],b=ring[count-1-i];if(a&&b)fixtures.push({label:pre+' R'+round+' P'+(i+1),stage:'pool',pool:pool||null,round,team_a:a,team_b:b});}ring.splice(1,0,ring.pop());}}
 const grouped=pools&&Object.keys(pools).length?Object.keys(pools).sort().map(k=>[k,pools[k]]):[];
 if(grouped.length){const flat=grouped.flatMap(x=>x[1]);if(flat.length!==teamIds.length||new Set(flat).size!==teamIds.length||flat.some(x=>!teamIds.includes(x))||grouped.some(([k,v])=>!k||!Array.isArray(v)||v.length<2))throw Error('Each team must belong to exactly one pool, with at least two teams in each pool.');}
 if(format==='double_elimination'){return{format,...doubleElimination(teamIds,prefix)};}else if(format==='swiss'){
  const draft=swissRound(teamIds,swissHistory||[],swissRounds);draft.pairs.forEach(([a,b],i)=>fixtures.push({label:prefix+' Swiss R'+draft.round+'of'+draft.total+' P'+(i+1),stage:'pool',pool:'SWISS:'+prefix,round:draft.round,team_a:a,team_b:b}));return{format,fixtures,slots,swiss:{round:draft.round,total:draft.total},note:draft.note+' No dates, order or venues assigned.'};
 }else if(format==='round_robin'){
  if(grouped.length)grouped.forEach(([k,ids])=>league(ids,k,prefix+' Pool '+k));else league(teamIds,null,prefix);
 }else if(format==='ipl_playoffs'){
  if(grouped.length!==2)throw Error('IPL playoffs requires exactly two pools, with at least two teams in each. Set team pools first.');
  grouped.forEach(([k,ids])=>league(ids,k,prefix+' Pool '+k));
  const labels=['Qualifier 1','Eliminator','Qualifier 2','Final'].map(x=>prefix+' '+x);
  for(const label of labels)fixtures.push({label,stage:'knockout',pool:null,team_a:null,team_b:null});
  const refs=[[['pool_rank',grouped[0][0]+':1'],['pool_rank',grouped[1][0]+':1']],[['pool_rank',grouped[0][0]+':2'],['pool_rank',grouped[1][0]+':2']],[['fixture_loser',labels[0]],['fixture_winner',labels[1]]],[['fixture_winner',labels[0]],['fixture_winner',labels[2]]]];
  refs.forEach((r,i)=>r.forEach(([kind,ref],j)=>slots.push({stage:'playoffs',slot:labels[i]+'-'+(j?'B':'A'),side:j?'b':'a',fixture_label:labels[i],source_kind:kind,source_ref:ref})));
 }else{
  if((teamIds.length&(teamIds.length-1))!==0)throw Error('Knockout requires 2, 4, 8, 16 or 32 teams. Byes are not assigned automatically.');
  let prior=[];for(let size=teamIds.length,round=1;size>=2;size/=2,round++){
   const next=[];for(let i=0;i<size/2;i++){
    const label=prefix+' '+(size===2?'Final':size===4?'SF':size===8?'QF':'R'+size)+' '+(i+1);
    fixtures.push({label,stage:'knockout',pool:null,round,team_a:round===1?teamIds[i*2]:null,team_b:round===1?teamIds[i*2+1]:null});
    if(round>1)for(let j=0;j<2;j++)slots.push({stage:'round'+round,slot:label+'-'+(j?'B':'A'),side:j?'b':'a',fixture_label:label,source_kind:'fixture_winner',source_ref:prior[i*2+j]});next.push(label);
   }prior=next;
  }
 }
 return{format,fixtures,slots,note:'No times, playing order or venues assigned. Pair labels identify fixtures, not match order. Later teams stay TBD until approved results and explicit bracket preview/generation. IPL pool ranking defaults to points, then net run rate; existing configured ranking is preserved. Knockout has no automatic byes.'};
}
