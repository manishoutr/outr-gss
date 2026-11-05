const E = require('./engine.js');
const assert = require('assert');

function mkMatch(cfg) {
  const m = E.newMatch(Object.assign({ oversPerInnings: 2, ballsPerOver: 6, playersPerSide: 11 }, cfg || {}),
    { name: 'Team A', players: ['A1','A2','A3','A4','A5','A6','A7','A8','A9','A10','A11'] },
    { name: 'Team B', players: ['B1','B2','B3','B4','B5','B6','B7','B8','B9','B10','B11'] });
  return m;
}

// 1. config requires overs
assert.throws(() => E.newMatch({}, {name:'X',players:[]}, {name:'Y',players:[]}), /oversPerInnings/);

// 2. basic scoring + strike rotation + over completion
{
  const m = mkMatch();
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  E.applyDelivery(m, { batRuns: 1 });
  let inn = m.innings[0];
  assert.strictEqual(inn.striker, 'A2', 'odd run rotates strike');
  E.applyDelivery(m, { batRuns: 4 });
  assert.strictEqual(inn.striker, 'A2', 'boundary keeps strike');
  assert.strictEqual(E.teamRuns(inn), 5);
  E.applyDelivery(m, { batRuns: 0 });
  E.applyDelivery(m, { batRuns: 0 });
  E.applyDelivery(m, { batRuns: 0 });
  E.applyDelivery(m, { batRuns: 0 });
  assert.strictEqual(inn.currentBowler, null, 'over complete after 6 legal balls -> next bowler needed');
  assert.strictEqual(inn.striker, 'A1', 'end-of-over swap');
  assert.strictEqual(E.oversStr(m.config, inn), '1.0');
  E.setNextBowler(m, 'B2');
  E.applyDelivery(m, { batRuns: 0 });
  E.applyDelivery(m, { extraType: 'wide' }); // wide: not legal
  assert.strictEqual(E.legalBallCount(m.config, inn), 7, 'wide does not add a legal ball');
  assert.strictEqual(E.teamRuns(inn), 6);
  E.applyDelivery(m, { extraType: 'noball', batRuns: 2 });
  assert.strictEqual(E.legalBallCount(m.config, inn), 7, 'no-ball does not add a legal ball');
  assert.strictEqual(E.teamRuns(inn), 9, 'no-ball penalty + bat runs');
  for (let i = 0; i < 5; i++) E.applyDelivery(m, { batRuns: 0 });
  assert.strictEqual(E.inningsComplete(m.config, inn), true, '2 overs done');
  assert.strictEqual(inn.status, 'complete');
}

// 3. wicket + new batsman + scorecard stats
{
  const m = mkMatch();
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  E.applyDelivery(m, { batRuns: 6 });
  E.applyDelivery(m, { wicket: { type: 'bowled', batsmanOut: 'A1' } });
  assert.strictEqual(m.innings[0].striker, null, 'striker slot open after wicket');
  E.setNewBatsman(m, 'A3');
  assert.strictEqual(m.innings[0].striker, 'A3');
  const sc = E.scorecard(m.config, m.innings[0]);
  assert.strictEqual(sc.batsmen['A1'].runs, 6);
  assert.strictEqual(sc.batsmen['A1'].out, 'bowled');
  assert.strictEqual(sc.bowlers['B1'].wickets, 1);
  assert.strictEqual(sc.fallOfWickets.length, 1);
  assert.strictEqual(sc.fallOfWickets[0].score, 6);
}

// 4. undo restores pre-ball state
{
  const m = mkMatch();
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  E.applyDelivery(m, { batRuns: 1 });
  const undone = E.undoLast(m);
  assert.strictEqual(undone.batRuns, 1);
  assert.strictEqual(E.teamRuns(m.innings[0]), 0);
  assert.strictEqual(m.innings[0].striker, 'A1', 'undo restores strike');
}

