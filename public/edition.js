/* OUTR GSS platform: tournament context for scorers.
   When several tournaments are active, the scorer picks which one they are scoring;
   the choice is kept on this device and every tournament-scoped fetch carries it. */
(function () {
  'use strict';
  function get() { try { return localStorage.getItem('gss-scorer-edition') || null; } catch (e) { return null; } }
  window.GSS_EDITION = get;
  window.GSS_sportRules = function () { return {}; }; /* replaced with the real lookup once the editions fetch resolves */
  /* pending -> ready | error. New-match setup is gated on this so a match can
     never be created with built-in defaults while tournament rules are still
     loading; 'error' is a VERIFIED fetch failure, where built-ins are used
     knowingly. Existing in-progress scoring never consults this. */
  window.GSS_editionsStatus = 'pending';
  /* In-place refresh of rule fields on setup forms: a field the scorer has
     typed into is never overwritten; untouched fields follow the tournament
     defaults when they arrive. Touched state is keyed sport:id and survives
     re-renders (module scope); an edition switch reloads the page, resetting it. */
  /* touched state stores the scorer's actual typed VALUE, not just a boolean:
     a required re-render (validation error etc.) rebuilds the inputs from the
     rule defaults, so the typed value is restored onto the fresh element here.
     State resets on genuine new match (GSS_ruleStateReset) and on edition
     switch (the picker reloads the page). */
  var ruleState = {};
  window.GSS_ruleFieldSync = function (sport, fields) {
    fields.forEach(function (f) {
      var elx = document.getElementById(f.id);
      if (!elx) return;
      var key = sport + ':' + f.id;
      if (!elx.__gssTracked) {
        elx.__gssTracked = true;
        var note = function () { ruleState[key] = { touched: true, value: elx.type === 'checkbox' ? elx.checked : elx.value }; };
        elx.addEventListener('input', note);
        elx.addEventListener('change', note);
        var st0 = ruleState[key];
        if (st0 && st0.touched) { if (elx.type === 'checkbox') elx.checked = !!st0.value; else elx.value = String(st0.value); return; }
      }
      var cur = ruleState[key];
      if (cur && cur.touched) return;
      var rules = (window.GSS_sportRules && window.GSS_sportRules()[sport]) || {};
      var v = rules[f.field];
      if (v == null || v === '') v = f.fallback;
      if (elx.type === 'checkbox') elx.checked = !!v; else elx.value = String(v);
    });
  };
  window.GSS_ruleStateReset = function (sport) {
    Object.keys(ruleState).forEach(function (k) { if (k.indexOf(sport + ':') === 0) delete ruleState[k]; });
  };
  /* new-match creation gate: 'pending' while tournament settings load,
     'error' after a verified fetch failure until the scorer explicitly chooses
     built-in defaults, otherwise 'ok'. Existing scoring never consults this. */
  window.GSS_rulesGate = function () {
    if (window.GSS_editionsStatus === 'pending') return 'pending';
    if (window.GSS_editionsStatus === 'error' && !window.GSS_builtinAck) return 'error';
    return 'ok';
  };
  window.GSS_ackBuiltins = function () { window.GSS_builtinAck = true; };
  window.GSS_EQ = function (path) {
    /* append the edition context to an /api/public path */
    var e = get(); if (!e) return path;
    return path + (path.indexOf('?') === -1 ? '?' : '&') + 'edition=' + encodeURIComponent(e);
  };
  function loadEditions() {
    window.GSS_editionsStatus = 'pending';
    fetch('/api/public/editions').then(function (r) {
      if (!r.ok) throw new Error('editions ' + r.status);
      return r.json();
    }).then(function (d) {
    if (!d || !Array.isArray(d.editions)) throw new Error('editions payload malformed');
    window.GSS_editionsStatus = 'ready';
    var act = d.editions.filter(function (e) { return e.status === 'active'; });
    window.GSS_EDITION_LIST = act;
    window.GSS_sportRules = function () {
      /* item 65: the SELECTED edition's organizer-set per-sport rule defaults
         (server-validated), used to prefill scorer setup screens.
         Strict isolation: a selection that is not in the active list yields NO
         rules - never another edition's. Only with no selection at all do we
         fall back to the default edition. */
      try {
        var id = get() || null;
        if (id) {
          var sel = act.filter(function (x) { return x.id === id; })[0];
          return (sel && sel.rules) || {};
        }
        var ed0 = act.filter(function (x) { return x.is_default; })[0] || act[0];
        return (ed0 && ed0.rules) || {};
      } catch (e9) { return {}; }
    };
    window.GSS_EDITION_NAME = function () {
      var f = act.filter(function (x) { return x.is_default; })[0] || act[0];
      return f ? f.name + (f.year ? ' (' + f.year + ')' : '') : '';
    };
    try { document.dispatchEvent(new CustomEvent('gss-edition-ready')); } catch (e5) {}
    if (act.length < 2) return;
    var cur = get();
    if (!cur || !act.some(function (e) { return e.id === cur; })) {
      var def = act.filter(function (e) { return e.is_default; })[0];
      cur = (def || act[0]).id;
      try { localStorage.setItem('gss-scorer-edition', cur); } catch (e2) {}
    }
    window.GSS_EDITION_LIST = act;
    window.GSS_EDITION_NAME = function () {
      var id = get();
      var f = act.filter(function (x) { return x.id === id; })[0] || act.filter(function (x) { return x.is_default; })[0] || act[0];
      return f ? f.name + (f.year ? ' (' + f.year + ')' : '') : '';
    };
    try { document.dispatchEvent(new CustomEvent('gss-edition-ready')); } catch (e4) {}
    var bar = document.createElement('div');
    bar.id = 'gss-edbar';
    bar.style.cssText = 'position:sticky;top:0;z-index:60;background:var(--card,#1d1a2b);color:var(--ink,#f4f2fa);padding:6px 10px;font:13px/1.4 system-ui;display:flex;align-items:center;gap:8px;border-bottom:1px solid var(--line,rgba(154,144,224,.35))';
    var sel = document.createElement('select');
    sel.style.cssText = 'flex:1;max-width:100%;padding:4px';
    act.forEach(function (e) {
      var o = document.createElement('option');
      o.value = e.id; o.textContent = e.name + (e.year ? ' (' + e.year + ')' : '');
      if (e.id === cur) o.selected = true;
      sel.appendChild(o);
    });
    sel.onchange = function () {
      try { localStorage.setItem('gss-scorer-edition', sel.value); } catch (e3) {}
      location.reload();
    };
    var lab = document.createElement('span');
    lab.textContent = 'Scoring:';
    lab.style.cssText = 'white-space:nowrap;color:var(--gold,#9a90e0);font-weight:700';
    bar.appendChild(lab); bar.appendChild(sel);
    document.body.insertBefore(bar, document.body.firstChild);
    }).catch(function () { window.GSS_editionsStatus = 'error'; try { document.dispatchEvent(new CustomEvent('gss-edition-ready')); } catch (e7) {} });
  }
  loadEditions();
  window.GSS_editionsRetry = function () { loadEditions(); };
})();
