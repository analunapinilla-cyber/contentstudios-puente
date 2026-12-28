# Puente de emisión de ContentStudios · desarrollo

> Cada cambio en `main` que toque el puente fabrica y publica solo los instaladores (`.github/workflows/publicar.yml`). Para sacar una versión nueva, sube `version` en `package.json`: crea su propia «Release»; si no, se reemplazan los archivos de la versión actual.

Manda el programa de **Realización** a YouTube, Twitch, LinkedIn o cualquier servidor RTMP/RTMPS **sin coste para ContentStudios**.
Funciona como vMix: el ordenador del realizador codifica la señal y la envía con su propia conexión.

```
Realización (navegador) ──trozos de 0,5 s──► Puente (este ordenador) ──FFmpeg, RTMP──► YouTube · Twitch · LinkedIn · RTMP propio
```

- El navegador graba el lienzo de PROGRAMA y la mezcla de audio con `MediaRecorder` y se los pasa al puente en trozos de medio segundo.
- El puente los vuelve a codificar con FFmpeg tal como piden las plataformas: H.264 con un fotograma clave cada 2 s y audio AAC 48 kHz.
- Una salida por destino (muxer `tee` de FFmpeg): si una plataforma rechaza la clave, las demás siguen en el aire.
- Usa la tarjeta gráfica si la hay (NVIDIA, Intel, AMD o Apple) y, si no, la CPU (`libx264 veryfast`).
- Las claves de emisión nunca salen del puente: ni en pantalla ni en los registros.

## Para el realizador (uso normal)

1. Descarga el instalador de tu sistema desde **emitir › Desde este ordenador** y descomprímelo. Lleva todo dentro (el puente en un solo ejecutable y FFmpeg): no hay que instalar Node ni nada más.
2. Ábrelo con doble clic: `ContentStudios Puente.exe` en Windows o `abrir-puente.command` en Mac. Déjalo abierto mientras emites.
   - La primera vez, Windows («Windows protegió su PC» › Más información › Ejecutar de todas formas) y macOS («desarrollador no identificado» › Ajustes › Privacidad y seguridad › Abrir igualmente) avisan porque aún no lleva firma de pago. El `LEEME.txt` de cada paquete lo explica paso a paso.
3. En Realización, pulsa **emitir** › **Desde este ordenador**. La ventana detecta el puente sola (punto verde).
4. Añade YouTube, Twitch, LinkedIn o un RTMP propio con su clave, elige la calidad y pulsa **empezar a emitir**.

Si Chrome pregunta si la web puede conectarse a otras apps o dispositivos de tu red, pulsa **permitir**: es el aviso de Chrome para que la web hable con el puente en `127.0.0.1`.

**Subida necesaria:** unos 6 Mbps estables para 1080p30, 9–10 Mbps para 1080p60 y 5 Mbps para 720p30, por cada plataforma a la que se emita a la vez.

**Si sale «el equipo no da abasto»:** baja a 720p o cierra programas pesados. Con tarjeta gráfica casi nunca pasa.

## Cámaras de red (desde la 1.4.0)

En Realización, **Añadir › Dron o cámara de red**. El puente recibe la señal y se la da al navegador con menos de medio segundo de margen:

- **Me la manda**: el dron, la cámara o la app escribe `rtmp://<este ordenador>:1935/live/camara` (o `srt://<este ordenador>:9000`). Cada cámara más usa el puerto siguiente (1936, 1937…; 9001, 9002…). La primera vez, el cortafuegos pregunta: hay que permitirlo en redes privadas.
- **Me conecto**: se pega la dirección de la cámara (`rtsp://`, `rtmp://` o `srt://`).
- El vídeo H.264 pasa sin convertir (no gasta procesador). H.265 y otros formatos se convierten solos.
- SRT: en Windows y, desde la 1.5.0, también en Mac.
- Solo funciona con el puente en el ordenador del realizador y desde la app de verdad: nunca en un servidor ni desde las webs de prueba, porque da acceso a la red local.
- Las capturadoras USB entran solas, sin puente: aparecen como «Cámara de este ordenador». NDI, más abajo.

