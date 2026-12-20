'use strict';

// P6 contract: never upscale, never blow the encode budget, and produce rungs a
// player can actually select. The real encode test at the bottom uses ffmpeg when
// it is available, because a policy that cannot be encoded is worthless.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  planLadder, runLadder, ffmpegLadderArgs, topRungFor, LADDER_MIN_BYTES, RUNGS,
} = require('../src/archive/ladder');

const MB = 1024 * 1024;

test('a 4K source gets a 4K rung, and nothing above the source', () => {
  const plan = planLadder({ height: 2160, durationSeconds: 30, size: 900 * MB, budgetMinutes: 999 });
  assert.equal(plan.heights[0], 2160);
  assert.ok(plan.heights.every(h => h <= 2160));
  assert.ok(plan.heights.includes(720));
});

test('nothing is ever upscaled', () => {
  const plan = planLadder({ height: 1080, durationSeconds: 60, size: 500 * MB, budgetMinutes: 999 });
  assert.deepEqual(plan.heights, [1080, 720, 480, 360]);
  assert.ok(!plan.heights.includes(1440));
  assert.ok(!plan.heights.includes(2160));
});

test('a non-standard source height rounds down to a real rung', () => {
  // 1000p is not a rung: 720 is the largest that does not upscale.
  assert.equal(topRungFor(1000), 720);
  assert.equal(topRungFor(2160), 2160);
  assert.equal(topRungFor(3840), 2160);
  assert.equal(topRungFor(300), null);
});

test('a ladder below 360p is pointless and is not planned', () => {
  const plan = planLadder({ height: 300, size: 100 * MB });
  assert.deepEqual(plan.heights, []);
  assert.match(plan.reason, /smaller than the smallest rung/);
});

test('a tiny file needs no ladder at all', () => {
  const plan = planLadder({ height: 2160, size: LADDER_MIN_BYTES - 1 });
  assert.deepEqual(plan.heights, []);
  assert.match(plan.reason, /too small/);
});

test('an unknown height produces no plan instead of a guess', () => {
  const plan = planLadder({ height: 0, size: 900 * MB });
  assert.deepEqual(plan.heights, []);
  assert.equal(plan.reason, 'unknown source height');
});

test('the encode budget trims low rungs, never the top one', () => {
  // 90 minutes of 4K: x264 at 2160 is ~3.8x realtime, so 999 minutes is generous
  // and 200 is not. The top rung must survive either way.
  const generous = planLadder({ height: 2160, durationSeconds: 90 * 60, size: 9 * 1024 * MB, budgetMinutes: 999 });
  assert.equal(generous.heights[0], 2160);
  assert.ok(generous.heights.length >= 3);

  const tight = planLadder({ height: 2160, durationSeconds: 90 * 60, size: 9 * 1024 * MB, budgetMinutes: 400 });
  assert.equal(tight.heights[0], 2160, 'fidelity is kept even when the budget is tight');
  assert.ok(tight.heights.length < generous.heights.length);
  assert.ok(tight.skipped.length >= 1);
  assert.match(tight.skipped[0].reason, /budget/);
});

test('hardware encoding buys more rungs in the same budget', () => {
  const software = planLadder({ height: 2160, durationSeconds: 60 * 60, size: 9 * 1024 * MB, encoder: 'libx264', budgetMinutes: 500 });
  const hardware = planLadder({ height: 2160, durationSeconds: 60 * 60, size: 9 * 1024 * MB, encoder: 'h264_nvenc', budgetMinutes: 500 });
  assert.ok(hardware.estimatedMinutes < software.estimatedMinutes);
  assert.ok(hardware.heights.length >= software.heights.length);
});

test('maxRungs caps the ladder but keeps the highest rungs', () => {
  const plan = planLadder({ height: 2160, durationSeconds: 30, size: 900 * MB, budgetMinutes: 999, maxRungs: 2 });
  assert.deepEqual(plan.heights, [2160, 1440]);
});

