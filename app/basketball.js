/* OUTR GSS scoring engine - basketball module.
   Source: FIBA Official Basketball Rules 2026 (Art 8: 4 quarters x 10 min,
   overtime 5 min until a winner; Art 16: goal counts 1/2/3 points;
   Art 42 team fouls: penalty from the 5th team foul of a quarter).
   The engine tracks score, quarter, and team-foul counts; the game clock is
   the officials', not the app's. Config locked once the match starts. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BasketballEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function defaultConfig() {
    return { quarters: 4, foulPenaltyFrom: 5 }; /* FIBA: penalty on 5th team foul of a quarter */
  }

  function newMatch(cfg, sideA, sideB) {
    var config = Object.assign(defaultConfig(), cfg || {});
    return {
      version: 1,
      config: config,
      sides: [sideA, sideB],
      events: [],        // {period, team:0|1, pts:1|2|3} or {period, team, foul:true}
      score: [0, 0],
      fouls: [0, 0],     // team fouls in current period
      period: 1,
      status: 'live',    // live | completed
      winner: null       // 0|1 on completion; basketball cannot tie (OT until decided)
    };
  }

  function score(m, team, pts) {
    if (m.status !== 'live') throw new Error('match already completed');
    if (team !== 0 && team !== 1) throw new Error('team must be 0 or 1');
    if ([1, 2, 3].indexOf(pts) === -1) throw new Error('points must be 1, 2 or 3');
    m.score[team] += pts;
    m.events.push({ period: m.period, team: team, pts: pts });
    return m;
  }

  function foul(m, team) {
    if (m.status !== 'live') throw new Error('match already completed');
    m.fouls[team] += 1;
    m.events.push({ period: m.period, team: team, foul: true });
    return m;
  }

  /* scorer advances the period when the officials end one; fouls reset per FIBA 42 */
  function nextPeriod(m) {
    if (m.status !== 'live') throw new Error('match already completed');
    if (m.period >= m.config.quarters) {
      if (m.score[0] === m.score[1]) { m.period += 1; } /* overtime */
      else { m.status = 'completed'; m.winner = m.score[0] > m.score[1] ? 0 : 1; return m; }
    } else m.period += 1;
    m.fouls = [0, 0];
    m.events.push({ period: m.period, start: true });
    return m;
  }

  function endRegulation(m) {
    /* explicit completion path once the last period is over */
    if (m.score[0] === m.score[1]) throw new Error('tied - play overtime before completing');
    m.status = 'completed';
    m.winner = m.score[0] > m.score[1] ? 0 : 1;
    return m;
  }

  function isOvertime(m) { return m.period > m.config.quarters; }
  function periodLabel(m) { return isOvertime(m) ? 'OT' + (m.period - m.config.quarters) : 'Q' + m.period; }

  function rebuild(m) {
    var fresh = newMatch(m.config, m.sides[0], m.sides[1]);
    m.events.forEach(function (e) {
      if (e.start) { nextPeriod(fresh); }
      else if (e.foul) foul(fresh, e.team);
      else score(fresh, e.team, e.pts);
    });
    return fresh;
  }

  function undo(m) {
    if (!m.events.length) return null;
    var fresh = rebuild({ config: m.config, sides: m.sides, events: m.events.slice(0, -1) });
    m.events = fresh.events; m.score = fresh.score; m.fouls = fresh.fouls;
    m.period = fresh.period; m.status = fresh.status; m.winner = fresh.winner;
    return m;
  }

  return { defaultConfig: defaultConfig, newMatch: newMatch, score: score, foul: foul, nextPeriod: nextPeriod, endRegulation: endRegulation, isOvertime: isOvertime, periodLabel: periodLabel, rebuild: rebuild, undo: undo };
});
