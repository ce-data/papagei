'use strict';
const $ = (id) => document.getElementById(id);
const fields = ['uiLanguage', 'botName', 'talkClient', 'engine', 'localEngine', 'language', 'targetLanguage', 'firstLanguage', 'layout', 'videoOutput', 'translateProvider', 'translateBaseUrl', 'translateModel', 'cloudProvider', 'cloudBaseUrl', 'cloudModel', 'chatFormat', 'chatLive', 'summaryProvider', 'summaryBaseUrl', 'summaryModel', 'summaryLanguage', 'chatAutoContent'];
const CLOUD = {
  tensorx: { url: 'https://api.tensorx.ai/v1', model: 'Systran/faster-whisper-large-v3' },
  openai: { url: 'https://api.openai.com/v1', model: 'gpt-4o-transcribe' },
};
const PROVIDERS = {
  tensorx: { url: 'https://api.tensorx.ai/v1', model: 'deepseek/deepseek-v4.1-flash-1214' },
  openai: { url: 'https://api.openai.com/v1', model: 'gpt-5-mini' },
  anthropic: { url: 'https://api.anthropic.com', model: 'claude-sonnet-5-5' },
  local: { url: 'http://localhost:11434/v1', model: '' },
  builtin: { url: '', model: 'hy-mt3-1.8b' },
};
// for the summary the same services, with the model Papagei runs itself for summaries
const SUMMARY_PROVIDERS = { ...PROVIDERS, builtin: { url: '', model: 'gemma-4-e4b' } };
let current = null;
let strings = {};
const t = (key, vars = {}) => (strings[key] || key).replace(/\{(\w+)\}/g, (_m, n) => (n in vars ? vars[n] : ''));

// puts the texts of the chosen app language into the page
function applyLanguage(state) {
  strings = state.strings;
  document.documentElement.lang = state.lang;
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll('[data-i18n-placeholder]')) el.placeholder = t(el.dataset.i18nPlaceholder);
  const names = new Intl.DisplayNames([state.lang], { type: 'language' });
  for (const el of document.querySelectorAll('option[data-lang]')) el.textContent = names.of(el.dataset.lang);
  renderComponents();
}

function render(state) {
  current = state;
  applyLanguage(state);
  $('version').textContent = state.version ? `Papagei ${state.version}` : '';
  $('about').textContent = `Papagei ${state.version || ''} · ${t('claim')} · by ce-data`;
  $('chatAuto').checked = state.settings.chatAuto;
  renderAccounts();
  for (const f of fields) $(f).value = state.settings[f];
  $('translate').checked = state.settings.translate;
  $('showCallWindow').checked = state.settings.showCallWindow;
  $('fontSize').value = state.settings.fontSize;
  // Both tabs work the same way: the provider decides which of key, address and model name are asked for.
  const speechCloud = state.settings.engine === 'cloud';
  $('speechProvider').value = speechCloud ? state.settings.cloudProvider : 'builtin';
  $('apiKey').placeholder = state.settings.hasApiKey ? t('keySaved') : t('keyMissing');
  $('apiKey').closest('label').hidden = !speechCloud;
  $('cloudBaseUrl').closest('label').hidden = !(speechCloud && state.settings.cloudProvider === 'custom');
  $('cloudModel').closest('.grid').hidden = !speechCloud;
  // the target language also on the main screen; without translation set up there is nothing to choose
  const main = $('targetLanguageMain');
  main.textContent = '';
  main.append(Object.assign(document.createElement('option'), { value: '', textContent: t('translateNone') }));
  for (const o of $('targetLanguage').options) main.append(o.cloneNode(true));
  main.value = state.settings.translate ? state.settings.targetLanguage : '';
  main.disabled = !state.settings.translateReady;
  main.title = state.settings.translateReady ? '' : t('translateOffHint');
  // text 1: as spoken, or a fixed language
  const first = $('firstLanguageMain');
  first.textContent = '';
  for (const o of $('firstLanguage').options) first.append(o.cloneNode(true));
  first.value = state.settings.firstLanguage;
  first.disabled = main.disabled;
  first.title = main.title;
  $('summary').checked = state.settings.summary;
  $('summaryAuto').checked = state.settings.summaryAuto;
  // what is posted automatically is only a question once there is a summary
  // without a summary the choice is: post the transcript, or ask first
  const auto = $('chatAutoContent');
  for (const o of auto.options) o.hidden = !state.settings.summary && (o.value === 'summary' || o.value === 'both');
  auto.value = !state.settings.summary && state.settings.chatAutoContent !== 'ask' ? 'transcript' : state.settings.chatAutoContent;
  $('viewTabs').hidden = !state.settings.summary;
  if (!state.settings.summary) showView('transcript');
  renderSummary(state.summary);
  $('summaryPrompt').value = state.settings.summaryPrompt || state.summaryPromptDefault || '';
  // the placeholders are named literally in this hint
  $('summaryPromptHint').textContent = t('summaryPromptHint', { language: '{language}', transcript: '{transcript}' });
  $('start').disabled = state.running;
  $('stop').disabled = !state.running;
  $('pause').disabled = !state.running;
  $('pause').textContent = t(state.paused ? 'resume' : 'pause');
  $('pause').classList.toggle('on', !!state.paused);
  paused = !!state.paused;
  renderModels();
}

