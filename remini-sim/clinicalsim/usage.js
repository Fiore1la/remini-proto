'use strict';
/* Server-side usage limiter for ClinicalSim. Zero dependencies.

   Enforces, before every upstream call:
     - a global token budget (input + output, all users)
     - a global spend budget in USD, computed from per-model prices in limits.json
     - a per-user token budget (anonymous signed-cookie identity)
     - a per-IP token budget (backstop for people who clear cookies)
   Whichever is hit first blocks the request. Nothing resets automatically.

   How concurrency and conversation history are handled:
     Each request first RESERVES its worst case (estimated input tokens for system prompt + full history
     + the max_tokens it may generate), checked against used + all other in-flight reservations. The check
     and the reservation happen synchronously (no await in between), so parallel requests cannot jointly
     overshoot. When the response arrives, the reservation is replaced by the real usage numbers Anthropic
     reports. If we can't tell what was billed (timeout, dropped connection), the worst case is charged.

   Files in the data directory (keep it on a persistent disk and out of git):
     limits.json  - the limits and prices; edit it directly or via the admin API (picked up without restart)
     usage.json   - running totals; written atomically after every request
     secret.key   - signs the anonymous user cookie                                                         */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_LIMITS = {
  globalTokens: 1000000,     // input + output, all users combined
  userTokens: 50000,         // input + output, per anonymous user
  ipTokens: 250000,          // per client IP (0 = off). Backstop for cleared cookies; shared networks share this.
  globalCostUsd: 10,         // hard spend cap
  // USD per million tokens. Deliberately on the high side so the estimate errs towards stopping early;
  // set these to the exact figures on your Anthropic pricing page / invoice.
  pricing: {
    'claude-sonnet-5-5': { input: 3, output: 15 },
    'claude-haiku-5-5': { input: 0.5, output: 2.5 }
  },
  fallbackPricing: { input: 10, output: 50 }   // used for any model not listed above
};

const MODEL_KEY = /^[A-Za-z0-9._-]{1,80}$/;
const num = v => typeof v === 'number' && Number.isFinite(v);

/* Returns a cleaned limits object (defaults filled in) or throws Error with a readable reason. */
function validateLimits(input, base) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('limits must be an object');
  const out = JSON.parse(JSON.stringify(base || DEFAULT_LIMITS));
  const allowed = new Set(Object.keys(DEFAULT_LIMITS));
  for (const k of Object.keys(input)) if (!allowed.has(k)) throw new Error('unknown field: ' + k);
  for (const k of ['globalTokens', 'userTokens']) {
    if (k in input) { if (!num(input[k]) || input[k] <= 0) throw new Error(k + ' must be a positive number'); out[k] = Math.floor(input[k]); }
  }
  if ('ipTokens' in input) { if (!num(input.ipTokens) || input.ipTokens < 0) throw new Error('ipTokens must be >= 0'); out.ipTokens = Math.floor(input.ipTokens); }
  if ('globalCostUsd' in input) { if (!num(input.globalCostUsd) || input.globalCostUsd <= 0) throw new Error('globalCostUsd must be a positive number'); out.globalCostUsd = input.globalCostUsd; }
  const checkPrice = (p, label) => {
    if (!p || !num(p.input) || !num(p.output) || p.input < 0 || p.output < 0) throw new Error(label + ' needs numeric input and output prices (USD per million tokens)');
    return { input: p.input, output: p.output };
  };
  if ('fallbackPricing' in input) out.fallbackPricing = checkPrice(input.fallbackPricing, 'fallbackPricing');
  if ('pricing' in input) {
    if (!input.pricing || typeof input.pricing !== 'object' || Array.isArray(input.pricing)) throw new Error('pricing must be an object keyed by model id');
    const p = {};
    for (const [m, v] of Object.entries(input.pricing)) {
      if (!MODEL_KEY.test(m) || m === '__proto__') throw new Error('bad model id: ' + m);
      p[m] = checkPrice(v, 'pricing.' + m);
    }
    out.pricing = p;   // replaces the whole table, so removed models don't linger
  }
  return out;
}

