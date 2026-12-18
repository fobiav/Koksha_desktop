'use strict';
// Koksha для Windows — оболочка над веб-версией мессенджера.
// Интерфейс грузится с сервера (поэтому обновления сайта приходят сразу),
// а сама программа обновляется через GitHub Releases.

const {
  app, BrowserWindow, Tray, Menu, shell, session, desktopCapturer,
  ipcMain, MessageChannelMain, nativeImage, dialog, screen, globalShortcut, Notification, protocol, net,
} = require('electron');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { autoUpdater } = require('electron-updater');

const DEFAULT_URL = 'https://chat.koksha.space/';
const TITLEBAR_H = 36;

app.setAppUserModelId('app.koksha.desktop');
// koksha-file://cache/uploads/<файл> — картинки из чатов через кэш в папке KokshaDownloads\Кэш
protocol.registerSchemesAsPrivileged([{ scheme: 'koksha-file', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }]);
// Не даём движку Chromium менять громкость микрофона в настройках Windows
// (иначе он подкручивает её сам, даже при выключенном автоусилении)
app.commandLine.appendSwitch('disable-features', 'WebRtcAllowInputVolumeAdjustment,WebRtcHybridAgc,WebRtcAnalogAgcClippingControl');
app.commandLine.appendSwitch('enable-features', 'DocumentPictureInPictureAPI');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  main();
}

