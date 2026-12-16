'use strict';
const $ = (id) => document.getElementById(id);
const fields = ['uiLanguage', 'botName', 'talkClient', 'engine', 'language', 'targetLanguage', 'layout', 'videoOutput', 'translateProvider', 'translateBaseUrl', 'translateModel', 'cloudProvider', 'cloudBaseUrl', 'cloudModel', 'chatFormat', 'chatLive'];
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
  $('apiKey').placeholder = state.settings.hasApiKey ? t('keySaved') : t('keyMissing');
  const keyless = ['local', 'builtin'].includes(state.settings.translateProvider);
  $('translateKey').placeholder = keyless ? t('keyNotNeeded') : state.settings.hasTranslateKey ? t('keySaved') : t('keyMissing');
  $('translateKey').disabled = keyless;
  // the built-in translation has neither key nor address: without them the model moves up next to the provider
  const builtinTranslation = state.settings.translateProvider === 'builtin';
  $('translateKey').closest('label').hidden = builtinTranslation;
  $('translateBaseUrl').closest('label').hidden = builtinTranslation;
  renderLlm();
  $('cloudBaseUrl').disabled = state.settings.cloudProvider !== 'custom';
  $('translateBaseUrl').disabled = ['tensorx', 'anthropic', 'openai', 'builtin'].includes(state.settings.translateProvider);
  $('start').disabled = state.running;
  $('stop').disabled = !state.running;
  renderModels();
}

// Speech models as a table: what is downloaded first, then the rest by accuracy, one row per model.
function renderModels() {
  const table = $('modelList');
  const chosen = $('engine').value;
  const pct = (v) => (v == null ? '–' : v.toFixed(1) + ' %');
  const byError = (a, b) => ((a.errorPercent || {}).de ?? 99) - ((b.errorPercent || {}).de ?? 99) || a.name.localeCompare(b.name);
  const rest = current.models.filter((m) => !m.installed);
  const groups = [
    ['groupInstalled', current.models.filter((m) => m.installed).sort(byError)],
    ['groupMulti', rest.filter((m) => m.languages.length > 1).sort(byError)],
    ['groupSingle', rest.filter((m) => m.languages.length === 1).sort((a, b) => a.languages[0].localeCompare(b.languages[0]) || a.name.localeCompare(b.name))],
    ['groupCloud', [{ id: 'cloud', name: current.settings.cloudModel, cloud: true, installed: true }]],
  ];
  const cell = (tr, text, cls) => {
    const td = document.createElement('td');
    if (cls) td.className = cls;
    td.textContent = text;
    tr.append(td);
    return td;
  };
  table.textContent = '';
  const head = document.createElement('tr');
  for (const key of ['model', 'colLanguages', 'colSize', 'colErrors', '']) {
    const th = document.createElement('th');
    th.textContent = key ? t(key) : '';
    head.append(th);
  }
  table.append(head);
  for (const [title, list] of groups) {
    if (!list.length) continue;
    const g = document.createElement('tr');
    g.className = 'group';
    cell(g, t(title)).colSpan = 5;
    table.append(g);
    for (const m of list) {
      const tr = document.createElement('tr');
      tr.className = 'model' + (m.id === chosen ? ' selected' : '') + (m.installed ? '' : ' missing');
      cell(tr, m.name, 'name');
      if (m.cloud) cell(tr, t('cloudRow')).colSpan = 3;
      else {
        cell(tr, m.languages.length === 1 ? m.languages[0].toUpperCase() : String(m.languages.length));
        cell(tr, m.sizeText);
        const e = m.errorPercent || {};
        cell(tr, e.de == null && e.en == null ? '–' : `${pct(e.de)} / ${pct(e.en)}`);
      }
      const action = cell(tr, m.installed ? (m.id === chosen ? '✓' : '') : '');
      if (!m.installed) {
        const b = document.createElement('button');
        b.textContent = t('download');
        b.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          b.disabled = true;
          try {
            render(await window.api.download(m.id));
          } catch (e2) {
            $('log').textContent = String(e2.message || e2);
            b.disabled = false;
          }
        });
        action.append(b);
      }
      tr.addEventListener('click', () => {
        $('engine').value = m.id;
        save();
      });
      table.append(tr);
    }
  }
  const m = current.models.find((x) => x.id === chosen);
  $('modelInfo').textContent = m ? `${m.name}: ${m.description}` : t('cloudHint');
}

