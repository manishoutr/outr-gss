/* Bijay Cup scorer - cricket module UI. Phone-first, single-screen scoring.
   Overs are set at match setup and locked once play starts (user-confirmed). */
(function () {
'use strict';
var E = CricketEngine;
var LS_KEY = 'bijaycup_cricket_match_v1';

var S = {
  view: 'setup',            // setup | score | scorecard | inningsBreak | result
  match: null,
  sheet: null,              // null | {kind: 'wide'|'noball'|'bye'|'legbye'|'more'|'out'|'newBatsman'|'newBowler'|'penalty', ...}
  outDraft: null,           // wicket sub-flow state
  setup: null,              // setup wizard draft
  notes: {},                // item 60: private scorer notes keyed 'inn<n>:seq<s>' - scorer-only, never in match state
  err: null
};

/* ---------- persistence ---------- */
function save() { try { if (S.match) S.match.updatedAt = Date.now(); localStorage.setItem(LS_KEY, JSON.stringify(S.match)); } catch (e) {} }
function load() { try { var r = localStorage.getItem(LS_KEY); return r ? JSON.parse(r) : null; } catch (e) { return null; } }
function wipe() { try { localStorage.removeItem(LS_KEY); } catch (e) {} }

/* sync stub - the live backend plugs in here later */
function matchId() {
  if (S.match && !S.match.id) { S.match.id = 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  return S.match ? S.match.id : 'default';
}
var Sync = (function () {
  /* Offline-first sync: every state is queued locally first, flushed in order.
     A rejected push (403 revoked / network down) preserves the queue for explicit
     resolution - nothing is silently dropped. #73 #140-144 */
  var QKEY = 'bc-offline-v1';
  var timer = null, inflight = false, lockAsked = false;
  var online = navigator.onLine !== false, blocked = false, staleConflict = false, ctlConflict = null, ctlMsg = null, heldReview = false, heldSnapshot = null, heldMatchId = null, probeTimer = null, lastSync = null, retryTimer = null, notDurable = false, lastRtt = null, pushStartCur = null;
  /* routine-path source guard: unreadable source bytes (syntax OR wrong shape)
     are data too. On read: quarantine verbatim to <key>.corrupt-<ts> and
     surface a notice. FAIL-CLOSED WRITE POLICY: if the quarantine write fails,
     the original bytes stay in place, the key is marked blocked, and every
     later save to that key is a no-op - a fallback [] is never allowed to
     overwrite unpreserved source bytes. */
  var srcBlocked = {};
  var srcNotices = [];
  function guardedLoad(K, shape) {
    var raw = null;
    try { raw = localStorage.getItem(K); } catch (e) { srcBlocked[K] = true; return []; }
    if (raw === null) return [];
    var v;
    try { v = JSON.parse(raw); } catch (e) { v = undefined; }
    var bad = (v === undefined) || (shape === 'array' && !Array.isArray(v)) || (shape === 'object' && (!v || typeof v !== 'object' || Array.isArray(v)));
    if (!bad) return v;
    var qk = K + '.corrupt-' + Date.now();
    try {
      localStorage.setItem(qk, raw);
      localStorage.removeItem(K);
      srcNotices.push({ key: K, quarantineKey: qk, fullLength: raw.length, at: Date.now() });
      /* bytes are preserved now - a block latched by an EARLIER failed
         quarantine attempt (e.g. transient quota) must not silently keep
         dropping saves; only a CURRENT quarantine failure keeps the key
         blocked */
      delete srcBlocked[K];
    } catch (e) { srcBlocked[K] = true; }
    return [];
  }
  function guardedSave(K, str) {
    if (srcBlocked[K]) return false;
    try { localStorage.setItem(K, str); return true; } catch (e) { return false; }
  }
  function loadQ() { return guardedLoad(QKEY, 'array'); }
  var HKEY = 'bc-ctl-hold-v1';
  function saveHold() {
    try {
      if (!ctlConflict && !heldReview) { localStorage.removeItem(HKEY); return; }
      localStorage.setItem(HKEY, JSON.stringify({ kind: heldReview ? 'review' : ctlConflict, msg: ctlMsg, matchId: heldMatchId, snapshot: heldSnapshot, at: Date.now() }));
    } catch (e) {}
  }
  function restoreHold() {
    try {
      var h = JSON.parse(localStorage.getItem(HKEY) || 'null');
      if (!h || !h.matchId) return;
      heldMatchId = h.matchId; heldSnapshot = h.snapshot || null; ctlMsg = h.msg || null;
      if (h.kind === 'review') heldReview = true;
      else { ctlConflict = h.kind; scheduleProbe(5000); }
    } catch (e) {}
  }
  function saveQ(q) { guardedSave(QKEY, JSON.stringify(q)); }
  var DKEY = 'bc-dead-v1';
  /* non-revision rejections (validation/organizer scope) are quarantined here:
     preserved verbatim on the device, never silently discarded, and never
     replayed without an explicit scorer action. */
  var deadMsg = null, deadKind = null;
  function loadDead() { return guardedLoad(DKEY, 'array'); }
  function saveDead(d) { guardedSave(DKEY, JSON.stringify(d)); }
  function enqueue(state) {
    var q = loadQ();
    var id = matchId();
    q = q.filter(function (e) { return e.matchId !== id; });   /* latest snapshot per match wins */
    q.push({ matchId: id, state: state, at: Date.now() });
    saveQ(q);
  }
  function requeueFront(head) {
    /* put the unacked entry back at the front: it is still the oldest and newer
       queued entries already contain its content but must be confirmed after it */
    var q = loadQ();
    q.unshift(head);
    saveQ(q);
  }
  function ackHead(head) {
    lockAsked = false; blocked = false; online = true; lastSync = Date.now();
    if (typeof pushStartCur === 'number') { lastRtt = Date.now() - pushStartCur; pushStartCur = null; }
    if (head.state && typeof head.state.rev === 'number' && typeof S !== 'undefined' && S.match && S.match.id === head.matchId) {
      if (typeof S.match.baseRev !== 'number' || head.state.rev > S.match.baseRev) { S.match.baseRev = head.state.rev; save(); }
      /* rebase newer pending snapshots onto the just-acked commit: full-state
         entries created after it already contain its content, so their base is
         now the acked revision, not the older one they were created against. */
      var qq = loadQ(), rebased = false;
      for (var qi = 0; qi < qq.length; qi++) {
        if (qq[qi].matchId === head.matchId && qq[qi].state && typeof qq[qi].state.rev === 'number' && qq[qi].state.rev > head.state.rev) {
          if (qq[qi].state.baseRev !== head.state.rev) { qq[qi].state.baseRev = head.state.rev; rebased = true; }
        }
      }
      if (rebased) saveQ(qq);
    }
  }
  function flush() {
    if (inflight) return;
    /* organizer suspension / post-resume review: held data is never auto-submitted.
       Resume is detected by probeCtl (read-only); only the explicit Send action
       clears heldReview and re-enables submission. */
    if (ctlConflict || heldReview) return;
    var q = loadQ();
    if (!q.length) return;
    var head = q.shift();
    saveQ(q);
    inflight = true;
    pushStartCur = Date.now();
    fetch('/api/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sport: 'cricket', matchId: head.matchId, state: head.state })
    }).then(async function (r) {
      inflight = false;
      if (r.status === 403) {
        /* server rejected the write (revoked/expired session): keep the queue, flag for resolution */
        requeueFront(head);
        /* deterministic rejection: no timer loop. Retry on sign-in/boot, new
           scoring, reconnect, or the banner's Retry button. */
        blocked = true; online = true; render();
        return;
      }
      if (r.status === 410) {
        /* organizer reset this match: put the rejected in-flight entry back so
           clearIfReset PRESERVES it in the reset archive before purging - a
           reset must never silently discard the only copy of scored state;
           no retry, no banner loop */
        requeueFront(head);
        clearIfReset('bijaycup_cricket_match_v1', 'cricket:' + head.matchId, function (cleared) {
          if (cleared && S.match && S.match.id === head.matchId) { S.match = null; S.view = 'setup'; }
          render(); flush();
        });
        return;
      }
      if (r.status === 409) {
        online = true;
        requeueFront(head);
        var body409 = null; try { body409 = await r.json(); } catch (e) {}
        if (body409 && (body409.conflict === 'scoring-locked' || body409.conflict === 'match-paused')) {
          /* organizer match control: NOT a revision conflict and NOT transport
             offline. Everything already captured (pre-lock unsynced + anything
             tapped before this device learned of the suspension) is PRESERVED but
             HELD: it is never auto-submitted after resume. Further scoring taps
             are blocked (commit/ball/undo guards roll back to heldSnapshot) until
             the organizer lifts the control AND the scorer explicitly chooses
             Send or Discard for the held changes. */
          ctlConflict = body409.conflict;
          ctlMsg = body409.error || null;
          if (heldMatchId !== head.matchId) {
            heldMatchId = head.matchId;
            heldSnapshot = (typeof S !== 'undefined' && S.match && S.match.id === head.matchId) ? JSON.parse(JSON.stringify(S.match)) : null;
          }
          saveHold();
          scheduleProbe(30000); render();
          return;
        }
        if (body409 && body409.conflict) {
          var ck409 = body409.conflict;
          if (ck409 === 'stale' || ck409 === 'same-rev-different-payload' || ck409 === 'base-revision-mismatch') {
            /* revision fork: keep the local queue, flag for explicit resolution */
            staleConflict = true; render();
            return;
          }
          /* non-revision rejection (readiness/tournament/fixture validation): the
             server says this snapshot can never be accepted as-is, and its message
             says why. Quarantine the entry - preserved, surfaced, never auto-replayed -
             then keep flushing so one rejected match cannot wedge other matches' scoring. */
          /* the generic 409 path above already requeued this head - take it back
             out before quarantining, or the next flush re-pushes it forever */
          var qfix = loadQ();
          /* loadQ re-parses, so match by identity fields, never object reference */
          if (qfix.length && qfix[0].matchId === head.matchId && qfix[0].state && head.state && qfix[0].state.rev === head.state.rev) { qfix.shift(); saveQ(qfix); }
          var dq409 = loadDead();
          /* dedupe by exact content, not match+rev alone: two different payloads at
             the same revision are distinct held changes and both must be kept */
          var headJson = null; try { headJson = JSON.stringify(head.state); } catch (e) {}
          if (!dq409.some(function (e) { var ej = null; try { ej = JSON.stringify(e.state); } catch (x) {} return e.matchId === head.matchId && ej !== null && ej === headJson; })) {
            dq409.push({ matchId: head.matchId, state: head.state, at: Date.now(), conflict: ck409, message: body409.message || body409.error || null });
            saveDead(dq409);
          }
          deadKind = ck409; deadMsg = body409.message || body409.error || null;
          render();
          setTimeout(flush, 0);
          return;
        }
        if (!lockAsked && body409 && body409.locked) {
          lockAsked = true;
          if (confirm('This match is being scored on another device. Take over scoring here?')) { takeover(head.matchId); return; }
        }
        scheduleRetry(30000); render();
        return;
      }
      if (r.ok) {
        /* an ack confirms the server accepted the state; only checkpointed:true
           confirms it is durably backed up. Until then keep the match flagged and
           re-push the same snapshot (accepted idempotently) until durable. */
        var ack = null; try { ack = await r.json(); } catch (e) {}
        clearHeld();
        notDurable = !!(ack && ack.checkpointed === false);
        try { if (notDurable) localStorage.setItem('bc-durable-pending', matchId()); else localStorage.removeItem('bc-durable-pending'); } catch (e) {}
        ackHead(head);
        if (notDurable && S.match) { setTimeout(function () { if (S.match) Sync.push(S.match); }, 5000); }
        render();
        flush();
        return;
      }
      requeueFront(head);
      scheduleRetry(10000);
    }).catch(function () {
      inflight = false;
      requeueFront(head);
      online = false;
      scheduleRetry(5000); render();
    });
  }
  function takeover(matchId) {
    var head = (loadQ().filter(function (e) { return e.matchId === matchId; })[0] || null);
    if (!head) { flush(); return; }
    fetch('/api/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sport: 'cricket', matchId: matchId, state: head.state, takeover: true })
    }).then(function (r) {
      if (r.ok) {
        /* takeover accepted: remove the acked head and advance base/rebases */
        saveQ(loadQ().filter(function (e) { return !(e.matchId === head.matchId && e.at === head.at); }));
        ackHead(head);
        lockAsked = false;
      }
      flush();
    }).catch(function () { scheduleRetry(5000); });
  }
  function scheduleRetry(ms) { clearTimeout(retryTimer); retryTimer = setTimeout(flush, ms); }
  function scheduleProbe(ms) { clearTimeout(probeTimer); probeTimer = setTimeout(probeCtl, ms); }
  function probeCtl() {
    /* read-only resume probe: never submits scoring data */
    if (!ctlConflict) return;
    fetch('/api/state').then(function (r) { if(!r.ok)throw Error('Server control check failed');return r.json(); }).then(function (d) {
      if(!d||!d.controls||typeof d.controls!=='object'||Array.isArray(d.controls))throw Error('Incomplete control response');
      var key = 'cricket:' + (heldMatchId || matchId());
      var still = d && d.controls && (d.controls[key] || d.controls.GLOBAL === 'paused');
      if (still) { scheduleProbe(30000); return; }
      /* control lifted: do NOT flush. Hold captured changes for explicit review. */
      ctlConflict = null;
      heldReview = true;
      saveHold();
      render();
    }).catch(function () { scheduleProbe(30000); });
  }
  function clearHeld() { heldReview = false; ctlConflict = null; ctlMsg = null; heldSnapshot = null; heldMatchId = null; clearTimeout(probeTimer); saveHold(); }
  window.addEventListener('online', function () { online = true; render(); flush(); });
  restoreHold();   /* a suspension/review survives reload and offline restart */
  window.addEventListener('offline', function () { online = false; render(); });
  return {
    push: function (state) {
      enqueue(state);
      clearTimeout(timer);
      timer = setTimeout(flush, 250);
    },
    resume: function () { flush(); },
    retry: function () { clearTimeout(retryTimer); if (ctlConflict) { probeCtl(); return; } flush(); },
    /* held-state API for the scoring UI */
    heldBlock: function () {
      if (!ctlConflict && !heldReview) return null;
      return { kind: ctlConflict, review: heldReview, matchId: heldMatchId, snapshot: heldSnapshot };
    },
    sendHeld: function () { if (!heldReview) return; heldReview = false; render(); flush(); },
    /* reset path only: the held match is gone server-side, so its armed hold is
       dead state. clearIfReset owns archive/purge ordering and calls this AFTER
       the hold record is safely archived - disarms in-memory + HKEY for THIS
       match only, so scoring of other matches is not blocked by dead state. */
    releaseHoldIf: function (id) { if (heldMatchId && heldMatchId === id) { clearHeld(); render(); } },
    discardHeld: function () {
      if (!heldReview) return;
      var id = heldMatchId || matchId();
      saveQ(loadQ().filter(function (e) { return e.matchId !== id; }));
      var snap = heldSnapshot; clearHeld();
      return snap;
    },
    restoreDead: function () {
      /* explicit scorer action only: return quarantined entries to the front of
         the queue (oldest first) and flush once. Never automatic. */
      var d = loadDead(); if (!d.length) return 0;
      saveDead([]); deadMsg = null; deadKind = null;
      var qq = loadQ();
      saveQ(d.map(function (e) { return { matchId: e.matchId, state: e.state, at: e.at }; }).concat(qq));
      render(); flush();
      return d.length;
    },
    durable: function () { return !notDurable; },
    markNotDurable: function () { notDurable = true; },
    status: function () {
      var _dl = loadDead();
      return { online: online, blocked: blocked, stale: staleConflict, ctl: ctlConflict, ctlMsg: ctlMsg, held: heldReview, unsynced: loadQ().length, lastSync: lastSync, rtt: lastRtt, dead: _dl.length, deadKind: deadKind || (_dl.length ? _dl[_dl.length - 1].conflict : null), deadMsg: deadMsg || (_dl.length ? _dl[_dl.length - 1].message : null), srcBlocked: Object.keys(srcBlocked), srcNotices: srcNotices.slice() };
    }
  };
})();
function commit() {
  var hb = Sync.heldBlock ? Sync.heldBlock() : null;
  if (hb) {
    /* organizer-suspended or awaiting post-resume review: scoring mutations are
       refused and the model is rolled back to the frozen hold snapshot, so no
       code path can accumulate hidden changes for later submission. */
    if (hb.snapshot && S.match && hb.matchId === S.match.id) { S.match = JSON.parse(JSON.stringify(hb.snapshot)); save(); }
    render();
    return;
  }
  if (S.match) { S.match.rev = (S.match.rev || 0) + 1; if (typeof S.match.baseRev !== 'number') S.match.baseRev = 0; }
  save(); Sync.push(S.match); render();
}

/* ---------- helpers ---------- */
function el(id) { return document.getElementById(id); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
/* item 60: notes live outside the match state (server-enforced privacy); fetch scorer-side only */
function fetchNotes() {
  if (!S.match || !S.match.id) return;
  fetch('/api/notes?sport=cricket&matchId=' + encodeURIComponent(S.match.id))
    .then(function (r) { return r.ok ? r.json() : { notes: {} }; })
    .then(function (d) { S.notes = d.notes || {}; render(); })
    .catch(function () {});
}
function noteKeyFor(inn, d) { return d && typeof d.uid === 'number' ? 'inn' + inn.number + ':uid' + d.uid : null; }
function liveInn() { return S.match && S.match.innings.length ? S.match.innings[S.match.innings.length - 1] : null; }
function cfg() { return S.match.config; }
function err(m) { S.err = m; render(); }

/* item 48: a substituted-out player keeps historical figures but loses ACTIVE
   eligibility - cannot bat, bowl, or be re-selected for the rest of the match */
function subbedOut(teamIdx) {
  var so = {};
  ((S.match && S.match.subs) || []).forEach(function (s) { if (s.team === teamIdx) so[s.out] = true; });
  return so;
}
function remainingBatsmen(teamIdx) {
  var inn = liveInn();
  var out = {};
  inn.deliveries.forEach(function (d) { if (d.wicket) out[d.wicket.batsmanOut] = true; });
  (inn.retirements || []).forEach(function (r) { if (r.kind === 'retired out') out[r.name] = true; });
  var current = [inn.striker, inn.nonStriker], so = subbedOut(teamIdx);
  return S.match.teams[teamIdx].players.filter(function (p) { return !out[p] && current.indexOf(p) === -1 && !so[p]; });
}
function availableBowlers(teamIdx) {
  var inn = liveInn();
  var lastBowler = null;
  for (var i = inn.deliveries.length - 1; i >= 0; i--) { lastBowler = inn.deliveries[i].bowler; if (inn.deliveries[i].bowler) break; }
  var so = subbedOut(teamIdx);
  return S.match.teams[teamIdx].players.filter(function (p) { return p !== lastBowler && !so[p]; });
}
function chase() {
  if (!S.match || S.match.innings.length !== 2) return null;
  var inn = liveInn();
  var ci = E.chaseInfo(S.match);
  if (!ci || ci.target == null) {
    /* never fabricate a target: surface the configuration problem instead */
    return { error: (ci && ci.error) ? ci.error : 'Revised target unavailable', revised: true };
  }
  var t = ci.target;
  var need = t - E.teamRuns(inn);
  var ballsLeft = inn.oversLimit * cfg().ballsPerOver - E.legalBallCount(cfg(), inn);
  return { target: t, need: need, ballsLeft: ballsLeft, rrr: ballsLeft > 0 ? (need / (ballsLeft / cfg().ballsPerOver)).toFixed(1) : '-',
    revised: !!ci.revised, par: ci.par, label: ci.label || null, interpolated: !!ci.interpolated };
}
/* current edition's organizer-set rain rules, from /api/public/editions */
function editionDls() {
  try {
    var list = window.GSS_EDITION_LIST || [];
    var id = window.GSS_EDITION && GSS_EDITION();
    var ed = list.filter(function (x) { return x.id === id; })[0] || list.filter(function (x) { return x.is_default; })[0] || list[0];
    return (ed && ed.dls && ed.dls.enabled) ? ed.dls : null;
  } catch (e) { return null; }
}
function cricketLeft(limit, legalBalls, bpo) {
  /* balls -> cricket notation overs.balls */
  var left = Math.max(0, limit * bpo - legalBalls);
  return Math.floor(left / bpo) + (left % bpo) / 10;
}

/* ---------- setup ---------- */
function startMatch() {
  var g65 = window.GSS_rulesGate ? GSS_rulesGate() : 'ok';
  if (g65 !== 'ok') return err(g65 === 'pending' ? 'Loading tournament settings - one moment before starting.' : 'Tournament settings could not be loaded - go back, retry, or continue with built-in defaults.');
  S.notes = {};   /* item 60: fresh match starts with no private notes */
  var d = S.setup;
  /* item 89: pre-match readiness checklist must be confirmed before play starts */
  if (el('su-ready-xi')) { d.ready = { xi: !!el('su-ready-xi').checked, fixture: !!el('su-ready-fixture').checked, venue: !!el('su-ready-venue').checked }; }
  if (!d.ready || !d.ready.xi || !d.ready.fixture || !d.ready.venue) return err('Complete the pre-match readiness checklist above before starting.');
  var overs = parseInt(d.overs, 10);
  var bpo = parseInt(d.bpo, 10);
  if (!(overs > 0)) return err('Overs per innings is required.');
  if (!(bpo > 0 && bpo <= 10)) return err('Balls per over must be 1-10.');
  var pp = d.pp === '' || d.pp == null ? 0 : parseInt(d.pp, 10);
  if (!(pp >= 0) || pp > overs) return err('Powerplay overs must be 0-' + overs + ' (blank = no powerplay).');
  var names = setupTeamNames(), tA = names[0], tB = names[1];
  var pA = xiList('A'), pB = xiList('B');
  if (!tA || !tB) return err('Both team names are required.');
  if (pA.length < 2 || pB.length < 2) return err('Each team needs at least 2 players.');
  if(d.fixtureId || d.type!=='practice'){
    for(var si=0;si<2;si++){
      var rt=teamById(si===0?d.teamAId:d.teamBId),picked=si===0?pA:pB;
      if(!rt || !rt.squad)return err('Official lineups require a loaded tournament team roster.');
      var bad=picked.filter(function(n){var ps=rt.squad.filter(function(p){return p.name===n;});return ps.length!==1 || ['verified','override'].indexOf(ps[0].eligibility)<0;});
      if(bad.length)return err('Organizer roster verification required: '+bad.join(', '));
    }
  }
  var batFirst = d.batFirst === '0' ? 0 : 1;
  var striker = d.striker, nonStriker = d.nonStriker, bowler = d.bowler;
  if (!striker || !nonStriker || striker === nonStriker) return err('Pick two different opening batsmen.');
  if (!bowler) return err('Pick the opening bowler.');
  S.match = E.newMatch({
    oversPerInnings: overs, ballsPerOver: bpo,
    playersPerSide: batFirst === 0 ? pA.length : pB.length,
    wideRuns: 1, noBallRuns: 1, wideReball: true, noBallReball: true, freeHit: d.freeHit === '1', powerplayOvers: pp > 0 ? pp : null
  }, { name: tA, players: pA }, { name: tB, players: pB });
  if(d.teamAId!=='custom')S.match.teams[0].rosterTeamId=d.teamAId;
  if(d.teamBId!=='custom')S.match.teams[1].rosterTeamId=d.teamBId;
  S.match.toss = { batFirst: batFirst };
  S.match.readiness = { xi: true, fixture: true, venue: true, confirmedAt: Date.now() };
  var ump = (d.umpires || '').trim(), ref = (d.referee || '').trim();
  if (ump || ref) S.match.officials = { umpires: ump, referee: ref };
  if (d.subs === '1') S.match.allowSubs = true;   /* item 48: substitutes permitted for this match (tournament rules), recorded on the state */
  if (d.dlsOn === '1' && editionDls()) {
    /* item 51: organizer-set rain rules applied to this match by explicit scorer choice */
    S.match.dls = { g50: editionDls().g50, minOvers: editionDls().minOvers || null, innings1: { startOvers: overs, suspensions: [] } };
  }
  S.match.context = d.fixtureId ? ((FIXTURES || []).filter(function (f) { return f.id === d.fixtureId; })[0] || {}).stage || d.type : d.type;
  if (d.fixtureId) S.match.fixtureId = d.fixtureId;
  else if (window.GSS_EDITION && GSS_EDITION()) S.match.editionId = GSS_EDITION();
  E.startInnings(S.match, batFirst, striker, nonStriker, bowler);
  S.view = 'score'; S.err = null; S.setup = null;
  commit();
}

/* ---------- setup wizard state ---------- */
var TOURNAMENT = null, TOURNAMENT_FAILED = false, FIXTURES = null;
function applyFixtureToDraft(fid) {
  var f = (FIXTURES || []).filter(function (x) { return x.id === fid; })[0];
  if (!f) return false;
  var d2 = draft();
  d2.fixtureId = f.id;
  if (f.team_a) d2.teamAId = f.team_a;
  if (f.team_b) d2.teamBId = f.team_b;
  if (f.stage) d2.type = f.stage;
  return true;
}
var ME_USERNAME = null, ME_FETCHED = false;
function loadFixtures() {
  if (!ME_FETCHED) { ME_FETCHED = true; fetch('/api/me').then(function (r) { return r.ok ? r.json() : {}; }).then(function (me) { ME_USERNAME = me && me.username || null; }).catch(function () {}); }
  fetch(GSS_EQ('/api/public/fixtures')).then(function (r) { return r.ok ? r.json() : { fixtures: [] }; })
    .then(function (d) {
      /* only fixtures with both teams resolved are startable - the server rejects TBD links */
      FIXTURES = (d.fixtures || []).filter(function (f) { return f.sport === 'cricket' && f.team_a && f.team_b && (f.status === 'upcoming' || f.status === 'live'); });
      if (window.__pendingFixture) { var pf = window.__pendingFixture; window.__pendingFixture = null; applyFixtureToDraft(pf); }
      if (S.view === 'setup' && typeof APP_ACTIVE !== 'undefined' && APP_ACTIVE) render();
    }).catch(function () { FIXTURES = []; });
}
function loadTournament() {
  if (TOURNAMENT || TOURNAMENT_FAILED) return;
  /* prefer live squads from the data API; fall back to the bundled static file */
  fetch(GSS_EQ('/api/public/bootstrap')).then(function (r) { if (!r.ok) throw 0; return r.json(); })
    .then(function (d) {
      var teams = (d.teams || []).map(function (t) { return { id: t.id, name: t.name, pool: t.pool, logo: t.logo, squad: null }; });
      if (!teams.length) throw 0;
      return Promise.all(teams.map(function (t) {
        return fetch(GSS_EQ('/api/public/team?id=' + encodeURIComponent(t.id))).then(function (r) { return r.json(); }).then(function (td) {
          t.squad = (td.squad || []).map(function (p) { return { name: p.name, role: p.role || '', captain: !!p.is_captain, eligibility: p.eligibility }; });
        }).catch(function () { t.squad = []; });
      })).then(function () {
        TOURNAMENT = { teams: teams };
        if (S.view === 'setup' && APP_ACTIVE) render();
      });
    })
    .catch(function () {
      fetch('data/tournament.json').then(function (r) { if (!r.ok) throw 0; return r.json(); })
        .then(function (d) { TOURNAMENT = d; if (S.view === 'setup' && APP_ACTIVE) render(); })
        .catch(function () { TOURNAMENT_FAILED = true; if (S.view === 'setup' && APP_ACTIVE) render(); });
    });
}

/* item 65: organizer rule defaults -> cricket setup prefill.
   GSS_applyRulePrefill only fills a field the scorer has not changed away from
   the previous prefill, so a late-arriving editions fetch refreshes untouched
   fields without clobbering edits. */
function cricketRulePrefill() {
  var sr = (window.GSS_sportRules && GSS_sportRules().cricket) || {};
  return { overs: sr.oversPerInnings ? String(sr.oversPerInnings) : '', bpo: sr.ballsPerOver ? String(sr.ballsPerOver) : '6', freeHit: sr.freeHit ? '1' : '' };
}
window.GSS_applyRulePrefill = function (d, pf) {
  /* touched fields are the scorer's - a refresh only fills fields never
     edited. Equality-to-previous-default can't tell "untouched" apart from
     "deliberately typed the old default", so touch is tracked explicitly. */
  d._touched = d._touched || {};
  if (!d._touched.overs) d.overs = pf.overs;
  if (!d._touched.bpo) d.bpo = pf.bpo;
  if (!d._touched.freeHit) d.freeHit = pf.freeHit;
  return d;
};
document.addEventListener('gss-edition-ready', function () {
  if (!S.setup) return;
  var cur = (window.GSS_EDITION && GSS_EDITION()) || '';
  if (S.setup._edition !== cur) { S.setup = null; }
  else { GSS_applyRulePrefill(S.setup, cricketRulePrefill()); }
  if (S.view === 'setup') render();
});
function draft() {
  var curEd = (window.GSS_EDITION && GSS_EDITION()) || '';
  if (S.setup && S.setup._edition !== curEd) S.setup = null; /* edition switched: reset the draft, never carry another edition's context */
  if (!S.setup) {
    S.setup = { step: 1, teamAId: '', teamBId: '', type: 'practice', overs: '', bpo: '6', xiA: [], xiB: [], nameA: '', nameB: '', customA: '', customB: '', batFirst: '0', striker: '', nonStriker: '', bowler: '', fixtureId: '', freeHit: '', ready: {}, _edition: curEd, _touched: {} };
    GSS_applyRulePrefill(S.setup, cricketRulePrefill());
  }
  return S.setup;
}
function teamById(id) { return (TOURNAMENT.teams || []).filter(function (t) { return t.id === id; })[0] || null; }
function setupTeamNames() {
  var d = draft();
  var tA = d.teamAId === 'custom' ? d.nameA.trim() : (teamById(d.teamAId) || { name: '' }).name;
  var tB = d.teamBId === 'custom' ? d.nameB.trim() : (teamById(d.teamBId) || { name: '' }).name;
  return [tA, tB];
}
function xiList(side) {
  var d = draft();
  if (side === 'A' && d.teamAId === 'custom') return d.customA.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
  if (side === 'B' && d.teamBId === 'custom') return d.customB.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
  return side === 'A' ? d.xiA.slice() : d.xiB.slice();
}

/* ---------- scoring actions ---------- */
var lastBallT = null, paceIvs = [];   /* item 58: in-memory ball-tap intervals for the pace readout; never persisted or published */
function ball(input) {
  if (Sync.heldBlock && Sync.heldBlock()) { render(); return; }
  var inn = liveInn();
  if (!inn || inn.status !== 'live') return;
  if (inn.striker == null || inn.nonStriker == null) { S.sheet = { kind: 'newBatsman' }; return render(); }
  if (inn.currentBowler == null) { S.sheet = { kind: 'newBowler' }; return render(); }
  E.applyDelivery(S.match, input);
  var nowT = Date.now();
  if (lastBallT != null) { paceIvs.push(nowT - lastBallT); if (paceIvs.length > 6) paceIvs.shift(); }
  lastBallT = nowT;
  afterBall();
}
function paceLabel() {
  if (!paceIvs.length) return '';
  var avg = paceIvs.reduce(function (a, b) { return a + b; }, 0) / paceIvs.length / 1000;
  return ' \u00b7 pace ~' + Math.round(avg) + 's/ball';
}
function afterBall() {
  var inn = liveInn();
  if (inn.status === 'complete' || inn.status === 'declared') {
    if (S.match.status === 'completed') { S.view = 'result'; }
    else { S.view = 'inningsBreak'; }
  } else if (inn.striker == null || inn.nonStriker == null) {
    S.sheet = { kind: 'newBatsman' };
  } else if (inn.currentBowler == null) {
    S.sheet = { kind: 'newBowler' };
  }
  S.sheet = S.view === 'score' ? S.sheet : null;
  commit();
}
function undo() {
  if (Sync.heldBlock && Sync.heldBlock()) { render(); return; }
  var innU = liveInn();
  var lastD = innU && innU.deliveries[innU.deliveries.length - 1];
  var lastKey = lastD ? noteKeyFor(innU, lastD) : null;
  /* item 60: undoing a noted ball must never silently reattach the note to the
     re-recorded delivery (a different event gets a fresh uid). The note is kept
     on the server, detached from any ball; the scorer is told explicitly. */
  if (lastKey && S.notes[lastKey] && !confirm('This ball has a private note. Undoing removes the ball; the note is kept on the server but will no longer show on any ball. Continue?')) return;
  E.undoLast(S.match);
  S.sheet = null;
  var inn = liveInn();
  if (S.view === 'result' || S.view === 'inningsBreak') S.view = 'score';
  if (inn && inn.status === 'live' && (inn.striker == null || inn.nonStriker == null)) S.sheet = { kind: 'newBatsman' };
  else if (inn && inn.status === 'live' && inn.currentBowler == null) S.sheet = { kind: 'newBowler' };
  commit();
}

/* ---------- renderers ---------- */
function syncActions() {
  return '<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">' +
    '<button class="ghost" id="sync-retry" style="padding:6px 12px;font-size:13px;width:auto">Retry now</button>' +
    '<button class="ghost" id="sync-export" style="padding:6px 12px;font-size:13px;width:auto">Download local backup</button></div>';
}
function downloadLocalBackup() {
  /* read-only export for organizer reconciliation: the match plus the unsynced
     queue, exactly as stored on this device. No passwords, tokens or session
     data exist in these records, and nothing here is modified. */
  /* shape-checked probes (valid-JSON wrong-shape or null must never throw here) */
  var q0 = []; try { q0 = JSON.parse(localStorage.getItem('bc-offline-v1') || '[]'); } catch (e) {}
  if (!Array.isArray(q0)) q0 = [];
  var dq0 = []; try { dq0 = JSON.parse(localStorage.getItem('bc-dead-v1') || '[]'); } catch (e) {}
  if (!Array.isArray(dq0)) dq0 = [];
  /* eligibility: produce a backup when ANY preservable data exists on this device,
     not only an active match or parseable queues. Blocked source keys (quarantine
     failed - bytes exist ONLY at the source) and quarantined .corrupt-* bytes are
     exactly the cases the organizer needs the file for; the user must not have to
     keep an active game open to get their backup */
  var blockedNow = (typeof Sync !== 'undefined' && Sync.status) ? (Sync.status().srcBlocked || []) : [];
  var quarantineCount = 0;
  try { for (var k0 = 0; k0 < localStorage.length; k0++) { var key0 = localStorage.key(k0); if (key0 && key0.indexOf('.corrupt-') !== -1) quarantineCount++; } } catch (e) {}
  if (!S.match && !q0.length && !dq0.length && !loadResetArchive().length && !blockedNow.length && !quarantineCount) return;
  /* shape-checked like guardedLoad: valid-JSON wrong-shape bytes are NOT a queue
     (they ride in blockedSources/resetArchiveQuarantine verbatim instead) - the
     queue fields keep their array contract either way */
  var q = []; try { q = JSON.parse(localStorage.getItem('bc-offline-v1') || '[]'); } catch (e) {} /* same key as the sync queue, which is module-private */
  if (!Array.isArray(q)) q = [];
  var dq = []; try { dq = JSON.parse(localStorage.getItem('bc-dead-v1') || '[]'); } catch (e) {} /* quarantined rejections, same module-private treatment */
  if (!Array.isArray(dq)) dq = [];
  var payload = {
    exportedAt: new Date().toISOString(),
    kind: 'bijaycup-local-scorer-backup',
    note: 'Scoring saved on this device that the server has not accepted. Share this file with the organizer so they can compare it with the server score before deciding. Importing is a manual admin action - nothing here applies itself.',
    matchId: (S.match && S.match.id) || null,
    match: S.match || null,
    unsyncedQueue: q,
    rejectedHeld: dq,
    resetArchive: loadResetArchive(),
    resetArchiveQuarantine: (function () { var out = []; try { for (var k = 0; k < localStorage.length; k++) { var key = localStorage.key(k); if (key && (key.indexOf('.corrupt-') !== -1)) out.push({ key: key, raw: String(localStorage.getItem(key)) }); } } catch (e) {} return out; })(),
    /* blocked source keys (quarantine failed, fail-closed): their bytes exist ONLY
       at the source key - include them verbatim in the manual backup too, or the
       banner's own "download the backup" advice would lose them on a storage clear.
       Driven by srcBlocked (every CURRENTLY blocked key, syntax- OR shape-blocked),
       not by a parse probe: a valid-JSON wrong-shape value blocks exactly the same
       and must be exported exactly the same */
    blockedSources: (function () {
      var out = [];
      /* srcBlocked lives inside the Sync module; status() exposes its current keys */
      var keys = (typeof Sync !== 'undefined' && Sync.status) ? (Sync.status().srcBlocked || []) : [];
      keys.forEach(function (k2) {
        var raw2 = null, unreadable = false;
        try { raw2 = localStorage.getItem(k2); } catch (e) { unreadable = true; }
        if (unreadable) { out.push({ key: k2, raw: null, note: 'key unreadable (getItem threw)' }); return; }
        out.push({ key: k2, raw: raw2 === null ? null : String(raw2) });
      });
      return out;
    })()
  };
  var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  var a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'bijaycup-local-backup-' + ((S.match && S.match.id) || 'device') + '.json';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
}
function syncBannerInner() {
  var st = Sync.status();
  if (st.ctl) return '<div class="warn warnband">' +
    (st.ctl === 'match-paused' ? (st.ctlMsg || 'Match paused by the organizers') : 'Scoring locked by the organizers') +
    '. Scoring is stopped on this device' + (st.unsynced ? ' - ' + st.unsynced + ' unsynced change(s) captured before this device saw the stop are safely kept here and will NOT be sent without your review' : '') + '.' + syncActions() + '</div>';
  if (st.held) return '<div class="warn warnband">Scoring has resumed. ' + st.unsynced + ' change(s) captured while scoring was suspended were <b>not sent</b>. Review them before deciding.' +
    '<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">' +
    '<button class="ghost" id="sync-sendheld" style="padding:6px 12px;font-size:13px;width:auto">Send suspended changes</button>' +
    '<button class="ghost" id="sync-export" style="padding:6px 12px;font-size:13px;width:auto">Download local backup</button>' +
    '<button class="ghost" id="sync-discardheld" style="padding:6px 12px;font-size:13px;width:auto">Discard suspended changes</button></div></div>';
  var deadNote = st.dead ? ' Also: ' + st.dead + ' previously rejected change(s) held for review on this device (see below after resolving).' : '';
  if (st.stale) return '<div class="err">A newer version of this match exists on the server (scored elsewhere or corrected by admin). Your local changes are preserved on this device (' + st.unsynced + ' unsynced) - ask the admin to resolve before continuing.' + esc(deadNote) + syncActions() + '</div>';
  if (st.dead) return '<div class="err">The server could not accept an update' + (st.deadMsg ? ': ' + esc(String(st.deadMsg).replace(/[.\s]+$/, '')) : '') + '. The rejected change is preserved on this device (' + st.dead + ' held for review' + (st.unsynced ? '; ' + st.unsynced + ' more still syncing' : '') + ') - download the local backup and ask the organizer to resolve.' +
    '<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">' +
    '<button class="ghost" id="sync-export" style="padding:6px 12px;font-size:13px;width:auto">Download local backup</button>' +
    '<button class="ghost" id="sync-dead-restore" style="padding:6px 12px;font-size:13px;width:auto">Return held update(s) to the sync queue</button></div></div>';
  if (st.blocked) return '<div class="err">Sync blocked - the server rejected updates (session revoked or replaced). Your scoring is kept on this device (' + st.unsynced + ' unsynced); sign in again to resume.' + syncActions() + '</div>';
  if (!st.online) return '<div class="warn" style="background:#fdf1dc;padding:8px 12px;border-radius:8px;margin-bottom:10px">Offline - scoring is saved on this device and will sync when the connection returns (' + st.unsynced + ' unsynced).</div>';
  if (st.unsynced) return '<div class="dim" style="margin-bottom:8px">Syncing ' + st.unsynced + ' update(s)...</div>';
  if (Sync.durable && !Sync.durable()) return '<div class="warn" style="background:#fdf1dc;padding:8px 12px;border-radius:8px;margin-bottom:10px">Saved on the server, but its backup is still pending - keep this page open; retrying automatically.</div>';
  if (st.lastSync) return '<div class="dim" style="margin-bottom:8px">All changes synced ' + new Date(st.lastSync).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }) + (st.rtt != null ? ' \u00b7 push ' + (st.rtt / 1000).toFixed(2) + 's' : '') + paceLabel() + '</div>';
  return '';
}
function srcBanner() {
  /* routine-path source guard surfacing (review finding): quarantined source
     bytes and fail-closed write blocks are visible at the top of the scoring
     view, never hidden inside Sync.status(). A blocked save is NOT a silent
     success - the scorer is told new changes are staying in memory only. */
  var st = Sync.status();
  var expBtn = '<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap"><button class="ghost sync-export-btn" style="padding:6px 12px;font-size:13px;width:auto">Download local backup</button></div>';
  if (st.srcBlocked && st.srcBlocked.length) return '<div class="err">A saved sync record on this device is unreadable and could not be backed up automatically. To protect the original data, updates are NOT being added to this device\'s sync queue right now - and if browser storage is full, new scoring may not be saved on this device either. Download the local backup now and free up browser storage before closing this page.' + expBtn + '</div>';
  if (st.srcNotices && st.srcNotices.length) return '<div class="warn warnband">A previously saved sync record on this device was unreadable; its original bytes were preserved separately and are included in Download local backup. Scoring and saving continue normally.' + expBtn + '</div>';
  return '';
}
function syncBanner() { return srcBanner() + archNoteGlobal() + syncBannerInner(); }
function archNoteGlobal() {
  var archN = loadResetArchive().length;
  var expBtn = '<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap"><button class="ghost sync-export-btn" style="padding:6px 12px;font-size:13px;width:auto">Download local backup</button></div>';
  if (resetArchiveFailed) return '<div class="err">The server reset a match, and this device could not preserve a local copy of its unsynced changes (storage full or blocked). Nothing was deleted - the changes are still on this device. Free up browser storage, then download the local backup.' + expBtn + '</div>';
  if (archN) return '<div class="warn warnband">The server reset ' + archN + ' match update batch(es). Their unsynced changes are preserved on this device and included in Download local backup - they are never re-sent automatically.' + expBtn + '</div>';
  return '';
}
function applyHeldDisabled(app, heldNow) {
  /* native disabled: keyboard (Enter/Space), AT and programmatic .click() are all
     blocked by the platform, not just pointer events. Non-mutating controls stay
     enabled: sync band actions, view tabs, and anything marked data-hold-ok. */
  var ctrls = app.querySelectorAll('button, input, select, textarea');
  for (var i = 0; i < ctrls.length; i++) {
    var c = ctrls[i];
    var exempt = c.closest('.warnband') || c.hasAttribute('data-nav') || c.hasAttribute('data-hold-ok');
    if (heldNow && !exempt) { c.disabled = true; c.setAttribute('aria-disabled', 'true'); }
    else if (!heldNow && c.getAttribute('aria-disabled') === 'true') { c.disabled = false; c.removeAttribute('aria-disabled'); }
  }
}
function render() {
  if (!APP_ACTIVE) return;
  var stale = el('sheetbg'); if (stale) stale.remove();
  var app = el('app');
  var heldNow = !!(Sync.heldBlock && Sync.heldBlock());
  if (heldNow) app.classList.add('held-off'); else app.classList.remove('held-off');
  Promise.resolve().then(function () { var a2 = el('app'); if (a2) applyHeldDisabled(a2, !!(Sync.heldBlock && Sync.heldBlock())); });
  if (S.view === 'setup') app.innerHTML = syncBanner() + vSetup();
  else if (S.view === 'score') { app.innerHTML = syncBanner() + vScore(); bind(); if (S.sheet) renderSheet(); Promise.resolve().then(function () { var a2 = el('app'); if (a2) applyHeldDisabled(a2, !!(Sync.heldBlock && Sync.heldBlock())); }); return; }
  else if (false) {}
  else if (S.view === 'scorecard') app.innerHTML = vScorecard();
  else if (S.view === 'inningsBreak') app.innerHTML = vInningsBreak();
  else if (S.view === 'result') app.innerHTML = vResult();
  else if (S.view === 'superSetup') app.innerHTML = vSuperSetup();
  if (S.sheet) renderSheet();
  bind();
}

