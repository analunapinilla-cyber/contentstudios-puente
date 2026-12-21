import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ChunkQueue,
  buildFfmpegArgs,
  encoderArgs,
  failedDestinations,
  isAllowedOrigin,
  parseDestination,
  parseOrigins,
  parseProgress,
  parseStartBody,
  masterPlaylist,
  playlistSegments,
  segmentSeq,
  redactUrl,
  teeTarget,
} from "./lib.mjs";

const YT = "rtmp://a.rtmp.youtube.com/live2/abcd-efgh-ijkl";
const TW = "rtmp://live.twitch.tv/app/live_123_abc";

test("solo acepta la app y sus previews", () => {
  const allowed = parseOrigins("https://evento.ejemplo.com/");
  assert.ok(isAllowedOrigin("https://contentstudios.app", allowed));
  assert.ok(isAllowedOrigin("https://evento.ejemplo.com", allowed));
  assert.ok(isAllowedOrigin("https://contentstudios-git-dev-lluch7.vercel.app", allowed));
  assert.ok(!isAllowedOrigin("https://contentstudios.app.malo.com", allowed));
  assert.ok(!isAllowedOrigin("https://otra-web.vercel.app", allowed));
  assert.ok(!isAllowedOrigin(undefined, allowed));
});

test("destinos: solo RTMP/RTMPS limpios", () => {
  assert.equal(parseDestination(YT), YT);
  assert.equal(parseDestination("rtmps://a.rtmps.youtube.com:443/live2/x"), "rtmps://a.rtmps.youtube.com:443/live2/x");
  assert.equal(parseDestination("https://youtube.com/x"), null);
  assert.equal(parseDestination("rtmp://user:pass@host/app/k"), null);
  assert.equal(parseDestination("rtmp://host/app/k|file:/etc/passwd"), null);
  assert.equal(parseDestination("rtmp://host/app/[k]"), null);
  assert.equal(parseDestination(42), null);
});

test("cuerpo de inicio: lista, duplicados y calidad por defecto", () => {
  assert.deepEqual(parseStartBody({ urls: [] }), { ok: false, error: "destination:empty" });
  assert.deepEqual(parseStartBody({ urls: [YT, YT] }), { ok: false, error: "destination:duplicate", index: 1 });
  assert.deepEqual(parseStartBody({ urls: [YT, "ftp://x"] }), { ok: false, error: "destination:invalid", index: 1 });
  assert.deepEqual(parseStartBody({ urls: [YT, TW], preset: "1080p60" }), { ok: true, urls: [YT, TW], preset: "1080p60", hls: null });
  assert.equal(parseStartBody({ urls: [YT], preset: "8k" }).preset, "1080p30");
});

test("nunca enseña la clave", () => {
  assert.equal(redactUrl(YT), "rtmp://a.rtmp.youtube.com");
});

test("FFmpeg: fotograma clave cada 2 s, AAC y una salida por destino", () => {
  const args = buildFfmpegArgs({ urls: [YT, TW], preset: "1080p60", encoder: "libx264" });
  assert.equal(args[args.indexOf("-g") + 1], "120");
  assert.equal(args[args.indexOf("-c:a") + 1], "aac");
  assert.equal(args.at(-1), teeTarget([YT, TW]));
  assert.ok(args.at(-1).includes("onfail=ignore"));
  assert.equal(args.at(-1).split("|").length, 2);
  assert.ok(encoderArgs("h264_nvenc", { fps: 30, videoKbps: 6000 }).includes("h264_nvenc"));
  assert.deepEqual(encoderArgs("libx264", { fps: 30, videoKbps: 6000 }).slice(0, 2), ["-c:v", "libx264"]);
});

test("lee el progreso de FFmpeg", () => {
  const text = "fps=29.97\nbitrate=6012.3kbits/s\ndrop_frames=2\nout_time_us=5000000\nspeed=1.01x\nprogress=continue\nfps=30";
  assert.deepEqual(parseProgress(text), { fps: 29.97, kbps: 6012, speed: 1.01, dropped: 2, outTimeMs: 5000 });
  assert.equal(parseProgress("fps=3"), null);
});