// A list of models to pick from, used by both tabs. groups = [[title or '', [{ id, name, cells, installed }]]];
// a model with installed === false gets a download button.
function modelTable(table, { head = [], groups, chosen, empty, onPick, onDownload }) {
  const columns = head.length + 2;
  const cell = (tr, text, cls) => {
    const td = document.createElement('td');
    if (cls) td.className = cls;
    td.textContent = text;
    tr.append(td);
    return td;
  };
  table.textContent = '';
  if (head.length) {
    const tr = document.createElement('tr');
    for (const key of ['model', ...head, '']) {
      const th = document.createElement('th');
      th.textContent = key ? t(key) : '';
      tr.append(th);
    }
    table.append(tr);
  }
  let rows = 0;
  for (const [title, list] of groups) {
    if (!list.length) continue;
    if (title) {
      const g = document.createElement('tr');
      g.className = 'group';
      cell(g, t(title)).colSpan = columns;
      table.append(g);
    }
    for (const m of list) {
      rows++;
      const missing = m.installed === false;
      const tr = document.createElement('tr');
      tr.className = 'model' + (m.id === chosen ? ' selected' : '') + (missing ? ' missing' : '');
      cell(tr, m.name, 'name');
      for (const text of m.cells || []) cell(tr, text);
      const action = cell(tr, !missing && m.id === chosen ? '✓' : '');
      if (missing) {
        const b = document.createElement('button');
        b.textContent = t('download');
        b.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          b.disabled = true;
          try {
            render(await onDownload(m.id));
          } catch (err) {
            $('log').textContent = String(err.message || err);
            b.disabled = false;
          }
        });
        action.append(b);
      }
      tr.addEventListener('click', () => onPick(m.id));
      table.append(tr);
    }
  }
  if (!rows) {
    const tr = document.createElement('tr');
    tr.className = 'none';
    cell(tr, empty || '').colSpan = columns;
    table.append(tr);
  }
}

// where the progress of a running download is shown: the info line under the list it was started from
let busyInfo = null;
const downloading = (info, run) => async (id) => {
  busyInfo = info;
  try {
    return await run(id);
  } finally {
    busyInfo = null;
  }
};

// What the chosen cloud services offer, asked with the stored key, and what to say about it.
let speechIds = [];
let speechStatus = '';

// A service's models as a dropdown. Its last entry opens the name field, for a model that is not on the list;
// without a list only the name field is there.
const OTHER = '\u0000other';
const typing = new Set(); // selects where "other model" was chosen and the name is being typed
function modelSelect(selectId, inputId, ids) {
  const select = $(selectId);
  const input = $(inputId);
  select.textContent = '';
  for (const id of ids) select.add(new Option(id, id));
  select.add(new Option(t('otherModel'), OTHER));
  const known = ids.includes(input.value) && !typing.has(selectId);
  select.value = known ? input.value : OTHER;
  select.closest('label').hidden = !ids.length;
  input.closest('label').hidden = known;
}
for (const [selectId, inputId] of [['cloudModelSelect', 'cloudModel'], ['translateModelSelect', 'translateModel'], ['summaryModelSelect', 'summaryModel']]) {
  $(selectId).addEventListener('change', () => {
    if ($(selectId).value === OTHER) {
      typing.add(selectId);
      $(inputId).closest('label').hidden = false;
      $(inputId).focus();
    } else {
      typing.delete(selectId);
      $(inputId).value = $(selectId).value;
      save();
    }
  });
  $(inputId).addEventListener('change', () => typing.delete(selectId));
}

