/* Item 113: genuine PDF export from the worker. Structure checks - the bytes
   must be a parseable PDF (header, xref, trailer), paginate at 62 data lines
   per page, escape PDF string delimiters, sanitize non-WinAnsi text, and cap
   line width. Render-level proof is done with real PDF tools in the e2e. */
import { buildPdf, pdfUnsupportedCells, buildPdfRefusalHtml } from '../src/worker.js';
let pass = 0, fail = 0;
const ok = (name, cond, extra) => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name + ' ' + JSON.stringify(extra || '')); } };
const str = (b) => Array.from(b).map((c) => String.fromCharCode(c)).join('');

const rows = [['team', 'points', 'nrr'], ['Tigers (A)', '8', '+1.234'], ['Identity Squad Three', '6', '-0.512']];
const pdf = buildPdf('OUTR GSS - Points table', 'Bijay Cup 2026 · generated now', rows);
const s = str(pdf);
ok('starts with %PDF-1.4', s.slice(0, 8) === '%PDF-1.4');
ok('ends with %%EOF', s.slice(-5) === '%%EOF');
ok('has xref + trailer + startxref', s.indexOf('\nxref\n') !== -1 && s.indexOf('trailer') !== -1 && s.indexOf('startxref') !== -1);
ok('parentheses in data escaped', s.indexOf('Tigers \\(A\\)') !== -1, s.match(/Tigers.{0,6}/));
ok('single page for small report', (s.match(/\/Type \/Page\b/g) || []).length === 1);
ok('no raw surrogate/non-latin1 bytes', !pdf.some((b) => b === 0));

const big = [['col']];
for (let i = 0; i < 130; i++) big.push(['row ' + i]);
const pdf2 = str(buildPdf('T', null, big));
ok('paginates: 130 rows -> 3 pages', (pdf2.match(/\/Type \/Page\b/g) || []).length === 3, (pdf2.match(/\/Type \/Page\b/g) || []).length);
ok('page footers present', pdf2.indexOf('Page 1 of 3') !== -1 && pdf2.indexOf('Page 3 of 3') !== -1);
ok('null subtitle omitted', pdf2.indexOf('null') === -1);

const tjLines = (p) => p.split('\n').filter((l) => / Tj/.test(l)).map((l) => (l.match(/\((.*)\) Tj/) || [])[1] || '');
const streams = (p) => p.split('endstream').slice(0, -1).map((c) => c.split('stream\n')[1] || '');

let threw = null;
try { buildPdf('T', 'S', [['name', 'note'], ['Rähuï ☃ emoji', 'x']]); } catch (e) { threw = e; }
ok('unmappable char throws, never silently ?-ed', threw && threw.message === 'PDF-UNSUPPORTED-CHARS' && (threw.unsupported || []).indexOf('☃') !== -1, threw && threw.message);
ok('pdfUnsupportedCells locates the bad char', (() => { const bad = pdfUnsupportedCells([['name', 'note'], ['ok', '☃ here']]); return bad.length === 1 && bad[0].r === 1 && bad[0].c === 1 && bad[0].ch === '☃'; })());
const pdf3 = str(buildPdf('T', 'S', [['name', 'note'], ['Rähuï emoji', 'x'.repeat(80)]]));
ok('latin-1 accents preserved as bytes', pdf3.indexOf('R\xe4hu\xef') !== -1, pdf3.match(/R.hu./));
const tj3 = tjLines(pdf3);
ok('no PDF text line exceeds 95 chars + syntax', tj3.every((l) => l.length <= 95), Math.max(...tj3.map((l) => l.length)));
ok('long cell wraps, nothing dropped', tj3.join('').split(' ').join('').split('x').length - 1 >= 80 && tj3.filter((l) => /^x+$/.test(l.trim())).length >= 1, tj3.filter((l) => l.indexOf('x') !== -1));

const pdfQ = str(buildPdf('T', 'S', [['note'], ['it\u2019s \u201cfine\u201d \u2014 ok']]));
ok('curly quotes/dash map to cp1252 bytes', pdfQ.indexOf('it\x92s \x93fine\x94 \x97 ok') !== -1, pdfQ.match(/it.{0,14}/));

/* atomic rows: a 4-line wrapped row at the page boundary must stay on one page */
const wrapRows = [['name', 'detail']];
for (let i = 0; i < 60; i++) wrapRows.push(['r' + i, 'short']);
wrapRows.push(['MARKER', 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november']);
for (let i = 0; i < 5; i++) wrapRows.push(['tail' + i, 'short']);
const pdfA = str(buildPdf('T', 'S', wrapRows));
const markerStream = streams(pdfA).find((c) => c.indexOf('MARKER') !== -1);
ok('wrapped row not split across pages', markerStream && markerStream.indexOf('alpha bravo') !== -1 && /(lima mike november|mike november|november)/.test(markerStream), markerStream && markerStream.slice(-200));

const pdfE = str(buildPdf('T', 'S', []));
ok('empty export renders (no rows) on one page', pdfE.indexOf('\\(no rows\\)') !== -1 && (pdfE.match(/\/Type \/Page\b/g) || []).length === 1);
const pdfH = str(buildPdf('T', 'S', [['only', 'header']]));
ok('header-only export keeps header, one page', pdfH.indexOf('only header') !== -1 && (pdfH.match(/\/Type \/Page\b/g) || []).length === 1);
const pdfN = str(buildPdf('T', 'S', [['team', 'points']], 'No approved pool matches yet.'));
ok('header-only export renders the no-data note', pdfN.indexOf('No approved pool matches yet.') !== -1);
const refusal = buildPdfRefusalHtml([{ r: 1, c: 0, ch: '\u0985' }], [['<img src=x onerror=alert(1)>', 'note'], ['x', 'y']]);
ok('422 html escapes malicious column name', refusal.indexOf('<img') === -1 && refusal.indexOf('&lt;img') !== -1);
ok('422 html names char + codepoint', refusal.indexOf('U+0985') !== -1 && refusal.indexOf('CSV or Excel') !== -1);
ok('422 html has no raw scriptable interpolations', !/<(?!\/?(?:!doctype|meta|title|body|h2|p|a\b))/.test(refusal.replace(/<!doctype html>/i,'')), refusal.slice(0,120));

/* oversized row (taller than a page) splits with continuation marker, no loss */
const huge = [['name', 'bio'], ['BIG', Array.from({ length: 600 }, (w, i) => 'word' + i).join(' ')]];
const pdfO = str(buildPdf('T', 'S', huge));
const allText = tjLines(pdfO).join(' ');
ok('oversized row splits with continuation marker', pdfO.indexOf('row continued') !== -1);
ok('oversized row keeps first and last words', allText.indexOf('word0') !== -1 && allText.indexOf('word599') !== -1, allText.slice(-80));

console.log(fail === 0 ? 'PDF-EXPORT-ALL-PASS (' + pass + ')' : 'PDF-FAILURES:' + fail);
process.exit(fail === 0 ? 0 : 1);
