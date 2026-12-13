// koksha-audio.exe — захват звука компьютера БЕЗ звука указанной программы.
// Использует Windows «process loopback» (Windows 10 версии 2004 / сборка 19041 и новее)
// в режиме EXCLUDE_TARGET_PROCESS_TREE: всё, что играет на компьютере, кроме
// процесса с PID из аргумента и всех его дочерних процессов (то есть самой Koksha).
//
// Вывод: сырой PCM в stdout — 48000 Гц, 2 канала, 16 бит, little-endian.
// В stderr пишет "ready", когда захват начался.
//
// Третий режим: koksha-audio.exe --micvol — пока работает, держит громкость всех микрофонов
// в Windows такой, какой она была при запуске (во время звонка её никто не сдвинет).
// Четвёртый режим: koksha-audio.exe --input — удалённое управление. Читает команды построчно из stdin:
//   screen L T W H      — цель: экран (физические пиксели)
//   window HWND         — цель: окно (берём его рамку)
//   m FX FY             — курсор в точку (доли 0..1 от цели)
//   b N down|up         — кнопка мыши (0 левая, 1 правая, 2 средняя)
//   w DY                — колесо (в единицах WHEEL_DELTA*DY/100)
//   k SCAN EXT down|up  — клавиша по скан-коду (EXT=1 — расширенная)
//   protect PID         — окна этого процесса (сама Koksha) управлению недоступны: щелчки, колесо
//                         и клавиши над ними не проходят — иначе можно управлять самим управлением
// Пока работает, слушает настоящие (не присланные) мышь и клавиатуру: если хозяин сам двигает
// мышью — чужие команды мыши на секунду не проходят; два быстрых нажатия Esc — печатает «stop».
// Второй режим: koksha-audio.exe --rect <HWND> — печатает положение окна
// («x y ширина высота видимо», в физических пикселях) при каждом изменении.
// Нужен программе, чтобы рисунки лежали точно поверх показываемого окна.
//
// Сборка (Visual Studio Developer Command Prompt):
//   cl /nologo /EHsc /O2 /std:c++17 /DUNICODE /D_UNICODE audiocap.cpp /Fe:koksha-audio.exe /link mmdevapi.lib ole32.lib

#include <windows.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <audioclientactivationparams.h>
#include <wrl/implements.h>
#include <wrl/client.h>
#include <cstdio>
#include <cstdlib>
#include <vector>
#include <io.h>
#include <fcntl.h>
#include <cstring>
#include <cwchar>
#include <dwmapi.h>
#include <endpointvolume.h>
#include <string>
#include <map>
#include <iterator>
#include <atomic>
#include <thread>

#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "user32.lib")

using Microsoft::WRL::ComPtr;
using Microsoft::WRL::RuntimeClass;
using Microsoft::WRL::RuntimeClassFlags;
using Microsoft::WRL::ClassicCom;
using Microsoft::WRL::FtmBase;
using Microsoft::WRL::Make;

// Обработчик завершения асинхронной активации аудиоинтерфейса
class ActivationHandler : public RuntimeClass<RuntimeClassFlags<ClassicCom>, FtmBase, IActivateAudioInterfaceCompletionHandler> {
public:
  HANDLE done = nullptr;
  HRESULT result = E_FAIL;
  ComPtr<IAudioClient> client;

  ActivationHandler() { done = CreateEventW(nullptr, FALSE, FALSE, nullptr); }
  ~ActivationHandler() { if (done) CloseHandle(done); }

  STDMETHOD(ActivateCompleted)(IActivateAudioInterfaceAsyncOperation* op) override {
    HRESULT hrActivate = E_FAIL;
    ComPtr<IUnknown> unk;
    HRESULT hr = op->GetActivateResult(&hrActivate, &unk);
    if (SUCCEEDED(hr)) hr = hrActivate;
    if (SUCCEEDED(hr)) hr = unk.As(&client);
    result = hr;
    SetEvent(done);
    return S_OK;
  }
};

static int fail(const char* what, HRESULT hr, int code) {
  fprintf(stderr, "error %s 0x%08lx\n", what, (unsigned long)hr);
  fflush(stderr);
  return code;
}

