# Recording logger as a Linux container (an alternative to running recorder/index.js natively on Windows).
# Build from the repository root:   docker build -f recorder/Dockerfile -t siprec-logger .
# Run: see recorder/docker-compose.yml (spool volume, SIP/RTP ports, recorder.json).
FROM node:24.11.1-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

COPY recorder/docker/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

# the logger, the shared SIP / console code (common/), and the SIPREC metadata parser
COPY common/ ./common/
COPY recorder/ ./recorder/
COPY lib/payload-parser.js ./lib/payload-parser.js

# /data holds recorder.json and the spool (recordings waiting for upload) — mount a volume here
VOLUME ["/data"]
USER node
CMD ["node", "recorder/index.js", "--config", "/data/recorder.json"]