// Speech models: on this computer what is downloaded first, then the rest by accuracy; at a service its list.
function renderModels() {
  const s = current.settings;
  const cloud = s.engine === 'cloud';
  $('modelList').closest('.modelbox').hidden = cloud;
  if (cloud) {
    modelSelect('cloudModelSelect', 'cloudModel', speechIds);
    $('modelInfo').textContent = [speechStatus, t('cloudHint')].filter(Boolean).join(' ');
    return;
  }
  const pct = (v) => (v == null ? '–' : v.toFixed(1) + ' %');
  const row = (m) => {
    const e = m.errorPercent || {};
    return { ...m, cells: [m.languages.length === 1 ? m.languages[0].toUpperCase() : String(m.languages.length), m.sizeText, e.de == null && e.en == null ? '–' : `${pct(e.de)} / ${pct(e.en)}`] };
  };
  const byError = (a, b) => ((a.errorPercent || {}).de ?? 99) - ((b.errorPercent || {}).de ?? 99) || a.name.localeCompare(b.name);
  const rest = current.models.filter((m) => !m.installed);
  modelTable($('modelList'), {
    head: ['colLanguages', 'colSize', 'colErrors'],
    groups: [
      ['groupInstalled', current.models.filter((m) => m.installed).sort(byError).map(row)],
      ['groupMulti', rest.filter((m) => m.languages.length > 1).sort(byError).map(row)],
      ['groupSingle', rest.filter((m) => m.languages.length === 1).sort((a, b) => a.languages[0].localeCompare(b.languages[0]) || a.name.localeCompare(b.name)).map(row)],
    ],
    chosen: s.engine,
    onPick: (id) => {
      $('engine').value = id;
      $('localEngine').value = id;
      save();
    },
    onDownload: downloading($('modelInfo'), (id) => window.api.download(id)),
  });
  const m = current.models.find((x) => x.id === s.engine);
  $('modelInfo').textContent = m ? `${m.name}: ${m.description}` : '';
}

// Translation and summary each have a provider, a key, an address and a model, shown the same way: the models
// Papagei runs itself as a list with download buttons, those of a service as a dropdown.
const LLM = {
  translate: { use: 'translate', provider: 'translateProvider', key: 'translateKey', hasKey: 'hasTranslateKey', url: 'translateBaseUrl', model: 'translateModel', select: 'translateModelSelect', list: 'llmList', state: 'llmState', page: 'llmPage', hint: 'llmHint', localHint: 'llmHint', cloudHint: 'translateCloudHint', ids: [], status: '' },
  summary: { use: 'summary', provider: 'summaryProvider', key: 'summaryKey', hasKey: 'hasSummaryKey', url: 'summaryBaseUrl', model: 'summaryModel', select: 'summaryModelSelect', list: 'summaryList', state: 'summaryState', page: 'summaryPage', hint: 'summaryModelHint', localHint: 'summaryLocalHint', cloudHint: 'summaryCloudHint', ids: [], status: '' },
};
function renderLlmSection(c) {
  const s = current.settings;
  const provider = s[c.provider];
  const builtin = provider === 'builtin';
  $(c.key).placeholder = s[c.hasKey] ? t('keySaved') : t('keyMissing');
  $(c.key).closest('label').hidden = ['builtin', 'local'].includes(provider);
  $(c.url).closest('label').hidden = !['local', 'custom'].includes(provider);
  $(c.model).closest('.grid').hidden = builtin;
  const local = (current.llmModels || []).filter((x) => (x.use || 'translate') === c.use);
  const m = builtin ? local.find((x) => x.id === s[c.model]) : null;
  $(c.list).closest('.modelbox').hidden = !builtin;
  if (builtin) {
    const row = (x) => ({ ...x, cells: [x.sizeText, x.license] });
    modelTable($(c.list), {
      head: ['colSize', 'colLicense'],
      groups: [
        ['groupInstalled', local.filter((x) => x.installed).map(row)],
        ['groupAvailable', local.filter((x) => !x.installed).map(row)],
      ],
      chosen: s[c.model],
      onPick: (id) => {
        $(c.model).value = id;
        save();
      },
      onDownload: downloading($(c.state), (id) => window.api.llmDownload(id)),
    });
  } else modelSelect(c.select, c.model, c.ids);
  $(c.state).textContent = m ? `${m.name}: ${m.description}` : builtin ? '' : c.status;
  $(c.page).textContent = m ? t('llmPage') : '';
  $(c.page).onclick = (e) => {
    e.preventDefault();
    if (m) window.api.openLink(m.page);
  };
  $(c.hint).textContent = builtin ? t(c.localHint) : ['local', 'custom'].includes(provider) ? '' : t(c.cloudHint);
}
const renderLlm = () => Object.values(LLM).forEach(renderLlmSection);

