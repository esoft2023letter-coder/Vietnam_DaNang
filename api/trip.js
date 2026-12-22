// 함께 쓰는 여행 목록 API. 접속 정보는 Vercel 환경 변수(DATABASE_URL)에서만 읽는다.
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3, idleTimeoutMillis: 5000 });
pool.on('error', () => {});

const ID = /^[A-Za-z0-9_-]{22}$/;
const FIELD = /^(rate|trip\.[a-z]{1,10}|(cat|item|plan|cost)\.[a-z0-9]{1,20})$/;
const MAX_VALUE = 12000, MAX_FIELDS = 2000, MAX_NEW_PER_DAY = 200;

let ready;
const setup = () => (ready ||= pool.query(`
  create table if not exists trips(id text primary key, rev bigint not null default 0,
    created timestamptz not null default now(), updated timestamptz not null default now());
  create table if not exists trip_fields(trip_id text not null references trips(id) on delete cascade,
    k text not null, v text not null, primary key(trip_id, k));`).catch(e => { ready = null; throw e; }));

class Bad extends Error { constructor(code, m) { super(m); this.code = code; } }

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  let db;
  try {
    let b; try { b = req.body; } catch { throw new Bad(400, 'json'); }
    if (!b || typeof b !== 'object' || !ID.test(b.id)) throw new Bad(400, 'id');
    const set = Object.entries(b.set || {}), del = Array.isArray(b.del) ? b.del : [];
    if (set.length + del.length > MAX_FIELDS) throw new Bad(413, 'fields');
    for (const [k, v] of set) if (!FIELD.test(k) || typeof v !== 'string' || v.length > MAX_VALUE) throw new Bad(400, 'field');
    for (const k of del) if (typeof k !== 'string' || !FIELD.test(k)) throw new Bad(400, 'field');

    await setup();
    db = await pool.connect();
    await db.query('begin');
    if (b.create === true) {
      const { rows } = await db.query("select count(*)::int n from trips where created > now() - interval '1 day'");
      if (rows[0].n >= MAX_NEW_PER_DAY) throw new Bad(429, 'limit');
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
