// Deep Web Site EG - server (no dependencies). Needs Node 22.13+ (built-in SQLite).
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), zlib = require('zlib');
const { DatabaseSync } = require('node:sqlite');
const PROD = process.env.NODE_ENV === 'production';
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
if (PROD && !process.env.ADMIN_PASSWORD) { console.error('ADMIN_PASSWORD is required in production'); process.exit(1); }
const SECRET = process.env.SECRET || crypto.randomBytes(32).toString('hex');
const PUBLIC = path.join(__dirname, 'public');
const DATA_DIR = process.env.DATA_DIR || __dirname;
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'data.db'));
db.exec(`
CREATE TABLE IF NOT EXISTS orders(
  id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, name TEXT NOT NULL,
  phone TEXT NOT NULL, email TEXT, details TEXT, status TEXT NOT NULL DEFAULT 'new',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
const q = {
  add: db.prepare('INSERT INTO orders(type,name,phone,email,details) VALUES(?,?,?,?,?)'),
  list: db.prepare('SELECT * FROM orders ORDER BY id DESC'),
  setStatus: db.prepare('UPDATE orders SET status=? WHERE id=?'),
  del: db.prepare('DELETE FROM orders WHERE id=?'),
  get: db.prepare('SELECT value FROM settings WHERE key=?'),
  put: db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'),
};
// default contact numbers (only if never set from the admin panel)
if (!q.get.get('whatsapp')) q.put.run('whatsapp', '201010560289');
if (!q.get.get('phone')) q.put.run('phone', '01010560289');
const getSet = k => (q.get.get(k) || {}).value || '';
const SKEYS = ['whatsapp', 'phone', 'email', 'instagram', 'facebook', 'tiktok'];
const cleanSetting = (k, v) => {
  v = String(v || '').trim().slice(0, 200);
  if (k === 'whatsapp') return v.replace(/\D/g, '').slice(0, 15);
  if (k === 'phone') return v.replace(/[^\d+]/g, '').slice(0, 20);
  if (k === 'email') return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : '';
  return /^https:\/\//.test(v) ? v : '';
};
const readSettings = () => Object.fromEntries(SKEYS.map(k => [k, getSet(k)]));

const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
const makeToken = () => { const e = String(Date.now() + 864e5); return e + '.' + sign(e); };
const isAdmin = req => {
  const m = /(?:^|;\s*)dws=([^;]+)/.exec(req.headers.cookie || ''); if (!m) return false;
  const [e, s] = m[1].split('.'); if (!e || !s || sign(e) !== s) return false;
  return Number(e) > Date.now();
};
const COOKIE = (v, age) => `dws=${v}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${PROD ? '; Secure' : ''}`;
const SEC = {
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
};
const send = (res, code, body, type = 'application/json', extra = {}) => {
  res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', ...SEC, ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};
const readJson = req => new Promise((ok, no) => {
  let d = ''; req.on('data', c => { d += c; if (d.length > 1e5) { no(new Error('big')); req.destroy(); } });
  req.on('end', () => { try { ok(JSON.parse(d || '{}')); } catch { no(new Error('json')); } });
});

// rate limit: 10 requests / 10 min / IP, separate buckets for orders and login
const buckets = { orders: new Map(), login: new Map() };
const limited = (k, ip) => { const n = Date.now(), m = buckets[k], a = (m.get(ip) || []).filter(t => n - t < 6e5); a.push(n); m.set(ip, a); return a.length > 10; };
setInterval(() => { const n = Date.now(); for (const m of Object.values(buckets)) for (const [ip, a] of m) if (!a.some(t => n - t < 6e5)) m.delete(ip); }, 6e5).unref();
const clientIp = req => (process.env.TRUST_PROXY && (req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress;

// optional Telegram notification for new orders (TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID)
const notify = o => {
  const t = process.env.TELEGRAM_BOT_TOKEN, c = process.env.TELEGRAM_CHAT_ID; if (!t || !c) return;
  fetch(`https://api.telegram.org/bot${t}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: c, text: `طلب جديد #${o.id}\nالنوع: ${o.type}\nالاسم: ${o.name}\nالموبايل: ${o.phone}\n${o.details}`.slice(0, 3500) }),
  }).catch(() => {});
};

