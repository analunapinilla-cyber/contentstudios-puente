// Lo que comparten las tarjetas (sdi.cpp) y NDI (ndi.h): enchufarse a FFmpeg, el Matroska sin comprimir y la cola del programa.
#pragma once
#include "decklink.h"
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <deque>
#include <mutex>
#include <string>
#include <thread>
#include <vector>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#else
#include <csignal>
#include <dlfcn.h>
#include <sys/wait.h>
#include <unistd.h>
#endif

using Bytes = std::vector<uint8_t>;
using Lock = std::unique_lock<std::mutex>;

[[noreturn]] static void quit(int code, const char* reason = nullptr) {
  if (reason) fprintf(stderr, "sdi: %s\n", reason);
  fflush(stdout);
  fflush(stderr);
  _exit(code); // sin esperar a los hilos de la tarjeta
}

// ---------------------------------------------------------------- FFmpeg, enchufado por una tubería

struct Pipe {
#ifdef _WIN32
  HANDLE handle = nullptr;
  bool write(const void* data, size_t size) {
    const char* at = (const char*)data;
    while (size) {
      DWORD done = 0;
      if (!WriteFile(handle, at, (DWORD)(size > (1u << 20) ? (1u << 20) : size), &done, nullptr) || !done) return false;
      at += done; size -= done;
    }
    return true;
  }
  bool read(void* data, size_t size) {
    char* at = (char*)data;
    while (size) {
      DWORD done = 0;
      if (!ReadFile(handle, at, (DWORD)(size > (1u << 20) ? (1u << 20) : size), &done, nullptr) || !done) return false;
      at += done; size -= done;
    }
    return true;
  }
#else
  int fd = -1;
  bool write(const void* data, size_t size) {
    const char* at = (const char*)data;
    while (size) {
      ssize_t done = ::write(fd, at, size);
      if (done < 0 && errno == EINTR) continue;
      if (done <= 0) return false;
      at += done; size -= done;
    }
    return true;
  }
  bool read(void* data, size_t size) {
    char* at = (char*)data;
    while (size) {
      ssize_t done = ::read(fd, at, size);
      if (done < 0 && errno == EINTR) continue;
      if (done <= 0) return false;
      at += done; size -= done;
    }
    return true;
  }
#endif
};

#ifdef _WIN32
/** Windows recibe la orden en un solo texto: cada parte entre comillas, como lo lee el propio FFmpeg. */
static std::wstring quoted(const std::wstring& part) {
  std::wstring out = L"\"";
  size_t slashes = 0;
  for (wchar_t c : part) {
    if (c == L'\\') { slashes += 1; continue; }
    out.append(c == L'"' ? slashes * 2 + 1 : slashes, L'\\');
    slashes = 0;
    out += c;
  }
  out.append(slashes * 2, L'\\');
  return out + L"\"";
}
#endif

static const char* const MARK = "@deinterlace,";
static const char* const DEINTERLACE = "bwdif=send_field:auto:all,";

