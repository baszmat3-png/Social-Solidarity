// تكافل — خادم Express: واجهة ثابتة + API + تخزين (Postgres أو ملف JSON)
// يدعم: عدة مستخدمين بكلمات مرور مشفّرة، فرض الصلاحيات، دمج التعديلات المتزامنة، رفع الشعار/الغلاف، API عام.
const express = require('express'), crypto = require('crypto'), fs = require('fs'), path = require('path'), zlib = require('zlib');
const { ADMIN_EMAIL = 'admin@takaful.local', ADMIN_PASSWORD = 'ChangeMe123', DATABASE_URL, PORT = 3000 } = process.env;
const MAIN = 'main', TRIAL_OPS = +process.env.TRIAL_OPS || 15;     // المؤسسة الرئيسية (غير محدودة) + عدد عمليات التجربة المجانية
// الباقات (الأسعار بالدينار العراقي) — عدّلها هنا فقط
const PLANS = [
  { id: 'm1', name: 'الأساسية', months: 1, price: 10000, note: 'شهر واحد' },
  { id: 'm3', name: 'ربع سنوية', months: 3, price: 27000, note: '3 أشهر — وفّر 10%' },
  { id: 'm12', name: 'سنوية', months: 12, price: 100000, note: '12 شهراً — وفّر 17%' },
];
const SECRET = process.env.SECRET || crypto.randomBytes(32).toString('hex');
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '6mb' }));
app.use((req, res, next) => { res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' }); next(); });
// ضغط ردود JSON الكبيرة (gzip) — يقلّل حجم الحالة المرسلة للجوال بنحو 80%
const wantsGz = req => /\bgzip\b/.test(req.headers['accept-encoding'] || '');
app.use((req, res, next) => {
  const json = res.json.bind(res);
  res.json = body => {
    const s = JSON.stringify(body);
    if (s === undefined || s.length < 1400 || !wantsGz(req)) return json(body);
    zlib.gzip(s, (e, z) => { if (e || res.headersSent) return e ? json(body) : null; res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' }).send(z); });
    return res;
  };
  next();
});

/* ---------- التخزين (مفتاح/قيمة) ---------- */
let store;
if (DATABASE_URL) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: DATABASE_URL, ssl: process.env.PG_SSL === 'true' ? { rejectUnauthorized: false } : false });
  // ذاكرة مؤقتة داخل الخادم: كل طلب كان يقرأ حالة المؤسسة كاملة من Postgres (حتى للتحقق من الدخول).
  // الكتابة تمر دائماً عبر هذا الخادم فالذاكرة تبقى مطابقة. الصور لا تُخزَّن في الذاكرة.
  // عند تشغيل أكثر من نسخة من الخادم ضع KV_CACHE=off
  const useMem = process.env.KV_CACHE !== 'off', mem = new Map(), ver = new Map();
  const memOk = k => useMem && !/^(img|media):/.test(k);
  const bump = k => ver.set(k, (ver.get(k) || 0) + 1);
  store = {
    init: () => pool.query('create table if not exists kv(k text primary key, v jsonb not null)'),
    get: async k => {
      if (memOk(k) && mem.has(k)) return mem.get(k);
      const v0 = ver.get(k), v = (await pool.query('select v from kv where k=$1', [k])).rows[0]?.v ?? null;
      if (memOk(k) && ver.get(k) === v0) mem.set(k, v);
      return v;
    },
    set: async (k, v) => {
      bump(k); mem.delete(k);
      await pool.query('insert into kv(k,v) values($1,$2) on conflict(k) do update set v=excluded.v', [k, JSON.stringify(v)]);
      bump(k); if (memOk(k)) mem.set(k, v);
    },
  };
} else {
  const f = path.join(__dirname, 'data', 'db.json');
  let cache = null;
  const load = () => { if (!cache) { try { cache = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { cache = {}; } if (cache.S && !cache.state) cache = { state: cache }; } return cache; };
  const flush = () => { const t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(cache)); fs.renameSync(t, f); };
  store = {
    init: async () => fs.mkdirSync(path.dirname(f), { recursive: true }),
    get: async k => load()[k] ?? null,
    set: async (k, v) => { load()[k] = v; flush(); },
  };
}
let lock = Promise.resolve();                       // تسلسل الكتابة لتفادي تضارب الدمج
const serial = fn => (lock = lock.then(fn, fn));

/* ---------- كلمات المرور والرمز ---------- */
const sign = d => crypto.createHmac('sha256', SECRET).update(d).digest('base64url');
const mkToken = (email, tid = MAIN) => { const b = Buffer.from(JSON.stringify({ email, tid, exp: Date.now() + 7 * 864e5 })).toString('base64url'); return b + '.' + sign(b); };
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const scrypt = (p, s) => new Promise((ok, no) => crypto.scrypt(String(p), s, 32, (e, k) => e ? no(e) : ok(k.toString('hex'))));
const lc = s => String(s || '').trim().toLowerCase();
const kS = t => t === MAIN ? 'state' : 'state:' + t, kC = t => t === MAIN ? 'creds' : 'creds:' + t;
async function setPass(email, pw, tid = MAIN) {
  const c = (await store.get(kC(tid))) || {}, s = crypto.randomBytes(16).toString('hex');
  c[lc(email)] = { s, h: await scrypt(pw, s) };
  await store.set(kC(tid), c);
}
async function checkPass(email, pw, tid = MAIN) {
  const c = (await store.get(kC(tid))) || {}, r = c[lc(email)];
  if (r) return safeEq(await scrypt(pw, r.s), r.h);
  return tid === MAIN && lc(email) === lc(ADMIN_EMAIL) && safeEq(pw, ADMIN_PASSWORD);
}
const stateOf = async (tid = MAIN) => (await store.get(kS(tid))) || { S: {} };

/* ---------- المؤسسات المسجّلة (حسابات تجريبية/مشتركة) ---------- */
const tenantsOf = async () => (await store.get('tenants')) || {};
const accountsOf = async () => (await store.get('accounts')) || {};          // بريد ← معرّف المؤسسة
const tidOf = async email => (await accountsOf())[lc(email)] || MAIN;
const isTid = t => t === MAIN || /^t_[a-f0-9]{10}$/.test(String(t));
// حالة الاشتراك: unlimited (الرئيسية) | trial | trial_ended | active | expired
function subInfo(t) {
  if (!t) return { state: 'unlimited' };
  const now = Date.now(), base = { org: t.org, ops: t.ops || 0, limit: t.limit || TRIAL_OPS, until: t.paidUntil || 0, plan: t.plan || '' };
  if (t.paidUntil && t.paidUntil > now) return { ...base, state: 'active' };
  if (t.paidUntil) return { ...base, state: 'expired' };
  return { ...base, state: base.ops >= base.limit ? 'trial_ended' : 'trial' };
}
// يحجز البريد لمؤسسة؛ false عند التعارض مع مؤسسة أخرى
async function claimEmail(email, tid) {
  const e = lc(email), idx = await accountsOf();
  if (idx[e] && idx[e] !== tid) return false;
  if (tid !== MAIN) {
    if (e === lc(ADMIN_EMAIL) || ((await store.get('creds')) || {})[e]) return false;
    if (((await stateOf(MAIN)).S?.users || []).some(x => lc(x.email) === e && !x.deleted)) return false;
    if (!idx[e]) { idx[e] = tid; await store.set('accounts', idx); }
  } else if (idx[e]) return false;
  return true;
}

// يحدد المستخدم وصلاحياته من الحالة المخزّنة
async function resolveUser(email, tid = MAIN) {
  const S = (await stateOf(tid)).S || {};
  const u = (S.users || []).find(x => lc(x.email) === lc(email) && !x.deleted);
  if (u) {
    if (u.status !== 'مفعل') return null;
    const role = (S.roles || []).find(r => r.id === u.role && !r.deleted);
    return { email: u.email, id: u.id, name: u.name, perms: new Set(role ? role.perms : []) };
  }
  const owner = tid === MAIN ? ADMIN_EMAIL : ((await tenantsOf())[tid] || {}).owner;
  if (owner && lc(email) === lc(owner)) return { email, id: null, name: 'مدير النظام', perms: new Set(['*']) };
  return null;
}
const auth = async (req, res, next) => {
  try {
    const t = (req.headers.authorization || '').replace('Bearer ', ''), [b, s] = t.split('.');
    if (b && s && safeEq(s, sign(b))) {
      const p = JSON.parse(Buffer.from(b, 'base64url'));
      if (p.exp > Date.now()) {
        const tid = isTid(p.tid) ? p.tid : MAIN, u = await resolveUser(p.email, tid);
        if (u) { u.has = k => u.perms.has('*') || u.perms.has(k); req.user = u; req.tid = tid; return next(); }
      }
    }
  } catch {}
  res.status(401).json({ error: 'unauthorized' });
};
const need = k => (req, res, next) => req.user.has(k) ? next() : res.status(403).json({ error: 'forbidden' });

const buckets = new Map();
const limiter = (name, max, ms = 9e5) => (req, res, next) => {
  const k = name + ':' + req.ip, now = Date.now(), a = (buckets.get(k) || []).filter(t => now - t < ms);
  if (a.length >= max) return res.status(429).json({ error: 'too_many_attempts' });
  a.push(now); buckets.set(k, a); next();
};
setInterval(() => { const now = Date.now(); for (const [k, a] of buckets) if (!a.some(t => now - t < 9e5)) buckets.delete(k); }, 6e5).unref();

/* ---------- دمج الحالة ---------- */
const COLL = ['funds', 'donors', 'areas', 'families', 'beneficiaries', 'campaigns', 'projects', 'donations', 'expenses', 'transfers', 'users', 'roles', 'cats', 'log', 'nf'];
const OBJ = { R: 'settings.org', P: 'settings.public', NS: null };
const WRITE_KEYS = ['create', 'edit', 'delete'];
function canWrite(u, c) {
  if (c === 'log' || c === 'nf') return true;
  const e = c === 'transfers' ? 'funds' : c;
  return WRITE_KEYS.some(a => u.has(e + '.' + a)) || u.has('system.restore') ||
    (c === 'donations' && u.has('donations.confirm')) || (c === 'expenses' && u.has('expenses.approve'));
}
// عمليات التجربة: كل سجل جديد أو معدَّل (بما فيه الحذف الناعم) في الأقسام التشغيلية
const OPS_COLL = ['funds', 'donors', 'areas', 'families', 'beneficiaries', 'campaigns', 'projects', 'donations', 'expenses', 'transfers'];
function countOps(cur, merged) {
  let n = 0;
  for (const c of OPS_COLL) { const m = new Map((cur[c] || []).map(x => [x.id, x._u || 0])); for (const x of merged[c] || []) if (!m.has(x.id) || (x._u || 0) > m.get(x.id)) n++; }
  return n;
}
const isAll = (S, roleId) => { const r = (S.roles || []).find(x => x.id === roleId); return !!(r && (r.perms || []).includes('*')); };

// ختم الخادم _s: رقم متزايد لكل سجل يتغير — يسمح للعميل بطلب «ما تغيّر منذ آخر مزامنة» فقط
let SEQ = Date.now();
const nextSeq = () => (SEQ = Math.max(SEQ + 1, Date.now()));
function mergeColl(c, cur = [], inc = [], u, S, s = 0) {
  const m = new Map(cur.map(x => [x.id, x]));
  const allowed = canWrite(u, c);
  for (const x of inc) {
    if (!x || typeof x.id !== 'string' || x.id.length > 40) continue;
    const o = m.get(x.id);
    if (c === 'nf') {                                         // الإشعارات: دمج علامات القراءة فقط
      if (!o) m.set(x.id, { ...x, read: x.read || {}, _s: s });
      else if (Object.keys(x.read || {}).some(e => !(o.read || {})[e])) m.set(x.id, { ...o, read: { ...(o.read || {}), ...(x.read || {}) }, _s: s });
      continue;
    }
    if (o && (x._u || 0) <= (o._u || 0)) continue;           // الأحدث يفوز
    if (c === 'log') { if (!o) m.set(x.id, { ...x, _s: s }); continue; }
    let rec = x;
    if (c === 'users') {
      const mine = u.id && x.id === u.id;
      if (!allowed && !mine) continue;
      if (o && !allowed && mine) rec = { ...o, name: x.name, phone: x.phone, _u: x._u };      // المستخدم يعدّل اسمه وهاتفه فقط
      if (!u.has('*') && (isAll(S, rec.role) || (o && isAll(S, o.role)))) continue;          // لا أحد غير المدير الكامل يمنح/يعدّل صلاحية كاملة
      if (u.id && x.id === u.id && o && o.role !== rec.role && !u.has('*')) rec = { ...rec, role: o.role, status: o.status };
    } else if (!allowed) continue;
    if (c === 'roles' && !u.has('*') && ((rec.perms || []).includes('*') || (o && (o.perms || []).includes('*')))) continue;
    m.set(x.id, { ...rec, _s: s });
  }
  let out = [...m.values()].sort((a, b) => (a._c || 0) - (b._c || 0) || (a.id < b.id ? -1 : 1));
  if (c === 'log') out = out.slice(-3000);
  if (c === 'nf') out = out.slice(-400);
  return out;
}
function mergeState(cur, inc, u, s) {
  const out = { ...cur };
  for (const c of COLL) out[c] = mergeColl(c, cur[c], Array.isArray(inc[c]) ? inc[c] : [], u, cur, s);
  for (const [k, perm] of Object.entries(OBJ)) {
    const a = cur[k], b = inc[k];
    if (b && typeof b === 'object' && (!a || (b._u || 0) > (a._u || 0)) && (!perm || u.has(perm))) out[k] = b;
  }
  const ns = { ...(cur.NS || {}) };                                  // تفضيلات الإشعارات: لكل مستخدم مفتاحه
  for (const [e, v] of Object.entries(inc.NS || {})) if (lc(e) === lc(u.email) && (!ns[e] || (v._u || 0) > (ns[e]._u || 0))) ns[e] = v;
  out.NS = ns;
  return out;
}
// يضمن وجود حساب مدير النظام في قائمة المستخدمين
function ensureAdmin(S, owner = ADMIN_EMAIL, ownerName = 'مدير النظام') {
  if (!Array.isArray(S.users)) S.users = [];
  if (!S.users.some(x => lc(x.email) === lc(owner))) {
    let role = (S.roles || []).find(r => (r.perms || []).includes('*'));
    if (!role) { role = { id: 'r_admin', name: 'مدير المؤسسة', perms: ['*'], sys: true, _c: 1, _u: 1 }; (S.roles = S.roles || []).push(role); }
    S.users.push({ id: 'u_admin', name: ownerName, email: owner, phone: '', role: role.id, status: 'مفعل', _c: 1, _u: 1, _s: SEQ });
  }
}
// ما تغيّر منذ since + نسخة الخادم من كل سجل أرسله العميل (لتصحيح التعارض كما كان سابقاً)
function deltaOf(S, since, inc) {
  const o = { R: S.R, P: S.P, NS: S.NS };
  for (const c of COLL) {
    const sent = new Set((Array.isArray(inc[c]) ? inc[c] : []).map(x => x && x.id));
    o[c] = (S[c] || []).filter(x => (x._s || 0) > since || sent.has(x.id));
  }
  return o;
}

/* ---------- API: الدخول ---------- */
app.get('/healthz', (_, res) => res.send('ok'));

app.post('/api/login', limiter('login', 15), async (req, res) => {
  try {
    const { email = '', password = '' } = req.body || {}, tid = await tidOf(email);
    if (!email || !password || !(await checkPass(email, String(password), tid))) return res.status(401).json({ error: 'invalid_credentials' });
    const u = await resolveUser(email, tid);
    if (!u) return res.status(403).json({ error: 'suspended' });
    res.json({ token: mkToken(u.email, tid), email: u.email });
  } catch (e) { console.error(e); res.status(500).json({ error: 'server' }); }
});

app.post('/api/password', auth, limiter('pw', 20), async (req, res) => {
  const { old = '', password = '' } = req.body || {};
  if (String(password).length < 6) return res.status(400).json({ error: 'short_password' });
  if (!(await checkPass(req.user.email, String(old), req.tid))) return res.status(403).json({ error: 'wrong_password' });
  await setPass(req.user.email, String(password), req.tid);
  res.json({ ok: true });
});

// إنشاء/تغيير كلمة مرور مستخدم (لمن يملك صلاحية إدارة المستخدمين)
app.post('/api/users/credentials', auth, async (req, res) => {
  const { email = '', password = '' } = req.body || {};
  if (!(req.user.has('users.create') || req.user.has('users.edit'))) return res.status(403).json({ error: 'forbidden' });
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'bad_email' });
  if (String(password).length < 6) return res.status(400).json({ error: 'short_password' });
  const S = (await stateOf(req.tid)).S || {}, target = (S.users || []).find(x => lc(x.email) === lc(email) && !x.deleted);
  if (target && isAll(S, target.role) && !req.user.has('*')) return res.status(403).json({ error: 'forbidden' });
  if (!(await claimEmail(email, req.tid))) return res.status(409).json({ error: 'email_taken' });
  await setPass(email, String(password), req.tid);
  res.json({ ok: true });
});

