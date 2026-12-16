// Rebuilds src/catalog.json from Handy's model catalog (the curated speech models of transcribe.cpp).
// usage: node scripts/update-catalog.js [path-or-url of Handy's catalog.json]
'use strict';
const fs = require('fs');
const path = require('path');
const SOURCE = process.argv[2] || 'https://raw.githubusercontent.com/cjpais/Handy/main/src-tauri/src/catalog/catalog.json';

(async () => {
  const raw = /^https?:/.test(SOURCE) ? await (await fetch(SOURCE)).text() : fs.readFileSync(SOURCE, 'utf8');
  const cat = JSON.parse(raw);
  const models = cat.models
    .filter((m) => m.role === 'asr' && m.curated)
    .map((m) => {
      const file = m.files[m.quant];
      const acc = (cat.results[m.id] || {}).accuracy || {};
      const perf = (cat.results[m.id] || {}).performance || {};
      const err = (l) => (acc[l] ? acc[l].error : null);
      return {
        id: m.id,
        name: m.name,
        description: m.description,
        languages: m.languages,
        streaming: !!m.capabilities.streaming,
        repository: m.repository,
        revision: m.revision,
        quant: m.quant,
        filename: file.filename,
        size: file.size,
        sha256: file.sha256,
        errorPercent: { de: err('de'), en: err('en'), pl: err('pl'), fr: err('fr') },
        speed: { cpu: perf.cpu || null, gpu: perf.accelerated || null },
      };
    });
  const out = { source: 'Handy catalog (github.com/cjpais/Handy), transcribe.cpp ' + cat.transcribeCpp, generated: new Date().toISOString().slice(0, 10), models };
  fs.writeFileSync(path.join(__dirname, '..', 'src', 'catalog.json'), JSON.stringify(out, null, 1) + '\n');
  console.log(`${models.length} models written`);
})();
