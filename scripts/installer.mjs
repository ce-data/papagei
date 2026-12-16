// Builds dist/<version>/Papagei-<version>-setup.exe from the packaged folder with Inno Setup 6.7 or later
// (installer/papagei.iss). Run after "npm run build" and after signing Papagei.exe.
// PAPAGEI_SIGN_SCRIPT = path of a PowerShell script that signs the files given as arguments: Inno Setup calls
// it for the setup and its uninstaller. Without it the setup is built unsigned.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.join(import.meta.dirname, '..');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const exe = path.join(root, 'dist', version, 'Papagei-win32-x64', 'Papagei.exe');
if (!fs.existsSync(exe)) throw new Error(`${exe} is missing: run "npm run build" first`);

const iscc = [
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Inno Setup 6', 'ISCC.exe'),
  'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
  'C:\\Program Files\\Inno Setup 6\\ISCC.exe',
].find((file) => fs.existsSync(file));
if (!iscc) throw new Error('Inno Setup 6 (ISCC.exe) not found');

const args = ['/Q', `/DAppVersion=${version}`];
const sign = process.env.PAPAGEI_SIGN_SCRIPT;
if (sign) args.push(`/Scedata=pwsh -NoProfile -File $q${sign}$q $f`);
else {
  args.push('/DSkipSign');
  console.log('PAPAGEI_SIGN_SCRIPT is not set: the setup is NOT signed');
}
args.push(path.join(root, 'installer', 'papagei.iss'));
const run = spawnSync(iscc, args, { stdio: 'inherit' });
if (run.status !== 0) throw new Error(`ISCC failed (${run.status})`);
console.log(`built ${path.join(root, 'dist', version, `Papagei-${version}-setup.exe`)}`);