/* ---------- API: إنشاء حساب مؤسسة (تجربة مجانية) ---------- */
app.post('/api/register', limiter('reg', 6, 36e5), (req, res) => serial(async () => {
  try {
    const b = req.body || {}, org = String(b.org || '').trim(), name = String(b.name || '').trim(), email = lc(b.email), pw = String(b.password || '');
    if (org.length < 2 || org.length > 80 || name.length < 2 || name.length > 60) return res.status(400).json({ error: 'bad_name' });
    if (!/^\S+@\S+\.\S+$/.test(email) || email.length > 120) return res.status(400).json({ error: 'bad_email' });
    if (pw.length < 6 || pw.length > 100) return res.status(400).json({ error: 'short_password' });
    const tid = 't_' + crypto.randomBytes(5).toString('hex');
    if (!(await claimEmail(email, tid))) return res.status(409).json({ error: 'email_taken' });
    const T = await tenantsOf();
    T[tid] = { id: tid, org, name, owner: email, created: Date.now(), ops: 0, limit: TRIAL_OPS, paidUntil: 0, plan: '', history: [] };
    await store.set('tenants', T);
    await setPass(email, pw, tid);
    res.json({ token: mkToken(email, tid), email });
  } catch (e) { console.error(e); res.status(500).json({ error: 'server' }); }
}));

