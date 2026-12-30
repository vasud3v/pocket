'use strict';

// Magnet link tests: URL parsing, masking, the WebTorrent source adapter (with
// an injected fake client), and one worker run that uploads a magnet source.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const { openMagnetSource, parseMagnet, isMagnetUrl, magnetTitle, maskMagnet, mimeForName } = require('../src/vault/magnet');

const HEX = '0123456789abcdef0123456789abcdef01234567';
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const MAGNET = `magnet:?xt=urn:btih:${HEX}&dn=My+Clip&tr=udp%3A%2F%2Ftracker.example%3A80%2Fannounce`;

function freshEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mewpocket-vault-magnet-'));
  process.env.DATA_DIR = dir;
  process.env.DISCORD_TRANSPORT = 'mock';
  process.env.SUPABASE_URL = '';
  process.env.SUPABASE_SERVICE_ROLE_KEY = '';
  process.env.VAULT_URL_SECRET = 's'.repeat(40);
  for (const mod of ['../src/config', '../src/db', '../src/dbAdapter', '../bootstrap']) {
    delete require.cache[require.resolve(mod)];
  }
  require('../bootstrap');
  const db = require('../src/db');
  const queue = require('../src/vault/queue');
  return { dir, db, queue };
}

function fakeTorrentClient(fileSpecs, { ready = true, stall = false } = {}) {
  const state = { added: null, selected: [], deselected: [], destroyed: 0, torrentDestroyed: 0 };
  class FakeTorrent extends EventEmitter {
    constructor() {
      super();
      this.ready = ready;
      this.files = fileSpecs.map(spec => ({
        name: spec.name,
        length: spec.length != null ? spec.length : spec.data.length,
        select() { state.selected.push(spec.name); },
        deselect() { state.deselected.push(spec.name); },
        createReadStream() {
          if (stall) return new Readable({ read() {} });
          return Readable.from([spec.data]);
        },
      }));
    }
    destroy() { state.torrentDestroyed += 1; }
  }
  class FakeClient {
    constructor() { this.destroyed = false; }
    on() { return this; }
    once() { return this; }
    removeListener() { return this; }
    add(url, opts) { state.added = { url, opts }; return new FakeTorrent(); }
    destroy() { this.destroyed = true; state.destroyed += 1; }
  }
  return { FakeClient, state };
}

async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

test('magnet links parse, title, and mask while other links do not', () => {
  assert.equal(isMagnetUrl(MAGNET), true);
  assert.equal(isMagnetUrl('https://example.com/a.mp4'), false);
  const parsed = parseMagnet(MAGNET);
  assert.equal(parsed.hash, HEX);
  assert.equal(parsed.name, 'My Clip');
  assert.equal(magnetTitle(MAGNET), 'My Clip');
  assert.equal(magnetTitle(`magnet:?xt=urn:btih:${HEX}`), 'Magnet 01234567');
  assert.equal(maskMagnet(MAGNET), 'magnet:?xt=urn:btih:0123456789…');
  assert.ok(!maskMagnet(MAGNET).includes('tracker.example'));

  // Base32 v1 and v2 hashes are accepted too.
  assert.equal(parseMagnet(`magnet:?xt=urn:btih:${B32}`).hash, B32);
  assert.equal(parseMagnet(`magnet:?xt=urn:btmh:1220${HEX}${'ab'.repeat(12)}`).xt.startsWith('urn:btmh:1220'), true);

  // Bad shapes are rejected.
  assert.equal(parseMagnet('https://example.com/a.mp4'), null);
  assert.equal(parseMagnet('magnet:?dn=no-hash'), null);
  assert.equal(parseMagnet('magnet:?xt=urn:btih:xyz'), null);
  assert.equal(parseMagnet(''), null);
  assert.equal(mimeForName('clip.mp4'), 'video/mp4');
  assert.equal(mimeForName('clip.unknown'), 'application/octet-stream');
});

test('magnet source picks the largest file, streams it, and cleans up', async () => {
  const big = Buffer.from('video-bytes-here');
  const small = Buffer.from('readme');
  const { FakeClient, state } = fakeTorrentClient([
    { name: 'folder/readme.txt', data: small },
    { name: 'folder/clip.mp4', data: big },
  ]);
  const src = await openMagnetSource({ url: MAGNET, maxBytes: 1000, WebTorrent: FakeClient, idleMs: 500, totalMs: 5000 });
  assert.equal(src.mode, 'stream');
  assert.equal(src.totalSize, big.length);
  assert.equal(src.filename, 'clip.mp4');
  assert.equal(src.mime, 'video/mp4');
  assert.equal(state.added.opts.deselect, true);
  assert.deepEqual(state.selected, ['folder/clip.mp4']);
  assert.deepEqual(state.deselected, ['folder/readme.txt']);
  const buf = await collect(src.stream);
  assert.deepEqual(buf, big);
  assert.equal(state.torrentDestroyed, 1);
  assert.equal(state.destroyed, 1);
});