// Следим за окном и печатаем его рамку, пока окно существует
static int rectMode(HWND hwnd) {
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  RECT last = {};
  int lastVis = -1;
  while (IsWindow(hwnd)) {
    RECT r = {};
    if (FAILED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &r, sizeof(r)))) GetWindowRect(hwnd, &r);
    const int vis = (IsWindowVisible(hwnd) && !IsIconic(hwnd)) ? 1 : 0;
    if (vis != lastVis || memcmp(&r, &last, sizeof(r)) != 0) {
      printf("%ld %ld %ld %ld %d\n", r.left, r.top, r.right - r.left, r.bottom - r.top, vis);
      fflush(stdout);
      last = r;
      lastVis = vis;
    }
    Sleep(100);
  }
  printf("gone\n");
  fflush(stdout);
  return 0;
}

// ---------- Удалённое управление: мышь и клавиатура ----------
static DWORD g_protectPid = 0;
static std::atomic<ULONGLONG> g_localMouse{0};   // когда хозяин последний раз сам двигал мышью
static ULONGLONG g_lastEsc = 0;
static LRESULT CALLBACK llMouse(int code, WPARAM wp, LPARAM lp) {
  if (code == HC_ACTION) {
    const MSLLHOOKSTRUCT* m = reinterpret_cast<MSLLHOOKSTRUCT*>(lp);
    if (!(m->flags & (LLMHF_INJECTED | LLMHF_LOWER_IL_INJECTED))) g_localMouse = GetTickCount64();
  }
  return CallNextHookEx(nullptr, code, wp, lp);
}
static LRESULT CALLBACK llKey(int code, WPARAM wp, LPARAM lp) {
  if (code == HC_ACTION && (wp == WM_KEYDOWN || wp == WM_SYSKEYDOWN)) {
    const KBDLLHOOKSTRUCT* k = reinterpret_cast<KBDLLHOOKSTRUCT*>(lp);
    if (!(k->flags & (LLKHF_INJECTED | LLKHF_LOWER_IL_INJECTED)) && k->vkCode == VK_ESCAPE) {
      const ULONGLONG now = GetTickCount64();
      if (now - g_lastEsc < 700) { printf("stop\n"); fflush(stdout); g_lastEsc = 0; }
      else g_lastEsc = now;
    }
  }
  return CallNextHookEx(nullptr, code, wp, lp);
}
// Окно (или его владелец) принадлежит самой Koksha
static bool ownWindow(HWND w) {
  if (!g_protectPid || !w) return false;
  HWND root = GetAncestor(w, GA_ROOT);
  DWORD pid = 0;
  GetWindowThreadProcessId(root ? root : w, &pid);
  return pid == g_protectPid;
}
static bool cursorOverOwn() { POINT pt; return GetCursorPos(&pt) && ownWindow(WindowFromPoint(pt)); }

