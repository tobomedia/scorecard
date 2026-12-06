// Scorecard server: live score relay, anonymous usage stats and the admin API.
//
// Live scores: one LiveMatch Durable Object per live match holds the latest state and pushes it
// to viewers over WebSockets. Only the phone that started the match can update it: its first PUT
// sets a secret key (stored as a SHA-256 hash), and every later PUT must present the same key.
//
//   PUT  /m/:id      Authorization: Bearer <key>   body: match state JSON  -> store + broadcast
//   GET  /m/:id                                                             -> latest state
//   GET  /m/:id/ws   (WebSocket, ?role=scorer for the scoring phone)        -> state now + updates
//
// Viewers are counted from open viewer sockets and pushed to everyone as { viewers, peak }.
// Matches are deleted 30 days after their last update.
//
// Usage stats: POST /e with anonymous events (no IDs, no IP stored; country from Cloudflare).
// One Stats Durable Object keeps daily totals, recent errors and a register of live matches.
//
// Presence: GET /p (WebSocket) while the app is open and visible: { s: screen } messages. One
// Presence Durable Object counts who's using the app right now (no IDs: just screen/device/country).
//
// Admin: GET /admin/stats?days=30 and GET /admin/realtime with Authorization: Bearer <ADMIN_KEY>.

import { DurableObject } from 'cloudflare:workers';

const ID_RE = /^\/m\/([A-Za-z0-9_-]{16,64})(\/ws)?$/;
const MAX_BODY = 64 * 1024;
const MIN_KEY = 24;
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const EVENTS = new Set(['open', 'match_start', 'match_end', 'live_start', 'share', 'copy_link', 'error', 'session_end']);
const SCREEN_RE = /^[a-z-]{1,20}$/;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
};

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS },
});

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* constant-time-ish compare for the admin key */
function sameKey(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const stats = (env) => env.STATS.get(env.STATS.idFromName('global'));
const presence = (env) => env.PRESENCE.get(env.PRESENCE.idFromName('global'));
const clip = (s, n) => String(s ?? '').slice(0, n);

export default {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(req.url);
    if (url.pathname === '/') return json({ ok: true, service: 'scorecard-live' });

    // anonymous usage events: always answer quickly, even if storing fails
    if (url.pathname === '/e' && req.method === 'POST') {
      const body = await req.text();
      if (body.length > 8 * 1024) return json({ error: 'too large' }, 413);
      let list;
      try { list = JSON.parse(body); } catch { return json({ error: 'bad json' }, 400); }
      list = (Array.isArray(list) ? list : [list]).slice(0, 20).filter((e) => e && EVENTS.has(e.e));
      if (!list.length) return json({ ok: true });
      const country = clip(req.cf?.country || 'XX', 2);
      const num = (x, max) => (Number.isFinite(x) ? Math.max(0, Math.min(Math.round(x), max)) : 0);
      const clean = list.map((e) => ({
        e: e.e, sport: clip(e.sport, 30), v: clip(e.v, 24), d: clip(e.d, 12), i: !!e.i,
        ms: Number.isFinite(e.ms) ? Math.max(0, Math.min(e.ms, 120000)) : null, err: clip(e.err, 300), country,
        src: clip(e.src, 60), nv: !!e.nv, fd: !!e.fd, fw: !!e.fw, fm: !!e.fm, ns: !!e.ns,
        secs: num(e.secs, 6 * 3600), views: num(e.views, 1000),
        screens: Object.fromEntries(Object.entries(e.screens && typeof e.screens === 'object' ? e.screens : {})
          .filter(([k]) => SCREEN_RE.test(k)).slice(0, 15).map(([k, n]) => [k, num(n, 500)])),
      }));
      ctx.waitUntil(stats(env).record(clean).catch(() => {}));
      return json({ ok: true });
    }

    if (url.pathname === '/p') {
      if (req.headers.get('Upgrade') !== 'websocket') return json({ error: 'expected websocket' }, 426);
      const fwd = new Request(req.url, req);
      fwd.headers.set('x-country', clip(req.cf?.country || 'XX', 2));
      return presence(env).fetch(fwd);
    }

    if (url.pathname === '/admin/realtime' && req.method === 'GET') {
      if (!env.ADMIN_KEY) return json({ error: 'admin key not configured' }, 503);
      const key = (req.headers.get('Authorization') || '').replace(/^Bearer\s*/i, '');
      if (!sameKey(key, env.ADMIN_KEY)) return json({ error: 'forbidden' }, 403);
      return json(await presence(env).snapshot());
    }

    if (url.pathname === '/admin/stats' && req.method === 'GET') {
      if (!env.ADMIN_KEY) return json({ error: 'admin key not configured' }, 503);
      const key = (req.headers.get('Authorization') || '').replace(/^Bearer\s*/i, '');
      if (!sameKey(key, env.ADMIN_KEY)) return json({ error: 'forbidden' }, 403);
      const days = Math.max(1, Math.min(400, parseInt(url.searchParams.get('days'), 10) || 30));
      return json(await stats(env).report(days));
    }

    const m = url.pathname.match(ID_RE);
    if (!m) return json({ error: 'not found' }, 404);
    const stub = env.LIVE.get(env.LIVE.idFromName(m[1]));
    return stub.fetch(req);
  },
};

