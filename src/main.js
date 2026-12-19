// Papagei main process: settings, the control window, the call window (embedded browser that joins the
// meeting) and the pipeline audio -> speech-to-text -> translation -> captions.
'use strict';

const { app, BrowserWindow, ipcMain, dialog, safeStorage, session, shell, Menu, clipboard } = require('electron');
const fs = require('fs');
const path = require('path');
const models = require('./models');
const i18n = require('./i18n');
const { LocalEngine, CloudEngine, SpeakerStream } = require('./stt');
const { createTranslator, listModels } = require('./translate');
const { summarize, DEFAULT_PROMPT } = require('./summary');
const { TalkApi, TalkError, parseCallUrl } = require('./talk-direct');
const { uploadToChat, startLogin } = require('./talk-chat');
const { copyFile } = require('./clipboard-file');
const localLlm = require('./local-llm');

// The call page must be able to start audio and keep drawing captions while its window is in the background.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');

// a closed log pipe (output piped into a tool that exits) must never take the app down
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});

const DEFAULTS = {
  botName: 'Papagei [Bot]', // name of the bot in the call
  talkClient: 'direct', // direct = own Talk client (API + signalling server), web = remote-controlled Talk web page
  uiLanguage: '', // en | de | fr | it, empty = system language
  engine: 'parakeet-ultra', // a model id from the catalog, or "cloud"
  localEngine: 'parakeet-ultra', // the model on this computer chosen last, to come back to from a cloud service
  language: '', // spoken language hint, empty = automatic
  cloudProvider: 'tensorx', // tensorx | openai | custom (any service with an OpenAI-compatible /audio/transcriptions)
  cloudKeysEnc: {}, // one stored key per cloud speech provider
  cloudChoices: {}, // per cloud speech provider the address and model used last: { url, model }
  translateChoices: {}, // the same per translation provider
  summary: false, // offer a summary of the call next to the transcript
  summaryAuto: true, // make it when the call ends, without being asked
  summaryProvider: 'builtin', // builtin | tensorx | anthropic | openai | local | custom
  summaryBaseUrl: '',
  summaryModel: 'gemma-4-e4b',
  summaryLanguage: '', // '' = the language of the call
  summaryPrompt: '', // '' = the default instructions (summary.js)
  summaryKeysEnc: {}, // one stored key per provider; a provider without one uses its translation key
  summaryChoices: {},
  chatAutoContent: 'both', // what goes to the chat at the end of a call when a summary is on: transcript | summary | both | ask
  cloudBaseUrl: 'https://api.tensorx.ai/v1',
  cloudModel: 'Systran/faster-whisper-large-v3',
  translate: false,
  targetLanguage: 'en', // text 2: the translation
  firstLanguage: '', // text 1: '' = as spoken, or a language every line is brought into (two fixed languages)
  // translation runs on any OpenAI-compatible chat service: a cloud provider or a local one (Ollama, LM Studio)
  translateProvider: 'tensorx', // tensorx | anthropic | local | custom
  translateBaseUrl: 'https://api.tensorx.ai/v1',
  translateModel: 'deepseek/deepseek-v4.1-flash-1214',
  translateKeysEnc: {}, // one stored key per provider, so a key never reaches another service
  layout: 'original', // original | translation | side (original left, translation right) | both (top / bottom)
  videoOutput: 'screen', // screen | camera | both | none (transcribe only; the bot's camera shows the notice all the time)
  cameraSafeWidth: 0.72, // share of the picture width that camera captions may use (clients crop the sides)
  cameraScale: 1, // text size in the camera picture relative to fontSize
  fontSize: 22,
  noticeSeconds: 12,
  showCallWindow: false, // the embedded meeting page; only worth showing to see what the bot does
  // transcript into the Talk chat: needs a Nextcloud account that is a member of the conversation
  // one account per Nextcloud server: { server, user, passwordEnc }; a login is never sent to another server
  ncAccounts: [],
  chatFormat: 'md', // txt | md
  chatLive: 'off', // off | original | translation | both: the bot writes what is said into the room's chat, live
  chatAuto: false, // send the transcript to the chat when the call ends
  apiKeyEnc: '',
};

// app language: the explicit setting, else the system language, else English
const lang = () => i18n.resolve(settings.uiLanguage, app.getLocale());
const t = (key, vars) => i18n.translate(lang(), key, vars);

// What the participants read. The notice says what really happens in this call: captions shown live or only
// a transcript at the end, with or without translation. Outside English an English line is added.
// some text of the call comes from the translation model: text 2, or text 1 in a fixed language
const translating = () => !!(settings.translate || settings.firstLanguage);
function noticeTexts(live) {
  const translated = translating() ? 'Translated' : '';
  const kind = live ? 'Live' : 'Silent';
  const body = [t(`notice${kind}1${translated}`), t(`notice${kind}2`)];
  if (chatMode() !== 'off') body.push(t('noticeChat'));
  if (lang() !== 'en') body.push(i18n.translate('en', `notice${kind}Title`) + '.');
  return { noticeTitle: t(`notice${kind}Title`), noticeBody: body };
}

const COLORS = {
  background: '#1b0a2c', // ce-data dark purple
  text: '#ffffff',
  muted: '#c7bcd9',
  rule: '#4b2a6a',
  speakers: [
    { name: '#2ec4c7', text: '#d5f5f6' },
    { name: '#ffb74d', text: '#ffecd1' },
    { name: '#81c784', text: '#def2df' },
    { name: '#f48fb1', text: '#fde0ea' },
    { name: '#c9a3e6', text: '#f1e6fa' },
    { name: '#fff176', text: '#fffbd6' },
  ],
};

let settings = { ...DEFAULTS };
let ui = null;
let call = null; // { win, streams: Map, names: Map, engine, translator, segments, counter }
let modelsRoot = '';

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  try {
    settings = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) };
  } catch {}
  if (settings.botName === 'Papagei') settings.botName = DEFAULTS.botName; // default of the first builds
  if (settings.apiKeyEnc) {
    // the first builds had one key for the (TensorX) cloud recognition
    settings.cloudKeysEnc = { tensorx: settings.apiKeyEnc, ...settings.cloudKeysEnc };
    settings.apiKeyEnc = '';
  }
  if (settings.ncServer && settings.ncUser && !settings.ncAccounts.length) {
    // build 0.2.1 knew one account only
    try {
      const server = new URL(/^https?:\/\//i.test(settings.ncServer) ? settings.ncServer : 'https://' + settings.ncServer);
      settings.ncAccounts = [{ server: server.origin + server.pathname.replace(/\/+$/, ''), user: settings.ncUser, passwordEnc: settings.ncPasswordEnc || '' }];
    } catch {}
  }
  delete settings.ncServer;
  delete settings.ncUser;
  delete settings.ncPasswordEnc;
  // test runs: settings for this start only, e.g. PAPAGEI_SET={"translate":true,"layout":"both"}
  if (process.env.PAPAGEI_SET) {
    settings = { ...settings, ...JSON.parse(process.env.PAPAGEI_SET) };
    saveSettings = () => {};
  }
}

let saveSettings = function () {
  fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
};

function decrypt(enc) {
  if (!enc) return '';
  try {
    return safeStorage.decryptString(Buffer.from(enc, 'base64'));
  } catch {
    return '';
  }
}

// key of the cloud speech service; without one of its own, the key stored for translation at the same provider
function apiKey() {
  const p = settings.cloudProvider;
  // PAPAGEI_API_KEY is the TensorX key of test runs: only TensorX may get it
  return (p === 'tensorx' && process.env.PAPAGEI_API_KEY) || decrypt((settings.cloudKeysEnc || {})[p]) || (p !== 'custom' && decrypt((settings.translateKeysEnc || {})[p])) || '';
}

