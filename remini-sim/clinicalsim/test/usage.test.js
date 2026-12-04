'use strict';
/* Usage-limit tests: token/spend/user caps, concurrency, persistence, fail-closed, admin API. Run: npm test */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../server.js');
const { estimateInputTokens, UsageTracker } = require('../usage.js');
const Shared = require('../public/shared.js');

const H1 = [{ role: 'user', content: 'Tell me about your life.' }];
const ADMIN = 'a'.repeat(32);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cs-usage-'));

function startUpstream() {
  const st = { requests: 0, usage: { input_tokens: 100, output_tokens: 20 }, delay: 0, mode: null };
  const server = http.createServer((req, res) => {
    req.on('data', () => {}); req.on('end', () => {
      st.requests++;
      setTimeout(() => {
        if (st.mode === 'http500') { res.writeHead(500); return res.end('{}'); }
        if (st.mode === 'hang') return;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: st.usage }));
      }, st.delay);
    });
  });
  return new Promise(r => server.listen(0, () => r({ server, st, url: 'http://127.0.0.1:' + server.address().port })));
}

async function boot(up, over) {
  const dataDir = (over && over.dataDir) || tmp();
  const app = createServer(Object.assign({ apiKey: 'sk', baseUrl: up.url, perMinute: 100000, dailyCap: 100000, dataDir, adminToken: ADMIN }, over));
  await new Promise(r => app.listen(0, r));
  const base = 'http://127.0.0.1:' + app.address().port;
  // A "browser": keeps its cookie between calls. Each call to client() is a new person.
  const client = () => {
    let cookie = '';
    return {
      get cookie() { return cookie; }, set cookie(v) { cookie = v; },
      async patient(history) {
        const r = await fetch(base + '/api/patient', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ stage: 'early', history: history || H1 }) });
        const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
        return { status: r.status, body: await r.json() };
      }
    };
  };
  const admin = (p, body, token) => fetch(base + p, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + (token === undefined ? ADMIN : token) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { app, base, dataDir, client, admin, t: app.tracker, close: () => new Promise(r => app.close(r)) };
}
const worstFor = (history, stage) => {
  const s = Shared.STAGES[stage || 'early'];
  const msgs = [{ role: 'user', content: 'Begin the session. Stay in character.' }, { role: 'assistant', content: s.greeting }, ...(history || H1)];
  return estimateInputTokens(s.system, msgs) + 400;
};

test('real usage from the API response is what gets counted', async () => {
  const up = await startUpstream(); const a = await boot(up);
  up.st.usage = { input_tokens: 700, output_tokens: 90 };
  const c = a.client(); await c.patient();
  const s = a.t.snapshot();
  assert.equal(s.totals.inputTokens, 700); assert.equal(s.totals.outputTokens, 90); assert.equal(s.totals.tokens, 790);
  // sonnet-5-5 default price 3/15 per MTok -> 700*3 + 90*15 = 3450 micro-USD
  assert.ok(Math.abs(s.totals.costUsd - 0.00345) < 0.0001, String(s.totals.costUsd));
  await a.close(); up.server.closeAllConnections(); up.server.close();
});

test('global token limit disables everyone', async () => {
  const up = await startUpstream(); const a = await boot(up);
  const w = worstFor();
  a.t.setLimits({ globalTokens: w + 10 });               // room for one worst-case request at a time
  up.st.usage = { input_tokens: w - 400, output_tokens: 400 };   // and it really uses all of it
  assert.equal((await a.client().patient()).status, 200);
  for (let i = 0; i < 3; i++) {
    const r = await a.client().patient();                // different people, same global pool
    assert.equal(r.status, 429); assert.equal(r.body.error.code, 'usage_limit');
  }
  assert.equal(up.st.requests, 1, 'blocked requests never reach the upstream');
  await a.close(); up.server.closeAllConnections(); up.server.close();
});

test('health.available turns false once the global budget is consumed', async () => {
  const up = await startUpstream(); const a = await boot(up);
  up.st.usage = { input_tokens: 300, output_tokens: 100 };
  await a.client().patient();                            // 400 tokens used
  a.t.setLimits({ globalTokens: 400 });
  assert.equal((await (await fetch(a.base + '/api/health')).json()).available, false);
  const r = await a.client().patient();
  assert.equal(r.body.error.code, 'usage_limit');
  await a.close(); up.server.closeAllConnections(); up.server.close();
});

