// Summary of a finished transcript by a language model: Claude API, OpenAI API, any OpenAI-compatible chat
// service, or a model Papagei runs itself (llama.cpp's server speaks the OpenAI protocol too).
'use strict';

const { LANGUAGE_NAMES, anthropicClient } = require('./translate');

// How much transcript one request carries. A model Papagei runs itself has a small context window, so a long
// call is summarised in parts and the partial summaries are merged; hosted models take far more at once.
const CHUNK_CHARS = { builtin: 20000, default: 150000 };

async function askAnthropic({ apiKey, model }, prompt, timeoutMs) {
  const client = anthropicClient(apiKey, timeoutMs);
  const id = model || 'claude-sonnet-5-5';
  const params = { model: id, max_tokens: 8000, output_config: { effort: 'medium' }, messages: [{ role: 'user', content: prompt }] };
  // models with safety classifiers can decline a request; let the API continue on its fallback model then
  const withFallback = /^claude-(opus-5|sonnet-5-5|fable-5-[12])/.test(id);
  const res = withFallback
    ? await client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
    : await client.messages.create(params);
  if (res.stop_reason === 'refusal') throw new Error('summary declined by the model');
  return res.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

async function askChat(provider, { baseUrl, apiKey, model }, prompt, timeoutMs) {
  const openai = provider === 'openai';
  const builtin = provider === 'builtin';
  // Hosted reasoning models think at full depth unless told otherwise, which takes minutes; which values a
  // service accepts differs, so try in this order and keep the first that is not rejected.
  const efforts = builtin ? [null] : ['low', 'none', null];
  let res;
  for (;;) {
    const effort = efforts[0];
    res = await fetch(baseUrl.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        ...(effort ? { reasoning_effort: effort } : {}),
        ...(openai ? { max_completion_tokens: 8000 } : { max_tokens: 3000 }),
        // a small local model: stay close to the text, and no thinking phase where the model has one
        ...(builtin ? { temperature: 0.2, chat_template_kwargs: { enable_thinking: false } } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 400 || efforts.length < 2) break;
    efforts.shift();
  }
  if (!res.ok) throw new Error(`summary API ${res.status}`);
  const data = await res.json();
  return (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
}

// The instructions used unless the user wrote their own (Settings > Summary).
const DEFAULT_PROMPT = `Summarise this call for people who were not in it. Write everything in {language}, the headings too.

Use Markdown with one level-2 heading (##) for each of these five sections, in this order. Leave out a section that has nothing in it.

1. Participants: the people who took part, as one comma-separated line. Include everyone on the participant list given below, also those who never speak, and add anyone the transcript shows as present (who speaks, or is addressed directly). Do not list people who are only talked about.
2. Summary: three to six sentences on what the call was about and what came out of it.
3. Decisions: one bullet per decision.
4. Tasks: one bullet per task with who does what, by when. Only what was actually agreed.
5. Open questions: what was left undecided.

Use only what is in the transcript; do not add names, dates or numbers that are not in it. The transcript comes from automatic speech recognition, so single words may be misheard. Reply with the summary only.`;

// what some models wrap around the answer: a thinking block, a code fence around the whole text
function clean(text) {
  let out = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  const fenced = out.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/);
  if (fenced) out = fenced[1].trim();
  // a blank line around every heading: models often leave it out, and viewers that draw the file as plain text
  // (Nextcloud's preview picture) then run the heading into the line below
  out = out.replace(/^(#{1,6} .*)\n(?!\n)/gm, '$1\n\n').replace(/([^\n])\n(#{1,6} )/g, '$1\n\n$2');
  return out;
}

const ask = async (provider, options, prompt, timeoutMs) => clean(provider === 'anthropic' ? await askAnthropic(options, prompt, timeoutMs) : await askChat(provider, options, prompt, timeoutMs));

// Which language a transcript is mostly in, by its most common small words. Small models guess this badly
// when merely asked to "write in the language of the transcript", so they are told the language outright.
const SMALL_WORDS = {
  de: ['und', 'der', 'die', 'das', 'ist', 'nicht', 'wir', 'ich', 'auch', 'mit', 'für', 'ein'],
  en: ['the', 'and', 'is', 'to', 'of', 'that', 'we', 'you', 'for', 'with', 'have', 'this'],
  fr: ['le', 'la', 'les', 'et', 'est', 'des', 'nous', 'pour', 'que', 'pas', 'une', 'dans'],
  it: ['il', 'che', 'di', 'non', 'per', 'una', 'sono', 'con', 'gli', 'della', 'anche', 'questo'],
  pl: ['nie', 'się', 'jest', 'na', 'to', 'że', 'do', 'jak', 'ale', 'tak', 'czy', 'już'],
  es: ['el', 'los', 'que', 'y', 'es', 'una', 'por', 'con', 'para', 'no', 'las', 'del'],
  nl: ['de', 'het', 'een', 'en', 'van', 'ik', 'niet', 'dat', 'is', 'op', 'voor', 'wij'],
};
function detectLanguage(text) {
  const counts = new Map();
  for (const word of String(text).toLowerCase().match(/\p{L}+/gu) || []) counts.set(word, (counts.get(word) || 0) + 1);
  let best = '';
  let top = 0;
  for (const [code, words] of Object.entries(SMALL_WORDS)) {
    const score = words.reduce((sum, w) => sum + (counts.get(w) || 0), 0);
    if (score > top) [best, top] = [code, score];
  }
  return best;
}

// Whether a line is clearly in the given language: its small words appear, and more of them than of any other language.
function clearlyIn(text, code) {
  if (!SMALL_WORDS[code]) return false;
  const words = String(text).toLowerCase().match(/\p{L}+/gu) || [];
  const score = (list) => words.filter((w) => list.includes(w)).length;
  const own = score(SMALL_WORDS[code]);
  return own > 0 && Object.entries(SMALL_WORDS).every(([c, list]) => c === code || score(list) < own);
}

// The instructions with their placeholders filled. {language} = the language to write in; {transcript} = where
// the text goes (at the end when the template does not say).
function buildPrompt(template, language, text, label) {
  const name = language ? LANGUAGE_NAMES[language] || language : 'the language most of the transcript is in';
  const filled = template.replace(/\{language\}/g, name);
  return filled.includes('{transcript}') ? filled.replace(/\{transcript\}/g, text) : `${filled}\n\n${label}:\n\n${text}`;
}

// Cuts at blank lines (one speaker turn each) into pieces of at most max characters.
function chunks(text, max) {
  const out = [];
  let current = '';
  for (const part of text.split(/\n\n+/)) {
    if (current && current.length + part.length + 2 > max) {
      out.push(current);
      current = '';
    }
    current += (current ? '\n\n' : '') + part;
  }
  if (current) out.push(current);
  return out;
}

// transcript = the call as text with speaker names. onProgress(done, total) counts the requests.
// participants = the names the conferencing system knows, also of people who never spoke.
async function summarize({ provider, options, template, language: wanted, transcript, participants = [], onProgress = () => {}, timeoutMs = 600000 }) {
  const language = wanted || detectLanguage(transcript); // '' = the language of the call
  const people = participants.length ? `Participant list of the conferencing system: ${participants.join(', ')}\n\n` : '';
  const parts = chunks(transcript, CHUNK_CHARS[provider] || CHUNK_CHARS.default);
  if (parts.length <= 1) {
    const text = await ask(provider, options, buildPrompt(template, language, people + transcript, 'Transcript'), timeoutMs);
    onProgress(1, 1);
    if (!text) throw new Error('the model returned no summary');
    return text;
  }
  const partial = [];
  for (const [i, part] of parts.entries()) {
    partial.push(await ask(provider, options, buildPrompt(template, language, people + part, `Transcript, part ${i + 1} of ${parts.length} of one call`), timeoutMs));
    onProgress(i + 1, parts.length + 1);
  }
  const merged = await ask(
    provider,
    options,
    buildPrompt(template, language, people + partial.map((p, i) => `Part ${i + 1}:\n${p}`).join('\n\n'), `Summaries of the ${parts.length} consecutive parts of one call; merge them into a single summary in the form described above`),
    timeoutMs
  );
  onProgress(parts.length + 1, parts.length + 1);
  if (!merged) throw new Error('the model returned no summary');
  return merged;
}

module.exports = { clean, clearlyIn, summarize, chunks, buildPrompt, detectLanguage, CHUNK_CHARS, DEFAULT_PROMPT };