// key of the translation service; each service only ever gets its own key, a local one gets none
function summaryKey() {
  const p = settings.summaryProvider;
  if (p === 'local' || p === 'builtin') return '';
  return process.env.PAPAGEI_SUMMARY_KEY || (p === 'tensorx' && process.env.PAPAGEI_API_KEY) || decrypt((settings.summaryKeysEnc || {})[p]) || (p !== 'custom' && decrypt((settings.translateKeysEnc || {})[p])) || '';
}

function translateKey() {
  const p = settings.translateProvider;
  if (p === 'local') return '';
  // PAPAGEI_API_KEY is the TensorX key of test runs: only TensorX may get it
  return process.env.PAPAGEI_TRANSLATE_KEY || (p === 'tensorx' && process.env.PAPAGEI_API_KEY) || decrypt((settings.translateKeysEnc || {})[p]);
}

const hostOf = (address) => {
  try {
    return new URL(address).host;
  } catch {
    return '';
  }
};

// the Nextcloud account stored for a server, with its app password
function ncAccount(host) {
  const found = (settings.ncAccounts || []).find((a) => hostOf(a.server) === host);
  return found ? { ...found, password: decrypt(found.passwordEnc) || process.env.PAPAGEI_NC_PASSWORD || '' } : null;
}

function setNcAccount(server, user, password) {
  const host = hostOf(server);
  settings.ncAccounts = [...(settings.ncAccounts || []).filter((a) => hostOf(a.server) !== host), { server, user, passwordEnc: safeStorage.encryptString(password).toString('base64') }];
  saveSettings();
}

function publicSettings() {
  const { apiKeyEnc, cloudKeysEnc, translateKeysEnc, summaryKeysEnc, ncAccounts, ...rest } = settings;
  return { ...rest, hasApiKey: !!apiKey(), hasTranslateKey: !!translateKey(), hasSummaryKey: !!summaryKey(), translateReady: !translateProblem(), ncAccounts: (ncAccounts || []).map((a) => ({ host: hostOf(a.server), user: a.user })) };
}

function toUi(channel, payload) {
  if (ui && !ui.isDestroyed()) ui.webContents.send(channel, payload);
}

function log(text) {
  console.log(`[papagei] ${text}`);
  toUi('ui:log', text);
}

// ------------------------------------------------------------------ pipeline
function speakerName(key) {
  if (call.names.has(key)) return call.names.get(key);
  // sound of a shared screen (a video, a second microphone): named after the participant who shares
  if (key.endsWith(':screen')) return t('screenSound', { name: speakerName(key.slice(0, -7)) });
  if (!call.anon.has(key)) call.anon.set(key, t('speakerN', { n: call.anon.size + 1 }));
  return call.anon.get(key);
}

function speakerColor(key) {
  if (!call.colorOf.has(key)) call.colorOf.set(key, call.colorOf.size);
  return call.colorOf.get(key);
}

function pushCaptions() {
  if (!call) return;
  const lines = call.segments.slice(-16).map((s) => ({ speaker: speakerName(s.key), color: speakerColor(s.key), text: text1(s), translation: s.translation, final: s.final }));
  // the app window leaves out a translation that only repeats the original
  toUi('ui:segments', call.segments.slice(-200).map((s) => ({ ...s, text: text1(s), translation: realTranslation(s), speaker: speakerName(s.key), color: COLORS.speakers[speakerColor(s.key) % COLORS.speakers.length].name })));
  if (!call.win.isDestroyed()) call.win.webContents.send('call:captions', { lines, layout: settings.layout, fontSize: settings.fontSize, videoOutput: settings.videoOutput, status: '', paused: call.paused ? pausedTexts() : null });
}

// what the bot's video says while paused, in the app's language and in English
function pausedTexts() {
  const body = [t('pausedBody')];
  if (lang() !== 'en') body.push(i18n.translate('en', 'pausedTitle') + '. ' + i18n.translate('en', 'pausedBody'));
  return { title: t('pausedTitle'), body };
}

// Ends a speaker's stream: what was said up to now is still written down. A later stream of the same
// speaker (after a pause, or a new track) counts its utterances on, so their ids stay unique.
function endStream(key) {
  const s = call.streams.get(key);
  if (!s) return Promise.resolve();
  const done = s.close().catch(() => {});
  call.utterances.set(key, s.utterance);
  call.streams.delete(key);
  return done;
}

// Pause: nothing that is said from now on is transcribed or translated, and the bot's video says so.
function setPaused(paused) {
  if (!call || call.paused === paused) return;
  const c = call;
  c.paused = paused;
  // the chat hears of the pause after the last lines spoken before it
  const before = paused ? Promise.all([...c.streams.keys()].map(endStream)).then(() => call === c && chatFlush(c.chat, 1500)) : Promise.resolve();
  const note = t(paused ? 'chatPaused' : 'chatResumed') + (lang() !== 'en' ? '\n' + i18n.translate('en', paused ? 'chatPaused' : 'chatResumed') : '');
  if (chatMode() !== 'off') before.then(() => call === c && c.chat.announced && chatPost(c.chat, note)).catch(() => {});
  log(t(paused ? 'statusPaused' : 'statusResumed'));
  pushCaptions();
}

// ---- live transcript in the room's chat. The bot posts as the guest it is, through the call's browser session.
// One message per speaker turn, at the latest every 20 seconds, so the chat is not flooded sentence by sentence.
const CHAT_EVERY_MS = 20000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function chatMode() {
  return ['original', 'translation', 'both'].includes(settings.chatLive) ? settings.chatLive : 'off';
}

function chatPost(c, message) {
  c.chain = c.chain.then(async () => {
    if (c.blocked) return;
    try {
      const res = await c.api.ocs('POST', `v1/chat/${encodeURIComponent(c.api.token)}`, { message: message.slice(0, 30000) });
      if (res.status === 201 || res.status === 200) return;
      if (res.status === 403 || res.status === 404) c.blocked = true; // no chat for guests here: stop trying
      if (!c.warned) log(t('errorChatLive', { status: res.status }));
      c.warned = true;
    } catch (e) {
      if (!c.warned) log(t('errorChatLive', { status: e.message }));
      c.warned = true;
    }
  });
  return c.chain;
}

// tells the room once that the transcript is written into the chat from now on
function chatAnnounce(c) {
  if (c.announced || chatMode() === 'off') return;
  c.announced = true;
  chatPost(c, t('chatLiveIntro') + (lang() !== 'en' ? '\n' + i18n.translate('en', 'chatLiveIntro') : ''));
}

function chatQueue(seg) {
  if (!call || chatMode() === 'off') return;
  const c = call.chat;
  if (c.items.length && c.items[0].key !== seg.key) chatFlush(c);
  c.items.push(seg);
  if (!c.timer) c.timer = setTimeout(() => chatFlush(c), CHAT_EVERY_MS);
}

// posts what has been collected for the current speaker; waits a moment for translations still on their way
function chatFlush(c, patienceMs = 4000) {
  clearTimeout(c.timer);
  c.timer = null;
  const items = c.items;
  c.items = [];
  const mode = chatMode();
  if (!items.length || mode === 'off') return c.chain;
  const speaker = speakerName(items[0].key);
  const translating = mode !== 'original' && !!c.translating;
  c.chain = c.chain.then(async () => {
    const until = Date.now() + patienceMs;
    while (items.some((s) => (translating && !s.translationDone) || (c.first && !s.firstDone)) && Date.now() < until) await sleep(200);
  });
  chatAnnounce(c);
  return c.chain.then(() => {
    const original = items.map(text1).join(' ');
    const translated = items.map((s) => s.translation || text1(s)).join(' ');
    let text = mode === 'original' || !translating ? original : translated;
    if (mode === 'both' && translating && plain(translated) !== plain(original)) text = `${original}\n> ${translated}`;
    return chatPost(c, `**${speaker}:** ${text}`);
  });
}

