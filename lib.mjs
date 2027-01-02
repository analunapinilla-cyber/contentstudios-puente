// Lógica pura del puente de emisión: sin red ni procesos, para poder probarla con `node --test`.

export const VERSION = "1.8.1";
export const DEFAULT_PORT = 8789;

/** Webs desde las que se acepta emitir. Se pueden añadir más con BRIDGE_ORIGINS (separadas por comas). */
export const DEFAULT_ORIGINS = [
  "https://contentstudios.app",
  "https://www.contentstudios.app",
  "https://beta.contentstudios.app",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
];

export const MAX_DESTINATIONS = 5;

/** Sala gratis: el puente trocea el programa (HLS, 2 s) y sube cada trozo a R2 con URLs firmadas por la app. */
export const HLS_PLAYLIST = "puente.m3u8";
export const HLS_SEGMENT_PATTERN = "p-%05d.ts";
export const MAX_HLS_URLS = 600;
// Tienen que coincidir con las que firma la app (lib/live-switch/bridge-hls.ts): si no, R2 rechaza la subida.
export const HLS_PLAYLIST_HEADERS = { "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-cache, max-age=1" };
export const HLS_SEGMENT_HEADERS = { "Content-Type": "video/mp2t", "Cache-Control": "public, max-age=86400, immutable" };

/** Calidades que ofrece la app. Bitrate de vídeo en kbps, según las recomendaciones de YouTube. */
export const PRESETS = {
  "720p25": { width: 1280, height: 720, fps: 25, videoKbps: 4500 },
  "720p30": { width: 1280, height: 720, fps: 30, videoKbps: 4500 },
  "1080p25": { width: 1920, height: 1080, fps: 25, videoKbps: 6000 },
  "1080p30": { width: 1920, height: 1080, fps: 30, videoKbps: 6000 },
  "1080p50": { width: 1920, height: 1080, fps: 50, videoKbps: 9000 },
  "1080p60": { width: 1920, height: 1080, fps: 60, videoKbps: 9000 },
  "2160p25": { width: 3840, height: 2160, fps: 25, videoKbps: 30000 },
  "2160p30": { width: 3840, height: 2160, fps: 30, videoKbps: 30000 },
  "2160p50": { width: 3840, height: 2160, fps: 50, videoKbps: 35000 },
  "2160p60": { width: 3840, height: 2160, fps: 60, videoKbps: 35000 },
};

export function parseOrigins(env) {
  const extra = (env ?? "").split(",").map((item) => item.trim().replace(/\/+$/, "")).filter(Boolean);
  return [...new Set([...DEFAULT_ORIGINS, ...extra])];
}

/**
 * Solo las direcciones de la lista. Antes valía cualquier contentstudios-*.vercel.app, pero ese nombre lo puede registrar
 * cualquiera en Vercel y emitir desde este ordenador. Para una web de pruebas: BRIDGE_ORIGINS.
 */
export function isAllowedOrigin(origin, allowed) {
  return Boolean(origin) && allowed.includes(origin);
}

export function isLoopbackHost(host) {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

/** Solo RTMP o RTMPS con servidor; sin usuario ni contraseña en la URL. */
export function parseDestination(value) {
  if (typeof value !== "string" || value.length > 1000) return null;
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "rtmp:" && url.protocol !== "rtmps:") return null;
  if (!url.hostname || url.username || url.password) return null;
  // El separador del muxer «tee» de FFmpeg es «|»: no puede ir dentro de una URL.
  if (/[|\s\\[\]]/.test(value)) return null;
  return value.trim();
}

function httpsUrl(value) {
  if (typeof value !== "string" || value.length > 4000) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
}

/** URLs de subida a R2: [{ seq, url }], cada una para un trozo. */
export function parseHlsSegments(value) {
  if (!Array.isArray(value) || value.length > MAX_HLS_URLS) return null;
  const segments = [];
  for (const item of value) {
    const url = httpsUrl(item?.url);
    if (!Number.isInteger(item?.seq) || item.seq < 0 || !url) return null;
    segments.push({ seq: item.seq, url });
  }
  return segments;
}

