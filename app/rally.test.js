const R = require('./rally.js');
const assert = require('assert');

// volleyball: best of 5, 25/25/25/25/15, win by 2, no cap
{
  const m = R.newMatch(null, { name: 'A' }, { name: 'B' });
  for (let s = 0; s < 4; s++) { const w = s % 2; for (let i = 0; i < 25; i++) R.point(m, w); for (let i = 0; i < 10; i++) R.point(m, 1 - w); }
  assert.deepStrictEqual(R.setsWon(m), [2, 2], 'two sets each');
  for (let i = 0; i < 15 && m.status === 'live'; i++) R.point(m, 0);
  assert.strictEqual(m.status, 'completed');
  assert.strictEqual(m.winner, 0);
  assert.strictEqual(m.games[4].score[0], 15, 'deciding set to 15');
}
// volleyball deuce: 24-24 plays on, 26-24 closes, no ceiling
{
  const m = R.newMatch(null, { name: 'A' }, { name: 'B' });
  for (let i = 0; i < 24; i++) { R.point(m, 0); R.point(m, 1); }
  R.point(m, 0);
  assert.strictEqual(m.games.length, 0, '25-24 not over');
  R.point(m, 0);
  assert.strictEqual(m.games.length, 1, '26-24 closes');
  assert.strictEqual(m.server, null, 'next-set serve is the scorers call');
}
// table tennis: 11-point games, serve every 2, every 1 from 10-all, 2-point lead
{
  const m = R.newMatch(R.ttConfig(), { name: 'X' }, { name: 'Y' });
  R.setServer(m, 0);
  const serves = [];
  for (let i = 0; i < 10; i++) { R.point(m, 0); R.point(m, 1); }
  assert.strictEqual(m.games.length, 0, '10-10 not over');
  const ds = [];
  for (let i = 0; i < 4; i++) { ds.push(m.server); R.point(m, i % 2); }
  assert.deepStrictEqual(ds, [0, 1, 0, 1], 'serve alternates every 1 from 10-all');
  R.point(m, 0); R.point(m, 0);
  assert.strictEqual(m.games.length, 1, '14-12 closes');
  assert.strictEqual(m.games[0].score.join('-'), '14-12');
  assert.strictEqual(m.status, 'live', 'best of 5 continues');
}
// TT sweep completes
{
  const m = R.newMatch(R.ttConfig(), { name: 'X' }, { name: 'Y' });
  for (let g = 0; g < 3; g++) for (let i = 0; i < 11; i++) R.point(m, 0);
  assert.strictEqual(m.status, 'completed');
  assert.strictEqual(m.winner, 0);
}
// undo rebuilds, including across a completed game
{
  const m = R.newMatch(R.ttConfig(), { name: 'X' }, { name: 'Y' });
  for (let i = 0; i < 11; i++) R.point(m, 0);
  R.point(m, 1); R.point(m, 1);
  R.undoPoint(m); R.undoPoint(m); R.undoPoint(m);
  assert.strictEqual(m.games.length, 0, 'undo rolled back the whole game');
  assert.deepStrictEqual(m.current, [10, 0]);
}
console.log('rally.test.js: all pass');
