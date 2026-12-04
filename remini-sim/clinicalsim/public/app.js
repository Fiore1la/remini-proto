let currentStage = null, conversationHistory = [], guidedCount = 0, busy = false;

/* Saved sessions: browser storage, private to this viewer */
let transcript = [], currentSessionId = null, restoring = false, epoch = 0, confirmDeleteId = null;
const STORE_KEY = 'clinicalsim:sessions:v1';
const MAX_SAVED = 50;
let storageOK = false;
try { const k = 'clinicalsim:probe'; localStorage.setItem(k, '1'); localStorage.removeItem(k); storageOK = true; } catch (_) { storageOK = false; }

function rec(ev) { if (!restoring) transcript.push(ev); }

function readSessions() {
  if (!storageOK) return [];
  try {
    const raw = localStorage.getItem(STORE_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(arr)) return [];
    return arr.filter(s => s && typeof s.id === 'string' && /^[a-z0-9]+$/.test(s.id) && STAGES[s.stage] &&
      Array.isArray(s.history) && Array.isArray(s.transcript) && typeof s.savedAt === 'number');
  } catch (_) { return []; }
}
function writeSessions(list) {
  if (!storageOK) return false;
  try {
    list.sort((a, b) => b.savedAt - a.savedAt);
    localStorage.setItem(STORE_KEY, JSON.stringify(list.slice(0, MAX_SAVED)));
    return true;
  } catch (_) { return false; }
}

function setSaveStatus(msg, kind) {
  const el = document.getElementById('save-status');
  if (!el) return;
  el.textContent = msg;
  el.className = 'save-status' + (kind ? ' ' + kind : '');
}
function updateSaveButton() {
  const b = document.getElementById('save-btn');
  if (b) b.textContent = currentSessionId ? 'Save changes' : 'Save session';
}

function saveSession() {
  if (!currentStage) return;
  if (!conversationHistory.some(m => m.role === 'user')) { setSaveStatus('Send a response first, then save.', ''); return; }
  if (!storageOK) { setSaveStatus('Saving isn’t available in this view.', 'err'); return; }
  const list = readSessions();
  const now = Date.now();
  let r = currentSessionId ? list.find(s => s.id === currentSessionId) : null;
  if (!r) {
    r = { id: 's' + now.toString(36) + Math.random().toString(36).slice(2, 6), createdAt: now };
    list.push(r);
  }
  Object.assign(r, { stage: currentStage, savedAt: now, guidedCount: guidedCount,
    history: conversationHistory.slice(), transcript: transcript.slice() });
  if (!writeSessions(list)) { setSaveStatus('Couldn’t save. Browser storage is full or blocked.', 'err'); return; }
  currentSessionId = r.id;
  updateSaveButton();
  refreshSavedCounts();
  const t = new Date(now).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  setSaveStatus('Saved at ' + t + ' · find it under Saved sessions', 'ok');
}

function refreshSavedCounts() {
  const n = readSessions().length;
  ['saved-count', 'saved-count-side'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = n;
    el.classList.toggle('show', n > 0);
  });
}

