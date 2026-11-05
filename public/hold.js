/* Shared organizer-suspension hold for the non-cricket scoring clients
   (sports.js badminton, sports2.js volleyball/TT/basketball/kabaddi/khokho).
   Cricket (app.js) carries its own queue-based implementation with the same
   semantics: while an organizer lock/pause is in force the client stops
   scoring, preserves anything captured before it saw the stop, detects resume
   with a read-only probe, and requires an explicit Send / Discard review
   before any held data is submitted. */
window.GSSHOLD = (function () {
  'use strict';
  var LS = 'bc-ctl-hold-v2';
  var recs = null;
  var probeT = null;
  var senders = {}, discarders = {}, applies = {}, labels = {};
  function load() { try { return JSON.parse(localStorage.getItem(LS) || '{}'); } catch (e) { return {}; } }
  function save() { try { localStorage.setItem(LS, JSON.stringify(recs)); } catch (e) {} }
  function ctlKind(body) {
    if (!body || !body.conflict) return null;
    if (body.conflict === 'scoring-locked') return 'locked';
    if (body.conflict === 'match-paused') return 'paused';
    return null;
  }
  function register(matchKey, label, sender, discarder, appliesWhen) {
    senders[matchKey] = sender; discarders[matchKey] = discarder;
    labels[matchKey] = label || matchKey;
    applies[matchKey] = appliesWhen || function () { return true; };
    if (recs[matchKey]) show();
  }
  function enterCtl(matchKey, kind, snapshot, msg) {
    recs[matchKey] = { kind: kind, snapshot: snapshot || null, msg: msg || null, at: Date.now() };
    save(); show(); scheduleProbe(30000);
  }
  function active(matchKey) { return recs[matchKey] || null; }
  function clear(matchKey) { delete recs[matchKey]; save(); show(); }
  function scheduleProbe(ms) { clearTimeout(probeT); probeT = setTimeout(probe, ms); }
  function readState() {
    return fetch('/api/state').then(function(r){if(!r.ok)throw Error('Server score could not be checked.');return r.json();}).then(function(d){
      var map=function(x){return !!x&&typeof x==='object'&&!Array.isArray(x);};
      if(!d||!map(d.controls)||!map(d.matches)||!map(d.results))throw Error('Server score response is incomplete.');
      return d;
    });
  }
  function probe() {
    var keys = Object.keys(recs).filter(function (k) { return recs[k].kind !== 'review'; });
    if (!keys.length) return;
    readState().then(function (d) {
      var changed = false;
      keys.forEach(function (k) {
        if (!(d && d.controls && (d.controls[k] || d.controls.GLOBAL === 'paused'))) { recs[k].kind = 'review'; changed = true; }
      });
      if (changed) { save(); show(); }
      if (Object.keys(recs).some(function (k) { return recs[k].kind !== 'review'; })) scheduleProbe(30000);
    }).catch(function () { scheduleProbe(30000); });
  }
  function backup(matchKey) {
    var rec = recs[matchKey]; if (!rec) return;
    var payload = { exportedAt: new Date().toISOString(), kind: 'bijaycup-held-scoring-backup', matchKey: matchKey, hold: rec,
      note: 'Scoring captured on this device while the organizers had stopped scoring. Share with the organizer before deciding. Importing is a manual admin action.' };
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'bijaycup-held-backup-' + matchKey.replace(/[^a-z0-9]+/gi, '-') + '.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
  }
  function send(matchKey) {
    var fn = senders[matchKey]; if (!fn) return;
    /* the band only renders Send where the owning page applies; keep the same
       gate here so a stale button or stray call can never replay from a page
       that does not own the match */
    if (applies[matchKey] && !applies[matchKey]()) return;
    clear(matchKey);   /* lift the hold first so the client's normal push/conflict paths run */
    fn();
  }
  function discard(matchKey) {
    if (applies[matchKey] && !applies[matchKey]()) return;
    if (!confirm('Discard the changes captured while scoring was suspended? The server score stays as the organizers have it. Download a backup first if you want a copy.')) return;
    var fn = discarders[matchKey];
    if (fn) fn(function (success) { if(success===false){if(recs[matchKey])recs[matchKey].error='Could not check the server score. Held changes are still safe here. Try Discard again when connected.';save();show();return;} clear(matchKey); });
  }
  function band() { return document.getElementById('gss-hold-band'); }
  function show() {
    var old = band(); if (old) old.remove();
    var keys = Object.keys(recs);
    if (!keys.length) { applyDisabled(); return; }
    var d = document.createElement('div');
    d.id = 'gss-hold-band';
    d.setAttribute('class', 'warn warnband');
    d.setAttribute('style', 'position:sticky;top:0;z-index:60;');
    d.innerHTML = keys.map(function (k) {
      var rec = recs[k];
      var name = labels[k] || k;
      if (rec.kind === 'review') {
        /* send/discard are only offered where the owning sport page says they
           apply (its registered appliesWhen view check); elsewhere - e.g. the
           scorer home, which also registers senders through the shared bind -
           show navigation guidance instead of buttons. send()/discard() apply
           the same gate, so no replay or loss can happen from another page */
        var canAct = !!senders[k] && (!applies[k] || applies[k]());
        return '<div>'+(rec.error?'<p>'+esc(rec.error)+'</p>':'')+'Scoring has resumed for <b>' + esc(name) + '</b>. Changes captured while it was suspended were <b>not sent</b>. Review them before deciding.' +
          '<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">' +
          (canAct
            ? '<button class="ghost" data-hold-send="' + esc(k) + '" style="padding:6px 12px;font-size:13px;width:auto">Send suspended changes</button>'
            : '<span style="font-size:13px;padding:6px 0;color:#4a3a00;font-weight:500">Open the ' + esc(name) + ' page to send or discard these changes.</span>') +
          '<button class="ghost" data-hold-backup="' + esc(k) + '" style="padding:6px 12px;font-size:13px;width:auto">Download local backup</button>' +
          (canAct ? '<button class="ghost" data-hold-discard="' + esc(k) + '" style="padding:6px 12px;font-size:13px;width:auto">Discard suspended changes</button>' : '') +
          '</div></div>';
      }
      return '<div>' + (rec.msg ? esc(rec.msg) : ((rec.kind === 'paused' ? 'Match paused' : 'Scoring locked') + ' by the organizers')) + ' - <b>' + esc(name) + '</b>. Scoring is stopped on this device; anything captured before the stop is kept here and will NOT be sent without your review.' +
        '<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">' +
        '<button class="ghost" data-hold-backup="' + esc(k) + '" style="padding:6px 12px;font-size:13px;width:auto">Download local backup</button></div></div>';
    }).join('');
    document.body.insertBefore(d, document.body.firstChild);
    d.querySelectorAll('[data-hold-send]').forEach(function (b2) { b2.onclick = function () { send(b2.getAttribute('data-hold-send')); }; });
    d.querySelectorAll('[data-hold-backup]').forEach(function (b2) { b2.onclick = function () { backup(b2.getAttribute('data-hold-backup')); }; });
    d.querySelectorAll('[data-hold-discard]').forEach(function (b2) { b2.onclick = function () { discard(b2.getAttribute('data-hold-discard')); }; });
    applyDisabled();
  }
  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'); }
  function applyDisabled() {
    /* native disabled on every control while a suspended view is showing:
       keyboard (Enter/Space), AT and programmatic clicks are all blocked.
       The hold band and explicitly exempt controls stay enabled. */
    var blockAny = Object.keys(recs).some(function (k) { return applies[k] && applies[k](); });
    document.body.classList.toggle('held-off', blockAny);
    var ctrls = document.querySelectorAll('button, input, select, textarea');
    for (var i = 0; i < ctrls.length; i++) {
      var c = ctrls[i];
      if (band() && band().contains(c)) continue;
      if (c.hasAttribute('data-hold-ok')) continue;
      if (blockAny) {
        /* only mark controls we disable ourselves; a control already held by
           another hold system (e.g. the cricket scorer's own) stays its owner's
           to re-enable, so the two never strip each other's state */
        if (c.getAttribute('aria-disabled') !== 'true') { c.disabled = true; c.setAttribute('aria-disabled', 'true'); c.setAttribute('data-hold-dis', '1'); }
      }
      else if (c.hasAttribute('data-hold-dis')) { c.disabled = false; c.removeAttribute('aria-disabled'); c.removeAttribute('data-hold-dis'); }
    }
  }
  /* clients re-render innerHTML constantly; re-apply after DOM changes.
     Synchronous in the observer callback: MutationObserver callbacks are
     microtasks, so they run BEFORE the next paint - a debounced timer left a
     ~50ms window where re-rendered controls painted enabled (END HALF seen
     bright during review) */
  new MutationObserver(function () { applyDisabled(); })
    .observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', function () {
    recs = recs || load();
    if (Object.keys(recs).some(function (k) { return recs[k].kind !== 'review'; })) scheduleProbe(5000);
    show();
  });
  recs = load();
  return { readState: readState, ctlKind: ctlKind, register: register, enterCtl: enterCtl, active: active, clear: clear, show: show };
})();