## Tarjetas SDI y HDMI (desde la 1.5.0)

En Realización, **Añadir › Tarjeta SDI o HDMI** (y **Más › Programa por tarjeta SDI**). El navegador no ve estas tarjetas; el puente habla con ellas con un programa propio y pequeño, `sdi` (código en `sdi`):

- **Blackmagic** (DeckLink, UltraStudio, Intensity), en Windows, Mac y Linux: entrada y salida. Solo hace falta su controlador gratuito, Desktop Video 12 o posterior. El formato de entrada se reconoce solo, también entrelazado; la salida se elige, de 720p50 a 4K.
- **Otras marcas** (AJA, Magewell, Bluefish…), solo en Windows y solo entrada: las que tengan controlador DirectShow, aunque el navegador no las enseñe.
- La señal llega sin comprimir de la tarjeta a FFmpeg (Matroska por una tubería). Hacia fuera, igual al revés: `sdi` la saca al compás del reloj de la tarjeta y corrige la diferencia con el del navegador quitando o repitiendo imagen y sonido a la vez. Retraso, alrededor de medio segundo.
- `decklink.h` es lo justo de la interfaz pública de Blackmagic (licencia Boost, se puede repartir). El FFmpeg oficial con DeckLink no se puede distribuir: por eso no se usa.
- Para probar sin tarjeta: `SDI_PATH` apunta a otro programa y en Linux se puede poner delante una `libDeckLinkAPI.so` simulada con `LD_LIBRARY_PATH`.

## NDI (desde la 1.8.0)

En Realización, **Añadir › NDI, dron o cámara de red**: las señales NDI de la red salen solas en la lista. Y en **Salidas**, «Programa por NDI» ofrece el programa a los demás con el nombre `ContentStudios`.

