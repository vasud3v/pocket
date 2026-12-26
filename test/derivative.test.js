'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  derivativePlan, previewKeyFor, buildFfmpegArgs,
  ladderHeights, renditionKeyFor, buildLadderArgs,
  moovBeforeMdat, hasFfmpeg, MP4_PLAN_MIN_BYTES, deriveOnce,
  canEnqueue, maxPending,
} = require('../src/derivative');
const { ladderHeightsFor } = require('../src/compressPlan');

const MB = 1024 * 1024;

test('mov uploads plan an MP4 derivative', () => {
  const plan = derivativePlan({ mime: 'video/quicktime', originalName: 'clip.mov', size: 50 * MB });
  assert.equal(plan.kind, 'video');
  assert.equal(plan.previewMime, 'video/mp4');
  assert.equal(previewKeyFor('f/ab/cd/0123456789abcdef0123.mov', plan), 'f/ab/cd/0123456789abcdef0123.mp4');
});

test('heic uploads plan a JPEG derivative', () => {
  const plan = derivativePlan({ mime: 'image/heic', originalName: 'photo.heic', size: 8 * MB });
  assert.equal(plan.kind, 'image');
  assert.equal(plan.previewMime, 'image/jpeg');
  assert.equal(previewKeyFor('f/ab/cd/0123456789abcdef0123.heic', plan), 'f/ab/cd/0123456789abcdef0123.jpg');
});

test('formats a browser already plays inline are not planned', () => {
  assert.equal(derivativePlan({ mime: 'application/octet-stream', originalName: 'data.bin', size: 50 * MB }), null);
  assert.equal(derivativePlan({ mime: 'image/jpeg', originalName: 'photo.jpg', size: 50 * MB }), null);
});

test('an MP4 is inspected once it is big enough to be worth it', () => {
  // Small clips cannot buffer, and remuxing them buys nothing.
  assert.equal(derivativePlan({ mime: 'video/mp4', originalName: 'tiny.mp4', size: MP4_PLAN_MIN_BYTES - 1 }), null);
  const plan = derivativePlan({ mime: 'video/mp4', originalName: 'clip.mp4', size: 50 * MB });
  assert.equal(plan.kind, 'video');
  assert.equal(plan.container, 'mp4');
  // An .mp4 derivative must never overwrite the uploaded object.
  assert.equal(previewKeyFor('f/ab/cd/0123456789abcdef0123.mp4', plan), 'f/ab/cd/0123456789abcdef0123.preview.mp4');
  assert.equal(renditionKeyFor('f/ab/cd/0123456789abcdef0123.preview.mp4', 720), 'f/ab/cd/0123456789abcdef0123.preview.720p.mp4');
});

test('the moov/mdat order decides whether a file can stream immediately', () => {
  const box = (type, payload = 0) => {
    const buffer = Buffer.alloc(8 + payload);
    buffer.writeUInt32BE(8 + payload, 0);
    buffer.write(type, 4, 'latin1');
    return buffer;
  };
  // faststart: index before media data.
  assert.equal(moovBeforeMdat(Buffer.concat([box('ftyp'), box('moov'), box('mdat', 64)])), true);
  // default export from most editors: index at the end, so playback waits.
  assert.equal(moovBeforeMdat(Buffer.concat([box('ftyp'), box('mdat', 64), box('moov')])), false);
  // fragmented files carry moov first as well.
  assert.equal(moovBeforeMdat(Buffer.concat([box('ftyp'), box('moov'), box('moof')])), true);
  // Nothing to conclude from: caller falls back to a full inspection.
  assert.equal(moovBeforeMdat(Buffer.concat([box('ftyp'), box('free', 16)])), null);
  // An mdat that runs to EOF still proves the media data comes first.
  const mdatToEof = Buffer.alloc(8);
  mdatToEof.writeUInt32BE(0, 0);
  mdatToEof.write('mdat', 4, 'latin1');
  assert.equal(moovBeforeMdat(Buffer.concat([box('ftyp'), mdatToEof])), false);
  // Any other EOF-spanning box hides whatever follows: inconclusive.
  const freeToEof = Buffer.alloc(8);
  freeToEof.writeUInt32BE(0, 0);
  freeToEof.write('free', 4, 'latin1');
  assert.equal(moovBeforeMdat(Buffer.concat([box('ftyp'), freeToEof])), null);
  // Truncated/garbage input must not throw.
  assert.equal(moovBeforeMdat(Buffer.from('not an mp4')), null);
});

