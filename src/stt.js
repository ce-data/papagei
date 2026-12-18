// Speech-to-text: engines (local sherpa-onnx model, OpenAI-compatible cloud API) and the per-speaker
// stream that cuts 16 kHz mono audio into utterances with a VAD and asks the engine for interim and final text.
'use strict';

const path = require('path');

const RATE = 16000;
const VAD_WINDOW = 512;

let sherpa = null;
function loadSherpa() {
  if (!sherpa) sherpa = require('sherpa-onnx-node');
  return sherpa;
}

// Runs jobs one at a time. Interim jobs are dropped while anything else waits, finals never are.
class DecodeQueue {
  constructor() {
    this.jobs = [];
    this.busy = false;
  }

  push(fn, { droppable = false } = {}) {
    return new Promise((resolve, reject) => {
      if (droppable && (this.busy || this.jobs.length)) return resolve(null);
      this.jobs.push({ fn, resolve, reject });
      this.pump();
    });
  }

  async pump() {
    if (this.busy) return;
    this.busy = true;
    while (this.jobs.length) {
      const job = this.jobs.shift();
      try {
        job.resolve(await job.fn());
      } catch (e) {
        job.reject(e);
      }
    }
    this.busy = false;
  }
}

// A local GGUF model run by transcribe.cpp (the engine of the Handy app). Create with LocalEngine.load().
class LocalEngine {
  static async load(def, dir, { language = '', backend = 'auto' } = {}) {
    const { TranscribeModel } = await import('transcribe-cpp');
    const model = await TranscribeModel.load(path.join(dir, def.files[0].name), { backend });
    return new LocalEngine(def, model, language);
  }

  constructor(def, model, language) {
    this.model = model;
    // a language hint only where the model knows that language; otherwise it detects by itself
    this.language = language && (def.languages || []).includes(language) && def.languages.length > 1 ? language : '';
    this.queue = new DecodeQueue();
    this.interim = true;
    this.name = `local:${def.id}`;
  }

  transcribe(samples, { interim = false } = {}) {
    return this.queue.push(
      async () => {
        const result = await this.model.transcribe(samples, this.language ? { language: this.language, timestamps: 'none' } : { timestamps: 'none' });
        return (result.text || '').trim();
      },
      { droppable: interim }
    );
  }

  dispose() {
    try {
      this.model.dispose();
    } catch {}
  }
}

function wavBytes(samples) {
  const buf = Buffer.alloc(44 + samples.length * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples.length * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(RATE, 24);
  buf.writeUInt32LE(RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return buf;
}

// Whisper invents these on noise or silence.
const HALLUCINATIONS = [/untertitel.*amara/i, /untertitelung.*(zdf|funk)/i, /thanks? for watching/i];

class CloudEngine {
  constructor({ baseUrl, apiKey, model, language = '', timeoutMs = 25000, interim = false }) {
    if (!apiKey) throw new Error('cloud speech API key is missing');
    this.url = baseUrl.replace(/\/+$/, '') + '/audio/transcriptions';
    this.apiKey = apiKey;
    this.model = model;
    this.language = language;
    this.timeoutMs = timeoutMs;
    this.interim = interim;
    this.name = `cloud:${model}`;
  }

  async transcribe(samples, { interim = false } = {}) {
    const form = new FormData();
    form.append('file', new Blob([wavBytes(samples)], { type: 'audio/wav' }), 'audio.wav');
    form.append('model', this.model);
    form.append('response_format', 'json');
    if (this.language) form.append('language', this.language);
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(interim ? 8000 : this.timeoutMs),
    });
    if (!res.ok) throw new Error(`speech API ${res.status}`);
    const text = ((await res.json()).text || '').trim();
    return HALLUCINATIONS.some((re) => re.test(text)) ? '' : text;
  }
}

