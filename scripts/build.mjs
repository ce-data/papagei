// Builds dist/<version>/Papagei-win32-x64 (Papagei.exe + resources). Sign Papagei.exe afterwards, then zip.
import { packager } from '@electron/packager';
import fs from 'node:fs';
import path from 'node:path';
import { fetchLlama } from './fetch-llama.mjs';

const root = path.join(import.meta.dirname, '..');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
await fetchLlama(); // the built-in translation's server travels with the program
const [out] = await packager({
  dir: root,
  name: 'Papagei',
  platform: 'win32',
  arch: 'x64',
  out: path.join(root, 'dist', version),
  overwrite: true,
  asar: false, // the speech engines load native libraries from node_modules
  icon: path.join(root, 'assets', 'icon.ico'),
  appVersion: version,
  appCopyright: 'Copyright (c) 2026 ce-data, Christian Erpelding',
  win32metadata: { CompanyName: 'ce-data', FileDescription: 'Papagei', ProductName: 'Papagei' },
  ignore: [/^\/(test|scripts|installer|dist|docs|\.git)($|\/)/, /\.log$/],
});
for (const f of ['LICENSE', 'README.md']) fs.copyFileSync(path.join(root, f), path.join(out, f));
console.log(`built ${out}`);
