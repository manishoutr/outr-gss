/* Item 142 (cricket): rebuild a match's DERIVED state purely from its canonical
   event record, and verify a stored match against that rebuild.

   Canonical record = irreversible facts only: config, teams, toss, dls metadata,
   superOver flag, per-innings openers (initialStriker/initialNonStriker/initialBowler),
   the append-only deliveries log, retirements, the corrections log (originals + ts),
   declared innings and walkover/forfeit results (acts, not derivations).

   Replayed derivatives = striker/nonStriker/currentBowler, per-innings status,
   correctionConflict, freeHitNext, match status/result (except walkover/forfeit).

   Copied unreconstructable fields (never recomputed, reported as copied):
   nextUid (monotonic counter - undo leaves gaps; validated lower-bound only,
   NEVER compared against the rebuild since the rebuild copies it too),
   correction timestamps, dls tables, toss, retirements, the corrections log.

   Recomputed derivatives with no stored counterpart (teamRuns, wicketCount,
   batsmanStats, bowlerStats, matchStats, fallOfWickets, partnership, scorecard,
   chaseInfo) are actually invoked during the rebuild and returned under
   'derived' - they are replayed-only and cannot be claimed as matching stored
   state, because no stored state holds them.

   Participant continuity limit: recomputeAfterEdit adopts the scorer's recorded
   striker/nonStriker/bowler per delivery from the log. Positions are replayed
   from those recorded pairs; continuity of participants across the log is
   adopted, not independently proved.

   A missing/corrupt/incompatible log is UNVERIFIABLE - never a fabricated match. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./engine.js'));
  else root.CricketRebuild = factory(root.CricketEngine);
})(typeof self !== 'undefined' ? self : this, function (E) {
  'use strict';

  var EXTRA_TYPES = [null, 'wide', 'noball', 'bye', 'legbye', 'penalty'];
  var RESULT_TYPES = ['chase', 'defend', 'tie', 'no result', 'super-over', 'walkover', 'forfeit'];
  var MATCH_STATUS = ['not_started', 'live', 'completed'];
  var INN_STATUS = ['live', 'complete', 'declared'];

  /* Last-known canonical schema. Any field outside KNOWN (and not in the runtime
     envelope IGNORE list) is unsupported: the rebuild cannot know whether that
     fact would change the derived state, so the record is UNVERIFIABLE - never
     silently ignored. Runtime envelope fields (added by the DO wrapper, not by
     scoring) are ignored AND listed in the verdict. */
  var CONFIG_KNOWN = ['oversPerInnings', 'ballsPerOver', 'playersPerSide', 'wideRuns', 'noBallRuns', 'wideReball', 'noBallReball', 'maxOversPerBowler', 'freeHit'];
  var MATCH_KNOWN = ['version', 'config', 'teams', 'innings', 'status', 'result', 'toss', 'superOver', 'dls'];
  var MATCH_ENVELOPE = ['id', 'rev', 'baseRev', 'updatedAt', 'fixtureId', 'context', 'editionId', 'readiness'];
  var INN_KNOWN = ['number', 'battingTeam', 'bowlingTeam', 'oversLimit', 'deliveries', 'striker', 'nonStriker', 'currentBowler', 'initialStriker', 'initialNonStriker', 'initialBowler', 'status', 'nextUid', 'retirements', 'corrections', 'superOver', 'freeHitNext', 'correctionConflict'];
  var DEL_KNOWN = ['uid', 'seq', 'over', 'bowler', 'striker', 'nonStriker', 'batRuns', 'extraType', 'extraRuns', 'wicket', 'freeHit', 'edited']; /* edited: set by editDelivery on a corrected event (item 41 trail), derivation-neutral */
  var WICKET_KNOWN = ['type', 'batsmanOut', 'fielder', 'runoutType'];
  var RET_KNOWN = ['name', 'kind', 'over', 'score'];
  var CORR_KNOWN = ['idx', 'original', 'ts'];
  var TOSS_KNOWN = ['batFirst'];
  var DLS_KNOWN = ['g50', 'minOvers', 'innings1', 'innings2'];
  var DLS_INN_KNOWN = ['startOvers', 'suspensions'];
  var DLS_SUSP_KNOWN = ['atStop', 'resumeOversLeft', 'terminated', 'announcedAt']; /* announcedAt: wall-clock ts recorded by the UI when a suspension is announced */
  var DLS_ATSTOP_KNOWN = ['oversLeft', 'wicketsLost'];
  var RESULT_KNOWN = ['winner', 'margin', 'type', 'method'];

  function unknownKeys(obj, known, path, reasons) {
    if (!obj || typeof obj !== 'object') return;
    Object.keys(obj).forEach(function (k) {
      if (known.indexOf(k) === -1) reasons.push(path + '.' + k + ' unsupported field - schema newer than this verifier, cannot verify');
    });
  }

  function deep(x) { return x === undefined ? undefined : JSON.parse(JSON.stringify(x)); }
  function isStr(x) { return typeof x === 'string' && x.length > 0; }
  function isNonNegInt(x) { return Number.isInteger(x) && x >= 0; }
  function isPosInt(x) { return Number.isInteger(x) && x > 0; }
  function isPosNum(x) { return typeof x === 'number' && Number.isFinite(x) && x > 0; }
  function isBool(x) { return typeof x === 'boolean'; }
  function isPlainObj(x) { return !!x && typeof x === 'object' && !Array.isArray(x); }

  /* Structural validation of the canonical record. Returns a list of reasons;
     empty = the record is well-formed enough to attempt a rebuild. Known fields
     with malformed values fail closed - a permissive read of a corrupted fact
     could produce a falsely matching rebuild. */
  function validateRecord(rec) {
    var reasons = [];
    if (!isPlainObj(rec)) return ['record is not an object'];
    if (rec.version !== 1) reasons.push('version ' + JSON.stringify(rec.version) + ' unsupported (expected 1)');
    var c = rec.config;
    if (!isPlainObj(c)) reasons.push('config missing or not an object');
    else {
      if (!isPosInt(c.oversPerInnings)) reasons.push('config.oversPerInnings must be a positive integer');
      if (!isPosInt(c.ballsPerOver)) reasons.push('config.ballsPerOver must be a positive integer');
      if (!isPosInt(c.playersPerSide)) reasons.push('config.playersPerSide must be a positive integer');
      if (c.wideRuns !== undefined && !isNonNegInt(c.wideRuns)) reasons.push('config.wideRuns must be a non-negative integer');
      if (c.noBallRuns !== undefined && !isNonNegInt(c.noBallRuns)) reasons.push('config.noBallRuns must be a non-negative integer');
      if (c.wideReball !== undefined && !isBool(c.wideReball)) reasons.push('config.wideReball must be boolean');
      if (c.noBallReball !== undefined && !isBool(c.noBallReball)) reasons.push('config.noBallReball must be boolean');
      if (c.freeHit !== undefined && !isBool(c.freeHit)) reasons.push('config.freeHit must be boolean');
      if (c.maxOversPerBowler !== undefined && c.maxOversPerBowler !== null && !isPosNum(c.maxOversPerBowler)) reasons.push('config.maxOversPerBowler must be null or a positive number');
      unknownKeys(c, CONFIG_KNOWN, 'config', reasons);
    }
    ['editionId','fixtureId'].forEach(function(k){if(rec[k]!==undefined&&!isStr(rec[k]))reasons.push('match.'+k+' must be a non-empty string');});
    if(rec.readiness!==undefined){if(!isPlainObj(rec.readiness))reasons.push('match.readiness malformed');else{unknownKeys(rec.readiness,['xi','fixture','venue','confirmedAt'],'match.readiness',reasons);['xi','fixture','venue'].forEach(function(k){if(rec.readiness[k]!==undefined&&!isBool(rec.readiness[k]))reasons.push('match.readiness.'+k+' must be boolean');});if(rec.readiness.confirmedAt!==undefined&&(!isNonNegInt(rec.readiness.confirmedAt)))reasons.push('match.readiness.confirmedAt invalid');}}
    unknownKeys(rec, MATCH_KNOWN.concat(MATCH_ENVELOPE), 'match', reasons);
    if (rec.status !== undefined && MATCH_STATUS.indexOf(rec.status) === -1) reasons.push('match.status unknown: ' + JSON.stringify(rec.status));
    if (rec.superOver !== undefined && !isBool(rec.superOver)) reasons.push('match.superOver must be boolean');
    if (rec.result !== undefined && rec.result !== null) {
      if (!isPlainObj(rec.result)) reasons.push('match.result malformed');
      else {
        unknownKeys(rec.result, RESULT_KNOWN, 'match.result', reasons);
        if (RESULT_TYPES.indexOf(rec.result.type) === -1) reasons.push('match.result.type unknown: ' + JSON.stringify(rec.result.type));
        if (rec.result.winner !== null && rec.result.winner !== 0 && rec.result.winner !== 1) reasons.push('match.result.winner must be null, 0 or 1');
        if (!isStr(rec.result.margin)) reasons.push('match.result.margin missing');
        if (rec.result.method !== undefined && !isStr(rec.result.method)) reasons.push('match.result.method must be a string');
      }
    }
    if (rec.toss !== undefined) {
      if (!isPlainObj(rec.toss)) reasons.push('match.toss malformed');
      else {
        unknownKeys(rec.toss, TOSS_KNOWN, 'match.toss', reasons);
        if (rec.toss.batFirst !== 0 && rec.toss.batFirst !== 1) reasons.push('match.toss.batFirst must be 0 or 1');
      }
    }
    if (rec.dls !== undefined) {
      if (!isPlainObj(rec.dls)) reasons.push('match.dls malformed');
      else {
        unknownKeys(rec.dls, DLS_KNOWN, 'match.dls', reasons);
        if (rec.dls.g50 !== undefined && rec.dls.g50 !== null && !isPosNum(rec.dls.g50)) reasons.push('match.dls.g50 must be null or a positive number');
        if (rec.dls.minOvers !== undefined && rec.dls.minOvers !== null && !isPosInt(rec.dls.minOvers)) reasons.push('match.dls.minOvers must be null or a positive integer');
        ['innings1', 'innings2'].forEach(function (k) {
          var di = rec.dls[k];
          if (di === undefined) return;
          if (!isPlainObj(di)) { reasons.push('match.dls.' + k + ' malformed'); return; }
          unknownKeys(di, DLS_INN_KNOWN, 'match.dls.' + k, reasons);
          if (!isPosNum(di.startOvers)) reasons.push('match.dls.' + k + '.startOvers must be a positive number');
          if (!Array.isArray(di.suspensions)) reasons.push('match.dls.' + k + '.suspensions must be an array');
          else di.suspensions.forEach(function (s, si) {
            var sp = 'match.dls.' + k + '.suspensions[' + si + ']';
            if (!isPlainObj(s)) { reasons.push(sp + ' malformed'); return; }
            unknownKeys(s, DLS_SUSP_KNOWN, sp, reasons);
            if (!isPlainObj(s.atStop)) reasons.push(sp + '.atStop missing');
            else {
              unknownKeys(s.atStop, DLS_ATSTOP_KNOWN, sp + '.atStop', reasons);
              if (!isPosNum(s.atStop.oversLeft) && s.atStop.oversLeft !== 0) reasons.push(sp + '.atStop.oversLeft invalid');
              if (!isNonNegInt(s.atStop.wicketsLost)) reasons.push(sp + '.atStop.wicketsLost invalid');
            }
            if (s.resumeOversLeft !== null && s.resumeOversLeft !== undefined && !(typeof s.resumeOversLeft === 'number' && Number.isFinite(s.resumeOversLeft) && s.resumeOversLeft >= 0)) reasons.push(sp + '.resumeOversLeft invalid');
            if (s.terminated !== undefined && !isBool(s.terminated)) reasons.push(sp + '.terminated must be boolean');
            if (s.announcedAt !== undefined && !(typeof s.announcedAt === 'number' && Number.isFinite(s.announcedAt))) reasons.push(sp + '.announcedAt must be a timestamp number');
          });
        });
      }
    }
    if (!Array.isArray(rec.teams) || rec.teams.length !== 2) reasons.push('teams must be an array of 2');
    else rec.teams.forEach(function (t, i) {
      if (!isPlainObj(t) || !isStr(t.name) || !Array.isArray(t.players)) { reasons.push('teams[' + i + '] malformed'); return; }
      unknownKeys(t,['name','players','rosterTeamId'],'teams['+i+']',reasons);
      if(t.rosterTeamId!==undefined&&!isStr(t.rosterTeamId))reasons.push('teams['+i+'].rosterTeamId invalid');
      t.players.forEach(function (pl, pi) { if (!isStr(pl)) reasons.push('teams[' + i + '].players[' + pi + '] not a name string'); });
    });
    if (!Array.isArray(rec.innings)) { reasons.push('innings missing/not an array'); return reasons; }
    rec.innings.forEach(function (ri, ii) {
      var p = 'innings[' + ii + ']';
      if (!isPlainObj(ri)) { reasons.push(p + ' not an object'); return; }
      unknownKeys(ri, INN_KNOWN, p, reasons);
      if (ri.number === undefined) reasons.push(p + '.number missing - innings ordinal is canonical');
      else if (ri.number !== ii + 1) reasons.push(p + '.number ' + JSON.stringify(ri.number) + ' inconsistent with position ' + (ii + 1));
      if (ri.battingTeam !== 0 && ri.battingTeam !== 1) reasons.push(p + '.battingTeam must be 0 or 1');
      if (ri.bowlingTeam === undefined) reasons.push(p + '.bowlingTeam missing');
      else if ((ri.battingTeam === 0 || ri.battingTeam === 1) && ri.bowlingTeam !== 1 - ri.battingTeam) reasons.push(p + '.bowlingTeam ' + JSON.stringify(ri.bowlingTeam) + ' inconsistent with 1-battingTeam');
      if (!isPosNum(ri.oversLimit)) reasons.push(p + '.oversLimit missing/invalid');
      if (ri.status !== undefined && INN_STATUS.indexOf(ri.status) === -1) reasons.push(p + '.status unknown: ' + JSON.stringify(ri.status));
      if (ri.superOver !== undefined && !isBool(ri.superOver)) reasons.push(p + '.superOver must be boolean');
      if (ri.freeHitNext !== undefined && !isBool(ri.freeHitNext)) reasons.push(p + '.freeHitNext must be boolean');
      if (ri.correctionConflict !== undefined && !isBool(ri.correctionConflict)) reasons.push(p + '.correctionConflict must be boolean');
      ['striker', 'nonStriker', 'currentBowler'].forEach(function (k) {
        if (ri[k] !== undefined && ri[k] !== null && !isStr(ri[k])) reasons.push(p + '.' + k + ' must be a name string when present');
      });
      ['initialStriker', 'initialNonStriker', 'initialBowler'].forEach(function (k) {
        if (!isStr(ri[k])) reasons.push(p + '.' + k + ' missing - openers are canonical setup events');
      });
      if (ri.retirements !== undefined) {
        if (!Array.isArray(ri.retirements)) reasons.push(p + '.retirements not an array');
        else ri.retirements.forEach(function (r, i) {
          if (!r || !isStr(r.name) || (r.kind !== 'retired hurt' && r.kind !== 'retired out'))
            reasons.push(p + '.retirements[' + i + '] malformed');
          else unknownKeys(r, RET_KNOWN, p + '.retirements[' + i + ']', reasons);
        });
      }
      if (ri.corrections !== undefined) {
        if (!Array.isArray(ri.corrections)) reasons.push(p + '.corrections not an array');
        else ri.corrections.forEach(function (r, i) {
          if (!r || !Number.isInteger(r.idx) || !isPlainObj(r.original) || typeof r.ts !== 'number')
            reasons.push(p + '.corrections[' + i + '] malformed (original event + ts required)');
          else unknownKeys(r, CORR_KNOWN, p + '.corrections[' + i + ']', reasons);
        });
      }
      if (!Array.isArray(ri.deliveries)) { reasons.push(p + '.deliveries missing/not an array - event log incomplete'); return; }
      if (ri.nextUid !== undefined && !(Number.isInteger(ri.nextUid) && ri.nextUid >= 0)) reasons.push(p + '.nextUid not a non-negative integer');
      var prevUid = 0, legalSoFar = 0;
      var bpo = (c && c.ballsPerOver) || 6;
      ri.deliveries.forEach(function (d, i) {
        var q = p + '.deliveries[' + i + ']';
        if (!isPlainObj(d)) { reasons.push(q + ' not an object'); return; }
        unknownKeys(d, DEL_KNOWN, q, reasons);
        if (d.seq !== i + 1) reasons.push(q + '.seq ' + JSON.stringify(d.seq) + ' - sequence gap/rewrite (expected ' + (i + 1) + ')');
        if (!Number.isInteger(d.uid) || d.uid <= prevUid) reasons.push(q + '.uid not a strictly increasing integer');
        else prevUid = d.uid;
        if (!isStr(d.bowler)) reasons.push(q + '.bowler missing');
        if (!isStr(d.striker)) reasons.push(q + '.striker missing - recorded participant lost');
        if (!isStr(d.nonStriker)) reasons.push(q + '.nonStriker missing - recorded participant lost');
        if (isStr(d.striker) && d.striker === d.nonStriker) reasons.push(q + ' striker equals nonStriker');
        if (!isNonNegInt(d.batRuns)) reasons.push(q + '.batRuns invalid');
        if (!isNonNegInt(d.extraRuns)) reasons.push(q + '.extraRuns invalid');
        if (EXTRA_TYPES.indexOf(d.extraType === undefined ? null : d.extraType) === -1) reasons.push(q + '.extraType unknown: ' + JSON.stringify(d.extraType));
        if (d.wicket != null) {
          if (!isPlainObj(d.wicket) || !isStr(d.wicket.batsmanOut)) reasons.push(q + '.wicket malformed');
          else {
            unknownKeys(d.wicket, WICKET_KNOWN, q + '.wicket', reasons);
            if(d.wicket.fielder!==undefined&&(!isStr(d.wicket.fielder)||!(Array.isArray(rec.teams)&&rec.teams[ri.bowlingTeam]&&Array.isArray(rec.teams[ri.bowlingTeam].players)&&rec.teams[ri.bowlingTeam].players.includes(d.wicket.fielder))))reasons.push(q+'.wicket.fielder must name a recorded fielding player');
            if(d.wicket.runoutType!==undefined&&(d.wicket.type!=='run out'||!['direct','assisted'].includes(d.wicket.runoutType)))reasons.push(q+'.wicket.runoutType is unsupported');
            if (E.WICKET_TYPES.indexOf(d.wicket.type) === -1) reasons.push(q + '.wicket.type unknown: ' + JSON.stringify(d.wicket.type));
            else if (d.wicket.batsmanOut !== d.striker && d.wicket.batsmanOut !== d.nonStriker)
              reasons.push(q + '.wicket.batsmanOut not at the crease on this delivery');
          }
        }
        if (d.freeHit !== undefined && typeof d.freeHit !== 'boolean') reasons.push(q + '.freeHit not boolean');
        if (!isPosInt(d.over)) reasons.push(q + '.over must be a positive integer');
        else {
          var expectedOver = Math.floor(legalSoFar / bpo) + 1;
          if (d.over !== expectedOver) reasons.push(q + '.over ' + d.over + ' inconsistent with log (expected ' + expectedOver + ')');
        }
        if (c && E.isLegalBall(c, d)) legalSoFar += 1;
      });
      if (Number.isInteger(ri.nextUid) && prevUid > 0 && ri.nextUid < prevUid)
        reasons.push(p + '.nextUid ' + ri.nextUid + ' below max delivery uid ' + prevUid + ' - identity counter inconsistent');
    });
    return reasons;
  }

  /* freeHitNext is derivable: set by a no-ball, consumed by the next delivery
     that is not a wide/no-ball (wides and no-balls extend it). */
  function computeFreeHitNext(config, inn) {
    var fh = false;
    inn.deliveries.forEach(function (d) {
      if (fh && d.extraType !== 'wide' && d.extraType !== 'noball') fh = false;
      if (d.extraType === 'noball') fh = true;
    });
    return fh;
  }

  /* Actually invoke the engine's derived-view calculations on the rebuilt state
     and return their outputs. These are genuinely recomputed from the replayed
     log - but the stored match holds no counterpart for them, so they can never
     be claimed as matching stored state. A computation that throws is recorded
     as an error, not silently listed. */
  function computeDerived(match) {
    var derived = { innings: [], chaseInfo: null, errors: [] };
    var computed = [];
    match.innings.forEach(function (inn, i) {
      var d = {};
      try { d.teamRuns = E.teamRuns(inn); computed.push('innings[' + i + '].teamRuns'); } catch (e) { derived.errors.push('innings[' + i + '].teamRuns: ' + e.message); }
      try { d.wicketCount = E.wicketCount(inn); computed.push('innings[' + i + '].wicketCount'); } catch (e) { derived.errors.push('innings[' + i + '].wicketCount: ' + e.message); }
      try { d.batsmanStats = E.batsmanStats(inn); computed.push('innings[' + i + '].batsmanStats'); } catch (e) { derived.errors.push('innings[' + i + '].batsmanStats: ' + e.message); }
      try { d.bowlerStats = E.bowlerStats(match.config, inn); computed.push('innings[' + i + '].bowlerStats'); } catch (e) { derived.errors.push('innings[' + i + '].bowlerStats: ' + e.message); }
      try { d.matchStats = E.matchStats(match.config, inn); computed.push('innings[' + i + '].matchStats'); } catch (e) { derived.errors.push('innings[' + i + '].matchStats: ' + e.message); }
      try { d.fallOfWickets = E.fallOfWickets(match.config, inn); computed.push('innings[' + i + '].fallOfWickets'); } catch (e) { derived.errors.push('innings[' + i + '].fallOfWickets: ' + e.message); }
      try { d.partnership = E.partnership(match.config, inn); computed.push('innings[' + i + '].partnership'); } catch (e) { derived.errors.push('innings[' + i + '].partnership: ' + e.message); }
      try { d.scorecard = E.scorecard(match.config, inn); computed.push('innings[' + i + '].scorecard'); } catch (e) { derived.errors.push('innings[' + i + '].scorecard: ' + e.message); }
      derived.innings.push(d);
    });
    try { derived.chaseInfo = match.innings.length >= 2 ? E.chaseInfo(match) : null; computed.push('chaseInfo'); } catch (e) { derived.errors.push('chaseInfo: ' + e.message); }
    return { derived: derived, computed: computed };
  }

  /* Rebuild derived state from the canonical record. */
  function rebuildMatch(rec) {
    var reasons = validateRecord(rec);
    if (reasons.length) return { ok: false, verdict: 'unverifiable', reasons: reasons };
    var replayed = [], copied = ['config', 'teams'];
    var match = { version: 1, config: deep(rec.config), teams: deep(rec.teams), innings: [], status: 'not_started', result: null };
    if (rec.toss !== undefined) { match.toss = deep(rec.toss); copied.push('toss'); }
    if (rec.superOver) { match.superOver = true; copied.push('superOver'); }
    if (rec.dls !== undefined) { match.dls = deep(rec.dls); copied.push('dls'); }
    var walkoverAct = rec.result && (rec.result.type === 'walkover' || rec.result.type === 'forfeit');

    rec.innings.forEach(function (ri, idx) {
      var p = 'innings[' + idx + ']';
      var inn = {
        number: idx + 1,
        battingTeam: ri.battingTeam,
        bowlingTeam: 1 - ri.battingTeam,
        oversLimit: ri.oversLimit,
        deliveries: deep(ri.deliveries),
        striker: ri.initialStriker,
        nonStriker: ri.initialNonStriker,
        currentBowler: ri.initialBowler,
        initialStriker: ri.initialStriker,
        initialNonStriker: ri.initialNonStriker,
        initialBowler: ri.initialBowler,
        status: 'live'
      };
      if (ri.retirements) { inn.retirements = deep(ri.retirements); copied.push(p + '.retirements'); }
      if (ri.corrections) { inn.corrections = deep(ri.corrections); copied.push(p + '.corrections'); }
      if (ri.superOver) { inn.superOver = true; copied.push(p + '.superOver'); }
      var declaredAct = ri.status === 'declared';
      if (declaredAct) copied.push(p + '.status(declared act)');

      match.innings.push(inn);
      if (match.status === 'not_started') match.status = 'live';

      /* replay positions from the log, adopting the scorer's recorded pairs
         (participant continuity is adopted from the log, not independently proved) */
      E.recomputeAfterEdit(match, inn);
      replayed.push(p + '.striker', p + '.nonStriker', p + '.currentBowler', p + '.correctionConflict');

      if (match.config.freeHit) { inn.freeHitNext = computeFreeHitNext(match.config, inn); replayed.push(p + '.freeHitNext'); }
      /* nextUid is a monotonic counter: undo leaves gaps, so it is not exactly
         reconstructable. Copy when recorded (validation already enforced the
         max-uid lower bound); otherwise fall back to that lower bound. NEVER
         compared in verifyMatch - the rebuild copies it, so a comparison would
         be tautological. */
      if (Number.isInteger(ri.nextUid)) { inn.nextUid = ri.nextUid; copied.push(p + '.nextUid'); }
      else { inn.nextUid = inn.deliveries.length ? Math.max.apply(null, inn.deliveries.map(function (d) { return d.uid; })) : 0; copied.push(p + '.nextUid(lower-bound fallback)'); }

      /* per-innings status */
      if (declaredAct) inn.status = 'declared';
      else if (E.inningsComplete(match.config, inn)) inn.status = 'complete';
      else if (!match.superOver && match.innings.length === 2) {
        var ci = E.chaseInfo(match);
        if (ci && ci.target != null && E.teamRuns(inn) >= ci.target) inn.status = 'complete';
      } else if (match.superOver && inn.superOver) {
        var soA = match.innings.filter(function (i) { return i.superOver; });
        if (soA.length === 2 && E.teamRuns(inn) > E.teamRuns(soA[0])) inn.status = 'complete';
      }
      replayed.push(p + '.status');
    });

    /* match-level lifecycle, mirroring the live engine flow */
    if (walkoverAct) {
      match.status = 'completed';
      match.result = deep(rec.result);
      copied.push('result(walkover/forfeit act)', 'status');
    } else {
      if (match.innings.length >= 2) {
        var inn2 = match.innings[1];
        if (inn2.status === 'complete' || inn2.status === 'declared') E.finishMatch(match);
      }
      if (match.superOver) {
        var so = match.innings.filter(function (i) { return i.superOver; });
        if (so.length) { match.result = null; match.status = 'live'; }   /* startSuperOver cleared the tied result */
        if (so.length === 2 && so[1].status === 'complete') E.finishSuperOver(match);
      }
      replayed.push('status', 'result');
    }
    var dc = computeDerived(match);
    return { ok: true, match: match, replayed: replayed, copied: copied, derived: dc.derived, derivedComputed: dc.computed };
  }

  function diffVal(v) { var s = JSON.stringify(v === undefined ? null : v); return s && s.length > 80 ? s.slice(0, 77) + '...' : s; }

  /* Verify a stored match against a rebuild from its own canonical record. */
  function verifyMatch(stored) {
    var r = rebuildMatch(stored);
    if (!r.ok) return { verdict: 'unverifiable', reasons: r.reasons };
    var diffs = [];
    var m = r.match;
    function cmp(path, a, b) { if (JSON.stringify(a === undefined ? null : a) !== JSON.stringify(b === undefined ? null : b)) diffs.push({ path: path, stored: diffVal(a), rebuilt: diffVal(b) }); }
    m.innings.forEach(function (inn, i) {
      var si = (stored.innings || [])[i] || {}, p = 'innings[' + i + ']';
      cmp(p + '.striker', si.striker, inn.striker);
      cmp(p + '.nonStriker', si.nonStriker, inn.nonStriker);
      /* currentBowler is live-flow state: once an innings closes there is no next
         bowler and any stored value is residue from the scoring session (the engine
         lets setNextBowler land after completion). Compare it only while live. */
      if (inn.status === 'live' || si.status === 'live') cmp(p + '.currentBowler', si.currentBowler, inn.currentBowler);
      cmp(p + '.status', si.status, inn.status);
      cmp(p + '.correctionConflict', !!si.correctionConflict, !!inn.correctionConflict); /* absent == false: the flag is boolean */
      if (m.config.freeHit) cmp(p + '.freeHitNext', si.freeHitNext, inn.freeHitNext);
      /* nextUid is deliberately NOT compared: the rebuild copies the stored value,
         so comparing them proves nothing. Its lower bound is enforced in validation. */
    });
    cmp('status', stored.status, m.status);
    cmp('result', stored.result, m.result);
    /* Context the verdict did or did not have: a completed match without a recorded
       toss (or an innings with no retirements/corrections arrays) must not LOOK as
       well-attested as one with them. */
    var contextPresence = {
      toss: stored.toss !== undefined,
      dls: stored.dls !== undefined,
      superOver: !!stored.superOver,
      corrections: (stored.innings || []).reduce(function (n, i) { return n + ((i.corrections || []).length); }, 0),
      retirements: (stored.innings || []).reduce(function (n, i) { return n + ((i.retirements || []).length); }, 0)
    };
    var ignored = Object.keys(stored).filter(function (k) { return MATCH_ENVELOPE.indexOf(k) !== -1; });
    /* a failed named derived calculation means part of the replay could not be
       produced - that is never a clean 'match'. Downgrade to 'partial' with the
       causes named; the compared-subset verdict stays visible in diffs. */
    var derivedErrors = (r.derived && r.derived.errors) || [];
    var verdict = derivedErrors.length ? 'partial' : (diffs.length ? 'mismatch' : 'match');
    return {
      verdict: verdict,
      diffs: diffs,
      replayed: r.replayed,
      copied: r.copied,
      derived: r.derived,
      recomputedDerivatives: r.derivedComputed,
      partialCauses: derivedErrors.length ? derivedErrors.slice() : undefined,
      limits: [
        'recomputedDerivatives are invoked on the rebuilt state and returned under derived, but the stored record holds no counterpart for them - they are replayed-only, not compared',
        'participant pairs (striker/nonStriker/bowler per delivery) are adopted from the recorded log; continuity across the log is not independently proved',
        'nextUid is copied (validated lower-bound only), never compared - the rebuild copies the stored value, so a comparison would be tautological',
        'acts (toss, dls metadata, retirements, corrections originals+ts, declared innings, walkover/forfeit results) are copied, not reconstructed'
      ],
      contextPresence: contextPresence,
      ignoredEnvelope: ignored
    };
  }

  return { validateRecord: validateRecord, rebuildMatch: rebuildMatch, verifyMatch: verifyMatch };
});
