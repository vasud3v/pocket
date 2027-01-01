'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseMediaPlaylist,
  buildMasterPlaylist,
  buildMediaPlaylist,
  uploadRenditionSegments,
  verifySegmentsReady,
  resolveSegmentUrl,
  deleteDiscordHlsMessages,
  needsVideoRepair,
  buildRepairHlsArgs,
} = require('../src/hlsDiscord');

test('parseMediaPlaylist extracts ordered segments and durations', () => {
  const sample = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:10',
    '#EXTINF:10.000,',
    'seg_000.ts',
    '#EXTINF:8.500,',
    'seg_001.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const segs = parseMediaPlaylist(sample);
  assert.equal(segs.length, 2);
  assert.deepEqual(segs[0], { index: 0, filename: 'seg_000.ts', durationSec: 10 });
  assert.deepEqual(segs[1], { index: 1, filename: 'seg_001.ts', durationSec: 8.5 });
});

test('buildMasterPlaylist sorts highest quality first and formats URLs', () => {
  const out = buildMasterPlaylist([
    { quality: 480, bandwidth: 900000, width: 854 },
    { quality: 1080, bandwidth: 4200000, width: 1920 },
  ], 'demo.mp4');
  assert.match(out, /#EXTM3U/);
  assert.ok(out.indexOf('1080.m3u8') < out.indexOf('480.m3u8'));
  assert.match(out, /\/api\/hls\/demo\.mp4\/discord\/1080\.m3u8/);
});

test('buildMediaPlaylist produces valid VOD playlist pointing to Discord segments', () => {
  const out = buildMediaPlaylist('abc.mp4', 720, [
    { seg_index: 1, duration_sec: 5.5 },
    { seg_index: 0, duration_sec: 10.0 },
  ]);
  assert.match(out, /#EXT-X-TARGETDURATION:10/);
  assert.match(out, /#EXT-X-ENDLIST/);
  assert.ok(out.indexOf('/720/0.ts') < out.indexOf('/720/1.ts'));
});

test('uploadRenditionSegments skips already-saved segments and enforces size cap', async () => {
  const saved = [];
  const res = await uploadRenditionSegments({
    fileName: 'clip.mp4',
    quality: 720,
    segments: [
      { index: 0, filename: '0.ts', durationSec: 10 },
      { index: 1, filename: '1.ts', durationSec: 10 },
    ],
    existingSegments: [{ quality: 720, seg_index: 0, message_id: 'm0', channel_id: 'c0' }],
    readSegment: async () => Buffer.alloc(1024, 1),
    uploadAttachment: async ({ segIndex }) => ({ botId: 'spoke-1', channelId: 'c1', messageId: `m${segIndex}` }),
    saveSegment: async (row) => { saved.push(row); },
  });
  assert.equal(res.skipped, 1);
  assert.equal(res.uploaded, 1);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].seg_index, 1);

  await assert.rejects(
    () => uploadRenditionSegments({
      fileName: 'big.mp4',
      quality: 1080,
      segments: [{ index: 0, filename: '0.ts', durationSec: 10 }],
      readSegment: async () => Buffer.alloc(200),
      maxSegmentBytes: 100,
      uploadAttachment: async () => ({ botId: 's1', channelId: 'c1', messageId: 'm1' }),
      saveSegment: async () => {},
    }),
    (err) => err.code === 'segment_too_large'
  );
});

test('verifySegmentsReady catches missing segments and failed spot checks', async () => {
  const bad = await verifySegmentsReady({
    expectedCount: 3,
    uploadedSegments: [
      { seg_index: 0, channel_id: 'c', message_id: 'm0' },
      { seg_index: 2, channel_id: 'c', message_id: 'm2' },
    ],
  });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.missing, [1]);

  const good = await verifySegmentsReady({
    expectedCount: 2,
    uploadedSegments: [
      { seg_index: 0, channel_id: 'c', message_id: 'm0' },
      { seg_index: 1, channel_id: 'c', message_id: 'm1' },
    ],
    spotCheck: async () => true,
  });
  assert.equal(good.ok, true);
  assert.equal(good.count, 2);
});

test('resolveSegmentUrl refreshes expired URLs and caches results', async () => {
  let fetches = 0;
  const seg = { channel_id: 'c9', message_id: 'm9', attachment_id: 'a9', cdn_url: 'https://old', cdn_expires_at: 1 };
  const u1 = await resolveSegmentUrl(seg, {
    now: 100000,
    fetchMessageUrl: async () => {
      fetches += 1;
      return { url: 'https://fresh-cdn/seg.ts', expiresAt: 100000 + 3600 * 1000 };
    },
  });
  const u2 = await resolveSegmentUrl(seg, {
    now: 105000,
    fetchMessageUrl: async () => {
      fetches += 1;
      return { url: 'https://should-not-hit', expiresAt: 999999999 };
    },
  });
  assert.equal(u1, 'https://fresh-cdn/seg.ts');
  assert.equal(u2, 'https://fresh-cdn/seg.ts');
  assert.equal(fetches, 1);

  let persisted = null;
  const u3 = await resolveSegmentUrl(seg, {
    now: 106000,
    forceRefresh: true,
    fetchMessageUrl: async () => {
      fetches += 1;
      return { url: 'https://refreshed-cdn/seg.ts', expiresAt: 100000 + 7200 * 1000 };
    },
    persistUrl: async (_s, url, exp) => { persisted = { url, exp }; },
  });
  assert.equal(u3, 'https://refreshed-cdn/seg.ts');
  assert.equal(fetches, 2);
  assert.equal(persisted.url, 'https://refreshed-cdn/seg.ts');
});

