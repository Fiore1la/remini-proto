'use strict';
/* Browser regression test for dist/artifact.html (bridge mode) with a mocked window.claude.
   Needs Playwright (require('playwright')). Run: npm run build:artifact && node test/e2e/artifact-bridge.js */
const path = require('path');
const { chromium } = require('playwright');
const FILE = 'file://' + path.resolve(__dirname, '../../dist/artifact.html');
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };

const MOCK = `window.__calls=[];window.claude={use:async()=>{const api=async(input)=>{window.__calls.push(input);
 return {text:'Mock patient reply.'};};
 api.json=async(p)=>{window.__calls.push(p);return {type:'caution',text:'Mock feedback.'};};return api;}};`;

(async () => {
  const b = await chromium.launch();
  const p = await b.newPage();
  const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.addInitScript(MOCK);
  await p.goto(FILE);
  ok(await p.title() !== '', 'page loads');
  await p.click('#nav-early');
  await p.waitForSelector('#messages .msg, #messages [class*=bubble], #messages > *');
  await p.waitForSelector('.option-btn', { timeout: 5000 });
  ok(true, 'guided options appear after patient greeting/reply');
  for (let i = 0; i < 3; i++) {
    await p.waitForSelector('.option-btn:not([disabled])', { timeout: 8000 });
    await p.locator('.option-btn:not([disabled])').first().click();
    await p.waitForTimeout(1200);
  }
  await p.waitForSelector('#input-row:not(.hidden)', { timeout: 5000 });
  ok(true, 'free-text unlocks after 3 guided turns');
  await p.fill('#userInput', 'Tell me about your favourite song.');
  await p.click('#sendBtn');
  await p.waitForFunction(() => document.body.innerText.includes('Mock feedback.'), null, { timeout: 5000 });
  ok(true, 'inline AI feedback rendered in chat');
  ok(await p.evaluate(() => document.body.innerText.includes('Mock patient reply.')), 'patient reply rendered');
  await p.click('#save-btn');
  await p.waitForTimeout(300);
  const stored = await p.evaluate(() => JSON.parse(localStorage.getItem('clinicalsim:sessions:v1') || '[]'));
  ok(stored.length === 1, 'session saved to localStorage');
  await p.click('#nav-saved');
  await p.waitForSelector('.resume-btn');
  await p.click('.resume-btn');
  await p.waitForFunction(() => document.body.innerText.includes('Mock feedback.'));
  ok(true, 'resume restores transcript');
  await p.click('#save-btn'); await p.waitForTimeout(300);
  ok((await p.evaluate(() => JSON.parse(localStorage.getItem('clinicalsim:sessions:v1')).length)) === 1, 'resave updates, no duplicate');
  ok(await p.evaluate(() => window.__AI_MODE) === 'bridge', 'bridge mode flag set');
  ok(errs.length === 0, 'no page errors ' + errs.join('|'));
  await b.close();
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
