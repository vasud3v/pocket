'use strict';

// Smart compression policy: decide per file whether to convert at all, how hard
// to compress, and what the result must beat. Pure functions only — every
// decision here is testable without ffmpeg.
//
// The rules come from measured encoder behaviour rather than intuition:
//
//  * A fast preset costs real bytes. At matched VMAF 90 on 1080p25, x264
//    veryfast needed 106-155% of medium's file size, and superfast roughly
//    doubled it. medium is the last preset where time is still cheap; slow
//    only reaches 95-98% of medium for 1.4-1.9x the time.
//  * Re-encoding an already efficient file makes it BIGGER. In a 36-file
//    experiment, every source below ~0.10 bits per pixel per frame grew by
//    1.34x to 6.67x when re-encoded at CRF 23, because the encoder had to
//    spend more bits than the source already did.
//  * Bits per pixel is the only portable measure: the same Mbps is generous at
//    720p and starved at 2160p.

// Bits per pixel per frame below which re-encoding at CRF X cannot win.
// Measured at CRF 23 (~0.10) and CRF 28 (~0.06); it rises as the CRF falls
// because the target itself spends more bits. CRF 20-22 sits just above 23.
const BPP_FLOOR = { 20: 0.120, 21: 0.110, 22: 0.100 };

// Bigger frames carry more low-frequency detail per bit, so the density a
// source already has to reach before re-encoding is pointless is lower there.
function resolutionFactor(width, height) {
  // The short side, so a portrait 1080x1920 phone clip is judged as 1080p and
  // a 3840x2160 frame as 4K.
  const px = Math.min(Number(width) || 0, Number(height) || 0);
  if (px >= 2160) return 0.60;
  if (px >= 1440) return 0.70;
  if (px >= 1080) return 0.80;
  return 1.0;
}

// Ceiling for a given output height, in kbit/s: what the rung can actually show
// without wasting bits a viewer cannot see on that many pixels.
const RUNG_MAX_KBPS = { 360: 900, 480: 1400, 720: 2800, 1080: 5500, 1440: 9000, 2160: 18000 };

function bitrateForHeight(height) {
  const h = Number(height) || 0;
  const steps = Object.keys(RUNG_MAX_KBPS).map(Number).sort((a, b) => a - b);
  for (const step of steps) if (h <= step) return RUNG_MAX_KBPS[step];
  return RUNG_MAX_KBPS[2160];
}

// Quality target by output height. Deliberately not one CRF everywhere: a 4K
// frame hides compression artefacts at a CRF that a 480p frame does not, and
// spending CRF 19 bits on 2160p is where large files come from.
function crfForHeight(height) {
  const h = Number(height) || 0;
  if (h >= 1440) return 23;
  if (h >= 1080) return 22;
  if (h >= 720) return 21;
  return 20;
}

// AV1 (SVT-AV1) spends roughly 40-55% fewer bits than H.264 at matched VMAF:
// measured here, libaom crf34 gave 1.33 Mbps @ VMAF 95.2 on the same clip where
// x264 slow crf23 gave 2.45 Mbps @ 96.1. CRF scales differ per encoder, so this
// is its own table. Browsers that cannot decode AV1 never see this file.
const AV1_CRF = { 2160: 33, 1440: 32, 1080: 30, 720: 28, 480: 26 };
function av1CrfForHeight(height) {
  const h = Number(height) || 0;
  const steps = Object.keys(AV1_CRF).map(Number).sort((a, b) => a - b);
  for (const step of steps) if (h <= step) return AV1_CRF[step];
  return AV1_CRF[1080];
}

// When an AV1 sidecar is worth the encode time. It is a second encode of the
// same video, so it only runs for clips short enough to finish well inside a
// session; anything longer keeps H.264 only.
const AV1_MAX_SECONDS = Number(process.env.DERIVATIVE_AV1_MAX_SECONDS) > 0
  ? Number(process.env.DERIVATIVE_AV1_MAX_SECONDS)
  : 20 * 60;

function av1PlanFor({ height, durationSeconds, size } = {}) {
  // AV1 (libsvtav1) is a second full encode; keep it opt-in so ephemeral
  // CPU-only runners don't double/triple turnaround time per video.
  if (process.env.DERIVATIVE_AV1 !== '1') return null;
  const h = Number(height) || 0;
  const seconds = Number(durationSeconds) || 0;
  const bytes = Number(size) || 0;
  if (h < 360) return null;
  if (seconds > 0 && seconds > AV1_MAX_SECONDS) return null;
  // A clip too small to matter does not justify a second copy.
  if (bytes > 0 && bytes < 4 * 1024 * 1024) return null;
  return { codec: 'av1', encoder: 'libsvtav1', crf: av1CrfForHeight(h), preset: '6' };
}

// Containers that a browser can play as they are (see docs). Anything else has
// to be converted before it plays at all, so "is it worth it" does not apply.
const PLAYABLE_CONTAINERS = new Set(['mp4', 'm4v']);