/* ---------- API: الحالة ---------- */
const subOfReq = async req => req.tid === MAIN ? null : subInfo((await tenantsOf())[req.tid]);
app.get('/api/me', auth, async (req, res) => res.json({ email: req.user.email, perms: [...req.user.perms], tid: req.tid, sub: await subOfReq(req), plans: PLANS }));

app.get('/api/state', auth, async (req, res) => {
  const S0 = (await stateOf(req.tid)).S || {}, S = { ...S0 };       // نسخة سطحية: الحالة المخزّنة في الذاكرة لا تُعدَّل
  if (req.user.has('*')) {
    S.users = [...(S0.users || [])]; S.roles = [...(S0.roles || [])];
    const t = req.tid === MAIN ? null : (await tenantsOf())[req.tid]; ensureAdmin(S, t ? t.owner : ADMIN_EMAIL, t ? t.name : 'مدير النظام');
  }
  res.json({ S });
});

app.put('/api/state', auth, (req, res) => serial(async () => {
  try {
    const inc = req.body && req.body.S;
    if (!inc || typeof inc !== 'object') return res.status(400).json({ error: 'bad_body' });
    const st = await stateOf(req.tid), cur = st.S || {}, T = req.tid === MAIN ? null : await tenantsOf(), t = T && T[req.tid];
    if (T && !t) return res.status(403).json({ error: 'suspended' });
    const first = !Object.keys(cur).length, s = nextSeq();
    const since = Number.isFinite(req.body.since) ? req.body.since : null;   // null = عميل قديم يريد الحالة كاملة
    const merged = first && req.user.has('*') ? { ...inc } : mergeState(cur, inc, req.user, s);
    if (first) for (const c of COLL) merged[c] = (Array.isArray(merged[c]) ? merged[c] : []).filter(x => x && typeof x === 'object').map(x => ({ ...x, _s: s }));
    ensureAdmin(merged, t ? t.owner : ADMIN_EMAIL, t ? t.name : 'مدير النظام');
    if (t && first) merged.P = { ...(merged.P || {}), name: t.org, _u: Date.now() };
    if (t && !first) {                                                // حدّ التجربة / الاشتراك
      const d = countOps(cur, merged), sb = subInfo(t);
      if (d > 0) {
        if (sb.state === 'expired' || sb.state === 'trial_ended' || (sb.state === 'trial' && t.ops + d > t.limit))
          return res.status(402).json({ error: sb.state === 'expired' ? 'subscription_expired' : 'trial_ended', sub: sb.state === 'trial' ? { ...sb, state: 'trial_ended' } : sb, plans: PLANS });
        if (sb.state === 'trial') { t.ops += d; await store.set('tenants', T); }
      }
    }
    const dirty = first || COLL.some(c => (merged[c] || []).some(x => x._s === s)) || ['R', 'P'].some(k => merged[k] !== cur[k]) ||
      JSON.stringify(merged.NS || {}) !== JSON.stringify(cur.NS || {});
    if (dirty) await store.set(kS(req.tid), { S: merged });             // لا كتابة في القاعدة إن لم يتغير شيء (المزامنة الدورية كل 25 ثانية)
    res.json({ S: since === null ? merged : deltaOf(merged, since, inc), sub: t ? subInfo(t) : null });
  } catch (e) { console.error(e); res.status(500).json({ error: 'server' }); }
}));

