// Translation of finished caption segments: Claude API, OpenAI API or any OpenAI-compatible chat service.
'use strict';

const LANGUAGE_NAMES = { de: 'German', en: 'English', pl: 'Polish', fr: 'French', es: 'Spanish', it: 'Italian', nl: 'Dutch', tr: 'Turkish', pt: 'Portuguese' };

function systemPrompt(target) {
  return (
    `You translate live captions of a business call into ${target}. ` +
    `Reply with the translation of the last line only, nothing else. ` +
    `If the line already is ${target}, repeat it unchanged. Keep names, product names and numbers as they are.`
  );
}

function userPrompt(text, context) {
  return (context.length ? `Earlier lines (context, do not translate):\n${context.join('\n')}\n\n` : '') + `Line to translate:\n${text}`;
}

function anthropicClient(apiKey, timeoutMs) {
  const mod = require('@anthropic-ai/sdk');
  const Anthropic = mod.default || mod;
  // without a stored key the SDK resolves credentials itself (ANTHROPIC_API_KEY, `ant auth login` profile)
  return new Anthropic({ ...(apiKey ? { apiKey } : {}), timeout: timeoutMs, maxRetries: 1 });
}

// Translation through the Claude API (Anthropic SDK).
class AnthropicTranslator {
  constructor({ apiKey, model, target, timeoutMs = 15000 }) {
    this.client = anthropicClient(apiKey, timeoutMs);
    this.model = model || 'claude-sonnet-5-5';
    this.target = LANGUAGE_NAMES[target] || target;
  }

  async translate(text, context = []) {
    const params = {
      model: this.model,
      max_tokens: 2000,
      // captions are short and must be fast: the lowest thinking depth
      output_config: { effort: 'low' },
      system: systemPrompt(this.target),
      messages: [{ role: 'user', content: userPrompt(text, context) }],
    };
    // models with safety classifiers can decline a request; let the API continue on its fallback model then
    const withFallback = /^claude-(opus-5|sonnet-5-5|fable-5-[12])/.test(this.model);
    const res = withFallback
      ? await this.client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
      : await this.client.messages.create(params);
    if (res.stop_reason === 'refusal') throw new Error('translation declined by the model');
    return res.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim();
  }
}

// Translation through any OpenAI-compatible chat service (TensorX, Ollama, LM Studio, ...).
class Translator {
  constructor({ baseUrl, apiKey, model, target, timeoutMs = 15000, openai = false }) {
    // OpenAI itself: newer models want max_completion_tokens, and which value switches thinking off differs
    // by model generation ('none', 'minimal', or the parameter is unknown) -> try in this order, keep what works
    this.openai = openai;
    this.efforts = openai ? ['none', 'minimal', null] : ['none'];
    this.url = baseUrl.replace(/\/+$/, '') + '/chat/completions';
    this.apiKey = apiKey;
    this.model = model;
    this.target = LANGUAGE_NAMES[target] || target;
    this.timeoutMs = timeoutMs;
  }

  // context = the few segments before this one, for pronouns and terms
  async translate(text, context = []) {
    const system = systemPrompt(this.target);
    const user = userPrompt(text, context);
    let res;
    for (;;) {
      const effort = this.efforts[0];
      res = await fetch(this.url, {
        method: 'POST',
        headers: { ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          // some hosted models think at full depth unless told not to, which costs many seconds per caption
          ...(effort ? { reasoning_effort: effort } : {}),
          ...(this.openai ? { max_completion_tokens: 2000 } : { max_tokens: 400 }),
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.status !== 400 || this.efforts.length < 2) break;
      this.efforts.shift(); // this model does not take that value: try the next one
    }
    if (!res.ok) throw new Error(`translation API ${res.status}`);
    const data = await res.json();
    return ((data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '').trim();
  }
}

function createTranslator(provider, options) {
  return provider === 'anthropic' ? new AnthropicTranslator(options) : new Translator({ ...options, openai: provider === 'openai' });
}

// Model ids a service offers, for the model pickers. kind = 'chat' (translation) or 'speech' (recognition).
const SPEECH = /whisper|transcribe|asr|parakeet|canary|voxtral/i;
async function listModels(provider, baseUrl, apiKey, kind = 'chat') {
  if (provider === 'anthropic') {
    const ids = [];
    for await (const m of anthropicClient(apiKey, 6000).models.list()) ids.push(m.id);
    return ids.sort();
  }
  const res = await fetch(baseUrl.replace(/\/+$/, '') + '/models', { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal: AbortSignal.timeout(6000) });
  if (!res.ok) throw new Error(`model list ${res.status}`);
  const data = await res.json();
  let ids = (data.data || []).map((m) => m.id).filter(Boolean);
  if (kind === 'speech') return ids.filter((id) => SPEECH.test(id)).sort();
  // OpenAI lists everything it serves: keep the chat models
  if (provider === 'openai') ids = ids.filter((id) => /^(gpt-|o\d|chatgpt-)/.test(id) && !/embedding|tts|whisper|transcribe|audio|realtime|image|moderation|search|instruct/.test(id));
  // no speech, voice or embedding models in a list for translation
  return ids.filter((id) => !/whisper|tts|chatterbox|embed|rerank/i.test(id)).sort();
}

module.exports = { Translator, AnthropicTranslator, createTranslator, LANGUAGE_NAMES, listModels, anthropicClient };
