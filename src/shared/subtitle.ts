/**
 * Subtitle cue helpers shared by the video overlay and (later) the .srt/.vtt
 * file workbench. Pure functions so the export format can be tested without a
 * browser.
 */

import type { SubtitleCue } from './types';
import type { YtCue } from '../content/youtube-timedtext';

export function formatSrtTime(seconds: number): string {
  const h = Math.floor(seconds / 3600).toString().padStart(2, '0');
  const m = Math.floor((seconds % 3600) / 60).toString().padStart(2, '0');
  const s = Math.floor(seconds % 60).toString().padStart(2, '0');
  const ms = Math.floor((seconds % 1) * 1000).toString().padStart(3, '0');
  return `${h}:${m}:${s},${ms}`;
}

/** SRT with the original line above its translation. */
export function buildBilingualSrt(cues: SubtitleCue[]): string {
  let srt = '';
  let index = 1;
  for (const cue of cues) {
    // A cue without an end time is still open (or was never closed); SRT needs
    // a closed range, so keep the last frame duration instead of dropping it.
    const start = formatSrtTime(cue.startTime);
    const end = formatSrtTime(cue.endTime ?? cue.startTime);
    srt += `${index++}\n${start} --> ${end}\n`;
    srt += cue.translatedText ? `${cue.text}\n${cue.translatedText}\n\n` : `${cue.text}\n\n`;
  }
  return srt;
}

/** Cues that still need a translation (never translated, or failed). */
export function untranslatedCues(cues: SubtitleCue[]): SubtitleCue[] {
  return cues.filter(cue => !cue.isTranslated || !(cue.translatedText ?? '').trim());
}

export function sanitizeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
}

/**
 * Drops non-dialogue annotations that speech recognisers put inside caption
 * text: (music), [applause], （笑聲）, ♪ … ♪. Parentheses that carry actual
 * dialogue are left alone — only bodies containing a known sound word go.
 */
const SOUND_WORDS = /(聲|声|音效|音樂|音乐|笑|鼓掌|掌聲|掌声|歡呼|欢呼|嘆氣|叹气|咳嗽|喘氣|喘气|尖叫|靜音|静音|silence|music|laughs?|laughter|applause|sighs?|coughs?|cheers|noise|inaudible|sound effect|speaking foreign)/i;

export function stripSoundTags(text: string): string {
  return text
    .replace(/[♪♫♬]+/g, ' ')
    .replace(/([（(\[［])([^)）\]］]{0,40})([)）\]］])/g,
      (whole, _open: string, body: string) => (SOUND_WORDS.test(body) ? ' ' : whole))
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** True when the line ends a sentence, so YouTube fragments can be merged. */
export function endsSentence(text: string): boolean {
  return /[.!?。！？…]["'”’」』)）]*\s*$/.test(text.trim());
}

export function joinFragments(left: string, right: string): string {
  const tight = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(left) &&
    /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(right);
  return left + (tight || /^[,.:;!?，。！？、]/.test(right) ? '' : ' ') + right;
}

export function captionBoundary(text: string): boolean {
  if (/\b(?:Mr|Mrs|Ms|Dr|Prof|e\.g|i\.e)\.$/i.test(text)) return false;
  return endsSentence(text) || (text.length >= 36 && /[,;:，；：、]$/.test(text));
}

/** First active or upcoming cue, including seeks into a silent gap. */
export function captionAtOrAfter(cues: YtCue[], now: number): number {
  let lo = 0, hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid].end <= now) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Join short continuations; retain absolute word times and the outer cue boundaries. */
export function groupCaptions(cues: YtCue[]): YtCue[] {
  const groups: YtCue[] = [];
  for (const cue of cues) {
    const prev = groups[groups.length - 1];
    if (prev && !captionBoundary(prev.text) && cue.start >= prev.start &&
        cue.start - prev.end <= 0.65 && cue.end - prev.start <= 7 &&
        !/^(?:[-–—]|>>|♪|【|\[|[^:：\s]{1,18}[:：])/.test(cue.text) &&
        !/[♪】\]]$/.test(prev.text) &&
        (/(?:\b(?:a|an|the|that|to|and|or|of|in|is|was|for|but|with)|[,，、])$/i.test(prev.text) ||
          /^[a-z,，、\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(cue.text))) {
      const text = joinFragments(prev.text, cue.text);
      if (text.length <= 110 && text.split(/\s+/).length <= 20) {
        const offset = text.length - cue.text.length;
        prev.words = prev.words.concat(cue.words.map(w => ({ at: w.at, upTo: offset + w.upTo })));
        prev.text = text;
        prev.end = Math.max(prev.end, cue.end);
        continue;
      }
    }
    groups.push({ ...cue });
  }
  return groups;
}

/**
 * Turns a stored colour plus a 0–100 opacity into a CSS background value.
 * 0% means "no colour block at all", which is what the old `transparent`
 * value meant, so saved preferences keep working.
 */
export function backgroundWithOpacity(color: string, opacity = 100): string {
  const percent = Math.max(0, Math.min(100, Number(opacity) || 0));
  if (!color || color === 'transparent' || percent <= 0) return 'transparent';
  if (percent >= 100) return color;
  const hex = color.trim().replace('#', '');
  const full = hex.length === 3 ? hex.split('').map(c => c + c).join('') : hex;
  if (!/^[0-9a-f]{6}$/i.test(full)) return color;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${(percent / 100).toFixed(2)})`;
}