// Models the chosen translation service offers (asked with the stored key): a real list to pick from,
// plus a free text field for services that give no list or for a model that is not on it.
const OTHER = '\u0000other';
function modelPicker(selectId, inputId, load) {
  const select = $(selectId);
  const input = $(inputId);
  select.addEventListener('change', () => {
    if (select.value === OTHER) {
      input.hidden = false;
      input.focus();
    } else {
      input.value = select.value;
      save();
    }
  });
  return async () => {
    const ids = await load();
    select.textContent = '';
    if (!ids.length) {
      select.hidden = true;
      input.hidden = false;
      return;
    }
    for (const id of ids) select.add(new Option(id, id));
    select.add(new Option(t('otherModel'), OTHER));
    const known = ids.includes(input.value);
    select.value = known ? input.value : OTHER;
    select.hidden = false;
    input.hidden = known;
  };
}
// the built-in translation model: what is chosen, whether it is downloaded, and the button to get it
function renderLlm() {
  const builtin = current.settings.translateProvider === 'builtin';
  $('llmBox').hidden = !builtin;
  if (!builtin) return;
  const m = (current.llmModels || []).find((x) => x.id === current.settings.translateModel);
  $('llmDownload').hidden = !m || m.installed;
  $('llmState').textContent = m ? t(m.installed ? 'llmInstalled' : 'llmMissing', { name: m.name, size: m.sizeText, license: m.license }) : '';
  $('llmPage').textContent = m ? t('llmPage') : '';
  $('llmPage').onclick = (e) => {
    e.preventDefault();
    if (m) window.api.openLink(m.page);
  };
}
$('llmDownload').addEventListener('click', async () => {
  $('llmDownload').disabled = true;
  try {
    render(await window.api.llmDownload(current.settings.translateModel));
  } finally {
    $('llmDownload').disabled = false;
  }
});
const refreshLlmModels = modelPicker('translateModelSelect', 'translateModel', () => window.api.llmModels());
const refreshSpeechModels = modelPicker('cloudModelSelect', 'cloudModel', () => window.api.speechModels());
const refreshModelLists = () => Promise.all([refreshLlmModels(), refreshSpeechModels()]);

async function save() {
  const patch = { translate: $('translate').checked, showCallWindow: $('showCallWindow').checked, chatAuto: $('chatAuto').checked, fontSize: Number($('fontSize').value) || 22 };
  for (const f of fields) patch[f] = $(f).value;
  if ($('apiKey').value) patch.apiKey = $('apiKey').value;
  if ($('translateKey').value) patch.translateKey = $('translateKey').value;
  $('apiKey').value = '';
  $('translateKey').value = '';
  render(await window.api.save(patch));
  refreshModelLists();
}

$('cloudProvider').addEventListener('change', () => {
  const preset = CLOUD[$('cloudProvider').value];
  if (preset) {
    $('cloudBaseUrl').value = preset.url;
    $('cloudModel').value = preset.model;
  }
});
$('translateProvider').addEventListener('change', () => {
  const preset = PROVIDERS[$('translateProvider').value];
  if (preset) {
    $('translateBaseUrl').value = preset.url;
    $('translateModel').value = preset.model;
  }
});
for (const id of [...fields, 'translate', 'showCallWindow', 'fontSize', 'apiKey', 'translateKey', 'chatAuto']) $(id).addEventListener('change', save);

$('start').addEventListener('click', async () => {
  try {
    await save();
    $('start').disabled = true;
    render(await window.api.start($('url').value));
  } catch (e) {
    $('log').textContent = String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    $('start').disabled = false;
  }
});
$('stop').addEventListener('click', async () => render(await window.api.stop()));
$('save').addEventListener('click', () => window.api.saveTranscript());
// the ce-data logo leads to the website, in the user's browser
$('cedataLink').addEventListener('click', (e) => {
  e.preventDefault();
  window.api.openLink('https://ce-data.de/');
});
$('copy').addEventListener('click', () => window.api.copyTranscript());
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
$('ncLogin').addEventListener('click', async () => {
  if (signingIn) return window.api.ncLoginCancel();
  signingIn = true;
  $('ncLogin').textContent = t('ncLoginCancel');
  $('ncLoginState').textContent = t('ncLoginWaiting');
  const res = await window.api.ncLogin($('ncServer').value || $('url').value);
  signingIn = false;
  if (res.state) {
    $('ncServer').value = '';
    render(res.state);
  }
  $('ncLogin').textContent = t('ncLogin');
  $('ncLoginState').textContent = res.message;
});
$('send').addEventListener('click', async () => {
  $('send').disabled = true;
  try {
    const res = await window.api.sendTranscript();
    if (res.needAccount) {
      accountServer = res.server;
      $('accountTitle').textContent = t('accountTitle', { server: res.host });
      $('accountDialog').showModal();
    }
  } finally {
    $('send').disabled = false;
  }
});
// no Nextcloud account for the server of this call: sign in now, or paste by hand in the browser
let accountServer = '';
$('accountCancel').addEventListener('click', () => $('accountDialog').close());
$('accountBrowser').addEventListener('click', () => {
  $('accountDialog').close();
  window.api.openChat();
});
$('accountSignIn').addEventListener('click', async () => {
  $('accountDialog').close();
  $('log').textContent = t('ncLoginWaiting');
  const res = await window.api.ncLogin(accountServer);
  if (res.state) render(res.state);
  $('log').textContent = res.message;
  if (res.ok) await window.api.sendTranscript();
});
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
  if (!$('llmBox').hidden && !$('llmDownload').hidden) $('llmState').textContent = text;
});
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
