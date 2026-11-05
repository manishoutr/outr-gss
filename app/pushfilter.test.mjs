/* Unit matrix for the team-targeted push filter (item 135). Pure function,
   no worker needed. */
import { pushShouldSend } from '../src/worker.js';
const A = ['t-a'], B = ['t-b'], both = ['t-a', 't-b'];
const cases = [
  ['kind off blocks', pushShouldSend({ wicket: false }, 'wicket', A), false],
  ['kind on passes', pushShouldSend({ wicket: true }, 'wicket', A), true],
  ['no followed teams receives all', pushShouldSend({}, 'wicket', B), true],
  ['followed team in push delivers', pushShouldSend({ teams: A }, 'wicket', both), true],
  ['unfollowed team skipped', pushShouldSend({ teams: A }, 'wicket', B), false],
  ['platform-wide push bypasses team filter', pushShouldSend({ teams: A }, 'announcement', null), true],
  ['kind toggle beats team match', pushShouldSend({ teams: A, match: false }, 'match', A), false],
  ['empty teams array receives all', pushShouldSend({ teams: [] }, 'wicket', B), true],
];
let bad = 0;
for (const [name, got, want] of cases) {
  if (got !== want) { bad++; console.error('FAIL', name, 'got', got, 'want', want); }
  else console.log('ok', name);
}
process.exit(bad ? 1 : 0);