// One per speaker (audio track). feed() takes 16 kHz mono Float32 chunks of any size.
class SpeakerStream {
  constructor({ vadModel, engine, onInterim, onFinal, onError = () => {}, interimIntervalMs = 800, maxUtteranceS = 15, firstUtterance = 1 }) {
    const s = loadSherpa();
    this.vad = new s.Vad(
      {
        sileroVad: { model: vadModel, threshold: 0.5, minSilenceDuration: 0.45, minSpeechDuration: 0.25, windowSize: VAD_WINDOW, maxSpeechDuration: maxUtteranceS },
        sampleRate: RATE,
        numThreads: 1,
        provider: 'cpu',
        debug: 0,
      },
      60
    );
    this.engine = engine;
    this.onInterim = onInterim;
    this.onFinal = onFinal;
    this.onError = onError;
    this.interimIntervalMs = interimIntervalMs;
    this.pending = new Float32Array(0); // not yet a full VAD window
    this.preRoll = []; // last windows before speech started
    this.current = []; // windows of the running utterance
    this.speaking = false;
    this.utterance = firstUtterance; // id of the running utterance
    this.lastInterim = 0;
    this.interimBusy = false;
    this.finals = Promise.resolve(); // keeps final results in order
  }

  feed(chunk) {
    const data = new Float32Array(this.pending.length + chunk.length);
    data.set(this.pending);
    data.set(chunk, this.pending.length);
    let off = 0;
    for (; off + VAD_WINDOW <= data.length; off += VAD_WINDOW) this.window(data.slice(off, off + VAD_WINDOW));
    this.pending = data.slice(off);
  }

  window(win) {
    this.vad.acceptWaveform(win);
    const detected = this.vad.isDetected();
    if (detected && !this.speaking) {
      this.speaking = true;
      this.current = this.preRoll.slice();
      this.lastInterim = Date.now();
    }
    if (this.speaking) this.current.push(win);
    this.preRoll.push(win);
    if (this.preRoll.length > 12) this.preRoll.shift(); // about 0.4 s

    while (!this.vad.isEmpty()) {
      const seg = this.vad.front(false);
      this.vad.pop();
      // our own buffer starts a little before the VAD's segment, which tends to clip the first word
      this.finish(this.current.length ? this.joined() : Float32Array.from(seg.samples));
    }
    if (!detected && this.speaking) this.speaking = false;
    if (this.speaking) this.maybeInterim();
  }

  joined() {
    const samples = new Float32Array(this.current.length * VAD_WINDOW);
    this.current.forEach((w, i) => samples.set(w, i * VAD_WINDOW));
    return samples;
  }

  finish(samples) {
    const id = this.utterance;
    // a long utterance is cut by the VAD while speech goes on: the rest becomes the next utterance
    this.utterance++;
    this.current = [];
    this.lastInterim = Date.now();
    this.finals = this.finals.then(async () => {
      try {
        const text = await this.engine.transcribe(samples, { interim: false });
        this.onFinal(id, text, samples.length / RATE);
      } catch (e) {
        this.onError(e);
        this.onFinal(id, '', samples.length / RATE);
      }
    });
  }

  maybeInterim() {
    if (!this.engine.interim || this.interimBusy) return;
    if (Date.now() - this.lastInterim < this.interimIntervalMs || this.current.length < 20) return;
    this.lastInterim = Date.now();
    this.interimBusy = true;
    const id = this.utterance;
    const samples = this.joined();
    this.engine
      .transcribe(samples, { interim: true })
      .then((text) => {
        if (text && id === this.utterance) this.onInterim(id, text);
      })
      .catch(() => {})
      .finally(() => {
        this.interimBusy = false;
      });
  }

  // Call when the track ends: flushes speech still in the VAD.
  async close() {
    this.vad.flush();
    while (!this.vad.isEmpty()) {
      const seg = this.vad.front(false);
      this.vad.pop();
      this.finish(Float32Array.from(seg.samples));
    }
    await this.finals;
  }
}

module.exports = { RATE, LocalEngine, CloudEngine, SpeakerStream, wavBytes };