// 5. chase result math (no rain rule; target = runs + 1)
{
  const m = mkMatch();
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  for (let i = 0; i < 12; i++) E.applyDelivery(m, { batRuns: 4 }); // 48
  E.startInnings(m, 1, 'B1', 'B2', 'A1');
  for (let i = 0; i < 11; i++) E.applyDelivery(m, { batRuns: 4 }); // 44
  E.applyDelivery(m, { batRuns: 6 }); // 50 -> chase complete at 49; last ball pushes past
  if (m.innings[1].status !== 'complete') {
    // innings only closes on overs/wickets; chase win detected via result check on completion
  }
  // force remaining balls if needed
  while (m.innings[1].status === 'live') E.applyDelivery(m, { batRuns: 0 });
  assert.strictEqual(m.status, 'completed');
  assert.strictEqual(m.result.type === 'chase' || m.result.type === 'defend', true);
}

// 6. bowler figures: byes don't count against bowler, wides do
{
  const m = mkMatch();
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  E.applyDelivery(m, { extraType: 'bye', additionalRuns: 2 });
  E.applyDelivery(m, { extraType: 'wide', additionalRuns: 1 });
  const sc = E.scorecard(m.config, m.innings[0]);
  assert.strictEqual(sc.bowlers['B1'].runs, 2, 'wide penalty + wide additional run against bowler; byes excluded');
  assert.strictEqual(E.teamRuns(m.innings[0]), 4);
}

// 7. overs are locked after match start: no edit path exists
assert.strictEqual(E.setOversLimit, undefined, 'no overs-edit path is exposed');
{
  const m = mkMatch();
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  assert.strictEqual(m.innings[0].oversLimit, 2, 'limit fixed from setup config');
}

console.log('ALL ENGINE TESTS PASS');

// chase won before overs exhausted ends the match
(function () {
  var E = require('./engine.js');
  var A = ['A1','A2','A3'], B = ['B1','B2','B3'];
  var m = E.newMatch({ oversPerInnings: 5, ballsPerOver: 6, playersPerSide: 3, wideRuns: 1, noBallRuns: 1, wideReball: true, noBallReball: true }, { name: 'A', players: A }, { name: 'B', players: B });
  E.startInnings(m, 0, 'A1', 'A2', 'B3');
  for (var i = 0; i < 12; i++) E.applyDelivery(m, { batRuns: 1 });   // A: 12 off 2 overs
  E.setNextBowler(m, 'B2');
  for (var j = 0; j < 18; j++) E.applyDelivery(m, { batRuns: 1 });   // A all overs: 30
  if (m.innings[0].status !== 'complete') throw new Error('inn1 not complete');
  E.startInnings(m, 1, 'B1', 'B2', 'A3');
  for (var k = 0; k < 6; k++) E.applyDelivery(m, { batRuns: 6 });    // B: 36 off 1 over - target passed
  if (m.status !== 'completed') throw new Error('chase did not end match');
  if (m.result.winner !== 1 || m.result.type !== 'chase') throw new Error('wrong chase result: ' + JSON.stringify(m.result));
  console.log('chase-end test OK:', JSON.stringify(m.result));
})();

