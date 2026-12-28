#!/usr/bin/env bash
# Abre el puente ya empaquetado y comprueba lo principal en ese sistema: arranca, comprime, recibe SRT y RTMP, mira las
# tarjetas y NDI, mueve una cámara de mentira y emite a 25 imágenes por segundo, también después de que se caiga el destino.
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
VERSION=$(sed -n 's/.*"version": "\([^"]*\)".*/\1/p' "$(dirname "$0")/../package.json")
grep -q "\"version\":\"$VERSION\"" ../salud.json || fail "la versión no es la $VERSION"
grep -q '"ptz":true' ../salud.json || fail "sin cámaras robotizadas"
curl -fs -H "$ORIGIN" "$URL/ndi" | tee ../ndi.json; echo
grep -q '"runtime":' ../ndi.json || fail "la búsqueda de NDI"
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
# Una cámara robotizada que contesta: se encuentra, se mueve y va a una posición.
node "$(dirname "$0")/camara-de-mentira.mjs" 5678 > ../camara.log &
CAMERA=$!
for _ in $(seq 30); do grep -q lista ../camara.log && break; sleep 1; done
ptz() { curl -fs -H "$ORIGIN" -d "{\"host\":\"127.0.0.1\",\"protocol\":\"visca-tcp\",\"port\":5678,$1}" "$URL/ptz" >/dev/null || { cat ../camara.log; fail "la cámara robotizada no obedece ($1)"; }; }
ptz '"do":"move","pan":0.5,"tilt":0,"zoom":0'
sleep 2 # sin más órdenes, se para sola
ptz '"do":"go","slot":2'
sleep 1
kill $CAMERA 2>/dev/null
cat ../camara.log
grep -q '810106010c.*0203ff' ../camara.log || fail "se pierde la primera orden de movimiento"
grep -q '8101043f0202ff' ../camara.log || fail "no llega la orden de ir a la posición"
grep -q '81010601.*0303ff' ../camara.log || fail "la cámara no se para sola"
# Emite a 25 imágenes por segundo. El destino se cae a mitad y vuelve: tiene que volver a conectar solo.
listen() { ./ffmpeg -hide_banner -loglevel error -y -listen 1 -timeout 25 -i "rtmp://127.0.0.1:19350/live/clave" -t "$2" -c copy "../$1.mp4" < /dev/null > "../$1.log" 2>&1; }
listen antes 34 & # más de los 20 s del principio: antes, un rechazo es una clave mala
FIRST=$!
sleep 2
./ffmpeg -hide_banner -loglevel error -y -f lavfi -i testsrc2=s=1280x720:r=25 -f lavfi -i sine=r=48000 -t 100 -c:v libx264 -preset ultrafast -g 25 -pix_fmt yuv420p -c:a aac -f matroska ../programa.mkv < /dev/null
curl -fs -H "$ORIGIN" -H "Content-Type: application/json" -d '{"urls":["rtmp://127.0.0.1:19350/live/clave"],"preset":"720p25"}' "$URL/streams" > ../sesion.json || fail "no empieza a emitir"
field() { sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p" ../sesion.json; }
ID=$(field id); SECRET=$(field secret)
split -b $(($(wc -c < ../programa.mkv) / 200)) -a 4 ../programa.mkv ../trozo. # medio segundo cada uno, como los manda la app
( n=0; for part in ../trozo.*; do curl -fs -X PUT -H "$ORIGIN" -H "X-Stream-Token: $SECRET" --data-binary "@$part" "$URL/streams/$ID/chunks/$n" >/dev/null; n=$((n + 1)); sleep 0.45; done ) &
wait $FIRST
sleep 2
listen despues 4
for name in antes despues; do
  size=$(cat "../$name.mp4" 2>/dev/null | wc -c | tr -d ' ')
  echo "emisión, $name del corte: $size bytes"
  [ "$size" -gt 200000 ] || { cat "../$name.log"; curl -s -H "$ORIGIN" -H "X-Stream-Token: $SECRET" "$URL/streams/$ID"; fail "la emisión no llega ($name del corte)"; }
done
{ ./ffmpeg -hide_banner -i ../despues.mp4 2>&1 || true; } | grep ' 25 fps' || fail "no sale a 25 imágenes por segundo"
curl -fs -X DELETE -H "$ORIGIN" -H "X-Stream-Token: $SECRET" "$URL/streams/$ID" >/dev/null || fail "no se puede parar"
echo "Todo bien"
