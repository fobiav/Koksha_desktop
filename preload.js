'use strict';
// Мост между сайтом Koksha и программой. Открываем только нужные функции
// и только для адреса твоего сервера.
const { contextBridge, ipcRenderer } = require('electron');

// Адрес сервера спрашиваем у программы напрямую: в режиме sandbox
// process.argv в preload может не содержать наших аргументов.
let origin = '';
try { origin = ipcRenderer.sendSync('koksha-origin') || ''; } catch { /* пусто */ }

const titlebar = (t) => ipcRenderer.send('titlebar', t);

if (location.protocol === 'file:' && location.pathname.endsWith('diag.html')) {
  contextBridge.exposeInMainWorld('kokshaDiag', {
    start: () => ipcRenderer.invoke('diag-start'),
    stop: () => ipcRenderer.invoke('audio-stop'),
    stats: () => ipcRenderer.invoke('audio-stats'),
    openLogs: () => ipcRenderer.invoke('open-logs'),
    info: () => ipcRenderer.invoke('app-info'),
  });
} else if (location.protocol === 'file:' && location.pathname.endsWith('update.html')) {
  // Окно «Обновить / Запустить эту версию»
  contextBridge.exposeInMainWorld('kokshaUpdate', { choose: (n) => ipcRenderer.send('update-choice', n) });
} else if (location.protocol === 'file:' && location.pathname.endsWith('ctlbar.html')) {
  // Панель удалённого управления поверх экрана
  contextBridge.exposeInMainWorld('kokshaCtl', {
    onState: (fn) => ipcRenderer.on('ctl-state', (e, st) => fn(st)),
    set: (st) => ipcRenderer.send('ctl-set', st),
    stop: () => ipcRenderer.send('ctl-stop'),
  });
} else if (location.protocol === 'file:') {
  // Экран «нет связи» / смена сервера
  contextBridge.exposeInMainWorld('kokshaSetup', {
    save: (url) => ipcRenderer.invoke('setup-save', url),
    retry: () => ipcRenderer.invoke('setup-retry'),
    info: () => ipcRenderer.invoke('app-info'),
    defaultUrl: () => ipcRenderer.invoke('setup-default'),
    titlebar,
  });
} else if (location.protocol.startsWith('http')) {
  ipcRenderer.send('log', `Мост: страница ${location.origin}${location.pathname}, сервер ${origin || '(нет)'} → ${origin && location.origin === origin ? 'подключён' : 'НЕ подключён'}`);
}

const ours = location.protocol.startsWith('http') && origin && location.origin === origin;

if (ours && location.pathname === '/overlay.html') {
  // Прозрачное окно с рисунками поверх своего экрана
  const dataListeners = new Set();
  const modeListeners = new Set();
  ipcRenderer.on('overlay-data', (e, msg) => dataListeners.forEach((fn) => { try { fn(msg); } catch { /* пропуск */ } }));
  ipcRenderer.on('overlay-interactive', (e, on) => modeListeners.forEach((fn) => { try { fn(on); } catch { /* пропуск */ } }));
  contextBridge.exposeInMainWorld('kokshaOverlay', {
    onData: (fn) => { dataListeners.add(fn); },
    onInteractive: (fn) => { modeListeners.add(fn); },
    draw: (msg) => ipcRenderer.send('overlay-draw', msg),
    setInteractive: (on) => ipcRenderer.invoke('overlay-interactive', on),
  });
} else if (ours) {
  // Порт со звуком компьютера передаём в страницу
  ipcRenderer.on('audio-port', (e) => window.postMessage('koksha-audio-port', location.origin, e.ports));
  const updateListeners = new Set();
  ipcRenderer.on('update-status', (e, st) => updateListeners.forEach((fn) => { try { fn(st); } catch { /* пропуск */ } }));
  const overlayListeners = new Set();
  const overlayModeListeners = new Set();
  const notifyClickListeners = new Set();
  ipcRenderer.on('notify-click', (e, ch) => notifyClickListeners.forEach((fn) => { try { fn(ch); } catch { /* пропуск */ } }));
  ipcRenderer.on('overlay-draw', (e, msg) => overlayListeners.forEach((fn) => { try { fn(msg); } catch { /* пропуск */ } }));
  ipcRenderer.on('overlay-interactive', (e, on) => overlayModeListeners.forEach((fn) => { try { fn(on); } catch { /* пропуск */ } }));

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
    setUnread: (n, badge) => ipcRenderer.send('set-unread', n, badge || null),
    setBusy: (on) => ipcRenderer.send('set-busy', !!on),
    setSpeaking: (on) => ipcRenderer.send('speaking', !!on),   // рамка значка в трее, пока говоришь
    titlebar,
    focusMain: () => ipcRenderer.send('focus-main'),
    setOnTop: (on) => ipcRenderer.send('win-on-top', !!on),
    // Защита от скриншотов (секретные чаты)
    setProtect: (on) => ipcRenderer.send('win-protect', !!on),
    // Удалённое управление: показывающий разрешил — программа нажимает за зрителя
    ctlStart: (st) => ipcRenderer.send('ctl-start', st),
    ctlInput: (ev) => ipcRenderer.send('ctl-input', ev),
    ctlStop: () => ipcRenderer.send('ctl-stop'),
    onCtl: (fn) => ipcRenderer.on('ctl-changed', (e, st) => fn(st)),
    // Запись демонстрации — по кускам прямо в файл в KokshaDownloads\\Записи
    recOpen: (name) => ipcRenderer.invoke('rec-open', String(name)),
    recChunk: (id, buf) => ipcRenderer.send('rec-chunk', id, buf),
    recClose: (id) => ipcRenderer.invoke('rec-close', id),
    popoutOnTop: (name, on) => ipcRenderer.send('popout-on-top', String(name), !!on),
    // Системное уведомление Windows
    notify: (n) => ipcRenderer.send('notify', n),
    onNotifyClick: (fn) => { notifyClickListeners.add(fn); },
    changeServer: () => ipcRenderer.invoke('change-server'),
    audioStats: () => ipcRenderer.invoke('audio-stats'),
    openDiag: () => ipcRenderer.invoke('open-diag'),
    openLogs: () => ipcRenderer.invoke('open-logs'),
    log: (msg) => ipcRenderer.send('log', msg),
    // Рисунки поверх своего экрана
    overlayStart: () => ipcRenderer.invoke('overlay-start'),
    overlayStop: () => ipcRenderer.invoke('overlay-stop'),
    overlayInteractive: (on) => ipcRenderer.invoke('overlay-interactive', on),
    overlaySend: (msg) => ipcRenderer.send('overlay-data', msg),
    onOverlayDraw: (fn) => { overlayListeners.add(fn); },
    onOverlayMode: (fn) => { overlayModeListeners.add(fn); },
    // Кэш картинок и папка KokshaDownloads
    fileCache: true,
    fileCacheAuth: true,   // кэш умеет скачивать закрытые файлы (с cookie входа)
    cacheInfo: () => ipcRenderer.invoke('cache-info'),
    cacheClear: () => ipcRenderer.invoke('cache-clear'),
    openDownloads: () => ipcRenderer.invoke('open-downloads'),
  });
}
