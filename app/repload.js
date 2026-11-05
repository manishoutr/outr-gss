/* item 112: reports picker loader - the ACTUAL handler used by admin.js
   (loaded before admin.js in admin.html) and by the deterministic
   deferred-response harness repload.test.js. A late response from an earlier
   load (previous edition, previous tab visit) must never overwrite the
   current lists. Token is monotonic per load; edition and tab are captured
   and rechecked at settle time; response shapes are strict - anything
   unexpected becomes the disclosed unavailable state, never a partial list. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RepLoad = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  function load(S, api, done) {
    var repLoad = (S.repLoadToken = (S.repLoadToken || 0) + 1), repEd = S.edition;
    var repStale = function () { return repLoad !== S.repLoadToken || S.tab !== 'reports' || repEd !== S.edition; };
    return Promise.all([api('/api/public/teams'), api('/api/public/players'), api('/api/public/fixtures'), api('/api/data/matches')]).then(function (r) {
      if (repStale()) { done(); return; }
      var shapesOk = r && Array.isArray(r[0] && r[0].teams) && Array.isArray(r[1] && r[1].players) && Array.isArray(r[2] && r[2].fixtures) && !!(r[3] && Array.isArray(r[3].matches));
      S.repTeams = shapesOk ? r[0].teams : null; S.repPlayers = shapesOk ? r[1].players : null; S.repFixtures = shapesOk ? r[2].fixtures : null; S.repMatches = shapesOk ? r[3].matches : null;
      done();
    }, function () { if (repStale()) { done(); return; } S.repTeams = null; S.repPlayers = null; S.repFixtures = null; S.repMatches = null; done(); });
  }
  return { load: load };
});