// 8. free hit: only run out counts; wide/noball extends it
{
  const m = E.newMatch({ oversPerInnings: 2, playersPerSide: 3, freeHit: true }, { name: 'A', players: ['A1','A2','A3'] }, { name: 'B', players: ['B1','B2','B3'] });
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  E.applyDelivery(m, { extraType: 'noball', batRuns: 1 });           // no-ball -> free hit next
  const d1 = E.applyDelivery(m, { batRuns: 2, wicket: { type: 'bowled', batsmanOut: 'A1' } }); // free hit: bowled cannot stand
  assert.strictEqual(d1.freeHit, true, 'marked free hit');
  assert.strictEqual(d1.wicket, null, 'bowled on a free hit is not out');
  assert.strictEqual(m.innings[0].striker, 'A2', 'strike rotated on the 3 runs total (1 nb bat + 2 bat)? odd swap');
  E.applyDelivery(m, { extraType: 'noball', batRuns: 0 });           // another no-ball: free hit again
  const d2 = E.applyDelivery(m, { batRuns: 0, wicket: { type: 'run out', batsmanOut: 'A1' } });
  assert.strictEqual(d2.freeHit && d2.wicket && d2.wicket.type === 'run out', true, 'run out stands on a free hit');
  console.log('free-hit tests OK');
}
// 8b. free hit off by default
{
  const m = E.newMatch({ oversPerInnings: 2, playersPerSide: 3 }, { name: 'A', players: ['A1','A2','A3'] }, { name: 'B', players: ['B1','B2','B3'] });
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  E.applyDelivery(m, { extraType: 'noball', batRuns: 0 });
  const d = E.applyDelivery(m, { batRuns: 0, wicket: { type: 'bowled', batsmanOut: 'A1' } });
  assert.strictEqual(d.freeHit, undefined, 'no free hit unless configured');
  assert.ok(d.wicket, 'bowled stands when free hit disabled');
  console.log('free-hit-default-off OK');
}
// 9. retired hurt does not count as out and may return; retired out does
{
  const m = E.newMatch({ oversPerInnings: 2, playersPerSide: 3 }, { name: 'A', players: ['A1','A2','A3'] }, { name: 'B', players: ['B1','B2','B3'] });
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  E.retireBatter(m, 'A1', 'retired hurt');
  assert.strictEqual(E.wicketCount(m.innings[0]), 0, 'retired hurt is not a wicket');
  E.setNewBatsman(m, 'A3');
  E.retireBatter(m, 'A2', 'retired out');
  assert.strictEqual(E.wicketCount(m.innings[0]), 1, 'retired out is a wicket');
  assert.deepStrictEqual(E.retiredHurt(m.innings[0]), ['A1'], 'retired hurt offered for return');
  console.log('retirement tests OK');
}
// 10. declaration closes the innings early
{
  const m = E.newMatch({ oversPerInnings: 5, playersPerSide: 3 }, { name: 'A', players: ['A1','A2','A3'] }, { name: 'B', players: ['B1','B2','B3'] });
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  for (let i = 0; i < 6; i++) E.applyDelivery(m, { batRuns: 4 });
  E.declareInnings(m);
  assert.strictEqual(m.innings[0].status, 'declared', 'innings declared after 1 over');
  assert.strictEqual(m.status, 'live', 'match continues to innings 2');
  console.log('declaration test OK');
}
// 11. walkover/forfeit recorded directly
{
  const m = E.newMatch({ oversPerInnings: 5, playersPerSide: 3 }, { name: 'A', players: ['A1','A2','A3'] }, { name: 'B', players: ['B1','B2','B3'] });
  E.recordWalkover(m, 0, 'walkover');
  assert.strictEqual(m.status, 'completed');
  assert.strictEqual(m.result.type, 'walkover');
  console.log('walkover test OK');
}
// 12. super over after a tie
{
  const m = E.newMatch({ oversPerInnings: 1, playersPerSide: 3 }, { name: 'A', players: ['A1','A2','A3'] }, { name: 'B', players: ['B1','B2','B3'] });
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  for (let i = 0; i < 6; i++) E.applyDelivery(m, { batRuns: 1 });
  E.startInnings(m, 1, 'B1', 'B2', 'A1');
  for (let i = 0; i < 6; i++) E.applyDelivery(m, { batRuns: 1 });
  assert.strictEqual(m.result && m.result.type, 'tie', 'tied match');
  E.startSuperOver(m, 1, 'B1', 'B2', 'A1');
  for (let i = 0; i < 6; i++) E.applyDelivery(m, { batRuns: 2 });   // B: 12 in super over
  E.startInnings(m, 0, 'A1', 'A2', 'B1');   // auto-flagged as super over
  for (let i = 0; i < 6; i++) E.applyDelivery(m, { batRuns: 1 });   // A: 6 - lose
  assert.strictEqual(m.result && m.result.type, 'super-over', 'super over decides');
  assert.strictEqual(m.result.winner, 1, 'B wins the super over');
  console.log('super-over test OK');
}