function vSetup() {
  var d = draft();
  var head = '<div class="wrap">' +
    '<div class="brandrow"><img class="brand-logo" src="logos/outr-gss-512.png" alt="OUTR GSS"><div><h1 class="brand">OUTR <span>GSS</span></h1><h2>' + esc((window.GSS_EDITION_NAME && GSS_EDITION_NAME()) || '') + ' Cricket - match setup</h2></div></div>' +
    (S.err ? '<div class="err">' + esc(S.err) + '</div>' : '');
  if (!TOURNAMENT && !TOURNAMENT_FAILED) { loadTournament(); return head + '<div class="card"><p class="dim">Loading teams...</p></div></div>'; }

  var teamOpts = function (sel) {
    var o = '<option value="">Choose team</option>';
    if (TOURNAMENT) {
      ['A', 'B'].forEach(function (p) {
        o += '<optgroup label="Pool ' + p + '">' + TOURNAMENT.teams.filter(function (t) { return t.pool === p; }).map(function (t) {
          return '<option value="' + t.id + '"' + (sel === t.id ? ' selected' : '') + '>' + esc(t.name) + '</option>';
        }).join('') + '</optgroup>';
      });
      /* knockout qualifiers and admin-created teams often sit outside pools
         A/B: list them too so a fixture-picked team is visibly selected
         instead of the select falling back to "Choose team" while the draft
         holds its id */
      var rest = TOURNAMENT.teams.filter(function (t) { return t.pool !== 'A' && t.pool !== 'B'; });
      if (rest.length) o += '<optgroup label="Other teams">' + rest.map(function (t) {
        return '<option value="' + t.id + '"' + (sel === t.id ? ' selected' : '') + '>' + esc(t.name) + '</option>';
      }).join('') + '</optgroup>';
    }
    o += '<option value="custom"' + (sel === 'custom' ? ' selected' : '') + '>Custom team (other tournament)</option>';
    return o;
  };
  var steps = '<div class="stepper">' + [1, 2, 3].map(function (n) {
    return '<span class="step' + (d.step === n ? ' on' : d.step > n ? ' done' : '') + '">' + n + '</span>';
  }).join('<span class="stepline"></span>') + '</div>';

  if (d.step === 1) {
    var fixCard = '';
    if (FIXTURES && FIXTURES.length) {
      fixCard = '<div class="card"><h3>Scheduled matches</h3>' + FIXTURES.map(function (f) {
        var on = d.fixtureId === f.id;
        return '<button class="xirow fixture-pick' + (on ? ' on' : '') + '" data-fixture="' + esc(f.id) + '">' +
          '<span class="xiname">' + esc(f.label || (f.team_a + ' v ' + f.team_b)) + '</span>' +
          '<span class="xirole">' + (f.starts_at ? new Date(f.starts_at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '') + (f.status === 'live' ? ' · live' : '') +
            (f.scorer ? (ME_USERNAME && f.scorer === ME_USERNAME ? ' · Assigned to you' : ' · scorer @' + f.scorer) : '') + '</span>' +
          '<span class="xicheck">' + (on ? '&#10003;' : '') + '</span></button>';
      }).join('') + (d.fixtureId ? '<button class="ghost" id="su-clearfix">Start a different match instead</button>' : '') + '</div>';
    }
    return head + steps + fixCard +
      '<div class="card"><h3>Teams</h3>' +
      '<label>Team A</label><select id="su-teamA">' + teamOpts(d.teamAId) + '</select>' +
      (d.teamAId === 'custom' ? '<label>Team A name</label><input id="su-nameA" value="' + esc(d.nameA) + '" placeholder="Team A name">' : '') +
      '<label>Team B</label><select id="su-teamB">' + teamOpts(d.teamBId) + '</select>' +
      (d.teamBId === 'custom' ? '<label>Team B name</label><input id="su-nameB" value="' + esc(d.nameB) + '" placeholder="Team B name">' : '') +
      '</div>' +
      '<div class="card"><h3>Format</h3><label>Preset (fills overs - adjust anything below)</label><div class="preset-row">' +
      [['20', 'T20 - 20 overs'], ['10', 'T10 - 10 overs'], ['6', 'Quick 6 - 6 overs']].map(function (p) {
        return '<button class="pbtn" data-preset-overs="' + p[0] + '">' + p[1] + '</button>';
      }).join('') + '</div>' +
      '<label>Match type</label><select id="su-type">' +
      '<option value="practice"' + (d.type === 'practice' ? ' selected' : '') + '>Practice / exhibition - does not count</option>' +
      '<option value="pool"' + (d.type === 'pool' ? ' selected' : '') + '>Pool match - counts on points table</option>' +
      '<option value="knockout"' + (d.type === 'knockout' ? ' selected' : '') + '>Knockout - no points</option></select>' +
      '<label>Overs per innings</label><input id="su-overs" type="number" min="1" max="50" value="' + esc(d.overs) + '" placeholder="e.g. 10">' +
      '<label>Balls per over</label><input id="su-bpo" type="number" min="1" max="10" value="' + esc(d.bpo) + '"></div>' +
      '<label class="checkrow"><input id="su-freehit" type="checkbox"' + (d.freeHit === '1' ? ' checked' : '') + '> Free hit after every no-ball (tournament rule)</label>' +
      '<label class="checkrow"><input id="su-subs" type="checkbox"' + (d.subs === '1' ? ' checked' : '') + '> Allow injury/concussion substitutes (only when the tournament rules permit)</label>' +
      '<label>Powerplay overs (optional)</label><input id="su-pp" type="number" min="0" max="50" value="' + esc(d.pp || '') + '" placeholder="blank = no powerplay">' +
      (editionDls() ?
        '<label class="checkrow"><input id="su-dls" type="checkbox"' + (d.dlsOn === '1' ? ' checked' : '') + '> Rain rules: D/L Standard Edition revised targets (G50 ' + esc(String(editionDls().g50 != null ? editionDls().g50 : 'not set')) + ', set by the organizers)</label>' +
        '<p class="note">If rain shortens this match, revised targets are calculated by the published D/L Standard Edition table - not the ICC professional calculator. Leave off to score without rain revisions.</p>' : '') +
      '<label>Umpires (optional)</label><input id="su-umpires" type="text" maxlength="120" value="' + esc(d.umpires || '') + '" placeholder="e.g. R. Sahoo, P. Das">' +
      '<label>Match referee (optional)</label><input id="su-referee" type="text" maxlength="80" value="' + esc(d.referee || '') + '" placeholder="e.g. Prof. Mishra">' +
      '<button class="primary big" data-setup-next="1">Next: playing XI</button>' +
      '<p class="note">Overs lock once the match starts.</p></div>';
  }

  if (d.step === 2) {
    var side = function (s) {
      var isCustom = (s === 'A' ? d.teamAId : d.teamBId) === 'custom';
      var name = setupTeamNames()[s === 'A' ? 0 : 1];
      if (isCustom) {
        return '<div class="card"><h3>' + esc(name) + ' - players</h3>' +
          '<label>Players (one per line)</label><textarea id="su-custom' + s + '" rows="8">' + esc(s === 'A' ? d.customA : d.customB) + '</textarea></div>';
      }
      var t = teamById(s === 'A' ? d.teamAId : d.teamBId);
      var xi = s === 'A' ? d.xiA : d.xiB;
      if (!t.squad) return '<div class="card"><h3>' + esc(t.name) + '</h3><p class="dim">Loading squad...</p></div>';
      if (!t.squad.length) return '<div class="card"><h3>' + esc(t.name) + '</h3><p class="dim">No squad loaded for this team yet - ask the admin to upload squads, or use a custom team below.</p></div>';
      var rows = t.squad.map(function (p) {
        var on = xi.indexOf(p.name) >= 0;
        return '<button class="xirow' + (on ? ' on' : '') + '" data-xi="' + s + '|' + esc(p.name) + '">' +
          '<span class="xiname">' + esc(p.name) + '</span><span class="xirole">' + esc(p.role) + '</span>' +
          '<span class="xicheck">' + (on ? '&#10003;' : '') + '</span></button>';
      }).join('');
      return '<div class="card"><h3>' + esc(t.name) + ' - playing XI <span class="xicount" id="xicount' + s + '">' + xi.length + '/11</span></h3>' +
        '<img class="xilogo" src="' + esc(t.logo) + '" alt="">' + rows + '</div>';
    };
    return head + steps + side('A') + side('B') +
      '<div class="navrow"><button class="ghost" data-setup-back="1">Back</button><button class="primary" data-setup-next="1">Next: toss &amp; openers</button></div></div>';
  }

  // step 3: toss & openers
  var batXI = d.batFirst === '0' ? xiList('A') : xiList('B');
  var bowlXI = d.batFirst === '0' ? xiList('B') : xiList('A');
  var names = setupTeamNames();
  var opts = function (list, sel) {
    return '<option value="">Choose</option>' + list.map(function (p) { return '<option' + (sel === p ? ' selected' : '') + '>' + esc(p) + '</option>'; }).join('');
  };
  return head + steps +
    '<div class="card"><h3>Batting first</h3><label>Team batting first</label><select id="su-batFirst">' +
    '<option value="0"' + (d.batFirst === '0' ? ' selected' : '') + '>' + esc(names[0]) + '</option>' +
    '<option value="1"' + (d.batFirst === '1' ? ' selected' : '') + '>' + esc(names[1]) + '</option></select></div>' +
    '<div class="card"><h3>Opening batters</h3>' +
    '<label>Striker</label><select id="su-striker">' + opts(batXI, d.striker) + '</select>' +
    '<label>Non-striker</label><select id="su-nonstriker">' + opts(batXI, d.nonStriker) + '</select></div>' +
    '<div class="card"><h3>Opening bowler</h3>' +
    '<label>Bowler</label><select id="su-bowler">' + opts(bowlXI, d.bowler) + '</select></div>' +
    '<div class="card"><h3>Pre-match readiness checklist</h3>' +
    '<p class="dim">Confirm each item before starting. This is recorded with the match.</p>' +
    '<label style="display:flex;align-items:flex-start;gap:8px;cursor:pointer;padding:6px 0"><input type="checkbox" id="su-ready-xi"' + (d.ready && d.ready.xi ? ' checked' : '') + ' style="margin-top:3px;flex:0 0 auto;width:18px;height:18px"><span>Both playing XIs are confirmed and both teams are present at the venue</span></label>' +
    '<label style="display:flex;align-items:flex-start;gap:8px;cursor:pointer;padding:6px 0"><input type="checkbox" id="su-ready-fixture"' + (d.ready && d.ready.fixture ? ' checked' : '') + ' style="margin-top:3px;flex:0 0 auto;width:18px;height:18px"><span>Fixture, teams, overs and match settings on this screen are correct</span></label>' +
    '<label style="display:flex;align-items:flex-start;gap:8px;cursor:pointer;padding:6px 0"><input type="checkbox" id="su-ready-venue"' + (d.ready && d.ready.venue ? ' checked' : '') + ' style="margin-top:3px;flex:0 0 auto;width:18px;height:18px"><span>Venue is ready and officials (umpire/referee) are in place</span></label></div>' +
    '<div class="navrow"><button class="ghost" data-setup-back="1">Back</button><button class="primary" id="btn-start">Start match</button></div>' +
    '<p class="note">New batters and bowlers during the match are picked from these XIs.</p></div>';
}

function vScore() {
  var inn = liveInn(), c = cfg();
  var sc = E.scorecard(c, inn);
  var batTeam = S.match.teams[inn.battingTeam];
  var crr = E.legalBallCount(c, inn) > 0 ? (sc.runs / (E.legalBallCount(c, inn) / c.ballsPerOver)).toFixed(1) : '0.0';
  var ch = chase();
  var chipStart = Math.max(0, inn.deliveries.length - c.ballsPerOver * 2);
  var chips = inn.deliveries.slice(chipStart).map(function (d, i) {
    var t = d.wicket ? 'W' : (d.extraType === 'wide' ? 'Wd' : d.extraType === 'noball' ? 'Nb' : d.extraType === 'bye' ? d.extraRuns + 'B' : d.extraType === 'legbye' ? d.extraRuns + 'LB' : String(d.batRuns));
    var nk = noteKeyFor(inn, d); return '<span class="chip' + (d.wicket ? ' w' : '') + (d.edited ? ' ed' : '') + (nk && S.notes[nk] ? ' nt' : '') + '" data-editball="' + (chipStart + i) + '" title="Tap to correct this ball">' + t + '</span>';
  }).join('');
  var bats = [inn.striker, inn.nonStriker].map(function (name) {
    if (!name) return '';
    var st = sc.batsmen[name] || { runs: 0, balls: 0 };
    return '<div class="prow' + (name === inn.striker ? ' strike' : '') + '"><span>' + esc(name) + (name === inn.striker ? ' *' : '') + '</span><span>' + st.runs + ' (' + st.balls + ')</span></div>';
  }).join('');
  var bl = inn.currentBowler ? (sc.bowlers[inn.currentBowler] || { legalBalls: 0, runs: 0, wickets: 0 }) : null;
  var bowlLine = inn.currentBowler ? esc(inn.currentBowler) + ' - ' + Math.floor(bl.legalBalls / c.ballsPerOver) + '.' + (bl.legalBalls % c.ballsPerOver) + ' ov, ' + bl.runs + '/' + bl.wickets : 'Bowler needed';
  return '<div class="wrap">' +
    '<div class="tabs"><button class="on" data-nav="score">Scoring</button><button data-nav="scorecard">Scorecard</button></div>' +
    (S.err ? '<div class="err">' + esc(S.err) + '</div>' : '') +
    (inn.correctionConflict ? '<div class="err">A correction affected later deliveries - re-pick the batters before scoring.</div>' : '') +
    '<div class="status"><div class="s-team">' + esc(batTeam.name) + ' <span>' + (inn.superOver ? 'super over' : 'inn ' + inn.number + '/2') + '</span></div>' +
    '<div class="s-score">' + sc.runs + '-' + sc.wickets + '</div>' +
    '<div class="s-sub">Ov ' + sc.overs + ' / ' + inn.oversLimit + ' &middot; CRR ' + crr + '</div>' +
    (ch ? (ch.error
      ? '<div class="s-chase">' + esc(ch.error) + '</div>'
      : '<div class="s-chase">Target ' + ch.target + (ch.revised ? ' <span class="dim">(revised - ' + esc(ch.label) + ', par ' + ch.par + (ch.interpolated ? ' - interpolated' : '') + ')</span>' : '') + ' &middot; need ' + Math.max(0, ch.need) + ' off ' + ch.ballsLeft + ' (RRR ' + ch.rrr + ')</div>') : '') +
    (c.freeHit && inn.freeHitNext ? '<div class="s-chase">FREE HIT</div>' : '') +
    '</div>' +
    '<div class="players">' + bats + '<div class="prow bowl"><span>' + bowlLine + '</span></div></div>' +
    '<div class="strip">' + (chips || '<span class="dim">no balls yet</span>') + '</div>' +
    '<div class="pad">' +
    '<button class="pbtn" data-ball="0">0</button><button class="pbtn" data-ball="1">1</button><button class="pbtn" data-ball="2">2</button><button class="pbtn" data-ball="3">3</button><button class="pbtn" data-ball="4">4</button>' +
    '<button class="pbtn six" data-ball="6">6</button><button class="pbtn x" data-x="wide">Wide</button><button class="pbtn x" data-x="noball">NB</button><button class="pbtn x" data-x="bye">Bye</button><button class="pbtn x" data-x="legbye">LB</button>' +
    '<button class="pbtn x" data-x="more">More</button><button class="pbtn undo" data-x="undo">Undo</button><button class="pbtn out" data-x="out">OUT</button>' +
    '</div>' +
    '<div class="dangerzone"><button class="ghost danger" data-nr="1">End match - no result (rain / abandoned)</button></div></div>';
}

/* item 48: substitution + participation record on the scorer scorecard */
function subsHtml(m) {
  if (!m.subs || !m.subs.length) return '';
  return '<p class="dim">Substitutes: ' + m.subs.map(function (s) {
    return esc(s.in) + ' for ' + esc(s.out) + ' (' + esc(m.teams[s.team].name) + ' - ' + esc(s.kind) + (s.over != null ? ', ov ' + s.over : '') + ')';
  }).join('; ') + '</p>';
}
function vScorecard() {
  var inn = liveInn(), c = cfg();
  var sc = E.scorecard(c, inn);
  var rows = Object.keys(sc.batsmen).map(function (n) {
    var b = sc.batsmen[n];
    return '<tr><td>' + esc(n) + (b.out ? ' <span class="dim">' + esc(b.out) + '</span>' : '') + '</td><td>' + b.runs + '</td><td>' + b.balls + '</td></tr>';
  }).join('');
  var bows = Object.keys(sc.bowlers).map(function (n) {
    var b = sc.bowlers[n];
    return '<tr><td>' + esc(n) + '</td><td>' + Math.floor(b.legalBalls / c.ballsPerOver) + '.' + (b.legalBalls % c.ballsPerOver) + '</td><td>' + b.runs + '</td><td>' + b.wickets + '</td></tr>';
  }).join('');
  var fow = sc.fallOfWickets.map(function (f) { return f.wicketNum + '-' + f.score + ' (' + esc(f.batsmanOut) + ')'; }).join(', ') || '-';
  return '<div class="wrap">' +
    '<div class="tabs"><button data-nav="score">Scoring</button><button class="on" data-nav="scorecard">Scorecard</button></div>' +
    '<div class="card"><h3>' + esc(S.match.teams[inn.battingTeam].name) + ' - ' + sc.runs + '/' + sc.wickets + ' (' + sc.overs + ' ov)</h3>' +
    '<table><tr><th>Batsman</th><th>R</th><th>B</th></tr>' + rows + '</table>' +
    '<table><tr><th>Bowler</th><th>O</th><th>R</th><th>W</th></tr>' + bows + '</table>' +
    '<p class="dim">Fall of wickets: ' + fow + '</p>' + subsHtml(S.match) + '</div>' +
    '<button class="ghost" id="btn-back">Back to scoring</button></div>';
}

function vInningsBreak() {
  var inn = liveInn(), c = cfg();
  var sc = E.scorecard(c, inn);
  var dlsOn = !!(S.match.dls && !S.match.superOver);
  var ci2 = dlsOn ? E.chaseInfo(Object.assign({}, S.match, { innings: S.match.innings.concat([{ number: 2, deliveries: [] }]) })) : null;
  var t = (ci2 && ci2.target != null) ? ci2.target : E.teamRuns(inn) + 1;
  var tNote = (ci2 && ci2.revised) ? ' <span class="dim">(revised - ' + esc(ci2.label) + ')</span>' : '';
  return '<div class="wrap"><h2>' + (S.match.superOver ? 'Super over - changeover' : 'Innings break') + '</h2>' +
    '<div class="status"><div class="s-team">' + esc(S.match.teams[inn.battingTeam].name) + '</div>' +
    '<div class="s-score">' + sc.runs + '-' + sc.wickets + '</div><div class="s-sub">' + sc.overs + ' overs</div>' +
    '<div class="s-chase">' + esc(S.match.teams[inn.bowlingTeam].name) + ' need ' + t + ' to win' + tNote + '</div></div>' +
    '<div class="card"><label>Striker</label><select id="ib-striker">' + remainingBatsmenOpts(inn.bowlingTeam, 0) + '</select>' +
    '<label>Non-striker</label><select id="ib-nonstriker">' + remainingBatsmenOpts(inn.bowlingTeam, 1) + '</select>' +
    '<label>Opening bowler</label><select id="ib-bowler">' + remainingBatsmenOpts(inn.battingTeam, 0) + '</select>' +
    (dlsOn ? '<label>Overs for innings 2 (enter the announced allocation if rain reduced it)</label><input id="ib-overs" type="number" min="1" max="50" value="' + esc(String(S.match.config.oversPerInnings)) + '">' : '') +
    '</div>' +
    '<button class="primary big" id="btn-inn2">' + (S.match.superOver ? 'Start super over chase' : 'Start innings 2') + '</button></div>';
}
function remainingBatsmenOpts(teamIdx, selectedIdx) {
  var so = subbedOut(teamIdx);
  return S.match.teams[teamIdx].players.filter(function (p) { return !so[p]; }).map(function (p, i) { return '<option' + (i === selectedIdx ? ' selected' : '') + '>' + esc(p) + '</option>'; }).join('');
}

function vResult() {
  var r = S.match.result;
  var line = r.type === 'tie' ? 'Match tied' : r.type === 'nr' ? 'No result' : esc(S.match.teams[r.winner].name) + ' won by ' + esc(r.margin);
  if (r.method) line += ' (' + esc(r.method) + ')';
  return '<div class="wrap"><h1 class="brand">OUTR <span>GSS</span></h1>' +
    '<div class="status"><div class="s-score" style="font-size:28px">' + line + '</div></div>' +
    (r.type === 'tie' && !S.match.superOver ? '<button class="primary big" id="btn-superover">Start a super over</button>' : '') +
    '<button class="ghost" id="btn-view-card">View final scorecard</button>' +
    '<button class="ghost" id="btn-corr">Report a scoring error</button>' +
    '<div class="card" id="corr-status" style="display:none"></div>' +
    (S.corrOpen ?
      '<div class="card"><h3>Report a scoring error</h3>' +
      '<p class="dim">This goes to the organizers, who decide whether to correct the official record. It changes nothing by itself.</p>' +
      '<textarea id="corr-desc" rows="3" maxlength="500" placeholder="What is wrong? e.g. 3rd over: the boundary was given as 4 but it was a 6"></textarea>' +
      (S.corrMsg ? '<p class="' + (S.corrOk ? 'dim' : 'err') + '">' + esc(S.corrMsg) + '</p>' : '') +
      '<button class="primary" id="btn-corr-send">Send to organizers</button> <button class="ghost" id="btn-corr-cancel">Cancel</button></div>'
    : (S.corrMsg ? '<p class="' + (S.corrOk ? 'dim' : 'err') + '">' + esc(S.corrMsg) + '</p>' : '')) +
    '<button class="ghost" id="btn-new">New match (clears this one)</button></div>';
}

function vSuperSetup() {
  if (!S.soSetup) S.soSetup = { bat: 1, striker: '', nonStriker: '', bowler: '' };
  var so = S.soSetup;
  var batPlayers = S.match.teams[so.bat].players.map(function (p) { return '<option' + (so.striker === p ? ' selected' : '') + '>' + esc(p) + '</option>'; });
  var batPlayers2 = S.match.teams[so.bat].players.map(function (p) { return '<option' + (so.nonStriker === p ? ' selected' : '') + '>' + esc(p) + '</option>'; });
  var bowlPlayers = S.match.teams[1 - so.bat].players.map(function (p) { return '<option' + (so.bowler === p ? ' selected' : '') + '>' + esc(p) + '</option>'; });
  return '<div class="wrap"><h2>Super over</h2>' +
    '<p class="dim">One over per side. If the super over is also tied, the match stays tied.</p>' +
    (S.err ? '<div class="err">' + esc(S.err) + '</div>' : '') +
    '<div class="card"><label>Batting first</label><select id="so-bat">' +
    S.match.teams.map(function (t, i) { return '<option value="' + i + '"' + (so.bat === i ? ' selected' : '') + '>' + esc(t.name) + '</option>'; }).join('') + '</select>' +
    '<label>Striker</label><select id="so-striker"><option value="">Choose</option>' + batPlayers.join('') + '</select>' +
    '<label>Non-striker</label><select id="so-nonstriker"><option value="">Choose</option>' + batPlayers2.join('') + '</select>' +
    '<label>Bowler</label><select id="so-bowler"><option value="">Choose</option>' + bowlPlayers.join('') + '</select></div>' +
    '<button class="primary big" id="btn-so-start">Start super over</button></div>';
}


/* tournament reset: if the organizer reset this match server-side, archive any
   unsynced local data first (never silently destroyed), then clear the local
   copy + its queued pushes so a deleted match cannot resurrect */
var RKEY = 'bc-reset-archive-v1';
var resetArchiveFailed = false;
function loadResetArchive() { var a = collectArchive(RKEY); return a === null ? [] : a; }
function readArchiveSafe(RKEY) {
  /* healthy read returns the array; malformed or non-array data is QUARANTINED
     verbatim to a sibling key before any write, never overwritten. Returns null
     when even the quarantine fails - callers must fail closed (abort purge). */
  var raw = null;
  try { raw = localStorage.getItem(RKEY); } catch (e) { return null; }
  if (raw === null) return [];
  var v;
  try { v = JSON.parse(raw); } catch (e) { v = undefined; }
  if (v instanceof Array) return v;
  try { localStorage.setItem(RKEY + '.corrupt-' + Date.now(), raw); } catch (e) { return null; }
  /* quarantined: reset the shared key so later reads do not re-quarantine copies */
  try { localStorage.setItem(RKEY, '[]'); } catch (e) {}
  return [];
}
function readSrcRaw(key, shape) {
  /* read a SOURCE storage key for preservation. Malformed bytes are data too:
     quarantine the raw bytes VERBATIM (full length) to <key>.corrupt-<ts> and
     report a stub; if the quarantine write fails, report failure so the caller
     ABORTS the purge - unreadable original bytes are never silently
     overwritten/lost. Shape is validated, not just syntax: valid JSON of the
     wrong shape ({} or null where an array belongs, an array where a record
     belongs) would silently fall back to a default and the original bytes
     could then be overwritten without archive - treat it as malformed. */
  var raw = null;
  try { raw = localStorage.getItem(key); } catch (e) { return { failed: true }; }
  if (raw === null) return { empty: true };
  var val;
  try { val = JSON.parse(raw); } catch (e) { val = undefined; }
  var shapeBad = false;
  if (val !== undefined) {
    if (shape === 'array') shapeBad = !Array.isArray(val);
    else if (shape === 'object') shapeBad = (!val || typeof val !== 'object' || Array.isArray(val));
  }
  if (val === undefined || shapeBad) {
    var qk = key + '.corrupt-' + Date.now();
    try { localStorage.setItem(qk, raw); } catch (e) { return { failed: true }; }
    return { rawStub: { unparseableFrom: key, shapeError: shapeBad || undefined, quarantineKey: qk, fullLength: raw.length, preview: raw.slice(0, 4000), previewTruncated: raw.length > 4000 } };
  }
  return { value: val };
}
function collectArchive(RKEY) {
  /* every entry ever preserved: legacy array entries (quarantined first if
     malformed) PLUS per-entry immutable keys (RKEY + '.e.<uid>'). Per-entry
     keys are how NEW entries are written - disjoint keys mean two tabs can
     never overwrite each other's entry, so an entry verified present before a
     purge is still present after it. Unparseable per-entry values are kept
     (never deleted) and surfaced as raw stubs. */
  var out = [];
  var legacy = readArchiveSafe(RKEY);
  if (legacy === null) return null;
  for (var i = 0; i < legacy.length; i++) out.push(legacy[i]);
  var prefix = RKEY + '.e.';
  var extra = [];
  try {
    for (var k = 0; k < localStorage.length; k++) {
      var key = localStorage.key(k);
      if (!key || key.indexOf(prefix) !== 0) continue;
      var rawE = localStorage.getItem(key);
      var v2;
      try { v2 = JSON.parse(rawE); } catch (e) { v2 = { uid: key.slice(prefix.length), unparseable: true, raw: String(rawE).slice(0, 200) }; }
      if (v2) extra.push(v2);
    }
  } catch (e) {}
  extra.sort(function (a, b) { return (a.at || 0) - (b.at || 0); });
  return out.concat(extra);
}
function appendArchive(RKEY, entry) {
  /* per-entry immutable key: the write touches NO shared key, so there is no
     read-modify-write cycle for another tab to race. Verified by reading the
     SAME key back and matching uid; any failure returns false and the caller
     must fail closed (abort the purge). */
  var k = RKEY + '.e.' + entry.uid;
  try { localStorage.setItem(k, JSON.stringify(entry)); } catch (e) { return false; }
  var back = null;
  try { back = JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { back = null; }
  return !!(back && back.uid === entry.uid);
}
function clearIfReset(lsKey, matchId, done) {
  if (!matchId) { if (done) done(); return; }
  var bare = matchId.replace(/^(cricket|badminton):/, '');
  fetch('/api/match-status?id=' + encodeURIComponent(matchId)).then(function (r) { return r.json(); }).then(function (d) {
    if (d && d.reset) {
      /* preserve before purge: anything unsynced for this match is appended to a
         local reset archive. If the archive write fails (or does not persist),
         abort the purge - a reset must never silently destroy the only copy. */
      var srcFail = false;
      var rLoc = readSrcRaw('bijaycup_cricket_match_v1', 'object'); if (rLoc.failed) srcFail = true;
      var loc = rLoc.value || null;
      if (loc && loc.id !== bare && ('cricket:' + loc.id) !== matchId) loc = null;
      var locStub = (rLoc.rawStub) || null;
      var rQ = readSrcRaw('bc-offline-v1', 'array'); if (rQ.failed) srcFail = true;
      var qAll = rQ.value || [];
      var qFor = (qAll instanceof Array) ? qAll.filter(function (e) { return e.matchId === bare || e.matchId === matchId; }) : [];
      var qStub = (rQ.rawStub) || null;
      var rD = readSrcRaw('bc-dead-v1', 'array'); if (rD.failed) srcFail = true;
      var dAll = rD.value || [];
      var dFor = (dAll instanceof Array) ? dAll.filter(function (e) { return e.matchId === bare || e.matchId === matchId; }) : [];
      var dStub = (rD.rawStub) || null;
      /* organizer-suspension hold for THIS match (bc-ctl-hold-v1): the held
         snapshot is unscored-on-server data and must be preserved too */
      var rH = readSrcRaw('bc-ctl-hold-v1', 'object'); if (rH.failed) srcFail = true;
      var hold = (rH.value && (rH.value.matchId === bare || rH.value.matchId === matchId)) ? rH.value : null;
      var hStub = (rH.rawStub) || null;
      if (srcFail) { resetArchiveFailed = true; render(); if (done) done(true); return; }
      if (loc || locStub || qFor.length || qStub || dFor.length || dStub || hold || hStub) {
        var at0 = Date.now();
        var persisted = appendArchive(RKEY, { uid: bare + ':' + at0 + ':' + Math.random().toString(36).slice(2, 8), matchId: bare, at: at0, reason: 'server-reset', local: loc, localStub: locStub, queue: qFor, queueStub: qStub, held: dFor, deadStub: dStub, hold: hold, holdStub: hStub });
        if (!persisted) { resetArchiveFailed = true; render(); if (done) done(true); return; }
      }
      try { localStorage.removeItem(lsKey); } catch (e) {}
      try {
        if (qAll instanceof Array) {
          var q = qAll.filter(function (e) { return e.matchId !== bare && e.matchId !== matchId; });
          localStorage.setItem('bc-offline-v1', JSON.stringify(q));
        }
      } catch (e) {}
      try { if (localStorage.getItem('bc-durable-pending') === bare || localStorage.getItem('bc-durable-pending') === matchId) localStorage.removeItem('bc-durable-pending'); } catch (e) {}
      try {
        if (dAll instanceof Array) {
          var dq2 = dAll.filter(function (e) { return e.matchId !== bare && e.matchId !== matchId; });
          localStorage.setItem('bc-dead-v1', JSON.stringify(dq2));
        }
      } catch (e) {}
      if (hold || hStub) { try { localStorage.removeItem('bc-ctl-hold-v1'); } catch (e) {} }
      /* disarm unconditionally: covers the unparseable-hold case too; no-op
         unless the armed in-memory hold belongs to THIS match */
      if (Sync.releaseHoldIf) Sync.releaseHoldIf(bare);
    }
    if (done) done(!!(d && d.reset));
  }).catch(function () { if (done) done(false); });
}

/* ---------- sheets ---------- */
function renderSheet() {
  var sh = document.createElement('div');
  sh.className = 'sheet-bg'; sh.id = 'sheetbg';
  var inner = '';
  var k = S.sheet.kind;
  if (k === 'wide' || k === 'bye' || k === 'legbye') {
    var label = k === 'wide' ? 'Wide + extra runs?' : (k === 'bye' ? 'Byes' : 'Leg byes');
    inner = '<div class="sheet"><h3>' + label + '</h3><div class="grid">' +
      [0, 1, 2, 3, 4].map(function (n) { return '<button class="pbtn" data-xruns="' + n + '">' + (k === 'wide' ? '+' + n : n) + '</button>'; }).join('') +
      '</div><button class="ghost" data-cancel="1">Cancel</button></div>';
  } else if (k === 'noball') {
    inner = '<div class="sheet"><h3>No-ball + runs off bat?</h3><div class="grid">' +
      [0, 1, 2, 3, 4, 6].map(function (n) { return '<button class="pbtn" data-nbruns="' + n + '">+' + n + '</button>'; }).join('') +
      '</div><button class="ghost" data-cancel="1">Cancel</button></div>';
  } else if (k === 'more') {
    inner = '<div class="sheet"><h3>More</h3><div class="grid">' +
      '<button class="pbtn" data-ball="5">5 runs</button>' +
      '<button class="pbtn" data-penalty="5">Penalty +5</button>' +
      '<button class="pbtn" data-retire="1">Retire a batter</button>' +
      (S.match.allowSubs ? '<button class="pbtn" data-sub="1">Substitute (injury/concussion)</button>' : '') +
      (S.match.dls && !S.match.superOver ? '<button class="pbtn" data-rain="1">Rain interruption (D/L)</button>' : '') +
      '<button class="pbtn" data-declare="1">Declare innings</button>' +
      '<button class="pbtn" data-walkover="1">Walkover / forfeit</button>' +
      '</div><button class="ghost" data-cancel="1">Cancel</button></div>';
  } else if (k === 'rain') {
    var rInn = liveInn(), c2 = cfg();
    var rBowled = E.oversStr(c2, rInn), rWkts = E.wicketCount(rInn);
    inner = '<div class="sheet"><h3>Rain interruption - ' + esc(S.match.dls ? 'D/L Standard Edition' : '') + '</h3>' +
      '<p class="dim">Innings ' + rInn.number + ' at ' + esc(rBowled) + ' overs, ' + rWkts + ' wicket' + (rWkts === 1 ? '' : 's') + ' down. Record exactly what the organizers announce.</p>' +
      (S.err ? '<div class="err">' + esc(S.err) + '</div>' : '') +
      '<label>Revised TOTAL overs for this innings (if play resumes)</label>' +
      '<input id="rain-total" type="number" min="1" max="' + (rInn.oversLimit != null ? rInn.oversLimit : c2.oversPerInnings) + '" placeholder="leave blank only if this innings ends here">' +
      '<div class="grid">' +
      '<button class="pbtn" data-rain-resume="1">Record &amp; resume later</button>' +
      '<button class="pbtn out" data-rain-end="1">' + (rInn.number === 2 ? 'Match ends here (D/L result)' : 'This innings ends here (rain)') + '</button>' +
      '</div><button class="ghost" data-cancel="1">Cancel</button></div>';
  } else if (k === 'out') {
    var inn = liveInn();
    if (!S.outDraft) S.outDraft = { type: null, batsmanOut: inn.striker };
    var freeHitOn = S.match.config.freeHit && inn.freeHitNext;
    var offerTypes = freeHitOn ? ['run out'] : E.WICKET_TYPES;
    var types = offerTypes.map(function (t) { return '<button class="pbtn' + (S.outDraft.type === t ? ' sel' : '') + '" data-wtype="' + t + '">' + t + '</button>'; }).join('');
    inner = '<div class="sheet"><h3>Wicket</h3>' + (freeHitOn ? '<p class="dim">Free hit - only a run out counts.</p>' : '') + '<label>Type</label><div class="grid">' + types + '</div>' +
      '<label>Who is out?</label><div class="grid">' +
      [inn.striker, inn.nonStriker].map(function (n) { return n ? '<button class="pbtn' + (S.outDraft.batsmanOut === n ? ' sel' : '') + '" data-who="' + esc(n) + '">' + esc(n) + '</button>' : ''; }).join('') +
      '</div>' + (['caught','stumped','run out'].indexOf(S.outDraft.type)>=0 ? '<label>Fielder (optional; required for MVP fielding points)</label><select id="wk-fielder"><option value="">Not recorded</option>'+S.match.teams[1-inn.battingTeam].players.map(function(n){return '<option>'+esc(n)+'</option>';}).join('')+'</select>'+(S.outDraft.type==='run out'?'<label>Run-out type</label><select id="wk-runout"><option value="">Not recorded</option><option value="direct">Direct hit (+12)</option><option value="assisted">Assisted (+6 to selected fielder)</option></select>':''):'')+'<button class="primary" data-confirm-out="1">Confirm wicket</button> <button class="ghost" data-cancel="1">Cancel</button></div>';
  } else if (k === 'newBatsman') {
    var inn2 = liveInn();
    var pos = inn2.striker == null ? 'striker' : 'nonStriker';
    inner = '<div class="sheet"><h3>New batsman (' + pos + ')</h3><div class="grid list">' +
      remainingBatsmen(inn2.battingTeam).map(function (p) { return '<button class="pbtn" data-newbat="' + esc(p) + '" data-pos="' + pos + '">' + esc(p) + '</button>'; }).join('') +
      '</div></div>';
  } else if (k === 'editBall') {
    var innE = liveInn();
    var ed = S.editDraft;
    var old = innE.deliveries[ed.idx];
    var summary = 'Over ' + old.over + ' - ' + esc(old.bowler || '?') + ' to ' + esc(old.striker || '?');
    var xb = (ed.extraType === 'wide' || ed.extraType === 'bye' || ed.extraType === 'legbye') ?
      '<label>' + (ed.extraType === 'wide' ? 'Wide + extra runs' : 'Additional runs') + '</label><div class="grid">' +
      [0, 1, 2, 3, 4].map(function (n) { return '<button class="pbtn' + (ed.additionalRuns === n ? ' sel' : '') + '" data-eb-xruns="' + n + '">' + (ed.extraType === 'wide' ? '+' + n : n) + '</button>'; }).join('') + '</div>' : '';
    inner = '<div class="sheet"><h3>Correct a ball</h3><p class="dim">' + summary + '</p>' +
      '<label>Runs off the bat</label><div class="grid">' +
      [0, 1, 2, 3, 4, 5, 6].map(function (n) { return '<button class="pbtn' + (ed.batRuns === n ? ' sel' : '') + '" data-eb-runs="' + n + '">' + n + '</button>'; }).join('') + '</div>' +
      '<label>Extra</label><div class="grid">' +
      [['', 'none'], ['wide', 'wide'], ['noball', 'no-ball'], ['bye', 'bye'], ['legbye', 'leg bye']].map(function (p) {
        return '<button class="pbtn' + ((ed.extraType || '') === p[0] ? ' sel' : '') + '" data-eb-xtype="' + p[0] + '">' + p[1] + '</button>';
      }).join('') + '</div>' + xb +
      '<label>Wicket</label><div class="grid">' +
      '<button class="pbtn' + (!ed.wicket ? ' sel' : '') + '" data-eb-wtype="">none</button>' +
      E.WICKET_TYPES.map(function (t) { return '<button class="pbtn' + (ed.wicket && ed.wicket.type === t ? ' sel' : '') + '" data-eb-wtype="' + t + '">' + t + '</button>'; }).join('') + '</div>' +
      (ed.wicket ? '<label>Who is out?</label><div class="grid">' +
        [old.striker, old.nonStriker].map(function (n) { return n ? '<button class="pbtn' + (ed.wicket.batsmanOut === n ? ' sel' : '') + '" data-eb-who="' + esc(n) + '">' + esc(n) + '</button>' : ''; }).join('') + '</div>' : '') +
      (typeof old.uid === 'number' ?
        '<label>Private note <span class="dim">(scorers only - never shown to spectators)</span></label>' +
        '<textarea id="eb-note" class="eb-note" maxlength="500" rows="2" placeholder="e.g. disputed call, check with umpire">' + esc(ed.noteText != null ? ed.noteText : (((S.notes[noteKeyFor(innE, old)] || {}).text) || '')) + '</textarea>' +
        '<div><button class="ghost" data-save-note="1">Save note</button></div>' : '') +
      '<button class="primary" data-confirm-eb="1">Save correction</button> <button class="ghost" data-cancel="1">Cancel</button></div>';
  } else if (k === 'retire') {
    var innR = liveInn();
    if (!S.retireDraft) S.retireDraft = { who: innR.striker, kind: null };
    inner = '<div class="sheet"><h3>Retire a batter</h3><label>Who retires?</label><div class="grid">' +
      [innR.striker, innR.nonStriker].map(function (n) { return n ? '<button class="pbtn' + (S.retireDraft.who === n ? ' sel' : '') + '" data-retirewho="' + esc(n) + '">' + esc(n) + '</button>' : ''; }).join('') +
      '</div><label>How?</label><div class="grid">' +
      '<button class="pbtn' + (S.retireDraft.kind === 'retired hurt' ? ' sel' : '') + '" data-retirekind="retired hurt">Retired hurt (may return)</button>' +
      '<button class="pbtn' + (S.retireDraft.kind === 'retired out' ? ' sel' : '') + '" data-retirekind="retired out">Retired out (counts as out)</button>' +
      '</div><button class="primary" data-confirm-retire="1">Confirm retirement</button> <button class="ghost" data-cancel="1">Cancel</button></div>';
  } else if (k === 'sub') {
    var innSb = liveInn();
    if (!S.subDraft) S.subDraft = { team: innSb ? innSb.battingTeam : 0, out: null, kind: null, inName: '', reason: '' };
    var sd = S.subDraft;
    inner = '<div class="sheet"><h3>Substitute a player</h3>' +
      '<p class="dim">This records a substitution on the score sheet - whether the tournament rules allow it is the organizers\u2019 call (the match was set up with substitutes permitted). The replaced player keeps any figures already recorded but takes no further active part; both players are recorded as having participated.</p>' +
      '<label>Team</label><div class="grid">' +
        S.match.teams.map(function (t, i) { return '<button class="pbtn' + (sd.team === i ? ' sel' : '') + '" data-subteam="' + i + '">' + esc(t.name) + '</button>'; }).join('') + '</div>' +
      '<label>Player being replaced</label><div class="grid">' +
        S.match.teams[sd.team].players.filter(function (p) { return !subbedOut(sd.team)[p]; }).map(function (p) { return '<button class="pbtn' + (sd.out === p ? ' sel' : '') + '" data-subout="' + esc(p) + '">' + esc(p) + '</button>'; }).join('') + '</div>' +
      '<label>Substitute coming on</label><input id="sub-in" maxlength="60" placeholder="Full name" value="' + esc(sd.inName || '') + '">' +
      '<label>Why?</label><div class="grid">' +
        ['injury', 'concussion', 'other'].map(function (kk) { return '<button class="pbtn' + (sd.kind === kk ? ' sel' : '') + '" data-subkind="' + kk + '">' + kk + '</button>'; }).join('') + '</div>' +
      '<label>Details <span class="dim">(required - stored with the substitution record)</span></label><input id="sub-reason" maxlength="200" placeholder="e.g. twisted ankle while fielding" value="' + esc(sd.reason || '') + '">' +
      '<button class="primary" data-confirm-sub="1">Confirm substitution</button> <button class="ghost" data-cancel="1">Cancel</button></div>';
  } else if (k === 'walkover') {
    if (!S.woDraft) S.woDraft = { winner: 0, kind: 'walkover' };
    inner = '<div class="sheet"><h3>Walkover / forfeit</h3><label>Who wins?</label><div class="grid">' +
      S.match.teams.map(function (t, i) { return '<button class="pbtn' + (S.woDraft.winner === i ? ' sel' : '') + '" data-wowin="' + i + '">' + esc(t.name) + '</button>'; }).join('') +
      '</div><label>Recorded as</label><div class="grid">' +
      '<button class="pbtn' + (S.woDraft.kind === 'walkover' ? ' sel' : '') + '" data-wokind="walkover">Walkover</button>' +
      '<button class="pbtn' + (S.woDraft.kind === 'forfeit' ? ' sel' : '') + '" data-wokind="forfeit">Forfeit</button>' +
      '</div><button class="primary" data-confirm-wo="1">End match this way</button> <button class="ghost" data-cancel="1">Cancel</button></div>';
  } else if (k === 'newBowler') {
    var inn3 = liveInn();
    inner = '<div class="sheet"><h3>Next bowler</h3><div class="grid list">' +
      availableBowlers(inn3.bowlingTeam).map(function (p) { return '<button class="pbtn" data-newbowl="' + esc(p) + '">' + esc(p) + '</button>'; }).join('') +
      '</div></div>';
  }
  sh.innerHTML = inner;
  document.body.appendChild(sh);
  bind();
}

/* ---------- setup wizard events ---------- */
function bindSetup() {
  var d = draft();
  var save1 = function () {
    if (el('su-teamA')) d.teamAId = el('su-teamA').value;
    if (el('su-teamB')) d.teamBId = el('su-teamB').value;
    if (el('su-nameA')) d.nameA = el('su-nameA').value;
    if (el('su-nameB')) d.nameB = el('su-nameB').value;
    if (el('su-overs')) d.overs = el('su-overs').value;
    if (el('su-bpo')) d.bpo = el('su-bpo').value;
    if (el('su-freehit')) d.freeHit = el('su-freehit').checked ? '1' : '';
    if (el('su-dls')) d.dlsOn = el('su-dls').checked ? '1' : '';
    if (el('su-subs')) d.subs = el('su-subs').checked ? '1' : '';
    if (el('su-pp')) d.pp = el('su-pp').value;
    if (el('su-umpires')) d.umpires = el('su-umpires').value;
    if (el('su-referee')) d.referee = el('su-referee').value;
    if (el('su-type')) d.type = el('su-type').value;
  };
  var save3 = function () {
    if (el('su-batFirst')) d.batFirst = el('su-batFirst').value;
    if (el('su-striker')) d.striker = el('su-striker').value;
    if (el('su-nonstriker')) d.nonStriker = el('su-nonstriker').value;
    if (el('su-bowler')) d.bowler = el('su-bowler').value;
  };
  ['su-teamA', 'su-teamB'].forEach(function (id) {
    if (el(id)) el(id).onchange = function () { save1(); render(); };
  });
  document.querySelectorAll('[data-fixture]').forEach(function (b2) {
    b2.onclick = function () {
      applyFixtureToDraft(b2.getAttribute('data-fixture'));
      render();
    };
  });
  if (el('su-clearfix')) el('su-clearfix').onclick = function () { draft().fixtureId = ''; render(); };
  ['su-overs', 'su-bpo', 'su-nameA', 'su-nameB', 'su-type'].forEach(function (id) {
    if (el(id)) el(id).oninput = function () { var d = draft(); if (id === 'su-overs') d._touched.overs = true; if (id === 'su-bpo') d._touched.bpo = true; save1(); };
  });
  if (el('su-freehit')) el('su-freehit').onchange = function () { draft()._touched.freeHit = true; save1(); };
  if (el('su-dls')) el('su-dls').onchange = save1;
  if (el('su-subs')) el('su-subs').onchange = save1;
  if (el('su-pp')) el('su-pp').onchange = save1;
  if (el('su-umpires')) el('su-umpires').onchange = save1;
  if (el('su-referee')) el('su-referee').onchange = save1;
  if (el('su-batFirst')) el('su-batFirst').onchange = function () { d.batFirst = el('su-batFirst').value; d.striker = ''; d.nonStriker = ''; d.bowler = ''; render(); };
  ['su-striker', 'su-nonstriker', 'su-bowler'].forEach(function (id) {
    if (el(id)) el(id).onchange = save3;
  });
  if (el('su-customA')) el('su-customA').oninput = function () { d.customA = el('su-customA').value; };
  if (el('su-customB')) el('su-customB').oninput = function () { d.customB = el('su-customB').value; };
  document.querySelectorAll('[data-xi]').forEach(function (n) {
    n.onclick = function () {
      var parts = n.getAttribute('data-xi').split('|'), s = parts[0], name = parts[1];
      var xi = s === 'A' ? d.xiA : d.xiB;
      var i = xi.indexOf(name);
      if (i >= 0) { xi.splice(i, 1); } else {
        if(d.fixtureId || d.type!=='practice'){var rt=teamById(s==='A'?d.teamAId:d.teamBId);var rp=rt&&rt.squad&&rt.squad.filter(function(p){return p.name===name;});if(!rp||rp.length!==1||['verified','override'].indexOf(rp[0].eligibility)<0){S.err='Organizer must verify this player against the approved roster first.';render();return;}}
        if (xi.length >= 11) { S.err = 'Playing XI is 11 - remove someone first.'; render(); return; }
        xi.push(name);
      }
      S.err = null; render();
    };
  });
  document.querySelectorAll('[data-setup-next]').forEach(function (n) {
    n.onclick = function () {
      S.err = null;
      if (d.step === 1) {
        save1();
        var names = setupTeamNames();
        if (!d.teamAId || !d.teamBId) return err('Pick both teams.');
        if (d.teamAId === d.teamBId) return err('Teams must be different.');
        if (!names[0] || !names[1]) return err('Both team names are required.');
        if (!(parseInt(d.overs, 10) > 0)) return err('Overs per innings is required.');
        if (!(parseInt(d.bpo, 10) > 0 && parseInt(d.bpo, 10) <= 10)) return err('Balls per over must be 1-10.');
        d.step = 2; render();
      } else if (d.step === 2) {
        if (el('su-customA')) d.customA = el('su-customA').value;
        if (el('su-customB')) d.customB = el('su-customB').value;
        var okA = d.teamAId === 'custom' ? xiList('A').length >= 2 : d.xiA.length === 11;
        var okB = d.teamBId === 'custom' ? xiList('B').length >= 2 : d.xiB.length === 11;
        if (!okA || !okB) return err('Pick exactly 11 players for each team (custom teams need at least 2).');
        d.step = 3; render();
      }
    };
  });
  document.querySelectorAll('[data-setup-back]').forEach(function (n) {
    n.onclick = function () { S.err = null; d.step = Math.max(1, d.step - 1); render(); };
  });
}

/* ---------- events ---------- */
function bind() {
  var q = function (sel, fn) { document.querySelectorAll(sel).forEach(function (n) { n.onclick = fn; }); };
  if (el('sync-retry')) el('sync-retry').onclick = function () { Sync.retry(); };
  if (el('sync-export')) el('sync-export').onclick = function () { downloadLocalBackup(); };
  document.querySelectorAll('.sync-export-btn').forEach(function (n) { n.onclick = function () { downloadLocalBackup(); }; });
  if (el('sync-dead-restore')) el('sync-dead-restore').onclick = function () { Sync.restoreDead(); };
  if (el('sync-sendheld')) el('sync-sendheld').onclick = function () { Sync.sendHeld(); };
  if (el('sync-discardheld')) el('sync-discardheld').onclick = function () {
    if (!confirm('Discard the changes captured while scoring was suspended? The server score stays as the organizers have it. Download a local backup first if you want a copy.')) return;
    var discardId=matchId();
    /* Read and validate before clearing any queue or hold. A failed read must
       never turn held local changes into apparently synced scoring. */
    fetch('/api/state').then(function (r) { if(!r.ok)throw Error('Server score unavailable');return r.json(); }).then(function (d) {
      var st2 = d && d.matches && d.matches['cricket:' + discardId];
      if(discardId!==matchId()||!st2||!st2.state||typeof st2.state!=='object')throw Error('Server match unavailable');
      S.match=st2.state;save();Sync.discardHeld();S.err=null;render();
    }).catch(function () { S.err='Could not check the server score. Held changes are still safe here. Try Discard again when connected.';render(); });
  };
  if (el('btn-start')) el('btn-start').onclick = startMatch;
  ['su-ready-xi', 'su-ready-fixture', 'su-ready-venue'].forEach(function (id) {
    if (el(id)) el(id).onchange = function () {
      var d2 = draft();
      d2.ready = { xi: !!(el('su-ready-xi') && el('su-ready-xi').checked), fixture: !!(el('su-ready-fixture') && el('su-ready-fixture').checked), venue: !!(el('su-ready-venue') && el('su-ready-venue').checked) };
    };
  });
  if (S.view === 'setup') bindSetup();
  q('[data-nav]', function (e) { S.view = e.target.getAttribute('data-nav'); render(); });
  q('[data-nr]', function () {
    if (!confirm('End this match as no-result? This cannot be undone by the scorer.')) return;
    S.match.status = 'completed';
    S.match.result = { type: 'nr' };
    var inn = liveInn(); if (inn) inn.status = 'complete';
    S.view = 'result'; S.sheet = null; commit();
  });
  q('[data-ball]', function (e) { S.sheet = null; ball({ batRuns: parseInt(e.target.getAttribute('data-ball'), 10) }); });
  q('[data-x]', function (e) {
    var x = e.target.getAttribute('data-x');
    if (x === 'undo') return undo();
    S.sheet = { kind: x }; render();
  });
  q('[data-xruns]', function (e) {
    var n = parseInt(e.target.getAttribute('data-xruns'), 10), kind = S.sheet.kind;
    S.sheet = null;
    ball({ extraType: kind, additionalRuns: n, batRuns: 0 });
  });
  q('[data-nbruns]', function (e) { var n = parseInt(e.target.getAttribute('data-nbruns'), 10); S.sheet = null; ball({ extraType: 'noball', batRuns: n }); });
  q('[data-penalty]', function (e) { var n = parseInt(e.target.getAttribute('data-penalty'), 10); S.sheet = null; ball({ extraType: 'penalty', additionalRuns: n, batRuns: 0 }); });
  var __nb = el('eb-note');
  if (__nb) __nb.addEventListener('input', function () { if (S.editDraft) S.editDraft.noteText = __nb.value; });
  q('[data-preset-overs]', function (e) {
    var d = draft();
    d.overs = e.target.getAttribute('data-preset-overs'); d.bpo = '6';
    render();
  });
  q('[data-editball]', function (e) {
    var idx = parseInt(e.target.getAttribute('data-editball'), 10);
    var d = liveInn().deliveries[idx];
    if (!d) return;
    S.editDraft = { idx: idx, batRuns: d.batRuns, extraType: d.extraType || '', additionalRuns: Math.max(0, d.extraRuns - (d.extraType === 'wide' ? cfg().wideRuns : d.extraType === 'noball' ? cfg().noBallRuns : 0)), wicket: d.wicket ? Object.assign({},d.wicket) : null };
    S.sheet = { kind: 'editBall' }; render();
  });
  q('[data-eb-runs]', function (e) { S.editDraft.batRuns = parseInt(e.target.getAttribute('data-eb-runs'), 10); render(); });
  q('[data-eb-xtype]', function (e) { S.editDraft.extraType = e.target.getAttribute('data-eb-xtype'); render(); });
  q('[data-eb-xruns]', function (e) { S.editDraft.additionalRuns = parseInt(e.target.getAttribute('data-eb-xruns'), 10); render(); });
  q('[data-eb-wtype]', function (e) {
    var t = e.target.getAttribute('data-eb-wtype');
    S.editDraft.wicket = t ? { type: t, batsmanOut: liveInn().deliveries[S.editDraft.idx].striker } : null;
    render();
  });
  q('[data-eb-who]', function (e) { S.editDraft.wicket.batsmanOut = e.target.getAttribute('data-eb-who'); render(); });
  q('[data-save-note]', function () {
    var ed = S.editDraft; if (!ed) return;
    var innE = liveInn(); var od = innE && innE.deliveries[ed.idx]; if (!od) return;
    var key = noteKeyFor(innE, od); if (!key) return;
    var text = String((el('eb-note') && el('eb-note').value) || '').trim();
    fetch('/api/notes', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sport: 'cricket', matchId: S.match.id, key: key, text: text }) })
      .then(function (r) {
        if (!r.ok) throw 0;
        if (text) S.notes[key] = { text: text, ts: Date.now() }; else delete S.notes[key];
        if (S.editDraft) S.editDraft.noteText = text;
        S.err = text ? 'Note saved (private).' : 'Note removed.';
        render();
      })
      .catch(function () { S.err = 'Note not saved - connection problem.'; render(); });
  });
  q('[data-confirm-eb]', function () {
    var ed = S.editDraft;
    try {
      E.editDelivery(S.match, ed.idx, { batRuns: ed.batRuns, extraType: ed.extraType || null, additionalRuns: ed.additionalRuns, wicket: ed.wicket });
    } catch (ex) { S.err = ex.message; return render(); }
    S.editDraft = null; S.sheet = null; S.err = null;
    afterBall();
  });
  q('[data-retire]', function () { S.sheet = { kind: 'retire' }; S.retireDraft = null; render(); });
  q('[data-retirewho]', function (e) { S.retireDraft.who = e.target.getAttribute('data-retirewho'); render(); });
  q('[data-retirekind]', function (e) { S.retireDraft.kind = e.target.getAttribute('data-retirekind'); render(); });
  function capSubDraft() {
    if (!S.subDraft) S.subDraft = { team: 0, out: null, kind: null, inName: '', reason: '' };
    if (el('sub-in')) S.subDraft.inName = el('sub-in').value;
    if (el('sub-reason')) S.subDraft.reason = el('sub-reason').value;
  }
  q('[data-sub]', function () { S.subDraft = null; S.sheet = { kind: 'sub' }; render(); });
  q('[data-subteam]', function (e) { capSubDraft(); S.subDraft.team = parseInt(e.target.getAttribute('data-subteam'), 10); S.subDraft.out = null; render(); });
  q('[data-subout]', function (e) { capSubDraft(); S.subDraft.out = e.target.getAttribute('data-subout'); render(); });
  q('[data-subkind]', function (e) { capSubDraft(); S.subDraft.kind = e.target.getAttribute('data-subkind'); render(); });
  q('[data-confirm-sub]', function () {
    capSubDraft();
    var sd2 = S.subDraft, innC = liveInn();
    var nm = (sd2.inName || '').trim();
    if (sd2.out == null || !nm || !sd2.kind || !(sd2.reason || '').trim()) { S.err = 'Complete every field: team, replaced player, substitute name, why, and details.'; return render(); }
    var tm = S.match.teams[sd2.team];
    if (nm === sd2.out) { S.err = 'The substitute must be a different player.'; return render(); }
    if (tm.players.indexOf(nm) !== -1) { S.err = nm + ' is already listed for ' + tm.name + '.'; return render(); }
    if (innC && (innC.striker === sd2.out || innC.nonStriker === sd2.out)) { S.err = sd2.out + ' is currently batting - retire the batter first, then substitute.'; return render(); }
    if (innC && innC.currentBowler === sd2.out) { S.err = sd2.out + ' is the current bowler - finish the over first, then substitute.'; return render(); }
    tm.players.push(nm);
    S.match.subs = S.match.subs || [];
    var overLbl = null;
    try { overLbl = innC ? E.scorecard(cfg(), innC).overs : null; } catch (e2) { overLbl = null; }
    S.match.subs.push({ team: sd2.team, out: sd2.out, in: nm, kind: sd2.kind, reason: sd2.reason.trim(), innings: innC ? S.match.innings.indexOf(innC) : null, over: overLbl, at: Date.now() });
    S.subDraft = null; S.sheet = null; S.err = null;
    commit();
  });
  q('[data-confirm-retire]', function () {
    if (!S.retireDraft || !S.retireDraft.kind) { S.err = 'Pick retired hurt or retired out.'; return render(); }
    E.retireBatter(S.match, S.retireDraft.who, S.retireDraft.kind);
    S.retireDraft = null; S.sheet = null; S.err = null;
    afterBall();
  });
  q('[data-rain]', function () { S.sheet = { kind: 'rain' }; render(); });
  q('[data-rain-resume]', function () {
    var innR = liveInn(), cR = cfg();
    if (!S.match.dls) { S.sheet = null; return; }
    var dlsInn = S.match.dls['innings' + innR.number];
    if (!dlsInn) { S.err = 'Rain rules were not set for this innings.'; render(); return; }
    var total = parseInt(el('rain-total').value, 10);
    var curLimit = innR.oversLimit != null ? innR.oversLimit : cR.oversPerInnings;
    var legalSoFar = E.legalBallCount(cR, innR);
    if (!(total > 0)) { S.err = 'Enter the revised total overs announced for this innings.'; renderSheet(); return; }
    if (total >= curLimit) { S.err = 'That is not a reduction - nothing to record.'; renderSheet(); return; }
    if (total * cR.ballsPerOver <= legalSoFar) { S.err = 'Revised total must be more than the overs already bowled (' + E.oversStr(cR, innR) + ').'; renderSheet(); return; }
    dlsInn.suspensions.push({
      atStop: { oversLeft: cricketLeft(curLimit, legalSoFar, cR.ballsPerOver), wicketsLost: E.wicketCount(innR) },
      resumeOversLeft: cricketLeft(total, legalSoFar, cR.ballsPerOver),
      announcedAt: Date.now()
    });
    innR.oversLimit = total;
    S.err = null; S.sheet = null; commit();
  });
  q('[data-rain-end]', function () {
    var innR = liveInn(), cR = cfg();
    if (!S.match.dls) { S.sheet = null; return; }
    var dlsInn = S.match.dls['innings' + innR.number];
    if (!dlsInn) { S.err = 'Rain rules were not set for this innings.'; render(); return; }
    var isChase = innR.number === 2;
    var minOv = S.match.dls && S.match.dls.minOvers;
    if (isChase && minOv > 0 && E.legalBallCount(cR, innR) < minOv * cR.ballsPerOver) {
      S.err = 'Only ' + E.oversStr(cR, innR) + ' overs faced - the organizers set a minimum of ' + minOv + ' overs for a D/L result. Use "End match - no result (rain / abandoned)" instead.';
      renderSheet(); return;
    }
    if (!confirm(isChase
      ? 'End the match here and decide the result by D/L Standard Edition par score? This cannot be undone by the scorer.'
      : 'End this innings here because of rain? The revised target applies for the chase.')) return;
    var curLimit = innR.oversLimit != null ? innR.oversLimit : cR.oversPerInnings;
    dlsInn.suspensions.push({
      atStop: { oversLeft: cricketLeft(curLimit, E.legalBallCount(cR, innR), cR.ballsPerOver), wicketsLost: E.wicketCount(innR) },
      resumeOversLeft: null,
      terminated: true,
      announcedAt: Date.now()
    });
    E.declareInnings(S.match);
    S.err = null; S.sheet = null;
    afterBall();
  });
  q('[data-declare]', function () {
    if (!confirm('Declare this innings closed now?')) return;
    E.declareInnings(S.match);
    S.sheet = null;
    afterBall();
  });
  q('[data-walkover]', function () { S.sheet = { kind: 'walkover' }; S.woDraft = null; render(); });
  q('[data-wowin]', function (e) { S.woDraft.winner = parseInt(e.target.getAttribute('data-wowin'), 10); render(); });
  q('[data-wokind]', function (e) { S.woDraft.kind = e.target.getAttribute('data-wokind'); render(); });
  q('[data-confirm-wo]', function () {
    var label = S.match.teams[S.woDraft.winner].name + ' win by ' + S.woDraft.kind;
    if (!confirm('End this match: ' + label + '? This cannot be undone by the scorer.')) return;
    E.recordWalkover(S.match, S.woDraft.winner, S.woDraft.kind);
    S.woDraft = null; S.sheet = null;
    S.view = 'result';
    commit();
  });
  q('[data-wtype]', function (e) { S.outDraft.type = e.target.getAttribute('data-wtype'); render(); });
  q('[data-who]', function (e) { S.outDraft.batsmanOut = e.target.getAttribute('data-who'); render(); });
  q('[data-confirm-out]', function () {
    if (!S.outDraft || !S.outDraft.type) { S.err = 'Pick a dismissal type.'; return render(); }
    var w = { type: S.outDraft.type, batsmanOut: S.outDraft.batsmanOut };
    if(el('wk-fielder')&&el('wk-fielder').value)w.fielder=el('wk-fielder').value;
    if(el('wk-runout')&&el('wk-runout').value)w.runoutType=el('wk-runout').value;
    S.sheet = null; S.outDraft = null;
    ball({ batRuns: 0, wicket: w });
  });
  q('[data-newbat]', function (e) {
    E.setNewBatsman(S.match, e.target.getAttribute('data-newbat'), e.target.getAttribute('data-pos'));
    var innN = liveInn();
    if (innN && innN.striker != null && innN.nonStriker != null) innN.correctionConflict = false;
    S.sheet = null; commit();
  });
  q('[data-newbowl]', function (e) { E.setNextBowler(S.match, e.target.getAttribute('data-newbowl')); S.sheet = null; commit(); });
  q('[data-cancel]', function () { S.sheet = null; S.outDraft = null; S.retireDraft = null; S.woDraft = null; S.editDraft = null; render(); });
  if (el('btn-back')) el('btn-back').onclick = function () { S.view = 'score'; render(); };
  if (el('btn-inn2')) el('btn-inn2').onclick = function () {
    var s = el('ib-striker').value, ns = el('ib-nonstriker').value, b = el('ib-bowler').value;
    if (s === ns) return err('Striker and non-striker must differ.');
    var inn = liveInn();
    E.startInnings(S.match, inn.bowlingTeam, s, ns, b);
    if (S.match.dls && !S.match.superOver && el('ib-overs')) {
      var o2 = parseInt(el('ib-overs').value, 10);
      if (!(o2 > 0 && o2 <= 50)) { S.match.innings.pop(); S.match.status = 'live'; return err('Overs for innings 2 must be 1-50.'); }
      var inn2 = liveInn();
      inn2.oversLimit = o2;
      S.match.dls.innings2 = { startOvers: o2, suspensions: [] };
    }
    S.view = 'score'; S.err = null; commit();
  };
  if (el('btn-superover')) el('btn-superover').onclick = function () { S.soSetup = null; S.view = 'superSetup'; render(); };
  if (el('so-bat')) el('so-bat').onchange = function () { S.soSetup.bat = parseInt(el('so-bat').value, 10); S.soSetup.striker = ''; S.soSetup.nonStriker = ''; S.soSetup.bowler = ''; render(); };
  var soKeys = { 'so-striker': 'striker', 'so-nonstriker': 'nonStriker', 'so-bowler': 'bowler' };
  Object.keys(soKeys).forEach(function (id) {
    if (el(id)) el(id).onchange = function () { S.soSetup[soKeys[id]] = el(id).value; };
  });
  if (el('btn-so-start')) el('btn-so-start').onclick = function () {
    var so = S.soSetup;
    if (!so.striker || !so.nonStriker || so.striker === so.nonStriker) return err('Pick two different batters.');
    if (!so.bowler) return err('Pick the bowler.');
    E.startSuperOver(S.match, so.bat, so.striker, so.nonStriker, so.bowler);
    S.soSetup = null; S.view = 'score'; S.err = null;
    commit();
  };
  if (el('btn-view-card')) el('btn-view-card').onclick = function () { S.view = 'scorecard'; render(); };
  if (el('corr-status') && S.match && S.match.id) (function () {
    fetch('/api/correction-request?sport=cricket&match=' + encodeURIComponent(S.match.id))
      .then(function (r) { return r.ok ? r.json() : { corrections: [] }; })
      .then(function (d) {
        var box = el('corr-status'); if (!box) return;
        var list = (d && d.corrections) || [];
        if (!list.length) return;
        var label = function (c) {
          if (c.status === 'applied') return '<span class="ok">corrected in the official record</span>';
          if (c.status === 'approved') return '<span class="ok">approved</span> - the organizers are applying it';
          if (c.status === 'rejected') return '<span class="err">not approved</span>';
          return '<span class="dim">sent - awaiting the organizers</span>';
        };
        box.style.display = '';
        box.innerHTML = '<h3>Your correction requests</h3>' + list.map(function (c) {
          return '<p>' + esc(c.description) + '<br>' + label(c) + (c.reason ? ' <span class="dim">- ' + esc(c.reason) + '</span>' : '') + '</p>';
        }).join('');
      })
      .catch(function () { /* status is informational only */ });
  })();
  if (el('btn-corr')) el('btn-corr').onclick = function () { S.corrOpen = true; S.corrMsg = null; render(); };
  if (el('btn-corr-cancel')) el('btn-corr-cancel').onclick = function () { S.corrOpen = false; render(); };
  if (el('btn-corr-send')) el('btn-corr-send').onclick = function () {
    var desc = el('corr-desc') ? el('corr-desc').value.trim() : '';
    if (desc.length < 10) { S.corrOk = false; S.corrMsg = 'Describe the error in at least 10 characters.'; return render(); }
    if (!S.match || !S.match.id) { S.corrOk = false; S.corrMsg = 'No match loaded.'; return render(); }
    var btn = el('btn-corr-send'); if (btn) btn.disabled = true;
    fetch('/api/correction-request', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sport: 'cricket', matchId: S.match.id, description: desc }) })
      .then(function (r) { return r.text().then(function (t) { return { ok: r.ok, t: t }; }); })
      .then(function (res) {
        S.corrOk = res.ok;
        S.corrMsg = res.ok ? 'Sent. The organizers will review it - the official record changes only if they approve a correction.' : (res.t || 'Could not send.');
        if (res.ok) S.corrOpen = false;
        render();
      })
      .catch(function () { S.corrOk = false; S.corrMsg = 'Network error - try again.'; render(); });
  };
  if (el('btn-new')) el('btn-new').onclick = function () {
    if (confirm('Clear this match and start fresh?')) { wipe(); S.match = null; S.view = 'setup'; loadFixtures(); render(); }
  };
}

