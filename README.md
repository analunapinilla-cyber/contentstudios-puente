# ContentStudios · Puente de emisión

Programa gratuito para **emitir en directo desde Realización de [ContentStudios](https://contentstudios.app)** a YouTube, Twitch, LinkedIn o cualquier servidor RTMP, con tu propia conexión, como vMix. Desde la 1.1.0 también lleva la **sala propia de ContentStudios** sin límite de espectadores. También recibe **cámaras de red** (drones, codificadores, cámaras IP por RTMP, SRT o RTSP) usa las **tarjetas SDI y HDMI** de Blackmagic para meter cámaras y sacar el programa, trabaja con **NDI** y mueve **cámaras robotizadas** de la red (VISCA y Panasonic). Si se corta internet, vuelve a conectar solo. No hay que instalar nada más: lleva dentro FFmpeg y todo lo necesario. Solo las tarjetas SDI y NDI piden aparte su programa gratuito: Desktop Video y NDI.

## Descargar

| Sistema | Descarga |
| --- | --- |
| Windows 10/11 (64 bits) | [ContentStudios-Puente-Windows.zip](https://github.com/analunapinilla-cyber/contentstudios-puente/releases/latest/download/ContentStudios-Puente-Windows.zip) |
| Mac con chip Apple (M1, M2, M3, M4…) | [ContentStudios-Puente-Mac-Apple.zip](https://github.com/analunapinilla-cyber/contentstudios-puente/releases/latest/download/ContentStudios-Puente-Mac-Apple.zip) |
| Mac con Intel | [ContentStudios-Puente-Mac-Intel.zip](https://github.com/analunapinilla-cyber/contentstudios-puente/releases/latest/download/ContentStudios-Puente-Mac-Intel.zip) |

## Cómo se usa

1. Descomprime el `.zip`.
2. Ábrelo con doble clic: **`ContentStudios Puente.exe`** en Windows o **`abrir-puente.command`** en Mac. Déjalo abierto mientras emites.
3. En ContentStudios › Realización › **emitir** › **Desde este ordenador**, la ventana lo detecta sola (punto verde). Añade YouTube, Twitch, LinkedIn o un RTMP con su clave y pulsa **empezar a emitir**.

La primera vez Windows («Windows protegió su PC» › Más información › Ejecutar de todas formas) o macOS («desarrollador no identificado» › Ajustes del Sistema › Privacidad y seguridad › Abrir igualmente) avisan porque el programa aún no lleva firma de pago. El `LEEME.txt` de cada paquete lo explica paso a paso.

## Privacidad

El puente solo escucha en tu propio ordenador (`127.0.0.1`) y solo atiende a la web de ContentStudios. Tus claves de emisión van directas a cada plataforma: no se guardan en ningún sitio.

## Código

Este repositorio contiene todo el código del puente (`server.mjs` y `lib.mjs`, sin dependencias, y `sdi/`, que habla con las tarjetas). Cada cambio en `main` fabrica los instaladores, los abre en Windows y en Mac de verdad (Apple e Intel) y, si van bien, los publica. Cómo funciona por dentro, el modo servidor (Docker) y la API: [docs/DESARROLLO.md](docs/DESARROLLO.md).

## Licencias

Incluye FFmpeg (GPL-3.0) sin modificar y el motor Bun (MIT). Ver [LICENCIAS.txt](LICENCIAS.txt) y [GPL-3.0.txt](GPL-3.0.txt).
