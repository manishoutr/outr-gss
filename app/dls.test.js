/* Item 51 D/L Standard Edition - verification against the official table and
   the published worked examples. Run in the deploy gate. */
const D = require('./dls.js');
let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); }
}

/* --- table spot values cross-checked against BOTH the ICC sheet and the
       independently mirrored CCUA/ECB copies (same official figures) --- */
ok('50 ov 0 wkts = 100.0', D.resource(50, 0) === 100.0);
ok('25 ov 0 wkts = 66.5', D.resource(25, 0) === 66.5);
ok('20 ov 4 wkts = 44.6', D.resource(20, 4) === 44.6);
ok('10 ov 5 wkts = 26.1', D.resource(10, 5) === 26.1);
ok('15 ov 2 wkts = 42.6', D.resource(15, 2) === 42.6);
ok('25 ov 2 wkts = 60.5', D.resource(25, 2) === 60.5);
ok('40 ov 0 wkts = 89.3', D.resource(40, 0) === 89.3);
ok('30 ov 0 wkts = 75.1', D.resource(30, 0) === 75.1);
ok('20 ov 1 wkt = 54.8', D.resource(20, 1) === 54.8);
ok('15 ov 1 wkt = 44.1', D.resource(15, 1) === 44.1);
ok('0 ov = 0 all wickets', D.resource(0, 0) === 0 && D.resource(0, 9) === 0);
ok('1 ov 9 wkts = 2.5', D.resource(1, 9) === 2.5);
ok('T20 innings start (20 ov 0 wkts) = 56.6', D.resource(20, 0) === 56.6);

/* cricket notation: 20.3 overs = 20 overs 3 balls, interpolated between rows */
const r203 = D.resource(20.3, 4);
ok('20.3 ov 4 wkts interpolates between R(20,4)=44.6 and R(21,4)=45.8', r203 === 45.2, r203);
ok('string overs accepted', D.resource('20', 4) === 44.6);

/* --- clause 3: resource lost by a suspension --- */
ok('suspension 40->30 ov, 0 wkts: lost 89.3-75.1=14.2', D.resourceLost({ oversLeft: 40, wicketsLost: 0 }, 30) === 14.2);
ok('suspension terminated innings: resume resource 0 (3.4)', D.resourceLost({ oversLeft: 10, wicketsLost: 5 }, null) === 26.1);

/* --- clause 3.5: multiple suspensions accumulate --- */
ok('two suspensions accumulate: R2 = 100-14.2-10.7 = 75.1',
  D.resourcesAvailable(50, [
    { atStop: { oversLeft: 40, wicketsLost: 0 }, resumeOversLeft: 30 },
    { atStop: { oversLeft: 20, wicketsLost: 1 }, resumeOversLeft: 15 }
  ]) === 75.1);

/* --- clause 5.6: revised targets --- */
ok('R2=R1: T = S+1', JSON.stringify(D.revisedTarget(250, 100, 100)) === JSON.stringify({ target: 251, par: 250 }));
ok('25-ov chase of 250: T = floor(250*66.5/100)+1 = 167', D.revisedTarget(250, 100, 66.5).target === 167, D.revisedTarget(250, 100, 66.5));
ok('two-suspension chase of 300: T = floor(300*75.1/100)+1 = 226', D.revisedTarget(300, 100, 75.1).target === 226, D.revisedTarget(300, 100, 75.1));

/* R2>R1 needs explicit G50 - no silent default allowed */
let threw = false;
try { D.revisedTarget(200, 73.9, 100); } catch (e) { threw = /G50/.test(e.message); }
ok('R2>R1 without G50 refuses (organizer input required)', threw);
ok('R2>R1 with G50=200: T = floor(200+26.1*2)+1 = 253', D.revisedTarget(200, 73.9, 100, 200).target === 253, D.revisedTarget(200, 73.9, 100, 200));

/* --- ECB published worked example 7.1.2: chasing 201 (S=200) in 50 overs,
       115/4 after 30 overs, match abandoned. Par = floor(200*(100-44.6)/100) = 110 --- */
const r2 = D.resourcesAvailable(50, [{ atStop: { oversLeft: 20, wicketsLost: 4 }, resumeOversLeft: null }]);
ok('ECB 7.1.2: R2 at abandonment = 55.4', r2 === 55.4, r2);
ok('ECB 7.1.2: par score = 110 (official answer)', D.revisedTarget(200, 100, r2).par === 110, D.revisedTarget(200, 100, r2));

/* T20 both-innings calculation end to end:
   Team 1: 160 off 20 ov uninterrupted (R1=56.6). Team 2 reduced to 10 ov at start (R2=32.1).
   T = floor(160*32.1/56.6)+1 = floor(90.74)+1 = 91 */