test('an impossible budget still produces nothing rather than a broken plan', () => {
  const plan = planLadder({ height: 2160, durationSeconds: 3 * 60 * 60, size: 9 * 1024 * MB, budgetMinutes: 1 });
  assert.ok(plan.heights.length === 0 || plan.heights.length === 1);
  assert.equal(plan.heights[0], 2160, 'when one rung is forced, it is the top one');
});

test('ffmpeg args map every rung in one invocation with a bitrate ceiling each', () => {
  const args = ffmpegLadderArgs({ inputFile: 'in.mp4', outDir: 'out', outputs: [{ height: 2160 }, { height: 720 }] });
  const joined = args.join(' ');
  assert.match(joined, /-filter_complex/);
  assert.match(joined, /split=2/);
  assert.match(joined, /scale=-2:2160/);
  assert.match(joined, /scale=-2:720/);
  assert.match(joined, /-maxrate 18000k/, '2160 keeps its ceiling');
  assert.match(joined, /-maxrate 2800k/, '720 keeps its ceiling');
  assert.match(joined, /\+faststart/, 'the moov atom goes in front so it streams');
  assert.match(joined, /out[\\/]2160p\.mp4/);
});

test('nvenc args use constant-quality mode rather than CRF', () => {
  const args = ffmpegLadderArgs({ inputFile: 'in.mp4', outDir: 'out', outputs: [{ height: 1080 }], encoder: 'h264_nvenc' });
  const joined = args.join(' ');
  assert.match(joined, /h264_nvenc/);
  assert.match(joined, /-cq \d+/);
  assert.ok(!/-crf/.test(joined));
});

/* --------------------------- real ffmpeg check --------------------------- */

const ffmpeg = process.env.HF_FFMPEG_PATH || 'ffmpeg';
const hasFfmpeg = spawnSync(ffmpeg, ['-version'], { encoding: 'utf8' }).status === 0;
const skip = hasFfmpeg ? false : 'ffmpeg not available';

