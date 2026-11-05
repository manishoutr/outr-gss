/* OUTR GSS scorer - module sports UI (volleyball, table tennis, basketball, kabaddi, kho kho).
   Same architecture as sports.js badminton: localStorage durability, CAS fencing
   (rev/baseRev), offline retry with unsynced flag, takeover confirm on 409 lock.
   Format locks once the match starts. */
(function () {
'use strict';

var SPORTS = {
  volleyball: { label: 'Volleyball', kind: 'rally', ls: 'outr_vb_match_v1', unsynced: 'outr-vb-unsynced' },
  tabletennis: { label: 'Table Tennis', kind: 'rally', ls: 'outr_tt_match_v1', unsynced: 'outr-tt-unsynced' },
  basketball: { label: 'Basketball', kind: 'basketball', ls: 'outr_bb_match_v1', unsynced: 'outr-bb-unsynced' },
  kabaddi: { label: 'Kabaddi', kind: 'kabaddi', ls: 'outr_kbd_match_v1', unsynced: 'outr-kbd-unsynced' },
  khokho: { label: 'Kho Kho', kind: 'khokho', ls: 'outr_kk_match_v1', unsynced: 'outr-kk-unsynced' }
};
var M = {};           // sport -> live match state
var retryTimers = {};
var lockAsked = {};
var prefill = {};     // sport -> {a, b, fixtureId}

function el(id) { return document.getElementById(id); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
function load(k) { try { var r = localStorage.getItem(k); return r ? JSON.parse(r) : null; } catch (e) { return null; } }
function modId(m) { if (m && !m.id) m.id = 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); return m ? m.id : 'default'; }

function B() { return window.__sports.B; }
function rerender() { window.__sports.render(); }

function setUnsynced(sport, on, msg) {
  var key = SPORTS[sport].unsynced;
  if (on) { try { localStorage.setItem(key, '1'); } catch (e) {} }
  else { try { localStorage.removeItem(key); } catch (e) {} }
  B().err = on ? msg : null;
  rerender();
}
window.addEventListener('online', function () {
  Object.keys(SPORTS).forEach(function (sport) {
    try { if (localStorage.getItem(SPORTS[sport].unsynced) && M[sport]) pushMod(sport); } catch (e) {}
  });
});
function scheduleRetry(sport, ms) {
  if (retryTimers[sport]) return;
  retryTimers[sport] = setTimeout(function () {
    retryTimers[sport] = null;
    if (M[sport]) pushMod(sport);
  }, ms || 10000);
}


/* CAS content-equality helpers: mirror the worker's stateContent/stableStringify
   (baseRev/updatedAt excluded) so the client can tell its own lost ack apart from
   a foreign write before rebasing onto the server's revision. */
function sc(o) { if (o === null || typeof o !== 'object') return o; if (Array.isArray(o)) return o.map(sc); var r = {}; Object.keys(o).forEach(function (k) { if (k === 'baseRev' || k === 'updatedAt') return; r[k] = sc(o[k]); }); return r; }
function sstr(v) { if (v === null || typeof v !== 'object') return JSON.stringify(v); if (Array.isArray(v)) return '[' + v.map(sstr).join(',') + ']'; return '{' + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ':' + sstr(v[k]); }).join(',') + '}'; }
var sentSnaps = {};      /* sport -> { rev: contentString } - snapshots THIS client sent */
var conflictAsked = {};
function noteSent(sport, rev, m) {
  if (!sentSnaps[sport]) sentSnaps[sport] = {};
  sentSnaps[sport][rev] = sstr(sc(m));
  var ks = Object.keys(sentSnaps[sport]);
  if (ks.length > 12) delete sentSnaps[sport][ks[0]];
}
/* On a base-revision 409: silently rebase ONLY when the server's stored snapshot is
   provably ours (matches a snapshot we sent, or equals our current local state -
   a lost ack). Anything else is a foreign write from another tab/device sharing the
   account: never auto-overwrite, the scorer explicitly chooses. */
function resolveConflict(sport, sRev) {
  var m = M[sport]; if (!m) return;
  if (conflictAsked[sport]) return;
  conflictAsked[sport] = true;
  fetch(GSS_EQ('/api/state')).then(function (r2) { return r2.ok ? r2.json() : {}; }).then(function (d) {
    conflictAsked[sport] = false;
    var remote = d && d.matches ? d.matches[sport + ':' + modId(m)] : null;
    var remoteContent = remote && remote.state ? sstr(sc(remote.state)) : null;
    var mine = sentSnaps[sport] && sentSnaps[sport][sRev];
    if (remoteContent && (remoteContent === mine || remoteContent === sstr(sc(m)))) {
      m.baseRev = sRev; save(SPORTS[sport].ls, m); scheduleRetry(sport, 800); return;
    }
    if (remote && remote.state) {
      if (confirm('This match was updated in another tab or device. Press OK to load the latest version here, or Cancel to keep your version (your next save replaces the other one).')) {
        var rm = remote.state; rm.baseRev = sRev; if (typeof rm.rev !== 'number' || rm.rev < sRev) rm.rev = sRev;
        M[sport] = rm; save(SPORTS[sport].ls, rm); rerender(); return;
      }
      m.baseRev = sRev; save(SPORTS[sport].ls, m);
      B().err = 'Keeping your version - your next save replaces the other tab or device.';
      rerender(); return;
    }
    B().err = 'This match is no longer available on the server. Your scores stay on this device.';
    rerender();
  }).catch(function () { conflictAsked[sport] = false; setUnsynced(sport, true, 'Not saved to the server yet - retrying automatically. Your scores are safe on this device.'); scheduleRetry(sport); });
}