export function parseHls(value) {
  if (value === undefined || value === null) return { ok: true, hls: null };
  const playlistUrl = httpsUrl(value.playlistUrl);
  const segments = parseHlsSegments(value.segments);
  if (!playlistUrl || !segments || segments.length === 0) return { ok: false };
  return { ok: true, hls: { playlistUrl, segments } };
}

/** Con qué nombre sale el programa por NDI. En la red se ve como «ORDENADOR (ContentStudios)». */
export const NDI_NAME = "ContentStudios";
const NDI_HEIGHTS = { 720: 1280, 1080: 1920, 2160: 3840 };

/** Los formatos en que se puede ofrecer el programa por NDI: `1080p50`. No dependen de ningún aparato. */
export function ndiFormat(id) {
  const match = /^(720|1080|2160)p(25|30|50|60)$/.exec(typeof id === "string" ? id : "");
  return match ? { id, label: id, width: NDI_HEIGHTS[match[1]], height: Number(match[1]), rate: [Number(match[2]), 1], interlaced: false } : null;
}

/** El nombre de una señal de la red: «ORDENADOR (Cámara 1)». Va como un dato suelto, nunca dentro de una orden. */
const isNdiName = (value) => typeof value === "string" && value.length > 0 && value.length <= 250 && !/[\u0000-\u001f]/.test(value) && !value.startsWith("-");

/** Lo que cuenta `sdi ndi-list`, sin repetir (por cable y por wifi a la vez salen dos veces) y sin nuestro propio programa: meterlo en la mesa sería verse a sí misma sin fin. */
export function parseNdiSources(text, own) {
  let found;
  try { found = JSON.parse(text); } catch { return { runtime: false, sources: [] }; }
  return { runtime: found.runtime === true, sources: [...new Set(found.sources ?? [])].filter((name) => isNdiName(name) && name.toLowerCase() !== `${own} (${NDI_NAME})`.toLowerCase()).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })) };
}

/** Qué señales están en el aire y cuáles esperan: enciende la luz de cada cámara. */
export function parseTally(body) {
  const names = (value) => (Array.isArray(value) ? value.filter(isNdiName).slice(0, 32) : []);
  return { program: names(body?.program), preview: names(body?.preview) };
}

/** El programa por una tarjeta SDI: `{ card: "sdi-0", format: "Hp25" }`. El formato se comprueba luego con los de la tarjeta. Por NDI, `{ card: "ndi", format: "1080p50" }`. */
function parseCardOutput(body) {
  if (body.card === "ndi") return ndiFormat(body.format) ? { ok: true, urls: [], preset: null, hls: null, card: "ndi", format: body.format } : { ok: false, error: "card:invalid" };
  const id = sdiNumber(body.card);
  if (id === null || typeof body.format !== "string" || !/^[\w ]{4}$/.test(body.format)) return { ok: false, error: "card:invalid" };
  return { ok: true, urls: [], preset: null, hls: null, card: body.card, format: body.format };
}

export function parseStartBody(body) {
  if (body?.card !== undefined) return parseCardOutput(body);
  const urls = Array.isArray(body?.urls) ? body.urls : [];
  const hls = parseHls(body?.hls);
  if (!hls.ok) return { ok: false, error: "hls:invalid" };
  // Sin plataformas vale si hay sala (HLS): se emite solo a la sala propia.
  if (urls.length === 0 && !hls.hls) return { ok: false, error: "destination:empty" };
  if (urls.length > MAX_DESTINATIONS) return { ok: false, error: "destination:too-many" };
  const clean = [];
  for (const [index, raw] of urls.entries()) {
    const url = parseDestination(raw);
    if (!url) return { ok: false, error: "destination:invalid", index };
    if (clean.includes(url)) return { ok: false, error: "destination:duplicate", index };
    clean.push(url);
  }
  const preset = PRESETS[body?.preset] ? body.preset : "1080p30";
  return { ok: true, urls: clean, preset, hls: hls.hls };
}