/* ---------- boot ---------- */
var existing = load();
if (existing && existing.innings && existing.innings.length) {
  S.match = existing;
  fetchNotes();
  var lastInn = existing.innings[existing.innings.length - 1];
  S.view = existing.status === 'completed' ? 'result' : (lastInn && lastInn.status !== 'live' ? 'inningsBreak' : 'score');
}
Sync.resume();   /* flush any queue that survived a refresh */
try {
  if (localStorage.getItem('bc-durable-pending')) {
    Sync.markNotDurable();
    var __pm = load();
    if (__pm) { S.match = __pm; setTimeout(function () { if (S.match) Sync.push(S.match); }, 3000); fetchNotes(); }
  }
} catch (e) {}
var APP_ACTIVE = false;
window.__clearIfReset = clearIfReset;
window.__localBackup = downloadLocalBackup;
window.__scorer = { S: S, E: E, Sync: Sync, ball: ball, undo: undo, startMatch: startMatch,
  setActive: function (on) { APP_ACTIVE = !!on; },
  isActive: function () { return APP_ACTIVE; },
  boot: function () {
    APP_ACTIVE = true;
    clearIfReset('bijaycup_cricket_match_v1', S.match && S.match.id ? 'cricket:' + S.match.id : null, function (cleared) {
      if (cleared) { S.match = null; S.view = 'setup'; }
      if (!FIXTURES) loadFixtures(); render(); if (!cleared) Sync.resume();
    });
  } };