// 13. editDelivery: correct a past ball; totals, positions, completion re-evaluated
{
  const m = E.newMatch({ oversPerInnings: 2, playersPerSide: 3 }, { name: 'A', players: ['A1','A2','A3'] }, { name: 'B', players: ['B1','B2','B3'] });
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  E.applyDelivery(m, { batRuns: 1 });
  E.applyDelivery(m, { batRuns: 0 });
  E.applyDelivery(m, { batRuns: 4 });
  E.editDelivery(m, 0, { batRuns: 2 });                      // ball 1 was a 2, not a 1
  assert.strictEqual(E.teamRuns(m.innings[0]), 6, 'edit updates totals');
  assert.strictEqual(m.innings[0].deliveries[0].edited, true, 'edited flag set');
  assert.strictEqual(m.innings[0].striker, 'A1', 'positions replayed (2+0+4 even: back to A1)');
  // correction from a previous over
  for (let i = 0; i < 6; i++) E.applyDelivery(m, { batRuns: 1 });
  E.setNextBowler(m, 'B2');
  E.applyDelivery(m, { batRuns: 0 });
  E.editDelivery(m, 3, { batRuns: 6 });                      // over-1 ball corrected to a six
  assert.strictEqual(E.teamRuns(m.innings[0]), 17, 'previous-over correction lands');
  // editing in a wrongly-added wicket re-opens the batter slot for re-pick
  const wi = m.innings[0].deliveries.length;                 // index the wicket will get
  E.applyDelivery(m, { batRuns: 0, wicket: { type: 'bowled', batsmanOut: 'A1' } });
  E.setNewBatsman(m, 'A3');
  E.editDelivery(m, wi, { batRuns: 0 });                     // that wicket never happened
  assert.strictEqual(E.wicketCount(m.innings[0]), 0, 'wicket removed by edit');
  console.log('editDelivery tests OK');
}
// 14. completed matches refuse in-scorer edits
{
  const m = E.newMatch({ oversPerInnings: 1, playersPerSide: 3 }, { name: 'A', players: ['A1','A2','A3'] }, { name: 'B', players: ['B1','B2','B3'] });
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  for (let i = 0; i < 6; i++) E.applyDelivery(m, { batRuns: 1 });
  E.startInnings(m, 1, 'B1', 'B2', 'A1');
  for (let i = 0; i < 6 && m.status !== 'completed'; i++) E.applyDelivery(m, { batRuns: 2 });
  assert.strictEqual(m.status, 'completed');
  assert.throws(() => E.editDelivery(m, 0, { batRuns: 3 }), /completed/, 'no in-scorer edits after completion');
  console.log('completed-edit refusal OK');
}

