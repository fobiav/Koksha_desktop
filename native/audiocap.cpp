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
  if (argc < 2) { fprintf(stderr, "usage: koksha-audio.exe <pid> | --rect <hwnd> | --micvol\n"); return 1; }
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
