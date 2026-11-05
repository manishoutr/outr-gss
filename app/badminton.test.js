const B = require('./badminton.js');
const assert = require('assert');

// straight-sets win
{
  const m = B.makeMatch({ gamesToWin: 2, pointsPerGame: 21, deuceCap: 30 }, { name: 'A' }, { name: 'B' }, 0);
  for (let i = 0; i < 21; i++) B.point(m, 0);
  assert.deepStrictEqual(m.games.length, 1, 'game 1 done at 21-0');
  assert.strictEqual(m.status, 'live');
  for (let i = 0; i < 21; i++) B.point(m, 0);
  assert.strictEqual(m.status, 'completed');
  assert.strictEqual(m.winner, 0);
}

// deuce: 20-20 must go to 22; cap at 30
{
  const m = B.makeMatch({}, { name: 'A' }, { name: 'B' }, 0);
  for (let i = 0; i < 20; i++) { B.point(m, 0); B.point(m, 1); }
  assert.strictEqual(m.games.length, 0, '20-20 not over');
  B.point(m, 0); B.point(m, 0);
  assert.strictEqual(m.games.length, 1, '22-20 wins the game');
}
{
  const m = B.makeMatch({}, { name: 'A' }, { name: 'B' }, 0);
  for (let i = 0; i < 29; i++) { B.point(m, 0); B.point(m, 1); }
  assert.strictEqual(m.games.length, 0, '29-29 not over');
  B.point(m, 1);
  assert.strictEqual(m.games.length, 1, '30-29 wins at the cap');
  assert.strictEqual(m.games[0].winner, 1);
}

// serve follows rally winner
{
  const m = B.makeMatch({}, { name: 'A' }, { name: 'B' }, 0);
  B.point(m, 1);
  assert.strictEqual(m.server, 1);
  B.point(m, 1);
  assert.strictEqual(m.server, 1);
  B.point(m, 0);
  assert.strictEqual(m.server, 0);
}

// undo restores exact state
{
  const m = B.makeMatch({}, { name: 'A' }, { name: 'B' }, 1);
  B.point(m, 0); B.point(m, 0); B.point(m, 1);
  const ev = B.undoPoint(m);
  assert.strictEqual(ev.winner, 1);
  assert.deepStrictEqual(m.current, [2, 0]);
  assert.strictEqual(m.server, 0, 'serve restored after undo');
  assert.strictEqual(m.firstServer, 1);
}

// undo across a game boundary
{
  const m = B.makeMatch({ gamesToWin: 1, pointsPerGame: 3, deuceCap: 5 }, { name: 'A' }, { name: 'B' }, 0);
  B.point(m, 0); B.point(m, 0); B.point(m, 0);
  assert.strictEqual(m.status, 'completed');
  B.undoPoint(m);
  assert.strictEqual(m.status, 'live', 'undo reopens completed match');
  assert.deepStrictEqual(m.current, [2, 0]);
  assert.strictEqual(m.games.length, 0);
}

// locked config: no edit path exposed
assert.strictEqual(B.setConfig, undefined);

console.log('ALL BADMINTON TESTS PASS');
