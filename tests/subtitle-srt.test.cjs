/**
 * Subtitle export + queue bookkeeping (round 4, item 2).
 *
 * The old bug: translations were matched to cues BY TEXT, so a line repeated
 * verbatim filled the wrong record, and cues that never got translated (queue
 * overflow, engine failure) were exported with no translation and no way to
 * ask for one. These helpers are the fixed, pure core.
 */
const { execSync } = require('child_process');
const path = require('path');
const assert = require('assert');

const root = path.join(__dirname, '..');
const tmp = path.join(__dirname, '.subtitle-test.cjs');

execSync(
  `npx esbuild src/shared/subtitle.ts --bundle --format=cjs --platform=node --outfile="${tmp}"`,
  { cwd: root, stdio: 'pipe' }
);

const { formatSrtTime, buildBilingualSrt, untranslatedCues, sanitizeFileName, stripSoundTags, endsSentence } = require(tmp);

// formatSrtTime
const { groupCaptions, captionAtOrAfter } = require(tmp);
const line = (start, text) => ({ start, end: start + 1, text, words: [{ at: start, upTo: text.length }] });
const fragments = [line(0, "I don't think"), line(1, 'that this is'), line(2, 'a good idea.'),
  line(3, 'so'), line(5, 'then'), line(6, '— another speaker'), line(8, '今日は'), line(9, '晴れ。')];
const grouped = groupCaptions(fragments);
assert.deepStrictEqual(grouped.map(c => c.text), ["I don't think that this is a good idea.", 'so', 'then', '— another speaker', '今日は晴れ。']);
assert.equal(grouped[0].end, 3);
assert.deepStrictEqual(grouped[0].words[2], { at: 2, upTo: grouped[0].text.length });
assert.equal(fragments[0].end, 1);
assert.equal(captionAtOrAfter(grouped, 8.2), 4);
assert.equal(captionAtOrAfter(grouped, 4.5), 2);
assert.equal(captionAtOrAfter(grouped, 3), 1);
assert.equal(captionAtOrAfter(grouped, 10), grouped.length);
assert.equal(formatSrtTime(0), '00:00:00,000');
assert.equal(formatSrtTime(3671.25), '01:01:11,250');

// A cue that was never translated still exports its original text (SRT stays
// complete), and the closed range keeps the cue position.
const cues = [
  { id: 'a', startTime: 0, endTime: 1.5, text: 'Line one', translatedText: '第一句', isTranslated: true },
  { id: 'b', startTime: 1.5, endTime: 3, text: 'Line two', isTranslated: false },
  { id: 'c', startTime: 3, endTime: 4, text: 'Line one', translatedText: '第一句（重複）', isTranslated: true },
];
const srt = buildBilingualSrt(cues);
assert.equal(srt.split('\n')[0], '1');
assert.equal(srt.split('\n')[1], '00:00:00,000 --> 00:00:01,500');
assert.ok(srt.includes('Line two'), 'untranslated cue keeps its original line');
assert.ok(!srt.includes('undefined'), 'no undefined translations');
// the repeated line's own translation lands in its own block
assert.ok(srt.indexOf('Line one') < srt.indexOf('Line two'), 'playback order preserved');
assert.ok(srt.endsWith('Line one\n第一句（重複）\n\n'), 'last cue exports');

// untranslatedCues: never-translated AND empty-translation both count, and the
// retry action depends on this to know what still needs work.
assert.deepEqual(untranslatedCues(cues).map(c => c.id), ['b']);
assert.deepEqual(
  untranslatedCues([{ id: 'x', startTime: 0, endTime: 1, text: 't', translatedText: '', isTranslated: true }]).map(c => c.id),
  ['x'],
  'a "translated" flag with empty text is still retryable'
);
assert.deepEqual(untranslatedCues([]), []);

assert.equal(sanitizeFileName('a/b:c*d?.mp4'), 'a_b_c_d_.mp4');
assert.ok(sanitizeFileName('x'.repeat(200)).length <= 80);

// Environment-sound annotations are dropped, real dialogue in parentheses stays.
assert.equal(stripSoundTags('(笑聲) 你好'), '你好');
assert.equal(stripSoundTags('[applause] Thank you'), 'Thank you');
assert.equal(stripSoundTags('♪ la la ♪'), 'la la');
assert.equal(stripSoundTags('(whispering) we should go'), '(whispering) we should go',
  'unknown parentheticals are kept');
assert.equal(stripSoundTags('（打雷聲）'), '');

// Sentence detection drives the YouTube fragment merge.
assert.equal(endsSentence('This is a test.'), true);
assert.equal(endsSentence('真的嗎？'), true);
assert.equal(endsSentence('and then'), false);
assert.equal(endsSentence('“Done.”'), true);

console.log('PASS: subtitle export + untranslated bookkeeping');
try { fs.rmSync(tmp, { force: true }); } catch {}
