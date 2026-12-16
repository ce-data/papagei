// Checks that every app language has exactly the keys and placeholders of the English master.
'use strict';
const { LANGUAGES } = require('../src/i18n');

const holes = (text) => (text.match(/\{\w+\}/g) || []).sort().join(',');
let problems = 0;
for (const [lang, texts] of Object.entries(LANGUAGES)) {
  for (const key of Object.keys(LANGUAGES.en)) {
    if (!(key in texts)) problems += console.log(`${lang}: missing ${key}`) || 1;
    else if (holes(texts[key]) !== holes(LANGUAGES.en[key])) problems += console.log(`${lang}: placeholders differ in ${key}`) || 1;
  }
  for (const key of Object.keys(texts)) if (!(key in LANGUAGES.en)) problems += console.log(`${lang}: unknown key ${key}`) || 1;
}
console.log(problems ? `${problems} problem(s)` : `ok: ${Object.keys(LANGUAGES).join(', ')} with ${Object.keys(LANGUAGES.en).length} texts each`);
process.exit(problems ? 1 : 0);