test('per-user limit blocks that user only', async () => {
  const up = await startUpstream(); const a = await boot(up);
  const w = worstFor();
  up.st.usage = { input_tokens: w - 400, output_tokens: 400 };   // each call really uses ~worst case
  a.t.setLimits({ userTokens: w * 2 + 5 });
  const alice = a.client(), bob = a.client();
  assert.equal((await alice.patient()).status, 200);
  assert.equal((await alice.patient()).status, 200);
  const blocked = await alice.patient();
  assert.equal(blocked.status, 429); assert.equal(blocked.body.error.code, 'user_limit');
  assert.equal((await bob.patient()).status, 200, 'another user is unaffected');
  assert.equal((await alice.patient()).body.error.code, 'user_limit', 'stays blocked: no automatic reset');
  await a.close(); up.server.closeAllConnections(); up.server.close();
});

test('spend cap stops requests even when token caps are far away', async () => {
  const up = await startUpstream(); const a = await boot(up);
  a.t.setLimits({ globalCostUsd: 0.01, pricing: { 'claude-sonnet-5-5': { input: 1000, output: 5000 } } });   // absurd prices
  const w = worstFor();
  assert.ok(w * 1000 > 0.01 * 1e6);                      // the worst case alone exceeds the cap
  const r = await a.client().patient();
  assert.equal(r.status, 429); assert.equal(r.body.error.code, 'usage_limit'); assert.match(r.body.error.message, /spending/);
  assert.equal(up.st.requests, 0, 'blocked before any upstream call');
  await a.close(); up.server.closeAllConnections(); up.server.close();
});

test('unlisted models are priced at the (high) fallback rate', async () => {
  const up = await startUpstream(); const a = await boot(up, { patientModel: 'some-future-model' });
  up.st.usage = { input_tokens: 1000, output_tokens: 100 };
  await a.client().patient();
  assert.equal(a.t.snapshot().totals.costUsd, +((1000 * 10 + 100 * 50) / 1e6).toFixed(4));
  await a.close(); up.server.closeAllConnections(); up.server.close();
});

test('conversation history and system prompt count toward the reservation', async () => {
  const up = await startUpstream(); const a = await boot(up);
  const long = Array.from({ length: 39 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'x'.repeat(1000) })).concat([{ role: 'user', content: 'y'.repeat(1000) }]);
  assert.ok(worstFor(long) > worstFor() + 15000);
  a.t.setLimits({ userTokens: worstFor() + 50 });        // a short chat fits, a long one cannot
  assert.equal((await a.client().patient()).status, 200);
  const r = await a.client().patient(long);
  assert.equal(r.body.error.code, 'user_limit');
  await a.close(); up.server.closeAllConnections(); up.server.close();
});

test('concurrent requests cannot jointly overshoot the limit', async () => {
  const up = await startUpstream(); up.st.delay = 120; const a = await boot(up);
  const w = worstFor();
  const cap = w * 3 + 10;                                // only 3 worst-case requests fit in flight at once
  a.t.setLimits({ globalTokens: cap });
  up.st.usage = { input_tokens: w - 400, output_tokens: 400 };
  const results = await Promise.all(Array.from({ length: 12 }, () => a.client().patient()));
  const ok = results.filter(r => r.status === 200).length, blocked = results.filter(r => r.body.error && r.body.error.code === 'usage_limit').length;
  assert.equal(ok + blocked, 12);
  assert.ok(ok <= 3 && ok >= 1, 'admitted ' + ok);
  assert.ok(a.t.snapshot().totals.tokens <= cap, 'total ' + a.t.snapshot().totals.tokens + ' within cap ' + cap);
  assert.equal(a.t.snapshot().inFlight.tokens, 0, 'all reservations released');
  await a.close(); up.server.closeAllConnections(); up.server.close();
});

test('usage persists across a restart and nothing resets by itself', async () => {
  const up = await startUpstream(); const dir = tmp();
  let a = await boot(up, { dataDir: dir });
  up.st.usage = { input_tokens: 400, output_tokens: 100 };
  await a.client().patient(); await a.client().patient();
  await a.close();
  a = await boot(up, { dataDir: dir });
  assert.equal(a.t.snapshot().totals.tokens, 1000);
  assert.equal(a.t.snapshot().totals.requests, 2);
  a.t.setLimits({ globalTokens: 1000 });
  assert.equal((await a.client().patient()).body.error.code, 'usage_limit');
  await a.close();
  a = await boot(up, { dataDir: dir });                  // restart again: still blocked
  assert.equal((await a.client().patient()).body.error.code, 'usage_limit');
  await a.close(); up.server.closeAllConnections(); up.server.close();
});

