#!/usr/bin/env bash
# Crea los paquetes de un solo clic del puente de emisión (sin Node ni FFmpeg que instalar aparte):
#   bridge/dist/ContentStudios-Puente-Windows.zip
#   bridge/dist/ContentStudios-Puente-Mac-Apple.zip   (M1, M2, M3, M4…)
#   bridge/dist/ContentStudios-Puente-Mac-Intel.zip
# Uso (desde la raíz del repositorio, en Linux o Mac):  npm run bridge:installers
# Necesita: Node (para npx), Python con pip, curl, gunzip, tar con xz y zip. El puente se compila con Bun en un solo
# ejecutable, y el programa de las tarjetas SDI (bridge/sdi) con Zig, que saca los tres sistemas desde cualquiera.
set -euo pipefail

BUN_VERSION="1.5.0"
FFMPEG_TAG="b6.1.1" # Windows: compilaciones estáticas de https://github.com/eugeneware/ffmpeg-static
FFMPEG_MAC="7.1.4-3" # Mac: https://github.com/jellyfin/jellyfin-ffmpeg, que sí trae SRT (la de arriba no, en Mac)
ZIG_VERSION="0.17.1"
HERE="$(cd "$(dirname "$0")" && pwd)"
BRIDGE="$(dirname "$HERE")"
DIST="$BRIDGE/dist"
CACHE="$DIST/.cache"
FOLDER="ContentStudios Puente"
mkdir -p "$CACHE"

# Huellas (SHA-256) de cada descarga: si alguien cambia el archivo en su origen, no se fabrica el instalador.
# Al subir FFMPEG_TAG o FFMPEG_MAC hay que poner las nuevas (sha256sum del archivo descargado).
ffmpeg_hash() {
  case "$1" in
    win32-x64) echo 8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77 ;;
    macarm64) echo 99d689816a41075574928a0b3059101fd454fc58f465c99105a73b5c415ac86d ;;
    mac64) echo 943f78e94d2760d3925fc0d9cc15f8329b11dbcdae7b0fd0d225b64e5a1aae29 ;;
  esac
}
download_checked() { # $1 = dirección, $2 = archivo, $3 = huella esperada
  curl -fsSL "$1" -o "$2"
  local got
  got="$( (sha256sum "$2" 2>/dev/null || shasum -a 256 "$2") | cut -d' ' -f1)"
  if [ -z "$3" ] || [ "$got" != "$3" ]; then
    rm -f "$2"
    echo "La descarga de FFmpeg no es la esperada ($1). No se sigue." >&2
    return 1
  fi
}

ffmpeg_for() { # $1 = win32-x64, macarm64 o mac64
  local file="$CACHE/ffmpeg-$1" pack="$CACHE/ffmpeg-$1.descarga"
  if [ ! -s "$file" ]; then
    echo "· descargando FFmpeg $1" >&2 # por stderr: stdout es la ruta que devuelve esta función
    if [ "$1" = "win32-x64" ]; then
      download_checked "https://github.com/eugeneware/ffmpeg-static/releases/download/$FFMPEG_TAG/ffmpeg-$1.gz" "$pack" "$(ffmpeg_hash "$1")" || exit 1
      gunzip < "$pack" > "$file"
    else
      download_checked "https://github.com/jellyfin/jellyfin-ffmpeg/releases/download/v$FFMPEG_MAC/jellyfin-ffmpeg_${FFMPEG_MAC}_portable_$1-gpl.tar.xz" "$pack" "$(ffmpeg_hash "$1")" || exit 1
      tar -xJOf "$pack" ffmpeg > "$file"
    fi
    rm -f "$pack"
  fi
  echo "$file"
}

sdi_for() { # $1 = destino de Zig, $2 = archivo de salida
  [ -d "$CACHE/zig/ziglang" ] || python3 -m pip install --quiet --break-system-packages --target "$CACHE/zig" "ziglang==$ZIG_VERSION"
  local libs=""
  case "$1" in *windows*) libs="-lole32 -loleaut32 -lshell32" ;; esac
  # shellcheck disable=SC2086
  PYTHONPATH="$CACHE/zig" python3 -m ziglang c++ -std=c++17 -O2 -s -target "$1" "$BRIDGE/sdi/sdi.cpp" -o "$2" $libs
}

package() { # $1 = destino de Bun, $2 = plataforma FFmpeg, $3 = nombre del zip, $4 = windows|mac, $5 = destino de Zig
  local work="$DIST/work-$3"
  rm -rf "$work" && mkdir -p "$work/$FOLDER"
  local out="$work/$FOLDER"
  echo "· compilando $3"
  if [ "$4" = "windows" ]; then
    npx --yes "bun@$BUN_VERSION" build "$BRIDGE/server.mjs" --compile --minify --target="$1" --outfile "$out/$FOLDER.exe" >/dev/null
    cp "$(ffmpeg_for "$2")" "$out/ffmpeg.exe"
    sdi_for "$5" "$out/sdi.exe"
    sed 's/$/\r/' "$HERE/LEEME-windows.txt" > "$out/LEEME.txt"
    sed 's/$/\r/' "$HERE/LICENCIAS.txt" > "$out/LICENCIAS.txt"
    sed 's/$/\r/' "$HERE/GPL-3.0.txt" > "$out/GPL-3.0.txt"
  else
    npx --yes "bun@$BUN_VERSION" build "$BRIDGE/server.mjs" --compile --minify --target="$1" --outfile "$out/contentstudios-puente" >/dev/null
    cp "$(ffmpeg_for "$2")" "$out/ffmpeg"
    sdi_for "$5" "$out/sdi"
    cp "$HERE/abrir-puente.command" "$out/abrir-puente.command"
    cp "$HERE/LEEME-mac.txt" "$out/LEEME.txt"
    cp "$HERE/LICENCIAS.txt" "$HERE/GPL-3.0.txt" "$out/"
    chmod +x "$out/contentstudios-puente" "$out/ffmpeg" "$out/sdi" "$out/abrir-puente.command"
  fi
  rm -f "$DIST/$3.zip"
  # zip guarda los permisos de ejecución, que el Mac necesita.
  (cd "$work" && zip -qr -9 -X "$DIST/$3.zip" "$FOLDER")
  rm -rf "$work"
  echo "  → $DIST/$3.zip ($(du -h "$DIST/$3.zip" | cut -f1))"
}

package bun-windows-x64 win32-x64 ContentStudios-Puente-Windows windows x86_64-windows-gnu
package bun-darwin-arm64 macarm64 ContentStudios-Puente-Mac-Apple mac aarch64-macos.11.0
package bun-darwin-x64 mac64 ContentStudios-Puente-Mac-Intel mac x86_64-macos.11.0
echo "Listo. Sube los tres .zip a la carpeta pública de descargas (ver bridge/README.md)."
