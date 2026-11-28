const express = require('express');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const path = require('path');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');

const PORT = process.env.PORT || 3000;
const db = new Database(process.env.DB_PATH || path.join(__dirname, 'data.db'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT UNIQUE, salt TEXT, hash TEXT, mcp_token TEXT UNIQUE);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER);
CREATE TABLE IF NOT EXISTS projects(id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, client_name TEXT, slug TEXT UNIQUE, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS updates(id INTEGER PRIMARY KEY, project_id INTEGER, title TEXT, body TEXT, status TEXT DEFAULT 'draft', created_at TEXT DEFAULT CURRENT_TIMESTAMP, published_at TEXT);
CREATE TABLE IF NOT EXISTS comments(id INTEGER PRIMARY KEY, update_id INTEGER, author TEXT, body TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
`);

const rnd = (n = 24) => crypto.randomBytes(n).toString('hex');
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString('hex');
const slugify = s => (s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project') + '-' + rnd(2);
const clean = (s, max) => String(s || '').trim().slice(0, max);

// ---------- shared data helpers (used by both web API and MCP) ----------
function findProject(userId, ref) {
  const r = clean(ref, 200).toLowerCase();
  return db.prepare('SELECT * FROM projects WHERE user_id=? AND (lower(slug)=? OR lower(name)=?)').get(userId, r, r)
    || db.prepare('SELECT * FROM projects WHERE user_id=? AND lower(name) LIKE ?').get(userId, `%${r}%`);
}
function createProject(userId, name, clientName) {
  const slug = slugify(name);
  const id = db.prepare('INSERT INTO projects(user_id,name,client_name,slug) VALUES(?,?,?,?)').run(userId, clean(name, 120), clean(clientName, 120), slug).lastInsertRowid;
  return db.prepare('SELECT * FROM projects WHERE id=?').get(id);
}
function addUpdate(projectId, title, body, publish) {
  const id = db.prepare(`INSERT INTO updates(project_id,title,body,status,published_at) VALUES(?,?,?,?,${publish ? 'CURRENT_TIMESTAMP' : 'NULL'})`)
    .run(projectId, clean(title, 200), clean(body, 8000), publish ? 'published' : 'draft').lastInsertRowid;
  return db.prepare('SELECT * FROM updates WHERE id=?').get(id);
}
function updatesWithComments(projectId, onlyPublished) {
  const ups = db.prepare(`SELECT * FROM updates WHERE project_id=? ${onlyPublished ? "AND status='published'" : ''} ORDER BY id DESC`).all(projectId);
  const cs = db.prepare('SELECT * FROM comments WHERE update_id=? ORDER BY id');
  return ups.map(u => ({ ...u, comments: cs.all(u.id) }));
}
const baseUrl = req => process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`;

// ---------- app ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));

// MCP (before auth middleware): URL contains the user's private token
app.all('/mcp/:token', async (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE mcp_token=?').get(req.params.token);
  if (!user) return res.status(401).json({ error: 'Invalid MCP token' });
  const server = new McpServer({ name: 'client-updates', version: '1.0.0' });
  const link = p => `${baseUrl(req)}/p/${p.slug}`;
  const text = obj => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });

  server.tool('list_projects', 'List the freelancer\'s client projects with their public links.', {}, async () =>
    text(db.prepare('SELECT * FROM projects WHERE user_id=? ORDER BY id DESC').all(user.id)
      .map(p => ({ name: p.name, client: p.client_name, public_link: link(p) }))));

  server.tool('create_project', 'Create a new client project (one public page per project).',
    { name: z.string().describe('Project name, e.g. "Raj bakery website"'), client_name: z.string().optional() },
    async ({ name, client_name }) => { const p = createProject(user.id, name, client_name); return text({ created: p.name, public_link: link(p) }); });

  server.tool('add_update',
    'Add a progress update to a project. Write it clearly for the client: what is done, what is next, anything needed from them. Creates the project if it does not exist. Saved as a DRAFT unless publish=true, so the freelancer can review and edit it in the dashboard.',
    { project: z.string().describe('Project name or slug'), title: z.string(), body: z.string().describe('Update text. Plain text, blank lines between paragraphs.'), publish: z.boolean().optional() },
    async ({ project, title, body, publish }) => {
      const p = findProject(user.id, project) || createProject(user.id, project, '');
      const u = addUpdate(p.id, title, body, !!publish);
      return text({ saved: u.status, update_id: u.id, project: p.name, public_link: link(p), dashboard: `${baseUrl(req)}/app` });
    });

  server.tool('list_updates', 'List all updates (drafts and published) of a project.', { project: z.string() }, async ({ project }) => {
    const p = findProject(user.id, project); if (!p) return text('Project not found.');
    return text(updatesWithComments(p.id).map(u => ({ id: u.id, title: u.title, status: u.status, created_at: u.created_at, comments: u.comments.length })));
  });

  server.tool('get_comments', 'Read the client\'s comments on a project\'s updates.', { project: z.string() }, async ({ project }) => {
    const p = findProject(user.id, project); if (!p) return text('Project not found.');
    const out = updatesWithComments(p.id).filter(u => u.comments.length)
      .map(u => ({ update: u.title, comments: u.comments.map(c => ({ from: c.author, text: c.body, at: c.created_at })) }));
    return text(out.length ? out : 'No comments yet.');
  });

  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.method === 'POST' ? req.body : undefined);
});

