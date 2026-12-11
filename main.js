'use strict';
// Koksha для Windows — оболочка над веб-версией мессенджера.
// Интерфейс грузится с твоего сервера (поэтому обновления сайта приходят сразу),
// а сама программа обновляется через GitHub Releases.

const {
  app, BrowserWindow, Tray, Menu, shell, session, desktopCapturer,
  ipcMain, MessageChannelMain, nativeImage, dialog,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { autoUpdater } = require('electron-updater');

app.setAppUserModelId('app.koksha.desktop');
// Не даём движку Chromium менять громкость микрофона в настройках Windows
// (иначе он подкручивает её сам, даже при выключенном автоусилении)
app.commandLine.appendSwitch('disable-features', 'WebRtcAllowInputVolumeAdjustment,WebRtcHybridAgc,WebRtcAnalogAgcClippingControl');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  main();
}

function main() {
  // ---------- Настройки программы ----------
  const settingsFile = path.join(app.getPath('userData'), 'settings.json');
  const DEFAULTS = { url: '', closeToTray: true, bounds: { width: 1280, height: 800 } };
  let settings = { ...DEFAULTS };
  try { settings = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(settingsFile, 'utf8')) }; } catch { /* первый запуск */ }
  const saveSettings = () => { try { fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2)); } catch { /* не критично */ } };

  // ---------- Журнал (для диагностики) ----------
  const logFile = path.join(app.getPath('userData'), 'koksha.log');
  const log = (...a) => {
    const line = `[${new Date().toISOString()}] ${a.join(' ')}\n`;
    try {
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > 1024 * 1024) fs.renameSync(logFile, logFile + '.old');
      fs.appendFileSync(logFile, line);
    } catch { /* не критично */ }
  };
  log('Запуск Koksha', app.getVersion(), process.platform, require('node:os').release());

  let win = null;
  let tray = null;
  let quitting = false;
  let lastUnread = 0;
  const originOf = (u) => { try { return new URL(u).origin; } catch { return ''; } };

  function loadApp() {
    if (settings.url) win.loadURL(settings.url);
    else win.loadFile(path.join(__dirname, 'setup.html'));
  }

  function createWindow() {
    const b = settings.bounds || {};
    win = new BrowserWindow({
      width: b.width || 1280, height: b.height || 800, x: b.x, y: b.y,
      minWidth: 420, minHeight: 520,
      backgroundColor: '#0e1621',
      title: 'Koksha',
      icon: path.join(__dirname, 'icon.png'),
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: true,
        additionalArguments: [`--koksha-origin=${originOf(settings.url)}`],
      },
    });
    if (b.maximized) win.maximize();
    win.once('ready-to-show', () => { if (!process.argv.includes('--hidden')) win.show(); });

    const rememberBounds = () => {
      if (win.isMinimized()) return;
      settings.bounds = { ...(win.isMaximized() ? settings.bounds : win.getBounds()), maximized: win.isMaximized() };
      saveSettings();
    };
    win.on('resize', rememberBounds);
    win.on('move', rememberBounds);

    // Крестик сворачивает в трей, как в Discord
    win.on('close', (e) => {
      if (!quitting && settings.closeToTray) { e.preventDefault(); win.hide(); }
    });
    win.on('focus', () => win.flashFrame(false));

    // Чужие ссылки открываем в обычном браузере
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (e, url) => {
      if (url.startsWith('file:')) return;
      if (settings.url && originOf(url) !== originOf(settings.url)) { e.preventDefault(); shell.openExternal(url); }
    });
    // Нет связи с сервером — показываем экран с кнопкой «Повторить»
    win.webContents.on('did-fail-load', (e, code, desc, url, isMain) => {
      if (!isMain || code === -3) return; // -3 = отменено, это нормально
      win.loadFile(path.join(__dirname, 'setup.html'), { query: { error: desc || String(code), url: settings.url } });
    });

    loadApp();
  }

  function createTray() {
    const img = nativeImage.createFromPath(path.join(__dirname, 'icon.png')).resize({ width: 16, height: 16 });
    tray = new Tray(img);
    tray.setToolTip('Koksha');
    const show = () => { win.show(); win.focus(); };
    tray.on('click', show);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Открыть Koksha', click: show },
      { label: 'Проверить обновления', click: () => checkUpdates(true) },
      { label: 'Проверка звука демонстрации', click: () => openDiag() },
      { label: 'Открыть папку с журналом', click: () => shell.openPath(app.getPath('userData')) },
      { type: 'separator' },
      { label: 'Выход', click: () => { quitting = true; app.quit(); } },
    ]));
  }

  // ---------- Разрешения: микрофон, камера, экран, уведомления ----------
  function setupPermissions() {
    const allowed = new Set(['media', 'notifications', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'display-capture', 'speaker-selection']);
    const fromApp = (wc) => wc && (wc.getURL().startsWith('file:') || originOf(wc.getURL()) === originOf(settings.url));
    session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(allowed.has(perm) && fromApp(wc)));
    session.defaultSession.setPermissionCheckHandler((wc, perm) => allowed.has(perm) && fromApp(wc));

    // Демонстрация экрана: источник выбирается в окне Koksha, а не в системном диалоге
    let pending = null;
    ipcMain.handle('select-source', (e, id, loopback) => { log('Экран: выбран источник', id, 'loopback =', !!loopback); pending = { id, loopback: !!loopback }; return true; });
    session.defaultSession.setDisplayMediaRequestHandler(async (req, cb) => {
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
        const chosen = (pending && sources.find((s) => s.id === pending.id)) || sources.find((s) => s.id.startsWith('screen')) || sources[0];
        const loopback = pending && pending.loopback;
        log('Экран: запрос показа, выбран заранее =', pending ? pending.id : 'нет', '→ показываю', chosen ? `${chosen.id} (${chosen.name})` : 'ничего', 'звук системы =', !!loopback);
        pending = null;
        if (!chosen) return cb({});
        cb(loopback ? { video: chosen, audio: 'loopback' } : { video: chosen });
      } catch { cb({}); }
    });
  }

  // ---------- Звук компьютера без звука самой Koksha ----------
  let audioProc = null;
  let audioStats = { running: false, bytes: 0, peak: 0, error: null };
  const helperPath = () => app.isPackaged
    ? path.join(process.resourcesPath, 'native', 'koksha-audio.exe')
    : path.join(__dirname, 'native', 'bin', 'koksha-audio.exe');

  function stopAudio() {
    if (audioProc) { log('Звук: остановлен, получено байт', audioStats.bytes); try { audioProc.kill(); } catch { /* уже */ } audioProc = null; }
    audioStats.running = false;
  }

  // Запуск модуля; onData получает целые кадры PCM (ArrayBuffer)
  function startAudio(onData) {
    return new Promise((resolve) => {
      stopAudio();
      audioStats = { running: false, bytes: 0, peak: 0, error: null };
      if (process.platform !== 'win32') return resolve({ ok: false, error: 'Только для Windows' });
      const exe = helperPath();
      log('Звук: запуск', exe, 'существует =', fs.existsSync(exe), 'pid =', process.pid);
      if (!fs.existsSync(exe)) { audioStats.error = 'Нет модуля захвата звука'; return resolve({ ok: false, error: audioStats.error }); }
      const proc = spawn(exe, [String(process.pid)], { windowsHide: true });
      audioProc = proc;
      let settled = false;
      let rest = Buffer.alloc(0);
      const done = (res) => { if (!settled) { settled = true; resolve(res); } };
      proc.stderr.on('data', (d) => {
        const text = String(d).trim();
        log('Звук (модуль):', text);
        if (text.includes('ready')) { audioStats.running = true; done({ ok: true }); }
        else if (text.includes('error')) audioStats.error = text;
      });
      proc.stdout.on('data', (chunk) => {
        const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
        const usable = buf.length - (buf.length % 4);
        rest = buf.subarray(usable);
        if (!usable) return;
        audioStats.bytes += usable;
        // пиковая громкость для окна проверки
        let peak = 0;
        for (let i = 0; i < usable; i += 64) { const v = Math.abs(buf.readInt16LE(i)); if (v > peak) peak = v; }
        audioStats.peak = Math.max(audioStats.peak * 0.85, peak / 32768);
        if (onData) onData(buf.buffer.slice(buf.byteOffset, buf.byteOffset + usable));
      });
      proc.on('exit', (code) => {
        log('Звук: модуль завершился, код', code);
        if (!audioStats.error && code) audioStats.error = `Модуль завершился с кодом ${code}`;
        done({ ok: false, error: audioStats.error || `Модуль захвата звука завершился (код ${code}). Нужна Windows 10 версии 2004 или новее.` });
        if (audioProc === proc) { audioProc = null; audioStats.running = false; }
      });
      proc.on('error', (err) => { log('Звук: ошибка запуска', err.message); audioStats.error = err.message; done({ ok: false, error: err.message }); });
      setTimeout(() => done({ ok: false, error: 'Модуль захвата звука не ответил' }), 4000);
    });
  }

  ipcMain.handle('audio-start', async (e) => {
    log('Звук: страница просит звук для демонстрации');
    const { port1, port2 } = new MessageChannelMain();
    const res = await startAudio((ab) => { try { port1.postMessage(ab); } catch { /* окно закрылось */ } });
    if (res.ok) e.sender.postMessage('audio-port', null, [port2]);
    log('Звук: старт для демонстрации →', JSON.stringify(res));
    return res;
  });
  ipcMain.handle('audio-stats', () => audioStats);
  ipcMain.handle('open-logs', () => shell.openPath(app.getPath('userData')));
  ipcMain.on('log', (e, msg) => log('Окно:', String(msg).slice(0, 500)));
  ipcMain.on('koksha-origin', (e) => { e.returnValue = originOf(settings.url); });

  // Окно проверки звука демонстрации
  let diagWin = null;
  function openDiag() {
    if (diagWin && !diagWin.isDestroyed()) { diagWin.focus(); return; }
    diagWin = new BrowserWindow({
      width: 460, height: 420, resizable: false, title: 'Проверка звука — Koksha', backgroundColor: '#17212b',
      icon: path.join(__dirname, 'icon.png'), autoHideMenuBar: true,
      webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
    });
    diagWin.loadFile(path.join(__dirname, 'diag.html'));
    diagWin.on('closed', () => { stopAudio(); diagWin = null; });
  }
  ipcMain.handle('diag-start', () => startAudio(null));
  ipcMain.handle('open-diag', () => { openDiag(); return true; });

  ipcMain.handle('audio-stop', () => { stopAudio(); return true; });

  ipcMain.handle('get-sources', async () => {
    log('Экран: страница открыла выбор источника');
    const list = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: true });
    return list
      .filter((s) => !/^Koksha$/i.test(s.name))
      .map((s) => ({ id: s.id, name: s.name, screen: s.id.startsWith('screen'), thumb: s.thumbnail.toDataURL(), icon: s.appIcon ? s.appIcon.toDataURL() : null }));
  });

  // ---------- Обновления программы ----------
  let updateState = { state: 'idle' };
  const sendUpdate = (st) => {
    updateState = st;
    if (win && !win.isDestroyed()) win.webContents.send('update-status', st);
  };
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => sendUpdate({ state: 'checking' }));
  autoUpdater.on('update-available', (i) => sendUpdate({ state: 'downloading', version: i.version, percent: 0 }));
  autoUpdater.on('update-not-available', () => sendUpdate({ state: 'none' }));
  autoUpdater.on('download-progress', (p) => sendUpdate({ state: 'downloading', version: updateState.version, percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', (i) => sendUpdate({ state: 'ready', version: i.version }));
  autoUpdater.on('error', (err) => sendUpdate({ state: 'error', error: String(err && err.message || err).slice(0, 200) }));
  function checkUpdates(manual = false) {
    if (!app.isPackaged) { sendUpdate({ state: 'none' }); return; }
    autoUpdater.checkForUpdates().catch(() => {});
    if (manual && win) { win.show(); win.focus(); }
  }
  ipcMain.handle('update-check', () => { checkUpdates(); return true; });
  ipcMain.handle('update-status', () => updateState);
  ipcMain.handle('update-install', () => { quitting = true; stopAudio(); autoUpdater.quitAndInstall(false, true); });

  // ---------- Прочее для окна ----------
  ipcMain.handle('app-info', () => ({ version: app.getVersion(), platform: process.platform, server: settings.url }));
  ipcMain.handle('settings-get', () => ({ closeToTray: settings.closeToTray, autostart: app.getLoginItemSettings().openAtLogin }));
  ipcMain.handle('settings-set', (e, s) => {
    if (typeof s.closeToTray === 'boolean') { settings.closeToTray = s.closeToTray; saveSettings(); }
    if (typeof s.autostart === 'boolean') app.setLoginItemSettings({ openAtLogin: s.autostart, args: ['--hidden'] });
    return true;
  });
  ipcMain.on('set-unread', (e, n) => {
    n = Number(n) || 0;
    if (win && n > lastUnread && !win.isFocused()) win.flashFrame(true);
    lastUnread = n;
    if (tray) tray.setToolTip(n ? `Koksha — непрочитанных: ${n}` : 'Koksha');
  });
  ipcMain.handle('change-server', () => {
    settings.url = '';
    saveSettings();
    app.relaunch();
    quitting = true;
    app.exit(0);
  });
  ipcMain.handle('setup-save', async (e, url) => {
    url = String(url || '').trim();
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    let u;
    try { u = new URL(url); } catch { return { ok: false, error: 'Это не похоже на адрес сайта' }; }
    try {
      const r = await fetch(u.origin + '/api/info', { signal: AbortSignal.timeout(8000) });
      const j = await r.json();
      if (!j.app_name) throw new Error();
    } catch { return { ok: false, error: 'По этому адресу не отвечает сервер Koksha' }; }
    settings.url = u.origin + '/';
    saveSettings();
    // Перезапуск, чтобы окно получило доступ к функциям программы для нового адреса
    app.relaunch();
    quitting = true;
    app.exit(0);
    return { ok: true };
  });
  ipcMain.handle('setup-retry', () => { loadApp(); return true; });

  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
  app.on('before-quit', () => { quitting = true; stopAudio(); });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

  app.whenReady().then(() => {
    setupPermissions();
    createWindow();
    createTray();
    setTimeout(() => checkUpdates(), 5000);
    setInterval(() => checkUpdates(), 4 * 3600 * 1000);
  }).catch((e) => dialog.showErrorBox('Koksha', String(e)));
}
