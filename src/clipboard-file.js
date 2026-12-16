// Puts a file (not its text) on the clipboard, the way "Copy" in the file manager does, so that it can be
// pasted into a chat as an attachment. Electron's clipboard cannot do that; on Windows PowerShell can.
'use strict';
const { execFile } = require('child_process');
const path = require('path');

// resolves true when the file is on the clipboard, false when this system has no way for it
function copyFile(file) {
  if (process.platform !== 'win32') return Promise.resolve(false);
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve) => {
    // the path travels in the environment, so no quoting of odd file names is needed
    execFile(exe, ['-NoProfile', '-NonInteractive', '-Command', 'Set-Clipboard -LiteralPath $env:PAPAGEI_CLIP_FILE'], { env: { ...process.env, PAPAGEI_CLIP_FILE: file }, windowsHide: true, timeout: 15000 }, (err) => resolve(!err));
  });
}

module.exports = { copyFile };
