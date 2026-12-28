// NDI: las cámaras y programas que ya están en la red (cámaras NDI, móviles, OBS, vMix…), sin cables ni tarjetas.
//
//   sdi ndi-list [milisegundos]               → las señales que hay en la red, en JSON
//   sdi ndi-capture <señal> -- <ffmpeg …>     → una señal entra en FFmpeg. Por su entrada se le dice si está en el aire: «program»,
//                                               «preview» o «off» (se enciende la luz de la cámara)
//   sdi ndi-play <nombre> <ancho> <alto> <imágenes> <por> -- <ffmpeg …> → lo que saca FFmpeg se ofrece en la red con ese nombre
//
// La biblioteca de NDI no se puede repartir: se usa la que instala gratis cada persona (https://ndi.video). Aquí solo está lo justo de su
// interfaz pública para llamarla. NDI® es una marca registrada de Vizrt NDI AB.
#pragma once
#include "common.h"
#include <cmath>
#include <cstddef>

namespace ndi {

struct Source { const char* name; const char* address; };
struct FindSettings { bool local; const char* groups; const char* addresses; };
struct ReceiveSettings { Source source; int color; int bandwidth; bool fields; const char* name; };
struct SendSettings { const char* name; const char* groups; bool clockVideo, clockAudio; };
struct Video { int width, height; uint32_t kind; int rate, per; float aspect; int fields; int64_t timecode; uint8_t* data; int stride; const char* metadata; int64_t time; };
struct Audio { int rate, channels, count; int64_t timecode; uint32_t kind; uint8_t* data; int stride; const char* metadata; int64_t time; };
struct Tally { bool program, preview; };
struct Queue { int video, audio, metadata; };

constexpr uint32_t fourcc(const char (&name)[5]) { return (uint32_t)name[0] | (uint32_t)name[1] << 8 | (uint32_t)name[2] << 16 | (uint32_t)name[3] << 24; }
static const uint32_t UYVY = fourcc("UYVY"), BGRA = fourcc("BGRA"), BGRX = fourcc("BGRX"), FLOATS = fourcc("FLTp");
static const int COLOR_UYVY_BGRA = 1, BANDWIDTH_HIGHEST = 100, PROGRESSIVE = 1, GOT_VIDEO = 1, GOT_AUDIO = 2, GOT_ERROR = 4;
static const int64_t NO_TIME = INT64_MAX;

struct Library {
  bool (*initialize)();
  void* (*findCreate)(const FindSettings*);
  bool (*findWait)(void*, uint32_t);
  const Source* (*findSources)(void*, uint32_t*);
  void* (*receiveCreate)(const ReceiveSettings*);
  int (*receive)(void*, Video*, Audio*, void*, uint32_t);
  void (*freeVideo)(void*, const Video*);
  void (*freeAudio)(void*, const Audio*);
  bool (*setTally)(void*, const Tally*);
  void (*queue)(void*, Queue*);
  int (*connections)(void*);
  void* (*sendCreate)(const SendSettings*);
  void (*sendVideo)(void*, const Video*);
  void (*sendAudio)(void*, const Audio*);
};

static void* findLibrary() {
#ifdef _WIN32
  const std::string file = "Processing.NDI.Lib.x64.dll", bar = "\\";
  std::vector<std::string> places = {"C:\\Program Files\\NDI\\NDI 6 Runtime\\v6", "C:\\Program Files\\NDI\\NDI 6 Tools\\Runtime", "C:\\Program Files\\NDI\\NDI 5 Runtime\\v5"};
#elif defined(__APPLE__)
  const std::string file = "libndi.dylib", bar = "/";
  std::vector<std::string> places = {"/usr/local/lib", "/Library/NDI SDK for Apple/lib/macOS"};
#else
  const std::string file = "libndi.so.6", bar = "/";
  std::vector<std::string> places = {"/usr/local/lib", "/usr/lib"};
#endif
  for (const char* variable : {"NDI_RUNTIME_DIR_V5", "NDI_RUNTIME_DIR_V6"}) if (const char* folder = getenv(variable)) places.insert(places.begin(), folder);
  for (const std::string& place : places) {
#ifdef _WIN32
    if (void* found = (void*)LoadLibraryExA((place + bar + file).c_str(), nullptr, LOAD_WITH_ALTERED_SEARCH_PATH)) return found;
#else
    if (void* found = dlopen((place + bar + file).c_str(), RTLD_NOW | RTLD_LOCAL)) return found;
#endif
  }
  return nullptr;
}

/** La biblioteca de NDI de este ordenador; null si no está instalada (o es tan vieja que le falta algo). */
static const Library* load() {
  static Library library;
  void* file = findLibrary();
  if (!file) return nullptr;
  bool whole = true;
  auto bind = [&](auto& call, const char* name) {
#ifdef _WIN32
    call = (std::decay_t<decltype(call)>)(void*)GetProcAddress((HMODULE)file, name);
#else
    call = (std::decay_t<decltype(call)>)dlsym(file, name);
#endif
    whole = whole && call;
  };
  bind(library.initialize, "NDIlib_initialize");
  bind(library.findCreate, "NDIlib_find_create_v2");
  bind(library.findWait, "NDIlib_find_wait_for_sources");
  bind(library.findSources, "NDIlib_find_get_current_sources");
  bind(library.receiveCreate, "NDIlib_recv_create_v3");
  bind(library.receive, "NDIlib_recv_capture_v3");
  bind(library.freeVideo, "NDIlib_recv_free_video_v2");
  bind(library.freeAudio, "NDIlib_recv_free_audio_v3");
  bind(library.setTally, "NDIlib_recv_set_tally");
  bind(library.queue, "NDIlib_recv_get_queue");
  bind(library.connections, "NDIlib_recv_get_no_connections");
  bind(library.sendCreate, "NDIlib_send_create");
  bind(library.sendVideo, "NDIlib_send_send_video_v2");
  bind(library.sendAudio, "NDIlib_send_send_audio_v3");
  return whole && library.initialize() ? &library : nullptr;
}

static const Library* need() {
  const Library* library = load();
  if (!library) quit(3, "ndi-missing");
  return library;
}

static int list(int wait) {
  const Library* library = load();
  if (!library) { printf("{\"runtime\":false,\"sources\":[]}\n"); return 0; }
  const FindSettings settings = {true, nullptr, nullptr};
  void* finder = library->findCreate(&settings);
  // Las señales van contestando una a una: se espera hasta que no aparece ninguna más.
  const auto start = std::chrono::steady_clock::now();
  auto spent = [&] { return (int)std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - start).count(); };
  while (finder && spent() < wait) library->findWait(finder, (uint32_t)(wait - spent()));
  uint32_t count = 0;
  const Source* sources = finder ? library->findSources(finder, &count) : nullptr;
  printf("{\"runtime\":true,\"sources\":[");
  for (uint32_t i = 0; i < count; i += 1) printf("%s%s", i ? "," : "", json(sources[i].name).c_str());
  printf("]}\n");
  return 0;
}