static int inputMode() {
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  // Хуки настоящих мыши и клавиатуры — в отдельном потоке со своей очередью сообщений
  std::thread([] {
    HHOOK hm = SetWindowsHookExW(WH_MOUSE_LL, llMouse, GetModuleHandleW(nullptr), 0);
    HHOOK hk = SetWindowsHookExW(WH_KEYBOARD_LL, llKey, GetModuleHandleW(nullptr), 0);
    MSG msg;
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) { TranslateMessage(&msg); DispatchMessageW(&msg); }
    if (hm) UnhookWindowsHookEx(hm);
    if (hk) UnhookWindowsHookEx(hk);
  }).detach();
  const auto hostBusy = [] { return GetTickCount64() - g_localMouse.load() < 1000; };
  char line[256];
  long tl = 0, tt = 0, tw = 0, th = 0;
  HWND target = nullptr;
  fprintf(stderr, "ready\n"); fflush(stderr);
  while (fgets(line, sizeof(line), stdin)) {
    char cmd[16] = {};
    if (sscanf(line, "%15s", cmd) != 1) continue;
    if (!strcmp(cmd, "protect")) { unsigned long pid = 0; sscanf(line + 7, "%lu", &pid); g_protectPid = (DWORD)pid; continue; }
    if (!strcmp(cmd, "screen")) { sscanf(line + 6, "%ld %ld %ld %ld", &tl, &tt, &tw, &th); target = nullptr; continue; }
    if (!strcmp(cmd, "window")) { long long hw = 0; sscanf(line + 6, "%lld", &hw); target = reinterpret_cast<HWND>(static_cast<INT_PTR>(hw)); continue; }
    if (!strcmp(cmd, "m")) {
      double fx = 0, fy = 0;
      if (sscanf(line + 1, "%lf %lf", &fx, &fy) != 2) continue;
      if (fx < 0) fx = 0; if (fx > 1) fx = 1; if (fy < 0) fy = 0; if (fy > 1) fy = 1;
      long L = tl, T = tt, W = tw, H = th;
      if (target) {
        if (!IsWindow(target)) continue;
        RECT r = {};
        if (FAILED(DwmGetWindowAttribute(target, DWMWA_EXTENDED_FRAME_BOUNDS, &r, sizeof(r)))) GetWindowRect(target, &r);
        L = r.left; T = r.top; W = r.right - r.left; H = r.bottom - r.top;
      }
      if (W <= 0 || H <= 0) continue;
      if (hostBusy()) continue;   // хозяин сам двигает мышью — уступаем
      const long px = L + (long)(fx * (W - 1)), py = T + (long)(fy * (H - 1));
      const int vx = GetSystemMetrics(SM_XVIRTUALSCREEN), vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
      const int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN), vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
      INPUT in = {};
      in.type = INPUT_MOUSE;
      in.mi.dx = (LONG)(((double)(px - vx) * 65535.0) / (vw > 1 ? vw - 1 : 1));
      in.mi.dy = (LONG)(((double)(py - vy) * 65535.0) / (vh > 1 ? vh - 1 : 1));
      in.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
      SendInput(1, &in, sizeof(INPUT));
      continue;
    }
    if (!strcmp(cmd, "b")) {
      int btn = 0; char dir[8] = {};
      if (sscanf(line + 1, "%d %7s", &btn, dir) != 2) continue;
      const bool down = !strcmp(dir, "down");
      // Нажатие над окном Koksha или пока хозяин двигает мышью — не проходит (отпускание пропускаем всегда)
      if (down && (cursorOverOwn() || hostBusy())) continue;
      INPUT in = {};
      in.type = INPUT_MOUSE;
      in.mi.dwFlags = btn == 1 ? (down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP)
        : btn == 2 ? (down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP) : (down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP);
      SendInput(1, &in, sizeof(INPUT));
      continue;
    }
    if (!strcmp(cmd, "w")) {
      int dy = 0;
      if (sscanf(line + 1, "%d", &dy) != 1) continue;
      if (cursorOverOwn() || hostBusy()) continue;
      INPUT in = {};
      in.type = INPUT_MOUSE;
      in.mi.dwFlags = MOUSEEVENTF_WHEEL;
      in.mi.mouseData = (DWORD)(-(dy * WHEEL_DELTA) / 100);
      SendInput(1, &in, sizeof(INPUT));
      continue;
    }
    if (!strcmp(cmd, "k")) {
      int scan = 0, ext = 0; char dir[8] = {};
      if (sscanf(line + 1, "%d %d %7s", &scan, &ext, dir) != 3 || scan <= 0 || scan > 0xFF) continue;
      // Клавиши в окно Koksha не попадают (отпускание пропускаем, чтобы ничего не залипло)
      if (strcmp(dir, "up") && ownWindow(GetForegroundWindow())) continue;
      INPUT in = {};
      in.type = INPUT_KEYBOARD;
      in.ki.wScan = (WORD)scan;
      in.ki.dwFlags = KEYEVENTF_SCANCODE | (ext ? KEYEVENTF_EXTENDEDKEY : 0) | (!strcmp(dir, "up") ? KEYEVENTF_KEYUP : 0);
      SendInput(1, &in, sizeof(INPUT));
      continue;
    }
  }
  return 0;
}

// ---------- Держим системную громкость микрофонов ----------
static std::string utf8(const wchar_t* w) {
  if (!w) return "";
  const int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, nullptr, 0, nullptr, nullptr);
  std::string out(n > 0 ? n - 1 : 0, '\0');
  if (n > 1) WideCharToMultiByte(CP_UTF8, 0, w, -1, &out[0], n, nullptr, nullptr);
  return out;
}

// PKEY_Device_FriendlyName (своя копия, чтобы не тянуть initguid)
static const PROPERTYKEY kFriendlyName = { { 0xa45c254e, 0xdf1c, 0x4efd, { 0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0 } }, 14 };

