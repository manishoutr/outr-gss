/* item 112 r3: deterministic deferred-response harness for the reports picker
   loader, driving the ACTUAL handler (repload.js, the same module admin.js
   calls) with mocked delayed APIs whose settle order is chosen explicitly.
   Covers the A->B->A orders a rapid-switch live test cannot force: old
   success after a newer load, old failure after a newer load, revisit-A
   edition switching, tab switch mid-flight, and malformed response shapes. */
const RepLoad = require('./repload.js');
let n = 0, bad = 0;
function t(name, fn) { return Promise.resolve().then(fn).then(() => { n++; console.log('ok ' + n + ' - ' + name); }, (e) => { bad++; console.error('FAIL - ' + name + ': ' + (e && e.message)); }); }
function assert(c, m) { if (!c) throw new Error(m); }
function deferred() { let res, rej; const p = new Promise((a, b) => { res = a; rej = b; }); return { p, res, rej }; }
function mockApi() {
  const calls = [];
  const api = function (u) { const d = deferred(); d.url = u; calls.push(d); return d.p; };
  return { api, calls };
}
function payload(teams, players, fixtures, matches) {
  return [
    { teams: teams || [{ id: 't1', name: 'Alpha' }] },
    { players: players || [{ id: 'p1', name: 'One' }] },
    { fixtures: fixtures || [{ id: 'f1' }] },
    { matches: matches || [{ id: 'm1' }] }
  ];
}
function settleAll(callGroup, value) { callGroup.forEach(d => d.res(value[callGroup.indexOf(d)])); }
function S(ed) { return { tab: 'reports', edition: ed }; }

(async function () {
  await t('old success after a newer load is discarded; newer load applies', async () => {
    const s = S('ed-A'), m = mockApi(); let dones = 0;
    const done = () => dones++;
    const p1 = RepLoad.load(s, m.api, done);           // load 1 (older)
    const g1 = m.calls.splice(0);
    const p2 = RepLoad.load(s, m.api, done);           // load 2 (newer)
    const g2 = m.calls.splice(0);
    const pay1 = payload([{ id: 'OLD' }], null, null, null);
    settleAll(g1, pay1); await p1;                      // late old success
    assert(s.repTeams === undefined, 'old success must not write lists');
    const pay2 = payload([{ id: 'NEW' }], null, null, null);
    settleAll(g2, pay2); await p2;
    assert(s.repTeams && s.repTeams[0].id === 'NEW', 'newer load applies');
    assert(dones === 2, 'done called for both loads');
  });

  await t('old failure after a newer successful load changes nothing', async () => {
    const s = S('ed-A'), m = mockApi();
    const p1 = RepLoad.load(s, m.api, () => {});
    const g1 = m.calls.splice(0);
    const p2 = RepLoad.load(s, m.api, () => {});
    const g2 = m.calls.splice(0);
    settleAll(g2, payload([{ id: 'NEW' }])); await p2;
    assert(s.repTeams && s.repTeams[0].id === 'NEW', 'newer load applied');
    g1.forEach(d => d.rej(new Error('network'))); await p1;
    assert(s.repTeams && s.repTeams[0].id === 'NEW', 'late old failure never clears newer lists');
  });

  await t('current failure yields the disclosed unavailable state (null lists), never partial', async () => {
    const s = S('ed-A'), m = mockApi(); let dones = 0;
    const p1 = RepLoad.load(s, m.api, () => dones++);
    m.calls.splice(0).forEach(d => d.rej(new Error('down'))); await p1;
    assert(s.repTeams === null && s.repPlayers === null && s.repFixtures === null && s.repMatches === null, 'all lists null');
    assert(dones === 1, 'done called');
  });

  await t('A->B->A revisit: only the final A load lands', async () => {
    const s = S('ed-A'), m = mockApi();
    const p1 = RepLoad.load(s, m.api, () => {});       // A (token 1)
    const g1 = m.calls.splice(0);
    s.edition = 'ed-B';
    const p2 = RepLoad.load(s, m.api, () => {});       // B (token 2)
    const g2 = m.calls.splice(0);
    s.edition = 'ed-A';
    const p3 = RepLoad.load(s, m.api, () => {});       // revisit A (token 3)
    const g3 = m.calls.splice(0);
    settleAll(g1, payload([{ id: 'A1' }])); await p1;   // stale token + stale edition
    assert(s.repTeams === undefined, 'first A discarded');
    settleAll(g2, payload([{ id: 'B2' }])); await p2;   // stale token + stale edition
    assert(s.repTeams === undefined, 'B discarded');
    settleAll(g3, payload([{ id: 'A3' }])); await p3;
    assert(s.repTeams && s.repTeams[0].id === 'A3', 'final A applies');
  });

  await t('tab switch mid-flight discards even the current-token response', async () => {
    const s = S('ed-A'), m = mockApi();
    const p1 = RepLoad.load(s, m.api, () => {});
    const g1 = m.calls.splice(0);
    s.tab = 'home';                                     // user leaves Reports before responses land
    settleAll(g1, payload([{ id: 'LATE' }])); await p1;
    assert(s.repTeams === undefined, 'response after tab switch never writes lists');
  });

  await t('malformed success shape becomes the unavailable state, never a partial list', async () => {
    const s = S('ed-A'), m = mockApi();
    const p1 = RepLoad.load(s, m.api, () => {});
    const g = m.calls.splice(0);
    g[0].res({ teams: 'not-an-array' }); g[1].res({ players: [] }); g[2].res({ fixtures: [] }); g[3].res({ matches: [] });
    await p1;
    assert(s.repTeams === null && s.repPlayers === null && s.repFixtures === null && s.repMatches === null, 'strict shape failure -> all null');
  });

  console.log(bad ? ('FAILURES: ' + bad) : 'repload harness: all scenarios passed');
  process.exit(bad ? 1 : 0);
})();
