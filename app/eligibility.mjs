/* An organizer's recorded roster decision, never an identity inference. */
export function eligibilityDecision(player, decision) {
 return !!(player && decision && ['verified','override'].includes(decision.decision) &&
 String(player.reg_no||'').trim() && decision.checked_reg===String(player.reg_no).trim() &&
 decision.checked_name===player.name && decision.roster_created_at===player.created_at);
}
export function lineupProblems(teams, rosters, previous) {
 const errors=[];
 teams.forEach((t,i)=>{
  const names=Array.isArray(t.players)?t.players:[];
  const old=previous&&previous[i];
  const same=old && old.name===t.name && (old.rosterTeamId||null)===(t.rosterTeamId||null);
  const before=same && Array.isArray(old.players)?old.players:[];
  names.forEach(name=>{
   if(before.includes(name))return; // prior accepted lineup is not rewritten
   const found=(rosters[i]||[]).filter(p=>String(p.name).toLowerCase()===String(name).toLowerCase());
   if(found.length!==1 || !eligibilityDecision(found[0],found[0]))errors.push(String(name));
  });
 });
 return errors;
}
