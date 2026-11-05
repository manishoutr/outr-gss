/* Bijay Cup scorer - sport shell + badminton live UI + carrom/chess results entry. */
(function () {
'use strict';
function badId() {
  if (B.bad && !B.bad.id) { B.bad.id = 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  return B.bad ? B.bad.id : 'default';
}
function uid() { return 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
var badLockAsked = false;
var badRetryTimer = null;
function badSetUnsynced(on, msg) {
  if (on) { try { localStorage.setItem('bc-bad-unsynced', '1'); } catch (e) {} }
  else { try { localStorage.removeItem('bc-bad-unsynced'); } catch (e) {} }
  B.err = on ? msg : null;
  render();
}
function badScheduleRetry(ms) {
  if (badRetryTimer) return;
  badRetryTimer = setTimeout(function () {
    badRetryTimer = null;
    if (B.bad) pushState({ sport: 'badminton', matchId: badId(), state: B.bad });
  }, ms || 10000);
}

/* badminton CAS: same lost-ack vs foreign-write distinction as sports2.js.
   Rebase silently only when the server snapshot equals our current local content
   (a lost ack); a foreign write keeps the conservative error, never auto-overwrite. */
function badSC(o) { if (o === null || typeof o !== 'object') return o; if (Array.isArray(o)) return o.map(badSC); var r = {}; Object.keys(o).forEach(function (k) { if (k === 'baseRev' || k === 'updatedAt') return; r[k] = badSC(o[k]); }); return r; }
function badSStr(v) { if (v === null || typeof v !== 'object') return JSON.stringify(v); if (Array.isArray(v)) return '[' + v.map(badSStr).join(',') + ']'; return '{' + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ':' + badSStr(v[k]); }).join(',') + '}'; }
var badConflictBusy = false;
function badResolveConflict(sRev) {
  if (badConflictBusy || !B.bad) return;
  badConflictBusy = true;
  fetch(GSS_EQ('/api/state')).then(function (r2) { return r2.ok ? r2.json() : {}; }).then(function (d) {
    badConflictBusy = false;
    var remote = d && d.matches ? d.matches['badminton:' + badId()] : null;
    var rc = remote && remote.state ? badSStr(badSC(remote.state)) : null;
    if (rc && rc === badSStr(badSC(B.bad))) {
      /* identical content = our own lost ack: rebase and continue */
      B.bad.baseRev = sRev; save(LS_BAD, B.bad); badScheduleRetry(800); return;
    }
    B.err = 'A newer version of this match exists on the server. Your last change was not applied - ask the admin to resolve.';
    render();
  }).catch(function () { badConflictBusy = false; badSetUnsynced(true, 'Not saved to the server yet - retrying automatically. Your scores are safe on this device.'); badScheduleRetry(); });
}

/* result-entry hold outbox: ops captured while a results board is under an
   organizer control are kept here (never auto-sent) until the explicit review */
var LS_ROUT = 'bc-results-outbox-v1';
function resOutbox() { try { return JSON.parse(localStorage.getItem(LS_ROUT) || '[]'); } catch (e) { return []; } }
function resOutboxSave(o) { try { localStorage.setItem(LS_ROUT, JSON.stringify(o)); } catch (e) {} }
function resBoardOf(payload) { return payload.board || (payload.add && payload.add.sport) || null; }
function registerResHold(board) {
  if (!window.GSSHOLD) return;
  var k = 'results:' + board;
  GSSHOLD.register(k, (board === 'chess' ? 'Chess' : 'Carrom') + ' results board',
    function () {
      /* Send after review: re-push this board's queued ops in order */
      var ops = resOutbox().filter(function (o) { return o.board === board; });
      resOutboxSave(resOutbox().filter(function (o) { return o.board !== board; }));
      ops.forEach(function (o) {
        if (o.add) pushState({ sport: 'results', board: board, add: o.add });
        else if (o.remove) pushState({ sport: 'results', board: board, remove: o.remove });
      });
    },
    function (done) {
      /* Discard this board only after a validated server read. Other held boards stay untouched. */
      GSSHOLD.readState().then(function (d) {
        var res = (d && d.results) || {};
        B.results[board] = Object.keys(res).filter(function (u) { return res[u] && res[u].sport === board; }).map(function (u) { return res[u]; });
        save(LS_RESULTS, B.results);
        resOutboxSave(resOutbox().filter(function (o) { return o.board !== board; })); render(); done();
      }).catch(function () { render(); done(false); });
    },
    function () { return B.view === board; });
}
function pushState(payload, takeover) {
  if (payload && payload.sport === 'badminton' && window.GSSHOLD && GSSHOLD.active('badminton:' + payload.matchId)) return;
  if (payload && payload.sport === 'results' && window.GSSHOLD) {
    var hb = resBoardOf(payload);
    if (hb && GSSHOLD.active('results:' + hb)) return;
  }
  if (navigator.onLine === false && payload && payload.state) {
    /* offline: keep the newest state locally, flag it, retry on reconnect */
    badSetUnsynced(true, 'You are offline - your scores are safe on this device and will sync when you reconnect.');
    badScheduleRetry(5000);
    return;
  }
  var sentRevB = (payload.sport === 'badminton' && payload.state && typeof payload.state.rev === 'number') ? payload.state.rev : null;
  try {
    if (takeover) payload = Object.assign({}, payload, { takeover: true });
    fetch('/api/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(async function (r) {
      if (r && r.status === 403) { location.reload(); return; }
      if (r && r.status === 409 && !takeover && payload.sport === 'badminton') {
        var b409 = null; try { b409 = await r.json(); } catch (e) {}
        var bCtl = window.GSSHOLD && GSSHOLD.ctlKind(b409);
        if (bCtl) {
          /* organizer suspension: stop, preserve, hold for explicit review */
          var bKey = 'badminton:' + payload.matchId;
          GSSHOLD.register(bKey, 'Badminton: ' + ((B.bad && B.bad.label) || payload.matchId),
            function () { pushState({ sport: 'badminton', matchId: badId(), state: B.bad }); },
            function (done) {
              GSSHOLD.readState().then(function (d) {
                var st = d && d.matches && d.matches[bKey];
                if (!st || !st.state || typeof st.state!=='object') throw Error('Server match unavailable');
                B.bad = st.state; save(LS_BAD, B.bad);
                badSetUnsynced(false); render(); done();
              }).catch(function () { render(); done(false); });
            },
            function () { return B.view === 'badScore'; });
          GSSHOLD.enterCtl(bKey, bCtl, B.bad ? JSON.parse(JSON.stringify(B.bad)) : null, b409 && b409.error);
          /* the GSSHOLD band is the single organizer-stop message; the local
             state is preserved in LS_BAD + the hold snapshot, so no separate
             unsynced flag/message (it went stale next to the review band) */
          badSetUnsynced(false);
          render();
          return;
        }
        if (b409 && b409.conflict === 'eligibility-required') { B.err = b409.message || 'Organizer verification required. Your local score is kept, but this change was not accepted.'; render(); return; }
        if (b409 && b409.conflict) {
          if (typeof b409.rev === 'number' && B.bad && (B.bad.baseRev || 0) !== b409.rev) { badResolveConflict(b409.rev); return; }
          B.err = 'A newer version of this match exists on the server. Your last change was not applied - ask the admin to resolve.';
          render();
          return;
        }
        if (!badLockAsked) {
          badLockAsked = true;
          if (confirm('This match is being scored on another device. Take over scoring here?')) pushState(payload, true);
        }
        return;
      }
      else if (r && payload.sport === 'badminton') {
        /* unexpected status (5xx etc.): keep the queue, keep retrying */
        badSetUnsynced(true, 'Not saved to the server yet - retrying automatically. Your scores are safe on this device.');
        badScheduleRetry();
      }
      if (r && r.status === 409 && !takeover && payload.sport === 'results') {
        var rb409 = null; try { rb409 = await r.json(); } catch (e) {}
        var rCtl = window.GSSHOLD && GSSHOLD.ctlKind(rb409);
        var rBoard = resBoardOf(payload);
        if (rCtl && rBoard) {
          /* organizer control on this results board: preserve the op in the
             outbox, hold for explicit review, never auto-resend */
          var op = { board: rBoard };
          if (payload.add) op.add = payload.add; else if (payload.remove) op.remove = payload.remove;
          var ob = resOutbox(); ob.push(op); resOutboxSave(ob);
          registerResHold(rBoard);
          GSSHOLD.enterCtl('results:' + rBoard, rCtl, JSON.parse(JSON.stringify(B.results)), rb409 && rb409.error);
          render();
          return;
        }
      }
      if (r && !r.ok && payload.sport === 'results') {
        /* 429/5xx on a results add/remove: the local list is saved; re-send the
           SAME payload (add is idempotent by uid) instead of silently dropping
           the server-side update */
        badSetUnsynced(true, 'Not saved to the server yet - retrying automatically. Your changes are safe on this device.');
        setTimeout(function () { pushState(payload); }, 10000);
      }
      if (r && r.ok) {
        badLockAsked = false;
        var ackB = null; try { ackB = await r.json(); } catch (e) {}
        if (ackB && ackB.checkpointed === false && payload.sport === 'badminton') {
          /* server has it but the durable backup is pending: keep the flag until a durable ack */
          badSetUnsynced(true, 'Saved on the server, but its backup is still pending - retrying automatically.');
          badScheduleRetry(5000);
        } else if (payload.sport === 'badminton') badSetUnsynced(false);
        else B.err = null;
        /* advance base revision on server ack (same CAS contract as cricket) */
        if (payload.sport === 'badminton' && typeof sentRevB === 'number' && B.bad) {
          /* advance only to the revision the server actually acknowledged: payload.state
             is a live reference that taps may have advanced since send time */
          if (sentRevB > (B.bad.baseRev || 0)) { B.bad.baseRev = sentRevB; save(LS_BAD, B.bad); }
        }
      }
    }).catch(function () {
      /* network offline: the newest state stays in localStorage and we retry it until it lands */
      if (payload.sport === 'badminton') {
        badSetUnsynced(true, 'No connection - your scores are saved on this device and will sync when you are back online.');
        badScheduleRetry();
      }
    });
  } catch (e) {}
}
var LS_BAD = 'bijaycup_badminton_match_v1';
var LS_RESULTS = 'bijaycup_results_v1';

function el(id) { return document.getElementById(id); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
function load(k) { try { var r = localStorage.getItem(k); return r ? JSON.parse(r) : null; } catch (e) { return null; } }

var B = {
  view: 'access',    // access | pending | picker | badSetup | badScore | results
  bad: null,
  results: load(LS_RESULTS) || { carrom: [], chess: [] },
  err: null,
  me: null,
  authTab: 'in'
};

/* ---------- sport picker ---------- */
function vAccess() {
  /* scorer accounts are created by the organizers - no self sign-up */
  var body;
  if (B.pre2fa) {
    /* item 163: the account opted in to admin 2FA - second-factor step */
    body = '<div class="card"><p style="margin:0 0 8px">This account has two-factor authentication. Enter the 6-digit code from your authenticator app, or one of your recovery codes.</p>' +
      '<label for="auth-totp">Authenticator or recovery code</label><input id="auth-totp" inputmode="numeric" autocomplete="one-time-code" placeholder="6-digit code"></div>' +
      '<button class="primary big" id="auth-totp-go">Verify</button>';
  } else {
    body = '<div class="card"><label for="auth-u">Username</label><input id="auth-u" autocomplete="username">' +
      '<label for="auth-p">Password</label><input id="auth-p" type="password" autocomplete="current-password"><label for="auth-email">Email (optional, confirm after sign-in)</label><input id="auth-email" type="email" autocomplete="email"></div>' +
      '<button class="primary big" id="auth-login">Sign in</button>' + '<p><a href="/recovery.html">Add or confirm your email after sign-in</a></p>' +
      '<p class="note"><a href="/forgot.html">Forgot your password?</a> Email reset if available, or ask an organizer.</p>' +
      '<p class="note">Need an account? The organizers will create one for you and share the password.</p>';
  }
  return '<div class="wrap"><h1 class="brand">OUTR <span>GSS</span></h1><h2>Scorer sign-in</h2>' +
    (B.err ? '<div class="err">' + esc(B.err) + '</div>' : '') + body +
    '<p class="note">Watching scores? Use the spectator page (Live scores) - it has its own spectator sign-in.</p></div>';
}

function vPending() {
  return '<div class="wrap"><h1 class="brand">OUTR <span>GSS</span></h1><h2>Awaiting approval</h2>' +
    '<div class="card"><p style="margin:0 0 8px">Hi <b>' + esc((B.me && (B.me.display || B.me.username)) || 'scorer') + '</b> - your account is waiting for the organizer\'s approval.</p>' +
    '<p style="margin:0" class="dim">Once approved, just reopen this page and you can start scoring.</p></div>' +
    '<button class="primary big" onclick="location.reload()">Check again</button></div>';
}

function authPost(path, body) {
  fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    .then(function (r) {
      if (r.ok) {
        r.json().then(function (j) {
          if (j && j.totpRequired) { B.pre2fa = true; B.err = null; render(); return; }
          B.pre2fa = false; B.err = null; if(B.emailDraft){try{sessionStorage.setItem('gss-recovery-draft',B.emailDraft);}catch(e){}location.href='/recovery.html';return;}gateBoot();
        });
        return;
      }
      r.text().then(function (t) { B.err = t || 'Something went wrong.'; render(); });
    }).catch(function () { B.err = 'Network error - try again.'; render(); });
}

function totpVerify() {
  var code = el('auth-totp') ? el('auth-totp').value.trim() : '';
  if (!code) { B.err = 'Enter the code from your authenticator app.'; return render(); }
  authPost('/api/totp/verify', { code: code });
}

/* item 77: scorer-facing activity history - the signed-in scorer's own recorded
   actions from the audit log (the server pins the actor to the session). */
var ACT = { loaded: false, rows: null, err: null };
function loadActivity() {
  ACT.loaded = true; ACT.rows = null; ACT.err = null;
  fetch('/api/activity?limit=100').then(function (r) { if (!r.ok) throw 0; return r.json(); })
    .then(function (d) { ACT.rows = d.activity || []; if (B.view === 'activity') render(); })
    .catch(function () { ACT.err = 'Could not load activity - connection problem.'; if (B.view === 'activity') render(); });
}
var ACT_LABELS = {
  'match.control': 'Match control change', 'match.handover': 'Match handover',
  'correction.request': 'Correction requested', 'correction.approved': 'Correction approved',
  'correction.rejected': 'Correction rejected', 'totp.login': 'Signed in (two-factor)',
  'totp.setup': 'Two-factor set up', 'totp.enable': 'Two-factor enabled', 'totp.disable': 'Two-factor disabled',
  'totp.recovery-used': 'Recovery code used', 'match.review': 'Match reviewed',
  'match.correct': 'Match corrected', 'match.archive': 'Match archived', 'export': 'Report exported'
};
function actLabel(a) { return ACT_LABELS[a] || String(a || '').replace(/[._]/g, ' '); }
function vActivity() {
  if (!ACT.loaded) loadActivity();
  var head = '<div class="wrap"><h1 class="brand">OUTR <span>GSS</span></h1><h2>Your activity history</h2>' +
    '<p class="note">Your recorded actions across all tournaments.</p>' +
    '<div class="tabs"><button data-home="1">Back to scorer home</button><button data-act-refresh="1">Refresh</button></div>';
  if (ACT.err) return head + '<div class="err">' + esc(ACT.err) + '</div></div>';
  if (!ACT.rows) return head + '<div class="card"><p class="dim">Loading activity...</p></div></div>';
  if (!ACT.rows.length) return head + '<div class="card"><p class="dim">No recorded actions yet. Actions you take (match control changes, correction requests) appear here.</p></div></div>';
  var rows = ACT.rows.map(function (r) {
    var when = r.at ? new Date(r.at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }) + ' IST' : '';
    var detail = [r.entity_id, r.reason].filter(function (x) { return x; }).join(' - ');
    return '<div class="xirow actrow"><span class="xiname">' + esc(actLabel(r.action)) + '</span>' +
      '<span class="xirole">' + esc(when) + (detail ? ' · ' + esc(detail) : '') + '</span></div>';
  }).join('');
  return head + '<div class="card">' + rows + '</div></div>';
}

function vPicker() {
  var who = B.me && B.me.role !== 'legacy' ? '<p class="note">Signed in as ' + esc(B.me.display || B.me.username || 'scorer') + ' · <a href="/recovery.html">Add or confirm your email</a></p>' : '';
  var adminBtn = B.me && B.me.role === 'admin' ? '<button class="ghost" style="width:100%;margin-top:6px" onclick="location.href=\'/admin.html\'">Admin panel</button>' : '';
  var dash = '';
  /* resume anything you were scoring on this device */
  var cm = null, bm = null;
  try { cm = JSON.parse(localStorage.getItem('bijaycup_cricket_match_v1') || 'null'); } catch (e) {}
  try { bm = JSON.parse(localStorage.getItem(LS_BAD) || 'null'); } catch (e) {}
  if (cm && cm.status !== 'completed' && cm.teams) {
    dash += '<div class="card"><h3>Continue scoring</h3><button class="xirow" data-resume="cricket"><span class="xiname">Cricket: ' + esc(cm.teams[0].name) + ' v ' + esc(cm.teams[1].name) + '</span><span class="xirole">in progress on this device' + esc(edTag(cm)) + '</span></button></div>';
  }
  if (bm && bm.events && bm.status !== 'completed') {
    dash += '<div class="card"><button class="xirow" data-resume="badminton"><span class="xiname">Badminton: ' + esc(bm.sides[0].name) + ' v ' + esc(bm.sides[1].name) + '</span><span class="xirole">in progress on this device' + esc(edTag(bm)) + '</span></button></div>';
  }
  if (window.__sports2) {
    window.__sports2.resumeEntries().forEach(function (r) {
      dash += '<div class="card"><button class="xirow" data-resume="mod2:' + r.sport + '"><span class="xiname">' + esc(r.label) + '</span><span class="xirole">in progress on this device' + esc(r.edTag || '') + '</span></button></div>';
    });
  }
  /* items 95/96: make held / quarantined / reset-archive records discoverable
     from the scorer home. Status only - no payloads shown, nothing replayed
     from here; review stays on the sport page that owns the record. */
  var reviewBits = [];
  var SPORT_NAMES = { cricket: 'Cricket', badminton: 'Badminton', volleyball: 'Volleyball', tabletennis: 'Table tennis', basketball: 'Basketball', kabaddi: 'Kabaddi', khokho: 'Kho kho' };
  var MOD2 = { volleyball: 1, tabletennis: 1, basketball: 1, kabaddi: 1, khokho: 1 };
  try {
    var holds = JSON.parse(localStorage.getItem('bc-ctl-hold-v2') || '{}');
    Object.keys(holds).forEach(function (k) {
      var spKey = k.split(':')[0];
      var sp = SPORT_NAMES[spKey] || spKey;
      reviewBits.push({ label: sp + ': ' + k.split(':').slice(1).join(':'), go: spKey === 'cricket' ? 'cricket' : (spKey === 'badminton' ? 'bad' : (MOD2[spKey] ? 'mod2:' + spKey : '')),
        detail: holds[k].kind === 'review' ? 'Scoring has resumed. Changes captured during the stop were not sent and await your review.' : 'Scoring was stopped by the organizers. Anything captured is held on this device, unsent.' });
    });
  } catch (e) {}
  try {
    var dead = JSON.parse(localStorage.getItem('bc-dead-v1') || '[]');
    if (dead.length) reviewBits.push({ label: 'Cricket: ' + dead.length + ' unsent change' + (dead.length === 1 ? '' : 's') + ' not accepted by the server', go: 'cricket', detail: 'Quarantined on this device. Review on the Cricket page before any resend.' });
  } catch (e) {}
  try {
    var resetA = collectArchive('bc-reset-archive-v1') || [];
    if (resetA.length) reviewBits.push({ label: 'Cricket: ' + resetA.length + ' pre-reset snapshot' + (resetA.length === 1 ? '' : 's'), go: 'cricket', detail: 'Kept on this device after an organizer reset. Export or review on the Cricket page.' });
  } catch (e) {}
  if (reviewBits.length) {
    /* full-width stacked rows: title line then plain sentence-case status -
       no narrow two-column squeeze on phones */
    dash += '<div class="card warn"><h3>Needs your review</h3>' + reviewBits.map(function (r) {
      return '<button class="xirow"' + (r.go ? ' data-review-go="' + esc(r.go) + '"' : ' disabled') + ' style="display:block;width:100%;text-align:left;padding:10px 12px">' +
        '<span class="xiname" style="display:block;margin-bottom:2px">' + esc(r.label) + '</span>' +
        '<span class="xirole" style="display:block;text-transform:none;letter-spacing:0;font-size:12px;opacity:.85">' + esc(r.detail) + '</span></button>';
    }).join('') + '<p class="note">Nothing here is sent automatically. Tap a row to open the sport page and review, send, export or discard there.</p></div>';
  }
  /* scheduled matches ready to start (teams resolved) */
  if (B.dashFixtures && B.dashFixtures.length) {
    dash += '<div class="card"><h3>Scheduled matches</h3>' + B.dashFixtures.map(function (f) {
      var when = f.starts_at ? new Date(f.starts_at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }) + ' IST' : (f.date_label ? f.date_label + ' · time to be announced' : 'Time TBD');
      return '<button class="xirow fixture-pick" data-fstart="' + esc(f.id) + '"><span class="xiname">' + esc(f.label || (f.team_a + ' v ' + f.team_b)) + '</span>' +
        '<span class="xirole">' + esc(f.sport) + ' · ' + when + '</span></button>';
    }).join('') + '</div>';
  }
  function edTag(st) {
    /* a device-local resume entry names its tournament when it is not the selected one */
    if (!st || !st.editionId || !window.GSS_EDITION_LIST) return '';
    if (window.GSS_EDITION && GSS_EDITION() === st.editionId) return '';
    var f = GSS_EDITION_LIST.filter(function (x) { return x.id === st.editionId; })[0];
    return f ? ' \u00b7 ' + f.name : '';
  }
  /* what is live on the server right now */
  if (B.dashLive && B.dashLive.length) {
    dash += '<div class="card"><h3>Live now</h3>' + B.dashLive.map(function (m) {
      return '<button class="xirow" data-watch="' + esc(m.key) + '"><span class="xiname">' + esc(m.label) + '</span><span class="xirole">' + esc(m.sport) + ' · live</span></button>';
    }).join('') + '</div>';
  }
  var tname = (window.GSS_EDITION_NAME && GSS_EDITION_NAME()) || '';
  return '<div class="wrap"><h1 class="brand">OUTR <span>GSS</span></h1><h2>' + (tname ? esc(tname) + ' - ' : '') + 'Scorer home</h2>' + who + dash +
    '<div class="card"><h3>New match</h3>' +
    ((window.GSS_rulesGate ? GSS_rulesGate() : 'ok') === 'pending'
      ? '<p class="note">Loading tournament settings - one moment before starting a new match.</p>'
      : (window.GSS_rulesGate && GSS_rulesGate() === 'error'
        ? '<p class="err">Tournament settings could not be loaded - new matches need them for rule defaults.</p>' +
          '<button class="primary big" style="margin-bottom:10px" data-ed-retry="1">Retry loading tournament settings</button>' +
          '<button class="ghost" style="width:100%" data-ed-builtin="1">Continue with built-in defaults instead</button>'
        : (window.GSS_editionsStatus === 'error' ? '<p class="note">Tournament settings unavailable - using built-in defaults for any new match.</p>' : '') +
          [['Cricket', 'cricket'], ['Badminton', 'badminton'], ['Volleyball', 'volleyball'], ['Table Tennis', 'tabletennis'], ['Basketball', 'basketball'], ['Kabaddi', 'kabaddi'], ['Kho Kho', 'khokho'], ['Carrom', 'carrom'], ['Chess', 'chess']].map(function (sp) {
            return '<button class="primary big" style="margin-bottom:10px" data-sport="' + sp[1] + '">' + sp[0] + '</button>';
          }).join(''))) + '</div>' +
    '<button class="ghost" style="width:100%;margin-top:6px" data-activity="1">Your activity history</button>' + adminBtn + '</div>';
}
document.addEventListener('gss-edition-ready', function () {
  /* never repaint the picker over an active sport app (cricket sets
     APP_ACTIVE; mod2/badminton views are this app's own B views) */
  var cricketOn = !!(window.__scorer && window.__scorer.isActive && window.__scorer.isActive());
  if (B.view === 'picker') { if (!cricketOn) render(); return; }
  /* setup screens: refresh only UNTOUCHED rule fields in place - a full
     re-render here would wipe typed names, serve choice and readiness ticks */
  if (B.view === 'badSetup') { if (window.GSS_ruleFieldSync) GSS_ruleFieldSync('badminton', BAD_RULE_FIELDS); return; }
  var m = /^mod2:(.+):setup$/.exec(B.view || '');
  if (m && window.GSS_ruleFieldSync && window.__sports2) GSS_ruleFieldSync(m[1], window.__sports2.ruleFields(m[1]));
});
var BAD_RULE_FIELDS = [{ id: 'bad-games', field: 'gamesToWin', fallback: 2 }, { id: 'bad-points', field: 'pointsPerGame', fallback: 21 }, { id: 'bad-cap', field: 'deuceCap', fallback: 30 }];
function loadDash() {
  fetch(GSS_EQ('/api/public/fixtures')).then(function (r) { return r.ok ? r.json() : { fixtures: [] }; }).then(function (d) {
    B.dashFixtures = (d.fixtures || []).filter(function (f) { return f.team_a && f.team_b && (f.status === 'upcoming' || f.status === 'live'); }).slice(0, 10);
    if (B.view === 'picker') render();
  }).catch(function () {});
  fetch(GSS_EQ('/api/state')).then(function (r) { return r.ok ? r.json() : {}; }).then(function (d) {
    var mm = d.matches || {};
    B.dashLive = Object.keys(mm).filter(function (k) { return mm[k] && mm[k].state && mm[k].state.status !== 'completed'; }).map(function (k) {
      var st = mm[k].state, label = k;
      if (st.teams && st.teams.length >= 2) label = st.teams[0].name + ' v ' + st.teams[1].name;
      else if (st.sides && st.sides.length >= 2) label = st.sides[0].name + ' v ' + st.sides[1].name;
      return { key: k, sport: mm[k].sport || '', label: label };
    });
    if (B.view === 'picker') render();
  }).catch(function () {});
}