// ---------------------------------------------------------------- entrada: de la red a FFmpeg

/** Lee órdenes de luz por la entrada hasta que se cierra. */
static void followTally(const Library* library, void* receiver) {
  char line[32];
  while (fgets(line, sizeof line, stdin)) {
    const Tally tally = {line[0] == 'p' && line[2] == 'o', line[0] == 'p' && line[2] == 'e'}; // «program», «preview»
    library->setTally(receiver, &tally);
  }
}

static int capture(const char* name, char** command) {
  const Library* library = need();
  // Sin medias imágenes: si la cámara manda entrelazado, NDI ya lo entrega entero.
  const ReceiveSettings settings = {{name, nullptr}, COLOR_UYVY_BGRA, BANDWIDTH_HIGHEST, false, "ContentStudios"};
  void* receiver = library->receiveCreate(&settings);
  if (!receiver) quit(6, "ndi-failed");
  std::thread(followTally, library, receiver).detach();
  using Clock = std::chrono::steady_clock;
  auto now = [] { return std::chrono::duration_cast<std::chrono::microseconds>(Clock::now().time_since_epoch()).count() / 100; }; // en TICKS
  const int64_t start = now();
  Pipe pipe;
  Picture picture = {};
  bool open = false;
  int64_t zero = 0, lastPicture = -1, lastSeen = start;
  int64_t soundZero = -1, heard = 0, told = 0; // dónde empezó el sonido seguido y cuántas muestras han llegado y salido desde entonces
  int soundRate = 48000;
  Bytes image, sound;
  // La última imagen, para repetirla si la señal no manda más: un cartel fijo no puede parecer una cámara caída.
  Video held = {};
  const uint8_t* heldPixels = nullptr;
  // Cuánto va el reloj de la señal por delante del nuestro. Si da un salto (se ha reiniciado la cámara), se vuelve a medir.
  int64_t offset = 0;
  bool known = false;
  auto ticksOf = [&](int64_t time) {
    const int64_t here = now();
    if (time == NO_TIME || time <= 0) return here;
    const int64_t there = time / 1000;
    if (!known || llabs(there - offset - here) > TICKS) { offset = there - here; known = true; }
    return there - offset;
  };
  for (;;) {
    Video video = {};
    Audio audio = {};
    const int got = library->receive(receiver, &video, &audio, nullptr, 250);
    if (got == GOT_ERROR) quit(0, "signal-lost");
    if (got == GOT_VIDEO) {
      const bool full = video.kind == BGRA || video.kind == BGRX;
      const long row = video.width * (full ? 4L : 2L);
      const uint32_t format = full ? FMT_BGRA : FMT_UYVY;
      lastSeen = now();
      if (video.kind != UYVY && !full) quit(6, "ndi-format");
      if (!open) {
        picture = {video.width, video.height, video.per > 0 ? video.per : 1, video.rate > 0 ? video.rate : 25, 0, format};
        pipe = launch(command, true);
        const Bytes header = matroskaHeader(picture);
        if (!pipe.write(header.data(), header.size())) quit(5, "ffmpeg-exited");
        zero = ticksOf(video.time);
        open = true;
      } else if (video.width != picture.width || video.height != picture.height || format != picture.format) quit(0, "format-changed");
      int64_t at = ticksOf(video.time) - zero;
      Queue waiting = {};
      library->queue(receiver, &waiting);
      // Si FFmpeg no da abasto se pierde imagen, nunca sonido: así no se acumula retraso.
      const bool skip = waiting.video > 3 && at > lastPicture && at - lastPicture < TICKS / 2;
      if (!skip) {
        if (at <= lastPicture) at = lastPicture + 1;
        lastPicture = at;
        const uint8_t* pixels = video.data;
        if (video.stride != row) {
          image.resize(row * video.height);
          for (long y = 0; y < video.height; y += 1) memcpy(&image[y * row], video.data + y * (ptrdiff_t)video.stride, row);
          pixels = image.data();
        }
        if (!writeBlock(pipe, 1, at, pixels, row * video.height)) quit(0);
        if (held.data) library->freeVideo(receiver, &held);
        held = video;
        heldPixels = pixels;
      } else library->freeVideo(receiver, &video);
    } else if (got == GOT_AUDIO) {
      if (open && audio.kind == FLOATS && audio.channels > 0 && audio.count > 0 && audio.rate > 0) {
        const int64_t at = ticksOf(audio.time) - zero;
        // El sonido va seguido, contado por muestras: solo se recoloca si hay un hueco de verdad (si no, chasquea).
        if (soundZero < 0 || audio.rate != soundRate || llabs(at - soundZero - told * TICKS / 48000) > TICKS / 10) { soundZero = at; soundRate = audio.rate; heard = told = 0; }
        // A 48.000 y en estéreo, que es lo que espera FFmpeg.
        heard += audio.count;
        const int count = (int)(heard * 48000 / audio.rate - told);
        const float* left = (const float*)audio.data;
        const float* right = audio.channels > 1 ? (const float*)(audio.data + audio.stride) : left;
        sound.resize(count * 4);
        for (int i = 0; i < count; i += 1) {
          const double from = (double)i * audio.rate / 48000;
          const int a = fmin(from, audio.count - 1), b = a + 1 < audio.count ? a + 1 : a;
          int side = 0;
          for (const float* channel : {left, right}) {
            const double value = channel[a] + (channel[b] - channel[a]) * fmin(1, from - a);
            const int16_t sample = (int16_t)lrint(fmax(-1, fmin(1, value)) * 32767);
            sound[i * 4 + side] = (uint8_t)sample;
            sound[i * 4 + side + 1] = (uint8_t)(sample >> 8);
            side += 2;
          }
        }
        const int64_t place = soundZero + told * TICKS / 48000;
        if (place >= 0 && !writeBlock(pipe, 2, place, sound.data(), sound.size())) quit(0);
        told += count;
      }
      library->freeAudio(receiver, &audio);
    }
    if (!open && now() - start > 15 * TICKS) quit(7, "no-signal");
    // Un cartel fijo puede no mandar nada durante un rato: solo se da por perdida si además no hay nadie al otro lado.
    if (open && heldPixels && now() - lastSeen > TICKS * 4 / 10 && now() - zero - lastPicture > TICKS * 4 / 10 && library->connections(receiver) > 0) {
      lastPicture = now() - zero;
      if (!writeBlock(pipe, 1, lastPicture, heldPixels, picture.width * (picture.format == FMT_BGRA ? 4L : 2L) * picture.height)) quit(0);
    }
    if (open && now() - lastSeen > 2 * TICKS && library->connections(receiver) == 0) quit(0, "signal-lost");
  }
}

