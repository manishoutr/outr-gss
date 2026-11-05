/* OUTR GSS scoring engine - kabaddi module (standard format).
   Source: Olympics.com kabaddi rules explainer (standard format):
   touch point per tagged defender (tagged defenders leave the mat),
   tackle point to defenders, bonus point only when 6+ defenders on the mat,
   all out (lona) = +2 extra and the whole wiped team revives,
   one revival per opponent eliminated (bonus/super-tackle/all-out bonus revive nobody),
   empty raid = no score. Two halves; clock is the officials'.
   Do-or-die / 30-second raid clock are league variants - NOT assumed here.
   Config locked once the match starts. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.KabaddiEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function defaultConfig() {
    return { halves: 2, squadSize: 7, allOutBonus: 2, bonusLine: true };
  }

  function newMatch(cfg, sideA, sideB) {
    var config = Object.assign(defaultConfig(), cfg || {});
    return {
      version: 1,
      config: config,
      sides: [sideA, sideB],
      events: [],
      score: [0, 0],
      outQueue: [[], []],   // player slots currently out, in order (revival order)
      half: 1,
      status: 'live',
      winner: null          // 0|1|null(tie possible in league play)
    };
  }

  function onCourt(m, team) { return m.config.squadSize - m.outQueue[team].length; }

  function reviveOne(m, team) { if (m.outQueue[team].length) m.outQueue[team].shift(); }

  /* Revival follows ELIMINATIONS, not points (grounded: Olympics.com kabaddi
     explainer - "a point and a revival" per opponent put out; revivals in the
     same sequence as eliminations). Bonus, super-tackle and all-out bonus
     points put nobody out, so they revive nobody. */
  function addScore(m, team, pts, revives) {
    m.score[team] += pts;
    for (var i = 0; i < revives; i++) reviveOne(m, team);
  }

  function checkAllOut(m, team) {
    /* team just got wiped: opponents get the lona bonus, everyone revives */
    if (m.outQueue[team].length >= m.config.squadSize) {
      m.score[1 - team] += m.config.allOutBonus;
      m.outQueue[team] = [];
      m.events.push({ half: m.half, type: 'allout', by: 1 - team });
      return true;
    }
    return false;
  }

  /* raider from `team` tags n defenders and returns safely */
  function raidTouch(m, team, n) {
    if (m.status !== 'live') throw new Error('match already completed');
    if (!n || n < 1) throw new Error('touch needs at least 1 defender');
    if (n > onCourt(m, 1 - team)) throw new Error('cannot tag more defenders than on the mat');
    for (var i = 0; i < n; i++) m.outQueue[1 - team].push(1);
    addScore(m, team, n, n);   /* n defenders out -> n points, n revivals */
    m.events.push({ half: m.half, type: 'touch', by: team, n: n });
    checkAllOut(m, 1 - team);
    return m;
  }

  /* raider from 1-team got tackled: defTeam scores the tackle point.
     Super tackle (standard rule): tackling with 3 or fewer defenders on the
     mat earns one additional point. */
  function tackle(m, defTeam) {
    if (m.status !== 'live') throw new Error('match already completed');
    var pts = onCourt(m, defTeam) <= 3 ? 2 : 1;
    m.outQueue[1 - defTeam].push(1);   /* raider out: one elimination = one revival, even on a super tackle */
    addScore(m, defTeam, pts, 1);
    m.events.push({ half: m.half, type: pts === 2 ? 'supertackle' : 'tackle', by: defTeam });
    checkAllOut(m, 1 - defTeam);
    return m;
  }

  /* bonus line point: only with 6+ defenders on the mat (IKF) */
  function bonus(m, team) {
    if (m.status !== 'live') throw new Error('match already completed');
    if (!m.config.bonusLine) throw new Error('bonus line not active in this format');
    if (onCourt(m, 1 - team) < 6) throw new Error('bonus needs 6+ defenders on the mat');
    addScore(m, team, 1, 0);   /* bonus eliminates nobody: no revival */
    m.events.push({ half: m.half, type: 'bonus', by: team });
    return m;
  }

  function emptyRaid(m, team) {
    if (m.status !== 'live') throw new Error('match already completed');
    m.events.push({ half: m.half, type: 'empty', by: team });
    return m;
  }

  /* self-out / boundary: a player steps out - opponents get the point (IKF) */
  function selfOut(m, team) {
    if (m.status !== 'live') throw new Error('match already completed');
    m.outQueue[team].push(1);
    addScore(m, 1 - team, 1, 1);   /* one opponent out: point + revival */
    m.events.push({ half: m.half, type: 'selfout', by: team });
    checkAllOut(m, team);
    return m;
  }

  function endHalf(m) {
    if (m.status !== 'live') throw new Error('match already completed');
    if (m.half >= m.config.halves) {
      m.status = 'completed';
      m.winner = m.score[0] === m.score[1] ? null : (m.score[0] > m.score[1] ? 0 : 1);
      return m;
    }
    m.half += 1;
    m.events.push({ half: m.half, type: 'halfstart' });
    return m;
  }

  function rebuild(m) {
    var fresh = newMatch(m.config, m.sides[0], m.sides[1]);
    m.events.forEach(function (e) {
      if (e.type === 'touch') raidTouch(fresh, e.by, e.n);
      else if (e.type === 'tackle' || e.type === 'supertackle') tackle(fresh, e.by);
      else if (e.type === 'bonus') bonus(fresh, e.by);
      else if (e.type === 'empty') emptyRaid(fresh, e.by);
      else if (e.type === 'selfout') selfOut(fresh, e.by);
      else if (e.type === 'halfstart') endHalf(fresh);
      /* 'allout' events are derived markers - re-derived by the scoring calls above */
    });
    return fresh;
  }

  function undo(m) {
    if (!m.events.length) return null;
    var kept = m.events.slice(0, -1);
    /* dropped a derived allout marker -> also drop the scoring event that caused it */
    if (m.events[m.events.length - 1].type === 'allout' && kept.length) kept = kept.slice(0, -1);
    var fresh = rebuild({ config: m.config, sides: m.sides, events: kept });
    m.events = fresh.events; m.score = fresh.score; m.outQueue = fresh.outQueue;
    m.half = fresh.half; m.status = fresh.status; m.winner = fresh.winner;
    return m;
  }

  return { defaultConfig: defaultConfig, newMatch: newMatch, raidTouch: raidTouch, tackle: tackle, bonus: bonus, emptyRaid: emptyRaid, selfOut: selfOut, endHalf: endHalf, onCourt: onCourt, rebuild: rebuild, undo: undo };
});
