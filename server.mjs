#!/usr/bin/env node
// Puente de emisión de ContentStudios: recibe el programa de Realización desde el navegador
// y lo manda con FFmpeg a YouTube, Twitch, LinkedIn o cualquier RTMP. Sin dependencias, sin coste.
//
//   Modo local (por defecto): escucha solo en este ordenador (127.0.0.1), como hace vMix.
//   Modo servidor: BRIDGE_HOST=0.0.0.0 y BRIDGE_TOKEN obligatorio (ver README.md).

import { execFile, spawn, spawnSync } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { hostname, networkInterfaces, tmpdir } from "node:os";
import { createSocket } from "node:dgram";
import { createServer } from "node:http";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ChunkQueue,
  DEFAULT_PORT,
  HLS_PLAYLIST,
  HLS_PLAYLIST_HEADERS,
  HLS_SEGMENT_HEADERS,
  INPUT_PORTS,
  MAX_INPUTS,
  NDI_NAME,
  PTZ_PORTS,
  PTZ_PROTOCOLS,
  VERSION,
  VISCA_HELLO,
  buildCardInputArgs,
  buildCardOutputArgs,
  buildFfmpegArgs,
  buildInputArgs,
  cardError,
  failedDestinations,
  isAllowedOrigin,
  isLoopbackHost,
  isViscaReply,
  lanAddresses,
  ndiFormat,
  panasonicPaths,
  parseCardProgress,
  parseDirectShow,
  parseHlsSegments,
  parseInputBody,
  parseNdiSources,
  parseOrigins,
  parseProgress,
  parsePtzBody,
  parseSdiCards,
  parseTally,
  playlistSegments,
  parseStartBody,
  redactUrl,
  sdiNumber,
  segmentSeq,
  viscaCommands,
  viscaEnvelope,
} from "./lib.mjs";

const HOST = process.env.BRIDGE_HOST || "127.0.0.1";
const PORT = Number.parseInt(process.env.BRIDGE_PORT || "", 10) || DEFAULT_PORT;
const TOKEN = process.env.BRIDGE_TOKEN || "";
const ORIGINS = parseOrigins(process.env.BRIDGE_ORIGINS);
const MAX_SESSIONS = Number.parseInt(process.env.BRIDGE_MAX_SESSIONS || "", 10) || (isLoopbackHost(HOST) ? 1 : 3);
const IDLE_MS = 20_000;
const MAX_CHUNK = 16 * 1024 * 1024;
const here = dirname(fileURLToPath(import.meta.url));

if (!isLoopbackHost(HOST) && TOKEN.length < 16) {
  console.error("En modo servidor hace falta BRIDGE_TOKEN (16 caracteres o más). Genera uno con: openssl rand -hex 24");
  process.exit(1);
}

/** Un programa que acompaña al puente: en el instalador va a su lado; con `node server.mjs`, en bin/. */
function findBeside(name) {
  const folders = [dirname(process.execPath), join(dirname(process.execPath), "bin"), join(here, "bin")];
  for (const folder of folders) {
    for (const file of [`${name}.exe`, name]) {
      const local = join(folder, file);
      if (existsSync(local) && !local.startsWith("/$bunfs")) return local;
    }
  }
  return null;
}
/** FFmpeg: el que indique FFMPEG_PATH, uno junto al puente o el del sistema. */
const FFMPEG = process.env.FFMPEG_PATH || findBeside("ffmpeg") || "ffmpeg";
/** El programa que habla con las tarjetas SDI (bridge/sdi). Sin él, todo lo demás funciona igual. */
const SDI = process.env.SDI_PATH || findBeside("sdi");

/** Prueba de verdad cada codificador por hardware (que FFmpeg lo tenga no basta: hace falta la tarjeta). */
function detectEncoder() {
  if (process.env.BRIDGE_ENCODER) return process.env.BRIDGE_ENCODER;
  const list = spawnSync(FFMPEG, ["-hide_banner", "-encoders"], { encoding: "utf8" });
  if (list.error || list.status !== 0) return null;
  const candidates = process.platform === "darwin"
    ? ["h264_videotoolbox"]
    : ["h264_nvenc", "h264_qsv", "h264_amf"];
  for (const encoder of candidates) {
    if (!list.stdout.includes(encoder)) continue;
    const test = spawnSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=s=640x360:d=0.2", "-c:v", encoder, "-f", "null", "-"], { timeout: 10_000 });
    if (test.status === 0) return encoder;
  }
  return "libx264";
}