/** Lo que se puede enseñar o registrar: servidor sin la clave. */
export function redactUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "rtmp://…";
  }
}

/** Ajustes de cada codificador. El de la tarjeta gráfica o el Mac descarga la CPU; libx264 vale en cualquier equipo. */
export function encoderArgs(encoder, { fps, videoKbps }) {
  const gop = String(fps * 2); // un fotograma clave cada 2 s (YouTube: recomendado 2, nunca más de 4)
  const rate = ["-b:v", `${videoKbps}k`, "-maxrate", `${videoKbps}k`, "-bufsize", `${videoKbps * 2}k`];
  const gopArgs = ["-g", gop, "-keyint_min", gop];
  switch (encoder) {
    case "h264_nvenc":
      return ["-c:v", "h264_nvenc", "-preset", "p4", "-tune", "ll", "-rc", "cbr", ...rate, ...gopArgs, "-bf", "2", "-profile:v", "high"];
    case "h264_qsv":
      return ["-c:v", "h264_qsv", "-preset", "veryfast", ...rate, ...gopArgs, "-profile:v", "high"];
    case "h264_amf":
      return ["-c:v", "h264_amf", "-usage", "lowlatency", "-rc", "cbr", ...rate, ...gopArgs, "-profile:v", "high"];
    case "h264_videotoolbox":
      return ["-c:v", "h264_videotoolbox", "-realtime", "1", "-allow_sw", "1", ...rate, ...gopArgs, "-profile:v", "high"];
    default:
      return ["-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", ...rate, ...gopArgs, "-sc_threshold", "0", "-profile:v", "high"];
  }
}

/**
 * Cada destino va en su propio hilo («fifo»): si se corta, los demás no lo notan y él vuelve a conectar solo, una y otra vez, empezando por
 * un fotograma clave. Sin respuesta en 8 s se da por cortado. Los «:» van con tres barras: los leen dos capas de FFmpeg.
 */
const RECONNECT = ["attempt_recovery=1", "recover_any_error=1", "recovery_wait_time=1", "restart_with_keyframe=1", "drop_pkts_on_overflow=1", "queue_size=1800"].join("\\\\\\:");

/**
 * Una salida por destino con el muxer «tee»: si una plataforma rechaza la clave, las demás siguen.
 * Con sala, una salida más en trozos HLS de 2 s en la carpeta de trabajo (rutas relativas: FFmpeg se lanza en ella).
 */
/** `from`: por qué trozo sigue la sala. Al volver de un corte no se empieza de cero: quien mira se quedaría parado. */
export function teeTarget(urls, hls = false, reconnect = true, from = 0) {
  const outputs = urls.map((url) => `[f=flv:onfail=ignore:${reconnect ? `use_fifo=1:fifo_options=${RECONNECT}:rw_timeout=8000000:` : ""}flvflags=no_duration_filesize]${url}`);
  if (hls) {
    outputs.push(`[f=hls:onfail=ignore:hls_time=2:hls_list_size=8:start_number=${from}:hls_flags=delete_segments+independent_segments+temp_file${from ? "+discont_start" : ""}:hls_segment_filename=${HLS_SEGMENT_PATTERN}]${HLS_PLAYLIST}`);
  }
  return outputs.join("|");
}

/** Nombres de los trozos que cita una lista HLS, en orden. */
export function playlistSegments(text) {
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
}

export function segmentSeq(name) {
  const match = /^p-(\d{5,})\.ts$/.exec(name);
  return match ? Number.parseInt(match[1], 10) : null;
}