// Audio codecs an MP4 can carry without re-encoding. Opus and Vorbis are legal
// in MP4 on paper but not decoded by Safari, so they count as needing a
// transcode.
const MP4_AUDIO = new Set(['aac', 'mp3']);

// H.264 that every browser decodes is 8-bit 4:2:0. High 10, High 4:2:2 and
// High 4:4:4 are H.264 on paper and unplayable in practice, so they need the
// same treatment as HEVC.
function h264Playable(probe) {
  if (!probe || probe.videoCodec !== 'h264') return false;
  const profile = String(probe.profile || '');
  const pixFmt = String(probe.pixFmt || '');
  if (/10|12|422|444/i.test(profile)) return false;
  if (/10le|10be|12le|yuv422|yuv444|p010/i.test(pixFmt)) return false;
  return true;
}

function videoBitrateBps({ probe, size, durationSeconds }) {
  const direct = Number(probe && probe.videoBitrate);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const total = Number(size);
  const seconds = Number(durationSeconds);
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(seconds) || seconds <= 0) return null;
  const audio = Number(probe && probe.audioBitrate) || 0;
  const estimated = (total * 8) / seconds - audio;
  return estimated > 0 ? estimated : null;
}

// Density in bits per pixel per frame, normalised for resolution.
function sourceDensity({ probe, size, durationSeconds }) {
  const bitrate = videoBitrateBps({ probe, size, durationSeconds });
  const width = Number(probe && probe.width);
  const height = Number(probe && probe.height);
  const fps = Number(probe && probe.fps);
  if (!bitrate || !(width > 0) || !(height > 0) || !(fps > 0)) return null;
  const raw = bitrate / (width * height * fps);
  return { raw, normalized: raw * resolutionFactor(width, height), bitrate };
}

// Ladder below the source. Two rules keep it from multiplying storage:
//   * a rung is only added if it is meaningfully cheaper than the next one up
//   * nothing is added for short clips or sources that are already small, where
//     a single stream plays fine on a slow link
const LADDER_MIN_BYTES = 32 * 1024 * 1024;
const LADDER_MIN_SECONDS = 45;
const LADDER_MAX_RUNGS = 2;

function ladderHeightsFor({ height, size, durationSeconds }) {
  const src = Number(height) || 0;
  const bytes = Number(size) || 0;
  const seconds = Number(durationSeconds) || 0;
  // Only sources with no rung below them are left alone. A large 480p/720p
  // recording can still be gigabytes (long capture, high bitrate) and is
  // exactly the file a slow link cannot stream whole, so it gets rungs too.
  if (src <= 360) return [];
  if (!(bytes >= LADDER_MIN_BYTES)) return [];
  // A short clip is not worth a second copy; an enormous one is, whatever its
  // duration, because one stream of it already saturates a slow link.
  if (seconds > 0 && seconds < LADDER_MIN_SECONDS && bytes < LADDER_MIN_BYTES * 4) return [];
  const candidates = [360, 480, 720, 1080, 1440].filter(h => h < src);
  // Keep the rungs closest to the source: they are the ones a viewer on a
  // middling connection actually lands on.
  return candidates.slice(-LADDER_MAX_RUNGS);
}

/**
 * The whole policy in one call.
 *
 * Returns the mode plus the exact encoder knobs, so callers never guess:
 *   mode: 'skip'   - nothing to do, the stored bytes already play
 *         'remux'  - copy the streams into MP4 (lossless, seconds)
 *         'encode' - re-encode to H.264/AAC
 */
function planCompression({ probe, size, container, durationSeconds } = {}) {
  const bytes = Number(size) || 0;
  const duration = Number(durationSeconds || (probe && probe.duration)) || null;
  const height = Number(probe && probe.height) || null;
  const videoCodec = (probe && probe.videoCodec) || null;
  const audioCodecs = (probe && probe.audioCodecs) || [];
  const audioSafe = audioCodecs.every(c => MP4_AUDIO.has(c));
  const playableContainer = PLAYABLE_CONTAINERS.has(String(container || ''));

  // 1. No probe: the file still has to be converted for compatibility, so
  //    encode with defaults rather than refusing. Never guess a bitrate cap.
  if (!probe || !videoCodec) {
    return basePlan({ mode: 'encode', reason: 'unprobed', height: height || 720, probe, bytes, duration, audioSafe });
  }

  // 2. Playable H.264 in any container: the video bitstream is already what a
  //    browser wants. Copy it and, if the audio cannot live in MP4, transcode
  //    only the audio. Copying loses nothing and adds no video bytes — a full
  //    re-encode here would be pure generation loss.
  if (h264Playable(probe)) {
    if (playableContainer && audioSafe) {
      return basePlan({ mode: 'skip', reason: 'already-playable', height, probe, bytes, duration, audioSafe, playable: true });
    }
    return basePlan({
      mode: 'remux',
      reason: audioSafe ? 'container-only' : 'audio-only',
      height, probe, bytes, duration, audioSafe,
    });
  }

  // 3. Everything else needs a real encode (HEVC/VP9/AV1/MPEG-4/DivX, 10-bit,
  //    Opus/Vorbis/AC-3 audio, or a container nothing plays).
  const density = sourceDensity({ probe, size: bytes, durationSeconds: duration });
  const crf = crfForHeight(height);
  const floor = BPP_FLOOR[crf] || 0.11;
  const lean = Boolean(density && density.normalized < floor);
  return basePlan({
    mode: 'encode',
    reason: lean ? 'compatibility-only' : 'has-headroom',
    height,
    probe,
    bytes,
    duration,
    audioSafe,
    density,
    crf,
    lean,
  });
}