/** Abre FFmpeg con su entrada (`feed`) o su salida conectada a este programa; lo demás es lo mismo que tiene este programa. */
static Pipe launch(char** command, bool feed, bool interlaced = false) {
  Pipe ours;
#ifdef _WIN32
  (void)command;
  int count = 0;
  LPWSTR* args = CommandLineToArgvW(GetCommandLineW(), &count);
  int first = 1;
  while (first < count && wcscmp(args[first], L"--")) first += 1;
  std::wstring line;
  for (int i = first + 1; i < count; i += 1) line += quoted(args[i]) + L" ";
  const std::string mark = MARK, filter = interlaced ? DEINTERLACE : "";
  const size_t at = line.find(std::wstring(mark.begin(), mark.end()));
  if (at != std::wstring::npos) line.replace(at, mark.size(), std::wstring(filter.begin(), filter.end()));
  SECURITY_ATTRIBUTES shared = {sizeof shared, nullptr, TRUE};
  HANDLE readEnd, writeEnd;
  if (!CreatePipe(&readEnd, &writeEnd, &shared, 8 << 20)) quit(5, "pipe");
  ours.handle = feed ? writeEnd : readEnd;
  SetHandleInformation(ours.handle, HANDLE_FLAG_INHERIT, 0);
  STARTUPINFOW start = {};
  start.cb = sizeof start;
  start.dwFlags = STARTF_USESTDHANDLES;
  start.hStdInput = feed ? readEnd : GetStdHandle(STD_INPUT_HANDLE);
  start.hStdOutput = feed ? GetStdHandle(STD_OUTPUT_HANDLE) : writeEnd;
  start.hStdError = GetStdHandle(STD_ERROR_HANDLE);
  for (HANDLE handle : {start.hStdInput, start.hStdOutput, start.hStdError}) SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
  PROCESS_INFORMATION process = {};
  if (!CreateProcessW(nullptr, line.data(), nullptr, nullptr, TRUE, 0, nullptr, nullptr, &start, &process)) quit(5, "ffmpeg-missing");
  CloseHandle(feed ? readEnd : writeEnd);
#else
  signal(SIGPIPE, SIG_IGN);
  static std::string filters;
  for (char** part = command; *part; part += 1) {
    const char* at = strstr(*part, MARK);
    if (!at) continue;
    filters = std::string((const char*)*part, at) + (interlaced ? DEINTERLACE : "") + (at + strlen(MARK));
    *part = filters.data();
  }
  int ends[2];
  if (pipe(ends)) quit(5, "pipe");
  pid_t child = fork();
  if (child < 0) quit(5, "fork");
  if (child == 0) {
    signal(SIGPIPE, SIG_DFL);
    dup2(feed ? ends[0] : ends[1], feed ? 0 : 1);
    close(ends[0]);
    close(ends[1]);
    execvp(command[0], command);
    _exit(127);
  }
  close(feed ? ends[0] : ends[1]);
  ours.fd = feed ? ends[1] : ends[0];
#endif
  return ours;
}

// ---------------------------------------------------------------- Matroska: lo mínimo para imagen y sonido sin comprimir

static void put(Bytes& out, const void* data, size_t size) { out.insert(out.end(), (const uint8_t*)data, (const uint8_t*)data + size); }
static void putId(Bytes& out, uint32_t id) { for (int shift = 24; shift >= 0; shift -= 8) if (id >> shift) out.push_back(id >> shift); }
static void putSize(Bytes& out, uint64_t size) { out.push_back(0x01); for (int shift = 48; shift >= 0; shift -= 8) out.push_back(size >> shift); }
static void element(Bytes& out, uint32_t id, const void* data, size_t size) { putId(out, id); putSize(out, size); put(out, data, size); }
static void element(Bytes& out, uint32_t id, const Bytes& body) { element(out, id, body.data(), body.size()); }
static void element(Bytes& out, uint32_t id, const char* text) { element(out, id, text, strlen(text)); }
static void number(Bytes& out, uint32_t id, uint64_t value) {
  uint8_t bytes[8];
  for (int i = 0; i < 8; i += 1) bytes[i] = value >> (56 - 8 * i);
  element(out, id, bytes, 8);
}

struct Picture {
  long width, height;
  int64_t duration, scale;
  uint32_t field, format;
  bool interlaced() const { return field == FIELD_LOWER || field == FIELD_UPPER; }
};
static const int64_t TICKS = 10000; // marcas de tiempo en décimas de milisegundo

