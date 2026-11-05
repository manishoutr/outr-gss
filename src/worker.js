/* Bijay Cup live backend.
   Auth: scorer session cookie (bcscorer, HttpOnly) issued by single-use /api/redeem;
   master SCORER_TOKEN header accepted for admin tooling only (never shipped to clients).
   State: per-match slots (cricket/badminton by matchId) + results keyed by uid. */
/* Push fan-out filter, kept pure so it is unit-testable outside the worker.
   - kind toggle: prefs[kind] === false silences that category.
   - team targeting: when a push carries the team ids it concerns and the
     subscriber follows at least one team, deliver only on intersection.
     A subscriber with no followed teams (or a platform-wide push with no
     team ids) receives everything their kind toggles allow. */
import {healthAlerts} from '../app/health-alerts.mjs';
import CricketRebuild from '../app/rebuild.js';
import {recoveryAddress,sendResetMail,validRecoveryEmail,sendVerificationMail} from '../app/reset-mail.mjs';
import Bracket from '../app/bracket.js';
import {validateIncident,projectIncidents} from '../app/incidents.mjs';
import {validateAwardInput,awardContext,parseAward} from '../app/award-vote.mjs';
import {COMMUNITY_POLICY,eligibleVoter,brandedNotification} from '../app/community-policy.mjs';
import {lineupProblems,eligibilityDecision} from '../app/eligibility.mjs';
import {LINEUP_SPORTS,participantProblems} from '../app/lineups.mjs';
import Standings from '../app/standings.js';
import {fixturePlan} from '../app/fixture-plan.mjs';
import {cricketMvp,MVP_RULES} from '../app/mvp.mjs';

export function pushShouldSend(prefs, kind, teamIds) {
  if (prefs && prefs[kind] === false) return false;
  if (Array.isArray(teamIds) && teamIds.length && prefs && Array.isArray(prefs.teams) && prefs.teams.length) {
    return teamIds.some(function (t) { return prefs.teams.indexOf(t) !== -1; });
  }
  return true;
}

/* item 167: secure-upload validation for stored image fields (player photos).
   Accepts: empty, an https image URL on a real host, or a small raster data URL
   (the admin UI downsizes to a 96px jpeg). Rejects svg/html data URLs (active
   content), non-https links, and oversized payloads that would bloat D1 rows. */
export function photoValueOk(photo) {
  if (photo == null || photo === '') return true;
  const p = String(photo);
  if (/^https:\/\/[A-Za-z0-9.-]+\.[A-Za-z]{2,}(\/[^\s]*)?$/.test(p)) return p.length <= 2048;
  if (/^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=\s]+$/.test(p)) return p.length <= 262144;
  return false;
}

export default {
  async scheduled(event, env, ctx) {
    /* Daily automatic snapshot into the backups table (free cron trigger).
       D1 Time Travel covers point-in-time recovery of the database itself. */
    const id = env.ROOM.idFromName('tournament');
    const stub = env.ROOM.get(id);
    ctx.waitUntil((async () => {
      try {
        const mod = stub; /* call the DO through an internal request */
        const res = await mod.fetch(new Request('https://internal/api/admin/snapshot-now', { method: 'POST', headers: { 'x-scorer-token': env.SCORER_TOKEN, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'auto' }) }));
        if (!res.ok) console.error('snapshot failed', res.status);
      } catch (e) { console.error('snapshot error', String((e && e.message) || e)); }
    })());
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/ws' || url.pathname.startsWith('/api/') || url.pathname === '/redeem') {
      const id = env.ROOM.idFromName('tournament');
      return harden(await env.ROOM.get(id).fetch(request));
    }
    const assetRes = harden(await env.ASSETS.fetch(request));
    /* version delivery: HTML/manifest responses ship without cache validators from the assets
       binding - pin them to revalidate so a deploy reaches open tabs on next navigation */
    if (!/\.[a-z0-9]+$/i.test(url.pathname) || /\.html$|\.webmanifest$/.test(url.pathname)) {
      const r2 = new Response(assetRes.body, assetRes);
      r2.headers.set('Cache-Control', 'no-cache');
      return r2;
    }
    return assetRes;
  }
};


/* item 148: response hardening headers on every non-WebSocket response.
   CSP is transitional: the apps still use inline scripts/styles, so script/style
   stay 'unsafe-inline' until those are extracted - everything else is self-only. */
function harden(res) {
  if (res.status === 101) return res;
  const r = new Response(res.body, res);
  r.headers.set('X-Content-Type-Options', 'nosniff');
  r.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  r.headers.set('X-Frame-Options', 'SAMEORIGIN');
  const ct = r.headers.get('content-type') || '';
  if (ct.indexOf('text/html') !== -1) {
    r.headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' wss: https:; font-src 'self' data:; frame-src https://www.openstreetmap.org; frame-ancestors 'self'; base-uri 'self'; form-action 'self'");
  }
  return r;
}

/* content hash for CAS idempotency: bookkeeping fields (baseRev, updatedAt) change
   on ack/retry without changing match content, so they must not affect equality */
function stateContent(o) {
  if (o === null || typeof o !== 'object') return o;
  if (Array.isArray(o)) return o.map(stateContent);
  const r = {};
  for (const k of Object.keys(o)) { if (k === 'baseRev' || k === 'updatedAt') continue; r[k] = stateContent(o[k]); }
  return r;
}
function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}
async function sha256hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
}
function rand(n) {
  const a = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(a, b => b.toString(36).padStart(2, '0').slice(-2)).join('').slice(0, n * 2);
}


/* ---------- Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID) ---------- */
function b64urlToU8(s) {
  s = String(s).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s); const a = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
  return a;
}
function u8ToB64url(a) {
  let s = ''; for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function concatU8() {
  const arrs = Array.prototype.slice.call(arguments);
  let n = 0; arrs.forEach(function (a) { n += a.length; });
  const out = new Uint8Array(n); let o = 0;
  arrs.forEach(function (a) { out.set(a, o); o += a.length; });
  return out;
}
function te(s) { return new TextEncoder().encode(s); }
async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, { name: 'HKDF' }, false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: salt, info: info }, key, len * 8));
}
async function vapidJwtFor(endpoint, privB64, pubB64, subject) {
  const aud = new URL(endpoint).origin;
  const header = u8ToB64url(te(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = u8ToB64url(te(JSON.stringify({ aud: aud, exp: Math.floor(Date.now() / 1000) + 43200, sub: subject })));
  const pub = b64urlToU8(pubB64); /* 65-byte uncompressed P-256 point */
  const jwk = { kty: 'EC', crv: 'P-256', d: privB64, x: u8ToB64url(pub.slice(1, 33)), y: u8ToB64url(pub.slice(33, 65)) };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const data = header + '.' + body;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te(data)));
  return data + '.' + u8ToB64url(sig);
}
async function encryptPushPayload(sub, payloadStr) {
  const uaPub = b64urlToU8(sub.p256dh);
  const auth = b64urlToU8(sub.auth);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const serverKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', serverKeys.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, serverKeys.privateKey, 256));
  /* RFC 8291: IKM = HKDF(auth, shared, "WebPush: info"\x00 || ua_pub || as_pub) */
  const ikm = await hkdf(auth, shared, concatU8(te('WebPush: info'), new Uint8Array([0]), uaPub, asPub), 32);
  const cek = await hkdf(salt, ikm, te('Content-Encoding: aes128gcm\x00'), 16);
  const nonce = await hkdf(salt, ikm, te('Content-Encoding: nonce\x00'), 12);
  const plain = concatU8(te(payloadStr), new Uint8Array([2])); /* single record, 0x02 delimiter */
  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, plain));
  const rs = new Uint8Array(4); new DataView(rs.buffer).setUint32(0, 4096);
  return concatU8(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}
async function sendWebPush(env, sub, payload, diagnostic) {
  const body = await encryptPushPayload(sub, JSON.stringify(brandedNotification(payload)));
  const jwt = await vapidJwtFor(sub.endpoint, env.VAPID_PRIVATE_KEY, env.VAPID_PUBLIC_KEY, 'https://bijaycup-live.bijaycup.workers.dev');
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: { 'TTL': '2419200', 'Urgency': diagnostic ? 'high' : 'normal', 'Content-Encoding': 'aes128gcm', 'Authorization': 'vapid t=' + jwt + ', k=' + env.VAPID_PUBLIC_KEY },
    body: body
  });
  if(diagnostic){diagnostic.status=res.status;diagnostic.accepted=res.status>=200&&res.status<300;if(!diagnostic.accepted){let data;try{data=await res.json();}catch(e){}diagnostic.reason=data&&typeof data.reason==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(data.reason)?data.reason:'PushServiceRejected';}}
  return res.status;
}
function cricketWicketCount(st) {
  try {
    let n = 0;
    (st.innings || []).forEach(function (inn) { (inn.deliveries || []).forEach(function (d) { if (d.wicket) n++; }); });
    return n;
  } catch (e) { return 0; }
}


/* item 132 (option A): validate one recorded match.control value against the actual
   writer schema (worker match-control writes {control: 'locked'|'paused'|null}).
   NULL column, malformed JSON, non-object JSON, missing key, or an unrecognized
   control value are all UNREADABLE - never fabricate a transition. */
/* item 65: organizer-set per-sport rule DEFAULTS, prefilled into scorer setup for
   matches created after they are saved (never retroactive). Strict shape: known
   sports, known fields, integers within the same bounds the setup screens enforce.
   Unknown sports or fields are REJECTED, never silently normalized. */
/* bounds mirror exactly what the scorer setup screens support (review r3):
   volleyball sets select offers 2/3, table tennis 2/3/4, deciding-set points
   max 25, table tennis points max 21, basketball quarters max 6. Unsupported
   values are REJECTED, never accepted-then-misrendered.
   maxOversPerBowler is NOT advertised: no setup field or engine consumer
   exists for it today (dormant engine config key only). */
const SPORT_RULE_FIELDS = {
  cricket: { oversPerInnings: [1, 50], ballsPerOver: [1, 10], freeHit: 'bool' },
  badminton: { gamesToWin: [1, 5], pointsPerGame: [1, 30], deuceCap: [1, 30] },
  volleyball: { setsToWin: [2, 3], pointsPerSet: [1, 50], decidingPoints: [1, 25] },
  tabletennis: { setsToWin: [2, 4], pointsPerSet: [1, 21] },
  basketball: { quarters: [1, 6] },
  kabaddi: { squadSize: [5, 12], halves: [1, 4] },
  khokho: { turns: [2, 8] }
};
export function validSportRules(sr) {
  if (sr == null) return { ok: true, rules: null };
  if (typeof sr !== 'object' || Array.isArray(sr)) return { ok: false, error: 'sportRules must be an object keyed by sport' };
  /* null-prototype output objects + own-property lookups: JSON-parsed keys such
     as "__proto__", "constructor" or "toString" must be rejected as unknowns,
     never matched through the prototype chain or written onto prototypes */
  const out = Object.create(null);
  for (const sport of Object.keys(sr)) {
    if (!Object.prototype.hasOwnProperty.call(SPORT_RULE_FIELDS, sport)) return { ok: false, error: 'unknown sport in sportRules: ' + String(sport).slice(0, 30) };
    const cfg = sr[sport];
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { ok: false, error: 'sportRules.' + sport + ' must be an object' };
    const cleaned = Object.create(null);
    for (const k of Object.keys(cfg)) {
      const spec = Object.prototype.hasOwnProperty.call(SPORT_RULE_FIELDS[sport], k) ? SPORT_RULE_FIELDS[sport][k] : undefined;
      if (!spec) return { ok: false, error: 'unknown rule field: ' + sport + '.' + String(k).slice(0, 30) };
      if (spec === 'bool') {
        if (typeof cfg[k] !== 'boolean') return { ok: false, error: sport + '.' + k + ' must be true or false' };
        cleaned[k] = cfg[k];
      } else {
        const v = cfg[k];
        if (typeof v !== 'number' || !Number.isInteger(v) || v < spec[0] || v > spec[1]) return { ok: false, error: sport + '.' + k + ' must be a whole number ' + spec[0] + '-' + spec[1] };
        cleaned[k] = v;
      }
    }
    if (Object.keys(cleaned).length) out[sport] = cleaned;
  }
  return { ok: true, rules: Object.keys(out).length ? out : null };
}

export function opsControlValue(raw) {
  if (raw == null) return { control: null, unreadable: true };
  let v;
  try { v = JSON.parse(raw); } catch (e) { return { control: null, unreadable: true }; }
  if (!v || typeof v !== 'object' || Array.isArray(v) || !('control' in v)) return { control: null, unreadable: true };
  if (v.control !== null && v.control !== 'paused' && v.control !== 'locked') return { control: null, unreadable: true };
  return { control: v.control, unreadable: false };
}

export class MatchRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.latest = { matches: {}, results: {}, serverTime: null };
    this.state.blockConcurrencyWhile(async () => {
      const stored = await this.state.storage.get('latest');
      if (stored && stored.matches && typeof stored.results === 'object' && !Array.isArray(stored.results)) {
        /* drop any legacy array-shaped demo entries inside results */
        Object.keys(stored.results).forEach(k => { if (Array.isArray(stored.results[k])) delete stored.results[k]; });
        this.latest = stored;
      } else if (stored) {
        /* legacy shape from the pre-matchId build: demo data only, discard */
        await this.state.storage.delete('latest');
      }
      /* durable checkpoint recovery: if DO storage lost live state, rehydrate from
         the last accepted revision in D1 and re-seed CAS fencing metadata so stale
         client revisions are still rejected and the original scorer must take over
         the lease explicitly (takeover transfers the lease, never content). */
      try {
        const cps = await this.env.DB.prepare("SELECT match_key,sport,rev,state FROM live_checkpoints").all();
        for (const row of (cps.results || [])) {
          if (this.latest.matches[row.match_key]) continue;
          /* a tombed (deleted/reset) match must never rehydrate from a stale
             checkpoint row - the delete path's checkpoint cleanup is
             best-effort, so the fence is re-applied here too */
          if (await this.state.storage.get('tomb:' + row.match_key)) continue;
          let st = null;
          try { st = JSON.parse(row.state); } catch (e2) { continue; }
          if (!st) continue;
          this.latest.matches[row.match_key] = { sport: row.sport, state: st };
          const rfid = (typeof st.fixtureId === 'string' ? st.fixtureId : null);
          const rsig = (Array.isArray(st.teams) && st.teams.length >= 2)
            ? [String(st.teams[0].name || '').toLowerCase(), String(st.teams[1].name || '').toLowerCase()].sort().join('|') : null;
          const metaKey = 'meta:' + row.match_key;
          if (!(await this.state.storage.get(metaKey))) {
            await this.state.storage.put(metaKey, {
              owner: null, since: 0, rev: row.rev || 0,
              hash: await sha256hex(stableStringify(stateContent(st))), v2: true, hashV: 2,
              fixtureLive: !!rfid, fixtureId: rfid,
              teamSig: rsig, fixtureCheckedAt: 0, rehydrated: true
            });
          }
          if (rfid && !(await this.state.storage.get('flink:' + rfid))) {
            await this.state.storage.put('flink:' + rfid, row.match_key);
          }
        }
      } catch (e) { /* checkpoint table may not exist yet on a fresh deploy */ }
      /* persisted 'latest' can outlive a mid-delete crash (tomb written, latest
         persist lost): never trust stored live entries for a tombed key - drop
         them from memory AND self-heal the stored copy before any request is
         served (blockConcurrencyWhile gates all of them). */
      /* FAIL CLOSED: no catch here. If tomb status cannot be read, the
         blockConcurrencyWhile callback rejects and the DO serves nothing
         rather than maybe-serving a tombed key as live. */
      const tombs0 = await this.state.storage.list({ prefix: 'tomb:' });
      if (tombs0.size) {
        let dropped = false;
        for (const tk of tombs0.keys()) {
          const mk0 = tk.slice(5);
          if (this.latest.matches && this.latest.matches[mk0]) { delete this.latest.matches[mk0]; dropped = true; }
          if (this.latest.results && this.latest.results[mk0]) { delete this.latest.results[mk0]; dropped = true; }
        }
        if (dropped) await this.state.storage.put('latest', this.latest);
      }
    });
  }

  cookieSession(request) {
    const c = request.headers.get('Cookie') || '';
    const m = c.match(/(?:^|;\s*)bcscorer=([A-Za-z0-9_-]+)/);
    return m ? m[1] : null;
  }

  async authorized(request) {
    if (request.headers.get('x-scorer-token') === this.env.SCORER_TOKEN) return true;
    const sid = this.cookieSession(request);
    if (!sid) return false;
    const rec = await this.state.storage.get('sess:' + sid);
    if (!rec) return false;
    if (Date.now() - rec.created > 30 * 24 * 3600 * 1000) { await this.state.storage.delete('sess:' + sid); return false; }
    return true;
  }

  /* item 163: TOTP (RFC 6238) for opt-in admin two-factor auth. HMAC-SHA1,
     30s step, 6 digits, +/-1 step clock tolerance. Secret stored base32 on the
     user record only after confirm; recovery codes stored SHA-256-hashed. */
  base32Encode(buf) {
    const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let out = '', bits = 0, val = 0;
    for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += A[(val >>> (bits - 5)) & 31]; bits -= 5; } }
    if (bits > 0) out += A[(val << (5 - bits)) & 31];
    return out;
  }
  base32Decode(str) {
    const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = 0, val = 0; const out = [];
    for (const c of String(str).replace(/=+$/, '').toUpperCase()) { const i = A.indexOf(c); if (i < 0) continue; val = (val << 5) | i; bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
    return new Uint8Array(out);
  }
  async totpCode(secretB32, step) {
    const key = await crypto.subtle.importKey('raw', this.base32Decode(secretB32), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
    const msg = new ArrayBuffer(8); new DataView(msg).setUint32(4, step);
    const h = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
    const off = h[19] & 0xf;
    return String(((h[off] & 0x7f) << 24 | h[off + 1] << 16 | h[off + 2] << 8 | h[off + 3]) % 1000000).padStart(6, '0');
  }
  async totpVerify(secretB32, code) {
    const step = Math.floor(Date.now() / 30000);
    for (const d of [-1, 0, 1]) if (await this.totpCode(secretB32, step + d) === String(code).trim()) return true;
    return false;
  }
  async sha256hex(text) {
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), b => b.toString(16).padStart(2, '0')).join('');
  }

  async pbkdf2(password, saltHex, iter) {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
    const salt = Uint8Array.from(saltHex.match(/../g), h => parseInt(h, 16));
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256);
    return Array.from(new Uint8Array(bits), b => b.toString(16).padStart(2, '0')).join('');
  }

  async roleOf(request) {
    if (request.headers.get('x-scorer-token') === this.env.SCORER_TOKEN) return { role: 'master', sid: 'master' };
    const sid = this.cookieSession(request);
    if (!sid) return { role: null, sid: null };
    const rec = await this.state.storage.get('sess:' + sid);
    if (!rec) return { role: null, sid: null };
    if (Date.now() - rec.created > 30 * 24 * 3600 * 1000) { await this.state.storage.delete('sess:' + sid); return { role: null, sid: null }; }
    if (!rec.user) return { role: 'legacy', sid };
    const u = await this.state.storage.get('user:' + rec.user);
    if (!u) return { role: null, sid: null };
    if (rec.pre2fa) return { role: 'pre2fa', sid, user: u };
    if (u.role === 'spectator') return { role: 'spectator', sid, user: u };
    return { role: u.role === 'admin' ? 'admin' : (u.role === 'manager' && u.approved ? 'manager' : (u.approved ? 'scorer' : 'pending')), sid, user: u };
  }

  async makeSession(extra) {
    const sid = rand(24);
    await this.state.storage.put('sess:' + sid, Object.assign({ created: Date.now() }, extra || {}));
    return sid;
  }
  cookieHeader(sid) {
    return 'bcscorer=' + sid + '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=' + (30 * 24 * 3600);
  }

  async writeLimit(request, isPush) {
    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    const tok = request.headers.get('x-scorer-token');
    /* master token (the Cloudflare secret) is exempt: it is root for ops and
       recovery - a backup/restore during an incident must never hit 429 */
    if (tok && tok === this.env.SCORER_TOKEN) return null;
    const m = /bcscorer=([^;]+)/.exec(request.headers.get('cookie') || '');
    const who = tok ? 'tok:' + tok.slice(0, 24) : (m ? 's:' + m[1].slice(0, 48) : 'ip:' + ip);
    const lim = isPush ? 600 : 120, win = isPush ? 300000 : 60000;
    const body = JSON.stringify({ error: 'rate_limited', message: 'Too many requests - slow down. Nothing was saved by this request; the app retries automatically.' });
    const heads = { 'content-type': 'application/json' };
    if (!(await this.rateOk((isPush ? 'push:' : 'data:') + who, lim, win)))
      return new Response(body, { status: 429, headers: heads });
    /* loose per-IP backstop (10x) so cookie rotation cannot flood writes;
       sized well above realistic shared-NAT scoring + admin traffic */
    if (!(await this.rateOk((isPush ? 'puship:' : 'dataip:') + ip, lim * 10, win)))
      return new Response(body, { status: 429, headers: heads });
    return null;
  }

  async rateOk(key, limit, windowMs) {
    const k = 'rl:' + key;
    const r = (await this.state.storage.get(k)) || { count: 0, start: Date.now() };
    if (Date.now() - r.start > windowMs) { r.count = 0; r.start = Date.now(); }
    r.count++;
    await this.state.storage.put(k, r);
    return r.count <= limit;
  }
  async lockOk(key) {
    const r = await this.state.storage.get('lock:' + key);
    return !(r && r.until && r.until > Date.now());
  }
  async lockFail(key) {
    /* sliding-window failure history: only failures inside the window count, so
       old failures age out (shared-NAT users recover) while rapid bursts still
       lock with exponential backoff. Successful logins clear only the per-user
       record - never the per-IP history, so one legit account can't launder a
       shared IP's attack history. Legacy {count,until} records: an active lock
       is honored until it expires; the lifetime count is dropped (failures
       without timestamps cannot be placed in the window). */
    const k = 'lock:' + key;
    const now = Date.now();
    const WINDOW = Number(this.env.LOCK_WINDOW_MS) || 900000;
    const r = await this.state.storage.get(k);
    const fails = (r && Array.isArray(r.fails)) ? r.fails.filter(t => now - t < WINDOW) : [];
    fails.push(now);
    const excess = fails.length - 5;
    const until = excess >= 0 ? now + Math.min(3600000, WINDOW * Math.pow(2, excess)) : 0;
    await this.state.storage.put(k, { fails, until });
  }

  /* item 147: latency monitoring. Every request is timed into an in-memory
     ring (resets when the DO is evicted - a rolling view, not an archive);
     requests slower than 1500ms are persisted under 'slow:' so they survive.
     WebSocket upgrades are excluded (their lifetime is connection time, not
     processing time). */
  _recordLat(request, ms, status) {
    if (request.headers.get('upgrade') === 'websocket') return;
    try {
      this.latRing = this.latRing || [];
      const p = new URL(request.url).pathname;
      const parts = p.split('/').filter(Boolean);
      const route = parts.slice(0, 2).join('/') || 'root';
      this.latRing.push({ r: route, m: request.method, ms: ms, s: status, at: Date.now() });
      if (this.latRing.length > 300) this.latRing.splice(0, this.latRing.length - 300);
      if (ms > 1500) {
        this.state.waitUntil(this.state.storage.put('slow:' + Date.now() + '-' + rand(3),
          JSON.stringify({ route: route, method: request.method, ms: ms, status: status, at: Date.now() })).catch(function () {}));
      }
    } catch (e) {}
  }

  async _latSummary() {
    const ring = this.latRing || [];
    const sorted = ring.map(function (x) { return x.ms; }).sort(function (a, b) { return a - b; });
    const pick = function (q) { return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null; };
    const slow = [];
    (await this.state.storage.list({ prefix: 'slow:' })).forEach(function (v, k) {
      try { const j = JSON.parse(v); slow.push(j); } catch (e) { slow.push({ key: k }); }
    });
    slow.sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
    return {
      count: ring.length, p50: pick(0.5), p95: pick(0.95),
      max: sorted.length ? sorted[sorted.length - 1] : null,
      recentWindow:ring.filter(x=>x.at>=Date.now()-300000),recent: ring.slice(-10).reverse(), slow: slow.slice(0, 20)
    };
  }

  /* item 112: shared report builder for /api/data/export and the additive
     /api/data/report-preview. Both consumers use identical queries, filters,
     APPLIES semantics and empty-note logic - extraction, not behavior change. */
  async buildReport(url, ed) {
      const type = url.searchParams.get('type') || '';
      const sportF = String(url.searchParams.get('sport') || '').toLowerCase();
      const SPORTS_OK = ['cricket', 'badminton', 'volleyball', 'tabletennis', 'basketball', 'kabaddi', 'khokho', 'carrom', 'chess'];
      const sportWhere = SPORTS_OK.indexOf(sportF) !== -1 ? sportF : null;
      const teamF = String(url.searchParams.get('team') || '').toLowerCase().trim();
      const playerF = String(url.searchParams.get('player') || '').toLowerCase().trim();
      const matchF = String(url.searchParams.get('match') || '').toLowerCase().trim();
      const flts = [];
      if (sportWhere) flts.push('sport=' + sportWhere);
      if (teamF) flts.push('team=' + teamF);
      if (playerF) flts.push('player=' + playerF);
      if (matchF) flts.push('match=' + matchF);
      /* which filters each report actually applies - anything else supplied is
         named on the output instead of being silently ignored */
      const APPLIES = REPORT_APPLIES;
      let rows = null, name = 'export', title = '';
      if (type === 'fixtures') {
        let sql = "SELECT f.sport,f.label,f.stage,f.pool,f.team_a,f.team_b,f.starts_at,f.date_label,f.venue_area,f.status,f.scorer FROM fixtures f LEFT JOIN teams ta ON ta.id=f.team_a AND ta.edition_id=f.edition_id LEFT JOIN teams tb ON tb.id=f.team_b AND tb.edition_id=f.edition_id WHERE f.edition_id=? AND f.deleted=0";
        const binds = [ed.id];
        if (sportWhere) { sql += " AND f.sport=?"; binds.push(sportWhere); }
        if (teamF) { sql += " AND (lower(ta.name) LIKE ? OR lower(tb.name) LIKE ? OR f.team_a=? OR f.team_b=?)"; binds.push('%' + teamF + '%', '%' + teamF + '%', teamF, teamF); }
        sql += " ORDER BY f.starts_at";
        const q = await this.env.DB.prepare(sql).bind(...binds).all();
        rows = [['sport', 'label', 'stage', 'pool', 'team_a', 'team_b', 'starts_at', 'venue_area', 'status']];
        for (const f of (q.results || [])) rows.push([f.sport, f.label, f.stage, f.pool, f.team_a, f.team_b, f.starts_at ? new Date(f.starts_at).toISOString() : '', f.venue_area, f.status]);
        name = 'fixtures'; title = 'Fixtures';
      } else if (type === 'results') {
        let sql = "SELECT id,sport,result,winner,match_type,approved,completed_at FROM matches WHERE edition_id=? AND deleted=0";
        const binds = [ed.id];
        if (sportWhere) { sql += " AND sport=?"; binds.push(sportWhere); }
        if (teamF) {
          /* team participated: won, or listed on the linked fixture, or batted/bowled an innings */
          sql += " AND (lower(winner) LIKE ? OR EXISTS(SELECT 1 FROM match_innings pi WHERE pi.match_id=matches.id AND lower(pi.team_name) LIKE ?) OR EXISTS(SELECT 1 FROM fixtures pf LEFT JOIN teams pta ON pta.id=pf.team_a AND pta.edition_id=pf.edition_id LEFT JOIN teams ptb ON ptb.id=pf.team_b AND ptb.edition_id=pf.edition_id WHERE pf.id=matches.fixture_id AND (lower(pta.name) LIKE ? OR lower(ptb.name) LIKE ? OR pf.team_a=? OR pf.team_b=?)))";
          binds.push('%' + teamF + '%', '%' + teamF + '%', '%' + teamF + '%', '%' + teamF + '%', teamF, teamF);
        }
        if (matchF) { sql += " AND lower(id) LIKE ?"; binds.push('%' + matchF + '%'); }
        sql += " ORDER BY completed_at DESC";
        const q = await this.env.DB.prepare(sql).bind(...binds).all();
        rows = [['match_id', 'sport', 'result', 'winner', 'type', 'approved', 'completed_at']];
        for (const m of (q.results || [])) rows.push([m.id, m.sport, m.result, m.winner, m.match_type, m.approved, m.completed_at ? new Date(m.completed_at).toISOString() : '']);
        name = 'results'; title = 'Results';
      } else if (type === 'points') {
        const st = await this.standings(ed, this.cfgOf(ed));
        rows = [['team', 'played', 'won', 'lost', 'tied', 'no_result', 'points', 'adjustment', 'nrr']];
        for (const r of ((st && st.table) || [])) { if (teamF && String(r.team || '').toLowerCase().indexOf(teamF) === -1) continue; rows.push([r.team, r.p, r.w, r.l, r.t, r.nr, r.pts, r.adj || 0, r.nrr]); }
        name = 'points-table'; title = 'Points table (approved pool matches)';
      } else if (type === 'scorecards') {
        let sql = "SELECT i.match_id, i.seq, i.team_name, i.runs, i.legal_balls, i.all_out, m.result, m.sport FROM match_innings i JOIN matches m ON m.id=i.match_id AND m.deleted=0 WHERE i.edition_id=? AND m.approved=1";
        const binds = [ed.id];
        if (sportWhere) { sql += " AND m.sport=?"; binds.push(sportWhere); }
        if (teamF) { sql += " AND lower(i.team_name) LIKE ?"; binds.push('%' + teamF + '%'); }
        if (matchF) { sql += " AND lower(i.match_id) LIKE ?"; binds.push('%' + matchF + '%'); }
        sql += " ORDER BY i.match_id, i.seq";
        const q = await this.env.DB.prepare(sql).bind(...binds).all();
        rows = [['match_id', 'sport', 'innings', 'team', 'runs', 'overs', 'all_out', 'match_result']];
        for (const r of (q.results || [])) rows.push([r.match_id, r.sport, r.seq, r.team_name, r.runs, Math.floor((r.legal_balls || 0) / 6) + '.' + ((r.legal_balls || 0) % 6), r.all_out ? 'yes' : '', r.result || '']);
        name = 'scorecards'; title = 'Scorecards (approved matches)';
      } else if (type === 'boardcards') {
        if (sportWhere && sportWhere !== 'carrom' && sportWhere !== 'chess')
          return { ok: false, status: 400, message: 'Board scorecards support carrom and chess only.' };
        let sql = "SELECT id,sport,state_json,result,completed_at FROM matches WHERE edition_id=? AND deleted=0 AND approved=1 AND sport IN ('carrom','chess')";
        const binds = [ed.id];
        if (sportWhere) { sql += ' AND sport=?'; binds.push(sportWhere); }
        if (matchF) { sql += ' AND lower(id) LIKE ?'; binds.push('%' + matchF + '%'); }
        sql += ' ORDER BY completed_at DESC,id';
        const q = await this.env.DB.prepare(sql).bind(...binds).all();
        rows = [['match_id','sport','section','field','recorded_value']];
        for (const m of (q.results || [])) rows.push(...boardReportRows(m));
        name = 'board-scorecards'; title = 'Board scorecards (approved carrom and chess records)';
      } else if (type === 'summary') {
        rows = [['metric', 'sport', 'value']];
        const tc = await this.env.DB.prepare("SELECT COUNT(*) n FROM teams WHERE edition_id=?").bind(ed.id).first();
        rows.push(['teams', '', tc.n]);
        const pc = await this.env.DB.prepare("SELECT COUNT(*) n FROM players WHERE edition_id=?").bind(ed.id).first();
        rows.push(['players', '', pc.n]);
        const fx = await this.env.DB.prepare("SELECT sport, COUNT(*) n, SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) done FROM fixtures WHERE edition_id=? AND deleted=0 GROUP BY sport ORDER BY sport").bind(ed.id).all();
        for (const f of (fx.results || [])) { rows.push(['fixtures', f.sport, f.n]); rows.push(['fixtures_completed', f.sport, f.done || 0]); }
        const mc = await this.env.DB.prepare("SELECT sport, COUNT(*) n, SUM(approved) appr FROM matches WHERE edition_id=? AND deleted=0 AND id NOT LIKE 'result:%' GROUP BY sport ORDER BY sport").bind(ed.id).all();
        for (const m of (mc.results || [])) { rows.push(['matches_completed', m.sport, m.n]); rows.push(['matches_approved', m.sport, m.appr || 0]); }
        const rc = await this.env.DB.prepare("SELECT COUNT(*) n FROM matches WHERE edition_id=? AND deleted=0 AND id LIKE 'result:%'").bind(ed.id).first();
        rows.push(['board_results_entered', 'carrom/chess', rc.n]);
        name = 'tournament-summary'; title = 'Tournament summary';
      } else if (type === 'activity') {
        const q = await this.env.DB.prepare("SELECT actor, action, COUNT(*) n, MAX(at) last FROM audit_log GROUP BY actor, action ORDER BY last DESC LIMIT 500").all();
        rows = [['actor', 'action', 'count', 'last_at']];
        for (const a of (q.results || [])) rows.push([a.actor, a.action, a.n, new Date(a.last).toISOString()]);
        name = 'scorer-activity'; title = 'Recorded activity (audit log, all editions)';
      } else if (type === 'batting' || type === 'bowling') {
        const table = type === 'batting' ? 'batting_figures' : 'bowling_figures';
        let sql = 'SELECT f.* FROM ' + table + " f JOIN matches m ON m.id=f.match_id AND m.deleted=0 LEFT JOIN teams t ON t.id=f.team_id AND t.edition_id=f.edition_id WHERE f.edition_id=? AND m.approved=1";
        const binds = [ed.id];
        if (playerF) { sql += " AND lower(f.player_name) LIKE ?"; binds.push('%' + playerF + '%'); }
        if (matchF) { sql += " AND lower(f.match_id) LIKE ?"; binds.push('%' + matchF + '%'); }
        if (teamF) { sql += " AND (lower(t.name) LIKE ? OR f.team_id=?)"; binds.push('%' + teamF + '%', teamF); }
        const q = await this.env.DB.prepare(sql).bind(...binds).all();
        const cols = Object.keys((q.results || [])[0] || { match_id: 1, player_name: 1 });
        rows = [cols];
        for (const r of (q.results || [])) rows.push(cols.map(c => r[c]));
        name = type; title = type === 'batting' ? 'Batting leaderboard' : 'Bowling leaderboard';
      } else if (type === 'players') {
        let sql = "SELECT p.reg_no,p.name,p.branch,p.role,s.team_id,s.status FROM players p LEFT JOIN squad_members s ON s.player_id=p.id AND s.edition_id=p.edition_id LEFT JOIN teams tn ON tn.id=s.team_id AND tn.edition_id=s.edition_id WHERE p.edition_id=?";
        const binds = [ed.id];
        if (playerF) { sql += " AND lower(p.name) LIKE ?"; binds.push('%' + playerF + '%'); }
        if (teamF) { sql += " AND (lower(tn.name) LIKE ? OR s.team_id=?)"; binds.push('%' + teamF + '%', teamF); }
        sql += " ORDER BY p.name";
        const q = await this.env.DB.prepare(sql).bind(...binds).all();
        rows = [['reg_no', 'name', 'branch', 'role', 'team_id', 'squad_status']];
        for (const p of (q.results || [])) rows.push([p.reg_no, p.name, p.branch, p.role, p.team_id, p.status]);
        name = 'players'; title = 'Players';
      } else if (type === 'audit') {
        const q = await this.env.DB.prepare("SELECT at,actor,action,entity,entity_id,reason FROM audit_log ORDER BY at DESC LIMIT 1000").all();
        rows = [['at', 'actor', 'action', 'entity', 'entity_id', 'reason']];
        for (const a of (q.results || [])) rows.push([new Date(a.at).toISOString(), a.actor, a.action, a.entity, a.entity_id, a.reason]);
        name = 'audit'; title = 'Audit log (all editions)';
      } else return { ok: false, status: 400, message: 'type: fixtures|results|points|scorecards|boardcards|batting|bowling|players|summary|activity|audit' };
      /* item 112: an empty scorecards report must say WHY it is empty. Zero
         innings rows with approved matches present only proves that no innings
         scorecards are recorded for this edition/sport - it does not prove how
         those matches were recorded (they could be board/result entries, or
         missing/incomplete data), so the note uses observation language and
         points at the Results report. The counts are edition/sport-scoped and
         ignore team/player/match filters, so the note never claims the
         filtered matches exist. The decision itself is pure
         (scorecardsEmptyNote, exported) so a stub-count harness covers every
         branch without live approved data. */
      let emptyNote = null;
      if (type === 'scorecards' && rows.length === 1) {
        const inB = [ed.id]; let inSql = "SELECT COUNT(*) n FROM match_innings i JOIN matches m ON m.id=i.match_id AND m.deleted=0 AND m.approved=1 WHERE i.edition_id=?";
        if (sportWhere) { inSql += " AND m.sport=?"; inB.push(sportWhere); }
        const inningsN = (await this.env.DB.prepare(inSql).bind(...inB).first()).n;
        const mB = [ed.id]; let mSql = "SELECT COUNT(*) n FROM matches WHERE edition_id=? AND deleted=0 AND approved=1";
        if (sportWhere) { mSql += " AND sport=?"; mB.push(sportWhere); }
        const matchN = (await this.env.DB.prepare(mSql).bind(...mB).first()).n;
        emptyNote = scorecardsEmptyNote(inningsN, matchN, sportWhere);
      }
      const ignored = [];
      if (sportWhere && APPLIES[type].indexOf('sport') === -1) ignored.push('sport=' + sportWhere);
      if (teamF && APPLIES[type].indexOf('team') === -1) ignored.push('team=' + teamF);
      if (playerF && APPLIES[type].indexOf('player') === -1) ignored.push('player=' + playerF);
      if (matchF && APPLIES[type].indexOf('match') === -1) ignored.push('match=' + matchF);
      const applied = flts.filter(f => ignored.indexOf(f) === -1);
      if (applied.length) title += ' - filtered by ' + applied.join(', ');
      if (ignored.length) title += ' - NOT applied (not applicable to this report): ' + ignored.join(', ');
      return { ok: true, type: type, name: name, title: title, rows: rows, emptyNote: emptyNote, applied: applied, ignored: ignored, flts: flts, sportWhere: sportWhere };
  }

  async fetch(request) {
    const t0 = Date.now();
    try {
      const res = await this._handle(request);
      this._recordLat(request, Date.now() - t0, res.status);
      return res;
    } catch (e) {
      this._recordLat(request, Date.now() - t0, 500);
      throw e;
    }
  }

  async _handle(request) {
    const url = new URL(request.url);

    /* item 162: uniform write rate limiting. Reads are NOT limited (shared campus
       NAT must never lock out spectators). Writes are bucketed per session (or per
       IP when there is no session), sized from real traffic: scoring push is
       high-frequency (a ball tap + replay bursts), admin/data writes are sparse.
       429 is returned BEFORE any mutation, and clients requeue + retry, so no
       scoring or admin change is silently dropped. */
    if (url.pathname === '/api/push' || url.pathname.startsWith('/api/data/') || url.pathname.startsWith('/api/admin/') ||
        url.pathname === '/api/notes' || url.pathname === '/api/logout' || url.pathname === '/api/push-subscribe' || url.pathname === '/api/push-unsubscribe' || url.pathname === '/api/correction-request') {
      const blocked = await this.writeLimit(request, url.pathname === '/api/push');
      if (blocked) return blocked;
    }
    /* pre-auth token endpoints (redeem + password reset codes): strict per-IP cap.
       60/10min allows mass onboarding behind one campus NAT but makes guessing a
       random single-use code impractical. */
    if (url.pathname === '/api/redeem' || url.pathname === '/api/set-password') {
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      if (!(await this.rateOk('redeem:' + ip, 60, 600000)))
        return new Response(JSON.stringify({ error: 'rate_limited', message: 'Too many attempts - wait a few minutes and try again.' }), { status: 429, headers: { 'content-type': 'application/json' } });
    }
    if(url.pathname==='/api/scorer-lineups'&&request.method==='GET'){
      const auth=await this.roleOf(request);if(!['master','admin','scorer','legacy'].includes(auth.role))return new Response('forbidden',{status:403});
      const ed=await this.editionFrom(url);if(!ed)return new Response('no such edition',{status:404});
      const rows=await this.env.DB.prepare('SELECT id,name FROM teams WHERE edition_id=? ORDER BY name').bind(ed.id).all();const teams=[];
      for(const t of rows.results||[]){if((this.cfgOf(ed).withdrawnTeams||[]).includes(t.id))continue;
       const rs=await this.env.DB.prepare('SELECT p.id,p.name,p.reg_no,s.created_at,e.decision,e.checked_reg,e.checked_name,e.roster_created_at FROM squad_members s JOIN players p ON p.id=s.player_id AND p.edition_id=s.edition_id LEFT JOIN roster_eligibility e ON e.edition_id=s.edition_id AND e.team_id=s.team_id AND e.player_id=s.player_id WHERE s.edition_id=? AND s.team_id=?').bind(ed.id,t.id).all();
       teams.push({...t,players:(rs.results||[]).map(p=>({id:p.id,name:p.name,eligible:eligibilityDecision(p,p)}))});
      }return Response.json({edition:ed.id,teams});
    }
    if (url.pathname.startsWith('/api/public/')) return this.handlePublic(url, request);
    if (url.pathname.startsWith('/api/data/')) return this.handleData(url, request);

    if (url.pathname === '/api/signup') {
      /* scorer accounts are created by the organizers (user-confirmed policy);
         spectators self-register at /api/spectator-signup instead */
      return new Response('Scorer accounts are created by the organizers.', { status: 403 });
      if (request.method !== 'POST') return new Response('method', { status: 405 });
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      if (!(await this.rateOk('signup:' + ip, 5, 3600000))) return new Response('too many signups - try later', { status: 429 });
      let b = {}; try { b = await request.json(); } catch (e) {}
      const username = String(b.username || '').toLowerCase();
      if (!/^[a-z0-9_]{3,20}$/.test(username)) return new Response('username: 3-20 lowercase letters, numbers or underscore', { status: 400 });
      const display = String(b.display || '').trim();
      if (!display || display.length > 40) return new Response('display name required (max 40 chars)', { status: 400 });
      const password = String(b.password || '');
      if (password.length < 8 || password.length > 200) return new Response('password must be at least 8 characters', { status: 400 });
      if (await this.state.storage.get('user:' + username)) return new Response('username taken', { status: 409 });
      const salt = rand(16), iter = 100000;
      const hash = await this.pbkdf2(password, salt, iter);
      await this.state.storage.put('user:' + username, { username, display, hash, salt, iter, created: Date.now(), approved: false, role: 'scorer' });
      const sid = await this.makeSession({ user: username });
      return new Response(JSON.stringify({ ok: true, pending: true }), { headers: { 'content-type': 'application/json', 'set-cookie': this.cookieHeader(sid) } });
    }

    if (url.pathname === '/api/spectator-signup') {
      if (request.method !== 'POST') return new Response('method', { status: 405 });
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      if (!(await this.rateOk('specsignup:' + ip, 5, 3600000))) return new Response('too many signups - try later', { status: 429 });
      let b = {}; try { b = await request.json(); } catch (e) {}
      /* spectator signup: student or teacher flow. Students: name, registration
         number, contact number, branch, year, password x2. Teachers: name, email,
         password x2 (user-specified field sets, Nov 2). Profile fields are
         self-claimed and stored unverified - never presented as verified identity. */
      if (b.kind != null && b.kind !== 'student' && b.kind !== 'teacher') return new Response('invalid account kind', { status: 400 });
      const kind = b.kind === 'teacher' ? 'teacher' : 'student';
      const username = String(b.username || '').trim().toLowerCase();
      if (kind === 'teacher') {
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(username) || username.length > 64) return new Response('enter your email', { status: 400 });
      } else if (!/^[a-z0-9_.+-]{3,32}$/.test(username)) return new Response('enter your registration number', { status: 400 });
      const name = String(b.name || '').trim();
      if (!name || name.length > 60) return new Response('enter your name', { status: 400 });
      const profile = { kind, name };
      if (kind === 'teacher') {
        const dept = String(b.dept || '').trim();
        if (!dept || dept.length > 60) return new Response('enter your school/department', { status: 400 });
        profile.dept = dept;
      }
      if (kind === 'student') {
        const contact = String(b.contact || '').trim();
        if (!/^\+?[0-9 -]{8,16}$/.test(contact)) return new Response('enter a valid contact number', { status: 400 });
        const branch = String(b.branch || '').trim();
        if (!branch || branch.length > 40) return new Response('enter your branch', { status: 400 });
        const year = String(b.year || '').trim();
        if (!year || year.length > 20) return new Response('enter your year', { status: 400 });
        profile.contact = contact; profile.branch = branch; profile.year = year;
      }
      const password = String(b.password || '');
      if (password.length < 8 || password.length > 200) return new Response('password must be at least 8 characters', { status: 400 });
      if (String(b.password2 || '') !== password) return new Response('passwords do not match', { status: 400 });
      if (await this.state.storage.get('user:' + username)) return new Response(kind === 'teacher' ? 'that email already has an account - sign in instead' : 'that registration number already has an account - sign in instead', { status: 409 });
      const salt = rand(16), iter = 100000;
      const hash = await this.pbkdf2(password, salt, iter);
      await this.state.storage.put('user:' + username, { username, display: name, profile, hash, salt, iter, created: Date.now(), approved: true, role: 'spectator' });
      const sid = await this.makeSession({ user: username });
      return new Response(JSON.stringify({ ok: true, role: 'spectator' }), { headers: { 'content-type': 'application/json', 'set-cookie': this.cookieHeader(sid) } });
    }

    if (url.pathname === '/api/logout') {
      /* intentional sign-out: invalidate the server session and expire the cookie.
         Local on-device scoring data is NOT touched - this only ends the login. */
      if (request.method !== 'POST') return new Response('method', { status: 405 });
      const lo = request.headers.get('origin');
      if (lo && lo !== new URL(request.url).origin) return new Response('bad origin', { status: 403 });
      const mOut = /bcscorer=([^;]+)/.exec(request.headers.get('cookie') || '');
      if (mOut) await this.state.storage.delete('sess:' + mOut[1]);
      return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json', 'set-cookie': 'bcscorer=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0' } });
    }

    if (url.pathname === '/api/login') {
      if (request.method !== 'POST') return new Response('method', { status: 405 });
      let b = {}; try { b = await request.json(); } catch (e) {}
      const username = String(b.username || '').toLowerCase();
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      if (!(await this.lockOk('u:' + username)) || !(await this.lockOk('ip:' + ip))) return new Response('temporarily locked - try again later', { status: 429 });
      const u = await this.state.storage.get('user:' + username);
      const hash = u ? await this.pbkdf2(String(b.password || ''), u.salt, u.iter) : await this.pbkdf2(String(b.password || ''), 'deadbeefdeadbeef', 100000);
      if (!u || hash !== u.hash) {
        await this.lockFail('u:' + username); await this.lockFail('ip:' + ip);
        return new Response('invalid username or password', { status: 403 });
      }
      await this.state.storage.delete('lock:u:' + username);
      /* item 163: admins with 2FA enabled get a pre-2FA session that can ONLY
         exchange a TOTP/recovery code for full access - nothing else */
      if (u.role === 'admin' && u.totp && u.totp.enabled) {
        const sid = await this.makeSession({ user: username, pre2fa: true });
        return new Response(JSON.stringify({ ok: true, totpRequired: true }), { headers: { 'content-type': 'application/json', 'set-cookie': this.cookieHeader(sid) } });
      }
      const sid = await this.makeSession({ user: username });
      return new Response(JSON.stringify({ ok: true, role: u.role, approved: !!u.approved }), { headers: { 'content-type': 'application/json', 'set-cookie': this.cookieHeader(sid) } });
    }

    if (url.pathname === '/api/me') {
      const r = await this.roleOf(request);
      if (!r.role || r.role === 'master') return Response.json({ role: null });
      return Response.json({ role: r.role, username: r.user ? r.user.username : null, display: r.user ? r.user.display : null, approved: r.user ? !!r.user.approved : null, kind: (r.user && r.user.profile && r.user.profile.kind) || null,
      profile: (r.user && r.user.profile) ? {
        contact: r.user.profile.contact || null, branch: r.user.profile.branch || null,
        year: r.user.profile.year || null, dept: r.user.profile.dept || null
      } : null, totpEnabled: !!(r.user && r.user.totp && r.user.totp.enabled) });
    }

    if (url.pathname === '/api/mint-bootstrap') {
      if (request.headers.get('x-scorer-token') !== this.env.SCORER_TOKEN) return new Response('forbidden', { status: 403 });
      const code = rand(10);
      await this.state.storage.put('boot:' + code, { created: Date.now() });
      return Response.json({ code });
    }

    if (url.pathname === '/api/bootstrap') {
      if (request.method !== 'POST') return new Response('method', { status: 405 });
      let b = {}; try { b = await request.json(); } catch (e) {}
      const rec = b.code ? await this.state.storage.get('boot:' + b.code) : null;
      if (!rec) return new Response('invalid or already used', { status: 403 });
      if (Date.now() - rec.created > 24 * 3600 * 1000) { await this.state.storage.delete('boot:' + b.code); return new Response('expired', { status: 410 }); }
      const username = String(b.username || '').toLowerCase();
      if (!/^[a-z0-9_]{3,20}$/.test(username)) return new Response('username: 3-20 lowercase letters, numbers or underscore', { status: 400 });
      if (String(b.password || '').length < 8) return new Response('password must be at least 8 characters', { status: 400 });
      if (await this.state.storage.get('user:' + username)) return new Response('username taken', { status: 409 });
      await this.state.storage.delete('boot:' + b.code);
      const display = String(b.display || '').trim() || username;
      const salt = rand(16), iter = 100000;
      const hash = await this.pbkdf2(String(b.password), salt, iter);
      await this.state.storage.put('user:' + username, { username, display, hash, salt, iter, created: Date.now(), approved: true, role: 'admin' });
      const sid = await this.makeSession({ user: username });
      return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json', 'set-cookie': this.cookieHeader(sid) } });
    }

    if(url.pathname==='/api/recovery-email'||url.pathname==='/api/recovery-email/verify'){
      const auth=await this.roleOf(request);
      if(!auth.user||!['spectator','scorer','admin','manager','pending'].includes(auth.role))return new Response('Sign in and complete two-factor verification first.',{status:403});
      if(request.method==='GET'&&url.pathname==='/api/recovery-email')return Response.json({email:auth.user.recoveryEmailVerified?auth.user.recoveryEmail:null,available:!!recoveryAddress(auth.user),teacherEmail:auth.user.profile?.kind==='teacher'?auth.user.username:null},{headers:{'cache-control':'no-store'}});
      if(request.method!=='POST')return new Response('method',{status:405});
      if(request.headers.get('origin')&&request.headers.get('origin')!==url.origin)return new Response('bad origin',{status:403});
      let b={};try{b=await request.json()}catch{}
      const username=auth.user.username;
      if(url.pathname==='/api/recovery-email/verify'){
        if(!/^[a-z0-9]{64}$/.test(String(b.code||'')))return new Response('Invalid verification link.',{status:403});
        if(!(await this.rateOk('verify-email:'+username,10,600000)))return new Response('Try again later.',{status:429});
        const ok=await this.state.storage.transaction(async txn=>{
          const token=await txn.get('emailverify:'+String(b.code||'')),u=await txn.get('user:'+username);
          if(!token||token.user!==username||!u||token.expiresAt<Date.now()||u.pendingRecoveryCode!==b.code||u.hash!==token.passwordHash)return false;
          u.recoveryEmail=token.email;u.recoveryEmailVerified=true;delete u.pendingRecoveryCode;
          await txn.put('user:'+username,u);await txn.delete('emailverify:'+b.code);
          for(const [k,v] of await txn.list({prefix:'reset:'})){if(v.user===username)await txn.delete(k);}
          return true;
        });return ok?Response.json({ok:true}):new Response('This verification link is invalid, expired, replaced, or for another account.',{status:403});
      }
      const email=validRecoveryEmail(b.email);if(!email)return new Response('Enter a valid email.',{status:400});
      if(!(await this.rateOk('email-enroll:'+username,2,1800000)))return new Response('Wait 30 minutes before requesting another verification.',{status:429});
      if(await this.pbkdf2(String(b.password||''),auth.user.salt,auth.user.iter)!==auth.user.hash)return new Response('Current password is incorrect.',{status:403});
      let origin;try{origin=new URL(this.env.MAIL_RESET_ORIGIN);if(origin.protocol!=='https:'||origin.pathname!=='/'||origin.search||origin.hash)throw Error()}catch{return new Response('Email sending is unavailable.',{status:503})}
      if(this.env.MAIL_PROVIDER!=='brevo'||!this.env.MAIL_API_KEY||!this.env.MAIL_FROM_EMAIL)return new Response('Email sending is unavailable.',{status:503});
      const code=rand(32),dayKey='mail:quota:'+new Date().toISOString().slice(0,10),u=auth.user;
      const reserved=await this.state.storage.transaction(async txn=>{const count=(await txn.get(dayKey))||0;if(count>=280)return false;const current=await txn.get('user:'+username);if(!current||current.hash!==u.hash)return false;if(current.pendingRecoveryCode)await txn.delete('emailverify:'+current.pendingRecoveryCode);current.pendingRecoveryCode=code;await txn.put('user:'+username,current);await txn.put('emailverify:'+code,{user:username,email,passwordHash:u.hash,expiresAt:Date.now()+1800000});await txn.put(dayKey,count+1);return true;});
      if(!reserved)return new Response('Email sending is unavailable. Try later.',{status:503});
      this.state.waitUntil((async()=>{const result=await sendVerificationMail(this.env,email,origin.origin+'/recovery.html?code='+encodeURIComponent(code));if(!result.accepted&&result.reason!=='provider-unconfirmed')await this.state.storage.delete('emailverify:'+code);await this.state.storage.put('mail:verify-last',{at:Date.now(),status:result.reason});})());
      return Response.json({ok:true,message:'Verification requested. Open the emailed link and sign in to this same account. Your email stays unchanged until you confirm. Check your spam folder.'});
    }
    if(url.pathname==='/api/forgot-password'){
      if(request.method!=='POST')return new Response('method',{status:405});
      let b={};try{b=await request.json()}catch{}
      const username=String(b.username||'').trim().toLowerCase().slice(0,100),ip=request.headers.get('cf-connecting-ip')||'unknown';
      const generic=()=>Response.json({ok:true,message:'If this account has a recovery email, a reset link will be sent. Otherwise ask an organizer. Check your spam folder.'},{headers:{'cache-control':'no-store'}});
      if(!(await this.rateOk('forgot-ip:'+ip,5,900000))||!(await this.rateOk('forgot-user:'+username,2,1800000)))return generic();
      const u=await this.state.storage.get('user:'+username),to=recoveryAddress(u);
      if(!to||!this.env.MAIL_API_KEY||this.env.MAIL_PROVIDER!=='brevo'||!this.env.MAIL_FROM_EMAIL||!this.env.MAIL_RESET_ORIGIN)return generic();
      let origin;try{origin=new URL(this.env.MAIL_RESET_ORIGIN);if(origin.protocol!=='https:'||origin.pathname!=='/'||origin.search||origin.hash)return generic()}catch{return generic()}
      const dayKey='mail:quota:'+new Date().toISOString().slice(0,10);
      const slot=await this.state.storage.transaction(async txn=>{const used=(await txn.get(dayKey))||0;if(used>=280)return false;await txn.put(dayKey,used+1);return true;});if(!slot)return generic();
      const code=rand(32),created=Date.now();await this.state.storage.put('reset:'+code,{user:username,created,expiresAt:created+1800000,emailReset:true});
      this.state.waitUntil((async()=>{
        const result=await sendResetMail(this.env,to,origin.origin+'/reset.html?code='+encodeURIComponent(code));
        // An ambiguous provider timeout may still deliver: retain token until expiry, never auto-resend.
        if(!result.accepted&&result.reason!=='provider-unconfirmed')await this.state.storage.delete('reset:'+code);
        await this.state.storage.put('mail:reset-last',{at:Date.now(),status:result.reason});
      })());return generic();
    }
    if (url.pathname === '/api/set-password') {
      if (request.method !== 'POST') return new Response('method', { status: 405 });
      let b = {}; try { b = await request.json(); } catch (e) {}
      const rec = b.code ? await this.state.storage.get('reset:' + b.code) : null;
      if (!rec) return new Response('invalid or already used', { status: 403 });
      if (Date.now() > (rec.expiresAt || rec.created + 24 * 3600 * 1000)) { await this.state.storage.delete('reset:' + b.code); return new Response('expired', { status: 410 }); }
      const password = String(b.password || '');
      if (password.length < 8 || password.length > 200) return new Response('password must be at least 8 characters', { status: 400 });
      const u = await this.state.storage.get('user:' + rec.user);
      if (!u) return new Response('account gone', { status: 404 });
      const claimed=await this.state.storage.transaction(async txn=>{const current=await txn.get('reset:'+b.code);if(!current||Date.now()>(current.expiresAt||current.created+24*3600*1000))return false;const other=await txn.list({prefix:'reset:'});for(const [k,t]of other){if(t.user===current.user)await txn.delete(k);}return true;});
      if(!claimed)return new Response('invalid or already used',{status:403});
      u.salt = rand(16); u.iter = 100000;
      u.hash = await this.pbkdf2(password, u.salt, u.iter);
      await this.state.storage.put('user:' + u.username, u);
      const sessMap = await this.state.storage.list({ prefix: 'sess:' });
      for (const [k, s] of sessMap) { if (s.user === u.username) await this.state.storage.delete(k); }
      const resetNeeds2fa=!!(u.role==='admin'&&u.totp&&u.totp.enabled);
      const sid = await this.makeSession({ user: u.username, ...(resetNeeds2fa?{pre2fa:true}:{}) });
      return new Response(JSON.stringify({ ok: true,totpRequired:resetNeeds2fa }), { headers: { 'content-type': 'application/json', 'set-cookie': this.cookieHeader(sid) } });
    }

    if (url.pathname === '/api/totp/verify') {
      /* second-factor exchange: pre2fa session + valid TOTP or recovery code.
         Locked like login (per username) so codes cannot be brute-forced. */
      if (request.method !== 'POST') return new Response('method', { status: 405 });
      const r = await this.roleOf(request);
      if (r.role !== 'pre2fa') return new Response('forbidden', { status: 403 });
      let b = {}; try { b = await request.json(); } catch (e) {}
      if (!(await this.lockOk('totp:u:' + r.user.username))) return new Response('temporarily locked - try again later', { status: 429 });
      const u = r.user, code = String(b.code || '').trim();
      let okC = false;
      if (u.totp && u.totp.enabled && u.totp.secret) okC = await this.totpVerify(u.totp.secret, code);
      if (!okC && u.totp && u.totp.enabled && Array.isArray(u.totp.recovery)) {
        const h = await this.sha256hex(code);
        const i = u.totp.recovery.indexOf(h);
        if (i !== -1) { okC = true; u.totp.recovery.splice(i, 1); await this.state.storage.put('user:' + u.username, u); await this.audit(u.username, 'totp.recovery-used', 'user', u.username, null, { remaining: u.totp.recovery.length }, null); }
      }
      if (!okC) { await this.lockFail('totp:u:' + r.user.username); return new Response('invalid code', { status: 403 }); }
      await this.state.storage.delete('lock:totp:u:' + r.user.username);
      await this.state.storage.delete('sess:' + r.sid);
      const sid = await this.makeSession({ user: u.username });
      await this.audit(u.username, 'totp.login', 'user', u.username, null, null, null);
      return new Response(JSON.stringify({ ok: true, role: u.role, approved: !!u.approved }), { headers: { 'content-type': 'application/json', 'set-cookie': this.cookieHeader(sid) } });
    }

    if (url.pathname === '/api/totp/setup' || url.pathname === '/api/totp/confirm' || url.pathname === '/api/totp/disable') {
      /* item 163: opt-in 2FA self-service for admins. Setup and confirm enable a
         factor the admin chose; disable requires a current code and an audit
         reason. Never enabled server-side without the admin proving the code. */
      if (request.method !== 'POST') return new Response('method', { status: 405 });
      const r = await this.roleOf(request);
      const isMaster = r.role === 'master';
      if (r.role !== 'admin' && !isMaster) return new Response('forbidden', { status: 403 });
      let b = {}; try { b = await request.json(); } catch (e) {}
      if (isMaster && url.pathname === '/api/totp/disable' && !b.username) return new Response('master disable requires the username', { status: 400 });
      const username = isMaster && b.username ? String(b.username).toLowerCase() : (r.user ? r.user.username : null);
      const u = username ? await this.state.storage.get('user:' + username) : null;
      if (!u || u.role !== 'admin') return new Response('admin account required', { status: 403 });
      const actor = isMaster ? 'master' : u.username;

      if (url.pathname === '/api/totp/setup') {
        const secret = this.base32Encode(crypto.getRandomValues(new Uint8Array(20)));
        u.totp = { secret, enabled: false };
        await this.state.storage.put('user:' + u.username, u);
        await this.audit(actor, 'totp.setup', 'user', u.username, null, null, b.reason || null);
        return Response.json({ ok: true, secret, uri: 'otpauth://totp/BijayCup:' + encodeURIComponent(u.username) + '?secret=' + secret + '&issuer=BijayCup' });
      }
      if (url.pathname === '/api/totp/confirm') {
        if (!u.totp || !u.totp.secret || u.totp.enabled) return new Response('run setup first', { status: 409 });
        if (!(await this.totpVerify(u.totp.secret, String(b.code || '')))) return new Response('invalid code - check your authenticator and try again', { status: 403 });
        const recovery = [];
        const plain = [];
        for (let i = 0; i < 8; i++) { const c = rand(10); plain.push(c); recovery.push(await this.sha256hex(c)); }
        u.totp.enabled = true; u.totp.confirmedAt = Date.now(); u.totp.recovery = recovery;
        await this.state.storage.put('user:' + u.username, u);
        await this.audit(actor, 'totp.enable', 'user', u.username, null, null, b.reason || null);
        return Response.json({ ok: true, recovery: plain });
      }
      if (url.pathname === '/api/totp/disable') {
        const reason = String(b.reason || '').trim();
        if (!reason) return new Response('reason required', { status: 400 });
        if (!u.totp || !u.totp.enabled) return new Response('2FA is not enabled', { status: 409 });
        let okC = isMaster ? false : await this.totpVerify(u.totp.secret, String(b.code || ''));
        if (!okC && !isMaster && Array.isArray(u.totp.recovery)) { const h = await this.sha256hex(String(b.code || '').trim()); if (u.totp.recovery.indexOf(h) !== -1) okC = true; }
        if (!okC && !isMaster) return new Response('a current authenticator or recovery code is required', { status: 403 });
        u.totp = null;
        await this.state.storage.put('user:' + u.username, u);
        await this.audit(actor, 'totp.disable', 'user', u.username, null, null, reason);
        return Response.json({ ok: true });
      }
    }

    if (url.pathname.startsWith('/api/admin/')) {
      const isMaster = request.headers.get('x-scorer-token') === this.env.SCORER_TOKEN;
      const r = await this.roleOf(request);
      if (r.role !== 'admin' && !isMaster) return new Response('forbidden', { status: 403 });
      const sub = url.pathname.slice('/api/admin/'.length);
      if (sub === 'overview') {
        const users = [];
        (await this.state.storage.list({ prefix: 'user:' })).forEach((u) => users.push({ username: u.username, display: u.display, role: u.role, approved: !!u.approved, created: u.created }));
        const sessions = [];
        (await this.state.storage.list({ prefix: 'sess:' })).forEach((s, k) => sessions.push({ sid: k.slice(5), user: s.user || null, legacy: !s.user, ageMin: Math.round((Date.now() - s.created) / 60000) }));
        const codes = [];
        (await this.state.storage.list({ prefix: 'redeem:' })).forEach((c, k) => codes.push(k.slice(7)));
        const locks = [];
        (await this.state.storage.list({ prefix: 'meta:' })).forEach((m, k) => locks.push({ match: k.slice(5), since: m.since, owner: m.owner || null }));
        const errs = [];
        (await this.state.storage.list({ prefix: 'err:' })).forEach((v, k) => errs.push({ key: k, msg: String(v).slice(0, 300) }));
        const controls = [];
        (await this.state.storage.list({ prefix: 'mctl:' })).forEach(function (v, k) { controls.push({ match: k.slice(5), state: v }); });
        const lat = await this._latSummary();
        /* item 114: connectivity + backup freshness for the health card */
        const liveClients = this.state.getWebSockets().length;
        const lastBackup = await this.env.DB.prepare('SELECT id, created_at, kind, length(data) AS bytes FROM backups ORDER BY created_at DESC LIMIT 1').first();
        const health=healthAlerts({now:Date.now(),lat,backup:lastBackup,errors:errs});delete lat.recentWindow;
        return Response.json({ users, sessions, codes, locks, errs, lat, health, controls, liveClients, lastBackup: lastBackup || null, resetMail: (await this.state.storage.get('mail:reset-last')) || null });
      }
      if (sub === 'full-backup' && request.method === 'GET') {
        /* contains password hashes and push endpoint keys: recovery material,
           master token only - never an ordinary admin-session download */
        if (!isMaster) return new Response('master token required', { status: 403 });
        /* recovery material: same quiesced, drained, version-consistent capture
           as the stored snapshots - not a skewed live read */
        await this.state.storage.put('maint:writes', Date.now());
        let snap;
        try {
          const drainStart = Date.now();
          while ((this._pushInflight || 0) > 0 && Date.now() - drainStart < 8000) {
            await new Promise(function (res) { setTimeout(res, 50); });
          }
          snap = await this.fullBackup();
        } finally {
          await this.state.storage.delete('maint:writes');
        }
        await this.audit(isMaster ? 'master' : (r.user && r.user.username) || 'admin', 'backup.export', 'backup', null, null, { bytes: JSON.stringify(snap).length });
        return Response.json(snap);
      }
      let b = {}; try { b = await request.json(); } catch (e) {}
      if (sub === 'snapshot-now' && request.method === 'POST') {
        const kind = (b.kind === 'auto' || b.kind === 'manual') ? b.kind : 'manual';
        const bid = await this.snapshotToD1(kind);
        await this.audit(isMaster ? 'master' : (r.user && r.user.username) || 'admin', 'backup.snapshot', 'backup', bid, null, null, null);
        return Response.json({ ok: true, id: bid });
      }
      if (sub === 'restore-backup' && request.method === 'POST') {
        /* Disaster recovery. Master token only - this overwrites live state. */
        if (!isMaster) return new Response('master token required', { status: 403 });
        if (b.confirm !== 'RESTORE BACKUP') return new Response('confirm phrase required', { status: 400 });
        let snap = b.backup || null;
        if (!snap && b.id) {
          const row = await this.env.DB.prepare('SELECT data FROM backups WHERE id=?').bind(String(b.id)).first();
          if (!row) return new Response('no such backup', { status: 404 });
          try { snap = JSON.parse(row.data); } catch (e) { return new Response('corrupt backup', { status: 400 }); }
        }
        if (!snap || snap.kind !== 'bijaycup-full-backup' || !snap.tables) return new Response('not a recognized backup', { status: 400 });
        const coverage=MatchRoom.restoreCoverage(snap);
        if(coverage)return Response.json({error:coverage},{status:400});
        /* block scoring while restoring so no accepted write is silently lost,
           and take a safety snapshot first so a failed restore can roll back */
        await this.state.storage.put('maint:writes', Date.now());
        let preId = null;
        try {
          /* staging-only fault injection for rollback verification */
          if (this.env.ENV_NAME === 'staging' && typeof b.failAt === 'string') {
            const ft = String(b.failAt);
            if (MatchRoom.BACKUP_TABLES().indexOf(ft) !== -1) snap.tables[ft] = [{ __boom: 1 }];
          }
          preId = await this.snapshotToD1('pre-restore');
          /* preserve the audit history written AFTER the source snapshot (including
             any failed-restore evidence) so recovery never erases its own trail */
          let snapMaxAudit = 0;
          if (Array.isArray(snap.tables.audit_log)) {
            for (const row of snap.tables.audit_log) { if (row.id > snapMaxAudit) snapMaxAudit = row.id; }
          }
          const later = snapMaxAudit > 0
            ? (await this.env.DB.prepare('SELECT actor,action,entity,entity_id,old_val,new_val,reason,at FROM audit_log WHERE id > ? ORDER BY id LIMIT 500').bind(snapMaxAudit).all()).results || []
            : [];
          try {
            const out = await this.restoreBackup(snap);
            for (const row of later) {
              await this.env.DB.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,old_val,new_val,reason,at) VALUES (?,?,?,?,?,?,?,?)')
                .bind(row.actor, row.action, row.entity, row.entity_id, row.old_val, row.new_val, row.reason, row.at || Date.now()).run();
            }
            await this.audit('master', 'backup.restore', 'backup', snap.exported_at ? String(snap.exported_at) : null, null,
              Object.assign({ preRestoreSnapshot: preId, preservedPostSnapshotAuditRows: later.length, restoredFromSnapshotAt: snap.exported_at || null }, out), b.reason);
            return Response.json(Object.assign({ ok: true, preRestoreSnapshot: preId, preservedAuditRows: later.length }, out));
          } catch (err) {
            /* failed restore: the rollback target must be discoverable, not lost */
            try { await this.audit('master', 'backup.restore-failed', 'backup', preId, null, { error: String((err && err.message) || err).slice(0, 200) }, b.reason); } catch (e2) {}
            return Response.json({ ok: false, error: 'restore failed partway - data may be mixed. Roll back with the pre-restore snapshot.', preRestoreSnapshot: preId }, { status: 500 });
          }
        } finally {
          await this.state.storage.delete('maint:writes');
        }
      }
      if (sub === 'corrections' && request.method === 'GET') {
        const list = [];
        (await this.state.storage.list({ prefix: 'corr:' })).forEach((v) => list.push(v));
        list.sort((a, b) => (b.at || 0) - (a.at || 0));
        return Response.json({ corrections: list.slice(0, 100) });
      }
      if (sub === 'corrections/resolve' && request.method === 'POST') {
        const actor = isMaster ? 'master' : (r.user && r.user.username) || 'admin';
        if (!String(b.reason || '').trim()) return new Response('audit reason required', { status: 400 });
        const rec = await this.state.storage.get('corr:' + String(b.id || ''));
        if (!rec) return new Response('no such request', { status: 404 });
        if (rec.status !== 'pending') return new Response('already resolved', { status: 409 });
        const decision = b.decision === 'approved' ? 'approved' : (b.decision === 'rejected' ? 'rejected' : null);
        if (!decision) return new Response('decision: approved or rejected', { status: 400 });
        rec.status = decision; rec.resolvedBy = actor; rec.reason = String(b.reason).trim(); rec.resolvedAt = Date.now();
        await this.state.storage.put('corr:' + rec.id, rec);
        await this.audit(actor, 'correction.' + decision, 'match', rec.sport + ':' + rec.matchId, { description: rec.description, requestedBy: rec.by }, null, b.reason);
        return Response.json({ ok: true, correction: rec });
      }
      if (sub === 'list-backups' && request.method === 'GET') {
        const q = await this.env.DB.prepare('SELECT id, created_at, kind, length(data) AS bytes FROM backups ORDER BY created_at DESC LIMIT 30').all();
        return Response.json({ backups: q.results || [] });
      }
      if (sub === 'create-user' && request.method === 'POST') {
        const username = String(b.username || '').toLowerCase();
        if (!/^[a-z0-9_]{3,20}$/.test(username)) return new Response('username: 3-20 lowercase letters, numbers or underscore', { status: 400 });
        const password = String(b.password || '');
        if (password.length < 8 || password.length > 200) return new Response('password must be at least 8 characters', { status: 400 });
        if (await this.state.storage.get('user:' + username)) return new Response('username taken', { status: 409 });
        const display = String(b.display || '').trim().slice(0, 40) || username;
        const salt = rand(16), iter = 100000;
        const hash = await this.pbkdf2(password, salt, iter);
        await this.state.storage.put('user:' + username, { username, display, hash, salt, iter, created: Date.now(), approved: true, role: 'scorer' });
        await this.audit(isMaster ? 'master' : (r.user && r.user.username) || 'admin', 'create-user', 'user', username, null, { display: display });
        return Response.json({ ok: true });
      }
      if (sub === 'approve' && request.method === 'POST') {
        const u = await this.state.storage.get('user:' + String(b.username || '').toLowerCase());
        if (!u) return new Response('no such user', { status: 404 });
        u.approved = b.approved !== false;
        await this.state.storage.put('user:' + u.username, u);
        return Response.json({ ok: true, approved: u.approved });
      }
      if (sub === 'set-role' && request.method === 'POST') {
        /* item 103/160: role lifecycle. Admins may promote/demote between scorer and Match Manager.
           Only the master token can promote to or demote from Tournament Admin.
           The last remaining admin account cannot be demoted (master token aside, the panel would be orphaned). */
        if (!String(b.reason || '').trim()) return new Response('audit reason required', { status: 400 });
        const un = String(b.username || '').toLowerCase();
        const u = await this.state.storage.get('user:' + un);
        if (!u) return new Response('no such user', { status: 404 });
        const oldRole = u.role || 'scorer';
        if ((oldRole === 'admin' || b.role === 'admin') && !isMaster) return new Response('only the master token can change an admin account', { status: 403 });
        if (['scorer', 'manager', 'admin'].indexOf(b.role) === -1) return new Response('role must be scorer, manager or admin', { status: 400 });
        if (oldRole === 'admin' && b.role !== 'admin') {
          let admins = 0;
          (await this.state.storage.list({ prefix: 'user:' })).forEach((x) => { if (x.role === 'admin') admins++; });
          if (admins <= 1) return new Response('cannot demote the last admin account', { status: 409 });
        }
        u.role = b.role;
        if (b.role === 'manager' || b.role === 'admin') u.approved = true;
        await this.state.storage.put('user:' + u.username, u);
        /* role changes invalidate existing sessions: no stale privileges, re-login gets the new role */
        const sessMap2 = await this.state.storage.list({ prefix: 'sess:' });
        for (const [k, sv] of sessMap2) { if (sv.user === u.username) await this.state.storage.delete(k); }
        await this.audit(isMaster ? 'master' : (r.user && r.user.username) || 'admin', 'user.set-role', 'user', u.username, { role: oldRole }, { role: b.role }, b.reason);
        return Response.json({ ok: true, role: b.role });
      }
      if (sub === 'revoke-user' && request.method === 'POST') {
        const un = String(b.username || '').toLowerCase();
        const target = await this.state.storage.get('user:' + un);
        if (target && target.role === 'admin') {
          if (!isMaster) return new Response('only the master token can revoke an admin account', { status: 403 });
          let admins = 0;
          (await this.state.storage.list({ prefix: 'user:' })).forEach((x) => { if (x.role === 'admin') admins++; });
          if (admins <= 1) return new Response('cannot revoke the last admin account', { status: 409 });
        }
        if(target&&target.pendingRecoveryCode)await this.state.storage.delete('emailverify:'+target.pendingRecoveryCode);
        await this.state.storage.delete('user:' + un);
        const sessMap = await this.state.storage.list({ prefix: 'sess:' });
        for (const [k, s] of sessMap) { if (s.user === un) await this.state.storage.delete(k); }
        /* delivery privacy: a revoked account stops receiving pushes immediately */
        try { await this.env.DB.prepare('DELETE FROM push_subscriptions WHERE username=?').bind(un).run(); } catch (e) {}
        return Response.json({ ok: true });
      }
      if (sub === 'kill-session' && request.method === 'POST') {
        await this.state.storage.delete('sess:' + String(b.sid || ''));
        return Response.json({ ok: true });
      }
      if (sub === 'mint' && request.method === 'POST') {
        const code = rand(10);
        await this.state.storage.put('redeem:' + code, { created: Date.now() });
        return Response.json({ code });
      }
      if (sub === 'revoke-code' && request.method === 'POST') {
        await this.state.storage.delete('redeem:' + String(b.code || ''));
        return Response.json({ ok: true });
      }
      if (sub === 'end-lock' && request.method === 'POST') {
        await this.state.storage.delete('meta:' + String(b.match || ''));
        return Response.json({ ok: true });
      }
      if (sub === 'handover' && request.method === 'POST') {
        /* item 71: admin-controlled scoring handover (spec 6). Releases the current
           owner lease so another scorer's takeover can proceed; CAS rev/hash fencing
           metadata is KEPT, so content stays fenced and a stale writer still loses.
           Reason required; audited BEFORE the mutation (fail closed). */
        const mk = String(b.match || '');
        if (!mk) return new Response('match required', { status: 400 });
        const hReason = String(b.reason || '').trim();
        if (!hReason) return new Response('a recorded reason is required', { status: 400 });
        const metaKey = 'meta:' + mk;
        const meta = (await this.state.storage.get(metaKey)) || null;
        const prevOwner = meta && meta.owner ? meta.owner : null;
        await this.audit(isMaster ? 'master' : (r.user && r.user.username) || 'admin', 'match.handover', 'match', mk, { owner: prevOwner }, { owner: null }, hReason);
        if (meta && meta.owner) { meta.owner = null; await this.state.storage.put(metaKey, meta); }
        return Response.json({ ok: true, released: !!prevOwner });
      }
      if (sub === 'match-control' && request.method === 'POST') {
        const mk = String(b.match || '');
        const action = String(b.action || '');
        const isTournament = action === 'pause-tournament' || action === 'resume-tournament';
        if (!isTournament && !mk) return new Response('match required', { status: 400 });
        if (['lock-scoring', 'unlock-scoring', 'pause', 'resume', 'pause-tournament', 'resume-tournament'].indexOf(action) === -1) return new Response('bad action', { status: 400 });
        const mcReason = String(b.reason || '').trim();
        if (!mcReason) return new Response('a recorded reason is required', { status: 400 });
        /* bounded contract validation (Main 03:59): a control on a match that
           does not exist previously returned ok and sat inert - and would have
           silently applied to a future match reusing the id. Match ids are
           device-generated at first push, so no legitimate pre-creation control
           flow exists; unknown keys are a client error, reported as such. */
        if (!isTournament) {
          const mcExists = (this.latest && this.latest.matches && this.latest.matches[mk]) || (await this.state.storage.get('meta:' + mk));
          if (!mcExists) return new Response('match not found', { status: 404 });
        }
        /* item 100: one control holds ALL scoring in the edition - every scorer and
           every board gets the same paused conflict until resumed. Same writer rules
           as per-match control: master is NOT exempt. */
        const mcKey = isTournament ? 'mctl:GLOBAL' : 'mctl:' + mk;
        const mcPrev = (await this.state.storage.get(mcKey)) || null;
        const mcNext = action === 'lock-scoring' ? 'locked' : (action === 'pause' || action === 'pause-tournament') ? 'paused' : null;
        const mcActor = isMaster ? 'master' : (r.user ? r.user.username : 'admin');
        /* audit BEFORE applying: if the audit write fails the control change must
           not take effect silently (fail closed - an unaudited mutation is worse
           than a refused one). */
        await this.audit(mcActor, 'match.control', isTournament ? 'tournament' : 'match', isTournament ? (await this.ensureEdition()).id : mk, { control: mcPrev }, { control: mcNext }, mcReason);
        if (mcNext) await this.state.storage.put(mcKey, mcNext); else await this.state.storage.delete(mcKey);
        return Response.json({ ok: true });
      }
      if (sub === 'reset' && request.method === 'POST') {
        const un = String(b.username || '').toLowerCase();
        if (!(await this.state.storage.get('user:' + un))) return new Response('no such user', { status: 404 });
        const code = rand(10);
        await this.state.storage.put('reset:' + code, { user: un, created: Date.now() });
        return Response.json({ code });
      }
      return new Response('not found', { status: 404 });
    }

    if (url.pathname === '/api/mint') {
      if (request.headers.get('x-scorer-token') !== this.env.SCORER_TOKEN) return new Response('forbidden', { status: 403 });
      const code = rand(10);
      await this.state.storage.put('redeem:' + code, { created: Date.now() });
      return Response.json({ code });
    }

    if (url.pathname === '/api/redeem') {
      if (request.method !== 'POST') return new Response('method', { status: 405 });
      let code = '';
      try { code = (await request.json()).code || ''; } catch (e) {}
      const rec = code ? await this.state.storage.get('redeem:' + code) : null;
      if (!rec) return new Response('invalid or already used', { status: 403 });
      if (Date.now() - rec.created > 24 * 3600 * 1000) { await this.state.storage.delete('redeem:' + code); return new Response('expired', { status: 410 }); }
      await this.state.storage.delete('redeem:' + code); /* single use */
      const sid = rand(24);
      await this.state.storage.put('sess:' + sid, { created: Date.now() });
      return new Response(JSON.stringify({ ok: true }), {
        headers: {
          'content-type': 'application/json',
          'set-cookie': 'bcscorer=' + sid + '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=' + (30 * 24 * 3600)
        }
      });
    }

    if (url.pathname === '/redeem') {
      const code = url.searchParams.get('code') || '';
      const page = '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Bijay Cup scorer sign-in</title>' +
        '<style>body{font-family:system-ui;background:#0b1530;color:#e8ecf5;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}div{text-align:center;max-width:320px}h1{color:#e8b93b;font-size:20px}</style></head><body><div>' +
        '<h1>BIJAY CUP 2026</h1><p id="msg">Signing you in as scorer...</p></div>' +
        '<script>fetch("/api/redeem",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({code:' + JSON.stringify(code) + '})})' +
        '.then(function(r){if(!r.ok)throw new Error(r.status===410?"This sign-in link has expired. Ask the organizer for a new one.":"This link was already used or is invalid. Ask the organizer for a new one.");return r.json()})' +
        '.then(function(){location.replace("/")})' +
        '.catch(function(e){document.getElementById("msg").textContent=e.message})</script></body></html>';
      return new Response(page, { headers: { 'content-type': 'text/html;charset=utf-8' } });
    }

    if (url.pathname === '/api/reset-tournament') {
      if (request.method !== 'POST') return new Response('method', { status: 405 });
      if (request.headers.get('x-scorer-token') !== this.env.SCORER_TOKEN) return new Response('forbidden', { status: 403 });
      let rb = null; try { rb = await request.json(); } catch (e) {}
      if (!rb || rb.confirm !== 'RESET TOURNAMENT') return Response.json({ error: 'confirmation required' }, { status: 400 });
      const tombstoned = Object.keys(this.latest.matches || {});
      for (const k of tombstoned) await this.state.storage.put('tomb:' + k, { at: Date.now() });
      const all = await this.state.storage.list();
      for (const k of all.keys()) {
        if (k === 'latest' || k.startsWith('meta:') || k.startsWith('flink:')) await this.state.storage.delete(k);
      }
      this.latest = { matches: {}, results: {}, serverTime: Date.now() };
      await this.env.DB.prepare("DELETE FROM live_checkpoints").run();
      for (const t of ['poll_votes','polls','batting_figures','bowling_figures','match_innings','matches']) {
        await this.env.DB.prepare('DELETE FROM ' + t).run();
      }
      return Response.json({ reset: true, tombstoned: tombstoned });
    }

    if (url.pathname === '/api/test/wipe-live') {
      /* scoped cleanup only (parent review 09:35): the caller must list the exact
         suite-owned match keys to remove - no broad all-live wipe, even in shared
         staging, so unrelated live fixtures are never touched */
      if (this.env.ENV_NAME !== 'staging') return new Response('not found', { status: 404 });
      if (request.headers.get('x-scorer-token') !== this.env.SCORER_TOKEN) return new Response('forbidden', { status: 403 });
      let b = {}; try { b = await request.json(); } catch (e) {}
      const ids = Array.isArray(b.matchIds) ? b.matchIds.map(String) : [];
      if (!ids.length) return new Response('matchIds (explicit suite-owned match keys) required - broad wipes are not allowed', { status: 400 });
      const latest = this.latest && this.latest.matches ? this.latest : (await this.state.storage.get('latest')) || { matches: {}, results: {}, serverTime: Date.now() };
      for (const key of ids) {
        if (latest.matches) delete latest.matches[key];
        if (latest.results) delete latest.results[key];
        await this.state.storage.delete('meta:' + key);
        await this.env.DB.prepare("DELETE FROM live_checkpoints WHERE match_key=?").bind(key).run();
      }
      this.latest = latest;
      await this.state.storage.put('latest', latest);
      return Response.json({ wiped: ids.length });
    }

    if (url.pathname === '/api/test/seed-meta') {
      /* staging-only: simulate pre-upgrade production CAS metadata so migration
         branches can be regression-tested without touching prod data */
      if (this.env.ENV_NAME !== 'staging') return new Response('not found', { status: 404 });
      if (request.headers.get('x-scorer-token') !== this.env.SCORER_TOKEN) return new Response('forbidden', { status: 403 });
      const sb = await request.json();
      if (!sb || typeof sb.key !== 'string' || !sb.meta) return Response.json({ error: 'bad request' }, { status: 400 });
      await this.state.storage.put('meta:' + sb.key, sb.meta);
      if (sb.state) {
        this.latest.matches[sb.key] = { sport: sb.sport || 'cricket', state: sb.state };
        await this.state.storage.put('latest', this.latest);
      }
      return Response.json({ seeded: true });
    }

    if (url.pathname === '/api/match-status') {
      const id = url.searchParams.get('id') || '';
      if (!id) return Response.json({ error: 'bad request' }, { status: 400 });
      const tomb = await this.state.storage.get('tomb:' + id);
      return Response.json({ id: id, reset: !!tomb });
    }

    /* Web Push subscription management: any signed-in role may register this device.
       Spectators are the primary audience; the row is owned by the signing username. */
    if (url.pathname === '/api/push-key') {
      const r = await this.roleOf(request);
      if (!r.user) return new Response('sign in required', { status: 401 });
      return Response.json({ key: this.env.VAPID_PUBLIC_KEY || null });
    }
    if (url.pathname === '/api/push-subscribe' && request.method === 'POST') {
      const r = await this.roleOf(request);
      if (!r.user) return new Response('sign in required', { status: 401 });
      if (await this.state.storage.get('maint:writes')) return Response.json({ error: 'maintenance in progress - retry shortly' }, { status: 503 });
      const sb = await request.json().catch(function () { return null; });
      if (!sb || typeof sb.endpoint !== 'string' || !/^https:\/\//.test(sb.endpoint) || !sb.keys
          || typeof sb.keys.p256dh !== 'string' || typeof sb.keys.auth !== 'string') {
        return Response.json({ error: 'bad request' }, { status: 400 });
      }
      /* SSRF guard: the worker POSTs to this URL, so only known browser push
         services are accepted - no arbitrary or internal hosts. */
      let epHost = null;
      try { epHost = new URL(sb.endpoint).hostname.toLowerCase(); } catch (e) { return Response.json({ error: 'bad endpoint' }, { status: 400 }); }
      const PUSH_HOSTS = ['fcm.googleapis.com', 'push.apple.com', 'push.services.mozilla.com', 'updates.push.services.mozilla.com', 'notify.windows.com', 'push.onesignal.com'];
      const hostOk = PUSH_HOSTS.some(function (h) { return epHost === h || epHost.slice(-(h.length + 1)) === '.' + h; });
      if (!hostOk) return Response.json({ error: 'unsupported push service' }, { status: 400 });
      const prefs = {}; const rp = (sb.prefs && typeof sb.prefs === 'object') ? sb.prefs : {};
      ['announcement', 'match', 'fixture', 'wicket'].forEach(function (k) { if (typeof rp[k] === 'boolean') prefs[k] = rp[k]; });
      if (Array.isArray(rp.teams)) {
        prefs.teams = rp.teams.filter(function (t) { return typeof t === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(t); }).slice(0, 64);
      }
      /* ownership: an endpoint row belongs to the account that registered it.
         Another signed-in account cannot claim, overwrite or re-key it. */
      const existing = await this.env.DB.prepare('SELECT username FROM push_subscriptions WHERE endpoint=?').bind(sb.endpoint).first();
      if (existing && existing.username !== r.user.username) {
        return Response.json({ error: 'endpoint registered to another account' }, { status: 409 });
      }
      await this.env.DB.prepare('INSERT INTO push_subscriptions(endpoint,username,p256dh,auth,prefs,created_at) VALUES (?,?,?,?,?,?) ' +
        'ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth, prefs=excluded.prefs')
        .bind(sb.endpoint, r.user.username, sb.keys.p256dh, sb.keys.auth, JSON.stringify(prefs), Date.now()).run();
      return Response.json({ ok: true });
    }
    if (url.pathname === '/api/push-unsubscribe' && request.method === 'POST') {
      const r = await this.roleOf(request);
      if (!r.user) return new Response('sign in required', { status: 401 });
      const sb = await request.json().catch(function () { return null; });
      if (sb && typeof sb.endpoint === 'string') {
        await this.env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint=? AND username=?').bind(sb.endpoint, r.user.username).run();
      }
      return Response.json({ ok: true });
    }

    /* Private delivery self-test: sends a clearly-labeled test notification to the
       caller's OWN subscriptions only - never a broadcast, no fake public events. */
    if(url.pathname==='/api/push-test-status'&&request.method==='GET'){const r=await this.roleOf(request);if(!r.user)return new Response('sign in required',{status:401});return Response.json({last:await this.state.storage.get('push-test-last:'+r.user.username)||null});}
    if (url.pathname === '/api/push-test' && request.method === 'POST') {
      const r = await this.roleOf(request);
      if (!r.user) return new Response('sign in required', { status: 401 });
      if (!this.env.VAPID_PRIVATE_KEY) return Response.json({ error: 'push not configured' }, { status: 503 });
      const rlKey = 'pushrl:' + r.user.username;
      const last = await this.state.storage.get(rlKey);
      if (last && (Date.now() - last) < 60000) {
        return Response.json({ error: 'wait a minute between test notifications' }, { status: 429 });
      }
      await this.state.storage.put(rlKey, Date.now());
      const q = await this.env.DB.prepare('SELECT endpoint,p256dh,auth FROM push_subscriptions WHERE username=?').bind(r.user.username).all();
      const rows = q.results || [];
      let sent = 0, failed = 0;const deliveries=[];
      for (const s of rows) {
        const diag={};deliveries.push(diag);
        try {
          const status = await sendWebPush(this.env, s, { kind: 'announcement', title: 'Test notification', body: 'OUTR GSS test alert. If you can see this notification, it reached this device.', url: '/live.html' },diag);
          if (status >= 200 && status < 300) sent++; else failed++;
          if (status === 404 || status === 410) { try { await this.env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint=?').bind(s.endpoint).run(); } catch (e) {} }
        } catch (e) { failed++;diag.accepted=false;diag.reason='SendException';diag.errorName=String(e&&e.name||'Error').slice(0,60); }
      }
      const result={at:Date.now(),subscriptions:rows.length,sent,failed,deliveries};await this.state.storage.put('push-test-last:'+r.user.username,result);
      return Response.json({ ok: true,...result });
    }

    if(url.pathname==='/api/scorer-heartbeat'&&request.method==='POST'){
      const r=await this.roleOf(request);if(!['master','admin','scorer','legacy'].includes(r.role))return new Response('forbidden',{status:403});
      if(await this.state.storage.get('maint:writes'))return new Response('maintenance',{status:503});
      if(!await this.rateOk('heartbeat:'+r.sid,2,55000))return new Response('rate limited',{status:429});
      const now=Date.now(),leases=await this.state.storage.list({prefix:'meta:'});let recorded=0;
      for(const[k,m]of leases){if(m&&m.owner===r.sid){await this.state.storage.put('heartbeat:'+k.slice(5),{owner:r.sid,since:m.since||0,at:now});recorded++;}}
      return Response.json({ok:true,recorded,at:now});
    }
    if (url.pathname === '/api/verify') {
      return (await this.authorized(request)) ? new Response('ok') : new Response('forbidden', { status: 403 });
    }

    if (url.pathname === '/api/push') {
      if (request.method !== 'POST') return new Response('method', { status: 405 });
      const ar = await this.roleOf(request);
      if (!(ar.role === 'master' || ar.role === 'admin' || ar.role === 'scorer' || ar.role === 'legacy')) return new Response('forbidden', { status: 403 });
      if (await this.state.storage.get('maint:writes')) {
        return Response.json({ error: 'maintenance in progress - retry shortly' }, { status: 503 });
      }
      this._pushInflight = (this._pushInflight || 0) + 1;
      try {
      const body = await request.json();
      let ackCheckpointed = null;
      const isMaster = request.headers.get('x-scorer-token') === this.env.SCORER_TOKEN;
      const sid = isMaster ? 'master' : (this.cookieSession(request) || 'anon');
      if (['cricket','badminton','volleyball','tabletennis','basketball','kabaddi','khokho'].indexOf(body.sport) !== -1) {
        const key = body.sport + ':' + (body.matchId || 'default');
        if (await this.state.storage.get('tomb:' + key)) {
          return Response.json({ error: 'match_reset', reset: true }, { status: 410 });
        }
        /* items 95/96: organizer match control. locked = all scoring refused;
           paused = scoring held until resumed. Applies to every writer incl.
           master - recovery is the admin unlock, not a bypass. */
        const gctl = await this.state.storage.get('mctl:GLOBAL');
        if (gctl === 'paused') return Response.json({ error: 'all scoring paused by the organizers', conflict: 'match-paused' }, { status: 409 });
        const mctl = await this.state.storage.get('mctl:' + key);
        if (mctl === 'locked') return Response.json({ error: 'scoring locked by the organizers', conflict: 'scoring-locked' }, { status: 409 });
        if (mctl === 'paused') return Response.json({ error: 'match paused by the organizers', conflict: 'match-paused' }, { status: 409 });
        const metaKey = 'meta:' + key;
        const meta = (await this.state.storage.get(metaKey)) || null;
        /* master recovery override must be EXPLICIT and audited - routine master
           pushes are fenced like any writer, so a stale replay cannot silently
           overwrite newer state (parent review boundary, item 71 follow-up). */
        const mOverride = isMaster && body.masterOverride === true;
        if (mOverride) {
          const moReason = String(body.masterReason || '').trim();
          if (!moReason) return new Response('a recorded reason is required for a master override', { status: 400 });
          await this.audit('master', 'match.master-override', 'match', key, { owner: meta && meta.owner, rev: meta && meta.rev }, { override: true }, moReason);
        }
        if (meta && meta.owner !== sid && !mOverride && !body.takeover) {
          return Response.json({ locked: true, since: meta.since }, { status: 409 });
        }
        /* server-authoritative compare-and-swap fencing.
           The client sends rev (its counter) and baseRev (the last server-acknowledged
           revision its state descends from). Accept only when:
           - baseRev == storedRev and rev > storedRev (linear continuation), or
           - rev == storedRev and the snapshot hashes equal the accepted commit
             (idempotent lost-ack retry).
           Everything else - stale counters, forks, counters that ran ahead from an
           old base - is 409 and the client preserves its queue; nothing is overwritten.
           Takeover transfers only the owner lease; it never authorizes content.
           Pre-CAS metas (v2 unset) are grandfathered once so a live match started
           before fencing upgrades seamlessly instead of deadlocking. */
        const inRev = (body.state && typeof body.state.rev === 'number') ? body.state.rev : 0;
        const inBase = (body.state && typeof body.state.baseRev === 'number') ? body.state.baseRev : 0;
        const storedRev = (meta && typeof meta.rev === 'number') ? meta.rev : 0;
        const storedHash = (meta && meta.hash) || null;
        const inHash = body.state !== null ? await sha256hex(stableStringify(stateContent(body.state))) : null;
        if (body.state !== null && meta) {
          if (!meta.v2) {
            /* migrate: seed fencing metadata from the server's existing snapshot,
               never from the incoming payload - a stale first write cannot claim
               the live state. */
            const existing = this.latest.matches[key];
            meta.hash = existing && existing.state ? await sha256hex(stableStringify(stateContent(existing.state))) : null;
            meta.rev = typeof meta.rev === 'number' ? meta.rev : 0;
            meta.v2 = true; meta.hashV = 2;
            await this.state.storage.put(metaKey, meta);
          } else if (meta.hashV !== 2) {
            /* hash-scheme migration: pre-existing metas stored a hash that included
               bookkeeping fields (baseRev, updatedAt). Recompute content-only from the
               server's own accepted snapshot so in-flight matches keep accepting
               idempotent retries; the incoming payload is never trusted for this. */
            const existing2 = this.latest.matches[key];
            meta.hash = existing2 && existing2.state ? await sha256hex(stableStringify(stateContent(existing2.state))) : null;
            meta.hashV = 2;
            await this.state.storage.put(metaKey, meta);
          }
          const sRev = typeof meta.rev === 'number' ? meta.rev : 0;
          const sHash = meta.hash || null;
          if (sHash && !mOverride) {
            const isRetry = inRev === sRev && inHash === sHash;
            const isContinuation = inBase === sRev && inRev > sRev;
            if (!isRetry && !isContinuation) {
              const kind = inRev < sRev ? 'stale' : (inRev === sRev ? 'same-rev-different-payload' : 'base-revision-mismatch');
              return Response.json({ conflict: kind, rev: sRev }, { status: 409 });
            }
          }
        }
        if (body.state === null) {
          /* deletion fencing (item 95/96 follow-up, Main 03:59): a deleted match
             must not silently resurrect from a stale device offline/held queue.
             Reuse the existing reset-tombstone contract: later pushes for this
             key get 410 match_reset and clients preserve local copies into the
             reset archive before purging - never a silent server-side recreate.
             Reason required + audited BEFORE applying (fail closed); the tomb is
             written only when a real match existed, so deleting a never-created
             id stays a harmless idempotent no-op with no side effects. */
          if (meta) {
            const delReason = String(body.reason || '').trim();
            if (!delReason) return new Response('a recorded reason is required to delete a match', { status: 400 });
            await this.audit(isMaster ? 'master' : ('session:' + sid), 'match.delete', 'match', key, { owner: meta.owner, rev: meta.rev }, { deleted: true }, delReason);
            await this.state.storage.put('tomb:' + key, { at: Date.now(), by: sid, reason: delReason.slice(0, 200) });
            await this.state.storage.delete('mctl:' + key);
          }
          delete this.latest.matches[key];
          if (meta && meta.fixtureId) await this.state.storage.delete('flink:' + meta.fixtureId);
          await this.state.storage.delete(metaKey);
          await this.state.storage.delete('heartbeat:'+key);
          try { await this.env.DB.prepare("DELETE FROM live_checkpoints WHERE match_key=?").bind(key).run(); } catch (e) {}
        }
        else {
          /* fixture-link validation: a linked fixture must exist, be live-edition,
             undeleted, same sport, team-consistent, and not already linked to another
             match. Re-validated whenever the link changes; never silently stripped. */
          const fid = typeof body.state.fixtureId === 'string' ? body.state.fixtureId : null;
          const sideArr = (Array.isArray(body.state.teams) && body.state.teams.length >= 2) ? body.state.teams
            : ((Array.isArray(body.state.sides) && body.state.sides.length >= 2) ? body.state.sides : null);
          const teamSig = sideArr
            ? [String(sideArr[0].name || '').toLowerCase(), String(sideArr[1].name || '').toLowerCase()].sort().join('|') : null;
          /* teams cannot change while linked (no mid-match bypass), and the fixture row
             is revalidated at most once a minute so admin fixture edits take effect */
          if (fid && meta && meta.fixtureId === fid && meta.teamSig && teamSig && meta.teamSig !== teamSig) {
            return Response.json({ conflict: 'fixture-team-mismatch', rev: storedRev }, { status: 409 });
          }
          if(fid){const linkedFx=await this.env.DB.prepare('SELECT edition_id,team_a,team_b FROM fixtures WHERE id=? AND deleted=0').bind(fid).first();if(linkedFx){const linkedEd=await this.env.DB.prepare('SELECT * FROM editions WHERE id=?').bind(linkedFx.edition_id).first();if(linkedEd&&(this.cfgOf(linkedEd).withdrawnTeams||[]).some(id=>id===linkedFx.team_a||id===linkedFx.team_b))return Response.json({conflict:'team-withdrawn',message:'A team is withdrawn. Organizer reinstatement required.'},{status:409});}}
          const linkChanged = fid && (!meta || meta.fixtureId !== fid);
          const recheckDue = fid && !linkChanged && (!meta || !meta.fixtureCheckedAt || (Date.now() - meta.fixtureCheckedAt) > 60000);
          if (fid && (linkChanged || recheckDue)) {
            if (linkChanged) {
              const curLink = await this.state.storage.get('flink:' + fid);
              if (curLink && curLink !== key) return Response.json({ conflict: 'fixture-already-linked', rev: storedRev }, { status: 409 });
            }
            /* the fixture's OWN tournament decides - never the platform default */
            const fx = await this.env.DB.prepare("SELECT id,edition_id,sport,team_a,team_b,status FROM fixtures WHERE id=? AND deleted=0").bind(fid).first();
            if (!fx) return Response.json({ conflict: 'fixture-not-found', rev: storedRev }, { status: 409 });
            const fed = await this.env.DB.prepare("SELECT * FROM editions WHERE id=?").bind(fx.edition_id).first();
            if (!fed || fed.status !== 'active') return Response.json({ conflict: 'tournament-archived', rev: storedRev }, { status: 409 });
            if((this.cfgOf(fed).withdrawnTeams||[]).some(id=>id===fx.team_a||id===fx.team_b))return Response.json({conflict:'team-withdrawn',message:'A team is withdrawn. Organizer reinstatement is required.'},{status:409});
            if (fx.sport !== body.sport) return Response.json({ conflict: 'fixture-sport-mismatch', rev: storedRev }, { status: 409 });
            /* unresolved (TBD) fixtures are not linkable: the admin must set both teams first */
            if (!fx.team_a || !fx.team_b) return Response.json({ conflict: 'fixture-teams-tbd', rev: storedRev }, { status: 409 });
            if (teamSig) {
              const tn = await this.env.DB.prepare("SELECT id,name FROM teams WHERE edition_id=? AND id IN (?,?)").bind(fed.id, fx.team_a, fx.team_b).all();
              const want = (tn.results || []).map(t => String(t.name).toLowerCase()).sort().join('|');
              if ((tn.results || []).length === 2 && teamSig !== want) return Response.json({ conflict: 'fixture-team-mismatch', rev: storedRev }, { status: 409 });
            }
            if (linkChanged) {
              const linked = await this.env.DB.prepare("SELECT id FROM matches WHERE fixture_id=? AND edition_id=? AND deleted=0 AND id<>?").bind(fid, fed.id, key).first();
              if (linked) return Response.json({ conflict: 'fixture-already-linked', rev: storedRev }, { status: 409 });
            }
          }
          /* item 89: a brand-new match (no prior state in this room) must carry the
             pre-match readiness confirmation its sport's setup screen collects.
             Server-side so a hand-crafted push cannot bypass the checklist; existing
             matches (meta present, incl. any predating the checklist) are untouched,
             and names alone never satisfy it - all three flags are required. */
          if (!meta && ['cricket', 'badminton', 'volleyball', 'tabletennis', 'basketball', 'kabaddi', 'khokho'].indexOf(body.sport) >= 0) {
            const rd = body.state && body.state.readiness;
            if (!rd || rd.fixture !== true || rd.venue !== true || (rd.xi !== true && rd.sides !== true)) {
              return Response.json({ conflict: 'readiness-required', message: 'The pre-match readiness checklist must be completed before scoring can start.', rev: storedRev }, { status: 409 });
            }
          }

          /* unlinkéd matches carry an explicit tournament chosen by the scorer: it must be
             active, and a match can never hop tournaments mid-match */
          const stEd = (!fid && body.state && typeof body.state.editionId === 'string') ? body.state.editionId : null;
          if (stEd) {
            const se = await this.env.DB.prepare("SELECT id,status FROM editions WHERE id=?").bind(stEd).first();
            if (!se || se.status !== 'active') {
              if (body.state && body.state.status === 'completed') await this.persistSkipped(key, body.sport);
              return Response.json({ conflict: 'tournament-archived', message: 'This tournament is archived or unknown. The change was not applied - contact the organizers.', rev: storedRev }, { status: 409 });
            }
            if (meta && meta.editionId && meta.editionId !== stEd) return Response.json({ conflict: 'tournament-mismatch', rev: storedRev }, { status: 409 });
            if (meta && !meta.editionId) { meta.editionId = stEd; await this.state.storage.put(metaKey, meta); }
          }
          /* Roster decisions apply to official cricket lineups. Preserve previously
             accepted players; every newly introduced player is checked again. */
          if(body.sport==='cricket' && (fid || body.state.context!=='practice')) {
            const prior=this.latest.matches[key] && this.latest.matches[key].state;
            const teams=Array.isArray(body.state.teams)?body.state.teams:[];
            if(teams.length!==2 || teams.some(t=>!Array.isArray(t.players)||t.players.length<2||new Set(t.players.map(n=>String(n).toLowerCase())).size!==t.players.length))return Response.json({conflict:'eligibility-required',message:'Both official cricket lineups require distinct roster players.'},{status:409});
            const eligibilityFx=fid ? await this.env.DB.prepare('SELECT edition_id,team_a,team_b FROM fixtures WHERE id=? AND deleted=0').bind(fid).first():null;
            const eid=eligibilityFx?eligibilityFx.edition_id:stEd||(meta&&meta.editionId);
            const unchanged=prior&&Array.isArray(prior.teams)&&teams.length===2&&teams.every((t,i)=>prior.teams[i]&&prior.teams[i].name===t.name&&(prior.teams[i].rosterTeamId||null)===(t.rosterTeamId||null)&&Array.isArray(t.players)&&t.players.every(n=>(prior.teams[i].players||[]).includes(n)));
            if(!unchanged){
            if(!eid || teams.length!==2)return Response.json({conflict:'eligibility-required',message:'Choose the tournament and verified team rosters before starting.'},{status:409});
            const rosters=[];
            for(const t of teams){
              const ts= t.rosterTeamId ? await this.env.DB.prepare('SELECT id FROM teams WHERE edition_id=? AND id=? AND lower(name)=lower(?)').bind(eid,t.rosterTeamId,t.name).all() : await this.env.DB.prepare('SELECT id FROM teams WHERE edition_id=? AND lower(name)=lower(?)').bind(eid,t.name).all();
              if((ts.results||[]).length!==1 || (eligibilityFx && ![eligibilityFx.team_a,eligibilityFx.team_b].includes(ts.results[0].id))){rosters.push([]);continue;}
              const rs=await this.env.DB.prepare('SELECT p.name,p.reg_no,s.created_at,e.decision,e.checked_reg,e.checked_name,e.roster_created_at FROM squad_members s JOIN players p ON p.id=s.player_id AND p.edition_id=s.edition_id LEFT JOIN roster_eligibility e ON e.edition_id=s.edition_id AND e.team_id=s.team_id AND e.player_id=s.player_id WHERE s.edition_id=? AND s.team_id=?').bind(eid,ts.results[0].id).all();rosters.push(rs.results||[]);
            }
            if(teams.some(t=>!Array.isArray(t.players)||t.players.length<2))return Response.json({conflict:'eligibility-required',message:'Both official cricket lineups must contain at least two verified roster players.'},{status:409});
            const bad=lineupProblems(teams,rosters,prior&&prior.teams);
            if(bad.length)return Response.json({conflict:'eligibility-required',message:'Organizer roster verification required for: '+bad.join(', ')},{status:409});
            }
          }
          if(LINEUP_SPORTS.includes(body.sport)){
            const issue=await this.nonCricketLineupIssue(body.state,this.latest.matches[key]&&this.latest.matches[key].state,body.sport);
            if(issue)return Response.json({conflict:'eligibility-required',message:issue},{status:409});
          }
          const prevWk = (body.sport === 'cricket' && this.latest.matches[key]) ? cricketWicketCount(this.latest.matches[key].state) : 0;
          /* delete-fence race closure (review finding): this push passed the
             entry tomb check, then awaited D1 (fixture/edition reads) - a delete
             landing in that window has already written the tomb.
             Refuse instead of resurrecting the key in memory or meta. */
          if (await this.state.storage.get('tomb:' + key)) {
            return Response.json({ error: 'match_reset', reset: true }, { status: 410 });
          }
          if (fid && (!meta || meta.fixtureId !== fid)) await this.state.storage.put('flink:' + fid, key);
          this.latest.matches[key] = { sport: body.sport, state: body.state };
          const newWk = body.sport === 'cricket' ? cricketWicketCount(body.state) : 0;
          /* gather (await) everything the wicket notification needs BEFORE the
             second fence re-check; the notification only FIRES after the fence
             passes, so a deleted match never emits a wicket alert */
          let wkNote = null;
          if (newWk > prevWk) {
            const tn = (Array.isArray(body.state.teams) && body.state.teams.length >= 2) ? body.state.teams[0].name + ' vs ' + body.state.teams[1].name : 'Cricket match';
            const wkNames = Array.isArray(body.state.teams) ? body.state.teams.map(function (t) { return t && t.name; }).filter(Boolean) : [];
            let wkEd = stEd;
            if (fid) { const wkFx = await this.env.DB.prepare('SELECT edition_id FROM fixtures WHERE id=?').bind(fid).first(); wkEd = wkFx ? wkFx.edition_id : null; }
            const wkTids = await this.teamIdsForNames(wkNames, wkEd);
            wkNote = { tn: tn, tids: wkTids };
          }
          const wasLinked = meta && meta.fixtureLive;
          /* second fence re-check after every await above, immediately before
             the notify+meta tail; drop the just-set memory copy on refusal */
          if (await this.state.storage.get('tomb:' + key)) {
            delete this.latest.matches[key];
            return Response.json({ error: 'match_reset', reset: true }, { status: 410 });
          }
          if (wkNote) this.state.waitUntil(this.pushNotify('wicket', 'Wicket! ' + wkNote.tn, 'A wicket has fallen - ' + newWk + ' down', wkNote.tids));
          await this.state.storage.put(metaKey, {
            owner: (!meta || body.takeover) ? sid : meta.owner,
            since: meta && meta.owner === sid ? meta.since : Date.now(),
            rev: Math.max(inRev, storedRev), hash: inHash, v2: true, hashV: 2,
            fixtureLive: wasLinked || !!fid, fixtureId: fid || (meta && meta.fixtureId) || null,
            teamSig: teamSig || (meta && meta.teamSig) || null,
            fixtureCheckedAt: (fid && (linkChanged || recheckDue)) ? Date.now() : (meta && meta.fixtureCheckedAt) || 0
          });
          /* the acknowledgement reports whether this revision is durably checkpointed:
             scoring continues if D1 hiccups, but the client is told the accepted
             state is not yet recoverable, so nobody mistakes an ack for durability */
          try {
            await this.env.DB.prepare("INSERT OR REPLACE INTO live_checkpoints(match_key,sport,rev,state,updated_at) VALUES (?,?,?,?,?)")
              .bind(key, body.sport, Math.max(inRev, storedRev), JSON.stringify(body.state), Date.now()).run();
            ackCheckpointed = true;
            try{await this.recordScoringActivity(key,body.sport,sid,ar.user&&ar.user.username, fid,stEd,Math.max(inRev,storedRev));}catch(e){this.state.waitUntil(this.state.storage.put('err:scoring-activity','Scoring activity recording failed at '+Date.now()));}

          } catch (e) { ackCheckpointed = false; }
          if (!wasLinked && fid) {
            try {
              const fed2 = await this.ensureEdition();
              await this.env.DB.prepare("UPDATE fixtures SET status='live' WHERE id=? AND edition_id=? AND status='upcoming' AND deleted=0").bind(fid, fed2.id).run();
            } catch (e) { /* fixture sync is best-effort; scoring must not fail on it */ }
          }
        }
      } else if (body.sport === 'results') {
        /* never store an undecided or invented chess outcome */
        if (body.add && body.add.sport === 'chess' && ['A wins', 'B wins', 'Draw'].indexOf(body.add.outcome) === -1) {
          return new Response('chess results need an outcome: A wins, B wins or Draw', { status: 400 });
        }
        /* items 95/96: organizer match control extends to result-entry boards.
           Adds name their board in add.sport; removes resolve it from the stored entry. */
        var rBoard = (body.add && body.add.sport) ? String(body.add.sport) : null;
        if (!rBoard && body.remove && this.latest.results[body.remove]) rBoard = this.latest.results[body.remove].sport || null;
        if (rBoard) {
          const gctl2 = await this.state.storage.get('mctl:GLOBAL');
          if (gctl2 === 'paused') return Response.json({ error: 'all scoring paused by the organizers', conflict: 'match-paused' }, { status: 409 });
          const rmctl = await this.state.storage.get('mctl:results:' + rBoard);
          if (rmctl === 'locked') return Response.json({ error: 'scoring locked by the organizers', conflict: 'scoring-locked' }, { status: 409 });
          if (rmctl === 'paused') return Response.json({ error: 'match paused by the organizers', conflict: 'match-paused' }, { status: 409 });
        }
        if (body.add) {
          const e = body.add;
          if (e.uid) {
            this.latest.results[e.uid] = e;
            /* archive carrom/chess results to D1 so they survive DO restarts and join
               the same approval/publish pipeline as scored matches */
            try { await this.persistResultEntry(e); } catch (err) { try { await this.state.storage.put('err:persist-res', String((err && err.message) || err)); } catch (e2) { } }
          }
        }
        if (body.remove) {
          delete this.latest.results[body.remove];
          try {
            await this.env.DB.prepare("UPDATE matches SET deleted=1 WHERE id=?").bind('result:' + body.remove).run();
          } catch (err) { }
        }
        if (body.state && typeof body.state === 'object') { /* legacy replace */ }
      } else return new Response('unknown sport', { status: 400 });
      this.latest.serverTime = Date.now();
      await this.state.storage.put('latest', this.latest);
      const ackExtra = ackCheckpointed === null ? {} : { checkpointed: ackCheckpointed };
      if (body.state && body.state.status === 'completed') {
        const edDone = await this.editionForState(body.state);
        if (!edDone) {
          /* durable failure: the completion is refused AND recorded for recovery */
          await this.persistSkipped(body.sport + ':' + (body.matchId || 'default'), body.sport);
          return Response.json({ conflict: 'tournament-archived', message: 'This tournament was archived while the match was live. The result was NOT recorded as final - contact the organizers.', rev: (await this.state.storage.get(metaKey) || {}).rev || 0 }, { status: 409 });
        }
      }
      if (body.sport === 'cricket' && body.state && body.state.status === 'completed') {
        try { await this.persistCompletedMatch(body.sport + ':' + (body.matchId || 'default'), body.state); } catch (e) { try { await this.state.storage.put('err:persist', String((e && e.message) || e)); } catch (e2) { } }
      }
      if (body.sport === 'badminton' && body.state && body.state.status === 'completed') {
        try { await this.persistBadmintonResult(body.sport + ':' + (body.matchId || 'default'), body.state); } catch (e) { try { await this.state.storage.put('err:persist-bad', String((e && e.message) || e)); } catch (e2) { } }
      }
      if (['volleyball','tabletennis','basketball','kabaddi','khokho'].indexOf(body.sport) !== -1 && body.state && body.state.status === 'completed') {
        try { await this.persistSimpleResult(body.sport + ':' + (body.matchId || 'default'), body.sport, body.state); } catch (e) { try { await this.state.storage.put('err:persist-' + body.sport, String((e && e.message) || e)); } catch (e2) { } }
      }
      this.broadcast(JSON.stringify({ type: 'state', data: this.latest }));
      return Response.json(Object.assign({ ok: true, serverTime: this.latest.serverTime }, ackExtra));
      } finally { this._pushInflight = Math.max(0, (this._pushInflight || 1) - 1); }
    }

    /* item 60: private scorer notes. Stored OUTSIDE the match state so they can
       never leak into spectator payloads (state, websocket, share, scorecard):
       only scorer-side roles can read or write them. */
    if (url.pathname === '/api/correction-request') {
      /* item 101: a scorer flags a scoring error on a match; organizers decide
         (approve/reject with a recorded reason). The request itself changes no
         scores - corrections stay an admin action. */
      const cr = await this.roleOf(request);
      if (!(cr.role === 'master' || cr.role === 'admin' || cr.role === 'scorer' || cr.role === 'legacy')) return new Response('forbidden', { status: 403 });
      const whoG = (cr.user && cr.user.username) || cr.sid;
      if (request.method === 'GET') {
        /* the requester sees their own requests and where each stands:
           pending -> approved/rejected (with the recorded reason) -> applied */
        const qSport = url.searchParams.get('sport') || '';
        const qMatch = url.searchParams.get('match') || '';
        const mine = [];
        (await this.state.storage.list({ prefix: 'corr:' })).forEach((v) => {
          if (v.by !== whoG) return;
          if (qSport && v.sport !== qSport) return;
          if (qMatch && v.matchId !== qMatch) return;
          mine.push({ id: v.id, sport: v.sport, matchId: v.matchId, description: v.description, status: v.status,
            reason: v.reason || null, at: v.at, resolvedAt: v.resolvedAt || null, appliedAt: v.appliedAt || null });
        });
        mine.sort((a, b) => (b.at || 0) - (a.at || 0));
        return Response.json({ corrections: mine.slice(0, 50) });
      }
      if (request.method !== 'POST') return new Response('method', { status: 405 });
      let b = {}; try { b = await request.json(); } catch (e) {}
      const sport = String(b.sport || '');
      const mid = String(b.matchId || '');
      const desc = String(b.description || '').trim();
      if (!/^[a-z]{2,12}$/.test(sport) || !/^[A-Za-z0-9_-]{1,80}$/.test(mid)) return new Response('bad match id', { status: 400 });
      if (desc.length < 10) return new Response('describe the error in at least 10 characters', { status: 400 });
      if (desc.length > 500) return new Response('description too long (max 500 characters)', { status: 400 });
      const who = (cr.user && cr.user.username) || cr.sid;
      let dup = false;
      (await this.state.storage.list({ prefix: 'corr:' })).forEach((v) => { if (v.matchId === mid && v.sport === sport && v.by === who && v.status === 'pending') dup = true; });
      if (dup) return new Response('you already have a pending correction request for this match', { status: 409 });
      const id = 'c' + Date.now().toString(36) + rand(4);
      await this.state.storage.put('corr:' + id, { id, sport, matchId: mid, description: desc, by: who, status: 'pending', at: Date.now() });
      await this.audit(who, 'correction.request', 'match', sport + ':' + mid, null, { description: desc }, null);
      return Response.json({ ok: true, id });
    }

    if (url.pathname === '/api/notes') {
      const nr = await this.roleOf(request);
      if (!(nr.role === 'master' || nr.role === 'admin' || nr.role === 'scorer' || nr.role === 'legacy')) return new Response('forbidden', { status: 403 });
      /* ownership boundary: beyond master/admin, only the session that owns the
         match's scoring lock may read or write its private notes */
      const noteOwn = async (sport, mid) => {
        if (nr.role === 'master' || nr.role === 'admin') return true;
        const meta = await this.state.storage.get('meta:' + sport + ':' + mid);
        return !meta || meta.owner === nr.sid;
      };
      const badId = function (s, m) { return new Response(s, { status: 400 }); };
      const clean = function (v) { return String(v == null ? '' : v); };
      if (request.method === 'GET') {
        const sport = clean(url.searchParams.get('sport'));
        const mid = clean(url.searchParams.get('matchId'));
        if (!/^[a-z]{2,12}$/.test(sport) || !/^[A-Za-z0-9_-]{1,80}$/.test(mid)) return badId('bad match id');
        if (!(await noteOwn(sport, mid))) return new Response('forbidden', { status: 403 });
        const notes = (await this.state.storage.get('notes:' + sport + ':' + mid)) || {};
        return Response.json({ notes });
      }
      if (request.method === 'POST') {
        let b = {}; try { b = await request.json(); } catch (e) {}
        const sport = clean(b.sport);
        const mid = clean(b.matchId);
        if (!/^[a-z]{2,12}$/.test(sport) || !/^[A-Za-z0-9_-]{1,80}$/.test(mid)) return badId('bad match id');
        if (!(await noteOwn(sport, mid))) return new Response('forbidden', { status: 403 });
        const key = clean(b.key);
        if (!/^inn[1-9][0-9]*:uid[1-9][0-9]*$/.test(key)) return badId('bad note key');
        const text = clean(b.text).slice(0, 500).trim();
        const nKey = 'notes:' + sport + ':' + mid;
        const notes = (await this.state.storage.get(nKey)) || {};
        if (!text) { delete notes[key]; }
        else {
          if (!notes[key] && Object.keys(notes).length >= 200) return badId('note limit reached for this match');
          notes[key] = { text, ts: Date.now(), by: nr.user ? (nr.user.username || 'scorer') : nr.role };
        }
        await this.state.storage.put(nKey, notes);
        return Response.json({ ok: true });
      }
      return new Response('method', { status: 405 });
    }

    if (url.pathname === '/api/activity') {
      /* item 77: scorer-facing activity history over the audit log. A scorer
         session is pinned to its OWN actor rows - one scorer can never read
         another's record; only master/admin may review a chosen actor. */
      const ar = await this.roleOf(request);
      if (!(ar.role === 'master' || ar.role === 'admin' || ar.role === 'manager' || ar.role === 'scorer' || ar.role === 'legacy')) return new Response('forbidden', { status: 403 });
      let actor = ar.user ? ar.user.username : (ar.role === 'legacy' ? 'legacy' : (ar.role === 'master' ? 'master' : null));
      if ((ar.role === 'master' || ar.role === 'admin') && url.searchParams.get('actor')) actor = String(url.searchParams.get('actor')).slice(0, 40);
      if (!actor) return Response.json({ actor: null, activity: [] });
      const lim = Math.min(300, Math.max(1, parseInt(url.searchParams.get('limit') || '100', 10) || 100));
      const rows = await this.env.DB.prepare("SELECT at,action,entity,entity_id,reason FROM audit_log WHERE actor=? ORDER BY at DESC LIMIT ?").bind(actor, lim).all();
      return Response.json({ actor, activity: rows.results || [] });
    }

    if (url.pathname === '/api/state') {
      const sr = await this.roleOf(request);
      if (!sr.role || sr.role === 'pending') return Response.json({ login: true }, { status: 401 });
      /* ?edition= scopes the live/resume list to one tournament. A match belongs to its
         fixture's tournament, else to its explicit editionId, else to the platform default.
         Orphaned matches (explicit tournament archived/unknown mid-match) appear in NO
         tournament's list rather than leaking across. */
      const edParam = url.searchParams.get('edition');
      /* controls cover every mctl key, including results boards (results:carrom /
         results:chess) which never appear in latest.matches */
      const ctlAll = {};
      (await this.state.storage.list({ prefix: 'mctl:' })).forEach(function (v, k) { ctlAll[k.slice(5)] = v; });
      /* a platform-wide pause (mctl:GLOBAL) suspends every match: surface it on
         each match's control entry so client hold probes keep their hold until
         the global resume, without inventing per-match mctl keys */
      const gPaused = ctlAll.GLOBAL === 'paused';
      /* serve-path fence: a tombed (deleted/reset) key is never served as live,
         even if a stale persisted copy slipped past the constructor sweep.
         FAIL CLOSED: if tomb status cannot be read, the read is unavailable -
         never silently serve unfiltered state. */
      const tombSet = new Set();
      try {
        for (const tk of (await this.state.storage.list({ prefix: 'tomb:' })).keys()) tombSet.add(tk.slice(5));
      } catch (e) {
        return new Response('state temporarily unavailable - tomb status unreadable', { status: 503 });
      }
      if (!edParam) {
        if (gPaused && this.latest && this.latest.matches) {
          for (const k of Object.keys(this.latest.matches)) if (!ctlAll[k]) ctlAll[k] = 'paused';
        }
        if (tombSet.size && this.latest && (this.latest.matches || this.latest.results)) {
          const liveOnly = {};
          for (const k of Object.keys(this.latest.matches || {})) if (!tombSet.has(k)) liveOnly[k] = this.latest.matches[k];
          const resOnly = {};
          for (const k of Object.keys(this.latest.results || {})) if (!tombSet.has(k)) resOnly[k] = this.latest.results[k];
          return Response.json(Object.assign({}, this.latest, { matches: liveOnly, results: resOnly, controls: ctlAll }));
        }
        return Response.json(Object.assign({}, this.latest, { controls: ctlAll }));
      }
      const all0 = (this.latest && this.latest.matches) || {};
      const all = {};
      for (const k of Object.keys(all0)) if (!tombSet.has(k)) all[k] = all0[k];
      const fxIds = new Set();
      for (const k of Object.keys(all)) {
        const st = all[k] && all[k].state;
        if (st && typeof st.fixtureId === 'string') fxIds.add(st.fixtureId);
      }
      const fxEd = {};
      if (fxIds.size) {
        const ids = [...fxIds];
        const rows = await this.env.DB.prepare("SELECT id,edition_id FROM fixtures WHERE id IN (" + ids.map(() => '?').join(',') + ")").bind(...ids).all();
        for (const r of rows.results || []) fxEd[r.id] = r.edition_id;
      }
      const defEd = (await this.ensureEdition()).id;
      const resF = {};
      for (const rk of Object.keys(this.latest.results || {})) if (!tombSet.has(rk)) resF[rk] = this.latest.results[rk];
      const out = Object.assign({}, this.latest, { matches: {}, results: resF });
      for (const k of Object.keys(all)) {
        const st = all[k] && all[k].state;
        let ed = null;
        if (st && typeof st.fixtureId === 'string' && fxEd[st.fixtureId]) ed = fxEd[st.fixtureId];
        else if (st && typeof st.editionId === 'string') {
          const e = await this.env.DB.prepare("SELECT id FROM editions WHERE id=? AND status='active'").bind(st.editionId).first();
          ed = e ? e.id : null;
        } else ed = defEd;
        if (ed === edParam) { out.matches[k] = all[k]; if (ctlAll[k]) (out.controls = out.controls || {})[k] = ctlAll[k]; else if (gPaused) (out.controls = out.controls || {})[k] = 'paused'; }
      }
      if (ctlAll.GLOBAL) (out.controls = out.controls || {}).GLOBAL = ctlAll.GLOBAL;
      return Response.json(out);
    }

    if (url.pathname === '/ws') {
      const wr = await this.roleOf(request);
      if (!wr.role || wr.role === 'pending') return new Response('login required', { status: 401 });
      if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') return new Response('expected websocket', { status: 426 });
      const pair = new WebSocketPair();
      const client = pair[0], server = pair[1];
      this.state.acceptWebSocket(server);
      server.send(JSON.stringify({ type: 'state', data: this.latest }));
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response('not found', { status: 404 });
  }

  /* ---------- D1 data layer: editions, teams, players, squads, fixtures,
     completed matches, stats, announcements, audit ---------- */

  static SEED_TEAMS = [
    ['blackfyre-xi', 'Blackfyre XI', 'A', 'logos/blackfyre-xi.jpg'],
    ['maa-hingula-11', 'Maa Hingula 11', 'B', 'logos/maa-hingula-11.jpg'],
    ['bhaichara', 'Bhaichara', 'B', 'logos/bhaichara.jpg'],
    ['team-karma', 'Team Karma', 'A', 'logos/team-karma.jpg'],
    ['onyx-elite', 'Onyx Elite', 'B', 'logos/onyx-elite.jpg'],
    ['black-panthers', 'Black Panthers', 'A', 'logos/black-panthers.jpg'],
    ['lethal-knights', 'Lethal Knights', 'A', 'logos/lethal-knights.jpg'],
    ['royal-strikers', 'Royal Strikers', 'A', 'logos/royal-strikers.jpg'],
    ['senior-strikers', 'Senior Strikers', 'B', 'logos/senior-strikers.jpg'],
    ['balunga', 'Balunga', 'B', 'logos/balunga.jpg']
  ];

  async ensureEdition() {
    /* OUTR GSS is the PLATFORM; each editions row is a TOURNAMENT. Several tournaments may
       be active at once - this returns the platform's current/default tournament (pointer),
       falling back to the oldest active one. */
    const ptr = await this.env.DB.prepare("SELECT body FROM platform_settings WHERE key='current_tournament'").first();
    if (ptr && ptr.body) {
      const e = await this.env.DB.prepare("SELECT * FROM editions WHERE id=?").bind(ptr.body).first();
      if (e) return e;
    }
    let ed = await this.env.DB.prepare("SELECT * FROM editions WHERE status='active' ORDER BY created_at LIMIT 1").first();
    if (ed) return ed;
    const id = 'ed-' + Date.now().toString(36) + rand(4);
    const cfg = {
      points: { win: 2, tie: 1, nr: 1, loss: 0 },
      tiebreakers: ['nrr'],
      awards: {
        minInningsBat: 1,
        minOversBowl: 2,
        bestBatsmanTie: 'strike_rate',
        bestBowlerTie: 'economy',
        potFormula: { run: 1, wicket: 25 }
      }
    };
    await this.env.DB.prepare("INSERT INTO editions (id,name,year,status,config,created_at) VALUES (?,?,?,?,?,?)")
      .bind(id, 'Bijay Cup 2026', 2026, 'active', JSON.stringify(cfg), Date.now()).run();
    for (const t of MatchRoom.SEED_TEAMS) {
      await this.env.DB.prepare("INSERT OR IGNORE INTO teams (id,edition_id,name,short_name,logo,pool,created_at) VALUES (?,?,?,?,?,?,?)")
        .bind(t[0], id, t[1], t[1], t[3], t[2], Date.now()).run();
    }
    return this.env.DB.prepare("SELECT * FROM editions WHERE id=?").bind(id).first();
  }

  cfgOf(ed) { try { return JSON.parse(ed.config || '{}'); } catch (e) { return {}; } }

  async editionFrom(url) {
    /* admin/data context: the tournament selected in the admin UI, or the platform default */
    const o = url.searchParams.get('edition');
    if (o) {
      const e = await this.env.DB.prepare("SELECT * FROM editions WHERE id=?").bind(o).first();
      if (!e) return null;
      return e;
    }
    return this.ensureEdition();
  }

  async nonCricketLineupIssue(st,prior,sport){
    // Legacy already-accepted matches keep scoring without fabricated participants.
    if(prior&&prior.lineupVersion!==1&&st.lineupVersion===undefined)return null;
    if(!st.fixtureId&&st.context==='practice'&&!(prior&&prior.lineupVersion===1))return null;
    if(st.lineupVersion!==1)return 'Select verified participating squads before starting an official match.';
    if(!Array.isArray(st.sides)||st.sides.length!==2)return 'Two recorded team lineups required.';
    const ed=await this.editionForState(st);if(!ed||ed.status!=='active')return 'Choose an active tournament.';
    const fx=st.fixtureId?await this.env.DB.prepare('SELECT team_a,team_b,sport FROM fixtures WHERE id=? AND edition_id=? AND deleted=0').bind(st.fixtureId,ed.id).first():null;
    if(st.fixtureId&&(!fx||fx.sport!==sport))return 'Fixture does not match this sport and tournament.';
    const rosters=[];
    for(const side of st.sides){
      const team=side&&await this.env.DB.prepare('SELECT id,name FROM teams WHERE id=? AND edition_id=?').bind(side.rosterTeamId||'',ed.id).first();
      if(!team||team.name!==side.name||(fx&&![fx.team_a,fx.team_b].includes(team.id))||(this.cfgOf(ed).withdrawnTeams||[]).includes(team.id))return 'Selected team does not match the active fixture/roster.';
      const rs=await this.env.DB.prepare('SELECT p.id,p.name,p.reg_no,s.created_at,e.decision,e.checked_reg,e.checked_name,e.roster_created_at FROM squad_members s JOIN players p ON p.id=s.player_id AND p.edition_id=s.edition_id LEFT JOIN roster_eligibility e ON e.edition_id=s.edition_id AND e.team_id=s.team_id AND e.player_id=s.player_id WHERE s.edition_id=? AND s.team_id=?').bind(ed.id,team.id).all();rosters.push(rs.results||[]);
    }
    return participantProblems(st.sides,rosters,prior&&prior.lineupVersion===1?prior.sides:null).join('; ')||null;
  }
  async editionForState(state) {
    /* a result belongs to the tournament of its fixture; an unlinkéd result belongs to the
       tournament the scorer explicitly chose; only context-free results use the default.
       An explicit but unknown/archived tournament returns null - the result is SKIPPED,
       never silently misrouted into the wrong tournament. */
    const fid = state && typeof state.fixtureId === 'string' ? state.fixtureId : null;
    if (fid) {
      const fx = await this.env.DB.prepare("SELECT edition_id FROM fixtures WHERE id=?").bind(fid).first();
      if (fx) { const e = await this.env.DB.prepare("SELECT * FROM editions WHERE id=?").bind(fx.edition_id).first(); if (e) return e; }
    }
    const seid = state && typeof state.editionId === 'string' ? state.editionId : null;
    if (seid) {
      const e = await this.env.DB.prepare("SELECT * FROM editions WHERE id=?").bind(seid).first();
      return (e && e.status === 'active') ? e : null;
    }
    return this.ensureEdition();
  }

  async audit(actor, action, entity, entityId, oldV, newV, reason) {
    await this.env.DB.prepare("INSERT INTO audit_log (actor,action,entity,entity_id,old_val,new_val,reason,at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(actor, action, entity || null, entityId || null,
        oldV == null ? null : JSON.stringify(oldV), newV == null ? null : JSON.stringify(newV), reason || null, Date.now()).run();
  }
  /* 86/87 r4: the bracket source revision is bumped by SQLite TRIGGERS at the
     data boundary (migrations/0004), atomically with each source write - NOT
     here. An audit-time bump would be a separate later statement, leaving an
     interleaving window, and would depend on action-name coverage. */

  async recordScoringActivity(key,sport,owner,username,fixtureId,editionId,rev){
    const meta=await this.state.storage.get('meta:'+key);if(!meta||meta.owner!==owner)return;
    let eid=editionId||meta.editionId;
    if(fixtureId){const fx=await this.env.DB.prepare('SELECT edition_id FROM fixtures WHERE id=? AND deleted=0').bind(fixtureId).first();eid=fx&&fx.edition_id;}
    if(!eid)return; // Never attribute legacy unscoped scores to the default tournament.
    const at=Date.now(),since=meta.since||at,id=await this.sha256hex(JSON.stringify([eid,key,owner,since]));
    await this.env.DB.prepare('INSERT INTO scoring_activity(id,edition_id,match_key,sport,actor,lease_since,first_at,last_at,last_rev,accepted_updates) VALUES(?,?,?,?,?,?,?,?,?,1) ON CONFLICT(id) DO UPDATE SET last_at=MAX(last_at,excluded.last_at),last_rev=excluded.last_rev,accepted_updates=accepted_updates+1 WHERE excluded.last_rev>last_rev').bind(id,eid,key,sport,username||(owner==='master'?'master':'legacy-'+(await this.sha256hex(owner)).slice(0,12)),since,at,at,rev||0).run();
  }
  async bracketSourceRev() {
    const r = await this.env.DB.prepare("SELECT rev FROM bracket_source_rev WHERE id='*'").first();
    return r ? Number(r.rev) : 0;
  }

  /* Persist a completed cricket match: scorecard snapshot + normalized figures. Idempotent per matchId. */
  async persistSkipped(matchKey, sport) {
    /* a completed result whose tournament vanished mid-match must NEVER vanish quietly:
       record a durable, admin-visible failure so it can be recovered from the live state */
    try {
      await this.env.DB.prepare("INSERT INTO audit_log (actor,action,entity,entity_id,old_val,new_val,reason,at) VALUES (?,?,?,?,?,?,?,?)")
        .bind('system', 'result.persist_skipped', 'match', matchKey, null,
          JSON.stringify({ sport: sport || null }),
          'completed result not archived: its tournament is archived or unknown; live match state retained for recovery', Date.now()).run();
    } catch (e) { }
  }
  async persistResultEntry(e) {
    /* carrom/chess result-card archival: idempotent upsert keyed by the entry uid */
    if (!e || !e.uid || !e.sport) return;
    if (['carrom', 'chess', 'badminton'].indexOf(e.sport) === -1) return;
    const ed = await this.editionForState(e);
    if (!ed) { await this.persistSkipped('result:' + e.uid, e.sport); return; }
    if (await this.foreignRow('matches', 'result:' + e.uid, ed.id)) { await this.persistSkipped('result:' + e.uid, e.sport); return; }
    const a = e.a || 'A', b = e.b || 'B';
    let winner = null, resultText;
const oc = String(e.outcome == null ? '' : e.outcome).toLowerCase();
    const aWon = oc === 'a' || oc === 'a wins';
    const bWon = oc === 'b' || oc === 'b wins';
    if (oc === 'draw') { resultText = a + ' drew with ' + b + (e.scoreA != null ? ' ' + e.scoreA + '-' + e.scoreB : ''); }
    else if (aWon || bWon) { winner = bWon ? b : a; resultText = winner + ' won' + (e.scoreA != null ? ' ' + (bWon ? e.scoreB + '-' + e.scoreA : e.scoreA + '-' + e.scoreB) : ''); }
    else if (e.outcome == null && e.scoreA != null && e.scoreB != null) {
      /* points-based boards (carrom): the higher entered total wins, equal totals
         are a draw - previously every no-outcome entry archived as "a won".
         Strict shape: only an actual nonnegative integer value counts - a real
         number or a nonempty trimmed decimal-integer string. Number(''),
         Number(' '), Number(false) and Number([]) are all 0 and must never
         invent a winner or a draw; fractions violate the integer input
         contract and must not win either. */
      const validScore = (v) => {
        /* safe integers only: a 400-digit string passes /^\d+$/ but Number()
           gives Infinity, and unsafe integers round - both must stay raw */
        if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0;
        if (typeof v === 'string') { const t = v.trim(); return t !== '' && /^\d+$/.test(t) && Number.isSafeInteger(Number(t)); }
        return false;
      };
      if (validScore(e.scoreA) && validScore(e.scoreB)) {
        const sa = Number(e.scoreA), sb = Number(e.scoreB);
        if (sa !== sb) { winner = sa > sb ? a : b; resultText = winner + ' won ' + Math.max(sa, sb) + '-' + Math.min(sa, sb); }
        else resultText = a + ' drew with ' + b + ' ' + sa + '-' + sb;
      } else {
        /* invalid numeric data is not a draw: archive the raw line, no winner */
        resultText = a + ' ' + e.scoreA + ' - ' + e.scoreB + ' ' + b;
      }
    }
    else {
      /* unrecognized/missing outcome (legacy or malformed payload): archive the
         raw record - never invent an A win */
      resultText = a + ' vs ' + b + (e.outcome != null ? ' - ' + String(e.outcome) : '');
    }
    const now = Date.now();
    await this.env.DB.prepare(
      "INSERT INTO matches (id,fixture_id,edition_id,sport,state_json,result,winner,approved,published,match_type,completed_at,created_at) " +
      "VALUES (?,NULL,?,?,?,?,?,0,1,?,?,?) " +
      "ON CONFLICT(id) DO UPDATE SET state_json=excluded.state_json, result=excluded.result, winner=excluded.winner, completed_at=excluded.completed_at"
    ).bind('result:' + e.uid, ed.id, e.sport, JSON.stringify(e), resultText, winner, e.matchType || null, e.at || now, now).run();
  }


  /* cross-edition guard: ids are global PKs; an id that already exists under a
     different edition must never be overwritten or deleted by this edition. */
  async foreignRow(table, id, editionId) {
    const r = await this.env.DB.prepare("SELECT edition_id FROM " + table + " WHERE id=?").bind(id).first();
    return !!(r && r.edition_id !== editionId);
  }

  /* result-only persistence for the module-sport engines (volleyball, table tennis,
     basketball, kabaddi, kho kho). No per-player figures yet - team result first,
     per-player recorded stats are a later, separately decided step. */
  async persistSimpleResult(matchKey, sport, state) {
    if (!state || !Array.isArray(state.sides) || state.sides.length < 2) return;
    const ed = await this.editionForState(state);
    if (!ed) { await this.persistSkipped(matchKey, sport); return; }
    const nameA = state.sides[0] && state.sides[0].name, nameB = state.sides[1] && state.sides[1].name;
    if (await this.foreignRow('matches', matchKey, ed.id)) { await this.persistSkipped(matchKey, sport); return; }
    let resultText, winner = null;
    if (typeof state.winner === 'number' && state.sides[state.winner]) winner = state.sides[state.winner].name;
    if (sport === 'volleyball' || sport === 'tabletennis') {
      const games = Array.isArray(state.games) ? state.games : [];
      const won = [0, 0];
      for (const g of games) if (g && typeof g.winner === 'number') won[g.winner] = (won[g.winner] || 0) + 1;
      resultText = winner ? winner + ' won ' + won[state.winner] + '-' + won[state.winner === 0 ? 1 : 0] : 'Match tied';
    } else if (sport === 'basketball' || sport === 'kabaddi') {
      const sc = Array.isArray(state.score) ? state.score : [0, 0];
      resultText = winner ? winner + ' won ' + sc[state.winner] + '-' + sc[state.winner === 0 ? 1 : 0] : 'Match tied ' + sc[0] + '-' + sc[1];
    } else { /* khokho */
      const sc = Array.isArray(state.scores) ? state.scores : [0, 0];
      resultText = winner ? winner + ' won ' + sc[state.winner] + '-' + sc[state.winner === 0 ? 1 : 0] : 'Match tied ' + sc[0] + '-' + sc[1];
    }
    const mtype = typeof state.context === 'string' ? state.context : null;
    const fixtureId = typeof state.fixtureId === 'string' ? state.fixtureId : null;
    const now = Date.now();
    await this.env.DB.prepare(
      "INSERT INTO matches (id,fixture_id,edition_id,sport,state_json,result,winner,approved,published,match_type,completed_at,created_at) " +
      "VALUES (?,?,?,?,?,?,?,0,1,?,?,?) " +
      "ON CONFLICT(id) DO UPDATE SET fixture_id=excluded.fixture_id, state_json=excluded.state_json, result=excluded.result, winner=excluded.winner, match_type=excluded.match_type, completed_at=excluded.completed_at"
    ).bind(matchKey, fixtureId, ed.id, sport, JSON.stringify(state), resultText, winner, mtype, now, now).run();
    if (fixtureId) {
      await this.env.DB.prepare("UPDATE fixtures SET status='completed' WHERE id=? AND edition_id=? AND status IN ('upcoming','live') AND deleted=0").bind(fixtureId, ed.id).run();
    }
  }

  async persistBadmintonResult(matchKey, state) {
    /* badminton: result-only persistence (no figures). Idempotent upsert like cricket. */
    if (!state || !Array.isArray(state.sides) || state.sides.length < 2) return;
    if (typeof state.winner !== 'number' || !state.sides[state.winner]) return;
    const ed = await this.editionForState(state);
    if (!ed) { await this.persistSkipped(matchKey, 'badminton'); return; }
    const games = Array.isArray(state.games) ? state.games : [];
    const won = [0, 0];
    for (const g of games) if (g && typeof g.winner === 'number') won[g.winner] = (won[g.winner] || 0) + 1;
    const winner = state.sides[state.winner].name;
    const resultText = winner + ' won ' + won[state.winner] + '-' + won[state.winner === 0 ? 1 : 0];
    const mtype = typeof state.context === 'string' ? state.context : null;
    const now = Date.now();
    if (await this.foreignRow('matches', matchKey, ed.id)) { await this.persistSkipped(matchKey, 'badminton'); return; }
    await this.env.DB.prepare(
      "INSERT INTO matches (id,fixture_id,edition_id,sport,state_json,result,winner,approved,published,match_type,completed_at,created_at) " +
      "VALUES (?,?,?,?,?,?,?,0,1,?,?,?) " +
      "ON CONFLICT(id) DO UPDATE SET state_json=excluded.state_json, result=excluded.result, winner=excluded.winner, match_type=excluded.match_type, completed_at=excluded.completed_at"
    ).bind(matchKey, (typeof state.fixtureId === 'string' ? state.fixtureId : null), ed.id, 'badminton', JSON.stringify(state), resultText, winner, mtype, now, now).run();
  }

  async persistCompletedMatch(matchKey, state) {
    if (!state || !Array.isArray(state.teams) || !Array.isArray(state.innings)) return;
    const ed = await this.editionForState(state);
    if (!ed) { await this.persistSkipped(matchKey, 'cricket'); return; }
    const bpo = (state.config && state.config.ballsPerOver) || 6;
    const playersPerSide = (state.config && state.config.playersPerSide) || 11;
    const r = state.result || null;
    let resultText = null, winner = null;
    if (r) {
      const formatted = cricketStoredResult(state);
      resultText = formatted.text; winner = formatted.winner;
    }
    const mtype = typeof state.context === 'string' ? state.context : null;
    const fixtureId = typeof state.fixtureId === 'string' ? state.fixtureId : null;
    const now = Date.now();
    if (await this.foreignRow('matches', matchKey, ed.id)) { await this.persistSkipped(matchKey, 'cricket'); return; }
    const stmts = [];
    stmts.push(this.env.DB.prepare(
      "INSERT INTO matches (id,fixture_id,edition_id,sport,state_json,result,winner,approved,published,match_type,completed_at,created_at) " +
      "VALUES (?,?,?,?,?,?,?,0,1,?,?,?) " +
      "ON CONFLICT(id) DO UPDATE SET fixture_id=excluded.fixture_id, state_json=excluded.state_json, result=excluded.result, winner=excluded.winner, match_type=excluded.match_type, completed_at=excluded.completed_at"
    ).bind(matchKey, fixtureId, ed.id, 'cricket', JSON.stringify(state), resultText, winner, mtype, now, now));
    if (fixtureId) {
      stmts.push(this.env.DB.prepare("UPDATE fixtures SET status='completed' WHERE id=? AND edition_id=? AND status IN ('upcoming','live') AND deleted=0").bind(fixtureId, ed.id));
    }
    stmts.push(this.env.DB.prepare("DELETE FROM batting_figures WHERE match_id=?").bind(matchKey));
    stmts.push(this.env.DB.prepare("DELETE FROM bowling_figures WHERE match_id=?").bind(matchKey));
    stmts.push(this.env.DB.prepare("DELETE FROM match_innings WHERE match_id=?").bind(matchKey));

    /* name -> player_id / team_id maps from current squads (exact name match only) */
    const teamRows = await this.env.DB.prepare("SELECT id,name FROM teams WHERE edition_id=?").bind(ed.id).all();
    const teamIdByName = {};
    for (const t of (teamRows.results || [])) teamIdByName[t.name.toLowerCase()] = t.id;
    const playerRows = await this.env.DB.prepare(
      "SELECT p.id, p.name, s.team_id FROM players p JOIN squad_members s ON s.player_id=p.id AND s.edition_id=p.edition_id WHERE p.edition_id=?").bind(ed.id).all();
    /* Unified-profile identity: link a figure to a registered player only when the name is
       unique within THAT team's squad. Global-name and same-team duplicates stay unlinked -
       never first-pick. link_method records provenance ('auto-unique' at archival). */
    const playerByTeamName = {};
    for (const p of (playerRows.results || [])) {
      const k = p.team_id + '|' + p.name.toLowerCase();
      if (!(k in playerByTeamName)) playerByTeamName[k] = { id: p.id };
      else playerByTeamName[k] = null;
    }

    let seq = 0;
    for (const inn of state.innings) {
      if (inn.superOver) continue;   /* super over performances are excluded from official player stats */
      seq++;
      const batTeam = state.teams[inn.battingTeam] ? state.teams[inn.battingTeam].name : '?';
      const batTeamId = teamIdByName[batTeam.toLowerCase()] || null;
      let legal = 0, wkts = 0, runs = 0;
      const bat = {}, bowl = {};
      for (const d of inn.deliveries) {
        const isLegal = !(d.extraType === 'penalty') && !(d.extraType === 'wide' && (!state.config || state.config.wideReball !== false)) && !(d.extraType === 'noball' && (!state.config || state.config.noBallReball !== false));
        if (isLegal) legal++;
        runs += (d.batRuns || 0) + (d.extraRuns || 0);
        if (d.wicket) wkts++;
        const bs = bat[d.striker] || (bat[d.striker] = { runs: 0, balls: 0, ones: 0, twos: 0, threes: 0, fours: 0, sixes: 0, dots: 0, not_out: 1, out_desc: null });
        bs.runs += d.batRuns || 0;
        if (d.extraType !== 'wide' && d.extraType !== 'penalty') bs.balls += 1;
        if (d.extraType !== 'wide' && d.extraType !== 'penalty' && !(d.batRuns || 0) && !(d.extraRuns || 0)) bs.dots += 1;
        if ((d.batRuns || 0) === 1) bs.ones++; else if (d.batRuns === 2) bs.twos++; else if (d.batRuns === 3) bs.threes++;
        else if (d.batRuns === 4) bs.fours++; else if (d.batRuns === 6) bs.sixes++;
        if (d.wicket) {
          const outName = d.wicket.batsmanOut;
          const os = outName === d.striker ? bs : (bat[outName] || (bat[outName] = { runs: 0, balls: 0, ones: 0, twos: 0, threes: 0, fours: 0, sixes: 0, dots: 0, not_out: 1, out_desc: null }));
          os.not_out = 0; os.out_desc = d.wicket.type;
        }
        const ws = bowl[d.bowler] || (bowl[d.bowler] = { legalBalls: 0, runs: 0, wickets: 0, dots: 0 });
        if (isLegal) ws.legalBalls += 1;
        if (isLegal && !(d.batRuns || 0) && !(d.extraRuns || 0)) ws.dots += 1;
        ws.runs += (d.batRuns || 0) + ((d.extraType === 'wide' || d.extraType === 'noball') ? (d.extraRuns || 0) : 0);
        if (d.wicket && ['bowled', 'caught', 'lbw', 'stumped', 'hit wicket'].indexOf(d.wicket.type) !== -1) ws.wickets += 1;
      }
      const allOut = wkts >= playersPerSide - 1 ? 1 : 0;
      const quotaBalls = (inn.oversLimit != null ? inn.oversLimit : (state.config && state.config.oversPerInnings) || 0) * bpo;
      stmts.push(this.env.DB.prepare("INSERT INTO match_innings (match_id,edition_id,seq,team_name,team_id,runs,legal_balls,all_out,quota_balls) VALUES (?,?,?,?,?,?,?,?,?)")
        .bind(matchKey, ed.id, seq, batTeam, batTeamId, runs, legal, allOut, quotaBalls));
      for (const name of Object.keys(bat)) {
        const b = bat[name];
        const map = batTeamId ? playerByTeamName[batTeamId + '|' + name.toLowerCase()] : null;
        stmts.push(this.env.DB.prepare("INSERT INTO batting_figures (match_id,edition_id,player_id,player_name,team_id,runs,balls,ones,twos,threes,fours,sixes,dots,not_out,out_desc,link_method) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
          .bind(matchKey, ed.id, map ? map.id : null, name, batTeamId, b.runs, b.balls, b.ones, b.twos, b.threes, b.fours, b.sixes, b.dots, b.not_out, b.out_desc, map ? 'auto-unique' : null));
      }
      for (const name of Object.keys(bowl)) {
        const w = bowl[name];
        const bowlTeamId = w.legalBalls ? (teamIdByName[(state.teams[inn.bowlingTeam] ? state.teams[inn.bowlingTeam].name : '').toLowerCase()] || null) : null;
        const map = bowlTeamId ? playerByTeamName[bowlTeamId + '|' + name.toLowerCase()] : null;
        stmts.push(this.env.DB.prepare("INSERT INTO bowling_figures (match_id,edition_id,player_id,player_name,team_id,legal_balls,runs,wickets,dots,maidens,link_method) VALUES (?,?,?,?,?,?,?,?,?,0,?)")
          .bind(matchKey, ed.id, map ? map.id : null, name, bowlTeamId, w.legalBalls, w.runs, w.wickets, w.dots, map ? 'auto-unique' : null));
      }
    }
    await this.env.DB.batch(stmts);
  }

  /* Team ids for a set of display names inside one edition; null when the
     edition is unknown so the push degrades to platform-wide. */
  async teamIdsForNames(names, editionId) {
    if (!editionId || !names.length) return null;
    const lows = names.map(function (n) { return String(n).toLowerCase(); });
    const stmt = this.env.DB.prepare('SELECT id FROM teams WHERE edition_id=? AND lower(name) IN (' + lows.map(function () { return '?'; }).join(',') + ')');
    const q = await stmt.bind.apply(stmt, [editionId].concat(lows)).all();
    const ids = (q.results || []).map(function (r) { return r.id; });
    return ids.length ? ids : null;
  }

  /* Fan out a Web Push to every stored subscription whose prefs allow this kind.
     Expired endpoints (404/410) are dropped so the table does not rot. */
  async pushNotify(kind, title, body, teamIds) {
    try {
      if (!this.env.VAPID_PRIVATE_KEY || !this.env.VAPID_PUBLIC_KEY) return;
      const q = await this.env.DB.prepare('SELECT endpoint,p256dh,auth,prefs FROM push_subscriptions').all();
      const dead = [];
      for (const s of (q.results || [])) {
        let prefs = {}; try { prefs = JSON.parse(s.prefs || '{}'); } catch (e) {}
        if (!pushShouldSend(prefs, kind, teamIds)) continue;
        try {
          const status = await sendWebPush(this.env, s, { kind: kind, title: title, body: body, url: '/live.html' });
          if (status === 404 || status === 410) dead.push(s.endpoint);
        } catch (e) {}
      }
      for (const ep of dead) {
        try { await this.env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint=?').bind(ep).run(); } catch (e) {}
      }
    } catch (e) {}
  }

  /* ---------- backups (145) ---------- */
  static BACKUP_TABLES() {
    /* parent-first order for inserts; deletes run in reverse (children first)
       so foreign keys hold at every step of a restore */
    return ['editions', 'teams', 'points_adjustments', 'players', 'fixtures', 'matches', 'squad_members', 'roster_eligibility', 'match_innings', 'batting_figures', 'bowling_figures', 'live_checkpoints', 'announcements', 'content', 'polls', 'poll_votes', 'predictions', 'audit_log', 'push_subscriptions', 'news_articles', 'platform_settings', 'bracket_slots', 'bracket_tiebreak', 'bracket_source_rev', 'scoring_activity'];
  }
  async fullBackup() {
    const snap = { kind: 'bijaycup-full-backup', exported_at: Date.now(), tables: {}, store: {}, coveredStorePrefixes:['mctl:','corr:'] };
    for (const t of MatchRoom.BACKUP_TABLES()) {
      try {
        const q = await this.env.DB.prepare('SELECT * FROM ' + t).all();
        snap.tables[t] = q.results || [];
      } catch (e) { snap.tables[t] = { error: String((e && e.message) || e) }; }
    }
    /* DO storage: users (with password hashes - admin-only file), live state,
       match fencing metas, tombstones, fixture links. Sessions/locks are
       ephemeral and deliberately excluded - a restore forces re-login. */
    for (const prefix of ['user:', 'meta:', 'tomb:', 'flink:', 'notes:', 'mctl:', 'corr:']) {
      const m = await this.state.storage.list({ prefix: prefix });
      m.forEach((v, k) => { snap.store[k] = v; });
    }
    snap.store['latest'] = this.latest;
    return snap;
  }
  /* Write-quiesced, version-consistent capture: scoring and subscription writes
     are held (503, clients queue and retry) for the ~1s capture window, so the
     D1 tables and the DO live state in one snapshot describe one moment.
     Nothing is ever trimmed silently: if a snapshot exceeds the bound it fails
     visibly (kind=FAILED) so the gap shows up instead of hiding lost recovery data. */
  static SNAPSHOT_MAX_BYTES() { return 1500000; }
  async snapshotToD1(kind) {
    /* nested-safe quiesce + drain: restore already holds the flag when it calls
       this for its pre-restore snapshot - only clear what we set ourselves.
       After flagging, wait out writes that passed the gate before us so the
       capture is not torn by an in-flight scoring push. */
    const already = await this.state.storage.get('maint:writes');
    if (!already) await this.state.storage.put('maint:writes', Date.now());
    let snap, data;
    try {
      const drainStart = Date.now();
      while ((this._pushInflight || 0) > 0 && Date.now() - drainStart < 8000) {
        await new Promise(function (r) { setTimeout(r, 50); });
      }
      snap = await this.fullBackup();
      data = JSON.stringify(snap);
    } finally {
      if (!already) await this.state.storage.delete('maint:writes');
    }
    const id = 'b-' + Date.now().toString(36) + rand(4);
    if (data.length > MatchRoom.SNAPSHOT_MAX_BYTES()) {
      await this.env.DB.prepare('INSERT INTO backups(id,created_at,kind,data) VALUES (?,?,?,?)')
        .bind(id, Date.now(), 'FAILED ' + (kind || 'auto'), JSON.stringify({ error: 'snapshot exceeded ' + MatchRoom.SNAPSHOT_MAX_BYTES() + ' bytes', bytes: data.length })).run();
      throw new Error('snapshot too large: ' + data.length + ' bytes');
    }
    /* insert + retention in one batch so they succeed or fail together */
    await this.env.DB.batch([
      this.env.DB.prepare('INSERT INTO backups(id,created_at,kind,data) VALUES (?,?,?,?)').bind(id, Date.now(), kind || 'auto', data),
      this.env.DB.prepare('DELETE FROM backups WHERE id NOT IN (SELECT id FROM backups ORDER BY created_at DESC LIMIT 14)')
    ]);
    return id;
  }
  static restoreCoverage(snap) {
    if(!snap||!snap.store||typeof snap.store!=='object'||Array.isArray(snap.store)||!Array.isArray(snap.coveredStorePrefixes)||!['mctl:','corr:'].every(p=>snap.coveredStorePrefixes.includes(p)))return 'Backup lacks pause/control and correction recovery coverage. Restore refused before changes; use a current full backup.';
    if(!snap.tables||!Array.isArray(snap.tables.scoring_activity))return 'Backup lacks scoring activity recovery coverage. Restore refused before changes.';
    for(const table of ['bracket_slots','bracket_tiebreak','bracket_source_rev']){if(!snap||!snap.tables||!Array.isArray(snap.tables[table]))return 'Backup lacks complete bracket recovery data ('+table+'). Restore refused before changes; use a current full backup.';}
    return null;
  }
  async restoreBackup(snap) {
    const coverage=MatchRoom.restoreCoverage(snap);if(coverage)throw new Error(coverage);
    const beforeRev=await this.env.DB.prepare("SELECT rev FROM bracket_source_rev WHERE id='*'").first();
    const snapshotRev=(snap.tables.bracket_source_rev.find(r=>r.id==='*')||{}).rev||0;
    const report = { tables: {}, storeKeys: 0 };
    /* Revision fences and draft commit tokens are operational state, not restored
       literally: every old preview must be stale after any restore. */
    const order = MatchRoom.BACKUP_TABLES().filter(t=>t!=='bracket_source_rev');
    await this.env.DB.prepare('DELETE FROM fixture_plan_commits').run();
    for (const t of order.slice().reverse()) {
      if (Array.isArray(snap.tables[t]) || t==='roster_eligibility') await this.env.DB.prepare('DELETE FROM ' + t).run();
    }
    for (const t of order) {
      const rows = snap.tables[t];
      if (!Array.isArray(rows)) { report.tables[t] = 'skipped'; continue; }
      let n = 0;
      for (let i = 0; i < rows.length; i += 25) {
        const batch = [];
        for (const row of rows.slice(i, i + 25)) {
          const cols = Object.keys(row);
          batch.push(this.env.DB.prepare('INSERT INTO ' + t + ' (' + cols.join(',') + ') VALUES (' + cols.map(() => '?').join(',') + ')')
            .bind(...cols.map(c => row[c])));
        }
        if (batch.length) await this.env.DB.batch(batch);
        n += batch.length;
      }
      report.tables[t] = n;
    }
    const afterRev=await this.env.DB.prepare("SELECT rev FROM bracket_source_rev WHERE id='*'").first();
    const nextRev=Math.max(Number(beforeRev&&beforeRev.rev)||0,Number(snapshotRev)||0,Number(afterRev&&afterRev.rev)||0)+1;
    await this.env.DB.prepare("INSERT INTO bracket_source_rev(id,rev) VALUES ('*',?) ON CONFLICT(id) DO UPDATE SET rev=excluded.rev").bind(nextRev).run();
    report.bracketRevision=nextRev;report.tables.bracket_source_rev='regenerated';report.clearedDraftCommits=true;
    /* replace the user set and live-state metadata; drop all sessions */
    const existing = await this.state.storage.list({ prefix: 'user:' });
    for (const [k] of existing) { if (!snap.store[k]) await this.state.storage.delete(k); }
    for (const prefix of ['meta:', 'tomb:', 'flink:', 'sess:', 'lock:', 'pushrl:', 'notes:', 'mctl:', 'corr:', 'heartbeat:']) {
      const m = await this.state.storage.list({ prefix: prefix });
      for (const [k] of m) await this.state.storage.delete(k);
    }
    for (const k of Object.keys(snap.store)) {
      if (k === 'latest') continue;
      await this.state.storage.put(k, snap.store[k]);
      report.storeKeys++;
    }
    if (snap.store.latest) {
      this.latest = snap.store.latest;
      await this.state.storage.put('latest', this.latest);
    }
    this.broadcast(JSON.stringify({ type: 'state', data: this.latest }));
    return report;
  }

  /* ---------- admin data API (/api/data/*) : admin or master only ---------- */
  async handleData(url, request) {
    const isMaster = request.headers.get('x-scorer-token') === this.env.SCORER_TOKEN;
    const r = await this.roleOf(request);
    const sub = url.pathname.slice('/api/data/'.length);
    if (r.role !== 'admin' && !isMaster && r.role !== 'manager') return new Response('forbidden', { status: 403 });
    /* item 160: Match Manager data scope = fixtures, result review, and the reads those need.
       Users, teams, adjustments, announcements, polls, content, audit, exports and deletions stay admin/master. */
    const MANAGER_SUBS = ['overview', 'matches', 'fixtures', 'fixtures/delete', 'match-review', 'match-correct', 'match-timeline'];
    if (r.role === 'manager' && !(isMaster) && MANAGER_SUBS.indexOf(sub) === -1) return new Response('forbidden - Match Manager scope', { status: 403 });
    const actor = isMaster ? 'master' : (r.user ? r.user.username : 'admin');
    const ed = await this.editionFrom(url);
    if (!ed) return new Response('no such edition', { status: 404 });
    if (ed.status === 'archived' && request.method !== 'GET') {
      /* archived tournaments are permanently read-only (catalogue 92) - no write path,
         including approvals, may target them */
      return Response.json({ ok: false, error: '"' + ed.name + '" is archived and read-only.' }, { status: 409 });
    }
    let b = {}; if (request.method === 'POST') { try { b = await request.json(); } catch (e) {} }

    if (sub === 'content' && request.method === 'POST') {
      if (!b.key || !/^[a-z-]{2,30}$/.test(String(b.key))) return new Response('bad key', { status: 400 });
      const old = await this.env.DB.prepare("SELECT body FROM content WHERE edition_id=? AND key=?").bind(ed.id, String(b.key)).first();
      await this.env.DB.prepare("INSERT OR REPLACE INTO content(edition_id,key,body,updated_at) VALUES (?,?,?,?)")
        .bind(ed.id, String(b.key), String(b.body || ''), Date.now()).run();
      await this.audit(actor, 'content.update', 'content', String(b.key), old ? old.body : null, String(b.body || ''), b.reason || null);
      return Response.json({ ok: true });
    }
    if (sub === 'content' && request.method === 'GET') {
      const rows = await this.env.DB.prepare("SELECT key,body,updated_at FROM content WHERE edition_id=?").bind(ed.id).all();
      return Response.json({ content: rows.results || [] });
    }

    if (sub === 'overview' && request.method === 'GET') {
      const c = async (t) => (await this.env.DB.prepare('SELECT COUNT(*) n FROM ' + t + ' WHERE edition_id=?').bind(ed.id).first()).n;
      const pend = (await this.env.DB.prepare("SELECT COUNT(*) n FROM matches WHERE edition_id=? AND approved=0 AND deleted=0").bind(ed.id).first()).n;
      return Response.json({ edition: { id: ed.id, name: ed.name, year: ed.year, config: this.cfgOf(ed) },
        counts: { teams: await c('teams'), players: await c('players'), fixtures: await c('fixtures'), matches: (await this.env.DB.prepare('SELECT COUNT(*) n FROM matches WHERE edition_id=? AND deleted=0').bind(ed.id).first()).n, pendingApprovals: pend } });
    }

    if (sub === 'config' && request.method === 'POST') {
      if (!String(b.reason || '').trim()) return new Response('audit reason required', { status: 400 });
      const old = this.cfgOf(ed);
      const merged = Object.assign({}, old, b.config || {});
      if(b.config&&Object.prototype.hasOwnProperty.call(b.config,'withdrawnTeams'))return new Response('Use the withdrawal preview workflow',{status:400});
      if (b.config && Object.prototype.hasOwnProperty.call(b.config, 'sportRules')) {
        /* item 65: strict validation - unknown sports/fields rejected, never normalized */
        const vr = validSportRules(b.config.sportRules);
        if (!vr.ok) return new Response(vr.error, { status: 400 });
        if (vr.rules) merged.sportRules = vr.rules; else delete merged.sportRules;
      }
      if (b.config && Object.prototype.hasOwnProperty.call(b.config, 'tiebreakers')) {
        /* item 91: strict validation - unknown/duplicate criteria rejected, never normalized */
        const vt = Standings.validTiebreakers(b.config.tiebreakers);
        if (!vt.ok) return new Response(vt.error, { status: 400 });
        if (vt.rules) merged.tiebreakers = vt.rules; else delete merged.tiebreakers;
      }
      await this.env.DB.prepare("UPDATE editions SET config=? WHERE id=?").bind(JSON.stringify(merged), ed.id).run();
      await this.audit(actor, 'config.update', 'edition', ed.id, old, merged, b.reason);
      return Response.json({ ok: true, config: merged });
    }

    if (sub === 'tournaments' && request.method === 'GET') {
      const rows = (await this.env.DB.prepare("SELECT id,name,year,status,config,created_at FROM editions ORDER BY created_at").all()).results || [];
      const out = [];
      for (const t of rows) {
        const c = async (tbl) => (await this.env.DB.prepare('SELECT COUNT(*) n FROM ' + tbl + ' WHERE edition_id=?').bind(t.id).first()).n;
        out.push({ id: t.id, name: t.name, year: t.year, status: t.status, config: this.cfgOf(t),
          counts: { teams: await c('teams'), players: await c('players'), fixtures: await c('fixtures'), matches: await c('matches') } });
      }
      return Response.json({ tournaments: out, current: ed.id });
    }
    if (sub === 'tournament/create' && request.method === 'POST') {
      /* Create a NEW tournament on the platform WITHOUT archiving or touching any existing
         one. Several tournaments may be active simultaneously, each with its own sports,
         teams, players, fixtures and matches. */
      const name = String(b.name || '').trim();
      if (!name) return new Response('name required', { status: 400 });
      if (name.length > 80) return new Response('name too long (max 80 characters)', { status: 400 });
      if (!String(b.reason || '').trim()) return new Response('audit reason required', { status: 400 });
      const dup = await this.env.DB.prepare("SELECT id FROM editions WHERE lower(name)=? AND status='active'").bind(name.toLowerCase()).first();
      if (dup) return Response.json({ ok: false, error: 'an active tournament named "' + name + '" already exists' }, { status: 409 });
      const cfg = this.cfgOf(ed);delete cfg.withdrawnTeams;
      if (b.dates && typeof b.dates === 'object') cfg.dates = { start: b.dates.start || null, end: b.dates.end || null };
      if (Array.isArray(b.sports)) cfg.sports = b.sports.filter(s => typeof s === 'string').slice(0, 20);
      if (Array.isArray(b.sponsors)) cfg.sponsors = b.sponsors.filter(s => typeof s === 'string').slice(0, 20);
      const nid = 'ed-' + Date.now().toString(36) + rand(4);
      await this.env.DB.prepare("INSERT INTO editions (id,name,year,status,config,created_at) VALUES (?,?,?,'active',?,?)")
        .bind(nid, name, b.year || null, JSON.stringify(cfg), Date.now()).run();
      await this.audit(actor, 'tournament.create', 'edition', nid, null, { name, year: b.year || null }, b.reason);
      return Response.json({ ok: true, id: nid });
    }
    if (sub === 'tournament/make-current' && request.method === 'POST') {
      /* the platform default tournament: what live.html and unlinked scorer sessions show */
      const t = await this.env.DB.prepare("SELECT id,name,status FROM editions WHERE id=?").bind(b.id).first();
      if (!t) return new Response('no such tournament', { status: 404 });
      if (t.status !== 'active') return new Response('only an active tournament can be the platform default', { status: 400 });
      await this.env.DB.prepare("INSERT INTO platform_settings (key,body,updated_at) VALUES ('current_tournament',?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body, updated_at=excluded.updated_at")
        .bind(t.id, Date.now()).run();
      await this.audit(actor, 'tournament.make-current', 'edition', t.id, null, { name: t.name }, b.reason);
      return Response.json({ ok: true });
    }
    if (sub === 'edition/new' && request.method === 'POST') {
      /* One active edition at a time. The current edition is ARCHIVED (kept forever,
         read-only, still visible in Archives) - never deleted. Teams, players, fixtures
         and matches belong to their edition and are NOT carried over; scoring config is.
         Blocked while any fixture is marked live or any scorer holds a match lock, so a
         switch can never strand an in-progress match. */
      if (!String(b.name || '').trim()) return new Response('name required', { status: 400 });
      if (String(b.name).length > 80) return new Response('name too long (max 80 characters)', { status: 400 });
      if (!String(b.reason || '').trim()) return new Response('audit reason required', { status: 400 });
      const liveFx = (await this.env.DB.prepare("SELECT count(*) n FROM fixtures WHERE edition_id=? AND status='live' AND deleted=0").bind(ed.id).first()).n;
      if (liveFx) return Response.json({ ok: false, error: liveFx + ' fixture(s) are marked live in the current edition - finish them or set them back to upcoming before starting a new edition.' }, { status: 409 });
      const lockList = [];
      (await this.state.storage.list({ prefix: 'meta:' })).forEach((m, k) => lockList.push(k.slice(5)));
      if (lockList.length) return Response.json({ ok: false, error: 'Scoring is in progress for ' + lockList.length + ' match(es) (' + lockList.slice(0, 3).join(', ') + (lockList.length > 3 ? ', ...' : '') + ') - release those locks first.' }, { status: 409 });
      await this.env.DB.prepare("UPDATE editions SET status='archived' WHERE id=?").bind(ed.id).run();
      const nid = 'ed-' + Date.now().toString(36) + rand(4);
      await this.env.DB.prepare("INSERT INTO editions (id,name,year,status,config,created_at) VALUES (?,?,?,?,?,?)")
        .bind(nid, String(b.name).trim(), b.year || null, 'active', JSON.stringify(Object.fromEntries(Object.entries(this.cfgOf(ed)).filter(([k])=>k!=='withdrawnTeams'))), Date.now()).run();
      await this.audit(actor, 'edition.new', 'edition', nid, { archived: ed.id, archived_name: ed.name }, { name: b.name, year: b.year || null }, b.reason);
      return Response.json({ ok: true, id: nid });
    }

    if(sub==='withdrawals'&&request.method==='GET'){return Response.json({withdrawn:this.cfgOf(ed).withdrawnTeams||[],policy:'Played results stand. Upcoming fixtures are postponed with no points or winner awarded. Reinstatement does not automatically reschedule fixtures.'});}
    if((sub==='teams/withdraw-preview'||sub==='teams/withdraw')&&request.method==='POST'){
      if(!['withdraw','reinstate'].includes(b.action)||typeof b.team_id!=='string')return new Response('Choose a team and withdraw/reinstate action',{status:400});
      const rev=await this.bracketSourceRev();const team=await this.env.DB.prepare('SELECT id,name FROM teams WHERE id=? AND edition_id=?').bind(b.team_id,ed.id).first();if(!team)return new Response('Team not in this tournament',{status:404});
      const cfg=this.cfgOf(ed),current=Array.isArray(cfg.withdrawnTeams)?cfg.withdrawnTeams:[],already=current.includes(team.id);
      if((b.action==='withdraw')===already)return new Response(already?'Team already withdrawn':'Team is not withdrawn',{status:409});
      const fixtures=(await this.env.DB.prepare('SELECT id,label,status FROM fixtures WHERE edition_id=? AND deleted=0 AND (team_a=? OR team_b=?) ORDER BY id').bind(ed.id,team.id,team.id).all()).results||[];
      if(fixtures.some(f=>f.status==='live'))return new Response('A fixture is live. Finish or postpone it explicitly before withdrawal.',{status:409});
      const held=await this.state.storage.list({prefix:'meta:'});for(const [key,m]of held){if(m&&m.fixtureId&&fixtures.some(f=>f.id===m.fixtureId))return new Response('Release active scorer leases before changing team status',{status:409});}
      const affected=b.action==='withdraw'?fixtures.filter(f=>f.status==='upcoming'):[];
      const plan={team,action:b.action,fixtures:affected,played_results:'unchanged',policy:'Played results stand; upcoming fixtures postponed, no points or advancement awarded. Reinstatement does not reschedule.'};
      const confirm=await this.sha256hex(JSON.stringify([ed.id,rev,cfg,plan]));if(await this.bracketSourceRev()!==rev)return new Response('Sources changed; preview again',{status:409});
      if(sub==='teams/withdraw-preview')return Response.json({ok:true,plan,confirm});
      if(b.confirm!==confirm||typeof b.reason!=='string'||b.reason.trim().length<5)return new Response('Fresh preview confirmation and reason (5 characters) required',{status:409});
      cfg.withdrawnTeams=b.action==='withdraw'?[...current,team.id]:current.filter(id=>id!==team.id);
      const stmts=[this.env.DB.prepare('INSERT INTO fixture_plan_commits(token,expected_rev,edition_id,sport,created_at) VALUES(?,?,?,?,?)').bind(confirm,rev,ed.id,'withdrawal',Date.now()),this.env.DB.prepare('UPDATE editions SET config=? WHERE id=?').bind(JSON.stringify(cfg),ed.id)];
      for(const f of affected)stmts.push(this.env.DB.prepare("UPDATE fixtures SET status='postponed' WHERE id=? AND edition_id=? AND status='upcoming'").bind(f.id,ed.id));
      stmts.push(this.env.DB.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,old_val,new_val,reason,at) VALUES(?,?,?,?,?,?,?,?)').bind(actor,'team.'+b.action,'team',team.id,JSON.stringify({withdrawn:already}),JSON.stringify(plan),b.reason.trim(),Date.now()));
      try{await this.env.DB.batch(stmts)}catch(e){return new Response('Sources changed or already applied; preview again',{status:409});}
      return Response.json({ok:true,...plan});
    }
    if (sub === 'teams' && request.method === 'POST') {
      const list = Array.isArray(b.teams) ? b.teams : [b];
      const stmts = [];
      for (const t of list) {
        if (!t.name) continue;
        const id = t.id || ('t-' + Date.now().toString(36) + rand(3));
        if (t.id && await this.foreignRow('teams', id, ed.id)) return new Response('team id ' + id + ' belongs to another edition', { status: 409 });
        stmts.push(this.env.DB.prepare("INSERT INTO teams (id,edition_id,name,short_name,logo,pool,sport,created_at) VALUES (?,?,?,?,?,?,?,?) " +
          "ON CONFLICT(id) DO UPDATE SET name=excluded.name, short_name=excluded.short_name, logo=excluded.logo, pool=excluded.pool, sport=COALESCE(excluded.sport, teams.sport)")
          .bind(id, ed.id, String(t.name), t.short_name || t.name, t.logo || null, t.pool || null, t.sport ? String(t.sport).toLowerCase() : null, Date.now()));
      }
      if (stmts.length) await this.env.DB.batch(stmts);
      await this.audit(actor, 'teams.upsert', 'team', null, null, list, b.reason);
      return Response.json({ ok: true, count: stmts.length });
    }
    if (sub === 'teams/delete' && request.method === 'POST') {
      const old = await this.env.DB.prepare("SELECT * FROM teams WHERE id=? AND edition_id=?").bind(b.id, ed.id).first();
      if (!old) return new Response('no such team', { status: 404 });
      await this.env.DB.batch([
        this.env.DB.prepare("DELETE FROM roster_eligibility WHERE team_id=? AND edition_id=?").bind(b.id, ed.id),
        this.env.DB.prepare("DELETE FROM squad_members WHERE team_id=? AND edition_id=?").bind(b.id, ed.id),
        this.env.DB.prepare("DELETE FROM teams WHERE id=? AND edition_id=?").bind(b.id, ed.id)
      ]);
      await this.audit(actor, 'teams.delete', 'team', b.id, old, null, b.reason);
      return Response.json({ ok: true });
    }

    if(sub==='mvp' && request.method==='GET') {
      const mid=url.searchParams.get('match_id');
      if(mid){const m=await this.env.DB.prepare("SELECT * FROM matches WHERE id=? AND edition_id=? AND deleted=0 AND sport='cricket'").bind(mid,ed.id).first();if(!m)return new Response('no cricket match',{status:404});let st;try{st=JSON.parse(m.state_json)}catch{};return Response.json({match_id:mid,...cricketMvp(st)});}
      return Response.json(await this.mvpTournament(ed));
    }
    if(sub==='mvp/publish' && request.method==='POST') {
      if(!String(b.reason||'').trim())return new Response('audit reason required',{status:400});
      const m=await this.env.DB.prepare("SELECT * FROM matches WHERE id=? AND edition_id=? AND deleted=0 AND sport='cricket'").bind(b.match_id,ed.id).first();
      if(!m)return new Response('no cricket match',{status:404});let st;try{st=JSON.parse(m.state_json)}catch{};
      if(!st||st.status!=='completed')return new Response('completed cricket match required',{status:409});
      const ranked=cricketMvp(st),chosen=ranked.rows.find(p=>p.teamIndex===b.team_index&&p.name===b.name);
      if(!chosen)return new Response('select a recorded participant',{status:400});
      if(st.teams.reduce((n,t)=>n+(t.players||[]).filter(x=>String(x).toLowerCase()===chosen.name.toLowerCase()).length,0)!==1)return new Response('Award display name is ambiguous across the two teams; resolve roster identity before publishing',{status:409});
      const top=ranked.leaders.some(p=>p.teamIndex===chosen.teamIndex&&p.name===chosen.name);
      if((!top || ranked.warnings.length)&&b.override!==true)return Response.json({error:'Formula differs or recorded detail is incomplete; explicit override and audit reason required'},{status:409});
      await this.env.DB.prepare('UPDATE matches SET potm=? WHERE id=? AND edition_id=?').bind(chosen.name,m.id,ed.id).run();
      await this.audit(actor,'award.potm.publish','match',m.id,{potm:m.potm},{name:chosen.name,team:chosen.team,points:chosen.points,formula:MVP_RULES.version,override:b.override===true,warnings:ranked.warnings},b.reason);
      return Response.json({ok:true,potm:chosen.name,points:chosen.points});
    }
    if (sub === 'eligibility' && request.method === 'GET') {
      const q = await this.env.DB.prepare('SELECT p.id,p.name,p.reg_no,s.team_id,s.created_at,e.decision,e.checked_reg,e.checked_name,e.roster_created_at,e.actor,e.reason,e.checked_at FROM squad_members s JOIN players p ON p.id=s.player_id AND p.edition_id=s.edition_id LEFT JOIN roster_eligibility e ON e.edition_id=s.edition_id AND e.team_id=s.team_id AND e.player_id=s.player_id WHERE s.edition_id=? AND s.team_id=?').bind(ed.id,url.searchParams.get('team_id')).all();
      return Response.json({players:q.results||[]});
    }
    if (sub === 'eligibility' && request.method === 'POST') {
      if (!b.team_id || !b.player_id || !['verified','override','revoke'].includes(b.decision) || typeof b.reason!=='string' || b.reason.trim().length<5) return new Response('team, player, decision and reason (at least 5 characters) required',{status:400});
      const p=await this.env.DB.prepare('SELECT p.id,p.name,p.reg_no,s.created_at FROM players p JOIN squad_members s ON s.player_id=p.id AND s.edition_id=p.edition_id JOIN teams t ON t.id=s.team_id AND t.edition_id=s.edition_id WHERE p.edition_id=? AND p.id=? AND s.team_id=?').bind(ed.id,b.player_id,b.team_id).first();
      if(!p)return new Response('player is not in this tournament team roster',{status:404});
      if(b.decision!=='revoke' && (!String(p.reg_no||'').trim() || b.confirm!==true))return new Response('registration number and organizer confirmation required',{status:400});
      const old=await this.env.DB.prepare('SELECT * FROM roster_eligibility WHERE edition_id=? AND team_id=? AND player_id=?').bind(ed.id,b.team_id,b.player_id).first();
      if(b.decision==='revoke')await this.env.DB.prepare('DELETE FROM roster_eligibility WHERE edition_id=? AND team_id=? AND player_id=?').bind(ed.id,b.team_id,b.player_id).run();
      else await this.env.DB.prepare('INSERT OR REPLACE INTO roster_eligibility(edition_id,team_id,player_id,decision,checked_reg,checked_name,roster_created_at,actor,reason,checked_at) VALUES(?,?,?,?,?,?,?,?,?,?)').bind(ed.id,b.team_id,b.player_id,b.decision,String(p.reg_no).trim(),p.name,p.created_at,actor,b.reason.trim(),Date.now()).run();
      await this.audit(actor,'eligibility.'+b.decision,'player',b.player_id,old,{team_id:b.team_id},b.reason.trim());
      return Response.json({ok:true});
    }
    if (sub === 'players' && request.method === 'POST') {
      const list = Array.isArray(b.players) ? b.players : [b];
      for (const p of list) {
        if (p && p.photo != null && !photoValueOk(p.photo)) return new Response('photo must be an https image URL or a small image file (png/jpeg/webp, max 256 KB)', { status: 400 });
      }
      const stmts = [];
      for (const p of list) {
        if (!p.name) continue;
        const id = p.id || ('p-' + Date.now().toString(36) + rand(4));
        if (p.id && await this.foreignRow('players', id, ed.id)) return new Response('player id ' + id + ' belongs to another edition', { status: 409 });
        stmts.push(this.env.DB.prepare("INSERT INTO players (id,edition_id,reg_no,name,branch,role,photo,created_at) VALUES (?,?,?,?,?,?,?,?) " +
          "ON CONFLICT(id) DO UPDATE SET reg_no=COALESCE(excluded.reg_no, players.reg_no), name=excluded.name, branch=COALESCE(excluded.branch, players.branch), role=COALESCE(excluded.role, players.role), photo=CASE WHEN excluded.photo IS NULL THEN players.photo WHEN excluded.photo='' THEN NULL ELSE excluded.photo END")
          .bind(id, ed.id, p.reg_no ? String(p.reg_no) : null, String(p.name), p.branch || null, p.role || null, p.photo || null, Date.now()));
      }
      try { if (stmts.length) await this.env.DB.batch(stmts); }
      catch (e) { return new Response('rejected: duplicate registration number in this edition', { status: 409 }); }
      await this.audit(actor, 'players.upsert', 'player', null, null, { count: stmts.length }, b.reason);
      return Response.json({ ok: true, count: stmts.length });
    }
    /* Tournament setup import: teams + players (+ squad memberships) from a filled
       spreadsheet, one sport per row. dry_run returns the plan without writing -
       the admin UI previews it before anything is created. Identity rules match the
       rest of the platform: reg_no conflict with a different name is a hard error
       (never a silent merge); name-only matching reuses an existing same-name player. */
    if (sub === 'import' && request.method === 'POST') {
      /* Tournament setup import for the ACTIVE edition only - every query below is
         bound to ed.id, so nothing can merge across editions. Identity rules mirror
         unified profiles: reg_no conflict with a different name is a hard error;
         name-only rows NEVER merge with an existing same-name player - they create a
         distinct player and surface a notice; a reg repeated across rows with the same
         name is one person playing multiple sports (legitimate); with different names
         it is an error. The write is a single D1 batch (one transaction): either the
         whole import lands or nothing does, and re-importing the same sheet is
         idempotent (teams/players/memberships resolve to the same rows). */
      const SPORTS_OK = ['cricket', 'badminton', 'carrom', 'chess', 'volleyball', 'tabletennis', 'basketball', 'kabaddi', 'khokho'];
      if (!String(b.reason || '').trim()) return new Response('audit reason required', { status: 400 });
      const rows = Array.isArray(b.rows) ? b.rows.slice(0, 1000) : [];
      if (!rows.length) return Response.json({ error: 'no rows to import' }, { status: 400 });
      const errors = [];
      const notices = [];
      const regNames = {};
      const norm = rows.map((r, i) => {
        const ln = i + 2; /* sheet row: header is row 1 */
        const sport = String(r.sport || '').trim().toLowerCase();
        const team = String(r.team || '').trim();
        const pool = String(r.pool || '').trim() || null;
        const player = String(r.player || '').trim();
        const reg = String(r.reg_no || '').trim();
        const role = String(r.role || '').trim() || null;
        if (SPORTS_OK.indexOf(sport) === -1) errors.push({ row: ln, error: 'unknown sport "' + (r.sport == null ? '' : r.sport) + '"' });
        if (!team) errors.push({ row: ln, error: 'team name required' });
        if (team.length > 60 || player.length > 60) errors.push({ row: ln, error: 'name too long (max 60 characters)' });
        if (!player) errors.push({ row: ln, error: 'player name required' });
        if (reg) {
          if (!/^[A-Za-z0-9-]{3,20}$/.test(reg)) errors.push({ row: ln, error: 'registration number looks invalid' });
          const k = reg.toLowerCase();
          if (regNames[k] && regNames[k] !== player.toLowerCase()) errors.push({ row: ln, error: 'registration number ' + reg + ' is used for two different names in the file' });
          regNames[k] = player.toLowerCase();
        }
        return { ln, sport, team, pool, player, reg, role, player_id: String(r.player_id || '').trim(), new_person: /^(yes|true|1)$/i.test(String(r.new_person || '').trim()) };
      });
      /* reg_no already used by a different-named player in this edition: conflict, never merge */
      for (const rg of Object.keys(regNames)) {
        const ex = await this.env.DB.prepare("SELECT id,name FROM players WHERE edition_id=? AND reg_no=?").bind(ed.id, rg).first();
        if (ex && ex.name.trim().toLowerCase() !== regNames[rg]) {
          norm.filter(r => r.reg.toLowerCase() === rg).forEach(r => errors.push({ row: r.ln, error: 'registration number ' + rg + ' already belongs to ' + ex.name + ' - fix the sheet or resolve the duplicate first' }));
        }
      }
      if (errors.length) return Response.json({ ok: false, errors });
      /* teams: exact sport match wins; a single unambiguous legacy (NULL-sport) team is
         offered as an explicit confirmation (unique name alone does not prove the sport);
         otherwise a new sport-specific team is created so a same-named team in another
         sport never absorbs it */
      const teamKey = r => r.sport + '|' + r.team.toLowerCase();
      const teamMap = {};
      const confirmations = [];
      for (const r of norm) {
        const k = teamKey(r);
        if (!teamMap[k]) {
          const cand = (await this.env.DB.prepare("SELECT id,name,sport FROM teams WHERE edition_id=? AND lower(name)=?").bind(ed.id, r.team.toLowerCase()).all()).results || [];
          const exact = cand.filter(t => t.sport === r.sport);
          const legacy = cand.filter(t => !t.sport);
          let entry;
          if (exact.length) entry = { existing: exact[0], backfill: false };
          else if (cand.length === 1 && legacy.length === 1) {
            entry = { existing: legacy[0], backfill: 'needs-confirm' };
            confirmations.push({ kind: 'team-sport', team_id: legacy[0].id, name: legacy[0].name, sport: r.sport });
          } else if (cand.length) {
            entry = { existing: null };
            notices.push('A different team named "' + r.team + '" already exists - a separate ' + r.sport + ' team will be created.');
          } else entry = { existing: null };
          entry.sport = r.sport; entry.name = r.team; entry.pool = r.pool;
          teamMap[k] = entry;
        } else if (r.pool && !teamMap[k].pool) teamMap[k].pool = r.pool;
      }
      /* players: Player ID (the app's own id from the Players tab) or reg_no identify a
         person. A name-only row NEVER merges with an existing player: if any same-name
         player exists in this edition - same team or not, because two people can share a
         name on one squad - the row is HELD until the sheet disambiguates (add the Player
         ID, a reg number, or a distinct name). With no same-name player anywhere, the row
         safely creates a new person; a re-import then finds that name and holds, which is
         what keeps re-imports from duplicating people. */
      const playerMap = {};
      const held = [];
      /* within one file, repeated no-reg no-Player-ID rows for the same name cannot be
         told apart: hold them all until the sheet says which are the same person */
      const anonCount = {};
      norm.forEach(r => { if (!r.reg && !String(r.player_id || '').trim() && !r.new_person) { const k = r.player.toLowerCase(); anonCount[k] = (anonCount[k] || 0) + 1; } });
      const RESOLVE_HINT = 'If this row is that person, put their Player ID (shown on the Players tab) in the Player ID column, or their registration number in Reg No. If this is genuinely a different person who happens to share the name, put yes in the New Person column to create a separate record - keep their real name.';
      for (const r of norm) {
        const pidCol = String(r.player_id || '').trim();
        const pk = r.reg ? 'reg:' + r.reg.toLowerCase() : (pidCol ? 'pid:' + pidCol : (r.new_person ? 'new:' + r.ln : 'new:' + r.player.toLowerCase() + '|' + teamKey(r)));
        if (playerMap[pk]) continue;
        let p = null;
        if (pidCol) {
          p = await this.env.DB.prepare("SELECT id,name FROM players WHERE edition_id=? AND id=?").bind(ed.id, pidCol).first();
          if (!p) { held.push({ row: r.ln, error: 'Player ID ' + pidCol + ' does not exist in this tournament' }); continue; }
          if (p.name.trim().toLowerCase() !== r.player.toLowerCase()) { held.push({ row: r.ln, error: 'Player ID ' + pidCol + ' belongs to ' + p.name + ', not "' + r.player + '" - check the sheet' }); continue; }
        } else if (r.reg) {
          p = await this.env.DB.prepare("SELECT id,name FROM players WHERE edition_id=? AND reg_no=?").bind(ed.id, r.reg).first();
        } else if (r.new_person) {
          /* explicit: create a separate person even if the name already exists */
        } else {
          if (anonCount[r.player.toLowerCase()] > 1) {
            held.push({ row: r.ln, error: '"' + r.player + '" appears ' + anonCount[r.player.toLowerCase()] + ' times in this file with no Reg No or Player ID - I cannot tell whether these rows are the same person. ' + RESOLVE_HINT });
            continue;
          }
          const sameName = await this.env.DB.prepare("SELECT count(*) c FROM players WHERE edition_id=? AND lower(name)=?").bind(ed.id, r.player.toLowerCase()).first();
          if (sameName && sameName.c) {
            held.push({ row: r.ln, error: 'a player named "' + r.player + '" already exists in this tournament. ' + RESOLVE_HINT });
            continue;
          }
        }
        playerMap[pk] = { existing: p, row: r };
      }
      if (held.length) return Response.json({ ok: false, errors: held });
      const plan = {
        teams_created: Object.keys(teamMap).filter(k => !teamMap[k].existing).length,
        teams_reused: Object.keys(teamMap).filter(k => teamMap[k].existing && teamMap[k].backfill !== 'needs-confirm').length,
        teams_needing_confirm: Object.keys(teamMap).filter(k => teamMap[k].backfill === 'needs-confirm').length,
        players_created: Object.keys(playerMap).filter(k => !playerMap[k].existing).length,
        players_reused: Object.keys(playerMap).filter(k => playerMap[k].existing).length,
        rows: norm.length, notices, confirmations
      };
      if (b.dry_run) return Response.json({ ok: true, dry_run: true, plan });
      /* re-check reg conflicts at commit time: nothing may have changed since the preview */
      for (const rg of Object.keys(regNames)) {
        const ex2 = await this.env.DB.prepare("SELECT id,name FROM players WHERE edition_id=? AND reg_no=?").bind(ed.id, rg).first();
        if (ex2 && ex2.name.trim().toLowerCase() !== regNames[rg]) return Response.json({ ok: false, errors: [{ row: 0, error: 'registration number ' + rg + ' was taken by ' + ex2.name + ' after the preview - re-check the sheet' }] });
      }
      const confirmedTeamSports = new Set(Array.isArray(b.confirm_team_sports) ? b.confirm_team_sports.map(String) : []);
      const stmts = [];
      const now = Date.now();
      const teamIds = {};
      for (const k of Object.keys(teamMap)) {
        const t = teamMap[k];
        if (t.existing && t.backfill !== 'needs-confirm') {
          teamIds[k] = t.existing.id;
          if (t.pool) stmts.push(this.env.DB.prepare("UPDATE teams SET pool=? WHERE id=? AND edition_id=?").bind(t.pool, t.existing.id, ed.id));
        } else if (t.existing && t.backfill === 'needs-confirm' && confirmedTeamSports.has(String(t.existing.id))) {
          /* organizer explicitly confirmed this legacy team is this sport */
          teamIds[k] = t.existing.id;
          stmts.push(this.env.DB.prepare("UPDATE teams SET sport=? WHERE id=? AND edition_id=?").bind(t.sport, t.existing.id, ed.id));
          if (t.pool) stmts.push(this.env.DB.prepare("UPDATE teams SET pool=? WHERE id=? AND edition_id=?").bind(t.pool, t.existing.id, ed.id));
        } else {
          /* includes needs-confirm teams the organizer did NOT confirm: a separate
             sport-specific team is created, the legacy team is left untouched */
          const id = 't-' + now.toString(36) + rand(3) + Object.keys(teamIds).length.toString(36);
          teamIds[k] = id;
          stmts.push(this.env.DB.prepare("INSERT INTO teams (id,edition_id,name,short_name,logo,pool,sport,created_at) VALUES (?,?,?,?,NULL,?,?,?)")
            .bind(id, ed.id, t.name, t.name, t.pool, t.sport, now));
        }
      }
      const playerIds = {};
      for (const k of Object.keys(playerMap)) {
        const pm = playerMap[k];
        if (pm.existing) playerIds[k] = pm.existing.id;
        else {
          const id = 'p-' + now.toString(36) + rand(4) + Object.keys(playerIds).length.toString(36);
          playerIds[k] = id;
          stmts.push(this.env.DB.prepare("INSERT INTO players (id,edition_id,reg_no,name,branch,role,photo,created_at) VALUES (?,?,?,?,NULL,?,NULL,?)")
            .bind(id, ed.id, pm.row.reg || null, pm.row.player, pm.row.role, now));
        }
      }
      let memberships = 0;
      for (const r of norm) {
        const tid = teamIds[teamKey(r)];
        const pidCol2 = String(r.player_id || '').trim();
        const pid = playerIds[r.reg ? 'reg:' + r.reg.toLowerCase() : (pidCol2 ? 'pid:' + pidCol2 : (r.new_person ? 'new:' + r.ln : 'new:' + r.player.toLowerCase() + '|' + teamKey(r)))];
        if (!tid || !pid) return new Response('import mapping error', { status: 500 });
        const ex = await this.env.DB.prepare("SELECT 1 x FROM squad_members WHERE edition_id=? AND team_id=? AND player_id=?").bind(ed.id, tid, pid).first();
        if (!ex) {
          memberships++;
          stmts.push(this.env.DB.prepare("INSERT INTO squad_members (edition_id,team_id,player_id,jersey,is_captain,is_vice,status,created_at) VALUES (?,?,?,NULL,0,0,'approved',?)").bind(ed.id, tid, pid, now));
        }
      }
      if (stmts.length) await this.env.DB.batch(stmts);
      plan.memberships_added = memberships;
      plan.teams_created = Object.keys(teamMap).filter(k => !teamMap[k].existing || (teamMap[k].backfill === 'needs-confirm' && !confirmedTeamSports.has(String(teamMap[k].existing.id)))).length;
      plan.teams_backfilled = Object.keys(teamMap).filter(k => teamMap[k].backfill === 'needs-confirm' && confirmedTeamSports.has(String(teamMap[k].existing.id))).length;
      plan.teams_reused = Object.keys(teamMap).filter(k => teamMap[k].existing && teamMap[k].backfill !== 'needs-confirm').length;
      await this.audit(actor, 'import.teams-players', 'edition', ed.id, null, plan, b.reason);
      return Response.json({ ok: true, plan });
    }

    if (sub === 'players/delete' && request.method === 'POST') {
      const old = await this.env.DB.prepare("SELECT * FROM players WHERE id=? AND edition_id=?").bind(b.id, ed.id).first();
      if (!old) return new Response('no such player', { status: 404 });
      await this.env.DB.batch([
        this.env.DB.prepare("DELETE FROM roster_eligibility WHERE player_id=? AND edition_id=?").bind(b.id, ed.id),
        this.env.DB.prepare("DELETE FROM squad_members WHERE player_id=? AND edition_id=?").bind(b.id, ed.id),
        this.env.DB.prepare("DELETE FROM players WHERE id=? AND edition_id=?").bind(b.id, ed.id)
      ]);
      await this.audit(actor, 'players.delete', 'player', b.id, old, null, b.reason);
      return Response.json({ ok: true });
    }

    if (sub === 'squad' && request.method === 'POST') {
      /* item 108: squad locking - while any member of this team's squad is locked,
         adds and removals are refused. Lock/unlock goes through squad/status,
         which is audited and requires a reason like every other admin change. */
      const lockedN = await this.env.DB.prepare("SELECT COUNT(*) AS n FROM squad_members WHERE edition_id=? AND team_id=? AND status='locked'").bind(ed.id, b.team_id).first();
      if (lockedN && lockedN.n > 0) return Response.json({ error: 'squad is locked - unlock it first (recorded in history)', conflict: 'squad-locked' }, { status: 409 });
      if (!b.team_id) return new Response('team_id required', { status: 400 });
      const stmts = [];
      for (const a of (b.add || [])) {
        let pid = a.player_id || null;
        if (!pid && a.reg_no) {
          const row = await this.env.DB.prepare("SELECT id FROM players WHERE edition_id=? AND reg_no=?").bind(ed.id, String(a.reg_no)).first();
          pid = row ? row.id : null;
        }
        if (!pid && a.name) {
          const row = await this.env.DB.prepare("SELECT id FROM players WHERE edition_id=? AND lower(name)=lower(?)").bind(ed.id, String(a.name)).first();
          if (row) pid = row.id;
          else {
            pid = 'p-' + Date.now().toString(36) + rand(4);
            stmts.push(this.env.DB.prepare("INSERT INTO players (id,edition_id,reg_no,name,branch,role,photo,created_at) VALUES (?,?,?,?,?,?,?,?)")
              .bind(pid, ed.id, a.reg_no ? String(a.reg_no) : null, String(a.name), a.branch || null, a.role || null, null, Date.now()));
          }
        }
        if (!pid) continue;
        /* item 108: transfer restriction, SPORT-AWARE - teams may be per-sport
           (roster import creates separate sport teams; teams.sport NULL means a
           shared all-sports team). A player already approved/locked in another
           team OF THE SAME SPORT must be removed there first. Playing for a
           different team in a DIFFERENT sport is legitimate multi-sport
           participation and is never blocked. */
        const thisTeam = await this.env.DB.prepare("SELECT sport FROM teams WHERE id=? AND edition_id=?").bind(b.team_id, ed.id).first();
        const thisSport = (thisTeam && thisTeam.sport) || '';
        const memberships = await this.env.DB.prepare(
          "SELECT t.name, t.sport FROM squad_members s JOIN teams t ON t.id=s.team_id WHERE s.edition_id=? AND s.player_id=? AND s.team_id<>? AND s.status IN ('approved','locked')"
        ).bind(ed.id, pid, b.team_id).all();
        /* Ambiguity handling (documented in audit-153 item 108): a cross-team add is
           allowed ONLY when both teams have a known, different sport. If either side's
           sport is NULL (legacy/shared all-sports squad), the overlap is unknown and the
           add is refused - unknown is never silently treated as permission. The organizer
           removes the player from the other squad first (audited) if the move is intended. */
        const clash = (memberships.results || []).find(function (m) {
          const other = m.sport || '';
          return !(thisSport !== '' && other !== '' && thisSport !== other);
        });
        if (clash) return Response.json({ error: 'player already in squad: ' + clash.name, conflict: 'squad-transfer' }, { status: 409 });
        stmts.push(this.env.DB.prepare("INSERT INTO squad_members (edition_id,team_id,player_id,jersey,is_captain,is_vice,status,created_at) VALUES (?,?,?,?,?,?,?,?) " +
          "ON CONFLICT(edition_id,team_id,player_id) DO UPDATE SET jersey=excluded.jersey, is_captain=excluded.is_captain, is_vice=excluded.is_vice, status=excluded.status")
          .bind(ed.id, b.team_id, pid, a.jersey || null, a.is_captain ? 1 : 0, a.is_vice ? 1 : 0, a.status || 'approved', Date.now()));
      }
      for (const pid of (b.remove || [])) {
        stmts.push(this.env.DB.prepare("DELETE FROM roster_eligibility WHERE edition_id=? AND team_id=? AND player_id=?").bind(ed.id,b.team_id,pid));
        stmts.push(this.env.DB.prepare("DELETE FROM squad_members WHERE edition_id=? AND team_id=? AND player_id=?").bind(ed.id, b.team_id, pid));
      }
      if (stmts.length) await this.env.DB.batch(stmts);
      await this.audit(actor, 'squad.update', 'team', b.team_id, null, { add: (b.add || []).length, remove: (b.remove || []).length }, b.reason);
      return Response.json({ ok: true });
    }
    if (sub === 'squad/status' && request.method === 'POST') {
      if (!b.team_id || !b.status) return new Response('team_id and status required', { status: 400 });
      if (['pending', 'approved', 'locked'].indexOf(b.status) === -1) return new Response('bad status', { status: 400 });
      if (b.player_id) {
        await this.env.DB.prepare("UPDATE squad_members SET status=? WHERE edition_id=? AND team_id=? AND player_id=?").bind(b.status, ed.id, b.team_id, b.player_id).run();
      } else {
        await this.env.DB.prepare("UPDATE squad_members SET status=? WHERE edition_id=? AND team_id=?").bind(b.status, ed.id, b.team_id).run();
      }
      await this.audit(actor, 'squad.status', 'team', b.team_id, null, { status: b.status, player: b.player_id || 'all' }, b.reason);
      return Response.json({ ok: true });
    }

    if (sub === 'points/adjust' && request.method === 'POST') {
      const teamId = String(b.team_id || '');
      const delta = parseInt(b.delta, 10);
      const reason = String(b.reason || '').trim();
      if (!reason) return new Response('a recorded reason is required', { status: 400 });
      if (!teamId) return new Response('team required', { status: 400 });
      if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 100) return new Response('delta must be a non-zero whole number', { status: 400 });
      const team = await this.env.DB.prepare("SELECT id,name FROM teams WHERE id=? AND edition_id=?").bind(teamId, ed.id).first();
      if (!team) return new Response('no such team in this edition', { status: 404 });
      await this.env.DB.prepare("INSERT INTO points_adjustments (edition_id,team_id,delta,reason,actor,at) VALUES (?,?,?,?,?,?)")
        .bind(ed.id, teamId, delta, reason, actor, Date.now()).run();
      await this.audit(actor, 'points.adjust', 'team', teamId, null, { team: team.name, delta }, reason);
      return Response.json({ ok: true, team: team.name, delta });
    }
    if (sub === 'points/adjustments' && request.method === 'GET') {
      const rows = await this.env.DB.prepare("SELECT a.*, t.name team FROM points_adjustments a LEFT JOIN teams t ON t.id=a.team_id WHERE a.edition_id=? ORDER BY a.at DESC").bind(ed.id).all();
      return Response.json({ adjustments: rows.results || [] });
    }

    /* items 86/87: configurable bracket slots + qualification mapping.
       This batch is organizer configuration + READ-ONLY preview: nothing here
       mutates fixtures, and resolution is never guessed - unresolved slots
       stay TBD and unscorable. Points rules keep current behavior; the
       tie-break ORDER for qualification must be configured per sport (87) -
       without it pool_rank slots resolve nothing. */
    if(sub==='fixtures/plan' && request.method==='POST'){
      const startRev=await this.bracketSourceRev();
      if(b.pool!=null&&(typeof b.pool!=='string'||b.pool.length>60))return new Response('Pool must be at most 60 characters',{status:400});
      if(!['cricket','badminton','volleyball','tabletennis','basketball','kabaddi','khokho'].includes(b.sport))return new Response('supported sport required',{status:400});
      const teams=(await this.env.DB.prepare('SELECT id,name,sport,pool FROM teams WHERE edition_id=? ORDER BY lower(name),id').bind(ed.id).all()).results||[];
      const withdrawn=this.cfgOf(ed).withdrawnTeams||[];
      const eligible=teams.filter(t=>!withdrawn.includes(t.id)).filter(t=>t.sport===b.sport||(!t.sport&&b.sport==='cricket')).filter(t=>!b.pool||t.pool===b.pool);
      const teamIds=Array.isArray(b.teamIds)?b.teamIds:eligible.map(t=>t.id);
      if(teamIds.some(id=>!eligible.some(t=>t.id===id)))return new Response('team absent or belongs to a different sport, pool or tournament',{status:400});
      const pools={};
      if(b.format!=='knockout'&&b.format!=='swiss'&&b.format!=='double_elimination')for(const id of teamIds){const t=eligible.find(t=>t.id===id);if(t.pool)(pools[t.pool]||(pools[t.pool]=[])).push(id);}
      if(Object.keys(pools).length&&Object.values(pools).flat().length!==teamIds.length)return new Response('Some teams have no pool; assign every team a pool or clear all pools first',{status:400});
      let swissHistory=[];
      if(b.format==='swiss'){
        if(b.pool)return new Response('Swiss uses one field, not a pool filter',{status:400});
        const prior=(await this.env.DB.prepare("SELECT id,label,team_a,team_b,status FROM fixtures WHERE edition_id=? AND sport=? AND pool=? AND deleted=0 ORDER BY label").bind(ed.id,b.sport,'SWISS:'+String(b.prefix||'').trim()).all()).results||[];
        for(const f of prior){const suffix=String(f.label||'').slice(String(b.prefix||'').trim().length);const m=suffix.match(/^ Swiss R(\d+)of(\d+) P\d+$/);if(m&&Number(m[2])!==(b.swissRounds==null?Math.ceil(Math.log2(teamIds.length)):Number(b.swissRounds)))return new Response('Keep the original Swiss total-round limit',{status:409});if(!m||f.status!=='completed')return new Response('Finish every existing Swiss fixture before the next round',{status:409});
          const results=(await this.env.DB.prepare('SELECT winner,result FROM matches WHERE fixture_id=? AND edition_id=? AND approved=1 AND deleted=0 ORDER BY created_at DESC LIMIT 2').bind(f.id,ed.id).all()).results||[];
          if(results.length!==1)return new Response('Each prior Swiss fixture needs exactly one approved result',{status:409});
          const result=results[0],a=teams.find(t=>t.id===f.team_a),c=teams.find(t=>t.id===f.team_b);if(!a||!c||a.name===c.name)return new Response('Swiss team identity is missing or ambiguous',{status:409});
          let outcome=result.winner===a.name?'a':result.winner===c.name?'b':null;if(!outcome&&/^(tie|draw|match tied|match drawn)$/i.test(String(result.result||'').trim()))outcome='draw';if(!outcome)return new Response('Prior Swiss result has no supported winner or explicit draw',{status:409});
          swissHistory.push({round:Number(m[1]),team_a:f.team_a,team_b:f.team_b,outcome});
        }
      }
      let plan;try{plan=fixturePlan({...b,teamIds,pools,swissHistory})}catch(e){return new Response(e.message,{status:400})}
      const names=Object.fromEntries(teams.map(t=>[t.id,t.name]));
      const existing=(await this.env.DB.prepare('SELECT id,label FROM fixtures WHERE edition_id=? AND sport=? AND deleted=0').bind(ed.id,b.sport).all()).results||[];
      const collision=plan.fixtures.some(f=>existing.some(e=>e.label===f.label));
      if(collision)return new Response('A fixture already uses a draft label. Choose a new unique prefix.',{status:409});
      const slots=(await this.env.DB.prepare('SELECT fixture_label,source_ref FROM bracket_slots WHERE edition_id=? AND sport=?').bind(ed.id,b.sport).all()).results||[];
      if(plan.fixtures.some(f=>slots.some(x=>x.fixture_label===f.label||x.source_ref===f.label)))return new Response('A bracket mapping already uses this label prefix',{status:409});
      const rev=await this.bracketSourceRev();
      if(rev!==startRev)return new Response('Source changed; preview again',{status:409});
      const token=await this.sha256hex(JSON.stringify([ed.id,b.sport,String(b.pool||'').trim(),plan,rev,teamIds.map(id=>[id,names[id]])]));
      return Response.json({ok:true,plan,teams:names,revision:rev,confirm:token});
    }
    if(sub==='fixtures/create-plan' && request.method==='POST'){
      if(!String(b.reason||'').trim())return new Response('audit reason required',{status:400});
      /* Re-run the exact preview handler read path before creation; token binds all inputs. */
      const u=new URL(url);u.pathname='/api/data/fixtures/plan';
      const checked=await this.handleData(u,new Request(u,{method:'POST',headers:request.headers,body:JSON.stringify(b)}));
      if(!checked.ok)return checked;const data=await checked.json();
      if(b.confirm!==data.confirm)return new Response('Draft is stale; preview again',{status:409});
      const plan=data.plan,created=[],rev=data.revision;
      const stmts=[this.env.DB.prepare('INSERT INTO fixture_plan_commits(token,expected_rev,edition_id,sport,created_at) VALUES(?,?,?,?,?)').bind(data.confirm,rev,ed.id,b.sport,Date.now())];
      for(const f of plan.fixtures){const id='fx-'+Date.now().toString(36)+'-'+rand(5);created.push(id);stmts.push(this.env.DB.prepare("INSERT INTO fixtures(id,edition_id,sport,team_a,team_b,label,stage,pool,status,created_at) VALUES(?,?,?,?,?,?,?,?,'upcoming',?)").bind(id,ed.id,b.sport,f.team_a,f.team_b,f.label,f.stage,f.pool||b.pool||null,Date.now()));}
      for(const sl of plan.slots){const id='bk-'+Date.now().toString(36)+'-'+rand(5);stmts.push(this.env.DB.prepare('INSERT INTO bracket_slots(id,edition_id,sport,stage,slot,side,fixture_label,source_kind,source_ref,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').bind(id,ed.id,b.sport,sl.stage,sl.slot,sl.side,sl.fixture_label,sl.source_kind,sl.source_ref,actor,Date.now()));}
      if(b.format==='ipl_playoffs')stmts.push(this.env.DB.prepare('INSERT INTO bracket_tiebreak(edition_id,sport,rules_json,updated_by,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(edition_id,sport) DO NOTHING').bind(ed.id,b.sport,JSON.stringify(['pts','nrr']),actor,Date.now()));
      stmts.push(this.env.DB.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,old_val,new_val,reason,at) VALUES(?,?,?,?,?,?,?,?)').bind(actor,'fixtures.create-plan','edition',ed.id,null,JSON.stringify({format:b.format,sport:b.sport,fixtures:created,prefix:b.prefix,revision:rev}),b.reason,Date.now()));
      try{await this.env.DB.batch(stmts)}catch(e){return new Response('Draft expired or already created; preview again',{status:409})}
      return Response.json({ok:true,created,slots:plan.slots.length});
    }
    if (sub === 'bracket' && request.method === 'GET') {
      const bSport = String(url.searchParams.get('sport') || '');
      const slots = await this.env.DB.prepare("SELECT * FROM bracket_slots WHERE edition_id=? AND (?='' OR sport=?) ORDER BY stage, slot").bind(ed.id, bSport, bSport).all();
      const tb = await this.env.DB.prepare("SELECT * FROM bracket_tiebreak WHERE edition_id=? AND (?='' OR sport=?)").bind(ed.id, bSport, bSport).all();
      return Response.json({ slots: slots.results || [], tiebreak: (tb.results || []).map(r => ({ sport: r.sport, rules: JSON.parse(r.rules_json), updated_by: r.updated_by, updated_at: r.updated_at })) });
    }
    if (sub === 'bracket/slots' && request.method === 'POST') {
      const reason = String(b.reason || '').trim();
      if (!reason) return new Response('a recorded reason is required', { status: 400 });
      const bSport = String(b.sport || '');
      if (!bSport) return new Response('sport required', { status: 400 });
      if (!Array.isArray(b.slots) || !b.slots.length || b.slots.length > 64) return new Response('slots must be a non-empty list (max 64)', { status: 400 });
      const KINDS = ['pool_rank', 'fixture_winner', 'fixture_loser', 'manual','reset_final_a','reset_final_b'];
      /* every incoming id must belong to THIS edition+sport before it may be
         written - a foreign id must never mutate another edition's config */
      const reqIds = b.slots.map(sl => String(sl.id || '')).filter(x => x);
      if (reqIds.length) {
        const existingById = (await this.env.DB.prepare("SELECT id,edition_id,sport FROM bracket_slots WHERE id IN (" + reqIds.map(() => '?').join(',') + ")").bind(...reqIds).all()).results || [];
        for (const row of existingById) {
          if (row.edition_id !== ed.id || row.sport !== bSport) return new Response('slot id "' + row.id + '" belongs to another edition or sport - refusing to touch it', { status: 400 });
        }
      }
      const stmts = [];
      for (const sl of b.slots) {
        const stage = String(sl.stage || '').trim(), slotName = String(sl.slot || '').trim();
        const side = String(sl.side || '').trim().toLowerCase();
        const kind = String(sl.source_kind || ''), ref = String(sl.source_ref || '').trim();
        if (!stage || !slotName) return new Response('each slot needs stage and slot', { status: 400 });
        if (side !== 'a' && side !== 'b') return new Response('slot ' + stage + '/' + slotName + ' needs a destination side: "a" (Team A) or "b" (Team B) - the side is explicit so resolution can never shift a team into the wrong place', { status: 400 });
        if (KINDS.indexOf(kind) === -1) return new Response('bad source_kind "' + kind + '"', { status: 400 });
        if (!ref) return new Response('each slot needs a source_ref - empty mappings are never guessed', { status: 400 });
        if (kind === 'pool_rank' && !/^[A-Za-z0-9 _-]+:\d+$/.test(ref)) return new Response('pool_rank source_ref must look like "A:1"', { status: 400 });
        const sid = String(sl.id || (ed.id + ':' + bSport + ':' + stage + ':' + slotName));
        stmts.push(this.env.DB.prepare("INSERT INTO bracket_slots (id,edition_id,sport,stage,slot,side,fixture_label,source_kind,source_ref,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?) " +
          "ON CONFLICT(id) DO UPDATE SET stage=excluded.stage, slot=excluded.slot, side=excluded.side, fixture_label=excluded.fixture_label, source_kind=excluded.source_kind, source_ref=excluded.source_ref")
          .bind(sid, ed.id, bSport, stage, slotName, side, sl.fixture_label ? String(sl.fixture_label) : null, kind, ref, actor, Date.now()));
      }
      /* duplicate/uniqueness checks over the MERGED slot set (existing rows the
         request does not replace, overlaid with the request) - a mapping that
         duplicates a KEPT existing slot is rejected exactly like one duplicated
         inside the request */
      const preSlots = (await this.env.DB.prepare("SELECT * FROM bracket_slots WHERE edition_id=? AND sport=?").bind(ed.id, bSport).all()).results || [];
      const reqById = {};
      b.slots.forEach((sl, i) => { reqById[String(sl.id || (ed.id + ':' + bSport + ':' + String(sl.stage).trim() + ':' + String(sl.slot).trim()))] = true; });
      const mergedRows = preSlots.filter(x => !reqById[x.id]).map(x => ({ id: x.id, stage: x.stage, slot: x.slot, side: x.side || '', fixture_label: x.fixture_label, source_kind: x.source_kind, source_ref: x.source_ref }));
      b.slots.forEach(sl => mergedRows.push({ id: String(sl.id || ''), stage: String(sl.stage).trim(), slot: String(sl.slot).trim(), side: String(sl.side || '').trim().toLowerCase(), fixture_label: sl.fixture_label ? String(sl.fixture_label) : null, source_kind: String(sl.source_kind), source_ref: String(sl.source_ref).trim() }));
      const seenStageSlot = {}, seenMapping = {}, seenLabelSide = {};
      for (const m of mergedRows) {
        const ssKey = m.stage + '/' + m.slot;
        if (seenStageSlot[ssKey] && seenStageSlot[ssKey] !== m.id) return new Response('slot ' + ssKey + ' already exists as a different entry - edit that one instead of adding a second', { status: 400 });
        seenStageSlot[ssKey] = m.id || seenStageSlot[ssKey] || ssKey;
        const mkey = m.source_kind + ' ' + m.source_ref;
        if (seenMapping[mkey] && seenMapping[mkey] !== ssKey) return new Response('duplicate mapping "' + mkey + '" feeds both ' + seenMapping[mkey] + ' and ' + ssKey + ' - one qualification source feeds exactly one slot', { status: 400 });
        seenMapping[mkey] = ssKey;
        if (m.fixture_label) {
          const lsKey = m.fixture_label + '|' + m.side;
          if (seenLabelSide[lsKey] && seenLabelSide[lsKey] !== ssKey) return new Response('slots ' + seenLabelSide[lsKey] + ' and ' + ssKey + ' both feed team ' + m.side.toUpperCase() + ' of fixture "' + m.fixture_label + '" - one destination side takes exactly one slot', { status: 400 });
          seenLabelSide[lsKey] = ssKey;
        }
      }
      /* qualification-mapping cycle check across the sport's full slot set:
         slot feeding fixture L that reads fixture R forms edge L -> R; a cycle
         (e.g. Final reading a fixture that reads the Final) can never resolve */
      const merged = {};
      mergedRows.forEach(x => { merged[x.stage + '/' + x.slot] = x; });
      const edges = {};
      Object.keys(merged).forEach(k => {
        const x = merged[k];
        if (!x.fixture_label || !['fixture_winner','fixture_loser','reset_final_a','reset_final_b'].includes(x.source_kind)) return;
        (edges[x.fixture_label] = edges[x.fixture_label] || []).push(x.source_ref);
      });
      const visiting = [], visited = {};
      let cycle = null;
      const dfs = (n) => {
        if (cycle) return;
        if (visiting.indexOf(n) !== -1) { cycle = visiting.slice(visiting.indexOf(n)).concat(n).join(' -> '); return; }
        if (visited[n]) return;
        visiting.push(n);
        (edges[n] || []).forEach(dfs);
        visiting.pop(); visited[n] = true;
      };
      Object.keys(edges).forEach(dfs);
      if (cycle) return new Response('qualification mapping cycle: ' + cycle + ' - fix the slot mappings first', { status: 400 });
      await this.env.DB.batch(stmts);
      await this.audit(actor, 'bracket.slots', 'edition', ed.id, null, { sport: bSport, slots: b.slots.map(sl => sl.stage + '/' + sl.slot) }, reason);
      return Response.json({ ok: true, saved: stmts.length });
    }
    if (sub === 'bracket/tiebreak' && request.method === 'POST') {
      const reason = String(b.reason || '').trim();
      if (!reason) return new Response('a recorded reason is required', { status: 400 });
      const bSport = String(b.sport || '');
      if (!bSport) return new Response('sport required', { status: 400 });
      if (!Bracket.validRules(b.rules)) return new Response('rules must be a non-empty ordered list from: ' + Bracket.RULES.join(', ') + ' (h2h not offered yet)', { status: 400 });
      await this.env.DB.prepare("INSERT INTO bracket_tiebreak (edition_id,sport,rules_json,updated_by,updated_at) VALUES (?,?,?,?,?) " +
        "ON CONFLICT(edition_id,sport) DO UPDATE SET rules_json=excluded.rules_json, updated_by=excluded.updated_by, updated_at=excluded.updated_at")
        .bind(ed.id, bSport, JSON.stringify(b.rules), actor, Date.now()).run();
      await this.audit(actor, 'bracket.tiebreak', 'edition', ed.id, null, { sport: bSport, rules: b.rules }, reason);
      return Response.json({ ok: true });
    }
    if (sub === 'bracket/preview' && request.method === 'POST') {
      /* read-only: resolve configured mappings against CURRENT standings and
         results. No fixture rows are written; unresolved slots stay TBD. */
      const bSport = String(b.sport || 'cricket');
      const sr = await this.stableResolve(ed, bSport);
      if (sr.unstable) return new Response('bracket sources are changing right now - retry in a moment', { status: 409 });
      const r = sr.r, rev = sr.rev, targets = sr.targets;
      const confirm = await this.bracketConfirmToken(ed, bSport, r, rev, targets);
      return Response.json({ sport: bSport, tiebreak: r.rules, slots: r.out, targets, confirm, note: 'read-only preview - no fixtures changed; unresolved slots stay TBD and unscorable. Generation requires this confirm token, which is bound to these exact mappings, destination sides, target fixtures (identities and current teams) and the current result/config revision.' });
    }
    if (sub === 'bracket/generate' && request.method === 'POST') {
      /* items 86/87: the EXPLICIT organizer generation gate. Nothing auto-progresses:
         this runs only when an admin/master calls it with a recorded reason. It fills
         ONLY empty (TBD) team slots on UPCOMING fixtures whose label matches a
         configured slot's fixture_label; it never overwrites a set team, never
         touches live/completed/postponed fixtures, and unresolved slots stay TBD
         (unscorable under the existing fixture-link guard). */
      const reason = String(b.reason || '').trim();
      if (!reason) return new Response('a recorded reason is required', { status: 400 });
      const bSport = String(b.sport || 'cricket');
      const sr = await this.stableResolve(ed, bSport);
      if (sr.unstable) return new Response('bracket sources are changing right now - retry in a moment', { status: 409 });
      const r = sr.r, rev = sr.rev, targets = sr.targets;
      if (!r.slotRows.length) return Response.json({ ok: false, error: 'no bracket slots configured for ' + bSport + ' - configure qualification mappings first' }, { status: 400 });
      const expect = await this.bracketConfirmToken(ed, bSport, r, rev, targets);
      if (String(b.confirm || '') !== expect) return new Response('Generation locked - what you reviewed is out of date. Run a fresh preview, review it, then generate.', { status: 409 });
      const nameToId = r.nameToIdWide || {};
      const byLabel = {};
      r.out.forEach(o => { if (o.fixture_label) (byLabel[o.fixture_label] = byLabel[o.fixture_label] || []).push(o); });
      const outcomes = [];
      for (const label of Object.keys(byLabel).sort()) {
        /* r6: the FROZEN, token-bound target rows - never a later re-read */
        const fxList = targets[label] || [];
        if (!fxList.length) { outcomes.push({ fixture_label: label, skipped: 'no fixture with this label' }); continue; }
        if (fxList.length > 1) { outcomes.push({ fixture_label: label, skipped: fxList.length + ' fixtures share this label - generation refuses to guess which one; rename the target fixture or its label' }); continue; }
        const fx = fxList[0];
        if (fx.status !== 'upcoming') { outcomes.push({ fixture_label: label, fixture: fx.id, skipped: 'fixture is ' + fx.status + ' - only upcoming TBD fixtures are filled' }); continue; }
        /* explicit destination sides survive resolution: planFills rejects a
           second slot on the same side and a same-team matchup, and never
           shifts an unresolved side's sibling into its place */
        const plan = Bracket.planFills(byLabel[label], fx);
        if (plan.error) { outcomes.push({ fixture_label: label, fixture: fx.id, skipped: plan.error }); continue; }
        const setA = plan.setA ? (nameToId[plan.setA] || null) : null;
        const setB = plan.setB ? (nameToId[plan.setB] || null) : null;
        if ((plan.setA && !setA) || (plan.setB && !setB)) { outcomes.push({ fixture_label: label, fixture: fx.id, skipped: 'a resolved team has no team record in this edition - nothing written' }); continue; }
        if (!setA && !setB) { outcomes.push({ fixture_label: label, fixture: fx.id, skipped: fx.team_a && fx.team_b ? 'both teams already set - never overwritten' : 'no resolved side available to fill' }); continue; }
        const before = { team_a: fx.team_a, team_b: fx.team_b };
        /* atomic conditional validation: the write lands ONLY if the bracket
           source revision has not moved since resolution AND the target side
           is still empty on an upcoming fixture. A source/config change racing
           this write makes it a no-op (meta.changes=0), never a stale fill. */
        /* r5: dynamic SET names ONLY the sides being filled (a fill never touches
           an already-set side, so the OLD.team IS NOT NULL overwrite triggers
           never fire for our own fills), and the guard binds the FULL reviewed
           target snapshot (both sides, NULL-safe IS) plus the pre-resolution
           revision - a concurrent change to the untouched opponent side, or any
           source mutation, makes this a no-op instead of a stale/self-pairing write */
        const setCols = [], wb = [];
        if (setA) { setCols.push('team_a=?'); wb.push(setA); }
        if (setB) { setCols.push('team_b=?'); wb.push(setB); }
        const wr = await this.env.DB.prepare("UPDATE fixtures SET " + setCols.join(',') + " WHERE id=? AND edition_id=? AND status='upcoming' AND deleted=0 AND team_a IS ? AND team_b IS ? AND (SELECT COALESCE((SELECT rev FROM bracket_source_rev WHERE id='*'), 0)) = ?")
          .bind(...wb, fx.id, ed.id, fx.team_a, fx.team_b, rev).run();
        /* honest outcome: the guarded UPDATE no-ops (meta.changes=0) when the
           fixture changed between resolution and write (went live, teams set
           concurrently) - never report a fill that did not happen, never
           record an audit row for a write that did not land */
        const wrote = wr && wr.meta && Number(wr.meta.changes) > 0;
        if (wrote) await this.audit(actor, 'bracket.generate', 'fixture', fx.id, before, { team_a: setA || fx.team_a, team_b: setB || fx.team_b, from: [plan.fromA, plan.fromB].filter(Boolean).map(o => o.slot + '=' + o.resolved) }, reason);
        outcomes.push(wrote
          ? { fixture_label: label, fixture: fx.id, filled: { team_a: setA ? plan.fromA.resolved : null, team_b: setB ? plan.fromB.resolved : null } }
          : { fixture_label: label, fixture: fx.id, skipped: 'fixture or result/config sources changed since the preview - nothing was written; run a fresh preview' });
      }
      r.out.forEach(o => { if (o.fixture_label && o.resolved === null) outcomes.push({ slot: o.stage + '/' + o.slot, unresolved: o.unresolved }); });
      return Response.json({ ok: true, sport: bSport, outcomes });
    }

    if (sub === 'import-fixtures' && request.method === 'POST') {
      /* Fixture import for the ACTIVE edition. Rows: {sport, team_a, team_b, date, time,
         stage, pool, label, fixture_id}. Named teams must already exist for that sport in
         this edition; blank teams are TBD. A blank time is time-TBD: the date is kept in
         date_label and starts_at stays NULL - no invented kickoff time. Dates are checked
         as real calendar dates (IST). Identity: an explicit Fixture ID updates that
         fixture; otherwise an exact key match (sport + teams + label + start) updates in
         place; a same-teams+label fixture with DIFFERENT details is held so a reschedule
         never silently duplicates - the organizer confirms via the Fixture ID column.
         Live/completed/postponed fixtures are never touched. Validation re-runs on the
         commit call itself, and the write is a single D1 batch (all-or-nothing). */
      const SPORTS_OK = ['cricket', 'badminton', 'carrom', 'chess', 'volleyball', 'tabletennis', 'basketball', 'kabaddi', 'khokho'];
      const STAGES_OK = ['pool', 'knockout', 'practice'];
      if (!String(b.reason || '').trim()) return new Response('audit reason required', { status: 400 });
      const rows = Array.isArray(b.rows) ? b.rows.slice(0, 500) : [];
      if (!rows.length) return Response.json({ error: 'no rows to import' }, { status: 400 });
      const errors = [], notices = [];
      const norm = rows.map((r, i) => {
        const ln = i + 2;
        const sport = String(r.sport || '').trim().toLowerCase();
        const teamA = String(r.team_a || '').trim();
        const teamB = String(r.team_b || '').trim();
        const label = String(r.label || '').trim() || null;
        const pool = String(r.pool || '').trim() || null;
        const stage = (String(r.stage || '').trim().toLowerCase()) || 'pool';
        const date = String(r.date || '').trim();
        const time = String(r.time || '').trim();
        const fixtureId = String(r.fixture_id || '').trim() || null;
        let starts = null, dateLabel = null;
        if (date) {
          const dm = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
          if (!dm) errors.push({ row: ln, error: 'date must be YYYY-MM-DD, got "' + date + '"' });
          else {
            const y = +dm[1], mo = +dm[2], da = +dm[3];
            const chk = new Date(Date.UTC(y, mo - 1, da));
            if (chk.getUTCFullYear() !== y || chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== da) {
              errors.push({ row: ln, error: date + ' is not a real calendar date' });
            } else if (time) {
              if (!/^\d{1,2}:\d{2}$/.test(time)) errors.push({ row: ln, error: 'time must be HH:MM (24-hour, IST), got "' + time + '"' });
              else {
                const hh = +time.split(':')[0], mm = +time.split(':')[1];
                if (hh > 23 || mm > 59) errors.push({ row: ln, error: 'time must be HH:MM (24-hour, IST), got "' + time + '"' });
                else starts = Date.parse(date + 'T' + (time.length === 4 ? '0' + time : time) + ':00+05:30');
              }
            } else {
              /* date known, time not decided yet: keep the date, no invented kickoff */
              dateLabel = date;
              notices.push('Row ' + ln + ': date saved, time to be announced (IST).');
            }
          }
        }
        if (SPORTS_OK.indexOf(sport) === -1) errors.push({ row: ln, error: 'unknown sport "' + (r.sport == null ? '' : r.sport) + '"' });
        if (STAGES_OK.indexOf(stage) === -1) errors.push({ row: ln, error: 'stage must be pool, knockout or practice' });
        if (!teamA && !teamB) notices.push('Row ' + ln + ': both teams blank - fixture will stay TBD until teams are set.');
        if (label && label.length > 80) errors.push({ row: ln, error: 'label too long (max 80 characters)' });
        const scorer = String(r.scorer || '').trim() || null;
        return { ln, sport, teamA, teamB, label, pool, stage, starts, dateLabel, fixtureId, scorer };
      });
      if (errors.length) return Response.json({ ok: false, errors });
      const teamIds = {};
      async function resolveTeam(name, sport, ln) {
        if (!name) return null;
        const key = sport + '|' + name.toLowerCase();
        if (key in teamIds) return teamIds[key];
        const cand = (await this.env.DB.prepare("SELECT id FROM teams WHERE edition_id=? AND lower(name)=? AND sport=?").bind(ed.id, name.toLowerCase(), sport).all()).results || [];
        if (!cand.length) { errors.push({ row: ln, error: 'no ' + sport + ' team named "' + name + '" - import the teams sheet first' }); teamIds[key] = null; return null; }
        if (cand.length > 1) { errors.push({ row: ln, error: 'more than one ' + sport + ' team named "' + name + '" - rename one first' }); teamIds[key] = null; return null; }
        teamIds[key] = cand[0].id; return cand[0].id;
      }
      for (const r of norm) { r.aId = await resolveTeam.call(this, r.teamA, r.sport, r.ln); r.bId = await resolveTeam.call(this, r.teamB, r.sport, r.ln); }
      if (errors.length) return Response.json({ ok: false, errors });
      const held = [];
      for (const r of norm) {
        if (r.fixtureId) {
          const fx = await this.env.DB.prepare("SELECT id,status FROM fixtures WHERE id=? AND edition_id=? AND deleted=0").bind(r.fixtureId, ed.id).first();
          if (!fx) { held.push({ row: r.ln, error: 'Fixture ID ' + r.fixtureId + ' does not exist in this tournament' }); continue; }
          if (fx.status !== 'upcoming') { held.push({ row: r.ln, error: 'fixture ' + r.fixtureId + ' is already ' + fx.status + ' - it cannot be changed by an import' }); continue; }
          r.existing = fx; r.viaId = true; continue;
        }
        r.existing = await this.env.DB.prepare("SELECT id,status FROM fixtures WHERE edition_id=? AND deleted=0 AND sport=? AND ifnull(team_a,'') IS ifnull(?, '') AND ifnull(team_b,'') IS ifnull(?, '') AND ifnull(label,'') IS ifnull(?, '') AND ifnull(starts_at,0)=?")
          .bind(ed.id, r.sport, r.aId, r.bId, r.label, r.starts || 0).first();
        if (!r.existing) {
          /* same teams + label but different details: possible reschedule - hold it */
          const relaxed = (await this.env.DB.prepare("SELECT id,status,starts_at FROM fixtures WHERE edition_id=? AND deleted=0 AND sport=? AND ifnull(team_a,'') IS ifnull(?, '') AND ifnull(team_b,'') IS ifnull(?, '') AND ifnull(label,'') IS ifnull(?, '')")
            .bind(ed.id, r.sport, r.aId, r.bId, r.label).all()).results || [];
          if (relaxed.length === 1 && relaxed[0].status === 'upcoming') {
            held.push({ row: r.ln, error: 'this looks like existing fixture ' + relaxed[0].id + ' (' + (r.label || (r.teamA || 'TBD') + ' v ' + (r.teamB || 'TBD')) + ') with different details. If it is the same fixture, put ' + relaxed[0].id + ' in the Fixture ID column to update it; if it is genuinely a different match, give it a distinct label.' });
            continue;
          }
          if (relaxed.length > 1) {
            held.push({ row: r.ln, error: 'several existing fixtures match these teams and label - put the exact Fixture ID (shown on the Fixtures tab) in the Fixture ID column' });
            continue;
          }
        }
        if (r.existing && r.existing.status !== 'upcoming') notices.push('Row ' + r.ln + ': matches an existing fixture that is already ' + r.existing.status + ' - left untouched.');
      }
      /* optional Scorer column: must name an existing APPROVED scorer/manager account.
         Assignment stays a recorded operational fact (audited), never an access
         restriction - the spec keeps every approved scorer able to score any match. */
      const scorerNames = Array.from(new Set(norm.map(r => r.scorer).filter(Boolean)));
      for (const sn of scorerNames) {
        const su = await this.state.storage.get('user:' + sn);
        if (!su || !su.approved || (su.role !== 'scorer' && su.role !== 'manager')) {
          norm.filter(r => r.scorer === sn).forEach(r => errors.push({ row: r.ln, error: 'scorer "' + sn + '" is not an approved scorer account' }));
        }
      }
      if (errors.length) return Response.json({ ok: false, errors }, { status: 400 });
      if (held.length) return Response.json({ ok: false, errors: held });
      const toCreate = norm.filter(r => !r.existing);
      const toUpdate = norm.filter(r => r.existing && r.existing.status === 'upcoming');
      const plan = { fixtures_created: toCreate.length, fixtures_updated: toUpdate.length, fixtures_untouched: norm.length - toCreate.length - toUpdate.length, rows: norm.length, notices };
      if (b.dry_run) return Response.json({ ok: true, dry_run: true, plan });
      const stmts = [];
      const now = Date.now();
      toCreate.forEach((r, i) => {
        stmts.push(this.env.DB.prepare("INSERT INTO fixtures (id,edition_id,sport,team_a,team_b,label,stage,pool,starts_at,date_label,venue_area,status,notes,scorer,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,NULL,'upcoming',NULL,?,?)")
          .bind('f-' + now.toString(36) + rand(3) + i.toString(36), ed.id, r.sport, r.aId, r.bId, r.label, r.stage, r.pool, r.starts, r.dateLabel, r.scorer || null, now));
      });
      toUpdate.forEach(r => {
        if (r.viaId) stmts.push(this.env.DB.prepare("UPDATE fixtures SET sport=?, team_a=?, team_b=?, label=?, stage=?, pool=?, starts_at=?, date_label=?, scorer=COALESCE(?, fixtures.scorer) WHERE id=? AND edition_id=?").bind(r.sport, r.aId, r.bId, r.label, r.stage, r.pool, r.starts, r.dateLabel, r.scorer || null, r.existing.id, ed.id));
        else stmts.push(this.env.DB.prepare("UPDATE fixtures SET stage=?, pool=?, date_label=? WHERE id=? AND edition_id=?").bind(r.stage, r.pool, r.dateLabel, r.existing.id, ed.id));
      });
      if (stmts.length) await this.env.DB.batch(stmts);
      await this.audit(actor, 'import.fixtures', 'edition', ed.id, null, plan, b.reason);
      return Response.json({ ok: true, plan });
    }
    if (sub === 'fixtures' && request.method === 'POST') {
      const list = Array.isArray(b.fixtures) ? b.fixtures : [b];
      const stmts = [];
      for (const f of list) {
        if (!f.sport) continue;
        const id = f.id || ('f-' + Date.now().toString(36) + rand(3));
        /* fixture ids are globally unique primary keys: an upsert naming an id that
           belongs to ANOTHER tournament must never overwrite that tournament's row
           (verify-isolation3). Same-edition upsert stays the intended update path. */
        if (f.id) {
          const xo = await this.env.DB.prepare("SELECT edition_id FROM fixtures WHERE id=?").bind(id).first();
          if (xo && xo.edition_id !== ed.id) return Response.json({ error: 'fixture id exists in another tournament', conflict: 'fixture-cross-edition' }, { status: 409 });
        }
        if (['pool', 'knockout', 'practice'].indexOf(f.stage || 'pool') === -1) return new Response('bad stage', { status: 400 });
        if (['upcoming', 'live', 'completed', 'postponed', 'abandoned'].indexOf(f.status || 'upcoming') === -1) return new Response('bad status', { status: 400 });
        stmts.push(this.env.DB.prepare("INSERT INTO fixtures (id,edition_id,sport,team_a,team_b,label,stage,pool,starts_at,venue_area,status,notes,scorer,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) " +
          "ON CONFLICT(id) DO UPDATE SET sport=excluded.sport, team_a=excluded.team_a, team_b=excluded.team_b, label=excluded.label, stage=excluded.stage, pool=excluded.pool, starts_at=excluded.starts_at, venue_area=excluded.venue_area, status=excluded.status, notes=excluded.notes, scorer=COALESCE(excluded.scorer, fixtures.scorer)")
          .bind(id, ed.id, f.sport, f.team_a || null, f.team_b || null, f.label || null, f.stage || 'pool', f.pool || null,
            f.starts_at || null, f.venue_area || null, f.status || 'upcoming', f.notes || null, (f.scorer ? String(f.scorer) : null), Date.now()));
      }
      if (stmts.length) await this.env.DB.batch(stmts);
      for (const f of list) {
        if (['live', 'postponed', 'abandoned'].indexOf(f.status || 'upcoming') !== -1) {
          const who = (f.team_a || 'TBD') + ' vs ' + (f.team_b || 'TBD');
          this.state.waitUntil(this.pushNotify('fixture', 'Fixture ' + f.status + ': ' + (f.sport || 'match'), (f.label ? f.label + ' - ' : '') + who, (f.team_a || f.team_b) ? [f.team_a, f.team_b].filter(Boolean) : null));
        }
      }
      await this.audit(actor, 'fixtures.upsert', 'fixture', null, null, { count: stmts.length }, b.reason);
      return Response.json({ ok: true, count: stmts.length });
    }
    if (sub === 'import-images' && request.method === 'POST') {
      /* item 106 ZIP variant: bulk player photos / team logos from a ZIP of images.
         Filename (minus extension) keys the row: photos match a player's reg_no
         (preferred) or exact name; logos match team name or short_name, always inside
         the current edition only. dry_run previews the plan; a commit needs a reason
         and is audited. Unmatched, ambiguous, invalid or oversized files are
         reported, never silently dropped or guessed. */
      const kind = String(b.kind || '');
      if (['photos', 'logos'].indexOf(kind) === -1) return new Response('kind must be photos or logos', { status: 400 });
      const dry = !!b.dry_run;
      if (!dry && !String(b.reason || '').trim()) return new Response('audit reason required', { status: 400 });
      let bytes = null;
      try {
        const bin = atob(String(b.zip || ''));
        bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      } catch (e) { return new Response('zip must be base64-encoded ZIP bytes', { status: 400 }); }
      if (!bytes || bytes.length < 22) return new Response('empty or not a ZIP', { status: 400 });
      if (bytes.length > 8 * 1024 * 1024) return new Response('ZIP too large (max 8 MB)', { status: 400 });
      const u16 = (o) => bytes[o] | (bytes[o + 1] << 8);
      const u32 = (o) => (bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24)) >>> 0;
      let eocd = -1;
      for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65536); i--) {
        if (u32(i) === 0x06054b50) { eocd = i; break; }
      }
      if (eocd < 0) return new Response('not a ZIP (no end of central directory)', { status: 400 });
      const count = u16(eocd + 10);
      if (count > 200) return new Response('too many files in one ZIP (max 200)', { status: 400 });
      let cd = u32(eocd + 16);
      const dec = new TextDecoder();
      const MAXIMG = 190 * 1024, MAXTOTAL = 12 * 1024 * 1024;
      /* caps apply to ACTUAL decompressed output: the directory's declared sizes
         are untrusted (a crafted entry can declare a tiny size and inflate huge) */
      async function inflateCapped(u8) {
        const ds = new DecompressionStream('deflate-raw');
        const rd = new Blob([u8]).stream().pipeThrough(ds).getReader();
        const chunks = []; let got = 0;
        for (;;) {
          const r = await rd.read();
          if (r.done) break;
          got += r.value.length;
          if (got > MAXIMG + 1) { try { await rd.cancel(); } catch (e) {} throw new Error('image decompresses beyond the size cap'); }
          chunks.push(r.value);
        }
        const out = new Uint8Array(got); let p = 0;
        for (const c of chunks) { out.set(c, p); p += c.length; }
        return out;
      }
      /* image dimensions from headers (decode-cost bound): huge pixel dimensions
         are refused even when the byte size is small */
      function imageDims(data, mime) {
        if (mime === 'image/png') {
          if (data.length < 26 || dec.decode(data.subarray(12, 16)) !== 'IHDR') return null;
          const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
          return { w: dv.getUint32(16), h: dv.getUint32(20) };
        }
        if (mime === 'image/jpeg') {
          let o = 2;
          while (o + 9 < data.length) {
            if (data[o] !== 0xff) return null;
            const marker = data[o + 1], len = (data[o + 2] << 8) | data[o + 3];
            if (len < 2) return null;
            if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf))
              return { h: (data[o + 5] << 8) | data[o + 6], w: (data[o + 7] << 8) | data[o + 8] };
            if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { o += 2; continue; }
            o += 2 + len;
          }
          return null;
        }
        /* webp: VP8 lossy / VP8L / VP8X */
        const tag = dec.decode(data.subarray(12, 16));
        if (tag === 'VP8 ' && data.length > 29) return { w: (data[26] | (data[27] << 8)) & 0x3fff, h: (data[28] | (data[29] << 8)) & 0x3fff };
        if (tag === 'VP8L' && data.length > 24) { const b0 = data[21], b1 = data[22], b2 = data[23], b3 = data[24]; return { w: 1 + (((b1 & 0x3f) << 8) | b0), h: 1 + (((b3 & 0xf) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) }; }
        if (tag === 'VP8X' && data.length > 29) return { w: 1 + (data[24] | (data[25] << 8) | (data[26] << 16)), h: 1 + (data[27] | (data[28] << 8) | (data[29] << 16)) };
        return null;
      }
      const MAXDIM = 2048;
      const matched = [], unmatched = [], errors = [];
      let totalUnc = 0;
      const seenNames = {};
      for (let n = 0; n < count; n++) {
        if (u32(cd) !== 0x02014b50) break;
        const method = u16(cd + 10), comp = u32(cd + 20), unc = u32(cd + 24);
        const nameLen = u16(cd + 28), extraLen = u16(cd + 30), comLen = u16(cd + 32);
        const lho = u32(cd + 42);
        const fname = dec.decode(bytes.slice(cd + 46, cd + 46 + nameLen));
        const flags = u16(cd + 8);
        cd += 46 + nameLen + extraLen + comLen;
        if (fname.endsWith('/')) continue;
        if (flags & 1) { errors.push({ file: fname, error: 'encrypted ZIP entries are not supported' }); continue; }
        const nameKey = fname.toLowerCase();
        if (seenNames[nameKey]) { errors.push({ file: fname, error: 'duplicate path in ZIP' }); continue; }
        seenNames[nameKey] = true;
        const base = (fname.split('/').pop() || '');
        const dot = base.lastIndexOf('.');
        const key = (dot > 0 ? base.slice(0, dot) : base).trim();
        const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
        if (!key) { errors.push({ file: fname, error: 'blank filename key' }); continue; }
        if (['png', 'jpg', 'jpeg', 'webp'].indexOf(ext) === -1) { errors.push({ file: fname, error: 'only png/jpeg/webp images' }); continue; }
        if (unc > MAXIMG) { errors.push({ file: fname, error: 'image too large (max ~190 KB each; resize first)' }); continue; }
        if (method !== 0 && method !== 8) { errors.push({ file: fname, error: 'unsupported ZIP compression method ' + method }); continue; }
        if (lho + 30 > bytes.length || lho + 30 + comp > bytes.length) { errors.push({ file: fname, error: 'malformed entry (truncated data)' }); continue; }
        let data = null;
        try {
          if (u32(lho) !== 0x04034b50) { errors.push({ file: fname, error: 'corrupt local header' }); continue; }
          const lNameLen = u16(lho + 26), lExtraLen = u16(lho + 28);
          const start = lho + 30 + lNameLen + lExtraLen;
          const raw = bytes.slice(start, start + comp);
          data = method === 0 ? raw.slice() : await inflateCapped(raw);
        } catch (e) { errors.push({ file: fname, error: 'could not extract: ' + (e && e.message ? e.message : 'parse error') }); continue; }
        /* real sizes, not the directory's claims */
        if (data.length > MAXIMG) { errors.push({ file: fname, error: 'image too large once extracted (max ~190 KB)' }); continue; }
        totalUnc += data.length;
        if (totalUnc > MAXTOTAL) { errors.push({ file: fname, error: 'ZIP images total too large (max 12 MB)' }); continue; }
        let mime = null;
        if (data.length > 4 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) mime = 'image/png';
        else if (data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) mime = 'image/jpeg';
        else if (data.length > 12 && data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46 && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50) mime = 'image/webp';
        if (!mime) { errors.push({ file: fname, error: 'file content is not a png/jpeg/webp image' }); continue; }
        const dims = imageDims(data, mime);
        if (!dims || !(dims.w > 0 && dims.h > 0)) { errors.push({ file: fname, error: 'could not read image dimensions - not a complete image' }); continue; }
        if (dims.w > MAXDIM || dims.h > MAXDIM) { errors.push({ file: fname, error: 'image dimensions too large (' + dims.w + 'x' + dims.h + '; max ' + MAXDIM + 'px) - resize first' }); continue; }
        const wantExt = mime === 'image/png' ? 'png' : (mime === 'image/jpeg' ? 'jpgjpeg' : 'webp');
        if (wantExt.indexOf(ext) === -1) { errors.push({ file: fname, error: 'extension does not match image content' }); continue; }
        /* resolve the target row inside this edition only */
        let rows = [];
        if (kind === 'photos') {
          rows = (await this.env.DB.prepare("SELECT id,name,reg_no FROM players WHERE edition_id=? AND reg_no=?").bind(ed.id, key).all()).results || [];
          if (!rows.length) rows = (await this.env.DB.prepare("SELECT id,name,reg_no FROM players WHERE edition_id=? AND lower(name)=lower(?)").bind(ed.id, key).all()).results || [];
        } else {
          rows = (await this.env.DB.prepare("SELECT id,name,short_name FROM teams WHERE edition_id=? AND (lower(name)=lower(?) OR lower(short_name)=lower(?))").bind(ed.id, key, key).all()).results || [];
        }
        if (!rows.length) { unmatched.push(fname); continue; }
        if (rows.length > 1) { errors.push({ file: fname, error: 'ambiguous: matches ' + rows.length + ' ' + (kind === 'photos' ? 'players' : 'teams') + ' named "' + key + '"' }); continue; }
        /* base64 without spreading large arrays */
        let b64 = '';
        for (let i = 0; i < data.length; i += 8192) b64 += String.fromCharCode.apply(null, data.subarray(i, i + 8192));
        const dataUrl = 'data:' + mime + ';base64,' + btoa(b64);
        matched.push({ file: fname, target: rows[0].name, id: rows[0].id, bytes: data.length, dataUrl: dataUrl });
      }
      /* no last-write-wins: two files resolving to the same row are ALL refused */
      const byTarget = {};
      for (const m of matched) (byTarget[m.id] = byTarget[m.id] || []).push(m);
      for (const id in byTarget) {
        if (byTarget[id].length > 1) {
          for (const m of byTarget[id]) errors.push({ file: m.file, error: 'conflicts with ' + byTarget[id].filter(x => x !== m).map(x => '"' + x.file + '"').join(', ') + ' - both target "' + m.target + '"; rename one file and re-preview' });
          for (const m of byTarget[id]) matched.splice(matched.indexOf(m), 1);
        }
      }
      /* preview-to-commit revalidation: the client sends the approved preview mapping;
         a file whose target identity changed since preview is refused, never silently
         redirected (e.g. a player renamed or a duplicate appeared between the two) */
      const expect = (b.expect && typeof b.expect === 'object') ? b.expect : null;
      if (expect && !dry) {
        for (let i = matched.length - 1; i >= 0; i--) {
          const m = matched[i];
          if (expect[m.file] !== m.id) { errors.push({ file: m.file, error: 'target changed since the preview - preview again before saving' }); matched.splice(i, 1); }
        }
      }
      if (dry) return Response.json({ ok: true, dry_run: true, kind: kind, matched: matched.map(m => ({ file: m.file, target: m.target, id: m.id, bytes: m.bytes })), unmatched: unmatched, errors: errors });
      const stmts = [];
      for (const m of matched) {
        if (kind === 'photos') stmts.push(this.env.DB.prepare("UPDATE players SET photo=? WHERE id=? AND edition_id=?").bind(m.dataUrl, m.id, ed.id));
        else stmts.push(this.env.DB.prepare("UPDATE teams SET logo=? WHERE id=? AND edition_id=?").bind(m.dataUrl, m.id, ed.id));
      }
      if (stmts.length) await this.env.DB.batch(stmts);
      await this.audit(actor, 'import.images', kind === 'photos' ? 'player' : 'team', null, null,
        { kind: kind, matched: matched.map(m => ({ file: m.file, id: m.id })), unmatched: unmatched, errors: errors.length }, String(b.reason).trim());
      return Response.json({ ok: true, kind: kind, matched: matched.map(m => ({ file: m.file, target: m.target, id: m.id, bytes: m.bytes })), unmatched: unmatched, errors: errors });
    }

    if (sub === 'fixtures/assign-scorer' && request.method === 'POST') {
      /* spec audit row "Scorer assigned - previous and new scorer". Assignment is a
         recorded operational fact, never an access restriction: the spec keeps every
         approved scorer able to score any match, and handover/lease fencing is unchanged. */
      if (!String(b.reason || '').trim()) return new Response('audit reason required', { status: 400 });
      const fx = await this.env.DB.prepare("SELECT * FROM fixtures WHERE id=? AND edition_id=? AND deleted=0").bind(b.id, ed.id).first();
      if (!fx) return new Response('no such fixture', { status: 404 });
      const val = String(b.scorer || '').trim() || null;
      if (val) {
        const su = await this.state.storage.get('user:' + val);
        if (!su || !su.approved || (su.role !== 'scorer' && su.role !== 'manager')) return new Response('not an approved scorer account', { status: 400 });
      }
      if ((fx.scorer || null) === val) return Response.json({ ok: true, unchanged: true, scorer: val });
      await this.env.DB.prepare("UPDATE fixtures SET scorer=? WHERE id=? AND edition_id=?").bind(val, b.id, ed.id).run();
      await this.audit(actor, 'fixture.scorer_assigned', 'fixture', b.id, { scorer: fx.scorer || null }, { scorer: val }, b.reason);
      return Response.json({ ok: true, scorer: val });
    }
    if (sub === 'fixtures/delete' && request.method === 'POST') {
      const old = await this.env.DB.prepare("SELECT * FROM fixtures WHERE id=? AND edition_id=? AND deleted=0").bind(b.id, ed.id).first();
      if (!old) return new Response('no such fixture', { status: 404 });
      /* soft delete: completed/archived matches keep their fixture_id for history */
      await this.env.DB.prepare("UPDATE fixtures SET deleted=1 WHERE id=? AND edition_id=?").bind(b.id, ed.id).run();
      await this.audit(actor, 'fixtures.delete', 'fixture', b.id, old, null, b.reason);
      return Response.json({ ok: true });
    }

    if(sub==='award-poll-options'&&request.method==='GET'){
      const players=await this.env.DB.prepare('SELECT id,name FROM players WHERE edition_id=? ORDER BY name LIMIT 1000').bind(ed.id).all();
      const matches=await this.env.DB.prepare('SELECT id,result,sport,fixture_id FROM matches WHERE edition_id=? AND deleted=0 AND approved=1 AND published=1 AND completed_at IS NOT NULL ORDER BY completed_at DESC LIMIT 100').bind(ed.id).all();
      return Response.json({players:players.results||[],matches:matches.results||[],limits:{players:1000,matches:100}});
    }
    let award=null;
    if(sub==='award-polls'&&request.method==='POST'){
      const error=validateAwardInput(b);if(error)return new Response(error,{status:400});
      let match=null;
      if(b.kind==='potm'){match=await this.env.DB.prepare('SELECT id,result,fixture_id FROM matches WHERE id=? AND edition_id=? AND deleted=0 AND approved=1 AND published=1 AND completed_at IS NOT NULL').bind(b.match_id,ed.id).first();if(!match)return new Response('Choose a completed, approved and published match in this tournament',{status:400});}
      const players=[];for(const id of b.player_ids){const p=await this.env.DB.prepare('SELECT id,name FROM players WHERE id=? AND edition_id=?').bind(id,ed.id).first();if(!p)return new Response('A shortlisted player is not registered in this tournament',{status:400});players.push(p);}
      award=awardContext(b.kind,match,players);
      b={question:b.kind==='potm'?'Fan vote: player of the match':'Fan vote: tournament MVP',options:players.map(p=>p.name+' ['+p.id+']'),reason:b.reason};
    }
    if ((sub === 'polls'||sub==='award-polls') && request.method === 'POST') {
      if (!b.question || !String(b.question).trim()) return new Response('question required', { status: 400 });
      if (String(b.question).length > 200) return new Response('question too long (max 200)', { status: 400 });
      const opts = Array.isArray(b.options) ? b.options.map(function (o) { return String(o).trim(); }).filter(Boolean) : [];
      if (opts.length < 2 || opts.length > 6) return new Response('2 to 6 options required', { status: 400 });
      if (opts.some(function (o) { return o.length > 80; })) return new Response('option too long (max 80)', { status: 400 });
      const id = b.id || ('p-' + Date.now().toString(36) + rand(3));
      const old = await this.env.DB.prepare("SELECT * FROM polls WHERE id=? AND edition_id=?").bind(id, ed.id).first();
      if(old&&old.award_json)return new Response('Fan award shortlists cannot be edited; close this poll and create a new one',{status:409});
      if (old && old.status !== 'open') return new Response('only open polls can be edited', { status: 400 });
      if (!old && await this.foreignRow('polls', id, ed.id)) return new Response('poll id ' + id + ' belongs to another edition', { status: 409 });
      if (old) {
        /* integrity: existing votes are indexed by option position - never let an edit
           relabel or reorder them; the organizer creates a new poll instead */
        const vc = await this.env.DB.prepare("SELECT COUNT(*) c FROM poll_votes WHERE poll_id=?").bind(id).first();
        if (vc && vc.c > 0 && old.options !== JSON.stringify(opts))
          return Response.json({ error: 'options locked', message: 'Options are locked once votes exist - create a new poll instead.' }, { status: 409 });
      } else {
        const cnt = await this.env.DB.prepare("SELECT COUNT(*) c FROM polls WHERE edition_id=? AND deleted=0").bind(ed.id).first();
        if (cnt && cnt.c >= 25) return new Response('too many active polls (max 25)', { status: 400 });
      }
      await this.env.DB.prepare("INSERT INTO polls (id,edition_id,question,options,status,created_at,award_json) VALUES (?,?,?,?,'open',?,?) " +
        "ON CONFLICT(id) DO UPDATE SET question=excluded.question, options=excluded.options")
        .bind(id, ed.id, String(b.question).trim(), JSON.stringify(opts), Date.now(),award?JSON.stringify(award):null).run();
      await this.audit(actor, 'polls.upsert', 'poll', id, old || null, { question: b.question, options: opts,award }, b.reason);
      return Response.json({ ok: true, id: id });
    }
    if (sub === 'polls/status' && request.method === 'POST') {
      if (['open', 'closed'].indexOf(b.status) === -1) return new Response('bad status', { status: 400 });
      const old = await this.env.DB.prepare("SELECT * FROM polls WHERE id=? AND edition_id=? AND deleted=0").bind(b.id, ed.id).first();
      if (!old) return new Response('no such poll', { status: 404 });
      await this.env.DB.prepare("UPDATE polls SET status=? WHERE id=? AND edition_id=?").bind(b.status, b.id, ed.id).run();
      await this.audit(actor, 'polls.status', 'poll', b.id, { status: old.status }, { status: b.status }, b.reason);
      return Response.json({ ok: true });
    }
    if (sub === 'polls/delete' && request.method === 'POST') {
      if (!b.reason || !String(b.reason).trim()) return new Response('reason required', { status: 400 });
      const old = await this.env.DB.prepare("SELECT * FROM polls WHERE id=? AND edition_id=? AND deleted=0").bind(b.id, ed.id).first();
      if (!old) return new Response('no such poll', { status: 404 });
      await this.env.DB.prepare("UPDATE polls SET deleted=1 WHERE id=? AND edition_id=?").bind(b.id, ed.id).run();
      await this.audit(actor, 'polls.delete', 'poll', b.id, old, null, b.reason);
      return Response.json({ ok: true });
    }
    if (sub === 'polls' && request.method === 'GET') {
      const rows = await this.env.DB.prepare("SELECT id,question,options,status,created_at,award_json FROM polls WHERE edition_id=? AND deleted=0 ORDER BY created_at DESC LIMIT 50").bind(ed.id).all();
      const out = [];
      for (const p of rows.results || []) {
        const counts = await this.env.DB.prepare("SELECT option_idx, COUNT(*) c FROM poll_votes WHERE poll_id=? GROUP BY option_idx").bind(p.id).all();
        const arr = JSON.parse(p.options).map(function () { return 0; });
        (counts.results || []).forEach(function (r) { if (r.option_idx >= 0 && r.option_idx < arr.length) arr[r.option_idx] = r.c; });
        out.push({ id: p.id, question: p.question, options: JSON.parse(p.options), status: p.status, counts: arr, created_at: p.created_at,award:parseAward(p.award_json) });
      }
      return Response.json({ polls: out });
    }


    /* Campus sports news: admin-authored articles with a draft -> preview -> publish gate.
       Drafts are never public. Publish/unpublish/delete require an audit reason; deletes
       are soft. Photos are external URLs only (no storage claim). Author usernames stay
       internal - the public endpoint never returns them. */
    if (sub === 'news' && request.method === 'GET') {
      const rows = await this.env.DB.prepare("SELECT id,title,body,photo_url,status,author,created_at,published_at FROM news_articles WHERE edition_id=? AND deleted=0 ORDER BY created_at DESC LIMIT 100").bind(ed.id).all();
      return Response.json({ articles: rows.results || [] });
    }
    if (sub === 'news' && request.method === 'POST') {
      const title = String(b.title || '').trim();
      const body = String(b.body || '').trim();
      const photo = String(b.photo_url || '').trim() || null;
      if (!title || title.length > 120) return new Response('title required (max 120 characters)', { status: 400 });
      if (body.length > 5000) return new Response('body too long (max 5000 characters)', { status: 400 });
      if (photo && !/^https:\/\/[A-Za-z0-9.-]+\.[A-Za-z]{2,}(\/[^\s]*)?$/.test(photo)) return new Response('photo must be an https URL', { status: 400 });
      if (b.id) {
        const old = await this.env.DB.prepare("SELECT * FROM news_articles WHERE id=? AND edition_id=? AND deleted=0").bind(b.id, ed.id).first();
        if (!old) return new Response('no such article', { status: 404 });
        if (old.status === 'published') return new Response('unpublish before editing', { status: 409 });
        await this.env.DB.prepare("UPDATE news_articles SET title=?, body=?, photo_url=? WHERE id=? AND edition_id=?").bind(title, body || null, photo, b.id, ed.id).run();
        await this.audit(actor, 'news.update', 'news', b.id, { title: old.title }, { title }, b.reason);
        return Response.json({ ok: true, id: b.id });
      }
      const id = 'n-' + Date.now().toString(36) + rand(4);
      await this.env.DB.prepare("INSERT INTO news_articles (id,edition_id,title,body,photo_url,status,author,created_at) VALUES (?,?,?,?,?,'draft',?,?)")
        .bind(id, ed.id, title, body || null, photo, actor, Date.now()).run();
      await this.audit(actor, 'news.create', 'news', id, null, { title }, b.reason);
      return Response.json({ ok: true, id });
    }
    if (sub === 'news/publish' && request.method === 'POST') {
      if (!String(b.reason || '').trim()) return new Response('audit reason required', { status: 400 });
      const old = await this.env.DB.prepare("SELECT * FROM news_articles WHERE id=? AND edition_id=? AND deleted=0").bind(b.id, ed.id).first();
      if (!old) return new Response('no such article', { status: 404 });
      const to = b.unpublish ? 'draft' : 'published';
      await this.env.DB.prepare("UPDATE news_articles SET status=?, published_at=? WHERE id=? AND edition_id=?").bind(to, to === 'published' ? Date.now() : old.published_at, b.id, ed.id).run();
      await this.audit(actor, to === 'published' ? 'news.publish' : 'news.unpublish', 'news', b.id, { status: old.status }, { status: to }, b.reason);
      return Response.json({ ok: true, status: to });
    }
    if (sub === 'news/delete' && request.method === 'POST') {
      if (!String(b.reason || '').trim()) return new Response('audit reason required', { status: 400 });
      const old = await this.env.DB.prepare("SELECT * FROM news_articles WHERE id=? AND edition_id=? AND deleted=0").bind(b.id, ed.id).first();
      if (!old) return new Response('no such article', { status: 404 });
      await this.env.DB.prepare("UPDATE news_articles SET deleted=1 WHERE id=? AND edition_id=?").bind(b.id, ed.id).run();
      await this.audit(actor, 'news.delete', 'news', b.id, { title: old.title }, null, b.reason);
      return Response.json({ ok: true });
    }
    if (sub === 'announcements' && request.method === 'POST') {
      if (b.delete) {
        const oldA = await this.env.DB.prepare("SELECT id FROM announcements WHERE id=? AND edition_id=?").bind(b.delete, ed.id).first();
        if (!oldA) return new Response('no such announcement', { status: 404 });
        await this.env.DB.prepare("DELETE FROM announcements WHERE id=? AND edition_id=?").bind(b.delete, ed.id).run();
        await this.audit(actor, 'announcements.delete', 'announcement', b.delete, null, null, b.reason);
        return Response.json({ ok: true });
      }
      if (!b.title) return new Response('title required', { status: 400 });
      const id = b.id || ('a-' + Date.now().toString(36) + rand(3));
      if (b.id && await this.foreignRow('announcements', id, ed.id)) return new Response('announcement id ' + id + ' belongs to another edition', { status: 409 });
      await this.env.DB.prepare("INSERT INTO announcements (id,edition_id,title,body,created_at) VALUES (?,?,?,?,?) " +
        "ON CONFLICT(id) DO UPDATE SET title=excluded.title, body=excluded.body")
        .bind(id, ed.id, String(b.title), b.body || null, Date.now()).run();
      await this.audit(actor, 'announcements.upsert', 'announcement', id, null, { title: b.title }, b.reason);
      this.state.waitUntil(this.pushNotify('announcement', String(b.title), b.body ? String(b.body).slice(0, 140) : 'OUTR GSS announcement'));
      return Response.json({ ok: true, id });
    }

    if (sub === 'match-review' && request.method === 'POST') {
      if (!String(b.reason || '').trim()) return new Response('audit reason required', { status: 400 });
      const m = await this.env.DB.prepare("SELECT * FROM matches WHERE id=? AND edition_id=? AND deleted=0").bind(b.match_id, ed.id).first();
      if (!m) return new Response('no such match', { status: 404 });
      const upd = { approved: m.approved, published: m.published, potm: m.potm, fixture_id: m.fixture_id };
      if (b.approved === 0 || b.approved === 1) upd.approved = b.approved;
      if (b.published === 0 || b.published === 1) upd.published = b.published;
      if (typeof b.potm === 'string') {
        if(b.potm.trim() && b.award_override!==true)return new Response('Use formula award publishing, or explicitly confirm an audited award override',{status:409});
        upd.potm=b.potm.trim();
      }
      if (typeof b.fixture_id === 'string') upd.fixture_id = b.fixture_id;
      await this.env.DB.prepare("UPDATE matches SET approved=?, published=?, potm=?, fixture_id=? WHERE id=?")
        .bind(upd.approved, upd.published, upd.potm, upd.fixture_id, b.match_id).run();
      await this.audit(actor, 'match.review', 'match', b.match_id, { approved: m.approved, published: m.published }, upd, b.reason);
      if (upd.approved === 1 && m.approved !== 1) {
        let rsTids = null;
        try {
          const rsState = JSON.parse(m.state_json || '{}');
          const rsNames = Array.isArray(rsState.teams) ? rsState.teams.map(function (t) { return t && t.name; }).filter(Boolean) : [];
          rsTids = await this.teamIdsForNames(rsNames, m.edition_id);
        } catch (e) {}
        this.state.waitUntil(this.pushNotify('match', 'Result: ' + (m.result || (m.sport + ' match finished')), 'Approved official result', rsTids));
      }
      return Response.json({ ok: true });
    }
    if (sub === 'match-correct' && request.method === 'POST') {
      /* items 98/101: apply an approved scoring correction to a completed cricket match.
         Delivery-level patch only; the original delivery is preserved verbatim in
         inn.corrections (same rule as in-scorer edits - corrections are logged, never
         silent overwrites). A patch that would change the recorded outcome is refused:
         that needs a full review, not a delivery edit. Figures/scorecard are re-derived
         from the corrected deliveries by re-running the archival pipeline. */
      if (!String(b.reason || '').trim()) return new Response('audit reason required', { status: 400 });
      const m = await this.env.DB.prepare("SELECT * FROM matches WHERE id=? AND edition_id=? AND deleted=0").bind(b.match_id, ed.id).first();
      if (!m) return new Response('no such match', { status: 404 });
      if (m.sport !== 'cricket') return new Response('delivery correction supports cricket matches only - for board sports, remove the result card and add the corrected one', { status: 400 });
      let corrRec = null;
      if (b.correction_id) {
        corrRec = await this.state.storage.get('corr:' + String(b.correction_id));
        if (!corrRec) return new Response('no such correction request', { status: 404 });
        if ((corrRec.sport + ':' + corrRec.matchId) !== m.id) return new Response('that request is for a different match', { status: 400 });
        if (corrRec.status !== 'approved' && corrRec.status !== 'applied') return new Response('only an approved correction request can be applied', { status: 409 });
      }
      let st = null;
      try { st = JSON.parse(m.state_json || '{}'); } catch (e) {}
      if (!st || !Array.isArray(st.innings) || !Array.isArray(st.teams)) return new Response('match state is not editable', { status: 400 });
      const innN = parseInt(b.innings, 10), delN = parseInt(b.delivery, 10);
      const playable = st.innings.filter(function (i2) { return !i2.superOver; });
      if (!Number.isInteger(innN) || innN < 1 || innN > playable.length) return new Response('no such innings', { status: 400 });
      const inn = playable[innN - 1];
      if (!Array.isArray(inn.deliveries) || !Number.isInteger(delN) || delN < 1 || delN > inn.deliveries.length) return new Response('no such delivery', { status: 400 });
      const p = (b.patch && typeof b.patch === 'object') ? b.patch : {};
      const norm = function (v) { return (v === undefined || v === null || v === '') ? null : v; };
      const pBat = norm(p.batRuns), pExtraRuns = norm(p.extraRuns);
      const pExtraType = (typeof p.extraType === 'string' && p.extraType !== '') ? p.extraType : null;
      const pWicket = (typeof p.wicket === 'string' && p.wicket !== '') ? p.wicket : null;
      if (pBat === null && pExtraRuns === null && pExtraType === null && pWicket === null) return new Response('nothing to change', { status: 400 });
      const EXTRAS = ['none', 'wide', 'noball', 'bye', 'legbye', 'penalty'];
      if (pExtraType !== null && EXTRAS.indexOf(pExtraType) === -1) return new Response('bad extra type', { status: 400 });
      const d = inn.deliveries[delN - 1];
      const original = JSON.parse(JSON.stringify(d));
      if (pBat !== null) { const v = parseInt(pBat, 10); if (!(v >= 0 && v <= 6)) return new Response('bad runs', { status: 400 }); d.batRuns = v; }
      if (pExtraRuns !== null) { const v2 = parseInt(pExtraRuns, 10); if (!(v2 >= 0 && v2 <= 6)) return new Response('bad extra runs', { status: 400 }); d.extraRuns = v2; }
      if (pExtraType !== null) { if (pExtraType === 'none') { delete d.extraType; d.extraRuns = 0; } else d.extraType = pExtraType; }
      /* dismissal types needing details this control cannot record (run out needs the
         dismissed batter; it may not be the striker) are refused, never misattributed */
      const WKT_OK = ['bowled', 'caught', 'lbw', 'stumped', 'hit wicket', 'retired hurt', 'retired out', 'obstructing the field', 'timed out', 'hit the ball twice', 'handled the ball'];
      if (pWicket !== null && pWicket !== 'none' && WKT_OK.indexOf(pWicket) === -1) return new Response('that dismissal needs details this control cannot record (e.g. run out needs the dismissed batter) - use a fuller review', { status: 400 });
      if (pWicket !== null) { if (pWicket === 'none') { delete d.wicket; } else d.wicket = { type: pWicket, batsmanOut: d.striker }; }
      d.edited = true;
      if (!Array.isArray(inn.corrections)) inn.corrections = [];
      inn.corrections.push({ at: Date.now(), by: actor, reason: String(b.reason).trim(), original: original });
      /* result consistency from the corrected deliveries (engine margin formats) */
      const totals = playable.slice(0, 2).map(function (i2) {
        let runs = 0, wkts = 0;
        for (const dd of (i2.deliveries || [])) { runs += (dd.batRuns || 0) + (dd.extraRuns || 0); if (dd.wicket) wkts++; }
        return { runs: runs, wkts: wkts };
      });
      const r = st.result || null;
      if (r && playable.length >= 2 && totals.length >= 2) {
        const t1 = totals[0], t2 = totals[1];
        const pps = (st.config && st.config.playersPerSide) || 11;
        if (r.type === 'tie') {
          if (t1.runs !== t2.runs) return new Response('that correction breaks the recorded tie - an outcome change needs a full review, not a delivery edit', { status: 409 });
        } else if (r.type === 'chase') {
          if (t2.runs <= t1.runs) return new Response('that correction changes the recorded outcome - an outcome change needs a full review, not a delivery edit', { status: 409 });
          r.margin = String(pps - 1 - t2.wkts) + ' wickets';
        } else if (r.type === 'defend') {
          if (t1.runs <= t2.runs) return new Response('that correction changes the recorded outcome - an outcome change needs a full review, not a delivery edit', { status: 409 });
          r.margin = String(t1.runs - t2.runs) + ' runs';
        }
        /* walkover/forfeit/super-over results are recorded directly, never inferred - untouched */
      }
      await this.persistCompletedMatch(m.id, st);
      const newRow = await this.env.DB.prepare("SELECT result,winner FROM matches WHERE id=?").bind(m.id).first();
      await this.audit(actor, 'match.correct', 'match', m.id,
        { result: m.result, innings: innN, delivery: delN, original: original },
        { result: newRow ? newRow.result : null, patch: { batRuns: pBat, extraRuns: pExtraRuns, extraType: pExtraType, wicket: pWicket }, correction_id: corrRec ? corrRec.id : null }, String(b.reason).trim());
      if (corrRec && corrRec.status !== 'applied') {
        corrRec.status = 'applied'; corrRec.appliedBy = actor; corrRec.appliedAt = Date.now();
        await this.state.storage.put('corr:' + corrRec.id, corrRec);
      }
      if (this.latest.matches && this.latest.matches[m.id]) {
        this.latest.matches[m.id] = { sport: 'cricket', state: st };
        this.latest.serverTime = Date.now();
        await this.state.storage.put('latest', this.latest);
        this.broadcast(JSON.stringify({ type: 'state', data: this.latest }));
      }
      return Response.json({ ok: true, result: newRow ? newRow.result : null });
    }
    if (sub === 'matches' && request.method === 'GET') {
      const rows = await this.env.DB.prepare("SELECT id,sport,result,winner,approved,published,match_type,completed_at,fixture_id,deleted,potm FROM matches WHERE edition_id=? AND deleted=0 ORDER BY completed_at DESC LIMIT 100").bind(ed.id).all();
      return Response.json({ matches: rows.results || [] });
    }
    if (sub === 'match-timeline' && request.method === 'GET') {
      /* item 115: per-match activity timeline (admin ops). Chronological feed of the
         recorded operational events around one match: control changes, handovers,
         corrections requested/resolved, review/approval, corrections applied,
         archival. Source is the audit log (safe metadata projection only - no raw
         old/new payloads), matched on both the plain match id and its sport:key
         live form. */
      const mid = String(url.searchParams.get('match') || '');
      if (!/^[A-Za-z0-9:_-]{1,100}$/.test(mid)) return new Response('bad match id', { status: 400 });
      /* resolve the match inside the AUTHORIZED edition first - the timeline only
         ever reports on a match this caller is entitled to see (wrong edition: 404,
         same as matches/delete). */
      const m = await this.env.DB.prepare("SELECT id,sport,result,completed_at,created_at FROM matches WHERE id=? AND edition_id=?").bind(mid, ed.id).first();
      if (!m) return new Response('no such match', { status: 404 });
      /* exact id forms only: the match id itself and its sport:key live form. A
         suffix/LIKE match could pull in a different sport's same-named match. */
      const rows = await this.env.DB.prepare(
        "SELECT at,actor,action,entity_id,reason FROM audit_log WHERE entity='match' AND (entity_id=? OR entity_id=?) ORDER BY at ASC LIMIT 500"
      ).bind(m.id, m.sport + ':' + m.id).all();
      return Response.json({ match: m.id, record: m, events: rows.results || [] });
    }
    if (sub === 'matches/delete' && request.method === 'POST') {
      if (!String(b.reason || '').trim()) return new Response('audit reason required', { status: 400 });
      const m = await this.env.DB.prepare("SELECT * FROM matches WHERE id=? AND edition_id=?").bind(b.match_id, ed.id).first();
      if (!m) return new Response('no such match', { status: 404 });
      /* soft delete: official records are archived, never hard-deleted; figures and history preserved */
      await this.env.DB.prepare("UPDATE matches SET deleted=1, approved=0, published=0 WHERE id=?").bind(b.match_id).run();
      await this.audit(actor, 'match.archive', 'match', b.match_id, { result: m.result }, null, b.reason);
      return Response.json({ ok: true, archived: true });
    }

    if (sub === 'export' && request.method === 'GET') {
      const rep = await this.buildReport(url, ed);
      if (!rep.ok) return new Response(rep.message, { status: rep.status });
      const type = rep.type, name = rep.name, title = rep.title, rows = rep.rows, emptyNote = rep.emptyNote, flts = rep.flts, sportWhere = rep.sportWhere;
      const format = url.searchParams.get('format') || 'csv';
      const csv = reportCsv;

      await this.audit(actor, 'export', 'export', type + ':' + format + (flts.length ? ' (' + flts.join(',') + ')' : ''), null, null, null);
      const escH = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      if (format === 'xlsx' || format === 'xls') {
        /* Genuine .xlsx: stored-entry zip container with the minimal spreadsheet
           parts, built here - no HTML-renamed-.xls, no format-mismatch warnings. */
        /* first row carries the full report title incl. applied and NOT-applied
           filters, so nothing is silently ignored inside the spreadsheet */
        const bytes = buildXlsx(name, [[title || name], ['']].concat(rows).concat(emptyNote ? [[emptyNote]] : []));
        return new Response(bytes,
          { headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'content-disposition': 'attachment; filename="bijaycup-' + name + '.xlsx"' } });
      }
      if (format === 'pdf') {
        /* genuine PDF download (item 113): same rows as CSV/XLSX, built by
           buildPdf - no browser-print detour. Characters with no WinAnsi form
           are never silently replaced: the export is refused with a visible,
           useful error naming the characters and where they occur. */
        const badCells = pdfUnsupportedCells(rows);
        if (badCells.length) {
          return new Response(buildPdfRefusalHtml(badCells, rows),
            { status: 422, headers: { 'content-type': 'text/html; charset=utf-8' } });
        }
        const generated = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
        const EMPTY_NOTES = { points: 'No approved pool matches yet.', results: 'No approved results yet.', fixtures: 'No fixtures scheduled yet.', players: 'No players registered yet.', summary: 'No data yet.', batting: 'No approved batting figures yet.', bowling: 'No approved bowling figures yet.', scorecards: 'No scorecards yet.', activity: 'No recorded activity yet.', audit: 'No audit entries yet.' };
        const bytes = buildPdf('OUTR GSS - ' + (title || name), ed.name + (sportWhere ? ' · sport: ' + sportWhere : '') + ' · generated ' + generated + ' IST', rows, emptyNote || EMPTY_NOTES[type] || '(no rows)');
        return new Response(bytes,
          { headers: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="bijaycup-' + name + '.pdf"' } });
      }
      if (format === 'print') {
        /* print-ready report page: the browser's Print / Save as PDF is the PDF path */
        const generated = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
        const html = buildPrintHtml(title || name, ed.name, sportWhere, generated, rows, emptyNote);
        return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      return new Response('# ' + title + (emptyNote ? '\n# ' + emptyNote : '') + '\n' + csv(rows), { headers: { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="bijaycup-' + name + '.csv"' } });
    }

    if (sub === 'report-preview' && request.method === 'GET') {
      /* item 112: additive JSON preview for the dedicated Reports centre. Same
         admin/master gate as export (same block; managers excluded via
         MANAGER_SUBS) and the same buildReport queries/filters/APPLIES
         semantics. Unlike export it writes NO audit row - a preview is a read.
         Scope validation the export's silent semantics never had (preview-only;
         the export contract is untouched): unknown sport rejected; filters the
         report applies are existence-checked EXACTLY (team/player by exact
         case-insensitive name, match by exact id), with partial-match counts
         disclosed in the rejection; inapplicable filters are never validated,
         only disclosed as ignored. Row counts are honest about pre-existing
         report caps (activity LIMIT 500, audit LIMIT 1000 - the same caps the
         download has always had). Malformed recorded result text is flagged,
         never altered. */
      const PREVIEW_LIMIT = 200;
      const ROW_CAPS = { activity: 500, audit: 1000 };
      const rep = await this.buildReport(url, ed);
      if (!rep.ok) return Response.json({ ok: false, error: 'bad-request', message: rep.message }, { status: rep.status });
      const sportRaw = String(url.searchParams.get('sport') || '').toLowerCase().trim();
      const teamRaw = String(url.searchParams.get('team') || '').trim();
      const playerRaw = String(url.searchParams.get('player') || '').trim();
      const matchRaw = String(url.searchParams.get('match') || '').trim();
      const applies = REPORT_APPLIES[rep.type];
      /* literal-substring probe helper: % and _ are escaped so a typed filter
         can never widen into a SQL wildcard search */
      const escLike = (s) => s.toLowerCase().replace(/[\\%_]/g, (c) => '\\' + c);
      const probes = { sportKnown: !sportRaw || !!rep.sportWhere };
      if (teamRaw && applies.indexOf('team') !== -1) {
        const ex = (await this.env.DB.prepare("SELECT sport FROM teams WHERE edition_id=? AND lower(name)=?").bind(ed.id, teamRaw.toLowerCase()).all()).results || [];
        const sub = await this.env.DB.prepare("SELECT COUNT(*) n FROM teams WHERE edition_id=? AND lower(name) LIKE ? ESCAPE '\\'").bind(ed.id, '%' + escLike(teamRaw) + '%').first();
        probes.team = { exact: ex.length, partial: ex.length ? 0 : (sub.n || 0), overlap: ex.length ? Math.max(0, (sub.n || 0) - ex.length) : 0, sports: ex.map(t => t.sport) };
      }
      if (playerRaw && applies.indexOf('player') !== -1) {
        const ex = (await this.env.DB.prepare("SELECT id FROM players WHERE edition_id=? AND lower(name)=?").bind(ed.id, playerRaw.toLowerCase()).all()).results || [];
        const sub = await this.env.DB.prepare("SELECT COUNT(*) n FROM players WHERE edition_id=? AND lower(name) LIKE ? ESCAPE '\\'").bind(ed.id, '%' + escLike(playerRaw) + '%').first();
        probes.player = { exact: ex.length, partial: ex.length ? 0 : (sub.n || 0), overlap: ex.length ? Math.max(0, (sub.n || 0) - ex.length) : 0 };
      }
      if (matchRaw && applies.indexOf('match') !== -1) {
        const ex = (await this.env.DB.prepare("SELECT sport FROM matches WHERE edition_id=? AND deleted=0 AND lower(id)=?").bind(ed.id, matchRaw.toLowerCase()).all()).results || [];
        const sub = await this.env.DB.prepare("SELECT COUNT(*) n FROM matches WHERE edition_id=? AND deleted=0 AND lower(id) LIKE ? ESCAPE '\\'").bind(ed.id, '%' + escLike(matchRaw) + '%').first();
        probes.match = { exact: ex.length, partial: ex.length ? 0 : (sub.n || 0), overlap: ex.length ? Math.max(0, (sub.n || 0) - ex.length) : 0, sports: ex.map(m => m.sport) };
      }
      const decision = previewFilterDecision({ sport: sportRaw, team: teamRaw, player: playerRaw, match: matchRaw }, probes);
      if (decision.reject) return Response.json({ ok: false, error: decision.reject.error, message: decision.reject.message }, { status: decision.reject.status });
      const warnings = decision.warnings;
      const malformed = malformedResultRows(rep.rows[0], rep.rows.slice(1));
      if (malformed) warnings.push(malformed + ' result row(s) contain malformed recorded text (e.g. "? won by undefined") - shown exactly as recorded, not as a valid result');
      const bodyRows = rep.rows.slice(1);
      const cap = ROW_CAPS[rep.type] || null;
      const capped = cap !== null && bodyRows.length >= cap;
      return Response.json({ ok: true, type: rep.type, title: rep.title, columns: rep.rows[0], rows: bodyRows.slice(0, PREVIEW_LIMIT), total: bodyRows.length, truncated: bodyRows.length > PREVIEW_LIMIT, rowCap: cap, capped: capped, emptyNote: rep.emptyNote, applied: rep.applied, ignored: rep.ignored, warnings: warnings });
    }

    if (sub === 'command-centre' && request.method === 'GET') {
      /* item 94 (remainder): READ-ONLY operations command centre. Every field is a
         projection of recorded data - fixtures, checkpoints, scoring leases, matches,
         control records. Nothing is inferred: where the platform records no signal
         (per-scorer connectivity heartbeats, display-screen state, rain/delay events)
         the section says so instead of fabricating a status. Same admin/master gate
         as ops-report; managers excluded by MANAGER_SUBS. */
      const now = Date.now();
      const fxRows = (await this.env.DB.prepare("SELECT id,sport,label,venue_area,status,starts_at,team_a,team_b FROM fixtures WHERE edition_id=? AND deleted=0").bind(ed.id).all()).results || [];
      const cps = (await this.env.DB.prepare("SELECT match_key,sport,rev,updated_at FROM live_checkpoints").all()).results || [];
      const cpByKey = new Map();
      cps.forEach(function (c) { cpByKey.set(c.match_key, c); });
      /* fixture lookup INCLUDING deleted rows and other tournaments: a lease or
         control naming a deleted fixture is excluded accurately, never mislabelled
         as belonging to another tournament */
      const fxAll = Object.create(null);
      ((await this.env.DB.prepare("SELECT id,edition_id,deleted,label FROM fixtures").all()).results || []).forEach(function (f) { fxAll[f.id] = f; });
      /* scoring leases from DO storage. A HELD lease names its scorer (owner string).
         owner-null records are rehydration/handover fencing metadata (owner:null,
         since:0) - historical records, never an active scorer. */
      const heldLeases = [];
      (await this.state.storage.list({ prefix: 'meta:' })).forEach(function (m, k) {
        const owner = (m && typeof m.owner === 'string' && m.owner) ? m.owner : null;
        if (!owner) return;
        heldLeases.push({ match: k.slice(5), owner: owner,
          since: (m && typeof m.since === 'number') ? m.since : 0,
          fixtureId: (m && typeof m.fixtureId === 'string' && m.fixtureId) ? m.fixtureId : null,
          editionId: (m && typeof m.editionId === 'string' && m.editionId) ? m.editionId : null });
      });
      /* scope held leases to the selected tournament via the fixture link or the
         recorded edition; every exclusion lands in an accurately named bucket */
      const leasesNotShown = { other_tournaments: 0, fixture_deleted_or_unknown: 0, tournament_not_recorded: 0 };
      const heartbeats=await this.state.storage.list({prefix:'heartbeat:'});
      const scorers = [];
      const heldByFixture = new Map();
      heldLeases.forEach(function (l) {
        let inEd = null;
        if (l.fixtureId) {
          const fx = fxAll[l.fixtureId];
          if (!fx || fx.deleted) { leasesNotShown.fixture_deleted_or_unknown++; return; }
          inEd = (fx.edition_id === ed.id);
        } else if (l.editionId) {
          inEd = (l.editionId === ed.id);
        }
        if (inEd === false) { leasesNotShown.other_tournaments++; return; }
        if (inEd === null) { leasesNotShown.tournament_not_recorded++; return; }
        if (l.fixtureId) { const arr = heldByFixture.get(l.fixtureId) || []; arr.push(l); heldByFixture.set(l.fixtureId, arr); }
        const cp = cpByKey.get(l.match) || null;
        const hb=heartbeats.get('heartbeat:'+l.match);const heartbeatAt=hb&&hb.owner===l.owner&&hb.since===l.since&&typeof hb.at==='number'?hb.at:null;
        scorers.push({ scorer: l.owner,heartbeat_at:heartbeatAt,heartbeat_age_seconds:heartbeatAt===null?null:Math.max(0,Math.round((now-heartbeatAt)/1000)), match: l.match, lock_since: l.since,
          last_activity_at: cp ? cp.updated_at : null,
          activity_age_seconds: cp ? Math.max(0, Math.round((now - cp.updated_at) / 1000)) : null,
          activity_state: cp ? 'last scoring activity recorded' : 'no scoring activity recorded' });
      });
      /* playing areas: every recorded venue_area with its fixture states */
      const areaMap = new Map();
      fxRows.forEach(function (f) {
        const a = f.venue_area || '(no playing area recorded)';
        if (!areaMap.has(a)) areaMap.set(a, { area: f.venue_area || null, fixtures: 0, upcoming: 0, live: 0, completed: 0, other: 0 });
        const am = areaMap.get(a);
        am.fixtures++;
        if (f.status === 'upcoming') am.upcoming++;
        else if (f.status === 'live') am.live++;
        else if (f.status === 'completed') am.completed++;
        else am.other++;
      });
      const areas = Array.from(areaMap.keys()).sort().map(function (k) { return areaMap.get(k); });
      /* live matches: fixture marked live + its recorded scoring state, if any.
         More than one held lease for the same fixture is ambiguous - never pick
         one arbitrarily; say so and list each lease under Active scorers. */
      const liveMatches = fxRows.filter(function (f) { return f.status === 'live'; }).map(function (f) {
        const leases = heldByFixture.get(f.id) || [];
        const lock = leases.length === 1 ? leases[0] : null;
        const cp = lock ? cpByKey.get(lock.match) : null;
        return { fixture: f.id, sport: f.sport, label: f.label || null, area: f.venue_area || null,
          scorer: lock ? lock.owner : null,
          scoring: (lock && cp) ? { match: lock.match, rev: cp.rev, last_activity_at: cp.updated_at, activity_age_seconds: Math.max(0, Math.round((now - cp.updated_at) / 1000)) } : null,
          scoring_state: leases.length > 1 ? 'multiple scorer leases recorded - each is listed under Active scorers' : (cp ? 'recording' : (lock ? 'no scoring data recorded' : 'no scorer lease recorded')) };
      });
      /* delays: only what the records support - a fixture whose scheduled start has
         passed but is still marked upcoming. Rain/delay events are not recorded
         anywhere on the platform, so none can be shown. */
      const unstarted = fxRows.filter(function (f) { return f.status === 'upcoming' && f.starts_at && f.starts_at < now; })
        .map(function (f) { return { fixture: f.id, sport: f.sport, label: f.label || null, area: f.venue_area || null, scheduled_at: f.starts_at, minutes_past_schedule: Math.round((now - f.starts_at) / 60000) }; });
      /* upcoming fixtures, next 24h by scheduled time */
      const upcoming = fxRows.filter(function (f) { return f.status === 'upcoming' && f.starts_at && f.starts_at >= now && f.starts_at < now + 24 * 3600 * 1000; })
        .sort(function (a, b) { return a.starts_at - b.starts_at; })
        .map(function (f) { return { fixture: f.id, sport: f.sport, label: f.label || null, area: f.venue_area || null, scheduled_at: f.starts_at }; });
      /* pending result approvals: real total counted separately from the capped list */
      const pendTotalRow = await this.env.DB.prepare("SELECT COUNT(*) n FROM matches WHERE edition_id=? AND approved=0 AND deleted=0").bind(ed.id).first();
      const pendTotal = (pendTotalRow && typeof pendTotalRow.n === 'number') ? pendTotalRow.n : 0;
      const pendRows = (await this.env.DB.prepare("SELECT id,sport,result,completed_at FROM matches WHERE edition_id=? AND approved=0 AND deleted=0 ORDER BY completed_at DESC LIMIT 50").bind(ed.id).all()).results || [];
      /* emergency controls in force. Values are the plain strings 'paused'/'locked'
         written by the match-control route; anything else is an unreadable record -
         counted, never rendered. Scope is resolved against real records: a control
         naming another tournament's match, or a deleted/unknown match or fixture,
         is counted as excluded - never shown as this tournament's emergency. The
         platform-wide control (mctl:GLOBAL) suspends every tournament's scoring,
         so it is labelled platform-wide, not this tournament's own. */
      const controls = { platform: null, matches: [], resultsBoards: [], notShown: { other_tournaments: 0, fixture_deleted_or_unknown: 0, unreadable_records: 0 } };
      const mctlAll = await this.state.storage.list({ prefix: 'mctl:' });
      for (const [k, v] of mctlAll) {
        const key = k.slice(5);
        if (v !== 'paused' && v !== 'locked') { controls.notShown.unreadable_records++; continue; }
        if (key === 'GLOBAL') { controls.platform = v; continue; }
        /* results-board keys (results:carrom / results:chess) are written through
           the same match-control route with the board as the target and read by the
           result-entry gate with no edition anywhere in key or value: they are
           platform-wide by sport board, so they list under every selected
           tournament - the UI labels them platform-wide, never this tournament's
           own emergency */
        if (key.indexOf('results:') === 0) { controls.resultsBoards.push({ board: key.slice(8), control: v }); continue; }
        let mEd = null, mKnown = false, mLabel = null;
        const meta = await this.state.storage.get('meta:' + key);
        if (meta && typeof meta.fixtureId === 'string' && meta.fixtureId) {
          const fx = fxAll[meta.fixtureId];
          if (fx && !fx.deleted) { mKnown = true; mEd = fx.edition_id; mLabel = fx.label || null; }
        }
        if (!mKnown) {
          /* match keys are the full "sport:innerid" string - matches.id carries the
             same prefix, so the whole key is the lookup id */
          const mrow = key.indexOf(':') > 0 ? await this.env.DB.prepare("SELECT edition_id,deleted FROM matches WHERE id=?").bind(key).first() : null;
          if (mrow && !mrow.deleted) { mKnown = true; mEd = mrow.edition_id; }
        }
        if (!mKnown) { controls.notShown.fixture_deleted_or_unknown++; continue; }
        if (mEd !== ed.id) { controls.notShown.other_tournaments++; continue; }
        controls.matches.push({ match: key, control: v, label: mLabel });
      }
      const incidentRows=(await this.env.DB.prepare("SELECT entity_id,at,actor,new_val FROM audit_log WHERE entity='incident' AND id IN (SELECT MAX(id) FROM audit_log WHERE entity='incident' GROUP BY entity_id) ORDER BY at DESC LIMIT 500").all()).results||[];
      const incidentProjection=projectIncidents(incidentRows),incidents=incidentProjection.filter(r=>!r.unreadable&&r.edition_id===ed.id);
      return Response.json({
        incidents:{records:incidents,platform_limit:500,unreadable:incidentProjection.filter(r=>r.unreadable).length},
        generated_at: now,
        edition: { id: ed.id, name: ed.name },
        areas: areas,
        liveMatches: liveMatches,
        scorers: scorers,
        scorerLeasesNotShown: leasesNotShown,
        delays: { unstarted: unstarted, recorded_delay_events: 'manual incident/delay reports listed separately; no automatic cause detection' },
        upcoming: upcoming,
        pendingApprovals: { total: pendTotal, shown: pendRows.length, capped_at: 50, matches: pendRows },
        controls: controls,
        notRecorded: ['display-screen status (no display screens are registered)', 'automatic rain/delay detection', 'per-area display assignments']
      });
    }

    if(sub==='incidents'&&request.method==='POST'){
      const error=validateIncident(b);if(error)return new Response(error,{status:400});
      let fixture=null;if(b.fixture_id){fixture=await this.env.DB.prepare('SELECT id,label,sport FROM fixtures WHERE id=? AND edition_id=? AND deleted=0').bind(b.fixture_id,ed.id).first();if(!fixture)return new Response('Choose a fixture in this tournament',{status:400});}
      const id='incident-'+Date.now().toString(36)+rand(4);
      const record={version:1,edition_id:ed.id,kind:b.kind,note:b.note.trim(),status:'open',fixture_id:fixture?fixture.id:null,fixture_label:fixture?(fixture.label||fixture.sport+' '+fixture.id):null,started_at:Date.now()};
      await this.audit(actor,'incident.recorded','incident',id,null,record,b.note.trim());
      return Response.json({ok:true,id});
    }
    if(sub==='incidents/resolve'&&request.method==='POST'){
      if(typeof b.id!=='string'||typeof b.note!=='string'||b.note.trim().length<5||b.note.trim().length>1000)return new Response('Incident and resolution note of 5 to 1000 characters required',{status:400});
      const row=await this.env.DB.prepare("SELECT entity_id,at,actor,new_val FROM audit_log WHERE entity='incident' AND entity_id=? AND action IN ('incident.recorded','incident.resolved') ORDER BY id DESC LIMIT 1").bind(b.id).first();
      const projected=row&&projectIncidents([row])[0];if(!projected||projected.unreadable||projected.edition_id!==ed.id)return new Response('No readable incident in this tournament',{status:404});
      if(projected.status!=='open')return new Response('Incident is already resolved',{status:409});
      const record=JSON.parse(row.new_val);record.status='resolved';record.note=record.note+'\nResolution: '+b.note.trim();
      await this.audit(actor,'incident.resolved','incident',b.id,JSON.parse(row.new_val),record,b.note.trim());
      return Response.json({ok:true});
    }
    if(sub==='incidents'&&request.method==='GET'){
      const rows=(await this.env.DB.prepare("SELECT entity_id,at,actor,new_val FROM audit_log WHERE entity='incident' AND id IN (SELECT MAX(id) FROM audit_log WHERE entity='incident' GROUP BY entity_id) ORDER BY at DESC LIMIT 500").all()).results||[];
      const projected=projectIncidents(rows);const inEd=projected.filter(r=>!r.unreadable&&r.edition_id===ed.id);
      return Response.json({incidents:inEd,unreadable:projected.filter(r=>r.unreadable).length,limit:500,scope:'Latest 500 incident records across the platform, then filtered to this tournament. Manual reports only.'});
    }
    if(sub==='scoring-activity'&&request.method==='GET'){
      const rows=(await this.env.DB.prepare('SELECT match_key,sport,actor,lease_since,first_at,last_at,accepted_updates FROM scoring_activity WHERE edition_id=? ORDER BY last_at DESC LIMIT 200').bind(ed.id).all()).results||[];
      return Response.json({sessions:rows,limit:200,scope:'Latest 200 observed scoring lease intervals in this tournament, recorded since this feature was installed. First/last are accepted snapshot times, not time worked or continuous connectivity. Updates are accepted snapshots, not balls. Result-entry boards and legacy unscoped scores are excluded. Recording failure is shown in system errors; this report is not a complete scoring audit.'});
    }
    if (sub === 'ops-report' && request.method === 'GET') {
      /* item 132 (option A): read-only operational report over the change history.
         Covers ONLY recorded administrative actions, pauses/locks and corrections.
         Per-ball scoring activity, scoring-session durations, rain/delay events and
         incidents are not recorded anywhere, so they are not inferred or shown here.
         Same admin/master gate and platform-wide audit scope as the existing
         History view (sub 'audit'); managers are excluded by MANAGER_SUBS.
         Projections are purpose-limited: control rows expose only the extracted
         control transition (never raw old_val/new_val JSON), corrections expose
         action/target/actor/reason only. Malformed historical JSON is surfaced as
         an unreadable marker, never guessed. */
      const ctlRows = (await this.env.DB.prepare("SELECT at,actor,entity,entity_id,old_val,new_val,reason FROM audit_log WHERE action='match.control' ORDER BY at DESC LIMIT 100").all()).results || [];
      const ctl = ctlRows.map((c) => {
        const p = opsControlValue(c.old_val), n = opsControlValue(c.new_val);
        return { at: c.at, actor: c.actor, entity: c.entity, entity_id: c.entity_id, prev_control: p.control, next_control: n.control, prev_unreadable: p.unreadable, next_unreadable: n.unreadable, reason: c.reason };
      });
      const corr = await this.env.DB.prepare("SELECT at,actor,action,entity,entity_id,reason FROM audit_log WHERE action IN ('match.correct','match.review','match.master-override','points.adjust') OR action LIKE 'correction.%' ORDER BY at DESC LIMIT 100").all();
      const byActor = await this.env.DB.prepare("SELECT actor, COUNT(*) AS actions, MAX(at) AS last_at FROM audit_log GROUP BY actor ORDER BY actions DESC LIMIT 50").all();
      const tot = await this.env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log").first();
      return Response.json({ caps: { sections: 100, operators: 50 }, total: (tot && tot.n) || 0, controls: ctl, corrections: corr.results || [], byActor: byActor.results || [] });
    }
    if(sub==='rebuild-check'&&request.method==='GET'){
      const key=url.searchParams.get('match')||'';if(!key||key.length>200)return new Response('Exact match key required',{status:400});
      // Selected tournament binding is established through current fixture or explicit state edition.
      let source=null,state=null,sport=null;const live=this.latest&&this.latest.matches;
      if(live&&Object.prototype.hasOwnProperty.call(live,key)){source='live';state=live[key]&&live[key].state;sport=live[key]&&live[key].sport;}
      if(!source){const cp=await this.env.DB.prepare('SELECT sport,state FROM live_checkpoints WHERE match_key=?').bind(key).first();if(cp){source='checkpoint';sport=cp.sport;try{state=JSON.parse(cp.state)}catch{}}}
      if(!source){const row=await this.env.DB.prepare('SELECT sport,state_json,edition_id FROM matches WHERE id=? AND deleted=0').bind(key).first();if(row){if(row.edition_id!==ed.id)return new Response('Match not in selected tournament',{status:404});source='archive';sport=row.sport;try{state=JSON.parse(row.state_json)}catch{}}}
      if(!source)return new Response('No stored match',{status:404});
      if(!state||typeof state!=='object'||Array.isArray(state))return Response.json({source,verdict:'unverifiable',reasons:['Stored source is not object-form state. No fallback to older data.']});
      let eid=state.editionId;if(state.fixtureId){const fx=await this.env.DB.prepare('SELECT edition_id FROM fixtures WHERE id=? AND deleted=0').bind(state.fixtureId).first();eid=fx&&fx.edition_id;}
      if(source!=='archive'&&eid!==ed.id)return Response.json({source,verdict:'unverifiable',reasons:['Match tournament cannot be bound to the selected tournament.']});
      if(sport!=='cricket')return Response.json({source,verdict:'uncovered',reasons:['This verifier covers cricket derived-state checks only; no other sport recovery claim.']});
      let verdict;try{verdict=CricketRebuild.verifyMatch(state)}catch(e){verdict={verdict:'unverifiable',reasons:['Verifier cannot process this record.']};}
      return Response.json({source,match:key,...verdict,note:'Read-only comparison. No result, checkpoint or live score changed. A matching subset is not complete event recovery.'});
    }
    if (sub === 'audit' && request.method === 'GET') {
      const lim = Math.min(500, parseInt(url.searchParams.get('limit') || '100', 10));
      const rows = await this.env.DB.prepare("SELECT * FROM audit_log ORDER BY at DESC LIMIT ?").bind(lim).all();
      return Response.json({ audit: rows.results || [] });
    }

    return new Response('not found', { status: 404 });
  }

  /* ---------- public read API (/api/public/*) : no auth ---------- */
  async handlePublic(url, request) {
    const sub = url.pathname.slice('/api/public/'.length);
    /* archive access: read-only endpoints accept ?edition=<id> for any edition
       (active or archived). Writes (poll votes) stay bound to the active edition. */
    let ed;
    const edParam = url.searchParams.get('edition');
    if (edParam) {
      ed = await this.env.DB.prepare("SELECT * FROM editions WHERE id=?").bind(edParam).first();
      if (!ed) return new Response('no such edition', { status: 404 });
    } else {
      ed = await this.ensureEdition();
    }
    const cfg = this.cfgOf(ed);

    /* spectator gate: live scores are for registered students and teachers.
       Any signed-in role may read; anonymous gets a login prompt. */
    const gr = await this.roleOf(request);
    if (!gr.role || gr.role === 'pending') return Response.json({ login: true }, { status: 401 });

    if(sub==='community-policy')return Response.json(COMMUNITY_POLICY);

    if (sub === 'weather') {
      /* item 29: match-day weather for planning. City-area Bhubaneswar forecast
         (OUTR campus is in Ghatikia, Kalinga Nagar) - deliberately NOT sold as
         exact ground conditions; the response carries an honest precision label.
         Cached 30 minutes; on provider failure the last cached payload is served
         flagged stale, else an explicit unavailable card (UI hides it). */
      const cache = await this.state.storage.get('weather:v1');
      if (cache && Date.now() - cache.at < 30 * 60 * 1000) return Response.json(cache.payload);
      const wcode = { 0: 'clear sky', 1: 'mainly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'rime fog', 51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'freezing rain', 67: 'heavy freezing rain', 71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains', 80: 'light showers', 81: 'showers', 82: 'heavy showers', 95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'thunderstorm with heavy hail' };
      try {
        const om = await fetch('https://api.open-meteo.com/v1/forecast?latitude=20.2961&longitude=85.8245&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=Asia%2FKolkata&forecast_days=2');
        if (!om.ok) throw new Error('open-meteo ' + om.status);
        const w = await om.json();
        const payload = { available: true, place: 'Bhubaneswar area (OUTR campus, Ghatikia)', precision: 'city-area forecast, not exact ground conditions', fetchedAt: Date.now(),
          current: { tempC: w.current.temperature_2m, humidityPct: w.current.relative_humidity_2m, condition: wcode[w.current.weather_code] || ('weather code ' + w.current.weather_code), windKmh: w.current.wind_speed_10m },
          today: { highC: w.daily.temperature_2m_max[0], lowC: w.daily.temperature_2m_min[0], rainChancePct: w.daily.precipitation_probability_max[0] },
          tomorrow: { highC: w.daily.temperature_2m_max[1], lowC: w.daily.temperature_2m_min[1], rainChancePct: w.daily.precipitation_probability_max[1] } };
        await this.state.storage.put('weather:v1', { at: Date.now(), payload });
        return Response.json(payload);
      } catch (e) {
        if (cache) return Response.json(Object.assign({}, cache.payload, { stale: true }));
        return Response.json({ available: false, place: 'Bhubaneswar area (OUTR campus, Ghatikia)' });
      }
    }

    if (sub === 'editions') {
      const rows = await this.env.DB.prepare("SELECT id,name,year,status,config,created_at FROM editions ORDER BY year DESC, created_at DESC").all();
      const cur = await this.env.DB.prepare("SELECT body FROM platform_settings WHERE key='current_tournament'").first();
      let curId = cur ? cur.body : null;
      if (!curId) { const f = await this.env.DB.prepare("SELECT id FROM editions WHERE status='active' ORDER BY created_at LIMIT 1").first(); curId = f ? f.id : null; }
      return Response.json({ editions: (rows.results || []).map(e => {
        /* expose ONLY the rain-rules config (organizer-set, match-affecting): scorers must see
           the method + G50 to apply them; the rest of config stays server-side */
        let dls = null;
        try { const c = JSON.parse(e.config || '{}'); if (c.dls && c.dls.enabled) dls = { enabled: true, g50: (typeof c.dls.g50 === 'number' ? c.dls.g50 : null), method: 'D/L Standard Edition' }; } catch (err) {}
        /* sportRules: organizer-set per-sport rule DEFAULTS for scorer setup prefill
           (same match-affecting organizer config category as the rain rules above) */
        let rules = null;
        try { const c2 = JSON.parse(e.config || '{}'); const vr2 = validSportRules(c2.sportRules || null); rules = vr2.ok ? vr2.rules : null; } catch (err2) {}
        return { id: e.id, name: e.name, year: e.year, status: e.status, is_default: curId ? e.id === curId : false, dls, rules };
      }) });
    }

    if (sub === 'bootstrap') {
      const teams = await this.env.DB.prepare("SELECT id,name,short_name,logo,pool,sport FROM teams WHERE edition_id=? ORDER BY pool,name").bind(ed.id).all();
      const ann = await this.env.DB.prepare("SELECT id,title,body,created_at FROM announcements WHERE edition_id=? ORDER BY created_at DESC LIMIT 20").bind(ed.id).all();
      const fx = await this.env.DB.prepare("SELECT id,sport,team_a,team_b,label,stage,pool,starts_at,date_label,venue_area,status FROM fixtures WHERE edition_id=? AND deleted=0 ORDER BY CASE WHEN starts_at IS NULL THEN 1 ELSE 0 END, starts_at LIMIT 100").bind(ed.id).all();
      /* ?edition=<the current edition> is the live view, not an archive: say so
         explicitly so the client does not have to guess from the URL */
      const curEd = edParam ? await this.ensureEdition() : ed;
      return Response.json({ edition: { id: ed.id, name: ed.name, year: ed.year, status: ed.status, is_current: ed.id === curEd.id }, teams: (teams.results||[]).map(t=>({...t,withdrawn:(cfg.withdrawnTeams||[]).includes(t.id)})), announcements: ann.results || [], fixtures: fx.results || [] });
    }

    if (sub === 'polls') {
      const accountVoter=eligibleVoter(gr)?await this.sha256hex('registered-voter:'+gr.user.profile.kind+':'+gr.user.username):null;
      const since = Date.now() - 24 * 3600 * 1000;
      const rows = await this.env.DB.prepare("SELECT id,question,options,status,created_at,award_json FROM polls WHERE edition_id=? AND deleted=0 AND (status='open' OR created_at>?) ORDER BY created_at DESC LIMIT 20").bind(ed.id, since).all();
      const out = [];
      for (const p of rows.results || []) {
        const counts = await this.env.DB.prepare("SELECT option_idx, COUNT(*) c FROM poll_votes WHERE poll_id=? GROUP BY option_idx").bind(p.id).all();
        const arr = JSON.parse(p.options).map(function () { return 0; });
        (counts.results || []).forEach(function (r) { if (r.option_idx >= 0 && r.option_idx < arr.length) arr[r.option_idx] = r.c; });
        const mine=accountVoter?await this.env.DB.prepare('SELECT option_idx FROM poll_votes WHERE poll_id=? AND voter=?').bind(p.id,accountVoter).first():null;
        out.push({ id: p.id, question: p.question, options: JSON.parse(p.options), status: p.status, counts: arr,choice:mine?mine.option_idx:null,award:parseAward(p.award_json) });
      }
      return Response.json({ polls: out });
    }
    if (sub === 'predictions') {
      /* item 137: unofficial fan predictions per fixture. Counts only - no
         odds, no prizes, no official standing. One grouped read for the
         edition so the fixtures tab does not fan out per-card fetches. */
      const counts = await this.env.DB.prepare("SELECT fixture_id, pick, COUNT(*) c FROM predictions WHERE edition_id=? GROUP BY fixture_id, pick").bind(ed.id).all();
      const m = {};
      (counts.results || []).forEach(function (r) { (m[r.fixture_id] = m[r.fixture_id] || {})[r.pick] = r.c; });
      const mine={};
      if(eligibleVoter(gr)){const voter=await this.sha256hex('registered-voter:'+gr.user.profile.kind+':'+gr.user.username);const rows=await this.env.DB.prepare('SELECT fixture_id,pick FROM predictions WHERE edition_id=? AND voter=?').bind(ed.id,voter).all();for(const r of rows.results||[])mine[r.fixture_id]=r.pick;}
      return Response.json({ predictions: m,myChoices:mine });
    }
    if (sub === 'notifications') {
      /* aggregated read-only feed for the spectator notification centre.
         Wicket-ball updates are generated client-side from the live feed. */
      const items = [];
      const ann = await this.env.DB.prepare("SELECT id,title,body,created_at FROM announcements WHERE edition_id=? ORDER BY created_at DESC LIMIT 10").bind(ed.id).all();
      for (const a of ann.results || []) items.push({ sender: COMMUNITY_POLICY.sender,id: 'ann:' + a.id, kind: 'announcement', ts: a.created_at, text: a.title + (a.body ? ' - ' + a.body : '') });
      const res = await this.env.DB.prepare("SELECT id,sport,result,completed_at FROM matches WHERE edition_id=? AND approved=1 AND published=1 AND completed_at IS NOT NULL ORDER BY completed_at DESC LIMIT 10").bind(ed.id).all();
      for (const m of res.results || []) items.push({ id: 'res:' + m.id, kind: 'result', ts: m.completed_at, text: m.result || 'Result published', match: m.id });
      const tn = {};
      const trows = await this.env.DB.prepare("SELECT id,name FROM teams WHERE edition_id=?").bind(ed.id).all();
      for (const t of trows.results || []) tn[t.id] = t.name;
      const fx = await this.env.DB.prepare("SELECT id,label,team_a,team_b,starts_at,status FROM fixtures WHERE edition_id=? AND deleted=0 AND status IN ('live','postponed','upcoming') ORDER BY starts_at DESC LIMIT 20").bind(ed.id).all();
      const now = Date.now();
      for (const f of fx.results || []) {
        const label = f.label || ((tn[f.team_a] || 'TBD') + ' v ' + (tn[f.team_b] || 'TBD'));
        if (f.status === 'live') items.push({ id: 'fx:' + f.id + ':live', kind: 'match', ts: f.starts_at || now, text: 'Live now: ' + label });
        else if (f.status === 'postponed') items.push({ id: 'fx:' + f.id + ':post', kind: 'fixture', ts: f.starts_at || now, text: 'Postponed: ' + label });
        else if (f.starts_at && f.starts_at > now && f.starts_at - now < 24 * 3600 * 1000) items.push({ id: 'fx:' + f.id + ':soon', kind: 'fixture', ts: f.starts_at, text: 'Coming up: ' + label });
      }
      /* live/completed matches in the live feed belong to the active edition by
         definition - never surface them under an archived edition's view */
      if (ed.status === 'active') {
        for (const key of Object.keys(this.latest.matches || {})) {
          const st = (this.latest.matches[key] || {}).state || {};
          if (st.status !== 'live' && st.status !== 'completed') continue;
          let names = key;
          if (st.teams && st.teams[0] && st.teams[1]) names = st.teams[0].name + ' v ' + st.teams[1].name;
          else if (st.sides && st.sides[0] && st.sides[1]) names = st.sides[0].name + ' v ' + st.sides[1].name;
          items.push({ id: 'live:' + key, kind: 'match', ts: st.updatedAt || now, text: (st.status === 'live' ? 'Live now: ' : 'Completed: ') + names, match: key });
        }
      }
      items.sort((a, b) => b.ts - a.ts);
      return Response.json({ notifications: items.slice(0, 25), serverTime: now });
    }

    if (sub === 'polls/vote' && request.method === 'POST') {
      if (edParam || ed.status !== 'active') return new Response('voting is only open on the current edition', { status: 400 });
      /* bounded body: votes are tiny - reject anything larger before parsing */
      const blen = parseInt(request.headers.get('content-length') || '0', 10);
      if (blen > 2048) return new Response('body too large', { status: 413 });
      /* practical per-IP rate limit (in-memory per isolate - slows casual abuse, not a quota system) */
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      this._voteHits = this._voteHits || {};
      const now = Date.now();
      const hits = (this._voteHits[ip] || []).filter(function (t) { return now - t < 60000; });
      if (hits.length >= 20) return new Response('too many votes - slow down', { status: 429 });
      hits.push(now); this._voteHits[ip] = hits;
      let vb = {};
      try { vb = await request.json(); } catch (e) {}
      if(!eligibleVoter(gr))return new Response('Only registered students and teachers can vote',{status:403});
      const voter=await this.sha256hex('registered-voter:'+gr.user.profile.kind+':'+gr.user.username);
      const p = await this.env.DB.prepare("SELECT * FROM polls WHERE id=? AND edition_id=? AND deleted=0").bind(vb.poll_id, ed.id).first();
      if (!p) return new Response('no such poll', { status: 404 });
      if (p.status !== 'open') return new Response('poll closed', { status: 400 });
      const opts = JSON.parse(p.options);
      const idx = vb.option_idx | 0;
      if (idx < 0 || idx >= opts.length) return new Response('bad option', { status: 400 });
      /* storage bound: a college-fest crowd is hundreds, cap each poll far above that so
         registered accounts cannot grow the table without limit */
      const sofar = await this.env.DB.prepare("SELECT COUNT(*) c FROM poll_votes WHERE poll_id=?").bind(p.id).first();
      if (sofar && sofar.c >= 5000) return new Response('this poll has reached its vote limit', { status: 429 });
      const ins = await this.env.DB.prepare("INSERT OR IGNORE INTO poll_votes (poll_id,voter,option_idx,created_at) VALUES (?,?,?,?)").bind(p.id, voter, idx, Date.now()).run();
      const counts = await this.env.DB.prepare("SELECT option_idx, COUNT(*) c FROM poll_votes WHERE poll_id=? GROUP BY option_idx").bind(p.id).all();
      const arr = opts.map(function () { return 0; });
      (counts.results || []).forEach(function (r) { if (r.option_idx >= 0 && r.option_idx < arr.length) arr[r.option_idx] = r.c; });
      const mine=await this.env.DB.prepare('SELECT option_idx FROM poll_votes WHERE poll_id=? AND voter=?').bind(p.id,voter).first();
      return Response.json({ ok: true, counted: !!(ins.meta && ins.meta.changes), choice:mine?mine.option_idx:null,counts: arr });
    }

    if (sub === 'predictions/vote' && request.method === 'POST') {
      if (edParam || ed.status !== 'active') return new Response('predictions are only open on the current edition', { status: 400 });
      const blen = parseInt(request.headers.get('content-length') || '0', 10);
      if (blen > 2048) return new Response('body too large', { status: 413 });
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      this._voteHits = this._voteHits || {};
      const now = Date.now();
      const hits = (this._voteHits[ip] || []).filter(function (t) { return now - t < 60000; });
      if (hits.length >= 20) return new Response('too many votes - slow down', { status: 429 });
      hits.push(now); this._voteHits[ip] = hits;
      let vb = {};
      try { vb = await request.json(); } catch (e) {}
      if(!eligibleVoter(gr))return new Response('Only registered students and teachers can vote',{status:403});
      const voter=await this.sha256hex('registered-voter:'+gr.user.profile.kind+':'+gr.user.username);
      const fid = String(vb.fixture_id || '');
      if (!/^[A-Za-z0-9_-]{1,60}$/.test(fid)) return new Response('bad fixture id', { status: 400 });
      const f = await this.env.DB.prepare("SELECT id,team_a,team_b,status,starts_at FROM fixtures WHERE id=? AND edition_id=? AND deleted=0").bind(fid, ed.id).first();
      if (!f) return new Response('no such fixture', { status: 404 });
      /* locked once the match is no longer upcoming - predictions never change after start */
      if (f.status !== 'upcoming') return Response.json({ error: 'closed', message: 'Predictions closed for this match.' }, { status: 400 });
      /* also lock at the scheduled start, whichever comes first: an overdue
         fixture still marked 'upcoming' must not accept votes during play.
         A legitimate reschedule (starts_at moved back into the future while
         still upcoming) reopens voting automatically. */
      if (f.starts_at && f.starts_at <= now) return Response.json({ error: 'closed', message: 'Predictions closed - the scheduled start time has passed.' }, { status: 400 });
      const pick = String(vb.pick || '');
      if (pick !== f.team_a && pick !== f.team_b) return new Response('pick must be one of the two teams', { status: 400 });
      const ins = await this.env.DB.prepare("INSERT OR IGNORE INTO predictions (fixture_id,edition_id,voter,pick,created_at) VALUES (?,?,?,?,?)").bind(fid, ed.id, voter, pick, Date.now()).run();
      const counts = await this.env.DB.prepare("SELECT pick, COUNT(*) c FROM predictions WHERE fixture_id=? AND edition_id=? GROUP BY pick").bind(fid, ed.id).all();
      const m = {};
      (counts.results || []).forEach(function (r) { m[r.pick] = r.c; });
      const mine=await this.env.DB.prepare('SELECT pick FROM predictions WHERE fixture_id=? AND edition_id=? AND voter=?').bind(fid,ed.id,voter).first();
      return Response.json({ ok: true, counted: !!(ins.meta && ins.meta.changes), choice:mine?mine.pick:null,counts: m });
    }

    if (sub === 'content') {
      const key = url.searchParams.get('key') || '';
      if (!/^[a-z-]{2,30}$/.test(key)) return new Response('bad key', { status: 400 });
      const row = await this.env.DB.prepare("SELECT body,updated_at FROM content WHERE edition_id=? AND key=?").bind(ed.id, key).first();
      return Response.json({ key: key, body: row ? row.body : '' });
    }

    if (sub === 'teams') {
      const rows = await this.env.DB.prepare("SELECT id,name,short_name,logo,pool FROM teams WHERE edition_id=? ORDER BY pool,name").bind(ed.id).all();
      return Response.json({ teams: (rows.results||[]).map(t=>({...t,withdrawn:(cfg.withdrawnTeams||[]).includes(t.id)})) });
    }
    if (sub === 'team') {
      const id = url.searchParams.get('id');
      const t = await this.env.DB.prepare("SELECT id,name,short_name,logo,pool FROM teams WHERE id=? AND edition_id=?").bind(id, ed.id).first();
      if (!t) return new Response('no such team', { status: 404 });
      const squad = await this.env.DB.prepare("SELECT p.id,p.name,p.role,p.photo,s.jersey,s.is_captain,s.is_vice,s.status FROM squad_members s JOIN players p ON p.id=s.player_id WHERE s.edition_id=? AND s.team_id=? ORDER BY s.is_captain DESC, s.is_vice DESC, p.name").bind(ed.id, id).all();
      const decisions=await this.env.DB.prepare('SELECT player_id,decision,checked_reg,checked_name,roster_created_at FROM roster_eligibility WHERE edition_id=? AND team_id=?').bind(ed.id,id).all();
      const roster=await this.env.DB.prepare('SELECT p.id,p.name,p.reg_no,s.created_at FROM players p JOIN squad_members s ON s.player_id=p.id AND s.edition_id=p.edition_id WHERE s.edition_id=? AND s.team_id=?').bind(ed.id,id).all();
      for(const p of squad.results||[]){const rp=(roster.results||[]).find(x=>x.id===p.id),d=(decisions.results||[]).find(x=>x.player_id===p.id);p.eligibility=eligibilityDecision(rp,d)?d.decision:'unverified';}
      return Response.json({ team: t, squad: squad.results || [], performance: await this.teamPerformance(ed, t, cfg) });
    }

    if (sub === 'players') {
      const rows = await this.env.DB.prepare("SELECT p.id,p.name,p.branch,p.role,p.photo,p.reg_no,s.team_id FROM players p LEFT JOIN squad_members s ON s.player_id=p.id AND s.edition_id=p.edition_id WHERE p.edition_id=? ORDER BY p.name").bind(ed.id).all();
      return Response.json({ players: (rows.results || []).map(p => ({ id: p.id, name: p.name, branch: p.branch, role: p.role, photo: p.photo, team_id: p.team_id })) });
    }
    if (sub === 'player') {
      const id = url.searchParams.get('id');
      const p = await this.env.DB.prepare("SELECT id,name,role,photo,branch,reg_no FROM players WHERE id=? AND edition_id=?").bind(id, ed.id).first();
      if (!p) return new Response('no such player', { status: 404 });
      const stats = await this.playerStatsLinked(ed.id, p.id);
      const team = await this.env.DB.prepare("SELECT t.id,t.name,s.jersey FROM squad_members s JOIN teams t ON t.id=s.team_id WHERE s.edition_id=? AND s.player_id=?").bind(ed.id, id).first();
      /* item 18 + unified-profile identity: history/stats read only figures LINKED to this
         registered player (same-team unique resolution at archival). Ad-hoc same-name figures
         stay excluded. */
      const batH = await this.env.DB.prepare("SELECT f.match_id,f.runs,f.balls,m.result,m.completed_at,m.match_type,m.sport,m.approved FROM batting_figures f JOIN matches m ON m.id=f.match_id AND m.deleted=0 WHERE f.edition_id=? AND m.published=1 AND f.player_id=?").bind(ed.id, p.id).all();
      const bowlH = await this.env.DB.prepare("SELECT f.match_id,f.legal_balls,f.runs,f.wickets,m.approved FROM bowling_figures f JOIN matches m ON m.id=f.match_id AND m.deleted=0 WHERE f.edition_id=? AND m.published=1 AND f.player_id=?").bind(ed.id, p.id).all();
      const hmap = {};
      (batH.results || []).forEach(r => { hmap[r.match_id] = { match_id: r.match_id, result: r.result, completed_at: r.completed_at, match_type: r.match_type || null, sport: r.sport, approved: !!r.approved, bat: { runs: r.runs, balls: r.balls }, bowl: null }; });
      (bowlH.results || []).forEach(r => { const h = hmap[r.match_id] = hmap[r.match_id] || { match_id: r.match_id, result: null, completed_at: null, match_type: null, sport: null, approved: !!r.approved, bat: null, bowl: null }; h.bowl = { legal_balls: r.legal_balls, runs: r.runs, wickets: r.wickets }; });
      const history = Object.keys(hmap).map(k => hmap[k]).sort((a, b) => (b.completed_at || 0) - (a.completed_at || 0)).slice(0, 20);
      const potmRows = await this.env.DB.prepare("SELECT id,result,completed_at,state_json FROM matches WHERE edition_id=? AND deleted=0 AND published=1 AND approved=1 AND lower(potm)=lower(?) ORDER BY completed_at DESC LIMIT 20").bind(ed.id, p.name).all();
      const awards = [];
      for (const a of (potmRows.results || [])) {
        try {
          const st = JSON.parse(a.state_json);
          const names = ((st && st.teams) || []).map(t => (t && t.name ? String(t.name).toLowerCase() : '')).filter(Boolean);
          const teamIds = [];
          for (const tn of names) { const t = await this.env.DB.prepare("SELECT id FROM teams WHERE edition_id=? AND lower(name)=?").bind(ed.id, tn).first(); if (t) teamIds.push(t.id); }
          if (!teamIds.length) continue;
          const marks = [];
          for (const tid of teamIds) {
            const sq = await this.env.DB.prepare("SELECT p.id FROM squad_members s JOIN players p ON p.id=s.player_id WHERE s.edition_id=? AND s.team_id=? AND lower(p.name)=lower(?)").bind(ed.id, tid, p.name).all();
            (sq.results || []).forEach(r => marks.push(r.id));
          }
          const uniq = Array.from(new Set(marks));
          if (uniq.length === 1 && uniq[0] === p.id) awards.push({ id: a.id, result: a.result, completed_at: a.completed_at });
        } catch (e) { /* unparseable snapshot: leave the award unattached */ }
      }
      /* Cross-edition history: the same REGISTRATION NUMBER in another edition is the same
         person (reg_no is a hard-conflict identity key). Name-only players are never linked
         across editions. Aggregates come from the same approved-only linked-figures rule. */
      const pastEditions = [];
      if (p.reg_no) {
        const others = (await this.env.DB.prepare("SELECT p.id pid, p.edition_id eid, e.name ename, e.year eyear FROM players p JOIN editions e ON e.id=p.edition_id WHERE p.reg_no=? AND p.edition_id!=? AND lower(p.name)=lower(?)").bind(p.reg_no, ed.id, p.name).all()).results || [];
        for (const o of others) {
          const st = await this.playerStatsLinked(o.eid, o.pid);
          const matches = (st.batting && st.batting.inns || 0) + (st.bowling && st.bowling.inns || 0);
          if (matches) pastEditions.push({ edition_id: o.eid, edition: o.ename, year: o.eyear, batting: st.batting, bowling: st.bowling });
        }
      }
      /* unified profile, cross-sport (todo): squad memberships and NON-cricket team
         results for this player and reg_no-linked same-name players in other editions.
         Team-level attribution only: fixtures link teams by id, so no name matching;
         individual non-cricket participation is not recorded in the data model.
         reg numbers never leave the server in public payloads. */
      const personRows = p.reg_no
        ? (await this.env.DB.prepare("SELECT id, edition_id FROM players WHERE reg_no=? AND lower(name)=lower(?)").bind(p.reg_no, p.name).all()).results || []
        : [{ id: p.id, edition_id: ed.id }];
      const memberships = [], teamResults = [];
      for (const pr of personRows) {
        const sq = await this.env.DB.prepare("SELECT s.team_id tid, t.name tname, t.sport tsport, s.edition_id eid, e.name ename FROM squad_members s JOIN teams t ON t.id=s.team_id JOIN editions e ON e.id=s.edition_id WHERE s.player_id=? AND s.edition_id=?").bind(pr.id, pr.edition_id).all();
        for (const m of (sq.results || [])) {
          memberships.push({ team_id: m.tid, team: m.tname, sport: m.tsport || null, edition: m.ename, edition_id: m.eid });
          const rs = await this.env.DB.prepare(
            "SELECT m2.id,m2.sport,m2.result,m2.match_type,m2.completed_at FROM matches m2 JOIN fixtures f ON f.id=COALESCE(m2.fixture_id, json_extract(m2.state_json,'$.fixtureId')) WHERE m2.edition_id=? AND m2.published=1 AND m2.approved=1 AND m2.deleted=0 AND m2.sport!='cricket' AND (f.team_a=? OR f.team_b=?) ORDER BY m2.completed_at DESC LIMIT 10").bind(m.eid, m.tid, m.tid).all();
          (rs.results || []).forEach(r => teamResults.push({ id: r.id, sport: r.sport, result: r.result, match_type: r.match_type || null, completed_at: r.completed_at, team: m.tname, edition: m.ename }));
        }
      }
      teamResults.sort((a, b) => (b.completed_at || 0) - (a.completed_at || 0));
      /* badminton appearances (Main 11:25): sides[].players are scorer-entered names.
         Attribute ONLY on a unique exact (case-insensitive) name match within the
         participating team's squad - the same standard cricket figure linking uses.
         Approved+published+non-deleted only. Other sports record no individual data,
         so nothing is derived or inferred for them. */
      const appearances = [];
      for (const m of memberships) {
        if (m.sport !== 'badminton') continue;
        const dup = await this.env.DB.prepare("SELECT COUNT(*) n FROM squad_members sm JOIN players pl ON pl.id=sm.player_id WHERE sm.edition_id=? AND sm.team_id=? AND lower(pl.name)=lower(?)").bind(m.edition_id, m.team_id, p.name).first();
        if (!dup || dup.n !== 1) continue;
        const rows = await this.env.DB.prepare("SELECT m2.state_json FROM matches m2 JOIN fixtures f ON f.id=COALESCE(m2.fixture_id, json_extract(m2.state_json,'$.fixtureId')) WHERE m2.edition_id=? AND m2.sport='badminton' AND m2.published=1 AND m2.approved=1 AND m2.deleted=0 AND (f.team_a=? OR f.team_b=?)").bind(m.edition_id, m.team_id, m.team_id).all();
        let n = 0;
        for (const r of (rows.results || [])) {
          try {
            const st = JSON.parse(r.state_json || '{}');
            const side = (st.sides || []).find(function (sd) { return sd && typeof sd.name === 'string' && sd.name.toLowerCase() === m.team.toLowerCase(); });
            if (side && Array.isArray(side.players) && side.players.some(function (nm) { return typeof nm === 'string' && nm.toLowerCase() === p.name.toLowerCase(); })) n++;
          } catch (e) { /* unparseable snapshot: not an appearance */ }
        }
        if (n) appearances.push({ sport: 'badminton', team: m.team, edition: m.edition, edition_id: m.edition_id, count: n });
      }
      delete p.reg_no; /* reg numbers never leave the server in public payloads */
      return Response.json({ player: p, team: team || null, stats, history, awards, past_editions: pastEditions, memberships: memberships.slice(0, 20), sports_results: teamResults.slice(0, 20), appearances: appearances.slice(0, 20) });
    }

    if (sub === 'news') {
      const rows = await this.env.DB.prepare("SELECT id,title,body,photo_url,published_at FROM news_articles WHERE edition_id=? AND status='published' AND deleted=0 ORDER BY published_at DESC LIMIT 30").bind(ed.id).all();
      return Response.json({ articles: rows.results || [] });
    }
    if (sub === 'fixtures') {
      const rows = await this.env.DB.prepare("SELECT id,sport,team_a,team_b,label,stage,pool,starts_at,date_label,venue_area,status,notes,scorer FROM fixtures WHERE edition_id=? AND deleted=0 ORDER BY CASE WHEN starts_at IS NULL THEN 1 ELSE 0 END, starts_at").bind(ed.id).all();
      return Response.json({ fixtures: rows.results || [] });
    }

    if (sub === 'results') {
      const rows = await this.env.DB.prepare("SELECT id,sport,result,winner,match_type,completed_at,approved,potm FROM matches WHERE edition_id=? AND published=1 AND deleted=0 ORDER BY completed_at DESC LIMIT 50").bind(ed.id).all();
      return Response.json({ results: (rows.results || []).map(m => ({ id: m.id, sport: m.sport, result: m.result, winner: m.winner, match_type: m.match_type, completed_at: m.completed_at, approved: !!m.approved, potm: m.potm || null })) });
    }
    if (sub === 'scorecard') {
      const id = url.searchParams.get('id');
      const m = await this.env.DB.prepare("SELECT state_json,result,approved,potm FROM matches WHERE id=? AND edition_id=? AND published=1 AND deleted=0").bind(id, ed.id).first();
      if (!m) return new Response('no such match', { status: 404 });
      return Response.json({ id, result: m.result, approved: !!m.approved, potm: m.potm || null, state: JSON.parse(m.state_json) });
    }

    if (sub === 'mvp') return Response.json(await this.mvpTournament(ed));
    if (sub === 'stats') return Response.json(await this.leaderboards(ed, cfg));
    if (sub === 'standings') return Response.json(await this.standings(ed, cfg));

    if (sub === 'headtohead') {
      const aId = url.searchParams.get('a'), bId = url.searchParams.get('b');
      if (!aId || !bId) return new Response('a and b team ids required', { status: 400 });
      if (aId === bId) return new Response('pick two different teams', { status: 400 });
      const ta = await this.env.DB.prepare("SELECT id,name FROM teams WHERE id=? AND edition_id=?").bind(aId, ed.id).first();
      const tb = await this.env.DB.prepare("SELECT id,name FROM teams WHERE id=? AND edition_id=?").bind(bId, ed.id).first();
      if (!ta || !tb) return new Response('no such team in this edition', { status: 404 });
      return Response.json(await this.headToHead(ed, ta, tb));
    }


    return new Response('not found', { status: 404 });
  }

  async playerStats(editionId, name) {
    const bat = await this.env.DB.prepare(
      "SELECT COUNT(*) inns, SUM(f.runs) runs, SUM(f.balls) balls, SUM(f.fours) fours, SUM(f.sixes) sixes, MAX(f.runs) hs, SUM(f.not_out) notouts FROM batting_figures f JOIN matches m ON m.id=f.match_id AND m.deleted=0 WHERE f.edition_id=? AND m.approved=1 AND (m.match_type IS NULL OR m.match_type != 'practice') AND lower(f.player_name)=lower(?)")
      .bind(editionId, name).first();
    const bowl = await this.env.DB.prepare(
      "SELECT COUNT(*) inns, SUM(f.legal_balls) balls, SUM(f.runs) runs, SUM(f.wickets) wkts FROM bowling_figures f JOIN matches m ON m.id=f.match_id AND m.deleted=0 WHERE f.edition_id=? AND m.approved=1 AND (m.match_type IS NULL OR m.match_type != 'practice') AND lower(f.player_name)=lower(?)")
      .bind(editionId, name).first();
    return { batting: bat, bowling: bowl };
  }

  async playerStatsLinked(editionId, playerId) {
    /* unified-profile rule: only figures explicitly linked to this registered player count;
       ad-hoc same-name figures stay excluded until resolved */
    const F = this.statFilter();
    const bat = await this.env.DB.prepare(
      "SELECT COUNT(*) inns, SUM(f.runs) runs, SUM(f.balls) balls, SUM(f.fours) fours, SUM(f.sixes) sixes, MAX(f.runs) hs, SUM(f.not_out) notouts FROM batting_figures f JOIN matches m ON m.id=f.match_id AND m.deleted=0 WHERE f.edition_id=? AND f.player_id=? AND " + F)
      .bind(editionId, playerId).first();
    const bowl = await this.env.DB.prepare(
      "SELECT COUNT(*) inns, SUM(f.legal_balls) balls, SUM(f.runs) runs, SUM(f.wickets) wkts FROM bowling_figures f JOIN matches m ON m.id=f.match_id AND m.deleted=0 WHERE f.edition_id=? AND f.player_id=? AND " + F)
      .bind(editionId, playerId).first();
    return { batting: bat, bowling: bowl };
  }

  statFilter() {
    return "m.approved=1 AND (m.match_type IS NULL OR m.match_type != 'practice')";
  }

  async leaderboards(ed, cfg) {
    const F = this.statFilter();
    const bat = await this.env.DB.prepare(
      "SELECT f.player_name name, f.team_id, COUNT(*) inns, SUM(f.runs) runs, SUM(f.balls) balls, SUM(f.not_out) notouts, MAX(f.runs) hs, " +
      "SUM(f.fours) fours, SUM(f.sixes) sixes, SUM(f.ones) ones, SUM(f.twos) twos, SUM(f.dots) dots " +
      "FROM batting_figures f JOIN matches m ON m.id=f.match_id WHERE f.edition_id=? AND " + F + " GROUP BY lower(f.player_name) ORDER BY runs DESC LIMIT 50").bind(ed.id).all();
    const bowl = await this.env.DB.prepare(
      "SELECT f.player_name name, f.team_id, COUNT(*) inns, SUM(f.legal_balls) balls, SUM(f.runs) runs, SUM(f.wickets) wkts, SUM(f.dots) dots " +
      "FROM bowling_figures f JOIN matches m ON m.id=f.match_id WHERE f.edition_id=? AND " + F + " GROUP BY lower(f.player_name) ORDER BY wkts DESC, runs ASC LIMIT 50").bind(ed.id).all();
    const bestBat = await this.env.DB.prepare(
      "SELECT f.player_name name, f.runs, f.balls, f.match_id FROM batting_figures f JOIN matches m ON m.id=f.match_id WHERE f.edition_id=? AND " + F + " ORDER BY f.runs DESC, f.balls ASC LIMIT 10").bind(ed.id).all();
    const bestBowl = await this.env.DB.prepare(
      "SELECT f.player_name name, f.wickets, f.runs, f.legal_balls balls, f.match_id FROM bowling_figures f JOIN matches m ON m.id=f.match_id WHERE f.edition_id=? AND " + F + " ORDER BY f.wickets DESC, f.runs ASC LIMIT 10").bind(ed.id).all();

    const bpo = 6;
    const batRows = (bat.results || []).map(r => Object.assign(r, {
      avg: (r.inns - r.notouts) > 0 ? +(r.runs / (r.inns - r.notouts)).toFixed(2) : r.runs,
      sr: r.balls ? +(r.runs * 100 / r.balls).toFixed(1) : 0
    }));
    const bowlRows = (bowl.results || []).map(r => Object.assign(r, {
      econ: r.balls ? +(r.runs * bpo / r.balls).toFixed(2) : 0,
      overs: Math.floor(r.balls / bpo) + '.' + (r.balls % bpo)
    }));
    const aw = (cfg.awards || {});
    const minInns = aw.minInningsBat || 1, minBalls = (aw.minOversBowl || 2) * bpo;
    const qBat = batRows.filter(r => r.inns >= minInns);
    const qBowl = bowlRows.filter(r => r.balls >= minBalls);
    const by = (arr, key, dir) => arr.slice().sort((a, b2) => dir * (b2[key] - a[key]))[0] || null;
    const awards = {
      topScorer: by(batRows, 'runs', 1) || null,
      bestBatsman: qBat.slice().sort((a, b2) => (b2.runs - a.runs) || (b2.sr - a.sr))[0] || null,
      mostSixes: by(batRows, 'sixes', 1), mostFours: by(batRows, 'fours', 1),
      mostTwos: by(batRows, 'twos', 1), mostOnes: by(batRows, 'ones', 1),
      highestScore: (bestBat.results || [])[0] || null,
      mostWickets: by(bowlRows, 'wkts', 1) || null,
      bestBowler: qBowl.slice().sort((a, b2) => (b2.wkts - a.wkts) || (a.econ - b2.econ))[0] || null,
      bestBowlingFigure: (bestBowl.results || [])[0] || null,
      playerOfTournament: null

    };
    const mvp=await this.mvpTournament(ed);
    awards.playerOfTournament=mvp.leaders.length===1?mvp.leaders[0]:null;
    return {
      mvp,
      criteria: {
        note: 'Computed only from approved, non-practice matches with recorded scorecards.',
        bestBatsman: 'Most runs; tie-break: higher strike rate (min ' + minInns + ' innings)',
        bestBowler: 'Most wickets; tie-break: better economy (min ' + (aw.minOversBowl || 2) + ' overs)',
        playerOfTournament: MVP_RULES
      },
      batting: batRows, bowling: bowlRows,
      bestBattingFigures: bestBat.results || [], bestBowlingFigures: bestBowl.results || [],
      awards
    };
  }

  async mvpTournament(ed){
    const q=await this.env.DB.prepare("SELECT id,state_json,potm,fixture_id FROM matches WHERE edition_id=? AND sport='cricket' AND deleted=0 AND approved=1 AND published=1 AND (match_type IS NULL OR match_type!='practice') ORDER BY completed_at,id").bind(ed.id).all();
    const totals=new Map(),warnings=[];let included=0,unresolved=0;
    for(const m of q.results||[]){let st;try{st=JSON.parse(m.state_json)}catch{};if(!st||st.status!=='completed'){warnings.push('Invalid/incomplete match excluded: '+m.id);continue;}
      const ranked=cricketMvp(st);if(ranked.warnings.length)warnings.push(m.id+': '+ranked.warnings.join('; '));included++;
      for(const row of ranked.rows){
        let tids=[];if(st.teams[row.teamIndex].rosterTeamId)tids=[st.teams[row.teamIndex].rosterTeamId];
        else if(m.fixture_id){const f=await this.env.DB.prepare('SELECT team_a,team_b FROM fixtures WHERE id=? AND edition_id=?').bind(m.fixture_id,ed.id).first();if(f)tids=[f.team_a,f.team_b];}
        const ts=await this.env.DB.prepare('SELECT id FROM teams WHERE edition_id=? AND lower(name)=lower(?)').bind(ed.id,row.team).all();
        const candidates=(ts.results||[]).filter(t=>!tids.length||tids.includes(t.id));
        if(candidates.length!==1){unresolved++;continue;}
        const ps=await this.env.DB.prepare('SELECT p.id,p.name FROM players p JOIN squad_members s ON s.player_id=p.id AND s.edition_id=p.edition_id WHERE s.edition_id=? AND s.team_id=? AND lower(p.name)=lower(?)').bind(ed.id,candidates[0].id,row.name).all();
        if((ps.results||[]).length!==1){unresolved++;continue;}
        const p=ps.results[0];if(!totals.has(p.id))totals.set(p.id,{player_id:p.id,name:p.name,performance:0,potmBonus:0,points:0,matches:0});const t=totals.get(p.id);t.performance+=row.points;t.matches++;
        const sameName=ranked.rows.filter(x=>x.name.toLowerCase()===String(m.potm||'').toLowerCase());
        if(sameName.length===1&&row.name.toLowerCase()===String(m.potm||'').toLowerCase())t.potmBonus+=15;
      }
    }
    const rows=[...totals.values()];rows.forEach(p=>p.points=p.performance+p.potmBonus);rows.sort((a,b)=>b.points-a.points||a.name.localeCompare(b.name));
    return{rules:MVP_RULES,rows,leaders:rows.length?rows.filter(p=>p.points===rows[0].points):[],warnings:[...new Set(warnings)],included_matches:included,unresolved_player_records:unresolved,scope:'Approved, published, completed non-practice cricket matches in this edition. Only unambiguous roster-linked players; unresolved records excluded, not merged by name.'};
  }

  /* items 86/87: shared bracket resolution - same result for preview and the
     explicit generation gate, so what the organizer previews is what generate fills. */
  /* items 86/87: the preview confirm token binds EVERYTHING the organizer
     reviewed - slot identities, destination sides, mappings, resolved team ids
     and the actual target fixture identities + state. Any change to a mapping,
     a target label, a resolution, or a target fixture between preview and
     generate produces a different token and generation refuses with 409. */
  /* r5: capture the source revision BEFORE reading any resolution inputs, then
     verify it did not move during resolution - a resolution that mixed snapshots
     must never be bound to the newer revision. One retry, then refuse. */
  /* r5/r6: every token input (resolution AND target identities/states) is read
     INSIDE a revision-verified window: baseline rev -> resolve -> target fetch ->
     rev re-check. One retry, then refuse. The SAME frozen targets then drive the
     plan and the guarded write - no later re-read can silently accept a changed
     target (including a NULL->filled untouched side, which by design does not
     bump the revision for upcoming fills). */
  async stableResolve(ed, bSport) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const r0 = await this.bracketSourceRev();
      const r = await this.resolveBracket(ed, bSport);
      const targets = await this.bracketTargets(ed, bSport, r.out);
      const r1 = await this.bracketSourceRev();
      if (r1 === r0) return { r, rev: r0, targets };
    }
    return { unstable: true };
  }

  async bracketTargets(ed, bSport, out) {
    const labels = [];
    out.forEach(o => { if (o.fixture_label && labels.indexOf(o.fixture_label) === -1) labels.push(o.fixture_label); });
    labels.sort();
    const targets = {};
    for (const label of labels) {
      const m = await this.env.DB.prepare("SELECT id,label,status,team_a,team_b FROM fixtures WHERE edition_id=? AND sport=? AND label=? AND deleted=0 ORDER BY id").bind(ed.id, bSport, label).all();
      targets[label] = (m.results || []).map(f => ({ id: f.id, label: f.label, status: f.status, team_a: f.team_a, team_b: f.team_b }));
    }
    return targets;
  }

  async bracketConfirmToken(ed, bSport, r, rev, targets) {
    const tuples = {};
    Object.keys(targets).sort().forEach(l => { tuples[l] = targets[l].map(f => [f.id, f.status, f.team_a, f.team_b]); });
    return this.sha256hex(JSON.stringify([bSport, rev, r.out.map(o => [o.stage, o.slot, o.side, o.fixture_label, o.mapping, o.resolved_id, o.unresolved]), tuples]));
  }

  async resolveBracket(ed, bSport) {
    const tbRow = await this.env.DB.prepare("SELECT rules_json FROM bracket_tiebreak WHERE edition_id=? AND sport=?").bind(ed.id, bSport).first();
    const rules = tbRow ? JSON.parse(tbRow.rules_json) : null;
    const slotRows = (await this.env.DB.prepare("SELECT * FROM bracket_slots WHERE edition_id=? AND sport=? ORDER BY stage, slot").bind(ed.id, bSport).all()).results || [];
    const fxRows = (await this.env.DB.prepare("SELECT id,label,stage,pool,team_a,team_b,status FROM fixtures WHERE edition_id=? AND sport=? AND deleted=0").bind(ed.id, bSport).all()).results || [];
    const teamRows = (await this.env.DB.prepare("SELECT id,name,pool FROM teams WHERE edition_id=? AND sport=?").bind(ed.id, bSport).all()).results || [];
    const nameOf = {}; teamRows.forEach(t => { nameOf[t.id] = t.name; });
    const teamNames = teamRows.map(t => t.name);
    /* manual mappings and fixture fills may name a team created in the admin UI,
       which carries no sport tag: widen to NULL-sport teams for membership and
       id lookup only. Exact sport match wins on a name collision, mirroring the
       import identity rule; pool construction above stays sport-exact. */
    const teamRowsWide = (await this.env.DB.prepare("SELECT id,name,sport FROM teams WHERE edition_id=? AND (sport=? OR sport IS NULL)").bind(ed.id, bSport).all()).results || [];
    /* two precedence tiers (exact sport wins over NULL sport). A name carried
       by 2+ teams at the WINNING tier is ambiguous: it maps to NO id and is
       reported, never an arbitrary pick */
    const exactId = {}, exactN = {}, nullId = {}, nullN = {};
    teamRowsWide.forEach(t => {
      if (t.sport === bSport) { exactId[t.name] = t.id; exactN[t.name] = (exactN[t.name] || 0) + 1; }
      else { nullId[t.name] = t.id; nullN[t.name] = (nullN[t.name] || 0) + 1; }
    });
    const nameToIdWide = {}, ambiguousNames = {};
    Object.keys(exactId).forEach(nm => { if (exactN[nm] > 1) ambiguousNames[nm] = exactN[nm]; else nameToIdWide[nm] = exactId[nm]; });
    Object.keys(nullId).forEach(nm => {
      if (nameToIdWide[nm] || ambiguousNames[nm]) return;
      if (nullN[nm] > 1) ambiguousNames[nm] = nullN[nm]; else nameToIdWide[nm] = nullId[nm];
    });
    const teamNamesWide = Object.keys(nameToIdWide);
    const fixtures = {};
    const labelCount = {};
    fxRows.forEach(f => { const k = f.label || f.id; labelCount[k] = (labelCount[k] || 0) + 1; });
    for (const f of fxRows) {
      const fkey = f.label || f.id;
      if (labelCount[fkey] > 1) { fixtures[fkey] = { ambiguous: labelCount[fkey], status: null, winner: null, loser: null }; continue; }
      let winner = null, loser = null;
      if (f.status === 'completed') {
        const mres = await this.env.DB.prepare("SELECT winner FROM matches WHERE fixture_id=? AND edition_id=? AND deleted=0 AND approved=1 ORDER BY created_at DESC LIMIT 1").bind(f.id, ed.id).first();
        if (mres && mres.winner) {
          winner = mres.winner;
          const wn = String(mres.winner).trim().toLowerCase();
          if (nameOf[f.team_a] && nameOf[f.team_b]) loser = (nameOf[f.team_a].trim().toLowerCase() === wn) ? nameOf[f.team_b] : (nameOf[f.team_b].trim().toLowerCase() === wn ? nameOf[f.team_a] : null);
        }
      }
      fixtures[fkey] = { status: f.status, winner, loser,team_a:nameOf[f.team_a]||null,team_b:nameOf[f.team_b]||null };
    }
    const pools = {};
    if (bSport === 'cricket') {
      /* same default points/tie-break merge the public standings route uses */
      const baseCfg = { points: { win: 2, tie: 1, nr: 1, loss: 0 }, tiebreakers: ['nrr'] };
      const st = await this.standings(ed, Object.assign({}, baseCfg, this.cfgOf(ed)));
      const table = st.table || [];
      const poolNames = {}; teamRows.forEach(t => { if (t.pool) (poolNames[t.pool] = poolNames[t.pool] || []).push(t.name); });
      for (const pname of Object.keys(poolNames)) {
        const rows = table.filter(rr => poolNames[pname].indexOf(rr.team) !== -1)
          .map(rr => ({ team: rr.team, pts: rr.pts, nrr: rr.nrr, w: rr.w }));
        const poolFx = fxRows.filter(f => f.stage === 'pool' && f.pool === pname);
        /* a completed fixture WITHOUT an approved result unlocks nothing:
           standings only count approved matches, so qualification must wait
           for approval too - not just the status flag */
        const approvedFx = {};
        if (poolFx.length) {
          const apr = await this.env.DB.prepare("SELECT DISTINCT fixture_id FROM matches WHERE edition_id=? AND approved=1 AND deleted=0 AND fixture_id IN (" + poolFx.map(() => '?').join(',') + ")").bind(ed.id, ...poolFx.map(f => f.id)).all();
          (apr.results || []).forEach(rr => { approvedFx[rr.fixture_id] = true; });
        }
        const complete = poolFx.length > 0 && poolFx.every(f => f.status === 'completed' && approvedFx[f.id]);
        pools[pname] = { complete, order: rules ? Bracket.orderPool(rows, rules) : [] };
      }
    }
    const out = slotRows.map(sl => {
      let res;
      if (sl.source_kind === 'pool_rank' && !rules) res = { unresolved: 'tie-break rules not configured for ' + bSport + ' - configure them before qualification can resolve (item 87)' };
      else if (sl.source_kind === 'manual' && ambiguousNames[sl.source_ref]) res = { unresolved: 'team name "' + sl.source_ref + '" matches ' + ambiguousNames[sl.source_ref] + ' teams in this edition - resolve the duplication first' };
      else {
        res = Bracket.resolveSlot(sl, { pools, fixtures, teams: teamNamesWide });
        if (res.team && ambiguousNames[res.team]) res = { unresolved: 'team name "' + res.team + '" matches ' + ambiguousNames[res.team] + ' teams in this edition - resolve the duplication first' };
      }
      if(res.team&&(this.cfgOf(ed).withdrawnTeams||[]).includes(nameToIdWide[res.team]))res={unresolved:'Qualified team is withdrawn; organizer decision required'};
      return { stage: sl.stage, slot: sl.slot, side: sl.side || '', fixture_label: sl.fixture_label, mapping: sl.source_kind + ' ' + sl.source_ref, resolved: res.team || null, resolved_id: res.team ? (nameToIdWide[res.team] || null) : null, unresolved: res.unresolved || null };
    });
    return { rules, slotRows, teamRows, nameToIdWide, out };
  }

  async headToHead(ed, ta, tb) {
    /* Exact IDs, not same-name innings: never attach another squad's meetings.
       A 51st row detects the display cap; counts/percentages describe latest50 only. */
    const rows = await this.env.DB.prepare(
      "SELECT m.id,m.sport,m.result,m.winner,m.completed_at FROM matches m WHERE m.edition_id=? AND m.approved=1 AND m.published=1 AND m.deleted=0 AND m.completed_at IS NOT NULL AND (" +
      " EXISTS(SELECT 1 FROM fixtures f WHERE f.id=COALESCE(m.fixture_id,CASE WHEN json_valid(m.state_json) THEN json_extract(m.state_json,'$.fixtureId') END) AND f.edition_id=m.edition_id AND f.deleted=0 AND ((f.team_a=? AND f.team_b=?) OR (f.team_a=? AND f.team_b=?)))" +
      " OR (EXISTS(SELECT 1 FROM match_innings i WHERE i.match_id=m.id AND i.edition_id=m.edition_id AND i.team_id=?) AND EXISTS(SELECT 1 FROM match_innings j WHERE j.match_id=m.id AND j.edition_id=m.edition_id AND j.team_id=?))) ORDER BY m.completed_at DESC,m.id LIMIT 51")
      .bind(ed.id, ta.id, tb.id, tb.id, ta.id, ta.id, tb.id).all();
    const an = ta.name.trim().toLowerCase(), bn = tb.name.trim().toLowerCase();
    let aWins = 0, bWins = 0, other = 0;
    const meetings = (rows.results || []).slice(0, 50).map(m => {
      const wn = String(m.winner || '').trim().toLowerCase();
      let outcome = 'other';
      if (an !== bn && wn && wn === an) { aWins++; outcome = 'a'; }
      else if (an !== bn && wn && wn === bn) { bWins++; outcome = 'b'; }
      else other++;
      return { id: m.id, sport: m.sport, result: m.result, winner: m.winner, completed_at: m.completed_at, outcome };
    });
    const decided = aWins + bWins;
    return { a: { id: ta.id, name: ta.name }, b: { id: tb.id, name: tb.name }, played: meetings.length,
      a_wins: aWins, b_wins: bWins, other, a_pct: decided ? Math.round(aWins * 1000 / decided) / 10 : null,
      b_pct: decided ? Math.round(bWins * 1000 / decided) / 10 : null, has_more: (rows.results || []).length > 50,
      note: 'Approved, published, completed matches linked to both team IDs in this edition. Latest 50 meetings only; counts and win percentages describe the shown meetings. Percentages exclude ties, no-results and unresolved winners. Practice included when recorded.', meetings };
  }

  async teamPerformance(ed, team, cfg) {
    /* Exact edition + team IDs only. Never attach same-name ad-hoc matches.
       Public history and totals share approved/published/completed scope. */
    const rows = await this.env.DB.prepare(
      "SELECT m.id,m.sport,m.result,m.winner,m.match_type,m.completed_at,m.state_json FROM matches m WHERE m.edition_id=? AND m.deleted=0 AND m.approved=1 AND m.published=1 AND m.completed_at IS NOT NULL AND (EXISTS(SELECT 1 FROM fixtures f WHERE f.id=COALESCE(m.fixture_id,CASE WHEN json_valid(m.state_json) THEN json_extract(m.state_json,'$.fixtureId') END) AND f.edition_id=m.edition_id AND f.deleted=0 AND (f.team_a=? OR f.team_b=?)) OR EXISTS(SELECT 1 FROM match_innings i WHERE i.match_id=m.id AND i.edition_id=m.edition_id AND i.team_id=?)) ORDER BY m.completed_at DESC,m.id")
      .bind(ed.id, team.id, team.id, team.id).all();
    const totals = { played: 0, wins: 0, losses: 0, ties: 0, no_results: 0, unavailable: 0 };
    const history = (rows.results || []).map(m => {
      let state = {}; try { state = JSON.parse(m.state_json || '{}'); } catch (e) {}
      const sides = state.teams || state.sides || [];
      const names = sides.map(s => typeof s === 'string' ? s : s && s.name);
      let outcome = 'unavailable';
      if (m.sport === 'cricket') {
        const r = state.result || {};
        if (r.type === 'tie') outcome = 'tie';
        else if (r.type === 'nr' || r.type === 'no result') outcome = 'no_result';
        else {
          const valid = cricketStoredResult(state);
          if (valid.winner && valid.winner === m.winner && names.includes(team.name) && names.length === 2 && names[0] !== names[1]) outcome = m.winner === team.name ? 'win' : 'loss';
        }
      } else if (names.includes(team.name) && names.includes(m.winner) && names.length === 2 && names[0] !== names[1]) {
        outcome = m.winner === team.name ? 'win' : 'loss';
      }
      totals.played++;
      const key = { win: 'wins', loss: 'losses', tie: 'ties', no_result: 'no_results', unavailable: 'unavailable' }[outcome];
      totals[key]++;
      return { id: m.id, sport: m.sport, result: m.result, match_type: m.match_type, completed_at: m.completed_at, outcome };
    });
    /* Reuse the owning cricket standings calculation and displayed pool order.
       This is not a new multi-sport ranking engine. Same-name ambiguity stays unresolved. */
    const st = await this.standings(ed, cfg);
    const peers = (await this.env.DB.prepare('SELECT id,name,pool FROM teams WHERE edition_id=?').bind(ed.id).all()).results || [];
    const duplicate = peers.filter(t => t.name === team.name).length > 1;
    const poolIds = peers.filter(t => (t.pool || '-') === (team.pool || '-')).map(t => t.id);
    const table = (st.table || []).filter(r => poolIds.includes(r.team_id));
    const pos = table.findIndex(r => r.team_id === team.id);
    const standing = !duplicate && pos >= 0 ? { sport: 'cricket', pool: team.pool || '-', points: table[pos].pts, position: pos + 1, teams: table.length, note: 'Current cricket pool table order; approved pool matches and manual points corrections, matching Points table.' } : null;
    return { totals, history: history.slice(0, 20), history_total: history.length, standing,
      note: 'Approved, published, completed matches linked to this team ID in this edition. Latest 20 shown. Practice matches included and labelled. Unavailable outcomes are not counted as wins or losses.' };
  }

  async standings(ed, cfg) {
    const pts = (cfg.points || { win: 2, tie: 1, nr: 1, loss: 0 });
    const rows = await this.env.DB.prepare(
      "SELECT i.*, m.match_type, m.approved FROM match_innings i JOIN matches m ON m.id=i.match_id AND m.deleted=0 WHERE i.edition_id=? AND m.approved=1 AND m.match_type='pool'").bind(ed.id).all();
    const byMatch = {};
    for (const r of (rows.results || [])) (byMatch[r.match_id] || (byMatch[r.match_id] = [])).push(r);
    const T = {};
    const trow = (name, tid) => T[name] || (T[name] = { team: name, team_id: tid, p: 0, w: 0, l: 0, t: 0, nr: 0, pts: 0, runsFor: 0, ballsFor: 0, runsAg: 0, ballsAg: 0 });
    for (const mid of Object.keys(byMatch)) {
      const inns = byMatch[mid].sort((a, b2) => a.seq - b2.seq);
      if (inns.length < 2) continue;
      const m = await this.env.DB.prepare("SELECT result, winner, state_json FROM matches WHERE id=?").bind(mid).first();
      let rtype = null; try { rtype = JSON.parse(m.state_json).result; } catch (e) {}
      /* A malformed winner is not an opponent win. Keep the recorded match
         available for review, but do not fabricate standings from it. */
      if (rtype && !['nr', 'no result', 'tie'].includes(rtype.type) &&
          ((m.winner !== inns[0].team_name && m.winner !== inns[1].team_name) ||
           typeof rtype.margin !== 'string' || !rtype.margin.trim() || /\bundefined\b|\bnull\b/i.test(rtype.margin))) continue;
      const a = trow(inns[0].team_name, inns[0].team_id), b2 = trow(inns[1].team_name, inns[1].team_id);
      a.p++; b2.p++;
      /* No-result matches award points but their play never affects NRR.
         Keep this before accumulation, matching the shared client calculator. */
      if (!rtype || rtype.type === 'nr' || rtype.type === 'no result') { a.nr++; b2.nr++; a.pts += pts.nr; b2.pts += pts.nr; continue; }
      const quota = (inn) => inn.all_out ? (inn.quota_balls || inn.legal_balls) : inn.legal_balls;
      a.runsFor += inns[0].runs; a.ballsFor += quota(inns[0]);
      a.runsAg += inns[1].runs; a.ballsAg += inns[1].all_out ? (inns[1].quota_balls || inns[1].legal_balls) : inns[1].legal_balls;
      b2.runsFor += inns[1].runs; b2.ballsFor += quota(inns[1]);
      b2.runsAg += inns[0].runs; b2.ballsAg += inns[0].all_out ? (inns[0].quota_balls || inns[0].legal_balls) : inns[0].legal_balls;
      if (rtype.type === 'tie') { a.t++; b2.t++; a.pts += pts.tie; b2.pts += pts.tie; }
      else {
        const w = m.winner === a.team ? a : b2, l = m.winner === a.team ? b2 : a;
        w.w++; w.pts += pts.win; l.l++; l.pts += (pts.loss || 0);
      }
    }
    /* item 88: walkover/forfeit pool matches carry no innings rows, so the loop
       above skips them. Credit the recorded result from the fixture's teams so
       pool progression reflects the points; NRR stays untouched (no play). */
    const teamRows2 = await this.env.DB.prepare("SELECT id,name FROM teams WHERE edition_id=?").bind(ed.id).all();
    const nameById = {};
    for (const t of (teamRows2.results || [])) nameById[t.id] = t.name;
    const woRows = await this.env.DB.prepare(
      "SELECT m.id, m.winner, m.state_json, f.team_a, f.team_b FROM matches m JOIN fixtures f ON f.id=m.fixture_id AND f.deleted=0 WHERE m.edition_id=? AND m.approved=1 AND m.deleted=0 AND m.match_type='pool' AND NOT EXISTS(SELECT 1 FROM match_innings i WHERE i.match_id=m.id)").bind(ed.id).all();
    for (const m of (woRows.results || [])) {
      let rtype = null; try { rtype = JSON.parse(m.state_json || '{}').result; } catch (e) {}
      if (!rtype || (rtype.type !== 'walkover' && rtype.type !== 'forfeit')) continue;
      const aName = nameById[m.team_a], bName = nameById[m.team_b];
      if (!aName || !bName) continue;
      const a = trow(aName, m.team_a), b2 = trow(bName, m.team_b);
      a.p++; b2.p++;
      const wn = String(m.winner || '').trim().toLowerCase();
      const w = wn === a.team.trim().toLowerCase() ? a : (wn === b2.team.trim().toLowerCase() ? b2 : null);
      if (w) { const l = w === a ? b2 : a; w.w++; w.pts += pts.win; l.l++; l.pts += (pts.loss || 0); }
      else { a.nr++; b2.nr++; a.pts += pts.nr; b2.pts += pts.nr; }
    }
    const bpo = 6;
    const table = Object.values(T).map(r => Object.assign(r, {
      nrr: (r.ballsFor && r.ballsAg) ? +((r.runsFor * bpo / r.ballsFor) - (r.runsAg * bpo / r.ballsAg)).toFixed(3) : 0
    }));
    /* item 99: organizer manual points corrections, each with a recorded reason */
    const adjRows = await this.env.DB.prepare(
      "SELECT team_id, SUM(delta) delta, COUNT(*) n FROM points_adjustments WHERE edition_id=? GROUP BY team_id").bind(ed.id).all();
    const adjBy = {};
    for (const a of (adjRows.results || [])) adjBy[a.team_id] = a;
    for (const r of table) {
      const a = adjBy[r.team_id];
      if (a && a.delta) { r.pts += a.delta; r.adj = a.delta; }
    }
    /* a team with a correction but no completed matches still belongs on the table */
    for (const tid of Object.keys(adjBy)) {
      if (table.some(r => r.team_id === tid)) continue;
      const a = adjBy[tid];
      if (!a.delta) continue;
      const t = await this.env.DB.prepare("SELECT name FROM teams WHERE id=?").bind(tid).first();
      if (!t) continue;
      table.push({ team: t.name, team_id: tid, p: 0, w: 0, l: 0, t: 0, nr: 0, pts: a.delta, adj: a.delta, runsFor: 0, ballsFor: 0, runsAg: 0, ballsAg: 0, nrr: 0 });
    }
    /* item 91: shared comparator - the reported tie-break list is the one
       actually applied (invalid/absent config falls back to nrr only) */
    const tbs = Standings.validTiebreakers(cfg.tiebreakers).rules || ['nrr'];
    Standings.sortTable(table, tbs);
    return { pointsRule: pts, tiebreakers: tbs, table };
  }


  broadcast(msg) {
    for (const ws of this.state.getWebSockets()) {
      try { ws.send(msg); } catch (e) { }
    }
  }

  async webSocketMessage(ws, message) { }
  async webSocketClose(ws, code, reason) { }
  async webSocketError(ws, error) { }
}

/* ---------- minimal genuine .xlsx writer (no dependencies) ----------
   Stored-entry (uncompressed) ZIP container + the five required spreadsheet
   parts, inline strings so no sharedStrings part is needed. Numbers stay
   numeric cells; everything else is an inline string. */
function crc32(bytes) {
  let table = crc32.t;
  if (!table) {
    table = crc32.t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); table[n] = c >>> 0; }
  }
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ table[(crc ^ bytes[i]) & 0xFF];
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function zipStore(files) {
  const enc = new TextEncoder();
  const chunks = [], central = [];
  let offset = 0;
  for (const f of files) {
    const nameB = enc.encode(f.name), data = f.data, crc = crc32(data), size = data.length;
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true);
    lh.setUint32(14, crc, true); lh.setUint32(18, size, true); lh.setUint32(22, size, true);
    lh.setUint16(26, nameB.length, true);
    chunks.push(new Uint8Array(lh.buffer), nameB, data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true);
    ch.setUint32(16, crc, true); ch.setUint32(20, size, true); ch.setUint32(24, size, true);
    ch.setUint16(28, nameB.length, true); ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), nameB);
    offset += 30 + nameB.length + size;
  }
  const cdSize = central.reduce((a, c) => a + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  const out = new Uint8Array(offset + cdSize + 22);
  let p = 0;
  for (const c of chunks) { out.set(c, p); p += c.length; }
  for (const c of central) { out.set(c, p); p += c.length; }
  out.set(new Uint8Array(end.buffer), p);
  return out;
}

function xlsxCol(i) {
  let s = ''; i++;
  while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); }
  return s;
}

function buildXlsx(sheetName, rows) {
  const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const enc = new TextEncoder();
  const sheetRows = rows.map((r, ri) => '<row r="' + (ri + 1) + '">' + r.map((c, ci) => {
    const ref = xlsxCol(ci) + (ri + 1);
    if (typeof c === 'number' && isFinite(c)) return '<c r="' + ref + '"><v>' + c + '</v></c>';
    return '<c r="' + ref + '" t="inlineStr"><is><t xml:space="preserve">' + esc(c) + '</t></is></c>';
  }).join('') + '</row>').join('');
  const name = String(sheetName || 'Report').replace(/[\[\]\*\?\/\\:]/g, ' ').slice(0, 31) || 'Report';
  const parts = [
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="' + esc(name) + '" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
    ['xl/worksheets/sheet1.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + sheetRows + '</sheetData></worksheet>']
  ];
  return zipStore(parts.map(([n, x]) => ({ name: n, data: enc.encode(x) })));
}

/* Genuine PDF report (item 113): minimal hand-built PDF document - tabular
   text in Courier (standard-14 fonts, no embedding), A4 portrait, paginated,
   column headers repeated per page. Not HTML-renamed-.pdf, no browser-print
   detour. Text is written as single-byte WinAnsi; characters outside cp1252
   are replaced with '?' rather than emitting an invalid file. */
/* scan report rows for characters the PDF WinAnsi path cannot render;
   returns up to 8 {r, c, ch} so the route can refuse with a useful error */
export function pdfUnsupportedCells(rows) {
  const CP1252_MAP = '\u2018\u2019\u201A\u201C\u201D\u201E\u2013\u2014\u2026\u2022\u2039\u203A\u20AC\u2122';
  const re = new RegExp('[' + CP1252_MAP + ']', 'g');
  const out = [];
  for (let r = 0; r < rows.length && out.length < 8; r++) {
    for (let c = 0; c < (rows[r] || []).length && out.length < 8; c++) {
      const v = String(rows[r][c] == null ? '' : rows[r][c]).replace(re, '');
      for (const ch of v) {
        if (!/^[\x20-\x7E\x80-\xFF]$/.test(ch) || /^[\x7F\x81\x8D\x8F\x90\x9D]$/.test(ch)) { out.push({ r, c, ch }); break; }
      }
    }
  }
  return out;
}

/* 422 page for unrenderable characters; every interpolated value is escaped */
export function buildPdfRefusalHtml(badCells, rows) {
  const h = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const chars = badCells.map((b) => b.ch).filter((v, i, a) => a.indexOf(v) === i).slice(0, 5);
  const first = badCells[0];
  const colName = (rows[0] || [])[first.c];
  const msg = 'PDF export cannot render ' + chars.map((c) => '&quot;' + h(c) + '&quot; (U+' + c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0') + ')').join(', ')
    + ' - found in column &quot;' + h(colName || 'column ' + (first.c + 1)) + '&quot;, row ' + (first.r + 1) + '. '
    + 'Use the CSV or Excel format for this report instead; both preserve every character.';
  return '<!doctype html><meta charset=utf-8><title>PDF export not possible</title>'
    + '<body style="font-family:system-ui;max-width:560px;margin:60px auto;padding:0 20px;line-height:1.5">'
    + '<h2 style="margin:0 0 12px">PDF export not possible for this report</h2><p>' + msg + '</p>'
    + '<p><a href="javascript:history.back()">&larr; Back to reports</a></p></body>';
}

/* item 112: empty-scorecards note decision, pure so a stub-count harness can
   cover every branch. Observation language only: zero innings rows plus
   approved matches proves no innings scorecards are recorded for this
   edition/sport, not how the matches were recorded. The counts are
   edition/sport-scoped, so the note names the Results report (whose own
   filters still apply) instead of claiming the current filtered matches
   exist. Returns null when the plain empty note should be used. */
/* which filters each report actually applies - shared by the export route, the
   report-preview route (validation scope) and its tests */
/* item 112: single CSV serializer shared by the export route and the parity
   tests, so a test can prove the download carries exactly the rows Preview
   counted - no second implementation to drift. */
export function reportCsv(rows) {
  return rows.map(r => r.map(v => {
    const s2 = String(v == null ? '' : v);
    return /[",\n]/.test(s2) ? '"' + s2.replace(/"/g, '""') + '"' : s2;
  }).join(',')).join('\n');
}

/* Board exports preserve recorded totals, optional detail and missing data.
   No board totals, penalties or chess outcomes are recalculated. */
export function boardReportRows(m) {
  let r; try { r = JSON.parse(m.state_json); } catch (e) {}
  const cell = v => (typeof v === 'string' || typeof v === 'number') ? String(v) : '';
  const rows = [], add = (section,field,value) => rows.push([m.id,m.sport,section,field,cell(value)]);
  add('Match','Recorded result',m.result || '');
  if (!r || typeof r !== 'object' || Array.isArray(r)) {
    add('Match','Detail','Recorded detail unavailable'); return rows;
  }
  add('Match','Participant A',r.a); add('Match','Participant B',r.b);
  if (m.sport === 'chess') {
    add('Chess','Outcome',r.outcome); add('Chess','Round',r.round);
    add('Chess','White',r.white === 'A' ? r.a : r.white === 'B' ? r.b : '');
  } else {
    add('Match totals','Score A',r.scoreA); add('Match totals','Score B',r.scoreB);
    if (Array.isArray(r.boards) && r.boards.length) r.boards.forEach((bd,i) => {
      const section = 'Board ' + (i+1);
      if (!bd || typeof bd !== 'object' || Array.isArray(bd)) {
        add(section,'Detail','Recorded detail unavailable'); return;
      }
      add(section,'Score A',bd.a); add(section,'Score B',bd.b);
      if (bd.penA != null) add(section,'Penalty A',bd.penA);
      if (bd.penB != null) add(section,'Penalty B',bd.penB);
    });
    else add('Boards','Detail','Board detail not recorded');
  }
  return rows;
}

export const REPORT_APPLIES = {
  fixtures: ['sport', 'team'], results: ['sport', 'team', 'match'], points: ['team'],
  scorecards: ['sport', 'team', 'match'], boardcards: ['sport', 'match'], batting: ['player', 'match', 'team'],
  bowling: ['player', 'match', 'team'], players: ['player', 'team'],
  summary: [], activity: [], audit: []
};

/* item 112: pure decision for the report-preview scope validation, kept
   separate from the DB probes so every branch is unit-testable. raw = the
   filter strings as supplied; probes = existence facts gathered by the route
   (exact case-insensitive matches and literal-substring counts, edition-scoped,
   deleted excluded). Only filters the report APPLIES are validated - the rest
   stay disclosed as ignored, never validated. Rejections are 404 with a
   message that distinguishes exact misses from partial-name existence without
   claiming the download narrows to an exact id. Combination mismatches
   (team/match exists but not under the selected sport, names shared by
   several records) are warnings, not errors - the filtered report is then
   honestly empty or honestly broad. */
export function previewFilterDecision(raw, probes) {
  const warnings = [];
  const sportKnown = probes.sportKnown;
  if (raw.sport && !sportKnown)
    return { reject: { status: 400, error: 'unknown-sport', message: 'unknown sport filter - valid: cricket, badminton, volleyball, tabletennis, basketball, kabaddi, khokho, carrom, chess' }, warnings: warnings };
  if (raw.team && probes.team) {
    if (!probes.team.exact) {
      return { reject: { status: 404, error: 'team-not-found', message: probes.team.partial ? 'no team named exactly "' + raw.team + '" in this edition - ' + probes.team.partial + ' partial name match(es) exist; the download matches names partially, so pick the exact team from the list' : 'no team named "' + raw.team + '" in this edition' }, warnings: warnings };
    }
    if (raw.sport && probes.team.sports.indexOf(raw.sport) === -1)
      warnings.push('team "' + raw.team + '" exists in this edition but not under sport ' + raw.sport + ' - the filtered report will likely be empty');
    if (probes.team.exact > 1)
      warnings.push(probes.team.exact + ' teams share the exact name "' + raw.team + '" - the name filter covers all of them');
    if (/[%_]/.test(raw.team))
      /* the probes count escaped-literal matches but the download's LIKE is
         unescaped, so for wildcard names no exact overlap count is claimed -
         only that the filter may match more */
      warnings.push('team name "' + raw.team + '" contains SQL wildcard characters (%/_) - the download filter treats them as wildcards and may match more teams than the exact name');
    else if (probes.team.overlap)
      warnings.push('the download matches names partially - "' + raw.team + '" also matches ' + probes.team.overlap + ' other team name(s) in this edition');
  }
  if (raw.player && probes.player) {
    if (!probes.player.exact) {
      return { reject: { status: 404, error: 'player-not-found', message: probes.player.partial ? 'no player named exactly "' + raw.player + '" in this edition - ' + probes.player.partial + ' partial name match(es) exist; the download matches names partially, so pick the exact player from the list' : 'no player named "' + raw.player + '" in this edition' }, warnings: warnings };
    }
    if (probes.player.exact > 1)
      warnings.push(probes.player.exact + ' players share the exact name "' + raw.player + '" - the name filter covers all of them');
    if (/[%_]/.test(raw.player))
      warnings.push('player name "' + raw.player + '" contains SQL wildcard characters (%/_) - the download filter treats them as wildcards and may match more players than the exact name');
    else if (probes.player.overlap)
      warnings.push('the download matches names partially - "' + raw.player + '" also matches ' + probes.player.overlap + ' other player name(s) in this edition');
  }
  if (raw.match && probes.match) {
    if (!probes.match.exact) {
      return { reject: { status: 404, error: 'match-not-found', message: probes.match.partial ? 'no match with exact id "' + raw.match + '" in this edition - ' + probes.match.partial + ' partial id match(es) exist; pick the match from the list' : 'no match "' + raw.match + '" in this edition' }, warnings: warnings };
    }
    if (raw.sport && probes.match.sports.indexOf(raw.sport) === -1)
      warnings.push('match ' + raw.match + ' is not a ' + raw.sport + ' match - the filtered report will likely be empty');
    if (/[%_]/.test(raw.match))
      /* match ids are filtered by LIKE too - disclose wildcard characters in a
         recorded id the same way, with no exact overlap count claimed */
      warnings.push('match id "' + raw.match + '" contains SQL wildcard characters (%/_) - the download filter treats them as wildcards and may match more matches than the exact id');
    else if (probes.match.overlap)
      warnings.push('the report matches match ids partially - exact id "' + raw.match + '" is also a substring of ' + probes.match.overlap + ' other match id(s), so the rows may include those matches too');
  }
  return { reject: null, warnings: warnings };
}

/* item 112: flags malformed recorded result text (legacy bad rows such as
   "? won by undefined") without altering it - the preview shows values exactly
   as recorded and warns instead of presenting them as plausible results. */
export function malformedResultRows(columns, rows) {
  /* recorded-result text can sit under different column names per report:
     results uses 'result', scorecards uses 'match_result'. Check every
     supported recorded-result column; a row counts once however many of its
     result columns are bad. */
  const cis = [];
  for (const cname of ['result', 'match_result']) { const i = columns.indexOf(cname); if (i !== -1) cis.push(i); }
  if (!cis.length) return 0;
  let n = 0;
  for (const r of rows) {
    for (const ci of cis) {
      const v = String(r[ci] == null ? '' : r[ci]);
      if (/\bundefined\b|\bnull\b/i.test(v) || /^\?\s+won\b/.test(v)) { n++; break; }
    }
  }
  return n;
}

export function scorecardsEmptyNote(inningsN, matchN, sport) {
  if (inningsN > 0 || matchN <= 0) return null;
  return 'Approved ' + (sport ? sport + ' ' : '') + 'match results exist, but no innings scorecards are recorded for this edition'
    + (sport ? ' and sport' : '') + '. See the Results report; its applicable filters still apply.';
}

/* print-ready report page (the browser's Print / Save as PDF is its PDF
   path); exported so the stub harness renders the exact document bytes. */
export function buildPrintHtml(title, edition, sportWhere, generated, rows, emptyNote) {
  const escH = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const tbl = (emptyNote ? '<p>' + escH(emptyNote) + '</p>' : '') + '<table>' + rows.map((r, i) => '<tr>' + r.map(c => (i === 0 ? '<th>' : '<td>') + escH(c) + (i === 0 ? '</th>' : '</td>')).join('') + '</tr>').join('') + '</table>';
  return '<!doctype html><html><head><meta charset="utf-8"><title>OUTR GSS - ' + escH(title) + '</title><style>' +
    'body{font-family:system-ui,sans-serif;margin:24px;color:#111}' +
    '.note{background:#fff7e0;border:1px solid #e0c060;padding:8px 10px;font-size:13px;margin-bottom:14px}' +
    '@media print{.note{display:none}body{margin:8mm}}' +
    '</style></head><body>' +
    '<div class="note">Use your browser\'s Print (Ctrl/Cmd+P) and choose "Save as PDF" for a PDF copy.</div>' +
    '<h1>OUTR GSS - ' + escH(title) + '</h1>' +
    '<p class="meta">' + escH(edition) + (sportWhere ? ' · sport: ' + escH(sportWhere) : '') + ' · generated ' + escH(generated) + ' IST</p>' +
    tbl + '</body></html>';
}

export function buildPdf(title, subtitle, rows, emptyNote) {
  const PAGE_W = 595, PAGE_H = 842, MARGIN = 40, LINE_H = 11, MAXCHARS = 95, LINES_PER_PAGE = 62, COL_CAP = 50;
  /* WinAnsi: map common Unicode punctuation to its cp1252 byte so nothing
     mappable is lost; only characters with no cp1252 form become '?'. */
  const CP1252 = { '\u2018': '\x91', '\u2019': '\x92', '\u201A': '\x82', '\u201C': '\x93', '\u201D': '\x94', '\u201E': '\x84', '\u2013': '\x96', '\u2014': '\x97', '\u2026': '\x85', '\u2022': '\x95', '\u2039': '\x8B', '\u203A': '\x9B', '\u20AC': '\x80', '\u2122': '\x99' };
  const mappable = (v) => String(v == null ? '' : v)
    .replace(/[\u2018\u2019\u201A\u201C\u201D\u201E\u2013\u2014\u2026\u2022\u2039\u203A\u20AC\u2122]/g, (ch) => CP1252[ch]);
  const unmappableOf = (v) => {
    const bad = [];
    for (const ch of mappable(v)) if (!/^[\x20-\x7E\x80-\xFF]$/.test(ch) || /^[\x7F\x81\x8D\x8F\x90\x9D]$/.test(ch)) bad.push(ch);
    return bad;
  };
  /* never silently corrupt: unmappable characters throw; the export route
     pre-checks with pdfUnsupportedCells and returns a useful 422 instead */
  const safe = (v) => {
    const bad = unmappableOf(v);
    if (bad.length) {
      const e = new Error('PDF-UNSUPPORTED-CHARS');
      e.unsupported = bad.slice(0, 5);
      throw e;
    }
    return mappable(v);
  };
  const pdfStr = (v) => safe(v).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

  const cols = Math.max(1, (rows[0] || []).length);
  const widths = [];
  for (let c = 0; c < cols; c++) {
    let w = 4;
    for (const r of rows) w = Math.max(w, Math.min(COL_CAP, safe(r[c]).length));
    widths.push(w);
  }
  const totalW = () => widths.reduce((a, b) => a + b, 0) + (cols - 1);
  let guard = 0;
  while (totalW() > MAXCHARS && guard++ < 500) {
    let widest = 0;
    for (let c = 1; c < cols; c++) if (widths[c] > widths[widest]) widest = c;
    if (widths[widest] <= 4) break;
    widths[widest]--;
  }
  /* word-wrap one cell to the column width; no characters are dropped.
     overlong words are hard-split at the width. */
  const wrapCell = (v, w) => {
    const s2 = safe(v);
    const out = [];
    let cur = '';
    for (const word of s2.split(' ')) {
      if (!cur) { cur = word; continue; }
      if ((cur + ' ' + word).length <= w) { cur += ' ' + word; continue; }
      out.push(cur); cur = word;
    }
    if (cur || !out.length) out.push(cur);
    const finalLines = [];
    for (const l of out) {
      if (l.length <= w) { finalLines.push(l); continue; }
      for (let i = 0; i < l.length; i += w) finalLines.push(l.slice(i, i + w));
    }
    return finalLines;
  };
  /* one data row -> one or more physical lines; cells never truncated */
  const rowLines = (r) => {
    const wrapped = [];
    for (let c = 0; c < cols; c++) wrapped.push(wrapCell(r[c], widths[c]));
    const n = Math.max(1, ...wrapped.map((w2) => w2.length));
    const out = [];
    for (let li = 0; li < n; li++) {
      let line = '';
      for (let c = 0; c < cols; c++) {
        const cell = wrapped[c][li] || '';
        line += (c ? ' ' : '') + cell + ' '.repeat(widths[c] - cell.length);
      }
      out.push(line);
    }
    return out;
  };
  const headerLines = rows.length ? rowLines(rows[0]) : [];
  const rule = '-'.repeat(Math.max(4, totalW()));

  /* paginate: header repeats on every page; a multi-line row is never split
     unless it is taller than a whole page - then it splits with a visible
     continuation marker so no content is lost or ambiguous */
  const pages = [];
  let cur = [], curLines = 0;
  const CONT = '--- row continued ---';
  for (let i = 1; i < rows.length; i++) {
    const rl = rowLines(rows[i]);
    if (rl.length > LINES_PER_PAGE) {
      if (cur.length) { pages.push(cur); cur = []; curLines = 0; }
      pages.push(rl.slice(0, LINES_PER_PAGE).map((l) => [l]));
      let off = LINES_PER_PAGE;
      while (off < rl.length) {
        pages.push([CONT].concat(rl.slice(off, off + LINES_PER_PAGE - 1).map((l) => [l])));
        off += LINES_PER_PAGE - 1;
      }
      continue;
    }
    if (curLines + rl.length > LINES_PER_PAGE) { pages.push(cur); cur = []; curLines = 0; }
    cur.push(rl); curLines += rl.length;
  }
  /* a table with no data rows must SAY so, not render a bare header */
  if (rows.length <= 1) cur.push(wrapCell(String(emptyNote || '(no rows)'), MAXCHARS));
  if (cur.length || !pages.length) pages.push(cur);

  const objects = []; // [objNum, string]
  const pageCount = pages.length;
  objects.push([1, '<< /Type /Catalog /Pages 2 0 R >>']);
  const kids = pages.map((_, i) => (5 + 2 * i) + ' 0 R').join(' ');
  objects.push([2, '<< /Type /Pages /Kids [' + kids + '] /Count ' + pageCount + ' >>']);
  objects.push([3, '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>']);
  objects.push([4, '<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold /Encoding /WinAnsiEncoding >>']);
  pages.forEach((pg, i) => {
    const pageNum = 5 + 2 * i, contentNum = 6 + 2 * i;
    let stream = 'BT /F2 12 Tf ' + MARGIN + ' ' + (PAGE_H - MARGIN) + ' Td (' + pdfStr(title) + ') Tj ET\n';
    if (subtitle) stream += 'BT /F1 8 Tf ' + MARGIN + ' ' + (PAGE_H - MARGIN - 14) + ' Td (' + pdfStr(subtitle) + ') Tj ET\n';
    stream += 'BT /F2 9 Tf ' + LINE_H + ' TL ' + MARGIN + ' ' + (PAGE_H - MARGIN - 32) + ' Td\n';
    stream += headerLines.map((l) => '(' + pdfStr(l) + ') Tj T*').join(' ') + '\n';
    stream += '(' + pdfStr(rule) + ') Tj T*\n';
    stream += '/F1 9 Tf\n';
    stream += pg.flat().map((l) => '(' + pdfStr(l) + ') Tj T*').join('\n') + '\nET\n';
    stream += 'BT /F1 8 Tf ' + MARGIN + ' 24 Td (Page ' + (i + 1) + ' of ' + pageCount + ') Tj ET';
    objects.push([pageNum, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + PAGE_W + ' ' + PAGE_H + '] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ' + contentNum + ' 0 R >>']);
    objects.push([contentNum, '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream']);
  });
  objects.sort((a, b) => a[0] - b[0]);

  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets = [];
  for (const [num, body] of objects) {
    offsets[num] = out.length;
    out += num + ' 0 obj\n' + body + '\nendobj\n';
  }
  const xrefPos = out.length;
  const maxObj = objects.length ? objects[objects.length - 1][0] : 0;
  out += 'xref\n0 ' + (maxObj + 1) + '\n0000000000 65535 f \n';
  for (let n = 1; n <= maxObj; n++) out += String(offsets[n]).padStart(10, '0') + ' 00000 n \n';
  out += 'trailer\n<< /Size ' + (maxObj + 1) + ' /Root 1 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF';

  const bytes = new Uint8Array(out.length);
  for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 0xff;
  return bytes;
}

/* Display/persistence safety: never invent a winner from incomplete result data. */
export function cricketStoredResult(state) {
  const r = state && state.result;
  if (!r || typeof r !== 'object') return { text: 'Result unavailable - invalid recorded data', winner: null };
  if (r.type === 'tie') return { text: 'Match tied', winner: null };
  if (r.type === 'nr' || r.type === 'no result') return { text: 'No result', winner: null };
  const t = Number.isInteger(r.winner) && (r.winner === 0 || r.winner === 1) && state.teams && state.teams[r.winner];
  const margin = typeof r.margin === 'string' ? r.margin.trim() : '';
  if (!t || typeof t.name !== 'string' || !t.name.trim() || !margin || /\bundefined\b|\bnull\b/i.test(margin))
    return { text: 'Result unavailable - invalid recorded data', winner: null };
  return { text: t.name + ' won by ' + margin, winner: t.name };
}
