const B = require('./basketball.js');
const assert = require('assert');

// quarters, fouls reset, completion after Q4
{
  const m = B.newMatch(null, { name: 'A' }, { name: 'B' });
  B.score(m, 0, 3); B.score(m, 1, 2); B.foul(m, 1); B.foul(m, 1);
  assert.deepStrictEqual(m.score, [3, 2]);
  assert.deepStrictEqual(m.fouls, [0, 2]);
  B.nextPeriod(m);
  assert.deepStrictEqual(m.fouls, [0, 0], 'team fouls reset each quarter (FIBA 42)');
  B.nextPeriod(m); B.nextPeriod(m);
  assert.strictEqual(B.periodLabel(m), 'Q4');
  B.nextPeriod(m);
  assert.strictEqual(m.status, 'completed');
  assert.strictEqual(m.winner, 0);
}
// tie after Q4 -> overtime until decided
{
  const m = B.newMatch(null, { name: 'A' }, { name: 'B' });
  for (let i = 0; i < 3; i++) { B.score(m, 0, 2); B.score(m, 1, 2); }
  B.nextPeriod(m); B.nextPeriod(m); B.nextPeriod(m);
  B.nextPeriod(m);
  assert.strictEqual(m.status, 'live', 'tie goes to OT, never a draw');
  assert.strictEqual(B.periodLabel(m), 'OT1');
  B.score(m, 0, 2);
  B.nextPeriod(m);
  assert.strictEqual(m.status, 'completed');
  assert.strictEqual(m.winner, 0);
}
// undo rebuilds through period changes
{
  const m = B.newMatch(null, { name: 'A' }, { name: 'B' });
  B.score(m, 0, 2); B.nextPeriod(m); B.score(m, 1, 3);
  B.undo(m);
  assert.deepStrictEqual(m.score, [2, 0]);
  assert.strictEqual(m.period, 2);
  B.undo(m);
  assert.strictEqual(m.period, 1, 'undo of period boundary returns to Q1');
}
// invalid points rejected
{
  const m = B.newMatch(null, { name: 'A' }, { name: 'B' });
  assert.throws(() => B.score(m, 0, 4), /1, 2 or 3/);
}
console.log('basketball.test.js: all pass');
