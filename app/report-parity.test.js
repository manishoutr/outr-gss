/* item 112 r3: END-TO-END preview/download parity through the real /api/data
   handler (MatchRoom.fetch) with a stateful stub D1. Not a serializer
   round-trip: the preview JSON response body and the CSV response body are
   fetched separately with identical filters and compared row-for-row after
   properly stripping the CSV '# ' metadata lines. Covers an overlap case
   (team name partially matching another team, exactly what the download's
   LIKE does) and an ignored-filter case (a filter the report does not apply
   is never validated, only disclosed). */
import { MatchRoom } from '../src/worker.js';
import assert from 'node:assert';

let n = 0, bad = 0;
async function t(name, fn) { try { await fn(); n++; console.log('ok ' + n + ' - ' + name); } catch (e) { bad++; console.error('FAIL - ' + name + ': ' + (e && e.message)); } }

const EDITION = { id: 'ed-1', name: 'TestEd', status: 'active', config: '{}' };
const TEAMS = [{ id: 't-alpha', name: 'Alpha', sport: 'cricket' }, { id: 't-alphab', name: 'Alpha B', sport: 'cricket' }];
const PLAYER_ROWS = [
  { reg_no: '1', name: 'One', branch: '', role: 'player', team_id: 't-alpha', status: 'approved' },
  { reg_no: '2', name: 'Two', branch: '', role: 'player', team_id: 't-alpha', status: 'approved' },
  { reg_no: '3', name: 'Three', branch: '', role: 'player', team_id: 't-alphab', status: 'approved' }
];
const MATCH_ROWS = [
  { id: 'cricket:m1', sport: 'cricket', result: 'Alpha won by 5 runs', winner: 'Alpha', match_type: 'pool', approved: 1, completed_at: 1000 },
  { id: 'cricket:m2', sport: 'cricket', result: 'Beta won by 2 wickets', winner: 'Beta', match_type: 'pool', approved: 1, completed_at: 2000 }
];

function makeEnv() {
  const statements = [];
  const env = {
    SCORER_TOKEN: 'test-master-token',
    DB: {
      prepare(sql) {
        statements.push(sql);
        const q = {
          async first() {
            if (sql.indexOf('FROM editions WHERE id=?') !== -1) return { ...EDITION };
            if (sql.indexOf('FROM teams WHERE edition_id=? AND lower(name) LIKE ?') !== -1) return { n: 2 };   /* Alpha + Alpha B */
            return null;
          },
          async all() {
            if (sql.indexOf('FROM players p LEFT JOIN squad_members') !== -1) return { results: PLAYER_ROWS.map(r => ({ ...r })) };
            if (sql.indexOf('FROM matches WHERE edition_id=?') !== -1) return { results: MATCH_ROWS.map(r => ({ ...r })) };
            if (sql.indexOf('FROM teams WHERE edition_id=? AND lower(name)=?') !== -1) return { results: [{ sport: 'cricket' }] };
            return { results: [] };
          },
          async run() { return { meta: { changes: 1 } }; }
        };
        q.bind = () => q;
        return q;
      }
    }
  };
  const store = new Map();
  const state = {
    storage: { get: async k => store.get(k), put: async (k, v) => store.set(k, v), delete: async k => store.delete(k), list: async () => new Map() },
    blockConcurrencyWhile: fn => fn(), waitUntil: () => {}, getWebSockets: () => [], acceptWebSocket: () => {}
  };
  return { env, state, statements };
}

function parseCsv(text) {
  const rows = []; let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) { if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; } else field += c; }
    else if (c === '"') inQ = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}
function csvBodyRows(csvText) {
  /* strip metadata lines properly: only leading '# ' comment lines, never a
     data row that merely contains '#' inside a quoted cell */
  const lines = csvText.split('\n');
  let i = 0;
  while (i < lines.length && lines[i].startsWith('# ')) i++;
  return parseCsv(lines.slice(i).join('\n'));
}
const get = (path) => new Request('https://x' + path, { headers: { 'x-scorer-token': 'test-master-token' } });

(async function () {
  await t('overlap case: preview body and CSV body carry identical rows, overlap warning in preview', async () => {
    const { env, state } = makeEnv();
    const room = new MatchRoom(state, env);
    const qs = '?type=players&team=Alpha&edition=ed-1';
    const pv = await room.fetch(get('/api/data/report-preview' + qs));
    assert.strictEqual(pv.status, 200, 'preview 200');
    const p = await pv.json();
    assert.strictEqual(p.ok, true);
    assert.strictEqual(p.total, 3, 'preview total counts all broadened rows');
    assert.strictEqual(p.rows.length, 3);
    assert.ok(p.warnings.some(w => w.indexOf('also matches 1 other team name(s)') !== -1), 'overlap warning present: ' + JSON.stringify(p.warnings));
    const ex = await room.fetch(get('/api/data/export' + qs + '&format=csv'));
    assert.strictEqual(ex.status, 200, 'export 200');
    const csvText = await ex.text();
    const csvRows = csvBodyRows(csvText);
    assert.deepStrictEqual(csvRows[0], p.columns, 'CSV header row == preview columns');
    assert.strictEqual(csvRows.length - 1, p.total, 'CSV data-row count == preview total');
    assert.deepStrictEqual(csvRows.slice(1), p.rows.map(r => r.map(v => String(v == null ? '' : v))), 'every CSV row cell-for-cell == preview rows');
  });

  await t('ignored-filter case: player filter on results is never validated, disclosed ignored, bodies identical', async () => {
    const { env, state, statements } = makeEnv();
    const room = new MatchRoom(state, env);
    const qs = '?type=results&player=Whoever&edition=ed-1';
    const pv = await room.fetch(get('/api/data/report-preview' + qs));
    assert.strictEqual(pv.status, 200, 'preview 200 - an inapplicable filter must never reject');
    const p = await pv.json();
    assert.ok(p.ignored.some(x => x.indexOf('player=') !== -1), 'player filter disclosed as ignored: ' + JSON.stringify(p.ignored));
    const playerProbes = statements.filter(s => s.indexOf('FROM players WHERE edition_id=? AND lower(name)=?') !== -1);
    assert.strictEqual(playerProbes.length, 0, 'no existence probe issued for an inapplicable filter');
    const ex = await room.fetch(get('/api/data/export' + qs + '&format=csv'));
    const csvRows = csvBodyRows(await ex.text());
    assert.deepStrictEqual(csvRows[0], p.columns);
    assert.strictEqual(csvRows.length - 1, p.total);
    assert.deepStrictEqual(csvRows.slice(1), p.rows.map(r => r.map(v => String(v == null ? '' : v))));
  });

  console.log(bad ? ('FAILURES: ' + bad) : 'report-parity e2e: all scenarios passed');
  process.exit(bad ? 1 : 0);
})();