function atomicWrite(file, text) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function loadSecret(dir) {
  if (process.env.USER_ID_SECRET && process.env.USER_ID_SECRET.length >= 16) return process.env.USER_ID_SECRET;
  const f = path.join(dir, 'secret.key');
  try { const s = fs.readFileSync(f, 'utf8').trim(); if (s.length >= 32) return s; } catch (_) {}
  const s = crypto.randomBytes(32).toString('hex');
  atomicWrite(f, s);
  return s;
}

/* Deliberately pessimistic: ~2 characters per token overstates English text, so the estimate errs high. */
function estimateInputTokens(system, messages) {
  let chars = String(system || '').length;
  for (const m of messages || []) chars += String(m && m.content || '').length + 16;   // + per-message framing
  return Math.ceil(chars / 2) + 32;
}

class UsageTracker {
  constructor(opts) {
    this.dir = opts.dir;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.limitsFile = path.join(this.dir, 'limits.json');
    this.usageFile = path.join(this.dir, 'usage.json');
    this.limitsError = null; this.usageError = null; this.persistError = null;
    this.limits = JSON.parse(JSON.stringify(DEFAULT_LIMITS));
    this.limitsMtime = 0;
    this.state = { totals: { inputTokens: 0, outputTokens: 0, costMicro: 0, requests: 0 }, users: new Map(), ips: new Map() };
    this.reserved = { tokens: 0, costMicro: 0, users: new Map(), ips: new Map() };
    this.secret = loadSecret(this.dir);
    this._loadLimits(true);
    this._loadUsage();
  }

  /* Anything wrong with the limit or usage files fails CLOSED: no AI requests until fixed. */
  get error() { return this.limitsError || this.usageError || this.persistError; }

  _loadLimits(first) {
    try {
      if (!fs.existsSync(this.limitsFile)) {
        if (!first) throw new Error('limits.json is missing');
        atomicWrite(this.limitsFile, JSON.stringify(DEFAULT_LIMITS, null, 2) + '\n');
      }
      const st = fs.statSync(this.limitsFile);
      this.limits = validateLimits(JSON.parse(fs.readFileSync(this.limitsFile, 'utf8')), DEFAULT_LIMITS);
      this.limitsMtime = st.mtimeMs; this.limitsError = null;
    } catch (e) {
      this.limitsError = 'limits.json: ' + e.message;
      try { this.limitsMtime = fs.statSync(this.limitsFile).mtimeMs; } catch (_) { this.limitsMtime = 0; }
    }
  }
  _refreshLimits() {
    let m = -1;
    try { m = fs.statSync(this.limitsFile).mtimeMs; } catch (_) {}
    if (m !== this.limitsMtime) this._loadLimits(false);
  }

  _loadUsage() {
    try {
      if (fs.existsSync(this.usageFile)) {
        const raw = JSON.parse(fs.readFileSync(this.usageFile, 'utf8'));
        const t = raw && raw.totals;
        if (!t || ![t.inputTokens, t.outputTokens, t.costMicro, t.requests].every(n => num(n) && n >= 0)) throw new Error('unexpected shape');
        this.state.totals = { inputTokens: t.inputTokens, outputTokens: t.outputTokens, costMicro: t.costMicro, requests: t.requests };
        for (const [k, v] of Object.entries(raw.users || {})) this.state.users.set(k, v);
        for (const [k, v] of Object.entries(raw.ips || {})) this.state.ips.set(k, v);
      } else {
        this._persist();   // proves the directory is writable before we spend anything
      }
      this.usageError = null;
    } catch (e) {
      // Never overwrite a file we couldn't read: it holds the spend history.
      this.usageError = 'usage.json: ' + e.message;
    }
  }

