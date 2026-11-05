/* Bijay Cup scoring engine - badminton module (live point-by-point, confirmed by user).
   Rally scoring. All formats from config; locked once the match starts. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BadmintonEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function defaultConfig() {
    // PLACEHOLDERS - confirmed at match setup, locked during play.
    return { gamesToWin: 2, pointsPerGame: 21, deuceCap: 30 };
  }

  function newMatch(cfg, sideA, sideB) {
    var config = Object.assign(defaultConfig(), cfg || {});
    return {
      version: 1,
      config: config,
      sides: [sideA, sideB],      // [{name, players:[..]}]
      events: [],                 // append-only: {game, winner:0|1}
      games: [],                  // completed games: [{score:[a,b], winner}]
      current: [0, 0],            // current game points
      server: 0,                  // side index serving
      status: 'live',             // live | completed
      winner: null
    };
  }

  function gamesWon(m) {
    var w = [0, 0];
    m.games.forEach(function (g) { w[g.winner] += 1; });
    return w;
  }

  function gameOver(m) {
    var a = m.current[0], b = m.current[1], c = m.config;
    var hi = Math.max(a, b), lo = Math.min(a, b);
    if (hi >= c.deuceCap) return true;                      // cap reached
    return hi >= c.pointsPerGame && hi - lo >= 2;           // target with 2-point lead
  }

  function point(m, sideIdx) {
    if (m.status !== 'live') throw new Error('match already completed');
    if (sideIdx !== 0 && sideIdx !== 1) throw new Error('side must be 0 or 1');
    m.current[sideIdx] += 1;
    m.server = sideIdx; // rally winner serves next
    m.events.push({ game: m.games.length + 1, winner: sideIdx });
    if (gameOver(m)) {
      var gw = m.current[0] > m.current[1] ? 0 : 1;
      m.games.push({ score: m.current.slice(), winner: gw });
      m.current = [0, 0];
      var w = gamesWon(m);
      if (w[gw] >= m.config.gamesToWin) {
        m.status = 'completed';
        m.winner = gw;
      }
    }
    return m;
  }

  // proper undo: keep a full log copy and rebuild
  function makeMatch(cfg, sideA, sideB, firstServer) {
    var m = newMatch(cfg, sideA, sideB);
    m.firstServer = firstServer != null ? firstServer : 0;
    m.server = m.firstServer;
    return m;
  }

  function rebuild(m) {
    var log = m.events.slice();
    var fresh = makeMatch(m.config, m.sides[0], m.sides[1], m.firstServer);
    log.forEach(function (e) { point(fresh, e.winner); });
    return fresh;
  }

  function undoPoint(m) {
    if (m.events.length === 0) return null;
    var ev = m.events[m.events.length - 1];
    var rebuilt = rebuild({ config: m.config, sides: m.sides, firstServer: m.firstServer, events: m.events.slice(0, -1) });
    // copy rebuilt fields back into m so references stay valid
    Object.keys(m).forEach(function (k) { delete m[k]; });
    Object.keys(rebuilt).forEach(function (k) { m[k] = rebuilt[k]; });
    return ev;
  }

  function score(m) {
    return { games: gamesWon(m), current: m.current.slice(), server: m.server, status: m.status, winner: m.winner, completedGames: m.games.slice() };
  }

  return { defaultConfig: defaultConfig, makeMatch: makeMatch, point: point, undoPoint: undoPoint, score: score, gamesWon: gamesWon };
});
