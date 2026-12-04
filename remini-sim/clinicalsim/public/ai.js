/* Client AI layer. One interface, two transports:
     'server' (default) – the deployed web app. Calls this server's /api endpoints; the API key never reaches the browser.
     'bridge'           – the claude.ai artifact build. Calls Claude through the artifact runtime's `sample` capability.
   The build script sets window.__AI_MODE = 'bridge' for the artifact. */
const AI_MODE = (typeof window !== 'undefined' && window.__AI_MODE) || 'server';

const ERROR_COPY = {
  unavailable: AI_MODE === 'bridge'
    ? "The AI connection isn't available in this view. Open this page inside claude.ai rather than as a standalone link."
    : "The AI service isn't set up on this server yet. Ask the administrator to add the API key.",
  not_granted: "Claude access wasn't allowed for this page. Reload and choose Allow when prompted.",
  sampling_disabled: "Claude isn't available for this account or organization.",
  not_declared: "This page no longer has permission to use Claude.",
  capability_disabled: "Claude is switched off in this view.",
  rate_limited: "Too many requests, or a usage limit was reached. Wait a moment, then retry.",
  daily_cap: "The daily practice limit has been reached. Please try again tomorrow.",
  usage_limit: "This prototype has reached its overall usage limit, so practice sessions are paused. Please contact the administrator.",
  user_limit: "You've reached your personal usage limit for this prototype. Please contact the administrator if you need more.",
  session_expired: "Your session expired. Sign in again, then retry.",
  upstream_error: "The connection to the AI service dropped. Retry in a moment.",
  network: "Couldn't reach the server. Check your connection, then retry.",
  empty_completion: "The AI returned an empty reply. Retry.",
  bad_response: "The AI returned something unexpected. Retry.",
  refused: "The AI declined that input. Try rephrasing.",
  invalid_request: "That request couldn't be processed. Try restarting the conversation."
};
const RETRYABLE = ['upstream_error', 'rate_limited', 'empty_completion', 'session_expired', 'refused', 'network', 'bad_response'];

function errCode(e) { return (e && (e.code || e.name)) || 'unknown'; }
function errorCopy(e) { return ERROR_COPY[errCode(e)] || "Something unexpected went wrong. Retry, or reload the page."; }

/* ---------- bridge transport (claude.ai artifact) ---------- */
let _sampleApi = null;
async function getSample() {
  if (_sampleApi) return _sampleApi;
  const api = (window.claude && window.claude.use) ? await window.claude.use('sample') : null;
  if (!api) throw { code: 'unavailable', message: 'sample capability not available in this view' };
  _sampleApi = api;
  return api;
}
const BRIDGE_OPTS = { cache: false, modelTier: 'quick' };

/* ---------- server transport ---------- */
async function serverFetch(path, body) {
  let res;
  try {
    res = await fetch(path, body === undefined
      ? { method: 'GET' }
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  } catch (e) {
    throw { code: 'network', message: String(e && e.message || e) };
  }
  let data = null;
  try { data = await res.json(); } catch (_) {}
  if (!res.ok) {
    const err = (data && data.error) || {};
    throw {
      code: err.code || (res.status === 429 ? 'rate_limited' : res.status >= 500 ? 'upstream_error' : 'unknown'),
      message: err.message || ('HTTP ' + res.status)
    };
  }
  return data;
}

/* ---------- public interface ---------- */
const AI = {
  mode: AI_MODE,

  /* Resolves if the AI is reachable/configured, otherwise throws {code,message}. */
  async ready() {
    if (AI_MODE === 'bridge') { await getSample(); return; }
    const data = await serverFetch('/api/health');
    if (!data || !data.aiConfigured) throw { code: 'unavailable', message: 'server has no API key configured' };
    if (data.available === false) throw { code: 'usage_limit', message: 'global usage limit reached' };
  },

  /* history: [{role:'user'|'assistant', content}] ending with a user turn. Returns the patient's reply text. */
  async patientReply(stageKey, history) {
    if (AI_MODE === 'bridge') {
      const cfg = STAGES[stageKey];
      const api = await getSample();
      const res = await api([
        { role: 'user', content: cfg.system + '\n\nBegin. Stay in character.' },
        { role: 'assistant', content: cfg.greeting },
        ...history
      ], BRIDGE_OPTS);
      return res.text;
    }
    const data = await serverFetch('/api/patient', { stage: stageKey, history: history });
    return data.text;
  },

  /* Returns {type:'good'|'caution'|'redirect', text}. */
  async feedback(stageKey, text) {
    if (AI_MODE === 'bridge') {
      const api = await getSample();
      const obj = await api.json(buildFeedbackPrompt(stageKey, text), BRIDGE_OPTS);
      const fb = normalizeFeedback(obj);
      if (!fb) throw { code: 'bad_response', message: 'unusable feedback object' };
      return fb;
    }
    const data = await serverFetch('/api/feedback', { stage: stageKey, text: text });
    return { type: FEEDBACK[data.type] ? data.type : 'good', text: String(data.text || '') };
  }
};
