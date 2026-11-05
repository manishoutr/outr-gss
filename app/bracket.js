/* Items 86/87: configurable bracket slot resolution.
   Qualification mappings are organizer-configured (never guessed) and resolved
   here against CURRENT standings/results. Anything not uniquely decided is
   UNRESOLVED - unresolved slots stay TBD and unscorable. Pure module: no I/O,
   shared by the worker preview path and node tests. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Bracket = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var RULES = ['pts', 'nrr', 'wins', 'alpha'];   /* h2h deliberately not offered yet */

  function validRules(rules) {
    if (!Array.isArray(rules) || !rules.length || new Set(rules).size!==rules.length) return false;
    return rules.every(function (r) { return RULES.indexOf(r) !== -1; });
  }

  function cmpVal(rule) {
    if (rule === 'pts') return function (r) { return -r.pts; };
    if (rule === 'nrr') return function (r) { return -r.nrr; };
    if (rule === 'wins') return function (r) { return -r.w; };
    return function (r) { return String(r.team).toLowerCase(); };
  }

  /* orderPool(rows, rules) -> [{team, tiedRank:bool}] sorted by the configured
     tie-break order. tiedRank marks positions still exactly tied after ALL
     configured rules - those ranks are not uniquely decided. */
  function orderPool(rows, rules) {
    var list = rows.slice();
    list.sort(function (a, b) {
      for (var i = 0; i < rules.length; i++) {
        var f = cmpVal(rules[i]), av = f(a), bv = f(b);
        if (av < bv) return -1; if (av > bv) return 1;
      }
      return 0;
    });
    function key(r) { return rules.map(function (ru) { return String(cmpVal(ru)(r)); }).join('|'); }
    return list.map(function (r, i) {
      var tied = (i > 0 && key(list[i - 1]) === key(r)) || (i < list.length - 1 && key(list[i + 1]) === key(r));
      return { team: r.team, tiedRank: tied };
    });
  }

  /* resolveSlot(slot, ctx) -> {team} or {unresolved: reason}.
     slot: {source_kind, source_ref}; ctx: {pools:{A:{complete,order}}, fixtures:{key:{status,winner,loser}}, teams:[names]} */
  function resolveSlot(slot, ctx) {
    if (!slot || !slot.source_kind || !slot.source_ref) return { unresolved: 'no qualification mapping configured' };
    if (slot.source_kind === 'pool_rank') {
      var m = String(slot.source_ref).match(/^(.+):(\d+)$/);
      if (!m) return { unresolved: 'bad pool_rank mapping "' + slot.source_ref + '"' };
      var pool = ctx.pools && ctx.pools[m[1]];
      if (!pool) return { unresolved: 'pool ' + m[1] + ' standings not available' };
      if (!pool.complete) return { unresolved: 'pool ' + m[1] + ' matches not all completed' };
      var rank = parseInt(m[2], 10);
      if (rank < 1 || rank > pool.order.length) return { unresolved: 'pool ' + m[1] + ' has no rank ' + rank };
      var row = pool.order[rank - 1];
      if (row.tiedRank) return { unresolved: 'pool ' + m[1] + ' rank ' + rank + ' still tied under the configured rules' };
      return { team: row.team };
    }
    if(slot.source_kind==='reset_final_a'||slot.source_kind==='reset_final_b'){var gf=ctx.fixtures&&ctx.fixtures[slot.source_ref];if(!gf||gf.ambiguous||gf.status!=='completed'||!gf.winner||!gf.team_a||!gf.team_b)return{unresolved:'Grand Final needs a unique approved decisive result'};if(gf.winner!==gf.team_b)return{unresolved:'Reset not required: upper-bracket champion won Grand Final'};return{team:slot.source_kind==='reset_final_a'?gf.team_a:gf.team_b};}
    if (slot.source_kind === 'fixture_winner' || slot.source_kind === 'fixture_loser') {
      var fx = ctx.fixtures && ctx.fixtures[slot.source_ref];
      if (!fx) return { unresolved: 'source fixture "' + slot.source_ref + '" not found' };
      if (fx.ambiguous) return { unresolved: 'source fixture label "' + slot.source_ref + '" matches ' + fx.ambiguous + ' fixtures - rename the source to a unique label' };
      if (fx.status !== 'completed') return { unresolved: 'source fixture "' + slot.source_ref + '" not completed' };
      var name = slot.source_kind === 'fixture_winner' ? fx.winner : fx.loser;
      if (!name) return { unresolved: 'source fixture "' + slot.source_ref + '" has no decided ' + (slot.source_kind === 'fixture_winner' ? 'winner' : 'loser') };
      return { team: name };
    }
    if (slot.source_kind === 'manual') {
      if ((ctx.teams || []).indexOf(slot.source_ref) === -1) return { unresolved: 'manual team "' + slot.source_ref + '" is not in this edition' };
      return { team: slot.source_ref };
    }
    return { unresolved: 'unknown mapping kind "' + slot.source_kind + '"' };
  }


  /* planFills(rows, fx) -> fill plan for ONE target fixture.
     rows: resolveBracket out rows sharing one fixture_label (each carries an
     explicit destination side 'a'|'b' from its slot config). fx: current
     fixture {team_a, team_b} (ids or null).
     The explicit side survives resolution: an unresolved A never shifts B
     into team_a, and one destination side takes exactly one slot - a second
     slot claiming the same side is rejected, never positionally truncated.
     A same-team matchup is rejected, never written. */
  function planFills(rows, fx) {
    var sides = { a: null, b: null };
    for (var i = 0; i < rows.length; i++) {
      var o = rows[i];
      if (o.side !== 'a' && o.side !== 'b') return { error: 'slot ' + o.stage + '/' + o.slot + ' has no destination side (Team A / Team B) - re-save the mapping with a side' };
      if (sides[o.side]) return { error: 'slots ' + sides[o.side].stage + '/' + sides[o.side].slot + ' and ' + o.stage + '/' + o.slot + ' both feed team ' + o.side.toUpperCase() + ' of the same fixture - one destination side takes exactly one slot' };
      sides[o.side] = o;
    }
    var ra = sides.a && sides.a.resolved, rb = sides.b && sides.b.resolved;
    if (ra && rb && String(ra).trim().toLowerCase() === String(rb).trim().toLowerCase())
      return { error: 'both sides resolve to the same team (' + ra + ') - a team cannot play itself; fix the mappings' };
    /* effective-opponent guard: the FINAL pairing must never be a team against
       itself, including a side already on the fixture (set earlier or
       concurrently) - compare effective team ids, not just the two resolved
       rows */
    var idOf = function (o) { return o && (o.resolved_id || null); };
    var effA = fx.team_a || idOf(sides.a && ra ? sides.a : null);
    var effB = fx.team_b || idOf(sides.b && rb ? sides.b : null);
    if (effA && effB && effA === effB)
      return { error: 'this would pair a team against itself (one side is already set to that team) - fix the mappings or the fixture first' };
    var setA = null, setB = null, fromA = null, fromB = null;
    if (sides.a && ra && !fx.team_a) { setA = ra; fromA = sides.a; }
    if (sides.b && rb && !fx.team_b) { setB = rb; fromB = sides.b; }
    return { setA: setA, setB: setB, fromA: fromA, fromB: fromB };
  }

  return { RULES: RULES, validRules: validRules, orderPool: orderPool, resolveSlot: resolveSlot, planFills: planFills };
}));
