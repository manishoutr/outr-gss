/* Bijay Cup 2026 - spectator live view. Live / Results / Points table. */
var Live = (function () {
  'use strict';
  var rootEl = null, timer = null;

  var RemoteFeed = (function () {
    var snap = { matches: [], results: [] };
    var connected = false, everConnected = false;
    var skewMs = 0;
    function apply(data) {
      var mm = data.matches || {};
      snap.matches = [];
      Object.keys(mm).forEach(function (k) { if (mm[k] && mm[k].state) { mm[k].key = k; snap.matches.push(mm[k]); } });
      var rs = data.results || {};
      snap.results = Array.isArray(rs) ? rs : Object.keys(rs).map(function (k) { return rs[k]; });
      if (data.serverTime) skewMs = data.serverTime - Date.now();
    }
    /* /api/state contract: a valid fresh snapshot always carries a matches object
       (possibly empty). Anything else - HTTP error, non-JSON, off-contract JSON -
       is NOT data and must not flip the page out of the unknown/connecting state. */
    function validState(d) { return !!d && typeof d === 'object' && !Array.isArray(d) && !!d.matches && typeof d.matches === 'object' && !Array.isArray(d.matches); }
    function connect() {
      var proto = location.protocol === 'https:' ? 'wss' : 'ws';
      var ws = new WebSocket(proto + '://' + location.host + '/ws');
      ws.onopen = function () {};  /* a bare transport open proves nothing: connected stays false until a validated state payload arrives, so a reopen without data keeps the staleness pill */
      ws.onmessage = function (e) {
        try { var msg = JSON.parse(e.data); if (msg && msg.type === 'state' && validState(msg.data)) { apply(msg.data); connected = true; everConnected = true; } } catch (err) {}
      };
      ws.onclose = function () { connected = false; setTimeout(connect, 3000); };
      ws.onerror = function () { try { ws.close(); } catch (e) {} };
    }
    var pollTimer = null;
    function poll() {
      fetch('/api/state').then(function (r) { if (!r.ok) throw new Error('state ' + r.status); return r.json(); }).then(function (data) {
        if (!validState(data)) throw new Error('state shape');
        apply(data); connected = true; everConnected = true;
      }).catch(function () { connected = false; });
    }
    function start() {
      if (window.__dataSaver) {
        /* data-saver mode: no websocket, light polling every 30s instead */
        poll(); pollTimer = setInterval(poll, 30000);
        return;
      }
      fetch('/api/state').then(function (r) { if (!r.ok) throw new Error('state ' + r.status); return r.json(); }).then(function (data) {
        if (!validState(data)) throw new Error('state shape');
        apply(data); connected = true; everConnected = true; connect();
      }).catch(function () { connect(); });
    }
    return {
      start: start,
      getSnapshot: function () { return snap; },
      isConnected: function () { return connected; },
      hasData: function () { return everConnected; },
      serverNow: function () { return Date.now() + skewMs; }
    };
  })();

  var feed = RemoteFeed;
  var T = null;                 /* tournament data */
  var view = 'live';            /* live | fixtures | results | table | stats | teams | news */
  var newsCache = null, newsLoading = false;
  function loadNews() {
    if (newsLoading || newsCache) return;
    newsLoading = true;
    fetch(api('news')).then(function (r) { return r.ok ? r.json() : { articles: [] }; }).then(function (d) {
      newsCache = (d && d.articles) || [];
      newsLoading = false;
      if (view === 'news' || view === 'campusnews' || view === 'live' || view === 'tournaments') render();
    }).catch(function () { newsLoading = false; newsCache = []; });
  }
  function newsCard(a) {
    /* campus sports news card - the SAME markup the admin preview shows before publishing */
    var when = a.published_at ? new Date(a.published_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '';
    return '<div class="live-card" style="padding:0;overflow:hidden">' +
      (a.photo_url ? '<img src="' + esc(a.photo_url) + '" alt="" loading="lazy" style="width:100%;height:auto;max-height:420px;object-fit:contain;background:#0d1530;display:block" onerror="this.remove()">' : '') +
      '<div style="padding:14px 16px"><div style="font-weight:800;font-size:16px;line-height:1.35">' + esc(a.title) + '</div>' +
      (when ? '<div class="lc-sub" style="margin-top:2px">' + when + '</div>' : '') +
      (a.body ? '<div style="margin-top:8px;white-space:pre-wrap;line-height:1.5;font-size:14px">' + esc(a.body) + '</div>' : '') +
      '</div></div>';
  }
  var pub = { fixtures: null, results: null, standings: null, stats: null, teams: null, ann: null };
  var teamOpen = null, teamData = {}, playerOpen = null, playerData = {}, scOpen = null, scData = {};
  var fxMode = 'list', fxSport = '', fxTeam = '', fxStatus = '', fxDate = '', fxMonth = null, fxSelDay = null;
  var mcTabs = {};            /* match key -> active match-centre tab */
  function mcTab(key, m) { return mcTabs[key] || (m.status === 'completed' ? 'scorecard' : 'live'); }
  function mcTabStrip(key, m) {
    var cur = mcTab(key, m);
    return '<div class="mc-tabs">' + [['live', 'Live'], ['scorecard', 'Scorecard'], ['commentary', 'Commentary'], ['squads', 'Squads'], ['statistics', 'Statistics']].map(function (t) {
      return '<button class="mc-tab' + (cur === t[0] ? ' on' : '') + '" data-mctab="' + esc(key) + '|' + t[0] + '">' + t[1] + '</button>';
    }).join('') + '</div>';
  }
  function mcSquads(m) {
    return m.teams.map(function (t) {
      return '<div class="lc-card2"><div class="lc-inn">' + escn(t.name) + '</div><div class="lc-sub" style="line-height:1.9">' + (t.players || []).map(escn).join(', ') + '</div></div>';
    }).join('');
  }
  function mcStats(m) {
    var C = window.CricketEngine;
    return m.innings.map(function (inn) {
      var mst = C.matchStats(m.config, inn);
      return '<div class="lc-card2"><div class="lc-inn">' + escn(m.teams[inn.battingTeam].name) + (inn.superOver ? ' - super over' : ' - innings ' + inn.number) + '</div>' + matchStatsBlock(m, inn, mst) + '</div>';
    }).join('');
  }
  function mcTabContent(key, m) {
    var t = mcTab(key, m);
    if (t === 'scorecard') return cricketScorecard(m);
    if (t === 'commentary') return ballByBallFeed(m);
    if (t === 'squads') return mcSquads(m);
    if (t === 'statistics') return mcStats(m);
    return ''; /* live tab content supplied by caller */
  }
  /* item 155: skeleton loading placeholders */
  function skel(n) {
    var h = '';
    for (var i = 0; i < (n || 3); i++) h += '<div class="live-card sk-card"><div class="sk sk-line w40"></div><div class="sk sk-line w80"></div><div class="sk sk-line w60"></div></div>';
    return h;
  }
  function istDayKey(ms) { var d = new Date(ms + 330 * 60000); return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0'); }
  var expanded = null;          /* expanded completed-match key */
  var lastHash = null;
  var h2hA = '', h2hB = '', h2hErr = '', h2hLoading = false, h2hData = null, h2hKey = '';

  fetch('data/tournament.json').then(function (r) { return r.json(); }).then(function (d) { T = d; render(); }).catch(function () {});
  var ARCHIVE = new URLSearchParams(location.search).get('edition');
  var allEditions = null;
  fetch(api('editions')).then(function (r) { return r.ok ? r.json() : {}; }).then(function (d) {
    allEditions = ((d && d.editions) || []).filter(function (e) { return e.status === 'active'; });
    if (view === 'tournaments') { lastHash = null; render(); }
  }).catch(function () {});
  function api(p) {
    if (!ARCHIVE) return '/api/public/' + p;
    return '/api/public/' + p + (p.indexOf('?') >= 0 ? '&' : '?') + 'edition=' + encodeURIComponent(ARCHIVE);
  }
  /* item 29: match-day weather card (live view only; hidden when unavailable) */
  var weatherInfo = null;
  function paintWeather() {
    var elw = document.getElementById('lc-weather'); if (!elw) return;
    if (ARCHIVE || !weatherInfo || !weatherInfo.available) { elw.innerHTML = ''; return; }
    var c = weatherInfo.current || {};
    /* place/condition/precision are prose, not names: plain esc (escn title-cases
       words for person/team names - wrong for a weather sentence) */
    var rain = function (v) { return v == null ? '-' : v + '%'; };
    var dayRow = function (name, d) {
      if (!d) return '';
      return '<div class="wx-day"><span class="wx-dname">' + name + '</span>' +
        '<span class="wx-dtemp">' + Math.round(d.highC) + '° / ' + Math.round(d.lowC) + '°</span>' +
        '<span class="wx-drain">rain ' + rain(d.rainChancePct) + '</span></div>';
    };
    elw.innerHTML = '<div class="lc-card2 wx-card">' +
      '<div class="wx-head">Match-day weather · ' + esc(weatherInfo.place) + '</div>' +
      '<div class="wx-now"><span class="wx-temp">' + Math.round(c.tempC) + '°C</span><span class="wx-cond">' + esc(c.condition) + '</span></div>' +
      '<div class="wx-meta">Wind ' + Math.round(c.windKmh) + ' km/h · Humidity ' + Math.round(c.humidityPct) + '%</div>' +
      '<div class="wx-days">' + dayRow('Today', weatherInfo.today) + dayRow('Tomorrow', weatherInfo.tomorrow) + '</div>' +
      '<div class="wx-note">' + esc(weatherInfo.precision) + (weatherInfo.stale ? ' - last known' : '') + '</div></div>';
  }
  fetch(api('weather')).then(function (r) { return r.json(); }).then(function (d) { weatherInfo = d; paintWeather(); }).catch(function () {});
  fetch(api('bootstrap')).then(function (r) { return r.json(); }).then(function (d) {
    pub.ann = d.announcements || []; pub.teams = d.teams || []; pub.edition = d.edition || null;
    /* ?edition=<current edition> is the live view, not an archive - clear the
       archive flag so chrome and later data calls follow the live path */
    if (pub.edition && pub.edition.is_current) ARCHIVE = null;
    render(); paintArchive(); paintWeather();
  }).catch(function () {});
  fetch(api('fixtures')).then(function (r) { return r.json(); }).then(function (d) { pub.fixtures = d.fixtures; render(); }).catch(function () {});
  fetch(api('results')).then(function (r) { return r.json(); }).then(function (d) { pub.results = d.results; render(); }).catch(function () {});
  fetch(api('standings')).then(function (r) { return r.json(); }).then(function (d) { pub.standings = d; render(); }).catch(function () {});
  fetch(api('stats')).then(function (r) { return r.json(); }).then(function (d) { pub.stats = d; render(); }).catch(function () {});
  fetch(api('content?key=rulebook')).then(function (r) { return r.ok ? r.json() : { body: '' }; }).then(function (d) { pub.rulebook = d.body || ''; render(); }).catch(function () {});
  fetch(api('content?key=venue')).then(function (r) { return r.ok ? r.json() : { body: '' }; }).then(function (d) { pub.venue = d.body || ''; render(); }).catch(function () {});
  fetch(api('content?key=venue-map')).then(function (r) { return r.ok ? r.json() : { body: '' }; }).then(function (d) { try { pub.venueMap = d.body ? JSON.parse(d.body) : null; } catch (e) { pub.venueMap = null; } render(); }).catch(function () {});
  fetch(api('predictions')).then(function (r) { return r.ok ? r.json() : { predictions: {} }; }).then(function (d) { pub.predictions = d.predictions || {}; accountPredictions=d.myChoices||{};render(); }).catch(function () {});
  fetch(api('polls')).then(function (r) { return r.ok ? r.json() : { polls: [] }; }).then(function (d) { pub.polls = d.polls || []; render(); }).catch(function () {});

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  /* display-only name casing (user 20:52): each word capitalized; stored names untouched.
     Short all-caps tokens (XI, MD) and digits stay as-is. */
  function nameCase(n) {
    return String(n == null ? '' : n).split(/(\s+)/).map(function (w) {
      if (!w.trim()) return w;
      if (/^[A-Z]{2,3}$/.test(w)) return w;
      return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    }).join('');
  }
  function escn(s) { return esc(nameCase(s)); }
  function teamByName(n) {
    if (!T) return null;
    var f = T.teams.filter(function (t) { return t.name === n; });
    return f.length ? f[0] : null;
  }
  function freshness(ts) {
    if (!ts) return '';
    var s = Math.max(0, Math.round((feed.serverNow() - ts) / 1000));
    if (s < 8) return ' &middot; <span class="lc-fresh">just updated</span>';
    if (s < 60) return ' &middot; ' + s + 's ago';
    var m = Math.round(s / 60);
    if (m < 60) return ' &middot; <span class="lc-stale">' + m + 'm ago</span>';
    return ' &middot; <span class="lc-stale">' + Math.round(m / 60) + 'h ago</span>';
  }
  function ballDescribe(d, config) {
    var tags = [];
    if (d.freeHit) tags.push('free hit');
    if (d.edited) tags.push('corrected');
    var tail = tags.length ? ' <span class="lc-tag">' + tags.join(' &middot; ') + '</span>' : '';
    if (d.wicket) return 'WICKET - ' + esc(d.wicket.batsmanOut) + ' ' + esc(d.wicket.type) + tail;
    if (d.extraType === 'wide') return esc('wide' + (d.extraRuns > config.wideRuns ? ', ' + d.extraRuns + ' runs' : '')) + tail;
    if (d.extraType === 'noball') return esc('no-ball' + (d.batRuns ? ', ' + d.batRuns + ' off the bat' : '')) + tail;
    if (d.extraType === 'bye') return esc(d.extraRuns + ' bye' + (d.extraRuns === 1 ? '' : 's')) + tail;
    if (d.extraType === 'legbye') return esc(d.extraRuns + ' leg bye' + (d.extraRuns === 1 ? '' : 's')) + tail;
    if (d.extraType === 'penalty') return esc(d.extraRuns + ' penalty runs') + tail;
    if (d.batRuns === 0) return 'no run' + tail;
    if (d.batRuns === 4) return 'FOUR' + tail;
    if (d.batRuns === 6) return 'SIX' + tail;
    return esc(d.batRuns + ' run' + (d.batRuns === 1 ? '' : 's')) + tail;
  }
  /* item 9: full ball-by-ball feed generated from the recorded deliveries */
  function ballByBallFeed(m) {
    var rows = [];
    m.innings.forEach(function (inn) {
      if (!inn.deliveries || !inn.deliveries.length) return;
      rows.push('<div class="lc-feed-inn">' + escn(m.teams[inn.battingTeam].name) + (inn.superOver ? ' - super over' : ' - innings ' + inn.number) + '</div>');
      var legalInOver = {};
      var per = [];
      inn.deliveries.forEach(function (d) {
        var legal = !(d.extraType === 'penalty') && !(d.extraType === 'wide' && m.config.wideReball) && !(d.extraType === 'noball' && m.config.noBallReball);
        if (legal) legalInOver[d.over] = (legalInOver[d.over] || 0) + 1;
        per.push('<div class="lc-feed-row' + (d.wicket ? ' wkt' : '') + '"><span class="lc-feed-ob">' + (d.over - 1) + '.' + (legalInOver[d.over] || 0) + '</span> ' +
          escn(d.bowler || '?') + ' to ' + escn(d.striker || '?') + ' - ' + ballDescribe(d, m.config) + '</div>');
      });
      rows.push(per.reverse().join(''));
    });
    return rows.length ? '<div class="lc-feed">' + rows.join('') + '</div>' : '<div class="lc-sub">No balls recorded yet.</div>';
  }
  function ballLabel(d) {
    if (d.wicket) return 'W';
    if (d.extraType === 'wide') return (d.extraRuns > 1 ? (d.extraRuns - 1) : '') + 'wd';
    if (d.extraType === 'noball') return 'nb' + (d.batRuns ? d.batRuns : '');
    if (d.extraType === 'bye') return d.extraRuns + 'b';
    if (d.extraType === 'legbye') return d.extraRuns + 'lb';
    return String(d.batRuns);
  }
  function head2(sport, nameA, nameB, extraClass) {
    var tA = teamByName(nameA), tB = teamByName(nameB);
    return '<div class="lc-head"><span class="lc-sport">' + esc(sport) + '</span>' +
      (tA ? '<img class="lc-logo" src="' + esc(tA.logo) + '" alt="">' : '') +
      '<span class="lc-title">' + escn(nameA) + ' v ' + escn(nameB) + '</span>' +
      (tB ? '<img class="lc-logo" src="' + esc(tB.logo) + '" alt="">' : '') + '</div>';
  }

  /* ---------- cricket ---------- */
  function cricketResultText(m) {
    var r = m && m.result;
    if (!r || typeof r !== 'object') return 'Result unavailable - invalid recorded data';
    var line;
    if (r.type === 'tie') line = 'Match tied';
    else if (r.type === 'nr' || r.type === 'no result') line = 'No result';
    else {
      var t = Number.isInteger(r.winner) && (r.winner === 0 || r.winner === 1) && m.teams && m.teams[r.winner];
      if (!t || typeof t.name !== 'string' || !t.name.trim() || typeof r.margin !== 'string' || !r.margin.trim() || /\bundefined\b|\bnull\b/i.test(r.margin)) return 'Result unavailable - invalid recorded data';
      line = escn(t.name) + ' won by ' + esc(r.margin);
    }
    if (r.method) line += ' (' + esc(r.method) + ')';
    return line;
  }
  function recordedResultText(value) {
    var text = typeof value === 'string' ? value.trim() : '';
    return !text || /\bundefined\b|\bnull\b/i.test(text) || /^\?\s+won\b/.test(text) ? 'Result unavailable - invalid recorded data' : text;
  }
  /* Organizer-reviewed metadata is separate from immutable scoring snapshots. */
  function potmLine(value) {
    return typeof value === 'string' && value.trim() ? '<div class="lc-sub">Player of the match: ' + escn(value.trim()) + '</div>' : '';
  }
  function recordedPotm(key) {
    var row = (pub.results || []).filter(function (r) { return r.id === key; })[0];
    return row ? row.potm : null;
  }
  function currentRunRate(config, inn) {
    var balls = window.CricketEngine.legalBallCount(config, inn);
    return balls > 0 ? (window.CricketEngine.teamRuns(inn) * config.ballsPerOver / balls).toFixed(2) : '-';
  }
  function cricketCard(m, key, isHistory) {
    var C = window.CricketEngine;
    var html = '<div class="live-card' + (isHistory ? ' hist' : '') + '" data-mkey="' + esc(key) + '" data-expand="' + esc(key) + '" tabindex="0" role="button">' +
      head2('Cricket', m.teams[0].name, m.teams[1].name);
    if (m.status === 'completed' && m.result) {
      html += '<div class="lc-result">' + cricketResultText(m) + '</div>' + potmLine(recordedPotm(key)) +
        '<div class="lc-sub">' + inningsSummary(m) + '</div>' +
        '<div class="lc-status">Final' + freshness(m.updatedAt) + (isHistory ? ' &middot; tap for scorecard' : '') + ' &middot; <button class="lc-share" data-share="' + esc(key) + '">Share</button></div>';
      if (expanded === key) {
        html += mcTabStrip(key, m);
        var ct = mcTab(key, m);
        if (ct === 'live') {
          var C9 = window.CricketEngine;
          html += '<div class="lc-card2"><div class="lc-inn">' + cricketResultText(m) + '</div><div class="lc-sub">' + inningsSummary(m) + '</div>' +
            
            (m.officials && (m.officials.umpires || m.officials.referee) ? '<div class="lc-sub">' + (m.officials.umpires ? 'Umpires: ' + esc(m.officials.umpires) : '') + (m.officials.umpires && m.officials.referee ? ' · ' : '') + (m.officials.referee ? 'Referee: ' + esc(m.officials.referee) : '') + '</div>' : '') + '</div>';
        } else if (ct === 'scorecard' && !isHistory) {
          html += cricketScorecard(m);
        } else {
          html += mcTabContent(key, m);
        }
      }
      return html + '</div>';
    }
    if (!m.innings || !m.innings.length) return html + '<div class="lc-sub">' + (m.config.oversPerInnings ? m.config.oversPerInnings + '-over match &middot; ' : '') + 'Match not started</div><div class="lc-status">' + freshness(m.updatedAt) + '</div></div>';
    var inn = m.innings[m.innings.length - 1];
    var sc = C.scorecard(m.config, inn);
    var batName = escn(m.teams[inn.battingTeam].name);
    var innStatus = inn.status === 'complete' && m.status !== 'completed' ? 'Innings break' : 'Live';
    html += '<div class="lc-big">' + batName + ' ' + sc.runs + '/' + sc.wickets + '</div>' +
      '<div class="lc-sub">' + sc.overs + ' of ' + (inn.oversLimit != null ? inn.oversLimit : m.config.oversPerInnings) + ' ov · CRR ' + currentRunRate(m.config, inn);
    if (inn.number === 2) {
      var first = C.scorecard(m.config, m.innings[0]);
      var ci = C.chaseInfo ? C.chaseInfo(m) : null;
      var tgt = (ci && ci.target != null) ? ci.target : first.runs + 1;
      var need = tgt - sc.runs;
      var ballsLeft = (inn.oversLimit || m.config.oversPerInnings) * m.config.ballsPerOver - C.legalBallCount(m.config, inn);
      if (need > 0) {
        var rrr = ballsLeft > 0 ? (need / (ballsLeft / m.config.ballsPerOver)).toFixed(2) : '-';
        html += ' &middot; <span class="lc-need">need ' + need + ' off ' + ballsLeft + ' (RRR ' + rrr + ')</span>';
      }
      if (ci && ci.revised && ci.target != null) html += ' &middot; <span class="lc-need">target ' + ci.target + ' (' + esc(ci.label) + ', par ' + ci.par + (ci.interpolated ? ' - interpolated' : '') + ')</span>';
    } else if (inn.status === 'complete' && m.innings.length === 1) {
      html += ' &middot; target ' + (sc.runs + 1);
    }
    html += '</div><div class="lc-status">' + innStatus + freshness(m.updatedAt) + ' &middot; <button class="lc-share" data-share="' + esc(key) + '">Share</button></div>';
    var lb = '';
    lb += '<table class="lc-table"><tbody>';
    [['striker', inn.striker], ['nonStriker', inn.nonStriker]].forEach(function (p) {
      if (!p[1]) return;
      var st = sc.batsmen[p[1]] || { runs: 0, balls: 0 };
      lb += '<tr><td class="l">' + escn(p[1]) + (p[0] === 'striker' ? ' *' : '') + '</td><td>' + st.runs + '</td><td>(' + st.balls + ')</td></tr>';
    });
    lb += '</tbody></table>';
    if (inn.currentBowler) {
      var bw = sc.bowlers[inn.currentBowler] || { legalBalls: 0, runs: 0, wickets: 0 };
      lb += '<div class="lc-sub">' + escn(inn.currentBowler) + ' ' + bw.wickets + '/' + bw.runs +
        ' (' + Math.floor(bw.legalBalls / m.config.ballsPerOver) + '.' + (bw.legalBalls % m.config.ballsPerOver) + ')</div>';
    }
    if (inn.deliveries.length) {
      lb += '<div class="lc-balls">' + inn.deliveries.slice(-6).map(function (d) {
        var lbl = ballLabel(d);
        return '<span class="lc-ball' + (lbl === 'W' ? ' wkt' : '') + '">' + esc(lbl) + '</span>';
      }).join('') + '</div>';
    }
    if (inn.status === 'live' && inn.striker && inn.nonStriker) {
      var psh = C.partnership(m.config, inn);
      lb += '<div class="lc-sub">Partnership ' + psh.runs + ' (' + psh.balls + ')</div>';
    }
    if (sc.fallOfWickets && sc.fallOfWickets.length) {
      lb += '<div class="lc-sub">FOW: ' + sc.fallOfWickets.map(function (f) { return f.wicketNum + '-' + f.score + ' (' + escn(f.batsmanOut) + ', ' + esc(f.overStr) + ' ov)'; }).join(', ') + '</div>';
    }
    var osum = C.overSummary(m.config, inn);
    if (osum.length) {
      lb += '<div class="lc-sub">Overs: ' + osum.map(function (o) { return o.over + ': ' + o.runs + '/' + o.wickets; }).join(' &middot; ') + '</div>';
    }
    if (expanded === key) {
      html += mcTabStrip(key, m);
      var lt = mcTab(key, m);
      html += lt === 'live' ? lb : mcTabContent(key, m);
      html += '<div class="lc-sub lc-taphint">Tap to collapse</div>';
    } else {
      html += lb;
      html += '<div class="lc-sub lc-taphint">Tap for scorecard, commentary &amp; more</div>';
    }
    return html + '</div>';
  }
  function inningsSummary(m) {
    var C = window.CricketEngine;
    return m.innings.map(function (inn) {
      var sc = C.scorecard(m.config, inn);
      return escn(m.teams[inn.battingTeam].name) + ' ' + sc.runs + '/' + sc.wickets + ' (' + sc.overs + ')';
    }).join(' &middot; ');
  }
  function cricketScorecard(m) {
    var C = window.CricketEngine;
    var offLine = '';
    if (m.officials && (m.officials.umpires || m.officials.referee)) {
      var parts = [];
      if (m.officials.umpires) parts.push('Umpires: ' + esc(m.officials.umpires));
      if (m.officials.referee) parts.push('Referee: ' + esc(m.officials.referee));
      offLine = '<div class="lc-sub">' + parts.join(' · ') + '</div>';
    }
    return offLine + m.innings.map(function (inn) {
      var sc = C.scorecard(m.config, inn);
      var team = m.teams[inn.battingTeam];
      var batted = {};
      var rows = (team.players || []).map(function (name) {
        var st = sc.batsmen[name];
        if (!st) return '';
        batted[name] = 1;
        return '<tr><td class="l">' + escn(name) + '<div class="dim" style="font-size:11px">' + esc(st.out || 'not out') + '</div></td><td>' + st.runs + '</td><td>' + st.balls + '</td></tr>';
      }).join('');
      var dnb = (team.players || []).filter(function (p) { return !batted[p]; });
      var mst = C.matchStats(m.config, inn);
      var bowlers = Object.keys(sc.bowlers).map(function (b) {
        var bw = sc.bowlers[b];
        return '<tr><td class="l">' + escn(b) + '</td><td>' + Math.floor(bw.legalBalls / m.config.ballsPerOver) + '.' + (bw.legalBalls % m.config.ballsPerOver) + '</td><td>' + (mst.maidens[b] || 0) + '</td><td>' + bw.runs + '</td><td>' + bw.wickets + '</td></tr>';
      }).join('');
      return '<div class="lc-card2"><div class="lc-inn">' + escn(team.name) + ' ' + sc.runs + '/' + sc.wickets + ' (' + sc.overs + ' ov)</div>' +
        '<table class="lc-table"><thead><tr><th>Batter</th><th>R</th><th>B</th></tr></thead><tbody>' + rows + '</tbody></table>' +
        (dnb.length ? '<div class="lc-sub">Did not bat: ' + dnb.map(escn).join(', ') + '</div>' : '') +
        '<table class="lc-table"><thead><tr><th>Bowler</th><th>O</th><th>M</th><th>R</th><th>W</th></tr></thead><tbody>' + bowlers + '</tbody></table>' +
        (sc.fallOfWickets && sc.fallOfWickets.length ? '<div class="lc-sub"><b>Fall of wickets:</b> ' + sc.fallOfWickets.map(function (f) { return f.wicketNum + '-' + f.score + ' (' + escn(f.batsmanOut) + ', ' + esc(f.overStr) + ' ov)'; }).join('; ') + '</div>' : '') +
        matchStatsBlock(m, inn, mst) + '</div>';
    }).join('') + cricketSubsBlock(m);
  }

  /* item 48: substitution + participation record on the spectator scorecard */
  function cricketSubsBlock(m) {
    if (!m.subs || !m.subs.length) return '';
    return '<div class="lc-card2"><div class="lc-sub"><b>Substitutes:</b> ' + m.subs.map(function (s) {
      return escn(s.in) + ' for ' + escn(s.out) + ' (' + escn(m.teams[s.team].name) + ' - ' + escn(s.kind) + (s.over != null ? ', ov ' + s.over : '') + ')';
    }).join('; ') + '</div></div>';
  }

  /* item 61: per-innings match-stat breakdowns on the spectator scorecard */
  function matchStatsBlock(m, inn, mst) {
    var C = window.CricketEngine;
    var html = '';
    if (mst.powerplay) {
      html += '<div class="lc-sub"><b>Powerplay</b> (overs 1-' + mst.powerplay.overs + '): ' + mst.powerplay.runs + ' runs, ' + mst.powerplay.wickets + (mst.powerplay.wickets === 1 ? ' wicket' : ' wickets') + (mst.powerplay.done ? '' : ' - in progress') + '</div>';
    }
    var ex = mst.extras;
    var exParts = [];
    if (ex.wide) exParts.push('wd ' + ex.wide);
    if (ex.noball) exParts.push('nb ' + ex.noball);
    if (ex.bye) exParts.push('b ' + ex.bye);
    if (ex.legbye) exParts.push('lb ' + ex.legbye);
    if (ex.penalty) exParts.push('pen ' + ex.penalty);
    var dist = mst.runDistribution;
    html += '<div class="lc-stats">' +
      '<div class="lc-sub"><b>Over by over:</b> ' + mst.overProgression.map(function (o) { return o.over + ': ' + o.runs + '/' + o.wickets + ' (' + o.cumulative + ')'; }).join(' \u00b7 ') + '</div>' +
      '<div class="lc-sub"><b>Scoring shots:</b> 0s ' + dist[0] + ' \u00b7 1s ' + dist[1] + ' \u00b7 2s ' + dist[2] + ' \u00b7 3s ' + dist[3] + ' \u00b7 4s ' + dist[4] + ' \u00b7 5s ' + dist[5] + ' \u00b7 6s ' + dist[6] + ' \u00b7 dot-ball ' + mst.dotBallPct + '%</div>' +
      '<div class="lc-sub"><b>Extras:</b> ' + mst.extrasTotal + (exParts.length ? ' (' + exParts.join(', ') + ')' : '') + '</div>';
    if (mst.partnerships && mst.partnerships.length) {
      var best = Math.max.apply(null, mst.partnerships.map(function (p) { return p.runs; }));
      html += '<table class="lc-table"><thead><tr><th>Partnership</th><th>Pair</th><th>Runs</th><th>Balls</th></tr></thead><tbody>' +
        mst.partnerships.map(function (p) {
          var lab = p.wicket === 1 ? '1st wicket' : p.wicket === 2 ? '2nd wicket' : p.wicket === 3 ? '3rd wicket' : p.wicket + 'th wicket';
          return '<tr' + (p.runs === best ? ' class="lc-best"' : '') + '><td>' + lab + '</td><td class="l">' + escn(p.pair[0] || '?') + ' &amp; ' + escn(p.pair[1] || '?') + '</td><td>' + p.runs + '</td><td>' + p.balls + '</td></tr>';
        }).join('') + '</tbody></table>';
    }
    var rrr = C.requiredRateSeries(m, inn);
    if (rrr && rrr.series.length) {
      var maxR = Math.max.apply(null, rrr.series.map(function (x) { return x.rrr == null ? 0 : x.rrr; }).concat([1]));
      var W = 320, H = 90, bw = Math.max(8, Math.floor(W / rrr.series.length) - 4);
      var bars = rrr.series.map(function (x, i) {
        var off = x.rrr == null;
        var h = off ? 4 : Math.max(2, Math.round(x.rrr / maxR * (H - 18)));
        var bx = i * (bw + 4) + 2;
        return '<rect x="' + bx + '" y="' + (H - h) + '" width="' + bw + '" height="' + h + '" rx="2" class="lc-rrr-bar' + (off ? ' lc-rrr-end' : '') + '"></rect>' +
          (off ? '' : '<text x="' + (bx + bw / 2) + '" y="' + (H - h - 3) + '" class="lc-rrr-lbl" text-anchor="middle">' + x.rrr + '</text>') +
          '<text x="' + (bx + bw / 2) + '" y="' + (H + 10) + '" class="lc-rrr-lbl" text-anchor="middle">' + x.over + '</text>';
      }).join('');
      html += '<div class="lc-sub"><b>Required rate by over</b> (target ' + rrr.target + (m.dls && m.dls.innings2 ? ', D/L Standard Edition' : '') + '):</div>' +
        '<svg class="lc-rrr" viewBox="0 0 ' + W + ' ' + (H + 14) + '" role="img" aria-label="Required run rate by over">' + bars + '</svg>';
    }
    var batters = Object.keys(mst.batterVsBowler);
    var bowlers = [];
    batters.forEach(function (bt) { Object.keys(mst.batterVsBowler[bt]).forEach(function (bw) { if (bowlers.indexOf(bw) < 0) bowlers.push(bw); }); });
    if (batters.length && bowlers.length) {
      html += '<table class="lc-table"><thead><tr><th>Batter v bowler</th>' + bowlers.map(function (b) { return '<th>' + escn(b) + '</th>'; }).join('') + '</tr></thead><tbody>' +
        batters.map(function (bt) {
          return '<tr><td class="l">' + escn(bt) + '</td>' + bowlers.map(function (bw) {
            var c = mst.batterVsBowler[bt][bw];
            return '<td>' + (c ? c.runs + '/' + c.balls : '-') + '</td>';
          }).join('') + '</tr>';
        }).join('') + '</tbody></table>';
    }
    return html + '</div>';
  }

  /* ---------- badminton ---------- */
  function badmintonCard(m, key, isHistory) {
    var sc = window.BadmintonEngine.score(m);
    var html = '<div class="live-card' + (isHistory ? ' hist' : '') + '" data-mkey="' + esc(key) + '">' +
      head2('Badminton', m.sides[0].name, m.sides[1].name);
    if (m.status === 'completed') {
      return html + '<div class="lc-result">' + escn(m.sides[m.winner].name) + ' won ' + sc.games[0] + '-' + sc.games[1] + '</div>' +
        '<div class="lc-status">Final' + freshness(m.updatedAt) + ' &middot; <button class="lc-share" data-share="' + esc(key) + '">Share</button></div></div>';
    }
    return html + '<div class="lc-big">' + m.current[0] + ' : ' + m.current[1] + '</div>' +
      '<div class="lc-sub">Games ' + sc.games[0] + ' - ' + sc.games[1] + ' &middot; serving: ' + escn(m.sides[m.server].name) + '</div>' +
      '<div class="lc-status">Live' + freshness(m.updatedAt) + ' &middot; <button class="lc-share" data-share="' + esc(key) + '">Share</button></div></div>';
  }

  /* module-sport cards (volleyball, table tennis, basketball, kabaddi, kho kho):
     computed inline from state - no engine dependency on the spectator page */
  function moduleCard(m, key, isHistory, sport) {
    var label = MODULE_SPORTS[sport] || sport;
    var a = m.sides[0].name, b = m.sides[1].name;
    var html = '<div class="live-card' + (isHistory ? ' hist' : '') + '" data-mkey="' + esc(key) + '">' +
      head2(label, a, b);
    var done = m.status === 'completed';
    var wname = (typeof m.winner === 'number' && m.sides[m.winner]) ? m.sides[m.winner].name : null;
    var big = '', sub = '', finalLine = '';
    if (sport === 'volleyball' || sport === 'tabletennis') {
      var won = [0, 0];
      (m.games || []).forEach(function (g) { if (g && typeof g.winner === 'number') won[g.winner] += 1; });
      var noun = sport === 'tabletennis' ? 'Games' : 'Sets';
      big = (m.current ? m.current[0] : 0) + ' : ' + (m.current ? m.current[1] : 0);
      sub = noun + ' ' + won[0] + ' - ' + won[1] + ((m.games || []).length ? ' · ' + m.games.map(function (g) { return g.score[0] + '-' + g.score[1]; }).join('  ') : '');
      finalLine = (wname ? escn(wname) + ' won ' + won[m.winner] + '-' + won[m.winner === 0 ? 1 : 0] : 'Match tied');
    } else if (sport === 'basketball') {
      var per = m.period > m.config.quarters ? 'OT' + (m.period - m.config.quarters) : 'Q' + m.period;
      big = m.score[0] + ' : ' + m.score[1];
      sub = per;
      finalLine = (wname ? escn(wname) + ' won ' + m.score[m.winner] + '-' + m.score[m.winner === 0 ? 1 : 0] : 'Match tied');
    } else if (sport === 'kabaddi') {
      big = m.score[0] + ' : ' + m.score[1];
      sub = 'Half ' + m.half + ' of ' + m.config.halves;
      finalLine = (wname ? escn(wname) + ' won ' + m.score[m.winner] + '-' + m.score[m.winner === 0 ? 1 : 0] : 'Match tied ' + m.score[0] + '-' + m.score[1]);
    } else { /* khokho */
      big = m.scores[0] + ' : ' + m.scores[1];
      sub = 'Turn ' + Math.min(m.turn, m.config.turns) + ' of ' + m.config.turns;
      finalLine = (wname ? escn(wname) + ' won ' + m.scores[m.winner] + '-' + m.scores[m.winner === 0 ? 1 : 0] : 'Match tied ' + m.scores[0] + '-' + m.scores[1]);
    }
    if (done) {
      return html + '<div class="lc-result">' + finalLine + '</div>' +
        '<div class="lc-status">Final' + freshness(m.updatedAt) + ' &middot; <button class="lc-share" data-share="' + esc(key) + '">Share</button></div></div>';
    }
    return html + '<div class="lc-big">' + big + '</div>' +
      '<div class="lc-sub">' + sub + '</div>' +
      '<div class="lc-status">Live' + freshness(m.updatedAt) + ' &middot; <button class="lc-share" data-share="' + esc(key) + '">Share</button></div></div>';
  }

  function resultCard(r) {
    var labels = { carrom: 'Carrom', chess: 'Chess' };
    var line, detail = '';
    if (r.sport === 'chess') {
      line = esc(r.outcome);
      var extras = [];
      if (r.white === 'A' || r.white === 'B') extras.push(esc(r.white === 'A' ? r.a : r.b) + ' played White');
      if (r.round != null && r.round !== '') extras.push('Round ' + esc(String(r.round).slice(0, 20)));
      if (extras.length) detail = '<div class="dim" style="font-size:12px;margin-top:4px">' + extras.join(' \u00b7 ') + '</div>';
    }
    else if (!/won/.test(String(r.scoreA))) line = esc(r.a) + ' ' + esc(r.scoreA) + ' - ' + esc(r.scoreB) + ' ' + esc(r.b);
    else line = esc(r.a) + ' won ' + esc(r.scoreA) + '-' + esc(r.scoreB);
    /* optional board-wise carrom detail recorded by the scorer (catalogue 63).
       Malformed boards (older/malformed state) must never break the whole
       Results view: non-array ignored, invalid rows dropped keeping their
       original board numbers (a dropped Board 1 must not relabel Board 2 as 1).
       Every recorded valid board renders - no silent truncation of an existing
       larger record; the 20-board cap is an entry-side bound only. */
    if (r.sport !== 'chess' && Array.isArray(r.boards)) {
      var brows = [];
      r.boards.forEach(function (bd, i) {
        if (bd && typeof bd === 'object' && bd.a != null && bd.b != null &&
          isFinite(Number(bd.a)) && isFinite(Number(bd.b))) brows.push({ n: i + 1, bd: bd });
      });
      if (brows.length) {
        detail = '<div class="dim" style="font-size:12px;margin-top:4px">' + brows.map(function (row) {
          var bd = row.bd;
          var penA = bd.penA != null && isFinite(Number(bd.penA)) ? String(bd.penA) : '';
          var penB = bd.penB != null && isFinite(Number(bd.penB)) ? String(bd.penB) : '';
          var hasPen = (penA !== '' && penA !== '0') || (penB !== '' && penB !== '0');
          return 'Board ' + row.n + ': ' + esc(String(bd.a)) + '-' + esc(String(bd.b)) + (hasPen ? ' (pen ' + esc(penA || '0') + '-' + esc(penB || '0') + ')' : '');
        }).join(' \u00b7 ') + '</div>';
      }
    }
    return '<div class="live-card"><div class="lc-head"><span class="lc-sport">' + (labels[r.sport] || esc(r.sport)) + '</span>' +
      '<span class="lc-title">' + esc(r.a) + ' v ' + esc(r.b) + '</span></div>' +
      '<div class="lc-result">' + line + '</div>' + detail + '</div>';
  }

  /* ---------- points table (cricket) ---------- */
  function tableView() {
    if (!pub.standings) return skel(2);
    if (pub.standings && pub.standings.table && pub.standings.table.length) {
      var st = pub.standings;
      var row = function (x) {
        return '<tr><td class="l">' + (teamLogo(x.team_id) ? '<img class="pt-logo" src="' + esc(teamLogo(x.team_id)) + '" alt=""> ' : '') + esc(x.team) + '</td>' +
          '<td>' + x.p + '</td><td>' + x.w + '</td><td>' + x.l + '</td><td>' + x.t + '</td><td>' + x.nr + '</td>' +
          '<td class="pt-pts">' + x.pts + (x.adj ? '*' : '') + '</td><td>' + (x.nrr >= 0 ? '+' : '') + x.nrr.toFixed(3) + '</td></tr>';
      };
      var head = '<table class="lc-table pt"><thead><tr><th>Team</th><th>P</th><th>W</th><th>L</th><th>T</th><th>NR</th><th>Pts</th><th>NRR</th></tr></thead><tbody>';
      var pools = {};
      st.table.forEach(function (x) { var p = ((pub.teams || []).filter(function (t) { return t.id === x.team_id; })[0] || {}).pool || '-'; (pools[p] || (pools[p] = [])).push(x); });
      var h = Object.keys(pools).sort().map(function (p) {
        return '<div class="live-card"><div class="lc-title" style="margin-bottom:6px">Pool ' + esc(p) + '</div>' + head + pools[p].map(row).join('') + '</tbody></table></div>';
      }).join('');
      var anyAdj = st.table.some(function (x) { return x.adj; });
      var TB_LABEL = { nrr: 'net run rate', wins: 'wins' };
      var tbNote = (st.tiebreakers || []).map(function (k) { return TB_LABEL[k]; }).filter(Boolean);
      return h + '<p class="lc-note">Approved pool matches' + (anyAdj ? ' · * includes an organizer points adjustment' : '') + (tbNote.length ? ' · ties: points, then ' + tbNote.join(', then ') : '') + '</p>' +
        (pub.rulebook ? '<div class="live-card"><div class="lc-title" style="margin-bottom:4px">Tournament rules</div><div class="lc-sub" style="white-space:pre-line">' + esc(pub.rulebook) + '</div></div>' : '<div class="lc-note">Tournament rules will be published here.</div>');
    }
    /* standings come only from the server for this edition. The bundled static
       tournament file is demo content: never present it as a points table. */
    return '<div class="live-empty">Points table builds as approved pool matches are completed.</div>';
  }

  /* ---------- public data views ---------- */
  function teamName(id) {
    var t = (pub.teams || []).filter(function (x) { return x.id === id; })[0];
    return t ? t.name+(t.withdrawn?' (withdrawn)':'') : (id || 'TBD');
  }
  function teamLogo(id) {
    var t = (pub.teams || []).filter(function (x) { return x.id === id; })[0];
    return t && t.logo ? t.logo : '';
  }
  function fmtWhen(ms) {
    if (!ms) return 'Time TBD';
    var d = new Date(ms);
    return d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }) + ' · ' +
      d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }) + ' IST';
  }
  var accountPredictions={};
  function myPredictions() { return accountPredictions; }
  /* item 137: unofficial fan predictions. Shown only when both teams are
     known; votes lock when the match leaves 'upcoming'. Matchup card: real team
     logos (broken/missing logos hide via the global image fallback), VS layout,
     split result bar; percentages are computed from actual votes only. */
  function predictionBlock(f) {
    if (!f.team_a || !f.team_b || ARCHIVE) return '';
    var counts = (pub.predictions || {})[f.id] || {};
    var a = counts[f.team_a] || 0, b = counts[f.team_b] || 0, total = a + b;
    var mine = myPredictions()[f.id];
    /* locked when status leaves upcoming OR the scheduled start has passed (server enforces both) */
    var open = (f.status || 'upcoming') === 'upcoming' && (!f.starts_at || f.starts_at > Date.now());
    /* keep closed fixtures uncluttered: only show when there is something to say */
    if (!open && !total && !mine) return '';
    var logoA = teamLogo(f.team_a), logoB = teamLogo(f.team_b);
    /* missing or broken logo -> initials chip derived from the real team name
       (data-chip lets the global image-error handler swap a broken img for it) */
    var chipOf = function (id) {
      var nm = teamName(id), ini = nm.split(/\s+/).map(function (w) { return w.charAt(0); }).join('').slice(0, 2).toUpperCase();
      return '<span class="fxp-chip">' + esc(ini || '?') + '</span>';
    };
    var imgA = logoA ? '<img src="' + esc(logoA) + '" alt="" data-chip="' + esc(teamName(f.team_a)) + '">' : chipOf(f.team_a);
    var imgB = logoB ? '<img src="' + esc(logoB) + '" alt="" data-chip="' + esc(teamName(f.team_b)) + '">' : chipOf(f.team_b);
    var nameA = escn(teamName(f.team_a)), nameB = escn(teamName(f.team_b));
    var h = '<div class="fx-pred"><div class="fxp-label">Fan prediction</div>';
    if (open && !mine) {
      h += '<div class="fxp-row">' +
        '<button class="fxp-side" data-predict="' + esc(f.id) + ':' + esc(f.team_a) + '">' + imgA + '<span class="fxp-name">' + nameA + '</span><span class="fxp-tap">Tap to pick</span></button>' +
        '<div class="fxp-vs">VS</div>' +
        '<button class="fxp-side" data-predict="' + esc(f.id) + ':' + esc(f.team_b) + '">' + imgB + '<span class="fxp-name">' + nameB + '</span><span class="fxp-tap">Tap to pick</span></button></div>' +
        '<div class="fxp-count">' + total + ' prediction' + (total === 1 ? '' : 's') + ' so far</div>' + (predErrs[f.id] ? '<div class="fxp-count" style="color:#e08080">' + esc(predErrs[f.id]) + '</div>' : '');
    } else {
      var pa = total ? Math.round(100 * a / total) : 0, pb = total ? 100 - pa : 0;
      h += '<div class="fxp-row">' +
        '<div class="fxp-side fxp-res' + (mine === f.team_a ? ' picked' : '') + '">' + imgA + '<span class="fxp-name">' + nameA + (mine === f.team_a ? ' \u2713' : '') + '</span><span class="fxp-pct">' + pa + '%</span></div>' +
        '<div class="fxp-vs">VS</div>' +
        '<div class="fxp-side fxp-res' + (mine === f.team_b ? ' picked' : '') + '">' + imgB + '<span class="fxp-name">' + nameB + (mine === f.team_b ? ' \u2713' : '') + '</span><span class="fxp-pct">' + pb + '%</span></div></div>' +
        '<div class="fxp-bars"><div class="fxp-bar-a" style="width:' + pa + '%"></div><div class="fxp-bar-b" style="width:' + pb + '%"></div></div>' +
        '<div class="fxp-count">' + (open ? (mine ? 'Your prediction is in' : 'Tap a team to predict') : 'Predictions closed') + ' &middot; ' + total + ' total</div>';
    }
    return h + '</div>';
  }
  var predErrs = {};
  function castPrediction(fid, pick) {
    delete predErrs[fid];
    fetch('/api/public/predictions/vote', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fixture_id: fid, pick: pick }) })
      .then(function (r) { return r.text().then(function (t) { var d = null; try { d = JSON.parse(t); } catch (e) {} return { ok: r.ok, d: d, raw: t }; }); })
      .then(function (res) {
        if (res.ok && res.d && res.d.counts) {
          pub.predictions = pub.predictions || {};
          pub.predictions[fid] = res.d.counts;
          var votes = myPredictions(); votes[fid] = res.d.choice||pick;

        } else {
          predErrs[fid] = (res.d && res.d.error) || (res.raw && res.raw.length < 140 ? res.raw : 'Prediction not recorded - try again.');
        }
        render();
      }).catch(function () { predErrs[fid] = 'No connection - your prediction was not recorded. Try again when you are back online.'; render(); });
  }
  function fixtureCard(f) {
    var statusChip = f.status !== 'upcoming' ? ' <span class="fx-status fx-' + esc(f.status) + '">' + esc(f.status) + '</span>' : '';
    return '<div data-fixture-id="' + esc(f.id) + '" class="live-card"><div class="lc-head"><span class="lc-sport">' + esc(f.sport) + '</span>' +
      '<span class="lc-title">' + esc(f.stage) + (f.pool ? ' · Pool ' + esc(f.pool) : '') + statusChip + '</span></div>' +
      '<div class="lc-result" style="font-size:15px">' + esc(f.label || (teamName(f.team_a) + ' v ' + teamName(f.team_b))) + '</div>' +
      '<div class="lc-sub">' + (f.starts_at ? fmtWhen(f.starts_at) : (f.date_label ? esc(f.date_label) + ' · time to be announced' : 'Time TBD')) + (f.venue_area ? ' · ' + esc(f.venue_area) : '') + '</div>' +
      predictionBlock(f) + '</div>';
  }
  function fixturesView() {
    if (!pub.fixtures) return skel(3);
    if (!pub.fixtures.length) return '<div class="live-empty">Fixtures will be published here.</div>';
    var all = pub.fixtures;
    var sports = [], statuses = [];
    all.forEach(function (f) { if (sports.indexOf(f.sport) === -1) sports.push(f.sport); var st = f.status || 'upcoming'; if (statuses.indexOf(st) === -1) statuses.push(st); });
    var opts = function (list, cur, anyLabel) {
      return '<option value="">' + anyLabel + '</option>' + list.map(function (v) { return '<option value="' + esc(v) + '"' + (cur === v ? ' selected' : '') + '>' + esc(v) + '</option>'; }).join('');
    };
    var teamOpts = '<option value="">All teams</option>' + (pub.teams || []).map(function (t) { return '<option value="' + esc(t.id) + '"' + (fxTeam === t.id ? ' selected' : '') + '>' + escn(t.name) + '</option>'; }).join('');
    var toolbar = '<div class="fx-toolbar">' +
      '<div class="fx-modes"><button class="fx-mode' + (fxMode === 'list' ? ' on' : '') + '" data-fxmode="list">List</button><button class="fx-mode' + (fxMode === 'calendar' ? ' on' : '') + '" data-fxmode="calendar">Calendar</button></div>' +
      '<div class="fx-filters">' +
      '<select data-fxf="sport">' + opts(sports, fxSport, 'All sports') + '</select>' +
      '<select data-fxf="team">' + teamOpts + '</select>' +
      '<select data-fxf="status">' + opts(statuses, fxStatus, 'Any status') + '</select>' +
      '<input type="date" data-fxf="date" value="' + esc(fxDate) + '">' +
      ((fxSport || fxTeam || fxStatus || fxDate) ? '<button class="fx-clear" data-fxmode="clear">Clear</button>' : '') +
      '</div></div>';
    var filtered = all.filter(function (f) {
      if (fxSport && f.sport !== fxSport) return false;
      if (fxTeam && f.team_a !== fxTeam && f.team_b !== fxTeam) return false;
      if (fxStatus && (f.status || 'upcoming') !== fxStatus) return false;
      if (fxDate && istDayKey(f.starts_at) !== fxDate) return false;
      return true;
    });
    var body;
    if (fxMode === 'calendar') {
      var byDay = {};
      filtered.forEach(function (f) { if (!f.starts_at) return; var k = istDayKey(f.starts_at); (byDay[k] = byDay[k] || []).push(f); });
      var days = Object.keys(byDay).sort();
      if (!fxMonth) fxMonth = istDayKey(Date.now()).slice(0, 7);
      var y = parseInt(fxMonth.slice(0, 4), 10), mo = parseInt(fxMonth.slice(5, 7), 10);
      var first = new Date(Date.UTC(y, mo - 1, 1));
      var startDow = first.getUTCDay();
      var nDays = new Date(Date.UTC(y, mo, 0)).getUTCDate();
      var monthLabel = first.toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
      var todayK = istDayKey(Date.now());
      var cells = '';
      ['S', 'M', 'T', 'W', 'T', 'F', 'S'].forEach(function (d) { cells += '<div class="fx-dow">' + d + '</div>'; });
      for (var i = 0; i < startDow; i++) cells += '<div class="fx-day empty"></div>';
      for (var dnum = 1; dnum <= nDays; dnum++) {
        var k = fxMonth + '-' + String(dnum).padStart(2, '0');
        var has = byDay[k] ? byDay[k].length : 0;
        cells += '<div class="fx-day' + (has ? ' has' : '') + (fxSelDay === k ? ' sel' : '') + (todayK === k ? ' today' : '') + '"' + (has ? ' data-fxday="' + k + '"' : '') + '>' + dnum + (has ? '<span class="fx-dot">' + has + '</span>' : '') + '</div>';
      }
      var detail = '';
      if (fxSelDay && byDay[fxSelDay]) {
        detail = '<div class="lc-title" style="margin:10px 0 6px">' + new Date(Date.UTC(y, mo - 1, parseInt(fxSelDay.slice(8, 10), 10))).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }) + '</div>' + byDay[fxSelDay].map(fixtureCard).join('');
      } else if (fxSelDay) {
        detail = '<div class="live-empty">No fixtures on this day.</div>';
      } else {
        detail = '<div class="lc-note" style="margin-top:8px">Tap a highlighted day to see its fixtures.</div>';
      }
      body = '<div class="live-card"><div class="fx-calhead"><button class="fx-mode" data-fxmonth="prev">&larr;</button><span class="lc-title">' + monthLabel + '</span><button class="fx-mode" data-fxmonth="next">&rarr;</button></div>' +
        '<div class="fx-cal">' + cells + '</div></div>' + detail;
    } else {
      body = (filtered.length ? filtered.map(fixtureCard).join('') : '<div class="live-empty">No fixtures match these filters.</div>');
    }
    /* item 30: venue map card. Coordinates come from organizer config
       (default: OUTR campus per OpenStreetMap); the source stays cited. */
    var vmapHtml = '';
    if (pub.venueMap && typeof pub.venueMap.lat === 'number' && typeof pub.venueMap.lon === 'number' &&
        pub.venueMap.lat >= -90 && pub.venueMap.lat <= 90 && pub.venueMap.lon >= -180 && pub.venueMap.lon <= 180) {
      var vlat = pub.venueMap.lat, vlon = pub.venueMap.lon, dd = 0.008;
      var embed = 'https://www.openstreetmap.org/export/embed.html?bbox=' + (vlon - dd) + ',' + (vlat - dd) + ',' + (vlon + dd) + ',' + (vlat + dd) + '&layer=mapnik&marker=' + vlat + ',' + vlon;
      var osmLink = 'https://www.openstreetmap.org/?mlat=' + vlat + '&mlon=' + vlon + '#map=17/' + vlat + '/' + vlon;
      vmapHtml = '<div class="live-card"><div class="lc-title" style="margin-bottom:4px">' + esc(pub.venueMap.label || 'Venue map') + '</div>' +
        '<iframe title="Venue map" src="' + embed + '" style="width:100%;height:280px;border:0;border-radius:10px" loading="lazy" referrerpolicy="no-referrer"></iframe>' +
        (pub.venueMap.exact ? '' : '<div class="lc-sub" style="margin-top:6px"><b>Campus location, not the exact playing ground.</b></div>') +
        '<div class="lc-sub" style="margin-top:6px"><a href="' + osmLink + '" target="_blank" rel="noopener">' + (pub.venueMap.exact ? 'Open in OpenStreetMap for directions' : 'Open campus area in OpenStreetMap') + '</a>' +
        ' <span class="dim">&middot; Map data (c) ' + esc(pub.venueMap.source || 'OpenStreetMap contributors') + '</span></div></div>';
    }
    return toolbar + body + (pub.venue ? '<div class="live-card"><div class="lc-title" style="margin-bottom:4px">Venue</div><div class="lc-sub" style="white-space:pre-line">' + esc(pub.venue) + '</div></div>' : '') + vmapHtml;
  }
  function awardRow(label, a, fmt) {
    if (!a) return '';
    return '<div class="aw-card"><div class="aw-label">' + esc(label) + '</div><div class="aw-name">' + escn(a.name) + '</div><div class="aw-val">' + esc(fmt(a)) + '</div></div>';
  }
  function h2hCard() {
    var teams = (pub.teams || []).slice().sort(function (x, y) { return String(x.name).localeCompare(String(y.name)); });
    var opts = function (sel) {
      return '<option value="">Choose team</option>' + teams.map(function (t) {
        return '<option value="' + esc(t.id) + '"' + (sel === t.id ? ' selected' : '') + '>' + escn(t.name) + '</option>';
      }).join('');
    };
    var h = '<div class="live-card"><div class="lc-title" style="margin-bottom:6px">Head to head</div>' +
      '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">' +
      '<select data-h2h="a" aria-label="First team" style="flex:1;min-width:130px;background:var(--navy2);border:1px solid var(--line);border-radius:8px;padding:8px 10px;color:var(--text);font-size:14px">' + opts(h2hA) + '</select>' +
      '<span class="dim" style="font-size:12px">vs</span>' +
      '<select data-h2h="b" aria-label="Second team" style="flex:1;min-width:130px;background:var(--navy2);border:1px solid var(--line);border-radius:8px;padding:8px 10px;color:var(--text);font-size:14px">' + opts(h2hB) + '</select>' +
      '<button class="lc-btn" data-h2h-go="1">Compare</button></div>';
    if (h2hErr) h += '<div class="lc-sub" style="color:#e57373;margin-top:6px">' + esc(h2hErr) + '</div>';
    if (h2hLoading) h += '<div class="lc-sub" style="margin-top:8px">Comparing...</div>';
    if (h2hData && !h2hLoading) {
      var d = h2hData;
      if (!d.played) {
        h += '<div class="dim" style="font-size:11px;margin-top:6px">' + esc(d.note) + '</div>';
        h += '<div class="lc-sub" style="margin-top:8px">No approved meetings between ' + escn(d.a.name) + ' and ' + escn(d.b.name) + ' yet.</div>';
      } else {
        h += '<div style="display:flex;align-items:center;gap:10px;margin-top:10px;text-align:center">' +
          '<div style="flex:1"><div style="font-size:22px;font-weight:800;color:var(--gold)">' + d.a_wins + '</div><div class="lc-sub">' + escn(d.a.name) + '</div>' + (d.a_pct !== null ? '<div class="dim" style="font-size:12px">' + d.a_pct + '%</div>' : '') + '</div>' +
          '<div class="dim" style="font-size:12px">of ' + d.played + '<br>meeting' + (d.played === 1 ? '' : 's') + (d.other ? '<br>' + d.other + ' tied/no result/unresolved' : '') + '</div>' +
          '<div style="flex:1"><div style="font-size:22px;font-weight:800;color:var(--gold)">' + d.b_wins + '</div><div class="lc-sub">' + escn(d.b.name) + '</div>' + (d.b_pct !== null ? '<div class="dim" style="font-size:12px">' + d.b_pct + '%</div>' : '') + '</div></div>';
        h += '<div class="dim" style="font-size:11px;margin-top:6px">' + esc(d.note) + (d.has_more ? ' Older meetings are not included.' : '') + '</div>';
        h += d.meetings.map(function (m) {
          return '<div class="prow"><span class="dim" style="font-size:12px">' + (m.completed_at ? new Date(m.completed_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '-') + ' · ' + esc(m.sport) + '</span>' +
            '<span style="font-size:13px">' + esc(m.result || '-') + '</span></div>';
        }).join('');
      }
    }
    return h + '</div>';
  }
  function statsView() {
    var h2h = h2hCard();
    var d = pub.stats;
    if (!d) return h2h + skel(2);
    if (!(d.batting || []).length && !(d.bowling || []).length) return h2h + '<div class="live-empty">Statistics build up as approved matches are completed.</div>';
    var aw = d.awards || {};
    var h = '<div class="lc-title" style="margin:4px 0 6px">Statistical leaders</div><div class="aw-grid">' +
      awardRow('Most Runs', aw.topScorer, function (a) { return a.runs + ' runs'; }) +
      awardRow('Highest Score', aw.highestScore, function (a) { return a.runs + ' (' + a.balls + ')'; }) +
      awardRow('Most Sixes', aw.mostSixes, function (a) { return a.sixes; }) +
      awardRow('Most Fours', aw.mostFours, function (a) { return a.fours; }) +
      awardRow('Most Twos', aw.mostTwos, function (a) { return a.twos; }) +
      awardRow('Most Ones', aw.mostOnes, function (a) { return a.ones; }) +
      awardRow('Most Wickets', aw.mostWickets, function (a) { return a.wkts + ' wkts'; }) +
      awardRow('Best Batting Figures', aw.highestScore, function (a) { return a.runs + ' (' + a.balls + ')'; }) +
      awardRow('Best Bowling Figures', aw.bestBowlingFigure, function (a) { return a.wickets + '/' + a.runs; }) +
      '</div>';
    h += '<div class="live-card"><div class="lc-title" style="margin-bottom:6px">Batting</div>' +
      '<table class="lc-table"><thead><tr><th class="l">Player</th><th>Inns</th><th>Runs</th><th>HS</th><th>Avg</th><th>SR</th><th>4s</th><th>6s</th></tr></thead><tbody>' +
      (d.batting || []).slice(0, 15).map(function (r) {
        return '<tr><td class="l">' + pstar(r.name) + ' ' + escn(r.name) + '</td><td>' + r.inns + '</td><td><b>' + r.runs + '</b></td><td>' + r.hs + '</td><td>' + r.avg + '</td><td>' + r.sr + '</td><td>' + r.fours + '</td><td>' + r.sixes + '</td></tr>';
      }).join('') + '</tbody></table></div>';
    h += '<div class="live-card"><div class="lc-title" style="margin-bottom:6px">Bowling</div>' +
      '<table class="lc-table"><thead><tr><th class="l">Player</th><th>O</th><th>Runs</th><th>Wkts</th><th>Econ</th><th>Dots</th></tr></thead><tbody>' +
      (d.bowling || []).slice(0, 15).map(function (r) {
        return '<tr><td class="l">' + pstar(r.name) + ' ' + escn(r.name) + '</td><td>' + r.overs + '</td><td>' + r.runs + '</td><td><b>' + r.wkts + '</b></td><td>' + r.econ + '</td><td>' + r.dots + '</td></tr>';
      }).join('') + '</tbody></table></div>';
    h += '<p class="lc-note">' + esc(d.criteria.note) + ' Official tournament awards (Best Batsman, Best Bowler, Player of the Tournament) are announced by the organizers, not auto-computed.</p>';
    return h2h + h;
  }
  function teamPerformanceView(d) {
    if (!d) return '<div class="lc-sub">Team performance unavailable.</div>';
    var t = d.totals || {}, st = d.standing;
    var h = '<div class="lc-card2"><div class="lc-inn">Team performance</div>' +
      '<div class="lc-sub">' + esc(t.played || 0) + ' played · ' + esc(t.wins || 0) + ' wins · ' + esc(t.losses || 0) + ' losses</div>' +
      '<div class="lc-sub">' + esc(t.ties || 0) + ' ties · ' + esc(t.no_results || 0) + ' no results' + (t.unavailable ? ' · ' + esc(t.unavailable) + ' outcomes unavailable' : '') + '</div>';
    h += st ? '<div class="lc-sub" style="margin-top:8px">Cricket · Pool ' + esc(st.pool) + ' · ' + esc(st.points) + ' points · Table position ' + esc(st.position) + ' of ' + esc(st.teams) + '</div><div class="dim" style="font-size:11px">' + esc(st.note) + '</div>' : '<div class="lc-sub" style="margin-top:8px">No unambiguous cricket pool table position available.</div>';
    h += '<div class="lc-inn" style="margin-top:12px">Previous results</div>';
    h += (d.history || []).length ? d.history.map(function (m) {
      return '<div class="prow"><span>' + esc(m.sport) + (m.match_type === 'practice' ? ' · Practice' : '') + '</span><span class="dim">' + esc(fmtWhen(m.completed_at)) + '</span></div><div class="lc-sub">' + esc(recordedResultText(m.result)) + '</div>';
    }).join('') : '<div class="lc-sub">No approved, published completed matches linked to this team yet.</div>';
    return h + '<div class="dim" style="font-size:11px;margin-top:8px">' + esc(d.note) + '</div></div>';
  }
  function teamsView() {
    if (playerOpen && playerData[playerOpen]) {
      var pd = playerData[playerOpen];
      var bt = pd.stats.batting || {}, bw = pd.stats.bowling || {};
      var hist = (pd.history || []).map(function (h) {
        var bits = [];
        if (h.bat) bits.push(h.bat.runs + ' (' + h.bat.balls + ')');
        if (h.bowl) bits.push(h.bowl.wickets + '/' + h.bowl.runs + ' (' + Math.floor(h.bowl.legal_balls / 6) + '.' + (h.bowl.legal_balls % 6) + ')');
        return '<div class="prow"><span class="dim" style="font-size:12px">' + (h.completed_at ? new Date(h.completed_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '-') + (h.match_type === 'practice' ? ' · Practice' : '') + (h.approved === false && h.match_type !== 'practice' ? ' · Awaiting approval' : '') + '</span>' +
          '<span style="font-size:13px">' + esc(bits.join(' · ') || '-') + '</span></div>' +
          (h.result ? '<div class="dim" style="font-size:11px;margin:-4px 0 6px">' + esc(h.result) + '</div>' : '');
      }).join('');
      var aw = (pd.awards || []).map(function (a) {
        return '<div class="prow"><span style="font-size:13px">Player of the Match</span><span class="dim" style="font-size:12px">' + (a.completed_at ? new Date(a.completed_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '-') + '</span></div>';
      }).join('');
      return '<button class="ghost" data-back-team="' + esc(teamOpen || '') + '">&larr; Back</button>' +
        '<div class="live-card"><div style="display:flex;align-items:center;gap:12px">' +
        (pd.player.photo ? '<img src="' + esc(pd.player.photo) + '" alt="" style="width:56px;height:56px;border-radius:50%;object-fit:cover;border:1px solid var(--line)">' : '') +
        '<div><div class="lc-result">' + escn(pd.player.name) + (pd.team && pd.team.jersey != null ? ' <span class="dim" style="font-size:14px">#' + esc(String(pd.team.jersey)) + '</span>' : '') + '</div>' +
        '<div class="lc-sub">' + esc(pd.player.branch || '') + (pd.player.role ? ' · ' + esc(pd.player.role) : '') + (pd.team ? ' · ' + escn(pd.team.name) : '') + '</div></div></div>' +
        (((pd.memberships || []).length > 1) ? '<div class="lc-card2"><div class="lc-inn">Teams and editions</div>' + pd.memberships.map(function (ms) {
          return '<div class="prow"><span style="font-size:13px">' + escn(ms.team) + '</span><span class="dim" style="font-size:12px">' + esc(ms.edition || '') +
            (ms.sport && ms.sport !== 'cricket' && ms.sport !== 'badminton' ? ' · individual stats not recorded' : '') + '</span></div>';
        }).join('') + '</div>' : '') +
        ((pd.appearances || []).length ? '<div class="lc-card2"><div class="lc-inn">Appearances</div>' + pd.appearances.map(function (ap) {
          return '<div class="prow"><span style="font-size:13px">' + esc(ap.sport) + ' · ' + escn(ap.team) + (ap.edition ? ' <span class="dim">' + esc(ap.edition) + '</span>' : '') + '</span>' +
            '<span class="dim" style="font-size:12px">' + ap.count + (ap.count === 1 ? ' match' : ' matches') + '</span></div>';
        }).join('') + '</div>' : '') +
        (aw ? '<div class="lc-card2"><div class="lc-inn">Achievements</div>' + aw + '</div>' : '') +
        '<div class="lc-card2"><div class="lc-inn">Batting (approved matches)</div>' +
        '<table class="lc-table"><tbody>' +
        '<tr><td class="l">Innings</td><td>' + (bt.inns || 0) + '</td><td class="l">Runs</td><td>' + (bt.runs || 0) + '</td></tr>' +
        '<tr><td class="l">Highest</td><td>' + (bt.hs || 0) + '</td><td class="l">Strike rate</td><td>' + (bt.balls ? (bt.runs * 100 / bt.balls).toFixed(1) : '-') + '</td></tr>' +
        '<tr><td class="l">Fours</td><td>' + (bt.fours || 0) + '</td><td class="l">Sixes</td><td>' + (bt.sixes || 0) + '</td></tr></tbody></table>' +
        '<div class="lc-inn">Bowling</div>' +
        '<table class="lc-table"><tbody>' +
        '<tr><td class="l">Overs</td><td>' + (bw.balls ? Math.floor(bw.balls / 6) + '.' + (bw.balls % 6) : '0.0') + '</td><td class="l">Wickets</td><td>' + (bw.wkts || 0) + '</td></tr>' +
        '<tr><td class="l">Runs</td><td>' + (bw.runs || 0) + '</td><td class="l">Economy</td><td>' + (bw.balls ? (bw.runs * 6 / bw.balls).toFixed(2) : '-') + '</td></tr></tbody></table></div>' +
        (hist ? '<div class="lc-card2"><div class="lc-inn">Match history</div>' + hist + '</div>' : '') +
        ((pd.sports_results || []).length ? '<div class="lc-card2"><div class="lc-inn">Other sports (team results)</div>' + pd.sports_results.map(function (sr) {
          return '<div class="prow"><span style="font-size:13px">' + esc(sr.sport) + (sr.match_type ? ' · ' + esc(sr.match_type) : '') + ' · ' + escn(sr.team) + (sr.edition ? ' <span class="dim">' + esc(sr.edition) + '</span>' : '') + '</span>' +
            '<span class="dim" style="font-size:12px">' + esc(sr.result || '') + '</span></div>';
        }).join('') + '</div>' : '') +
        ((pd.past_editions || []).length ? '<div class="lc-card2"><div class="lc-inn">Other editions</div>' + pd.past_editions.map(function (pe) {
          var pb = pe.batting || {}, pw = pe.bowling || {};
          return '<div class="prow"><span style="font-size:13px">' + esc(pe.edition) + (pe.year ? ' <span class="dim">' + esc(String(pe.year)) + '</span>' : '') + '</span>' +
            '<span class="dim" style="font-size:12px">' + (pb.inns || 0) + ' inns · ' + (pb.runs || 0) + ' runs · ' + (pw.wkts || 0) + ' wkts</span></div>';
        }).join('') + '</div>' : '') + '</div>';
    }
    if (teamOpen && teamData[teamOpen]) {
      var td = teamData[teamOpen];
      return '<button class="ghost" data-back-teams="1">&larr; All teams</button>' +
        '<div class="live-card"><div class="lc-head">' + (td.team.logo ? '<img class="lc-logo" src="' + esc(td.team.logo) + '" alt="">' : '') +
        '<span class="lc-result">' + escn(td.team.name) + '</span></div>' +
        '<div class="lc-sub">Pool ' + esc(td.team.pool || '-') + ' · ' + td.squad.length + ' players</div>' +
        teamPerformanceView(td.performance) + '<div class="lc-card2"><div class="lc-inn">Full squad</div>' + td.squad.map(function (p) {
          return '<div class="prow" data-player="' + esc(p.id) + '" style="cursor:pointer"><span>' + (p.jersey != null ? '<span class="dim" style="font-size:12px">#' + esc(String(p.jersey)) + '</span> ' : '') + escn(p.name) +
            (p.is_captain ? ' <span class="lc-sport">C</span>' : p.is_vice ? ' <span class="lc-sport" style="background:var(--dim)">VC</span>' : '') +
            '</span><span class="dim">' + esc(p.role || '') + '</span></div>';
        }).join('') + '</div></div>';
    }
    if (!pub.teams) return skel(3);
    /* pools are data-driven, never hardcoded: a team with no pool or a pool
       beyond A/B must still be listed (unlisted teams hide their whole squad) */
    var poolSet = {};
    (pub.teams || []).forEach(function (t) { poolSet[t.pool || '-'] = true; });
    var poolNames = Object.keys(poolSet).sort(function (a, b2) { if (a === '-') return 1; if (b2 === '-') return -1; return a < b2 ? -1 : a > b2 ? 1 : 0; });
    return poolNames.map(function (pool) {
      var list = (pub.teams || []).filter(function (t) { return (t.pool || '-') === pool; });
      if (!list.length) return '';
      return '<div class="lc-title" style="margin:10px 0 6px">' + (pool === '-' ? 'Other teams' : 'Pool ' + esc(pool)) + '</div><div class="team-grid">' + list.map(function (t) {
        return '<div class="tcard" data-team="' + esc(t.id) + '">' + (t.logo ? '<img src="' + esc(t.logo) + '" alt="">' : '') + '<div>' + escn(t.name) + '</div>' +
          '<button class="fav-star' + (isFav(t.id) ? ' on' : '') + '" data-fav="' + esc(t.id) + '" title="' + (isFav(t.id) ? 'Following' : 'Follow this team') + '">' + (isFav(t.id) ? '★' : '☆') + '</button></div>';
      }).join('') + '</div>';
    }).join('');
  }

  /* ---------- favourites & recent (stored only on this device) ---------- */
  function favs() { try { return JSON.parse(localStorage.getItem('bc-favs') || '[]'); } catch (e) { return []; } }
  function pfavs() { try { return JSON.parse(localStorage.getItem('bc-pfavs') || '[]'); } catch (e) { return []; } }
  function isPFav(name) { return pfavs().indexOf(name) !== -1; }
  function togglePFav(name) { var f = pfavs(); var i = f.indexOf(name); if (i === -1) f.push(name); else f.splice(i, 1); try { localStorage.setItem('bc-pfavs', JSON.stringify(f)); } catch (e) {} }
  function pstar(name) { return '<button class="fav-star' + (isPFav(name) ? ' on' : '') + '" data-pfav="' + esc(name) + '" title="' + (isPFav(name) ? 'Following' : 'Follow this player') + '" style="font-size:14px;width:24px;height:24px;padding:0">' + (isPFav(name) ? '\u2605' : '\u2606') + '</button>'; }
  function isFav(id) { return favs().indexOf(id) !== -1; }
  function toggleFav(id) { var f = favs(); var i = f.indexOf(id); if (i === -1) f.push(id); else f.splice(i, 1); try { localStorage.setItem('bc-favs', JSON.stringify(f)); } catch (e) {} } if (window.__bcPushFavSync) { try { window.__bcPushFavSync(); } catch (e2) {} }
  function recents() { try { return JSON.parse(localStorage.getItem('bc-recent') || '[]'); } catch (e) { return []; } }
  function addRecent(key, label) {
    if (!key || !label) return;
    var r = recents().filter(function (x) { return x.key !== key; });
    r.unshift({ key: key, label: label });
    try { localStorage.setItem('bc-recent', JSON.stringify(r.slice(0, 5))); } catch (e) {}
  }
  function favTeamId(name) {
    var t = (pub.teams || []).filter(function (x) { return x.name === name; })[0];
    return t ? t.id : null;
  }
  function isFavMatch(m) {
    if (m.sport === 'cricket' && m.state.teams) { var a = favTeamId(m.state.teams[0].name), b = favTeamId(m.state.teams[1].name); return (a && isFav(a)) || (b && isFav(b)); }
    return false;
  }

  /* ---------- search (players, teams, matches) ---------- */
  var searchIndex = null, searchLoading = false;
  function buildIndex() {
    if (searchIndex || searchLoading) return;
    searchLoading = true;
    var idx = { teams: [], players: [] };
    (pub.teams || []).forEach(function (t) { idx.teams.push({ id: t.id, name: t.name }); });
    Promise.all((pub.teams || []).map(function (t) {
      return fetch(api('team?id=' + encodeURIComponent(t.id))).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
        if (d && d.squad) d.squad.forEach(function (p) { idx.players.push({ id: p.id, name: p.name, team: t.name, tid: t.id }); });
      }).catch(function () {});
    })).then(function () { searchIndex = idx; searchLoading = false; var q = document.getElementById('lc-search'); if (q && q.value.trim()) doSearch(q.value); });
  }
  /* a match is only renderable with its full state shape; anything malformed
     (partial/corrupt data) is skipped, never allowed to blank the page */
  function wellFormed(m) {
    if (!m || !m.state || !m.state.config) return false;
    if (m.sport === 'cricket') return !!(m.state.teams && m.state.teams[0] && m.state.teams[1] && m.state.innings);
    if (m.sport === 'badminton') return !!(m.state.sides && m.state.sides[0] && m.state.sides[1]);
    if (MODULE_SPORTS[m.sport]) return !!(m.state.sides && m.state.sides[0] && m.state.sides[1] && Array.isArray(m.state.events));
    return false;
  }
  var MODULE_SPORTS = { volleyball: 'Volleyball', tabletennis: 'Table Tennis', basketball: 'Basketball', kabaddi: 'Kabaddi', khokho: 'Kho Kho' };
  function matchRows() {
    var rows = [];
    if (ARCHIVE) {
      (pub.results || []).forEach(function (r) { if (r.result) rows.push({ key: r.id, label: r.result, kind: 'result' }); });
      return rows;
    }
    var snap = feed.getSnapshot();
    (snap.matches || []).forEach(function (m) {
      if (!wellFormed(m)) return;
      if (m.sport === 'cricket') rows.push({ key: m.key, label: nameCase(m.state.teams[0].name) + ' v ' + nameCase(m.state.teams[1].name), kind: 'match' });
      else rows.push({ key: m.key, label: nameCase(m.state.sides[0].name) + ' v ' + nameCase(m.state.sides[1].name), kind: 'match' });
    });
    (pub.results || []).forEach(function (r) { if (r.result) rows.push({ key: r.id, label: r.result, kind: 'result' }); });
    return rows;
  }
  function doSearch(q, showAll) {
    var box = document.getElementById('lc-sresults');
    if (!box) return;
    q = q.trim().toLowerCase();
    if (q.length < 2) { box.style.display = 'none'; box.innerHTML = ''; return; }
    buildIndex();
    var out = [];
    if (searchIndex) {
      searchIndex.teams.forEach(function (t) { if (t.name.toLowerCase().indexOf(q) !== -1) out.push({ kind: 'team', id: t.id, label: t.name, sub: 'Team' }); });
      searchIndex.players.forEach(function (p) { if (p.name.toLowerCase().indexOf(q) !== -1) out.push({ kind: 'player', id: p.id, label: p.name, sub: p.team, tid: p.tid }); });
    }
    matchRows().forEach(function (m) { if (m.label.toLowerCase().indexOf(q) !== -1) out.push({ kind: m.kind, id: m.key, label: m.label, sub: m.kind === 'match' ? 'Live/recent match' : 'Result' }); });
    (pub.fixtures || []).forEach(function (f) {
      var a = teamName(f.team_a), b = teamName(f.team_b);
      var label = f.label || (a + ' v ' + b);
      var hay = [label, a, b, f.sport, f.venue_area || ''].join(' ').toLowerCase();
      if (hay.indexOf(q) !== -1) out.push({ kind: 'fixture', id: f.id, label: label, sub: 'Fixture · ' + (f.status || 'upcoming') + ' · ' + f.sport });
    });
    var totalHits = out.length;
    if (!showAll) out = out.slice(0, 12);
    box.innerHTML = out.length ? out.map(function (r) {
      return '<button class="srch-row" data-skind="' + r.kind + '" data-sid="' + esc(r.id) + '"' + (r.tid ? ' data-stid="' + esc(r.tid) + '"' : '') + '><span>' + esc(r.label) + '</span><span class="dim">' + esc(r.sub || '') + '</span></button>';
    }).join('') : '<div class="srch-row dim">No matches for "' + esc(q) + '"</div>';
    if (!showAll && totalHits > 12) box.innerHTML += '<button class="srch-row" data-search-all="1">Show all ' + totalHits + ' results</button>';
    box.style.maxHeight = '60vh'; box.style.overflowY = 'auto';
    box.style.display = 'block';
  }

  /* ---------- share (QR + deep link) ---------- */
  var shareKey = null, focusPending = null;
  function shareInfo(key) {
    var snap = feed.getSnapshot();
    var m = (snap.matches || []).filter(function (x) { return x.key === key; })[0];
    var title = 'Match', scoreLine = '';
    if (m && m.sport === 'cricket') {
      title = nameCase(m.state.teams[0].name) + ' v ' + nameCase(m.state.teams[1].name);
      try { scoreLine = ' - ' + inningsSummary(m.state); } catch (e) {}
    } else if (m && m.sport === 'badminton') {
      title = nameCase(m.state.sides[0].name) + ' v ' + nameCase(m.state.sides[1].name);
      try { var sc = window.BadmintonEngine.score(m.state); scoreLine = ' - games ' + sc.games[0] + '-' + sc.games[1]; } catch (e) {}
    } else if (m && MODULE_SPORTS[m.sport]) {
      title = nameCase(m.state.sides[0].name) + ' v ' + nameCase(m.state.sides[1].name);
      try {
        var st2 = m.state;
        if (m.sport === 'volleyball' || m.sport === 'tabletennis') { var w2 = [0, 0]; (st2.games || []).forEach(function (g) { w2[g.winner] += 1; }); scoreLine = ' - ' + w2[0] + '-' + w2[1] + ' (' + st2.current[0] + ':' + st2.current[1] + ')'; }
        else if (m.sport === 'khokho') scoreLine = ' - ' + st2.scores[0] + '-' + st2.scores[1];
        else scoreLine = ' - ' + st2.score[0] + '-' + st2.score[1];
      } catch (e) {}
    }
    return { title: title, scoreLine: scoreLine };
  }
  function scoreLines() {
    var snap = feed.getSnapshot();
    var m = (snap.matches || []).filter(function (x) { return x.key === shareKey; })[0];
    if (!m) return [];
    var C = window.CricketEngine;
    if (m.sport === 'cricket') {
      var st = m.state, out = [];
      (st.innings || []).forEach(function (inn) {
        var sc = C.scorecard(st.config, inn);
        var line = st.teams[inn.battingTeam].name + ' ' + sc.runs + '/' + sc.wickets + ' (' + sc.overs + ' ov)';
        if (inn === st.innings[st.innings.length - 1] && inn.status !== 'complete' && st.status !== 'completed') {
          var bats = [inn.striker, inn.nonStriker].filter(Boolean).map(function (n) { var b2 = sc.batsmen[n] || { runs: 0, balls: 0 }; return n + ' ' + b2.runs + ' (' + b2.balls + ')'; }).join(', ');
          if (bats) line += '\n' + bats;
        }
        out.push(line);
      });
      if (st.status === 'completed' && st.result) out.push(cricketResultText(st));
      return out;
    }
    if (m.sport === 'badminton') {
      var sc2 = window.BadmintonEngine.score(m.state);
      var o2 = ['Games ' + sc2.games[0] + ' - ' + sc2.games[1], 'Current game ' + m.state.current[0] + ' : ' + m.state.current[1]];
      if (m.state.status === 'completed') o2.push(m.state.sides[m.state.winner].name + ' won');
      return o2;
    }
    if (MODULE_SPORTS[m.sport]) {
      var st3 = m.state, o3 = [];
      if (m.sport === 'volleyball' || m.sport === 'tabletennis') {
        var w3 = [0, 0]; (st3.games || []).forEach(function (g) { w3[g.winner] += 1; });
        o3.push((m.sport === 'tabletennis' ? 'Games ' : 'Sets ') + w3[0] + ' - ' + w3[1]);
        if ((st3.games || []).length) o3.push(st3.games.map(function (g) { return g.score[0] + '-' + g.score[1]; }).join('  '));
        if (st3.status !== 'completed') o3.push('Current: ' + st3.current[0] + ' : ' + st3.current[1]);
      } else if (m.sport === 'khokho') {
        o3.push('Points ' + st3.scores[0] + ' - ' + st3.scores[1]);
      } else {
        o3.push('Score ' + st3.score[0] + ' - ' + st3.score[1]);
      }
      if (st3.status === 'completed') o3.push(typeof st3.winner === 'number' && st3.sides[st3.winner] ? st3.sides[st3.winner].name + ' won' : 'Match tied');
      return o3;
    }
    return [];
  }
  function buildShareCard(info) {
    var when = new Date().toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }) + ' IST';
    return '<div id="sh-imgcard" style="width:340px;background:linear-gradient(160deg,#0d1b2e,#152a47);border-radius:16px;padding:20px 18px;font-family:inherit;text-align:left">' +
      '<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px"><img src="logos/outr-gss-192.png" style="width:30px;height:30px;object-fit:contain"><div style="color:#d4af37;font-weight:800;letter-spacing:1.5px;font-size:14px">' + esc((pub.edition && pub.edition.name) || 'OUTR GSS') + '</div></div>' +
      '<div style="color:#fff;font-size:17px;font-weight:700;margin-bottom:8px">' + esc(info.title) + '</div>' +
      scoreLines().map(function (l) { return '<div style="color:#cfd8e3;font-size:14px;line-height:1.5;white-space:pre-line">' + esc(l) + '</div>'; }).join('') +
      '<div style="color:#8fa1b8;font-size:11px;margin-top:12px">' + when + ' · Live scores on the OUTR GSS app</div></div>';
  }
  function openShare(key) {
    shareKey = key;
    var info = shareInfo(key);
    var url = location.origin + '/live.html?match=' + encodeURIComponent(key) + (ARCHIVE ? '&edition=' + encodeURIComponent(ARCHIVE) : '');
    var ov = rootEl.ownerDocument.getElementById('sh-overlay');
    ov.querySelector('#sh-title').textContent = info.title;

    ov.querySelector('#sh-copy').onclick = function () {
      var done = function () { var n = ov.querySelector('#sh-copied'); n.style.visibility = 'visible'; setTimeout(function () { n.style.visibility = 'hidden'; }, 1500); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(done, done);
      else { var i = document.createElement('input'); i.value = url; document.body.appendChild(i); i.select(); document.execCommand('copy'); i.remove(); done(); }
    };
    ov.querySelector('#sh-wa').onclick = function () {
      window.open('https://wa.me/?text=' + encodeURIComponent(info.title + info.scoreLine + ' - live score: ' + url), '_blank');
    };
    var holder = ov.querySelector('#sh-imgholder');
    holder.innerHTML = buildShareCard(info);
    holder.style.display = 'none';
    ov.querySelector('#sh-img').onclick = function () {
      var card = holder.firstChild;
      if (!card || !window.html2canvas) return;
      holder.style.display = 'block';
      html2canvas(card, { backgroundColor: null, scale: 2 }).then(function (canvas) {
        holder.style.display = 'none';
        var a = document.createElement('a');
        a.download = 'outr-gss-scorecard.png';
        a.href = canvas.toDataURL('image/png');
        a.click();
      }).catch(function () { holder.style.display = 'none'; });
    };
    ov.style.display = 'flex';
    if (window.QRCode && QRCode.toDataURL) QRCode.toDataURL(url, { width: 360, margin: 1 }, function (e, u) { if (!e) ov.querySelector('#sh-qr').src = u; });
  }
  function tryFocus() {
    if (!focusPending) return;
    var el = rootEl.querySelector('[data-mkey="' + CSS.escape(focusPending) + '"]');
    if (!el) return;
    var k = focusPending; focusPending = null;
    if (el.getAttribute('data-expand')) { expanded = k; lastHash = null; render(); el = rootEl.querySelector('[data-mkey="' + CSS.escape(k) + '"]'); }
    if (el) { var tl = el.querySelector('.lc-title'); addRecent(k, tl ? tl.textContent : k); }
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' });
  }

  /* ---------- render ---------- */
  var pollErrs={};
  function myVotes() {var choices={};(pub.polls||[]).forEach(function(p){if(p.choice!=null)choices[p.id]=p.choice;});return choices;}
  function pollCards() {
    var polls = (pub.polls || []);
    if (!polls.length) return '';
    var votes = myVotes(), h = '';
    polls.forEach(function (p) {
      var total = (p.counts || []).reduce(function (a, b) { return a + b; }, 0);
      var mine = votes[p.id];
      var closed = p.status !== 'open';
      h += '<div class="live-card"><div class="lc-title" style="margin-bottom:8px">' + esc(p.question) + '</div>'+(p.award?'<div class="lc-sub">'+(p.award.match_label?esc(p.award.match_label)+'<br>':'')+'Organizer-selected shortlist. Fan opinion only, not the official award.</div>':'');
      p.options.forEach(function (opt, i) {
        var n = (p.counts || [])[i] || 0;
        var pct = total ? Math.round(100 * n / total) : 0;
        if (mine != null || closed) {
          h += '<div class="poll-res"><span class="poll-opt">' + esc(opt) + (mine === i ? ' \u2713' : '') + '</span><span class="poll-n">' + n + ' (' + pct + '%)</span></div>' +
               '<div class="poll-bar"><div style="width:' + pct + '%"></div></div>';
        } else {
          if (ARCHIVE) { h += '<div class="poll-opt">' + esc(opt) + '</div>'; }
          else h += '<button class="poll-vote" data-vote="' + esc(p.id) + ':' + i + '">' + esc(opt) + '</button>';
        }
      });
      if(pollErrs[p.id])h+='<p class="err">'+esc(pollErrs[p.id])+'</p>';
      h += '<div class="lc-status">' + (closed ? 'Voting closed' : (mine != null ? 'Your vote is in' : 'Registered students and teachers: one vote per account')) + ' &middot; ' + total + ' vote' + (total === 1 ? '' : 's') + '</div></div>';
    });
    return h;
  }
  function castVote(pid, idx) {
    delete pollErrs[pid];
    fetch('/api/public/polls/vote', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ poll_id: pid, option_idx: idx }) })
      .then(function (r) { return r.text().then(function(t){var d;try{d=JSON.parse(t)}catch(e){}return{ok:r.ok,d:d,raw:t};}); })
      .then(function (res) {
        if (res.ok && res.d && res.d.counts) {
          var p = (pub.polls || []).filter(function (x) { return x.id === pid; })[0];
          if (p) {p.counts=res.d.counts;p.choice=res.d.choice;}
          var votes = myVotes(); votes[pid] = res.d.choice!=null?res.d.choice:idx;

        } else { pollErrs[pid]=(res.raw&&res.raw.length<160?res.raw:'Vote not recorded - try again.'); }
        render();
      }).catch(function () {pollErrs[pid]='Vote not recorded - check your connection.';render();});
  }

  function homeFollowing() {
    var followed = (pub.teams || []).filter(function (t) { return isFav(t.id); });
    var players = pfavs();
    if (!followed.length && !players.length) return '';
    var h = '<div class="live-card" id="home-following"><div class="lc-title">Your teams and players</div>';
    followed.forEach(function (t) {
      var fx = (pub.fixtures || []).filter(function (f) { return (f.team_a === t.id || f.team_b === t.id) && f.status === 'upcoming'; })
        .sort(function (a, b) { return (a.starts_at || Infinity) - (b.starts_at || Infinity); })[0];
      h += '<div class="prow" data-team="' + esc(t.id) + '" style="cursor:pointer"><span>' + escn(t.name) + '</span><span class="dim">View team &rsaquo;</span></div>';
      if (fx) h += '<div class="lc-sub">Next: ' + esc(fx.label || (teamName(fx.team_a) + ' v ' + teamName(fx.team_b))) + ' · ' + esc(fmtWhen(fx.starts_at) || 'Time TBD') + '</div>';
    });
    players.forEach(function (name) {
      var bat = ((pub.stats && pub.stats.batting) || []).filter(function (r) { return r.name === name; })[0];
      var bowl = ((pub.stats && pub.stats.bowling) || []).filter(function (r) { return r.name === name; })[0];
      var bits = []; if (bat) bits.push(bat.runs + ' runs'); if (bowl) bits.push(bowl.wkts + ' wickets');
      h += '<div class="prow"><span>' + escn(name) + '</span><span class="dim">' + esc(bits.join(' · ') || 'No approved figures yet') + '</span></div>';
    });
    return h + '</div>';
  }
  function renderBody() {
   try {
    var snap = feed.getSnapshot();
    var live = [], done = [];
    (snap.matches || []).forEach(function (m) {
      if (!wellFormed(m)) return;
      var done_ = m.state.status === 'completed';
      (done_ ? done : live).push(m);
    });
    live.sort(function (a, b) { return (b.state.updatedAt || 0) - (a.state.updatedAt || 0); });
    done.sort(function (a, b) { return (b.state.updatedAt || 0) - (a.state.updatedAt || 0); });

    var body = '';
    var heroHtml = '', predHtml = '';
    if (!ARCHIVE && !feed.hasData() && (view === 'live' || view === 'results')) { body = skel(3); }  /* archive views are served by the public API, not the live feed - no skeleton wait, no 'connecting' state */
    else if (view === 'tournaments') {
      var feedKnown = !!ARCHIVE || feed.hasData();   /* known-empty claims only after a valid fresh response; before that the truthful state is unknown/connecting. Archive views are public-API served, not feed - their empty claims stay as before */
      var edn = (pub.edition && pub.edition.name) || 'OUTR GSS';
      var edy = (pub.edition && pub.edition.year && !String(edn).endsWith(String(pub.edition.year))) ? ' ' + pub.edition.year : '';
      var cards = '';
      if (allEditions && allEditions.length > 1) {
        /* several active tournaments on the platform: one card each. The platform
           default (the real current tournament) always leads the list. */
        var sortedEds = allEditions.slice().sort(function (a, b2) { return (b2.is_default ? 1 : 0) - (a.is_default ? 1 : 0); });
        cards = sortedEds.map(function (te) {
          var isCur = pub.edition && te.id === pub.edition.id;
          var tn = te.name + (te.year && !String(te.name).endsWith(String(te.year)) ? ' ' + te.year : '');
          return '<div class="live-card" data-open-edition="' + esc(te.id) + '" tabindex="0" role="button" style="cursor:pointer">' +
            '<div style="display:flex;align-items:center;gap:10px">' +
            '<div style="flex:1"><div style="font-weight:800;font-size:16px">' + esc(tn) + '</div>' +
            '<div class="lc-sub">' + (isCur ? (!feedKnown ? 'Checking for live matches...' : live.length ? live.length + (live.length > 1 ? ' matches live now' : ' match live now') : 'No matches live right now') : 'Tap for scores, fixtures and results') + '</div></div>' +
            '<div style="color:var(--gold);font-size:24px;line-height:1">&rsaquo;</div></div></div>';
        }).join('');
      } else {
        cards = '<div class="live-card" data-open-tournament="1" style="cursor:pointer">' +
          '<div style="display:flex;align-items:center;gap:10px">' +
          '<img src="logos/outr-gss-192.png" style="width:40px;height:40px;object-fit:contain" alt="">' +
          '<div style="flex:1"><div style="font-weight:800;font-size:16px">' + esc(edn + edy) + '</div>' +
          '<div class="lc-sub">' + (!feedKnown ? 'Checking for live matches...' : live.length ? live.length + (live.length > 1 ? ' matches live now' : ' match live now') : 'No matches live right now') + '</div></div>' +
          '<div style="color:var(--gold);font-size:24px;line-height:1">&rsaquo;</div></div>' +
          '<div class="lc-sub" style="margin-top:8px">Live scores &middot; Fixtures &middot; Results &middot; Points table &middot; Stats &middot; Teams</div></div>';
      }
      /* Stadium Hero: floating FEATURED-MATCH card over the field art (approved
         mockup hierarchy: real scoreline, truthful empty state). */
      var hf = live.length ? heroFeatured(live[0]) : null;
      heroHtml = '<div class="hero hero-land"><div class="pole p1"></div><div class="pole p2"></div><div class="arch"></div>' +
        '<div class="hcard"><span class="hchip">' + (hf ? 'LIVE' : 'OUTR GSS') + '</span>' +
        '<div class="htour">' + esc(edn + edy) + '</div>' +
        (hf ? '<div class="hscore">' + hf.score + '</div><div class="hteams">' + hf.teams + '</div><div class="hstatus">' + hf.status + '</div>'
            : !feedKnown ? '<div class="hscore">Connecting...</div><div class="hstatus">Checking for live matches</div>'
            : '<div class="hscore">No live matches</div><div class="hstatus">Fixtures, points table and stats inside</div>') +
        '</div></div>';
      /* Approved hierarchy: fan prediction card immediately below the hero,
         using only the real prediction state (open voting or actual counts). */
      if (pub.fixtures) {
        var cand = pub.fixtures.filter(function (f) { return f.team_a && f.team_b; });
        var openFx = cand.filter(function (f) { return (f.status || 'upcoming') === 'upcoming' && (!f.starts_at || f.starts_at > Date.now()); });
        var votedFx = cand.map(function (f) { var c = (pub.predictions || {})[f.id] || {}; return { f: f, t: (c[f.team_a] || 0) + (c[f.team_b] || 0) }; }).filter(function (x) { return x.t > 0; }).sort(function (a, b) { return b.t - a.t; });
        var predPick = openFx[0] || (votedFx[0] && votedFx[0].f);
        var predBlock = predPick ? predictionBlock(predPick) : '';
        predHtml = predBlock || '<div class="lc-title" style="margin:2px 0 8px">Fan prediction</div><div class="live-card"><div class="lc-sub">Predictions open here when a fixture is ready for voting.</div></div>';
      }
      body = '<div class="lc-title" id="lc-tour-list" style="margin:2px 0 10px">Tournaments</div>' + cards + homeFollowing();
    }
    else if (view === 'profile') {
      /* Profile: this device's real spectator state (predictions, followed
         teams/players) plus the existing settings controls. No mock data. */
      var mp = myPredictions();
      var predRows = Object.keys(mp).map(function (fid) {
        var fx2 = (pub.fixtures || []).filter(function (f) { return f.id === fid; })[0];
        var lbl = fx2 ? escn(teamName(fx2.team_a)) + ' vs ' + escn(teamName(fx2.team_b)) : 'Fixture ' + esc(fid);
        return '<div class="lc-sub">' + lbl + ' - your pick: ' + escn(teamName(mp[fid])) + '</div>';
      }).join('');
      var fvT = (pub.teams || []).filter(function (t) { return favs().indexOf(t.id) !== -1; });
      body = '<div class="live-card" id="pf-me"><div class="lc-title" style="margin-bottom:6px">Account</div><div class="lc-sub">Loading account details...</div></div>' +
        '<div class="live-card"><div class="lc-title" style="margin-bottom:6px">Your predictions</div>' +
        (predRows || '<div class="lc-sub">No predictions yet. Tap a team on a fixture card to make one.</div>') + '</div>' +
        '<div class="live-card"><div class="lc-title" style="margin-bottom:6px">Following</div>' +
        ((fvT.length || pfavs().length)
          ? (fvT.length ? '<div class="lc-sub">Teams: ' + fvT.map(function (t) { return escn(t.name); }).join(', ') + '</div>' : '') +
            (pfavs().length ? '<div class="lc-sub">Players: ' + pfavs().map(escn).join(', ') + '</div>' : '')
          : '<div class="lc-sub">Not following any teams or players yet.</div>') + '</div>' +
        '<div class="live-card"><div class="lc-title" style="margin-bottom:8px">Settings on this device</div>' +
        '<div style="display:flex;flex-direction:column;gap:8px;align-items:flex-start">' +
        '<label style="display:flex;align-items:center;gap:10px;font-size:14px;cursor:pointer;text-transform:none;letter-spacing:0;text-align:left;font-family:Barlow,sans-serif"><input type="checkbox" data-pf="theme" style="width:18px;height:18px;accent-color:var(--gold);flex:0 0 auto"' + (document.documentElement.classList.contains('light') ? ' checked' : '') + '> Light theme (Indigo day)</label>' +
        '<button class="lc-btn ghost" data-pf="saver">Data saver: ' + (window.__dataSaver ? 'on' : 'off') + '</button>' +
        '<button class="lc-btn ghost" data-pf="notif">Notifications</button>' +
        '<button class="lc-btn ghost" data-pf="logout">Sign out of this device</button>' +
        '</div></div>';
    }
    else if (view === 'live') {
      if (ARCHIVE) {
        body = '<div class="live-card"><div class="lc-title">No live matches in this archive</div>' +
          '<div class="lc-sub">This edition is finished. Its results, scorecards, squads and statistics are under the other tabs.</div></div>';
      } else {
      live.sort(function (a, b) { return (isFavMatch(b) ? 1 : 0) - (isFavMatch(a) ? 1 : 0); });
      var fv = favs();
      if (fv.length) {
        var fteams = (pub.teams || []).filter(function (t) { return fv.indexOf(t.id) !== -1; });
        if (fteams.length) body += '<div class="lc-note" style="margin-bottom:8px">Following: ' + fteams.map(function (t) { return escn(t.name); }).join(', ') + '</div>';
      }
      var pf = pfavs();
      if (pf.length && pub.stats) {
        var bat = (pub.stats.batting || []).filter(function (r) { return pf.indexOf(r.name) !== -1; });
        var bowl = (pub.stats.bowling || []).filter(function (r) { return pf.indexOf(r.name) !== -1; });
        var lines = pf.map(function (n) {
          var br = bat.filter(function (r) { return r.name === n; })[0];
          var wr = bowl.filter(function (r) { return r.name === n; })[0];
          var bits = [];
          if (br) bits.push(br.runs + ' runs');
          if (wr) bits.push(wr.wkts + ' wkts');
          return '<div class="lc-sub">' + escn(n) + (bits.length ? ' - ' + bits.join(', ') : ' - no approved figures yet') + '</div>';
        }).join('');
        body += '<div class="live-card"><div class="lc-title" style="margin-bottom:6px">Your players</div>' + lines + '</div>';
      } else if (pf.length) {
        body += '<div class="lc-note" style="margin-bottom:8px">Following players: ' + pf.map(escn).join(', ') + '</div>';
      }
      var rc = recents();
      if (rc.length) {
        body += '<div class="live-card"><div class="lc-title" style="margin-bottom:6px">Recently viewed</div>' + rc.map(function (x) {
          return '<button class="srch-row" data-rkey="' + esc(x.key) + '"><span>' + esc(x.label) + '</span></button>';
        }).join('') + '</div>';
      }
      (pub.ann || []).slice(0, 3).forEach(function (a) {
        body += '<div class="live-card"><div class="dim" style="font-size:11px">OUTR GSS</div><div class="lc-title">' + esc(a.title) + '</div><div class="lc-sub">' + esc(a.body || '') + '</div></div>';
      });
      body += pollCards();
      live.forEach(function (m) {
        if (m.sport === 'cricket') body += cricketCard(m.state, m.key, false);
        else if (m.sport === 'badminton') body += badmintonCard(m.state, m.key, false);
        else if (MODULE_SPORTS[m.sport]) body += moduleCard(m.state, m.key, false, m.sport);
      });
      if (!body) body = '<div class="live-empty">No live matches right now. Scores appear here as scorers record them.</div>';
      }
    } else if (view === 'results') {
      done.forEach(function (m) {
        if (m.sport === 'cricket') body += cricketCard(m.state, m.key, true);
        else if (m.sport === 'badminton') body += badmintonCard(m.state, m.key, true);
        else if (MODULE_SPORTS[m.sport]) body += moduleCard(m.state, m.key, true, m.sport);
      });
      (snap.results || []).slice().reverse().forEach(function (r) { body += resultCard(r); });
      (pub.results || []).forEach(function (r) {
        if (MODULE_SPORTS[r.sport]) {
          body += '<div class="live-card hist"><div class="lc-head"><span class="lc-sport">' + esc(MODULE_SPORTS[r.sport]) + '</span>' +
            '<span class="lc-title">' + (r.approved ? 'Official' : 'Awaiting approval') + (r.match_type ? ' · ' + esc(r.match_type) : '') + '</span></div>' +
            '<div class="lc-result">' + esc(r.result || 'Completed') + '</div></div>';
          return;
        }
        if (r.sport !== 'cricket') return;
        body += '<div class="live-card hist" data-sc="' + esc(r.id) + '"><div class="lc-head"><span class="lc-sport">cricket</span>' +
          '<span class="lc-title">' + (r.approved ? 'Official' : 'Awaiting approval') + (r.match_type ? ' · ' + esc(r.match_type) : '') + '</span></div>' +
          '<div class="lc-result">' + esc(recordedResultText(r.result)) + '</div>' + potmLine(r.potm) +
          (scOpen === r.id && scData[r.id] ? '<div class="lc-card2">' + cricketScorecard(scData[r.id].state) + '</div>' : '') + '</div>';
      });
      if (!body) body = '<div class="live-empty">No completed matches yet.</div>';
    } else if (view === 'fixtures') {
      body = fixturesView();
    } else if (view === 'stats') {
      body = statsView();
    } else if (view === 'teams') {
      body = teamsView();
    } else if (view === 'news' || view === 'campusnews') {
      loadNews();
      body = '<div class="lc-title" style="margin:2px 0 10px">Campus news</div>' +
        (newsCache === null ? skel(2) :
          newsCache.length ? newsCache.map(newsCard).join('') :
          '<div class="live-card"><div class="lc-sub">No news yet. Articles about our teams at other colleges and events will appear here once the organizers publish them.</div></div>');
    } else {
      body = tableView();
    }
    if (view === 'tournaments' && !ARCHIVE) {
      /* the platform landing IS the homepage: campus news sits under the tournament cards.
         Always visible (user request 1 Nov 23:09): the news entry must be discoverable
         from the landing even before the first article is published. */
      loadNews();
      body += '<div class="lc-title" style="margin:14px 0 10px">Campus news</div>' +
        (newsCache === null ? skel(1) :
          newsCache.length ? newsCache.slice(0, 3).map(newsCard).join('') :
          '<div class="live-card"><div class="lc-sub">No news yet. Articles about our teams at other colleges and events will appear here once the organizers publish them.</div></div>') +
        '<div class="lc-sub" style="margin:6px 2px 12px;cursor:pointer;color:var(--gold)" data-goto-news="campus" tabindex="0" role="link">All campus news &rsaquo;</div>';
    }
    if (view === 'live' && !ARCHIVE) {
      loadNews();
      if (newsCache && newsCache.length) {
        body = '<div class="lc-title" style="margin:2px 0 10px">Campus news</div>' +
          newsCache.slice(0, 2).map(newsCard).join('') +
          (newsCache.length > 2 ? '<div class="lc-sub" style="margin:6px 2px 12px;cursor:pointer;color:var(--gold)" data-goto-news="1" tabindex="0" role="link">All campus news &rsaquo;</div>' : '<div style="height:10px"></div>') +
          '<div class="lc-title" style="margin:2px 0 10px">Live</div>' + body;
      }
    }
    if (body !== lastHash) {
      /* item 157: live re-renders must not strand keyboard users - preserve the
         focused control (and any text being typed) across the innerHTML swap. */
      var fEl = document.activeElement;
      var fKey = (fEl && fEl.id) ? '#' + CSS.escape(fEl.id)
        : (fEl && fEl.getAttribute && fEl.getAttribute('data-fav')) ? '[data-fav="' + CSS.escape(fEl.getAttribute('data-fav')) + '"]'
        : (fEl && fEl.getAttribute && fEl.getAttribute('data-tab')) ? '[data-tab="' + CSS.escape(fEl.getAttribute('data-tab')) + '"]' : null;
      var fVal = (fEl && /^(INPUT|TEXTAREA|SELECT)$/.test(fEl.tagName)) ? fEl.value : null;
      rootEl.innerHTML = body; lastHash = body;
      if (fKey) {
        var nf = rootEl.querySelector(fKey);
        if (nf) { nf.focus(); if (fVal !== null && nf.value !== fVal) nf.value = fVal; }
      }
    }
    /* Stadium Hero hierarchy: hero is a shell node above weather (landing only);
       edition tab strip hidden on the platform landing (bottom nav covers it).
       Runs on EVERY render - shell nodes persist across body swaps. */
    var heroSlot = document.getElementById('lc-hero');
    if (heroSlot && heroSlot.innerHTML !== heroHtml) heroSlot.innerHTML = heroHtml;
    var predSlot = document.getElementById('lc-pred');
    if (predSlot && predSlot.innerHTML !== predHtml) predSlot.innerHTML = predHtml;
    var wxSlot = document.getElementById('lc-weather');
    if (wxSlot) wxSlot.style.display = (view === 'tournaments' || view === 'live') ? '' : 'none';
    var tabsBar = document.getElementById('lc-tabs');
    if (tabsBar) tabsBar.style.display = (view === 'tournaments' || view === 'profile') ? 'none' : '';
    var bn = document.getElementById('botnav');
    if (bn) {
      var bv = view === 'tournaments' ? 'home' : (view === 'news' || view === 'campusnews') ? 'news' : view === 'profile' ? 'profile' : 'live';
      Array.prototype.forEach.call(bn.querySelectorAll('[data-bnav]'), function (b) {
        b.className = b.getAttribute('data-bnav') === bv ? 'on' : '';
      });
    }
    if (view === 'profile') paintMe();
    tryFocus();
   } catch (e) { rootEl.innerHTML = '<pre style="color:red">RENDER-ERR: ' + (e && e.message) + '</pre>'; }
  }


  /* Stadium Hero featured-match card: real scoreline of the first live match,
     truthful empty state otherwise. Never throws the landing render. */
  function heroFeatured(m) {
    try {
      /* RemoteFeed entries are WRAPPERS {key, sport, matchId, updatedAt, state} -
         normalize to the match STATE once so every branch reads one shape. The
         cricket score helpers (cricketResultText, chaseInfo) expect the state;
         the MODULE_SPORTS branch below reads via (m.state || m) so both work.
         Malformed entries (no usable state) fall through to null - the hero
         renders its honest empty state, never a fabricated scoreline. */
      if (m && m.state && typeof m.state === 'object' && !m.innings && !m.sides) {
        var wrapSport = m.sport;
        m = Object.assign({}, m.state);
        if (!m.sport) m.sport = wrapSport;
      }
      if (m.sport === 'cricket') {
        var C = window.CricketEngine;
        var scores = [], overs = [];
        m.innings.forEach(function (inn) {
          var sc = C.scorecard(m.config, inn);
          scores.push(sc.runs + '/' + sc.wickets);
          overs[inn.battingTeam] = sc.overs;
        });
        var status = 'Live';
        if (m.status === 'completed' && m.result) status = cricketResultText(m);
        else if (m.innings.length === 2) {
          var inn2 = m.innings[1];
          var sc2 = C.scorecard(m.config, inn2);
          var first = C.scorecard(m.config, m.innings[0]);
          var ci = C.chaseInfo ? C.chaseInfo(m) : null;
          var tgt = (ci && ci.target != null) ? ci.target : first.runs + 1;
          var need = tgt - sc2.runs;
          var ballsLeft = (inn2.oversLimit || m.config.oversPerInnings) * m.config.ballsPerOver - C.legalBallCount(m.config, inn2);
          if (need > 0 && ballsLeft >= 0) status = escn(m.teams[inn2.battingTeam].name) + ' need ' + need + ' from ' + ballsLeft + ' balls \u00b7 target ' + tgt;
        } else {
          status = '1st innings in progress';
        }
        return { score: scores.join(' \u2013 '),
          teams: escn(m.teams[0].name) + (overs[0] ? ' (' + overs[0] + ')' : '') + ' vs ' + escn(m.teams[1].name) + (overs[1] ? ' (' + overs[1] + ')' : ''),
          status: status };
      }
      if (MODULE_SPORTS[m.sport]) {
        var st = m.state || m, big, sub;
        if (m.sport === 'kabaddi') { big = st.score[0] + ' : ' + st.score[1]; sub = 'Half ' + st.half + ' of ' + st.config.halves; }
        else if (m.sport === 'basketball') { big = st.score[0] + ' : ' + st.score[1]; sub = st.period > st.config.quarters ? 'OT' + (st.period - st.config.quarters) : 'Q' + st.period; }
        else if (m.sport === 'khokho') { big = st.scores[0] + ' : ' + st.scores[1]; sub = 'Turn ' + Math.min(st.turn, st.config.turns) + ' of ' + st.config.turns; }
        else if (m.sport === 'badminton') { var scb = window.BadmintonEngine.score(st); big = st.current[0] + ' : ' + st.current[1]; sub = 'Games ' + scb.games[0] + ' - ' + scb.games[1]; }
        else { var won = [0, 0]; (st.games || []).forEach(function (g) { if (g && typeof g.winner === 'number') won[g.winner] += 1; }); big = (st.current ? st.current[0] : 0) + ' : ' + (st.current ? st.current[1] : 0); sub = (m.sport === 'tabletennis' ? 'Games ' : 'Sets ') + won[0] + ' - ' + won[1]; }
        return { score: big, teams: escn(st.sides[0].name) + ' vs ' + escn(st.sides[1].name), status: sub };
      }
    } catch (e) {}
    return null;
  }

  var connEl = null, tabEls = [];
  function paintArchive() {
    if (!ARCHIVE) return;
    var ed = pub.edition;
    if (ed) {
      var title = document.getElementById('lc-title');
      if (title) title.textContent = (ed.name || 'Tournament') + (ed.year && !String(ed.name || '').endsWith(String(ed.year)) ? ' ' + ed.year : '');
      var sub = document.getElementById('lc-sub');
      if (sub) sub.innerHTML = 'Past edition - archive &middot; <a href="live.html" style="color:var(--gold)">Back to live</a>';
    }
    var bar = document.getElementById('lc-archive');
    if (bar && pub.edition) {
      bar.style.display = 'block';
      bar.textContent = 'Viewing a past edition (' + (pub.edition.name || '') + (pub.edition.year ? ' ' + pub.edition.year : '') + ') - read-only archive. Live scoring and voting happen on the current edition.';
    }
    var conn = document.getElementById('lc-conn'); if (conn) conn.style.display = 'none';
  }
  /* Account card in Profile: the signed-in user's own recorded details
     (display name, username, role) from /api/me - private to their account,
     never fabricated, explicit states for signed-out/offline. */
  function paintMe() {
    var card = document.getElementById('pf-me');
    if (!card) return;
    fetch('/api/me').then(function (r) { return r.json(); }).then(function (me) {
      if (!me || !me.role) { card.innerHTML = '<div class="lc-title" style="margin-bottom:6px">Account</div><div class="lc-sub">Not signed in on this device.</div>'; return; }
      var roleL = ({ scorer: 'Scorer', admin: 'Admin' })[me.role]
        || (me.role === 'spectator' ? (me.kind === 'teacher' ? 'Teacher (self-reported)' : me.kind === 'student' ? 'Student (self-reported)' : 'Spectator') : String(me.role));
      var initial = String(me.display || me.username || '?').trim().charAt(0).toUpperCase() || '?';
      card.innerHTML = '<div class="lc-title" style="margin-bottom:8px">Account</div>' +
        '<div style="display:flex;align-items:center;gap:12px">' +
        '<div class="pf-avatar">' + esc(initial) + '</div>' +
        '<div style="flex:1;min-width:0"><div class="pf-name">' + esc(me.display || me.username || '') + '</div>' +
        '<div class="lc-sub">@' + esc(me.username || '') + ' &middot; ' + esc(roleL) + '</div></div></div>' +
        (function () {
          /* the signed-in user's own signup details - owner-only (never shown to
             anyone else), exactly as recorded, every value escaped */
          if (!me.profile) return '';
          var rows = [];
          if (me.profile.contact) rows.push(['Contact number', me.profile.contact]);
          if (me.profile.branch) rows.push(['Branch', me.profile.branch]);
          if (me.profile.year) rows.push(['Year', me.profile.year]);
          if (me.profile.dept) rows.push(['School/department', me.profile.dept]);
          if (!rows.length) return '';
          return '<div style="margin-top:10px;border-top:1px solid var(--lc-line,#2a2a3d);padding-top:8px">' +
            rows.map(function (r) { return '<div style="display:flex;justify-content:space-between;gap:10px;padding:3px 0"><span class="lc-sub">' + r[0] + '</span><span>' + esc(String(r[1])) + '</span></div>'; }).join('') + '</div>';
        })() + '<p><a href="/recovery.html">Add or confirm your email</a></p>';
    }).catch(function () { card.innerHTML = '<div class="lc-title" style="margin-bottom:6px">Account</div><div class="lc-sub">Account details unavailable while offline.</div>'; });
  }

  function render() {
    scanWickets();
    paintNotifBadge();
    if (connEl && ARCHIVE) { connEl.style.display = 'none'; }
    if (connEl && !ARCHIVE) {
      var connOk = feed.isConnected();
      connEl.style.display = connOk ? 'none' : '';
      connEl.textContent = connOk ? '' : (feed.hasData() ? 'Reconnecting - scores may be stale' : 'Connecting...');
      connEl.className = connOk ? 'lc-conn ok' : 'lc-conn bad';
    }
    var onTour = view === 'tournaments';
    var platformPage = onTour || view === 'campusnews' || view === 'profile';   /* platform context: no tournament chrome (user 23:14) */
    var twEl = document.getElementById('lc-tabs'), swEl = document.getElementById('lc-searchwrap'), bwEl = document.getElementById('lc-back');
    if (twEl) twEl.style.display = platformPage ? 'none' : '';
    if (swEl) swEl.style.display = platformPage ? 'none' : '';
    if (bwEl) bwEl.style.display = (onTour || view === 'profile' || ARCHIVE) ? 'none' : '';
    tabEls.forEach(function (t) { t.className = 'lc-tab' + (t.getAttribute('data-ltab') === view ? ' on' : ''); });
    renderBody();
  }
  /* ---------- notification centre (optional & configurable; prefs stay on this device) ---------- */
  var NOTIF_CATS = [['match', 'Matches & results'], ['wicket', 'Wickets'], ['fixture', 'Fixtures'], ['announcement', 'Announcements']];
  var notif = { server: [], local: [], seen: 0, prefs: {} };
  try { notif.seen = parseInt(localStorage.getItem('bc-notif-seen') || '0', 10) || 0; } catch (e) {}
  try { notif.prefs = JSON.parse(localStorage.getItem('bc-notif-prefs') || '{}') || {}; } catch (e) {}
  NOTIF_CATS.forEach(function (c) { if (typeof notif.prefs[c[0]] !== 'boolean') notif.prefs[c[0]] = true; });
  try { notif.local = JSON.parse(localStorage.getItem('bc-notif-local') || '[]') || []; } catch (e) {}
  function notifItems() {
    var all = notif.server.concat(notif.local).filter(function (n) { return notif.prefs[n.kind] !== false; });
    all.sort(function (a, b) { return b.ts - a.ts; });
    return all.slice(0, 30);
  }
  function paintNotifBadge() {
    var b = document.getElementById('notif-badge'); if (!b) return;
    var u = notifItems().filter(function (n) { return n.ts > notif.seen; }).length;
    b.style.display = u ? 'inline-block' : 'none'; b.textContent = u > 9 ? '9+' : String(u);
  }
  function saveNotifLocal() { try { localStorage.setItem('bc-notif-local', JSON.stringify(notif.local.slice(0, 20))); } catch (e) {} }
  function renderNotifPanel() {
    var list = document.getElementById('nt-list'); if (!list) return;
    var items = notifItems();
    list.innerHTML = items.length ? items.map(function (n) {
      var when = new Date(n.ts);
      var tm = when.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }) + ' ' + when.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
      return '<div style="padding:8px 2px;border-bottom:1px solid var(--line)"><div style="font-size:13px">' + esc(n.text) + '</div>' +
        '<div class="dim" style="font-size:11px">OUTR GSS &middot; ' + tm + (n.ts > notif.seen ? ' &middot; <span style="color:var(--gold);font-weight:700">new</span>' : '') + '</div></div>';
    }).join('') : '<div class="live-empty">No notifications yet.</div>';
  }
  function fetchNotifs() {
    fetch(api('notifications')).then(function (r) { return r.ok ? r.json() : { notifications: [] }; }).then(function (d) {
      notif.server = d.notifications || [];
      paintNotifBadge();
      var ov = document.getElementById('nt-overlay');
      if (ov && ov.style.display !== 'none') renderNotifPanel();
    }).catch(function () {});
  }
  var wktBase = null;
  function scanWickets() {
    if (ARCHIVE) return;
    if (wktBase === null) { try { wktBase = JSON.parse(localStorage.getItem('bc-notif-wkts') || '{}') || {}; } catch (e) { wktBase = {}; } }
    var snap = feed.getSnapshot();
    var counts = {};
    (snap.matches || []).forEach(function (m) {
      if (m.sport !== 'cricket' || !wellFormed(m)) return;
      var n = 0, lastW = null;
      m.state.innings.forEach(function (inn) {
        (inn.deliveries || []).forEach(function (d) { if (d.wicket) { n++; lastW = d; } });
      });
      counts[m.key] = n;
      var base = wktBase[m.key];
      if (typeof base === 'number' && n > base && lastW) {
        var names = m.state.teams ? nameCase(m.state.teams[0].name) + ' v ' + nameCase(m.state.teams[1].name) : m.key;
        var who = (lastW.wicket && (lastW.wicket.batsmanOut || lastW.wicket.batsman)) || lastW.striker || '';
        notif.local.unshift({ id: 'wk:' + m.key + ':' + n, kind: 'wicket', ts: Date.now(), text: 'Wicket' + (who ? ' - ' + who : '') + ' (' + names + ')', match: m.key });
        notif.local = notif.local.slice(0, 20);
        saveNotifLocal();
      }
    });
    var changed = false;
    Object.keys(counts).forEach(function (k) { if (wktBase[k] !== counts[k]) { wktBase[k] = counts[k]; changed = true; } });
    if (changed) try { localStorage.setItem('bc-notif-wkts', JSON.stringify(wktBase)); } catch (e) {}
  }

  function boot(root) {
    /* graceful image fallback: a broken logo/photo hides itself instead of showing
       the browser's broken-image icon. No placeholder art is invented; the layout
       simply drops the image (capture-phase listener catches img load errors,
       which do not bubble) */
    document.addEventListener('error', function (e) {
      if (e.target && e.target.tagName === 'IMG') {
        var img = e.target;
        if (img.getAttribute('data-chip')) {
          var nm = img.getAttribute('data-chip'), ini = nm.split(/\s+/).map(function (w) { return w.charAt(0); }).join('').slice(0, 2).toUpperCase();
          var chip = document.createElement('span');
          chip.className = 'fxp-chip';
          chip.textContent = ini || '?';
          img.parentNode && img.parentNode.replaceChild(chip, img);
        } else img.style.display = 'none';
      }
    }, true);
    var h = (location.hash || '').slice(1);
    if (['live', 'fixtures', 'results', 'table', 'stats', 'teams', 'news', 'profile'].indexOf(h) !== -1) view = h;
    else if (h === 'campus-news') view = 'campusnews';
    else if (!ARCHIVE) view = 'tournaments';
    root.innerHTML = '<div class="hero hero-shell"><div class="light l1"></div><div class="light l2"></div><div class="pole p1"></div><div class="pole p2"></div>' +
      '<header class="lc-header"><img class="lc-brand" src="logos/outr-gss-192.png" alt="OUTR GSS" style="border-radius:14px">' +
      '<div style="flex:1"><h1 id="lc-title">OUTR GSS</h1><p id="lc-sub">Live scores</p>' +
      '<div id="lc-archive" style="display:none;margin-top:6px;background:#fdf1dc;color:#7a5b00;border:1px solid #ecd9a8;border-radius:8px;padding:6px 10px;font-size:12px"></div>' +
      '<div id="lc-conn" class="lc-conn"></div></div>' +
      '<div style="display:flex;flex-direction:column;gap:2px">' +
      '<button id="notif-btn" class="fav-star" style="font-size:20px;width:44px;height:44px;padding:0;position:relative;color:var(--gold)" title="Notifications"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg><span id="notif-badge" style="display:none;position:absolute;top:1px;right:1px;background:#c62828;color:#fff;border-radius:8px;font-size:10px;font-weight:800;padding:1px 5px"></span></button>' +
            '<button id="saver-toggle" class="fav-star" style="font-size:11px;font-weight:800;letter-spacing:.5px;width:44px;height:44px;padding:0" title="Data saver: less frequent updates, no images">SAVER</button>' +
      '</div></header></div>' +
      '<div class="lc-tabs" id="lc-tabs"><button class="lc-tab on" data-ltab="live">Live</button><button class="lc-tab" data-ltab="fixtures">Fixtures</button><button class="lc-tab" data-ltab="results">Results</button><button class="lc-tab" data-ltab="table">Points</button><button class="lc-tab" data-ltab="stats">Stats</button><button class="lc-tab" data-ltab="teams">Teams</button><button class="lc-tab" data-ltab="news">News</button></div>' +
      '<div id="lc-hero"></div>' +
      '<div id="lc-pred" style="max-width:480px;margin:0 auto;padding:0 14px"></div>' +
      '<div id="lc-weather" style="max-width:480px;margin:8px auto 0;padding:0 14px"></div>' +
      '<div id="lc-back" style="display:none;max-width:480px;margin:8px auto 0;padding:0 14px"><button class="lc-btn ghost" id="lc-back-btn" style="width:auto;padding:6px 12px;font-size:13px">&lsaquo; Tournaments</button></div>' +
      '<div id="lc-searchwrap" style="max-width:480px;margin:8px auto 0;padding:0 14px;position:relative"><input id="lc-search" aria-label="Search players, teams, fixtures, matches" placeholder="Search players, teams, fixtures, matches" style="width:100%;box-sizing:border-box;background:var(--navy2);border:1px solid var(--line);border-radius:8px;padding:10px 12px;color:var(--text);font-size:14px">' +
      '<div id="lc-sresults" style="display:none;position:absolute;left:14px;right:14px;z-index:40;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden"></div></div>' +
      '<div id="live-body"></div>' +
      '<div class="botnav" id="botnav">' +
      '<button data-bnav="home" class="on"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 11l8-7 8 7v9a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1z"/></svg><span>Home</span></button>' +
      '<button data-bnav="live"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="5" width="16" height="15" rx="2"/><path d="M8 3v4M16 3v4M4 10h16"/></svg><span>Matches</span></button>' +
      '<button data-bnav="tour"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 4h8v5a4 4 0 0 1-8 0V4z"/><path d="M8 5H5a3 3 0 0 0 3 4M16 5h3a3 3 0 0 1-3 4"/><path d="M12 13v4M8 21h8M10 17h4"/></svg><span>Tournaments</span></button>' +
      '<button data-bnav="news"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="15" height="16" rx="2"/><path d="M18 8h2a1 1 0 0 1 1 1v9a2 2 0 0 1-2 2h-1"/><path d="M7 8h7M7 12h7M7 16h4"/></svg><span>News</span></button>' +
      '<button data-bnav="profile"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M5 20a7 7 0 0 1 14 0"/></svg><span>Profile</span></button></div>' +
      '<div id="sh-overlay" class="sh-overlay" style="display:none"><div class="sh-card">' +
      '<div class="lc-title" id="sh-title"></div>' +
      '<div style="background:#fff;border-radius:12px;display:inline-block;padding:10px;margin:10px 0"><img id="sh-qr" width="180" height="180" alt="QR code linking to this match"></div>' +
      
      '<div style="display:flex;gap:8px;margin-top:12px;justify-content:center"><button class="lc-btn" id="sh-copy">Copy link</button><button class="lc-btn alt" id="sh-wa">WhatsApp</button></div>' +
      '<button class="lc-btn alt" id="sh-img" style="width:100%;flex:none;margin-top:8px">Save scorecard as image</button>' +
      '<div id="sh-imgholder" style="display:none;position:fixed;left:-9999px;top:0"></div>' +
      '<div class="lc-sub" id="sh-copied" style="visibility:hidden;margin-top:6px">Link copied</div>' +
      '<button class="lc-btn ghost" id="sh-close" style="margin-top:10px">Close</button></div></div>';
    root.insertAdjacentHTML('beforeend', '<div id="nt-overlay" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:60;align-items:center;justify-content:center">' +
      '<div style="background:var(--card);color:var(--text);border:1px solid var(--line);border-radius:14px;max-width:430px;width:92%;max-width:430px;box-sizing:border-box;max-height:72vh;overflow:auto;padding:14px 16px;text-align:left">' +
      '<div class="lc-title" style="margin-bottom:6px">Notifications</div>' +
      '<div id="nt-cats" style="margin-bottom:8px"></div>' +
      '<div style="border-top:1px solid var(--line);padding-top:8px;margin-bottom:8px">' +
      '<label style="font-size:13px;display:flex;align-items:center;justify-content:flex-start;text-align:left;gap:8px;cursor:pointer;padding:8px 4px;margin:0 -4px;border-radius:8px"><input type="checkbox" id="nt-push" style="margin:0;flex:0 0 auto;width:18px;height:18px"><span>Push alerts on this device</span></label>' +
      '<label style="font-size:13px;display:flex;align-items:center;justify-content:flex-start;text-align:left;gap:8px;cursor:pointer;padding:8px 4px;margin:0 -4px;border-radius:8px"><input type="checkbox" id="nt-hc" style="margin:0;flex:0 0 auto;width:18px;height:18px"><span>High-contrast display</span></label>' +
      '<label style="font-size:13px;display:flex;align-items:center;justify-content:flex-start;text-align:left;gap:8px;cursor:pointer;padding:8px 4px;margin:0 -4px;border-radius:8px"><input type="checkbox" id="nt-theme" style="margin:0;flex:0 0 auto;width:18px;height:18px"><span>Light theme (Indigo day)</span></label>' +
      '<div id="nt-push-note" style="font-size:11px;color:var(--muted);margin-top:2px"></div>' +
      '<button class="lc-btn ghost" id="nt-push-test" style="display:none;margin-top:6px;font-size:12px;padding:6px 10px;width:auto">Send test notification</button>' +
      '<div id="nt-push-scope" style="display:none;font-size:11px;color:var(--muted);margin-top:4px">Push alerts always cover the current live edition, not this archive view.</div></div>' +
      '<div id="nt-list"></div>' +
      '<button class="lc-btn ghost" id="nt-close" style="margin-top:10px;width:100%">Close</button></div></div>');
    try { window.__dataSaver = localStorage.getItem('bc-datasaver') === '1'; } catch (e) {}
    var loBtn = root.querySelector('#lc-logout');
    if (loBtn) loBtn.onclick = function () {
      fetch('/api/logout', { method: 'POST' }).then(function () { location.reload(); }).catch(function () { location.reload(); });
    };
    var svBtn = root.querySelector('#saver-toggle');
    var paintSaver = function () { svBtn.className = 'fav-star' + (window.__dataSaver ? ' on' : ''); document.body.className = window.__dataSaver ? 'saver' : ''; };
    paintSaver();
    svBtn.onclick = function () {
      window.__dataSaver = !window.__dataSaver;
      try { localStorage.setItem('bc-datasaver', window.__dataSaver ? '1' : '0'); } catch (e) {}
      paintSaver();
    };
    var nBtn = root.querySelector('#notif-btn'), nOv = root.querySelector('#nt-overlay');
    var catsBox = root.querySelector('#nt-cats');
    catsBox.innerHTML = NOTIF_CATS.map(function (c) {
      return '<label style="font-size:13px;display:flex;align-items:center;justify-content:flex-start;text-align:left;gap:8px;cursor:pointer;padding:8px 4px;margin:0 -4px;border-radius:8px"><input type="checkbox" data-ncat="' + c[0] + '"' + (notif.prefs[c[0]] ? ' checked' : '') + ' style="margin:0;flex:0 0 auto;width:18px;height:18px;accent-color:var(--gold)"><span>' + esc(c[1]) + '</span></label>';
    }).join('');
    catsBox.addEventListener('change', function (e) {
      var k = e.target && e.target.getAttribute ? e.target.getAttribute('data-ncat') : null;
      if (!k) return;
      notif.prefs[k] = !!e.target.checked;
      try { localStorage.setItem('bc-notif-prefs', JSON.stringify(notif.prefs)); } catch (e2) {}
      paintNotifBadge(); renderNotifPanel();
    });

    /* Web Push opt-in for this device. Permission is requested only from this
       toggle, never on page load. State reflects the real subscription each open. */
    /* item 156: high-contrast mode, per device. Applies platform-wide (same
       localStorage key read by an early script on every page). */
    var hcBox = root.querySelector('#nt-hc');
    if (hcBox) {
      hcBox.checked = document.documentElement.classList.contains('hc');
      hcBox.addEventListener('change', function () {
        document.documentElement.classList.toggle('hc', hcBox.checked);
        try { localStorage.setItem('bc-hc', hcBox.checked ? '1' : '0'); } catch (e) {}
      });
    }
    /* light/dark theme switch (Stadium Hero Indigo): per device, same localStorage
       key read by the early script on every page before first paint. */
    var themeBox = root.querySelector('#nt-theme');
    if (themeBox) {
      themeBox.checked = document.documentElement.classList.contains('light');
      themeBox.addEventListener('change', function () {
        document.documentElement.classList.toggle('light', themeBox.checked);
        try { localStorage.setItem('gss-theme', themeBox.checked ? 'light' : 'dark'); } catch (e) {}
      });
    }
    var pushBox = root.querySelector('#nt-push'), pushNote = root.querySelector('#nt-push-note');
    var pushSupported = ('serviceWorker' in navigator) && ('PushManager' in window) && ('Notification' in window);
    function b64ToUint8(b64) {
      var s = b64.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
      var bin = atob(s), a = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
      return a;
    }
    window.__bcPushFavSync = function () {
      if (!pushSupported || Notification.permission !== 'granted') return;
      navigator.serviceWorker.ready.then(function (reg) {
        return reg.pushManager.getSubscription();
      }).then(function (sub) { if (sub) return pushSyncPrefs(sub); }).catch(function () {});
    };
    function pushTimeout(promise,label) {return Promise.race([promise,new Promise(function(_,reject){setTimeout(function(){reject(new Error(label+' timed out. Close and reopen OUTR GSS, then retry.'));},12000);})]);}
    var pushError='';
    function pushSyncPrefs(sub) {
      return fetch('/api/push-subscribe', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: sub.endpoint, keys: sub.toJSON().keys, prefs: Object.assign({}, notif.prefs, { teams: favs() }) })
      }).then(function(r){if(!r.ok)return r.text().then(function(t){throw new Error('Could not save alerts ('+r.status+'): '+t.slice(0,100));});return r;});
    }
    var isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    var isStandalone = (navigator.standalone === true) || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
    function paintPushState() {
      if (isIOS && !isStandalone) {
        /* iOS delivers web push only to Home Screen web apps, not to a plain
           Safari tab (WebKit, iOS/iPadOS 16.4+). Guide instead of a dead toggle. */
        pushBox.disabled = true;
        pushNote.textContent = 'On iPhone/iPad: tap Share in Safari, then "Add to Home Screen". Open OUTR GSS from the home screen icon and enable push alerts here.';
        return;
      }
      if (!pushSupported) { pushBox.disabled = true; pushNote.textContent = 'Push is not supported in this browser.'; return; }
      if (Notification.permission === 'denied') { pushBox.disabled = true; pushNote.textContent = 'Blocked by the browser - allow notifications for this site in browser settings.'; return; }
      pushTimeout(navigator.serviceWorker.ready,'App setup').then(function (reg) {
        return pushTimeout(reg.pushManager.getSubscription(),'Subscription check');
      }).then(function (sub) {
        pushBox.checked = !!sub && !pushError;
        pushNote.textContent = pushError || (sub ? 'Alerts enabled on this device.' : 'Get wickets, results, fixtures and announcements on this device.');
        var tb = root.querySelector('#nt-push-test');
        if (tb) tb.style.display = sub && !pushError ? 'inline-block' : 'none';
      }).catch(function (e) {pushBox.checked=false;pushBox.disabled=false;pushNote.textContent=e.message;});
    }
    if (ARCHIVE) { var sc = root.querySelector('#nt-push-scope'); if (sc) sc.style.display = 'block'; }
    var testBtn = root.querySelector('#nt-push-test');
    testBtn.addEventListener('click', function () {
      testBtn.disabled = true;
      testBtn.textContent = 'Sending...';
      fetch('/api/push-test', { method: 'POST' }).then(function (r) {
        return r.json().then(function (d) { return { status: r.status, d: d }; });
      }).then(function (res) {
        if (res.status === 200 && res.d.sent > 0) { testBtn.textContent = 'Push service accepted - check your phone'; }
        else if (res.status === 429) { testBtn.textContent = 'Wait a minute before another test'; }
        else if (res.status === 200) { testBtn.textContent = res.d.failed?'Test failed: '+((res.d.deliveries&&res.d.deliveries[0]&&res.d.deliveries[0].reason)||'push service rejected'):'No saved subscription - retry enabling alerts'; }
        else { testBtn.textContent = 'Test failed - try again'; }
        setTimeout(function () { testBtn.disabled = false; testBtn.textContent = 'Send test notification'; }, 8000);
      }).catch(function () {
        testBtn.textContent = 'Test failed - try again';
        setTimeout(function () { testBtn.disabled = false; testBtn.textContent = 'Send test notification'; }, 8000);
      });
    });
    paintPushState();
    pushBox.addEventListener('change', function () {
      if (!pushSupported) return;
      if (!pushBox.checked) {
        navigator.serviceWorker.ready.then(function (reg) { return reg.pushManager.getSubscription(); }).then(function (sub) {
          if (!sub) return;
          fetch('/api/push-unsubscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(function () {});
          return sub.unsubscribe();
        }).then(function () { paintPushState(); }).catch(function () { paintPushState(); });
        return;
      }
      pushBox.disabled = true;
      pushError='';pushNote.textContent='Waiting for notification permission...';
      pushTimeout(Notification.requestPermission(),'Notification permission').then(function (perm) {
        if (perm !== 'granted') throw new Error('Notifications were not allowed. Enable them in your device settings, then retry.');
        pushNote.textContent='Setting up alerts...';
        return pushTimeout(fetch('/api/push-key').then(function (r) {if(!r.ok)throw new Error('Sign in again before enabling alerts.');return r.json();}),'Server key').then(function (d) {
          var key=d.key&&b64ToUint8(d.key);if(!key||key.length!==65||key[0]!==4)throw new Error('Notification setup unavailable: invalid server key.');
          return pushTimeout(navigator.serviceWorker.ready,'App setup').then(function (reg) {
            return pushTimeout(reg.pushManager.getSubscription().then(function(existing){return existing||reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey:key });}),'Push registration');
          });
        }).then(function (sub) { return pushTimeout(pushSyncPrefs(sub),'Saving alerts'); });
      }).catch(function (e) {pushError=e.message||'Alerts could not be enabled. Please retry.';}).then(function () { pushBox.disabled = false; paintPushState(); });
    });
    /* keep server-side prefs in step when a category toggle changes */
    catsBox.addEventListener('change', function () {
      if (!pushSupported || !pushBox.checked) return;
      navigator.serviceWorker.ready.then(function (reg) { return reg.pushManager.getSubscription(); }).then(function (sub) { if (sub) return pushSyncPrefs(sub); }).catch(function () {});
    });
    nBtn.onclick = function () {
      var opening = nOv.style.display === 'none';
      nOv.style.display = opening ? 'flex' : 'none';
      if (opening) {
        notif.seen = Date.now();
        try { localStorage.setItem('bc-notif-seen', String(notif.seen)); } catch (e) {}
        paintNotifBadge(); renderNotifPanel();
      }
    };
    root.querySelector('#nt-close').onclick = function () { nOv.style.display = 'none'; };
    nOv.onclick = function (e) { if (e.target === nOv) nOv.style.display = 'none'; };
    fetchNotifs();
    setInterval(fetchNotifs, 30000);
    var sIn = root.querySelector('#lc-search');
    sIn.addEventListener('input', function () { doSearch(sIn.value); });
    sIn.addEventListener('focus', function () { if (sIn.value.trim().length >= 2) doSearch(sIn.value); });
    root.querySelector('#lc-sresults').addEventListener('click', function (e) {
      if (e.target.closest && e.target.closest('[data-search-all]')) { e.stopPropagation(); doSearch(sIn.value, true); return; }
      var b = e.target.closest ? e.target.closest('[data-skind]') : null;
      if (!b) return;
      var kind = b.getAttribute('data-skind'), id = b.getAttribute('data-sid');
      document.getElementById('lc-sresults').style.display = 'none';
      if (kind === 'team') { view = 'teams'; teamOpen = id; playerOpen = null;
        if (!teamData[id]) fetch(api('team?id=' + encodeURIComponent(id))).then(function (r) { return r.json(); }).then(function (d) { teamData[id] = d; lastHash = null; render(); }).catch(function () {});
      } else if (kind === 'player') { var tid = b.getAttribute('data-stid'); view = 'teams'; teamOpen = tid; playerOpen = id;
        if (!teamData[tid]) fetch(api('team?id=' + encodeURIComponent(tid))).then(function (r) { return r.json(); }).then(function (d) { teamData[tid] = d; lastHash = null; render(); }).catch(function () {});
        if (!playerData[id]) fetch(api('player?id=' + encodeURIComponent(id))).then(function (r) { return r.json(); }).then(function (d) { playerData[id] = d; lastHash = null; render(); }).catch(function () {});
      } else if (kind === 'fixture') {
        view = 'fixtures'; fxMode = 'list'; fxSport = ''; fxTeam = ''; fxStatus = ''; fxDate = '';
        lastHash = null; render();
        var fcard = root.querySelector('[data-fixture-id="' + CSS.escape(id) + '"]');
        if (fcard) fcard.scrollIntoView({ block: 'center' });
        return;
      } else if (kind === 'match') { view = 'live'; focusPending = id; lastHash = null; render(); return; }
      else { view = 'results'; focusPending = id; }
      lastHash = null; render();
    });
    document.addEventListener('click', function (e) { var box = document.getElementById('lc-sresults'); if (box && !e.target.closest || true) { if (box.style.display === 'block' && !(e.target && (e.target.id === 'lc-search' || (e.target.closest && e.target.closest('#lc-sresults'))))) box.style.display = 'none'; } });
    root.querySelector('#sh-close').onclick = function () { root.querySelector('#sh-overlay').style.display = 'none'; };
    root.querySelector('#sh-overlay').onclick = function (e) { if (e.target === this) this.style.display = 'none'; };
    var q = new URLSearchParams(location.search); if (q.get('match')) { focusPending = q.get('match'); view = 'live'; }
    connEl = root.querySelector('#lc-conn');
    var backBtn = root.querySelector('#lc-back-btn');
    if (backBtn) backBtn.onclick = function () { view = 'tournaments'; try { history.replaceState(null, '', '#tournaments'); } catch (e) {} lastHash = null; render(); };
    var gn = document.getElementById('lc-root') || root;
    /* item 157: Enter/Space activates the keyboard-focusable cards/links above,
       reusing the existing delegated click handlers (no duplicate logic). */
    root.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      var t = ev.target && ev.target.closest ? ev.target.closest('[data-open-edition],[data-goto-news],[data-expand]') : null;
      if (!t || /^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(ev.target.tagName)) return;
      ev.preventDefault();
      t.click();
    });
    root.addEventListener('click', function (ev) {
      var t = ev.target && ev.target.closest ? ev.target.closest('[data-goto-news]') : null;
      if (t) { var nv = t.getAttribute('data-goto-news') === 'campus' ? 'campusnews' : 'news'; view = nv; try { history.replaceState(null, '', nv === 'campusnews' ? '#campus-news' : '#news'); } catch (e4) {} lastHash = null; render(); }
    });
    tabEls = Array.prototype.slice.call(root.querySelectorAll('[data-ltab]'));
    tabEls.forEach(function (t) { t.onclick = function () { view = t.getAttribute('data-ltab'); try { history.replaceState(null, '', '#' + view); } catch (e) {} lastHash = null; render(); }; });
    Array.prototype.forEach.call(root.querySelectorAll('[data-bnav]'), function (b) {
      b.onclick = function () {
        var t = b.getAttribute('data-bnav');
        if (t === 'tour') {
          view = 'tournaments';
          try { history.replaceState(null, '', '#'); } catch (e) {}
          lastHash = null; render();
          var scrollToTour = function () {
            var tl = document.getElementById('lc-tour-list');
            if (tl) { var y = tl.getBoundingClientRect().top + (window.scrollY || document.documentElement.scrollTop) - 8; window.scrollTo({ top: y, behavior: 'instant' }); }
          };
          scrollToTour();
          /* layout can grow once live cards/weather paint: re-align once */
          setTimeout(scrollToTour, 350);
          return;
        }
        view = t === 'home' ? 'tournaments' : t;
        try { history.replaceState(null, '', t === 'home' ? '#' : '#' + view); } catch (e) {}
        lastHash = null; render();
        if (t === 'home') window.scrollTo(0, 0);
      };
    });
    rootEl = root.querySelector('#live-body');
    /* the home hero's fan-prediction card (#lc-pred) sits OUTSIDE #live-body, so the
       delegated handler below never saw those taps - dead 'Tap to pick' buttons.
       Delegate at root too; in-body picks are stopPropagation'd before bubbling here. */
    root.addEventListener('click', function (e) {
      var pt = e.target && e.target.closest ? e.target.closest('[data-predict]') : null;
      if (pt) { e.stopPropagation(); var pp = pt.getAttribute('data-predict').split(':'); castPrediction(pp[0], pp[1]); }
    });
    /* Profile view controls: reuse the existing header/overlay handlers so
       behaviour stays identical (theme, data saver, notifications, sign out). */
    rootEl.addEventListener('click', function (e) {
      var pf2 = e.target && e.target.closest ? e.target.closest('[data-pf]') : null;
      if (!pf2) return;
      var act = pf2.getAttribute('data-pf');
      if (act === 'theme') { var tb = root.querySelector('#nt-theme'); if (tb) { tb.checked = !!pf2.checked; tb.dispatchEvent(new Event('change')); } }
      else if (act === 'saver') { var sv2 = document.getElementById('saver-toggle'); if (sv2) sv2.click(); lastHash = null; render(); }
      else if (act === 'notif') { var nb2 = document.getElementById('notif-btn'); if (nb2) nb2.click(); }
      else if (act === 'logout') { fetch('/api/logout', { method: 'POST' }).then(function () { location.reload(); }).catch(function () { location.reload(); }); }
    });
    rootEl.addEventListener('change', function (e) {
      var h2 = e.target.closest ? e.target.closest('[data-h2h]') : null;
      if (h2) { if (h2.getAttribute('data-h2h') === 'a') h2hA = h2.value; else h2hB = h2.value; h2hErr = ''; return; }
      var f = e.target.closest ? e.target.closest('[data-fxf]') : null;
      if (!f) return;
      var k = f.getAttribute('data-fxf'), v = f.value;
      if (k === 'sport') fxSport = v; else if (k === 'team') fxTeam = v; else if (k === 'status') fxStatus = v; else if (k === 'date') fxDate = v;
      lastHash = null; render();
    });
    rootEl.addEventListener('click', function (e) {
      var hg = e.target.closest ? e.target.closest('[data-h2h-go]') : null;
      if (hg) {
        e.stopPropagation();
        if (!h2hA || !h2hB) { h2hErr = 'Pick both teams first.'; lastHash = null; render(); return; }
        if (h2hA === h2hB) { h2hErr = 'Pick two different teams.'; lastHash = null; render(); return; }
        h2hErr = ''; h2hLoading = true; lastHash = null; render();
        fetch(api('headtohead?a=' + encodeURIComponent(h2hA) + '&b=' + encodeURIComponent(h2hB)))
          .then(function (r) { return r.ok ? r.json() : r.text().then(function (t) { throw new Error(t); }); })
          .then(function (d) { h2hData = d; h2hKey = h2hA + '|' + h2hB; h2hLoading = false; lastHash = null; render(); })
          .catch(function (err) { h2hErr = (err && err.message) || 'Could not load the comparison.'; h2hLoading = false; lastHash = null; render(); });
        return;
      }
      var oe = e.target.closest ? e.target.closest('[data-open-edition]') : null;
      if (oe) {
        var oeid = oe.getAttribute('data-open-edition');
        if (pub.edition && oeid === pub.edition.id && !ARCHIVE) { view = 'live'; try { history.replaceState(null, '', '#live'); } catch (e3) {} lastHash = null; render(); }
        else location.href = 'live.html?edition=' + encodeURIComponent(oeid);
        return;
      }
      var ot = e.target.closest ? e.target.closest('[data-open-tournament]') : null;
      if (ot) { e.stopPropagation(); view = 'live'; try { history.replaceState(null, '', '#live'); } catch (e2) {} lastHash = null; render(); return; }
      var sh = e.target.closest ? e.target.closest('[data-share]') : null;
      if (sh) { e.stopPropagation(); openShare(sh.getAttribute('data-share')); return; }
      var fb = e.target.closest ? e.target.closest('[data-fav]') : null;
      if (fb) { e.stopPropagation(); toggleFav(fb.getAttribute('data-fav')); lastHash = null; render(); return; }
      var pb = e.target.closest ? e.target.closest('[data-pfav]') : null;
      if (pb) { e.stopPropagation(); togglePFav(pb.getAttribute('data-pfav')); lastHash = null; render(); return; }
      var fxm = e.target.closest ? e.target.closest('[data-fxmode]') : null;
      if (fxm) { e.stopPropagation(); var mv = fxm.getAttribute('data-fxmode'); if (mv === 'clear') { fxSport = fxTeam = fxStatus = fxDate = ''; } else { fxMode = mv; } lastHash = null; render(); return; }
      var fxd = e.target.closest ? e.target.closest('[data-fxday]') : null;
      if (fxd) { e.stopPropagation(); fxSelDay = fxd.getAttribute('data-fxday'); lastHash = null; render(); return; }
      var fxn = e.target.closest ? e.target.closest('[data-fxmonth]') : null;
      if (fxn) { e.stopPropagation(); var yy = parseInt(fxMonth.slice(0, 4), 10), mm = parseInt(fxMonth.slice(5, 7), 10); if (fxn.getAttribute('data-fxmonth') === 'prev') { mm--; if (mm < 1) { mm = 12; yy--; } } else { mm++; if (mm > 12) { mm = 1; yy++; } } fxMonth = yy + '-' + String(mm).padStart(2, '0'); fxSelDay = null; lastHash = null; render(); return; }
      var vt = e.target.closest ? e.target.closest('[data-vote]') : null;
      if (vt) { e.stopPropagation(); var parts = vt.getAttribute('data-vote').split(':'); castVote(parts[0], parseInt(parts[1], 10)); return; }
      var pt = e.target.closest ? e.target.closest('[data-predict]') : null;
      if (pt) { e.stopPropagation(); var pp = pt.getAttribute('data-predict').split(':'); castPrediction(pp[0], pp[1]); return; }
      var mt = e.target.closest ? e.target.closest('[data-mctab]') : null;
      if (mt) { e.stopPropagation(); var mp = mt.getAttribute('data-mctab').split('|'); mcTabs[mp[0]] = mp[1]; lastHash = null; render(); return; }
      var rk = e.target.closest ? e.target.closest('[data-rkey]') : null;
      if (rk) { focusPending = rk.getAttribute('data-rkey'); view = 'live'; lastHash = null; render(); return; }
      var card = e.target.closest ? e.target.closest('[data-expand]') : null;
      if (card) { var k = card.getAttribute('data-expand'); expanded = expanded === k ? null : k;
        if (expanded) { var lb = card.querySelector('.lc-title'); addRecent(k, lb ? lb.textContent : k); }
        lastHash = null; render(); return; }
      var sc = e.target.closest ? e.target.closest('[data-sc]') : null;
      if (sc) {
        var id = sc.getAttribute('data-sc');
        if (scOpen === id) { scOpen = null; lastHash = null; render(); return; }
        scOpen = id;
        if (!scData[id]) fetch(api('scorecard?id=' + encodeURIComponent(id))).then(function (r) { return r.json(); }).then(function (d) { scData[id] = d; lastHash = null; render(); }).catch(function () {});
        lastHash = null; render(); return;
      }
      var tm = e.target.closest ? e.target.closest('[data-team]') : null;
      if (tm) {
        var tid = tm.getAttribute('data-team');
        view = 'teams'; teamOpen = tid; playerOpen = null;
        if (!teamData[tid]) fetch(api('team?id=' + encodeURIComponent(tid))).then(function (r) { return r.json(); }).then(function (d) { teamData[tid] = d; lastHash = null; render(); }).catch(function () {});
        lastHash = null; render(); return;
      }
      var pl = e.target.closest ? e.target.closest('[data-player]') : null;
      if (pl) {
        var pid = pl.getAttribute('data-player');
        playerOpen = pid;
        if (!playerData[pid]) fetch(api('player?id=' + encodeURIComponent(pid))).then(function (r) { return r.json(); }).then(function (d) { playerData[pid] = d; lastHash = null; render(); }).catch(function () {});
        lastHash = null; render(); return;
      }
      var bt = e.target.closest ? e.target.closest('[data-back-teams]') : null;
      if (bt) { teamOpen = null; playerOpen = null; lastHash = null; render(); return; }
      var bk = e.target.closest ? e.target.closest('[data-back-team]') : null;
      if (bk) { playerOpen = null; lastHash = null; render(); return; }
    });
    if (!ARCHIVE) feed.start();
    render();
    timer = setInterval(render, 1000);
  }
  return { boot: boot };
})();
function renderGate(root) {
  /* split spectator gate: Student / Teacher / Admin entries (user request Nov 2).
     Entry separation only - after sign-in everyone lands in the same shared GSS
     app (user 15:08). Admin routes to the staff console; selecting it grants
     nothing - server-side roles stay authoritative. */
  var mode = 'pick', signup = false;
  var ROLES = {
    student: { name: 'Student', idLabel: 'Registration number', idPH: 'e.g. 2101234567', idAuto: 'username',
      sub: 'Live scores with your registration number' },
    teacher: { name: 'Teacher', idLabel: 'Email', idPH: 'you@outr.ac.in', idAuto: 'username',
      sub: 'Live scores with your email' }
  };
  function head() {
    return '<header class="lc-header"><img class="lc-brand" src="logos/outr-gss-192.png" alt="OUTR GSS" style="border-radius:14px">' +
      '<div style="flex:1"><h1>OUTR GSS</h1><p id="lc-sub">Live scores for students and teachers</p></div></header>';
  }
  function field(id, label, type, ph, auto) {
    return '<label class="dim gate-label" for="' + id + '">' + label + '</label>' +
      '<input class="gate-input" id="' + id + '"' + (type ? ' type="' + type + '"' : '') +
      (ph ? ' placeholder="' + ph + '"' : '') + (auto ? ' autocomplete="' + auto + '"' : '') +
      (type === 'password' ? '' : ' autocapitalize="none"') + '>';
  }
  function paint() {
    if (mode === 'pick') {
      root.innerHTML = head() + '<div class="live-card" style="max-width:420px;margin:20px auto">' +
        '<div class="lc-title" style="margin-bottom:4px">Sign in</div>' +
        '<div class="lc-sub" style="margin-bottom:14px">Live scores, points table and stats are for registered students and teachers.</div>' +
        '<button class="gate-role" data-role="student"><span class="gr-badge">STUDENT</span><span><span class="gr-name">Student</span><br><span class="gr-sub">' + ROLES.student.sub + '</span></span></button>' +
        '<button class="gate-role" data-role="teacher"><span class="gr-badge">TEACHER</span><span><span class="gr-name">Teacher</span><br><span class="gr-sub">' + ROLES.teacher.sub + '</span></span></button>' +
        '<button class="gate-role" data-role="admin"><span class="gr-badge">ADMIN</span><span><span class="gr-name">Admin</span><br><span class="gr-sub">Tournament staff sign-in</span></span></button></div>';
      root.querySelectorAll('[data-role]').forEach(function (b) {
        b.onclick = function () {
          var r = b.getAttribute('data-role');
          if (r === 'admin') { location.href = 'admin.html'; return; }
          mode = r; signup = false; paint();
        };
      });
      return;
    }
    var R = ROLES[mode];
    var fields = signup
      ? (mode === 'student'
        ? field('g-name', 'Name', null, null, 'name') +
          field('g-user', R.idLabel, null, R.idPH, R.idAuto) +
          field('g-contact', 'Contact number', 'tel', null, 'tel') +
          field('g-branch', 'Branch', null, null, null) +
          field('g-year', 'Year', null, null, null) + field('g-email', 'Email (confirm after sign-in)', 'email', null, 'email')
        : field('g-name', 'Name', null, null, 'name') +
          field('g-user', R.idLabel, 'email', R.idPH, R.idAuto) +
          field('g-dept', 'School/department', null, null, 'organization-title')) +
        field('g-pass', 'Password', 'password', null, 'new-password') +
        field('g-pass2', 'Confirm password', 'password', null, 'new-password')
      : field('g-user', R.idLabel, mode === 'teacher' ? 'email' : null, R.idPH, R.idAuto) +
        field('g-pass', 'Password', 'password', null, 'current-password') + (mode === 'student' ? field('g-email', 'Email (optional, confirm after sign-in)', 'email', null, 'email') : '');
    root.innerHTML = head() + '<div class="live-card" style="max-width:420px;margin:20px auto">' +
      '<div class="gate-tabs"><button class="gate-tab' + (signup ? '' : ' on') + '" id="g-t-in">Sign in</button>' +
      '<button class="gate-tab' + (signup ? ' on' : '') + '" id="g-t-up">Create account</button></div>' +
      '<div class="lc-title" style="margin-bottom:10px">' + R.name + (signup ? ' - create account' : ' - sign in') + '</div>' +
      fields +
      (signup ? '<div class="lc-sub" style="margin-top:10px;font-size:12px">' + (mode === 'teacher'
        ? 'Teacher accounts are self-reported - the organizers do not verify your email or school/department.'
        : 'Your details are self-reported - the organizers do not verify them.') + '</div>' : '') +
      '<div id="g-err" class="err" style="display:none;margin-top:2px"></div>' +
      '<button class="lc-btn" id="g-go" style="width:100%;margin-top:12px">' + (signup ? 'Create account' : 'Sign in') + '</button>' +
      (signup ? '' : '<div class="lc-sub" style="margin-top:10px;font-size:12px"><a href="/forgot.html">Forgot your password?</a> Email reset if available, or ask an organizer.</div>') +
      '<button class="gate-back" id="g-back">&larr; Back to all sign-in options</button></div>';
    var err = root.querySelector('#g-err'), go = root.querySelector('#g-go');
    function fail(t) { err.textContent = t; err.style.display = 'block'; }
    function v(id) { var el = root.querySelector('#' + id); return el ? el.value : ''; }
    function submit() {
      err.style.display = 'none';
      var body;
      if (signup) {
        if (v('g-pass') !== v('g-pass2')) { fail('Passwords do not match.'); return; }
        body = { kind: mode, name: v('g-name').trim(), username: v('g-user').trim(), password: v('g-pass'), password2: v('g-pass2') };
        if (mode === 'student') { body.contact = v('g-contact').trim(); body.branch = v('g-branch').trim(); body.year = v('g-year').trim(); }
        if (mode === 'teacher') body.dept = v('g-dept').trim();
        if (!body.name || !body.username || !body.password) { fail('Fill in every field.'); return; }
        if (mode === 'student' && (!body.contact || !body.branch || !body.year)) { fail('Fill in every field.'); return; }
        if (mode === 'teacher' && !body.dept) { fail('Fill in every field.'); return; }
      } else {
        body = { username: v('g-user').trim(), password: v('g-pass') };
        if (!body.username || !body.password) { fail('Enter your ID and password.'); return; }
      }
      go.disabled = true;
      fetch(signup ? '/api/spectator-signup' : '/api/login', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      }).then(async function (r) {
        go.disabled = false;
        if (r.ok) { var email=v('g-email').trim(); if(email){try{sessionStorage.setItem('gss-recovery-draft',email);}catch(e){} location.href='/recovery.html';}else location.reload(); return; }
        fail((await r.text()) || 'Could not sign in. Try again.');
      }).catch(function () { go.disabled = false; fail('Network error. Check your connection and try again.'); });
    }
    go.onclick = submit;
    root.querySelectorAll('.gate-input').forEach(function (el) {
      el.addEventListener('keydown', function (e) { if (e.key === 'Enter') submit(); });
    });
    root.querySelector('#g-t-in').onclick = function () { signup = false; paint(); };
    root.querySelector('#g-t-up').onclick = function () { signup = true; paint(); };
    root.querySelector('#g-back').onclick = function () { mode = 'pick'; signup = false; paint(); };
  }
  paint();
}
window.addEventListener('DOMContentLoaded', function () {
  var el = document.getElementById('live-app');
  if (!el) return;
  fetch('/api/me').then(function (r) { if (!r.ok) throw new Error('me ' + r.status); return r.json(); }).then(function (me) {
    if (!me || typeof me !== 'object' || !('role' in me)) throw new Error('me shape');  /* /api/me always carries a role key (null = signed out); a 200 without it is off-contract -> unknown */
    if (!me.role) { renderGate(el); return; }
    Live.boot(el);
  }).catch(function () {
    /* sign-in check unreachable: render an explicit UNKNOWN state with retry.
       Signed-out is a known answer (ok response, no role); a network/server
       failure is unknown - never fail open into the shell by default. */
    el.innerHTML = '<header class="lc-header"><img class="lc-brand" src="logos/outr-gss-192.png" alt="OUTR GSS" style="border-radius:14px">' +
      '<div style="flex:1"><h1>OUTR GSS</h1><p id="lc-sub">Live scores for students and teachers</p></div></header>' +
      '<div style="padding:18px 16px"><div class="lc-title" style="margin-bottom:8px">Sign-in check unavailable</div>' +
      '<div class="lc-sub" style="margin-bottom:14px">We could not reach the server to check your sign-in. Nothing here is loaded yet - check your connection and try again.</div>' +
      '<button class="gate-role" id="g-retry"><span><span class="gr-name">Retry</span><br><span class="gr-sub">Reload and check sign-in again</span></span></button></div>';
    document.getElementById('g-retry').onclick = function () { location.reload(); };
  });
});
