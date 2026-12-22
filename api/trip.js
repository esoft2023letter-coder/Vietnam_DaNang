// 함께 쓰는 여행 목록 API. 접속 정보는 Vercel 환경 변수(DATABASE_URL)에서만 읽는다.
const { Pool } = require('pg');
const crypto = require('crypto');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3, idleTimeoutMillis: 5000 });
pool.on('error', () => {});

const ID = /^[A-Za-z0-9_-]{22}$/;
const FIELD = /^(rate|trip\.[a-z]{1,10}|(cat|item|plan|cost)\.[a-z0-9]{1,20})$/;
const MAX_VALUE = 12000, MAX_FIELDS = 2000;
const MAIN = 'danang-main-0000000000'; // 사이트 주소로 들어온 모두가 함께 쓰는 목록

let ready;
const setup = () => (ready ||= pool.query(`
  create table if not exists trips(id text primary key, rev bigint not null default 0,
    created timestamptz not null default now(), updated timestamptz not null default now());
  create table if not exists trip_fields(trip_id text not null references trips(id) on delete cascade,
    k text not null, v text not null, primary key(trip_id, k));
  create table if not exists settings(k text primary key, v text not null);
  create table if not exists login_fails(ip text not null, at timestamptz not null default now());`).catch(e => { ready = null; throw e; }));

class Bad extends Error { constructor(code, m) { super(m); this.code = code; } }

// 비밀번호는 코드에 두지 않는다. 처음 정한 값을 해시로만 DB에 저장한다.
const okPass = p => typeof p === 'string' && p.length >= 4 && p.length <= 40;
const hash = (p, salt) => crypto.scryptSync(p, salt, 32).toString('hex');
const same = (a, b) => typeof a === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const make = p => { const salt = crypto.randomBytes(16).toString('hex'); return JSON.stringify({ salt, hash: hash(p, salt), token: crypto.randomBytes(32).toString('hex') }); };
async function auth(b, req) {
  const { rows } = await pool.query("select v from settings where k = 'pass'");
  const cur = rows[0] && JSON.parse(rows[0].v);
  if (b.action === 'setup') {
    if (cur) throw new Bad(409, 'login');
    if (!okPass(b.pass)) throw new Bad(400, 'pass');
    const v = make(b.pass), q = await pool.query("insert into settings(k, v) values('pass', $1) on conflict do nothing", [v]);
    if (!q.rowCount) throw new Bad(409, 'login');
    return JSON.parse(v).token;
  }
  if (!cur) throw new Bad(401, 'setup');
  if (b.action === 'login' || b.action === 'change') {
    if (b.action === 'change' && !same(b.token, cur.token)) throw new Bad(401, 'login');
    if (b.action === 'change' && !okPass(b.next)) throw new Bad(400, 'pass');
    // 짧은 비밀번호를 마구 넣어 보는 것을 막는다: 한 곳에서 15분 10번, 전체 하루 100번
    const ip = String(req.headers['x-real-ip'] || 'local').slice(0, 64);
    await pool.query('insert into login_fails(ip) values($1)', [ip]);
    const n = (await pool.query(`select count(*) filter (where ip = $1 and at > now() - interval '15 minutes')::int a, count(*)::int b
      from login_fails where at > now() - interval '1 day'`, [ip])).rows[0];
    if (n.a > 10 || n.b > 100) throw new Bad(429, 'wait');
    if (!okPass(b.pass) || !same(hash(b.pass, cur.salt), cur.hash)) throw new Bad(403, 'wrong');
    await pool.query("delete from login_fails where ip = $1 or at < now() - interval '1 day'", [ip]);
    if (b.action === 'login') return cur.token;
    const v = make(b.next);
    await pool.query("update settings set v = $1 where k = 'pass'", [v]);
    return JSON.parse(v).token;
  }
  if (!same(b.token, cur.token)) throw new Bad(401, 'login');
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  let db;
  try {
    let b; try { b = req.body; } catch { throw new Bad(400, 'json'); }
    if (!b || typeof b !== 'object') throw new Bad(400, 'json');
    if (b.action !== undefined) {
      if (!['setup', 'login', 'change'].includes(b.action)) throw new Bad(400, 'action');
      await setup(); return res.status(200).json({ token: await auth(b, req) || undefined }); }
    if (!ID.test(b.id)) throw new Bad(400, 'id');
    const set = Object.entries(b.set || {}), del = Array.isArray(b.del) ? b.del : [];
    if (set.length + del.length > MAX_FIELDS) throw new Bad(413, 'fields');
    for (const [k, v] of set) if (!FIELD.test(k) || typeof v !== 'string' || v.length > MAX_VALUE) throw new Bad(400, 'field');
    for (const k of del) if (typeof k !== 'string' || !FIELD.test(k)) throw new Bad(400, 'field');

    await setup();
    await auth(b, req);
    db = await pool.connect();
    await db.query('begin');
    if (b.create === true) {
      if (b.id !== MAIN) throw new Bad(403, 'create');
      await db.query('insert into trips(id) values($1) on conflict do nothing', [b.id]);
    }
    let rev;
    if (set.length || del.length) {
      // 행 잠금으로 동시 저장을 순서대로 처리한다
      const u = await db.query('update trips set rev = rev + 1, updated = now() where id = $1 returning rev', [b.id]);
      if (!u.rowCount) throw new Bad(404, 'trip');
      rev = Number(u.rows[0].rev);
      if (del.length) await db.query('delete from trip_fields where trip_id = $1 and k = any($2::text[])', [b.id, del]);
      if (set.length) await db.query(`insert into trip_fields(trip_id, k, v) select $1, * from unnest($2::text[], $3::text[])
        on conflict (trip_id, k) do update set v = excluded.v`, [b.id, set.map(e => e[0]), set.map(e => e[1])]);
      const { rows } = await db.query('select count(*)::int n from trip_fields where trip_id = $1', [b.id]);
      if (rows[0].n > MAX_FIELDS) throw new Bad(413, 'fields');
    } else {
      const q = await db.query('select rev from trips where id = $1 for share', [b.id]);
      if (!q.rowCount) throw new Bad(404, 'trip');
      rev = Number(q.rows[0].rev);
    }
    const out = { rev };
    if (rev !== b.rev) {
      const { rows } = await db.query('select k, v from trip_fields where trip_id = $1', [b.id]);
      out.data = Object.fromEntries(rows.map(r => [r.k, r.v]));
    }
    await db.query('commit');
    res.status(200).json(out);
  } catch (e) {
    if (db) await db.query('rollback').catch(() => {});
    if (e instanceof Bad) return res.status(e.code).json({ error: e.message });
    console.error('trip api', e.code || '', e.message);
    res.status(500).json({ error: 'server' });
  } finally { if (db) db.release(); }
};
