const K = require('./kabaddi.js');
const assert = require('assert');

// touch points, tackles, revivals
{
  const m = K.newMatch(null, { name: 'A' }, { name: 'B' });
  K.raidTouch(m, 0, 3);
  assert.deepStrictEqual(m.score, [3, 0]);
  assert.strictEqual(K.onCourt(m, 1), 4, 'three defenders out');
  K.tackle(m, 1);
  assert.deepStrictEqual(m.score, [3, 1]);
  assert.strictEqual(K.onCourt(m, 0), 6, 'raider out');
  assert.strictEqual(K.onCourt(m, 1), 5, 'B revives one per point scored');
}
// all out: +2 and full revival
{
  const m = K.newMatch(null, { name: 'A' }, { name: 'B' });
  K.raidTouch(m, 0, 7);
  assert.deepStrictEqual(m.score, [9, 0], '7 touches + 2 lona');
  assert.strictEqual(K.onCourt(m, 1), 7, 'wiped team revives fully');
}
// bonus line: only with 6+ defenders
{
  const m = K.newMatch(null, { name: 'A' }, { name: 'B' });
  K.raidTouch(m, 0, 2);
  assert.throws(() => K.bonus(m, 0), /6\+ defenders/);
  K.raidTouch(m, 1, 0 + 1) /* B scores, revives B to 6? no - B raiding A */;
}
// bonus allowed at 6 defenders
{
  const m = K.newMatch(null, { name: 'A' }, { name: 'B' });
  K.raidTouch(m, 0, 1);
  K.bonus(m, 0);
  assert.deepStrictEqual(m.score, [2, 0]);
}
// undo across a lona
{
  const m = K.newMatch(null, { name: 'A' }, { name: 'B' });
  K.raidTouch(m, 0, 7);
  K.undo(m);
  assert.deepStrictEqual(m.score, [0, 0]);
  assert.strictEqual(K.onCourt(m, 1), 7);
}
// completion and tie
{
  const m = K.newMatch(null, { name: 'A' }, { name: 'B' });
  K.raidTouch(m, 0, 1); K.raidTouch(m, 1, 1);
  K.endHalf(m);
  assert.strictEqual(m.half, 2);
  K.endHalf(m);
  assert.strictEqual(m.status, 'completed');
  assert.strictEqual(m.winner, null, 'tie stays a tie in league play');
}
// self-out gives opponents a point and can trigger lona
{
  const m = K.newMatch(null, { name: 'A' }, { name: 'B' });
  for (let i = 0; i < 6; i++) K.selfOut(m, 1);
  assert.deepStrictEqual(m.score, [6, 0]);
  K.selfOut(m, 1);
  assert.deepStrictEqual(m.score, [9, 0], '7th self-out + lona 2');
  assert.strictEqual(K.onCourt(m, 1), 7);
}
console.log('kabaddi.test.js: all pass');

/* revival follows eliminations, not points (Olympics.com explainer):
   super tackle = +2 but one revival; bonus = +1 and no revival */
{
  const m = K.newMatch(null, { name: 'A' }, { name: 'B' });
  K.raidTouch(m, 0, 4);
  K.tackle(m, 1);
  assert.deepStrictEqual(m.score[1], 2, 'super tackle scores 2');
  assert.strictEqual(m.outQueue[1].length, 3, 'super tackle revives exactly 1');
  const m2 = K.newMatch(null, { name: 'A' }, { name: 'B' });
  K.raidTouch(m2, 1, 2);
  K.bonus(m2, 0);
  assert.strictEqual(m2.outQueue[0].length, 2, 'bonus revives nobody');
  console.log('kabaddi revival-rule tests: pass');
}
