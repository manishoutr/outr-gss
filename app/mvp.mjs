import Cricket from './engine.js';
export const MVP_RULES={version:'bijay-mvp-v1',bands:'highest only; not stacked',potm:'B+W+F, no circular award bonus',tournament:'sum of match B+W+F plus 15 for each published POTM',optionalBonuses:'not enabled',missing:'unrecorded fielder or run-out type earns no fielding credit; shown as incomplete'};
export function cricketMvp(state){
 if(!state||!state.config||!Array.isArray(state.teams)||state.teams.length!==2||!Array.isArray(state.innings))return{rows:[],warnings:['Invalid recorded cricket state'],leaders:[]};
 const rows=new Map(),warnings=[];
 const player=(team,name)=>{const list=state.teams[team]?.players;if(typeof name!=='string'||!name||!Array.isArray(list)||list.filter(n=>n.toLowerCase()===name.toLowerCase()).length!==1){warnings.push('Unresolved player attribution');return null;}const k=team+':'+name.toLowerCase();if(!rows.has(k))rows.set(k,{teamIndex:team,team:state.teams[team].name,name,batting:0,bowling:0,fielding:0,points:0,detail:[]});return rows.get(k)};
 const add=(p,kind,points,label)=>{if(p){p[kind]+=points;p.detail.push({rule:label,points})}};
 for(const inn of state.innings){
  if(inn.superOver)continue; // regulation innings only, explicitly disclosed
  if(!Array.isArray(inn.deliveries)||inn.deliveries.some(d=>!d||typeof d.striker!=='string'||typeof d.bowler!=='string'||!Number.isFinite(d.batRuns)||!Number.isFinite(d.extraRuns)||d.batRuns<0||d.extraRuns<0)||![0,1].includes(inn.battingTeam)){warnings.push('Invalid recorded innings');continue;}
  const bat=inn.battingTeam,bowl=1-bat,sc=Cricket.scorecard(state.config,inn),ms=Cricket.matchStats(state.config,inn);
  for(const [name,st]of Object.entries(sc.batsmen)){
   const p=player(bat,name),ds=inn.deliveries.filter(d=>d.striker===name),fours=ds.filter(d=>d.batRuns===4).length,sixes=ds.filter(d=>d.batRuns===6).length;
   add(p,'batting',st.runs,'runs');add(p,'batting',fours+2*sixes,'boundary bonuses');
   const milestone=st.runs>=100?20:st.runs>=50?10:st.runs>=30?5:0;add(p,'batting',milestone,'highest milestone');
   add(p,'batting',st.balls>=10?(st.runs*100/st.balls>=200?10:st.runs*100/st.balls>=150?5:0):0,'highest strike-rate band');
   if(st.runs===0&&st.out&&st.out!=='retired hurt')add(p,'batting',-5,'dismissed duck');
  }
  for(const[name,st]of Object.entries(sc.bowlers)){
   const p=player(bowl,name),bonus=inn.deliveries.filter(d=>d.bowler===name&&d.wicket&&['bowled','lbw'].includes(d.wicket.type)).length;
   add(p,'bowling',st.wickets*20,'credited wickets');add(p,'bowling',bonus*5,'bowled/LBW bonus');add(p,'bowling',(ms.maidens[name]||0)*12,'maidens');
   add(p,'bowling',st.wickets>=5?25:st.wickets>=4?15:st.wickets>=3?10:0,'highest haul band');
   const econ=st.legalBalls?st.runs*state.config.ballsPerOver/st.legalBalls:Infinity;
   add(p,'bowling',st.legalBalls>=2*state.config.ballsPerOver?(econ<=4?10:econ<=5?5:0):0,'highest economy band');
  }
  for(const d of inn.deliveries){const w=d.wicket;if(!w||!['caught','stumped','run out'].includes(w.type))continue;
   if(typeof w.fielder!=='string'||!w.fielder.trim()){warnings.push('Fielding detail not recorded');continue;}
   const p=player(bowl,w.fielder);
   if(w.type==='caught')add(p,'fielding',8,'catch');
   else if(w.type==='stumped')add(p,'fielding',12,'stumping');
   else if(w.runoutType==='direct')add(p,'fielding',12,'direct run-out');
   else if(w.runoutType==='assisted')add(p,'fielding',6,'assisted run-out');
   else warnings.push('Run-out direct/assisted type not recorded');
  }
 }
 const out=[...rows.values()];out.forEach(p=>p.points=p.batting+p.bowling+p.fielding);out.sort((a,b)=>b.points-a.points||a.teamIndex-b.teamIndex||a.name.localeCompare(b.name));
 return{rules:MVP_RULES,rows:out,leaders:out.length?out.filter(p=>p.points===out[0].points).map(p=>({name:p.name,team:p.team,teamIndex:p.teamIndex,points:p.points})):[],warnings:[...new Set(warnings)],scope:'Regulation innings only; super overs excluded. Recorded performance only.'};
}