/* ---------- badminton ---------- */
function vBadSetup() {
  var ln=window.GSSLineup?GSSLineup.names('badminton'):[];B.preA=ln[0]||B.preA;B.preB=ln[1]||B.preB;
  var b65r = (window.GSS_sportRules && GSS_sportRules().badminton) || {};
  return '<div class="wrap"><h1 class="brand">BADMINTON</h1><h2>Match setup</h2>' +
    (B.err ? '<div class="err">' + esc(B.err) + '</div>' : '') +
    (window.GSSLineup?GSSLineup.view('badminton'):'') +
    '<div class="card"><label>Side A (player/pair)</label><input id="bad-A" placeholder="Side A" value="' + esc(B.preA || '') + '">' +
    '<label>Side B (player/pair)</label><input id="bad-B" placeholder="Side B" value="' + esc(B.preB || '') + '">' +
    '<label>First serve</label><select id="bad-serve"><option value="0">Side A</option><option value="1">Side B</option></select></div>' +
    '<div class="card"><label>Games to win (match format)</label><input id="bad-games" type="number" min="1" max="5" value="' + (b65r.gamesToWin || 2) + '">' +
    '<label>Points per game</label><input id="bad-points" type="number" min="1" max="30" value="' + (b65r.pointsPerGame || 21) + '">' +
    '<label>Deuce cap</label><input id="bad-cap" type="number" min="1" max="30" value="' + (b65r.deuceCap || 30) + '"></div>' +
    '<div class="card"><h3>Pre-match readiness checklist</h3>' +
    '<label style="display:flex;align-items:flex-start;gap:8px;cursor:pointer;padding:6px 0"><input type="checkbox" id="bad-ready-sides"' + (B.badReady && B.badReady.sides ? ' checked' : '') + ' style="margin-top:3px;flex:0 0 auto;width:18px;height:18px"><span>Both sides are confirmed and present at the venue</span></label>' +
    '<label style="display:flex;align-items:flex-start;gap:8px;cursor:pointer;padding:6px 0"><input type="checkbox" id="bad-ready-fixture"' + (B.badReady && B.badReady.fixture ? ' checked' : '') + ' style="margin-top:3px;flex:0 0 auto;width:18px;height:18px"><span>Fixture, sides and match settings on this screen are correct</span></label>' +
    '<label style="display:flex;align-items:flex-start;gap:8px;cursor:pointer;padding:6px 0"><input type="checkbox" id="bad-ready-venue"' + (B.badReady && B.badReady.venue ? ' checked' : '') + ' style="margin-top:3px;flex:0 0 auto;width:18px;height:18px"><span>Venue is ready and officials (umpire/referee) are in place</span></label></div>' +
    '<button class="primary big" id="bad-start">Start match</button>' +
    '<p class="note">Format locks once the match starts.</p>' +
    '<button class="ghost" data-home="1">Back</button></div>';
}

