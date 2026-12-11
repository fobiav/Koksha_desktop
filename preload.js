'use strict';
// Мост между сайтом Koksha и программой. Открываем только нужные функции
// и только для адреса твоего сервера.
const { contextBridge, ipcRenderer } = require('electron');

// Адрес сервера спрашиваем у программы напрямую: в режиме sandbox
// process.argv в preload может не содержать наших аргументов.
let origin = '';
try { origin = ipcRenderer.sendSync('koksha-origin') || ''; } catch { /* пусто */ }
if (!origin) {
  const arg = (process.argv || []).find((a) => a.startsWith('--koksha-origin='));
  origin = arg ? arg.slice('--koksha-origin='.length) : '';
}

if (location.protocol === 'file:' && location.pathname.endsWith('diag.html')) {
  contextBridge.exposeInMainWorld('kokshaDiag', {
    start: () => ipcRenderer.invoke('diag-start'),
    stop: () => ipcRenderer.invoke('audio-stop'),
    stats: () => ipcRenderer.invoke('audio-stats'),
    openLogs: () => ipcRenderer.invoke('open-logs'),
    info: () => ipcRenderer.invoke('app-info'),
  });
} else if (location.protocol === 'file:') {
  // Экран первого запуска / нет связи
  contextBridge.exposeInMainWorld('kokshaSetup', {
    save: (url) => ipcRenderer.invoke('setup-save', url),
    retry: () => ipcRenderer.invoke('setup-retry'),
    info: () => ipcRenderer.invoke('app-info'),
  });
} else if (location.protocol.startsWith('http')) {
  ipcRenderer.send('log', `Мост: страница ${location.origin}, сервер ${origin || '(нет)'} → ${origin && location.origin === origin ? 'подключён' : 'НЕ подключён'}`);
}
if (location.protocol.startsWith('http') && origin && location.origin === origin) {
  // Порт со звуком компьютера передаём в страницу
  ipcRenderer.on('audio-port', (e) => window.postMessage('koksha-audio-port', location.origin, e.ports));
  const updateListeners = new Set();
  ipcRenderer.on('update-status', (e, st) => updateListeners.forEach((fn) => { try { fn(st); } catch { /* пропуск */ } }));

  contextBridge.exposeInMainWorld('kokshaDesktop', {
    getSources: () => ipcRenderer.invoke('get-sources'),
    selectSource: (id, loopback) => ipcRenderer.invoke('select-source', id, loopback),
    startSystemAudio: () => ipcRenderer.invoke('audio-start'),
    stopSystemAudio: () => ipcRenderer.invoke('audio-stop'),
    info: () => ipcRenderer.invoke('app-info'),
    checkUpdates: () => ipcRenderer.invoke('update-check'),
    updateStatus: () => ipcRenderer.invoke('update-status'),
    installUpdate: () => ipcRenderer.invoke('update-install'),
    onUpdate: (fn) => { updateListeners.add(fn); },
    getSettings: () => ipcRenderer.invoke('settings-get'),
    setSettings: (s) => ipcRenderer.invoke('settings-set', s),
    setUnread: (n) => ipcRenderer.send('set-unread', n),
    changeServer: () => ipcRenderer.invoke('change-server'),
    audioStats: () => ipcRenderer.invoke('audio-stats'),
    openDiag: () => ipcRenderer.invoke('open-diag'),
    openLogs: () => ipcRenderer.invoke('open-logs'),
    log: (msg) => ipcRenderer.send('log', msg),
  });
}
