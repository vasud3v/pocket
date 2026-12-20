'use strict';

// Seek-bar hover storyboards: the generator must produce 5x5 sprite sheets
// without downloading the source when the host serves byte ranges, split long
// videos into several 5x5 sheets, serve each sheet by index, and prune sheets
// whose video row is gone. This drives the real ffmpeg pipeline against a
// range-capable HTTP server.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-sb-test-'));
process.env.DATA_DIR = DATA_DIR;

const hasFfmpeg = (() => {
  try { return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0; }
  catch { return false; }
})();

const wait = ms => new Promise(r => setTimeout(r, ms));

function makeClip(file, args) {
  const made = spawnSync('ffmpeg', ['-y', '-v', 'error', ...args, '-c:v', 'libx264', '-preset', 'ultrafast',
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file], { stdio: 'ignore' });
  assert.equal(made.status, 0, 'test clip was generated');
}

function serveFiles(map) {
  const server = http.createServer((req, res) => {
    const file = map[req.url.replace(/^\//, '')];
    if (!file) { res.writeHead(404); res.end(); return; }
    const size = fs.statSync(file).size;
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      let start = m && m[1] ? Number(m[1]) : 0;
      let end = m && m[2] ? Number(m[2]) : size - 1;
      if (start >= size) { res.writeHead(416); res.end(); return; }
      end = Math.min(end, size - 1);
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': 'video/mp4',
      });
      fs.createReadStream(file, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { 'Content-Length': size, 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function fakeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    ended: false,
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; this.ended = true; return this; },
    type() { return this; },
    send(value) { this.body = value; this.ended = true; return this; },
    end(value) { if (value !== undefined) this.body = value; this.ended = true; return this; },
  };
}

async function waitForMeta(storyboard, name) {
  for (let i = 0; i < 300; i++) {
    const res = fakeRes();
    await storyboard.handleMeta({ params: { name } }, res);
    if (res.statusCode === 200) return res.body;
    if (res.statusCode === 404) return null;
    await wait(100);
  }
  return null;
}

async function fetchSheet(storyboard, name, index) {
  const res = fakeRes();
  await storyboard.handleSheet({ params: { name }, headers: {}, query: { i: String(index) } }, res);
  return res;
}

test('5x5 storyboard sheets are generated over byte ranges and pruned when orphaned', { skip: !hasFfmpeg }, async t => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-sb-src-'));
  const shortVideo = path.join(workDir, 'source.mp4');
  const longVideo = path.join(workDir, 'multi.mp4');
  // 40 s clip at 30 fps with a 2 s GOP (the shape a converted preview has).
  makeClip(shortVideo, ['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30', '-t', '40', '-g', '60']);
  // 500 s clip -> more than 7 minutes, so the layout must split into two 5x5 sheets.
  makeClip(longVideo, ['-f', 'lavfi', '-i', 'color=c=navy:s=160x90:r=10', '-t', '500', '-g', '30']);

  const server = await serveFiles({ 'source.mp4': shortVideo, 'multi.mp4': longVideo });
  t.after(() => { server.close(); fs.rmSync(workDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;

  // Wire the generator to the test server instead of real storage.
  const rows = new Map();
  const addRow = (name, sourceFile) => rows.set(name, {
    name, mime: 'video/mp4', original_name: name,
    storage: 'hf', account_id: 'test', object_key: 'f/aa/bb/' + name,
    preview_status: 'skipped', expires_at: Date.now() + 60 * 60 * 1000,
    sourceFile,
  });
  addRow('sbtest1.mp4', 'source.mp4');
  addRow('sbtest2.mp4', 'multi.mp4');
  const storage = require('../src/storage');
  storage.getStorage = () => ({
    resolveRequest: async row => ({ url: `${base}/${row.sourceFile}`, headers: {} }),
  });
  const db = require('../src/dbAdapter');
  const mediaCache = require('../src/mediaCache');
  mediaCache.getRow = async name => rows.get(name) || null;
  db.getFile = async name => rows.get(name) || null;

  const storyboard = require('../src/storyboard');
  storyboard.__reset();

  // ---- one 5x5 sheet for a short clip ----
  assert.equal(await storyboard.warm('sbtest1.mp4'), 'scheduled', 'warm() scheduled the sheet');
  const meta = await waitForMeta(storyboard, 'sbtest1.mp4');
  assert.ok(meta, 'meta became ready');
  assert.equal(meta.ready, true);
  const layout = storyboard.layoutFor(40);
  assert.equal(layout.cols, 5);
  assert.equal(layout.rows, 5);
  assert.equal(layout.sheetCount, 1);
  assert.equal(layout.count, 25);
  assert.equal(meta.cols, 5);
  assert.equal(meta.rows, 5);
  assert.equal(meta.count, 25);
  assert.equal(meta.sheetCount, 1);
  assert.equal(meta.sheets.length, 1);
  assert.equal(meta.tileW, storyboard.TILE_W);
  assert.equal(meta.tileH, storyboard.TILE_H);
  assert.ok(meta.interval > 0);
  assert.match(meta.sheets[0], /^\/api\/storyboard\/sbtest1\.mp4\/sheet\.jpg\?i=0&v=/);
  assert.equal(meta.sheet, meta.sheets[0]);

  const sheetRes = await fetchSheet(storyboard, 'sbtest1.mp4', 0);
  assert.equal(sheetRes.statusCode, 200);
  assert.equal(sheetRes.headers['content-type'], 'image/jpeg');
  assert.ok(Buffer.isBuffer(sheetRes.body) && sheetRes.body.length > 1000, 'sheet has bytes');
  assert.equal(sheetRes.body[0], 0xff);
  assert.equal(sheetRes.body[1], 0xd8);
  assert.match(String(sheetRes.headers['cache-control']), /immutable/);

  // Out-of-range sheet index is a 404, not a 500.
  assert.equal((await fetchSheet(storyboard, 'sbtest1.mp4', 5)).statusCode, 404);

  // Once a sheet exists, warm() reports it as ready instead of scheduling
  // another render (the background warm sweep counts only 'scheduled').
  assert.equal(await storyboard.warm('sbtest1.mp4'), 'ready');

  // ---- a long clip gets several 5x5 sheets ----
  assert.equal(await storyboard.warm('sbtest2.mp4'), 'scheduled');
  const multiMeta = await waitForMeta(storyboard, 'sbtest2.mp4');
  assert.ok(multiMeta, 'multi-sheet meta became ready');
  const multiLayout = storyboard.layoutFor(500);
  assert.equal(multiLayout.sheetCount, 2);
  assert.equal(multiLayout.count, 50);
  assert.equal(multiMeta.sheetCount, 2);
  assert.equal(multiMeta.sheets.length, 2);
  assert.match(multiMeta.sheets[1], /\?i=1&v=/);
  for (const index of [0, 1]) {
    const res = await fetchSheet(storyboard, 'sbtest2.mp4', index);
    assert.equal(res.statusCode, 200, `sheet ${index} served`);
    assert.equal(res.body[0], 0xff);
    assert.equal(res.body[1], 0xd8);
  }
  assert.equal((await fetchSheet(storyboard, 'sbtest2.mp4', 2)).statusCode, 404);

  // ---- warm sweep + metrics ----
  // A video without a sheet is scheduled by the sweep; one that already has a
  // sheet is not (warm() reports 'ready').
  addRow('sbtest3.mp4', 'source.mp4');
  const scheduled = await storyboard.runWarmSweep({
    batch: 2,
    rows: [rows.get('sbtest3.mp4'), rows.get('sbtest2.mp4')],
  });
  assert.equal(scheduled, 1, 'sweep scheduled only the video without a sheet');
  assert.ok(await waitForMeta(storyboard, 'sbtest3.mp4'), 'swept video got a sheet');

  // ---- orphan pruning ----
  // A deleted row leaves its sheets behind; pruneOrphans removes local files.
  const localSheets = path.join(DATA_DIR, 'storyboards');
  assert.ok(fs.existsSync(path.join(localSheets, 'sbtest1.mp4-0.jpg')));
  rows.delete('sbtest1.mp4');
  const pruned = await storyboard.pruneOrphans({ limit: 5 });
  assert.equal(pruned, 1, 'one orphaned video was pruned');
  assert.equal(fs.existsSync(path.join(localSheets, 'sbtest1.mp4-0.jpg')), false);
  assert.equal(fs.existsSync(path.join(localSheets, 'sbtest1.mp4.json')), false);
  assert.equal((await fetchSheet(storyboard, 'sbtest1.mp4', 0)).statusCode, 404);
  // The still-live video's sheets are untouched.
  assert.equal((await fetchSheet(storyboard, 'sbtest2.mp4', 0)).statusCode, 200);
  assert.equal(fs.existsSync(path.join(localSheets, 'sbtest2.mp4-0.jpg')), true);

  // ---- metrics exposed to /api/metrics and the admin overview ----
  const metrics = storyboard.metrics();
  assert.ok(metrics.generated >= 3, 'generated counter tracks rendered videos');
  assert.equal(metrics.failed, 0);
  assert.ok(metrics.warmLastRunAt > 0, 'warm sweep time recorded');
  assert.equal(metrics.warmLastScheduled, 1);
  assert.ok(metrics.pruneLastRunAt > 0, 'prune sweep time recorded');
  assert.equal(metrics.pruneLastPruned, 1);
  assert.ok(metrics.cachedSheets >= 1, 'in-memory sheet cache reported');

  storyboard.__reset();
});
