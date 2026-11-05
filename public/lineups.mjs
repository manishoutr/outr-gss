import{eligibilityDecision}from'./eligibility.mjs';
export const LINEUP_SPORTS=['badminton','volleyball','tabletennis','basketball','kabaddi','khokho'];
/* Forward-only participating squad IDs. Not on-court positions or per-point attribution. */
export function participantProblems(sides,rosters,previous){
 const errors=[];if(!Array.isArray(sides)||sides.length!==2)return['Two recorded team lineups required'];
 const all=[];sides.forEach((s,i)=>{const p=previous&&previous[i],same=p&&s&&p.rosterTeamId===s.rosterTeamId&&p.name===s.name;const old=same&&Array.isArray(p.playerIds)?p.playerIds:[];
 if(!s||typeof s.rosterTeamId!=='string'||!s.rosterTeamId||!Array.isArray(s.playerIds)||!s.playerIds.length){errors.push('Side '+(i+1)+': select a roster team and participating players');return;}
 if(new Set(s.playerIds).size!==s.playerIds.length)errors.push('Side '+(i+1)+': duplicate player IDs');
 s.playerIds.forEach(id=>{all.push(id);if(typeof id!=='string'||!id){errors.push('Invalid player ID');return;}if(old.includes(id))return;const found=(rosters[i]||[]).filter(p=>p.id===id);if(found.length!==1||!eligibilityDecision(found[0],found[0]))errors.push('Side '+(i+1)+': unverified or missing player '+id);});
 });if(sides[0]&&sides[1]&&sides[0].rosterTeamId===sides[1].rosterTeamId)errors.push('Both sides cannot use one roster team');if(new Set(all).size!==all.length)errors.push('A player cannot be on both sides');return errors;
}
