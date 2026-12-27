import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ChunkQueue,
  buildCardInputArgs,
  buildCardOutputArgs,
  buildFfmpegArgs,
  buildInputArgs,
  cardError,
  encoderArgs,
  failedDestinations,
  isAllowedOrigin,
  lanAddresses,
  parseCardProgress,
  parseDestination,
  parseDirectShow,
  parseInputBody,
  parseInputUrl,
  parseOrigins,
  parseProgress,
  parseSdiCards,
  parseStartBody,
  playlistSegments,
  redactUrl,
  segmentSeq,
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
  const hls = { playlistUrl: "https://r2.example.com/b/live/x/puente.m3u8?X-Amz-Signature=a", segments: [{ seq: 0, url: "https://r2.example.com/b/live/x/p-00000.ts?s=1" }] };
  const parsed = parseStartBody({ urls: [], hls });
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.urls, []);
  assert.equal(parsed.hls.segments.length, 1);
  assert.deepEqual(parseStartBody({ urls: [] }), { ok: false, error: "destination:empty" });
  assert.deepEqual(parseStartBody({ urls: [YT], hls: { playlistUrl: "http://inseguro.com/x", segments: hls.segments } }), { ok: false, error: "hls:invalid" });
  assert.equal(parseStartBody({ urls: [YT] }).hls, null);
  const args = buildFfmpegArgs({ urls: [YT], preset: "720p30", encoder: "libx264", hls: true });
  const tee = args.at(-1).split("|");
  assert.equal(tee.length, 2);
  assert.match(tee[1], /^\[f=hls:onfail=ignore:hls_time=2:.*hls_segment_filename=p-%05d\.ts\]puente\.m3u8$/);
});

test("lee los trozos de una lista HLS", () => {
  const text = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.000,\np-00003.ts\n#EXTINF:2.000,\np-00004.ts\n#EXT-X-ENDLIST\n";
  assert.deepEqual(playlistSegments(text), ["p-00003.ts", "p-00004.ts"]);
  assert.equal(segmentSeq("p-00004.ts"), 4);
  assert.equal(segmentSeq("../etc/passwd"), null);
});

test("cámaras de red: solo protocolos de vídeo y el modo SRT lo pone el puente", () => {
  assert.equal(parseInputUrl("rtsp://admin:clave@192.168.1.64:554/h264"), "rtsp://admin:clave@192.168.1.64:554/h264");
  assert.equal(parseInputUrl("srt://10.0.0.5:9000?mode=listener&latency=200&rcvbuf=1"), "srt://10.0.0.5:9000?mode=caller&latency=200");
  for (const bad of ["file:///etc/passwd", "http://192.168.1.1/", "srt://10.0.0.5", "rtsp://", "rtmp://a/b c", "concat:a|b", 3, null]) assert.equal(parseInputUrl(bad), null, String(bad));
});

test("recibir la señal: cada puesto en su puerto", () => {
  assert.deepEqual(parseInputBody({ mode: "listen", protocol: "rtmp", slot: 2 }), { ok: true, listen: true, port: 1937, transcode: false, url: "rtmp://0.0.0.0:1937/live/camara" });
  assert.equal(parseInputBody({ mode: "listen", protocol: "file", slot: 0 }).ok, false);
  assert.equal(parseInputBody({ mode: "listen", protocol: "srt", slot: 99 }).ok, false);
  assert.equal(parseInputBody({}).ok, false);
});

test("la imagen de una cámara pasa sin convertir salvo que haga falta", () => {
  const plain = buildInputArgs({ url: "rtsp://cam/1", listen: false, transcode: false, encoder: "libx264" });
  assert.equal(plain[plain.indexOf("-c:v") + 1], "copy");
  assert.ok(plain.includes("-rtsp_transport"));
  const converted = buildInputArgs({ url: "rtmp://0.0.0.0:1935/live/camara", listen: true, transcode: true, encoder: "libx264" });
  assert.equal(converted[converted.indexOf("-c:v") + 1], "libx264");
  assert.equal(converted[converted.indexOf("-listen") + 1], "1");
});

test("4K en la emisión", () => {
  const args = buildFfmpegArgs({ urls: ["rtmp://a/b"], preset: "2160p30", encoder: "libx264" });
  assert.ok(args.some((item) => item.includes("scale=3840:2160")));
  assert.ok(args.includes("30000k"));
});