function basePlan({ mode, reason, height, probe, bytes, duration, audioSafe, density = null, crf = null, lean = false, playable = false }) {
  const sourceKbps = density && density.bitrate ? Math.round(density.bitrate / 1000) : null;
  const targetHeight = Math.min(2160, Number(height) || 720);
  const rungKbps = bitrateForHeight(targetHeight);

  let maxrateKbps = null;
  if (mode === 'encode') {
    if (lean) {
      // Compatibility is the reason to encode here, not size: allow a little
      // growth rather than forcing the encoder below the source's quality.
      maxrateKbps = sourceKbps ? Math.round(sourceKbps * 1.25) : rungKbps;
    } else if (sourceKbps) {
      // Real headroom: the output may never be bigger than the source, nor
      // bigger than the rung needs.
      maxrateKbps = Math.min(sourceKbps, rungKbps);
    } else {
      maxrateKbps = rungKbps;
    }
  }

  // Preset: veryfast cuts CPU encode time by ~50-60% vs medium (~75% vs slow)
  // on small cloud runners while keeping High profile + CRF + maxrate caps.
  // Override with DERIVATIVE_X264_PRESET=medium|slow on dedicated hardware.
  const envPreset = (process.env.DERIVATIVE_X264_PRESET || '').trim();
  const preset = envPreset && envPreset !== 'auto'
    ? envPreset
    : (mode === 'encode' && bytes > 0 && bytes <= 64 * 1024 * 1024 ? 'faster' : 'veryfast');

  // Audio: never spend more bits than the source used. Mono stays mono.
  const sourceAudioKbps = Number(probe && probe.audioBitrate) ? Math.round(Number(probe.audioBitrate) / 1000) : null;
  const channels = Number(probe && probe.channels) || null;
  const audio = {
    copy: audioSafe && mode !== 'skip',
    bitrateKbps: audioSafe ? null : Math.min(128, sourceAudioKbps || 128),
    channels: channels && channels > 2 ? 2 : null,
  };

  return {
    mode,
    reason,
    crf: mode === 'encode' ? (crf || crfForHeight(height)) : null,
    preset,
    maxrateKbps,
    bufsizeKbps: maxrateKbps ? maxrateKbps * 2 : null,
    sourceKbps,
    rungKbps,
    lean,
    bpp: density ? Number(density.normalized.toFixed(4)) : null,
    audio,
    // A playable file still gets a ladder when it is big enough to be worth
    // one: the rungs let a slow connection pick a smaller stream instead of
    // buffering the full-size source.
    ladder: ladderHeightsFor({ height, size: bytes, durationSeconds: duration }),
    av1: mode === 'skip' ? null : av1PlanFor({ height, durationSeconds: duration, size: bytes }),
    playable: Boolean(playable),
    tonemap: Boolean(probe && probe.isHdr),
    fps: Number(probe && probe.fps) || null,
  };
}

// Accept the result of an encode? Only if it is a usable video AND, when the
// source already played, it is not bigger than what we started with. Marking a
// round trip that gains nothing as "ready" would waste both bytes and time.
function acceptResult({ sourceBytes, outputBytes, sourcePlayable, remuxed = false }) {
  const out = Number(outputBytes) || 0;
  const src = Number(sourceBytes) || 0;
  if (out <= 0) return { accept: false, reason: 'empty-output' };
  // A remux copies the bitstream: same size, same pixels, better index. It is
  // never "no gain", and rejecting it would leave the file unseekable.
  if (remuxed) return { accept: true, reason: 'remux' };
  if (!sourcePlayable) return { accept: true, reason: 'compatibility' };
  if (src > 0 && out >= src * 0.95) return { accept: false, reason: 'no-gain' };
  return { accept: true, reason: 'smaller' };
}

module.exports = {
  planCompression,
  acceptResult,
  h264Playable,
  sourceDensity,
  videoBitrateBps,
  crfForHeight,
  av1CrfForHeight,
  av1PlanFor,
  AV1_CRF,
  AV1_MAX_SECONDS,
  bitrateForHeight,
  ladderHeightsFor,
  resolutionFactor,
  BPP_FLOOR,
  RUNG_MAX_KBPS,
  LADDER_MIN_BYTES,
  LADDER_MIN_SECONDS,
  LADDER_MAX_RUNGS,
};