/* haptic feedback on the scoring pad where the device supports it */
document.addEventListener('click', function (ev) {
  var b = ev.target && ev.target.closest ? ev.target.closest('.pbtn') : null;
  if (!b || !navigator.vibrate) return;
  try { navigator.vibrate(b.classList.contains('out') || b.classList.contains('undo') ? 25 : 12); } catch (e) {}
});

/* keyboard shortcuts for desktop scorers: mirror the on-screen pad exactly by
   clicking the same buttons, so sheet flows and validation stay identical */
document.addEventListener('keydown', function (ev) {
  if (S.view !== 'score') return;
  if (Sync.heldBlock && Sync.heldBlock()) return;
  var t = ev.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA')) return;
  var k = ev.key.toLowerCase();
  var sel = null;
  if (/^[0-6]$/.test(k)) sel = '[data-ball="' + k + '"]';
  else if (k === 'w') sel = '[data-x="out"]';
  else if (k === 'u') sel = '[data-x="undo"]';
  else if (k === 'd') sel = '[data-x="wide"]';
  else if (k === 'n') sel = '[data-x="noball"]';
  else if (k === 'b') sel = '[data-x="bye"]';
  else if (k === 'l') sel = '[data-x="legbye"]';
  else if (k === 'm') sel = '[data-x="more"]';
  else if (k === 'escape' && S.sheet) { S.sheet = null; render(); ev.preventDefault(); return; }
  if (!sel) return;
  var btn = document.querySelector(sel);
  if (btn) { ev.preventDefault(); btn.click(); }
});
})();

/* A foreground scorer page reports reachability once a minute. Never submits scores,
   replays held updates, or treats a missing signal as proof of disconnection. */
(function(){function beat(){if(document.visibilityState==='hidden'||navigator.onLine===false)return;fetch('/api/scorer-heartbeat',{method:'POST'}).catch(function(){});}setInterval(beat,60000);})();
