/* Bijay Cup scoring engine - cricket module.
   Pure JS, no DOM. All match rules come from config; nothing hardcoded.
   Event-sourced: deliveries[] is the append-only log; all stats derive from it. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CricketEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var WICKET_TYPES = ['bowled', 'caught', 'lbw', 'run out', 'stumped', 'hit wicket'];

  function defaultConfig() {
    // PLACEHOLDERS - none of these are agreed settings; setup screen must confirm each.
    return {
      oversPerInnings: null,      // required at setup
      ballsPerOver: 6,
      playersPerSide: 11,
      wideRuns: 1,                // team penalty runs per wide
      noBallRuns: 1,              // team penalty runs per no-ball
      wideReball: true,
      noBallReball: true,
      maxOversPerBowler: null,    // null = no limit enforced (warning only)
      freeHit: false              // tournament rule: free hit after no-ball; off unless configured
    };
  }

  function newMatch(cfg, teamA, teamB) {
    var config = Object.assign(defaultConfig(), cfg || {});
    if (!config.oversPerInnings) throw new Error('config.oversPerInnings is required');
    return {
      version: 1,
      config: config,
      teams: [
        { name: teamA.name, players: teamA.players.slice() },
        { name: teamB.name, players: teamB.players.slice() }
      ],
      innings: [],
      status: 'not_started',
      result: null
    };
  }

  function startInnings(match, battingTeamIdx, strikerName, nonStrikerName, bowlerName) {
    if (match.status === 'completed') throw new Error('match already completed');
    if (strikerName === nonStrikerName) throw new Error('striker and non-striker must be different players');
    var inn = {
      number: match.innings.length + 1,
      battingTeam: battingTeamIdx,
      bowlingTeam: 1 - battingTeamIdx,
      oversLimit: match.config.oversPerInnings,
      deliveries: [],
      striker: strikerName,
      nonStriker: nonStrikerName,
      currentBowler: bowlerName,
      initialStriker: strikerName,
      initialNonStriker: nonStrikerName,
      initialBowler: bowlerName,
      status: 'live'
    };
    if (match.superOver) { inn.superOver = true; inn.oversLimit = 1; }
    match.innings.push(inn);
    match.status = 'live';
    return inn;
  }

  function isLegalBall(config, d) {
    if (d.extraType === 'penalty') return false;
    if (d.extraType === 'wide' && config.wideReball) return false;
    if (d.extraType === 'noball' && config.noBallReball) return false;
    return true;
  }

  function legalBallCount(config, inn) {
    return inn.deliveries.filter(function (d) { return isLegalBall(config, d); }).length;
  }

  function teamRuns(inn) {
    return inn.deliveries.reduce(function (s, d) { return s + d.batRuns + d.extraRuns; }, 0);
  }

  function wicketCount(inn) {
    var n = inn.deliveries.filter(function (d) { return d.wicket; }).length;
    (inn.retirements || []).forEach(function (r) { if (r.kind === 'retired out') n++; });
    return n;
  }

  function batsmanStats(inn) {
    var stats = {};
    inn.deliveries.forEach(function (d) {
      var s = stats[d.striker] || (stats[d.striker] = { runs: 0, balls: 0, out: null });
      s.runs += d.batRuns;
      if (d.extraType !== 'wide' && d.extraType !== 'penalty') s.balls += 1; // wides/penalty don't count as a ball faced
      if (d.wicket && d.wicket.batsmanOut === d.striker) s.out = d.wicket.type;
      if (d.wicket && d.wicket.batsmanOut !== d.striker) {
        var s2 = stats[d.wicket.batsmanOut] || (stats[d.wicket.batsmanOut] = { runs: 0, balls: 0, out: null });
        s2.out = d.wicket.type;
      }
    });
    (inn.retirements || []).forEach(function (r) {
      var sr = stats[r.name] || (stats[r.name] = { runs: 0, balls: 0, out: null });
      if (!sr.out) sr.out = r.kind;
    });
    return stats;
  }

  function bowlerStats(config, inn) {
    var stats = {};
    inn.deliveries.forEach(function (d) {
      var s = stats[d.bowler] || (stats[d.bowler] = { legalBalls: 0, runs: 0, wickets: 0 });
      if (isLegalBall(config, d)) s.legalBalls += 1;
      // wides and no-ball penalties count against the bowler; byes/leg-byes do not
      s.runs += d.batRuns + (d.extraType === 'wide' || d.extraType === 'noball' ? d.extraRuns : 0);
      if (d.wicket && ['bowled', 'caught', 'lbw', 'stumped', 'hit wicket'].indexOf(d.wicket.type) !== -1) s.wickets += 1;
    });
    return stats;
  }

  /* item 61: innings match-stat breakdowns. All figures derive only from the
     recorded deliveries - no invented data. Conventions: balls faced excludes
     wides (never a legal delivery to the batter); a maiden is a COMPLETE over
     with nothing against the bowler (no bat runs, no wides/no-balls; byes and
     leg-byes do not break it); dot-ball % is dots over balls faced. */
  function matchStats(config, inn) {
    var overProg = [], cum = 0;
    var dist = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
    var ballsFaced = 0, dots = 0;
    var bvb = {};            /* batter -> bowler -> {runs, balls} */
    var extras = { wide: 0, noball: 0, bye: 0, legbye: 0, penalty: 0 };
    var overBowler = {};     /* over -> {bowler, againstBowler, legal} */
    inn.deliveries.forEach(function (d) {
      var o = overProg[d.over - 1] || (overProg[d.over - 1] = { over: d.over, runs: 0, wickets: 0, cumulative: 0 });
      o.runs += d.batRuns + d.extraRuns;
      if (d.wicket) o.wickets += 1;
      if (d.extraType && extras[d.extraType] != null) extras[d.extraType] += d.extraRuns;
      if (d.extraType !== 'wide') {
        ballsFaced += 1;
        var br = d.batRuns || 0;
        if (dist[br] != null) dist[br] += 1;
        if (br === 0) dots += 1;   /* ball faced (wides excluded above), nothing off the bat - incl. no-balls/byes/leg-byes faced */
        if (d.striker && d.bowler) {
          var row = bvb[d.striker] || (bvb[d.striker] = {});
          var cell = row[d.bowler] || (row[d.bowler] = { runs: 0, balls: 0 });
          cell.runs += br + (d.extraType === 'noball' ? 0 : 0);
          cell.balls += 1;
        }
      }
      var obKey = d.over + ':' + d.bowler;
      var ob = overBowler[obKey] || (overBowler[obKey] = { bowler: d.bowler, against: 0, legal: 0 });
      ob.against += d.batRuns + (d.extraType === 'wide' || d.extraType === 'noball' ? d.extraRuns : 0);
      if (isLegalBall(config, d)) ob.legal += 1;
    });
    overProg.forEach(function (x) { cum += x.runs; x.cumulative = cum; });
    var maidens = {};
    Object.keys(overBowler).forEach(function (ov) {
      var ob = overBowler[ov];
      if (ob.legal === config.ballsPerOver && ob.against === 0) maidens[ob.bowler] = (maidens[ob.bowler] || 0) + 1;
    });
    /* partnerships: a stand runs from the fall of the previous wicket (or innings
       start) to the next wicket; runs = everything scored during the stand */
    /* powerplay statistics, only when the organizer configured powerplay overs */
    var pp = null;
    if (config.powerplayOvers > 0) {
      var ppRuns = 0, ppWkts = 0, ppLegal = 0;
      inn.deliveries.forEach(function (d) {
        if (d.over > config.powerplayOvers) return;
        ppRuns += d.batRuns + d.extraRuns;
        if (d.wicket) ppWkts += 1;
        if (isLegalBall(config, d)) ppLegal += 1;
      });
      pp = { overs: config.powerplayOvers, runs: ppRuns, wickets: ppWkts,
             done: ppLegal >= config.powerplayOvers * config.ballsPerOver };
    }
    var partnerships = [];
    var cur = null, wktNo = 0;
    inn.deliveries.forEach(function (d) {
      if (!cur) cur = { wicket: wktNo + 1, pair: [d.striker, d.nonStriker], runs: 0, balls: 0 };
      cur.runs += d.batRuns + d.extraRuns;
      if (isLegalBall(config, d)) cur.balls += 1;
      if (d.wicket) { partnerships.push(cur); wktNo += 1; cur = null; }
    });
    if (cur) partnerships.push(cur);   /* unbroken stand at innings end */
    return {
      powerplay: pp,
      partnerships: partnerships,
      overProgression: overProg.filter(Boolean),
      runDistribution: dist,
      ballsFaced: ballsFaced,
      dotBalls: dots,
      dotBallPct: ballsFaced ? Math.round(dots * 1000 / ballsFaced) / 10 : 0,
      batterVsBowler: bvb,
      maidens: maidens,
      extras: extras,
      extrasTotal: extras.wide + extras.noball + extras.bye + extras.legbye + extras.penalty
    };
  }

  /* item 51: chase view with optional D/L Standard Edition revision.
     match.dls (set by the scorer client when the tournament enables the module):
       { g50, innings1: {startOvers, suspensions:[{atStop:{oversLeft,wicketsLost},resumeOversLeft|null}]},
         innings2: {startOvers, suspensions:[...]} }
     Returns {target, par, revised, label?} or {target:null, error} when the
     revision cannot be computed (e.g. G50 unset) - never silently falls back to
     the plain target, which would fabricate a wrong official figure. */
  function dlModule() {
    if (typeof module === 'object' && module.exports) { try { return require('./dls.js'); } catch (e) { return null; } }
    var root = typeof self !== 'undefined' ? self : this;
    return root.DLSEngine || null;
  }
  function chaseInfo(match) {
    if (!match.innings || match.innings.length < 2) return null;
    var first = match.innings[0];
    var S = teamRuns(first);
    var dls = match.dls;
    if (!dls || !dls.innings2) return { target: S + 1, par: S, revised: false };
    var D = dlModule();
    if (!D) return { target: null, par: null, revised: true, error: 'D/L module not loaded' };
    try {
      var track = {};
      var R1 = D.resourcesAvailable(dls.innings1.startOvers, dls.innings1.suspensions, match.config.ballsPerOver, track);
      var R2 = D.resourcesAvailable(dls.innings2.startOvers, dls.innings2.suspensions, match.config.ballsPerOver, track);
      var t = D.revisedTarget(S, R1, R2, dls.g50);
      return { target: t.target, par: t.par, revised: R1 !== R2, r1: R1, r2: R2, label: 'D/L Standard Edition', interpolated: !!track.interpolated };
    } catch (e) {
      return { target: null, par: null, revised: true, error: String((e && e.message) || e) };
    }
  }

  /* item 61: required-run-rate at the end of each over of a chase (innings 2).
     target = first-innings runs + 1; null when there is no chase. */
  function requiredRateSeries(match, inn) {
    if (!match.innings || match.innings.length < 2) return null;
    if (inn.number !== 2 && !inn.superOver) return null;
    var ci = chaseInfo(match);
    if (!ci || ci.target == null) return null;   /* D/L revision uncomputable - no fabricated rate */
    var target = ci.target;
    var limit = inn.oversLimit != null ? inn.oversLimit : match.config.oversPerInnings;
    var totalBalls = limit * match.config.ballsPerOver;
    var series = [];
    var legalSoFar = 0, runsSoFar = 0;
    inn.deliveries.forEach(function (d) {
      runsSoFar += d.batRuns + d.extraRuns;
      if (isLegalBall(match.config, d)) {
        legalSoFar += 1;
        if (legalSoFar % match.config.ballsPerOver === 0) {
          var ballsLeft = totalBalls - legalSoFar;
          var need = target - runsSoFar;
          series.push({
            over: legalSoFar / match.config.ballsPerOver,
            cumRuns: runsSoFar,
            rrr: ballsLeft > 0 ? Math.round((need / (ballsLeft / match.config.ballsPerOver)) * 100) / 100 : (need > 0 ? null : 0)
          });
        }
      }
    });
    return { target: target, series: series };
  }

  function fallOfWickets(config, inn) {
    var fow = [];
    var runs = 0, wkts = 0, legalInOver = {};
    inn.deliveries.forEach(function (d) {
      runs += d.batRuns + d.extraRuns;
      if (isLegalBall(config, d)) legalInOver[d.over] = (legalInOver[d.over] || 0) + 1;
      if (d.wicket) {
        wkts += 1;
        fow.push({ score: runs, wicketNum: wkts, batsmanOut: d.wicket.batsmanOut, type: d.wicket.type, overStr: (d.over - 1) + '.' + (legalInOver[d.over] || 0) });
      }
    });
    (inn.retirements || []).forEach(function (r) {
      if (r.kind !== 'retired out') return;
      wkts += 1;
      fow.push({ score: (r.score != null ? r.score : runs), wicketNum: wkts, batsmanOut: r.name, type: 'retired out', overStr: r.over });
    });
    return fow;
  }

  function oversStr(config, inn) {
    var lb = legalBallCount(config, inn);
    return Math.floor(lb / config.ballsPerOver) + '.' + (lb % config.ballsPerOver);
  }

  function inningsComplete(config, inn) {
    /* super over: innings also ends at 2 wickets (3 nominated batters, ICC playing conditions) */
    if (inn.superOver && wicketCount(inn) >= 2) return true;
    var maxWkts = match_playersPerInningsWicketLimit(config, inn);
    var limit = (inn.oversLimit != null ? inn.oversLimit : config.oversPerInnings);
    return legalBallCount(config, inn) >= limit * config.ballsPerOver ||
           wicketCount(inn) >= maxWkts;
  }

  function match_playersPerInningsWicketLimit(config, inn) {
    return config.playersPerSide - 1;
  }

  function applyDelivery(match, input) {
    var inn = match.innings[match.innings.length - 1];
    if (!inn || inn.status !== 'live') throw new Error('no live innings');
    var config = match.config;
    inn.nextUid = (inn.nextUid || 0) + 1;   /* immutable per-delivery identity: never reused, even after undo */
    var d = {
      uid: inn.nextUid,
      seq: inn.deliveries.length + 1,
      over: Math.floor(legalBallCount(config, inn) / config.ballsPerOver) + 1,
      bowler: inn.currentBowler,
      striker: inn.striker,
      nonStriker: inn.nonStriker,
      batRuns: input.batRuns || 0,           // runs credited to batsman (off the bat)
      extraType: input.extraType || null,    // null | wide | noball | bye | legbye
      extraRuns: 0,
      wicket: input.wicket || null           // {type, batsmanOut, fielder?}
    };
    if (d.extraType === 'wide') d.extraRuns = config.wideRuns + (input.additionalRuns || 0);
    else if (d.extraType === 'noball') d.extraRuns = config.noBallRuns + (input.additionalBatRuns === undefined ? 0 : 0);
    else if (d.extraType === 'bye' || d.extraType === 'legbye' || d.extraType === 'penalty') d.extraRuns = input.additionalRuns || 0;
    /* free hit (when the tournament enables it): the delivery after a no-ball -
       the batter can only be out run out. A wide or another no-ball extends it. */
    if (config.freeHit && inn.freeHitNext) {
      d.freeHit = true;
      if (d.wicket && d.wicket.type !== 'run out') d.wicket = null;
      if (d.extraType !== 'wide' && d.extraType !== 'noball') inn.freeHitNext = false;
    }
    if (config.freeHit && d.extraType === 'noball') inn.freeHitNext = true;
    inn.deliveries.push(d);

    // strike rotation: on odd bat runs; for byes/legbyes/wide additional runs, odd additional runs swap too
    var swapRuns = d.batRuns;
    if (d.extraType === 'wide' || d.extraType === 'bye' || d.extraType === 'legbye') swapRuns += (input.additionalRuns || 0);
    if (swapRuns % 2 === 1) {
      var t = inn.striker; inn.striker = inn.nonStriker; inn.nonStriker = t;
    }
    if (d.wicket) {
      if (d.wicket.batsmanOut === inn.striker) inn.striker = null;       // needs new batsman
      else if (d.wicket.batsmanOut === inn.nonStriker) inn.nonStriker = null;
    }
    var overDone = isLegalBall(config, d) && legalBallCount(config, inn) % config.ballsPerOver === 0;
    if (overDone) {
      var t2 = inn.striker; inn.striker = inn.nonStriker; inn.nonStriker = t2; // end-of-over swap
      inn.currentBowler = null; // needs next bowler
    }
    if (inningsComplete(config, inn)) {
      inn.status = 'complete';
      if (match.superOver) {
        var so = match.innings.filter(function (i) { return i.superOver; });
        if (so.length === 2) finishSuperOver(match);
        else if (teamRuns(so[0]) <= teamRuns(match.innings[0])) { /* still to bat */ }
      } else if (match.innings.length === 2) finishMatch(match);
    } else if (match.superOver && inn.superOver) {
      var soA = match.innings.filter(function (i) { return i.superOver; });
      if (soA.length === 2 && teamRuns(inn) > teamRuns(soA[0])) { inn.status = 'complete'; finishSuperOver(match); }
    } else if (match.innings.length === 2 && inn.number === 2) {
      var ci = chaseInfo(match);
      if (ci && ci.target != null && teamRuns(inn) >= ci.target) {
        // target passed (revised when D/L applies) - chase won, match over immediately
        inn.status = 'complete';
        finishMatch(match);
      }
    }
    return d;
  }

  function setNewBatsman(match, name, position) {
    var inn = match.innings[match.innings.length - 1];
    if (position === 'nonStriker') inn.nonStriker = name; else inn.striker = name;
  }

  function setNextBowler(match, name) {
    var inn = match.innings[match.innings.length - 1];
    inn.currentBowler = name;
  }

  function undoLast(match) {
    var inn = match.innings[match.innings.length - 1];
    if (!inn || inn.deliveries.length === 0) return null;
    var d = inn.deliveries.pop();
    // recompute striker/nonStriker/bowler from scratch - safest way to undo
    recomputePositions(match, inn);
    if (inn.status === 'complete') { inn.status = 'live'; match.result = null; match.status = 'live'; }
    return d;
  }

  /* Correction replay (editDelivery): deterministic rotation is recomputed from the
     openers, but the scorer's later CHOICES are preserved: after a wicket we adopt the
     replacement the scorer actually put in (recorded on the next delivery) when that
     player is still valid, and the next over keeps its recorded bowler. Only when the
     edit makes a recorded participant impossible (batting after being dismissed) do we
     flag correctionConflict and leave the slot for explicit re-pick - never a silent
     remap. */
  function recomputeAfterEdit(match, inn) {
    var config = match.config;
    var ds = inn.deliveries;
    if (!ds.length) { recomputePositions(match, inn); return; }
    var striker = inn.initialStriker, nonStriker = inn.initialNonStriker;
    var bowler = ds[0].bowler;
    var outs = {};
    (inn.retirements || []).forEach(function (r) { if (r.kind === 'retired out') outs[r.name] = true; });
    var conflict = false;
    var legalSoFar = 0;
    for (var i = 0; i < ds.length; i++) {
      var d = ds[i];
      bowler = d.bowler;
      if (d.striker && outs[d.striker]) conflict = true;
      if (d.nonStriker && outs[d.nonStriker]) conflict = true;
      var swapRuns = d.batRuns;
      if (d.extraType === 'wide' || d.extraType === 'bye' || d.extraType === 'legbye') swapRuns += Math.max(0, d.extraRuns - (d.extraType === 'wide' ? config.wideRuns : 0));
      if (swapRuns % 2 === 1) { var t = striker; striker = nonStriker; nonStriker = t; }
      if (d.wicket) {
        outs[d.wicket.batsmanOut] = true;
        var slot = d.wicket.batsmanOut === striker ? 'striker' : (d.wicket.batsmanOut === nonStriker ? 'nonStriker' : null);
        if (slot) {
          var nx = ds[i + 1];
          var survivor = slot === 'striker' ? nonStriker : striker;
          if (nx && (nx.striker === survivor || nx.nonStriker === survivor)) {
            var repl = nx.striker === survivor ? nx.nonStriker : nx.striker;
            if (repl && !outs[repl] && repl !== survivor) {
              striker = nx.striker; nonStriker = nx.nonStriker;   /* adopt the recorded pair */
            } else {
              conflict = true;
              if (slot === 'striker') striker = null; else nonStriker = null;
            }
          } else {
            if (slot === 'striker') striker = null; else nonStriker = null;
          }
        }
      }
      if (isLegalBall(config, d)) {
        legalSoFar += 1;
        if (legalSoFar % config.ballsPerOver === 0) {
          var t2 = striker; striker = nonStriker; nonStriker = t2;
          var nxB = ds[i + 1];
          bowler = nxB && nxB.bowler ? nxB.bowler : null;
        }
      }
    }
    inn.correctionConflict = conflict;
    inn.striker = striker; inn.nonStriker = nonStriker; inn.currentBowler = bowler;
  }

  function recomputePositions(match, inn) {
    // Replay the log from the recorded openers. New-batsman choices are not recoverable from
    // deliveries alone, so after a wicket we restore a placeholder the UI must re-pick
    // (undoing past a wicket is a rare correction path and always re-prompts).
    var config = match.config;
    var striker = inn.initialStriker;
    var nonStriker = inn.initialNonStriker;
    var bowler = inn.initialBowler;
    var legalSoFar = 0;
    inn.deliveries.forEach(function (d) {
      bowler = d.bowler;
      var swapRuns = d.batRuns;
      if (d.extraType === 'wide' || d.extraType === 'bye' || d.extraType === 'legbye') swapRuns += Math.max(0, d.extraRuns - (d.extraType === 'wide' ? config.wideRuns : 0));
      if (swapRuns % 2 === 1) { var t = striker; striker = nonStriker; nonStriker = t; }
      if (d.wicket) {
        if (d.wicket.batsmanOut === striker) striker = null;
        else if (d.wicket.batsmanOut === nonStriker) nonStriker = null;
      }
      if (isLegalBall(config, d)) {
        legalSoFar += 1;
        if (legalSoFar % config.ballsPerOver === 0) { var t2 = striker; striker = nonStriker; nonStriker = t2; bowler = null; }
      }
    });
    inn.striker = striker; inn.nonStriker = nonStriker;
    inn.currentBowler = bowler;
  }

  /* Retired hurt (may return) / retired out (counts as a wicket). Not deliveries:
     recorded on the innings so undo of the last ball cannot erase them silently. */
  function retireBatter(match, name, kind) {
    var inn = match.innings[match.innings.length - 1];
    if (!inn || inn.status !== 'live') throw new Error('no live innings');
    if (kind !== 'retired hurt' && kind !== 'retired out') throw new Error('kind must be retired hurt or retired out');
    if (name !== inn.striker && name !== inn.nonStriker) throw new Error('only a batter at the crease can retire');
    inn.retirements = inn.retirements || [];
    inn.retirements.push({ name: name, kind: kind, over: oversStr(match.config, inn), score: teamRuns(inn) });
    if (name === inn.striker) inn.striker = null; else inn.nonStriker = null;
    if (inningsComplete(match.config, inn)) {
      inn.status = 'complete';
      if (match.innings.length === 2) finishMatch(match);
    }
  }
  /* A retired-hurt batter may bat again: the UI offers them in the new-batter picker. */
  function retiredHurt(inn) {
    return (inn.retirements || []).filter(function (r) { return r.kind === 'retired hurt'; }).map(function (r) { return r.name; });
  }

  /* Declaration: captain closes the innings early. Forfeit: innings conceded. */
  function declareInnings(match) {
    var inn = match.innings[match.innings.length - 1];
    if (!inn || inn.status !== 'live') throw new Error('no live innings');
    inn.status = 'declared';
    if (match.innings.length === 2) finishMatch(match);
  }

  /* Walkover/forfeit: no (further) play; result recorded directly, never inferred. */
  function recordWalkover(match, winnerIdx, kind) {
    if (match.status === 'completed') throw new Error('match already completed');
    if (kind !== 'walkover' && kind !== 'forfeit') throw new Error('kind must be walkover or forfeit');
    match.status = 'completed';
    match.result = { winner: winnerIdx, margin: kind, type: kind };
  }

  /* Super over after a tie: one-over innings each; result decided on super-over runs.
     A further tie stays a tie (no boundary-count invention). */
  function startSuperOver(match, battingTeamIdx, strikerName, nonStrikerName, bowlerName) {
    if (!match.result || match.result.type !== 'tie') throw new Error('super over only after a tied match');
    match.result = null;
    match.status = 'live';
    match.superOver = true;
    return startInnings(match, battingTeamIdx, strikerName, nonStrikerName, bowlerName);
  }
  function finishSuperOver(match) {
    var so = match.innings.filter(function (i) { return i.superOver; });
    var r1 = teamRuns(so[0]), r2 = teamRuns(so[1]);
    match.status = 'completed';
    if (r2 > r1) match.result = { winner: so[1].battingTeam, margin: 'super over', type: 'super-over' };
    else if (r1 > r2) match.result = { winner: so[0].battingTeam, margin: 'super over', type: 'super-over' };
    else match.result = { winner: null, margin: 'tie (super over tied)', type: 'tie' };
  }

  /* In-scorer correction of a recorded delivery in the CURRENT innings (items 40/57):
     replace the delivery, replay positions from the log, and re-evaluate innings state.
     Completed matches are the organizer correction path (server-side, audit-reasoned) -
     never edited here. Editing past a recorded wicket clears that batter slot and the
     UI re-prompts, same convention as undo. */
  function editDelivery(match, deliveryIdx, input) {
    if (match.status === 'completed') throw new Error('match completed - use the organizer correction path');
    var inn = match.innings[match.innings.length - 1];
    if (!inn) throw new Error('no innings');
    var old = inn.deliveries[deliveryIdx];
    if (!old) throw new Error('no such delivery');
    /* item 41: the original event is preserved verbatim in the corrections log -
       a logged correction, never a silent overwrite */
    inn.corrections = inn.corrections || [];
    inn.corrections.push({ idx: deliveryIdx, original: JSON.parse(JSON.stringify(old)), ts: Date.now() });
    if (input.wicket && WICKET_TYPES.indexOf(input.wicket.type) < 0) throw new Error('unknown dismissal type');
    var d = {
      uid: old.uid,   /* a correction is the same event: notes keyed by uid survive it */
      seq: old.seq,
      over: old.over,
      bowler: old.bowler,
      striker: old.striker,
      nonStriker: old.nonStriker,
      batRuns: input.batRuns || 0,
      extraType: input.extraType || null,
      extraRuns: 0,
      wicket: input.wicket || null,
      edited: true
    };
    if (d.extraType === 'wide') d.extraRuns = match.config.wideRuns + (input.additionalRuns || 0);
    else if (d.extraType === 'noball') d.extraRuns = match.config.noBallRuns;
    else if (d.extraType === 'bye' || d.extraType === 'legbye' || d.extraType === 'penalty') d.extraRuns = input.additionalRuns || 0;
    inn.deliveries[deliveryIdx] = d;
    /* free-hit flags downstream may no longer hold: recompute them in the replay */
    inn.freeHitNext = false;
    inn.deliveries.forEach(function (x) { delete x.freeHit; });
    if (match.config.freeHit) inn.deliveries.forEach(function (x) {
      if (inn.freeHitNext) {
        x.freeHit = true;
        if (x.wicket && x.wicket.type !== 'run out') x.wicket = null;
        if (x.extraType !== 'wide' && x.extraType !== 'noball') inn.freeHitNext = false;
      }
      if (x.extraType === 'noball') inn.freeHitNext = true;
    });
    recomputeAfterEdit(match, inn);
    inn.status = 'live';
    match.result = null;
    match.status = 'live';
    if (inningsComplete(match.config, inn)) {
      inn.status = 'complete';
      if (match.superOver) {
        var so = match.innings.filter(function (i) { return i.superOver; });
        if (so.length === 2) finishSuperOver(match);
      } else if (match.innings.length === 2) finishMatch(match);
    } else if (match.superOver && inn.superOver) {
      var soA = match.innings.filter(function (i) { return i.superOver; });
      if (soA.length === 2 && teamRuns(inn) > teamRuns(soA[0])) { inn.status = 'complete'; finishSuperOver(match); }
    } else if (!match.superOver && match.innings.length === 2 && inn.number === 2 && teamRuns(inn) > teamRuns(match.innings[0])) {
      inn.status = 'complete';
      finishMatch(match);
    }
    return d;
  }

  function finishMatch(match) {
    var i1 = match.innings[0], i2 = match.innings[1];
    var r1 = teamRuns(i1), r2 = teamRuns(i2);
    match.status = 'completed';
    var ci = chaseInfo(match);
    if (ci && ci.revised && ci.target != null) {
      var rainEnded = (match.dls && match.dls.innings2 && (match.dls.innings2.suspensions || []).some(function (s) { return s.terminated; }));
      var minOv = match.dls && match.dls.minOvers;
      /* organizer-set minimum overs (tournament playing condition, never a silent
         default): a rain-curtailed chase below it is no result, not a D/L verdict */
      if (rainEnded && minOv > 0 && legalBallCount(match.config, i2) < minOv * match.config.ballsPerOver) {
        match.result = { winner: null, margin: 'no result (rain - minimum ' + minOv + ' overs not faced)', type: 'no result', method: ci.label };
      }
      /* clause 7: revised-target result; margin vs the par (tie) score, labelled with the method */
      else if (r2 >= ci.target) match.result = { winner: i2.battingTeam, margin: (match.config.playersPerSide - 1 - wicketCount(i2)) + ' wickets', type: 'chase', method: ci.label };
      else if (r2 === ci.par) match.result = { winner: null, margin: 'tie', type: 'tie', method: ci.label };
      else match.result = { winner: i1.battingTeam, margin: (ci.par - r2) + ' runs', type: 'defend', method: ci.label };
      return;
    }
    if (r2 > r1) match.result = { winner: i2.battingTeam, margin: (match.config.playersPerSide - 1 - wicketCount(i2)) + ' wickets', type: 'chase' };
    else if (r1 > r2) match.result = { winner: i1.battingTeam, margin: (r1 - r2) + ' runs', type: 'defend' };
    else match.result = { winner: null, margin: 'tie', type: 'tie' };
  }

  /* Current partnership: runs and legal balls since the last wicket (derived, item 8). */
  function partnership(config, inn) {
    var lastWicketIdx = -1;
    inn.deliveries.forEach(function (d, i) { if (d.wicket) lastWicketIdx = i; });
    var runs = 0, balls = 0;
    inn.deliveries.forEach(function (d, i) {
      if (i <= lastWicketIdx) return;
      runs += d.batRuns + d.extraRuns;
      if (isLegalBall(config, d)) balls += 1;
    });
    var pair = [inn.striker, inn.nonStriker].filter(Boolean);
    return { runs: runs, balls: balls, pair: pair };
  }
  /* Over-by-over runs for the recent-over summary (derived, item 8). */
  function overSummary(config, inn) {
    var overs = [];
    inn.deliveries.forEach(function (d) {
      var o = overs[d.over - 1] || (overs[d.over - 1] = { over: d.over, runs: 0, wickets: 0 });
      o.runs += d.batRuns + d.extraRuns;
      if (d.wicket) o.wickets += 1;
    });
    return overs.filter(Boolean);
  }

  function scorecard(config, inn) {
    return {
      inningsNumber: inn.number,
      runs: teamRuns(inn),
      wickets: wicketCount(inn),
      overs: oversStr(config, inn),
      batsmen: batsmanStats(inn),
      bowlers: bowlerStats(config, inn),
      fallOfWickets: fallOfWickets(config, inn),
      status: inn.status
    };
  }

  return {
    defaultConfig: defaultConfig,
    WICKET_TYPES: WICKET_TYPES,
    newMatch: newMatch,
    startInnings: startInnings,
    applyDelivery: applyDelivery,
    matchStats: matchStats,
    requiredRateSeries: requiredRateSeries,
    setNewBatsman: setNewBatsman,
    setNextBowler: setNextBowler,
    undoLast: undoLast,
    scorecard: scorecard,
    teamRuns: teamRuns,
    wicketCount: wicketCount,
    legalBallCount: legalBallCount,
    oversStr: oversStr,
    inningsComplete: inningsComplete,
    retireBatter: retireBatter,
    retiredHurt: retiredHurt,
    declareInnings: declareInnings,
    recordWalkover: recordWalkover,
    startSuperOver: startSuperOver,
    editDelivery: editDelivery,
    partnership: partnership,
    overSummary: overSummary,
    chaseInfo: chaseInfo,
    isLegalBall: isLegalBall, recomputeAfterEdit: recomputeAfterEdit, finishMatch: finishMatch, finishSuperOver: finishSuperOver, batsmanStats: batsmanStats, bowlerStats: bowlerStats, fallOfWickets: fallOfWickets
  };
});