// 15. correction replay preserves scorer choices; conflicts surface
function mk15() {
  const m = E.newMatch({ oversPerInnings: 3, playersPerSide: 4 }, { name: 'A', players: ['A1','A2','A3','A4'] }, { name: 'B', players: ['B1','B2','B3','B4'] });
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  for (let i = 0; i < 6; i++) E.applyDelivery(m, { batRuns: 1 });   // over 1
  E.setNextBowler(m, 'B3');                                       // scorer's bowler choice
  E.applyDelivery(m, { batRuns: 0, wicket: { type: 'bowled', batsmanOut: 'A1' } });
  E.setNewBatsman(m, 'A4', 'nonStriker');                         // scorer's replacement choice (A1 was non-striker after the over)
  E.applyDelivery(m, { batRuns: 2 });
  return m;
}
{
  // a) run-only correction: recorded choices preserved, rotation recomputed
  const m = mk15();
  E.editDelivery(m, 0, { batRuns: 2 });
  const inn = m.innings[0];
  assert.strictEqual(inn.correctionConflict, false, 'no conflict on run edit');
  assert.strictEqual(inn.striker, 'A2', 'rotation recomputed through the preserved pair');
  assert.strictEqual(inn.nonStriker, 'A4', 'recorded replacement batter preserved');
  assert.strictEqual(inn.currentBowler, 'B3', 'recorded next-over bowler preserved');
  assert.strictEqual(E.teamRuns(inn), 9, 'totals recomputed: 2+1+1+1+1+1+0+2');
}
{
  // b) adding a NEW wicket mid-innings: no recorded replacement exists -> surface conflict, slot for re-pick
  const m = mk15();
  E.editDelivery(m, 1, { batRuns: 0, wicket: { type: 'caught', batsmanOut: 'A2' } });
  const inn = m.innings[0];
  assert.strictEqual(inn.correctionConflict, true, 'conflict surfaced');
  assert.ok(inn.striker === null || inn.nonStriker === null, 'a slot is left for explicit re-pick');
}
{
  // c) removing a wicket: outs shrink, recorded choices stay valid, no conflict
  const m = mk15();
  E.editDelivery(m, 6, { batRuns: 0 });                            // the bowled-A1 ball becomes a dot
  const inn = m.innings[0];
  assert.strictEqual(inn.correctionConflict, false, 'no conflict when a wicket is removed');
  assert.strictEqual(E.wicketCount(inn), 0, 'wicket gone');
  assert.ok(inn.striker && inn.nonStriker, 'both batters at the crease');
}
// 16. super over ends at 2 wickets
{
  const m = E.newMatch({ oversPerInnings: 1, playersPerSide: 4 }, { name: 'A', players: ['A1','A2','A3','A4'] }, { name: 'B', players: ['B1','B2','B3','B4'] });
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  for (let i = 0; i < 6; i++) E.applyDelivery(m, { batRuns: 1 });
  E.startInnings(m, 1, 'B1', 'B2', 'A1');
  for (let i = 0; i < 6; i++) E.applyDelivery(m, { batRuns: 1 });
  E.startSuperOver(m, 1, 'B1', 'B2', 'A1');
  E.applyDelivery(m, { batRuns: 1, wicket: { type: 'bowled', batsmanOut: 'B1' } });
  E.setNewBatsman(m, 'B3');
  E.applyDelivery(m, { batRuns: 1, wicket: { type: 'bowled', batsmanOut: 'B2' } });
  assert.strictEqual(m.innings[2].status, 'complete', 'super over ends at 2 wickets after 2 balls');
  console.log('super-over 2-wicket end OK');
}
// 17. same-player innings start refused by the engine
{
  const m = E.newMatch({ oversPerInnings: 1, playersPerSide: 3 }, { name: 'A', players: ['A1','A2','A3'] }, { name: 'B', players: ['B1','B2','B3'] });
  assert.throws(() => E.startInnings(m, 0, 'A1', 'A1', 'B1'), /different players/);
  console.log('same-player guard OK');
}

// 18. partnership + over summary
{
  const m = E.newMatch({ oversPerInnings: 3, playersPerSide: 3 }, { name: 'A', players: ['A1','A2','A3'] }, { name: 'B', players: ['B1','B2','B3'] });
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  for (let i = 0; i < 6; i++) E.applyDelivery(m, { batRuns: 1 });            // over 1: 6
  E.setNextBowler(m, 'B2');
  E.applyDelivery(m, { batRuns: 4 });
  E.applyDelivery(m, { batRuns: 0, wicket: { type: 'bowled', batsmanOut: 'A1' } });
  E.setNewBatsman(m, 'A3');
  E.applyDelivery(m, { batRuns: 2 });
  const p = E.partnership(m.config, m.innings[0]);
  assert.strictEqual(p.runs, 2, 'partnership runs since the wicket');
  assert.strictEqual(p.balls, 1, 'partnership balls since the wicket');
  const os = E.overSummary(m.config, m.innings[0]);
  assert.strictEqual(os.length, 2, 'two overs summarized');
  assert.strictEqual(os[0].runs, 6, 'over 1 = 6 runs');
  assert.strictEqual(os[1].runs, 6, 'over 2 = 4+0+2');
  assert.strictEqual(os[1].wickets, 1, 'over 2 has a wicket');
  console.log('partnership/over-summary tests OK');
}