/** Argumentos de FFmpeg: lee el programa por la entrada estándar y lo manda a todos los destinos. */
export function buildFfmpegArgs({ urls, preset, encoder, hls = false, reconnect = true, from = 0 }) {
  const p = PRESETS[preset] ?? PRESETS["1080p30"];
  return [
    "-hide_banner",
    "-loglevel", "warning",
    "-nostats",
    "-progress", "pipe:1",
    "-stats_period", "1",
    "-fflags", "+genpts+discardcorrupt",
    "-thread_queue_size", "1024",
    "-i", "pipe:0",
    "-map", "0:v:0",
    "-map", "0:a:0?",
    "-vf", `scale=${p.width}:${p.height}:force_original_aspect_ratio=decrease,pad=${p.width}:${p.height}:(ow-iw)/2:(oh-ih)/2,fps=${p.fps},format=yuv420p`,
    ...encoderArgs(encoder, p),
    // Con varias salidas («tee») FFmpeg no pone solo la cabecera del H.264, y sin ella un servidor RTMP estricto rechaza el directo.
    "-flags", "+global_header",
    "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2",
    "-f", "tee",
    teeTarget(urls, hls, reconnect, from),
  ];
}

/** Cámaras de red a la vez. Cada una que «recibe» escucha en su propio puerto. */
export const MAX_INPUTS = 16;
export const INPUT_PORTS = { rtmp: 1935, srt: 9000 };
const PULL_PROTOCOLS = ["rtsp:", "rtsps:", "rtmp:", "rtmps:", "srt:"];
/** De una dirección SRT solo se aceptan estos ajustes; el modo lo pone el puente. */
const SRT_OPTIONS = ["streamid", "passphrase", "pbkeylen", "latency"];

