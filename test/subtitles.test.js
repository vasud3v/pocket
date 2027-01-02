'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const vtt = require('../src/subtitles/vtt');
const embedded = require('../src/subtitles/embedded');
const tinyasr = require('../src/subtitles/tinyasr');

test('vtt: formats timestamps and escapes unsafe cue directives', () => {
  assert.equal(vtt.formatVttTime(3661.25), '01:01:01.250');
  assert.equal(vtt.formatSrtTime(61.5), '00:01:01,500');
  assert.equal(vtt.parseTimestamp('01:01:01.250'), 3661.25);
  assert.equal(vtt.parseTimestamp('01:01,500'), 61.5);
  const escaped = vtt.escapeCueText('<script>alert(1)</script> --> NOTE');
  assert.ok(!escaped.includes('<script>'));
  assert.ok(!escaped.includes('-->'));
});

test('vtt: smart cue breaking handles punctuation, pauses, loops, and overlaps', () => {
  const words = [
    { word: 'Hello', start: 0.0, end: 0.4 },
    { word: 'world.', start: 0.45, end: 0.8 },
    { word: 'This', start: 1.8, end: 2.0 },
    { word: 'is', start: 2.05, end: 2.2 },
    { word: 'yeah', start: 2.3, end: 2.5 },
    { word: 'yeah', start: 2.5, end: 2.7 },
    { word: 'yeah', start: 2.7, end: 2.9 },
    { word: 'yeah', start: 2.9, end: 3.1 },
    { word: 'yeah', start: 3.1, end: 3.3 },
    { word: 'fine.', start: 3.35, end: 3.8 },
  ];
  const cues = vtt.buildCuesFromWords(words);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].plain, 'Hello world.');
  // Repeat loop capped at 3 occurrences
  assert.equal((cues[1].plain.match(/\byeah\b/g) || []).length, 3);
  assert.ok(cues[0].end <= cues[1].start);

  const webvtt = vtt.formatCuesToVtt(cues);
  assert.ok(webvtt.startsWith('WEBVTT\n'));
  const karaoke = vtt.formatCuesToVtt(cues, { karaoke: true });
  assert.ok(karaoke.includes('<00:00:00.450>world.'));

  const srt = vtt.vttToSrt(webvtt);
  assert.ok(srt.includes('00:00:00,000 -->'));
  const roundTripped = vtt.srtToVtt(srt);
  const parsed = vtt.parseVtt(roundTripped);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].plain, 'Hello world.');

  const hit = vtt.findSnippetAndTimestamp(webvtt, 'fine');
  assert.equal(hit.t, 1);
  assert.ok(hit.snippet.includes('fine'));
});

test('vtt: buildTranscriptText groups cues into paragraphs', () => {
  const cues = [
    { start: 0, end: 2, plain: 'First sentence.' },
    { start: 2.2, end: 4, plain: 'Second sentence.' },
    { start: 9, end: 11, plain: 'New paragraph.' },
  ];
  const text = vtt.buildTranscriptText(cues, 2.0);
  assert.equal(text, 'First sentence. Second sentence.\n\nNew paragraph.');
});

test('embedded: normalizes ISO language codes and labels', () => {
  assert.equal(embedded.normalizeLang('eng'), 'en');
  assert.equal(embedded.normalizeLang('JPN'), 'ja');
  assert.equal(embedded.labelForLang('en', 'Auto'), 'English (Auto)');
  assert.equal(embedded.labelForLang('ja', 'Embedded'), 'Japanese (Embedded)');
});

test('tinyasr: merges overlapping chunks without duplicates', () => {
  const all = [
    { word: 'one', start: 0, end: 1 },
    { word: 'two', start: 294, end: 295 },
  ];
  tinyasr.mergeOverlappingWords(all, [
    { word: 'two', start: 2, end: 3 },   // 292s -> dropped (< 295 cutoff)
    { word: 'three', start: 7, end: 8 }, // 297s -> kept
  ], 290, 295);
  assert.equal(all.length, 3);
  assert.equal(all[2].word, 'three');
  assert.equal(all[2].start, 297);
});

