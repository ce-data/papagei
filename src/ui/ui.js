'use strict';
const $ = (id) => document.getElementById(id);
const fields = ['uiLanguage', 'botName', 'engine', 'language', 'targetLanguage', 'layout', 'videoOutput', 'translateProvider', 'translateBaseUrl', 'translateModel'];
const PROVIDERS = {
  tensorx: { url: 'https://api.tensorx.ai/v1', model: 'deepseek/deepseek-v4.1-flash-1214' },
  anthropic: { url: 'https://api.anthropic.com', model: 'claude-sonnet-5-5' },
  local: { url: 'http://localhost:11434/v1', model: '' },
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
  const engine = $('engine');
  engine.textContent = '';
  for (const m of state.models) {
    const o = new Option(m.label.replace('{languages}', t('languages')) + (m.installed ? '' : ` (${t('notDownloaded')})`), m.id);
    engine.add(o);
  }
  engine.add(new Option('Cloud: ' + state.settings.cloudModel, 'cloud'));
  for (const f of fields) $(f).value = state.settings[f];
  $('translate').checked = state.settings.translate;
  $('showCallWindow').checked = state.settings.showCallWindow;
  $('fontSize').value = state.settings.fontSize;
  $('apiKey').placeholder = state.settings.hasApiKey ? t('keySaved') : t('keyMissing');
  $('translateKey').placeholder = state.settings.translateProvider === 'local' ? t('keyNotNeeded') : state.settings.hasTranslateKey ? t('keySaved') : t('keyMissing');
  $('translateKey').disabled = state.settings.translateProvider === 'local';
  $('translateBaseUrl').disabled = ['tensorx', 'anthropic'].includes(state.settings.translateProvider);
  $('start').disabled = state.running;
  $('stop').disabled = !state.running;
  updateDownload();
}

function updateDownload() {
  const m = current.models.find((x) => x.id === $('engine').value);
  $('download').disabled = !m || m.installed;
  const e = m && m.errorPercent;
  const err = e ? ['de', 'en', 'pl', 'fr'].filter((l) => e[l] != null).map((l) => `${l.toUpperCase()} ${e[l].toFixed(1)} %`).join(', ') : '';
  $('modelInfo').textContent = m ? m.description + (err ? ` · ${t('wordErrorRate')}: ${err}` : '') : t('cloudHint');
}

async function refreshLlmModels() {
  const list = $('llmModels');
  list.textContent = '';
  for (const id of await window.api.llmModels()) list.append(new Option(id, id));
}

async function save() {
  const patch = { translate: $('translate').checked, showCallWindow: $('showCallWindow').checked, fontSize: Number($('fontSize').value) || 22 };
  for (const f of fields) patch[f] = $(f).value;
  if ($('apiKey').value) patch.apiKey = $('apiKey').value;
  if ($('translateKey').value) patch.translateKey = $('translateKey').value;
  $('apiKey').value = '';
  $('translateKey').value = '';
  render(await window.api.save(patch));
  refreshLlmModels();
}

$('translateProvider').addEventListener('change', () => {
  const preset = PROVIDERS[$('translateProvider').value];
  if (preset) {
    $('translateBaseUrl').value = preset.url;
    $('translateModel').value = preset.model;
  }
});
for (const id of [...fields, 'translate', 'showCallWindow', 'fontSize', 'apiKey', 'translateKey']) $(id).addEventListener('change', save);
$('engine').addEventListener('change', updateDownload);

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
$('download').addEventListener('click', async () => {
  $('download').disabled = true;
  try {
    render(await window.api.download($('engine').value));
  } catch (e) {
    $('log').textContent = String(e.message || e);
    updateDownload();
  }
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
window.api.on('ui:progress', (p) => ($('log').textContent = t('downloading', { percent: Math.round((p.done / p.total) * 100) })));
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

window.api.state().then((s) => {
  render(s);
  refreshLlmModels();
});
