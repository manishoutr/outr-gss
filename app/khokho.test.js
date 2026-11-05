const H = require('./khokho.js');
const assert = require('assert');

// traditional: 4 turns, chasing alternates, 1 pt per dismissal
{
  const m = H.newMatch(null, { name: 'A' }, { name: 'B' }, 0);
  assert.strictEqual(H.chasingNow(m), 0);
  for (let i = 0; i < 9; i++) H.dismiss(m);
  H.endTurn(m);
  assert.strictEqual(H.chasingNow(m), 1, 'turn 2: B chases');
  for (let i = 0; i < 7; i++) H.dismiss(m);
  H.endTurn(m); H.endTurn(m);
  assert.deepStrictEqual(m.scores, [9, 7]);
  H.endTurn(m);
  assert.strictEqual(m.status, 'completed');
  assert.strictEqual(m.winner, 0);
}
// dream run blocked in traditional, on in UKK variant
{
  const m = H.newMatch(null, { name: 'A' }, { name: 'B' }, 0);
  assert.throws(() => H.dreamRun(m, 1), /variant/);
  const u = H.newMatch({ variant: 'ukk', pointsPerDismissal: 2, dreamRun: true }, { name: 'A' }, { name: 'B' }, 0);
  H.dismiss(u);
  assert.strictEqual(u.scores[0], 2, 'UKK 2 points per tag');
  H.dreamRun(u, 2);
  assert.strictEqual(u.scores[1], 2, 'dream-run points to defenders');
}
// tie -> minimum chase decider turn
{
  const m = H.newMatch(null, { name: 'A' }, { name: 'B' }, 0);
  H.dismiss(m); H.endTurn(m); H.dismiss(m); H.endTurn(m); H.endTurn(m);
  H.endTurn(m);
  assert.strictEqual(m.status, 'completed');
  assert.strictEqual(m.winner, null, '1-1 tie');
}
// undo
{
  const m = H.newMatch(null, { name: 'A' }, { name: 'B' }, 0);
  H.dismiss(m); H.dismiss(m);
  H.undo(m);
  assert.deepStrictEqual(m.scores, [1, 0]);
}
console.log('khokho.test.js: all pass');
