'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  state: () => ipcRenderer.invoke('ui:state'),
  save: (patch) => ipcRenderer.invoke('ui:save', patch),
  start: (url) => ipcRenderer.invoke('ui:start', url),
  roomPassword: (password) => ipcRenderer.invoke('ui:roomPassword', password),
  stop: () => ipcRenderer.invoke('ui:stop'),
  download: (id) => ipcRenderer.invoke('ui:download', id),
  llmDownload: (id) => ipcRenderer.invoke('ui:llmDownload', id),
  llmModels: () => ipcRenderer.invoke('ui:llmModels'),
  speechModels: () => ipcRenderer.invoke('ui:speechModels'),
  components: () => ipcRenderer.invoke('ui:components'),
  openLink: (url) => ipcRenderer.invoke('ui:openLink', url),
  saveTranscript: () => ipcRenderer.invoke('ui:saveTranscript'),
  sendTranscript: () => ipcRenderer.invoke('ui:sendTranscript'),
  openChat: () => ipcRenderer.invoke('ui:openChat'),
  copyTranscript: () => ipcRenderer.invoke('ui:copyTranscript'),
  ncLogin: (address) => ipcRenderer.invoke('ui:ncLogin', address),
  ncAccountAdd: (account) => ipcRenderer.invoke('ui:ncAccountAdd', account),
  ncAccountRemove: (host) => ipcRenderer.invoke('ui:ncAccountRemove', host),
  ncLoginCancel: () => ipcRenderer.invoke('ui:ncLoginCancel'),
  on: (channel, cb) => {
    if (['ui:log', 'ui:segments', 'ui:state', 'ui:progress', 'ui:passwordNeeded'].includes(channel)) ipcRenderer.on(channel, (_e, data) => cb(data));
  },
});