export class LiveMatch extends DurableObject {
  async fetch(req) {
    const url = new URL(req.url);
    const id = url.pathname.match(ID_RE)?.[1];

    if (url.pathname.endsWith('/ws')) {
      if (req.headers.get('Upgrade') !== 'websocket') return json({ error: 'expected websocket' }, 426);
      const role = url.searchParams.get('role') === 'scorer' ? 'scorer' : 'viewer';
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, [role]); // hibernatable: no cost while idle
      server.send(this.message(await this.ctx.storage.get('rec')));
      if (role === 'viewer') this.ctx.waitUntil(this.viewersChanged(id));
      else server.send(JSON.stringify(await this.counts()));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (req.method === 'GET') {
      const rec = await this.ctx.storage.get('rec');
      return rec ? json({ ...this.payload(rec), ...(await this.counts()) }) : json({ error: 'not found' }, 404);
    }

    if (req.method === 'PUT') {
      const body = await req.text(); // always read the body before replying
      const key = (req.headers.get('Authorization') || '').replace(/^Bearer\s*/i, '');
      if (key.length < MIN_KEY) return json({ error: 'missing key' }, 401);
      if (body.length > MAX_BODY) return json({ error: 'too large' }, 413);
      let state;
      try { state = JSON.parse(body); } catch { return json({ error: 'bad json' }, 400); }
      if (!state || typeof state !== 'object') return json({ error: 'bad state' }, 400);

      const keyHash = await sha256(key);
      const prev = await this.ctx.storage.get('rec');
      if (prev && prev.keyHash !== keyHash) return json({ error: 'forbidden' }, 403);

      const rec = { keyHash, state, updatedAt: Date.now(), seq: (prev?.seq || 0) + 1 };
      await this.ctx.storage.put('rec', rec);
      await this.ctx.storage.put('id', id);
      await this.ctx.storage.setAlarm(rec.updatedAt + TTL_MS);
      const msg = this.message(rec);
      for (const ws of this.ctx.getWebSockets()) {
        try { ws.send(msg); } catch { /* socket already gone */ }
      }
      const counts = await this.counts();
      this.ctx.waitUntil(this.register(id, rec, counts));
      return json({ ok: true, updatedAt: rec.updatedAt, seq: rec.seq, ...counts });
    }

    return json({ error: 'method not allowed' }, 405);
  }

  payload(rec) {
    return { state: rec.state, updatedAt: rec.updatedAt, seq: rec.seq, serverNow: Date.now() };
  }

  message(rec) {
    return JSON.stringify(rec ? this.payload(rec) : { gone: true, serverNow: Date.now() });
  }

  /* open viewer sockets, ignoring one that is closing right now */
  async counts(closing) {
    const viewers = this.ctx.getWebSockets('viewer').filter((w) => w !== closing && w.readyState === 1).length;
    let peak = (await this.ctx.storage.get('peak')) || 0;
    if (viewers > peak) { peak = viewers; await this.ctx.storage.put('peak', peak); }
    return { viewers, peak };
  }

