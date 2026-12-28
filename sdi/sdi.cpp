// Tarjetas SDI y HDMI de Blackmagic (DeckLink, UltraStudio, Intensity) para el puente: meter cámaras y sacar el programa.
//
//   sdi list                                 → las tarjetas y sus formatos, en JSON
//   sdi capture <tarjeta> -- <ffmpeg …>      → la señal de la tarjeta entra en FFmpeg (Matroska sin comprimir, por su entrada).
//                                              «@deinterlace,» en sus filtros se cambia por lo que pida la señal: solo se sabe aquí.
//   sdi play <tarjeta> <formato> -- <ffmpeg …> → lo que saca FFmpeg (Matroska sin comprimir) sale por la tarjeta
//   sdi ndi-…                                → lo mismo con las señales NDI de la red (ndi.h)
//
// Solo necesita el controlador gratuito de Blackmagic (Desktop Video). Se compila con `zig c++` para los tres sistemas.
#include "common.h"
#include "ndi.h"

// ---------------------------------------------------------------- el controlador, en cada sistema

#if defined(__APPLE__)
/** Los nombres vienen en CFString: se leen sin enlazar con CoreFoundation, para poder compilar desde cualquier equipo. */
static std::string readText(DlString value) {
  static void* cf = dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", RTLD_NOW);
  auto copy = (unsigned char (*)(const void*, char*, long, uint32_t))dlsym(cf, "CFStringGetCString");
  auto release = (void (*)(const void*))dlsym(cf, "CFRelease");
  char text[256] = "";
  if (value && copy) copy(value, text, sizeof text, 0x08000100 /* UTF-8 */);
  if (value && release) release(value);
  return text;
}
#elif defined(_WIN32)
static std::string readText(DlString value) {
  char text[256] = "";
  if (value) WideCharToMultiByte(CP_UTF8, 0, value, -1, text, sizeof text - 1, nullptr, nullptr);
  SysFreeString(value);
  return text;
}
#else
static std::string readText(DlString value) {
  std::string text = value ? (const char*)value : "";
  free((void*)value);
  return text;
}
#endif

static DlIterator* openDriver() {
#ifdef _WIN32
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  DlIterator* iterator = nullptr;
  return SUCCEEDED(CoCreateInstance(CLSID_DlIterator, nullptr, CLSCTX_ALL, IID_DlIterator, (void**)&iterator)) ? iterator : nullptr;
#else
#ifdef __APPLE__
  const char* path = "/Library/Frameworks/DeckLinkAPI.framework/DeckLinkAPI";
#else
  const char* path = "libDeckLinkAPI.so";
#endif
  void* library = dlopen(path, RTLD_NOW | RTLD_GLOBAL);
  auto create = library ? (DlIterator* (*)())dlsym(library, "CreateDeckLinkIteratorInstance_0004") : nullptr;
  return create ? create() : nullptr;
#endif
}

template <class T> static T* ask(IUnknown* from, const decltype(IID_DlInput)& iid) {
  T* found = nullptr;
  return from->QueryInterface(iid, (void**)&found) == S_OK ? found : nullptr;
}

static DlCard* openCard(int wanted) {
  DlIterator* cards = openDriver();
  if (!cards) quit(3, "driver-missing");
  DlCard* card = nullptr;
  for (int index = 0; cards->Next(&card) == S_OK; index += 1) {
    if (index == wanted) return card;
    card->Release();
  }
  quit(4, "card-missing");
}

// ---------------------------------------------------------------- la lista de tarjetas

static std::string modeName(uint32_t mode) {
  char text[5] = {(char)(mode >> 24), (char)(mode >> 16), (char)(mode >> 8), (char)mode, 0};
  return text;
}

template <class Device> static std::string modesOf(Device* device) {
  std::string out;
  DlDisplayModeIterator* modes = nullptr;
  DlDisplayMode* mode = nullptr;
  if (device->GetDisplayModeIterator(&modes) != S_OK) return out;
  while (modes->Next(&mode) == S_OK) {
    int64_t duration = 1, scale = 25;
    DlBool supported = false;
    mode->GetFrameRate(&duration, &scale);
    device->DoesSupportVideoMode(0, mode->GetDisplayMode(), FMT_UYVY, NO_CONVERSION, 0, nullptr, &supported);
    const uint32_t field = mode->GetFieldDominance();
    char text[160];
    snprintf(text, sizeof text, "%s{\"id\":%s,\"width\":%ld,\"height\":%ld,\"rate\":[%lld,%lld],\"interlaced\":%s}", out.empty() ? "" : ",", json(modeName(mode->GetDisplayMode())).c_str(),
      mode->GetWidth(), mode->GetHeight(), (long long)scale, (long long)duration, field == FIELD_LOWER || field == FIELD_UPPER ? "true" : "false");
    if (supported) out += text;
    mode->Release();
  }
  modes->Release();
  return out;
}

