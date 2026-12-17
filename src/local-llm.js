// Translation on this computer, without any service: a small language model run by llama.cpp's server
// (https://github.com/ggml-org/llama.cpp, MIT). The server comes with the program (vendor/llama.cpp, put there
// by scripts/fetch-llama.mjs from llama.cpp's official release, checksum pinned below); only the model is
// downloaded on demand from Hugging Face, checksum pinned too. A source checkout without the vendor folder
// downloads the server the same way. The server listens on 127.0.0.1 only, on a free port, behind a random key.
'use strict';
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { downloadFile } = require('./models');
const { Translator, LANGUAGE_NAMES } = require('./translate');

// llama.cpp release b13385 (2026-12-16), Windows x64, the build with the Vulkan backend: it uses a graphics
// card when there is one and the processor otherwise.
const RUNTIME = {
  version: 'b13385',
  base: 'https://github.com/ggml-org/llama.cpp/releases/download/b13385/',
  license: 'https://raw.githubusercontent.com/ggml-org/llama.cpp/b13385/LICENSE',
  zip: { name: 'llama-b13385-bin-win-vulkan-x64.zip', size: 30794111, sha256: 'ac22c05456292832788abea7e6f904e540d4dd3051be223dee4287c86ba3916e' },
  // what of the archive the server needs; the other tools in it stay out
  keep: (name) => name === 'llama-server.exe' || name === 'LICENSE-LLVM-OpenMP' || (/\.dll$/.test(name) && (!/-impl\.dll$/.test(name) || name === 'llama-server-impl.dll')),
};
const BUNDLED = path.join(__dirname, '..', 'vendor', 'llama.cpp');