static Bytes matroskaHeader(const Picture& p) {
  Bytes ebml, info, video, videoTrack, audio, audioTrack, tracks, out;
  element(ebml, 0x4282, "matroska");
  number(ebml, 0x4287, 4);
  number(ebml, 0x4285, 2);
  element(out, 0x1A45DFA3, ebml);
  putId(out, 0x18538067); // Segment, de largo desconocido: es un directo
  const uint8_t unknown[8] = {0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
  put(out, unknown, 8);
  number(info, 0x2AD7B1, 1000000000 / TICKS);
  element(info, 0x4D80, "sdi");
  element(info, 0x5741, "sdi");
  element(out, 0x1549A966, info);
  number(video, 0xB0, p.width);
  number(video, 0xBA, p.height);
  if (p.width == 720) { number(video, 0x54B0, p.height * 16 / 9); number(video, 0x54BA, p.height); } // definición estándar: panorámica
  number(video, 0x9A, p.interlaced() ? 1 : 2);
  if (p.interlaced()) number(video, 0x9D, p.field == FIELD_UPPER ? 1 : 6);
  element(video, 0x2EB524, p.format == FMT_BGRA ? "BGRA" : "UYVY", 4);
  number(videoTrack, 0xD7, 1);
  number(videoTrack, 0x73C5, 1);
  number(videoTrack, 0x83, 1);
  element(videoTrack, 0x86, "V_UNCOMPRESSED");
  number(videoTrack, 0x23E383, 1000000000 * p.duration / p.scale);
  element(videoTrack, 0xE0, video);
  const uint8_t rate[4] = {0x47, 0x3B, 0x80, 0x00}; // 48000.0
  element(audio, 0xB5, rate, 4);
  number(audio, 0x9F, 2);
  number(audio, 0x6264, 16);
  number(audioTrack, 0xD7, 2);
  number(audioTrack, 0x73C5, 2);
  number(audioTrack, 0x83, 2);
  element(audioTrack, 0x86, "A_PCM/INT/LIT");
  element(audioTrack, 0xE1, audio);
  element(tracks, 0xAE, videoTrack);
  element(tracks, 0xAE, audioTrack);
  element(out, 0x1654AE6B, tracks);
  return out;
}

/** Un bloque de imagen o de sonido, en su propio grupo, para que cada fotograma salga en cuanto llega. */
static bool writeBlock(Pipe& pipe, int track, int64_t ticks, const uint8_t* data, size_t size) {
  Bytes head, time;
  number(time, 0xE7, ticks);
  putId(head, 0x1F43B675);
  putSize(head, time.size() + 1 + 8 + 4 + size);
  put(head, time.data(), time.size());
  putId(head, 0xA3);
  putSize(head, 4 + size);
  const uint8_t block[4] = {(uint8_t)(0x80 | track), 0, 0, 0x80};
  put(head, block, 4);
  return pipe.write(head.data(), head.size()) && pipe.write(data, size);
}

/** Lee el Matroska que escribe FFmpeg y entrega cada bloque: (pista, milisegundos, datos). */
template <class OnBlock> static void readMatroska(Pipe& pipe, OnBlock onBlock) {
  int64_t cluster = 0;
  Bytes body;
  auto varint = [&](bool keepMarker, uint64_t& value) {
    uint8_t first = 0, next = 0;
    if (!pipe.read(&first, 1) || !first) return false;
    int extra = 0;
    while (!(first & (0x80 >> extra))) extra += 1;
    value = keepMarker ? first : first & (0x7F >> extra);
    bool ones = (first & (0x7F >> extra)) == (0x7F >> extra);
    for (int i = 0; i < extra; i += 1) {
      if (!pipe.read(&next, 1)) return false;
      ones = ones && next == 0xFF;
      value = value << 8 | next;
    }
    if (!keepMarker && ones) value = ~0ull;
    return true;
  };
  for (;;) {
    uint64_t id = 0, size = 0;
    if (!varint(true, id) || !varint(false, size)) return;
    if (id == 0x18538067 || id == 0x1F43B675 || id == 0xA0) continue; // Segment, Cluster y BlockGroup: se entra dentro
    if (size == ~0ull || size > (256u << 20)) return;
    body.resize(size);
    if (size && !pipe.read(body.data(), size)) return;
    if (id == 0xE7) {
      cluster = 0;
      for (uint8_t byte : body) cluster = cluster << 8 | byte;
    } else if ((id == 0xA3 || id == 0xA1) && size > 4) {
      onBlock(body[0] & 0x7F, cluster + (int16_t)(body[1] << 8 | body[2]), body.data() + 4, (size_t)size - 4);
    }
  }
}

// ---------------------------------------------------------------- texto para la app

static std::string json(const std::string& text) {
  std::string out = "\"";
  for (char c : text) {
    if (c == '"' || c == '\\') out += '\\';
    if ((unsigned char)c >= 0x20) out += c;
  }
  return out + "\"";
}


// ---------------------------------------------------------------- el programa que llega de FFmpeg, a la espera de salir

/** Guarda imagen y sonido hasta que toca sacarlos. Quien lo saca lleva su reloj, que nunca va igual que el del navegador. */
struct Program {
  Picture picture = {};
  std::mutex mutex;
  std::deque<Bytes> frames;      // imágenes que esperan turno
  std::deque<int16_t> samples;   // sonido que espera turno
  int64_t firstSample = -1;      // a qué instante corresponde el primero de la cola
  int64_t taken = 0;             // imágenes sacadas ya de la cola
  int64_t asked = 0;             // imágenes que se han pedido
  int repeated = 0, dropped = 0;
  size_t least = SIZE_MAX;       // lo más vacía que ha estado la cola en los últimos dos segundos
  bool filling = true;
  std::atomic<bool> ended{false};
  Bytes last;

  double fps() const { return (double)picture.scale / picture.duration; }
  /** Reserva: el navegador manda a golpes de una décima, así que se guardan dos antes de empezar. */
  size_t reserve() const { return (size_t)(fps() * 0.2 + 0.5); }
  int64_t sampleAt(int64_t frame) const { return frame * 48000 * picture.duration / picture.scale; }

  /** Quita la primera imagen de la cola y deja en `sound` el sonido que le toca. */
  void take(std::vector<int16_t>* sound) {
    const int64_t from = sampleAt(taken), to = sampleAt(taken + 1);
    taken += 1;
    if (sound) sound->assign((to - from) * 2, 0);
    while (firstSample >= 0 && firstSample < to && samples.size() >= 2) {
      if (sound && firstSample >= from) { (*sound)[(firstSample - from) * 2] = samples[0]; (*sound)[(firstSample - from) * 2 + 1] = samples[1]; }
      samples.pop_front();
      samples.pop_front();
      firstSample += 1;
    }
    // Si solo se descarta, `last` no se toca: puede estar saliendo en este momento desde otro hilo.
    if (sound) last.swap(frames.front());
    frames.pop_front();
  }

  /** La imagen que toca queda en `last` (la misma de antes si no ha llegado otra) y su sonido en `sound`. */
  void next(std::vector<int16_t>& sound) {
    Lock lock(mutex);
    if (frames.size() < least) least = frames.size();
    // El reloj de la tarjeta y el del navegador no van iguales: lo que sobra se descuenta poco a poco, imagen y sonido a la vez.
    if (asked % (int64_t)(fps() * 2) == 0) {
      size_t extra = least != SIZE_MAX && least > reserve() ? least - reserve() : 0;
      if (extra < fps() / 2 && extra > 1) extra = 1;
      for (; extra && frames.size() > 1; extra -= 1) { take(nullptr); dropped += 1; }
      least = SIZE_MAX;
    }
    if (filling && (frames.size() >= reserve() || (ended && !frames.empty()))) filling = false;
    if (!filling && !frames.empty()) take(&sound);
    else { filling = true; if (taken) repeated += 1; }
    asked += 1;
    sound.resize((sampleAt(asked) - sampleAt(asked - 1)) * 2, 0);
  }

  /** Abre FFmpeg y va guardando lo que saca. Hasta que llega algo, `last` es negro. */
  void receive(char** command) {
    const size_t size = picture.width * 2 * picture.height;
    last.resize(size);
    for (size_t i = 0; i < size; i += 2) { last[i] = 0x80; last[i + 1] = 0x10; }
    Pipe pipe = launch(command, false);
    std::thread([this, pipe, size]() mutable {
      readMatroska(pipe, [&](int track, int64_t ms, const uint8_t* data, size_t length) {
        Lock lock(mutex);
        if (track == 1 && length == size) frames.emplace_back(data, data + length);
        if (track == 2) {
          // El sonido llega seguido; solo se recoloca si hay un salto de verdad (redondear al milisegundo haría chasquidos).
          if (firstSample < 0 || (samples.empty() && llabs(ms * 48 - firstSample) > 960)) firstSample = ms * 48;
          for (size_t i = 0; i + 1 < length; i += 2) samples.push_back((int16_t)(data[i] | data[i + 1] << 8));
        }
        // Tope de memoria por si nadie saca imagen: dos segundos.
        while (frames.size() > fps() * 2) { take(nullptr); dropped += 1; }
      });
      ended = true;
    }).detach();
  }

  /** Cuenta al puente cómo va; false cuando ya no queda nada por sacar. */
  bool report(int late) {
    Lock lock(mutex);
    printf("{\"frames\":%lld,\"waiting\":%zu,\"repeated\":%d,\"dropped\":%d,\"late\":%d}\n", (long long)taken, frames.size(), repeated, dropped, late);
    fflush(stdout);
    return !(ended && frames.empty());
  }
};