// ---------- auth ----------
const cookie = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(c => c[0]));
function startSession(res, userId) {
  const t = rnd(); db.prepare('INSERT INTO sessions VALUES(?,?)').run(t, userId);
  res.setHeader('Set-Cookie', `sid=${t}; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`);
}
const auth = (req, res, next) => {
  const s = db.prepare('SELECT user_id FROM sessions WHERE token=?').get(cookie(req).sid || '');
  if (!s) return res.status(401).json({ error: 'Please log in.' });
  req.user = db.prepare('SELECT * FROM users WHERE id=?').get(s.user_id); next();
};

app.post('/api/signup', (req, res) => {
  const email = clean(req.body.email, 200).toLowerCase(), pw = String(req.body.password || '');
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email.' });
  if (pw.length < 6) return res.status(400).json({ error: 'Password needs at least 6 characters.' });
  if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) return res.status(400).json({ error: 'This email already has an account. Log in instead.' });
  const salt = rnd(8);
  const id = db.prepare('INSERT INTO users(email,salt,hash,mcp_token) VALUES(?,?,?,?)').run(email, salt, hashPw(pw, salt), rnd(16)).lastInsertRowid;
  startSession(res, id); res.json({ ok: true });
});
app.post('/api/login', (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(clean(req.body.email, 200).toLowerCase());
  if (!u || !crypto.timingSafeEqual(Buffer.from(hashPw(String(req.body.password || ''), u.salt)), Buffer.from(u.hash)))
    return res.status(400).json({ error: 'Wrong email or password.' });
  startSession(res, u.id); res.json({ ok: true });
});
app.post('/api/logout', (req, res) => { db.prepare('DELETE FROM sessions WHERE token=?').run(cookie(req).sid || ''); res.json({ ok: true }); });
app.get('/api/me', auth, (req, res) => res.json({ email: req.user.email, mcpUrl: `${baseUrl(req)}/mcp/${req.user.mcp_token}` }));

// ---------- freelancer API ----------
const owned = (req, id) => db.prepare('SELECT * FROM projects WHERE id=? AND user_id=?').get(id, req.user.id);
app.get('/api/projects', auth, (req, res) => res.json(db.prepare(`SELECT p.*, (SELECT COUNT(*) FROM updates WHERE project_id=p.id) AS updates,
  (SELECT COUNT(*) FROM comments c JOIN updates u ON u.id=c.update_id WHERE u.project_id=p.id) AS comments FROM projects p WHERE user_id=? ORDER BY id DESC`).all(req.user.id)));