test('unreadable usage.json or limits.json fails closed and is never overwritten', async () => {
  const up = await startUpstream(); const dir = tmp();
  let a = await boot(up, { dataDir: dir }); await a.client().patient(); await a.close();
  fs.writeFileSync(path.join(dir, 'usage.json'), '{corrupt');
  a = await boot(up, { dataDir: dir });
  const r = await a.client().patient();
  assert.equal(r.status, 503); assert.equal(r.body.error.code, 'unavailable');
  assert.equal(up.st.requests, 1, 'no new upstream call');
  assert.equal(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8'), '{corrupt', 'history file untouched');
  assert.equal((await (await fetch(a.base + '/api/health')).json()).available, false);
  await a.close();
  fs.writeFileSync(path.join(dir, 'usage.json'), JSON.stringify({ totals: { inputTokens: 0, outputTokens: 0, costMicro: 0, requests: 0 } }));
  fs.writeFileSync(path.join(dir, 'limits.json'), '{"userTokens": -5}');
  a = await boot(up, { dataDir: dir });
  assert.equal((await a.client().patient()).status, 503, 'bad limits file fails closed');
  fs.writeFileSync(path.join(dir, 'limits.json'), '{"userTokens": 60000}');                 // fixing the file re-enables it, no restart
  const later = new Date(Date.now() + 5000); fs.utimesSync(path.join(dir, 'limits.json'), later, later);
  assert.equal((await a.client().patient()).status, 200);
  await a.close(); up.server.closeAllConnections(); up.server.close();
});

test('editing limits.json takes effect without a restart', async () => {
  const up = await startUpstream(); const a = await boot(up);
  assert.equal((await a.client().patient()).status, 200);
  const f = path.join(a.dataDir, 'limits.json');
  const cur = JSON.parse(fs.readFileSync(f, 'utf8')); cur.globalTokens = 5;
  fs.writeFileSync(f, JSON.stringify(cur)); const later = new Date(Date.now() + 5000); fs.utimesSync(f, later, later);
  assert.equal((await a.client().patient()).body.error.code, 'usage_limit');
  await a.close(); up.server.closeAllConnections(); up.server.close();
});

test('upstream HTTP errors are not billed; timeouts/unknown outcomes are charged worst-case', async () => {
  const up = await startUpstream(); const a = await boot(up, { timeoutMs: 150 });
  up.st.mode = 'http500'; await a.client().patient();
  assert.equal(a.t.snapshot().totals.tokens, 0); assert.equal(a.t.snapshot().inFlight.tokens, 0);
  up.st.mode = 'hang'; await a.client().patient();
  assert.equal(a.t.snapshot().totals.tokens, worstFor(), 'timeout charged at the full reservation');
  assert.equal(a.t.snapshot().inFlight.tokens, 0);
  await a.close(); up.server.closeAllConnections(); up.server.close();
});

test('missing usage in a 200 response is charged worst-case', async () => {
  const up = await startUpstream(); const a = await boot(up);
  up.st.usage = undefined;
  await a.client().patient();
  assert.equal(a.t.snapshot().totals.tokens, worstFor());
  await a.close(); up.server.closeAllConnections(); up.server.close();
});

test('identity cookie is HttpOnly, signed, and forged cookies are not honoured', async () => {
  const up = await startUpstream(); const a = await boot(up);
  const r = await fetch(a.base + '/api/patient', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stage: 'early', history: H1 }) });
  const sc = r.headers.get('set-cookie');
  assert.match(sc, /^cs_uid=[0-9a-f]{24}\.[0-9a-f]{32};/); assert.match(sc, /HttpOnly/); assert.match(sc, /SameSite=Lax/);
  const real = sc.split(';')[0].slice(7);
  const forged = 'cs_uid=' + real.split('.')[0] + '.' + '0'.repeat(32);
  const r2 = await fetch(a.base + '/api/patient', { method: 'POST', headers: { 'content-type': 'application/json', cookie: forged }, body: JSON.stringify({ stage: 'early', history: H1 }) });
  assert.notEqual(r2.headers.get('set-cookie').split(';')[0], forged, 'bad signature gets a fresh identity');
  await a.close(); up.server.closeAllConnections(); up.server.close();
});

test('clearing cookies does not escape the per-network or global caps', async () => {
  const up = await startUpstream(); const a = await boot(up);
  const w = worstFor(); up.st.usage = { input_tokens: w - 400, output_tokens: 400 };
  a.t.setLimits({ ipTokens: w * 2 + 5, userTokens: 10 * w });
  assert.equal((await a.client().patient()).status, 200);
  assert.equal((await a.client().patient()).status, 200);
  const r = await a.client().patient();                  // third "new person" from the same address
  assert.equal(r.body.error.code, 'user_limit'); assert.match(r.body.error.message, /network/);
  await a.close(); up.server.closeAllConnections(); up.server.close();
});