// Asks the chosen services for their models and says how that went.
async function refreshModelLists() {
  const s = current.settings;
  const speech = s.engine === 'cloud';
  const status = (r) => (r.error ? t('modelsError', { error: r.error }) : r.ids.length ? t('modelsFound', { count: r.ids.length }) : t('modelsNone'));
  const none = { ids: [] };
  const asked = { translate: s.translateProvider !== 'builtin', summary: s.summaryProvider !== 'builtin' };
  speechStatus = speech ? t('modelsLoading') : '';
  for (const [name, c] of Object.entries(LLM)) c.status = asked[name] ? t('modelsLoading') : '';
  renderModels();
  renderLlm();
  const [a, b, d] = await Promise.all([speech ? window.api.speechModels() : none, asked.translate ? window.api.llmModels() : none, asked.summary ? window.api.summaryModels() : none]);
  speechIds = a.ids;
  speechStatus = speech ? status(a) : '';
  for (const [name, r] of [['translate', b], ['summary', d]]) Object.assign(LLM[name], { ids: r.ids, status: asked[name] ? status(r) : '' });
  renderModels();
  renderLlm();
}
// confirms a typed key: stores it and fetches the model list with it
for (const id of ['apiKeyOk', 'translateKeyOk', 'summaryKeyOk']) $(id).addEventListener('click', save);

$('firstLanguageMain').addEventListener('change', () => {
  $('firstLanguage').value = $('firstLanguageMain').value;
  save();
});
$('targetLanguageMain').addEventListener('change', () => {
  const lang = $('targetLanguageMain').value; // '' = no translation
  $('translate').checked = !!lang;
  if (lang) $('targetLanguage').value = lang;
  save();
});

async function save() {
  const prompt = $('summaryPrompt').value.trim();
  const patch = { summary: $('summary').checked, summaryAuto: $('summaryAuto').checked, summaryPrompt: prompt === (current.summaryPromptDefault || '').trim() ? '' : prompt, translate: $('translate').checked, showCallWindow: $('showCallWindow').checked, chatAuto: $('chatAuto').checked, fontSize: Number($('fontSize').value) || 22 };
  for (const f of fields) patch[f] = $(f).value;
  if ($('apiKey').value) patch.apiKey = $('apiKey').value;
  if ($('translateKey').value) patch.translateKey = $('translateKey').value;
  if ($('summaryKey').value) patch.summaryKey = $('summaryKey').value;
  $('summaryKey').value = '';
  $('apiKey').value = '';
  $('translateKey').value = '';
  render(await window.api.save(patch));
  refreshModelLists();
}

