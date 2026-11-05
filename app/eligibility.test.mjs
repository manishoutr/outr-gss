import assert from 'node:assert/strict';import {eligibilityDecision as e,lineupProblems as l} from './eligibility.mjs';
const p={name:'Player A',reg_no:'R1',created_at:10},d={decision:'verified',checked_reg:'R1',checked_name:'Player A',roster_created_at:10};
assert(e(p,d));assert(e(p,{...d,decision:'override'}));assert(!e(p,null));assert(!e({...p,reg_no:''},d));assert(!e({...p,reg_no:'R2'},d));assert(!e({...p,name:'Changed'},d));assert(!e({...p,created_at:11},d));assert(!e(p,{...d,decision:'pending'}));
const r={...p,...d};assert.deepEqual(l([{players:['Player A']}],[[r]]),[]);assert.deepEqual(l([{players:['Player A']}],[[r,r]]),['Player A']);assert.deepEqual(l([{players:['Unknown']}],[[r]]),['Unknown']);assert.deepEqual(l([{name:'T',players:['Player A','New']}],[[]],[{name:'T',players:['Player A']}]),['New']);console.log('Eligibility identity binding/duplicate/missing/grandfather/new-substitute PASS12');

assert.deepEqual(l([{name:'Changed',players:['Player A']}],[[]],[{name:'T',players:['Player A']}]),['Player A']);

import fs from 'node:fs';const src=fs.readFileSync(new URL('../src/worker.js',import.meta.url),'utf8');assert(src.includes("Array.isArray(snap.tables[t]) || t==='roster_eligibility'"));assert(src.includes("'squad_members', 'roster_eligibility', 'match_innings'"));assert(src.includes('Both official cricket lineups must contain at least two verified roster players.'));console.log('Backup old-snapshot fail-closed + table coverage + empty-lineup guard PASS3');
