'use strict';

// Derivative transcoding for formats that browsers and Discord clients
// cannot play inline (QuickTime .mov, HEIC/HEIF photos).
//
// The large-upload path sends bytes browser -> bucket, so the server only
// learns a derivative is needed at completion time. This module then, as a
// background job (never blocking the upload response):
//   1. downloads the original object (stall-guarded),
//   2. converts it with ffmpeg — remux-only when the video is already
//      H.264 (bitstream copy, audio transcoded only if needed), otherwise
//      hardware encode when available, else quality software encode,
//   3. uploads the derivative next to the original in the same bucket,
//   4. reports back so the caller can mark the row ready.
// Serving prefers the derivative once ready; the original object is kept
// untouched (reachable with ?original=1). Any failure leaves the original
// serving exactly as before. Every stage has a timeout so one bad file can
// never wedge the (sequential) queue.

const { spawn } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const { mkdtemp } = require('./tmp');
const db = require('./dbAdapter');
const progress = require('./derivativeProgress');
const resumable = require('./resumableEncode');
const path = require('path');
const { config } = require('./config');
const {
  planCompression, acceptResult, ladderHeightsFor, bitrateForHeight,
} = require('./compressPlan');

const MINUTE = 60 * 1000;

// A plain <video> can only start playing once the browser has the `moov` atom.
// When an upload puts it at the end of the file, the browser must pull the whole
// object first — which is indistinguishable from "it never starts". So an MP4
// gets the same treatment QuickTime files always got: inspect it, remux to
// faststart, and build the ladder. Small MP4s are left alone (a 2 MiB clip
// cannot buffer).
const MP4_PLAN_MIN_BYTES = 8 * 1024 * 1024;

// Containers/codecs that must be normalised to MP4 before they are served.
// Sources: MDN "Web video codec guide" — H.264 in MP4 is the only combination
// every browser, phone and desktop player decodes; VP9/AV1 are conditional
// (Safari needs hardware or 17.4+) and HEVC/MPEG-2/VC-1 are not web formats.
const NOT_PLAYABLE_VIDEO = /^(mkv|avi|wmv|asf|flv|f4v|mpg|mpeg|mpe|m2v|ts|mts|m2ts|vob|ogv|webm|3gp|3g2|divx|rmvb?)$/;

// Above this size a faststart MP4 is still laddered: it is probably long or
// high-bitrate, and that is exactly the file that stalls on a phone.
const FASTSTART_SKIP_BYTES = 120 * 1024 * 1024;

// Conversion ceiling (default 10 GiB) so large 4K/HEVC videos are transcoded
// to universal H.264 yuv420p instead of playing black in browsers.
const MAX_CONVERT_BYTES = Number(process.env.DERIVATIVE_MAX_SOURCE_BYTES) > 0
  ? Number(process.env.DERIVATIVE_MAX_SOURCE_BYTES)
  : 10 * 1024 * 1024 * 1024;

function derivativePlan({ mime, originalName, size, expiresAt } = {}) {
  if (!config.large.derivativesEnabled) return null;
  if (!Number.isFinite(size) || size <= 0 || size > config.large.derivativeMaxBytes) return null;
  // Transcoding a file that is about to expire buys nothing.
  if (expiresAt && Number(expiresAt) - Date.now() < 15 * MINUTE) return null;
  const name = String(originalName || '').toLowerCase();
  const type = String(mime || '').toLowerCase();
  const ext = name.includes('.') ? name.split('.').pop() : '';
  if (ext === 'mov' || type === 'video/quicktime') {
    return { kind: 'video', container: 'mov', previewMime: 'video/mp4', previewExt: 'mp4' };
  }
  if (ext === 'mp4' || ext === 'm4v' || type === 'video/mp4' || type === 'video/x-m4v') {
    if (size < MP4_PLAN_MIN_BYTES) return null;
    return { kind: 'video', container: 'mp4', previewMime: 'video/mp4', previewExt: 'mp4' };
  }
  // Everything the browser cannot be relied on to decode becomes MP4/H.264:
  // Matroska, AVI, WMV/ASF, FLV, MPEG program/transport streams, 3GP, Ogg and
  // WebM (VP8/VP9/AV1 play in modern browsers but not in QuickTime, Windows
  // Media Player or older Safari — MP4 is the only format that plays
  // everywhere, which is what this service promises).
  // No size floor here: a 3 MiB .mkv does not play at all, unlike a small MP4.
  if (NOT_PLAYABLE_VIDEO.test(ext) || NOT_PLAYABLE_VIDEO.test(type)) {
    return { kind: 'video', container: 'other', previewMime: 'video/mp4', previewExt: 'mp4' };
  }
  if (ext === 'heic' || ext === 'heif' || type.includes('heic') || type.includes('heif')) {
    return { kind: 'image', previewMime: 'image/jpeg', previewExt: 'jpg' };
  }
  return null;
}

function previewKeyFor(key, plan) {
  const clean = String(key || '');
  if (!/\.[a-z0-9]{1,8}$/i.test(clean)) return `${clean}.${plan.previewExt}`;
  const next = clean.replace(/\.[a-z0-9]{1,8}$/i, `.${plan.previewExt}`);
  // An MP4 source already ends in .mp4: the derivative must be a NEW object,
  // never an overwrite of the bytes the user uploaded.
  return next === clean
    ? clean.replace(/\.[a-z0-9]{1,8}$/i, `.preview.${plan.previewExt}`)
    : next;
}

// Additional ladder renditions below the source height, gated by the
// compression policy: no rungs for short or small sources, and at most two,
// so the ladder cannot multiply storage for a clip that already streams fine.
function ladderHeights(sourceHeight, size, durationSeconds) {
  return ladderHeightsFor({ height: sourceHeight, size: size === undefined ? Infinity : size, durationSeconds });
}

function renditionKeyFor(primaryKey, height) {
  return String(primaryKey).replace(/\.mp4$/i, `.${height}p.mp4`);
}

// Video bitrate ceiling per ladder rung (kbit/s). Chosen to match what the
// rung can actually show, so a slow connection streams a small file instead of
// a large one scaled down.
const RUNG_MAX_KBPS = { 360: 900, 480: 1400, 720: 2800, 1080: 5500, 1440: 9000, 2160: 18000 };

// One ffmpeg invocation, one decode, N scaled encodes (split filter).
function buildLadderArgs(input, outputs, opts = {}) {
  const { copyAudio = false, tonemap = false, fps } = opts;
  const splits = outputs.map((_, i) => `[f${i}]`).join('');
  const prefix = tonemap ? 'tonemap=tonemap=mobius:desat=0,' : '';
  const filters = outputs
    .map((out, i) => `[f${i}]${prefix}scale=-2:${out.height}:flags=bicubic,setsar=1[v${i}]`)
    .join(';');
  const args = ['-y', '-i', input, '-filter_complex', `[0:v]split=${outputs.length}${splits};${filters}`];
  const envPreset = (process.env.DERIVATIVE_X264_PRESET || '').trim();
  const preset = envPreset && envPreset !== 'auto' ? envPreset : 'veryfast';
  outputs.forEach((out, i) => {
    const crf = out.height <= 480 ? '22' : out.height <= 720 ? '20' : '19';
    args.push('-map', `[v${i}]`, '-map', '0:a:0?', '-c:v', 'libx264', '-preset', preset, '-crf', crf, '-profile:v', 'high');
    // CRF alone lets a noisy source produce a 1080p rung bigger than its 4K
    // parent. A ceiling per rung keeps the ladder meaningful on slow links.
    const cap = bitrateForHeight(out.height);
    if (cap) args.push('-maxrate', `${cap}k`, '-bufsize', `${cap * 2}k`);
    appendGop(args, fps);
    if (copyAudio) args.push('-c:a', 'copy');
    else {
      args.push('-c:a', 'aac', '-ar', '48000', '-b:a', `${(opts.audio && opts.audio.bitrateKbps) || 96}k`);
      if (opts.audio && opts.audio.channels) args.push('-ac', String(opts.audio.channels));
    }
    if (tonemap) args.push('-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv');
    args.push('-tag:v', 'avc1', '-pix_fmt', 'yuv420p', '-sn', '-dn', '-movflags', '+faststart', out.path);
  });
  return args;
}

const HW_ENCODERS = ['h264_nvenc', 'h264_qsv', 'h264_amf'];