function segmentFor(key, utterance) {
  const id = `${key}#${utterance}`;
  let seg = call.segments.find((s) => s.id === id);
  if (!seg) {
    seg = { id, key, time: new Date().toISOString(), text: '', translation: '', final: false };
    call.segments.push(seg);
  }
  return seg;
}

function onFinal(key, utterance, text) {
  const id = `${key}#${utterance}`;
  if (!text) {
    call.segments = call.segments.filter((s) => s.id !== id);
    return pushCaptions();
  }
  const seg = segmentFor(key, utterance);
  seg.text = text;
  seg.final = true;
  pushCaptions();
  if (process.env.PAPAGEI_TRANSCRIPT_LOG) fs.appendFileSync(process.env.PAPAGEI_TRANSCRIPT_LOG, `${seg.time}\t${speakerName(key)}\t${text}\n`);
  // Every line goes to the model. Guessing the language beforehand from a few small words left mixed lines
  // ("Super, thank you, bis morgen.") untranslated; what comes back is judged instead (rewording).
  const context = call.segments.filter((s) => s.final && s !== seg).slice(-3).map((s) => s.text);
  // text 1 in a fixed language: a line spoken in another language is shown translated, one spoken in it as it is
  if (call.translator1) {
    call.translator1
      .translate(text, context)
      .then((r) => {
        seg.first = rewording(text, r) ? '' : r;
        seg.firstDone = true;
        settleTexts(seg);
        pushCaptions();
        if (process.env.PAPAGEI_TRANSCRIPT_LOG && call) fs.appendFileSync(process.env.PAPAGEI_TRANSCRIPT_LOG, `${seg.time}\t${speakerName(key)}\t1> ${r}\n`);
      })
      .catch((e) => {
        seg.firstDone = true;
        log(t('errorTranslation', { message: e.message }));
      });
  }
  if (call.translator) {
    call.translator
      .translate(text, context)
      .then((t) => {
        // already in the target language: the line stands as its own translation, which every output treats as "none"
        seg.translation = rewording(text, t) ? text : t;
        seg.translationDone = true;
        settleTexts(seg);
        pushCaptions();
        if (process.env.PAPAGEI_TRANSCRIPT_LOG && call) fs.appendFileSync(process.env.PAPAGEI_TRANSCRIPT_LOG, `${seg.time}\t${speakerName(key)}\t=> ${t}\n`);
      })
      .catch((e) => {
        seg.translationDone = true;
        log(t('errorTranslation', { message: e.message }));
      });
  }
  chatQueue(seg);
}

// Two fixed languages: now and then the model answers a line that already is in the wanted language with its
// translation into the other one, so both texts come back in the same language. The line itself then belongs
// where its own language is; which one that is, a count of everyday words decides between just these two.
const COMMON_WORDS = {
  de: 'der die das und ist nicht ich wir sie mit für auf dem den ein eine auch sind haben wird noch bei aus dass wie oder wenn dann uns zu von im',
  en: 'the and is are not you we they with for on this that have has will be of to in it at from what when who our your do does',
  fr: 'le la les et est pas je nous vous ils avec pour sur un une des du que qui dans ce cette sont ont au aux mais ou donc',
  it: 'il lo la gli le e è non io noi voi con per su un una dei del che chi in questo questa sono hanno ma anche come di',
  es: 'el la los las y es no yo nosotros con para en un una del que quien este esta son han pero también como de por se lo',
  nl: 'de het een en is niet ik wij zij met voor op dat dit zijn hebben wordt nog bij uit als of dan ons te van in ook maar',
  pl: 'i w nie na się to jest że z do jak ale czy my wy oni dla ten ta są mamy będzie już po od co kto tak tylko przez',
};
function spokenIn(text, a, b) {
  const words = plain(text).split(' ');
  const hits = (lang) => { const set = new Set((COMMON_WORDS[lang] || '').split(' ')); return words.filter((w) => set.has(w)).length; };
  const [x, y] = [hits(a), hits(b)];
  return x > y ? a : y > x ? b : null;
}
function settleTexts(seg) {
  if (!call || !call.translator1 || !call.translator || !seg.firstDone || !seg.translationDone) return;
  if (!seg.first || !seg.translation || !rewording(seg.first, seg.translation)) return;
  const spoken = spokenIn(seg.text, settings.firstLanguage, settings.targetLanguage);
  if (spoken === settings.firstLanguage) seg.first = '';
  else if (spoken === settings.targetLanguage) seg.translation = seg.text;
}

function streamFor(key) {
  let stream = call.streams.get(key);
  if (!stream) {
    stream = new SpeakerStream({
      vadModel: path.join(models.modelDir(modelsRoot, 'silero-vad'), 'silero_vad.onnx'),
      engine: call.engine,
      firstUtterance: call.utterances.get(key) || 1,
      onInterim: (utterance, text) => {
        const seg = segmentFor(key, utterance);
        if (!seg.final) seg.text = text;
        pushCaptions();
      },
      onFinal: (utterance, text) => onFinal(key, utterance, text),
      onError: (e) => log(t('errorSpeech', { message: e.message })),
    });
    call.streams.set(key, stream);
  }
  return stream;
}

async function buildEngine() {
  await models.download(modelsRoot, 'silero-vad');
  if (settings.engine === 'cloud') {
    return new CloudEngine({ baseUrl: settings.cloudBaseUrl, apiKey: apiKey(), model: settings.cloudModel, language: settings.language });
  }
  const def = models.withId(settings.engine);
  if (!models.isInstalled(modelsRoot, def)) throw new Error(t('errorModelMissing', { model: settings.engine }));
  return LocalEngine.load(def, models.modelDir(modelsRoot, settings.engine), { language: settings.language });
}

// ------------------------------------------------------------------ call window
function callUrl(raw) {
  const url = new URL(raw.trim());
  if (!/^https?:$/.test(url.protocol)) throw new Error(t('errorNotUrl'));
  // Nextcloud Talk joins the call without the device check when the link carries this marker
  if (/\/call\/[^/]+/.test(url.pathname) && !url.hash) url.hash = '#direct-call';
  return url.toString();
}

// room password of the running call: kept in memory only, never saved
let roomPassword = '';
let roomHost = '';

let pendingPassword = null; // resolves with the password typed into the app's dialog ('' = cancelled)
let starting = false;

// Direct client, first part: enter the room through Talk's API, asking for the room password when needed.
async function prepareDirect(ses, target) {
  const api = new TalkApi(ses, target);
  let password = roomPassword;
  let asked = false;
  for (;;) {
    try {
      const config = await api.joinRoom(password, settings.botName);
      return { api, config: { ...config, botName: settings.botName, debug: !!process.env.PAPAGEI_DEBUG } };
    } catch (e) {
      if (e.code !== 'password') {
        await api.leave();
        throw e;
      }
      const wrong = asked || !!password;
      log(t(wrong ? 'passwordWrong' : 'passwordNeeded'));
      toUi('ui:passwordNeeded', { wrong });
      asked = true;
      password = await new Promise((resolve) => (pendingPassword = resolve));
      if (!password) throw new TalkError('cancelled');
    }
  }
}

// What is still missing before a call can start: null, or { message, tab } with the settings tab that fixes it.
// Asked before anything joins, so that the room never sees a bot that cannot transcribe.
function setupProblem() {
  const keyed = (p) => ['tensorx', 'openai', 'anthropic'].includes(p);
  if (settings.engine === 'cloud') {
    if (keyed(settings.cloudProvider) && !apiKey()) return { tab: 'speech', message: t('setupSpeechKey') };
    if (!keyed(settings.cloudProvider) && !settings.cloudBaseUrl) return { tab: 'speech', message: t('setupSpeechAddress') };
    if (!settings.cloudModel) return { tab: 'speech', message: t('setupSpeechCloudModel') };
  } else {
    let def = null;
    try { def = models.withId(settings.engine); } catch { /* unknown id */ }
    if (!def || !models.isInstalled(modelsRoot, def)) return { tab: 'speech', message: t('setupSpeechModel') };
  }
  return translating() ? translateProblem() : null;
}
// The same for translation alone, whether it is switched on or not: is there a model that could do it?
function translateProblem() {
  const p = settings.translateProvider;
  if (p === 'builtin') {
    const def = localLlm.LLM_MODELS.find((m) => m.id === settings.translateModel);
    return def && localLlm.isInstalled(modelsRoot, def) ? null : { tab: 'translation', message: t('setupTranslateModel') };
  }
  if (['tensorx', 'openai', 'anthropic'].includes(p) && !translateKey()) return { tab: 'translation', message: t('setupTranslateKey') };
  if (!settings.translateModel) return { tab: 'translation', message: t('setupTranslateModel') };
  return null;
}

