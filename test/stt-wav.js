// Feeds a 16 kHz mono 16-bit WAV through the same pipeline the app uses, in real-time chunks or as fast as possible.
// usage: node test/stt-wav.js <file.wav> [<model id from src/catalog.json>|cloud] [--realtime]
'use strict';
const fs = require('fs');
const path = require('path');
const models = require('../src/models');
const { RATE, LocalEngine, CloudEngine, SpeakerStream } = require('../src/stt');

const root = path.join(process.env.APPDATA || '.', 'papagei', 'models');
const [file, engineId = 'parakeet-ultra'] = process.argv.slice(2);
const realtime = process.argv.includes('--realtime');

(async () => {
  let last = 0;
  const progress = (id) => (d, t) => {
    if (Date.now() - last > 2000) {
      last = Date.now();
      console.log(`downloading ${id}: ${Math.round((d / t) * 100)} %`);
    }
  };
  const vadDir = await models.download(root, 'silero-vad', progress('silero-vad'));
  let engine;
  if (engineId === 'cloud') {
    engine = new CloudEngine({
      baseUrl: process.env.PAPAGEI_STT_URL || 'https://api.tensorx.ai/v1',
      apiKey: process.env.PAPAGEI_STT_KEY,
      model: process.env.PAPAGEI_STT_MODEL || 'Systran/faster-whisper-large-v3',
    });
  } else {
    const dir = await models.download(root, engineId, progress(engineId));
    const t0 = Date.now();
    engine = await LocalEngine.load(models.withId(engineId), dir, { language: process.env.PAPAGEI_LANG || '', backend: process.env.PAPAGEI_BACKEND || 'auto' });
    console.log(`model loaded in ${Date.now() - t0} ms`);
  }

  const wav = fs.readFileSync(file);
  const dataAt = wav.indexOf('data', 12) + 8;
  if (wav.readUInt32LE(24) !== RATE || wav.readUInt16LE(22) !== 1) throw new Error('need 16 kHz mono WAV');
  const pcm = new Int16Array(wav.buffer, wav.byteOffset + dataAt, Math.floor((wav.length - dataAt) / 2));
  const samples = Float32Array.from(pcm, (v) => v / 32768);

  const start = Date.now();
  const at = () => ((Date.now() - start) / 1000).toFixed(2).padStart(6);
  const stream = new SpeakerStream({
    vadModel: path.join(vadDir, 'silero_vad.onnx'),
    engine,
    onInterim: (id, text) => console.log(`${at()} s  interim #${id}: ${text}`),
    onFinal: (id, text, sec) => console.log(`${at()} s  FINAL   #${id} (${sec.toFixed(1)} s audio): ${text}`),
    onError: (e) => console.log(`error: ${e.message}`),
  });
  const step = RATE / 10;
  for (let i = 0; i < samples.length; i += step) {
    stream.feed(samples.subarray(i, i + step));
    if (realtime) await new Promise((r) => setTimeout(r, 100));
  }
  stream.feed(new Float32Array(RATE)); // trailing silence closes the last utterance
  await stream.close();
  if (engine.dispose) engine.dispose();
  console.log(`done: ${(samples.length / RATE).toFixed(1)} s audio in ${((Date.now() - start) / 1000).toFixed(1)} s`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
