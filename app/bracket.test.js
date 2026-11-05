/* Items 86/87: bracket slot resolution - never guessed, unresolved stays TBD. */
const B = require('./bracket.js');
let n = 0, bad = 0;
function ok(cond, name) { n++; if (!cond) { bad++; console.error('FAIL', name); } }
function eq(a, b, name) { ok(JSON.stringify(a) === JSON.stringify(b), name + ' (got ' + JSON.stringify(a) + ')'); }

const rows = [
  { team: 'Tigers', pts: 6, nrr: 1.2, w: 3 },
  { team: 'Lions', pts: 6, nrr: 0.8, w: 3 },
  { team: 'Sharks', pts: 4, nrr: 0.5, w: 2 },
  { team: 'Bears', pts: 4, nrr: 0.5, w: 2 }
];

/* orderPool: pts first, nrr breaks the 6-pt tie; 4-pt pair tied on everything but alpha */
const o1 = B.orderPool(rows, ['pts', 'nrr']);
eq(o1.map(r => r.team), ['Tigers', 'Lions', 'Sharks', 'Bears'], 'pts+nrr ordering');
eq(o1[0].tiedRank, false, 'rank1 decided');
eq(o1[1].tiedRank, false, 'rank2 decided by nrr');
eq(o1[2].tiedRank, true, 'rank3 tied under pts+nrr');
const o2 = B.orderPool(rows, ['pts', 'nrr', 'alpha']);
eq(o2[2].tiedRank, false, 'alpha settles the 4-pt pair when configured');

const pools = { A: { complete: true, order: o1 }, B: { complete: false, order: o1 } };
const teams = rows.map(r => r.team);
const fixtures = {
  SF1: { status: 'completed', winner: 'Tigers', loser: 'Lions' },
  SF2: { status: 'live', winner: null, loser: null },
  SF3: { status: 'completed', winner: null, loser: null }
};

eq(B.resolveSlot({ source_kind: 'pool_rank', source_ref: 'A:1' }, { pools, teams }), { team: 'Tigers' }, 'pool A rank 1');
eq(B.resolveSlot({ source_kind: 'pool_rank', source_ref: 'A:3' }, { pools, teams }).unresolved, 'pool A rank 3 still tied under the configured rules', 'tied rank unresolved');
eq(B.resolveSlot({ source_kind: 'pool_rank', source_ref: 'B:1' }, { pools, teams }).unresolved, 'pool B matches not all completed', 'incomplete pool unresolved');
eq(B.resolveSlot({ source_kind: 'pool_rank', source_ref: 'C:1' }, { pools, teams }).unresolved, 'pool C standings not available', 'missing pool unresolved');
eq(B.resolveSlot({ source_kind: 'pool_rank', source_ref: 'A:9' }, { pools, teams }).unresolved, 'pool A has no rank 9', 'out-of-range rank unresolved');
eq(B.resolveSlot({ source_kind: 'fixture_winner', source_ref: 'SF1' }, { fixtures, teams }), { team: 'Tigers' }, 'fixture winner');
eq(B.resolveSlot({ source_kind: 'fixture_loser', source_ref: 'SF1' }, { fixtures, teams }), { team: 'Lions' }, 'fixture loser');
ok(!!B.resolveSlot({ source_kind: 'fixture_winner', source_ref: 'SF2' }, { fixtures, teams }).unresolved, 'live fixture unresolved');
ok(!!B.resolveSlot({ source_kind: 'fixture_winner', source_ref: 'SF3' }, { fixtures, teams }).unresolved, 'completed no-winner (NR/tie) unresolved');
ok(!!B.resolveSlot({ source_kind: 'fixture_winner', source_ref: 'ZZ' }, { fixtures, teams }).unresolved, 'missing fixture unresolved');
eq(B.resolveSlot({ source_kind: 'manual', source_ref: 'Bears' }, { teams }), { team: 'Bears' }, 'manual valid team');
ok(!!B.resolveSlot({ source_kind: 'manual', source_ref: 'Ghosts' }, { teams }).unresolved, 'manual unknown team unresolved');
ok(!!B.resolveSlot({}, { pools, teams }).unresolved, 'no mapping configured -> unresolved (never guessed)');
ok(!!B.resolveSlot({ source_kind: 'random', source_ref: 'A:1' }, { pools, teams }).unresolved, 'unknown kind unresolved');
ok(B.validRules(['pts', 'nrr', 'wins', 'alpha']), 'all supported rules valid');
ok(!B.validRules(['pts', 'h2h']), 'h2h not offered yet');
ok(!B.validRules([]), 'empty rules invalid');

