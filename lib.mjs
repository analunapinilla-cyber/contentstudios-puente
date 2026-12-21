// Lógica pura del puente de emisión: sin red ni procesos, para poder probarla con `node --test`.

export const VERSION = "1.2.0";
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

/**
 * Sala gratis: el puente trocea el programa (HLS, 2 s) en dos calidades y sube cada trozo a R2 con URLs firmadas por la app.
 * «a» es la calidad de la emisión; «b», 480p ligera para móviles y redes flojas. El reproductor elige solo.
 */
export const HLS_PLAYLIST = "puente.m3u8";
export const HLS_VARIANTS = { a: "alta.m3u8", b: "baja.m3u8" };
export const HLS_LOW = { width: 854, height: 480, fps: 30, videoKbps: 1000, audioKbps: 96 };
export const MAX_HLS_URLS = 600;
// Tienen que coincidir con las que firma la app (lib/live-switch/bridge-hls.ts): si no, R2 rechaza la subida.
export const HLS_PLAYLIST_HEADERS = { "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-cache, max-age=1" };
export const HLS_SEGMENT_HEADERS = { "Content-Type": "video/mp2t", "Cache-Control": "public, max-age=86400, immutable" };

/** Calidades que ofrece la app. Bitrate de vídeo en kbps, según las recomendaciones de YouTube. */
export const PRESETS = {
  "720p30": { width: 1280, height: 720, fps: 30, videoKbps: 4500 },
  "1080p30": { width: 1920, height: 1080, fps: 30, videoKbps: 6000 },
  "1080p60": { width: 1920, height: 1080, fps: 60, videoKbps: 9000 },
};

export function parseOrigins(env) {
  const extra = (env ?? "").split(",").map((item) => item.trim().replace(/\/+$/, "")).filter(Boolean);
  return [...new Set([...DEFAULT_ORIGINS, ...extra])];
}