/* ---------- API: الصور (شعار/غلاف) ---------- */
const IMG = { logo: 2 * 1024 * 1024, cover: 4 * 1024 * 1024 };
const imgKey = (tid, name) => tid === MAIN ? 'img:' + name : `img:${tid}:${name}`;
app.post('/api/upload/:name', auth, need('settings.public'), async (req, res) => {
  const name = req.params.name, d = String(req.body?.data || '');
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(d);
  if (!IMG[name] || !m) return res.status(400).json({ error: 'bad_image' });
  if (Buffer.from(m[2], 'base64').length > IMG[name]) return res.status(413).json({ error: 'too_large' });
  await store.set(imgKey(req.tid, name), { type: m[1], b64: m[2], v: Date.now() });
  res.json({ url: `/api/img/${name}?${req.tid === MAIN ? '' : 't=' + req.tid + '&'}v=${Date.now()}` });
});
app.delete('/api/upload/:name', auth, need('settings.public'), async (req, res) => {
  if (IMG[req.params.name]) await store.set(imgKey(req.tid, req.params.name), null);
  res.json({ ok: true });
});
app.get('/api/img/:name', async (req, res) => {
  const tid = isTid(req.query.t) ? req.query.t : MAIN, r = IMG[req.params.name] && await store.get(imgKey(tid, req.params.name));
  if (!r) return res.status(404).end();
  // الرابط المحفوظ يحمل ?v= ويتغير عند كل رفع جديد، فيمكن تخزينه طويلاً في المتصفح
  res.set({ 'Content-Type': r.type, 'Cache-Control': req.query.v ? 'public, max-age=31536000, immutable' : 'public, max-age=300' }).send(Buffer.from(r.b64, 'base64'));
});