test('deleteDiscordHlsMessages deduplicates shared message IDs and counts failures', async () => {
  const removed = [];
  const res = await deleteDiscordHlsMessages([
    { channel_id: 'c1', message_id: 'm1' },
    { channel_id: 'c1', message_id: 'm1' }, // duplicate
    { channel_id: 'c1', message_id: 'm2' },
  ], {
    paceMs: 0,
    removeMessage: async (s) => {
      removed.push(s.message_id);
      if (s.message_id === 'm2') throw new Error('gone');
    },
  });
  assert.deepEqual(removed, ['m1', 'm2']);
  assert.deepEqual(res, { deleted: 1, failed: 1, total: 2 });
});

test('needsVideoRepair detects non-web codecs, 10-bit pixFmt, and corrupt streams', () => {
  assert.equal(needsVideoRepair({ videoCodec: 'h264', audioCodec: 'aac', pixFmt: 'yuv420p' }).repair, false);
  const hevc = needsVideoRepair({ videoCodec: 'hevc', audioCodec: 'ac3', pixFmt: 'yuv420p10le' });
  assert.equal(hevc.repair, true);
  assert.ok(hevc.reasons.some(r => r.includes('hevc')));
  assert.ok(hevc.reasons.some(r => r.includes('ac3')));
  assert.ok(hevc.reasons.some(r => r.includes('yuv420p10le')));
});

test('buildRepairHlsArgs sets fault-tolerant flags, H.264 yuv420p, stereo AAC, and aligned keyframes', () => {
  const args = buildRepairHlsArgs({
    inputPath: 'in.mkv',
    playlistPath: 'out.m3u8',
    segmentPattern: 'seg_%05d.ts',
    segmentSeconds: 10,
    height: 720,
  });
  assert.ok(args.includes('+genpts+discardcorrupt'));
  assert.ok(args.includes('ignore_err'));
  assert.ok(args.includes('libx264'));
  assert.ok(args.includes('aac'));
  assert.ok(args.includes('expr:gte(t,n_forced*10)'));
});

test('makeSafeNonce guarantees <=25 chars and prevents truncation collisions', () => {
  const { makeSafeNonce } = require('../src/hlsDiscord');
  const short = makeSafeNonce('clip.mp4', 720, 5);
  assert.equal(short, 'clipmp4720p5');
  assert.ok(short.length <= 25);

  const a = makeSafeNonce('very-long-release-filename-part-one-2026.mp4', 1080, 12);
  const b = makeSafeNonce('very-long-release-filename-part-two-2026.mp4', 1080, 12);
  assert.ok(a.length <= 25 && b.length <= 25);
  assert.notEqual(a, b);
});

test('uploadRenditionSegments runs in parallel, sorts deterministically, and cleans up', async () => {
  let active = 0;
  let maxActive = 0;
  const cleaned = [];
  const segments = [0, 1, 2, 3, 4, 5].map(i => ({ index: i, durationSec: 10, size: 100 }));
  const res = await uploadRenditionSegments({
    fileName: 'par.mp4',
    quality: 720,
    segments,
    concurrency: 3,
    readSegment: async () => Buffer.alloc(100, 1),
    uploadAttachment: async ({ segIndex }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(r => setTimeout(r, (6 - segIndex) * 8));
      active -= 1;
      return { botId: 'b1', channelId: 'c1', messageId: 'm' + segIndex };
    },
    saveSegment: async () => {},
    onSegmentSaved: async (seg) => { cleaned.push(seg.index); },
  });
  assert.equal(res.uploaded, 6);
  assert.ok(maxActive >= 2, `expected parallel uploads, got maxActive=${maxActive}`);
  assert.deepEqual(res.segments.map(s => s.seg_index), [0, 1, 2, 3, 4, 5]);
  assert.equal(cleaned.length, 6);
});

test('uploadRenditionSegments fails fast on pre-flight oversize segment', async () => {
  let called = 0;
  await assert.rejects(
    () => uploadRenditionSegments({
      fileName: 'big.mp4',
      quality: 1080,
      segments: [
        { index: 0, durationSec: 10, size: 100 },
        { index: 1, durationSec: 10, size: 9999 },
      ],
      maxSegmentBytes: 1000,
      concurrency: 2,
      readSegment: async () => { called += 1; return Buffer.alloc(100); },
      uploadAttachment: async () => { called += 1; return { channelId: 'c', messageId: 'm' }; },
      saveSegment: async () => {},
    }),
    err => err && err.code === 'segment_too_large',
  );
  assert.equal(called, 0);
});