// 19. corrections preserve the original event verbatim (item 41)
{
  const m = E.newMatch({ oversPerInnings: 2, playersPerSide: 3 }, { name: 'A', players: ['A1','A2','A3'] }, { name: 'B', players: ['B1','B2','B3'] });
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  E.applyDelivery(m, { batRuns: 1 });
  const orig = JSON.parse(JSON.stringify(m.innings[0].deliveries[0]));
  E.editDelivery(m, 0, { batRuns: 4 });
  const cs = m.innings[0].corrections;
  assert.strictEqual(cs.length, 1, 'correction logged');
  assert.strictEqual(cs[0].original.batRuns, 1, 'original event preserved verbatim');
  assert.deepStrictEqual(cs[0].original, orig, 'full original survives unchanged');
  assert.strictEqual(m.innings[0].deliveries[0].edited, true, 'live entry flagged, not hidden');
  E.editDelivery(m, 0, { batRuns: 2 });
  assert.strictEqual(m.innings[0].corrections.length, 2, 'every correction logged, history accumulates');
  console.log('corrections-log tests OK');
}

// 20. retirements reflected in batting stats and FOW
{
  const m = E.newMatch({ oversPerInnings: 2, playersPerSide: 3 }, { name: 'A', players: ['A1','A2','A3'] }, { name: 'B', players: ['B1','B2','B3'] });
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  E.applyDelivery(m, { batRuns: 3 });
  E.retireBatter(m, 'A1', 'retired out');
  const sc = E.scorecard(m.config, m.innings[0]);
  assert.strictEqual(sc.batsmen['A1'].out, 'retired out', 'batter shown retired out');
  assert.strictEqual(sc.fallOfWickets.length, 1, 'retired out in FOW');
  assert.strictEqual(sc.fallOfWickets[0].score, 3, 'FOW score correct');
  assert.strictEqual(sc.fallOfWickets[0].type, 'retired out');
  console.log('retirement-stats tests OK');
}

// 21. FOW over is the wicket's own over, not the current over
{
  const m = E.newMatch({ oversPerInnings: 2, playersPerSide: 3 }, { name: 'A', players: ['A1','A2','A3'] }, { name: 'B', players: ['B1','B2','B3'] });
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  E.applyDelivery(m, { batRuns: 4 });
  E.applyDelivery(m, { batRuns: 1, wicket: { type: 'caught', batsmanOut: 'A2' } });
  E.setNewBatsman(m, 'A3', 'nonStriker');
  E.applyDelivery(m, { batRuns: 6 });
  E.applyDelivery(m, { batRuns: 0 });
  const sc = E.scorecard(m.config, m.innings[0]);
  assert.strictEqual(sc.fallOfWickets[0].overStr, '0.2', 'wicket on the 2nd legal ball shows 0.2, got ' + sc.fallOfWickets[0].overStr);
  assert.strictEqual(sc.fallOfWickets[0].score, 5);
  console.log('fow-over test OK');
}

// item 61: requiredRateSeries - per-over required rate during a chase
{
  const m = mkMatch({ oversPerInnings: 2 });
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  for (let i = 0; i < 12; i++) { E.applyDelivery(m, { batRuns: 1 }); if (i === 5) E.setNextBowler(m, 'B2'); }
  assert.strictEqual(E.requiredRateSeries(m, m.innings[0]), null, 'no series for first innings');
  E.startInnings(m, 1, 'B1', 'B2', 'A1');
  for (let i = 0; i < 6; i++) E.applyDelivery(m, { batRuns: i === 5 ? 4 : 1 });
  const s = E.requiredRateSeries(m, m.innings[1]);
  assert.ok(s && s.target === 13, 'target = first innings + 1, got ' + (s && s.target));
  assert.strictEqual(s.series.length, 1, 'one completed over in the chase');
  assert.strictEqual(s.series[0].over, 1);
  assert.strictEqual(s.series[0].cumRuns, 9);
  assert.strictEqual(s.series[0].rrr, 4, 'need 4 off 6 balls = 4.00, got ' + s.series[0].rrr);
  const fresh = mkMatch({ oversPerInnings: 2 });
  assert.strictEqual(E.requiredRateSeries(fresh, { number: 2 }), null, 'no innings -> null');
}