/* ---------- API: صور الحملات والمشاريع (مرفوعة من الاستوديو) ---------- */
app.post('/api/media', auth, async (req, res) => {
  try {
    if (!['campaigns.create', 'campaigns.edit', 'projects.create', 'projects.edit', 'settings.public'].some(k => req.user.has(k))) return res.status(403).json({ error: 'forbidden' });
    const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String((req.body && req.body.data) || ''));
    if (!m) return res.status(400).json({ error: 'bad_image' });
    if (Buffer.from(m[2], 'base64').length > 3 * 1024 * 1024) return res.status(413).json({ error: 'too_large' });
    const id = crypto.randomBytes(8).toString('hex');
    await store.set('media:' + id, { type: m[1], b64: m[2], v: Date.now() });
    res.json({ url: `/api/media/${id}` });
  } catch (e) { console.error(e); res.status(500).json({ error: 'server' }); }
});
app.get('/api/media/:id', async (req, res) => {
  const r = /^[a-f0-9]{16}$/.test(req.params.id) && await store.get('media:' + req.params.id);
  if (!r) return res.status(404).end();
  res.set({ 'Content-Type': r.type, 'Cache-Control': 'public, max-age=31536000, immutable' }).send(Buffer.from(r.b64, 'base64'));   // المعرّف لا يتغير محتواه أبداً
});