/* planFills: explicit destination side survives resolution (Main release review) */
var row = function (stage, slot, side, resolved) { return { stage: stage, slot: slot, side: side, fixture_label: 'Semi final 1', resolved: resolved || null }; };
var fxEmpty = { team_a: null, team_b: null };
var pf = B.planFills([row('semi', 'SF1-A', 'a', 'Tigers'), row('semi', 'SF1-B', 'b', 'Bears')], fxEmpty);
eq([pf.setA, pf.setB], ['Tigers', 'Bears'], 'both resolved, both empty -> both set on their own sides');
pf = B.planFills([row('semi', 'SF1-A', 'a', null), row('semi', 'SF1-B', 'b', 'Bears')], fxEmpty);
eq([pf.setA, pf.setB], [null, 'Bears'], 'A unresolved, B resolved -> B fills team_b, never shifts into team_a');
pf = B.planFills([row('semi', 'SF1-A', 'a', 'Tigers'), row('semi', 'SF1-B', 'b', null)], fxEmpty);
eq([pf.setA, pf.setB], ['Tigers', null], 'B unresolved, A resolved -> only team_a fills');
pf = B.planFills([row('semi', 'SF1-B', 'b', 'Bears')], { team_a: 'tid-x', team_b: null });
eq([pf.setA, pf.setB], [null, 'Bears'], 'team_a already set + only B mapped -> team_b fills, team_a untouched');
pf = B.planFills([row('semi', 'SF1-A', 'a', 'Tigers')], { team_a: 'tid-x', team_b: null });
eq([pf.setA, pf.setB], [null, null], 'mapped side already set -> nothing to fill (never overwritten)');
ok(!!B.planFills([row('semi', 'SF1-A', 'a', 'Tigers'), row('semi', 'SF1-B', 'b', 'tigers')], fxEmpty).error, 'same team on both sides (case-insensitive) -> rejected');
ok(!!B.planFills([row('semi', 'SF1-A', 'a', 'Tigers'), row('semi', 'SF1-A2', 'a', 'Bears')], fxEmpty).error, 'two slots feeding the same side -> rejected, never positionally truncated');
ok(!!B.planFills([row('semi', 'SF1-A', '', 'Tigers')], fxEmpty).error, 'slot without a destination side -> rejected');

/* r3: effective-opponent guard + ambiguous source labels (Main release review r3) */
var rowId = function (stage, slot, side, resolved, rid) { return { stage: stage, slot: slot, side: side, fixture_label: 'Semi final 1', resolved: resolved || null, resolved_id: rid || null }; };
ok(!!B.planFills([rowId('semi', 'SF1-B', 'b', 'Tigers', 'tid-tigers')], { team_a: 'tid-tigers', team_b: null }).error, 'team_a already Tigers + B resolves Tigers -> rejected (effective pairing, id-level)');
ok(!!B.planFills([rowId('semi', 'SF1-A', 'a', 'Bears', 'tid-bears')], { team_a: null, team_b: 'tid-bears' }).error, 'team_b already Bears + A resolves Bears -> rejected');
ok(!B.planFills([rowId('semi', 'SF1-B', 'b', 'Bears', 'tid-bears')], { team_a: 'tid-tigers', team_b: null }).error, 'different existing opponent -> allowed');
ok(!!B.resolveSlot({ source_kind: 'fixture_winner', source_ref: 'Semi final 0' }, { fixtures: { 'Semi final 0': { ambiguous: 2, status: null, winner: null, loser: null } }, teams }).unresolved, 'duplicate source label -> unresolved, never last-write-wins');

console.log(bad ? bad + ' FAILURES of ' + n : 'OK ' + n + ' assertions');
process.exit(bad ? 1 : 0);
