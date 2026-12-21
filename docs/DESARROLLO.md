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

Con **Desde este ordenador** y la sala encendida, el puente (desde la 1.2.0) trocea el programa en HLS de 2 s **en dos calidades** —la de la emisión (720p/1080p) y una ligera de 480p a ~1 Mbps— y sube cada trozo a Cloudflare R2. La lista principal (`puente.m3u8`) apunta a las dos (`alta.m3u8`, `baja.m3u8`) y el reproductor de cada espectador elige sola según su conexión, como YouTube. Las plataformas solo reciben la calidad alta; la ligera es una segunda codificación (libx264 a 480p, poca CPU). Quien abre el enlace de la sala lo ve desde R2: **sin LiveKit, sin tope de espectadores y sin coste por espectador** (R2 no cobra la salida de datos). Lleva unos segundos de retraso, como YouTube.

- El servidor de ContentStudios firma URLs de subida de un solo archivo y con caducidad (`/api/live-switch/stream`, acción `hls-urls`, firma S3 v4 en `lib/live-switch/r2-presign.ts`, comprobada contra el SDK de AWS). Las claves de R2 nunca llegan al ordenador del realizador.
- El enlace de la sala lleva la marca «puente» (`via: "bridge"`) y `/api/live-switch/watch-token` manda a los espectadores directamente a `…/live/<carpeta>/puente.m3u8`.
- Sin R2 configurado o con un puente anterior a 1.2.0, la sala va por LiveKit como antes (nada se rompe).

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

Plan gratuito de R2: 10 GB guardados, 1 millón de escrituras y 10 millones de lecturas al mes, salida de datos gratis. Un directo sube ~7.200 archivos por hora con las dos calidades (trozo + lista cada 2 s por calidad: ≈ 139 h de directo al mes gratis; después, unos 3 céntimos por hora) y cada espectador lee ~1 archivo por segundo (de una sola calidad) (≈ 2.800 horas-espectador gratis; luego 0,36 $ por millón, y con el dominio propio la caché de Cloudflare se come casi todas).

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
| `BRIDGE_MAX_SESSIONS` | 1 local / 3 servidor | Emisiones a la vez. |
| `FFMPEG_PATH` | `bin/ffmpeg` o el del sistema | Ruta a FFmpeg. |

## API (la usa `lib/live-switch/bridge.ts`)

| Método | Ruta | Qué hace |
| --- | --- | --- |
| `GET` | `/health` | Versión, si hay FFmpeg, codificador, modo, si pide clave y si está ocupado. |
| `POST` | `/streams` | `{ urls: string[], preset: "720p30" \| "1080p30" \| "1080p60" }` → sesión + `secret`. |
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
