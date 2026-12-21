#!/usr/bin/env node
// Puente de emisión de ContentStudios: recibe el programa de Realización desde el navegador
// y lo manda con FFmpeg a YouTube, Twitch, LinkedIn o cualquier RTMP. Sin dependencias, sin coste.
//
//   Modo local (por defecto): escucha solo en este ordenador (127.0.0.1), como hace vMix.
//   Modo servidor: BRIDGE_HOST=0.0.0.0 y BRIDGE_TOKEN obligatorio (ver README.md).

import { spawn, spawnSync } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ChunkQueue,
  DEFAULT_PORT,
  HLS_PLAYLIST_HEADERS,
  HLS_SEGMENT_HEADERS,
  HLS_VARIANTS,
  VERSION,
  buildFfmpegArgs,
  failedDestinations,
  isAllowedOrigin,
  isLoopbackHost,
  masterPlaylist,
  parseHlsSegments,
  parseOrigins,
  parseProgress,
  playlistSegments,
  parseStartBody,
  redactUrl,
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

/**
 * FFmpeg: el que indique FFMPEG_PATH, uno junto al puente o el del sistema.
 * En el instalador (un solo ejecutable) va al lado del programa; con `node server.mjs`, en bin/.
 */
function findFfmpeg() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  const folders = [dirname(process.execPath), join(dirname(process.execPath), "bin"), join(here, "bin")];
  for (const folder of folders) {
    for (const name of ["ffmpeg.exe", "ffmpeg"]) {
      const local = join(folder, name);
      if (existsSync(local) && !local.startsWith("/$bunfs")) return local;
    }
  }
  return "ffmpeg";
}
const FFMPEG = findFfmpeg();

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
      nextSeq: Math.min(session.hls.next.a, session.hls.next.b),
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

/** Sube a R2 los trozos nuevos de una calidad (en orden) y después su lista. */
async function pumpVariant(hls, variant, final) {
  const text = await readFile(join(hls.dir, HLS_VARIANTS[variant]), "utf8").catch(() => null);
  if (!text || (text === hls.lastPlaylist[variant] && !final)) return true;
  for (const name of playlistSegments(text)) {
    const seq = segmentSeq(name);
    if (seq === null || seq < hls.next[variant]) continue;
    const url = hls.urls.get(seq)?.[variant];
    if (!url) {
      hls.error = "hls:no-urls";
      return false;
    }
    const body = await readFile(join(hls.dir, name)).catch(() => null);
    if (!body) continue;
    if (!(await upload(url, body, HLS_SEGMENT_HEADERS))) {
      hls.error = "hls:upload";
      return false;
    }
    hls.next[variant] = seq + 1;
    if (variant === "a") hls.uploaded += 1;
    // La URL de un trozo ya subido en las dos calidades no vuelve a hacer falta.
    if (hls.next.a > seq && hls.next.b > seq) hls.urls.delete(seq);
  }
  if (!(await upload(hls.playlists[variant], text, HLS_PLAYLIST_HEADERS))) {
    hls.error = "hls:upload";
    return false;
  }
  hls.lastPlaylist[variant] = text;
  return true;
}

/**
 * Sala: sube las dos calidades y, en cuanto las dos tienen lista, la lista principal (la que abren los espectadores).
 * Antes de eso no hay lista principal: el reproductor espera en vez de abrir una calidad que aún no existe.
 */
async function pumpHls(session, final = false) {
  const hls = session.hls;
  if (!hls || hls.busy || hls.closed) return;
  hls.busy = true;
  try {
    const ok = (await pumpVariant(hls, "a", final)) && (await pumpVariant(hls, "b", final));
    if (ok) hls.error = null;
    if (!hls.masterUploaded && hls.lastPlaylist.a && hls.lastPlaylist.b) {
      hls.masterUploaded = await upload(hls.masterUrl, masterPlaylist(session.preset), HLS_PLAYLIST_HEADERS);
    }
  } finally {
    hls.busy = false;
  }
}

function addHlsUrls(session, segments) {
  for (const { seq, a, b } of segments) {
    if (seq < Math.min(session.hls.next.a, session.hls.next.b)) continue;
    session.hls.urls.set(seq, { a, b });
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

function startSession({ urls, preset, hls }) {
  const id = randomBytes(6).toString("hex");
  const args = buildFfmpegArgs({ urls, preset, encoder, hls: Boolean(hls) });
  // Con sala, FFmpeg trabaja en una carpeta temporal propia (los trozos HLS se escriben ahí).
  const dir = hls ? mkdtempSync(join(tmpdir(), "cs-puente-")) : undefined;
  const ff = spawn(FFMPEG, args, { stdio: ["pipe", "pipe", "pipe"], cwd: dir });
  const session = {
    id,
    secret: randomBytes(18).toString("hex"),
    urls,
    preset,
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
    hls: hls ? {
      dir,
      masterUrl: hls.masterUrl,
      playlists: hls.playlists,
      urls: new Map(),
      urlsUntil: 0,
      next: { a: 0, b: 0 },
      uploaded: 0,
      lastPlaylist: { a: "", b: "" },
      masterUploaded: false,
      busy: false,
      closed: false,
      error: null,
    } : null,
  };
  if (session.hls) {
    addHlsUrls(session, hls.segments);
    session.hls.timer = setInterval(() => void pumpHls(session), 500);
    session.hls.timer.unref();
  }

  ff.stdout.setEncoding("utf8");
  ff.stdout.on("data", (text) => {
    session.progressText = (session.progressText + text).slice(-4000);
    const progress = parseProgress(session.progressText);
    if (!progress) return;
    session.progress = progress;
    if (session.state === "starting" && progress.outTimeMs > 0) {
      session.state = "live";
      session.liveAt = Date.now();
      console.log(`[${id}] en el aire (${encoder}, ${preset})`);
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
      finish(session, code === 0 ? "ended" : "failed", code === 0 ? null : "ffmpeg:exited");
    }
    if (session.hls) void closeHls(session);
  });
  // Si el navegador deja de mandar (pestaña cerrada, red caída), se corta: no se queda emitiendo una imagen congelada.
  session.watchdog = setInterval(() => {
    if (Date.now() - session.lastChunkAt > IDLE_MS) finish(session, "ended", "input:timeout");
  }, 2_000);
  session.watchdog.unref();

  sessions.set(id, session);
  console.log(`[${id}] empieza → ${[...urls.map(redactUrl), ...(hls ? ["sala (R2)"] : [])].join(", ")}`);
  return session;
}

function activeCount() {
  return [...sessions.values()].filter((session) => session.state === "starting" || session.state === "live").length;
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
      });
    }

    // Todo lo demás solo desde la app (el navegador manda Origin y una web no lo puede falsear).
    if (!isAllowedOrigin(origin, ORIGINS)) return send(req, res, 403, { error: "origin:not-allowed" });
    if (TOKEN && !sameSecret((req.headers.authorization || "").replace(/^Bearer\s+/i, ""), TOKEN)) {
      return send(req, res, 401, { error: "token:invalid" });
    }

    if (req.method === "POST" && url.pathname === "/streams") {
      if (encoder === null) return send(req, res, 503, { error: "ffmpeg:missing" });
      if (activeCount() >= MAX_SESSIONS) return send(req, res, 409, { error: "bridge:busy" });
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString("utf8") || "{}");
      const parsed = parseStartBody(body);
      if (!parsed.ok) return send(req, res, 400, { error: parsed.error, index: parsed.index ?? null });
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
  setTimeout(() => process.exit(0), 1_500).unref();
  server.close();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
