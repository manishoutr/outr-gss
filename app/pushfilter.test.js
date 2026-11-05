/* item 134: the match-starting trigger relies on pushShouldSend for its prefs
   semantics - kind toggle + team-follower intersection. Pure unit coverage of
   the exact filter the fan-out applies (live 404-prune e2e covers delivery). */
import { pushShouldSend } from '../src/worker.js';
import assert from 'node:assert';

let n = 0;
function t(name, fn) { fn(); n++; console.log('ok ' + n + ' - ' + name); }

t('kind toggle on + no followed teams receives the match push', () => {
  assert.strictEqual(pushShouldSend({ match: true }, 'match', ['t-1', 't-2']), true);
});
t('kind toggle off silences even a followed-team match', () => {
  assert.strictEqual(pushShouldSend({ match: false, teams: ['t-1'] }, 'match', ['t-1']), false);
});
t('follower of one fixture team receives it', () => {
  assert.strictEqual(pushShouldSend({ match: true, teams: ['t-1'] }, 'match', ['t-1', 't-2']), true);
});
t('non-follower with a team list is skipped', () => {
  assert.strictEqual(pushShouldSend({ match: true, teams: ['t-9'] }, 'match', ['t-1', 't-2']), false);
});
t('push with no team ids reaches every kind-allowed subscriber', () => {
  assert.strictEqual(pushShouldSend({ match: true, teams: ['t-9'] }, 'match', null), true);
  assert.strictEqual(pushShouldSend({ match: true, teams: ['t-9'] }, 'match', []), true);
});
t('empty prefs object defaults to receive', () => {
  assert.strictEqual(pushShouldSend({}, 'match', ['t-1']), true);
});
t('other kinds are independent of the match toggle', () => {
  assert.strictEqual(pushShouldSend({ match: false }, 'wicket', ['t-1']), true);
  assert.strictEqual(pushShouldSend({ wicket: false }, 'wicket', ['t-1']), false);
});
console.log('pushfilter.test.js: ' + n + ' passed');