$('speechProvider').addEventListener('change', () => {
  const provider = $('speechProvider').value;
  if (provider === 'builtin') $('engine').value = $('localEngine').value || 'parakeet-ultra';
  else {
    $('engine').value = 'cloud';
    $('cloudProvider').value = provider;
    // what was used with this provider last, else its defaults
    const preset = (current.settings.cloudChoices || {})[provider] || CLOUD[provider] || { url: '', model: '' };
    $('cloudBaseUrl').value = preset.url;
    $('cloudModel').value = preset.model;
  }
  save();
});
$('translateProvider').addEventListener('change', () => {
  const provider = $('translateProvider').value;
  const preset = (current.settings.translateChoices || {})[provider] || PROVIDERS[provider] || { url: '', model: '' };
  if (preset) {
    $('translateBaseUrl').value = preset.url;
    $('translateModel').value = preset.model;
  }
});
$('summaryProvider').addEventListener('change', () => {
  const provider = $('summaryProvider').value;
  const preset = (current.settings.summaryChoices || {})[provider] || SUMMARY_PROVIDERS[provider] || { url: '', model: '' };
  $('summaryBaseUrl').value = preset.url;
  $('summaryModel').value = preset.model;
});
$('summaryPromptReset').addEventListener('click', () => {
  $('summaryPrompt').value = current.summaryPromptDefault || '';
  save();
});
for (const id of [...fields, 'translate', 'showCallWindow', 'fontSize', 'apiKey', 'translateKey', 'chatAuto', 'summary', 'summaryAuto', 'summaryKey', 'summaryPrompt']) $(id).addEventListener('change', save);

// With the summary switched on, copying, saving and posting first ask what is meant: 'transcript', 'summary'
// or 'both'; null = cancelled. Making the summary can take a while, so the button stays off meanwhile.
// ask = the question at the end of a call ("post now?"), which is also put when there is only a transcript
function chooseContent(ask = false) {
  if (!current.settings.summary && !ask) return Promise.resolve('transcript');
  const dialog = $('contentDialog');
  $('contentTitle').textContent = t(ask ? 'askTitle' : 'contentTitle');
  $('contentText').textContent = t(!ask ? 'contentText' : current.settings.summary ? 'askText' : 'askTextTranscript');
  for (const b of dialog.querySelectorAll('button[data-content=summary], button[data-content=both]')) b.hidden = !current.settings.summary;
  return new Promise((resolve) => {
    const buttons = [...dialog.querySelectorAll('button[data-content]')];
    // answered at the click itself: the dialog's close event can come late while the window is not being drawn
    const done = (answer) => {
      for (const b of buttons) b.removeEventListener('click', pick);
      dialog.removeEventListener('close', closed);
      resolve(answer);
    };
    const pick = (e) => {
      const answer = e.currentTarget.dataset.content || null;
      done(answer);
      dialog.close();
    };
    const closed = () => done(null); // Esc
    for (const b of buttons) b.addEventListener('click', pick);
    dialog.addEventListener('close', closed);
    dialog.showModal();
  });
}
async function withContent(button, run) {
  const what = await chooseContent();
  if (!what) return;
  button.disabled = true;
  try {
    await run(what);
  } finally {
    button.disabled = false;
  }
}