function vBadScore() {
  var m = B.bad, sc = BadmintonEngine.score(m);
  var done = m.status === 'completed';
  var serveA = m.server === 0;
  var gamesLine = m.games.map(function (g) { return g.score[0] + '-' + g.score[1]; }).join('  ');
  return '<div class="wrap"><h1 class="brand" style="font-size:18px">BADMINTON</h1>' +
    (B.err ? '<div class="err" style="position:sticky;top:0;z-index:5">' + esc(B.err) + '</div>' : '') +
    '<div class="status"><div class="s-sub" style="margin-bottom:8px">Games ' + sc.games[0] + ' - ' + sc.games[1] + (gamesLine ? ' &middot; ' + gamesLine : '') + '</div>' +
    '<div style="display:flex;justify-content:space-between;align-items:flex-start">' +
    '<div style="text-align:center;width:44%"><div class="side-name" title="' + esc(m.sides[0].name) + '">' + (serveA ? '<span class="serve-dot" title="serving"></span>' : '') + esc(m.sides[0].name) + '</div><div class="s-score">' + m.current[0] + '</div></div>' +
    '<div style="color:var(--dim);font-size:24px;line-height:2.4">:</div>' +
    '<div style="text-align:center;width:44%"><div class="side-name" title="' + esc(m.sides[1].name) + '">' + (!serveA ? '<span class="serve-dot" title="serving"></span>' : '') + esc(m.sides[1].name) + '</div><div class="s-score">' + m.current[1] + '</div></div>' +
    '</div></div>' +
    (done ? '<div class="status"><div class="s-score" style="font-size:24px">' + esc(m.sides[m.winner].name) + ' wins</div></div>' +
      '<button class="ghost" id="bad-new">New match</button>'
    : '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">' +
      '<button class="pbtn point-btn" data-badpoint="0"><span class="point-label">POINT</span><span class="point-name">' + esc(m.sides[0].name) + '</span></button>' +
      '<button class="pbtn point-btn" data-badpoint="1"><span class="point-label">POINT</span><span class="point-name">' + esc(m.sides[1].name) + '</span></button></div>' +
      '<button class="pbtn undo" style="width:100%;margin-top:10px;padding:14px" id="bad-undo">Undo last point</button>') +
    '<button class="ghost" data-home="1">Sports</button></div>';
}

