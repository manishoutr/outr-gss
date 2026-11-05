/* Item 112: empty-scorecards note decision and rendering. Stub-count harness -
   every branch covered without live approved data. The note must use
   observation language (no innings scorecards recorded), never claim how the
   matches were recorded, and never imply the filtered matches exist: it names
   the Results report whose own filters still apply. */
import { scorecardsEmptyNote, buildPdf, buildPrintHtml } from '../src/worker.js';

let fails = 0;
const ok = (cond, label) => { if (!cond) { fails++; console.error('FAIL: ' + label); } };
const str = (b) => Array.from(b).map((c) => String.fromCharCode(c)).join('');

// branch: innings recorded -> null (plain empty note; filtered rows may be absent)
ok(scorecardsEmptyNote(5, 3, 'cricket') === null, 'innings>0 -> null');
ok(scorecardsEmptyNote(1, 0, null) === null, 'innings>0 without matches -> null');
// branch: no approved matches at all -> null (generic "No scorecards yet")
ok(scorecardsEmptyNote(0, 0, 'carrom') === null, 'no matches -> null');
// branch: approved matches, zero innings -> observation-language note
const note = scorecardsEmptyNote(0, 4, 'carrom');
ok(note !== null, 'matches>0 & innings=0 -> note');
ok(note.indexOf('Approved carrom match results exist') === 0, 'names edition/sport-scoped observation');
ok(note.indexOf('no innings scorecards are recorded') !== -1, 'observation language');
ok(note.indexOf('See the Results report') !== -1 && note.indexOf('filters still apply') !== -1, 'points to Results report with filters caveat');
ok(note.indexOf('recorded as results') === -1, 'does NOT claim known recording mode');
const noteAll = scorecardsEmptyNote(0, 9, null);
ok(noteAll.indexOf('this edition.') !== -1 && noteAll.indexOf(' and sport') === -1, 'sport-less variant wording');

// the long note renders in the real PDF bytes (wrapped, WinAnsi-safe)
const rows = [['match_id', 'team', 'result']];
const pdf = buildPdf('OUTR GSS - Scorecards', 'Bijay Cup 2026 · sport: carrom · generated now IST', rows, note);
const s = str(pdf);
ok(s.slice(0, 8) === '%PDF-1.4', 'pdf header');
ok(s.indexOf('%%EOF') !== -1, 'pdf trailer');
const tjLines = Array.from(s.matchAll(/\(((?:[^()\\]|\\.)*)\) Tj/g)).map((m) => m[1]);
const text = tjLines.join(' ');
ok(text.indexOf('no innings scorecards are recorded for this edition and sport') !== -1, 'long note present in pdf text stream');
ok(text.indexOf('See the Results report; its applicable filters still apply.') !== -1, 'filters caveat present in pdf text stream');
// long notes wrap to the PDF line cap - no line is drawn wider than the page
ok(tjLines.length > 0 && tjLines.every((l) => l.length <= 95), 'every pdf text line within the 95-char page cap');

// the long note renders in the real print document, HTML-escaped
const html = buildPrintHtml('Scorecards', 'Bijay Cup 2026', 'carrom', 'now IST', rows, note);
ok(html.indexOf('<p>' + note + '</p>') !== -1, 'note paragraph in print html');
ok(html.indexOf('Scorecards') !== -1 && html.indexOf('sport: carrom') !== -1, 'title/sport context in print html');
const htmlNoNote = buildPrintHtml('Scorecards', 'Bijay Cup 2026', 'carrom', 'now IST', rows, null);
ok(htmlNoNote.indexOf('no innings scorecards') === -1, 'null note -> no note paragraph');

if (fails) { console.error(fails + ' scorecards-note test(s) failed'); process.exit(1); }
console.log('scorecards-note tests passed');
