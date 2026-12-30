---
title: MewPocket Conversion Worker
emoji: "🎬"
colorFrom: purple
colorTo: indigo
sdk: docker
app_port: 7860
---

FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy package manifests first for layer caching.
COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

ENV NODE_ENV=production \
    NODE_MODE=worker \
    DERIVATIVE_CONCURRENCY=1 \
    WORKER_SWEEP_SECONDS=20 \
    PORT=7860

EXPOSE 7860

# Start HF Space HTTP health endpoint on :7860 alongside worker.js
CMD ["sh", "-c", "node infra/hf-space/health.js & exec node worker.js"]