// item 61: powerplay statistics - only when configured, correct split, done flag
{
  const m = mkMatch({ oversPerInnings: 2, powerplayOvers: 1 });
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  E.applyDelivery(m, { batRuns: 4 }); E.applyDelivery(m, { batRuns: 1 });
  E.applyDelivery(m, { batRuns: 0, wicket: { batsmanOut: 'A1', kind: 'bowled' } });
  E.applyDelivery(m, { batRuns: 6 }); E.applyDelivery(m, { batRuns: 0 }); E.applyDelivery(m, { batRuns: 2 });
  E.setNextBowler(m, 'B2');
  E.applyDelivery(m, { batRuns: 3 });
  const st = E.matchStats(m.config, m.innings[0]);
  assert.ok(st.powerplay, 'powerplay computed when configured');
  assert.strictEqual(st.powerplay.runs, 13, 'pp runs 4+1+0+6+0+2=13, got ' + st.powerplay.runs);
  assert.strictEqual(st.powerplay.wickets, 1);
  assert.strictEqual(st.powerplay.done, true, 'pp complete after 6 legal');
  const m2 = mkMatch({ oversPerInnings: 2 });
  E.startInnings(m2, 0, 'A1', 'A2', 'B1');
  E.applyDelivery(m2, { batRuns: 1 });
  assert.strictEqual(E.matchStats(m2.config, m2.innings[0]).powerplay, null, 'no powerplay when not configured');
  // highest partnership: best stand identifiable from partnerships list
  E.applyDelivery(m, { batRuns: 6 });
  const st2 = E.matchStats(m.config, m.innings[0]);
  const best = Math.max.apply(null, st2.partnerships.map(p => p.runs));
  const bestP = st2.partnerships.filter(p => p.runs === best)[0];
  assert.strictEqual(best, 17, 'best stand 6+0+2+3+6=17 (2nd wicket), got ' + best);
  assert.strictEqual(bestP.wicket, 2);
}
console.log('engine stats tests ok');

// item 61: requiredRateSeries follows the D/L revised target (target change behavior)
{
  const m = mkMatch({ oversPerInnings: 10 });
  m.dls = { g50: 200, innings1: { startOvers: 10, suspensions: [{ atStop: { oversLeft: 5, wicketsLost: 0 }, resumeOversLeft: 2, announcedAt: Date.now() }] } };
  E.startInnings(m, 0, 'A1', 'A2', 'B1');
  m.innings[0].oversLimit = 7;
  for (let i = 0; i < 42; i++) { E.applyDelivery(m, { batRuns: 1 }); if (i % 6 === 5) E.setNextBowler(m, 'B' + (2 + i / 6)); }
  E.startInnings(m, 1, 'B1', 'B2', 'A1');
  m.innings[1].oversLimit = 5;
  for (let i = 0; i < 6; i++) E.applyDelivery(m, { batRuns: 0 });
  // without innings2 D/L info the chase keeps the plain target (documented behavior)
  const plain = E.requiredRateSeries(m, m.innings[1]);
  assert.strictEqual(plain.target, 43, 'no innings2 D/L info -> plain target S+1=43, got ' + plain.target);
  // with innings2 recorded, the series follows the revised target. The figure 33
  // matches the verify-dls-e2e pixel-verified scorer view for this exact setup
  // (10-over start, innings1 cut to 7, chase 5 overs, G50 200).
  m.dls.innings2 = { startOvers: 5, suspensions: [] };
  const s = E.requiredRateSeries(m, m.innings[1]);
  assert.ok(s, 'series exists in a D/L chase');
  assert.strictEqual(s.target, 33, 'D/L revised target 33, got ' + (s && s.target));
  assert.strictEqual(s.series[0].rrr, 8.25, 'need 33 off 4 overs after scoreless over = 8.25, got ' + s.series[0].rrr);
}
console.log('dls rrr test ok');
