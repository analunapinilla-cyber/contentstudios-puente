#!/usr/bin/env bash
# Abre el puente ya empaquetado y comprueba lo principal en ese sistema: arranca, comprime, recibe SRT y RTMP, y mira las tarjetas.
# Uso, dentro de la carpeta descomprimida:  bash probar.sh ./contentstudios-puente
set -uo pipefail
ORIGIN="Origin: http://localhost:3000"
URL="http://127.0.0.1:8789"
"$1" > ../puente.log 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null' EXIT
fail() { echo "FALLO: $1"; cat ../puente.log; exit 1; }
for _ in $(seq 40); do curl -fs "$URL/health" > ../salud.json && break; sleep 1; done
cat ../salud.json; echo
grep -q '"ffmpeg":true' ../salud.json || fail "no arranca o no encuentra FFmpeg"
grep -q '"cards":true' ../salud.json || fail "no encuentra el programa de las tarjetas"
curl -fs -H "$ORIGIN" "$URL/cards" | tee ../tarjetas.json; echo
grep -q '"cards":\[' ../tarjetas.json || fail "la lista de tarjetas"
curl -fs -H "$ORIGIN" "$URL/inputs" | tee ../entradas.json; echo
grep -q '"srt":true' ../entradas.json || fail "sin SRT"
receive() { # $1 = protocolo, $2 = formato, $3 = dirección
  curl -sN --max-time 14 -H "$ORIGIN" -d "{\"mode\":\"listen\",\"protocol\":\"$1\",\"slot\":0}" "$URL/inputs" -o "../$1.mp4" &
  local watcher=$!
  sleep 3
  ./ffmpeg -hide_banner -loglevel error -re -f lavfi -i testsrc2=s=1280x720:r=30 -f lavfi -i sine=r=48000 -t 7 \
    -c:v libx264 -preset ultrafast -g 30 -pix_fmt yuv420p -c:a aac -f "$2" "$3" || true
  wait $watcher
  local size; size=$(wc -c < "../$1.mp4" | tr -d ' ')
  echo "$1: $size bytes"
  [ "$size" -gt 200000 ] || fail "$1 no llega"
}
receive srt mpegts "srt://127.0.0.1:9000"
receive rtmp flv "rtmp://127.0.0.1:1935/live/camara"
echo "Todo bien"
