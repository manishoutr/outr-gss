/* Item 65: per-sport rule defaults (organizer-set, server-validated).
   1) validSportRules: strict shape - known sports/fields only, integer bounds
      matching the setup screens, booleans only where specified; unknown
      sports/fields and wrong types are REJECTED, never silently normalized.
   2) Engine defaults untouched: each sport engine's own built-in defaults remain
      the fallback when no organizer default exists (no-config fallback).
   3) New-match-only consumption: prefill happens in setup screens (draft/vBadSetup/
      setupView); engine configs are snapshots taken at match creation - the engines
      must NOT reference GSS_sportRules at scoring time. */
const fs = require('fs');
let n = 0, bad = 0;
let nBeh = 0, nSg = 0;
function ok(cond, name) { n++; nBeh++; if (!cond) { bad++; console.error('FAIL [behavioral]', name); } }
function sg(cond, name) { n++; nSg++; if (!cond) { bad++; console.error('FAIL [source-guard]', name); } }

(async function () {
  const m = await import('../src/worker.js');
  const f = m.validSportRules;
  ok(typeof f === 'function', 'validSportRules exported');

  ok(f(null).ok && f(null).rules === null, 'null -> ok, no rules');
  ok(f(undefined).ok && f(undefined).rules === null, 'undefined -> ok, no rules');
  const good = f({ cricket: { oversPerInnings: 6, freeHit: true }, badminton: { gamesToWin: 2, pointsPerGame: 21, deuceCap: 30 } });
  ok(good.ok && good.rules.cricket.oversPerInnings === 6 && good.rules.cricket.freeHit === true && good.rules.badminton.pointsPerGame === 21, 'valid multi-sport config passes');

  ok(!f('cricket').ok, 'string rejected');
  ok(!f([1]).ok, 'array rejected');
  ok(!f({ quidditch: { hoops: 3 } }).ok, 'unknown sport rejected');
  ok(!f({ cricket: { goldenSnitch: 150 } }).ok, 'unknown field rejected');
  ok(!f({ cricket: 'fast' }).ok, 'non-object sport config rejected');
  ok(!f({ cricket: { oversPerInnings: 0 } }).ok, 'below lower bound rejected');
  ok(!f({ cricket: { oversPerInnings: 51 } }).ok, 'above upper bound rejected');
  ok(!f({ cricket: { oversPerInnings: 6.5 } }).ok, 'non-integer rejected');
  ok(!f({ cricket: { oversPerInnings: '6' } }).ok, 'string number rejected');
  ok(!f({ cricket: { freeHit: 'yes' } }).ok, 'non-boolean freeHit rejected');
  ok(!f({ kabaddi: { squadSize: 4 } }).ok, 'kabaddi squadSize below screen min rejected');
  ok(f({ khokho: { turns: 2 } }).ok && f({ khokho: { turns: 8 } }).ok, 'khokho turns bounds inclusive');

  const cleared = f({});
  ok(cleared.ok && cleared.rules === null, 'all-empty object -> null (clears stored defaults)');

  /* 2) engine fallback defaults still present in source (untouched) */
  const eng = fs.readFileSync(__dirname + '/engine.js', 'utf8');
  sg(/config\.oversPerInnings is required/.test(eng), 'cricket engine still requires explicit oversPerInnings (no invented engine default)');
  const bad2 = fs.readFileSync(__dirname + '/badminton.js', 'utf8');
  sg(/pointsPerGame:\s*21/.test(bad2), 'badminton engine default intact');
  const s2 = fs.readFileSync(__dirname + '/sports2.js', 'utf8');

  /* 3) new-match-only: engines and scoring paths never read organizer defaults live */
  for (const file of ['engine.js', 'badminton.js', 'basketball.js', 'kabaddi.js', 'khokho.js']) {
    const src = fs.readFileSync(__dirname + '/' + file, 'utf8');
    ok(!/GSS_sportRules/.test(src), file + ' does not read organizer defaults at scoring time');
  }
  /* prefill exists at the setup screens */
  sg(/GSS_sportRules\(\)\.cricket/.test(fs.readFileSync(__dirname + '/app.js', 'utf8')), 'cricket draft prefills from organizer defaults');
  sg(/b65r\.gamesToWin \|\| 2/.test(fs.readFileSync(__dirname + '/sports.js', 'utf8')), 'badminton setup prefills with fallback 2');
  sg(/r65\.quarters \|\| 4/.test(s2), 'basketball setup prefills with fallback 4');
  sg(/r65\.setsToWin \|\| 3/.test(s2) && /r65\.setsToWin \|\| 4/.test(s2), 'volleyball/TT selects prefill with their own fallbacks');

  /* admin round-trip: form builds + submits the full sportRules object */
  const adm = fs.readFileSync(__dirname + '/admin.js', 'utf8');
  sg(/function readSportRules\(\)/.test(adm), 'admin readSportRules present');
  sg(/sportRules: sr65/.test(adm) && /sr65 && sr65\.__invalid/.test(adm), 'admin config POST submits sportRules with the invalid-guard first');

  /* public exposure next to dls */
  const w = fs.readFileSync(__dirname + '/../src/worker.js', 'utf8');
  sg(/dls, rules \}/.test(w), 'public editions exposes rules alongside dls');


  /* 4) readSportRules (admin full-object editor) behavior contract, evaluated
        from source with a stub DOM: hidden-sport retention, blank-field clearing,
        freeHit absent-vs-false roundtrip */
  const admSrc = fs.readFileSync(__dirname + '/admin.js', 'utf8');
  const fnStart = admSrc.indexOf('function readSportRules()');
  ok(fnStart !== -1, 'readSportRules source located');
  const fnEnd = admSrc.indexOf('\n  }', fnStart);
  const fnSrc = admSrc.slice(fnStart, fnEnd) + '\n  }';
  function makeHarness(stored, inputs, fhChecked) {
    /* inputs: [{sport, field, value}] simulating visible .ed-sr inputs */
    const S = { dov: { edition: { config: { sportRules: stored } } } };
    const document = {
      querySelectorAll: function (sel) {
        if (sel !== '.ed-sr') return [];
        return inputs.map(function (i) { return { getAttribute: function (k) { return k === 'data-sport' ? i.sport : i.field; }, value: i.value }; });
      },
      querySelector: function (sel) {
        if (sel !== '.ed-sr-freehit') return null;
        return fhChecked === null ? null : { checked: fhChecked };
      }
    };
    const fn = new Function('S', 'document', 'Array', 'Object', fnSrc + '; return readSportRules();');
    return fn(S, document, Array, Object);
  }
  let r = makeHarness({ badminton: { gamesToWin: 2 }, cricket: { oversPerInnings: 6, freeHit: true } },
    [{ sport: 'cricket', field: 'oversPerInnings', value: '' }, { sport: 'cricket', field: 'maxOversPerBowler', value: '2' }], false);
  ok(r && r.badminton && r.badminton.gamesToWin === 2, 'hidden-sport stored rules retained on save');
  ok(r && r.cricket && r.cricket.maxOversPerBowler === 2 && r.cricket.oversPerInnings == null, 'visible blanked field cleared, filled field kept');
  ok(r && r.cricket && !('freeHit' in r.cricket), 'freeHit unchecked -> absent (not stored false)');
  r = makeHarness({ cricket: { oversPerInnings: 6, freeHit: false } },
    [{ sport: 'cricket', field: 'oversPerInnings', value: '6' }], false);
  ok(r && r.cricket && !('freeHit' in r.cricket) && r.cricket.oversPerInnings === 6, 'explicit stored false freeHit normalizes to absent safely');
  r = makeHarness({}, [{ sport: 'cricket', field: 'oversPerInnings', value: '' }], false);
  ok(r === null, 'nothing stored + all blank -> null (clears key)');
  r = makeHarness({ badminton: { gamesToWin: 2 } }, [{ sport: 'cricket', field: 'oversPerInnings', value: '' }], false);
  ok(r && r.badminton && !r.cricket, 'visible all-blank sport cleared, hidden sport kept');
  /* malformed stored entry does not crash the editor */
  r = makeHarness({ cricket: 'garbage' }, [{ sport: 'cricket', field: 'oversPerInnings', value: '6' }], false);
  ok(r && r.cricket && r.cricket.oversPerInnings === 6 && typeof r.cricket === 'object', 'malformed stored sport entry replaced, editor does not crash');

  /* 5) worker merge semantics: omitted key preserves, explicit null clears,
        public exposure fail-closes on malformed stored config */
  sg(/hasOwnProperty\.call\(b\.config, 'sportRules'\)/.test(w), 'worker guards on explicit sportRules key presence (omitted key -> untouched)');
  sg(/if \(vr\.rules\) merged\.sportRules = vr\.rules; else delete merged\.sportRules;/.test(w), 'explicit null/empty -> key deleted only');
  sg(/catch \(err2\) \{\}/.test(w), 'public exposure fails closed on unparseable config');
  ok(!f('garbage').ok && !f({ cricket: 'x' }).ok, 'malformed stored sportRules fails validation (public exposure then emits null)');

  /* 6) cross-edition isolation: public map reads each edition row's own config */
  sg(/rows\.results \|\| \[\]\)\.map\(e =>/.test(w) && /JSON\.parse\(e\.config \|\| '\{\}'\)/.test(w), 'public editions map derives rules per-edition from its own config');

  /* 7) manager exclusion: config POST sits behind the same admin/master gate as
        other config writes (managers excluded by MANAGER_SUBS) */
  sg(/MANAGER_SUBS/.test(w), 'manager-subscription exclusion list present on data routes');


  /* 8) r3: bounds mirror the actual setup screens */
  ok(!f({ volleyball: { setsToWin: 1 } }).ok, 'volleyball setsToWin 1 rejected (select offers 2/3 only)');
  ok(f({ volleyball: { setsToWin: 2 } }).ok && f({ volleyball: { setsToWin: 3 } }).ok, 'volleyball setsToWin 2 and 3 accepted');
  ok(!f({ volleyball: { setsToWin: 4 } }).ok, 'volleyball setsToWin 4 rejected');
  ok(f({ tabletennis: { setsToWin: 4 } }).ok && !f({ tabletennis: { setsToWin: 5 } }).ok, 'TT setsToWin 2-4 only');
  ok(!f({ volleyball: { decidingPoints: 26 } }).ok && f({ volleyball: { decidingPoints: 25 } }).ok, 'decidingPoints max 25 (UI max)');
  ok(!f({ tabletennis: { pointsPerSet: 22 } }).ok && f({ tabletennis: { pointsPerSet: 21 } }).ok, 'TT pointsPerSet max 21 (UI max)');
  ok(!f({ basketball: { quarters: 7 } }).ok && f({ basketball: { quarters: 6 } }).ok, 'basketball quarters max 6 (UI max)');
  ok(!f({ cricket: { maxOversPerBowler: 4 } }).ok, 'maxOversPerBowler not advertised (no setup field/engine consumer)');

  /* 9) r3: prototype-chain keys are untrusted input, rejected as unknowns */
  const mal1 = JSON.parse('{"__proto__":{"oversPerInnings":99}}');
  const r1 = f(mal1);
  ok(!r1.ok, 'sport key "__proto__" rejected');
  ok(({}).oversPerInnings !== 99, 'no prototype pollution from malicious sport key');
  ok(!f(JSON.parse('{"constructor":{"x":1}}')).ok, 'sport key "constructor" rejected');
  ok(!f(JSON.parse('{"toString":{"x":1}}')).ok, 'sport key "toString" rejected');
  ok(!f({ cricket: JSON.parse('{"__proto__":{"polluted":1}}') }).ok, 'field key "__proto__" rejected');
  ok(!f({ cricket: JSON.parse('{"constructor":6}') }).ok, 'field key "constructor" rejected');
  const goodRules = f({ cricket: { oversPerInnings: 6 } }).rules;
  ok(JSON.parse(JSON.stringify(goodRules)).cricket.oversPerInnings === 6, 'validated output survives JSON roundtrip');

  /* 10) r3: readSportRules never truncates typed decimals */
  r = makeHarness({}, [{ sport: 'cricket', field: 'oversPerInnings', value: '6.5' }], false);
  ok(r && r.__invalid && /whole number/.test(r.__invalid) && /oversPerInnings/.test(r.__invalid), 'typed decimal rejected client-side with specific field feedback');
  r = makeHarness({}, [{ sport: 'cricket', field: 'oversPerInnings', value: '6' }], false);
  ok(r && r.cricket && r.cricket.oversPerInnings === 6, 'whole number still accepted');

  /* 11) r3: GSS_applyRulePrefill behavior - untouched fields refresh, edits kept */
  const appSrc = fs.readFileSync(__dirname + '/app.js', 'utf8');
  const afStart = appSrc.indexOf('window.GSS_applyRulePrefill = function');
  ok(afStart !== -1, 'GSS_applyRulePrefill source located');
  const afEnd = appSrc.indexOf('\n};', afStart);
  const applyFn = new Function('window', 'd', 'pf', appSrc.slice(afStart, afEnd) + '\n}; return window.GSS_applyRulePrefill(d, pf);');
  const fakeWin = {};
  let d0 = { overs: '', bpo: '6', freeHit: '' };
  applyFn(fakeWin, d0, { overs: '6', bpo: '6', freeHit: '1' });
  ok(d0.overs === '6' && d0.freeHit === '1', 'initial prefill applied to an untouched draft');
  d0.overs = '8'; d0._touched = { overs: true }; /* scorer typed an override */
  applyFn(fakeWin, d0, { overs: '10', bpo: '6', freeHit: '' });
  ok(d0.overs === '8', 'typed override survives a defaults refresh');
  ok(d0.freeHit === '', 'untouched freeHit follows the refreshed defaults');
  /* the case equality-to-previous-default got wrong: scorer deliberately typed
     a value equal to the old default - it must still count as an override */
  let d1 = { overs: '', bpo: '6', freeHit: '' };
  applyFn(fakeWin, d1, { overs: '6', bpo: '6', freeHit: '' });
  d1._touched = { overs: true }; /* typed 6, same as the default */
  applyFn(fakeWin, d1, { overs: '10', bpo: '6', freeHit: '' });
  ok(d1.overs === '6', 'typed value equal to the old default stays pinned (touch tracking, not equality)');

  /* 12) r3: edition helper - exists synchronously, strict isolation */
  const edSrc = fs.readFileSync(__dirname + '/edition.js', 'utf8');
  function editionHarness(editions, selectedId) {
    const listeners = {};
    const win = {};
    const els = {};
    const dispatched = [];
    const doc = { dispatchEvent: function (ev) { dispatched.push(ev); }, getElementById: function (id) { return els[id] || null; } };
    const ls = { getItem: function (k) { return k === 'gss-scorer-edition' ? selectedId : null; }, setItem: function () {} };
    const cbs = [];
    let catchCb = null;
    const fetchStub = function () { const p = { then: function (cb) { cbs.push(cb); return p; }, catch: function (cb) { catchCb = cb; return p; } }; return p; };
    const CustomEvent = function () {};
    new Function('window', 'document', 'localStorage', 'fetch', 'CustomEvent', 'encodeURIComponent', edSrc)(win, doc, ls, fetchStub, CustomEvent, encodeURIComponent);
    return { win: win, els: els, dispatched: dispatched,
      resolve: function (list) { const i = cbs.length - 2; const d = cbs[i]({ ok: true, json: function () { return { editions: list }; } }); try { cbs[i + 1](d); } catch (e) { if (catchCb) catchCb(); } },
      resolveRaw: function (payload) { const i = cbs.length - 2; const d = cbs[i]({ ok: true, json: function () { return payload; } }); try { cbs[i + 1](d); } catch (e) { if (catchCb) catchCb(); } },
      failFetch: function () { const i = cbs.length - 2; try { cbs[i]({ ok: false, status: 500 }); } catch (e) { if (catchCb) catchCb(); } } };
  }
  let h = editionHarness([], 'ed-A');
  ok(typeof h.win.GSS_sportRules === 'function' && Object.keys(h.win.GSS_sportRules()).length === 0, 'helper exists before fetch resolves and returns no rules');
  h.resolve([{ id: 'ed-A', status: 'active', is_default: true, rules: { cricket: { oversPerInnings: 6 } } }]);
  ok(h.win.GSS_sportRules().cricket.oversPerInnings === 6, 'selected edition rules returned after resolve');
  h = editionHarness([], 'ed-B');
  h.resolve([{ id: 'ed-A', status: 'active', is_default: true, rules: { cricket: { oversPerInnings: 6 } } }]);
  ok(Object.keys(h.win.GSS_sportRules()).length === 0, 'selected edition absent from list -> NO rules (never another edition\'s)');
  h = editionHarness([], null);
  h.resolve([{ id: 'ed-A', status: 'active', is_default: true, rules: { cricket: { oversPerInnings: 6 } } }]);
  ok(h.win.GSS_sportRules().cricket.oversPerInnings === 6, 'no selection -> default edition rules');

  /* 13) r3: draft resets on edition switch (source-level wiring check on the
        draft entry guard, plus the ready-listener re-apply path) */
  sg(/S\.setup && S\.setup\._edition !== curEd\) S\.setup = null/.test(appSrc), 'draft resets when the selected edition changes');
  sg(/addEventListener\('gss-edition-ready'/.test(appSrc) && /GSS_applyRulePrefill\(S\.setup, cricketRulePrefill\(\)\)/.test(appSrc), 'late-arriving editions refresh an untouched draft');


  /* 14) r4: editions status lifecycle - pending gates setup, ready opens it,
     verified fetch failure opens it with built-ins (never a silent race) */
  h = editionHarness([], 'ed-A');
  ok(h.win.GSS_editionsStatus === 'pending', 'status pending before the fetch resolves');
  h.resolve([{ id: 'ed-A', status: 'active', is_default: true, rules: {} }]);
  ok(h.win.GSS_editionsStatus === 'ready', 'status ready after a successful fetch');
  h = editionHarness([], 'ed-A');
  h.failFetch();
  ok(h.win.GSS_editionsStatus === 'error', 'verified fetch failure -> status error (built-ins used knowingly)');
  ok(h.dispatched.length >= 1, 'ready event dispatched even on fetch failure so gates open');
  ok(Object.keys(h.win.GSS_sportRules()).length === 0, 'rules helper stays empty on fetch failure');

  /* 15) r4: rule field sync - typed values survive a late fetch, untouched
     fields adopt the tournament defaults when they arrive (slow-fetch race) */
  function fakeEl(id, type) { return { id: id, type: type || 'number', value: '', checked: false, listeners: {}, addEventListener: function (ev, cb) { (this.listeners[ev] = this.listeners[ev] || []).push(cb); }, fire: function (ev) { (this.listeners[ev] || []).forEach(function (cb) { cb(); }); } }; }
  h = editionHarness([], 'ed-A');
  h.els['bad-games'] = fakeEl('bad-games'); h.els['bad-games'].value = '2';
  h.els['bad-points'] = fakeEl('bad-points'); h.els['bad-points'].value = '21';
  const bdFields = [{ id: 'bad-games', field: 'gamesToWin', fallback: 2 }, { id: 'bad-points', field: 'pointsPerGame', fallback: 21 }];
  h.win.GSS_ruleFieldSync('badminton', bdFields); /* initial pass while fetch pending */
  h.els['bad-games'].value = '3'; h.els['bad-games'].fire('input'); /* scorer types before the fetch resolves */
  h.resolve([{ id: 'ed-A', status: 'active', is_default: true, rules: { badminton: { gamesToWin: 5, pointsPerGame: 29 } } }]);
  h.win.GSS_ruleFieldSync('badminton', bdFields); /* ready-event refresh */
  ok(h.els['bad-games'].value === '3', 'typed games value survives the late-arriving defaults');
  ok(h.els['bad-points'].value === '29', 'untouched points field adopts the tournament default on arrival');
  /* checkbox fields sync too, and touched checkboxes are left alone */
  h = editionHarness([], 'ed-A');
  h.els['su-freehit'] = fakeEl('su-freehit', 'checkbox');
  h.resolve([{ id: 'ed-A', status: 'active', is_default: true, rules: { cricket: { freeHit: true } } }]);
  h.win.GSS_ruleFieldSync('cricket', [{ id: 'su-freehit', field: 'freeHit', fallback: false }]);
  ok(h.els['su-freehit'].checked === true, 'checkbox prefill applies when untouched');
  h.els['su-freehit'].checked = false; h.els['su-freehit'].fire('change');
  h.win.GSS_ruleFieldSync('cricket', [{ id: 'su-freehit', field: 'freeHit', fallback: false }]);
  ok(h.els['su-freehit'].checked === false, 'unchecked-by-scorer checkbox stays unchecked on refresh');

  /* 16) r4: picker gate + admin in-place error (source guards; the DOM-value
        preservation itself is verified live on staging) */
  sg(/GSS_rulesGate\(\) : 'ok'\) === 'pending'/.test(fs.readFileSync(__dirname + '/sports.js', 'utf8')), 'picker new-match buttons gated while editions load');
  sg(/ed-save-err/.test(adm) && !/sr65 && sr65\.__invalid.*render\(\)/.test(adm.replace(/\/\*[\s\S]*?\*\//g, '')), 'admin save failures render in place (no form rebuild)');

  sg(/__scorer\.isActive\(\)/.test(fs.readFileSync(__dirname + '/sports.js', 'utf8')) && /isActive: function \(\) \{ return APP_ACTIVE; \}/.test(fs.readFileSync(__dirname + '/app.js', 'utf8')), 'picker refresh on ready-event must not paint over an active cricket setup');


  /* 17) r5: verified fetch failure is never silent - gate stays closed until
     retry succeeds or the scorer explicitly acknowledges built-in defaults */
  h = editionHarness([], 'ed-A');
  h.failFetch();
  ok(h.win.GSS_rulesGate() === 'error', 'gate closed after verified fetch failure');
  h.win.GSS_ackBuiltins();
  ok(h.win.GSS_rulesGate() === 'ok', 'explicit scorer acknowledgement opens the gate with built-ins');
  h = editionHarness([], 'ed-A');
  h.failFetch();
  h.win.GSS_editionsRetry();
  ok(h.win.GSS_editionsStatus === 'pending' && h.win.GSS_rulesGate() === 'pending', 'retry returns the gate to pending');
  h.resolve([{ id: 'ed-A', status: 'active', is_default: true, rules: {} }]);
  ok(h.win.GSS_editionsStatus === 'ready' && h.win.GSS_rulesGate() === 'ok', 'retry success opens the gate');
  /* malformed 200 payload must become the error path, never ready */
  h = editionHarness([], 'ed-A');
  h.resolveRaw({ unexpected: true });
  ok(h.win.GSS_editionsStatus === 'error' && h.dispatched.length >= 1, 'malformed 200 payload -> error path with event, not silent ready');
  ok(h.win.GSS_rulesGate() === 'error', 'gate closed on malformed payload');

  /* 18) r5: typed rule values survive required re-renders, reset on new match */
  h = editionHarness([], 'ed-A');
  h.resolve([{ id: 'ed-A', status: 'active', is_default: true, rules: { badminton: { gamesToWin: 5 } } }]);
  const bdF = [{ id: 'bad-games', field: 'gamesToWin', fallback: 2 }];
  h.els['bad-games'] = fakeEl('bad-games');
  h.win.GSS_ruleFieldSync('badminton', bdF);
  ok(h.els['bad-games'].value === '5', 'default applied to fresh setup');
  h.els['bad-games'].value = '3'; h.els['bad-games'].fire('input'); /* scorer types */
  h.els['bad-games'] = fakeEl('bad-games'); h.els['bad-games'].value = '5'; /* validation re-render rebuilds from defaults */
  h.win.GSS_ruleFieldSync('badminton', bdF);
  ok(h.els['bad-games'].value === '3', 'typed value restored onto the rebuilt input (not just skip-synced)');
  h.win.GSS_ruleStateReset('badminton'); /* genuine new match */
  h.els['bad-games'] = fakeEl('bad-games');
  h.win.GSS_ruleFieldSync('badminton', bdF);
  ok(h.els['bad-games'].value === '5', 'after a new match, defaults apply fresh again');

  /* 19) r5: source guards for the concrete fixes */
  sg(/data-ed-retry/.test(fs.readFileSync(__dirname + '/sports.js', 'utf8')) && /data-ed-builtin/.test(fs.readFileSync(__dirname + '/sports.js', 'utf8')), 'picker error state offers retry and explicit built-in acknowledgement');
  sg(/ed-create-err/.test(adm) && /function edCreateErr/.test(adm), 'create-tournament errors render in the create form');
  sg(!/ed-save[\s\S]{0,400}Dates must be YYYY-MM-DD\.'; return render\(\)/.test(adm), 'save-settings date validation no longer rebuilds the form');
  sg(/GSS_ruleStateReset\('badminton'\)/.test(fs.readFileSync(__dirname + '/sports.js', 'utf8')) && /GSS_ruleStateReset\(sport\)/.test(s2), 'rule touch state resets on genuine new match (badminton + mod2)');

  console.log(bad ? 'FAIL ' + bad + '/' + n : 'OK ' + n + '/' + n, '(behavioral ' + nBeh + ', source-guard ' + nSg + ')');
  process.exit(bad ? 1 : 0);
})();