$('start').addEventListener('click', async () => {
  try {
    await save();
    // nothing joins while the speech model (or the translation) is not set up: say what to do instead
    const problem = await window.api.setupProblem();
    if (problem) {
      $('setupText').textContent = problem.message;
      $('setupOpen').onclick = () => {
        $('setupDialog').close();
        $('mainView').hidden = true;
        $('settingsView').hidden = false;
        showTab(problem.tab);
      };
      $('setupCancel').onclick = () => $('setupDialog').close();
      $('setupDialog').showModal();
      return;
    }
    $('start').disabled = true;
    render(await window.api.start($('url').value));
  } catch (e) {
    $('log').textContent = String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    $('start').disabled = false;
  }
});
// pause: the bot stays in the call but writes nothing down until it is resumed
let paused = false;
$('pause').addEventListener('click', async () => render(await window.api.pause(!paused)));
$('stop').addEventListener('click', async () => render(await window.api.stop()));
$('save').addEventListener('click', () => withContent($('save'), (what) => window.api.saveTranscript(what)));
// the ce-data logo leads to the website, in the user's browser
$('cedataLink').addEventListener('click', (e) => {
  e.preventDefault();
  window.api.openLink('https://ce-data.de/');
});
$('copy').addEventListener('click', () => withContent($('copy'), (what) => window.api.copyTranscript(what)));
// the stored Nextcloud accounts, one per server
function renderAccounts() {
  const box = $('ncAccounts');
  box.textContent = '';
  const list = current.settings.ncAccounts || [];
  if (!list.length) box.textContent = t('ncNoAccounts');
  for (const a of list) {
    const row = document.createElement('div');
    row.className = 'account';
    const name = document.createElement('span');
    name.textContent = `${a.host} · ${a.user}`;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = t('ncRemove');
    remove.addEventListener('click', async () => render(await window.api.ncAccountRemove(a.host)));
    row.append(name, remove);
    box.append(row);
  }
}
$('ncAdd').addEventListener('click', async () => {
  const res = await window.api.ncAccountAdd({ address: $('ncServer').value, user: $('ncUser').value, password: $('ncPassword').value });
  if (res.state) {
    for (const id of ['ncServer', 'ncUser', 'ncPassword']) $(id).value = '';
    render(res.state);
  }
  $('ncLoginState').textContent = res.message;
});
// sign-in with Nextcloud: the browser opens, we wait for the confirmation there
let signingIn = false;
// copy = the link goes to the clipboard, for a browser of one's own choice
async function signIn(copy) {
  if (signingIn) return window.api.ncLoginCancel();
  signingIn = true;
  $('ncLogin').textContent = t('ncLoginCancel');
  $('ncLoginCopy').disabled = true;
  $('ncLoginState').textContent = t(copy ? 'ncLoginCopied' : 'ncLoginWaiting');
  const res = await window.api.ncLogin($('ncServer').value || $('url').value, copy);
  signingIn = false;
  if (res.state) {
    $('ncServer').value = '';
    render(res.state);
  }
  $('ncLogin').textContent = t('ncLogin');
  $('ncLoginCopy').disabled = false;
  $('ncLoginState').textContent = res.message;
}
$('ncLogin').addEventListener('click', () => signIn(false));
$('ncLoginCopy').addEventListener('click', () => signIn(true));
let sendWhat = 'transcript'; // what the account dialog's choices go on with
async function post(what) {
  sendWhat = what;
  const res = await window.api.sendTranscript(what);
  if (res.needAccount) {
    accountServer = res.server;
    $('accountTitle').textContent = t('accountTitle', { server: res.host });
    $('accountDialog').showModal();
  }
}
$('send').addEventListener('click', () => withContent($('send'), post));
// automatic posting set to "ask": the call has ended, the user says what goes to the chat (or nothing)
window.api.on('ui:askPost', async () => {
  const what = await chooseContent(true);
  if (!what) return;
  $('send').disabled = true;
  try {
    await post(what);
  } finally {
    $('send').disabled = false;
  }
});
// no Nextcloud account for the server of this call: sign in now, or paste by hand in the browser
let accountServer = '';
$('accountCancel').addEventListener('click', () => $('accountDialog').close());
$('accountBrowser').addEventListener('click', () => {
  $('accountDialog').close();
  window.api.openChat(sendWhat);
});
// copy = the sign-in link goes to the clipboard instead of the default browser
async function accountSignIn(copy) {
  $('accountDialog').close();
  $('log').textContent = t(copy ? 'ncLoginCopied' : 'ncLoginWaiting');
  const res = await window.api.ncLogin(accountServer, copy);
  if (res.state) render(res.state);
  $('log').textContent = res.message;
  if (res.ok) await window.api.sendTranscript(sendWhat);
}
$('accountSignIn').addEventListener('click', () => accountSignIn(false));
$('accountCopy').addEventListener('click', () => accountSignIn(true));
// the room is password-protected: ask, hand the answer to the bot (empty = cancel, the bot leaves)
window.api.on('ui:passwordNeeded', ({ wrong }) => {
  $('passwordHint').textContent = t(wrong ? 'passwordWrong' : 'passwordNeeded');
  $('roomPassword').value = '';
  $('passwordDialog').showModal();
  $('roomPassword').focus();
});
$('passwordCancel').addEventListener('click', () => $('passwordDialog').close('cancel'));
$('passwordDialog').addEventListener('close', () => {
  const ok = $('passwordDialog').returnValue === 'ok';
  window.api.roomPassword(ok ? $('roomPassword').value : '');
  $('roomPassword').value = '';
});

