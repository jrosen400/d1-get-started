// Rosen Home: shared data for Joel and Megan (Cloudflare D1) + private calendar feeds.
// The whole site sits behind Cloudflare Access, so every request here already carries the signed-in email.
const PEOPLE = { 'jrosen400@gmail.com': 'Joel', 'megan.a.engel@gmail.com': 'Megan' };
const COLLS = new Set(['todo', 'groc', 'usual', 'exp', 'inc', 'cat', 'fun', 'set', 'bill']);
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS items (coll TEXT NOT NULL, id TEXT NOT NULL, data TEXT, u INTEGER NOT NULL, s INTEGER NOT NULL, del INTEGER NOT NULL DEFAULT 0, by TEXT, PRIMARY KEY (coll, id))',
  'CREATE INDEX IF NOT EXISTS items_s ON items (s)'
];
let ready = false;

const json = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

function jwtEmail(t) {
  try { const p = t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'); return (JSON.parse(atob(p + '==='.slice((p.length + 3) % 4))).email || ''); } catch (e) { return ''; }
}
function who(req) {
  let e = req.headers.get('cf-access-authenticated-user-email') || '';
  if (!e) { const j = req.headers.get('cf-access-jwt-assertion') || ((req.headers.get('cookie') || '').match(/CF_Authorization=([^;]+)/) || [])[1] || ''; if (j) e = jwtEmail(j); }
  e = e.toLowerCase().trim();
  return { email: e, name: PEOPLE[e] || (e ? e.split('@')[0] : '') };
}

async function setup(db) {
  if (ready) return;
  for (const q of SCHEMA) await db.prepare(q).run();
  ready = true;
}

async function sync(req, env, me) {
  const db = env.DB;
  if (!db) return json({ error: 'no_db', msg: 'The database is not connected yet. In Cloudflare: Pages project > Settings > Bindings > add D1 database named DB, then deploy again.' }, 503);
  await setup(db);
  const url = new URL(req.url);
  if (req.method === 'POST') {
    let body; try { body = await req.json(); } catch (e) { return json({ error: 'bad_json' }, 400); }
    const rows = Array.isArray(body.rows) ? body.rows.slice(0, 500) : [];
    let s = Date.now();
    const last = await db.prepare('SELECT MAX(s) AS m FROM items').first();
    if (last && last.m >= s) s = last.m + 1;
    const stmts = [];
    for (const r of rows) {
      if (!r || !COLLS.has(r.coll) || typeof r.id !== 'string' || !r.id || r.id.length > 120) continue;
      const data = r.del ? null : JSON.stringify(r.data == null ? null : r.data);
      if (data && data.length > 200000) continue;
      const u = Math.floor(+r.u || Date.now());
      stmts.push(db.prepare(
        'INSERT INTO items (coll,id,data,u,s,del,by) VALUES (?1,?2,?3,?4,?5,?6,?7) ' +
        'ON CONFLICT(coll,id) DO UPDATE SET data=excluded.data,u=excluded.u,s=excluded.s,del=excluded.del,by=excluded.by WHERE excluded.u>=items.u'
      ).bind(r.coll, r.id, data, u, s++, r.del ? 1 : 0, me.name));
    }
    if (stmts.length) await db.batch(stmts);
  }
  const since = Math.max(0, +(url.searchParams.get('since') || 0) || 0);
  const res = await db.prepare('SELECT coll,id,data,u,s,del,by FROM items WHERE s>?1 ORDER BY s LIMIT 2000').bind(since).all();
  const rows = (res.results || []).map(r => ({ coll: r.coll, id: r.id, data: r.data ? JSON.parse(r.data) : null, u: r.u, s: r.s, del: !!r.del, by: r.by || '' }));
  return json({ rows, me: me.name, more: rows.length === 2000 });
}

// Only the bills feed is filtered: Megan sees the payments, not the rest of Joel's calendar.
function onlyBills(ics) {
  const out = [], lines = ics.replace(/\r\n[ \t]/g, '').split(/\r?\n/);
  let buf = null, keep = false;
  for (const l of lines) {
    if (l === 'BEGIN:VEVENT') { buf = [l]; keep = false; continue; }
    if (buf) {
      buf.push(l);
      if (/^DESCRIPTION[;:]/.test(l) && /^\s*\$\s*[\d,]/.test(l.replace(/^DESCRIPTION[^:]*:/, '').replace(/<[^>]*>/g, ''))) keep = true;
      if (l === 'END:VEVENT') { if (keep) out.push(...buf); buf = null; }
      continue;
    }
    if (l !== 'END:VCALENDAR') out.push(l);
  }
  out.push('END:VCALENDAR');
  return out.join('\r\n');
}

async function ical(req, env) {
  const which = new URL(req.url).searchParams.get('which');
  if (!['family', 'bills'].includes(which)) return json({ error: 'which' }, 400);
  if (!env.DB) return json({ error: 'no_db' }, 503);
  await setup(env.DB);
  const row = await env.DB.prepare("SELECT data FROM items WHERE coll='set' AND id=?1 AND del=0").bind('ical_' + which).first();
  const link = row && row.data ? JSON.parse(row.data) : '';
  if (!link) return json({ error: 'no_link' }, 404);
  let u; try { u = new URL(String(link).trim().replace(/^webcal:/i, 'https:')); } catch (e) { return json({ error: 'bad_link' }, 400); }
  if (u.protocol !== 'https:' || u.hostname !== 'calendar.google.com') return json({ error: 'bad_link', msg: 'Use the Google Calendar "Secret address in iCal format".' }, 400);
  const r = await fetch(u.toString(), { cf: { cacheTtl: 120, cacheEverything: true } });
  if (!r.ok) return json({ error: 'fetch', status: r.status }, 502);
  let t = await r.text();
  if (!/BEGIN:VCALENDAR/.test(t)) return json({ error: 'not_ical' }, 502);
  if (which === 'bills') t = onlyBills(t);
  return new Response(t, { headers: { 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'no-store' } });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) {
      const me = who(req);
      // Safety net: on the live address the lock must be on. No signed-in email = refuse.
      if (!me.email && !/^(localhost|127\.0\.0\.1)$/.test(url.hostname)) return json({ error: 'locked', msg: 'Sign-in missing. Check Cloudflare Access for this site.' }, 401);
      if (me.email && !PEOPLE[me.email]) return json({ error: 'not_family' }, 403);
      if (!me.email) { me.email = 'local@test'; me.name = url.searchParams.get('as') || 'Joel'; }
      try {
        if (url.pathname === '/api/me') return json({ name: me.name, email: me.email });
        if (url.pathname === '/api/sync') return await sync(req, env, me);
        if (url.pathname === '/api/ical') return await ical(req, env);
      } catch (e) { return json({ error: 'server', msg: String(e && e.message || e) }, 500); }
      return json({ error: 'not_found' }, 404);
    }
    const res = await env.ASSETS.fetch(req);
    if (/^\/(|index\.html|sw\.js|manifest\.webmanifest)$/.test(url.pathname)) {
      const h = new Headers(res.headers); h.set('cache-control', 'no-cache');
      return new Response(res.body, { status: res.status, headers: h });
    }
    return res;
  }
};