/** Las previews de Vercel (contentstudios-*.vercel.app) también cuentan como la app. */
export function isAllowedOrigin(origin, allowed) {
  if (!origin) return false;
  if (allowed.includes(origin)) return true;
  return /^https:\/\/contentstudios-[a-z0-9-]+\.vercel\.app$/.test(origin);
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

/** URLs de subida a R2: [{ seq, a, b }], una por trozo y calidad. */
export function parseHlsSegments(value) {
  if (!Array.isArray(value) || value.length > MAX_HLS_URLS) return null;
  const segments = [];
  for (const item of value) {
    const a = httpsUrl(item?.a);
    const b = httpsUrl(item?.b);
    if (!Number.isInteger(item?.seq) || item.seq < 0 || !a || !b) return null;
    segments.push({ seq: item.seq, a, b });
  }
  return segments;
}

export function parseHls(value) {
  if (value === undefined || value === null) return { ok: true, hls: null };
  const masterUrl = httpsUrl(value.masterUrl);
  const playlists = { a: httpsUrl(value.playlists?.a), b: httpsUrl(value.playlists?.b) };
  const segments = parseHlsSegments(value.segments);
  if (!masterUrl || !playlists.a || !playlists.b || !segments || segments.length === 0) return { ok: false };
  return { ok: true, hls: { masterUrl, playlists, segments } };
}

/** Lista principal: las dos calidades con su ancho de banda; el reproductor empieza por la primera y cambia sola. */
export function masterPlaylist(preset) {
  const p = PRESETS[preset] ?? PRESETS["1080p30"];
  const high = Math.round((p.videoKbps + 160) * 1000 * 1.1);
  const low = Math.round((HLS_LOW.videoKbps + HLS_LOW.audioKbps) * 1000 * 1.1);
  return [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    "#EXT-X-INDEPENDENT-SEGMENTS",
    `#EXT-X-STREAM-INF:BANDWIDTH=${high},RESOLUTION=${p.width}x${p.height},FRAME-RATE=${p.fps.toFixed(3)}`,
    HLS_VARIANTS.a,
    `#EXT-X-STREAM-INF:BANDWIDTH=${low},RESOLUTION=${HLS_LOW.width}x${HLS_LOW.height},FRAME-RATE=${HLS_LOW.fps.toFixed(3)}`,
    HLS_VARIANTS.b,
    "",
  ].join("\n");
}

export function parseStartBody(body) {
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
 * Una salida por destino con el muxer «tee»: si una plataforma rechaza la clave, las demás siguen.
 * Con sala, una salida más en trozos HLS de 2 s en la carpeta de trabajo (rutas relativas: FFmpeg se lanza en ella).
 */
export function teeTarget(urls, hls = false) {
  const outputs = urls.map((url) => `[f=flv:onfail=ignore:flvflags=no_duration_filesize]${url}`);
  if (hls) {
    outputs.push(`[f=hls:onfail=ignore:hls_time=2:hls_list_size=8:start_number=0:hls_flags=delete_segments+independent_segments+temp_file:hls_segment_filename=a-%05d.ts]${HLS_VARIANTS.a}`);
  }
  return outputs.join("|");
}

/** La calidad ligera va en una salida aparte (otra codificación, 480p): las plataformas no la reciben. */
function lowRenditionArgs() {
  return [
    "-map", "[lo]",
    "-map", "0:a:0?",
    ...encoderArgs("libx264", { fps: HLS_LOW.fps, videoKbps: HLS_LOW.videoKbps }),
    "-c:a", "aac", "-b:a", `${HLS_LOW.audioKbps}k`, "-ar", "48000", "-ac", "2",
    "-f", "hls",
    "-hls_time", "2",
    "-hls_list_size", "8",
    "-start_number", "0",
    "-hls_flags", "delete_segments+independent_segments+temp_file",
    "-hls_segment_filename", "b-%05d.ts",
    HLS_VARIANTS.b,
  ];
}

/** Nombres de los trozos que cita una lista HLS, en orden. */
export function playlistSegments(text) {
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
}

export function segmentSeq(name) {
  const match = /^([ab])-(\d{5,})\.ts$/.exec(name);
  return match ? Number.parseInt(match[2], 10) : null;
}

/** Argumentos de FFmpeg: lee el programa por la entrada estándar y lo manda a todos los destinos. */
export function buildFfmpegArgs({ urls, preset, encoder, hls = false }) {
  const p = PRESETS[preset] ?? PRESETS["1080p30"];
  const base = [
    "-hide_banner",
    "-loglevel", "warning",
    "-nostats",
    "-progress", "pipe:1",
    "-stats_period", "1",
    "-fflags", "+genpts+discardcorrupt",
    "-thread_queue_size", "1024",
    "-i", "pipe:0",
  ];
  const main = `scale=${p.width}:${p.height}:force_original_aspect_ratio=decrease,pad=${p.width}:${p.height}:(ow-iw)/2:(oh-ih)/2,fps=${p.fps},format=yuv420p`;
  const audio = ["-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2"];
  if (!hls) {
    return [...base, "-map", "0:v:0", "-map", "0:a:0?", "-vf", main, ...encoderArgs(encoder, p), ...audio, "-f", "tee", teeTarget(urls)];
  }
  // Con sala: la imagen se reparte en dos, la calidad de emisión (plataformas + sala «a») y 480p (sala «b»).
  const filter = `[0:v]${main},split=2[hi][lo0];[lo0]scale=${HLS_LOW.width}:${HLS_LOW.height},fps=${HLS_LOW.fps},format=yuv420p[lo]`;
  return [
    ...base,
    "-filter_complex", filter,
    "-map", "[hi]", "-map", "0:a:0?", ...encoderArgs(encoder, p), ...audio, "-f", "tee", teeTarget(urls, true),
    ...lowRenditionArgs(),
  ];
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