const encoder = detectEncoder();
/** ¿Este FFmpeg sabe recibir SRT? (No todos lo llevan.) */
const hasSrt = encoder !== null && /^\s*srt\s*$/m.test(spawnSync(FFMPEG, ["-hide_banner", "-protocols"], { encoding: "utf8" }).stdout ?? "");
/** ¿Y volver a conectar solo con un destino que se corta? (El muxer «fifo»; lo llevan casi todos.) */
const hasFifo = encoder !== null && /^\s*E\s+fifo\s/m.test(spawnSync(FFMPEG, ["-hide_banner", "-muxers"], { encoding: "utf8" }).stdout ?? "");
const inputs = new Set();
const sessions = new Map();

function corsHeaders(req) {
  const origin = req.headers.origin;
  const headers = {
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Stream-Token",
    // Chrome pide permiso para que una web pública hable con este ordenador (Private/Local Network Access).
    "Access-Control-Allow-Private-Network": "true",
    "Access-Control-Max-Age": "600",
  };
  if (isAllowedOrigin(origin, ORIGINS)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function send(req, res, status, body) {
  const headers = corsHeaders(req);
  if (body === undefined) {
    res.writeHead(status, headers);
    res.end();
    return;
  }
  res.writeHead(status, { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function sameSecret(given, expected) {
  const a = Buffer.from(given || "");
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on("data", (part) => {
      size += part.length;
      if (size > limit) {
        reject(new Error("body:too-large"));
        req.destroy();
        return;
      }
      parts.push(part);
    });
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", reject);
  });
}

function publicSession(session) {
  return {
    id: session.id,
    state: session.state,
    preset: session.preset,
    card: session.card,
    encoder: session.encoder,
    startedAt: session.liveAt,
    error: session.error,
    // Lo que llega del navegador (si baja mucho, el ordenador o la pestaña no dan abasto).
    stats: session.progress ? { ...session.progress, inputKbps: session.liveAt ? Math.round((session.bytesIn * 8) / Math.max(1, Date.now() - session.liveAt)) : 0 } : null,
    outputs: session.urls.map((url, index) => ({
      server: redactUrl(url),
      status: isDown(session, index) && session.state !== "ended" ? "failed" : session.state === "live" ? "live" : session.state === "starting" ? "starting" : "ended",
    })),
    // Sala gratis: hasta qué trozo hay URLs de subida (la app pide más antes de que se acaben).
    hls: session.hls ? {
      uploaded: session.hls.uploaded,
      nextSeq: session.hls.nextSeq,
      urlsUntil: session.hls.urlsUntil,
      error: session.hls.error,
    } : null,
  };
}

/** PUT a una URL firmada de R2, con reintentos cortos (un trozo dura 2 s: no se puede esperar mucho). */
async function upload(url, body, headers) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(url, { method: "PUT", headers, body, signal: AbortSignal.timeout(15_000) });
      if (response.ok) return true;
      if (response.status === 403) return false; // firma caducada o cabeceras distintas: reintentar no sirve
    } catch { /* red: se reintenta */ }
    await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
  }
  return false;
}

