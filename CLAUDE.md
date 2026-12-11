# Koksha — сводка проекта для Claude

Мессенджер для друзей: личные и групповые чаты в стиле Telegram, серверы с каналами и голосом в стиле Discord. Автор — пользователь GitHub `fobiav`. Общение на русском.

## Правила работы
- Экономим лимиты: браузерные тесты, скриншоты и прочие тяжёлые проверки — **только по просьбе**. По умолчанию достаточно `node --check`.
- Файлы в `.github/` меняем только после явного разрешения.
- Новая версия программы: поднять `version` в package.json → commit → push в main → пользователь жмёт Actions → «Сборка Koksha» → Run workflow (тег vX.Y.Z сборка создаёт сама). Отправка тегов из чата блокируется сетью (403), `gh` здесь не залогинен.
- Логи сборки: `gh run view <id> --log-failed`. GraphQL недоступен, только `gh api repos/...`.

## Две части проекта
**1. Сервер и сайт** (приватный репозиторий `fobiav/svoi`, подключать вместе с этим). На сервере лежит в папке `~/svoi`, обновляется командой `bash update.sh` (git pull + docker compose up -d --build).
- `server/index.js` — Node 22 без внешних зависимостей: свой WebSocket, база `node:sqlite`, токены LiveKit, Telegram-бот (`server/telegram.js`: привязка, восстановление пароля, импорт стикеров).
- `server/db.js` — схема и миграции: users, sessions, servers, server_members, channels (kind: text | voice | dm | group), dm_members (участники ЛС и групп), messages, reactions, read_state (своё «прочитано»), receipts (публичные отметки прочтения, инкогнито их не пишет), sticker_packs, stickers, tg_codes, kv.
- `public/` — PWA без сборки: `app.js` (интерфейс), `voice.js` (LiveKit, демонстрация экрана, статистика), `draw.js` (рисование поверх демонстрации), `desktop.js` (мост к программе), `style.css` (темы через `html[data-mode=chats|servers][data-theme=dark|night|light]`), `sw.js` (при изменениях поднимать CACHE).
- Docker: app + livekit + caddy, настройки в `.env` (APP_NAME=Koksha, INVITE_CODE, LK_*, TELEGRAM_BOT_TOKEN, DESKTOP_URL). Сервер слабый: 1 ядро, 1 ГБ ОЗУ.

**2. Программа для Windows** (этот репозиторий, Electron).
- `main.js` — окно грузит сайт с сервера, трей, автозапуск, автообновление (electron-updater, GitHub Releases), журнал `koksha.log` в папке userData, окно «Проверка звука» (`diag.html`).
- `preload.js` — мост `window.kokshaDesktop`, открыт только для адреса сервера.
- `native/audiocap.cpp` → `koksha-audio.exe`: захват звука системы БЕЗ процессов Koksha (WASAPI process loopback, режим EXCLUDE_TARGET_PROCESS_TREE). Выдаёт PCM 48 кГц, стерео, 16 бит в stdout, в stderr пишет «ready». Данные идут через MessagePort в AudioWorklet (`public/desktop.js`).
- Отключена подстройка громкости микрофона движком Chromium (`disable-features=WebRtcAllowInputVolumeAdjustment,...`).

## Состояние (11.12.2026)
- Сайт работает: чаты, группы, серверы, голос, демонстрация с кодеками и рисованием, стикеры, YouTube, темы, Telegram-бот.
- Программа 1.0.3 (11.12) — подробный журнал демонстрации («Экран: …», «[экран] …»). 1.0.2: preload получает адрес сервера через `ipcRenderer.sendSync('koksha-origin')` вместо process.argv и пишет в журнал «Мост: … подключён / НЕ подключён». Автообновление 1.0.1 → 1.0.2 работает, мост подключается.
- **Открыто:** в программе демонстрация не передаёт звук, хотя окно «Проверка звука» проходит (модуль захватывает). В журнале 1.0.1 не было ни одной строки «старт для демонстрации», окно выбора источника не показывалось → `window.kokshaDesktop` не появлялся (Desktop.on = false), вероятно из-за process.argv в sandbox-preload. Исправлено в 1.0.2. В svoi добавлено журналирование `[звук]` в koksha.log (desktop.js, voice.js) — ждём журнал после попытки демонстрации.
- В браузере звук звонка из демонстрации не вырезается: restrictOwnAudio не срабатывает в Helium и Chrome на Windows. Для этого и сделана программа.
- Правка `public/desktop.js` (без проверки e.source, журнал) запушена в svoi 11.12, CACHE = koksha-v5; на сервере нужно `bash update.sh`.
- Потом: восстановление через email, версия для Android (apk).