ok('T20: 160 (R1 56.6), chase 10 ov (R2 32.1) -> T=91', D.revisedTarget(160, 56.6, 32.1).target === 91, D.revisedTarget(160, 56.6, 32.1));

/* termination of Team 1 mid-innings (3.4): 200/5 at 40 ov in a 50-ov match.
   R1 = 100 - 26.1 = 73.9 (used in the G50 case above) */
ok('Team1 terminated at 40 ov 5 wkts: R1 = 73.9',
  D.resourcesAvailable(50, [{ atStop: { oversLeft: 10, wicketsLost: 5 }, resumeOversLeft: null }]) === 73.9);


/* --- engine integration: revised target drives chase completion and result --- */
const E = require('./engine.js');
const PLAYERS = ['p1','p2','p3','p4','p5','p6','p7','p8','p9','p10','p11'];
function mkMatch(overs) {
  const m = E.newMatch({ oversPerInnings: overs }, { name: 'A', players: PLAYERS }, { name: 'B', players: PLAYERS });
  return m;
}
function batInnings(m, runsPerBall, balls, names) {
  E.startInnings(m, m.innings.length === 0 ? 0 : 1, names[0], names[1], names[2]);
  return scoreBalls(m, runsPerBall, balls, names);
}
function scoreBalls(m, runsPerBall, balls, names) {
  const inn = m.innings[m.innings.length - 1];
  let cur = 0;
  for (let i = 0; i < balls && inn.status === 'live' && m.status !== 'completed'; i++) {
    const d = E.applyDelivery(m, { batRuns: runsPerBall });
    if (i % 6 === 5) E.setNextBowler(m, names[2] + i); /* new bowler each over */
  }
  return inn;
}

/* 10-over match: Team 1 makes 60 (1 run x 60 balls). Team 2 rain-reduced to 5 overs at start.
   R1 = resource(10,0) = 32.1, R2 = resource(5,0) = 17.2.
   T = floor(60*17.2/32.1)+1 = floor(32.15)+1 = 33. Chase must auto-complete at 33. */
(function () {
  const m = mkMatch(10);
  const i1 = batInnings(m, 1, 60, ['a1','a2','a3']);
  ok('fixture: team 1 made 60 off 10 ov', E.teamRuns(i1) === 60, E.teamRuns(i1));
  m.dls = { g50: 200, innings1: { startOvers: 10, suspensions: [] }, innings2: { startOvers: 5, suspensions: [] } };
  E.startInnings(m, 1, 'b1', 'b2', 'b3');
  const ci = E.chaseInfo(m);
  ok('engine chaseInfo: revised target 33 (R1 32.1, R2 17.2)', ci && ci.revised && ci.target === 33 && ci.par === 32, ci);
  const i2 = scoreBalls(m, 1, 33, ['b1','b2','b3']);
  ok('chase auto-completes exactly at revised target 33', m.status === 'completed' && E.teamRuns(i2) === 33, { st: m.status, r: E.teamRuns(i2) });
  ok('result: chase win labelled D/L Standard Edition', m.result && m.result.type === 'chase' && m.result.method === 'D/L Standard Edition', m.result);
})();

/* same fixture, chase ends on 5 ov at 32 = par -> tie */
(function () {
  const m = mkMatch(10);
  batInnings(m, 1, 60, ['a1','a2','a3']);
  m.dls = { g50: 200, innings1: { startOvers: 10, suspensions: [] }, innings2: { startOvers: 5, suspensions: [] } };
  const i2 = batInnings(m, 1, 32, ['b1','b2','b3']);
  if (m.status !== 'completed') { E.declareInnings(m); }
  ok('chase ending on par (32) is a tie, method labelled', m.status === 'completed' && m.result.type === 'tie' && m.result.method === 'D/L Standard Edition', m.result);
})();

/* chase ending at 30: Team 1 wins by par-30 = 2 runs (clause 7 margin vs tie score) */
(function () {
  const m = mkMatch(10);
  batInnings(m, 1, 60, ['a1','a2','a3']);
  m.dls = { g50: 200, innings1: { startOvers: 10, suspensions: [] }, innings2: { startOvers: 5, suspensions: [] } };
  const i2 = batInnings(m, 1, 30, ['b1','b2','b3']);
  if (m.status !== 'completed') { E.declareInnings(m); }
  ok('defend margin = runs short of tie score (2 runs), method labelled', m.result && m.result.type === 'defend' && m.result.margin === '2 runs' && m.result.method === 'D/L Standard Edition', m.result);
})();