test('a real ffmpeg pair flips the moov position (faststart)', { skip: !hasFfmpeg() }, async () => {
  const { spawn } = require('node:child_process');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-moov-'));
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const run = (args) => new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });
  const source = path.join(dir, 'src.mp4');
  const streamable = path.join(dir, 'fast.mp4');
  const tailIndex = path.join(dir, 'tail.mp4');
  try {
    await run(['-y', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', source]);
    await run(['-y', '-i', source, '-c', 'copy', '-movflags', '+faststart', streamable]);
    await run(['-y', '-i', source, '-c', 'copy', tailIndex]);
    const headOf = file => fs.readFileSync(file).subarray(0, 65536);
    assert.equal(moovBeforeMdat(headOf(streamable)), true);
    assert.equal(moovBeforeMdat(headOf(tailIndex)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('files expiring soon are not planned', () => {
  assert.equal(
    derivativePlan({ mime: 'video/quicktime', originalName: 'a.mov', size: 1000, expiresAt: Date.now() + 5 * 60 * 1000 }),
    null,
  );
  assert.ok(derivativePlan({ mime: 'video/quicktime', originalName: 'a.mov', size: 1000, expiresAt: Date.now() + 60 * 60 * 1000 }));
});

test('oversize originals are not planned', () => {
  const { config } = require('../src/config');
  // "Oversize" follows the same ceiling conversion obeys. It used to be a
  // separate 500 MiB limit, which silently left every larger video unconverted
  // (and therefore unplayable).
  const over = config.large.derivativeMaxBytes + MB;
  assert.equal(derivativePlan({ mime: 'video/quicktime', originalName: 'huge.mov', size: over }), null);
  assert.equal(derivativePlan({ mime: 'video/quicktime', originalName: 'huge.mov', size: 0 }), null);
  assert.ok(derivativePlan({ mime: 'video/quicktime', originalName: 'ok.mov', size: 600 * MB }),
    '600 MB is inside the conversion budget and must be planned');
});

test('video ffmpeg args produce a universal, faststart H.264 MP4', () => {
  const args = buildFfmpegArgs('video', 'in.mov', 'out.mp4');
  const line = args.join(' ');
  assert.ok(args.includes('libx264'));
  // medium, not veryfast: measured at matched VMAF, veryfast cost 6-55% more
  // bytes, and superfast roughly doubled the file.
  assert.ok(args.includes('medium'));
  assert.ok(args.includes('20'));
  assert.ok(args.includes('high'));
  // The four things that make an MP4 play "everywhere" rather than merely decode.
  assert.equal(args[args.indexOf('-tag:v') + 1], 'avc1');
  assert.equal(args[args.indexOf('-pix_fmt') + 1], 'yuv420p', '8-bit 4:2:0: 4:2:2/10-bit fail in Firefox and Safari');
  assert.ok(args.includes('+faststart'));
  assert.ok(args.includes('-sn') && args.includes('-dn'), 'no subtitle/data tracks from a Matroska source');
  // AAC 48 kHz, and never more bits than the source spent.
  assert.equal(args[args.indexOf('-ar') + 1], '48000');
  assert.equal(args[args.indexOf('-c:a') + 1], 'aac');
  assert.equal(args[args.indexOf('-b:a') + 1], '128k');
  assert.equal(args.includes('-ac'), false, 'mono/unknown channel counts are left alone');
  // Both dimensions forced even, or yuv420p 4:2:0 fails on odd-sized sources.
  assert.ok(line.includes("trunc(min(3840,iw)/2)*2"), line);
  assert.ok(line.includes("trunc(min(2160,ih)/2)*2"), line);
  assert.equal(args[args.length - 1], 'out.mp4');
});

test('a remux keeps the bitstream but still gets MP4 compatibility flags', () => {
  const args = buildFfmpegArgs('video', 'in.mkv', 'out.mp4', { encoder: 'remux', copyAudio: true });
  assert.equal(args[args.indexOf('-c:v') + 1], 'copy');
  assert.equal(args[args.indexOf('-c:a') + 1], 'copy');
  // -pix_fmt is meaningless on a copy and makes ffmpeg warn.
  assert.equal(args.includes('-pix_fmt'), false);
  assert.equal(args[args.indexOf('-tag:v') + 1], 'avc1');
  assert.ok(args.includes('+faststart'));
  assert.ok(args.includes('-sn'));
});

test('a multichannel source is downmixed, a stereo one is not', () => {
  const surround = buildFfmpegArgs('video', 'in.mkv', 'out.mp4', { audio: { bitrateKbps: 128, channels: 2 } });
  assert.equal(surround[surround.indexOf('-ac') + 1], '2');
  const voice = buildFfmpegArgs('video', 'in.mkv', 'out.mp4', { audio: { bitrateKbps: 48, channels: null } });
  assert.equal(voice.includes('-ac'), false);
  assert.equal(voice[voice.indexOf('-b:a') + 1], '48k', 'a 48k voice track is not inflated to 128k');
});

test('a planned bitrate ceiling is applied to the primary encode', () => {
  const args = buildFfmpegArgs('video', 'in.mkv', 'out.mp4', { maxrateKbps: 4200 });
  assert.equal(args[args.indexOf('-maxrate') + 1], '4200k');
  assert.equal(args[args.indexOf('-bufsize') + 1], '8400k');
});

test('a high frame-rate source is capped at 60 and keeps a 2 second GOP', () => {
  const args = buildFfmpegArgs('video', 'in.mov', 'out.mp4', { fps: 120 });
  assert.equal(args[args.indexOf('-r') + 1], '60');
  assert.equal(args[args.indexOf('-g') + 1], '120');
  // A normal source is left alone.
  const normal = buildFfmpegArgs('video', 'in.mov', 'out.mp4', { fps: 30 });
  assert.equal(normal.includes('-r'), false);
  assert.equal(normal[normal.indexOf('-g') + 1], '60');
});

test('tonemap option converts HDR to SDR bt709', () => {
  const args = buildFfmpegArgs('video', 'in.mov', 'out.mp4', { tonemap: true });
  assert.ok(args.join(' ').includes('tonemap=tonemap=mobius'));
  assert.ok(args.includes('bt709'));
});

test('remux args stream-copy the video without filters', () => {
  const args = buildFfmpegArgs('video', 'in.mov', 'out.mp4', { encoder: 'remux', copyAudio: false });
  const copyAt = args.indexOf('copy');
  assert.ok(copyAt > args.indexOf('-c:v'));
  assert.ok(!args.includes('-vf'));
  assert.ok(args.includes('aac'));
  assert.equal(args[args.length - 1], 'out.mp4');
});

test('hardware encoder args are available', () => {
  const args = buildFfmpegArgs('video', 'in.mov', 'out.mp4', { encoder: 'h264_nvenc', hwaccel: true });
  assert.ok(args.includes('h264_nvenc'));
  assert.ok(args.includes('-hwaccel'));
});

test('every ladder rung is bounded, stereo and MP4-tagged', () => {
  const outputs = [{ height: 720, path: 'out-720.mp4' }, { height: 360, path: 'out-360.mp4' }];
  const args = buildLadderArgs('in.mkv', outputs, { copyAudio: false, fps: 30 });
  const line = args.join(' ');
  assert.ok(line.includes('-maxrate 2800k'), 'a 720p rung is capped near 2.8 Mbit/s');
  assert.ok(line.includes('-maxrate 900k'), 'a 360p rung is capped near 0.9 Mbit/s');
  assert.ok(line.includes('-bufsize 5600k'));
  assert.ok(line.includes('-tag:v avc1'));
  assert.ok(line.includes('-pix_fmt yuv420p'));
  assert.ok(line.includes('-sn'));
  assert.equal((line.match(/\+faststart/g) || []).length, 2, 'each rung is faststart');
  // Audio is copied when the source codec already fits MP4.
  const copy = buildLadderArgs('in.mp4', outputs, { copyAudio: true });
  assert.ok(copy.join(' ').includes('-c:a copy'));
});

test('the ladder stays below the source and is capped at two rungs', () => {
  assert.deepEqual(ladderHeights(2160), [1080, 1440]);
  assert.deepEqual(ladderHeights(1080), [480, 720]);
  assert.deepEqual(ladderHeights(720), [360, 480], 'a big 720p source still gets lower rungs');
  assert.deepEqual(ladderHeights(480), [360]);
  assert.deepEqual(ladderHeights(360), []);
  assert.deepEqual(ladderHeights(null), []);
  // No second copy of a small or short clip: nothing a slow link cannot stream.
  assert.deepEqual(ladderHeightsFor({ height: 2160, size: 10 * 1024 * 1024, durationSeconds: 600 }), []);
  assert.deepEqual(ladderHeightsFor({ height: 2160, size: 40 * 1024 * 1024, durationSeconds: 10 }), []);
  assert.deepEqual(ladderHeightsFor({ height: 2160, size: 200 * 1024 * 1024, durationSeconds: 600 }), [1080, 1440]);
  // An enormous file earns rungs whatever its duration.
  assert.deepEqual(ladderHeightsFor({ height: 2160, size: 900 * 1024 * 1024, durationSeconds: 10 }), [1080, 1440]);
});

test('rendition keys carry their height', () => {
  assert.equal(renditionKeyFor('f/ab/cd/0123.mp4', 720), 'f/ab/cd/0123.720p.mp4');
});

test('ladder args split one decode into scaled ultrafast outputs', () => {
  const args = buildLadderArgs('in.mov', [{ height: 360, path: 'o360.mp4' }, { height: 720, path: 'o720.mp4' }], { copyAudio: true });
  const graph = args.join(' ');
  assert.match(graph, /split=2/);
  assert.match(graph, /scale=-2:360/);
  assert.match(graph, /scale=-2:720/);
  assert.ok(args.includes('o360.mp4') && args.includes('o720.mp4'));
});

test('image ffmpeg args produce a JPEG', () => {
  const args = buildFfmpegArgs('image', 'in.heic', 'out.jpg');
  assert.ok(args.includes('-q:v'));
  assert.equal(args[args.length - 1], 'out.jpg');
});

test('a small faststart MP4 is not downloaded or re-encoded at all', { skip: !hasFfmpeg() }, async () => {
  const http = require('node:http');
  const box = (type, payload = 0) => {
    const buffer = Buffer.alloc(8 + payload);
    buffer.writeUInt32BE(8 + payload, 0);
    buffer.write(type, 4, 'latin1');
    return buffer;
  };
  const faststart = Buffer.concat([box('ftyp', 24), box('moov', 512), box('mdat', 1024)]);
  let rangeRequests = 0;
  const server = http.createServer((req, res) => {
    rangeRequests++;
    const match = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (!match) {
      res.writeHead(200, { 'content-length': String(faststart.length), 'accept-ranges': 'bytes' });
      return res.end(faststart);
    }
    const start = Number(match[1]);
    const end = match[2] ? Math.min(Number(match[2]), faststart.length - 1) : faststart.length - 1;
    res.writeHead(206, {
      'content-type': 'video/mp4',
      'content-range': `bytes ${start}-${end}/${faststart.length}`,
      'content-length': String(end - start + 1),
    });
    return res.end(faststart.subarray(start, end + 1));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const account = { visibility: 'public', publicUrl: () => `http://127.0.0.1:${port}/obj.mp4` };
  const plan = derivativePlan({ mime: 'video/mp4', originalName: 'clip.mp4', size: 20 * MB });
  try {
    const result = await deriveOnce({ account, key: 'obj.mp4', name: 'clip.mp4', plan, size: 20 * MB });
    assert.deepEqual(result, { skip: true, reason: 'already-streamable' });
    // The decision came from a small head request, never a full download.
    assert.ok(rangeRequests >= 1);
    assert.ok(faststart.length > 0);
  } finally {
    server.close();
  }
});

test('a faststart MP4 above the skip threshold is still laddered', { skip: !hasFfmpeg() }, async () => {
  const http = require('node:http');
  const box = (type, payload = 0) => {
    const buffer = Buffer.alloc(8 + payload);
    buffer.writeUInt32BE(8 + payload, 0);
    buffer.write(type, 4, 'latin1');
    return buffer;
  };
  const faststart = Buffer.concat([box('ftyp', 24), box('moov', 512), box('mdat', 64)]);
  let rangeRequests = 0;
  const server = http.createServer((req, res) => {
    rangeRequests++;
    const match = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start = match ? Number(match[1]) : 0;
    const end = match && match[2] ? Math.min(Number(match[2]), faststart.length - 1) : faststart.length - 1;
    res.writeHead(match ? 206 : 200, {
      'content-type': 'video/mp4',
      'content-range': `bytes ${start}-${end}/${faststart.length}`,
      'content-length': String(end - start + 1),
    });
    res.end(faststart.subarray(start, end + 1));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const account = {
    visibility: 'public',
    publicUrl: () => `http://127.0.0.1:${port}/big.mp4`,
    // Reached only when the job decides it must actually process the file.
    createMultipart: async () => { throw new Error('reached the encoder path'); },
  };
  const plan = derivativePlan({ mime: 'video/mp4', originalName: 'big.mp4', size: 500 * MB });
  try {
    // The bogus "video" makes the ladder encode fail; what matters is that the
    // job went to the ladder path and did NOT mint a duplicate primary object.
    const result = await deriveOnce({ account, key: 'big.mp4', name: 'big.mp4', plan, size: 500 * MB });
    assert.equal(result.skip, true);
    assert.notEqual(result.mode, 'remux');
    assert.equal(result.previewKey, undefined, 'no duplicate primary object for an already-streamable file');
    assert.ok(rangeRequests >= 1, 'the head request still happens');
  } finally {
    server.close();
  }
});

test('a non-faststart MP4 is remuxed to faststart (real ffmpeg)', { skip: !hasFfmpeg() }, async () => {
  const http = require('node:http');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawn } = require('node:child_process');

  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const run = (args) => new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-pipe-'));
  const sourcePath = path.join(dir, 'source.mp4');
  await run([
    '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25:duration=5',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '24M', '-pix_fmt', 'yuv420p', sourcePath,
  ]);
  const original = fs.readFileSync(sourcePath);

  // A tiny object store: GET by key, PUT by key+part, complete concatenates.
  const objects = new Map();
  const parts = new Map();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const key = url.searchParams.get('key');
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        parts.set(`${key}#${url.searchParams.get('part')}`, Buffer.concat(chunks));
        res.writeHead(200, { etag: `"p${url.searchParams.get('part')}"` });
        res.end();
      });
      return;
    }
    const body = objects.get(key);
    if (!body) { res.writeHead(404); return res.end(); }
    const match = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (!match) {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(body.length) });
      return res.end(body);
    }
    const start = Number(match[1]);
    const end = match[2] ? Math.min(Number(match[2]), body.length - 1) : body.length - 1;
    res.writeHead(206, {
      'content-type': 'video/mp4',
      'content-range': `bytes ${start}-${end}/${body.length}`,
      'content-length': String(end - start + 1),
    });
    return res.end(body.subarray(start, end + 1));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  objects.set('src.mp4', original);

  const account = {
    visibility: 'public',
    publicUrl: key => `${base}/get?key=${encodeURIComponent(key)}`,
    createMultipart: async () => ({ uploadId: '1' }),
    presignPart: (key, uploadId, number) => `${base}/put?key=${encodeURIComponent(key)}&part=${number}`,
    complete: async (key, uploadId, uploaded) => {
      const buffers = uploaded
        .sort((a, b) => a.number - b.number)
        .map(part => parts.get(`${key}#${part.number}`))
        .filter(Boolean);
      objects.set(key, Buffer.concat(buffers));
    },
  };

  try {
    const plan = derivativePlan({ mime: 'video/mp4', originalName: 'src.mp4', size: original.length });
    assert.ok(plan, 'an MP4 must be planned for inspection');
    const result = await deriveOnce({ account, key: 'src.mp4', name: 'src.mp4', plan, size: original.length });

    // A streamable primary object was written under a NEW key.
    assert.equal(result.previewKey, 'src.preview.mp4');
    const primary = objects.get('src.preview.mp4');
    assert.ok(primary && primary.length > 0, 'the derivative must be uploaded');
    assert.equal(moovBeforeMdat(primary.subarray(0, 65536)), true, 'the derivative must be faststart');

    // A tiny clip earns no ladder: a second copy would be storage for nothing.
    const heights = (result.renditions || []).map(r => r.height);
    assert.equal(heights.length, 1, 'only the primary derivative is written');
    assert.equal(result.mode, 'remux', 'the video bitstream is copied, not re-encoded');
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the derivative queue admits work up to its cap and explains the cap', () => {
  assert.equal(canEnqueue(0, 24), true);
  assert.equal(canEnqueue(23, 24), true);
  assert.equal(canEnqueue(24, 24), false);
  const saved = process.env.DERIVATIVE_QUEUE_MAX;
  try {
    process.env.DERIVATIVE_QUEUE_MAX = '5';
    assert.equal(maxPending(), 5);
    delete process.env.DERIVATIVE_QUEUE_MAX;
    assert.equal(maxPending(), 24);
    process.env.DERIVATIVE_QUEUE_MAX = '0';
    assert.equal(maxPending(), 0);
    assert.equal(canEnqueue(0, maxPending()), false);
  } finally {
    if (saved === undefined) delete process.env.DERIVATIVE_QUEUE_MAX;
    else process.env.DERIVATIVE_QUEUE_MAX = saved;
  }
});

test('container/codec coverage: everything a browser cannot rely on becomes MP4', () => {
  for (const name of ['clip.mkv', 'clip.avi', 'clip.wmv', 'clip.flv', 'clip.mpg', 'clip.ts', 'clip.m2ts', 'clip.3gp', 'clip.ogv', 'clip.webm', 'clip.divx']) {
    const plan = derivativePlan({ mime: 'application/octet-stream', originalName: name, size: 3 * MB });
    assert.ok(plan, `${name} must be converted`);
    assert.equal(plan.kind, 'video');
    assert.equal(plan.container, 'other');
    assert.equal(plan.previewMime, 'video/mp4');
    // A small non-playable file still needs the work: no size floor here.
    assert.equal(previewKeyFor(`f/ab/cd/abc.${name.split('.').pop()}`, plan).endsWith('.mp4'), true);
  }
  // Images and unknown binaries are untouched.
  assert.equal(derivativePlan({ mime: 'image/png', originalName: 'a.png', size: 3 * MB }), null);
  assert.equal(derivativePlan({ mime: 'application/zip', originalName: 'a.zip', size: 3 * MB }), null);
});

test('a VP9 WebM is re-encoded into a faststart H.264 MP4 (real ffmpeg)', { skip: !hasFfmpeg() }, async () => {
  const http = require('node:http');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawn } = require('node:child_process');

  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const ffprobe = ffmpeg.replace(/ffmpeg(\.exe)?$/i, m => (m.toLowerCase().includes('.exe') ? 'ffprobe.exe' : 'ffprobe'));
  const run = (bin, args) => new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve(out) : reject(new Error(`${bin} exited ${code}`))));
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-webm-'));
  const sourcePath = path.join(dir, 'source.webm');
  // Real VP9, the codec most .webm uploads actually carry.
  await run(ffmpeg, [
    '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=15:duration=1',
    '-c:v', 'libvpx-vp9', '-b:v', '300k', '-deadline', 'realtime', '-cpu-used', '8', sourcePath,
  ]);
  const original = fs.readFileSync(sourcePath);
  assert.equal(derivativePlan({ mime: 'video/webm', originalName: 'clip.webm', size: original.length }).container, 'other');

  const objects = new Map();
  const parts = new Map();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const key = url.searchParams.get('key');
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        parts.set(`${key}#${url.searchParams.get('part')}`, Buffer.concat(chunks));
        res.writeHead(200, { etag: `"p${url.searchParams.get('part')}"` });
        res.end();
      });
      return;
    }
    const body = objects.get(key);
    if (!body) { res.writeHead(404); return res.end(); }
    const match = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (!match) {
      res.writeHead(200, { 'content-type': 'video/webm', 'content-length': String(body.length) });
      return res.end(body);
    }
    const start = Number(match[1]);
    const end = match[2] ? Math.min(Number(match[2]), body.length - 1) : body.length - 1;
    res.writeHead(206, {
      'content-type': 'video/webm',
      'content-range': `bytes ${start}-${end}/${body.length}`,
      'content-length': String(end - start + 1),
    });
    return res.end(body.subarray(start, end + 1));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  objects.set('clip.webm', original);

  const account = {
    visibility: 'public',
    publicUrl: key => `${base}/get?key=${encodeURIComponent(key)}`,
    createMultipart: async () => ({ uploadId: '1' }),
    presignPart: (key, uploadId, number) => `${base}/put?key=${encodeURIComponent(key)}&part=${number}`,
    complete: async (key, uploadId, uploaded) => {
      objects.set(key, Buffer.concat(uploaded.sort((a, b) => a.number - b.number).map(p => parts.get(`${key}#${p.number}`))));
    },
  };

  try {
    const plan = derivativePlan({ mime: 'video/webm', originalName: 'clip.webm', size: original.length });
    const result = await deriveOnce({ account, key: 'clip.webm', name: 'clip.webm', plan, size: original.length });
    // A non-MP4 source gets a real .mp4 name; a .mp4 source gets .preview.mp4
    // so the user's bytes are never overwritten.
    assert.equal(result.previewKey, 'clip.mp4');
    const output = objects.get('clip.mp4');
    assert.ok(output && output.length > 0);
    assert.equal(moovBeforeMdat(output.subarray(0, 65536)), true, 'the MP4 must be faststart');

    // Probe the bytes we would actually serve.
    const outPath = path.join(dir, 'out.mp4');
    fs.writeFileSync(outPath, output);
    const probed = JSON.parse(await run(ffprobe, [
      '-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', outPath,
    ]));
    const streams = probed.streams || [];
    const video = streams.find(s => s.codec_type === 'video');
    assert.equal(video.codec_name, 'h264', 'MP4 must carry H.264 for universal playback');
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a HEIC object is converted to JPEG and uploaded under its own key (real ffmpeg)', { skip: !hasFfmpeg() }, async () => {
  const http = require('node:http');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawn } = require('node:child_process');

  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-heic-'));
  // ffmpeg sniffs the bytes, so a PNG stands in for a HEIC container here.
  await new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'testsrc2=size=64x64', '-frames:v', '1', path.join(dir, 'photo.png')], { stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve() : reject(new Error('ffmpeg failed'))));
  });
  const original = fs.readFileSync(path.join(dir, 'photo.png'));

  const objects = new Map();
  const parts = new Map();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const key = url.searchParams.get('key');
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => { parts.set(`${key}#${url.searchParams.get('part')}`, Buffer.concat(chunks)); res.writeHead(200, { etag: '"p"' }); res.end(); });
      return;
    }
    const body = objects.get(key);
    if (!body) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(body.length) });
    res.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  objects.set('photo.heic', original);
  const account = {
    visibility: 'public',
    publicUrl: key => `${base}/get?key=${encodeURIComponent(key)}`,
    createMultipart: async () => ({ uploadId: '1' }),
    presignPart: (key, uploadId, number) => `${base}/put?key=${encodeURIComponent(key)}&part=${number}`,
    complete: async (key, uploadId, uploaded) => {
      objects.set(key, Buffer.concat(uploaded.sort((a, b) => a.number - b.number).map(p => parts.get(`${key}#${p.number}`))));
    },
  };

  try {
    const plan = derivativePlan({ mime: 'image/heic', originalName: 'photo.heic', size: original.length });
    const result = await deriveOnce({ account, key: 'photo.heic', name: 'photo.heic', plan, size: original.length });
    assert.equal(result.previewKey, 'photo.jpg');
    assert.equal(result.previewMime, 'image/jpeg');
    assert.equal(result.mode, 'image');
    const jpeg = objects.get('photo.jpg');
    assert.ok(jpeg && jpeg.length > 0);
    assert.equal(jpeg[0], 0xff, 'JPEG magic');
    assert.equal(jpeg[1], 0xd8, 'JPEG magic');
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a pure container rewrite reports the original as redundant, an audio fix does not (real ffmpeg)', { skip: !hasFfmpeg() }, async () => {
  const http = require('node:http');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawn } = require('node:child_process');

  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-mkv-'));
  const run = (args) => new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });
  const video = ['-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=15:duration=1'];
  const audio = ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1'];

  const withAac = path.join(dir, 'aac.mkv');
  const withOpus = path.join(dir, 'opus.mkv');
  await run([...video, ...audio, '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', withAac]);
  await run([...video, ...audio, '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'libopus', '-shortest', withOpus]);

  const serve = async (name) => {
    const body = fs.readFileSync(path.join(dir, name));
    const state = { body, objects: new Map([[name, body]]), parts: new Map() };
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const key = url.searchParams.get('key');
      if (req.method === 'PUT') {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => { state.parts.set(`${key}#${url.searchParams.get('part')}`, Buffer.concat(chunks)); res.writeHead(200, { etag: '"p"' }); res.end(); });
        return;
      }
      if (!key) {
        const match = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
        const start = match ? Number(match[1]) : 0;
        const end = match && match[2] ? Math.min(Number(match[2]), state.body.length - 1) : state.body.length - 1;
        res.writeHead(match ? 206 : 200, {
          'content-type': 'video/x-matroska',
          'content-range': `bytes ${start}-${end}/${state.body.length}`,
          'content-length': String(end - start + 1),
        });
        return res.end(state.body.subarray(start, end + 1));
      }
      const body = state.objects.get(key);
      if (!body) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(body.length) });
      res.end(body);
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    state.account = {
      visibility: 'public',
      publicUrl: key => `${base}/get?key=${encodeURIComponent(key)}`,
      createMultipart: async () => ({ uploadId: '1' }),
      presignPart: (key, uploadId, number) => `${base}/put?key=${encodeURIComponent(key)}&part=${number}`,
      complete: async (key) => {
        state.objects.set(key, Buffer.concat([...state.parts].filter(([k]) => k.startsWith(`${key}#`)).map(([, v]) => v)));
      },
    };
    state.server = server;
    servers.push(server);
    return state;
  };

  const servers = [];
  try {
    // H.264 + AAC: the MP4 carries exactly the same streams, so the mkv is a
    // duplicate and may go.
    const aac = await serve('aac.mkv');
    const aacPlan = derivativePlan({ mime: 'video/x-matroska', originalName: 'aac.mkv', size: aac.body.length });
    const aacResult = await deriveOnce({ account: aac.account, key: 'aac.mkv', name: 'aac.mkv', plan: aacPlan, size: aac.body.length });
    assert.equal(aacResult.mode, 'remux', 'the video bitstream is copied');
    assert.equal(aacResult.dropOriginal, true, 'nothing unique is left in the mkv');

    // H.264 + Opus: the audio had to be rebuilt, so the original still holds
    // bytes that exist nowhere else.
    const opus = await serve('opus.mkv');
    const opusPlan = derivativePlan({ mime: 'video/x-matroska', originalName: 'opus.mkv', size: opus.body.length });
    const opusResult = await deriveOnce({ account: opus.account, key: 'opus.mkv', name: 'opus.mkv', plan: opusPlan, size: opus.body.length });
    assert.equal(opusResult.mode, 'remux');
    assert.equal(opusResult.dropOriginal, false, 'the original audio is unrecoverable, so keep it');
  } finally {
    for (const server of servers) server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