test('admin API: hidden without a token, rejects bad tokens, locks out guessing', async () => {
  const up = await startUpstream();
  const off = await boot(up, { adminToken: '' });
  assert.equal((await off.admin('/admin/usage', undefined, 'anything')).status, 404);
  const short = await boot(up, { adminToken: 'short' });
  assert.equal((await short.admin('/admin/usage', undefined, 'short')).status, 404, 'weak tokens never enable the admin API');
  const a = await boot(up);
  assert.equal((await fetch(a.base + '/admin/usage')).status, 401);
  assert.equal((await a.admin('/admin/usage', undefined, 'wrong')).status, 401);
  for (let i = 0; i < 4; i++) await a.admin('/admin/usage', undefined, 'wrong');
  assert.equal((await a.admin('/admin/usage')).status, 429, 'locked out after repeated failures, even with the right token');
  await off.close(); await short.close(); await a.close(); up.server.closeAllConnections(); up.server.close();
});

test('admin API: view usage, change limits (validated), reset only with confirm', async () => {
  const up = await startUpstream(); const a = await boot(up);
  const c = a.client(); await c.patient();
  let r = await a.admin('/admin/usage'); let j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.status, 'active'); assert.equal(j.totals.requests, 1);
  assert.equal(j.limits.globalTokens, 1000000); assert.equal(j.limits.userTokens, 50000); assert.equal(j.limits.globalCostUsd, 10);
  assert.ok(!JSON.stringify(j).includes('"sk"'), 'no API key in output');

  r = await a.admin('/admin/limits', { userTokens: 1234, globalCostUsd: 2.5 });
  assert.equal(r.status, 200); assert.equal((await r.json()).limits.userTokens, 1234);
  assert.equal(JSON.parse(fs.readFileSync(path.join(a.dataDir, 'limits.json'), 'utf8')).globalCostUsd, 2.5, 'persisted to disk');
  for (const bad of [{ userTokens: -1 }, { userTokens: 'lots' }, { globalCostUsd: 0 }, { nope: 1 }, { pricing: { 'x': { input: 'a', output: 1 } } }, JSON.parse('{"pricing":{"__proto__":{"input":1,"output":1}}}'), []]) {
    assert.equal((await a.admin('/admin/limits', bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await a.admin('/admin/reset', { scope: 'all' })).status, 400, 'confirm required');
  assert.equal((await a.admin('/admin/reset', { scope: 'user', userId: 'nope', confirm: true })).status, 404);
  const uid = (await (await a.admin('/admin/usage')).json()).topUsers[0].userId;
  assert.equal((await a.admin('/admin/reset', { scope: 'user', userId: uid, confirm: true })).status, 200);
  assert.equal((await (await a.admin('/admin/usage')).json()).totals.requests, 1, 'user reset keeps global spend history');
  assert.equal((await a.admin('/admin/reset', { scope: 'all', confirm: true })).status, 200);
  assert.equal((await (await a.admin('/admin/usage')).json()).totals.tokens, 0);
  await a.close(); up.server.closeAllConnections(); up.server.close();
});

test('secrets: the API key, admin token and cookie secret never reach responses or static files', async () => {
  const up = await startUpstream(); const a = await boot(up);
  const secret = fs.readFileSync(path.join(a.dataDir, 'secret.key'), 'utf8').trim();
  for (const p of ['/', '/app.js', '/ai.js', '/shared.js', '/api/health', '/data/limits.json', '/data/secret.key', '/usage.js', '/.env', '/../data/secret.key']) {
    const r = await fetch(a.base + p); const t = await r.text();
    assert.ok(!t.includes(ADMIN) && !t.includes(secret), p);
  }
  assert.equal((await fetch(a.base + '/data/secret.key')).status, 404);
  assert.equal((await fetch(a.base + '/usage.js')).status, 404);
  assert.equal(fs.statSync(path.join(a.dataDir, 'secret.key')).mode & 0o077, 0, 'secret.key is owner-only');
  assert.equal(fs.statSync(path.join(a.dataDir, 'usage.json')).mode & 0o077, 0, 'usage.json is owner-only');
  await a.close(); up.server.closeAllConnections(); up.server.close();
});

test('tracker unit: release/settle are idempotent', () => {
  const t = new UsageTracker({ dir: tmp() });
  const g = t.reserve({ userId: 'u', ip: '1.1.1.1', model: 'claude-haiku-5-5', system: 'sys', messages: [{ role: 'user', content: 'hi' }], maxTokens: 100 });
  assert.ok(g.ok);
  t.settle(g.r, { input_tokens: 10, output_tokens: 5 }); t.settle(g.r, { input_tokens: 999, output_tokens: 999 }); t.release(g.r);
  assert.equal(t.snapshot().totals.tokens, 15); assert.equal(t.snapshot().inFlight.tokens, 0);
});