// Громкость двигает сам человек? Да, если сейчас открыто окно настроек звука
// (или программа гарнитуры) и он только что трогал мышь/клавиатуру.
static bool userIsAdjusting() {
  LASTINPUTINFO li = { sizeof(li) };
  if (!GetLastInputInfo(&li) || GetTickCount() - li.dwTime > 2000) return false;
  HWND fg = GetForegroundWindow();
  if (!fg) return false;
  DWORD pid = 0;
  GetWindowThreadProcessId(fg, &pid);
  HANDLE p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!p) return false;
  wchar_t path[MAX_PATH] = {};
  DWORD n = MAX_PATH;
  const BOOL ok = QueryFullProcessImageNameW(p, 0, path, &n);
  CloseHandle(p);
  if (!ok) return false;
  const wchar_t* exe = wcsrchr(path, L'\\');
  exe = exe ? exe + 1 : path;
  static const wchar_t* allowed[] = {
    L"SystemSettings.exe", L"ApplicationFrameHost.exe", L"rundll32.exe", L"SndVol.exe", L"explorer.exe",
    L"ShellExperienceHost.exe", L"ShellHost.exe", L"ControlCenter.exe", L"EarTrumpet.exe",
    L"lghub.exe", L"SteelSeriesGG.exe", L"RtkUWP.exe", L"RtkAudUService64.exe", L"NVIDIA Broadcast.exe",
    L"voicemeeter.exe", L"voicemeeterpro.exe", L"voicemeeter8.exe", L"voicemeeter8x64.exe", L"Razer Synapse 3.exe",
  };
  for (const wchar_t* a : allowed) if (_wcsicmp(exe, a) == 0) return true;
  return false;
}

struct MicVol {
  Microsoft::WRL::ComPtr<IAudioEndpointVolume> vol;
  std::string name;
  float level = 0;
  bool seen = false;
};

static int micVolMode() {
  using Microsoft::WRL::ComPtr;
  HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  if (FAILED(hr)) return fail("CoInitializeEx", hr, 2);
  ComPtr<IMMDeviceEnumerator> en;
  hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&en));
  if (FAILED(hr)) return fail("MMDeviceEnumerator", hr, 3);
  std::map<std::wstring, MicVol> mics;
  int tick = 0;
  fprintf(stderr, "ready\n"); fflush(stderr);
  for (;;) {
    if (tick % 25 == 0) {                       // раз в 5 с ищем новые микрофоны
      for (auto& m : mics) m.second.seen = false;
      ComPtr<IMMDeviceCollection> list;
      UINT count = 0;
      if (SUCCEEDED(en->EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE, &list))) list->GetCount(&count);
      for (UINT i = 0; i < count; i++) {
        ComPtr<IMMDevice> dev;
        if (FAILED(list->Item(i, &dev))) continue;
        LPWSTR id = nullptr;
        if (FAILED(dev->GetId(&id))) continue;
        std::wstring key(id);
        CoTaskMemFree(id);
        auto it = mics.find(key);
        if (it != mics.end()) { it->second.seen = true; continue; }
        MicVol m;
        if (FAILED(dev->Activate(__uuidof(IAudioEndpointVolume), CLSCTX_ALL, nullptr, &m.vol))) continue;
        ComPtr<IPropertyStore> props;
        if (SUCCEEDED(dev->OpenPropertyStore(STGM_READ, &props))) {
          PROPVARIANT pv; PropVariantInit(&pv);
          if (SUCCEEDED(props->GetValue(kFriendlyName, &pv)) && pv.vt == VT_LPWSTR) m.name = utf8(pv.pwszVal);
          PropVariantClear(&pv);
        }
        m.vol->GetMasterVolumeLevelScalar(&m.level);
        m.seen = true;
        printf("hold %d %s\n", (int)(m.level * 100 + 0.5f), m.name.c_str()); fflush(stdout);
        mics[key] = m;
      }
      for (auto it = mics.begin(); it != mics.end();) it = it->second.seen ? std::next(it) : mics.erase(it);
    }
    for (auto& kv : mics) {
      MicVol& m = kv.second;
      float now = 0;
      if (FAILED(m.vol->GetMasterVolumeLevelScalar(&now))) continue;
      if (now < m.level - 0.005f || now > m.level + 0.005f) {
        if (userIsAdjusting()) {               // человек сам двигает ползунок — запоминаем новое значение
          m.level = now;
          printf("user %d %s\n", (int)(now * 100 + 0.5f), m.name.c_str()); fflush(stdout);
          continue;
        }
        m.vol->SetMasterVolumeLevelScalar(m.level, nullptr);
        printf("restore %d %d %s\n", (int)(now * 100 + 0.5f), (int)(m.level * 100 + 0.5f), m.name.c_str()); fflush(stdout);
      }
    }
    tick++;
    Sleep(200);
  }
}