  async viewersChanged(id, closing) {
    const counts = await this.counts(closing);
    const msg = JSON.stringify({ ...counts, serverNow: Date.now() });
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === closing) continue;
      try { ws.send(msg); } catch { /* gone */ }
    }
    const rec = await this.ctx.storage.get('rec');
    if (rec) await this.register(id || (await this.ctx.storage.get('id')), rec, counts);
  }

  /* tell the admin register what's live (summary only, never the key) */
  async register(id, rec, counts) {
    if (!id) return;
    try {
      await stats(this.env).liveUpdate({
        id, sum: clip(rec.state?.sum, 120), sport: clip(rec.state?.s?.n || rec.state?.k, 30),
        ended: !!(rec.state?.end || rec.state?.stop), viewers: counts.viewers, peak: counts.peak, updatedAt: rec.updatedAt,
      });
    } catch { /* stats are best-effort */ }
  }

  // Viewers may send "ping"; reply so they can tell the connection is alive.
  webSocketMessage(ws, msg) {
    if (msg === 'ping') ws.send(JSON.stringify({ pong: true, serverNow: Date.now() }));
  }

  async webSocketClose(ws, code) {
    try { ws.close(code === 1005 ? 1000 : code, 'bye'); } catch { /* already closed */ }
    if (this.ctx.getTags(ws).includes('viewer')) await this.viewersChanged(null, ws);
  }

  // 30 days after the last update: delete the match and disconnect viewers.
  async alarm() {
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(JSON.stringify({ gone: true, serverNow: Date.now() })); ws.close(1000, 'expired'); } catch { /* gone */ }
    }
    await this.ctx.storage.deleteAll();
  }
}

