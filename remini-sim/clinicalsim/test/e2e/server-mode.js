'use strict';
/* Browser test of the real web app (server mode) against a fake Anthropic upstream. Needs Playwright. */
const http = require('http');
const { chromium } = require('playwright');
const os = require('os'), fs = require('fs'), path = require('path');
const { createServer } = require('../../server.js');
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
(async () => {
  const up = http.createServer((req, res) => {
    let b = ''; req.on('data', c => b += c); req.on('end', () => {
      const j = JSON.parse(b); const fb = String(j.system || '').startsWith('You respond only with a single JSON');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: fb ? '{"type":"good","text":"Server feedback."}' : 'Server patient reply.' }], stop_reason: 'end_turn' }));
    });
  });
  await new Promise(r => up.listen(0, r));
  const app = createServer({ apiKey: 'k', baseUrl: 'http://127.0.0.1:' + up.address().port, perMinute: 1000, dailyCap: 1000, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cs-e2e-')) });
  await new Promise(r => app.listen(0, r));
  const b = await chromium.launch(); const p = await b.newPage();
  const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://127.0.0.1:' + app.address().port + '/');
  await p.click('#nav-moderate');
  for (let i = 0; i < 3; i++) { await p.waitForSelector('.option-btn', { timeout: 8000 }); await p.locator('.option-btn').first().click(); await p.waitForTimeout(1200); }
  await p.waitForSelector('#input-row:not(.hidden)');
  await p.fill('#userInput', 'I am here with you.'); await p.click('#sendBtn');
  await p.waitForFunction(() => document.body.innerText.includes('Server feedback.'), null, { timeout: 8000 });
  ok(true, 'server mode: patient + inline feedback via /api');
  ok(!(await p.evaluate(() => document.body.innerText)).includes('unavailable'), 'no unavailable banner');
  ok(errs.length === 0, 'no page errors');
  await b.close(); app.close(); up.close(); process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