function fmtDate(ts) {
  return new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function showSaved() {
  confirmDeleteId = null;
  document.getElementById('content-view').classList.add('hidden');
  document.getElementById('practice-view').classList.add('hidden');
  document.getElementById('saved-view').classList.remove('hidden');
  document.getElementById('content-header-wrap').style.display = '';
  document.querySelectorAll('.sidebar-item').forEach(el => el.classList.remove('active'));
  document.getElementById('nav-saved').classList.add('active');
  document.getElementById('nav-context').textContent = 'Saved sessions';
  setTabActive(4);
  renderSaved();
}

function renderSaved() {
  const host = document.getElementById('saved-list');
  if (!storageOK) {
    host.innerHTML = `<div class="saved-empty"><h3>Saving isn’t available here</h3><p>This view blocks browser storage, so sessions can’t be saved or loaded. Open the page inside claude.ai and try again.</p></div>`;
    return;
  }
  const list = readSessions();
  if (!list.length) {
    host.innerHTML = `<div class="saved-empty"><h3>No saved sessions yet</h3><p>During any practice session, choose Save session. It will appear here so you can pick up where you left off.</p><button class="resume-btn" onclick="showContent()">Go to module overview</button></div>`;
    return;
  }
  host.innerHTML = '<div class="saved-list">' + list.map(s => {
    const cfg = STAGES[s.stage];
    const exchanges = s.history.filter(m => m && m.role === 'user').length;
    const lastUser = [...s.history].reverse().find(m => m && m.role === 'user' && typeof m.content === 'string');
    const n = Math.max(0, Math.min(Number(s.guidedCount) || 0, cfg.options.length));
    const phase = n < cfg.options.length ? `Guided phase · ${n} of ${cfg.options.length} turns` : 'Free response phase';
    const preview = lastUser ? `Your last response: “${escapeHtml(lastUser.content)}”` : '';
    const confirming = confirmDeleteId === s.id;
    return `<div class="saved-card ${s.stage}">
      <div class="saved-main">
        <div class="saved-top"><span class="stage-pill ${cfg.pillClass}">${cfg.label}</span><span class="saved-date">Saved ${escapeHtml(fmtDate(s.savedAt))}</span></div>
        <div class="saved-preview">${preview}</div>
        ${confirming ? '<div class="saved-meta warn">Delete this saved session? This can’t be undone.</div>'
                     : `<div class="saved-meta">${exchanges} ${exchanges === 1 ? 'response' : 'responses'} · ${phase}</div>`}
      </div>
      <div class="saved-actions">${confirming
        ? `<button class="ghost-btn danger" onclick="deleteSession('${s.id}')">Delete</button><button class="ghost-btn" onclick="cancelDelete()">Cancel</button>`
        : `<button class="resume-btn" onclick="resumeSession('${s.id}')">Resume</button><button class="ghost-btn" onclick="askDelete('${s.id}')">Delete</button>`}</div>
    </div>`;
  }).join('') + '</div>';
}

function askDelete(id) { confirmDeleteId = id; renderSaved(); }
function cancelDelete() { confirmDeleteId = null; renderSaved(); }
function deleteSession(id) {
  writeSessions(readSessions().filter(s => s.id !== id));
  if (currentSessionId === id) { currentSessionId = null; updateSaveButton(); }
  confirmDeleteId = null;
  refreshSavedCounts();
  renderSaved();
}

function appendResumeNotice() {
  const msgs = document.getElementById('messages');
  const div = document.createElement('div');
  div.className = 'error-notice';
  div.innerHTML = 'This session was saved before the patient replied.<br><button onclick="retryPatient(this)">Get reply</button>';
  msgs.appendChild(div); msgs.scrollTop = msgs.scrollHeight;
}

function resumeSession(id) {
  const r = readSessions().find(s => s.id === id);
  if (!r) { renderSaved(); return; }
  setupPracticeUI(r.stage);
  resetConversationState();
  const cfg = STAGES[r.stage];
  conversationHistory = r.history
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map(m => ({ role: m.role, content: m.content }));
  guidedCount = Math.max(0, Math.min(Number(r.guidedCount) || 0, cfg.options.length));
  currentSessionId = r.id;

  const rebuilt = [];
  let unlocked = false;
  restoring = true;
  r.transcript.forEach(ev => {
    if (!ev || typeof ev !== 'object') return;
    if (ev.k === 'u') { appendUserMsg(String(ev.t)); rebuilt.push({ k: 'u', t: String(ev.t) }); }
    else if (ev.k === 'p') { appendPatientMsg(String(ev.t)); rebuilt.push({ k: 'p', t: String(ev.t) }); }
    else if (ev.k === 'f' && FEEDBACK[ev.q]) { appendFeedbackCustom(ev.q, String(ev.t)); rebuilt.push({ k: 'f', q: ev.q, t: String(ev.t) }); }
    else if (ev.k === 'fs') { appendFeedbackSkipped(String(ev.t)); rebuilt.push({ k: 'fs', t: String(ev.t) }); }
    else if (ev.k === 'unlock') { renderUnlockNotice(); rebuilt.push({ k: 'unlock' }); unlocked = true; }
  });
  restoring = false;
  transcript = rebuilt;

  updateSaveButton();
  if (unlocked) document.getElementById('input-row').classList.remove('hidden');
  const last = conversationHistory[conversationHistory.length - 1];
  if (last && last.role === 'user') {
    pendingAdvance = unlocked ? null : advanceGuided;
    appendResumeNotice();
  } else if (!unlocked) {
    if (guidedCount < cfg.options.length) showOptions(guidedCount); else unlockFreeText();
  }
  setSaveStatus('Resumed from ' + fmtDate(r.savedAt), '');
}

function toggleUnit(id, row) {
  const body = document.getElementById(id);
  const isOpen = body.classList.contains('open');
  document.querySelectorAll('.unit-body').forEach(b => b.classList.remove('open'));
  document.querySelectorAll('.unit-row').forEach(r => r.classList.remove('open'));
  if (!isOpen) { body.classList.add('open'); row.classList.add('open'); }
}

function setTabActive(idx) {
  document.querySelectorAll('.tab-item').forEach((t, i) => {
    t.classList.toggle('active', i === idx);
  });
}

function showContent() {
  document.getElementById('content-view').classList.remove('hidden');
  document.getElementById('saved-view').classList.add('hidden');
  document.getElementById('practice-view').classList.add('hidden');
  document.getElementById('content-header-wrap').style.display = '';
  document.querySelectorAll('.sidebar-item').forEach(el => el.classList.remove('active'));
  document.getElementById('nav-overview').classList.add('active');
  document.getElementById('nav-context').textContent = 'Module 1 — Reminiscence Therapy';
  setTabActive(0);
}

function setupPracticeUI(stage) {
  currentStage = stage;
  const cfg = STAGES[stage];
  const idx = { early: 1, moderate: 2, late: 3 }[stage];

  document.querySelectorAll('.sidebar-item').forEach(el => el.classList.remove('active'));
  document.getElementById('nav-' + stage).classList.add('active');
  document.getElementById('nav-context').textContent = cfg.label + ' practice';
  setTabActive(idx);

  document.getElementById('prac-title').textContent = 'Practice — ' + cfg.label;
  document.getElementById('prac-sub').textContent = 'Guided conversation · generalised patient voice';
  const pill = document.getElementById('prac-pill');
  pill.textContent = cfg.label;
  pill.className = 'stage-pill ' + cfg.pillClass;
  document.getElementById('scenario-strip').innerHTML = cfg.scenario;

  const refBody = document.getElementById('ref-panel-body');
  refBody.innerHTML = `<div class="ref-card">
    <div class="ref-card-title ${cfg.ref.stage}">Key techniques</div>
    ${cfg.ref.tips.map(t => `<div class="ref-line"><span>✓</span>${t}</div>`).join('')}
    ${cfg.ref.warns.map(w => `<div class="ref-warn"><span>△</span>${w}</div>`).join('')}
  </div>`;

  document.getElementById('content-view').classList.add('hidden');
  document.getElementById('saved-view').classList.add('hidden');
  document.getElementById('content-header-wrap').style.display = 'none';
  document.getElementById('practice-view').classList.remove('hidden');
}

function openPractice(stage) {
  setupPracticeUI(stage);
  restartSession();
}

function resetConversationState() {
  epoch++;
  conversationHistory = []; guidedCount = 0; busy = false; pendingAdvance = null;
  transcript = []; currentSessionId = null; restoring = false; thinkingEl = null;
  document.getElementById('messages').innerHTML = '';
  document.getElementById('input-row').classList.add('hidden');
  document.getElementById('sendBtn').disabled = false;
  setSaveStatus('', '');
  updateSaveButton();
}

function restartSession() {
  resetConversationState();
  if (currentStage) {
    appendPatientMsg(STAGES[currentStage].greeting);
    const ep = epoch;
    setTimeout(() => { if (ep === epoch) showOptions(0); }, 350);
  }
}

function showOptions(idx) {
  const cfg = STAGES[currentStage];
  if (idx >= cfg.options.length) { unlockFreeText(); return; }
  const msgs = document.getElementById('messages');
  const wrap = document.createElement('div');
  wrap.className = 'options-wrap'; wrap.id = 'opts-' + idx;
  wrap.innerHTML = `<div class="options-label">Choose a response</div><div class="options-list">${
    cfg.options[idx].map((o, i) =>
      `<button class="option-btn" onclick="selectOpt(${idx},${i})">${escapeHtml(o.text)}</button>`
    ).join('')
  }</div>`;
  msgs.appendChild(wrap); msgs.scrollTop = msgs.scrollHeight;
}

let pendingAdvance = null;

async function patientTurn() {
  const ep = epoch;
  busy = true; showThinking();
  try {
    const reply = await AI.patientReply(currentStage, conversationHistory);
    if (ep !== epoch) return false;
    hideThinking();
    conversationHistory.push({ role: 'assistant', content: reply });
    appendPatientMsg(reply);
    busy = false;
    return true;
  } catch (e) {
    if (ep !== epoch) return false;
    hideThinking();
    appendErrorNotice(e);
    busy = false;
    return false;
  }
}

async function retryPatient(btn) {
  if (busy) return;
  const notice = btn.closest('.error-notice');
  if (notice) notice.remove();
  const ok = await patientTurn();
  if (ok && pendingAdvance) { const f = pendingAdvance; pendingAdvance = null; f(); }
  document.getElementById('sendBtn').disabled = false;
}

function advanceGuided() {
  const cfg = STAGES[currentStage];
  const ep = epoch;
  if (guidedCount < cfg.options.length) setTimeout(() => { if (ep === epoch) showOptions(guidedCount); }, 300);
  else setTimeout(() => { if (ep === epoch) unlockFreeText(); }, 300);
}

async function selectOpt(idx, i) {
  if (busy) return;
  const cfg = STAGES[currentStage];
  const opt = cfg.options[idx][i];
  const row = document.getElementById('opts-' + idx);
  if (row) row.remove();
  appendUserMsg(opt.text);
  conversationHistory.push({ role: 'user', content: opt.text });
  appendFeedbackCanned(opt.quality);
  guidedCount++;
  pendingAdvance = advanceGuided;
  const ok = await patientTurn();
  if (ok) { pendingAdvance = null; advanceGuided(); }
}

function appendErrorNotice(e) {
  const msgs = document.getElementById('messages');
  const div = document.createElement('div');
  div.className = 'error-notice';
  const code = errCode(e);
  const canRetry = RETRYABLE.includes(code) || !ERROR_COPY[code];
  div.innerHTML = escapeHtml(errorCopy(e)) +
    '<span class="err-code">code: ' + escapeHtml(String(code)) + (e && e.message ? ' — ' + escapeHtml(String(e.message)).slice(0, 160) : '') + '</span>' +
    (canRetry ? '<button onclick="retryPatient(this)">Retry</button>' : '');
  msgs.appendChild(div); msgs.scrollTop = msgs.scrollHeight;
}

function renderUnlockNotice() {
  const msgs = document.getElementById('messages');
  const el = document.createElement('div');
  el.className = 'unlock-notice';
  el.textContent = 'Guided phase complete — continue in your own words';
  msgs.appendChild(el); msgs.scrollTop = msgs.scrollHeight;
}
function unlockFreeText() {
  rec({ k: 'unlock' });
  renderUnlockNotice();
  document.getElementById('input-row').classList.remove('hidden');
}

async function sendFreeText() {
  const input = document.getElementById('userInput');
  const text = input.value.trim();
  if (!text || busy) return;
  input.value = ''; autoResize(input);
  appendUserMsg(text);
  conversationHistory.push({ role: 'user', content: text });
  busy = true; document.getElementById('sendBtn').disabled = true;
  const ep = epoch;

  try {
    const fb = await AI.feedback(currentStage, text);
    if (ep !== epoch) return;
    appendFeedbackCustom(fb.type, fb.text);
  } catch (e) {
    if (ep !== epoch) return;
    appendFeedbackSkipped('Feedback unavailable for this response (' + errCode(e) + ')');
  }

  pendingAdvance = null;
  await patientTurn();
  if (ep !== epoch) return;
  busy = false; document.getElementById('sendBtn').disabled = false;
}

function appendFeedbackSkipped(text) {
  rec({ k: 'fs', t: text });
  const msgs = document.getElementById('messages');
  const el = document.createElement('div');
  el.className = 'fb-skipped';
  el.textContent = text;
  msgs.appendChild(el); msgs.scrollTop = msgs.scrollHeight;
}

function appendFeedbackCanned(q) {
  const pool = FEEDBACK[q].pool;
  appendFeedbackCustom(q, pool[Math.floor(Math.random()*pool.length)]);
}
function appendFeedbackCustom(q, text) {
  rec({ k: 'f', q: q, t: text });
  const msgs = document.getElementById('messages');
  const fb = FEEDBACK[q];
  const div = document.createElement('div');
  div.className = 'feedback-row ' + q;
  div.innerHTML = `<span class="feedback-icon">${fb.icon}</span><div><span class="feedback-label">${fb.label}</span>${escapeHtml(text)}</div>`;
  msgs.appendChild(div); msgs.scrollTop = msgs.scrollHeight;
}
function appendUserMsg(text) {
  rec({ k: 'u', t: text });
  const msgs = document.getElementById('messages');
  const div = document.createElement('div');
  div.className = 'msg user';
  div.innerHTML = `<div class="msg-avatar">NS</div><div class="msg-inner"><div class="msg-name">You</div><div class="bubble">${escapeHtml(text)}</div></div>`;
  msgs.appendChild(div); msgs.scrollTop = msgs.scrollHeight;
}
function appendPatientMsg(text) {
  rec({ k: 'p', t: text });
  const msgs = document.getElementById('messages');
  const div = document.createElement('div');
  div.className = 'msg patient';
  div.innerHTML = `<div class="msg-avatar">PT</div><div class="msg-inner"><div class="msg-name">Patient</div><div class="bubble">${escapeHtml(text)}</div></div>`;
  msgs.appendChild(div); msgs.scrollTop = msgs.scrollHeight;
}
let thinkingEl = null;
function showThinking() {
  const msgs = document.getElementById('messages');
  thinkingEl = document.createElement('div');
  thinkingEl.className = 'msg patient';
  const col = currentStage ? `var(--${currentStage})` : 'var(--accent)';
  thinkingEl.innerHTML = `<div class="msg-avatar">PT</div><div class="msg-inner"><div class="msg-name">Patient</div><div class="bubble"><div class="thinking"><div class="dot" style="background:${col}"></div><div class="dot" style="background:${col}"></div><div class="dot" style="background:${col}"></div></div></div></div>`;
  msgs.appendChild(thinkingEl); msgs.scrollTop = msgs.scrollHeight;
}
function hideThinking() { if (thinkingEl) { thinkingEl.remove(); thinkingEl = null; } }
function escapeHtml(t) { return t.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/\n/g,'<br>'); }
function autoResize(el) { el.style.height='auto'; el.style.height=Math.min(el.scrollHeight,96)+'px'; }
function handleKey(e) { if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();sendFreeText();} }
async function checkAI() {
  const banner = document.getElementById('ai-banner');
  try { await AI.ready(); banner.classList.remove('show'); }
  catch (e) { banner.textContent = errorCopy(e); banner.classList.add('show'); }
}

showContent();
checkAI();
refreshSavedCounts();