test('magnet source honours a preferred file name and the size limit', async () => {
  const first = Buffer.from('aaaa');
  const second = Buffer.from('bbbbbbbbbb');
  const { FakeClient } = fakeTorrentClient([
    { name: 'a.bin', data: first },
    { name: 'b.bin', data: second },
  ]);
  const named = await openMagnetSource({
    url: MAGNET, maxBytes: 1000, WebTorrent: FakeClient, preferredName: 'a.bin', idleMs: 500, totalMs: 5000,
  });
  assert.equal(named.filename, 'a.bin');
  assert.equal(named.totalSize, first.length);
  named.close();

  const { FakeClient: Client2 } = fakeTorrentClient([{ name: 'a.bin', data: second }]);
  await assert.rejects(
    openMagnetSource({ url: MAGNET, maxBytes: 4, WebTorrent: Client2, idleMs: 500, totalMs: 5000 }),
    err => err.code === 'too_large',
  );
});

test('magnet source fails cleanly on metadata timeout, abort, and stalled peers', async () => {
  const { FakeClient: NeverReady } = fakeTorrentClient([{ name: 'a.bin', data: Buffer.from('x') }], { ready: false });
  await assert.rejects(
    openMagnetSource({ url: MAGNET, WebTorrent: NeverReady, metadataMs: 30, idleMs: 500, totalMs: 1000 }),
    err => err.code === 'source_unavailable' && err.retryable === true,
  );

  const controller = new AbortController();
  controller.abort();
  const { FakeClient: AbortClient } = fakeTorrentClient([{ name: 'a.bin', data: Buffer.from('x') }]);
  await assert.rejects(
    openMagnetSource({ url: MAGNET, WebTorrent: AbortClient, signal: controller.signal, idleMs: 500, totalMs: 1000 }),
    err => err.code === 'cancelled',
  );

  const { FakeClient: StallClient, state } = fakeTorrentClient([{ name: 'a.bin', data: Buffer.from('x') }], { stall: true });
  const src = await openMagnetSource({ url: MAGNET, WebTorrent: StallClient, idleMs: 40, totalMs: 1000 });
  await assert.rejects(collect(src.stream), err => err.code === 'source_unavailable');
  assert.equal(state.destroyed, 1);
});

test('magnet parser supports v1 hex, v1 base32, v2 btmh, hybrid, trackers, and webseeds', () => {
  const { parseMagnet, isTorrentUrl, mergeTrackers } = require('../src/vault/magnet');

  // v1 base32
  const b32 = parseMagnet('magnet:?xt=urn:btih:ORSXG5A3ON2XI4DPNFXGOZTPNVSXIY3P&dn=Clip');
  assert.ok(b32 && b32.name === 'Clip' && b32.hash === 'orsxg5a3on2xi4dpnfxgoztpnvsxiy3p');

  // v2 btmh
  const v2Hash = 'a'.repeat(64);
  const v2 = parseMagnet(`magnet:?xt=urn:btmh:1220${v2Hash}&dn=V2File`);
  assert.ok(v2 && v2.xt === `urn:btmh:1220${v2Hash}` && v2.name === 'V2File');

  // Hybrid v1 + v2 prefers v1 btih for widest peer support
  const v1Hex = '0123456789abcdef0123456789abcdef01234567';
  const hybrid = parseMagnet(`magnet:?xt=urn:btmh:1220${v2Hash}&xt=urn:btih:${v1Hex}&tr=udp%3A%2F%2Fcustom.tracker%3A6969%2Fannounce&ws=https%3A%2F%2Fcdn.example.com%2Ffile.mp4`);
  assert.equal(hybrid.xt, `urn:btih:${v1Hex}`);
  assert.equal(hybrid.allXt.length, 2);
  assert.deepEqual(hybrid.trackers, ['udp://custom.tracker:6969/announce']);
  assert.deepEqual(hybrid.webSeeds, ['https://cdn.example.com/file.mp4']);

  const merged = mergeTrackers(hybrid.trackers, ['udp://custom.tracker:6969/announce', 'https://default.tracker/announce']);
  assert.deepEqual(merged, ['udp://custom.tracker:6969/announce', 'https://default.tracker/announce']);

  assert.equal(isTorrentUrl('https://example.com/downloads/movie.torrent'), true);
  assert.equal(isTorrentUrl('https://example.com/downloads/movie.torrent?token=123'), true);
  assert.equal(isTorrentUrl('https://example.com/downloads/movie.mp4'), false);
});

test('torrentBufferToMagnet extracts info-hash, name, and trackers from bencoded .torrent', () => {
  const crypto = require('crypto');
  const { torrentBufferToMagnet } = require('../src/vault/magnet');
  const bstr = (s) => `${Buffer.byteLength(s)}:${s}`;
  const infoRaw = `d${bstr('length')}i1234e${bstr('name')}${bstr('demo.mp4')}${bstr('piece length')}i16384e${bstr('pieces')}${bstr('01234567890123456789')}e`;
  const torrent = Buffer.from(`d${bstr('announce')}${bstr('udp://tracker.example:1337/announce')}${bstr('announce-list')}ll${bstr('https://t2.example/announce')}ee${bstr('info')}${infoRaw}e`, 'binary');
  const expectedHash = crypto.createHash('sha1').update(Buffer.from(infoRaw, 'binary')).digest('hex');

  const res = torrentBufferToMagnet(torrent);
  assert.ok(res);
  assert.equal(res.hash, expectedHash);
  assert.equal(res.name, 'demo.mp4');
  assert.deepEqual(res.trackers, ['udp://tracker.example:1337/announce', 'https://t2.example/announce']);
  assert.ok(res.url.startsWith(`magnet:?xt=urn:btih:${expectedHash}`));
  assert.equal(torrentBufferToMagnet(Buffer.from('not a torrent')), null);
});

