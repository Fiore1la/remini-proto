'use strict';
/* Makes one tiny live call per configured model, so you can confirm the key and model names work
   before deploying. Usage: npm run check:ai   (needs ANTHROPIC_API_KEY in .env or the environment) */
const { defaultConfig, callClaude } = require('../server.js');

(async () => {
  const cfg = defaultConfig();
  if (!cfg.apiKey) {
    console.error('ANTHROPIC_API_KEY is not set. Copy .env.example to .env and add your key.');
    process.exit(1);
  }
  for (const [label, model] of [['patient', cfg.patientModel], ['feedback', cfg.feedbackModel]]) {
    try {
      const text = await callClaude(cfg, {
        model, system: 'Reply with the single word OK.', messages: [{ role: 'user', content: 'ping' }], maxTokens: 10
      });
      console.log('PASS  ' + label.padEnd(9) + model + '  ->  ' + JSON.stringify(text));
    } catch (e) {
      console.log('FAIL  ' + label.padEnd(9) + model + '  ->  ' + (e.code || 'error') + ': ' + e.message);
      process.exitCode = 1;
    }
  }
})();