test('db: subtitle CRUD, lease claiming, and owner-scoped search', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mwp-sub-db-'));
  const prevDbPath = process.env.DB_PATH;
  process.env.DB_PATH = path.join(tmpDir, 'test.db');
  delete require.cache[require.resolve('../src/config')];
  delete require.cache[require.resolve('../src/db')];
  const db = require('../src/db');
  try {
    db.recordFile({
      name: 'pub1.mp4', ownerHash: 'ownerA', originalName: 'Public Clip.mp4',
      mime: 'video/mp4', size: 1000, visibility: 'public',
    });
    db.recordFile({
      name: 'priv1.mp4', ownerHash: 'ownerB', originalName: 'Private Clip.mp4',
      mime: 'video/mp4', size: 1000, visibility: 'private',
    });

    db.saveSubtitle({
      file_name: 'pub1.mp4',
      lang: 'en',
      label: 'English (Auto)',
      source: 'tinyasr',
      status: 'ready',
      vtt_content: 'WEBVTT\n\n1\n00:00:05.000 --> 00:00:08.000\nSecret rocket launch\n',
      transcript_text: 'Secret rocket launch',
      word_count: 3,
      duration_s: 8,
    });
    db.saveSubtitle({
      file_name: 'priv1.mp4',
      lang: 'en',
      label: 'English (Auto)',
      source: 'tinyasr',
      status: 'pending',
    });

    const list = db.listSubtitles('pub1.mp4');
    assert.equal(list.length, 1);
    assert.equal(list[0].status, 'ready');

    // Public search finds pub1.mp4, excludes priv1.mp4
    const hits = db.searchSubtitles('rocket', { publicOnly: true });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].file_name, 'pub1.mp4');

    // Owner A search does not see Owner B's file
    const ownerHits = db.searchSubtitles('rocket', { ownerHash: 'ownerB' });
    assert.equal(ownerHits.length, 0);

    // Lease claim grabs pending priv1.mp4 job once
    const claimed = db.claimNextSubtitleJob('worker-1');
    assert.ok(claimed);
    assert.equal(claimed.file_name, 'priv1.mp4');
    assert.equal(claimed.status, 'running');
    assert.equal(db.claimNextSubtitleJob('worker-2'), null);
  } finally {
    if (prevDbPath === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = prevDbPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('whisper: formats JSON word timestamps into WebVTT and handles no_speech', () => {
  const whisper = require('../src/subtitles/whisper');
  const ready = whisper.formatWhisperOutput({
    language: 'en',
    duration: 10,
    speech_seconds: 6.5,
    words: [
      { word: 'Hello', start: 0.2, end: 0.6 },
      { word: 'everyone.', start: 0.65, end: 1.3 },
    ],
  });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.lang, 'en');
  assert.ok(ready.vtt_content.includes('WEBVTT'));
  assert.ok(ready.vtt_content.includes('Hello everyone.'));

  const silent = whisper.formatWhisperOutput({
    language: 'en',
    duration: 60,
    speech_seconds: 0.1,
    words: [],
  });
  assert.equal(silent.status, 'no_speech');
});

test('whisper: makeWavHeader writes valid 16kHz mono PCM header', () => {
  const whisper = require('../src/subtitles/whisper');
  const hdr = whisper.makeWavHeader(32000, 16000, 1, 16);
  assert.equal(hdr.length, 44);
  assert.equal(hdr.toString('ascii', 0, 4), 'RIFF');
  assert.equal(hdr.toString('ascii', 8, 12), 'WAVE');
  assert.equal(hdr.readUInt32LE(24), 16000);
  assert.equal(hdr.readUInt32LE(40), 32000);
});

test('whisper: defaults to translate task and filters foreign-script fallbacks', () => {
  const whisper = require('../src/subtitles/whisper');
  assert.equal(whisper.resolveTask(''), 'translate');
  assert.equal(whisper.resolveTask('transcribe'), 'transcribe');
  assert.equal(whisper.isForeignScriptFallback('こんにちは'), true);
  assert.equal(whisper.isForeignScriptFallback('Привет мир'), true);
  assert.equal(whisper.isForeignScriptFallback('Hello world'), false);

  const translated = whisper.formatWhisperOutput({
    task: 'translate',
    language: 'en',
    source_language: 'ja',
    duration: 12,
    speech_seconds: 8,
    words: [
      { word: 'こんにちは', start: 0.1, end: 0.6 },
      { word: 'Hello', start: 0.7, end: 1.0 },
      { word: 'everyone.', start: 1.1, end: 1.6 },
    ],
  });
  assert.equal(translated.status, 'ready');
  assert.equal(translated.lang, 'en');
  assert.equal(translated.source_lang, 'ja');
  assert.equal(translated.word_count, 2);
  assert.ok(!translated.transcript_text.includes('こんにちは'));
  assert.ok(translated.transcript_text.includes('Hello everyone.'));
});
