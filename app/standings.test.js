/* Edge-case tests for points table + NRR. Run: node standings.test.js */
var S = require('./standings.js');
var E = require('./engine.js');
var TEAMS = [{ name: 'Alpha', pool: 'A' }, { name: 'Beta', pool: 'A' }, { name: 'Gamma', pool: 'A' }];
var cfg6 = { oversPerInnings: 10, ballsPerOver: 6, playersPerSide: 11, wideRuns: 1, noBallRuns: 1, wideReball: true, noBallReball: true };

function innings(battingTeam, runs, balls, wkts, oversLimit) {
  // synthetic innings: one ball per run + dot balls + wickets as needed
  var inn = { number: 1, battingTeam: battingTeam, bowlingTeam: 1 - battingTeam, oversLimit: oversLimit != null ? oversLimit : null, deliveries: [], status: 'complete' };
  var left = runs;
  for (var i = 0; i < balls; i++) {
    var d = { seq: i + 1, batRuns: 0, extraType: null, extraRuns: 0, wicket: null };
    if (left >= 6) { d.batRuns = 6; left -= 6; }
    else if (left > 0) { d.batRuns = left; left = 0; }
    inn.deliveries.push(d);
  }
  for (var w = 0; w < wkts; w++) inn.deliveries[w].wicket = { type: 'bowled', batsmanOut: 'X' + w };
  return inn;
}
function match(n0, n1, inn1, inn2, result, context) {
  return { state: { config: cfg6, teams: [{ name: n0 }, { name: n1 }], innings: inn2 ? [inn1, inn2] : [inn1], status: 'completed', result: result, context: context } };
}
var fails = 0;
function eq(got, want, label) {
  if (Math.abs(got - want) < 0.0005) console.log('ok', label);
  else { console.log('FAIL', label, 'got', got, 'want', want); fails++; }
}

// 1. basic defend: Alpha 120 off 20 ov (all-out at 10 overs quota -> full quota), Beta 100 off 10 overs
var m1 = match('Alpha', 'Beta',
  innings(0, 120, 48, 10),              // Alpha all out for 120 in 8 ov -> counted as 10 ov (all-out rule)
  innings(1, 100, 60, 3),               // Beta 100/3 off full 10 ov
  { winner: 0, margin: '20 runs', type: 'defend' }, 'pool');
var rows = S.compute([m1], TEAMS, E);
eq(rows.Alpha.of, 10, 'all-out counts full quota overs');
eq(rows.Alpha.nrr, 12 - 10, 'Alpha NRR 120/10 - 100/10 = +2.000');
eq(rows.Beta.nrr, 10 - 12, 'Beta NRR mirror -2.000');
eq(rows.Alpha.pts, 2, 'win = 2 pts');

// 2. early chase: Beta reaches 101 in 7.3 overs (45 balls) -> actual overs faced count
var m2 = match('Alpha', 'Beta',
  innings(0, 100, 60, 2),
  innings(1, 101, 45, 1),
  { winner: 1, margin: '9 wickets', type: 'chase' }, 'pool');
rows = S.compute([m2], TEAMS, E);
eq(rows.Beta.of, 7.5, 'early chase counts actual 7.5 overs');
eq(rows.Beta.nrr, 101 / 7.5 - 100 / 10, 'Beta NRR with early chase');

// 3. non-whole overs: Alpha 87 off 9.4 overs (58 balls)
var m3 = match('Alpha', 'Gamma',
  innings(0, 87, 58, 4),
  innings(1, 60, 60, 5),
  { winner: 0, margin: '27 runs', type: 'defend' }, 'pool');
rows = S.compute([m3], TEAMS, E);
eq(rows.Alpha.of, 58 / 6, 'non-whole overs 9.4 = 58/6');
eq(rows.Alpha.nrr, 87 / (58 / 6) - 60 / 10, 'NRR with partial over');

// 4. tie: 1 pt each, both count in NRR
var m4 = match('Alpha', 'Beta',
  innings(0, 90, 60, 3), innings(1, 90, 60, 6),
  { winner: null, margin: 'tie', type: 'tie' }, 'pool');
rows = S.compute([m4], TEAMS, E);
eq(rows.Alpha.pts, 1, 'tie = 1 pt'); eq(rows.Alpha.t, 1, 'tie counted');
eq(rows.Alpha.nrr, 0, 'tie NRR zero mirror');

// 5. no-result: 1 pt each, excluded from NRR (p counts, of stays 0)
var m5 = match('Alpha', 'Beta',
  innings(0, 90, 60, 3), null,
  { type: 'nr' }, 'pool');
rows = S.compute([m5], TEAMS, E);
eq(rows.Alpha.pts, 1, 'NR = 1 pt'); eq(rows.Alpha.nr, 1, 'NR counted');
eq(rows.Alpha.nrr, 0, 'NR excluded from NRR');
eq(rows.Alpha.p, 1, 'NR counts as played');

// 6. shortened match: 5-over quota (oversLimit on innings)
var cfgShort = Object.assign({}, cfg6, { oversPerInnings: 5 });
var short = { state: { config: cfgShort, teams: [{ name: 'Alpha' }, { name: 'Beta' }],
  innings: [innings(0, 60, 30, 1), innings(1, 45, 30, 4)], status: 'completed', result: { winner: 0, margin: '15 runs', type: 'defend' }, context: 'pool' } };
rows = S.compute([short], TEAMS, E);
eq(rows.Alpha.nrr, 12 - 9, 'shortened 5-over match NRR +3.000');

// 7. aggregation across matches is total-based, not averaged
rows = S.compute([m1, m3], TEAMS, E);
eq(rows.Alpha.nrr, (120 + 87) / (10 + 58 / 6) - (100 + 60) / (10 + 10), 'aggregated across matches (not averaged)');