function buildFfmpegArgs(kind, input, output, {
  encoder = 'libx264', hwaccel = false, copyAudio = false,
  preset = 'veryfast', crf = '20', tonemap = false, fps, maxrateKbps = null, audio = null,
  avSyncAnalysis = null,
} = {}) {
  if (kind === 'image') return ['-y', '-i', input, '-q:v', '3', output];
  const args = [];
  if (hwaccel) {
    // The decode accelerator must match the encoder family. NVENC frames come
    // from CUDA; handing it d3d11va-decoded frames made every hardware attempt
    // die with "nothing was written" and silently fall back to libx264 — the
    // GPU sat idle while the CPU did the encode. QSV wants its own session;
    // AMF is happy with d3d11va.
    const decode = /nvenc$/.test(encoder) ? 'cuda' : encoder === 'h264_qsv' ? 'qsv' : 'd3d11va';
    args.push('-hwaccel', decode);
  }
  args.push('-y', '-fflags', '+genpts+discardcorrupt', '-err_detect', 'ignore_err', '-i', input);
  if (encoder === 'remux') {
    // Bitstream copy: no decode/encode at all, just a container change.
    // Explicitly map video + optional audio to drop data/teletext tracks
    // commonly embedded in .ts captures that MP4 cannot carry.
    args.push('-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy');
  } else if (encoder === 'libx264') {
    // Software path: bicubic downscale (fast & clean for web), optional
    // HDR->SDR tonemap, High Profile + CABAC for quality/compatibility.
    const chain = [];
    if (tonemap) chain.push('tonemap=tonemap=mobius:desat=0');
    // Both dimensions must end up even: yuv420p 4:2:0 cannot store an odd
    // width or height, and ffmpeg fails hard when it happens.
    chain.push("scale='trunc(min(3840,iw)/2)*2':'trunc(min(2160,ih)/2)*2':flags=bicubic", 'setsar=1', 'format=yuv420p');
    args.push('-vf', chain.join(','), '-c:v', 'libx264', '-preset', preset, '-crf', crf, '-profile:v', 'high');
    if (maxrateKbps) args.push('-maxrate', `${maxrateKbps}k`, '-bufsize', `${maxrateKbps * 2}k`);
    appendGop(args, fps);
  } else {
    args.push('-vf', "scale='trunc(min(3840,iw)/2)*2':'trunc(min(2160,ih)/2)*2':flags=lanczos,setsar=1,format=yuv420p");
    if (encoder === 'h264_nvenc') {
      args.push('-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', '19', '-profile:v', 'high', '-pix_fmt', 'yuv420p');
    } else if (encoder === 'h264_qsv') {
      args.push('-c:v', 'h264_qsv', '-preset', 'veryfast', '-global_quality', '20', '-profile:v', 'high');
    } else if (encoder === 'h264_amf') {
      args.push('-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'cqp', '-qp', '20', '-profile:v', 'high');
    } else {
      args.push('-c:v', 'libx264', '-preset', preset, '-crf', crf, '-profile:v', 'high');
    }
    if (maxrateKbps) args.push('-maxrate', `${maxrateKbps}k`, '-bufsize', `${maxrateKbps * 2}k`);
    appendGop(args, fps);
  }
  if (copyAudio) args.push('-c:a', 'copy');
  else {
    // AAC-LC 48 kHz: the audio half of "plays everywhere". The bitrate never
    // exceeds what the source already spent (a 64k voice track re-encoded at
    // 160k is 2.5x the bytes for nothing), and mono stays mono.
    if (avSyncAnalysis && avSyncAnalysis.needsFix) {
      const syncArgs = require('./avSync').buildAvSyncFilterArgs(avSyncAnalysis);
      for (let i = 0; i < syncArgs.length; i += 2) {
        if (syncArgs[i] === '-fps_mode' && encoder === 'remux') continue;
        args.push(syncArgs[i], syncArgs[i + 1]);
      }
    }
    args.push('-c:a', 'aac', '-ar', '48000', '-b:a', `${(audio && audio.bitrateKbps) || 128}k`);
    if (audio && audio.channels) args.push('-ac', String(audio.channels));
  }
  if (tonemap && encoder === 'libx264') {
    args.push('-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv');
  }
  appendMp4Tail(args, output);
  return args;
}

// Everything an MP4 needs to be a *universal* file rather than merely valid:
//   avc1    - the sample entry QuickTime/Windows expect for H.264
//   yuv420p - 8-bit 4:2:0; 4:2:2 / 10-bit / 4:4:4 fail in Firefox and Safari
//   +faststart - index before media data, so playback starts immediately
//   -sn -dn - no subtitle/data tracks (MP4 subtitle tracks confuse players and
//             often come from a Matroska source)
// A 2 second GOP keeps seeking snappy (the edge chunk cache hands the player
// 4 MiB pieces; a long GOP makes every seek a decode from the last keyframe).
function appendGop(args, fps) {
  const sourceFps = Number(fps);
  if (!Number.isFinite(sourceFps) || sourceFps <= 0) return;
  const target = Math.min(60, sourceFps);
  if (sourceFps > 60) args.push('-r', String(target));
  args.push('-g', String(Math.max(1, Math.round(target * 2))));
}

function appendMp4Tail(args, output) {
  if (!args.includes('-tag:v')) args.push('-tag:v', 'avc1');
  const copyingVideo = args.includes('copy') && args.includes('-c:v');
  if (!copyingVideo) args.push('-pix_fmt', 'yuv420p');
  args.push(
    '-sn', '-dn',
    '-max_muxing_queue_size', '1024',
    '-movflags', '+faststart',
    output,
  );
}

function ffprobePath() {
  const p = config.large.ffmpegPath;
  return /ffmpeg(\.exe)?$/i.test(p)
    ? p.replace(/ffmpeg(\.exe)?$/i, m => (m.toLowerCase().includes('.exe') ? 'ffprobe.exe' : 'ffprobe'))
    : p;
}

let ffmpegPromise = null;
function hasFfmpeg() {
  if (!ffmpegPromise) {
    ffmpegPromise = new Promise(resolve => {
      const child = spawn(config.large.ffmpegPath, ['-version'], { stdio: 'ignore' });
      child.on('error', () => resolve(false));
      child.on('close', code => resolve(code === 0));
    });
  }
  return ffmpegPromise;
}

// The decision is pure so it can be tested without a GPU or an ffmpeg binary:
// pick the first hardware encoder that is both listed and proven to work.
function pickEncoder(listed, usable) {
  for (const encoder of HW_ENCODERS) {
    if (listed.includes(encoder) && usable[encoder]) return encoder;
  }
  return 'libx264';
}

// Listing an encoder proves nothing: h264_nvenc appears in every ffmpeg build,
// but without a GPU the first real encode dies instantly (frame= 0, Conversion
// failed!). The probe is an actual one-frame encode.
function probeEncoder(ffmpegPath, encoder) {
  return new Promise(resolve => {
    // 256x256, not 64x64: NVENC rejects frames below its minimum dimension
    // (the 64px probe failed on a real RTX 4050 while real encodes worked,
    // which silently demoted the GPU to QSV). Every hardware encoder accepts
    // this size.
    const args = ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
      '-i', 'color=c=black:s=256x256:d=0.1', '-frames:v', '1', '-c:v', encoder, '-f', 'null', '-'];
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    child.on('error', () => resolve(false));
    child.on('close', code => resolve(code === 0));
  });
}

let encoderPromise = null;
function detectVideoEncoder() {
  if (!encoderPromise) {
    encoderPromise = new Promise(resolve => {
      const child = spawn(config.large.ffmpegPath, ['-hide_banner', '-encoders'], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', d => { out += d; });
      child.on('error', () => resolve('libx264'));
      child.on('close', async () => {
        const listed = HW_ENCODERS.filter(encoder => new RegExp(`^\\s*V\\S*\\s+${encoder}\\b`, 'm').test(out));
        const usable = {};
        for (const encoder of listed) {
          usable[encoder] = await probeEncoder(config.large.ffmpegPath, encoder);
        }
        resolve(pickEncoder(listed, usable));
      });
    });
  }
  return encoderPromise;
}

// SVT-AV1 is only in the "full"/GPL ffmpeg builds. Absent encoder means no
// AV1 sidecar and an H.264-only result, never a failed conversion.
let av1Promise = null;
function detectAv1Encoder() {
  if (process.env.DERIVATIVE_AV1 === '0') return Promise.resolve(null);
  if (!av1Promise) {
    av1Promise = new Promise(resolve => {
      const child = spawn(config.large.ffmpegPath, ['-hide_banner', '-encoders'], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', d => { out += d; });
      child.on('error', () => resolve(null));
      child.on('close', () => resolve(/^\s*V\S*\s+libsvtav1/m.test(out) ? 'libsvtav1' : null));
    });
  }
  return av1Promise;
}

// AV1 sidecar: same picture, ~40-55% fewer bits, only for browsers that say
// they can decode it. 8-bit 4:2:0 and MP4 so Safari 17+ / Chrome / Firefox /
// Edge all agree on the container.
function buildAv1Args(input, output, { crf = '30', preset = '6', fps, copyAudio = false, audio = null, tonemap = false } = {}) {
  const chain = [];
  if (tonemap) chain.push('tonemap=tonemap=mobius:desat=0');
  chain.push("scale='trunc(min(3840,iw)/2)*2':'trunc(min(2160,ih)/2)*2':flags=lanczos", 'setsar=1', 'format=yuv420p');
  const args = ['-y', '-i', input, '-vf', chain.join(','), '-c:v', 'libsvtav1', '-preset', String(preset), '-crf', String(crf), '-pix_fmt', 'yuv420p'];
  appendGop(args, fps);
  if (copyAudio) args.push('-c:a', 'copy');
  else {
    args.push('-c:a', 'aac', '-ar', '48000', '-b:a', `${(audio && audio.bitrateKbps) || 128}k`);
    if (audio && audio.channels) args.push('-ac', String(audio.channels));
  }
  args.push('-sn', '-dn', '-tag:v', 'av01', '-movflags', '+faststart', output);
  return args;
}

function probeMedia(input) {
  return new Promise(resolve => {
    const child = spawn(ffprobePath(), [
      '-v', 'error',
      '-show_entries', 'stream=codec_type,codec_name,width,height,avg_frame_rate,bit_rate,channels,profile,pix_fmt,color_space,color_transfer,color_primaries:format=duration,bit_rate',
      '-of', 'json', input,
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(null); }, 60 * 1000);
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(out);
        const streams = (parsed.streams || []).map(s => ({
          type: s.codec_type, codec: s.codec_name, width: s.width, height: s.height,
          frameRate: s.avg_frame_rate, colorSpace: s.color_space,
          colorTransfer: s.color_transfer, colorPrimaries: s.color_primaries,
          bitRate: Number(s.bit_rate) || null, channels: Number(s.channels) || null,
          profile: s.profile || null, pixFmt: s.pix_fmt || null,
        }));
        const video = streams.find(s => s.type === 'video');
        let fps = null;
        if (video && video.frameRate) {
          const [num, den] = String(video.frameRate).split('/').map(Number);
          if (num > 0 && den > 0) fps = num / den;
        }
        const transfer = video && video.colorTransfer ? String(video.colorTransfer) : '';
        const space = video && video.colorSpace ? String(video.colorSpace) : '';
        const isHdr = ['smpte2084', 'arib-std-b67', 'bt2020_10', 'bt2020_12'].includes(transfer)
          || space === 'bt2020nc' || space === 'bt2020c';
        const audioStream = streams.find(s => s.type === 'audio');
        resolve({
          videoCodec: video ? video.codec : null,
          videoBitrate: video && video.bitRate ? video.bitRate : null,
          profile: video ? video.profile : null,
          pixFmt: video ? video.pixFmt : null,
          audioBitrate: audioStream && audioStream.bitRate ? audioStream.bitRate : null,
          channels: audioStream && audioStream.channels ? audioStream.channels : null,
          width: video ? video.width : null,
          height: video ? video.height : null,
          fps,
          isHdr,
          duration: parsed.format && Number(parsed.format.duration) || null,
          audioCodecs: streams.filter(s => s.type === 'audio').map(s => s.codec),
        });
      } catch {
        resolve(null);
      }
    });
  });
}