/** Dirección de una cámara, un dron o un codificador al que hay que conectarse (aquí sí puede llevar usuario y contraseña). */
export function parseInputUrl(value) {
  if (typeof value !== "string" || value.length > 1000) return null;
  const text = value.trim();
  if (/[\s|\\"'<>]/.test(text)) return null;
  let url;
  try { url = new URL(text); } catch { return null; }
  if (!PULL_PROTOCOLS.includes(url.protocol)) return null;
  // Los protocolos que no son web se leen sin validar el servidor: se saca a mano.
  const host = /^[a-z]+:\/\/(?:[^@/]*@)?(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?(?:[/?]|$)/i.exec(text);
  if (!host) return null;
  if (url.protocol !== "srt:") return text;
  if (!host[2]) return null;
  const query = new URLSearchParams(text.split("?")[1] ?? "");
  const kept = new URLSearchParams({ mode: "caller" });
  for (const key of SRT_OPTIONS) if (query.get(key)) kept.set(key, query.get(key));
  return `srt://${host[1]}:${host[2]}?${kept}`;
}

/** Lo que pide la app: conectarse a una dirección o esperar a que la cámara mande la señal a este ordenador. */
export function parseInputBody(body) {
  const transcode = body?.transcode === true;
  if (body?.mode === "listen") {
    const { protocol, slot } = body;
    if (!(protocol in INPUT_PORTS) || !Number.isInteger(slot) || slot < 0 || slot >= MAX_INPUTS) return { ok: false, error: "input:invalid" };
    const port = INPUT_PORTS[protocol] + slot;
    return { ok: true, listen: true, port, transcode, url: protocol === "rtmp" ? `rtmp://0.0.0.0:${port}/live/camara` : `srt://0.0.0.0:${port}?mode=listener` };
  }
  if (body?.mode === "card") {
    const known = sdiNumber(body.card) !== null || /^dshow-\d{1,2}$/.test(body.card);
    return known ? { ok: true, card: body.card } : { ok: false, error: "input:invalid" };
  }
  if (body?.mode === "ndi") return isNdiName(body.source) ? { ok: true, ndi: body.source } : { ok: false, error: "input:invalid" };
  const url = parseInputUrl(body?.url);
  return url ? { ok: true, listen: false, port: null, transcode, url } : { ok: false, error: "input:invalid" };
}

/**
 * Argumentos de FFmpeg para una cámara de red: la entrega al navegador en trozos de una décima, por la salida estándar. Sin
 * `transcode` la imagen pasa tal cual (no gasta procesador); con él se convierte, para lo que el navegador no sabe leer.
 */
export function buildInputArgs({ url, listen, transcode, encoder }) {
  const protocol = url.split(":")[0];
  const input = protocol.startsWith("rtsp") ? ["-rtsp_transport", "tcp", "-timeout", "8000000"]
    : protocol.startsWith("rtmp") ? (listen ? ["-listen", "1"] : ["-rw_timeout", "8000000"])
    : ["-f", "mpegts"];
  const video = transcode ? [...encoderArgs(encoder, { fps: 15, videoKbps: 12000 }), "-bf", "0", "-pix_fmt", "yuv420p"] : ["-c:v", "copy"];
  return [
    "-hide_banner", "-loglevel", "warning", "-nostdin", "-nostats",
    "-protocol_whitelist", "rtmp,rtmps,rtsp,rtsps,srt,tcp,udp,rtp,tls,crypto",
    "-fflags", "+genpts+discardcorrupt",
    "-analyzeduration", "1500000", "-probesize", "2000000",
    ...input, "-i", url,
    "-map", "0:v:0", "-map", "0:a:0?",
    ...video,
    ...BROWSER_OUTPUT,
  ];
}

/** Cómo se le entrega al navegador: sonido AAC y trozos de una décima por la salida estándar. */
const BROWSER_OUTPUT = [
  "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2",
  "-max_muxing_queue_size", "1024",
  "-f", "mp4", "-movflags", "+empty_moov+default_base_moof", "-frag_duration", "100000", "-flush_packets", "1", "pipe:1",
];

/** Las tarjetas DeckLink se llaman «sdi-0», «sdi-1»… en el orden en que las da su controlador. */
export function sdiNumber(card) {
  const match = /^sdi-(\d{1,2})$/.exec(typeof card === "string" ? card : "");
  return match ? Number.parseInt(match[1], 10) : null;
}

/** Formatos de salida que tienen sentido para el programa: del HD al 4K. */
const OUTPUT_WIDTHS = [1280, 1920, 3840];

/** Lo que cuenta `sdi list`, listo para la app. */
export function parseSdiCards(text) {
  let found;
  try { found = JSON.parse(text); } catch { return { driver: false, cards: [] }; }
  const cards = (found.cards ?? []).map((card) => ({
    id: `sdi-${card.id}`,
    name: card.name,
    input: card.input,
    formats: card.output.filter((mode) => OUTPUT_WIDTHS.includes(mode.width) && mode.rate[0] / mode.rate[1] <= 61).map((mode) => {
      const rate = (mode.rate[0] / mode.rate[1]) * (mode.interlaced ? 2 : 1);
      return { id: mode.id, label: `${mode.height}${mode.interlaced ? "i" : "p"}${Number(rate.toFixed(2))}`, width: mode.width, height: mode.height, rate: mode.rate, interlaced: mode.interlaced };
    }),
  }));
  return { driver: found.driver === true, cards };
}

/**
 * Las demás tarjetas de Windows (AJA, Magewell, Bluefish…): las que tienen controlador DirectShow, aunque el navegador no las
 * enseñe como cámara. De cada una se busca también su sonido. Las de Blackmagic van aparte, por su propio camino.
 */
export function parseDirectShow(log) {
  const devices = [];
  for (const line of log.split(/\r?\n/)) {
    const name = /^\[[^\]]+\]\s+"(.+)" \((none|audio|video|audio, video|video, audio)\)\s*$/.exec(line);
    if (name) { devices.push({ name: name[1], kind: name[2], path: name[1] }); continue; }
    const path = /^\[[^\]]+\]\s+Alternative name "(.+)"\s*$/.exec(line);
    if (path && devices.length) devices[devices.length - 1].path = path[1];
  }
  const brand = (device) => device.name.toLowerCase().split(/[\s(-]+/).find((word) => word.length > 2);
  return devices
    .filter((device) => device.kind !== "audio" && !/blackmagic|decklink|ultrastudio|obs virtual/i.test(device.name))
    .map((device, index) => {
      const sound = device.kind.includes("audio") ? device : devices.find((other) => other.kind === "audio" && brand(other) === brand(device));
      return { id: `dshow-${index}`, name: device.name, video: device.path, audio: sound?.path ?? null };
    });
}

/**
 * Argumentos de FFmpeg para una tarjeta. Con `device` (DirectShow) la abre FFmpeg; sin él, la señal le llega sin comprimir de
 * nuestro programa `sdi`, que cambia «@deinterlace,» por el filtro que pida esa señal.
 */
export function buildCardInputArgs({ device, encoder }) {
  const input = device
    ? ["-f", "dshow", "-rtbufsize", "512M", "-audio_buffer_size", "50", "-i", `video=${device.video}${device.audio ? `:audio=${device.audio}` : ""}`]
    : ["-f", "matroska", "-probesize", "32", "-analyzeduration", "0", "-i", "pipe:0"];
  // Sin tarjeta gráfica, comprimir 4K en directo no da: se queda en 1080.
  const size = encoder === "libx264" ? "scale='trunc(min(1920,iw*sar)/2)*2':-2,setsar=1" : "scale='trunc(iw*sar/2)*2':ih,setsar=1";
  return [
    "-hide_banner", "-loglevel", "warning", ...(device ? ["-nostdin"] : []), "-nostats",
    ...input,
    "-map", "0:v:0", "-map", "0:a:0?",
    "-vf", `${device ? "bwdif=send_field:auto:interlaced," : "@deinterlace,"}${size}`,
    ...encoderArgs(encoder, { fps: 15, videoKbps: 25000 }), "-bf", "0", "-pix_fmt", "yuv420p",
    ...(encoder === "libx264" ? ["-preset", "ultrafast"] : []),
    ...BROWSER_OUTPUT,
  ];
}

/** Argumentos de FFmpeg para sacar el programa por una tarjeta: lo deja sin comprimir, con el tamaño y la cadencia exactos. */
export function buildCardOutputArgs({ width, height, rate, interlaced }) {
  const cadence = `${rate[0] * (interlaced ? 2 : 1)}/${rate[1]}`;
  return [
    "-hide_banner", "-loglevel", "warning", "-nostats",
    "-fflags", "+genpts+discardcorrupt", "-thread_queue_size", "1024",
    // La cabecera ya dice qué lleva: sin esto tardaría cinco segundos en arrancar.
    "-analyzeduration", "300000", "-probesize", "1000000",
    "-i", "pipe:0",
    "-map", "0:v:0", "-map", "0:a:0?",
    "-vf", `scale=${width}:${height}:force_original_aspect_ratio=decrease:out_color_matrix=bt709:out_range=tv,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,fps=${cadence}:start_time=0,${interlaced ? "interlace=tff," : ""}format=uyvy422`,
    "-af", "aresample=async=1:first_pts=0",
    "-c:v", "rawvideo", "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2",
    "-allow_raw_vfw", "1", "-f", "matroska", "-live", "1", "-flush_packets", "1", "pipe:1",
  ];
}

/** La última línea completa que cuenta `sdi play` (cuántas imágenes van, cuántas ha tenido que repetir…). */
export function parseCardProgress(text) {
  const line = text.split("\n").slice(0, -1).at(-1);
  try { return line ? JSON.parse(line) : null; } catch { return null; }
}

/** Lo que dice `sdi` al no poder seguir, en palabras de la app. */
export function cardError(log) {
  const reason = /sdi: ([a-z-]+)/.exec(log)?.[1];
  if (reason === "ndi-missing") return "ndi:missing";
  if (["driver-missing", "card-missing", "card-busy", "no-signal"].includes(reason)) return `card:${reason.replace("card-", "")}`;
  return /Could not run graph|already in use/i.test(log) ? "card:busy" : null;
}

/** Direcciones de este ordenador en la red local, para escribirlas en la cámara o el dron. */
export function lanAddresses(interfaces) {
  const found = [];
  for (const [name, list] of Object.entries(interfaces)) {
    if (/^(docker|veth|br-|vmnet|vboxnet|utun|tun|tap)/i.test(name)) continue;
    for (const item of list ?? []) if (item.family === "IPv4" && !item.internal && !item.address.startsWith("169.254.")) found.push(item.address);
  }
  return [...new Set(found)];
}

/** Lee los bloques «clave=valor» de `-progress` y devuelve el último completo. */
export function parseProgress(text) {
  const blocks = text.split(/progress=(?:continue|end)\s*/);
  const last = blocks.length > 1 ? blocks[blocks.length - 2] : "";
  if (!last) return null;
  const values = {};
  for (const line of last.split(/\r?\n/)) {
    const [key, ...rest] = line.split("=");
    if (key) values[key.trim()] = rest.join("=").trim();
  }
  const speed = Number.parseFloat((values.speed ?? "").replace(/x$/, ""));
  const outTimeMs = Math.round((Number.parseInt(values.out_time_us ?? values.out_time_ms ?? "0", 10) || 0) / 1000);
  let kbps = Number.parseFloat((values.bitrate ?? "").replace(/kbits\/s$/, ""));
  // Con varias salidas («tee») FFmpeg da «N/A»: se saca de los bytes escritos entre destinos.
  if (!Number.isFinite(kbps)) {
    const bytes = Number.parseInt(values.total_size ?? "", 10);
    kbps = Number.isFinite(bytes) && outTimeMs > 0 ? (bytes * 8) / outTimeMs : 0;
  }
  return {
    fps: Number.parseFloat(values.fps ?? "") || 0,
    kbps: Math.round(kbps),
    speed: Number.isFinite(speed) ? speed : 0,
    dropped: Number.parseInt(values.drop_frames ?? "0", 10) || 0,
    outTimeMs,
  };
}

/** Qué destinos han fallado, según lo que escribe FFmpeg (el muxer «tee» nombra la URL que falla). */
export function failedDestinations(log, urls) {
  const failed = new Set();
  for (const line of log.split(/\r?\n/)) {
    if (!/error|failed|refused|broken pipe|timed out|i\/o/i.test(line)) continue;
    urls.forEach((url, index) => {
      if (line.includes(url) || line.includes(redactUrl(url).replace(/^rtmps?:\/\//, ""))) failed.add(index);
    });
  }
  return failed;
}

/** Los trozos llegan por peticiones separadas y pueden adelantarse: se escriben siempre en orden. */
// ---- Cámaras robotizadas ----
// VISCA (Sony, PTZOptics, AVer, Lumens, Marshall, BirdDog…) por red, y el protocolo propio de Panasonic, que es por web.

/** Formas de hablar con una cámara, en el orden en que se prueban. */
export const PTZ_PROTOCOLS = ["visca-sony", "visca-udp", "visca-tcp", "panasonic"];
export const PTZ_PORTS = { "visca-sony": 52381, "visca-udp": 1259, "visca-tcp": 5678, panasonic: 80 };
export const PTZ_SLOTS = 16;

/** Solo cámaras de la red de casa o del recinto, y por su número: el puente no habla con nada de internet. */
export function isLanAddress(host) {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(typeof host === "string" ? host : "")?.slice(1).map(Number);
  // Con ceros delante hay programas que lo leen en otra base y acabarían en otra dirección.
  if (!parts || parts.some((part) => part > 255) || parts.join(".") !== host) return false;
  const [a, b] = parts;
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/** Lo que pide la app: buscar la cámara, moverla, acercarla, o guardar y recuperar una posición. */
export function parsePtzBody(body) {
  const bad = { ok: false, error: "ptz:invalid" };
  const { host, protocol, port } = body ?? {};
  if (!isLanAddress(host)) return { ok: false, error: "ptz:address" };
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) return bad;
  if (body.do === "find") return { ok: true, host, port, command: { do: "find" } };
  if (!PTZ_PROTOCOLS.includes(protocol)) return bad;
  const speed = (value) => typeof value === "number" && value >= -1 && value <= 1;
  const target = { ok: true, host, port, protocol };
  switch (body.do) {
    case "move": return speed(body.pan) && speed(body.tilt) && speed(body.zoom) ? { ...target, command: { do: "move", pan: body.pan, tilt: body.tilt, zoom: body.zoom } } : bad;
    case "save":
    case "go": return Number.isInteger(body.slot) && body.slot >= 0 && body.slot < PTZ_SLOTS ? { ...target, command: { do: body.do, slot: body.slot } } : bad;
    default: return bad;
  }
}

const viscaSpeed = (value, max) => Math.max(1, Math.round(Math.abs(value) * max));
/** Órdenes VISCA, una por movimiento. `pan` a la derecha y `tilt` hacia arriba son positivos. */
export function viscaCommands(command) {
  const message = (...bytes) => Uint8Array.from([0x81, 0x01, ...bytes, 0xff]);
  if (command.do === "save") return [message(0x04, 0x3f, 0x01, command.slot)];
  if (command.do === "go") return [message(0x04, 0x3f, 0x02, command.slot)];
  const { pan, tilt, zoom } = command;
  return [
    message(0x06, 0x01, viscaSpeed(pan, 0x18), viscaSpeed(tilt, 0x14), pan < 0 ? 1 : pan > 0 ? 2 : 3, tilt > 0 ? 1 : tilt < 0 ? 2 : 3),
    message(0x04, 0x07, zoom === 0 ? 0 : (zoom > 0 ? 0x20 : 0x30) + Math.round(Math.abs(zoom) * 7)),
  ];
}
/** Pregunta que contesta cualquier cámara VISCA: ¿estás encendida? */
export const VISCA_HELLO = Uint8Array.from([0x81, 0x09, 0x04, 0x00, 0xff]);
export const isViscaReply = (data) => data.length >= 3 && data[0] >= 0x90 && data[0] <= 0xf0 && data[data.length - 1] === 0xff;

/** Sobre de Sony: tipo, tamaño y número de orden delante de cada mensaje. */
export function viscaEnvelope(payload, sequence, type = 0x0100) {
  const out = new Uint8Array(8 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint16(0, type);
  view.setUint16(2, payload.length);
  view.setUint32(4, sequence >>> 0);
  out.set(payload, 8);
  return out;
}

/** Las mismas órdenes para Panasonic: van en la dirección de una página. 50 es quieta; 01 y 99, lo más rápido a cada lado. */
export function panasonicPaths(command) {
  const two = (value) => String(value).padStart(2, "0");
  const speed = (value) => two(Math.min(99, Math.max(1, 50 + Math.round(value * 49))));
  const path = (text) => `/cgi-bin/aw_ptz?cmd=%23${text}&res=1`;
  if (command.do === "find") return [path("O")];
  if (command.do === "save") return [path(`M${two(command.slot)}`)];
  if (command.do === "go") return [path(`R${two(command.slot)}`)];
  return [path(`PTS${speed(command.pan)}${speed(command.tilt)}`), path(`Z${speed(command.zoom)}`)];
}

export class ChunkQueue {
  constructor(limitBytes = 64 * 1024 * 1024) {
    this.next = 0;
    this.pending = new Map();
    this.bytes = 0;
    this.limitBytes = limitBytes;
  }

  /** Devuelve los trozos que ya se pueden escribir, en orden. Lanza si el atasco supera el límite. */
  push(seq, chunk) {
    if (!Number.isInteger(seq) || seq < this.next || this.pending.has(seq)) return [];
    this.pending.set(seq, chunk);
    this.bytes += chunk.length;
    if (this.bytes > this.limitBytes) throw new Error("queue:full");
    const ready = [];
    while (this.pending.has(this.next)) {
      const item = this.pending.get(this.next);
      this.pending.delete(this.next);
      this.bytes -= item.length;
      ready.push(item);
      this.next += 1;
    }
    return ready;
  }
}
