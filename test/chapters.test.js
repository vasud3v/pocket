'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const chapters = require('../src/chapters');

test('chapters: parses embedded ffprobe chapter metadata safely', () => {
  const out = chapters.parseChapters({
    chapters: [
      { start_time: '0.0', end_time: '95.5', tags: { title: 'Opening' } },
      { start_time: '95.5', end_time: '420.0', tags: {} },
    ],
  });
  assert.equal(out.length, 2);
  assert.equal(out[0].title, 'Opening');
  assert.equal(out[0].end, 95.5);
  assert.equal(out[1].title, 'Chapter 2');
});

test('chapters: detects intro boundary from ffmpeg silencedetect output', () => {
  const log = `
    [silencedetect @ 0x1] silence_start: 4.2
    [silencedetect @ 0x1] silence_end: 5.0 | silence_duration: 0.8
    [silencedetect @ 0x1] silence_start: 87.3
    [silencedetect @ 0x1] silence_end: 89.2 | silence_duration: 1.9
  `;
  const intro = chapters.parseSilenceIntro(log);
  assert.deepEqual(intro, { start: 0, end: 89.2, confidence: 'silence_boundary' });
  assert.equal(chapters.parseSilenceIntro('no silence here'), null);
});