async function startCall(rawUrl, password = '', { web = false } = {}) {
  if (call || starting) throw new Error(t('errorRunning'));
  const problem = setupProblem();
  if (problem) throw new Error(problem.message);
  const url = callUrl(rawUrl);
  starting = true;
  try {
    await openCall(url, password, web);
  } finally {
    starting = false;
  }
}

async function openCall(url, password, web) {
  // a new call: the summary of the one before is gone with its transcript
  lastSummary = null;
  summaryError = '';
  pushSummary();
  roomPassword = password || process.env.PAPAGEI_ROOM_PASSWORD || '';
  roomHost = new URL(url).host;
  log(t('statusLoading', { model: settings.engine }));
  const engine = await buildEngine();
  let translator = null;
  let llm = null;
  let translator1 = null;
  if (translating() && settings.translateProvider === 'builtin') {
    // translation on this computer: load the model before the bot joins
    log(t('statusLlmStarting'));
    try {
      llm = await localLlm.start(modelsRoot, settings.translateModel);
    } catch (e) {
      if (engine.dispose) engine.dispose();
      throw new Error(e.code === 'missing' ? t('errorLlmMissing', { model: settings.translateModel }) : t('errorLlmStart', { message: e.message }));
    }
    log(t('statusLlmReady', { device: llm.kind === 'gpu' ? 'GPU' : 'CPU' }));
  }
  if (settings.translate) translator = translatorTo(llm, settings.targetLanguage);
  if (settings.firstLanguage) translator1 = translatorTo(llm, settings.firstLanguage);

  const ses = session.fromPartition('persist:call');
  // meeting web clients warn about or refuse unknown browsers; present as the Chrome this Electron is built on
  // start every call as a fresh guest: Talk otherwise reuses the guest name it remembered from an earlier call
  if (!process.env.PAPAGEI_KEEP_STORAGE) await ses.clearStorageData();
  ses.setUserAgent(ses.getUserAgent().replace(/\s(papagei|Electron)\/\S+/gi, ''));
  // the page only ever gets our fake devices, so granting media here opens no real camera or microphone
  ses.setPermissionRequestHandler((_wc, permission, cb) => cb(['media', 'notifications', 'fullscreen'].includes(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => ['media'].includes(permission));

  // Nextcloud Talk: connect directly where possible, without its web page
  let direct = null;
  const target = !web && settings.talkClient === 'direct' ? parseCallUrl(url) : null;
  if (target) {
    try {
      direct = await prepareDirect(ses, target);
    } catch (e) {
      if (e.code === 'unsupported') log(t('fallbackWeb', { reason: e.message }));
      else {
        if (engine.dispose) engine.dispose();
        if (llm) llm.stop();
        const known = { notFound: 'errorRoomNotFound', lobby: 'errorLobby', cancelled: 'statusCancelled' }[e.code];
        throw new Error(known ? t(known) : t('errorDirect', { message: e.message }));
      }
    }
  }

  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    show: settings.showCallWindow,
    title: 'Papagei call',
    icon: path.join(__dirname, '..', 'assets', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'call-preload.js'),
      session: ses,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  call = { win, engine, translator, translator1, streams: new Map(), utterances: new Map(), paused: false, names: new Map(), present: new Set(), anon: new Map(), colorOf: new Map(), segments: [], url, direct, llm };
  // chat of the room, for the live transcript: Talk's API as the guest of this browser session
  const room = parseCallUrl(url);
  call.chat = { api: direct ? direct.api : room ? new TalkApi(ses, room) : null, items: [], timer: null, chain: Promise.resolve(), announced: false, blocked: !room, warned: false, translating: !!translator, first: !!translator1 };
  win.on('closed', () => stopCall());
  // the bot only listens: never play the call through this computer's speakers (the user may be in the same call)
  win.webContents.setAudioMuted(true);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('console-message', (e) => {
    if (process.env.PAPAGEI_PAGE_CONSOLE) console.log(`[page] ${e.message}`);
  });
  if (process.env.PAPAGEI_DEBUG_SHOT) {
    const timer = setInterval(async () => {
      if (win.isDestroyed()) return clearInterval(timer);
      try {
        fs.writeFileSync(process.env.PAPAGEI_DEBUG_SHOT, (await win.webContents.capturePage()).toPNG());
      } catch {}
    }, 5000);
  }
  if (process.env.PAPAGEI_DEBUG_JS) {
    // "<seconds>:<expression>;;<seconds>:<expression>" evaluated in the call page, results logged
    for (const step of process.env.PAPAGEI_DEBUG_JS.split(';;')) {
      const at = step.indexOf(':');
      setTimeout(() => {
        if (win.isDestroyed()) return;
        win.webContents.executeJavaScript(step.slice(at + 1)).then((r) => console.log(`[debug-js] ${JSON.stringify(r)}`), (e) => console.log(`[debug-js] error ${e.message}`));
      }, Number(step.slice(0, at)) * 1000);
    }
  }
  if (direct) await win.loadFile(path.join(__dirname, 'direct', 'index.html'));
  else {
    await win.loadURL(url);
    log(t('statusJoined', { host: new URL(url).host }));
  }
  toUi('ui:state', state());
}

// Steps reported by the direct client (direct/client.js).
function onDirect(ev) {
  const current = call;
  const command = (cmd) => current === call && !current.win.isDestroyed() && current.win.webContents.send('call:command', cmd);
  if (ev.step === 'roomJoined') {
    current.direct.api
      .joinCall()
      .then(() => {
        command({ type: 'callJoined' });
        log(t('statusJoined', { host: new URL(current.url).host }));
        chatAnnounce(current.chat);
      })
      .catch((e) => {
        log(t('errorDirect', { message: e.message }));
        stopCall();
      });
  } else if (ev.step === 'names') {
    current.direct.api.participants().then((list) => command({ type: 'participants', list }), () => {});
  } else if (ev.step === 'ended') {
    log(t(ev.reason === 'removed' ? 'statusRemoved' : 'statusCallOver'));
    stopCall();
  } else if (ev.step === 'failed') {
    log(t('errorDirect', { message: ev.text }));
    stopCall();
  } else if (ev.step === 'unsupported') {
    // found out only after connecting (no media server): go on through Talk's web page
    log(t('fallbackWeb', { reason: ev.text }));
    stopCall().then(() => startCall(current.url, roomPassword, { web: true }).catch((e) => log(e.message)));
  } else if (ev.step === 'notAllowed') {
    log(t('errorPublish'));
  }
}

let stopping = null;

// Ends the call: flush what is still being recognised, hang up, close the call window.
function stopCall() {
  if (!call) return Promise.resolve();
  if (!stopping) stopping = endCall().finally(() => (stopping = null));
  return stopping;
}

async function endCall() {
  const ending = call;
  // the last sentences are still in the recogniser: let them land in the transcript first
  const flushed = Promise.race([Promise.allSettled([...ending.streams.values()].map((s) => s.close())), new Promise((r) => setTimeout(r, 2500))]);
  // live transcript in the chat: the last sentences have to be posted while the bot is still in the room
  if (ending.chat.items.length || ending.chat.announced) {
    await flushed;
    await Promise.race([chatFlush(ending.chat, 1500), sleep(6000)]);
    ending.chat.blocked = true;
  }
  if (ending.direct) {
    // direct client: say goodbye to the signalling server, then leave call and room through Talk's API
    if (!ending.win.isDestroyed()) ending.win.webContents.send('call:command', { type: 'leave' });
    await Promise.race([new Promise((r) => setTimeout(r, 300)).then(() => ending.direct.api.leave()), new Promise((r) => setTimeout(r, 6000))]);
    if (!ending.win.isDestroyed()) ending.win.destroy();
  } else if (!ending.win.isDestroyed()) {
    // leave the call the way a person would (Talk's hang-up button), so the others see the bot go at once
    // instead of a frozen participant that the server drops after its timeout
    try {
      await Promise.race([
        ending.win.webContents.executeJavaScript(`(async () => {
          const visible = (el) => !!el && el.getClientRects().length > 0;
          const leave = document.querySelector('button.leave-call');
          if (!visible(leave)) return false;
          leave.click();
          await new Promise((r) => setTimeout(r, 400));
          // moderators get a menu (leave / end for everyone): take "leave", the first entry
          const item = [...document.querySelectorAll('[role="menu"] button, .action-item__popper button')].find(visible);
          if (item) item.click();
          await new Promise((r) => setTimeout(r, 1200));
          return true;
        })()`),
        new Promise((r) => setTimeout(r, 3000)),
      ]);
    } catch {}
    if (!ending.win.isDestroyed()) ending.win.destroy();
  }
  await flushed;
  call = null;
  if (ending.engine.dispose) ending.engine.dispose();
  if (ending.llm) ending.llm.stop();
  lastSegments = ending.segments.map((s) => ({ ...s, speaker: ending.names.get(s.key) || ending.anon.get(s.key) || s.key }));
  lastUrl = ending.url;
  lastParticipants = participantsOf(ending);
  log(t('statusEnded'));
  toUi('ui:state', state());
  if (!lastSegments.some((x) => x.final)) return;
  // the summary appears on its tab by itself; posting waits for it where it is part of what is posted
  if (settings.summary && settings.summaryAuto) makeSummary().catch((e) => log(e.message));
  // 'ask' leaves the choice to the user: the window asks, and posts like its button does
  if (settings.chatAuto && settings.chatAutoContent === 'ask') toUi('ui:askPost', true);
  else if (settings.chatAuto) await sendTranscript(settings.chatAutoContent).catch((e) => log(e.message));
}

let lastSegments = [];

let lastUrl = '';
// the names of those who were in the call (not merely in the room), the bot itself left out
let lastParticipants = [];
const participantsOf = (c) => [...new Set([...c.present].map((sid) => String(c.names.get(sid) || '').trim()).filter((n) => n && n !== settings.botName))];

const clock = (time) => new Date(time).toLocaleTimeString('de-DE');
const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return { date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, time: `${p(d.getHours())}-${p(d.getMinutes())}` };
};

function currentSegments() {
  return (call ? call.segments.map((s) => ({ ...s, speaker: speakerName(s.key) })) : lastSegments).filter((s) => s.final);
}

// A translation that says the same as the original (the sentence already was in the target language) is noise.
const plain = (text) => String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// A line spoken in the target language comes back from the model reworded, not translated ("Who is" -> "Who's").
// Such a "translation" shares most of its words with the original; a real one shares next to none.
function rewording(original, translated) {
  const a = plain(original).split(' ').filter(Boolean);
  const b = plain(translated).split(' ').filter(Boolean);
  if (!a.length || !b.length) return false;
  const left = new Map();
  for (const w of a) left.set(w, (left.get(w) || 0) + 1);
  let common = 0;
  for (const w of b) if (left.get(w)) { common++; left.set(w, left.get(w) - 1); }
  const share = (2 * common) / (a.length + b.length);
  // short lines need near identity: "Hallo David Miller" and "Hello David Miller" share two of three words
  // 0.75: a German line with an English phrase in it ("Bitte for the record notieren") shares 0.6 with its translation
  return share >= (Math.min(a.length, b.length) >= 5 ? 0.75 : 0.85);
}
// text 1 of a line: as spoken, or its rendering in the fixed first language
const text1 = (s) => s.first || s.text;
const realTranslation = (s) => (s.translation && plain(s.translation) !== plain(text1(s)) ? s.translation : '');

function transcriptText(segments) {
  return segments.map((s) => `[${clock(s.time)}] ${s.speaker}: ${text1(s)}` + (realTranslation(s) ? `\n           => ${realTranslation(s)}` : '')).join('\n') + '\n';
}

// Markdown: the speaker as a heading line once per turn, the translation as a quote under its sentence
function transcriptMarkdown(segments) {
  const out = [`# ${t('transcriptFile')} ${stamp().date}`];
  let speaker = null;
  for (const s of segments) {
    if (s.speaker !== speaker) {
      speaker = s.speaker;
      out.push('', `**${speaker}** · ${clock(s.time)}`);
    }
    out.push('', text1(s));
    if (realTranslation(s)) out.push('', `> ${realTranslation(s)}`);
  }
  return out.join('\n') + '\n';
}

const transcriptAs = (format, segments) => (format === 'md' ? transcriptMarkdown(segments) : transcriptText(segments));

// Posts the transcript as a file into the chat of the room of the current (or last) call.
// The call as plain text for the summary model: one paragraph per speaker turn, originals only.
function transcriptForSummary(segments) {
  const turns = [];
  for (const s of segments) {
    const last = turns[turns.length - 1];
    if (last && last.speaker === s.speaker) last.text += ' ' + s.text;
    else turns.push({ speaker: s.speaker, text: s.text });
  }
  return turns.map((x) => `${x.speaker}: ${x.text}`).join('\n\n');
}

// The summary of the transcript as it stands, made by the model chosen in the settings. Kept until the
// transcript or the summary settings change, so copying and posting one after the other asks the model once.
let lastSummary = null; // { mark, text }
let summaryRun = null;
let summaryError = '';
let summaryServer = null; // the model process while a summary is being made here, so that quitting can end it
// what the window shows on its summary tab
const summaryState = () => ({ text: lastSummary ? lastSummary.text : '', busy: !!summaryRun, error: summaryError });
const pushSummary = () => toUi('ui:summary', summaryState());
function makeSummary() {
  const segments = currentSegments();
  if (!segments.length) return Promise.reject(new Error(t('errorNoTranscript')));
  const template = settings.summaryPrompt.trim() || DEFAULT_PROMPT;
  const provider = settings.summaryProvider;
  const mark = JSON.stringify([segments.length, segments[segments.length - 1].text, provider, settings.summaryModel, settings.summaryBaseUrl, settings.summaryLanguage, template]);
  if (lastSummary && lastSummary.mark === mark) return Promise.resolve(lastSummary.text);
  if (summaryRun && summaryRun.mark === mark) return summaryRun.promise;
  const promise = (async () => {
    let server = null;
    try {
      log(t('statusSummarizing'));
      let options = { baseUrl: settings.summaryBaseUrl, apiKey: summaryKey(), model: settings.summaryModel };
      if (provider === 'builtin') {
        try {
          server = summaryServer = await localLlm.start(modelsRoot, settings.summaryModel);
        } catch (e) {
          throw new Error(e.code === 'missing' ? t('errorSummaryModelMissing', { model: settings.summaryModel }) : t('errorLlmStart', { message: e.message }));
        }
        options = { baseUrl: server.baseUrl + '/v1', apiKey: server.key, model: settings.summaryModel };
      }
      const text = await summarize({
        provider,
        options,
        template,
        language: settings.summaryLanguage,
        transcript: transcriptForSummary(segments),
        participants: call ? participantsOf(call) : lastParticipants,
        onProgress: (done, total) => total > 1 && log(t('statusSummaryPart', { done, total })),
      });
      lastSummary = { mark, text };
      log(t('statusSummaryDone'));
      return text;
    } catch (e) {
      summaryError = t('errorSummary', { message: e.message || String(e) });
      throw new Error(summaryError);
    } finally {
      if (server) server.stop();
      summaryServer = null;
      summaryRun = null;
      pushSummary();
    }
  })();
  summaryRun = { mark, promise };
  summaryError = '';
  pushSummary();
  return promise;
}

// What is copied, saved or posted: the transcript, the summary, or the summary followed by the transcript.
// what = 'transcript' | 'summary' | 'both'; without the summary switched on it is always the transcript.
async function shareContent(what, format) {
  const share = await buildShare(what, format);
  // test runs: a copy of everything handed out, to look at afterwards
  if (process.env.PAPAGEI_SHARE_LOG) fs.writeFileSync(path.join(process.env.PAPAGEI_SHARE_LOG, `${what}.${format}`), share.content, 'utf8');
  return share;
}
async function buildShare(what, format) {
  const segments = currentSegments();
  if (!segments.length) throw new Error(t('errorNoTranscript'));
  const { date, time } = stamp();
  const transcriptName = `${t('transcriptFile')} ${date} ${time}.${format}`;
  if (!settings.summary || (what !== 'summary' && what !== 'both')) return { name: transcriptName, content: transcriptAs(format, segments) };
  const head = `${format === 'md' ? '# ' : ''}${t('summaryFile')} ${date}\n\n`;
  const summary = head + (await makeSummary()).trim() + '\n';
  if (what === 'summary') return { name: `${t('summaryFile')} ${date} ${time}.${format}`, content: summary };
  return { name: transcriptName, content: summary + (format === 'md' ? '\n---\n\n' : '\n\n') + transcriptAs(format, segments) };
}

async function sendTranscript(what) {
  const segments = currentSegments();
  if (!segments.length) throw new Error(t('errorNoTranscript'));
  const target = parseCallUrl(call ? call.url : lastUrl);
  if (!target) throw new Error(t('errorNoTranscript'));
  // the login goes only to the server it was stored for, and only encrypted
  const account = ncAccount(target.host);
  if (!account || !account.password || !target.base.startsWith('https://')) throw new Error(t('errorChatAccount', { server: target.host }));
  const format = settings.chatFormat === 'txt' ? 'txt' : 'md';
  // "both" goes to the chat as two files, the summary last so that it is the one in view;
  // in one file under the transcript's name the summary was easy to miss
  const files = what === 'both' && settings.summary ? [await shareContent('transcript', format), await shareContent('summary', format)] : [await shareContent(what, format)];
  const name = files.map((f) => f.name).join(', ');
  try {
    for (const f of files) await uploadToChat({ base: target.base, token: target.token, user: account.user, password: account.password, name: f.name, content: f.content });
  } catch (e) {
    if (e.code === 'login') throw new Error(t('errorChatLogin'));
    if (e.code === 'share') throw new Error(t('errorChatShare'));
    throw new Error(t('errorChatFailed', { message: e.message || String(e) }));
  }
  log(t('statusChatSent', { name }));
  return true;
}

function state() {
  return { running: !!call, paused: !!(call && call.paused), settings: publicSettings(), models: models.list(modelsRoot), llmModels: localLlm.list(modelsRoot), summaryPromptDefault: DEFAULT_PROMPT, summary: summaryState(), version: app.getVersion(), lang: lang(), strings: { ...i18n.LANGUAGES.en, ...i18n.LANGUAGES[lang()] } };
}

function callConfig() {
  const svg = (name) => {
    try {
      return 'data:image/svg+xml;base64,' + fs.readFileSync(path.join(__dirname, '..', 'assets', name)).toString('base64');
    } catch {
      return '';
    }
  };
  const logoDataUrl = svg('logo-nav-dark.svg');
  return {
    parrotDataUrl: svg('papagei.svg'), layout: settings.layout, videoOutput: settings.videoOutput, cameraSafeWidth: settings.cameraSafeWidth, cameraScale: settings.cameraScale, fontSize: settings.fontSize, noticeSeconds: settings.noticeSeconds, texts: { product: 'Papagei', title: t('videoTitle'), live: noticeTexts(true), silent: noticeTexts(false) }, colors: COLORS, logoDataUrl, botName: settings.botName, debug: !!process.env.PAPAGEI_DEBUG };
}

// ------------------------------------------------------------------ IPC
ipcMain.on('call:config', (e) => {
  // the room password only goes to pages of the call's own server
  let host = '';
  try {
    host = new URL(e.senderFrame.url).host;
  } catch {}
  // our own page gets what it needs to connect to Talk directly
  const ours = call && call.direct && e.sender === call.win.webContents && e.senderFrame.url.startsWith('file:');
  e.returnValue = { ...callConfig(), roomPassword: host && host === roomHost ? roomPassword : '', ...(ours ? { direct: call.direct.config } : {}) };
});

ipcMain.on('call:pcm', (e, key, samples) => {
  if (!call || e.sender !== call.win.webContents || call.paused) return;
  streamFor(key).feed(samples instanceof Float32Array ? samples : new Float32Array(samples));
});

ipcMain.on('call:event', (e, ev) => {
  if (!call || e.sender !== call.win.webContents) return;
  if (ev.type === 'name') {
    call.names.set(ev.sid, ev.name);
    // a session can sit in the room (Talk open in a browser tab) without being in the call
    if (ev.inCall) call.present.add(ev.sid);
    pushCaptions();
  } else if (ev.type === 'track') {
    call.present.add(ev.key);
    log(`audio track from ${speakerName(ev.key)}`);
  } else if (ev.type === 'trackEnded') {
    endStream(ev.key);
  } else if (ev.type === 'video') {
    log(`caption video started (${ev.kind})`);
  } else if (ev.type === 'password') {
    // the room wants a password: ask for it in the app window, the answer comes back as ui:roomPassword
    log(t(ev.wrong ? 'passwordWrong' : 'passwordNeeded'));
    toUi('ui:passwordNeeded', { wrong: !!ev.wrong });
  } else if (ev.type === 'log') {
    log(ev.text);
  } else if (ev.type === 'webCheck') {
    // Talk's web page does not look as expected (see call-preload.js)
    log(ev.joined ? t('warnControls', { names: ev.missing.join(', ') }) : t('warnJoin'));
  } else if (ev.type === 'direct' && call.direct) {
    onDirect(ev);
  }
});

ipcMain.handle('ui:state', () => state());
// Takes over changed settings; what can change during a call takes effect at once.
// Translation switched on or off, or given another language, during the call: the lines from now on follow it.
// a translator into one language, by the model chosen in the settings (llm = the model running on this computer)
function translatorTo(llm, target) {
  if (settings.translateProvider === 'builtin') return llm.translator(target, settings.language);
  return createTranslator(settings.translateProvider, { baseUrl: settings.translateBaseUrl, apiKey: translateKey(), model: settings.translateModel, target });
}
async function retarget() {
  const c = call;
  if (translating() && settings.translateProvider === 'builtin') {
    if (!c.llm) {
      log(t('statusLlmStarting'));
      try {
        const llm = await localLlm.start(modelsRoot, settings.translateModel);
        if (call !== c || c.llm) return llm.stop(); // the call ended meanwhile, or a second switch was faster
        c.llm = llm;
        log(t('statusLlmReady', { device: llm.kind === 'gpu' ? 'GPU' : 'CPU' }));
      } catch (e) {
        throw new Error(e.code === 'missing' ? t('errorLlmMissing', { model: settings.translateModel }) : t('errorLlmStart', { message: e.message }));
      }
    }
  }
  c.translator = settings.translate ? translatorTo(c.llm, settings.targetLanguage) : null;
  c.translator1 = settings.firstLanguage ? translatorTo(c.llm, settings.firstLanguage) : null;
  c.chat.translating = !!c.translator;
  c.chat.first = !!c.translator1;
}

function applySettings(rest) {
  const chatBefore = chatMode();
  const targetBefore = settings.targetLanguage;
  const translateBefore = settings.translate;
  const firstBefore = settings.firstLanguage;
  for (const k of Object.keys(rest)) if (k in DEFAULTS && !k.endsWith('Enc') && !k.endsWith('Choices') && k !== 'ncAccounts') settings[k] = rest[k];
  // remembered per provider, so switching away and back brings address and model back
  settings.cloudChoices = { ...settings.cloudChoices, [settings.cloudProvider]: { url: settings.cloudBaseUrl, model: settings.cloudModel } };
  settings.translateChoices = { ...settings.translateChoices, [settings.translateProvider]: { url: settings.translateBaseUrl, model: settings.translateModel } };
  settings.summaryChoices = { ...settings.summaryChoices, [settings.summaryProvider]: { url: settings.summaryBaseUrl, model: settings.summaryModel } };
  if (call && (settings.targetLanguage !== targetBefore || settings.translate !== translateBefore || settings.firstLanguage !== firstBefore)) retarget().catch((e) => log(e.message));
  if (call && chatMode() !== chatBefore) {
    // switched during the call: say so in the chat when it starts; when it stops, post what is still waiting
    if (chatMode() === 'off') {
      const now = settings.chatLive;
      settings.chatLive = chatBefore;
      chatFlush(call.chat, 1500);
      settings.chatLive = now;
      call.chat.announced = false;
    } else chatAnnounce(call.chat);
  }
}

ipcMain.handle('ui:save', (_e, patch) => {
  const { apiKey: key, translateKey: tKey, summaryKey: sKey, ...rest } = patch;
  applySettings(rest);
  if (typeof key === 'string' && key) settings.cloudKeysEnc = { ...settings.cloudKeysEnc, [settings.cloudProvider]: safeStorage.encryptString(key).toString('base64') };
  if (typeof sKey === 'string' && sKey) settings.summaryKeysEnc = { ...settings.summaryKeysEnc, [settings.summaryProvider]: safeStorage.encryptString(sKey).toString('base64') };
  if (typeof tKey === 'string' && tKey) settings.translateKeysEnc = { ...settings.translateKeysEnc, [settings.translateProvider]: safeStorage.encryptString(tKey).toString('base64') };
  saveSettings();
  if (call && !call.win.isDestroyed()) {
    if (settings.showCallWindow) call.win.show();
    else call.win.hide();
  }
  pushCaptions();
  return state();
});
// Open-source components shown in the settings: versions and licences come from the installed packages.
const COMPONENTS = [
  { pkg: 'electron', name: 'Electron', use: 'useElectron', url: 'https://www.electronjs.org' },
  { pkg: 'transcribe-cpp', name: 'transcribe.cpp', use: 'useTranscribe', url: 'https://github.com/handy-computer/transcribe.cpp' },
  { pkg: 'koffi', name: 'Koffi', use: 'useKoffi', url: 'https://koffi.dev' },
  { pkg: 'sherpa-onnx-node', name: 'sherpa-onnx', use: 'useSherpa', url: 'https://github.com/k2-fsa/sherpa-onnx' },
  { pkg: '@anthropic-ai/sdk', name: 'Anthropic SDK', use: 'useAnthropic', url: 'https://github.com/anthropics/anthropic-sdk-typescript' },
  { name: 'llama.cpp', use: 'useLlama', license: 'MIT', url: 'https://github.com/ggml-org/llama.cpp' },
  { name: 'Silero VAD', use: 'useSilero', license: 'MIT', url: 'https://github.com/snakers4/silero-vad' },
  { name: 'Handy', use: 'useHandy', license: 'MIT', url: 'https://github.com/cjpais/Handy' },
];
ipcMain.handle('ui:components', () =>
  COMPONENTS.map(({ pkg, ...c }) => {
    if (!pkg) return c;
    try {
      const p = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'node_modules', pkg, 'package.json'), 'utf8'));
      return { ...c, version: p.version, license: p.license };
    } catch {
      return c;
    }
  })
);
ipcMain.handle('ui:openLink', (_e, url) => {
  // only the links of the list above, opened in the user's browser
  if (url === 'https://ce-data.de/' || COMPONENTS.some((c) => c.url === url) || localLlm.LLM_MODELS.some((m) => m.page === url)) shell.openExternal(url);
});
// The models a service offers, asked with the stored key: { ids } or { ids: [], error } with the reason.
const modelList = async (run) => {
  try {
    return { ids: await run() };
  } catch (err) {
    return { ids: [], error: String((err && err.message) || err) };
  }
};
ipcMain.handle('ui:speechModels', () => modelList(() => listModels(settings.cloudProvider, settings.cloudBaseUrl, apiKey(), 'speech')));
ipcMain.handle('ui:summaryModels', () => modelList(() => listModels(settings.summaryProvider, settings.summaryBaseUrl, summaryKey())));
ipcMain.handle('ui:llmModels', () => modelList(() => listModels(settings.translateProvider, settings.translateBaseUrl, translateKey())));
ipcMain.handle('ui:setupProblem', () => setupProblem());
ipcMain.handle('ui:start', async (_e, url) => {
  await startCall(url);
  return state();
});
ipcMain.handle('ui:roomPassword', async (_e, password) => {
  if (pendingPassword) {
    // the direct client is waiting for it before it enters the room
    const resolve = pendingPassword;
    pendingPassword = null;
    if (password) roomPassword = password;
    return resolve(password || '');
  }
  if (!call) return;
  if (!password) return stopCall(); // cancelled
  roomPassword = password;
  // let the password page try once more with the new password
  await call.win.webContents.executeJavaScript("sessionStorage.removeItem('papageiPasswordTries')").catch(() => {});
  call.win.webContents.reload();
});
ipcMain.handle('ui:pause', (_e, paused) => {
  setPaused(!!paused);
  return state();
});
ipcMain.handle('ui:stop', async () => {
  await stopCall();
  return state();
});
ipcMain.handle('ui:download', async (_e, id) => {
  let last = 0;
  await models.download(modelsRoot, id, (done, total) => {
    if (Date.now() - last > 300 || done === total) {
      last = Date.now();
      toUi('ui:progress', { id, done, total });
    }
  });
  return state();
});
ipcMain.handle('ui:llmDownload', async (_e, id) => {
  let last = 0;
  try {
    await localLlm.download(modelsRoot, id, (done, total) => {
      if (Date.now() - last > 300 || done === total) {
        last = Date.now();
        toUi('ui:progress', { id, done, total });
      }
    });
  } catch (e) {
    log(e.message);
  }
  return state();
});
// what = 'transcript' | 'summary' | 'both' (see shareContent); a failure is said in the status line
ipcMain.handle('ui:saveTranscript', async (_e, what) => {
  const summaryOnly = settings.summary && what === 'summary';
  const res = await dialog.showSaveDialog(ui, {
    defaultPath: `${t(summaryOnly ? 'summaryFile' : 'transcriptFile')} ${stamp().date}.${summaryOnly ? 'md' : 'txt'}`,
    filters: summaryOnly ? [{ name: 'Markdown', extensions: ['md'] }, { name: 'Text', extensions: ['txt'] }] : [{ name: 'Text', extensions: ['txt'] }, { name: 'Markdown', extensions: ['md'] }],
  });
  if (res.canceled || !res.filePath) return false;
  try {
    fs.writeFileSync(res.filePath, (await shareContent(what, /\.md$/i.test(res.filePath) ? 'md' : 'txt')).content, 'utf8');
    return true;
  } catch (e) {
    log(e.message);
    return false;
  }
});
// the button on the summary tab: make it now, anew if there is one already
ipcMain.handle('ui:makeSummary', async () => {
  lastSummary = null;
  await makeSummary().catch((e) => log(e.message));
  return summaryState();
});
ipcMain.handle('ui:copyTranscript', async (_e, what) => {
  try {
    clipboard.writeText((await shareContent(what, 'md')).content);
    log(t('statusCopied'));
    return true;
  } catch (e) {
    log(e.message);
    return false;
  }
});