// ---------------------------------------------------------------- salida: el programa, para cualquiera de la red

struct Send final : Program {
  int run(const char* name, const Picture& wanted, char** command) {
    const Library* library = need();
    const SendSettings settings = {name, nullptr, true, false}; // la imagen marca el compás
    void* sender = library->sendCreate(&settings);
    if (!sender) quit(6, "ndi-busy");
    picture = wanted;
    receive(command);
    std::vector<int16_t> sound;
    std::vector<float> floats;
    for (int64_t frame = 1;; frame += 1) {
      next(sound);
      const int count = (int)(sound.size() / 2);
      floats.resize(count * 2);
      for (int i = 0; i < count; i += 1) { floats[i] = sound[i * 2] / 32768.f; floats[count + i] = sound[i * 2 + 1] / 32768.f; }
      const Audio audio = {48000, 2, count, NO_TIME, FLOATS, (uint8_t*)floats.data(), count * (int)sizeof(float), nullptr, 0};
      const Video video = {(int)picture.width, (int)picture.height, UYVY, (int)picture.scale, (int)picture.duration, 0, PROGRESSIVE, NO_TIME, last.data(), (int)picture.width * 2, nullptr, 0};
      library->sendAudio(sender, &audio);
      library->sendVideo(sender, &video); // espera a que toque
      if (frame % (int64_t)(fps() + 0.5) == 0 && !report(0)) quit(0);
    }
  }
};

} // namespace ndi
