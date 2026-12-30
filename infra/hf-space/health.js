'use strict';

// Minimal HTTP server on :7860 so Hugging Face Docker Spaces marks the
// conversion worker container healthy and keeps it running on the free tier.

const http = require('http');

const port = Number(process.env.PORT) || 7860;
const startedAt = Date.now();

const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({
    ok: true,
    service: 'mewpocket-hf-worker',
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
  }));
});

server.listen(port, '0.0.0.0', () => {
  console.log(`[hf-space] health server listening on :${port}`);
});