window.api.on('ui:log', (text) => ($('log').textContent = text));
window.api.on('ui:state', render);
window.api.on('ui:progress', (p) => {
  const text = t('downloading', { percent: Math.round((p.done / p.total) * 100) });
  $('log').textContent = text;
  if (busyInfo) busyInfo.textContent = text;
});
// Main screen: the transcript and, with the summary switched on, the summary on a tab of its own.
function showView(name) {
  for (const b of document.querySelectorAll('.viewtabs button')) b.classList.toggle('active', b.dataset.view === name);
  $('transcript').hidden = name !== 'transcript';
  $('summaryPane').hidden = name !== 'summary';
}
for (const b of document.querySelectorAll('.viewtabs button')) b.addEventListener('click', () => showView(b.dataset.view));

// The little Markdown a summary uses (headings, bullets, bold), built from text nodes only.
function markdownInto(box, text) {
  box.textContent = '';
  const inline = (el, line) => {
    for (const [i, piece] of line.split('**').entries()) {
      if (!piece) continue;
      if (i % 2) el.append(Object.assign(document.createElement('strong'), { textContent: piece }));
      else el.append(piece);
    }
    return el;
  };
  let list = null;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    const bullet = line.match(/^(?:[*+-]|\d+[.)])\s+(.*)$/);
    if (bullet) {
      if (!list) box.append((list = document.createElement('ul')));
      list.append(inline(document.createElement('li'), bullet[1]));
      continue;
    }
    list = null;
    if (!line || /^-{3,}$/.test(line)) continue;
    box.append(inline(document.createElement(heading ? (heading[1].length === 1 ? 'h2' : 'h3') : 'p'), heading ? heading[2] : line));
  }
}
function renderSummary(sum = {}) {
  $('summaryMake').textContent = t(sum.text ? 'summaryRemake' : 'summaryMake');
  $('summaryMake').disabled = !!sum.busy;
  $('summaryStatus').textContent = sum.busy ? t('statusSummarizing') : sum.error || (sum.text ? '' : t('summaryEmpty'));
  markdownInto($('summaryView'), sum.text);
}
$('summaryMake').addEventListener('click', async () => renderSummary(await window.api.makeSummary()));
window.api.on('ui:summary', renderSummary);

window.api.on('ui:segments', (segments) => {
  const box = $('transcript');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  box.textContent = '';
  for (const s of segments) {
    const div = document.createElement('div');
    div.className = 'seg';
    const who = document.createElement('div');
    who.className = 'who';
    if (s.color) who.style.color = s.color;
    who.textContent = `${s.speaker} · ${new Date(s.time).toLocaleTimeString(current ? current.lang : undefined)}`;
    const text = document.createElement('div');
    text.textContent = s.text;
    if (!s.final) text.className = 'interim';
    div.append(who, text);
    if (s.translation) {
      const tr = document.createElement('div');
      tr.className = 'tr';
      tr.textContent = s.translation;
      div.append(tr);
    }
    box.append(div);
  }
  if (atBottom) box.scrollTop = box.scrollHeight;
});

$('openSettings').addEventListener('click', () => {
  $('mainView').hidden = true;
  $('settingsView').hidden = false;
});
$('back').addEventListener('click', () => {
  $('settingsView').hidden = true;
  $('mainView').hidden = false;
});

let componentList = [];
function renderComponents() {
  $('components').textContent = '';
  for (const c of componentList) {
    const tr = document.createElement('tr');
    const name = document.createElement('td');
    const a = document.createElement('a');
    a.textContent = c.name;
    a.addEventListener('click', () => window.api.openLink(c.url));
    name.append(a);
    const use = document.createElement('td');
    use.textContent = t(c.use);
    const lic = document.createElement('td');
    lic.textContent = [c.version, c.license].filter(Boolean).join(' · ');
    tr.append(name, use, lic);
    $('components').append(tr);
  }
}
window.api.components().then((list) => {
  componentList = list;
  renderComponents();
});

// settings are split into tabs
function showTab(name) {
  for (const b of document.querySelectorAll('.tabs button')) b.classList.toggle('active', b.dataset.tab === name);
  for (const f of document.querySelectorAll('fieldset[data-tab]')) f.hidden = f.dataset.tab !== name;
}
for (const b of document.querySelectorAll('.tabs button')) b.addEventListener('click', () => showTab(b.dataset.tab));
showTab('general');

window.api.state().then((s) => {
  render(s);
  refreshModelLists();
});