/* ---------- API: إدارة الاشتراكات (مدير المنصة فقط) ---------- */
const platformAdmin = (req, res, next) => req.tid === MAIN && req.user.has('*') ? next() : res.status(403).json({ error: 'forbidden' });
app.get('/api/admin/tenants', auth, platformAdmin, async (_, res) => {
  const T = await tenantsOf();
  res.json({ plans: PLANS, tenants: Object.values(T).sort((a, b) => b.created - a.created).map(t => ({ id: t.id, org: t.org, name: t.name, owner: t.owner, created: t.created, history: t.history || [], ...subInfo(t) })) });
});
app.post('/api/admin/subscribe', auth, platformAdmin, (req, res) => serial(async () => {
  try {
    const { tid, planId, extraOps } = req.body || {}, T = await tenantsOf(), t = T[tid];
    if (!t) return res.status(404).json({ error: 'not_found' });
    if (planId) {
      const p = PLANS.find(x => x.id === planId); if (!p) return res.status(400).json({ error: 'bad_plan' });
      const from = Math.max(Date.now(), t.paidUntil || 0), d = new Date(from); d.setMonth(d.getMonth() + p.months);
      t.paidUntil = d.getTime(); t.plan = p.name; (t.history = t.history || []).push({ ts: Date.now(), plan: p.name, price: p.price, by: req.user.email });
    }
    if (+extraOps > 0) t.limit = (t.limit || TRIAL_OPS) + Math.min(+extraOps, 1000);
    await store.set('tenants', T);
    res.json({ ok: true, ...subInfo(t) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'server' }); }
}));