// Sign-in with Nextcloud: opens the confirmation page in the user's browser and waits for the app password.
let ncLogin = null;
// copy = put the sign-in link on the clipboard instead of opening the default browser
ipcMain.handle('ui:ncLogin', async (_e, address, copy) => {
  if (ncLogin) ncLogin.cancel();
  ncLogin = null;
  const raw = String(address || '').trim();
  if (!raw) return { ok: false, message: t('ncLoginNeedServer') };
  let flow;
  try {
    const target = parseCallUrl(raw); // a call link is fine too: its server is what we need
    flow = await startLogin(target ? target.base : /^https?:\/\//i.test(raw) ? raw : 'https://' + raw);
  } catch (e) {
    return { ok: false, message: t('ncLoginFailed', { message: e.message || String(e) }) };
  }
  ncLogin = flow;
  if (copy) clipboard.writeText(flow.url);
  else shell.openExternal(flow.url);
  try {
    const got = await flow.wait();
    if (ncLogin === flow) ncLogin = null;
    if (!got) return { ok: false, message: '' };
    setNcAccount(got.server, got.user, got.password);
    return { ok: true, message: t('ncLoginDone', { user: got.user }), state: state() };
  } catch (e) {
    if (ncLogin === flow) ncLogin = null;
    return { ok: false, message: t('ncLoginFailed', { message: e.message || String(e) }) };
  }
});
// an account typed in by hand (user name + app password)
ipcMain.handle('ui:ncAccountAdd', (_e, { address, user, password }) => {
  const raw = String(address || '').trim();
  const target = parseCallUrl(raw);
  let server;
  try {
    server = new URL(target ? target.base : /^https?:\/\//i.test(raw) ? raw : 'https://' + raw);
  } catch {
    return { ok: false, message: t('ncLoginNeedServer') };
  }
  if (!raw || server.protocol !== 'https:' || !user || !password) return { ok: false, message: t('ncLoginNeedServer') };
  setNcAccount(server.origin + server.pathname.replace(/\/+$/, ''), String(user).trim(), password);
  return { ok: true, message: t('ncLoginDone', { user: String(user).trim() }), state: state() };
});
ipcMain.handle('ui:ncAccountRemove', (_e, host) => {
  settings.ncAccounts = (settings.ncAccounts || []).filter((a) => hostOf(a.server) !== host);
  saveSettings();
  return state();
});
ipcMain.handle('ui:ncLoginCancel', () => {
  if (ncLogin) ncLogin.cancel();
  ncLogin = null;
});
ipcMain.handle('ui:sendTranscript', async (_e, what) => {
  // no account for the server of this call: the window asks what to do (sign in, or paste by hand in the browser)
  const target = parseCallUrl(call ? call.url : lastUrl);
  if (target && currentSegments().length && !(ncAccount(target.host) || {}).password) return { needAccount: true, host: target.host, server: target.base };
  try {
    return { ok: await sendTranscript(what) };
  } catch (e) {
    log(e.message);
    return { ok: false };
  }
});
// The way without an account: transcript to the clipboard, the room in the user's own browser (where they are
// usually signed in), paste with Ctrl+V.
ipcMain.handle('ui:openChat', async (_e, what) => {
  const target = parseCallUrl(call ? call.url : lastUrl);
  if (!target || !currentSegments().length) {
    log(t('errorNoTranscript'));
    return false;
  }
  let share;
  try {
    share = await shareContent(what, settings.chatFormat === 'txt' ? 'txt' : 'md');
  } catch (e) {
    log(e.message);
    return false;
  }
  // as a file, so that the paste becomes an attachment; where that is not possible, as text
  let asFile = false;
  try {
    const dir = path.join(app.getPath('temp'), 'Papagei');
    fs.mkdirSync(dir, { recursive: true });
    for (const old of fs.readdirSync(dir)) fs.rmSync(path.join(dir, old), { force: true }); // transcripts of earlier calls
    const file = path.join(dir, share.name);
    fs.writeFileSync(file, share.content, 'utf8');
    asFile = await copyFile(file);
  } catch {}
  if (!asFile) clipboard.writeText(share.content);
  shell.openExternal(`${target.base}/call/${encodeURIComponent(target.token)}`);
  log(t(asFile ? 'statusChatOpenedFile' : 'statusChatOpened'));
  return true;
});

// ------------------------------------------------------------------ start
// Models always live in the normal profile; test runs can use a profile of their own (PAPAGEI_USER_DATA)
// so that they never touch the settings or the call session of a normally started Papagei.
const defaultUserData = app.getPath('userData');
if (process.env.PAPAGEI_USER_DATA) app.setPath('userData', process.env.PAPAGEI_USER_DATA);
else if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => {
  if (ui && !ui.isDestroyed()) {
    if (ui.isMinimized()) ui.restore();
    ui.focus();
  }
});

app.whenReady().then(async () => {
  loadSettings();
  modelsRoot = path.join(defaultUserData, 'models');
  ui = new BrowserWindow({
    width: 980,
    height: 760,
    title: 'Papagei',
    icon: path.join(__dirname, '..', 'assets', 'icon.ico'),
    webPreferences: { preload: path.join(__dirname, 'ui', 'ui-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  ui.setMenuBarVisibility(false);
  await ui.loadFile(path.join(__dirname, 'ui', 'index.html'));
  // right-click menu for the input fields (Electron has none of its own)
  ui.webContents.on('context-menu', (_e, params) => {
    const items = [];
    if (params.isEditable) {
      items.push({ label: t('cut'), role: 'cut', enabled: params.editFlags.canCut });
      items.push({ label: t('copy'), role: 'copy', enabled: params.editFlags.canCopy });
      items.push({ label: t('paste'), role: 'paste', enabled: params.editFlags.canPaste });
      items.push({ type: 'separator' }, { label: t('selectAll'), role: 'selectAll' });
    } else if (params.selectionText) {
      items.push({ label: t('copy'), role: 'copy' });
    }
    if (items.length) Menu.buildFromTemplate(items).popup({ window: ui });
  });
  // closing the app during a call: hang up first, then close
  ui.on('close', (ev) => {
    if (!call) return;
    ev.preventDefault();
    stopCall().finally(() => ui.destroy());
  });
  ui.on('closed', () => app.quit());
  // test runs: change settings during the call, e.g. PAPAGEI_SET_LATER='40:{"videoOutput":"none"};;70:{"videoOutput":"screen"}'
  for (const step of (process.env.PAPAGEI_SET_LATER || '').split(';;').filter(Boolean)) {
    const at = step.indexOf(':');
    setTimeout(() => {
      applySettings(JSON.parse(step.slice(at + 1)));
      log(`settings changed: ${step.slice(at + 1)}`);
      pushCaptions();
    }, Number(step.slice(0, at)) * 1000);
  }
  // test runs: end the call like the Beenden button after N seconds, then quit
  if (process.env.PAPAGEI_STOP_AFTER) setTimeout(() => stopCall().finally(() => process.env.PAPAGEI_STOP_KEEP || app.quit()), Number(process.env.PAPAGEI_STOP_AFTER) * 1000);
  if (process.env.PAPAGEI_AUTOSTART_URL) {
    startCall(process.env.PAPAGEI_AUTOSTART_URL).catch((e) => log(`start failed: ${e.message}`));
  }
});

app.on('window-all-closed', () => app.quit());
// never leave the translation model's process behind
process.on('exit', () => {
  if (call && call.llm) call.llm.stop();
  if (summaryServer) summaryServer.stop();
});