static int list() {
  DlIterator* cards = openDriver();
  if (!cards) { printf("{\"driver\":false,\"cards\":[]}\n"); return 0; }
  printf("{\"driver\":true,\"cards\":[");
  DlCard* card = nullptr;
  for (int index = 0; cards->Next(&card) == S_OK; index += 1) {
    DlString name = nullptr;
    card->GetDisplayName(&name);
    int64_t support = IO_CAPTURE | IO_PLAYBACK;
    if (DlAttributes* attributes = ask<DlAttributes>(card, IID_DlAttributes)) { attributes->GetInt(ATTR_IO_SUPPORT, &support); attributes->Release(); }
    DlOutput* output = support & IO_PLAYBACK ? ask<DlOutput>(card, IID_DlOutput) : nullptr;
    printf("%s{\"id\":%d,\"name\":%s,\"input\":%s,\"output\":[%s]}", index ? "," : "", index, json(readText(name)).c_str(),
      support & IO_CAPTURE ? "true" : "false", output ? modesOf(output).c_str() : "");
    if (output) output->Release();
    card->Release();
  }
  printf("]}\n");
  return 0;
}

// ---------------------------------------------------------------- entrada: de la tarjeta a FFmpeg

struct Capture final : DlInputCallback {
  DlInput* input;
  Pipe pipe;
  Picture picture = {};
  uint32_t mode = 0;
  std::mutex mutex;
  std::condition_variable wake;
  struct Item { int64_t ticks; DlVideoInputFrame* video; Bytes audio; };
  std::deque<Item> queue;
  std::atomic<bool> signal{false}, changed{false};
  std::atomic<int64_t> lastSignal{0};
  int64_t zero = -1;

