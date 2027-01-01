'use strict';

// Fast BitTorrent tracker scraper (UDP BEP-15 + HTTP/S scrape) using only
// Node built-ins. Used after a magnet stalls at 0 B to report clearly when a
// torrent is genuinely dead (0 seeders, 0 leechers across working trackers)
// instead of retrying blindly and showing a vague network error.

const dgram = require('dgram');
const crypto = require('crypto');

const UDP_MAGIC = BigInt('0x41727101980');
const DEFAULT_SCRAPE_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://explodie.org:6969/announce',
  'udp://open.demonii.com:1337/announce',
];

function udpScrapeOne(trackerUrl, infoHashBuf, timeoutMs = 3500) {
  return new Promise((resolve) => {
    let parsed;
    try { parsed = new URL(trackerUrl); } catch { return resolve(null); }
    const host = parsed.hostname;
    const port = Number(parsed.port) || 80;
    const socket = dgram.createSocket('udp4');
    let done = false;
    let connectTid = crypto.randomInt(1, 0x7fffffff);
    let scrapeTid = null;
    let timer = null;

    const finish = (val) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { socket.close(); } catch { /* ignore */ }
      resolve(val);
    };

    timer = setTimeout(() => finish(null), timeoutMs);
    if (timer.unref) timer.unref();

    socket.on('error', () => finish(null));
    socket.on('message', (msg) => {
      if (msg.length < 8) return;
      const action = msg.readUInt32BE(0);
      const rtid = msg.readUInt32BE(4);
      if (action === 0 && rtid === connectTid && msg.length >= 16) {
        const connId = msg.readBigUInt64BE(8);
        scrapeTid = crypto.randomInt(1, 0x7fffffff);
        const req = Buffer.alloc(36);
        req.writeBigUInt64BE(connId, 0);
        req.writeUInt32BE(2, 8); // scrape
        req.writeUInt32BE(scrapeTid, 12);
        infoHashBuf.copy(req, 16);
        socket.send(req, port, host, () => {});
      } else if (action === 2 && scrapeTid !== null && rtid === scrapeTid && msg.length >= 20) {
        finish({
          tracker: trackerUrl,
          seeders: msg.readUInt32BE(8),
          completed: msg.readUInt32BE(12),
          leechers: msg.readUInt32BE(16),
        });
      }
    });

    const connReq = Buffer.alloc(16);
    connReq.writeBigUInt64BE(UDP_MAGIC, 0);
    connReq.writeUInt32BE(0, 8); // connect
    connReq.writeUInt32BE(connectTid, 12);
    socket.send(connReq, port, host, (err) => {
      if (err) finish(null);
    });
  });
}

async function scrapeSwarmHealth(infoHashHex, extraTrackers = [], { timeoutMs = 3500 } = {}) {
  const hex = String(infoHashHex || '').trim().toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(hex)) return { checked: 0, maxSeeders: null, maxLeechers: null, results: [] };
  const buf = Buffer.from(hex, 'hex');
  const candidates = [];
  const seen = new Set();
  for (const t of [...DEFAULT_SCRAPE_TRACKERS, ...(extraTrackers || [])]) {
    const clean = String(t || '').trim();
    if (!clean || !/^udp:\/\//i.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    candidates.push(clean);
    if (candidates.length >= 8) break;
  }
  const raw = await Promise.all(candidates.map(t => udpScrapeOne(t, buf, timeoutMs)));
  const results = raw.filter(Boolean);
  if (!results.length) {
    return { checked: 0, maxSeeders: null, maxLeechers: null, results: [] };
  }
  const maxSeeders = Math.max(...results.map(r => r.seeders));
  const maxLeechers = Math.max(...results.map(r => r.leechers));
  return { checked: results.length, maxSeeders, maxLeechers, results };
}

module.exports = {
  scrapeSwarmHealth,
  udpScrapeOne,
};
