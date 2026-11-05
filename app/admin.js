/* OUTR GSS admin panel - accounts, teams, players, squads, fixtures, match approvals, announcements, audit. */
(function () {
'use strict';
function el(id) { return document.getElementById(id); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
var S = { tab: 'dash', me: null, ov: null, dov: null, msg: null, err: null, newLink: null, resetLink: null,
  teams: null, players: null, fixtures: null, matches: null, audit: null, teamDetail: null, reason: '', articles: null, artEdit: null, artPreview: null,
  edition: null, tournaments: null };
try { S.edition = localStorage.getItem('gss-admin-edition') || null; } catch (e0) {}

function api(path, method, body) {
  if (S.edition && (path.indexOf('/api/data/') === 0 || path.indexOf('/api/public/') === 0)) {
    path += (path.indexOf('?') === -1 ? '?' : '&') + 'edition=' + encodeURIComponent(S.edition);
  }
  return fetch(path, { method: method || 'GET', headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(function (r) {
      if (r.status === 403) { var e = new Error('forbidden'); e.forbidden = true; throw e; }
      if (r.status === 409) { return r.text().then(function (t) { var e2 = new Error(t || 'conflict'); e2.conflict = true; throw e2; }); }
      /* a failed mutation must surface as a failure - never fall through to the
         success path. GET loaders keep the soft {} fallback. */
      if (!r.ok && method && method !== 'GET') {
        return r.text().then(function (t) {
          var msg = t; try { var j = JSON.parse(t); if (j && (j.error || j.message)) msg = j.error || j.message; } catch (_) {}
          var e3 = new Error(msg || ('Request failed (' + r.status + ')')); e3.http = r.status; throw e3;
        });
      }
      return r.json().catch(function () { return {}; });
    });
}
var REASON_REQUIRED = ['/api/data/polls/delete', '/api/data/match-review', '/api/data/match-correct', '/api/data/matches/delete', '/api/admin/set-role', '/api/data/fixtures/assign-scorer', '/api/data/bracket/slots', '/api/data/bracket/tiebreak'];
function post(path, body, done) {
  S.err = null; S.msg = null;
  if (REASON_REQUIRED.indexOf(path) !== -1 && !S.reason.trim()) { S.err = 'Add an audit note first - result changes and deletions require a recorded reason.'; return render(); }
  if (S.reason) body.reason = S.reason;
  api(path, 'POST', body).then(function (r) {
    if (r && r.error) { var ex = new Error(r.error); ex.http = 200; throw ex; }
    if (path === '/api/admin/mint' && r.code) S.newLink = location.origin + '/redeem?code=' + r.code;
    if (path === '/api/admin/reset' && r.code) S.resetLink = location.origin + '/reset.html?code=' + r.code;
    S.msg = (done || 'Saved.');
    return loadTab();
  }).catch(function (e) { S.err = e.forbidden ? 'Admin session required.' : ((e.conflict || e.http) && e.message ? e.message : 'Action failed - try again.'); render(); });
}
function ccNum(x) { return typeof x === 'number' && isFinite(x); }
function ccStr(x) { return typeof x === 'string'; }
function ccStrOrNull(x) { return x === null || typeof x === 'string'; }
function ccNumOrNull(x) { return x === null || ccNum(x); }
function ccCtl(x) { return x === 'paused' || x === 'locked'; }
/* item 94: full shape contract for the command-centre response - containers AND
   item fields, numbers and strings, controls enums. Anything off renders the
   unavailable state instead of a corrupt board. */
function validCC(r) {
  if (!r || !ccNum(r.generated_at)) return false;
  if (!r.edition || !ccStr(r.edition.id) || !ccStr(r.edition.name)) return false;
  if (!Array.isArray(r.notRecorded) || !r.notRecorded.every(function (x) { return ccStr(x); })) return false;
  if (!Array.isArray(r.areas) || !r.areas.every(function (a) { return a && ccStrOrNull(a.area) && ccNum(a.fixtures) && ccNum(a.upcoming) && ccNum(a.live) && ccNum(a.completed) && ccNum(a.other); })) return false;
  if (!Array.isArray(r.liveMatches) || !r.liveMatches.every(function (m) { return m && ccStr(m.fixture) && ccStr(m.sport) && ccStrOrNull(m.label) && ccStrOrNull(m.area) && ccStrOrNull(m.scorer) && ccStr(m.scoring_state) && (m.scoring === null || (m.scoring && ccStr(m.scoring.match) && ccNum(m.scoring.rev) && ccNum(m.scoring.last_activity_at) && ccNum(m.scoring.activity_age_seconds))); })) return false;
  if (!Array.isArray(r.scorers) || !r.scorers.every(function (s) { return s && ccStr(s.scorer) && ccStr(s.match) && ccNum(s.lock_since) && ccNumOrNull(s.last_activity_at) && ccNumOrNull(s.activity_age_seconds) && ccStr(s.activity_state); })) return false;
  if (!r.scorerLeasesNotShown || !ccNum(r.scorerLeasesNotShown.other_tournaments) || !ccNum(r.scorerLeasesNotShown.fixture_deleted_or_unknown) || !ccNum(r.scorerLeasesNotShown.tournament_not_recorded)) return false;
  if (!r.delays || !ccStr(r.delays.recorded_delay_events) || !Array.isArray(r.delays.unstarted) || !r.delays.unstarted.every(function (d) { return d && ccStr(d.fixture) && ccStr(d.sport) && ccStrOrNull(d.label) && ccStrOrNull(d.area) && ccNum(d.scheduled_at) && ccNum(d.minutes_past_schedule); })) return false;
  if (!Array.isArray(r.upcoming) || !r.upcoming.every(function (u) { return u && ccStr(u.fixture) && ccStr(u.sport) && ccStrOrNull(u.label) && ccStrOrNull(u.area) && ccNum(u.scheduled_at); })) return false;
  if (!r.pendingApprovals || !ccNum(r.pendingApprovals.total) || !ccNum(r.pendingApprovals.shown) || !ccNum(r.pendingApprovals.capped_at) || !Array.isArray(r.pendingApprovals.matches) || !r.pendingApprovals.matches.every(function (m) { return m && ccStr(m.id) && ccStr(m.sport) && ccStrOrNull(m.result) && ccNumOrNull(m.completed_at); })) return false;
  var c = r.controls;
  if (!c || !(c.platform === null || ccCtl(c.platform))) return false;
  if (!Array.isArray(c.matches) || !c.matches.every(function (m) { return m && ccStr(m.match) && ccCtl(m.control) && ccStrOrNull(m.label); })) return false;
  if (!Array.isArray(c.resultsBoards) || !c.resultsBoards.every(function (b) { return b && ccStr(b.board) && ccCtl(b.control); })) return false;
  if (!c.notShown || !ccNum(c.notShown.other_tournaments) || !ccNum(c.notShown.fixture_deleted_or_unknown) || !ccNum(c.notShown.unreadable_records)) return false;
  return true;
}
function loadTab() {
  var done = function () { render(); };
  if (S.tab === 'dash') return Promise.all([api('/api/admin/overview'), api('/api/data/overview'), api('/api/data/tournaments'), api('/api/admin/corrections')]).then(function (r) { S.ov = r[0]; S.dov = r[1]; S.tournaments = (r[2] || {}).tournaments || []; S.corr = (r[3] || {}).corrections || []; if (S.edition && !S.tournaments.some(function (t) { return t.id === S.edition; })) { S.edition = null; try { localStorage.removeItem('gss-admin-edition'); } catch (e0) {} } done(); });
  if (S.tab === 'accounts') return Promise.all([api('/api/admin/overview'), api('/api/me')]).then(function (r) { S.ov = r[0]; S.me = r[1]; done(); });
  if (S.tab === 'teams') return Promise.all([api('/api/public/teams'), api('/api/data/points/adjustments')]).then(function (r) { S.teams = r[0].teams; S.adj = (r[1] || {}).adjustments || []; done(); });
  if (S.tab === 'players') return api('/api/public/players').then(function (r) { S.players = r.players; done(); });
  if (S.tab === 'fixtures') return Promise.all([api('/api/public/fixtures'), api('/api/public/teams')]).then(function (r) { S.fixtures = r[0].fixtures; S.teams = r[1].teams; done(); });
  if (S.tab === 'bracket') { S.bracketSport = S.bracketSport || 'cricket'; return Promise.all([api('/api/data/bracket?sport=' + S.bracketSport), api('/api/public/fixtures'), api('/api/public/teams')]).then(function (r) { S.bracket = r[0]; S.fixtures = r[1].fixtures; S.teams = r[2].teams; S.bracketConfirm = null; S.bracketPreview = null; S.fixturePlan = null; done(); }); }
  if (S.tab === 'matches') return api('/api/data/matches').then(function (r) { S.matches = r.matches; done(); });
  if (S.tab === 'announce') return api('/api/public/bootstrap').then(function (r) { S.ann = r.announcements; done(); });
  if (S.tab === 'articles') return api('/api/data/news').then(function (r) { S.articles = r.articles || []; done(); });
  if (S.tab === 'audit') return api('/api/data/audit?limit=200').then(function (r) { S.audit = r.audit; done(); });
  if (S.tab === 'command') {
    /* strict shape check via validCC; request ownership via the shared CCGuard
       (see ccguard.js, covered by ccguard.test.js): only the latest request may
       land a board or touch loading state. */
    var reqId = CCGuard.begin(S, S.edition);
    return api('/api/data/command-centre').then(function (r) {
      CCGuard.settleSuccess(S, reqId, r, validCC); done();
    }, function () { CCGuard.settleFailure(S, reqId); done(); });
  }
  if (S.tab === 'ops') return Promise.all([api('/api/data/ops-report'),api('/api/data/incidents'),api('/api/public/fixtures'),api('/api/data/scoring-activity')]).then(function (a) {S.scoringActivity=a[3];var r=a[0];S.ops = (r && Array.isArray(r.controls) && Array.isArray(r.corrections) && Array.isArray(r.byActor) && typeof r.total === 'number') ? r : null;S.incidents=a[1];S.incidentFixtures=(a[2]||{}).fixtures||[]; done(); }, function () { S.ops = null;S.incidents=null; done(); });
  if (S.tab === 'pages') return api('/api/data/content').then(function (r) { S.pages = {}; (r.content || []).forEach(function (c) { S.pages[c.key] = c.body; }); done(); });
  if (S.tab === 'polls') return Promise.all([api('/api/data/polls'),api('/api/data/award-poll-options')]).then(function (r) { S.polls = r[0].polls || [];S.awardOptions=r[1]||{};done(); });
  if (S.tab === 'reports') {
    /* picker-load race guard: the actual handler lives in repload.js (UMD,
       shared with the deterministic deferred-response harness repload.test.js).
       A late response from an earlier load (previous edition, previous tab
       visit) never overwrites the current lists; token is monotonic per load;
       edition and tab are captured and rechecked; response shapes are strict -
       anything unexpected becomes the disclosed unavailable state. */
    return RepLoad.load(S, api, done);
  }
  done();
}
function ago(ms) {
  var min = Math.round((Date.now() - ms) / 60000);
  if (min < 60) return min + ' min ago';
  if (min < 1440) return Math.round(min / 60) + ' h ago';
  return Math.round(min / 1440) + ' d ago';
}
function fmtTime(ms) { return ms ? new Date(ms).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '-'; }

var TABS_ALL = [['dash', 'Home'], ['command', 'Command'], ['accounts', 'People'], ['teams', 'Teams'], ['players', 'Players'], ['fixtures', 'Fixtures'], ['bracket', 'Brackets'], ['matches', 'Results'], ['announce', 'Notices'], ['articles', 'News'], ['polls', 'Polls'], ['pages', 'Pages'], ['reports', 'Reports'], ['audit', 'History'], ['ops', 'Ops report']];
var TABS_MANAGER = [['fixtures', 'Fixtures'], ['matches', 'Results']];
var TABS = TABS_ALL;

function render() {
  var h = '<div class="wrap"><div class="topbar adm"><img src="logos/outr-gss-192.png" class="adm-logo" alt=""><h1>OUTR GSS <span class="dim">admin</span></h1>' +
    '<a class="dim adm-scorer" href="/">Scorer app &rsaquo;</a></div>' +
    (S.tournaments && S.tournaments.length ? '<select id="ed-switch" class="adm-ed" title="Tournament you are managing">' +
      S.tournaments.filter(function (t) { return t.status === 'active'; }).map(function (t) {
        var sel = (S.edition ? S.edition === t.id : (S.dov && S.dov.edition && S.dov.edition.id === t.id));
        return '<option value="' + esc(t.id) + '"' + (sel ? ' selected' : '') + '>' + esc(t.name) + '</option>';
      }).join('') + '</select>' : '') +
    '<div class="tabs">' + TABS.map(function (t) { return '<button class="tab' + (S.tab === t[0] ? ' sel' : '') + '" data-tab="' + t[0] + '">' + t[1] + '</button>'; }).join('') + '</div>';
  if (S.err) h += '<div class="err">' + esc(S.err) + '</div>';
  if (S.msg) h += '<div class="ok">' + esc(S.msg) + '</div>';
  if (['matches', 'players', 'teams', 'fixtures', 'bracket'].indexOf(S.tab) !== -1) {
    h += '<div class="card reason-card"><label>Why are you making this change?</label><input id="reason" placeholder="e.g. umpire confirmed the score" value="' + esc(S.reason) + '">' +
      '<p class="dim" style="margin:6px 0 0">Needed before approving, correcting or deleting results - it is written to the history log.</p></div>';
  }

  if (S.tab === 'dash' && S.dov) {
    h += '<div class="card"><h3>Community rules</h3><p>Messages are from OUTR GSS. Interrupted matches resume from the saved score; admin-only pause and resume. Registered students and teachers get one vote per account in each poll or prediction. Results and audit history have no age-based expiry. Backup copies rotate separately; permanent retention is not a guarantee against data loss.</p></div>';
    h += '<div class="card"><h3>What would you like to do?</h3><div class="quick-actions">' +
      (S.dov.counts.pendingApprovals ? '<button class="big-btn primary" data-goto="matches">Review ' + S.dov.counts.pendingApprovals + ' result' + (S.dov.counts.pendingApprovals > 1 ? 's' : '') + '</button>' : '') +
      '<button class="big-btn" data-goto="fixtures">Create a fixture</button>' +
      '<button class="big-btn" data-goto="players">Add players</button>' +
      '<button class="big-btn" data-goto="announce">Post an announcement</button>' +
      '<button class="big-btn" data-goto="accounts">Manage scorers</button>' +
      '<button class="big-btn" data-scroll="card-create-t">Create a tournament</button></div></div>';
    h += '<div class="grid2">' +
      '<div class="card"><h3>Tournament</h3><p><b>' + esc(S.dov.edition.name) + '</b> (' + esc(S.dov.edition.year) + ')</p>' +
      '<p class="dim">' + (S.dov.edition.config && S.dov.edition.config.dates && S.dov.edition.config.dates.start ? esc(S.dov.edition.config.dates.start) + (S.dov.edition.config.dates.end ? ' to ' + esc(S.dov.edition.config.dates.end) : '') : 'dates not set') +
      ' · ' + (S.dov.edition.config && S.dov.edition.config.sports && S.dov.edition.config.sports.length ? esc(S.dov.edition.config.sports.join(', ')) : 'sports not set') + '</p>' +
      '<a href="archive.html" style="font-size:13px">View archives</a></div>' +
      '<div class="card"><h3>Records</h3><p>' + S.dov.counts.teams + ' teams · ' + S.dov.counts.players + ' players · ' + S.dov.counts.fixtures + ' fixtures · ' + S.dov.counts.matches + ' completed matches</p>' +
      '<p class="' + (S.dov.counts.pendingApprovals ? 'warn' : 'dim') + '">' + S.dov.counts.pendingApprovals + ' results awaiting approval</p></div></div>';
    h += '<div class="card"><h3>Tournament settings - ' + esc(S.dov.edition.name) + '</h3>' +
      '<div class="grid2"><div><label>Start date (YYYY-MM-DD)</label><input id="ed-start" placeholder="2026-11-10" value="' + esc(S.dov.edition.config && S.dov.edition.config.dates && S.dov.edition.config.dates.start || '') + '"></div>' +
      '<div><label>End date (YYYY-MM-DD)</label><input id="ed-end" placeholder="2026-11-16" value="' + esc(S.dov.edition.config && S.dov.edition.config.dates && S.dov.edition.config.dates.end || '') + '"></div></div>' +
      '<label>Sports in this tournament</label><div id="ed-sports"></div>' +
      '<label>Sponsors (optional, one per line)</label><textarea id="ed-sponsors" rows="2">' + esc(S.dov.edition.config && S.dov.edition.config.sponsors ? S.dov.edition.config.sponsors.join('\n') : '') + '</textarea>' +
      '<div class="card"><h3>Rain rules (D/L)</h3>' +
      '<label class="checkrow"><input id="ed-dls-on" type="checkbox"' + (S.dov.edition.config && S.dov.edition.config.dls && S.dov.edition.config.dls.enabled ? ' checked' : '') + '> Enable D/L Standard Edition revised targets for rain-shortened matches</label>' +
      '<label>G50 - the average 50-over total for this level (required when enabled)</label>' +
      '<input id="ed-g50" type="number" min="1" max="500" value="' + esc(S.dov.edition.config && S.dov.edition.config.dls && S.dov.edition.config.dls.g50 != null ? String(S.dov.edition.config.dls.g50) : '') + '" placeholder="no default - set explicitly">' +
      '<p class="dim">ICC/ECB methodology (Duckworth-Lewis-Stern-Methodology.pdf, clause 1.11): G50 = 245 for ICC full-member and first-class matches; 200 recommended for associate-member, women\'s ODI and U15 international matches; other levels - the organizers decide and should seek advice. It is a tournament rule, never assumed. Scorers see the method and G50 and choose per match. Everyone sees results labelled "D/L Standard Edition" (the published-table method, not the ICC professional calculator).</p>' +
      '<label>Minimum overs for a D/L result in the chase (optional)</label>' +
      '<input id="ed-dls-min" type="number" min="1" max="50" value="' + esc(S.dov.edition.config && S.dov.edition.config.dls && S.dov.edition.config.dls.minOvers != null ? String(S.dov.edition.config.dls.minOvers) : '') + '" placeholder="blank = scorer decides with the umpire at the time">' +
      '<p class="dim">Tournament playing condition (e.g. 5 overs in T20). If rain ends the chase before this many overs, the app records no result instead of a D/L verdict. Never assumed - blank means no automatic minimum.</p></div>' +
      '<div class="card"><h3>Sport rule defaults</h3>' +
      '<p class="dim">Prefilled into the scorer setup screen for NEW matches. Scorers can still adjust a value for their match, and matches already created keep their own settings. Blank = use the built-in default.</p>' +
      '<div id="ed-sportrules"></div></div>' +
      '<div class="card"><h3>Points-table tie-breakers</h3>' +
      '<p class="dim">Total points always rank first. Choose how remaining ties break, in order. Head-to-head is not calculated, so it is not offered.</p>' +
      '<p style="margin:6px 0 2px;font-size:13px"><b>1st tie-break:</b> Net run rate <span class="dim">(always, per the tournament spec - it cannot be moved)</span></p>' +
      '<label>2nd tie-break (optional)</label><select id="ed-tb2">' +
      '<option value=""' + (((S.dov.edition.config && S.dov.edition.config.tiebreakers) || []).length < 2 ? ' selected' : '') + '>None</option>' +
      '<option value="wins"' + (((S.dov.edition.config && S.dov.edition.config.tiebreakers) || [])[1] === 'wins' ? ' selected' : '') + '>Wins</option></select></div>' +
      '<label>Reason (required - recorded in history)</label><input id="ed-reason" placeholder="e.g. dates confirmed by the sports committee">' +
      '<button class="primary" id="ed-save" style="margin-top:8px">Save settings</button></div>';
    h += '<div class="card" id="card-create-t"><h3>Create a tournament</h3><p class="dim">Adds a NEW tournament to the platform (for example a different event or sport meet). Nothing is archived or changed - every tournament keeps its own sports, teams, players, fixtures and results, and several can run at once.</p>' +
      '<div class="grid2"><div><label>Tournament name</label><input id="ed-cname" maxlength="80" placeholder="e.g. Inter-College Athletics Meet 2026"></div>' +
      '<div><label>Year</label><input id="ed-cyear" type="number" placeholder="2026"></div></div>' +
      '<div class="grid2"><div><label>Start date (YYYY-MM-DD)</label><input id="ed-cstart" placeholder="optional"></div>' +
      '<div><label>End date (YYYY-MM-DD)</label><input id="ed-cend" placeholder="optional"></div></div>' +
      '<label>Sports in this tournament</label><div id="ed-csports"></div>' +
      '<label>Sponsors (optional, one per line)</label><textarea id="ed-csponsors" rows="2"></textarea>' +
      '<label>Reason (required - recorded in history)</label><input id="ed-creason" placeholder="e.g. committee approved the new event">' +
      '<button class="primary" id="ed-creatego" style="margin-top:8px">Create tournament</button></div>';
    h += '<div class="card"><h3>Roll over to a new edition</h3>' +
      '<p class="err"><b>Read before continuing:</b> this archives "' + esc(S.dov.edition.name) + '" as read-only (kept in Archives forever, with all its teams, results and records) and starts its NEXT edition. Teams, players and fixtures are NOT carried over - import them in the new edition. Scoring settings carry over. Blocked while any match is being scored. To run a different event alongside this one instead, use Create a tournament above.</p>' +
      '<div class="grid2"><div><label>New edition name</label><input id="ed-newname" maxlength="80" placeholder="e.g. Bijay Cup 2027"></div>' +
      '<div><label>Year</label><input id="ed-newyear" type="number" placeholder="2027"></div></div>' +
      '<label>Reason (required - recorded in history)</label><input id="ed-newreason" placeholder="e.g. 2026 edition concluded, results finalized">' +
      '<button class="primary" id="ed-newgo" style="margin-top:8px">Archive current and start new edition</button></div>';
    if (S.ov) {
      var ctl = {};
      ((S.ov && S.ov.controls) || []).forEach(function (c) { ctl[c.match] = c.state; });
      var liveKeys = {};
      (S.ov.locks || []).forEach(function (l) { liveKeys[l.match] = true; });
      Object.keys(ctl).forEach(function (k) { liveKeys[k] = true; });
      /* result-entry boards are always listed so their control can be engaged
         before anything is being entered, not only while a hold is active */
      liveKeys['results:carrom'] = true;
      liveKeys['results:chess'] = true;
      var gPaused = ctl.GLOBAL === 'paused';
      h += '<div class="card"><h3>Platform-wide scoring control</h3>' +
        '<p class="dim">One switch holds ALL scoring on this platform - every tournament, every scorer and every result board is paused until you resume. Per-match and per-board controls below still apply on top.</p>' +
        '<div class="row"><span>' + (gPaused ? '<span class="warn">ALL SCORING PAUSED - EVERY TOURNAMENT</span>' : '<span class="dim">scoring running normally</span>') + '</span>' +
        '<span>' + (gPaused ? '<button class="primary" data-mctl="tournament|resume-tournament">Resume all scoring</button>' : '<button class="danger" data-mctl="tournament|pause-tournament">Pause all scoring</button>') + '</span></div></div>';
      h += '<div class="card"><h3>Matches being scored right now</h3>' + (Object.keys(liveKeys).length ? Object.keys(liveKeys).map(function (mk) {
        var lk = (S.ov.locks || []).filter(function (l) { return l.match === mk; })[0];
        var st = ctl[mk] || null;
        return '<div class="row"><span>' + esc(mk) + (lk ? ' <span class="dim">' + ago(lk.since) + '</span>' : '') +
          (st ? ' <span class="warn">' + (st === 'locked' ? 'SCORING LOCKED' : 'PAUSED') + '</span>' : '') + '</span>' +
          '<span>' + (lk ? '<button data-endlock="' + esc(mk) + '">Hand over</button> ' : '') +
          (st === 'locked' ? '<button data-mctl="' + esc(mk) + '|unlock-scoring">Unlock scoring</button> ' : '<button data-mctl="' + esc(mk) + '|lock-scoring">Lock scoring</button> ') +
          (st === 'paused' ? '<button data-mctl="' + esc(mk) + '|resume">Resume</button>' : (st === 'locked' ? '' : '<button data-mctl="' + esc(mk) + '|pause">Pause</button>')) +
          '</span></div>';
      }).join('') : '<p class="dim">none</p>') + '</div>';
      h += '<div class="card"><h3>Reports centre</h3>' +
        '<p class="dim">Preview and download tournament reports - fixtures, results, points, scorecards, leaderboards, players, summary, activity and audit - in the dedicated Reports tab. Same filters, formats and audit recording as before.</p>' +
        '<button class="primary" data-goto="reports">Open the Reports centre</button></div>';
      var corr = S.corr || [];
      var pending = corr.filter(function (c) { return c.status === 'pending'; });
      h += '<div class="card"><h3>Correction requests' + (pending.length ? ' <span class="pill">' + pending.length + ' pending</span>' : '') + '</h3>' +
        '<p class="dim">Scorers flag scoring errors here. Approving records your decision - you then apply the correction on the Results tab (More &gt; Correct score on the match).</p>' +
        (corr.length ? corr.slice(0, 10).map(function (c) {
          var line = '<div class="row"><span><b>' + esc(c.sport + ':' + c.matchId) + '</b> <span class="dim">by ' + esc(c.by || '?') + ' ' + ago(c.at) + '</span><br>' + esc(c.description) +
            (c.status !== 'pending' ? '<br><span class="dim">' + esc(c.status) + ' by ' + esc(c.resolvedBy || '?') + (c.reason ? ' - ' + esc(c.reason) : '') + '</span>' : '') + '</span></div>';
          if (c.status === 'pending') line += '<div class="row"><input id="corr-r-' + esc(c.id) + '" placeholder="Reason (required)" style="flex:1;margin-right:6px">' +
            '<button data-corr-res="' + esc(c.id) + '|approved">Approve</button> <button class="ghost" data-corr-res="' + esc(c.id) + '|rejected">Reject</button></div>';
          if (c.status === 'approved') line += '<div class="row"><button class="primary" data-corr-apply="' + esc(c.id) + '|' + esc(c.sport + ':' + c.matchId) + '">Apply correction</button></div>';
          if (c.status === 'applied') line += '<div class="row"><span class="dim">applied by ' + esc(c.appliedBy || '?') + (c.appliedAt ? ' ' + ago(c.appliedAt) : '') + '</span></div>';
          return line;
        }).join('') : '<p class="dim">No correction requests.</p>') + '</div>';
      var lat = S.ov.lat || null, errs = S.ov.errs || [];
      var counts = (S.dov && S.dov.counts) || null;
      h += '<div class="card"><h3>System health</h3>' +
        (S.ov.health?'<p class="dim">'+esc(S.ov.health.scope)+'</p>'+(S.ov.health.alerts.length?S.ov.health.alerts.map(function(a){return '<p class="warn">'+esc(a.message)+'</p>';}).join(''):'<p>No on-screen alert thresholds met in the current sample.</p>'):'<p class="err">Alert checks unavailable.</p>')+
        '<button id="backup-snapshot">Create recovery snapshot now</button><span id="backup-confirm"></span><p class="dim">Saves a backup only. Briefly holds incoming scoring writes while capturing; clients retry. Does not restore, delete, or change scores.</p>'+
        '<h4 style="margin:2px 0 4px">Connectivity</h4>' +
        '<p>Live spectator connections right now: <b>' + (S.ov.liveClients != null ? S.ov.liveClients : '?') + '</b>' +
        (S.ov.lastBackup ? ' &middot; last backup: <b>' + esc(S.ov.lastBackup.id) + '</b> (' + esc(S.ov.lastBackup.kind || 'auto') + ', ' + ago(S.ov.lastBackup.created_at) + ', ' + Math.round((S.ov.lastBackup.bytes || 0) / 1024) + ' KB)' : ' &middot; <span class="warn">no backups recorded yet</span>') + '</p>' +
        (counts ? '<h4 style="margin:8px 0 4px">Data</h4><p>' + counts.teams + ' teams &middot; ' + counts.players + ' players &middot; ' + counts.fixtures + ' fixtures &middot; ' + counts.matches + ' matches recorded' + (counts.pendingApprovals ? ' &middot; <span class="warn">' + counts.pendingApprovals + ' awaiting approval</span>' : '') + '</p>' : '') +
        (lat && lat.count ?
          '<p>Requests seen since last restart: <b>' + lat.count + '</b> · typical ' + lat.p50 + 'ms · p95 ' + lat.p95 + 'ms · slowest ' + lat.max + 'ms</p>' +
          '<p class="dim" style="font-size:12px">Rolling view - resets when the server instance restarts; requests over 1500ms are retained below. CPU and memory are not measured by this app.</p>' +
          (lat.slow && lat.slow.length ? '<p class="warn">' + lat.slow.length + ' slow request' + (lat.slow.length > 1 ? 's' : '') + ' recorded:</p>' + lat.slow.map(function (x) {
            return '<div class="row"><span>' + esc(x.method || '?') + ' /' + esc(x.route || '?') + ' - ' + esc(String(x.ms)) + 'ms <span class="dim">' + (x.at ? ago(x.at) : '') + '</span></span></div>';
          }).join('') : '<p class="dim">no slow requests (&gt;1500ms) recorded</p>')
        : '<p class="dim">no requests measured yet</p>') +
        '<h4 style="margin:12px 0 4px">Captured errors</h4>' +
        (errs.length ? errs.map(function (x) {
          return '<div class="row"><span><b>' + esc(x.key) + '</b> <span class="dim">' + esc(String(x.msg).slice(0, 140)) + '</span></span></div>';
        }).join('') : '<p class="dim">none captured</p>') + '</div>';
    }
  }

  if (S.tab === 'accounts' && S.ov) {
    h += '<div class="card"><h3>Create scorer account</h3><p class="dim">Organizers create scorer logins here and share the password with the scorer directly.</p>' +
      '<label>Username</label><input id="cu-u" placeholder="3-20 lowercase letters/numbers" autocapitalize="none">' +
      '<label>Name (optional)</label><input id="cu-d" maxlength="40" placeholder="e.g. Ravi Kumar">' +
      '<label>Password</label><input id="cu-p" type="text" autocomplete="off" placeholder="at least 8 characters">' +
      '<button class="primary" id="cu-go">Create account</button></div>';
    h += '<div class="card"><h3>Scorer accounts</h3><p class="dim">People who can enter scores.</p>' + (S.ov.users.length ? S.ov.users.map(function (u) {
      var b2 = '';
      if (u.role === 'admin') b2 = '<span class="dim">admin</span>';
      else if (!u.approved) b2 = '<button data-approve="' + esc(u.username) + '">Approve</button> <button data-revoke="' + esc(u.username) + '">Reject</button>';
      else b2 = '<button data-reset="' + esc(u.username) + '">Password reset link</button> ' +
        (u.role === 'manager' ? '<button data-setrole="scorer" data-u="' + esc(u.username) + '">Demote to scorer</button> ' : '<button data-setrole="manager" data-u="' + esc(u.username) + '">Make match manager</button> ') +
        '<button data-revoke="' + esc(u.username) + '">Revoke</button>';
      return '<div class="row"><span><b>' + esc(u.display || u.username) + '</b> <span class="dim">@' + esc(u.username) + (u.role === 'manager' ? ' · match manager' : '') + '</span></span><span>' + b2 + '</span></div>';
    }).join('') : '<p class="dim">no accounts yet</p>') + '</div>';
    h += '<div class="card"><h3>Quick scorer link</h3><p class="dim">One-click access without a password. Named accounts above are safer; use this only in a pinch.</p><button class="primary" id="mint">Mint single-use link</button>' +
      (S.ov.codes.length ? '<p class="dim">unredeemed: ' + S.ov.codes.map(function (c) { return '<span class="pill">' + esc(c) + ' <a href="#" data-revcode="' + esc(c) + '">x</a></span>'; }).join(' ') + '</p>' : '') +
      (S.newLink ? '<div style="word-break:break-all"><input readonly value="' + esc(S.newLink) + '" onclick="this.select()"></div>' : '') +
      (S.resetLink ? '<div style="word-break:break-all"><input readonly value="' + esc(S.resetLink) + '" onclick="this.select()"></div>' : '') + '</div>';
    /* item 163: opt-in admin two-factor authentication (TOTP). Setup and disable
       are deliberate account-owner actions; recovery codes are shown once. */
    h += '<div class="card"><h3>Two-factor authentication (your account)</h3>' +
      (S.me && S.me.totpEnabled
        ? '<p class="dim">Two-factor is <b>on</b> for @' + esc(S.me.username || '') + '. Sign-ins ask for an authenticator code after the password.</p>' +
          '<label>Authenticator or recovery code</label><input id="tf-code" inputmode="numeric" autocomplete="one-time-code">' +
          '<label>Reason (required - recorded in history)</label><input id="tf-reason" placeholder="e.g. replacing my phone">' +
          '<button class="ghost danger" id="tf-disable">Turn off two-factor</button>'
        : '<p class="dim">Two-factor is <b>off</b>. Turn it on to require an authenticator code at sign-in - recommended for admin accounts.</p>' +
          '<button class="primary" id="tf-setup">Set up two-factor</button>') +
      (S.totpSetup ? '<hr><p class="dim">Add this to your authenticator app (manual entry), then enter the 6-digit code it shows.</p>' +
        '<p style="word-break:break-all"><b>' + esc(S.totpSetup.secret) + '</b></p>' +
        '<p class="dim" style="word-break:break-all">' + esc(S.totpSetup.uri) + '</p>' +
        '<label>6-digit code</label><input id="tf-confirm" inputmode="numeric" autocomplete="one-time-code">' +
        '<button class="primary" id="tf-confirm-go">Confirm and turn on</button>' : '') +
      (S.totpRecovery ? '<hr><p class="dim"><b>Recovery codes - shown once.</b> Save them somewhere safe; each works once if you lose your phone.</p>' +
        '<p style="word-break:break-all;font-family:monospace">' + esc(S.totpRecovery.join('  ')) + '</p>' : '') +
      '</div>';
    h += '<div class="card"><h3>Active sessions</h3>' + (S.ov.sessions.length ? S.ov.sessions.map(function (s) {
      return '<div class="row"><span>' + esc(s.user || 'legacy link') + ' <span class="dim">' + ago(Date.now() - s.ageMin * 60000) + '</span></span><button data-kill="' + esc(s.sid) + '">End</button></div>';
    }).join('') : '<p class="dim">none</p>') + '</div>';
  }

  if (S.tab === 'teams' && S.teams) {
    h += '<div class="card"><h3>Team withdrawal</h3><p class="dim">Played results stand. Upcoming fixtures are postponed, no points or winner awarded. Reinstating does not reschedule. Preview lists every affected fixture; live matches and active scoring leases block changes.</p><select id="wd-team">'+(S.teams||[]).map(function(t){return '<option value="'+esc(t.id)+'">'+esc(t.name)+(t.withdrawn?' (withdrawn)':'')+'</option>';}).join('')+'</select><select id="wd-action"><option value="withdraw">Withdraw</option><option value="reinstate">Reinstate</option></select><button id="wd-preview">Preview status change</button><div id="wd-plan"></div></div>';
    h += '<div class="card"><h3>Points adjustment</h3><p class="dim">Manual points-table correction. A reason is required and every adjustment is recorded in the change history.</p>' +
      '<label>Team</label><select id="pa-team">' + (S.teams || []).map(function (t) { return '<option value="' + esc(t.id) + '">' + esc(t.name) + '</option>'; }).join('') + '</select>' +
      '<label>Points change (e.g. 2 or -1)</label><input id="pa-delta" type="number" step="1" placeholder="+2 or -1">' +
      '<label>Reason (required - recorded in the admin-only change history)</label><input id="pa-reason" type="text" maxlength="200" placeholder="e.g. match 12 awarded to Tigers after review">' +
      '<button class="primary" id="pa-save" style="margin-top:8px">Apply adjustment</button></div>' +
      ((S.adj || []).length ? '<div class="card"><h3>Adjustments on record</h3>' + S.adj.map(function (x) {
        return '<p class="dim" style="margin:4px 0">' + esc(x.team || x.team_id) + ': ' + (x.delta > 0 ? '+' : '') + x.delta + ' - ' + esc(x.reason) + ' (' + esc(x.actor) + ', ' + new Date(x.at).toLocaleString('en-IN') + ')</p>';
      }).join('') + '</div>' : '');

    h += '<div class="card"><h3>Add a team or change its details</h3><div class="grid2"><input id="t-name" placeholder="Team name"><input id="t-pool" placeholder="Pool (A / B)"></div>' +
      '<input id="t-logo" placeholder="Logo path (logos/x.jpg)"><button class="primary" id="t-add" style="margin-top:8px">Save team</button></div>';
    h += '<div class="card"><h3>Import teams and players from Excel</h3>' +
      '<p class="dim">Download the sample sheet, fill it in, then upload it here. You get a preview to check before anything is created. Columns: Sport, Team, Pool, Player Name, Reg No (optional), Reg No or Player ID (to confirm a row is a person already in this tournament), New Person = yes (only when a same-named row is genuinely a different person - never rename anyone), Role (optional).</p>' +
      '<button id="imp-template">Download sample sheet</button> <input type="file" id="imp-file" aria-label="Teams or players spreadsheet file" accept=".xlsx,.xls,.csv" style="margin-left:8px">' +
      '<div id="imp-preview"></div></div>';
    h += '<div class="card"><h3>Import photos and logos from ZIP</h3>' +
      '<p class="dim">A ZIP of images (png/jpeg/webp, about 190 KB max each, up to 200 files). The file name without its extension picks the row: player photos match the Reg No first, then the exact player name; team logos match the team name or short name. You get a preview before anything is saved. Files that match nobody, match more than one row, or are not valid images are listed and skipped - nothing is guessed.</p>' +
      '<select id="zip-kind" aria-label="What the images are for"><option value="photos">Player photos</option><option value="logos">Team logos</option></select> ' +
      '<input type="file" id="zip-file" aria-label="Photos or logos ZIP file" accept=".zip" style="margin-left:8px">' +
      '<div id="zip-preview"></div></div>';
    h += S.teams.map(function (t) {
      return '<div class="card"><div class="row"><span><b>' + esc(t.name) + (t.withdrawn?' (withdrawn)':'')+'</b> <span class="dim">pool ' + esc(t.pool || '-') + '</span></span>' +
        '<span><button data-squad="' + esc(t.id) + '">Squad</button> <button data-delteam="' + esc(t.id) + '">Delete</button></span></div>' +
        '<div id="squad-' + esc(t.id) + '"></div></div>';
    }).join('');
  }

  if (S.tab === 'players' && S.players) {
    h += '<div class="card"><h3>Add players (one per line)</h3><p class="dim">Format: Name, reg no, branch, role (batter/bowler/all-rounder/wicketkeeper)</p>' +
      '<textarea id="p-bulk" rows="5" placeholder="Aditya Sharma, 25110001, CSE, all-rounder"></textarea><button class="primary" id="p-add">Add players</button></div>';
    h += '<div class="card"><h3>' + S.players.length + ' players</h3>' + S.players.map(function (p) {
      return '<div class="row"><span>' + (p.photo ? '<img src="' + esc(p.photo) + '" alt="" style="width:28px;height:28px;border-radius:50%;object-fit:cover;vertical-align:middle;margin-right:6px">' : '') +
        esc(p.name) + ' <span class="dim">' + esc(p.branch || '') + (p.role ? ' · ' + esc(p.role) : '') + (p.team_id ? ' · ' + esc(p.team_id) : ' · no team') + ' · id ' + esc(p.id) + '</span></span>' +
        '<span><button data-photo="' + esc(p.id) + '">Photo</button> <button data-delplayer="' + esc(p.id) + '">x</button></span></div>';
    }).join('') + '</div>';
  }

  if (S.tab === 'bracket' && S.bracket) {
    /* items 86/87: organizer-configured qualification mappings + explicit,
       preview-confirmed generation. Nothing auto-progresses; unresolved slots
       stay TBD and unscorable. */
    var bk = S.bracket, bsp = S.bracketSport;
    var fpInput = S.fixturePlan ? S.fixturePlan.payload : {};
    var draftTeams = (S.teams || []).filter(function(t){return !t.sport || t.sport === bsp;});
    h += '<div class="card"><h3>Create fixture draft</h3><p class="dim">The app uses all tournament teams for the selected sport and their saved pools. Choose round robin, knockout, IPL playoffs or Swiss. Double elimination uses 2,4,8,16 or32teams with a lower bracket and conditional reset final, no byes. Swiss schedules one round at a time, only after all prior results are approved; 4 to 32 teams, even fields only, no byes, no rematches. Use the same unique prefix and round limit each time. Times and playing order stay blank for the admin. Knockout uses alphabetical team order unless you enter a seed order below; no automatic byes. IPL uses two pools, league matches, Qualifier 1, Eliminator, Qualifier 2 and Final. IPL pool ranking defaults to points, then net run rate; existing ranking settings are kept.</p>' +
      '<label>Swiss total rounds (1-7; default log2 field)<input id="fp-swiss-rounds" type="number" min="1" max="7" value="'+esc(fpInput.swissRounds||'')+'"></label><label>Format <select id="fp-format"><option value="round_robin"' + (fpInput.format==='round_robin'?' selected':'') + '>Round robin</option><option value="knockout"' + (fpInput.format==='knockout'?' selected':'') + '>Knockout</option><option value="double_elimination"'+(fpInput.format==='double_elimination'?' selected':'')+'>Double elimination (with reset)</option><option value="swiss"'+(fpInput.format==='swiss'?' selected':'')+'>Swiss (next round)</option><option value="ipl_playoffs"' + (fpInput.format==='ipl_playoffs'?' selected':'') + '>IPL playoffs (2 pools)</option></select></label> ' +
      '<label>Unique label prefix <input id="fp-prefix" maxlength="60" placeholder="Cricket Group A" value="' + esc(fpInput.prefix||'') + '"></label> ' +
      '<label>Pool (optional) <input id="fp-pool" maxlength="60" value="' + esc(fpInput.pool||'') + '"></label>' +
      '<details><summary>Team IDs for this sport</summary><p>' + draftTeams.map(function(t){return esc(t.name)+': <code>'+esc(t.id)+'</code>';}).join('<br>') + '</p></details>' +
      '<label>Optional team IDs / seed order (blank = all tournament teams for this sport)<textarea id="fp-teams" rows="5" style="width:100%;box-sizing:border-box">' + esc((fpInput.teamIds||[]).join('\n')) + '</textarea></label><button id="fp-preview">Preview draft</button>';
    if(S.fixturePlan){
      var fp=S.fixturePlan, fn=fp.teams||{};
      h += '<h4>' + fp.plan.fixtures.length + ' draft fixtures</h4><p class="dim">' + esc(fp.plan.note) + '</p>' +
        fp.plan.fixtures.map(function(f){return '<p>'+esc(f.label)+' - '+esc(fn[f.team_a]||'Winner pending')+' vs '+esc(fn[f.team_b]||'Winner pending')+'</p>';}).join('') +
        '<button class="primary" id="fp-create">Create exactly this preview</button>';
    }
    h += '</div>';
    var tbRow = (bk.tiebreak || []).filter(function (t) { return t.sport === bsp; })[0];
    h += '<div class="card"><h3>Bracket qualification (' + esc(bsp) + ')</h3>' +
      '<p class="dim" style="font-size:13px">Tie-break order for pool qualification, comma-separated (pts, nrr, wins, alpha). No order configured = pool ranks resolve nothing. Alpha applies only if you list it.</p>' +
      '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><label>Sport</label><select id="bk-sport">' +
      ['cricket', 'badminton', 'volleyball', 'tabletennis', 'basketball', 'kabaddi', 'khokho'].map(function (sp) { return '<option' + (sp === bsp ? ' selected' : '') + '>' + sp + '</option>'; }).join('') + '</select>' +
      '<input id="bk-rules" style="min-width:220px" placeholder="pts,nrr" value="' + esc(tbRow ? tbRow.rules.join(',') : '') + '">' +
      '<button id="bk-save-rules" class="ghost">Save tie-break order</button></div></div>';
    h += '<style>.bk-slot{border:1px solid rgba(128,128,128,.3);border-radius:10px;padding:12px;margin-bottom:10px}' +
      '.bk-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px}' +
      '.bk-grid label{display:flex;flex-direction:column;gap:4px;font-size:12px;font-weight:600;opacity:.85}' +
      '.bk-grid input,.bk-grid select{width:100%;box-sizing:border-box;min-height:38px}</style>';
    var BK_KINDS = [['pool_rank', 'Pool rank (A:1)'], ['fixture_winner', 'Fixture winner'], ['fixture_loser', 'Fixture loser'], ['reset_final_a','Reset final upper side'], ['reset_final_b','Reset final lower side'], ['manual', 'Specific team']];
    var bkField = function (lab, inner) { return '<label>' + lab + inner + '</label>'; };
    var bkKindSel = function (cur) { return '<select data-f="source_kind">' + BK_KINDS.map(function (k) { return '<option value="' + k[0] + '"' + (k[0] === cur ? ' selected' : '') + '>' + k[1] + '</option>'; }).join('') + '</select>'; };
    var bkSideSel = function (cur) { return '<select data-f="side">' + [['a', 'Team A'], ['b', 'Team B']].map(function (k) { return '<option value="' + k[0] + '"' + (k[0] === cur ? ' selected' : '') + '>' + k[1] + '</option>'; }).join('') + '</select>'; };
    h += '<div class="card"><h3>Qualification slots</h3>' +
      '<p class="dim" style="font-size:13px">One card per bracket position. The fixture label links the slot to an existing TBD fixture, and Side says which team place it feeds - each side takes exactly one slot, so a team can never shift into the wrong place. Sources: a pool rank such as A:1, a fixture label such as Semi final 1, or a team name. One source feeds exactly one slot; cycles are rejected.</p>';
    h += '<div id="bk-rows">' +
      (bk.slots || []).map(function (sl) {
        return '<div class="bk-slot" data-bkrow="' + esc(sl.id) + '"><div class="bk-grid">' +
          bkField('Stage', '<input data-f="stage" value="' + esc(sl.stage) + '">') +
          bkField('Slot', '<input data-f="slot" value="' + esc(sl.slot) + '">') +
          bkField('Fixture label', '<input data-f="fixture_label" value="' + esc(sl.fixture_label || '') + '">') +
          bkField('Side', bkSideSel(sl.side || 'a')) +
          bkField('Mapping kind', bkKindSel(sl.source_kind)) +
          bkField('Source', '<input data-f="source_ref" value="' + esc(sl.source_ref) + '">') +
          '</div></div>';
      }).join('') +
      '<div class="bk-slot" data-bkrow="new"><div class="bk-grid">' +
      bkField('Stage', '<input data-f="stage" placeholder="semi">') +
      bkField('Slot', '<input data-f="slot" placeholder="SF1-A">') +
      bkField('Fixture label', '<input data-f="fixture_label" placeholder="Semi final 1">') +
      bkField('Side', bkSideSel('a')) +
      bkField('Mapping kind', bkKindSel('pool_rank')) +
      bkField('Source', '<input data-f="source_ref" placeholder="A:1">') +
      '</div></div></div>' +
      '<button id="bk-save-slots" class="ghost" style="width:100%;padding:12px;min-height:44px">Save slots</button></div>';
    h += '<div class="card"><h3>Preview and generate</h3>' +
      '<p class="dim" style="font-size:13px">Run a preview first: it shows exactly what generation would fill, against current standings and results, without changing anything. Review the preview, then confirm. Generate unlocks only after a fresh preview, fills ONLY empty team places on upcoming TBD fixtures, and never overwrites teams already set.</p>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px"><button id="bk-preview" class="ghost" style="flex:1;min-width:160px;min-height:44px">Run preview</button><button id="bk-generate" class="ghost" style="flex:1;min-width:160px;min-height:44px"' + (S.bracketConfirm ? '' : ' disabled') + '>Generate into TBD fixtures</button></div>' +
      (S.bracketConfirm ? '' : '<p class="dim" style="font-size:12px;margin-top:4px">Generation unlocks after you run a preview.</p>');
    if (S.bracketPreview) {
      var bkTargets = S.bracketPreview.targets || {};
      h += '<table class="adm-tab" style="margin-top:8px"><thead><tr><th>Slot</th><th>Mapping</th><th>Target (reviewed)</th><th>Outcome</th></tr></thead><tbody>' +
        S.bracketPreview.slots.map(function (o) {
          var tg = o.fixture_label ? (bkTargets[o.fixture_label] || []) : [];
          var tgt = !o.fixture_label ? '<span class="dim">no fixture label</span>'
            : !tg.length ? '<span class="dim">no fixture with this label</span>'
            : tg.length > 1 ? '<b>AMBIGUOUS: ' + tg.length + ' fixtures share this label - generation refuses until renamed</b>'
            : '<span class="dim">' + esc(tg[0].id) + ' · ' + esc(tg[0].status) + '</span>';
          return '<tr><td>' + esc(o.stage + '/' + o.slot) + '</td><td>' + esc(o.mapping) + '</td><td>' + (o.fixture_label ? esc(o.fixture_label) + ' Team ' + esc((o.side || '').toUpperCase() || '?') + '<br>' : '') + tgt + '</td><td>' + (o.resolved ? '<b>' + esc(o.resolved) + '</b>' : '<span class="dim">Unresolved: ' + esc(o.unresolved || '') + '</span>') + '</td></tr>';
        }).join('') + '</tbody></table>' +
        '<p class="dim" style="font-size:12px">Generation is locked to exactly this review: mappings, sides, targets and the current results/configuration. Anything changing afterwards requires a fresh preview.</p>';
    }
    if (S.bracketOutcomes) {
      h += '<ul style="margin-top:8px">' + S.bracketOutcomes.map(function (o) {
        return '<li>' + esc(o.fixture_label || o.slot || '') + ': ' + (o.filled ? esc('filled - ' + ['team_a', 'team_b'].filter(function (k) { return o.filled[k]; }).map(function (k) { return (k === 'team_a' ? 'Team A' : 'Team B') + ': ' + o.filled[k]; }).join(', ')) : esc(o.skipped || ('unresolved - ' + (o.unresolved || '')))) + '</li>';
      }).join('') + '</ul>';
    }
    h += '</div>';
  }
  if (S.tab === 'fixtures' && S.fixtures) {
    var teamOpts = '<option value="">TBD</option>' + (S.teams || []).map(function (t) { return '<option value="' + esc(t.id) + '">' + esc(t.name) + '</option>'; }).join('');
    h += '<div class="card"><h3>Add fixture</h3>' +
      '<div class="grid2"><select id="f-sport" aria-label="Sport"><option value="cricket">Cricket</option><option value="badminton">Badminton</option><option value="carrom">Carrom</option><option value="chess">Chess</option><option value="volleyball">Volleyball</option><option value="tabletennis">Table Tennis</option><option value="basketball">Basketball</option><option value="kabaddi">Kabaddi</option><option value="khokho">Kho Kho</option></select>' +
      '<select id="f-stage" aria-label="Stage"><option value="pool">Pool</option><option value="knockout">Knockout</option><option value="practice">Practice</option></select></div>' +
      '<div class="grid2"><select id="f-a" aria-label="Team A">' + teamOpts + '</select><select id="f-b" aria-label="Team B">' + teamOpts + '</select></div>' +
      '<div class="grid2"><input id="f-label" placeholder="Label (Pool A - Match 1)"><input id="f-pool" placeholder="Pool (A / B)"></div>' +
      '<div class="grid2"><input id="f-when" type="datetime-local" aria-label="Start date and time (IST)"><input id="f-area" placeholder="Playing area"></div>' +
      '<button class="primary" id="f-add">Save fixture</button></div>' +
      '<div class="card"><h3>Import fixtures from Excel</h3>' +
      '<p class="dim">Download the sample sheet, fill it in, then upload it here. Teams must already exist (import the teams sheet first); leave a team blank for TBD. You get a preview before anything is created. Columns: Sport, Team A, Team B, Date (YYYY-MM-DD), Time (HH:MM, optional), Stage (pool/knockout/practice), Pool, Label, Fixture ID (optional - only to update an existing fixture, e.g. a reschedule; ids are shown in the fixtures list), Scorer (optional - an approved scorer username; recorded as the assigned scorer for the fixture, never restricts who can score). Dates and times are IST; leave Time blank if it is not decided yet.</p>' +
      '<button id="fix-template">Download sample sheet</button> <input type="file" id="fix-file" aria-label="Fixtures spreadsheet file" accept=".xlsx,.xls,.csv" style="margin-left:8px">' +
      '<div id="fix-preview"></div></div>';
    h += '<div class="card"><h3>' + S.fixtures.length + ' fixtures</h3>' + (S.fixtures.length ? S.fixtures.map(function (f) {
      var tn = function (id) { var t = (S.teams || []).find(function (x) { return x.id === id; }); return t ? t.name : (id || 'TBD'); };
      return '<div class="row"><span><b>' + esc(f.label || (tn(f.team_a) + ' v ' + tn(f.team_b))) + '</b> <span class="dim">' + esc(f.sport) + ' · ' + esc(f.stage) + (f.pool ? ' · pool ' + esc(f.pool) : '') + ' · ' + (f.starts_at ? fmtTime(f.starts_at) + ' IST' : (f.date_label ? esc(f.date_label) + ' · time to be announced' : 'time TBD')) + (f.venue_area ? ' · ' + esc(f.venue_area) : '') + ' · id ' + esc(f.id) + (f.scorer ? ' · scorer @' + esc(f.scorer) : ' · no scorer assigned') + '</span></span>' +
        '<span><select aria-label="Fixture status" data-fstatus="' + esc(f.id) + '" data-fsport="' + esc(f.sport) + '">' + ['upcoming', 'live', 'completed', 'postponed', 'abandoned'].map(function (st) { return '<option' + (f.status === st ? ' selected' : '') + '>' + st + '</option>'; }).join('') + '</select> <input class="mini" style="width:130px" placeholder="scorer username" aria-label="Assign scorer" data-fscorer-input="' + esc(f.id) + '" value="' + esc(f.scorer || '') + '">' +
        ' <button data-fscorer-assign="' + esc(f.id) + '">Assign</button> <button data-delfix="' + esc(f.id) + '">x</button></span></div>';
    }).join('') : '<p class="dim">none yet</p>') + '</div>';
  }

  if (S.tab === 'matches' && S.matches) {
    h += '<div class="card"><h3>Match results</h3><button id="mvp-tournament" class="ghost">Tournament MVP leaderboard</button><div id="mvp-tournament-out"></div><p class="dim">Finished matches land here by themselves. Approve a result to count it in points and stats.</p>' + (S.matches.length ? S.matches.map(function (m) {
      var moreId = 'more-' + esc(m.id);
      return '<div class="row"><span><b>' + esc(m.result || m.id) + '</b> <span class="dim">' + esc(m.match_type || '') + ' · ' + fmtTime(m.completed_at) + '</span></span>' +
        '<span>' + (m.approved ? '<span class="ok">approved</span>' : '<button class="primary" data-approve-match="' + esc(m.id) + '">Approve result</button>') +
        ' <button class="more-btn" data-more="' + moreId + '">More &#9662;</button></span></div>' +
        '<div class="row secondary-actions" id="' + moreId + '" style="display:none"><span></span><span>' +
        (m.approved ? '<button data-unapprove="' + esc(m.id) + '">Unapprove</button> ' : '') +
        '<button data-pub="' + esc(m.id) + '" data-pubv="' + (m.published ? 0 : 1) + '">' + (m.published ? 'Unpublish' : 'Publish') + '</button>' +
        ' <button data-timeline="' + esc(m.id) + '">Timeline</button>' +
        ' <button class="danger" data-delmatch="' + esc(m.id) + '">Delete</button></span></div>' +
        '<div class="row secondary-actions" id="tl-' + esc(m.id) + '" style="display:none"><span></span></div>' +
        (m.sport === 'cricket' ? '<div class="row secondary-actions" style="display:block"><span style="display:block"><label for="potm-' + esc(m.id) + '">Player of the match (display name)</label><input id="potm-' + esc(m.id) + '" data-potm-input="' + esc(m.id) + '" value="' + esc(m.potm || '') + '" placeholder="Full player name, not player ID"><small class="dim">Cricket formula recommendation below. Manual save is an explicit audited override. Leave blank and save to clear.</small></span><span style="display:block;margin-top:8px"><button data-save-potm="' + esc(m.id) + '">Save award</button> <button data-mvp-match="' + esc(m.id) + '">Calculate formula</button><div id="mvp-' + esc(m.id) + '"></div></span></div>' : '') +
        (m.sport === 'cricket' ?
        '<div class="row secondary-actions" style="border-top:1px dashed #333"><span class="dim">Correct score - one delivery, original kept in the change history. Uses the audit note above. An edit that would change the outcome is refused.' +
        (S.applyCorr && S.applyCorr.mid === m.id ? ' <b>Applying for correction request ' + esc(S.applyCorr.cid) + ' - its scorer will see it as applied.</b>' : '') + '</span><span></span></div>' +
        '<div class="row secondary-actions"><span class="grid2">' +
        '<div><label for="cs-inn-' + esc(m.id) + '">Innings number</label><input type="number" min="1" id="cs-inn-' + esc(m.id) + '" placeholder="1"></div>' +
        '<div><label for="cs-del-' + esc(m.id) + '">Delivery number in that innings</label><input type="number" min="1" id="cs-del-' + esc(m.id) + '" placeholder="1"></div></span><span class="grid2">' +
        '<div><label for="cs-runs-' + esc(m.id) + '">Runs off the bat</label><select id="cs-runs-' + esc(m.id) + '"><option value="">unchanged</option>' + ['0','1','2','3','4','5','6'].map(function (n) { return '<option>' + n + '</option>'; }).join('') + '</select></div>' +
        '<div><label for="cs-etype-' + esc(m.id) + '">Extra type</label><select id="cs-etype-' + esc(m.id) + '"><option value="">unchanged</option><option value="none">no extra</option><option value="wide">wide</option><option value="noball">no-ball</option><option value="bye">bye</option><option value="legbye">leg-bye</option><option value="penalty">penalty</option></select></div></span></div>' +
        '<div class="row secondary-actions"><span class="grid2">' +
        '<div><label for="cs-eruns-' + esc(m.id) + '">Extra runs</label><select id="cs-eruns-' + esc(m.id) + '"><option value="">unchanged</option>' + ['0','1','2','3','4','5','6'].map(function (n) { return '<option>' + n + '</option>'; }).join('') + '</select></div>' +
        '<div><label for="cs-wkt-' + esc(m.id) + '">Wicket (run out needs the dismissed batter - not supported here)</label><select id="cs-wkt-' + esc(m.id) + '"><option value="">unchanged</option><option value="none">not a wicket</option>' + ['bowled','caught','lbw','stumped','hit wicket','retired hurt','retired out'].map(function (w) { return '<option>' + w + '</option>'; }).join('') + '</select></div></span>' +
        '<span><button class="primary" data-correct="' + esc(m.id) + '">Apply correction</button></span></div>' : '');
    }).join('') : '<p class="dim">none yet - completed matches appear here automatically</p>') + '</div>';
  }

  if (S.tab === 'announce' && S.ann) {
    h += '<div class="card"><h3>Post an announcement</h3><p class="dim">Shows on the live page for everyone watching.</p><input id="a-title" placeholder="Title"><textarea id="a-body" rows="3" placeholder="Details (optional)"></textarea><button class="primary" id="a-add">Publish</button></div>';
    h += '<div class="card">' + (S.ann.length ? S.ann.map(function (a) {
      return '<div class="row"><span><b>' + esc(a.title) + '</b> <span class="dim">' + ago(a.created_at) + '</span><p>' + esc(a.body || '') + '</p></span><button data-delann="' + esc(a.id) + '">x</button></div>';
    }).join('') : '<p class="dim">none</p>') + '</div>';
  }

  if (S.tab === 'articles' && S.articles) {
    /* Campus sports news: draft -> preview -> publish. The preview renders EXACTLY the
       public card (same builder as the spectator page); publishing is only possible from
       the preview, so nothing goes live unseen. No fabricated content: organizers write
       real articles about real events. */
    function newsCardAdmin(x) {
      var when = x.published_at ? new Date(x.published_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '';
      return '<div class="live-card card" style="padding:0;overflow:hidden">' +
        (x.photo_url ? '<img src="' + esc(x.photo_url) + '" alt="" loading="lazy" style="width:100%;height:auto;max-height:420px;object-fit:contain;background:#0d1530;display:block" onerror="this.remove()">' : '') +
        '<div style="padding:14px 16px"><div style="font-weight:800;font-size:16px;line-height:1.35">' + esc(x.title) + '</div>' +
        (when ? '<div class="dim" style="margin-top:2px;font-size:12px">' + when + '</div>' : '') +
        (x.body ? '<div style="margin-top:8px;white-space:pre-wrap;line-height:1.5;font-size:14px">' + esc(x.body) + '</div>' : '') +
        '</div></div>';
    }
    var ed = S.artEdit || {};
    h += '<div class="card"><h3>' + (ed.id ? 'Edit article' : 'New article') + '</h3>' +
      '<p class="dim">Campus sports news: our teams at other colleges, tournament wins, key players, trophy photos. Drafts are private; an article goes live only after you preview and publish it. Write only what actually happened.</p>' +
      '<input id="n-title" maxlength="120" placeholder="Headline (max 120 characters)" value="' + esc(ed.title || '') + '">' +
      '<textarea id="n-body" rows="6" maxlength="5000" placeholder="The story: what happened, where, who stood out (max 5000 characters)">' + esc(ed.body || '') + '</textarea>' +
      '<input id="n-photo" placeholder="Trophy/team photo URL (https://..., optional)" value="' + esc(ed.photo_url || '') + '">' +
      '<div style="margin-top:8px"><button class="primary" id="n-save">' + (ed.id ? 'Save changes' : 'Save draft') + '</button> ' +
      '<button class="ghost" id="n-prevdraft">Preview</button>' +
      (ed.id ? ' <button class="ghost" id="n-cancel">Cancel edit</button>' : '') + '</div></div>';
    h += '<div class="card"><label>Reason for publish / unpublish / delete (required - recorded in history)</label><input id="n-reason" maxlength="200" placeholder="e.g. verified with the team captain"></div>';
    if (S.artPreview) {
      h += '<div class="card"><h3>Preview - exactly as it will appear on the public page</h3>' + newsCardAdmin(S.artPreview) +
        '<div style="margin-top:10px">' +
        (S.artPreview.id && S.artPreview.status !== 'published' ? '<button class="primary" data-npub="' + esc(S.artPreview.id) + '">Publish now</button> ' : '') +
        '<button class="ghost" id="n-closeprev">Close preview</button></div></div>';
    }
    h += '<div class="card"><h3>Articles</h3>' + (S.articles.length ? S.articles.map(function (x) {
      return '<div class="row"><span><b>' + esc(x.title) + '</b> <span class="dim">' +
        (x.status === 'published' ? 'PUBLISHED' : 'draft') + ' · ' + ago(x.created_at) + (x.published_at ? ' · live since ' + ago(x.published_at) : '') + '</span></span>' +
        '<span>' +
        (x.status !== 'published' ? '<button data-nedit="' + esc(x.id) + '">Edit</button> ' : '') +
        '<button data-nprev="' + esc(x.id) + '">Preview</button> ' +
        (x.status === 'published'
          ? '<button data-nunpub="' + esc(x.id) + '">Unpublish</button> '
          : '') +
        '<button class="danger" data-ndel="' + esc(x.id) + '">Delete</button></span></div>';
    }).join('') : '<p class="dim">No articles yet.</p>') + '</div>';
  }

  if (S.tab === 'polls' && S.polls) {
    var ao=S.awardOptions||{};
    h+='<div class="card"><h3>Fan award vote</h3><p class="dim">Organizer-selected shortlist, 2 to 6 registered players. Fan opinion only: does not assign an official award. One vote per registered student or teacher account. Close voting manually.</p><label>Vote type<select id="av-kind"><option value="potm">Player of the match</option><option value="mvp">Tournament MVP</option></select></label><label>Match (only needed for player of the match)<select id="av-match"><option value="">Choose a completed published match</option>'+(ao.matches||[]).map(function(m){return '<option value="'+esc(m.id)+'">'+esc(m.sport+' - '+(m.result||m.id))+' ['+esc(m.id)+']</option>';}).join('')+'</select></label><label>Shortlist (select 2 to 6)<select id="av-players" multiple size="6">'+(ao.players||[]).map(function(p){return '<option value="'+esc(p.id)+'">'+esc(p.name)+' ['+esc(p.id)+']</option>';}).join('')+'</select></label><p class="dim">Picker limits: latest 100 completed published matches and first 1000 tournament players. Shortlists identify registered players, not verified match appearances. Publication is immediate.</p><button class="primary" id="av-add">Publish fan vote</button></div>';

    h += '<div class="card"><h3>New poll</h3><p class="dim">Shown on the live page. Only registered students and teachers can vote, once per account in each poll - e.g. player of the match or tournament MVP.</p>' +
      '<input id="po-q" placeholder="Question, e.g. Who was player of the match?">' +
      '<textarea id="po-opts" rows="4" placeholder="One option per line (2 to 6)"></textarea>' +
      '<button class="primary" id="po-add" style="margin-top:8px">Publish poll</button></div>';
    h += '<div class="card">' + (S.polls.length ? S.polls.map(function (p) {
      var total = (p.counts || []).reduce(function (a, b) { return a + b; }, 0);
      return '<div class="row"><span>'+(p.award?'<small>Fan opinion only - official awards unchanged</small><br>':'')+'<b>' + esc(p.question) + '</b> <span class="dim">' + (p.status === 'open' ? 'open' : 'closed') + ' - ' + total + ' votes</span><p class="dim">' +
        p.options.map(function (o, i) { return esc(o) + ': ' + ((p.counts || [])[i] || 0); }).join(' &middot; ') + '</p></span>' +
        '<span><button data-pollstat="' + esc(p.id) + '" data-pollto="' + (p.status === 'open' ? 'closed' : 'open') + '">' + (p.status === 'open' ? 'Close' : 'Reopen') + '</button> ' +
        '<button class="danger" data-delpoll="' + esc(p.id) + '">Delete</button></span></div>';
    }).join('') : '<p class="dim">No polls yet.</p>') + '</div>';
  }

  if (S.tab === 'reports') {
    h+='<div class="card"><h3>Cricket recorded-state check</h3><p class="dim">Read-only derived-state comparison, selected tournament. Not a restore or complete event-history recovery. Unsupported and older records are labelled unverifiable. Other sports are uncovered.</p><label>Exact match key<input id="rebuild-key" placeholder="cricket:match-id"></label><button id="rebuild-check">Check recorded state</button><pre id="rebuild-result" style="white-space:pre-wrap;overflow-wrap:anywhere"></pre></div>';
    /* item 112: dedicated Reports centre. Pickers are data-driven and dependent
       (teams follow sport, players follow team, matches follow sport+team). A
       stored selection the current data no longer offers is KEPT and labelled,
       never silently dropped. Preview uses the additive /api/data/report-preview
       route (a read - no audit write); downloads use the unchanged
       /api/data/export route (audit-recorded). Team/player filter values are
       NAMES because the export's own semantics match names (LIKE) in most
       reports and ids only in some; sending an id would silently empty the
       name-only reports. Board sports (carrom/chess) are offered only the
       reports recorded for them - innings-based reports are disabled and
       labelled. Recorded board detail has its own report. */
    S.rep = S.rep || { type: 'results', sport: '', team: '', player: '', match: '', format: 'csv', preview: null, err: '' };
    var REP_TYPES = [['fixtures', 'Fixtures', 1], ['results', 'Results', 1], ['points', 'Points table', 0], ['scorecards', 'Innings scorecards', 0], ['boardcards', 'Carrom / chess scorecards', 1], ['batting', 'Batting leaderboard', 0], ['bowling', 'Bowling leaderboard', 0], ['players', 'Players', 1], ['summary', 'Tournament summary', 1], ['activity', 'Recorded activity', 1], ['audit', 'Audit log', 1]];
    var boardSport = (S.rep.sport === 'carrom' || S.rep.sport === 'chess');
    var repSports = ['cricket', 'badminton', 'volleyball', 'tabletennis', 'basketball', 'kabaddi', 'khokho', 'carrom', 'chess'];
    if (S.repTeams === null) { h += '<div class="card"><h3>Reports centre</h3><p class="err">Report data unavailable - the picker lists could not be loaded. Switch tab and back to retry.</p></div>'; }
    else {
    var fxById = {}; (S.repFixtures || []).forEach(function (f) { fxById[f.id] = f; });
    var repTeams2 = (S.repTeams || []).filter(function (t) { return !S.rep.sport || t.sport === S.rep.sport; });
    /* S.rep.team stores the team NAME (the report filter matches names). Resolve
       it to this edition's team IDs before narrowing - duplicate names resolve
       to several IDs and the pickers narrow to all of them, matching the
       server-side duplicate-name warning. Players carry team_id from squad
       membership (the endpoint's LEFT JOIN squad_members): a player with no
       squad row has team_id null, appears only under "All teams", and is never
       inferred into a team. Fixtures store team IDs, so matches narrow by ID. */
    var selTeamIds = [];
    if (S.rep.team) (S.repTeams || []).forEach(function (t) { if (t.name === S.rep.team) selTeamIds.push(String(t.id)); });
    var repPlayers2 = (S.repPlayers || []).filter(function (p) { return !S.rep.team || (p.team_id != null && selTeamIds.indexOf(String(p.team_id)) !== -1); });
    var repMatches2 = (S.repMatches || []).filter(function (m) {
      if (S.rep.sport && m.sport !== S.rep.sport) return false;
      if (S.rep.team) { var f = fxById[m.fixture_id]; if (!f) return false; if (selTeamIds.indexOf(String(f.team_a)) === -1 && selTeamIds.indexOf(String(f.team_b)) === -1) return false; }
      return true;
    });
    function keptMissing(list, val, keyFn, note) {
      if (!val) return '';
      for (var i = 0; i < list.length; i++) if (String(keyFn(list[i])) === String(val)) return '';
      return '<option value="' + esc(val) + '" selected>' + esc(val) + ' (' + note + ')</option>';
    }
    h += '<div class="card"><h3>Reports centre</h3>' +
      '<p class="dim">Edition: the tournament selected at the top of this page narrows every report except Recorded activity and Audit log, which are platform-wide (all editions) and say so in their titles. A filter that does not apply to the chosen report is named on the report itself, never silently dropped. Previews are reads; downloads are recorded in the audit log.</p>' +
      '<p class="dim">Downloads match team and player by name, partially and case-insensitively (long-standing report behaviour); the pickers offer exact recorded names and Preview validates them exactly first.</p>' +
      '<div class="grid2"><div><label>Report</label><select id="rep-type">' +
      REP_TYPES.map(function (t) {
        var dis = boardSport && !t[2];
        return '<option value="' + t[0] + '"' + (S.rep.type === t[0] ? ' selected' : '') + (dis ? ' disabled' : '') + '>' + t[1] + (dis ? ' - not recorded for ' + S.rep.sport : '') + '</option>';
      }).join('') + '</select></div>' +
      '<div><label>Sport</label><select id="rep-sport"><option value="">All sports</option>' +
      repSports.map(function (s) { return '<option value="' + s + '"' + (S.rep.sport === s ? ' selected' : '') + '>' + s + '</option>'; }).join('') + '</select></div></div>' +
      '<div class="grid2"><div><label>Team (optional)</label><select id="rep-team"><option value="">All teams</option>' +
      repTeams2.map(function (t) { return '<option value="' + esc(t.name) + '"' + (S.rep.team === t.name ? ' selected' : '') + '>' + esc(t.name) + (t.sport ? ' (' + esc(t.sport) + ')' : '') + '</option>'; }).join('') +
      keptMissing(repTeams2, S.rep.team, function (t) { return t.name; }, 'kept - not in the current team list') + '</select></div>' +
      '<div><label>Player (optional)</label><select id="rep-player"><option value="">All players</option>' +
      repPlayers2.map(function (p) { return '<option value="' + esc(p.name) + '"' + (S.rep.player === p.name ? ' selected' : '') + '>' + esc(p.name) + '</option>'; }).join('') +
      keptMissing(repPlayers2, S.rep.player, function (p) { return p.name; }, 'kept - not in the current player list') + '</select></div></div>' +
      '<label>Match (optional - recorded results only; a match still being scored is not listed)</label><select id="rep-match"><option value="">All matches</option>' +
      repMatches2.map(function (m) { var lab = m.id + (m.result ? ' - ' + m.result : (m.sport ? ' - ' + m.sport : '')); return '<option value="' + esc(m.id) + '"' + (S.rep.match === m.id ? ' selected' : '') + '>' + esc(lab) + '</option>'; }).join('') +
      keptMissing(repMatches2, S.rep.match, function (m) { return m.id; }, 'kept - not in the current match list') + '</select>' +
      '<label>Format (for the download)</label><select id="rep-format"><option value="csv"' + (S.rep.format === 'csv' ? ' selected' : '') + '>CSV (any spreadsheet app)</option><option value="xlsx"' + (S.rep.format === 'xlsx' ? ' selected' : '') + '>Excel (.xlsx)</option><option value="pdf"' + (S.rep.format === 'pdf' ? ' selected' : '') + '>PDF document (.pdf)</option><option value="print"' + (S.rep.format === 'print' ? ' selected' : '') + '>Printable report - save as PDF from the browser</option></select>' +
      '<div style="margin-top:8px"><button class="ghost" id="rep-preview-go">Preview</button> <button class="primary" id="rep-go">Download / open report</button></div></div>';
    h += '<div class="card"><h3>Preview</h3><div id="rep-preview">';
    if (S.rep.err) h += '<p class="err">' + esc(S.rep.err) + '</p>';
    else if (S.rep.preview) {
      var pv = S.rep.preview;
      h += '<p class="dim">' + esc(pv.title || '') + '</p>';
      if (pv.ignored && pv.ignored.length) h += '<p class="dim">Not applied (not applicable to this report): ' + esc(pv.ignored.join(', ')) + '</p>';
      if (pv.emptyNote) h += '<p class="dim">' + esc(pv.emptyNote) + '</p>';
      if (pv.warnings && pv.warnings.length) h += pv.warnings.map(function (w) { return '<p class="warn">' + esc(w) + '</p>'; }).join('');
      h += '<p class="dim">' + (pv.capped ? 'Showing ' + pv.rows.length + ' rows of the report\'s ' + pv.rowCap + '-row cap - the underlying log likely has more; the report itself (preview and download) has always been capped at ' + pv.rowCap + ' rows.' : 'Showing ' + pv.rows.length + ' of ' + pv.total + ' row' + (pv.total === 1 ? '' : 's') + (pv.truncated ? ' - preview limited to ' + pv.rows.length + ' rows; the download contains all ' + pv.total : '') + '.') + '</p>';
      if (pv.rows.length) h += '<div style="overflow-x:auto"><table class="adm-tab"><thead><tr>' + pv.columns.map(function (c) { return '<th>' + esc(c) + '</th>'; }).join('') + '</tr></thead><tbody>' +
        pv.rows.map(function (r) { return '<tr>' + r.map(function (c) { return '<td>' + esc(c) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table></div>';
    } else h += '<p class="dim">Choose a report and filters, then Preview to see the rows here before downloading.</p>';
    h += '</div></div>';
    }
  }

  if (S.tab === 'pages' && S.pages) {
    h += '<div class="card"><h3>Tournament rules</h3><p class="dim">Shown on the public points page. Write the rules as they were decided - this text is published as-is.</p>' +
      '<textarea id="pg-rulebook" rows="8" placeholder="e.g. Points: win 2, tie 1, no result 1. Tie-break: net run rate. Overs: 10 per innings...">' + esc(S.pages.rulebook || '') + '</textarea>' +
      '<button class="primary" id="pg-save-rulebook" style="margin-top:8px">Publish rules</button></div>';
    h += '<div class="card"><h3>Venue &amp; directions</h3><p class="dim">Shown on the public fixtures page. Ground name, area, how to reach, parking - anything spectators need.</p>' +
      '<textarea id="pg-venue" rows="5" placeholder="Ground name, area, landmarks, directions...">' + esc(S.pages.venue || '') + '</textarea>' +
      '<button class="primary" id="pg-save-venue" style="margin-top:8px">Publish venue info</button></div>';
    /* item 30: venue map. Coordinates default to the OUTR campus point from
       OpenStreetMap (grounded, cited); organizers may adjust to the exact ground.
       Never ship a guessed ground pin. */
    var vmap = {}; try { vmap = JSON.parse(S.pages.venue-map || '{}'); } catch (e) { vmap = {}; }
    h += '<div class="card"><h3>Venue map</h3><p class="dim">Map shown under the venue info on the public fixtures page. Defaults to the OUTR campus location from OpenStreetMap; set exact ground coordinates only if you know them.</p>' +
      '<label>Map label</label><input id="pg-vmap-label" maxlength="60" value="' + esc(vmap.label || 'OUTR campus') + '">' +
      '<label>Latitude</label><input id="pg-vmap-lat" inputmode="decimal" value="' + esc(vmap.lat != null ? String(vmap.lat) : '20.2754507') + '">' +
      '<label>Longitude</label><input id="pg-vmap-lon" inputmode="decimal" value="' + esc(vmap.lon != null ? String(vmap.lon) : '85.7766657') + '">' +
      '<label style="display:flex;align-items:flex-start;gap:8px;cursor:pointer;padding:6px 0"><input type="checkbox" id="pg-vmap-exact"' + (vmap.exact ? ' checked' : '') + ' style="margin-top:3px;flex:0 0 auto;width:18px;height:18px"><span>These are the exact playing-ground coordinates. Leave unchecked for a campus-area map - the public card then says it is not the exact ground.</span></label>' +
      '<button class="primary" id="pg-save-vmap" style="margin-top:8px">Publish venue map</button>' +
      '<button class="ghost danger" id="pg-clear-vmap" style="margin-top:8px">Remove map</button></div>';
  }

  if (S.tab === 'command' && S.ccLoading && !S.cc) {
    h += '<div class="card"><h3>Command centre</h3><p class="dim">Loading the recorded operational picture\u2026</p></div>';
  }
  if (S.tab === 'command' && !S.cc && !S.ccLoading) {
    /* explicit unavailable state, same contract as the Ops report: a failed or
       malformed command-centre response never renders as a zero/blank board */
    h += '<div class="card"><h3>Command centre</h3><p class="dim">The command centre could not be loaded. Nothing is shown rather than a partial or empty board.</p>' +
      '<button class="ghost" data-tab="command">Retry</button></div>';
  }
  if (S.tab === 'command' && S.cc) {
    /* item 94: operations command centre. Every section shows recorded data only;
       telemetry the platform does not capture is labelled unrecorded, never implied. */
    var cc = S.cc;
    var fmtT = function (t) { return t ? new Date(t).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '(not recorded)'; };
    var fmtAge = function (sec) { if (sec == null) return '(not recorded)'; if (sec < 90) return sec + 's ago'; var m = Math.round(sec / 60); if (m < 90) return m + ' min ago'; return Math.round(m / 60) + ' h ago'; };
    h += '<div class="card"><h3>Command centre</h3><p><button data-tab="ops">Record or review incidents / rain delays</button></p>' +
      '<p class="dim">Live operational picture of the selected tournament, built from recorded data. ' +
      (Array.isArray(cc.notRecorded) && cc.notRecorded.length ? 'Not recorded on this platform, so not shown: ' + esc(cc.notRecorded.join('; ')) + '.' : '') + '</p></div>';
    h+='<div class="card"><h3>Manual incidents &amp; delays</h3><p class="dim">Latest 500 platform records, then selected-tournament filter. Manual reports only, not automatic detection.</p>'+(cc.incidents&&Array.isArray(cc.incidents.records)?(cc.incidents.records.length?cc.incidents.records.map(function(r){return '<div class="row"><span><b>'+esc(r.kind)+' - '+esc(r.status)+'</b><br>'+esc(r.note)+'<br><small>'+esc(r.fixture_label||'Tournament-wide')+' · '+fmtT(r.at)+'</small></span></div>';}).join(''):'<p class="dim">No manual reports in this window.</p>'):'<p class="err">Incident records unavailable.</p>')+'</div>';
    h += '<div class="card"><h3>Playing areas</h3>' + (cc.areas.length ? cc.areas.map(function (a) {
      return '<div class="row"><span><b>' + esc(a.area || '(no playing area recorded)') + '</b> <span class="dim">' + a.live + ' live · ' + a.upcoming + ' upcoming · ' + a.completed + ' completed' + (a.other ? ' · ' + a.other + ' other' : '') + '</span></span></div>';
    }).join('') : '<p class="dim">no fixtures recorded</p>') + '</div>';
    h += '<div class="card"><h3>Live matches</h3><p class="dim">Activity age is the time since the last recorded scoring write - it is not proof that a scorer disconnected.</p>' + (cc.liveMatches.length ? cc.liveMatches.map(function (m) {
      return '<div class="row"><span><b>' + esc(m.label || m.fixture) + '</b> ' + esc(m.sport) + (m.area ? ' · ' + esc(m.area) : '') + ' <span class="dim">' +
        (m.scorer ? 'scorer @' + esc(m.scorer) : 'no scorer lease recorded') + ' · ' +
        (m.scoring ? 'rev ' + m.scoring.rev + ', last activity ' + fmtAge(m.scoring.activity_age_seconds) : esc(m.scoring_state)) + '</span></span></div>';
    }).join('') : '<p class="dim">no matches marked live</p>') + '</div>';
    h += '<div class="card"><h3>Active scorers</h3><p class="dim">Current held scoring leases for this tournament. Foreground scoring pages send a heartbeat every 60 seconds. An old or missing heartbeat is not proof of disconnection (background tabs/devices can pause). Historical fencing records are not active scorers. ' +
      (cc.scorerLeasesNotShown && (cc.scorerLeasesNotShown.other_tournaments || cc.scorerLeasesNotShown.tournament_not_recorded || cc.scorerLeasesNotShown.fixture_deleted_or_unknown) ?
        'Not shown: ' + esc(String(cc.scorerLeasesNotShown.other_tournaments)) + ' lease(s) recorded against other tournaments, ' + esc(String(cc.scorerLeasesNotShown.fixture_deleted_or_unknown)) + ' against deleted or unknown fixtures, and ' + esc(String(cc.scorerLeasesNotShown.tournament_not_recorded)) + ' recording no tournament.' : '') + '</p>' +
      (cc.scorers.length ? cc.scorers.map(function (sc) {
        return '<div class="row"><span><b>@' + esc(sc.scorer || '(unknown)') + '</b> ' + esc(sc.match) + ' <span class="dim">' + esc(sc.activity_state)+' · heartbeat '+(typeof sc.heartbeat_age_seconds==='number'?fmtAge(sc.heartbeat_age_seconds):'not recorded for current lease') + (sc.activity_age_seconds != null ? ' · ' + fmtAge(sc.activity_age_seconds) : '') + '</span></span></div>';
      }).join('') : '<p class="dim">no scorer leases recorded</p>') + '</div>';
    h += '<div class="card"><h3>Late or unstarted</h3><p class="dim">Scheduled start has passed and the match is not marked started. Scheduled lateness alone does not establish why - ' + esc(cc.delays.recorded_delay_events) + '.</p>' +
      (cc.delays.unstarted.length ? cc.delays.unstarted.map(function (d) {
        return '<div class="row"><span><b>' + esc(d.label || d.fixture) + '</b> ' + esc(d.sport) + (d.area ? ' · ' + esc(d.area) : '') + ' <span class="dim">scheduled ' + fmtT(d.scheduled_at) + ' · ' + d.minutes_past_schedule + ' min past schedule</span></span></div>';
      }).join('') : '<p class="dim">nothing past its scheduled start</p>') + '</div>';
    h += '<div class="card"><h3>Upcoming (next 24h)</h3>' + (cc.upcoming.length ? cc.upcoming.map(function (u) {
      return '<div class="row"><span><b>' + esc(u.label || u.fixture) + '</b> ' + esc(u.sport) + (u.area ? ' · ' + esc(u.area) : '') + ' <span class="dim">' + fmtT(u.scheduled_at) + '</span></span></div>';
    }).join('') : '<p class="dim">nothing scheduled in the next 24 hours</p>') + '</div>';
    h += '<div class="card"><h3>Pending result approvals</h3><p class="dim">' + esc(String(cc.pendingApprovals.total)) + ' result(s) waiting for review' + (cc.pendingApprovals.total > cc.pendingApprovals.shown ? ' - showing the latest ' + esc(String(cc.pendingApprovals.shown)) + ' (capped at ' + esc(String(cc.pendingApprovals.capped_at)) + ')' : '') + '.</p>' + (cc.pendingApprovals.matches.length ? cc.pendingApprovals.matches.map(function (m2) {
      return '<div class="row"><span><b>' + esc(m2.result || m2.id) + '</b> ' + esc(m2.sport) + ' <span class="dim">completed ' + fmtT(m2.completed_at) + '</span></span></div>';
    }).join('') : '<p class="dim">none waiting</p>') + '</div>';
    h += '<div class="card"><h3>Emergency controls in force</h3><p class="dim">Set from Results and match pages; changes are audited. Per-match controls listed here are recorded against this tournament. Platform pauses and sport results-board controls are platform-wide - they apply whichever tournament is selected.</p>' +
      (cc.controls.platform ? '<div class="row"><span><b>' + esc(cc.controls.platform) + '</b> whole platform (every tournament)</span></div>' : '') +
      (cc.controls.matches.length ? cc.controls.matches.map(function (c2) {
        return '<div class="row"><span><b>' + esc(c2.control) + '</b> ' + esc(c2.label || c2.match) + '</span></div>';
      }).join('') : '') +
      (cc.controls.resultsBoards.length ? cc.controls.resultsBoards.map(function (c3) {
        return '<div class="row"><span><b>' + esc(c3.control) + '</b> ' + esc(c3.board) + ' results entry board (platform-wide)</span></div>';
      }).join('') : '') +
      (!cc.controls.platform && !cc.controls.matches.length && !cc.controls.resultsBoards.length ? '<p class="dim">none in force</p>' : '') +
      ((cc.controls.notShown.other_tournaments || cc.controls.notShown.fixture_deleted_or_unknown || cc.controls.notShown.unreadable_records) ?
        '<p class="dim">Not shown: ' + esc(String(cc.controls.notShown.other_tournaments)) + ' recorded against other tournaments, ' + esc(String(cc.controls.notShown.fixture_deleted_or_unknown)) + ' against deleted or unknown matches, ' + esc(String(cc.controls.notShown.unreadable_records)) + ' unreadable record(s).</p>' : '') + '</div>';
  }

  if (S.tab === 'ops' && !S.ops) {
    /* explicit unavailable state: a failed or malformed ops-report response must
       never render as a zero/blank report or crash on a missing array */
    h += '<div class="card"><h3>Operational report</h3><p class="dim">The operational report could not be loaded. Nothing is shown rather than a partial or empty report.</p>' +
      '<button class="ghost" data-tab="ops">Retry</button></div>';
  }
  if (S.tab === 'ops' && S.ops) {
    var incidentData=S.incidents;
    h+='<div class="card"><h3>Incidents &amp; delays</h3><p class="dim">Private to admins. Selected tournament only. Manual reports, not automatic detection. Recording or resolving a report does not pause scoring, change scores or overs, resume a match, or notify spectators. Use Command controls separately if needed.</p>';
    h+='<label>Type<select id="in-kind"><option value="rain-delay">Rain delay</option><option value="match-delay">Match delay</option><option value="incident">Incident</option></select></label><label>Fixture (optional)<select id="in-fixture"><option value="">Tournament-wide / no fixture</option>'+(S.incidentFixtures||[]).map(function(f){return '<option value="'+esc(f.id)+'">'+esc(f.label||f.sport)+' ['+esc(f.id)+']</option>';}).join('')+'</select></label><label>Note<textarea id="in-note" maxlength="1000" placeholder="What happened? (5 to 1000 characters)"></textarea></label><button id="in-add" class="primary">Record report</button></div>';
    h+='<div class="card"><h3>Recorded incidents &amp; delays</h3>';
    if(!incidentData||!Array.isArray(incidentData.incidents))h+='<p class="err">Reports unavailable. Retry this tab.</p>';
    else {h+='<p class="dim">'+esc(incidentData.scope)+' Unreadable platform records excluded: '+esc(incidentData.unreadable)+'. Dates are recording times, not reconstructed event times.</p>';h+=incidentData.incidents.length?incidentData.incidents.map(function(r){return '<div class="row"><span><b>'+esc(r.kind)+' - '+esc(r.status)+'</b><br>'+esc(r.note)+'<br><small>'+esc(r.fixture_label||'Tournament-wide')+' · '+esc(r.actor)+' · '+ago(r.at)+'</small></span>'+(r.status==='open'?'<button data-incident-resolve="'+esc(r.id)+'">Mark resolved</button>':'')+'</div>';}).join(''):'<p class="dim">No manual reports recorded for this tournament in this window.</p>';}
    h+='</div>';

    h+='<div class="card"><h3>Observed scoring sessions</h3>';
    if(!S.scoringActivity||!Array.isArray(S.scoringActivity.sessions))h+='<p class="err">Scoring activity unavailable.</p>';
    else{h+='<p class="dim">'+esc(S.scoringActivity.scope)+'</p>';h+=S.scoringActivity.sessions.length?S.scoringActivity.sessions.map(function(r){return '<div class="row"><span><b>'+esc(r.actor)+'</b> '+esc(r.match_key)+'<br><small>'+esc(new Date(r.first_at).toLocaleString('en-IN'))+' to '+esc(new Date(r.last_at).toLocaleString('en-IN'))+' · '+esc(r.accepted_updates)+' accepted snapshot(s)</small></span></div>';}).join(''):'<p class="dim">No scoring intervals recorded for this tournament.</p>';}
    h+='</div>';
    /* item 132 (option A): operational report from the change history only. */
    var caps = S.ops.caps || { sections: 100, operators: 50 };
    h += '<div class="card"><h3>Operational report</h3>' +
      '<p class="dim"><b>Platform-wide: the tournament selector does not filter this view</b> (same scope as the History tab).</p>' +
      '<p class="dim">Recorded administrative actions, pauses/locks and corrections from the change history. ' +
      'Not included here: per-ball scoring activity, time worked, automatic rain/delay detection, and per-ball telemetry. Observed scoring intervals and manual incident reports are separate selected-tournament sections above.</p>' +
      '<p class="dim">' + esc(String(S.ops.total)) + ' history rows in total across the platform. Each section below shows its latest ' + esc(String(caps.sections)) + ' rows; operators are the top ' + esc(String(caps.operators)) + ' by action count. This is not the complete history.</p></div>';
    h += '<div class="card"><h3>Pauses &amp; locks</h3><p class="dim">Organizer scoring pauses and locks, with the recorded reason. Latest ' + esc(String(caps.sections)) + '.</p>' + (S.ops.controls.length ? S.ops.controls.map(function (c) {
      var cTo = c.next_unreadable ? '(unreadable record)' : (c.next_control || 'resumed');
      var cFrom = c.prev_unreadable ? ' \u00b7 was (unreadable)' : (c.prev_control ? ' \u00b7 was ' + esc(c.prev_control) : '');
      return '<div class="row"><span><b>' + esc(cTo) + '</b> ' + esc(c.entity === 'tournament' ? 'whole tournament' : (c.entity_id || '')) +
        ' <span class="dim">by ' + esc(c.actor) + ' \u00b7 ' + ago(c.at) + (c.reason ? ' \u00b7 "' + esc(c.reason) + '"' : '') + cFrom + '</span></span></div>';
    }).join('') : '<p class="dim">none recorded</p>') + '</div>';
    h += '<div class="card"><h3>Corrections &amp; adjustments</h3><p class="dim">Score corrections, result reviews, overrides and points adjustments. Latest ' + esc(String(caps.sections)) + '.</p>' + (S.ops.corrections.length ? S.ops.corrections.map(function (c) {
      return '<div class="row"><span><b>' + esc(c.action) + '</b> ' + esc(c.entity_id || '') + ' <span class="dim">by ' + esc(c.actor) + ' \u00b7 ' + ago(c.at) + (c.reason ? ' \u00b7 "' + esc(c.reason) + '"' : '') + '</span></span></div>';
    }).join('') : '<p class="dim">none recorded</p>') + '</div>';
    h += '<div class="card"><h3>Actions by operator</h3><p class="dim">Administrative actions recorded per operator, top ' + esc(String(caps.operators)) + ' by count. This is not per-ball scoring activity.</p>' + (S.ops.byActor.length ? S.ops.byActor.map(function (u) {
      return '<div class="row"><span><b>' + esc(u.actor) + '</b> <span class="dim">' + esc(String(u.actions)) + ' action' + (u.actions === 1 ? '' : 's') + ' \u00b7 last ' + ago(u.last_at) + '</span></span></div>';
    }).join('') : '<p class="dim">none recorded</p>') + '</div>';
  }

  if (S.tab === 'audit' && S.audit) {
    h += '<div class="card"><h3>Change history</h3><p class="dim">Every approval, correction and deletion, with who did it and why.</p>' + (S.audit.length ? S.audit.map(function (a) {
      return '<div class="row"><span><b>' + esc(a.action) + '</b> ' + esc(a.entity || '') + ' ' + esc(a.entity_id || '') + ' <span class="dim">by ' + esc(a.actor) + ' · ' + ago(a.at) + (a.reason ? ' · "' + esc(a.reason) + '"' : '') + '</span></span></div>';
    }).join('') : '<p class="dim">empty</p>') + '</div>';
  }

  h += '</div>';
  el('app').innerHTML = h;
  /* item 157: programmatic label association. Markup pattern here is
     '<label>Text</label><input id=...>' - visible but not machine-linked.
     Link each unwrapped, un-for'd label to the field right after it. */
  document.querySelectorAll('#app label').forEach(function (lb) {
    if (lb.getAttribute('for') || lb.querySelector('input,select,textarea')) return;
    var nx = lb.nextElementSibling;
    if (nx && /^(INPUT|SELECT|TEXTAREA)$/.test(nx.tagName) && nx.id) lb.setAttribute('for', nx.id);
  });
  bind();
}

function bind() {
  if(el('rebuild-check'))el('rebuild-check').onclick=function(){var out=el('rebuild-result'),btn=el('rebuild-check'),edition=S.edition,key=el('rebuild-key').value.trim();if(!key){out.textContent='Enter an exact match key.';return;}out.textContent='Checking...';btn.disabled=true;fetch('/api/data/rebuild-check?match='+encodeURIComponent(key)+(edition?'&edition='+encodeURIComponent(edition):'')).then(function(r){if(!r.ok)throw Error('Check unavailable ('+r.status+'). No score changed.');return r.json();}).then(function(r){if(out!==el('rebuild-result')||edition!==S.edition)return;if(!r||!r.verdict)throw Error('Invalid check response. No score changed.');out.textContent=JSON.stringify(r,null,2);}).catch(function(e){if(out===el('rebuild-result')&&edition===S.edition)out.textContent=e.message||'Check unavailable. No score changed.';}).then(function(){btn.disabled=false;});};
  if(el('backup-snapshot'))el('backup-snapshot').onclick=function(){el('backup-confirm').innerHTML='<p>Confirm a new recovery snapshot. No restore or score change.</p><button id="backup-do">Confirm create snapshot</button>';el('backup-do').onclick=function(){el('backup-do').disabled=true;post('/api/admin/snapshot-now',{kind:'manual'},'Recovery snapshot saved.');};};
  if(el('wd-preview'))el('wd-preview').onclick=function(){var selection={team_id:el('wd-team').value,action:el('wd-action').value};api('/api/data/teams/withdraw-preview','POST',selection).then(function(r){el('wd-plan').textContent=r.plan.policy+' Affected fixtures: '+r.plan.fixtures.map(function(f){return (f.label||'Fixture')+' ['+f.id+']';}).join(', ');var btn=document.createElement('button');btn.textContent='Confirm '+selection.action+' '+r.plan.team.name;el('wd-plan').appendChild(btn);btn.onclick=function(){var reason=prompt('Recorded reason (at least 5 characters)');if(reason==null)return;post('/api/data/teams/withdraw',Object.assign({},selection,{confirm:r.confirm,reason:reason}),'Team status saved. Played results unchanged.');};}).catch(function(e){S.err=e.message||'Preview failed';render();});};

  var q = function (sel, fn) { Array.prototype.forEach.call(document.querySelectorAll(sel), fn); };
  if (el('tf-setup')) el('tf-setup').onclick = function () {
    api('/api/totp/setup', 'POST', { reason: 'admin 2FA setup' }).then(function (r) {
      if (r && r.secret) { S.totpSetup = r; S.totpRecovery = null; } else S.err = 'Setup failed - try again.';
      render();
    }).catch(function () { S.err = 'Setup failed - try again.'; render(); });
  };
  if (el('tf-confirm-go')) el('tf-confirm-go').onclick = function () {
    var code = el('tf-confirm').value.trim();
    api('/api/totp/confirm', 'POST', { code: code, reason: 'admin 2FA enable' }).then(function (r) {
      if (r && r.ok) { S.totpRecovery = r.recovery; S.totpSetup = null; S.msg = 'Two-factor is on. Save the recovery codes below.'; loadTab(); }
      else { S.err = 'Invalid code - check your authenticator and try again.'; render(); }
    }).catch(function () { S.err = 'Invalid code - check your authenticator and try again.'; render(); });
  };
  if (el('tf-disable')) el('tf-disable').onclick = function () {
    if (!confirm('Turn off two-factor authentication for your account?')) return;
    var code = el('tf-code').value.trim(), reason = el('tf-reason').value.trim();
    if (!reason) { S.err = 'Add an audit note first - a reason is required.'; return render(); }
    api('/api/totp/disable', 'POST', { code: code, reason: reason }).then(function (r) {
      if (r && r.ok) { S.msg = 'Two-factor is off.'; S.totpSetup = null; S.totpRecovery = null; loadTab(); }
      else { S.err = 'A current authenticator or recovery code is required.'; render(); }
    }).catch(function () { S.err = 'A current authenticator or recovery code is required.'; render(); });
  };
  q('[data-tab]', function (b2) { b2.onclick = function () { S.tab = b2.getAttribute('data-tab'); S.err = S.msg = null; S.repGen = (S.repGen || 0) + 1; loadTab(); }; });
  q('#bk-sport', function (n) { n.onchange = function () { S.bracketSport = n.value; loadTab(); }; });
  q('#bk-save-rules', function (n) { n.onclick = function () {
    var rules = el('bk-rules').value.split(',').map(function (x) { return x.trim(); }).filter(Boolean);
    post('/api/data/bracket/tiebreak', { sport: S.bracketSport, rules: rules }, 'Tie-break order saved.');
  }; });
  q('#bk-save-slots', function (n) { n.onclick = function () {
    /* collect every slot row (existing + the new row) and upsert them together */
    var rows = [];
    document.querySelectorAll('[data-bkrow]').forEach(function (tr) {
      var g = function (f) { var inp = tr.querySelector('[data-f="' + f + '"]'); return inp ? inp.value.trim() : ''; };
      var slotName = g('slot');
      if (!slotName) return;   /* empty new row = nothing to add */
      rows.push({ id: tr.getAttribute('data-bkrow') === 'new' ? undefined : tr.getAttribute('data-bkrow'),
        stage: g('stage'), slot: slotName, side: g('side'), fixture_label: g('fixture_label') || null, source_kind: g('source_kind'), source_ref: g('source_ref') });
    });
    if (!rows.length) { S.err = 'Nothing to save.'; return render(); }
    post('/api/data/bracket/slots', { sport: S.bracketSport, slots: rows }, 'Qualification slots saved.');
  }; });
  q('#fp-preview', function(n){n.onclick=function(){
    var payload={swissRounds:el('fp-swiss-rounds').value?Number(el('fp-swiss-rounds').value):undefined,sport:S.bracketSport,format:el('fp-format').value,prefix:el('fp-prefix').value.trim(),pool:el('fp-pool').value.trim(),teamIds:el('fp-teams').value.split(/\n/).map(function(x){return x.trim();}).filter(Boolean)};
    if(!payload.teamIds.length)delete payload.teamIds;
    S.fixturePlan=null;S.err=S.msg=null;
    api('/api/data/fixtures/plan','POST',payload).then(function(r){if(r&&r.ok){r.payload=payload;S.fixturePlan=r;}render();}).catch(function(e){S.err=e.message||'Preview failed';render();});
  };});
  q('#fp-create', function(n){n.onclick=function(){
    if(!S.fixturePlan)return;
    if(!S.reason.trim()){S.err='Add an audit note first.';return render();}
    /* The explicit Create exactly this preview button is the confirmation. */
    var payload=Object.assign({},S.fixturePlan.payload,{confirm:S.fixturePlan.confirm,reason:S.reason});
    api('/api/data/fixtures/create-plan','POST',payload).then(function(r){if(r&&r.ok){S.msg=r.created.length+' fixtures created.';S.fixturePlan=null;loadTab();}}).catch(function(e){S.err=e.message||'Create failed; preview again';S.fixturePlan=null;render();});
  };});
  q('#bk-preview', function (n) { n.onclick = function () {
    S.err = S.msg = null;
    api('/api/data/bracket/preview', 'POST', { sport: S.bracketSport }).then(function (r) {
      if (r && r.slots) { S.bracketPreview = r; S.bracketConfirm = r.confirm; S.bracketOutcomes = null; S.msg = 'Preview complete - generation will fill exactly what you see resolved here.'; }
      render();
    }).catch(function () { S.err = 'Preview failed - try again.'; render(); });
  }; });
  q('#bk-generate', function (n) { n.onclick = function () {
    if (!S.bracketConfirm || !confirm('Fill the resolved teams into their upcoming TBD fixtures now? Unresolved slots stay TBD. This never overwrites set teams.')) return;
    if (!S.reason.trim()) { S.err = 'Add an audit note first - generation requires a recorded reason.'; return render(); }
    S.err = S.msg = null;
    api('/api/data/bracket/generate', 'POST', { sport: S.bracketSport, confirm: S.bracketConfirm, reason: S.reason }).then(function (r) {
      if (r && r.ok) { S.bracketOutcomes = r.outcomes; S.bracketConfirm = null; S.msg = 'Generation complete - see outcomes below.'; }
      render();
    }).catch(function (e) { S.err = e.conflict ? e.message : 'Generation failed - preview again.'; S.bracketConfirm = null; render(); });
  }; });
  /* keep S.reason live so bracket saves see what was typed (the shared card
     binds it on other tabs already; harmless to double-bind) */
  q('#reason', function (n) { n.oninput = function () { S.reason = n.value; }; });
  q('[data-goto]', function (b2) { b2.onclick = function () { S.tab = b2.getAttribute('data-goto'); S.err = S.msg = null; S.repGen = (S.repGen || 0) + 1; loadTab(); window.scrollTo(0, 0); }; });
  q('[data-scroll]', function (b3) { b3.onclick = function () { var el = document.getElementById(b3.getAttribute('data-scroll')); if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); var f = el.querySelector('input'); if (f) setTimeout(function () { f.focus(); }, 350); } }; });
  if (el('reason')) el('reason').onchange = function () { S.reason = el('reason').value; };
  if (el('cu-go')) el('cu-go').onclick = function () {
    post('/api/admin/create-user', { username: el('cu-u').value.trim(), display: el('cu-d').value.trim(), password: el('cu-p').value }, 'Account created.');
  };
  q('[data-approve]', function (b2) { if (!b2.hasAttribute('data-approve-match')) b2.onclick = function () { post('/api/admin/approve', { username: b2.getAttribute('data-approve') }, 'Approved.'); }; });
  q('[data-revoke]', function (b2) { b2.onclick = function () { if (confirm('Revoke this account and end its sessions?')) post('/api/admin/revoke-user', { username: b2.getAttribute('data-revoke') }, 'Revoked.'); }; });
  q('[data-reset]', function (b2) { b2.onclick = function () { post('/api/admin/reset', { username: b2.getAttribute('data-reset') }); }; });
  q('[data-setrole]', function (b2) { b2.onclick = function () { post('/api/admin/set-role', { username: b2.getAttribute('data-u'), role: b2.getAttribute('data-setrole') }, 'Role updated.'); }; });
  q('[data-kill]', function (b2) { b2.onclick = function () { post('/api/admin/kill-session', { sid: b2.getAttribute('data-kill') }, 'Session ended.'); }; });
  q('[data-revcode]', function (b2) { b2.onclick = function (e) { e.preventDefault(); post('/api/admin/revoke-code', { code: b2.getAttribute('data-revcode') }, 'Code revoked.'); }; });
  /* item 112: Reports centre handlers. Selections live in S.rep so dependent
     pickers can rebuild without losing them; a sport change drops an
     innings-only report selection to a supported default for board sports.
     Stale-async guard: S.repGen is a monotonic generation bumped on EVERY
     filter change, tab switch and edition change (it lives on S, so an
     edition reset that recreates S.rep can never collide with an old
     in-flight request). A preview response is applied only when the captured
     generation, tab, edition AND the exact query string are all unchanged. */
  function repInvalidate() { S.repGen = (S.repGen || 0) + 1; if (S.rep) { S.rep.preview = null; S.rep.err = ''; } }
  if (el('rep-type')) el('rep-type').onchange = function () { S.rep.type = el('rep-type').value; repInvalidate(); render(); };
  if (el('rep-sport')) el('rep-sport').onchange = function () {
    S.rep.sport = el('rep-sport').value; repInvalidate();
    var board = (S.rep.sport === 'carrom' || S.rep.sport === 'chess');
    if (board && ['points', 'scorecards', 'batting', 'bowling'].indexOf(S.rep.type) !== -1) S.rep.type = 'results';
    render();
  };
  if (el('rep-team')) el('rep-team').onchange = function () { S.rep.team = el('rep-team').value; repInvalidate(); render(); };
  if (el('rep-player')) el('rep-player').onchange = function () { S.rep.player = el('rep-player').value; repInvalidate(); render(); };
  if (el('rep-match')) el('rep-match').onchange = function () { S.rep.match = el('rep-match').value; repInvalidate(); render(); };
  if (el('rep-format')) el('rep-format').onchange = function () { S.rep.format = el('rep-format').value; };
  function repParams() {
    var u = 'type=' + encodeURIComponent(S.rep.type);
    if (S.rep.sport) u += '&sport=' + encodeURIComponent(S.rep.sport);
    if (S.rep.team) u += '&team=' + encodeURIComponent(S.rep.team);
    if (S.rep.player) u += '&player=' + encodeURIComponent(S.rep.player);
    if (S.rep.match) u += '&match=' + encodeURIComponent(S.rep.match);
    return u;
  }
  if (el('rep-go')) el('rep-go').onclick = function () {
    var u = '/api/data/export?' + repParams() + '&format=' + encodeURIComponent(S.rep.format);
    if (S.edition) u += '&edition=' + encodeURIComponent(S.edition);
    window.open(u, '_blank');
  };
  if (el('rep-preview-go')) el('rep-preview-go').onclick = function () {
    var gen = (S.repGen = (S.repGen || 0) + 1), ed = S.edition, params = repParams();
    S.rep.preview = null; S.rep.err = '';
    var pvEl = el('rep-preview'); if (pvEl) pvEl.innerHTML = '<p class="dim">Loading preview...</p>';
    api('/api/data/report-preview?' + params).then(function (d) {
      if (gen !== S.repGen || S.tab !== 'reports' || ed !== S.edition || params !== repParams()) return; /* stale - a filter, tab, edition or newer request changed since */
      if (d && d.ok) { S.rep.preview = d; S.rep.err = ''; }
      else { S.rep.preview = null; S.rep.err = (d && d.message) ? d.message : 'Preview unavailable for this selection.'; }
      render();
    }, function (e) {
      if (gen !== S.repGen || S.tab !== 'reports' || ed !== S.edition || params !== repParams()) return;
      S.rep.preview = null; S.rep.err = (e && e.forbidden) ? 'You do not have access to reports.' : 'Preview unavailable - the report service did not respond.';
      render();
    });
  };
  q('[data-endlock]', function (b2) {
    b2.onclick = function () {
      var rs = window.prompt('Hand over scoring for ' + b2.getAttribute('data-endlock') + '? Record a reason (required):');
      if (rs == null) return;
      rs = rs.trim();
      if (!rs) { alert('A recorded reason is required.'); return; }
      post('/api/admin/handover', { match: b2.getAttribute('data-endlock'), reason: rs }, 'Scoring handover recorded - the lease is released; the next scorer takes over explicitly.');
    };
  });
  q('[data-corr-res]', function (b2) {
    b2.onclick = function () {
      var parts = b2.getAttribute('data-corr-res').split('|');
      var inp = el('corr-r-' + parts[0]);
      post('/api/admin/corrections/resolve', { id: parts[0], decision: parts[1], reason: inp ? inp.value : '' }, 'Decision recorded.');
    };
  });
  if(el('in-add'))el('in-add').onclick=function(){var note=el('in-note').value.trim();if(note.length<5){S.err='Enter a report note of at least 5 characters.';return render();}post('/api/data/incidents',{kind:el('in-kind').value,fixture_id:el('in-fixture').value||null,note:note},'Report recorded. Scoring unchanged.');};
  q('[data-incident-resolve]',function(btn){btn.onclick=function(){var note=prompt('Resolution note (at least 5 characters). This does not resume scoring.');if(note==null)return;post('/api/data/incidents/resolve',{id:btn.getAttribute('data-incident-resolve'),note:note},'Report resolved. Scoring unchanged.');};});
  q('[data-mctl]', function (b2) {
    b2.onclick = function () {
      var parts = b2.getAttribute('data-mctl').split('|');
      var rs = prompt(parts[1].indexOf('tournament') !== -1
        ? 'Reason for ' + (parts[1] === 'pause-tournament' ? 'pausing ALL scoring on the whole platform (every tournament)' : 'resuming all scoring platform-wide') + ' (recorded in history):'
        : 'Reason for ' + parts[1].replace('-', ' ') + ' on ' + parts[0] + ' (recorded in history):');
      if (!rs || !rs.trim()) return;
      post('/api/admin/match-control', { match: parts[0], action: parts[1], reason: rs.trim() }, 'Match control updated.');
    };
  });
  if (el('mint')) el('mint').onclick = function () { post('/api/admin/mint', {}); };
  if (el('t-add')) el('t-add').onclick = function () {
    var name = el('t-name').value.trim(); if (!name) { S.err = 'Team name required'; return render(); }
    post('/api/data/teams', { name: name, pool: el('t-pool').value.trim() || null, logo: el('t-logo').value.trim() || null }, 'Team saved.');
  };
  /* Excel import: template download, parse + dry-run preview, confirm create */
  if (el('imp-template')) el('imp-template').onclick = function () {
    var rows = [
      ['Sport', 'Team', 'Pool', 'Player Name', 'Reg No', 'Player ID', 'New Person', 'Role'],
      ['kabaddi', 'Sample Team A', 'A', 'Sample Player One', '25110001', '', '', 'raider'],
      ['kabaddi', 'Sample Team A', 'A', 'Sample Player Two', '', '', '', ''],
      ['volleyball', 'Sample Team B', 'B', 'Sample Player Three', '', 'p-example123', '', ''],
      ['volleyball', 'Sample Team B', 'B', 'Sample Player Three', '', '', 'yes', '']
    ];
    var ws = XLSX.utils.aoa_to_sheet(rows);
    ws['!cols'] = [{ wch: 14 }, { wch: 22 }, { wch: 8 }, { wch: 22 }, { wch: 12 }, { wch: 16 }, { wch: 12 }, { wch: 14 }];
    var wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Teams & Players');
    XLSX.writeFile(wb, 'tournament-import-sample.xlsx');
  };
  var impRows = null;
  if (el('imp-file')) el('imp-file').onchange = function (e) {
    var f = e.target.files && e.target.files[0]; if (!f) return;
    var rd = new FileReader();
    rd.onload = function () {
      try {
        var wb = XLSX.read(new Uint8Array(rd.result), { type: 'array' });
        var ws = wb.Sheets[wb.SheetNames[0]];
        var aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
        var hdr = (aoa[0] || []).map(function (h) { return String(h).trim().toLowerCase(); });
        var col = function (names) { for (var i = 0; i < hdr.length; i++) if (names.indexOf(hdr[i]) !== -1) return i; return -1; };
        var cSport = col(['sport']), cTeam = col(['team', 'team name']), cPool = col(['pool', 'group']), cPlayer = col(['player name', 'player']), cReg = col(['reg no', 'reg_no', 'registration number', 'reg no.']), cPid = col(['player id', 'player_id']), cNp = col(['new person', 'new_person']), cRole = col(['role']);
        if (cSport === -1 || cTeam === -1 || cPlayer === -1) { el('imp-preview').innerHTML = '<p class="err">The sheet needs Sport, Team and Player Name columns. Download the sample sheet to see the format.</p>'; return; }
        impRows = aoa.slice(1).map(function (r) { return { sport: r[cSport], team: r[cTeam], pool: cPool === -1 ? '' : r[cPool], player: r[cPlayer], reg_no: cReg === -1 ? '' : String(r[cReg]).trim(), player_id: cPid === -1 ? '' : String(r[cPid]).trim(), new_person: cNp === -1 ? '' : String(r[cNp]).trim(), role: cRole === -1 ? '' : r[cRole] }; })
          .filter(function (r) { return String(r.sport).trim() || String(r.team).trim() || String(r.player).trim(); });
        if (!impRows.length) { el('imp-preview').innerHTML = '<p class="err">No data rows found in the sheet.</p>'; return; }
        api('/api/data/import', 'POST', { rows: impRows, dry_run: true, reason: el('reason') && el('reason').value.trim() ? el('reason').value.trim() : 'import preview' }).then(function (d) {
          var h = '<table style="width:100%;font-size:13px;margin-top:8px"><tr><th align="left">Sport</th><th align="left">Team</th><th align="left">Pool</th><th align="left">Player</th><th align="left">Reg No</th></tr>';
          h += impRows.slice(0, 25).map(function (r) { return '<tr><td>' + esc(String(r.sport)) + '</td><td>' + esc(String(r.team)) + '</td><td>' + esc(String(r.pool || '')) + '</td><td>' + esc(String(r.player)) + '</td><td>' + esc(String(r.reg_no || '')) + '</td></tr>'; }).join('');
          h += '</table>' + (impRows.length > 25 ? '<p class="dim">…and ' + (impRows.length - 25) + ' more rows</p>' : '');
          if (d && d.errors && d.errors.length) {
            h += '<div class="err"><b>Fix these before importing:</b>' + d.errors.slice(0, 12).map(function (x) { return '<div>Row ' + x.row + ': ' + esc(x.error) + '</div>'; }).join('') + (d.errors.length > 12 ? '<div>…and ' + (d.errors.length - 12) + ' more</div>' : '') + '</div>';
          } else if (d && d.plan) {
            h += '<p class="ok">Ready: ' + d.plan.teams_created + ' new teams, ' + d.plan.teams_reused + ' existing teams' + (d.plan.teams_needing_confirm ? ', ' + d.plan.teams_needing_confirm + ' needing your confirmation below' : '') + ', ' + d.plan.players_created + ' new players, ' + d.plan.players_reused + ' existing players.</p>' +
              (d.plan.notices && d.plan.notices.length ? '<p class="err" style="text-align:left"><b>Identity decisions to review before creating:</b></p><ul style="text-align:left">' + d.plan.notices.map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('') + '</ul>' : '') +
              (d.plan.confirmations && d.plan.confirmations.length ? '<p style="text-align:left"><b>Confirm only what you know is true:</b></p>' + d.plan.confirmations.map(function (c) { return '<label style="display:block;text-align:left"><input type="checkbox" class="imp-confirm" value="' + esc(c.team_id) + '"> The existing team <b>' + esc(c.name) + '</b> (no sport recorded) really is the ' + esc(c.sport) + ' team in this sheet. Leave unticked to create a separate team.</label>'; }).join('') : '') +
              '<button class="primary" id="imp-go">Create these now</button> <span class="dim">Nothing has been saved yet.</span>';
          }
          el('imp-preview').innerHTML = h;
          var go = el('imp-go');
          if (go) go.onclick = function () {
            var reason = el('reason') ? el('reason').value.trim() : '';
            if (!reason) { S.err = 'Add a reason in the box above before importing.'; return render(); }
            /* verify the server response before claiming success: a failed import
               must never show a green message */
            var confirmed = (document.querySelectorAll('.imp-confirm:checked') ? Array.prototype.map.call(document.querySelectorAll('.imp-confirm:checked'), function (c) { return c.value; }) : []);
            api('/api/data/import', 'POST', { rows: impRows, reason: reason, confirm_team_sports: confirmed }).then(function (d) {
              if (d && d.ok && d.plan) { S.msg = 'Import complete: ' + d.plan.teams_created + ' new teams, ' + (d.plan.teams_backfilled ? d.plan.teams_backfilled + ' existing teams marked with their sport, ' : '') + d.plan.players_created + ' new players, ' + (d.plan.memberships_added || 0) + ' squad spots.'; S.err = null; return loadTab(); }
              if (d && d.errors && d.errors.length) { S.err = 'Import rejected: ' + d.errors.slice(0, 3).map(function (x) { return 'row ' + x.row + ' ' + x.error; }).join('; '); return render(); }
              S.err = 'Import failed on the server - nothing was saved. Try again or report this.';
              render();
            }).catch(function () { S.err = 'Import failed - nothing was saved.'; render(); });
          };
        }).catch(function () { el('imp-preview').innerHTML = '<p class="err">Could not check the sheet - try again.</p>'; });
      } catch (err) { el('imp-preview').innerHTML = '<p class="err">Could not read that file. Use the sample sheet format (.xlsx).</p>'; }
    };
    rd.readAsArrayBuffer(f);
  };
  /* ZIP photo/logo import: same preview-then-commit discipline as the sheet imports */
  var zipData = null;
  if (el('zip-file')) el('zip-file').onchange = function (e) {
    var f = e.target.files && e.target.files[0]; if (!f) return;
    var rd = new FileReader();
    rd.onload = function () {
      var u = new Uint8Array(rd.result), bin = '';
      for (var i = 0; i < u.length; i += 8192) bin += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
      zipData = btoa(bin);
      var kind = el('zip-kind').value;
      el('zip-preview').innerHTML = '<p class="dim">Checking ' + esc(f.name) + '...</p>';
      api('/api/data/import-images', 'POST', { kind: kind, zip: zipData, dry_run: true, reason: el('reason') && el('reason').value.trim() ? el('reason').value.trim() : 'image import preview' }).then(function (d) {
        if (!d || !d.ok) { el('zip-preview').innerHTML = '<p class="err">' + esc((d && d.error) || 'The server could not read that ZIP.') + '</p>'; return; }
        var h = '';
        if (d.matched && d.matched.length) h += '<p class="ok">Ready: ' + d.matched.length + ' image(s) matched.</p><table style="width:100%;font-size:13px"><tr><th align="left">File</th><th align="left">Will update</th></tr>' +
          d.matched.slice(0, 25).map(function (m) { return '<tr><td>' + esc(m.file) + '</td><td>' + esc(m.target) + '</td></tr>'; }).join('') + '</table>' +
          (d.matched.length > 25 ? '<p class="dim">...and ' + (d.matched.length - 25) + ' more</p>' : '');
        else h += '<p class="err">No images matched any ' + (kind === 'photos' ? 'player' : 'team') + ' in this tournament.</p>';
        if (d.unmatched && d.unmatched.length) h += '<p class="dim">Skipped (no matching row): ' + d.unmatched.slice(0, 10).map(esc).join(', ') + (d.unmatched.length > 10 ? ' ...' : '') + '</p>';
        if (d.errors && d.errors.length) h += '<div class="err"><b>Skipped with problems:</b>' + d.errors.slice(0, 10).map(function (x) { return '<div>' + esc(x.file) + ': ' + esc(x.error) + '</div>'; }).join('') + '</div>';
        if (d.matched && d.matched.length) h += '<button class="primary" id="zip-go">Save these now</button> <span class="dim">Nothing has been saved yet.</span>';
        el('zip-preview').innerHTML = h;
        var go = el('zip-go');
        if (go) go.onclick = function () {
          var reason = el('reason') ? el('reason').value.trim() : '';
          if (!reason) { S.err = 'Add a reason in the box above before importing.'; return render(); }
          var expect = {}; (d.matched || []).forEach(function (m) { expect[m.file] = m.id; });
          api('/api/data/import-images', 'POST', { kind: el('zip-kind').value, zip: zipData, reason: reason, expect: expect }).then(function (d2) {
            if (d2 && d2.ok && !d2.dry_run) { S.msg = 'Image import complete: ' + d2.matched.length + ' saved, ' + d2.unmatched.length + ' skipped (no match), ' + d2.errors.length + ' with problems.'; S.err = null; return loadTab(); }
            S.err = 'Image import failed on the server - nothing was saved. Try again or report this.';
            render();
          }).catch(function () { S.err = 'Image import failed - nothing was saved.'; render(); });
        };
      }).catch(function () { el('zip-preview').innerHTML = '<p class="err">Could not check the ZIP - try again.</p>'; });
    };
    rd.readAsArrayBuffer(f);
  };
  if (el('fix-template')) el('fix-template').onclick = function () {
    var rows = [
      ['Sport', 'Team A', 'Team B', 'Date', 'Time', 'Stage', 'Pool', 'Label', 'Fixture ID', 'Scorer'],
      ['kabaddi', 'Sample Team A', 'Sample Team B', '2026-11-10', '14:30', 'pool', 'A', 'Pool A - Match 1', ''],
      ['volleyball', 'Sample Team C', '', '2026-11-11', '', 'knockout', '', 'Semifinal 1', ''],
      ['kabaddi', 'Sample Team A', 'Sample Team B', '2026-11-12', '16:00', 'pool', 'A', 'Pool A - Match 1', 'f-example123']
    ];
    var ws = XLSX.utils.aoa_to_sheet(rows);
    ws['!cols'] = [{ wch: 14 }, { wch: 22 }, { wch: 22 }, { wch: 12 }, { wch: 8 }, { wch: 10 }, { wch: 8 }, { wch: 22 }, { wch: 16 }];
    var wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Fixtures');
    XLSX.writeFile(wb, 'fixture-import-sample.xlsx');
  };
  var fixRows = null;
  if (el('fix-file')) el('fix-file').onchange = function (e) {
    var f = e.target.files && e.target.files[0]; if (!f) return;
    var rd = new FileReader();
    rd.onload = function () {
      try {
        var wb = XLSX.read(new Uint8Array(rd.result), { type: 'array' });
        var ws = wb.Sheets[wb.SheetNames[0]];
        var aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
        var hdr = (aoa[0] || []).map(function (h) { return String(h).trim().toLowerCase(); });
        var col = function (names) { for (var i = 0; i < hdr.length; i++) if (names.indexOf(hdr[i]) !== -1) return i; return -1; };
        var cSport = col(['sport']), cA = col(['team a', 'team_a', 'team 1']), cB = col(['team b', 'team_b', 'team 2']), cDate = col(['date']), cTime = col(['time']), cStage = col(['stage']), cPool = col(['pool', 'group']), cLabel = col(['label', 'match', 'title']), cFid = col(['fixture id', 'fixture_id']), cScorer = col(['scorer']);
        if (cSport === -1) { el('fix-preview').innerHTML = '<p class="err">The sheet needs at least a Sport column. Download the sample sheet to see the format.</p>'; return; }
        fixRows = aoa.slice(1).map(function (r) { return { sport: r[cSport], team_a: cA === -1 ? '' : r[cA], team_b: cB === -1 ? '' : r[cB], date: cDate === -1 ? '' : r[cDate], time: cTime === -1 ? '' : String(r[cTime]).trim(), stage: cStage === -1 ? '' : r[cStage], pool: cPool === -1 ? '' : r[cPool], label: cLabel === -1 ? '' : r[cLabel], fixture_id: cFid === -1 ? '' : String(r[cFid]).trim(), scorer: cScorer === -1 ? '' : String(r[cScorer]).trim() }; })
          .filter(function (r) { return String(r.sport).trim() || String(r.team_a).trim() || String(r.team_b).trim() || String(r.label).trim(); });
        if (!fixRows.length) { el('fix-preview').innerHTML = '<p class="err">No data rows found in the sheet.</p>'; return; }
        api('/api/data/import-fixtures', 'POST', { rows: fixRows, dry_run: true, reason: el('reason') && el('reason').value.trim() ? el('reason').value.trim() : 'fixture import preview' }).then(function (d) {
          var h = '<table style="width:100%;font-size:13px;margin-top:8px"><tr><th align="left">Sport</th><th align="left">Team A</th><th align="left">Team B</th><th align="left">When</th><th align="left">Stage</th><th align="left">Label</th></tr>';
          h += fixRows.slice(0, 25).map(function (r) { return '<tr><td>' + esc(String(r.sport)) + '</td><td>' + esc(String(r.team_a || 'TBD')) + '</td><td>' + esc(String(r.team_b || 'TBD')) + '</td><td>' + esc(String(r.date || '')) + (r.time ? ' ' + esc(String(r.time)) + ' IST' : (r.date ? ' · time to be announced' : '')) + '</td><td>' + esc(String(r.stage || 'pool')) + '</td><td>' + esc(String(r.label || '')) + '</td></tr>'; }).join('');
          h += '</table>' + (fixRows.length > 25 ? '<p class="dim">…and ' + (fixRows.length - 25) + ' more rows</p>' : '');
          if (d && d.errors && d.errors.length) {
            h += '<div class="err"><b>Fix these before importing:</b>' + d.errors.slice(0, 12).map(function (x) { return '<div>Row ' + x.row + ': ' + esc(x.error) + '</div>'; }).join('') + (d.errors.length > 12 ? '<div>…and ' + (d.errors.length - 12) + ' more</div>' : '') + '</div>';
          } else if (d && d.plan) {
            h += '<p class="ok">Ready: ' + d.plan.fixtures_created + ' new fixtures, ' + d.plan.fixtures_updated + ' existing fixtures updated, ' + d.plan.fixtures_untouched + ' left untouched.</p>' +
              (d.plan.notices && d.plan.notices.length ? '<ul style="text-align:left">' + d.plan.notices.map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('') + '</ul>' : '') +
              '<button class="primary" id="fix-go">Create these now</button> <span class="dim">Nothing has been saved yet.</span>';
          }
          el('fix-preview').innerHTML = h;
          var go = el('fix-go');
          if (go) go.onclick = function () {
            var reason = el('reason') ? el('reason').value.trim() : '';
            if (!reason) { S.err = 'Add a reason in the box above before importing.'; return render(); }
            api('/api/data/import-fixtures', 'POST', { rows: fixRows, reason: reason }).then(function (d) {
              if (d && d.ok && d.plan) { S.msg = 'Fixture import complete: ' + d.plan.fixtures_created + ' new, ' + d.plan.fixtures_updated + ' updated, ' + d.plan.fixtures_untouched + ' untouched.'; S.err = null; return loadTab(); }
              if (d && d.errors && d.errors.length) { S.err = 'Import rejected: ' + d.errors.slice(0, 3).map(function (x) { return 'row ' + x.row + ' ' + x.error; }).join('; '); return render(); }
              S.err = 'Fixture import failed on the server - nothing was saved. Try again or report this.';
              render();
            }).catch(function () { S.err = 'Fixture import failed - nothing was saved.'; render(); });
          };
        }).catch(function () { el('fix-preview').innerHTML = '<p class="err">Could not check the sheet - try again.</p>'; });
      } catch (err) { el('fix-preview').innerHTML = '<p class="err">Could not read that file. Use the sample sheet format (.xlsx).</p>'; }
    };
    rd.readAsArrayBuffer(f);
  };
  var ALL_SPORTS = [['cricket', 'Cricket'], ['badminton', 'Badminton'], ['carrom', 'Carrom'], ['chess', 'Chess'], ['volleyball', 'Volleyball'], ['tabletennis', 'Table Tennis'], ['basketball', 'Basketball'], ['kabaddi', 'Kabaddi'], ['khokho', 'Kho Kho']];
  var SPORT_RULE_DEFS = {
    cricket: [['oversPerInnings', 'Overs per innings'], ['ballsPerOver', 'Balls per over']],
    badminton: [['gamesToWin', 'Games to win'], ['pointsPerGame', 'Points per game'], ['deuceCap', 'Deuce cap']],
    volleyball: [['setsToWin', 'Sets to win'], ['pointsPerSet', 'Points per set'], ['decidingPoints', 'Deciding-set points']],
    tabletennis: [['setsToWin', 'Sets to win'], ['pointsPerSet', 'Points per set']],
    basketball: [['quarters', 'Quarters']],
    kabaddi: [['squadSize', 'Players on court per side'], ['halves', 'Halves']],
    khokho: [['turns', 'Turns (total, both teams)']]
  };
  function sportRuleFields(cur) {
    /* item 65: per-sport default inputs, shown only for sports in this tournament */
    var sports = (cur && cur.sports) || [];
    var rules = (cur && cur.sportRules) || {};
    var h = sports.filter(function (sp) { return SPORT_RULE_DEFS[sp]; }).map(function (sp) {
      var name = (ALL_SPORTS.filter(function (x) { return x[0] === sp; })[0] || [sp, sp])[1];
      var fields = SPORT_RULE_DEFS[sp].map(function (fd) {
        var v = rules[sp] && rules[sp][fd[0]] != null ? String(rules[sp][fd[0]]) : '';
        return '<label style="display:inline-block;margin:0 10px 6px 0;font-size:13px">' + fd[1] + '<input class="ed-sr" data-sport="' + sp + '" data-field="' + fd[0] + '" type="number" min="1" value="' + esc(v) + '" style="width:70px;display:block"></label>';
      }).join('');
      if (sp === 'cricket') {
        var fh = rules.cricket && rules.cricket.freeHit === true;
        fields += '<label style="display:inline-block;margin:0 10px 6px 0;font-size:13px"><input class="ed-sr-freehit" type="checkbox"' + (fh ? ' checked' : '') + '> Free hit after every no-ball</label>';
      }
      return '<p style="margin:8px 0 2px"><b>' + esc(name) + '</b></p>' + fields;
    }).join('');
    return h || '<p class="dim">Pick the tournament sports above, save, and their rule fields appear here.</p>';
  }
  function readSportRules() {
    /* item 65: collect the rule inputs into a FULL sportRules object.
       Seed from the stored config so rules for sports not shown on this form
       (sport not in the edition's sports list) are retained, never silently
       dropped. Visible sports: blank fields are omitted; a visible sport with
       every field blank and freeHit off is cleared (its defaults removed).
       All sports blank/cleared and nothing stored -> null (clears the key). */
    var stored = (S.dov && S.dov.edition && S.dov.edition.config && S.dov.edition.config.sportRules) || {};
    var out = {};
    Object.keys(stored).forEach(function (sp) {
      if (stored[sp] && typeof stored[sp] === 'object' && !Array.isArray(stored[sp])) out[sp] = Object.assign({}, stored[sp]);
    });
    var touched = {};
    var invalid = null;
    Array.prototype.forEach.call(document.querySelectorAll('.ed-sr'), function (inp) {
      var sp = inp.getAttribute('data-sport'), fd = inp.getAttribute('data-field');
      touched[sp] = true;
      var raw = inp.value.trim();
      if (raw === '') { if (out[sp]) delete out[sp][fd]; return; }
      /* whole numbers only - never truncate a typed decimal into a different
         value before the strict server validator sees it */
      if (!/^\d+$/.test(raw)) { invalid = invalid || (fd + ' for ' + sp + ' must be a whole number - "' + raw + '" was entered.'); return; }
      out[sp] = out[sp] || {};
      out[sp][fd] = parseInt(raw, 10);
    });
    if (invalid) return { __invalid: invalid };
    var fh = document.querySelector('.ed-sr-freehit');
    if (fh) {
      touched.cricket = true;
      if (fh.checked) { out.cricket = out.cricket || {}; out.cricket.freeHit = true; }
      else if (out.cricket) delete out.cricket.freeHit;
    }
    Object.keys(touched).forEach(function (sp) {
      if (out[sp] && !Object.keys(out[sp]).length) delete out[sp];
    });
    return Object.keys(out).length ? out : null;
  }
  function sportBoxes(cur) { return ALL_SPORTS.map(function (sp) { return '<label style="display:inline-block;margin-right:10px"><input type="checkbox" class="' + (cur ? 'ed-sport' : 'ed-csport') + '" value="' + sp[0] + '"' + (cur && cur.indexOf(sp[0]) !== -1 ? ' checked' : '') + '> ' + sp[1] + '</label>'; }).join(''); }
  if (el('ed-sports') && S.dov) el('ed-sports').innerHTML = sportBoxes((S.dov.edition.config && S.dov.edition.config.sports) || []);
  if (el('ed-sportrules') && S.dov) el('ed-sportrules').innerHTML = sportRuleFields(S.dov.edition.config || {});
  if (el('ed-csports')) el('ed-csports').innerHTML = sportBoxes(null);
  if (el('ed-switch')) el('ed-switch').onchange = function () {
    S.edition = el('ed-switch').value;
    try { localStorage.setItem('gss-admin-edition', S.edition); } catch (e0) {}
    S.msg = null; S.err = null; S.cc = null; S.ccLoading = true; S.rep = null; S.repGen = (S.repGen || 0) + 1; render(); loadTab();
  };
  function edCreateErr(msg) {
    /* create-form errors stay in the create form, in place (typed values kept) */
    var eb = el('ed-create-err');
    if (!eb) { eb = document.createElement('div'); eb.id = 'ed-create-err'; eb.className = 'err'; var btn = el('ed-creatego'); btn.parentNode.insertBefore(eb, btn); }
    eb.textContent = msg;
  }
  if (el('ed-creatego')) el('ed-creatego').onclick = function () {
    var oldc = el('ed-create-err'); if (oldc) oldc.textContent = '';
    var name = el('ed-cname').value.trim(), reason = el('ed-creason').value.trim();
    var year = parseInt(el('ed-cyear').value, 10) || null;
    var dRe = /^\d{4}-\d{2}-\d{2}$/;
    var ds = el('ed-cstart').value.trim(), de = el('ed-cend').value.trim();
    if (!name) return edCreateErr('The tournament needs a name.');
    if (!reason) return edCreateErr('Add a reason before creating a tournament.');
    if ((ds && !dRe.test(ds)) || (de && !dRe.test(de))) return edCreateErr('Dates must be YYYY-MM-DD.');
    var sports = Array.prototype.map.call(document.querySelectorAll('.ed-csport:checked'), function (c) { return c.value; });
    var sponsors = el('ed-csponsors').value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
    api('/api/data/tournament/create', 'POST', { name: name, year: year, dates: { start: ds || null, end: de || null }, sports: sports, sponsors: sponsors, reason: reason }).then(function (d) {
      if (d && d.ok && d.id) {
        S.edition = d.id; try { localStorage.setItem('gss-admin-edition', d.id); } catch (e0) {}
        S.msg = 'Tournament "' + name + '" created - you are now managing it. Nothing else was changed.'; S.err = null; return loadTab();
      }
      S.err = (d && d.error) ? d.error : 'Could not create the tournament - nothing was changed.'; render();
    }).catch(function (e2) {
      var m = e2 && e2.message ? e2.message : '';
      try { var pj = JSON.parse(m); if (pj && pj.error) m = pj.error; } catch (e3) {}
      S.err = m && m !== 'conflict' ? m : 'Could not create the tournament - nothing was changed.'; render();
    });
  };
  function edSaveErr(msg) {
    /* show save failures in place - re-rendering here would rebuild the form
       from stored config and wipe everything the organizer just typed */
    var eb = el('ed-save-err');
    if (!eb) { eb = document.createElement('div'); eb.id = 'ed-save-err'; eb.className = 'err'; var btn = el('ed-save'); btn.parentNode.insertBefore(eb, btn); }
    eb.textContent = msg;
  }
  if (el('ed-save')) el('ed-save').onclick = function () {
    var old0 = el('ed-save-err'); if (old0) old0.textContent = '';
    var reason = el('ed-reason').value.trim();
    if (!reason) return edSaveErr('Add a reason before saving tournament settings.');
    var dRe = /^\d{4}-\d{2}-\d{2}$/;
    var ds = el('ed-start').value.trim(), de = el('ed-end').value.trim();
    if ((ds && !dRe.test(ds)) || (de && !dRe.test(de))) return edSaveErr('Dates must be YYYY-MM-DD.');
    var sports = Array.prototype.map.call(document.querySelectorAll('.ed-sport:checked'), function (c) { return c.value; });
    var sponsors = el('ed-sponsors').value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
    var dlsOn = el('ed-dls-on') && el('ed-dls-on').checked;
    var g50raw = el('ed-g50') ? el('ed-g50').value.trim() : '';
    var g50 = g50raw === '' ? null : parseInt(g50raw, 10);
    if (dlsOn && !(g50 > 0)) return edSaveErr('G50 is required when D/L is enabled - ICC guidance: 245 full-member, 200 lower levels. Choose explicitly.');
    if (g50 != null && !(g50 > 0 && g50 <= 500)) return edSaveErr('G50 must be 1-500.');
    var minRaw = el('ed-dls-min') ? el('ed-dls-min').value.trim() : '';
    var minOvers = minRaw === '' ? null : parseInt(minRaw, 10);
    if (minOvers != null && !(minOvers > 0 && minOvers <= 50)) return edSaveErr('Minimum overs must be 1-50 or blank.');
    var sr65 = readSportRules();
    if (sr65 && sr65.__invalid) return edSaveErr(sr65.__invalid + ' Nothing was changed.');
    var tb2 = el('ed-tb2') ? el('ed-tb2').value : '';
    var tbs91 = tb2 ? ['nrr', tb2] : ['nrr'];
    api('/api/data/config', 'POST', { config: { dates: { start: ds || null, end: de || null }, sports: sports, sponsors: sponsors, dls: { enabled: !!dlsOn, g50: dlsOn ? g50 : null, minOvers: dlsOn ? minOvers : null, method: dlsOn ? 'D/L Standard Edition' : null }, sportRules: sr65, tiebreakers: tbs91 }, reason: reason }).then(function (d) {
      if (d && d.ok) { S.msg = 'Tournament settings saved.'; S.err = null; return loadTab(); }
      edSaveErr('Could not save settings - nothing was changed.');
    }).catch(function (e) { var m = e && e.message && e.message !== 'forbidden' ? e.message : null; edSaveErr('Could not save settings - nothing was changed.' + (m ? ' Server said: ' + m : '')); });
  };
  if (el('ed-newgo')) el('ed-newgo').onclick = function () {
    var name = el('ed-newname').value.trim(), reason = el('ed-newreason').value.trim();
    var year = parseInt(el('ed-newyear').value, 10) || null;
    if (!name) { S.err = 'The new edition needs a name.'; return render(); }
    if (!reason) { S.err = 'Add a reason before starting a new edition.'; return render(); }
    if (!confirm('Archive the current edition as read-only and start "' + name + '"? This cannot be undone from here.')) return;
    api('/api/data/edition/new', 'POST', { name: name, year: year, reason: reason }).then(function (d) {
      if (d && d.ok) { S.msg = 'New edition "' + name + '" started. The previous edition is now a read-only archive.'; S.err = null; return loadTab(); }
      S.err = (d && d.error) ? d.error : 'Could not start the new edition - nothing was changed.'; render();
    }).catch(function (e2) {
      var m = e2 && e2.message ? e2.message : '';
      try { var pj = JSON.parse(m); if (pj && pj.error) m = pj.error; } catch (e3) {}
      S.err = m && m !== 'conflict' ? m : 'Could not start the new edition - nothing was changed.'; render();
    });
  };
  q('[data-delteam]', function (b2) { b2.onclick = function () { if (confirm('Delete this team and its squad links?')) post('/api/data/teams/delete', { id: b2.getAttribute('data-delteam') }, 'Team deleted.'); }; });
  q('[data-squad]', function (b2) { b2.onclick = function () { showSquad(b2.getAttribute('data-squad')); }; });
  if (el('p-add')) el('p-add').onclick = function () {
    var lines = el('p-bulk').value.split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
    var players = lines.map(function (l) {
      var c = l.split(',').map(function (x) { return x.trim(); });
      return { name: c[0], reg_no: c[1] || null, branch: c[2] || null, role: c[3] || null };
    }).filter(function (p) { return p.name; });
    if (!players.length) { S.err = 'No valid lines'; return render(); }
    post('/api/data/players', { players: players }, players.length + ' players saved.');
  };
  q('[data-photo]', function (b2) {
    b2.onclick = function () {
      var pid = b2.getAttribute('data-photo');
      var pl = (S.players || []).filter(function (x) { return x.id === pid; })[0];
      if (!pl) return;
      var inp = document.createElement('input');
      inp.type = 'file'; inp.accept = 'image/*';
      inp.onchange = function () {
        var file = inp.files && inp.files[0]; if (!file) return;
        var rd = new FileReader();
        rd.onload = function () {
          var img = new Image();
          img.onload = function () {
            var cv = document.createElement('canvas'); cv.width = 96; cv.height = 96;
            var cx = cv.getContext('2d');
            var side = Math.min(img.width, img.height), sx = (img.width - side) / 2, sy = (img.height - side) / 2;
            cx.drawImage(img, sx, sy, side, side, 0, 0, 96, 96);
            var uri = cv.toDataURL('image/jpeg', 0.8);
            post('/api/data/players', { players: [{ id: pid, name: pl.name, photo: uri }] }, 'Photo saved.');
          };
          img.onerror = function () { S.err = 'That file is not a readable image.'; render(); };
          img.src = rd.result;
        };
        rd.readAsDataURL(file);
      };
      inp.click();
    };
  });
  q('[data-delplayer]', function (b2) { b2.onclick = function () { if (confirm('Delete this player?')) post('/api/data/players/delete', { id: b2.getAttribute('data-delplayer') }, 'Player deleted.'); }; });
  if (el('f-add')) el('f-add').onclick = function () {
    var when = el('f-when').value;
    post('/api/data/fixtures', { sport: el('f-sport').value, stage: el('f-stage').value, team_a: el('f-a').value || null, team_b: el('f-b').value || null,
      label: el('f-label').value.trim() || null, pool: el('f-pool').value.trim() || null, starts_at: when ? new Date(when).getTime() : null, venue_area: el('f-area').value.trim() || null }, 'Fixture saved.');
  };
  q('[data-fstatus]', function (s2) { s2.onchange = function () { post('/api/data/fixtures', { id: s2.getAttribute('data-fstatus'), sport: s2.getAttribute('data-fsport'), status: s2.value }, 'Status saved.'); }; });
  q('[data-delfix]', function (b2) { b2.onclick = function () { if (confirm('Delete this fixture?')) post('/api/data/fixtures/delete', { id: b2.getAttribute('data-delfix') }, 'Fixture deleted.'); }; });
  q('[data-fscorer-assign]', function (b2) { b2.onclick = function () {
    var inp = document.querySelector('[data-fscorer-input="' + b2.getAttribute('data-fscorer-assign') + '"]');
    post('/api/data/fixtures/assign-scorer', { id: b2.getAttribute('data-fscorer-assign'), scorer: inp ? inp.value.trim() : '' }, 'Scorer assignment saved (recorded in history).');
  }; });
  var TL_LABELS = { 'match.control': 'Match control change', 'match.handover': 'Match handover', 'correction.request': 'Correction requested', 'correction.approved': 'Correction approved', 'correction.rejected': 'Correction rejected', 'match.review': 'Match reviewed', 'match.correct': 'Score corrected', 'match.archive': 'Match archived', 'match.master-override': 'Master override' };
  q('[data-timeline]', function (b2) {
    b2.onclick = function () {
      var mid = b2.getAttribute('data-timeline');
      var box = el('tl-' + mid);
      if (!box) return;
      if (box.style.display !== 'none') { box.style.display = 'none'; return; }
      box.style.display = '';
      box.innerHTML = '<span class="dim">Loading timeline...</span>';
      api('/api/data/match-timeline?match=' + encodeURIComponent(mid)).then(function (r) {
        var rows = [];
        if (r.record && r.record.completed_at) rows.push({ at: r.record.completed_at, actor: '', action: 'Match completed', reason: r.record.result });
        (r.events || []).forEach(function (e) { rows.push(e); });
        rows.sort(function (x, y) { return (x.at || 0) - (y.at || 0); });
        box.innerHTML = '<span style="display:block;width:100%"><div style="padding:2px 0 6px"><b>Recorded match activity</b> <span class="dim">- ball-by-ball detail lives in the match commentary.</span></div>' + (rows.length ? rows.map(function (e) {
          return '<div style="padding:4px 0;border-bottom:1px dashed #333"><b>' + esc(TL_LABELS[e.action] || String(e.action || '').replace(/[._]/g, ' ')) + '</b> <span class="dim">' + esc(fmtTime(e.at)) + (e.actor ? ' \u00b7 ' + esc(e.actor) : '') + (e.reason ? ' \u00b7 ' + esc(e.reason) : '') + '</span></div>';
        }).join('') : '<span class="dim">No recorded activity for this match yet.</span>') + '</span>';
      }).catch(function () { box.innerHTML = '<span class="dim">Could not load the timeline.</span>'; });
    };
  });
  q('#mvp-tournament',function(btn){btn.onclick=function(){api('/api/data/mvp').then(function(r){el('mvp-tournament-out').innerHTML='<p class="dim">'+esc(r.scope)+' +15 per published POTM. Highest bonus band only; optional additions off. '+r.unresolved_player_records+' unresolved player record(s) excluded.</p>'+(r.warnings||[]).map(function(w){return '<p class="warn">'+esc(w)+'</p>';}).join('')+(r.rows||[]).map(function(p){return '<p>'+esc(p.name)+': <b>'+p.points+'</b> (performance '+p.performance+', POTM '+p.potmBonus+')</p>';}).join('');});};});
  q('[data-mvp-match]',function(btn){btn.onclick=function(){var mid=btn.getAttribute('data-mvp-match'),box=el('mvp-'+mid);box.innerHTML='Calculating...';api('/api/data/mvp?match_id='+encodeURIComponent(mid)).then(function(r){
    box.innerHTML='<p class="dim">Cricket B+W+F. Highest bonus band only. No +15 circular match bonus. Regulation innings only. Optional additions off.</p>'+(r.warnings||[]).map(function(w){return '<p class="warn">'+esc(w)+'</p>';}).join('')+
    '<p>'+((r.leaders||[]).length>1?'Tied leaders - organizer review required.':'Highest score is a recommendation until published.')+'</p>'+
    (r.rows||[]).map(function(p){return '<div style="margin:8px 0">'+esc(p.name)+' ('+esc(p.team)+'): <b>'+p.points+'</b> = bat '+p.batting+' + bowl '+p.bowling+' + field '+p.fielding+' <button data-mvp-publish="'+p.teamIndex+'|'+esc(p.name)+'">Publish POTM</button></div>';}).join('');
    Array.prototype.forEach.call(box.querySelectorAll('[data-mvp-publish]'),function(pb){pb.onclick=function(){var parts=pb.getAttribute('data-mvp-publish').split('|');var why=prompt('Audit reason required. If recorded data is incomplete or this is not a leader, explain the override.');if(!why||!why.trim())return;var over=confirm('Confirm organizer review and publish this selection. This explicitly permits an audited override if needed.');if(!over)return;api('/api/data/mvp/publish','POST',{match_id:mid,team_index:Number(parts[0]),name:parts.slice(1).join('|'),reason:why,override:true}).then(function(){loadTab()}).catch(function(e){S.err=e.message;render()});};});
  }).catch(function(e){box.innerHTML=esc(e.message)});};});
  q('[data-save-potm]', function (b2) { b2.onclick = function () {
    var mid = b2.getAttribute('data-save-potm');
    var input = document.querySelector('[data-potm-input="' + CSS.escape(mid) + '"]');
    if (input && confirm('Publish this explicit award override? The audit note is required.')) post('/api/data/match-review', { match_id: mid, potm: input.value.trim(),award_override:true }, 'Player of the match saved.');
  }; });
  q('[data-approve-match]', function (b2) { b2.onclick = function () { post('/api/data/match-review', { match_id: b2.getAttribute('data-approve-match'), approved: 1 }, 'Result approved - now counts in stats and standings.'); }; });
  q('[data-unapprove]', function (b2) { b2.onclick = function () { post('/api/data/match-review', { match_id: b2.getAttribute('data-unapprove'), approved: 0 }, 'Approval removed.'); }; });
  q('[data-pub]', function (b2) { b2.onclick = function () { post('/api/data/match-review', { match_id: b2.getAttribute('data-pub'), published: parseInt(b2.getAttribute('data-pubv'), 10) }, 'Saved.'); }; });
  q('[data-more]', function (b2) { b2.onclick = function () { var el = document.getElementById(b2.getAttribute('data-more')); if (el) el.style.display = el.style.display === 'none' ? '' : 'none'; }; });
  q('[data-delmatch]', function (b2) { b2.onclick = function () { if (confirm('Delete this match record and its figures?')) post('/api/data/matches/delete', { match_id: b2.getAttribute('data-delmatch') }, 'Match deleted.'); }; });
  q('[data-correct]', function (b2) { b2.onclick = function () {
    var mid = b2.getAttribute('data-correct');
    var v = function (id) { var e = el(id + mid); return e ? e.value : ''; };
    var patch = {};
    if (v('cs-runs-') !== '') patch.batRuns = v('cs-runs-');
    if (v('cs-eruns-') !== '') patch.extraRuns = v('cs-eruns-');
    if (v('cs-etype-') !== '') patch.extraType = v('cs-etype-');
    if (v('cs-wkt-') !== '') patch.wicket = v('cs-wkt-');
    var body = { match_id: mid, innings: v('cs-inn-'), delivery: v('cs-del-'), patch: patch };
    if (S.applyCorr && S.applyCorr.mid === mid) body.correction_id = S.applyCorr.cid;
    S.applyCorr = null;
    post('/api/data/match-correct', body, 'Correction applied - scorecard and figures updated.');
  }; });
  q('[data-corr-apply]', function (b2) { b2.onclick = function () {
    var parts = b2.getAttribute('data-corr-apply').split('|');
    S.applyCorr = { cid: parts[0], mid: parts[1] };
    S.tab = 'matches'; loadTab();
  }; });
  if (S.tab === 'articles') {
    var nReason = function () { return (el('n-reason') ? el('n-reason').value.trim() : ''); };
    var nFields = function () {
      return { title: el('n-title').value.trim(), body: el('n-body').value.trim(), photo_url: el('n-photo').value.trim() };
    };
    if (el('n-save')) el('n-save').onclick = function () {
      var f = nFields();
      if (!f.title) { S.err = 'A headline is required.'; return render(); }
      var body = { title: f.title, body: f.body, photo_url: f.photo_url, reason: nReason() || 'draft saved' };
      if (S.artEdit && S.artEdit.id) body.id = S.artEdit.id;
      api('/api/data/news', 'POST', body).then(function (r) {
        if (r && r.ok) { S.msg = S.artEdit && S.artEdit.id ? 'Changes saved.' : 'Draft saved. Preview it, then publish.'; S.artEdit = null; S.artPreview = null; loadTab(); }
        else { S.err = (r && r.error) || 'Could not save.'; render(); }
      }).catch(function (e2) { S.err = e2.message || 'Could not save.'; render(); });
    };
    if (el('n-cancel')) el('n-cancel').onclick = function () { S.artEdit = null; S.artPreview = null; render(); };
    if (el('n-prevdraft')) el('n-prevdraft').onclick = function () {
      var f = nFields();
      if (!f.title) { S.err = 'A headline is required before preview.'; return render(); }
      S.artPreview = { id: S.artEdit && S.artEdit.id, title: f.title, body: f.body, photo_url: f.photo_url, published_at: Date.now(), status: 'draft' };
      render(); window.scrollTo(0, 0);
    };
    if (el('n-closeprev')) el('n-closeprev').onclick = function () { S.artPreview = null; render(); };
    q('[data-nedit]', function (b2) {
      b2.onclick = function () {
        var x = S.articles.find(function (y) { return y.id === b2.getAttribute('data-nedit'); });
        if (x) { S.artEdit = x; S.artPreview = null; render(); window.scrollTo(0, 0); }
      };
    });
    q('[data-nprev]', function (b2) {
      b2.onclick = function () {
        var x = S.articles.find(function (y) { return y.id === b2.getAttribute('data-nprev'); });
        if (x) { S.artPreview = x; render(); window.scrollTo(0, 0); }
      };
    });
    q('[data-npub]', function (b2) {
      b2.onclick = function () {
        if (!nReason()) { S.err = 'Add the reason first - publishing is recorded in history.'; return render(); }
        api('/api/data/news/publish', 'POST', { id: b2.getAttribute('data-npub'), reason: nReason() }).then(function (r) {
          if (r && r.ok) { S.msg = 'Published - live on the public page now.'; S.artPreview = null; loadTab(); }
          else { S.err = (r && r.error) || 'Could not publish.'; render(); }
        }).catch(function (e2) { S.err = e2.message || 'Could not publish.'; render(); });
      };
    });
    q('[data-nunpub]', function (b2) {
      b2.onclick = function () {
        if (!nReason()) { S.err = 'Add the reason first - unpublishing is recorded in history.'; return render(); }
        api('/api/data/news/publish', 'POST', { id: b2.getAttribute('data-nunpub'), unpublish: true, reason: nReason() }).then(function (r) {
          if (r && r.ok) { S.msg = 'Unpublished - back to a private draft.'; loadTab(); }
          else { S.err = (r && r.error) || 'Could not unpublish.'; render(); }
        }).catch(function (e2) { S.err = e2.message || 'Could not unpublish.'; render(); });
      };
    });
    q('[data-ndel]', function (b2) {
      b2.onclick = function () {
        if (!nReason()) { S.err = 'Add the reason first - deletion is recorded in history.'; return render(); }
        if (!confirm('Delete this article? It is kept in history but leaves the page.')) return;
        api('/api/data/news/delete', 'POST', { id: b2.getAttribute('data-ndel'), reason: nReason() }).then(function (r) {
          if (r && r.ok) { S.msg = 'Deleted.'; S.artPreview = null; loadTab(); }
          else { S.err = (r && r.error) || 'Could not delete.'; render(); }
        }).catch(function (e2) { S.err = e2.message || 'Could not delete.'; render(); });
      };
    });
  }
  if (el('a-add')) el('a-add').onclick = function () {
    var t = el('a-title').value.trim(); if (!t) { S.err = 'Title required'; return render(); }
    post('/api/data/announcements', { title: t, body: el('a-body').value.trim() || null }, 'Published.');
  };
  q('[data-delann]', function (b2) { b2.onclick = function () { post('/api/data/announcements', { delete: b2.getAttribute('data-delann') }, 'Deleted.'); }; });
  if(el('av-add'))el('av-add').onclick=function(){var ids=Array.from(el('av-players').selectedOptions).map(function(o){return o.value;});if(ids.length<2||ids.length>6){S.err='Choose 2 to 6 players.';return render();}if(el('av-kind').value==='potm'&&!el('av-match').value){S.err='Choose a completed published match.';return render();}post('/api/data/award-polls',{kind:el('av-kind').value,match_id:el('av-match').value,player_ids:ids},'Fan vote published. Official awards unchanged.');};
  if (el('po-add')) el('po-add').onclick = function () {
    var q2 = el('po-q').value.trim();
    var opts = el('po-opts').value.split('\n').map(function (o) { return o.trim(); }).filter(Boolean);
    if (!q2) { S.err = 'Question required'; return render(); }
    if (opts.length < 2 || opts.length > 6) { S.err = 'Enter 2 to 6 options, one per line.'; return render(); }
    post('/api/data/polls', { question: q2, options: opts }, 'Poll published.');
  };
  q('[data-pollstat]', function (b2) { b2.onclick = function () { post('/api/data/polls/status', { id: b2.getAttribute('data-pollstat'), status: b2.getAttribute('data-pollto') }, 'Saved.'); }; });
  q('[data-delpoll]', function (b2) { b2.onclick = function () { if (confirm('Delete this poll and hide its results?')) post('/api/data/polls/delete', { id: b2.getAttribute('data-delpoll') }, 'Poll deleted.'); }; });
  if (el('pg-save-rulebook')) el('pg-save-rulebook').onclick = function () { post('/api/data/content', { key: 'rulebook', body: el('pg-rulebook').value }, 'Rules published.'); };
  if (el('pa-save')) el('pa-save').onclick = function () {
    var reason = el('pa-reason').value.trim();
    if (!reason) { S.err = 'A reason is required for a points adjustment.'; return render(); }
    var delta = parseInt(el('pa-delta').value, 10);
    if (!delta) { S.err = 'Enter a non-zero whole-number points change.'; return render(); }
    post('/api/data/points/adjust', { team_id: el('pa-team').value, delta: delta, reason: reason }, 'Points adjustment recorded.');
  };
  if (el('pg-save-venue')) el('pg-save-venue').onclick = function () { post('/api/data/content', { key: 'venue', body: el('pg-venue').value }, 'Venue info published.'); };
  if (el('pg-save-vmap')) el('pg-save-vmap').onclick = function () {
    var lat = parseFloat(el('pg-vmap-lat').value), lon = parseFloat(el('pg-vmap-lon').value);
    if (!(lat >= -90 && lat <= 90) || !(lon >= -180 && lon <= 180)) { S.err = 'Latitude/longitude look wrong - check the values.'; return render(); }
    post('/api/data/content', { key: 'venue-map', body: JSON.stringify({ lat: lat, lon: lon, label: el('pg-vmap-label').value.trim() || 'Venue', exact: !!(el('pg-vmap-exact') && el('pg-vmap-exact').checked), source: 'OpenStreetMap contributors' }) }, 'Venue map published.');
  };
  if (el('pg-clear-vmap')) el('pg-clear-vmap').onclick = function () {
    if (!confirm('Remove the venue map from the public page?')) return;
    post('/api/data/content', { key: 'venue-map', body: '' }, 'Venue map removed.');
  };
}

function showSquad(teamId) {
  Promise.all([api('/api/public/team?id=' + encodeURIComponent(teamId)), api('/api/public/players'),api('/api/data/eligibility?team_id='+encodeURIComponent(teamId))]).then(function (r) {
    var squad = r[0].squad, all = r[1].players;
    var eligibility=r[2].players||[];
    var box = el('squad-' + teamId);
    if (!box) return;
    var inSquad = {}; squad.forEach(function (p) { inSquad[p.id] = true; });
    var avail = all.filter(function (p) { return !inSquad[p.id]; });
    box.innerHTML = '<div class="sub"><h4>Squad (' + squad.length + ')</h4>' +
      (squad.length ? squad.map(function (p) {
        return '<div class="row" style="flex-wrap:wrap;gap:8px"><span style="flex:1;min-width:160px"><input type="number" min="0" max="999" data-jersey="' + esc(p.id) + '" data-team="' + esc(teamId) + '" data-cap="' + (p.is_captain ? 1 : 0) + '" data-vice="' + (p.is_vice ? 1 : 0) + '" data-status="' + esc(p.status) + '" value="' + (p.jersey != null ? esc(String(p.jersey)) : '') + '" placeholder="#" style="width:52px;display:inline-block;padding:4px 6px;margin-right:6px">' +
          esc(p.name) + (p.is_captain ? ' (C)' : p.is_vice ? ' (VC)' : '') + ' <span class="dim">' + esc(p.role || '') + ' · ' + esc(p.status) + '</span></span><span style="flex:1;min-width:180px;overflow-wrap:anywhere"><small>' + esc((eligibility.filter(function(x){return x.id===p.id;})[0]||{}).reg_no||'No registration number') + ' · ' + esc(p.eligibility||'unverified') + '</small><br><button data-eligible="verified|' + esc(p.id) + '">Verify roster</button> <button data-eligible="override|' + esc(p.id) + '">Override</button> <button data-eligible="revoke|' + esc(p.id) + '">Revoke</button> <button data-sqremove="' + esc(p.id) + '" data-team="' + esc(teamId) + '">x</button></span></div>';
      }).join('') : '<p class="dim">empty</p>') +
      '<div class="row"><select id="sq-pick">' + avail.map(function (p) { return '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>'; }).join('') + '</select>' +
      '<button data-sqadd data-team="' + esc(teamId) + '">Add</button> <button data-sqlock data-team="' + esc(teamId) + '">Lock squad</button></div></div>';
    Array.prototype.forEach.call(box.querySelectorAll('[data-eligible]'),function(btn){btn.onclick=function(){
      var parts=btn.getAttribute('data-eligible').split('|');
      if(parts[0]!=='revoke'&&!confirm('I checked this player registration number against this team approved roster. Record '+parts[0]+'?'))return;
      var why=prompt('Reason / approved roster reference (required)');if(!why||why.trim().length<5)return;
      api('/api/data/eligibility','POST',{team_id:teamId,player_id:parts[1],decision:parts[0],confirm:true,reason:why.trim()}).then(function(){showSquad(teamId);}).catch(function(e){S.err=e.message;render();});
    };});
    Array.prototype.forEach.call(box.querySelectorAll('[data-sqremove]'), function (b2) {
      b2.onclick = function () { post('/api/data/squad', { team_id: teamId, remove: [b2.getAttribute('data-sqremove')] }, 'Removed.'); };
    });
    Array.prototype.forEach.call(box.querySelectorAll('[data-jersey]'), function (inp) {
      inp.onchange = function () {
        var v = inp.value.trim();
        post('/api/data/squad', { team_id: teamId, add: [{ player_id: inp.getAttribute('data-jersey'), jersey: v === '' ? null : parseInt(v, 10), is_captain: inp.getAttribute('data-cap') === '1', is_vice: inp.getAttribute('data-vice') === '1', status: inp.getAttribute('data-status') }] }, 'Jersey saved.');
      };
    });
    var addBtn = box.querySelector('[data-sqadd]');
    if (addBtn) addBtn.onclick = function () {
      var pid = box.querySelector('#sq-pick').value; if (!pid) return;
      post('/api/data/squad', { team_id: teamId, add: [{ player_id: pid }] }, 'Added to squad.');
    };
    var lockBtn = box.querySelector('[data-sqlock]');
    if (lockBtn) lockBtn.onclick = function () { if (confirm('Lock the whole squad?')) post('/api/data/squad/status', { team_id: teamId, status: 'locked' }, 'Squad locked.'); };
  });
}

api('/api/me').then(function (me) {
  S.me = me;
  if (!me || (me.role !== 'admin' && me.role !== 'manager')) { el('app').innerHTML = '<div class="wrap"><div class="card"><h3>Admin sign-in required</h3><p class="dim">Sign in with an admin account on the <a href="/">main page</a> first.</p></div></div>'; return; }
  if (me.role === 'manager') { TABS = TABS_MANAGER; S.tab = 'fixtures'; }
  loadTab();
}).catch(function () { el('app').innerHTML = '<div class="wrap"><div class="card">Could not load.</div></div>'; });
})();