/* G50 missing with R2>R1: no completion on uncomputable target, no silent plain-target fallback */
(function () {
  const m = mkMatch(10);
  batInnings(m, 1, 60, ['a1','a2','a3']);
  /* Team 1 innings terminated early by rain (R1 reduced), Team 2 gets full 10 overs -> R2>R1 */
  m.dls = { g50: null, innings1: { startOvers: 10, suspensions: [{ atStop: { oversLeft: 5, wicketsLost: 3 }, resumeOversLeft: null }] }, innings2: { startOvers: 10, suspensions: [] } };
  E.startInnings(m, 1, 'b1', 'b2', 'b3');
  const ci = E.chaseInfo(m);
  ok('R2>R1 without G50: target null + explicit error, never the plain 61', ci && ci.target === null && /G50/.test(ci.error || ''), ci);
  const i2 = scoreBalls(m, 1, 59, ['b1','b2','b3']);
  ok('no auto chase-completion while target uncomputable', m.status !== 'completed' && i2.status === 'live', { st: m.status, inn: i2.status });
  ok('requiredRateSeries refuses to fabricate without target', E.requiredRateSeries(m, i2) === null);
})();

/* no D/L configured: plain behaviour preserved (target = runs+1) */
(function () {
  const m = mkMatch(10);
  batInnings(m, 1, 60, ['a1','a2','a3']);
  E.startInnings(m, 1, 'b1', 'b2', 'b3');
  const ci = E.chaseInfo(m);
  ok('plain chase: target 61, not revised', ci && ci.target === 61 && ci.revised === false, ci);
})();

/* regression lock: a reduced-overs match does NOT start at 100% resources.
   10-over match: innings 1 rain-cut from 10 to 7 after 5 bowled (no wickets):
   R1 = 32.1 - (17.2 - 7.2) = 22.1. S=42, chase 5 overs: R2 = 17.2.
   T = floor(42*17.2/22.1)+1 = floor(32.69)+1 = 33, par 32. */
(function () {
  const R1 = D.resourcesAvailable(10, [{ atStop: { oversLeft: 5, wicketsLost: 0 }, resumeOversLeft: 2 }]);
  ok('10-over start: R1 = 22.1 (not 100-based)', R1 === 22.1, R1);
  const t = D.revisedTarget(42, R1, D.resourcesAvailable(5, []));
  ok('10-over match revised target 33, par 32', t.target === 33 && t.par === 32, t);
  /* second cut mid-chase 5 -> 3 overs at 0 bowled: R2 = 17.2 - (17.2 - 10.6) = 10.6 */
  const R2b = D.resourcesAvailable(5, [{ atStop: { oversLeft: 5, wicketsLost: 0 }, resumeOversLeft: 3 }]);
  const t2 = D.revisedTarget(42, R1, R2b);
  ok('chase cut to 3 overs: target 21, par 20', R2b === 10.6 && t2.target === 21 && t2.par === 20, { R2b, t2 });
})();

(function () {
  /* hardening: interpolation flag, tie-at-par boundary, explicit minimum overs */

  var tr = {};
  D.resourcesAvailable(10, [{ atStop: { oversLeft: 5.3, wicketsLost: 2 }, resumeOversLeft: 3 }], 6, tr);
  ok('mid-over suspension now EXACT ball-by-ball (not interpolated)', tr.interpolated === undefined, tr);
  var tr5 = {};
  D.resourcesAvailable(10, [{ atStop: { oversLeft: 5.2, wicketsLost: 2 }, resumeOversLeft: 3 }], 5, tr5);
  ok('non-6-ball-over mid-over still interpolated + flagged', tr5.interpolated === true, tr5);
  var tr2 = {};
  D.resourcesAvailable(10, [{ atStop: { oversLeft: 5, wicketsLost: 2 }, resumeOversLeft: 3 }], 6, tr2);
  ok('whole-over suspension not interpolated', tr2.interpolated === undefined, tr2);

  /* 10-over match, team 1 scores 60 off 10 (R1 = 32.1). Chase rain-ended after
     2 overs (R2 = 32.1 - R(8,0) 26.4 = 5.7): par = floor(60*5.7/32.1) = 10. */
  function buildRainEndedMatch(minOvers, chaseBalls, chaseRunsAt) {
    var m = mkMatch(10);
    batInnings(m, 1, 60, PLAYERS);
    m.dls = { g50: 200, minOvers: minOvers || null, innings1: { startOvers: 10, suspensions: [] } };
    E.startInnings(m, 1, 'p1', 'p2', 'p3');
    m.dls.innings2 = { startOvers: 10, suspensions: [] };
    var inn = m.innings[1];
    for (var i = 0; i < chaseBalls && inn.status === 'live' && m.status !== 'completed'; i++) {
      E.applyDelivery(m, { batRuns: i < chaseRunsAt ? 1 : 0 });
      if (i % 6 === 5) E.setNextBowler(m, 'p3x' + i);
    }
    var curLimit = inn.oversLimit != null ? inn.oversLimit : 10;
    m.dls.innings2.suspensions.push({
      atStop: { oversLeft: curLimit - Math.floor(inn.deliveries.filter(function (d) { return !d.wide && !d.noBall; }).length / 6) , wicketsLost: E.wicketCount(inn) },
      resumeOversLeft: null, terminated: true, announcedAt: Date.now()
    });
    return m;
  }

  (function () {
    var m = buildRainEndedMatch(null, 12, 10);  // exactly par 10 after 2 overs
    E.declareInnings(m);
    ok('rain-ended chase exactly at par is a tie', m.result && m.result.type === 'tie' && m.result.method === 'D/L Standard Edition', m.result);
  })();

  (function () {
    var m = buildRainEndedMatch(5, 18, 60);  // 18 runs in 3 overs, would beat par
    E.declareInnings(m);
    ok('below organizer minimum overs is no result', m.result && m.result.type === 'no result' && /minimum 5 overs/.test(m.result.margin), m.result);
  })();
  (function () {
    var m = buildRainEndedMatch(3, 18, 60);  // 3 overs = minimum met, 18 runs vs par 15
    E.declareInnings(m);
    ok('minimum met: D/L verdict stands', m.result && m.result.method === 'D/L Standard Edition' && m.result.type === 'chase', m.result);
  })();
})();

