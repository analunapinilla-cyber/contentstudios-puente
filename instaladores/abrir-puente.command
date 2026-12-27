#!/bin/bash
# ContentStudios · puente de emisión. Doble clic para abrirlo; deja esta ventana abierta mientras emites.
cd "$(dirname "$0")" || exit 1
# Los archivos descargados llevan la marca de «cuarentena» de macOS: se quita solo en esta carpeta
# para que el puente y FFmpeg puedan arrancar (ya has dado permiso al abrir este archivo).
xattr -dr com.apple.quarantine . 2>/dev/null
chmod +x ./contentstudios-puente ./ffmpeg ./sdi 2>/dev/null
clear
./contentstudios-puente
echo
echo "El puente se ha cerrado. Pulsa Intro para cerrar esta ventana."
read -r