/* carrom/chess results-entry drafts (review fixes): per-sport draft captured on
   EVERY add/delete/error/hold render so typed values survive re-renders; no
   cross-sport leak; drafts clear only after a result is actually queued.
   Numeric contract mirrors the inputs (type=number min=0, default step 1):
   whole numbers of 0 or more. Bounds: names 40 chars (admin player-name
   contract), round 20, board detail capped at 20 boards (entry-side bound). */
function resDraft(sport) {
  B.resDraft = B.resDraft || {};
  var d = B.resDraft[sport];
  if (!d) d = B.resDraft[sport] = { a: '', b: '', sa: '', sb: '', round: '', white: '', out: '', boards: [], ba: '', bb: '', bpa: '', bpb: '', saBad: false, sbBad: false, baBad: false, bbBad: false, bpaBad: false, bpbBad: false };
  if (!Array.isArray(d.boards)) d.boards = [];
  return d;
}
function resCapture(sport) {
  var d = resDraft(sport);
  if (el('res-a')) d.a = el('res-a').value;
  if (el('res-b')) d.b = el('res-b').value;
  if (sport === 'chess') {
    if (el('res-out')) d.out = el('res-out').value;
    if (el('res-round')) d.round = el('res-round').value;
    if (el('res-white')) d.white = el('res-white').value;
  } else {
    /* typed-invalid number text ("-", "1e") reads value==="" + validity.badInput
       and cannot be restored into a rebuilt input - latch a persistent flag so
       a later save can never silently turn it into a blank 0. The flag clears
       only on a real user edit of that field (input handlers in bind()). */
    if (el('res-sa')) { d.sa = el('res-sa').value; if (el('res-sa').validity && el('res-sa').validity.badInput) d.saBad = true; }
    if (el('res-sb')) { d.sb = el('res-sb').value; if (el('res-sb').validity && el('res-sb').validity.badInput) d.sbBad = true; }
    if (sport === 'carrom') {
      /* in-progress board line inputs survive error/delete/hold re-renders;
         cleared only when Add board actually succeeds */
      /* per-field latches: editing one field must never clear another
         field's latched invalid state (an uncleared latch blocks the save) */
      if (el('res-bd-a')) { d.ba = el('res-bd-a').value; if (el('res-bd-a').validity && el('res-bd-a').validity.badInput) d.baBad = true; }
      if (el('res-bd-b')) { d.bb = el('res-bd-b').value; if (el('res-bd-b').validity && el('res-bd-b').validity.badInput) d.bbBad = true; }
      if (el('res-bd-pa')) { d.bpa = el('res-bd-pa').value; if (el('res-bd-pa').validity && el('res-bd-pa').validity.badInput) d.bpaBad = true; }
      if (el('res-bd-pb')) { d.bpb = el('res-bd-pb').value; if (el('res-bd-pb').validity && el('res-bd-pb').validity.badInput) d.bpbBad = true; }
    }
  }
  return d;
}
/* returns null for blank (treated as 0), false for invalid, else the number.
   Strict decimal only, aligned with the worker archive contract (validScore):
   "1e3", "0x10", "5.0" and unsafe integers are invalid - never coerced, never
   silently treated as a blank 0. */
