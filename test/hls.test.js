'use strict';

require('../bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const hls = require('../src/hls');
const { config } = require('../src/config');
const { hlsRenditionFor, renditionFor } = require('../src/storage/index');

function ffmpegAvailable() {
  try {
    return spawnSync(config.large.ffmpegPath, ['-version'], { stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
}

function fakeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    status(code) { res.statusCode = code; return res; },
    type() { return res; },
    setHeader(name, value) { res.headers[name.toLowerCase()] = value; },
    send(body) { res.body = body; return res; },
  };
  return res;
}

const ROW = {
  name: 'film.ts',
  preview_renditions: JSON.stringify([
    {
      height: 720,
      key: 'f/aa/film.720p.mp4',
      mime: 'video/mp4',
      size: 4000,
      hls: {
        key: 'f/aa/film.720p.hls.mp4',
        url: 'https://bucket/film.720p.hls.mp4',
        size: 4100,
        bandwidth: 800000,
        width: 1280,
        height: 720,
        codecs: 'avc1.64001f,mp4a.40.2',
        playlist: '#EXTM3U\n#EXT-X-ENDLIST\n',
      },
    },
    {
      height: 1080,
      key: 'f/aa/film.mp4',
      mime: 'video/mp4',
      size: 9000,
      hls: {
        key: 'f/aa/film.hls.mp4',
        url: 'https://bucket/film.hls.mp4',
        size: 9100,
        bandwidth: 1800000,
        width: 1920,
        height: 1080,
        codecs: 'avc1.640028,mp4a.40.2',
        playlist: '#EXTM3U\n#EXT-X-ENDLIST\n',
      },
    },
    { height: 1080, codec: 'av1', key: 'f/aa/film.av1.mp4', mime: 'video/mp4', size: 5000 },
  ]),
};

test('HLS media objects live beside the progressive rendition', () => {
  assert.equal(hls.hlsKeyFor('f/aa/film.mp4'), 'f/aa/film.hls.mp4');
  assert.equal(hls.hlsKeyFor('f/aa/film.720p.mp4'), 'f/aa/film.720p.hls.mp4');
  assert.equal(hls.hlsKeyFor('f/aa/clip'), 'f/aa/clip.hls.mp4');
});

test('ffmpeg single-file playlists are rewritten to the byte-range media endpoint', () => {
  const raw = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-MAP:URI="media.m4s",BYTERANGE="1355@0"',
    '#EXTINF:4.000000,',
    '#EXT-X-BYTERANGE:136849@1355',
    'media.m4s',
    '#EXTINF:4.000000,',
    '#EXT-X-BYTERANGE:136936@138204',
    'media.m4s',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const uri = '/files/film.ts?stream=1&hls=1&q=720';
  const out = hls.rewritePlaylist(raw, uri);
  assert.match(out, /#EXT-X-MAP:URI="\/files\/film\.ts\?stream=1&hls=1&q=720",BYTERANGE="1355@0"/);
  assert.equal(out.includes('media.m4s'), false);
  const segmentLines = out.split('\n').filter(line => line.startsWith('/files/'));
  assert.equal(segmentLines.length, 2);
  assert.ok(segmentLines.every(line => line === uri));
  assert.match(out, /#EXTINF:4\.000000,\n#EXT-X-BYTERANGE:136849@1355/);
  assert.throws(() => hls.rewritePlaylist('#EXTM3U\n#EXT-X-ENDLIST', uri), /no segments/);
});

test('the master playlist lists every H.264 variant highest first with codecs', () => {
  const master = hls.masterPlaylist([
    { height: 1080, width: 1920, bandwidth: 1800000, codecs: 'avc1.640028,mp4a.40.2' },
    { height: 720, width: 1280, bandwidth: 800000, codecs: 'avc1.64001f,mp4a.40.2' },
  ]);
  assert.match(master, /^#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n/);
  assert.match(master, /#EXT-X-STREAM-INF:BANDWIDTH=1800000,AVERAGE-BANDWIDTH=1800000,RESOLUTION=1920x1080,CODECS="avc1\.640028,mp4a\.40\.2"\n1080\.m3u8/);
  assert.match(master, /#EXT-X-STREAM-INF:BANDWIDTH=800000,AVERAGE-BANDWIDTH=800000,RESOLUTION=1280x720,CODECS="avc1\.64001f,mp4a\.40\.2"\n720\.m3u8/);
});

test('master and variant playlists are served from the rendition records', () => {
  assert.equal(hls.hasHls(ROW), true);
  assert.equal(hls.masterPathFor(ROW), '/api/hls/film.ts/master.m3u8');
  const variants = hls.variantsFromRow(ROW);
  assert.deepEqual(variants.map(v => v.height), [1080, 720]);

  const masterRes = fakeRes();
  hls.sendMaster(masterRes, ROW);
  assert.equal(masterRes.statusCode, 200);
  assert.equal(masterRes.headers['content-type'], 'application/vnd.apple.mpegurl; charset=utf-8');
  assert.match(masterRes.body, /\n1080\.m3u8/);
  assert.match(masterRes.body, /\n720\.m3u8/);

  const variantRes = fakeRes();
  hls.sendVariant(variantRes, ROW, '720.m3u8');
  assert.equal(variantRes.statusCode, 200);
  assert.equal(variantRes.body, '#EXTM3U\n#EXT-X-ENDLIST\n');

  const missingRes = fakeRes();
  hls.sendVariant(missingRes, ROW, '480.m3u8');
  assert.equal(missingRes.statusCode, 404);

  const noHlsRes = fakeRes();
  hls.sendMaster(noHlsRes, { name: 'plain.mp4', preview_renditions: JSON.stringify([{ height: 1080, key: 'x.mp4' }]) });
  assert.equal(noHlsRes.statusCode, 404);
  assert.equal(hls.hasHls({ name: 'plain.mp4', preview_renditions: JSON.stringify([{ height: 1080, key: 'x.mp4' }]) }), false);
});

test('the HLS media resolver picks the packaged object, never the AV1 sidecar', () => {
  const picked = hlsRenditionFor(ROW, 720);
  assert.equal(picked.key, 'f/aa/film.720p.hls.mp4');
  assert.equal(picked.url, 'https://bucket/film.720p.hls.mp4');
  assert.equal(picked.mime, 'video/mp4');
  assert.equal(hlsRenditionFor(ROW, 480), null);
  assert.equal(hlsRenditionFor({ name: 'x', preview_renditions: 'not json' }, 720), null);
  // The progressive resolver is unchanged: it still returns the MP4 object.
  assert.equal(renditionFor(ROW, 720).key, 'f/aa/film.720p.mp4');
});

test('rows are queued for lazy HLS packaging only when they lack it', () => {
  const ready = {
    name: 'old.ts', storage: 'hf', account_id: 'a', preview_status: 'ready', preview_key: 'f/aa/old.mp4',
    mime: 'video/mp2t',
    preview_renditions: JSON.stringify([{ height: 1080, key: 'f/aa/old.mp4', mime: 'video/mp4', size: 100 }]),
  };
  assert.equal(hls.eligibleForHls(ready), true);
  assert.equal(hls.eligibleForHls({ ...ready, preview_status: 'pending' }), false);
  assert.equal(hls.eligibleForHls({ ...ready, storage: 'discord' }), false);
  assert.equal(hls.eligibleForHls({ ...ready, preview_key: null }), false);
  assert.equal(hls.eligibleForHls(ROW), false, 'already packaged');
  assert.equal(hls.eligibleForHls({ ...ready, mime: 'image/png', name: 'old.png' }), false);
});

test('packing a real clip produces a playable single-file fMP4 variant', { skip: !ffmpegAvailable() }, async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hls-test-'));
  try {
    const src = path.join(dir, 'src.mp4');
    const made = spawnSync(config.large.ffmpegPath, [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25:duration=9',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=9',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest', src,
    ], { stdio: 'ignore' });
    assert.equal(made.status, 0, 'test clip generation failed');

    const uploaded = new Map();
    const putObject = async (key, mime, localPath) => {
      const dest = path.join(dir, path.basename(key));
      await fsp.copyFile(localPath, dest);
      const size = (await fsp.stat(dest)).size;
      uploaded.set(key, dest);
      return { key, size, url: `https://bucket/${key}` };
    };
    const packaged = await hls.packageVariant({
      inputPath: src,
      mediaKey: 'f/aa/clip.720p.hls.mp4',
      name: 'clip.mov',
      height: 720,
      width: 1280,
      duration: 9,
      putObject,
    });
    assert.equal(packaged.key, 'f/aa/clip.720p.hls.mp4');
    assert.ok(packaged.size > 0);
    assert.ok(packaged.bandwidth >= 100000);
    assert.equal(packaged.width, 1280);
    assert.equal(packaged.height, 720);
    assert.match(packaged.codecs, /^avc1\.[0-9a-f]{6}(,mp4a\.40\.2)?$/);
    assert.match(packaged.playlist, /^#EXTM3U\n/);
    assert.match(packaged.playlist, /#EXT-X-MAP:URI="\/files\/clip\.mov\?stream=1&hls=1&q=720",BYTERANGE="\d+@0"/);
    assert.match(packaged.playlist, /#EXT-X-ENDLIST/);
    assert.ok(packaged.playlist.split('\n').filter(line => line.startsWith('/files/')).length >= 2, 'nine seconds at four-second fragments gives at least two segments');
    assert.equal(packaged.playlist.includes('media.m4s'), false);

    // The uploaded object is a real fragmented MP4 ffprobe can read.
    const storedPath = uploaded.get('f/aa/clip.720p.hls.mp4');
    const head = Buffer.alloc(12);
    const handle = await fsp.open(storedPath, 'r');
    await handle.read(head, 0, 12, 0);
    await handle.close();
    assert.equal(head.subarray(4, 8).toString('ascii'), 'ftyp', 'fMP4 starts with an ISO BMFF ftyp box');
    const probed = spawnSync(config.large.ffmpegPath.replace(/ffmpeg(\.exe)?$/i, m => (m.toLowerCase().includes('.exe') ? 'ffprobe.exe' : 'ffprobe')), [
      '-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', storedPath,
    ], { encoding: 'utf8' });
    assert.equal(probed.status, 0, probed.stderr);
    const streams = JSON.parse(probed.stdout).streams.map(s => s.codec_name);
    assert.ok(streams.includes('h264'));
    assert.ok(streams.includes('aac'));
    // Every byte range in the playlist lies inside the uploaded object.
    const ranges = [...packaged.playlist.matchAll(/#EXT-X-BYTERANGE:(\d+)@(\d+)/g)];
    assert.ok(ranges.length >= 2);
    for (const [, length, offset] of ranges) {
      assert.ok(Number(offset) + Number(length) <= packaged.size, 'segment range fits inside the media object');
    }
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('derivative ladder rungs and their HLS variants are built in one pass', { skip: !ffmpegAvailable() }, async () => {
  // HLS packaging writes a duplicate .hls.mp4 per rung and is opt-in in
  // production to avoid doubling storage; exercise the enabled path here.
  const previousHlsFlag = process.env.HLS_STORE_DUPLICATE;
  process.env.HLS_STORE_DUPLICATE = '1';
  const derivative = require('../src/derivative');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hls-ladder-test-'));
  const work = path.join(dir, 'work');
  await fsp.mkdir(work);
  try {
    const src = path.join(dir, 'src.mp4');
    const made = spawnSync(config.large.ffmpegPath, [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=480x270:rate=25:duration=6',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest', src,
    ], { stdio: 'ignore' });
    assert.equal(made.status, 0, 'test clip generation failed');
    const inputBytes = (await fsp.stat(src)).size;
    const stored = new Map();
    const putObject = async (key, mime, localPath) => {
      const dest = path.join(dir, path.basename(key));
      await fsp.copyFile(localPath, dest);
      const size = (await fsp.stat(dest)).size;
      stored.set(key, { mime, size, path: dest });
      return { key, size, url: `https://bucket/${key}` };
    };
    const probe = { duration: 6, fps: 25, width: 480, height: 270, audioCodecs: ['aac'] };
    const job = { name: 'clip.mov', putObject, fetchSource: async () => {} };
    const built = await derivative.buildAdditionalRenditions({
      job, input: src, inputBytes, probe,
      previewKey: 'f/aa/clip.preview.mp4',
      dir: work,
      heights: [180, 120],
      decision: { audio: { bitrateKbps: 64, channels: 1 } },
    });
    assert.deepEqual(built.renditions.map(r => r.height), [180, 120]);
    assert.equal(built.renditions[0].key, 'f/aa/clip.preview.180p.mp4');
    assert.equal(stored.has('f/aa/clip.preview.180p.mp4'), true);
    assert.equal(stored.has('f/aa/clip.preview.120p.mp4'), true);

    const added = await hls.attachToRenditions({
      name: 'clip.mov',
      renditions: built.renditions,
      locals: built.locals,
      probe,
      putObject,
    });
    assert.equal(added, 2);
    for (const rendition of built.renditions) {
      assert.ok(rendition.hls && rendition.hls.playlist, `${rendition.height}p must carry HLS metadata`);
      assert.equal(rendition.hls.key, rendition.key.replace(/\.mp4$/, '.hls.mp4'));
      const mapPrefix = `#EXT-X-MAP:URI="/files/clip.mov?stream=1&hls=1&q=${rendition.height}",BYTERANGE="`;
      assert.ok(rendition.hls.playlist.includes(mapPrefix), 'EXT-X-MAP points at the byte-range media URL');
      assert.match(rendition.hls.playlist, /#EXT-X-MAP:URI="[^"]+",BYTERANGE="\d+@0"/);
      assert.ok(rendition.hls.playlist.includes(`\n/files/clip.mov?stream=1&hls=1&q=${rendition.height}\n`));
      assert.equal(stored.has(rendition.hls.key), true);
      assert.equal(rendition.hls.width, Math.round(480 * rendition.height / 270 / 2) * 2);
    }
    assert.equal(hls.hasHls({ name: 'clip.mov', preview_renditions: JSON.stringify(built.renditions) }), true);
  } finally {
    if (previousHlsFlag === undefined) delete process.env.HLS_STORE_DUPLICATE;
    else process.env.HLS_STORE_DUPLICATE = previousHlsFlag;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