// Every ffmpeg invocation gets an explicit thread budget. Without it each one
// takes -threads 0 (all cores), and the moment two encodes overlap they fight
// for the same cores and finish slower than one running alone.
function withThreadBudget(args, { report = false } = {}) {
  const list = Array.isArray(args) ? args.slice() : [];
  if (!list.length) return list;
  const threads = String(threadsPerJob());
  const output = list.pop();
  // -progress writes key=value lines to stdout, which is what a real percentage
  // needs; -nostats keeps the same numbers out of stderr.
  const progressArgs = report ? ['-progress', 'pipe:1', '-nostats'] : [];
  return [...list, ...progressArgs, '-threads', threads, '-filter_threads', threads, output];
}

// ffmpeg reports elapsed output time while it encodes. Divided by the source
// duration that is an honest percentage, not a guess.
function parseFfmpegProgress(text) {
  const match = /(?:out_time_ms|out_time_us)=(\d+)/.exec(String(text || ''));
  if (!match) return null;
  const micros = Number(match[1]);
  return Number.isFinite(micros) ? micros / 1e6 : null;
}

function runFfmpegArgs(args, timeoutMs, { onOutTime } = {}) {
  return new Promise((resolve, reject) => {
    const report = typeof onOutTime === 'function';
    const child = spawn(config.large.ffmpegPath, withThreadBudget(args, { report }), { stdio: ['ignore', report ? 'pipe' : 'ignore', 'pipe'] });
    let tail = '';
    let outTail = '';
    if (report) {
      child.stdout.on('data', d => {
        outTail = (outTail + d.toString()).slice(-2048);
        const seconds = parseFfmpegProgress(outTail);
        if (seconds !== null) {
          outTail = '';
          try { onOutTime(seconds); } catch { /* a bad listener must not kill the encode */ }
        }
      });
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`ffmpeg timed out after ${Math.round(timeoutMs / 1000)}s: ${tail.slice(-300)}`));
    }, timeoutMs);
    child.stderr.on('data', d => {
      tail = (tail + d.toString()).slice(-8192);
    });
    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${tail.slice(-300)}`));
    });
  });
}

function attemptBudgetMs(sizeBytes, msPerMb, minMs, maxMs) {
  const mb = (Number(sizeBytes) || 0) / (1024 * 1024);
  return Math.max(minMs, Math.min(maxMs, Math.round(mb * msPerMb)));
}

// Conversion strategy, in order:
//   1. 'remux' from the planner (H.264 that only sits in the wrong container)
//      -> stream-copy the video, transcode audio only if the MP4 cannot carry
//      it. Seconds, lossless, and the result is not bigger than the source.
//   2. Hardware encode (NVENC/QSV/AMF) when the build offers it; failure falls
//      through automatically.
//   3. Software libx264 at the planner's CRF/preset with a bitrate ceiling, so
//      the output can never be larger than the source had room for.
async function transcodeVideo(input, output, sizeBytes, probe, decision, onProgress) {
  const meta = probe || await probeMedia(input).catch(() => null);
  const plan = decision || planCompression({ probe: meta, size: sizeBytes, container: 'other' });
  const syncCheck = await require('./avSync').probeAvSync(input).catch(() => null);
  const needsAvSyncFix = Boolean(syncCheck && syncCheck.needsFix);
  if (needsAvSyncFix) {
    console.log(`[derivative] A/V sync repair (${syncCheck.reasons.join(', ')}) for ${path.basename(input)}`);
  }
  const copyAudio = !needsAvSyncFix && Boolean(meta && meta.audioCodecs.every(c => c === 'aac' || c === 'mp3'));
  const duration = Number(meta && meta.duration) || 0;
  const reporter = typeof onProgress === 'function' && duration > 0
    ? seconds => onProgress(Math.min(100, (seconds / duration) * 100))
    : undefined;
  if (plan.mode === 'remux') {
    const args = buildFfmpegArgs('video', input, output, {
      encoder: 'remux', copyAudio, audio: plan.audio, avSyncAnalysis: syncCheck,
    });
    try {
      await runFfmpegArgs(args, attemptBudgetMs(sizeBytes, 600, 2 * MINUTE, 15 * MINUTE), { onOutTime: reporter });
      return 'remux';
    } catch (remuxErr) {
      // Corrupt timestamps/packets/bitstream can reject stream copy; clean up
      // and fall through to a fault-tolerant re-encode so the video still plays.
      console.warn(`[derivative] remux failed for ${path.basename(input)}, falling back to re-encode: ${remuxErr.message}`);
      await fsp.rm(output, { force: true }).catch(() => {});
    }
  }
  const preferred = await detectVideoEncoder();
  const attempts = [];
  if (preferred !== 'libx264') {
    attempts.push({
      label: preferred,
      args: buildFfmpegArgs('video', input, output, {
        encoder: preferred, hwaccel: true, copyAudio, audio: plan.audio,
        maxrateKbps: plan.maxrateKbps, fps: meta && meta.fps, avSyncAnalysis: syncCheck,
      }),
      timeoutMs: attemptBudgetMs(sizeBytes, 2000, 5 * MINUTE, 30 * MINUTE),
    });
  }
  attempts.push({
    label: 'libx264',
    args: buildFfmpegArgs('video', input, output, {
      encoder: 'libx264',
      copyAudio,
      audio: plan.audio,
      // medium, not veryfast: at matched quality the fast preset needed 6-55%
      // more bytes. The preset then follows the session clock: slow when the
      // encode fits with room to spare, medium when it does not, fast only when
      // the session is nearly over and the alternative is no conversion at all.
      preset: presetForRemainingBudget(plan, meta, sizeBytes),
      crf: String(plan.crf),
      maxrateKbps: plan.maxrateKbps,
      tonemap: plan.tonemap,
      avSyncAnalysis: syncCheck,
      fps: meta && meta.fps,
    }),
    timeoutMs: attemptBudgetMs(sizeBytes, 9000, 5 * MINUTE, 180 * MINUTE),
  });
  let lastErr = null;
  for (const attempt of attempts) {
    try {
      await runFfmpegArgs(attempt.args, attempt.timeoutMs, { onOutTime: reporter });
      return attempt.label;
    } catch (err) {
      lastErr = err;
      await fsp.rm(output, { force: true }).catch(() => {});
    }
  }
  throw lastErr || new Error('transcode failed');
}

async function download(account, key, dest) {
  // Public buckets download anonymously; header-signed GETs against the HF
  // gateway can stall on the redirect chain, so only private buckets use
  // the signed request. Manual reader loop with a stall watchdog (stream
  // pipeline hung in tests).
  let url;
  let headers = {};
  if (account.visibility === 'public') {
    url = account.publicUrl(key);
  } else {
    const signed = account.signedGetRequest(key);
    url = signed.url;
    headers = signed.headers;
  }
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15 * MINUTE) });
  if (!res.ok || !res.body) throw new Error(`derivative source fetch failed (${res.status})`);
  const ws = fs.createWriteStream(dest);
  const finished = new Promise((resolve, reject) => {
    ws.once('finish', resolve);
    ws.once('error', reject);
  });
  const STALL_MS = 90 * 1000;
  try {
    const reader = res.body.getReader();
    for (;;) {
      let stallTimer = null;
      const stall = new Promise((_, reject) => {
        stallTimer = setTimeout(() => reject(new Error('derivative download stalled')), STALL_MS);
      });
      let chunk;
      try {
        chunk = await Promise.race([reader.read(), stall]);
      } catch (err) {
        reader.cancel().catch(() => {});
        throw err;
      } finally {
        clearTimeout(stallTimer);
      }
      if (chunk.done) break;
      if (!ws.write(chunk.value)) await new Promise(r => ws.once('drain', r));
    }
  } catch (err) {
    ws.destroy();
    await finished.catch(() => {});
    throw err;
  }
  ws.end();
  await finished;
}

async function uploadFile(account, key, mime, localPath, { onProgress } = {}) {
  const { size } = await fsp.stat(localPath);
  if (!size) throw new Error('derivative output is empty');
  const uploadId = await account.createMultipart(key, { mime });
  const partSize = config.large.partSize;
  const total = Math.max(1, Math.ceil(size / partSize));
  // Several parts in flight: a 700 MB conversion used to go up one part at a
  // time, which is what turned the last stage into ten silent minutes.
  const lanes = Math.max(1, Math.min(4, Number(config.large.partConcurrency) || 4));
  const parts = [];
  const handle = await fsp.open(localPath, 'r');
  let failed = null;
  let finished = 0;
  // 8 MiB parts should finish well within this window on any usable link.
  // Keep it tight so a stalled HF endpoint fails fast instead of pinning a job
  // in "upload 0%" for tens of minutes (the bug seen on long .ts remuxes).
  const PART_TIMEOUT_MS = Math.max(90 * 1000, Math.min(4 * MINUTE, Math.round((partSize / (1024 * 1024)) * 8 * 1000)));
  const withTimeout = (promise, ms, label) => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  };
  try {
    const uploadPart = async number => {
      const offset = (number - 1) * partSize;
      const len = Math.min(partSize, size - offset);
      const buf = Buffer.alloc(len);
      await handle.read(buf, 0, len, offset);
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const url = account.presignPart(key, uploadId, number);
          const res = await withTimeout(fetch(url, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: buf,
            signal: AbortSignal.timeout(PART_TIMEOUT_MS),
          }), PART_TIMEOUT_MS + 5000, `derivative part ${number} upload`);
          if (res.status === 200) {
            finished += 1;
            if (typeof onProgress === 'function') onProgress((finished / total) * 100);
            return { number, etag: res.headers.get('etag') };
          }
          lastErr = new Error(`derivative part ${number} failed (${res.status})`);
          // Retry on transient 4xx (expired presign / throttling) and 5xx.
          if (res.status >= 400 && res.status < 500 && ![408, 409, 425, 429].includes(res.status) && attempt === 2) {
            throw lastErr;
          }
        } catch (err) {
          lastErr = err && err.name === 'AbortError'
            ? new Error(`derivative part ${number} timed out after ${Math.round(PART_TIMEOUT_MS / 1000)}s`)
            : err;
          if (attempt === 2) throw lastErr;
        }
        await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
      }
      throw lastErr || new Error(`derivative part ${number} failed`);
    };

    let next = 1;
    const worker = async () => {
      for (;;) {
        if (failed) return;
        const number = next++;
        if (number > total) return;
        try {
          parts.push(await uploadPart(number));
        } catch (err) {
          failed = err;
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(lanes, total) }, worker));
    if (failed) throw failed;
  } catch (err) {
    try { if (typeof account.abort === 'function') await account.abort(key, uploadId); } catch { /* best-effort */ }
    throw err;
  } finally {
    await handle.close();
  }
  await account.complete(key, uploadId, parts);
  return size;
}

// Does the derivative object already exist? A session can die between
// `complete` and the row update, which leaves a perfectly good preview in the
// bucket that nobody knows about - and the next session happily re-encodes and
// re-uploads 700 MB for nothing. Adoption makes the whole step idempotent.
async function existingObject(account, key) {
  if (!account || typeof account.listObjects !== 'function' || !key) return null;
  try {
    const prefix = String(key).replace(/[^/]*$/, '');
    const rows = await account.listObjects(prefix);
    const match = (rows || []).find(row => (row.key || row.Key) === key);
    if (!match) return null;
    const size = Number(match.size || match.Size) || 0;
    return size > 0 ? { key, size, url: account.publicUrl(key) } : null;
  } catch {
    return null;
  }
}

async function readSourceHead(account, key, length = 64 * 1024) {
  let url;
  let headers = {};
  if (account.visibility === 'public') {
    url = account.publicUrl(key);
  } else {
    const signed = account.signedGetRequest(key);
    url = signed.url;
    headers = signed.headers;
  }
  const res = await fetch(url, {
    // A signed header request is bound to its own Range; never add a second.
    headers: Object.keys(headers).some(n => n.toLowerCase() === 'range')
      ? headers
      : { ...headers, range: `bytes=0-${length - 1}` },
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!res.ok && res.status !== 206) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  return Buffer.from(await res.arrayBuffer());
}

// Where does `moov` sit relative to `mdat`? That single fact decides whether a
// browser can start playing after the first kilobyte or must fetch the whole
// file first.
//
//   true  - moov before mdat: streams from byte 0
//   false - mdat first: the index is at the end, playback waits for the file
//   null  - not determinable from this window (caller falls back to encoding)
function moovBeforeMdat(buffer) {
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const size = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    if (type === 'moov') return true;
    if (type === 'mdat' || type === 'moof') return false;
    let boxSize = size;
    let headerSize = 8;
    if (size === 1) {
      if (offset + 16 > buffer.length) return null;
      boxSize = Number(buffer.readBigUInt64BE(offset + 8));
      headerSize = 16;
    }
    if (size === 0) return null; // "to end of file": nothing readable after it
    if (!Number.isFinite(boxSize) || boxSize < headerSize) return null;
    offset += boxSize;
  }
  return null;
}

// Encode a long video in checkpointed segments.
//
// Each finished segment is uploaded as soon as it exists and recorded through
// job.saveCheckpoint, so a session that dies half way leaves real work behind:
// the next session downloads the finished segments and encodes only the rest.
async function encodeInSegments({ job, access, input, output, decision, probe, durationSeconds, label, onPercent }) {
  const plan = resumable.segmentPlan(durationSeconds);
  if (!plan.length) return transcodeVideo(input, output, job.size, probe, decision, onPercent);

  const done = new Set((job.checkpoint && Array.isArray(job.checkpoint.parts) ? job.checkpoint.parts : [])
    .map(part => Number(part && part.index))
    .filter(Number.isFinite));
  const dir = await resumable.makeWorkDir();
  try {
    // Same encoder arguments as a single pass; only the window changes, which is
    // what makes the parts concatenate cleanly.
    const baseArgs = buildFfmpegArgs('video', input, output, {
      encoder: 'libx264',
      copyAudio: Boolean(probe && probe.audioCodecs && probe.audioCodecs.every(c => c === 'aac' || c === 'mp3')),
      audio: decision.audio,
      preset: decision.preset,
      crf: String(decision.crf),
      maxrateKbps: decision.maxrateKbps,
      tonemap: decision.tonemap,
      fps: probe && probe.fps,
    });

    const parts = [];
    for (const window of plan) {
      const local = resumable.localPartPath(dir, window.index);
      const key = resumable.segmentKey(label, window.index);
      if (done.has(window.index)) {
        // Resumed: the bytes are already in storage, fetch them back for the
        // concat step.
        const stored = (job.checkpoint.parts || []).find(part => Number(part.index) === window.index);
        try {
          await access.fetchObject(stored, local);
        } catch { /* fall through: re-encode this window */ }
        if (fs.existsSync(local) && fs.statSync(local).size > 0) {
          parts.push({ index: window.index, key: stored && stored.key || key, size: fs.statSync(local).size, local });
          continue;
        }
      }
      const args = resumable.segmentArgs(input, local, window.start, window.length, baseArgs);
      await runFfmpegArgs(args, attemptBudgetMs(job.size, 9000, 5 * MINUTE, 180 * MINUTE), {
        onOutTime: seconds => {
          if (typeof onPercent === 'function' && window.length > 0) {
            const within = Math.min(1, seconds / window.length);
            onPercent(((window.index + within) / plan.length) * 100);
          }
        },
      });
      const size = (await fsp.stat(local)).size;
      const stored = await job.putObject(key, 'video/mp2t', local);
      parts.push({ index: window.index, key: stored && stored.key || key, url: stored && stored.url, size });
      // Durable before the next window starts: this is the resume point.
      if (typeof job.saveCheckpoint === 'function') {
        await job.saveCheckpoint({ parts: parts.map(({ local: _local, ...rest }) => rest), complete: false });
      }
    }

    const listPath = path.join(dir, 'parts.txt');
    await fsp.writeFile(listPath, resumable.concatList(parts.map(part => part.local)));
    await runFfmpegArgs(resumable.concatArgs(listPath, output), attemptBudgetMs(job.size, 2000, 2 * MINUTE, 20 * MINUTE));
    if (typeof job.saveCheckpoint === 'function') {
      await job.saveCheckpoint({ parts: parts.map(({ local: _local, ...rest }) => rest), complete: true });
    }
    // The segments are scratch space now; the concatenated file is the result.
    if (typeof job.removeObject === 'function') {
      for (const part of parts) {
        try { await job.removeObject(part); } catch { /* best-effort cleanup */ }
      }
    }
    return 'libx264';
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// One extra encode, one extra object. Returns the rendition record, or null
// when the build has no AV1 encoder or the session is too short to spend on it.
async function encodeAv1Rendition({ job, input, probe, previewKey, dir, decision }) {
  const encoder = await detectAv1Encoder();
  if (!encoder || !decision.av1) return null;
  const plan = decision.av1;
  const height = Math.min(2160, Number(probe && probe.height) || 1080);
  const fps = Number(probe && probe.fps) || 25;
  // The sidecar must not eat the session: skip it when the remaining budget
  // cannot hold the encode with room for the upload.
  const need = estimatedEncodeMs({ durationSeconds: Number(probe && probe.duration) || 0, height, fps, preset: 'slow', threads: threadsPerJob() });
  if (need > sessionRemainingMs() * 0.5) return null;
  const key = renditionKeyFor(previewKey, height).replace(/\.mp4$/i, '.av1.mp4');
  const out = path.join(dir, `av1-${height}.mp4`);
  const audioCopied = !probe || !probe.audioCodecs || probe.audioCodecs.length === 0
    || probe.audioCodecs.every(c => c === 'aac' || c === 'mp3');
  const args = buildAv1Args(input, out, {
    crf: String(plan.crf),
    preset: plan.preset,
    fps,
    copyAudio: audioCopied,
    audio: decision.audio,
    tonemap: decision.tonemap,
  });
  await runFfmpegArgs(args, attemptBudgetMs(job.size, 20000, 5 * MINUTE, 45 * MINUTE));
  const size = (await fsp.stat(out)).size;
  if (!(size > 0)) return null;
  const stored = await job.putObject(key, 'video/mp4', out);
  return {
    codec: 'av1',
    height,
    key: (stored && stored.key) || key,
    mime: 'video/mp4',
    size: (stored && Number(stored.size)) || size,
    url: stored && stored.url,
  };
}

// Lower ladder rungs below the primary rendition. One ffmpeg invocation, one
// decode, N scaled H.264 encodes (see buildLadderArgs); each rung is uploaded
// beside the primary and returned as a rendition record. `locals` maps the
// stored object key back to its local file so the HLS packager can remux the
// ladder without downloading it again.
async function buildAdditionalRenditions({ account, job, input, inputBytes, probe, previewKey, dir, heights, decision }) {
  const result = { renditions: [], locals: new Map() };
  if (!previewKey || !Array.isArray(heights) || !heights.length) return result;
  const wanted = heights
    .map(height => Number(height))
    .filter(height => Number.isFinite(height) && height > 0)
    .sort((a, b) => b - a);
  if (!wanted.length) return result;
  const fps = Number(probe && probe.fps) || 25;
  const durationSeconds = Number(probe && probe.duration) || 0;
  const threads = threadsPerJob();
  const budget = sessionRemainingMs();
  // Leave the session room to upload: skip rungs the remaining budget cannot
  // finish instead of starting an encode that gets killed mid-way.
  const chosen = [];
  let estimateMs = 0;
  for (const height of wanted) {
    const need = estimatedEncodeMs({ durationSeconds, height, fps, preset: 'medium', threads });
    if (durationSeconds > 0 && budget > 0 && estimateMs + need > budget * 0.5) continue;
    chosen.push(height);
    estimateMs += need;
  }
  if (!chosen.length) return result;
  const outputs = chosen.map(height => ({ height, path: path.join(dir, `rung-${height}.mp4`) }));
  const audioCopied = !probe || !probe.audioCodecs || probe.audioCodecs.length === 0
    || probe.audioCodecs.every(codec => codec === 'aac' || codec === 'mp3');
  const args = buildLadderArgs(input, outputs, {
    copyAudio: audioCopied,
    tonemap: Boolean(decision && decision.tonemap),
    fps,
    audio: decision && decision.audio,
  });
  await runFfmpegArgs(args, attemptBudgetMs(inputBytes, 9000, 5 * MINUTE, 60 * MINUTE));
  const owner = job && (job.account || typeof job.fetchSource === 'function') ? job : { ...job, account };
  const access = jobAccess(owner);
  for (const out of outputs) {
    let size = 0;
    try { size = (await fsp.stat(out.path)).size; } catch { size = 0; }
    if (!(size > 0)) continue;
    const key = renditionKeyFor(previewKey, out.height);
    try {
      const stored = await access.putObject(key, 'video/mp4', out.path);
      const storedKey = (stored && stored.key) || key;
      result.renditions.push({
        height: out.height,
        key: storedKey,
        mime: 'video/mp4',
        size: (stored && Number(stored.size)) || size,
        url: stored && stored.url,
      });
      result.locals.set(storedKey, out.path);
    } catch (err) {
      console.warn(`[derivative] rung ${out.height}p upload for ${job && (job.name || job.key)} failed: ${err.message}`);
    }
  }
  return result;
}

// Where the bytes come from and where the derivative goes. The bucket path
// passes an `account` and gets the S3-style helpers below; a file on the
// Discord path passes its own three functions, so a 12 MB .mkv converts exactly
// like a 700 MB one.
function jobAccess(job) {
  const { account, key } = job;
  if (typeof job.fetchSource === 'function') {
    return {
      readHead: job.readHead || (() => readSourceHead(account, key)),
      fetchSource: job.fetchSource,
      fetchObject: job.fetchObject || (async (entry, dest) => download(account, (entry && entry.key) || key, dest)),
      putObject: job.putObject,
      removeObject: typeof job.removeObject === 'function' ? job.removeObject : null,
    };
  }
  return {
    readHead: () => readSourceHead(account, key),
    fetchSource: dest => download(account, key, dest),
    putObject: async (objectKey, mime, localPath) => ({
      key: objectKey,
      size: await uploadFile(account, objectKey, mime, localPath),
      url: account.publicUrl(objectKey),
    }),
    removeObject: account && typeof account.remove === 'function'
      ? async objectKey => account.remove(objectKey)
      : null,
  };
}

function normalizePlan(raw) {
  let cur = raw;
  for (let i = 0; i < 10 && typeof cur === 'string'; i++) {
    const trimmed = cur.trim();
    if (!trimmed) return null;
    try { cur = JSON.parse(trimmed); } catch { return null; }
  }
  return cur && typeof cur === 'object' && cur.kind ? cur : null;
}

async function deriveOnce(job) {
  const { account, key } = job;
  const plan = normalizePlan(job.plan);
  if (!plan) {
    throw new Error(`invalid conversion plan for ${job.name || key}`);
  }
  job.plan = plan;
  if (!(await hasFfmpeg())) {
    const err = new Error('ffmpeg is not available on this server');
    err.code = 'NO_FFMPEG';
    throw err;
  }
  if (plan.container === 'other' && Number(job.size) > MAX_CONVERT_BYTES) {
    // Refuse up front, before spending an hour of CPU on it.
    return { skip: true, reason: 'too-large-to-convert' };
  }
  const access = jobAccess(job);
  const previewKey = previewKeyFor(key, plan);
  const label = job.name || key;
  // A previous session may have finished the upload and died before recording
  // it. Adopt those bytes instead of converting again.
  if (job.adoptExisting !== false) {
    const adopted = await existingObject(account, previewKey);
    if (adopted) {
      const height = 0;
      console.log(`[derivative] ${label} adopted the existing ${plan.previewMime} (${Math.round(adopted.size / 1048576)} MiB)`);
      return {
        previewKey,
        previewMime: plan.previewMime,
        previewUrl: adopted.url,
        previewSize: adopted.size,
        // Rungs from a lost ladder are unknown here; the primary rendition is
        // what matters and it is a real, complete object.
        renditions: [{ height, key: previewKey, mime: plan.previewMime, size: adopted.size, url: adopted.url }],
        mode: 'adopted',
      };
    }
  }
  progress.set(label, { phase: 'download', percent: 0, mode: null });
  // A playable MP4 under the skip threshold needs no work at all. Answer that
  // from the first 64 KiB instead of downloading the whole object to find out.
  let faststart = null;
  if (plan.container === 'mp4') {
    const head = await access.readHead().catch(() => null);
    faststart = head ? moovBeforeMdat(head) : null;
    const sourceSize = Number(job.size) || 0;
    if (faststart === true && sourceSize > 0 && sourceSize <= FASTSTART_SKIP_BYTES) {
      return { skip: true, reason: 'already-streamable' };
    }
  }
  const dir = await mkdtemp('catbox-deriv-');
  try {
    const input = path.join(dir, plan.kind === 'video' ? 'source.mov' : 'source.heic');
    const outExt = plan.previewExt || (plan.kind === 'image' ? 'jpg' : 'mp4');
    const output = path.join(dir, `out.${outExt}`);
    // Bytes on disk against the expected size is an honest download percentage
    // for both storage paths, without threading a counter through each fetcher.
    const expected = Number(job.size) || 0;
    const watch = expected > 0 ? setInterval(() => {
      fsp.stat(input).then(stat => {
        progress.set(label, { phase: 'download', percent: progress.fraction(stat.size, expected) });
      }).catch(() => {});
    }, 400) : null;
    if (watch && typeof watch.unref === 'function') watch.unref();
    try {
      await access.fetchSource(input);
    } finally {
      if (watch) clearInterval(watch);
    }
    const { size: inputBytes } = await fsp.stat(input);
    if (job.stillExists && !(await job.stillExists())) throw new Error('source file no longer exists');

    if (plan.kind !== 'video') {
      await runFfmpegArgs(buildFfmpegArgs('image', input, output), attemptBudgetMs(inputBytes, 2000, 2 * MINUTE, 10 * MINUTE));
      progress.set(label, { phase: 'upload', percent: null, mode: 'image' });
      const stored = await access.putObject(previewKey, plan.previewMime, output);
      const renditions = [{ height: null, key: stored.key || previewKey, mime: plan.previewMime, size: stored.size, url: stored.url }];
      console.log(`[derivative] ${job.name || key} via image`);
      return {
        previewKey: stored.key || previewKey,
        previewMime: plan.previewMime,
        previewUrl: stored.url,
        previewSize: stored.size,
        renditions,
        storage: stored.extra || null,
        mode: 'image',
      };
    }

    // One probe decides everything: remux, encode, or nothing at all.
    progress.set(label, { phase: 'probe', percent: null });
    const probe = await probeMedia(input).catch(() => null);
    const decision = planCompression({
      probe,
      size: inputBytes,
      container: plan.container,
      durationSeconds: probe && probe.duration,
    });
    if ((!probe || !probe.videoCodec) && faststart === true) {
      // Playable already and unanalysable: converting blind could only make it
      // worse. Leave it exactly as uploaded.
      return { skip: true, reason: 'already-streamable' };
    }
    if (decision.mode === 'skip' && plan.container === 'mp4' && faststart !== true) {
      // The bitstream is fine but the index sits at the end: remux moves it for
      // a few seconds of CPU and changes no pixel.
      decision.mode = 'remux';
      decision.reason = 'faststart';
    }
    if (decision.mode === 'skip') {
      // Nothing to convert. A big playable file may still deserve its lower
      // rungs; anything else needs no work at all.
      if (!decision.ladder.length) {
        return { skip: true, reason: decision.reason };
      }
      let built = { renditions: [], locals: new Map() };
      try {
        built = await buildAdditionalRenditions({
          account, job, input, inputBytes, probe, previewKey, dir, heights: decision.ladder, decision,
        });
      } catch (err) {
        console.warn(`[derivative] ladder for ${job.name || key} failed: ${err.message}`);
      }
      const renditions = built.renditions.slice();
      if (!renditions.length) return { skip: true, reason: decision.reason };
      // The playable original MP4 is the top rung of this ladder: listing it
      // as a rendition lets the player and the HLS master offer it next to the
      // lower rungs. The row keeps preview_key = null, so the default stream
      // still resolves to the original object.
      if (plan.container === 'mp4' && account && typeof job.fetchSource !== 'function' && Number(probe && probe.height) > 0) {
        renditions.push({
          height: Number(probe.height),
          key,
          mime: 'video/mp4',
          size: inputBytes,
          url: account.publicUrl(key),
        });
        built.locals.set(key, input);
      }
      renditions.sort((a, b) => (b.height || 0) - (a.height || 0));
      let total = renditions.reduce((sum, r) => sum + (Number(r.size) || 0), 0);
      const hlsCandidates = renditions.filter(r => !r.codec && Number(r.height) > 0);
      if (hlsCandidates.length > 1 && typeof job.fetchSource !== 'function' && job.name) {
        try {
          const access = jobAccess(job.account ? job : { ...job, account });
          let addedSize = 0;
          const putObject = async (objectKey, mime, localPath, options) => {
            const stored = await access.putObject(objectKey, mime, localPath, options);
            addedSize += Number(stored && stored.size) || 0;
            return stored;
          };
          const added = await require('./hls').attachToRenditions({
            name: job.name, renditions: hlsCandidates, locals: built.locals, probe, putObject,
          });
          if (added) total += addedSize;
        } catch (err) {
          console.warn(`[derivative] hls for ${job.name || key} failed: ${err.message}`);
        }
      }
      return { previewKey: null, previewMime: null, previewUrl: null, previewSize: total, renditions, mode: 'ladder-only' };
    }

    progress.set(label, { phase: decision.mode === 'remux' ? 'remux' : 'encode', percent: 0, mode: decision.mode });
    const durationSeconds = Number(probe && probe.duration) || 0;
    // A long re-encode is split into checkpointed segments so a session that
    // ends mid-way does not throw the work away (see resumableEncode.js).
    const useSegments = Boolean(
      job.checkpoint !== undefined
      && resumable.shouldSegment(decision, durationSeconds)
      && typeof job.putObject === 'function',
    );
    const mode = useSegments
      ? await encodeInSegments({
        job, access, input, output, decision, probe, durationSeconds, label,
        onPercent: percent => progress.set(label, { phase: 'encode', percent }),
      })
      : await transcodeVideo(input, output, inputBytes, probe, decision, percent => {
        progress.set(label, { phase: decision.mode === 'remux' ? 'remux' : 'encode', percent });
      });
    const outputBytes = (await fsp.stat(output)).size;

    // Never replace something that already works with something that is not
    // smaller. In every normal path the source is unplayable (that is why we
    // are here), so this only fires if the policy ever gets it wrong.
    const verdict = acceptResult({
      sourceBytes: inputBytes,
      outputBytes,
      sourcePlayable: decision.playable,
      remuxed: mode === 'remux',
    });
    if (!verdict.accept) {
      console.warn(`[derivative] ${job.name || key} produced no gain (${verdict.reason}: ${outputBytes} vs ${inputBytes} bytes), keeping the original`);
      return { skip: true, reason: verdict.reason };
    }

    progress.set(label, { phase: 'upload', percent: 0, mode });
    const primary = await access.putObject(previewKey, plan.previewMime, output, {
      onProgress: percent => progress.set(label, { phase: 'upload', percent, mode }),
    });
    const primarySize = primary.size;
    const renditions = [{
      height: probe && probe.height ? probe.height : null,
      key: primary.key || previewKey, mime: plan.previewMime, size: primarySize, url: primary.url,
    }];
    // Reclaim the original after a successful remux or encode whose playable
    // preview is stored at a DISTINCT object key (never drop an adopted
    // object_key that IS the top rendition!). Metadata is updated before the
    // original is removed so links never 404.
    // Set KEEP_ORIGINAL_AFTER_ENCODE=1 to opt out and keep raw originals.
    const keepOriginalAfterEncode = process.env.KEEP_ORIGINAL_AFTER_ENCODE === '1';
    const distinctPreviewKey = Boolean(primary.key || previewKey) && (primary.key || previewKey) !== key;
    // A remux can still transcode audio to AAC for MP4 compatibility. Only
    // discard the original when every audio track was stream-copied; otherwise
    // the original holds audio bytes that exist nowhere else. When the probe is
    // missing we cannot prove that, so keep it.
    const audioCopied = Boolean(probe && Array.isArray(probe.audioCodecs)
      && probe.audioCodecs.every(codec => codec === 'aac' || codec === 'mp3'));
    const dropOriginal = distinctPreviewKey && !keepOriginalAfterEncode && audioCopied && (
      mode === 'remux' || (mode === 'encode' && primarySize > 0)
    );
    let totalSize = primarySize;
    const locals = new Map();
    locals.set(renditions[0].key, output);
    if (decision.ladder.length && typeof job.fetchSource !== 'function') {
      try {
        const built = await buildAdditionalRenditions({
          account, job, input, inputBytes, probe, previewKey, dir, heights: decision.ladder, decision,
        });
        for (const rendition of built.renditions) {
          renditions.push(rendition);
          totalSize += rendition.size;
        }
        for (const [objectKey, localPath] of built.locals) locals.set(objectKey, localPath);
      } catch (err) {
        console.warn(`[derivative] ladder for ${job.name || key} failed: ${err.message}`);
      }
    }
    if (decision.av1 && typeof job.fetchSource !== 'function') {
      try {
        const av1 = await encodeAv1Rendition({ job, input, probe, previewKey, dir, decision });
        if (av1) { renditions.push(av1); totalSize += av1.size; }
      } catch (err) {
        console.warn(`[derivative] av1 for ${job.name || key} failed: ${err.message}`);
      }
    }
    // Adaptive streaming: package the H.264 ladder into Discord HLS segments
    // when enabled (uploads all qualities to Discord, verifies every segment,
    // then optionally deletes temporary HF copies so Discord handles streaming).
    // Falls back to HF HLS when Discord HLS is disabled or unavailable.
    const hlsCandidates = renditions.filter(r => !r.codec && Number(r.height) > 0);
    let discordHlsVerified = false;
    if (hlsCandidates.length > 0 && job.name && process.env.DISCORD_HLS_ENABLED !== '0') {
      try {
        const dRes = await require('./hlsDiscordPackager').packageAndUploadToDiscord({
          fileName: job.name,
          renditions: hlsCandidates,
          locals,
          dir,
          probe,
        });
        if (dRes && dRes.verified) {
          discordHlsVerified = true;
          console.log(`[derivative] ${job.name} uploaded to Discord HLS (${dRes.qualities.map(q => `${q.quality}p:${q.count}`).join(', ')})`);
          if (process.env.HF_DROP_AFTER_DISCORD !== '0' && typeof access.removeObject === 'function') {
            for (const r of hlsCandidates) {
              try {
                await access.removeObject(r.key);
              } catch (rmErr) {
                console.warn(`[derivative] HF cleanup skipped for ${r.key}: ${rmErr.message}`);
              }
            }
          }
        }
      } catch (err) {
        console.warn(`[derivative] discord-hls for ${job.name || key} failed (keeping HF copy): ${err.message}`);
      }
    }
    if (!discordHlsVerified && hlsCandidates.length > 1 && typeof job.fetchSource !== 'function' && job.name) {
      try {
        let addedSize = 0;
        const putObject = async (objectKey, mime, localPath, options) => {
          const stored = await access.putObject(objectKey, mime, localPath, options);
          addedSize += Number(stored && stored.size) || 0;
          return stored;
        };
        const added = await require('./hls').attachToRenditions({
          name: job.name, renditions: hlsCandidates, locals, probe, putObject,
        });
        if (added) totalSize += addedSize;
      } catch (err) {
        console.warn(`[derivative] hls for ${job.name || key} failed: ${err.message}`);
      }
    }
    // Best-effort subtitle sidecar while the local file is still on disk
    // (zero extra download). Always tries embedded text tracks first (0 CPU),
    // then TinyASR when available. Never fails video encoding.
    if (job.name && process.env.SUBTITLE_AUTO !== '0') {
      try {
        const subInput = locals.get(primary.key || previewKey) || input;
        const sRes = await require('./subtitles/worker').processLocalVideo(job.name, subInput, {
          allowAsr: process.env.SUBTITLE_ASR !== '0',
          queueIfUnavailable: process.env.SUBTITLE_QUEUE_WHEN_UNAVAILABLE === '1',
        });
        if (sRes && sRes.tracks && sRes.tracks.length) {
          console.log(`[derivative] subtitles for ${job.name}: ${sRes.mode} (${sRes.tracks.map(t => `${t.lang}:${t.source}`).join(', ')})`);
        }
      } catch (err) {
        console.warn(`[derivative] subtitles for ${job.name} skipped: ${err.message}`);
      }
    }
    renditions.sort((a, b) => (b.height || 0) - (a.height || 0));
    console.log(`[derivative] ${job.name || key} via ${mode} (${decision.reason}, crf ${decision.crf || '-'}, ${renditions.length} rendition(s), ${Math.round(outputBytes / 1024)} KiB${dropOriginal ? ', original redundant' : ''})`);
    return {
      previewKey: primary.key || previewKey,
      previewMime: plan.previewMime,
      previewUrl: primary.url,
      previewSize: totalSize,
      renditions,
      storage: primary.extra || null,
      mode,
      dropOriginal,
    };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// Bounded worker pool. The queue used to be strictly sequential: one upload at
// a time meant a second video waited for the first to finish, and a 700 MB
// transcode is not a minute. A fixed pool of processes is the established
// answer (pool_size x threads_per_ffmpeg <= cores), and it is what keeps
// throughput up without the thrashing that unbounded parallelism causes:
// every ffmpeg defaults to -threads 0, so N of them each claim every core.
// A session is not permanent: the runner is killed at its timeout, and a
// cancelled run gets seconds. Starting an encode that cannot finish throws the
// work away, so near the end of the budget new jobs wait for the next session
// (their durable row is still there, so nothing is lost).
const SESSION_STARTED_AT = Date.now();
function sessionBudgetMs() {
  const minutes = Number(process.env.DERIVATIVE_SESSION_BUDGET_MINUTES);
  const effective = Number.isFinite(minutes) && minutes > 1 ? minutes : 330;
  return effective * 60 * 1000;
}
function sessionRemainingMs() {
  return sessionBudgetMs() - (Date.now() - SESSION_STARTED_AT);
}
// Leave room to upload the result and to let the next session take over.
const MIN_JOB_WINDOW_MS = 4 * 60 * 1000;
function canStartNewWork() {
  return sessionRemainingMs() > MIN_JOB_WINDOW_MS;
}

const mustQueue = [];   // will not play unless converted: always first
const optQueue = [];    // already plays as delivered: a ladder or faststart
const inFlight = new Set();
const queuedKeys = new Set();
let activeJobs = 0;
let peakActive = 0;
let completedJobs = 0;
let failedJobs = 0;

// A burst of bulk uploads must not turn into a multi-day encode backlog. Each
// MP4 job costs a download plus an ffmpeg pass, and this queue is sequential:
// 1000 uploads would be ~17 hours at a minute each. Past this depth an *MP4*
// job is dropped (the file already plays as delivered) and marked skipped.
//
// QuickTime and HEIC jobs are never dropped here: for those the derivative is
// what makes the file playable at all, so they go to the queue regardless.
const DEFAULT_MAX_PENDING = 24;
let droppedForCapacity = 0;

function maxPending() {
  const configured = Number(process.env.DERIVATIVE_QUEUE_MAX);
  return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_MAX_PENDING;
}

function canEnqueue(pending, max) {
  return pending < max;
}

function queueDepth() {
  return mustQueue.length + optQueue.length;
}

// How many ffmpeg processes may run at once. Default follows the core budget:
// a GitHub runner has 4 vCPU, so two encodes with two threads each keeps the
// machine fully used and responsive enough to keep serving HTTP.
function encodingSlots() {
  const configured = Number(process.env.DERIVATIVE_CONCURRENCY);
  if (Number.isFinite(configured) && configured >= 1) return Math.min(8, Math.floor(configured));
  const cores = os.cpus().length || 2;
  return Math.max(1, Math.min(3, Math.floor(cores / 2)));
}

// Threads handed to each ffmpeg. x264 threading scales sublinearly and slightly
// hurts quality, so more processes with fewer threads each beats one process
// with every core - same wall clock, better output.
// Throughput model for the preset choice. Calibrated on the runner class
// (4 cores): 1080p25 medium runs at roughly 30-35 fps with four threads; slow
// costs ~1.9x the time, fast ~0.45x. Pixel count scales it linearly, which is
// the dominant factor, and the clamp keeps an unknown fps from turning into a
// wild guess.
function estimatedEncodeMs({ durationSeconds, height, fps, preset, threads } = {}) {
  const seconds = Number(durationSeconds) || 0;
  if (!(seconds > 0)) return 0;
  const frames = seconds * Math.min(Math.max(Number(fps) || 25, 1), 60);
  const h = Number(height) || 720;
  const pixels = h >= 2160 ? 4 : h >= 1440 ? 2.2 : h >= 1080 ? 1 : h >= 720 ? 0.45 : 0.25;
  const cost = { fast: 0.45, medium: 1, slow: 1.9 }[preset] || 1;
  const rate = 34 * Math.max(1, (Number(threads) || 4) / 4);
  return Math.round((frames * pixels * cost / rate) * 1000);
}

// Spend the session's time where it buys bytes: `slow` is 5-10% smaller at
// matched quality, but only worth it when the encode still finishes with room
// to spare. Half the remaining session is the ceiling, so an encode can be
// interrupted, resumed in segments, and still leave time to upload.
const LARGE_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;

function presetForRemainingBudget(plan, meta, sizeBytes = 0) {
  const envPreset = (process.env.DERIVATIVE_X264_PRESET || '').trim();
  if (envPreset && envPreset !== 'auto') return envPreset;
  // For giant files (>2 GiB, typically 4K/HEVC on CPU-only runners), use
  // superfast at the same CRF so visual quality stays high while cutting
  // encode time ~2-3x and preventing 60-min timeout loops.
  if (envPreset !== 'auto' && Number(sizeBytes) >= LARGE_VIDEO_BYTES) return 'superfast';
  // On ephemeral CPU runners, default to veryfast for 3-5x faster turnaround.
  // Opt into the legacy budget-based slow/medium/fast ladder with DERIVATIVE_X264_PRESET=auto.
  if (envPreset !== 'auto') return (plan && plan.preset) || 'veryfast';
  const budget = sessionRemainingMs();
  if (!Number.isFinite(budget) || budget <= 0) return (plan && plan.preset) || 'veryfast';
  const threads = threadsPerJob();
  const height = Number(meta && meta.height) || 720;
  const durationSeconds = Number(meta && (meta.duration ?? meta.durationSeconds)) || 0;
  const fps = meta && meta.fps;
  const fits = preset => estimatedEncodeMs({ durationSeconds, height, fps, preset, threads }) <= budget * 0.5;
  if (fits('slow')) return 'slow';
  if (fits('medium')) return 'medium';
  return 'fast';
}

function threadsPerJob(sizeBytes = 0) {
  const configured = Number(process.env.DERIVATIVE_THREADS);
  if (Number.isFinite(configured) && configured >= 1) return Math.min(32, Math.floor(configured));
  const cores = os.cpus().length || 2;
  // Give >=2 GiB encodes all available CPU cores instead of splitting threads.
  if (Number(sizeBytes) >= LARGE_VIDEO_BYTES) return cores;
  return Math.max(1, Math.floor(cores / encodingSlots()));
}

// A 1 GiB source plus its output does not fit next to a nearly-full machine.
// Starting another encode it cannot hold is worse than waiting a slot for it.
function hasMemoryHeadroom() {
  try {
    const free = os.freemem();
    return !Number.isFinite(free) || free > 1200 * 1024 * 1024;
  } catch {
    return true;
  }
}

function jobKey(job) {
  return String((job && (job.name || job.key)) || '');
}

// Terminal state for the status readers: a finished job keeps answering for a
// few minutes so a page that is already polling sees "ready" instead of nothing.
function settle(name, phase, patch = {}) {
  try { progress.set(name, { phase, percent: phase === 'done' ? 100 : null, ...patch }); } catch { /* best-effort */ }
}

// Test seam: the pool's scheduling rules (slots, priority, dedupe) are worth
// testing without four real transcodes, so the worker function is swappable.
let deriveRunner = job => deriveOnce(job);

async function runJob(job) {
  const durableName = jobKey(job);
  let lease = null;
  if (durableName) {
    try {
      // The durable row is what makes the work survive this process: the lease
      // is renewed while the job runs, and stops being renewed if it dies.
      // The durable row may be written a tick after the in-memory enqueue (the
      // adapter can be asynchronous), so a failed claim is retried once the row
      // is visible. A row that stays claimed belongs to another worker.
      let claimed = await db.claimConversion(durableName);
      if (!claimed) {
        const existing = await db.getConversion(durableName);
        if (existing) claimed = await db.claimConversion(durableName);
        if (existing && !claimed) {
          progress.set(durableName, { phase: 'queued' });
          return;
        }
      }
      const row = await db.getConversion(durableName);
      // Skip immediately if the user deleted the file while it waited in queue.
      const currentFile = await Promise.resolve(db.getFile(durableName)).catch(() => null);
      if (currentFile && currentFile.deleted_at) {
        await Promise.resolve(db.setConversionState(durableName, 'done')).catch(() => {});
        return;
      }
      job.checkpoint = (row && row.checkpoint) || { parts: [] };
      job.saveCheckpoint = checkpoint => db.saveConversionCheckpoint(durableName, checkpoint);
      // Renew well inside the 90 s lease (every 20 s) so slow encodes never get stolen.
      lease = setInterval(() => { Promise.resolve().then(() => db.heartbeatConversion(durableName)).catch(() => {}); }, 20 * 1000);
      if (typeof lease.unref === 'function') lease.unref();
    } catch { /* the queue is an optimisation, not a prerequisite */ }
  }
  try {
    const result = await deriveRunner(job);
    if (result && result.skip) {
      // Terminal, not retryable: without this the boot-time sweep would
      // re-queue the same already-fine file on every session forever.
      console.log(`[derivative] ${job.name || job.key} left as uploaded (${result.reason})`);
      settle(job.name || job.key, 'skipped', { reason: result.reason });
      if (durableName) {
        Promise.resolve()
          .then(() => db.setConversionState(durableName, 'done', { lastError: `skipped: ${result.reason || 'no work needed'}` }))
          .catch(() => {});
      }
      if (job.onSkip) await job.onSkip(result);
      completedJobs += 1;
    } else if (job.onReady) {
      await job.onReady(result);
      settle(job.name || job.key, 'done', { mode: result && result.mode });
      if (durableName) Promise.resolve().then(() => db.setConversionState(durableName, 'done')).catch(() => {});
      completedJobs += 1;
    }
  } catch (err) {
    failedJobs += 1;
    // Missing ffmpeg is an environment gap, not a file failure: leave the row
    // pending so a later session (with ffmpeg) retries it.
    if (err.code !== 'NO_FFMPEG') {
      console.warn(`[derivative] ${job.name || job.key} failed: ${err.message}`);
      settle(job.name || job.key, 'failed', { reason: 'conversion-failed' });
      if (durableName) Promise.resolve().then(() => db.setConversionState(durableName, 'failed', { lastError: err.message })).catch(() => {});
      try { if (job.onFail) await job.onFail(err); } catch { /* best-effort */ }
    } else {
      console.warn(`[derivative] skipped, ffmpeg unavailable: ${job.name || job.key}`);
      if (durableName) Promise.resolve().then(() => db.setConversionState(durableName, 'pending', { lastError: 'ffmpeg unavailable' })).catch(() => {});
    }
  } finally {
    if (lease) clearInterval(lease);
  }
}

function pump() {
  while ((mustQueue.length || optQueue.length) && activeJobs < encodingSlots()
    && hasMemoryHeadroom() && canStartNewWork()) {
    // Convert-what-cannot-play first: an optional ladder on a file that already
    // streams must never delay a video the viewer cannot open at all.
    const job = mustQueue.length ? mustQueue.shift() : optQueue.shift();
    const key = jobKey(job);
    if (key) queuedKeys.delete(key);
    if (key && inFlight.has(key)) continue;
    if (key) inFlight.add(key);
    activeJobs += 1;
    peakActive = Math.max(peakActive, activeJobs);
    void runJob(job).finally(() => {
      activeJobs -= 1;
      if (key) inFlight.delete(key);
      pump();
    });
  }
}

function enqueueDerive(job) {
  const droppable = Boolean(job && job.plan && job.plan.container === 'mp4');
  const key = jobKey(job);
  // Offload mode (DERIVATIVE_OFFLOAD=1 on ephemeral runners): the durable row
  // below is the handoff — a GPU conversion worker leases it from the shared
  // queue. This process deliberately keeps the bytes out of its own pool, so
  // a 4-vCPU runner never burns session minutes on an x264 pass it is the
  // wrong machine for. The row is what makes the work survive either way.
  if (config.derivativeOffload) {
    Promise.resolve()
      .then(() => db.enqueueConversion({ name: job.name || key, plan: job.plan, size: job.size }))
      .catch(() => {});
    return true;
  }
  // The boot sweep can race a live upload of the same file, and a periodic
  // resume sweep can meet a job that is already waiting here: one object, one job.
  if (key && (inFlight.has(key) || queuedKeys.has(key))) return true;
  if (droppable && !canEnqueue(queueDepth(), maxPending())) {
    droppedForCapacity += 1;
    // Only noisy on the first drop, then every 25th: a burst would otherwise
    // write a thousand identical lines.
    if (droppedForCapacity === 1 || droppedForCapacity % 25 === 0) {
      console.warn(`[derivative] queue full (${queueDepth()}/${maxPending()}), skipping MP4 work for ${job.name || job.key} (${droppedForCapacity} dropped)`);
    }
    // Terminal, so the boot-time sweep does not retry it: the original bytes
    // are already playable, there is just no ladder for this file.
    if (job.onSkip) {
      Promise.resolve()
        .then(() => job.onSkip({ reason: 'queue-full', dropped: droppedForCapacity }))
        .catch(() => {});
    }
    return false;
  }
  // Priority scoring: small files (< 50 MiB) encode first for fast wins;
  // aging boost (+1 per 30 min waiting) prevents large files from starving.
  job._enqueuedAt = Date.now();
  const priorityOf = (item, now) => {
    const size = Number(item && item.size) || 0;
    const base = Number(item && item.priority) || 0;
    const smallBonus = size > 0 && size <= 50 * 1024 * 1024 ? 2 : (size > 0 && size <= 200 * 1024 * 1024 ? 1 : 0);
    const waitMins = Math.max(0, (now - (item && item._enqueuedAt || now)) / 60_000);
    const ageBonus = Math.floor(waitMins / 30);
    return base + smallBonus + ageBonus;
  };
  const insertSorted = queue => {
    queue.push(job);
    const now = Date.now();
    queue.sort((a, b) => priorityOf(b, now) - priorityOf(a, now) || ((a._enqueuedAt || 0) - (b._enqueuedAt || 0)));
  };
  // Unplayable work jumps the line: it is the difference between a file that
  // opens and one that does not.
  if (droppable) insertSorted(optQueue);
  else insertSorted(mustQueue);
  if (key) queuedKeys.add(key);
  try { progress.set(key, { phase: 'queued' }); } catch { /* best-effort */ }
  // Durable copy: if this process dies before the job finishes, the next
  // session finds the row and resumes it (segments included). The pool starts
  // only after the row exists, so a worker never races its own queue entry.
  Promise.resolve()
    .then(() => db.enqueueConversion({ name: job.name || key, plan: job.plan, size: job.size }))
    .catch(() => {})
    .then(() => pump());
  return true;
}

/* ---------------- resuming work left behind ---------------- */

// Modules that know how to rebuild a job from a file row (the bucket path and
// the Discord path each build their own source/sink). Registered at load time so
// this module does not need to know about storage.
const queuers = [];

function registerQueuer(fn) {
  if (typeof fn === 'function' && !queuers.includes(fn)) queuers.push(fn);
}

// Find work that nobody is holding and hand it back to a worker. This is the
// whole recovery story: no signal handling, no cleanup step - a lease that is
// not renewed is simply free again.
async function resumePending(limit = 5) {
  // Storage-specific queuers register themselves when their module loads. The
  // Discord one used to be required only by the upload handler; on the hub that
  // handler never runs (uploads are forwarded to spokes), so the hub's recovery
  // sweep found unfinished conversions and, with no queuer accepting discord
  // storage, failed every one of them ("no storage accepted the job"). Require
  // both here so recovery does not depend on what the process loaded earlier.
  try { require('./discordDerivative'); } catch { /* optional module */ }
  try { require('./hfUpload'); } catch { /* optional module */ }
  let rows = [];
  try {
    rows = await db.dueConversions(limit);
  } catch {
    return [];
  }
  const restarted = [];
  for (const row of rows) {
    let file = null;
    try { file = await db.getFile(row.name); } catch { file = null; }
    if (!file || file.preview_status === 'ready' || file.original_dropped) {
      Promise.resolve().then(() => db.setConversionState(row.name, 'done')).catch(() => {});
      continue;
    }
    let queued = false;
    for (const queuer of queuers) {
      try {
        queued = Boolean(await queuer(file, row));
      } catch { queued = false; }
      if (queued) break;
    }
    if (!queued) {
      // Never poison a shared queue row just because *this* worker lacks the
      // storage driver or hasn't registered hfUpload yet; another node (or this
      // node after boot finishes) can still pick it up.
      continue;
    }
    restarted.push(row.name);
  }
  if (restarted.length) console.log(`[derivative] resumed ${restarted.length} unfinished job(s): ${restarted.join(', ')}`);
  return restarted;
}

// Automatically discover HF/Vault videos with preview_status IS NULL that
// aren't already tracked in conversion_jobs (e.g. Vault packs that skipped
// local repair or older uploads) and enqueue them cleanly.
// Scans up to 5 pages of 100 rows (newest first) so images, small MP4s, or
// previously-failed rows can never starve newer unconverted videos.
async function sweepUnconvertedVideos(maxEnqueue = 30) {
  if (typeof db.findFilesNeedingPreview !== 'function') return [];
  if (typeof db.enqueueConversion !== 'function') return [];
  const PAGE_SIZE = 100;
  const MAX_PAGES = 5;
  const queued = [];
  for (let page = 0; page < MAX_PAGES && queued.length < maxEnqueue; page++) {
    let candidates = [];
    try {
      candidates = await db.findFilesNeedingPreview(PAGE_SIZE, page * PAGE_SIZE) || [];
    } catch {
      break;
    }
    if (!candidates.length) break;
    for (const file of candidates) {
      if (queued.length >= maxEnqueue) break;
      if (!file || !file.name) continue;
      // Prefer whichever field carries a clean file extension.
      const origName = file.original_name && /\.[a-z0-9]{1,8}$/i.test(file.original_name)
        ? file.original_name
        : file.name;
      const plan = derivativePlan({
        mime: file.mime,
        originalName: origName,
        size: Number(file.size) || 0,
        expiresAt: file.expires_at || null,
      });
      if (!plan) continue;
      let existing = null;
      try { existing = await db.getConversion(file.name); } catch { existing = null; }
      if (existing) continue;
      try {
        await db.enqueueConversion({ name: file.name, plan, size: Number(file.size) || 0 });
        queued.push(file.name);
      } catch { /* retry next sweep */ }
    }
    if (candidates.length < PAGE_SIZE) break;
  }
  if (queued.length) {
    console.log(`[derivative] auto-sweep queued ${queued.length} unconverted video(s): ${queued.join(', ')}`);
  }
  return queued;
}

module.exports = {
  existingObject,
  derivativePlan, previewKeyFor, buildFfmpegArgs, enqueueDerive, hasFfmpeg,
  probeMedia, detectVideoEncoder, ladderHeights, renditionKeyFor, buildLadderArgs,
  pickEncoder,
  moovBeforeMdat, readSourceHead, MP4_PLAN_MIN_BYTES, FASTSTART_SKIP_BYTES,
  detectAv1Encoder, buildAv1Args,
  // Multipart upload with parallel lanes; reused by repair scripts.
  uploadFile,
  // Object download; reused by the lazy HLS packager.
  download,
  buildAdditionalRenditions,
  // Exported for the integration test that pins the "no work needed" decision.
  deriveOnce,
  // Queue visibility for /api/metrics and for the capacity rules' tests.
  queueDepth, maxPending, canEnqueue, droppedCount: () => droppedForCapacity,
  registerQueuer, resumePending, sweepUnconvertedVideos,
  // Pool visibility: how many encodes are running, how many may run, and how
  // many threads each one is allowed.
  encodingSlots, threadsPerJob, sessionRemainingMs,
  estimatedEncodeMs, presetForRemainingBudget,
  // Test-only hooks: swap the worker and reset the counters between cases.
  __setRunner(fn) { deriveRunner = typeof fn === 'function' ? fn : (job => deriveOnce(job)); },
  __resetPool() {
    mustQueue.length = 0; optQueue.length = 0; inFlight.clear(); queuedKeys.clear();
    activeJobs = 0; peakActive = 0; completedJobs = 0; failedJobs = 0;
    droppedForCapacity = 0;
  },
  poolState: () => ({
    queued: queueDepth(),
    mustQueue: mustQueue.length,
    optQueue: optQueue.length,
    active: activeJobs,
    peak: peakActive,
    concurrency: encodingSlots(),
    threadsPerJob: threadsPerJob(),
    completed: completedJobs,
    failed: failedJobs,
  }),
};
