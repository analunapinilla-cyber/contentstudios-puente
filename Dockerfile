# Puente en modo servidor (opción sin instalar nada en el ordenador del realizador).
FROM node:22-alpine
RUN apk add --no-cache ffmpeg
WORKDIR /app
COPY package.json lib.mjs server.mjs ./
ENV BRIDGE_HOST=0.0.0.0 BRIDGE_PORT=8789
EXPOSE 8789
USER node
CMD ["node", "server.mjs"]