function bump(m) { m.updatedAt = Date.now(); m.rev = (m.rev || 0) + 1; if (typeof m.baseRev !== 'number') m.baseRev = 0; }

function pushMod(sport, takeover) {
  var m = M[sport];
  if (!m) return;
  if (window.GSSHOLD && GSSHOLD.active(sport + ':' + modId(m))) return;
  if (navigator.onLine === false) {
    /* offline: do not wait for a hung request - tell the scorer immediately and retry */
    setUnsynced(sport, true, 'You are offline - your scores are safe on this device and will sync when you reconnect.');
    scheduleRetry(sport, 5000);
    return;
  }
  var sentRev = m.rev;   /* capture NOW: m is mutated by later taps before the ack arrives */
  noteSent(sport, sentRev, m);
  var payload = { sport: sport, matchId: modId(m), state: m };
  if (takeover) payload = Object.assign({}, payload, { takeover: true });
  try {
    fetch('/api/push', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
      .then(async function (r) {
        if (r && r.status === 403) { location.reload(); return; }
        if (r && r.status === 409 && !takeover) {
          var c409 = null; try { c409 = await r.json(); } catch (e) {}
          var mCtl = window.GSSHOLD && GSSHOLD.ctlKind(c409);
          if (mCtl) {
            /* organizer suspension: stop, preserve, hold for explicit review */
            registerHold(sport);
            GSSHOLD.enterCtl(sport + ':' + modId(m), mCtl, JSON.parse(JSON.stringify(m)), c409 && c409.error);
            /* single message lives in the GSSHOLD band; state preserved in the
               sport LS key + hold snapshot, so no stale secondary banner */
            setUnsynced(sport, false);
            rerender();
            return;
          }
          if (c409 && c409.conflict === 'eligibility-required') { B().err = c409.message || 'Organizer verification required. Your local score is kept, but this change was not accepted.'; rerender(); return; }
          if (c409 && c409.conflict) {
            /* a numeric rev means a base-revision mismatch: rebase only after
               proving the server's revision is our own lost ack (resolveConflict);
               a foreign write needs the scorer's explicit choice, never auto-overwrite */
            if (typeof c409.rev === 'number' && (m.baseRev || 0) !== c409.rev) { resolveConflict(sport, c409.rev); return; }
            B().err = 'A newer version of this match exists on the server. Your last change was not applied - ask the admin to resolve.';
            rerender();
            return;
          }
          if (!lockAsked[sport]) {
            lockAsked[sport] = true;
            if (confirm('This match is being scored on another device. Take over scoring here?')) pushMod(sport, true);
          }
          return;
        }
        if (r && !r.ok) {
          setUnsynced(sport, true, 'Not saved to the server yet - retrying automatically. Your scores are safe on this device.');
          scheduleRetry(sport);
          return;
        }
        if (r && r.ok) {
          lockAsked[sport] = false;
          var ack = null; try { ack = await r.json(); } catch (e) {}
          if (ack && ack.checkpointed === false) {
            setUnsynced(sport, true, 'Saved on the server, but its backup is still pending - retrying automatically.');
            scheduleRetry(sport, 5000);
          } else setUnsynced(sport, false);
          /* advance baseRev only to the revision the server actually acknowledged,
             never to the current (possibly newer, unacked) counter */
          if (typeof sentRev === 'number' && sentRev > (m.baseRev || 0)) { m.baseRev = sentRev; save(SPORTS[sport].ls, m); }
        }
      }).catch(function () {
        setUnsynced(sport, true, 'No connection - your scores are saved on this device and will sync when you are back online.');
        scheduleRetry(sport);
      });
  } catch (e) {}
}

function registerHold(sport) {
  /* idempotent; also called from bind() so send/discard handlers survive a
     page reload that happened mid-suspension (GSSHOLD keeps its records in
     localStorage, but the callbacks live in this module) */
  if (!window.GSSHOLD) return;
  var m = M[sport] || load(SPORTS[sport].ls);
  if (!m) return;
  if (m && !M[sport]) M[sport] = m;
  var mKey = sport + ':' + modId(m);
  GSSHOLD.register(mKey, SPORTS[sport].label + ': ' + (m.label || m.id),
    function () { if (!M[sport]) { var lm = load(SPORTS[sport].ls); if (lm) M[sport] = lm; } pushMod(sport); },
    function (done) {
      GSSHOLD.readState().then(function (d) {
        var st = d && d.matches && d.matches[mKey];
        if (!st || !st.state || typeof st.state!=='object') throw Error('Server match unavailable');
        M[sport] = st.state; save(SPORTS[sport].ls, M[sport]);
        setUnsynced(sport, false); rerender(); done();
      }).catch(function () { rerender(); done(false); });
    },
    function () { return B().view === 'mod2:' + sport + ':score'; });
}
function act(sport, fn) {
  var m = M[sport];
  if (!m) return;
  if (window.GSSHOLD && GSSHOLD.active(sport + ':' + modId(m))) { rerender(); return; }
  try { fn(m); } catch (e) { B().err = e.message; rerender(); return; }
  B().err = null;
  bump(m);
  save(SPORTS[sport].ls, m);
  pushMod(sport);
  rerender();
}

/* ---------- setup views ---------- */
function vSetup(sport) {
  var p = prefill[sport] || {};var ln=window.GSSLineup?GSSLineup.names(sport):[];p.a=ln[0]||p.a;p.b=ln[1]||p.b;
  var r65 = (window.GSS_sportRules && GSS_sportRules()[sport]) || {};
  var head = '<div class="wrap"><h1 class="brand">' + SPORTS[sport].label.toUpperCase() + '</h1><h2>Match setup</h2>' +
    (B().err ? '<div class="err">' + esc(B().err) + '</div>' : '') +
    '<div class="card"><label>Side A (team/player)</label><input id="m2-A" placeholder="Side A" value="' + esc(p.a || '') + '">' +
    '<label>Side B (team/player)</label><input id="m2-B" placeholder="Side B" value="' + esc(p.b || '') + '">';
  var fmt = '', extra = '';
  if (sport === 'volleyball') {
    fmt = '<div class="card"><label>Sets to win</label><select id="m2-sets"><option value="2"' + ((r65.setsToWin || 3) === 2 ? ' selected' : '') + '>Best of 3</option><option value="3"' + ((r65.setsToWin || 3) === 3 ? ' selected' : '') + '>Best of 5</option></select>' +
      '<label>Points per set</label><input id="m2-pts" type="number" min="1" max="50" value="' + (r65.pointsPerSet || 25) + '">' +
      '<label>Deciding-set points</label><input id="m2-dec" type="number" min="1" max="25" value="' + (r65.decidingPoints || 15) + '"></div>';
    extra = '<div class="card"><label>First serve</label><select id="m2-first"><option value="0">Side A</option><option value="1">Side B</option></select></div>';
  } else if (sport === 'tabletennis') {
    fmt = '<div class="card"><label>Games to win</label><select id="m2-sets"><option value="2"' + ((r65.setsToWin || 4) === 2 ? ' selected' : '') + '>Best of 3</option><option value="3"' + ((r65.setsToWin || 4) === 3 ? ' selected' : '') + '>Best of 5</option><option value="4"' + ((r65.setsToWin || 4) === 4 ? ' selected' : '') + '>Best of 7</option></select>' +
      '<label>Points per game</label><input id="m2-pts" type="number" min="1" max="21" value="' + (r65.pointsPerSet || 11) + '"></div>' +
      '<p class="note">' + (sport === 'tabletennis' ? 'Singles only. Serve alternates every 2 points (every 1 from 10-all) - tracked automatically.' : 'Serve tracked automatically.') + '</p>';
    extra = '<div class="card"><label>First serve</label><select id="m2-first"><option value="0">Side A</option><option value="1">Side B</option></select></div>';
  } else if (sport === 'basketball') {
    fmt = '<div class="card"><label>Quarters</label><input id="m2-quarters" type="number" min="1" max="6" value="' + (r65.quarters || 4) + '"></div>' +
      '<p class="note">FIBA format: 4 quarters, overtime if tied. Score 1/2/3 per basket; team fouls tracked per quarter. The game clock stays with the officials.</p>';
  } else if (sport === 'kabaddi') {
    fmt = '<div class="card"><label>Players on court per side</label><input id="m2-squad" type="number" min="5" max="12" value="' + (r65.squadSize || 7) + '">' +
      '<label>Halves</label><input id="m2-halves" type="number" min="1" max="4" value="' + (r65.halves || 2) + '"></div>' +
      '<p class="note">Standard kabaddi scoring: touch/tackle points, super tackle +1 with 3 or fewer defenders, bonus only vs 6+ defenders, all out = +2 and full revival, one revival per player put out (bonus and super-tackle extra points revive nobody). Raid clock and do-or-die raids are not enforced - the clock stays with the officials.</p>';
  } else if (sport === 'khokho') {
    fmt = '<div class="card"><label>Format</label><select id="m2-variant"><option value="traditional" selected>Classic (9-min turns, 1 point per dismissal)</option><option value="ukk">Fast format (7-min turns, 2 per dismissal, dream run)</option></select>' +
      '<label>Turns (total, both teams)</label><input id="m2-turns" type="number" min="2" max="8" value="' + (r65.turns || 4) + '"></div>' +
      '<p class="note">The chasing team scores. Defenders run in batches of 3. Turn time is kept by the officials.</p>';
    extra = '<div class="card"><label>Chasing first</label><select id="m2-first"><option value="0">Side A</option><option value="1">Side B</option></select></div>';
  }
  var rd = p.ready || {};
  var rchk = function (id, on) { return '<input type="checkbox" id="' + id + '"' + (on ? ' checked' : '') + ' style="margin-top:3px;flex:0 0 auto;width:18px;height:18px">'; };
  var rlab = 'display:flex;align-items:flex-start;gap:8px;cursor:pointer;padding:6px 0';
  return head + '</div>' + (window.GSSLineup?GSSLineup.view(sport):'') + fmt + extra +
    /* item 89: pre-match readiness checklist, same gate as cricket */
    '<div class="card"><h3>Pre-match readiness checklist</h3>' +
    '<label style="' + rlab + '">' + rchk('m2-ready-sides', rd.sides) + '<span>Both sides are confirmed and present at the venue</span></label>' +
    '<label style="' + rlab + '">' + rchk('m2-ready-fixture', rd.fixture) + '<span>Fixture, sides and match settings on this screen are correct</span></label>' +
    '<label style="' + rlab + '">' + rchk('m2-ready-venue', rd.venue) + '<span>Venue is ready and officials (umpire/referee) are in place</span></label></div>' +
    '<button class="primary big" id="m2-start">Start match</button>' +
    '<p class="note">Format locks once the match starts.</p>' +
    '<button class="ghost" data-home="1">Back</button></div>';
}

function startMatch(sport) {
  var g65 = window.GSS_rulesGate ? GSS_rulesGate() : 'ok';
  if (g65 !== 'ok') { prefill[sport] = prefill[sport] || {}; prefill[sport].a = el('m2-A').value; prefill[sport].b = el('m2-B').value; B().err = g65 === 'pending' ? 'Loading tournament settings - one moment before starting.' : 'Tournament settings could not be loaded - go back, retry, or continue with built-in defaults.'; return rerender(); }
  var a = el('m2-A').value.trim(), b = el('m2-B').value.trim();
  if (!a || !b) { B().err = 'Both sides are required.'; return rerender(); }
  if (!el('m2-ready-sides').checked || !el('m2-ready-fixture').checked || !el('m2-ready-venue').checked) {
    prefill[sport] = prefill[sport] || {}; prefill[sport].a = a; prefill[sport].b = b; /* rerender must not wipe entered names */
    B().err = 'Complete the pre-match readiness checklist above before starting.';
    return rerender();
  }
  var m = null;
  try {
    if (sport === 'volleyball') {
      m = RallyEngine.newMatch({ setsToWin: parseInt(el('m2-sets').value, 10), pointsPerSet: parseInt(el('m2-pts').value, 10), decidingPoints: parseInt(el('m2-dec').value, 10), deuceCap: 0, serve: 'winner', winBy: 2 }, { name: a }, { name: b });
      RallyEngine.setServer(m, parseInt(el('m2-first').value, 10));
    } else if (sport === 'tabletennis') {
      m = RallyEngine.newMatch(Object.assign(RallyEngine.ttConfig(), { setsToWin: parseInt(el('m2-sets').value, 10), pointsPerSet: parseInt(el('m2-pts').value, 10) }), { name: a }, { name: b });
      RallyEngine.setServer(m, parseInt(el('m2-first').value, 10));
    } else if (sport === 'basketball') {
      m = BasketballEngine.newMatch({ quarters: parseInt(el('m2-quarters').value, 10) || 4 }, { name: a }, { name: b });
    } else if (sport === 'kabaddi') {
      m = KabaddiEngine.newMatch({ squadSize: parseInt(el('m2-squad').value, 10) || 7, halves: parseInt(el('m2-halves').value, 10) || 2 }, { name: a }, { name: b });
    } else if (sport === 'khokho') {
      var ukk = el('m2-variant').value === 'ukk';
      m = KhoKhoEngine.newMatch({ turns: parseInt(el('m2-turns').value, 10) || 4, variant: ukk ? 'ukk' : 'traditional', pointsPerDismissal: ukk ? 2 : 1, dreamRun: ukk }, { name: a }, { name: b }, parseInt(el('m2-first').value, 10));
    }
  } catch (e) { B().err = e.message; return rerender(); }
  if (!m) { B().err = 'Could not start the match.'; return rerender(); }
  if(!window.GSSLineup){B().err='Roster picker unavailable. Reload before starting.';return rerender();}
  if(window.GSSLineup){var lineupError=GSSLineup.apply(sport,m,prefill[sport]&&prefill[sport].fixtureId);if(lineupError){B().err=lineupError;return rerender();}}
  m.readiness = { sides: true, fixture: true, venue: true, confirmedAt: Date.now() };
  if (prefill[sport] && prefill[sport].fixtureId) m.fixtureId = prefill[sport].fixtureId;
  else if (window.GSS_EDITION && GSS_EDITION()) m.editionId = GSS_EDITION();
  M[sport] = m;
  if (window.GSS_ruleStateReset) GSS_ruleStateReset(sport);
  B().err = null;
  bump(m);
  save(SPORTS[sport].ls, m);
  pushMod(sport);
  B().view = 'mod2:' + sport + ':score';
  rerender();
}

/* ---------- score views ---------- */
function setLine(m) {
  return m.games.map(function (g) { return g.score[0] + '-' + g.score[1]; }).join('  ');
}

function vRally(sport) {
  var m = M[sport], done = m.status === 'completed';
  var sets = RallyEngine.setsWon(m);
  var noun = sport === 'tabletennis' ? 'Games' : 'Sets';
  var serveDot = function (i) { return m.server === i ? '<span class="serve-dot" title="serving"></span>' : ''; };
  var mid = '';
  if (done) mid = '<div class="status"><div class="s-score" style="font-size:24px">' + esc(m.sides[m.winner].name) + ' wins</div></div>' +
    '<button class="ghost" id="m2-new">New match</button>';
  else {
    var servePick = (m.server === null)
      ? '<div class="card" style="text-align:center"><label>Who serves to start the set?</label><div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">' +
        '<button class="pbtn" data-m2serve="0">' + esc(m.sides[0].name) + '</button><button class="pbtn" data-m2serve="1">' + esc(m.sides[1].name) + '</button></div></div>'
      : '';
    mid = servePick +
      '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">' +
      '<button class="pbtn point-btn" data-m2point="0"' + (m.server === null ? ' disabled' : '') + '><span class="point-label">POINT</span><span class="point-name">' + esc(m.sides[0].name) + '</span></button>' +
      '<button class="pbtn point-btn" data-m2point="1"' + (m.server === null ? ' disabled' : '') + '><span class="point-label">POINT</span><span class="point-name">' + esc(m.sides[1].name) + '</span></button></div>' +
      '<button class="pbtn undo" style="width:100%;margin-top:10px;padding:14px" id="m2-undo">Undo last point</button>';
  }
  return '<div class="wrap"><h1 class="brand" style="font-size:18px">' + SPORTS[sport].label.toUpperCase() + '</h1>' +
    (B().err ? '<div class="err" style="position:sticky;top:0;z-index:5">' + esc(B().err) + '</div>' : '') +
    '<div class="status"><div class="s-sub" style="margin-bottom:8px">' + noun + ' ' + sets[0] + ' - ' + sets[1] + (setLine(m) ? ' &middot; ' + setLine(m) : '') + '</div>' +
    '<div style="display:flex;justify-content:space-between;align-items:flex-start">' +
    '<div style="text-align:center;width:44%"><div class="side-name" title="' + esc(m.sides[0].name) + '">' + serveDot(0) + esc(m.sides[0].name) + '</div><div class="s-score">' + m.current[0] + '</div></div>' +
    '<div style="color:var(--dim);font-size:24px;line-height:2.4">:</div>' +
    '<div style="text-align:center;width:44%"><div class="side-name" title="' + esc(m.sides[1].name) + '">' + serveDot(1) + esc(m.sides[1].name) + '</div><div class="s-score">' + m.current[1] + '</div></div>' +
    '</div></div>' + mid +
    '<button class="ghost" data-home="1">Sports</button></div>';
}

function vBasketball() {
  var sport = 'basketball', m = M[sport], done = m.status === 'completed';
  var teamBtns = function (i) {
    return '<div style="text-align:center;width:44%">' +
      '<div class="side-name" title="' + esc(m.sides[i].name) + '">' + esc(m.sides[i].name) + '</div>' +
      '<div class="s-score">' + m.score[i] + '</div>' +
      (done ? '' : '<div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;margin-top:8px">' +
        '<button class="pbtn" data-m2basket="' + i + ':1">+1</button><button class="pbtn" data-m2basket="' + i + ':2">+2</button><button class="pbtn" data-m2basket="' + i + ':3">+3</button></div>' +
        '<button class="pbtn undo" style="width:100%;margin-top:6px;padding:8px" data-m2foul="' + i + '">Foul (' + m.fouls[i] + ')</button>') +
      '</div>';
  };
  var mid = done
    ? '<div class="status"><div class="s-score" style="font-size:24px">' + esc(m.sides[m.winner].name) + ' wins</div></div><button class="ghost" id="m2-new">New match</button>'
    : '<button class="primary big" id="m2-endperiod" style="margin-top:12px">' + (m.period >= m.config.quarters && m.score[0] !== m.score[1] ? 'End match' : (m.period >= m.config.quarters ? 'End regulation (tied - overtime)' : 'End ' + BasketballEngine.periodLabel(m))) + '</button>' +
      '<button class="pbtn undo" style="width:100%;margin-top:10px;padding:14px" id="m2-undo">Undo</button>';
  return '<div class="wrap"><h1 class="brand" style="font-size:18px">BASKETBALL</h1>' +
    (B().err ? '<div class="err" style="position:sticky;top:0;z-index:5">' + esc(B().err) + '</div>' : '') +
    '<div class="status"><div class="s-sub" style="margin-bottom:8px">' + BasketballEngine.periodLabel(m) + (BasketballEngine.isOvertime(m) ? ' (overtime)' : ' of Q' + m.config.quarters) + '</div>' +
    '<div style="display:flex;justify-content:space-between;align-items:flex-start">' + teamBtns(0) +
    '<div style="color:var(--dim);font-size:24px;line-height:2.4">:</div>' + teamBtns(1) + '</div></div>' + mid +
    '<button class="ghost" data-home="1">Sports</button></div>';
}

function vKabaddi() {
  var sport = 'kabaddi', m = M[sport], done = m.status === 'completed';
  var teamPanel = function (i) {
    var oc = KabaddiEngine.onCourt(m, i);
    return '<div class="card" style="margin-bottom:10px"><div style="display:flex;justify-content:space-between;align-items:center">' +
      '<div><div class="side-name">' + esc(m.sides[i].name) + '</div><div class="lc-sub">' + oc + ' on court</div></div>' +
      '<div class="s-score">' + m.score[i] + '</div></div>' +
      (done ? '' : '<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin-top:8px">' +
        '<button class="pbtn" data-m2touch="' + i + ':1">Raid +1</button><button class="pbtn" data-m2touch="' + i + ':2">+2</button><button class="pbtn" data-m2touch="' + i + ':3">+3</button><button class="pbtn" data-m2touch="' + i + ':4">+4</button></div>' +
        '<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin-top:6px">' +
        '<button class="pbtn" data-m2tackle="' + i + '">Tackle' + (KabaddiEngine.onCourt(m, i) <= 3 ? ' (super: 2)' : '') + '</button><button class="pbtn" data-m2bonus="' + i + '"' + (KabaddiEngine.onCourt(m, 1 - i) < 6 ? ' disabled title="bonus needs 6+ defenders"' : '') + '>Bonus</button><button class="pbtn" data-m2empty="' + i + '">Empty</button><button class="pbtn" data-m2selfout="' + i + '">Self out</button></div>') +
      '</div>';
  };
  var resultLine = done
    ? (m.winner === null ? 'Match tied' : esc(m.sides[m.winner].name) + ' wins')
    : '';
  var mid = done
    ? '<div class="status"><div class="s-score" style="font-size:24px">' + resultLine + '</div></div><button class="ghost" id="m2-new">New match</button>'
    : '<button class="primary big" id="m2-endhalf">' + (m.half >= m.config.halves ? 'End match' : 'End half ' + m.half) + '</button>' +
      '<button class="pbtn undo" style="width:100%;margin-top:10px;padding:14px" id="m2-undo">Undo</button>';
  return '<div class="wrap"><h1 class="brand" style="font-size:18px">KABADDI</h1>' +
    (B().err ? '<div class="err" style="position:sticky;top:0;z-index:5">' + esc(B().err) + '</div>' : '') +
    '<div class="status"><div class="s-sub">Half ' + m.half + ' of ' + m.config.halves + '</div></div>' +
    teamPanel(0) + teamPanel(1) + mid +
    '<button class="ghost" data-home="1">Sports</button></div>';
}

function vKhoKho() {
  var sport = 'khokho', m = M[sport], done = m.status === 'completed';
  var ch = KhoKhoEngine.chasingNow(m);
  var dismissalsThisTurn = m.events.filter(function (e) { return e.turn === m.turn && e.type === 'dismiss'; }).length;
  var resultLine = done
    ? (m.winner === null ? 'Match tied' : esc(m.sides[m.winner].name) + ' wins')
    : '';
  var mid = done
    ? '<div class="status"><div class="s-score" style="font-size:24px">' + resultLine + '</div></div><button class="ghost" id="m2-new">New match</button>'
    : '<div class="card" style="text-align:center"><div class="lc-sub">Chasing now</div><div class="side-name" style="font-size:20px">' + esc(m.sides[ch].name) + '</div>' +
      '<button class="pbtn point-btn" style="width:100%;margin-top:10px" id="m2-dismiss"><span class="point-label">DISMISSAL +' + m.config.pointsPerDismissal + '</span><span class="point-name">' + esc(m.sides[ch].name) + '</span></button>' +
      (m.config.dreamRun ? '<button class="pbtn" style="width:100%;margin-top:8px" id="m2-dreamrun">Dream run point (' + esc(m.sides[1 - ch].name) + ')</button>' : '') +
      '<div class="lc-sub" style="margin-top:8px">' + dismissalsThisTurn + ' dismissed this turn' + (dismissalsThisTurn % 3 === 0 && dismissalsThisTurn > 0 ? ' - new batch of 3' : '') + '</div></div>' +
      '<button class="primary big" id="m2-endturn">' + (m.turn >= m.config.turns ? 'End match' : 'End turn ' + m.turn) + '</button>' +
      (m.turn >= m.config.turns && m.scores[0] === m.scores[1] ? '<button class="ghost" id="m2-minchase" style="width:100%;margin-top:8px">Minimum chase (tiebreaker turn)</button>' : '') +
      '<button class="pbtn undo" style="width:100%;margin-top:10px;padding:14px" id="m2-undo">Undo</button>';
  return '<div class="wrap"><h1 class="brand" style="font-size:18px">KHO KHO</h1>' +
    (B().err ? '<div class="err" style="position:sticky;top:0;z-index:5">' + esc(B().err) + '</div>' : '') +
    '<div class="status"><div class="s-sub" style="margin-bottom:8px">Turn ' + Math.min(m.turn, m.config.turns) + ' of ' + m.config.turns + (m.config.variant === 'ukk' ? ' &middot; Fast format (2 pts per dismissal)' : '') + '</div>' +
    '<div style="display:flex;justify-content:space-between;align-items:flex-start">' +
    '<div style="text-align:center;width:44%"><div class="side-name">' + esc(m.sides[0].name) + '</div><div class="s-score">' + m.scores[0] + '</div></div>' +
    '<div style="color:var(--dim);font-size:24px;line-height:2.4">:</div>' +
    '<div style="text-align:center;width:44%"><div class="side-name">' + esc(m.sides[1].name) + '</div><div class="s-score">' + m.scores[1] + '</div></div>' +
    '</div></div>' + mid +
    '<button class="ghost" data-home="1">Sports</button></div>';
}

/* ---------- view plumbing ---------- */
var RULE_FIELDS = {
  volleyball: [{ id: 'm2-sets', field: 'setsToWin', fallback: 3 }, { id: 'm2-pts', field: 'pointsPerSet', fallback: 25 }, { id: 'm2-dec', field: 'decidingPoints', fallback: 15 }],
  tabletennis: [{ id: 'm2-sets', field: 'setsToWin', fallback: 4 }, { id: 'm2-pts', field: 'pointsPerSet', fallback: 11 }],
  basketball: [{ id: 'm2-quarters', field: 'quarters', fallback: 4 }],
  kabaddi: [{ id: 'm2-squad', field: 'squadSize', fallback: 7 }, { id: 'm2-halves', field: 'halves', fallback: 2 }],
  khokho: [{ id: 'm2-turns', field: 'turns', fallback: 4 }]
};
function handles(view) { return typeof view === 'string' && view.indexOf('mod2:') === 0; }
function handlesSport(s) { return !!SPORTS[s]; }
function sportFromView(view) { return view.split(':')[1]; }

function view(view) {
  var sport = sportFromView(view), which = view.split(':')[2];
  if (which === 'setup') return vSetup(sport);
  if (!M[sport]) { M[sport] = load(SPORTS[sport].ls); }
  if (!M[sport]) return vSetup(sport);
  var kind = SPORTS[sport].kind;
  if (kind === 'rally') return vRally(sport);
  if (kind === 'basketball') return vBasketball();
  if (kind === 'kabaddi') return vKabaddi();
  return vKhoKho();
}

function bind() {
  if (window.GSSHOLD) Object.keys(SPORTS).forEach(function (sp) { if (GSSHOLD.active(sp + ':' + modId(M[sp] || load(SPORTS[sp].ls) || {}))) registerHold(sp); });
  var q = function (sel, fn) { document.querySelectorAll(sel).forEach(function (n) { n.onclick = fn; }); };
  if(el('m2-start')&&window.GSSLineup)GSSLineup.bind(sportFromView(B().view),rerender);
  if (el('m2-start') && window.GSS_ruleFieldSync) { var spv = sportFromView(B().view); GSS_ruleFieldSync(spv, RULE_FIELDS[spv] || []); }
  if (el('m2-start')) el('m2-start').onclick = function () { startMatch(sportFromView(B().view)); };
  ['m2-ready-sides', 'm2-ready-fixture', 'm2-ready-venue'].forEach(function (id) {
    var n = el(id);
    if (n) n.onchange = function () {
      var sp = sportFromView(B().view);
      prefill[sp] = prefill[sp] || {};
      prefill[sp].ready = { sides: !!(el('m2-ready-sides') && el('m2-ready-sides').checked), fixture: !!(el('m2-ready-fixture') && el('m2-ready-fixture').checked), venue: !!(el('m2-ready-venue') && el('m2-ready-venue').checked) };
    };
  });
  q('[data-m2serve]', function (e) {
    var i = parseInt(e.target.getAttribute('data-m2serve'), 10);
    act(sportFromView(B().view), function (m) { RallyEngine.setServer(m, i); });
  });
  q('[data-m2point]', function (e) {
    var i = parseInt(e.target.closest('[data-m2point]').getAttribute('data-m2point'), 10);
    act(sportFromView(B().view), function (m) { RallyEngine.point(m, i); });
  });
  q('[data-m2basket]', function (e) {
    var parts = e.target.getAttribute('data-m2basket').split(':');
    act('basketball', function (m) { BasketballEngine.score(m, parseInt(parts[0], 10), parseInt(parts[1], 10)); });
  });
  q('[data-m2foul]', function (e) {
    var i = parseInt(e.target.getAttribute('data-m2foul'), 10);
    act('basketball', function (m) { BasketballEngine.foul(m, i); });
  });
  if (el('m2-endperiod')) el('m2-endperiod').onclick = function () {
    act('basketball', function (m) {
      if (m.period >= m.config.quarters && m.score[0] !== m.score[1]) BasketballEngine.endRegulation(m);
      else BasketballEngine.nextPeriod(m);
    });
  };
  q('[data-m2touch]', function (e) {
    var parts = e.target.getAttribute('data-m2touch').split(':');
    act('kabaddi', function (m) { KabaddiEngine.raidTouch(m, parseInt(parts[0], 10), parseInt(parts[1], 10)); });
  });
  q('[data-m2tackle]', function (e) {
    var i = parseInt(e.target.getAttribute('data-m2tackle'), 10);
    act('kabaddi', function (m) { KabaddiEngine.tackle(m, i); });
  });
  q('[data-m2bonus]', function (e) {
    var i = parseInt(e.target.getAttribute('data-m2bonus'), 10);
    act('kabaddi', function (m) { KabaddiEngine.bonus(m, i); });
  });
  q('[data-m2empty]', function (e) {
    var i = parseInt(e.target.getAttribute('data-m2empty'), 10);
    act('kabaddi', function (m) { KabaddiEngine.emptyRaid(m, i); });
  });
  q('[data-m2selfout]', function (e) {
    var i = parseInt(e.target.getAttribute('data-m2selfout'), 10);
    act('kabaddi', function (m) { KabaddiEngine.selfOut(m, i); });
  });
  if (el('m2-endhalf')) el('m2-endhalf').onclick = function () { act('kabaddi', function (m) { KabaddiEngine.endHalf(m); }); };
  if (el('m2-dismiss')) el('m2-dismiss').onclick = function () { act('khokho', function (m) { KhoKhoEngine.dismiss(m); }); };
  if (el('m2-dreamrun')) el('m2-dreamrun').onclick = function () { act('khokho', function (m) { KhoKhoEngine.dreamRun(m, 1); }); };
  if (el('m2-endturn')) el('m2-endturn').onclick = function () { act('khokho', function (m) { KhoKhoEngine.endTurn(m); }); };
  if (el('m2-minchase')) el('m2-minchase').onclick = function () { act('khokho', function (m) { KhoKhoEngine.minimumChase(m); }); };
  if (el('m2-undo')) el('m2-undo').onclick = function () {
    act(sportFromView(B().view), function (m) {
      var kind = SPORTS[sportFromView(B().view)].kind;
      if (kind === 'rally') RallyEngine.undoPoint(m);
      else if (kind === 'basketball') BasketballEngine.undo(m);
      else if (kind === 'kabaddi') KabaddiEngine.undo(m);
      else KhoKhoEngine.undo(m);
    });
  };
  if (el('m2-new')) el('m2-new').onclick = function () {
    var sport = sportFromView(B().view);
    /* never clear a held match out from under an organizer suspension */
    if (window.GSSHOLD && M[sport] && GSSHOLD.active(sport + ':' + modId(M[sport]))) { rerender(); return; }
    if (confirm('Start a new match? Current one is cleared.')) {
      M[sport] = null;
      try { localStorage.removeItem(SPORTS[sport].ls); } catch (e) {}
      B().view = 'mod2:' + sport + ':setup';
      rerender();
    }
  };
}

/* picker entries: resume in-progress module matches on this device */
function resumeEntries() {
  var out = [];
  Object.keys(SPORTS).forEach(function (sport) {
    var m = M[sport] || load(SPORTS[sport].ls);
    if (m && m.events && m.status !== 'completed' && m.sides) {
      var tag = '';
      if (m.editionId && window.GSS_EDITION_LIST && !(window.GSS_EDITION && GSS_EDITION() === m.editionId)) {
        var f = GSS_EDITION_LIST.filter(function (x) { return x.id === m.editionId; })[0];
        if (f) tag = ' \u00b7 ' + f.name;
      }
      out.push({ sport: sport, label: SPORTS[sport].label + ': ' + m.sides[0].name + ' v ' + m.sides[1].name, edTag: tag });
    }
  });
  return out;
}

function fixtureStart(f) {
  if (!handlesSport(f.sport)) return null;
  prefill[f.sport] = { a: f.team_a_name || f.team_a || '', b: f.team_b_name || f.team_b || '', fixtureId: f.id };
  return 'mod2:' + f.sport + ':setup';
}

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
function disarmHolds(bare, matchId) {
  /* cross-module: app.js (cricket) holds in-memory state in its own IIFE and
     GSSHOLD holds the other sports' - purging the storage keys without
     disarming leaves dead state that blocks ALL scoring. No-ops when nothing
     is armed for this match. */
  try { if (window.__scorer && window.__scorer.Sync && window.__scorer.Sync.releaseHoldIf) window.__scorer.Sync.releaseHoldIf(bare); } catch (e) {}
  try { if (window.GSSHOLD && GSSHOLD.active(matchId)) GSSHOLD.clear(matchId); } catch (e) {}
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
/* reset tombstones: drop local copies of organizer-reset matches */
function checkResets() {
  Object.keys(SPORTS).forEach(function (sport) {
    var m = M[sport] || load(SPORTS[sport].ls);
    if (!m || !m.id) return;
    fetch('/api/match-status?id=' + encodeURIComponent(sport + ':' + m.id)).then(function (r) { return r.json(); }).then(function (d) {
      if (d && d.reset) {
        /* preserve before purge: the local match record AND any organizer-
           suspension hold for this match (bc-ctl-hold-v2, keyed sport:id) land
           in the shared reset archive before any key is removed; the purge is
           aborted if the archive write does not persist - a server
           reset/delete must never silently destroy the only copy. */
        var hKey = sport + ':' + m.id;
        var rH2 = readSrcRaw('bc-ctl-hold-v2', 'object'); if (rH2.failed) return;
        var hold2 = (rH2.value && rH2.value[hKey]) ? rH2.value[hKey] : null;
        var h2Stub = rH2.rawStub || null;
        var at0 = Date.now();
        var persisted2 = appendArchive('bc-reset-archive-v1', { uid: hKey + ':' + at0 + ':' + Math.random().toString(36).slice(2, 8), matchId: hKey, sport: sport, at: at0, reason: 'server-reset', local: m, queue: [], held: [], holdV2: hold2, holdV2Stub: h2Stub, unsynced: !!localStorage.getItem(SPORTS[sport].unsynced) });
        if (!persisted2) return;
        if (hold2 || h2Stub) { try { var h2b = JSON.parse(localStorage.getItem('bc-ctl-hold-v2') || '{}'); delete h2b[hKey]; localStorage.setItem('bc-ctl-hold-v2', JSON.stringify(h2b)); } catch (e) {} }
        disarmHolds(m.id, hKey);
        M[sport] = null;
        try { localStorage.removeItem(SPORTS[sport].ls); } catch (e) {}
        try { localStorage.removeItem(SPORTS[sport].unsynced); } catch (e) {}
      }
    }).catch(function () {});
  });
}

/* durability resume: re-push anything that never got a durable ack */
function resumeSync() {
  Object.keys(SPORTS).forEach(function (sport) {
    try {
      if (!localStorage.getItem(SPORTS[sport].unsynced)) return;
      var m = load(SPORTS[sport].ls);
      if (m && m.events) {
        M[sport] = m;
        setTimeout(function () { if (M[sport]) pushMod(sport); }, 3000);
      } else localStorage.removeItem(SPORTS[sport].unsynced);
    } catch (e) {}
  });
}

window.__sports2 = { ruleFields: function (sport) { return RULE_FIELDS[sport] || []; },
  handles: handles, handlesSport: handlesSport, view: view, bind: bind,
  sportList: function () { return Object.keys(SPORTS).map(function (k) { return { id: k, label: SPORTS[k].label }; }); },
  resumeEntries: resumeEntries, fixtureStart: fixtureStart,
  checkResets: checkResets, resumeSync: resumeSync,
  hasMatch: function (sport) { var m = M[sport] || load(SPORTS[sport].ls); return !!(m && m.events); },
  M: M
};
})();
