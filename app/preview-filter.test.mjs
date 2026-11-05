/* item 112: pure-decision coverage for the report-preview scope validation and
   malformed-result flagging. DB probes are simulated facts; the decision must
   reject exact misses (with partial-match counts disclosed), warn (not reject)
   on combination mismatches and shared names, and never validate filters the
   report does not apply. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewFilterDecision, malformedResultRows, REPORT_APPLIES } from '../src/worker.js';

const base = { sport: '', team: '', player: '', match: '' };

test('unknown sport rejected 400', () => {
  const d = previewFilterDecision({ ...base, sport: 'nosuch' }, { sportKnown: false });
  assert.equal(d.reject.status, 400);
  assert.equal(d.reject.error, 'unknown-sport');
});

test('known sport passes', () => {
  const d = previewFilterDecision({ ...base, sport: 'cricket' }, { sportKnown: true });
  assert.equal(d.reject, null);
});

test('team exact miss with partial matches: 404 disclosing partial count', () => {
  const d = previewFilterDecision({ ...base, team: 'Alpha' }, { sportKnown: true, team: { exact: 0, partial: 2, sports: [] } });
  assert.equal(d.reject.status, 404);
  assert.equal(d.reject.error, 'team-not-found');
  assert.match(d.reject.message, /2 partial name match/);
});

test('team exact miss with no matches at all (wrong edition / deleted probes yield this)', () => {
  const d = previewFilterDecision({ ...base, team: 'Ghost XI' }, { sportKnown: true, team: { exact: 0, partial: 0, sports: [] } });
  assert.equal(d.reject.status, 404);
  assert.doesNotMatch(d.reject.message, /partial/);
});

test('duplicate teams sharing one exact name: warning, not rejection', () => {
  const d = previewFilterDecision({ ...base, team: 'Shared Name' }, { sportKnown: true, team: { exact: 2, partial: 0, sports: ['cricket', 'kabaddi'] } });
  assert.equal(d.reject, null);
  assert.ok(d.warnings.some(w => /2 teams share/.test(w)));
});

test('team exists but not under the selected sport: warning, report honestly empty', () => {
  const d = previewFilterDecision({ ...base, sport: 'cricket', team: 'Kho Kings' }, { sportKnown: true, team: { exact: 1, partial: 0, sports: ['khokho'] } });
  assert.equal(d.reject, null);
  assert.ok(d.warnings.some(w => /not under sport cricket/.test(w)));
});

test('duplicate players sharing a name: warning', () => {
  const d = previewFilterDecision({ ...base, player: 'A KUMAR' }, { sportKnown: true, player: { exact: 2, partial: 0 } });
  assert.equal(d.reject, null);
  assert.ok(d.warnings.some(w => /2 players share/.test(w)));
});

test('player exact miss with partials: 404', () => {
  const d = previewFilterDecision({ ...base, player: 'Kum' }, { sportKnown: true, player: { exact: 0, partial: 3 } });
  assert.equal(d.reject.status, 404);
  assert.equal(d.reject.error, 'player-not-found');
});

test('match exact miss with partial id matches: 404 disclosing count', () => {
  const d = previewFilterDecision({ ...base, match: 'mmvx' }, { sportKnown: true, match: { exact: 0, partial: 4, sports: [] } });
  assert.equal(d.reject.status, 404);
  assert.equal(d.reject.error, 'match-not-found');
  assert.match(d.reject.message, /4 partial id match/);
});

test('deleted match / wrong edition probes (exact 0, partial 0): 404', () => {
  const d = previewFilterDecision({ ...base, match: 'cricket:gone' }, { sportKnown: true, match: { exact: 0, partial: 0, sports: [] } });
  assert.equal(d.reject.status, 404);
});

test('match exists but is a different sport: warning', () => {
  const d = previewFilterDecision({ ...base, sport: 'cricket', match: 'kabaddi:k1' }, { sportKnown: true, match: { exact: 1, partial: 0, sports: ['kabaddi'] } });
  assert.equal(d.reject, null);
  assert.ok(d.warnings.some(w => /not a cricket match/.test(w)));
});

test('a filter the report does not apply is never validated (points ignores match)', () => {
  /* route only sets probes.match when REPORT_APPLIES[type] includes match */
  assert.ok(REPORT_APPLIES.points.indexOf('match') === -1);
  const d = previewFilterDecision({ ...base, match: 'anything' }, { sportKnown: true });
  assert.equal(d.reject, null);
  assert.deepEqual(d.warnings, []);
});

test('malformed recorded text flagged in BOTH supported result columns, one count per row', () => {
  /* scorecards carries the recorded result under 'match_result', results under
     'result' - both must be scanned; a row bad in both counts once */
  const scCols = ['match_id', 'sport', 'innings', 'team', 'runs', 'overs', 'all_out', 'match_result'];
  assert.equal(malformedResultRows(scCols, [['m1', 'cricket', 1, 'A', 100, '20.0', '', '? won by undefined']]), 1);
  assert.equal(malformedResultRows(scCols, [['m2', 'cricket', 1, 'A', 100, '20.0', '', 'A won by 5 runs']]), 0);
  const bothCols = ['result', 'match_result'];
  assert.equal(malformedResultRows(bothCols, [['? won by undefined', 'null']]), 1, 'row with both columns bad counts once');
  assert.equal(malformedResultRows(bothCols, [['A won', 'null']]), 1);
});