// 8. practice / knockout / missing-context matches excluded; non-tournament teams excluded
var m8 = match('Alpha', 'Beta', innings(0, 50, 30, 1), innings(1, 40, 30, 2), { winner: 0, margin: '10 runs', type: 'defend' }, 'practice');
var m9 = match('Alpha', 'Beta', innings(0, 50, 30, 1), innings(1, 40, 30, 2), { winner: 0, margin: '10 runs', type: 'defend' }, 'knockout');
var m10 = match('Alpha', 'Beta', innings(0, 50, 30, 1), innings(1, 40, 30, 2), { winner: 0, margin: '10 runs', type: 'defend' }, undefined);
var m11 = match('Alpha', 'Outsiders', innings(0, 50, 30, 1), innings(1, 40, 30, 2), { winner: 0, margin: '10 runs', type: 'defend' }, 'pool');
rows = S.compute([m8, m9, m10, m11], TEAMS, E);
eq(rows.Alpha.p, 0, 'practice/knockout/legacy-context and non-tournament matches excluded');

// 9. tie-break: NRR first when level on points
rows = S.compute([m1], TEAMS, E);
var sorted = S.sortPool(rows, ['Alpha', 'Beta', 'Gamma']);
if (sorted[0].name === 'Alpha' && sorted[1].name === 'Gamma' && sorted[2].name === 'Beta') console.log('ok sort: pts then NRR (Gamma 0.000 above Beta -2.000)');
else { console.log('FAIL sort'); fails++; }

if (fails) { console.log(fails + ' FAILURES'); process.exit(1); }
console.log('ALL STANDINGS TESTS PASS');

// super over excluded from NRR
{
  const E = require('./engine.js');
  const S = require('./standings.js');
  const A = ['A1','A2','A3'], B = ['B1','B2','B3'];
  const m = E.newMatch({ oversPerInnings: 1, playersPerSide: 3 }, { name: 'Alpha', players: A }, { name: 'Beta', players: B });
  m.context = 'pool';
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  for (let i = 0; i < 6; i++) E.applyDelivery(m, { batRuns: 1 });   // Alpha 6/0 off 1
  E.startInnings(m, 1, 'B1', 'B2', 'A1');
  for (let i = 0; i < 6; i++) E.applyDelivery(m, { batRuns: 1 });   // Beta 6/0 off 1 - tie
  E.startSuperOver(m, 1, 'B1', 'B2', 'A1');
  for (let i = 0; i < 6; i++) E.applyDelivery(m, { batRuns: 4 });   // Beta 24 in the super over
  E.startInnings(m, 0, 'A1', 'A2', 'B1');                          // auto-flagged super over
  for (let i = 0; i < 6; i++) E.applyDelivery(m, { batRuns: 0 });   // Alpha 0 - Beta wins super over
  if (!m.result || m.result.type !== 'super-over') throw new Error('expected super-over result, got ' + JSON.stringify(m.result));
  const rows = S.compute([m], [{ name: 'Alpha', pool: 'A' }, { name: 'Beta', pool: 'A' }], E);
  const ra = rows['Alpha'], rb = rows['Beta'];
  if (rb.w !== 1 || ra.l !== 1) throw new Error('super over winner not credited: ' + JSON.stringify(rows));
  if (ra.nrr !== 0 || rb.nrr !== 0) throw new Error('super over polluted NRR: ' + ra.nrr + ' / ' + rb.nrr);
  console.log('super-over NRR exclusion OK');
}

/* item 91: admin-configured points-table tie-breakers */
{
  const tbl = [
    { team: 'Alpha', pts: 4, w: 1, nrr: 0.5 },
    { team: 'Beta', pts: 4, w: 2, nrr: 0.5 },
    { team: 'Gamma', pts: 6, w: 3, nrr: -0.2 },
    { team: 'Delta', pts: 4, w: 1, nrr: 0.8 }
  ];
  const names = (t) => t.map((r) => r.team).join(',');
  /* default: points then NRR */
  const d = S.sortTable(tbl.map((r) => Object.assign({}, r)), null);
  if (names(d) !== 'Gamma,Delta,Alpha,Beta') throw new Error('default nrr order wrong: ' + names(d));
  /* NRR first (fixed), wins second: Beta (2 wins) ahead of Delta (better nrr loses to nrr rule first? no - nrr ties at 0.5, wins breaks) */
  const w = S.sortTable(tbl.map((r) => Object.assign({}, r)), ['nrr', 'wins']);
  if (names(w) !== 'Gamma,Delta,Beta,Alpha') throw new Error('nrr-then-wins order wrong: ' + names(w));
  /* points still rank first */
  if (w[0].team !== 'Gamma') throw new Error('points priority broken');
  /* validation: NRR fixed first; reject unknown, duplicate, empty, non-array, nrr-not-first */
  if (S.validTiebreakers(['h2h']).ok) throw new Error('h2h must be rejected');
  if (S.validTiebreakers(['wins', 'wins']).ok) throw new Error('duplicate must be rejected');
  if (S.validTiebreakers([]).ok) throw new Error('empty must be rejected');
  if (S.validTiebreakers('nrr').ok) throw new Error('non-array must be rejected');
  if (S.validTiebreakers(['wins', 'nrr']).ok) throw new Error('wins before nrr must be rejected (spec fixes nrr second)');
  if (S.validTiebreakers(['wins']).ok) throw new Error('wins alone must be rejected (spec fixes nrr second)');
  if (!S.validTiebreakers(null).ok || S.validTiebreakers(null).rules !== null) throw new Error('null must mean default');
  if (!S.validTiebreakers(['nrr', 'wins']).ok) throw new Error('valid order rejected');
  console.log('tiebreakers OK');
}
