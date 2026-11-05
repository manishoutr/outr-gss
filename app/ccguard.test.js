/* item 94: deterministic delayed-response regression for the command-centre
   request guard. No network - settle order is chosen explicitly, covering the
   A->B->A out-of-order case a rapid-switch live test cannot force. */
const CCGuard = require('./ccguard.js');
let pass = 0, fail = 0;
function ok(c, m) { if (c) pass++; else { fail++; console.error('FAIL: ' + m); } }
const valid = function (r) { return !!(r && r.__valid === true); };
const payload = function (ed) { return { __valid: true, edition: { id: ed, name: ed } }; };

/* A -> B -> A, with the FIRST A response landing last */
{
  const S = {};
  const r1 = CCGuard.begin(S, 'ed-A');
  const r2 = CCGuard.begin(S, 'ed-B');
  const r3 = CCGuard.begin(S, 'ed-A');
  ok(S.ccLoading === true, 'loading while requests in flight');
  ok(CCGuard.settleSuccess(S, r1, payload('ed-A'), valid) === false, 'stale first-A success not applied');
  ok(S.ccLoading === true && S.cc === undefined, 'stale success never touched loading or board');
  ok(CCGuard.settleFailure(S, r2) === false, 'stale B failure not applied');
  ok(S.ccLoading === true, 'stale failure never cleared the newer loading flag');
  ok(CCGuard.settleSuccess(S, r3, payload('ed-A'), valid) === true, 'current request applied');
  ok(S.ccLoading === false && S.cc && S.cc.edition.id === 'ed-A', 'current board landed, loading cleared');
  /* late stale responses AFTER the current board landed change nothing */
  ok(CCGuard.settleSuccess(S, r1, payload('ed-A'), valid) === false, 'late stale first-A success still not applied');
  ok(CCGuard.settleFailure(S, r2) === false, 'late stale B failure still not applied');
  ok(S.cc && S.cc.edition.id === 'ed-A' && S.ccLoading === false, 'board and loading unchanged by late stale settles');
}
/* delayed success for a specific tournament whose response names another */
{
  const S = {};
  const r1 = CCGuard.begin(S, 'ed-B');
  ok(CCGuard.settleSuccess(S, r1, payload('ed-A'), valid) === true, 'current request settles');
  ok(S.cc === null && S.ccLoading === false, 'edition mismatch renders unavailable, never the wrong board');
}
/* platform-default request (null edition) accepts the resolver's choice */
{
  const S = {};
  const r1 = CCGuard.begin(S, null);
  ok(CCGuard.settleSuccess(S, r1, payload('ed-default'), valid) === true, 'default request settles');
  ok(S.cc && S.cc.edition.id === 'ed-default', 'default-resolution board accepted');
}
/* current failure -> unavailable; malformed payload -> unavailable */
{
  const S = {};
  const r1 = CCGuard.begin(S, 'ed-A');
  ok(CCGuard.settleFailure(S, r1) === true, 'current failure settles');
  ok(S.cc === null && S.ccLoading === false, 'failure renders unavailable, loading cleared');
  const S2 = {};
  const r2 = CCGuard.begin(S2, 'ed-A');
  CCGuard.settleSuccess(S2, r2, { broken: true }, valid);
  ok(S2.cc === null, 'malformed payload renders unavailable');
}
console.log('ccguard.test.js: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
