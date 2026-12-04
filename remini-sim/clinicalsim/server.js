'use strict';
/* ClinicalSim server — zero dependencies (Node 18+).
   - Serves ./public
   - POST /api/patient   {stage, history}  -> {text}
   - POST /api/feedback  {stage, text}     -> {type, text}
   - GET  /api/health                      -> {ok, aiConfigured, available}
   - GET  /admin/usage, POST /admin/limits, POST /admin/reset   (Bearer ADMIN_TOKEN; see README)
   The Anthropic API key stays here. Persona prompts live in public/shared.js and are
   assembled server-side, so clients can't send arbitrary prompts through this endpoint. */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { UsageTracker } = require('./usage.js');
const Shared = require('./public/shared.js');

/* ---------- tiny .env loader ---------- */
(function loadEnv() {
  try {
    const raw = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (/^\s*#/.test(line)) continue;
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (!m) continue;
      let v = m[2];
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (process.env[m[1]] === undefined) process.env[m[1]] = v;
    }
  } catch (_) { /* no .env file: fine */ }
})();

function intEnv(name, dflt) {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

function defaultConfig() {
  return {
    port: intEnv('PORT', 3000),
    apiKey: process.env.ANTHROPIC_API_KEY || '',
    baseUrl: (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, ''),
    patientModel: process.env.PATIENT_MODEL || 'claude-sonnet-5-5',
    feedbackModel: process.env.FEEDBACK_MODEL || 'claude-haiku-5-5',
    perMinute: intEnv('RATE_LIMIT_PER_MIN', 20),      // AI requests per IP per minute
    dailyCap: intEnv('DAILY_REQUEST_CAP', 500),        // AI requests per day, all users combined
    trustProxy: process.env.TRUST_PROXY === '1' || !!process.env.VERCEL,
    timeoutMs: intEnv('UPSTREAM_TIMEOUT_MS', 60000),
    dataDir: process.env.DATA_DIR || (process.env.VERCEL ? '/tmp/clinicalsim-data' : path.join(__dirname, 'data')),
    adminToken: process.env.ADMIN_TOKEN || '',                      // >= 16 chars enables /admin/*
    publicDir: path.join(__dirname, 'public')
  };
}

/* ---------- helpers ---------- */
function apiError(status, code, message) {
  const e = new Error(message);
  e.status = status; e.code = code;
  return e;
}

const MAX_BODY = 64 * 1024;
const MAX_TURNS = 40;
const MAX_CHARS = 2000;

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(apiError(413, 'invalid_request', 'request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')); }
      catch (_) { reject(apiError(400, 'invalid_request', 'body must be JSON')); }
    });
    req.on('error', () => reject(apiError(400, 'invalid_request', 'could not read body')));
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  res.end(body);
}