test("direcciones de la red local, sin las virtuales", () => {
  assert.deepEqual(lanAddresses({ en0: [{ family: "IPv4", internal: false, address: "192.168.1.20" }, { family: "IPv6", internal: false, address: "fe80::1" }], lo0: [{ family: "IPv4", internal: true, address: "127.0.0.1" }], docker0: [{ family: "IPv4", internal: false, address: "172.17.0.1" }] }), ["192.168.1.20"]);
});

test("la cabecera del vídeo va siempre: sin ella los servidores RTMP estrictos cortan", () => {
  const args = buildFfmpegArgs({ urls: [YT], preset: "1080p30", encoder: "libx264" });
  assert.equal(args[args.indexOf("-flags") + 1], "+global_header");
});

const DUO = JSON.stringify({ driver: true, cards: [{ id: 0, name: "DeckLink Duo (1)", input: true, output: [
  { id: "pal ", width: 720, height: 576, rate: [25000, 1000], interlaced: true },
  { id: "Hi50", width: 1920, height: 1080, rate: [25000, 1000], interlaced: true },
  { id: "Hp59", width: 1920, height: 1080, rate: [60000, 1001], interlaced: false },
] }] });

test("tarjetas SDI: solo formatos de HD en adelante, con el nombre que se usa en televisión", () => {
  const { driver, cards } = parseSdiCards(DUO);
  assert.equal(driver, true);
  assert.equal(cards[0].id, "sdi-0");
  assert.deepEqual(cards[0].formats.map(({ label }) => label), ["1080i50", "1080p59.94"]);
  assert.deepEqual(parseSdiCards(""), { driver: false, cards: [] });
});

test("otras tarjetas de Windows: cada una con su sonido, sin repetir las de Blackmagic", () => {
  const log = [
    '[dshow @ 000001] "Integrated Camera" (video)', '[dshow @ 000001]   Alternative name "@device_pnp_usb#1"',
    '[dshow @ 000001] "Blackmagic WDM Capture" (video)', '[dshow @ 000001]   Alternative name "@device_pnp_bmd"',
    '[dshow @ 000001] "AJA S-VIDEO Capture" (video)', '[dshow @ 000001]   Alternative name "@device_pnp_aja"',
    '[dshow @ 000001] "00-0 Pro Capture HDMI" (audio, video)',
    '[dshow @ 000001] "AJA Audio Capture" (audio)', '[dshow @ 000001]   Alternative name "@device_cm_aja"',
    "dummy: Immediate exit requested",
  ].join("\r\n");
  assert.deepEqual(parseDirectShow(log).map(({ id, name, video, audio }) => [id, name, video, audio]), [
    ["dshow-0", "Integrated Camera", "@device_pnp_usb#1", null],
    ["dshow-1", "AJA S-VIDEO Capture", "@device_pnp_aja", "@device_cm_aja"],
    ["dshow-2", "00-0 Pro Capture HDMI", "00-0 Pro Capture HDMI", "00-0 Pro Capture HDMI"],
  ]);
});

test("entrar por una tarjeta y sacar el programa: nunca se acepta otra cosa que su nombre", () => {
  assert.deepEqual(parseInputBody({ mode: "card", card: "sdi-1" }), { ok: true, card: "sdi-1" });
  for (const card of ["sdi-1; rm", "/dev/video0", "dshow-", undefined]) assert.equal(parseInputBody({ mode: "card", card }).ok, false, String(card));
  assert.equal(parseStartBody({ card: "sdi-0", format: "Hp25" }).card, "sdi-0");
  assert.equal(parseStartBody({ card: "dshow-0", format: "Hp25" }).ok, false);
  assert.equal(parseStartBody({ card: "sdi-0", format: "-i" }).ok, false);
  assert.ok(buildCardInputArgs({ device: null, encoder: "libx264" }).some((arg) => arg.startsWith("@deinterlace,")));
  const direct = buildCardInputArgs({ device: { video: "a", audio: "b" }, encoder: "h264_nvenc" });
  assert.equal(direct[direct.indexOf("-i") + 1], "video=a:audio=b");
  const [mode] = parseSdiCards(DUO).cards[0].formats;
  const filter = buildCardOutputArgs(mode).find((arg) => arg.startsWith("scale="));
  assert.match(filter, /fps=50000\/1000:start_time=0,interlace=tff,format=uyvy422$/);
});

test("lo que cuenta la tarjeta", () => {
  assert.equal(parseCardProgress('{"frames":25}\n{"frames":50}\n{"fra').frames, 50);
  assert.equal(parseCardProgress(""), null);
  assert.equal(cardError("sdi: no-signal\n"), "card:no-signal");
  assert.equal(cardError("sdi: card-busy"), "card:busy");
  assert.equal(cardError("sdi: signal-lost"), null);
});