app.post('/api/projects', auth, (req, res) => {
  if (!clean(req.body.name, 120)) return res.status(400).json({ error: 'Give the project a name.' });
  res.json(createProject(req.user.id, req.body.name, req.body.client_name));
});
app.delete('/api/projects/:id', auth, (req, res) => {
  const p = owned(req, req.params.id); if (!p) return res.status(404).json({ error: 'Not found.' });
  db.prepare('DELETE FROM comments WHERE update_id IN (SELECT id FROM updates WHERE project_id=?)').run(p.id);
  db.prepare('DELETE FROM updates WHERE project_id=?').run(p.id); db.prepare('DELETE FROM projects WHERE id=?').run(p.id); res.json({ ok: true });
});
app.get('/api/projects/:id/updates', auth, (req, res) => {
  const p = owned(req, req.params.id); if (!p) return res.status(404).json({ error: 'Not found.' });
  res.json({ project: p, updates: updatesWithComments(p.id) });
});
app.post('/api/projects/:id/updates', auth, (req, res) => {
  const p = owned(req, req.params.id); if (!p) return res.status(404).json({ error: 'Not found.' });
  res.json(addUpdate(p.id, req.body.title || 'Untitled update', req.body.body, false));
});
const ownedUpdate = (req) => db.prepare('SELECT u.* FROM updates u JOIN projects p ON p.id=u.project_id WHERE u.id=? AND p.user_id=?').get(req.params.id, req.user.id);
app.patch('/api/updates/:id', auth, (req, res) => {
  const u = ownedUpdate(req); if (!u) return res.status(404).json({ error: 'Not found.' });
  const title = req.body.title !== undefined ? clean(req.body.title, 200) : u.title;
  const body = req.body.body !== undefined ? clean(req.body.body, 8000) : u.body;
  const status = ['draft', 'published'].includes(req.body.status) ? req.body.status : u.status;
  const pub = status === 'published' ? (u.published_at || new Date().toISOString().replace('T', ' ').slice(0, 19)) : null;
  db.prepare('UPDATE updates SET title=?, body=?, status=?, published_at=? WHERE id=?').run(title, body, status, pub, u.id);
  res.json({ ok: true });
});
app.delete('/api/updates/:id', auth, (req, res) => {
  const u = ownedUpdate(req); if (!u) return res.status(404).json({ error: 'Not found.' });
  db.prepare('DELETE FROM comments WHERE update_id=?').run(u.id); db.prepare('DELETE FROM updates WHERE id=?').run(u.id); res.json({ ok: true });
});

// ---------- public client page ----------
app.get('/api/public/:slug', (req, res) => {
  const p = db.prepare('SELECT name, client_name, slug, id FROM projects WHERE slug=?').get(req.params.slug);
  if (!p) return res.status(404).json({ error: 'Page not found.' });
  res.json({ name: p.name, client_name: p.client_name, updates: updatesWithComments(p.id, true) });
});
app.post('/api/public/:slug/updates/:id/comments', (req, res) => {
  const u = db.prepare("SELECT u.id FROM updates u JOIN projects p ON p.id=u.project_id WHERE p.slug=? AND u.id=? AND u.status='published'").get(req.params.slug, req.params.id);
  if (!u) return res.status(404).json({ error: 'Update not found.' });
  const body = clean(req.body.body, 1000); if (!body) return res.status(400).json({ error: 'Write a comment first.' });
  db.prepare('INSERT INTO comments(update_id,author,body) VALUES(?,?,?)').run(u.id, clean(req.body.author, 60) || 'Client', body); res.json({ ok: true });
});

app.use(express.static(path.join(__dirname, 'public'), { index: false }));
const page = f => (req, res) => res.sendFile(path.join(__dirname, 'public', f));
app.get('/p/:slug', page('client.html'));
app.get('/app', page('app.html'));
app.get('/', (req, res) => res.redirect('/app'));
app.get('/health', (req, res) => res.send('ok'));

app.listen(PORT, () => console.log(`Running on http://localhost:${PORT}`));
