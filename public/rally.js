/* OUTR GSS scoring engine - rally/set sports module (volleyball, table tennis).
   Sources: FIVB Official Volleyball Rules 2025-2028 (rally point, sets to 25,
   deciding set to 15, win by 2, no ceiling; best of 5) and ITTF Handbook 2025
   laws 2.11-2.13 (game to 11, 2-point lead at 10-all, best of odd games,
   serve alternates every 2 points, every 1 from 10-all / expedite).
   All formats from config; locked once the match starts. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RallyEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function defaultConfig() {
    // volleyball (FIVB) defaults - override for table tennis etc.
    return {
      setsToWin: 3,          // best of 5
      pointsPerSet: 25,
      decidingPoints: 15,    // final set target (0 = same as pointsPerSet)
      deuceCap: 0,           // 0 = no ceiling (FIVB/ITTF); >0 = cap like badminton 30
      serve: 'winner',       // 'winner' = rally winner serves (volleyball) | 'alternate2' = ITTF
      winBy: 2
    };
  }

  function ttConfig() {
    return { setsToWin: 3, pointsPerSet: 11, decidingPoints: 0, deuceCap: 0, serve: 'alternate2', winBy: 2 };
  }

  function newMatch(cfg, sideA, sideB) {
    var config = Object.assign(defaultConfig(), cfg || {});
    return {
      version: 1,
      config: config,
      sides: [sideA, sideB],
      events: [],              // append-only {set, winner:0|1}
      games: [],               // completed sets [{score:[a,b], winner}]
      current: [0, 0],
      server: 0,
      firstServer: 0,
      status: 'live',
      winner: null
    };
  }

  function setsWon(m) {
    var w = [0, 0];
    m.games.forEach(function (g) { w[g.winner] += 1; });
    return w;
  }

  function isDecidingSet(m) {
    var c = m.config;
    return c.decidingPoints > 0 && (m.games.length === c.setsToWin * 2 - 2);
  }

  function targetPoints(m) {
    return isDecidingSet(m) ? m.config.decidingPoints : m.config.pointsPerSet;
  }

  function setOver(m) {
    var a = m.current[0], b = m.current[1], c = m.config;
    var hi = Math.max(a, b), lo = Math.min(a, b), tgt = targetPoints(m);
    if (c.deuceCap > 0 && hi >= c.deuceCap) return true;
    return hi >= tgt && hi - lo >= c.winBy;
  }

  /* ITTF 2.13.3: serve alternates every 2 points; from 10-all (or past target) every 1. */
  function ttServer(m) {
    var a = m.current[0], b = m.current[1], total = a + b, tgt = targetPoints(m);
    var deuce = a >= tgt - 1 && b >= tgt - 1;
    var block = deuce ? 1 : 2;
    var firstOfGame = m.games.length % 2 === 0 ? m.firstServer : 1 - m.firstServer; /* ends/starts alternate per game in ITTF; keep simple: alternate first server per set */
    return (Math.floor(total / block) % 2 === 0) ? firstOfGame : 1 - firstOfGame;
  }

  function point(m, sideIdx) {
    if (m.status !== 'live') throw new Error('match already completed');
    if (sideIdx !== 0 && sideIdx !== 1) throw new Error('side must be 0 or 1');
    m.current[sideIdx] += 1;
    m.events.push({ set: m.games.length + 1, winner: sideIdx });
    if (m.config.serve === 'winner') m.server = sideIdx;
    else m.server = ttServer(m);
    if (setOver(m)) {
      var gw = m.current[0] > m.current[1] ? 0 : 1;
      m.games.push({ score: m.current.slice(), winner: gw });
      m.current = [0, 0];
      var w = setsWon(m);
      if (w[gw] >= m.config.setsToWin) { m.status = 'completed'; m.winner = gw; }
      else if (m.config.serve === 'alternate2') m.server = ttServer(m);
      else m.server = null; /* volleyball: first serve of next set is the scorer's call */
    }
    return m;
  }

  function setServer(m, sideIdx) {
    if (sideIdx !== 0 && sideIdx !== 1) throw new Error('side must be 0 or 1');
    m.server = sideIdx;
    if (!m.games.length && !m.events.length) m.firstServer = sideIdx;
    return m;
  }

  function rebuild(m) {
    var fresh = newMatch(m.config, m.sides[0], m.sides[1]);
    fresh.firstServer = m.firstServer != null ? m.firstServer : 0;
    fresh.server = fresh.firstServer;
    m.events.forEach(function (e) { point(fresh, e.winner); });
    return fresh;
  }

  function undoPoint(m) {
    if (!m.events.length) return null;
    var kept = m.events.slice(0, -1);
    var fresh = rebuild({ config: m.config, sides: m.sides, firstServer: m.firstServer, events: kept });
    m.events = fresh.events; m.games = fresh.games; m.current = fresh.current;
    m.server = fresh.server; m.status = fresh.status; m.winner = fresh.winner;
    return m;
  }

  return { defaultConfig: defaultConfig, ttConfig: ttConfig, newMatch: newMatch, point: point, setServer: setServer, undoPoint: undoPoint, setsWon: setsWon, rebuild: rebuild };
});