// Translation models, each with the prompt it was trained on ('chat' = a general model, Papagei's own prompt).
// Measured 2026-12-16 on German <-> English call sentences (graphics card / 8 processor threads, per sentence):
// Hy-MT3 1.8B 80 ms / 0.8 s, Hy-MT3 7B 135 ms / 2.2 s (best wording), TranslateGemma 4B 100 ms / 1.3 s.
const LLM_MODELS = [
  {
    id: 'hy-mt3-1.8b',
    name: 'Hy-MT3 1.8B',
    sizeText: '1.3 GB',
    description: "Tencent's translation model, small size. The fastest; usable without a graphics card. Now and then a wrong word.",
    license: 'Apache-2.0',
    page: 'https://huggingface.co/tencent/Hy-MT3-1.8B',
    prompt: 'hy-mt',
    file: { name: 'Hy-MT3-1.8B-Q4_K_M.gguf', size: 1348432160, sha256: 'bae6e591103654ff43ef0de7d1492f6e6df1f955505f6bb2cc52e86fc399a942', url: 'https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF/resolve/main/Hy-MT3-1.8B-Q4_K_M.gguf' },
  },
  {
    id: 'hy-mt3-7b',
    name: 'Hy-MT3 7B',
    sizeText: '5.1 GB',
    description: "Tencent's translation model, large size. The best wording in both directions; wants a graphics card.",
    license: 'Apache-2.0',
    page: 'https://huggingface.co/tencent/Hy-MT3-7B',
    prompt: 'hy-mt',
    file: { name: 'Hy-MT3-7B-Q4_K_M.gguf', size: 5145531232, sha256: 'e08a5098918c6615e1a84fbe714637237bfdc832e17761bdde4bb65878eb17c9', url: 'https://huggingface.co/tencent/Hy-MT3-7B-GGUF/resolve/main/Hy-MT3-7B-Q4_K_M.gguf' },
  },
  {
    id: 'translategemma-4b',
    name: 'TranslateGemma 4B',
    sizeText: '2.5 GB',
    description: "Google's translation model on Gemma 3. Good wording; tends to reword sentences that already are in the target language.",
    license: 'Gemma Terms of Use',
    page: 'https://huggingface.co/google/translategemma-4b-it',
    prompt: 'gemma-translate',
    file: { name: 'translategemma-4b-it.Q4_K_M.gguf', size: 2489909760, sha256: '81200d03e843d2ec1ece6eeafe7d13cb6e5211e1fcd336ade55790b683a08330', url: 'https://huggingface.co/mradermacher/translategemma-4b-it-GGUF/resolve/main/translategemma-4b-it.Q4_K_M.gguf' },
  },
  // Models for the summary of a call (use: 'summary'): general chat models with room for a long transcript.
  // Measured 2026-12-17 on a German / English meeting of 730 words (graphics card / 8 processor threads):
  // Gemma 4 E4B 3 s / 21 s, Gemma 4 12B 5 s / 86 s, Qwen3.8 27B 9 s / not tried. Qwen3.5 4B invented details.
  {
    id: 'gemma-4-e4b',
    name: 'Gemma 4 E4B',
    use: 'summary',
    context: 16384,
    sizeText: '4.6 GB',
    description: "Google's small general model. Sound summaries, now and then a date left out; usable without a graphics card.",
    license: 'Apache-2.0',
    page: 'https://huggingface.co/google/gemma-4-E4B-it',
    prompt: 'chat',
    file: { name: 'gemma-4-E4B-it-Q4_0.gguf', size: 4590807392, sha256: 'a555b900214b477d8880e7832e0b8925e139b0159640036b09fe472b6f2097f2', url: 'https://huggingface.co/ggml-org/gemma-4-E4B-it-GGUF/resolve/main/gemma-4-E4B-it-Q4_0.gguf' },
  },
  {
    id: 'gemma-4-12b',
    name: 'Gemma 4 12B',
    use: 'summary',
    context: 16384,
    sizeText: '7.2 GB',
    description: "Google's mid-size general model. Complete and accurate summaries; wants a graphics card with 12 GB, takes minutes without one.",
    license: 'Apache-2.0',
    page: 'https://huggingface.co/google/gemma-4-12B-it',
    prompt: 'chat',
    file: { name: 'gemma-4-12B-it-Q4_0.gguf', size: 7219673216, sha256: '3712b9bd32cae83a22f67ee7a4466d8d7a4f21646ac8a07d19bf9418e8767a70', url: 'https://huggingface.co/ggml-org/gemma-4-12B-it-GGUF/resolve/main/gemma-4-12B-it-Q4_0.gguf' },
  },
  {
    id: 'qwen3.8-27b',
    name: 'Qwen3.8 27B',
    use: 'summary',
    context: 16384,
    sizeText: '19.4 GB',
    description: "Alibaba's large general model. The most complete summaries; only for a graphics card with 24 GB or more.",
    license: 'Apache-2.0',
    page: 'https://huggingface.co/Qwen/Qwen3.8-27B',
    prompt: 'chat',
    file: { name: 'Qwen3.8-27B-Q4_K_M.gguf', size: 19403678976, sha256: '53c76c79094c8f908c185c12a7b341454be014f18bf43f140c4589890657c8cb', url: 'https://huggingface.co/ggml-org/Qwen3.8-27B-GGUF/resolve/main/Qwen3.8-27B-Q4_K_M.gguf' },
  },
];

const byId = (id) => LLM_MODELS.find((m) => m.id === id);
const modelPath = (root, def) => path.join(root, 'llm', def.file.name);
const hasBundled = () => fs.existsSync(path.join(BUNDLED, 'llama-server.exe'));
const runtimeDir = (root) => (hasBundled() ? BUNDLED : path.join(root, 'llama.cpp', RUNTIME.version));
const serverExe = (root) => path.join(runtimeDir(root), 'llama-server.exe');
const supported = () => process.platform === 'win32' && process.arch === 'x64';

function isInstalled(root, def) {
  try {
    return fs.statSync(modelPath(root, def)).size === def.file.size;
  } catch {
    return false;
  }
}

function list(root) {
  return LLM_MODELS.map((m) => ({ id: m.id, name: m.name, sizeText: m.sizeText, license: m.license, description: m.description, page: m.page, use: m.use || 'translate', installed: isInstalled(root, m) }));
}

