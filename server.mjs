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
import { networkInterfaces, tmpdir } from "node:os";
import { createServer } from "node:http";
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
  VERSION,
  buildCardInputArgs,
  buildCardOutputArgs,
  buildFfmpegArgs,
  buildInputArgs,
  cardError,
  failedDestinations,
  isAllowedOrigin,
  isLoopbackHost,
  lanAddresses,
  parseCardProgress,
  parseDirectShow,
  parseHlsSegments,
  parseInputBody,
  parseOrigins,
  parseProgress,
  parseSdiCards,
  playlistSegments,
  parseStartBody,
  redactUrl,
  sdiNumber,
  segmentSeq,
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
      status: session.failed.has(index) ? "failed" : session.state === "live" ? "live" : session.state === "starting" ? "starting" : "ended",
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
    const text = await readFile(join(hls.dir, HLS_PLAYLIST), "utf8").catch(() => null);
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
  await rm(hls.dir, { recursive: true, force: true }).catch(() => undefined);
}

/** Salida de un programa que termina solo (las listas de tarjetas). */
function output(file, args) {
  return new Promise((resolve) => execFile(file, args, { timeout: 8_000, windowsHide: true }, (_error, stdout, stderr) => resolve({ stdout, stderr })));
}

/** Las tarjetas de vídeo de este ordenador, con señal de entrada o de salida. */
async function findCards() {
  const [sdi, others] = await Promise.all([
    SDI ? output(SDI, ["list"]).then(({ stdout }) => parseSdiCards(stdout)) : { driver: false, cards: [] },
    process.platform === "win32" ? output(FFMPEG, ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"]).then(({ stderr }) => parseDirectShow(stderr)) : [],
  ]);
  return { driver: sdi.driver, cards: sdi.cards, devices: others };
}

/** Con `card`, el programa sale por una tarjeta en vez de por internet: `sdi` recibe la imagen de FFmpeg y la saca al compás de la tarjeta. */
function startSession({ urls, preset, hls, card, format }) {
  const id = randomBytes(6).toString("hex");
  // Con sala, FFmpeg trabaja en una carpeta temporal propia (los trozos HLS se escriben ahí).
  const dir = hls ? mkdtempSync(join(tmpdir(), "cs-puente-")) : undefined;
  const [program, args] = card
    ? [SDI, ["play", String(sdiNumber(card)), format.id, "--", FFMPEG, ...buildCardOutputArgs(format)]]
    : [FFMPEG, buildFfmpegArgs({ urls, preset, encoder, hls: Boolean(hls) })];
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
    failed: new Set(),
    log: "",
    progressText: "",
    hls: hls ? { dir, playlistUrl: hls.playlistUrl, urls: new Map(), urlsUntil: 0, nextSeq: 0, uploaded: 0, lastPlaylist: "", busy: false, closed: false, error: null } : null,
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
    if (session.state === "starting" && progress.outTimeMs > 0) {
      session.state = "live";
      session.liveAt = Date.now();
      console.log(`[${id}] en el aire (${card ? `${card}, ${format.label}` : `${encoder}, ${preset}`})`);
    }
  });
  ff.stderr.setEncoding("utf8");
  ff.stderr.on("data", (text) => {
    session.log = (session.log + text).slice(-20_000);
    for (const index of failedDestinations(text, urls)) {
      if (!session.failed.has(index)) console.warn(`[${id}] destino ${index + 1} (${redactUrl(urls[index])}) rechazado`);
      session.failed.add(index);
    }
    // Si caen todas las plataformas y no hay sala, no queda nada en el aire. Con sala se sigue.
    if (urls.length > 0 && !session.hls && session.failed.size === urls.length) finish(session, "failed", "destinations:failed");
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
    if (Date.now() - session.lastChunkAt > IDLE_MS) finish(session, "ended", "input:timeout");
  }, 2_000);
  session.watchdog.unref();

  sessions.set(id, session);
  console.log(`[${id}] empieza → ${[...urls.map(redactUrl), ...(hls ? ["sala (R2)"] : []), ...(card ? [card] : [])].join(", ")}`);
  return session;
}

/**
 * Una cámara de red (dron, codificador, cámara IP) o una tarjeta: la respuesta es el propio vídeo, que dura lo que dure la señal. Si la app
 * corta la petición, se cierra FFmpeg; si la señal se va, se acaba la respuesta y la app vuelve a pedirla.
 */
function openInput(req, res, parsed, device) {
  const sdi = parsed.card && !device;
  const args = parsed.card ? buildCardInputArgs({ device, encoder }) : buildInputArgs({ ...parsed, encoder });
  const ff = spawn(sdi ? SDI : FFMPEG, sdi ? ["capture", String(sdiNumber(parsed.card)), "--", FFMPEG, ...args] : args, { stdio: ["ignore", "pipe", "pipe"] });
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
    if (res.writableEnded) return;
    if (res.headersSent) { res.end(); return; }
    send(req, res, 502, { error: parsed.card ? cardError(log) ?? "input:unreachable" : /401|unauthorized|authorization/i.test(log) ? "input:password" : /in use/i.test(log) ? "input:port" : "input:unreachable" });
  };
  ff.on("error", end);
  // «close» y no «exit»: antes hay que entregar lo último que ha escrito.
  ff.on("close", end);
  res.on("close", () => { if (ff.exitCode === null) ff.kill("SIGKILL"); });
  console.log(parsed.card ? `[tarjeta] entra ${device?.name ?? parsed.card}` : `[cámara] ${parsed.listen ? `espera señal en el puerto ${parsed.port}` : `conecta con ${redactUrl(parsed.url)}`}`);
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
      const { driver, cards, devices } = await findCards();
      return send(req, res, 200, { driver, cards: [...cards, ...devices.map(({ id, name }) => ({ id, name, input: true, formats: [] }))] });
    }

    if (url.pathname === "/inputs") {
      if (!trusted) return send(req, res, 403, { error: "origin:not-allowed" });
      if (encoder === null) return send(req, res, 503, { error: "ffmpeg:missing" });
      if (req.method === "GET") return send(req, res, 200, { addresses: lanAddresses(networkInterfaces()), ports: INPUT_PORTS, srt: hasSrt, active: inputs.size });
      if (req.method !== "POST") return send(req, res, 405, { error: "method" });
      if (inputs.size >= MAX_INPUTS) return send(req, res, 409, { error: "input:too-many" });
      const parsed = parseInputBody(JSON.parse((await readBody(req, 16 * 1024)).toString("utf8") || "{}"));
      if (!parsed.ok) return send(req, res, 400, { error: parsed.error });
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
        const format = (await findCards()).cards.find(({ id }) => id === parsed.card)?.formats.find(({ id }) => id === parsed.format);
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

function shutdown() {
  for (const session of sessions.values()) finish(session, "ended");
  for (const ff of inputs) ff.kill("SIGKILL");
  setTimeout(() => process.exit(0), 1_500).unref();
  server.close();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
