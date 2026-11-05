/* Power-of-two double elimination, explicit lower bracket and conditional reset. */
export function doubleElimination(ids,prefix){
 if(ids.length<2||ids.length>32||(ids.length&(ids.length-1)))throw Error('Double elimination requires 2,4,8,16 or32 teams; no automatic byes.');
 const fixtures=[],slots=[],upper=[];function match(label,a,b,stage){fixtures.push({label,stage:'knockout',pool:null,team_a:a.id||null,team_b:b.id||null});[a,b].forEach((s,i)=>{if(s.kind)slots.push({stage,slot:label+'-'+(i?'B':'A'),side:i?'b':'a',fixture_label:label,source_kind:s.kind,source_ref:s.ref});});return label;}const W=ref=>({kind:'fixture_winner',ref}),L=ref=>({kind:'fixture_loser',ref});
 let previous=[];for(let size=ids.length,r=1;size>=2;size/=2,r++){const next=[];for(let i=0;i<size/2;i++)next.push(match(prefix+' Upper R'+r+' P'+(i+1),r===1?{id:ids[i*2]}:W(previous[i*2]),r===1?{id:ids[i*2+1]}:W(previous[i*2+1]),'upper'+r));upper.push(next);previous=next;}
 let lower=[];if(ids.length===2)lower=[upper[0][0]];else{
  for(let i=0;i<upper[0].length;i+=2)lower.push(match(prefix+' Lower R1 P'+(i/2+1),L(upper[0][i]),L(upper[0][i+1]),'lower1'));
  let lr=2;for(let r=1;r<upper.length;r++){const injected=[];for(let i=0;i<upper[r].length;i++)injected.push(match(prefix+' Lower R'+lr+' P'+(i+1),W(lower[i]),L(upper[r][upper[r].length-1-i]),'lower'+lr));lower=injected;lr++;if(r<upper.length-1){const merged=[];for(let i=0;i<lower.length;i+=2)merged.push(match(prefix+' Lower R'+lr+' P'+(i/2+1),W(lower[i]),W(lower[i+1]),'lower'+lr));lower=merged;lr++;}}
 }
 const final=match(prefix+' Grand Final',W(upper.at(-1)[0]),ids.length===2?L(lower[0]):W(lower[0]),'grand-final');
 match(prefix+' Reset Final (if required)',{kind:'reset_final_a',ref:final},{kind:'reset_final_b',ref:final},'reset-final');
 return{fixtures,slots,note:'Double elimination: two losses eliminate a team. Grand Final Team A is upper-bracket champion; Team B is lower-bracket champion. Reset Final resolves only if Team B wins Grand Final. Otherwise reset stays unused/TBD. Approved decisive results required; no byes or automatic match order/times.'};
}
