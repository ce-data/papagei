// usage: PAPAGEI_TRANSLATE_KEY=... node test/translate.js <target> <text>
// PAPAGEI_LLM_PROVIDER = tensorx (default) | anthropic | openai | local | custom, PAPAGEI_LLM_URL, PAPAGEI_LLM_MODEL
'use strict';
const { createTranslator } = require('../src/translate');
const [target = 'en', ...words] = process.argv.slice(2);
const provider = process.env.PAPAGEI_LLM_PROVIDER || 'tensorx';
const t = createTranslator(provider, {
  baseUrl: process.env.PAPAGEI_LLM_URL || (provider === 'openai' ? 'https://api.openai.com/v1' : 'https://api.tensorx.ai/v1'),
  apiKey: process.env.PAPAGEI_TRANSLATE_KEY,
  model: process.env.PAPAGEI_LLM_MODEL || (provider === 'anthropic' ? 'claude-sonnet-5-5' : provider === 'openai' && !process.env.PAPAGEI_LLM_URL ? 'gpt-5-mini' : 'deepseek/deepseek-v4.1-flash-1214'),
  target,
});
(async () => {
  for (let i = 0; i < 2; i++) {
    const t0 = Date.now();
    console.log(`${Date.now() - t0 >= 0 ? '' : ''}${await t.translate(words.join(' '))}  (${Date.now() - t0} ms)`);
  }
})().catch((e) => {
  console.error('failed:', e.message);
  process.exit(1);
});
