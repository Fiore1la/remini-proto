# ClinicalSim

Chat-based practice for nursing students: communicating with older adults at early, moderate and late stages of dementia (reminiscence-therapy focus). Guided response options for the first three turns, then free-text with inline AI feedback, a clinical reference panel, and save/resume.

The patient voice is **generalised and fictional**. Never enter real patient information.

## Run locally
Requires Node 18+ (no npm dependencies).

    cp .env.example .env      # add ANTHROPIC_API_KEY
    npm run check:ai          # one tiny live call per model: confirms key + model names
    npm start                 # http://localhost:3000

## Environment variables
See `.env.example`: `ANTHROPIC_API_KEY`, `PATIENT_MODEL`, `FEEDBACK_MODEL`, `PORT`, `TRUST_PROXY`, `RATE_LIMIT_PER_MIN`, `DAILY_REQUEST_CAP`, `DATA_DIR`, `ADMIN_TOKEN`.

## Layout
- `public/` — front end (`index.html`, `styles.css`, `shared.js`, `ai.js`, `app.js`)
- `usage.js` — token/spend limiter (see below)
- `server.js` — static files + `/api/health`, `/api/patient`, `/api/feedback`. Persona prompts live server-side; the browser sends only a stage name and messages, never a prompt or model.
- `scripts/build-artifact.js` — inlines the front end into `dist/artifact.html` for claude.ai (bridge mode, no server).
- `test/` — `npm test` (API, fake upstream); `test/e2e/*.js` browser tests (need Playwright).

## Deploying
Any Node host (Render, Railway, Fly.io, etc.): start command `npm start`, set the env vars, set `TRUST_PROXY=1` behind a proxy, set `ADMIN_TOKEN`, and put `DATA_DIR` on a persistent disk. Use HTTPS.

## Usage limits (server-side, persistent)
Enforced by `usage.js` before every Anthropic call, so they cannot be bypassed from the browser. Whichever limit is hit first blocks further requests. **Nothing resets automatically.**

| Limit | Default | Blocks |
|---|---|---|
| Global tokens (input + output) | 1,000,000 | everyone |
| Global spend | $10 | everyone |
| Per user (anonymous signed cookie) | 50,000 tokens | that user |
| Per network address | 250,000 tokens (`0` = off) | that address (backstop for cleared cookies) |

How it counts: each request first **reserves its worst case** (estimated tokens for the persona prompt + the whole conversation history + the max reply size) against used + all in-flight requests, in one synchronous step, so parallel requests can't jointly overshoot. When the reply arrives, the reservation is replaced with the real `usage` numbers Anthropic returns. If the outcome is unknown (timeout, dropped connection, no usage in the reply) the worst case is charged; if Anthropic rejects the request outright, nothing is charged. Because of the reservation, a request is refused slightly *before* a limit is truly reached. If `limits.json` or `usage.json` is unreadable, or can't be written, AI requests are disabled (fail closed) and the files are never overwritten.

Spend is computed from per-model prices (USD per million tokens) in `limits.json`. The defaults are deliberately on the high side (Sonnet 3/15, Haiku 0.5/2.5; unlisted models 10/50) so the estimate stops early rather than late. **Set them to the exact figures from your Anthropic pricing page/invoice.**

### Where it's stored
`DATA_DIR` (default `./data`, git-ignored, files are owner-only): `limits.json`, `usage.json`, `secret.key`. **On a host with an ephemeral disk (e.g. Render free tier) these vanish on every redeploy and the counters restart from zero.** Mount a persistent disk and point `DATA_DIR` at it. Run a single server instance; counters aren't shared across instances.

### Changing limits (you, the admin)
Either edit `DATA_DIR/limits.json` (picked up within a request, no restart), or use the admin API. Set `ADMIN_TOKEN` (16+ random characters, e.g. `openssl rand -hex 32`) in the host's environment; without it the admin endpoints don't exist. Use HTTPS. Five wrong tokens from one address lock admin access for that address for 15 minutes.

    TOKEN=...; HOST=https://your-app.example.com
    curl -H "authorization: Bearer $TOKEN" $HOST/admin/usage                      # totals, remaining, top users
    curl -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
         -d '{"globalTokens":2000000,"userTokens":80000,"globalCostUsd":20}' $HOST/admin/limits
    curl -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
         -d '{"scope":"user","userId":"<id from /admin/usage>","confirm":true}' $HOST/admin/reset
    curl -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
         -d '{"scope":"all","confirm":true}' $HOST/admin/reset                    # zero everything

`limits` accepts any of `globalTokens`, `userTokens`, `ipTokens`, `globalCostUsd`, `pricing`, `fallbackPricing`. A per-user reset keeps that spend in the global totals (it really happened).

### What this does not do
- No logins: "user" means "browser". Clearing cookies gives a fresh 50,000, which is why the per-address and global caps exist. Several people on one network (a classroom) share the per-address cap, so raise `ipTokens` for that.
- It only covers traffic through this server. The claude.ai artifact version doesn't use it.
- The Anthropic Console limits are still the only hard stop on the account itself; this is an application-level guard.

## Privacy
The server logs only path, status and timing, never conversation text. Saved sessions live in each user's browser (`localStorage`) only. Conversations pass through your server to Anthropic, so check your institution's data policy.

## Updating the claude.ai artifact
`npm run build:artifact`, then republish `dist/artifact.html`.

## Known limitations
Feedback sees only the latest message; no end-of-session debrief; not yet responsive on narrow screens; no accounts or instructor view; clinical references should be verified before formal use.