function main() {
  // ---------- Настройки программы ----------
  const settingsFile = path.join(app.getPath('userData'), 'settings.json');
  const DEFAULTS = { url: DEFAULT_URL, closeToTray: true, bounds: { width: 1280, height: 800 } };
  let settings = { ...DEFAULTS };
  try { settings = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(settingsFile, 'utf8')) }; } catch { /* первый запуск */ }
  if (!settings.url) settings.url = DEFAULT_URL; // сервер по умолчанию, без вопроса при первом запуске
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
  const popoutWins = new Map();   // имя окна -> вынесенная трансляция
  let quitting = false;
  let lastUnread = 0;
  let busy = false;          // идёт звонок — обновление ставим после него
  let titlebar = { color: '#17212b', symbolColor: '#e9edf1' };
  const originOf = (u) => { try { return new URL(u).origin; } catch { return ''; } };
  const fromServer = (u) => !!settings.url && originOf(u) === originOf(settings.url);

  function loadApp() {
    if (settings.url) win.loadURL(settings.url);
    else win.loadFile(path.join(__dirname, 'setup.html'));
  }

  // Окно без системной рамки: заголовок рисует сам сайт, кнопки «свернуть/развернуть/закрыть»
  // остаются системными, но в цветах темы (как в Discord)
  const frameOptions = () => ({
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: titlebar.color, symbolColor: titlebar.symbolColor, height: TITLEBAR_H },
  });
  const webPrefs = () => ({
    preload: path.join(__dirname, 'preload.js'),
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    spellcheck: true,
    backgroundThrottling: false,   // свёрнутое окно продолжает считать громкость (рамка в трее) и держать звонок
  });

  function createWindow() {
    const b = settings.bounds || {};
    win = new BrowserWindow({
      width: b.width || 1280, height: b.height || 800, x: b.x, y: b.y,
      minWidth: 420, minHeight: 520,
      backgroundColor: '#17212b',
      title: 'Koksha',
      icon: path.join(__dirname, 'icon.png'),
      autoHideMenuBar: true,
      show: false,
      ...frameOptions(),
      webPreferences: webPrefs(),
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

    setupWindowOpen(win);
    win.webContents.on('will-navigate', (e, url) => {
      if (url.startsWith('file:')) return;
      if (settings.url && !fromServer(url)) { e.preventDefault(); shell.openExternal(url); }
    });
    // Нет связи с сервером — показываем экран с кнопкой «Повторить»
    win.webContents.on('did-fail-load', (e, code, desc, url, isMain) => {
      if (!isMain || code === -3) return; // -3 = отменено, это нормально
      win.loadFile(path.join(__dirname, 'setup.html'), { query: { error: desc || String(code), url: settings.url } });
    });

    loadApp();
  }

  // Ссылки: чат в отдельном окне и вынесенная трансляция открываются в окнах Koksha,
  // всё остальное — в обычном браузере
  function setupWindowOpen(w) {
    w.webContents.setWindowOpenHandler(({ url, frameName }) => {
      if (url === 'about:blank' || url === '') {
        // Вынесенная трансляция/камера: окно без рамки, перетаскивается за любое место; мини-окно — всегда поверх
        const mini = String(frameName || '').startsWith('koksha-stream-mini');
        return { action: 'allow', overrideBrowserWindowOptions: {
          width: mini ? 400 : 960, height: mini ? 225 : 560, minWidth: 200, minHeight: 112, backgroundColor: '#000000', title: 'Трансляция — Koksha',
          icon: path.join(__dirname, 'icon.png'), autoHideMenuBar: true, frame: false, alwaysOnTop: mini, skipTaskbar: mini,
        } };
      }
      if (fromServer(url) && /[?&]solo=/.test(url)) {
        return { action: 'allow', overrideBrowserWindowOptions: {
          width: 520, height: 760, minWidth: 360, minHeight: 420, backgroundColor: '#17212b', title: 'Koksha',
          icon: path.join(__dirname, 'icon.png'), autoHideMenuBar: true, ...frameOptions(), webPreferences: webPrefs(),
        } };
      }
      if (/^https?:/i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    w.webContents.on('did-create-window', (child, details) => {
      const name = String((details && details.frameName) || '');
      if (name.startsWith('koksha-stream-')) {
        popoutWins.set(name, child);
        if (name.startsWith('koksha-stream-mini')) { child.setAlwaysOnTop(true, 'floating'); child.setVisibleOnAllWorkspaces(true); }
        child.on('closed', () => { if (popoutWins.get(name) === child) popoutWins.delete(name); });
      }
      setupWindowOpen(child);
      child.webContents.on('will-navigate', (e, url) => {
        if (!fromServer(url)) { e.preventDefault(); shell.openExternal(url); }
      });
    });
  }

  // Значок в трее: обычный и с зелёной рамкой, пока ты говоришь в звонке (tray@2x/@3x Electron берёт сам)
  // Красная точка — есть непрочитанные
  const trayImgs = {};
  const trayImg = (talk, dot = false) => {
    const f = 'tray' + (talk ? '-talk' : '') + (dot ? '-dot' : '') + '.png';
    return trayImgs[f] || (trayImgs[f] = nativeImage.createFromPath(path.join(__dirname, f)));
  };
  let trayTalk = false, trayDot = false;
  const updateTray = () => { if (tray) tray.setImage(trayImg(trayTalk, trayDot)); };
  function setTrayTalk(on) {
    on = !!on && busy;
    if (on === trayTalk) return;
    trayTalk = on;
    updateTray();
  }
  function createTray() {
    tray = new Tray(trayImg(false));
    tray.setToolTip('Koksha');
    const show = () => { win.show(); win.focus(); };
    tray.on('click', show);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Открыть Koksha', click: show },
      { label: 'Проверить обновления', click: () => checkUpdates(true) },
      { type: 'separator' },
      { label: 'Выход', click: () => { quitting = true; app.quit(); } },
    ]));
  }

  // ---------- Файлы: Загрузки\KokshaDownloads (скачанное) и его подпапка «Кэш» (картинки из чатов) ----------
  const dlDir = path.join(app.getPath('downloads'), 'KokshaDownloads');
  const imgCacheDir = path.join(dlDir, 'Кэш');
  const dirFiles = (dir) => {
    const out = [];
    try { for (const f of fs.readdirSync(dir)) { try { const st = fs.statSync(path.join(dir, f)); if (st.isFile()) out.push({ f: path.join(dir, f), size: st.size, t: st.mtimeMs }); } catch { /* исчез */ } } } catch { /* нет папки */ }
    return out;
  };
  const dirSize = (dir) => dirFiles(dir).reduce((a, x) => a + x.size, 0);
  function setupFiles() {
    try { fs.mkdirSync(imgCacheDir, { recursive: true }); } catch (e) { log('Файлы: не удалось создать папку', dlDir, e.message); }
    protocol.handle('koksha-file', async (req) => {
      try {
        const u = new URL(req.url);
        const name = path.basename(u.pathname);
        if (u.hostname !== 'cache' || !/^[A-Za-z0-9_-]+(\.[a-z0-9]{1,8})?$/.test(name) || !settings.url) return new Response('', { status: 404 });
        const file = path.join(imgCacheDir, name);
        if (fs.existsSync(file)) return net.fetch(pathToFileURL(file).toString());
        // Файлы из переписки сервер отдаёт только участникам чата — передаём cookie входа сайта
        const fileUrl = new URL('/uploads/' + name, settings.url).toString();
        const ck = await session.defaultSession.cookies.get({ url: fileUrl, name: 'koksha_t' }).catch(() => []);
        const r = await net.fetch(fileUrl, { credentials: 'include', headers: ck.length ? { Cookie: 'koksha_t=' + ck[0].value } : {} });
        if (!r.ok) return new Response('', { status: r.status });
        const buf = Buffer.from(await r.arrayBuffer());
        // Локально кэш не ограничиваем — лимиты только на сервере
        fs.mkdir(imgCacheDir, { recursive: true }, () => fs.writeFile(file, buf, () => {}));
        return new Response(buf, { headers: { 'content-type': r.headers.get('content-type') || 'application/octet-stream' } });
      } catch (e) {
        log('Кэш картинок: ошибка', e.message);
        return new Response('', { status: 502 });
      }
    });
    // Всё, что скачивается, — сразу в KokshaDownloads, без вопроса «куда сохранить»
    session.defaultSession.on('will-download', (e, item) => {
      try { fs.mkdirSync(dlDir, { recursive: true }); } catch { /* есть */ }
      const name = (item.getFilename() || 'файл').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
      const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
      let target = path.join(dlDir, name);
      for (let i = 2; fs.existsSync(target); i++) target = path.join(dlDir, `${base} (${i})${ext}`);
      item.setSavePath(target);
      item.once('done', (ev, state) => {
        if (state !== 'completed') return;
        log('Скачано:', target);
        if (!Notification.isSupported()) return;
        const n = new Notification({ title: 'Файл сохранён', body: `${path.basename(target)} — в Загрузки\\KokshaDownloads`, icon: path.join(__dirname, 'icon.png'), silent: true });
        n.on('click', () => shell.showItemInFolder(target));
        n.show();
      });
    });
    ipcMain.handle('cache-info', async () => ({
      images: dirSize(imgCacheDir), http: await session.defaultSession.getCacheSize().catch(() => 0), dir: dlDir,
    }));
    ipcMain.handle('cache-clear', async () => {
      const before = dirSize(imgCacheDir) + (await session.defaultSession.getCacheSize().catch(() => 0));
      for (const x of dirFiles(imgCacheDir)) { try { fs.unlinkSync(x.f); } catch { /* занят */ } }
      await session.defaultSession.clearCache().catch(() => {});
      await session.defaultSession.clearStorageData({ storages: ['shadercache', 'cachestorage'] }).catch(() => {});
      const after = dirSize(imgCacheDir) + (await session.defaultSession.getCacheSize().catch(() => 0));
      log('Кэш очищен, освобождено', Math.round((before - after) / 1048576), 'МБ');
      return { freed: Math.max(0, before - after) };
    });
    ipcMain.handle('open-downloads', () => { try { fs.mkdirSync(dlDir, { recursive: true }); } catch { /* есть */ } return shell.openPath(dlDir); });
  }

  // ---------- Записи демонстрации: KokshaDownloads\Записи, пишем кусками ----------
  const recDir = path.join(dlDir, 'Записи');
  const recFiles = new Map();
  let recSeq = 0;
  ipcMain.handle('rec-open', (e, name) => {
    try { fs.mkdirSync(recDir, { recursive: true }); } catch { /* есть */ }
    const safe = String(name || 'запись.webm').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 120);
    const file = path.join(recDir, safe);
    const id = ++recSeq;
    recFiles.set(id, { file, fd: fs.openSync(file, 'w') });
    log('Запись: начата', file);
    return id;
  });
  ipcMain.on('rec-chunk', (e, id, buf) => {
    const r = recFiles.get(id);
    if (r && buf) { try { fs.writeSync(r.fd, Buffer.from(buf)); } catch (x) { log('Запись: ошибка', x.message); } }
  });
  ipcMain.handle('rec-close', (e, id) => {
    const r = recFiles.get(id);
    if (!r) return null;
    recFiles.delete(id);
    try { fs.closeSync(r.fd); } catch { /* уже */ }
    log('Запись: сохранена', r.file);
    shell.showItemInFolder(r.file);
    return r.file;
  });

  // ---------- Удалённое управление: зритель двигает мышь и печатает на экране показывающего ----------
  let ctl = null;   // { proc, bar, name, mouse, kb, owner }
  function ctlSend() {
    if (!ctl) return;
    const st = { name: ctl.name, mouse: ctl.mouse, kb: ctl.kb };
    if (ctl.bar && !ctl.bar.isDestroyed()) ctl.bar.webContents.send('ctl-state', st);
    if (ctl.owner && !ctl.owner.isDestroyed()) ctl.owner.send('ctl-changed', { ...st, active: true });
  }
  function ctlStop() {
    if (!ctl) return;
    const c = ctl; ctl = null;
    try { c.proc.kill(); } catch { /* уже */ }
    try { globalShortcut.unregister('Control+Alt+Escape'); } catch { /* не было */ }
    if (c.bar && !c.bar.isDestroyed()) c.bar.close();
    if (c.owner && !c.owner.isDestroyed()) c.owner.send('ctl-changed', { active: false });
    log('Управление: остановлено');
  }
  ipcMain.on('ctl-start', (e, st) => {
    if (process.platform !== 'win32' || !shareSource) return;
    ctlStop();
    const exe = helperPath();
    if (!fs.existsSync(exe)) { log('Управление: нет koksha-audio.exe'); return; }
    const proc = spawn(exe, ['--input'], { windowsHide: true });
    // Окна самой Koksha управлению недоступны — иначе можно «управлять управлением»
    proc.stdin.write(`protect ${process.pid}\n`);
    // Экстренная остановка: два быстрых нажатия Esc на своей клавиатуре (ловит koksha-audio.exe) или Ctrl+Alt+Esc
    proc.stdout.on('data', (d) => { if (String(d).includes('stop')) { log('Управление: остановлено двойным Esc'); ctlStop(); } });
    try { globalShortcut.register('Control+Alt+Escape', () => { log('Управление: остановлено Ctrl+Alt+Esc'); ctlStop(); }); } catch { /* занято */ }
    const [kind, num] = shareSource.id.split(':');
    let disp = screen.getPrimaryDisplay();
    if (kind === 'screen') {
      const displays = screen.getAllDisplays();
      disp = displays.find((x) => String(x.id) === String(shareSource.display)) || displays.find((x) => String(x.id) === num) || disp;
      const r = screen.dipToScreenRect(null, disp.bounds);
      proc.stdin.write(`screen ${r.x} ${r.y} ${r.width} ${r.height}\n`);
    } else proc.stdin.write(`window ${num}\n`);
    // Панель сверху экрана: кто управляет, что разрешено, «Остановить». В демонстрацию не попадает
    const W = 520;
    const bar = new BrowserWindow({
      width: W, height: 52, x: Math.round(disp.workArea.x + (disp.workArea.width - W) / 2), y: disp.workArea.y + 6,
      frame: false, transparent: true, resizable: false, skipTaskbar: true, alwaysOnTop: true, focusable: true, show: false,
      backgroundColor: '#00000000', hasShadow: false, webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
    });
    bar.setAlwaysOnTop(true, 'screen-saver');
    bar.setContentProtection(true);
    bar.loadFile(path.join(__dirname, 'ctlbar.html'));
    bar.once('ready-to-show', () => { bar.showInactive(); ctlSend(); });
    bar.on('closed', () => { if (ctl && ctl.bar === bar) ctlStop(); });
    ctl = { proc, bar, name: String(st && st.name || 'Собеседник').slice(0, 40), mouse: !!(st && st.mouse), kb: !!(st && st.kb), owner: e.sender };
    proc.on('exit', () => { if (ctl && ctl.proc === proc) ctlStop(); });
    log('Управление: начато,', ctl.name, 'мышь', ctl.mouse, 'клавиатура', ctl.kb, 'цель', shareSource.id);
  });
  ipcMain.on('ctl-set', (e, st) => { if (!ctl) return; ctl.mouse = !!st.mouse; ctl.kb = !!st.kb; ctlSend(); });
  ipcMain.on('ctl-stop', ctlStop);
  ipcMain.on('ctl-input', (e, ev) => {
    if (!ctl || !ev || typeof ev !== 'object') return;
    const w = (line) => { try { ctl.proc.stdin.write(line + '\n'); } catch { /* закрыт */ } };
    const num = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v) || 0));
    if (ctl.mouse && ev.t === 'm') w(`m ${num(ev.x, 0, 1).toFixed(5)} ${num(ev.y, 0, 1).toFixed(5)}`);
    else if (ctl.mouse && ev.t === 'b') w(`b ${num(ev.b, 0, 2) | 0} ${ev.down ? 'down' : 'up'}`);
    else if (ctl.mouse && ev.t === 'w') w(`w ${num(ev.dy, -2000, 2000) | 0}`);
    else if (ctl.kb && ev.t === 'k') { const sc = num(ev.sc, 1, 255) | 0; w(`k ${sc} ${ev.ext ? 1 : 0} ${ev.down ? 'down' : 'up'}`); }
  });
  app.on('will-quit', ctlStop);

  // ---------- Разрешения: микрофон, камера, экран, уведомления ----------
  let shareSource = null;   // что сейчас показываем: { id, display }
  let sourceCache = new Map();
  function setupPermissions() {
    const allowed = new Set(['media', 'notifications', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'display-capture', 'speaker-selection', 'window-management']);
    const fromApp = (wc) => wc && (wc.getURL().startsWith('file:') || wc.getURL().startsWith('about:') || fromServer(wc.getURL()));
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
        shareSource = { id: chosen.id, display: chosen.display_id || null };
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
    sourceCache = new Map(list.map((s) => [s.id, s]));
    return list
      .filter((s) => !/^Koksha$/i.test(s.name) && !/— Koksha$/.test(s.name))
      .map((s) => ({ id: s.id, name: s.name, screen: s.id.startsWith('screen'), thumb: s.thumbnail.toDataURL(), icon: s.appIcon ? s.appIcon.toDataURL() : null }));
  });

  // ---------- Рисунки поверх своего экрана ----------
  // Прозрачное окно поверх показываемого экрана/окна. В саму демонстрацию оно не попадает
  // (защита от захвата), а мышь проходит сквозь него, пока не включено рисование.
  let overlay = null;
  let overlayInteractive = false;
  let rectProc = null;

  function stopRectWatch() { if (rectProc) { try { rectProc.kill(); } catch { /* уже */ } rectProc = null; } }

  function placeOverlay(bounds, visible = true) {
    if (!overlay || overlay.isDestroyed()) return;
    if (!visible || !bounds || bounds.width < 20 || bounds.height < 20) { overlay.hide(); return; }
    overlay.setBounds({ x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) });
    if (!overlay.isVisible()) overlay.showInactive();
  }

  // Следим за окном, которое показываем: модуль печатает его положение при каждом изменении
  function watchWindowRect(hwnd) {
    stopRectWatch();
    const exe = helperPath();
    if (!fs.existsSync(exe)) { log('Оверлей: нет модуля для отслеживания окна'); return; }
    rectProc = spawn(exe, ['--rect', String(hwnd)], { windowsHide: true });
    let buf = '';
    rectProc.stdout.on('data', (d) => {
      buf += String(d);
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (line === 'gone') { placeOverlay(null, false); continue; }
        const [x, y, w, h, vis] = line.split(/\s+/).map(Number);
        if (!Number.isFinite(w)) continue;
        let r = { x, y, width: w, height: h };
        try { r = screen.screenToDipRect(null, r); } catch { /* не Windows */ }
        placeOverlay(r, vis === 1);
      }
    });
    rectProc.on('exit', () => { rectProc = null; });
  }

  function startOverlay() {
    if (!shareSource || !settings.url) return false;
    stopOverlay();
    overlay = new BrowserWindow({
      show: false, frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false,
      resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, focusable: false, alwaysOnTop: true, title: 'Рисунки — Koksha',
      webPreferences: webPrefs(),
    });
    overlay.setAlwaysOnTop(true, 'screen-saver');
    overlay.setContentProtection(true);           // не попадает в демонстрацию
    overlay.setIgnoreMouseEvents(true, { forward: true });
    overlay.loadURL(originOf(settings.url) + '/overlay.html');
    overlay.on('closed', () => { overlay = null; overlayInteractive = false; stopRectWatch(); });

    const [kind, num] = shareSource.id.split(':');
    if (kind === 'screen') {
      const displays = screen.getAllDisplays();
      const d = displays.find((x) => String(x.id) === String(shareSource.display)) || displays.find((x) => String(x.id) === num) || screen.getPrimaryDisplay();
      overlay.once('ready-to-show', () => placeOverlay(d.bounds));
    } else if (kind === 'window' && process.platform === 'win32') {
      overlay.once('ready-to-show', () => watchWindowRect(num));
    }
    log('Оверлей: запущен для', shareSource.id);
    return true;
  }
  function stopOverlay() {
    stopRectWatch();
    if (overlay && !overlay.isDestroyed()) overlay.destroy();
    overlay = null;
    overlayInteractive = false;
    try { globalShortcut.unregister('CommandOrControl+Shift+D'); } catch { /* нет */ }
  }
  function setOverlayInteractive(on) {
    if (!overlay || overlay.isDestroyed()) return;
    overlayInteractive = !!on;
    overlay.setIgnoreMouseEvents(!on, { forward: true });
    overlay.setFocusable(!!on);
    if (on) { overlay.showInactive(); overlay.focus(); }
    overlay.webContents.send('overlay-interactive', overlayInteractive);
    if (win && !win.isDestroyed()) win.webContents.send('overlay-interactive', overlayInteractive);
  }
  ipcMain.handle('overlay-start', () => {
    const ok = startOverlay();
    if (ok) {
      try { globalShortcut.register('CommandOrControl+Shift+D', () => setOverlayInteractive(!overlayInteractive)); } catch { /* занято */ }
    }
    return ok;
  });
  ipcMain.handle('overlay-stop', () => { stopOverlay(); return true; });
  ipcMain.handle('overlay-interactive', (e, on) => { setOverlayInteractive(on); return overlayInteractive; });
  // Штрихи от звонка → в оверлей; штрихи из оверлея → в звонок
  ipcMain.on('overlay-data', (e, msg) => { if (overlay && !overlay.isDestroyed()) overlay.webContents.send('overlay-data', msg); });
  ipcMain.on('overlay-draw', (e, msg) => { if (win && !win.isDestroyed()) win.webContents.send('overlay-draw', msg); });

  // ---------- Обновления программы ----------
  // Проверяем при запуске и раз в час; скачанное обновление ставится сразу,
  // а если идёт звонок — сразу после него.
  let updateState = { state: 'idle' };
  const sendUpdate = (st) => {
    updateState = st;
    if (win && !win.isDestroyed()) win.webContents.send('update-status', st);
  };
  // Обновления: скачиваем в фоне, но ставим ТОЛЬКО когда человек сам решит.
  // При запуске (и по «Проверить обновления») — окно с выбором: обновить или запустить эту версию.
  // Проверка раз в час молча скачивает и показывает на сайте кнопку «Обновить».
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false;
  let askOnFound = false;        // спросить, когда найдётся новая версия (запуск или ручная проверка)
  let installWhenReady = false;  // человек выбрал «Обновить», а файл ещё качается
  let askedVersion = null;
  autoUpdater.on('checking-for-update', () => { if (updateState.state !== 'ready') sendUpdate({ state: 'checking' }); });
  autoUpdater.on('update-available', (i) => {
    if (updateState.state !== 'ready') sendUpdate({ state: 'downloading', version: i.version, percent: 0 });
    if (askOnFound) { askOnFound = false; askUpdate(i.version); }
  });
  autoUpdater.on('update-not-available', () => { askOnFound = false; sendUpdate({ state: 'none' }); });
  autoUpdater.on('download-progress', (p) => sendUpdate({ state: 'downloading', version: updateState.version, percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', (i) => {
    sendUpdate({ state: 'ready', version: i.version });
    log('Обновление: скачано', i.version, installWhenReady ? '— ставлю (выбрано «Обновить»)' : '— жду, когда нажмут «Обновить»');
    if (installWhenReady) installNow();
  });
  autoUpdater.on('error', (err) => { askOnFound = false; installWhenReady = false; sendUpdate({ state: 'error', error: String(err && err.message || err).slice(0, 200) }); });
  // Окно выбора — своё, в стиле программы (системное окно Windows играло резкий сигнал)
  let updateWin = null;
  function askUpdate(version) {
    if (askedVersion === version) return Promise.resolve();
    askedVersion = version;
    if (updateWin && !updateWin.isDestroyed()) { updateWin.focus(); return Promise.resolve(); }
    return new Promise((resolve) => {
      let choice = 1, chosen = false;
      const parent = win && !win.isDestroyed() && win.isVisible() ? win : undefined;
      updateWin = new BrowserWindow({
        width: 430, height: 330, resizable: false, minimizable: false, maximizable: false, frame: false, show: false,
        title: 'Koksha — новая версия', backgroundColor: '#17212b', icon: path.join(__dirname, 'icon.png'), autoHideMenuBar: true,
        parent, modal: !!parent,
        webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, autoplayPolicy: 'no-user-gesture-required' },
      });
      const w = updateWin;
      const onChoice = (e, n) => { if (e.sender !== w.webContents) return; choice = n === 0 ? 0 : 1; chosen = true; w.close(); };
      ipcMain.on('update-choice', onChoice);
      w.once('ready-to-show', () => w.show());
      w.on('closed', () => {
        ipcMain.removeListener('update-choice', onChoice);
        updateWin = null;
        if (choice !== 0) { log('Обновление: выбрано «Запустить эту версию»', version); return resolve(); }
        log('Обновление: выбрано «Обновить»', version);
        if (updateState.state === 'ready') installNow();
        else installWhenReady = true;   // докачается — сразу поставим (на сайте видно, сколько осталось)
        resolve();
      });
      w.loadFile(path.join(__dirname, 'update.html'), { query: { v: String(version), cur: app.getVersion(), busy: busy ? '1' : '0' } });
    });
  }
  function installNow() {
    log('Обновление: устанавливаю', updateState.version || '');
    quitting = true;
    stopAudio(); stopOverlay();
    autoUpdater.quitAndInstall(true, true);   // тихо и сразу запустить снова
  }
  // ask — при находке спросить (запуск программы, «Проверить обновления»); иначе только кнопка на сайте
  function checkUpdates(manual = false, ask = manual) {
    if (!app.isPackaged) { sendUpdate({ state: 'none' }); return; }
    if (manual) askedVersion = null;
    if (updateState.state === 'ready') { if (ask) askUpdate(updateState.version); return; }
    askOnFound = ask;
    autoUpdater.checkForUpdates().catch(() => {});
    if (manual && win) { win.show(); win.focus(); }
  }
  ipcMain.handle('update-check', () => { checkUpdates(true); return true; });
  ipcMain.handle('update-status', () => updateState);
  ipcMain.handle('update-install', () => { if (updateState.state === 'ready') installNow(); else installWhenReady = true; });
  ipcMain.on('set-busy', (e, on) => {
    busy = !!on;
    if (!busy) setTrayTalk(false);
    if (busy) holdMicVolume(); else releaseMicVolume();
  });

  ipcMain.on('speaking', (e, on) => { if (fromServer(e.sender.getURL())) setTrayTalk(on); });

  // ---------- Во время звонка громкость микрофона в Windows не меняется ----------
  // Что бы её ни трогало (движок браузера, драйвер, другие программы) — возвращаем как было.
  let micVolProc = null;
  function holdMicVolume() {
    if (micVolProc || process.platform !== 'win32') return;
    const exe = helperPath();
    if (!fs.existsSync(exe)) return;
    micVolProc = spawn(exe, ['--micvol'], { windowsHide: true });
    let restored = 0;
    micVolProc.stdout.on('data', (d) => {
      for (const line of String(d).split('\n').filter(Boolean)) {
        if (line.startsWith('restore')) {
          restored++;
          if (restored <= 5 || restored % 50 === 0) log('Микрофон: кто-то поменял громкость в Windows, вернули обратно:', line.slice(8), restored > 5 ? `(всего ${restored} раз)` : '');
        } else if (line.startsWith('user')) {
          log('Микрофон: громкость в Windows поменяли вручную, теперь держим', line.slice(5).replace(' ', '% '));
        } else log('Микрофон: держим громкость', line.slice(5).replace(' ', '% '));
      }
    });
    micVolProc.on('exit', () => { micVolProc = null; });
  }
  function releaseMicVolume() {
    if (micVolProc) { try { micVolProc.kill(); } catch { /* уже */ } micVolProc = null; }
  }
  app.on('will-quit', releaseMicVolume);

  // ---------- Прочее для окна ----------
  ipcMain.handle('app-info', () => ({ version: app.getVersion(), platform: process.platform, server: settings.url }));
  ipcMain.handle('settings-get', () => ({ closeToTray: settings.closeToTray, autostart: app.getLoginItemSettings().openAtLogin }));
  ipcMain.handle('settings-set', (e, s) => {
    if (typeof s.closeToTray === 'boolean') { settings.closeToTray = s.closeToTray; saveSettings(); }
    if (typeof s.autostart === 'boolean') app.setLoginItemSettings({ openAtLogin: s.autostart, args: ['--hidden'] });
    return true;
  });
  // Непрочитанные: число на значке в панели задач, точка в трее, мигание кнопки, пока окно не в фокусе
  ipcMain.on('set-unread', (e, n, badge) => {
    if (!win || e.sender !== win.webContents) return;
    n = Number(n) || 0;
    if (n > lastUnread && !win.isFocused()) win.flashFrame(true);
    lastUnread = n;
    try {
      if (!n) win.setOverlayIcon(null, '');
      else if (typeof badge === 'string' && badge.startsWith('data:image/png;base64,') && badge.length < 50000) win.setOverlayIcon(nativeImage.createFromDataURL(badge), `Непрочитанных: ${n}`);
    } catch (err) { log('Значок непрочитанных:', err.message); }
    if (!!n !== trayDot) { trayDot = !!n; updateTray(); }
    if (tray) tray.setToolTip(n ? `Koksha — непрочитанных: ${n}` : 'Koksha');
  });
  // Цвет полосы заголовка и системных кнопок — под тему сайта
  ipcMain.on('titlebar', (e, t) => {
    if (!t || !/^#[0-9a-f]{6}$/i.test(t.color) || !/^#[0-9a-f]{6}$/i.test(t.symbolColor)) return;
    const w = BrowserWindow.fromWebContents(e.sender);
    if (w === win) titlebar = { color: t.color, symbolColor: t.symbolColor };
    try { if (w && !w.isDestroyed()) w.setTitleBarOverlay({ color: t.color, symbolColor: t.symbolColor, height: TITLEBAR_H }); } catch { /* старая Windows */ }
    if (w === win) win.setBackgroundColor(t.color);
  });
  ipcMain.on('focus-main', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
  // Поверх всех окон: своё окно (отдельный чат) или вынесенная трансляция
  ipcMain.on('win-on-top', (e, on) => { const bw = BrowserWindow.fromWebContents(e.sender); if (bw) bw.setAlwaysOnTop(!!on, 'floating'); });
  ipcMain.on('win-protect', (e, on) => { const bw = BrowserWindow.fromWebContents(e.sender); if (bw) bw.setContentProtection(!!on); });
  ipcMain.on('popout-on-top', (e, name, on) => { const bw = popoutWins.get(String(name)); if (bw && !bw.isDestroyed()) bw.setAlwaysOnTop(!!on, 'floating'); });

  // Системные уведомления Windows (поверх всех окон). Нажатие — открыть Koksha на нужном чате.
  // Картинку-аватар скачиваем, если она пришла ссылкой на наш сервер.
  const notifyIcons = new Map();
  async function iconFor(url) {
    if (!url) return nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
    // Готовая круглая аватарка в PNG от сайта (WebP Windows в уведомлениях не показывает)
    if (/^data:image\/(png|jpeg);base64,/.test(url) && url.length < 400000) {
      const img = nativeImage.createFromDataURL(url);
      if (!img.isEmpty()) return img;
    }
    if (notifyIcons.has(url)) return notifyIcons.get(url);
    let img = null;
    try {
      const full = new URL(url, settings.url).href;
      if (!fromServer(full)) throw new Error('чужой адрес');
      const r = await fetch(full, { signal: AbortSignal.timeout(4000) });
      img = nativeImage.createFromBuffer(Buffer.from(await r.arrayBuffer()));
      if (img.isEmpty()) img = null;
    } catch { img = null; }
    img = img || nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
    if (notifyIcons.size > 100) notifyIcons.clear();
    notifyIcons.set(url, img);
    return img;
  }
  const shownNotes = new Set();   // чтобы уведомление не собрал сборщик мусора раньше времени
  ipcMain.on('notify', async (e, n) => {
    if (!Notification.isSupported() || !n) return;
    try {
      const note = new Notification({
        title: String(n.title || 'Koksha').slice(0, 120),
        body: String(n.body || '').slice(0, 300),
        icon: await iconFor(n.icon),
        silent: true,                 // звук играет сам сайт
        urgency: n.call ? 'critical' : 'normal',
      });
      shownNotes.add(note);
      const drop = () => shownNotes.delete(note);
      note.on('click', () => {
        drop();
        if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); win.webContents.send('notify-click', n.channel || null); }
      });
      note.on('close', drop);
      note.show();
      setTimeout(drop, 60000);
    } catch (err) { log('Уведомление не показалось:', err.message); }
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
    if (!url) url = DEFAULT_URL;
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
  ipcMain.handle('setup-default', () => DEFAULT_URL);

  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
  app.on('before-quit', () => { quitting = true; stopAudio(); stopOverlay(); });
  app.on('will-quit', () => { try { globalShortcut.unregisterAll(); } catch { /* нет */ } });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

  // Меню по правой кнопке в полях ввода и над выделенным текстом (в Electron своего нет):
  // вырезать / копировать / вставить / выделить всё + исправления орфографии.
  // Где сайт рисует своё меню (сообщения, чаты), он отменяет событие, и это меню не появляется.
  app.on('web-contents-created', (_e, wc) => {
    wc.on('context-menu', (_ev, p) => {
      const f = p.editFlags || {};
      const items = [];
      if (p.isEditable && p.misspelledWord) {
        for (const w of (p.dictionarySuggestions || []).slice(0, 5)) items.push({ label: w, click: () => wc.replaceMisspelling(w) });
        if (items.length) items.push({ type: 'separator' });
      }
      if (p.isEditable) {
        items.push(
          { label: 'Вырезать', role: 'cut', enabled: !!f.canCut },
          { label: 'Копировать', role: 'copy', enabled: !!f.canCopy },
          { label: 'Вставить', role: 'paste', enabled: !!f.canPaste },
          { type: 'separator' },
          { label: 'Выделить всё', role: 'selectAll', enabled: !!f.canSelectAll });
      } else if (p.selectionText && p.selectionText.trim()) {
        items.push({ label: 'Копировать', role: 'copy' });
      } else if (p.linkURL && /^https?:/i.test(p.linkURL)) {
        items.push({ label: 'Открыть ссылку', click: () => shell.openExternal(p.linkURL) }, { label: 'Копировать ссылку', click: () => require('electron').clipboard.writeText(p.linkURL) });
      }
      if (!items.length) return;
      const w = BrowserWindow.fromWebContents(wc);
      Menu.buildFromTemplate(items).popup(w ? { window: w } : undefined);
    });
  });

  app.whenReady().then(() => {
    setupFiles();
    setupPermissions();
    createWindow();
    createTray();
    // При запуске спрашиваем, если окно видно; при автозапуске в трей — только кнопка на сайте
    setTimeout(() => checkUpdates(false, !process.argv.includes('--hidden')), 3000);
    setInterval(() => checkUpdates(), 3600 * 1000);
  }).catch((e) => dialog.showErrorBox('Koksha', String(e)));
}