  _persist() {
    try {
      atomicWrite(this.usageFile, JSON.stringify({
        version: 1,
        totals: this.state.totals,
        users: Object.fromEntries(this.state.users),
        ips: Object.fromEntries(this.state.ips)
      }));
      this.persistError = null;
    } catch (e) {
      this.persistError = 'cannot write usage.json: ' + e.message;
      console.error('[usage] ' + this.persistError);
    }
  }

  priceFor(model) {
    const p = Object.prototype.hasOwnProperty.call(this.limits.pricing, model) ? this.limits.pricing[model] : this.limits.fallbackPricing;
    return p;
  }

  /* Signed anonymous identity -------------------------------------------------------------------- */
  signId(id) { return crypto.createHmac('sha256', this.secret).update(id).digest('hex').slice(0, 32); }
  newUserId() { const id = crypto.randomBytes(12).toString('hex'); return { id, cookie: id + '.' + this.signId(id) }; }
  verifyCookie(value) {
    const m = /^([0-9a-f]{24})\.([0-9a-f]{32})$/.exec(String(value || ''));
    if (!m) return null;
    const want = Buffer.from(this.signId(m[1])), got = Buffer.from(m[2]);
    return want.length === got.length && crypto.timingSafeEqual(want, got) ? m[1] : null;
  }

  /* Metering ------------------------------------------------------------------------------------- */
  /* Synchronous on purpose: check + reserve must not be interleaved with other requests. */
  reserve({ userId, ip, model, system, messages, maxTokens }) {
    this._refreshLimits();
    if (this.persistError) this._persist();                       // retry a failed write before spending more
    if (this.error) return { ok: false, code: 'unavailable', message: 'usage tracking is unavailable; AI is disabled until the administrator fixes it' };
    const L = this.limits, price = this.priceFor(model);
    const est = estimateInputTokens(system, messages);
    const worstTokens = est + maxTokens;
    const worstCost = est * price.input + maxTokens * price.output;   // USD/MTok == micro-USD per token
    const T = this.state.totals;

    if (T.inputTokens + T.outputTokens + this.reserved.tokens + worstTokens > L.globalTokens)
      return { ok: false, code: 'usage_limit', message: 'global token limit reached' };
    if (T.costMicro + this.reserved.costMicro + worstCost > L.globalCostUsd * 1e6)
      return { ok: false, code: 'usage_limit', message: 'global spending limit reached' };

    const u = this.state.users.get(userId);
    if ((u ? u.tokens : 0) + (this.reserved.users.get(userId) || 0) + worstTokens > L.userTokens)
      return { ok: false, code: 'user_limit', message: 'per-user token limit reached' };

    if (L.ipTokens > 0) {
      const i = this.state.ips.get(ip);
      if ((i ? i.tokens : 0) + (this.reserved.ips.get(ip) || 0) + worstTokens > L.ipTokens)
        return { ok: false, code: 'user_limit', message: 'per-network token limit reached' };
    }

    this.reserved.tokens += worstTokens; this.reserved.costMicro += worstCost;
    this.reserved.users.set(userId, (this.reserved.users.get(userId) || 0) + worstTokens);
    this.reserved.ips.set(ip, (this.reserved.ips.get(ip) || 0) + worstTokens);
    return { ok: true, r: { userId, ip, model, est, maxTokens, worstTokens, worstCost, done: false } };
  }

  _unreserve(r) {
    this.reserved.tokens -= r.worstTokens; this.reserved.costMicro -= r.worstCost;
    const dec = (map, key) => { const v = (map.get(key) || 0) - r.worstTokens; if (v > 0) map.set(key, v); else map.delete(key); };
    dec(this.reserved.users, r.userId); dec(this.reserved.ips, r.ip);
    if (this.reserved.tokens < 0) this.reserved.tokens = 0;
    if (this.reserved.costMicro < 0) this.reserved.costMicro = 0;
  }

  /* Nothing was billed (the upstream rejected the request outright). */
  release(r) { if (r.done) return; r.done = true; this._unreserve(r); }