// Downloads the server's archive, checks it and unpacks what the server needs into dir.
async function fetchRuntime(dir, onBytes = () => {}) {
  const zip = dir + '.zip';
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  await downloadFile(RUNTIME.base + RUNTIME.zip.name, zip, RUNTIME.zip, onBytes);
  const tmp = dir + '.unpack';
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  // Windows ships a tar that reads zip files
  await new Promise((resolve, reject) => execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', zip, '-C', tmp], { windowsHide: true }, (err) => (err ? reject(err) : resolve())));
  if (!fs.existsSync(path.join(tmp, 'llama-server.exe'))) throw new Error('llama-server.exe is missing in the downloaded archive');
  for (const name of fs.readdirSync(tmp)) if (!RUNTIME.keep(name)) fs.rmSync(path.join(tmp, name), { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(tmp, dir);
  fs.rmSync(zip, { force: true });
}

// Only for a source checkout without vendor/llama.cpp: fetch the server into the model folder.
async function installRuntime(root, onBytes) {
  if (!fs.existsSync(serverExe(root))) await fetchRuntime(runtimeDir(root), onBytes);
}

// Model plus server. onProgress(done, total) counts the bytes of everything that still has to be loaded.
async function download(root, id, onProgress = () => {}) {
  if (!supported()) throw new Error('the built-in translation runs on Windows x64 only for now');
  const def = byId(id);
  if (!def) throw new Error(`unknown translation model ${id}`);
  const needModel = !isInstalled(root, def);
  const needRuntime = !fs.existsSync(serverExe(root));
  const total = (needModel ? def.file.size : 0) + (needRuntime ? RUNTIME.zip.size : 0);
  let done = 0;
  const count = (n) => onProgress((done += n), total);
  if (needRuntime) await installRuntime(root, count);
  if (needModel) {
    fs.mkdirSync(path.dirname(modelPath(root, def)), { recursive: true });
    await downloadFile(def.file.url, modelPath(root, def), def.file, count);
  }
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

// One server process with one model loaded.
class LlmServer {
  constructor(child, port, key, def, kind) {
    Object.assign(this, { child, port, key, def, kind });
    this.baseUrl = `http://127.0.0.1:${port}`;
  }

  stop() {
    try {
      this.child.kill();
    } catch {}
  }

  translator(target, sourceLanguage) {
    if (this.def.prompt === 'gemma-translate') return new GemmaTranslator(this, target, sourceLanguage);
    if (this.def.prompt === 'hy-mt') return new HyMtTranslator(this, target);
    return new Translator({ baseUrl: this.baseUrl + '/v1', apiKey: this.key, model: this.def.id, target, timeoutMs: 30000 });
  }
}

async function launch(root, def, kind) {
  const port = await freePort();
  const key = crypto.randomBytes(24).toString('hex');
  // speech recognition needs the processor too: leave it half of the cores
  const threads = Math.max(2, Math.min(8, Math.floor(os.cpus().length / 2)));
  const args = ['-m', modelPath(root, def), '--host', '127.0.0.1', '--port', String(port), '--api-key', key, '-c', String(def.context || 4096), '--parallel', '1', '--no-webui', '-t', String(threads), ...(kind === 'gpu' ? ['-ngl', '99'] : ['-ngl', '0', '--device', 'none'])];
  const child = spawn(serverExe(root), args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let tail = '';
  child.stderr.on('data', (d) => (tail = (tail + d).slice(-2000)));
  let exited = false;
  child.once('exit', () => (exited = true));
  child.once('error', () => (exited = true));
  const until = Date.now() + 180000;
  for (;;) {
    await new Promise((r) => setTimeout(r, 300));
    if (exited) throw new Error(`llama-server (${kind}) stopped while loading: ${tail.trim().split('\n').slice(-2).join(' ')}`);
    const ok = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false);
    if (ok) return new LlmServer(child, port, key, def, kind);
    if (Date.now() > until) {
      child.kill();
      throw new Error('the translation model took too long to load');
    }
  }
}

// Starts the server with the model: with the graphics card where that works, on the processor otherwise.
async function start(root, id) {
  const def = byId(id);
  if (!def || !isInstalled(root, def)) throw Object.assign(new Error(`translation model ${id} is not downloaded`), { code: 'missing' });
  await installRuntime(root);
  if (!(await hasGraphicsDevice(root))) return launch(root, def, 'cpu');
  try {
    return await launch(root, def, 'gpu');
  } catch {
    return launch(root, def, 'cpu');
  }
}

// Asks the server which graphics devices it could use ("  Vulkan0: NVIDIA ... (32187 MiB, ...)").
function hasGraphicsDevice(root) {
  return new Promise((resolve) => {
    execFile(serverExe(root), ['--list-devices'], { windowsHide: true, timeout: 20000 }, (_err, stdout, stderr) => resolve(/^\s+\S+: .+\(\d+ MiB/m.test(`${stdout}\n${stderr}`)));
  });
}

// TranslateGemma knows exactly one prompt. It names the source language; without a known one a neutral word
// in its place works as well (tested), so mixed-language calls need no language detection.
class GemmaTranslator {
  constructor(server, target, sourceLanguage) {
    this.server = server;
    this.target = [target, LANGUAGE_NAMES[target] || target];
    this.source = sourceLanguage && LANGUAGE_NAMES[sourceLanguage] ? [sourceLanguage, LANGUAGE_NAMES[sourceLanguage]] : ['auto', 'source-language'];
  }

  async translate(text) {
    const [s, sn] = this.source;
    const [t, tn] = this.target;
    const prompt =
      `<start_of_turn>user\nYou are a professional ${sn} (${s}) to ${tn} (${t}) translator. Your goal is to accurately convey the meaning and nuances of the original ${sn} text while adhering to ${tn} grammar, vocabulary, and cultural sensitivities.\n` +
      `Produce only the ${tn} translation, without any additional explanations or commentary. Please translate the following ${sn} text into ${tn}:\n\n\n${text}<end_of_turn>\n<start_of_turn>model\n`;
    const res = await fetch(this.server.baseUrl + '/completion', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.server.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, n_predict: 400, temperature: 0, stop: ['<end_of_turn>'] }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`local translation ${res.status}`);
    return String((await res.json()).content || '').trim();
  }
}

// Tencent's Hy-MT: one user message with its standard instruction, no system prompt, the sampling values its
// makers recommend. It needs no source language and (mostly) leaves a sentence that already is in the target
// language as it is.
class HyMtTranslator {
  constructor(server, target) {
    this.server = server;
    this.target = LANGUAGE_NAMES[target] || target;
  }

  // context = the lines before this one. Speech recognition cuts long sentences apart, and a half sentence
  // alone is easily misread ("aus dem Lager" became "from the camp"); the model's background form prevents that.
  async translate(text, context = []) {
    // Asked to hand back unchanged what already is in the target language. Measured 2026-12-17 on Hy-MT3 1.8B with
    // English lines: unchanged 2 of 18 without the sentence, 5 to 9 of 18 with it (background form). It helps, it does
    // not settle it: the caller still drops rewordings.
    const same = ` If the text is already in ${this.target}, output it exactly as it is, word for word.`;
    const content = context.length
      ? `[Background Information]\n${context.join('\n')}\n\nPlease translate the following text into ${this.target}, taking the provided background information into consideration.${same}\n\n[Source Text]\n${text}`
      : `Translate the following text into ${this.target}.${same} Note that you should only output the translated result without any additional explanation:\n\n${text}`;
    const res = await fetch(this.server.baseUrl + '/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.server.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content }], temperature: 0.7, top_p: 0.6, top_k: 20, repeat_penalty: 1.05, max_tokens: 400 }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`local translation ${res.status}`);
    const data = await res.json();
    return String((data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '').trim();
  }
}

module.exports = { LLM_MODELS, RUNTIME, BUNDLED, fetchRuntime, list, download, start, isInstalled, supported };