int wmain(int argc, wchar_t** argv) {
  if (argc >= 3 && wcscmp(argv[1], L"--rect") == 0) {
    return rectMode(reinterpret_cast<HWND>(static_cast<INT_PTR>(_wtoi64(argv[2]))));
  }
  if (argc >= 2 && wcscmp(argv[1], L"--micvol") == 0) return micVolMode();
  if (argc >= 2 && wcscmp(argv[1], L"--input") == 0) return inputMode();
  if (argc < 2) { fprintf(stderr, "usage: koksha-audio.exe <pid> | --rect <hwnd> | --micvol | --input\n"); return 1; }
  const DWORD pid = (DWORD)_wtoi(argv[1]);
  _setmode(_fileno(stdout), _O_BINARY);

  HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  if (FAILED(hr)) return fail("CoInitializeEx", hr, 2);

  AUDIOCLIENT_ACTIVATION_PARAMS params = {};
  params.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
  params.ProcessLoopbackParams.ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE;
  params.ProcessLoopbackParams.TargetProcessId = pid;

  PROPVARIANT pv = {};
  pv.vt = VT_BLOB;
  pv.blob.cbSize = sizeof(params);
  pv.blob.pBlobData = reinterpret_cast<BYTE*>(&params);

  ComPtr<ActivationHandler> handler = Make<ActivationHandler>();
  ComPtr<IActivateAudioInterfaceAsyncOperation> op;
  hr = ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, __uuidof(IAudioClient), &pv, handler.Get(), &op);
  if (FAILED(hr)) return fail("ActivateAudioInterfaceAsync", hr, 3);
  WaitForSingleObject(handler->done, INFINITE);
  if (FAILED(handler->result)) return fail("ActivateCompleted", handler->result, 4);
  ComPtr<IAudioClient> client = handler->client;

  WAVEFORMATEX fmt = {};
  fmt.wFormatTag = WAVE_FORMAT_PCM;
  fmt.nChannels = 2;
  fmt.nSamplesPerSec = 48000;
  fmt.wBitsPerSample = 16;
  fmt.nBlockAlign = fmt.nChannels * fmt.wBitsPerSample / 8;
  fmt.nAvgBytesPerSec = fmt.nSamplesPerSec * fmt.nBlockAlign;

  // Буфер 20 мс (в единицах по 100 нс)
  hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED,
    AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
    200000, 0, &fmt, nullptr);
  if (FAILED(hr)) return fail("Initialize", hr, 5);

  HANDLE ready = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  hr = client->SetEventHandle(ready);
  if (FAILED(hr)) return fail("SetEventHandle", hr, 6);

  ComPtr<IAudioCaptureClient> capture;
  hr = client->GetService(IID_PPV_ARGS(&capture));
  if (FAILED(hr)) return fail("GetService", hr, 7);

  hr = client->Start();
  if (FAILED(hr)) return fail("Start", hr, 8);
  fprintf(stderr, "ready\n");
  fflush(stderr);

  std::vector<BYTE> silence;
  for (;;) {
    // Когда на компьютере тишина, событий может не быть — это нормально
    WaitForSingleObject(ready, 1000);
    UINT32 packet = 0;
    while (SUCCEEDED(capture->GetNextPacketSize(&packet)) && packet > 0) {
      BYTE* data = nullptr;
      UINT32 frames = 0;
      DWORD flags = 0;
      hr = capture->GetBuffer(&data, &frames, &flags, nullptr, nullptr);
      if (FAILED(hr)) break;
      const size_t bytes = (size_t)frames * fmt.nBlockAlign;
      const BYTE* out = data;
      if (flags & AUDCLNT_BUFFERFLAGS_SILENT) {
        silence.assign(bytes, 0);
        out = silence.data();
      }
      const size_t written = fwrite(out, 1, bytes, stdout);
      capture->ReleaseBuffer(frames);
      if (written != bytes) { client->Stop(); return 0; } // программа закрыла канал — выходим
    }
    if (fflush(stdout) != 0) { client->Stop(); return 0; }
  }
}