test('smart junk filter blocks dangerous extensions, skips samples/promo, and dedupes names', () => {
  const { filterTorrentFiles, deduplicateFilenames } = require('../src/vault/magnet');
  const files = [
    { name: 'Season 1/Ep1/movie.mkv', length: 900 * 1024 * 1024 },
    { name: 'Season 1/Ep1/sample.mkv', length: 12 * 1024 * 1024 },
    { name: 'RARBG_DO_NOT_MIRROR.exe', length: 2 * 1024 * 1024 },
    { name: 'RARBG.mp4', length: 1 * 1024 * 1024 },
    { name: 'readme.nfo', length: 4096 },
    { name: 'Thumbs.db', length: 8192 },
    { name: 'Season 1/Ep1/cover.jpg', length: 250 * 1024 },
    { name: 'Season 1/Ep2/cover.jpg', length: 260 * 1024 },
  ];

  const clean = filterTorrentFiles(files);
  assert.deepEqual(
    clean.map(f => f.name),
    ['Season 1/Ep1/movie.mkv', 'Season 1/Ep1/cover.jpg', 'Season 1/Ep2/cover.jpg']
  );

  // Blocked executables alone must never pass filterTorrentFiles.
  assert.deepEqual(filterTorrentFiles([{ name: 'setup.exe', length: 100000 }]), []);

  // Nested duplicate basenames get collision suffixes.
  const deduped = deduplicateFilenames(clean.slice(1));
  assert.deepEqual(deduped.map(x => x.filename), ['cover.jpg', 'cover-2.jpg']);
});

test('worker uploads a magnet transfer and keeps the title from the link', async () => {
  const { db, queue } = freshEnv();
  db.createUser('alice', 'alice@example.com', 'x', 'owner-a');
  const created = await queue.enqueueTransfer({ owner: 'owner-a', url: MAGNET });
  assert.equal(created.item.title, 'My Clip');

  const body = Buffer.from('magnet payload bytes');
  const chunks = [body.subarray(0, 7), body.subarray(7)];
  const fakeSource = {
    mode: 'stream', totalSize: body.length, mime: 'video/mp4', filename: 'clip.mp4',
    stream: (async function* () { for (const chunk of chunks) yield chunk; })(),
    close() {},
  };
  let openedOpts = null;
  const received = [];
  const fake = {
    aborted: 0, uploads: 0,
    async createMultipart(key, { mime }) {
      fake.uploads += 1;
      return {
        account: {
          id: 'acct-fake',
          presignPart: (k, u, n) => `http://fake.local/part/${n}`,
          complete: async (k, u, parts) => ({ etag: 'done', parts }),
          abort: async () => { fake.aborted += 1; },
        },
        uploadId: `u-${fake.uploads}`,
      };
    },
  };
  const putImpl = async (url, init) => {
    const n = Number(/\/part\/(\d+)/.exec(url)[1]);
    received[n] = Buffer.from(init.body);
    return { ok: true, status: 200, headers: { get: name => (name.toLowerCase() === 'etag' ? `"p${n}"` : null) } };
  };
  try {
    const { runVaultWorkerOnce } = require('../src/vault/worker');
    const result = await runVaultWorkerOnce({
      workerId: 'w1', storage: { hf: fake }, putImpl,
      openMagnet: async (opts) => { openedOpts = opts; return fakeSource; },
      partSize: 8, partConcurrency: 1,
    });
    assert.equal(result.status, 'done');
    assert.ok(openedOpts && openedOpts.url === MAGNET);
    assert.equal(openedOpts.preferredName, null);

    const transfer = db.vaultGetTransferById(created.transfer.id);
    assert.equal(transfer.state, 'done');
    const item = db.vaultGetItem(created.item.id, 'owner-a');
    assert.equal(item.status, 'ready');
    assert.equal(item.title, 'My Clip');
    assert.equal(Number(item.total_bytes), body.length);
    const file = db.getFile(result.file.name);
    assert.equal(file.visibility, 'private');
    assert.equal(file.mime, 'video/mp4');

    const rebuilt = Buffer.concat(received.slice(1).filter(Boolean));
    assert.deepEqual(rebuilt, body);
    const usageRow = db.vaultUsage('owner-a', created.periodKey);
    assert.equal(Number(usageRow.fetched_bytes), body.length);
    assert.equal(Number(usageRow.reserved_bytes), 0);
  } finally {
    db.closeDb();
  }
});