/* One instance ('global'): daily totals, recent errors, and live matches for the admin panel. */
export class Stats extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS daily (day TEXT, metric TEXT, dim TEXT, n INTEGER, PRIMARY KEY (day, metric, dim))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS errors (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, msg TEXT, ver TEXT, device TEXT, country TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS live (id TEXT PRIMARY KEY, sum TEXT, sport TEXT, ended INTEGER, viewers INTEGER, peak INTEGER, updated INTEGER)`);
  }

  bump(day, metric, dim, by = 1) {
    if (!by) return;
    this.sql.exec(`INSERT INTO daily (day, metric, dim, n) VALUES (?, ?, ?, ?)
      ON CONFLICT (day, metric, dim) DO UPDATE SET n = n + excluded.n`, day, metric, String(dim || '?'), by);
  }

  async record(list) {
    const day = new Date().toISOString().slice(0, 10);
    for (const e of list) {
      this.bump(day, 'event', e.e);
      if (e.sport && (e.e === 'match_start' || e.e === 'match_end')) this.bump(day, `${e.e}_sport`, e.sport);
      if (e.e === 'open') {
        this.bump(day, 'country', e.country);
        this.bump(day, 'device', `${e.d || '?'}${e.i ? ' app' : ' browser'}`);
        this.bump(day, 'version', e.v || '?');
        if (e.ms != null) this.bump(day, 'load', e.ms < 1000 ? '<1s' : e.ms < 2000 ? '1–2s' : e.ms < 4000 ? '2–4s' : '4s+');
        this.bump(day, 'source', e.src || 'direct');
        this.bump(day, 'visitor', e.nv ? 'new' : 'returning');
        // first visit today / this week / this month, decided on the phone (no IDs sent)
        if (e.fd) this.bump(day, 'uniq', 'day');
        if (e.fw) this.bump(day, 'uniq', 'week');
        if (e.fm) this.bump(day, 'uniq', 'month');
      }
      if (e.e === 'session_end') {
        if (e.ns) this.bump(day, 'engage', 'sessions');
        this.bump(day, 'engage', 'seconds', e.secs);
        this.bump(day, 'engage', 'views', e.views);
        for (const [k, n] of Object.entries(e.screens)) this.bump(day, 'screen', k, n);
      }
      if (e.e === 'error') {
        this.sql.exec(`INSERT INTO errors (ts, msg, ver, device, country) VALUES (?, ?, ?, ?, ?)`, Date.now(), e.err || '?', e.v || '?', e.d || '?', e.country);
      }
    }
    // keep storage small: 400 days of totals, last 200 errors, live entries for a week
    if (Math.random() < 0.05) {
      const cutoff = new Date(Date.now() - 400 * 864e5).toISOString().slice(0, 10);
      this.sql.exec(`DELETE FROM daily WHERE day < ?`, cutoff);
      this.sql.exec(`DELETE FROM errors WHERE id <= (SELECT MAX(id) - 200 FROM errors)`);
      this.sql.exec(`DELETE FROM live WHERE updated < ?`, Date.now() - 7 * 864e5);
    }
  }

  async liveUpdate(x) {
    this.sql.exec(`INSERT INTO live (id, sum, sport, ended, viewers, peak, updated) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET sum = excluded.sum, sport = excluded.sport, ended = excluded.ended,
        viewers = excluded.viewers, peak = excluded.peak, updated = excluded.updated`,
    x.id, x.sum, x.sport, x.ended ? 1 : 0, x.viewers, x.peak, x.updatedAt);
  }

  async report(days) {
    const from = new Date(Date.now() - (days - 1) * 864e5).toISOString().slice(0, 10);
    const daily = this.sql.exec(`SELECT day, metric, dim, n FROM daily WHERE day >= ? ORDER BY day`, from).toArray();
    const errors = this.sql.exec(`SELECT ts, msg, ver, device, country FROM errors ORDER BY id DESC LIMIT 30`).toArray();
    // live now: not ended and updated in the last 3 hours
    const live = this.sql.exec(`SELECT id, sum, sport, viewers, peak, updated FROM live WHERE ended = 0 AND updated > ? ORDER BY updated DESC`, Date.now() - 3 * 3600e3).toArray();
    return { days, from, daily, errors, live, now: Date.now() };
  }
}

/* One instance ('global'): who has the app open right now. Each open, visible app holds a
   hibernating WebSocket with an attachment { s: screen, d: device, c: country, since }.
   Per-minute active counts are kept for 2 days for the real-time chart. */
export class Presence extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS minutes (minute INTEGER PRIMARY KEY, n INTEGER)`);
  }

  async fetch(req) {
    const url = new URL(req.url);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      s: SCREEN_RE.test(url.searchParams.get('s') || '') ? url.searchParams.get('s') : 'home',
      d: clip(url.searchParams.get('d'), 20), c: clip(req.headers.get('x-country') || 'XX', 2), since: Date.now(),
    });
    this.tally();
    return new Response(null, { status: 101, webSocket: client });
  }

  open(except) { return this.ctx.getWebSockets().filter((w) => w !== except && w.readyState === 1); }

  /* remember the highest count seen in this minute */
  tally(except) {
    const n = this.open(except).length;
    const minute = Math.floor(Date.now() / 60000);
    this.sql.exec(`INSERT INTO minutes (minute, n) VALUES (?, ?) ON CONFLICT (minute) DO UPDATE SET n = MAX(n, excluded.n)`, minute, n);
    if (Math.random() < 0.02) this.sql.exec(`DELETE FROM minutes WHERE minute < ?`, minute - 2 * 1440);
  }

  webSocketMessage(ws, msg) {
    if (msg === 'ping') { ws.send('pong'); return; }
    try {
      const m = JSON.parse(msg);
      if (SCREEN_RE.test(m.s || '')) ws.serializeAttachment({ ...ws.deserializeAttachment(), s: m.s });
    } catch { /* ignore junk */ }
  }

  webSocketClose(ws, code) {
    try { ws.close(code === 1005 ? 1000 : code, 'bye'); } catch { /* closed */ }
    this.tally(ws);
  }

  webSocketError(ws) { this.tally(ws); }

  async snapshot() {
    const people = this.open().map((w) => w.deserializeAttachment() || {});
    const group = (k) => Object.entries(people.reduce((o, p) => { o[p[k] || '?'] = (o[p[k] || '?'] || 0) + 1; return o; }, {})).sort((a, b) => b[1] - a[1]);
    const now = Math.floor(Date.now() / 60000);
    const rows = this.sql.exec(`SELECT minute, n FROM minutes WHERE minute > ? ORDER BY minute`, now - 30).toArray();
    const before = this.sql.exec(`SELECT n FROM minutes WHERE minute <= ? ORDER BY minute DESC LIMIT 1`, now - 30).toArray()[0];
    // fill forward: a minute with no change keeps the previous count
    const byMin = Object.fromEntries(rows.map((r) => [r.minute, r.n]));
    let last = before ? before.n : 0;
    const perMinute = [];
    for (let m = now - 29; m <= now; m++) { if (byMin[m] != null) last = byMin[m]; perMinute.push({ t: m * 60000, n: m === now ? Math.max(last, people.length) : last }); }
    return {
      active: people.length, screens: group('s'), countries: group('c'), devices: group('d'), perMinute,
      longest: people.length ? Math.round((Date.now() - Math.min(...people.map((p) => p.since || Date.now()))) / 60000) : 0,
      now: Date.now(),
    };
  }
}