const TYPES = ['website', 'menu', 'store'], STATUSES = ['new', 'in_progress', 'done', 'cancelled'];
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain', '.webp': 'image/webp', '.json': 'application/json' };

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x'), p = url.pathname, ip = clientIp(req);
    if (p === '/healthz') return send(res, 200, { ok: true });
    if (p === '/sitemap.xml') {
      const base = (PROD ? 'https://' : 'http://') + (req.headers.host || 'localhost');
      return send(res, 200, `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
        ['/', '/demo-menu.html', '/demo-store.html'].map(u => `<url><loc>${base}${u}</loc></url>`).join('') + '</urlset>', 'application/xml');
    }
    if (p === '/custom.css') return send(res, 200, getSet('css'), 'text/css', { 'Cache-Control': 'no-cache' });
    if (p === '/api/settings' && req.method === 'GET') return send(res, 200, readSettings(), 'application/json', { 'Cache-Control': 'no-cache' });

    if (p === '/api/orders' && req.method === 'POST') {
      if (limited('orders', ip)) return send(res, 429, { error: 'too_many' });
      const b = await readJson(req), s = (v, n) => String(v || '').trim().slice(0, n);
      if (b.hp) return send(res, 201, { ok: true }); // honeypot: bots fill hidden field
      if (!TYPES.includes(b.type) || !s(b.name, 80) || !s(b.phone, 30)) return send(res, 400, { error: 'invalid' });
      const o = { type: b.type, name: s(b.name, 80), phone: s(b.phone, 30), email: s(b.email, 120), details: s(b.details, 3000) };
      const r = q.add.run(o.type, o.name, o.phone, o.email, o.details);
      notify({ id: Number(r.lastInsertRowid), ...o });
      return send(res, 201, { ok: true, id: Number(r.lastInsertRowid) });
    }
    if (p === '/api/admin/login' && req.method === 'POST') {
      if (limited('login', ip)) return send(res, 429, { error: 'too_many' });
      const b = await readJson(req);
      const a = Buffer.from(sign(String(b.password || ''))), c = Buffer.from(sign(ADMIN_PASSWORD));
      if (!crypto.timingSafeEqual(a, c)) return send(res, 401, { error: 'bad_password' });
      return send(res, 200, { ok: true }, 'application/json', { 'Set-Cookie': COOKIE(makeToken(), 86400) });
    }
    if (p === '/api/admin/logout' && req.method === 'POST') return send(res, 200, { ok: true }, 'application/json', { 'Set-Cookie': COOKIE('', 0) });
    if (p.startsWith('/api/admin/')) {
      if (!isAdmin(req)) return send(res, 401, { error: 'unauthorized' });
      if (p === '/api/admin/orders' && req.method === 'GET') return send(res, 200, q.list.all());
      if (p === '/api/admin/css') {
        if (req.method === 'GET') return send(res, 200, { css: getSet('css') });
        if (req.method === 'PUT') { const b = await readJson(req); q.put.run('css', String(b.css || '').slice(0, 2e5)); return send(res, 200, { ok: true }); }
      }
      if (p === '/api/admin/settings') {
        if (req.method === 'GET') return send(res, 200, readSettings());
        if (req.method === 'PUT') { const b = await readJson(req); SKEYS.forEach(k => q.put.run(k, cleanSetting(k, b[k]))); return send(res, 200, readSettings()); }
      }
      const m = /^\/api\/admin\/orders\/(\d+)$/.exec(p);
      if (m && req.method === 'PATCH') {
        const b = await readJson(req); if (!STATUSES.includes(b.status)) return send(res, 400, { error: 'invalid' });
        q.setStatus.run(b.status, Number(m[1])); return send(res, 200, { ok: true });
      }
      if (m && req.method === 'DELETE') { q.del.run(Number(m[1])); return send(res, 200, { ok: true }); }
      return send(res, 404, { error: 'not_found' });
    }
    // static files
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method' });
    const f = p === '/' ? '/index.html' : p === '/admin' ? '/admin.html' : decodeURIComponent(p);
    const full = path.normalize(path.join(PUBLIC, f));
    if (!full.startsWith(PUBLIC + path.sep) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      const nf = path.join(PUBLIC, '404.html');
      return fs.existsSync(nf) ? send(res, 404, fs.readFileSync(nf), 'text/html') : send(res, 404, 'Not found', 'text/plain');
    }
    const ext = path.extname(full);
    let body = req.method === 'HEAD' ? '' : fs.readFileSync(full);
    const hdr = { 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400', Vary: 'Accept-Encoding' };
    if (body.length > 1024 && ['.html', '.css', '.js', '.svg', '.txt'].includes(ext) && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      body = zlib.gzipSync(body); hdr['Content-Encoding'] = 'gzip';
    }
    send(res, 200, body, MIME[ext] || 'application/octet-stream', hdr);
  } catch (e) { send(res, 400, { error: 'bad_request' }); }
}).listen(PORT, () => {
  console.log(`Deep Web Site EG running on http://localhost:${PORT}  |  admin: /admin`);
  if (!process.env.ADMIN_PASSWORD) console.log('WARNING: using default admin password "admin123". Set ADMIN_PASSWORD!');
});