  static int64_t now() { return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now().time_since_epoch()).count(); }

  HRESULT DL_CALL QueryInterface(DlIid iid, void** out) override {
    if (!sameIid(iid, IID_Unknown) && !sameIid(iid, IID_DlInputCallback)) { *out = nullptr; return E_NOINTERFACE; }
    *out = this;
    return S_OK;
  }
  ULONG DL_CALL AddRef() override { return 2; }
  ULONG DL_CALL Release() override { return 1; }

  bool use(DlDisplayMode* next, uint32_t format, uint32_t flags) {
    picture = {next->GetWidth(), next->GetHeight(), 1, 25, next->GetFieldDominance(), format};
    next->GetFrameRate(&picture.duration, &picture.scale);
    mode = next->GetDisplayMode();
    return input->EnableVideoInput(mode, format, flags) == S_OK;
  }

  HRESULT DL_CALL VideoInputFormatChanged(uint32_t, DlDisplayMode* next, uint32_t kind) override {
    const uint32_t format = kind & DETECTED_RGB ? FMT_BGRA : FMT_UYVY;
    if (next->GetDisplayMode() == mode && format == picture.format) return S_OK;
    // Con la señal ya dentro, otro formato es otra señal: se acaba aquí y la app vuelve a pedirla.
    if (signal) { changed = true; wake.notify_all(); return S_OK; }
    input->PauseStreams();
    use(next, format, INPUT_DETECT_FORMAT);
    input->FlushStreams();
    input->StartStreams();
    return S_OK;
  }

  HRESULT DL_CALL VideoInputFrameArrived(DlVideoInputFrame* video, DlAudioPacket* audio) override {
    if (!video || video->GetFlags() & FRAME_NO_SIGNAL) return S_OK;
    if (video->GetWidth() != picture.width || video->GetHeight() != picture.height || video->GetPixelFormat() != picture.format) return S_OK;
    lastSignal = now();
    signal = true;
    Item item = {0, video, {}};
    int64_t duration = 0;
    video->GetStreamTime(&item.ticks, &duration, TICKS);
    if (zero < 0) zero = item.ticks;
    item.ticks = item.ticks > zero ? item.ticks - zero : 0;
    void* samples = nullptr;
    if (audio && audio->GetBytes(&samples) == S_OK) item.audio.assign((uint8_t*)samples, (uint8_t*)samples + audio->GetSampleFrameCount() * 4);
    Lock lock(mutex);
    // Si FFmpeg no da abasto se pierde imagen, nunca sonido: así no se acumula retraso.
    if (queue.size() >= 8) item.video = nullptr;
    else video->AddRef();
    queue.push_back(std::move(item));
    wake.notify_all();
    return S_OK;
  }

  /** Si la tarjeta no reconoce sola el formato, se prueban uno a uno hasta que entra imagen. */
  bool search() {
    DlDisplayModeIterator* modes = nullptr;
    DlDisplayMode* next = nullptr;
    if (input->GetDisplayModeIterator(&modes) != S_OK) return false;
    while (!signal && modes->Next(&next) == S_OK) {
      if (use(next, FMT_UYVY, 0) && input->StartStreams() == S_OK) {
        std::this_thread::sleep_for(std::chrono::milliseconds(500));
        if (!signal) input->StopStreams();
      }
      if (!signal) input->DisableVideoInput();
      next->Release();
    }
    modes->Release();
    return signal;
  }

  int run(DlCard* card, char** command) {
    input = ask<DlInput>(card, IID_DlInput);
    if (!input) quit(4, "card-no-input");
    DlBool detects = false;
    if (DlAttributes* attributes = ask<DlAttributes>(card, IID_DlAttributes)) attributes->GetFlag(ATTR_FORMAT_DETECTION, &detects);
    if (input->SetCallback(this) != S_OK || input->EnableAudioInput(AUDIO_48K, AUDIO_16BIT, 2) != S_OK) quit(6, "card-busy");
    if (detects) {
      DlDisplayMode* first = nullptr;
      if (input->GetDisplayMode(0x48703235 /* 1080p25 */, &first) != S_OK || !use(first, FMT_UYVY, INPUT_DETECT_FORMAT) || input->StartStreams() != S_OK) quit(6, "card-busy");
    }
    const int64_t start = now();
    while (!signal) {
      if (!detects && search()) break;
      if (now() - start > 15000) quit(7, "no-signal");
      std::this_thread::sleep_for(std::chrono::milliseconds(20));
    }
    pipe = launch(command, true, picture.interlaced());
    const Bytes header = matroskaHeader(picture);
    if (!pipe.write(header.data(), header.size())) quit(5, "ffmpeg-exited");
    const long row = picture.width * (picture.format == FMT_BGRA ? 4 : 2);
    Bytes tight;
    for (;;) {
      Lock lock(mutex);
      wake.wait_for(lock, std::chrono::milliseconds(500), [&] { return !queue.empty() || changed; });
      if (changed) quit(0, "format-changed");
      if (queue.empty()) {
        if (now() - lastSignal > 2000) quit(0, "signal-lost");
        continue;
      }
      Item item = std::move(queue.front());
      queue.pop_front();
      lock.unlock();
      bool ok = true;
      if (item.video) {
        void* pixels = nullptr;
        item.video->GetBytes(&pixels);
        const long stride = item.video->GetRowBytes();
        if (stride != row) {
          tight.resize(row * picture.height);
          for (long y = 0; y < picture.height; y += 1) memcpy(&tight[y * row], (uint8_t*)pixels + y * stride, row);
          pixels = tight.data();
        }
        ok = writeBlock(pipe, 1, item.ticks, (uint8_t*)pixels, row * picture.height);
        item.video->Release();
      }
      if (ok && !item.audio.empty()) ok = writeBlock(pipe, 2, item.ticks, item.audio.data(), item.audio.size());
      if (!ok) quit(0);
    }
  }
};

// ---------------------------------------------------------------- salida: de FFmpeg a la tarjeta

struct Playback final : Program, DlOutputCallback {
  DlOutput* output;
  int64_t shown = 0, scheduledSamples = 0;
  int late = 0;

  HRESULT DL_CALL QueryInterface(DlIid iid, void** out) override {
    if (!sameIid(iid, IID_Unknown) && !sameIid(iid, IID_DlOutputCallback)) { *out = nullptr; return E_NOINTERFACE; }
    *out = this;
    return S_OK;
  }
  ULONG DL_CALL AddRef() override { return 2; }
  ULONG DL_CALL Release() override { return 1; }

  void schedule(DlVideoFrame* frame) {
    std::vector<int16_t> sound;
    next(sound);
    void* pixels = nullptr;
    frame->GetBytes(&pixels);
    memcpy(pixels, last.data(), last.size());
    output->ScheduleVideoFrame(frame, shown * picture.duration, picture.duration, picture.scale);
    shown += 1;
    const uint32_t count = (uint32_t)(sound.size() / 2);
    uint32_t written = 0;
    output->ScheduleAudioSamples(sound.data(), count, scheduledSamples, AUDIO_48K, &written);
    scheduledSamples += count;
  }

