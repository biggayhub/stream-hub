// The only bridge between the page and the app. Every call returns { ok, value | error }.
const { contextBridge, ipcRenderer } = require('electron');

const call = (name) => (...args) => ipcRenderer.invoke(name, ...args);
contextBridge.exposeInMainWorld('hub', {
  state: call('state'),
  selfInstall: call('self:install'),
  login: call('login'),
  logout: call('logout'),
  refresh: call('apps:refresh'),
  install: call('apps:install'),
  updateAll: call('apps:updateAll'),
  installFile: call('apps:installFile'),
  launch: call('apps:launch'),
  restartApp: call('apps:restart'),
  quitApp: call('apps:quit'),
  uninstall: call('apps:uninstall'),
  openFolder: call('apps:openFolder'),
  addRepo: call('apps:addRepo'),
  backupPlan: call('backup:plan'),
  backupList: call('backup:list'),
  backupDetails: call('backup:details'),
  backupRun: call('backup:run'),
  backupCancel: call('backup:cancel'),
  backupPause: call('backup:pause'),
  appsStop: call('apps:stop'),
  restore: call('backup:restore'),
  setPassword: call('backup:setPassword'),
  addFolder: call('backup:addFolder'),
  setSettings: call('settings:set'),
  chooseStreamRoot: call('settings:chooseStreamRoot'),
  openLink: call('openLink'),
  openPath: call('openPath'),
  window: call('window'),
  on: (channel, fn) => {
    if (!['state', 'busy', 'login'].includes(channel)) return;
    ipcRenderer.on(channel, (_e, payload) => fn(payload));
  },
});