/* --- full ball-by-ball conformance: every one of 3010 cells must equal the
     validated transcription (docs/dls/ballbyball/hi-*.json, verified 3010/3010
     against the ICC digital publication, Standard Edition) --- */
(function () {
  var fs = require('fs'), path = require('path');
  var dir = path.join(__dirname, '..', 'docs', 'dls', 'ballbyball');
  var union = {};
  ['hi-08','hi-09','hi-10','hi-11','hi-12','hi-13','hi-14','hi-15','hi-16'].forEach(function (n) {
    var d = JSON.parse(fs.readFileSync(path.join(dir, n + '.json'), 'utf8'));
    Object.keys(d.values).forEach(function (k) { union[k] = d.values[k]; });
  });
  var bad = 0, n = 0;
  for (var b = 0; b <= 300; b++) {
    var ovNot = Math.floor(b / 6) + (b % 6) / 10;
    for (var w = 0; w <= 9; w++) {
      n++;
      var got = D.resource(ovNot, w);
      if (got !== union[b][w]) { bad++; if (bad < 6) console.log('MISMATCH b' + b + ' w' + w + ': got ' + got + ' exp ' + union[b][w]); }
    }
  }
  ok('all 3010 ball-by-ball cells exact vs validated transcription', bad === 0 && n === 3010, { bad: bad, n: n });
  ok('49.5 ov 0 wkts = exact 99.8 (interp would be 99.9)', D.resource(49.5, 0) === 99.8, D.resource(49.5, 0));
  ok('49.5 ov 3 wkts = exact 74.8', D.resource(49.5, 3) === 74.8);
})();
/* --- explicit ball/wicket boundary cases (subset of the 3010-cell check,
     named individually so a regression points at the boundary) --- */
ok('boundary: 0 balls left, 0 wkts = 0.0', D.resource(0, 0) === 0.0, D.resource(0, 0));
ok('boundary: 0 balls left, 9 wkts = 0.0', D.resource(0, 9) === 0.0, D.resource(0, 9));
ok('boundary: 1 ball left (0.1 ov), 0 wkts = 0.6', D.resource(0.1, 0) === 0.6, D.resource(0.1, 0));
ok('boundary: 1 ball left (0.1 ov), 9 wkts = 0.6', D.resource(0.1, 9) === 0.6, D.resource(0.1, 9));
ok('boundary: 300 balls (50.0 ov), 0 wkts = 100.0', D.resource(50, 0) === 100.0, D.resource(50, 0));
ok('boundary: 300 balls (50.0 ov), 9 wkts = 4.7', D.resource(50, 9) === 4.7, D.resource(50, 9));
ok('boundary: 295 balls (49.1 ov), 9 wkts = 4.7', D.resource(49.1, 9) === 4.7, D.resource(49.1, 9));
console.log(fail === 0 ? 'DLS+ENGINE-ALL-PASS (' + pass + ')' : 'DLS-FAILURES:' + fail);
process.exit(fail === 0 ? 0 : 1);