function resNum(v) {
  if (v === '' || v == null) return null;
  var t = String(v).trim();
  if (!/^\d+$/.test(t)) return false;
  var n = Number(t);
  if (!Number.isSafeInteger(n)) return false;
  return n;
}
/* inline error WITHOUT re-render: render() rebuilds type=number inputs and
   would silently drop typed-invalid text, letting a second click save it as 0.
   Keeps the DOM - and every field exactly as typed - intact. */
function resErr(msg) {
  B.err = msg;
  var app = el('app');
  if (!app) return;
  var n = app.querySelector('.err');
  if (!n) {
    n = document.createElement('div');
    n.className = 'err';
    var h2 = app.querySelector('h2');
    if (h2 && h2.parentNode) h2.parentNode.insertBefore(n, h2.nextSibling);
    else app.insertBefore(n, app.firstChild);
  }
  n.textContent = msg;
}
/* optional board-wise carrom detail (catalogue 63): recorded lines only -
   the entered totals stay the official result; no scoring rules are invented */
function resBoardsHtml(d) {
  var rows = d.boards.map(function (bd, i) {
    var hasPen = (bd.penA != null && bd.penA !== '' && bd.penA !== '0') || (bd.penB != null && bd.penB !== '' && bd.penB !== '0');
    return '<div class="prow"><span>Board ' + (i + 1) + ': ' + esc(bd.a) + ' - ' + esc(bd.b) +
      (hasPen ? ' <span class="dim">(pen ' + esc(bd.penA || '0') + '-' + esc(bd.penB || '0') + ')</span>' : '') + '</span>' +
      '<button class="pbtn x" style="padding:4px 10px;font-size:12px" data-delboard="' + i + '">x</button></div>';
  }).join('');
  return '<div style="margin-top:8px"><label>Board-wise detail (optional)</label>' +
    '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
    '<input id="res-bd-a" type="number" min="0" step="1" placeholder="A pts" style="width:82px" value="' + esc(d.ba || '') + '">' +
    '<input id="res-bd-b" type="number" min="0" step="1" placeholder="B pts" style="width:82px" value="' + esc(d.bb || '') + '">' +
    '<input id="res-bd-pa" type="number" min="0" step="1" placeholder="A pen" style="width:82px" value="' + esc(d.bpa || '') + '">' +
    '<input id="res-bd-pb" type="number" min="0" step="1" placeholder="B pen" style="width:82px" value="' + esc(d.bpb || '') + '">' +
    '<button class="ghost" id="res-bd-add" style="padding:6px 10px">Add board</button></div>' +
    (rows ? '<div class="players" style="margin-top:6px">' + rows + '</div>'
          : '<div class="dim" style="font-size:12px;margin-top:4px">Add one line per board played; the totals above stay the official result.</div>') +
    '</div>';
}