function extractJson(s) {
  if (typeof s !== 'string') return null;
  const t = s.replace(/```(?:json)?/gi, '').trim();
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a === -1 || b <= a) return null;
  try { return JSON.parse(t.slice(a, b + 1)); } catch (_) { return null; }
}

function validateHistory(history) {
  if (!Array.isArray(history) || history.length < 1 || history.length > MAX_TURNS) return 'history must be 1-' + MAX_TURNS + ' messages';
  for (const m of history) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) return 'bad role';
    if (typeof m.content !== 'string' || !m.content.trim() || m.content.length > MAX_CHARS) return 'bad content';
  }
  if (history[0].role !== 'user') return 'history must start with a user message';
  if (history[history.length - 1].role !== 'user') return 'history must end with a user message';
  return null;
}

/* ---------- upstream (Anthropic Messages API) ---------- */
/* usageOut (optional) is filled with {usage} from the response so the caller can meter it. Errors carry
   `billing`: 'none' = upstream rejected it, nothing was billed; 'unknown' = it may have been processed. */
function notBilled(e) { e.billing = 'none'; return e; }
function maybeBilled(e) { e.billing = 'unknown'; return e; }
async function callClaude(cfg, { model, system, messages, maxTokens }, usageOut) {
  if (!cfg.apiKey) throw notBilled(apiError(503, 'unavailable', 'ANTHROPIC_API_KEY is not set on the server'));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
  try {
    let res;
    try {
      res = await fetch(cfg.baseUrl + '/v1/messages', {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'content-type': 'application/json', 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model, max_tokens: maxTokens, system, messages })
      });
    } catch (e) {
      throw maybeBilled(apiError(502, 'upstream_error', e && e.name === 'AbortError' ? 'upstream timed out' : 'could not reach upstream'));
    }
    if (res.status === 429) throw notBilled(apiError(429, 'rate_limited', 'upstream rate limit'));
    if (!res.ok) {
      console.error('[upstream] status ' + res.status + ' for model ' + model);   // status only: never log conversation content
      throw notBilled(apiError(502, 'upstream_error', 'upstream returned ' + res.status));
    }
    let data = null;
    try { data = await res.json(); } catch (_) {}
    if (!data) throw maybeBilled(apiError(502, 'upstream_error', 'unreadable upstream response'));
    if (usageOut) usageOut.usage = data.usage || null;
    if (data.stop_reason === 'refusal') throw apiError(422, 'refused', 'the model declined this input');   // billed: usage already captured
    const text = (Array.isArray(data.content) ? data.content : [])
      .filter(b => b && b.type === 'text').map(b => b.text).join('').trim();
    if (!text) throw apiError(502, 'empty_completion', 'empty reply');
    return text;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- app ---------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8'
};

function createServer(overrides) {
  const cfg = Object.assign(defaultConfig(), overrides || {});
  const hits = new Map();            // ip -> [timestamps]
  const adminFails = new Map();      // ip -> [timestamps of failed admin logins]
  let day = '', dayCount = 0;
  const tracker = new UsageTracker({ dir: cfg.dataDir });
  if (tracker.error) console.error('[usage] AI DISABLED: ' + tracker.error);

  function clientIp(req) {
    let ip = req.socket.remoteAddress || 'unknown';
    if (cfg.trustProxy) {
      const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (xff) ip = xff;
    }
    return /^[0-9a-fA-F:.]{1,64}$/.test(ip) ? ip : 'unknown';   // header is client-controlled: keep it to address characters
  }

  /* Anonymous per-browser identity: a signed, HttpOnly cookie. Not a login; it only buckets usage. */
  function identify(req, res) {
    const jar = String(req.headers.cookie || '').split(';').map(c => c.trim());
    const mine = jar.find(c => c.startsWith('cs_uid='));
    const id = mine ? tracker.verifyCookie(mine.slice(7)) : null;
    if (id) return id;
    const fresh = tracker.newUserId();
    const secure = cfg.trustProxy && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
    res.setHeader('set-cookie', 'cs_uid=' + fresh.cookie + '; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax' + (secure ? '; Secure' : ''));
    return fresh.id;
  }

  /* Every AI call goes through here: reserve worst case -> call -> settle with real usage. */
  async function metered(req, res, params) {
    if (!cfg.apiKey) throw apiError(503, 'unavailable', 'ANTHROPIC_API_KEY is not set on the server');
    const userId = identify(req, res), ip = clientIp(req);
    if (overDailyCap()) throw apiError(429, 'daily_cap', 'daily limit reached');
    const got = tracker.reserve({ userId, ip, model: params.model, system: params.system, messages: params.messages, maxTokens: params.maxTokens });
    if (!got.ok) {
      dayCount = Math.max(0, dayCount - 1);
      throw apiError(got.code === 'unavailable' ? 503 : 429, got.code, got.message);
    }
    const out = {};
    try {
      const text = await callClaude(cfg, params, out);
      tracker.settle(got.r, out.usage);
      return text;
    } catch (e) {
      if (out.usage) tracker.settle(got.r, out.usage);                 // response arrived (refusal/empty/etc.): it was billed
      else if (e && e.billing === 'none') tracker.release(got.r);      // upstream rejected it outright
      else tracker.settle(got.r, null);                                // unknown: charge the worst case
      throw e;
    }
  }

  /* ---------- admin (protected by ADMIN_TOKEN) ---------- */
  const sha = v => crypto.createHash('sha256').update(String(v)).digest();
  function adminAuth(req) {
    const token = cfg.adminToken;
    if (!token || token.length < 16) throw apiError(404, 'invalid_request', 'not found');   // disabled: look like nothing is here
    const ip = clientIp(req), now = Date.now();
    const fails = (adminFails.get(ip) || []).filter(t => t > now - 15 * 60000);
    if (fails.length >= 5) throw apiError(429, 'rate_limited', 'too many failed attempts; try again later');
    const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || ''));
    if (!m || !crypto.timingSafeEqual(sha(m[1]), sha(token))) {
      fails.push(now); adminFails.set(ip, fails);
      throw apiError(401, 'unauthorized', 'invalid or missing admin token');
    }
  }
  async function handleAdmin(req, res, pathname) {
    adminAuth(req);
    if (pathname === '/admin/usage' && req.method === 'GET') return sendJson(res, 200, tracker.snapshot());
    if (pathname === '/admin/limits' && req.method === 'POST') {
      const body = await readJson(req);
      try { return sendJson(res, 200, { limits: tracker.setLimits(body) }); }
      catch (e) { throw apiError(400, 'invalid_request', e.message); }
    }
    if (pathname === '/admin/reset' && req.method === 'POST') {
      const body = await readJson(req);
      if (!body || body.confirm !== true) throw apiError(400, 'invalid_request', 'send {"confirm":true} to reset');
      if (body.scope === 'all') { tracker.resetAll(); return sendJson(res, 200, { ok: true, scope: 'all' }); }
      if (body.scope === 'user' && typeof body.userId === 'string') {
        if (!tracker.resetUser(body.userId)) throw apiError(404, 'invalid_request', 'unknown userId');
        return sendJson(res, 200, { ok: true, scope: 'user' });
      }
      throw apiError(400, 'invalid_request', 'scope must be "all" or "user" (with userId)');
    }
    throw apiError(404, 'invalid_request', 'not found');
  }
  function rateLimited(ip) {
    const now = Date.now(), cutoff = now - 60000;
    const arr = (hits.get(ip) || []).filter(t => t > cutoff);
    if (arr.length >= cfg.perMinute) { hits.set(ip, arr); return true; }
    arr.push(now); hits.set(ip, arr);
    if (hits.size > 5000) for (const [k, v] of hits) if (!v.some(t => t > cutoff)) hits.delete(k);
    return false;
  }
  function overDailyCap() {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== day) { day = today; dayCount = 0; }
    if (dayCount >= cfg.dailyCap) return true;
    dayCount++;
    return false;
  }

  async function handleApi(req, res, pathname) {
    if (pathname === '/api/health') {
      if (req.method !== 'GET') throw apiError(405, 'invalid_request', 'use GET');
      return sendJson(res, 200, { ok: true, aiConfigured: !!cfg.apiKey, available: tracker.available() });
    }
    if (pathname !== '/api/patient' && pathname !== '/api/feedback') throw apiError(404, 'invalid_request', 'not found');
    if (req.method !== 'POST') throw apiError(405, 'invalid_request', 'use POST');

    if (rateLimited(clientIp(req))) throw apiError(429, 'rate_limited', 'too many requests, slow down');

    const body = await readJson(req);
    if (!body || typeof body !== 'object') throw apiError(400, 'invalid_request', 'body must be an object');
    const stage = Shared.STAGES[body.stage];
    if (typeof body.stage !== 'string' || !Object.prototype.hasOwnProperty.call(Shared.STAGES, body.stage)) throw apiError(400, 'invalid_request', 'unknown stage');

    if (pathname === '/api/patient') {
      const bad = validateHistory(body.history);
      if (bad) throw apiError(400, 'invalid_request', bad);
      const messages = [
        { role: 'user', content: 'Begin the session. Stay in character.' },
        { role: 'assistant', content: stage.greeting },
        ...body.history.map(m => ({ role: m.role, content: m.content }))
      ];
      const text = await metered(req, res, { model: cfg.patientModel, system: stage.system, messages, maxTokens: 400 });
      return sendJson(res, 200, { text });
    }

    // /api/feedback
    if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > MAX_CHARS) throw apiError(400, 'invalid_request', 'bad text');
    const raw = await metered(req, res, {
      model: cfg.feedbackModel,
      system: 'You respond only with a single JSON object and nothing else.',
      messages: [{ role: 'user', content: Shared.buildFeedbackPrompt(body.stage, body.text) }],
      maxTokens: 300
    });
    const fb = Shared.normalizeFeedback(extractJson(raw));
    if (!fb) throw apiError(502, 'bad_response', 'unusable feedback from model');
    return sendJson(res, 200, fb);
  }

  function serveStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    let rel;
    try { rel = decodeURIComponent(pathname); } catch (_) { res.writeHead(400); return res.end(); }
    if (rel === '/') rel = '/index.html';
    const file = path.normalize(path.join(cfg.publicDir, rel));
    if (file !== cfg.publicDir && !file.startsWith(cfg.publicDir + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
      res.writeHead(200, {
        'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer'
      });
      res.end(req.method === 'HEAD' ? undefined : buf);
    });
  }

    const handler = async (req, res) => {
    const started = Date.now();
    const pathname = (req.url || '/').split('?')[0];
    try {
      if (pathname.startsWith('/api/')) await handleApi(req, res, pathname);
      else if (pathname.startsWith('/admin/')) await handleAdmin(req, res, pathname);
      else serveStatic(req, res, pathname);
    } catch (e) {
      const status = e && e.status ? e.status : 500;
      if (!e || !e.status) console.error('[error]', e && e.stack || e);
      if (!res.headersSent) sendJson(res, status, { error: { code: (e && e.code) || 'upstream_error', message: e && e.status ? e.message : 'internal error' } });
    } finally {
      if ((pathname.startsWith('/api/') && pathname !== '/api/health') || pathname.startsWith('/admin/')) {
        console.log(JSON.stringify({ t: new Date().toISOString(), path: pathname, status: res.statusCode, ms: Date.now() - started }));
      }
    }
  };

  const server = http.createServer(handler);
  server.handler = handler;
  server.config = cfg;
  server.tracker = tracker;
  return server;
}





if (require.main === module) {
  const server = createServer();
  const cfg = server.config;
  server.listen(cfg.port, () => {
    console.log('ClinicalSim listening on http://localhost:' + cfg.port);
    if (!cfg.apiKey) console.warn('WARNING: ANTHROPIC_API_KEY is not set — the app will load, but AI replies will fail with "unavailable".');
    console.log('Models: patient=' + cfg.patientModel + ' feedback=' + cfg.feedbackModel +
      ' | limits: ' + cfg.perMinute + '/min per IP, ' + cfg.dailyCap + '/day total');
    const L = server.tracker.limits;
    console.log('Usage caps: ' + L.globalTokens + ' tokens / $' + L.globalCostUsd + ' global, ' + L.userTokens + ' tokens per user, data in ' + cfg.dataDir);
    if (!cfg.adminToken || cfg.adminToken.length < 16) console.warn('Admin API disabled (set ADMIN_TOKEN, 16+ chars, to enable). Limits can still be edited in ' + cfg.dataDir + '/limits.json.');
  });
} else {
  // Vercel invokes this file as an imported module and expects an http.Server or (req, res) handler
  const server = createServer();
  server.createServer = createServer;
  server.defaultConfig = defaultConfig;
  server.callClaude = callClaude;
  server.extractJson = extractJson;

if (require.main === module) {
  const server = createServer();
  const cfg = server.config;
  server.listen(cfg.port, () => {
    console.log('ClinicalSim listening on http://localhost:' + cfg.port);
  });
} else {
  const server = createServer();
  const app = server.handler;
  app.createServer = createServer;
  app.defaultConfig = defaultConfig;
  app.callClaude = callClaude;
  app.extractJson = extractJson;
  module.exports = app;
}



}
