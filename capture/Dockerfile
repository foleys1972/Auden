FROM node:20-bookworm-slim

WORKDIR /app

# Match docker-compose volume mount points so paths exist before mounts (mounts overlay these dirs).
# Without this, a mis-run container (no -v) had no /recordings or /rtpengine-tmp and the PCAP watcher bailed.
RUN mkdir -p /recordings /rtpengine-tmp/pcaps /rtpengine-tmp/metadata /rtpengine-tmp/tmp

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY app.js ./
COPY lib ./lib
COPY public ./public
COPY config/default.json ./config/

CMD ["node", "app.js"]
