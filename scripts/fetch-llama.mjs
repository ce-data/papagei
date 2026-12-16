// Puts llama.cpp's server into vendor/llama.cpp: the official release archive named in src/local-llm.js,
// checked against its pinned checksum, reduced to what the server needs, plus the licence text.
// Run by the build; run it by hand (npm run fetch:llama) to use the built-in translation from a source checkout.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { RUNTIME, BUNDLED, fetchRuntime } = require('../src/local-llm.js');

export async function fetchLlama() {
  const marker = path.join(BUNDLED, 'VERSION');
  if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === RUNTIME.version) return BUNDLED;
  await fetchRuntime(BUNDLED);
  const res = await fetch(RUNTIME.license);
  if (!res.ok) throw new Error(`licence text of llama.cpp: ${res.status}`);
  fs.writeFileSync(path.join(BUNDLED, 'LICENSE'), await res.text());
  fs.writeFileSync(marker, RUNTIME.version + '\n');
  return BUNDLED;
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) console.log(`llama.cpp ${RUNTIME.version} in ${await fetchLlama()}`);
