# Recording Router as a Linux container: a separate image from the logger (no media code, no RTP ports).
# Build from the repository root:   docker build -f router/Dockerfile -t siprec-router .
# Run: see router/docker-compose.yml. Use host networking on a Linux host — the router chooses the recording
# group by the caller's source address, which bridge / Docker Desktop NAT would hide.
FROM node:24.11.1-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

COPY router/docker/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

COPY common/ ./common/
COPY router/index.js ./router/index.js
COPY router/lib/ ./router/lib/

# /data holds router.json, the cached placement view and drain.flag — mount a volume here
VOLUME ["/data"]
USER node
CMD ["node", "router/index.js", "--config", "/data/router.json"]
