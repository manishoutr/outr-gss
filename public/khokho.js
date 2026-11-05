/* OUTR GSS scoring engine - kho kho module.
   'traditional' preset: the classic format commonly played in India (9-minute
   turns), grounded on secondary sources only - no primary federation rulebook
   was retrieved, so this is offered as a named configurable preset, not a
   claimed federation-compliant format. Two innings, each team chases in two
   turns and defends in two; the CHASING team scores 1 point per dismissed
   defender; defenders enter in batches of 3. Tie -> minimum chase.
   'ukk' preset (fast format): 7-min turns, 2 pts per dismissal, dream-run
   defender points - consistent with a published Kho Kho World Cup rule book
   (khokhochampions.com; publisher identity unverified). Off by default until
   the tournament format is confirmed. Clock is the officials'.
   Config locked once started. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.KhoKhoEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function defaultConfig() {
    return { turns: 4, turnMinutes: 9, pointsPerDismissal: 1, variant: 'traditional', dreamRun: false };
  }

  function newMatch(cfg, sideA, sideB, firstChasing) {
    var config = Object.assign(defaultConfig(), cfg || {});
    return {
      version: 1,
      config: config,
      sides: [sideA, sideB],
      firstChasing: firstChasing != null ? firstChasing : 0,
      events: [],          // {turn, type:'dismiss'} | {turn, type:'dreamrun'} | {turn:N, start:true}
      scores: [0, 0],      // total per team (chasing points + any dream-run defence points)
      turn: 1,
      status: 'live',
      winner: null
    };
  }

  /* turns alternate chasers; innings = pairs of turns (traditional order alternates) */
  function chasingNow(m) {
    return (m.turn % 2 === 1) ? m.firstChasing : 1 - m.firstChasing;
  }

  function dismiss(m) {
    if (m.status !== 'live') throw new Error('match already completed');
    var c = chasingNow(m);
    m.scores[c] += m.config.pointsPerDismissal;
    m.events.push({ turn: m.turn, type: 'dismiss', by: c });
    return m;
  }

  /* UKK variant only: defenders surviving 3+ minutes earn dream-run points */
  function dreamRun(m, points) {
    if (m.status !== 'live') throw new Error('match already completed');
    if (!m.config.dreamRun) throw new Error('dream run is an Ultimate Kho Kho variant rule - not active in this format');
    var def = 1 - chasingNow(m);
    m.scores[def] += points || 1;
    m.events.push({ turn: m.turn, type: 'dreamrun', by: def, n: points || 1 });
    return m;
  }

  function endTurn(m) {
    if (m.status !== 'live') throw new Error('match already completed');
    if (m.turn >= m.config.turns) {
      m.status = 'completed';
      m.winner = m.scores[0] === m.scores[1] ? null : (m.scores[0] > m.scores[1] ? 0 : 1);
      return m;
    }
    m.turn += 1;
    m.events.push({ turn: m.turn, start: true });
    return m;
  }

  /* tied after all turns: add a minimum-chase decider turn pair */
  function minimumChase(m) {
    if (m.status === 'live' && m.turn >= m.config.turns && m.scores[0] === m.scores[1]) {
      m.config = Object.assign({}, m.config, { turns: m.config.turns + 1 });
      m.turn += 1;
      m.events.push({ turn: m.turn, start: true, decider: true });
    }
    return m;
  }

  function rebuild(m) {
    var fresh = newMatch(m.config, m.sides[0], m.sides[1], m.firstChasing);
    m.events.forEach(function (e) {
      if (e.start) { fresh.turn = e.turn; }
      else if (e.type === 'dismiss') { fresh.scores[e.by] += fresh.config.pointsPerDismissal; }
      else if (e.type === 'dreamrun') { fresh.scores[e.by] += (e.n || 1); }
      fresh.events.push(e);
    });
    if (m.status === 'completed') { fresh.status = 'completed'; fresh.winner = m.winner; }
    return fresh;
  }

  function undo(m) {
    if (!m.events.length) return null;
    var kept = m.events.slice(0, -1);
    var fresh = rebuild({ config: m.config, sides: m.sides, firstChasing: m.firstChasing, events: kept, status: 'live' });
    m.events = fresh.events; m.scores = fresh.scores; m.turn = fresh.turn;
    m.status = 'live'; m.winner = null;
    return m;
  }

  return { defaultConfig: defaultConfig, newMatch: newMatch, dismiss: dismiss, dreamRun: dreamRun, endTurn: endTurn, minimumChase: minimumChase, chasingNow: chasingNow, rebuild: rebuild, undo: undo };
});