/** Sube a R2 los trozos nuevos (en orden) y después la lista, que es lo que leen los espectadores. */
async function pumpHls(session, final = false) {
  const hls = session.hls;
  if (!hls || hls.busy || hls.closed) return;
  hls.busy = true;
  try {
    const read = await readFile(join(hls.dir, HLS_PLAYLIST), "utf8").catch(() => null);
    // Un corte no es el final: sin esa marca, quien mira espera a que siga.
    const text = read && hls.keep ? read.replace(/#EXT-X-ENDLIST\s*/, "") : read;
    if (!text || (text === hls.lastPlaylist && !final)) return;
    for (const name of playlistSegments(text)) {
      const seq = segmentSeq(name);
      if (seq === null || seq < hls.nextSeq) continue;
      const url = hls.urls.get(seq);
      if (!url) {
        hls.error = "hls:no-urls";
        return;
      }
      const body = await readFile(join(hls.dir, name)).catch(() => null);
      if (!body) continue;
      if (!(await upload(url, body, HLS_SEGMENT_HEADERS))) {
        hls.error = "hls:upload";
        return;
      }
      hls.urls.delete(seq);
      hls.nextSeq = seq + 1;
      hls.uploaded += 1;
      hls.error = null;
    }
    if (await upload(hls.playlistUrl, text, HLS_PLAYLIST_HEADERS)) hls.lastPlaylist = text;
    else hls.error = "hls:upload";
  } finally {
    hls.busy = false;
  }
}

function addHlsUrls(session, segments) {
  for (const { seq, url } of segments) {
    if (seq < session.hls.nextSeq) continue;
    session.hls.urls.set(seq, url);
    session.hls.urlsUntil = Math.max(session.hls.urlsUntil, seq + 1);
  }
}

function finish(session, state, error = null) {
  if (session.state === "ended" || session.state === "failed") return;
  session.state = state;
  session.error = error;
  clearInterval(session.watchdog);
  try { session.ff.stdin.end(); } catch { /* ya cerrado */ }
  // FFmpeg vacía lo que le queda y sale; si no, se le cierra.
  setTimeout(() => { if (session.ff.exitCode === null) session.ff.kill("SIGKILL"); }, 5_000).unref();
  // Se recuerda un rato para que la app vea cómo terminó.
  setTimeout(() => sessions.delete(session.id), 60_000).unref();
  console.log(`[${session.id}] ${state}${error ? ` (${error})` : ""}`);
}

/** Al acabar: la última lista (con #EXT-X-ENDLIST, para que los espectadores vean que terminó) y limpieza local. */
async function closeHls(session) {
  const hls = session.hls;
  clearInterval(hls.timer);
  while (hls.busy) await new Promise((resolve) => setTimeout(resolve, 100));
  await pumpHls(session, true);
  hls.closed = true;
  // Nadie ha vuelto en un buen rato: ahora sí, se dice que ha terminado.
  if (hls.keep && hls.lastPlaylist) setTimeout(() => {
    if ([...sessions.values()].some((other) => other !== session && other.hls && (other.state === "starting" || other.state === "live"))) return;
    void upload(hls.playlistUrl, `${hls.lastPlaylist.trimEnd()}\n#EXT-X-ENDLIST\n`, HLS_PLAYLIST_HEADERS);
  }, 180_000).unref();
  await rm(hls.dir, { recursive: true, force: true }).catch(() => undefined);
}

/** Salida de un programa que termina solo (las listas de tarjetas). */
function output(file, args) {
  return new Promise((resolve) => execFile(file, args, { timeout: 8_000, windowsHide: true }, (_error, stdout, stderr) => resolve({ stdout, stderr })));
}

/** Las señales NDI de la red. Con `wait` a 0 solo dice si está instalado. */
async function findNdi(wait) {
  if (!SDI) return { runtime: false, sources: [] };
  return parseNdiSources((await output(SDI, ["ndi-list", String(wait)])).stdout, hostname().split(".")[0]);
}

/** Las señales NDI que están entrando y la luz que tiene puesta cada una. */
const ndiInputs = new Map();
let tally = { program: [], preview: [] };
const lightOf = (name) => (tally.program.includes(name) ? "program" : tally.preview.includes(name) ? "preview" : "off");
function setTally(next) {
  tally = next;
  for (const [ff, name] of ndiInputs) ff.stdin.write(`${lightOf(name)}\n`);
}

/** Las tarjetas de vídeo de este ordenador, con señal de entrada o de salida. */
async function findCards() {
  const [sdi, others] = await Promise.all([
    SDI ? output(SDI, ["list"]).then(({ stdout }) => parseSdiCards(stdout)) : { driver: false, cards: [] },
    process.platform === "win32" ? output(FFMPEG, ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"]).then(({ stderr }) => parseDirectShow(stderr)) : [],
  ]);
  return { driver: sdi.driver, cards: sdi.cards, devices: others };
}

/** Un destino se da por caído mientras siga fallando: al volver a conectar deja de quejarse. */
const FAILED_MS = 12_000;
const isDown = (session, index) => Date.now() - (session.failed.get(index) ?? 0) < FAILED_MS;
/** Recién empezada, que fallen todos es que las claves no valen. Más tarde es un corte: se reintenta sin parar. */
const SETTLED_MS = 20_000;

/** Con `card`, el programa sale por una tarjeta en vez de por internet: `sdi` recibe la imagen de FFmpeg y la saca al compás de la tarjeta. */
function startSession({ urls, preset, hls, card, format }) {
  const id = randomBytes(6).toString("hex");
  // Con sala, FFmpeg trabaja en una carpeta temporal propia (los trozos HLS se escriben ahí).
  const dir = hls ? mkdtempSync(join(tmpdir(), "cs-puente-")) : undefined;
  const [program, args] = card === "ndi"
    ? [SDI, ["ndi-play", NDI_NAME, String(format.width), String(format.height), ...format.rate.map(String), "--", FFMPEG, ...buildCardOutputArgs(format)]]
    : card
    ? [SDI, ["play", String(sdiNumber(card)), format.id, "--", FFMPEG, ...buildCardOutputArgs(format)]]
    : [FFMPEG, buildFfmpegArgs({ urls, preset, encoder, hls: Boolean(hls), reconnect: hasFifo, from: hls?.segments[0]?.seq ?? 0 })];
  const ff = spawn(program, args, { stdio: ["pipe", "pipe", "pipe"], cwd: dir });
  const session = {
    id,
    secret: randomBytes(18).toString("hex"),
    urls,
    preset,
    card: card ?? null,
    encoder,
    ff,
    queue: new ChunkQueue(),
    state: "starting",
    error: null,
    liveAt: null,
    lastChunkAt: Date.now(),
    bytesIn: 0,
    progress: null,
    failed: new Map(),
    log: "",
    progressText: "",
    hls: hls ? { dir, playlistUrl: hls.playlistUrl, urls: new Map(), urlsUntil: 0, nextSeq: hls.segments[0]?.seq ?? 0, keep: false, uploaded: 0, lastPlaylist: "", busy: false, closed: false, error: null } : null,
  };
  if (session.hls) {
    addHlsUrls(session, hls.segments);
    session.hls.timer = setInterval(() => void pumpHls(session), 500);
    session.hls.timer.unref();
  }

  ff.stdout.setEncoding("utf8");
  ff.stdout.on("data", (text) => {
    session.progressText = (session.progressText + text).slice(-4000);
    const line = card ? parseCardProgress(session.progressText) : null;
    const progress = card ? line && { fps: format.rate[0] / format.rate[1], kbps: 0, speed: 1, dropped: line.repeated + line.dropped, outTimeMs: line.frames } : parseProgress(session.progressText);
    if (!progress) return;
    session.progress = progress;
    // FFmpeg avanza aunque la plataforma aún no haya dicho si acepta la clave: se espera un poco antes de darlo por bueno.
    if (progress.outTimeMs > 0) session.movingAt ??= Date.now();
    const refused = urls.length > 0 && !session.hls && urls.every((_, index) => isDown(session, index));
    if (session.state === "starting" && session.movingAt && !refused && (card || Date.now() - session.movingAt > 2_000)) {
      session.state = "live";
      session.liveAt = Date.now();
      console.log(`[${id}] en el aire (${card ? `${card}, ${format.label}` : `${encoder}, ${preset}`})`);
    }
  });
  ff.stderr.setEncoding("utf8");
  ff.stderr.on("data", (text) => {
    session.log = (session.log + text).slice(-20_000);
    for (const index of failedDestinations(text, urls)) {
      if (!isDown(session, index)) console.warn(`[${id}] destino ${index + 1} (${redactUrl(urls[index])}) no responde: se reintenta`);
      session.failed.set(index, Date.now());
    }
    // Si al empezar caen todas las plataformas y no hay sala, no queda nada en el aire. Con sala se sigue.
    const settled = session.liveAt !== null && Date.now() - session.liveAt > SETTLED_MS;
    if (urls.length > 0 && !session.hls && !settled && urls.every((_, index) => isDown(session, index))) finish(session, "failed", "destinations:failed");
  });
  ff.stdin.on("error", () => { /* FFmpeg ya salió: lo trata «exit» */ });
  ff.on("error", () => finish(session, "failed", "ffmpeg:missing"));
  ff.on("exit", (code) => {
    if (session.state === "starting" || session.state === "live") {
      finish(session, code === 0 ? "ended" : "failed", code === 0 ? null : (card && cardError(session.log)) || "ffmpeg:exited");
    }
    if (session.hls) void closeHls(session);
  });
  // Si el navegador deja de mandar (pestaña cerrada, red caída), se corta: no se queda emitiendo una imagen congelada.
  session.watchdog = setInterval(() => {
    if (Date.now() - session.lastChunkAt > IDLE_MS) { if (session.hls) session.hls.keep = true; finish(session, "ended", "input:timeout"); }
  }, 2_000);
  session.watchdog.unref();

  sessions.set(id, session);
  console.log(`[${id}] empieza → ${[...urls.map(redactUrl), ...(hls ? ["sala (R2)"] : []), ...(card ? [card] : [])].join(", ")}`);
  return session;
}

/**
 * Una cámara de red (dron, codificador, cámara IP), una señal NDI o una tarjeta: la respuesta es el propio vídeo, que dura lo que dure la señal. Si la app
 * corta la petición, se cierra FFmpeg; si la señal se va, se acaba la respuesta y la app vuelve a pedirla.
 */
function openInput(req, res, parsed, device) {
  // Lo que no es de la red llega sin comprimir de nuestro programa `sdi`, que abre él mismo FFmpeg.
  const own = parsed.ndi ? ["ndi-capture", parsed.ndi] : parsed.card && !device ? ["capture", String(sdiNumber(parsed.card))] : null;
  const local = Boolean(parsed.card || parsed.ndi);
  const args = local ? buildCardInputArgs({ device, encoder }) : buildInputArgs({ ...parsed, encoder });
  const ff = spawn(own ? SDI : FFMPEG, own ? [...own, "--", FFMPEG, ...args] : args, { stdio: [parsed.ndi ? "pipe" : "ignore", "pipe", "pipe"] });
  if (parsed.ndi) {
    ff.stdin.on("error", () => { /* ya se ha ido: lo trata «close» */ });
    ndiInputs.set(ff, parsed.ndi);
    ff.stdin.write(`${lightOf(parsed.ndi)}\n`);
  }
  inputs.add(ff);
  let log = "";
  const begin = () => { if (!res.headersSent) res.writeHead(200, { ...corsHeaders(req), "Content-Type": "video/mp4", "Cache-Control": "no-store" }); };
  // Esperando a que la cámara mande señal puede pasar un buen rato: la app sabe ya que el puerto está abierto.
  if (parsed.listen) { begin(); res.flushHeaders(); }
  ff.stdout.on("data", (chunk) => {
    begin();
    if (!res.write(chunk)) { ff.stdout.pause(); res.once("drain", () => ff.stdout.resume()); }
  });
  ff.stderr.setEncoding("utf8");
  ff.stderr.on("data", (text) => { log = (log + text).slice(-4000); });
  const end = () => {
    inputs.delete(ff);
    ndiInputs.delete(ff);
    if (res.writableEnded) return;
    if (res.headersSent) { res.end(); return; }
    send(req, res, 502, { error: local ? cardError(log) ?? "input:unreachable" : /401|unauthorized|authorization/i.test(log) ? "input:password" : /in use/i.test(log) ? "input:port" : "input:unreachable" });
  };
  ff.on("error", end);
  // «close» y no «exit»: antes hay que entregar lo último que ha escrito.
  ff.on("close", end);
  res.on("close", () => { if (ff.exitCode === null) ff.kill("SIGKILL"); });
  console.log(parsed.ndi ? `[ndi] entra ${parsed.ndi}` : parsed.card ? `[tarjeta] entra ${device?.name ?? parsed.card}` : `[cámara] ${parsed.listen ? `espera señal en el puerto ${parsed.port}` : `conecta con ${redactUrl(parsed.url)}`}`);
}

/** Conexiones abiertas con cámaras robotizadas, para no abrir una por cada orden. Se cierran solas al minuto. */
const ptzLinks = new Map();
const PTZ_REPLY_MS = 900;
const PTZ_OPEN_MS = 1500;

/** Habla VISCA por UDP o TCP. `ask` espera respuesta; si no la hay, falla. */
function viscaLink(host, protocol, port) {
  const key = `${protocol}|${host}|${port}`;
  const known = ptzLinks.get(key);
  if (known) { known.touch(); return known; }
  const tcp = protocol === "visca-tcp";
  const sony = protocol === "visca-sony";
  const waiting = new Set();
  let sequence = 0;
  let timer = null;
  const heard = (data) => {
    const bytes = sony ? data.subarray(8) : data;
    if (isViscaReply(bytes)) for (const done of [...waiting]) done(true);
  };
  const socket = tcp ? connect({ host, port }) : createSocket("udp4");
  const close = () => {
    clearTimeout(timer);
    clearTimeout(opening);
    // La que se cierra puede ser una vieja, con otra ya abierta en su lugar.
    if (ptzLinks.get(key) === link) ptzLinks.delete(key);
    for (const done of [...waiting]) done(false);
    try { if (tcp) socket.destroy(); else socket.close(); } catch { /* ya cerrada */ }
  };
  if (tcp) { socket.setNoDelay(true); socket.on("data", heard); socket.on("close", close); } else socket.on("message", (data, from) => { if (from.address === host) heard(data); });
  socket.on("error", close);
  // Hasta que no conecta se guarda: en Windows, lo escrito antes se puede perder y la cámara no hacía caso a la primera orden. Si tarda, se
  // deja: órdenes viejas llegando de golpe al encenderse la cámara la moverían sola.
  let early = tcp ? [] : null;
  const opening = tcp ? setTimeout(close, PTZ_OPEN_MS) : null;
  if (tcp) socket.once("connect", () => { clearTimeout(opening); const held = early; early = null; for (const bytes of held) socket.write(bytes); });
  const write = (bytes) => { if (early) early.push(bytes); else if (tcp) socket.write(bytes); else socket.send(bytes, port, host, (error) => { if (error) close(); }); };
  const link = {
    touch() { clearTimeout(timer); timer = setTimeout(close, 60_000); timer.unref(); },
    send(message) { write(sony ? viscaEnvelope(message, (sequence += 1)) : message); },
    ask(message) {
      return new Promise((resolve) => {
        const done = (ok) => { clearTimeout(limit); waiting.delete(done); resolve(ok); };
        const limit = setTimeout(() => done(false), PTZ_REPLY_MS);
        waiting.add(done);
        write(sony ? viscaEnvelope(message, (sequence += 1), message[1] === 0x09 ? 0x0110 : 0x0100) : message);
      });
    },
    close,
  };
  // Las Sony cuentan las órdenes: al empezar de nuevo hay que decírselo o las tira.
  if (sony) write(viscaEnvelope(Uint8Array.of(1), 0, 0x0200));
  ptzLinks.set(key, link);
  link.touch();
  return link;
}

async function askPanasonic(host, port, command) {
  for (const path of panasonicPaths(command)) {
    const response = await fetch(`http://${host}:${port}${path}`, { signal: AbortSignal.timeout(PTZ_REPLY_MS), redirect: "error" }).catch(() => null);
    if (!response) return "ptz:silent";
    if (response.status === 401) return "ptz:password";
    if (!response.ok || !/^\s*(?:p\d|pTS|zS|s\d|q\d|rER|#|m\d|r\d|eR)/i.test((await response.text()).slice(0, 40))) return "ptz:silent";
  }
  return null;
}

/** Cámaras moviéndose. La app repite la orden mientras se mueve: si deja de hacerlo (se ha cerrado, se ha ido la red), se para sola. */
const ptzMoving = new Map();
const PTZ_STILL = { do: "move", pan: 0, tilt: 0, zoom: 0 };
const PTZ_WATCH_MS = 1200;
function watchPtz(target) {
  const key = `${target.protocol}|${target.host}|${target.port}`;
  clearTimeout(ptzMoving.get(key));
  ptzMoving.delete(key);
  const { pan, tilt, zoom } = target.command;
  if (target.command.do !== "move" || (!pan && !tilt && !zoom)) return;
  ptzMoving.set(key, setTimeout(() => { ptzMoving.delete(key); void controlPtz({ ...target, command: PTZ_STILL }); }, PTZ_WATCH_MS));
}

/** Lleva la orden a la cámara. Con «find» prueba las formas de hablar que hay hasta que una contesta. */
async function controlPtz({ host, protocol, port, command }) {
  if (command.do === "find") {
    let refused = null;
    const tries = await Promise.all(PTZ_PROTOCOLS.map(async (name) => {
      const at = port ?? PTZ_PORTS[name];
      if (name === "panasonic") {
        const error = await askPanasonic(host, at, command);
        if (error === "ptz:password") refused = error;
        return error ? null : { protocol: name, port: at };
      }
      const link = viscaLink(host, name, at);
      if (await link.ask(VISCA_HELLO)) return { protocol: name, port: at };
      link.close();
      return null;
    }));
    const found = tries.find((item) => item !== null);
    return found ? { ok: true, ...found } : { ok: false, error: refused ?? "ptz:silent" };
  }
  const at = port ?? PTZ_PORTS[protocol];
  watchPtz({ host, protocol, port: at, command });
  if (protocol === "panasonic") {
    const error = await askPanasonic(host, at, command);
    return error ? { ok: false, error } : { ok: true };
  }
  const link = viscaLink(host, protocol, at);
  const messages = viscaCommands(command);
  // Al moverla no se espera a que conteste: iría a tirones. Las posiciones sí, para poder decir si ha llegado.
  if (command.do === "move") { for (const message of messages) link.send(message); return { ok: true }; }
  return await link.ask(messages[0]) ? { ok: true } : { ok: false, error: "ptz:silent" };
}

function activeCount() {
  return [...sessions.values()].filter((session) => !session.card && (session.state === "starting" || session.state === "live")).length;
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://bridge");
    const origin = req.headers.origin;

    if (req.method === "OPTIONS") return send(req, res, isAllowedOrigin(origin, ORIGINS) ? 204 : 403);

    if (req.method === "GET" && url.pathname === "/health") {
      return send(req, res, 200, {
        app: "contentstudios-bridge",
        version: VERSION,
        ffmpeg: encoder !== null,
        encoder,
        mode: isLoopbackHost(HOST) ? "local" : "server",
        needsToken: TOKEN.length > 0,
        busy: activeCount() >= MAX_SESSIONS,
        // Cámaras de red: solo en el ordenador del realizador, nunca en un servidor abierto a internet.
        inputs: isLoopbackHost(HOST) && encoder !== null,
        cards: isLoopbackHost(HOST) && encoder !== null && SDI !== null,
        ptz: isLoopbackHost(HOST),
        ndi: isLoopbackHost(HOST) && encoder !== null && SDI !== null,
      });
    }

    // Todo lo demás solo desde la app (el navegador manda Origin y una web no lo puede falsear).
    if (!isAllowedOrigin(origin, ORIGINS)) return send(req, res, 403, { error: "origin:not-allowed" });
    if (TOKEN && !sameSecret((req.headers.authorization || "").replace(/^Bearer\s+/i, ""), TOKEN)) {
      return send(req, res, 401, { error: "token:invalid" });
    }

    // Las cámaras de red y las tarjetas dan acceso a este ordenador y a su red: solo en local y solo la app de verdad (las webs de prueba no).
    const trusted = isLoopbackHost(HOST) && ORIGINS.includes(origin);

    if (url.pathname === "/cards" && req.method === "GET") {
      if (!trusted) return send(req, res, 403, { error: "origin:not-allowed" });
      const [{ driver, cards, devices }, { runtime }] = await Promise.all([findCards(), findNdi(0)]);
      return send(req, res, 200, { driver, ndi: runtime, cards: [...cards, ...devices.map(({ id, name }) => ({ id, name, input: true, formats: [] }))] });
    }

    if (url.pathname === "/ndi") {
      if (!trusted) return send(req, res, 403, { error: "origin:not-allowed" });
      if (req.method === "GET") return send(req, res, 200, await findNdi(1500));
      if (req.method !== "PUT") return send(req, res, 405, { error: "method" });
      setTally(parseTally(JSON.parse((await readBody(req, 16 * 1024)).toString("utf8") || "{}")));
      return send(req, res, 204);
    }

    if (url.pathname === "/ptz" && req.method === "POST") {
      if (!trusted) return send(req, res, 403, { error: "origin:not-allowed" });
      const parsed = parsePtzBody(JSON.parse((await readBody(req, 4 * 1024)).toString("utf8") || "{}"));
      if (!parsed.ok) return send(req, res, 400, { error: parsed.error });
      const { ok, ...rest } = await controlPtz(parsed);
      return send(req, res, ok ? 200 : 502, rest);
    }

    if (url.pathname === "/inputs") {
      if (!trusted) return send(req, res, 403, { error: "origin:not-allowed" });
      if (encoder === null) return send(req, res, 503, { error: "ffmpeg:missing" });
      if (req.method === "GET") return send(req, res, 200, { addresses: lanAddresses(networkInterfaces()), ports: INPUT_PORTS, srt: hasSrt, active: inputs.size });
      if (req.method !== "POST") return send(req, res, 405, { error: "method" });
      if (inputs.size >= MAX_INPUTS) return send(req, res, 409, { error: "input:too-many" });
      const parsed = parseInputBody(JSON.parse((await readBody(req, 16 * 1024)).toString("utf8") || "{}"));
      if (!parsed.ok) return send(req, res, 400, { error: parsed.error });
      if (parsed.ndi) return SDI ? openInput(req, res, parsed) : send(req, res, 400, { error: "ndi:missing" });
      if (parsed.card) {
        if (parsed.card.startsWith("sdi-") && !SDI) return send(req, res, 400, { error: "card:missing" });
        const device = parsed.card.startsWith("dshow-") ? (await findCards()).devices.find(({ id }) => id === parsed.card) : null;
        if (device === undefined) return send(req, res, 400, { error: "card:missing" });
        return openInput(req, res, parsed, device);
      }
      if (parsed.url.startsWith("srt:") && !hasSrt) return send(req, res, 400, { error: "input:no-srt" });
      return openInput(req, res, parsed);
    }

    if (req.method === "POST" && url.pathname === "/streams") {
      if (encoder === null) return send(req, res, 503, { error: "ffmpeg:missing" });
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString("utf8") || "{}");
      const parsed = parseStartBody(body);
      if (!parsed.ok) return send(req, res, 400, { error: parsed.error, index: parsed.index ?? null });
      if (parsed.card) {
        if (!trusted) return send(req, res, 403, { error: "origin:not-allowed" });
        const format = parsed.card === "ndi" ? SDI && ndiFormat(parsed.format) : (await findCards()).cards.find(({ id }) => id === parsed.card)?.formats.find(({ id }) => id === parsed.format);
        if (!format) return send(req, res, 400, { error: "card:missing" });
        if ([...sessions.values()].some((session) => session.card === parsed.card && (session.state === "starting" || session.state === "live"))) return send(req, res, 409, { error: "card:busy" });
        const session = startSession({ ...parsed, format });
        return send(req, res, 201, { ...publicSession(session), secret: session.secret });
      }
      if (activeCount() >= MAX_SESSIONS) return send(req, res, 409, { error: "bridge:busy" });
      const session = startSession(parsed);
      return send(req, res, 201, { ...publicSession(session), secret: session.secret });
    }

    const match = url.pathname.match(/^\/streams\/([a-f0-9]{12})(?:\/chunks\/(\d{1,9})|\/(hls-urls))?$/);
    const session = match ? sessions.get(match[1]) : null;
    if (!match) return send(req, res, 404, { error: "not-found" });
    if (!session || !sameSecret(req.headers["x-stream-token"], session.secret)) return send(req, res, 404, { error: "stream:not-found" });

    if (req.method === "PUT" && match[2] !== undefined) {
      const chunk = await readBody(req, MAX_CHUNK);
      if (session.state !== "starting" && session.state !== "live") return send(req, res, 410, publicSession(session));
      session.lastChunkAt = Date.now();
      if (session.liveAt) session.bytesIn += chunk.length;
      try {
        for (const ready of session.queue.push(Number.parseInt(match[2], 10), chunk)) session.ff.stdin.write(ready);
      } catch {
        finish(session, "failed", "queue:full");
        return send(req, res, 507, publicSession(session));
      }
      // Si FFmpeg no da abasto (CPU), se avisa en vez de acumular memoria sin fin.
      if (session.ff.stdin.writableLength > 96 * 1024 * 1024) finish(session, "failed", "encoder:slow");
      return send(req, res, 204);
    }
    if (req.method === "PUT" && match[3]) {
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString("utf8") || "{}");
      const segments = parseHlsSegments(body?.segments);
      if (!session.hls || !segments) return send(req, res, 400, { error: "hls:invalid" });
      addHlsUrls(session, segments);
      return send(req, res, 200, publicSession(session));
    }
    if (req.method === "GET" && match[2] === undefined && !match[3]) return send(req, res, 200, publicSession(session));
    if (req.method === "DELETE" && match[2] === undefined && !match[3]) {
      // `?keep=1`: es un corte y la app va a volver a conectar.
      if (session.hls && url.searchParams.get("keep")) session.hls.keep = true;
      finish(session, "ended");
      return send(req, res, 200, publicSession(session));
    }
    return send(req, res, 405, { error: "method" });
  } catch (error) {
    console.error("[bridge]", error instanceof Error ? error.message : error);
    if (!res.headersSent) send(req, res, 500, { error: "server" });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`ContentStudios · puente de emisión ${VERSION}`);
  console.log(`Escuchando en http://${HOST.includes(":") ? `[${HOST}]` : HOST}:${PORT} · codificador: ${encoder ?? "FFmpeg no encontrado"}`);
  if (encoder === null) console.log("Instala FFmpeg (https://ffmpeg.org/download.html) o ponlo en bridge/bin/ y vuelve a abrir el puente.");
  else console.log("Listo. Deja esta ventana abierta y pulsa «emitir» en Realización.");
});

// Un fallo suelto (una cámara que cuelga mal, un puerto raro) nunca puede tumbar lo que se está emitiendo.
process.on("uncaughtException", (error) => { console.error("[puente] fallo aislado:", error?.stack ?? error); if (error?.code === "EADDRINUSE") process.exit(1); });
process.on("unhandledRejection", (error) => console.error("[puente] fallo aislado:", error?.stack ?? error));

function shutdown() {
  for (const session of sessions.values()) finish(session, "ended");
  for (const ff of inputs) ff.kill("SIGKILL");
  setTimeout(() => process.exit(0), 1_500).unref();
  server.close();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