- Hace falta la biblioteca de NDI, gratis, que instala cada persona con el instalador oficial ([Windows](https://ndi.link/NDIRedistV6), [Mac](https://ndi.link/NDIRedistV6Apple)). Su licencia no deja meterla en el puente: `sdi` la busca en el ordenador y la usa si está (`sdi/ndi.h`, con lo justo de su interfaz pública).
- `GET /ndi` dice si está instalada y qué señales hay (tarda segundo y medio, lo que tardan en contestar). `POST /inputs` con `{ mode: "ndi", source }` mete una; `PUT /ndi` con `{ program, preview }` enciende la luz de las que están en el aire. Solo en local y desde la app de verdad.
- Para probar en Linux: `NDI_RUNTIME_DIR_V6` apunta a la carpeta de `libndi.so.6`. Sin `avahi`, las señales no se encuentran solas: se ponen a mano en `~/.ndi/ndi-config.v1.json`.
- NDI® es una marca registrada de Vizrt NDI AB. https://ndi.video

**25 y 50 imágenes por segundo (desde la 1.6.0):** con el programa a 25 o 50, lo normal en televisión en Europa, se emite a 720p25, 1080p25, 1080p50, 2160p25 o 2160p50. Con un puente anterior sale a 30 o 60.

**Cámaras robotizadas (desde la 1.7.0):** `POST /ptz` con `{ host, protocol, port, do }`. `find` prueba VISCA con el sobre de Sony (UDP 52381), VISCA suelto (UDP 1259), VISCA por TCP (5678) y Panasonic (web, 80) y dice cuál contesta; `move` lleva `pan`, `tilt` y `zoom` de −1 a 1; `save` y `go`, una memoria de 0 a 15. Solo con direcciones de la red local y solo desde la app de verdad. La app repite `move` mientras se mueve: si pasan 1,2 s sin noticias, el puente para la cámara.

**4K:** con el programa en 4K se puede emitir a 2160p30 (30 Mbps) o 2160p60 (35 Mbps). Hace falta tarjeta gráfica y subida de sobra.

## Instaladores (Windows, Mac Apple, Mac Intel)

```bash
npm run instaladores   # → dist/ContentStudios-Puente-{Windows,Mac-Apple,Mac-Intel}.zip
```

- Compila `server.mjs` con **Bun** en un solo ejecutable por sistema (también desde Linux) y le pone al lado el FFmpeg estático de `ffmpeg-static` (Windows con NVENC/QSV/AMF, Mac con VideoToolbox). Los binarios de Mac salen con firma ad hoc.
- Pesan 85–110 MB, así que **no van en el repositorio ni en la web**: se suben a una carpeta pública (lo más sencillo, un repositorio público con «Releases» de GitHub) y su dirección se pone en Vercel como `NEXT_PUBLIC_BRIDGE_DOWNLOADS_URL`, por ejemplo `https://github.com/<usuario>/contentstudios-puente/releases/latest/download`. La app añade el nombre de cada `.zip`.
- Sin esa variable, la app ofrece el paquete para desarrolladores (`/descargas/contentstudios-puente.zip`, que necesita Node y FFmpeg).
- Para quitar los avisos de Windows y macOS hace falta firmar: Apple Developer (99 $/año, firma y notarización) y un certificado de firma de código para Windows. Hasta entonces, los avisos se saltan una vez como explica el `LEEME.txt`.
- FFmpeg va bajo GPL-3.0: cada paquete lleva `LICENCIAS.txt` y `GPL-3.0.txt` con la procedencia y la oferta del código fuente.

## Sala propia gratis (Cloudflare R2)

Con **Desde este ordenador** y la sala encendida, el puente (desde la 1.1.0) trocea el programa en HLS de 2 s y sube cada trozo a Cloudflare R2. Quien abre el enlace de la sala lo ve desde R2: **sin LiveKit, sin tope de espectadores y sin coste por espectador** (R2 no cobra la salida de datos). Lleva unos segundos de retraso, como YouTube.

- El servidor de ContentStudios firma URLs de subida de un solo archivo y con caducidad (`/api/live-switch/stream`, acción `hls-urls`, firma S3 v4 en `lib/live-switch/r2-presign.ts`, comprobada contra el SDK de AWS). Las claves de R2 nunca llegan al ordenador del realizador.
- El enlace de la sala lleva la marca «puente» (`via: "bridge"`) y `/api/live-switch/watch-token` manda a los espectadores directamente a `…/live/<carpeta>/puente.m3u8`.
- Sin R2 configurado o con un puente anterior a 1.1.0, la sala va por LiveKit como antes (nada se rompe).

**Configuración (una vez, en Cloudflare y Vercel)** — son las mismas variables que ya usa la «sala grande»:

| Variable en Vercel | Ejemplo |
| --- | --- |
| `LIVE_HLS_S3_ENDPOINT` | `https://<id-de-cuenta>.r2.cloudflarestorage.com` |
| `LIVE_HLS_S3_BUCKET` | `directos` |
| `LIVE_HLS_S3_ACCESS_KEY` / `LIVE_HLS_S3_SECRET` | token de R2 con permiso de lectura y escritura **solo** en ese bucket |
| `LIVE_HLS_PUBLIC_URL` | `https://directos.contentstudios.app` (dominio propio del bucket: así Cloudflare cachea y casi no se gastan lecturas) |

En el bucket:
1. **CORS**: permitir `GET` y `HEAD` desde `https://contentstudios.app`, `https://www.contentstudios.app` y `https://beta.contentstudios.app`.
2. **Regla de ciclo de vida**: borrar los objetos con prefijo `live/` al cabo de 1 día (los directos no se guardan ahí; la grabación va aparte).

Plan gratuito de R2: 10 GB guardados, 1 millón de escrituras y 10 millones de lecturas al mes, salida de datos gratis. Un directo sube ~3.600 archivos por hora (≈ 270 h de directo al mes gratis) y cada espectador lee ~1 archivo por segundo (≈ 2.800 horas-espectador gratis; luego 0,36 $ por millón, y con el dominio propio la caché de Cloudflare se come casi todas).

## Opción sin instalar nada: el puente en un servidor (gratis)

El mismo puente puede correr en un servidor con HTTPS. Una VM ARM del plan «Always Free» de Oracle Cloud sirve (4 núcleos, 24 GB, 10 TB de salida al mes). Aguanta 1–2 emisiones a la vez a 1080p30 por CPU.

```bash
# En la VM (Ubuntu), con Docker instalado y los puertos 80 y 443 abiertos:
git clone <este repositorio> && cd <repo>/bridge
echo "BRIDGE_TOKEN=$(openssl rand -hex 24)" > .env
echo "BRIDGE_DOMAIN=emision.tudominio.com" >> .env   # un subdominio apuntando a la IP de la VM
docker compose up -d                                  # Caddy saca el certificado HTTPS solo
cat .env                                              # copia BRIDGE_TOKEN
```

En Realización: **emitir** › **Desde este ordenador** › **usar un servidor de emisión propio**: pon `https://emision.tudominio.com` y la clave.

Notas:
- En modo servidor el puente se niega a arrancar sin `BRIDGE_TOKEN` (16 caracteres o más).
- `BRIDGE_MAX_SESSIONS` limita las emisiones a la vez (2 por defecto en el compose).
- Oracle puede reclamar instancias gratuitas inactivas y no da garantías de servicio: vale para pilotos y clientes pequeños. Para un cliente grande que paga, mejor el ordenador del realizador o un servidor de pago.

## Configuración (variables de entorno)

| Variable | Por defecto | Para qué |
| --- | --- | --- |
| `BRIDGE_HOST` | `127.0.0.1` | Dónde escucha. Cualquier otra cosa es «modo servidor» y exige `BRIDGE_TOKEN`. |
| `BRIDGE_PORT` | `8789` | Puerto. La app busca `http://127.0.0.1:8789`. |
| `BRIDGE_TOKEN` | — | Clave para el modo servidor. |
| `BRIDGE_ORIGINS` | — | Webs extra autorizadas, separadas por comas (ya van contentstudios.app, www, beta, sus previews de Vercel y localhost:3000). |
| `BRIDGE_ENCODER` | automático | Fuerza un codificador: `libx264`, `h264_nvenc`, `h264_qsv`, `h264_amf`, `h264_videotoolbox`. |
| `SDI_PATH` | `bin/sdi` | Ruta al programa de las tarjetas SDI. Sin él, todo lo demás funciona igual. |
| `BRIDGE_MAX_SESSIONS` | 1 local / 3 servidor | Emisiones a la vez. |
| `FFMPEG_PATH` | `bin/ffmpeg` o el del sistema | Ruta a FFmpeg. |

## API (la usa `lib/live-switch/bridge.ts`)

| Método | Ruta | Qué hace |
| --- | --- | --- |
| `GET` | `/health` | Versión, si hay FFmpeg, codificador, modo, si pide clave y si está ocupado. |
| `POST` | `/streams` | `{ urls: string[], preset: "720p25" \| "720p30" \| "1080p25" \| "1080p30" \| "1080p50" \| "1080p60" \| "2160p…", hls?: { playlistUrl, segments: [{ seq, url }] } }` → sesión + `secret`. Con `hls`, `urls` puede ir vacío (solo sala). |
| `GET` | `/cards` | Tarjetas de vídeo de este ordenador, con sus formatos de salida. |
| `POST` | `/streams` | `{ card, format }` → el programa sale por una tarjeta (los trozos se mandan igual). |
| `POST` | `/inputs` | `{ mode: "card", card }` → la cámara de una tarjeta, como vídeo. |
| `PUT` | `/streams/:id/chunks/:seq` | Un trozo del `MediaRecorder` (cabecera `X-Stream-Token: secret`). Se escriben en orden aunque lleguen desordenados. |
| `GET` | `/streams/:id` | Estado, destinos (sin clave), fps y velocidad de FFmpeg. |
| `DELETE` | `/streams/:id` | Termina la emisión. |

Seguridad: solo atiende a las webs autorizadas (cabecera `Origin`, que una web no puede falsear), cada sesión tiene su propio secreto, y si dejan de llegar trozos 20 s se corta sola (pestaña cerrada o red caída) para no dejar una imagen congelada en el aire.

## Desarrollo

```bash
node --test lib.test.mjs # pruebas de la lógica (sin red ni FFmpeg)
node server.mjs          # arrancar en local
npm run instaladores     # crea los instaladores en dist/
```
