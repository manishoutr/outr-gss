/* Item 132 (option A): ops-report correctness guards.
   1) match.control projection: only the exact writer schema {control:'locked'|'paused'|null}
      is a valid recorded transition; NULL columns, malformed JSON, non-object JSON,
      missing keys and unrecognized control values are UNREADABLE, never fabricated.
   2) admin.js renders an explicit unavailable state (never blank/zero/crash) when the
      ops-report response is missing required arrays/total or the fetch fails. */
const fs = require('fs');
let n = 0, bad = 0;
function ok(cond, name) { n++; if (!cond) { bad++; console.error('FAIL', name); } }

(async function () {
  const m = await import('../src/worker.js');
  const f = m.opsControlValue;
  ok(typeof f === 'function', 'opsControlValue exported');

  const valid = [['{"control":"paused"}', 'paused'], ['{"control":"locked"}', 'locked'], ['{"control":null}', null]];
  for (const [raw, want] of valid) {
    const got = f(raw);
    ok(got.unreadable === false && got.control === want, 'valid recorded value ' + raw);
  }
  const unreadable = ['{bad json', '{"x":1}', '"paused"', 'null', '[1]', '{"control":"resumed"}', '{"control":"PAUSED"}', '{"control":"unlock"}', '{}', null, undefined, 42, ''];
  for (const raw of unreadable) {
    const got = f(raw);
    ok(got.unreadable === true && got.control === null, 'unreadable not fabricated: ' + JSON.stringify(raw));
  }

  const src = fs.readFileSync('app/admin.js', 'utf8');
  ok(src.indexOf('Array.isArray(r.controls)') !== -1 && src.indexOf("typeof r.total === 'number'") !== -1, 'load validates response shape before use');
  ok(src.indexOf('S.ops = (r && Array.isArray') !== -1, 'malformed soft response -> S.ops null, not a blank report');
  ok(src.indexOf("S.tab === 'ops' && !S.ops") !== -1, 'explicit unavailable branch exists');
  ok(src.indexOf('could not be loaded') !== -1, 'unavailable state tells the operator');
  ok(src.indexOf('data-tab="ops">Retry') !== -1, 'retry control exists');
  ok(src.indexOf("next_unreadable ? '(unreadable record)'") !== -1, 'unreadable next renders as unreadable, never as resumed');

  console.log(bad ? bad + '/' + n + ' FAILED' : 'opsreport.test: all ' + n + ' checks pass');
  process.exit(bad ? 1 : 0);
})();
