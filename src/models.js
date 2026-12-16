// Catalog of downloadable local speech models and the downloader.
// Every file is pinned by size and, where known, SHA-256; a download that does not match is discarded.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');

const HF = 'https://huggingface.co';

const VAD = {
  id: 'silero-vad',
  files: [
    {
      name: 'silero_vad.onnx',
      url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx',
      size: 643854,
    },
  ],
};

// Speech models = the curated list of the Handy app (GGUF files for transcribe.cpp, hosted on Hugging Face
// under handy-computer, each pinned to a revision and SHA-256). Rebuild with scripts/update-catalog.js.
const MODELS = {};
for (const m of require('./catalog.json').models) {
  const mb = Math.round(m.size / 1e6);
  const langs = m.languages.length === 1 ? m.languages[0].toUpperCase() : `${m.languages.length} {languages}`;
  MODELS[m.id] = {
    label: `${m.name} (${langs}, ${mb >= 1000 ? (mb / 1000).toFixed(1) + ' GB' : mb + ' MB'})`,
    name: m.name,
    sizeText: mb >= 1000 ? (mb / 1000).toFixed(1) + ' GB' : mb + ' MB',
    description: m.description,
    kind: 'gguf',
    languages: m.languages,
    errorPercent: m.errorPercent,
    speed: m.speed,
    base: `${HF}/${m.repository}/resolve/${m.revision}/`,
    files: [{ name: m.filename, size: m.size, sha256: m.sha256 }],
  };
}

function modelDir(root, id) {
  return path.join(root, id);
}

function isInstalled(root, def) {
  return def.files.every((f) => {
    try {
      return fs.statSync(path.join(modelDir(root, def.id), f.name)).size === f.size;
    } catch {
      return false;
    }
  });
}

function withId(id) {
  if (id === VAD.id) return VAD;
  const def = MODELS[id];
  if (!def) throw new Error(`unknown model: ${id}`);
  return { id, ...def };
}

function list(root) {
  return Object.keys(MODELS).map((id) => {
    const def = withId(id);
    return { id, label: def.label, name: def.name, sizeText: def.sizeText, description: def.description, languages: def.languages, errorPercent: def.errorPercent, speed: def.speed, installed: isInstalled(root, def) };
  });
}

// Opens a download as a stream, following redirects. Node's https on purpose: its built-in fetch gets only
// about 5 MB/s from Hugging Face's file servers where this gets the full line speed (measured: 96 MB/s).
function openDownload(url, redirects = 6) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Papagei' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        const next = new URL(res.headers.location, url);
        if (next.protocol !== 'https:') return reject(new Error(`download redirected to an unencrypted address: ${url}`));
        return resolve(openDownload(next.href, redirects - 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`download failed (${res.statusCode}): ${url}`));
      }
      resolve(res);
    });
    // a connection that sends nothing for a minute is dead
    req.setTimeout(60000, () => req.destroy(new Error(`download stalled: ${url}`)));
    req.on('error', reject);
  });
}

async function downloadFile(url, dest, file, onBytes) {
  const part = `${dest}.part`;
  const body = await openDownload(url);
  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(part);
  let size = 0;
  try {
    for await (const chunk of body) {
      hash.update(chunk);
      size += chunk.length;
      onBytes(chunk.length);
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
    }
  } finally {
    await new Promise((r) => out.end(r));
  }
  const digest = hash.digest('hex');
  if (size !== file.size || (file.sha256 && digest !== file.sha256)) {
    fs.rmSync(part, { force: true });
    throw new Error(`${file.name}: size or checksum mismatch (got ${size} bytes, sha256 ${digest})`);
  }
  fs.renameSync(part, dest);
}

// Downloads every missing file of a model. onProgress(doneBytes, totalBytes).
async function download(root, id, onProgress = () => {}) {
  const def = withId(id);
  const dir = modelDir(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const total = def.files.reduce((s, f) => s + f.size, 0);
  let done = 0;
  for (const f of def.files) {
    const dest = path.join(dir, f.name);
    let have = -1;
    try {
      have = fs.statSync(dest).size;
    } catch {}
    if (have === f.size) {
      done += f.size;
      onProgress(done, total);
      continue;
    }
    await downloadFile(f.url || def.base + f.name, dest, f, (n) => {
      done += n;
      onProgress(done, total);
    });
  }
  return dir;
}

module.exports = { MODELS, VAD, list, download, downloadFile, isInstalled, modelDir, withId };