test('a real 4K source produces a real playable rung', { skip, timeout: 300_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mparch-ladder-'));
  const source = path.join(dir, 'src.mp4');
  // 1 second of 3840x2160 testsrc: synthetic, tiny, and genuinely 4K.
  const made = spawnSync(ffmpeg, [
    '-y', '-f', 'lavfi', '-i', 'testsrc2=size=3840x2160:rate=24:duration=1',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '30', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', source,
  ], { encoding: 'utf8' });
  assert.equal(made.status, 0, `could not synthesise a 4K source: ${made.stderr}`);

  const plan = planLadder({ height: 2160, durationSeconds: 1, size: fs.statSync(source).size * 0 + 16 * MB, budgetMinutes: 30, maxRungs: 2 });
  assert.equal(plan.heights[0], 2160);

  const result = await runLadder({
    inputFile: source,
    outDir: path.join(dir, 'out'),
    plan,
    ffmpegPath: ffmpeg,
    logger: { log() {}, warn() {} },
  });

  assert.ok(result.renditions.length >= 1, 'at least one rung was produced');
  const fourK = result.renditions.find(r => r.height === 2160);
  assert.ok(fourK, 'the 2160 rung exists');
  assert.ok(fourK.size > 0);

  // Prove the output really is 2160p and really is playable, not just a file.
  const probe = spawnSync(ffmpeg.replace(/ffmpeg(\.exe)?$/i, m => (m.includes('.exe') ? 'ffprobe.exe' : 'ffprobe')), [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', fourK.filePath,
  ], { encoding: 'utf8' });
  assert.match(String(probe.stdout).trim(), /^3840,2160$/);

  fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------- orientation handling ------------------------- */

test('a portrait phone clip is judged by its short side, not its height', () => {
  // 1080x1920 is a 1080p video, NOT a 1920p one: without this a common phone
  // recording would be planned as if it were taller than 1440p.
  const portrait = planLadder({ width: 1080, height: 1920, durationSeconds: 30, size: 500 * MB, budgetMinutes: 999 });
  const landscape = planLadder({ width: 1920, height: 1080, durationSeconds: 30, size: 500 * MB, budgetMinutes: 999 });
  assert.deepEqual(portrait.heights, landscape.heights);
  assert.deepEqual(portrait.heights, [1080, 720, 480, 360]);
  assert.equal(portrait.portrait, true);
  assert.equal(landscape.portrait, false);
});

test('portrait rungs scale the width, so the short side is what shrinks', () => {
  const args = ffmpegLadderArgs({
    inputFile: 'in.mp4', outDir: 'out', outputs: [{ height: 720 }], portrait: true,
  });
  assert.match(args.join(' '), /scale=720:-2/, 'portrait fixes the width');
  const landscape = ffmpegLadderArgs({ inputFile: 'in.mp4', outDir: 'out', outputs: [{ height: 720 }] });
  assert.match(landscape.join(' '), /scale=-2:720/, 'landscape fixes the height');
});

test('a real portrait 4K clip produces a portrait 1080 rung, not an upscale', { skip, timeout: 300_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mparch-portrait-'));
  const source = path.join(dir, 'portrait.mp4');
  const made = spawnSync(ffmpeg, [
    '-y', '-f', 'lavfi', '-i', 'testsrc2=size=2160x3840:rate=24:duration=1',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '32', '-pix_fmt', 'yuv420p', source,
  ], { encoding: 'utf8' });
  assert.equal(made.status, 0, `could not synthesise a portrait source: ${made.stderr}`);

  const plan = planLadder({ width: 2160, height: 3840, durationSeconds: 1, size: 16 * MB, budgetMinutes: 30, maxRungs: 1 });
  assert.equal(plan.heights[0], 2160);
  assert.equal(plan.portrait, true);

  const result = await runLadder({
    inputFile: source, outDir: path.join(dir, 'out'), plan, ffmpegPath: ffmpeg,
    logger: { log() {}, warn() {} },
  });
  const rung = result.renditions.find(r => r.height === 2160);
  assert.ok(rung, 'the rung exists');

  const probe = spawnSync(ffmpeg.replace(/ffmpeg(\.exe)?$/i, m => (m.includes('.exe') ? 'ffprobe.exe' : 'ffprobe')), [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', rung.filePath,
  ], { encoding: 'utf8' });
  // Portrait: the SHORT side is 2160, so width 2160 and height 3840.
  assert.match(String(probe.stdout).trim(), /^2160,3840$/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an mp4 recovered without a mime type still counts as video', () => {
  // Orphan-crawled blobs carry application/octet-stream, so a mime-only filter hid
  // the largest real videos in the archive from the ladder.
  const { isVideoBlob } = require('../src/archive/ladder');
  assert.equal(isVideoBlob({ mime: 'video/mp4' }, []), true);
  assert.equal(isVideoBlob({ mime: 'application/octet-stream' }, [{ filename: 'clip.mp4', name: 'discord:1:2:3' }]), true);
  assert.equal(isVideoBlob({ mime: 'application/octet-stream' }, [{ filename: '', name: 'hf:acct:f/12/5e/125e21b6c52b897370026f21.mp4' }]), true);
  assert.equal(isVideoBlob({ mime: 'image/png' }, [{ filename: 'shot.png', name: 'x' }]), false);
  assert.equal(isVideoBlob({ mime: 'application/octet-stream' }, []), false);
});

test('a listed-but-unusable GPU encoder is not picked', () => {
  // h264_nvenc appears in every ffmpeg build's encoder list; on a GPU-less runner
  // the first real encode dies at frame 0. Only an encoder that passed a real
  // one-frame probe may be chosen.
  const { pickEncoder } = require('../src/derivative');
  assert.equal(pickEncoder(['h264_nvenc'], { h264_nvenc: true }), 'h264_nvenc');
  assert.equal(pickEncoder(['h264_nvenc'], { h264_nvenc: false }), 'libx264');
  assert.equal(pickEncoder(['h264_nvenc', 'h264_qsv'], { h264_nvenc: false, h264_qsv: true }), 'h264_qsv');
  assert.equal(pickEncoder([], {}), 'libx264');
});