test("detecta qué destino falla", () => {
  const log = `[tee @ 0x1] Slave '[f=flv]${TW}': error opening: Connection refused\n[flv] some info about ${YT}`;
  assert.deepEqual([...failedDestinations(log, [YT, TW])], [1]);
});

test("los trozos se escriben en orden aunque lleguen desordenados", () => {
  const queue = new ChunkQueue();
  const b = (text) => Buffer.from(text);
  assert.deepEqual(queue.push(1, b("b")), []);
  assert.deepEqual(queue.push(0, b("a")).map(String), ["a", "b"]);
  assert.deepEqual(queue.push(1, b("b")), [], "repetido: se ignora");
  assert.deepEqual(queue.push(2, b("c")).map(String), ["c"]);
  const small = new ChunkQueue(3);
  small.push(5, b("xx"));
  assert.throws(() => small.push(6, b("yy")), /queue:full/);
});

test("sala: HLS opcional, sin plataformas vale si hay sala", () => {
  const u = (name) => `https://r2.example.com/b/live/x/${name}?X-Amz-Signature=a`;
  const hls = { masterUrl: u("puente.m3u8"), playlists: { a: u("alta.m3u8"), b: u("baja.m3u8") }, segments: [{ seq: 0, a: u("a-00000.ts"), b: u("b-00000.ts") }] };
  const parsed = parseStartBody({ urls: [], hls });
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.urls, []);
  assert.equal(parsed.hls.segments.length, 1);
  assert.deepEqual(parseStartBody({ urls: [] }), { ok: false, error: "destination:empty" });
  assert.deepEqual(parseStartBody({ urls: [YT], hls: { ...hls, masterUrl: "http://inseguro.com/x" } }), { ok: false, error: "hls:invalid" });
  assert.deepEqual(parseStartBody({ urls: [YT], hls: { ...hls, segments: [{ seq: 0, a: u("a") }] } }), { ok: false, error: "hls:invalid" });
  assert.equal(parseStartBody({ urls: [YT] }).hls, null);
});

test("sala: dos calidades, la alta con las plataformas y la ligera aparte", () => {
  const args = buildFfmpegArgs({ urls: [YT], preset: "1080p60", encoder: "libx264", hls: true });
  const filter = args[args.indexOf("-filter_complex") + 1];
  assert.match(filter, /split=2\[hi\]\[lo0\];\[lo0\]scale=854:480,fps=30/);
  const teeIndex = args.indexOf("tee") + 1;
  const tee = args[teeIndex].split("|");
  assert.equal(tee.length, 2);
  assert.ok(tee[0].endsWith(YT));
  assert.match(tee[1], /^\[f=hls:onfail=ignore:hls_time=2:.*hls_segment_filename=a-%05d\.ts\]alta\.m3u8$/);
  assert.equal(args.at(-1), "baja.m3u8");
  assert.equal(args[args.lastIndexOf("-hls_segment_filename") + 1], "b-%05d.ts");
  assert.equal(args[args.lastIndexOf("-g") + 1], "60", "la ligera también con fotograma clave cada 2 s");
  // Sin sala, como siempre: una sola codificación.
  assert.equal(buildFfmpegArgs({ urls: [YT], preset: "720p30", encoder: "libx264" }).includes("-filter_complex"), false);
});

test("lista principal con las dos calidades", () => {
  const text = masterPlaylist("1080p30");
  assert.match(text, /^#EXTM3U\n/);
  assert.match(text, /BANDWIDTH=6776000,RESOLUTION=1920x1080,FRAME-RATE=30\.000\nalta\.m3u8/);
  assert.match(text, /RESOLUTION=854x480,FRAME-RATE=30\.000\nbaja\.m3u8/);
});

test("lee los trozos de una lista HLS", () => {
  const text = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.000,\na-00003.ts\n#EXTINF:2.000,\na-00004.ts\n#EXT-X-ENDLIST\n";
  assert.deepEqual(playlistSegments(text), ["a-00003.ts", "a-00004.ts"]);
  assert.equal(segmentSeq("a-00004.ts"), 4);
  assert.equal(segmentSeq("b-00012.ts"), 12);
  assert.equal(segmentSeq("../etc/passwd"), null);
  assert.equal(segmentSeq("p-00001.ts"), null);
});