/* ---------- carrom / chess results ---------- */
function vResults(sport) {
  var d = resDraft(sport);
  var list = B.results[sport];
  var rows = list.map(function (r, i) {
    var line = sport === 'chess'
      ? esc(r.a) + ' vs ' + esc(r.b) + ' - <b>' + esc(r.outcome) + '</b>' +
        (r.round ? ' <span class="dim">Round ' + esc(r.round) + '</span>' : '') +
        (r.white === 'A' || r.white === 'B' ? ' <span class="dim">' + esc(r.white === 'A' ? r.a : r.b) + ' White</span>' : '')
      : esc(r.a) + ' ' + esc(r.scoreA) + ' - ' + esc(r.scoreB) + ' ' + esc(r.b) +
        (r.boards && r.boards.length ? ' <span class="dim">' + r.boards.length + ' boards</span>' : '');
    return '<div class="prow"><span>' + line + '</span><button class="pbtn x" style="padding:4px 10px;font-size:12px" data-delres="' + sport + ':' + i + '">x</button></div>';
  }).join('');
  return '<div class="wrap"><h1 class="brand" style="font-size:18px">' + sport.toUpperCase() + '</h1><h2>Results entry</h2>' +
    (B.err ? '<div class="err">' + esc(B.err) + '</div>' : '') +
    '<div class="card"><label>Player/pair A</label><input id="res-a" maxlength="40" value="' + esc(d.a) + '">' +
    '<label>Player/pair B</label><input id="res-b" maxlength="40" value="' + esc(d.b) + '">' +
    (sport === 'chess'
      ? '<label>Outcome</label><select id="res-out">' + ['A wins', 'B wins', 'Draw'].map(function (o) {
          return '<option' + (d.out === o ? ' selected' : '') + '>' + o + '</option>';
        }).join('') + '</select>' +
        '<label>Round (optional)</label><input id="res-round" maxlength="20" style="max-width:120px" value="' + esc(d.round) + '">' +
        '<label>White (optional)</label><select id="res-white">' + [['', '-'], ['A', 'A'], ['B', 'B']].map(function (o) {
          return '<option value="' + o[0] + '"' + (d.white === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
        }).join('') + '</select>'
      : '<label>Score A</label><input id="res-sa" type="number" min="0" step="1" value="' + esc(d.sa) + '"><label>Score B</label><input id="res-sb" type="number" min="0" step="1" value="' + esc(d.sb) + '">' +
        (sport === 'carrom' ? resBoardsHtml(d) : '')) +
    '</div><button class="primary big" id="res-add">Save result</button>' +
    '<div class="card" style="margin-top:12px"><h3>Recorded</h3><div class="players">' + (rows || '<span class="dim">no results yet</span>') + '</div></div>' +
    '<button class="ghost" data-home="1">Sports</button></div>';
}

function render() {
  var app = el('app');
  if (B.view === 'access') app.innerHTML = vAccess();
  else if (B.view === 'pending') app.innerHTML = vPending();
  else if (B.view === 'picker') { app.innerHTML = vPicker(); if (!B.dashLoaded) { B.dashLoaded = true; loadDash(); } }
  else if (B.view === 'activity') app.innerHTML = vActivity();
  else if (B.view === 'badSetup') app.innerHTML = vBadSetup();
  else if (B.view === 'badScore') app.innerHTML = vBadScore();
  else if (B.view === 'carrom') app.innerHTML = vResults('carrom');
  else if (B.view === 'chess') app.innerHTML = vResults('chess');
  else if (window.__sports2 && window.__sports2.handles(B.view)) app.innerHTML = window.__sports2.view(B.view);
  bind();
}

function bind() {
  var q = function (sel, fn) { document.querySelectorAll(sel).forEach(function (n) { n.onclick = fn; }); };
  q('[data-sport]', function (e) {
    var s = e.target.getAttribute('data-sport');
    if (s === 'cricket') { window.__scorer.boot(); return; }
    if (window.__scorer && window.__scorer.setActive) window.__scorer.setActive(false);
    if (s === 'badminton') {
      B.badFixtureId=null;B.preA='';B.preB='';
      B.bad = B.bad || load(LS_BAD);
      B.view = B.bad && B.bad.events ? 'badScore' : 'badSetup';
    } else if (window.__sports2 && window.__sports2.handlesSport(s)) {
      B.view = window.__sports2.hasMatch(s) ? 'mod2:' + s + ':score' : 'mod2:' + s + ':setup';
    } else B.view = s;
    render();
  });
  q('[data-home]', function () { if (window.__scorer && window.__scorer.setActive) window.__scorer.setActive(false); B.view = 'picker'; render(); });
  q('[data-ed-retry]', function () { if (window.GSS_editionsRetry) GSS_editionsRetry(); render(); });
  q('[data-ed-builtin]', function () { if (window.GSS_ackBuiltins) GSS_ackBuiltins(); render(); });
  q('[data-activity]', function () { ACT.loaded = false; B.view = 'activity'; render(); });
  q('[data-act-refresh]', function () { ACT.loaded = false; render(); });
  q('[data-review-go]', function (e) {
    /* items 95/96: review-card rows only NAVIGATE to the owning sport page -
       no send/discard happens from the home card */
    var go = e.target.closest('[data-review-go]').getAttribute('data-review-go');
    if (go === 'cricket') { window.__scorer.boot(); return; }
    if (window.__scorer && window.__scorer.setActive) window.__scorer.setActive(false);
    if (go.indexOf('mod2:') === 0 && window.__sports2) { B.view = go + ':score'; render(); return; }
    B.bad = B.bad || load(LS_BAD); B.view = 'badScore'; render();
  });
  q('[data-resume]', function (e) {
    var sp = e.target.closest('[data-resume]').getAttribute('data-resume');
    if (sp === 'cricket') { window.__scorer.boot(); return; }
    if (window.__scorer && window.__scorer.setActive) window.__scorer.setActive(false);
    if (sp.indexOf('mod2:') === 0 && window.__sports2) { B.view = sp + ':score'; render(); return; }
    B.bad = B.bad || load(LS_BAD); B.view = 'badScore'; render();
  });
  q('[data-fstart]', function (e) {
    var g65f = window.GSS_rulesGate ? GSS_rulesGate() : 'ok';
    if (g65f !== 'ok') { B.err = g65f === 'pending' ? 'Loading tournament settings - one moment before starting a match.' : 'Tournament settings could not be loaded - retry from the home screen, or continue with built-in defaults there.'; render(); return; }
    var fid = e.target.closest('[data-fstart]').getAttribute('data-fstart');
    var f = (B.dashFixtures || []).filter(function (x) { return x.id === fid; })[0];
    if (!f) return;
    if (f.sport === 'badminton') {
      B.preA = f.team_a_name||f.team_a||'';B.preB=f.team_b_name||f.team_b||'';B.badFixtureId=f.id;
      B.view = 'badSetup'; render(); return;
    }
    if (window.__sports2 && window.__sports2.handlesSport(f.sport)) {
      var v2 = window.__sports2.fixtureStart(f);
      if (v2) { if (window.__scorer && window.__scorer.setActive) window.__scorer.setActive(false); B.view = v2; render(); return; }
    }
    if (f.sport !== 'cricket') { if (window.__scorer && window.__scorer.setActive) window.__scorer.setActive(false); B.view = f.sport === 'carrom' ? 'carrom' : 'chess'; render(); return; }
    /* hand the pick to the scorer app: applied after its async fixture load, and
       poll-click as well in case fixtures were already cached */
    window.__pendingFixture = fid;
    window.__scorer.boot();
    var tries = 0;
    var iv = setInterval(function () {
      tries++;
      var done = window.__scorer.S.setup && window.__scorer.S.setup.fixtureId === fid;
      if (!done) { var btn = document.querySelector('[data-fixture="' + fid + '"]'); if (btn) btn.click(); }
      if (done || tries > 20) clearInterval(iv);
    }, 150);
  });
  q('[data-watch]', function (e) {
    var k = e.target.closest('[data-watch]').getAttribute('data-watch');
    location.href = '/live.html?match=' + encodeURIComponent(k);
  });
  if (el('auth-login')) el('auth-login').onclick = function () {
    if (!el('auth-u').value.trim() || !el('auth-p').value) { B.err = 'Enter your username and password.'; return render(); }
    B.emailDraft=el('auth-email')?el('auth-email').value.trim():'';
    authPost('/api/login', { username: el('auth-u').value.trim(), password: el('auth-p').value });
  };
  if (el('auth-totp-go')) el('auth-totp-go').onclick = totpVerify;
  ['bad-ready-sides', 'bad-ready-fixture', 'bad-ready-venue'].forEach(function (id) {
    var n = el(id);
    if (n) n.onchange = function () {
      B.badReady = { sides: !!(el('bad-ready-sides') && el('bad-ready-sides').checked), fixture: !!(el('bad-ready-fixture') && el('bad-ready-fixture').checked), venue: !!(el('bad-ready-venue') && el('bad-ready-venue').checked) };
    };
  });
  if(el('bad-start')&&window.GSSLineup)GSSLineup.bind('badminton',render);
  if (el('bad-start') && window.GSS_ruleFieldSync) GSS_ruleFieldSync('badminton', BAD_RULE_FIELDS);
  if (el('bad-start')) el('bad-start').onclick = function () {
    var g65 = window.GSS_rulesGate ? GSS_rulesGate() : 'ok';
    if (g65 !== 'ok') { B.preA = el('bad-A').value; B.preB = el('bad-B').value; B.err = g65 === 'pending' ? 'Loading tournament settings - one moment before starting.' : 'Tournament settings could not be loaded - go back, retry, or continue with built-in defaults.'; render(); return; }
    var a = el('bad-A').value.trim(), b = el('bad-B').value.trim();
    if (!a || !b) { B.err = 'Both sides are required.'; return render(); }
    if (!el('bad-ready-sides').checked || !el('bad-ready-fixture').checked || !el('bad-ready-venue').checked) { B.preA = el('bad-A').value; B.preB = el('bad-B').value; /* rerender must not wipe entered names */ B.err = 'Complete the pre-match readiness checklist above before starting.'; return render(); }
    var g = parseInt(el('bad-games').value, 10), p = parseInt(el('bad-points').value, 10), c = parseInt(el('bad-cap').value, 10);
    if (!(g > 0 && p > 0 && c >= p)) { B.err = 'Check the format values (cap must be >= points).'; return render(); }
    if(!window.GSSLineup){B.err='Roster picker unavailable. Reload before starting.';return render();}
    B.bad = BadmintonEngine.makeMatch({ gamesToWin: g, pointsPerGame: p, deuceCap: c }, { name: a }, { name: b }, parseInt(el('bad-serve').value, 10));
    if(window.GSSLineup){var be=GSSLineup.apply('badminton',B.bad,B.badFixtureId);if(be){B.bad=null;B.err=be;return render();}}
    if(B.badFixtureId)B.bad.fixtureId=B.badFixtureId;else if(window.GSS_EDITION&&GSS_EDITION())B.bad.editionId=GSS_EDITION();
    B.bad.readiness = { sides: true, fixture: true, venue: true, confirmedAt: Date.now() };
    if (window.GSSHOLD && GSSHOLD.active('badminton:' + badId())) { render(); return; }
    if (window.GSS_ruleStateReset) GSS_ruleStateReset('badminton');
    B.err = null; B.view = 'badScore'; B.bad.updatedAt = Date.now(); B.bad.rev = (B.bad.rev || 0) + 1; if (typeof B.bad.baseRev !== 'number') B.bad.baseRev = 0; save(LS_BAD, B.bad); pushState({ sport: 'badminton', matchId: badId(), state: B.bad }); render();
  };
  q('[data-badpoint]', function (e) {
    var bp = (e.target.closest ? e.target.closest('[data-badpoint]') : null) || e.target;
    BadmintonEngine.point(B.bad, parseInt(bp.getAttribute('data-badpoint'), 10));
    if (window.GSSHOLD && GSSHOLD.active('badminton:' + badId())) { render(); return; }
    B.bad.updatedAt = Date.now(); B.bad.rev = (B.bad.rev || 0) + 1; save(LS_BAD, B.bad); pushState({ sport: 'badminton', matchId: badId(), state: B.bad }); render();
  });
  if (window.GSSHOLD && B.bad) {
    var bKeyR = 'badminton:' + badId();
    GSSHOLD.register(bKeyR, 'Badminton: ' + (B.bad.label || bKeyR),
      function () { pushState({ sport: 'badminton', matchId: badId(), state: B.bad }); },
      function (done) {
        GSSHOLD.readState().then(function (d) {
          var st = d && d.matches && d.matches[bKeyR];
          if (!st || !st.state || typeof st.state!=='object') throw Error('Server match unavailable');
                B.bad = st.state; save(LS_BAD, B.bad);
          badSetUnsynced(false); render(); done();
        }).catch(function () { render(); done(false); });
      },
      function () { return B.view === 'badScore'; });
  }
  if (el('bad-undo')) el('bad-undo').onclick = function () { if (window.GSSHOLD && GSSHOLD.active('badminton:' + badId())) { render(); return; } BadmintonEngine.undoPoint(B.bad); B.bad.updatedAt = Date.now(); B.bad.rev = (B.bad.rev || 0) + 1; save(LS_BAD, B.bad); pushState({ sport: 'badminton', matchId: badId(), state: B.bad }); render(); };
  if (el('bad-new')) el('bad-new').onclick = function () { if (confirm('Start a new match? Current one is cleared.')) { B.bad = null; localStorage.removeItem(LS_BAD); B.view = 'badSetup'; render(); } };
  /* a real user edit of a guarded field clears its latched invalid flag */
  (function () {
    var sp = B.view === 'chess' ? 'chess' : 'carrom';
    var dd = resDraft(sp);
    if (el('res-sa')) el('res-sa').oninput = function () { dd.saBad = false; };
    if (el('res-sb')) el('res-sb').oninput = function () { dd.sbBad = false; };
    /* each field clears ONLY its own latch */
    if (el('res-bd-a')) el('res-bd-a').oninput = function () { dd.baBad = false; };
    if (el('res-bd-b')) el('res-bd-b').oninput = function () { dd.bbBad = false; };
    if (el('res-bd-pa')) el('res-bd-pa').oninput = function () { dd.bpaBad = false; };
    if (el('res-bd-pb')) el('res-bd-pb').oninput = function () { dd.bpbBad = false; };
  })();
  if (el('res-bd-add')) el('res-bd-add').onclick = function () {
    var d = resCapture('carrom'); /* capture first: other typed fields survive */
    if (d.baBad || d.bbBad || d.bpaBad || d.bpbBad) { resErr('Board points and penalties must be whole numbers of 0 or more.'); return; }
    var ba = resNum(d.ba), bb = resNum(d.bb);
    var pa = resNum(d.bpa), pb = resNum(d.bpb);
    if (ba === false || bb === false || pa === false || pb === false) { B.err = 'Board points and penalties must be whole numbers of 0 or more.'; return render(); }
    if (ba === null && bb === null && pa === null && pb === null) { B.err = 'Enter board points for at least one side.'; return render(); }
    if (d.boards.length >= 20) { B.err = 'Board detail is capped at 20 boards per result.'; return render(); }
    var bd = { a: ba === null ? '0' : String(ba), b: bb === null ? '0' : String(bb) };
    if (pa !== null) bd.penA = String(pa);
    if (pb !== null) bd.penB = String(pb);
    d.boards.push(bd); d.ba = d.bb = d.bpa = d.bpb = ''; B.err = null; render();
  };
  q('[data-delboard]', function (e) {
    var d = resCapture('carrom');
    d.boards.splice(parseInt(e.target.getAttribute('data-delboard'), 10), 1); render();
  });
  if (el('res-add')) el('res-add').onclick = function () {
    var sport = B.view;
    var d = resCapture(sport);
    var a = d.a.trim(), b = d.b.trim();
    if (!a || !b) { B.err = 'Both names are required.'; return render(); }
    if (window.GSSHOLD && GSSHOLD.active('results:' + sport)) { render(); return; }
    var entry;
    if (sport === 'chess') {
      if (['A wins', 'B wins', 'Draw'].indexOf(d.out) === -1) { B.err = 'Choose the outcome: A wins, B wins or Draw.'; return render(); }
      entry = { uid: uid(), a: a, b: b, outcome: d.out };
      var rd = d.round.trim(); if (rd) entry.round = rd;
      if (d.white === 'A' || d.white === 'B') entry.white = d.white;
    } else {
      /* latched badInput flags: typed-invalid scores error until the user
         actually edits the field - a second click can never save it as 0 */
      if (d.saBad || d.sbBad) { resErr('Scores must be whole numbers of 0 or more.'); return; }
      var sa = resNum(d.sa), sb = resNum(d.sb);
      if (sa === false || sb === false) { B.err = 'Scores must be whole numbers of 0 or more.'; return render(); }
      entry = { uid: uid(), a: a, b: b, scoreA: sa === null ? '0' : String(sa), scoreB: sb === null ? '0' : String(sb) };
      if (sport === 'carrom' && d.boards.length) entry.boards = d.boards.slice();
    }
    B.resDraft[sport] = null; /* draft clears only after the hold check passes and the entry is built */
    B.results[sport].push(entry);
    B.err = null; save(LS_RESULTS, B.results); pushState({ sport: 'results', board: sport, add: Object.assign({ sport: sport }, entry) }); render();
  };
  q('[data-delres]', function (e) {
    var parts = e.target.getAttribute('data-delres').split(':');
    if (window.GSSHOLD && GSSHOLD.active('results:' + parts[0])) { render(); return; }
    var removed = B.results[parts[0]].splice(parseInt(parts[1], 10), 1)[0];
    save(LS_RESULTS, B.results); if (removed && removed.uid) pushState({ sport: 'results', board: parts[0], remove: removed.uid }); render();
  });
  /* re-register results-board hold callbacks after a reload mid-hold */
  if (window.GSSHOLD) { ['carrom', 'chess'].forEach(function (bd) { if (GSSHOLD.active('results:' + bd)) registerResHold(bd); }); }
  if (window.__sports2) window.__sports2.bind();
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
function clearIfReset(lsKey, matchId, done) {
  if (!matchId) { if (done) done(); return; }
  var bare = matchId.replace(/^(cricket|badminton):/, '');
  fetch('/api/match-status?id=' + encodeURIComponent(matchId)).then(function (r) { return r.json(); }).then(function (d) {
    if (d && d.reset) {
      /* preserve before purge (same contract as app.js): the local copy plus any
         queued/held/hold records for this match go into the shared reset
         archive first, and if that write does not persist the purge is ABORTED
         - a server reset/delete must never silently destroy the only copy. */
      var srcFail = false;
      var rLoc = readSrcRaw(lsKey, 'object'); if (rLoc.failed) srcFail = true;
      var loc = rLoc.value || null; var locStub = rLoc.rawStub || null;
      var rQ = readSrcRaw('bc-offline-v1', 'array'); if (rQ.failed) srcFail = true;
      var qAll = rQ.value || [];
      var qFor = (qAll instanceof Array) ? qAll.filter(function (e) { return e.matchId === bare || e.matchId === matchId; }) : [];
      var qStub = rQ.rawStub || null;
      var rD = readSrcRaw('bc-dead-v1', 'array'); if (rD.failed) srcFail = true;
      var dAll = rD.value || [];
      var dFor = (dAll instanceof Array) ? dAll.filter(function (e) { return e.matchId === bare || e.matchId === matchId; }) : [];
      var dStub = rD.rawStub || null;
      /* organizer-suspension holds: cricket carries bc-ctl-hold-v1 (single
         record); every sport can carry a bc-ctl-hold-v2 record keyed by
         sport:id - both hold unscored-on-server snapshots, preserve them */
      var rH = readSrcRaw('bc-ctl-hold-v1', 'object'); if (rH.failed) srcFail = true;
      var hold = (rH.value && (rH.value.matchId === bare || rH.value.matchId === matchId)) ? rH.value : null;
      var hStub = rH.rawStub || null;
      var rH2 = readSrcRaw('bc-ctl-hold-v2', 'object'); if (rH2.failed) srcFail = true;
      var hold2 = (rH2.value && rH2.value[matchId]) ? rH2.value[matchId] : null;
      var h2Stub = rH2.rawStub || null;
      if (srcFail) { if (done) done(true); return; }
      if (loc || locStub || qFor.length || qStub || dFor.length || dStub || hold || hStub || hold2 || h2Stub) {
        var at0 = Date.now();
        var persisted = appendArchive('bc-reset-archive-v1', { uid: bare + ':' + at0 + ':' + Math.random().toString(36).slice(2, 8), matchId: bare, at: at0, reason: 'server-reset', local: loc, localStub: locStub, queue: qFor, queueStub: qStub, held: dFor, deadStub: dStub, hold: hold, holdStub: hStub, holdV2: hold2, holdV2Stub: h2Stub });
        if (!persisted) { if (done) done(true); return; }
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
          var dq = dAll.filter(function (e) { return e.matchId !== bare && e.matchId !== matchId; });
          localStorage.setItem('bc-dead-v1', JSON.stringify(dq));
        }
      } catch (e) {}
      if (hold || hStub) { try { localStorage.removeItem('bc-ctl-hold-v1'); } catch (e) {} }
      if (hold2 || h2Stub) { try { var h2b = JSON.parse(localStorage.getItem('bc-ctl-hold-v2') || '{}'); delete h2b[matchId]; localStorage.setItem('bc-ctl-hold-v2', JSON.stringify(h2b)); } catch (e) {} }
      disarmHolds(bare, matchId);
    }
    if (done) done(!!(d && d.reset));
  }).catch(function () { if (done) done(false); });
}

function gateBoot() {
  fetch('/api/me').then(function (r) { return r.json(); }).then(function (me) {
    B.me = me && me.role ? me : { role: null };
    if (B.me.role === 'legacy' || B.me.role === 'scorer' || B.me.role === 'admin') B.view = 'picker';
    else if (B.me.role === 'pending') B.view = 'pending';
    else B.view = 'access';
    render();
  }).catch(function () { render(); });
}
function checkResets() {
  if (window.__sports2) window.__sports2.checkResets();
  var cm = null, bm = null;
  try { cm = JSON.parse(localStorage.getItem('bijaycup_cricket_match_v1') || 'null'); } catch (e) {}
  try { bm = JSON.parse(localStorage.getItem(LS_BAD) || 'null'); } catch (e) {}
  clearIfReset('bijaycup_cricket_match_v1', cm && cm.id ? 'cricket:' + cm.id : null, function (cleared) { if (cleared) render(); });
  clearIfReset(LS_BAD, bm && bm.id ? 'badminton:' + bm.id : null, function (cleared) { if (cleared) render(); });
}
window.__sports = { boot: gateBoot, B: B, render: render, checkResets: checkResets };
document.addEventListener('DOMContentLoaded', checkResets);
document.addEventListener('DOMContentLoaded', gateBoot);
document.addEventListener('DOMContentLoaded', function () {
  if (window.__sports2) window.__sports2.resumeSync();
  if (window.GSSHOLD) {
    var bm = load(LS_BAD);
    if (bm && bm.id && GSSHOLD.active('badminton:' + bm.id)) {
      B.bad = B.bad || bm;
      var bKey0 = 'badminton:' + bm.id;
      GSSHOLD.register(bKey0, 'Badminton: ' + (bm.label || bKey0),
        function () { pushState({ sport: 'badminton', matchId: badId(), state: B.bad }); },
        function (done) {
          GSSHOLD.readState().then(function (d) {
            var st = d && d.matches && d.matches[bKey0];
            if (!st || !st.state || typeof st.state!=='object') throw Error('Server match unavailable');
                B.bad = st.state; save(LS_BAD, B.bad);
            badSetUnsynced(false); render(); done();
          }).catch(function () { render(); done(false); });
        },
        function () { return B.view === 'badScore'; });
    }
  }
});
document.addEventListener('DOMContentLoaded', function () {
  /* durability resume: a badminton match that never got a durable ack re-pushes after reload */
  try {
    if (localStorage.getItem('bc-bad-unsynced')) {
      var bm = load(LS_BAD);
      if (bm && bm.events) {
        B.bad = bm;
        B.err = 'No connection earlier - your scores are saved on this device and will sync when you are back online.';
        setTimeout(function () { if (B.bad) pushState({ sport: 'badminton', matchId: badId(), state: B.bad }); }, 3000);
      } else localStorage.removeItem('bc-bad-unsynced');
    }
  } catch (e) {}
});
})();
