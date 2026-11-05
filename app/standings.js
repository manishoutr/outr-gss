/* Bijay Cup points table + NRR. Shared by spectator UI and node tests.
   NRR = total runs scored / total overs faced  -  total runs conceded / total overs bowled,
   aggregated across matches (never the average of per-match NRRs).
   All-out innings count as the full quota of overs. Matches with no-result type
   earn NR points and are excluded from NRR. Only matches whose state.context is
   'pool' AND whose teams are both tournament teams count toward standings. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Standings = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var POINTS = { win: 2, tie: 1, noResult: 1 };   /* user-confirmed 2026-11-01, NRR first tie-break */

  function compute(matches, teams, Engine) {
    var rows = {};
    (teams || []).forEach(function (t) {
      rows[t.name] = { name: t.name, pool: t.pool, p: 0, w: 0, l: 0, t: 0, nr: 0, pts: 0, rf: 0, of: 0, af: 0, oa: 0 };
    });
    (matches || []).forEach(function (m) {
      var s = m.state || m;
      if (!s || s.status !== 'completed' || !s.result || !s.innings || !s.innings.length) return;
      if (s.context !== 'pool') return;                    /* practice/knockout/legacy excluded */
      var n0 = s.teams[0].name, n1 = s.teams[1].name;
      if (!rows[n0] || !rows[n1]) return;                  /* tournament teams only */
      var r = s.result;
      if (r.type !== 'nr' && r.type !== 'no result' && r.type !== 'tie' &&
          (!Number.isInteger(r.winner) || (r.winner !== 0 && r.winner !== 1) ||
           typeof r.margin !== 'string' || !r.margin.trim() || /\bundefined\b|\bnull\b/i.test(r.margin))) return;
      rows[n0].p++; rows[n1].p++;
      if (r.type === 'nr' || r.type === 'no result') {                               /* no-result: points only, no NRR impact */
        rows[n0].nr++; rows[n1].nr++;
        rows[n0].pts += POINTS.noResult; rows[n1].pts += POINTS.noResult;
        return;
      }
      var runs = [0, 0], balls = [0, 0];
      s.innings.forEach(function (inn) {
        if (inn.superOver) return;   /* super over decides the winner only - never NRR */
        var quota = (inn.oversLimit != null ? inn.oversLimit : s.config.oversPerInnings) * s.config.ballsPerOver;
        var lb = Engine.legalBallCount(s.config, inn);
        var allOut = Engine.wicketCount(inn) >= (s.config.playersPerSide - 1);
        runs[inn.battingTeam] += Engine.teamRuns(inn);
        balls[inn.battingTeam] += allOut ? quota : lb;
      });
      [0, 1].forEach(function (i) {
        var nm = i === 0 ? n0 : n1;
        rows[nm].rf += runs[i]; rows[nm].of += balls[i] / s.config.ballsPerOver;
        rows[nm].af += runs[1 - i]; rows[nm].oa += balls[1 - i] / s.config.ballsPerOver;
      });
      if (r.type === 'tie') { rows[n0].t++; rows[n1].t++; rows[n0].pts += POINTS.tie; rows[n1].pts += POINTS.tie; }
      else {
        var wn = s.teams[r.winner].name, ln = wn === n0 ? n1 : n0;
        rows[wn].w++; rows[wn].pts += POINTS.win; rows[ln].l++;
      }
    });
    Object.keys(rows).forEach(function (k) {
      var x = rows[k];
      x.nrr = (x.of && x.oa) ? (x.rf / x.of) - (x.af / x.oa) : 0;
    });
    return rows;
  }

  function sortPool(rows, poolTeams) {
    var list = poolTeams.map(function (n) { return rows[n]; }).filter(Boolean);
    list.sort(function (a, b) { return b.pts - a.pts || b.nrr - a.nrr || b.w - a.w || (a.name < b.name ? -1 : 1); });
    return list;
  }

/* Item 91: admin-configured points-table tie-breakers (spec 3.4 ranking priority 3).
   Total points always rank first; the configured criteria then apply in order.
   Only metrics the table actually computes are offered - head-to-head is
   deliberately not offered (same call as bracket resolution). */
  var TIEBREAKERS = ['nrr', 'wins'];
  function validTiebreakers(v) {
    if (v == null) return { ok: true, rules: null };
    if (!Array.isArray(v) || !v.length) return { ok: false, error: 'tiebreakers must be a non-empty list chosen from: nrr, wins' };
    var seen = {};
    for (var i = 0; i < v.length; i++) {
      var k = v[i];
      if (TIEBREAKERS.indexOf(k) === -1) return { ok: false, error: 'unknown tie-breaker: ' + String(k).slice(0, 30) + ' - choose from: nrr, wins' };
      if (seen[k]) return { ok: false, error: 'tie-breaker listed twice: ' + k };
      seen[k] = true;
    }
    /* spec 3.4 ranking priority: points, then NRR, then admin-configured criteria.
       NRR is fixed second - it always leads the tie-break list, never reordered out. */
    if (v[0] !== 'nrr') return { ok: false, error: 'net run rate is always the first tie-breaker (tournament spec) - add further criteria after it' };
    return { ok: true, rules: v.slice() };
  }
  function sortTable(table, tbs) {
    var order = (Array.isArray(tbs) && tbs.length) ? tbs : ['nrr'];
    table.sort(function (x, y) {
      if (y.pts !== x.pts) return y.pts - x.pts;
      for (var i = 0; i < order.length; i++) {
        var tb = order[i];
        if (tb === 'nrr' && y.nrr !== x.nrr) return y.nrr - x.nrr;
        if (tb === 'wins' && y.w !== x.w) return y.w - x.w;
      }
      return 0;
    });
    return table;
  }

  return { POINTS: POINTS, compute: compute, sortPool: sortPool, TIEBREAKERS: TIEBREAKERS, validTiebreakers: validTiebreakers, sortTable: sortTable };
}));