  HRESULT DL_CALL ScheduledFrameCompleted(DlVideoFrame* frame, uint32_t result) override {
    if (result == FRAME_LATE || result == FRAME_DROPPED) late += 1;
    schedule(frame);
    return S_OK;
  }
  HRESULT DL_CALL ScheduledPlaybackHasStopped() override { return S_OK; }

  int run(DlCard* card, const char* wanted, char** command) {
    output = ask<DlOutput>(card, IID_DlOutput);
    if (!output) quit(4, "card-no-output");
    uint32_t mode = 0;
    for (int i = 0; i < 4; i += 1) mode = mode << 8 | (uint8_t)wanted[i];
    DlDisplayMode* chosen = nullptr;
    if (output->GetDisplayMode(mode, &chosen) != S_OK || !chosen) quit(4, "mode-missing");
    picture = {chosen->GetWidth(), chosen->GetHeight(), 1, 25, chosen->GetFieldDominance(), FMT_UYVY};
    chosen->GetFrameRate(&picture.duration, &picture.scale);
    if (output->EnableVideoOutput(mode, 0) != S_OK || output->EnableAudioOutput(AUDIO_48K, AUDIO_16BIT, 2, AUDIO_TIMESTAMPED) != S_OK) quit(6, "card-busy");
    output->SetScheduledFrameCompletionCallback(this);
    receive(command);
    const int ahead = 4; // imágenes que la tarjeta tiene siempre listas
    output->BeginAudioPreroll();
    for (int i = 0; i < ahead; i += 1) {
      DlMutableVideoFrame* frame = nullptr;
      if (output->CreateVideoFrame((int32_t)picture.width, (int32_t)picture.height, (int32_t)picture.width * 2, FMT_UYVY, 0, &frame) != S_OK) quit(6, "card-memory");
      schedule(frame);
    }
    output->EndAudioPreroll();
    if (output->StartScheduledPlayback(0, picture.scale, 1.0) != S_OK) quit(6, "card-busy");
    do std::this_thread::sleep_for(std::chrono::seconds(1)); while (report(late));
    output->StopScheduledPlayback(0, nullptr, 0);
    output->DisableAudioOutput();
    output->DisableVideoOutput();
    quit(0);
  }
};

/** Una parte de la orden en UTF-8. En Windows `main` la recibe con las letras del sistema y se perderían las tildes. */
static std::string argument(char** argv, int index) {
#ifdef _WIN32
  int count = 0;
  LPWSTR* args = CommandLineToArgvW(GetCommandLineW(), &count);
  char text[1024] = "";
  if (args && index < count) WideCharToMultiByte(CP_UTF8, 0, args[index], -1, text, sizeof text - 1, nullptr, nullptr);
  (void)argv;
  return text;
#else
  return argv[index];
#endif
}

int main(int argc, char** argv) {
#ifdef _WIN32
  _setmode(_fileno(stdout), _O_BINARY);
#endif
  const std::string action = argc > 1 ? argv[1] : "";
  if (action == "list") { const int code = list(); quit(code); }
  char** command = argv;
  while (*command && strcmp(*command, "--")) command += 1;
  if (action == "ndi-list") quit(ndi::list(argc > 2 ? atoi(argv[2]) : 1500));
  if (*command && command[1]) {
    if (action == "ndi-capture" && argc > 4) return ndi::capture(argument(argv, 2).c_str(), command + 1);
    if (action == "ndi-play" && argc > 8) return (new ndi::Send)->run(argument(argv, 2).c_str(), {atol(argv[3]), atol(argv[4]), atoll(argv[6]), atoll(argv[5]), 0, FMT_UYVY}, command + 1);
    if (action == "capture" && argc > 4) return (new Capture)->run(openCard(atoi(argv[2])), command + 1);
    if (action == "play" && argc > 5 && strlen(argv[3]) == 4) return (new Playback)->run(openCard(atoi(argv[2])), argv[3], command + 1);
  }
  quit(2, "uso: sdi list | capture <tarjeta> -- ffmpeg … | play <tarjeta> <formato> -- ffmpeg … | ndi-list | ndi-capture <señal> -- ffmpeg … | ndi-play <nombre> <ancho> <alto> <imágenes> <por> -- ffmpeg …");
}