/* ---------- API: عام (للزوار) ---------- */
const num = v => +v || 0;
const confirmed = d => !d.deleted && d.status !== 'بانتظار التأكيد';
const approved = e => !e.deleted && e.status !== 'بانتظار الموافقة';
const normPhone = s => String(s || '').replace(/[٠-٩]/g, c => '٠١٢٣٤٥٦٧٨٩'.indexOf(c)).replace(/\D/g, '').replace(/^00/, '').replace(/^964/, '').replace(/^0+/, '');
const safeUrl = u => /^(https?:\/\/|\/api\/media\/[a-f0-9]{16}$)/i.test(u) ? u : '';

// أرقام الوصولات تُحسب مرة واحدة لكل نسخة من الحالة (كانت تُرتَّب كل التبرعات لكل تبرع ← بطء شديد مع آلاف التبرعات)
const rcCache = new WeakMap();
function rcMap(all) {
  let m = rcCache.get(all); if (m) return m;
  m = new Map(); const byY = new Map();
  for (const d of all) { const y = String(d.date || '').slice(0, 4); if (!byY.has(y)) byY.set(y, []); byY.get(y).push(d); }
  for (const [y, L] of byY) { L.sort((a, b) => (a._c || 0) - (b._c || 0) || (a.id < b.id ? -1 : 1)); L.forEach((d, i) => m.set(d.id, `DON-${y}-${String(i + 1).padStart(4, '0')}`)); }
  rcCache.set(all, m); return m;
}
// الصفحة العامة: تُحسب مرة لكل نسخة من الحالة (تتجدد تلقائياً عند أي حفظ)
let pubMemo = { S: null, body: null };
app.get('/api/public', async (_, res) => {
  const S = (await stateOf()).S || {};
  if (pubMemo.S !== S) pubMemo = { S, body: buildPublic(S) };
  res.json(pubMemo.body);
});
function buildPublic(S) {
  const P = S.P || {}, sec = P.sections || {};
  const live = a => (S[a] || []).filter(x => !x.deleted);
  const dons = live('donations').filter(confirmed), exps = live('expenses').filter(approved);
  const byCamp = new Map(); for (const d of dons) byCamp.set(d.campaign, (byCamp.get(d.campaign) || 0) + num(d.amount));
  const raised = id => byCamp.get(id) || 0;
  const on = k => sec[k] !== false;
  const camp = c => {
    const r = raised(c.id), st = c.status === 'نشطة' && num(c.goal) > 0 && r >= num(c.goal) ? 'مكتملة' : c.status;
    return { id: c.id, name: c.name, desc: c.desc || '', images: (c.images || []).map(safeUrl).filter(Boolean), videos: (c.videos || []).map(safeUrl).filter(Boolean), goal: num(c.goal), raised: r, status: st, start: c.start || '', end: c.end || '', type: c.type || '' };
  };
  const spent = pid => exps.filter(e => e.project === pid).reduce((t, e) => t + num(e.amount), 0);
  const proj = p => ({ id: p.id, name: p.name, desc: p.desc || '', images: (p.images || []).map(safeUrl).filter(Boolean), videos: (p.videos || []).map(safeUrl).filter(Boolean), budget: num(p.budget), status: p.status, pct: num(p.pct), type: p.type || '', start: p.start || '', end: p.end || '' });
  const campaigns = live('campaigns').filter(c => c.pub !== false).map(camp), projects = live('projects').filter(p => p.pub !== false).map(proj);
  const det = P.statsDetail || {};
  const stats = { campaigns: campaigns.length, projects: projects.length };
  if (det.donors !== false) stats.donors = live('donors').filter(x => x.status === 'مفعل').length;
  if (det.beneficiaries !== false) stats.beneficiaries = live('beneficiaries').filter(x => x.status === 'نشط').length;
  const fin = P.fin ? { donations: dons.reduce((t, d) => t + num(d.amount), 0), expenses: exps.reduce((t, e) => t + num(e.amount), 0) } : null;
  if (fin) fin.balance = fin.donations - fin.expenses;
  return {
    empty: !Object.keys(S).length,
    org:{ name: P.name || 'المؤسسة', about: P.about || '', logo: P.logo || '', cover: P.cover || '', phone: P.phone || '', email: P.email || '', site: safeUrl(P.site), address: P.address || '', city: P.city || '', province: P.province || '', social: Object.fromEntries(Object.entries(P.social || {}).map(([k, v]) => [k, safeUrl(v)])), slider: (P.slider || []).map(safeUrl).filter(Boolean), videos: (P.videos || []).map(safeUrl).filter(Boolean), sections: Object.fromEntries(['about', 'stats', 'camps', 'proj', 'gal', 'vid', 'cont', 'soc'].map(k => [k, on(k)])) },
    campaigns, projects, stats, fin,
  };
}