  /* Replace the reservation with what was actually used. usage = Anthropic's `usage` object, or null/garbage
     when unknown, in which case the full worst case is charged. */
  settle(r, usage) {
    if (r.done) return; r.done = true; this._unreserve(r);
    const ok = usage && num(usage.input_tokens) && num(usage.output_tokens) && usage.input_tokens >= 0 && usage.output_tokens >= 0;
    const price = this.priceFor(r.model);
    // Cache tokens are billed too (we don't use caching, but count them at the input rate if they ever appear).
    const cache = ok ? (num(usage.cache_creation_input_tokens) ? usage.cache_creation_input_tokens : 0) + (num(usage.cache_read_input_tokens) ? usage.cache_read_input_tokens : 0) : 0;
    const inTok = ok ? usage.input_tokens + cache : r.est;
    const outTok = ok ? usage.output_tokens : r.maxTokens;
    const tokens = inTok + outTok, cost = Math.round(inTok * price.input + outTok * price.output);

    const T = this.state.totals;
    T.inputTokens += inTok; T.outputTokens += outTok; T.costMicro += cost; T.requests += 1;
    const now = new Date().toISOString();
    const bump = (map, key) => {
      const v = map.get(key) || { tokens: 0, costMicro: 0, requests: 0, first: now, last: now };
      v.tokens += tokens; v.costMicro += cost; v.requests += 1; v.last = now; map.set(key, v);
    };
    bump(this.state.users, r.userId); bump(this.state.ips, r.ip);
    this._persist();
  }

  /* Admin ----------------------------------------------------------------------------------------- */
  snapshot() {
    this._refreshLimits();
    const T = this.state.totals, used = T.inputTokens + T.outputTokens, L = this.limits;
    const top = [...this.state.users.entries()].sort((a, b) => b[1].tokens - a[1].tokens).slice(0, 25)
      .map(([id, v]) => ({ userId: id, tokens: v.tokens, costUsd: +(v.costMicro / 1e6).toFixed(4), requests: v.requests, lastSeen: v.last, remaining: Math.max(0, L.userTokens - v.tokens) }));
    return {
      status: this.error ? 'disabled: ' + this.error : (used >= L.globalTokens || T.costMicro >= L.globalCostUsd * 1e6 ? 'disabled: global limit reached' : 'active'),
      limits: L,
      totals: { inputTokens: T.inputTokens, outputTokens: T.outputTokens, tokens: used, costUsd: +(T.costMicro / 1e6).toFixed(4), requests: T.requests },
      remaining: { tokens: Math.max(0, L.globalTokens - used), costUsd: +Math.max(0, L.globalCostUsd - T.costMicro / 1e6).toFixed(4) },
      inFlight: { tokens: this.reserved.tokens },
      users: this.state.users.size, topUsers: top
    };
  }

  /* True while a request of any size could still be admitted at the global level. */
  available() {
    this._refreshLimits();
    if (this.error) return false;
    const T = this.state.totals, L = this.limits;
    return T.inputTokens + T.outputTokens < L.globalTokens && T.costMicro < L.globalCostUsd * 1e6;
  }

  setLimits(partial) {
    const next = validateLimits(partial, this.limits);
    atomicWrite(this.limitsFile, JSON.stringify(next, null, 2) + '\n');
    this.limits = next; this.limitsError = null;
    try { this.limitsMtime = fs.statSync(this.limitsFile).mtimeMs; } catch (_) {}
    return next;
  }

  /* Manual only. Clears counters; there is no automatic reset anywhere. */
  resetAll() {
    this.state = { totals: { inputTokens: 0, outputTokens: 0, costMicro: 0, requests: 0 }, users: new Map(), ips: new Map() };
    this._persist();
  }
  resetUser(userId) {
    const u = this.state.users.get(userId);
    if (!u) return false;
    // Remove this user's usage from the user table only; global totals keep the spend (it really happened).
    this.state.users.delete(userId);
    this._persist();
    return true;
  }
}

module.exports = { UsageTracker, DEFAULT_LIMITS, validateLimits, estimateInputTokens };