test('malformed result rows flagged without alteration', () => {
  const cols = ['match_id', 'sport', 'result', 'winner'];
  assert.equal(malformedResultRows(cols, [['m1', 'cricket', '? won by undefined', '']]), 1);
  assert.equal(malformedResultRows(cols, [['m2', 'cricket', 'Black Panthers won by walkover', 'Black Panthers']]), 0);
  assert.equal(malformedResultRows(cols, [['m3', 'cricket', 'null', '']]), 1);
  assert.equal(malformedResultRows(cols, [['m4', 'cricket', null, '']]), 0);
  assert.equal(malformedResultRows(['a', 'b'], [[1, 2]]), 0);
});

test('LIKE broadening after exact validation: overlap warning for teams', () => {
  const d = previewFilterDecision({ ...base, team: 'Alpha' }, { sportKnown: true, team: { exact: 1, partial: 0, overlap: 2, sports: ['cricket'] } });
  assert.equal(d.reject, null);
  assert.ok(d.warnings.some(w => /also matches 2 other team name/.test(w)));
});

test('SQL wildcard characters inside an exact recorded name: warning, NO exact overlap count claimed', () => {
  const d = previewFilterDecision({ ...base, team: '50% Club' }, { sportKnown: true, team: { exact: 1, partial: 0, overlap: 3, sports: ['cricket'] } });
  assert.equal(d.reject, null);
  assert.ok(d.warnings.some(w => /wildcard characters/.test(w) && /may match more teams/.test(w)));
  /* the probe counts escaped-literal matches but the download's LIKE is
     unescaped - for wildcard names the numeric overlap would be a false
     precision, so only the "may match more" disclosure is shown */
  assert.ok(!d.warnings.some(w => /also matches \d+ other team name/.test(w)), 'no exact overlap claim for wildcard names');
});

test('SQL wildcard characters inside a match id: disclosed, no exact overlap count', () => {
  const d = previewFilterDecision({ ...base, match: 'm_1' }, { sportKnown: true, match: { exact: 1, partial: 0, overlap: 2, sports: ['cricket'] } });
  assert.equal(d.reject, null);
  assert.ok(d.warnings.some(w => /wildcard characters/.test(w) && /may match more matches/.test(w)));
  assert.ok(!d.warnings.some(w => /substring of \d+ other match id/.test(w)), 'no exact overlap claim for wildcard match ids');
});

test('match id LIKE widening after exact existence: overlap warning', () => {
  const d = previewFilterDecision({ ...base, match: 'cricket:m1' }, { sportKnown: true, match: { exact: 1, partial: 0, overlap: 1, sports: ['cricket'] } });
  assert.equal(d.reject, null);
  assert.ok(d.warnings.some(w => /substring of 1 other match id/.test(w)));
});

test('player overlap warning', () => {
  const d = previewFilterDecision({ ...base, player: 'A KUMAR' }, { sportKnown: true, player: { exact: 1, partial: 0, overlap: 4 } });
  assert.equal(d.reject, null);
  assert.ok(d.warnings.some(w => /also matches 4 other player name/.test(w)));
});

/* Download parity: the CSV download is serialized by the same reportCsv the
   route uses, from the same rep.rows Preview counts (preview returns
   total = bodyRows.length, rows = bodyRows.slice(0, PREVIEW_LIMIT)). Round-trip
   the serializer through a strict CSV parser and require cell-for-cell
   equality, including names containing SQL wildcard characters, commas,
   quotes and newlines. */
import { reportCsv } from '../src/worker.js';

function parseCsv(text) {
  const rows = []; let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

test('download parity: CSV round-trips every preview-counted row cell-for-cell', () => {
  const rows = [
    ['team', 'player', 'result'],
    ['100%_XI', 'Identity Person', 'won by 5 runs'],
    ['Legacy Alpha', 'Quote "Q", Comma, Name', 'tied\n(decided by countback)'],
    ['Identity Squad Three', null, ''],
  ];
  const text = reportCsv(rows);
  const parsed = parseCsv(text);
  const expected = rows.map(r => r.map(v => String(v == null ? '' : v)));
  assert.deepEqual(parsed, expected);
  /* preview semantics: total counts every body row the download carries */
  const bodyRows = rows.slice(1);
  assert.equal(parsed.length - 1, bodyRows.length);
});

test('download parity: line count survives embedded newlines inside quoted cells', () => {
  const rows = [['a', 'b'], ['x\ny', 'z'], ['p', 'q']];
  const parsed = parseCsv(reportCsv(rows));
  assert.equal(parsed.length, 3);
  assert.equal(parsed[1][0], 'x\ny');
});