// التحقق من التبرعات برقم الهاتف أو برقم الوصل
app.post('/api/verify', limiter('verify', 30), async (req, res) => {
  const S = (await stateOf()).S || {}, q = String(req.body?.q ?? req.body?.phone ?? '').trim();
  if (!q) return res.json({ found: false });
  const all = S.donations || [], live = all.filter(confirmed), rc = rcMap(all);
  const camp = id => (S.campaigns || []).find(c => c.id === id), fund = id => (S.funds || []).find(f => f.id === id);
  const row = d => ({ no: rc.get(d.id), amount: num(d.amount), campaign: camp(d.campaign)?.name || '', fund: fund(d.fund)?.name || '', date: d.date, method: d.method });
  const m = /^don-(\d{4})-(\d+)$/i.exec(q);
  if (m) {
    const d = live.find(x => rc.get(x.id).toLowerCase() === q.toLowerCase());
    return res.json(d ? { found: true, by: 'receipt', donations: [row(d)] } : { found: false });
  }
  const p = normPhone(q);
  const donor = p.length >= 7 && (S.donors || []).find(x => !x.deleted && normPhone(x.phone) === p);
  if (!donor) return res.json({ found: false });
  const name = String(donor.name || '').split(' ')[0];
  res.json({ found: true, by: 'phone', name, donations: live.filter(x => x.donor === donor.id).sort((a, b) => String(b.date).localeCompare(String(a.date))).map(row) });
});

/* ---------- الواجهة ---------- */
app.use('/api', (_, res) => res.status(404).json({ error: 'not_found' }));
// ملفات نصية مضغوطة gzip مرة واحدة وتُحفظ في الذاكرة؛ يبقى التحقق من التحديث عند كل تحميل (no-cache + ETag)
const PUB_DIR = path.join(__dirname, 'public'), gzMemo = new Map();
const GZ_TYPES = { '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
function sendGz(file, req, res, next) {
  let st; try { st = fs.statSync(file); } catch { return next(); }
  if (!st.isFile()) return next();
  const key = file + ':' + st.mtimeMs + ':' + st.size;
  let e = gzMemo.get(file);
  if (!e || e.key !== key) { e = { key, etag: `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`, z: zlib.gzipSync(fs.readFileSync(file), { level: 9 }) }; gzMemo.set(file, e); }
  res.set({ 'Content-Type': GZ_TYPES[path.extname(file)], 'Cache-Control': 'no-cache', ETag: e.etag, Vary: 'Accept-Encoding' });
  if (req.headers['if-none-match'] === e.etag) return res.status(304).end();
  res.set('Content-Encoding', 'gzip').send(e.z);
}
app.get('*', (req, res, next) => {
  if (!wantsGz(req)) return next();
  let p; try { p = decodeURIComponent(req.path); } catch { return next(); }
  if (p === '/') p = '/index.html';
  if (!GZ_TYPES[path.extname(p)]) return next();
  const file = path.join(PUB_DIR, p);
  if (!file.startsWith(PUB_DIR + path.sep)) return next();
  sendGz(file, req, res, next);
});
app.use(express.static(PUB_DIR, { maxAge: 0, etag: true }));
app.use((req, res, next) => wantsGz(req) && req.method === 'GET' ? sendGz(path.join(PUB_DIR, 'index.html'), req, res, next) : res.sendFile(path.join(PUB_DIR, 'index.html')));

/* ---------- منع الخمول: الخادم ينبّه نفسه كل 10 دقائق عبر رابطه العام ---------- */
function keepAlive() {
  const url = process.env.KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL;
  if (!url || process.env.KEEPALIVE === 'off') return;
  const ping = () => fetch(url.replace(/\/$/, '') + '/healthz', { signal: AbortSignal.timeout(20000) }).catch(e => console.log('keep-alive:', e.message));
  setInterval(ping, 10 * 60 * 1000).unref();
  console.log('keep-alive مفعّل: ' + url);
}
store.init().then(() => app.listen(PORT, () => { console.log('تكافل يعمل على المنفذ ' + PORT); keepAlive(); }))
  .catch(e => { console.error('فشل الاتصال بقاعدة البيانات', e); process.exit(1); });
